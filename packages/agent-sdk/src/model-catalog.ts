import {
  AgentRuntimeError,
  THINKING_LEVEL_ORDER,
  egressAuthorizationPolicySchema,
  modelCatalogEntrySchema,
  type EgressAuthorizationPolicy,
  type InferenceDestinationClass,
  type ModelApiKind,
  type ModelCatalogEntry,
  type ModelSourceKind,
  type ThinkingFallbackResolution,
  type ThinkingLevel,
} from "./contracts.js"

export interface ModelRegistrationInput {
  providerId: string
  modelId: string
  displayName: string
  api: ModelApiKind
  destinationClass: InferenceDestinationClass
  endpointUrl?: string | null
  contextWindow?: number
  maxOutputTokens?: number
  supportsImages: boolean
  supportsTools: boolean
  reasoning: boolean
  supportedThinkingLevels?: readonly ThinkingLevel[]
  defaultThinkingLevel?: ThinkingLevel
  supportsAdaptiveThinking?: boolean
  authReady?: boolean
  isDefault?: boolean
}

export interface ModelCatalogOptions {
  serverConfigModels?: readonly ModelRegistrationInput[]
  userConfigModels?: readonly ModelRegistrationInput[]
  approvedLocalCliModels?: readonly ModelRegistrationInput[]
  /**
   * Explicit provider allowlist for `approved_local_cli` models.
   * If omitted, all entries passed in `approvedLocalCliModels` are accepted
   * provided their destination is `local_loopback` or `private_lan`.
   */
  approvedLocalCliProviderIds?: readonly string[]
  /**
   * Explicit opt-in for `explicit_mock`. Defaults to `false` so mock models
   * are NEVER silently enabled in production.
   */
  allowExplicitMock?: boolean
  explicitMockModels?: readonly ModelRegistrationInput[]
}

const DEFAULT_EXPLICIT_MOCK_MODEL: ModelRegistrationInput = {
  providerId: "explicit-mock",
  modelId: "mock-deterministic-v1",
  displayName: "Deterministic Mock Model v1",
  api: "mock",
  destinationClass: "local_loopback",
  endpointUrl: "http://127.0.0.1:0/mock",
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  supportsImages: true,
  supportsTools: true,
  reasoning: true,
  supportedThinkingLevels: ["off", "minimal", "low", "medium", "high"],
  defaultThinkingLevel: "medium",
  supportsAdaptiveThinking: false,
  authReady: true,
  isDefault: false,
}

export function sanitizeEndpointHost(
  rawUrl: string | null | undefined,
): string | null {
  if (!rawUrl || rawUrl.trim().length === 0) return null
  try {
    const parsed = new URL(rawUrl.trim())
    return parsed.host || null
  } catch {
    return null
  }
}

const DESTINATION_EXPOSURE_RANK: Record<InferenceDestinationClass, number> = {
  local_loopback: 0,
  private_lan: 1,
  external_cloud: 2,
}

function maxDestinationClass(
  left: InferenceDestinationClass,
  right: InferenceDestinationClass,
): InferenceDestinationClass {
  return DESTINATION_EXPOSURE_RANK[left] >= DESTINATION_EXPOSURE_RANK[right]
    ? left
    : right
}

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".")
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const val = Number(part)
    if (!Number.isInteger(val) || val < 0 || val > 255) return null
    nums.push(val)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

/**
 * Deterministically classifies an actual inference endpoint host or URL:
 * - `local_loopback`: strictly `localhost`, `127.0.0.0/8`, or `::1`
 * - `private_lan`: strictly RFC1918 (`10/8`, `172.16/12`, `192.168/16`) or IPv6 ULA (`fc00::/7`)
 * - `external_cloud`: `0.0.0.0`, `::`, `169.254/16` (IMDS/link-local), `fe80::/10`,
 *   `localhost.evil.com`, public hosts, and any missing/unparseable host.
 */
export function classifyEndpointHost(
  rawHostOrUrl: string | null | undefined,
): InferenceDestinationClass {
  if (!rawHostOrUrl || rawHostOrUrl.trim().length === 0) {
    return "external_cloud"
  }
  const trimmed = rawHostOrUrl.trim()
  let parsed: URL
  try {
    parsed = trimmed.includes("://")
      ? new URL(trimmed)
      : new URL(`http://${trimmed}`)
  } catch {
    return "external_cloud"
  }

  const rawHostname = parsed.hostname.toLowerCase().replace(/\.+$/, "")
  const bare =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname

  if (bare.length === 0) return "external_cloud"
  if (bare === "localhost" || bare === "::1") {
    return "local_loopback"
  }
  if (bare === "::") {
    return "external_cloud"
  }

  const ipv4 = parseIpv4Octets(bare)
  if (ipv4 !== null) {
    const [a, b] = ipv4
    if (a === 0) return "external_cloud" // 0.0.0.0/8 (wildcard bind, non-loopback)
    if (a === 127) return "local_loopback" // 127.0.0.0/8
    if (a === 169 && b === 254) return "external_cloud" // 169.254.0.0/16 IMDS / link-local
    if (a === 10) return "private_lan" // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return "private_lan" // 172.16.0.0/12
    if (a === 192 && b === 168) return "private_lan" // 192.168.0.0/16
    return "external_cloud"
  }

  // IPv6 ULA fc00::/7 (strictly excludes fe80::/10 link-local and global unicast)
  if (bare.includes(":") && /^f[cd][0-9a-f]{2}:/i.test(bare)) {
    return "private_lan"
  }

  return "external_cloud"
}

function normalizeSupportedLevels(
  reasoning: boolean,
  levels: readonly ThinkingLevel[] | undefined,
): ThinkingLevel[] {
  if (!reasoning) return ["off"]
  if (levels !== undefined && levels.length > 0) {
    const unique = new Set<ThinkingLevel>(levels)
    const ordered = THINKING_LEVEL_ORDER.filter((level) => unique.has(level))
    return ordered.length > 0 ? ordered : ["off"]
  }
  return ["off", "minimal", "low", "medium", "high"]
}

function normalizeModelEntry(
  input: ModelRegistrationInput,
  sourceKind: ModelSourceKind,
): ModelCatalogEntry {
  const supportedThinkingLevels = normalizeSupportedLevels(
    input.reasoning,
    input.supportedThinkingLevels,
  )
  const requestedDefault = input.defaultThinkingLevel
  const defaultThinkingLevel: ThinkingLevel =
    requestedDefault !== undefined &&
    supportedThinkingLevels.includes(requestedDefault)
      ? requestedDefault
      : input.reasoning
        ? (supportedThinkingLevels.find((level) => level !== "off") ?? "off")
        : "off"

  const endpointHost = sanitizeEndpointHost(input.endpointUrl)
  const actualClass: InferenceDestinationClass =
    sourceKind === "explicit_mock" &&
    (!input.endpointUrl || input.endpointUrl.trim().length === 0)
      ? "local_loopback"
      : classifyEndpointHost(input.endpointUrl)
  const effectiveDestinationClass = maxDestinationClass(
    input.destinationClass,
    actualClass,
  )

  return modelCatalogEntrySchema.parse({
    providerId: input.providerId,
    modelId: input.modelId,
    displayName: input.displayName,
    sourceKind,
    api: input.api,
    destinationClass: effectiveDestinationClass,
    endpointHost,
    contextWindow: input.contextWindow ?? 128_000,
    maxOutputTokens: input.maxOutputTokens ?? 8_192,
    supportsImages: input.supportsImages,
    supportsTools: input.supportsTools,
    reasoning: input.reasoning,
    supportedThinkingLevels,
    defaultThinkingLevel,
    supportsAdaptiveThinking: input.supportsAdaptiveThinking ?? false,
    authReady: input.authReady ?? true,
    ...(input.isDefault === undefined ? {} : { isDefault: input.isDefault }),
  })
}

/**
 * Deterministic Pi Durable 1.7.0 thinking-level capability fallback:
 * 1. If reasoning is disabled on the target model, submit `"off"`.
 * 2. If `requested` is directly supported, submit `requested` (`fallbackApplied: false`).
 * 3. Otherwise walk down `THINKING_LEVEL_ORDER` (`max -> xhigh -> high -> medium -> low -> minimal -> off`)
 *    and select the highest supported level strictly lower than `requested`.
 * 4. If no lower level exists, fall back to `model.defaultThinkingLevel` or the lowest supported level.
 */
export function resolveThinkingLevelFallback(
  requested: ThinkingLevel,
  model: Pick<
    ModelCatalogEntry,
    "reasoning" | "supportedThinkingLevels" | "defaultThinkingLevel"
  >,
): ThinkingFallbackResolution {
  if (
    !model.reasoning ||
    model.supportedThinkingLevels.length === 0 ||
    (model.supportedThinkingLevels.length === 1 &&
      model.supportedThinkingLevels[0] === "off")
  ) {
    return {
      requestedThinkingLevel: requested,
      submittedThinkingLevel: "off",
      fallbackApplied: requested !== "off",
      reason: requested === "off" ? "supported" : "reasoning_disabled",
    }
  }

  if (model.supportedThinkingLevels.includes(requested)) {
    return {
      requestedThinkingLevel: requested,
      submittedThinkingLevel: requested,
      fallbackApplied: false,
      reason: "supported",
    }
  }

  const requestedIndex = THINKING_LEVEL_ORDER.indexOf(requested)
  for (let idx = requestedIndex - 1; idx >= 0; idx -= 1) {
    const candidate = THINKING_LEVEL_ORDER[idx]!
    if (model.supportedThinkingLevels.includes(candidate)) {
      return {
        requestedThinkingLevel: requested,
        submittedThinkingLevel: candidate,
        fallbackApplied: true,
        reason: "clamped_down",
      }
    }
  }

  const fallbackDefault = model.supportedThinkingLevels.includes(
    model.defaultThinkingLevel,
  )
    ? model.defaultThinkingLevel
    : model.supportedThinkingLevels[0]!

  return {
    requestedThinkingLevel: requested,
    submittedThinkingLevel: fallbackDefault,
    fallbackApplied: fallbackDefault !== requested,
    reason: "model_default",
  }
}

export interface EgressEvaluationInput {
  model: ModelCatalogEntry
  policy: EgressAuthorizationPolicy
  hasImagePayload: boolean
  hasTools: boolean
  requireTools?: boolean
  explicitMockEnabled?: boolean
}

export interface EgressEvaluationResult {
  allowed: true
  warnings: string[]
}

/**
 * Enforces host data-egress policy against the model's ACTUAL inference destination
 * and validates image/tool capability before a single byte is sent to a model driver.
 */
export function evaluateEgressPolicy(
  input: EgressEvaluationInput,
): EgressEvaluationResult {
  const policy = egressAuthorizationPolicySchema.parse(input.policy)
  const { model, hasImagePayload, hasTools, requireTools = false } = input

  if (
    model.sourceKind === "explicit_mock" &&
    policy.requireExplicitMockOptIn &&
    !input.explicitMockEnabled
  ) {
    throw new AgentRuntimeError(
      "MOCK_NOT_EXPLICITLY_ENABLED",
      `Model "${model.providerId}/${model.modelId}" uses explicit_mock source without explicit opt-in.`,
      {
        providerId: model.providerId,
        modelId: model.modelId,
        sourceKind: model.sourceKind,
      },
    )
  }

  const actualHostClass: InferenceDestinationClass =
    model.sourceKind === "explicit_mock" && model.endpointHost === null
      ? "local_loopback"
      : classifyEndpointHost(model.endpointHost)

  if (
    DESTINATION_EXPOSURE_RANK[actualHostClass] >
    DESTINATION_EXPOSURE_RANK[model.destinationClass]
  ) {
    throw new AgentRuntimeError(
      "EGRESS_DESTINATION_DENIED",
      `Endpoint host "${model.endpointHost ?? "(missing)"}" resolves to "${actualHostClass}", which exceeds declared destinationClass "${model.destinationClass}" for model "${model.providerId}/${model.modelId}".`,
      {
        reason: "ENDPOINT_DESTINATION_MISMATCH",
        providerId: model.providerId,
        modelId: model.modelId,
        endpointHost: model.endpointHost,
        declaredDestinationClass: model.destinationClass,
        actualDestinationClass: actualHostClass,
      },
    )
  }

  const effectiveDestination = maxDestinationClass(
    model.destinationClass,
    actualHostClass,
  )

  if (!policy.allowedDestinations.includes(effectiveDestination)) {
    throw new AgentRuntimeError(
      "EGRESS_DESTINATION_DENIED",
      `Inference destination "${effectiveDestination}" for model "${model.providerId}/${model.modelId}" is not authorized by host egress policy.`,
      {
        reason: "DESTINATION_CLASS_NOT_ALLOWED",
        providerId: model.providerId,
        modelId: model.modelId,
        destinationClass: effectiveDestination,
        allowedDestinations: policy.allowedDestinations,
      },
    )
  }

  if (effectiveDestination === "external_cloud") {
    if (!policy.allowCloudText) {
      throw new AgentRuntimeError(
        "EGRESS_DESTINATION_DENIED",
        `External cloud text inference is denied by host egress policy for model "${model.providerId}/${model.modelId}".`,
        {
          reason: "CLOUD_TEXT_EGRESS_DENIED",
          providerId: model.providerId,
          modelId: model.modelId,
          destinationClass: effectiveDestination,
        },
      )
    }
    if (hasImagePayload && !policy.allowCloudImages) {
      throw new AgentRuntimeError(
        "EGRESS_DESTINATION_DENIED",
        `External cloud image egress is denied by host egress policy for model "${model.providerId}/${model.modelId}".`,
        {
          reason: "CLOUD_IMAGE_EGRESS_DENIED",
          providerId: model.providerId,
          modelId: model.modelId,
          destinationClass: effectiveDestination,
        },
      )
    }
  }

  if (hasImagePayload && !model.supportsImages) {
    throw new AgentRuntimeError(
      "MODEL_IMAGE_UNSUPPORTED",
      `Model "${model.providerId}/${model.modelId}" does not support image payloads; refusing to silently drop medical/clinical images.`,
      {
        providerId: model.providerId,
        modelId: model.modelId,
        supportsImages: false,
      },
    )
  }

  const warnings: string[] = []
  if (!model.supportsTools) {
    if (requireTools) {
      throw new AgentRuntimeError(
        "MODEL_TOOLS_UNSUPPORTED",
        `Model "${model.providerId}/${model.modelId}" does not support tool calling required by this turn.`,
        {
          providerId: model.providerId,
          modelId: model.modelId,
          supportsTools: false,
        },
      )
    }
    if (hasTools) {
      warnings.push(
        `MODEL_TOOLS_UNSUPPORTED: tools omitted because "${model.providerId}/${model.modelId}" does not support tool calls.`,
      )
    }
  }

  return { allowed: true, warnings }
}

export class ModelCatalogService {
  readonly #entries = new Map<string, ModelCatalogEntry>()
  readonly #explicitMockEnabled: boolean

  constructor(options: ModelCatalogOptions = {}) {
    this.#explicitMockEnabled = options.allowExplicitMock === true

    for (const entry of options.serverConfigModels ?? []) {
      this.#register(normalizeModelEntry(entry, "server_config"))
    }

    for (const entry of options.userConfigModels ?? []) {
      this.#register(normalizeModelEntry(entry, "user_config"))
    }

    const approvedIds =
      options.approvedLocalCliProviderIds !== undefined
        ? new Set(options.approvedLocalCliProviderIds)
        : null

    for (const entry of options.approvedLocalCliModels ?? []) {
      if (approvedIds !== null && !approvedIds.has(entry.providerId)) {
        continue
      }
      const actualClass = classifyEndpointHost(entry.endpointUrl)
      if (
        entry.destinationClass === "external_cloud" ||
        actualClass === "external_cloud" ||
        DESTINATION_EXPOSURE_RANK[actualClass] >
          DESTINATION_EXPOSURE_RANK[entry.destinationClass]
      ) {
        // Approved local CLI providers must target a verified loopback or private LAN host
        // and cannot spoof a lower-exposure destinationClass.
        continue
      }
      this.#register(normalizeModelEntry(entry, "approved_local_cli"))
    }

    if (this.#explicitMockEnabled) {
      const mockModels =
        options.explicitMockModels && options.explicitMockModels.length > 0
          ? options.explicitMockModels
          : [DEFAULT_EXPLICIT_MOCK_MODEL]
      for (const entry of mockModels) {
        this.#register(normalizeModelEntry(entry, "explicit_mock"))
      }
    }
  }

  get explicitMockEnabled(): boolean {
    return this.#explicitMockEnabled
  }

  #key(providerId: string, modelId: string): string {
    return `${providerId}::${modelId}`
  }

  #register(entry: ModelCatalogEntry): void {
    this.#entries.set(this.#key(entry.providerId, entry.modelId), entry)
  }

  listModels(filter?: {
    sourceKind?: ModelSourceKind
    destinationClass?: InferenceDestinationClass
    supportsImages?: boolean
    supportsTools?: boolean
  }): ModelCatalogEntry[] {
    const all = Array.from(this.#entries.values())
    return all
      .filter((entry) => {
        if (filter?.sourceKind && entry.sourceKind !== filter.sourceKind) {
          return false
        }
        if (
          filter?.destinationClass &&
          entry.destinationClass !== filter.destinationClass
        ) {
          return false
        }
        if (
          filter?.supportsImages !== undefined &&
          entry.supportsImages !== filter.supportsImages
        ) {
          return false
        }
        if (
          filter?.supportsTools !== undefined &&
          entry.supportsTools !== filter.supportsTools
        ) {
          return false
        }
        return true
      })
      .sort((a, b) => {
        const providerCmp = a.providerId.localeCompare(b.providerId)
        if (providerCmp !== 0) return providerCmp
        return a.modelId.localeCompare(b.modelId)
      })
  }

  resolveModel(selector: {
    providerId: string
    modelId: string
  }): ModelCatalogEntry {
    const exact = this.#entries.get(
      this.#key(selector.providerId, selector.modelId),
    )
    if (exact) return exact

    if (
      !this.#explicitMockEnabled &&
      (selector.providerId === "explicit-mock" ||
        selector.providerId.includes("mock") ||
        selector.modelId.startsWith("mock-"))
    ) {
      throw new AgentRuntimeError(
        "MOCK_NOT_EXPLICITLY_ENABLED",
        `Explicit mock model "${selector.providerId}/${selector.modelId}" cannot be selected unless allowExplicitMock is enabled.`,
        {
          providerId: selector.providerId,
          modelId: selector.modelId,
        },
      )
    }

    throw new AgentRuntimeError(
      "MODEL_NOT_FOUND",
      `Model "${selector.providerId}/${selector.modelId}" was not found in the host model catalog.`,
      {
        providerId: selector.providerId,
        modelId: selector.modelId,
      },
    )
  }

  resolveDefaultModel(): ModelCatalogEntry {
    const all = this.listModels()
    const explicitDefault = all.find((entry) => entry.isDefault === true)
    if (explicitDefault) return explicitDefault
    const nonMock = all.find((entry) => entry.sourceKind !== "explicit_mock")
    if (nonMock) return nonMock
    if (all[0]) return all[0]
    throw new AgentRuntimeError(
      "MODEL_NOT_FOUND",
      "No models are registered in the host model catalog.",
    )
  }
}

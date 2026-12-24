import { existsSync, readFileSync } from "node:fs"
import {
  type ArtifactRef,
  type PlaneOnPlaneSide,
  type Vec3,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, type ProjectClient } from "@medical-spatial/sdk"
import {
  LIVER_REMNANT_AB_MODULE_ID,
  LiverRemnantAbRunInputSchema,
  LiverRemnantOptionalLesionsInputSchema,
  LiverRemnantPlanSpecSchema,
  LiverRemnantRoleBindingInputSchema,
  type LiverRemnantAbRunInput,
  type LiverRemnantPlanSpec,
  type LiverRemnantRoleBindingInput,
  getStudyModule,
  listStudyModuleRuns,
  listStudyModules,
  runLiverRemnantAb,
} from "@medical-spatial/study-modules"

export interface ModuleCommandIo {
  readonly stdout: (chunk: string) => void
  readonly stderr: (chunk: string) => void
  readonly signal?: AbortSignal
}

export interface ModuleCommandFlagValues {
  readonly input?: string
  readonly "spec-json"?: string
  readonly volume?: string
  readonly segmentation?: string
  readonly "whole-liver"?: string
  readonly "reference-remnant"?: string
  readonly lesions?: string
  readonly "plan-a-json"?: string
  readonly "plan-b-json"?: string
  readonly origin?: string
  readonly normal?: string
  readonly "remnant-side"?: string
  readonly "on-plane-side"?: string
  readonly "frame-id"?: string
  readonly "tolerance-mm"?: string
  readonly "swap-ab"?: boolean
  readonly "no-persist"?: boolean
  readonly "idempotency-key"?: string
  readonly "measurement-id"?: string
  readonly name?: string
  readonly module?: string
  readonly limit?: string
}

function invalidArg(
  message: string,
  operationId = "module.run",
): MedicalSpatialApiError {
  return new MedicalSpatialApiError({
    code: "INVALID_ARGUMENT",
    message: sanitizePublicMessage(message, "Invalid module CLI arguments."),
    httpStatus: 400,
    retryable: false,
    operationId,
  })
}

function formatSchemaIssue(
  label: string,
  issues: ReadonlyArray<{ readonly path: readonly PropertyKey[]; readonly message: string }>,
): string {
  const first = issues[0]
  if (!first) return `${label} is invalid.`
  const path =
    first.path.length > 0 ? `.${first.path.map(String).join(".")}` : ""
  return `${label}${path}: ${first.message}`
}

function parsePinnedRef(raw: string, label: string): ArtifactRef {
  const trimmed = raw.trim()
  const atIndex = trimmed.lastIndexOf("@")
  if (atIndex <= 0 || atIndex === trimmed.length - 1) {
    throw invalidArg(
      `${label} must use "<artifactId>@<revision>" syntax (e.g. vol-001@1).`,
    )
  }
  const id = trimmed.slice(0, atIndex).trim()
  const revToken = trimmed.slice(atIndex + 1).trim()
  if (!revToken) {
    throw invalidArg(
      `${label} revision must be a positive integer ("<artifactId>@<revision>").`,
    )
  }
  const revision = Number(revToken)
  if (!id || !Number.isInteger(revision) || revision < 1) {
    throw invalidArg(
      `${label} revision must be a positive integer ("<artifactId>@<revision>").`,
    )
  }
  return { id, revision }
}

function coerceArtifactRef(value: unknown, label: string): ArtifactRef {
  if (typeof value === "string") {
    return parsePinnedRef(value, label)
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    if (
      typeof obj.id === "string" &&
      obj.id.trim().length > 0 &&
      typeof obj.revision === "number" &&
      Number.isInteger(obj.revision) &&
      obj.revision >= 1
    ) {
      return { id: obj.id.trim(), revision: obj.revision }
    }
  }
  throw invalidArg(
    `${label} must be an ArtifactRef ({ id, revision }) or "<id>@<rev>" string.`,
  )
}

function parseVec3Csv(raw: string, flagName: string): Vec3 {
  const rawParts = raw.split(",").map((p) => p.trim())
  if (rawParts.length !== 3 || rawParts.some((p) => p.length === 0)) {
    throw invalidArg(
      `Flag "--${flagName}" must contain 3 non-empty comma-separated finite numbers.`,
    )
  }
  const nums = rawParts.map((p) => Number(p))
  if (nums.some((n) => !Number.isFinite(n))) {
    throw invalidArg(
      `Flag "--${flagName}" must contain 3 comma-separated finite numbers.`,
    )
  }
  return [nums[0], nums[1], nums[2]]
}

function parseNonEmptySegmentCsv(raw: string, flagName: string): string[] {
  const parts = raw.split(",").map((s) => s.trim())
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw invalidArg(
      `Flag "--${flagName}" must contain non-empty comma-separated segmentId values.`,
    )
  }
  return parts
}

function parseRoleBindingFlag(
  raw: string,
  defaultSegRef: ArtifactRef | undefined,
  flagName: string,
): LiverRemnantRoleBindingInput {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw invalidArg(`Flag "--${flagName}" cannot be empty.`)
  }
  const colonIdx = trimmed.indexOf(":")
  if (colonIdx > 0) {
    const segRaw = trimmed.slice(0, colonIdx)
    const idsRaw = trimmed.slice(colonIdx + 1)
    const segmentIds = parseNonEmptySegmentCsv(idsRaw, flagName)
    return {
      segmentation: parsePinnedRef(segRaw, `--${flagName} segmentation`),
      segmentIds,
    }
  }
  if (!defaultSegRef) {
    throw invalidArg(
      `Flag "--${flagName}" requires "<segId>@<rev>:<segmentId[,...]>" or "--segmentation <segId>@<rev>".`,
    )
  }
  const segmentIds = parseNonEmptySegmentCsv(trimmed, flagName)
  return {
    segmentation: defaultSegRef,
    segmentIds,
  }
}

function parseJsonSpecSource(
  rawInput: string | undefined,
  rawSpecJson: string | undefined,
): Record<string, unknown> {
  if (rawInput !== undefined && rawSpecJson !== undefined) {
    throw invalidArg('Specify either "--input" or "--spec-json", not both.')
  }
  if (rawSpecJson !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawSpecJson)
    } catch {
      throw invalidArg('Flag "--spec-json" must contain valid JSON.')
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw invalidArg('Flag "--spec-json" must be a JSON object.')
    }
    return parsed as Record<string, unknown>
  }
  if (rawInput !== undefined) {
    let text = rawInput
    if (rawInput.startsWith("@")) {
      const filePath = rawInput.slice(1)
      if (!filePath) {
        throw invalidArg(
          'Flag "--input" with "@" prefix must specify a JSON file path.',
        )
      }
      try {
        text = readFileSync(filePath, "utf8")
      } catch {
        throw invalidArg("Unable to read JSON file specified by --input.")
      }
    } else if (!rawInput.trim().startsWith("{")) {
      if (existsSync(rawInput)) {
        try {
          text = readFileSync(rawInput, "utf8")
        } catch {
          throw invalidArg("Unable to read JSON file specified by --input.")
        }
      } else {
        throw invalidArg(
          'Flag "--input" must be an existing JSON file path, "@<file>", or inline JSON object.',
        )
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw invalidArg('Flag "--input" must contain valid JSON.')
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw invalidArg('Flag "--input" must be a JSON object.')
    }
    return parsed as Record<string, unknown>
  }
  return {}
}

function coercePlanSpec(raw: unknown, label: string): LiverRemnantPlanSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalidArg(`${label} must be a JSON object.`)
  }
  const obj = raw as Record<string, unknown>
  const normalized: Record<string, unknown> = { ...obj }
  if (obj.kind === "reference-mask" && obj.segmentation !== undefined) {
    normalized.segmentation = coerceArtifactRef(
      obj.segmentation,
      `${label}.segmentation`,
    )
  }
  const parsed = LiverRemnantPlanSpecSchema.safeParse(normalized)
  if (!parsed.success) {
    throw invalidArg(formatSchemaIssue(label, parsed.error.issues))
  }
  return parsed.data
}

function parsePlanJsonFlag(
  raw: string,
  flagName: string,
): LiverRemnantPlanSpec {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw invalidArg(`Flag "--${flagName}" must be valid JSON.`)
  }
  return coercePlanSpec(parsed, `--${flagName}`)
}

function coerceRoleBinding(
  raw: unknown,
  label: string,
  allowEmptySegmentIds = false,
): LiverRemnantRoleBindingInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalidArg(
      `${label} must be an object with segmentation and segmentIds.`,
    )
  }
  const obj = raw as Record<string, unknown>
  const normalized: Record<string, unknown> = {
    ...obj,
    segmentation: coerceArtifactRef(obj.segmentation, `${label}.segmentation`),
  }
  // roleBindings entries include a roleId key; strip only that known routing key
  delete normalized.roleId
  const schema = allowEmptySegmentIds
    ? LiverRemnantOptionalLesionsInputSchema
    : LiverRemnantRoleBindingInputSchema
  const parsed = schema.safeParse(normalized)
  if (!parsed.success) {
    throw invalidArg(formatSchemaIssue(label, parsed.error.issues))
  }
  return parsed.data
}

function extractRoleBindingFromArray(
  roles: unknown,
  roleId: string,
  allowEmptySegmentIds = false,
): LiverRemnantRoleBindingInput | undefined {
  if (roles === undefined) return undefined
  if (!Array.isArray(roles)) {
    throw invalidArg("roleBindings/roles must be an array of role objects.")
  }
  const found = roles.find(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).roleId === roleId,
  )
  if (!found) return undefined
  return coerceRoleBinding(found, `roleBindings[${roleId}]`, allowEmptySegmentIds)
}

function parsePlaneOverridesFromFlags(values: ModuleCommandFlagValues): {
  readonly hasAnyPlaneFlag: boolean
  readonly origin?: Vec3
  readonly normal?: Vec3
  readonly remnantSide?: "positive" | "negative"
  readonly onPlaneSide?: PlaneOnPlaneSide
  readonly frameId?: string
  readonly planeToleranceMm?: number
} {
  const hasAnyPlaneFlag =
    values.origin !== undefined ||
    values.normal !== undefined ||
    values["remnant-side"] !== undefined ||
    values["on-plane-side"] !== undefined ||
    values["frame-id"] !== undefined ||
    values["tolerance-mm"] !== undefined

  if (!hasAnyPlaneFlag) {
    return { hasAnyPlaneFlag: false }
  }

  const origin =
    values.origin !== undefined
      ? parseVec3Csv(values.origin, "origin")
      : undefined
  const normal =
    values.normal !== undefined
      ? parseVec3Csv(values.normal, "normal")
      : undefined

  let remnantSide: "positive" | "negative" | undefined
  if (values["remnant-side"] !== undefined) {
    const rawSide = values["remnant-side"].trim().toLowerCase()
    if (rawSide !== "positive" && rawSide !== "negative") {
      throw invalidArg(
        'Flag "--remnant-side" must be "positive" or "negative".',
      )
    }
    remnantSide = rawSide
  }

  let onPlaneSide: PlaneOnPlaneSide | undefined
  if (values["on-plane-side"] !== undefined) {
    const rawOnPlane = values["on-plane-side"].trim().toLowerCase()
    if (rawOnPlane !== "positive" && rawOnPlane !== "negative") {
      throw invalidArg(
        'Flag "--on-plane-side" must be "positive" or "negative".',
      )
    }
    onPlaneSide = rawOnPlane
  }

  let frameId: string | undefined
  if (values["frame-id"] !== undefined) {
    const trimmed = values["frame-id"].trim()
    if (!trimmed) {
      throw invalidArg('Flag "--frame-id" cannot be empty.')
    }
    frameId = trimmed
  }

  let planeToleranceMm: number | undefined
  if (values["tolerance-mm"] !== undefined) {
    const tolRaw = values["tolerance-mm"].trim()
    if (tolRaw.length === 0) {
      throw invalidArg(
        'Flag "--tolerance-mm" must be a non-negative finite number.',
      )
    }
    const tolNum = Number(tolRaw)
    if (!Number.isFinite(tolNum) || tolNum < 0) {
      throw invalidArg(
        'Flag "--tolerance-mm" must be a non-negative finite number.',
      )
    }
    planeToleranceMm = tolNum
  }

  return {
    hasAnyPlaneFlag: true,
    origin,
    normal,
    remnantSide,
    onPlaneSide,
    frameId,
    planeToleranceMm,
  }
}

function buildLiverRemnantInput(
  values: ModuleCommandFlagValues,
  signal?: AbortSignal,
): LiverRemnantAbRunInput {
  const spec = parseJsonSpecSource(values.input, values["spec-json"])
  const defaultSegRef =
    values.segmentation !== undefined
      ? parsePinnedRef(values.segmentation, "--segmentation")
      : undefined

  // volumeRef (CLI flag takes precedence over JSON spec)
  const volumeRaw =
    values.volume !== undefined
      ? values.volume
      : spec.volumeRef !== undefined
        ? spec.volumeRef
        : spec.volume
  if (volumeRaw === undefined || volumeRaw === null || volumeRaw === "") {
    throw invalidArg(
      'Required volume reference missing: pass "--volume <volId>@<rev>" or include "volumeRef" in --input/--spec-json.',
    )
  }
  const volumeRef = coerceArtifactRef(volumeRaw, "volumeRef")

  // wholeLiver (CLI flag takes precedence over JSON spec)
  const roleArray = spec.roleBindings ?? spec.roles
  const wholeLiver =
    values["whole-liver"] !== undefined
      ? parseRoleBindingFlag(values["whole-liver"], defaultSegRef, "whole-liver")
      : spec.wholeLiver !== undefined
        ? coerceRoleBinding(spec.wholeLiver, "wholeLiver", false)
        : extractRoleBindingFromArray(roleArray, "whole_liver", false)

  if (!wholeLiver) {
    throw invalidArg(
      'Required whole_liver role missing: pass "--whole-liver <seg@rev:id>" or include "wholeLiver" in --input/--spec-json.',
    )
  }

  // lesions (optional; empty segmentIds[] accepted consistently with SDK)
  let lesions: LiverRemnantRoleBindingInput | null = null
  if (values.lesions !== undefined) {
    lesions = parseRoleBindingFlag(values.lesions, defaultSegRef, "lesions")
  } else if (spec.lesions !== undefined && spec.lesions !== null) {
    lesions = coerceRoleBinding(spec.lesions, "lesions", true)
  } else {
    const fromRoles = extractRoleBindingFromArray(roleArray, "lesions", true)
    if (fromRoles) lesions = fromRoles
  }

  // planA: --plan-a-json > --reference-remnant > spec.planA > roleBindings[reference_remnant]
  let planA: LiverRemnantPlanSpec | undefined
  if (values["plan-a-json"] !== undefined) {
    planA = parsePlanJsonFlag(values["plan-a-json"], "plan-a-json")
  } else if (values["reference-remnant"] !== undefined) {
    const refBinding = parseRoleBindingFlag(
      values["reference-remnant"],
      defaultSegRef,
      "reference-remnant",
    )
    planA = {
      kind: "reference-mask",
      segmentation: refBinding.segmentation,
      segmentIds: refBinding.segmentIds,
    }
  } else if (spec.planA !== undefined) {
    planA = coercePlanSpec(spec.planA, "planA")
  } else {
    const refFromRoles = extractRoleBindingFromArray(
      roleArray,
      "reference_remnant",
      false,
    )
    if (refFromRoles) {
      planA = {
        kind: "reference-mask",
        segmentation: refFromRoles.segmentation,
        segmentIds: refFromRoles.segmentIds,
      }
    }
  }

  // planB: --plan-b-json > explicit CLI plane flags (override/merge over spec.planB) > spec.planB
  const specPlanB =
    spec.planB !== undefined ? coercePlanSpec(spec.planB, "planB") : undefined
  const planeFlags = parsePlaneOverridesFromFlags(values)

  let planB: LiverRemnantPlanSpec | undefined
  if (values["plan-b-json"] !== undefined) {
    planB = parsePlanJsonFlag(values["plan-b-json"], "plan-b-json")
  } else if (planeFlags.hasAnyPlaneFlag) {
    const basePlane = specPlanB?.kind === "plane" ? specPlanB : undefined
    const mergedOrigin = planeFlags.origin ?? basePlane?.planeOriginLPS
    const mergedNormal = planeFlags.normal ?? basePlane?.planeNormalLPS
    if (!mergedOrigin || !mergedNormal) {
      throw invalidArg(
        'Plane plan requires both "--origin <x,y,z>" and "--normal <nx,ny,nz>".',
      )
    }
    const mergedRemnantSide =
      planeFlags.remnantSide ?? basePlane?.remnantSide ?? "positive"
    const mergedOnPlaneSide = planeFlags.onPlaneSide ?? basePlane?.onPlaneSide
    const mergedFrameId = planeFlags.frameId ?? basePlane?.frameId
    const mergedTolerance =
      planeFlags.planeToleranceMm ?? basePlane?.planeToleranceMm
    planB = coercePlanSpec(
      {
        kind: "plane",
        ...(basePlane?.label ? { label: basePlane.label } : {}),
        planeOriginLPS: mergedOrigin,
        planeNormalLPS: mergedNormal,
        remnantSide: mergedRemnantSide,
        ...(mergedOnPlaneSide !== undefined
          ? { onPlaneSide: mergedOnPlaneSide }
          : {}),
        ...(mergedFrameId !== undefined ? { frameId: mergedFrameId } : {}),
        ...(mergedTolerance !== undefined
          ? { planeToleranceMm: mergedTolerance }
          : {}),
      },
      "planB",
    )
  } else if (specPlanB !== undefined) {
    planB = specPlanB
  }

  if (!planA) {
    throw invalidArg(
      'Plan A is required: pass "--reference-remnant", "--plan-a-json", or "planA" in --input/--spec-json.',
    )
  }
  if (!planB) {
    throw invalidArg(
      'Plan B is required: pass "--origin"+"--normal", "--plan-b-json", or "planB" in --input/--spec-json.',
    )
  }

  const finalPlanA = values["swap-ab"] ? planB : planA
  const finalPlanB = values["swap-ab"] ? planA : planB

  // Strictly reject non-boolean spec.persist instead of silently coercing
  if (spec.persist !== undefined && typeof spec.persist !== "boolean") {
    throw invalidArg('Field "persist" must be a boolean.')
  }
  const persist =
    values["no-persist"] === true
      ? false
      : spec.persist !== undefined
        ? spec.persist
        : true

  const candidate: Record<string, unknown> = {
    volumeRef,
    wholeLiver,
    ...(lesions ? { lesions } : {}),
    planA: finalPlanA,
    planB: finalPlanB,
    persist,
  }

  if (values["idempotency-key"] !== undefined) {
    candidate.idempotencyKeyPrefix = values["idempotency-key"]
  } else if (spec.idempotencyKeyPrefix !== undefined) {
    candidate.idempotencyKeyPrefix = spec.idempotencyKeyPrefix
  }

  if (values["measurement-id"] !== undefined) {
    candidate.measurementArtifactId = values["measurement-id"]
  } else if (spec.measurementArtifactId !== undefined) {
    candidate.measurementArtifactId = spec.measurementArtifactId
  }

  if (values.name !== undefined) {
    candidate.name = values.name
  } else if (spec.name !== undefined) {
    candidate.name = spec.name
  }

  const validated = LiverRemnantAbRunInputSchema.safeParse(candidate)
  if (!validated.success) {
    throw invalidArg(formatSchemaIssue("input", validated.error.issues))
  }

  return {
    ...validated.data,
    signal,
  }
}

export function handleModuleListCommand(params: {
  readonly jsonMode: boolean
  readonly io: ModuleCommandIo
}): number {
  const modules = listStudyModules()
  if (params.jsonMode) {
    params.io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          operationId: "module.list",
          data: {
            modules,
            count: modules.length,
          },
        },
        null,
        2,
      )}\n`,
    )
  } else {
    params.io.stdout(`Study Modules (${modules.length}):\n`)
    for (const m of modules) {
      const roles = m.roles
        .map((r) => `${r.roleId}${r.required ? "*" : ""}`)
        .join(", ")
      params.io.stdout(
        `  - ${m.moduleId}@${m.version} [${m.domain}] ${m.title} (roles: ${roles})\n`,
      )
    }
  }
  return 0
}

export async function handleModuleRunCommand(params: {
  readonly positionals: readonly string[]
  readonly values: ModuleCommandFlagValues
  readonly jsonMode: boolean
  readonly io: ModuleCommandIo
  readonly projectClient: ProjectClient
}): Promise<number> {
  const { positionals, values, jsonMode, io, projectClient } = params
  const moduleId = (positionals[2] ?? values.module ?? "").trim()
  if (!moduleId) {
    throw invalidArg(
      'Module ID is required: "medical module run <moduleId> ..." (e.g. liver.remnant-ab).',
    )
  }
  const manifest = getStudyModule(moduleId)
  if (!manifest) {
    throw invalidArg(
      `Unknown study module "${moduleId}". Run "medical module list" to inspect available modules.`,
    )
  }
  if (manifest.moduleId !== LIVER_REMNANT_AB_MODULE_ID) {
    throw invalidArg(
      `Study module "${manifest.moduleId}" does not have a CLI runner configured.`,
    )
  }

  const input = buildLiverRemnantInput(values, io.signal)
  const record = await runLiverRemnantAb(projectClient, input)

  if (jsonMode) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          operationId: `module.run.${manifest.moduleId}`,
          data: record,
        },
        null,
        2,
      )}\n`,
    )
  } else {
    const r = record.results
    const sign = (n: number) => (n > 0 ? `+${n.toFixed(3)}` : n.toFixed(3))
    io.stdout(
      `Module ${record.moduleId}@${record.moduleVersion} on ${record.volumeRef.id}@${record.volumeRef.revision}\n`,
    )
    io.stdout(
      `  Whole Liver: ${r.wholeLiverVolumeMl.toFixed(3)} mL (functional ${r.functionalWholeLiverVolumeMl.toFixed(3)} mL)\n`,
    )
    io.stdout(
      `  Plan A (${r.planA.label}): ${r.planA.remnantVolumeMl.toFixed(3)} mL (${r.planA.remnantFractionPct.toFixed(2)}%) | functional ${r.planA.functionalRemnantVolumeMl.toFixed(3)} mL (${r.planA.functionalRemnantFractionPct.toFixed(2)}%)\n`,
    )
    io.stdout(
      `  Plan B (${r.planB.label}): ${r.planB.remnantVolumeMl.toFixed(3)} mL (${r.planB.remnantFractionPct.toFixed(2)}%) | functional ${r.planB.functionalRemnantVolumeMl.toFixed(3)} mL (${r.planB.functionalRemnantFractionPct.toFixed(2)}%)\n`,
    )
    io.stdout(
      `  Delta (B - A): ${sign(r.deltaBMinusA.remnantVolumeMl)} mL (${sign(r.deltaBMinusA.remnantFractionPct)}%) | functional ${sign(r.deltaBMinusA.functionalRemnantVolumeMl)} mL (${sign(r.deltaBMinusA.functionalRemnantFractionPct)}%)\n`,
    )
    if (record.recordArtifactRef) {
      io.stdout(
        `  Persisted Record: ${record.recordArtifactRef.id}@${record.recordArtifactRef.revision}\n`,
      )
    }
  }
  return 0
}

export async function handleModuleRunsCommand(params: {
  readonly values: ModuleCommandFlagValues
  readonly jsonMode: boolean
  readonly io: ModuleCommandIo
  readonly projectClient: ProjectClient
}): Promise<number> {
  const { values, jsonMode, io, projectClient } = params
  const moduleFilter = values.module?.trim() || undefined
  let volumeIdFilter: string | undefined
  if (values.volume?.trim()) {
    const vRaw = values.volume.trim()
    const atIdx = vRaw.lastIndexOf("@")
    volumeIdFilter = atIdx > 0 ? vRaw.slice(0, atIdx).trim() : vRaw
  }
  let limit: number | undefined
  if (values.limit !== undefined) {
    const trimmed = values.limit.trim()
    if (!trimmed) {
      throw invalidArg('Flag "--limit" must be a positive integer.', "module.runs")
    }
    const parsedLimit = Number(trimmed)
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
      throw invalidArg('Flag "--limit" must be a positive integer.', "module.runs")
    }
    limit = parsedLimit
  }
  const runs = await listStudyModuleRuns(projectClient, {
    ...(moduleFilter ? { moduleId: moduleFilter } : {}),
    ...(volumeIdFilter ? { volumeId: volumeIdFilter } : {}),
    ...(limit !== undefined ? { limit } : {}),
    signal: io.signal,
  })
  if (jsonMode) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          operationId: "module.runs",
          data: { runs, count: runs.length },
        },
        null,
        2,
      )}\n`,
    )
  } else {
    io.stdout(`Persisted Study Module Runs (${runs.length}):\n`)
    for (const run of runs) {
      const refStr = run.recordArtifactRef
        ? `${run.recordArtifactRef.id}@${run.recordArtifactRef.revision}`
        : "(unpersisted)"
      io.stdout(
        `  - ${refStr} ${run.moduleId}@${run.moduleVersion} vol=${run.volumeRef.id}@${run.volumeRef.revision} at=${run.createdAt}\n`,
      )
    }
  }
  return 0
}

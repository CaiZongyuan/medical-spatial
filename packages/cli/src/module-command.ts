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

function parsePinnedRef(raw: string, label: string): ArtifactRef {
  const trimmed = raw.trim()
  const atIndex = trimmed.lastIndexOf("@")
  if (atIndex <= 0 || atIndex === trimmed.length - 1) {
    throw invalidArg(
      `${label} must use "<artifactId>@<revision>" syntax (e.g. vol-001@1).`,
    )
  }
  const id = trimmed.slice(0, atIndex).trim()
  const revision = Number(trimmed.slice(atIndex + 1).trim())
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
  const parts = raw.split(",").map((p) => Number(p.trim()))
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    throw invalidArg(
      `Flag "--${flagName}" must contain 3 comma-separated finite numbers.`,
    )
  }
  return [parts[0], parts[1], parts[2]]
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
    const segmentIds = idsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    if (segmentIds.length === 0) {
      throw invalidArg(
        `Flag "--${flagName}" must list at least one segmentId after ":".`,
      )
    }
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
  const segmentIds = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  if (segmentIds.length === 0) {
    throw invalidArg(
      `Flag "--${flagName}" must list at least one segmentId.`,
    )
  }
  return {
    segmentation: defaultSegRef,
    segmentIds,
  }
}

function parseJsonSpecSource(
  rawInput: string | undefined,
  rawSpecJson: string | undefined,
): Record<string, unknown> {
  if (rawInput && rawSpecJson) {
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
        throw invalidArg('Flag "--input" with "@" prefix must specify a JSON file path.')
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

function coercePlanSpec(raw: unknown, label: string): LiverRemnantPlanSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalidArg(`${label} must be a JSON object.`)
  }
  const obj = raw as Record<string, unknown>
  if (obj.kind === "reference-mask") {
    const segmentation = coerceArtifactRef(
      obj.segmentation,
      `${label}.segmentation`,
    )
    const segIds = Array.isArray(obj.segmentIds)
      ? obj.segmentIds
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim())
      : []
    if (segIds.length === 0) {
      throw invalidArg(`${label}.segmentIds must be a non-empty string array.`)
    }
    return {
      kind: "reference-mask",
      ...(typeof obj.label === "string" ? { label: obj.label } : {}),
      segmentation,
      segmentIds: segIds,
    }
  }
  if (obj.kind === "plane") {
    const origin = obj.planeOriginLPS
    const normal = obj.planeNormalLPS
    if (
      !Array.isArray(origin) ||
      origin.length !== 3 ||
      !origin.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      throw invalidArg(`${label}.planeOriginLPS must be a 3-number array.`)
    }
    if (
      !Array.isArray(normal) ||
      normal.length !== 3 ||
      !normal.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      throw invalidArg(`${label}.planeNormalLPS must be a 3-number array.`)
    }
    const side = obj.remnantSide
    if (side !== "positive" && side !== "negative") {
      throw invalidArg(`${label}.remnantSide must be "positive" or "negative".`)
    }
    return {
      kind: "plane",
      ...(typeof obj.label === "string" ? { label: obj.label } : {}),
      planeOriginLPS: [origin[0], origin[1], origin[2]],
      planeNormalLPS: [normal[0], normal[1], normal[2]],
      remnantSide: side,
      ...(obj.onPlaneSide === "positive" || obj.onPlaneSide === "negative"
        ? { onPlaneSide: obj.onPlaneSide }
        : {}),
      ...(typeof obj.frameId === "string" ? { frameId: obj.frameId } : {}),
      ...(typeof obj.planeToleranceMm === "number"
        ? { planeToleranceMm: obj.planeToleranceMm }
        : {}),
    }
  }
  throw invalidArg(`${label}.kind must be "reference-mask" or "plane".`)
}

function coerceRoleBinding(
  raw: unknown,
  label: string,
): LiverRemnantRoleBindingInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalidArg(`${label} must be an object with segmentation and segmentIds.`)
  }
  const obj = raw as Record<string, unknown>
  const segmentation = coerceArtifactRef(
    obj.segmentation,
    `${label}.segmentation`,
  )
  const segmentIds = Array.isArray(obj.segmentIds)
    ? obj.segmentIds
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim())
    : []
  if (segmentIds.length === 0) {
    throw invalidArg(`${label}.segmentIds must be a non-empty string array.`)
  }
  return { segmentation, segmentIds }
}

function extractRoleBindingFromArray(
  roles: unknown,
  roleId: string,
): LiverRemnantRoleBindingInput | undefined {
  if (!Array.isArray(roles)) return undefined
  const found = roles.find(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      (entry as Record<string, unknown>).roleId === roleId,
  )
  if (!found) return undefined
  return coerceRoleBinding(found, `roleBindings[${roleId}]`)
}

function buildLiverRemnantInput(
  values: ModuleCommandFlagValues,
  signal?: AbortSignal,
): LiverRemnantAbRunInput {
  const spec = parseJsonSpecSource(values.input, values["spec-json"])
  const defaultSegRef = values.segmentation?.trim()
    ? parsePinnedRef(values.segmentation, "--segmentation")
    : undefined

  // volumeRef
  const volumeRaw = values.volume?.trim() || spec.volumeRef || spec.volume
  if (!volumeRaw) {
    throw invalidArg(
      'Required volume reference missing: pass "--volume <volId>@<rev>" or include "volumeRef" in --input/--spec-json.',
    )
  }
  const volumeRef = coerceArtifactRef(volumeRaw, "volumeRef")

  // wholeLiver
  const roleArray = spec.roleBindings ?? spec.roles
  const wholeLiver = values["whole-liver"]?.trim()
    ? parseRoleBindingFlag(values["whole-liver"], defaultSegRef, "whole-liver")
    : spec.wholeLiver
      ? coerceRoleBinding(spec.wholeLiver, "wholeLiver")
      : extractRoleBindingFromArray(roleArray, "whole_liver")

  if (!wholeLiver) {
    throw invalidArg(
      'Required whole_liver role missing: pass "--whole-liver <seg@rev:id>" or include "wholeLiver" in --input/--spec-json.',
    )
  }

  // lesions (optional)
  let lesions: LiverRemnantRoleBindingInput | null = null
  if (values.lesions?.trim()) {
    lesions = parseRoleBindingFlag(values.lesions, defaultSegRef, "lesions")
  } else if (spec.lesions) {
    lesions = coerceRoleBinding(spec.lesions, "lesions")
  } else {
    const fromRoles = extractRoleBindingFromArray(roleArray, "lesions")
    if (fromRoles) lesions = fromRoles
  }

  // planA
  let planA: LiverRemnantPlanSpec | undefined
  if (values["plan-a-json"]?.trim()) {
    planA = parsePlanJsonFlag(values["plan-a-json"], "plan-a-json")
  } else if (spec.planA) {
    planA = coercePlanSpec(spec.planA, "planA")
  } else if (values["reference-remnant"]?.trim()) {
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
  } else {
    const refFromRoles = extractRoleBindingFromArray(
      roleArray,
      "reference_remnant",
    )
    if (refFromRoles) {
      planA = {
        kind: "reference-mask",
        segmentation: refFromRoles.segmentation,
        segmentIds: refFromRoles.segmentIds,
      }
    }
  }

  // planB
  let planB: LiverRemnantPlanSpec | undefined
  if (values["plan-b-json"]?.trim()) {
    planB = parsePlanJsonFlag(values["plan-b-json"], "plan-b-json")
  } else if (spec.planB) {
    planB = coercePlanSpec(spec.planB, "planB")
  } else if (values.origin?.trim() || values.normal?.trim()) {
    if (!values.origin?.trim() || !values.normal?.trim()) {
      throw invalidArg(
        'Plane plan requires both "--origin <x,y,z>" and "--normal <nx,ny,nz>".',
      )
    }
    const rawSide = (values["remnant-side"]?.trim() || "positive").toLowerCase()
    if (rawSide !== "positive" && rawSide !== "negative") {
      throw invalidArg(
        'Flag "--remnant-side" must be "positive" or "negative".',
      )
    }
    const rawOnPlane = values["on-plane-side"]?.trim().toLowerCase()
    let onPlaneSide: PlaneOnPlaneSide | undefined
    if (rawOnPlane) {
      if (rawOnPlane !== "positive" && rawOnPlane !== "negative") {
        throw invalidArg(
          'Flag "--on-plane-side" must be "positive" or "negative".',
        )
      }
      onPlaneSide = rawOnPlane
    }
    const tolRaw = values["tolerance-mm"]?.trim()
    const planeToleranceMm = tolRaw !== undefined ? Number(tolRaw) : undefined
    if (
      planeToleranceMm !== undefined &&
      (!Number.isFinite(planeToleranceMm) || planeToleranceMm < 0)
    ) {
      throw invalidArg(
        'Flag "--tolerance-mm" must be a non-negative finite number.',
      )
    }
    planB = {
      kind: "plane",
      planeOriginLPS: parseVec3Csv(values.origin, "origin"),
      planeNormalLPS: parseVec3Csv(values.normal, "normal"),
      remnantSide: rawSide,
      ...(onPlaneSide ? { onPlaneSide } : {}),
      ...(values["frame-id"]?.trim()
        ? { frameId: values["frame-id"].trim() }
        : {}),
      ...(planeToleranceMm !== undefined ? { planeToleranceMm } : {}),
    }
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

  const persist =
    values["no-persist"] === true
      ? false
      : typeof spec.persist === "boolean"
        ? spec.persist
        : true

  return {
    volumeRef,
    wholeLiver,
    ...(lesions ? { lesions } : {}),
    planA: finalPlanA,
    planB: finalPlanB,
    persist,
    ...(values["idempotency-key"]?.trim()
      ? { idempotencyKeyPrefix: values["idempotency-key"].trim() }
      : typeof spec.idempotencyKeyPrefix === "string"
        ? { idempotencyKeyPrefix: spec.idempotencyKeyPrefix }
        : {}),
    ...(values["measurement-id"]?.trim()
      ? { measurementArtifactId: values["measurement-id"].trim() }
      : typeof spec.measurementArtifactId === "string"
        ? { measurementArtifactId: spec.measurementArtifactId }
        : {}),
    ...(values.name?.trim()
      ? { name: values.name.trim() }
      : typeof spec.name === "string"
        ? { name: spec.name }
        : {}),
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
  const limit = values.limit?.trim() ? Number(values.limit.trim()) : undefined
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw invalidArg('Flag "--limit" must be a positive integer.', "module.runs")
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

import {
  AlgorithmMeasurementPayloadSchema,
  type ArtifactRef,
  type AuthPrincipal,
  ComponentsMeasurementPayloadSchema,
  DistanceMeasurementPayloadSchema,
  MeasurementPayloadSchema,
  MeshPayloadSchema,
  NiftiSegmentationPayloadSchema,
  type RevisionRecord,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SceneInspectInput,
  SceneInspectInputSchema,
  type SceneInspectOutput,
  SceneInspectOutputSchema,
  type SceneListInput,
  SceneListInputSchema,
  type SceneListItem,
  SceneListItemSchema,
  type SceneListOutput,
  SceneListOutputSchema,
  type ScenePayload,
  ScenePayloadSchema,
  type SceneSaveInput,
  SceneSaveInputSchema,
  type SceneSaveOutput,
  SceneSaveOutputSchema,
  SegmentationPayloadSchema,
  SplitByPlaneMeasurementPayloadSchema,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"
import type { OperationRegistry } from "./operation-registry.js"
import type { StoreFaultHooks, WorkspaceStore } from "./store.js"

export interface SceneOperationsOptions {
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
}

function assertRawArtifactRefOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawRef: unknown,
  label: string,
): RevisionRecord | null {
  if (rawRef === null || typeof rawRef !== "object") {
    return null
  }
  const refObj = rawRef as { id?: unknown; revision?: unknown }
  if (typeof refObj.id !== "string" || refObj.id.trim().length === 0) {
    return null
  }
  const artifactId = refObj.id.trim()
  let rev: RevisionRecord | null = null
  if (
    typeof refObj.revision === "number" &&
    Number.isInteger(refObj.revision) &&
    refObj.revision >= 1
  ) {
    rev = store.getRevision({ id: artifactId, revision: refObj.revision })
    if (rev && rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${label} ${artifactId}@${refObj.revision} does not belong to project "${projectId}".`,
        {
          details: {
            projectId,
            artifactId,
            revision: refObj.revision,
          },
        },
      )
    }
  }
  const art = store.getArtifact(artifactId)
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${artifactId}" does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId,
        },
      },
    )
  }
  return rev
}

function assertRawArtifactIdOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawId: unknown,
  label: string,
): void {
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    return
  }
  const artifactId = rawId.trim()
  const art = store.getArtifact(artifactId)
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${artifactId}" does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId,
        },
      },
    )
  }
}

function getPrincipalAllowedSegments(
  principal: AuthPrincipal,
): Set<string> | null {
  const allowedRaw = (principal as { allowedSegments?: unknown }).allowedSegments
  if (!Array.isArray(allowedRaw)) return null
  return new Set(
    allowedRaw.filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    ),
  )
}

interface ExtractedSegmentScope {
  readonly segmentIds: string[]
  readonly unrecognizedRestricted: boolean
}

function assertPrincipalSegmentScope(
  principal: AuthPrincipal,
  scope: {
    readonly segmentIds: readonly (string | null | undefined)[]
    readonly unrecognizedRestricted?: boolean
  },
): void {
  const allowed = getPrincipalAllowedSegments(principal)
  if (!allowed) return
  if (scope.unrecognizedRestricted) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" is restricted by allowedSegments and cannot access a referenced mesh or measurement artifact with an unrecognized segment scope.`,
      {
        details: {
          reason: "UNRECOGNIZED_SEGMENT_SCOPE",
        },
        suggestions: [
          "Use a principal without segment restrictions or reference artifacts with verified segment provenance.",
        ],
      },
    )
  }
  for (const rawSegId of scope.segmentIds) {
    if (!rawSegId) continue
    const segId = rawSegId.trim()
    if (!segId) continue
    if (!allowed.has(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to access segment "${segId}".`,
        {
          details: {
            reason: "SEGMENT_NOT_AUTHORIZED",
            segmentId: segId,
          },
          suggestions: [
            "Ensure the principal's allowedSegments scope includes all segments referenced by this scene.",
          ],
        },
      )
    }
  }
}

function extractSegmentScopeFromRevision(
  rev: RevisionRecord | null,
): ExtractedSegmentScope {
  if (!rev) return { segmentIds: [], unrecognizedRestricted: false }
  if (rev.kind === "mesh") {
    const parsed = MeshPayloadSchema.safeParse(rev.payload)
    if (parsed.success) {
      return { segmentIds: [parsed.data.segmentId], unrecognizedRestricted: false }
    }
    return { segmentIds: [], unrecognizedRestricted: true }
  }
  if (rev.kind === "measurement") {
    const volParsed = MeasurementPayloadSchema.safeParse(rev.payload)
    if (volParsed.success) {
      return {
        segmentIds: volParsed.data.segments.map((s) => s.segmentId),
        unrecognizedRestricted: false,
      }
    }
    const compParsed = ComponentsMeasurementPayloadSchema.safeParse(rev.payload)
    if (compParsed.success) {
      return {
        segmentIds: [compParsed.data.sourceSegmentId],
        unrecognizedRestricted: false,
      }
    }
    const distParsed = DistanceMeasurementPayloadSchema.safeParse(rev.payload)
    if (distParsed.success) {
      const ids: string[] = []
      if (distParsed.data.endpointA.segmentId) {
        ids.push(distParsed.data.endpointA.segmentId)
      }
      if (distParsed.data.endpointB.segmentId) {
        ids.push(distParsed.data.endpointB.segmentId)
      }
      for (const sp of distParsed.data.sourceProvenance) {
        if (sp.segmentId) {
          ids.push(sp.segmentId)
        }
      }
      return { segmentIds: ids, unrecognizedRestricted: false }
    }
    const splitParsed = SplitByPlaneMeasurementPayloadSchema.safeParse(rev.payload)
    if (splitParsed.success) {
      return {
        segmentIds: [
          splitParsed.data.sourceSegmentId,
          splitParsed.data.positiveOutput.segmentId,
          splitParsed.data.negativeOutput.segmentId,
        ],
        unrecognizedRestricted: false,
      }
    }
    const algParsed = AlgorithmMeasurementPayloadSchema.safeParse(rev.payload)
    if (algParsed.success) {
      return {
        segmentIds: algParsed.data.segmentId ? [algParsed.data.segmentId] : [],
        unrecognizedRestricted: false,
      }
    }
    // Fail closed for unrecognized measurement payloads under restricted allowedSegments
    return { segmentIds: [], unrecognizedRestricted: true }
  }
  return { segmentIds: [], unrecognizedRestricted: false }
}

function extractSegmentScopeFromScenePayload(
  store: WorkspaceStore,
  payload: ScenePayload,
): ExtractedSegmentScope {
  const ids: string[] = []
  let unrecognizedRestricted = false
  if (payload.viewport.selectedSegmentId) {
    ids.push(payload.viewport.selectedSegmentId)
  }
  for (const app of payload.viewport.segmentAppearance) {
    ids.push(app.segmentId)
  }
  for (const meshRef of payload.meshRefs) {
    const rev = store.getRevision(meshRef)
    const scope = extractSegmentScopeFromRevision(rev)
    ids.push(...scope.segmentIds)
    if (scope.unrecognizedRestricted) unrecognizedRestricted = true
  }
  for (const measRef of payload.measurementRefs) {
    const rev = store.getRevision(measRef)
    const scope = extractSegmentScopeFromRevision(rev)
    ids.push(...scope.segmentIds)
    if (scope.unrecognizedRestricted) unrecognizedRestricted = true
  }
  return { segmentIds: ids, unrecognizedRestricted }
}

function extractSegmentationLogicalDigest(
  rev: RevisionRecord,
): string | null {
  const segParsed = SegmentationPayloadSchema.safeParse(rev.payload)
  if (segParsed.success) {
    return segParsed.data.segmentationLogicalDigestSha256
  }
  const niftiParsed = NiftiSegmentationPayloadSchema.safeParse(rev.payload)
  if (niftiParsed.success) {
    return niftiParsed.data.segmentationLogicalDigestSha256
  }
  return null
}

function computeSceneLiveStatus(
  store: WorkspaceStore,
  volumeRef: ArtifactRef,
  segmentationRef: ArtifactRef | null,
): {
  readonly isHistorical: boolean
  readonly latestVolumeRevision: number
  readonly latestSegmentationRevision: number | null
} {
  const latestVolumeRevision = Math.max(
    volumeRef.revision,
    store.getArtifactLatestRevision(volumeRef.id),
  )
  const latestSegmentationRevision = segmentationRef
    ? Math.max(
        segmentationRef.revision,
        store.getArtifactLatestRevision(segmentationRef.id),
      )
    : null
  const isHistorical =
    latestVolumeRevision > volumeRef.revision ||
    (segmentationRef !== null &&
      latestSegmentationRevision !== null &&
      latestSegmentationRevision > segmentationRef.revision)
  return {
    isHistorical,
    latestVolumeRevision,
    latestSegmentationRevision,
  }
}

function verifyPinnedMedicalDigestsUnchanged(
  store: WorkspaceStore,
  payload: ScenePayload,
): boolean {
  const volRev = store.getRevision(payload.volumeRef)
  if (!volRev || volRev.contentSha256 !== payload.pinnedDigests.volumeContentSha256) {
    return false
  }
  if (payload.segmentationRef) {
    const segRev = store.getRevision(payload.segmentationRef)
    if (
      !segRev ||
      segRev.contentSha256 !== payload.pinnedDigests.segmentationContentSha256
    ) {
      return false
    }
    const currentLogical = extractSegmentationLogicalDigest(segRev)
    if (
      payload.pinnedDigests.segmentationLogicalDigestSha256 !== null &&
      currentLogical !== payload.pinnedDigests.segmentationLogicalDigestSha256
    ) {
      return false
    }
  }
  return true
}

function requireOwnedTypedRevision(
  store: WorkspaceStore,
  projectId: string,
  ref: ArtifactRef,
  expectedKind: "volume" | "segmentation" | "mesh" | "measurement" | "scene",
  label: string,
): RevisionRecord {
  const rev = store.getRevision(ref)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `${label} ${ref.id}@${ref.revision} does not exist.`,
      {
        details: {
          artifactId: ref.id,
          revision: ref.revision,
        },
      },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} ${ref.id}@${ref.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: ref.id,
          revision: ref.revision,
        },
      },
    )
  }
  if (rev.kind !== expectedKind) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `${label} ${ref.id}@${ref.revision} has kind "${rev.kind}", expected "${expectedKind}".`,
      {
        details: {
          artifactId: ref.id,
          revision: ref.revision,
          actualKind: rev.kind,
          expectedKind,
        },
      },
    )
  }
  return rev
}

export function registerBuiltinSceneOperations(
  registry: OperationRegistry,
  options?: SceneOperationsOptions,
): OperationRegistry {
  // 1. scene.save (sync, idempotent, stored as kind='scene' completely separate from medical revisions)
  registry.register<SceneSaveInput, SceneSaveOutput>({
    id: "scene.save",
    version: "1.0.0",
    description:
      "Saves a presentation scene artifact (camera/3D orbit, layout, crosshair/slice, zoom/pan, W/L, per-segment visibility/opacity, and pinned medical artifact references) completely separately from immutable medical revisions.",
    inputSchema: SceneSaveInputSchema,
    outputSchema: SceneSaveOutputSchema,
    mode: "sync",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.sceneArtifactId,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      // D03 Step 1: enforce cross-project ownership and segment scope BEFORE idempotency replay/conflict!
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        sceneArtifactId?: unknown
        volumeRef?: unknown
        segmentationRef?: unknown
        meshRefs?: unknown
        measurementRefs?: unknown
        draftId?: unknown
        viewport?: unknown
      }

      assertRawArtifactIdOwnedByProject(
        store,
        projectId,
        body.sceneArtifactId,
        "Scene artifact",
      )
      assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.volumeRef,
        "Volume artifact",
      )
      assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.segmentationRef,
        "Segmentation artifact",
      )

      const segmentIds: string[] = []
      let unrecognizedRestricted = false
      if (Array.isArray(body.meshRefs)) {
        for (const rawMesh of body.meshRefs) {
          const rev = assertRawArtifactRefOwnedByProject(
            store,
            projectId,
            rawMesh,
            "Mesh artifact",
          )
          const scope = extractSegmentScopeFromRevision(rev)
          segmentIds.push(...scope.segmentIds)
          if (scope.unrecognizedRestricted) unrecognizedRestricted = true
        }
      }
      if (Array.isArray(body.measurementRefs)) {
        for (const rawMeas of body.measurementRefs) {
          const rev = assertRawArtifactRefOwnedByProject(
            store,
            projectId,
            rawMeas,
            "Measurement artifact",
          )
          const scope = extractSegmentScopeFromRevision(rev)
          segmentIds.push(...scope.segmentIds)
          if (scope.unrecognizedRestricted) unrecognizedRestricted = true
        }
      }
      if (typeof body.draftId === "string" && body.draftId.trim().length > 0) {
        const draft = store.getDraft(body.draftId.trim())
        if (draft && draft.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Draft "${body.draftId.trim()}" does not belong to project "${projectId}".`,
            {
              details: {
                projectId,
                draftId: body.draftId.trim(),
              },
            },
          )
        }
      }
      if (body.viewport && typeof body.viewport === "object") {
        const vp = body.viewport as {
          selectedSegmentId?: unknown
          segmentAppearance?: unknown
        }
        if (typeof vp.selectedSegmentId === "string") {
          segmentIds.push(vp.selectedSegmentId)
        }
        if (Array.isArray(vp.segmentAppearance)) {
          for (const item of vp.segmentAppearance) {
            if (
              item &&
              typeof item === "object" &&
              typeof (item as { segmentId?: unknown }).segmentId === "string"
            ) {
              segmentIds.push((item as { segmentId: string }).segmentId)
            }
          }
        }
      }
      assertPrincipalSegmentScope(principal, {
        segmentIds,
        unrecognizedRestricted,
      })
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId
      if (!projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "scene.save requires a projectId.",
          { details: { field: "projectId" } },
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "scene.save requires an idempotencyKey.",
          { details: { field: "idempotencyKey" } },
        )
      }

      const volRev = requireOwnedTypedRevision(
        ctx.store,
        projectId,
        input.volumeRef,
        "volume",
        "Volume",
      )

      const segRev = input.segmentationRef
        ? requireOwnedTypedRevision(
            ctx.store,
            projectId,
            input.segmentationRef,
            "segmentation",
            "Segmentation",
          )
        : null

      const segmentIdsToCheck: string[] = []
      let unrecognizedRestricted = false
      if (input.viewport.selectedSegmentId) {
        segmentIdsToCheck.push(input.viewport.selectedSegmentId)
      }
      for (const app of input.viewport.segmentAppearance) {
        segmentIdsToCheck.push(app.segmentId)
      }

      for (const meshRef of input.meshRefs) {
        const meshRev = requireOwnedTypedRevision(
          ctx.store,
          projectId,
          meshRef,
          "mesh",
          "Mesh",
        )
        const scope = extractSegmentScopeFromRevision(meshRev)
        segmentIdsToCheck.push(...scope.segmentIds)
        if (scope.unrecognizedRestricted) unrecognizedRestricted = true
      }

      for (const measRef of input.measurementRefs) {
        const measRev = requireOwnedTypedRevision(
          ctx.store,
          projectId,
          measRef,
          "measurement",
          "Measurement",
        )
        const scope = extractSegmentScopeFromRevision(measRev)
        segmentIdsToCheck.push(...scope.segmentIds)
        if (scope.unrecognizedRestricted) unrecognizedRestricted = true
      }

      if (input.draftId) {
        const draft = ctx.store.getDraft(input.draftId)
        if (!draft) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Draft "${input.draftId}" does not exist.`,
            { details: { draftId: input.draftId } },
          )
        }
        if (draft.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Draft "${input.draftId}" does not belong to project "${projectId}".`,
            { details: { projectId, draftId: input.draftId } },
          )
        }
      }

      assertPrincipalSegmentScope(ctx.principal, {
        segmentIds: segmentIdsToCheck,
        unrecognizedRestricted,
      })

      const savedAt = new Date().toISOString()
      const payload: ScenePayload = ScenePayloadSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        kind: "scene",
        name: input.name,
        description: input.description ?? null,
        volumeRef: input.volumeRef,
        segmentationRef: input.segmentationRef ?? null,
        meshRefs: input.meshRefs,
        measurementRefs: input.measurementRefs,
        draftId: input.draftId ?? null,
        viewport: input.viewport,
        pinnedDigests: {
          volumeContentSha256: volRev.contentSha256,
          segmentationContentSha256: segRev ? segRev.contentSha256 : null,
          segmentationLogicalDigestSha256: segRev
            ? extractSegmentationLogicalDigest(segRev)
            : null,
        },
        savedAt,
      })

      const sources: ArtifactRef[] = [
        input.volumeRef,
        ...(input.segmentationRef ? [input.segmentationRef] : []),
        ...input.meshRefs,
        ...input.measurementRefs,
      ]

      const liveStatus = computeSceneLiveStatus(
        ctx.store,
        input.volumeRef,
        input.segmentationRef ?? null,
      )

      const bytes = new TextEncoder().encode(JSON.stringify(payload))
      const committed = ctx.store.putArtifact(
        {
          projectId,
          artifactId: input.sceneArtifactId,
          kind: "scene",
          name: input.name,
          actorId: ctx.principal.actorId,
          idempotencyKey: ctx.idempotencyKey,
          operationName: "scene.save",
          operationVersion: "1.0.0",
          bytes,
          mediaType: "application/json",
          assetRole: "scene-state",
          sources,
          spatial: volRev.spatial,
          payload: payload as unknown as Record<string, unknown>,
          inputHashOverride: ctx.inputHash,
          buildResult: ({ artifactRef, asset, contentSha256 }) =>
            SceneSaveOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              scene: artifactRef,
              sceneAsset: asset,
              contentSha256,
              name: payload.name,
              description: payload.description,
              volumeRef: payload.volumeRef,
              segmentationRef: payload.segmentationRef,
              meshRefs: payload.meshRefs,
              measurementRefs: payload.measurementRefs,
              draftId: payload.draftId,
              viewport: payload.viewport,
              pinnedDigests: payload.pinnedDigests,
              isHistorical: liveStatus.isHistorical,
              latestSegmentationRevision: liveStatus.latestSegmentationRevision,
              latestVolumeRevision: liveStatus.latestVolumeRevision,
              savedAt: payload.savedAt,
            }) as unknown as Record<string, unknown>,
        },
        options?.getFaultHooks?.(),
      )

      const output = SceneSaveOutputSchema.parse(committed.receipt.result)
      return {
        kind: "sync-with-receipt",
        output,
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  // 2. scene.inspect (sync read with live medical digest verification & historical status)
  registry.register<SceneInspectInput, SceneInspectOutput>({
    id: "scene.inspect",
    version: "1.0.0",
    description:
      "Inspects a pinned saved scene artifact, verifying referenced medical artifact digests remain unchanged and reporting live historical status.",
    inputSchema: SceneInspectInputSchema,
    outputSchema: SceneInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
    ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as { scene?: unknown }
      const rev = assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.scene,
        "Scene artifact",
      )
      if (rev && rev.kind === "scene") {
        const parsed = ScenePayloadSchema.safeParse(rev.payload)
        if (parsed.success) {
          assertPrincipalSegmentScope(
            principal,
            extractSegmentScopeFromScenePayload(store, parsed.data),
          )
        }
      }
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId
      if (!projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "scene.inspect requires a projectId.",
          { details: { field: "projectId" } },
        )
      }
      const rev = requireOwnedTypedRevision(
        ctx.store,
        projectId,
        input.scene,
        "scene",
        "Scene",
      )
      const parsed = ScenePayloadSchema.safeParse(rev.payload)
      if (!parsed.success) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Scene ${input.scene.id}@${input.scene.revision} payload failed schema validation.`,
          { details: { artifactId: input.scene.id, revision: input.scene.revision } },
        )
      }
      const payload = parsed.data
      assertPrincipalSegmentScope(
        ctx.principal,
        extractSegmentScopeFromScenePayload(ctx.store, payload),
      )

      const liveStatus = computeSceneLiveStatus(
        ctx.store,
        payload.volumeRef,
        payload.segmentationRef,
      )
      const medicalDigestUnchanged = verifyPinnedMedicalDigestsUnchanged(
        ctx.store,
        payload,
      )

      return SceneInspectOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        scene: { id: rev.id, revision: rev.revision },
        contentSha256: rev.contentSha256,
        name: payload.name,
        description: payload.description,
        volumeRef: payload.volumeRef,
        segmentationRef: payload.segmentationRef,
        meshRefs: payload.meshRefs,
        measurementRefs: payload.measurementRefs,
        draftId: payload.draftId,
        viewport: payload.viewport,
        pinnedDigests: payload.pinnedDigests,
        isHistorical: liveStatus.isHistorical,
        latestSegmentationRevision: liveStatus.latestSegmentationRevision,
        latestVolumeRevision: liveStatus.latestVolumeRevision,
        medicalDigestUnchanged,
        savedAt: payload.savedAt,
      })
    },
  })

  // 3. scene.list (sync read of saved scenes in authorized project, optionally filtered by volumeId)
  registry.register<SceneListInput, SceneListOutput>({
    id: "scene.list",
    version: "1.0.0",
    description:
      "Lists saved presentation scenes in the authorized project (optionally filtered by volumeId), preserving pinned medical references and live historical flags.",
    inputSchema: SceneListInputSchema,
    outputSchema: SceneListOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
    ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ workspaceId, projectId, rawInput, resolveStore }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as { volumeId?: unknown }
      assertRawArtifactIdOwnedByProject(
        store,
        projectId,
        body.volumeId,
        "Volume artifact",
      )
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId
      if (!projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "scene.list requires a projectId.",
          { details: { field: "projectId" } },
        )
      }

      const allowedSegments = getPrincipalAllowedSegments(ctx.principal)
      const sceneArtifacts = ctx.store.listArtifacts({
        projectId,
        kind: "scene",
      })

      const items: SceneListItem[] = []
      for (const art of sceneArtifacts) {
        const rev = ctx.store.getRevision({
          id: art.id,
          revision: art.latestRevision,
        })
        if (!rev) continue
        const parsed = ScenePayloadSchema.safeParse(rev.payload)
        if (!parsed.success) continue
        const payload = parsed.data
        if (input.volumeId && payload.volumeRef.id !== input.volumeId) {
          continue
        }
        if (allowedSegments) {
          const scope = extractSegmentScopeFromScenePayload(ctx.store, payload)
          if (
            scope.unrecognizedRestricted ||
            scope.segmentIds.some((sid) => !allowedSegments.has(sid))
          ) {
            continue
          }
        }
        const liveStatus = computeSceneLiveStatus(
          ctx.store,
          payload.volumeRef,
          payload.segmentationRef,
        )
        items.push(
          SceneListItemSchema.parse({
            scene: { id: rev.id, revision: rev.revision },
            contentSha256: rev.contentSha256,
            name: payload.name,
            description: payload.description,
            volumeRef: payload.volumeRef,
            segmentationRef: payload.segmentationRef,
            meshRefs: payload.meshRefs,
            measurementRefs: payload.measurementRefs,
            draftId: payload.draftId,
            viewport: payload.viewport,
            pinnedDigests: payload.pinnedDigests,
            isHistorical: liveStatus.isHistorical,
            latestSegmentationRevision: liveStatus.latestSegmentationRevision,
            latestVolumeRevision: liveStatus.latestVolumeRevision,
            savedAt: payload.savedAt,
          }),
        )
      }

      items.sort((a, b) => b.savedAt.localeCompare(a.savedAt))
      const sliced = items.slice(0, input.limit)

      return SceneListOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        items: sliced,
        totalCount: items.length,
      })
    },
  })

  return registry
}

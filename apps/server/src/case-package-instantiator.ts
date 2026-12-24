import { createReadStream, existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { Readable } from "node:stream"
import {
  type ArtifactRef,
  type AuthPrincipal,
  type CasePackageDetail,
  type CasePackageInstantiateData,
  CasePackageInstantiateDataSchema,
  type CasePackageInstantiateRequest,
  type ErrorCode,
  ErrorCodeSchema,
  NiftiImportMaskOutputSchema,
  NiftiImportVolumeOutputSchema,
  type ProjectCaseOrigin,
  ProjectCreateOutputSchema,
  SCHEMA_VERSION,
  SceneSaveOutputSchema,
  type SceneSegmentAppearance,
  SegmentationImportOutputSchema,
  StudyImportOutputSchema,
  isProjectAllowedForPrincipal,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  CoreStoreError,
  type OperationRegistry,
  type WorkspaceStore,
  assertSafeSegment,
  createUploadSession,
  removeUploadSessionDir,
  stageUploadFileFromStream,
} from "@medical-spatial/core"
import type { CasePackageManager } from "./case-package-manager.js"
import type { WorkspaceRegistry } from "./workspace-registry.js"

export type CaseInstantiateFaultStep =
  | "creating_project"
  | "importing_ct"
  | "importing_seg"
  | "initializing_scene"

export interface CasePackageInstantiatorFaultHooks {
  readonly failAtStep?: CaseInstantiateFaultStep
  readonly failOnce?: boolean
  readonly errorCode?: ErrorCode
  readonly errorMessage?: string
}

export interface CasePackageInstantiatorOptions {
  readonly casePackageManager: CasePackageManager
  readonly workspaceRegistry: WorkspaceRegistry
  readonly operationRegistry: OperationRegistry
  readonly getFaultHooks?: () => CasePackageInstantiatorFaultHooks | undefined
  readonly pollIntervalMs?: number
  readonly jobTimeoutMs?: number
}

interface SyntheticPhantomNiftiBundle {
  readonly ctFileName: string
  readonly ctBytes: Uint8Array
  readonly masks: ReadonlyArray<{
    readonly segmentId: string
    readonly segmentNumber: number
    readonly label: string
    readonly fileName: string
    readonly bytes: Uint8Array
  }>
}

function buildNifti1Buffer(params: {
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly spacingMm: readonly [number, number, number]
  readonly originRasMm: readonly [number, number, number]
  readonly datatype: "int16" | "uint8"
  readonly voxelBytes: Uint8Array
}): Uint8Array {
  const { nx, ny, nz, spacingMm, originRasMm, datatype, voxelBytes } = params
  const headerSize = 352 // 348-byte NIfTI-1 header + 4 zero extension bytes
  const out = new Uint8Array(headerSize + voxelBytes.byteLength)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)

  view.setInt32(0, 348, true) // sizeof_hdr
  view.setInt16(40, 3, true) // dim[0] = 3D
  view.setInt16(42, nx, true)
  view.setInt16(44, ny, true)
  view.setInt16(46, nz, true)
  view.setInt16(48, 1, true)
  view.setInt16(50, 1, true)
  view.setInt16(52, 1, true)
  view.setInt16(54, 1, true)

  // datatype & bitpix: int16 => 4 / 16, uint8 => 2 / 8
  view.setInt16(70, datatype === "int16" ? 4 : 2, true)
  view.setInt16(72, datatype === "int16" ? 16 : 8, true)

  // pixdim: qfac=1, sx, sy, sz
  view.setFloat32(76, 1.0, true)
  view.setFloat32(80, spacingMm[0], true)
  view.setFloat32(84, spacingMm[1], true)
  view.setFloat32(88, spacingMm[2], true)
  view.setFloat32(92, 1.0, true)
  view.setFloat32(96, 1.0, true)
  view.setFloat32(100, 1.0, true)
  view.setFloat32(104, 1.0, true)

  view.setFloat32(108, headerSize, true) // vox_offset
  view.setFloat32(112, 1.0, true) // scl_slope
  view.setFloat32(116, 0.0, true) // scl_inter
  view.setUint8(123, 2) // xyzt_units = mm (2)

  // Consistent qform + sform (scanner anatomical = 1)
  view.setInt16(252, 1, true) // qform_code
  view.setInt16(254, 1, true) // sform_code
  view.setFloat32(256, 0.0, true) // quatern_b
  view.setFloat32(260, 0.0, true) // quatern_c
  view.setFloat32(264, 0.0, true) // quatern_d
  view.setFloat32(268, originRasMm[0], true) // qoffset_x
  view.setFloat32(272, originRasMm[1], true) // qoffset_y
  view.setFloat32(276, originRasMm[2], true) // qoffset_z

  // srow_x, srow_y, srow_z
  view.setFloat32(280, spacingMm[0], true)
  view.setFloat32(292, originRasMm[0], true)
  view.setFloat32(300, spacingMm[1], true)
  view.setFloat32(308, originRasMm[1], true)
  view.setFloat32(320, spacingMm[2], true)
  view.setFloat32(324, originRasMm[2], true)

  // magic "n+1\0"
  out[344] = 0x6e // 'n'
  out[345] = 0x2b // '+'
  out[346] = 0x31 // '1'
  out[347] = 0x00

  out.set(voxelBytes, headerSize)
  return out
}

/**
 * Deterministically synthesizes the 64x64x32 anisotropic offline liver phantom
 * matching `synthetic-liver-phantom`'s exact referenceMetrics (voxel volume = 2.0 mm³):
 * - #1 Synthetic Liver: 32x32x16 = 16,384 voxels (32.768 mL)
 * - #2 Synthetic Lesion: 16x16x4 = 1,024 voxels (2.048 mL), contains crosshair (32, 32, 16)
 * - #3 Synthetic Vessel: 8x8x8 = 512 voxels (1.024 mL), overlaps Liver
 */
function buildSyntheticLiverPhantomNifti(): SyntheticPhantomNiftiBundle {
  const nx = 64
  const ny = 64
  const nz = 32
  const spacingMm: readonly [number, number, number] = [1.0, 1.0, 2.0]
  const originRasMm: readonly [number, number, number] = [-32.0, -32.0, -32.0]
  const totalVoxels = nx * ny * nz

  const ctInt16 = new Int16Array(totalVoxels)
  const liverMask = new Uint8Array(totalVoxels)
  const lesionMask = new Uint8Array(totalVoxels)
  const vesselMask = new Uint8Array(totalVoxels)

  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z)
        const inBody = x >= 6 && x < 58 && y >= 8 && y < 56 && z >= 2 && z < 30
        const inLiver =
          x >= 16 && x < 48 && y >= 16 && y < 48 && z >= 8 && z < 24
        const inLesion =
          x >= 24 && x < 40 && y >= 24 && y < 40 && z >= 14 && z < 18
        const inVessel =
          x >= 28 && x < 36 && y >= 20 && y < 28 && z >= 12 && z < 20

        let hu = -1000
        if (inBody) hu = 0
        if (inLiver) {
          hu = 60
          liverMask[idx] = 1
        }
        if (inVessel) {
          hu = 160
          vesselMask[idx] = 1
        }
        if (inLesion) {
          hu = 35
          lesionMask[idx] = 1
        }
        ctInt16[idx] = hu
      }
    }
  }

  // Explicitly serialize int16 little-endian for NIfTI-1 compatibility
  const ctVoxelBytes = new Uint8Array(totalVoxels * 2)
  const ctView = new DataView(ctVoxelBytes.buffer)
  for (let i = 0; i < totalVoxels; i += 1) {
    ctView.setInt16(i * 2, ctInt16[i]!, true)
  }

  return {
    ctFileName: "synthetic-liver-ct.nii",
    ctBytes: buildNifti1Buffer({
      nx,
      ny,
      nz,
      spacingMm,
      originRasMm,
      datatype: "int16",
      voxelBytes: ctVoxelBytes,
    }),
    masks: [
      {
        segmentId: "seg-1-synthetic-liver",
        segmentNumber: 1,
        label: "Synthetic Liver",
        fileName: "seg-1-synthetic-liver.nii",
        bytes: buildNifti1Buffer({
          nx,
          ny,
          nz,
          spacingMm,
          originRasMm,
          datatype: "uint8",
          voxelBytes: liverMask,
        }),
      },
      {
        segmentId: "seg-2-synthetic-lesion",
        segmentNumber: 2,
        label: "Synthetic Lesion",
        fileName: "seg-2-synthetic-lesion.nii",
        bytes: buildNifti1Buffer({
          nx,
          ny,
          nz,
          spacingMm,
          originRasMm,
          datatype: "uint8",
          voxelBytes: lesionMask,
        }),
      },
      {
        segmentId: "seg-3-synthetic-vessel",
        segmentNumber: 3,
        label: "Synthetic Vessel",
        fileName: "seg-3-synthetic-vessel.nii",
        bytes: buildNifti1Buffer({
          nx,
          ny,
          nz,
          spacingMm,
          originRasMm,
          datatype: "uint8",
          voxelBytes: vesselMask,
        }),
      },
    ],
  }
}

function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function toSafeErrorRecord(err: unknown): { code: ErrorCode; message: string } {
  if (err instanceof CoreStoreError) {
    return {
      code: err.code,
      message: sanitizePublicMessage(
        err.message,
        `Case instantiation failed (${err.code}).`,
      ),
    }
  }
  const rawMessage = err instanceof Error ? err.message : String(err)
  return {
    code: "INTERNAL_ERROR",
    message: sanitizePublicMessage(rawMessage, "Case instantiation failed."),
  }
}

function clampCrosshairToGrid(
  store: WorkspaceStore,
  volumeRef: ArtifactRef,
  requested: readonly [number, number, number],
): [number, number, number] {
  const rev = store.getRevision(volumeRef)
  const grid =
    (rev?.payload?.regularGrid as { dimensionsXYZ?: unknown } | undefined) ??
    (rev?.payload?.grid as { dimensionsXYZ?: unknown } | undefined)
  const dims = grid?.dimensionsXYZ
  if (
    Array.isArray(dims) &&
    dims.length === 3 &&
    dims.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0)
  ) {
    const [nx, ny, nz] = dims as [number, number, number]
    return [
      Math.max(0, Math.min(nx - 1, Math.trunc(requested[0]))),
      Math.max(0, Math.min(ny - 1, Math.trunc(requested[1]))),
      Math.max(0, Math.min(nz - 1, Math.trunc(requested[2]))),
    ]
  }
  return [
    Math.max(0, Math.trunc(requested[0])),
    Math.max(0, Math.trunc(requested[1])),
    Math.max(0, Math.trunc(requested[2])),
  ]
}

export class CasePackageInstantiator {
  private readonly casePackageManager: CasePackageManager
  private readonly workspaceRegistry: WorkspaceRegistry
  private readonly operationRegistry: OperationRegistry
  private readonly getFaultHooks?: () =>
    | CasePackageInstantiatorFaultHooks
    | undefined
  private readonly pollIntervalMs: number
  private readonly jobTimeoutMs: number
  private readonly lockTailByKey = new Map<string, Promise<void>>()
  private readonly consumedOnceFaults = new Set<string>()
  private cachedSyntheticBundle: SyntheticPhantomNiftiBundle | null = null

  constructor(options: CasePackageInstantiatorOptions) {
    this.casePackageManager = options.casePackageManager
    this.workspaceRegistry = options.workspaceRegistry
    this.operationRegistry = options.operationRegistry
    this.getFaultHooks = options.getFaultHooks
    this.pollIntervalMs = options.pollIntervalMs ?? 25
    this.jobTimeoutMs = options.jobTimeoutMs ?? 180_000
  }

  private getSyntheticBundle(): SyntheticPhantomNiftiBundle {
    if (!this.cachedSyntheticBundle) {
      this.cachedSyntheticBundle = buildSyntheticLiverPhantomNifti()
    }
    return this.cachedSyntheticBundle
  }

  private async runWithKeyLocks<T>(
    keys: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const uniqueSorted = [...new Set(keys)].sort()
    const runAt = async (index: number): Promise<T> => {
      if (index >= uniqueSorted.length) {
        return fn()
      }
      const key = uniqueSorted[index]!
      const prev = this.lockTailByKey.get(key) ?? Promise.resolve()
      let release!: () => void
      const nextTail = new Promise<void>((resolve) => {
        release = resolve
      })
      const chained = prev.then(() => nextTail)
      this.lockTailByKey.set(key, chained)
      await prev
      try {
        return await runAt(index + 1)
      } finally {
        release()
        if (this.lockTailByKey.get(key) === chained) {
          this.lockTailByKey.delete(key)
        }
      }
    }
    return runAt(0)
  }

  private maybeInjectFault(
    step: CaseInstantiateFaultStep,
    creationRequestKey: string,
  ): void {
    const hooks = this.getFaultHooks?.()
    if (!hooks || hooks.failAtStep !== step) return
    const onceKey = `${creationRequestKey}::${step}`
    if (hooks.failOnce && this.consumedOnceFaults.has(onceKey)) {
      return
    }
    if (hooks.failOnce) {
      this.consumedOnceFaults.add(onceKey)
    }
    throw new CoreStoreError(
      hooks.errorCode ?? "WORKER_FAILED",
      sanitizePublicMessage(
        hooks.errorMessage ?? `Injected fault during case setup step "${step}".`,
        `Case setup step "${step}" failed.`,
      ),
      {
        retryable: true,
        details: { step, injectedFault: true },
      },
    )
  }

  private async requireVerifiedClinicalPackDir(
    detail: CasePackageDetail,
  ): Promise<string> {
    const packDir = this.casePackageManager.getVerifiedPackDir(
      detail.caseId,
      detail.caseVersion,
    )
    if (!packDir) {
      if (detail.cacheStatus === "corrupt") {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Case package "${detail.caseId}@${detail.caseVersion}" cache is corrupt; retry download before instantiating.`,
          {
            retryable: true,
            details: {
              reason: "CASE_PACKAGE_CORRUPT",
              caseId: detail.caseId,
              caseVersion: detail.caseVersion,
              cacheStatus: detail.cacheStatus,
            },
          },
        )
      }
      throw new CoreStoreError(
        "REVISION_CONFLICT",
        `Case package "${detail.caseId}@${detail.caseVersion}" is not ready in local cache (status: ${detail.cacheStatus}).`,
        {
          retryable: true,
          details: {
            reason: "CASE_PACKAGE_NOT_READY",
            caseId: detail.caseId,
            caseVersion: detail.caseVersion,
            cacheStatus: detail.cacheStatus,
          },
        },
      )
    }

    const verifyRes = await this.casePackageManager.verify(
      detail.caseId,
      detail.caseVersion,
      { allowQuarantine: false },
    )
    if (
      !verifyRes ||
      !verifyRes.casePackage.publishedAvailable ||
      verifyRes.casePackage.cacheStatus === "corrupt" ||
      (verifyRes.verificationIssues && verifyRes.verificationIssues.length > 0)
    ) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Case package "${detail.caseId}@${detail.caseVersion}" failed integrity verification; retry download before instantiating.`,
        {
          retryable: true,
          details: {
            reason: "CASE_PACKAGE_CORRUPT",
            caseId: detail.caseId,
            caseVersion: detail.caseVersion,
          },
        },
      )
    }

    return packDir
  }

  private async waitForCoreJob(
    store: WorkspaceStore,
    jobId: string,
    operationId: string,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + this.jobTimeoutMs
    while (true) {
      const job = store.getJob(jobId)
      if (!job) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Core job "${jobId}" for "${operationId}" could not be found.`,
          { details: { jobId, operationId } },
        )
      }
      if (job.status === "succeeded") {
        if (!job.result) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            `Core job "${jobId}" for "${operationId}" succeeded without a result payload.`,
            { details: { jobId, operationId } },
          )
        }
        return job.result
      }
      if (job.status === "failed" || job.status === "cancelled") {
        const parsedCode = ErrorCodeSchema.safeParse(job.error?.code)
        const code: ErrorCode = parsedCode.success
          ? parsedCode.data
          : job.status === "cancelled"
            ? "CANCELLED"
            : "WORKER_FAILED"
        throw new CoreStoreError(
          code,
          sanitizePublicMessage(
            job.error?.message ??
              `Operation "${operationId}" ended with status "${job.status}".`,
            `Operation "${operationId}" failed.`,
          ),
          {
            retryable: job.error?.retryable ?? true,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
          },
        )
      }
      if (Date.now() > deadline) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          `Timed out waiting for Core operation "${operationId}" job "${jobId}".`,
          { retryable: true, details: { jobId, operationId } },
        )
      }
      await new Promise((r) => setTimeout(r, this.pollIntervalMs))
    }
  }

  private resolveStepIdempotencyKey(params: {
    readonly store: WorkspaceStore
    readonly projectId: string
    readonly actorId: string
    readonly operationName: string
    readonly baseKey: string
  }): string {
    const { store, projectId, actorId, operationName, baseKey } = params
    const canonicalStem = baseKey.replace(/-r\d+$/, "")
    let candidate = canonicalStem
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const existingJob = store.getJobByIdempotencyKey({
        projectId,
        actorId,
        operationName,
        idempotencyKey: candidate,
      })
      if (!existingJob) return candidate
      if (
        existingJob.status === "queued" ||
        existingJob.status === "running" ||
        existingJob.status === "validating" ||
        existingJob.status === "succeeded"
      ) {
        return candidate
      }
      // A prior failed/cancelled job with an upload session has a different inputHash once we stage fresh files.
      candidate = `${canonicalStem}-r${attempt + 2}`
    }
    return `${canonicalStem}-r${Date.now()}`
  }

  private async runAsyncCoreOperation(params: {
    readonly store: WorkspaceStore
    readonly workspaceId: string
    readonly projectId: string
    readonly principal: AuthPrincipal
    readonly operationId: string
    readonly idempotencyKey: string
    readonly input: Record<string, unknown>
  }): Promise<Record<string, unknown>> {
    const {
      store,
      workspaceId,
      projectId,
      principal,
      operationId,
      idempotencyKey,
      input,
    } = params

    const existingReceipt = store.findOperationReceipt({
      projectId,
      actorId: principal.actorId,
      operationName: operationId,
      idempotencyKey,
    })
    if (existingReceipt && existingReceipt.status === "succeeded" && existingReceipt.result) {
      return existingReceipt.result
    }

    const existingJob = store.getJobByIdempotencyKey({
      projectId,
      actorId: principal.actorId,
      operationName: operationId,
      idempotencyKey,
    })
    if (
      existingJob &&
      (existingJob.status === "queued" ||
        existingJob.status === "running" ||
        existingJob.status === "validating" ||
        existingJob.status === "succeeded")
    ) {
      return this.waitForCoreJob(store, existingJob.jobId, operationId)
    }

    const execRes = await this.operationRegistry.execute({
      operationId,
      workspaceId,
      projectId,
      principal,
      idempotencyKey,
      input,
    })
    if (execRes.kind === "sync") {
      return execRes.response.data as Record<string, unknown>
    }
    return this.waitForCoreJob(store, execRes.job.jobId, operationId)
  }

  private async stageDirectoryFilesIntoUpload(params: {
    readonly store: WorkspaceStore
    readonly projectId: string
    readonly actorId: string
    readonly dirPath: string
    readonly mediaType: string
  }): Promise<{ uploadSessionId: string; fileNames: string[] }> {
    const { store, projectId, actorId, dirPath, mediaType } = params
    if (!existsSync(dirPath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Required case package series directory is missing from verified cache.",
        { retryable: true },
      )
    }
    const entries = readdirSync(dirPath)
      .filter((name) => name.toLowerCase().endsWith(".dcm"))
      .sort()
    if (entries.length === 0) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Verified case package series directory contains zero DICOM files.",
        { retryable: true },
      )
    }
    const session = createUploadSession(store, {
      projectId,
      actorId,
      ttlSeconds: 1800,
    })
    try {
      for (const fileName of entries) {
        const fullPath = join(dirPath, fileName)
        const stream = Readable.toWeb(
          createReadStream(fullPath),
        ) as ReadableStream<Uint8Array>
        await stageUploadFileFromStream(store, {
          uploadSessionId: session.uploadSessionId,
          fileName,
          mediaType,
          stream,
        })
      }
      return { uploadSessionId: session.uploadSessionId, fileNames: entries }
    } catch (err) {
      removeUploadSessionDir(store.paths.rootDir, session.uploadSessionId)
      throw err
    }
  }

  async instantiate(params: {
    readonly principal: AuthPrincipal
    readonly caseId: string
    readonly caseVersion: string
    readonly request: CasePackageInstantiateRequest
  }): Promise<CasePackageInstantiateData> {
    const { principal, caseId, caseVersion, request } = params
    const workspaceId = request.workspaceId
    const reqKey = assertSafeSegment(
      request.creationRequestKey,
      "creationRequestKey",
    )

    if (
      request.resumeProjectId &&
      !isProjectAllowedForPrincipal(principal, workspaceId, request.resumeProjectId)
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to resume setup on project "${request.resumeProjectId}".`,
        { details: { workspaceId, projectId: request.resumeProjectId } },
      )
    }

    const lockKeys = [`${workspaceId}::req::${reqKey}`]
    if (request.resumeProjectId) {
      lockKeys.push(`${workspaceId}::proj::${request.resumeProjectId}`)
    }

    return this.runWithKeyLocks(lockKeys, async () => {
      const detail = this.casePackageManager.get(caseId, caseVersion)
      if (!detail) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Case package "${caseId}@${caseVersion}" was not found.`,
          { details: { caseId, caseVersion } },
        )
      }

      const mounted = this.workspaceRegistry.getMountedWorkspace(workspaceId)
      const store = mounted.store

      // Resolve existing origin if replaying or resuming
      const byRequestKey = store.getProjectCaseOriginByRequestKey(reqKey)
      let origin: ProjectCaseOrigin | null = null

      if (request.resumeProjectId) {
        const byProject = store.getProjectCaseOrigin(request.resumeProjectId)
        if (!byProject) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `No case origin record found for project "${request.resumeProjectId}".`,
            { details: { projectId: request.resumeProjectId } },
          )
        }
        if (
          byProject.caseId !== detail.caseId ||
          byProject.caseVersion !== detail.caseVersion
        ) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Project "${request.resumeProjectId}" belongs to "${byProject.caseId}@${byProject.caseVersion}", not "${detail.caseId}@${detail.caseVersion}".`,
            { details: { projectId: request.resumeProjectId } },
          )
        }
        if (byProject.creationRequestKey !== reqKey) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `creationRequestKey does not match the original request key for project "${request.resumeProjectId}".`,
            { details: { projectId: request.resumeProjectId } },
          )
        }
        origin = byProject
      } else if (byRequestKey) {
        // Fail closed BEFORE checking case mismatch, returning replay data, or mutating any checkpoint!
        if (
          !isProjectAllowedForPrincipal(
            principal,
            workspaceId,
            byRequestKey.projectId,
          )
        ) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Principal "${principal.actorId}" is not authorized to access the project associated with this creationRequestKey.`,
            { details: { workspaceId } },
          )
        }
        if (
          byRequestKey.caseId !== detail.caseId ||
          byRequestKey.caseVersion !== detail.caseVersion
        ) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `creationRequestKey "${reqKey}" was already used for "${byRequestKey.caseId}@${byRequestKey.caseVersion}".`,
            {
              details: {
                creationRequestKey: reqKey,
                existingCaseId: byRequestKey.caseId,
                existingCaseVersion: byRequestKey.caseVersion,
              },
            },
          )
        }
        origin = byRequestKey
      }

      // Single-winner idempotent replay when already ready (even if case cache was later deleted!)
      if (origin && origin.setupStatus === "ready") {
        const project = store.getProject(origin.projectId)
        if (!project) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Instantiated project "${origin.projectId}" could not be found.`,
          )
        }
        return CasePackageInstantiateDataSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId,
          projectId: origin.projectId,
          replayed: true,
          resumed: false,
          project,
          caseOrigin: origin,
          studyRef: origin.studyRef,
          volumeRef: origin.volumeRef,
          segmentationRef: origin.segmentationRef,
          sceneRef: origin.sceneRef,
        })
      }

      const wasResuming = origin !== null
      const needsCtOrSeg = !origin?.volumeRef || !origin?.segmentationRef

      // Step 0: Verify real clinical pack BEFORE creating any new project row (zero orphan projects!)
      let verifiedPackDir: string | null = null
      if (!detail.isSynthetic && needsCtOrSeg) {
        verifiedPackDir = await this.requireVerifiedClinicalPackDir(detail)
      }

      const projectKey = `${reqKey}:create-project`
      let ctKey = origin?.ctImportIdempotencyKey ?? `${reqKey}:import-ct`
      let segKey = origin?.segImportIdempotencyKey ?? `${reqKey}:import-seg`
      const sceneKey = origin?.sceneInitIdempotencyKey ?? `${reqKey}:init-scene`

      // Step 1: creating_project
      if (!origin) {
        this.maybeInjectFault("creating_project", reqKey)

        const existingCount = store.countProjectsByCaseOrigin(detail.caseId)
        const defaultName =
          existingCount > 0
            ? `${detail.displayName} (${detail.patientId}) #${existingCount + 1}`
            : `${detail.displayName} (${detail.patientId})`
        const projectName = request.projectName?.trim() || defaultName

        const createdExec = await this.operationRegistry.execute({
          operationId: "project.create",
          workspaceId,
          principal,
          idempotencyKey: projectKey,
          input: { name: projectName },
        })
        if (createdExec.kind !== "sync") {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Unexpected async response from project.create.",
          )
        }
        const createdOut = ProjectCreateOutputSchema.parse(
          createdExec.response.data,
        )

        origin = store.upsertProjectCaseOrigin({
          projectId: createdOut.projectId,
          caseId: detail.caseId,
          caseVersion: detail.caseVersion,
          manifestSha256: detail.manifestSha256,
          creationRequestKey: reqKey,
          setupStatus: "creating_project",
          ctImportIdempotencyKey: ctKey,
          segImportIdempotencyKey: segKey,
          sceneInitIdempotencyKey: sceneKey,
        })
      }

      const projectId = origin.projectId
      let studyRef: ArtifactRef | null = origin.studyRef
      let volumeRef: ArtifactRef | null = origin.volumeRef
      let segmentationRef: ArtifactRef | null = origin.segmentationRef
      let sceneRef: ArtifactRef | null = origin.sceneRef
      let segmentNumberMap: Record<string, string> = {
        ...origin.segmentNumberMap,
      }

      const checkpoint = (
        status: ProjectCaseOrigin["setupStatus"],
        lastError: { code: ErrorCode; message: string } | null = null,
      ): ProjectCaseOrigin => {
        origin = store.upsertProjectCaseOrigin({
          projectId,
          caseId: detail.caseId,
          caseVersion: detail.caseVersion,
          manifestSha256: detail.manifestSha256,
          creationRequestKey: reqKey,
          setupStatus: status,
          ctImportIdempotencyKey: ctKey,
          segImportIdempotencyKey: segKey,
          sceneInitIdempotencyKey: sceneKey,
          studyRef,
          volumeRef,
          segmentationRef,
          sceneRef,
          segmentNumberMap,
          lastError,
        })
        return origin
      }

      try {
        // Step 2: importing_ct
        if (!volumeRef) {
          checkpoint("importing_ct", null)
          this.maybeInjectFault("importing_ct", reqKey)

          const ctOpId = detail.isSynthetic
            ? "nifti.importVolume"
            : "study.import"
          const existingCtReceipt = store.findOperationReceipt({
            projectId,
            actorId: principal.actorId,
            operationName: ctOpId,
            idempotencyKey: ctKey,
          })

          if (
            existingCtReceipt &&
            existingCtReceipt.status === "succeeded" &&
            existingCtReceipt.result
          ) {
            if (detail.isSynthetic) {
              const parsed = NiftiImportVolumeOutputSchema.parse(
                existingCtReceipt.result,
              )
              volumeRef = parsed.volume
            } else {
              const parsed = StudyImportOutputSchema.parse(
                existingCtReceipt.result,
              )
              studyRef = parsed.study
              volumeRef = parsed.volume
            }
          } else {
            ctKey = this.resolveStepIdempotencyKey({
              store,
              projectId,
              actorId: principal.actorId,
              operationName: ctOpId,
              baseKey: `${reqKey}:import-ct`,
            })
            checkpoint("importing_ct", null)

            if (detail.isSynthetic) {
              const phantom = this.getSyntheticBundle()
              const session = createUploadSession(store, {
                projectId,
                actorId: principal.actorId,
                ttlSeconds: 1800,
              })
              try {
                await stageUploadFileFromStream(store, {
                  uploadSessionId: session.uploadSessionId,
                  fileName: phantom.ctFileName,
                  mediaType: "application/octet-stream",
                  stream: bytesToReadableStream(phantom.ctBytes),
                })
                const rawResult = await this.runAsyncCoreOperation({
                  store,
                  workspaceId,
                  projectId,
                  principal,
                  operationId: "nifti.importVolume",
                  idempotencyKey: ctKey,
                  input: {
                    source: {
                      kind: "upload",
                      uploadId: session.uploadSessionId,
                      fileName: phantom.ctFileName,
                    },
                    name: `${detail.patientId} CT (Synthetic)`,
                    intensityUnit: "HU",
                  },
                })
                const parsed = NiftiImportVolumeOutputSchema.parse(rawResult)
                volumeRef = parsed.volume
              } finally {
                removeUploadSessionDir(store.paths.rootDir, session.uploadSessionId)
              }
            } else {
              const stagedCt = await this.stageDirectoryFilesIntoUpload({
                store,
                projectId,
                actorId: principal.actorId,
                dirPath: join(verifiedPackDir!, "ct"),
                mediaType: "application/dicom",
              })
              try {
                const rawResult = await this.runAsyncCoreOperation({
                  store,
                  workspaceId,
                  projectId,
                  principal,
                  operationId: "study.import",
                  idempotencyKey: ctKey,
                  input: {
                    source: {
                      kind: "uploadSession",
                      uploadSessionId: stagedCt.uploadSessionId,
                    },
                    name: `${detail.patientId} CT`,
                  },
                })
                const parsed = StudyImportOutputSchema.parse(rawResult)
                studyRef = parsed.study
                volumeRef = parsed.volume
              } finally {
                removeUploadSessionDir(
                  store.paths.rootDir,
                  stagedCt.uploadSessionId,
                )
              }
            }
          }

          checkpoint("importing_ct", null)
        }

        // Step 3: importing_seg
        if (!segmentationRef) {
          checkpoint("importing_seg", null)
          this.maybeInjectFault("importing_seg", reqKey)

          const segOpId = detail.isSynthetic
            ? "nifti.importMask"
            : "segmentation.import"
          const existingSegReceipt = store.findOperationReceipt({
            projectId,
            actorId: principal.actorId,
            operationName: segOpId,
            idempotencyKey: segKey,
          })

          if (
            existingSegReceipt &&
            existingSegReceipt.status === "succeeded" &&
            existingSegReceipt.result
          ) {
            if (detail.isSynthetic) {
              const parsed = NiftiImportMaskOutputSchema.parse(
                existingSegReceipt.result,
              )
              segmentationRef = parsed.segmentation
              segmentNumberMap = {}
              for (const seg of parsed.segments) {
                segmentNumberMap[String(seg.segmentNumber)] = seg.segmentId
              }
            } else {
              const parsed = SegmentationImportOutputSchema.parse(
                existingSegReceipt.result,
              )
              segmentationRef = parsed.segmentation
              segmentNumberMap = {}
              for (const seg of parsed.segments) {
                segmentNumberMap[String(seg.segmentNumber)] = seg.segmentId
              }
            }
          } else {
            segKey = this.resolveStepIdempotencyKey({
              store,
              projectId,
              actorId: principal.actorId,
              operationName: segOpId,
              baseKey: `${reqKey}:import-seg`,
            })
            checkpoint("importing_seg", null)

            if (detail.isSynthetic) {
              const phantom = this.getSyntheticBundle()
              const session = createUploadSession(store, {
                projectId,
                actorId: principal.actorId,
                ttlSeconds: 1800,
              })
              try {
                for (const mask of phantom.masks) {
                  await stageUploadFileFromStream(store, {
                    uploadSessionId: session.uploadSessionId,
                    fileName: mask.fileName,
                    mediaType: "application/octet-stream",
                    stream: bytesToReadableStream(mask.bytes),
                  })
                }
                const rawResult = await this.runAsyncCoreOperation({
                  store,
                  workspaceId,
                  projectId,
                  principal,
                  operationId: "nifti.importMask",
                  idempotencyKey: segKey,
                  input: {
                    referenceVolume: volumeRef,
                    source: {
                      kind: "upload",
                      uploadId: session.uploadSessionId,
                    },
                    name: `${detail.patientId} Reference Segmentation`,
                    segments: phantom.masks.map((m) => ({
                      segmentId: m.segmentId,
                      segmentNumber: m.segmentNumber,
                      label: m.label,
                      fileName: m.fileName,
                    })),
                  },
                })
                const parsed = NiftiImportMaskOutputSchema.parse(rawResult)
                segmentationRef = parsed.segmentation
                segmentNumberMap = {}
                for (const seg of parsed.segments) {
                  segmentNumberMap[String(seg.segmentNumber)] = seg.segmentId
                }
              } finally {
                removeUploadSessionDir(store.paths.rootDir, session.uploadSessionId)
              }
            } else {
              const stagedSeg = await this.stageDirectoryFilesIntoUpload({
                store,
                projectId,
                actorId: principal.actorId,
                dirPath: join(verifiedPackDir!, "seg"),
                mediaType: "application/dicom",
              })
              try {
                const rawResult = await this.runAsyncCoreOperation({
                  store,
                  workspaceId,
                  projectId,
                  principal,
                  operationId: "segmentation.import",
                  idempotencyKey: segKey,
                  input: {
                    volume: volumeRef,
                    source: {
                      kind: "upload",
                      uploadId: stagedSeg.uploadSessionId,
                      fileName: stagedSeg.fileNames[0],
                    },
                    name: `${detail.patientId} Reference SEG`,
                  },
                })
                const parsed = SegmentationImportOutputSchema.parse(rawResult)
                segmentationRef = parsed.segmentation
                segmentNumberMap = {}
                for (const seg of parsed.segments) {
                  segmentNumberMap[String(seg.segmentNumber)] = seg.segmentId
                }
              } finally {
                removeUploadSessionDir(
                  store.paths.rootDir,
                  stagedSeg.uploadSessionId,
                )
              }
            }
          }

          checkpoint("importing_seg", null)
        }

        // Step 4: initializing_scene
        if (!sceneRef) {
          checkpoint("initializing_scene", null)
          this.maybeInjectFault("initializing_scene", reqKey)

          const preset = detail.initialDisplayScene
          const mappedAppearance = preset.segmentAppearance
            .map((item): SceneSegmentAppearance | null => {
              const mappedId = segmentNumberMap[String(item.segmentNumber)]
              if (!mappedId) return null
              return {
                segmentId: mappedId,
                visible: item.visible,
                opacity: item.opacity,
                ...(item.color !== undefined ? { color: item.color } : {}),
                ...(item.visible3D !== undefined
                  ? { visible3D: item.visible3D }
                  : {}),
                ...(item.opacity3D !== undefined
                  ? { opacity3D: item.opacity3D }
                  : {}),
              }
            })
            .filter(
              (entry): entry is SceneSegmentAppearance => entry !== null,
            )

          const derivedReconstructionOrder =
            preset.reconstructionOrder && preset.reconstructionOrder.length > 0
              ? [...preset.reconstructionOrder]
              : preset.segmentAppearance.some(
                    (item) => item.reconstructionOrder !== undefined,
                  )
                ? [...preset.segmentAppearance]
                    .sort(
                      (a, b) =>
                        (a.reconstructionOrder ?? Number.MAX_SAFE_INTEGER) -
                          (b.reconstructionOrder ?? Number.MAX_SAFE_INTEGER) ||
                        a.segmentNumber - b.segmentNumber,
                    )
                    .map((item) => item.segmentNumber)
                : undefined

          const selectedSegmentId =
            (preset.targetSegmentNumber !== undefined &&
            preset.targetSegmentNumber !== null
              ? segmentNumberMap[String(preset.targetSegmentNumber)]
              : null) ??
            mappedAppearance[0]?.segmentId ??
            Object.values(segmentNumberMap)[0] ??
            null

          const clampedCrosshair = clampCrosshairToGrid(
            store,
            volumeRef,
            preset.crosshairVoxel,
          )

          const sceneExec = await this.operationRegistry.execute({
            operationId: "scene.save",
            workspaceId,
            projectId,
            principal,
            idempotencyKey: sceneKey,
            input: {
              schemaVersion: SCHEMA_VERSION,
              name: preset.name,
              description: `Initial display scene from ${detail.caseId}@${detail.caseVersion}`,
              volumeRef,
              segmentationRef,
              meshRefs: [],
              measurementRefs: [],
              draftId: null,
              viewport: {
                layout: preset.layout,
                show3DPanel: preset.show3DPanel ?? true,
                activePlane: "axial",
                crosshairVoxel: clampedCrosshair,
                zoom: 1,
                pan: [0, 0],
                windowWidth: preset.windowWidth,
                windowLevel: preset.windowLevel,
                showOverlay: true,
                selectedSegmentId,
                camera3D: preset.camera3D,
                segmentAppearance: mappedAppearance,
                ...(derivedReconstructionOrder
                  ? { reconstructionOrder: derivedReconstructionOrder }
                  : {}),
              },
            },
          })
          if (sceneExec.kind !== "sync") {
            throw new CoreStoreError(
              "INTERNAL_ERROR",
              "Unexpected async response from scene.save.",
            )
          }
          const sceneOut = SceneSaveOutputSchema.parse(sceneExec.response.data)
          sceneRef = sceneOut.scene
        }

        const finalOrigin = checkpoint("ready", null)
        const finalProject = store.getProject(projectId)
        if (!finalProject) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Instantiated project "${projectId}" could not be loaded.`,
          )
        }

        return CasePackageInstantiateDataSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId,
          projectId,
          replayed: false,
          resumed: wasResuming,
          project: finalProject,
          caseOrigin: finalOrigin,
          studyRef,
          volumeRef,
          segmentationRef,
          sceneRef,
        })
      } catch (err) {
        const safeErr = toSafeErrorRecord(err)
        try {
          checkpoint("failed", safeErr)
        } catch {
          // preserve original failure
        }
        throw err
      }
    })
  }
}

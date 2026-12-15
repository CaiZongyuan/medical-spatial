import {
  type ArtifactKind,
  type ArtifactRef,
  type ArtifactRevisionDetailData,
  CtVolumePayloadSchema,
  type HealthResponse,
  NiftiSegmentationPayloadSchema,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  type SegmentationInspectOutput,
  type SegmentationOverlapEntry,
  SegmentationPayloadSchema,
  type Vec3,
  VolumePayloadSchema,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  type AxialSliceReadResult,
  MedicalSpatialApiError,
  type MedicalSpatialClient,
  type ProjectClient,
  createClient,
} from "@medical-spatial/sdk"

export type CoreArtifactSourceType =
  | "dicom-study"
  | "dicom-ct"
  | "dicom-seg"
  | "nifti-volume"
  | "nifti-mask"
  | "volume"
  | "segmentation"
  | "other"

export interface CoreManifestItem {
  readonly artifactId: string
  readonly revision: number
  readonly latestRevision: number
  readonly kind: ArtifactKind
  readonly name: string
  readonly sourceType: CoreArtifactSourceType
  readonly approvedHead: ArtifactRef | null
  readonly referenceLabel: string
  readonly targetVolume: ArtifactRef | null
  readonly contentSha256: string
  readonly logicalDigestSha256: string | null
  readonly frameLabel: string | null
}

export interface CoreSegmentSliceMask {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly colorRgb: readonly [number, number, number]
  readonly visible: boolean
  readonly voxelCount: number
  readonly volumeMl: number
  readonly nonEmptyVoxelCount: number
  readonly decodedChunkIndices: readonly number[]
  readonly fullSliceDigestSha256: string
  readonly roiDigestSha256: string
  readonly logicalMaskSha256: string
  readonly hitAtLandmark: boolean
  readonly sliceMaskU8: Uint8Array
}

export interface CoreLandmarkReadout {
  readonly voxelXYZ: readonly [number, number, number]
  readonly worldLPS: Vec3
  readonly rawValue: number
  readonly rescaleSlope: number
  readonly rescaleIntercept: number
  readonly hu: number
  readonly hitSegments: ReadonlyArray<{
    readonly segmentId: string
    readonly segmentNumber: number
    readonly label: string
  }>
  readonly sliceSha256: string
  readonly collectionDigestSha256: string | null
}

export interface CoreReadOnlyProbeResult {
  readonly attempted: boolean
  readonly operationId: string
  readonly rejected: boolean
  readonly code: string | null
  readonly httpStatus: number | null
  readonly message: string | null
  readonly artifactCountBefore: number
  readonly artifactCountAfter: number
  readonly revisionsUnchanged: boolean
}

export interface CoreHostErrorInfo {
  readonly code: string
  readonly message: string
  readonly httpStatus: number | null
  readonly operationId?: string
}

export interface CoreHostConnectionConfig {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly sessionToken?: string
  readonly token?: string
  readonly origin?: string
  readonly volumeRef?: ArtifactRef | null
  readonly segmentationRef?: ArtifactRef | null
  readonly landmarkVoxel?: readonly [number, number, number]
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly fetchImpl?: typeof globalThis.fetch
}

export interface CoreHostState {
  readonly status: "idle" | "loading" | "ready" | "auth-error" | "error"
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly coreVersion: string | null
  readonly protocolVersion: number | null
  readonly schemaVersion: number | null
  readonly workerStatus: string | null
  readonly health: HealthResponse | null
  readonly workspaceSummary: {
    readonly workspaceId: string
    readonly totalProjectCount: number
    readonly activeJobCount: number
    readonly availableOperationIds: readonly string[]
  } | null
  readonly projectSummary: {
    readonly projectId: string
    readonly name: string
    readonly artifactCount: number
    readonly entrySceneRef: ArtifactRef | null
  } | null
  readonly manifest: readonly CoreManifestItem[]
  readonly selectedVolumeRef: ArtifactRef | null
  readonly selectedSegmentationRef: ArtifactRef | null
  readonly volumeGrid: RegularGrid | null
  readonly volumeSpacingMm: readonly [number, number, number] | null
  readonly volumeOriginLPS: Vec3 | null
  readonly volumeFrameLabel: string | null
  readonly windowWidth: number
  readonly windowLevel: number
  readonly landmarkVoxel: readonly [number, number, number]
  readonly slice: {
    readonly sliceIndex: number
    readonly width: number
    readonly height: number
    readonly dtype: string
    readonly httpStatus: number
    readonly contentRange: string | null
    readonly byteLength: number
    readonly rescaleSlope: number
    readonly rescaleIntercept: number
    readonly sliceSha256: string
    readonly huFloat32: Float32Array
  } | null
  readonly segmentation: {
    readonly ref: ArtifactRef
    readonly name: string
    readonly sourceFormat: "dicom-seg" | "nifti"
    readonly targetVolume: ArtifactRef
    readonly approvedHead: ArtifactRef | null
    readonly isApproved: boolean
    readonly referenceLabel: string
    readonly segmentCount: number
    readonly contentDigestSha256: string
    readonly segmentationLogicalDigestSha256: string
    readonly overlapSummary: readonly SegmentationOverlapEntry[]
  } | null
  readonly activeMasks: readonly CoreSegmentSliceMask[]
  readonly landmarkReadout: CoreLandmarkReadout | null
  readonly readOnlyProbe: CoreReadOnlyProbeResult | null
  readonly lastError: CoreHostErrorInfo | null
  readonly loadGeneration: number
  readonly discardedStaleResponses: number
  readonly disposed: boolean
}

const SEGMENT_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [54, 199, 134], // #1 emerald (Liver)
  [84, 158, 255], // #2 sky blue (Liver Remnant)
  [185, 118, 255], // #3 violet (Hepatic)
  [56, 211, 224], // #4 cyan (Portal)
  [255, 86, 102], // #5 coral red (Tumor_1)
  [255, 184, 77], // #6 amber
  [244, 114, 182], // #7 rose
  [163, 230, 53], // #8 lime
]

export function segmentColorForNumber(
  segmentNumber: number,
): readonly [number, number, number] {
  const index = Math.max(0, segmentNumber - 1) % SEGMENT_PALETTE.length
  return SEGMENT_PALETTE[index]
}

export function computeGridSpacingAndOrigin(grid: RegularGrid): {
  spacingMm: readonly [number, number, number]
  originLPS: Vec3
} {
  const m = grid.voxelToWorld
  const norm = (x: number, y: number, z: number): number =>
    Math.round(Math.hypot(x, y, z) * 1e6) / 1e6
  return {
    spacingMm: [
      norm(m[0], m[4], m[8]),
      norm(m[1], m[5], m[9]),
      norm(m[2], m[6], m[10]),
    ],
    originLPS: [
      Math.round(m[3] * 1e6) / 1e6,
      Math.round(m[7] * 1e6) / 1e6,
      Math.round(m[11] * 1e6) / 1e6,
    ],
  }
}

export function describeVolumeFrame(grid: RegularGrid): string {
  const spatial = grid.spatial
  if (spatial.kind === "patient") {
    return spatial.dicomFrameOfReferenceUID ?? spatial.frameId
  }
  return spatial.frameId
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  if (globalThis.crypto?.subtle?.digest) {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const digest = await globalThis.crypto.subtle.digest("SHA-256", copy)
    return Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("")
  }
  // Pure-JS SHA-256 fallback for environments without Web Crypto subtle
  return sha256PureJsHex(bytes)
}

function sha256PureJsHex(data: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ])
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ])
  const bitLen = data.length * 8
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  const W = new Uint32Array(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      W[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3)
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10)
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = H
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    H[0] = (H[0] + a) >>> 0
    H[1] = (H[1] + b) >>> 0
    H[2] = (H[2] + c) >>> 0
    H[3] = (H[3] + d) >>> 0
    H[4] = (H[4] + e) >>> 0
    H[5] = (H[5] + f) >>> 0
    H[6] = (H[6] + g) >>> 0
    H[7] = (H[7] + h) >>> 0
  }
  return Array.from(H, (word) => word.toString(16).padStart(8, "0")).join("")
}

function classifyRevisionDetail(detail: ArtifactRevisionDetailData): {
  sourceType: CoreArtifactSourceType
  targetVolume: ArtifactRef | null
  logicalDigestSha256: string | null
  frameLabel: string | null
} {
  const kind = detail.artifact.kind
  if (kind === "study") {
    return {
      sourceType: "dicom-study",
      targetVolume: null,
      logicalDigestSha256: null,
      frameLabel: null,
    }
  }
  if (kind === "volume") {
    const ct = CtVolumePayloadSchema.safeParse(detail.revision.payload)
    if (ct.success) {
      return {
        sourceType: "dicom-ct",
        targetVolume: null,
        logicalDigestSha256: ct.data.ctRawBinarySha256,
        frameLabel: describeVolumeFrame(ct.data.regularGrid),
      }
    }
    const nifti = NiftiVolumePayloadSchema.safeParse(detail.revision.payload)
    if (nifti.success) {
      return {
        sourceType: "nifti-volume",
        targetVolume: null,
        logicalDigestSha256: nifti.data.rawBinarySha256,
        frameLabel: describeVolumeFrame(nifti.data.regularGrid),
      }
    }
    const vol = VolumePayloadSchema.safeParse(detail.revision.payload)
    if (vol.success) {
      return {
        sourceType: "volume",
        targetVolume: null,
        logicalDigestSha256: null,
        frameLabel: describeVolumeFrame(vol.data.grid),
      }
    }
  }
  if (kind === "segmentation") {
    const dicomSeg = SegmentationPayloadSchema.safeParse(detail.revision.payload)
    if (dicomSeg.success) {
      return {
        sourceType: "dicom-seg",
        targetVolume: dicomSeg.data.targetVolume,
        logicalDigestSha256: dicomSeg.data.segmentationLogicalDigestSha256,
        frameLabel: describeVolumeFrame(dicomSeg.data.regularGrid),
      }
    }
    const niftiSeg = NiftiSegmentationPayloadSchema.safeParse(
      detail.revision.payload,
    )
    if (niftiSeg.success) {
      return {
        sourceType: "nifti-mask",
        targetVolume: niftiSeg.data.referenceVolume,
        logicalDigestSha256: niftiSeg.data.segmentationLogicalDigestSha256,
        frameLabel: describeVolumeFrame(niftiSeg.data.referenceGrid),
      }
    }
    return {
      sourceType: "segmentation",
      targetVolume: null,
      logicalDigestSha256: null,
      frameLabel: null,
    }
  }
  return {
    sourceType: "other",
    targetVolume: null,
    logicalDigestSha256: null,
    frameLabel: null,
  }
}

function clampLandmark(
  voxel: readonly [number, number, number],
  dims: readonly [number, number, number],
): readonly [number, number, number] {
  return [
    Math.max(0, Math.min(dims[0] - 1, Math.round(voxel[0]))),
    Math.max(0, Math.min(dims[1] - 1, Math.round(voxel[1]))),
    Math.max(0, Math.min(dims[2] - 1, Math.round(voxel[2]))),
  ]
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.message.toLowerCase().includes("aborted"))
  )
}

function toHostError(err: unknown): {
  isAuthError: boolean
  error: CoreHostErrorInfo
} {
  if (err instanceof MedicalSpatialApiError) {
    const isAuthError =
      err.httpStatus === 401 ||
      err.httpStatus === 403 ||
      err.code === "UNAUTHORIZED" ||
      err.code === "PERMISSION_DENIED"
    return {
      isAuthError,
      error: {
        code: err.code,
        message: sanitizePublicMessage(err.message, "Core API request failed."),
        httpStatus: err.httpStatus,
        ...(err.operationId ? { operationId: err.operationId } : {}),
      },
    }
  }
  const msg =
    err instanceof Error
      ? sanitizePublicMessage(err.message, "Core request failed.")
      : "Core request failed."
  return {
    isAuthError: false,
    error: {
      code: "SERVICE_UNREACHABLE",
      message: msg,
      httpStatus: null,
    },
  }
}

export class CoreHostController {
  private state: CoreHostState
  private config: CoreHostConnectionConfig | null = null
  private project: ProjectClient | null = null
  private currentSliceResult: AxialSliceReadResult | null = null
  private activeAbort: AbortController | null = null
  private readonly listeners = new Set<(state: CoreHostState) => void>()
  private readonly visibilityBySegment = new Map<number, boolean>()

  constructor(initial?: Partial<CoreHostConnectionConfig>) {
    this.state = {
      status: "idle",
      baseUrl: initial?.baseUrl ?? "",
      workspaceId: initial?.workspaceId ?? "",
      projectId: initial?.projectId ?? "",
      coreVersion: null,
      protocolVersion: null,
      schemaVersion: null,
      workerStatus: null,
      health: null,
      workspaceSummary: null,
      projectSummary: null,
      manifest: [],
      selectedVolumeRef: initial?.volumeRef ?? null,
      selectedSegmentationRef: initial?.segmentationRef ?? null,
      volumeGrid: null,
      volumeSpacingMm: null,
      volumeOriginLPS: null,
      volumeFrameLabel: null,
      windowWidth: initial?.windowWidth ?? 400,
      windowLevel: initial?.windowLevel ?? 40,
      landmarkVoxel: initial?.landmarkVoxel ?? [124, 167, 87],
      slice: null,
      segmentation: null,
      activeMasks: [],
      landmarkReadout: null,
      readOnlyProbe: null,
      lastError: null,
      loadGeneration: 0,
      discardedStaleResponses: 0,
      disposed: false,
    }
  }

  getState(): CoreHostState {
    return this.state
  }

  subscribe(listener: (state: CoreHostState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(patch: Partial<CoreHostState>): void {
    if (this.state.disposed && patch.disposed !== true) return
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) {
      listener(this.state)
    }
  }

  private createSdkClient(cfg: CoreHostConnectionConfig): {
    client: MedicalSpatialClient
    project: ProjectClient
  } {
    const client = createClient({
      baseUrl: cfg.baseUrl,
      workspaceId: cfg.workspaceId,
      projectId: cfg.projectId,
      ...(cfg.token ? { token: cfg.token } : {}),
      ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}),
      ...(cfg.origin ? { origin: cfg.origin } : {}),
      ...(cfg.fetchImpl ? { fetch: cfg.fetchImpl } : {}),
    })
    const project = client.projects.open(cfg.projectId, {
      workspaceId: cfg.workspaceId,
    })
    return { client, project }
  }

  private nextGeneration(): { generation: number; signal: AbortSignal } {
    const nextGen = this.state.loadGeneration + 1
    if (this.activeAbort) {
      this.activeAbort.abort()
    }
    const ctrl = new AbortController()
    this.activeAbort = ctrl
    this.setState({ loadGeneration: nextGen })
    return { generation: nextGen, signal: ctrl.signal }
  }

  private isStale(generation: number): boolean {
    if (this.state.disposed) return true
    if (generation !== this.state.loadGeneration) {
      this.setState({
        discardedStaleResponses: this.state.discardedStaleResponses + 1,
      })
      return true
    }
    return false
  }

  async connectAndLoad(cfg: CoreHostConnectionConfig): Promise<CoreHostState> {
    if (this.state.disposed) return this.state
    const { client, project } = this.createSdkClient(cfg)

    const { generation, signal } = this.nextGeneration()
    this.setState({
      status: "loading",
      lastError: null,
    })

    try {
      const [health, wsInfo, projInfo, artList] = await Promise.all([
        client.health({ signal }),
        client.workspaceInspect({ workspaceId: cfg.workspaceId, signal }),
        project.inspect({ limit: 200, signal }),
        project.artifacts.list({ limit: 200, signal }),
      ])
      if (this.isStale(generation)) return this.state

      const details = await Promise.all(
        artList.items.map((item) =>
          project.artifacts.getRevision(item.id, item.latestRevision, {
            signal,
          }),
        ),
      )
      if (this.isStale(generation)) return this.state

      const manifest: CoreManifestItem[] = artList.items.map((item, idx) => {
        const detail = details[idx]
        const classified = classifyRevisionDetail(detail)
        const approvedHead = item.approvedRevision
          ? { id: item.id, revision: item.approvedRevision }
          : null
        return {
          artifactId: item.id,
          revision: detail.artifactRef.revision,
          latestRevision: item.latestRevision,
          kind: item.kind,
          name: item.name,
          sourceType: classified.sourceType,
          approvedHead,
          referenceLabel:
            item.kind === "segmentation"
              ? approvedHead
                ? "Approved Segmentation"
                : "Reference Segmentation"
              : item.kind,
          targetVolume: classified.targetVolume,
          contentSha256: detail.revision.contentSha256,
          logicalDigestSha256: classified.logicalDigestSha256,
          frameLabel: classified.frameLabel,
        }
      })

      // Select initial volume & segmentation (pinned if provided, else prefer DICOM CT + DICOM SEG)
      let chosenVolume: ArtifactRef | null = cfg.volumeRef ?? null
      if (!chosenVolume) {
        const dicomCt = manifest.find((m) => m.sourceType === "dicom-ct")
        const anyVol = manifest.find((m) => m.kind === "volume")
        const pick = dicomCt ?? anyVol ?? null
        if (pick) {
          chosenVolume = { id: pick.artifactId, revision: pick.revision }
        }
      }

      let chosenSeg: ArtifactRef | null =
        cfg.segmentationRef !== undefined ? cfg.segmentationRef : null
      if (cfg.segmentationRef === undefined) {
        const matchingSeg = chosenVolume
          ? manifest.find(
              (m) =>
                m.kind === "segmentation" &&
                m.targetVolume?.id === chosenVolume!.id &&
                m.targetVolume?.revision === chosenVolume!.revision,
            )
          : undefined
        const fallbackSeg = manifest.find((m) => m.kind === "segmentation")
        const pickSeg = matchingSeg ?? fallbackSeg ?? null
        if (pickSeg) {
          chosenSeg = { id: pickSeg.artifactId, revision: pickSeg.revision }
        }
      }

      const connectionCommitPatch: Partial<CoreHostState> = {
        baseUrl: cfg.baseUrl,
        workspaceId: cfg.workspaceId,
        projectId: cfg.projectId,
        windowWidth: cfg.windowWidth ?? this.state.windowWidth,
        windowLevel: cfg.windowLevel ?? this.state.windowLevel,
        coreVersion: health.data.service.version,
        protocolVersion:
          health.data.service.protocolVersion ?? wsInfo.protocolVersion,
        schemaVersion: wsInfo.schemaVersion,
        workerStatus: health.data.worker.status,
        health,
        workspaceSummary: {
          workspaceId: wsInfo.workspaceId,
          totalProjectCount: wsInfo.totalProjectCount,
          activeJobCount: wsInfo.activeJobs.length,
          availableOperationIds: wsInfo.availableOperationIds,
        },
        projectSummary: {
          projectId: projInfo.projectId,
          name: projInfo.project.name,
          artifactCount: artList.totalCount,
          entrySceneRef: projInfo.entrySceneRef,
        },
        manifest,
      }

      await this.loadSliceAndMasksForGeneration({
        generation,
        signal,
        project,
        volumeRef: chosenVolume,
        segmentationRef: chosenSeg,
        requestedLandmark: cfg.landmarkVoxel ?? this.state.landmarkVoxel,
        commitPatch: connectionCommitPatch,
        onBeforeCommit: () => {
          this.config = { ...cfg }
          this.project = project
        },
      })

      return this.state
    } catch (err) {
      if (isAbortError(err) || this.isStale(generation)) {
        return this.state
      }
      const { isAuthError, error } = toHostError(err)
      this.setState({
        status: isAuthError ? "auth-error" : "error",
        lastError: error,
      })
      return this.state
    }
  }

  async selectArtifacts(
    volumeRef: ArtifactRef | null,
    segmentationRef?: ArtifactRef | null,
  ): Promise<CoreHostState> {
    if (this.state.disposed || !this.project) return this.state

    let resolvedSeg = segmentationRef
    if (resolvedSeg === undefined && volumeRef) {
      const boundSeg = this.state.manifest.find(
        (m) =>
          m.kind === "segmentation" &&
          m.targetVolume?.id === volumeRef.id &&
          m.targetVolume?.revision === volumeRef.revision,
      )
      resolvedSeg = boundSeg
        ? { id: boundSeg.artifactId, revision: boundSeg.revision }
        : null
    }

    const { generation, signal } = this.nextGeneration()
    this.setState({
      status: "loading",
      lastError: null,
    })

    try {
      await this.loadSliceAndMasksForGeneration({
        generation,
        signal,
        project: this.project,
        volumeRef,
        segmentationRef: resolvedSeg ?? null,
        requestedLandmark: this.state.landmarkVoxel,
      })
      return this.state
    } catch (err) {
      if (isAbortError(err) || this.isStale(generation)) {
        return this.state
      }
      const { isAuthError, error } = toHostError(err)
      this.setState({
        status: isAuthError ? "auth-error" : "error",
        lastError: error,
      })
      return this.state
    }
  }

  async setLandmarkVoxel(
    voxelXYZ: readonly [number, number, number],
  ): Promise<CoreHostState> {
    if (this.state.disposed || !this.project) return this.state
    const grid = this.state.volumeGrid
    const nextLandmark = grid
      ? clampLandmark(voxelXYZ, grid.dimensionsXYZ)
      : voxelXYZ

    // Fast path: same Z slice already loaded -> recompute HU/LPS/hits in place
    if (
      this.currentSliceResult &&
      this.state.slice &&
      nextLandmark[2] === this.state.slice.sliceIndex &&
      this.state.status === "ready"
    ) {
      this.recomputeLandmarkOnCurrentSlice(nextLandmark)
      return this.state
    }

    const { generation, signal } = this.nextGeneration()
    this.setState({
      status: "loading",
      lastError: null,
    })

    try {
      await this.loadSliceAndMasksForGeneration({
        generation,
        signal,
        project: this.project,
        volumeRef: this.state.selectedVolumeRef,
        segmentationRef: this.state.selectedSegmentationRef,
        requestedLandmark: nextLandmark,
      })
      return this.state
    } catch (err) {
      if (isAbortError(err) || this.isStale(generation)) {
        return this.state
      }
      const { isAuthError, error } = toHostError(err)
      this.setState({
        status: isAuthError ? "auth-error" : "error",
        lastError: error,
      })
      return this.state
    }
  }

  setWindowLevel(windowWidth: number, windowLevel: number): void {
    if (this.state.disposed) return
    const safeWidth = Math.max(1, Math.round(windowWidth))
    const safeLevel = Math.round(windowLevel)
    this.setState({ windowWidth: safeWidth, windowLevel: safeLevel })
  }

  setSegmentVisibility(segmentNumber: number, visible: boolean): void {
    if (this.state.disposed) return
    this.visibilityBySegment.set(segmentNumber, visible)
    const updatedMasks = this.state.activeMasks.map((m) =>
      m.segmentNumber === segmentNumber ? { ...m, visible } : m,
    )
    this.setState({ activeMasks: updatedMasks })
  }

  updateAuthCredentials(creds: {
    readonly sessionToken?: string
    readonly token?: string
    readonly origin?: string
  }): void {
    if (!this.config) return
    this.config = {
      ...this.config,
      sessionToken: creds.sessionToken,
      token: creds.token,
      ...(creds.origin !== undefined ? { origin: creds.origin } : {}),
    }
    const { project } = this.createSdkClient(this.config)
    this.project = project
  }

  async reopenFromPinnedRefs(
    overrides?: Partial<CoreHostConnectionConfig>,
  ): Promise<CoreHostState> {
    if (!this.config && !overrides) return this.state
    const merged: CoreHostConnectionConfig = {
      baseUrl: overrides?.baseUrl ?? this.config?.baseUrl ?? this.state.baseUrl,
      workspaceId:
        overrides?.workspaceId ??
        this.config?.workspaceId ??
        this.state.workspaceId,
      projectId:
        overrides?.projectId ?? this.config?.projectId ?? this.state.projectId,
      sessionToken:
        overrides && "sessionToken" in overrides
          ? overrides.sessionToken
          : this.config?.sessionToken,
      token:
        overrides && "token" in overrides ? overrides.token : this.config?.token,
      origin:
        overrides && "origin" in overrides
          ? overrides.origin
          : this.config?.origin,
      volumeRef:
        overrides && "volumeRef" in overrides
          ? overrides.volumeRef
          : this.state.selectedVolumeRef,
      segmentationRef:
        overrides && "segmentationRef" in overrides
          ? overrides.segmentationRef
          : this.state.selectedSegmentationRef,
      landmarkVoxel: overrides?.landmarkVoxel ?? this.state.landmarkVoxel,
      windowWidth: overrides?.windowWidth ?? this.state.windowWidth,
      windowLevel: overrides?.windowLevel ?? this.state.windowLevel,
      fetchImpl: overrides?.fetchImpl ?? this.config?.fetchImpl,
    }
    return this.connectAndLoad(merged)
  }

  async probeReadOnlyMutation(): Promise<CoreReadOnlyProbeResult> {
    if (!this.project) {
      throw new Error("Core host is not connected.")
    }
    const beforeList = await this.project.artifacts.list({ limit: 200 })
    const beforeSig = beforeList.items
      .map((i) => `${i.id}@${i.latestRevision}`)
      .sort()
      .join(",")

    const targetVolume = this.state.selectedVolumeRef ?? {
      id: "vol-readonly-probe",
      revision: 1,
    }

    let rejected = false
    let code: string | null = null
    let httpStatus: number | null = null
    let message: string | null = null

    try {
      await this.project.executeOperation(
        "segmentation.import",
        {
          volume: targetVolume,
          source: { kind: "directory", path: "readonly-probe.dcm" },
          name: "Unauthorized Read-Only Probe",
        },
        {
          idempotencyKey: `readonly-probe-${Date.now()}`,
        },
      )
    } catch (err) {
      rejected = true
      const info = toHostError(err)
      code = info.error.code
      httpStatus = info.error.httpStatus
      message = info.error.message
    }

    const afterList = await this.project.artifacts.list({ limit: 200 })
    const afterSig = afterList.items
      .map((i) => `${i.id}@${i.latestRevision}`)
      .sort()
      .join(",")

    const result: CoreReadOnlyProbeResult = {
      attempted: true,
      operationId: "segmentation.import",
      rejected,
      code,
      httpStatus,
      message,
      artifactCountBefore: beforeList.totalCount,
      artifactCountAfter: afterList.totalCount,
      revisionsUnchanged:
        beforeList.totalCount === afterList.totalCount && beforeSig === afterSig,
    }
    this.setState({ readOnlyProbe: result })
    return result
  }

  private async loadSliceAndMasksForGeneration(params: {
    readonly generation: number
    readonly signal: AbortSignal
    readonly project: ProjectClient
    readonly volumeRef: ArtifactRef | null
    readonly segmentationRef: ArtifactRef | null
    readonly requestedLandmark: readonly [number, number, number]
    readonly commitPatch?: Partial<CoreHostState>
    readonly onBeforeCommit?: () => void
  }): Promise<void> {
    const {
      generation,
      signal,
      project,
      volumeRef,
      segmentationRef,
      requestedLandmark,
      commitPatch,
      onBeforeCommit,
    } = params

    if (!volumeRef) {
      if (this.isStale(generation)) return
      onBeforeCommit?.()
      this.currentSliceResult = null
      this.setState({
        ...commitPatch,
        status: "ready",
        selectedVolumeRef: null,
        selectedSegmentationRef: segmentationRef,
        volumeGrid: null,
        volumeSpacingMm: null,
        volumeOriginLPS: null,
        volumeFrameLabel: null,
        landmarkVoxel: requestedLandmark,
        slice: null,
        segmentation: null,
        activeMasks: [],
        landmarkReadout: null,
        lastError: null,
      })
      return
    }

    // Fetch volume revision metadata first so landmark Z is safely clamped to grid depth
    const volDetail = await project.artifacts.getRevision(
      volumeRef.id,
      volumeRef.revision,
      { signal },
    )
    if (this.isStale(generation)) return

    let grid: RegularGrid | null = null
    const ctParsed = CtVolumePayloadSchema.safeParse(volDetail.revision.payload)
    if (ctParsed.success) {
      grid = ctParsed.data.regularGrid
    } else {
      const niftiParsed = NiftiVolumePayloadSchema.safeParse(
        volDetail.revision.payload,
      )
      if (niftiParsed.success) {
        grid = niftiParsed.data.regularGrid
      } else {
        const volParsed = VolumePayloadSchema.safeParse(
          volDetail.revision.payload,
        )
        if (volParsed.success) {
          grid = volParsed.data.grid
        }
      }
    }

    if (!grid) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Volume ${volumeRef.id}@${volumeRef.revision} has no valid RegularGrid.`,
        httpStatus: 422,
        retryable: false,
      })
    }

    const landmark = clampLandmark(requestedLandmark, grid.dimensionsXYZ)
    const sliceZ = landmark[2]

    const sliceRes = await project.volumes.readAxialSlice(
      volumeRef.id,
      volumeRef.revision,
      sliceZ,
      { signal },
    )
    if (this.isStale(generation)) return

    const sliceSha256 = await computeSha256Hex(sliceRes.rawBytes)
    if (this.isStale(generation)) return

    let segInspect: SegmentationInspectOutput | null = null
    const masks: CoreSegmentSliceMask[] = []

    if (segmentationRef) {
      segInspect = await project.segmentations.inspect(
        segmentationRef.id,
        segmentationRef.revision,
        { signal },
      )
      if (this.isStale(generation)) return

      const maskReads = await Promise.all(
        segInspect.segments.map((seg) =>
          project.segmentations.readMask(
            segmentationRef.id,
            segmentationRef.revision,
            {
              segmentId: seg.segmentId,
              zSlice: sliceZ,
              encoding: "packed-lsb",
              signal,
            },
          ),
        ),
      )
      if (this.isStale(generation)) return

      const [lx, ly] = landmark
      for (let i = 0; i < segInspect.segments.length; i += 1) {
        const seg = segInspect.segments[i]
        const read = maskReads[i]
        const unpacked = read.unpackSlice(0)
        const digestEntry = read.sliceDigestsSha256[0]
        const pixelIdx = lx + sliceRes.width * ly
        const hit = unpacked[pixelIdx] !== 0
        const visible = this.visibilityBySegment.get(seg.segmentNumber) ?? true
        masks.push({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          colorRgb: segmentColorForNumber(seg.segmentNumber),
          visible,
          voxelCount: seg.voxelCount,
          volumeMl: seg.volumeMl,
          nonEmptyVoxelCount: read.nonEmptyVoxelCount,
          decodedChunkIndices: read.decodedChunkIndices,
          fullSliceDigestSha256: digestEntry.fullSliceCanonicalDigestSha256,
          roiDigestSha256: digestEntry.roiDigestSha256,
          logicalMaskSha256: seg.logicalMaskSha256,
          hitAtLandmark: hit,
          sliceMaskU8: unpacked,
        })
      }
    }

    if (this.isStale(generation)) return

    onBeforeCommit?.()
    this.currentSliceResult = sliceRes
    const { spacingMm, originLPS } = computeGridSpacingAndOrigin(grid)
    const sample = sliceRes.samplePoint(landmark[0], landmark[1])

    const landmarkReadout: CoreLandmarkReadout = {
      voxelXYZ: sample.voxelXYZ,
      worldLPS: sample.worldLPS,
      rawValue: sample.rawValue,
      rescaleSlope: sample.rescaleSlope,
      rescaleIntercept: sample.rescaleIntercept,
      hu: sample.hu,
      hitSegments: masks
        .filter((m) => m.hitAtLandmark)
        .map((m) => ({
          segmentId: m.segmentId,
          segmentNumber: m.segmentNumber,
          label: m.label,
        })),
      sliceSha256,
      collectionDigestSha256: segInspect
        ? segInspect.segmentationLogicalDigestSha256
        : null,
    }

    this.setState({
      ...commitPatch,
      status: "ready",
      selectedVolumeRef: volumeRef,
      selectedSegmentationRef: segmentationRef,
      volumeGrid: grid,
      volumeSpacingMm: spacingMm,
      volumeOriginLPS: originLPS,
      volumeFrameLabel: describeVolumeFrame(grid),
      landmarkVoxel: landmark,
      slice: {
        sliceIndex: sliceRes.sliceIndex,
        width: sliceRes.width,
        height: sliceRes.height,
        dtype: sliceRes.dtype,
        httpStatus: sliceRes.httpStatus,
        contentRange: sliceRes.contentRange,
        byteLength: sliceRes.byteLength,
        rescaleSlope: sliceRes.rescaleSlope,
        rescaleIntercept: sliceRes.rescaleIntercept,
        sliceSha256,
        huFloat32: sliceRes.huFloat32,
      },
      segmentation: segInspect
        ? {
            ref: segInspect.segmentation,
            name: segInspect.name,
            sourceFormat: segInspect.sourceFormat ?? "dicom-seg",
            targetVolume: segInspect.targetVolume,
            approvedHead: segInspect.approvedHead,
            isApproved: segInspect.isApproved,
            referenceLabel: segInspect.referenceLabel,
            segmentCount: segInspect.segmentCount,
            contentDigestSha256: segInspect.contentDigestSha256,
            segmentationLogicalDigestSha256:
              segInspect.segmentationLogicalDigestSha256,
            overlapSummary: segInspect.overlapSummary,
          }
        : null,
      activeMasks: masks,
      landmarkReadout,
      lastError: null,
    })
  }

  private recomputeLandmarkOnCurrentSlice(
    landmark: readonly [number, number, number],
  ): void {
    if (!this.currentSliceResult || !this.state.slice) return
    const [lx, ly] = landmark
    const width = this.state.slice.width
    const sample = this.currentSliceResult.samplePoint(lx, ly)
    const pixelIdx = lx + width * ly

    const updatedMasks = this.state.activeMasks.map((m) => ({
      ...m,
      hitAtLandmark: m.sliceMaskU8[pixelIdx] !== 0,
    }))

    const landmarkReadout: CoreLandmarkReadout = {
      voxelXYZ: sample.voxelXYZ,
      worldLPS: sample.worldLPS,
      rawValue: sample.rawValue,
      rescaleSlope: sample.rescaleSlope,
      rescaleIntercept: sample.rescaleIntercept,
      hu: sample.hu,
      hitSegments: updatedMasks
        .filter((m) => m.hitAtLandmark)
        .map((m) => ({
          segmentId: m.segmentId,
          segmentNumber: m.segmentNumber,
          label: m.label,
        })),
      sliceSha256: this.state.slice.sliceSha256,
      collectionDigestSha256:
        this.state.segmentation?.segmentationLogicalDigestSha256 ?? null,
    }

    this.setState({
      landmarkVoxel: landmark,
      activeMasks: updatedMasks,
      landmarkReadout,
    })
  }

  dispose(): void {
    if (this.state.disposed) return
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    this.currentSliceResult = null
    this.setState({ disposed: true })
    this.listeners.clear()
  }
}

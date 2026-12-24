import type { ArtifactRef, RegularGrid, Vec3 } from "@medical-spatial/contracts"
import type {
  MprPlane,
  PlaneOrientationLabels,
  WebGL2DriverLimits,
} from "./types.js"

export type ViewerLayout = "axial" | "mpr-3plane"

export type ViewerInteractionMode = "crosshair" | "length"

export interface ViewerDistanceMeasurementRecord {
  readonly uid: string
  readonly status: "preview" | "committed"
  readonly pointALps: Vec3
  readonly pointBLps: Vec3
  readonly distanceMm: number
  readonly unit: "mm"
  readonly frameId: string
  readonly measurementRef?: ArtifactRef | null
  readonly labelA?: string
  readonly labelB?: string
}

export interface CoreDistanceMeasurementInput {
  readonly measurementRef: ArtifactRef
  readonly pointALps: Vec3
  readonly pointBLps: Vec3
  readonly distanceMm: number
  readonly unit?: "mm"
  readonly frameId: string
  readonly labelA?: string
  readonly labelB?: string
}

export interface DistanceCommitRequest {
  readonly previewUid: string
  readonly pointALps: Vec3
  readonly pointBLps: Vec3
  readonly previewDistanceMm: number
  readonly frameId: string
  readonly volumeRef: ArtifactRef
}

export interface DistanceCommitResult {
  readonly measurementRef: ArtifactRef
  readonly distanceMm: number
  readonly pointALps: Vec3
  readonly pointBLps: Vec3
  readonly frameId: string
  readonly unit?: "mm"
  readonly labelA?: string
  readonly labelB?: string
}

export type DistanceToolCommitHook = (
  request: DistanceCommitRequest,
) => Promise<DistanceCommitResult | null> | DistanceCommitResult | null

export type VolumeBackingMode = "eager-shared" | "bounded-lazy-mpr"

export type VolumeBackingStage = "unloaded" | "axial-bounded" | "shared-volume"

/** Default axial LRU cache cap in bounded-lazy-mpr mode: 32 MiB (64 slices @ 512x512 int16). */
export const DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES = 32 * 1024 * 1024

export type ViewerLifecycleStage =
  | "idle"
  | "loading-first-frame"
  | "first-frame-ready"
  | "hydrating-mpr"
  | "mpr-ready"
  | "context-lost"
  | "error"
  | "disposed"

export type GeometryCapability = "3d-regular-grid" | "2d-only"

export type FrameQuality =
  | "verified-lossless"
  | "incomplete-frames"
  | "lossy-placeholder"
  | "stale-mapping"

export type CapabilityBlockReasonCode =
  | "MISSING_3D_GEOMETRY"
  | "FRAME_QUALITY_BLOCKED"
  | "CONTEXT_LOST"
  | "PERMISSION_DENIED"
  | "VIEWER_NOT_READY"

export type QuantitativeActionKind =
  | "edit"
  | "measure-3d"
  | "observe-quantitative"

export type PreviewMeshLod = "full" | "reduced" | "disabled"

export type RenderStrategy = "shared-volume-mpr" | "local-fullres-reslice"

export type DegradationLevel = 0 | 1 | 2 | 3 | 4

export interface StudyEventAttribution {
  readonly studySessionId: string
  readonly openGeneration: number
  readonly volume: ArtifactRef | null
  readonly volumeRefKey: string | null
  readonly projectId: string | null
  readonly workspaceId: string | null
  readonly permissions: readonly string[]
}

export interface ViewerTwoDDescriptor {
  readonly width: number
  readonly height: number
  readonly frameCount: number
  readonly dtype?: RegularGrid["dtype"]
  readonly missingGeometryFields?: readonly string[]
}

export interface ViewerDisplayWindowDescriptor {
  readonly calMin?: number | null
  readonly calMax?: number | null
  readonly robustMin?: number
  readonly robustMax?: number
  readonly recommendedWindowWidth: number
  readonly recommendedWindowLevel: number
  readonly source?: string
}

export interface ViewerVolumeDescriptor {
  readonly volumeRef: ArtifactRef
  readonly name?: string
  readonly modality?: string
  readonly intensityUnit?: string | null
  readonly displayWindow?: ViewerDisplayWindowDescriptor | null
  readonly grid?: RegularGrid | null
  readonly geometryCapability?: GeometryCapability
  readonly twoDDescriptor?: ViewerTwoDDescriptor
  readonly frameQuality?: FrameQuality
  readonly qualityReason?: string
  readonly missingSliceIndices?: readonly number[]
  readonly sliceRescale?: ReadonlyArray<{
    readonly zIndex?: number
    readonly slope: number
    readonly intercept: number
  }>
  readonly defaultRescaleSlope?: number
  readonly defaultRescaleIntercept?: number
  readonly initialSliceIndex?: number
  readonly initialCrosshairVoxel?: readonly [number, number, number]
}

export interface ViewerAxialSliceData {
  readonly sliceIndex: number
  readonly width: number
  readonly height: number
  readonly dtype: RegularGrid["dtype"]
  readonly rawValues: Int16Array | Uint16Array | Uint8Array | Float32Array
  readonly rawInt16?: Int16Array
  readonly huFloat32?: Float32Array
  readonly rescaleSlope: number
  readonly rescaleIntercept: number
  readonly byteLength: number
  readonly httpStatus?: number
  readonly contentRange?: string | null
  readonly sliceSha256?: string | null
  readonly frameQuality?: FrameQuality
  readonly qualityReason?: string
}

export interface ViewerSegmentDescriptor {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly colorRgb: readonly [number, number, number]
  readonly voxelCount: number
  readonly volumeMm3: number
  readonly volumeMl: number
  readonly bboxIjk?:
    | readonly [number, number, number, number, number, number]
    | null
  readonly visible?: boolean
  readonly opacity?: number
  readonly previewMeshBytes?: number
}

export interface ViewerSegmentationDescriptor {
  readonly segmentationRef: ArtifactRef
  readonly name?: string
  readonly targetVolume: ArtifactRef
  readonly approvedHead: ArtifactRef | null
  readonly referenceLabel?: string
  readonly segments: readonly ViewerSegmentDescriptor[]
}

export interface ViewerMaskSliceData {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly sliceIndex: number
  readonly width: number
  readonly height: number
  readonly maskU8: Uint8Array
}

export interface ViewerMaskVolumeData {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly originIjk: readonly [number, number, number]
  readonly dimensionsXYZ: readonly [number, number, number]
  readonly maskData: Uint8Array
}

export interface ViewerDataSource {
  readonly id?: string
  readonly projectId?: string | null
  readonly workspaceId?: string | null
  readonly permissions?: readonly string[]
  readonly authSessionId?: string | null
  getVolumeMetadata(
    volume: ArtifactRef,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerVolumeDescriptor>
  readAxialSlice(
    volume: ArtifactRef,
    sliceIndex: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerAxialSliceData>
  readAxialSliceBatch?(
    volume: ArtifactRef,
    sliceIndices: readonly number[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly ViewerAxialSliceData[]>
  getSegmentationMetadata?(
    segmentation: ArtifactRef,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerSegmentationDescriptor>
  readSegmentMaskSlice?(
    segmentation: ArtifactRef,
    segmentId: string,
    sliceIndex: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerMaskSliceData>
  readSegmentMaskVolume?(
    segmentation: ArtifactRef,
    segmentId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerMaskVolumeData>
}

export interface FirstFrameEvent extends StudyEventAttribution {
  readonly volume: ArtifactRef
  readonly sliceIndex: number
  readonly orientation: MprPlane
  readonly worldLPS: Vec3 | null
  readonly voxelXYZ: readonly [number, number, number]
  readonly firstFrameMs: number
  readonly interactive: true
  readonly orientationLabels: PlaneOrientationLabels
  readonly byteLength: number
  readonly geometryCapability: GeometryCapability
  readonly frameQuality: FrameQuality
}

export interface MprReadyEvent extends StudyEventAttribution {
  readonly volume: ArtifactRef
  readonly mprReadyMs: number
  readonly firstFrameMs: number | null
  readonly sliceCount: number
  readonly reusedSliceCount: number
  readonly cachedVolumeCount: number
  readonly cornerstoneCachedVolumeCount: number
  readonly renderMode: "cornerstone-webgl2" | "canvas2d-fallback"
  readonly renderStrategy: RenderStrategy
  readonly activePlanes: readonly MprPlane[]
  readonly frameQuality: FrameQuality
}

export interface ViewerProgressEvent extends StudyEventAttribution {
  readonly stage: ViewerLifecycleStage
  readonly loadedSlices: number
  readonly totalSlices: number
  readonly percent: number
}

export interface ViewerErrorEvent extends StudyEventAttribution {
  readonly code: string
  readonly message: string
  readonly stage: ViewerLifecycleStage
}

export type IsolatedLateEventKind =
  | "metadata"
  | "first-frame"
  | "slice"
  | "batch-slices"
  | "segmentation"
  | "progress"
  | "mpr-ready"
  | "error"

export interface IsolatedLateEvent extends StudyEventAttribution {
  readonly kind: IsolatedLateEventKind
  readonly activeStudySessionId: string | null
  readonly activeOpenGeneration: number
  readonly detail: string
  readonly timestampMs: number
}

export interface ResourceBudgetLimits {
  /** Total workbench CPU data budget (default 1.5 GiB per plan §16.3). */
  readonly cpuDataBudgetBytes: number
  /** Slice image cache cap (default 768 MiB per plan §16.3). */
  readonly imageCacheBudgetBytes: number
  /** Total workbench GPU texture + mesh budget (default 1.5 GiB per plan §16.3). */
  readonly gpuBudgetBytes: number
  /** Watermark ratio that triggers Step 1-3 degradation (default 0.80). */
  readonly watermarkHighRatio: number
  /** Hard budget ratio that triggers Step 4 fallback (default 1.0). */
  readonly watermarkCriticalRatio: number
}

export interface ResourceBudgetSnapshot {
  readonly imageCacheBytes: number
  readonly extraArrayBytes: number
  readonly gpuTextureBytes: number
  readonly previewMeshBytes: number
  readonly previewMeshLod: PreviewMeshLod
  readonly cpuTotalBytes: number
  readonly cpuUtilizationRatio: number
  readonly gpuUtilizationRatio: number
  readonly pinnedResourceCount: number
  readonly unpinnedResourceCount: number
  readonly evictedUnpinnedCount: number
  readonly degradationLevel: DegradationLevel
  readonly degradationReasons: readonly string[]
  readonly prefetchPaused: boolean
  readonly renderStrategy: RenderStrategy
  readonly budgetLimits: ResourceBudgetLimits
}

export interface ViewerCapabilities {
  readonly canView2D: boolean
  readonly canViewMpr3D: boolean
  readonly canEdit: boolean
  readonly canMeasure3D: boolean
  readonly canObserveQuantitative: boolean
  readonly blockReasonCode: CapabilityBlockReasonCode | null
  readonly blockReasonMessage: string | null
  readonly reasons: readonly string[]
}

export interface QuantitativeActionResult<T = unknown> {
  readonly ok: boolean
  readonly value?: T
  readonly code?: CapabilityBlockReasonCode
  readonly message?: string
}

export interface MountViewerOptions {
  readonly container: HTMLElement
  readonly dataSource: ViewerDataSource
  readonly signal?: AbortSignal
  readonly layout?: ViewerLayout
  readonly autoHydrateMpr?: boolean
  readonly volumeBackingMode?: VolumeBackingMode
  readonly axialSliceCacheBudgetBytes?: number
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly prefetchRadius?: number
  readonly budgetLimits?: Partial<ResourceBudgetLimits>
  readonly onFirstFrame?: (event: FirstFrameEvent) => void
  readonly onMprReady?: (event: MprReadyEvent) => void
  readonly onProgress?: (event: ViewerProgressEvent) => void
  readonly onStateChange?: (state: ViewerState) => void
  readonly onError?: (error: ViewerErrorEvent) => void
  readonly onIsolatedLateEvent?: (event: IsolatedLateEvent) => void
  readonly onCommitDistance?: DistanceToolCommitHook
}

export type ViewerControllerOptions = MountViewerOptions

export interface OpenVolumeOptions {
  readonly dataSource?: ViewerDataSource
  readonly studySessionId?: string
  readonly projectId?: string | null
  readonly workspaceId?: string | null
  readonly permissions?: readonly string[]
  readonly authSessionId?: string | null
  readonly segmentation?: ArtifactRef | null
  readonly initialSliceIndex?: number
  readonly initialCrosshairVoxel?: readonly [number, number, number]
  readonly hydrateMpr?: boolean
  readonly waitForMpr?: boolean
  readonly allowPartialFrames?: boolean
  readonly volumeBackingMode?: VolumeBackingMode
  readonly axialSliceCacheBudgetBytes?: number
  readonly signal?: AbortSignal
}

export interface ViewerViewportAttachConfig {
  readonly plane: MprPlane
  readonly element: HTMLElement
}

export interface PlaneViewTransform {
  readonly zoom: number
  readonly pan: readonly [number, number]
}

export interface PlaneSliceStatus {
  readonly plane: MprPlane
  readonly active: boolean
  readonly sliceIndex: number
  readonly sliceCount: number
  readonly orientationLabels: PlaneOrientationLabels
  readonly transform: PlaneViewTransform
}

export interface ViewerSegmentState {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly visible: boolean
  readonly opacity: number
  readonly colorRgb: readonly [number, number, number]
  readonly selected: boolean
  readonly voxelCount: number
  readonly volumeMm3: number
  readonly volumeMl: number
  readonly hitAtCrosshair: boolean
  readonly maskLoaded3D: boolean
}

export interface SliceFetchMetrics {
  readonly requestedCount: number
  readonly deduplicatedCount: number
  readonly abortedCount: number
  readonly completedCount: number
  readonly failedCount: number
  readonly cacheHitCount: number
  readonly inFlightCount: number
  readonly cachedSliceCount: number
  readonly cachedSliceBytes: number
  readonly evictedSliceCount: number
  readonly targetSlice: number | null
  readonly finalDisplayedSlice: number | null
}

export interface ViewerCrosshairState {
  readonly voxelXYZ: readonly [number, number, number]
  readonly worldLPS: Vec3 | null
  readonly rawValue: number | null
  readonly calibratedValue: number | null
  readonly intensityUnit: string | null
  readonly hu: number | null
  readonly rescaleSlope: number
  readonly rescaleIntercept: number
  readonly hitSegments: ReadonlyArray<{
    readonly segmentId: string
    readonly segmentNumber: number
    readonly label: string
  }>
}

export interface ViewerTelemetry {
  readonly renderMode: "cornerstone-webgl2" | "canvas2d-fallback" | "empty"
  readonly renderStrategy: RenderStrategy
  readonly volumeBackingMode: VolumeBackingMode
  readonly volumeBackingStage: VolumeBackingStage
  readonly cachedVolumeCount: number
  readonly cornerstoneCachedVolumeCount: number
  readonly sharedVolumeCount: number
  readonly cornerstoneCacheBytes: number
  readonly cornerstoneGpuMemoryBytes: number
  readonly imageCacheBytes: number
  readonly extraArrayBytes: number
  readonly gpuTextureBytes: number
  readonly previewMeshBytes: number
  readonly previewMeshLod: PreviewMeshLod
  readonly sharedVolumeBytes: number
  readonly maskBufferBytes: number
  readonly stagingArrayBytes: number
  readonly totalCpuBufferBytes: number
  readonly promotedFromBoundedCount: number
  readonly reusedCachedSlicesOnPromotion: number
  readonly pinnedResourceCount: number
  readonly unpinnedResourceCount: number
  readonly evictedUnpinnedCount: number
  readonly degradationLevel: DegradationLevel
  readonly degradationReasons: readonly string[]
  readonly prefetchPaused: boolean
  readonly budgetLimits: ResourceBudgetLimits
  readonly cpuTotalBytes: number
  readonly cpuUtilizationRatio: number
  readonly gpuUtilizationRatio: number
  readonly activeViewportCount: number
  readonly activeListenerCount: number
  readonly activeToolAnnotationCount: number
  readonly activeToolGroupCount: number
  readonly contextLossCount: number
  readonly contextRecoveryCount: number
  readonly hydratedSliceCount: number
  readonly totalSliceCount: number
  readonly reusedSliceCount: number
  readonly jsHeapUsedBytes: number | null
  readonly driverLimits: WebGL2DriverLimits
  readonly fetchMetrics: SliceFetchMetrics
}

export type ViewerResourceTelemetry = ViewerTelemetry

export interface ViewerState {
  readonly stage: ViewerLifecycleStage
  readonly layout: ViewerLayout
  readonly interactionMode: ViewerInteractionMode
  readonly distanceMeasurements: readonly ViewerDistanceMeasurementRecord[]
  readonly interactive: boolean
  readonly mounted: boolean
  readonly disposed: boolean
  readonly visibilityPaused: boolean
  readonly contextLost: boolean
  readonly studySessionId: string | null
  readonly openGeneration: number
  readonly projectId: string | null
  readonly workspaceId: string | null
  readonly authSessionId: string | null
  readonly activeStudyPermissions: readonly string[]
  readonly isolatedLateEventCount: number
  readonly isolatedLateEvents: readonly IsolatedLateEvent[]
  readonly geometryCapability: GeometryCapability | null
  readonly missingGeometryFields: readonly string[]
  readonly frameQuality: FrameQuality
  readonly frameQualityReason: string | null
  readonly capabilities: ViewerCapabilities
  readonly volumeRef: ArtifactRef | null
  readonly volumeName: string | null
  readonly modality: string | null
  readonly intensityUnit: string | null
  readonly segmentationRef: ArtifactRef | null
  readonly segmentationApprovedHead: ArtifactRef | null
  readonly segmentationReferenceLabel: string | null
  readonly grid: RegularGrid | null
  readonly firstFrameCount: number
  readonly firstFrameMs: number | null
  readonly mprReadyMs: number | null
  readonly windowLevel: {
    readonly presetId: string
    readonly width: number
    readonly level: number
  }
  readonly crosshair: ViewerCrosshairState | null
  readonly planes: Record<MprPlane, PlaneSliceStatus>
  readonly segments: readonly ViewerSegmentState[]
  readonly selectedSegmentId: string | null
  readonly lastError: ViewerErrorEvent | null
  readonly telemetry: ViewerTelemetry
}

export interface PlaneLandmarkProbe {
  readonly plane: MprPlane
  readonly active: boolean
  readonly sliceIndex: number
  readonly sliceCount: number
  readonly voxelXYZ: readonly [number, number, number] | null
  readonly worldLPS: Vec3 | null
  readonly rawValue: number | null
  readonly calibratedValue: number | null
  readonly intensityUnit: string | null
  readonly hu: number | null
  readonly hitSegmentIds: readonly string[]
  readonly orientationLabels: PlaneOrientationLabels
  readonly canvasPoint: readonly [number, number] | null
  readonly worldFromCanvasLPS: Vec3 | null
  readonly roundtripErrorMm: number | null
  readonly renderStrategy?: RenderStrategy
}

export interface VolumeDataIntegritySummary {
  readonly ctLength: number
  readonly ctSampleChecksum: number
  readonly segments: ReadonlyArray<{
    readonly segmentId: string
    readonly segmentNumber: number
    readonly label: string
    readonly voxelCount: number
    readonly volumeMm3: number
    readonly maskChecksum: number
  }>
}

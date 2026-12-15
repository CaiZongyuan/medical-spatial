import type { ArtifactRef, RegularGrid, Vec3 } from "@medical-spatial/contracts"
import type {
  MprPlane,
  PlaneOrientationLabels,
  WebGL2DriverLimits,
} from "./types.js"

export type ViewerLayout = "axial" | "mpr-3plane"

export type ViewerLifecycleStage =
  | "idle"
  | "loading-first-frame"
  | "first-frame-ready"
  | "hydrating-mpr"
  | "mpr-ready"
  | "error"
  | "disposed"

export interface ViewerVolumeDescriptor {
  readonly volumeRef: ArtifactRef
  readonly name?: string
  readonly grid: RegularGrid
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

export interface FirstFrameEvent {
  readonly volume: ArtifactRef
  readonly sliceIndex: number
  readonly orientation: MprPlane
  readonly worldLPS: Vec3
  readonly voxelXYZ: readonly [number, number, number]
  readonly firstFrameMs: number
  readonly interactive: true
  readonly orientationLabels: PlaneOrientationLabels
  readonly byteLength: number
}

export interface MprReadyEvent {
  readonly volume: ArtifactRef
  readonly mprReadyMs: number
  readonly firstFrameMs: number | null
  readonly sliceCount: number
  readonly reusedSliceCount: number
  readonly cachedVolumeCount: number
  readonly cornerstoneCachedVolumeCount: number
  readonly renderMode: "cornerstone-webgl2" | "canvas2d-fallback"
  readonly activePlanes: readonly MprPlane[]
}

export interface ViewerErrorEvent {
  readonly code: string
  readonly message: string
  readonly stage: ViewerLifecycleStage
}

export interface MountViewerOptions {
  readonly container: HTMLElement
  readonly dataSource: ViewerDataSource
  readonly signal?: AbortSignal
  readonly layout?: ViewerLayout
  readonly autoHydrateMpr?: boolean
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly prefetchRadius?: number
  readonly onFirstFrame?: (event: FirstFrameEvent) => void
  readonly onMprReady?: (event: MprReadyEvent) => void
  readonly onStateChange?: (state: ViewerState) => void
  readonly onError?: (error: ViewerErrorEvent) => void
}

export interface OpenVolumeOptions {
  readonly segmentation?: ArtifactRef | null
  readonly initialSliceIndex?: number
  readonly initialCrosshairVoxel?: readonly [number, number, number]
  readonly hydrateMpr?: boolean
  readonly waitForMpr?: boolean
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
  readonly targetSlice: number | null
  readonly finalDisplayedSlice: number | null
}

export interface ViewerCrosshairState {
  readonly voxelXYZ: readonly [number, number, number]
  readonly worldLPS: Vec3
  readonly rawValue: number | null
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
  readonly cachedVolumeCount: number
  readonly cornerstoneCachedVolumeCount: number
  readonly sharedVolumeCount: number
  readonly cornerstoneCacheBytes: number
  readonly cornerstoneGpuMemoryBytes: number
  readonly sharedVolumeBytes: number
  readonly maskBufferBytes: number
  readonly activeViewportCount: number
  readonly hydratedSliceCount: number
  readonly totalSliceCount: number
  readonly reusedSliceCount: number
  readonly jsHeapUsedBytes: number | null
  readonly driverLimits: WebGL2DriverLimits
  readonly fetchMetrics: SliceFetchMetrics
}

export interface ViewerState {
  readonly stage: ViewerLifecycleStage
  readonly layout: ViewerLayout
  readonly interactive: boolean
  readonly mounted: boolean
  readonly disposed: boolean
  readonly volumeRef: ArtifactRef | null
  readonly volumeName: string | null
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
  readonly hu: number | null
  readonly hitSegmentIds: readonly string[]
  readonly orientationLabels: PlaneOrientationLabels
  readonly canvasPoint: readonly [number, number] | null
  readonly worldFromCanvasLPS: Vec3 | null
  readonly roundtripErrorMm: number | null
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

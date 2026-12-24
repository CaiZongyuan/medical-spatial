import type {
  ArtifactRef,
  DraftRecord,
  HealthResponse,
  JobRecord,
  ProjectImportProvenanceRecord,
  ProjectSummary,
  RegularGrid,
} from "@medical-spatial/contracts"

export type StudioView =
  | "cases"
  | "workbench"
  | "projects"
  | "library"
  | "reviews"
  | "history"
  | "settings"
  | "project"
  | "study"

export interface StudioConnectionConfig {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly token?: string
  readonly sessionToken?: string
}

export interface StudioDiagnosticError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly operationId?: string
  readonly suggestions?: readonly string[]
}

export type StudioStudyStatus = "approved" | "draft" | "reference" | "volume-only"

export interface StudioSegmentItem {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly voxelCount: number
  readonly volumeMl: number
}

export interface StudioSegmentationSummary {
  readonly ref: ArtifactRef
  readonly name: string
  readonly targetVolume: ArtifactRef
  readonly approvedHead: ArtifactRef | null
  readonly referenceStatus: "unapproved-reference" | "approved"
  readonly sourceFormat: "dicom-seg" | "nifti"
  readonly segmentCount: number
  readonly segments: readonly StudioSegmentItem[]
  readonly contentDigestSha256: string | null
  readonly updatedAt: string
}

export interface StudioDisplayWindow {
  readonly calMin?: number | null
  readonly calMax?: number | null
  readonly robustMin?: number
  readonly robustMax?: number
  readonly recommendedWindowWidth: number
  readonly recommendedWindowLevel: number
  readonly source?: string
}

export interface StudioStudyItem {
  readonly key: string
  readonly projectId: string
  readonly projectName: string
  readonly name: string
  readonly modality: string
  readonly intensityUnit?: string | null
  readonly displayWindow?: StudioDisplayWindow | null
  readonly studyRef: ArtifactRef | null
  readonly volumeRef: ArtifactRef
  readonly dimensionsXYZ: readonly [number, number, number]
  readonly sliceCount: number
  readonly spacingMm: readonly [number, number, number]
  readonly frameId: string
  readonly regularGrid: RegularGrid
  readonly huRange: { readonly min: number; readonly max: number } | null
  readonly sourceSeriesDigestSha256: string | null
  readonly segmentations: readonly StudioSegmentationSummary[]
  readonly drafts: readonly DraftRecord[]
  readonly status: StudioStudyStatus
  readonly updatedAt: string
}

export interface StudioProjectDetail {
  readonly summary: ProjectSummary
  readonly studies: readonly StudioStudyItem[]
  readonly totalArtifactCount: number
  readonly openDraftCount: number
  readonly availableOperationIds: readonly string[]
  readonly importProvenance?: ProjectImportProvenanceRecord | null
}

export interface StudioRecentPosition {
  readonly workspaceId: string
  readonly projectId: string
  readonly projectName: string
  readonly volumeId: string
  readonly volumeRevision: number
  readonly volumeName: string
  readonly segmentationId: string | null
  readonly segmentationRevision: number | null
  readonly draftId: string | null
  readonly sliceIndex: number
  readonly sliceCount: number
  readonly spacingMm: readonly [number, number, number]
  readonly status: StudioStudyStatus
  readonly visitedAt: string
}

export interface StudioPersistedWorkspaceState {
  readonly schemaVersion: 1
  readonly activeView: StudioView
  readonly activeProjectId: string | null
  readonly activeStudy: {
    readonly projectId: string
    readonly volumeId: string
    readonly volumeRevision: number
    readonly segmentationId: string | null
    readonly segmentationRevision: number | null
    readonly draftId: string | null
    readonly sliceIndex: number
  } | null
  readonly recentStudies: readonly StudioRecentPosition[]
  readonly sidebarCollapsed: boolean
}

export interface StudioWorkspaceSnapshot {
  readonly health: HealthResponse | null
  readonly workspaceId: string
  readonly workspaceName: string
  readonly projects: readonly ProjectSummary[]
  readonly projectDetails: Readonly<Record<string, StudioProjectDetail>>
  readonly allStudies: readonly StudioStudyItem[]
  readonly activeJobCount: number
  readonly activeJobs: readonly JobRecord[]
}

export interface StudioSearchResults {
  readonly projects: readonly ProjectSummary[]
  readonly studies: readonly StudioStudyItem[]
  readonly recents: readonly StudioRecentPosition[]
}

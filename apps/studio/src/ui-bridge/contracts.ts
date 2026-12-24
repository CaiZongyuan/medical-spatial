import {
  AGENT_EXCLUDED_OPERATIONS,
  type ArtifactRef,
  type MaskBboxXYZHalfOpen,
  type ObservationPlane,
  type Vec3,
} from "@medical-spatial/contracts"

export type StudioUiBridgeErrorCode =
  | "UI_SESSION_UNAVAILABLE"
  | "TOOL_FORBIDDEN_BY_POLICY"
  | "TASK_INTENT_DENIED"
  | "SCOPE_VERIFICATION_FAILED"
  | "INVALID_TOOL_ARGUMENTS"
  | "EXEC_AUTHORIZATION_REQUIRED"
  | "LIVE_UI_DRAWING_DEFERRED"
  | "RECEIPT_PRECHECK_UNAVAILABLE"
  | "DELIVERY_CLAIM_UNAVAILABLE"
  | "DELIVERY_CLAIM_CONFLICT"

export class StudioUiBridgeError extends Error {
  readonly code: StudioUiBridgeErrorCode
  readonly retryable: boolean
  readonly details: Record<string, unknown>

  constructor(
    code: StudioUiBridgeErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = "StudioUiBridgeError"
    this.code = code
    this.retryable = Boolean(details.retryable)
    this.details = details
  }
}

export type StudioTaskIntent = "ask" | "edit" | "readonly_replay"

export type StudioToolWorkflowGroup =
  | "observe"
  | "comment"
  | "measure"
  | "draft_edit"
  | "review_run"
  | "case_ai"
  | "live_ui"
  | "ui_control"

export const STUDIO_PI_TASK_READ_TOOLS = [
  "observation.bundle",
  "image.slice",
  "image.montage",
  "image.crop",
  "segmentation.inspect",
  "history.diff",
  "comment.get",
  "comment.reply",
  "run.inspect",
  "spatial.inspectDistance",
] as const

export const STUDIO_PI_TASK_EDIT_TOOLS = [
  "annotation.createPoint",
  "spatial.distance",
  "draft.create",
  "draft.applyPatch",
  "draft.applyStroke",
  "draft.submitReview",
  "exec.requestAuthorization",
  "exec.run",
] as const

export const STUDIO_PI_LIVE_UI_TOOLS = [
  "ui.viewerSnapshot",
  "ui.focusAnchor",
  "ui.getViewState",
  "ui.snapshot",
  "ui.query",
  "ui.act",
] as const

export const STUDIO_PI_STRICTLY_EXCLUDED_TOOLS = [
  ...AGENT_EXCLUDED_OPERATIONS,
  "shell.exec",
  "bash.run",
  "fs.readFile",
  "fs.writeFile",
  "fs.delete",
  "net.upload",
  "net.fetch",
] as const

const EXCLUDED_TOOL_SET = new Set<string>(STUDIO_PI_STRICTLY_EXCLUDED_TOOLS)
const FORBIDDEN_TOOL_PATTERN =
  /^(review\.(approve|reject|setPolicy)|exec\.decide|(?:shell|bash|cmd|powershell)(?:\.|$)|fs\.|file\.|disk\.|net\.|http\.|os\.|workspace\.(backup|restore|inspectBackup))/i

export function isStrictlyExcludedAgentTool(toolName: string): boolean {
  const normalized = toolName.trim()
  if (!normalized) return true
  if (EXCLUDED_TOOL_SET.has(normalized)) return true
  return FORBIDDEN_TOOL_PATTERN.test(normalized)
}

export function assertAgentToolNotExcluded(toolName: string): void {
  if (isStrictlyExcludedAgentTool(toolName)) {
    throw new StudioUiBridgeError(
      "TOOL_FORBIDDEN_BY_POLICY",
      `Tool "${toolName}" is strictly excluded from the Studio Pi agent toolset.`,
      {
        toolName,
        policy: "task_scoped_allowlist_only",
        humanOnlyOrDangerous: true,
      },
    )
  }
}

export interface StudioTaskAuthorizationScope {
  readonly workspaceId: string
  readonly projectId: string
  readonly authorizationEpoch: string
  readonly principalId: string
  readonly sessionId: string
  readonly taskIntent: StudioTaskIntent
  readonly pinnedVolumeRef: ArtifactRef
  readonly pinnedSegmentationRef: ArtifactRef | null
  readonly frameId?: string | null
  readonly commentId: string | null
  readonly deliveryId: string | null
  readonly commentGrantId: string | null
  readonly runId: string | null
  readonly allowedSegmentIds: readonly string[]
  readonly roiBoundsIjk: MaskBboxXYZHalfOpen | null
  readonly liveUiSessionId: string | null
  readonly allowLiveUiActions: boolean
  readonly workflowGroups?: readonly StudioToolWorkflowGroup[]
}

export interface StudioLiveUiSessionBinding {
  readonly connected: boolean
  readonly sessionId: string
  readonly workspaceId: string
  readonly projectId: string
  readonly authorizationEpoch: string
  readonly activeViewportId: string
  readonly isUserDrawing: boolean
}

export interface StudioLiveUiViewState {
  readonly sessionId: string
  readonly workspaceId: string
  readonly projectId: string
  readonly activeViewportId: string
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly windowWidth: number
  readonly windowLevel: number
  readonly crosshairVoxel: readonly [number, number, number]
  readonly viewportRevision: number
  readonly followModeActive: boolean
}

export interface StudioLiveUiSnapshotPayload {
  readonly sessionId: string
  readonly workspaceId: string
  readonly projectId: string
  readonly viewportId: string
  readonly viewportRevision: number
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly windowWidth: number
  readonly windowLevel: number
  readonly pixelWidth: number
  readonly pixelHeight: number
  readonly imageDigestSha256: string
  readonly excludesOverlays: true
}

export interface StudioLiveUiFocusRequest {
  readonly anchorId: string
  readonly label: string
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly worldLPS?: Vec3
  readonly sourceLabel?: string
}

export interface StudioLiveUiFocusResult {
  readonly focused: boolean
  readonly deferredReason?: "user_drawing_active"
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly preservedUserReturnView: boolean
}

/**
 * Pure Studio-local adapter interface bridging live Studio viewport state to
 * `apps/studio/src/ui-bridge/`. Never leaks UI SDK internal types to Core.
 */
export interface StudioLiveUiSessionAdapter {
  getBinding(): StudioLiveUiSessionBinding | null
  getViewState(): StudioLiveUiViewState
  captureViewerSnapshot(params: {
    readonly viewportId?: string
    readonly forModelInference?: boolean
  }): Promise<StudioLiveUiSnapshotPayload> | StudioLiveUiSnapshotPayload
  focusAnchor(
    request: StudioLiveUiFocusRequest,
  ): Promise<StudioLiveUiFocusResult> | StudioLiveUiFocusResult
}

export interface StudioCoreReceiptPrecheckRecord {
  readonly toolName: string
  readonly idempotencyKey: string
  readonly foundInCore: boolean
  readonly externalReceiptId?: string
  readonly output?: unknown
}

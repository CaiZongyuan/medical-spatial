import {
  type ArtifactRef,
  DEFAULT_EXCLUDED_UI_CHROME,
  DEFAULT_VIEW_SHARE_TTL_MS,
  type FollowUnbindReason,
  type LiveViewportSnapshot,
  type ManualTakeoverReason,
  type ObservationPlane,
  SCHEMA_VERSION,
  type Vec3,
  type ViewShareAuthorizationBadge,
  type ViewShareMode,
} from "@medical-spatial/contracts"

export interface ViewportCameraState {
  readonly viewportId: string
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly worldCrosshairLPS: Vec3
  readonly windowWidth: number
  readonly windowLevel: number
  readonly zoom: number
  readonly panPx: readonly [number, number]
  readonly viewportRevision: number
  readonly volume: ArtifactRef
  readonly segmentation: ArtifactRef | null
  readonly visibleSegmentIds: readonly string[]
  readonly frameId: string
  readonly originLPS: Vec3
  readonly stepULPS: Vec3
  readonly stepVLPS: Vec3
  readonly widthPx: number
  readonly heightPx: number
}

export interface AgentObservationFrame {
  readonly observationId: string
  readonly runId?: string | null
  readonly sessionId?: string | null
  readonly workspaceId: string
  readonly projectId: string
  readonly studyId: string
  readonly viewportId?: string
  readonly sequence: number
  readonly bindingEpoch?: number
  readonly status: "in_progress" | "completed" | "failed"
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly coveredSliceIndices?: readonly number[]
  readonly label?: string
  readonly worldAnchorLPS: Vec3
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly zoom?: number
  readonly panPx?: readonly [number, number]
  readonly volume: ArtifactRef
  readonly segmentation?: ArtifactRef | null
  readonly capturedAt?: string
}

export interface ObservationAnchorTarget {
  readonly anchorId: string
  readonly label?: string
  readonly observationId?: string
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly worldLPS: Vec3
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly zoom?: number
  readonly panPx?: readonly [number, number]
  readonly pinnedVolume: ArtifactRef
  readonly pinnedSegmentation?: ArtifactRef | null
  readonly targetViewportId?: string
}

export interface SavedReturnView {
  readonly view: ViewportCameraState
  readonly savedAt: string
  readonly reason: "focus_once" | "follow_mode"
}

export interface PendingFocusTarget {
  readonly anchor: ObservationAnchorTarget
  readonly allowHistorical: boolean
  readonly deferredAt: string
  readonly reason: "active_stroke"
}

export interface StaleRevisionPrompt {
  readonly anchor: ObservationAnchorTarget
  readonly artifactKind: "segmentation" | "volume"
  readonly artifactId: string
  readonly anchorRevision: number
  readonly currentRevision: number
  readonly action: "view_historical"
  readonly message: string
}

export interface AgentIndependentObservationSummary {
  readonly active: boolean
  readonly runId: string | null
  readonly observationId: string | null
  readonly status: "idle" | "in_progress" | "completed" | "failed"
  readonly sequence: number
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly coveredSliceIndices: readonly number[]
  readonly label: string
  readonly worldAnchorLPS: Vec3 | null
  readonly pinnedVolume: ArtifactRef | null
  readonly pinnedSegmentation: ArtifactRef | null
  readonly updatedAt: string | null
}

export interface LocalViewShareGrantState {
  readonly grantId: string
  readonly mode: ViewShareMode
  readonly viewportId: string
  readonly authorizedViewportIds: readonly string[]
  readonly allowedViewportRevision: number | null
  readonly expiresAt: string
  readonly createdAt: string
  readonly modelPixelAccessAuthorized: boolean
  readonly allowedModelDestinations: readonly string[]
  readonly allowEditWrite: false
  readonly consumed: boolean
  readonly revoked: boolean
}

export type ViewCollaborationMode = "independent" | "following"

export interface ViewCollaborationState {
  readonly mode: ViewCollaborationMode
  readonly authorizationBadge: ViewShareAuthorizationBadge
  readonly sessionConnected: boolean
  readonly workspaceId: string
  readonly projectId: string
  readonly studyId: string
  readonly sessionId: string
  readonly bindingEpoch: number
  readonly primaryViewportId: string
  readonly availableViewportIds: readonly string[]
  readonly authorizedViewportIds: readonly string[]
  readonly userView: ViewportCameraState
  readonly agentIndependentObservation: AgentIndependentObservationSummary
  readonly isActivelyDrawing: boolean
  readonly savedReturnView: SavedReturnView | null
  readonly pendingFocusTarget: PendingFocusTarget | null
  readonly staleRevisionPrompt: StaleRevisionPrompt | null
  readonly historicalInspectionRef: ArtifactRef | null
  readonly lastTakeoverReason: ManualTakeoverReason | null
  readonly lastUnbindReason: FollowUnbindReason | null
  readonly activeShareGrant: LocalViewShareGrantState | null
  readonly lastSharedSnapshot: LiveViewportSnapshot | null
  readonly droppedLateFrameCount: number
  readonly lastAppliedFollowSequence: number
  readonly statusAnnouncement: string
}

export interface RenderLayerCaptureResult {
  readonly imagePngBase64?: string
  readonly imageSha256?: string
  readonly widthPx?: number
  readonly heightPx?: number
  readonly renderLayerOnly: true
}

export interface ViewCollaborationControllerOptions {
  readonly workspaceId: string
  readonly projectId: string
  readonly studyId: string
  readonly sessionId: string
  readonly availableViewportIds?: readonly string[]
  readonly initialUserView: ViewportCameraState
  readonly autoApplyDeferredFocus?: boolean
  readonly defaultShareTtlMs?: number
  readonly nowMs?: () => number
  readonly captureRenderLayer?: (
    viewportId: string,
    view: ViewportCameraState,
  ) => RenderLayerCaptureResult | null
  readonly onApplyViewport?: (
    viewportId: string,
    nextView: ViewportCameraState,
    reason: "focus_once" | "follow_frame" | "return_previous" | "historical_focus",
  ) => void
}

export interface ShareCurrentViewOnceOptions {
  readonly viewportId?: string
  readonly ttlMs?: number
  readonly modelPixelAccessAuthorized?: boolean
  readonly allowedModelDestinations?: readonly string[]
}

export type ShareCurrentViewOnceResult =
  | {
      readonly ok: true
      readonly grant: LocalViewShareGrantState
      readonly snapshot: LiveViewportSnapshot
    }
  | {
      readonly ok: false
      readonly code: "UI_SESSION_UNAVAILABLE" | "PERMISSION_DENIED"
      readonly message: string
    }

export type ConsumeOneShotShareResult =
  | {
      readonly ok: true
      readonly snapshot: LiveViewportSnapshot
      readonly grantId: string
      readonly grantConsumed: true
    }
  | {
      readonly ok: false
      readonly code:
        | "UI_SESSION_UNAVAILABLE"
        | "VIEW_SHARE_EXPIRED_OR_CONSUMED"
        | "MODEL_PIXEL_ACCESS_DENIED"
        | "PERMISSION_DENIED"
      readonly reason: string
      readonly message: string
    }

export type FocusObservationResult =
  | {
      readonly status: "focused"
      readonly appliedView: ViewportCameraState
      readonly savedReturnView: SavedReturnView
    }
  | {
      readonly status: "deferred_during_stroke"
      readonly pendingFocusTarget: PendingFocusTarget
    }
  | {
      readonly status: "stale_revision_prompt"
      readonly prompt: StaleRevisionPrompt
    }
  | {
      readonly status: "rejected"
      readonly code: "PERMISSION_DENIED"
      readonly message: string
    }

export type ReceiveAgentObservationResult =
  | {
      readonly applied: true
      readonly mode: "following"
      readonly appliedViewportId: string
      readonly appliedView: ViewportCameraState
    }
  | {
      readonly applied: false
      readonly reason:
        | "INDEPENDENT_MODE"
        | "SESSION_DISCONNECTED"
        | "AUTHORIZATION_EXPIRED"
        | "SCOPE_MISMATCH"
        | "LATE_FRAME_EPOCH"
        | "LATE_FRAME_SEQUENCE"
        | "OBSERVATION_INCOMPLETE"
        | "UNAUTHORIZED_VIEWPORT"
        | "ACTIVE_STROKE_PROTECTED"
    }

export type StartFollowResult =
  | {
      readonly ok: true
      readonly bindingEpoch: number
      readonly grant: LocalViewShareGrantState
      readonly savedReturnView: SavedReturnView
    }
  | {
      readonly ok: false
      readonly code: "UI_SESSION_UNAVAILABLE" | "INVALID_ARGUMENT"
      readonly message: string
    }

export type ReturnToPreviousViewResult =
  | {
      readonly ok: true
      readonly restoredView: ViewportCameraState
    }
  | {
      readonly ok: false
      readonly reason: "NO_SAVED_RETURN_VIEW"
    }

let nextLocalGrantSeq = 1

function cloneView(v: ViewportCameraState): ViewportCameraState {
  return {
    ...v,
    worldCrosshairLPS: [
      v.worldCrosshairLPS[0],
      v.worldCrosshairLPS[1],
      v.worldCrosshairLPS[2],
    ],
    panPx: [v.panPx[0], v.panPx[1]],
    volume: { ...v.volume },
    segmentation: v.segmentation ? { ...v.segmentation } : null,
    visibleSegmentIds: [...v.visibleSegmentIds],
    originLPS: [v.originLPS[0], v.originLPS[1], v.originLPS[2]],
    stepULPS: [v.stepULPS[0], v.stepULPS[1], v.stepULPS[2]],
    stepVLPS: [v.stepVLPS[0], v.stepVLPS[1], v.stepVLPS[2]],
  }
}

function formatSliceRangeLabel(
  plane: ObservationPlane,
  sliceIndex: number,
  covered?: readonly number[],
): string {
  const planeLabel =
    plane === "axial" ? "Axial" : plane === "coronal" ? "Coronal" : "Sagittal"
  if (covered && covered.length > 1) {
    const minSlice = Math.min(...covered)
    const maxSlice = Math.max(...covered)
    return `${planeLabel} z=${minSlice}–${maxSlice}`
  }
  return `${planeLabel} z=${sliceIndex}`
}

/**
 * Pure-TypeScript, zero-React state machine for MS-43 (UX-01.a):
 *   - Independent Observation by default (background Agent slices never disturb user viewport/stroke/focus)
 *   - Share Current View Once (single viewportRevision, render-layer only, consumed immediately, independent model pixel access gate)
 *   - Focus Once (saves return view, defers during active stroke, prompts historical view on stale pinned revision)
 *   - Follow Mode (authorized viewports only, completed frames only) & Instant Manual Takeover (scroll/drag/draw)
 *   - Automatic unbind on study/project/session switch, disconnect, auth expiry/revocation, run stop + late-frame rejection
 */
export class ViewCollaborationController {
  private readonly nowMsFn: () => number
  private readonly defaultShareTtlMs: number
  private readonly autoApplyDeferredFocus: boolean
  private readonly captureRenderLayerFn?: ViewCollaborationControllerOptions["captureRenderLayer"]
  private readonly onApplyViewportFn?: ViewCollaborationControllerOptions["onApplyViewport"]
  private readonly listeners = new Set<(state: ViewCollaborationState) => void>()

  private state: ViewCollaborationState
  private frozenSharedSnapshot: LiveViewportSnapshot | null = null

  constructor(options: ViewCollaborationControllerOptions) {
    this.nowMsFn = options.nowMs ?? (() => Date.now())
    this.defaultShareTtlMs =
      options.defaultShareTtlMs ?? DEFAULT_VIEW_SHARE_TTL_MS
    this.autoApplyDeferredFocus = options.autoApplyDeferredFocus ?? true
    this.captureRenderLayerFn = options.captureRenderLayer
    this.onApplyViewportFn = options.onApplyViewport

    const primaryViewportId = options.initialUserView.viewportId
    const availableViewportIds = [
      ...new Set(options.availableViewportIds ?? [primaryViewportId]),
    ]
    if (!availableViewportIds.includes(primaryViewportId)) {
      availableViewportIds.unshift(primaryViewportId)
    }

    this.state = {
      mode: "independent",
      authorizationBadge: "independent",
      sessionConnected: true,
      workspaceId: options.workspaceId,
      projectId: options.projectId,
      studyId: options.studyId,
      sessionId: options.sessionId,
      bindingEpoch: 1,
      primaryViewportId,
      availableViewportIds,
      authorizedViewportIds: [primaryViewportId],
      userView: cloneView(options.initialUserView),
      agentIndependentObservation: {
        active: false,
        runId: null,
        observationId: null,
        status: "idle",
        sequence: 0,
        plane: options.initialUserView.plane,
        sliceIndex: options.initialUserView.sliceIndex,
        coveredSliceIndices: [],
        label: "尚未收到助手观察",
        worldAnchorLPS: null,
        pinnedVolume: null,
        pinnedSegmentation: null,
        updatedAt: null,
      },
      isActivelyDrawing: false,
      savedReturnView: null,
      pendingFocusTarget: null,
      staleRevisionPrompt: null,
      historicalInspectionRef: null,
      lastTakeoverReason: null,
      lastUnbindReason: null,
      activeShareGrant: null,
      lastSharedSnapshot: null,
      droppedLateFrameCount: 0,
      lastAppliedFollowSequence: 0,
      statusAnnouncement: "独立观察模式：主视口完全由您控制。",
    }
  }

  private nowIso(): string {
    return new Date(this.nowMsFn()).toISOString()
  }

  getState(): ViewCollaborationState {
    return this.state
  }

  subscribe(listener: (state: ViewCollaborationState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(next: ViewCollaborationState): void {
    this.state = next
    for (const listener of [...this.listeners]) {
      try {
        listener(this.state)
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private isGrantExpired(grant: LocalViewShareGrantState): boolean {
    const expMs = Date.parse(grant.expiresAt)
    return Number.isFinite(expMs) && this.nowMsFn() >= expMs
  }

  /**
   * Synchronizes the controller's local view state when the user changes viewport
   * properties (without necessarily triggering a takeover if called programmatically
   * to keep camera metadata fresh). Use `handleManualUserInteraction` for manual
   * user scroll/drag/draw/pan/WL/zoom events!
   */
  syncUserView(
    patch: Partial<Omit<ViewportCameraState, "viewportRevision">>,
    options?: { readonly incrementRevision?: boolean },
  ): ViewportCameraState {
    const prev = this.state.userView
    const nextRevision =
      options?.incrementRevision === false
        ? prev.viewportRevision
        : prev.viewportRevision + 1
    const nextView = cloneView({
      ...prev,
      ...patch,
      viewportRevision: nextRevision,
    })

    // Note: advancing user view NEVER auto-sends a new snapshot for an existing share_once grant!
    this.setState({
      ...this.state,
      userView: nextView,
    })
    return nextView
  }

  /**
   * Builds a pure render-layer `LiveViewportSnapshot` for the requested viewport
   * without issuing a grant (reusable by Studio for both `share_once` and `follow_bound`).
   */
  buildCurrentSnapshot(viewportId?: string): LiveViewportSnapshot {
    const vp = viewportId ?? this.state.primaryViewportId
    const view = cloneView(this.state.userView)
    const captured = this.captureRenderLayerFn?.(vp, view) ?? null
    const capturedAt = this.nowIso()
    return {
      schemaVersion: SCHEMA_VERSION,
      sessionId: this.state.sessionId,
      workspaceId: this.state.workspaceId,
      projectId: this.state.projectId,
      studyId: this.state.studyId,
      viewportId: vp,
      viewportRevision: view.viewportRevision,
      plane: view.plane,
      sliceIndex: view.sliceIndex,
      worldCrosshairLPS: [
        view.worldCrosshairLPS[0],
        view.worldCrosshairLPS[1],
        view.worldCrosshairLPS[2],
      ],
      windowWidth: view.windowWidth,
      windowLevel: view.windowLevel,
      zoom: view.zoom,
      panPx: [view.panPx[0], view.panPx[1]],
      volume: { ...view.volume },
      segmentation: view.segmentation ? { ...view.segmentation } : null,
      visibleSegmentIds: [...view.visibleSegmentIds],
      frameId: view.frameId,
      originLPS: [view.originLPS[0], view.originLPS[1], view.originLPS[2]],
      stepULPS: [view.stepULPS[0], view.stepULPS[1], view.stepULPS[2]],
      stepVLPS: [view.stepVLPS[0], view.stepVLPS[1], view.stepVLPS[2]],
      widthPx: captured?.widthPx ?? view.widthPx,
      heightPx: captured?.heightPx ?? view.heightPx,
      ...(captured?.imagePngBase64
        ? { imagePngBase64: captured.imagePngBase64 }
        : {}),
      ...(captured?.imageSha256 ? { imageSha256: captured.imageSha256 } : {}),
      capturedAt,
      renderLayerOnly: true,
      excludedUiChrome: [...DEFAULT_EXCLUDED_UI_CHROME],
    }
  }

  /**
   * Captures ONLY the authorized viewport's render layer (`renderLayerOnly: true`,
   * excluding activity bar, virtual cursor, hover tooltips, and presence overlays)
   * at the exact current `viewportRevision`, issuing a one-shot `share_once` grant.
   */
  shareCurrentViewOnce(
    options?: ShareCurrentViewOnceOptions,
  ): ShareCurrentViewOnceResult {
    if (!this.state.sessionConnected) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        message:
          "Live UI session is disconnected; cannot share live viewport snapshot. Headless independent observations remain available.",
      }
    }

    const viewportId = options?.viewportId ?? this.state.primaryViewportId
    if (!this.state.availableViewportIds.includes(viewportId)) {
      return {
        ok: false,
        code: "PERMISSION_DENIED",
        message: `Viewport "${viewportId}" is not registered in this session.`,
      }
    }

    const snapshot = this.buildCurrentSnapshot(viewportId)
    const now = this.nowMsFn()
    const createdAt = snapshot.capturedAt
    const ttlMs = options?.ttlMs ?? this.defaultShareTtlMs
    const expiresAt = new Date(now + ttlMs).toISOString()
    const grantId = `vsg-local-${nextLocalGrantSeq++}`

    const grant: LocalViewShareGrantState = {
      grantId,
      mode: "share_once",
      viewportId,
      authorizedViewportIds: [viewportId],
      allowedViewportRevision: snapshot.viewportRevision,
      expiresAt,
      createdAt,
      modelPixelAccessAuthorized: options?.modelPixelAccessAuthorized ?? false,
      allowedModelDestinations: [...(options?.allowedModelDestinations ?? [])],
      allowEditWrite: false,
      consumed: false,
      revoked: false,
    }

    this.frozenSharedSnapshot = snapshot
    this.setState({
      ...this.state,
      authorizationBadge:
        this.state.mode === "following" ? "following_agent" : "shared_once",
      activeShareGrant: grant,
      lastSharedSnapshot: snapshot,
      statusAnnouncement: `已单次分享 ${viewportId} (rev=${snapshot.viewportRevision}, z=${snapshot.sliceIndex})，采集后立即结束。`,
    })

    return { ok: true, grant, snapshot }
  }

  /**
   * Consumes the active one-shot share grant locally (mirrors Core's `viewer.snapshot` gate):
   * enforces session connectivity, grant consumption/expiry, viewport scope, exact
   * `viewportRevision`, and independent model pixel access authorization.
   */
  consumeOneShotShare(options?: {
    readonly viewportId?: string
    readonly expectedViewportRevision?: number
    readonly forModelInference?: boolean
    readonly modelDestination?: string
  }): ConsumeOneShotShareResult {
    if (!this.state.sessionConnected) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "SESSION_DISCONNECTED",
        message: "Live UI session is disconnected.",
      }
    }

    const grant = this.state.activeShareGrant
    if (!grant || grant.mode !== "share_once" || !this.frozenSharedSnapshot) {
      return {
        ok: false,
        code: "VIEW_SHARE_EXPIRED_OR_CONSUMED",
        reason: "NO_ACTIVE_SHARE_ONCE_GRANT",
        message:
          "No active one-shot view share grant exists. User must explicitly share the view again.",
      }
    }

    if (grant.consumed || grant.revoked || this.isGrantExpired(grant)) {
      const reason = grant.consumed
        ? "GRANT_CONSUMED"
        : grant.revoked
          ? "GRANT_REVOKED"
          : "GRANT_EXPIRED"
      this.setState({
        ...this.state,
        authorizationBadge:
          this.state.mode === "following" ? "following_agent" : "independent",
        activeShareGrant: { ...grant, consumed: grant.consumed || reason === "GRANT_CONSUMED" },
      })
      return {
        ok: false,
        code: "VIEW_SHARE_EXPIRED_OR_CONSUMED",
        reason,
        message: `One-shot view share grant "${grant.grantId}" is no longer valid (${reason}).`,
      }
    }

    const reqVp = options?.viewportId ?? grant.viewportId
    if (!grant.authorizedViewportIds.includes(reqVp)) {
      return {
        ok: false,
        code: "PERMISSION_DENIED",
        reason: "UNAUTHORIZED_VIEWPORT",
        message: `Viewport "${reqVp}" is not authorized by grant "${grant.grantId}".`,
      }
    }

    if (
      options?.expectedViewportRevision !== undefined &&
      this.frozenSharedSnapshot.viewportRevision !==
        options.expectedViewportRevision
    ) {
      return {
        ok: false,
        code: "VIEW_SHARE_EXPIRED_OR_CONSUMED",
        reason: "VIEWPORT_REVISION_MISMATCH",
        message: `Expected viewportRevision ${options.expectedViewportRevision}, but one-shot share is pinned to ${this.frozenSharedSnapshot.viewportRevision}.`,
      }
    }

    if (options?.forModelInference === true) {
      if (!grant.modelPixelAccessAuthorized) {
        return {
          ok: false,
          code: "MODEL_PIXEL_ACCESS_DENIED",
          reason: "MODEL_PIXEL_ACCESS_NOT_GRANTED",
          message:
            "Model pixel access is independently denied on this view-share grant.",
        }
      }
      if (
        grant.allowedModelDestinations.length > 0 &&
        (!options.modelDestination ||
          !grant.allowedModelDestinations.includes(options.modelDestination))
      ) {
        return {
          ok: false,
          code: "MODEL_PIXEL_ACCESS_DENIED",
          reason: "MODEL_DESTINATION_NOT_ALLOWED",
          message: `Model destination "${options.modelDestination ?? "(none)"}" is not authorized.`,
        }
      }
    }

    const delivered = this.frozenSharedSnapshot
    const consumedGrant: LocalViewShareGrantState = {
      ...grant,
      consumed: true,
    }
    this.setState({
      ...this.state,
      activeShareGrant: consumedGrant,
      authorizationBadge:
        this.state.mode === "following" ? "following_agent" : "independent",
      statusAnnouncement: `单次视图分享已交付 (rev=${delivered.viewportRevision}) 并自动结束。`,
    })

    return {
      ok: true,
      snapshot: delivered,
      grantId: grant.grantId,
      grantConsumed: true,
    }
  }

  /**
   * Marks whether the user is actively holding down a brush/erase stroke.
   * Starting a stroke during Follow mode IMMEDIATELY triggers manual takeover!
   * Ending a stroke flushes any deferred Focus Once target (when `autoApplyDeferredFocus` is true).
   */
  setActivelyDrawing(active: boolean): FocusObservationResult | null {
    if (active) {
      if (this.state.mode === "following") {
        this.handleManualUserInteraction("manual_draw")
        return null
      }
      if (!this.state.isActivelyDrawing) {
        this.setState({
          ...this.state,
          isActivelyDrawing: true,
        })
      }
      return null
    }

    const pending = this.state.pendingFocusTarget
    this.setState({
      ...this.state,
      isActivelyDrawing: false,
    })

    if (pending && this.autoApplyDeferredFocus) {
      return this.applyDeferredFocus()
    }
    return null
  }

  /**
   * One-shot "Locate / Focus Once" onto a pinned observation anchor.
   * - Checks stale revision FIRST (surfaces explicit historical prompt instead of silently jumping onto newer revision).
   * - Defers cleanly when `isActivelyDrawing === true`, preserving the live brush stroke undisturbed.
   * - Saves `savedReturnView` so `returnToPreviousView()` restores the user's exact prior position.
   */
  focusObservationAnchor(
    anchor: ObservationAnchorTarget,
    options?: { readonly allowHistorical?: boolean },
  ): FocusObservationResult {
    const targetViewportId = anchor.targetViewportId ?? this.state.primaryViewportId
    if (!this.state.availableViewportIds.includes(targetViewportId)) {
      return {
        status: "rejected",
        code: "PERMISSION_DENIED",
        message: `Target viewport "${targetViewportId}" is not available in this session.`,
      }
    }

    const allowHistorical = options?.allowHistorical === true

    // 1. Stale revision guard (never silently jump an older pinned anchor onto a newer revision)
    if (!allowHistorical) {
      const currentSeg = this.state.userView.segmentation
      if (
        anchor.pinnedSegmentation &&
        currentSeg &&
        anchor.pinnedSegmentation.id === currentSeg.id &&
        anchor.pinnedSegmentation.revision < currentSeg.revision
      ) {
        const prompt: StaleRevisionPrompt = {
          anchor,
          artifactKind: "segmentation",
          artifactId: currentSeg.id,
          anchorRevision: anchor.pinnedSegmentation.revision,
          currentRevision: currentSeg.revision,
          action: "view_historical",
          message: `该观察锚点固定在历史修订 ${currentSeg.id}@${anchor.pinnedSegmentation.revision}（当前为 @${currentSeg.revision}），是否切换到历史版本查看？`,
        }
        this.setState({
          ...this.state,
          staleRevisionPrompt: prompt,
          statusAnnouncement: prompt.message,
        })
        return { status: "stale_revision_prompt", prompt }
      }

      const currentVol = this.state.userView.volume
      if (
        anchor.pinnedVolume.id === currentVol.id &&
        anchor.pinnedVolume.revision < currentVol.revision
      ) {
        const prompt: StaleRevisionPrompt = {
          anchor,
          artifactKind: "volume",
          artifactId: currentVol.id,
          anchorRevision: anchor.pinnedVolume.revision,
          currentRevision: currentVol.revision,
          action: "view_historical",
          message: `该观察锚点固定在历史影像修订 ${currentVol.id}@${anchor.pinnedVolume.revision}（当前为 @${currentVol.revision}），是否查看历史版本？`,
        }
        this.setState({
          ...this.state,
          staleRevisionPrompt: prompt,
          statusAnnouncement: prompt.message,
        })
        return { status: "stale_revision_prompt", prompt }
      }
    }

    // 2. Deferral during active brush/erase stroke
    if (this.state.isActivelyDrawing) {
      const pendingFocusTarget: PendingFocusTarget = {
        anchor,
        allowHistorical,
        deferredAt: this.nowIso(),
        reason: "active_stroke",
      }
      this.setState({
        ...this.state,
        pendingFocusTarget,
        statusAnnouncement: `检测到正在绘制笔划，已延后定位至 ${anchor.plane} z=${anchor.sliceIndex}，将在完成当前笔划后跳转。`,
      })
      return { status: "deferred_during_stroke", pendingFocusTarget }
    }

    // 3. Save prior view for exact Return to Previous View
    const savedReturnView: SavedReturnView =
      this.state.savedReturnView ?? {
        view: cloneView(this.state.userView),
        savedAt: this.nowIso(),
        reason: "focus_once",
      }

    const nextView = cloneView({
      ...this.state.userView,
      viewportId: targetViewportId,
      plane: anchor.plane,
      sliceIndex: anchor.sliceIndex,
      worldCrosshairLPS: [anchor.worldLPS[0], anchor.worldLPS[1], anchor.worldLPS[2]],
      windowWidth: anchor.windowWidth ?? this.state.userView.windowWidth,
      windowLevel: anchor.windowLevel ?? this.state.userView.windowLevel,
      zoom: anchor.zoom ?? this.state.userView.zoom,
      panPx: anchor.panPx
        ? [anchor.panPx[0], anchor.panPx[1]]
        : [this.state.userView.panPx[0], this.state.userView.panPx[1]],
      viewportRevision: this.state.userView.viewportRevision + 1,
    })

    const historicalRef =
      allowHistorical && anchor.pinnedSegmentation
        ? { ...anchor.pinnedSegmentation }
        : allowHistorical
          ? { ...anchor.pinnedVolume }
          : this.state.historicalInspectionRef

    this.setState({
      ...this.state,
      userView: nextView,
      savedReturnView,
      pendingFocusTarget: null,
      staleRevisionPrompt: null,
      historicalInspectionRef: historicalRef,
      statusAnnouncement: allowHistorical
        ? `已在历史修订上定位至 ${anchor.plane} z=${anchor.sliceIndex}，可随时返回原视图。`
        : `已单次定位至 ${anchor.plane} z=${anchor.sliceIndex}，可随时返回原视图。`,
    })

    this.onApplyViewportFn?.(
      targetViewportId,
      nextView,
      allowHistorical ? "historical_focus" : "focus_once",
    )

    return {
      status: "focused",
      appliedView: nextView,
      savedReturnView,
    }
  }

  confirmHistoricalFocus(): FocusObservationResult | null {
    const prompt = this.state.staleRevisionPrompt
    if (!prompt) return null
    return this.focusObservationAnchor(prompt.anchor, { allowHistorical: true })
  }

  dismissStaleRevisionPrompt(): void {
    if (!this.state.staleRevisionPrompt) return
    this.setState({
      ...this.state,
      staleRevisionPrompt: null,
      statusAnnouncement: "已保留当前修订视图，取消历史定位。",
    })
  }

  applyDeferredFocus(): FocusObservationResult | null {
    const pending = this.state.pendingFocusTarget
    if (!pending) return null
    return this.focusObservationAnchor(pending.anchor, {
      allowHistorical: pending.allowHistorical,
    })
  }

  cancelDeferredFocus(): void {
    if (!this.state.pendingFocusTarget) return
    this.setState({
      ...this.state,
      pendingFocusTarget: null,
      statusAnnouncement: "已取消延后的定位请求。",
    })
  }

  /**
   * Restores the exact saved view prior to Focus Once or Follow Mode.
   * Remains enabled even after immediate manual takeover!
   */
  returnToPreviousView(): ReturnToPreviousViewResult {
    const saved = this.state.savedReturnView
    if (!saved) {
      return { ok: false, reason: "NO_SAVED_RETURN_VIEW" }
    }

    const restoredView = cloneView({
      ...saved.view,
      viewportRevision: this.state.userView.viewportRevision + 1,
    })
    const wasFollowing = this.state.mode === "following"
    const nextEpoch = wasFollowing
      ? this.state.bindingEpoch + 1
      : this.state.bindingEpoch

    this.setState({
      ...this.state,
      mode: "independent",
      authorizationBadge: this.state.sessionConnected
        ? "independent"
        : "session_disconnected",
      bindingEpoch: nextEpoch,
      userView: restoredView,
      savedReturnView: null,
      pendingFocusTarget: null,
      staleRevisionPrompt: null,
      historicalInspectionRef: null,
      activeShareGrant:
        wasFollowing && this.state.activeShareGrant
          ? { ...this.state.activeShareGrant, revoked: true }
          : this.state.activeShareGrant,
      lastUnbindReason: wasFollowing ? "user_stopped" : this.state.lastUnbindReason,
      statusAnnouncement: `已返回原视图 (${restoredView.plane} z=${restoredView.sliceIndex})。`,
    })

    this.onApplyViewportFn?.(
      restoredView.viewportId,
      restoredView,
      "return_previous",
    )

    return { ok: true, restoredView }
  }

  /**
   * Starts session-bound Follow Mode for explicitly authorized viewport(s) only.
   */
  startFollow(options?: {
    readonly authorizedViewportIds?: readonly string[]
    readonly ttlMs?: number
    readonly modelPixelAccessAuthorized?: boolean
    readonly allowedModelDestinations?: readonly string[]
  }): StartFollowResult {
    if (!this.state.sessionConnected) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        message: "Cannot start Follow mode while the live UI session is disconnected.",
      }
    }

    const authorizedViewportIds = [
      ...new Set(options?.authorizedViewportIds ?? [this.state.primaryViewportId]),
    ]
    if (authorizedViewportIds.length === 0) {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        message: "Follow mode requires at least one authorized viewportId.",
      }
    }
    for (const vp of authorizedViewportIds) {
      if (!this.state.availableViewportIds.includes(vp)) {
        return {
          ok: false,
          code: "INVALID_ARGUMENT",
          message: `Viewport "${vp}" is not registered in this session.`,
        }
      }
    }

    const now = this.nowMsFn()
    const createdAt = new Date(now).toISOString()
    const ttlMs = options?.ttlMs ?? this.defaultShareTtlMs
    const expiresAt = new Date(now + ttlMs).toISOString()
    const nextEpoch = this.state.bindingEpoch + 1
    const savedReturnView: SavedReturnView =
      this.state.savedReturnView ?? {
        view: cloneView(this.state.userView),
        savedAt: createdAt,
        reason: "follow_mode",
      }

    const grant: LocalViewShareGrantState = {
      grantId: `vsg-follow-${nextLocalGrantSeq++}`,
      mode: "follow_bound",
      viewportId: authorizedViewportIds[0]!,
      authorizedViewportIds,
      allowedViewportRevision: null,
      expiresAt,
      createdAt,
      modelPixelAccessAuthorized: options?.modelPixelAccessAuthorized ?? false,
      allowedModelDestinations: [...(options?.allowedModelDestinations ?? [])],
      allowEditWrite: false,
      consumed: false,
      revoked: false,
    }

    this.setState({
      ...this.state,
      mode: "following",
      authorizationBadge: "following_agent",
      bindingEpoch: nextEpoch,
      authorizedViewportIds,
      savedReturnView,
      lastTakeoverReason: null,
      lastUnbindReason: null,
      activeShareGrant: grant,
      statusAnnouncement: `已开启跟随助手（仅联动 ${authorizedViewportIds.join(", ")}），手动滚动、拖动或绘制将立即接管。`,
    })

    return {
      ok: true,
      bindingEpoch: nextEpoch,
      grant,
      savedReturnView,
    }
  }

  /**
   * Stops Follow mode cleanly and increments bindingEpoch so late frames are dropped.
   */
  stopFollow(reason: FollowUnbindReason = "user_stopped"): void {
    const nextEpoch = this.state.bindingEpoch + 1
    const nextBadge: ViewShareAuthorizationBadge = !this.state.sessionConnected
      ? "session_disconnected"
      : reason === "manual_takeover"
        ? "manual_takeover"
        : "independent"
    const updatedGrant =
      this.state.activeShareGrant &&
      this.state.activeShareGrant.mode === "follow_bound"
        ? { ...this.state.activeShareGrant, revoked: true }
        : this.state.activeShareGrant

    this.setState({
      ...this.state,
      mode: "independent",
      authorizationBadge: nextBadge,
      bindingEpoch: nextEpoch,
      activeShareGrant: updatedGrant,
      lastUnbindReason: reason,
      statusAnnouncement: `已解除跟随模式 (${reason})，主视口恢复独立控制。`,
    })
  }

  /**
   * Immediate Manual Takeover: ANY user scroll, drag, pan, WL, zoom, or draw
   * IMMEDIATELY exits Follow mode, increments bindingEpoch to invalidate late frames,
   * updates authorization badge to `manual_takeover`, and PRESERVES `savedReturnView`!
   */
  handleManualUserInteraction(
    reason: ManualTakeoverReason,
    nextViewPatch?: Partial<Omit<ViewportCameraState, "viewportRevision">>,
  ): { readonly tookOverFromFollow: boolean; readonly userView: ViewportCameraState } {
    const wasFollowing = this.state.mode === "following"
    const nextView = nextViewPatch
      ? cloneView({
          ...this.state.userView,
          ...nextViewPatch,
          viewportRevision: this.state.userView.viewportRevision + 1,
        })
      : this.state.userView

    const nextIsDrawing =
      reason === "manual_draw" ? true : this.state.isActivelyDrawing

    if (wasFollowing) {
      const nextEpoch = this.state.bindingEpoch + 1
      const revokedGrant =
        this.state.activeShareGrant &&
        this.state.activeShareGrant.mode === "follow_bound"
          ? { ...this.state.activeShareGrant, revoked: true }
          : this.state.activeShareGrant

      this.setState({
        ...this.state,
        mode: "independent",
        authorizationBadge: "manual_takeover",
        bindingEpoch: nextEpoch,
        userView: nextView,
        isActivelyDrawing: nextIsDrawing,
        activeShareGrant: revokedGrant,
        lastTakeoverReason: reason,
        lastUnbindReason: "manual_takeover",
        // CRITICAL: preserve savedReturnView so user can still click "Return to Previous View"!
        savedReturnView: this.state.savedReturnView,
        statusAnnouncement: `您已通过手动操作 (${reason}) 立即接管视口，已退出跟随模式，仍可返回原视图。`,
      })
      return { tookOverFromFollow: true, userView: nextView }
    }

    // In independent mode: update userView / drawing state, never auto-send share_once
    this.setState({
      ...this.state,
      userView: nextView,
      isActivelyDrawing: nextIsDrawing,
    })
    return { tookOverFromFollow: false, userView: nextView }
  }

  /**
   * Receives an Agent observation frame (e.g. from background `image.montage` / `observation.bundle` / run SSE).
   * - In `independent` mode: updates sidebar `agentIndependentObservation` summary ONLY; NEVER touches userView!
   * - In `following` mode: strictly validates connectivity, grant expiry, scope, bindingEpoch,
   *   monotonic sequence, `status === "completed"`, and `authorizedViewportIds` before moving viewport!
   */
  receiveAgentObservation(
    frame: AgentObservationFrame,
  ): ReceiveAgentObservationResult {
    const scopeMatches =
      frame.workspaceId === this.state.workspaceId &&
      frame.projectId === this.state.projectId &&
      frame.studyId === this.state.studyId &&
      (!frame.sessionId || frame.sessionId === this.state.sessionId)

    // Always reject cross-scope frames completely (even from sidebar summary!)
    if (!scopeMatches) {
      this.setState({
        ...this.state,
        droppedLateFrameCount: this.state.droppedLateFrameCount + 1,
      })
      return { applied: false, reason: "SCOPE_MISMATCH" }
    }

    // Drop frames from an older bindingEpoch if explicitly tagged
    if (
      frame.bindingEpoch !== undefined &&
      frame.bindingEpoch < this.state.bindingEpoch
    ) {
      this.setState({
        ...this.state,
        droppedLateFrameCount: this.state.droppedLateFrameCount + 1,
      })
      return { applied: false, reason: "LATE_FRAME_EPOCH" }
    }

    const updatedSummary: AgentIndependentObservationSummary = {
      active: true,
      runId: frame.runId ?? this.state.agentIndependentObservation.runId,
      observationId: frame.observationId,
      status: frame.status,
      sequence: Math.max(frame.sequence, this.state.agentIndependentObservation.sequence),
      plane: frame.plane,
      sliceIndex: frame.sliceIndex,
      coveredSliceIndices: frame.coveredSliceIndices
        ? [...frame.coveredSliceIndices]
        : [frame.sliceIndex],
      label:
        frame.label ??
        formatSliceRangeLabel(frame.plane, frame.sliceIndex, frame.coveredSliceIndices),
      worldAnchorLPS: [
        frame.worldAnchorLPS[0],
        frame.worldAnchorLPS[1],
        frame.worldAnchorLPS[2],
      ],
      pinnedVolume: { ...frame.volume },
      pinnedSegmentation: frame.segmentation ? { ...frame.segmentation } : null,
      updatedAt: frame.capturedAt ?? this.nowIso(),
    }

    // Default independent observation mode: NEVER mutate user's primary viewport!
    if (this.state.mode !== "following") {
      this.setState({
        ...this.state,
        agentIndependentObservation: updatedSummary,
      })
      return { applied: false, reason: "INDEPENDENT_MODE" }
    }

    // Following mode guards:
    if (!this.state.sessionConnected) {
      this.setState({
        ...this.state,
        agentIndependentObservation: updatedSummary,
        droppedLateFrameCount: this.state.droppedLateFrameCount + 1,
      })
      return { applied: false, reason: "SESSION_DISCONNECTED" }
    }

    if (
      !this.state.activeShareGrant ||
      this.state.activeShareGrant.revoked ||
      this.isGrantExpired(this.state.activeShareGrant)
    ) {
      this.setState({
        ...this.state,
        mode: "independent",
        authorizationBadge: "independent",
        bindingEpoch: this.state.bindingEpoch + 1,
        activeShareGrant: this.state.activeShareGrant
          ? { ...this.state.activeShareGrant, revoked: true }
          : null,
        lastUnbindReason: "authorization_expired",
        agentIndependentObservation: updatedSummary,
        droppedLateFrameCount: this.state.droppedLateFrameCount + 1,
        statusAnnouncement: "跟随授权已过期，已自动解除跟随并恢复独立观察。",
      })
      return { applied: false, reason: "AUTHORIZATION_EXPIRED" }
    }

    if (frame.sequence <= this.state.lastAppliedFollowSequence) {
      this.setState({
        ...this.state,
        agentIndependentObservation: updatedSummary,
        droppedLateFrameCount: this.state.droppedLateFrameCount + 1,
      })
      return { applied: false, reason: "LATE_FRAME_SEQUENCE" }
    }

    if (frame.status !== "completed") {
      this.setState({
        ...this.state,
        agentIndependentObservation: updatedSummary,
      })
      return { applied: false, reason: "OBSERVATION_INCOMPLETE" }
    }

    const targetViewportId = frame.viewportId ?? this.state.primaryViewportId
    if (!this.state.authorizedViewportIds.includes(targetViewportId)) {
      this.setState({
        ...this.state,
        agentIndependentObservation: updatedSummary,
      })
      return { applied: false, reason: "UNAUTHORIZED_VIEWPORT" }
    }

    if (this.state.isActivelyDrawing) {
      this.setState({
        ...this.state,
        agentIndependentObservation: updatedSummary,
      })
      return { applied: false, reason: "ACTIVE_STROKE_PROTECTED" }
    }

    const nextView = cloneView({
      ...this.state.userView,
      viewportId: targetViewportId,
      plane: frame.plane,
      sliceIndex: frame.sliceIndex,
      worldCrosshairLPS: [
        frame.worldAnchorLPS[0],
        frame.worldAnchorLPS[1],
        frame.worldAnchorLPS[2],
      ],
      windowWidth: frame.windowWidth ?? this.state.userView.windowWidth,
      windowLevel: frame.windowLevel ?? this.state.userView.windowLevel,
      zoom: frame.zoom ?? this.state.userView.zoom,
      panPx: frame.panPx
        ? [frame.panPx[0], frame.panPx[1]]
        : [this.state.userView.panPx[0], this.state.userView.panPx[1]],
      viewportRevision: this.state.userView.viewportRevision + 1,
    })

    this.setState({
      ...this.state,
      userView: nextView,
      agentIndependentObservation: updatedSummary,
      lastAppliedFollowSequence: frame.sequence,
      statusAnnouncement: `正在跟随助手观察：${updatedSummary.label}。`,
    })

    this.onApplyViewportFn?.(targetViewportId, nextView, "follow_frame")

    return {
      applied: true,
      mode: "following",
      appliedViewportId: targetViewportId,
      appliedView: nextView,
    }
  }

  // --- Context Change / Disconnect / Expiry / Revoke / Run Stop Unbind Handlers ---

  checkAuthorizationExpiry(): boolean {
    const grant = this.state.activeShareGrant
    if (!grant || grant.revoked || grant.consumed) return false
    if (!this.isGrantExpired(grant)) return false

    const wasFollowing = this.state.mode === "following"
    this.setState({
      ...this.state,
      mode: "independent",
      authorizationBadge: this.state.sessionConnected
        ? "independent"
        : "session_disconnected",
      bindingEpoch: this.state.bindingEpoch + 1,
      activeShareGrant: { ...grant, revoked: true },
      lastUnbindReason: wasFollowing
        ? "authorization_expired"
        : this.state.lastUnbindReason,
      statusAnnouncement: "视图共享/跟随授权已过期，已自动恢复独立观察。",
    })
    return true
  }

  revokeAuthorization(): void {
    const wasFollowing = this.state.mode === "following"
    this.frozenSharedSnapshot = null
    this.setState({
      ...this.state,
      mode: "independent",
      authorizationBadge: this.state.sessionConnected
        ? "independent"
        : "session_disconnected",
      bindingEpoch: this.state.bindingEpoch + 1,
      activeShareGrant: this.state.activeShareGrant
        ? { ...this.state.activeShareGrant, revoked: true }
        : null,
      lastUnbindReason: wasFollowing
        ? "authorization_revoked"
        : this.state.lastUnbindReason,
      statusAnnouncement: "已撤回视图授权，恢复独立观察。",
    })
  }

  handleRunStopped(): void {
    const wasFollowing = this.state.mode === "following"
    this.setState({
      ...this.state,
      mode: "independent",
      authorizationBadge: this.state.sessionConnected
        ? "independent"
        : "session_disconnected",
      bindingEpoch: this.state.bindingEpoch + 1,
      activeShareGrant:
        this.state.activeShareGrant?.mode === "follow_bound"
          ? { ...this.state.activeShareGrant, revoked: true }
          : this.state.activeShareGrant,
      lastUnbindReason: wasFollowing ? "run_stopped" : this.state.lastUnbindReason,
      statusAnnouncement: "助手运行已停止，已解除跟随并恢复独立观察。",
    })
  }

  handleDisconnect(): void {
    this.frozenSharedSnapshot = null
    this.setState({
      ...this.state,
      sessionConnected: false,
      mode: "independent",
      authorizationBadge: "session_disconnected",
      bindingEpoch: this.state.bindingEpoch + 1,
      activeShareGrant: this.state.activeShareGrant
        ? { ...this.state.activeShareGrant, revoked: true }
        : null,
      lastUnbindReason: "session_disconnected",
      statusAnnouncement:
        "实时会话已断线，已解除跟随与共享授权；后台独立观察仍可继续。",
    })
  }

  handleReconnect(nextSessionId?: string): void {
    this.setState({
      ...this.state,
      sessionConnected: true,
      sessionId: nextSessionId ?? this.state.sessionId,
      mode: "independent",
      authorizationBadge: "independent",
      bindingEpoch: this.state.bindingEpoch + 1,
      statusAnnouncement: "实时会话已重连，当前保持独立观察模式。",
    })
  }

  handleStudySwitch(params: {
    readonly studyId: string
    readonly volume: ArtifactRef
    readonly segmentation?: ArtifactRef | null
    readonly sliceIndex?: number
  }): void {
    this.frozenSharedSnapshot = null
    const nextView = cloneView({
      ...this.state.userView,
      volume: { ...params.volume },
      segmentation:
        params.segmentation !== undefined
          ? params.segmentation
            ? { ...params.segmentation }
            : null
          : null,
      sliceIndex: params.sliceIndex ?? this.state.userView.sliceIndex,
      viewportRevision: this.state.userView.viewportRevision + 1,
    })
    this.setState({
      ...this.state,
      studyId: params.studyId,
      mode: "independent",
      authorizationBadge: this.state.sessionConnected
        ? "independent"
        : "session_disconnected",
      bindingEpoch: this.state.bindingEpoch + 1,
      userView: nextView,
      savedReturnView: null,
      pendingFocusTarget: null,
      staleRevisionPrompt: null,
      historicalInspectionRef: null,
      activeShareGrant: null,
      lastUnbindReason: "study_switched",
      lastAppliedFollowSequence: 0,
      statusAnnouncement: `已切换检查 (${params.studyId})，自动解除跟随并清空旧视图授权。`,
    })
  }

  handleProjectSwitch(params: {
    readonly projectId: string
    readonly studyId: string
    readonly volume: ArtifactRef
    readonly segmentation?: ArtifactRef | null
    readonly sliceIndex?: number
  }): void {
    this.frozenSharedSnapshot = null
    const nextView = cloneView({
      ...this.state.userView,
      volume: { ...params.volume },
      segmentation:
        params.segmentation !== undefined
          ? params.segmentation
            ? { ...params.segmentation }
            : null
          : null,
      sliceIndex: params.sliceIndex ?? this.state.userView.sliceIndex,
      viewportRevision: this.state.userView.viewportRevision + 1,
    })
    this.setState({
      ...this.state,
      projectId: params.projectId,
      studyId: params.studyId,
      mode: "independent",
      authorizationBadge: this.state.sessionConnected
        ? "independent"
        : "session_disconnected",
      bindingEpoch: this.state.bindingEpoch + 1,
      userView: nextView,
      savedReturnView: null,
      pendingFocusTarget: null,
      staleRevisionPrompt: null,
      historicalInspectionRef: null,
      activeShareGrant: null,
      lastUnbindReason: "project_switched",
      lastAppliedFollowSequence: 0,
      statusAnnouncement: `已切换项目 (${params.projectId})，自动解除跟随并清空旧视图授权。`,
    })
  }

  handleSessionSwitch(nextSessionId: string): void {
    this.frozenSharedSnapshot = null
    this.setState({
      ...this.state,
      sessionId: nextSessionId,
      mode: "independent",
      authorizationBadge: this.state.sessionConnected
        ? "independent"
        : "session_disconnected",
      bindingEpoch: this.state.bindingEpoch + 1,
      activeShareGrant: null,
      lastUnbindReason: "session_switched",
      lastAppliedFollowSequence: 0,
      statusAnnouncement: `已切换会话 (${nextSessionId})，自动解除旧会话跟随与视图授权。`,
    })
  }
}

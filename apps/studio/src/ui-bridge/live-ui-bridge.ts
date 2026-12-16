import {
  StudioUiBridgeError,
  type StudioLiveUiFocusRequest,
  type StudioLiveUiFocusResult,
  type StudioLiveUiSessionAdapter,
  type StudioLiveUiSessionBinding,
  type StudioLiveUiSnapshotPayload,
  type StudioLiveUiViewState,
  type StudioTaskAuthorizationScope,
} from "./contracts"

export interface StudioLiveUiBridgeVerification {
  readonly ok: boolean
  readonly code?: "UI_SESSION_UNAVAILABLE"
  readonly reason?: string
  readonly binding: StudioLiveUiSessionBinding | null
}

/**
 * Encapsulates live UI actions (`ui.getViewState`, `ui.viewerSnapshot`,
 * `ui.focusAnchor`) strictly inside Studio (`apps/studio/src/ui-bridge/`).
 *
 * Every invocation validates the active authorized `sessionId`, `workspaceId`,
 * `projectId`, and `authorizationEpoch`. When disconnected, unbound, or
 * mismatched, it fails closed with `UI_SESSION_UNAVAILABLE` without affecting
 * headless Core or Observation tools.
 */
export class StudioLiveUiBridge {
  private adapter: StudioLiveUiSessionAdapter | null

  constructor(adapter: StudioLiveUiSessionAdapter | null = null) {
    this.adapter = adapter
  }

  attachAdapter(adapter: StudioLiveUiSessionAdapter | null): void {
    this.adapter = adapter
  }

  detachAdapter(): void {
    this.adapter = null
  }

  verifyBinding(
    scope: StudioTaskAuthorizationScope,
  ): StudioLiveUiBridgeVerification {
    if (!scope.allowLiveUiActions) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "live_ui_actions_not_authorized_for_task",
        binding: null,
      }
    }
    if (!scope.liveUiSessionId) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "no_authorized_live_ui_session_bound",
        binding: null,
      }
    }
    if (!this.adapter) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "live_ui_adapter_disconnected",
        binding: null,
      }
    }

    const binding = this.adapter.getBinding()
    if (!binding || !binding.connected) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "live_ui_session_disconnected",
        binding,
      }
    }
    if (binding.sessionId !== scope.liveUiSessionId) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "live_ui_session_id_mismatch",
        binding,
      }
    }
    if (binding.workspaceId !== scope.workspaceId) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "live_ui_workspace_mismatch",
        binding,
      }
    }
    if (binding.projectId !== scope.projectId) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "live_ui_project_mismatch",
        binding,
      }
    }
    if (binding.authorizationEpoch !== scope.authorizationEpoch) {
      return {
        ok: false,
        code: "UI_SESSION_UNAVAILABLE",
        reason: "live_ui_authorization_epoch_mismatch",
        binding,
      }
    }

    return { ok: true, binding }
  }

  private assertAuthorizedAdapter(
    scope: StudioTaskAuthorizationScope,
  ): {
    readonly adapter: StudioLiveUiSessionAdapter
    readonly binding: StudioLiveUiSessionBinding
  } {
    const verification = this.verifyBinding(scope)
    if (!verification.ok || !this.adapter || !verification.binding) {
      throw new StudioUiBridgeError(
        "UI_SESSION_UNAVAILABLE",
        `Live Studio UI session is unavailable (${verification.reason ?? "unbound"}). Headless Core & Observation tools remain unaffected.`,
        {
          reason: verification.reason ?? "unbound",
          expectedSessionId: scope.liveUiSessionId,
          expectedWorkspaceId: scope.workspaceId,
          expectedProjectId: scope.projectId,
          expectedEpoch: scope.authorizationEpoch,
          observedSessionId: verification.binding?.sessionId ?? null,
          observedProjectId: verification.binding?.projectId ?? null,
          observedEpoch: verification.binding?.authorizationEpoch ?? null,
        },
      )
    }
    return { adapter: this.adapter, binding: verification.binding }
  }

  getViewState(scope: StudioTaskAuthorizationScope): StudioLiveUiViewState {
    const { adapter } = this.assertAuthorizedAdapter(scope)
    return adapter.getViewState()
  }

  async viewerSnapshot(
    scope: StudioTaskAuthorizationScope,
    params: {
      readonly viewportId?: string
      readonly forModelInference?: boolean
    } = {},
  ): Promise<StudioLiveUiSnapshotPayload> {
    const { adapter } = this.assertAuthorizedAdapter(scope)
    return await adapter.captureViewerSnapshot(params)
  }

  async focusAnchor(
    scope: StudioTaskAuthorizationScope,
    request: StudioLiveUiFocusRequest,
  ): Promise<StudioLiveUiFocusResult> {
    const { adapter, binding } = this.assertAuthorizedAdapter(scope)
    if (binding.isUserDrawing) {
      return {
        focused: false,
        deferredReason: "user_drawing_active",
        plane: request.plane,
        sliceIndex: request.sliceIndex,
        preservedUserReturnView: true,
      }
    }
    return await adapter.focusAnchor(request)
  }
}

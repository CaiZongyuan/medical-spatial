# `@medical-spatial/agent-sdk-ui`

Optional shared React UI primitives built on top of `@medical-spatial/agent-sdk` for consistent assistant interaction across dual hosts (**Medical Spatial Studio** and **ClinMesh**):

- `AssistantModelPicker` — catalog-driven model selector showing capabilities (`imageInput`, `toolCalling`, `thinkingLevels`) and inference egress class (`local_loopback` / `private_lan` / `external_cloud`).
- `AssistantThinkingPicker` — model-aware thinking level selector using `resolveThinkingLevelFallback` from `@medical-spatial/agent-sdk`, surfacing explicit fallback notices and actual submitted `thinkingLevel`.
- `AssistantWaitingLine` & `AssistantStatusBar` — shared waiting/phase/elapsed/reconnect status feedback (expanded and collapsed friendly) with direct keyboard/pointer Stop control and reduced-motion support.
- `AssistantEventTimeline` — grouped activity timeline (recent 6 + full expandable log), context compaction & recovery badges, and strictly sanitized diagnostics.
- `AssistantApprovalCard` — host-permitted approval card explicitly distinguishing single tool/compute permission from host-domain approval (e.g., medical revision review or clinical order confirmation), disabling mutations while disconnected/resyncing, handling expired/stale states, and preserving keyboard focus without focus theft.
- `AssistantThemeProvider` — CSS custom-property theming contract with built-in Studio (`warm-atelier` / `clay`) and ClinMesh (`clinmesh-clinical`) presets.

## Architecture Boundary

- Purely optional UI package: consumers installing only `@medical-spatial/agent-sdk` NEVER install `react`, `react-dom`, or `@medical-spatial/agent-sdk-ui`.
- Contains ZERO Medical Spatial Core, Imaging, Cornerstone, Hono, SQLite, or HIS business logic.
- Domain-specific visual overlays (such as Studio's spatial projections, observed-slice thumbnails, and candidate mask diffs) stay strictly inside the host application.

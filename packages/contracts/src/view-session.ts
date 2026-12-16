import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { ObservationPlaneSchema } from "./obs.js"
import { ArtifactRefSchema, SCHEMA_VERSION, Vec3Schema } from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- MS-43 (UX-01.a): Live View-Share Authorization & Collaboration Session Contracts ---
// Strictly ephemeral session-scoped runtime state (never persisted as permanent medical revisions).

export const ViewShareModeSchema = z.enum(["share_once", "follow_bound"])
export type ViewShareMode = z.infer<typeof ViewShareModeSchema>

export const ViewShareGrantStatusSchema = z.enum([
  "active",
  "consumed",
  "revoked",
  "expired",
])
export type ViewShareGrantStatus = z.infer<typeof ViewShareGrantStatusSchema>

export const ViewShareAuthorizationBadgeSchema = z.enum([
  "independent",
  "shared_once",
  "following_agent",
  "manual_takeover",
  "session_disconnected",
])
export type ViewShareAuthorizationBadge = z.infer<
  typeof ViewShareAuthorizationBadgeSchema
>

export const ManualTakeoverReasonSchema = z.enum([
  "manual_scroll",
  "manual_drag",
  "manual_draw",
  "manual_wl",
  "manual_zoom",
  "manual_pan",
])
export type ManualTakeoverReason = z.infer<typeof ManualTakeoverReasonSchema>

export const FollowUnbindReasonSchema = z.enum([
  "user_stopped",
  "manual_takeover",
  "study_switched",
  "project_switched",
  "session_switched",
  "session_disconnected",
  "authorization_expired",
  "authorization_revoked",
  "run_stopped",
])
export type FollowUnbindReason = z.infer<typeof FollowUnbindReasonSchema>

export const ExcludedUiChromeKindSchema = z.enum([
  "activity_bar",
  "virtual_cursor",
  "hover_tooltips",
  "agent_presence_overlay",
])
export type ExcludedUiChromeKind = z.infer<typeof ExcludedUiChromeKindSchema>

export const DEFAULT_EXCLUDED_UI_CHROME: readonly ExcludedUiChromeKind[] = [
  "activity_bar",
  "virtual_cursor",
  "hover_tooltips",
  "agent_presence_overlay",
] as const

export const DEFAULT_VIEW_SHARE_TTL_MS = 120_000 as const
export const DEFAULT_VIEW_SESSION_TIMEOUT_MS = 60_000 as const

export const LiveViewportSnapshotSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION),
  sessionId: SafeIdSchema,
  workspaceId: SafeIdSchema.optional(),
  projectId: SafeIdSchema,
  studyId: SafeIdSchema,
  viewportId: SafeIdSchema,
  viewportRevision: z.number().int().nonnegative(),
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int(),
  worldCrosshairLPS: Vec3Schema,
  windowWidth: z.number().finite().positive(),
  windowLevel: z.number().finite(),
  zoom: z.number().finite().positive(),
  panPx: z.tuple([z.number().finite(), z.number().finite()]),
  volume: ArtifactRefSchema,
  segmentation: ArtifactRefSchema.nullable().optional(),
  visibleSegmentIds: z.array(SafeIdSchema).default([]),
  frameId: z.string().min(1),
  originLPS: Vec3Schema,
  stepULPS: Vec3Schema,
  stepVLPS: Vec3Schema,
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  imagePngBase64: z.string().min(1).optional(),
  imageSha256: Sha256HexSchema.optional(),
  capturedAt: z.iso.datetime(),
  renderLayerOnly: z.literal(true),
  excludedUiChrome: z
    .array(ExcludedUiChromeKindSchema)
    .default(["activity_bar", "virtual_cursor", "hover_tooltips", "agent_presence_overlay"]),
})
export type LiveViewportSnapshot = z.infer<typeof LiveViewportSnapshotSchema>

export const ViewShareGrantSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  grantId: SafeIdSchema,
  mode: ViewShareModeSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  studyId: SafeIdSchema,
  sessionId: SafeIdSchema,
  viewportId: SafeIdSchema,
  authorizedViewportIds: z.array(SafeIdSchema).min(1),
  allowedViewportRevision: z.number().int().nonnegative().nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  grantedByActorId: SafeIdSchema,
  consumedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  status: ViewShareGrantStatusSchema,
  modelPixelAccessAuthorized: z.boolean(),
  allowedModelDestinations: z.array(SafeIdSchema).default([]),
  /** Structural invariant: view sharing NEVER grants edit or write permissions. */
  allowEditWrite: z.literal(false),
})
export type ViewShareGrant = z.infer<typeof ViewShareGrantSchema>

export const LiveViewSessionRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sessionId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  studyId: SafeIdSchema,
  actorId: SafeIdSchema,
  connected: z.boolean(),
  viewportIds: z.array(SafeIdSchema).min(1),
  activeViewportId: SafeIdSchema,
  registeredAt: z.iso.datetime(),
  lastHeartbeatAt: z.iso.datetime(),
  disconnectedAt: z.iso.datetime().nullable(),
  latestViewportRevisionByViewport: z.record(SafeIdSchema, z.number().int().nonnegative()).default({}),
  activeGrants: z.array(ViewShareGrantSchema),
})
export type LiveViewSessionRecord = z.infer<typeof LiveViewSessionRecordSchema>

// --- HTTP Request / Response Contracts for /v1/view-sessions/:sessionId/* ---

export const ViewSessionRegisterRequestSchema = z.looseObject({
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  studyId: SafeIdSchema,
  viewportIds: z.array(SafeIdSchema).min(1).max(16),
  activeViewportId: SafeIdSchema.optional(),
  initialSnapshot: LiveViewportSnapshotSchema.optional(),
})
export type ViewSessionRegisterRequest = z.infer<
  typeof ViewSessionRegisterRequestSchema
>

export const ViewSessionHeartbeatRequestSchema = z.looseObject({
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  studyId: SafeIdSchema.optional(),
  activeViewportId: SafeIdSchema.optional(),
  snapshot: LiveViewportSnapshotSchema.optional(),
})
export type ViewSessionHeartbeatRequest = z.infer<
  typeof ViewSessionHeartbeatRequestSchema
>

export const ViewSessionDisconnectRequestSchema = z.looseObject({
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  reason: FollowUnbindReasonSchema.optional(),
})
export type ViewSessionDisconnectRequest = z.infer<
  typeof ViewSessionDisconnectRequestSchema
>

export const ViewSessionShareRequestSchema = z.looseObject({
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  studyId: SafeIdSchema,
  viewportId: SafeIdSchema,
  authorizedViewportIds: z.array(SafeIdSchema).min(1).max(16).optional(),
  mode: ViewShareModeSchema.default("share_once"),
  ttlMs: z.number().int().min(1_000).max(3_600_000).optional(),
  modelPixelAccessAuthorized: z.boolean().default(false),
  allowedModelDestinations: z.array(SafeIdSchema).max(32).optional(),
  snapshot: LiveViewportSnapshotSchema,
})
export type ViewSessionShareRequest = z.infer<
  typeof ViewSessionShareRequestSchema
>

export const ViewSessionRevokeRequestSchema = z.looseObject({
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  grantId: SafeIdSchema.optional(),
  viewportId: SafeIdSchema.optional(),
  reason: FollowUnbindReasonSchema.optional(),
})
export type ViewSessionRevokeRequest = z.infer<
  typeof ViewSessionRevokeRequestSchema
>

export const ViewSessionResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: z.string().min(1),
  data: LiveViewSessionRecordSchema,
})
export type ViewSessionResponse = z.infer<typeof ViewSessionResponseSchema>

export const ViewShareGrantResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: z.string().min(1),
  data: z.looseObject({
    session: LiveViewSessionRecordSchema,
    grant: ViewShareGrantSchema,
  }),
})
export type ViewShareGrantResponse = z.infer<typeof ViewShareGrantResponseSchema>

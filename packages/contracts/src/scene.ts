import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { SafePublicStringSchema } from "./mask-checkpoint.js"
import { ArtifactRefSchema, AssetRefSchema, SCHEMA_VERSION } from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- MS-31 / UI-01.a: Saved Scene Contracts (stored separately from medical revisions) ---

export const SceneLayoutModeSchema = z.enum(["mpr", "refine"])
export type SceneLayoutMode = z.infer<typeof SceneLayoutModeSchema>

export const ScenePlaneSchema = z.enum(["axial", "coronal", "sagittal"])
export type ScenePlane = z.infer<typeof ScenePlaneSchema>

export const SceneCamera3DSchema = z.looseObject({
  azimuthRad: z.number().finite(),
  elevationRad: z.number().finite().min(-1.5).max(1.5),
  zoomFactor: z.number().finite().min(0.1).max(10),
})
export type SceneCamera3D = z.infer<typeof SceneCamera3DSchema>

export const HexColorSchema = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, "Color must be a 6-digit hex string (#RRGGBB).")
export type HexColor = z.infer<typeof HexColorSchema>

export const SceneSegmentAppearanceSchema = z.looseObject({
  segmentId: SafeIdSchema,
  visible: z.boolean(),
  opacity: z.number().finite().min(0).max(1),
  color: HexColorSchema.optional().describe(
    "Optional #RRGGBB color override for 2D/3D segment rendering.",
  ),
  visible3D: z
    .boolean()
    .optional()
    .describe(
      "Optional independent 3D surface visibility override (inherits 2D visible when omitted).",
    ),
  opacity3D: z
    .number()
    .finite()
    .min(0)
    .max(1)
    .optional()
    .describe(
      "Optional independent 3D surface opacity override in [0, 1] (inherits 2D opacity when omitted).",
    ),
})
export type SceneSegmentAppearance = z.infer<
  typeof SceneSegmentAppearanceSchema
>

export const SceneViewportStateSchema = z.looseObject({
  layout: SceneLayoutModeSchema.describe(
    'Workspace viewing layout: "mpr" (orthogonal quad) or "refine" (single-slice + strip).',
  ),
  show3DPanel: z
    .boolean()
    .optional()
    .default(true)
    .describe("Whether the WebGL2 3D surface viewport panel is visible."),
  activePlane: ScenePlaneSchema.optional()
    .default("axial")
    .describe("Active orthogonal plane for scrolling and refinement."),
  crosshairVoxel: z
    .tuple([
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
    ])
    .describe("Zero-based patient-grid crosshair voxel [x, y, z]."),
  zoom: z
    .number()
    .finite()
    .min(0.1)
    .max(20)
    .optional()
    .default(1)
    .describe("2D viewport zoom scale factor."),
  pan: z
    .tuple([z.number().finite(), z.number().finite()])
    .optional()
    .default([0, 0])
    .describe("2D viewport pan offset [dx, dy] in screen pixels."),
  windowWidth: z
    .number()
    .finite()
    .positive()
    .describe("Display window width in HU (presentation-only)."),
  windowLevel: z
    .number()
    .finite()
    .describe("Display window level in HU (presentation-only)."),
  showOverlay: z
    .boolean()
    .optional()
    .default(true)
    .describe("Whether segmentation mask overlay is enabled on 2D viewports."),
  selectedSegmentId: SafeIdSchema.nullable()
    .optional()
    .default(null)
    .describe("Selected target segmentId for inspection/editing."),
  camera3D: SceneCamera3DSchema.nullable()
    .optional()
    .default(null)
    .describe("3D orbit camera viewpoint (azimuthRad, elevationRad, zoomFactor)."),
  segmentAppearance: z
    .array(SceneSegmentAppearanceSchema)
    .max(256)
    .optional()
    .default([])
    .describe("Per-segment display visibility and opacity overrides."),
  reconstructionOrder: z
    .array(z.number().int().positive())
    .max(64)
    .optional()
    .describe(
      "Optional ordered segmentNumber priority list for sequential background 3D surface reconstruction.",
    ),
})
export type SceneViewportState = z.infer<typeof SceneViewportStateSchema>

export const ScenePinnedDigestsSchema = z.looseObject({
  volumeContentSha256: Sha256HexSchema,
  segmentationContentSha256: Sha256HexSchema.nullable(),
  segmentationLogicalDigestSha256: Sha256HexSchema.nullable(),
})
export type ScenePinnedDigests = z.infer<typeof ScenePinnedDigestsSchema>

export const ScenePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("scene"),
  name: SafePublicStringSchema,
  description: SafePublicStringSchema.nullable().default(null),
  volumeRef: ArtifactRefSchema,
  segmentationRef: ArtifactRefSchema.nullable().default(null),
  meshRefs: z.array(ArtifactRefSchema).max(64).default([]),
  measurementRefs: z.array(ArtifactRefSchema).max(64).default([]),
  draftId: SafeIdSchema.nullable().default(null),
  viewport: SceneViewportStateSchema,
  pinnedDigests: ScenePinnedDigestsSchema,
  savedAt: z.iso.datetime(),
})
export type ScenePayload = z.infer<typeof ScenePayloadSchema>

// --- Public Operation Input/Output Schemas: scene.save ---

export const SceneSaveInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  name: SafePublicStringSchema.max(256).describe(
    "Human-readable display name for this saved scene.",
  ),
  description: SafePublicStringSchema.max(1024)
    .nullable()
    .optional()
    .describe("Optional descriptive note for this scene."),
  sceneArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit scene artifact ID (appends a new revision if already owned by this project).",
  ),
  volumeRef: ArtifactRefSchema.describe(
    "Pinned volume artifact reference ({ id, revision }). Never copied or modified.",
  ),
  segmentationRef: ArtifactRefSchema.nullable()
    .optional()
    .default(null)
    .describe(
      "Optional pinned segmentation artifact reference ({ id, revision }). Saving a scene NEVER increments segmentation revisions.",
    ),
  meshRefs: z
    .array(ArtifactRefSchema)
    .max(64)
    .optional()
    .default([])
    .describe("Optional pinned formal/preview mesh artifact references shown in this scene."),
  measurementRefs: z
    .array(ArtifactRefSchema)
    .max(64)
    .optional()
    .default([])
    .describe("Optional pinned measurement artifact references associated with this scene."),
  draftId: SafeIdSchema.nullable()
    .optional()
    .default(null)
    .describe("Optional draft ID context for reference when reopening."),
  viewport: SceneViewportStateSchema.describe(
    "Presentation state: layout, 3D camera orbit, crosshair/slice, zoom/pan, W/L, and per-segment visibility/opacity.",
  ),
})
export type SceneSaveInput = z.infer<typeof SceneSaveInputSchema>

export const SceneSaveOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  scene: ArtifactRefSchema,
  sceneAsset: AssetRefSchema,
  contentSha256: Sha256HexSchema,
  name: SafePublicStringSchema,
  description: SafePublicStringSchema.nullable(),
  volumeRef: ArtifactRefSchema,
  segmentationRef: ArtifactRefSchema.nullable(),
  meshRefs: z.array(ArtifactRefSchema),
  measurementRefs: z.array(ArtifactRefSchema),
  draftId: SafeIdSchema.nullable(),
  viewport: SceneViewportStateSchema,
  pinnedDigests: ScenePinnedDigestsSchema,
  isHistorical: z.boolean(),
  latestSegmentationRevision: z.number().int().min(1).nullable(),
  latestVolumeRevision: z.number().int().min(1),
  savedAt: z.iso.datetime(),
})
export type SceneSaveOutput = z.infer<typeof SceneSaveOutputSchema>

// --- Public Operation Input/Output Schemas: scene.inspect ---

export const SceneInspectInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  scene: ArtifactRefSchema.describe(
    "Pinned scene artifact reference ({ id, revision }) to inspect and restore.",
  ),
})
export type SceneInspectInput = z.infer<typeof SceneInspectInputSchema>

export const SceneInspectOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  scene: ArtifactRefSchema,
  contentSha256: Sha256HexSchema,
  name: SafePublicStringSchema,
  description: SafePublicStringSchema.nullable(),
  volumeRef: ArtifactRefSchema,
  segmentationRef: ArtifactRefSchema.nullable(),
  meshRefs: z.array(ArtifactRefSchema),
  measurementRefs: z.array(ArtifactRefSchema),
  draftId: SafeIdSchema.nullable(),
  viewport: SceneViewportStateSchema,
  pinnedDigests: ScenePinnedDigestsSchema,
  isHistorical: z.boolean(),
  latestSegmentationRevision: z.number().int().min(1).nullable(),
  latestVolumeRevision: z.number().int().min(1),
  medicalDigestUnchanged: z.boolean(),
  savedAt: z.iso.datetime(),
})
export type SceneInspectOutput = z.infer<typeof SceneInspectOutputSchema>

// --- Public Operation Input/Output Schemas: scene.list ---

export const SceneListInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  volumeId: SafeIdSchema.optional().describe(
    "Optional volume artifact ID filter.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .describe("Maximum number of saved scenes to return (1..200)."),
})
export type SceneListInput = z.infer<typeof SceneListInputSchema>

export const SceneListItemSchema = z.looseObject({
  scene: ArtifactRefSchema,
  contentSha256: Sha256HexSchema,
  name: SafePublicStringSchema,
  description: SafePublicStringSchema.nullable(),
  volumeRef: ArtifactRefSchema,
  segmentationRef: ArtifactRefSchema.nullable(),
  meshRefs: z.array(ArtifactRefSchema),
  measurementRefs: z.array(ArtifactRefSchema),
  draftId: SafeIdSchema.nullable(),
  viewport: SceneViewportStateSchema,
  pinnedDigests: ScenePinnedDigestsSchema,
  isHistorical: z.boolean(),
  latestSegmentationRevision: z.number().int().min(1).nullable(),
  latestVolumeRevision: z.number().int().min(1),
  savedAt: z.iso.datetime(),
})
export type SceneListItem = z.infer<typeof SceneListItemSchema>

export const SceneListOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  items: z.array(SceneListItemSchema),
  totalCount: z.number().int().nonnegative(),
})
export type SceneListOutput = z.infer<typeof SceneListOutputSchema>

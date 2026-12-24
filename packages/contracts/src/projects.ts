import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { JobRecordSchema } from "./operations.js"
import { containsNestedLocalFilesystemPath } from "./paths.js"
import { ProjectImportProvenanceRecordSchema } from "./project-package.js"
import { SceneViewportStateSchema } from "./scene.js"
import { WORKSPACE_SCOPE_SENTINEL } from "./service.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  SCHEMA_VERSION,
} from "./spatial.js"
import {
  ArtifactKindSchema,
  ArtifactRecordSchema,
  ProjectCaseOriginSchema,
  ProjectRecordSchema,
  ProvenanceSchema,
  RevisionRecordSchema,
  SafeIdSchema,
  SafePublicTextSchema,
  WorkspaceInfoSchema,
} from "./store.js"

// --- Project & Workspace Operation Contracts (MS-11 / PROJ-01) ---

export const ProjectCreateInputSchema = z.looseObject({
  name: SafePublicTextSchema.max(256).describe(
    "Human-readable research project name.",
  ),
  projectId: SafeIdSchema.refine((value) => value !== WORKSPACE_SCOPE_SENTINEL, {
    message: `Project identifier "${WORKSPACE_SCOPE_SENTINEL}" is reserved.`,
  })
    .optional()
    .describe(
      "Optional explicit project identifier within the target workspace.",
    ),
})
export type ProjectCreateInput = z.infer<typeof ProjectCreateInputSchema>

export const ProjectCreateOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  project: ProjectRecordSchema,
})
export type ProjectCreateOutput = z.infer<typeof ProjectCreateOutputSchema>

export const ProjectSummarySchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  name: SafePublicTextSchema,
  artifactCount: z.number().int().nonnegative(),
  entrySceneRef: ArtifactRefSchema.nullable(),
  caseOrigin: ProjectCaseOriginSchema.nullable().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>

export const ProjectListInputSchema = z.looseObject({
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .describe("Maximum number of authorized projects to return per page (1..200)."),
  cursor: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe("Opaque pagination cursor returned by a previous page."),
})
export type ProjectListInput = z.infer<typeof ProjectListInputSchema>

export const ProjectListOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  items: z.array(ProjectSummarySchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).nullable(),
})
export type ProjectListOutput = z.infer<typeof ProjectListOutputSchema>

export const ProjectCatalogEntrySchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  artifact: ArtifactRecordSchema,
  pinnedRef: ArtifactRefSchema,
  latestContentSha256: Sha256HexSchema,
  sources: z.array(ArtifactRefSchema),
  assets: z.array(AssetRefSchema),
  provenance: ProvenanceSchema,
})
export type ProjectCatalogEntry = z.infer<typeof ProjectCatalogEntrySchema>

export const ProjectInspectInputSchema = z.looseObject({
  kind: ArtifactKindSchema.optional().describe(
    "Optional artifact kind filter for the project catalog.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .describe("Maximum number of artifact catalog entries to return (1..200)."),
  cursor: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe("Opaque pagination cursor for the artifact catalog."),
})
export type ProjectInspectInput = z.infer<typeof ProjectInspectInputSchema>

export const ProjectInspectOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  project: ProjectRecordSchema,
  entrySceneRef: ArtifactRefSchema.nullable(),
  artifacts: z.array(ProjectCatalogEntrySchema),
  totalArtifactCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).nullable(),
  availableOperationIds: z.array(SafeIdSchema),
  importProvenance: ProjectImportProvenanceRecordSchema.nullable().optional(),
})
export type ProjectInspectOutput = z.infer<typeof ProjectInspectOutputSchema>

export const WorkspaceInspectInputSchema = z.looseObject({
  includeJobs: z
    .boolean()
    .optional()
    .default(true)
    .describe("Whether to include active jobs visible within authorized projects."),
  projectLimit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .describe("Maximum number of authorized project summaries to include (1..200)."),
  projectCursor: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe("Opaque pagination cursor for authorized project summaries."),
})
export type WorkspaceInspectInput = z.infer<typeof WorkspaceInspectInputSchema>

export const WorkspaceInspectOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  protocolVersion: z.number().int().min(1),
  workspaceId: SafeIdSchema,
  workspace: WorkspaceInfoSchema,
  projects: z.array(ProjectSummarySchema),
  totalProjectCount: z.number().int().nonnegative(),
  nextProjectCursor: z.string().min(1).nullable(),
  activeJobs: z.array(JobRecordSchema),
  availableOperationIds: z.array(SafeIdSchema),
  latestEventSequence: z.number().int().nonnegative(),
})
export type WorkspaceInspectOutput = z.infer<typeof WorkspaceInspectOutputSchema>

// --- Standard Read Endpoint Response Schemas (§9.2) ---

export const ArtifactListDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema.optional(),
  kind: ArtifactKindSchema.optional(),
  items: z.array(ArtifactRecordSchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).nullable(),
})
export type ArtifactListData = z.infer<typeof ArtifactListDataSchema>

export const ArtifactListResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema,
  data: ArtifactListDataSchema,
})
export type ArtifactListResponse = z.infer<typeof ArtifactListResponseSchema>

export const ArtifactRevisionDetailDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  artifactRef: ArtifactRefSchema,
  artifact: ArtifactRecordSchema,
  revision: RevisionRecordSchema,
  assets: z.array(AssetRefSchema),
  sources: z.array(ArtifactRefSchema),
  provenance: ProvenanceSchema,
  payload: z.record(z.string(), z.unknown()),
})
export type ArtifactRevisionDetailData = z.infer<
  typeof ArtifactRevisionDetailDataSchema
>

export const ArtifactRevisionDetailResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema,
  data: ArtifactRevisionDetailDataSchema,
})
export type ArtifactRevisionDetailResponse = z.infer<
  typeof ArtifactRevisionDetailResponseSchema
>

// --- Cross-Port Authoritative Workspace Resume Records (B3 / v11) ---

const NO_RESUME_LOCAL_PATH_ERROR =
  "Workspace resume record payload must not leak local filesystem paths."

export const ResumeDraftStatusSchema = z.enum([
  "open",
  "submitted",
  "closed",
  "missing",
])
export type ResumeDraftStatus = z.infer<typeof ResumeDraftStatusSchema>

export const WorkspaceResumeRecordSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    workspaceId: SafeIdSchema,
    actorId: SafeIdSchema,
    projectId: SafeIdSchema,
    volumeRef: ArtifactRefSchema,
    segmentationRef: ArtifactRefSchema.nullable().default(null),
    draftId: SafeIdSchema.nullable().default(null),
    draftHeadRevision: z.number().int().min(1).nullable().default(null),
    draftStatus: ResumeDraftStatusSchema.nullable().optional().default(null),
    activeModuleId: SafeIdSchema.nullable().default(null),
    viewportState: SceneViewportStateSchema.nullable().default(null),
    linkedMeshRefs: z.array(ArtifactRefSchema).max(64).default([]),
    linkedMeasurementRefs: z.array(ArtifactRefSchema).max(64).default([]),
    latestSegmentationRevision: z
      .number()
      .int()
      .min(1)
      .nullable()
      .optional()
      .default(null),
    revisionStale: z.boolean().default(false),
    updatedAt: z.iso.datetime(),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: NO_RESUME_LOCAL_PATH_ERROR,
  })
export type WorkspaceResumeRecord = z.infer<typeof WorkspaceResumeRecordSchema>

export const WorkspaceResumeRecordPutRequestSchema = z
  .looseObject({
    volumeRef: ArtifactRefSchema,
    segmentationRef: ArtifactRefSchema.nullable().optional().default(null),
    draftId: SafeIdSchema.nullable().optional().default(null),
    draftHeadRevision: z.number().int().min(1).nullable().optional().default(null),
    activeModuleId: SafeIdSchema.nullable().optional().default(null),
    viewportState: SceneViewportStateSchema.nullable().optional().default(null),
    linkedMeshRefs: z.array(ArtifactRefSchema).max(64).optional().default([]),
    linkedMeasurementRefs: z
      .array(ArtifactRefSchema)
      .max(64)
      .optional()
      .default([]),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: NO_RESUME_LOCAL_PATH_ERROR,
  })
export type WorkspaceResumeRecordPutRequest = z.infer<
  typeof WorkspaceResumeRecordPutRequestSchema
>
export type WorkspaceResumeRecordPutInput = z.input<
  typeof WorkspaceResumeRecordPutRequestSchema
>

export const WorkspaceResumeRecordListDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  items: z.array(WorkspaceResumeRecordSchema),
  totalCount: z.number().int().nonnegative(),
})
export type WorkspaceResumeRecordListData = z.infer<
  typeof WorkspaceResumeRecordListDataSchema
>

export const WorkspaceResumeRecordListResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema.optional(),
  data: WorkspaceResumeRecordListDataSchema,
})
export type WorkspaceResumeRecordListResponse = z.infer<
  typeof WorkspaceResumeRecordListResponseSchema
>

export const WorkspaceResumeRecordPutResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema.optional(),
  data: WorkspaceResumeRecordSchema,
})
export type WorkspaceResumeRecordPutResponse = z.infer<
  typeof WorkspaceResumeRecordPutResponseSchema
>

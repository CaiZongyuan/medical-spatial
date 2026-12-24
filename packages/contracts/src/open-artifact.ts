import { z } from "zod"

export const OPEN_ARTIFACT_HARNESS_NAME = "medical-spatial" as const

export const OpenArtifactDaemonStateSchema = z.enum([
  "disabled",
  "disconnected",
  "connecting",
  "connected",
  "stopped",
  "error",
  "unavailable",
])
export type OpenArtifactDaemonState = z.infer<
  typeof OpenArtifactDaemonStateSchema
>

export const OpenArtifactConfigSchema = z.object({
  enabled: z.boolean(),
  autoStart: z.boolean(),
  allowRemoteTypes: z.boolean(),
})
export type OpenArtifactConfig = z.infer<typeof OpenArtifactConfigSchema>

export const UpdateOpenArtifactConfigRequestSchema = z.object({
  enabled: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  allowRemoteTypes: z.boolean().optional(),
})
export type UpdateOpenArtifactConfigRequest = z.infer<
  typeof UpdateOpenArtifactConfigRequestSchema
>

export const OpenArtifactTypeInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  version: z.string().nullable().optional(),
  remote: z.boolean().optional(),
  url: z.string().nullable().optional(),
})
export type OpenArtifactTypeInfo = z.infer<typeof OpenArtifactTypeInfoSchema>

export const OpenArtifactSummarySchema = z.object({
  id: z.string().min(1),
  url: z.string().min(1),
  title: z.string(),
  type: z.string().min(1),
  viewUrl: z.string().nullable(),
  publicUrl: z.string().nullable().optional(),
  thumbnail: z.string().nullable(),
  sessionId: z.string().nullable(),
  workspace: z.string().nullable(),
  pinned: z.boolean().optional(),
  updatedAt: z.string(),
})
export type OpenArtifactSummary = z.infer<typeof OpenArtifactSummarySchema>

export const OpenArtifactStatusResponseSchema = z.object({
  harnessName: z.string().min(1),
  config: OpenArtifactConfigSchema,
  daemonState: OpenArtifactDaemonStateSchema,
  daemonUrl: z.string().nullable(),
  daemonVersion: z.string().nullable(),
  daemonError: z.string().nullable(),
  runtimeAvailable: z.boolean(),
  embedOrigins: z.array(z.string().min(1)),
  types: z.array(OpenArtifactTypeInfoSchema),
  artifacts: z.array(OpenArtifactSummarySchema),
})
export type OpenArtifactStatusResponse = z.infer<
  typeof OpenArtifactStatusResponseSchema
>

export const OpenArtifactListResponseSchema = z.object({
  artifacts: z.array(OpenArtifactSummarySchema),
  embedOrigins: z.array(z.string().min(1)),
})
export type OpenArtifactListResponse = z.infer<
  typeof OpenArtifactListResponseSchema
>

export const OpenArtifactOpenResponseSchema = z.object({
  artifact: OpenArtifactSummarySchema,
  viewUrl: z.string().min(1),
  embedOrigins: z.array(z.string().min(1)),
})
export type OpenArtifactOpenResponse = z.infer<
  typeof OpenArtifactOpenResponseSchema
>

export const UpdateOpenArtifactMetadataRequestSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  pinned: z.boolean().optional(),
})
export type UpdateOpenArtifactMetadataRequest = z.infer<
  typeof UpdateOpenArtifactMetadataRequestSchema
>

export const OpenArtifactDeleteResponseSchema = z.object({
  deleted: z.literal(true),
  id: z.string().min(1),
})
export type OpenArtifactDeleteResponse = z.infer<
  typeof OpenArtifactDeleteResponseSchema
>

export const OpenArtifactPendingWakeSchema = z.object({
  wakeId: z.string().min(1),
  sessionId: z.string().min(1),
  artifactId: z.string().nullable().default(null),
  artifactUrl: z.string().nullable().default(null),
  artifactTitle: z.string().nullable().default(null),
  text: z.string().min(1),
  fromKind: z.string().min(1),
  createdAt: z.string(),
})
export type OpenArtifactPendingWake = z.infer<
  typeof OpenArtifactPendingWakeSchema
>

export const VerifiedOpenArtifactReceiptSchema = z.object({
  ok: z.literal(true),
  kind: z.literal("open-artifact"),
  action: z.string().min(1),
  artifactId: z.string().min(1),
  url: z.string().min(1),
  viewUrl: z.string().nullable().default(null),
  artifactType: z.string().min(1),
  title: z.string().min(1),
  root: z.string().nullable().optional(),
})
export type VerifiedOpenArtifactReceipt = z.infer<
  typeof VerifiedOpenArtifactReceiptSchema
>

export const OpenArtifactHostOpenEventSchema = z.object({
  type: z.literal("host-open"),
  sessionId: z.string().nullable(),
  artifactId: z.string().min(1),
  url: z.string().min(1),
  viewUrl: z.string().min(1),
  title: z.string(),
  artifactType: z.string().nullable(),
  embedOrigins: z.array(z.string().min(1)),
  openedAt: z.string(),
})
export type OpenArtifactHostOpenEvent = z.infer<
  typeof OpenArtifactHostOpenEventSchema
>

export const OpenArtifactSseEventSchema = z.discriminatedUnion("type", [
  OpenArtifactHostOpenEventSchema,
  z.object({
    type: z.literal("artifact-changed"),
    change: z.enum(["created", "updated", "removed"]),
    sessionId: z.string().nullable(),
    artifactId: z.string().min(1),
    url: z.string().min(1),
    title: z.string().nullable(),
    artifactType: z.string().nullable(),
    viewUrl: z.string().nullable().optional(),
    updatedAt: z.string(),
  }),
  z.object({
    type: z.literal("state"),
    daemonState: OpenArtifactDaemonStateSchema,
    daemonUrl: z.string().nullable(),
    daemonVersion: z.string().nullable().optional(),
    daemonError: z.string().nullable(),
    embedOrigins: z.array(z.string().min(1)),
  }),
  z.object({
    type: z.literal("wake"),
    wake: OpenArtifactPendingWakeSchema,
  }),
])
export type OpenArtifactSseEvent = z.infer<typeof OpenArtifactSseEventSchema>

export const OpenArtifactToolNameSchema = z.enum([
  "Artifact",
  "ArtifactData",
  "ArtifactComments",
])
export type OpenArtifactToolName = z.infer<typeof OpenArtifactToolNameSchema>

export const OpenArtifactToolCallRequestSchema = z.object({
  toolName: OpenArtifactToolNameSchema,
  args: z.record(z.string(), z.unknown()).default({}),
  sessionId: z.string().trim().min(1).max(160),
  sessionTitle: z.string().trim().max(160).optional(),
})
export type OpenArtifactToolCallRequest = z.infer<
  typeof OpenArtifactToolCallRequestSchema
>

export const OpenArtifactToolCallResponseSchema = z.object({
  ok: z.boolean(),
  text: z.string(),
  receipt: VerifiedOpenArtifactReceiptSchema.nullable(),
  isError: z.boolean().optional(),
})
export type OpenArtifactToolCallResponse = z.infer<
  typeof OpenArtifactToolCallResponseSchema
>

export const OpenArtifactListFilesRequestSchema = z.object({
  path: z.string().trim().min(1).max(1_000),
  sessionId: z.string().trim().min(1).max(160),
})

export const OpenArtifactReadFileRequestSchema = z.object({
  path: z.string().trim().min(1).max(1_000),
  sessionId: z.string().trim().min(1).max(160),
})

export const OpenArtifactWriteFileRequestSchema = z.object({
  path: z.string().trim().min(1).max(1_000),
  content: z.string(),
  sessionId: z.string().trim().min(1).max(160),
})

export const OpenArtifactSessionAttachRequestSchema = z.object({
  sessionId: z.string().trim().min(1).max(160),
  title: z.string().trim().max(160).optional(),
  status: z.enum(["running", "idle"]).optional(),
})

export const OpenArtifactSessionStatusRequestSchema = z.object({
  sessionId: z.string().trim().min(1).max(160),
  status: z.enum(["running", "idle"]),
})

export function parseVerifiedOpenArtifactReceipt(
  rawOutput: string,
): VerifiedOpenArtifactReceipt | null {
  for (const marker of ["<!--MS_OA_RECEIPT:", "<!--CLINMESH_OA_RECEIPT:"]) {
    const markerIdx = rawOutput.indexOf(marker)
    if (markerIdx >= 0) {
      const endIdx = rawOutput.indexOf("-->", markerIdx + marker.length)
      if (endIdx > markerIdx) {
        try {
          const parsed = VerifiedOpenArtifactReceiptSchema.safeParse(
            JSON.parse(rawOutput.slice(markerIdx + marker.length, endIdx)),
          )
          if (parsed.success) return parsed.data
        } catch {
          return null
        }
      }
    }
  }
  try {
    const parsed = VerifiedOpenArtifactReceiptSchema.safeParse(
      JSON.parse(rawOutput),
    )
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

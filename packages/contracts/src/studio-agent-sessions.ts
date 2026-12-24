import { z } from "zod"
import {
  OpenArtifactPendingWakeSchema,
  VerifiedOpenArtifactReceiptSchema,
} from "./open-artifact.js"

export const StudioAgentSessionSummarySchema = z.object({
  sessionId: z.string().trim().min(1).max(160),
  scopeKey: z.string().trim().min(1).max(240),
  workspaceId: z.string().trim().min(1).max(160),
  projectId: z.string().trim().max(160).nullable().default(null),
  studyId: z.string().trim().max(160).nullable().default(null),
  title: z.string().trim().min(1).max(160),
  forkedFromSessionId: z.string().trim().max(160).nullable().default(null),
  turnCount: z.number().int().min(0),
  lastMessagePreview: z.string().max(400).default(""),
  modelId: z.string().max(160).nullable().default(null),
  pendingWakeCount: z.number().int().min(0).default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type StudioAgentSessionSummary = z.infer<
  typeof StudioAgentSessionSummarySchema
>

export const StudioAgentPersistedTurnSchema = z.looseObject({
  id: z.string().min(1),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  timestamp: z.string(),
  thinkingText: z.string().optional(),
  workSteps: z.array(z.record(z.string(), z.unknown())).optional(),
  openArtifacts: z.array(VerifiedOpenArtifactReceiptSchema).optional(),
  providerLabel: z.string().optional(),
  modelLabel: z.string().optional(),
  durationMs: z.number().optional(),
  ttftMs: z.number().optional(),
  tps: z.number().optional(),
})
export type StudioAgentPersistedTurn = z.infer<
  typeof StudioAgentPersistedTurnSchema
>

export const StudioAgentSessionDetailSchema = z.object({
  session: StudioAgentSessionSummarySchema,
  turns: z.array(StudioAgentPersistedTurnSchema),
  compactedSummary: z.string().nullable().default(null),
  modelCalls: z.array(z.record(z.string(), z.unknown())).default([]),
  contextEvents: z.array(z.record(z.string(), z.unknown())).default([]),
  pendingOpenArtifactWakes: z
    .array(OpenArtifactPendingWakeSchema)
    .default([]),
})
export type StudioAgentSessionDetail = z.infer<
  typeof StudioAgentSessionDetailSchema
>

export const StudioAgentSessionUpsertRequestSchema = z.object({
  scopeKey: z.string().trim().min(1).max(240),
  projectId: z.string().trim().max(160).nullable().optional(),
  studyId: z.string().trim().max(160).nullable().optional(),
  title: z.string().trim().min(1).max(160),
  forkedFromSessionId: z.string().trim().max(160).nullable().optional(),
  modelId: z.string().trim().max(160).nullable().optional(),
  turns: z.array(StudioAgentPersistedTurnSchema),
  compactedSummary: z.string().nullable().optional(),
  modelCalls: z.array(z.record(z.string(), z.unknown())).optional(),
  contextEvents: z.array(z.record(z.string(), z.unknown())).optional(),
})
export type StudioAgentSessionUpsertRequest = z.infer<
  typeof StudioAgentSessionUpsertRequestSchema
>

export const StudioAgentSessionRenameRequestSchema = z.object({
  title: z.string().trim().min(1).max(160),
})
export type StudioAgentSessionRenameRequest = z.infer<
  typeof StudioAgentSessionRenameRequestSchema
>

export const StudioAgentSessionForkRequestSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
})
export type StudioAgentSessionForkRequest = z.infer<
  typeof StudioAgentSessionForkRequestSchema
>

export const StudioAgentSessionSearchMatchSchema = z.object({
  session: StudioAgentSessionSummarySchema,
  matchedIn: z.enum(["title", "content"]),
  snippet: z.string(),
})
export type StudioAgentSessionSearchMatch = z.infer<
  typeof StudioAgentSessionSearchMatchSchema
>

export const StudioAgentSessionListResponseSchema = z.object({
  sessions: z.array(StudioAgentSessionSummarySchema),
  matches: z.array(StudioAgentSessionSearchMatchSchema).optional(),
})
export type StudioAgentSessionListResponse = z.infer<
  typeof StudioAgentSessionListResponseSchema
>

export const StudioAgentSessionDeleteResponseSchema = z.object({
  deleted: z.literal(true),
  sessionId: z.string().min(1),
})
export type StudioAgentSessionDeleteResponse = z.infer<
  typeof StudioAgentSessionDeleteResponseSchema
>

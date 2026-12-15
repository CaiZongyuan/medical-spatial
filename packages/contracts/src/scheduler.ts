import { z } from "zod"
import { containsLocalFilesystemPath } from "./paths.js"
import { SCHEMA_VERSION } from "./spatial.js"
import { SafeIdSchema } from "./store.js"

export const WorkerPoolNameSchema = z.enum([
  "interactive",
  "background",
  "default",
])
export type WorkerPoolName = z.infer<typeof WorkerPoolNameSchema>

export const WorkerThreadBudgetSchema = z.object({
  maxNativeThreads: z.number().int().min(1).nullable(),
  env: z.record(z.string(), z.string()),
})
export type WorkerThreadBudget = z.infer<typeof WorkerThreadBudgetSchema>

export const WorkerResourceLimitsSchema = z.object({
  maxMemoryBytes: z.number().int().positive().optional(),
  reservedInteractiveBytes: z.number().int().nonnegative().optional(),
  chunkBatchSize: z.number().int().min(1).max(256).optional(),
  cancelSignalPath: z.string().min(1).optional(),
})
export type WorkerResourceLimits = z.infer<typeof WorkerResourceLimitsSchema>

export const SchedulerResourceBudgetSchema = z.object({
  maxWorkerBytes: z.number().int().positive(),
  reservedInteractiveBytes: z.number().int().nonnegative(),
  availableHeavyBytes: z.number().int().nonnegative(),
})
export type SchedulerResourceBudget = z.infer<
  typeof SchedulerResourceBudgetSchema
>

export const WorkerSchedulerTelemetrySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION).optional(),
  interactiveWorkerPid: z.number().int().positive().nullable(),
  backgroundWorkerPid: z.number().int().positive().nullable(),
  activeHeavyJobId: SafeIdSchema.nullable(),
  queuedHeavyCount: z.number().int().nonnegative(),
  interactiveInFlightCount: z.number().int().nonnegative(),
  interactiveBacklogActive: z.boolean(),
  coalescedPreviewCount: z.number().int().nonnegative(),
  prefetchPaused: z.boolean(),
  maxNativeThreads: z.number().int().min(1),
  reservedInteractiveCores: z.number().int().nonnegative(),
  totalLogicalCores: z.number().int().min(1),
  maxBackgroundConcurrency: z.literal(1),
  interactivePoolLazyModulesLoaded: z.array(
    z
      .string()
      .min(1)
      .refine((v) => !containsLocalFilesystemPath(v), {
        message: "Module name must not contain local filesystem paths.",
      }),
  ),
  resourceBudget: SchedulerResourceBudgetSchema,
})

export type WorkerSchedulerTelemetry = z.infer<
  typeof WorkerSchedulerTelemetrySchema
>

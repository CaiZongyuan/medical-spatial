import { describe, expect, it } from "vitest"
import { z } from "zod"
import operationsVectors from "../vectors/operations-v1.json"
import {
  ApiErrorResponseSchema,
  AsyncOperationResponseSchema,
  ErrorCodeSchema,
  ExportVolumeNiftiInputSchema,
  JobProgressSchema,
  JobRecordSchema,
  JobStatusSchema,
  OperationDescriptorSchema,
  OperationEffectSchema,
  OperationExecuteRequestSchema,
  OperationModeSchema,
  ProbeAsyncComputeInputSchema,
  ProbeAsyncComputeOutputSchema,
  ProbeSyncReadInputSchema,
  ProbeSyncReadOutputSchema,
  SCHEMA_VERSION,
  SseEventEnvelopeSchema,
  SseResyncSnapshotSchema,
  SyncOperationResponseSchema,
  WorkerProbeComputeResponseSchema,
  WorkerProgressMessageSchema,
  exportContractJsonSchemas,
} from "../src/index.js"

describe("@medical-spatial/contracts operations & jobs (MS-10)", () => {
  it("exports all MS-10 schemas from exportContractJsonSchemas with Standard Schema v1", () => {
    expect(OperationDescriptorSchema["~standard"].version).toBe(1)
    expect(JobRecordSchema["~standard"].version).toBe(1)
    expect(SseEventEnvelopeSchema["~standard"].version).toBe(1)
    expect(SseResyncSnapshotSchema["~standard"].version).toBe(1)

    const bundle = exportContractJsonSchemas()
    expect(bundle.schemaVersion).toBe(SCHEMA_VERSION)
    for (const key of [
      "OperationMode",
      "OperationEffect",
      "OperationDescriptor",
      "OperationExecuteRequest",
      "SyncOperationResponse",
      "AsyncOperationResponse",
      "JobProgress",
      "JobRecord",
      "SseEventEnvelope",
      "SseResyncSnapshot",
      "ProbeSyncReadInput",
      "ProbeSyncReadOutput",
      "ProbeAsyncComputeInput",
      "ProbeAsyncComputeOutput",
      "WorkerProgressMessage",
      "WorkerProbeComputeData",
      "WorkerProbeComputeResponse",
    ] as const) {
      expect(bundle.schemas[key]).toBeDefined()
    }
  })

  it("validates shared operations-v1.json vectors and rejects path leaks & breaking schema versions", () => {
    expect(operationsVectors.schemaVersion).toBe(1)

    // Modes & effects
    expect(OperationModeSchema.parse(operationsVectors.probeSyncRead.mode)).toBe("sync")
    expect(OperationModeSchema.parse(operationsVectors.probeAsyncCompute.mode)).toBe("job")
    expect(OperationEffectSchema.parse(operationsVectors.probeSyncRead.effect)).toBe("read")
    expect(OperationEffectSchema.parse(operationsVectors.probeAsyncCompute.effect)).toBe("derive")

    // Sync probe request & response
    const syncReq = OperationExecuteRequestSchema.parse(
      operationsVectors.probeSyncRead.request,
    )
    const syncInput = ProbeSyncReadInputSchema.parse(syncReq.input)
    expect(syncInput.echo).toBe("hello-medical-spatial")
    expect(syncInput.includeProjects).toBe(true)

    const syncResp = SyncOperationResponseSchema.parse(
      operationsVectors.probeSyncRead.expectedResponseShape,
    )
    const syncData = ProbeSyncReadOutputSchema.parse(syncResp.data)
    expect(syncData.workspaceId).toBe("ws-vector-01")

    // Async probe request & worker output
    const asyncReq = OperationExecuteRequestSchema.parse(
      operationsVectors.probeAsyncCompute.request,
    )
    const asyncInput = ProbeAsyncComputeInputSchema.parse(asyncReq.input)
    expect(asyncInput.byteCount).toBe(256)
    expect(asyncInput.delayMs).toBe(0)
    expect(asyncInput.simulateFailure).toBe(false)

    const asyncResp = AsyncOperationResponseSchema.parse({
      ok: true,
      operationId: "probe.asyncCompute",
      operationVersion: "1.0.0",
      jobId: "job-001",
      status: "queued",
      replayed: false,
    })
    expect(asyncResp.status).toBe("queued")

    const workerRes = WorkerProbeComputeResponseSchema.parse({
      schemaVersion: 1,
      id: "req-1",
      ok: true,
      operation: "probe.compute",
      data: operationsVectors.probeAsyncCompute.expectedWorkerOutput,
    })
    expect(workerRes.data.stagedFileName).toBe("probe-ee3ee0499112.bin")

    // Worker progress messages
    for (const pct of operationsVectors.probeAsyncCompute.expectedProgressSequence) {
      const msg = WorkerProgressMessageSchema.parse({
        schemaVersion: 1,
        id: "req-1",
        type: "progress",
        progress: pct,
        phase: pct === 100 ? "staged" : "computing",
      })
      expect(msg.progress).toBe(pct)
    }

    // Operation descriptor derived from Zod schemas
    const descriptor = OperationDescriptorSchema.parse({
      schemaVersion: 1,
      id: operationsVectors.probeSyncRead.operationId,
      version: operationsVectors.probeSyncRead.operationVersion,
      description: "Read workspace probe metadata synchronously.",
      mode: operationsVectors.probeSyncRead.mode,
      effect: operationsVectors.probeSyncRead.effect,
      permissions: operationsVectors.probeSyncRead.permissions,
      idempotencyRequired: operationsVectors.probeSyncRead.idempotencyRequired,
      inputJsonSchema: z.toJSONSchema(ProbeSyncReadInputSchema),
      outputJsonSchema: z.toJSONSchema(ProbeSyncReadOutputSchema),
      futureAdditiveField: "v1.1-ok",
    }) as Record<string, unknown>
    expect(descriptor.futureAdditiveField).toBe("v1.1-ok")

    // Job record & progress
    const progress = JobProgressSchema.parse({
      percent: 50,
      phase: "computing",
      message: "Synthesizing deterministic binary payload.",
      updatedAt: "2026-12-15T16:00:02.000Z",
    })
    expect(progress.percent).toBe(50)

    const outputSample = ProbeAsyncComputeOutputSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-vector-01",
      projectId: "proj-vector-01",
      artifactRef: { id: "probe-artifact-01", revision: 1 },
      asset: {
        assetId: `asset-${operationsVectors.probeAsyncCompute.expectedWorkerOutput.sha256.slice(0, 24)}`,
        sha256: operationsVectors.probeAsyncCompute.expectedWorkerOutput.sha256,
        mediaType: "application/octet-stream",
        byteLength: 256,
      },
      ...operationsVectors.probeAsyncCompute.expectedWorkerOutput,
    })

    const job = JobRecordSchema.parse({
      schemaVersion: 1,
      jobId: "job-001",
      workspaceId: "ws-vector-01",
      projectId: "proj-vector-01",
      actorId: "researcher-1",
      operationId: "probe.asyncCompute",
      operationName: "probe.asyncCompute",
      operationVersion: "1.0.0",
      idempotencyKey: "vec-async-01",
      inputHash: "a".repeat(64),
      status: JobStatusSchema.parse("succeeded"),
      progress,
      result: outputSample,
      receipt: null,
      error: null,
      createdAt: "2026-12-15T16:00:00.000Z",
      updatedAt: "2026-12-15T16:00:03.000Z",
      completedAt: "2026-12-15T16:00:03.000Z",
    })
    expect(job.status).toBe("succeeded")

    // SSE event & resync snapshot vectors
    const sseEvt = SseEventEnvelopeSchema.parse(
      operationsVectors.sseVectors.eventEnvelope,
    )
    expect(sseEvt.sequence).toBe(1)
    const resync = SseResyncSnapshotSchema.parse(
      operationsVectors.sseVectors.resyncSnapshot,
    )
    expect(resync.reason).toBe("sequence_gap")

    // Error code vectors
    for (const vec of operationsVectors.errorCodeVectors) {
      expect(ErrorCodeSchema.parse(vec.code)).toBe(vec.code)
      const errResp = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "probe.asyncCompute",
        error: {
          code: vec.code,
          message: `Vector error for ${vec.code}`,
          retryable: vec.retryable,
        },
      })
      expect(errResp.error.code).toBe(vec.code)
    }

    // Reject path leaks and breaking schema versions
    expect(
      ProbeSyncReadInputSchema.safeParse({ echo: "C:\\Users\\alice\\secret.dcm" }).success,
    ).toBe(false)
    expect(
      ProbeAsyncComputeInputSchema.safeParse({ seed: "ok", delayMs: 2500 }).success,
    ).toBe(false)
    expect(
      JobRecordSchema.safeParse({ ...job, schemaVersion: 2 }).success,
    ).toBe(false)
  })

  it("ExportVolumeNiftiInputSchema rejects conflicting compression and gzip flags", () => {
    const base = { volume: { id: "vol_mri", revision: 1 } }
    expect(ExportVolumeNiftiInputSchema.safeParse(base).success).toBe(true)
    expect(
      ExportVolumeNiftiInputSchema.safeParse({ ...base, compression: "gzip", gzip: true })
        .success,
    ).toBe(true)
    expect(
      ExportVolumeNiftiInputSchema.safeParse({ ...base, compression: "none", gzip: false })
        .success,
    ).toBe(true)
    expect(
      ExportVolumeNiftiInputSchema.safeParse({ ...base, compression: "none", gzip: true })
        .success,
    ).toBe(false)
    expect(
      ExportVolumeNiftiInputSchema.safeParse({ ...base, compression: "gzip", gzip: false })
        .success,
    ).toBe(false)
  })
})

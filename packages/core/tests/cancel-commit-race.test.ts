import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  WorkspaceStore,
  evaluateHeavyMemoryBudget,
  resolveCoreResourceBudget,
  stagingDirPath,
} from "../src/index.js"

const tempDirs: string[] = []

function makeWorkspace(): {
  dir: string
  store: WorkspaceStore
  seededAssetId: string
} {
  const dir = mkdtempSync(join(tmpdir(), "ms29-core-race-"))
  tempDirs.push(dir)
  const store = WorkspaceStore.open({
    workspaceDir: dir,
    workspaceId: "ws-ms29-race",
  })
  store.createProject({
    projectId: "proj-race",
    name: "MS-29 Race Project",
  })
  const seeded = store.putArtifact({
    projectId: "proj-race",
    kind: "segmentation",
    name: "Seeded Mask Source",
    actorId: "researcher-1",
    idempotencyKey: "seed-source-asset",
    operationName: "segmentation.import",
    mediaType: "application/octet-stream",
    assetRole: "mask-checkpoint",
    payload: { schemaVersion: 1, kind: "segmentation" },
    bytes: new TextEncoder().encode("SEEDED-CHECKPOINT-BYTES"),
  })
  return { dir, store, seededAssetId: seeded.revision.assets[0].assetId }
}

function writeStagedBytes(
  rootDir: string,
  stagingOpId: string,
  fileName: string,
  bytes: Uint8Array,
): { path: string; sha256: string; byteLength: number } {
  const dir = stagingDirPath(rootDir, stagingOpId)
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, fileName)
  writeFileSync(filePath, bytes)
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  return { path: filePath, sha256, byteLength: bytes.byteLength }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-29 Core Atomic Cancel-vs-Commit Race, Durable Crash Recovery & Resource Budgets", () => {
  it("Order A: cancel accepted BEFORE BEGIN IMMEDIATE blocks publication, cleans staging/pins/CAS files, and allows same-key retry producing strictly 1 artifact", () => {
    const { dir, store, seededAssetId } = makeWorkspace()
    try {
      const idemKey = "ms29-race-order-a-key"
      const inputHash = createHash("sha256").update("order-a-input").digest("hex")
      const enq = store.enqueueOperationJob({
        projectId: "proj-race",
        actorId: "researcher-1",
        operationId: "spatial.reconstruct",
        operationVersion: "1.0.0",
        idempotencyKey: idemKey,
        inputHash,
        input: { segmentId: "liver", meshRole: "formal" },
      })
      const jobId = enq.job.jobId
      store.transitionJobState(jobId, ["queued"], "running", {
        actorId: "researcher-1",
      })
      store.pinJobAssets(jobId, [seededAssetId])
      expect(store.getJobPinnedAssetIds(jobId)).toEqual([seededAssetId])

      const staged = writeStagedBytes(
        dir,
        enq.stagingOpId,
        "surface.msbg",
        new TextEncoder().encode("MSBG-ORDER-A-STAGED-MESH-PAYLOAD"),
      )

      store.transitionJobState(jobId, ["running"], "validating", {
        actorId: "researcher-1",
      })

      // Inject cancel right after staging/rename and BEFORE BEGIN IMMEDIATE commit transaction!
      let cancelResultStatus = ""
      const commitOutcome = store.completeJobWithStagedArtifacts({
        jobId,
        actorId: "researcher-1",
        stagingOpId: enq.stagingOpId,
        files: [
          {
            key: "surface-binary",
            sourcePath: staged.path,
            expectedSha256: staged.sha256,
            expectedByteLength: staged.byteLength,
            mediaType: "application/octet-stream",
            role: "surface-binary",
            moveSource: true,
          },
        ],
        artifacts: [
          {
            key: "mesh",
            kind: "mesh",
            name: "Order A Surface",
            assetKeys: ["surface-binary"],
            buildPayload: () => ({ schemaVersion: 1, kind: "mesh", race: "order-a" }),
          },
        ],
        primaryArtifactKey: "mesh",
        faults: {
          onBeforeCommitTransaction: () => {
            const c = store.requestJobCancellation(jobId, "researcher-1")
            cancelResultStatus = c.job.status
          },
        },
        buildResult: ({ refsByKey }) => ({ mesh: refsByKey.mesh }),
      })

      // Cancel won atomically: publication strictly blocked!
      expect(cancelResultStatus).toBe("cancelling")
      expect(commitOutcome.committed).toBe(false)
      expect(commitOutcome.job.status).toBe("cancelled")
      expect(commitOutcome.job.receipt).toBeNull()
      expect(commitOutcome.job.error?.code).toBe("CANCELLED")

      // Zero mesh artifacts published, zero pins left, zero stale staging, zero orphan CAS files!
      expect(store.listArtifacts({ projectId: "proj-race", kind: "mesh" })).toHaveLength(0)
      expect(store.getJobPinnedAssetIds(jobId)).toEqual([])
      expect(existsSync(stagingDirPath(dir, enq.stagingOpId))).toBe(false)

      const verifyAfterCancel = store.verifyWorkspace()
      expect(verifyAfterCancel.ok).toBe(true)
      expect(verifyAfterCancel.staleStagingCount).toBe(0)
      expect(verifyAfterCancel.orphanAssetCount).toBe(0)

      // Same-key retry executes cleanly in-place and publishes strictly 1 unique mesh artifact!
      const retry = store.enqueueOperationJob({
        projectId: "proj-race",
        actorId: "researcher-1",
        operationId: "spatial.reconstruct",
        operationVersion: "1.0.0",
        idempotencyKey: idemKey,
        inputHash,
        input: { segmentId: "liver", meshRole: "formal" },
      })
      expect(retry.replayed).toBe(false)
      expect(retry.job.jobId).toBe(jobId)
      expect(retry.job.status).toBe("queued")

      store.transitionJobState(jobId, ["queued"], "running", {
        actorId: "researcher-1",
      })
      store.transitionJobState(jobId, ["running"], "validating", {
        actorId: "researcher-1",
      })
      const retryStaged = writeStagedBytes(
        dir,
        retry.stagingOpId,
        "surface.msbg",
        new TextEncoder().encode("MSBG-ORDER-A-RETRY-PAYLOAD"),
      )
      const retryCommit = store.completeJobWithStagedArtifacts({
        jobId,
        actorId: "researcher-1",
        stagingOpId: retry.stagingOpId,
        files: [
          {
            key: "surface-binary",
            sourcePath: retryStaged.path,
            expectedSha256: retryStaged.sha256,
            expectedByteLength: retryStaged.byteLength,
            mediaType: "application/octet-stream",
            role: "surface-binary",
            moveSource: true,
          },
        ],
        artifacts: [
          {
            key: "mesh",
            kind: "mesh",
            name: "Order A Surface (Retried)",
            assetKeys: ["surface-binary"],
            buildPayload: () => ({ schemaVersion: 1, kind: "mesh", race: "order-a-retry" }),
          },
        ],
        primaryArtifactKey: "mesh",
        buildResult: ({ refsByKey }) => ({ mesh: refsByKey.mesh }),
      })

      expect(retryCommit.committed).toBe(true)
      expect(retryCommit.job.status).toBe("succeeded")
      expect(retryCommit.job.receipt?.status).toBe("succeeded")
      expect(store.listArtifacts({ projectId: "proj-race", kind: "mesh" })).toHaveLength(1)
      expect(store.verifyWorkspace().ok).toBe(true)
    } finally {
      store.close()
    }
  })

  it("Order B: commit completes BEFORE cancel -> racing cancel returns original succeeded receipt & intact artifact", () => {
    const { dir, store, seededAssetId } = makeWorkspace()
    try {
      const idemKey = "ms29-race-order-b-key"
      const inputHash = createHash("sha256").update("order-b-input").digest("hex")
      const enq = store.enqueueOperationJob({
        projectId: "proj-race",
        actorId: "researcher-1",
        operationId: "spatial.reconstruct",
        operationVersion: "1.0.0",
        idempotencyKey: idemKey,
        inputHash,
        input: { segmentId: "liver", meshRole: "formal" },
      })
      const jobId = enq.job.jobId
      store.transitionJobState(jobId, ["queued"], "running", {
        actorId: "researcher-1",
      })
      store.pinJobAssets(jobId, [seededAssetId])
      store.transitionJobState(jobId, ["running"], "validating", {
        actorId: "researcher-1",
      })

      const staged = writeStagedBytes(
        dir,
        enq.stagingOpId,
        "surface.msbg",
        new TextEncoder().encode("MSBG-ORDER-B-COMMITTED-PAYLOAD"),
      )

      const commitOutcome = store.completeJobWithStagedArtifacts({
        jobId,
        actorId: "researcher-1",
        stagingOpId: enq.stagingOpId,
        files: [
          {
            key: "surface-binary",
            sourcePath: staged.path,
            expectedSha256: staged.sha256,
            expectedByteLength: staged.byteLength,
            mediaType: "application/octet-stream",
            role: "surface-binary",
            moveSource: true,
          },
        ],
        artifacts: [
          {
            key: "mesh",
            kind: "mesh",
            name: "Order B Surface",
            assetKeys: ["surface-binary"],
            buildPayload: () => ({ schemaVersion: 1, kind: "mesh", race: "order-b" }),
          },
        ],
        primaryArtifactKey: "mesh",
        buildResult: ({ refsByKey }) => ({ mesh: refsByKey.mesh }),
      })

      expect(commitOutcome.committed).toBe(true)
      expect(commitOutcome.job.status).toBe("succeeded")
      expect(store.getJobPinnedAssetIds(jobId)).toEqual([])
      const originalReceipt = commitOutcome.job.receipt!
      expect(originalReceipt).not.toBeNull()

      // Racing cancel arrives right after commit -> MUST return original succeeded job & receipt!
      const lateCancel = store.requestJobCancellation(jobId, "researcher-1")
      expect(lateCancel.previousStatus).toBe("succeeded")
      expect(lateCancel.job.status).toBe("succeeded")
      expect(lateCancel.job.receipt).toEqual(originalReceipt)
      expect(lateCancel.job.error).toBeNull()

      // Published artifact remains 100% intact
      const meshes = store.listArtifacts({ projectId: "proj-race", kind: "mesh" })
      expect(meshes).toHaveLength(1)
      expect(store.verifyWorkspace().ok).toBe(true)
    } finally {
      store.close()
    }
  })

  it("verifies durable steps after simulated crash: succeeded stays intact, interrupted running -> retryable failed, cancelling -> cancelled, zero stale staging/pins", () => {
    const { dir, store, seededAssetId } = makeWorkspace()

    let step1JobId = ""
    let step2JobId = ""
    let step2StagingOpId = ""
    let step3JobId = ""
    let step3StagingOpId = ""

    try {
      // Step 1: already committed & succeeded
      const step1 = store.enqueueOperationJob({
        projectId: "proj-race",
        actorId: "researcher-1",
        operationId: "spatial.reconstruct",
        operationVersion: "1.0.0",
        idempotencyKey: "crash-step-1",
        inputHash: createHash("sha256").update("crash-step-1").digest("hex"),
        input: { step: 1 },
      })
      step1JobId = step1.job.jobId
      store.transitionJobState(step1.job.jobId, ["queued"], "running", {
        actorId: "researcher-1",
      })
      store.transitionJobState(step1.job.jobId, ["running"], "validating", {
        actorId: "researcher-1",
      })
      const s1File = writeStagedBytes(
        dir,
        step1.stagingOpId,
        "step1.bin",
        new TextEncoder().encode("STEP-1-COMMITTED-BYTES"),
      )
      const s1Commit = store.completeJobWithStagedArtifact({
        jobId: step1.job.jobId,
        actorId: "researcher-1",
        stagingOpId: step1.stagingOpId,
        stagedFileName: "step1.bin",
        expectedSha256: s1File.sha256,
        expectedByteLength: s1File.byteLength,
        kind: "mesh",
        name: "Step 1 Mesh",
        mediaType: "application/octet-stream",
        payload: { step: 1 },
        buildResult: ({ artifactRef }) => ({ mesh: artifactRef }),
      })
      expect(s1Commit.committed).toBe(true)

      // Step 2: left mid-flight in 'running' with staging & asset pins
      const step2 = store.enqueueOperationJob({
        projectId: "proj-race",
        actorId: "researcher-1",
        operationId: "spatial.reconstruct",
        operationVersion: "1.0.0",
        idempotencyKey: "crash-step-2",
        inputHash: createHash("sha256").update("crash-step-2").digest("hex"),
        input: { step: 2 },
      })
      step2JobId = step2.job.jobId
      step2StagingOpId = step2.stagingOpId
      store.transitionJobState(step2.job.jobId, ["queued"], "running", {
        actorId: "researcher-1",
      })
      store.pinJobAssets(step2.job.jobId, [seededAssetId])
      writeStagedBytes(
        dir,
        step2.stagingOpId,
        "partial.tmp",
        new TextEncoder().encode("INCOMPLETE-CRASH-BYTES"),
      )

      // Step 3: left mid-flight in 'cancelling' with staging & asset pins
      const step3 = store.enqueueOperationJob({
        projectId: "proj-race",
        actorId: "researcher-1",
        operationId: "spatial.reconstruct",
        operationVersion: "1.0.0",
        idempotencyKey: "crash-step-3",
        inputHash: createHash("sha256").update("crash-step-3").digest("hex"),
        input: { step: 3 },
      })
      step3JobId = step3.job.jobId
      step3StagingOpId = step3.stagingOpId
      store.transitionJobState(step3.job.jobId, ["queued"], "running", {
        actorId: "researcher-1",
      })
      store.pinJobAssets(step3.job.jobId, [seededAssetId])
      store.requestJobCancellation(step3.job.jobId, "researcher-1")
      writeStagedBytes(
        dir,
        step3.stagingOpId,
        "cancelling.tmp",
        new TextEncoder().encode("CANCELLING-CRASH-BYTES"),
      )
    } finally {
      // Simulate process crash & restart by closing and reopening WorkspaceStore
      store.close()
    }

    const reopened = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms29-race",
    })
    try {
      const recovery = reopened.verifyStartupRecovery({
        staleLockReclaimed: true,
        previousOwnerPid: 999999,
        previousServiceId: "svc-crashed-demo",
      })
      expect(recovery.status).toBe("ok")
      expect(recovery.staleLockReclaimed).toBe(true)
      expect(recovery.staleStagingCount).toBe(0)
      expect(recovery.verifiedReceiptCount).toBeGreaterThanOrEqual(1)

      // Durable step verification:
      const j1 = reopened.getJob(step1JobId)!
      expect(j1.status).toBe("succeeded")
      expect(j1.receipt?.status).toBe("succeeded")

      const j2 = reopened.getJob(step2JobId)!
      expect(j2.status).toBe("failed")
      expect(j2.error?.retryable).toBe(true)
      expect(j2.error?.details?.reason).toBe("SERVICE_INTERRUPTED")
      expect(reopened.getJobPinnedAssetIds(step2JobId)).toEqual([])
      expect(existsSync(stagingDirPath(dir, step2StagingOpId))).toBe(false)

      const j3 = reopened.getJob(step3JobId)!
      expect(j3.status).toBe("cancelled")
      expect(j3.error?.code).toBe("CANCELLED")
      expect(reopened.getJobPinnedAssetIds(step3JobId)).toEqual([])
      expect(existsSync(stagingDirPath(dir, step3StagingOpId))).toBe(false)

      // Same-key retry of interrupted Step 2 reuses jobId cleanly!
      const retry2 = reopened.enqueueOperationJob({
        projectId: "proj-race",
        actorId: "researcher-1",
        operationId: "spatial.reconstruct",
        operationVersion: "1.0.0",
        idempotencyKey: "crash-step-2",
        inputHash: createHash("sha256").update("crash-step-2").digest("hex"),
        input: { step: 2 },
      })
      expect(retry2.replayed).toBe(false)
      expect(retry2.job.jobId).toBe(step2JobId)
      expect(retry2.job.status).toBe("queued")
    } finally {
      reopened.close()
    }
  })

  it("evaluates pre-allocation memory budget: shrinks batch when possible, or throws LIMIT_EXCEEDED with actionable suggestions", () => {
    const budget = resolveCoreResourceBudget({
      maxWorkerBytes: 1024 * 1024, // 1 MiB
      reservedInteractiveBytes: 256 * 1024, // 256 KiB -> 768 KiB available heavy
    })
    expect(budget.availableHeavyBytes).toBe(768 * 1024)

    // 1. Batch shrinking: 4 items * 256 KiB = 1 MiB > 768 KiB -> shrinks batch to 3 (768 KiB)
    const shrunk = evaluateHeavyMemoryBudget({
      estimatedBytes: 1024 * 1024,
      budget,
      requestedBatchSize: 4,
      perItemBytes: 256 * 1024,
      contextLabel: "spatial.volume (4 segments)",
      suggestions: ["Narrow segmentIds."],
    })
    expect(shrunk.batchShrunk).toBe(true)
    expect(shrunk.effectiveBatchSize).toBe(3)

    // 2. Single item exceeds available heavy budget -> throws LIMIT_EXCEEDED before allocation!
    let caught: unknown = null
    try {
      evaluateHeavyMemoryBudget({
        estimatedBytes: 2 * 1024 * 1024,
        budget,
        requestedBatchSize: 1,
        perItemBytes: 2 * 1024 * 1024,
        contextLabel: "spatial.reconstruct (liver)",
        suggestions: [
          'Use meshRole="preview" or increase decimationTargetReduction.',
          "Narrow segmentIds.",
        ],
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CoreStoreError)
    const storeErr = caught as CoreStoreError
    expect(storeErr.code).toBe("LIMIT_EXCEEDED")
    expect(storeErr.retryable).toBe(false)
    expect(storeErr.details?.estimatedBytes).toBe(2 * 1024 * 1024)
    expect(storeErr.details?.budgetBytes).toBe(1024 * 1024)
    expect(storeErr.details?.reservedInteractiveBytes).toBe(256 * 1024)
    expect(storeErr.details?.availableHeavyBytes).toBe(768 * 1024)
    expect(storeErr.suggestions?.length).toBeGreaterThanOrEqual(2)
  })
})

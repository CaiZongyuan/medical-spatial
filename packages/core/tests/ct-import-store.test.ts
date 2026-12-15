import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  WorkspaceStore,
  createUploadSession,
  hashFileStreamingSync,
  readUploadSessionRecord,
  resolveAuthorizedImportDirectory,
  stageUploadFileFromStream,
  uploadSessionFilesDir,
  validateUploadSessionForImport,
} from "../src/index.js"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function bytesToStream(
  bytes: Uint8Array,
  chunkSize = 17,
): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close()
        return
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength)
      controller.enqueue(bytes.subarray(offset, end))
      offset = end
    },
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-12 Core upload staging, allowedImportRoots, Range reads, and atomic multi-artifact commit", () => {
  it("streams files to disk with server-measured SHA-256, enforces TTL/quotas/path-traversal, and integrates with GC & verifyWorkspace", async () => {
    const wsDir = makeTempDir("ms12-core-uploads-")
    let fakeNowMs = Date.parse("2026-12-15T12:00:00.000Z")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms12-core",
      now: () => new Date(fakeNowMs).toISOString(),
    })
    store.createProject({ projectId: "proj-ct", name: "CT Import Test" })

    const session = createUploadSession(store, {
      projectId: "proj-ct",
      actorId: "actor-1",
      ttlSeconds: 60,
      limits: { maxBytes: 128, maxFileBytes: 64, maxFiles: 3 },
      nowMs: () => fakeNowMs,
    })
    expect(session.uploadSessionId).toMatch(/^upl-/)
    expect(session.expiresAt).toBe("2026-12-15T12:01:00.000Z")

    // Reject path traversal filename
    await expect(
      stageUploadFileFromStream(store, {
        uploadSessionId: session.uploadSessionId,
        fileName: "../escape.dcm",
        stream: bytesToStream(new Uint8Array([1, 2, 3, 4])),
        nowMs: () => fakeNowMs,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // Reject empty file
    await expect(
      stageUploadFileFromStream(store, {
        uploadSessionId: session.uploadSessionId,
        fileName: "empty.dcm",
        stream: bytesToStream(new Uint8Array(0)),
        nowMs: () => fakeNowMs,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // Reject truncated stream (Content-Length mismatch)
    await expect(
      stageUploadFileFromStream(store, {
        uploadSessionId: session.uploadSessionId,
        fileName: "truncated.dcm",
        stream: bytesToStream(new Uint8Array([1, 2, 3, 4])),
        expectedContentLength: 20,
        nowMs: () => fakeNowMs,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "INCOMPLETE_UPLOAD" },
    })

    // Reject oversized file
    await expect(
      stageUploadFileFromStream(store, {
        uploadSessionId: session.uploadSessionId,
        fileName: "huge.dcm",
        stream: bytesToStream(new Uint8Array(65)),
        nowMs: () => fakeNowMs,
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })

    // Stage two valid files
    const payloadA = new Uint8Array([10, 20, 30, 40, 50, 60])
    const payloadB = new Uint8Array([11, 21, 31, 41, 51, 61, 71, 81])
    const stagedA = await stageUploadFileFromStream(store, {
      uploadSessionId: session.uploadSessionId,
      fileName: "slice_a.dcm",
      stream: bytesToStream(payloadA, 2),
      expectedContentLength: payloadA.byteLength,
      nowMs: () => fakeNowMs,
    })
    const stagedB = await stageUploadFileFromStream(store, {
      uploadSessionId: session.uploadSessionId,
      fileName: "slice_b.dcm",
      stream: bytesToStream(payloadB, 3),
      expectedContentLength: payloadB.byteLength,
      nowMs: () => fakeNowMs,
    })

    expect(stagedA.file.sha256).toBe(
      createHash("sha256").update(payloadA).digest("hex"),
    )
    expect(stagedB.file.sha256).toBe(
      createHash("sha256").update(payloadB).digest("hex"),
    )
    expect(stagedB.fileCount).toBe(2)
    expect(stagedB.totalBytes).toBe(14)

    // Unexpired upload session is NOT flagged as stale staging by verifyWorkspace and is protected by gc()
    const verifyActive = store.verifyWorkspace()
    expect(verifyActive.ok).toBe(true)
    expect(verifyActive.staleStagingCount).toBe(0)
    const gcActive = store.gc()
    expect(gcActive.stagingProtectedCount).toBeGreaterThanOrEqual(1)
    expect(readUploadSessionRecord(store.paths.rootDir, session.uploadSessionId)).not.toBeNull()

    // Cross-actor / cross-project validation rejected
    expect(() =>
      validateUploadSessionForImport(store, {
        uploadSessionId: session.uploadSessionId,
        projectId: "proj-ct",
        actorId: "other-actor",
        nowMs: () => fakeNowMs,
      }),
    ).toThrowError(CoreStoreError)

    // Advance clock past TTL -> expired rejected with UPLOAD_EXPIRED and collected by GC
    fakeNowMs += 61_000
    await expect(
      stageUploadFileFromStream(store, {
        uploadSessionId: session.uploadSessionId,
        fileName: "late.dcm",
        stream: bytesToStream(new Uint8Array([1, 2])),
        nowMs: () => fakeNowMs,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "UPLOAD_EXPIRED" },
    })

    expect(() =>
      validateUploadSessionForImport(store, {
        uploadSessionId: session.uploadSessionId,
        projectId: "proj-ct",
        actorId: "actor-1",
        nowMs: () => fakeNowMs,
      }),
    ).toThrowError(/expired/i)

    const verifyExpired = store.verifyWorkspace()
    expect(verifyExpired.staleStagingCount).toBe(1)
    const gcExpired = store.gc()
    expect(gcExpired.stagingRemovedCount).toBe(1)
    expect(readUploadSessionRecord(store.paths.rootDir, session.uploadSessionId)).toBeNull()

    store.close()
  })

  it("enforces allowedImportRoots canonical containment and performs positional readAssetRange + atomic multi-artifact rollback on ENOSPC", () => {
    const allowedRoot = makeTempDir("ms12-allowed-")
    const outsideRoot = makeTempDir("ms12-outside-")
    const ctSubDir = join(allowedRoot, "case-01")
    mkdirSync(ctSubDir, { recursive: true })

    // Allowed directory succeeds
    const resolved = resolveAuthorizedImportDirectory(ctSubDir, [allowedRoot])
    expect(resolved.canonicalDir.toLowerCase()).toContain("case-01")

    // Outside directory rejected with PERMISSION_DENIED and zero path leaks
    try {
      resolveAuthorizedImportDirectory(outsideRoot, [allowedRoot])
      expect.unreachable("Should have rejected outsideRoot")
    } catch (err) {
      expect(err).toBeInstanceOf(CoreStoreError)
      const coreErr = err as CoreStoreError
      expect(coreErr.code).toBe("PERMISSION_DENIED")
      expect(coreErr.message).not.toContain(outsideRoot)
      expect(coreErr.message).not.toContain(allowedRoot)
    }

    // Empty allowedImportRoots rejects with PERMISSION_DENIED
    expect(() => resolveAuthorizedImportDirectory(ctSubDir, [])).toThrowError(
      CoreStoreError,
    )

    // Test atomic multi-artifact commit + ENOSPC rollback + positional Range read
    const wsDir = makeTempDir("ms12-atomic-ws-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms12-atomic",
    })
    store.createProject({ projectId: "proj-1", name: "Atomic Test" })

    const slice0Path = join(ctSubDir, "s0.dcm")
    const slice1Path = join(ctSubDir, "s1.dcm")
    const volPath = join(ctSubDir, "vol.int16.bin")
    writeFileSync(slice0Path, Buffer.from("raw-dicom-slice-0"))
    writeFileSync(slice1Path, Buffer.from("raw-dicom-slice-1"))
    // 2 slices of 2x2 int16 little-endian = 16 bytes
    const rawInt16Buf = Buffer.alloc(16)
    for (let i = 0; i < 8; i += 1) {
      rawInt16Buf.writeInt16LE(1000 + i * 10, i * 2)
    }
    writeFileSync(volPath, rawInt16Buf)

    const s0Hash = hashFileStreamingSync(slice0Path)
    const s1Hash = hashFileStreamingSync(slice1Path)
    const volHash = hashFileStreamingSync(volPath)

    // 1. Simulated ENOSPC commits ZERO artifacts and leaves workspace clean
    const enqFail = store.enqueueOperationJob({
      projectId: "proj-1",
      actorId: "actor-1",
      operationId: "study.import",
      operationVersion: "1.0.0",
      idempotencyKey: "k-enospc",
      inputHash: createHash("sha256").update("enospc").digest("hex"),
    })
    expect(() =>
      store.completeJobWithStagedArtifacts({
        jobId: enqFail.job.jobId,
        actorId: "actor-1",
        stagingOpId: enqFail.stagingOpId,
        primaryArtifactKey: "volume",
        faults: { simulateEnospc: true },
        files: [
          {
            key: "s0",
            sourcePath: slice0Path,
            expectedSha256: s0Hash.sha256,
            expectedByteLength: s0Hash.byteLength,
            mediaType: "application/dicom",
            role: "raw-dicom-slice",
          },
          {
            key: "vol",
            sourcePath: volPath,
            expectedSha256: volHash.sha256,
            expectedByteLength: volHash.byteLength,
            mediaType: "application/octet-stream",
            role: "volume-data",
          },
        ],
        artifacts: [
          {
            key: "study",
            kind: "study",
            name: "Should Not Exist",
            assetKeys: ["s0"],
            buildPayload: () => ({ kind: "study" }),
          },
          {
            key: "volume",
            kind: "volume",
            name: "Should Not Exist Vol",
            sourceKeys: ["study"],
            assetKeys: ["vol"],
            buildPayload: () => ({ kind: "volume" }),
          },
        ],
        buildResult: ({ refsByKey }) => ({ ...refsByKey }),
      }),
    ).toThrowError(/ENOSPC/)

    expect(store.listArtifacts({ projectId: "proj-1" })).toHaveLength(0)

    // 2. Clean commit publishes both study and volume atomically, then positional readAssetRange reads strictly slice 1 (bytes 8..15)
    const enqOk = store.enqueueOperationJob({
      projectId: "proj-1",
      actorId: "actor-1",
      operationId: "study.import",
      operationVersion: "1.0.0",
      idempotencyKey: "k-ok",
      inputHash: createHash("sha256").update("ok").digest("hex"),
    })
    const committed = store.completeJobWithStagedArtifacts({
      jobId: enqOk.job.jobId,
      actorId: "actor-1",
      stagingOpId: enqOk.stagingOpId,
      primaryArtifactKey: "volume",
      files: [
        {
          key: "s0",
          sourcePath: slice0Path,
          expectedSha256: s0Hash.sha256,
          expectedByteLength: s0Hash.byteLength,
          mediaType: "application/dicom",
          role: "raw-dicom-slice",
        },
        {
          key: "s1",
          sourcePath: slice1Path,
          expectedSha256: s1Hash.sha256,
          expectedByteLength: s1Hash.byteLength,
          mediaType: "application/dicom",
          role: "raw-dicom-slice",
        },
        {
          key: "vol",
          sourcePath: volPath,
          expectedSha256: volHash.sha256,
          expectedByteLength: volHash.byteLength,
          mediaType: "application/octet-stream",
          role: "volume-data",
        },
      ],
      artifacts: [
        {
          key: "study",
          kind: "study",
          name: "Test Study",
          assetKeys: ["s0", "s1"],
          buildPayload: () => ({ kind: "study" }),
        },
        {
          key: "volume",
          kind: "volume",
          name: "Test Volume",
          sourceKeys: ["study"],
          assetKeys: ["vol"],
          buildPayload: ({ refsByKey }) => ({
            kind: "volume",
            studyRef: refsByKey.study,
          }),
        },
      ],
      buildResult: ({ refsByKey, assetsByKey }) => ({
        study: refsByKey.study,
        volume: refsByKey.volume,
        computeAsset: assetsByKey.vol,
      }),
    })

    expect(committed.committed).toBe(true)
    expect(committed.revisionsByKey.volume.sources).toEqual([
      {
        id: committed.revisionsByKey.study.id,
        revision: committed.revisionsByKey.study.revision,
      },
    ])

    const volAssetId = committed.revisionsByKey.volume.assets[0].assetId
    const slice1 = store.readAssetRange(volAssetId, 8, 15)
    expect(slice1.bytes.byteLength).toBe(8)
    expect(slice1.totalByteLength).toBe(16)
    const dv = new DataView(
      slice1.bytes.buffer,
      slice1.bytes.byteOffset,
      slice1.bytes.byteLength,
    )
    expect(dv.getInt16(0, true)).toBe(1040)
    expect(dv.getInt16(6, true)).toBe(1070)

    store.failJob(
      enqFail.job.jobId,
      { code: "LIMIT_EXCEEDED", message: "ENOSPC", retryable: true },
      "actor-1",
    )
    expect(store.verifyWorkspace().ok).toBe(true)
    store.close()
  })

  it("enforces maxBytes, maxFiles, and expiry under concurrent uploads and rejects Windows ADS/reserved/dot filenames with zero disk artifacts", async () => {
    const wsDir = makeTempDir("ms12-core-conc-")
    let fakeNowMs = Date.parse("2026-12-15T15:00:00.000Z")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms12-conc",
      now: () => new Date(fakeNowMs).toISOString(),
    })
    store.createProject({ projectId: "proj-conc", name: "Concurrency Test" })

    // 1. Unsafe filenames (NTFS ADS colon, drive-relative, hidden dotfile, trailing dot, reserved chars)
    const nameSession = createUploadSession(store, {
      projectId: "proj-conc",
      actorId: "actor-1",
      ttlSeconds: 300,
      nowMs: () => fakeNowMs,
    })
    const badNames = [
      "foo:bar.dcm",
      "C:evil.dcm",
      ".hidden.dcm",
      "trailing.",
      "bad*name.dcm",
      "bad?name.dcm",
      'bad"name.dcm',
      "bad<name>.dcm",
      "bad|name.dcm",
      " leading.dcm",
      "trailing.dcm ",
    ]
    for (const badName of badNames) {
      await expect(
        stageUploadFileFromStream(store, {
          uploadSessionId: nameSession.uploadSessionId,
          fileName: badName,
          stream: bytesToStream(new Uint8Array([1, 2, 3, 4])),
          nowMs: () => fakeNowMs,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { reason: "INVALID_FILE_NAME" },
      })
    }
    expect(
      readdirSync(
        uploadSessionFilesDir(store.paths.rootDir, nameSession.uploadSessionId),
      ),
    ).toEqual([])

    // 2. Concurrent maxBytes race: 3 x 600 B uploads into maxBytes=1000, maxFiles=2
    const byteSession = createUploadSession(store, {
      projectId: "proj-conc",
      actorId: "actor-1",
      ttlSeconds: 300,
      limits: { maxBytes: 1000, maxFileBytes: 800, maxFiles: 2 },
      nowMs: () => fakeNowMs,
    })
    const buf600 = new Uint8Array(600).fill(0x41)
    const byteResults = await Promise.allSettled([
      stageUploadFileFromStream(store, {
        uploadSessionId: byteSession.uploadSessionId,
        fileName: "a.dcm",
        stream: bytesToStream(buf600, 120),
        nowMs: () => fakeNowMs,
      }),
      stageUploadFileFromStream(store, {
        uploadSessionId: byteSession.uploadSessionId,
        fileName: "b.dcm",
        stream: bytesToStream(buf600, 120),
        nowMs: () => fakeNowMs,
      }),
      stageUploadFileFromStream(store, {
        uploadSessionId: byteSession.uploadSessionId,
        fileName: "c.dcm",
        stream: bytesToStream(buf600, 120),
        nowMs: () => fakeNowMs,
      }),
    ])
    const byteFulfilled = byteResults.filter((r) => r.status === "fulfilled")
    const byteRejected = byteResults.filter((r) => r.status === "rejected")
    expect(byteFulfilled.length).toBe(1)
    expect(byteRejected.length).toBe(2)
    for (const rej of byteRejected) {
      expect(rej.reason).toMatchObject({ code: "LIMIT_EXCEEDED" })
    }
    const byteSessionAfter = readUploadSessionRecord(
      store.paths.rootDir,
      byteSession.uploadSessionId,
    )!
    expect(byteSessionAfter.fileCount).toBe(1)
    expect(byteSessionAfter.totalBytes).toBe(600)
    const byteDiskFiles = readdirSync(
      uploadSessionFilesDir(store.paths.rootDir, byteSession.uploadSessionId),
    )
    expect(byteDiskFiles).toEqual(byteSessionAfter.files.map((f) => f.fileName))

    // 3. Concurrent maxFiles race: 3 x 100 B uploads into maxBytes=1000, maxFiles=2
    const countSession = createUploadSession(store, {
      projectId: "proj-conc",
      actorId: "actor-1",
      ttlSeconds: 300,
      limits: { maxBytes: 1000, maxFileBytes: 500, maxFiles: 2 },
      nowMs: () => fakeNowMs,
    })
    const buf100 = new Uint8Array(100).fill(0x42)
    const countResults = await Promise.allSettled([
      stageUploadFileFromStream(store, {
        uploadSessionId: countSession.uploadSessionId,
        fileName: "f1.dcm",
        stream: bytesToStream(buf100, 25),
        nowMs: () => fakeNowMs,
      }),
      stageUploadFileFromStream(store, {
        uploadSessionId: countSession.uploadSessionId,
        fileName: "f2.dcm",
        stream: bytesToStream(buf100, 25),
        nowMs: () => fakeNowMs,
      }),
      stageUploadFileFromStream(store, {
        uploadSessionId: countSession.uploadSessionId,
        fileName: "f3.dcm",
        stream: bytesToStream(buf100, 25),
        nowMs: () => fakeNowMs,
      }),
    ])
    const countFulfilled = countResults.filter((r) => r.status === "fulfilled")
    const countRejected = countResults.filter((r) => r.status === "rejected")
    expect(countFulfilled.length).toBe(2)
    expect(countRejected.length).toBe(1)
    expect(countRejected[0].reason).toMatchObject({
      code: "LIMIT_EXCEEDED",
      details: { reason: "UPLOAD_FILE_LIMIT_EXCEEDED" },
    })
    const countSessionAfter = readUploadSessionRecord(
      store.paths.rootDir,
      countSession.uploadSessionId,
    )!
    expect(countSessionAfter.fileCount).toBe(2)
    expect(countSessionAfter.totalBytes).toBe(200)
    const countDiskFiles = readdirSync(
      uploadSessionFilesDir(store.paths.rootDir, countSession.uploadSessionId),
    ).sort()
    expect(countDiskFiles).toEqual(
      countSessionAfter.files.map((f) => f.fileName).sort(),
    )

    // 4. Mid-stream expiry check: session expires while stream is still delivering chunks
    const expSession = createUploadSession(store, {
      projectId: "proj-conc",
      actorId: "actor-1",
      ttlSeconds: 10,
      nowMs: () => fakeNowMs,
    })
    let chunkIdx = 0
    const expiringStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIdx === 0) {
          chunkIdx += 1
          controller.enqueue(new Uint8Array([1, 2, 3, 4]))
          // Advance clock past TTL before stream finishes
          fakeNowMs += 15_000
          return
        }
        controller.close()
      },
    })
    await expect(
      stageUploadFileFromStream(store, {
        uploadSessionId: expSession.uploadSessionId,
        fileName: "expiring.dcm",
        stream: expiringStream,
        nowMs: () => fakeNowMs,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "UPLOAD_EXPIRED" },
    })
    expect(
      readdirSync(
        uploadSessionFilesDir(store.paths.rootDir, expSession.uploadSessionId),
      ),
    ).toEqual([])

    store.close()
  })
})

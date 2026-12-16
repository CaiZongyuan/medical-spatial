import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationPayloadSchema,
  SegmentationSegmentRecordSchema,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  type AlgorithmGatewayWorkerAdapter,
  registerBuiltinAlgorithmOperations,
} from "../src/algorithm-operations.js"
import { registerBuiltinAnnotationOperations } from "../src/annotation-operations.js"
import { sha256CanonicalJson } from "../src/canonical.js"
import { OperationRegistry } from "../src/operation-registry.js"
import { type StoreFaultHooks, WorkspaceStore } from "../src/store.js"
import {
  createUploadSession,
  stageUploadFileFromStream,
} from "../src/uploads.js"

function bytesToStream(bytes: Uint8Array, chunkSize = 8): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let off = 0; off < bytes.byteLength; off += chunkSize) {
        controller.enqueue(bytes.subarray(off, Math.min(bytes.byteLength, off + chunkSize)))
      }
      controller.close()
    },
  })
}

function makeGrid(frameId = "dicom-for:ms57-core-frame", dimsXYZ: [number, number, number] = [8, 8, 4]): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: dimsXYZ,
    voxelToWorld: [
      1, 0, 0, -4,
      0, 1, 0, -4,
      0, 0, 2, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function makeEmptySegRecord(grid: RegularGrid, segmentId: string, segmentNumber: number, label: string) {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const emptyTok = createHash("sha256").update(`empty-slice\0${ny}x${nx}`, "ascii").digest("hex")
  const sliceDigests = Array.from({ length: nz }, () => emptyTok)
  const logicalSha = createHash("sha256")
    .update(JSON.stringify({ dimensionsXYZ: [nx, ny, nz], sliceDigests, version: 1 }), "utf8")
    .digest("hex")
  const objSha = sha256CanonicalJson({ version: 1, segmentId, segmentNumber, label, logicalSha })
  return SegmentationSegmentRecordSchema.parse({
    segmentId,
    segmentNumber,
    label,
    voxelCount: 0,
    volumeMm3: 0,
    volumeMl: 0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    referencedFrameCount: 0,
    zeroFilledSliceCount: 0,
    sliceDigestsSha256: sliceDigests,
    logicalMaskSha256: logicalSha,
    objectDigestSha256: objSha,
    checkpointAssetId: null,
    checkpointAsset: null,
    checkpointIndex: {
      schemaVersion: SCHEMA_VERSION,
      encodingVersion: 1,
      codec: "zstd",
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber,
      segmentLabel: label,
      referenceGrid: grid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0],
      rowStrideBytes: 0,
      voxelCount: 0,
      logicalMaskSha256: logicalSha,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    },
    sourceFrameCount: 0,
    sourceSopReferences: [],
  })
}

describe("MS-57 Core Upload Hardening, Auth-Before-Idempotency, Provenance & Atomic Rollback", () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      fn?.()
    }
  })

  function setupHarness(options?: {
    resourceBudget?: { maxWorkerBytes: number; reservedInteractiveBytes: number }
    faults?: () => StoreFaultHooks | undefined
    workerAdapter?: AlgorithmGatewayWorkerAdapter
  }) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms57-core-"))
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms57-core",
    })
    cleanups.push(() => {
      try {
        store.close()
      } catch {
        // already closed
      }
      rmSync(wsDir, { recursive: true, force: true })
    })
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })

    const gridA = makeGrid("dicom-for:frame-a")
    const gridB = makeGrid("dicom-for:frame-b")

    const volBytesA = new Uint8Array(8 * 8 * 4 * 2)
    const volA = store.putVolume({
      projectId: "proj-a",
      artifactId: "vol-a",
      name: "CT A",
      actorId: "seed",
      idempotencyKey: "seed-vol-a",
      grid: gridA,
      bytes: volBytesA,
      intensityUnit: "HU",
    })
    const volB = store.putVolume({
      projectId: "proj-b",
      artifactId: "vol-b",
      name: "CT B",
      actorId: "seed",
      idempotencyKey: "seed-vol-b",
      grid: gridB,
      bytes: new Uint8Array(8 * 8 * 4 * 2),
      intensityUnit: "HU",
    })

    const volRefA = { id: volA.revision.id, revision: volA.revision.revision }
    const volRefB = { id: volB.revision.id, revision: volB.revision.revision }

    const seg1 = makeEmptySegRecord(gridA, "seg-liver", 1, "Liver")
    const seg2 = makeEmptySegRecord(gridA, "seg-lesion", 2, "Lesion")
    const segPayloadA = SegmentationPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      targetVolume: volRefA,
      grid: gridA,
      regularGrid: gridA,
      overlapPolicy: "allow-overlap",
      approvedHead: null,
      referenceStatus: "unapproved-reference",
      sourceSeg: null,
      segmentCount: 2,
      segments: [seg1, seg2],
      overlapSummary: [],
      contentDigestSha256: sha256CanonicalJson({
        version: 1,
        grid: gridA,
        segments: [
          { segmentId: seg2.segmentId, objectDigestSha256: seg2.objectDigestSha256 },
          { segmentId: seg1.segmentId, objectDigestSha256: seg1.objectDigestSha256 },
        ],
      }),
      segmentationLogicalDigestSha256: sha256CanonicalJson({
        version: 1,
        grid: gridA,
        segments: [
          { segmentId: seg2.segmentId, logicalMaskSha256: seg2.logicalMaskSha256 },
          { segmentId: seg1.segmentId, logicalMaskSha256: seg1.logicalMaskSha256 },
        ],
      }),
    })
    const segA = store.putArtifact({
      projectId: "proj-a",
      artifactId: "seg-a",
      kind: "segmentation",
      name: "Seg A",
      actorId: "seed",
      operationName: "seed.seg",
      operationVersion: "1.0.0",
      idempotencyKey: "seed-seg-a",
      bytes: new Uint8Array([0]),
      mediaType: "application/octet-stream",
      sources: [volRefA],
      spatial: gridA.spatial,
      payload: segPayloadA,
    })

    const segBRec = makeEmptySegRecord(gridB, "seg-b-organ", 1, "OrganB")
    const segB = store.putArtifact({
      projectId: "proj-b",
      artifactId: "seg-b",
      kind: "segmentation",
      name: "Seg B",
      actorId: "seed",
      operationName: "seed.seg",
      operationVersion: "1.0.0",
      idempotencyKey: "seed-seg-b",
      bytes: new Uint8Array([0]),
      mediaType: "application/octet-stream",
      sources: [volRefB],
      spatial: gridB.spatial,
      payload: SegmentationPayloadSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        kind: "segmentation",
        targetVolume: volRefB,
        grid: gridB,
        regularGrid: gridB,
        overlapPolicy: "allow-overlap",
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceSeg: null,
        segmentCount: 1,
        segments: [segBRec],
        overlapSummary: [],
        contentDigestSha256: sha256CanonicalJson({ version: 1, grid: gridB, segments: [segBRec.segmentId] }),
        segmentationLogicalDigestSha256: sha256CanonicalJson({ version: 1, grid: gridB, segments: [segBRec.logicalMaskSha256] }),
      }),
    })
    const segRefA = { id: segA.revision.id, revision: segA.revision.revision }
    const segRefB = { id: segB.revision.id, revision: segB.revision.revision }

    let fakeNowMs = Date.parse("2026-12-16T02:00:00.000Z")
    const registry = new OperationRegistry({
      resolveStore: () => store,
      now: () => new Date(fakeNowMs).toISOString(),
    })
    registerBuiltinAnnotationOperations(registry)
    registerBuiltinAlgorithmOperations(registry, {
      algorithmGatewayWorkerAdapter: options?.workerAdapter,
      nowMs: () => fakeNowMs,
      now: () => new Date(fakeNowMs).toISOString(),
      resourceBudget: options?.resourceBudget,
      getFaultHooks: options?.faults,
    })

    const writerA: AuthPrincipal = {
      schemaVersion: SCHEMA_VERSION,
      actorId: "alg-runner-a",
      actorType: "service",
      principalKind: "cli",
      allowedWorkspaces: ["ws-ms57-core"],
      allowedProjects: ["proj-a"],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.ASSET_READ,
      ],
    }

    const readerA: AuthPrincipal = {
      ...writerA,
      actorId: "reader-a",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ASSET_READ,
      ],
    }

    const writerB: AuthPrincipal = {
      ...writerA,
      actorId: "alg-runner-b",
      allowedProjects: ["proj-b"],
    }

    const restrictedSegWriterA = {
      ...writerA,
      actorId: "alg-liver-only",
      allowedSegments: ["seg-liver"],
    } as AuthPrincipal

    return {
      store,
      registry,
      gridA,
      volA: { artifactRef: volRefA },
      volB: { artifactRef: volRefB },
      segA: { artifactRef: segRefA },
      segB: { artifactRef: segRefB },
      volDigestA: volA.revision.assets[0].sha256,
      segContentDigestA: segPayloadA.contentDigestSha256,
      writerA,
      readerA,
      writerB,
      restrictedSegWriterA,
      getNowMs: () => fakeNowMs,
      advanceMs: (delta: number) => {
        fakeNowMs += delta
      },
    }
  }

  it("rejects executable & plugin uploads (extensions, mediaTypes, ELF/PE/Mach-O/WASM/shebang) and deduplicates identical uploads", async () => {
    const h = setupHarness()
    const sess = createUploadSession(h.store, {
      projectId: "proj-a",
      actorId: h.writerA.actorId,
      ttlSeconds: 60,
      nowMs: h.getNowMs,
    })

    const forbiddenCases: Array<{
      name: string
      mediaType?: string
      bytes: Uint8Array
    }> = [
      { name: "hook.py", bytes: new TextEncoder().encode("import os\n") },
      { name: "libfilter.so", bytes: new Uint8Array([0, 1, 0, 1]) },
      { name: "ext.dll", bytes: new Uint8Array([0, 1, 0, 1]) },
      { name: "runner.exe", bytes: new Uint8Array([0, 1, 0, 1]) },
      { name: "plugin.wasm", bytes: new Uint8Array([0, 1, 0, 1]) },
      { name: "plugin.mjs", bytes: new TextEncoder().encode("export default {}") },
      {
        name: "disguised.bin",
        mediaType: "application/x-sharedlib",
        bytes: new Uint8Array([0, 1, 0, 1]),
      },
      {
        name: "disguised_elf.raw",
        mediaType: "application/octet-stream",
        bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
      },
      {
        name: "disguised_pe.raw",
        mediaType: "application/octet-stream",
        bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 3, 0, 0, 0, 0x50, 0x45, 0, 0]),
      },
      {
        name: "disguised_wasm.raw",
        mediaType: "application/octet-stream",
        bytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
      },
      {
        name: "disguised_shebang.raw",
        mediaType: "application/octet-stream",
        bytes: new TextEncoder().encode("#!/usr/bin/env python3\nprint(1)\n"),
      },
      {
        name: "disguised_shebang_sh.raw",
        mediaType: "application/octet-stream",
        bytes: new TextEncoder().encode("#!/bin/sh\necho pwn\n"),
      },
      {
        name: "disguised_shebang_space.raw",
        mediaType: "application/octet-stream",
        bytes: new TextEncoder().encode("#! /bin/bash\necho pwn\n"),
      },
    ]

    for (const tc of forbiddenCases) {
      await expect(
        stageUploadFileFromStream(h.store, {
          uploadSessionId: sess.uploadSessionId,
          fileName: tc.name,
          mediaType: tc.mediaType ?? "application/octet-stream",
          stream: bytesToStream(tc.bytes),
          expectedContentLength: tc.bytes.byteLength,
          nowMs: h.getNowMs,
        }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_FORMAT",
        details: { reason: "EXECUTABLE_PLUGIN_FORBIDDEN" },
      })
    }

    // Valid packed-lsb binary masks starting with [0x23, 0x21, 0x00, 0x00] or [0x4d, 0x5a, 0x00, 0x01] MUST NOT false-positive!
    const packed2321 = new Uint8Array([0x23, 0x21, 0x00, 0x00])
    const staged2321 = await stageUploadFileFromStream(h.store, {
      uploadSessionId: sess.uploadSessionId,
      fileName: "packed-2321.mask.bin",
      mediaType: "application/octet-stream",
      stream: bytesToStream(packed2321),
      expectedContentLength: packed2321.byteLength,
      nowMs: h.getNowMs,
    })
    expect(staged2321.file.byteLength).toBe(4)

    const packed4d5a = new Uint8Array([0x4d, 0x5a, 0x00, 0x01])
    const staged4d5a = await stageUploadFileFromStream(h.store, {
      uploadSessionId: sess.uploadSessionId,
      fileName: "packed-4d5a.mask.bin",
      mediaType: "application/octet-stream",
      stream: bytesToStream(packed4d5a),
      expectedContentLength: packed4d5a.byteLength,
      nowMs: h.getNowMs,
    })
    expect(staged4d5a.file.byteLength).toBe(4)

    // Legitimate passive JSON upload succeeds and identical re-upload deduplicates cleanly
    const jsonBytes = new TextEncoder().encode(JSON.stringify({ score: 0.91 }))
    const first = await stageUploadFileFromStream(h.store, {
      uploadSessionId: sess.uploadSessionId,
      fileName: "metrics.json",
      mediaType: "application/json",
      stream: bytesToStream(jsonBytes),
      expectedContentLength: jsonBytes.byteLength,
      nowMs: h.getNowMs,
    })
    expect(first.duplicate).toBe(false)
    expect(first.fileCount).toBe(3)

    const dup = await stageUploadFileFromStream(h.store, {
      uploadSessionId: sess.uploadSessionId,
      fileName: "metrics.json",
      mediaType: "application/json",
      stream: bytesToStream(jsonBytes),
      expectedContentLength: jsonBytes.byteLength,
      nowMs: h.getNowMs,
    })
    expect(dup.duplicate).toBe(true)
    expect(dup.file.sha256).toBe(first.file.sha256)
    expect(dup.fileCount).toBe(3)
    expect(dup.totalBytes).toBe(jsonBytes.byteLength + 8)

    // Interrupted partial upload rejected with INCOMPLETE_UPLOAD
    await expect(
      stageUploadFileFromStream(h.store, {
        uploadSessionId: sess.uploadSessionId,
        fileName: "partial.json",
        mediaType: "application/json",
        stream: bytesToStream(jsonBytes.subarray(0, 4)),
        expectedContentLength: jsonBytes.byteLength,
        nowMs: h.getNowMs,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "INCOMPLETE_UPLOAD" },
    })

    // Expired upload session rejected cleanly
    h.advanceMs(61_000)
    await expect(
      stageUploadFileFromStream(h.store, {
        uploadSessionId: sess.uploadSessionId,
        fileName: "late.json",
        mediaType: "application/json",
        stream: bytesToStream(jsonBytes),
        nowMs: h.getNowMs,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "UPLOAD_EXPIRED" },
    })
    h.store.close()
  })

  it("enforces D03 Auth-Before-Idempotency across uploadSession, artifacts, drafts, allowedSegments, and records separated declared vs Core-measured provenance", async () => {
    const h = setupHarness()

    const sessA = createUploadSession(h.store, {
      projectId: "proj-a",
      actorId: h.writerA.actorId,
      ttlSeconds: 300,
      nowMs: h.getNowMs,
    })
    const sessB = createUploadSession(h.store, {
      projectId: "proj-b",
      actorId: h.writerB.actorId,
      ttlSeconds: 300,
      nowMs: h.getNowMs,
    })
    const metricsPayload = {
      meanHu: 48.2,
      // Even if caller puts actorId inside payload or params, Core must never trust it!
      spoofedActorId: "admin-fake",
    }
    const jsonBytes = new TextEncoder().encode(JSON.stringify(metricsPayload))
    const stagedA = await stageUploadFileFromStream(h.store, {
      uploadSessionId: sessA.uploadSessionId,
      fileName: "radiomics.json",
      mediaType: "application/json",
      stream: bytesToStream(jsonBytes),
      nowMs: h.getNowMs,
    })
    await stageUploadFileFromStream(h.store, {
      uploadSessionId: sessB.uploadSessionId,
      fileName: "radiomics.json",
      mediaType: "application/json",
      stream: bytesToStream(jsonBytes),
      nowMs: h.getNowMs,
    })

    const validInput = {
      upload: {
        uploadSessionId: sessA.uploadSessionId,
        fileName: "radiomics.json",
        expectedSha256: stagedA.file.sha256,
      },
      resultType: "derived-measurement" as const,
      declaredAlgorithm: {
        algorithmName: "liver-radiomics-ext",
        algorithmVersion: "2.1.0",
        environment: "python-3.12-pyradiomics-external",
        parameters: { binWidthHu: 25, spoofedActorId: "fake-root" },
      },
      declaredInputs: {
        sourceVolume: h.volA.artifactRef,
        sourceVolumeDigestSha256: h.volDigestA,
        sourceSegmentation: h.segA.artifactRef,
        sourceSegmentationContentDigestSha256: h.segContentDigestA,
      },
      targetGrid: h.gridA,
      measurementPayload: {
        format: "json" as const,
        measurementKind: "radiomics-summary",
        unit: "HU",
        segmentId: "seg-liver",
      },
    }

    // 1. Read-only principal blocked BEFORE idempotency
    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.readerA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-meas-1",
        input: validInput,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 1b. Tampered sourceSegmentLogicalMaskSha256 on derived-measurement MUST fail synchronously with INPUT_DIGEST_MISMATCH
    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.writerA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-meas-tampered-seg-digest",
        input: {
          ...validInput,
          declaredInputs: {
            ...validInput.declaredInputs,
            sourceSegmentLogicalMaskSha256: "f".repeat(64),
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: {
        reason: "INPUT_DIGEST_MISMATCH",
        field: "declaredInputs.sourceSegmentLogicalMaskSha256",
      },
    })

    // 1c. sourceSegmentLogicalMaskSha256 without measurementPayload.segmentId or without sourceSegmentation also fails with INPUT_DIGEST_MISMATCH
    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.writerA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-meas-missing-seg-id",
        input: {
          ...validInput,
          declaredInputs: {
            ...validInput.declaredInputs,
            sourceSegmentLogicalMaskSha256: "a".repeat(64),
          },
          measurementPayload: {
            format: "json" as const,
            measurementKind: "radiomics-summary",
            unit: "HU",
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: {
        reason: "INPUT_DIGEST_MISMATCH",
        field: "declaredInputs.sourceSegmentLogicalMaskSha256",
      },
    })

    // 2. Commit valid derived-measurement
    const execRes = await h.registry.execute({
      operationId: "algorithm.submitResult",
      principal: h.writerA,
      workspaceId: "ws-ms57-core",
      projectId: "proj-a",
      idempotencyKey: "k-meas-1",
      input: validInput,
    })
    expect(execRes.kind).toBe("job")
    await h.registry.waitForAllJobs()
    const job = h.registry.getJob({
      principal: h.writerA,
      jobId: execRes.kind === "job" ? execRes.job.jobId : "",
      workspaceId: "ws-ms57-core",
    })
    expect(job.status).toBe("succeeded")
    const out = job.result as Record<string, unknown>
    const prov = out.externalAlgorithmProvenance as {
      callerDeclared: { algorithmName: string; algorithmVersion: string; environment: string }
      coreMeasured: { actorId: string; actorType: string; submittedAt: string; measuredUploadSha256: string }
    }
    // Strictly separated declared vs Core-measured provenance!
    expect(prov.callerDeclared.algorithmName).toBe("liver-radiomics-ext")
    expect(prov.callerDeclared.algorithmVersion).toBe("2.1.0")
    expect(prov.coreMeasured.actorId).toBe("alg-runner-a")
    expect(prov.coreMeasured.actorType).toBe("service")
    expect(prov.coreMeasured.submittedAt).toBe("2026-12-16T02:00:00.000Z")
    expect(prov.coreMeasured.measuredUploadSha256).toBe(stagedA.file.sha256)

    // 3. D03 Auth-Before-Idempotency: reusing committed key "k-meas-1" with cross-project uploadSessionId,
    // cross-project sourceVolume, or unauthorized segment MUST fail 403 PERMISSION_DENIED (NOT 409 IDEMPOTENCY_CONFLICT!)
    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.writerA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-meas-1",
        input: {
          ...validInput,
          upload: { uploadSessionId: sessB.uploadSessionId, fileName: "radiomics.json" },
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.writerA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-meas-1",
        input: {
          ...validInput,
          declaredInputs: {
            ...validInput.declaredInputs,
            sourceVolume: h.volB.artifactRef,
          },
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Cross-actor uploadSessionId rejected BEFORE idempotency
    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.restrictedSegWriterA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-meas-1",
        input: validInput,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "UPLOAD_SESSION_FORBIDDEN" },
    })

    // Own uploadSessionId + unauthorized segmentId rejected BEFORE idempotency
    const sessRestricted = createUploadSession(h.store, {
      projectId: "proj-a",
      actorId: h.restrictedSegWriterA.actorId,
      ttlSeconds: 300,
      nowMs: h.getNowMs,
    })
    await stageUploadFileFromStream(h.store, {
      uploadSessionId: sessRestricted.uploadSessionId,
      fileName: "radiomics.json",
      mediaType: "application/json",
      stream: bytesToStream(jsonBytes),
      nowMs: h.getNowMs,
    })
    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.restrictedSegWriterA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-meas-1",
        input: {
          ...validInput,
          upload: {
            uploadSessionId: sessRestricted.uploadSessionId,
            fileName: "radiomics.json",
          },
          measurementPayload: {
            ...validInput.measurementPayload,
            segmentId: "seg-lesion", // NOT in allowedSegments ["seg-liver"]!
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED" },
    })

    // 4. Cross-project algorithm.inspectResult and algorithm.readRoiInput rejected 403
    const publishedRef = out.publishedArtifact as { id: string; revision: number }
    await expect(
      h.registry.execute({
        operationId: "algorithm.inspectResult",
        principal: h.writerB,
        workspaceId: "ws-ms57-core",
        projectId: "proj-b",
        input: { artifact: publishedRef },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      h.registry.execute({
        operationId: "algorithm.readRoiInput",
        principal: h.restrictedSegWriterA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        input: {
          sourceVolume: h.volA.artifactRef,
          sourceSegmentation: h.segA.artifactRef,
          segmentId: "seg-lesion",
          roiIjk: [0, 4, 0, 4, 0, 2],
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED" },
    })

    // 5. Same-key same-input replay returns identical jobId & replayed=true; different-params returns IDEMPOTENCY_CONFLICT
    const replay = await h.registry.execute({
      operationId: "algorithm.submitResult",
      principal: h.writerA,
      workspaceId: "ws-ms57-core",
      projectId: "proj-a",
      idempotencyKey: "k-meas-1",
      input: validInput,
    })
    expect(replay.kind).toBe("job")
    if (replay.kind === "job") {
      expect(replay.job.jobId).toBe(job.jobId)
      expect(replay.response.replayed).toBe(true)
    }

    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.writerA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-meas-1",
        input: {
          ...validInput,
          declaredAlgorithm: {
            ...validInput.declaredAlgorithm,
            algorithmVersion: "9.9.9",
          },
        },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    h.store.close()
  })

  it("enforces Core pre-allocation memory budget (0 worker calls) and rolls back cleanly on storage fault", async () => {
    const spyApply = vi.fn()
    const spyRead = vi.fn()
    let activeFaults: StoreFaultHooks | undefined
    const h = setupHarness({
      resourceBudget: { maxWorkerBytes: 2048, reservedInteractiveBytes: 1024 },
      faults: () => activeFaults,
      workerAdapter: {
        executeAlgorithmReadRoi: spyRead,
        executeAlgorithmApplyMask: spyApply,
      },
    })

    const sess = createUploadSession(h.store, {
      projectId: "proj-a",
      actorId: h.writerA.actorId,
      ttlSeconds: 300,
      nowMs: h.getNowMs,
    })
    const maskBytes = new Uint8Array(8 * 8 * 4).fill(1)
    const stagedMask = await stageUploadFileFromStream(h.store, {
      uploadSessionId: sess.uploadSessionId,
      fileName: "big.mask.u8",
      mediaType: "application/octet-stream",
      stream: bytesToStream(maskBytes, 64),
      nowMs: h.getNowMs,
    })

    // Oversized relative to tiny 1024-byte heavy budget -> LIMIT_EXCEEDED before worker is ever called!
    await expect(
      h.registry.execute({
        operationId: "algorithm.submitResult",
        principal: h.writerA,
        workspaceId: "ws-ms57-core",
        projectId: "proj-a",
        idempotencyKey: "k-budget-1",
        input: {
          upload: {
            uploadSessionId: sess.uploadSessionId,
            fileName: "big.mask.u8",
            expectedSha256: stagedMask.file.sha256,
          },
          resultType: "derived-segmentation",
          declaredAlgorithm: {
            algorithmName: "ext-seg",
            algorithmVersion: "1.0.0",
            environment: "external-test",
            parameters: {},
          },
          declaredInputs: {
            sourceVolume: h.volA.artifactRef,
            sourceVolumeDigestSha256: h.volDigestA,
          },
          targetGrid: h.gridA,
          maskPayload: {
            format: "raw-u8",
            dtype: "uint8",
            dimensionsXYZ: [8, 8, 4],
            offsetIjk: [0, 0, 0],
            storageOrder: "x-fastest",
            targetSegmentId: "seg-ext",
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
      details: { reason: "RESOURCE_BUDGET_EXCEEDED" },
    })
    expect(spyApply).not.toHaveBeenCalled()

    // Fault injection during derived-measurement publish -> zero orphan revisions/assets!
    const measBytes = new TextEncoder().encode(JSON.stringify({ volumeMl: 12.5 }))
    const stagedMeas = await stageUploadFileFromStream(h.store, {
      uploadSessionId: sess.uploadSessionId,
      fileName: "fault.json",
      mediaType: "application/json",
      stream: bytesToStream(measBytes),
      nowMs: h.getNowMs,
    })
    activeFaults = { failAfterRename: true }
    const faultRes = await h.registry.execute({
      operationId: "algorithm.submitResult",
      principal: h.writerA,
      workspaceId: "ws-ms57-core",
      projectId: "proj-a",
      idempotencyKey: "k-fault-1",
      input: {
        upload: {
          uploadSessionId: sess.uploadSessionId,
          fileName: "fault.json",
          expectedSha256: stagedMeas.file.sha256,
        },
        resultType: "derived-measurement",
        declaredAlgorithm: {
          algorithmName: "ext-meas",
          algorithmVersion: "1.0.0",
          environment: "external-test",
          parameters: {},
        },
        declaredInputs: {
          sourceVolume: h.volA.artifactRef,
          sourceVolumeDigestSha256: h.volDigestA,
        },
        targetGrid: h.gridA,
        measurementPayload: {
          format: "json",
          measurementKind: "fault-probe",
          measurementArtifactId: "meas-fault-probe",
        },
      },
    })
    expect(faultRes.kind).toBe("job")
    await h.registry.waitForAllJobs()
    const failedJob = h.registry.getJob({
      principal: h.writerA,
      jobId: faultRes.kind === "job" ? faultRes.job.jobId : "",
      workspaceId: "ws-ms57-core",
    })
    expect(failedJob.status).toBe("failed")
    expect(h.store.getArtifact("meas-fault-probe")).toBeNull()
    expect(h.store.verifyWorkspace().ok).toBe(true)

    h.store.close()
  })
})

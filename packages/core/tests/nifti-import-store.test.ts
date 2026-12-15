import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  NiftiSegmentationPayloadSchema,
  NiftiVolumePayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  type NiftiWorkerAdapter,
  OperationRegistry,
  WorkspaceStore,
  createUploadSession,
  registerBuiltinNiftiImportOperations,
  resolveAuthorizedImportPath,
  stageUploadFileFromStream,
  validateUploadSessionForImport,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

const TEST_PRINCIPAL: AuthPrincipal = {
  schemaVersion: SCHEMA_VERSION,
  actorId: "actor-nifti-test",
  principalKind: "cli",
  allowedWorkspaces: ["ws-nifti-core"],
  allowedProjects: ["ws-nifti-core:*"],
  permissions: [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    SERVICE_PERMISSIONS.ASSET_READ,
  ],
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close()
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("MS-14 Core NIfTI path containment, upload single-file staging, and atomic store operations", () => {
  it("enforces allowedImportRoots for files & dirs and supports minFiles=1 for NIfTI upload sessions", async () => {
    const wsDir = makeTempDir("ms14-core-ws-")
    const allowedRoot = makeTempDir("ms14-core-allowed-")
    const outsideRoot = makeTempDir("ms14-core-outside-")
    const validFile = join(allowedRoot, "scan.nii.gz")
    const outsideFile = join(outsideRoot, "escape.nii.gz")
    writeFileSync(validFile, Buffer.from([1, 2, 3, 4]))
    writeFileSync(outsideFile, Buffer.from([5, 6, 7, 8]))

    const resolvedFile = resolveAuthorizedImportPath(validFile, [allowedRoot])
    expect(resolvedFile.isDirectory).toBe(false)

    const resolvedDir = resolveAuthorizedImportPath(allowedRoot, [allowedRoot])
    expect(resolvedDir.isDirectory).toBe(true)

    expect(() =>
      resolveAuthorizedImportPath(outsideFile, [allowedRoot]),
    ).toThrow(/outside configured authorized import roots/i)

    expect(() => resolveAuthorizedImportPath(validFile, [])).toThrow(
      /no authorized import roots/i,
    )

    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-nifti-core",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-a", name: "Project A" })
    const session = createUploadSession(store, {
      projectId: "proj-a",
      actorId: TEST_PRINCIPAL.actorId,
    })
    await stageUploadFileFromStream(store, {
      uploadSessionId: session.uploadSessionId,
      fileName: "vol.nii.gz",
      mediaType: "application/gzip",
      stream: bytesToStream(new Uint8Array([10, 20, 30, 40])),
    })

    // Default minFiles=2 rejects single-file session (for DICOM CT)
    expect(() =>
      validateUploadSessionForImport(store, {
        uploadSessionId: session.uploadSessionId,
        projectId: "proj-a",
        actorId: TEST_PRINCIPAL.actorId,
      }),
    ).toThrow(/fewer than 2/i)

    // minFiles=1 succeeds for NIfTI
    const ok = validateUploadSessionForImport(store, {
      uploadSessionId: session.uploadSessionId,
      projectId: "proj-a",
      actorId: TEST_PRINCIPAL.actorId,
      minFiles: 1,
      verifyFileDigests: true,
    })
    expect(ok.session.files).toHaveLength(1)
    store.close()
  })

  it("commits NIfTI volume + reference mask with source_edges, approvedHead=null, idempotency, and zero mutation on rejection", async () => {
    const wsDir = makeTempDir("ms14-op-ws-")
    const importDir = makeTempDir("ms14-op-in-")
    const rawVolBytes = Buffer.from("synthetic-nifti-volume-raw-bytes")
    const rawMaskBytes = Buffer.from("synthetic-nifti-mask-raw-bytes")
    const volFile = join(importDir, "vol.nii.gz")
    const maskFile = join(importDir, "liver.nii.gz")
    const badFile = join(importDir, "conflict.nii.gz")
    writeFileSync(volFile, rawVolBytes)
    writeFileSync(maskFile, rawMaskBytes)
    writeFileSync(badFile, Buffer.from("conflict-bytes"))

    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-nifti-core",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-main", name: "Main Project" })
    store.createProject({ projectId: "proj-other", name: "Other Project" })

    // Seed an existing baseline artifact in proj-main BEFORE any NIfTI import
    const existingBytes = new Uint8Array(2 * 2 * 2 * 2)
    const baseline = store.putVolume({
      projectId: "proj-main",
      artifactId: "vol-existing",
      name: "Existing Baseline Volume",
      actorId: TEST_PRINCIPAL.actorId,
      idempotencyKey: "seed-baseline-1",
      bytes: existingBytes,
      grid: {
        schemaVersion: SCHEMA_VERSION,
        spatial: {
          kind: "patient",
          frameId: "local-seed-frame",
          coordinateSystem: "LPS",
          unit: "mm",
        },
        dimensionsXYZ: [2, 2, 2],
        voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        storageOrder: "x-fastest",
        dtype: "int16",
      },
    })

    const grid = {
      schemaVersion: SCHEMA_VERSION,
      spatial: {
        kind: "patient" as const,
        frameId: `local-nifti:${sha256(rawVolBytes).slice(0, 16)}`,
        coordinateSystem: "LPS" as const,
        unit: "mm" as const,
      },
      dimensionsXYZ: [4, 4, 2] as [number, number, number],
      voxelToWorld: [
        0.5, 0, 0, -10, 0, 0.75, 0, -20, 0, 0, 2.0, -30, 0, 0, 0, 1,
      ],
      voxelConvention: "zero-based-voxel-center" as const,
      storageOrder: "x-fastest" as const,
      dtype: "int16" as const,
    }

    const baseCal = (fileName: string, rawBytes: Buffer) => ({
      schemaVersion: SCHEMA_VERSION,
      formatVersion: "nifti-1" as const,
      compressed: true,
      endianness: "little" as const,
      dimensionsXYZ: [4, 4, 2] as [number, number, number],
      pixdimMm: [0.5, 0.75, 2.0] as [number, number, number],
      qfac: 1 as const,
      spatialUnitCode: 2,
      spatialUnit: "mm" as const,
      unitScaleToMm: 1,
      rawDatatypeCode: 4,
      rawDatatype: "int16",
      storedDtype: "int16" as const,
      bitpix: 16,
      voxOffset: 352,
      sclSlope: 1,
      sclIntercept: 0,
      headerSclSlope: 1,
      headerSclIntercept: 0,
      scalingApplied: false,
      qformCode: 1,
      sformCode: 1,
      selectedTransform: "sform" as const,
      selectionRule: "sform_preferred_consistent_with_qform" as const,
      qformLps: grid.voxelToWorld,
      sformLps: grid.voxelToWorld,
      voxelToWorld: grid.voxelToWorld,
      voxelToWorldRas: [
        -0.5, 0, 0, 10, 0, -0.75, 0, 20, 0, 0, 2.0, -30, 0, 0, 0, 1,
      ],
      linearDetLps: 0.75,
      handednessLps: "right-handed" as const,
      transformMaxDeltaMm: 0,
      transformToleranceMm: 1e-3,
      sourceFileName: fileName,
      rawFileSha256: sha256(rawBytes),
      rawFileByteLength: rawBytes.byteLength,
    })

    let failNextMask = false
    const mockWorker: NiftiWorkerAdapter = {
      async executeNiftiInspectHeader(req) {
        if (req.niftiPath.endsWith("conflict.nii.gz")) {
          return {
            ok: true,
            result: {
              schemaVersion: SCHEMA_VERSION,
              valid: false,
              sourceFileName: "conflict.nii.gz",
              rawFileSha256: sha256(Buffer.from("conflict-bytes")),
              rawFileByteLength: 14,
              compressed: true,
              calibration: null,
              gridAlignmentMaxCornerDeltaMm: null,
              diagnostic: {
                code: "SPATIAL_MISMATCH",
                message: "Conflicting qform and sform",
                details: { reason: "QFORM_SFORM_CONFLICT" },
              },
            },
          }
        }
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            valid: true,
            sourceFileName: "vol.nii.gz",
            rawFileSha256: sha256(rawVolBytes),
            rawFileByteLength: rawVolBytes.byteLength,
            compressed: true,
            calibration: baseCal("vol.nii.gz", rawVolBytes),
            gridAlignmentMaxCornerDeltaMm: null,
            diagnostic: null,
          },
        }
      },
      async executeNiftiDecodeVolume(req) {
        if (req.niftiPath.endsWith("conflict.nii.gz")) {
          return {
            ok: false,
            error: {
              code: "SPATIAL_MISMATCH",
              message: "Conflicting qform and sform matrices detected.",
              details: { reason: "QFORM_SFORM_CONFLICT", maxCornerDeltaMm: 5.0 },
              retryable: false,
            },
          }
        }
        const arrBytes = new Uint8Array(4 * 4 * 2 * 2)
        const stagedName = "vol.int16.bin"
        mkdirSync(req.outputDir, { recursive: true })
        writeFileSync(join(req.outputDir, stagedName), arrBytes)
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            localFrameId: grid.spatial.frameId,
            regularGrid: grid,
            arrayDescriptor: {
              schemaVersion: SCHEMA_VERSION,
              memoryOrder: "zyx",
              storageOrder: "x-fastest",
              endianness: "little",
              shapeZYX: [2, 4, 4],
              dtype: "int16",
              byteLength: arrBytes.byteLength,
            },
            calibration: baseCal("vol.nii.gz", rawVolBytes),
            stagedBinaryFileName: stagedName,
            rawBinarySha256: sha256(arrBytes),
            rawBinaryByteLength: arrBytes.byteLength,
            rawValueRange: { min: 0, max: 0 },
            scaledValueRange: { min: 0, max: 0 },
            fovBoundsLPS: { minLPS: [-10, -20, -30], maxLPS: [-8.5, -17.75, -28] },
            maxRoundtripErrorMm: 0,
          },
        }
      },
      async executeNiftiDecodeMaskSet(req) {
        if (failNextMask) {
          return {
            ok: false,
            error: {
              code: "SPATIAL_MISMATCH",
              message:
                "Same dimensions but mismatched origin; resampling requires a new revision.",
              details: {
                reason: "SAME_SHAPE_SPATIAL_MISMATCH",
                requiresExplicitResamplingRevision: true,
              },
              retryable: false,
            },
          }
        }
        const ckptBytes = Buffer.from("d05-zstd-payload")
        const manBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, empty: false }))
        mkdirSync(req.outputDir, { recursive: true })
        writeFileSync(join(req.outputDir, "seg1.d05.bin"), ckptBytes)
        writeFileSync(join(req.outputDir, "seg1.d05.manifest.json"), manBytes)
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            referenceGrid: req.referenceGrid,
            segmentationLogicalDigestSha256: sha256(Buffer.from("seg-digest")),
            segments: [
              {
                segmentId: "liver",
                segmentNumber: 1,
                label: "Liver",
                sourceFileName: "liver.nii.gz",
                labelValue: null,
                rawFileSha256: sha256(rawMaskBytes),
                rawFileByteLength: rawMaskBytes.byteLength,
                calibration: baseCal("liver.nii.gz", rawMaskBytes),
                gridAlignmentMaxCornerDeltaMm: 0,
                voxelCount: 12,
                volumeMm3: 9.0,
                volumeMl: 0.009,
                nonEmptySliceCount: 2,
                empty: false,
                boundingBoxXYZHalfOpen: { minXYZ: [0, 0, 0], maxXYZ: [3, 2, 2] },
                logicalMaskSha256: sha256(Buffer.from("liver-logical")),
                chunkCount: 1,
                checkpointByteLength: ckptBytes.byteLength,
                stagedCheckpointFileName: "seg1.d05.bin",
                stagedCheckpointSha256: sha256(ckptBytes),
                stagedManifestFileName: "seg1.d05.manifest.json",
                stagedManifestSha256: sha256(manBytes),
                stagedManifestByteLength: manBytes.byteLength,
                landmarks: [
                  {
                    id: "liver:first",
                    segmentId: "liver",
                    segmentNumber: 1,
                    label: "Liver",
                    voxelXYZ: [0, 0, 0],
                    worldLPS: [-10, -20, -30],
                    insideMask: true,
                  },
                ],
              },
            ],
            overlaps: [],
            sampleChecks: [],
          },
        }
      },
    }

    const registry = new OperationRegistry({
      resolveStore: () => store,
      listWorkspaceIds: () => ["ws-nifti-core"],
    })
    registerBuiltinNiftiImportOperations(registry, {
      niftiWorkerAdapter: mockWorker,
      allowedImportRoots: [importDir],
    })

    // 1. Rejected volume import (qform/sform conflict) leaves baseline intact
    const badExec = await registry.execute({
      operationId: "nifti.importVolume",
      principal: TEST_PRINCIPAL,
      workspaceId: "ws-nifti-core",
      projectId: "proj-main",
      idempotencyKey: "bad-vol-1",
      input: { source: { kind: "path", path: badFile } },
    })
    expect(badExec.kind).toBe("job")
    await registry.waitForAllJobs()
    if (badExec.kind === "job") {
      const failedJob = store.getJob(badExec.job.jobId)
      expect(failedJob?.status).toBe("failed")
      expect(failedJob?.error?.code).toBe("SPATIAL_MISMATCH")
    }
    expect(store.listArtifacts({ projectId: "proj-main" }).map((a) => a.id)).toEqual([
      "vol-existing",
    ])
    expect(store.getRevision({ id: "vol-existing", revision: 1 })?.contentSha256).toBe(
      baseline.revision.contentSha256,
    )

    // 2. Valid NIfTI volume import + idempotent replay
    const volExec = await registry.execute({
      operationId: "nifti.importVolume",
      principal: TEST_PRINCIPAL,
      workspaceId: "ws-nifti-core",
      projectId: "proj-main",
      idempotencyKey: "good-vol-1",
      input: { source: { kind: "path", path: volFile }, name: "NIfTI Scan" },
    })
    expect(volExec.kind).toBe("job")
    await registry.waitForAllJobs()
    const volJob =
      volExec.kind === "job" ? store.getJob(volExec.job.jobId) : null
    expect(volJob?.status).toBe("succeeded")
    const volRef = (volJob?.result as { volume: { id: string; revision: number } })
      .volume
    const volRev = store.getRevision(volRef)!
    const parsedVolPayload = NiftiVolumePayloadSchema.parse(volRev.payload)
    expect(parsedVolPayload.localFrameId).toMatch(/^local-nifti:/)
    expect(parsedVolPayload.regularGrid.spatial.dicomFrameOfReferenceUID).toBeUndefined()

    // Idempotent retry returns same jobId & replayed=true
    const volReplay = await registry.execute({
      operationId: "nifti.importVolume",
      principal: TEST_PRINCIPAL,
      workspaceId: "ws-nifti-core",
      projectId: "proj-main",
      idempotencyKey: "good-vol-1",
      input: { source: { kind: "path", path: volFile }, name: "NIfTI Scan" },
    })
    expect(volReplay.kind).toBe("job")
    if (volReplay.kind === "job" && volExec.kind === "job") {
      expect(volReplay.response.replayed).toBe(true)
      expect(volReplay.job.jobId).toBe(volExec.job.jobId)
    }

    // 3. Cross-project referenceVolume rejected BEFORE job creation
    await expect(
      registry.execute({
        operationId: "nifti.importMask",
        principal: TEST_PRINCIPAL,
        workspaceId: "ws-nifti-core",
        projectId: "proj-other",
        idempotencyKey: "cross-proj-1",
        input: {
          referenceVolume: volRef,
          source: { kind: "directory", path: importDir },
          segments: [{ segmentId: "liver", label: "Liver", fileName: "liver.nii.gz" }],
        },
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" })

    // 4. Rejected mask import leaves existing artifacts (vol-existing & volRef) untouched
    failNextMask = true
    const badMaskExec = await registry.execute({
      operationId: "nifti.importMask",
      principal: TEST_PRINCIPAL,
      workspaceId: "ws-nifti-core",
      projectId: "proj-main",
      idempotencyKey: "bad-mask-1",
      input: {
        referenceVolume: volRef,
        source: { kind: "directory", path: importDir },
        segments: [{ segmentId: "liver", label: "Liver", fileName: "liver.nii.gz" }],
      },
    })
    await registry.waitForAllJobs()
    if (badMaskExec.kind === "job") {
      const j = store.getJob(badMaskExec.job.jobId)
      expect(j?.status).toBe("failed")
      expect(j?.error?.code).toBe("SPATIAL_MISMATCH")
    }
    expect(store.listArtifacts({ projectId: "proj-main" })).toHaveLength(2)

    // 5. Valid mask import binds source_edges to referenceVolume & sets approvedHead=null
    failNextMask = false
    const goodMaskExec = await registry.execute({
      operationId: "nifti.importMask",
      principal: TEST_PRINCIPAL,
      workspaceId: "ws-nifti-core",
      projectId: "proj-main",
      idempotencyKey: "good-mask-1",
      input: {
        referenceVolume: volRef,
        source: { kind: "directory", path: importDir },
        segments: [{ segmentId: "liver", label: "Liver", fileName: "liver.nii.gz" }],
      },
    })
    await registry.waitForAllJobs()
    const maskJob =
      goodMaskExec.kind === "job" ? store.getJob(goodMaskExec.job.jobId) : null
    expect(maskJob?.status).toBe("succeeded")
    const segRef = (
      maskJob?.result as { segmentation: { id: string; revision: number } }
    ).segmentation
    const segRev = store.getRevision(segRef)!
    expect(segRev.sources).toEqual([volRef])
    const segPayload = NiftiSegmentationPayloadSchema.parse(segRev.payload)
    expect(segPayload.approvedHead).toBeNull()
    const segArt = store
      .listArtifacts({ projectId: "proj-main" })
      .find((a) => a.id === segRef.id)!
    expect(segArt.approvedRevision).toBeNull()

    expect(store.verifyWorkspace().ok).toBe(true)

    // Directory auto-discovery ignores subdirectories named "*.nii" and picks the real NIfTI file
    const autoDir = join(importDir, "auto-subdir-test")
    mkdirSync(join(autoDir, "decoy.nii"), { recursive: true })
    writeFileSync(join(autoDir, "vol.nii.gz"), rawVolBytes)
    const inspAuto = await registry.execute({
      operationId: "nifti.inspectHeader",
      principal: TEST_PRINCIPAL,
      workspaceId: "ws-nifti-core",
      projectId: "proj-main",
      input: { source: { kind: "directory", path: autoDir } },
    })
    expect(inspAuto.kind).toBe("sync")
    if (inspAuto.kind === "sync") {
      expect((inspAuto.response.data as { valid: boolean }).valid).toBe(true)
    }

    store.close()
  })
})

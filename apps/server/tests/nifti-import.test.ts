import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  NiftiSegmentationPayloadSchema,
  NiftiVolumePayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  ensureWorkspaceService,
  type OwnedWorkspaceService,
} from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

const tempDirs: string[] = []
const runningServices: OwnedWorkspaceService[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function resolveVenvPython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

interface SynthesizedNiftiFixtures {
  volPath: string
  volFlipPath: string
  volConflictPath: string
  volUnknownUnitPath: string
  masksDir: string
  maskUncalPath: string
  maskFlipMismatchPath: string
  sampleVoxel: [number, number, number]
  flippedSampleVoxel: [number, number, number]
  expectedWorldLPS: [number, number, number]
  expectedRawValue: number
  expectedScaledValue: number
  expectedLiverVoxels: number
  expectedTumorVoxels: number
  expectedOverlapVoxels: number
}

function synthesizeNiftiFixtures(outRoot: string): SynthesizedNiftiFixtures {
  const script = `
import json, math, pathlib, sys
import numpy as np
from medical_spatial_engine.geometry import apply_affine_4x4
from medical_spatial_engine.nifti_io import RAS_TO_LPS_4X4, write_nifti_file

root = pathlib.Path(sys.argv[1])
masks_dir = root / "masks"
masks_dir.mkdir(parents=True, exist_ok=True)

nx, ny, nz = 20, 16, 8
z, y, x = np.meshgrid(np.arange(nz), np.arange(ny), np.arange(nx), indexing="ij")
vol = (200 + 3 * x + 17 * y + 101 * z).astype(np.int16)

rad = math.radians(10.0)
c, s = math.cos(rad), math.sin(rad)
rot = np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)
affine_ras = np.eye(4, dtype=np.float64)
affine_ras[:3, :3] = rot @ np.diag([0.75, 0.85, 2.0])
affine_ras[:3, 3] = [110.5, 130.25, -240.0]
affine_lps = RAS_TO_LPS_4X4 @ affine_ras

vol_path = root / "scan.nii.gz"
write_nifti_file(vol_path, vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2, scl_slope=0.5, scl_inter=-100.0)

# Flipped X volume with compensated affine -> identical LPS world position for (nx-1-x, y, z)
vol_flip = np.ascontiguousarray(vol[:, :, ::-1])
affine_flip_ras = affine_ras.copy()
affine_flip_ras[:3, 3] = apply_affine_4x4(affine_ras, [float(nx - 1), 0.0, 0.0])
affine_flip_ras[:3, 0] = -affine_flip_ras[:3, 0]
vol_flip_path = root / "scan_flipped_x.nii.gz"
write_nifti_file(vol_flip_path, vol_flip, affine_flip_ras, qform_code=1, sform_code=1, spatial_unit_code=2, scl_slope=0.5, scl_inter=-100.0)

# Conflicting qform/sform (+4.25 mm shift in srow_x[3])
conflict_sform = affine_ras.copy()
conflict_sform[0, 3] += 4.25
vol_conflict_path = root / "scan_conflict.nii.gz"
write_nifti_file(vol_conflict_path, vol, affine_ras, qform_code=1, sform_code=1, qform_ras=affine_ras, sform_ras=conflict_sform, spatial_unit_code=2)

# Unknown spatial unit (code=0)
vol_unknown_unit_path = root / "scan_unknown_unit.nii.gz"
write_nifti_file(vol_unknown_unit_path, vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=0)

# Overlapping masks: liver contains tumor
liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:7, 3:13, 4:16] = 1
tumor = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor[3:6, 5:10, 7:12] = 1

write_nifti_file(masks_dir / "liver.nii.gz", liver, affine_ras)
write_nifti_file(masks_dir / "tumor.nii.gz", tumor, affine_ras)

# Same-shape uncalibrated mask (qform=0, sform=0)
mask_uncal_path = root / "mask_uncalibrated.nii.gz"
write_nifti_file(mask_uncal_path, liver, affine_ras, qform_code=0, sform_code=0)

# Same-shape X-flipped mask (affine mismatch)
mask_flip_mismatch_path = root / "mask_flipped_mismatch.nii.gz"
write_nifti_file(mask_flip_mismatch_path, liver[:, :, ::-1], affine_flip_ras)

sx, sy, sz = 9, 7, 4
world_lps = apply_affine_4x4(affine_lps, [float(sx), float(sy), float(sz)])
raw_val = int(vol[sz, sy, sx])

print(json.dumps({
    "volPath": str(vol_path),
    "volFlipPath": str(vol_flip_path),
    "volConflictPath": str(vol_conflict_path),
    "volUnknownUnitPath": str(vol_unknown_unit_path),
    "masksDir": str(masks_dir),
    "maskUncalPath": str(mask_uncal_path),
    "maskFlipMismatchPath": str(mask_flip_mismatch_path),
    "sampleVoxel": [sx, sy, sz],
    "flippedSampleVoxel": [nx - 1 - sx, sy, sz],
    "expectedWorldLPS": world_lps,
    "expectedRawValue": raw_val,
    "expectedScaledValue": raw_val * 0.5 - 100.0,
    "expectedLiverVoxels": int(liver.sum()),
    "expectedTumorVoxels": int(tumor.sum()),
    "expectedOverlapVoxels": int(np.logical_and(liver > 0, tumor > 0).sum()),
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", script, outRoot], {
    cwd: ENGINE_DIR,
    encoding: "utf8",
  })
  return JSON.parse(stdout.trim()) as SynthesizedNiftiFixtures
}

async function runCliJson(args: string[]): Promise<{
  exitCode: number
  stdout: string
  stderr: string
  json: unknown
}> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      { encoding: "utf8" },
    )
    return {
      exitCode: 0,
      stdout,
      stderr,
      json: JSON.parse(stdout),
    }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    let parsed: unknown = null
    if (e.stdout) {
      try {
        parsed = JSON.parse(e.stdout)
      } catch {
        parsed = null
      }
    }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      json: parsed,
    }
  }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    await svc.stop()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("MS-14 End-to-End NIfTI Volume & Reference Mask Import (HTTP / SDK / CLI / Python Worker)", () => {
  it("imports NIfTI volumes & overlapping per-object masks into an existing project, verifies axial world coordinates & orientation flip, rejects conflicts without mutating project state, and recovers across cache wipe & restart", async () => {
    const fixturesRoot = makeTempDir("ms14-e2e-fix-")
    const outsideRoot = makeTempDir("ms14-e2e-outside-")
    const wsDir = makeTempDir("ms14-e2e-ws-")
    const fixtures = synthesizeNiftiFixtures(fixturesRoot)

    const cliTokenStr = "ms14_cli_token_alpha_001"
    const svc1 = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms14-e2e",
      hostName: "ms14-test",
      port: 44601,
      persistentWorker: true,
      allowedImportRoots: [fixturesRoot],
      initialCredentials: [
        {
          token: cliTokenStr,
          principal: {
            actorId: "researcher-ms14",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms14-e2e"],
            allowedProjects: ["ws-ms14-e2e:*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc1)

    // Verify GET /v1/schemas exposes MS-14 schemas
    const schemasRes = await fetch(`${svc1.baseUrl}/v1/schemas`)
    expect(schemasRes.status).toBe(200)
    const schemasBody = (await schemasRes.json()) as {
      data: { schemas: Record<string, unknown> }
    }
    expect(schemasBody.data.schemas.NiftiImportVolumeInput).toBeDefined()
    expect(schemasBody.data.schemas.NiftiImportMaskInput).toBeDefined()
    expect(schemasBody.data.schemas.NiftiHeaderCalibration).toBeDefined()

    const client = createClient({
      baseUrl: svc1.baseUrl,
      token: cliTokenStr,
      workspaceId: "ws-ms14-e2e",
    })

    // 1. Create project & seed an existing baseline artifact before NIfTI imports
    await client.projects.create({
      projectId: "proj-nifti",
      name: "MS-14 NIfTI Study",
      idempotencyKey: "proj-create-ms14",
    })
    const mountedStore = svc1.runtime.workspaceRegistry.getMountedWorkspace(
      "ws-ms14-e2e",
    ).store
    const seedBytes = new Uint8Array(2 * 2 * 2 * 2)
    const baselineSeed = mountedStore.putVolume({
      projectId: "proj-nifti",
      artifactId: "vol-preexisting",
      name: "Preexisting Volume",
      actorId: "researcher-ms14",
      idempotencyKey: "seed-preexisting-1",
      bytes: seedBytes,
      grid: {
        schemaVersion: SCHEMA_VERSION,
        spatial: {
          kind: "patient",
          frameId: "local-preexisting",
          coordinateSystem: "LPS",
          unit: "mm",
        },
        dimensionsXYZ: [2, 2, 2],
        voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        storageOrder: "x-fastest",
        dtype: "int16",
      },
    })

    const project = client.projects.open("proj-nifti")

    // 2. CLI: Import canonical NIfTI volume
    const cliVol = await runCliJson([
      "nifti",
      "import-volume",
      "--url",
      svc1.baseUrl,
      "--token",
      cliTokenStr,
      "--workspace",
      "ws-ms14-e2e",
      "--project",
      "proj-nifti",
      "--path",
      fixtures.volPath,
      "--name",
      "Canonical NIfTI Volume",
      "--idempotency-key",
      "cli-vol-1",
      "--wait",
      "--json",
    ])
    expect(cliVol.exitCode).toBe(0)
    expect(containsLocalFilesystemPath(cliVol.stdout)).toBe(false)
    const volJobData = (cliVol.json as { data: { result: { volume: { id: string; revision: number }; localFrameId: string; sclSlope: number; sclIntercept: number; selectedTransform: string; selectionRule: string } } }).data.result
    expect(volJobData.localFrameId).toMatch(/^local-nifti:/)
    expect(volJobData.sclSlope).toBeCloseTo(0.5, 5)
    expect(volJobData.sclIntercept).toBeCloseTo(-100.0, 5)
    expect(volJobData.selectedTransform).toBe("sform")
    expect(volJobData.selectionRule).toBe("sform_preferred_consistent_with_qform")
    const canonicalVolRef = volJobData.volume

    // 3. CLI: Import overlapping per-object NIfTI masks bound to pinned canonicalVolRef
    const cliMask = await runCliJson([
      "nifti",
      "import-mask",
      "--url",
      svc1.baseUrl,
      "--token",
      cliTokenStr,
      "--workspace",
      "ws-ms14-e2e",
      "--project",
      "proj-nifti",
      "--reference-volume",
      `${canonicalVolRef.id}@${canonicalVolRef.revision}`,
      "--path",
      fixtures.masksDir,
      "--segment",
      "liver=Liver:liver.nii.gz",
      "--segment",
      "tumor=Tumor_1:tumor.nii.gz",
      "--name",
      "NIfTI Reference Labels",
      "--idempotency-key",
      "cli-mask-1",
      "--wait",
      "--json",
    ])
    expect(cliMask.exitCode).toBe(0)
    expect(containsLocalFilesystemPath(cliMask.stdout)).toBe(false)
    const maskResult = (cliMask.json as { data: { result: { segmentation: { id: string; revision: number }; approvedHead: null; segments: Array<{ segmentId: string; voxelCount: number }>; overlaps: Array<{ overlapVoxelCount: number; relation: string }> } } }).data.result
    expect(maskResult.approvedHead).toBeNull()
    expect(maskResult.segments).toHaveLength(2)
    expect(maskResult.segments[0].voxelCount).toBe(fixtures.expectedLiverVoxels)
    expect(maskResult.segments[1].voxelCount).toBe(fixtures.expectedTumorVoxels)
    expect(maskResult.overlaps[0].overlapVoxelCount).toBe(fixtures.expectedOverlapVoxels)
    expect(maskResult.overlaps[0].relation).toBe("a_contains_b")

    // Verify segmentation revision detail & source_edges binding
    const segDetail = await project.artifacts.getRevision(
      maskResult.segmentation.id,
      maskResult.segmentation.revision,
    )
    expect(segDetail.artifact.approvedRevision).toBeNull()
    expect(segDetail.revision.sources).toEqual([canonicalVolRef])
    expect(NiftiSegmentationPayloadSchema.parse(segDetail.revision.payload).approvedHead).toBeNull()

    // 4. Upload staging path (SDK): upload orientation-flipped volume and verify exact LPS world parity on axial slice!
    const uploadSession = await client.uploads.createSession({
      projectId: "proj-nifti",
    })
    const flipBytes = new Uint8Array(readFileSync(fixtures.volFlipPath))
    await client.uploads.uploadFile(uploadSession.uploadSessionId, {
      fileName: "scan_flipped_x.nii.gz",
      mediaType: "application/gzip",
      data: flipBytes,
    })

    const flipImport = await project.importNiftiVolume({
      source: { kind: "upload", uploadId: uploadSession.uploadSessionId },
      name: "Flipped-X NIfTI Volume",
      idempotencyKey: "sdk-flip-vol-1",
    })
    expect(flipImport.output.calibration.qfac).toBe(-1)
    expect(flipImport.output.calibration.handednessLps).toBe("left-handed")

    // Idempotent retry returns same jobId & replayed=true
    const flipReplay = await project.importNiftiVolume({
      source: { kind: "upload", uploadId: uploadSession.uploadSessionId },
      name: "Flipped-X NIfTI Volume",
      idempotencyKey: "sdk-flip-vol-1",
    })
    expect(flipReplay.replayed).toBe(true)
    expect(flipReplay.jobId).toBe(flipImport.jobId)

    // Cross-check axial slice & world position on BOTH canonical and flipped-X volumes
    const [sx, sy, sz] = fixtures.sampleVoxel
    const [fx, fy, fz] = fixtures.flippedSampleVoxel
    const canonSlice = await project.volumes.readAxialSlice(
      canonicalVolRef.id,
      canonicalVolRef.revision,
      sz,
    )
    const flipSlice = await project.volumes.readAxialSlice(
      flipImport.volume.id,
      flipImport.volume.revision,
      fz,
    )
    expect(canonSlice.httpStatus).toBe(206)
    expect(flipSlice.httpStatus).toBe(206)
    const canonPt = canonSlice.samplePoint(sx, sy)
    const flipPt = flipSlice.samplePoint(fx, fy)
    expect(canonPt.rawValue).toBe(fixtures.expectedRawValue)
    expect(flipPt.rawValue).toBe(fixtures.expectedRawValue)
    expect(canonPt.hu).toBeCloseTo(fixtures.expectedScaledValue, 4)
    expect(flipPt.hu).toBeCloseTo(fixtures.expectedScaledValue, 4)
    for (let axis = 0; axis < 3; axis += 1) {
      expect(Math.abs(canonPt.worldLPS[axis] - fixtures.expectedWorldLPS[axis])).toBeLessThanOrEqual(1e-4)
      expect(Math.abs(flipPt.worldLPS[axis] - canonPt.worldLPS[axis])).toBeLessThanOrEqual(1e-4)
    }

    // Snapshot project artifacts & content digests BEFORE negative / conflict tests
    const beforeInspect = await project.inspect()
    const beforeSnapshot = beforeInspect.artifacts.map((a) => ({
      ref: a.pinnedRef,
      sha: a.latestContentSha256,
    }))
    expect(beforeSnapshot).toHaveLength(4) // preexisting + canonical vol + seg + flipped vol

    // 5. Inspect conflicting header via CLI (non-mutating diagnostic)
    const cliInspectConflict = await runCliJson([
      "nifti",
      "inspect",
      "--url",
      svc1.baseUrl,
      "--token",
      cliTokenStr,
      "--workspace",
      "ws-ms14-e2e",
      "--project",
      "proj-nifti",
      "--path",
      fixtures.volConflictPath,
      "--json",
    ])
    expect(cliInspectConflict.exitCode).toBe(0)
    expect(containsLocalFilesystemPath(cliInspectConflict.stdout)).toBe(false)
    const inspData = (cliInspectConflict.json as { data: { valid: boolean; diagnostic: { code: string; details: { reason: string } } } }).data
    expect(inspData.valid).toBe(false)
    expect(inspData.diagnostic.code).toBe("SPATIAL_MISMATCH")
    expect(inspData.diagnostic.details.reason).toBe("QFORM_SFORM_CONFLICT")

    // 6. Reject conflicting qform/sform volume
    await expect(
      project.importNiftiVolume({
        source: { kind: "path", path: fixtures.volConflictPath },
        idempotencyKey: "neg-conflict-vol",
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: { reason: "QFORM_SFORM_CONFLICT" },
    })

    // 7. Reject unknown spatial unit volume
    await expect(
      project.importNiftiVolume({
        source: { kind: "path", path: fixtures.volUnknownUnitPath },
        idempotencyKey: "neg-unknown-unit",
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: { reason: "UNKNOWN_SPATIAL_UNIT" },
    })

    // 8. Reject same-shape uncalibrated mask (qform=0, sform=0)
    await expect(
      project.importNiftiMask({
        referenceVolume: canonicalVolRef,
        source: { kind: "path", path: fixtures.maskUncalPath },
        segments: [{ segmentId: "uncal", label: "Uncalibrated" }],
        idempotencyKey: "neg-uncal-mask",
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: {
        reason: "MASK_MISSING_SPATIAL_CALIBRATION",
        sameDimensionsAsReference: true,
      },
    })

    // 9. Reject same-shape X-flipped mask with explicit resampling guidance
    let flipMaskErr: MedicalSpatialApiError | null = null
    try {
      await project.importNiftiMask({
        referenceVolume: canonicalVolRef,
        source: { kind: "path", path: fixtures.maskFlipMismatchPath },
        segments: [{ segmentId: "flip-mismatch", label: "Flipped" }],
        idempotencyKey: "neg-flip-mask",
      })
    } catch (err) {
      flipMaskErr = err as MedicalSpatialApiError
    }
    expect(flipMaskErr).toBeInstanceOf(MedicalSpatialApiError)
    expect(flipMaskErr?.code).toBe("SPATIAL_MISMATCH")
    expect(flipMaskErr?.details?.reason).toBe("SAME_SHAPE_SPATIAL_MISMATCH")
    expect(flipMaskErr?.details?.flippedAxes).toEqual(["X"])
    expect(flipMaskErr?.details?.requiresExplicitResamplingRevision).toBe(true)
    expect(containsLocalFilesystemPath(flipMaskErr?.message ?? "")).toBe(false)

    // 10. Reject unauthorized path outside allowedImportRoots -> 403 PERMISSION_DENIED
    await expect(
      project.importNiftiVolume({
        source: { kind: "path", path: join(outsideRoot, "escape.nii.gz") },
        idempotencyKey: "neg-unauth-path",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Verify project state is 100% unchanged after all rejections!
    const afterRejectInspect = await project.inspect()
    const afterRejectSnapshot = afterRejectInspect.artifacts.map((a) => ({
      ref: a.pinnedRef,
      sha: a.latestContentSha256,
    }))
    expect(afterRejectSnapshot).toEqual(beforeSnapshot)
    expect(
      mountedStore.getRevision({ id: "vol-preexisting", revision: 1 })
        ?.contentSha256,
    ).toBe(baselineSeed.revision.contentSha256)

    // 11. Wipe derived cache, stop service, restart on 44602, and verify offline reproducibility!
    rmSync(join(wsDir, "cache", "derived"), { recursive: true, force: true })
    await svc1.stop()
    runningServices.pop()

    const token2Str = "ms14_cli_token_restarted_002"
    const svc2 = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms14-e2e",
      hostName: "ms14-test-restart",
      port: 44602,
      persistentWorker: false,
      allowedImportRoots: [fixturesRoot],
      initialCredentials: [
        {
          token: token2Str,
          principal: {
            actorId: "researcher-ms14",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms14-e2e"],
            allowedProjects: ["ws-ms14-e2e:*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc2)

    const client2 = createClient({
      baseUrl: svc2.baseUrl,
      token: token2Str,
      workspaceId: "ws-ms14-e2e",
    })
    const proj2 = client2.projects.open("proj-nifti")
    const restartedVolDetail = await proj2.artifacts.getRevision(
      canonicalVolRef.id,
      canonicalVolRef.revision,
    )
    expect(NiftiVolumePayloadSchema.parse(restartedVolDetail.revision.payload).localFrameId).toBe(
      volJobData.localFrameId,
    )

    const restartedSlice = await proj2.volumes.readAxialSlice(
      canonicalVolRef.id,
      canonicalVolRef.revision,
      sz,
    )
    expect(restartedSlice.samplePoint(sx, sy)).toEqual(canonPt)

    // CLI volume slice on restarted service
    const cliSlice = await runCliJson([
      "volume",
      "slice",
      "--url",
      svc2.baseUrl,
      "--token",
      token2Str,
      "--workspace",
      "ws-ms14-e2e",
      "--project",
      "proj-nifti",
      "--volume",
      `${canonicalVolRef.id}@${canonicalVolRef.revision}`,
      "--index",
      String(sz),
      "--sample-xy",
      `${sx},${sy}`,
      "--json",
    ])
    expect(cliSlice.exitCode).toBe(0)
    const cliSample = (cliSlice.json as { data: { sample: { rawValue: number; hu: number; worldLPS: [number, number, number] } } }).data.sample
    expect(cliSample.rawValue).toBe(fixtures.expectedRawValue)
    expect(cliSample.hu).toBeCloseTo(fixtures.expectedScaledValue, 4)
    for (let axis = 0; axis < 3; axis += 1) {
      expect(Math.abs(cliSample.worldLPS[axis] - fixtures.expectedWorldLPS[axis])).toBeLessThanOrEqual(1e-4)
    }
  }, 120_000)
})

import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  SERVICE_PERMISSIONS,
  SpatialCompareGridsOutputSchema,
  SpatialResampleOutputSchema,
  SpatialTransformPointOutputSchema,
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

function hasLeakedPathInJson(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInJson(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInJson(entry),
    )
  }
  return false
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        env: { ...process.env, ...(env ?? {}) },
      },
    )
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }
  }
}

function generateSameShapeWrongSpaceNiftiFixtures(outDir: string): {
  sourceVolPath: string
  targetVolPath: string
  sourceMaskDir: string
} {
  mkdirSync(outDir, { recursive: true })
  const sourceMaskDir = join(outDir, "masks")
  mkdirSync(sourceMaskDir, { recursive: true })

  const pyScript = `
import pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"

# BOTH volumes have identical shape 16 x 14 x 12 (same shape, DIFFERENT physical space!)
# Source: anisotropic 0.5 x 0.75 x 2.0 mm, origin (-10, 20, -30)
src_spacing = (0.5, 0.75, 2.0)
src_origin = (-10.0, 20.0, -30.0)
direction = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

def write_nii(arr_zyx, path, spacing, origin):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(spacing)
    img.SetOrigin(origin)
    img.SetDirection(direction)
    sitk.WriteImage(img, str(path))

ct_src = np.full((12, 14, 16), -1000, dtype=np.int16)
ct_src[2:8, 3:11, 4:14] = 80
write_nii(ct_src, out_dir / "source_ct.nii.gz", src_spacing, src_origin)

# Segment 1: Liver 10x8x6 = 480 voxels -> 360.0 mm^3 / 0.36 mL
m1 = np.zeros((12, 14, 16), dtype=np.uint8)
m1[2:8, 3:11, 4:14] = 1
write_nii(m1, mask_dir / "liver.nii.gz", src_spacing, src_origin)

# Segment 2: Overlapping Tumor inside Liver (z=3:7, y=4:9, x=5:11 -> 120 voxels)
m2 = np.zeros((12, 14, 16), dtype=np.uint8)
m2[3:7, 4:9, 5:11] = 1
write_nii(m2, mask_dir / "tumor.nii.gz", src_spacing, src_origin)

# Segment 3: Empty segment
m3 = np.zeros((12, 14, 16), dtype=np.uint8)
write_nii(m3, mask_dir / "empty.nii.gz", src_spacing, src_origin)

# Target: SAME shape 16 x 14 x 12, isotropic 1.0 x 1.0 x 1.0 mm, shifted origin (-12, 18, -28)
tgt_spacing = (1.0, 1.0, 1.0)
tgt_origin = (-12.0, 18.0, -28.0)
ct_tgt = np.full((12, 14, 16), -900, dtype=np.int16)
ct_tgt[2:10, 4:12, 2:12] = 60
write_nii(ct_tgt, out_dir / "target_ct.nii.gz", tgt_spacing, tgt_origin)
`
  execFileSync(resolveVenvPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })
  return {
    sourceVolPath: join(outDir, "source_ct.nii.gz"),
    targetVolPath: join(outDir, "target_ct.nii.gz"),
    sourceMaskDir,
  }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    try {
      await svc.stop()
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-48 spatial.compareGrids, spatial.transformPoint & spatial.resample E2E", () => {
  async function startService(options: {
    wsDir: string
    workspaceId: string
    allowedImportRoots: string[]
  }) {
    const svc = await ensureWorkspaceService({
      workspaceDir: options.wsDir,
      workspaceId: options.workspaceId,
      hostName: "ms48-e2e-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: options.allowedImportRoots,
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-ms48",
            principalKind: "cli",
            allowedWorkspaces: [options.workspaceId],
            allowedProjects: ["proj-ms48"],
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
        {
          principal: {
            actorId: "viewer-ms48",
            principalKind: "cli",
            allowedWorkspaces: [options.workspaceId],
            allowedProjects: ["proj-ms48"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
      ],
    })
    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service.")
    }
    runningServices.push(svc)

    const store = svc.workspaceRegistry.getMountedWorkspace(
      options.workspaceId,
    ).store
    store.createProject({ projectId: "proj-ms48", name: "MS-48 Spatial Transform" })

    return {
      svc,
      store,
      baseUrl: svc.baseUrl,
      writerToken: svc.issuedCredentials[0].token,
      readerToken: svc.issuedCredentials[1].token,
    }
  }

  it("executes full same-shape-wrong-space rejection -> compareGrids -> transformPoint -> explicit resample -> recompute across HTTP, SDK & CLI", async () => {
    const wsDir = makeTempDir("ms48-ws-")
    const fixtureDir = makeTempDir("ms48-fix-")
    const { sourceVolPath, targetVolPath, sourceMaskDir } =
      generateSameShapeWrongSpaceNiftiFixtures(fixtureDir)

    const { baseUrl, writerToken, readerToken } = await startService({
      wsDir,
      workspaceId: "ws-ms48-e2e",
      allowedImportRoots: [fixtureDir],
    })

    const writerClient = createClient({
      baseUrl,
      token: writerToken,
      workspaceId: "ws-ms48-e2e",
      projectId: "proj-ms48",
    })
    const writerProj = writerClient.projects.open("proj-ms48")

    const readerClient = createClient({
      baseUrl,
      token: readerToken,
      workspaceId: "ws-ms48-e2e",
      projectId: "proj-ms48",
    })
    const readerProj = readerClient.projects.open("proj-ms48")

    // Import source volume (16x14x12, 0.5x0.75x2.0 mm), source overlapping mask, and target volume (16x14x12, 1x1x1 mm)
    const srcVolRes = await writerProj.nifti.importVolume({
      source: { kind: "path", path: sourceVolPath },
      intensityUnit: "HU",
      idempotencyKey: "ms48-imp-src-vol",
    })
    const tgtVolRes = await writerProj.nifti.importVolume({
      source: { kind: "path", path: targetVolPath },
      intensityUnit: "HU",
      idempotencyKey: "ms48-imp-tgt-vol",
    })
    const srcSegRes = await writerProj.nifti.importMask({
      referenceVolume: srcVolRes.volume,
      source: { kind: "path", path: sourceMaskDir },
      segments: [
        { segmentId: "seg-1-liver", label: "Liver", fileName: "liver.nii.gz" },
        { segmentId: "seg-2-tumor", label: "Tumor", fileName: "tumor.nii.gz" },
        { segmentId: "seg-3-empty", label: "Empty", fileName: "empty.nii.gz" },
      ],
      idempotencyKey: "ms48-imp-src-seg",
    })

    const srcVolRef = srcVolRes.volume
    const tgtVolRef = tgtVolRes.volume
    const srcSegRef = srcSegRes.segmentation

    // 1. Same-shape-wrong-space grid-level overlay MUST be rejected with SPATIAL_MISMATCH!
    let overlayErr: unknown = null
    try {
      await readerProj.observations.overlay({
        volume: tgtVolRef,
        segmentation: srcSegRef,
        sliceIndex: 4,
      })
    } catch (err) {
      overlayErr = err
    }
    expect(overlayErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((overlayErr as MedicalSpatialApiError).code).toBe("SPATIAL_MISMATCH")

    // 2. spatial.compareGrids explains the exact mismatch (SDK + CLI parity!)
    const cmpSdk = await readerProj.spatial.compareGrids({
      source: srcSegRef,
      target: tgtVolRef,
    })
    expect(cmpSdk.sameDimensions).toBe(true)
    expect(cmpSdk.sameVoxelToWorld).toBe(false)
    expect(cmpSdk.requiresResample).toBe(true)
    expect(cmpSdk.requiresExplicitFrameTransform).toBe(true)
    expect(cmpSdk.originDeltaMm).toBeGreaterThan(0)
    expect(cmpSdk.maxCornerDeltaMm).toBeGreaterThan(0)
    expect(cmpSdk.spacingRatioXYZ[0]).toBeCloseTo(2.0, 5)
    expect(hasLeakedPathInJson(cmpSdk)).toBe(false)

    const cliEnv = {
      MS_SERVICE_URL: baseUrl,
      MS_TOKEN: writerToken,
      MS_WORKSPACE_ID: "ws-ms48-e2e",
      MS_PROJECT_ID: "proj-ms48",
    }
    const cmpCli = await runCliSubprocess(
      [
        "spatial",
        "compare-grids",
        "--source",
        `${srcSegRef.id}@${srcSegRef.revision}`,
        "--target",
        `${tgtVolRef.id}@${tgtVolRef.revision}`,
        "--json",
      ],
      cliEnv,
    )
    expect(cmpCli.exitCode).toBe(0)
    const cmpCliJson = JSON.parse(cmpCli.stdout) as { ok: boolean; data: unknown }
    expect(cmpCliJson.ok).toBe(true)
    expect(SpatialCompareGridsOutputSchema.parse(cmpCliJson.data)).toEqual(cmpSdk)

    // 3. spatial.transformPoint: reject missing cross-frame transform, then run T2 Slicer chain via SDK & CLI!
    await expect(
      readerProj.spatial.transformPoint({
        points: [[-2, -3, 4]],
        sourceArtifact: srcSegRef,
        targetArtifact: tgtVolRef,
        transforms: [],
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

    const tTranslate = [1, 0, 0, -10, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    const tRotZ90 = [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

    const txSdk = await readerProj.spatial.transformPoint({
      points: [
        [-2, -3, 4],
        [-5, -7, 4],
      ],
      sourceFrameId: "frame-local",
      targetFrameId: "frame-world",
      direction: "source-to-target",
      transforms: [
        { kind: "affine4x4", name: "translate-ras-x-10", matrix: tTranslate, orderIndex: 0 },
        { kind: "affine4x4", name: "rotate-z-90", matrix: tRotZ90, orderIndex: 1 },
      ],
    })
    expect(txSdk.transformedPoints[0][0]).toBeCloseTo(3, 6)
    expect(txSdk.transformedPoints[0][1]).toBeCloseTo(-12, 6)
    expect(txSdk.transformedPoints[0][2]).toBeCloseTo(4, 6)
    expect(txSdk.transformedPoints[1][0]).toBeCloseTo(7, 6)
    expect(txSdk.transformedPoints[1][1]).toBeCloseTo(-15, 6)
    expect(txSdk.inverseVerified).toBe(true)
    expect(txSdk.maxInverseErrorMm).toBeLessThanOrEqual(1e-6)
    expect(hasLeakedPathInJson(txSdk)).toBe(false)

    // Verify interactive worker pool did NOT load SimpleITK or VTK during transformPoint!
    const healthAfterTx = await writerClient.health()
    expect(healthAfterTx.data.worker.loadedHeavyModules ?? []).toEqual([])

    const txCli = await runCliSubprocess(
      [
        "spatial",
        "transform-point",
        "--source-frame",
        "frame-local",
        "--target-frame",
        "frame-world",
        "--points",
        "-2,-3,4;-5,-7,4",
        "--direction",
        "source-to-target",
        "--matrix",
        tTranslate.join(","),
        "--matrix",
        tRotZ90.join(","),
        "--json",
      ],
      cliEnv,
    )
    expect(txCli.exitCode).toBe(0)
    const txCliOut = SpatialTransformPointOutputSchema.parse(
      (JSON.parse(txCli.stdout) as { data: unknown }).data,
    )
    expect(txCliOut.transformedPoints).toEqual(txSdk.transformedPoints)

    // 4. Read-only user rejected 403 on spatial.resample
    const identity4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    await expect(
      readerProj.spatial.resample({
        source: srcSegRef,
        targetGridArtifact: tgtVolRef,
        interpolation: "nearest",
        transform: {
          direction: "source-to-target",
          transforms: [{ kind: "affine4x4", matrix: identity4 }],
        },
        idempotencyKey: "ms48-ro-reject",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // 5. Reject missing cross-frame transform & reject linear interpolation on binary mask!
    await expect(
      writerProj.spatial.resample({
        source: srcSegRef,
        targetGridArtifact: tgtVolRef,
        interpolation: "nearest",
        idempotencyKey: "ms48-no-tx",
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

    await expect(
      writerProj.spatial.resample({
        source: srcSegRef,
        targetGridArtifact: tgtVolRef,
        interpolation: "linear",
        transform: {
          direction: "source-to-target",
          transforms: [{ kind: "affine4x4", matrix: identity4 }],
        },
        idempotencyKey: "ms48-linear-mask",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // 6. Explicitly resample overlapping binary segmentation onto targetVol grid -> NEW immutable revision!
    const segHandle = await writerProj.spatial.resample({
      source: srcSegRef,
      targetGridArtifact: tgtVolRef,
      interpolation: "nearest",
      outsideValue: 0,
      transform: {
        direction: "source-to-target",
        transforms: [{ kind: "affine4x4", name: "declared-lps-alignment", matrix: identity4 }],
      },
      idempotencyKey: "ms48-res-seg-1",
    })
    const resampledSeg = await segHandle.waitForResult()
    expect(resampledSeg.outputKind).toBe("segmentation")
    expect(resampledSeg.artifact.id).not.toBe(srcSegRef.id)
    expect(resampledSeg.segmentationSummary?.approvedHead).toBeNull()
    expect(resampledSeg.segmentationSummary?.segmentCount).toBe(3)
    expect(
      resampledSeg.segmentationSummary?.segments.map((s) => s.segmentId),
    ).toEqual(["seg-1-liver", "seg-2-tumor", "seg-3-empty"])
    expect(resampledSeg.segmentationSummary?.segments[2].voxelCount).toBe(0)
    const liverTumorOverlap =
      resampledSeg.segmentationSummary?.overlapSummary.find(
        (ov) =>
          ov.segmentIds[0] === "seg-1-liver" && ov.segmentIds[1] === "seg-2-tumor",
      )
    expect(liverTumorOverlap?.overlapVoxelCount).toBeGreaterThan(0)
    expect(hasLeakedPathInJson(resampledSeg.output)).toBe(false)

    // 7. Grid-level compareGrids, segmentation.overlay, and spatial.volume ALL succeed on resampled revision!
    const cmpAfter = await readerProj.spatial.compareGrids({
      source: resampledSeg.artifact,
      target: tgtVolRef,
    })
    expect(cmpAfter.relation).toBe("same-grid")
    expect(cmpAfter.requiresResample).toBe(false)

    const overlayAfter = await readerProj.observations.overlay({
      volume: tgtVolRef,
      segmentation: resampledSeg.artifact,
      sliceIndex: 4,
    })
    expect(overlayAfter.widthPx).toBeGreaterThan(0)
    expect(overlayAfter.overlapPixelCount).toBeGreaterThan(0)

    const volAfterResample = await (
      await writerProj.spatial.volume({
        segmentation: resampledSeg.artifact,
        idempotencyKey: "ms48-vol-resampled",
      })
    ).waitForResult()
    expect(volAfterResample.segments[0].voxelCount).toBe(
      resampledSeg.segmentationSummary?.segments[0].voxelCount,
    )
    expect(volAfterResample.segments[1].voxelCount).toBe(
      resampledSeg.segmentationSummary?.segments[1].voxelCount,
    )

    // 8. Original source segmentation revision remains 100% intact & queryable!
    const origSegVol = await (
      await writerProj.spatial.volume({
        segmentation: srcSegRef,
        idempotencyKey: "ms48-vol-orig",
      })
    ).waitForResult()
    expect(origSegVol.segments[0].voxelCount).toBe(480)
    expect(origSegVol.segments[0].volumeMm3).toBeCloseTo(360.0, 5)
    expect(origSegVol.segments[1].voxelCount).toBe(120)

    // 9. Resample continuous CT volume via CLI (`medical spatial resample ... --json`)!
    const cliResVol = await runCliSubprocess(
      [
        "spatial",
        "resample",
        "--source",
        `${srcVolRef.id}@${srcVolRef.revision}`,
        "--target-grid",
        `${tgtVolRef.id}@${tgtVolRef.revision}`,
        "--interpolation",
        "linear",
        "--outside-value",
        "-1024",
        "--direction",
        "source-to-target",
        "--matrix",
        identity4.join(","),
        "--idempotency-key",
        "ms48-cli-res-vol",
        "--json",
      ],
      cliEnv,
    )
    expect(cliResVol.exitCode).toBe(0)
    const cliResJson = JSON.parse(cliResVol.stdout) as {
      ok: boolean
      data: { result: unknown }
    }
    expect(cliResJson.ok).toBe(true)
    const resVolOut = SpatialResampleOutputSchema.parse(cliResJson.data.result)
    expect(resVolOut.outputKind).toBe("volume")
    expect(resVolOut.interpolation).toBe("linear")
    expect(resVolOut.outsideValue).toBe(-1024)
    expect(resVolOut.volumeSummary?.outsideVoxelCount).toBeGreaterThan(0)
    expect(hasLeakedPathInJson(resVolOut)).toBe(false)

    // Confirm headless image.slice succeeds on the newly published resampled volume!
    const sliceRes = await readerProj.observations.slice({
      volume: resVolOut.output,
      plane: "axial",
      sliceIndex: 4,
    })
    expect(sliceRes.widthPx).toBeGreaterThan(0)
  }, 120_000)
})

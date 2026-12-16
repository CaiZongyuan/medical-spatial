import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  JobRecordSchema,
  SERVICE_PERMISSIONS,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
  SPLIT_CLINICAL_DISCLAIMER,
  SPLIT_GEOMETRIC_RATIO_SCOPE,
  SpatialSplitByPlaneOutputSchema,
  SplitByPlaneMeasurementPayloadSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  type OwnedWorkspaceService,
  ensureWorkspaceService,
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

function findLocalTciaCrlmPaths(): {
  ctDir: string
  segFile: string
  scratchDir: string
} | null {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data"),
  ]
  for (const dataRoot of candidates) {
    const ctDir = resolve(dataRoot, "tcia-crlm", "ct")
    const segDir = resolve(dataRoot, "tcia-crlm", "seg")
    if (!existsSync(ctDir) || !existsSync(segDir)) continue
    const segFiles = readdirSync(segDir).filter((f) =>
      f.toLowerCase().endsWith(".dcm"),
    )
    if (segFiles.length === 0) continue
    return {
      ctDir,
      segFile: resolve(segDir, segFiles[0]),
      scratchDir: resolve(REPO_ROOT, ".scratch", "ms-51"),
    }
  }
  return null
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
        timeout: 120_000,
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

function generateMs51PhantomFixtures(outDir: string): {
  anisoVolumePath: string
  anisoMaskDir: string
  obliqueVolumePath: string
  obliqueMaskDir: string
} {
  mkdirSync(outDir, { recursive: true })
  const anisoMaskDir = join(outDir, "aniso-masks")
  const obliqueMaskDir = join(outDir, "oblique-masks")
  mkdirSync(anisoMaskDir, { recursive: true })
  mkdirSync(obliqueMaskDir, { recursive: true })

  const pyScript = `
import math, pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
aniso_dir = out_dir / "aniso-masks"
oblique_dir = out_dir / "oblique-masks"

# 1. Anisotropic axis-aligned grid: 14 x 12 x 10, spacing (0.5, 0.75, 2.0) mm -> voxelVol = 0.75 mm^3
aniso_spacing = (0.5, 0.75, 2.0)
aniso_origin = (-10.0, -20.0, 4.0)
aniso_dir_mat = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

def write_nii(arr_zyx, path, org, sp, dmat):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(sp)
    img.SetOrigin(org)
    img.SetDirection(dmat)
    sitk.WriteImage(img, str(path))

ct_aniso = np.full((10, 12, 14), -1000, dtype=np.int16)
ct_aniso[2:8, 2:10, 2:12] = 65
write_nii(ct_aniso, out_dir / "aniso_ct.nii.gz", aniso_origin, aniso_spacing, aniso_dir_mat)

# Solid box: x in [2,10) (8), y in [2,10) (8), z in [2,8) (6) -> 384 voxels = 288.0 mm^3
m_box = np.zeros((10, 12, 14), dtype=np.uint8)
m_box[2:8, 2:10, 2:10] = 1
write_nii(m_box, aniso_dir / "box.nii.gz", aniso_origin, aniso_spacing, aniso_dir_mat)

# Empty object: 0 voxels
m_empty = np.zeros((10, 12, 14), dtype=np.uint8)
write_nii(m_empty, aniso_dir / "empty.nii.gz", aniso_origin, aniso_spacing, aniso_dir_mat)

# 2. Oblique 30-deg rotated anisotropic grid: 12 x 10 x 8, spacing (0.5, 0.75, 2.0) mm
rad = math.radians(30.0)
c, s = math.cos(rad), math.sin(rad)
oblique_dir_mat = (c, -s, 0.0, s, c, 0.0, 0.0, 0.0, 1.0)
oblique_origin = (-12.5, 8.25, -4.0)
ct_oblique = np.full((8, 10, 12), -1000, dtype=np.int16)
ct_oblique[1:7, 1:9, 2:10] = 50
write_nii(ct_oblique, out_dir / "oblique_ct.nii.gz", oblique_origin, aniso_spacing, oblique_dir_mat)

m_oblique = np.zeros((8, 10, 12), dtype=np.uint8)
m_oblique[1:7, 1:9, 2:10] = 1  # 6*8*8 = 384 voxels = 288.0 mm^3
write_nii(m_oblique, oblique_dir / "oblique_box.nii.gz", oblique_origin, aniso_spacing, oblique_dir_mat)
`
  execFileSync(resolveVenvPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })

  return {
    anisoVolumePath: join(outDir, "aniso_ct.nii.gz"),
    anisoMaskDir,
    obliqueVolumePath: join(outDir, "oblique_ct.nii.gz"),
    obliqueMaskDir,
  }
}

describe("MS-51 spatial.splitByPlane End-to-End API, SDK, CLI & Real CRLM-CT-1005 Parity", () => {
  afterEach(async () => {
    while (runningServices.length > 0) {
      await runningServices.pop()?.stop()
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  async function startService(allowedImportRoots: string[]) {
    const wsRoot = makeTempDir("ms51-ws-")
    const writerToken = "ms51-writer-token"
    const svc = await ensureWorkspaceService({
      workspaceId: "ws-ms51-api",
      workspaceDir: wsRoot,
      hostName: "ms51-e2e-host",
      mode: "standalone",
      port: 0,
      allowedImportRoots,
      persistentWorker: true,
      initialCredentials: [
        {
          principal: {
            schemaVersion: 1,
            actorId: "researcher-ms51",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms51-api"],
            allowedProjects: ["*"],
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
          token: writerToken,
        },
      ],
    })
    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service.")
    }
    runningServices.push(svc)
    const client = createClient({
      baseUrl: svc.baseUrl,
      token: writerToken,
      workspaceId: "ws-ms51-api",
    })
    const createdProj = await client.projects.create({
      name: "MS-51 Split By Plane Project",
      idempotencyKey: "proj-ms51-create",
    })
    const projectId = createdProj.project.projectId
    const project = client.projects.open(projectId)
    return {
      svc,
      client,
      project,
      projectId,
      token: writerToken,
      baseUrl: svc.baseUrl,
    }
  }

  it("verifies all AC1/AC2/AC3 synthetic cases, union/intersect/volume/reconstruct parity, draft mode, CLI & error codes", async () => {
    const fixtureDir = makeTempDir("ms51-fixtures-")
    const fixtures = generateMs51PhantomFixtures(fixtureDir)
    const { client, project, projectId, baseUrl, token } = await startService([
      fixtureDir,
    ])
    const cliEnv = {
      MS_SERVICE_URL: baseUrl,
      MS_TOKEN: token,
      MS_WORKSPACE_ID: "ws-ms51-api",
      MS_PROJECT_ID: projectId,
    }

    // 1. Operations discovery via CLI
    const descCli = await runCliSubprocess(
      ["operations", "describe", "spatial.splitByPlane", "--json"],
      cliEnv,
    )
    expect(descCli.exitCode).toBe(0)
    const descJson = JSON.parse(descCli.stdout)
    expect(descJson.ok).toBe(true)
    expect(descJson.data.id).toBe("spatial.splitByPlane")
    expect(descJson.data.mode).toBe("job")
    expect(hasLeakedPathInJson(descJson)).toBe(false)

    // 2. Import anisotropic CT + masks (box + empty) and oblique CT + mask
    const anisoVol = await project.nifti.importVolume({
      source: { kind: "path", path: fixtures.anisoVolumePath },
      idempotencyKey: "imp-aniso-vol",
    })

    const anisoSeg = await project.nifti.importMask({
      referenceVolume: anisoVol.volume,
      source: { kind: "path", path: fixtures.anisoMaskDir },
      segments: [
        { segmentId: "seg-1-box", label: "Box", fileName: "box.nii.gz" },
        { segmentId: "seg-2-empty", label: "Empty", fileName: "empty.nii.gz" },
      ],
      idempotencyKey: "imp-aniso-seg",
    })
    const anisoInspected = await project.segmentations.inspect(
      anisoSeg.segmentation.id,
      anisoSeg.segmentation.revision,
    )
    const anisoFrameId = anisoInspected.regularGrid.spatial.frameId

    const obliqueVol = await project.nifti.importVolume({
      source: { kind: "path", path: fixtures.obliqueVolumePath },
      idempotencyKey: "imp-oblique-vol",
    })

    const obliqueSeg = await project.nifti.importMask({
      referenceVolume: obliqueVol.volume,
      source: { kind: "path", path: fixtures.obliqueMaskDir },
      segments: [
        {
          segmentId: "seg-1-oblique",
          label: "ObliqueBox",
          fileName: "oblique_box.nii.gz",
        },
      ],
      idempotencyKey: "imp-oblique-seg",
    })

    // 3. AC2 Case 1: Plane through center via CLI (`medical spatial split-by-plane --json`)
    // Box x in [2..9] with origin -10.0, sx=0.5 -> x LPS in [-9.0, -5.5]; midpoint x = -7.25 (between x=5 at -7.5 and x=6 at -7.0)
    const centerCli = await runCliSubprocess(
      [
        "spatial",
        "split-by-plane",
        "--segmentation",
        `${anisoSeg.segmentation.id}@${anisoSeg.segmentation.revision}`,
        "--segment",
        "seg-1-box",
        "--origin",
        "-7.25,-17.0,12.0",
        "--normal",
        "1,0,0",
        "--frame-id",
        anisoFrameId,
        "--positive-label",
        "Box_Right",
        "--negative-label",
        "Box_Left",
        "--idempotency-key",
        "cli-center-split-1",
        "--json",
      ],
      cliEnv,
    )
    expect(centerCli.exitCode).toBe(0)
    const centerCliBody = JSON.parse(centerCli.stdout)
    expect(centerCliBody.ok).toBe(true)
    expect(hasLeakedPathInJson(centerCliBody)).toBe(false)
    const centerJob = JobRecordSchema.parse(centerCliBody.data)
    const centerOut = SpatialSplitByPlaneOutputSchema.parse(centerJob.result)

    expect(centerOut.algorithmId).toBe(SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID)
    expect(centerOut.algorithmVersion).toBe(SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION)
    expect(centerOut.semantics.displayClipPlaneUsed).toBe(false)
    expect(centerOut.conservation.sourceVoxelCount).toBe(384)
    expect(centerOut.conservation.positiveVoxelCount).toBe(192)
    expect(centerOut.conservation.negativeVoxelCount).toBe(192)
    expect(centerOut.conservation.onPlaneVoxelCount).toBe(0)
    expect(centerOut.conservation.intersectionVoxelCount).toBe(0)
    expect(centerOut.conservation.voxelSumEqualsSource).toBe(true)
    expect(centerOut.conservation.unionEqualsSource).toBe(true)
    expect(centerOut.conservation.sourceVolumeMm3).toBeCloseTo(288.0, 6)
    expect(centerOut.conservation.positiveVolumeMm3).toBeCloseTo(144.0, 6)
    expect(centerOut.conservation.negativeVolumeMm3).toBeCloseTo(144.0, 6)
    expect(centerOut.conservation.geometricRatioScope).toBe(SPLIT_GEOMETRIC_RATIO_SCOPE)
    expect(centerOut.conservation.clinicalDisclaimer).toBe(SPLIT_CLINICAL_DISCLAIMER)

    // Verify independent downstream operations:
    // (a) segmentation.union(positive, negative) == source bit-for-bit!
    const unionRes = await (
      await project.segmentations.union({
        left: {
          segmentation: centerOut.positive.segmentation,
          segmentId: centerOut.positive.segmentId,
        },
        right: {
          segmentation: centerOut.negative.segmentation,
          segmentId: centerOut.negative.segmentId,
        },
        idempotencyKey: "verify-center-union",
      })
    ).waitForResult()
    expect(unionRes.resultVoxelCount).toBe(384)
    expect(unionRes.resultLogicalMaskSha256).toBe(centerOut.source.logicalMaskSha256)

    // (b) segmentation.intersect(positive, negative) == empty (0 voxels)!
    const interRes = await (
      await project.segmentations.intersect({
        left: {
          segmentation: centerOut.positive.segmentation,
          segmentId: centerOut.positive.segmentId,
        },
        right: {
          segmentation: centerOut.negative.segmentation,
          segmentId: centerOut.negative.segmentId,
        },
        idempotencyKey: "verify-center-intersect",
      })
    ).waitForResult()
    expect(interRes.resultVoxelCount).toBe(0)
    expect(interRes.isEmpty).toBe(true)

    // (c) spatial.volume independently confirms both halves' volumes!
    const volRes = await (
      await project.spatial.volume({
        segmentation: centerOut.segmentation,
        idempotencyKey: "verify-center-volume",
      })
    ).waitForResult()
    const posVolEntry = volRes.segments.find(
      (s) => s.segmentId === centerOut.positive.segmentId,
    )!
    const negVolEntry = volRes.segments.find(
      (s) => s.segmentId === centerOut.negative.segmentId,
    )!
    expect(posVolEntry.voxelCount).toBe(192)
    expect(posVolEntry.volumeMm3).toBeCloseTo(centerOut.positive.volumeMm3, 6)
    expect(negVolEntry.voxelCount).toBe(192)
    expect(negVolEntry.volumeMm3).toBeCloseTo(centerOut.negative.volumeMm3, 6)

    // (d) spatial.reconstruct succeeds on both halves
    const recPos = await (
      await project.spatial.reconstruct({
        segmentation: centerOut.positive.segmentation,
        segmentId: centerOut.positive.segmentId,
        idempotencyKey: "verify-center-rec-pos",
      })
    ).waitForResult()
    const recNeg = await (
      await project.spatial.reconstruct({
        segmentation: centerOut.negative.segmentation,
        segmentId: centerOut.negative.segmentId,
        idempotencyKey: "verify-center-rec-neg",
      })
    ).waitForResult()
    expect(recPos.triangleCount).toBeGreaterThan(0)
    expect(recNeg.triangleCount).toBeGreaterThan(0)

    // (e) artifacts.getRevision on measurement artifact links source + output segmentation
    const measRev = await project.artifacts.getRevision(
      centerOut.measurement.id,
      centerOut.measurement.revision,
    )
    const measPayload = SplitByPlaneMeasurementPayloadSchema.parse(
      measRev.revision.payload,
    )
    expect(measPayload.outputSegmentation).toEqual(centerOut.segmentation)
    expect(measPayload.operationId).toBe("spatial.splitByPlane")
    expect(measPayload.operationVersion).toBe("1.0.0")
    expect(measRev.revision.provenance.operationId).toMatch(/^op-/)
    expect(measRev.revision.provenance.operationVersion).toBe("1.0.0")

    // 4. AC2 Case 2: Tangent / grazing edge (x = -9.0 passes directly through x=2 face = 48 voxels)
    const tangentPos = await project.splitByPlane({
      segmentation: anisoSeg.segmentation,
      segmentId: "seg-1-box",
      planeOriginLPS: [-9.0, -17.0, 12.0],
      planeNormalLPS: [-1, 0, 0],
      onPlaneSide: "positive",
      idempotencyKey: "tangent-pos",
    })
    expect(tangentPos.conservation.onPlaneVoxelCount).toBe(48)
    expect(tangentPos.positive.voxelCount).toBe(48)
    expect(tangentPos.negative.voxelCount).toBe(336)
    expect(tangentPos.conservation.unionEqualsSource).toBe(true)

    const tangentNeg = await project.splitByPlane({
      segmentation: anisoSeg.segmentation,
      segmentId: "seg-1-box",
      planeOriginLPS: [-9.0, -17.0, 12.0],
      planeNormalLPS: [-1, 0, 0],
      onPlaneSide: "negative",
      idempotencyKey: "tangent-neg",
    })
    expect(tangentNeg.conservation.onPlaneVoxelCount).toBe(48)
    expect(tangentNeg.positive.voxelCount).toBe(0)
    expect(tangentNeg.positive.isEmpty).toBe(true)
    expect(tangentNeg.negative.voxelCount).toBe(384)
    expect(tangentNeg.negative.logicalMaskSha256).toBe(centerOut.source.logicalMaskSha256)

    // 5. AC2 Case 3: Normal reversal (off-plane exact swap)
    const reversedCenter = await project.splitByPlane({
      segmentation: anisoSeg.segmentation,
      segmentId: "seg-1-box",
      planeOriginLPS: [-7.25, -17.0, 12.0],
      planeNormalLPS: [-1, 0, 0],
      idempotencyKey: "center-reversed",
    })
    expect(reversedCenter.positive.logicalMaskSha256).toBe(
      centerOut.negative.logicalMaskSha256,
    )
    expect(reversedCenter.negative.logicalMaskSha256).toBe(
      centerOut.positive.logicalMaskSha256,
    )

    // 6. AC2 Case 4: Plane completely outside object
    const outsideRes = await project.splitByPlane({
      segmentation: anisoSeg.segmentation,
      segmentId: "seg-1-box",
      planeOriginLPS: [-100.0, 0.0, 0.0],
      planeNormalLPS: [1, 0, 0],
      idempotencyKey: "outside-all-pos",
    })
    expect(outsideRes.positive.voxelCount).toBe(384)
    expect(outsideRes.positive.logicalMaskSha256).toBe(centerOut.source.logicalMaskSha256)
    expect(outsideRes.negative.voxelCount).toBe(0)
    expect(outsideRes.negative.isEmpty).toBe(true)
    expect(outsideRes.conservation.positiveGeometricRatio).toBe(1)
    expect(outsideRes.conservation.negativeGeometricRatio).toBe(0)

    // 7. AC2 Case 5: Oblique rotated non-isotropic grid
    const invSqrt6 = 1 / Math.sqrt(6)
    const obliqueSplit = await project.splitByPlane({
      segmentation: obliqueSeg.segmentation,
      segmentId: "seg-1-oblique",
      planeOriginLPS: [-11.0, 12.0, 2.0],
      planeNormalLPS: [invSqrt6, 2 * invSqrt6, -invSqrt6],
      idempotencyKey: "oblique-split-1",
    })
    expect(obliqueSplit.positive.voxelCount).toBeGreaterThan(0)
    expect(obliqueSplit.negative.voxelCount).toBeGreaterThan(0)
    expect(
      obliqueSplit.positive.voxelCount + obliqueSplit.negative.voxelCount,
    ).toBe(384)
    expect(
      obliqueSplit.positive.volumeMm3 + obliqueSplit.negative.volumeMm3,
    ).toBeCloseTo(obliqueSplit.conservation.sourceVolumeMm3, 9)
    expect(obliqueSplit.conservation.volumeSumDeltaMm3).toBeLessThan(1e-9)
    expect(obliqueSplit.conservation.sourceVolumeMm3).toBeCloseTo(288.0, 4)
    expect(obliqueSplit.conservation.unionEqualsSource).toBe(true)

    // 8. AC2 Case 6: Empty source object
    const emptySplit = await project.splitByPlane({
      segmentation: anisoSeg.segmentation,
      segmentId: "seg-2-empty",
      planeOriginLPS: [0, 0, 0],
      planeNormalLPS: [0, 0, 1],
      idempotencyKey: "empty-split-1",
    })
    expect(emptySplit.conservation.sourceVoxelCount).toBe(0)
    expect(emptySplit.positive.isEmpty).toBe(true)
    expect(emptySplit.negative.isEmpty).toBe(true)
    expect(emptySplit.conservation.positiveGeometricRatio).toBeNull()
    expect(emptySplit.conservation.negativeGeometricRatio).toBeNull()
    expect(emptySplit.conservation.unionEqualsSource).toBe(true)

    // 9. Draft-segment mode + stale expectedHead conflict
    const createdDraft = await project.drafts.create({
      base: anisoSeg.segmentation,
      idempotencyKey: "draft-split-base",
    })
    const draftSplit = await project.splitByPlane({
      segmentation: anisoSeg.segmentation,
      segmentId: "seg-1-box",
      planeOriginLPS: [-7.25, -17.0, 12.0],
      planeNormalLPS: [1, 0, 0],
      outputMode: "draft-segment",
      draftId: createdDraft.draft.draftId,
      expectedHead: createdDraft.draft.head,
      positiveSegmentId: "seg-3-draft-pos",
      negativeSegmentId: "seg-4-draft-neg",
      idempotencyKey: "draft-split-1",
    })
    expect(draftSplit.outputMode).toBe("draft-segment")
    expect(draftSplit.draft?.head).toEqual({
      id: anisoSeg.segmentation.id,
      revision: 2,
    })

    // Re-running with stale expectedHead (rev 1) fails with REVISION_CONFLICT
    await expect(
      project.splitByPlane({
        segmentation: anisoSeg.segmentation,
        segmentId: "seg-1-box",
        planeOriginLPS: [-7.25, -17.0, 12.0],
        planeNormalLPS: [1, 0, 0],
        outputMode: "draft-segment",
        draftId: createdDraft.draft.draftId,
        expectedHead: createdDraft.draft.head,
        idempotencyKey: "draft-split-stale",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError &&
        err.code === "REVISION_CONFLICT",
    )

    // 10. Idempotency replay & IDEMPOTENCY_CONFLICT
    const replayHandle = await project.spatial.splitByPlane({
      segmentation: anisoSeg.segmentation,
      segmentId: "seg-1-box",
      planeOriginLPS: [-7.25, -17.0, 12.0],
      planeNormalLPS: [1, 0, 0],
      frameId: anisoFrameId,
      positiveSegmentLabel: "Box_Right",
      negativeSegmentLabel: "Box_Left",
      idempotencyKey: "cli-center-split-1",
    })
    expect(replayHandle.replayed).toBe(true)
    expect(replayHandle.jobId).toBe(centerJob.jobId)

    await expect(
      project.spatial.splitByPlane({
        segmentation: anisoSeg.segmentation,
        segmentId: "seg-1-box",
        planeOriginLPS: [-7.25, -17.0, 12.0],
        planeNormalLPS: [0, 1, 0], // different params with same key!
        idempotencyKey: "cli-center-split-1",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError &&
        err.code === "IDEMPOTENCY_CONFLICT",
    )

    // 11. AC3 CLI error codes & zero half-pair outputs for zero normal & frameId mismatch
    const beforeErrList = await project.artifacts.list()
    const zeroCli = await runCliSubprocess(
      [
        "spatial",
        "split-by-plane",
        "--segmentation",
        `${anisoSeg.segmentation.id}@${anisoSeg.segmentation.revision}`,
        "--segment",
        "seg-1-box",
        "--origin",
        "-7.25,-17.0,12.0",
        "--normal",
        "0,0,0",
        "--idempotency-key",
        "cli-err-zero",
        "--json",
      ],
      cliEnv,
    )
    expect(zeroCli.exitCode).toBe(2)
    const zeroErrBody = JSON.parse(zeroCli.stdout)
    expect(zeroErrBody.ok).toBe(false)
    expect(zeroErrBody.error.code).toBe("INVALID_ARGUMENT")
    expect(zeroErrBody.error.details.reason).toBe("ZERO_PLANE_NORMAL")
    expect(hasLeakedPathInJson(zeroErrBody)).toBe(false)

    const frameCli = await runCliSubprocess(
      [
        "spatial",
        "split-by-plane",
        "--segmentation",
        `${anisoSeg.segmentation.id}@${anisoSeg.segmentation.revision}`,
        "--segment",
        "seg-1-box",
        "--origin",
        "-7.25,-17.0,12.0",
        "--normal",
        "1,0,0",
        "--frame-id",
        "frame-mismatch-999",
        "--idempotency-key",
        "cli-err-frame",
        "--json",
      ],
      cliEnv,
    )
    expect(frameCli.exitCode).toBe(6)
    const frameErrBody = JSON.parse(frameCli.stdout)
    expect(frameErrBody.ok).toBe(false)
    expect(frameErrBody.error.code).toBe("SPATIAL_MISMATCH")
    expect(frameErrBody.error.details.reason).toBe("FRAME_ID_MISMATCH")
    expect(hasLeakedPathInJson(frameErrBody)).toBe(false)

    const afterErrList = await project.artifacts.list()
    expect(afterErrList.totalCount).toBe(beforeErrList.totalCount)

    // Verify client.health still ok
    const health = await client.health()
    expect(health.ok).toBe(true)
    expect(health.data.status).toBe("ok")
  }, 120_000)

  it("splits real TCIA CRLM-CT-1005 clinical Liver along an LPS plane with exact union conservation, volume parity, 3D surfaces & overlay", async () => {
    const crlm = findLocalTciaCrlmPaths()
    if (!crlm) {
      console.warn("Skipping real CRLM-CT-1005 test: local TCIA cache not present.")
      return
    }

    const { project, projectId, baseUrl, token } = await startService([
      resolve(crlm.ctDir, ".."),
    ])
    const cliEnv = {
      MS_SERVICE_URL: baseUrl,
      MS_TOKEN: token,
      MS_WORKSPACE_ID: "ws-ms51-api",
      MS_PROJECT_ID: projectId,
    }

    // 1. Import real CRLM-CT-1005 CT + Multi-Frame BINARY SEG
    const studyImport = await project.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005",
      idempotencyKey: "ms51-crlm-ct",
    })

    const segImport = await project.segmentations.importFromDirectory({
      volume: studyImport.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 SEG",
      idempotencyKey: "ms51-crlm-seg",
    })

    const inspected = await project.segmentations.inspect(
      segImport.segmentation.id,
      segImport.segmentation.revision,
    )
    const liverSeg = inspected.segments.find((s) =>
      s.label.toLowerCase().includes("liver"),
    )!
    expect(liverSeg).toBeDefined()
    expect(liverSeg.voxelCount).toBe(1413327)

    // 2. Split Liver along a vertical sagittal-oblique research plane in LPS mm near Liver mid-X
    // Plane origin [-65.0, -30.0, -290.0] LPS mm, unit normal [0.96, 0.28, 0.0] (exact Pythagorean triple 24/25, 7/25!)
    const splitCli = await runCliSubprocess(
      [
        "spatial",
        "split-by-plane",
        "--segmentation",
        `${segImport.segmentation.id}@${segImport.segmentation.revision}`,
        "--segment",
        liverSeg.segmentId,
        "--origin",
        "-65.0,-30.0,-290.0",
        "--normal",
        "0.96,0.28,0",
        "--frame-id",
        inspected.regularGrid.spatial.frameId,
        "--positive-label",
        "Liver_Left_Lateral_Geom",
        "--negative-label",
        "Liver_Right_Lobe_Geom",
        "--idempotency-key",
        "ms51-crlm-liver-split",
        "--json",
      ],
      cliEnv,
    )
    expect(splitCli.exitCode).toBe(0)
    const splitBody = JSON.parse(splitCli.stdout)
    expect(splitBody.ok).toBe(true)
    expect(hasLeakedPathInJson(splitBody)).toBe(false)

    const splitOut = SpatialSplitByPlaneOutputSchema.parse(
      JobRecordSchema.parse(splitBody.data).result,
    )

    expect(splitOut.conservation.sourceVoxelCount).toBe(1413327)
    expect(
      splitOut.positive.voxelCount + splitOut.negative.voxelCount,
    ).toBe(1413327)
    expect(splitOut.positive.voxelCount).toBeGreaterThan(100_000)
    expect(splitOut.negative.voxelCount).toBeGreaterThan(100_000)
    expect(splitOut.conservation.intersectionVoxelCount).toBe(0)
    expect(splitOut.conservation.unionEqualsSource).toBe(true)
    expect(splitOut.conservation.volumeSumDeltaMm3).toBeLessThan(1e-6)
    expect(splitOut.conservation.geometricRatioScope).toBe(
      SPLIT_GEOMETRIC_RATIO_SCOPE,
    )

    // 3. Independent union check: positive U negative == exact Liver logicalMaskSha256
    const unionCheck = await (
      await project.segmentations.union({
        left: {
          segmentation: splitOut.positive.segmentation,
          segmentId: splitOut.positive.segmentId,
        },
        right: {
          segmentation: splitOut.negative.segmentation,
          segmentId: splitOut.negative.segmentId,
        },
        idempotencyKey: "ms51-crlm-union-check",
      })
    ).waitForResult()
    expect(unionCheck.resultVoxelCount).toBe(1413327)
    expect(unionCheck.resultLogicalMaskSha256).toBe(liverSeg.logicalMaskSha256)

    // 4. Independent intersection check: positive n negative == 0
    const intersectCheck = await (
      await project.segmentations.intersect({
        left: {
          segmentation: splitOut.positive.segmentation,
          segmentId: splitOut.positive.segmentId,
        },
        right: {
          segmentation: splitOut.negative.segmentation,
          segmentId: splitOut.negative.segmentId,
        },
        idempotencyKey: "ms51-crlm-intersect-check",
      })
    ).waitForResult()
    expect(intersectCheck.resultVoxelCount).toBe(0)
    expect(intersectCheck.isEmpty).toBe(true)

    // 5. Independent spatial.volume parity on both halves
    const volCheck = await (
      await project.spatial.volume({
        segmentation: splitOut.segmentation,
        idempotencyKey: "ms51-crlm-volume-check",
      })
    ).waitForResult()
    const posVol = volCheck.segments.find(
      (s) => s.segmentId === splitOut.positive.segmentId,
    )!
    const negVol = volCheck.segments.find(
      (s) => s.segmentId === splitOut.negative.segmentId,
    )!
    expect(posVol.voxelCount).toBe(splitOut.positive.voxelCount)
    expect(negVol.voxelCount).toBe(splitOut.negative.voxelCount)
    expect(Math.abs(posVol.volumeMl - splitOut.positive.volumeMl)).toBeLessThan(1e-6)
    expect(Math.abs(negVol.volumeMl - splitOut.negative.volumeMl)).toBeLessThan(1e-6)

    // 6. Reconstruct 3D surfaces for BOTH halves + render axial overlay showing both halves
    const meshPos = await (
      await project.spatial.reconstruct({
        segmentation: splitOut.positive.segmentation,
        segmentId: splitOut.positive.segmentId,
        meshRole: "preview",
        idempotencyKey: "ms51-crlm-mesh-pos",
      })
    ).waitForResult()
    const meshNeg = await (
      await project.spatial.reconstruct({
        segmentation: splitOut.negative.segmentation,
        segmentId: splitOut.negative.segmentId,
        meshRole: "preview",
        idempotencyKey: "ms51-crlm-mesh-neg",
      })
    ).waitForResult()
    expect(meshPos.triangleCount).toBeGreaterThan(1000)
    expect(meshNeg.triangleCount).toBeGreaterThan(1000)

    const overlay = await project.observations.overlay({
      volume: studyImport.volume,
      segmentation: splitOut.segmentation,
      plane: "axial",
      sliceIndex: 75,
      segmentIds: [splitOut.positive.segmentId, splitOut.negative.segmentId],
      windowWidth: 400,
      windowLevel: 40,
    })
    expect(overlay.image.byteLength).toBeGreaterThan(500)

    // Save non-committed real-case metrics summary in scratch for evidence doc
    mkdirSync(crlm.scratchDir, { recursive: true })
    writeFileSync(
      join(crlm.scratchDir, "crlm-split-metrics.json"),
      JSON.stringify(
        {
          caseId: "CRLM-CT-1005",
          dimensionsXYZ: inspected.regularGrid.dimensionsXYZ,
          voxelVolumeMm3: splitOut.voxelVolumeMm3,
          frameId: splitOut.plane.frameId,
          plane: splitOut.plane,
          source: {
            segmentId: liverSeg.segmentId,
            label: liverSeg.label,
            voxelCount: liverSeg.voxelCount,
            volumeMm3: splitOut.conservation.sourceVolumeMm3,
            volumeMl: splitOut.conservation.sourceVolumeMl,
            logicalMaskSha256: liverSeg.logicalMaskSha256,
          },
          positive: {
            segmentId: splitOut.positive.segmentId,
            label: splitOut.positive.label,
            voxelCount: splitOut.positive.voxelCount,
            volumeMm3: splitOut.positive.volumeMm3,
            volumeMl: splitOut.positive.volumeMl,
            geometricRatio: splitOut.positive.geometricRatio,
            geometricPercent: splitOut.positive.geometricPercent,
            logicalMaskSha256: splitOut.positive.logicalMaskSha256,
            meshTriangles: meshPos.triangleCount,
            meshVertices: meshPos.vertexCount,
          },
          negative: {
            segmentId: splitOut.negative.segmentId,
            label: splitOut.negative.label,
            voxelCount: splitOut.negative.voxelCount,
            volumeMm3: splitOut.negative.volumeMm3,
            volumeMl: splitOut.negative.volumeMl,
            geometricRatio: splitOut.negative.geometricRatio,
            geometricPercent: splitOut.negative.geometricPercent,
            logicalMaskSha256: splitOut.negative.logicalMaskSha256,
            meshTriangles: meshNeg.triangleCount,
            meshVertices: meshNeg.vertexCount,
          },
          conservation: splitOut.conservation,
          unionCheckVoxelCount: unionCheck.resultVoxelCount,
          unionMatchesSourceSha:
            unionCheck.resultLogicalMaskSha256 === liverSeg.logicalMaskSha256,
          intersectCheckVoxelCount: intersectCheck.resultVoxelCount,
          volumeCheckPosMl: posVol.volumeMl,
          volumeCheckNegMl: negVol.volumeMl,
          overlayPngBytes: overlay.image.byteLength,
        },
        null,
        2,
      ),
      "utf8",
    )
  }, 180_000)
})

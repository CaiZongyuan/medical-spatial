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
  SegmentationBooleanOutputSchema,
  SegmentationComponentsOutputSchema,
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
      scratchDir: resolve(REPO_ROOT, ".scratch", "ms-49"),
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

function generateMs49PhantomFixtures(outDir: string): {
  volumePath: string
  shiftedVolumePath: string
  maskDir: string
  shiftedMaskDir: string
} {
  mkdirSync(outDir, { recursive: true })
  const maskDir = join(outDir, "masks")
  const shiftedMaskDir = join(outDir, "shifted-masks")
  mkdirSync(maskDir, { recursive: true })
  mkdirSync(shiftedMaskDir, { recursive: true })

  const pyScript = `
import pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"
shifted_dir = out_dir / "shifted-masks"

# 16 x 14 x 12 grid: spacing (0.8, 0.8, 1.5) -> voxelVol = 0.96 mm^3
spacing = (0.8, 0.8, 1.5)
origin = (-12.0, 16.0, -24.0)
direction = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

def write_nii(arr_zyx, path, org=origin, sp=spacing):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(sp)
    img.SetOrigin(org)
    img.SetDirection(direction)
    sitk.WriteImage(img, str(path))

ct = np.full((12, 14, 16), -1000, dtype=np.int16)
ct[2:8, 2:10, 2:12] = 60
write_nii(ct, out_dir / "phantom_ct.nii.gz")
write_nii(ct, out_dir / "phantom_ct_shifted.nii.gz", org=(-11.5, 16.0, -24.0))

# Mask A: [x=2:8, y=2:8, z=2:7] -> 6*6*5 = 180 voxels
m_a = np.zeros((12, 14, 16), dtype=np.uint8)
m_a[2:7, 2:8, 2:8] = 1
write_nii(m_a, mask_dir / "region_a.nii.gz")

# Mask B: [x=5:11, y=4:10, z=3:8] -> 6*6*5 = 180 voxels (overlap A n B = 3*4*4 = 48)
m_b = np.zeros((12, 14, 16), dtype=np.uint8)
m_b[3:8, 4:10, 5:11] = 1
write_nii(m_b, mask_dir / "region_b.nii.gz")

# Mask C: strictly contained inside A: [x=3:6, y=3:6, z=3:5] -> 18 voxels
m_c = np.zeros((12, 14, 16), dtype=np.uint8)
m_c[3:5, 3:6, 3:6] = 1
write_nii(m_c, mask_dir / "region_c.nii.gz")

# Mask E: completely empty -> 0 voxels
m_e = np.zeros((12, 14, 16), dtype=np.uint8)
write_nii(m_e, mask_dir / "region_e.nii.gz")

# Mask Chain: 3 voxels: (2,2,2), (3,3,2) [edge], (4,4,3) [corner] -> 6-face=3, 18-edge=2, 26-corner=1
m_chain = np.zeros((12, 14, 16), dtype=np.uint8)
m_chain[2, 2, 2] = 1
m_chain[2, 3, 3] = 1
m_chain[3, 4, 4] = 1
write_nii(m_chain, mask_dir / "chain_3.nii.gz")

# Mask C-shape + boundary island:
# Comp 1 (19 voxels): C-shape on z=5, y=2..8, x=2..8 (centroid outside foreground!)
# Comp 2 (4 voxels): 2x2x1 island at z=9, y=0..2, x=0..2 (touches boundary!)
m_cshape = np.zeros((12, 14, 16), dtype=np.uint8)
m_cshape[5, 2, 2:9] = 1
m_cshape[5, 8, 2:9] = 1
m_cshape[5, 2:9, 2] = 1
m_cshape[9, 0:2, 0:2] = 1
write_nii(m_cshape, mask_dir / "cshape.nii.gz")

# Shifted-grid mask (different origin by 0.5 mm)
write_nii(m_a, shifted_dir / "shifted_a.nii.gz", org=(-11.5, 16.0, -24.0))
`
  execFileSync(resolveVenvPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })

  return {
    volumePath: join(outDir, "phantom_ct.nii.gz"),
    shiftedVolumePath: join(outDir, "phantom_ct_shifted.nii.gz"),
    maskDir,
    shiftedMaskDir,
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

describe("MS-49 Boolean Set Operations & Connected Components Full-Stack E2E", () => {
  async function startService(options: {
    wsDir: string
    workspaceId: string
    allowedImportRoots: string[]
  }) {
    const svc = await ensureWorkspaceService({
      workspaceDir: options.wsDir,
      workspaceId: options.workspaceId,
      hostName: "ms49-e2e-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: options.allowedImportRoots,
      initialCredentials: [
        {
          principal: {
            schemaVersion: 1,
            actorId: "researcher-ms49",
            principalKind: "cli",
            allowedWorkspaces: [options.workspaceId],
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
          token: "ms49-writer-token",
        },
        {
          principal: {
            schemaVersion: 1,
            actorId: "viewer-ms49",
            principalKind: "cli",
            allowedWorkspaces: [options.workspaceId],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
          token: "ms49-reader-token",
        },
      ],
    })
    if (!svc.isOwner) {
      throw new Error("Expected owned standalone service in MS-49 E2E test.")
    }
    runningServices.push(svc)
    return svc
  }

  it("verifies set identity matrix, hidden displayState invariance, grid mismatch, 6/18/26 connectivity, C-shape anchor, component draft promotion + stroke edit across SDK and CLI", async () => {
    const wsDir = makeTempDir("ms49-ws-synth-")
    const fixtureDir = makeTempDir("ms49-fix-synth-")
    const fixtures = generateMs49PhantomFixtures(fixtureDir)

    const svc = await startService({
      wsDir,
      workspaceId: "ws-ms49-synth",
      allowedImportRoots: [fixtureDir],
    })

    const client = createClient({
      baseUrl: svc.baseUrl,
      token: "ms49-writer-token",
      workspaceId: "ws-ms49-synth",
    })
    const createdProj = await client.projects.create({
      name: "MS49 Synthetic Study",
      idempotencyKey: "ms49-proj-synth",
    })
    const projectId = createdProj.project.projectId
    const project = client.projects.open(projectId)

    // Import reference CT + multi-segment NIfTI mask set
    const volRes = await project.nifti.importVolume({
      source: { kind: "path", path: fixtures.volumePath },
      name: "Phantom CT",
      idempotencyKey: "ms49-import-vol",
    })
    const segRes = await project.nifti.importMask({
      referenceVolume: volRes.volume,
      source: { kind: "path", path: fixtures.maskDir },
      segments: [
        { segmentId: "seg-a", label: "RegionA", fileName: "region_a.nii.gz" },
        { segmentId: "seg-b", label: "RegionB", fileName: "region_b.nii.gz" },
        { segmentId: "seg-c", label: "RegionC", fileName: "region_c.nii.gz" },
        { segmentId: "seg-e", label: "EmptyE", fileName: "region_e.nii.gz" },
        { segmentId: "seg-chain", label: "Chain3", fileName: "chain_3.nii.gz" },
        { segmentId: "seg-cshape", label: "CShape", fileName: "cshape.nii.gz" },
      ],
      idempotencyKey: "ms49-import-seg",
    })

    // Also import a shifted-grid volume + segmentation for SPATIAL_MISMATCH testing
    const shiftedVol = await project.nifti.importVolume({
      source: { kind: "path", path: fixtures.shiftedVolumePath },
      name: "Shifted CT",
      idempotencyKey: "ms49-import-shifted-vol",
    })
    const shiftedSeg = await project.nifti.importMask({
      referenceVolume: shiftedVol.volume,
      source: { kind: "path", path: fixtures.shiftedMaskDir },
      segments: [
        { segmentId: "seg-shifted-a", label: "ShiftedA", fileName: "shifted_a.nii.gz" },
      ],
      idempotencyKey: "ms49-import-shifted-seg",
    })

    const segRef = segRes.segmentation
    const segToken = `${segRef.id}@${segRef.revision}`
    const cliEnv = {
      MS_SERVICE_URL: svc.baseUrl,
      MS_TOKEN: "ms49-writer-token",
      MS_WORKSPACE_ID: "ws-ms49-synth",
      MS_PROJECT_ID: projectId,
    }

    // --- 1. Set Identity Matrix via SDK ---
    const unionAB = await project.booleanOp("union", {
      left: { segmentation: segRef, segmentId: "seg-a" },
      right: { segmentation: segRef, segmentId: "seg-b" },
      outputSegmentLabel: "A union B",
      idempotencyKey: "ms49-union-ab",
    })
    const interAB = await project.booleanOp("intersect", {
      left: { segmentation: segRef, segmentId: "seg-a" },
      right: { segmentation: segRef, segmentId: "seg-b" },
      outputSegmentLabel: "A intersect B",
      idempotencyKey: "ms49-inter-ab",
    })
    const subAB = await project.booleanOp("subtract", {
      left: { segmentation: segRef, segmentId: "seg-a" },
      right: { segmentation: segRef, segmentId: "seg-b" },
      outputSegmentLabel: "A minus B",
      idempotencyKey: "ms49-sub-ab",
    })
    const subBA = await project.booleanOp("subtract", {
      left: { segmentation: segRef, segmentId: "seg-b" },
      right: { segmentation: segRef, segmentId: "seg-a" },
      outputSegmentLabel: "B minus A",
      idempotencyKey: "ms49-sub-ba",
    })

    expect(unionAB.resultVoxelCount).toBe(312)
    expect(interAB.resultVoxelCount).toBe(48)
    expect(subAB.resultVoxelCount).toBe(132)
    expect(subBA.resultVoxelCount).toBe(132)
    // Inclusion-exclusion & partition identities
    expect(unionAB.resultVoxelCount).toBe(
      unionAB.leftVoxelCount + unionAB.rightVoxelCount - interAB.resultVoxelCount,
    )
    expect(subAB.resultVoxelCount + interAB.resultVoxelCount).toBe(180)
    expect(subBA.resultVoxelCount + interAB.resultVoxelCount).toBe(180)
    // Asymmetric reverse difference: same count (132) here, STRICTLY DIFFERENT masks & logical SHA-256!
    expect(subAB.resultLogicalMaskSha256).not.toBe(subBA.resultLogicalMaskSha256)
    expect(subAB.approvedHead).toBeNull()
    expect(hasLeakedPathInJson(subAB.output)).toBe(false)

    // Empty, identical, containment identities
    const unionAE = await project.booleanOp("union", {
      left: { segmentation: segRef, segmentId: "seg-a" },
      right: { segmentation: segRef, segmentId: "seg-e" },
      idempotencyKey: "ms49-union-ae",
    })
    const interAE = await project.booleanOp("intersect", {
      left: { segmentation: segRef, segmentId: "seg-a" },
      right: { segmentation: segRef, segmentId: "seg-e" },
      idempotencyKey: "ms49-inter-ae",
    })
    const subAA = await project.booleanOp("subtract", {
      left: { segmentation: segRef, segmentId: "seg-a" },
      right: { segmentation: segRef, segmentId: "seg-a" },
      idempotencyKey: "ms49-sub-aa",
    })
    const subCA = await project.booleanOp("subtract", {
      left: { segmentation: segRef, segmentId: "seg-c" },
      right: { segmentation: segRef, segmentId: "seg-a" },
      idempotencyKey: "ms49-sub-ca",
    })
    const subAC = await project.booleanOp("subtract", {
      left: { segmentation: segRef, segmentId: "seg-a" },
      right: { segmentation: segRef, segmentId: "seg-c" },
      idempotencyKey: "ms49-sub-ac",
    })
    expect(unionAE.resultVoxelCount).toBe(180)
    expect(interAE.resultVoxelCount).toBe(0)
    expect(interAE.isEmpty).toBe(true)
    expect(subAA.resultVoxelCount).toBe(0)
    expect(subCA.resultVoxelCount).toBe(0)
    expect(subAC.resultVoxelCount).toBe(162)

    // Hidden displayState invariance
    const subABHidden = await project.booleanOp("subtract", {
      left: { segmentation: segRef, segmentId: "seg-a" },
      right: { segmentation: segRef, segmentId: "seg-b" },
      displayState: [
        { segmentId: "seg-a", visible: false, opacity: 0.0 },
        { segmentId: "seg-b", visible: false, opacity: 0.0 },
      ],
      idempotencyKey: "ms49-sub-ab-hidden",
    })
    expect(subABHidden.resultLogicalMaskSha256).toBe(subAB.resultLogicalMaskSha256)
    expect(subABHidden.output.displayStateIgnored).toBe(true)

    // --- 2. Mismatched Grid Rejection (SDK + CLI) ---
    let mismatchErr: MedicalSpatialApiError | null = null
    try {
      await project.booleanOp("union", {
        left: { segmentation: segRef, segmentId: "seg-a" },
        right: { segmentation: shiftedSeg.segmentation, segmentId: "seg-shifted-a" },
        idempotencyKey: "ms49-grid-mismatch",
      })
    } catch (err) {
      mismatchErr = err as MedicalSpatialApiError
    }
    expect(mismatchErr).toBeInstanceOf(MedicalSpatialApiError)
    expect(mismatchErr?.code).toBe("SPATIAL_MISMATCH")
    expect(
      (mismatchErr?.details?.gridDiff as { originDeltaMm?: number } | undefined)
        ?.originDeltaMm,
    ).toBeCloseTo(0.5, 4)

    const cliMismatch = await runCliSubprocess(
      [
        "segmentation",
        "subtract",
        "--left",
        `${segToken}:seg-a`,
        "--right",
        `${shiftedSeg.segmentation.id}@${shiftedSeg.segmentation.revision}:seg-shifted-a`,
        "--idempotency-key",
        "ms49-cli-mismatch",
        "--json",
      ],
      cliEnv,
    )
    expect(cliMismatch.exitCode).toBe(6) // SPATIAL_MISMATCH exit code
    expect(hasLeakedPathInJson(JSON.parse(cliMismatch.stdout))).toBe(false)

    // --- 3. CLI Subtract Parity ---
    const cliSub = await runCliSubprocess(
      [
        "segmentation",
        "subtract",
        "--left",
        `${segToken}:seg-a`,
        "--right",
        `${segToken}:seg-b`,
        "--label",
        "CLI A minus B",
        "--idempotency-key",
        "ms49-cli-sub-ab",
        "--json",
      ],
      cliEnv,
    )
    expect(cliSub.exitCode).toBe(0)
    const cliSubBody = JSON.parse(cliSub.stdout) as { ok: boolean; data: unknown }
    expect(cliSubBody.ok).toBe(true)
    const cliSubJob = JobRecordSchema.parse(cliSubBody.data)
    const cliSubOut = SegmentationBooleanOutputSchema.parse(cliSubJob.result)
    expect(cliSubOut.resultVoxelCount).toBe(132)
    expect(cliSubOut.resultLogicalMaskSha256).toBe(subAB.resultLogicalMaskSha256)
    expect(hasLeakedPathInJson(cliSubBody)).toBe(false)

    // --- 4. 6-face vs 18-edge vs 26-corner Adjacency Phantom ---
    const cc6 = await project.connectedComponents({
      segmentation: segRef,
      segmentId: "seg-chain",
      connectivity: "6-face",
      idempotencyKey: "ms49-cc-6",
    })
    const cc18 = await project.connectedComponents({
      segmentation: segRef,
      segmentId: "seg-chain",
      connectivity: "18-edge",
      idempotencyKey: "ms49-cc-18",
    })
    const cc26 = await project.connectedComponents({
      segmentation: segRef,
      segmentId: "seg-chain",
      connectivity: "26-corner",
      idempotencyKey: "ms49-cc-26",
    })
    expect(cc6.filteredComponentCount).toBe(3)
    expect(cc18.filteredComponentCount).toBe(2)
    expect(cc26.filteredComponentCount).toBe(1)

    // --- 5. C-Shape Interior Anchor + CLI Component Draft Promotion + Interactive Stroke Edit ---
    const cliCc = await runCliSubprocess(
      [
        "segmentation",
        "components",
        "--segmentation",
        segToken,
        "--segment",
        "seg-cshape",
        "--connectivity",
        "6-face",
        "--create-draft-rank",
        "2",
        "--label",
        "Boundary Island Draft",
        "--idempotency-key",
        "ms49-cli-cc-draft",
        "--json",
      ],
      cliEnv,
    )
    expect(cliCc.exitCode).toBe(0)
    const cliCcBody = JSON.parse(cliCc.stdout) as { ok: boolean; data: unknown }
    expect(cliCcBody.ok).toBe(true)
    const cliCcJob = JobRecordSchema.parse(cliCcBody.data)
    const cliCcOut = SegmentationComponentsOutputSchema.parse(cliCcJob.result)
    expect(hasLeakedPathInJson(cliCcBody)).toBe(false)

    expect(cliCcOut.filteredComponentCount).toBe(2)
    expect(cliCcOut.components[0].voxelCount).toBe(19)
    expect(cliCcOut.components[1].voxelCount).toBe(4)
    expect(cliCcOut.components[1].touchesBoundary).toBe(true)

    // Verify component #1 anchorVoxelIjk is strictly occupied (== 1) via readMask!
    const [ax, ay, az] = cliCcOut.components[0].anchorVoxelIjk
    const anchorRead = await project.segmentations.readMask(
      segRef.id,
      segRef.revision,
      {
        segmentId: "seg-cshape",
        roiIjk: [ax, ax + 1, ay, ay + 1, az, az + 1],
        encoding: "u8-base64",
      },
    )
    expect(anchorRead.nonEmptyVoxelCount).toBe(1)

    // Verify promoted draft is immediately editable with annotation.applyStroke + expectedHead!
    expect(cliCcOut.draft).not.toBeNull()
    expect(cliCcOut.componentSegmentation).not.toBeNull()
    const compDraft = cliCcOut.draft!
    expect(compDraft.baseApproved).toBeNull()

    const compInspect = await project.segmentations.inspect(
      compDraft.head.id,
      compDraft.head.revision,
    )
    const promotedSegId = compInspect.segments[0].segmentId
    expect(compInspect.segments[0].voxelCount).toBe(4)

    // Stale expectedHead MUST fail with REVISION_CONFLICT
    await expect(
      project.drafts.applyStroke({
        draftId: compDraft.draftId,
        expectedHead: { id: compDraft.head.id, revision: 99 },
        segmentId: promotedSegId,
        operation: "paint",
        plane: "axial",
        sliceIndex: 9,
        pointsLPS: [cliCcOut.components[1].anchorLPS],
        radiusMm: 1.5,
        idempotencyKey: "ms49-comp-stroke-stale",
      }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" })

    // Fresh expectedHead succeeds and advances the component draft!
    const strokeRes = await project.drafts.applyStroke({
      draftId: compDraft.draftId,
      expectedHead: compDraft.head,
      segmentId: promotedSegId,
      operation: "paint",
      plane: "axial",
      sliceIndex: 9,
      pointsLPS: [
        [
          cliCcOut.components[1].anchorLPS[0] + 1.6,
          cliCcOut.components[1].anchorLPS[1] + 1.6,
          cliCcOut.components[1].anchorLPS[2],
        ],
      ],
      radiusMm: 1.2,
      idempotencyKey: "ms49-comp-stroke-valid",
    })
    expect(strokeRes.head.revision).toBe(2)
    expect(strokeRes.patch.addedVoxels).toBeGreaterThan(0)
  }, 120_000)

  it("verifies real clinical CRLM-CT-1005 parity (Liver \\ Tumor_1 = 1,361,140 exact, Tumor_1 \\ Liver = 0, Hepatic & Portal components + draft promotion)", async () => {
    const crlm = findLocalTciaCrlmPaths()
    if (!crlm) {
      return
    }

    const wsDir = makeTempDir("ms49-ws-crlm-")
    const svc = await startService({
      wsDir,
      workspaceId: "ws-ms49-crlm",
      allowedImportRoots: [dirname(crlm.ctDir)],
    })

    const client = createClient({
      baseUrl: svc.baseUrl,
      token: "ms49-writer-token",
      workspaceId: "ws-ms49-crlm",
    })
    const createdProj = await client.projects.create({
      name: "CRLM-CT-1005 Boolean & Components Parity",
      idempotencyKey: "ms49-crlm-proj",
    })
    const project = client.projects.open(createdProj.project.projectId)

    // Import real CRLM-CT-1005 CT + Multi-Frame BINARY SEG
    const studyRes = await project.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 CT",
      idempotencyKey: "ms49-crlm-ct",
    })
    const segRes = await project.segmentations.importFromDirectory({
      volume: studyRes.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 SEG",
      idempotencyKey: "ms49-crlm-seg",
    })

    const inspected = await project.segmentations.inspect(
      segRes.segmentation.id,
      segRes.segmentation.revision,
    )
    const byLabel = new Map(inspected.segments.map((s) => [s.label, s]))
    const liver = byLabel.get("Liver")!
    const tumor1 = byLabel.get("Tumor_1")!
    const hepatic = byLabel.get("Hepatic")!
    const portal = byLabel.get("Portal")!

    expect(liver.voxelCount).toBe(1_413_327)
    expect(tumor1.voxelCount).toBe(52_187)

    // 1. Real Clinical Boolean Set Identities: Liver vs Tumor_1
    const liverMinusTumor = await project.booleanOp("subtract", {
      left: { segmentation: segRes.segmentation, segmentId: liver.segmentId },
      right: { segmentation: segRes.segmentation, segmentId: tumor1.segmentId },
      outputSegmentLabel: "Liver_minus_Tumor_1",
      idempotencyKey: "ms49-crlm-liver-minus-tumor1",
    })
    const tumorMinusLiver = await project.booleanOp("subtract", {
      left: { segmentation: segRes.segmentation, segmentId: tumor1.segmentId },
      right: { segmentation: segRes.segmentation, segmentId: liver.segmentId },
      outputSegmentLabel: "Tumor_1_minus_Liver",
      idempotencyKey: "ms49-crlm-tumor1-minus-liver",
    })
    const liverInterTumor = await project.booleanOp("intersect", {
      left: { segmentation: segRes.segmentation, segmentId: liver.segmentId },
      right: { segmentation: segRes.segmentation, segmentId: tumor1.segmentId },
      outputSegmentLabel: "Liver_intersect_Tumor_1",
      idempotencyKey: "ms49-crlm-liver-inter-tumor1",
    })
    const liverUnionTumor = await project.booleanOp("union", {
      left: { segmentation: segRes.segmentation, segmentId: liver.segmentId },
      right: { segmentation: segRes.segmentation, segmentId: tumor1.segmentId },
      outputSegmentLabel: "Liver_union_Tumor_1",
      idempotencyKey: "ms49-crlm-liver-union-tumor1",
    })

    // Exact clinical parity assertions
    expect(liverMinusTumor.resultVoxelCount).toBe(1_361_140)
    expect(tumorMinusLiver.resultVoxelCount).toBe(0)
    expect(tumorMinusLiver.isEmpty).toBe(true)
    expect(liverInterTumor.resultVoxelCount).toBe(52_187)
    expect(liverUnionTumor.resultVoxelCount).toBe(1_413_327)
    expect(liverUnionTumor.resultLogicalMaskSha256).toBe(liver.logicalMaskSha256)
    expect(liverInterTumor.resultLogicalMaskSha256).toBe(tumor1.logicalMaskSha256)

    // Cross-check derived Liver \ Tumor_1 volume independently with spatial.volume!
    const volCheck = await project.computeVolume({
      segmentation: liverMinusTumor.segmentation,
      idempotencyKey: "ms49-crlm-vol-check",
    })
    expect(volCheck.segments[0].voxelCount).toBe(1_361_140)
    expect(volCheck.segments[0].volumeMm3).toBeCloseTo(
      liverMinusTumor.resultVolumeMm3,
      4,
    )
    expect(volCheck.segments[0].volumeMl).toBeCloseTo(
      liverMinusTumor.resultVolumeMl,
      4,
    )

    // 2. Real Clinical Connected Components on Hepatic & Portal (6-face, 18-edge, 26-corner)
    const hepatic6 = await project.connectedComponents({
      segmentation: segRes.segmentation,
      segmentId: hepatic.segmentId,
      connectivity: "6-face",
      idempotencyKey: "ms49-crlm-hepatic-6",
    })
    const hepatic18 = await project.connectedComponents({
      segmentation: segRes.segmentation,
      segmentId: hepatic.segmentId,
      connectivity: "18-edge",
      idempotencyKey: "ms49-crlm-hepatic-18",
    })
    const hepatic26 = await project.connectedComponents({
      segmentation: segRes.segmentation,
      segmentId: hepatic.segmentId,
      connectivity: "26-corner",
      idempotencyKey: "ms49-crlm-hepatic-26",
    })
    const portal6 = await project.connectedComponents({
      segmentation: segRes.segmentation,
      segmentId: portal.segmentId,
      connectivity: "6-face",
      createDraftFromComponentRank: 1,
      componentSegmentLabel: "Portal_Main_Component",
      idempotencyKey: "ms49-crlm-portal-6-draft",
    })
    const portal18 = await project.connectedComponents({
      segmentation: segRes.segmentation,
      segmentId: portal.segmentId,
      connectivity: "18-edge",
      idempotencyKey: "ms49-crlm-portal-18",
    })
    const portal26 = await project.connectedComponents({
      segmentation: segRes.segmentation,
      segmentId: portal.segmentId,
      connectivity: "26-corner",
      idempotencyKey: "ms49-crlm-portal-26",
    })

    // Conservation of total voxels across all components!
    expect(
      hepatic6.components.reduce((acc, c) => acc + c.voxelCount, 0),
    ).toBe(hepatic.voxelCount)
    expect(
      hepatic18.components.reduce((acc, c) => acc + c.voxelCount, 0),
    ).toBe(hepatic.voxelCount)
    expect(
      hepatic26.components.reduce((acc, c) => acc + c.voxelCount, 0),
    ).toBe(hepatic.voxelCount)
    expect(
      portal6.components.reduce((acc, c) => acc + c.voxelCount, 0),
    ).toBe(portal.voxelCount)

    // Monotonicity: 6-face >= 18-edge >= 26-corner component counts
    expect(hepatic6.totalComponentCount).toBeGreaterThanOrEqual(
      hepatic18.totalComponentCount,
    )
    expect(hepatic18.totalComponentCount).toBeGreaterThanOrEqual(
      hepatic26.totalComponentCount,
    )
    expect(portal6.totalComponentCount).toBeGreaterThanOrEqual(
      portal18.totalComponentCount,
    )
    expect(portal18.totalComponentCount).toBeGreaterThanOrEqual(
      portal26.totalComponentCount,
    )

    // Verify top Portal component anchorVoxelIjk lies strictly inside Portal mask!
    const [pax, pay, paz] = portal6.components[0].anchorVoxelIjk
    const portalAnchorCheck = await project.segmentations.readMask(
      segRes.segmentation.id,
      segRes.segmentation.revision,
      {
        segmentId: portal.segmentId,
        roiIjk: [pax, pax + 1, pay, pay + 1, paz, paz + 1],
        encoding: "u8-base64",
      },
    )
    expect(portalAnchorCheck.nonEmptyVoxelCount).toBe(1)

    // Verify promoted Portal component draft exists and matches component rank 1 digest
    expect(portal6.draft).not.toBeNull()
    expect(portal6.componentSegmentation).not.toBeNull()
    const portalCompInspect = await project.segmentations.inspect(
      portal6.componentSegmentation!.id,
      portal6.componentSegmentation!.revision,
    )
    expect(portalCompInspect.segments[0].voxelCount).toBe(
      portal6.components[0].voxelCount,
    )
    expect(portalCompInspect.segments[0].logicalMaskSha256).toBe(
      portal6.components[0].componentMaskSha256,
    )

    // Persist evidence JSON in gitignored .scratch/ms-49/
    mkdirSync(crlm.scratchDir, { recursive: true })
    writeFileSync(
      join(crlm.scratchDir, "crlm-1005-evidence.json"),
      JSON.stringify(
        {
          dataset: "CRLM-CT-1005",
          gridDimensionsXYZ: inspected.regularGrid.dimensionsXYZ,
          voxelVolumeMm3: volCheck.voxelVolumeMm3,
          booleanParity: {
            liver: {
              segmentId: liver.segmentId,
              voxelCount: liver.voxelCount,
              volumeMm3: liver.volumeMm3,
              volumeMl: liver.volumeMl,
              logicalMaskSha256: liver.logicalMaskSha256,
            },
            tumor1: {
              segmentId: tumor1.segmentId,
              voxelCount: tumor1.voxelCount,
              volumeMm3: tumor1.volumeMm3,
              volumeMl: tumor1.volumeMl,
              logicalMaskSha256: tumor1.logicalMaskSha256,
            },
            liverMinusTumor1: {
              voxelCount: liverMinusTumor.resultVoxelCount,
              volumeMm3: liverMinusTumor.resultVolumeMm3,
              volumeMl: liverMinusTumor.resultVolumeMl,
              logicalMaskSha256: liverMinusTumor.resultLogicalMaskSha256,
              independentSpatialVolumeMl: volCheck.segments[0].volumeMl,
            },
            tumor1MinusLiver: {
              voxelCount: tumorMinusLiver.resultVoxelCount,
              volumeMm3: tumorMinusLiver.resultVolumeMm3,
              volumeMl: tumorMinusLiver.resultVolumeMl,
              isEmpty: tumorMinusLiver.isEmpty,
            },
            liverIntersectTumor1: {
              voxelCount: liverInterTumor.resultVoxelCount,
              volumeMm3: liverInterTumor.resultVolumeMm3,
              volumeMl: liverInterTumor.resultVolumeMl,
              logicalMaskSha256: liverInterTumor.resultLogicalMaskSha256,
            },
            liverUnionTumor1: {
              voxelCount: liverUnionTumor.resultVoxelCount,
              volumeMm3: liverUnionTumor.resultVolumeMm3,
              volumeMl: liverUnionTumor.resultVolumeMl,
              logicalMaskSha256: liverUnionTumor.resultLogicalMaskSha256,
            },
          },
          components: {
            hepatic: {
              totalVoxels: hepatic.voxelCount,
              counts: {
                "6-face": hepatic6.totalComponentCount,
                "18-edge": hepatic18.totalComponentCount,
                "26-corner": hepatic26.totalComponentCount,
              },
              top5_6face: hepatic6.components.slice(0, 5),
            },
            portal: {
              totalVoxels: portal.voxelCount,
              counts: {
                "6-face": portal6.totalComponentCount,
                "18-edge": portal18.totalComponentCount,
                "26-corner": portal26.totalComponentCount,
              },
              top5_6face: portal6.components.slice(0, 5),
              promotedDraft: {
                draftId: portal6.draft?.draftId,
                componentSegmentation: portal6.componentSegmentation,
                extractedComponentRank: portal6.extractedComponentRank,
                extractedComponentId: portal6.extractedComponentId,
                anchorVerifiedInsideMask: true,
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    )
  }, 180_000)
})

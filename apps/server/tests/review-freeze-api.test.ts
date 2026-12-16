import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  DraftSubmitReviewOutputSchema,
  ReviewInspectOutputSchema,
  ReviewListOutputSchema,
  ReviewValidateCandidateOutputSchema,
  SERVICE_PERMISSIONS,
  type Vec3,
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

function findCrlmDataRoot(): string | null {
  let current = REPO_ROOT
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = resolve(current, ".scratch", "data", "tcia-crlm")
    if (
      existsSync(resolve(candidate, "ct")) &&
      existsSync(resolve(candidate, "seg"))
    ) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function hasLeakedPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some((item) => hasLeakedPath(item))
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      hasLeakedPath(v),
    )
  }
  return false
}

function voxelToLps(
  voxelToWorld: readonly number[],
  x: number,
  y: number,
  z: number,
): Vec3 {
  return [
    voxelToWorld[0] * x +
      voxelToWorld[1] * y +
      voxelToWorld[2] * z +
      voxelToWorld[3],
    voxelToWorld[4] * x +
      voxelToWorld[5] * y +
      voxelToWorld[6] * z +
      voxelToWorld[7],
    voxelToWorld[8] * x +
      voxelToWorld[9] * y +
      voxelToWorld[10] * z +
      voxelToWorld[11],
  ]
}

interface CliRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

async function runCli(
  args: string[],
  env?: Record<string, string>,
): Promise<CliRunResult> {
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

function synthesizeOverlappingNiftiCase(outRoot: string): {
  volPath: string
  masksDir: string
  liverVoxels: number
  tumor1Voxels: number
  tumor2Voxels: number
} {
  const script = `
import json, pathlib, sys
import numpy as np
from medical_spatial_engine.nifti_io import write_nifti_file

out_root = pathlib.Path(sys.argv[1])
out_root.mkdir(parents=True, exist_ok=True)
masks_dir = out_root / "masks"
masks_dir.mkdir(parents=True, exist_ok=True)

nx, ny, nz = 32, 32, 8
affine_ras = np.array([
    [-1.0, 0.0, 0.0, 40.0],
    [0.0, -1.0, 0.0, 30.0],
    [0.0, 0.0, 2.0, -10.0],
    [0.0, 0.0, 0.0, 1.0],
], dtype=np.float64)

vol = np.zeros((nz, ny, nx), dtype=np.int16)
vol[1:7, 4:28, 4:28] = 60
vol_path = out_root / "ref_ct.nii.gz"
write_nifti_file(vol_path, vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:6, 6:26, 6:26] = 1

tumor1 = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor1[3:5, 10:16, 10:16] = 1  # overlaps inside Liver on z=3,4

tumor2 = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor2[2:4, 20:24, 20:24] = 1  # overlaps inside Liver on z=2,3

write_nifti_file(masks_dir / "liver.nii.gz", liver, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(masks_dir / "tumor1.nii.gz", tumor1, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(masks_dir / "tumor2.nii.gz", tumor2, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

print(json.dumps({
    "volPath": str(vol_path),
    "masksDir": str(masks_dir),
    "liverVoxels": int(np.count_nonzero(liver)),
    "tumor1Voxels": int(np.count_nonzero(tumor1)),
    "tumor2Voxels": int(np.count_nonzero(tumor2)),
}))
`
  const out = execFileSync(resolveVenvPython(), ["-c", script, outRoot], {
    cwd: ENGINE_DIR,
    encoding: "utf8",
  })
  return JSON.parse(out.trim()) as {
    volPath: string
    masksDir: string
    liverVoxels: number
    tumor1Voxels: number
    tumor2Voxels: number
  }
}

async function independentRecountSliceDiff(params: {
  project: ReturnType<ReturnType<typeof createClient>["projects"]["open"]>
  segId: string
  baseRev: number
  candRev: number
  segmentId: string
  zIndex: number
  dimsXYZ: readonly [number, number, number]
}) {
  const [nx, ny] = params.dimsXYZ
  const before = await params.project.segmentations.readMask(
    params.segId,
    params.baseRev,
    {
      segmentId: params.segmentId,
      zSlice: params.zIndex,
      encoding: "u8-base64",
    },
  )
  const after = await params.project.segmentations.readMask(
    params.segId,
    params.candRev,
    {
      segmentId: params.segmentId,
      zSlice: params.zIndex,
      encoding: "u8-base64",
    },
  )
  const bBytes = Buffer.from(before.dataBase64, "base64")
  const aBytes = Buffer.from(after.dataBase64, "base64")
  expect(bBytes.length).toBe(nx * ny)
  expect(aBytes.length).toBe(nx * ny)

  let added = 0
  let removed = 0
  let vBefore = 0
  let vAfter = 0
  let x0 = nx
  let x1 = 0
  let y0 = ny
  let y1 = 0
  for (let y = 0; y < ny; y += 1) {
    for (let x = 0; x < nx; x += 1) {
      const i = y * nx + x
      const bv = bBytes[i] !== 0
      const av = aBytes[i] !== 0
      if (bv) vBefore += 1
      if (av) vAfter += 1
      if (!bv && av) added += 1
      if (bv && !av) removed += 1
      if (bv !== av) {
        if (x < x0) x0 = x
        if (x + 1 > x1) x1 = x + 1
        if (y < y0) y0 = y
        if (y + 1 > y1) y1 = y + 1
      }
    }
  }
  return {
    zIndex: params.zIndex,
    addedVoxels: added,
    removedVoxels: removed,
    netDeltaVoxels: added - removed,
    voxelCountBefore: vBefore,
    voxelCountAfter: vAfter,
    changedBbox2d:
      added + removed > 0 ? ([x0, x1, y0, y1] as [number, number, number, number]) : null,
  }
}

async function startReviewTestService(params: {
  workspaceDir: string
  workspaceId: string
  allowedImportRoots: string[]
}) {
  const svc = await ensureWorkspaceService({
    workspaceDir: params.workspaceDir,
    workspaceId: params.workspaceId,
    hostName: "ms34-test-host",
    mode: "standalone",
    port: 0,
    persistentWorker: true,
    allowedImportRoots: params.allowedImportRoots,
    checkpointPolicy: { autoTrigger: false },
    initialCredentials: [
      {
        principal: {
          actorId: "annotator-ms34",
          principalKind: "cli",
          allowedWorkspaces: [params.workspaceId],
          allowedProjects: [`${params.workspaceId}:proj-liver`],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.WORKSPACE_WRITE,
            SERVICE_PERMISSIONS.PROJECT_READ,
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
          actorId: "reviewer-readonly",
          principalKind: "cli",
          allowedWorkspaces: [params.workspaceId],
          allowedProjects: [`${params.workspaceId}:proj-liver`],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.PROJECT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ASSET_READ,
          ],
        },
      },
      {
        principal: {
          actorId: "other-project-user",
          principalKind: "cli",
          allowedWorkspaces: [params.workspaceId],
          allowedProjects: [`${params.workspaceId}:proj-other`],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.WORKSPACE_WRITE,
            SERVICE_PERMISSIONS.PROJECT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          ],
        },
      },
    ],
  })
  if (!svc.isOwner) {
    throw new Error("Expected owned workspace service for fresh temp dir.")
  }
  runningServices.push(svc)
  const store = svc.workspaceRegistry.getMountedWorkspace(
    params.workspaceId,
  ).store
  if (!store.getProject("proj-liver")) {
    store.createProject({ projectId: "proj-liver", name: "Liver CRLM" })
  }
  if (!store.getProject("proj-other")) {
    store.createProject({ projectId: "proj-other", name: "Other Study" })
  }
  return {
    svc,
    store,
    baseUrl: svc.baseUrl,
    writerToken: svc.issuedCredentials[0].token,
    readerToken: svc.issuedCredentials[1].token,
    otherToken: svc.issuedCredentials[2].token,
  }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()
    if (svc) {
      await svc.stop()
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("MS-34 Review Freeze, Baseline Diff & Independent Recount API/SDK/CLI E2E", () => {
  it("runs full CLI + SDK + HTTP workflow for empty diff, partial multi-slice edit diff, independent recount parity, failure diagnostics, and restart persistence", async () => {
    const wsDir = makeTempDir("ms34-e2e-ws-")
    const dataDir = makeTempDir("ms34-e2e-nifti-")
    const synth = synthesizeOverlappingNiftiCase(dataDir)

    const { svc, baseUrl, writerToken, readerToken, otherToken } =
      await startReviewTestService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms34-e2e",
        allowedImportRoots: [dataDir],
      })

    const writerClient = createClient({
      baseUrl,
      token: writerToken,
      workspaceId: "ws-ms34-e2e",
      projectId: "proj-liver",
    })
    const readerClient = createClient({
      baseUrl,
      token: readerToken,
      workspaceId: "ws-ms34-e2e",
      projectId: "proj-liver",
    })
    const otherClient = createClient({
      baseUrl,
      token: otherToken,
      workspaceId: "ws-ms34-e2e",
      projectId: "proj-other",
    })
    const project = writerClient.projects.open("proj-liver")
    const readerProject = readerClient.projects.open("proj-liver")
    const otherProject = otherClient.projects.open("proj-other")

    // 1. Import reference CT volume & overlapping 3-segment NIfTI mask
    const importedVol = await project.nifti.importVolume({
      source: { kind: "path", path: synth.volPath },
      name: "Synthetic Liver CT",
      volumeArtifactId: "vol-synth",
      idempotencyKey: "ms34-vol-1",
    })
    const importedSeg = await project.nifti.importMask({
      referenceVolume: importedVol.volume,
      source: { kind: "path", path: synth.masksDir },
      name: "Synthetic Overlapping Mask",
      segmentationArtifactId: "seg-synth",
      segments: [
        { segmentId: "seg-liver", label: "Liver", fileName: "liver.nii.gz" },
        { segmentId: "seg-tumor1", label: "Tumor_1", fileName: "tumor1.nii.gz" },
        { segmentId: "seg-tumor2", label: "Tumor_2", fileName: "tumor2.nii.gz" },
      ],
      idempotencyKey: "ms34-seg-1",
    })
    expect(importedSeg.approvedHead).toBeNull()

    const cliEnv = {
      MS_SERVICE_URL: baseUrl,
      MS_TOKEN: writerToken,
      MS_WORKSPACE_ID: "ws-ms34-e2e",
      MS_PROJECT_ID: "proj-liver",
    }
    const readerCliEnv = { ...cliEnv, MS_TOKEN: readerToken }

    // 2. First review: submit unmodified imported reference segmentation via CLI!
    const draftRef = await project.drafts.create({
      base: importedSeg.segmentation,
      draftId: "draft-ref-empty",
      idempotencyKey: "ms34-draft-ref",
    })
    expect(draftRef.baseApproved).toBeNull()

    const cliValRef = await runCli(
      [
        "review",
        "validate",
        "--candidate",
        "seg-synth@1",
        "--draft",
        "draft-ref-empty",
        "--json",
      ],
      readerCliEnv, // read-only principal CAN validate!
    )
    expect(cliValRef.exitCode).toBe(0)
    const valRefJson = JSON.parse(cliValRef.stdout) as {
      ok: true
      data: unknown
    }
    expect(hasLeakedPath(valRefJson)).toBe(false)
    const valRefData = ReviewValidateCandidateOutputSchema.parse(valRefJson.data)
    expect(valRefData.passed).toBe(true)

    const cliSubRef = await runCli(
      [
        "draft",
        "submit-review",
        "--draft",
        "draft-ref-empty",
        "--candidate",
        "seg-synth@1",
        "--validation",
        valRefData.validationId,
        "--content-hash",
        valRefData.contentHash,
        "--note",
        "First review of unmodified reference segmentation",
        "--idempotency-key",
        "cli-submit-ref-1",
        "--json",
      ],
      cliEnv,
    )
    expect(cliSubRef.exitCode).toBe(0)
    const subRefJson = JSON.parse(cliSubRef.stdout) as {
      ok: true
      replayed: boolean
      data: unknown
    }
    expect(hasLeakedPath(subRefJson)).toBe(false)
    expect(subRefJson.replayed).toBe(false)
    const subRefData = DraftSubmitReviewOutputSchema.parse(subRefJson.data)
    expect(subRefData.draft.status).toBe("submitted")
    expect(subRefData.review.status).toBe("pending")
    expect(subRefData.review.baseApproved).toBeNull()
    expect(subRefData.review.comparisonBaseline).toEqual({
      id: "seg-synth",
      revision: 1,
    })
    expect(subRefData.review.summary.isEmptyDiff).toBe(true)
    expect(subRefData.review.perSegmentDiffs).toHaveLength(3)

    // Idempotent CLI repeat returns EXACT same reviewId!
    const cliSubRefReplay = await runCli(
      [
        "draft",
        "submit-review",
        "--draft",
        "draft-ref-empty",
        "--candidate",
        "seg-synth@1",
        "--validation",
        valRefData.validationId,
        "--content-hash",
        valRefData.contentHash,
        "--note",
        "First review of unmodified reference segmentation",
        "--idempotency-key",
        "cli-submit-ref-1",
        "--json",
      ],
      cliEnv,
    )
    expect(cliSubRefReplay.exitCode).toBe(0)
    const replayJson = JSON.parse(cliSubRefReplay.stdout) as {
      ok: true
      replayed: boolean
      data: { reviewId: string }
    }
    expect(replayJson.replayed).toBe(true)
    expect(replayJson.data.reviewId).toBe(subRefData.reviewId)

    // Post-freeze stroke on frozen draft MUST reject with DRAFT_NOT_OPEN
    await expect(
      project.drafts.applyStroke({
        draftId: "draft-ref-empty",
        expectedHead: { id: "seg-synth", revision: 1 },
        segmentId: "seg-tumor1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 3,
        pointsLPS: [voxelToLps(importedSeg.referenceGrid.voxelToWorld, 18, 12, 3)],
        radiusMm: 1.5,
        idempotencyKey: "stroke-on-frozen",
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      httpStatus: 409,
      details: { reason: "DRAFT_NOT_OPEN" },
    })

    // 3. Open NEW draft for partial edits across 2 slices while hiding overlapping Liver
    const draftEdit = await project.drafts.create({
      base: importedSeg.segmentation,
      draftId: "draft-partial-edit",
      idempotencyKey: "ms34-draft-edit",
    })
    expect(draftEdit.draft.status).toBe("open")

    // Pure display operation hiding overlapping Liver does NOT alter contentHash
    const displayUpdate = await project.drafts.updateSegmentSemantics({
      draftId: "draft-partial-edit",
      expectedHead: draftEdit.head,
      segmentId: "seg-liver",
      displayState: { hiddenSegmentIds: ["seg-liver"] },
      idempotencyKey: "ms34-hide-liver",
    })
    const valAfterDisplay = await project.reviews.validateCandidate({
      candidate: displayUpdate.head,
      draftId: "draft-partial-edit",
    })
    expect(valAfterDisplay.passed).toBe(true)
    expect(valAfterDisplay.contentHash).toBe(valRefData.contentHash)

    // Stroke 1: paint Tumor_1 on z=3 (adjacent to original box x=10..15)
    const v2w = importedSeg.referenceGrid.voxelToWorld
    const stroke1 = await project.drafts.applyStroke({
      draftId: "draft-partial-edit",
      expectedHead: displayUpdate.head,
      segmentId: "seg-tumor1",
      operation: "paint",
      plane: "axial",
      sliceIndex: 3,
      pointsLPS: [voxelToLps(v2w, 17, 13, 3)],
      radiusMm: 1.5,
      idempotencyKey: "ms34-stroke-1",
    })
    expect(stroke1.addedVoxels).toBeGreaterThan(0)

    // Stroke 2: erase part of Tumor_1 on z=4 (inside original box x=10..15)
    const stroke2 = await project.drafts.applyStroke({
      draftId: "draft-partial-edit",
      expectedHead: stroke1.head,
      segmentId: "seg-tumor1",
      operation: "erase",
      plane: "axial",
      sliceIndex: 4,
      pointsLPS: [voxelToLps(v2w, 12, 12, 4)],
      radiusMm: 1.5,
      idempotencyKey: "ms34-stroke-2",
    })
    expect(stroke2.removedVoxels).toBeGreaterThan(0)

    // Failure diagnostics via CLI & SDK (none freeze the draft!)
    // 3a. Missing validation -> exitCode 2, VALIDATION_REQUIRED
    const cliNoVal = await runCli(
      [
        "draft",
        "submit-review",
        "--draft",
        "draft-partial-edit",
        "--candidate",
        `seg-synth@${stroke2.head.revision}`,
        "--idempotency-key",
        "err-no-val",
        "--json",
      ],
      cliEnv,
    )
    expect(cliNoVal.exitCode).toBe(2)
    expect(JSON.parse(cliNoVal.stdout).error.details.reason).toBe(
      "VALIDATION_REQUIRED",
    )

    // 3b. Stale candidate -> 409 STALE_DRAFT_HEAD
    await expect(
      project.drafts.submitReview({
        draftId: "draft-partial-edit",
        expectedCandidate: stroke1.head,
        validationId: valRefData.validationId,
        idempotencyKey: "err-stale",
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      httpStatus: 409,
      details: { reason: "STALE_DRAFT_HEAD" },
    })

    // 3c. Validate final candidate, then reject digest mismatch
    const valFinal = await project.reviews.validateCandidate({
      candidate: stroke2.head,
      draftId: "draft-partial-edit",
    })
    expect(valFinal.passed).toBe(true)
    expect(valFinal.contentHash).not.toBe(valRefData.contentHash)

    await expect(
      project.drafts.submitReview({
        draftId: "draft-partial-edit",
        expectedCandidate: stroke2.head,
        validationId: valFinal.validationId,
        expectedContentHash: "a".repeat(64),
        idempotencyKey: "err-hash-mismatch",
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      httpStatus: 409,
      details: { reason: "DIGEST_MISMATCH" },
    })

    // 3d. Read-only principal rejected 403
    await expect(
      readerProject.drafts.submitReview({
        draftId: "draft-partial-edit",
        expectedCandidate: stroke2.head,
        validationId: valFinal.validationId,
        idempotencyKey: "err-readonly",
      }),
    ).rejects.toBeInstanceOf(MedicalSpatialApiError)
    await expect(
      readerProject.drafts.submitReview({
        draftId: "draft-partial-edit",
        expectedCandidate: stroke2.head,
        validationId: valFinal.validationId,
        idempotencyKey: "err-readonly-2",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // 3e. Cross-project submission rejected 403
    await expect(
      otherProject.drafts.submitReview({
        draftId: "draft-partial-edit",
        expectedCandidate: stroke2.head,
        validationId: valFinal.validationId,
        idempotencyKey: "err-xproj",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // Draft is STILL open after all failed attempts!
    expect((await project.drafts.inspect("draft-partial-edit")).draft.status).toBe(
      "open",
    )

    // 4. Freeze partial edit draft via SDK!
    const submittedEdit = await project.drafts.submitReview({
      draftId: "draft-partial-edit",
      expectedCandidate: stroke2.head,
      validationId: valFinal.validationId,
      expectedContentHash: valFinal.contentHash,
      note: "Partial edit on Tumor_1 across slices z=3 and z=4",
      idempotencyKey: "sdk-submit-edit-1",
    })
    expect(submittedEdit.replayed).toBe(false)
    expect(submittedEdit.draft.status).toBe("submitted")
    expect(submittedEdit.review.summary.isEmptyDiff).toBe(false)
    expect(submittedEdit.review.summary.changedSegmentCount).toBe(1)
    expect(submittedEdit.review.summary.totalSegmentCount).toBe(3)
    expect(submittedEdit.review.summary.changedSlices).toEqual([3, 4])

    // Hidden overlapping Liver & untouched Tumor_2 stay 0-diff
    const liverDiff = submittedEdit.review.perSegmentDiffs.find(
      (s) => s.segmentId === "seg-liver",
    )!
    const tumor1Diff = submittedEdit.review.perSegmentDiffs.find(
      (s) => s.segmentId === "seg-tumor1",
    )!
    const tumor2Diff = submittedEdit.review.perSegmentDiffs.find(
      (s) => s.segmentId === "seg-tumor2",
    )!
    expect(liverDiff.unchanged).toBe(true)
    expect(liverDiff.voxelCountBefore).toBe(synth.liverVoxels)
    expect(liverDiff.voxelCountAfter).toBe(synth.liverVoxels)
    expect(tumor2Diff.unchanged).toBe(true)
    expect(tumor2Diff.voxelCountBefore).toBe(synth.tumor2Voxels)
    expect(tumor2Diff.voxelCountAfter).toBe(synth.tumor2Voxels)

    // 5. Independent slice-by-slice voxel recount parity via segmentation.readMask!
    const recountZ3 = await independentRecountSliceDiff({
      project: readerProject,
      segId: "seg-synth",
      baseRev: 1,
      candRev: stroke2.head.revision,
      segmentId: "seg-tumor1",
      zIndex: 3,
      dimsXYZ: importedSeg.referenceGrid.dimensionsXYZ,
    })
    const recountZ4 = await independentRecountSliceDiff({
      project: readerProject,
      segId: "seg-synth",
      baseRev: 1,
      candRev: stroke2.head.revision,
      segmentId: "seg-tumor1",
      zIndex: 4,
      dimsXYZ: importedSeg.referenceGrid.dimensionsXYZ,
    })
    expect(tumor1Diff.perSliceDiffs).toEqual([recountZ3, recountZ4])
    expect(tumor1Diff.addedVoxels).toBe(
      recountZ3.addedVoxels + recountZ4.addedVoxels,
    )
    expect(tumor1Diff.removedVoxels).toBe(
      recountZ3.removedVoxels + recountZ4.removedVoxels,
    )
    expect(submittedEdit.review.summary.totalAddedVoxels).toBe(
      tumor1Diff.addedVoxels,
    )
    expect(submittedEdit.review.summary.totalRemovedVoxels).toBe(
      tumor1Diff.removedVoxels,
    )

    // 6. Inspect via CLI (--per-slice and --no-per-slice) & review list via CLI + SDK
    const cliInspectSlice = await runCli(
      [
        "review",
        "inspect",
        "--review",
        submittedEdit.reviewId,
        "--per-slice",
        "--json",
      ],
      readerCliEnv,
    )
    expect(cliInspectSlice.exitCode).toBe(0)
    const cliInspectJson = JSON.parse(cliInspectSlice.stdout) as {
      ok: true
      data: unknown
    }
    expect(hasLeakedPath(cliInspectJson)).toBe(false)
    const inspectedViaCli = ReviewInspectOutputSchema.parse(cliInspectJson.data)
    const inspectedViaSdk = await readerProject.reviews.inspect(
      submittedEdit.reviewId,
      { includeSliceBreakdown: true },
    )
    expect(inspectedViaCli).toEqual(inspectedViaSdk)
    expect(
      inspectedViaCli.review.perSegmentDiffs.find(
        (s) => s.segmentId === "seg-tumor1",
      )?.perSliceDiffs,
    ).toEqual([recountZ3, recountZ4])

    const cliInspectCompact = await runCli(
      [
        "review",
        "inspect",
        "--review",
        submittedEdit.reviewId,
        "--no-per-slice",
        "--json",
      ],
      readerCliEnv,
    )
    expect(cliInspectCompact.exitCode).toBe(0)
    const compactData = ReviewInspectOutputSchema.parse(
      JSON.parse(cliInspectCompact.stdout).data,
    )
    expect(compactData.review.perSegmentDiffs[0].perSliceDiffs).toBeUndefined()

    const cliList = await runCli(
      [
        "review",
        "list",
        "--status",
        "pending",
        "--artifact",
        "seg-synth",
        "--json",
      ],
      readerCliEnv,
    )
    expect(cliList.exitCode).toBe(0)
    const listData = ReviewListOutputSchema.parse(
      JSON.parse(cliList.stdout).data,
    )
    expect(listData.totalCount).toBe(2)
    expect(listData.items.map((i) => i.reviewId)).toEqual([
      subRefData.reviewId,
      submittedEdit.reviewId,
    ])

    // Cross-project review.inspect & review.list isolation
    await expect(
      otherProject.reviews.inspect(submittedEdit.reviewId),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })
    expect((await otherProject.reviews.list()).totalCount).toBe(0)

    // 7. Persistence across full Core service restart!
    await svc.stop()
    runningServices.pop()

    const restarted = await startReviewTestService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms34-e2e",
      allowedImportRoots: [dataDir],
    })
    const restartedClient = createClient({
      baseUrl: restarted.baseUrl,
      token: restarted.writerToken,
      workspaceId: "ws-ms34-e2e",
      projectId: "proj-liver",
    })
    const restartedProj = restartedClient.projects.open("proj-liver")

    const afterRestartInspect = await restartedProj.reviews.inspect(
      submittedEdit.reviewId,
    )
    expect(afterRestartInspect.review.reviewId).toBe(submittedEdit.reviewId)
    expect(afterRestartInspect.review.perSegmentDiffs).toEqual(
      submittedEdit.review.perSegmentDiffs,
    )
    expect(afterRestartInspect.events).toHaveLength(1)
    expect(
      (await restartedProj.drafts.inspect("draft-partial-edit")).draft.status,
    ).toBe("submitted")
    expect((await restartedProj.reviews.list()).totalCount).toBe(2)

    // Idempotent replay STILL returns exact same reviewId after restart!
    const replayAfterRestart = await restartedProj.drafts.submitReview({
      draftId: "draft-partial-edit",
      expectedCandidate: stroke2.head,
      validationId: valFinal.validationId,
      expectedContentHash: valFinal.contentHash,
      note: "Partial edit on Tumor_1 across slices z=3 and z=4",
      idempotencyKey: "sdk-submit-edit-1",
    })
    expect(replayAfterRestart.replayed).toBe(true)
    expect(replayAfterRestart.reviewId).toBe(submittedEdit.reviewId)
  }, 120_000)

  it("verifies real TCIA CRLM-CT-1005 empty reference review + partial edit on Tumor_1 with hidden overlapping Liver + independent recount parity", async () => {
    const crlmRoot = findCrlmDataRoot()
    if (!crlmRoot) {
      // Skipped cleanly on CI without local TCIA data; ALWAYS executes locally when .scratch/data/tcia-crlm exists.
      return
    }

    const wsDir = makeTempDir("ms34-crlm-ws-")
    const ctDir = resolve(crlmRoot, "ct")
    const segDir = resolve(crlmRoot, "seg")

    const { baseUrl, writerToken, readerToken } = await startReviewTestService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms34-crlm",
      allowedImportRoots: [crlmRoot],
    })

    const client = createClient({
      baseUrl,
      token: writerToken,
      workspaceId: "ws-ms34-crlm",
      projectId: "proj-liver",
    })
    const readerClient = createClient({
      baseUrl,
      token: readerToken,
      workspaceId: "ws-ms34-crlm",
      projectId: "proj-liver",
    })
    const project = client.projects.open("proj-liver")
    const readerProject = readerClient.projects.open("proj-liver")

    const cliEnv = {
      MS_SERVICE_URL: baseUrl,
      MS_TOKEN: writerToken,
      MS_WORKSPACE_ID: "ws-ms34-crlm",
      MS_PROJECT_ID: "proj-liver",
    }
    const readerCliEnv = { ...cliEnv, MS_TOKEN: readerToken }

    // 1. Import real CRLM-CT-1005 CT + multi-segment overlapping DICOM-SEG
    const studyImport = await project.studies.importFromDirectory({
      directoryPath: ctDir,
      name: "CRLM-CT-1005",
      studyArtifactId: "study-crlm-1005",
      volumeArtifactId: "vol-crlm-1005",
      idempotencyKey: "crlm-ct-import",
    })
    const segImport = await project.segmentations.importFromDirectory({
      volume: studyImport.volume,
      path: segDir,
      name: "CRLM-CT-1005 Reference SEG",
      segmentationArtifactId: "seg-crlm-1005",
      idempotencyKey: "crlm-seg-import",
    })
    expect(segImport.approvedHead).toBeNull()
    expect(segImport.segmentCount).toBeGreaterThanOrEqual(4)

    const liverSeg = segImport.segments.find((s) =>
      s.label.toLowerCase().includes("liver"),
    )!
    const tumor1Seg = segImport.segments.find((s) =>
      s.label.toLowerCase().includes("tumor"),
    )!
    expect(liverSeg).toBeDefined()
    expect(tumor1Seg).toBeDefined()
    expect(tumor1Seg.bboxIjk).not.toBeNull()

    // 2. First review: submit unmodified CRLM-CT-1005 reference segmentation (baseApproved=null, isEmptyDiff=true)
    await project.drafts.create({
      base: segImport.segmentation,
      draftId: "draft-crlm-ref",
      idempotencyKey: "crlm-draft-ref",
    })
    const valRef = await readerProject.reviews.validateCandidate({
      candidate: segImport.segmentation,
      draftId: "draft-crlm-ref",
    })
    expect(valRef.passed).toBe(true)
    expect(valRef.contentHash).toBe(segImport.contentDigestSha256)

    const refReview = await project.drafts.submitReview({
      draftId: "draft-crlm-ref",
      expectedCandidate: segImport.segmentation,
      validationId: valRef.validationId,
      expectedContentHash: valRef.contentHash,
      note: "CRLM-CT-1005 unmodified reference segmentation first review",
      idempotencyKey: "crlm-submit-ref",
    })
    expect(refReview.draft.status).toBe("submitted")
    expect(refReview.review.baseApproved).toBeNull()
    expect(refReview.review.summary.isEmptyDiff).toBe(true)
    expect(refReview.review.perSegmentDiffs).toHaveLength(segImport.segmentCount)

    // 3. New draft: hide overlapping Liver via display state, edit Tumor_1 on 2 slices
    const editDraft = await project.drafts.create({
      base: segImport.segmentation,
      draftId: "draft-crlm-edit",
      idempotencyKey: "crlm-draft-edit",
    })

    const dispHidden = await project.drafts.updateSegmentSemantics({
      draftId: "draft-crlm-edit",
      expectedHead: editDraft.head,
      segmentId: liverSeg.segmentId,
      displayState: { hiddenSegmentIds: [liverSeg.segmentId] },
      idempotencyKey: "crlm-hide-liver",
    })
    expect(dispHidden.contentDigestSha256).toBe(segImport.contentDigestSha256)

    const [tx0, tx1, ty0, ty1, tz0, tz1] = tumor1Seg.bboxIjk!
    const zPaint = Math.min(tz0 + 1, tz1 - 1)
    const zSecond = Math.min(zPaint + 1, segImport.regularGrid.dimensionsXYZ[2] - 1)
    const v2w = segImport.regularGrid.voxelToWorld

    // Paint near boundary of Tumor_1 on zPaint and zSecond
    const p1 = voxelToLps(v2w, Math.min(tx1 + 2, 500), Math.floor((ty0 + ty1) / 2), zPaint)
    const p2 = voxelToLps(v2w, Math.floor((tx0 + tx1) / 2), Math.floor((ty0 + ty1) / 2), zSecond)

    const s1 = await project.drafts.applyStroke({
      draftId: "draft-crlm-edit",
      expectedHead: dispHidden.head,
      segmentId: tumor1Seg.segmentId,
      operation: "paint",
      plane: "axial",
      sliceIndex: zPaint,
      pointsLPS: [p1],
      radiusMm: 3.0,
      idempotencyKey: "crlm-stroke-1",
    })
    expect(s1.addedVoxels).toBeGreaterThan(0)

    const s2 = await project.drafts.applyStroke({
      draftId: "draft-crlm-edit",
      expectedHead: s1.head,
      segmentId: tumor1Seg.segmentId,
      operation: "erase",
      plane: "axial",
      sliceIndex: zSecond,
      pointsLPS: [p2],
      radiusMm: 2.5,
      idempotencyKey: "crlm-stroke-2",
    })
    expect(s2.removedVoxels).toBeGreaterThan(0)

    // Validate & submit via CLI
    const cliVal = await runCli(
      [
        "review",
        "validate",
        "--candidate",
        `seg-crlm-1005@${s2.head.revision}`,
        "--draft",
        "draft-crlm-edit",
        "--json",
      ],
      readerCliEnv,
    )
    expect(cliVal.exitCode).toBe(0)
    const valEdit = ReviewValidateCandidateOutputSchema.parse(
      JSON.parse(cliVal.stdout).data,
    )
    expect(valEdit.passed).toBe(true)

    const cliSub = await runCli(
      [
        "draft",
        "submit-review",
        "--draft",
        "draft-crlm-edit",
        "--candidate",
        `seg-crlm-1005@${s2.head.revision}`,
        "--validation",
        valEdit.validationId,
        "--content-hash",
        valEdit.contentHash,
        "--note",
        "CRLM-CT-1005 partial Tumor_1 refinement with Liver hidden",
        "--idempotency-key",
        "crlm-cli-submit-edit",
        "--json",
      ],
      cliEnv,
    )
    expect(cliSub.exitCode).toBe(0)
    const cliSubRaw = JSON.parse(cliSub.stdout) as { ok: true; data: unknown }
    expect(hasLeakedPath(cliSubRaw)).toBe(false)
    const editReview = DraftSubmitReviewOutputSchema.parse(cliSubRaw.data)

    // Verify whole collection preserved & hidden overlapping Liver has 0 diff
    expect(editReview.review.perSegmentDiffs).toHaveLength(segImport.segmentCount)
    expect(editReview.review.summary.changedSegmentCount).toBe(1)
    const crlmLiverDiff = editReview.review.perSegmentDiffs.find(
      (s) => s.segmentId === liverSeg.segmentId,
    )!
    const crlmTumorDiff = editReview.review.perSegmentDiffs.find(
      (s) => s.segmentId === tumor1Seg.segmentId,
    )!
    expect(crlmLiverDiff.unchanged).toBe(true)
    expect(crlmLiverDiff.addedVoxels).toBe(0)
    expect(crlmLiverDiff.removedVoxels).toBe(0)
    expect(crlmLiverDiff.voxelCountBefore).toBe(liverSeg.voxelCount)
    expect(crlmLiverDiff.voxelCountAfter).toBe(liverSeg.voxelCount)

    // Independent slice-by-slice recount via segmentation.readMask
    const recountedSlices = []
    for (const z of crlmTumorDiff.changedSlices) {
      recountedSlices.push(
        await independentRecountSliceDiff({
          project: readerProject,
          segId: "seg-crlm-1005",
          baseRev: 1,
          candRev: s2.head.revision,
          segmentId: tumor1Seg.segmentId,
          zIndex: z,
          dimsXYZ: segImport.regularGrid.dimensionsXYZ,
        }),
      )
    }
    expect(crlmTumorDiff.perSliceDiffs).toEqual(recountedSlices)
    expect(crlmTumorDiff.addedVoxels).toBe(
      recountedSlices.reduce((acc, s) => acc + s.addedVoxels, 0),
    )
    expect(crlmTumorDiff.removedVoxels).toBe(
      recountedSlices.reduce((acc, s) => acc + s.removedVoxels, 0),
    )

    // CLI review inspect matches SDK review.inspect 100%
    const cliInsp = await runCli(
      [
        "review",
        "inspect",
        "--review",
        editReview.reviewId,
        "--per-slice",
        "--json",
      ],
      readerCliEnv,
    )
    expect(cliInsp.exitCode).toBe(0)
    const cliInspParsed = ReviewInspectOutputSchema.parse(
      JSON.parse(cliInsp.stdout).data,
    )
    const sdkInspParsed = await readerProject.reviews.inspect(
      editReview.reviewId,
    )
    expect(cliInspParsed).toEqual(sdkInspParsed)
    expect(hasLeakedPath(cliInspParsed)).toBe(false)

    // Write sanitized evidence snapshot to .scratch/ms-34/crlm-evidence.json (gitignored)
    const scratchDir = resolve(REPO_ROOT, ".scratch", "ms-34")
    mkdirSync(scratchDir, { recursive: true })
    writeFileSync(
      join(scratchDir, "crlm-evidence.json"),
      `${JSON.stringify(
        {
          dataset: "TCIA CRLM-CT-1005",
          dimensionsXYZ: segImport.regularGrid.dimensionsXYZ,
          segmentCount: segImport.segmentCount,
          referenceReview: {
            reviewId: refReview.reviewId,
            draftId: refReview.draftId,
            draftStatus: refReview.draft.status,
            baseApproved: refReview.review.baseApproved,
            comparisonBaseline: refReview.review.comparisonBaseline,
            candidate: refReview.review.candidate,
            contentHash: refReview.review.contentHash,
            validationId: refReview.review.validationId,
            validationPassed: refReview.review.validationReport.passed,
            summary: refReview.review.summary,
          },
          partialEditReview: {
            reviewId: editReview.reviewId,
            draftId: editReview.draftId,
            draftStatus: editReview.draft.status,
            baseApproved: editReview.review.baseApproved,
            comparisonBaseline: editReview.review.comparisonBaseline,
            candidate: editReview.review.candidate,
            contentHash: editReview.review.contentHash,
            validationId: editReview.review.validationId,
            validationPassed: editReview.review.validationReport.passed,
            checks: editReview.review.validationReport.checks.map((c) => ({
              kind: c.kind,
              passed: c.passed,
              message: c.message,
            })),
            summary: editReview.review.summary,
            perSegmentDiffs: editReview.review.perSegmentDiffs,
            independentSliceRecount: recountedSlices,
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    )
  }, 180_000)
})

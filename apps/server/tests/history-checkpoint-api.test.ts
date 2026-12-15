import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  CheckpointCompactOutputSchema,
  type CheckpointFaultMode,
  DraftInspectOutputSchema,
  DraftRedoOutputSchema,
  DraftUndoOutputSchema,
  HistoryDiffOutputSchema,
  HistoryRestoreOutputSchema,
  SERVICE_PERMISSIONS,
  SegmentationInspectOutputSchema,
  SegmentationPayloadSchema,
  type Vec3,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { WorkspaceStore } from "@medical-spatial/core"
import {
  createClient,
  isAsyncOperationResponse,
} from "@medical-spatial/sdk"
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

function synthesizeAnisotropicNiftiCase(outRoot: string): {
  volPath: string
  masksDir: string
  liverVoxels: number
  tumorVoxels: number
} {
  const script = `
import json, pathlib, sys
import numpy as np
from medical_spatial_engine.nifti_io import write_nifti_file

root = pathlib.Path(sys.argv[1])
masks_dir = root / "masks"
masks_dir.mkdir(parents=True, exist_ok=True)

nx, ny, nz = 48, 40, 12
vol = np.zeros((nz, ny, nx), dtype=np.int16)
vol[3:9, 8:32, 10:38] = 60

affine_ras = np.array([
    [-0.5,  0.0, 0.0,  100.0],
    [ 0.0, -1.0, 0.0,   50.0],
    [ 0.0,  0.0, 2.0,  -20.0],
    [ 0.0,  0.0, 0.0,    1.0],
], dtype=np.float64)

vol_path = root / "liver_ct.nii.gz"
write_nifti_file(vol_path, vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[3:9, 8:32, 10:38] = 1
tumor = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor[5:8, 16:24, 18:28] = 1

write_nifti_file(masks_dir / "liver.nii.gz", liver, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(masks_dir / "tumor_1.nii.gz", tumor, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

print(json.dumps({
    "volPath": str(vol_path),
    "masksDir": str(masks_dir),
    "liverVoxels": int(np.count_nonzero(liver)),
    "tumorVoxels": int(np.count_nonzero(tumor)),
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", script, outRoot], {
    cwd: ENGINE_DIR,
    encoding: "utf8",
  })
  return JSON.parse(stdout.trim())
}

async function startHistoryService(params: {
  workspaceDir: string
  workspaceId: string
  allowedImportRoots: string[]
  compactionDelayMs?: number
  getFaultMode?: () => CheckpointFaultMode | undefined
  autoTrigger?: boolean
  maxStrokes?: number
}) {
  const svc = await ensureWorkspaceService({
    workspaceDir: params.workspaceDir,
    workspaceId: params.workspaceId,
    hostName: "ms21-api-host",
    mode: "standalone",
    port: 0,
    persistentWorker: true,
    allowedImportRoots: params.allowedImportRoots,
    checkpointPolicy: {
      maxStrokes: params.maxStrokes ?? 64,
      compactionDelayMs: params.compactionDelayMs ?? 0,
      autoTrigger: params.autoTrigger ?? false,
      getFaultMode: params.getFaultMode,
    },
    initialCredentials: [
      {
        principal: {
          actorId: "researcher-alice",
          principalKind: "cli",
          allowedWorkspaces: [params.workspaceId],
          allowedProjects: [`${params.workspaceId}:proj-liver`],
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
          actorId: "viewer-readonly",
          principalKind: "cli",
          allowedWorkspaces: [params.workspaceId],
          allowedProjects: [`${params.workspaceId}:proj-liver`],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ASSET_READ,
          ],
        },
      },
    ],
  })

  if (!svc.isOwner) {
    throw new Error("Expected owned workspace service.")
  }
  runningServices.push(svc)
  return {
    svc,
    baseUrl: svc.baseUrl,
    aliceToken: svc.issuedCredentials[0].token,
    readonlyToken: svc.issuedCredentials[1].token,
  }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    try {
      await svc.stop()
    } catch {
      // ignore if already stopped
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-21 End-to-End Auditable Undo/Redo, Diff/Restore, Background Compaction & Fault Recovery (HTTP + SDK + CLI + Real Python Worker)", () => {
  it(
    "executes full undo -> redo -> new draw (branch-safe redo invalidation) -> history.diff -> history.restore -> background compaction with concurrent strokes -> corrupt/interrupted recovery -> service restart verification",
    async () => {
      const dataDir = makeTempDir("ms21-e2e-data-")
      const wsDir = makeTempDir("ms21-e2e-ws-")
      const fixtures = synthesizeAnisotropicNiftiCase(dataDir)

      let faultMode: CheckpointFaultMode = "none"
      const first = await startHistoryService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms21-e2e",
        allowedImportRoots: [dataDir],
        compactionDelayMs: 400,
        getFaultMode: () => faultMode,
        autoTrigger: false,
      })

      const store = first.svc.workspaceRegistry.getMountedWorkspace("ws-ms21-e2e").store
      store.createProject({ projectId: "proj-liver", name: "MS-21 E2E Liver" })

      const aliceSdk = createClient({
        baseUrl: first.baseUrl,
        token: first.aliceToken,
        workspaceId: "ws-ms21-e2e",
        projectId: "proj-liver",
      })
      const roSdk = createClient({
        baseUrl: first.baseUrl,
        token: first.readonlyToken,
        workspaceId: "ws-ms21-e2e",
        projectId: "proj-liver",
      })
      const aliceProj = aliceSdk.projects.open("proj-liver")
      const roProj = roSdk.projects.open("proj-liver")

      const cliEnvAlice = {
        MS_SERVICE_URL: first.baseUrl,
        MS_TOKEN: first.aliceToken,
        MS_WORKSPACE_ID: "ws-ms21-e2e",
        MS_PROJECT_ID: "proj-liver",
      }
      const cliEnvRo = {
        MS_SERVICE_URL: first.baseUrl,
        MS_TOKEN: first.readonlyToken,
        MS_WORKSPACE_ID: "ws-ms21-e2e",
        MS_PROJECT_ID: "proj-liver",
      }

      // 1. Import NIfTI volume + overlapping 2-segment mask
      const vol = await aliceProj.nifti.importVolume({
        source: { kind: "path", path: fixtures.volPath },
        name: "MS-21 CT",
        intensityUnit: "HU",
        idempotencyKey: "ms21-vol",
      })
      const seg = await aliceProj.nifti.importMask({
        referenceVolume: vol.volume,
        source: { kind: "directory", path: fixtures.masksDir },
        segments: [
          { segmentId: "seg-1-liver", segmentNumber: 1, label: "Liver", fileName: "liver.nii.gz" },
          { segmentId: "seg-2-tumor-1", segmentNumber: 2, label: "Tumor_1", fileName: "tumor_1.nii.gz" },
        ],
        name: "MS-21 Ref Seg",
        idempotencyKey: "ms21-seg",
      })
      const segBase = seg.segmentation
      const grid = seg.referenceGrid

      const draft = await aliceProj.drafts.create({
        base: segBase,
        idempotencyKey: "ms21-draft-1",
      })
      const draftId = draft.draft.draftId

      // 2. Apply 2 real physical-mm strokes via SDK (expanding bbox & touching overlap edge)
      const pt1 = voxelToLps(grid.voxelToWorld, 31, 20, 6)
      const stroke1 = await aliceProj.drafts.applyStroke({
        draftId,
        expectedHead: segBase,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 6,
        pointsLPS: [pt1],
        radiusMm: 2.0,
        idempotencyKey: "ms21-s1",
      })
      expect(stroke1.head).toEqual({ id: segBase.id, revision: 2 })
      expect(stroke1.addedVoxels).toBeGreaterThan(0)

      const pt2 = voxelToLps(grid.voxelToWorld, 12, 12, 4) // outside previous tumor bbox -> bbox expansion!
      const stroke2 = await aliceProj.drafts.applyStroke({
        draftId,
        expectedHead: stroke1.head,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 4,
        pointsLPS: [pt2],
        radiusMm: 1.5,
        idempotencyKey: "ms21-s2",
      })
      expect(stroke2.head).toEqual({ id: segBase.id, revision: 3 })

      const r1Inspect = await roProj.segmentations.inspect(segBase.id, 1)
      const r2Inspect = await roProj.segmentations.inspect(segBase.id, 2)
      const r3Inspect = await roProj.segmentations.inspect(segBase.id, 3)

      // 3. Read-only token rejected on draft.undo (403 PERMISSION_DENIED)
      await expect(
        roProj.drafts.undo({
          draftId,
          expectedHead: stroke2.head,
          idempotencyKey: "ro-undo-deny",
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

      // 4. Auditable Undo via CLI: r3 -> r4 (reverts stroke 2, matches r2 logical digest!)
      const cliUndo = await runCli(
        [
          "draft",
          "undo",
          "--draft",
          draftId,
          "--expected-head",
          `${stroke2.head.id}@${stroke2.head.revision}`,
          "--idempotency-key",
          "ms21-cli-undo-1",
          "--json",
        ],
        cliEnvAlice,
      )
      expect(cliUndo.exitCode).toBe(0)
      const undoJson = JSON.parse(cliUndo.stdout)
      expect(hasLeakedPath(undoJson)).toBe(false)
      const undoData = DraftUndoOutputSchema.parse(undoJson.data)
      expect(undoData.head).toEqual({ id: segBase.id, revision: 4 })
      expect(undoData.revertedRevision).toEqual(stroke2.head)
      expect(undoData.preValueVerified).toBe(true)
      expect(undoData.segmentationLogicalDigestSha256).toBe(
        r2Inspect.segmentationLogicalDigestSha256,
      )

      // 5. Auditable Redo via CLI: r4 -> r5 (reapplies stroke 2, matches r3 logical digest!)
      const cliRedo = await runCli(
        [
          "draft",
          "redo",
          "--draft",
          draftId,
          "--expected-head",
          `${undoData.head.id}@${undoData.head.revision}`,
          "--idempotency-key",
          "ms21-cli-redo-1",
          "--json",
        ],
        cliEnvAlice,
      )
      expect(cliRedo.exitCode).toBe(0)
      const redoJson = JSON.parse(cliRedo.stdout)
      expect(hasLeakedPath(redoJson)).toBe(false)
      const redoData = DraftRedoOutputSchema.parse(redoJson.data)
      expect(redoData.head).toEqual({ id: segBase.id, revision: 5 })
      expect(redoData.reappliedRevision).toEqual(stroke2.head)
      expect(redoData.segmentationLogicalDigestSha256).toBe(
        r3Inspect.segmentationLogicalDigestSha256,
      )

      // 6. Undo again via SDK (r5 -> r6) and then NEW DRAW (r6 -> r7) -> invalidates redo branch!
      const undo2 = await aliceProj.drafts.undo({
        draftId,
        expectedHead: redoData.head,
        idempotencyKey: "ms21-sdk-undo-2",
      })
      expect(undo2.head).toEqual({ id: segBase.id, revision: 6 })

      const pt3 = voxelToLps(grid.voxelToWorld, 34, 24, 7)
      const stroke3 = await aliceProj.drafts.applyStroke({
        draftId,
        expectedHead: undo2.head,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 7,
        pointsLPS: [pt3],
        radiusMm: 1.5,
        idempotencyKey: "ms21-s3-new-branch",
      })
      expect(stroke3.head).toEqual({ id: segBase.id, revision: 7 })

      // Redo MUST reject with REDO_BRANCH_INVALIDATED (CLI exitCode 2, SDK 400)!
      const cliRedoBlocked = await runCli(
        [
          "draft",
          "redo",
          "--draft",
          draftId,
          "--expected-head",
          `${stroke3.head.id}@${stroke3.head.revision}`,
          "--idempotency-key",
          "ms21-redo-blocked",
          "--json",
        ],
        cliEnvAlice,
      )
      expect(cliRedoBlocked.exitCode).toBe(2)
      const blockedJson = JSON.parse(cliRedoBlocked.stdout)
      expect(blockedJson.ok).toBe(false)
      expect(blockedJson.error.code).toBe("INVALID_ARGUMENT")
      expect(blockedJson.error.details.reason).toBe("REDO_BRANCH_INVALIDATED")
      expect(hasLeakedPath(blockedJson)).toBe(false)

      // 7. history.diff via CLI (read-only token allowed!) comparing r1 -> r7
      const cliDiff = await runCli(
        [
          "history",
          "diff",
          "--artifact",
          segBase.id,
          "--from",
          "1",
          "--to",
          "7",
          "--json",
        ],
        cliEnvRo,
      )
      expect(cliDiff.exitCode).toBe(0)
      const diffJson = JSON.parse(cliDiff.stdout)
      expect(hasLeakedPath(diffJson)).toBe(false)
      const diffData = HistoryDiffOutputSchema.parse(diffJson.data)
      expect(diffData.unchanged).toBe(false)
      expect(diffData.totals.addedVoxels).toBe(
        stroke1.addedVoxels + stroke3.addedVoxels,
      )
      expect(diffData.totals.removedVoxels).toBe(0)
      const liverDiff = diffData.segments.find((s) => s.segmentId === "seg-1-liver")!
      expect(liverDiff.unchanged).toBe(true)

      // 8. history.restore via CLI: restore r1 into new child revision r8!
      const cliRestore = await runCli(
        [
          "history",
          "restore",
          "--draft",
          draftId,
          "--expected-head",
          `${stroke3.head.id}@${stroke3.head.revision}`,
          "--from",
          "1",
          "--idempotency-key",
          "ms21-restore-r1",
          "--json",
        ],
        cliEnvAlice,
      )
      expect(cliRestore.exitCode).toBe(0)
      const restoreJson = JSON.parse(cliRestore.stdout)
      expect(hasLeakedPath(restoreJson)).toBe(false)
      const restoreData = HistoryRestoreOutputSchema.parse(restoreJson.data)
      expect(restoreData.changed).toBe(true)
      expect(restoreData.head).toEqual({ id: segBase.id, revision: 8 })
      expect(restoreData.restoredFrom).toEqual(segBase)
      const r8Inspect = await roProj.segmentations.inspect(segBase.id, 8)
      for (const s1 of r1Inspect.segments) {
        const s8 = r8Inspect.segments.find((x) => x.segmentId === s1.segmentId)!
        expect(s8.logicalMaskSha256).toBe(s1.logicalMaskSha256)
        expect(s8.voxelCount).toBe(s1.voxelCount)
      }

      // Restoring r1 AGAIN at r8 returns clean CONTENT_IDENTICAL no-change without r9!
      const restoreNoop = await aliceProj.history.restore({
        draftId,
        expectedHead: restoreData.head,
        restoreFrom: segBase,
        idempotencyKey: "ms21-restore-r1-noop",
      })
      expect(restoreNoop.changed).toBe(false)
      expect(restoreNoop.noChange).toBe(true)
      expect(restoreNoop.reason).toBe("CONTENT_IDENTICAL")
      expect(restoreNoop.head).toEqual(restoreData.head)

      // 9. Background checkpoint compaction on r8 + concurrent strokes r9, r10 while compaction runs!
      const asyncCompact = await aliceProj.executeOperation(
        "checkpoint.compact",
        { draftId },
        { idempotencyKey: "ms21-compact-r8" },
      )
      expect(isAsyncOperationResponse(asyncCompact)).toBe(true)
      const compactJobId = isAsyncOperationResponse(asyncCompact)
        ? asyncCompact.jobId
        : ""

      // Second compaction while first is running MUST fail with 409 CHECKPOINT_ALREADY_QUEUED
      await expect(
        aliceProj.executeOperation(
          "checkpoint.compact",
          { draftId },
          { idempotencyKey: "ms21-compact-duplicate" },
        ),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        httpStatus: 409,
        details: { reason: "CHECKPOINT_ALREADY_QUEUED" },
      })

      // Draft continues accepting strokes r9 and r10 concurrently while r8 compacts!
      const pt4 = voxelToLps(grid.voxelToWorld, 30, 18, 5)
      const stroke4 = await aliceProj.drafts.applyStroke({
        draftId,
        expectedHead: restoreData.head,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 5,
        pointsLPS: [pt4],
        radiusMm: 1.5,
        idempotencyKey: "ms21-concurrent-s4",
      })
      expect(stroke4.head).toEqual({ id: segBase.id, revision: 9 })

      const pt5 = voxelToLps(grid.voxelToWorld, 28, 22, 6)
      const stroke5 = await aliceProj.drafts.applyStroke({
        draftId,
        expectedHead: stroke4.head,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 6,
        pointsLPS: [pt5],
        radiusMm: 1.5,
        idempotencyKey: "ms21-concurrent-s5",
      })
      expect(stroke5.head).toEqual({ id: segBase.id, revision: 10 })

      const finishedCompact = await aliceSdk.waitForJob(compactJobId, {
        workspaceId: "ws-ms21-e2e",
      })
      expect(finishedCompact.status).toBe("succeeded")
      const compactOut = CheckpointCompactOutputSchema.parse(finishedCompact.result)
      expect(compactOut.compactedRevision).toEqual({ id: segBase.id, revision: 8 })
      expect(compactOut.totalPatchesReplayed).toBe(7)
      expect(compactOut.checkpointStatus.checkpointAnchorRevision).toBe(8)
      expect(compactOut.checkpointStatus.patchesSinceCheckpoint).toBe(2) // r9 & r10!
      expect(hasLeakedPath(compactOut)).toBe(false)

      // 10. Interrupted compaction & corrupted compacted chunk preserve old anchor r8 + intact chain!
      faultMode = "interrupt"
      await expect(
        aliceProj.drafts.compactCheckpoint({
          draftId,
          idempotencyKey: "ms21-compact-interrupt",
        }),
      ).rejects.toMatchObject({
        code: "WORKER_FAILED",
        details: { reason: "CHECKPOINT_WRITE_INTERRUPTED", intactOldChainPreserved: true },
      })

      faultMode = "corrupt-chunk"
      await expect(
        aliceProj.drafts.compactCheckpoint({
          draftId,
          idempotencyKey: "ms21-compact-corrupt-chunk",
        }),
      ).rejects.toMatchObject({
        code: "CORRUPT_ASSET",
        details: { intactOldChainPreserved: true },
      })

      // 11. REAL on-disk bit-flip of r10's Tumor_1 D05 checkpoint asset in CAS!
      // draft.undo on r10 detects CORRUPT_ASSET, falls back along intact old chain (r9 -> r10),
      // verifies pre-value, undoes r10 into r11 matching r9 digest 100%, with explicit diagnostics!
      const r9Inspect = await roProj.segmentations.inspect(segBase.id, 9)
      const r10Payload = SegmentationPayloadSchema.parse(
        store.getRevision(stroke5.head)!.payload,
      )
      const r10TumorAssetId = r10Payload.segments.find(
        (s) => s.segmentId === "seg-2-tumor-1",
      )!.checkpointAssetId!
      const r10DiskPath = store.getAssetDiskPath(r10TumorAssetId)!.diskPath
      const r10OrigBytes = readFileSync(r10DiskPath)
      const r10Flipped = Buffer.from(r10OrigBytes)
      r10Flipped[0] ^= 0xff
      writeFileSync(r10DiskPath, r10Flipped)

      const recoveredUndo = await aliceProj.drafts.undo({
        draftId,
        expectedHead: stroke5.head,
        idempotencyKey: "ms21-recover-from-corrupt-r10",
      })
      expect(recoveredUndo.head).toEqual({ id: segBase.id, revision: 11 })
      expect(recoveredUndo.preValueVerified).toBe(true)
      expect(recoveredUndo.segmentationLogicalDigestSha256).toBe(
        r9Inspect.segmentationLogicalDigestSha256,
      )
      expect(recoveredUndo.recoveryDiagnostics).toHaveLength(1)
      expect(recoveredUndo.recoveryDiagnostics[0].code).toBe("CORRUPT_ASSET")
      expect(recoveredUndo.recoveryDiagnostics[0].recoveredFromOldChain).toBe(true)
      expect(recoveredUndo.recoveryDiagnostics[0].fallbackAnchorRevision).toBe(9)
      expect(hasLeakedPath(recoveredUndo)).toBe(false)

      // Repair corrupted r10 CAS file exclusively through checkpoint.compact (NO manual file restore!)
      faultMode = "none"
      const repairCompact = await aliceProj.drafts.compactCheckpoint({
        draftId,
        targetRevision: stroke5.head,
        idempotencyKey: "ms21-compact-repair-r10",
      })
      expect(repairCompact.status).toBe("succeeded")
      expect(repairCompact.output.compactedRevision).toEqual(stroke5.head)
      const repairedR10Seg = repairCompact.output.segments.find(
        (s) => s.segmentId === "seg-2-tumor-1",
      )!
      expect(repairedR10Seg.checkpointAssetId).toBe(r10TumorAssetId)

      // Verify GET /v1/assets/<checkpointAssetId> returns the exact repaired verified D05 checkpoint bytes!
      const assetHttpRes = await fetch(
        `${first.baseUrl}/v1/assets/${encodeURIComponent(repairedR10Seg.checkpointAssetId!)}?workspaceId=ws-ms21-e2e`,
        {
          headers: {
            Authorization: `Bearer ${first.readonlyToken}`,
            "X-MS-Protocol-Version": "1",
          },
        },
      )
      expect(assetHttpRes.status).toBe(200)
      const fetchedR10Bytes = Buffer.from(await assetHttpRes.arrayBuffer())
      expect(fetchedR10Bytes.equals(r10OrigBytes)).toBe(true)

      // Explicit CLI checkpoint compaction on r11
      const cliCkpt = await runCli(
        [
          "draft",
          "checkpoint",
          "--draft",
          draftId,
          "--idempotency-key",
          "ms21-cli-ckpt-r11",
          "--json",
        ],
        cliEnvAlice,
      )
      expect(cliCkpt.exitCode).toBe(0)
      const cliCkptBody = JSON.parse(cliCkpt.stdout)
      expect(cliCkptBody.ok).toBe(true)
      expect(cliCkptBody.data.compactedRevision).toEqual({ id: segBase.id, revision: 11 })
      expect(hasLeakedPath(cliCkptBody)).toBe(false)

      // Subsequent stroke on r11 succeeds cleanly after compaction & CAS repair!
      const strokeAfterRepair = await aliceProj.drafts.applyStroke({
        draftId,
        expectedHead: recoveredUndo.head,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 7,
        pointsLPS: [voxelToLps(grid.voxelToWorld, 34, 24, 7)],
        radiusMm: 1.5,
        idempotencyKey: "ms21-stroke-after-repair-r12",
      })
      expect(strokeAfterRepair.head).toEqual({ id: segBase.id, revision: 12 })

      // Undo r12 -> r13 so final head matches r9 / r11 logical digest cleanly
      const undoAfterRepair = await aliceProj.drafts.undo({
        draftId,
        expectedHead: strokeAfterRepair.head,
        idempotencyKey: "ms21-undo-after-repair-r13",
      })
      expect(undoAfterRepair.head).toEqual({ id: segBase.id, revision: 13 })

      // --- 12. STOP CORE SERVICE, VERIFY CAS INTEGRITY, WIPE DERIVED CACHE, RESTART & RE-VERIFY ---
      await first.svc.stop()
      runningServices.pop()

      const verifyStore = WorkspaceStore.open({
        workspaceDir: wsDir,
        workspaceId: "ws-ms21-e2e",
      })
      try {
        expect(verifyStore.verifyWorkspace().ok).toBe(true)
      } finally {
        verifyStore.close()
      }

      rmSync(join(wsDir, "cache", "derived"), { recursive: true, force: true })

      const restarted = await startHistoryService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms21-e2e",
        allowedImportRoots: [dataDir],
        autoTrigger: false,
      })
      const cliEnvRoRestarted = {
        MS_SERVICE_URL: restarted.baseUrl,
        MS_TOKEN: restarted.readonlyToken,
        MS_WORKSPACE_ID: "ws-ms21-e2e",
        MS_PROJECT_ID: "proj-liver",
      }

      // Inspect draft after restart via CLI
      const cliInspectRestarted = await runCli(
        ["draft", "inspect", "--draft", draftId, "--json"],
        cliEnvRoRestarted,
      )
      expect(cliInspectRestarted.exitCode).toBe(0)
      const inspectAfter = DraftInspectOutputSchema.parse(
        JSON.parse(cliInspectRestarted.stdout).data,
      )
      expect(inspectAfter.draft.head).toEqual({ id: segBase.id, revision: 13 })
      expect(hasLeakedPath(inspectAfter)).toBe(false)

      // Verify historical revisions r1, r2, r3, r8 (with restoredFrom!), r11 all remain readable with 100% identical digests!
      const restartedClient = createClient({
        baseUrl: restarted.baseUrl,
        token: restarted.readonlyToken,
        workspaceId: "ws-ms21-e2e",
        projectId: "proj-liver",
      })
      const restartedProj = restartedClient.projects.open("proj-liver")

      const r1After = await restartedProj.segmentations.inspect(segBase.id, 1)
      const r2After = await restartedProj.segmentations.inspect(segBase.id, 2)
      const r3After = await restartedProj.segmentations.inspect(segBase.id, 3)
      const r8Detail = await restartedProj.artifacts.getRevision(segBase.id, 8)
      const r11After = SegmentationInspectOutputSchema.parse(
        await restartedProj.segmentations.inspect(segBase.id, 11),
      )

      expect(r1After.segmentationLogicalDigestSha256).toBe(
        r1Inspect.segmentationLogicalDigestSha256,
      )
      expect(r2After.segmentationLogicalDigestSha256).toBe(
        r2Inspect.segmentationLogicalDigestSha256,
      )
      expect(r3After.segmentationLogicalDigestSha256).toBe(
        r3Inspect.segmentationLogicalDigestSha256,
      )
      expect(r8Detail.revision.restoredFrom).toEqual(segBase)
      expect(r11After.segmentationLogicalDigestSha256).toBe(
        r9Inspect.segmentationLogicalDigestSha256,
      )
      // Liver segment remained 100% untouched throughout the entire lifecycle!
      expect(
        r11After.segments.find((s) => s.segmentId === "seg-1-liver")!.voxelCount,
      ).toBe(fixtures.liverVoxels)

      // history.diff across restart via CLI confirms r1 vs r8 is unchanged=true!
      const cliDiffRestarted = await runCli(
        [
          "history",
          "diff",
          "--artifact",
          segBase.id,
          "--from",
          "1",
          "--to",
          "8",
          "--json",
        ],
        cliEnvRoRestarted,
      )
      expect(cliDiffRestarted.exitCode).toBe(0)
      const diffRestarted = HistoryDiffOutputSchema.parse(
        JSON.parse(cliDiffRestarted.stdout).data,
      )
      expect(diffRestarted.unchanged).toBe(true)
    },
    120_000,
  )
})

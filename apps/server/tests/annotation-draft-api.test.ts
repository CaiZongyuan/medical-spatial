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
  DraftInspectOutputSchema,
  DraftListOutputSchema,
  SERVICE_PERMISSIONS,
  SegmentationInspectOutputSchema,
  type Vec3,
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

function findCrlmDataRoot(): string | null {
  let current = REPO_ROOT
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = resolve(current, ".scratch", "data", "tcia-crlm")
    if (existsSync(resolve(candidate, "ct")) && existsSync(resolve(candidate, "seg"))) {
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

function voxelToLps(voxelToWorld: readonly number[], x: number, y: number, z: number): Vec3 {
  return [
    voxelToWorld[0] * x + voxelToWorld[1] * y + voxelToWorld[2] * z + voxelToWorld[3],
    voxelToWorld[4] * x + voxelToWorld[5] * y + voxelToWorld[6] * z + voxelToWorld[7],
    voxelToWorld[8] * x + voxelToWorld[9] * y + voxelToWorld[10] * z + voxelToWorld[11],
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
  overlapVoxels: number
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

# Anisotropic spacing: 0.5 mm (X) x 1.0 mm (Y) x 2.0 mm (Z)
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
tumor[5:8, 16:24, 18:28] = 1  # fully inside liver

write_nifti_file(masks_dir / "liver.nii.gz", liver, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(masks_dir / "tumor_1.nii.gz", tumor, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

print(json.dumps({
    "volPath": str(vol_path),
    "masksDir": str(masks_dir),
    "liverVoxels": int(np.count_nonzero(liver)),
    "tumorVoxels": int(np.count_nonzero(tumor)),
    "overlapVoxels": int(np.count_nonzero((liver > 0) & (tumor > 0))),
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", script, outRoot], {
    cwd: ENGINE_DIR,
    encoding: "utf8",
  })
  return JSON.parse(stdout.trim())
}

async function startDraftService(params: {
  workspaceDir: string
  workspaceId: string
  allowedImportRoots: string[]
}) {
  const svc = await ensureWorkspaceService({
    workspaceDir: params.workspaceDir,
    workspaceId: params.workspaceId,
    hostName: "ms20-api-host",
    mode: "standalone",
    port: 0,
    persistentWorker: true,
    allowedImportRoots: params.allowedImportRoots,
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
          actorId: "researcher-bob",
          principalKind: "cli",
          allowedWorkspaces: [params.workspaceId],
          allowedProjects: [`${params.workspaceId}:proj-liver`],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.WORKSPACE_WRITE,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_WRITE,
            SERVICE_PERMISSIONS.ASSET_READ,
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
    bobToken: svc.issuedCredentials[1].token,
    readonlyToken: svc.issuedCredentials[2].token,
  }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    try {
      await svc.stop()
    } catch {
      // ignore if already stopped in restart test
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-20 End-to-End Draft & Physical-mm Stroke API (HTTP + SDK + CLI + Real Worker)", () => {
  it(
    "runs 2 parallel drafts from NIfTI reference segmentation, 3 strokes (paint/erase/no-op), simultaneous clientPatch once, real REVISION_CONFLICT + STALE_OBSERVATION, 403 read-only, idempotency, and CLI query across service restart",
    async () => {
      const dataDir = makeTempDir("ms20-nifti-data-")
      const wsDir = makeTempDir("ms20-nifti-ws-")
      const fixtures = synthesizeAnisotropicNiftiCase(dataDir)

      const first = await startDraftService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms20-e2e",
        allowedImportRoots: [dataDir],
      })
      const store = first.svc.workspaceRegistry.getMountedWorkspace("ws-ms20-e2e").store
      store.createProject({ projectId: "proj-liver", name: "MS-20 NIfTI Liver" })

      const aliceSdk = createClient({
        baseUrl: first.baseUrl,
        token: first.aliceToken,
        workspaceId: "ws-ms20-e2e",
        projectId: "proj-liver",
      })
      const bobSdk = createClient({
        baseUrl: first.baseUrl,
        token: first.bobToken,
        workspaceId: "ws-ms20-e2e",
        projectId: "proj-liver",
      })
      const roSdk = createClient({
        baseUrl: first.baseUrl,
        token: first.readonlyToken,
        workspaceId: "ws-ms20-e2e",
        projectId: "proj-liver",
      })

      const aliceProj = aliceSdk.projects.open("proj-liver")
      const bobProj = bobSdk.projects.open("proj-liver")
      const roProj = roSdk.projects.open("proj-liver")

      // Import anisotropic NIfTI CT + 2-segment overlapping reference mask
      const volImported = await aliceProj.nifti.importVolume({
        source: { kind: "path", path: fixtures.volPath },
        name: "Anisotropic CT",
        intensityUnit: "HU",
        idempotencyKey: "ms20-vol-import",
      })
      const segImported = await aliceProj.nifti.importMask({
        referenceVolume: volImported.volume,
        source: { kind: "directory", path: fixtures.masksDir },
        segments: [
          { segmentId: "seg-1-liver", segmentNumber: 1, label: "Liver", fileName: "liver.nii.gz" },
          { segmentId: "seg-2-tumor-1", segmentNumber: 2, label: "Tumor_1", fileName: "tumor_1.nii.gz" },
        ],
        name: "Reference NIfTI Seg",
        idempotencyKey: "ms20-seg-import",
      })

      const segBase = segImported.segmentation
      const grid = segImported.referenceGrid
      expect(segImported.approvedHead).toBeNull()

      // Read-only token rejected with 403 PERMISSION_DENIED on draft.create
      await expect(
        roProj.drafts.create({ base: segBase, idempotencyKey: "ro-create" }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
      })

      // Open Draft A (Alice via SDK) and Draft B (Bob via CLI) from the EXACT same base seg@1
      const draftA = await aliceProj.drafts.create({
        base: segBase,
        idempotencyKey: "create-draft-a",
      })
      expect(draftA.base).toEqual(segBase)
      expect(draftA.baseApproved).toBeNull()
      expect(draftA.head).toEqual(segBase)
      expect(draftA.authorId).toBe("researcher-alice")

      const cliEnvBob = {
        MS_SERVICE_URL: first.baseUrl,
        MS_TOKEN: first.bobToken,
        MS_WORKSPACE_ID: "ws-ms20-e2e",
        MS_PROJECT_ID: "proj-liver",
      }
      const cliCreateB = await runCli(
        [
          "draft",
          "create",
          "--from",
          `${segBase.id}@${segBase.revision}`,
          "--idempotency-key",
          "create-draft-b",
          "--json",
        ],
        cliEnvBob,
      )
      expect(cliCreateB.exitCode).toBe(0)
      const draftBBody = JSON.parse(cliCreateB.stdout) as {
        ok: boolean
        data: { draft: { draftId: string; authorId: string; base: { id: string; revision: number }; baseApproved: null; head: { id: string; revision: number } } }
      }
      expect(draftBBody.ok).toBe(true)
      expect(draftBBody.data.draft.authorId).toBe("researcher-bob")
      expect(draftBBody.data.draft.draftId).not.toBe(draftA.draft.draftId)
      const draftBId = draftBBody.data.draft.draftId

      // Stroke 1 (Draft A, SDK): Paint Tumor_1 on z=6 at voxel (30, 20, 6) with radius 3.0 mm
      // + simultaneous clientPatch (applied strictly ONCE!)
      const pt1 = voxelToLps(grid.voxelToWorld, 30, 20, 6)
      const stroke1 = await aliceProj.drafts.applyStroke({
        draftId: draftA.draft.draftId,
        expectedHead: segBase,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 6,
        pointsLPS: [pt1],
        radiusMm: 3.0,
        expectedGrid: grid,
        roiIjk: [10, 38, 8, 32, 3, 9],
        clientPatch: { segmentId: "seg-2-tumor-1", encoding: "rle-xor", changedVoxelCount: 42 },
        idempotencyKey: "draft-a-stroke-1",
      })
      expect(stroke1.changed).toBe(true)
      expect(stroke1.noChange).toBe(false)
      expect(stroke1.addedVoxels).toBeGreaterThan(0)
      expect(stroke1.removedVoxels).toBe(0)
      expect(stroke1.head).toEqual({ id: segBase.id, revision: 2 })
      expect(stroke1.patch.authoritativeAppliedOnce).toBe(true)
      expect(stroke1.patch.clientPatchSuperseded).toBe(true)
      expect(stroke1.patch.patchAssetRef).not.toBeNull()
      expect(stroke1.recomputedSlices).toEqual([6])
      expect(hasLeakedPath(stroke1)).toBe(false)

      // Duplicate submission replay of Stroke 1 returns identical receipt with replayed=true & 0 new revisions
      const stroke1Replay = await aliceProj.drafts.applyStroke({
        draftId: draftA.draft.draftId,
        expectedHead: segBase,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 6,
        pointsLPS: [pt1],
        radiusMm: 3.0,
        expectedGrid: grid,
        roiIjk: [10, 38, 8, 32, 3, 9],
        clientPatch: { segmentId: "seg-2-tumor-1", encoding: "rle-xor", changedVoxelCount: 42 },
        idempotencyKey: "draft-a-stroke-1",
      })
      expect(stroke1Replay.replayed).toBe(true)
      expect(stroke1Replay.head).toEqual(stroke1.head)
      expect(stroke1Replay.receipt.operationId).toBe(stroke1.receipt.operationId)

      // Stroke 2 (Draft A, CLI): Erase Tumor_1 on z=6 at voxel (22, 20, 6) with radius 2.0 mm
      const pt2 = voxelToLps(grid.voxelToWorld, 22, 20, 6)
      const cliEnvAlice = {
        MS_SERVICE_URL: first.baseUrl,
        MS_TOKEN: first.aliceToken,
        MS_WORKSPACE_ID: "ws-ms20-e2e",
        MS_PROJECT_ID: "proj-liver",
      }
      const cliStroke2 = await runCli(
        [
          "draft",
          "stroke",
          "--draft",
          draftA.draft.draftId,
          "--expected-head",
          `${stroke1.head.id}@${stroke1.head.revision}`,
          "--segment",
          "seg-2-tumor-1",
          "--op",
          "erase",
          "--plane",
          "axial",
          "--slice",
          "6",
          "--points",
          pt2.join(","),
          "--radius-mm",
          "2.0",
          "--idempotency-key",
          "draft-a-stroke-2",
          "--json",
        ],
        cliEnvAlice,
      )
      expect(cliStroke2.exitCode).toBe(0)
      const stroke2Body = JSON.parse(cliStroke2.stdout) as {
        ok: boolean
        data: {
          head: { id: string; revision: number }
          addedVoxels: number
          removedVoxels: number
          recomputedSlices: number[]
          voxelCountAfter: number
        }
      }
      expect(stroke2Body.ok).toBe(true)
      expect(stroke2Body.data.head).toEqual({ id: segBase.id, revision: 3 })
      expect(stroke2Body.data.addedVoxels).toBe(0)
      expect(stroke2Body.data.removedVoxels).toBeGreaterThan(0)
      expect(stroke2Body.data.recomputedSlices).toEqual([6])
      expect(hasLeakedPath(stroke2Body)).toBe(false)

      // Stroke 3 (Draft A, SDK): No-op erase on already-erased interior voxel (22, 20, 6), radius 1.0 mm
      const stroke3 = await aliceProj.drafts.applyStroke({
        draftId: draftA.draft.draftId,
        expectedHead: stroke2Body.data.head,
        segmentId: "seg-2-tumor-1",
        operation: "erase",
        plane: "axial",
        sliceIndex: 6,
        pointsLPS: [pt2],
        radiusMm: 1.0,
        idempotencyKey: "draft-a-stroke-3-noop",
      })
      expect(stroke3.changed).toBe(false)
      expect(stroke3.noChange).toBe(true)
      expect(stroke3.addedVoxels).toBe(0)
      expect(stroke3.removedVoxels).toBe(0)
      expect(stroke3.head).toEqual(stroke2Body.data.head)

      // Verify Liver segment was 100% untouched across all 3 Tumor_1 strokes!
      const inspectedHeadA = await aliceProj.segmentations.inspect(
        stroke2Body.data.head.id,
        stroke2Body.data.head.revision,
      )
      const liverAfterA = inspectedHeadA.segments.find((s) => s.segmentId === "seg-1-liver")!
      expect(liverAfterA.voxelCount).toBe(fixtures.liverVoxels)

      // Independent Stroke on Draft B from seg@1 -> seg@4 (parent = 1!)
      const ptB = voxelToLps(grid.voxelToWorld, 14, 14, 6)
      const strokeB1 = await bobProj.drafts.applyStroke({
        draftId: draftBId,
        expectedHead: segBase,
        segmentId: "seg-2-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 6,
        pointsLPS: [ptB],
        radiusMm: 2.0,
        idempotencyKey: "draft-b-stroke-1",
      })
      expect(strokeB1.head).toEqual({ id: segBase.id, revision: 4 })
      expect(strokeB1.addedVoxels).toBeGreaterThan(0)

      // Real REVISION_CONFLICT on Draft A via CLI (stale expectedHead = seg@1 while head is seg@3)
      const cliConflict = await runCli(
        [
          "draft",
          "stroke",
          "--draft",
          draftA.draft.draftId,
          "--expected-head",
          `${segBase.id}@${segBase.revision}`,
          "--segment",
          "seg-2-tumor-1",
          "--op",
          "paint",
          "--plane",
          "axial",
          "--slice",
          "6",
          "--points",
          pt1.join(","),
          "--radius-mm",
          "1.5",
          "--idempotency-key",
          "draft-a-stale-conflict",
          "--json",
        ],
        cliEnvAlice,
      )
      expect(cliConflict.exitCode).toBe(5)
      const conflictJson = JSON.parse(cliConflict.stdout) as {
        ok: false
        error: { code: string; details: { expectedRevision: number; currentHeadRevision: number } }
      }
      expect(conflictJson.ok).toBe(false)
      expect(conflictJson.error.code).toBe("REVISION_CONFLICT")
      expect(conflictJson.error.details.expectedRevision).toBe(1)
      expect(conflictJson.error.details.currentHeadRevision).toBe(3)
      expect(hasLeakedPath(conflictJson)).toBe(false)

      // Real STALE_OBSERVATION on Draft A via SDK (HTTP 409)
      const staleOriginZ5 = voxelToLps(grid.voxelToWorld, 0, 0, 5)
      await expect(
        aliceProj.drafts.applyStroke({
          draftId: draftA.draft.draftId,
          expectedHead: stroke2Body.data.head,
          segmentId: "seg-2-tumor-1",
          operation: "paint",
          plane: "axial",
          sliceIndex: 6,
          pointsPixel: [[20, 20]],
          observation: {
            viewportRevision: 12,
            expectedViewportRevision: 12,
            plane: "axial",
            sliceIndex: 6,
            frameId: grid.spatial.frameId,
            originLPS: staleOriginZ5, // from slice 5 instead of 6!
            stepULPS: [grid.voxelToWorld[0], grid.voxelToWorld[4], grid.voxelToWorld[8]],
            stepVLPS: [grid.voxelToWorld[1], grid.voxelToWorld[5], grid.voxelToWorld[9]],
          },
          radiusMm: 2.0,
          idempotencyKey: "draft-a-stale-obs",
        }),
      ).rejects.toMatchObject({
        code: "STALE_OBSERVATION",
        httpStatus: 409,
      })

      // Read-only token CAN inspect Draft A & list drafts before restart
      const preRestartInspectA = await roProj.drafts.inspect(draftA.draft.draftId)
      expect(preRestartInspectA.totals.editCount).toBe(2)
      expect(preRestartInspectA.totals.addedVoxels).toBe(stroke1.addedVoxels)
      expect(preRestartInspectA.totals.removedVoxels).toBe(stroke2Body.data.removedVoxels)
      expect(preRestartInspectA.approvedHead).toBeNull()

      // --- STOP CORE SERVICE, WIPE DERIVED CACHE, AND RESTART ---
      await first.svc.stop()
      runningServices.pop()
      rmSync(join(wsDir, "cache", "derived"), { recursive: true, force: true })

      const restarted = await startDraftService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms20-e2e",
        allowedImportRoots: [dataDir],
      })
      const cliEnvReadOnlyRestarted = {
        MS_SERVICE_URL: restarted.baseUrl,
        MS_TOKEN: restarted.readonlyToken,
        MS_WORKSPACE_ID: "ws-ms20-e2e",
        MS_PROJECT_ID: "proj-liver",
      }

      // Independent CLI query after restart (read-only token!)
      const cliListAfter = await runCli(
        ["draft", "list", "--artifact", segBase.id, "--json"],
        cliEnvReadOnlyRestarted,
      )
      expect(cliListAfter.exitCode).toBe(0)
      const listedAfter = DraftListOutputSchema.parse(JSON.parse(cliListAfter.stdout).data)
      expect(listedAfter.totalCount).toBe(2)

      const cliInspectA = await runCli(
        ["draft", "inspect", "--draft", draftA.draft.draftId, "--json"],
        cliEnvReadOnlyRestarted,
      )
      expect(cliInspectA.exitCode).toBe(0)
      const inspectAAfter = DraftInspectOutputSchema.parse(
        JSON.parse(cliInspectA.stdout).data,
      )
      expect(inspectAAfter.draft.head).toEqual({ id: segBase.id, revision: 3 })
      expect(inspectAAfter.draft.base).toEqual(segBase)
      expect(inspectAAfter.approvedHead).toBeNull()
      expect(inspectAAfter.totals).toEqual(preRestartInspectA.totals)
      expect(inspectAAfter.edits).toHaveLength(2)
      expect(inspectAAfter.receipts).toHaveLength(4) // create + paint + erase + noop
      expect(inspectAAfter.sources).toHaveLength(2)
      expect(inspectAAfter.sources).toEqual(
        expect.arrayContaining([volImported.volume, stroke1.head]),
      )
      expect(hasLeakedPath(inspectAAfter)).toBe(false)

      const cliInspectB = await runCli(
        ["draft", "inspect", "--draft", draftBId, "--json"],
        cliEnvReadOnlyRestarted,
      )
      expect(cliInspectB.exitCode).toBe(0)
      const inspectBAfter = DraftInspectOutputSchema.parse(
        JSON.parse(cliInspectB.stdout).data,
      )
      expect(inspectBAfter.draft.head).toEqual({ id: segBase.id, revision: 4 })
      expect(inspectBAfter.headRevision.parentRevision).toBe(1)
      expect(inspectBAfter.edits).toHaveLength(1)
      expect(inspectBAfter.totals.addedVoxels).toBe(strokeB1.addedVoxels)

      // Segmentation inspect & readMask work seamlessly on edited NIfTI revisions after restart!
      const cliSegInspect = await runCli(
        [
          "segmentation",
          "inspect",
          "--segmentation",
          `${segBase.id}@3`,
          "--json",
        ],
        cliEnvReadOnlyRestarted,
      )
      expect(cliSegInspect.exitCode).toBe(0)
      const segInspectAfter = SegmentationInspectOutputSchema.parse(
        JSON.parse(cliSegInspect.stdout).data,
      )
      expect(segInspectAfter.approvedHead).toBeNull()
      expect(
        segInspectAfter.segments.find((s) => s.segmentId === "seg-2-tumor-1")
          ?.voxelCount,
      ).toBe(stroke2Body.data.voxelCountAfter)

      // Verify store integrity after restart
      const verify = restarted.svc.workspaceRegistry
        .getMountedWorkspace("ws-ms20-e2e")
        .store.verifyWorkspace()
      expect(verify.ok).toBe(true)
      expect(verify.missingAssetCount).toBe(0)
      expect(verify.corruptAssetCount).toBe(0)
    },
    120_000,
  )

  const crlmRoot = findCrlmDataRoot()
  const itCrlm = crlmRoot ? it : it.skip

  itCrlm(
    "executes real TCIA CRLM-CT-1005 2-draft / 3-stroke Tumor_1 workflow on z=87 without disturbing Liver, with conflict, staleness, idempotency, and post-restart CLI verification",
    async () => {
      const wsDir = makeTempDir("ms20-crlm-ws-")
      const segDir = resolve(crlmRoot!, "seg")
      const segFile = resolve(
        segDir,
        readdirSync(segDir).find((f) => f.toLowerCase().endsWith(".dcm"))!,
      )

      const first = await startDraftService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms20-crlm",
        allowedImportRoots: [crlmRoot!],
      })
      const store = first.svc.workspaceRegistry.getMountedWorkspace("ws-ms20-crlm").store
      store.createProject({ projectId: "proj-liver", name: "CRLM-CT-1005 Drafts" })

      const aliceProj = createClient({
        baseUrl: first.baseUrl,
        token: first.aliceToken,
        workspaceId: "ws-ms20-crlm",
        projectId: "proj-liver",
      }).projects.open("proj-liver")
      const bobProj = createClient({
        baseUrl: first.baseUrl,
        token: first.bobToken,
        workspaceId: "ws-ms20-crlm",
        projectId: "proj-liver",
      }).projects.open("proj-liver")

      const ct = await aliceProj.studies.importFromDirectory({
        directoryPath: resolve(crlmRoot!, "ct"),
        name: "CRLM-CT-1005",
        idempotencyKey: "crlm-ct-import",
      })
      const seg = await aliceProj.segmentations.importFromDirectory({
        volume: ct.volume,
        path: segFile,
        name: "CRLM-CT-1005 SEG",
        idempotencyKey: "crlm-seg-import",
      })

      const grid = seg.regularGrid
      const tumorSeg = seg.segments.find((s) => s.label === "Tumor_1")!
      const liverSeg = seg.segments.find((s) => s.label === "Liver")!
      expect(tumorSeg.voxelCount).toBe(52_187)
      expect(liverSeg.voxelCount).toBe(1_413_327)
      expect(seg.approvedHead).toBeNull()

      // Open 2 parallel drafts from pinned reference seg@1
      const draftA = await aliceProj.drafts.create({
        base: seg.segmentation,
        idempotencyKey: "crlm-draft-a",
      })
      const draftB = await bobProj.drafts.create({
        base: seg.segmentation,
        idempotencyKey: "crlm-draft-b",
      })
      expect(draftA.baseApproved).toBeNull()
      expect(draftB.baseApproved).toBeNull()
      expect(draftA.draft.draftId).not.toBe(draftB.draft.draftId)

      // Stroke 1 on Draft A: Paint Tumor_1 border on z=87 with 5.0 mm radius + clientPatch (applied once!)
      const pPaintA = voxelToLps(grid.voxelToWorld, 155, 165, 87)
      const s1 = await aliceProj.drafts.applyStroke({
        draftId: draftA.draft.draftId,
        expectedHead: seg.segmentation,
        segmentId: tumorSeg.segmentId,
        operation: "paint",
        plane: "axial",
        sliceIndex: 87,
        pointsLPS: [pPaintA],
        radiusMm: 5.0,
        expectedGrid: grid,
        clientPatch: { segmentId: tumorSeg.segmentId, encoding: "rle-xor", changedVoxelCount: 100 },
        idempotencyKey: "crlm-a-s1-paint",
      })
      expect(s1.changed).toBe(true)
      expect(s1.addedVoxels).toBeGreaterThan(0)
      expect(s1.removedVoxels).toBe(0)
      expect(s1.recomputedSlices).toEqual([87]) // ONLY 1 of 141 slices!
      expect(s1.patch.authoritativeAppliedOnce).toBe(true)
      expect(s1.patch.clientPatchSuperseded).toBe(true)

      // Replay Stroke 1 (idempotency check)
      const s1Replay = await aliceProj.drafts.applyStroke({
        draftId: draftA.draft.draftId,
        expectedHead: seg.segmentation,
        segmentId: tumorSeg.segmentId,
        operation: "paint",
        plane: "axial",
        sliceIndex: 87,
        pointsLPS: [pPaintA],
        radiusMm: 5.0,
        expectedGrid: grid,
        clientPatch: { segmentId: tumorSeg.segmentId, encoding: "rle-xor", changedVoxelCount: 100 },
        idempotencyKey: "crlm-a-s1-paint",
      })
      expect(s1Replay.replayed).toBe(true)
      expect(s1Replay.head).toEqual(s1.head)

      // Stroke 2 on Draft A: Erase interior of Tumor_1 on z=87 with 3.0 mm radius
      const pEraseA = voxelToLps(grid.voxelToWorld, 124, 167, 87)
      const s2 = await aliceProj.drafts.applyStroke({
        draftId: draftA.draft.draftId,
        expectedHead: s1.head,
        segmentId: tumorSeg.segmentId,
        operation: "erase",
        plane: "axial",
        sliceIndex: 87,
        pointsLPS: [pEraseA],
        radiusMm: 3.0,
        idempotencyKey: "crlm-a-s2-erase",
      })
      expect(s2.changed).toBe(true)
      expect(s2.addedVoxels).toBe(0)
      expect(s2.removedVoxels).toBeGreaterThan(0)
      expect(s2.recomputedSlices).toEqual([87])

      // Stroke 3 on Draft A: No-op erase at same already-erased interior center (radius 2.0 mm)
      const s3 = await aliceProj.drafts.applyStroke({
        draftId: draftA.draft.draftId,
        expectedHead: s2.head,
        segmentId: tumorSeg.segmentId,
        operation: "erase",
        plane: "axial",
        sliceIndex: 87,
        pointsLPS: [pEraseA],
        radiusMm: 2.0,
        idempotencyKey: "crlm-a-s3-noop",
      })
      expect(s3.changed).toBe(false)
      expect(s3.noChange).toBe(true)
      expect(s3.addedVoxels).toBe(0)
      expect(s3.removedVoxels).toBe(0)
      expect(s3.head).toEqual(s2.head)

      // Draft B independent paint on Tumor_1 (z=87, voxel [92, 165, 87], radius 4.0 mm) from seg@1
      const pPaintB = voxelToLps(grid.voxelToWorld, 92, 165, 87)
      const sB1 = await bobProj.drafts.applyStroke({
        draftId: draftB.draft.draftId,
        expectedHead: seg.segmentation,
        segmentId: tumorSeg.segmentId,
        operation: "paint",
        plane: "axial",
        sliceIndex: 87,
        pointsLPS: [pPaintB],
        radiusMm: 4.0,
        idempotencyKey: "crlm-b-s1-paint",
      })
      expect(sB1.head).toEqual({ id: seg.segmentation.id, revision: 4 })
      expect(sB1.recomputedSlices).toEqual([87])

      // Real REVISION_CONFLICT on Draft A (stale expectedHead = seg@1)
      let conflictErr: MedicalSpatialApiError | null = null
      try {
        await aliceProj.drafts.applyStroke({
          draftId: draftA.draft.draftId,
          expectedHead: seg.segmentation,
          segmentId: tumorSeg.segmentId,
          operation: "paint",
          plane: "axial",
          sliceIndex: 87,
          pointsLPS: [pPaintA],
          radiusMm: 2.0,
          idempotencyKey: "crlm-a-conflict",
        })
      } catch (err) {
        conflictErr = err as MedicalSpatialApiError
      }
      expect(conflictErr).toBeInstanceOf(MedicalSpatialApiError)
      expect(conflictErr!.code).toBe("REVISION_CONFLICT")
      expect(conflictErr!.httpStatus).toBe(409)

      // Real STALE_OBSERVATION on Draft A (stale slice mapping z=86 for target z=87)
      let staleObsErr: MedicalSpatialApiError | null = null
      try {
        await aliceProj.drafts.applyStroke({
          draftId: draftA.draft.draftId,
          expectedHead: s2.head,
          segmentId: tumorSeg.segmentId,
          operation: "paint",
          plane: "axial",
          sliceIndex: 87,
          pointsPixel: [[155, 165]],
          observation: {
            viewportRevision: 20,
            expectedViewportRevision: 20,
            plane: "axial",
            sliceIndex: 87,
            frameId: grid.spatial.frameId,
            originLPS: voxelToLps(grid.voxelToWorld, 0, 0, 86),
            stepULPS: [grid.voxelToWorld[0], grid.voxelToWorld[4], grid.voxelToWorld[8]],
            stepVLPS: [grid.voxelToWorld[1], grid.voxelToWorld[5], grid.voxelToWorld[9]],
          },
          radiusMm: 3.0,
          idempotencyKey: "crlm-a-stale-obs",
        })
      } catch (err) {
        staleObsErr = err as MedicalSpatialApiError
      }
      expect(staleObsErr).toBeInstanceOf(MedicalSpatialApiError)
      expect(staleObsErr!.code).toBe("STALE_OBSERVATION")
      expect(staleObsErr!.httpStatus).toBe(409)

      // Confirm Liver stayed 1,413,327 voxels on BOTH draft heads!
      const segHeadA = await aliceProj.segmentations.inspect(s2.head.id, s2.head.revision)
      const segHeadB = await bobProj.segmentations.inspect(sB1.head.id, sB1.head.revision)
      expect(segHeadA.segments.find((s) => s.label === "Liver")!.voxelCount).toBe(1_413_327)
      expect(segHeadB.segments.find((s) => s.label === "Liver")!.voxelCount).toBe(1_413_327)
      expect(segHeadA.approvedHead).toBeNull()
      expect(segHeadB.approvedHead).toBeNull()

      // Restart Core service and verify via CLI subprocess!
      await first.svc.stop()
      runningServices.pop()
      rmSync(join(wsDir, "cache", "derived"), { recursive: true, force: true })

      const restarted = await startDraftService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms20-crlm",
        allowedImportRoots: [crlmRoot!],
      })
      const cliEnv = {
        MS_SERVICE_URL: restarted.baseUrl,
        MS_TOKEN: restarted.readonlyToken,
        MS_WORKSPACE_ID: "ws-ms20-crlm",
        MS_PROJECT_ID: "proj-liver",
      }
      const cliInspectA = await runCli(
        ["draft", "inspect", "--draft", draftA.draft.draftId, "--json"],
        cliEnv,
      )
      expect(cliInspectA.exitCode).toBe(0)
      const postA = DraftInspectOutputSchema.parse(JSON.parse(cliInspectA.stdout).data)
      expect(postA.draft.head).toEqual(s2.head)
      expect(postA.approvedHead).toBeNull()
      expect(postA.edits).toHaveLength(2)
      expect(postA.receipts).toHaveLength(4)
      expect(postA.totals.addedVoxels).toBe(s1.addedVoxels)
      expect(postA.totals.removedVoxels).toBe(s2.removedVoxels)

      const cliInspectB = await runCli(
        ["draft", "inspect", "--draft", draftB.draft.draftId, "--json"],
        cliEnv,
      )
      expect(cliInspectB.exitCode).toBe(0)
      const postB = DraftInspectOutputSchema.parse(JSON.parse(cliInspectB.stdout).data)
      expect(postB.draft.head).toEqual(sB1.head)
      expect(postB.headRevision.parentRevision).toBe(1)

      // Persist clean path-free evidence snapshot to gitignored .scratch/ms-20/
      const scratchDir = resolve(REPO_ROOT, ".scratch", "ms-20")
      mkdirSync(scratchDir, { recursive: true })
      const summary = {
        caseId: "CRLM-CT-1005",
        volume: ct.volume,
        baseSegmentation: seg.segmentation,
        tumorSegmentId: tumorSeg.segmentId,
        liverSegmentId: liverSeg.segmentId,
        liverVoxelsBefore: liverSeg.voxelCount,
        liverVoxelsAfterA: segHeadA.segments.find((s) => s.label === "Liver")!.voxelCount,
        liverVoxelsAfterB: segHeadB.segments.find((s) => s.label === "Liver")!.voxelCount,
        tumorVoxelsBefore: tumorSeg.voxelCount,
        draftA: {
          draftId: draftA.draft.draftId,
          authorId: draftA.authorId,
          base: draftA.base,
          baseApproved: draftA.baseApproved,
          finalHead: postA.draft.head,
          totals: postA.totals,
          receiptCount: postA.receipts.length,
        },
        draftB: {
          draftId: draftB.draft.draftId,
          authorId: draftB.authorId,
          base: draftB.base,
          baseApproved: draftB.baseApproved,
          finalHead: postB.draft.head,
          parentRevision: postB.headRevision.parentRevision,
          totals: postB.totals,
          receiptCount: postB.receipts.length,
        },
        strokes: [
          {
            label: "Stroke 1 (Paint Tumor_1 border, z=87, R=5.0mm + clientPatch)",
            head: s1.head,
            addedVoxels: s1.addedVoxels,
            removedVoxels: s1.removedVoxels,
            voxelCountBefore: s1.voxelCountBefore,
            voxelCountAfter: s1.voxelCountAfter,
            encoding: s1.patch.encoding,
            patchByteLength: s1.patch.patchByteLength,
            rleXorByteLength: s1.patch.rleXorByteLength,
            bitmapXorByteLength: s1.patch.bitmapXorByteLength,
            recomputedSlices: s1.recomputedSlices,
            beforeDigestSha256: s1.patch.beforeDigestSha256,
            afterDigestSha256: s1.patch.afterDigestSha256,
            authoritativeAppliedOnce: s1.patch.authoritativeAppliedOnce,
            clientPatchSuperseded: s1.patch.clientPatchSuperseded,
            replayVerified: s1Replay.replayed,
          },
          {
            label: "Stroke 2 (Erase Tumor_1 interior, z=87, R=3.0mm)",
            head: s2.head,
            addedVoxels: s2.addedVoxels,
            removedVoxels: s2.removedVoxels,
            voxelCountBefore: s2.voxelCountBefore,
            voxelCountAfter: s2.voxelCountAfter,
            encoding: s2.patch.encoding,
            patchByteLength: s2.patch.patchByteLength,
            rleXorByteLength: s2.patch.rleXorByteLength,
            bitmapXorByteLength: s2.patch.bitmapXorByteLength,
            recomputedSlices: s2.recomputedSlices,
            beforeDigestSha256: s2.patch.beforeDigestSha256,
            afterDigestSha256: s2.patch.afterDigestSha256,
          },
          {
            label: "Stroke 3 (No-op erase Tumor_1 already-erased core, z=87, R=2.0mm)",
            head: s3.head,
            changed: s3.changed,
            noChange: s3.noChange,
            addedVoxels: s3.addedVoxels,
            removedVoxels: s3.removedVoxels,
            voxelCountBefore: s3.voxelCountBefore,
            voxelCountAfter: s3.voxelCountAfter,
            recomputedSlices: s3.recomputedSlices,
            beforeDigestSha256: s3.patch.beforeDigestSha256,
            afterDigestSha256: s3.patch.afterDigestSha256,
          },
          {
            label: "Draft B Stroke 1 (Independent Paint Tumor_1 opposite edge, z=87, R=4.0mm)",
            head: sB1.head,
            addedVoxels: sB1.addedVoxels,
            removedVoxels: sB1.removedVoxels,
            voxelCountBefore: sB1.voxelCountBefore,
            voxelCountAfter: sB1.voxelCountAfter,
            encoding: sB1.patch.encoding,
            patchByteLength: sB1.patch.patchByteLength,
            recomputedSlices: sB1.recomputedSlices,
            afterDigestSha256: sB1.patch.afterDigestSha256,
          },
        ],
        conflictReceipt: conflictErr!.toJSON(),
        staleObservationReceipt: staleObsErr!.toJSON(),
        liverTumorOverlapAfterA: segHeadA.overlapSummary.find(
          (o) => o.segmentLabels.includes("Liver") && o.segmentLabels.includes("Tumor_1"),
        ),
        liverTumorOverlapAfterB: segHeadB.overlapSummary.find(
          (o) => o.segmentLabels.includes("Liver") && o.segmentLabels.includes("Tumor_1"),
        ),
      }
      expect(hasLeakedPath(summary)).toBe(false)
      writeFileSync(
        resolve(scratchDir, "crlm-e2e-summary.json"),
        `${JSON.stringify(summary, null, 2)}\n`,
        "utf8",
      )
    },
    180_000,
  )
})

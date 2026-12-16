import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  type CommentObservationRef,
  CommentCreateOutputSchema,
  CommentInspectOutputSchema,
  CommentRelocateOutputSchema,
  CommentReplyOutputSchema,
  CommentSendOutputSchema,
  SERVICE_PERMISSIONS,
  type SliceObservation,
  type Vec2,
  type Vec3,
  containsLocalFilesystemPath,
  worldLPSToPixel,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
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
  gridOrMatrix: { voxelToWorld: readonly number[] } | readonly number[],
  x: number,
  y: number,
  z: number,
): Vec3 {
  const voxelToWorld =
    "voxelToWorld" in gridOrMatrix ? gridOrMatrix.voxelToWorld : gridOrMatrix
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

function toObservationRef(obs: SliceObservation): CommentObservationRef {
  return {
    observationId: obs.observationId,
    imageAssetId: obs.image.assetId,
    plane: obs.plane,
    sliceIndex: obs.sliceIndex,
    widthPx: obs.widthPx,
    heightPx: obs.heightPx,
    pixelConvention: obs.pixelConvention,
    originLPS: obs.originLPS,
    stepULPS: obs.stepULPS,
    stepVLPS: obs.stepVLPS,
    frameId: obs.frameId,
    transformsApplied: obs.transformsApplied,
    windowWidth: obs.windowWidth,
    windowLevel: obs.windowLevel,
  }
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
        maxBuffer: 16 * 1024 * 1024,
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

function synthesizeAnisotropicCase(outRoot: string): {
  volPath: string
  masksDir: string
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
    [-1.25, 0.0, 0.0, 40.0],
    [0.0, -1.5, 0.0, 30.0],
    [0.0, 0.0, 2.5, -10.0],
    [0.0, 0.0, 0.0, 1.0],
], dtype=np.float64)

vol = np.zeros((nz, ny, nx), dtype=np.int16)
vol[1:7, 4:28, 4:28] = 65
vol[3:5, 10:18, 10:18] = 140
vol_path = out_root / "ref_ct.nii.gz"
write_nifti_file(vol_path, vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:6, 6:26, 6:26] = 1

tumor1 = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor1[3:5, 10:18, 10:18] = 1

write_nifti_file(masks_dir / "liver.nii.gz", liver, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(masks_dir / "tumor1.nii.gz", tumor1, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

print(json.dumps({
    "volPath": str(vol_path),
    "masksDir": str(masks_dir),
}))
`
  const out = execFileSync(resolveVenvPython(), ["-c", script, outRoot], {
    cwd: ENGINE_DIR,
    encoding: "utf8",
  })
  return JSON.parse(out.trim()) as { volPath: string; masksDir: string }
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

describe("MS-36 End-to-End Spatial Comments — Back-Projection Parity, 3-Intent Isolation, Per-Voxel ROI & Stale Baseline", () => {
  it(
    "verifies exact flipped/rotated/zoomed/cropped back-projection parity, 3-intent isolation (note/ask/edit), single-voxel polygon & box ROI rejection, stale baseline re-check, and restart persistence",
    async () => {
      const wsDir = makeTempDir("ms36-syn-ws-")
      const dataDir = makeTempDir("ms36-syn-data-")
      const synth = synthesizeAnisotropicCase(dataDir)

      const fullPerms = [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.PROJECT_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.ASSET_READ,
        SERVICE_PERMISSIONS.COMMENT_READ,
        SERVICE_PERMISSIONS.COMMENT_WRITE,
        SERVICE_PERMISSIONS.COMMENT_DISPATCH,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ]

      const creds = [
        {
          principal: {
            actorId: "clinician-alice",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms36"],
            allowedProjects: ["ws-ms36:*"],
            permissions: fullPerms,
          },
        },
        {
          principal: {
            actorId: "reviewer-bob",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms36"],
            allowedProjects: ["ws-ms36:proj-liver"],
            permissions: fullPerms,
          },
        },
        {
          principal: {
            actorId: "agent-worker",
            actorType: "agent" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms36"],
            allowedProjects: ["ws-ms36:proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.COMMENT_READ,
              SERVICE_PERMISSIONS.COMMENT_WRITE,
            ],
          },
        },
      ]

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms36",
        hostName: "ms36-syn-host",
        port: 0,
        allowedImportRoots: [dataDir],
        initialCredentials: creds,
      })
      if (!svc.isOwner) {
        throw new Error("Expected owned workspace service.")
      }
      runningServices.push(svc)

      const aliceTok = svc.issuedCredentials[0].token
      const bobTok = svc.issuedCredentials[1].token
      const agentTok = svc.issuedCredentials[2].token

      const aliceClient = createClient({
        baseUrl: svc.baseUrl,
        token: aliceTok,
        workspaceId: "ws-ms36",
      })
      await aliceClient.projects.create({
        projectId: "proj-liver",
        name: "MS-36 Synthetic Liver Study",
        idempotencyKey: "ms36-syn-proj",
      })
      const alice = aliceClient.projects.open("proj-liver")
      const bob = createClient({
        baseUrl: svc.baseUrl,
        token: bobTok,
        workspaceId: "ws-ms36",
      }).projects.open("proj-liver")
      const agent = createClient({
        baseUrl: svc.baseUrl,
        token: agentTok,
        workspaceId: "ws-ms36",
      }).projects.open("proj-liver")

      // 1. Import synthetic anisotropic CT + overlapping masks
      const volImp = await alice.nifti.importVolume({
        source: { kind: "path", path: synth.volPath },
        name: "Synth CT",
        volumeArtifactId: "vol-syn",
        idempotencyKey: "ms36-imp-vol",
      })
      const segImp = await alice.nifti.importMask({
        referenceVolume: volImp.volume,
        source: { kind: "directory", path: synth.masksDir },
        segmentationArtifactId: "seg-syn",
        name: "Synth SEG",
        segments: [
          {
            segmentId: "seg-liver",
            label: "Liver",
            fileName: "liver.nii.gz",
          },
          {
            segmentId: "seg-tumor",
            label: "Tumor_1",
            fileName: "tumor1.nii.gz",
          },
        ],
        idempotencyKey: "ms36-imp-seg",
      })

      const grid = volImp.output.regularGrid
      const frameId = grid.spatial.frameId
      const targetSliceZ = 3

      // Ground-truth physical LPS point (voxel 12, 12, 3) and right-triangle polygon on z=3:
      // Triangle vertices at voxel centers (10,10,3), (18,10,3), (10,18,3).
      // Notice voxel (17,17,3) is inside bbox [10,19,10,19,3,4] but OUTSIDE the triangle hypotenuse!
      const gtPointLPS = voxelToLps(grid, 12, 12, targetSliceZ)
      const gtTriLPS: Vec3[] = [
        voxelToLps(grid, 10, 10, targetSliceZ),
        voxelToLps(grid, 18, 10, targetSliceZ),
        voxelToLps(grid, 10, 18, targetSliceZ),
      ]

      // 2. AC1 Back-Projection Parity across 6 transformed trajectories (baseline, flipH, flipV, rot90, zoom2x, cropped+flipped+rot90+zoom2x)
      const trajectories: Array<{ name: string; obs: SliceObservation }> = [
        {
          name: "baseline",
          obs: await alice.observations.slice({
            volume: volImp.volume,
            plane: "axial",
            sliceIndex: targetSliceZ,
          }),
        },
        {
          name: "flipH",
          obs: await alice.observations.slice({
            volume: volImp.volume,
            plane: "axial",
            sliceIndex: targetSliceZ,
            flipHorizontal: true,
          }),
        },
        {
          name: "flipV",
          obs: await alice.observations.slice({
            volume: volImp.volume,
            plane: "axial",
            sliceIndex: targetSliceZ,
            flipVertical: true,
          }),
        },
        {
          name: "rot90",
          obs: await alice.observations.slice({
            volume: volImp.volume,
            plane: "axial",
            sliceIndex: targetSliceZ,
            rotateDeg: 90,
          }),
        },
        {
          name: "zoom2x",
          obs: await alice.observations.slice({
            volume: volImp.volume,
            plane: "axial",
            sliceIndex: targetSliceZ,
            scaleFactor: 2,
          }),
        },
        {
          name: "crop-flipH-rot90-zoom2x",
          obs: await alice.observations.crop({
            volume: volImp.volume,
            plane: "axial",
            sliceIndex: targetSliceZ,
            crop: { uRange: [8, 22], vRange: [8, 22] },
            flipHorizontal: true,
            rotateDeg: 90,
            scaleFactor: 2,
          }),
        },
      ]

      const pointVoxelHashes: string[] = []
      const polyVoxelHashes: string[] = []
      let basePolyCommentId = ""

      for (const traj of trajectories) {
        const obsRef = toObservationRef(traj.obs)
        const ptProj = worldLPSToPixel(traj.obs, gtPointLPS)
        expect(ptProj.inBounds).toBe(true)
        expect(ptProj.planeDistanceMm).toBeLessThan(1e-6)

        const ptCmt = await alice.comments.create({
          commentId: `cmt-pt-${traj.name}`,
          volume: volImp.volume,
          target: segImp.segmentation,
          segmentId: "seg-tumor",
          frameId,
          observation: obsRef,
          anchor: {
            kind: "point",
            pointPixel: [ptProj.u, ptProj.v],
          },
          message: `Point anchor from ${traj.name} trajectory`,
          idempotencyKey: `k-pt-${traj.name}`,
        })
        expect(CommentCreateOutputSchema.parse(ptCmt).comment.anchor.kind).toBe("point")
        if (ptCmt.comment.anchor.kind === "point") {
          expect(ptCmt.comment.anchor.voxelIjk).toEqual([12, 12, targetSliceZ])
        }
        pointVoxelHashes.push(ptCmt.comment.anchor.voxelSetSha256)

        const polyPixels: Vec2[] = gtTriLPS.map((v) => {
          const p = worldLPSToPixel(traj.obs, v)
          expect(p.inBounds).toBe(true)
          expect(p.planeDistanceMm).toBeLessThan(1e-6)
          return [p.u, p.v]
        })
        const polyCmt = await alice.comments.create({
          commentId: `cmt-poly-${traj.name}`,
          volume: volImp.volume,
          target: segImp.segmentation,
          segmentId: "seg-tumor",
          frameId,
          observation: obsRef,
          anchor: {
            kind: "sliceROI",
            polygonPixel: polyPixels,
          },
          message: `Polygon anchor from ${traj.name} trajectory`,
          idempotencyKey: `k-poly-${traj.name}`,
        })
        if (traj.name === "baseline") {
          basePolyCommentId = polyCmt.comment.commentId
        }
        polyVoxelHashes.push(polyCmt.comment.anchor.voxelSetSha256)
        expect(hasLeakedPath(polyCmt)).toBe(false)
      }

      // ALL 6 trajectories MUST produce the EXACT SAME voxelSetSha256!
      expect(new Set(pointVoxelHashes).size).toBe(1)
      expect(new Set(polyVoxelHashes).size).toBe(1)

      // Re-locate baseline polygon comment onto the cropped+flipped+rot90+zoom2x view
      const relocated = await alice.comments.relocate({
        commentId: basePolyCommentId,
        observation: toObservationRef(trajectories[5].obs),
      })
      expect(CommentRelocateOutputSchema.parse(relocated).voxelParityVerified).toBe(true)
      expect(relocated.recomputedVoxelSetSha256).toBe(polyVoxelHashes[0])
      expect(relocated.viewProjection?.allVerticesInBounds).toBe(true)
      expect(relocated.viewProjection?.roundTripMaxErrorMm ?? 99).toBeLessThan(1e-4)
      expect(hasLeakedPath(relocated)).toBe(false)

      // 3. AC2 Intent 1: 'note' has strictly zero dispatch, zero model calls, zero mask writes!
      const noteInspect = await alice.comments.inspect(basePolyCommentId)
      expect(CommentInspectOutputSchema.parse(noteInspect).comment.intent).toBe("note")
      expect(noteInspect.grants).toHaveLength(0)
      expect(noteInspect.sideEffects).toEqual({
        dispatchCount: 0,
        activeGrantCount: 0,
        modelCallCount: 0,
        maskWriteCount: 0,
        replyCount: 0,
      })

      // 4. AC2 Intent 2: 'ask' allows observe + reply, STRICTLY REJECTS ANY mask write!
      const askSent = await alice.comments.send({
        commentId: basePolyCommentId,
        grantId: "cgrant-syn-ask",
        intent: "ask",
        note: "Inspect Tumor_1 triangle boundary and report findings only",
        idempotencyKey: "k-syn-send-ask",
      })
      expect(CommentSendOutputSchema.parse(askSent).grant.allowMaskWrite).toBe(false)
      expect(askSent.grant.allowedSegments).toEqual([])
      expect(askSent.grant.roiIjk).toBeNull()

      // Agent observes slice & posts pure text reply under ask grant -> SUCCEEDS
      const obsUnderAsk = await agent.observations.crop({
        volume: volImp.volume,
        plane: "axial",
        sliceIndex: targetSliceZ,
        crop: { uRange: [9, 20], vRange: [9, 20] },
      })
      const askReply = await agent.comments.reply({
        commentId: basePolyCommentId,
        commentGrantId: askSent.grant.grantId,
        observationIds: [obsUnderAsk.observationId],
        message: "Inspected slice z=3; minor gap inside upper-left triangle of Tumor_1.",
        noChangeNeeded: false,
        idempotencyKey: "k-syn-ask-reply",
      })
      expect(CommentReplyOutputSchema.parse(askReply).reply.authorId).toBe("agent-worker")

      // Agent tries to create a draft under ask grant -> 403 PERMISSION_DENIED (COMMENT_INTENT_WRITE_FORBIDDEN)
      await expect(
        agent.drafts.create({
          base: segImp.segmentation,
          commentGrantId: askSent.grant.grantId,
          idempotencyKey: "k-ask-write-attempt",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
      })

      // Even if agent tries to edit an existing open draft while passing askGrant -> 403 PERMISSION_DENIED
      const unrelatedDraft = await alice.drafts.create({
        base: segImp.segmentation,
        draftId: "draft-unscoped",
        idempotencyKey: "k-unscoped-draft",
      })
      await expect(
        agent.drafts.applyStroke({
          draftId: unrelatedDraft.draft.draftId,
          expectedHead: unrelatedDraft.head,
          segmentId: "seg-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: targetSliceZ,
          pointsLPS: [gtPointLPS],
          radiusMm: 0.4,
          commentGrantId: askSent.grant.grantId,
          idempotencyKey: "k-ask-stroke-attempt",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
      })

      // Verify 0 mask writes occurred under ask!
      const afterAskInspect = await alice.comments.inspect(basePolyCommentId)
      expect(afterAskInspect.sideEffects.maskWriteCount).toBe(0)
      expect(afterAskInspect.sideEffects.modelCallCount).toBe(0)

      // 5. AC2 Intent 3: 'edit' pins allowedSegments=["seg-tumor"] + exact triangular sliceROI polygon!
      const editSent = await alice.comments.send({
        commentId: basePolyCommentId,
        grantId: "cgrant-syn-edit",
        intent: "edit",
        allowedSegments: ["seg-tumor"],
        roi: { useAnchorRoi: true },
        idempotencyKey: "k-syn-send-edit",
      })
      expect(editSent.grant.allowMaskWrite).toBe(true)
      expect(editSent.grant.allowedSegments).toEqual(["seg-tumor"])
      expect(editSent.grant.roiIjk).toEqual([10, 19, 10, 19, 3, 4])
      expect(editSent.grant.roiPolygon).not.toBeNull()

      // Agent opens edit-scoped draft (linked to cgrant-syn-edit in SQLite)
      const editDraft = await agent.drafts.create({
        base: segImp.segmentation,
        draftId: "draft-comment-edit",
        commentGrantId: editSent.grant.grantId,
        idempotencyKey: "k-edit-draft",
      })
      expect(editDraft.draft.commentGrantId).toBe(editSent.grant.grantId)

      // 5a. Stroke strictly INSIDE triangle on authorized seg-tumor -> SUCCEEDS!
      const inTriStroke = await agent.drafts.applyStroke({
        draftId: editDraft.draft.draftId,
        expectedHead: editDraft.head,
        segmentId: "seg-tumor",
        operation: "erase",
        plane: "axial",
        sliceIndex: targetSliceZ,
        pointsLPS: [voxelToLps(grid, 12, 12, targetSliceZ)],
        radiusMm: 0.4,
        idempotencyKey: "k-in-tri-stroke",
      })
      expect(inTriStroke.changed).toBe(true)
      expect(inTriStroke.removedVoxels).toBe(1)
      expect(inTriStroke.head.revision).toBe(2)

      // 5b. Single voxel inside bbox [10,19,10,19,3,4] but OUTSIDE triangle hypotenuse (17, 17, 3) -> ATOMIC 403!
      await expect(
        agent.drafts.applyStroke({
          draftId: editDraft.draft.draftId,
          expectedHead: inTriStroke.head,
          segmentId: "seg-tumor",
          operation: "erase",
          plane: "axial",
          sliceIndex: targetSliceZ,
          pointsLPS: [voxelToLps(grid, 17, 17, targetSliceZ)],
          radiusMm: 0.4,
          idempotencyKey: "k-out-tri-1vox",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
      })

      // 5c. Single voxel outside roiIjk box (9, 12, 3) -> ATOMIC 403!
      await expect(
        agent.drafts.applyStroke({
          draftId: editDraft.draft.draftId,
          expectedHead: inTriStroke.head,
          segmentId: "seg-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: targetSliceZ,
          pointsLPS: [voxelToLps(grid, 9, 12, targetSliceZ)],
          radiusMm: 0.4,
          idempotencyKey: "k-out-box-1vox",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
      })

      // 5d. Unauthorized segment ("seg-liver") inside triangle -> ATOMIC 403!
      await expect(
        agent.drafts.applyStroke({
          draftId: editDraft.draft.draftId,
          expectedHead: inTriStroke.head,
          segmentId: "seg-liver",
          operation: "erase",
          plane: "axial",
          sliceIndex: targetSliceZ,
          pointsLPS: [voxelToLps(grid, 12, 12, targetSliceZ)],
          radiusMm: 0.4,
          idempotencyKey: "k-unauth-seg",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
      })

      // Verify draft head NEVER advanced past rev 2 after all 3 atomic rejections!
      const draftCheck = await alice.drafts.inspect(editDraft.draft.draftId)
      expect(draftCheck.draft.head.revision).toBe(2)

      // 5e. B1 HTTP E2E: ask-bound bearer credential (even with full perms) CANNOT call comment.send(edit), segmentation.union, or spatial.resample!
      const askBoundCred = svc.authManager.issueCredential({
        principal: {
          actorId: "agent-ask-bound-http",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["ws-ms36"],
          allowedProjects: ["ws-ms36:proj-liver"],
          permissions: [...fullPerms],
          commentGrantId: askSent.grant.grantId,
        },
      })
      const askBoundClient = createClient({
        baseUrl: svc.baseUrl,
        token: askBoundCred.token,
        workspaceId: "ws-ms36",
      }).projects.open("proj-liver")

      await expect(
        askBoundClient.comments.send({
          commentId: basePolyCommentId,
          intent: "edit",
          allowedSegments: ["seg-tumor"],
          roi: { useAnchorRoi: true },
          idempotencyKey: "k-b1-http-self-escalate",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: expect.objectContaining({
          reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
        }),
      })

      await expect(
        askBoundClient.executeOperation(
          "segmentation.union",
          {
            operands: [
              { segmentation: segImp.segmentation, segmentId: "seg-tumor" },
              { segmentation: segImp.segmentation, segmentId: "seg-liver" },
            ],
            outputMode: "new-segmentation",
            outputLabel: "SneakUnion",
          },
          { idempotencyKey: "k-b1-http-union-deny" },
        ),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: expect.objectContaining({
          reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
        }),
      })

      await expect(
        askBoundClient.executeOperation(
          "spatial.resample",
          {
            source: volImp.volume,
            targetGrid: grid,
            interpolation: "linear",
          },
          { idempotencyKey: "k-b1-http-resample-deny" },
        ),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: expect.objectContaining({
          reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
        }),
      })

      // 5f. B2 HTTP E2E: history.restore under active edit grant MUST be rejected with 403 COMMENT_GRANT_OPERATION_FORBIDDEN!
      await expect(
        agent.executeOperation(
          "history.restore",
          {
            draftId: editDraft.draft.draftId,
            expectedHead: inTriStroke.head,
            restoreFrom: segImp.segmentation,
            commentGrantId: editSent.grant.grantId,
          },
          { idempotencyKey: "k-b2-http-restore-deny" },
        ),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: expect.objectContaining({
          reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
        }),
      })

      // Prepare an open grant-scoped draft with both undo & redo stacks BEFORE approval advances approvedHead (for B3)
      const staleCheckDraft = await agent.drafts.create({
        draftId: "draft-b3-stale-check",
        base: segImp.segmentation,
        commentGrantId: editSent.grant.grantId,
        idempotencyKey: "k-b3-draft",
      })
      const s1 = await agent.drafts.applyStroke({
        draftId: staleCheckDraft.draft.draftId,
        expectedHead: segImp.segmentation,
        segmentId: "seg-tumor",
        operation: "erase",
        plane: "axial",
        sliceIndex: targetSliceZ,
        pointsLPS: [voxelToLps(grid, 11, 11, targetSliceZ)],
        radiusMm: 0.4,
        idempotencyKey: "k-b3-s1",
      })
      const s2 = await agent.drafts.applyStroke({
        draftId: staleCheckDraft.draft.draftId,
        expectedHead: s1.head,
        segmentId: "seg-tumor",
        operation: "erase",
        plane: "axial",
        sliceIndex: targetSliceZ,
        pointsLPS: [voxelToLps(grid, 11, 12, targetSliceZ)],
        radiusMm: 0.4,
        idempotencyKey: "k-b3-s2",
      })
      const undoneOnce = await agent.drafts.undo({
        draftId: staleCheckDraft.draft.draftId,
        expectedHead: s2.head,
        idempotencyKey: "k-b3-undo-pre",
      })
      const valStaleDraft = await agent.reviews.validateCandidate({
        candidate: undoneOnce.head,
        draftId: staleCheckDraft.draft.draftId,
      })

      // 6. AC3 Stale Baseline Re-Check: Approve rev 2 -> approvedHead advances from null to seg-syn@2!
      const val2 = await agent.reviews.validateCandidate({
        candidate: inTriStroke.head,
        draftId: editDraft.draft.draftId,
      })
      const sub2 = await agent.drafts.submitReview({
        draftId: editDraft.draft.draftId,
        expectedCandidate: inTriStroke.head,
        validationId: val2.validationId,
        expectedContentHash: val2.contentHash,
        reviewId: "rev-ms36-1",
        idempotencyKey: "k-sub-rev2",
      })
      await bob.reviews.approve({
        reviewId: sub2.reviewId,
        expectedCandidate: inTriStroke.head,
        expectedBaseApproved: null,
        expectedContentHash: val2.contentHash,
        validationId: val2.validationId,
        reason: "Approved Tumor_1 edit -> seg-syn@2 becomes approvedHead",
        idempotencyKey: "k-app-rev2",
      })

      // Historical comment targeting seg-syn@1 is STILL inspectable & relocatable with isTargetStale=true!
      const staleInspect = await alice.comments.inspect(basePolyCommentId)
      expect(staleInspect.baselineStatus.pinnedTarget).toEqual({
        id: "seg-syn",
        revision: 1,
      })
      expect(staleInspect.baselineStatus.currentApprovedHead).toEqual({
        id: "seg-syn",
        revision: 2,
      })
      expect(staleInspect.baselineStatus.isTargetStale).toBe(true)
      expect(staleInspect.baselineStatus.staleReason).toBe("APPROVED_HEAD_ADVANCED")
      expect(staleInspect.sideEffects.maskWriteCount).toBeGreaterThanOrEqual(1)

      // Attempting comment.send(intent="edit") against stale seg-syn@1 without re-basing -> 409 REVISION_CONFLICT!
      await expect(
        alice.comments.send({
          commentId: basePolyCommentId,
          intent: "edit",
          allowedSegments: ["seg-tumor"],
          roi: { useAnchorRoi: true },
          idempotencyKey: "k-stale-send-deny",
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        httpStatus: 409,
      })

      // Attempting draft.create with the OLD pre-approval edit grant -> 409 REVISION_CONFLICT (STALE_COMMENT_BASELINE)!
      await expect(
        agent.drafts.create({
          base: segImp.segmentation,
          commentGrantId: editSent.grant.grantId,
          idempotencyKey: "k-stale-grant-draft-deny",
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        httpStatus: 409,
        details: expect.objectContaining({ reason: "STALE_COMMENT_BASELINE" }),
      })

      // B3 HTTP E2E: draft.undo, draft.redo, and draft.submitReview on the open draft under the stale edit grant -> ALL 409 STALE_COMMENT_BASELINE!
      await expect(
        agent.drafts.undo({
          draftId: staleCheckDraft.draft.draftId,
          expectedHead: undoneOnce.head,
          idempotencyKey: "k-b3-stale-undo-deny",
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        httpStatus: 409,
        details: expect.objectContaining({ reason: "STALE_COMMENT_BASELINE" }),
      })

      await expect(
        agent.drafts.redo({
          draftId: staleCheckDraft.draft.draftId,
          expectedHead: undoneOnce.head,
          idempotencyKey: "k-b3-stale-redo-deny",
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        httpStatus: 409,
        details: expect.objectContaining({ reason: "STALE_COMMENT_BASELINE" }),
      })

      await expect(
        agent.drafts.submitReview({
          draftId: staleCheckDraft.draft.draftId,
          expectedCandidate: undoneOnce.head,
          validationId: valStaleDraft.validationId,
          expectedContentHash: valStaleDraft.contentHash,
          reviewId: "rev-b3-stale-deny",
          idempotencyKey: "k-b3-stale-submit-deny",
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        httpStatus: 409,
        details: expect.objectContaining({ reason: "STALE_COMMENT_BASELINE" }),
      })

      // Explicitly re-basing onto current approvedHead (seg-syn@2) succeeds!
      const rebasedEdit = await alice.comments.send({
        commentId: basePolyCommentId,
        grantId: "cgrant-syn-edit-rebased",
        intent: "edit",
        allowedSegments: ["seg-tumor"],
        roi: { useAnchorRoi: true },
        editBase: { id: "seg-syn", revision: 2 },
        expectedApprovedHead: { id: "seg-syn", revision: 2 },
        idempotencyKey: "k-rebased-edit-ok",
      })
      expect(rebasedEdit.grant.target).toEqual({ id: "seg-syn", revision: 2 })
      expect(rebasedEdit.grant.baseApprovedAtGrant).toEqual({
        id: "seg-syn",
        revision: 2,
      })

      // 7. Stop & restart service -> verify comments, grants, replies, and baseline status survive restart
      await svc.stop()
      runningServices.pop()

      const restarted = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms36",
        hostName: "ms36-syn-host-2",
        port: 0,
        allowedImportRoots: [dataDir],
        initialCredentials: creds,
      })
      if (!restarted.isOwner) {
        throw new Error("Expected owned workspace service on restart.")
      }
      runningServices.push(restarted)

      const aliceAfter = createClient({
        baseUrl: restarted.baseUrl,
        token: restarted.issuedCredentials[0].token,
        workspaceId: "ws-ms36",
      }).projects.open("proj-liver")

      const persisted = await aliceAfter.comments.inspect(basePolyCommentId)
      expect(persisted.comment.commentId).toBe(basePolyCommentId)
      expect(persisted.grants).toHaveLength(3)
      expect(persisted.replies).toHaveLength(1)
      expect(persisted.baselineStatus.isTargetStale).toBe(true)
      expect(hasLeakedPath(persisted)).toBe(false)
    },
    90_000,
  )

  it(
    "executes real TCIA CRLM-CT-1005 (512x512x141, 5 segments) flipped/zoomed/cropped back-projection parity + M4 Ship CLI demo (same anchor: note -> ask write rejection -> edit in-ROI pass & 1-voxel out-of-ROI rejection)",
    async () => {
      const crlmRoot = findCrlmDataRoot()
      if (!crlmRoot) {
        return
      }

      const wsDir = makeTempDir("ms36-crlm-ws-")
      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms36-crlm",
        hostName: "ms36-crlm-host",
        port: 0,
        allowedImportRoots: [crlmRoot],
        initialCredentials: [
          {
            principal: {
              actorId: "clinician-lin",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms36-crlm"],
              allowedProjects: ["ws-ms36-crlm:*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.PROJECT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.COMMENT_READ,
                SERVICE_PERMISSIONS.COMMENT_WRITE,
                SERVICE_PERMISSIONS.COMMENT_DISPATCH,
              ],
            },
          },
          {
            principal: {
              actorId: "agent-crlm",
              actorType: "agent",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms36-crlm"],
              allowedProjects: ["ws-ms36-crlm:proj-crlm"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.COMMENT_READ,
                SERVICE_PERMISSIONS.COMMENT_WRITE,
              ],
            },
          },
        ],
      })
      if (!svc.isOwner) {
        throw new Error("Expected owned workspace service for CRLM test.")
      }
      runningServices.push(svc)

      const clinicianTok = svc.issuedCredentials[0].token
      const agentTok = svc.issuedCredentials[1].token

      const clinicianClient = createClient({
        baseUrl: svc.baseUrl,
        token: clinicianTok,
        workspaceId: "ws-ms36-crlm",
      })
      await clinicianClient.projects.create({
        projectId: "proj-crlm",
        name: "TCIA CRLM-CT-1005 Spatial Comments",
        idempotencyKey: "ms36-crlm-proj",
      })
      const clinician = clinicianClient.projects.open("proj-crlm")

      // Import real CRLM-CT-1005 CT + 5-segment BINARY SEG
      const ctRes = await clinician.studies.importFromDirectory({
        directoryPath: resolve(crlmRoot, "ct"),
        name: "CRLM-CT-1005",
        studyArtifactId: "study-crlm-1005",
        volumeArtifactId: "vol-crlm-1005",
        idempotencyKey: "ms36-crlm-ct",
      })
      const segRes = await clinician.segmentations.importFromDirectory({
        volume: ctRes.volume,
        path: resolve(crlmRoot, "seg"),
        name: "CRLM-CT-1005 Reference SEG",
        segmentationArtifactId: "seg-crlm-1005",
        idempotencyKey: "ms36-crlm-seg",
      })

      const segInfo = await clinician.segmentations.inspect(
        segRes.segmentation.id,
        segRes.segmentation.revision,
      )
      const tumorSeg = segInfo.segments.find((s) => s.segmentNumber === 5)!
      expect(tumorSeg.segmentId).toBe("seg-5-tumor-1")
      expect(tumorSeg.bboxIjk).not.toBeNull()

      const [tx0, tx1, ty0, ty1, tz0, tz1] = tumorSeg.bboxIjk!
      const cx = Math.floor((tx0 + tx1) / 2)
      const cy = Math.floor((ty0 + ty1) / 2)
      const cz = Math.floor((tz0 + tz1) / 2)
      const grid = segInfo.regularGrid
      const frameId = grid.spatial.frameId

      // Physical LPS anchor polygon centered on real CRLM-CT-1005 Tumor_1 (5x5 voxel square [cx-2..cx+2] x [cy-2..cy+2] on slice cz)
      const polyLPS: Vec3[] = [
        voxelToLps(grid, cx - 2, cy - 2, cz),
        voxelToLps(grid, cx + 2, cy - 2, cz),
        voxelToLps(grid, cx + 2, cy + 2, cz),
        voxelToLps(grid, cx - 2, cy + 2, cz),
      ]

      // Back-projection parity on real 512x512x141 CRLM-CT-1005 across 4 transformed views
      const obsBase = await clinician.observations.slice({
        volume: ctRes.volume,
        plane: "axial",
        sliceIndex: cz,
      })
      const obsFlipH = await clinician.observations.slice({
        volume: ctRes.volume,
        plane: "axial",
        sliceIndex: cz,
        flipHorizontal: true,
      })
      const obsRotZoom = await clinician.observations.crop({
        volume: ctRes.volume,
        plane: "axial",
        sliceIndex: cz,
        crop: { uRange: [cx - 20, cx + 20], vRange: [cy - 20, cy + 20] },
        rotateDeg: 90,
        flipVertical: true,
        scaleFactor: 2,
      })

      const basePixels: Vec2[] = polyLPS.map((p) => {
        const pr = worldLPSToPixel(obsBase, p)
        return [pr.u, pr.v]
      })
      const flipPixels: Vec2[] = polyLPS.map((p) => {
        const pr = worldLPSToPixel(obsFlipH, p)
        return [pr.u, pr.v]
      })
      const cropPixels: Vec2[] = polyLPS.map((p) => {
        const pr = worldLPSToPixel(obsRotZoom, p)
        return [pr.u, pr.v]
      })

      const cmtBase = await clinician.comments.create({
        commentId: "cmt-crlm-base",
        volume: ctRes.volume,
        target: segRes.segmentation,
        segmentId: tumorSeg.segmentId,
        frameId,
        observation: toObservationRef(obsBase),
        anchor: { kind: "sliceROI", polygonPixel: basePixels },
        message: "CRLM-CT-1005 Tumor_1 ROI check (baseline)",
        idempotencyKey: "k-crlm-base",
      })
      const cmtFlip = await clinician.comments.create({
        commentId: "cmt-crlm-fliph",
        volume: ctRes.volume,
        target: segRes.segmentation,
        segmentId: tumorSeg.segmentId,
        frameId,
        observation: toObservationRef(obsFlipH),
        anchor: { kind: "sliceROI", polygonPixel: flipPixels },
        message: "CRLM-CT-1005 Tumor_1 ROI check (flipH)",
        idempotencyKey: "k-crlm-fliph",
      })
      const cmtCrop = await clinician.comments.create({
        commentId: "cmt-crlm-crop-rot-zoom",
        volume: ctRes.volume,
        target: segRes.segmentation,
        segmentId: tumorSeg.segmentId,
        frameId,
        observation: toObservationRef(obsRotZoom),
        anchor: { kind: "sliceROI", polygonPixel: cropPixels },
        message: "CRLM-CT-1005 Tumor_1 ROI check (crop+rot90+flipV+zoom2x)",
        idempotencyKey: "k-crlm-crop",
      })

      // Exact 25-voxel (5x5) parity across ALL transformed views on real CRLM-CT-1005!
      expect(cmtBase.comment.anchor.matchedVoxelCount).toBe(25)
      expect(cmtFlip.comment.anchor.matchedVoxelCount).toBe(25)
      expect(cmtCrop.comment.anchor.matchedVoxelCount).toBe(25)
      expect(cmtFlip.comment.anchor.voxelSetSha256).toBe(
        cmtBase.comment.anchor.voxelSetSha256,
      )
      expect(cmtCrop.comment.anchor.voxelSetSha256).toBe(
        cmtBase.comment.anchor.voxelSetSha256,
      )

      // === M4 Ship CLI Demo Recipe on SAME anchor (note -> ask write rejected -> edit in-ROI pass & 1-voxel out-of-ROI rejected) ===
      const cliClinicianEnv = {
        MS_SERVICE_URL: svc.baseUrl,
        MS_WORKSPACE_ID: "ws-ms36-crlm",
        MS_PROJECT_ID: "proj-crlm",
        MS_TOKEN: clinicianTok,
      }
      const cliAgentEnv = {
        MS_SERVICE_URL: svc.baseUrl,
        MS_WORKSPACE_ID: "ws-ms36-crlm",
        MS_PROJECT_ID: "proj-crlm",
        MS_TOKEN: agentTok,
      }

      // Step 1 (CLI): Inspect pure 'note' comment -> 0 dispatches, 0 model calls, 0 mask writes
      const cliNoteInspect = await runCli(
        ["comment", "inspect", "--comment", "cmt-crlm-base", "--json"],
        cliClinicianEnv,
      )
      expect(cliNoteInspect.exitCode).toBe(0)
      const noteParsed = JSON.parse(cliNoteInspect.stdout)
      expect(noteParsed.data.comment.intent).toBe("note")
      expect(noteParsed.data.sideEffects.dispatchCount).toBe(0)
      expect(noteParsed.data.sideEffects.maskWriteCount).toBe(0)
      expect(hasLeakedPath(noteParsed)).toBe(false)

      // Step 2 (CLI): Send 'ask' on SAME anchor -> agent observes & replies, write is REJECTED (exit 4 / PERMISSION_DENIED)
      const cliAskSend = await runCli(
        [
          "comment",
          "send",
          "--comment",
          "cmt-crlm-base",
          "--intent",
          "ask",
          "--grant-id",
          "cgrant-crlm-ask",
          "--idempotency-key",
          "ship-crlm-ask",
          "--json",
        ],
        cliClinicianEnv,
      )
      expect(cliAskSend.exitCode).toBe(0)
      const askParsed = JSON.parse(cliAskSend.stdout)
      expect(askParsed.data.grant.allowMaskWrite).toBe(false)

      const cliAskWriteDeny = await runCli(
        [
          "draft",
          "create",
          "--from",
          `${segRes.segmentation.id}@${segRes.segmentation.revision}`,
          "--comment-grant",
          "cgrant-crlm-ask",
          "--idempotency-key",
          "ship-crlm-ask-deny",
          "--json",
        ],
        cliAgentEnv,
      )
      expect(cliAskWriteDeny.exitCode).not.toBe(0)
      const askDenyParsed = JSON.parse(cliAskWriteDeny.stdout)
      expect(askDenyParsed.error.code).toBe("PERMISSION_DENIED")
      expect(askDenyParsed.error.details.reason).toBe("COMMENT_INTENT_WRITE_FORBIDDEN")
      expect(hasLeakedPath(askDenyParsed)).toBe(false)

      const cliAskReply = await runCli(
        [
          "comment",
          "reply",
          "--comment",
          "cmt-crlm-base",
          "--comment-grant",
          "cgrant-crlm-ask",
          "--message",
          "Verified Tumor_1 boundary on CRLM-CT-1005 slice; ready for bounded edit request.",
          "--idempotency-key",
          "ship-crlm-ask-reply",
          "--json",
        ],
        cliAgentEnv,
      )
      expect(cliAskReply.exitCode).toBe(0)

      // Step 3 (CLI): Send 'edit' on SAME anchor pinning seg-5-tumor-1 + anchor ROI -> in-ROI stroke PASSES, 1-voxel out-of-ROI REJECTED!
      const cliEditSend = await runCli(
        [
          "comment",
          "send",
          "--comment",
          "cmt-crlm-base",
          "--intent",
          "edit",
          "--grant-id",
          "cgrant-crlm-edit",
          "--segments",
          "seg-5-tumor-1",
          "--use-anchor-roi",
          "--idempotency-key",
          "ship-crlm-edit",
          "--json",
        ],
        cliClinicianEnv,
      )
      expect(cliEditSend.exitCode).toBe(0)
      const editParsed = JSON.parse(cliEditSend.stdout)
      expect(editParsed.data.grant.allowMaskWrite).toBe(true)
      expect(editParsed.data.grant.roiIjk).toEqual([
        cx - 2,
        cx + 3,
        cy - 2,
        cy + 3,
        cz,
        cz + 1,
      ])

      const cliEditDraft = await runCli(
        [
          "draft",
          "create",
          "--from",
          `${segRes.segmentation.id}@${segRes.segmentation.revision}`,
          "--draft-id",
          "draft-crlm-edit",
          "--comment-grant",
          "cgrant-crlm-edit",
          "--idempotency-key",
          "ship-crlm-edit-draft",
          "--json",
        ],
        cliAgentEnv,
      )
      expect(cliEditDraft.exitCode).toBe(0)

      const inRoiPt = voxelToLps(grid, cx, cy, cz)
      const cliInRoiStroke = await runCli(
        [
          "draft",
          "stroke",
          "--draft",
          "draft-crlm-edit",
          "--expected-head",
          `${segRes.segmentation.id}@1`,
          "--segment",
          "seg-5-tumor-1",
          "--op",
          "erase",
          "--plane",
          "axial",
          "--slice",
          String(cz),
          "--points",
          `${inRoiPt[0]},${inRoiPt[1]},${inRoiPt[2]}`,
          "--radius-mm",
          "0.3",
          "--idempotency-key",
          "ship-crlm-in-roi",
          "--json",
        ],
        cliAgentEnv,
      )
      expect(cliInRoiStroke.exitCode).toBe(0)
      const inRoiParsed = JSON.parse(cliInRoiStroke.stdout)
      expect(inRoiParsed.data.head.revision).toBe(2)
      expect(hasLeakedPath(inRoiParsed)).toBe(false)

      // 1 voxel outside ROI box ([cx+3, cy, cz]) -> REJECTED ATOMICALLY!
      const outRoiPt = voxelToLps(grid, cx + 3, cy, cz)
      const cliOutRoiStroke = await runCli(
        [
          "draft",
          "stroke",
          "--draft",
          "draft-crlm-edit",
          "--expected-head",
          `${segRes.segmentation.id}@2`,
          "--segment",
          "seg-5-tumor-1",
          "--op",
          "erase",
          "--plane",
          "axial",
          "--slice",
          String(cz),
          "--points",
          `${outRoiPt[0]},${outRoiPt[1]},${outRoiPt[2]}`,
          "--radius-mm",
          "0.3",
          "--idempotency-key",
          "ship-crlm-out-roi",
          "--json",
        ],
        cliAgentEnv,
      )
      expect(cliOutRoiStroke.exitCode).not.toBe(0)
      const outRoiParsed = JSON.parse(cliOutRoiStroke.stdout)
      expect(outRoiParsed.error.code).toBe("PERMISSION_DENIED")
      expect(outRoiParsed.error.details.reason).toBe("STROKE_OUT_OF_ROI")
      expect(hasLeakedPath(outRoiParsed)).toBe(false)
    },
    180_000,
  )
})

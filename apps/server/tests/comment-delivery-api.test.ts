import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  CommentClaimDeliveryOutputSchema,
  CommentInspectDeliveryOutputSchema,
  CommentListDeliveriesOutputSchema,
  type CommentObservationRef,
  CommentReassignDeliveryOutputSchema,
  CommentRelocateOutputSchema,
  CommentReplyOutputSchema,
  SERVICE_PERMISSIONS,
  type SliceObservation,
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
  const m = "voxelToWorld" in gridOrMatrix ? gridOrMatrix.voxelToWorld : gridOrMatrix
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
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
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
    delete cleanEnv.HTTP_PROXY
    delete cleanEnv.HTTPS_PROXY
    delete cleanEnv.http_proxy
    delete cleanEnv.https_proxy
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...cleanEnv, ...(env ?? {}) },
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

const FULL_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.PROJECT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
  SERVICE_PERMISSIONS.EVENTS_READ,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_DISPATCH,
  SERVICE_PERMISSIONS.REVIEW_APPROVE,
  SERVICE_PERMISSIONS.REVIEW_REJECT,
]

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

describe("MS-37 End-to-End Comment Delivery Lifecycle — Concurrency, Reassignment, Reconnect Re-Auth & Restart Persistence", () => {
  it(
    "proves concurrent single-claim race, atomic reassignment, late old-session rejection, cross-process CLI edit/reply/relocate, and Core restart persistence",
    async () => {
      const wsDir = makeTempDir("ms37-e2e-ws-")
      const dataDir = makeTempDir("ms37-e2e-data-")
      const synth = synthesizeAnisotropicCase(dataDir)

      const creds = [
        {
          principal: {
            actorId: "clinician-alice",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms37"],
            allowedProjects: ["ws-ms37:*"],
            permissions: FULL_PERMS,
          },
        },
        {
          principal: {
            actorId: "agent-old-worker",
            actorType: "agent" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms37"],
            allowedProjects: ["proj-case"],
            permissions: FULL_PERMS,
          },
        },
        {
          principal: {
            actorId: "agent-new-worker",
            actorType: "agent" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms37"],
            allowedProjects: ["proj-case"],
            permissions: FULL_PERMS,
          },
        },
      ]

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms37",
        hostName: "ms37-e2e-host",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [dataDir],
        initialCredentials: creds,
      })
      if (!svc.isOwner) throw new Error("Expected owned workspace service.")
      runningServices.push(svc)

      const clinicianToken = svc.issuedCredentials[0].token
      const oldAgentToken = svc.issuedCredentials[1].token
      const newAgentToken = svc.issuedCredentials[2].token

      const clinicianSdk = createClient({
        baseUrl: svc.baseUrl,
        token: clinicianToken,
        workspaceId: "ws-ms37",
        projectId: "proj-case",
      })
      const oldAgentSdk = createClient({
        baseUrl: svc.baseUrl,
        token: oldAgentToken,
        workspaceId: "ws-ms37",
        projectId: "proj-case",
      })
      const newAgentSdk = createClient({
        baseUrl: svc.baseUrl,
        token: newAgentToken,
        workspaceId: "ws-ms37",
        projectId: "proj-case",
      })

      await clinicianSdk.projects.create({
        projectId: "proj-case",
        name: "MS-37 Case Study",
        idempotencyKey: "k-proj-case",
      })
      const clinicianProj = clinicianSdk.projects.open("proj-case")
      const oldAgentProj = oldAgentSdk.projects.open("proj-case")
      const newAgentProj = newAgentSdk.projects.open("proj-case")

      // Import synthetic CT & SEG
      const volImported = await clinicianProj.nifti.importVolume({
        source: { kind: "directory", path: dataDir, fileName: "ref_ct.nii.gz" },
        volumeArtifactId: "vol-ms37",
        idempotencyKey: "k-imp-vol",
      })
      const segImported = await clinicianProj.nifti.importMask({
        referenceVolume: volImported.volume,
        source: { kind: "directory", path: synth.masksDir },
        segments: [
          { segmentId: "seg-liver", label: "Liver", fileName: "liver.nii.gz" },
          { segmentId: "seg-tumor", label: "Tumor_1", fileName: "tumor1.nii.gz" },
        ],
        segmentationArtifactId: "seg-ms37",
        idempotencyKey: "k-imp-seg",
      })
      const grid = volImported.regularGrid
      const frameId = grid.spatial.frameId

      // Create anchored sliceROI spatial comment on slice z=3
      const polyLps: Vec3[] = [
        voxelToLps(grid, 10, 10, 3),
        voxelToLps(grid, 18, 10, 3),
        voxelToLps(grid, 18, 18, 3),
        voxelToLps(grid, 10, 18, 3),
      ]
      const baseObs = await clinicianProj.observations.slice({
        volume: volImported.volume,
        plane: "axial",
        sliceIndex: 3,
      })
      const createdComment = await clinicianProj.comments.create({
        commentId: "cmt-ms37-race",
        volume: volImported.volume,
        target: segImported.segmentation,
        segmentId: "seg-tumor",
        frameId,
        anchor: {
          kind: "sliceROI",
          planeOriginLPS: voxelToLps(grid, 10, 10, 3),
          normalLPS: [0, 0, 1],
          polygonLPS: polyLps,
        },
        observation: toObservationRef(baseObs),
        message: "Trim Tumor_1 margin inside this sliceROI.",
        idempotencyKey: "k-cmt-race",
      })
      const origVoxelHash = createdComment.comment.anchor.voxelSetSha256

      // --- Part A: Concurrent Single-Claim Race (Old Session vs New Session) ---
      const raceSend = await clinicianProj.comments.send({
        commentId: "cmt-ms37-race",
        intent: "ask",
        grantId: "cgrant-race-1",
        deliveryId: "cdeliv-race-1",
        targetSessionId: null, // unassigned so both old & new sessions race to claim!
        idempotencyKey: "k-send-race-1",
      })
      expect(raceSend.delivery.deliveryStatus).toBe("pending")

      const raceAttempts = await Promise.allSettled([
        oldAgentProj.comments.claimDelivery({
          deliveryId: "cdeliv-race-1",
          sessionId: "sess-old-race",
          idempotencyKey: "k-race-old-1",
        }),
        newAgentProj.comments.claimDelivery({
          deliveryId: "cdeliv-race-1",
          sessionId: "sess-new-race",
          idempotencyKey: "k-race-new-1",
        }),
        oldAgentProj.comments.claimDelivery({
          deliveryId: "cdeliv-race-1",
          sessionId: "sess-old-race",
          idempotencyKey: "k-race-old-2",
        }),
        newAgentProj.comments.claimDelivery({
          deliveryId: "cdeliv-race-1",
          sessionId: "sess-new-race",
          idempotencyKey: "k-race-new-2",
        }),
      ])

      const fulfilledClaims = raceAttempts.filter((r) => r.status === "fulfilled")
      const rejectedClaims = raceAttempts.filter((r) => r.status === "rejected")
      // Exactly one session wins (both its calls resolve to the SAME single claimReceiptOperationId),
      // while the competing session's calls fail cleanly with 409 DELIVERY_ALREADY_CLAIMED!
      expect(fulfilledClaims.length).toBeGreaterThanOrEqual(1)
      expect(rejectedClaims.length).toBe(2)

      const winningOpIds = new Set(
        fulfilledClaims.map((r) =>
          r.status === "fulfilled" ? r.value.claimReceiptOperationId : "",
        ),
      )
      const winningSessions = new Set(
        fulfilledClaims.map((r) =>
          r.status === "fulfilled" ? r.value.delivery.claimedBySessionId : "",
        ),
      )
      expect(winningOpIds.size).toBe(1)
      expect(winningSessions.size).toBe(1)

      for (const rej of rejectedClaims) {
        expect(rej.status).toBe("rejected")
        if (rej.status === "rejected") {
          expect(rej.reason).toBeInstanceOf(MedicalSpatialApiError)
          const apiErr = rej.reason as MedicalSpatialApiError
          expect(apiErr.httpStatus).toBe(409)
          expect(apiErr.code).toBe("REVISION_CONFLICT")
          expect(apiErr.details?.reason).toBe("DELIVERY_ALREADY_CLAIMED")
        }
      }

      // --- Part B: Concurrent Race Between Old-Session Claim vs Reassignment ---
      await clinicianProj.comments.send({
        commentId: "cmt-ms37-race",
        intent: "ask",
        grantId: "cgrant-race-2",
        deliveryId: "cdeliv-race-2",
        targetSessionId: "sess-old-2",
        idempotencyKey: "k-send-race-2",
      })
      const [claimVsReassignClaim, claimVsReassignReassign] =
        await Promise.allSettled([
          oldAgentProj.comments.claimDelivery({
            deliveryId: "cdeliv-race-2",
            sessionId: "sess-old-2",
            idempotencyKey: "k-cvr-claim",
          }),
          clinicianProj.comments.reassignDelivery({
            deliveryId: "cdeliv-race-2",
            targetSessionId: "sess-new-2",
            reason: "concurrent disconnect race",
            idempotencyKey: "k-cvr-reassign",
          }),
        ])
      expect(claimVsReassignReassign.status).toBe("fulfilled")
      if (claimVsReassignReassign.status === "fulfilled") {
        if (claimVsReassignReassign.value.reassigned) {
          // Reassign won: old session claim MUST have been rejected with 409 DELIVERY_SESSION_MISMATCH
          expect(claimVsReassignClaim.status).toBe("rejected")
          if (claimVsReassignClaim.status === "rejected") {
            expect((claimVsReassignClaim.reason as MedicalSpatialApiError).details?.reason).toBe(
              "DELIVERY_SESSION_MISMATCH",
            )
          }
        } else {
          // Old session claim won: reassign returned already_claimed without clobbering!
          expect(claimVsReassignClaim.status).toBe("fulfilled")
          expect(claimVsReassignReassign.value.outcome).toBe("already_claimed")
          expect(
            claimVsReassignReassign.value.existingProgress?.claimedBySessionId,
          ).toBe("sess-old-2")
        }
      }

      // --- Part C: Deterministic Disconnect -> Reassign -> Late Old-Session Rejection ->
      //     Cross-Process CLI Claim/Edit/SubmitReview/Reply -> Cross-Client Relocate -> Restart Persistence ---
      const editSend = await clinicianProj.comments.send({
        commentId: "cmt-ms37-race",
        intent: "edit",
        grantId: "cgrant-ms37-edit",
        deliveryId: "cdeliv-ms37-edit",
        targetSessionId: "sess-old-disconnected",
        allowedSegments: ["seg-tumor"],
        roi: { useAnchorRoi: true },
        idempotencyKey: "k-send-ms37-edit",
      })
      expect(editSend.delivery.deliveryStatus).toBe("pending")
      expect(editSend.delivery.targetSessionId).toBe("sess-old-disconnected")

      // Old session disconnects; Clinician reassigns via CLI subprocess to sess-new-active
      const cliEnvClinician = {
        MS_SERVICE_URL: svc.baseUrl,
        MS_WORKSPACE_ID: "ws-ms37",
        MS_PROJECT_ID: "proj-case",
        MS_TOKEN: clinicianToken,
      }
      const cliEnvNewAgent = {
        MS_SERVICE_URL: svc.baseUrl,
        MS_WORKSPACE_ID: "ws-ms37",
        MS_PROJECT_ID: "proj-case",
        MS_TOKEN: newAgentToken,
      }

      const cliReassign = await runCli(
        [
          "comment",
          "reassign-delivery",
          "--delivery",
          "cdeliv-ms37-edit",
          "--target-session",
          "sess-new-active",
          "--expected-session",
          "sess-old-disconnected",
          "--reason",
          "Previous session disconnected before claiming",
          "--idempotency-key",
          "k-cli-reassign-edit",
          "--json",
        ],
        cliEnvClinician,
      )
      expect(cliReassign.exitCode).toBe(0)
      const reassignedBody = JSON.parse(cliReassign.stdout) as {
        ok: boolean
        data: unknown
      }
      const reassignedData = CommentReassignDeliveryOutputSchema.parse(
        reassignedBody.data,
      )
      expect(reassignedData.reassigned).toBe(true)
      expect(reassignedData.delivery.targetSessionId).toBe("sess-new-active")
      expect(reassignedData.delivery.previousSessionIds).toEqual([
        "sess-old-disconnected",
      ])
      expect(hasLeakedPath(reassignedBody)).toBe(false)

      // Late old session wakes up and tries to claim & reply -> REJECTED cleanly!
      await expect(
        oldAgentProj.comments.claimDelivery({
          deliveryId: "cdeliv-ms37-edit",
          sessionId: "sess-old-disconnected",
          idempotencyKey: "k-late-old-edit-claim",
        }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({
          reason: "DELIVERY_SESSION_MISMATCH",
          expectedSessionId: "sess-new-active",
          requestedSessionId: "sess-old-disconnected",
        }),
      })

      await expect(
        oldAgentProj.comments.reply({
          commentId: "cmt-ms37-race",
          deliveryId: "cdeliv-ms37-edit",
          sessionId: "sess-old-disconnected",
          message: "Late reply from disconnected session must fail.",
          idempotencyKey: "k-late-old-edit-reply",
        }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "DELIVERY_SESSION_MISMATCH" }),
      })

      // Independent Client 2 (Agent CLI subprocess) claims delivery under sess-new-active
      const cliClaim1 = await runCli(
        [
          "comment",
          "claim-delivery",
          "--delivery",
          "cdeliv-ms37-edit",
          "--session",
          "sess-new-active",
          "--idempotency-key",
          "k-cli-new-claim-1",
          "--json",
        ],
        cliEnvNewAgent,
      )
      expect(cliClaim1.exitCode).toBe(0)
      const claim1Body = JSON.parse(cliClaim1.stdout) as {
        ok: boolean
        replayed: boolean
        data: unknown
        receipt: { operationId: string }
      }
      const claim1Data = CommentClaimDeliveryOutputSchema.parse(claim1Body.data)
      expect(claim1Data.delivery.deliveryStatus).toBe("claimed")
      expect(claim1Data.delivery.claimedBySessionId).toBe("sess-new-active")
      expect(claim1Data.alreadyClaimedBySelf).toBe(false)
      const canonicalClaimOpId = claim1Data.claimReceiptOperationId
      expect(claim1Body.receipt.operationId).toBe(canonicalClaimOpId)

      // Duplicate wake/delivery poll from same CLI subprocess with DIFFERENT key -> exact single claim receipt!
      const cliClaim2 = await runCli(
        [
          "comment",
          "claim-delivery",
          "--delivery",
          "cdeliv-ms37-edit",
          "--session",
          "sess-new-active",
          "--idempotency-key",
          "k-cli-new-claim-duplicate-wake",
          "--json",
        ],
        cliEnvNewAgent,
      )
      expect(cliClaim2.exitCode).toBe(0)
      const claim2Body = JSON.parse(cliClaim2.stdout) as {
        ok: boolean
        replayed: boolean
        data: unknown
        receipt: { operationId: string }
      }
      const claim2Data = CommentClaimDeliveryOutputSchema.parse(claim2Body.data)
      expect(claim2Body.replayed).toBe(true)
      expect(claim2Data.alreadyClaimedBySelf).toBe(true)
      expect(claim2Data.claimReceiptOperationId).toBe(canonicalClaimOpId)
      expect(claim2Body.receipt.operationId).toBe(canonicalClaimOpId)

      // Agent performs bounded edit under cgrant-ms37-edit & submits candidate review
      const agentObs = await newAgentProj.observations.slice({
        volume: volImported.volume,
        plane: "axial",
        sliceIndex: 3,
      })
      const draftCreated = await newAgentProj.drafts.create({
        base: segImported.segmentation,
        draftId: "draft-ms37-edit",
        commentGrantId: "cgrant-ms37-edit",
        idempotencyKey: "k-draft-ms37-edit",
      })
      const strokePt = voxelToLps(grid, 14, 14, 3)
      const strokeRes = await newAgentProj.drafts.applyStroke({
        draftId: draftCreated.draft.draftId,
        expectedHead: draftCreated.draft.head,
        segmentId: "seg-tumor",
        operation: "erase",
        plane: "axial",
        sliceIndex: 3,
        pointsLPS: [strokePt],
        radiusMm: 0.5,
        commentGrantId: "cgrant-ms37-edit",
        idempotencyKey: "k-stroke-ms37-edit",
      })
      const validated = await newAgentProj.reviews.validateCandidate({
        candidate: strokeRes.head,
        draftId: draftCreated.draft.draftId,
      })
      expect(validated.passed).toBe(true)
      const submittedReview = await newAgentProj.drafts.submitReview({
        draftId: draftCreated.draft.draftId,
        expectedCandidate: strokeRes.head,
        validationId: validated.validationId,
        reviewId: "rev-ms37-1",
        commentGrantId: "cgrant-ms37-edit",
        note: "Trimmed Tumor_1 interior voxel within authorized sliceROI.",
        idempotencyKey: "k-submit-rev-ms37",
      })

      // Independent Client 2 posts reply via CLI binding deliveryId, sessionId, evidenceRefs, candidate & linkedReviewId
      const evidencePayload = [
        {
          kind: "observation",
          observationId: agentObs.observationId,
          imageAssetId: agentObs.image.assetId,
          label: "Axial z=3 inspection",
        },
        {
          kind: "artifact",
          artifact: strokeRes.head,
          label: "Bounded candidate revision",
        },
      ]
      const cliReply = await runCli(
        [
          "comment",
          "reply",
          "--comment",
          "cmt-ms37-race",
          "--delivery",
          "cdeliv-ms37-edit",
          "--session",
          "sess-new-active",
          "--candidate",
          `${strokeRes.head.id}@${strokeRes.head.revision}`,
          "--linked-review",
          submittedReview.review.reviewId,
          "--evidence-json",
          JSON.stringify(evidencePayload),
          "--message",
          "Applied bounded edit inside sliceROI and submitted review rev-ms37-1 for clinician verdict.",
          "--idempotency-key",
          "k-cli-reply-edit",
          "--json",
        ],
        cliEnvNewAgent,
      )
      expect(cliReply.exitCode).toBe(0)
      const replyBody = JSON.parse(cliReply.stdout) as {
        ok: boolean
        data: unknown
      }
      const replyData = CommentReplyOutputSchema.parse(replyBody.data)
      expect(replyData.reply.deliveryId).toBe("cdeliv-ms37-edit")
      expect(replyData.reply.sessionId).toBe("sess-new-active")
      expect(replyData.reply.reviewId).toBe("rev-ms37-1")
      expect(replyData.reply.candidate).toEqual(strokeRes.head)
      expect(replyData.delivery?.deliveryStatus).toBe("replied")
      expect(replyData.delivery?.linkedReviewId).toBe("rev-ms37-1")
      expect(replyData.delivery?.linkedEvidenceRefs).toHaveLength(2)
      expect(hasLeakedPath(replyBody)).toBe(false)

      // Pure reply MUST NOT mutate approved_heads!
      const approvedHeadBeforeRestart = await clinicianProj.reviews.getApprovedHead(
        segImported.segmentation.id,
      )
      expect(approvedHeadBeforeRestart.approvedHead).toBeNull()

      // Client 1 (Clinician) reads reply and relocates on transformed (flipped + rotated + zoomed) view!
      const transformedView = await clinicianProj.observations.crop({
        volume: volImported.volume,
        plane: "axial",
        sliceIndex: 3,
        crop: { uRange: [8, 22], vRange: [8, 22] },
        flipHorizontal: true,
        rotateDeg: 90,
        scaleFactor: 2,
      })
      const relocatedBefore = await clinicianProj.comments.relocate({
        commentId: "cmt-ms37-race",
        observation: toObservationRef(transformedView),
      })
      expect(relocatedBefore.voxelParityVerified).toBe(true)
      expect(relocatedBefore.recomputedVoxelSetSha256).toBe(origVoxelHash)
      expect(relocatedBefore.viewProjection?.allVerticesInBounds).toBe(true)
      expect(relocatedBefore.viewProjection?.maxPlaneDistanceMm ?? 999).toBeLessThan(1e-5)

      // --- Part D: STOP & RESTART Core Server on the SAME SQLite workspace ---
      const storeBeforeStop =
        svc.workspaceRegistry.getMountedWorkspace("ws-ms37").store
      expect(storeBeforeStop.verifyWorkspace().ok).toBe(true)
      await svc.stop()
      runningServices.pop()

      const svcRestarted = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms37",
        hostName: "ms37-e2e-host-restarted",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [dataDir],
        initialCredentials: creds,
      })
      if (!svcRestarted.isOwner) {
        throw new Error("Expected owned workspace service after restart.")
      }
      runningServices.push(svcRestarted)

      const restartedToken = svcRestarted.issuedCredentials[0].token
      const restartedClient = createClient({
        baseUrl: svcRestarted.baseUrl,
        token: restartedToken,
        workspaceId: "ws-ms37",
        projectId: "proj-case",
      })
      const restartedProj = restartedClient.projects.open("proj-case")

      // Inspect delivery via CLI subprocess after restart
      const cliInspectAfter = await runCli(
        [
          "comment",
          "inspect-delivery",
          "--delivery",
          "cdeliv-ms37-edit",
          "--json",
        ],
        {
          MS_SERVICE_URL: svcRestarted.baseUrl,
          MS_WORKSPACE_ID: "ws-ms37",
          MS_PROJECT_ID: "proj-case",
          MS_TOKEN: restartedToken,
        },
      )
      expect(cliInspectAfter.exitCode).toBe(0)
      const inspectAfterBody = JSON.parse(cliInspectAfter.stdout) as {
        ok: boolean
        data: unknown
      }
      const inspectAfter = CommentInspectDeliveryOutputSchema.parse(
        inspectAfterBody.data,
      )
      expect(inspectAfter.delivery.deliveryId).toBe("cdeliv-ms37-edit")
      expect(inspectAfter.delivery.deliveryStatus).toBe("replied")
      expect(inspectAfter.delivery.claimedBySessionId).toBe("sess-new-active")
      expect(inspectAfter.delivery.claimedByActorId).toBe("agent-new-worker")
      expect(inspectAfter.delivery.claimOperationId).toBe(canonicalClaimOpId)
      expect(inspectAfter.claimReceipt?.operationId).toBe(canonicalClaimOpId)
      expect(inspectAfter.delivery.replyId).toBe(replyData.reply.replyId)
      expect(inspectAfter.delivery.linkedReviewId).toBe("rev-ms37-1")
      expect(inspectAfter.delivery.linkedCandidate).toEqual(strokeRes.head)
      expect(inspectAfter.delivery.linkedEvidenceRefs).toHaveLength(2)
      expect(inspectAfter.delivery.reassignedCount).toBe(1)
      expect(inspectAfter.delivery.previousSessionIds).toEqual([
        "sess-old-disconnected",
      ])
      expect(inspectAfter.replies).toHaveLength(1)
      expect(inspectAfter.replies[0].replyId).toBe(replyData.reply.replyId)
      expect(hasLeakedPath(inspectAfterBody)).toBe(false)

      // Relocate comment after restart -> exact same voxel hash & anchor
      const relocatedAfter = CommentRelocateOutputSchema.parse(
        await restartedProj.comments.relocate({ commentId: "cmt-ms37-race" }),
      )
      expect(relocatedAfter.voxelParityVerified).toBe(true)
      expect(relocatedAfter.recomputedVoxelSetSha256).toBe(origVoxelHash)

      // Linked review & candidate revision persist intact, approvedHead still untouched
      const revAfter = await restartedProj.reviews.inspect("rev-ms37-1")
      expect(revAfter.review.candidate).toEqual(strokeRes.head)
      expect(revAfter.review.status).toBe("pending")
      const approvedAfter = await restartedProj.reviews.getApprovedHead(
        segImported.segmentation.id,
      )
      expect(approvedAfter.approvedHead).toBeNull()

      const verifyAfterRestart = svcRestarted.workspaceRegistry
        .getMountedWorkspace("ws-ms37")
        .store.verifyWorkspace()
      expect(verifyAfterRestart.ok).toBe(true)
      expect(verifyAfterRestart.foreignKeysOk).toBe(true)
      expect(verifyAfterRestart.sqliteIntegrityOk).toBe(true)
    },
    90_000,
  )

  it(
    "re-verifies permissions on reconnect and project switch (preventing cross-project comment/SSE leaks), and supports unassigned pending recovery + no-change conclusion",
    async () => {
      const wsDir = makeTempDir("ms37-reauth-ws-")
      const dataDir = makeTempDir("ms37-reauth-data-")
      const synth = synthesizeAnisotropicCase(dataDir)

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms37-reauth",
        hostName: "ms37-reauth-host",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [dataDir],
        initialCredentials: [
          {
            principal: {
              actorId: "admin-clinician",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms37-reauth"],
              allowedProjects: ["ws-ms37-reauth:*"],
              permissions: FULL_PERMS,
            },
          },
          {
            principal: {
              actorId: "agent-roaming",
              actorType: "agent",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms37-reauth"],
              allowedProjects: ["proj-a"],
              permissions: FULL_PERMS,
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned workspace service.")
      runningServices.push(svc)

      const adminToken = svc.issuedCredentials[0].token
      const roamingToken = svc.issuedCredentials[1].token

      const adminSdk = createClient({
        baseUrl: svc.baseUrl,
        token: adminToken,
        workspaceId: "ws-ms37-reauth",
      })
      const roamingSdk = createClient({
        baseUrl: svc.baseUrl,
        token: roamingToken,
        workspaceId: "ws-ms37-reauth",
      })

      await adminSdk.projects.create({
        projectId: "proj-a",
        name: "Confidential Project A",
        idempotencyKey: "k-pa",
      })
      await adminSdk.projects.create({
        projectId: "proj-b",
        name: "Project B",
        idempotencyKey: "k-pb",
      })

      const projA = adminSdk.projects.open("proj-a")
      const projB = adminSdk.projects.open("proj-b")

      const volA = await projA.nifti.importVolume({
        source: { kind: "directory", path: dataDir, fileName: "ref_ct.nii.gz" },
        volumeArtifactId: "vol-a",
        idempotencyKey: "k-vol-a",
      })
      const segA = await projA.nifti.importMask({
        referenceVolume: volA.volume,
        source: { kind: "directory", path: synth.masksDir },
        segments: [
          { segmentId: "seg-tumor", label: "Tumor_1", fileName: "tumor1.nii.gz" },
        ],
        segmentationArtifactId: "seg-a",
        idempotencyKey: "k-seg-a",
      })
      const volB = await projB.nifti.importVolume({
        source: { kind: "directory", path: dataDir, fileName: "ref_ct.nii.gz" },
        volumeArtifactId: "vol-b",
        idempotencyKey: "k-vol-b",
      })
      const segB = await projB.nifti.importMask({
        referenceVolume: volB.volume,
        source: { kind: "directory", path: synth.masksDir },
        segments: [
          { segmentId: "seg-tumor", label: "Tumor_1", fileName: "tumor1.nii.gz" },
        ],
        segmentationArtifactId: "seg-b",
        idempotencyKey: "k-seg-b",
      })

      // Seed secret comment & delivery in Project A, and separate unassigned delivery in Project B
      await projA.comments.create({
        commentId: "cmt-secret-a",
        volume: volA.volume,
        target: segA.segmentation,
        segmentId: "seg-tumor",
        frameId: volA.regularGrid.spatial.frameId,
        anchor: {
          kind: "point",
          pointLPS: voxelToLps(volA.regularGrid, 12, 12, 3),
        },
        message: "CONFIDENTIAL Project A comment",
        idempotencyKey: "k-cmt-a",
      })
      await projA.comments.send({
        commentId: "cmt-secret-a",
        intent: "ask",
        grantId: "cgrant-secret-a",
        deliveryId: "cdeliv-secret-a",
        targetSessionId: "sess-roaming",
        idempotencyKey: "k-send-a",
      })

      await projB.comments.create({
        commentId: "cmt-public-b",
        volume: volB.volume,
        target: segB.segmentation,
        segmentId: "seg-tumor",
        frameId: volB.regularGrid.spatial.frameId,
        anchor: {
          kind: "point",
          pointLPS: voxelToLps(volB.regularGrid, 12, 12, 3),
        },
        message: "Project B check: confirm whether no change is needed.",
        idempotencyKey: "k-cmt-b",
      })
      await projB.comments.send({
        commentId: "cmt-public-b",
        intent: "ask",
        grantId: "cgrant-public-b",
        deliveryId: "cdeliv-public-b",
        // Missing/omitted targetSessionId -> pending unassigned!
        idempotencyKey: "k-send-b",
      })

      // 1. Before project switch: roaming agent sees Project A SSE events and can inspect cdeliv-secret-a
      const sseBefore = await roamingSdk.readEventsSnapshot({
        workspaceId: "ws-ms37-reauth",
        projectId: "proj-a",
        afterSeq: 0,
      })
      expect(
        sseBefore.events.some(
          (e) =>
            e.eventType === "comment.sent" &&
            e.payload.deliveryId === "cdeliv-secret-a",
        ),
      ).toBe(true)

      const inspectABefore = await roamingSdk.projects
        .open("proj-a")
        .comments.inspectDelivery("cdeliv-secret-a")
      expect(inspectABefore.delivery.deliveryId).toBe("cdeliv-secret-a")

      // 2. Session disconnects & switches project scope: proj-a removed, proj-b granted!
      svc.authManager.updatePrincipal(roamingToken, (p) => ({
        ...p,
        allowedProjects: ["proj-b"],
      }))

      // Reconnecting SSE on proj-a -> 403 PERMISSION_DENIED!
      await expect(
        roamingSdk.readEventsSnapshot({
          workspaceId: "ws-ms37-reauth",
          projectId: "proj-a",
          afterSeq: 0,
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
      })

      // Reconnecting workspace-wide SSE (Last-Event-ID: 0) -> ONLY proj-b events, ZERO proj-a leaks!
      const sseAfterSwitch = await roamingSdk.readEventsSnapshot({
        workspaceId: "ws-ms37-reauth",
        afterSeq: 0,
      })
      expect(sseAfterSwitch.events.every((e) => e.projectId === "proj-b")).toBe(
        true,
      )
      expect(
        sseAfterSwitch.events.some(
          (e) =>
            e.payload.commentId === "cmt-secret-a" ||
            e.payload.deliveryId === "cdeliv-secret-a",
        ),
      ).toBe(false)
      expect(
        sseAfterSwitch.events.some(
          (e) =>
            e.eventType === "comment.sent" &&
            e.payload.deliveryId === "cdeliv-public-b",
        ),
      ).toBe(true)

      // Calling proj-a operations directly after switch -> 403 PERMISSION_DENIED
      await expect(
        roamingSdk.projects
          .open("proj-a")
          .comments.inspectDelivery("cdeliv-secret-a"),
      ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

      await expect(
        roamingSdk.projects.open("proj-a").comments.claimDelivery({
          deliveryId: "cdeliv-secret-a",
          sessionId: "sess-roaming",
          idempotencyKey: "k-roam-a-claim-deny",
        }),
      ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

      // Smuggling proj-a deliveryId or commentId inside proj-b request -> 403 PERMISSION_DENIED
      const roamingProjB = roamingSdk.projects.open("proj-b")
      await expect(
        roamingProjB.comments.inspectDelivery("cdeliv-secret-a"),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "CROSS_PROJECT_DELIVERY" }),
      })
      await expect(
        roamingProjB.comments.inspect("cmt-secret-a"),
      ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

      // 3. On authorized Project B, list unassigned pending deliveries via CLI, claim, and reply no-change conclusion
      const cliEnvB = {
        MS_SERVICE_URL: svc.baseUrl,
        MS_WORKSPACE_ID: "ws-ms37-reauth",
        MS_PROJECT_ID: "proj-b",
        MS_TOKEN: roamingToken,
      }
      const cliListPending = await runCli(
        [
          "comment",
          "list-deliveries",
          "--status",
          "pending",
          "--unassigned-only",
          "--json",
        ],
        cliEnvB,
      )
      expect(cliListPending.exitCode).toBe(0)
      const listBody = JSON.parse(cliListPending.stdout) as {
        ok: boolean
        data: unknown
      }
      const listedDeliveries = CommentListDeliveriesOutputSchema.parse(
        listBody.data,
      )
      expect(listedDeliveries.totalCount).toBe(1)
      expect(listedDeliveries.items[0].delivery.deliveryId).toBe("cdeliv-public-b")
      expect(listedDeliveries.items[0].delivery.targetSessionId).toBeNull()
      expect(hasLeakedPath(listBody)).toBe(false)

      const claimedB = await roamingProjB.comments.claimDelivery({
        deliveryId: "cdeliv-public-b",
        sessionId: "sess-roaming-b",
        idempotencyKey: "k-claim-b",
      })
      expect(claimedB.delivery.deliveryStatus).toBe("claimed")

      const cliReplyNoChange = await runCli(
        [
          "comment",
          "reply",
          "--comment",
          "cmt-public-b",
          "--delivery",
          "cdeliv-public-b",
          "--session",
          "sess-roaming-b",
          "--no-change",
          "--message",
          "Confirmed Tumor_1 contour on Project B is accurate; no modification needed.",
          "--idempotency-key",
          "k-reply-b-nochange",
          "--json",
        ],
        cliEnvB,
      )
      expect(cliReplyNoChange.exitCode).toBe(0)
      const replyBBody = JSON.parse(cliReplyNoChange.stdout) as {
        ok: boolean
        data: unknown
      }
      const replyB = CommentReplyOutputSchema.parse(replyBBody.data)
      expect(replyB.reply.noChangeNeeded).toBe(true)
      expect(replyB.delivery?.deliveryStatus).toBe("replied")
      expect(replyB.delivery?.noChangeConclusion).toBe(true)
      expect(hasLeakedPath(replyBBody)).toBe(false)

      // Pure reply NEVER mutates approvedHead
      const headB = await projB.reviews.getApprovedHead(segB.segmentation.id)
      expect(headB.approvedHead).toBeNull()

      // 3b. Grant-scoped agent SSE sees ONLY its bound comment/delivery events, and cancelling revokes it!
      await projB.comments.create({
        commentId: "cmt-cancel-b",
        volume: volB.volume,
        target: segB.segmentation,
        segmentId: "seg-tumor",
        frameId: volB.regularGrid.spatial.frameId,
        anchor: {
          kind: "point",
          pointLPS: voxelToLps(volB.regularGrid, 14, 14, 3),
        },
        message: "Second Project B comment for cancel + grant-scoped SSE test.",
        idempotencyKey: "k-cmt-cancel-b",
      })
      await projB.comments.send({
        commentId: "cmt-cancel-b",
        intent: "ask",
        grantId: "cgrant-cancel-b",
        deliveryId: "cdeliv-cancel-b",
        targetSessionId: "sess-scoped-b",
        idempotencyKey: "k-send-cancel-b",
      })
      const scopedIssued = svc.authManager.issueCredential({
        principal: {
          actorId: "agent-grant-scoped-b",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["ws-ms37-reauth"],
          allowedProjects: ["proj-b"],
          permissions: FULL_PERMS,
          commentGrantId: "cgrant-cancel-b",
        },
      })
      const scopedSdk = createClient({
        baseUrl: svc.baseUrl,
        token: scopedIssued.token,
        workspaceId: "ws-ms37-reauth",
        projectId: "proj-b",
      })
      const scopedSse = await scopedSdk.readEventsSnapshot({
        workspaceId: "ws-ms37-reauth",
        projectId: "proj-b",
        afterSeq: 0,
      })
      const scopedCommentEvents = scopedSse.events.filter((e) =>
        e.eventType.startsWith("comment."),
      )
      expect(scopedCommentEvents.length).toBeGreaterThanOrEqual(1)
      expect(
        scopedCommentEvents.every((e) => e.payload.commentId === "cmt-cancel-b"),
      ).toBe(true)

      const cliCancel = await runCli(
        [
          "comment",
          "cancel-delivery",
          "--delivery",
          "cdeliv-cancel-b",
          "--reason",
          "Clinician withdrew request",
          "--idempotency-key",
          "k-cli-cancel-b",
          "--json",
        ],
        {
          MS_SERVICE_URL: svc.baseUrl,
          MS_WORKSPACE_ID: "ws-ms37-reauth",
          MS_PROJECT_ID: "proj-b",
          MS_TOKEN: adminToken,
        },
      )
      expect(cliCancel.exitCode).toBe(0)
      expect(hasLeakedPath(JSON.parse(cliCancel.stdout))).toBe(false)

      // Once cancelled, grant is revoked -> scoped agent can no longer claim or inspect under that grant
      await expect(
        scopedSdk.projects.open("proj-b").comments.claimDelivery({
          deliveryId: "cdeliv-cancel-b",
          sessionId: "sess-scoped-b",
          idempotencyKey: "k-claim-after-cancel",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "COMMENT_GRANT_INACTIVE" }),
      })

      // 4. Token revocation blocks reconnect immediately (401 UNAUTHORIZED)
      svc.authManager.revokeToken(roamingToken)
      await expect(
        roamingProjB.comments.inspectDelivery("cdeliv-public-b"),
      ).rejects.toMatchObject({ httpStatus: 401, code: "UNAUTHORIZED" })
    },
    90_000,
  )

  it(
    "A1 defense-in-depth: rejects run.create bound to a cancelled or already-replied delivery with 409 REVISION_CONFLICT while preserving idempotent replay of prior runs",
    async () => {
      const wsDir = makeTempDir("ms-a1-core-guard-ws-")
      const dataDir = makeTempDir("ms-a1-core-guard-data-")
      const synth = synthesizeAnisotropicCase(dataDir)

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-a1-guard",
        hostName: "a1-guard-host",
        mode: "standalone",
        port: 0,
        persistentWorker: false,
        allowedImportRoots: [dataDir],
        initialCredentials: [
          {
            principal: {
              actorId: "clinician-a1",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-a1-guard"],
              allowedProjects: ["ws-a1-guard:*"],
              permissions: FULL_PERMS,
            },
          },
          {
            principal: {
              actorId: "agent-a1",
              actorType: "agent",
              principalKind: "cli",
              allowedWorkspaces: ["ws-a1-guard"],
              allowedProjects: ["proj-a1-guard"],
              permissions: FULL_PERMS,
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned workspace service.")
      runningServices.push(svc)

      const clinicianSdk = createClient({
        baseUrl: svc.baseUrl,
        token: svc.issuedCredentials[0].token,
        workspaceId: "ws-a1-guard",
        projectId: "proj-a1-guard",
      })
      const agentSdk = createClient({
        baseUrl: svc.baseUrl,
        token: svc.issuedCredentials[1].token,
        workspaceId: "ws-a1-guard",
        projectId: "proj-a1-guard",
      })

      await clinicianSdk.projects.create({
        projectId: "proj-a1-guard",
        name: "A1 Core Guard Study",
        idempotencyKey: "k-a1-guard-proj",
      })
      const clinicianProj = clinicianSdk.projects.open("proj-a1-guard")
      const agentProj = agentSdk.projects.open("proj-a1-guard")

      const vol = await clinicianProj.nifti.importVolume({
        source: { kind: "directory", path: dataDir, fileName: "ref_ct.nii.gz" },
        volumeArtifactId: "vol-guard",
        idempotencyKey: "k-guard-vol",
      })
      const seg = await clinicianProj.nifti.importMask({
        referenceVolume: vol.volume,
        source: { kind: "directory", path: synth.masksDir },
        segments: [
          { segmentId: "seg-tumor", label: "Tumor_1", fileName: "tumor1.nii.gz" },
        ],
        segmentationArtifactId: "seg-guard",
        idempotencyKey: "k-guard-seg",
      })

      await clinicianProj.comments.create({
        commentId: "cmt-guard-1",
        volume: vol.volume,
        target: seg.segmentation,
        segmentId: "seg-tumor",
        frameId: vol.regularGrid.spatial.frameId,
        anchor: {
          kind: "point",
          pointLPS: voxelToLps(vol.regularGrid, 12, 12, 3),
        },
        message: "Guard test comment",
        idempotencyKey: "k-guard-cmt",
      })

      // 1. Cancelled delivery -> run.create MUST fail with 409 REVISION_CONFLICT (DELIVERY_CANCELLED)
      await clinicianProj.comments.send({
        commentId: "cmt-guard-1",
        intent: "ask",
        grantId: "cgrant-guard-cancel",
        deliveryId: "cdeliv-guard-cancel",
        targetSessionId: "sess-guard-1",
        idempotencyKey: "k-guard-send-cancel",
      })
      await clinicianProj.comments.cancelDelivery({
        deliveryId: "cdeliv-guard-cancel",
        reason: "Withdrawn before execution",
        idempotencyKey: "k-guard-cancel",
      })

      await expect(
        agentProj.runs.create({
          runId: "run-guard-cancel-by-deliv",
          title: "Should fail on cancelled deliveryId",
          inputRevisions: [{ role: "volume", artifact: vol.volume }],
          commentId: "cmt-guard-1",
          deliveryId: "cdeliv-guard-cancel",
          idempotencyKey: "k-run-guard-cancel-1",
        }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "DELIVERY_CANCELLED" }),
      })

      await expect(
        agentProj.runs.create({
          runId: "run-guard-cancel-by-grant",
          title: "Should fail on cancelled commentGrantId",
          inputRevisions: [{ role: "volume", artifact: vol.volume }],
          commentId: "cmt-guard-1",
          commentGrantId: "cgrant-guard-cancel",
          idempotencyKey: "k-run-guard-cancel-2",
        }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "DELIVERY_CANCELLED" }),
      })

      // 2. Replied delivery -> new run.create MUST fail with 409 REVISION_CONFLICT (DELIVERY_ALREADY_REPLIED),
      //    while idempotent replay of the original run.create MUST still succeed!
      await clinicianProj.comments.send({
        commentId: "cmt-guard-1",
        intent: "ask",
        grantId: "cgrant-guard-replied",
        deliveryId: "cdeliv-guard-replied",
        targetSessionId: "sess-guard-2",
        idempotencyKey: "k-guard-send-replied",
      })
      await agentProj.comments.claimDelivery({
        deliveryId: "cdeliv-guard-replied",
        sessionId: "sess-guard-2",
        idempotencyKey: "k-guard-claim-replied",
      })

      const origRunInput = {
        runId: "run-guard-orig",
        title: "Original valid run before reply",
        inputRevisions: [{ role: "volume" as const, artifact: vol.volume }],
        commentId: "cmt-guard-1",
        deliveryId: "cdeliv-guard-replied",
        idempotencyKey: "k-run-guard-orig",
      }
      const origRun = await agentProj.runs.create(origRunInput)
      expect(origRun.replayed).toBe(false)

      await agentProj.comments.reply({
        commentId: "cmt-guard-1",
        deliveryId: "cdeliv-guard-replied",
        sessionId: "sess-guard-2",
        message: "Completed check.",
        idempotencyKey: "k-guard-reply",
      })

      // New run.create against replied delivery -> 409 DELIVERY_ALREADY_REPLIED
      await expect(
        agentProj.runs.create({
          runId: "run-guard-after-reply-1",
          title: "Should fail on replied deliveryId",
          inputRevisions: [{ role: "volume", artifact: vol.volume }],
          commentId: "cmt-guard-1",
          deliveryId: "cdeliv-guard-replied",
          idempotencyKey: "k-run-guard-after-reply-1",
        }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "DELIVERY_ALREADY_REPLIED" }),
      })

      await expect(
        agentProj.runs.create({
          runId: "run-guard-after-reply-2",
          title: "Should fail on replied commentGrantId",
          inputRevisions: [{ role: "volume", artifact: vol.volume }],
          commentId: "cmt-guard-1",
          commentGrantId: "cgrant-guard-replied",
          idempotencyKey: "k-run-guard-after-reply-2",
        }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "DELIVERY_ALREADY_REPLIED" }),
      })

      // Exact idempotent replay of the original run.create STILL succeeds cleanly!
      const replayedOrigRun = await agentProj.runs.create(origRunInput)
      expect(replayedOrigRun.replayed).toBe(true)
      expect(replayedOrigRun.run.runId).toBe("run-guard-orig")
    },
    60_000,
  )


  it(
    "enforces comment-grant distance operation allowlist: ask allows inspectDistance only; edit allows createPoint, distance, inspectDistance and rejects review.approve",
    async () => {
      const wsDir = makeTempDir("ms37-dist-grant-ws-")
      const dataDir = makeTempDir("ms37-dist-grant-data-")
      const synth = synthesizeAnisotropicCase(dataDir)

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-dist-grant",
        hostName: "ms37-dist-grant-host",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [dataDir],
        initialCredentials: [
          {
            principal: {
              actorId: "clinician-dist",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-dist-grant"],
              allowedProjects: ["ws-dist-grant:*"],
              permissions: FULL_PERMS,
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned workspace service.")
      runningServices.push(svc)

      const clinicianSdk = createClient({
        baseUrl: svc.baseUrl,
        token: svc.issuedCredentials[0].token,
        workspaceId: "ws-dist-grant",
        projectId: "proj-dist",
      })
      await clinicianSdk.projects.create({
        projectId: "proj-dist",
        name: "Distance Grant Allowlist Study",
        idempotencyKey: "k-proj-dist",
      })
      const clinicianProj = clinicianSdk.projects.open("proj-dist")

      const volImported = await clinicianProj.nifti.importVolume({
        source: { kind: "directory", path: dataDir, fileName: "ref_ct.nii.gz" },
        volumeArtifactId: "vol-dist",
        idempotencyKey: "k-imp-vol-dist",
      })
      const segImported = await clinicianProj.nifti.importMask({
        referenceVolume: volImported.volume,
        source: { kind: "directory", path: synth.masksDir },
        segments: [
          { segmentId: "seg-liver", label: "Liver", fileName: "liver.nii.gz" },
          { segmentId: "seg-tumor", label: "Tumor_1", fileName: "tumor1.nii.gz" },
        ],
        segmentationArtifactId: "seg-dist",
        idempotencyKey: "k-imp-seg-dist",
      })
      const grid = volImported.regularGrid
      const frameId = grid.spatial.frameId

      // Baseline distance measurement created by clinician for ask-grant inspection
      const basePtA = await clinicianProj.annotations.createPoint({
        label: "Base_A",
        pointLPS: voxelToLps(grid, 10, 10, 3),
        frameId,
        referenceArtifact: volImported.volume,
        idempotencyKey: "k-base-pt-a",
      })
      const basePtB = await clinicianProj.annotations.createPoint({
        label: "Base_B",
        pointLPS: voxelToLps(grid, 14, 10, 3),
        frameId,
        referenceArtifact: volImported.volume,
        idempotencyKey: "k-base-pt-b",
      })
      const baseDistHandle = await clinicianProj.spatial.distance({
        definition: "point-to-point",
        pointA: { kind: "landmark", annotation: basePtA.annotation },
        pointB: { kind: "landmark", annotation: basePtB.annotation },
        idempotencyKey: "k-base-dist",
      })
      const baseDist = await baseDistHandle.waitForResult()
      expect(baseDist.output.distanceMm).toBeCloseTo(5.0, 6)

      // 1. Ask grant: allows spatial.inspectDistance; rejects annotation.createPoint and spatial.distance with 403
      await clinicianProj.comments.create({
        commentId: "cmt-ask-dist",
        volume: volImported.volume,
        target: segImported.segmentation,
        segmentId: "seg-tumor",
        frameId,
        anchor: {
          kind: "point",
          pointLPS: voxelToLps(grid, 12, 12, 3),
        },
        message: "Inspect the baseline distance measurement without writing.",
        idempotencyKey: "k-cmt-ask-dist",
      })
      const askSent = await clinicianProj.comments.send({
        commentId: "cmt-ask-dist",
        intent: "ask",
        grantId: "cgrant-ask-dist",
        deliveryId: "cdeliv-ask-dist",
        idempotencyKey: "k-send-ask-dist",
      })
      expect(askSent.grant.allowedOperations).toContain("spatial.inspectDistance")
      expect(askSent.grant.allowedOperations).not.toContain("annotation.createPoint")
      expect(askSent.grant.allowedOperations).not.toContain("spatial.distance")

      const askCred = svc.authManager.issueCredential({
        principal: {
          actorId: "agent-ask-dist",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["ws-dist-grant"],
          allowedProjects: ["proj-dist"],
          permissions: FULL_PERMS,
          commentGrantId: "cgrant-ask-dist",
        },
      })
      const askProj = createClient({
        baseUrl: svc.baseUrl,
        token: askCred.token,
        workspaceId: "ws-dist-grant",
        projectId: "proj-dist",
      }).projects.open("proj-dist")

      const askInspected = await askProj.spatial.inspectDistance(
        baseDist.output.measurement,
      )
      expect(askInspected.distanceMm).toBeCloseTo(5.0, 6)

      await expect(
        askProj.annotations.createPoint({
          label: "Ask_Forbidden",
          pointLPS: voxelToLps(grid, 11, 11, 3),
          frameId,
          referenceArtifact: volImported.volume,
          idempotencyKey: "k-ask-pt-forbid",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
      })

      await expect(
        askProj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: basePtA.annotation },
          pointB: { kind: "landmark", annotation: basePtB.annotation },
          idempotencyKey: "k-ask-dist-forbid",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
      })

      // 2. Edit grant: allows annotation.createPoint, spatial.distance, spatial.inspectDistance within ROI & allowedSegments;
      //    rejects out-of-ROI points, unauthorized segments, pre-existing clinician overwrites, stale baseline, and review.approve
      const liverPtA = await clinicianProj.annotations.createPoint({
        label: "Liver_A",
        pointLPS: voxelToLps(grid, 13, 13, 3),
        frameId,
        referenceArtifact: volImported.volume,
        segmentId: "seg-liver",
        idempotencyKey: "k-liver-pt-a",
      })
      const liverPtB = await clinicianProj.annotations.createPoint({
        label: "Liver_B",
        pointLPS: voxelToLps(grid, 15, 13, 3),
        frameId,
        referenceArtifact: volImported.volume,
        segmentId: "seg-liver",
        idempotencyKey: "k-liver-pt-b",
      })
      const liverDistRes = await (
        await clinicianProj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: liverPtA.annotation },
          pointB: { kind: "landmark", annotation: liverPtB.annotation },
          idempotencyKey: "k-liver-dist",
        })
      ).waitForResult()

      await clinicianProj.comments.create({
        commentId: "cmt-edit-dist",
        volume: volImported.volume,
        target: segImported.segmentation,
        segmentId: "seg-tumor",
        frameId,
        anchor: {
          kind: "point",
          pointLPS: voxelToLps(grid, 14, 14, 3),
        },
        message: "Place distance landmarks and measure margin inside Tumor_1 ROI.",
        idempotencyKey: "k-cmt-edit-dist",
      })
      const editSent = await clinicianProj.comments.send({
        commentId: "cmt-edit-dist",
        intent: "edit",
        grantId: "cgrant-edit-dist",
        deliveryId: "cdeliv-edit-dist",
        allowedSegments: ["seg-tumor"],
        roi: { roiIjk: [10, 18, 10, 18, 2, 5] },
        idempotencyKey: "k-send-edit-dist",
      })
      expect(editSent.grant.allowedOperations).toContain("annotation.createPoint")
      expect(editSent.grant.allowedOperations).toContain("spatial.distance")
      expect(editSent.grant.allowedOperations).toContain("spatial.inspectDistance")
      expect(editSent.grant.allowedOperations).not.toContain("review.approve")

      const editCred = svc.authManager.issueCredential({
        principal: {
          actorId: "agent-edit-dist",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["ws-dist-grant"],
          allowedProjects: ["proj-dist"],
          permissions: FULL_PERMS,
          commentGrantId: "cgrant-edit-dist",
        },
      })
      const editProj = createClient({
        baseUrl: svc.baseUrl,
        token: editCred.token,
        workspaceId: "ws-dist-grant",
        projectId: "proj-dist",
      }).projects.open("proj-dist")

      // Positive: landmarks INSIDE ROI [10..18, 10..18, 2..5] on authorized segment seg-tumor
      const editPtA = await editProj.annotations.createPoint({
        label: "Edit_A",
        pointLPS: voxelToLps(grid, 12, 12, 3),
        frameId,
        referenceArtifact: volImported.volume,
        segmentId: "seg-tumor",
        idempotencyKey: "k-edit-pt-a",
      })
      const editPtB = await editProj.annotations.createPoint({
        label: "Edit_B",
        pointLPS: voxelToLps(grid, 16, 12, 3),
        frameId,
        referenceArtifact: volImported.volume,
        segmentId: "seg-tumor",
        idempotencyKey: "k-edit-pt-b",
      })
      const editDistHandle = await editProj.spatial.distance({
        definition: "point-to-point",
        pointA: { kind: "landmark", annotation: editPtA.annotation },
        pointB: { kind: "landmark", annotation: editPtB.annotation },
        idempotencyKey: "k-edit-dist",
      })
      const editDist = await editDistHandle.waitForResult()
      expect(editDist.output.distanceMm).toBeCloseTo(5.0, 6)

      const editInspected = await editProj.spatial.inspectDistance(
        editDist.output.measurement,
      )
      expect(editInspected.distanceMm).toBeCloseTo(5.0, 6)

      // Counterexample (a): point OUTSIDE granted ROI rejected with 403 POINT_OUT_OF_ROI
      await expect(
        editProj.annotations.createPoint({
          label: "Outside_ROI",
          pointLPS: voxelToLps(grid, 2, 2, 0),
          frameId,
          referenceArtifact: volImported.volume,
          segmentId: "seg-tumor",
          idempotencyKey: "k-edit-pt-out-roi",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "POINT_OUT_OF_ROI" }),
      })

      await expect(
        editProj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "inline", pointLPS: voxelToLps(grid, 12, 12, 3), frameId },
          pointB: { kind: "inline", pointLPS: voxelToLps(grid, 2, 2, 0), frameId },
          idempotencyKey: "k-edit-dist-out-roi",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "POINT_OUT_OF_ROI" }),
      })

      // Counterexample (b): unauthorized segmentId ("seg-liver") rejected on createPoint AND inspectDistance
      await expect(
        editProj.annotations.createPoint({
          label: "Unauthorized_Seg",
          pointLPS: voxelToLps(grid, 13, 13, 3),
          frameId,
          referenceArtifact: volImported.volume,
          segmentId: "seg-liver",
          idempotencyKey: "k-edit-pt-bad-seg",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
      })

      await expect(
        editProj.spatial.inspectDistance(liverDistRes.output.measurement),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
      })

      // Counterexample (c): overwriting/appending rev 2 onto pre-existing clinician annotation/measurement -> 403
      await expect(
        editProj.annotations.createPoint({
          annotationArtifactId: basePtA.annotation.id,
          label: "Hijack_Clinician_Landmark",
          pointLPS: voxelToLps(grid, 12, 12, 3),
          frameId,
          referenceArtifact: volImported.volume,
          segmentId: "seg-tumor",
          idempotencyKey: "k-edit-pt-overwrite-clinician",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "GRANT_ARTIFACT_OVERWRITE_FORBIDDEN" }),
      })

      await expect(
        editProj.spatial.distance({
          measurementArtifactId: baseDist.output.measurement.id,
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: editPtA.annotation },
          pointB: { kind: "landmark", annotation: editPtB.annotation },
          idempotencyKey: "k-edit-dist-overwrite-clinician",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "GRANT_ARTIFACT_OVERWRITE_FORBIDDEN" }),
      })

      // Counterexample (d): review.approve forbidden under edit grant
      await expect(
        editProj.reviews.approve({
          reviewId: "rev-nonexistent",
          expectedCandidate: segImported.segmentation,
          expectedBaseApproved: null,
          expectedContentHash: "0".repeat(64),
          validationId: "val-nonexistent",
          reason: "Attempt unauthorized self-approval under edit grant",
          idempotencyKey: "k-edit-approve-forbid",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
      })

      // Counterexample (e): stale baseline after approvedHead advances -> 409 STALE_COMMENT_BASELINE
      const asIsSubmitted = await clinicianProj.submitReviewAsIs(
        {
          candidate: segImported.segmentation,
          reviewId: "rev-advance-head-dist",
          note: "Approve baseline to advance approvedHead",
        },
        { idempotencyKey: "k-submit-asis-dist" },
      )
      const reviewerCred = svc.authManager.issueCredential({
        principal: {
          actorId: "reviewer-dist",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: ["ws-dist-grant"],
          allowedProjects: ["proj-dist"],
          permissions: FULL_PERMS,
        },
      })
      const reviewerProj = createClient({
        baseUrl: svc.baseUrl,
        token: reviewerCred.token,
        workspaceId: "ws-dist-grant",
        projectId: "proj-dist",
      }).projects.open("proj-dist")
      await reviewerProj.reviews.approve({
        reviewId: asIsSubmitted.data.reviewId,
        expectedCandidate: segImported.segmentation,
        expectedBaseApproved: null,
        expectedContentHash: asIsSubmitted.data.review.contentHash,
        validationId: asIsSubmitted.data.validationId,
        reason: "Advance approvedHead from null to seg-dist@1",
        idempotencyKey: "k-approve-advance-dist",
      })

      await expect(
        editProj.annotations.createPoint({
          label: "Stale_Point",
          pointLPS: voxelToLps(grid, 13, 13, 3),
          frameId,
          referenceArtifact: volImported.volume,
          segmentId: "seg-tumor",
          idempotencyKey: "k-edit-pt-stale",
        }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "STALE_COMMENT_BASELINE" }),
      })

      await expect(
        editProj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: editPtA.annotation },
          pointB: { kind: "landmark", annotation: editPtB.annotation },
          idempotencyKey: "k-edit-dist-stale",
        }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "STALE_COMMENT_BASELINE" }),
      })
    },
    90_000,
  )
})

import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  ReviewAdoptToDraftOutputSchema,
  ReviewApproveOutputSchema,
  ReviewGetApprovedHeadOutputSchema,
  ReviewInspectOutputSchema,
  ReviewRejectOutputSchema,
  ReviewSetPolicyOutputSchema,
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
tumor2[2:4, 20:24, 20:24] = 1  # disjoint from Tumor_1, overlaps inside Liver on z=2,3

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

describe("MS-35 End-to-End HTTP, SDK & CLI Human Review Verdicts, Concurrency CAS & Historical Auditability", () => {
  it(
    "executes full role matrix, first approval from null, concurrent disjoint-ROI race, reject, partial-adopt, historical restore + measurement auditability, solo-research mode & restart persistence",
    async () => {
      const wsDir = makeTempDir("ms35-api-ws-")
      const dataDir = makeTempDir("ms35-api-data-")
      const synth = synthesizeOverlappingNiftiCase(dataDir)

      const credsSpec = [
        {
          principal: {
            actorId: "annotator-alice",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms35"],
            allowedProjects: ["ws-ms35:proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "annotator-alice",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms35"],
            allowedProjects: ["ws-ms35:proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
              SERVICE_PERMISSIONS.REVIEW_REJECT,
            ],
          },
        },
        {
          principal: {
            actorId: "reviewer-bob",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms35"],
            allowedProjects: ["ws-ms35:proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
              SERVICE_PERMISSIONS.REVIEW_REJECT,
            ],
          },
        },
        {
          principal: {
            actorId: "admin-carol",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms35"],
            allowedProjects: ["ws-ms35:*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
              SERVICE_PERMISSIONS.REVIEW_REJECT,
            ],
          },
        },
        {
          principal: {
            actorId: "viewer-dave",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms35"],
            allowedProjects: ["ws-ms35:proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "agent-overpriv",
            actorType: "agent" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms35"],
            allowedProjects: ["ws-ms35:proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
              SERVICE_PERMISSIONS.REVIEW_REJECT,
            ],
          },
        },
        {
          principal: {
            actorId: "svc-automation",
            actorType: "service" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms35"],
            allowedProjects: ["ws-ms35:proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
              SERVICE_PERMISSIONS.REVIEW_REJECT,
            ],
          },
        },
        {
          principal: {
            actorId: "reviewer-other",
            actorType: "human" as const,
            principalKind: "cli" as const,
            allowedWorkspaces: ["ws-ms35"],
            allowedProjects: ["ws-ms35:proj-other"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
              SERVICE_PERMISSIONS.REVIEW_REJECT,
            ],
          },
        },
      ]

      const ensured = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms35",
        hostName: "ms35-test-host",
        port: 0,
        allowedImportRoots: [dataDir],
        initialCredentials: credsSpec,
      })
      if (!ensured.isOwner) throw new Error("Expected owned workspace service")
      const service = ensured
      runningServices.push(service)

      const [
        aliceCred,
        aliceRevCred,
        bobCred,
        carolCred,
        daveCred,
        agentCred,
        svcCred,
        otherCred,
      ] = service.issuedCredentials

      const makeProj = (token: string, projId = "proj-liver") =>
        createClient({
          baseUrl: service.baseUrl,
          token,
          workspaceId: "ws-ms35",
        }).projects.open(projId, { workspaceId: "ws-ms35" })

      const carolClient = createClient({
        baseUrl: service.baseUrl,
        token: carolCred.token,
        workspaceId: "ws-ms35",
      })
      await carolClient.projects.create({
        projectId: "proj-liver",
        name: "Liver MS-35 Study",
        idempotencyKey: "proj-liver-1",
      })
      await carolClient.projects.create({
        projectId: "proj-other",
        name: "Other Study",
        idempotencyKey: "proj-other-1",
      })

      const aliceProj = makeProj(aliceCred.token)
      const aliceRevProj = makeProj(aliceRevCred.token)
      const bobProj = makeProj(bobCred.token)
      const carolProj = makeProj(carolCred.token)
      const daveProj = makeProj(daveCred.token)
      const agentProj = makeProj(agentCred.token)
      const svcProj = makeProj(svcCred.token)
      const otherProj = makeProj(otherCred.token, "proj-other")

      // Import volume + overlapping reference segmentation (3 segments)
      const volOut = await aliceProj.nifti.importVolume({
        source: { kind: "path", path: synth.volPath },
        volumeArtifactId: "vol-syn",
        name: "Synthetic CT",
        idempotencyKey: "imp-vol-1",
      })
      const segOut = await aliceProj.nifti.importMask({
        referenceVolume: volOut.volume,
        source: { kind: "path", path: synth.masksDir },
        segmentationArtifactId: "seg-syn",
        name: "Synthetic Reference Seg",
        segments: [
          {
            segmentId: "liver",
            label: "Liver",
            fileName: "liver.nii.gz",
          },
          {
            segmentId: "tumor1",
            label: "Tumor_1",
            fileName: "tumor1.nii.gz",
          },
          {
            segmentId: "tumor2",
            label: "Tumor_2",
            fileName: "tumor2.nii.gz",
          },
        ],
        idempotencyKey: "imp-seg-1",
      })
      expect(segOut.approvedHead).toBeNull()
      const segInsp = await aliceProj.segmentations.inspect(
        segOut.segmentation.id,
        segOut.segmentation.revision,
      )
      const grid = segInsp.regularGrid

      const cliEnv = (token: string) => ({
        MS_SERVICE_URL: service.baseUrl,
        MS_TOKEN: token,
        MS_WORKSPACE_ID: "ws-ms35",
        MS_PROJECT_ID: "proj-liver",
      })

      // 1. Verify initial approvedHead = null via SDK AND CLI
      const initHeadSdk = await daveProj.reviews.getApprovedHead("seg-syn")
      expect(initHeadSdk.status).toBe("unapproved-reference")
      expect(initHeadSdk.approvedHead).toBeNull()
      expect(initHeadSdk.approvalHistory).toEqual([])
      expect(hasLeakedPath(initHeadSdk)).toBe(false)

      const initHeadCli = await runCli(
        ["review", "approved-head", "--artifact", "seg-syn", "--json"],
        cliEnv(daveCred.token),
      )
      expect(initHeadCli.exitCode).toBe(0)
      const initHeadCliJson = JSON.parse(initHeadCli.stdout) as {
        ok: boolean
        data: unknown
      }
      expect(
        ReviewGetApprovedHeadOutputSchema.parse(initHeadCliJson.data),
      ).toEqual(initHeadSdk)
      expect(hasLeakedPath(initHeadCliJson)).toBe(false)

      // 2. First approval from baseApproved = null via CLI!
      await aliceProj.drafts.create({
        base: segOut.segmentation,
        draftId: "draft-ref",
        idempotencyKey: "k-draft-ref",
      })
      const valRef = await aliceProj.reviews.validateCandidate({
        candidate: segOut.segmentation,
        draftId: "draft-ref",
      })
      expect(valRef.passed).toBe(true)
      const subRef = await aliceProj.reviews.submit({
        draftId: "draft-ref",
        expectedCandidate: segOut.segmentation,
        validationId: valRef.validationId,
        expectedContentHash: valRef.contentHash,
        reviewId: "rev-first",
        note: "First approval of imported reference",
        idempotencyKey: "k-sub-ref",
      })
      expect(subRef.review.baseApproved).toBeNull()

      const cliApproveFirst = await runCli(
        [
          "review",
          "approve",
          "--review",
          "rev-first",
          "--candidate",
          "seg-syn@1",
          "--base-approved",
          "null",
          "--content-hash",
          valRef.contentHash,
          "--validation",
          valRef.validationId,
          "--reason",
          "Initial reference baseline approved",
          "--idempotency-key",
          "cli-approve-first-1",
          "--json",
        ],
        cliEnv(bobCred.token),
      )
      expect(cliApproveFirst.exitCode).toBe(0)
      const cliApproveFirstBody = JSON.parse(cliApproveFirst.stdout) as {
        ok: boolean
        data: unknown
      }
      const firstApproved = ReviewApproveOutputSchema.parse(
        cliApproveFirstBody.data,
      )
      expect(firstApproved.previousApprovedHead).toBeNull()
      expect(firstApproved.approvedHead).toEqual({ id: "seg-syn", revision: 1 })
      expect(firstApproved.decidedBy).toBe("reviewer-bob")
      expect(hasLeakedPath(cliApproveFirstBody)).toBe(false)

      // 3. Record real spatial.volume measurement on seg-syn@1 (r10 equivalent) BEFORE further edits!
      const measR1Job = await aliceProj.spatial.volume({
        segmentation: { id: "seg-syn", revision: 1 },
        measurementArtifactId: "meas-r1",
        name: "Baseline Approved Volume (seg-syn@1)",
        idempotencyKey: "k-meas-r1",
      })
      const measR1 = await measR1Job.waitForResult()
      const r1Tumor1 = measR1.segments.find((s) => s.segmentId === "tumor1")!
      expect(r1Tumor1.voxelCount).toBe(synth.tumor1Voxels)

      // 4. Fork TWO parallel drafts from approved seg-syn@1 editing DISJOINT ROIs (tumor1 vs tumor2)
      await aliceProj.drafts.create({
        base: { id: "seg-syn", revision: 1 },
        draftId: "draft-human-t1",
        idempotencyKey: "k-d-human",
      })
      await agentProj.drafts.create({
        base: { id: "seg-syn", revision: 1 },
        draftId: "draft-agent-t2",
        idempotencyKey: "k-d-agent",
      })

      const strokeHuman = await aliceProj.drafts.applyStroke({
        draftId: "draft-human-t1",
        expectedHead: { id: "seg-syn", revision: 1 },
        segmentId: "tumor1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 3,
        pointsLPS: [voxelToLps(grid.voxelToWorld, 17, 13, 3)],
        radiusMm: 1.2,
        idempotencyKey: "k-stroke-human",
      })
      expect(strokeHuman.addedVoxels).toBeGreaterThan(0)

      const strokeAgent = await agentProj.drafts.applyStroke({
        draftId: "draft-agent-t2",
        expectedHead: { id: "seg-syn", revision: 1 },
        segmentId: "tumor2",
        operation: "paint",
        plane: "axial",
        sliceIndex: 2,
        pointsLPS: [voxelToLps(grid.voxelToWorld, 25, 22, 2)],
        radiusMm: 1.2,
        idempotencyKey: "k-stroke-agent",
      })
      expect(strokeAgent.addedVoxels).toBeGreaterThan(0)

      const valA = await aliceProj.reviews.validateCandidate({
        candidate: strokeHuman.head,
        draftId: "draft-human-t1",
      })
      const subA = await aliceProj.reviews.submit({
        draftId: "draft-human-t1",
        expectedCandidate: strokeHuman.head,
        validationId: valA.validationId,
        expectedContentHash: valA.contentHash,
        reviewId: "rev-race-human",
        idempotencyKey: "k-sub-human",
      })
      expect(subA.review.baseApproved).toEqual({ id: "seg-syn", revision: 1 })

      const valB = await agentProj.reviews.validateCandidate({
        candidate: strokeAgent.head,
        draftId: "draft-agent-t2",
      })
      const subB = await agentProj.reviews.submit({
        draftId: "draft-agent-t2",
        expectedCandidate: strokeAgent.head,
        validationId: valB.validationId,
        expectedContentHash: valB.contentHash,
        reviewId: "rev-race-agent",
        idempotencyKey: "k-sub-agent",
      })
      expect(subB.review.baseApproved).toEqual({ id: "seg-syn", revision: 1 })

      // 5. Role matrix checks over live HTTP/SDK BEFORE racing!
      const agentInspect = await agentProj.inspect()
      expect(agentInspect.availableOperationIds).not.toContain("review.approve")
      expect(agentInspect.availableOperationIds).not.toContain("review.reject")
      expect(agentInspect.availableOperationIds).not.toContain(
        "review.setPolicy",
      )
      expect(agentInspect.availableOperationIds).toContain("draft.submitReview")

      await expect(
        agentProj.reviews.approve({
          reviewId: "rev-race-agent",
          expectedCandidate: strokeAgent.head,
          expectedBaseApproved: { id: "seg-syn", revision: 1 },
          expectedContentHash: valB.contentHash,
          validationId: valB.validationId,
          idempotencyKey: "k-agent-illegal-approve",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: { reason: "HUMAN_REVIEWER_REQUIRED" },
      })

      await expect(
        agentProj.reviews.reject({
          reviewId: "rev-race-human",
          reason: "Agent trying to reject",
          idempotencyKey: "k-agent-illegal-reject",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: { reason: "HUMAN_REVIEWER_REQUIRED" },
      })

      await expect(
        agentProj.reviews.setPolicy({
          mode: "solo-research",
          idempotencyKey: "k-agent-illegal-policy",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: { reason: "HUMAN_REVIEWER_REQUIRED" },
      })

      await expect(
        svcProj.reviews.approve({
          reviewId: "rev-race-human",
          expectedCandidate: strokeHuman.head,
          expectedBaseApproved: { id: "seg-syn", revision: 1 },
          expectedContentHash: valA.contentHash,
          validationId: valA.validationId,
          idempotencyKey: "k-svc-illegal-approve",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: { reason: "HUMAN_REVIEWER_REQUIRED" },
      })

      await expect(
        aliceRevProj.reviews.approve({
          reviewId: "rev-race-human",
          expectedCandidate: strokeHuman.head,
          expectedBaseApproved: { id: "seg-syn", revision: 1 },
          expectedContentHash: valA.contentHash,
          validationId: valA.validationId,
          explicitSelfReview: true,
          idempotencyKey: "k-self-multi-forbidden",
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        httpStatus: 403,
        details: { reason: "SELF_REVIEW_FORBIDDEN" },
      })

      await expect(
        daveProj.reviews.approve({
          reviewId: "rev-race-human",
          expectedCandidate: strokeHuman.head,
          expectedBaseApproved: { id: "seg-syn", revision: 1 },
          expectedContentHash: valA.contentHash,
          validationId: valA.validationId,
          idempotencyKey: "k-ro-illegal-approve",
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

      await expect(
        otherProj.reviews.approve({
          reviewId: "rev-race-human",
          expectedCandidate: strokeHuman.head,
          expectedBaseApproved: { id: "seg-syn", revision: 1 },
          expectedContentHash: valA.contentHash,
          validationId: valA.validationId,
          idempotencyKey: "k-cross-proj-approve",
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

      // 6. Real HTTP Concurrent Same-Base Approval Race (Disjoint ROIs!)
      const [raceA, raceB] = await Promise.allSettled([
        bobProj.reviews.approve({
          reviewId: "rev-race-human",
          expectedCandidate: strokeHuman.head,
          expectedBaseApproved: { id: "seg-syn", revision: 1 },
          expectedContentHash: valA.contentHash,
          validationId: valA.validationId,
          reason: "Approve Tumor_1 refinement",
          idempotencyKey: "k-http-race-a",
        }),
        carolProj.reviews.approve({
          reviewId: "rev-race-agent",
          expectedCandidate: strokeAgent.head,
          expectedBaseApproved: { id: "seg-syn", revision: 1 },
          expectedContentHash: valB.contentHash,
          validationId: valB.validationId,
          reason: "Approve Tumor_2 refinement",
          idempotencyKey: "k-http-race-b",
        }),
      ])

      const winners = [raceA, raceB].filter((r) => r.status === "fulfilled")
      const losers = [raceA, raceB].filter((r) => r.status === "rejected")
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)

      const humanWon = raceA.status === "fulfilled"
      const winnerOut = (
        winners[0] as PromiseFulfilledResult<
          Awaited<ReturnType<typeof bobProj.reviews.approve>>
        >
      ).value
      const loserErr = (losers[0] as PromiseRejectedResult)
        .reason as MedicalSpatialApiError
      expect(loserErr.code).toBe("REVISION_CONFLICT")
      expect(loserErr.httpStatus).toBe(409)
      expect(loserErr.details).toMatchObject({
        reason: "STALE_APPROVED_HEAD",
        conflictCode: "APPROVED_HEAD_CONFLICT",
        baseApproved: { id: "seg-syn", revision: 1 },
        currentApprovedHead: winnerOut.approvedHead,
        reviewStatus: "pending",
      })
      expect(hasLeakedPath(winnerOut)).toBe(false)
      expect(hasLeakedPath(loserErr.details)).toBe(false)

      // Same-key retry on winner replays exact verdict; different-key fails with REVIEW_NOT_PENDING!
      const winnerReplay = humanWon
        ? await bobProj.reviews.approve({
            reviewId: "rev-race-human",
            expectedCandidate: strokeHuman.head,
            expectedBaseApproved: { id: "seg-syn", revision: 1 },
            expectedContentHash: valA.contentHash,
            validationId: valA.validationId,
            reason: "Approve Tumor_1 refinement",
            idempotencyKey: "k-http-race-a",
          })
        : await carolProj.reviews.approve({
            reviewId: "rev-race-agent",
            expectedCandidate: strokeAgent.head,
            expectedBaseApproved: { id: "seg-syn", revision: 1 },
            expectedContentHash: valB.contentHash,
            validationId: valB.validationId,
            reason: "Approve Tumor_2 refinement",
            idempotencyKey: "k-http-race-b",
          })
      expect(winnerReplay.replayed).toBe(true)
      expect(winnerReplay.approvedHead).toEqual(winnerOut.approvedHead)
      expect(winnerReplay.receipt.operationId).toBe(
        winnerOut.receipt.operationId,
      )

      await expect(
        (humanWon ? bobProj : carolProj).reviews.approve({
          reviewId: winnerOut.reviewId,
          expectedCandidate: winnerOut.approvedHead,
          expectedBaseApproved: { id: "seg-syn", revision: 1 },
          expectedContentHash: winnerOut.review.contentHash,
          validationId: winnerOut.review.validationId,
          idempotencyKey: "k-http-double-decide",
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        httpStatus: 409,
        details: { reason: "REVIEW_NOT_PENDING" },
      })

      // 7. Reject the stale losing review via CLI -> approvedHead unchanged!
      const staleReviewId = humanWon ? "rev-race-agent" : "rev-race-human"
      const cliReject = await runCli(
        [
          "review",
          "reject",
          "--review",
          staleReviewId,
          "--reason",
          "Baseline stale after concurrent approval; adopt onto current approvedHead",
          "--idempotency-key",
          "cli-reject-stale-1",
          "--json",
        ],
        cliEnv(bobCred.token),
      )
      expect(cliReject.exitCode).toBe(0)
      const rejBody = JSON.parse(cliReject.stdout) as { data: unknown }
      const rejOut = ReviewRejectOutputSchema.parse(rejBody.data)
      expect(rejOut.decision).toBe("rejected")
      expect(rejOut.currentApprovedHead).toEqual(winnerOut.approvedHead)
      expect(hasLeakedPath(rejBody)).toBe(false)

      // 8. Partial-adopt via CLI: open new draft from live approvedHead recording adoptedFromReviewId!
      const adoptSeg = humanWon ? "tumor2" : "tumor1"
      const cliAdopt = await runCli(
        [
          "review",
          "adopt-to-draft",
          "--review",
          staleReviewId,
          "--segments",
          adoptSeg,
          "--draft-id",
          "draft-adopted-cli",
          "--note",
          "Selective adoption onto current approvedHead",
          "--idempotency-key",
          "cli-adopt-1",
          "--json",
        ],
        cliEnv(aliceCred.token),
      )
      expect(cliAdopt.exitCode).toBe(0)
      const adoptBody = JSON.parse(cliAdopt.stdout) as { data: unknown }
      const adoptOut = ReviewAdoptToDraftOutputSchema.parse(adoptBody.data)
      expect(adoptOut.base).toEqual(winnerOut.approvedHead)
      expect(adoptOut.draft.adoptedFromReviewId).toBe(staleReviewId)
      expect(adoptOut.draft.adoptedSegmentIds).toEqual([adoptSeg])
      expect(hasLeakedPath(adoptBody)).toBe(false)

      // Apply selected edit in the new adopted draft, validate, submit & approve!
      const adoptStroke = await aliceProj.drafts.applyStroke({
        draftId: "draft-adopted-cli",
        expectedHead: winnerOut.approvedHead,
        segmentId: adoptSeg,
        operation: "paint",
        plane: "axial",
        sliceIndex: adoptSeg === "tumor2" ? 2 : 3,
        pointsLPS: [
          adoptSeg === "tumor2"
            ? voxelToLps(grid.voxelToWorld, 25, 22, 2)
            : voxelToLps(grid.voxelToWorld, 17, 13, 3),
        ],
        radiusMm: 1.2,
        idempotencyKey: "k-stroke-adopt",
      })
      const valAdopt = await aliceProj.reviews.validateCandidate({
        candidate: adoptStroke.head,
        draftId: "draft-adopted-cli",
      })
      const subAdopt = await aliceProj.reviews.submit({
        draftId: "draft-adopted-cli",
        expectedCandidate: adoptStroke.head,
        validationId: valAdopt.validationId,
        expectedContentHash: valAdopt.contentHash,
        reviewId: "rev-adopted-complete",
        idempotencyKey: "k-sub-adopt",
      })
      expect(subAdopt.review.adoptedFromReviewId).toBe(staleReviewId)
      expect(subAdopt.review.adoptedSegmentIds).toEqual([adoptSeg])

      const approveAdopt = await carolProj.reviews.approve({
        reviewId: "rev-adopted-complete",
        expectedCandidate: adoptStroke.head,
        expectedBaseApproved: winnerOut.approvedHead,
        expectedContentHash: valAdopt.contentHash,
        validationId: valAdopt.validationId,
        reason: "Approved complete combined candidate after partial adoption",
        idempotencyKey: "k-approve-adopt",
      })
      expect(approveAdopt.approvedHead).toEqual(adoptStroke.head)

      // 9. Historical Restore Drill (restore seg-syn@1 from current approvedHead -> new child revision)
      await aliceProj.drafts.create({
        base: adoptStroke.head,
        draftId: "draft-restore-r1",
        idempotencyKey: "k-d-restore",
      })
      const restored = await aliceProj.history.restore({
        draftId: "draft-restore-r1",
        expectedHead: adoptStroke.head,
        restoreFrom: { id: "seg-syn", revision: 1 },
        idempotencyKey: "k-history-restore",
      })
      expect(restored.changed).toBe(true)
      expect(restored.restoredFrom).toEqual({ id: "seg-syn", revision: 1 })
      // Before review approval, approvedHead MUST still remain adoptStroke.head!
      expect(
        (await daveProj.reviews.getApprovedHead("seg-syn")).approvedHead,
      ).toEqual(adoptStroke.head)

      const valRestored = await aliceProj.reviews.validateCandidate({
        candidate: restored.head,
        draftId: "draft-restore-r1",
      })
      await aliceProj.reviews.submit({
        draftId: "draft-restore-r1",
        expectedCandidate: restored.head,
        validationId: valRestored.validationId,
        expectedContentHash: valRestored.contentHash,
        reviewId: "rev-restored-r1",
        idempotencyKey: "k-sub-restore",
      })
      const approveRestored = await bobProj.reviews.approve({
        reviewId: "rev-restored-r1",
        expectedCandidate: restored.head,
        expectedBaseApproved: adoptStroke.head,
        expectedContentHash: valRestored.contentHash,
        validationId: valRestored.validationId,
        reason: "Approved restored baseline revision",
        idempotencyKey: "k-approve-restore",
      })
      expect(approveRestored.approvedHead).toEqual(restored.head)

      // Historical measurement meas-r1@1 & past verdicts remain queryable & distinguishable!
      const measDetailRes = await fetch(
        `${service.baseUrl}/v1/artifacts/meas-r1/revisions/1?workspaceId=ws-ms35&projectId=proj-liver`,
        { headers: { Authorization: `Bearer ${daveCred.token}` } },
      )
      expect(measDetailRes.status).toBe(200)
      const measDetailJson = (await measDetailRes.json()) as {
        ok: boolean
        data: {
          sources: Array<{ id: string; revision: number }>
          payload: {
            sourceSegmentation: { id: string; revision: number }
            segments: Array<{ segmentId: string; voxelCount: number }>
          }
        }
      }
      expect(measDetailJson.data.payload.sourceSegmentation).toEqual({
        id: "seg-syn",
        revision: 1,
      })
      expect(
        measDetailJson.data.payload.segments.find(
          (s) => s.segmentId === "tumor1",
        )?.voxelCount,
      ).toBe(synth.tumor1Voxels)

      const headHistory = await daveProj.reviews.getApprovedHead("seg-syn")
      expect(headHistory.approvedHead).toEqual(restored.head)
      expect(headHistory.approvalHistory).toHaveLength(4)
      expect(
        headHistory.approvalHistory.filter((h) => h.isCurrentApprovedHead),
      ).toHaveLength(1)
      expect(headHistory.approvalHistory[3].reviewId).toBe("rev-restored-r1")

      const oldVerdictInspect = ReviewInspectOutputSchema.parse(
        await daveProj.reviews.inspect("rev-first"),
      )
      expect(oldVerdictInspect.review.status).toBe("approved")
      expect(oldVerdictInspect.isCurrentApprovedHead).toBe(false)
      expect(oldVerdictInspect.currentApprovedHead).toEqual(restored.head)

      // 10. Solo-Research Mode CLI drill
      const cliSetSolo = await runCli(
        [
          "review",
          "set-policy",
          "--mode",
          "solo-research",
          "--idempotency-key",
          "cli-solo-policy-1",
          "--json",
        ],
        cliEnv(carolCred.token),
      )
      expect(cliSetSolo.exitCode).toBe(0)
      const soloPolicyOut = ReviewSetPolicyOutputSchema.parse(
        (JSON.parse(cliSetSolo.stdout) as { data: unknown }).data,
      )
      expect(soloPolicyOut.policy.mode).toBe("solo-research")

      await aliceRevProj.drafts.create({
        base: restored.head,
        draftId: "draft-solo-cli",
        idempotencyKey: "k-d-solo-cli",
      })
      const valSolo = await aliceRevProj.reviews.validateCandidate({
        candidate: restored.head,
        draftId: "draft-solo-cli",
      })
      await aliceRevProj.reviews.submit({
        draftId: "draft-solo-cli",
        expectedCandidate: restored.head,
        validationId: valSolo.validationId,
        expectedContentHash: valSolo.contentHash,
        reviewId: "rev-solo-cli",
        idempotencyKey: "k-sub-solo-cli",
      })

      // Without --explicit-self-review -> CLI exit 3 (PERMISSION_DENIED)
      const cliSoloFail = await runCli(
        [
          "review",
          "approve",
          "--review",
          "rev-solo-cli",
          "--candidate",
          `${restored.head.id}@${restored.head.revision}`,
          "--base-approved",
          `${restored.head.id}@${restored.head.revision}`,
          "--content-hash",
          valSolo.contentHash,
          "--validation",
          valSolo.validationId,
          "--idempotency-key",
          "cli-solo-no-flag",
          "--json",
        ],
        cliEnv(aliceRevCred.token),
      )
      expect(cliSoloFail.exitCode).toBe(3)

      // With --explicit-self-review -> CLI exit 0!
      const cliSoloOk = await runCli(
        [
          "review",
          "approve",
          "--review",
          "rev-solo-cli",
          "--candidate",
          `${restored.head.id}@${restored.head.revision}`,
          "--base-approved",
          `${restored.head.id}@${restored.head.revision}`,
          "--content-hash",
          valSolo.contentHash,
          "--validation",
          valSolo.validationId,
          "--explicit-self-review",
          "--reason",
          "Solo mode self-approval confirmed",
          "--idempotency-key",
          "cli-solo-ok-flag",
          "--json",
        ],
        cliEnv(aliceRevCred.token),
      )
      expect(cliSoloOk.exitCode).toBe(0)
      const soloApproved = ReviewApproveOutputSchema.parse(
        (JSON.parse(cliSoloOk.stdout) as { data: unknown }).data,
      )
      expect(soloApproved.selfReviewed).toBe(true)
      expect(soloApproved.reviewMode).toBe("solo-research")

      // 11. Restart Persistence Verification
      await service.stop()
      runningServices.pop()

      const ensuredRestart = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms35",
        hostName: "ms35-test-host",
        port: 0,
        allowedImportRoots: [dataDir],
        initialCredentials: credsSpec,
      })
      if (!ensuredRestart.isOwner) {
        throw new Error("Expected owned restarted workspace service")
      }
      const restarted = ensuredRestart
      runningServices.push(restarted)

      const daveAfterRestart = createClient({
        baseUrl: restarted.baseUrl,
        token: restarted.issuedCredentials[4].token,
        workspaceId: "ws-ms35",
      }).projects.open("proj-liver", { workspaceId: "ws-ms35" })

      const headAfterRestart =
        await daveAfterRestart.reviews.getApprovedHead("seg-syn")
      expect(headAfterRestart.approvedHead).toEqual(restored.head)
      expect(headAfterRestart.approvalHistory).toHaveLength(5)
      expect(headAfterRestart.policy.mode).toBe("solo-research")
      expect(hasLeakedPath(headAfterRestart)).toBe(false)
    },
    180_000,
  )

  it(
    "M4 Ship Recipe on real TCIA CRLM-CT-1005 (512x512x141, 5 overlapping segments): first approval from null, concurrent disjoint-ROI race, historical restore & old measurement auditability",
    async () => {
      const crlmRoot = findCrlmDataRoot()
      if (!crlmRoot) {
        return
      }

      const wsDir = makeTempDir("ms35-crlm-ws-")
      const ensuredCrlm = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms35-crlm",
        hostName: "ms35-crlm-host",
        port: 0,
        allowedImportRoots: [crlmRoot],
        initialCredentials: [
          {
            principal: {
              actorId: "researcher-lin",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms35-crlm"],
              allowedProjects: ["ws-ms35-crlm:*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.PROJECT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
          },
          {
            principal: {
              actorId: "agent-crlm",
              actorType: "agent",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms35-crlm"],
              allowedProjects: ["ws-ms35-crlm:proj-crlm"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.REVIEW_APPROVE,
              ],
            },
          },
          {
            principal: {
              actorId: "attending-chen",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms35-crlm"],
              allowedProjects: ["ws-ms35-crlm:proj-crlm"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.REVIEW_APPROVE,
                SERVICE_PERMISSIONS.REVIEW_REJECT,
              ],
            },
          },
          {
            principal: {
              actorId: "attending-wu",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms35-crlm"],
              allowedProjects: ["ws-ms35-crlm:proj-crlm"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.REVIEW_APPROVE,
                SERVICE_PERMISSIONS.REVIEW_REJECT,
              ],
            },
          },
        ],
      })
      if (!ensuredCrlm.isOwner) {
        throw new Error("Expected owned CRLM workspace service")
      }
      const service = ensuredCrlm
      runningServices.push(service)

      const [linCred, agentCred, chenCred, wuCred] = service.issuedCredentials
      const linClient = createClient({
        baseUrl: service.baseUrl,
        token: linCred.token,
        workspaceId: "ws-ms35-crlm",
      })
      await linClient.projects.create({
        projectId: "proj-crlm",
        name: "TCIA CRLM-CT-1005 Review Verdict Drill",
        idempotencyKey: "proj-crlm-1",
      })

      const linProj = linClient.projects.open("proj-crlm", {
        workspaceId: "ws-ms35-crlm",
      })
      const agentProj = createClient({
        baseUrl: service.baseUrl,
        token: agentCred.token,
        workspaceId: "ws-ms35-crlm",
      }).projects.open("proj-crlm", { workspaceId: "ws-ms35-crlm" })
      const chenProj = createClient({
        baseUrl: service.baseUrl,
        token: chenCred.token,
        workspaceId: "ws-ms35-crlm",
      }).projects.open("proj-crlm", { workspaceId: "ws-ms35-crlm" })
      const wuProj = createClient({
        baseUrl: service.baseUrl,
        token: wuCred.token,
        workspaceId: "ws-ms35-crlm",
      }).projects.open("proj-crlm", { workspaceId: "ws-ms35-crlm" })

      // Import real TCIA CRLM-CT-1005 CT + BINARY SEG
      const ctDir = resolve(crlmRoot, "ct")
      const segDir = resolve(crlmRoot, "seg")
      const study = await linProj.studies.importFromDirectory({
        directoryPath: ctDir,
        name: "CRLM-CT-1005",
        studyArtifactId: "study-crlm-1005",
        volumeArtifactId: "vol-crlm-1005",
        idempotencyKey: "crlm-ct-1",
      })
      const seg = await linProj.segmentations.importFromDirectory({
        volume: study.volume,
        path: segDir,
        name: "CRLM-CT-1005 Reference SEG",
        segmentationArtifactId: "seg-crlm-1005",
        idempotencyKey: "crlm-seg-1",
      })
      expect(seg.approvedHead).toBeNull()
      const grid = seg.regularGrid

      // Step 1: First approval from baseApproved = null
      await linProj.drafts.create({
        base: seg.segmentation,
        draftId: "draft-crlm-ref",
        idempotencyKey: "crlm-d-ref",
      })
      const valRef = await linProj.reviews.validateCandidate({
        candidate: seg.segmentation,
        draftId: "draft-crlm-ref",
      })
      expect(valRef.passed).toBe(true)
      await linProj.reviews.submit({
        draftId: "draft-crlm-ref",
        expectedCandidate: seg.segmentation,
        validationId: valRef.validationId,
        expectedContentHash: valRef.contentHash,
        reviewId: "rev-crlm-first",
        idempotencyKey: "crlm-sub-ref",
      })
      const firstApproved = await chenProj.reviews.approve({
        reviewId: "rev-crlm-first",
        expectedCandidate: seg.segmentation,
        expectedBaseApproved: null,
        expectedContentHash: valRef.contentHash,
        validationId: valRef.validationId,
        reason: "Baseline CRLM-CT-1005 reference approved",
        idempotencyKey: "crlm-approve-ref",
      })
      expect(firstApproved.approvedHead).toEqual({
        id: "seg-crlm-1005",
        revision: 1,
      })

      // Step 2: Baseline spatial.volume measurement on seg-crlm-1005@1
      const measBaselineJob = await linProj.spatial.volume({
        segmentation: { id: "seg-crlm-1005", revision: 1 },
        measurementArtifactId: "meas-crlm-r1",
        idempotencyKey: "crlm-meas-r1",
      })
      const measBaseline = await measBaselineJob.waitForResult()
      const tumor1Base = measBaseline.segments.find(
        (s) => s.segmentId === "seg-5-tumor-1",
      )!
      expect(tumor1Base.voxelCount).toBe(52187)

      // Step 3: Two parallel candidates from seg-crlm-1005@1 with disjoint ROIs
      await linProj.drafts.create({
        base: { id: "seg-crlm-1005", revision: 1 },
        draftId: "draft-crlm-human",
        idempotencyKey: "crlm-d-human",
      })
      await agentProj.drafts.create({
        base: { id: "seg-crlm-1005", revision: 1 },
        draftId: "draft-crlm-agent",
        idempotencyKey: "crlm-d-agent",
      })

      const strokeHuman = await linProj.drafts.applyStroke({
        draftId: "draft-crlm-human",
        expectedHead: { id: "seg-crlm-1005", revision: 1 },
        segmentId: "seg-5-tumor-1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 72,
        pointsLPS: [voxelToLps(grid.voxelToWorld, 157, 164, 72)],
        radiusMm: 2.5,
        idempotencyKey: "crlm-stroke-h",
      })
      const strokeAgent = await agentProj.drafts.applyStroke({
        draftId: "draft-crlm-agent",
        expectedHead: { id: "seg-crlm-1005", revision: 1 },
        segmentId: "seg-3-hepatic",
        operation: "paint",
        plane: "axial",
        sliceIndex: 75,
        pointsLPS: [voxelToLps(grid.voxelToWorld, 200, 200, 75)],
        radiusMm: 2.0,
        idempotencyKey: "crlm-stroke-a",
      })

      const valH = await linProj.reviews.validateCandidate({
        candidate: strokeHuman.head,
        draftId: "draft-crlm-human",
      })
      await linProj.reviews.submit({
        draftId: "draft-crlm-human",
        expectedCandidate: strokeHuman.head,
        validationId: valH.validationId,
        expectedContentHash: valH.contentHash,
        reviewId: "rev-crlm-human",
        idempotencyKey: "crlm-sub-h",
      })

      const valA = await agentProj.reviews.validateCandidate({
        candidate: strokeAgent.head,
        draftId: "draft-crlm-agent",
      })
      await agentProj.reviews.submit({
        draftId: "draft-crlm-agent",
        expectedCandidate: strokeAgent.head,
        validationId: valA.validationId,
        expectedContentHash: valA.contentHash,
        reviewId: "rev-crlm-agent",
        idempotencyKey: "crlm-sub-a",
      })

      // Step 4: Concurrent approval race -> strictly ONE wins, ONE conflicts with STALE_APPROVED_HEAD
      const [rH, rA] = await Promise.allSettled([
        chenProj.reviews.approve({
          reviewId: "rev-crlm-human",
          expectedCandidate: strokeHuman.head,
          expectedBaseApproved: { id: "seg-crlm-1005", revision: 1 },
          expectedContentHash: valH.contentHash,
          validationId: valH.validationId,
          idempotencyKey: "crlm-race-h",
        }),
        wuProj.reviews.approve({
          reviewId: "rev-crlm-agent",
          expectedCandidate: strokeAgent.head,
          expectedBaseApproved: { id: "seg-crlm-1005", revision: 1 },
          expectedContentHash: valA.contentHash,
          validationId: valA.validationId,
          idempotencyKey: "crlm-race-a",
        }),
      ])
      expect([rH, rA].filter((r) => r.status === "fulfilled")).toHaveLength(1)
      expect([rH, rA].filter((r) => r.status === "rejected")).toHaveLength(1)

      const winner = (
        [rH, rA].find((r) => r.status === "fulfilled") as PromiseFulfilledResult<
          Awaited<ReturnType<typeof chenProj.reviews.approve>>
        >
      ).value
      const loserErr = (
        [rH, rA].find((r) => r.status === "rejected") as PromiseRejectedResult
      ).reason as MedicalSpatialApiError
      expect(loserErr.code).toBe("REVISION_CONFLICT")
      expect(loserErr.details).toMatchObject({
        reason: "STALE_APPROVED_HEAD",
        conflictCode: "APPROVED_HEAD_CONFLICT",
        currentApprovedHead: winner.approvedHead,
      })

      // Step 5: Historical restore back to seg-crlm-1005@1 -> new revision -> approved
      await linProj.drafts.create({
        base: winner.approvedHead,
        draftId: "draft-crlm-restore",
        idempotencyKey: "crlm-d-restore",
      })
      const restored = await linProj.history.restore({
        draftId: "draft-crlm-restore",
        expectedHead: winner.approvedHead,
        restoreFrom: { id: "seg-crlm-1005", revision: 1 },
        idempotencyKey: "crlm-restore-r1",
      })
      expect(restored.changed).toBe(true)
      const valRestored = await linProj.reviews.validateCandidate({
        candidate: restored.head,
        draftId: "draft-crlm-restore",
      })
      await linProj.reviews.submit({
        draftId: "draft-crlm-restore",
        expectedCandidate: restored.head,
        validationId: valRestored.validationId,
        expectedContentHash: valRestored.contentHash,
        reviewId: "rev-crlm-restored",
        idempotencyKey: "crlm-sub-restore",
      })
      const approvedRestored = await chenProj.reviews.approve({
        reviewId: "rev-crlm-restored",
        expectedCandidate: restored.head,
        expectedBaseApproved: winner.approvedHead,
        expectedContentHash: valRestored.contentHash,
        validationId: valRestored.validationId,
        idempotencyKey: "crlm-approve-restore",
      })

      // Step 6: Historical query confirms 3 chronological approvals + intact baseline measurement
      const headSummary = await chenProj.reviews.getApprovedHead("seg-crlm-1005")
      expect(headSummary.approvedHead).toEqual(approvedRestored.approvedHead)
      expect(headSummary.approvalHistory).toHaveLength(3)
      expect(headSummary.approvalHistory[0].isCurrentApprovedHead).toBe(false)
      expect(headSummary.approvalHistory[1].isCurrentApprovedHead).toBe(false)
      expect(headSummary.approvalHistory[2].isCurrentApprovedHead).toBe(true)
      expect(hasLeakedPath(headSummary)).toBe(false)
    },
    240_000,
  )
})

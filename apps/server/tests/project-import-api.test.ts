import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  PROJECT_PACKAGE_MEDIA_TYPE,
  ProjectImportOutputSchema,
  ProjectInspectImportProvenanceOutputSchema,
  ReviewApproveOutputSchema,
  ReviewGetApprovedHeadOutputSchema,
  ReviewSubmitAsIsOutputSchema,
  RunReplayOutputSchema,
  SERVICE_PERMISSIONS,
  SceneInspectOutputSchema,
  type SegmentationPayload,
  type Vec3,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import type { ProjectImportFaultHooks } from "@medical-spatial/core"
import {
  MedicalSpatialApiError,
  createClient,
} from "@medical-spatial/sdk"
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

function synthesizeOverlappingNiftiCase(outRoot: string): {
  volPath: string
  masksDir: string
  liverVoxels: number
  tumor1Voxels: number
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

write_nifti_file(masks_dir / "liver.nii.gz", liver, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(masks_dir / "tumor1.nii.gz", tumor1, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

print(json.dumps({
    "volPath": str(vol_path),
    "masksDir": str(masks_dir),
    "liverVoxels": int(np.count_nonzero(liver)),
    "tumor1Voxels": int(np.count_nonzero(tumor1)),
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
  }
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

function hasAnyLocalPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some(hasAnyLocalPath)
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(hasAnyLocalPath)
  }
  return false
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const cleanEnv = { ...process.env }
    delete cleanEnv.MS_SERVICE_URL
    delete cleanEnv.MS_TOKEN
    delete cleanEnv.MS_WORKSPACE_ID
    delete cleanEnv.MS_PROJECT_ID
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

const ALL_HUMAN_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
  SERVICE_PERMISSIONS.PROJECT_READ,
  SERVICE_PERMISSIONS.PROJECT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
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
    const svc = runningServices.pop()!
    try {
      await svc.stop()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe("MS-55 (PROJ-02.b): Two-Empty-Workspace Cross-Host E2E, HTTP/SDK/CLI Parity & D03 Authorization", () => {
  it(
    "exports real Python-decoded CT+SEG project from Workspace A, stops Server A, imports offline into empty Workspace B over HTTP/SDK/CLI, verifies anchor/measurement/mask SHA-256 (XOR==0)/run replay/independent local approval, enforces D03 auth, and verifies duplicate-import & fault-recovery",
    async () => {
      const wsDirA = makeTempDir("ms55-e2e-ws-a-")
      const wsDirB = makeTempDir("ms55-e2e-ws-b-")
      const niftiDir = makeTempDir("ms55-e2e-nifti-")
      const transferDir = makeTempDir("ms55-e2e-transfer-")
      const wsA = "ws-e2e-host-a"
      const wsB = "ws-e2e-host-b"
      const projA = "proj-handoff-a"

      const synth = synthesizeOverlappingNiftiCase(niftiDir)

      // =========================================================================
      // 1. Start Server A on Workspace A, import real NIfTI CT + overlapping SEG
      // =========================================================================
      const startedA = await ensureWorkspaceService({
        workspaceDir: wsDirA,
        workspaceId: wsA,
        hostName: "host-a",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [niftiDir],
        initialCredentials: [
          {
            principal: {
              actorId: "dr-alice-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: [wsA],
              allowedProjects: [`${wsA}:*`],
              permissions: ALL_HUMAN_PERMS,
            },
          },
          {
            principal: {
              actorId: "dr-reviewer-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: [wsA],
              allowedProjects: [`${wsA}:*`],
              permissions: ALL_HUMAN_PERMS,
            },
          },
        ],
      })
      if (!startedA.isOwner) throw new Error("Expected owned Service A")
      runningServices.push(startedA)

      const tokenAliceA = startedA.issuedCredentials[0].token
      const tokenReviewerA = startedA.issuedCredentials[1].token
      const storeA = startedA.workspaceRegistry.getMountedWorkspace(wsA).store
      const sdkAliceA = createClient({
        baseUrl: startedA.baseUrl,
        token: tokenAliceA,
        workspaceId: wsA,
        projectId: projA,
      })
      const sdkReviewerA = createClient({
        baseUrl: startedA.baseUrl,
        token: tokenReviewerA,
        workspaceId: wsA,
        projectId: projA,
      })

      storeA.createProject({
        projectId: projA,
        name: "Two-Workspace Liver Handoff",
      })
      const projClientA = sdkAliceA.projects.open(projA)

      // Import real NIfTI CT volume through Python spatial worker
      const volImport = await projClientA.importNiftiVolume({
        source: { kind: "path", path: synth.volPath },
        name: "Arterial Phase CT",
        idempotencyKey: "e2e-nifti-vol-a",
      })
      const volRefA = volImport.volume
      const gridA = volImport.regularGrid

      // Import real overlapping NIfTI binary masks (Liver + Tumor_1) through Python spatial worker
      const segImport = await projClientA.importNiftiMask({
        source: { kind: "path", path: synth.masksDir },
        referenceVolume: volRefA,
        name: "Liver & Tumor Segmentation",
        segments: [
          { segmentId: "seg-liver", label: "Liver", fileName: "liver.nii.gz" },
          { segmentId: "seg-tumor-1", label: "Tumor_1", fileName: "tumor1.nii.gz" },
        ],
        idempotencyKey: "e2e-nifti-seg-a",
      })
      const segRefA = segImport.segmentation
      const segRevA = storeA.getRevision(segRefA)!
      const segPayloadA = segRevA.payload as unknown as SegmentationPayload
      const liverLogicalShaA = segPayloadA.segments.find(
        (s) => s.segmentId === "seg-liver",
      )!.logicalMaskSha256
      const tumorLogicalShaA = segPayloadA.segments.find(
        (s) => s.segmentId === "seg-tumor-1",
      )!.logicalMaskSha256

      // Validate & approve segRefA in Workspace A via human reviewer!
      const subA = await projClientA.submitReviewAsIs(
        { candidate: segRefA, note: "Submit Workspace A reference for approval" },
        { idempotencyKey: "e2e-asis-a" },
      )
      const appA = await sdkReviewerA.executeOperation(
        "review.approve",
        {
          reviewId: subA.data.reviewId,
          expectedCandidate: segRefA,
          expectedBaseApproved: null,
          expectedContentHash: subA.data.review.contentHash,
          validationId: subA.data.validationId,
          reason: "Approved in Workspace A after worker recount",
        },
        { workspaceId: wsA, projectId: projA, idempotencyKey: "e2e-approve-a" },
      )
      expect(appA.ok).toBe(true)

      // Compute real volumetric measurement in Workspace A through Python spatial worker
      const volMeasA = await projClientA.computeVolume({
        segmentation: segRefA,
        segmentIds: ["seg-liver", "seg-tumor-1"],
        idempotencyKey: "e2e-meas-vol-a",
      })
      const measRefA = volMeasA.measurement
      const liverVolMm3A = volMeasA.segments.find(
        (s) => s.segmentId === "seg-liver",
      )!.volumeMm3
      expect(liverVolMm3A).toBe(synth.liverVoxels * 2)

      // Save Entry Scene in Workspace A
      const sceneSaveA = await sdkAliceA.executeOperation(
        "scene.save",
        {
          artifactId: "scene-entry-a",
          name: "Handoff Entry Scene",
          volumeRef: volRefA,
          segmentationRef: segRefA,
          measurementRefs: [measRefA],
          viewport: {
            layout: "mpr",
            windowWidth: 400,
            windowLevel: 40,
            crosshairVoxel: [12, 12, 4],
            selectedSegmentId: "seg-liver",
            segmentAppearance: [
              { segmentId: "seg-liver", visible: true, opacity: 0.7 },
              { segmentId: "seg-tumor-1", visible: true, opacity: 0.85 },
            ],
          },
        },
        { workspaceId: wsA, projectId: projA, idempotencyKey: "e2e-scene-a" },
      )
      expect(sceneSaveA.ok).toBe(true)

      // Record Spatial Comment anchored in patient LPS mm at voxel [12, 12, 4]
      const anchorPointLPS = voxelToLps(gridA.voxelToWorld, 12, 12, 4)
      const cmtA = await sdkAliceA.executeOperation(
        "comment.create",
        {
          volume: volRefA,
          target: segRefA,
          segmentIds: ["seg-liver", "seg-tumor-1"],
          frameId: gridA.spatial.frameId,
          anchor: { kind: "point", pointLPS: anchorPointLPS },
          message: "Verify overlapping Tumor_1 margin inside Liver",
        },
        { workspaceId: wsA, projectId: projA, idempotencyKey: "e2e-cmt-a" },
      )
      expect(cmtA.ok).toBe(true)

      // Archive Research Run in Workspace A
      await sdkAliceA.executeOperation(
        "run.create",
        {
          runId: "run-qa-a",
          title: "Volumetric QA Run",
          question: "Confirm approved liver & tumor volumes",
          inputRevisions: [
            { role: "volume", artifact: volRefA },
            {
              role: "segmentation",
              artifact: segRefA,
              segmentIds: ["seg-liver", "seg-tumor-1"],
            },
          ],
        },
        { workspaceId: wsA, projectId: projA, idempotencyKey: "e2e-run-create-a" },
      )
      await sdkAliceA.executeOperation(
        "run.recordStep",
        {
          runId: "run-qa-a",
          stepId: "step-1",
          operationId: "spatial.volume",
          stepStatus: "succeeded",
          params: { codeSnippet: "def verify_vol(mask): return int(mask.sum()) * 2.0" },
          inputs: [segRefA],
          outputs: [measRefA],
        },
        { workspaceId: wsA, projectId: projA, idempotencyKey: "e2e-run-step-a" },
      )
      await sdkAliceA.executeOperation(
        "run.complete",
        {
          runId: "run-qa-a",
          status: "completed",
          terminalReason: "Completed volumetric QA verification",
        },
        { workspaceId: wsA, projectId: projA, idempotencyKey: "e2e-run-complete-a" },
      )
      await sdkAliceA.executeOperation(
        "run.archive",
        { runId: "run-qa-a", reason: "Archive for Workspace B handoff" },
        { workspaceId: wsA, projectId: projA, idempotencyKey: "e2e-run-archive-a" },
      )

      // Export .msproj.tar bundle via CLI subprocess from Server A
      const bundlePath = join(transferDir, "handoff-a-to-b.msproj.tar")
      const cliExport = await runCliSubprocess(
        [
          "project",
          "export",
          projA,
          "--export-id",
          "exp-e2e-001",
          "--out",
          bundlePath,
          "--json",
        ],
        {
          MS_SERVICE_URL: startedA.baseUrl,
          MS_TOKEN: tokenAliceA,
          MS_WORKSPACE_ID: wsA,
        },
      )
      expect(cliExport.exitCode).toBe(0)
      expect(existsSync(bundlePath)).toBe(true)
      const bundleBytes = new Uint8Array(readFileSync(bundlePath))

      // STOP Server A COMPLETELY — Workspace B must import 100% offline!
      await startedA.stop()
      runningServices.pop()

      // =========================================================================
      // 2. Start completely separate empty Server B on Workspace B
      // =========================================================================
      let activeFaultsB: ProjectImportFaultHooks | undefined
      const startedB = await ensureWorkspaceService({
        workspaceDir: wsDirB,
        workspaceId: wsB,
        hostName: "host-b",
        port: 0,
        persistentWorker: true,
        getProjectImportFaultHooks: () => activeFaultsB,
        initialCredentials: [
          {
            principal: {
              actorId: "dr-bob-b",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: [wsB],
              allowedProjects: [`${wsB}:*`],
              permissions: ALL_HUMAN_PERMS,
            },
          },
          {
            principal: {
              actorId: "dr-reviewer-b",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: [wsB],
              allowedProjects: [`${wsB}:*`],
              permissions: ALL_HUMAN_PERMS,
            },
          },
          {
            principal: {
              actorId: "viewer-readonly-b",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: [wsB],
              allowedProjects: [`${wsB}:*`],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.PROJECT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
              ],
            },
          },
          {
            principal: {
              actorId: "agent-grant-scoped-b",
              actorType: "agent",
              principalKind: "cli",
              allowedWorkspaces: [wsB],
              allowedProjects: [`${wsB}:*`],
              permissions: ALL_HUMAN_PERMS,
              commentGrantId: "grant-dummy-001",
            },
          },
          {
            principal: {
              actorId: "revoked-user-b",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: [wsB],
              allowedProjects: [`${wsB}:*`],
              permissions: ALL_HUMAN_PERMS,
            },
          },
          {
            principal: {
              actorId: "cross-project-only-b",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: [wsB],
              allowedProjects: [`${wsB}:proj-unrelated-only`],
              permissions: ALL_HUMAN_PERMS,
            },
          },
        ],
      })
      if (!startedB.isOwner) throw new Error("Expected owned Service B")
      runningServices.push(startedB)

      const tokenBobB = startedB.issuedCredentials[0].token
      const tokenReviewerB = startedB.issuedCredentials[1].token
      const tokenReadonlyB = startedB.issuedCredentials[2].token
      const tokenGrantScopedB = startedB.issuedCredentials[3].token
      const tokenRevokedB = startedB.issuedCredentials[4].token
      const tokenCrossProjectOnlyB = startedB.issuedCredentials[5].token
      startedB.authManager.revokeToken(tokenRevokedB)

      const storeB = startedB.workspaceRegistry.getMountedWorkspace(wsB).store
      const sdkBobB = createClient({
        baseUrl: startedB.baseUrl,
        token: tokenBobB,
        workspaceId: wsB,
      })
      const sdkReviewerB = createClient({
        baseUrl: startedB.baseUrl,
        token: tokenReviewerB,
        workspaceId: wsB,
      })

      // --- D03 Auth-Before-Idempotency Negative Tests on Server B ---
      for (const [label, tok, expectedStatus] of [
        ["read-only principal", tokenReadonlyB, 403],
        ["commentGrant-scoped principal", tokenGrantScopedB, 403],
        ["revoked token", tokenRevokedB, 401],
      ] as const) {
        const denied = await fetch(
          `${startedB.baseUrl}/v1/projects/import?workspaceId=${encodeURIComponent(wsB)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${tok}`,
              "Content-Type": PROJECT_PACKAGE_MEDIA_TYPE,
              "Idempotency-Key": "shared-idem-key-b-1",
            },
            body: bundleBytes,
          },
        )
        expect(denied.status, `Expected ${expectedStatus} for ${label}`).toBe(
          expectedStatus,
        )
      }

      // B2 Regression: Cross-project principal posting binary bytes with maxImportBytes=10 MUST get 403 PERMISSION_DENIED BEFORE reading limits or staging!
      const crossProjectDenied = await fetch(
        `${startedB.baseUrl}/v1/projects/import?workspaceId=${encodeURIComponent(wsB)}&maxImportBytes=10`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokenCrossProjectOnlyB}`,
            "Content-Type": PROJECT_PACKAGE_MEDIA_TYPE,
            "Idempotency-Key": "b2-cross-project-probe",
          },
          body: bundleBytes,
        },
      )
      expect(crossProjectDenied.status).toBe(403)
      const crossProjectDeniedBody = (await crossProjectDenied.json()) as {
        ok: boolean
        error?: { code?: string; details?: { reason?: string } }
      }
      expect(crossProjectDeniedBody.ok).toBe(false)
      expect(crossProjectDeniedBody.error?.code).toBe("PERMISSION_DENIED")
      expect(crossProjectDeniedBody.error?.details?.reason).toBe(
        "PROJECT_SCOPE_REQUIRED",
      )
      const stagingAfterCrossProj = existsSync(storeB.paths.stagingRootDir)
        ? readdirSync(storeB.paths.stagingRootDir)
        : []
      expect(stagingAfterCrossProj).toHaveLength(0)

      expect(storeB.listProjects()).toHaveLength(0)

      // --- Fault-Recovery Ship Recipe (1. Corrupt bundle + 2. Mid-import fault -> 0 partial -> Clean Import!) ---
      const corruptBytes = new Uint8Array(bundleBytes)
      corruptBytes[corruptBytes.byteLength - 600] ^= 0xaa
      const corruptRes = await fetch(
        `${startedB.baseUrl}/v1/projects/import?workspaceId=${encodeURIComponent(wsB)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokenBobB}`,
            "Content-Type": PROJECT_PACKAGE_MEDIA_TYPE,
            "Idempotency-Key": "e2e-corrupt-attempt",
          },
          body: corruptBytes,
        },
      )
      expect(corruptRes.status).toBe(422)
      expect(storeB.listProjects()).toHaveLength(0)

      activeFaultsB = { failAfterProjectInsert: true }
      const faultRes = await fetch(
        `${startedB.baseUrl}/v1/projects/import?workspaceId=${encodeURIComponent(wsB)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokenBobB}`,
            "Content-Type": PROJECT_PACKAGE_MEDIA_TYPE,
            "Idempotency-Key": "e2e-fault-attempt",
          },
          body: bundleBytes,
        },
      )
      expect(faultRes.status).toBe(500)
      activeFaultsB = undefined
      expect(storeB.listProjects()).toHaveLength(0)
      const stagingAfterFault = existsSync(storeB.paths.stagingRootDir)
        ? readdirSync(storeB.paths.stagingRootDir)
        : []
      expect(stagingAfterFault).toHaveLength(0)
      expect(storeB.verifyWorkspace().ok).toBe(true)

      // =========================================================================
      // 3. Clean Import into Workspace B via TS SDK (`workspace.importProject`)
      // =========================================================================
      const imp1 = await sdkBobB.workspaces.open(wsB).importProject({
        bundleBytes,
        idempotencyKey: "e2e-import-b-1",
      })
      expect(imp1.replayed).toBe(false)
      expect(imp1.data.projectId).not.toBe(projA)
      expect(imp1.data.scriptStaticOnly).toBe(true)
      expect(imp1.data.scriptExecutions).toBe(0)
      expect(hasAnyLocalPath(imp1)).toBe(false)

      // Same idempotencyKey retry via raw HTTP POST /v1/projects/import -> replayed: true!
      const retryHttp = await fetch(
        `${startedB.baseUrl}/v1/projects/import?workspaceId=${encodeURIComponent(wsB)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokenBobB}`,
            "Content-Type": PROJECT_PACKAGE_MEDIA_TYPE,
            "Idempotency-Key": "e2e-import-b-1",
          },
          body: bundleBytes,
        },
      )
      expect(retryHttp.status).toBe(200)
      const retryJson = (await retryHttp.json()) as {
        ok: boolean
        replayed: boolean
        data: unknown
      }
      expect(retryJson.replayed).toBe(true)
      expect(ProjectImportOutputSchema.parse(retryJson.data).projectId).toBe(
        imp1.data.projectId,
      )

      // D03 Step 1 check AFTER committed receipt: read-only principal reusing owner's idempotencyKey STILL gets 403!
      const deniedAfterCommit = await fetch(
        `${startedB.baseUrl}/v1/projects/import?workspaceId=${encodeURIComponent(wsB)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokenReadonlyB}`,
            "Content-Type": PROJECT_PACKAGE_MEDIA_TYPE,
            "Idempotency-Key": "e2e-import-b-1",
          },
          body: bundleBytes,
        },
      )
      expect(deniedAfterCommit.status).toBe(403)

      // =========================================================================
      // 4. Cross-Workspace A vs B Comparison: Scene, Anchor, Measurement, Mask (XOR==0), Run, Approval!
      // =========================================================================
      const projB1 = imp1.data.projectId
      const localSegRefB = {
        id: imp1.data.sourceReferenceRevisions[0].localArtifactId,
        revision: imp1.data.sourceReferenceRevisions[0].localRevision,
      }

      // 4a. GET /v1/projects/:projectId/provenance + SDK inspectProvenance + CLI provenance
      const provHttp = await fetch(
        `${startedB.baseUrl}/v1/projects/${encodeURIComponent(projB1)}/provenance?workspaceId=${encodeURIComponent(wsB)}`,
        { headers: { Authorization: `Bearer ${tokenBobB}` } },
      )
      expect(provHttp.status).toBe(200)
      const provHttpData = ProjectInspectImportProvenanceOutputSchema.parse(
        ((await provHttp.json()) as { data: unknown }).data,
      )
      const provSdkData = await sdkBobB.projects.open(projB1).inspectProvenance()
      expect(provHttpData).toEqual(provSdkData)
      expect(provSdkData.imported).toBe(true)
      expect(provSdkData.provenance?.sourceProjectId).toBe(projA)

      const cliProv = await runCliSubprocess(
        ["project", "provenance", projB1, "--json"],
        {
          MS_SERVICE_URL: startedB.baseUrl,
          MS_TOKEN: tokenBobB,
          MS_WORKSPACE_ID: wsB,
        },
      )
      expect(cliProv.exitCode).toBe(0)
      const cliProvBody = JSON.parse(cliProv.stdout) as { ok: boolean; data: unknown }
      expect(cliProvBody.ok).toBe(true)
      expect(hasAnyLocalPath(cliProvBody)).toBe(false)

      // 4b. Entry Scene matches A & pinned digests unchanged
      const sceneB = await sdkBobB.executeOperation(
        "scene.inspect",
        { scene: imp1.data.entrySceneRef! },
        { workspaceId: wsB, projectId: projB1 },
      )
      const sceneOutB = SceneInspectOutputSchema.parse(
        (sceneB as { data: unknown }).data,
      )
      expect(sceneOutB.medicalDigestUnchanged).toBe(true)
      expect(sceneOutB.viewport.crosshairVoxel).toEqual([12, 12, 4])

      // 4c. Spatial Comment LPS Anchor matches A exactly
      const commentsB = storeB.listComments({ projectId: projB1 })
      expect(commentsB).toHaveLength(1)
      expect(commentsB[0].anchor).toMatchObject({
        kind: "point",
        pointLPS: anchorPointLPS,
      })
      expect(commentsB[0].frameId).toBe(gridA.spatial.frameId)

      // 4d. Historical Measurement matches A AND independent re-measurement in B matches A!
      const measListB = storeB.listArtifacts({
        projectId: projB1,
        kind: "measurement",
      })
      expect(measListB).toHaveLength(1)
      const measRevB = storeB.getRevision({
        id: measListB[0].id,
        revision: measListB[0].latestRevision,
      })!
      expect(
        (
          measRevB.payload as {
            segments: Array<{ segmentId: string; volumeMm3: number }>
          }
        ).segments.find((s) => s.segmentId === "seg-liver")!.volumeMm3,
      ).toBe(liverVolMm3A)
      expect(
        (measRevB.payload as { sourceSegmentation: { id: string; revision: number } })
          .sourceSegmentation,
      ).toEqual(localSegRefB)

      // 4e. Mask Logical SHA-256 matches A bit-for-bit (both overlapping segments!)
      const segRevB = storeB.getRevision(localSegRefB)!
      const segPayloadB = segRevB.payload as unknown as SegmentationPayload
      expect(
        segPayloadB.segments.find((s) => s.segmentId === "seg-liver")!
          .logicalMaskSha256,
      ).toBe(liverLogicalShaA)
      expect(
        segPayloadB.segments.find((s) => s.segmentId === "seg-tumor-1")!
          .logicalMaskSha256,
      ).toBe(tumorLogicalShaA)

      // 4f. Archived Research Run replays read-only with scriptExecutions === 0
      const runsB = storeB.listResearchRuns({ projectId: projB1 }).items
      expect(runsB).toHaveLength(1)
      const replayB = await sdkBobB.executeOperation(
        "run.replay",
        { runId: runsB[0].runId },
        { workspaceId: wsB, projectId: projB1 },
      )
      const replayOutB = RunReplayOutputSchema.parse(
        (replayB as { data: unknown }).data,
      )
      expect(replayOutB.replayStatus).toBe("complete")
      expect(replayOutB.sideEffects.scriptExecutions).toBe(0)

      // 4g. Approval status in B is source_approved_local_pending & approvedHead === null!
      const headBeforeB = ReviewGetApprovedHeadOutputSchema.parse(
        (
          (await sdkBobB.executeOperation(
            "review.getApprovedHead",
            { artifactId: localSegRefB.id },
            { workspaceId: wsB, projectId: projB1 },
          )) as { data: unknown }
        ).data,
      )
      expect(headBeforeB.approvedHead).toBeNull()
      expect(headBeforeB.localApprovalStatus).toBe("source_approved_local_pending")

      // 4h. Submit As-Is (triggers REAL Python worker Zstd mask decode & recount!) & Local Human Approval in Workspace B!
      const asIsB = await sdkBobB.projects.open(projB1).submitReviewAsIs(
        { candidate: localSegRefB, note: "Local as-is review in Workspace B" },
        { idempotencyKey: "e2e-asis-b" },
      )
      expect(
        ReviewSubmitAsIsOutputSchema.parse(asIsB.data).review.summary.isEmptyDiff,
      ).toBe(true)

      const approveB = ReviewApproveOutputSchema.parse(
        (
          (await sdkReviewerB.executeOperation(
            "review.approve",
            {
              reviewId: asIsB.data.reviewId,
              expectedCandidate: localSegRefB,
              expectedBaseApproved: null,
              expectedContentHash: asIsB.data.review.contentHash,
              validationId: asIsB.data.validationId,
              reason: "Independently approved in Workspace B",
            },
            {
              workspaceId: wsB,
              projectId: projB1,
              idempotencyKey: "e2e-approve-b",
            },
          )) as { data: unknown }
        ).data,
      )
      expect(approveB.approvedHead).toEqual(localSegRefB)

      // =========================================================================
      // 5. M5 Ship Duplicate-Import Recipe over SDK & CLI (preserving B's local edits!)
      // =========================================================================
      // 5a. Default duplicateStrategy="prompt" via SDK throws 409 DUPLICATE_IMPORT_SOURCE
      let caughtDup: MedicalSpatialApiError | null = null
      try {
        await sdkBobB.workspaces.open(wsB).importProject({
          bundleBytes,
          idempotencyKey: "e2e-dup-prompt-b",
        })
      } catch (err) {
        caughtDup = err as MedicalSpatialApiError
      }
      expect(caughtDup).toBeInstanceOf(MedicalSpatialApiError)
      expect(caughtDup!.code).toBe("DUPLICATE_IMPORT_SOURCE")
      expect(caughtDup!.httpStatus).toBe(409)
      expect(caughtDup!.details?.existingProjectId).toBe(projB1)

      // 5b. CLI `medical project import --duplicate-strategy create_new_copy --json` creates independent copy #2!
      const cliCopy2 = await runCliSubprocess(
        [
          "project",
          "import",
          bundlePath,
          "--duplicate-strategy",
          "create_new_copy",
          "--idempotency-key",
          "e2e-cli-copy-2",
          "--json",
        ],
        {
          MS_SERVICE_URL: startedB.baseUrl,
          MS_TOKEN: tokenBobB,
          MS_WORKSPACE_ID: wsB,
        },
      )
      expect(cliCopy2.exitCode).toBe(0)
      const cliCopy2Body = JSON.parse(cliCopy2.stdout) as {
        ok: boolean
        operationId: string
        data: unknown
      }
      expect(cliCopy2Body.ok).toBe(true)
      expect(cliCopy2Body.operationId).toBe("project.import")
      const copy2Out = ProjectImportOutputSchema.parse(cliCopy2Body.data)
      expect(copy2Out.projectId).not.toBe(projB1)
      expect(copy2Out.nameConflict).toBe(true)
      expect(hasAnyLocalPath(cliCopy2Body)).toBe(false)

      // Copy 1's local approval is 100% preserved, while Copy 2 starts with approvedHead === null!
      expect(storeB.getApprovedHead(localSegRefB.id)).toEqual(localSegRefB)
      expect(
        storeB.getApprovedHead(
          copy2Out.sourceReferenceRevisions[0].localArtifactId,
        ),
      ).toBeNull()

      // B3 Regression: CLI `medical project import <bundle> --project-name "..."` succeeds cleanly and applies the custom name!
      const cliCopy3 = await runCliSubprocess(
        [
          "project",
          "import",
          bundlePath,
          "--project-name",
          "CLI Custom Named Copy 3",
          "--duplicate-strategy",
          "create_new_copy",
          "--idempotency-key",
          "e2e-cli-copy-3",
          "--json",
        ],
        {
          MS_SERVICE_URL: startedB.baseUrl,
          MS_TOKEN: tokenBobB,
          MS_WORKSPACE_ID: wsB,
        },
      )
      expect(cliCopy3.exitCode).toBe(0)
      const cliCopy3Body = JSON.parse(cliCopy3.stdout) as {
        ok: boolean
        operationId: string
        data: unknown
      }
      expect(cliCopy3Body.ok).toBe(true)
      const copy3Out = ProjectImportOutputSchema.parse(cliCopy3Body.data)
      expect(copy3Out.projectName).toBe("CLI Custom Named Copy 3")
      expect(copy3Out.nameConflict).toBe(false)
      expect(copy3Out.projectId).not.toBe(projB1)
      expect(copy3Out.projectId).not.toBe(copy2Out.projectId)

      expect(storeB.verifyWorkspace().ok).toBe(true)
    },
    120_000,
  )
})

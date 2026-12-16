import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  ReviewGetApprovedHeadOutputSchema,
  SERVICE_PERMISSIONS,
  type SegmentationPayload,
  type Vec3,
  WORKSPACE_BACKUP_FORMAT_ID,
  WORKSPACE_BACKUP_MANIFEST_PATH,
  WORKSPACE_BACKUP_MEDIA_TYPE,
  WORKSPACE_BACKUP_SQLITE_PATH,
  WorkspaceBackupOutputSchema,
  WorkspaceBackupVerifyReportSchema,
  WorkspaceRestoreOutputSchema,
  computeManifestDigestSha256,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  type WorkspaceStore,
} from "@medical-spatial/core"
import { createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { ensureWorkspaceService } from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

const FULL_ADMIN_PERMISSIONS = [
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
  SERVICE_PERMISSIONS.HOSTS_MANAGE,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_DISPATCH,
  SERVICE_PERMISSIONS.REVIEW_APPROVE,
  SERVICE_PERMISSIONS.REVIEW_REJECT,
]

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

nx, ny, nz = 24, 24, 8
affine_ras = np.array([
    [-1.0, 0.0, 0.0, 30.0],
    [0.0, -1.0, 0.0, 24.0],
    [0.0, 0.0, 2.0, -8.0],
    [0.0, 0.0, 0.0, 1.0],
], dtype=np.float64)

vol = np.zeros((nz, ny, nx), dtype=np.int16)
vol[1:7, 4:20, 4:20] = 65
vol_path = out_root / "ref_ct.nii.gz"
write_nifti_file(vol_path, vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:6, 5:19, 5:19] = 1

tumor1 = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor1[3:5, 8:14, 8:14] = 1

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

interface CliRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<CliRunResult> {
  const mergedEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      k !== "HTTP_PROXY" &&
      k !== "HTTPS_PROXY" &&
      k !== "http_proxy" &&
      k !== "https_proxy" &&
      k !== "MS_SERVICE_URL" &&
      k !== "MS_TOKEN" &&
      k !== "MS_WORKSPACE_ID" &&
      k !== "MS_PROJECT_ID"
    ) {
      mergedEnv[k] = v
    }
  }
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v !== undefined) {
      mergedEnv[k] = v
    }
  }

  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST_PATH, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
        env: mergedEnv,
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

function hasAnyLocalPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some(hasAnyLocalPath)
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(hasAnyLocalPath)
  }
  return false
}

function buildRawUstarArchive(
  entries: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>,
): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0)
    header.write(entry.path, 0, Math.min(entry.path.length, 100), "utf8")
    header.write("0000644\0", 100, "ascii")
    header.write("0000000\0", 108, "ascii")
    header.write("0000000\0", 116, "ascii")
    header.write(`${entry.bytes.byteLength.toString(8).padStart(11, "0")}\0`, 124, "ascii")
    header.write("00000000000\0", 136, "ascii")
    header.fill(0x20, 148, 156)
    header[156] = 0x30
    header.write("ustar\0", 257, "ascii")
    header.write("00", 263, "ascii")
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii")
    chunks.push(header)
    if (entry.bytes.byteLength > 0) {
      chunks.push(Buffer.from(entry.bytes))
      const rem = entry.bytes.byteLength % 512
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0))
      }
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

async function seedRealApprovedSourceWorkspace(params: {
  readonly store: WorkspaceStore
  readonly baseUrl: string
  readonly ownerToken: string
  readonly reviewerToken: string
  readonly workspaceId: string
  readonly projectId: string
  readonly niftiCase: {
    readonly volPath: string
    readonly masksDir: string
    readonly liverVoxels: number
    readonly tumor1Voxels: number
  }
  readonly addInflightJob?: boolean
}) {
  const { store, workspaceId, projectId, niftiCase } = params
  const sdkOwner = createClient({
    baseUrl: params.baseUrl,
    token: params.ownerToken,
    workspaceId,
    projectId,
  })
  const sdkReviewer = createClient({
    baseUrl: params.baseUrl,
    token: params.reviewerToken,
    workspaceId,
    projectId,
  })

  store.createProject({
    projectId,
    name: "HCC Resection E2E Study",
  })

  const projClient = sdkOwner.projects.open(projectId)

  // Real Python-decoded NIfTI CT + overlapping binary masks (Liver + Tumor_1)
  const volImport = await projClient.importNiftiVolume({
    source: { kind: "path", path: niftiCase.volPath },
    name: "Arterial Phase CT",
    idempotencyKey: "e2e-nifti-vol-a",
  })
  const volRef = volImport.volume
  const grid = volImport.regularGrid

  const segImport = await projClient.importNiftiMask({
    source: { kind: "path", path: niftiCase.masksDir },
    referenceVolume: volRef,
    name: "Liver & Tumor Segmentation",
    segments: [
      { segmentId: "seg-liver", label: "Liver", fileName: "liver.nii.gz" },
      { segmentId: "seg-tumor-1", label: "Tumor_1", fileName: "tumor1.nii.gz" },
    ],
    idempotencyKey: "e2e-nifti-seg-a",
  })
  const segRef = segImport.segmentation
  const segRev = store.getRevision(segRef)!
  const segPayload = segRev.payload as unknown as SegmentationPayload
  const liverLogicalSha = segPayload.segments.find(
    (s) => s.segmentId === "seg-liver",
  )!.logicalMaskSha256
  const tumorLogicalSha = segPayload.segments.find(
    (s) => s.segmentId === "seg-tumor-1",
  )!.logicalMaskSha256

  // Submit & human-approve via real Python worker validation
  const sub = await projClient.submitReviewAsIs(
    { candidate: segRef, note: "Submit reference segmentation for approval" },
    { idempotencyKey: "e2e-asis-a" },
  )
  const app = await sdkReviewer.executeOperation(
    "review.approve",
    {
      reviewId: sub.data.reviewId,
      expectedCandidate: segRef,
      expectedBaseApproved: null,
      expectedContentHash: sub.data.review.contentHash,
      validationId: sub.data.validationId,
      reason: "Approved in Source Workspace A after Python recount",
    },
    { workspaceId, projectId, idempotencyKey: "e2e-approve-a" },
  )
  expect(app.ok).toBe(true)

  // Real volumetric measurement through Python spatial worker
  const volMeas = await projClient.computeVolume({
    segmentation: segRef,
    segmentIds: ["seg-liver", "seg-tumor-1"],
    idempotencyKey: "e2e-meas-vol-a",
  })
  const measRef = volMeas.measurement
  const liverVolMm3 = volMeas.segments.find(
    (s) => s.segmentId === "seg-liver",
  )!.volumeMm3
  expect(liverVolMm3).toBe(niftiCase.liverVoxels * 2)

  // Save entry scene
  const sceneInput = {
    artifactId: "scene-entry-a",
    name: "Liver Primary Scene",
    volumeRef: volRef,
    segmentationRef: segRef,
    measurementRefs: [measRef],
    viewport: {
      layout: "mpr",
      windowWidth: 400,
      windowLevel: 40,
      crosshairVoxel: [10, 10, 4],
      selectedSegmentId: "seg-liver",
      segmentAppearance: [
        { segmentId: "seg-liver", visible: true, opacity: 0.7 },
        { segmentId: "seg-tumor-1", visible: true, opacity: 0.85 },
      ],
    },
  }
  const sceneSave = await sdkOwner.executeOperation("scene.save", sceneInput, {
    idempotencyKey: "e2e-scene-save-1",
  })
  expect(sceneSave.ok).toBe(true)

  // Spatial comment anchored in patient LPS mm
  const anchorPointLPS = voxelToLps(grid.voxelToWorld, 10, 10, 4)
  const commentRes = await sdkOwner.executeOperation<{
    comment: { commentId: string }
  }>(
    "comment.create",
    {
      volume: volRef,
      target: segRef,
      segmentIds: ["seg-liver", "seg-tumor-1"],
      frameId: grid.spatial.frameId,
      anchor: { kind: "point", pointLPS: anchorPointLPS },
      message: "Verify overlapping Tumor_1 margin inside Liver",
    },
    { idempotencyKey: "e2e-comment-1" },
  )
  expect(commentRes.ok).toBe(true)
  const commentId = (commentRes as { data: { comment: { commentId: string } } })
    .data.comment.commentId

  // Archived research run
  const runCreate = await sdkOwner.executeOperation<{ run: { runId: string } }>(
    "run.create",
    {
      runId: "run-qa-a",
      title: "Liver Margin QA Run",
      question: "Confirm volume and boundary",
      inputRevisions: [
        { role: "volume", artifact: volRef },
        {
          role: "segmentation",
          artifact: segRef,
          segmentIds: ["seg-liver", "seg-tumor-1"],
        },
      ],
    },
    { idempotencyKey: "e2e-run-1" },
  )
  expect(runCreate.ok).toBe(true)
  await sdkOwner.executeOperation(
    "run.complete",
    { runId: "run-qa-a", status: "completed", terminalReason: "QA done" },
    { idempotencyKey: "e2e-run-complete-1" },
  )
  await sdkOwner.executeOperation(
    "run.archive",
    { runId: "run-qa-a", reason: "Archived for MS-55 vs MS-56 comparison" },
    { idempotencyKey: "e2e-run-archive-1" },
  )

  if (params.addInflightJob) {
    const enqueued = store.enqueueOperationJob({
      jobId: "job-inflight-e2e-1",
      projectId,
      actorId: "dr-owner-a",
      operationId: "probe.asyncCompute",
      operationVersion: "1.0.0",
      idempotencyKey: "e2e-inflight-job-key",
      inputHash: sha256Text("e2e-inflight-job-input"),
      stagingOpId: "stage-e2e-inflight-1",
      input: { seed: "e2e-inflight", byteCount: 32 },
      pinnedAssetIds: [segRev.assets[0].assetId],
    })
    store.transitionJobState(enqueued.job.jobId, ["queued"], "running", {
      progress: {
        percent: 50,
        phase: "running",
        message: "Active job at backup time",
        updatedAt: new Date().toISOString(),
      },
    })
  }

  return {
    volRef,
    segRef,
    measRef,
    liverVolMm3,
    liverLogicalSha,
    tumorLogicalSha,
    anchorPointLPS,
    sceneInput,
    commentId,
  }
}

describe("MS-56 Server/SDK/CLI Full Workspace Backup, Empty-Target Restore & MS-55 vs MS-56 Comparison", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it(
    "AC1 + D03: enforces admin-only backup & asset download auth across HTTP/SDK/CLI and verifies .msbackup.tar 100% offline via CLI",
    async () => {
      const wsDirA = mkdtempSync(join(tmpdir(), "ms56-api-auth-a-"))
      const niftiDir = mkdtempSync(join(tmpdir(), "ms56-api-auth-nifti-"))
      const outDir = mkdtempSync(join(tmpdir(), "ms56-api-auth-out-"))
      cleanups.push(() => rmSync(wsDirA, { recursive: true, force: true }))
      cleanups.push(() => rmSync(niftiDir, { recursive: true, force: true }))
      cleanups.push(() => rmSync(outDir, { recursive: true, force: true }))

      const niftiCase = synthesizeOverlappingNiftiCase(niftiDir)

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDirA,
        workspaceId: "ws-ms56-auth",
        hostName: "host-auth-a",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [niftiDir],
        initialCredentials: [
          {
            principal: {
              actorId: "dr-owner-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms56-auth"],
              allowedProjects: ["ws-ms56-auth:*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
          {
            principal: {
              actorId: "dr-reviewer-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms56-auth"],
              allowedProjects: ["ws-ms56-auth:*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
          {
            principal: {
              actorId: "non-admin-writer",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms56-auth"],
              allowedProjects: ["ws-ms56-auth:*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
          },
          {
            principal: {
              actorId: "proj-scoped-admin",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms56-auth"],
              allowedProjects: ["ws-ms56-auth:proj-liver-a"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
          {
            principal: {
              actorId: "grant-agent",
              actorType: "agent",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms56-auth"],
              allowedProjects: ["ws-ms56-auth:*"],
              commentGrantId: "grant-test-1",
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned service")
      cleanups.push(() => svc.stop())

      const [adminCred, reviewerCred, nonAdminCred, projScopedCred, grantCred] =
        svc.issuedCredentials
      const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms56-auth").store

      await seedRealApprovedSourceWorkspace({
        store,
        baseUrl: svc.baseUrl,
        ownerToken: adminCred.token,
        reviewerToken: reviewerCred.token,
        workspaceId: "ws-ms56-auth",
        projectId: "proj-liver-a",
        niftiCase,
      })

      // 1. CLI backup with --out downloads verified .msbackup.tar
      const backupFilePath = join(outDir, "ws-ms56-auth.msbackup.tar")
      const cliBackup = await runCliSubprocess(
        [
          "workspace",
          "backup",
          "--workspace",
          "ws-ms56-auth",
          "--backup-id",
          "wsbkp-cli-auth-1",
          "--idempotency-key",
          "cli-auth-idem-1",
          "--out",
          backupFilePath,
          "--json",
        ],
        { MS_SERVICE_URL: svc.baseUrl, MS_TOKEN: adminCred.token },
      )
      expect(cliBackup.exitCode).toBe(0)
      const cliBackupJson = JSON.parse(cliBackup.stdout) as {
        ok: boolean
        downloaded: boolean
        data: unknown
      }
      expect(cliBackupJson.ok).toBe(true)
      expect(cliBackupJson.downloaded).toBe(true)
      expect(hasAnyLocalPath(cliBackupJson)).toBe(false)
      const backupData = WorkspaceBackupOutputSchema.parse(cliBackupJson.data)
      expect(backupData.format).toBe(WORKSPACE_BACKUP_FORMAT_ID)
      expect(backupData.sqliteSchemaVersion).toBe(CURRENT_STORE_SCHEMA_VERSION)
      expect(existsSync(backupFilePath)).toBe(true)

      // 2. SDK idempotent replay + inspectBackup
      const sdkAdmin = createClient({
        baseUrl: svc.baseUrl,
        token: adminCred.token,
        workspaceId: "ws-ms56-auth",
      })
      const replayed = await sdkAdmin.workspaces.open("ws-ms56-auth").backup({
        backupId: "wsbkp-cli-auth-1",
        idempotencyKey: "cli-auth-idem-1",
      })
      expect(replayed.replayed).toBe(true)
      expect(replayed.data.manifestDigestSha256).toBe(
        backupData.manifestDigestSha256,
      )

      const inspected = await sdkAdmin.workspaces
        .open("ws-ms56-auth")
        .inspectBackup("wsbkp-cli-auth-1")
      expect(inspected.backupId).toBe("wsbkp-cli-auth-1")
      expect(inspected.manifest.workspaceId).toBe("ws-ms56-auth")

      // 3. D03 Pre-Idempotency Auth & Admin-Only Backup Asset Download Guards!
      for (const unauthToken of [
        nonAdminCred.token,
        projScopedCred.token,
        grantCred.token,
      ]) {
        const bkpRes = await fetch(
          `${svc.baseUrl}/v1/workspaces/ws-ms56-auth/backup`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${unauthToken}`,
              "Content-Type": "application/json",
              "Idempotency-Key": "cli-auth-idem-1",
            },
            body: JSON.stringify({ backupId: "wsbkp-cli-auth-1" }),
          },
        )
        expect(bkpRes.status).toBe(403)

        const dlRes = await fetch(
          `${svc.baseUrl}/v1/assets/${backupData.packageAsset.assetId}?workspaceId=ws-ms56-auth`,
          { headers: { Authorization: `Bearer ${unauthToken}` } },
        )
        expect(dlRes.status).toBe(403)

        const restRes = await fetch(
          `${svc.baseUrl}/v1/workspaces/restore?targetWorkspaceDir=${encodeURIComponent(join(outDir, "unauth-tgt"))}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${unauthToken}`,
              "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
            },
            body: new Uint8Array([1, 2, 3]),
          },
        )
        expect(restRes.status).toBe(403)
      }

      // 4. 100% OFFLINE CLI verify-backup (NO MS_SERVICE_URL, NO MS_TOKEN!)
      const cliVerifyOk = await runCliSubprocess([
        "workspace",
        "verify-backup",
        backupFilePath,
        "--json",
      ])
      expect(cliVerifyOk.exitCode).toBe(0)
      const verifyOkJson = JSON.parse(cliVerifyOk.stdout) as {
        ok: boolean
        data: unknown
      }
      expect(verifyOkJson.ok).toBe(true)
      const report = WorkspaceBackupVerifyReportSchema.parse(verifyOkJson.data)
      expect(report.ok).toBe(true)
      expect(report.workspaceId).toBe("ws-ms56-auth")
      expect(report.verifiedAssetCount).toBeGreaterThan(0)

      // Tampered 1-byte flipped backup fails closed with exit code 4 offline!
      const tamperedPath = join(outDir, "tampered.msbackup.tar")
      const tamperedBytes = Buffer.from(readFileSync(backupFilePath))
      tamperedBytes[Math.floor(tamperedBytes.byteLength * 0.6)] ^= 0xff
      writeFileSync(tamperedPath, tamperedBytes)
      const cliVerifyBad = await runCliSubprocess([
        "workspace",
        "verify-backup",
        tamperedPath,
        "--json",
      ])
      expect(cliVerifyBad.exitCode).toBe(4)
      expect(JSON.parse(cliVerifyBad.stdout).ok).toBe(false)
    },
    60_000,
  )

  it(
    "AC2 + AC3 + AC4: executes MS-55 Project Import (Workspace B) vs MS-56 Full Workspace Restore (Workspace C) on IDENTICAL approved Python-decoded NIfTI input, enforcing source quiesce, non-empty target refusal, old host re-auth, active job reconciliation & zero duplicate writes",
    async () => {
      const wsDirA = mkdtempSync(join(tmpdir(), "ms56-e2e-ws-a-"))
      const wsDirB = mkdtempSync(join(tmpdir(), "ms56-e2e-ws-b-"))
      const wsDirC = mkdtempSync(join(tmpdir(), "ms56-e2e-ws-c-"))
      const niftiDir = mkdtempSync(join(tmpdir(), "ms56-e2e-nifti-"))
      const nonEmptyDir = mkdtempSync(join(tmpdir(), "ms56-e2e-nonempty-"))
      const transferDir = mkdtempSync(join(tmpdir(), "ms56-e2e-transfer-"))
      cleanups.push(() => rmSync(wsDirA, { recursive: true, force: true }))
      cleanups.push(() => rmSync(wsDirB, { recursive: true, force: true }))
      cleanups.push(() => rmSync(wsDirC, { recursive: true, force: true }))
      cleanups.push(() => rmSync(niftiDir, { recursive: true, force: true }))
      cleanups.push(() => rmSync(nonEmptyDir, { recursive: true, force: true }))
      cleanups.push(() => rmSync(transferDir, { recursive: true, force: true }))

      const niftiCase = synthesizeOverlappingNiftiCase(niftiDir)

      // 1. Start Source Server A
      const svcA = await ensureWorkspaceService({
        workspaceDir: wsDirA,
        workspaceId: "ws-e2e-source-a",
        hostName: "host-source-a",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [niftiDir],
        allowedRestoreRoots: [wsDirA, wsDirC, nonEmptyDir],
        initialCredentials: [
          {
            principal: {
              actorId: "dr-owner-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-e2e-source-a"],
              allowedProjects: ["*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
          {
            principal: {
              actorId: "dr-reviewer-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-e2e-source-a"],
              allowedProjects: ["*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
        ],
      })
      if (!svcA.isOwner) throw new Error("Expected owned Service A")
      let svcAStopped = false
      cleanups.push(async () => {
        if (!svcAStopped) await svcA.stop()
      })

      const ownerTokenA = svcA.issuedCredentials[0].token
      const reviewerTokenA = svcA.issuedCredentials[1].token
      const storeA = svcA.workspaceRegistry.getMountedWorkspace(
        "ws-e2e-source-a",
      ).store

      const seededA = await seedRealApprovedSourceWorkspace({
        store: storeA,
        baseUrl: svcA.baseUrl,
        ownerToken: ownerTokenA,
        reviewerToken: reviewerTokenA,
        workspaceId: "ws-e2e-source-a",
        projectId: "proj-liver-a",
        niftiCase,
        addInflightJob: true,
      })

      // Connect a live host lease on Server A (MUST NOT be inherited after restore!)
      const connectARes = await fetch(`${svcA.baseUrl}/v1/hosts/connect`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerTokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hostName: "desktop-host-a",
          workspaceId: "ws-e2e-source-a",
        }),
      })
      expect(connectARes.status).toBe(200)
      const leaseA = (
        (await connectARes.json()) as { data: { leaseId: string } }
      ).data

      // Export Project Bundle (.msproj.tar) from Server A via CLI
      const projBundlePath = join(transferDir, "proj-liver-a.msproj.tar")
      const cliProjExport = await runCliSubprocess(
        [
          "project",
          "export",
          "proj-liver-a",
          "--workspace",
          "ws-e2e-source-a",
          "--export-id",
          "projexp-e2e-compare",
          "--idempotency-key",
          "e2e-proj-export-1",
          "--out",
          projBundlePath,
          "--json",
        ],
        { MS_SERVICE_URL: svcA.baseUrl, MS_TOKEN: ownerTokenA },
      )
      expect(cliProjExport.exitCode).toBe(0)
      expect(existsSync(projBundlePath)).toBe(true)

      // Backup Full Workspace (.msbackup.tar) from Server A via CLI
      const wsBackupPath = join(transferDir, "ws-e2e-source-a.msbackup.tar")
      const cliWsBackup = await runCliSubprocess(
        [
          "workspace",
          "backup",
          "--workspace",
          "ws-e2e-source-a",
          "--backup-id",
          "wsbkp-e2e-compare",
          "--idempotency-key",
          "e2e-ws-backup-1",
          "--out",
          wsBackupPath,
          "--json",
        ],
        { MS_SERVICE_URL: svcA.baseUrl, MS_TOKEN: ownerTokenA },
      )
      expect(cliWsBackup.exitCode).toBe(0)
      expect(existsSync(wsBackupPath)).toBe(true)

      // AC2: Attempting restore while Source Server A is STILL RUNNING fails closed with 409 SOURCE_WORKSPACE_NOT_QUIESCED!
      const liveRestoreRes = await fetch(
        `${svcA.baseUrl}/v1/workspaces/restore?workspaceId=ws-e2e-source-a&targetWorkspaceDir=${encodeURIComponent(wsDirC)}&sourceWorkspaceDir=${encodeURIComponent(wsDirA)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ownerTokenA}`,
            "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
          },
          body: new Uint8Array(readFileSync(wsBackupPath)),
        },
      )
      expect(liveRestoreRes.status).toBe(409)
      const liveRestoreErr = (await liveRestoreRes.json()) as {
        error: { code: string }
      }
      expect(liveRestoreErr.error.code).toBe("SOURCE_WORKSPACE_NOT_QUIESCED")
      expect(readdirSync(wsDirC)).toEqual([])

      // Quiesce Source Server A cleanly!
      await svcA.stop()
      svcAStopped = true

      // 2. Start Empty Server B (`ws-target-b`) for MS-55 Project Import & admin CLI restore of Target C
      const svcB = await ensureWorkspaceService({
        workspaceDir: wsDirB,
        workspaceId: "ws-target-b",
        hostName: "host-target-b",
        mode: "standalone",
        port: 0,
        persistentWorker: false,
        allowedRestoreRoots: [wsDirA, wsDirC, nonEmptyDir],
        initialCredentials: [
          {
            principal: {
              actorId: "dr-admin-b",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-target-b", "ws-e2e-source-a"],
              allowedProjects: ["*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
        ],
      })
      if (!svcB.isOwner) throw new Error("Expected owned Service B")
      cleanups.push(() => svcB.stop())
      const adminTokenB = svcB.issuedCredentials[0].token

      // Path 1 (MS-55): Offline Project Import into Empty Workspace B
      const sdkB = createClient({
        baseUrl: svcB.baseUrl,
        token: adminTokenB,
        workspaceId: "ws-target-b",
      })
      const importedB = await sdkB.workspaces.open("ws-target-b").importProject({
        bundleBytes: new Uint8Array(readFileSync(projBundlePath)),
        idempotencyKey: "e2e-b-import-1",
      })
      const projIdB = importedB.data.projectId
      expect(projIdB).not.toBe("proj-liver-a")

      const storeB = svcB.workspaceRegistry.getMountedWorkspace(
        "ws-target-b",
      ).store
      const bSeg = storeB
        .listArtifacts({ projectId: projIdB })
        .find((a) => a.kind === "segmentation")!
      expect(bSeg.id).not.toBe(seededA.segRef.id)

      const bSegRev = storeB.getRevision({
        id: bSeg.id,
        revision: bSeg.latestRevision,
      })!
      const bSegPayload = bSegRev.payload as unknown as SegmentationPayload
      expect(
        bSegPayload.segments.find((s) => s.segmentId === "seg-liver")
          ?.logicalMaskSha256,
      ).toBe(seededA.liverLogicalSha)
      expect(
        bSegPayload.segments.find((s) => s.segmentId === "seg-tumor-1")
          ?.logicalMaskSha256,
      ).toBe(seededA.tumorLogicalSha)

      const bHeadExec = await sdkB.executeOperation(
        "review.getApprovedHead",
        { artifactId: bSeg.id },
        { workspaceId: "ws-target-b", projectId: projIdB },
      )
      const bHead = ReviewGetApprovedHeadOutputSchema.parse(
        (bHeadExec as { data: unknown }).data,
      )
      expect(bHead.approvedHead).toBeNull()
      expect(bHead.status).toBe("unapproved-reference")
      expect(bHead.localApprovalStatus).toBe("source_approved_local_pending")
      expect(bHead.sourceApprovedReference?.approvedBy).toBe("dr-reviewer-a")

      // AC2: Refuse to overwrite non-empty target via CLI (exit code 5, zero files touched)
      writeFileSync(join(nonEmptyDir, "workspace.json"), '{"keep":true}')
      const cliNonEmpty = await runCliSubprocess(
        [
          "workspace",
          "restore",
          wsBackupPath,
          "--workspace",
          "ws-e2e-source-a",
          "--target",
          nonEmptyDir,
          "--source-workspace-dir",
          wsDirA,
          "--json",
        ],
        { MS_SERVICE_URL: svcB.baseUrl, MS_TOKEN: adminTokenB },
      )
      expect(cliNonEmpty.exitCode).toBe(5)
      expect(JSON.parse(cliNonEmpty.stdout).error.code).toBe(
        "TARGET_WORKSPACE_NOT_EMPTY",
      )
      expect(readFileSync(join(nonEmptyDir, "workspace.json"), "utf8")).toBe(
        '{"keep":true}',
      )

      // Path 2 (MS-56): Full Workspace Restore into Empty Target C via CLI!
      const cliRestore = await runCliSubprocess(
        [
          "workspace",
          "restore",
          wsBackupPath,
          "--workspace",
          "ws-e2e-source-a",
          "--target",
          wsDirC,
          "--source-workspace-dir",
          wsDirA,
          "--source-quiesced",
          "true",
          "--json",
        ],
        { MS_SERVICE_URL: svcB.baseUrl, MS_TOKEN: adminTokenB },
      )
      expect(cliRestore.exitCode).toBe(0)
      const cliRestoreJson = JSON.parse(cliRestore.stdout) as {
        ok: boolean
        data: unknown
      }
      expect(cliRestoreJson.ok).toBe(true)
      expect(hasAnyLocalPath(cliRestoreJson)).toBe(false)
      const restoreOut = WorkspaceRestoreOutputSchema.parse(cliRestoreJson.data)
      expect(restoreOut.verifyOk).toBe(true)
      expect(restoreOut.workspaceId).toBe("ws-e2e-source-a")
      expect(restoreOut.reconciledJobIds).toContain("job-inflight-e2e-1")
      expect(restoreOut.activeHostLeasesInherited).toBe(0)
      expect(restoreOut.reauthRequired).toBe(true)

      // 3. Mount Restored Workspace C on a Brand-New Core Service (Fresh AuthManager!)
      const svcC = await ensureWorkspaceService({
        workspaceDir: wsDirC,
        hostName: "host-restored-c",
        mode: "standalone",
        port: 0,
        persistentWorker: false,
        initialCredentials: [
          {
            principal: {
              actorId: "dr-owner-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-e2e-source-a"],
              allowedProjects: ["*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
        ],
      })
      if (!svcC.isOwner) throw new Error("Expected owned Service C")
      cleanups.push(() => svcC.stop())

      const freshTokenC = svcC.issuedCredentials[0].token
      expect(svcC.recoverySummary.status).toBe("ok")
      expect(svcC.discovery.workspaceId).toBe("ws-e2e-source-a")

      // AC3: Old host connection & old token from Server A MUST re-authenticate!
      const oldTokenProbe = await fetch(
        `${svcC.baseUrl}/v1/workspaces/ws-e2e-source-a`,
        { headers: { Authorization: `Bearer ${ownerTokenA}` } },
      )
      expect(oldTokenProbe.status).toBe(401)

      const hostsBeforeRes = await fetch(`${svcC.baseUrl}/v1/hosts`, {
        headers: { Authorization: `Bearer ${freshTokenC}` },
      })
      expect(hostsBeforeRes.status).toBe(200)
      const hostsBefore = (await hostsBeforeRes.json()) as {
        data: { leases: unknown[] }
      }
      expect(hostsBefore.data.leases).toEqual([])

      // Re-authorize host with fresh credential on Service C
      const reconnectRes = await fetch(`${svcC.baseUrl}/v1/hosts/connect`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${freshTokenC}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hostName: "desktop-host-a",
          workspaceId: "ws-e2e-source-a",
        }),
      })
      expect(reconnectRes.status).toBe(200)
      const leaseC = (
        (await reconnectRes.json()) as { data: { leaseId: string } }
      ).data
      expect(leaseC.leaseId).not.toBe(leaseA.leaseId)

      // AC3 + AC4: Exact workspaceId, projectId, approvedHead, mask SHA-256, reconciled job & zero duplicate writes!
      const sdkC = createClient({
        baseUrl: svcC.baseUrl,
        token: freshTokenC,
        workspaceId: "ws-e2e-source-a",
        projectId: "proj-liver-a",
      })

      const cHeadExec = await sdkC.executeOperation("review.getApprovedHead", {
        artifactId: seededA.segRef.id,
      })
      const cHead = ReviewGetApprovedHeadOutputSchema.parse(
        (cHeadExec as { data: unknown }).data,
      )
      expect(cHead.approvedHead).toEqual(seededA.segRef)
      expect(cHead.status).toBe("approved")
      expect(cHead.approvedRecord?.approvedBy).toBe("dr-reviewer-a")

      const storeC = svcC.workspaceRegistry.getMountedWorkspace(
        "ws-e2e-source-a",
      ).store
      const cSegRev = storeC.getRevision(seededA.segRef)!
      const cSegPayload = cSegRev.payload as unknown as SegmentationPayload
      expect(
        cSegPayload.segments.find((s) => s.segmentId === "seg-liver")
          ?.logicalMaskSha256,
      ).toBe(seededA.liverLogicalSha)
      expect(
        cSegPayload.segments.find((s) => s.segmentId === "seg-tumor-1")
          ?.logicalMaskSha256,
      ).toBe(seededA.tumorLogicalSha)

      const jobC = await sdkC.getJob("job-inflight-e2e-1", {
        workspaceId: "ws-e2e-source-a",
      })
      expect(jobC.status).toBe("failed")
      expect(jobC.error?.details?.reason).toBe("SERVICE_INTERRUPTED")

      // Replay previously committed scene.save with exact same idempotencyKey -> ZERO duplicate writes!
      const revCountBeforeReplay = storeC.getWorkspaceInventorySummary().revisions
      const replayedScene = await sdkC.executeOperation(
        "scene.save",
        seededA.sceneInput,
        { idempotencyKey: "e2e-scene-save-1" },
      )
      expect(replayedScene.ok).toBe(true)
      expect((replayedScene as { replayed?: boolean }).replayed).toBe(true)
      expect(storeC.getWorkspaceInventorySummary().revisions).toBe(
        revCountBeforeReplay,
      )
      expect(storeC.verifyWorkspace().ok).toBe(true)
    },
    90_000,
  )

  it(
    "B1 + B2 + B3 HTTP security regressions: confines targetWorkspaceDir & sourceWorkspaceDir to allowedRestoreRoots (blocking traversal, symlinks/junctions & FS oracle), returns sanitized 422 on duplicate TAR entries, and rejects cross-workspace binary streaming BEFORE staging/limits",
    async () => {
      const wsDirSrc = mkdtempSync(join(tmpdir(), "ms56-sec-src-"))
      const wsDirHost = mkdtempSync(join(tmpdir(), "ms56-sec-host-"))
      const allowedRoot = mkdtempSync(join(tmpdir(), "ms56-sec-allowed-"))
      const outsideRoot = mkdtempSync(join(tmpdir(), "ms56-sec-outside-"))
      const transferDir = mkdtempSync(join(tmpdir(), "ms56-sec-transfer-"))
      cleanups.push(() => rmSync(wsDirSrc, { recursive: true, force: true }))
      cleanups.push(() => rmSync(wsDirHost, { recursive: true, force: true }))
      cleanups.push(() => rmSync(allowedRoot, { recursive: true, force: true }))
      cleanups.push(() => rmSync(outsideRoot, { recursive: true, force: true }))
      cleanups.push(() => rmSync(transferDir, { recursive: true, force: true }))

      // Create a real backup of ws-sec-src and quiesce it
      const svcSrc = await ensureWorkspaceService({
        workspaceDir: wsDirSrc,
        workspaceId: "ws-sec-src",
        hostName: "host-sec-src",
        mode: "standalone",
        port: 0,
        persistentWorker: false,
        initialCredentials: [
          {
            principal: {
              actorId: "sec-src-admin",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-sec-src"],
              allowedProjects: ["ws-sec-src:*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
        ],
      })
      if (!svcSrc.isOwner) throw new Error("Expected owned source service")
      const srcAdminToken = svcSrc.issuedCredentials[0].token
      const srcStore = svcSrc.workspaceRegistry.getMountedWorkspace("ws-sec-src").store
      srcStore.createProject({ projectId: "proj-sec-1", name: "Security Case" })
      const sdkSrc = createClient({
        baseUrl: svcSrc.baseUrl,
        token: srcAdminToken,
        workspaceId: "ws-sec-src",
      })
      const bkp = await sdkSrc.workspaces.open("ws-sec-src").backup({
        backupId: "wsbkp-sec-1",
        idempotencyKey: "sec-bkp-idem-1",
      })
      const bkpBytes = (
        await sdkSrc.assets.read(bkp.data.packageAsset.assetId, {
          workspaceId: "ws-sec-src",
        })
      ).bytes
      const realBackupPath = join(transferDir, "ws-sec-src.msbackup.tar")
      writeFileSync(realBackupPath, bkpBytes)
      const bkpManifest = (
        await sdkSrc.workspaces.open("ws-sec-src").inspectBackup("wsbkp-sec-1")
      ).manifest
      await svcSrc.stop()

      // B1-A: Unconfigured server (no allowedRestoreRoots) fails closed with 403 on ALL restore routes & leaks ZERO existingEntryCount!
      const outsideNonEmpty = join(outsideRoot, "non-empty-victim")
      mkdirSync(outsideNonEmpty, { recursive: true })
      writeFileSync(join(outsideNonEmpty, "precious.txt"), "do-not-probe")

      const svcUnconf = await ensureWorkspaceService({
        workspaceDir: wsDirHost,
        workspaceId: "ws-sec-host",
        hostName: "host-sec-unconf",
        mode: "standalone",
        port: 0,
        persistentWorker: false,
        allowedImportRoots: [transferDir],
        initialCredentials: [
          {
            principal: {
              actorId: "global-admin",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["*"],
              allowedProjects: ["*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
        ],
      })
      if (!svcUnconf.isOwner) throw new Error("Expected owned unconfigured service")
      const unconfToken = svcUnconf.issuedCredentials[0].token
      try {
        const resBinUnconf = await fetch(
          `${svcUnconf.baseUrl}/v1/workspaces/restore?targetWorkspaceDir=${encodeURIComponent(outsideNonEmpty)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${unconfToken}`,
              "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
            },
            body: bkpBytes,
          },
        )
        expect(resBinUnconf.status).toBe(403)
        const binErr = (await resBinUnconf.json()) as {
          error: { code: string; details?: Record<string, unknown> }
        }
        expect(binErr.error.code).toBe("PERMISSION_DENIED")
        expect(binErr.error.details?.reason).toBe("RESTORE_ROOTS_NOT_CONFIGURED")
        expect(binErr.error.details?.existingEntryCount).toBeUndefined()
        expect(hasAnyLocalPath(binErr)).toBe(false)

        const resOpUnconf = await fetch(
          `${svcUnconf.baseUrl}/v1/operations/workspace.restore`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${unconfToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              workspaceId: "ws-sec-host",
              input: {
                source: { kind: "backupPath", backupPath: realBackupPath },
                targetWorkspaceDir: outsideNonEmpty,
              },
            }),
          },
        )
        expect(resOpUnconf.status).toBe(403)
        const opErr = (await resOpUnconf.json()) as {
          error: { code: string; details?: Record<string, unknown> }
        }
        expect(opErr.error.code).toBe("PERMISSION_DENIED")
        expect(opErr.error.details?.existingEntryCount).toBeUndefined()
        expect(hasAnyLocalPath(opErr)).toBe(false)
      } finally {
        await svcUnconf.stop()
      }

      // B1-B + B2 + B3 on configured service with allowedRestoreRoots: [allowedRoot]
      const svcConf = await ensureWorkspaceService({
        workspaceDir: wsDirHost,
        workspaceId: "ws-sec-host",
        hostName: "host-sec-conf",
        mode: "standalone",
        port: 0,
        persistentWorker: false,
        allowedImportRoots: [transferDir],
        allowedRestoreRoots: [allowedRoot],
        initialCredentials: [
          {
            principal: {
              actorId: "global-admin",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["*"],
              allowedProjects: ["*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
          {
            principal: {
              actorId: "other-ws-admin",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-other"],
              allowedProjects: ["ws-other:*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
          {
            principal: {
              actorId: "src-ws-admin",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-sec-src"],
              allowedProjects: ["ws-sec-src:*"],
              permissions: FULL_ADMIN_PERMISSIONS,
            },
          },
        ],
      })
      if (!svcConf.isOwner) throw new Error("Expected owned configured service")
      cleanups.push(() => svcConf.stop())
      const [globalCred, otherAdminCred, srcAdminCred] = svcConf.issuedCredentials

      // B1-B: Outside path, ../ traversal, NTFS junction/symlink escape, and outside sourceWorkspaceDir
      const escapeLink = join(allowedRoot, "junction-escape")
      symlinkSync(
        outsideRoot,
        escapeLink,
        process.platform === "win32" ? "junction" : "dir",
      )
      const traversalTarget = join(allowedRoot, "..", "ms56-traversal-escape")
      const nestedLinkTarget = join(escapeLink, "nested-new-ws")
      const validEmptyTarget = join(allowedRoot, "valid-empty-target")
      mkdirSync(validEmptyTarget, { recursive: true })

      for (const badTarget of [
        outsideNonEmpty,
        traversalTarget,
        escapeLink,
        nestedLinkTarget,
      ]) {
        // Binary route
        const rBin = await fetch(
          `${svcConf.baseUrl}/v1/workspaces/restore?targetWorkspaceDir=${encodeURIComponent(badTarget)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${globalCred.token}`,
              "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
            },
            body: bkpBytes,
          },
        )
        expect(rBin.status).toBe(403)
        const rBinJson = (await rBin.json()) as {
          error: { code: string; details?: Record<string, unknown> }
        }
        expect(rBinJson.error.code).toBe("PERMISSION_DENIED")
        expect(rBinJson.error.details?.existingEntryCount).toBeUndefined()
        expect(hasAnyLocalPath(rBinJson)).toBe(false)

        // JSON route
        const rJson = await fetch(`${svcConf.baseUrl}/v1/workspaces/restore`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${globalCred.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            backupPath: realBackupPath,
            targetWorkspaceDir: badTarget,
          }),
        })
        expect(rJson.status).toBe(403)
        const rJsonBody = (await rJson.json()) as {
          error: { code: string; details?: Record<string, unknown> }
        }
        expect(rJsonBody.error.code).toBe("PERMISSION_DENIED")
        expect(rJsonBody.error.details?.existingEntryCount).toBeUndefined()
        expect(hasAnyLocalPath(rJsonBody)).toBe(false)

        // Generic operations route
        const rOp = await fetch(
          `${svcConf.baseUrl}/v1/operations/workspace.restore`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${globalCred.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              workspaceId: "ws-sec-host",
              input: {
                source: { kind: "backupPath", backupPath: realBackupPath },
                targetWorkspaceDir: badTarget,
              },
            }),
          },
        )
        expect(rOp.status).toBe(403)
        const rOpBody = (await rOp.json()) as {
          error: { code: string; details?: Record<string, unknown> }
        }
        expect(rOpBody.error.code).toBe("PERMISSION_DENIED")
        expect(rOpBody.error.details?.existingEntryCount).toBeUndefined()
        expect(hasAnyLocalPath(rOpBody)).toBe(false)
      }
      expect(existsSync(nestedLinkTarget)).toBe(false)
      expect(existsSync(traversalTarget)).toBe(false)

      // Outside sourceWorkspaceDir rejected BEFORE reading writer.lock/discovery.json
      const rBadSrc = await fetch(
        `${svcConf.baseUrl}/v1/workspaces/restore?targetWorkspaceDir=${encodeURIComponent(validEmptyTarget)}&sourceWorkspaceDir=${encodeURIComponent(outsideNonEmpty)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${globalCred.token}`,
            "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
          },
          body: bkpBytes,
        },
      )
      expect(rBadSrc.status).toBe(403)
      const rBadSrcJson = (await rBadSrc.json()) as {
        error: { code: string; details?: Record<string, unknown> }
      }
      expect(rBadSrcJson.error.code).toBe("PERMISSION_DENIED")
      expect(rBadSrcJson.error.details?.field).toBe("sourceWorkspaceDir")
      expect(hasAnyLocalPath(rBadSrcJson)).toBe(false)
      expect(readdirSync(validEmptyTarget)).toEqual([])

      // B3: Cross-workspace admin (`allowedWorkspaces: ["ws-other"]`, `allowedProjects: ["ws-other:*"]`)
      // MUST get 403 PERMISSION_DENIED BEFORE staging / maxRestoreBytes=10 (NOT 422 LIMIT_EXCEEDED!)
      const dummyPayload64 = new Uint8Array(64).fill(0x41)
      const rCrossNoWs = await fetch(
        `${svcConf.baseUrl}/v1/workspaces/restore?targetWorkspaceDir=${encodeURIComponent(validEmptyTarget)}&maxRestoreBytes=10`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${otherAdminCred.token}`,
            "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
          },
          body: dummyPayload64,
        },
      )
      expect(rCrossNoWs.status).toBe(403)
      const rCrossNoWsJson = (await rCrossNoWs.json()) as {
        error: { code: string; details?: Record<string, unknown> }
      }
      expect(rCrossNoWsJson.error.code).toBe("PERMISSION_DENIED")
      expect(rCrossNoWsJson.error.details?.reason).toBe("WORKSPACE_SCOPE_REQUIRED")
      expect(readdirSync(validEmptyTarget)).toEqual([])

      const rCrossWrongWs = await fetch(
        `${svcConf.baseUrl}/v1/workspaces/restore?workspaceId=ws-sec-src&targetWorkspaceDir=${encodeURIComponent(validEmptyTarget)}&maxRestoreBytes=10`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${otherAdminCred.token}`,
            "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
          },
          body: dummyPayload64,
        },
      )
      expect(rCrossWrongWs.status).toBe(403)
      expect(readdirSync(validEmptyTarget)).toEqual([])

      // Spoofing ?workspaceId=ws-other with backup of ws-sec-src fails closed 403 RESTORE_WORKSPACE_ID_MISMATCH!
      const rCrossSpoof = await fetch(
        `${svcConf.baseUrl}/v1/workspaces/restore?workspaceId=ws-other&targetWorkspaceDir=${encodeURIComponent(validEmptyTarget)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${otherAdminCred.token}`,
            "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
          },
          body: bkpBytes,
        },
      )
      expect(rCrossSpoof.status).toBe(403)
      const rCrossSpoofJson = (await rCrossSpoof.json()) as {
        error: { code: string; details?: Record<string, unknown> }
      }
      expect(rCrossSpoofJson.error.code).toBe("PERMISSION_DENIED")
      expect(rCrossSpoofJson.error.details?.reason).toBe(
        "RESTORE_WORKSPACE_ID_MISMATCH",
      )
      expect(readdirSync(validEmptyTarget)).toEqual([])

      // B2: Malicious .msbackup.tar with duplicate core.sqlite entries returns HTTP 422 CORRUPT_ASSET (NOT 500 EEXIST!) with ZERO local paths
      const dupTarPath = join(transferDir, "dup-sqlite-http.msbackup.tar")
      const sqlA = Buffer.from("SQLite format 3\0dupA")
      const sqlB = Buffer.from("SQLite format 3\0dupB")
      const dupBody = {
        ...bkpManifest,
        sqliteSnapshotBytes: sqlA.byteLength,
        sqliteSnapshotSha256: createHash("sha256").update(sqlA).digest("hex"),
        assetCount: 0,
        totalAssetBytes: 0,
        assets: [],
      }
      const dupManifest = {
        ...dupBody,
        manifestDigestSha256: computeManifestDigestSha256(
          dupBody as unknown as Record<string, unknown>,
        ),
      }
      writeFileSync(
        dupTarPath,
        buildRawUstarArchive([
          {
            path: WORKSPACE_BACKUP_MANIFEST_PATH,
            bytes: Buffer.from(JSON.stringify(dupManifest)),
          },
          { path: WORKSPACE_BACKUP_SQLITE_PATH, bytes: sqlA },
          { path: WORKSPACE_BACKUP_SQLITE_PATH, bytes: sqlB },
        ]),
      )

      const rDup = await fetch(
        `${svcConf.baseUrl}/v1/workspaces/restore?workspaceId=ws-sec-src&targetWorkspaceDir=${encodeURIComponent(validEmptyTarget)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${srcAdminCred.token}`,
            "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
          },
          body: new Uint8Array(readFileSync(dupTarPath)),
        },
      )
      expect(rDup.status).toBe(422)
      const rDupJson = (await rDup.json()) as {
        error: { code: string; message: string }
      }
      expect(rDupJson.error.code).toBe("CORRUPT_ASSET")
      expect(hasAnyLocalPath(rDupJson)).toBe(false)
      expect(readdirSync(validEmptyTarget)).toEqual([])

      // Retry legitimate restore into exact same validEmptyTarget with authorized workspace-scoped admin -> 201!
      const rOk = await fetch(
        `${svcConf.baseUrl}/v1/workspaces/restore?workspaceId=ws-sec-src&targetWorkspaceDir=${encodeURIComponent(validEmptyTarget)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${srcAdminCred.token}`,
            "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
          },
          body: bkpBytes,
        },
      )
      expect(rOk.status).toBe(201)
      const rOkJson = (await rOk.json()) as { ok: boolean; data: unknown }
      expect(rOkJson.ok).toBe(true)
      expect(hasAnyLocalPath(rOkJson)).toBe(false)
      expect(WorkspaceRestoreOutputSchema.parse(rOkJson.data).workspaceId).toBe(
        "ws-sec-src",
      )
    },
    60_000,
  )
})

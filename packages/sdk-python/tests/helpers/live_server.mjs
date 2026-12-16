import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { SERVICE_PERMISSIONS } from "../../../../packages/contracts/dist/index.js"
import { createClient } from "../../../../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../../../../apps/server/dist/service-manager.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")

function resolveWorkerPython() {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function generateT2NiftiFixture(outDir) {
  mkdirSync(outDir, { recursive: true })
  const maskDir = join(outDir, "masks")
  mkdirSync(maskDir, { recursive: true })
  const volumePath = join(outDir, "t2_phantom_ct.nii.gz")

  const pyScript = `
import pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"

# 16 x 14 x 12 grid with anisotropic spacing 0.5 x 0.75 x 2.0 mm -> det = 0.75 mm^3
spacing = (0.5, 0.75, 2.0)
origin = (-10.0, 20.0, -30.0)
direction = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

def write_nii(arr_zyx, path):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(spacing)
    img.SetOrigin(origin)
    img.SetDirection(direction)
    sitk.WriteImage(img, str(path))

ct = np.full((12, 14, 16), -1000, dtype=np.int16)
ct[2:8, 3:11, 4:14] = 80
write_nii(ct, out_dir / "t2_phantom_ct.nii.gz")

# Segment 1: T2 10x8x6 = 480 voxels -> 360.0 mm^3 / 0.36 mL
m1 = np.zeros((12, 14, 16), dtype=np.uint8)
m1[2:8, 3:11, 4:14] = 1
write_nii(m1, mask_dir / "t2_block.nii.gz")

# Segment 2: Overlapping segment: 120 inside m1 + 80 outside = 200 voxels -> 150.0 mm^3 / 0.15 mL
m2 = np.zeros((12, 14, 16), dtype=np.uint8)
m2[3:7, 4:9, 5:11] = 1
m2[8:12, 0:4, 0:5] = 1
write_nii(m2, mask_dir / "overlap_lesion.nii.gz")

# Segment 3: Empty segment -> 0 voxels, 0.0 mm^3, 0.0 mL
m3 = np.zeros((12, 14, 16), dtype=np.uint8)
write_nii(m3, mask_dir / "empty_obj.nii.gz")
`
  execFileSync(resolveWorkerPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })
  return { volumePath, maskDir }
}

const ALL_PERMS = Object.values(SERVICE_PERMISSIONS)

async function main() {
  const rootDir = mkdtempSync(join(tmpdir(), "ms58-live-"))
  const workspaceDir = join(rootDir, "workspace")
  const fixtureDir = join(rootDir, "fixture")
  mkdirSync(workspaceDir, { recursive: true })

  const { volumePath, maskDir } = generateT2NiftiFixture(fixtureDir)
  const workspaceId = "ws-ms58-parity"
  const projectId = "proj-ms58-parity"
  const otherProjectId = "proj-ms58-other"

  const svc = await ensureWorkspaceService({
    workspaceDir,
    workspaceId,
    hostName: "ms58-test-harness",
    mode: "standalone",
    host: "127.0.0.1",
    port: 0,
    persistentWorker: true,
    allowedImportRoots: [fixtureDir],
    initialCredentials: [
      {
        principal: {
          actorId: "researcher-ms58",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [workspaceId],
          allowedProjects: ["*"],
          permissions: ALL_PERMS,
        },
      },
      {
        principal: {
          actorId: "restricted-ms58",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [workspaceId],
          allowedProjects: [otherProjectId],
          permissions: ALL_PERMS,
        },
      },
    ],
  })

  const primaryCred = svc.issuedCredentials[0]
  const restrictedCred = svc.issuedCredentials[1]
  const revocableCred = svc.authManager.issueCredential({
    principal: {
      actorId: "revocable-ms58",
      actorType: "human",
      principalKind: "cli",
      allowedWorkspaces: [workspaceId],
      allowedProjects: ["*"],
      permissions: ALL_PERMS,
    },
  })

  const tsClient = createClient({
    baseUrl: svc.baseUrl,
    token: primaryCred.token,
    workspaceId,
  })

  await tsClient.projects.create({
    name: "MS-58 Python SDK Parity Project",
    projectId,
    idempotencyKey: "seed-proj-main",
  })
  await tsClient.projects.create({
    name: "MS-58 Restricted Other Project",
    projectId: otherProjectId,
    idempotencyKey: "seed-proj-other",
  })

  const project = tsClient.projects.open(projectId)
  const importedVol = await project.importNiftiVolume({
    source: { kind: "directory", path: volumePath },
    name: "T2 Anisotropic Phantom CT",
    volumeArtifactId: "vol-ms58-t2",
    intensityUnit: "HU",
    idempotencyKey: "seed-vol-t2",
  })

  const importedSeg = await project.importNiftiMask({
    referenceVolume: importedVol.volume,
    source: { kind: "directory", path: maskDir },
    name: "T2 Multi-Segment Mask",
    segmentationArtifactId: "seg-ms58-t2",
    segments: [
      { segmentId: "seg-1-block", label: "T2 Block", fileName: "t2_block.nii.gz" },
      { segmentId: "seg-2-overlap", label: "Overlap Lesion", fileName: "overlap_lesion.nii.gz" },
      { segmentId: "seg-3-empty", label: "Empty Object", fileName: "empty_obj.nii.gz" },
    ],
    idempotencyKey: "seed-seg-t2",
  })

  // Seed a real spatial comment & delivery for 3-entrypoint query parity
  const createdComment = await project.createComment({
    commentId: "cmt-ms58-01",
    volume: importedVol.volume,
    target: importedSeg.segmentation,
    segmentId: "seg-1-block",
    frameId: importedVol.regularGrid.spatial.frameId,
    anchor: {
      kind: "point",
      pointLPS: [-7.0, 24.5, -20.0],
    },
    message: "Verify block boundary at axial slice 5",
    idempotencyKey: "seed-cmt-01",
  })

  const sentComment = await project.sendComment({
    commentId: createdComment.comment.commentId,
    intent: "ask",
    deliveryId: "dlv-ms58-01",
    targetSessionId: "sess-notebook-01",
    note: "Inspect slice 5 HU values and volume statistics",
    idempotencyKey: "seed-cmt-send-01",
  })

  // Emit bootstrap info as a single JSON line on stdout
  const readyInfo = {
    ready: true,
    baseUrl: svc.baseUrl,
    workspaceDir,
    workspaceId,
    projectId,
    otherProjectId,
    token: primaryCred.token,
    restrictedToken: restrictedCred.token,
    revocableToken: revocableCred.token,
    volumeRef: importedVol.volume,
    segmentationRef: importedSeg.segmentation,
    volumeAssetId: importedVol.arrayAssetRef.assetId,
    volumeAssetByteLength: importedVol.arrayAssetRef.byteLength,
    volumeAssetSha256: importedVol.arrayAssetRef.sha256,
    commentId: createdComment.comment.commentId,
    deliveryId: sentComment.delivery.deliveryId,
    frameId: importedVol.regularGrid.spatial.frameId,
    serviceId: svc.discovery.serviceId,
  }
  process.stdout.write(`${JSON.stringify(readyInfo)}\n`)

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    try {
      await svc.stop()
    } catch {
      // ignore stop errors on teardown
    }
    try {
      rmSync(rootDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors on Windows
    }
    process.exit(0)
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on("line", (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const cmd = JSON.parse(trimmed)
      if (cmd.cmd === "REVOKE_TOKEN" && typeof cmd.token === "string") {
        const revoked = svc.authManager.revokeToken(cmd.token)
        process.stdout.write(`${JSON.stringify({ ok: true, cmd: "REVOKE_TOKEN", revoked })}\n`)
      } else if (cmd.cmd === "ISSUE_TOKEN") {
        const issued = svc.authManager.issueCredential({
          principal: {
            actorId: cmd.actorId ?? "recovered-ms58",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["*"],
            permissions: ALL_PERMS,
          },
        })
        process.stdout.write(`${JSON.stringify({ ok: true, cmd: "ISSUE_TOKEN", token: issued.token })}\n`)
      } else if (cmd.cmd === "SHUTDOWN") {
        process.stdout.write(`${JSON.stringify({ ok: true, cmd: "SHUTDOWN" })}\n`)
        void shutdown()
      }
    } catch (err) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: String(err) })}\n`)
    }
  })

  rl.on("close", () => {
    void shutdown()
  })
  process.on("SIGTERM", () => void shutdown())
  process.on("SIGINT", () => void shutdown())
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})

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

function generateObliqueAnisotropicFixture(outDir) {
  mkdirSync(outDir, { recursive: true })
  const maskDir = join(outDir, "masks")
  mkdirSync(maskDir, { recursive: true })
  const volumePath = join(outDir, "oblique_aniso_ct.nii.gz")

  const pyScript = `
import math, pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"

# Asymmetric 18 x 15 x 11 grid with anisotropic spacing (0.6, 0.9, 2.25) mm -> det = 1.215 mm^3
# Oblique 3D rotation R = Rz(18 deg) @ Rx(-12 deg), det(R) = +1.0, non-zero origin (-35.5, 22.25, -48.0)
spacing = (0.6, 0.9, 2.25)
origin = (-35.5, 22.25, -48.0)

az = math.radians(18.0)
ax = math.radians(-12.0)
cz, sz = math.cos(az), math.sin(az)
cx, sx = math.cos(ax), math.sin(ax)
rz = np.array([[cz, -sz, 0.0], [sz, cz, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)
rx = np.array([[1.0, 0.0, 0.0], [0.0, cx, -sx], [0.0, sx, cx]], dtype=np.float64)
rot = rz @ rx
direction = tuple(float(v) for v in rot.reshape(9))

def write_nii(arr_zyx, path):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(spacing)
    img.SetOrigin(origin)
    img.SetDirection(direction)
    sitk.WriteImage(img, str(path))

nz, ny, nx = 11, 15, 18
ct = np.full((nz, ny, nx), -1000, dtype=np.int16)
# Distinct per-voxel intensities inside liver/tumor region so ZYX<->XYZ indexing is uniquely identifiable
for gz in range(nz):
    for gy in range(ny):
        for gx in range(nx):
            ct[gz, gy, gx] = -500 + gx + 20 * gy + 300 * gz
write_nii(ct, out_dir / "oblique_aniso_ct.nii.gz")

# seg-liver: [x=3..15, y=3..12, z=2..9] -> 12 * 9 * 7 = 756 voxels
liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:9, 3:12, 3:15] = 1
write_nii(liver, mask_dir / "liver.nii.gz")

# seg-tumor: overlaps liver inside [x=5..11, y=4..9, z=3..7] (6*5*4=120 voxels)
# PLUS non-overlapping exterior nodule [x=15..17, y=1..3, z=3..6] (2*2*3=12 voxels) -> total 132 voxels
tumor = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor[3:7, 4:9, 5:11] = 1
tumor[3:6, 1:3, 15:17] = 1
write_nii(tumor, mask_dir / "tumor.nii.gz")

# seg-empty: 0 voxels
empty = np.zeros((nz, ny, nx), dtype=np.uint8)
write_nii(empty, mask_dir / "empty.nii.gz")
`
  execFileSync(resolveWorkerPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })
  return { volumePath, maskDir }
}

const ALL_PERMS = Object.values(SERVICE_PERMISSIONS)

async function main() {
  const rootDir = mkdtempSync(join(tmpdir(), "ms59-oblique-"))
  const workspaceDir = join(rootDir, "workspace")
  const fixtureDir = join(rootDir, "fixture")
  mkdirSync(workspaceDir, { recursive: true })

  const { volumePath, maskDir } = generateObliqueAnisotropicFixture(fixtureDir)
  const workspaceId = "ws-ms59-numpy"
  const projectId = "proj-ms59-oblique"

  const svc = await ensureWorkspaceService({
    workspaceDir,
    workspaceId,
    hostName: "ms59-oblique-harness",
    mode: "standalone",
    host: "127.0.0.1",
    port: 0,
    persistentWorker: true,
    allowedImportRoots: [fixtureDir],
    initialCredentials: [
      {
        principal: {
          actorId: "notebook-researcher-ms59",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [workspaceId],
          allowedProjects: ["*"],
          permissions: ALL_PERMS,
        },
      },
    ],
  })

  const primaryCred = svc.issuedCredentials[0]
  const tsClient = createClient({
    baseUrl: svc.baseUrl,
    token: primaryCred.token,
    workspaceId,
  })

  await tsClient.projects.create({
    name: "MS-59 Oblique Anisotropic NumPy Roundtrip",
    projectId,
    idempotencyKey: "seed-proj-ms59",
  })

  const project = tsClient.projects.open(projectId)
  const importedVol = await project.importNiftiVolume({
    source: { kind: "directory", path: volumePath },
    name: "Oblique Anisotropic Asymmetric CT",
    volumeArtifactId: "vol-ms59-oblique",
    intensityUnit: "HU",
    idempotencyKey: "seed-vol-ms59",
  })

  const importedSeg = await project.importNiftiMask({
    referenceVolume: importedVol.volume,
    source: { kind: "directory", path: maskDir },
    name: "Oblique Multi-Object Liver+Tumor Mask",
    segmentationArtifactId: "seg-ms59-oblique",
    segments: [
      { segmentId: "seg-liver", label: "Liver", fileName: "liver.nii.gz" },
      { segmentId: "seg-tumor", label: "Tumor", fileName: "tumor.nii.gz" },
      { segmentId: "seg-empty", label: "Empty", fileName: "empty.nii.gz" },
    ],
    idempotencyKey: "seed-seg-ms59",
  })

  const readyInfo = {
    ready: true,
    baseUrl: svc.baseUrl,
    workspaceDir,
    workspaceId,
    projectId,
    token: primaryCred.token,
    volumeRef: importedVol.volume,
    segmentationRef: importedSeg.segmentation,
    regularGrid: importedVol.regularGrid,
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
      // ignore teardown errors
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
      if (cmd.cmd === "SHUTDOWN") {
        process.stdout.write(`${JSON.stringify({ ok: true, cmd: "SHUTDOWN" })}\n`)
        void shutdown()
      }
    } catch (err) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: String(err) })}\n`)
    }
  })

  rl.on("close", () => void shutdown())
  process.on("SIGTERM", () => void shutdown())
  process.on("SIGINT", () => void shutdown())
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})

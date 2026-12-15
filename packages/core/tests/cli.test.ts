import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  type RegularGrid,
  SCHEMA_VERSION,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { generateAnisotropicPhantomBuffer } from "@medical-spatial/spatial"
import { assetDiskPath, sha256Bytes } from "../src/index.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const CLI_DIST_PATH = resolve(THIS_DIR, "..", "dist", "cli.js")

const tempDirs: string[] = []

function makeTempDir(prefix = "ms-core-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writePhantomFiles(dir: string, label: string, shift = 0): {
  gridPath: string
  dataPath: string
  grid: RegularGrid
  bytes: Uint8Array
  sha256: string
} {
  const grid: RegularGrid = {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: "frame-ms08-cli-01",
      dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.8.498.8100",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [17, 13, 9],
    voxelToWorld: [
      -0.7, 0, 0, -42.5,
      0, 1.1, 0, 18.25,
      0, 0, 2.3, -105.0,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }

  const { data } = generateAnisotropicPhantomBuffer(grid)
  const shifted = new Int16Array(data.length)
  for (let i = 0; i < data.length; i += 1) {
    shifted[i] = data[i] + shift
  }
  const bytes = new Uint8Array(
    shifted.buffer,
    shifted.byteOffset,
    shifted.byteLength,
  )
  const gridPath = join(dir, `${label}.grid.json`)
  const dataPath = join(dir, `${label}.int16.bin`)
  writeFileSync(gridPath, JSON.stringify(grid, null, 2), "utf8")
  writeFileSync(dataPath, bytes)

  return {
    gridPath,
    dataPath,
    grid,
    bytes,
    sha256: sha256Bytes(bytes),
  }
}

function invokeCli(args: string[]): {
  status: number | null
  stdout: string
  stderr: string
  json: Record<string, unknown>
} {
  expect(existsSync(CLI_DIST_PATH)).toBe(true)
  const proc = spawnSync(process.execPath, [CLI_DIST_PATH, ...args], {
    encoding: "utf8",
  })
  const stdout = (proc.stdout ?? "").trim()
  const stderr = (proc.stderr ?? "").trim()

  // Strict privacy invariant: stdout JSON must NEVER leak host filesystem paths
  expect(containsLocalFilesystemPath(stdout)).toBe(false)

  const json = JSON.parse(stdout) as Record<string, unknown>
  return {
    status: proc.status,
    stdout,
    stderr,
    json,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("@medical-spatial/core multi-process CLI", () => {
  it("persists an immutable volume in Process 1 and reads back identical RegularGrid, SHA-256, and bytes in Process 2", () => {
    const root = makeTempDir("ms-cli-persist-")
    const wsDir = join(root, "workspace")
    const outPath = join(root, "readback.int16.bin")
    const phantom = writePhantomFiles(root, "phantom-p1", 0)

    // Process 1: init workspace
    const initRes = invokeCli([
      "init",
      "--workspace",
      wsDir,
      "--workspace-id",
      "ws-cli-m1",
      "--project",
      "proj-liver",
      "--project-name",
      "Liver Study",
    ])
    expect(initRes.status).toBe(0)
    expect(initRes.json.ok).toBe(true)
    const initData = initRes.json.data as {
      workspace: { sqlite: { foreignKeysEnabled: boolean; journalMode: string; synchronousMode: string } }
    }
    expect(initData.workspace.sqlite.foreignKeysEnabled).toBe(true)
    expect(initData.workspace.sqlite.journalMode).toBe("wal")
    expect(initData.workspace.sqlite.synchronousMode).toBe("FULL")

    // Process 2: put-volume (exits immediately after commit)
    const putRes = invokeCli([
      "put-volume",
      "--workspace",
      wsDir,
      "--project",
      "proj-liver",
      "--artifact-id",
      "vol-ct-001",
      "--name",
      "Anisotropic Phantom CT",
      "--actor",
      "cli-researcher",
      "--idempotency-key",
      "cli-key-001",
      "--grid",
      phantom.gridPath,
      "--data",
      phantom.dataPath,
      "--expected-sha256",
      phantom.sha256,
    ])
    expect(putRes.status).toBe(0)
    expect(putRes.json.ok).toBe(true)
    const putData = putRes.json.data as {
      receipt: { operationId: string; artifactRef: { id: string; revision: number } }
      revision: { contentSha256: string; assets: Array<{ sha256: string; assetId: string }> }
    }
    expect(putData.receipt.artifactRef).toEqual({ id: "vol-ct-001", revision: 1 })
    expect(putData.revision.assets[0].sha256).toBe(phantom.sha256)

    // Process 3 (completely fresh Node process): get-revision
    const getRes = invokeCli([
      "get-revision",
      "--workspace",
      wsDir,
      "--ref",
      "vol-ct-001@1",
    ])
    expect(getRes.status).toBe(0)
    expect(getRes.json.ok).toBe(true)
    const rev = getRes.json.data as {
      id: string
      revision: number
      contentSha256: string
      payload: { grid: RegularGrid }
      assets: Array<{ sha256: string; byteLength: number }>
    }
    expect(rev.id).toBe("vol-ct-001")
    expect(rev.revision).toBe(1)
    expect(rev.contentSha256).toBe(putData.revision.contentSha256)
    expect(rev.payload.grid).toEqual(phantom.grid)
    expect(rev.assets[0].sha256).toBe(phantom.sha256)

    // Process 4 (completely fresh Node process): read-asset to disk & verify byte-for-byte identity
    const readRes = invokeCli([
      "read-asset",
      "--workspace",
      wsDir,
      "--ref",
      "vol-ct-001@1",
      "--out",
      outPath,
    ])
    expect(readRes.status).toBe(0)
    expect(readRes.json.ok).toBe(true)
    expect((readRes.json.data as { verifiedSha256: string }).verifiedSha256).toBe(
      phantom.sha256,
    )
    const readBackBytes = readFileSync(outPath)
    expect(sha256Bytes(readBackBytes)).toBe(phantom.sha256)
    expect(Buffer.compare(readBackBytes, Buffer.from(phantom.bytes))).toBe(0)

    // Process 5: verify & events
    const verifyRes = invokeCli(["verify", "--workspace", wsDir])
    expect(verifyRes.status).toBe(0)
    expect(verifyRes.json.ok).toBe(true)

    const eventsRes = invokeCli(["events", "--workspace", wsDir, "--project", "proj-liver"])
    expect(eventsRes.status).toBe(0)
    const events = (eventsRes.json.data as { events: Array<{ sequence: number }> }).events
    expect(events).toHaveLength(1)
    expect(events[0].sequence).toBe(1)
  }, 30_000)

  it("verifies crash faults, ENOSPC, digest mismatch, idempotent retry, GC, and CORRUPT_ASSET across separate CLI processes", () => {
    const root = makeTempDir("ms-cli-faults-")
    const wsDir = join(root, "workspace")
    const baseVol = writePhantomFiles(root, "base", 0)
    const stageVol = writePhantomFiles(root, "stage", 10)
    const renameVol = writePhantomFiles(root, "rename", 20)
    const commitVol = writePhantomFiles(root, "commit", 30)
    const enospcVol = writePhantomFiles(root, "enospc", 40)

    expect(invokeCli(["init", "--workspace", wsDir, "--project", "p1"]).status).toBe(0)

    // Commit baseline volume
    expect(
      invokeCli([
        "put-volume",
        "--workspace",
        wsDir,
        "--project",
        "p1",
        "--artifact-id",
        "vol-base",
        "--idempotency-key",
        "k-base",
        "--grid",
        baseVol.gridPath,
        "--data",
        baseVol.dataPath,
      ]).status,
    ).toBe(0)

    // Fault 1: after_stage -> non-zero exit, 0 visible revision, GC cleans stale staging
    const f1 = invokeCli([
      "put-volume",
      "--workspace",
      wsDir,
      "--project",
      "p1",
      "--artifact-id",
      "vol-f1",
      "--idempotency-key",
      "k-f1",
      "--grid",
      stageVol.gridPath,
      "--data",
      stageVol.dataPath,
      "--fault",
      "after_stage",
    ])
    expect(f1.status).toBe(10)
    expect(f1.json.ok).toBe(false)
    expect(
      invokeCli(["get-revision", "--workspace", wsDir, "--ref", "vol-f1@1"]).status,
    ).toBe(3)
    const gc1 = invokeCli(["gc", "--workspace", wsDir, "--staging-max-age-ms", "0"])
    expect(gc1.status).toBe(0)
    expect((gc1.json.data as { stagingRemovedCount: number }).stagingRemovedCount).toBe(1)

    // Fault 2: after_rename -> non-zero exit, 0 visible revision, GC cleans orphan asset
    const f2 = invokeCli([
      "put-volume",
      "--workspace",
      wsDir,
      "--project",
      "p1",
      "--artifact-id",
      "vol-f2",
      "--idempotency-key",
      "k-f2",
      "--grid",
      renameVol.gridPath,
      "--data",
      renameVol.dataPath,
      "--fault",
      "after_rename",
    ])
    expect(f2.status).toBe(10)
    expect(
      invokeCli(["get-revision", "--workspace", wsDir, "--ref", "vol-f2@1"]).status,
    ).toBe(3)
    const gc2 = invokeCli(["gc", "--workspace", wsDir])
    expect(gc2.status).toBe(0)
    expect(
      (gc2.json.data as { orphanAssetsRemovedCount: number }).orphanAssetsRemovedCount,
    ).toBe(1)

    // Fault 3: after_commit -> non-zero exit, revision IS visible, same-key retry returns identical operationId
    const f3 = invokeCli([
      "put-volume",
      "--workspace",
      wsDir,
      "--project",
      "p1",
      "--artifact-id",
      "vol-f3",
      "--idempotency-key",
      "k-f3",
      "--grid",
      commitVol.gridPath,
      "--data",
      commitVol.dataPath,
      "--fault",
      "after_commit",
    ])
    expect(f3.status).toBe(10)
    const f3OpId = (
      (f3.json.error as { details?: { operationId?: string } }).details
        ?.operationId ?? ""
    )
    expect(f3OpId.length).toBeGreaterThan(0)

    const f3Get = invokeCli(["get-revision", "--workspace", wsDir, "--ref", "vol-f3@1"])
    expect(f3Get.status).toBe(0)

    const f3Retry = invokeCli([
      "put-volume",
      "--workspace",
      wsDir,
      "--project",
      "p1",
      "--artifact-id",
      "vol-f3",
      "--idempotency-key",
      "k-f3",
      "--grid",
      commitVol.gridPath,
      "--data",
      commitVol.dataPath,
    ])
    expect(f3Retry.status).toBe(0)
    const retryData = f3Retry.json.data as {
      replayed: boolean
      receipt: { operationId: string }
    }
    expect(retryData.replayed).toBe(true)
    expect(retryData.receipt.operationId).toBe(f3OpId)

    // Fault 4: ENOSPC -> exit 7 (LIMIT_EXCEEDED), vol-base untouched
    const f4 = invokeCli([
      "put-volume",
      "--workspace",
      wsDir,
      "--project",
      "p1",
      "--artifact-id",
      "vol-base",
      "--parent-revision",
      "1",
      "--idempotency-key",
      "k-f4",
      "--grid",
      enospcVol.gridPath,
      "--data",
      enospcVol.dataPath,
      "--fault",
      "enospc",
    ])
    expect(f4.status).toBe(7)
    expect((f4.json.error as { code: string }).code).toBe("LIMIT_EXCEEDED")
    expect(
      invokeCli(["get-revision", "--workspace", wsDir, "--ref", "vol-base@2"]).status,
    ).toBe(3)

    // Fault 5: SHA-256 mismatch -> exit 4 (CORRUPT_ASSET), vol-base untouched
    const f5 = invokeCli([
      "put-volume",
      "--workspace",
      wsDir,
      "--project",
      "p1",
      "--artifact-id",
      "vol-base",
      "--parent-revision",
      "1",
      "--idempotency-key",
      "k-f5",
      "--grid",
      enospcVol.gridPath,
      "--data",
      enospcVol.dataPath,
      "--expected-sha256",
      "0".repeat(64),
    ])
    expect(f5.status).toBe(4)
    expect((f5.json.error as { code: string }).code).toBe("CORRUPT_ASSET")

    // Missing referenced asset -> read-asset & verify both fail explicitly with exit code 4 (CORRUPT_ASSET)
    unlinkSync(assetDiskPath(wsDir, baseVol.sha256))
    const missingRead = invokeCli([
      "read-asset",
      "--workspace",
      wsDir,
      "--ref",
      "vol-base@1",
    ])
    expect(missingRead.status).toBe(4)
    expect((missingRead.json.error as { code: string }).code).toBe("CORRUPT_ASSET")

    const verifyMissing = invokeCli(["verify", "--workspace", wsDir])
    expect(verifyMissing.status).toBe(4)
    expect(verifyMissing.json.ok).toBe(false)
    expect(
      (verifyMissing.json.data as { missingAssetCount: number }).missingAssetCount,
    ).toBe(1)

    // Tamper 1 byte in committed vol-f3 asset -> read-asset & verify both fail explicitly with CORRUPT_ASSET (exit 4)
    const f3Path = assetDiskPath(wsDir, commitVol.sha256)
    const tampered = Buffer.from(readFileSync(f3Path))
    tampered[0] = tampered[0] ^ 0xff
    writeFileSync(f3Path, tampered)

    const tamperRead = invokeCli([
      "read-asset",
      "--workspace",
      wsDir,
      "--ref",
      "vol-f3@1",
    ])
    expect(tamperRead.status).toBe(4)
    expect((tamperRead.json.error as { code: string }).code).toBe("CORRUPT_ASSET")

    const verifyTamper = invokeCli(["verify", "--workspace", wsDir])
    expect(verifyTamper.status).toBe(4)
    expect(
      (verifyTamper.json.data as { corruptAssetCount: number }).corruptAssetCount,
    ).toBe(1)
  }, 30_000)
})

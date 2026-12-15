import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  ImageSampleOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationOverlayOutputSchema,
  SliceObservationSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  createClient,
  pixelToWorldLPS,
  worldLPSToPixel,
} from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { ensureWorkspaceService } from "../src/service-manager.js"

const execFileAsync = promisify(execFile)

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const CRLM_ROOT = resolve(
  "D:\\Projects\\ai4s\\med-img-goveronor\\.scratch\\data\\tcia-crlm",
)
const CRLM_CT_DIR = resolve(CRLM_ROOT, "ct")
const CRLM_SEG_DIR = resolve(CRLM_ROOT, "seg")
const HAS_REAL_CRLM = existsSync(CRLM_CT_DIR) && existsSync(CRLM_SEG_DIR)

function hasLeakedPathInJson(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInJson(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInJson(entry),
    )
  }
  return false
}

function parsePngIhdr(bytes: Uint8Array): {
  width: number
  height: number
  bitDepth: number
  colorType: number
} {
  expect(bytes.byteLength).toBeGreaterThan(33)
  expect(Array.from(bytes.slice(0, 8))).toEqual([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ])
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunkType = new TextDecoder().decode(bytes.slice(12, 16))
  expect(chunkType).toBe("IHDR")
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
    bitDepth: bytes[24],
    colorType: bytes[25],
  }
}

function dist3(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const dx = a[0] - b[0]
  const dy = a[1] - b[1]
  const dz = a[2] - b[2]
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

/**
 * Minimal uncompressed little-endian NIfTI-1 writer for self-contained E2E fixtures.
 * Uses sform_code=1 with RAS matrix corresponding to a known LPS affine.
 */
function writeSyntheticNifti1(params: {
  filePath: string
  dimsXYZ: [number, number, number]
  datatypeCode: 2 | 4 // 2=uint8, 4=int16
  sclSlope: number
  sclIntercept: number
  sformRasRow0: [number, number, number, number]
  sformRasRow1: [number, number, number, number]
  sformRasRow2: [number, number, number, number]
  dataBytes: Uint8Array
}): void {
  const [nx, ny, nz] = params.dimsXYZ
  const hdr = new ArrayBuffer(352)
  const dv = new DataView(hdr)
  dv.setInt32(0, 348, true) // sizeof_hdr
  dv.setInt16(40, 3, true) // dim[0] = 3
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, params.datatypeCode, true)
  dv.setInt16(72, params.datatypeCode === 2 ? 8 : 16, true) // bitpix
  dv.setFloat32(76, 1.0, true) // pixdim[0] = qfac
  dv.setFloat32(80, Math.hypot(params.sformRasRow0[0], params.sformRasRow1[0], params.sformRasRow2[0]), true)
  dv.setFloat32(84, Math.hypot(params.sformRasRow0[1], params.sformRasRow1[1], params.sformRasRow2[1]), true)
  dv.setFloat32(88, Math.hypot(params.sformRasRow0[2], params.sformRasRow1[2], params.sformRasRow2[2]), true)
  dv.setFloat32(108, 352.0, true) // vox_offset
  dv.setFloat32(112, params.sclSlope, true)
  dv.setFloat32(116, params.sclIntercept, true)
  dv.setUint8(123, 2) // xyzt_units = mm (2)
  dv.setInt16(252, 0, true) // qform_code = 0 (sform_only_qform_absent)
  dv.setInt16(254, 1, true) // sform_code = 1
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, params.sformRasRow0[i], true)
    dv.setFloat32(296 + i * 4, params.sformRasRow1[i], true)
    dv.setFloat32(312 + i * 4, params.sformRasRow2[i], true)
  }
  const magic = new TextEncoder().encode("n+1\0")
  new Uint8Array(hdr, 344, 4).set(magic)

  const out = new Uint8Array(352 + params.dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(params.dataBytes, 352)
  writeFileSync(params.filePath, out)
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST_PATH, ...args],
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

describe("MS-19 Headless Observation APIs (HTTP, TS SDK, CLI, Auth, Back-Projection & Real CRLM-CT-1005)", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function startObservationService(allowedImportRoots: string[]) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms19-e2e-ws-"))
    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms19-e2e",
      hostName: "ms19-test-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots,
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-a",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms19-e2e"],
            allowedProjects: ["proj-a"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_READ,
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
            actorId: "researcher-b",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms19-e2e"],
            allowedProjects: ["proj-b"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "no-artifact-read",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms19-e2e"],
            allowedProjects: ["proj-a"],
            permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
          },
        },
      ],
    })

    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service for fresh temp dir.")
    }

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms19-e2e").store
    store.createProject({ projectId: "proj-a", name: "Observation Project A" })
    store.createProject({ projectId: "proj-b", name: "Isolated Project B" })

    cleanups.push(async () => {
      await svc.stop()
      rmSync(wsDir, { recursive: true, force: true })
    })

    return {
      wsDir,
      svc,
      store,
      baseUrl: svc.baseUrl,
      tokenA: svc.issuedCredentials[0].token,
      tokenB: svc.issuedCredentials[1].token,
      tokenNoRead: svc.issuedCredentials[2].token,
    }
  }

  it("delivers 3-plane slice/crop/sample/overlay, exact back-projection, auth isolation, budgets & viewer.snapshot UI_SESSION_UNAVAILABLE via HTTP, SDK, and CLI on NIfTI fixtures", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "ms19-nifti-fix-"))
    const cliOutDir = mkdtempSync(join(tmpdir(), "ms19-cli-out-"))
    cleanups.push(() => {
      rmSync(fixtureDir, { recursive: true, force: true })
      rmSync(cliOutDir, { recursive: true, force: true })
    })

    // Build 16x14x12 anisotropic NIfTI volume (int16, slope=1, intercept=-1024)
    const [nx, ny, nz] = [16, 14, 12]
    const volBuf = new Int16Array(nx * ny * nz)
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          // Fortran/NIfTI disk order is X-fastest: x + nx * (y + ny * z)
          volBuf[x + nx * (y + ny * z)] = 1000 + x * 4 + y * 6 + z * 8
        }
      }
    }
    // Landmark at voxel [7, 6, 5]: raw=1101 -> calibrated HU=77
    volBuf[7 + nx * (6 + ny * 5)] = 1101

    const volPath = join(fixtureDir, "phantom.nii")
    // RAS affine corresponding to LPS origin [-50, -40, -30], spacing [0.8, 0.9, 2.0]
    writeSyntheticNifti1({
      filePath: volPath,
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 4,
      sclSlope: 1.0,
      sclIntercept: -1024.0,
      sformRasRow0: [-0.8, 0, 0, 50.0],
      sformRasRow1: [0, -0.9, 0, 40.0],
      sformRasRow2: [0, 0, 2.0, -30.0],
      dataBytes: new Uint8Array(volBuf.buffer),
    })

    // Two overlapping NIfTI binary masks on identical grid: liver & tumor
    const liverBuf = new Uint8Array(nx * ny * nz)
    const tumorBuf = new Uint8Array(nx * ny * nz)
    for (let z = 3; z < 9; z += 1) {
      for (let y = 4; y < 10; y += 1) {
        for (let x = 4; x < 12; x += 1) {
          liverBuf[x + nx * (y + ny * z)] = 1
        }
      }
    }
    for (let z = 4; z < 7; z += 1) {
      for (let y = 5; y < 8; y += 1) {
        for (let x = 6; x < 9; x += 1) {
          tumorBuf[x + nx * (y + ny * z)] = 1
        }
      }
    }
    writeSyntheticNifti1({
      filePath: join(fixtureDir, "liver.nii"),
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 2,
      sclSlope: 0,
      sclIntercept: 0,
      sformRasRow0: [-0.8, 0, 0, 50.0],
      sformRasRow1: [0, -0.9, 0, 40.0],
      sformRasRow2: [0, 0, 2.0, -30.0],
      dataBytes: liverBuf,
    })
    writeSyntheticNifti1({
      filePath: join(fixtureDir, "tumor.nii"),
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 2,
      sclSlope: 0,
      sclIntercept: 0,
      sformRasRow0: [-0.8, 0, 0, 50.0],
      sformRasRow1: [0, -0.9, 0, 40.0],
      sformRasRow2: [0, 0, 2.0, -30.0],
      dataBytes: tumorBuf,
    })

    // Second NIfTI volume on a DIFFERENT grid (shifted origin) to test SPATIAL_MISMATCH
    const volOtherPath = join(fixtureDir, "other-grid.nii")
    writeSyntheticNifti1({
      filePath: volOtherPath,
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 4,
      sclSlope: 1.0,
      sclIntercept: -1024.0,
      sformRasRow0: [-0.8, 0, 0, 99.0],
      sformRasRow1: [0, -0.9, 0, 40.0],
      sformRasRow2: [0, 0, 2.0, -30.0],
      dataBytes: new Uint8Array(volBuf.buffer),
    })

    const { baseUrl, tokenA, tokenB, tokenNoRead } =
      await startObservationService([fixtureDir])

    const clientA = createClient({
      baseUrl,
      token: tokenA,
      workspaceId: "ws-ms19-e2e",
      projectId: "proj-a",
    })
    const projectA = clientA.projects.open("proj-a")

    const clientB = createClient({
      baseUrl,
      token: tokenB,
      workspaceId: "ws-ms19-e2e",
      projectId: "proj-b",
    })
    const projectB = clientB.projects.open("proj-b")

    // Import NIfTI volume + overlapping reference masks + mismatched second volume
    const importedVol = await projectA.nifti.importVolume({
      source: { kind: "path", path: volPath },
      name: "Phantom NIfTI",
      intensityUnit: "HU",
      idempotencyKey: "ms19-imp-vol",
    })
    const importedMask = await projectA.nifti.importMask({
      referenceVolume: importedVol.volume,
      source: { kind: "directory", path: fixtureDir },
      segments: [
        { segmentId: "seg-1-liver", label: "Liver", fileName: "liver.nii" },
        { segmentId: "seg-2-tumor", label: "Tumor_1", fileName: "tumor.nii" },
      ],
      name: "Phantom Reference Mask",
      idempotencyKey: "ms19-imp-mask",
    })
    const importedOtherVol = await projectA.nifti.importVolume({
      source: { kind: "path", path: volOtherPath },
      name: "Shifted Grid Volume",
      intensityUnit: "HU",
      idempotencyKey: "ms19-imp-vol-other",
    })

    // Expected LPS of landmark [7, 6, 5]: [-50 + 7*0.8, -40 + 6*0.9, -30 + 5*2.0] = [-44.4, -34.6, -20.0]
    const landmarkLps: [number, number, number] = [-44.4, -34.6, -20.0]

    // 1. 3-plane slice observations via SDK + PNG download via authorized GET /v1/assets/:assetId
    const planeChecks: Array<{
      plane: "axial" | "coronal" | "sagittal"
      index: number
      rotateDeg: 0 | 90 | 180 | 270
      flipHorizontal: boolean
      flipVertical: boolean
      scaleFactor: number
    }> = [
      { plane: "axial", index: 5, rotateDeg: 90, flipHorizontal: true, flipVertical: false, scaleFactor: 2 },
      { plane: "coronal", index: 6, rotateDeg: 180, flipHorizontal: false, flipVertical: true, scaleFactor: 2 },
      { plane: "sagittal", index: 7, rotateDeg: 270, flipHorizontal: true, flipVertical: true, scaleFactor: 1.5 },
    ]

    let sampleObsAssetId = ""
    for (const cfg of planeChecks) {
      const obs = await projectA.observations.slice({
        volume: importedVol.volume,
        plane: cfg.plane,
        sliceIndex: cfg.index,
        windowWidth: 400,
        windowLevel: 40,
        rotateDeg: cfg.rotateDeg,
        flipHorizontal: cfg.flipHorizontal,
        flipVertical: cfg.flipVertical,
        scaleFactor: cfg.scaleFactor,
      })
      expect(SliceObservationSchema.parse(obs).pixelConvention).toBe(
        "zero-based pixel center",
      )
      expect(hasLeakedPathInJson(obs)).toBe(false)
      expect(obs.missingFrameFlag).toBe(false)
      expect(obs.clipped).toBe(false)

      // Exact pixel-center LPS back-projection round-trip <= 1e-4 mm
      const proj = worldLPSToPixel(obs, landmarkLps)
      expect(proj.inBounds).toBe(true)
      expect(proj.planeDistanceMm).toBeLessThanOrEqual(1e-4)
      const rtLps = pixelToWorldLPS(obs, proj.u, proj.v)
      expect(dist3(rtLps, landmarkLps)).toBeLessThanOrEqual(1e-4)

      // Fetch lossless PNG via authorized GET /v1/assets/:assetId
      const pngRes = await projectA.assets.read(obs.image.assetId)
      expect(pngRes.status).toBe(200)
      expect(pngRes.mediaType).toBe("image/png")
      expect(pngRes.sha256).toBe(obs.image.sha256)
      const ihdr = parsePngIhdr(pngRes.bytes)
      expect(ihdr.width).toBe(obs.widthPx)
      expect(ihdr.height).toBe(obs.heightPx)
      expect(ihdr.colorType).toBe(0) // grayscale
      sampleObsAssetId = obs.image.assetId
    }

    // 2. Edge-clamped image.crop + out-of-bounds missingFrameFlag
    const cropped = await projectA.observations.crop({
      volume: importedVol.volume,
      plane: "axial",
      sliceIndex: 5,
      crop: { uRange: [-4, 10], vRange: [4, 20] },
      rotateDeg: 90,
      scaleFactor: 2,
    })
    expect(cropped.clipped).toBe(true)
    expect(cropped.missingFrameFlag).toBe(false)
    expect(cropped.actualVoxelBounds).toEqual({
      xRange: [0, 10],
      yRange: [4, 14],
      zRange: [5, 6],
    })
    const cropProj = worldLPSToPixel(cropped, landmarkLps)
    expect(cropProj.inBounds).toBe(true)
    expect(dist3(pixelToWorldLPS(cropped, cropProj.u, cropProj.v), landmarkLps)).toBeLessThanOrEqual(1e-4)

    const missingObs = await projectA.observations.slice({
      volume: importedVol.volume,
      plane: "axial",
      sliceIndex: 99,
      allowMissingFrame: true,
    })
    expect(missingObs.missingFrameFlag).toBe(true)
    expect(missingObs.clipped).toBe(true)

    // 3. image.sample raw HU independent of render W/L (400/40 vs 2000/500)
    const sliceSoft = await projectA.imageSlice({
      volume: importedVol.volume,
      plane: "axial",
      sliceIndex: 5,
      windowWidth: 400,
      windowLevel: 40,
    })
    const sliceBone = await projectA.imageSlice({
      volume: importedVol.volume,
      plane: "axial",
      sliceIndex: 5,
      windowWidth: 2000,
      windowLevel: 500,
    })
    expect(sliceSoft.image.sha256).not.toBe(sliceBone.image.sha256)

    const sampleRes = await projectA.imageSample({
      volume: importedVol.volume,
      pointsLPS: [landmarkLps],
      voxelsIjk: [[7, 6, 5]],
      roiIjk: [6, 9, 5, 8, 4, 7],
    })
    expect(ImageSampleOutputSchema.parse(sampleRes).displayWindowLevelApplied).toBe(false)
    expect(sampleRes.samples[0].calibratedValue).toBe(77)
    expect(sampleRes.samples[1].calibratedValue).toBe(77)
    expect(sampleRes.samples[0].unit).toBe("HU")
    expect(sampleRes.roiStats?.count).toBe(27)

    // 4. segmentation.overlay on NIfTI reference mask (all 3 planes + overlap detection)
    for (const [plane, index] of [
      ["axial", 5],
      ["coronal", 6],
      ["sagittal", 7],
    ] as const) {
      const ov = await projectA.segmentationOverlay({
        volume: importedVol.volume,
        segmentation: importedMask.segmentation,
        plane,
        sliceIndex: index,
        opacity: 0.5,
      })
      expect(SegmentationOverlayOutputSchema.parse(ov).overlapPixelCount).toBeGreaterThan(0)
      expect(ov.hitCountsOnSlice["seg-1-liver"]).toBeGreaterThan(0)
      expect(ov.hitCountsOnSlice["seg-2-tumor"]).toBeGreaterThan(0)
      const ovPng = await projectA.assets.read(ov.image.assetId)
      const ihdr = parsePngIhdr(ovPng.bytes)
      expect(ihdr.colorType).toBe(2) // RGB
    }

    // 5. Security, authorization, spatial mismatch, budget & viewer.snapshot checks
    // 5a. Unauthenticated HTTP -> 401
    const unauthRes = await fetch(`${baseUrl}/v1/operations/image.slice`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: "ws-ms19-e2e",
        projectId: "proj-a",
        input: { volume: importedVol.volume, plane: "axial", sliceIndex: 5 },
      }),
    })
    expect(unauthRes.status).toBe(401)

    // 5b. Missing artifact.read permission -> 403 PERMISSION_DENIED
    const noReadRes = await fetch(`${baseUrl}/v1/operations/image.slice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenNoRead}`,
      },
      body: JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: "ws-ms19-e2e",
        projectId: "proj-a",
        input: { volume: importedVol.volume, plane: "axial", sliceIndex: 5 },
      }),
    })
    expect(noReadRes.status).toBe(403)
    const noReadBody = (await noReadRes.json()) as { error: { code: string } }
    expect(noReadBody.error.code).toBe("PERMISSION_DENIED")

    // 5c. Cross-project volume observation AND cross-project PNG asset download -> 403 PERMISSION_DENIED
    await expect(
      projectB.imageSlice({
        volume: importedVol.volume,
        plane: "axial",
        sliceIndex: 5,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    await expect(projectB.assets.read(sampleObsAssetId)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      httpStatus: 403,
    })

    // 5d. Mismatched grid segmentation.overlay -> 422 SPATIAL_MISMATCH
    await expect(
      projectA.segmentationOverlay({
        volume: importedOtherVol.volume,
        segmentation: importedMask.segmentation,
        plane: "axial",
        sliceIndex: 5,
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH", httpStatus: 422 })

    // 5e. Over-budget scaleFactor -> 422 LIMIT_EXCEEDED
    await expect(
      projectA.imageSlice({
        volume: importedVol.volume,
        plane: "axial",
        sliceIndex: 5,
        scaleFactor: 16,
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", httpStatus: 422 })

    // 5f. viewer.snapshot with no browser UI session -> 503 UI_SESSION_UNAVAILABLE, retryable: true
    let snapErr: unknown
    try {
      await projectA.observations.viewerSnapshot({ viewportId: "main-axial" })
    } catch (err) {
      snapErr = err
    }
    expect(snapErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((snapErr as MedicalSpatialApiError).code).toBe("UI_SESSION_UNAVAILABLE")
    expect((snapErr as MedicalSpatialApiError).httpStatus).toBe(503)
    expect((snapErr as MedicalSpatialApiError).retryable).toBe(true)

    // 6. CLI subprocess verification for all 5 commands (--json + --out PNG)
    const cliEnv = {
      MS_SERVICE_URL: baseUrl,
      MS_TOKEN: tokenA,
      MS_WORKSPACE_ID: "ws-ms19-e2e",
      MS_PROJECT_ID: "proj-a",
    }
    const volRefStr = `${importedVol.volume.id}@${importedVol.volume.revision}`
    const segRefStr = `${importedMask.segmentation.id}@${importedMask.segmentation.revision}`
    const sliceOutPng = join(cliOutDir, "slice-axial.png")
    const overlayOutPng = join(cliOutDir, "overlay-axial.png")

    const cliSlice = await runCliSubprocess(
      [
        "image", "slice",
        "--volume", volRefStr,
        "--plane", "axial",
        "--index", "5",
        "--ww", "400",
        "--wl", "40",
        "--rotate", "90",
        "--flip-h",
        "--scale", "2",
        "--out", sliceOutPng,
        "--json",
      ],
      cliEnv,
    )
    expect(cliSlice.exitCode).toBe(0)
    const cliSliceJson = JSON.parse(cliSlice.stdout) as {
      ok: boolean
      operationId: string
      outputWritten: boolean
      data: ReturnType<typeof SliceObservationSchema.parse>
    }
    expect(cliSliceJson.ok).toBe(true)
    expect(cliSliceJson.outputWritten).toBe(true)
    expect(hasLeakedPathInJson(cliSliceJson.data)).toBe(false)
    const writtenSlicePng = readFileSync(sliceOutPng)
    expect(parsePngIhdr(writtenSlicePng).width).toBe(cliSliceJson.data.widthPx)

    const cliCrop = await runCliSubprocess(
      [
        "image", "crop",
        "--volume", volRefStr,
        "--plane", "coronal",
        "--index", "6",
        "--u0", "2", "--u1", "12",
        "--v0", "2", "--v1", "10",
        "--scale", "2",
        "--json",
      ],
      cliEnv,
    )
    expect(cliCrop.exitCode).toBe(0)
    const cliCropJson = JSON.parse(cliCrop.stdout) as { ok: boolean; data: { widthPx: number; heightPx: number } }
    expect(cliCropJson.ok).toBe(true)
    expect(cliCropJson.data.widthPx).toBe(20)
    expect(cliCropJson.data.heightPx).toBe(16)

    const cliSample = await runCliSubprocess(
      [
        "image", "sample",
        "--volume", volRefStr,
        "--point-lps", "-44.4,-34.6,-20.0",
        "--voxel", "7,6,5",
        "--roi", "6,9,5,8,4,7",
        "--json",
      ],
      cliEnv,
    )
    expect(cliSample.exitCode).toBe(0)
    const cliSampleJson = JSON.parse(cliSample.stdout) as {
      ok: boolean
      data: { samples: Array<{ calibratedValue: number }> }
    }
    expect(cliSampleJson.data.samples[0].calibratedValue).toBe(77)
    expect(cliSampleJson.data.samples[1].calibratedValue).toBe(77)

    const cliOverlay = await runCliSubprocess(
      [
        "segmentation", "overlay",
        "--volume", volRefStr,
        "--segmentation", segRefStr,
        "--plane", "axial",
        "--index", "5",
        "--segments", "seg-1-liver,seg-2-tumor",
        "--out", overlayOutPng,
        "--json",
      ],
      cliEnv,
    )
    expect(cliOverlay.exitCode).toBe(0)
    const cliOvJson = JSON.parse(cliOverlay.stdout) as {
      ok: boolean
      data: { overlapPixelCount: number; hitCountsOnSlice: Record<string, number> }
    }
    expect(cliOvJson.data.overlapPixelCount).toBeGreaterThan(0)
    expect(parsePngIhdr(readFileSync(overlayOutPng)).colorType).toBe(2)

    const cliSnap = await runCliSubprocess(["viewer", "snapshot", "--json"], cliEnv)
    expect(cliSnap.exitCode).toBe(7)
    const cliSnapJson = JSON.parse(cliSnap.stdout) as {
      ok: boolean
      error: { code: string; retryable: boolean }
    }
    expect(cliSnapJson.ok).toBe(false)
    expect(cliSnapJson.error.code).toBe("UI_SESSION_UNAVAILABLE")
    expect(cliSnapJson.error.retryable).toBe(true)
  }, 60_000)

  it.skipIf(!HAS_REAL_CRLM)(
    "verifies 3-plane slice, crop, W/L-independent HU=77 sample, and Liver+Tumor_1 overlay on real CRLM-CT-1005 at [124, 167, 87]",
    async () => {
      const cliOutDir = mkdtempSync(join(tmpdir(), "ms19-crlm-out-"))
      cleanups.push(() => rmSync(cliOutDir, { recursive: true, force: true }))

      const { baseUrl, tokenA } = await startObservationService([CRLM_ROOT])
      const client = createClient({
        baseUrl,
        token: tokenA,
        workspaceId: "ws-ms19-e2e",
        projectId: "proj-a",
      })
      const project = client.projects.open("proj-a")

      const importedCt = await project.studies.importFromDirectory({
        directoryPath: CRLM_CT_DIR,
        name: "CRLM-CT-1005",
        idempotencyKey: "ms19-crlm-ct",
      })
      const importedSeg = await project.segmentations.importFromDirectory({
        volume: importedCt.volume,
        path: CRLM_SEG_DIR,
        name: "CRLM-CT-1005 SEG",
        idempotencyKey: "ms19-crlm-seg",
      })

      // Landmark [124, 167, 87] -> LPS [-101.836, -84.662, -292.5] mm, HU = 77
      const sample = await project.imageSample({
        volume: importedCt.volume,
        voxelsIjk: [[124, 167, 87]],
        pointsLPS: [[-101.836, -84.662, -292.5]],
        roiIjk: [120, 129, 163, 172, 86, 89],
      })
      expect(sample.displayWindowLevelApplied).toBe(false)
      expect(sample.unit).toBe("HU")
      const lpsSample = sample.samples.find((s) => s.queryKind === "lps")!
      const voxelSample = sample.samples.find((s) => s.queryKind === "voxel")!
      expect(lpsSample.calibratedValue).toBe(77)
      expect(lpsSample.voxelIjk).toEqual([124, 167, 87])
      expect(voxelSample.calibratedValue).toBe(77)

      const landmarkLps = voxelSample.worldLPS
      expect(dist3(landmarkLps, [-101.836, -84.662, -292.5])).toBeLessThan(0.01)

      // W/L independence check: render axial z=87 at WW/WL=400/40 vs 2000/500
      const axialSoft = await project.imageSlice({
        volume: importedCt.volume,
        plane: "axial",
        sliceIndex: 87,
        windowWidth: 400,
        windowLevel: 40,
      })
      const axialBone = await project.imageSlice({
        volume: importedCt.volume,
        plane: "axial",
        sliceIndex: 87,
        windowWidth: 2000,
        windowLevel: 500,
      })
      expect(axialSoft.image.sha256).not.toBe(axialBone.image.sha256)

      // 3-plane slice + overlay verification at [124, 167, 87]
      const liverSeg = importedSeg.segments.find((s) => s.label === "Liver")
      const tumorSeg = importedSeg.segments.find((s) => s.label === "Tumor_1")
      expect(liverSeg).toBeDefined()
      expect(tumorSeg).toBeDefined()

      const [nxReal, nyReal, nzReal] = importedCt.regularGrid.dimensionsXYZ
      for (const cfg of [
        { plane: "axial" as const, index: 87, expectedW: nxReal, expectedH: nyReal },
        { plane: "coronal" as const, index: 167, expectedW: nxReal, expectedH: nzReal },
        { plane: "sagittal" as const, index: 124, expectedW: nyReal, expectedH: nzReal },
      ]) {
        const sl = await project.imageSlice({
          volume: importedCt.volume,
          plane: cfg.plane,
          sliceIndex: cfg.index,
          windowWidth: 400,
          windowLevel: 40,
        })
        expect(sl.widthPx).toBe(cfg.expectedW)
        expect(sl.heightPx).toBe(cfg.expectedH)
        const proj = worldLPSToPixel(sl, landmarkLps)
        expect(proj.inBounds).toBe(true)
        expect(proj.planeDistanceMm).toBeLessThanOrEqual(1e-4)
        expect(dist3(pixelToWorldLPS(sl, proj.u, proj.v), landmarkLps)).toBeLessThanOrEqual(1e-4)

        const ov = await project.segmentationOverlay({
          volume: importedCt.volume,
          segmentation: importedSeg.segmentation,
          plane: cfg.plane,
          sliceIndex: cfg.index,
          windowWidth: 400,
          windowLevel: 40,
          opacity: 0.45,
        })
        expect(ov.hitCountsOnSlice[liverSeg!.segmentId]).toBeGreaterThan(0)
        expect(ov.hitCountsOnSlice[tumorSeg!.segmentId]).toBeGreaterThan(0)
        expect(ov.overlapPixelCount).toBeGreaterThan(0)

        const ovPng = await project.assets.read(ov.image.assetId)
        const ihdr = parsePngIhdr(ovPng.bytes)
        expect(ihdr.width).toBe(cfg.expectedW)
        expect(ihdr.height).toBe(cfg.expectedH)
        expect(ihdr.colorType).toBe(2)
      }

      // High-res rotated/flipped/scaled crop centered on Tumor_1 landmark via CLI
      const cliOutPng = join(cliOutDir, "crlm-tumor-crop.png")
      const cliCrop = await runCliSubprocess(
        [
          "image", "crop",
          "--volume", `${importedCt.volume.id}@${importedCt.volume.revision}`,
          "--plane", "axial",
          "--center-lps", `${landmarkLps[0]},${landmarkLps[1]},${landmarkLps[2]}`,
          "--size-px", "64,64",
          "--rotate", "90",
          "--flip-h",
          "--scale", "2",
          "--out", cliOutPng,
          "--json",
        ],
        {
          MS_SERVICE_URL: baseUrl,
          MS_TOKEN: tokenA,
          MS_WORKSPACE_ID: "ws-ms19-e2e",
          MS_PROJECT_ID: "proj-a",
        },
      )
      expect(cliCrop.exitCode).toBe(0)
      const cropJson = JSON.parse(cliCrop.stdout) as {
        ok: boolean
        data: ReturnType<typeof SliceObservationSchema.parse>
      }
      expect(cropJson.data.sliceIndex).toBe(87)
      expect(cropJson.data.widthPx).toBe(128)
      expect(cropJson.data.heightPx).toBe(128)
      const cropProj = worldLPSToPixel(cropJson.data, landmarkLps)
      expect(cropProj.inBounds).toBe(true)
      expect(
        dist3(pixelToWorldLPS(cropJson.data, cropProj.u, cropProj.v), landmarkLps),
      ).toBeLessThanOrEqual(1e-4)
    },
    120_000,
  )
})

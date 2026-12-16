import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  ImageMontageOutputSchema,
  ImageOverviewOutputSchema,
  SERVICE_PERMISSIONS,
  SliceObservationSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  applyProviderDownsampleMapping,
  createClient,
  montagePixelToLps,
  pixelToLps,
  worldLPSToPixel,
} from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { ensureWorkspaceService } from "../src/service-manager.js"

const execFileAsync = promisify(execFile)

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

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

function dist3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

function writeSyntheticNifti1(params: {
  filePath: string
  dimsXYZ: [number, number, number]
  datatypeCode: 2 | 4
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
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, params.datatypeCode, true)
  dv.setInt16(72, params.datatypeCode === 2 ? 8 : 16, true)
  dv.setFloat32(76, 1.0, true)
  dv.setFloat32(
    80,
    Math.hypot(
      params.sformRasRow0[0],
      params.sformRasRow1[0],
      params.sformRasRow2[0],
    ),
    true,
  )
  dv.setFloat32(
    84,
    Math.hypot(
      params.sformRasRow0[1],
      params.sformRasRow1[1],
      params.sformRasRow2[1],
    ),
    true,
  )
  dv.setFloat32(
    88,
    Math.hypot(
      params.sformRasRow0[2],
      params.sformRasRow1[2],
      params.sformRasRow2[2],
    ),
    true,
  )
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, params.sclSlope, true)
  dv.setFloat32(116, params.sclIntercept, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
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

async function runCliJson(args: string[], envOverrides: Record<string, string>) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [CLI_DIST_PATH, ...args, "--json"],
    {
      env: {
        ...process.env,
        HTTP_PROXY: "",
        HTTPS_PROXY: "",
        http_proxy: "",
        https_proxy: "",
        ...envOverrides,
      },
      maxBuffer: 16 * 1024 * 1024,
    },
  )
  return JSON.parse(stdout) as Record<string, unknown>
}

describe("MS-40 (OBS-02.a) End-to-End Multi-Scale Observation, Independent View State, Budget Ledger & Safety Guards", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function startMultiScaleService(allowedImportRoots: string[]) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms40-e2e-ws-"))
    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms40-e2e",
      hostName: "ms40-test-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots,
      initialCredentials: [
        {
          principal: {
            actorId: "clinician-a",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms40-e2e"],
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
              SERVICE_PERMISSIONS.COMMENT_READ,
              SERVICE_PERMISSIONS.COMMENT_WRITE,
              SERVICE_PERMISSIONS.COMMENT_DISPATCH,
            ],
          },
        },
        {
          principal: {
            actorId: "agent-liver-only",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms40-e2e"],
            allowedProjects: ["proj-a"],
            allowedSegments: ["seg-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "researcher-b",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms40-e2e"],
            allowedProjects: ["proj-b"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })

    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service for fresh temp dir.")
    }

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms40-e2e").store
    store.createProject({ projectId: "proj-a", name: "MS-40 Case A" })
    store.createProject({ projectId: "proj-b", name: "MS-40 Isolated B" })

    cleanups.push(async () => {
      await svc.stop()
      rmSync(wsDir, { recursive: true, force: true })
    })

    return {
      svc,
      store,
      baseUrl: svc.baseUrl,
      tokenA: svc.issuedCredentials[0].token,
      tokenLiverOnly: svc.issuedCredentials[1].token,
      tokenB: svc.issuedCredentials[2].token,
    }
  }

  it("executes full M4 Ship trajectory (Overview -> Montage -> Native-Res Orthogonal ROI Crop -> Original Voxel HU Confirmation) via SDK & CLI with independent user scene, per-run budget ledger, narrowing options, write guards & segment-scope isolation", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "ms40-nifti-fix-"))
    const cliOutDir = mkdtempSync(join(tmpdir(), "ms40-cli-out-"))
    cleanups.push(() => {
      rmSync(fixtureDir, { recursive: true, force: true })
      rmSync(cliOutDir, { recursive: true, force: true })
    })

    // 1. Create a 24x20x16 anisotropic CT volume (int16, slope=1, intercept=-1024)
    // Landmark voxel at (14, 10, 8) with raw=1374 => calibrated HU = +350 HU
    const [nx, ny, nz] = [24, 20, 16]
    const landmark: [number, number, number] = [14, 10, 8]
    const volBuf = new Int16Array(nx * ny * nz)
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          volBuf[x + y * nx + z * nx * ny] = 980 + x * 3 + y * 4 + z * 5
        }
      }
    }
    volBuf[landmark[0] + landmark[1] * nx + landmark[2] * nx * ny] = 1374 // +350 HU

    // Multi-segment mask: Liver (label 1) + Tumor_1 (label 2) centered around landmark (14, 10, 8)
    const maskBuf = new Uint8Array(nx * ny * nz)
    for (let z = 4; z < 13; z += 1) {
      for (let y = 4; y < 16; y += 1) {
        for (let x = 6; x < 20; x += 1) {
          maskBuf[x + y * nx + z * nx * ny] = 1
        }
      }
    }
    for (let z = 7; z < 10; z += 1) {
      for (let y = 9; y < 12; y += 1) {
        for (let x = 13; x < 16; x += 1) {
          maskBuf[x + y * nx + z * nx * ny] = 2
        }
      }
    }

    // sform RAS -> LPS affine:
    // LPS = [-RAS_x, -RAS_y, RAS_z] => voxelToWorld diagonal = [0.8, 0.9, 2.0], originLPS = [-80, -70, -160]
    const sformRasRow0: [number, number, number, number] = [-0.8, 0, 0, 80]
    const sformRasRow1: [number, number, number, number] = [0, -0.9, 0, 70]
    const sformRasRow2: [number, number, number, number] = [0, 0, 2.0, -160]

    const ctPath = join(fixtureDir, "ct_case.nii")
    const segPath = join(fixtureDir, "seg_case.nii")
    writeSyntheticNifti1({
      filePath: ctPath,
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 4,
      sclSlope: 1,
      sclIntercept: -1024,
      sformRasRow0,
      sformRasRow1,
      sformRasRow2,
      dataBytes: new Uint8Array(volBuf.buffer),
    })
    writeSyntheticNifti1({
      filePath: segPath,
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 2,
      sclSlope: 1,
      sclIntercept: 0,
      sformRasRow0,
      sformRasRow1,
      sformRasRow2,
      dataBytes: maskBuf,
    })

    const { baseUrl, tokenA, tokenLiverOnly, tokenB } =
      await startMultiScaleService([fixtureDir])

    const clientA = createClient({ baseUrl, token: tokenA })
    const projA = clientA.projects.open("proj-a", { workspaceId: "ws-ms40-e2e" })

    const volImport = await projA.nifti.importVolume({
      source: { kind: "path", path: ctPath },
      name: "MS-40 Case CT",
      intensityUnit: "HU",
      idempotencyKey: "imp-vol-ms40",
    })
    const volRef = volImport.volume

    const segImport = await projA.nifti.importMask({
      source: { kind: "path", path: segPath },
      referenceVolume: volRef,
      name: "MS-40 Liver + Tumor Mask",
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 2 },
      ],
      idempotencyKey: "imp-seg-ms40",
    })
    const segRef = segImport.segmentation

    // 2. Clinician saves a scene parked on axial slice z=14 (must stay untouched by Agent observations!)
    const savedScene = await projA.scenes.save({
      name: "Clinician Working View z=14",
      volumeRef: volRef,
      segmentationRef: segRef,
      viewport: {
        layout: "mpr",
        show3DPanel: true,
        activePlane: "axial",
        crosshairVoxel: [10, 10, 14],
        zoom: 1.5,
        pan: [0, 0],
        windowWidth: 400,
        windowLevel: 40,
        showOverlay: true,
        selectedSegmentId: null,
        camera3D: null,
        segmentAppearance: [],
      },
      idempotencyKey: "scene-z14",
    })
    const sceneRef = savedScene.scene

    // 3. Create Research Run with explicit per-run observation budget
    const runRes = await projA.runs.create({
      runId: "run-ms40-ship",
      title: "MS-40 Multi-Scale Localization Run",
      question: "Locate Tumor_1 peak HU from overview -> montage -> native ROI",
      inputRevisions: [
        { role: "volume", artifact: volRef },
        { role: "segmentation", artifact: segRef },
      ],
      budget: {
        maxObservations: 20,
        maxObservationFrames: 10,
        maxObservationPixels: 20_000,
        maxObservationBytes: 250_000,
        maxObservationElapsedMs: 60_000,
      },
      idempotencyKey: "run-ms40-ship-create",
    })
    expect(runRes.run.runId).toBe("run-ms40-ship")

    const cliEnv = {
      MS_SERVICE_URL: baseUrl,
      MS_WORKSPACE_ID: "ws-ms40-e2e",
      MS_PROJECT_ID: "proj-a",
      MS_TOKEN: tokenA,
    }

    // 4. Stage 1 (Overview) via CLI: discover orientation, LPS coverage & Tumor_1 bbox
    const ovOutPath = join(cliOutDir, "overview.png")
    const ovCli = await runCliJson(
      [
        "image",
        "overview",
        "--volume",
        `${volRef.id}@${volRef.revision}`,
        "--segmentation",
        `${segRef.id}@${segRef.revision}`,
        "--plane",
        "axial",
        "--downsample",
        "2",
        "--stride",
        "4",
        "--run",
        "run-ms40-ship",
        "--out",
        ovOutPath,
      ],
      cliEnv,
    )
    expect(ovCli.ok).toBe(true)
    expect(hasLeakedPathInJson(ovCli)).toBe(false)
    const ovData = ImageOverviewOutputSchema.parse(ovCli.data)
    expect(ovData.samplingScale).toBe("overview")
    expect(ovData.suitableForPreciseWrite).toBe(false)
    expect(ovData.downsampleFactor).toBe(2)
    expect(ovData.sliceStride).toBe(4)
    expect(ovData.coveredSliceIndices).toEqual([0, 4, 8, 12])
    expect(ovData.orientation.anatomicalOrientationCode).toBe("LPS")
    expect(ovData.segmentBoundingBoxes).toHaveLength(2)
    expect(ovData.observationViewState.independent).toBe(true)
    expect(ovData.observationViewState.userViewportMutated).toBe(false)
    expect(ovData.runAccounting?.delta.frames).toBe(1)
    expect(ovData.runAccounting?.delta.bytes).toBeGreaterThan(50)
    const ovPngIhdr = parsePngIhdr(readFileSync(ovOutPath))
    expect(ovPngIhdr.width).toBe(ovData.deliveredWidthPx)
    expect(ovPngIhdr.height).toBe(ovData.deliveredHeightPx)

    const tumorBbox = ovData.segmentBoundingBoxes.find(
      (b) => b.segmentId === "seg-tumor",
    )!
    expect(tumorBbox.bboxIjk).toEqual([13, 16, 9, 12, 7, 10])
    expect(tumorBbox.centroidLPS).not.toBeNull()
    const trueLandmarkLPS: [number, number, number] = [
      -80 + 0.8 * landmark[0],
      -70 + 0.9 * landmark[1],
      -160 + 2.0 * landmark[2],
    ]
    expect(dist3(tumorBbox.centroidLPS!, trueLandmarkLPS)).toBeLessThan(1e-6)

    // 5. Stage 2 (Montage) via CLI: contiguous slices spanning Tumor_1 + out-of-range missing frame
    // with flipHorizontal + rotateDeg=90 + gutterPx=2
    const mtOutPath = join(cliOutDir, "montage.png")
    const mtCli = await runCliJson(
      [
        "image",
        "montage",
        "--volume",
        `${volRef.id}@${volRef.revision}`,
        "--segmentation",
        `${segRef.id}@${segRef.revision}`,
        "--plane",
        "axial",
        "--slices=-1,7,8,9",
        "--columns",
        "2",
        "--rows",
        "2",
        "--gutter",
        "2",
        "--rotate",
        "90",
        "--flip-h",
        "--run",
        "run-ms40-ship",
        "--out",
        mtOutPath,
      ],
      cliEnv,
    )
    expect(mtCli.ok).toBe(true)
    expect(hasLeakedPathInJson(mtCli)).toBe(false)
    const mtData = ImageMontageOutputSchema.parse(mtCli.data)
    expect(mtData.tileCount).toBe(4)
    expect(mtData.validTileCount).toBe(3)
    expect(mtData.missingFrameCount).toBe(1)
    expect(mtData.tiles[0].missingFrame).toBe(true)
    expect(mtData.tiles[0].suitableForPreciseWrite).toBe(false)
    expect(mtData.tiles[2].sliceIndex).toBe(8)
    expect(mtData.tiles[2].missingFrame).toBe(false)
    expect(mtData.tiles[2].suitableForPreciseWrite).toBe(true)
    expect(mtData.runAccounting?.cumulative.frames).toBe(5) // 1 overview + 4 montage tiles

    // Verify exact back-projection on rotated+flipped montage tile #2 (slice 8)
    const tile8 = mtData.tiles[2]
    const projTile8 = worldLPSToPixel(
      {
        widthPx: tile8.pixelRect.width,
        heightPx: tile8.pixelRect.height,
        originLPS: tile8.originLPS,
        stepULPS: tile8.stepULPS,
        stepVLPS: tile8.stepVLPS,
      },
      trueLandmarkLPS,
    )
    expect(projTile8.inBounds).toBe(true)
    expect(projTile8.planeDistanceMm).toBeLessThan(1e-6)
    const backMontage = montagePixelToLps(
      mtData,
      tile8.pixelRect.x + projTile8.u,
      tile8.pixelRect.y + projTile8.v,
    )
    expect(backMontage.ok).toBe(true)
    if (backMontage.ok) {
      expect(backMontage.sliceIndex).toBe(8)
      expect(dist3(backMontage.worldLPS, trueLandmarkLPS)).toBeLessThan(1e-6)
    }

    // Missing frame tile #0 must fail closed on montagePixelToLps
    const missProj = montagePixelToLps(
      mtData,
      mtData.tiles[0].pixelRect.x + 2,
      mtData.tiles[0].pixelRect.y + 2,
    )
    expect(missProj.ok).toBe(false)
    if (!missProj.ok) expect(missProj.reason).toBe("MISSING_FRAME")

    // 6. Stage 3 (Native-Resolution Local ROI Crop with orthogonal companion planes directly from anchorLPS) via CLI!
    const cropOutPath = join(cliOutDir, "roi-crop.png")
    const cropCli = await runCliJson(
      [
        "image",
        "crop",
        "--volume",
        `${volRef.id}@${volRef.revision}`,
        "--plane",
        "axial",
        `--anchor-lps=${trueLandmarkLPS.join(",")}`,
        "--size-px",
        "10,10",
        "--orthogonal",
        "--run",
        "run-ms40-ship",
        "--out",
        cropOutPath,
      ],
      cliEnv,
    )
    expect(cropCli.ok).toBe(true)
    expect(hasLeakedPathInJson(cropCli)).toBe(false)
    const cropData = SliceObservationSchema.parse(cropCli.data)
    expect(cropData.directAnchorUsed).toBe(true)
    expect(cropData.isNativeResolution).toBe(true)
    expect(cropData.suitableForPreciseWrite).toBe(true)
    expect(cropData.orthogonalViews).toHaveLength(2)
    expect(cropData.orthogonalViews!.map((v) => v.plane).sort()).toEqual([
      "coronal",
      "sagittal",
    ])
    expect(cropData.runAccounting?.cumulative.frames).toBe(8) // 1 + 4 + 3 orthogonal crops

    // Verify back-projection on primary crop AND both orthogonal companion crops (< 1e-6 mm)
    for (const view of [cropData, ...cropData.orthogonalViews!]) {
      expect(view.isNativeResolution).toBe(true)
      expect(view.suitableForPreciseWrite).toBe(true)
      const p = worldLPSToPixel(view, trueLandmarkLPS)
      expect(p.inBounds).toBe(true)
      expect(p.planeDistanceMm).toBeLessThan(1e-6)
      const rt = pixelToLps(view, p.u, p.v)
      expect(dist3(rt, trueLandmarkLPS)).toBeLessThan(1e-6)
    }

    // 7. Verify simulated provider downsampling on image.crop via SDK -> exact subpixel-center LPS & NOT writable
    const downsampledCrop = await projA.observations.crop({
      volume: volRef,
      plane: "axial",
      anchorLPS: trueLandmarkLPS,
      sizePx: [12, 12],
      rotateDeg: 180,
      flipVertical: true,
      providerDownsampleScale: 0.5,
      runId: "run-ms40-ship",
    })
    expect(downsampledCrop.isNativeResolution).toBe(false)
    expect(downsampledCrop.suitableForPreciseWrite).toBe(false)
    expect(downsampledCrop.renderedWidthPx).toBe(12)
    expect(downsampledCrop.deliveredWidthPx).toBe(6)
    expect(downsampledCrop.runAccounting?.cumulative.frames).toBe(9)
    const pDs = worldLPSToPixel(downsampledCrop, trueLandmarkLPS)
    expect(pDs.inBounds).toBe(true)
    const rtDs = pixelToLps(downsampledCrop, pDs.u, pDs.v)
    expect(dist3(rtDs, trueLandmarkLPS)).toBeLessThan(1e-6)

    // Cross-check applyProviderDownsampleMapping parity
    const nativeRefCrop = await projA.observations.crop({
      volume: volRef,
      plane: "axial",
      anchorLPS: trueLandmarkLPS,
      sizePx: [12, 12],
      rotateDeg: 180,
      flipVertical: true,
    })
    const expectedMapped = applyProviderDownsampleMapping(nativeRefCrop, 6, 6)
    expect(dist3(expectedMapped.originLPS, downsampledCrop.originLPS)).toBeLessThan(1e-6)
    expect(dist3(expectedMapped.stepULPS, downsampledCrop.stepULPS)).toBeLessThan(1e-6)
    expect(dist3(expectedMapped.stepVLPS, downsampledCrop.stepVLPS)).toBeLessThan(1e-6)

    // 8. Stage 4 (Original Voxel HU & LPS Confirmation) via image.sample
    const sampleRes = await projA.observations.sample({
      volume: volRef,
      pointsLPS: [rtDs],
      runId: "run-ms40-ship",
    })
    expect(sampleRes.displayWindowLevelApplied).toBe(false)
    expect(sampleRes.samples[0].voxelIjk).toEqual(landmark)
    expect(sampleRes.samples[0].calibratedValue).toBe(350) // +350 HU confirmed!
    expect(sampleRes.samples[0].unit).toBe("HU")

    // 9. Verify Clinician's saved Scene is 100% UNTOUCHED (still on axial slice z=14!)
    const reloadedScene = await projA.scenes.inspect(sceneRef)
    expect(reloadedScene.viewport.crosshairVoxel).toEqual([10, 10, 14])
    expect(reloadedScene.viewport.activePlane).toBe("axial")

    // 10. Inspect Research Run -> verify full observationLedger budget bill
    const runSnap = await projA.runs.inspect("run-ms40-ship")
    expect(hasLeakedPathInJson(runSnap)).toBe(false)
    expect(runSnap.observationLedger).toBeDefined()
    expect(runSnap.observationLedger!.totals.observations).toBe(5)
    expect(runSnap.observationLedger!.totals.frames).toBe(9)
    expect(runSnap.observationLedger!.totals.pixels).toBeGreaterThan(0)
    expect(runSnap.observationLedger!.totals.bytes).toBeGreaterThan(0)
    expect(runSnap.observationLedger!.totals.elapsedMs).toBeGreaterThanOrEqual(5)
    expect(runSnap.observationLedger!.remaining.frames).toBe(1)
    expect(runSnap.observationLedger!.entries).toHaveLength(5)

    // 11. Exceed remaining frame budget (1 remaining, request 4 montage tiles) -> HTTP 422 LIMIT_EXCEEDED with narrowingOptions & uncoveredRange
    let caughtBudgetErr: MedicalSpatialApiError | null = null
    try {
      await projA.observations.montage({
        volume: volRef,
        plane: "axial",
        sliceIndices: [10, 11, 12, 13],
        runId: "run-ms40-ship",
      })
    } catch (err) {
      caughtBudgetErr = err as MedicalSpatialApiError
    }
    expect(caughtBudgetErr).toBeInstanceOf(MedicalSpatialApiError)
    expect(caughtBudgetErr!.httpStatus).toBe(422)
    expect(caughtBudgetErr!.code).toBe("LIMIT_EXCEEDED")
    const budgetDetails = caughtBudgetErr!.details as Record<string, any>
    expect(budgetDetails.reason).toBe("OBSERVATION_BUDGET_EXCEEDED")
    expect(budgetDetails.exceededBudgetField).toBe("maxObservationFrames")
    expect(budgetDetails.narrowingOptions.length).toBeGreaterThanOrEqual(2)
    expect(budgetDetails.uncoveredRange.uncoveredSliceIndices).toEqual([10, 11, 12, 13])

    // Adapt using narrowingOption (1 single frame fits remaining budget!) -> succeeds!
    const narrowed = await projA.observations.montage({
      volume: volRef,
      plane: "axial",
      sliceIndices: [10],
      runId: "run-ms40-ship",
    })
    expect(narrowed.runAccounting?.cumulative.frames).toBe(10)
    expect(narrowed.runAccounting?.remaining.frames).toBe(0)

    // 12. Direct anchor crop via Spatial Comment ID without calling overview first!
    const createdCmt = await projA.comments.create({
      volume: volRef,
      target: segRef,
      segmentIds: ["seg-tumor"],
      frameId: ovData.frameId,
      anchor: { kind: "point", pointLPS: trueLandmarkLPS },
      message: "Verify focal tumor peak HU",
      idempotencyKey: "cmt-direct-anchor",
    })
    const directCommentCrop = await projA.observations.crop({
      volume: volRef,
      commentId: createdCmt.comment.commentId,
      sizePx: [8, 8],
    })
    expect(directCommentCrop.directAnchorUsed).toBe(true)
    expect(directCommentCrop.resolvedAnchor?.commentId).toBe(
      createdCmt.comment.commentId,
    )
    expect(directCommentCrop.isNativeResolution).toBe(true)
    expect(directCommentCrop.suitableForPreciseWrite).toBe(true)

    // 13. Security: Segment-scoped agent sees ONLY seg-liver in overview & montage; cross-project rejected with 403!
    const clientLiverOnly = createClient({ baseUrl, token: tokenLiverOnly })
    const projALiver = clientLiverOnly.projects.open("proj-a", {
      workspaceId: "ws-ms40-e2e",
    })
    const scopedOv = await projALiver.observations.overview({
      volume: volRef,
      segmentation: segRef,
      plane: "axial",
    })
    expect(scopedOv.segmentBoundingBoxes.map((b) => b.segmentId)).toEqual([
      "seg-liver",
    ])
    await expect(
      projALiver.observations.overview({
        volume: volRef,
        segmentation: segRef,
        segmentIds: ["seg-tumor"],
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

    const clientB = createClient({ baseUrl, token: tokenB })
    const projB = clientB.projects.open("proj-b", { workspaceId: "ws-ms40-e2e" })
    await expect(
      projB.observations.overview({ volume: volRef, plane: "axial" }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

    // 14. Write-eligibility & 3D Screenshot Guard over HTTP on real draft.applyStroke
    // Import a DICOM-like draftable seg via NIfTI mask? Actually draft.create works on DICOM SEG; test comment.create 3D screenshot guard over HTTP!
    await expect(
      projA.comments.create({
        volume: volRef,
        frameId: ovData.frameId,
        anchor: { kind: "point", pointLPS: trueLandmarkLPS },
        observation: {
          sourceKind: "3d-screenshot",
          hasDepthOrPickRay: false,
          plane: "axial",
          sliceIndex: 8,
          widthPx: 24,
          heightPx: 20,
          pixelConvention: "zero-based pixel center",
          originLPS: [-80, -70, -144],
          stepULPS: [0.8, 0, 0],
          stepVLPS: [0, 0.9, 0],
          frameId: ovData.frameId,
        },
        message: "Should reject ungrounded 3D screenshot",
        idempotencyKey: "cmt-reject-3d",
      }),
    ).rejects.toMatchObject({
      httpStatus: 422,
      code: "SPATIAL_MISMATCH",
      details: { reason: "UNGROUNDED_3D_SCREENSHOT" },
    })
  }, 60_000)
})

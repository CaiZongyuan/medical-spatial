import { execFile } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  ImageCropOutputSchema,
  ImageMontageOutputSchema,
  ObservationBundleOutputSchema,
  SERVICE_PERMISSIONS,
  VERIFICATION_PILLAR_NAMES,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import type { ObservationBundleFaultHooks } from "@medical-spatial/core"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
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

describe("MS-41 (OBS-02.b) Composite observation.bundle, Partial-Failure Fill-In & Verification-Before-Submit Gate", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  async function setupFixture(options?: {
    getObservationBundleFaultHooks?: () => ObservationBundleFaultHooks | undefined
  }) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms41-obs-bundle-ws-"))
    const importDir = mkdtempSync(join(tmpdir(), "ms41-obs-bundle-nifti-"))
    cleanups.push(() => rmSync(wsDir, { recursive: true, force: true }))
    cleanups.push(() => rmSync(importDir, { recursive: true, force: true }))

    // Anisotropic CT volume: 24 x 20 x 16, spacing [0.8, 0.9, 2.0] mm, originLPS [-80, -70, -160]
    // Landmark voxel [14, 10, 8] -> LPS = [-68.8, -61.0, -144.0], HU = +350
    const nx = 24
    const ny = 20
    const nz = 16
    const ctBuf = new ArrayBuffer(nx * ny * nz * 2)
    const ctI16 = new Int16Array(ctBuf)
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const idx = x + nx * (y + ny * z)
          ctI16[idx] = -200 + x * 6 + y * 5 + z * 8
        }
      }
    }
    const landmarkIdx = 14 + nx * (10 + ny * 8)
    ctI16[landmarkIdx] = 350

    const ctPath = join(importDir, "ct-volume.nii")
    writeSyntheticNifti1({
      filePath: ctPath,
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 4,
      sclSlope: 1,
      sclIntercept: 0,
      sformRasRow0: [-0.8, 0, 0, 80],
      sformRasRow1: [0, -0.9, 0, 70],
      sformRasRow2: [0, 0, 2.0, -160],
      dataBytes: new Uint8Array(ctBuf),
    })

    // Multi-label mask: Liver (label 1) + Tumor_1 (label 2)
    const maskData = new Uint8Array(nx * ny * nz)
    for (let z = 5; z < 11; z += 1) {
      for (let y = 4; y < 12; y += 1) {
        for (let x = 4; x < 12; x += 1) {
          maskData[x + nx * (y + ny * z)] = 1
        }
      }
    }
    for (let z = 7; z < 10; z += 1) {
      for (let y = 9; y < 12; y += 1) {
        for (let x = 13; x < 16; x += 1) {
          maskData[x + nx * (y + ny * z)] = 2
        }
      }
    }
    const segPath = join(importDir, "seg-case.nii")
    writeSyntheticNifti1({
      filePath: segPath,
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 2,
      sclSlope: 1,
      sclIntercept: 0,
      sformRasRow0: [-0.8, 0, 0, 80],
      sformRasRow1: [0, -0.9, 0, 70],
      sformRasRow2: [0, 0, 2.0, -160],
      dataBytes: maskData,
    })

    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms41-e2e",
      hostName: "ms41-e2e-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [importDir],
      getObservationBundleFaultHooks: options?.getObservationBundleFaultHooks,
      initialCredentials: [
        {
          principal: {
            actorId: "clinician-a",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms41-e2e"],
            allowedProjects: ["proj-a", "proj-b"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "agent-a",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms41-e2e"],
            allowedProjects: ["proj-a"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "agent-liver-only",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms41-e2e"],
            allowedProjects: ["proj-a"],
            allowedSegments: ["seg-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "agent-tumor-only",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms41-e2e"],
            allowedProjects: ["proj-a"],
            allowedSegments: ["seg-tumor"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "agent-proj-b",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms41-e2e"],
            allowedProjects: ["proj-b"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })
    expect(svc.role).toBe("owner")
    if (svc.role !== "owner") throw new Error("Expected owner service")
    cleanups.push(() => svc.stop())

    const clinicianToken = svc.issuedCredentials[0].token
    const agentToken = svc.issuedCredentials[1].token
    const liverOnlyToken = svc.issuedCredentials[2].token
    const tumorOnlyToken = svc.issuedCredentials[3].token
    const projBToken = svc.issuedCredentials[4].token

    const clinicianClient = createClient({
      baseUrl: svc.baseUrl,
      token: clinicianToken,
      workspaceId: "ws-ms41-e2e",
    })
    await clinicianClient.projects.create({
      projectId: "proj-a",
      name: "Liver Case A",
      idempotencyKey: "ms41-proj-a",
    })
    await clinicianClient.projects.create({
      projectId: "proj-b",
      name: "Other Case B",
      idempotencyKey: "ms41-proj-b",
    })

    const projAClinician = clinicianClient.projects.open("proj-a")
    const projBClinician = clinicianClient.projects.open("proj-b")

    const volImport = await projAClinician.nifti.importVolume({
      source: { kind: "path", path: ctPath },
      name: "CT Liver A",
      volumeArtifactId: "vol-ct-a",
      intensityUnit: "HU",
      idempotencyKey: "ms41-import-vol-a",
    })
    const segImport = await projAClinician.nifti.importMask({
      referenceVolume: volImport.volume,
      source: { kind: "path", path: segPath },
      name: "MS-41 Liver + Tumor Mask",
      segments: [
        {
          segmentId: "seg-liver",
          label: "Liver",
          labelValue: 1,
        },
        {
          segmentId: "seg-tumor",
          label: "Tumor_1",
          labelValue: 2,
        },
      ],
      segmentationArtifactId: "seg-mask-a",
      idempotencyKey: "ms41-import-seg-a",
    })

    // Also import a volume in proj-b for cross-project isolation tests
    const volBImport = await projBClinician.nifti.importVolume({
      source: { kind: "path", path: ctPath },
      name: "CT Case B",
      volumeArtifactId: "vol-ct-b",
      intensityUnit: "HU",
      idempotencyKey: "ms41-import-vol-b",
    })

    return {
      svc,
      baseUrl: svc.baseUrl,
      workspaceId: "ws-ms41-e2e",
      clinicianToken,
      agentToken,
      liverOnlyToken,
      tumorOnlyToken,
      projBToken,
      clinicianClient,
      projAClinician,
      projAAgent: createClient({
        baseUrl: svc.baseUrl,
        token: agentToken,
        workspaceId: "ws-ms41-e2e",
      }).projects.open("proj-a"),
      projALiverOnly: createClient({
        baseUrl: svc.baseUrl,
        token: liverOnlyToken,
        workspaceId: "ws-ms41-e2e",
      }).projects.open("proj-a"),
      projATumorOnly: createClient({
        baseUrl: svc.baseUrl,
        token: tumorOnlyToken,
        workspaceId: "ws-ms41-e2e",
      }).projects.open("proj-a"),
      projBAgent: createClient({
        baseUrl: svc.baseUrl,
        token: projBToken,
        workspaceId: "ws-ms41-e2e",
      }).projects.open("proj-b"),
      volume: volImport.volume,
      volumeB: volBImport.volume,
      segmentation: segImport.segmentation,
      frameId: volImport.regularGrid.spatial.frameId,
      landmarkLPS: [-68.8, -61.0, -144.0] as [number, number, number],
    }
  }

  it("Block 1 (AC1/AC2/AC4): proves bit-exact Atomic vs Composite parity, intra-bundle dedup savings, per-run ledger & §16.4 trajectory metrics", async () => {
    const fx = await setupFixture()

    // Clinician parks Scene at z=14 to confirm zero viewport mutation
    const savedScene = await fx.projAClinician.scenes.save({
      name: "Clinician Parked View",
      volumeRef: fx.volume,
      segmentationRef: fx.segmentation,
      viewport: {
        layout: "mpr",
        show3DPanel: true,
        activePlane: "axial",
        crosshairVoxel: [10, 10, 14],
        windowWidth: 400,
        windowLevel: 40,
        zoom: 1,
        pan: [0, 0],
        showOverlay: true,
        selectedSegmentId: null,
        camera3D: null,
        segmentAppearance: [],
      },
      idempotencyKey: "ms41-scene-parked",
    })

    // Create two runs on the EXACT SAME immutable snapshot (Plan §16.4!)
    const atomicRun = await fx.projAAgent.runs.create({
      runId: "run-ms41-atomic",
      title: "Atomic Observation Baseline",
      inputRevisions: [
        { role: "volume", artifact: fx.volume },
        { role: "segmentation", artifact: fx.segmentation },
      ],
      budget: {
        maxSteps: 30,
        maxObservations: 20,
        maxObservationFrames: 50,
        maxObservationPixels: 100_000,
      },
      idempotencyKey: "ms41-run-atomic",
    })
    const compositeRun = await fx.projAAgent.runs.create({
      runId: "run-ms41-composite",
      title: "Composite Observation Bundle",
      inputRevisions: [
        { role: "volume", artifact: fx.volume },
        { role: "segmentation", artifact: fx.segmentation },
      ],
      budget: {
        maxSteps: 30,
        maxObservations: 20,
        maxObservationFrames: 50,
        maxObservationPixels: 100_000,
      },
      idempotencyKey: "ms41-run-composite",
    })

    // Warm interactive worker once before timed §16.4 Atomic vs Composite comparison
    await fx.projAAgent.observations.sample({
      volume: fx.volume,
      pointsLPS: [fx.landmarkLPS],
    })

    // --- Run A: Atomic trajectory (5 separate round-trips: 5-slice montage + 3 ortho crops + inspect) ---
    const tAtomicStart = performance.now()
    const atomicMontage = await fx.projAAgent.observations.montage({
      volume: fx.volume,
      segmentation: fx.segmentation,
      plane: "axial",
      sliceIndices: [6, 7, 8, 9, 10],
      columns: 3,
      rows: 2,
      gutterPx: 2,
      windowWidth: 400,
      windowLevel: 40,
      runId: atomicRun.run.runId,
    })
    const atomicFirstEvidenceMs = Math.max(
      1,
      Math.ceil(performance.now() - tAtomicStart),
    )
    const atomicCropAxial = await fx.projAAgent.observations.crop({
      volume: fx.volume,
      plane: "axial",
      anchorLPS: fx.landmarkLPS,
      sizePx: [10, 10],
      windowWidth: 400,
      windowLevel: 40,
      runId: atomicRun.run.runId,
    })
    const atomicCropCoronal = await fx.projAAgent.observations.crop({
      volume: fx.volume,
      plane: "coronal",
      anchorLPS: fx.landmarkLPS,
      sizePx: [10, 10],
      windowWidth: 400,
      windowLevel: 40,
      runId: atomicRun.run.runId,
    })
    const atomicCropSagittal = await fx.projAAgent.observations.crop({
      volume: fx.volume,
      plane: "sagittal",
      anchorLPS: fx.landmarkLPS,
      sizePx: [10, 10],
      windowWidth: 400,
      windowLevel: 40,
      runId: atomicRun.run.runId,
    })
    const atomicInspect = await fx.projAAgent.segmentations.inspect(
      fx.segmentation.id,
      fx.segmentation.revision,
    )
    const atomicTotalMs = Math.max(
      1,
      Math.ceil(performance.now() - tAtomicStart),
    )
    const atomicLedger = (
      await fx.projAAgent.runs.inspect(atomicRun.run.runId)
    ).observationLedger!

    // --- Run B: Composite observation.bundle trajectory (1 round-trip, PLUS 2 duplicate items to verify dedup!) ---
    const tCompStart = performance.now()
    const bundle = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      segmentation: fx.segmentation,
      frameId: fx.frameId,
      anchorLPS: fx.landmarkLPS,
      windowWidth: 400,
      windowLevel: 40,
      runId: compositeRun.run.runId,
      items: [
        {
          itemId: "montage-5",
          kind: "image.montage",
          plane: "axial",
          sliceIndices: [6, 7, 8, 9, 10],
          columns: 3,
          rows: 2,
          gutterPx: 2,
        },
        {
          itemId: "crop-axial",
          kind: "image.crop",
          plane: "axial",
          sizePx: [10, 10],
        },
        {
          itemId: "crop-coronal",
          kind: "image.crop",
          plane: "coronal",
          sizePx: [10, 10],
        },
        {
          itemId: "crop-sagittal",
          kind: "image.crop",
          plane: "sagittal",
          sizePx: [10, 10],
        },
        {
          itemId: "seg-stats",
          kind: "segmentation.inspect",
        },
        {
          itemId: "vol-stats",
          kind: "spatial.volume",
        },
        // Intentional duplicate of crop-axial (identical canonical params & auth scope -> must dedup!)
        {
          itemId: "crop-axial-dup",
          kind: "image.crop",
          plane: "axial",
          sizePx: [10, 10],
        },
        // Intentional duplicate of montage-5 -> must dedup!
        {
          itemId: "montage-5-dup",
          kind: "image.montage",
          plane: "axial",
          sliceIndices: [6, 7, 8, 9, 10],
          columns: 3,
          rows: 2,
          gutterPx: 2,
        },
      ],
    })
    const compositeTotalMs = Math.max(
      1,
      Math.ceil(performance.now() - tCompStart),
    )

    expect(hasLeakedPathInJson(bundle)).toBe(false)
    expect(bundle.status).toBe("ok")
    expect(bundle.readOnly).toBe(true)
    expect(bundle.missingItems).toEqual([])
    expect(bundle.fillInSpec).toBeNull()
    expect(bundle.pinnedSnapshot.volume).toEqual(fx.volume)
    expect(bundle.pinnedSnapshot.segmentation).toEqual(fx.segmentation)
    expect(bundle.pinnedSnapshot.frameId).toBe(fx.frameId)
    expect(bundle.observationViewState.independent).toBe(true)
    expect(bundle.observationViewState.userViewportMutated).toBe(false)

    // Strictly ordered item results with provenance
    expect(bundle.items.map((it) => it.itemId)).toEqual([
      "montage-5",
      "crop-axial",
      "crop-coronal",
      "crop-sagittal",
      "seg-stats",
      "vol-stats",
      "crop-axial-dup",
      "montage-5-dup",
    ])
    for (let i = 0; i < bundle.items.length; i += 1) {
      expect(bundle.items[i].index).toBe(i)
      expect(bundle.items[i].status).toBe("ok")
      expect(bundle.items[i].stepId.length).toBeGreaterThan(0)
      expect(bundle.items[i].operationVersion).toBe("1.0.0")
    }

    // Bit-exact parity: Montage PNG SHA-256, tiles, pixelRects, mappings
    const compMontage = ImageMontageOutputSchema.parse(bundle.items[0].result)
    expect(compMontage.image.sha256).toBe(atomicMontage.image.sha256)
    expect(compMontage.widthPx).toBe(atomicMontage.widthPx)
    expect(compMontage.heightPx).toBe(atomicMontage.heightPx)
    expect(compMontage.tiles).toEqual(atomicMontage.tiles)

    // Bit-exact parity: 3 Orthogonal Crops PNG SHA-256, originLPS, stepULPS, stepVLPS, bounds
    const compAxial = ImageCropOutputSchema.parse(bundle.items[1].result)
    const compCoronal = ImageCropOutputSchema.parse(bundle.items[2].result)
    const compSagittal = ImageCropOutputSchema.parse(bundle.items[3].result)
    for (const [comp, atom] of [
      [compAxial, atomicCropAxial],
      [compCoronal, atomicCropCoronal],
      [compSagittal, atomicCropSagittal],
    ] as const) {
      expect(comp.image.sha256).toBe(atom.image.sha256)
      expect(comp.originLPS).toEqual(atom.originLPS)
      expect(comp.stepULPS).toEqual(atom.stepULPS)
      expect(comp.stepVLPS).toEqual(atom.stepVLPS)
      expect(comp.actualVoxelBounds).toEqual(atom.actualVoxelBounds)
      expect(comp.cropBoundsPx).toEqual(atom.cropBoundsPx)
      expect(comp.cropBoundsIjk).toEqual(atom.cropBoundsIjk)
    }

    // Bit-exact parity: Object stats (segmentation.inspect + spatial.volume)
    const compInspect = bundle.items[4].result as {
      segments: Array<{
        segmentId: string
        voxelCount: number
        volumeMm3: number
        logicalMaskSha256: string
      }>
    }
    expect(compInspect.segments.length).toBe(atomicInspect.segments.length)
    for (let i = 0; i < atomicInspect.segments.length; i += 1) {
      expect(compInspect.segments[i].segmentId).toBe(
        atomicInspect.segments[i].segmentId,
      )
      expect(compInspect.segments[i].voxelCount).toBe(
        atomicInspect.segments[i].voxelCount,
      )
      expect(compInspect.segments[i].volumeMm3).toBe(
        atomicInspect.segments[i].volumeMm3,
      )
      expect(compInspect.segments[i].logicalMaskSha256).toBe(
        atomicInspect.segments[i].logicalMaskSha256,
      )
    }
    const compVolStats = bundle.items[5].result as {
      readOnly: boolean
      totalVoxelCount: number
      segments: Array<{ segmentId: string; voxelCount: number; volumeMm3: number }>
    }
    expect(compVolStats.readOnly).toBe(true)
    expect(compVolStats.totalVoxelCount).toBe(
      atomicInspect.segments.reduce((acc, s) => acc + s.voxelCount, 0),
    )

    // Intra-bundle deduplication savings
    const dupCropItem = bundle.items[6]
    const dupMontageItem = bundle.items[7]
    expect(dupCropItem.deduplicated).toBe(true)
    expect(dupCropItem.deduplicatedFromItemId).toBe("crop-axial")
    expect(dupCropItem.pixelsDelivered).toBe(0)
    expect(dupCropItem.framesDelivered).toBe(0)
    expect(dupCropItem.bytesDelivered).toBe(0)
    expect(dupCropItem.pixelsRequested).toBe(bundle.items[1].pixelsDelivered)

    expect(dupMontageItem.deduplicated).toBe(true)
    expect(dupMontageItem.deduplicatedFromItemId).toBe("montage-5")
    expect(dupMontageItem.pixelsDelivered).toBe(0)
    expect(dupMontageItem.framesDelivered).toBe(0)
    expect(dupMontageItem.bytesDelivered).toBe(0)
    expect(dupMontageItem.pixelsRequested).toBe(bundle.items[0].pixelsDelivered)

    expect(bundle.metrics.deduplicatedItems).toBe(2)
    expect(bundle.metrics.workerCallsExecuted).toBe(4) // 1 montage + 3 crops (0 for inspect/volume/dups!)
    expect(bundle.metrics.deduplicatedPixelsSaved).toBe(
      bundle.items[0].pixelsDelivered + bundle.items[1].pixelsDelivered,
    )
    expect(bundle.metrics.pixelsDelivered).toBe(atomicLedger.totals.pixels)
    expect(bundle.metrics.framesDelivered).toBe(atomicLedger.totals.frames)

    // Per-run ledger charges ONLY real rendered pixels/frames (never double-charges deduplicated items!)
    const compositeLedger = (
      await fx.projAAgent.runs.inspect(compositeRun.run.runId)
    ).observationLedger!
    expect(compositeLedger.totals.observations).toBe(1)
    expect(compositeLedger.totals.frames).toBe(atomicLedger.totals.frames)
    expect(compositeLedger.totals.pixels).toBe(atomicLedger.totals.pixels)

    // Clinician's parked scene remains 100% untouched
    const inspectedScene = await fx.projAClinician.scenes.inspect(savedScene.scene)
    expect(inspectedScene.viewport.crosshairVoxel).toEqual([10, 10, 14])
    expect(inspectedScene.viewport.activePlane).toBe("axial")

    // Read-only purity: HTTP rejects write operation embedded inside observation.bundle
    const illegalWriteRes = await fetch(
      `${fx.baseUrl}/v1/operations/observation.bundle`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fx.agentToken}`,
        },
        body: JSON.stringify({
          workspaceId: fx.workspaceId,
          projectId: "proj-a",
          input: {
            volume: fx.volume,
            items: [{ itemId: "bad-write", kind: "annotation.applyStroke" }],
          },
        }),
      },
    )
    expect(illegalWriteRes.status).toBe(400)

    // Verify §16.4 trajectory telemetry fields are populated and valid
    expect(atomicFirstEvidenceMs).toBeGreaterThan(0)
    expect(atomicTotalMs).toBeGreaterThan(0)
    expect(compositeTotalMs).toBeGreaterThan(0)
    expect(bundle.metrics.firstEvidenceElapsedMs).toBeGreaterThan(0)
    expect(bundle.metrics.segmentsBreakdown.observationMs).toBeGreaterThan(0)
    expect(bundle.metrics.segmentsBreakdown.computeMs).toBeGreaterThanOrEqual(0)
    expect(bundle.metrics.segmentsBreakdown.humanWaitMs).toBe(0)
  })

  it("Block 2 (AC3/AC4): handles partial item failure & bundleBudget cutoff with preserved evidence and same-revision fill-in recovery", async () => {
    let failCoronalOnce = true
    const fx = await setupFixture({
      getObservationBundleFaultHooks: () => ({
        shouldFailItem: ({ itemId }) => {
          if (failCoronalOnce && itemId === "crop-coronal") {
            failCoronalOnce = false
            return {
              code: "WORKER_FAILED",
              message: "Simulated transient worker timeout on coronal slice.",
              retryable: true,
              details: { reason: "SIMULATED_TRANSIENT_TIMEOUT" },
            }
          }
          return null
        },
      }),
    })

    // 1. Fault-injected partial failure on item #2 (crop-coronal)
    const partial = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      segmentation: fx.segmentation,
      anchorLPS: fx.landmarkLPS,
      items: [
        { itemId: "crop-axial", kind: "image.crop", plane: "axial", sizePx: [10, 10] },
        { itemId: "crop-coronal", kind: "image.crop", plane: "coronal", sizePx: [10, 10] },
        { itemId: "crop-sagittal", kind: "image.crop", plane: "sagittal", sizePx: [10, 10] },
        { itemId: "seg-stats", kind: "segmentation.inspect" },
      ],
    })

    expect(partial.status).toBe("partial")
    expect(partial.metrics.succeededItems).toBe(3)
    expect(partial.metrics.failedItems).toBe(1)
    expect(partial.items[0].status).toBe("ok")
    expect(partial.items[1].status).toBe("failed")
    expect(partial.items[1].error?.code).toBe("WORKER_FAILED")
    expect(partial.items[1].error?.retryable).toBe(true)
    expect(partial.items[2].status).toBe("ok")
    expect(partial.items[3].status).toBe("ok")

    // Preserved succeeded items remain downloadable
    const axialAssetId = partial.items[0].assetRefs[0].assetId
    const axialBytes = await fx.projAAgent.assets.read(axialAssetId)
    expect(axialBytes.bytes.byteLength).toBeGreaterThan(33)

    // Missing items + pinned fillInSpec contain ONLY the missing item on the original revisions
    expect(partial.missingItems).toHaveLength(1)
    expect(partial.missingItems[0].itemId).toBe("crop-coronal")
    expect(partial.missingItems[0].retryable).toBe(true)
    expect(partial.missingItems[0].retryReason).toBe("SIMULATED_TRANSIENT_TIMEOUT")
    expect(partial.fillInSpec).not.toBeNull()
    expect(partial.fillInSpec!.volume).toEqual(fx.volume)
    expect(partial.fillInSpec!.segmentation).toEqual(fx.segmentation)
    expect(partial.fillInSpec!.fillInForBundleId).toBe(partial.bundleId)
    expect(partial.fillInSpec!.items.map((i) => i.itemId)).toEqual([
      "crop-coronal",
    ])

    // Fill in ONLY the missing item on the exact original pinned revisions
    const fillIn = await fx.projAAgent.observations.bundle({
      volume: partial.fillInSpec!.volume,
      segmentation: partial.fillInSpec!.segmentation,
      frameId: partial.fillInSpec!.frameId,
      anchorLPS: partial.fillInSpec!.anchorLPS,
      fillInForBundleId: partial.fillInSpec!.fillInForBundleId,
      items: partial.fillInSpec!.items,
    })
    expect(fillIn.status).toBe("ok")
    expect(fillIn.items).toHaveLength(1)
    expect(fillIn.items[0].itemId).toBe("crop-coronal")
    expect(fillIn.items[0].status).toBe("ok")

    // Verify filled-in item bit-exact matches atomic image.crop
    const atomicCoronal = await fx.projAAgent.observations.crop({
      volume: fx.volume,
      plane: "coronal",
      anchorLPS: fx.landmarkLPS,
      sizePx: [10, 10],
    })
    const filledCrop = ImageCropOutputSchema.parse(fillIn.items[0].result)
    expect(filledCrop.image.sha256).toBe(atomicCoronal.image.sha256)

    // 2. Budget-triggered partial failure (bundleBudget.maxFrames = 2 skips 3rd crop cleanly)
    const budgetPartial = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      anchorLPS: fx.landmarkLPS,
      bundleBudget: { maxFrames: 2 },
      items: [
        { itemId: "b-axial", kind: "image.crop", plane: "axial", sizePx: [10, 10] },
        { itemId: "b-coronal", kind: "image.crop", plane: "coronal", sizePx: [10, 10] },
        { itemId: "b-sagittal", kind: "image.crop", plane: "sagittal", sizePx: [10, 10] },
      ],
    })
    expect(budgetPartial.status).toBe("partial")
    expect(budgetPartial.metrics.succeededItems).toBe(2)
    expect(budgetPartial.metrics.skippedBudgetItems).toBe(1)
    expect(budgetPartial.items[2].status).toBe("skipped_budget")
    expect(budgetPartial.missingItems[0].retryReason).toBe(
      "BUNDLE_MAX_FRAMES_EXCEEDED",
    )
    expect(budgetPartial.fillInSpec!.items.map((i) => i.itemId)).toEqual([
      "b-sagittal",
    ])
  })

  it("Block 3 (AC3/AC4): enforces post-write verification, rejects all 4 missing pillars (422) and stale revisions (409), allows fill-in & submit", async () => {
    let failPillarItemId: string | null = null
    const fx = await setupFixture({
      getObservationBundleFaultHooks: () => ({
        shouldFailItem: ({ itemId }) => {
          if (failPillarItemId && itemId === failPillarItemId) {
            return {
              code: "WORKER_FAILED",
              message: `Simulated failure on ${itemId}.`,
              retryable: true,
              details: { reason: "VERIFICATION_PILLAR_FAULT" },
            }
          }
          return null
        },
      }),
    })

    // 1. Open draft and apply a separate atomic stroke write (retains independent idempotency receipt!)
    const draftRes = await fx.projAAgent.drafts.create({
      base: fx.segmentation,
      draftId: "draft-ms41-ver",
      idempotencyKey: "ms41-draft-create",
    })
    const stroke1 = await fx.projAAgent.drafts.applyStroke({
      draftId: draftRes.draft.draftId,
      expectedHead: draftRes.head,
      segmentId: "seg-tumor",
      operation: "paint",
      plane: "axial",
      sliceIndex: 8,
      pointsLPS: [fx.landmarkLPS],
      radiusMm: 2.0,
      idempotencyKey: "ms41-stroke-1",
    })
    expect(stroke1.receipt.idempotencyKey).toBe("ms41-stroke-1")
    expect(stroke1.head.revision).toBe(2)
    // Automatic post-write verification evidence attached on write output!
    expect(stroke1.verificationEvidence).toBeDefined()
    expect(stroke1.verificationEvidence!.status).toBe("complete")
    expect(stroke1.verificationEvidence!.pillars.changeScope?.status).toBe("ok")
    expect(stroke1.verificationEvidence!.pillars.spatialMapping?.status).toBe("ok")
    expect(stroke1.verificationEvidence!.pillars.integrity?.status).toBe("ok")
    expect(stroke1.verificationEvidence!.pillars.boundaryCheck?.status).toBe("ok")

    const valR2 = await fx.projAAgent.reviews.validateCandidate({
      candidate: stroke1.head,
      draftId: draftRes.draft.draftId,
    })
    expect(valR2.passed).toBe(true)

    // 2. Run verification bundle with fault injected on spatialMapping -> partial!
    failPillarItemId = "verify-spatial-mapping"
    const partialVer = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      segmentation: stroke1.head,
      baselineSegmentation: fx.segmentation,
      draftId: draftRes.draft.draftId,
      anchorLPS: fx.landmarkLPS,
      mode: "verification",
    })
    expect(partialVer.status).toBe("partial")
    expect(partialVer.verificationEvidence).toBeDefined()
    expect(partialVer.verificationEvidence!.status).toBe("failed")
    expect(partialVer.verificationEvidence!.failedPillars).toEqual([
      "spatialMapping",
    ])

    // Attempting draft.submitReview with incomplete/failed verificationId -> 422 VERIFICATION_EVIDENCE_INCOMPLETE!
    try {
      await fx.projAAgent.drafts.submitReview({
        draftId: draftRes.draft.draftId,
        expectedCandidate: stroke1.head,
        validationId: valR2.validationId,
        verificationId: partialVer.verificationEvidence!.verificationId,
        idempotencyKey: "ms41-submit-blocked-partial",
      })
      expect.unreachable("Expected 422 VERIFICATION_EVIDENCE_INCOMPLETE")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.httpStatus).toBe(422)
      expect(apiErr.code).toBe("VERIFICATION_EVIDENCE_INCOMPLETE")
      expect(apiErr.details?.actionRequired).toBe("complete_verification")
      expect(apiErr.details?.failedVerificationItems).toEqual([
        "spatialMapping",
      ])
      expect(apiErr.details?.fillInSpec).toBeDefined()
    }

    // 3. Test missing EACH of the 4 pillars individually via inline verificationEvidence -> 422 VERIFICATION_EVIDENCE_INCOMPLETE
    const completeR2 = stroke1.verificationEvidence!
    for (const missingPillar of VERIFICATION_PILLAR_NAMES) {
      const strippedPillars = { ...completeR2.pillars }
      delete strippedPillars[missingPillar]
      try {
        await fx.projAAgent.drafts.submitReview({
          draftId: draftRes.draft.draftId,
          expectedCandidate: stroke1.head,
          validationId: valR2.validationId,
          verificationEvidence: {
            ...completeR2,
            status: "incomplete",
            pillars: strippedPillars,
            missingPillars: [missingPillar],
          },
          idempotencyKey: `ms41-submit-missing-${missingPillar}`,
        })
        expect.unreachable(`Expected 422 for missing pillar ${missingPillar}`)
      } catch (err) {
        expect(err).toBeInstanceOf(MedicalSpatialApiError)
        const apiErr = err as MedicalSpatialApiError
        expect(apiErr.httpStatus).toBe(422)
        expect(apiErr.code).toBe("VERIFICATION_EVIDENCE_INCOMPLETE")
        expect(apiErr.details?.missingVerificationItems).toEqual([
          missingPillar,
        ])
        expect(apiErr.details?.actionRequired).toBe("complete_verification")
      }
    }

    // 4. Fill in ONLY the missing spatialMapping pillar on the same pinned revisions -> complete verification!
    failPillarItemId = null
    const fillSpec = partialVer.fillInSpec!
    expect(fillSpec.fillInForBundleId).toBe(partialVer.bundleId)
    expect(fillSpec.verificationPillars).toEqual(["spatialMapping"])

    const filledVer = await fx.projAAgent.observations.bundle({
      volume: fillSpec.volume,
      segmentation: fillSpec.segmentation,
      baselineSegmentation: fillSpec.baselineSegmentation,
      draftId: fillSpec.draftId,
      frameId: fillSpec.frameId,
      anchorLPS: fillSpec.anchorLPS,
      mode: "verification",
      fillInForBundleId: fillSpec.fillInForBundleId,
      verificationPillars: fillSpec.verificationPillars,
    })
    expect(filledVer.status).toBe("ok")
    expect(filledVer.verificationEvidence!.status).toBe("complete")
    expect(filledVer.verificationEvidence!.missingPillars).toEqual([])
    expect(filledVer.verificationEvidence!.failedPillars).toEqual([])
    expect(filledVer.verificationEvidence!.pillars.spatialMapping?.image).toBeDefined()
    const r2CompleteVerId = filledVer.verificationEvidence!.verificationId

    // 5. Advance candidate revision via a 2nd stroke -> r3!
    const stroke2 = await fx.projAAgent.drafts.applyStroke({
      draftId: draftRes.draft.draftId,
      expectedHead: stroke1.head,
      segmentId: "seg-tumor",
      operation: "erase",
      plane: "axial",
      sliceIndex: 9,
      pointsLPS: [[-68.8, -61.0, -142.0]],
      radiusMm: 1.5,
      idempotencyKey: "ms41-stroke-2",
    })
    expect(stroke2.head.revision).toBe(3)
    const valR3 = await fx.projAAgent.reviews.validateCandidate({
      candidate: stroke2.head,
      draftId: draftRes.draft.draftId,
    })
    expect(valR3.passed).toBe(true)

    // 6. Submitting r3 using r2's verificationId -> MUST reject 409 VERIFICATION_EVIDENCE_STALE!
    try {
      await fx.projAAgent.drafts.submitReview({
        draftId: draftRes.draft.draftId,
        expectedCandidate: stroke2.head,
        validationId: valR3.validationId,
        verificationId: r2CompleteVerId,
        idempotencyKey: "ms41-submit-stale-r2-on-r3",
      })
      expect.unreachable("Expected 409 VERIFICATION_EVIDENCE_STALE")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.httpStatus).toBe(409)
      expect(apiErr.code).toBe("VERIFICATION_EVIDENCE_STALE")
      expect(apiErr.details?.reason).toBe("CANDIDATE_REVISION_CHANGED")
      expect(apiErr.details?.actionRequired).toBe("rebuild_verification")
    }

    // 7. Rebuild complete 4-pillar verification bundle on r3 and submit cleanly -> 200 OK!
    const rebuiltVer = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      segmentation: stroke2.head,
      baselineSegmentation: fx.segmentation,
      draftId: draftRes.draft.draftId,
      anchorLPS: fx.landmarkLPS,
      mode: "verification",
    })
    expect(rebuiltVer.status).toBe("ok")
    expect(rebuiltVer.verificationEvidence!.status).toBe("complete")

    const submitted = await fx.projAAgent.drafts.submitReview({
      draftId: draftRes.draft.draftId,
      expectedCandidate: stroke2.head,
      validationId: valR3.validationId,
      verificationId: rebuiltVer.verificationEvidence!.verificationId,
      requireVerificationEvidence: true,
      note: "Verified 4-pillar bundle on r3",
      idempotencyKey: "ms41-submit-r3-ok",
    })
    expect(submitted.review.status).toBe("pending")
    expect(submitted.review.verificationEvidence?.verificationId).toBe(
      rebuiltVer.verificationEvidence!.verificationId,
    )

    const inspected = await fx.projAClinician.reviews.inspect(submitted.reviewId)
    expect(inspected.review.verificationEvidence?.status).toBe("complete")
    expect(hasLeakedPathInJson(inspected)).toBe(false)
  })

  it("Block 4 (AC1/AC5): enforces D03 pre-idempotency auth, cross-project isolation, ask-grant & revoked-grant checks, allowedSegments intersection & asset download auth", async () => {
    const fx = await setupFixture()

    // 1. Cross-project volume rejected 403 PERMISSION_DENIED
    await expect(
      fx.projBAgent.observations.bundle({
        volume: fx.volume, // belongs to proj-a!
        items: [{ itemId: "s1", kind: "image.slice", plane: "axial", sliceIndex: 8 }],
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

    // 2. Segment-restricted principal (allowedSegments = ["seg-liver"])
    //    - Implicit segment selection strictly omits unauthorized seg-tumor
    const liverBundle = await fx.projALiverOnly.observations.bundle({
      volume: fx.volume,
      segmentation: fx.segmentation,
      items: [
        { itemId: "ov", kind: "image.overview", plane: "axial", downsampleFactor: 2 },
        { itemId: "overlay", kind: "segmentation.overlay", plane: "axial", sliceIndex: 8 },
        { itemId: "inspect", kind: "segmentation.inspect" },
        { itemId: "vol", kind: "spatial.volume" },
      ],
    })
    expect(liverBundle.status).toBe("ok")
    const ovOut = liverBundle.items[0].result as {
      segmentBoundingBoxes: Array<{ segmentId: string }>
    }
    expect(ovOut.segmentBoundingBoxes.map((b) => b.segmentId)).toEqual([
      "seg-liver",
    ])
    const inspectOut = liverBundle.items[2].result as {
      segments: Array<{ segmentId: string }>
    }
    expect(inspectOut.segments.map((s) => s.segmentId)).toEqual(["seg-liver"])

    //    - Asset download authorization on EVERY PNG produced by observation.bundle:
    //      agent-liver-only CAN download its overlay PNG, agent-tumor-only CANNOT (403)!
    const liverOverlayAssetId = liverBundle.items[1].assetRefs[0].assetId
    const okRead = await fx.projALiverOnly.assets.read(liverOverlayAssetId)
    expect(okRead.bytes.byteLength).toBeGreaterThan(33)
    await expect(
      fx.projATumorOnly.assets.read(liverOverlayAssetId),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

    //    - Multi-item bundle where one item explicitly asks for unauthorized seg-tumor -> item unauthorized, other item ok
    const partialUnauth = await fx.projALiverOnly.observations.bundle({
      volume: fx.volume,
      segmentation: fx.segmentation,
      items: [
        { itemId: "ok-liver", kind: "segmentation.inspect", segmentIds: ["seg-liver"] },
        { itemId: "bad-tumor", kind: "segmentation.inspect", segmentIds: ["seg-tumor"] },
      ],
    })
    expect(partialUnauth.status).toBe("partial")
    expect(partialUnauth.items[0].status).toBe("ok")
    expect(partialUnauth.items[1].status).toBe("unauthorized")
    expect(partialUnauth.items[1].error?.retryable).toBe(false)

    //    - Single-item bundle requesting unauthorized segment fails closed with 403!
    await expect(
      fx.projALiverOnly.observations.bundle({
        volume: fx.volume,
        segmentation: fx.segmentation,
        items: [
          { itemId: "only-tumor", kind: "segmentation.inspect", segmentIds: ["seg-tumor"] },
        ],
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

    // 3. Ask-intent comment grant CAN call observation.bundle; revoked grant CANNOT!
    const createdComment = await fx.projAClinician.comments.create({
      volume: fx.volume,
      target: fx.segmentation,
      frameId: fx.frameId,
      segmentIds: ["seg-liver"],
      message: "Check liver boundary on slice 8",
      anchor: { kind: "point", pointLPS: fx.landmarkLPS },
      idempotencyKey: "ms41-comment-ask",
    })
    const sent = await fx.projAClinician.comments.send({
      commentId: createdComment.comment.commentId,
      targetSessionId: "sess-ask-ms41",
      intent: "ask",
      idempotencyKey: "ms41-comment-send",
    })
    const grantId = sent.grant.grantId

    const askCred = fx.svc.authManager.issueCredential({
      principal: {
        actorId: "agent-ask-ms41",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: [fx.workspaceId],
        allowedProjects: ["proj-a"],
        commentGrantId: grantId,
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    })
    const askProj = createClient({
      baseUrl: fx.baseUrl,
      token: askCred.token,
      workspaceId: fx.workspaceId,
    }).projects.open("proj-a")

    const askBundle = await askProj.observations.bundle({
      volume: fx.volume,
      segmentation: fx.segmentation,
      commentId: createdComment.comment.commentId,
      items: [
        { itemId: "crop-at-comment", kind: "image.crop", plane: "axial", sizePx: [10, 10] },
        { itemId: "inspect-allowed", kind: "segmentation.inspect" },
      ],
    })
    expect(askBundle.status).toBe("ok")
    expect(askBundle.items[0].status).toBe("ok")

    // Edit-intent grant with allowedSegments=["seg-liver"] intersects strictly on unrestricted principal!
    const editSent = await fx.projAClinician.comments.send({
      commentId: createdComment.comment.commentId,
      targetSessionId: "sess-edit-ms41",
      intent: "edit",
      allowedSegments: ["seg-liver"],
      roi: { roiIjk: [4, 12, 4, 12, 5, 11] },
      idempotencyKey: "ms41-comment-send-edit",
    })
    const editCred = fx.svc.authManager.issueCredential({
      principal: {
        actorId: "agent-edit-grant-ms41",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: [fx.workspaceId],
        allowedProjects: ["proj-a"],
        commentGrantId: editSent.grant.grantId,
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    })
    const editGrantProj = createClient({
      baseUrl: fx.baseUrl,
      token: editCred.token,
      workspaceId: fx.workspaceId,
    }).projects.open("proj-a")
    const editGrantBundle = await editGrantProj.observations.bundle({
      volume: fx.volume,
      segmentation: fx.segmentation,
      items: [{ itemId: "inspect-grant-scoped", kind: "segmentation.inspect" }],
    })
    const editGrantInspect = editGrantBundle.items[0].result as {
      segments: Array<{ segmentId: string }>
    }
    expect(editGrantInspect.segments.map((s) => s.segmentId)).toEqual(["seg-liver"])

    // Cancel delivery (revokes grant) -> subsequent observation.bundle MUST fail closed 403!
    await fx.projAClinician.comments.cancelDelivery({
      deliveryId: sent.delivery.deliveryId,
      reason: "Revoking grant for MS-41 auth test",
      idempotencyKey: "ms41-cancel-delivery",
    })
    await expect(
      askProj.observations.bundle({
        volume: fx.volume,
        items: [{ itemId: "revoked-slice", kind: "image.slice", plane: "axial", sliceIndex: 8 }],
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })
  })

  it("Block 5 (AC4/AC5): verifies HTTP /v1/observations/bundle, /v1/operations/observation.bundle, SDK & CLI parity", async () => {
    const fx = await setupFixture()

    const itemsPayload = [
      {
        itemId: "cli-montage",
        kind: "image.montage",
        plane: "axial",
        sliceIndices: [7, 8, 9],
        columns: 3,
        rows: 1,
      },
      {
        itemId: "cli-crop",
        kind: "image.crop",
        plane: "axial",
        sizePx: [10, 10],
      },
      {
        itemId: "cli-stats",
        kind: "spatial.volume",
      },
    ]

    // 1. Direct HTTP POST /v1/observations/bundle (flat JSON body)
    const httpRes = await fetch(`${fx.baseUrl}/v1/observations/bundle`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fx.agentToken}`,
      },
      body: JSON.stringify({
        workspaceId: fx.workspaceId,
        projectId: "proj-a",
        volume: fx.volume,
        segmentation: fx.segmentation,
        anchorLPS: fx.landmarkLPS,
        items: itemsPayload,
      }),
    })
    expect(httpRes.status).toBe(200)
    const httpJson = (await httpRes.json()) as { ok: boolean; data: unknown }
    expect(httpJson.ok).toBe(true)
    const httpBundle = ObservationBundleOutputSchema.parse(httpJson.data)
    expect(httpBundle.status).toBe("ok")
    expect(hasLeakedPathInJson(httpJson)).toBe(false)

    // 2. CLI `medical observation bundle`
    const cliEnv = {
      MS_SERVICE_URL: fx.baseUrl,
      MS_WORKSPACE_ID: fx.workspaceId,
      MS_PROJECT_ID: "proj-a",
      MS_TOKEN: fx.agentToken,
    }
    const cliRes = await runCliJson(
      [
        "observation",
        "bundle",
        "--volume",
        `${fx.volume.id}@${fx.volume.revision}`,
        "--segmentation",
        `${fx.segmentation.id}@${fx.segmentation.revision}`,
        `--anchor-lps=${fx.landmarkLPS.join(",")}`,
        "--items-json",
        JSON.stringify(itemsPayload),
      ],
      cliEnv,
    )
    expect(cliRes.ok).toBe(true)
    expect(cliRes.operationId).toBe("observation.bundle")
    const cliBundle = ObservationBundleOutputSchema.parse(cliRes.data)
    expect(cliBundle.status).toBe("ok")

    // Exact bit-for-bit parity between HTTP /v1/observations/bundle and CLI `medical observation bundle`
    expect(
      ImageMontageOutputSchema.parse(cliBundle.items[0].result).image.sha256,
    ).toBe(
      ImageMontageOutputSchema.parse(httpBundle.items[0].result).image.sha256,
    )
    expect(
      ImageCropOutputSchema.parse(cliBundle.items[1].result).image.sha256,
    ).toBe(
      ImageCropOutputSchema.parse(httpBundle.items[1].result).image.sha256,
    )
    expect(cliBundle.items[2].result).toEqual(httpBundle.items[2].result)

    // 3. CLI verification bundle + draft submit-review --verification-id --require-verification
    const draft = await fx.projAAgent.drafts.create({
      base: fx.segmentation,
      draftId: "draft-ms41-cli",
      idempotencyKey: "ms41-cli-draft",
    })
    const stroke = await fx.projAAgent.drafts.applyStroke({
      draftId: draft.draft.draftId,
      expectedHead: draft.head,
      segmentId: "seg-tumor",
      operation: "paint",
      plane: "axial",
      sliceIndex: 8,
      pointsLPS: [fx.landmarkLPS],
      radiusMm: 1.8,
      idempotencyKey: "ms41-cli-stroke",
    })
    const val = await fx.projAAgent.reviews.validateCandidate({
      candidate: stroke.head,
      draftId: draft.draft.draftId,
    })

    const cliVerRes = await runCliJson(
      [
        "observation",
        "bundle",
        "--mode",
        "verification",
        "--volume",
        `${fx.volume.id}@${fx.volume.revision}`,
        "--segmentation",
        `${stroke.head.id}@${stroke.head.revision}`,
        "--baseline",
        `${fx.segmentation.id}@${fx.segmentation.revision}`,
        "--draft",
        draft.draft.draftId,
        `--anchor-lps=${fx.landmarkLPS.join(",")}`,
      ],
      cliEnv,
    )
    const cliVerBundle = ObservationBundleOutputSchema.parse(cliVerRes.data)
    expect(cliVerBundle.status).toBe("ok")
    expect(cliVerBundle.verificationEvidence?.status).toBe("complete")

    const cliSubmitRes = await runCliJson(
      [
        "draft",
        "submit-review",
        "--draft",
        draft.draft.draftId,
        "--candidate",
        `${stroke.head.id}@${stroke.head.revision}`,
        "--validation",
        val.validationId,
        "--verification-id",
        cliVerBundle.verificationEvidence!.verificationId,
        "--require-verification",
        "--idempotency-key",
        "ms41-cli-submit-review",
      ],
      cliEnv,
    )
    expect(cliSubmitRes.ok).toBe(true)
    expect(cliSubmitRes.operationId).toBe("draft.submitReview")
    expect(hasLeakedPathInJson(cliSubmitRes)).toBe(false)
  }, 30_000)

  it("Block 6 (B1/B2/B3 Adversarial Regression): blocks forged/tampered inline verificationEvidence, cross-draft hijack & standalone out-of-ROI boundaryCheck bypass", async () => {
    const fx = await setupFixture()

    // Create source draft with edit at landmark voxel [14, 10, 8] (outside tiny ROI [0,5,0,5,0,5])
    const draftSrc = await fx.projAAgent.drafts.create({
      base: fx.segmentation,
      draftId: "draft-hijack-src",
      idempotencyKey: "ms41-b-draft-src",
    })
    const strokeSrc = await fx.projAAgent.drafts.applyStroke({
      draftId: draftSrc.draft.draftId,
      expectedHead: draftSrc.head,
      segmentId: "seg-tumor",
      operation: "erase",
      plane: "axial",
      sliceIndex: 8,
      pointsLPS: [fx.landmarkLPS],
      radiusMm: 1.5,
      idempotencyKey: "ms41-b-stroke-src",
    })
    const valSrc = await fx.projAAgent.reviews.validateCandidate({
      candidate: strokeSrc.head,
      draftId: draftSrc.draft.draftId,
    })
    expect(valSrc.passed).toBe(true)

    // --- B3: Standalone boundaryCheck WITHOUT changeScope MUST detect out-of-ROI edit! ---
    const standaloneBoundary = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      segmentation: strokeSrc.head,
      baselineSegmentation: fx.segmentation,
      draftId: draftSrc.draft.draftId,
      roiIjk: [0, 5, 0, 5, 0, 5],
      mode: "verification",
      verificationPillars: ["boundaryCheck"],
    })
    expect(standaloneBoundary.verificationEvidence).toBeDefined()
    expect(standaloneBoundary.verificationEvidence!.pillars.boundaryCheck?.status).toBe(
      "failed",
    )
    expect(
      standaloneBoundary.verificationEvidence!.pillars.boundaryCheck
        ?.outOfRoiVoxelCount,
    ).toBeGreaterThan(0)
    expect(standaloneBoundary.verificationEvidence!.failedPillars).toContain(
      "boundaryCheck",
    )

    // Full verification with tight roiIjk also fails boundaryCheck
    const failedVer = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      segmentation: strokeSrc.head,
      baselineSegmentation: fx.segmentation,
      draftId: draftSrc.draft.draftId,
      anchorLPS: fx.landmarkLPS,
      roiIjk: [0, 5, 0, 5, 0, 5],
      mode: "verification",
    })
    expect(failedVer.verificationEvidence!.status).toBe("failed")
    expect(failedVer.verificationEvidence!.failedPillars).toContain(
      "boundaryCheck",
    )

    // --- B1a: Forged inline verificationEvidence with non-existent verificationId MUST reject 422! ---
    const forgedEvidence = {
      ...failedVer.verificationEvidence!,
      verificationId: "ver-forged-never-existed-9999",
      status: "complete" as const,
      missingPillars: [],
      failedPillars: [],
      pillars: {
        ...failedVer.verificationEvidence!.pillars,
        boundaryCheck: {
          status: "ok" as const,
          outOfRoiVoxelCount: 0,
          outOfGridBoundsCount: 0,
          unauthorizedSegmentCount: 0,
          roiIjk: [0, 5, 0, 5, 0, 5] as [
            number,
            number,
            number,
            number,
            number,
            number,
          ],
          checkedSegmentIds: ["seg-tumor"],
        },
      },
    }
    try {
      await fx.projAAgent.drafts.submitReview({
        draftId: draftSrc.draft.draftId,
        expectedCandidate: strokeSrc.head,
        validationId: valSrc.validationId,
        verificationEvidence: forgedEvidence,
        requireVerificationEvidence: true,
        idempotencyKey: "ms41-b1-forged-id",
      })
      expect.unreachable("Expected forged inline verificationEvidence to reject")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.httpStatus).toBe(422)
      expect(apiErr.code).toBe("VERIFICATION_EVIDENCE_INCOMPLETE")
      expect(apiErr.details?.reason).toBe(
        "UNTRUSTED_OR_UNKNOWN_VERIFICATION_EVIDENCE",
      )
    }

    // --- B1b: Tampered inline verificationEvidence flipping failed Core record to "ok" MUST reject 422! ---
    const tamperedEvidence = {
      ...forgedEvidence,
      verificationId: failedVer.verificationEvidence!.verificationId,
    }
    try {
      await fx.projAAgent.drafts.submitReview({
        draftId: draftSrc.draft.draftId,
        expectedCandidate: strokeSrc.head,
        validationId: valSrc.validationId,
        verificationEvidence: tamperedEvidence,
        requireVerificationEvidence: true,
        idempotencyKey: "ms41-b1-tampered-real-id",
      })
      expect.unreachable("Expected tampered inline verificationEvidence to reject")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.httpStatus).toBe(422)
      expect(apiErr.code).toBe("VERIFICATION_EVIDENCE_INCOMPLETE")
      expect(apiErr.details?.reason).toBe("VERIFICATION_EVIDENCE_TAMPERED")
      expect(apiErr.details?.failedVerificationItems).toContain("boundaryCheck")
    }

    // B1c: Cross-project inline verificationEvidence.verificationId rejected in D03 assertAuthorized (403)
    await expect(
      fx.projBAgent.drafts.submitReview({
        draftId: "draft-nonexistent-in-proj-b",
        expectedCandidate: strokeSrc.head,
        validationId: valSrc.validationId,
        verificationEvidence: failedVer.verificationEvidence!,
        idempotencyKey: "ms41-b1-cross-project-inline",
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

    // --- B2: Cross-draft verificationId, inline draftId, and fillInForBundleId hijack MUST reject 409 DRAFT_MISMATCH! ---
    // Build a valid complete verification bundle on draft-hijack-src (without restrictive ROI)
    const validSrcVer = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      segmentation: strokeSrc.head,
      baselineSegmentation: fx.segmentation,
      draftId: draftSrc.draft.draftId,
      anchorLPS: fx.landmarkLPS,
      mode: "verification",
    })
    expect(validSrcVer.status).toBe("ok")
    expect(validSrcVer.verificationEvidence!.status).toBe("complete")

    // Create a second draft (draft-hijack-dst) whose head matches strokeSrc.head
    const draftDst = await fx.projAAgent.drafts.create({
      base: strokeSrc.head,
      draftId: "draft-hijack-dst",
      idempotencyKey: "ms41-b2-draft-dst",
    })

    // B2a: Cross-draft verificationId on draft.submitReview -> 409 VERIFICATION_EVIDENCE_STALE (DRAFT_MISMATCH)
    try {
      await fx.projAAgent.drafts.submitReview({
        draftId: draftDst.draft.draftId,
        expectedCandidate: draftDst.head,
        validationId: valSrc.validationId,
        verificationId: validSrcVer.verificationEvidence!.verificationId,
        requireVerificationEvidence: true,
        idempotencyKey: "ms41-b2-cross-draft-id",
      })
      expect.unreachable("Expected cross-draft verificationId to reject")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.httpStatus).toBe(409)
      expect(apiErr.code).toBe("VERIFICATION_EVIDENCE_STALE")
      expect(apiErr.details?.reason).toBe("DRAFT_MISMATCH")
    }

    // B2b: Cross-draft inline verificationEvidence -> 409 VERIFICATION_EVIDENCE_STALE (DRAFT_MISMATCH)
    try {
      await fx.projAAgent.drafts.submitReview({
        draftId: draftDst.draft.draftId,
        expectedCandidate: draftDst.head,
        validationId: valSrc.validationId,
        verificationEvidence: validSrcVer.verificationEvidence!,
        requireVerificationEvidence: true,
        idempotencyKey: "ms41-b2-cross-draft-inline",
      })
      expect.unreachable("Expected cross-draft inline verificationEvidence to reject")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.httpStatus).toBe(409)
      expect(apiErr.code).toBe("VERIFICATION_EVIDENCE_STALE")
      expect(apiErr.details?.reason).toBe("DRAFT_MISMATCH")
    }

    // B2c: Cross-draft fillInForBundleId merge -> 409 VERIFICATION_EVIDENCE_STALE (DRAFT_MISMATCH)
    const partialSrcVer = await fx.projAAgent.observations.bundle({
      volume: fx.volume,
      segmentation: strokeSrc.head,
      baselineSegmentation: fx.segmentation,
      draftId: draftSrc.draft.draftId,
      mode: "verification",
      verificationPillars: ["changeScope", "integrity"],
    })
    try {
      await fx.projAAgent.observations.bundle({
        volume: fx.volume,
        segmentation: draftDst.head,
        baselineSegmentation: fx.segmentation,
        draftId: draftDst.draft.draftId,
        fillInForBundleId: partialSrcVer.bundleId,
        mode: "verification",
        verificationPillars: ["spatialMapping", "boundaryCheck"],
      })
      expect.unreachable("Expected cross-draft fillInForBundleId to reject")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.httpStatus).toBe(409)
      expect(apiErr.code).toBe("VERIFICATION_EVIDENCE_STALE")
      expect(apiErr.details?.reason).toBe("DRAFT_MISMATCH")
    }
  })
})

// @vitest-environment happy-dom
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  SPATIAL_DISTANCE_MEASUREMENT_KIND,
  SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
  SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
  type ArtifactRef,
  type RegularGrid,
  type SpatialDistanceOutput,
  type Vec3,
} from "@medical-spatial/contracts"
import { createClient, type MedicalSpatialClient } from "@medical-spatial/sdk"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const SERVER_MANAGER_URL = pathToFileURL(
  resolve(REPO_ROOT, "apps", "server", "dist", "service-manager.js"),
).href
const CONTRACTS_URL = pathToFileURL(
  resolve(REPO_ROOT, "packages", "contracts", "dist", "index.js"),
).href

function resolveEnginePython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function hasHiddenAncestor(el: HTMLElement | null): boolean {
  let cur: HTMLElement | null = el
  while (cur) {
    if (cur.classList.contains("hidden")) return true
    cur = cur.parentElement
  }
  return false
}
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import {
  computeDistance3DLPSMm,
  computeViewportDrawRect,
  describePlaneGeometry,
  mapImagePixelToLocalPoint,
  pickPointLPSOnPlane,
  projectDistanceSegmentToPlane,
} from "../src/lib/studio-mpr-geometry.js"
import type { StudioStudyItem } from "../src/lib/studio-types.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const SHA_A = "a".repeat(64)
const NOW = "2026-12-24T04:00:00.000Z"
const FRAME_ID = "frame-c1-studio"
const VOL_REF: ArtifactRef = { id: "vol-c1-ct", revision: 1 }

// Grid mapping voxel [x, y, z] -> LPS [x, y - 20, z] with 1 mm isotropic spacing:
// - Voxel [3, 8, 4] -> LPS [3, -12, 4]
// - Voxel [7, 5, 4] -> LPS [7, -15, 4]  (same-slice Slicer T2: dx=4, dy=-3, dz=0 -> 5.000000 mm!)
// - Voxel [6, 8, 8] -> LPS [6, -12, 8]  (cross-slice oblique from [3,8,4]: dx=3, dy=0, dz=4 -> 5.000000 mm!)
function makeC1Grid(): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      schemaVersion: 1,
      kind: "patient",
      frameId: FRAME_ID,
      dicomFrameOfReferenceUID: FRAME_ID,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [16, 16, 12],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, -20,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function makeStudyItem(grid: RegularGrid): StudioStudyItem {
  const [nx, ny, nz] = grid.dimensionsXYZ
  return {
    key: `proj-c1-studio:${VOL_REF.id}@${VOL_REF.revision}`,
    projectId: "proj-c1-studio",
    projectName: "C1 Distance Study",
    name: "C1 CT Series",
    modality: "CT",
    studyRef: null,
    volumeRef: VOL_REF,
    dimensionsXYZ: [nx, ny, nz],
    sliceCount: nz,
    spacingMm: [1, 1, 1],
    frameId: FRAME_ID,
    regularGrid: grid,
    huRange: { min: -1024, max: 1000 },
    sourceSeriesDigestSha256: SHA_A,
    segmentations: [
      {
        ref: { id: "seg-c1-liver", revision: 1 },
        name: "Liver SEG",
        targetVolume: VOL_REF,
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceFormat: "dicom-seg",
        segmentCount: 1,
        segments: [
          {
            segmentId: "seg-1-liver",
            segmentNumber: 1,
            label: "Liver",
            voxelCount: 256,
            volumeMl: 0.256,
          },
        ],
        contentDigestSha256: SHA_A,
        updatedAt: NOW,
      },
    ],
    drafts: [],
    status: "reference",
    updatedAt: NOW,
  }
}

function makeDistanceOutput(
  id: string,
  revision: number,
  pointA: Vec3,
  pointB: Vec3,
  labelA = "Point A",
  labelB = "Point B",
): SpatialDistanceOutput {
  const dist = Math.hypot(
    pointB[0] - pointA[0],
    pointB[1] - pointA[1],
    pointB[2] - pointA[2],
  )
  return {
    schemaVersion: 1,
    workspaceId: "ws-c1-studio",
    projectId: "proj-c1-studio",
    measurement: { id, revision },
    measurementAsset: {
      assetId: `asset-${id}-r${revision}`,
      sha256: SHA_A,
      mediaType: "application/json",
      byteLength: 1024,
    },
    contentSha256: SHA_A,
    definition: "point-to-point",
    definitionDescription: "3D Euclidean patient-LPS point distance",
    unit: "mm",
    coordinateSystem: "LPS",
    frameId: FRAME_ID,
    distanceMm: dist,
    pointA,
    pointB,
    midpointLPS: [
      (pointA[0] + pointB[0]) / 2,
      (pointA[1] + pointB[1]) / 2,
      (pointA[2] + pointB[2]) / 2,
    ],
    deltaLPS: [
      pointB[0] - pointA[0],
      pointB[1] - pointA[1],
      pointB[2] - pointA[2],
    ],
    isCoincident: dist === 0,
    surfacesIntersect: null,
    endpointA: {
      role: "A",
      pointLPS: pointA,
      feature: "point",
      label: labelA,
      frameId: FRAME_ID,
      sourceArtifact: { id: `lm-${id}-a`, revision: 1 },
      sourceKind: "annotation",
      triangleIndex: null,
      barycentricCoords: null,
      segmentId: null,
    },
    endpointB: {
      role: "B",
      pointLPS: pointB,
      feature: "point",
      label: labelB,
      frameId: FRAME_ID,
      sourceArtifact: { id: `lm-${id}-b`, revision: 1 },
      sourceKind: "annotation",
      triangleIndex: null,
      barycentricCoords: null,
      segmentId: null,
    },
    algorithmId: SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
    algorithmVersion: SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
    engineVersion: "0.1.0",
    vtkVersion: null,
    approximationMode: null,
    isApproximation: false,
    approximationSemantics: "exact-euclidean-lps",
    precisionMm: 1e-12,
    toleranceMm: 1e-6,
    maxErrorBoundMm: 1e-12,
    distanceLowerBoundMm: dist,
    distanceUpperBoundMm: dist,
    errorModelDescription: "IEEE 754 float64 Euclidean norm",
    simplificationParameters: null,
    sourceProvenance: [
      {
        role: "A",
        kind: "annotation",
        artifact: { id: `lm-${id}-a`, revision: 1 },
        contentSha256: SHA_A,
        frameId: FRAME_ID,
        label: labelA,
        segmentId: null,
        sourceSegmentation: null,
        sourceLogicalMaskSha256: null,
        surfaceSha256: null,
        referenceArtifact: VOL_REF,
        localPoint: null,
        localCoordinateSystem: null,
        appliedTransforms: null,
      },
      {
        role: "B",
        kind: "annotation",
        artifact: { id: `lm-${id}-b`, revision: 1 },
        contentSha256: SHA_A,
        frameId: FRAME_ID,
        label: labelB,
        segmentId: null,
        sourceSegmentation: null,
        sourceLogicalMaskSha256: null,
        surfaceSha256: null,
        referenceArtifact: VOL_REF,
        localPoint: null,
        localCoordinateSystem: null,
        appliedTransforms: null,
      },
    ],
    sources: [
      { id: `lm-${id}-a`, revision: 1 },
      { id: `lm-${id}-b`, revision: 1 },
    ],
    isHistorical: false,
    staleSources: [],
    diagnostics: [],
    resultDigestSha256: SHA_A,
    jobId: `job-${id}`,
    computedAt: NOW,
  }
}

interface CanvasDrawLogEntry {
  readonly strokeStyle: string
  readonly lineDash: readonly number[]
  readonly text?: string
}

function createCanvasTrackingSpy() {
  const overlayOpsByCanvas = new WeakMap<HTMLCanvasElement, CanvasDrawLogEntry[]>()
  const offscreenPutByCanvas = new Map<HTMLCanvasElement, number[]>()

  const origGetContext = HTMLCanvasElement.prototype.getContext
  const spy = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(function (this: HTMLCanvasElement, kind: string) {
      if (kind !== "2d") return origGetContext.call(this, kind as never)
      const canvas = this
      const ops: CanvasDrawLogEntry[] = []
      if (!overlayOpsByCanvas.has(canvas)) {
        overlayOpsByCanvas.set(canvas, ops)
      }
      const log = overlayOpsByCanvas.get(canvas)!
      let strokeStyle = "#000000"
      let fillStyle = "#000000"
      let lineDash: number[] = []
      const ctx = {
        get strokeStyle() {
          return strokeStyle
        },
        set strokeStyle(v: string) {
          strokeStyle = v
        },
        get fillStyle() {
          return fillStyle
        },
        set fillStyle(v: string) {
          fillStyle = v
        },
        lineWidth: 1,
        globalAlpha: 1,
        font: "",
        imageSmoothingEnabled: true,
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        closePath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        arc: vi.fn(),
        ellipse: vi.fn(),
        fill: vi.fn(),
        fillRect: vi.fn(),
        clearRect: vi.fn(),
        strokeRect: vi.fn(),
        drawImage: vi.fn(),
        setLineDash: vi.fn((dash: number[]) => {
          lineDash = [...dash]
        }),
        stroke: vi.fn(() => {
          log.push({ strokeStyle, lineDash: [...lineDash] })
        }),
        fillText: vi.fn((text: string) => {
          log.push({ strokeStyle: fillStyle, lineDash: [...lineDash], text })
        }),
        createImageData: vi.fn((w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        })),
        putImageData: vi.fn((img: { data: Uint8ClampedArray }) => {
          let sum = 0
          for (let i = 0; i < img.data.length; i += 17) sum = (sum + img.data[i]) | 0
          const arr = offscreenPutByCanvas.get(canvas) ?? []
          arr.push(sum)
          offscreenPutByCanvas.set(canvas, arr)
        }),
      }
      return ctx as unknown as CanvasRenderingContext2D
    })

  return {
    overlayOpsByCanvas,
    offscreenPutByCanvas,
    restore: () => spy.mockRestore(),
  }
}

function createMockStudioClient(options?: {
  preExistingDistances?: readonly SpatialDistanceOutput[]
}) {
  const callOrder: string[] = []
  const createPointCalls: Array<Record<string, unknown>> = []
  const distanceCalls: Array<Record<string, unknown>> = []
  const landmarksById = new Map<string, { ref: ArtifactRef; pointLPS: Vec3; label: string }>()
  const persistedDistances = new Map<string, SpatialDistanceOutput>()
  for (const d of options?.preExistingDistances ?? []) {
    persistedDistances.set(d.measurement.id, d)
  }

  let lmSeq = 0
  let distSeq = 0

  const grid = makeC1Grid()
  const [nx, ny, nz] = grid.dimensionsXYZ
  const rawCt = new Int16Array(nx * ny * nz).fill(1024)
  const rawBytes = new Uint8Array(rawCt.buffer)

  const pc = {
    artifacts: {
      list: vi.fn(async (params?: { kind?: string }) => {
        if (params?.kind === "measurement") {
          return {
            items: [...persistedDistances.values()].map((d) => ({
              id: d.measurement.id,
              kind: "measurement",
              latestRevision: d.measurement.revision,
              name: `Distance ${d.measurement.id}`,
            })),
          }
        }
        if (params?.kind === "annotation") {
          return {
            items: [...landmarksById.values()].map((lm) => ({
              id: lm.ref.id,
              kind: "annotation",
              latestRevision: lm.ref.revision,
              name: lm.label,
            })),
          }
        }
        return { items: [] }
      }),
      getRevision: vi.fn(async (id: string, rev: number) => {
        const dist = persistedDistances.get(id)
        if (dist) {
          return {
            artifactRef: { id, revision: rev },
            payload: {
              ...dist,
              kind: "measurement",
              measurementKind: SPATIAL_DISTANCE_MEASUREMENT_KIND,
              isHistoricalAtComputation: false,
              staleSourcesAtComputation: [],
              diagnosticsAtComputation: [],
            },
          }
        }
        const lm = landmarksById.get(id)
        if (lm) {
          return {
            artifactRef: lm.ref,
            payload: {
              schemaVersion: 1,
              kind: "annotation",
              annotationKind: "point-landmark",
              label: lm.label,
              description: null,
              pointLPS: lm.pointLPS,
              frameId: FRAME_ID,
              dicomFrameOfReferenceUID: FRAME_ID,
              coordinateSystem: "LPS",
              unit: "mm",
              referenceArtifact: VOL_REF,
              referenceArtifactKind: "volume",
              referenceArtifactContentSha256: SHA_A,
              segmentId: null,
              localPoint: null,
              localCoordinateSystem: null,
              appliedTransforms: null,
              createdAt: NOW,
            },
          }
        }
        if (id === VOL_REF.id) {
          const volAsset = {
            assetId: "asset-c1-ct",
            sha256: SHA_A,
            mediaType: "application/octet-stream",
            byteLength: rawBytes.byteLength,
          }
          return {
            artifactRef: VOL_REF,
            assets: [volAsset],
            revision: {
              payload: {
                schemaVersion: 1,
                kind: "volume",
                grid,
                arrayDescriptor: {
                  schemaVersion: 1,
                  dtype: "int16",
                  endianness: "little",
                  memoryOrder: "zyx",
                  storageOrder: "x-fastest",
                  shapeZYX: [nz, ny, nx],
                  byteOffset: 0,
                  byteLength: rawBytes.byteLength,
                },
                rescaleSlope: 1,
                rescaleIntercept: -1024,
              },
              assetBindings: [{ role: "volume-data", asset: volAsset }],
            },
            payload: {
              schemaVersion: 1,
              kind: "volume",
              grid,
              arrayDescriptor: {
                schemaVersion: 1,
                dtype: "int16",
                endianness: "little",
                memoryOrder: "zyx",
                storageOrder: "x-fastest",
                shapeZYX: [nz, ny, nx],
                byteOffset: 0,
                byteLength: rawBytes.byteLength,
              },
              rescaleSlope: 1,
              rescaleIntercept: -1024,
            },
          }
        }
        return { artifactRef: { id, revision: rev }, payload: {} }
      }),
    },
    volumes: {
      readAxialSlice: vi.fn(async (_volId: string, _rev: number, z: number) => {
        const slicePixels = nx * ny
        const sliceVals = rawCt.slice(z * slicePixels, (z + 1) * slicePixels)
        return {
          sliceIndex: z,
          width: nx,
          height: ny,
          dtype: "int16" as const,
          rawValues: sliceVals,
          rescaleSlope: 1,
          rescaleIntercept: -1024,
          byteLength: sliceVals.byteLength,
        }
      }),
    },
    assets: {
      read: vi.fn(async (_assetId: string, opts?: { range?: string }) => {
        if (opts?.range) {
          const m = /bytes=(\d+)-(\d+)/.exec(opts.range)
          if (m) {
            return {
              bytes: rawBytes.slice(Number(m[1]), Number(m[2]) + 1),
              mediaType: "application/octet-stream",
            }
          }
        }
        return { bytes: rawBytes, mediaType: "application/octet-stream" }
      }),
    },
    segmentations: {
      inspect: vi.fn(async () => ({
        segmentationLogicalDigestSha256: SHA_A,
        segments: [{ segmentId: "seg-1-liver", logicalMaskSha256: SHA_A }],
      })),
      readMask: vi.fn(async () => ({
        maskBase64: "",
        rowStrideBytes: 2,
        dimensionsXYZ: [nx, ny, 1],
      })),
    },
    annotations: {
      createPoint: vi.fn(async (input: Record<string, unknown>) => {
        callOrder.push(`annotation.createPoint:${String(input.idempotencyKey ?? "")}`)
        createPointCalls.push(input)
        const id = `lm-studio-${++lmSeq}`
        const ref: ArtifactRef = { id, revision: 1 }
        const pt = input.pointLPS as Vec3
        const label = String(input.label ?? `Point_${lmSeq}`)
        landmarksById.set(id, { ref, pointLPS: [...pt], label })
        return {
          annotation: ref,
          replayed: false,
          output: {
            schemaVersion: 1,
            workspaceId: "ws-c1-studio",
            projectId: "proj-c1-studio",
            annotation: ref,
            annotationAsset: {
              assetId: `asset-${id}`,
              sha256: SHA_A,
              mediaType: "application/json",
              byteLength: 256,
            },
            contentSha256: SHA_A,
            annotationKind: "point-landmark",
            label,
            description: null,
            pointLPS: [...pt],
            frameId: FRAME_ID,
            dicomFrameOfReferenceUID: FRAME_ID,
            coordinateSystem: "LPS",
            unit: "mm",
            referenceArtifact: VOL_REF,
            referenceArtifactKind: "volume",
            referenceArtifactContentSha256: SHA_A,
            segmentId: null,
            isHistorical: false,
            latestReferenceRevision: 1,
            localPoint: null,
            localCoordinateSystem: null,
            appliedTransforms: null,
            createdAt: NOW,
          },
        }
      }),
    },
    spatial: {
      distance: vi.fn(async (input: Record<string, unknown>) => {
        callOrder.push(`spatial.distance:${String(input.idempotencyKey ?? "")}`)
        distanceCalls.push(input)
        const opA = input.pointA as { kind: string; annotation?: ArtifactRef; pointLPS?: Vec3 }
        const opB = input.pointB as { kind: string; annotation?: ArtifactRef; pointLPS?: Vec3 }
        const ptA =
          opA.kind === "landmark" && opA.annotation
            ? landmarksById.get(opA.annotation.id)!.pointLPS
            : opA.pointLPS!
        const ptB =
          opB.kind === "landmark" && opB.annotation
            ? landmarksById.get(opB.annotation.id)!.pointLPS
            : opB.pointLPS!
        const id = `meas-studio-${++distSeq}`
        const out = makeDistanceOutput(id, 1, ptA, ptB)
        persistedDistances.set(id, out)
        return {
          jobId: `job-${id}`,
          status: "succeeded",
          waitForResult: vi.fn(async () => ({
            measurement: out.measurement,
            distanceMm: out.distanceMm,
            pointA: out.pointA,
            pointB: out.pointB,
            output: out,
          })),
        }
      }),
      inspectDistance: vi.fn(async (ref: ArtifactRef) => {
        const found = persistedDistances.get(ref.id)
        if (!found) throw new Error(`Distance ${ref.id} not found`)
        return {
          ...found,
          name: `Distance ${ref.id}`,
          isHistoricalAtComputation: false,
          staleSourcesAtComputation: [],
        }
      }),
    },
    scenes: { list: vi.fn(async () => ({ items: [] })) },
    comments: { list: vi.fn(async () => ({ items: [] })) },
    reviews: { list: vi.fn(async () => ({ items: [] })) },
    runs: { list: vi.fn(async () => ({ items: [] })) },
    viewSessions: {
      register: vi.fn(async () => ({})),
      unregister: vi.fn(async () => ({})),
      disconnect: vi.fn(async () => ({})),
      heartbeat: vi.fn(async () => ({})),
      setMode: vi.fn(async () => ({})),
    },
    events: {
      readSnapshot: vi.fn(async () => ({ events: [], latestSequence: 0 })),
    },
  }

  const client = {
    projects: {
      open: vi.fn(() => pc),
    },
  } as unknown as MedicalSpatialClient

  return { client, callOrder, createPointCalls, distanceCalls }
}

function getCanvasClickCoordsForVoxel(
  canvas: HTMLCanvasElement,
  grid: RegularGrid,
  plane: "axial" | "coronal" | "sagittal",
  voxelU: number,
  voxelV: number,
): { clientX: number; clientY: number } {
  const stage = canvas.parentElement!
  const w = plane === "axial" ? 640 : 420
  const h = plane === "axial" ? 520 : 320
  stage.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
  canvas.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
  const desc = describePlaneGeometry(grid, plane)
  const drawRect = computeViewportDrawRect(w, h, desc, 1, [0, 0], 28)
  const [x, y] = mapImagePixelToLocalPoint(voxelU, voxelV, drawRect, desc)
  return { clientX: x, clientY: y }
}

describe("C1: Studio Canvas 2D Interactive 2-Point Distance Tool (Hotkey R)", () => {
  let host: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    host = document.createElement("div")
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    vi.restoreAllMocks()
  })

  it("pure geometry helpers compute exact 5.000000 mm for same-slice & cross-slice 3D oblique picks and plane projections", () => {
    const grid = makeC1Grid()
    const pickA = pickPointLPSOnPlane(grid, "axial", 4, [3, 8])
    const pickBSame = pickPointLPSOnPlane(grid, "axial", 4, [7, 5])
    const pickBOblique = pickPointLPSOnPlane(grid, "axial", 8, [6, 8])

    expect(pickA.pointLPS).toEqual([3, -12, 4])
    expect(pickBSame.pointLPS).toEqual([7, -15, 4])
    expect(pickBOblique.pointLPS).toEqual([6, -12, 8])

    expect(Math.abs(computeDistance3DLPSMm(pickA.pointLPS, pickBSame.pointLPS) - 5.0)).toBeLessThanOrEqual(1e-6)
    expect(Math.abs(computeDistance3DLPSMm(pickA.pointLPS, pickBOblique.pointLPS) - 5.0)).toBeLessThanOrEqual(1e-6)

    const projSame = projectDistanceSegmentToPlane(grid, "axial", 4, pickA.pointLPS, pickBSame.pointLPS)
    expect(projSame.isOblique3D).toBe(false)
    expect(projSame.endpointAOnCurrentSlice).toBe(true)
    expect(projSame.endpointBOnCurrentSlice).toBe(true)
    expect(Math.abs(projSame.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)

    const projOblique = projectDistanceSegmentToPlane(grid, "axial", 6, pickA.pointLPS, pickBOblique.pointLPS)
    expect(projOblique.isOblique3D).toBe(true)
    expect(projOblique.intersectsCurrentSlice).toBe(true)
    expect(projOblique.endpointAOnCurrentSlice).toBe(false)
    expect(projOblique.endpointBOnCurrentSlice).toBe(false)
    expect(Math.abs(projOblique.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
  })

  it("binds hotkey R to measure-distance (preserving M for MPR/Refine), renders amber preview without polluting offscreenRef, commits serial createPoint x2 + spatial.distance, preserves W/L & zoom invariance, and supports Escape cancel", async () => {
    const canvasSpy = createCanvasTrackingSpy()
    const grid = makeC1Grid()
    const study = makeStudyItem(grid)
    const mock = createMockStudioClient()

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={mock.client}
          workspaceId="ws-c1-studio"
          study={study}
          sliceIndex={4}
          activeDraftId={null}
          onSliceChange={vi.fn()}
          onSelectDraft={vi.fn()}
          onCreateDraft={vi.fn()}
          onOpenImportSeg={vi.fn()}
          onReturnToProject={vi.fn()}
          onRefreshStudy={vi.fn(async () => {})}
        />,
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })

    // 1. Hotkey M still toggles MPR <-> Refine!
    const workspaceRoot = host.querySelector('[data-testid="study-workspace-view"]') as HTMLElement
    expect(workspaceRoot).toBeTruthy()
    const initialMode = workspaceRoot.getAttribute("data-view-mode")
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }))
    })
    expect(workspaceRoot.getAttribute("data-view-mode")).not.toBe(initialMode)
    // Toggle back to MPR
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }))
    })
    expect(workspaceRoot.getAttribute("data-view-mode")).toBe(initialMode)

    // 2. Toolbar button exists & Hotkey R activates "measure-distance"
    const measureBtn = host.querySelector(
      '[data-testid="tool-measure-distance-btn"]',
    ) as HTMLButtonElement
    expect(measureBtn).toBeTruthy()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }))
    })
    expect(workspaceRoot.getAttribute("data-active-tool")).toBe("measure-distance")
    expect(measureBtn.getAttribute("aria-pressed")).toBe("true")

    const axialCanvas = host.querySelector(
      '[data-testid="axial-slice-canvas"]',
    ) as HTMLCanvasElement
    expect(axialCanvas).toBeTruthy()

    // 3. Test Escape cancellation of in-progress Point A pick
    const ptA = getCanvasClickCoordsForVoxel(axialCanvas, grid, "axial", 3, 8)
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 1,
          clientX: ptA.clientX,
          clientY: ptA.clientY,
          bubbles: true,
        }),
      )
    })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(mock.createPointCalls).toHaveLength(0)
    expect(mock.distanceCalls).toHaveLength(0)

    // 4. Same-slice 2-point pick: Point A -> hover dashed amber preview (canvasRef only, NEVER touching offscreenRef) -> Point B commits serially!
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 2,
          clientX: ptA.clientX,
          clientY: ptA.clientY,
          bubbles: true,
        }),
      )
    })

    const ptB = getCanvasClickCoordsForVoxel(axialCanvas, grid, "axial", 7, 5)
    const baselineHashesByOffscreen = new Map<HTMLCanvasElement, number>()
    for (const [offCanvas, hashes] of canvasSpy.offscreenPutByCanvas.entries()) {
      baselineHashesByOffscreen.set(offCanvas, hashes[hashes.length - 1]!)
    }
    const drawLog = canvasSpy.overlayOpsByCanvas.get(axialCanvas) ?? []
    drawLog.length = 0

    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointermove", {
          pointerId: 2,
          clientX: ptB.clientX,
          clientY: ptB.clientY,
          bubbles: true,
        }),
      )
    })

    // Dashed amber preview + live 5.00 mm readout rendered strictly on canvasRef
    expect(
      drawLog.some(
        (entry) =>
          entry.strokeStyle === "#f59e0b" && entry.lineDash.length >= 2,
      ),
    ).toBe(true)
    expect(
      drawLog.some(
        (entry) => typeof entry.text === "string" && entry.text.includes("5.00 mm"),
      ),
    ).toBe(true)
    // Every offscreenRef canvas pixel buffer remained bit-identical (NEVER polluted by distance preview!)
    for (const [offCanvas, hashes] of canvasSpy.offscreenPutByCanvas.entries()) {
      const before = baselineHashesByOffscreen.get(offCanvas)
      if (before !== undefined) {
        expect(hashes[hashes.length - 1]).toBe(before)
      }
    }

    // Click Point B -> serial annotation.createPoint x2 + spatial.distance!
    drawLog.length = 0
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 2,
          clientX: ptB.clientX,
          clientY: ptB.clientY,
          bubbles: true,
        }),
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(mock.createPointCalls).toHaveLength(2)
    expect(mock.distanceCalls).toHaveLength(1)
    // Strict serial call order with deterministic idempotency keys
    expect(mock.callOrder[0]).toMatch(/^annotation\.createPoint:.*:pt-a$/)
    expect(mock.callOrder[1]).toMatch(/^annotation\.createPoint:.*:pt-b$/)
    expect(mock.callOrder[2]).toMatch(/^spatial\.distance:.*:dist$/)
    expect(mock.createPointCalls[0]?.pointLPS).toEqual([3, -12, 4])
    expect(mock.createPointCalls[1]?.pointLPS).toEqual([7, -15, 4])

    // Overlay upgraded to solid emerald Core [meas-studio-1@1]
    expect(
      drawLog.some(
        (entry) =>
          entry.strokeStyle === "#34d399" && entry.lineDash.length === 0,
      ),
    ).toBe(true)
    expect(
      drawLog.some(
        (entry) =>
          typeof entry.text === "string" &&
          entry.text.includes("Core [meas-studio-1@1]") &&
          entry.text.includes("5.00 mm"),
      ),
    ).toBe(true)

    // 5. Cross-slice 3D oblique pick: Point A at z=4 [3,8,4], step axial to z=8, Point B at [6,8,8] -> exact 5.000000 mm!
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 3,
          clientX: ptA.clientX,
          clientY: ptA.clientY,
          bubbles: true,
        }),
      )
    })
    // Step 4 slices forward (z: 4 -> 8) via ArrowUp
    for (let s = 0; s < 4; s += 1) {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
      })
    }
    const ptBOblique = getCanvasClickCoordsForVoxel(axialCanvas, grid, "axial", 6, 8)
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 3,
          clientX: ptBOblique.clientX,
          clientY: ptBOblique.clientY,
          bubbles: true,
        }),
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(mock.createPointCalls).toHaveLength(4)
    expect(mock.distanceCalls).toHaveLength(2)
    expect(mock.createPointCalls[2]?.pointLPS).toEqual([3, -12, 4])
    expect(mock.createPointCalls[3]?.pointLPS).toEqual([6, -12, 8])

    // 6. Cross-plane 3D oblique pick: Point A on Axial (z=8 -> voxel [3,8,8] = LPS [3,-12,8]),
    //    Point B on Coronal (y=8, u=6, v=nz-1-4=7 -> voxel [6,8,4] = LPS [6,-12,4]) -> dx=3, dy=0, dz=-4 -> 5.000000 mm!
    const coronalCanvas = host.querySelector(
      '[data-testid="mpr-canvas-coronal"]',
    ) as HTMLCanvasElement
    expect(coronalCanvas).toBeTruthy()
    const ptAAxialZ8 = getCanvasClickCoordsForVoxel(axialCanvas, grid, "axial", 3, 8)
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 4,
          clientX: ptAAxialZ8.clientX,
          clientY: ptAAxialZ8.clientY,
          bubbles: true,
        }),
      )
    })
    // On Coronal (width=16, height=12, flipZ=true), z=4 maps to v = 12 - 1 - 4 = 7
    const ptBCoronal = getCanvasClickCoordsForVoxel(coronalCanvas, grid, "coronal", 6, 7)
    await act(async () => {
      coronalCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 4,
          clientX: ptBCoronal.clientX,
          clientY: ptBCoronal.clientY,
          bubbles: true,
        }),
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(mock.createPointCalls).toHaveLength(6)
    expect(mock.distanceCalls).toHaveLength(3)
    expect(mock.createPointCalls[4]?.pointLPS).toEqual([3, -12, 8])
    expect(mock.createPointCalls[5]?.pointLPS).toEqual([6, -12, 4])

    // Open Inspector Tab 2 ("测量与 3D") and verify GeometryWorkbenchPanel visibly lists all 5.000000 mm records (NO hidden ancestor!)
    const geomTabBtn = host.querySelector(
      '[data-testid="inspector-rail-tab-analysis"]',
    ) as HTMLButtonElement | null
    expect(geomTabBtn).toBeTruthy()
    expect(geomTabBtn!.textContent).toContain("测量与 3D")
    await act(async () => {
      geomTabBtn!.click()
    })
    const historyItem = host.querySelector(
      '[data-testid="distance-history-item-meas-studio-3"]',
    ) as HTMLElement | null
    expect(historyItem).toBeTruthy()
    expect(hasHiddenAncestor(historyItem)).toBe(false)
    expect(
      Math.abs(Number(historyItem?.getAttribute("data-distance-mm")) - 5.0),
    ).toBeLessThanOrEqual(1e-6)

    // 7. W/L & Zoom invariance: zoom in and right-click drag W/L, verify committed measurement LPS & mm are unchanged
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }))
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", { button: 2, pointerId: 5, clientX: 100, clientY: 100, bubbles: true }),
      )
      axialCanvas.dispatchEvent(
        new PointerEvent("pointermove", { button: 2, pointerId: 5, clientX: 180, clientY: 140, bubbles: true }),
      )
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerup", { button: 2, pointerId: 5, clientX: 180, clientY: 140, bubbles: true }),
      )
    })
    const afterWlZoomItem = host.querySelector(
      '[data-testid="distance-history-item-meas-studio-3"]',
    ) as HTMLElement | null
    expect(
      Math.abs(Number(afterWlZoomItem?.getAttribute("data-distance-mm")) - 5.0),
    ).toBeLessThanOrEqual(1e-6)
    expect(afterWlZoomItem?.getAttribute("data-point-a-lps")).toBe("3,-12,8")
    expect(afterWlZoomItem?.getAttribute("data-point-b-lps")).toBe("6,-12,4")
  })

  it("enforces read-only local preview guard (0 Core writes) and hydrates pre-existing CLI/SDK Core measurements on load", async () => {
    const canvasSpy = createCanvasTrackingSpy()
    const grid = makeC1Grid()
    const study = makeStudyItem(grid)
    const preExisting = makeDistanceOutput(
      "meas-from-cli-5mm",
      1,
      [3, -12, 4],
      [7, -15, 4],
      "Slicer_F1",
      "Slicer_F2",
    )
    const mock = createMockStudioClient({ preExistingDistances: [preExisting] })

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={mock.client}
          workspaceId="ws-c1-studio"
          study={study}
          sliceIndex={4}
          activeDraftId={null}
          readOnly={true}
          availableOperationIds={["workspace.inspect", "spatial.inspectDistance"]}
          onSliceChange={vi.fn()}
          onSelectDraft={vi.fn()}
          onCreateDraft={vi.fn()}
          onOpenImportSeg={vi.fn()}
          onReturnToProject={vi.fn()}
          onRefreshStudy={vi.fn(async () => {})}
        />,
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })

    // Pre-existing CLI/SDK measurement hydrated automatically & drawn on canvasRef!
    const axialCanvas = host.querySelector(
      '[data-testid="axial-slice-canvas"]',
    ) as HTMLCanvasElement
    const drawLog = canvasSpy.overlayOpsByCanvas.get(axialCanvas) ?? []
    expect(
      drawLog.some(
        (entry) =>
          typeof entry.text === "string" &&
          entry.text.includes("Core [meas-from-cli-5mm@1]") &&
          entry.text.includes("5.00 mm"),
      ),
    ).toBe(true)

    // Activate measure-distance in read-only mode & pick 2 points
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }))
    })
    const ptA = getCanvasClickCoordsForVoxel(axialCanvas, grid, "axial", 3, 8)
    const ptB = getCanvasClickCoordsForVoxel(axialCanvas, grid, "axial", 7, 5)
    drawLog.length = 0

    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 9,
          clientX: ptA.clientX,
          clientY: ptA.clientY,
          bubbles: true,
        }),
      )
    })
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 9,
          clientX: ptB.clientX,
          clientY: ptB.clientY,
          bubbles: true,
        }),
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })

    // Read-only mode MUST make 0 Core write calls while rendering local ephemeral preview!
    expect(mock.createPointCalls).toHaveLength(0)
    expect(mock.distanceCalls).toHaveLength(0)
    expect(
      drawLog.some(
        (entry) =>
          entry.strokeStyle === "#f59e0b" &&
          typeof entry.text === "string" &&
          entry.text.includes("5.00 mm"),
      ),
    ).toBe(true)
  })

  it("guards against concurrent distance picks while a commit is in-flight and clears stuck preview on failed commit", async () => {
    const grid = makeC1Grid()
    const study = makeStudyItem(grid)
    const mock = createMockStudioClient()

    let rejectFirstDistance!: (err: Error) => void
    const openedPc = (mock.client.projects.open as ReturnType<typeof vi.fn>)()
    openedPc.spatial.distance = vi.fn(
      () =>
        new Promise((_res, rej) => {
          rejectFirstDistance = rej
        }),
    )

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={mock.client}
          workspaceId="ws-c1-studio"
          study={study}
          sliceIndex={4}
          activeDraftId={null}
          onSliceChange={vi.fn()}
          onSelectDraft={vi.fn()}
          onCreateDraft={vi.fn()}
          onOpenImportSeg={vi.fn()}
          onReturnToProject={vi.fn()}
          onRefreshStudy={vi.fn(async () => {})}
        />,
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })

    // Switch to Tab 2 ("测量与 3D") so geometry overlay status badge is mounted & visible
    const tab2Btn = host.querySelector(
      '[data-testid="inspector-rail-tab-analysis"]',
    ) as HTMLButtonElement
    await act(async () => {
      tab2Btn.click()
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }))
    })

    const axialCanvas = host.querySelector(
      '[data-testid="axial-slice-canvas"]',
    ) as HTMLCanvasElement
    const ptA = getCanvasClickCoordsForVoxel(axialCanvas, grid, "axial", 3, 8)
    const ptB = getCanvasClickCoordsForVoxel(axialCanvas, grid, "axial", 7, 5)

    // Pick 1 -> starts Core commit (held pending in spatial.distance)
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 1, clientX: ptA.clientX, clientY: ptA.clientY, bubbles: true }),
      )
    })
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 1, clientX: ptB.clientX, clientY: ptB.clientY, bubbles: true }),
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(mock.createPointCalls).toHaveLength(2)
    expect(openedPc.spatial.distance).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="geometry-overlay-status-badge"]')).toBeTruthy()

    // Attempt a competing concurrent Pick 2 while Pick 1 is in-flight -> MUST be guarded (0 extra createPoint calls!)
    await act(async () => {
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 2, clientX: ptA.clientX, clientY: ptA.clientY, bubbles: true }),
      )
      axialCanvas.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 2, clientX: ptB.clientX, clientY: ptB.clientY, bubbles: true }),
      )
    })
    expect(mock.createPointCalls).toHaveLength(2)

    // Fail the in-flight commit -> stuck "提交中预览" overlay MUST be cleared and error alert rendered!
    await act(async () => {
      rejectFirstDistance(new Error("Simulated Core write failure"))
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(host.querySelector('[data-testid="geometry-overlay-status-badge"]')).toBeNull()
    expect(host.querySelector('[data-testid="geometry-error-alert"]')).toBeTruthy()
  })

  it(
    "live Core E2E: Studio hydrates a real SDK-committed 5.000000 mm measurement visibly in Tab 2 (测量与 3D) and commits a new interactive 2-point 5.000000 mm distance directly to live Core",
    async () => {
      const wsDir = mkdtempSync(join(tmpdir(), "ms-studio-c1-live-ws-"))
      const impDir = mkdtempSync(join(tmpdir(), "ms-studio-c1-live-imp-"))
      mkdirSync(impDir, { recursive: true })
      const niftiPath = join(impDir, "studio-c1-ct.nii.gz")
      execFileSync(
        resolveEnginePython(),
        [
          "-c",
          `import numpy as np, SimpleITK as sitk
arr = np.full((12, 16, 16), -100, dtype=np.int16)
arr[4:8, 4:12, 4:12] = 77
img = sitk.GetImageFromArray(arr)
img.SetSpacing((1.0, 1.0, 1.0))
img.SetOrigin((0.0, -20.0, 0.0))
sitk.WriteImage(img, ${JSON.stringify(niftiPath)})`,
        ],
        { cwd: ENGINE_DIR, stdio: "pipe", timeout: 60_000 },
      )

      const token = "studio-c1-live-session-token"
      const workspaceId = "ws-studio-c1-live"
      const browserOrigin =
        typeof window !== "undefined" &&
        window.location?.origin &&
        window.location.origin !== "null"
          ? window.location.origin
          : "http://localhost:3000"
      const script = `
import { ensureWorkspaceService } from ${JSON.stringify(SERVER_MANAGER_URL)};
import { SERVICE_PERMISSIONS } from ${JSON.stringify(CONTRACTS_URL)};
const svc = await ensureWorkspaceService({
  workspaceDir: process.env.MS_LIVE_WS_DIR,
  workspaceId: ${JSON.stringify(workspaceId)},
  hostName: "studio-c1-live",
  mode: "standalone",
  port: 0,
  persistentWorker: true,
  allowedOrigins: [${JSON.stringify(browserOrigin)}],
  allowedImportRoots: [process.env.MS_LIVE_IMP_DIR],
  initialCredentials: [{
    token: ${JSON.stringify(token)},
    principal: {
      schemaVersion: 1,
      actorId: "studio-c1-tester",
      principalKind: "browser",
      origin: ${JSON.stringify(browserOrigin)},
      allowedWorkspaces: [${JSON.stringify(workspaceId)}],
      allowedProjects: ["*"],
      permissions: Object.values(SERVICE_PERMISSIONS),
    },
  }],
});
process.stdout.write(JSON.stringify({ baseUrl: svc.baseUrl }) + "\\n");
process.stdin.resume();
process.stdin.on("end", async () => {
  await svc.stop();
  process.exit(0);
});
`
      const child: ChildProcess = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: REPO_ROOT,
        env: { ...process.env, MS_LIVE_WS_DIR: wsDir, MS_LIVE_IMP_DIR: impDir },
        stdio: ["pipe", "pipe", "pipe"],
      })

      try {
        const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
          let buf = ""
          let errBuf = ""
          const timer = setTimeout(() => rejectUrl(new Error(`Timeout: ${errBuf}`)), 30_000)
          child.stdout!.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8")
            const nl = buf.indexOf("\n")
            if (nl !== -1) {
              clearTimeout(timer)
              resolveUrl((JSON.parse(buf.slice(0, nl)) as { baseUrl: string }).baseUrl)
            }
          })
          child.stderr!.on("data", (c: Buffer) => {
            errBuf += c.toString("utf8")
          })
        })

        const liveClient = createClient({
          baseUrl,
          sessionToken: token,
          origin: browserOrigin,
          workspaceId,
        })
        const projRes = await liveClient.projects.create({
          name: "Studio Live C1",
          projectId: "proj-studio-c1-live",
          idempotencyKey: "studio-c1-live-proj",
        })
        const pc = liveClient.projects.open(projRes.projectId)
        const volImp = await pc.nifti.importVolume({
          source: { kind: "path", path: niftiPath },
          idempotencyKey: "studio-c1-live-vol",
        })

        // Submit pre-existing 5.000000 mm measurement via SDK before Studio mounts!
        const lmA = await pc.annotations.createPoint({
          label: "Live_SDK_A",
          pointLPS: [3, -12, 4],
          referenceArtifact: volImp.volume,
          idempotencyKey: "studio-c1-live-pre-a",
        })
        const lmB = await pc.annotations.createPoint({
          label: "Live_SDK_B",
          pointLPS: [7, -15, 4],
          referenceArtifact: volImp.volume,
          idempotencyKey: "studio-c1-live-pre-b",
        })
        const preDist = await (
          await pc.spatial.distance({
            definition: "point-to-point",
            pointA: { kind: "landmark", annotation: lmA.annotation },
            pointB: { kind: "landmark", annotation: lmB.annotation },
            idempotencyKey: "studio-c1-live-pre-dist",
          })
        ).waitForResult()

        const liveGrid = volImp.regularGrid
        const liveStudy: StudioStudyItem = {
          key: `${projRes.projectId}:${volImp.volume.id}@${volImp.volume.revision}`,
          projectId: projRes.projectId,
          projectName: "Studio Live C1",
          name: "Studio Live CT",
          modality: "CT",
          studyRef: null,
          volumeRef: volImp.volume,
          dimensionsXYZ: liveGrid.dimensionsXYZ,
          sliceCount: liveGrid.dimensionsXYZ[2],
          spacingMm: [1, 1, 1],
          frameId: liveGrid.spatial.frameId,
          regularGrid: liveGrid,
          huRange: { min: -1024, max: 1000 },
          sourceSeriesDigestSha256: SHA_A,
          segmentations: [],
          drafts: [],
          status: "volume-only",
          updatedAt: NOW,
        }

        await act(async () => {
          root.render(
            <StudyWorkspaceView
              client={liveClient}
              workspaceId={workspaceId}
              study={liveStudy}
              sliceIndex={4}
              activeDraftId={null}
              onSliceChange={vi.fn()}
              onSelectDraft={vi.fn()}
              onCreateDraft={vi.fn()}
              onOpenImportSeg={vi.fn()}
              onReturnToProject={vi.fn()}
              onRefreshStudy={vi.fn(async () => {})}
            />,
          )
        })

        // Open Tab 2 ("测量与 3D") and wait for live Core hydration of pre-existing 5.000000 mm measurement!
        const tab2Btn = host.querySelector(
          '[data-testid="inspector-rail-tab-analysis"]',
        ) as HTMLButtonElement
        await act(async () => {
          tab2Btn.click()
        })

        await vi.waitFor(
          () => {
            const el = host.querySelector(
              `[data-testid="distance-history-item-${preDist.measurement.id}"]`,
            ) as HTMLElement | null
            expect(el).toBeTruthy()
            expect(hasHiddenAncestor(el)).toBe(false)
            expect(
              Math.abs(Number(el!.getAttribute("data-distance-mm")) - 5.0),
            ).toBeLessThanOrEqual(1e-6)
          },
          { timeout: 10_000 },
        )

        // Pick a NEW 2-point 5.000000 mm measurement on the Studio canvas -> commits directly to live Core!
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }))
        })
        const axialCanvas = host.querySelector(
          '[data-testid="axial-slice-canvas"]',
        ) as HTMLCanvasElement
        const ptA = getCanvasClickCoordsForVoxel(axialCanvas, liveGrid, "axial", 3, 8)
        const ptB = getCanvasClickCoordsForVoxel(axialCanvas, liveGrid, "axial", 7, 5)
        await act(async () => {
          axialCanvas.dispatchEvent(
            new PointerEvent("pointerdown", { button: 0, pointerId: 11, clientX: ptA.clientX, clientY: ptA.clientY, bubbles: true }),
          )
        })
        await act(async () => {
          axialCanvas.dispatchEvent(
            new PointerEvent("pointerdown", { button: 0, pointerId: 11, clientX: ptB.clientX, clientY: ptB.clientY, bubbles: true }),
          )
        })

        await vi.waitFor(
          () => {
            const items = host.querySelectorAll('[data-testid^="distance-history-item-"]')
            expect(items.length).toBeGreaterThanOrEqual(2)
          },
          { timeout: 10_000 },
        )

        // Verify the newly Studio-committed measurement directly in live Core via spatial.inspectDistance!
        const allItems = Array.from(
          host.querySelectorAll('[data-testid^="distance-history-item-"]'),
        ) as HTMLElement[]
        const newRefStr = allItems
          .map((el) => el.getAttribute("data-measurement-ref") ?? "")
          .find((ref) => ref && !ref.startsWith(`${preDist.measurement.id}@`))
        expect(newRefStr).toBeTruthy()
        const [newId, newRevStr] = newRefStr!.split("@")
        const inspectedInCore = await pc.spatial.inspectDistance({
          id: newId,
          revision: Number(newRevStr),
        })
        expect(Math.abs(inspectedInCore.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
        expect(inspectedInCore.unit).toBe("mm")
        expect(inspectedInCore.frameId).toBe(liveGrid.spatial.frameId)
      } finally {
        await act(async () => {
          root.unmount()
        })
        await new Promise((r) => setTimeout(r, 80))
        try {
          child.stdin?.end()
        } catch {
          // ignore
        }
        await new Promise<void>((res) => {
          const t = setTimeout(() => {
            try {
              child.kill("SIGKILL")
            } catch {
              // ignore
            }
            res()
          }, 5000)
          child.once("exit", () => {
            clearTimeout(t)
            res()
          })
        })
        rmSync(wsDir, { recursive: true, force: true })
        rmSync(impDir, { recursive: true, force: true })
      }
    },
    120_000,
  )
})

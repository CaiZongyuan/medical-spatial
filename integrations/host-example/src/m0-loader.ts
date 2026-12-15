import {
  CtDecodedSummarySchema,
  HuSampleSchema,
  type HuSample,
  type RegularGrid,
  SegmentDecodedSummarySchema,
  SurfaceReconstructionResultSchema,
} from "@medical-spatial/contracts"
import type {
  SegmentOverlayInput,
  SurfaceMeshInput,
  ViewerDatasetInput,
} from "@medical-spatial/imaging"

export interface LoadedM0DatasetResult {
  kind: "loaded"
  dataset: ViewerDatasetInput
  landmarks: HuSample[]
  sourceMode: "m0-real" | "synthetic"
}

export interface MissingM0DatasetResult {
  kind: "missing"
  reasonCode:
    | "QUANTITATIVE_BLOCKED_MISSING_INPUT"
    | "QUANTITATIVE_BLOCKED_INVALID_GEOMETRY"
  missingInputs: string[]
  message: string
}

export type M0DatasetLoadResult =
  | LoadedM0DatasetResult
  | MissingM0DatasetResult

const SEGMENT_COLORS: Record<number, [number, number, number]> = {
  1: [66, 185, 131], // Liver (emerald)
  2: [99, 179, 237], // Liver Remnant (sky)
  3: [159, 122, 234], // Hepatic (violet)
  4: [246, 173, 85], // Portal (amber)
  5: [242, 85, 96], // Tumor_1 (coral red)
}

function colorForSegment(segmentNumber: number): [number, number, number] {
  return SEGMENT_COLORS[segmentNumber] ?? [235, 195, 70]
}

function buildBoxSurfaceMesh(
  minLPS: [number, number, number],
  maxLPS: [number, number, number],
): { vertices: Float32Array; normals: Float32Array; indices: Uint32Array } {
  const [x0, y0, z0] = minLPS
  const [x1, y1, z1] = maxLPS
  const faces: Array<{
    n: [number, number, number]
    pts: Array<[number, number, number]>
  }> = [
    { n: [0, 0, 1], pts: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]] },
    { n: [0, 0, -1], pts: [[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]] },
    { n: [1, 0, 0], pts: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]] },
    { n: [-1, 0, 0], pts: [[x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0]] },
    { n: [0, 1, 0], pts: [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]] },
    { n: [0, -1, 0], pts: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]] },
  ]
  const verts: number[] = []
  const norms: number[] = []
  const idxs: number[] = []
  let base = 0
  for (const face of faces) {
    for (const pt of face.pts) {
      verts.push(pt[0], pt[1], pt[2])
      norms.push(face.n[0], face.n[1], face.n[2])
    }
    idxs.push(base, base + 1, base + 2, base, base + 2, base + 3)
    base += 4
  }
  return {
    vertices: new Float32Array(verts),
    normals: new Float32Array(norms),
    indices: new Uint32Array(idxs),
  }
}

/**
 * Self-contained deterministic overlapping Liver + Tumor_1 phantom so host-example
 * can always run cleanly from an empty directory without TCIA data.
 */
export function createSyntheticHostDataset(): LoadedM0DatasetResult {
  const nx = 48
  const ny = 48
  const nz = 32
  const grid: RegularGrid = {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId: "synthetic-m0-host-frame",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [nx, ny, nz],
    voxelToWorld: [
      1.5, 0, 0, -120,
      0, 1.5, 0, -120,
      0, 0, 2.0, -340,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }

  const total = nx * ny * nz
  const ctRawData = new Int16Array(total)
  const liverMask = new Uint8Array(total)
  const tumorMask = new Uint8Array(total)

  let liverCount = 0
  let tumorCount = 0
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z)
        const dxBody = (x - 24) / 20
        const dyBody = (y - 24) / 17
        let hu = -1000
        if (dxBody * dxBody + dyBody * dyBody <= 1.0) {
          hu = -40 // body soft tissue
        }
        const dxLiv = (x - 20) / 11
        const dyLiv = (y - 23) / 10
        const dzLiv = (z - 16) / 10
        if (dxLiv * dxLiv + dyLiv * dyLiv + dzLiv * dzLiv <= 1.0) {
          liverMask[idx] = 1
          liverCount += 1
          hu = 150
        }
        const dxTum = (x - 18) / 4.2
        const dyTum = (y - 21) / 4.2
        const dzTum = (z - 17) / 4.0
        if (dxTum * dxTum + dyTum * dyTum + dzTum * dzTum <= 1.0) {
          tumorMask[idx] = 1
          tumorCount += 1
          hu = 77
        }
        ctRawData[idx] = hu + 1024
      }
    }
  }

  const voxelVol = 1.5 * 1.5 * 2.0
  const liverMesh = buildBoxSurfaceMesh([-106.5, -100.5, -328], [-73.5, -70.5, -288])
  const tumorMesh = buildBoxSurfaceMesh([-99, -94.5, -314], [-87, -82.5, -298])

  const landmarks: HuSample[] = [
    {
      id: "synthetic_tumor_interior",
      voxelXYZ: [18, 21, 17],
      lpsMm: [-93, -88.5, -306],
      rawValue: 1101,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      hu: 77,
      segmentNumbers: [1, 5],
      segmentLabels: ["Liver", "Tumor_1"],
    },
    {
      id: "synthetic_liver_parenchyma",
      voxelXYZ: [26, 25, 16],
      lpsMm: [-81, -82.5, -308],
      rawValue: 1174,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      hu: 150,
      segmentNumbers: [1],
      segmentLabels: ["Liver"],
    },
  ]

  return {
    kind: "loaded",
    sourceMode: "synthetic",
    landmarks,
    dataset: {
      caseId: "SYNTHETIC-LIVER-PHANTOM",
      grid,
      ctRawData,
      sliceRescale: Array.from({ length: nz }, () => ({
        rescaleSlope: 1,
        rescaleIntercept: -1024,
      })),
      initialCrosshairVoxel: [18, 21, 17],
      segments: [
        {
          segmentNumber: 1,
          label: "Liver",
          colorRgb: colorForSegment(1),
          maskData: liverMask,
          voxelCount: liverCount,
          volumeMm3: liverCount * voxelVol,
          volumeMl: (liverCount * voxelVol) / 1000,
          visible: true,
          opacity: 0.35,
        },
        {
          segmentNumber: 5,
          label: "Tumor_1",
          colorRgb: colorForSegment(5),
          maskData: tumorMask,
          voxelCount: tumorCount,
          volumeMm3: tumorCount * voxelVol,
          volumeMl: (tumorCount * voxelVol) / 1000,
          visible: true,
          opacity: 0.85,
        },
      ],
      surfaces: [
        {
          segmentNumber: 1,
          label: "Liver",
          colorRgb: colorForSegment(1),
          vertices: liverMesh.vertices,
          normals: liverMesh.normals,
          indices: liverMesh.indices,
          boundsLPS: { minLPS: [-106.5, -100.5, -328], maxLPS: [-73.5, -70.5, -288] },
          surfaceEnclosedVolumeMm3: liverCount * voxelVol,
          maskVolumeMm3: liverCount * voxelVol,
          visible: true,
          opacity: 0.28,
        },
        {
          segmentNumber: 5,
          label: "Tumor_1",
          colorRgb: colorForSegment(5),
          vertices: tumorMesh.vertices,
          normals: tumorMesh.normals,
          indices: tumorMesh.indices,
          boundsLPS: { minLPS: [-99, -94.5, -314], maxLPS: [-87, -82.5, -298] },
          surfaceEnclosedVolumeMm3: tumorCount * voxelVol,
          maskVolumeMm3: tumorCount * voxelVol,
          visible: true,
          opacity: 0.92,
        },
      ],
    },
  }
}

export async function loadM0DatasetFromServer(
  baseUrl: string,
  options: {
    fetchImpl: typeof fetch
    signal: AbortSignal
    segmentNumbers?: readonly number[]
  },
): Promise<M0DatasetLoadResult> {
  const { fetchImpl, signal } = options
  const targetSegments = options.segmentNumbers ?? [1, 5]

  const manifestRes = await fetchImpl(`${baseUrl}/v1/m0-probe/manifest`, {
    signal,
  })
  if (!manifestRes.ok) {
    return {
      kind: "missing",
      reasonCode: "QUANTITATIVE_BLOCKED_MISSING_INPUT",
      missingInputs: ["m0Manifest"],
      message: `Core Service M0 probe returned HTTP ${manifestRes.status}.`,
    }
  }
  const manifestJson = (await manifestRes.json()) as Record<string, unknown>
  if (!manifestJson.available) {
    return {
      kind: "missing",
      reasonCode:
        manifestJson.reasonCode === "QUANTITATIVE_BLOCKED_INVALID_GEOMETRY"
          ? "QUANTITATIVE_BLOCKED_INVALID_GEOMETRY"
          : "QUANTITATIVE_BLOCKED_MISSING_INPUT",
      missingInputs: Array.isArray(manifestJson.missingInputs)
        ? (manifestJson.missingInputs as string[])
        : ["ctVolume", "segmentMasks"],
      message:
        typeof manifestJson.message === "string"
          ? manifestJson.message
          : "M0 dataset is not available on Core Service.",
    }
  }

  const ctSummary = CtDecodedSummarySchema.parse(manifestJson.ct)
  const rawSegments = Array.isArray(manifestJson.segments)
    ? manifestJson.segments.map((s) => SegmentDecodedSummarySchema.parse(s))
    : []
  const rawSurfaces = Array.isArray(manifestJson.surfaces)
    ? manifestJson.surfaces.map((s) =>
        SurfaceReconstructionResultSchema.parse(s),
      )
    : []
  const landmarks = Array.isArray(manifestJson.landmarks)
    ? manifestJson.landmarks.map((l) => HuSampleSchema.parse(l))
    : []

  // Select the overlapping segment pair (default: #1 Liver and #5 Tumor_1)
  const selectedSegments = rawSegments.filter((s) =>
    targetSegments.includes(s.segmentNumber),
  )
  const segmentsToLoad =
    selectedSegments.length > 0 ? selectedSegments : rawSegments.slice(0, 2)

  // Fetch CT raw int16 binary + selected segment masks in parallel
  const ctRes = await fetchImpl(`${baseUrl}/v1/m0-probe/ct.int16.bin`, {
    signal,
  })
  if (!ctRes.ok) {
    return {
      kind: "missing",
      reasonCode: "QUANTITATIVE_BLOCKED_MISSING_INPUT",
      missingInputs: ["ctVolume"],
      message: `Failed to fetch decoded CT binary (HTTP ${ctRes.status}).`,
    }
  }
  const ctBuffer = await ctRes.arrayBuffer()
  const ctRawData = new Int16Array(ctBuffer)

  const loadedSegments: SegmentOverlayInput[] = []
  for (const seg of segmentsToLoad) {
    const maskRes = await fetchImpl(
      `${baseUrl}/v1/m0-probe/masks/${seg.segmentNumber}`,
      { signal },
    )
    if (!maskRes.ok) {
      return {
        kind: "missing",
        reasonCode: "QUANTITATIVE_BLOCKED_MISSING_INPUT",
        missingInputs: [`segmentMask:${seg.segmentNumber}`],
        message: `Failed to fetch mask for segment #${seg.segmentNumber}.`,
      }
    }
    const maskBuf = await maskRes.arrayBuffer()
    loadedSegments.push({
      segmentNumber: seg.segmentNumber,
      label: seg.segmentLabel,
      colorRgb: colorForSegment(seg.segmentNumber),
      maskData: new Uint8Array(maskBuf),
      voxelCount: seg.voxelCount,
      volumeMm3: seg.volumeMm3,
      volumeMl: seg.volumeMl,
      boundingBoxXYZHalfOpen: seg.boundingBoxXYZHalfOpen,
      visible: true,
      opacity: seg.segmentNumber === 1 ? 0.34 : 0.78,
    })
  }

  // Fetch real VTK LPS surfaces for selected segments when available
  const loadedSurfaces: SurfaceMeshInput[] = []
  for (const surf of rawSurfaces) {
    if (!segmentsToLoad.some((s) => s.segmentNumber === surf.segmentNumber)) {
      continue
    }
    if (surf.emptyMask || surf.triangleCount === 0) continue
    const [vRes, nRes, iRes] = await Promise.all([
      fetchImpl(
        `${baseUrl}/v1/m0-probe/surfaces/${surf.segmentNumber}/vertices.f32.bin`,
        { signal },
      ),
      fetchImpl(
        `${baseUrl}/v1/m0-probe/surfaces/${surf.segmentNumber}/normals.f32.bin`,
        { signal },
      ),
      fetchImpl(
        `${baseUrl}/v1/m0-probe/surfaces/${surf.segmentNumber}/indices.u32.bin`,
        { signal },
      ),
    ])
    if (!vRes.ok || !nRes.ok || !iRes.ok) continue
    const [vBuf, nBuf, iBuf] = await Promise.all([
      vRes.arrayBuffer(),
      nRes.arrayBuffer(),
      iRes.arrayBuffer(),
    ])
    loadedSurfaces.push({
      segmentNumber: surf.segmentNumber,
      label: surf.segmentLabel,
      colorRgb: colorForSegment(surf.segmentNumber),
      vertices: new Float32Array(vBuf),
      normals: new Float32Array(nBuf),
      indices: new Uint32Array(iBuf),
      boundsLPS: surf.boundsLPS,
      surfaceEnclosedVolumeMm3: surf.surfaceEnclosedVolumeMm3,
      maskVolumeMm3: surf.maskVolumeMm3,
      visible: true,
      opacity: surf.segmentNumber === 1 ? 0.32 : 0.92,
    })
  }

  const primaryLandmark =
    landmarks.find((l) => l.id === "tumor_1_interior") ?? landmarks[0]

  return {
    kind: "loaded",
    sourceMode: "m0-real",
    landmarks,
    dataset: {
      caseId: ctSummary.patientId ?? ctSummary.seriesInstanceUID,
      grid: ctSummary.grid,
      ctRawData,
      sliceRescale: ctSummary.sliceOrder.map((s) => ({
        rescaleSlope: s.rescaleSlope,
        rescaleIntercept: s.rescaleIntercept,
      })),
      segments: loadedSegments,
      surfaces: loadedSurfaces,
      initialCrosshairVoxel: primaryLandmark?.voxelXYZ,
    },
  }
}

import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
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
  AnnotationCreatePointOutputSchema,
  JobRecordSchema,
  MeshPayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
  SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
  SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
  SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID,
  SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
  SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
  SPATIAL_RECONSTRUCT_ISOVALUE,
  SURFACE_BINARY_MEDIA_TYPE,
  SURFACE_VTP_MEDIA_TYPE,
  SpatialDistanceOutputSchema,
  SpatialInspectDistanceOutputSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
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

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function resolveVenvPython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function findLocalTciaCrlmPaths(): {
  ctDir: string
  segFile: string
} | null {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data"),
  ]
  for (const dataRoot of candidates) {
    const ctDir = resolve(dataRoot, "tcia-crlm", "ct")
    const segDir = resolve(dataRoot, "tcia-crlm", "seg")
    if (!existsSync(ctDir) || !existsSync(segDir)) continue
    const segFiles = readdirSync(segDir).filter((f) =>
      f.toLowerCase().endsWith(".dcm"),
    )
    if (segFiles.length === 0) continue
    return {
      ctDir,
      segFile: resolve(segDir, segFiles[0]),
    }
  }
  return null
}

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

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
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

function generateSyntheticMeshesAndNifti(outDir: string): {
  parallelAVtp: string
  parallelBVtp: string
  interiorPlaneVtp: string
  interiorApexVtp: string
  intersectAVtp: string
  intersectBVtp: string
  degenerateNanMsbg: string
  degenerateZeroAreaMsbg: string
  niftiVolPath: string
  niftiMaskDir: string
} {
  mkdirSync(outDir, { recursive: true })
  const niftiMaskDir = join(outDir, "nifti-masks")
  mkdirSync(niftiMaskDir, { recursive: true })

  const pyScript = `
import pathlib, struct, numpy as np, vtk, SimpleITK as sitk
from vtkmodules.util import numpy_support

out = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out / "nifti-masks"

def write_vtp_f64(path, verts, tris):
    poly = vtk.vtkPolyData()
    pts = vtk.vtkPoints()
    pts.SetData(numpy_support.numpy_to_vtk(np.ascontiguousarray(verts, dtype=np.float64), deep=True))
    poly.SetPoints(pts)
    cells = vtk.vtkCellArray()
    offsets = np.arange(0, tris.shape[0] * 3 + 1, 3, dtype=np.int64)
    cells.SetData(
        numpy_support.numpy_to_vtk(offsets, deep=True, array_type=vtk.VTK_ID_TYPE),
        numpy_support.numpy_to_vtk(np.ascontiguousarray(tris, dtype=np.int64).ravel(), deep=True, array_type=vtk.VTK_ID_TYPE),
    )
    poly.SetPolys(cells)
    w = vtk.vtkXMLPolyDataWriter()
    w.SetFileName(str(path))
    w.SetInputData(poly)
    w.SetDataModeToBinary()
    assert w.Write() == 1

def write_msbg_f32(path, verts, tris):
    v = np.ascontiguousarray(verts, dtype="<f4").reshape((-1, 3))
    n = np.zeros_like(v)
    n[:, 2] = 1.0
    t = np.ascontiguousarray(tris, dtype="<u4").reshape((-1, 3))
    hdr = b"MSBG" + struct.pack("<5I", 1, v.shape[0], t.shape[0], 3, 0)
    path.write_bytes(hdr + v.tobytes() + n.tobytes() + t.tobytes())

# 1. Parallel planes at z=10.0 and z=17.5 -> exact 7.5 mm
sq_a = np.array([[0, 0, 10], [10, 0, 10], [10, 10, 10], [0, 10, 10]], dtype=np.float64)
sq_b = sq_a.copy(); sq_b[:, 2] = 17.5
sq_t = np.array([[0, 1, 2], [0, 2, 3]], dtype=np.uint32)
write_vtp_f64(out / "parallel_a.vtp", sq_a, sq_t)
write_vtp_f64(out / "parallel_b.vtp", sq_b, sq_t)

# 2. Triangle interior closest point: plane z=0 vs apex at (1.5, -2.0, 3.25) -> exact 3.25 mm strictly inside face!
plane_v = np.array([[-10, -10, 0], [10, -10, 0], [0, 10, 0]], dtype=np.float64)
apex_v = np.array([[1.5, -2.0, 3.25], [2.5, -1.0, 8.0], [0.5, -3.0, 8.0]], dtype=np.float64)
one_t = np.array([[0, 1, 2]], dtype=np.uint32)
write_vtp_f64(out / "interior_plane.vtp", plane_v, one_t)
write_vtp_f64(out / "interior_apex.vtp", apex_v, one_t)

# 3. Intersecting surfaces (transverse piercing, distance == 0)
int_a = np.array([[-6, -6, 0], [6, -6, 0], [0, 6, 0]], dtype=np.float64)
int_b = np.array([[1, -1, -5], [1, -1, 5], [12, -1, 0]], dtype=np.float64)
write_vtp_f64(out / "intersect_a.vtp", int_a, one_t)
write_vtp_f64(out / "intersect_b.vtp", int_b, one_t)

# 4. Degenerate meshes (NaN vertex & collinear zero-area triangle)
nan_v = np.array([[np.nan, 0.0, 0.0], [4.0, 0.0, 0.0], [0.0, 4.0, 0.0]], dtype=np.float64)
write_msbg_f32(out / "degen_nan.msbg", nan_v, one_t)
col_v = np.array([[0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [4.0, 0.0, 0.0]], dtype=np.float64)
write_msbg_f32(out / "degen_zero_area.msbg", col_v, one_t)

# 5. Synthetic NIfTI volume + 2 separated boxes + 1 empty mask for real reconstruct & stale-source lifecycle
# Grid 24x20x16, spacing 1x1x1 mm, origin (0,0,0)
vol_arr = np.full((16, 20, 24), -100, dtype=np.int16)
vol_img = sitk.GetImageFromArray(vol_arr)
vol_img.SetOrigin((0.0, 0.0, 0.0))
vol_img.SetSpacing((1.0, 1.0, 1.0))
sitk.WriteImage(vol_img, str(out / "vol.nii.gz"))

# Box A: x in [2, 6), y in [4, 10), z in [4, 10) -> 0.5 isosurface x in [1.5, 5.5]
# Box B: x in [12, 16), y in [4, 10), z in [4, 10) -> 0.5 isosurface x in [11.5, 15.5]
# Expected exact continuous surface separation: 11.5 - 5.5 = 6.0 mm!
box_a = np.zeros((16, 20, 24), dtype=np.uint8)
box_a[4:10, 4:10, 2:6] = 1
img_a = sitk.GetImageFromArray(box_a)
img_a.CopyInformation(vol_img)
sitk.WriteImage(img_a, str(mask_dir / "box_a.nii.gz"))

box_b = np.zeros((16, 20, 24), dtype=np.uint8)
box_b[4:10, 4:10, 12:16] = 1
img_b = sitk.GetImageFromArray(box_b)
img_b.CopyInformation(vol_img)
sitk.WriteImage(img_b, str(mask_dir / "box_b.nii.gz"))

empty_m = np.zeros((16, 20, 24), dtype=np.uint8)
img_e = sitk.GetImageFromArray(empty_m)
img_e.CopyInformation(vol_img)
sitk.WriteImage(img_e, str(mask_dir / "empty_seg.nii.gz"))
`

  execFileSync(resolveVenvPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
    timeout: 60_000,
  })

  return {
    parallelAVtp: join(outDir, "parallel_a.vtp"),
    parallelBVtp: join(outDir, "parallel_b.vtp"),
    interiorPlaneVtp: join(outDir, "interior_plane.vtp"),
    interiorApexVtp: join(outDir, "interior_apex.vtp"),
    intersectAVtp: join(outDir, "intersect_a.vtp"),
    intersectBVtp: join(outDir, "intersect_b.vtp"),
    degenerateNanMsbg: join(outDir, "degen_nan.msbg"),
    degenerateZeroAreaMsbg: join(outDir, "degen_zero_area.msbg"),
    niftiVolPath: join(outDir, "vol.nii.gz"),
    niftiMaskDir,
  }
}

function seedSyntheticMeshFromFile(
  svc: OwnedWorkspaceService,
  options: {
    workspaceId?: string
    projectId: string
    meshId: string
    segId: string
    segmentId: string
    label: string
    frameId: string
    filePath: string
    format: "vtp" | "msbg"
    vertexCount: number
    triangleCount: number
  },
) {
  const wsId =
    options.workspaceId ?? svc.runtime.workspaceRegistry.listWorkspaceIds()[0]
  const store = svc.runtime.workspaceRegistry.getMountedWorkspace(wsId).store
  const grid = {
    schemaVersion: 1 as const,
    spatial: {
      kind: "patient" as const,
      frameId: options.frameId,
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [16, 16, 16] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ] as [
      number, number, number, number,
      number, number, number, number,
      number, number, number, number,
      number, number, number, number,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "uint8" as const,
  }

  let segRef = { id: options.segId, revision: 1 }
  if (store.getArtifactLatestRevision(options.segId) === 0) {
    const segRes = store.putArtifact({
      projectId: options.projectId,
      artifactId: options.segId,
      kind: "segmentation",
      name: `SyntheticSeg ${options.segId}`,
      actorId: "seed-actor",
      idempotencyKey: `seed-seg-${options.meshId}`,
      operationName: "segmentation.import",
      bytes: new TextEncoder().encode(`seg-${options.segId}`),
      mediaType: "application/json",
      spatial: grid.spatial,
      payload: {
        schemaVersion: 1,
        kind: "segmentation",
        regularGrid: grid,
        segments: [],
      },
    })
    segRef = { id: segRes.revision.id, revision: segRes.revision.revision }
  }

  const fileBytes = new Uint8Array(readFileSync(options.filePath))
  const fileSha = sha256Hex(fileBytes)
  const assetId = `asset-${fileSha}`
  const mediaType =
    options.format === "vtp" ? SURFACE_VTP_MEDIA_TYPE : SURFACE_BINARY_MEDIA_TYPE

  const payload = MeshPayloadSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    kind: "mesh",
    meshRole: "formal",
    sourceSegmentation: segRef,
    sourceSegmentationContentSha256: sha256Hex("syn-seg-content"),
    sourceSegmentationLogicalDigestSha256: sha256Hex("syn-seg-logical"),
    sourceLogicalMaskSha256: sha256Hex(`syn-mask-${options.segmentId}`),
    segmentId: options.segmentId,
    segmentNumber: 1,
    label: options.label,
    frameId: options.frameId,
    unit: "mm",
    coordinateSystem: "LPS",
    grid,
    algorithmId: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
    algorithmVersion: SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
    vtkVersion: "9.7.2",
    isovalue: SPATIAL_RECONSTRUCT_ISOVALUE,
    boundaryPadVoxels: SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
    parameters: {
      smoothingIterations: 0,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0,
    },
    cacheKeySha256: sha256Hex(`syn-cache-${options.meshId}`),
    isEmpty: false,
    vertexCount: options.vertexCount,
    triangleCount: options.triangleCount,
    rawDegenerateTriangleCount: 0,
    degenerateTriangleCount: 0,
    boundsLPS: [-10, 12, -10, 12, -5, 20],
    cropGeometry: null,
    surfaceAreaMm2: 100,
    meshEnclosedVolumeMm3: 0,
    sourceMaskVoxelCount: 10,
    sourceMaskVolumeMm3: 10,
    sourceMaskVolumeMl: 0.01,
    volumeMeasurementNote: "synthetic test geometry",
    surfaceSha256: fileSha,
    vtpAssetRef:
      options.format === "vtp"
        ? { assetId, sha256: fileSha, mediaType, byteLength: fileBytes.byteLength }
        : null,
    binaryGeometryAssetRef:
      options.format === "msbg"
        ? { assetId, sha256: fileSha, mediaType, byteLength: fileBytes.byteLength }
        : null,
    jobId: `job-seed-${options.meshId}`,
    computedAt: new Date().toISOString(),
  })

  const res = store.putArtifact({
    projectId: options.projectId,
    artifactId: options.meshId,
    kind: "mesh",
    name: `Mesh ${options.label}`,
    actorId: "seed-actor",
    idempotencyKey: `seed-mesh-${options.meshId}`,
    operationName: "spatial.reconstruct",
    bytes: fileBytes,
    mediaType,
    assetRole: options.format === "vtp" ? "surface-vtp" : "surface-binary",
    sources: [segRef],
    spatial: grid.spatial,
    payload: payload as unknown as Record<string, unknown>,
  })
  return { id: res.revision.id, revision: res.revision.revision }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    try {
      await runningServices.pop()!.stop()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe("MS-50 E2E: Saved Landmarks, Euclidean Point Distance & Continuous Triangle Surface Distance", () => {
  it(
    "verifies Slicer T2 transform-order landmarks, 5 mm point distance, coincident points, interactive zero-VTK pool, and CLI parity",
    async () => {
      const wsDir = makeTempDir("ms50-e2e-pt-")
      const writerToken = "ms50-pt-writer-token"
      const readerToken = "ms50-pt-reader-token"
      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms50-pt",
        hostName: "ms50-e2e-pt",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        initialCredentials: [
          {
            token: writerToken,
            principal: {
              schemaVersion: 1,
              actorId: "researcher-ms50",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms50-pt"],
              allowedProjects: ["*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.PROJECT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.EVENTS_READ,
              ],
            },
          },
          {
            token: readerToken,
            principal: {
              schemaVersion: 1,
              actorId: "reader-ms50",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms50-pt"],
              allowedProjects: ["*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned workspace service")
      runningServices.push(svc)

      const writer = createClient({
        baseUrl: svc.baseUrl,
        token: writerToken,
        workspaceId: "ws-ms50-pt",
      })
      const reader = createClient({
        baseUrl: svc.baseUrl,
        token: readerToken,
        workspaceId: "ws-ms50-pt",
      })

      const createdProj = await writer.projects.create({
        name: "MS-50 Slicer T2",
        projectId: "proj-t2",
        idempotencyKey: "ms50-proj-t2",
      })
      const projectId = createdProj.projectId
      const proj = writer.projects.open(projectId)
      const readerProj = reader.projects.open(projectId)

      // 1. Slicer T2 transform chain: RAS (2,3,4) & (5,7,4) -> LPS (-2,-3,4) & (-5,-7,4)
      // T1 = translate(-10, 0, 0) in LPS; T2 = rotateZ(+90 deg)
      const T1_matrix = [
        1, 0, 0, -10,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ] as [
        number, number, number, number,
        number, number, number, number,
        number, number, number, number,
        number, number, number, number,
      ]
      const T2_matrix = [
        0, -1, 0, 0,
        1, 0, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ] as [
        number, number, number, number,
        number, number, number, number,
        number, number, number, number,
        number, number, number, number,
      ]

      const canonicalTx = await proj.spatial.transformPoint({
        points: [
          [-2, -3, 4],
          [-5, -7, 4],
        ],
        sourceFrameId: "frame-slicer-local",
        targetFrameId: "frame-slicer-world",
        direction: "source-to-target",
        transforms: [
          { kind: "affine4x4", name: "translate-ras-x-10", matrix: T1_matrix },
          { kind: "affine4x4", name: "rotate-z-90", matrix: T2_matrix },
        ],
      })
      expect(canonicalTx.transformedPoints[0]).toEqual([3, -12, 4])
      expect(canonicalTx.transformedPoints[1]).toEqual([7, -15, 4])

      const swappedTx = await proj.spatial.transformPoint({
        points: [
          [-2, -3, 4],
          [-5, -7, 4],
        ],
        sourceFrameId: "frame-slicer-local",
        targetFrameId: "frame-slicer-world",
        direction: "source-to-target",
        transforms: [
          { kind: "affine4x4", name: "rotate-z-90", matrix: T2_matrix },
          { kind: "affine4x4", name: "translate-ras-x-10", matrix: T1_matrix },
        ],
      })
      expect(swappedTx.transformedPoints[0]).toEqual([-7, -2, 4])
      expect(swappedTx.transformedPoints[1]).toEqual([-3, -5, 4])

      // 2. Save Landmark A via SDK (with Slicer local RAS + appliedTransforms provenance)
      const lmA = await proj.annotations.createPoint({
        label: "Slicer_F1",
        pointLPS: canonicalTx.transformedPoints[0],
        frameId: "frame-slicer-world",
        localPoint: [2, 3, 4],
        localCoordinateSystem: "RAS",
        appliedTransforms: [
          { kind: "affine4x4", name: "translate-ras-x-10", matrix: T1_matrix },
          { kind: "affine4x4", name: "rotate-z-90", matrix: T2_matrix },
        ],
        idempotencyKey: "lm-f1",
      })
      expect(lmA.replayed).toBe(false)
      expect(lmA.output.pointLPS).toEqual([3, -12, 4])
      expect(lmA.output.localPoint).toEqual([2, 3, 4])
      expect(lmA.output.localCoordinateSystem).toBe("RAS")
      expect(hasLeakedPathInJson(lmA)).toBe(false)

      // Idempotent replay of lmA returns exact same revision & replayed: true
      const lmAReplay = await proj.annotations.createPoint({
        label: "Slicer_F1",
        pointLPS: canonicalTx.transformedPoints[0],
        frameId: "frame-slicer-world",
        localPoint: [2, 3, 4],
        localCoordinateSystem: "RAS",
        appliedTransforms: [
          { kind: "affine4x4", name: "translate-ras-x-10", matrix: T1_matrix },
          { kind: "affine4x4", name: "rotate-z-90", matrix: T2_matrix },
        ],
        idempotencyKey: "lm-f1",
      })
      expect(lmAReplay.replayed).toBe(true)
      expect(lmAReplay.annotation).toEqual(lmA.annotation)

      // 3. Save Landmark B via real CLI subprocess!
      const cliEnv = {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: writerToken,
        MS_WORKSPACE_ID: "ws-ms50-pt",
        MS_PROJECT_ID: projectId,
      }
      const cliLmB = await runCliSubprocess(
        [
          "annotation",
          "create-point",
          "--label",
          "Slicer_F2",
          "--point-lps",
          "7,-15,4",
          "--frame-id",
          "frame-slicer-world",
          "--local-point",
          "5,7,4",
          "--local-cs",
          "RAS",
          "--idempotency-key",
          "lm-f2",
          "--json",
        ],
        cliEnv,
      )
      expect(cliLmB.exitCode).toBe(0)
      const cliLmBJson = JSON.parse(cliLmB.stdout) as { ok: boolean; data: unknown }
      expect(cliLmBJson.ok).toBe(true)
      expect(hasLeakedPathInJson(cliLmBJson)).toBe(false)
      const lmBOutput = AnnotationCreatePointOutputSchema.parse(cliLmBJson.data)
      expect(lmBOutput.pointLPS).toEqual([7, -15, 4])

      // 4. Compute Euclidean point-to-point distance between saved landmarks via SDK AND CLI!
      const distHandle = await proj.spatial.distance({
        definition: "point-to-point",
        pointA: { kind: "landmark", annotation: lmA.annotation },
        pointB: { kind: "landmark", annotation: lmBOutput.annotation },
        idempotencyKey: "dist-slicer-t2-sdk",
      })
      const distRes = await distHandle.waitForResult()
      expect(distRes.distanceMm).toBeCloseTo(5.0, 9)
      expect(distRes.pointA).toEqual([3, -12, 4])
      expect(distRes.pointB).toEqual([7, -15, 4])
      expect(distRes.output.deltaLPS).toEqual([4, -3, 0])
      expect(distRes.output.midpointLPS).toEqual([5, -13.5, 4])
      expect(distRes.output.isCoincident).toBe(false)
      expect(distRes.output.isApproximation).toBe(false)
      expect(distRes.output.unit).toBe("mm")
      expect(distRes.output.coordinateSystem).toBe("LPS")
      expect(distRes.output.algorithmId).toBe(SPATIAL_DISTANCE_POINT_ALGORITHM_ID)
      expect(distRes.output.algorithmVersion).toBe(
        SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
      )
      expect(distRes.output.sourceProvenance[0].localPoint).toEqual([2, 3, 4])
      expect(distRes.output.sourceProvenance[1].localPoint).toEqual([5, 7, 4])
      expect(hasLeakedPathInJson(distRes.output)).toBe(false)

      // CLI parity on same saved landmarks
      const cliDist = await runCliSubprocess(
        [
          "spatial",
          "distance",
          "--definition",
          "point-to-point",
          "--point-a",
          `${lmA.annotation.id}@${lmA.annotation.revision}`,
          "--point-b",
          `${lmBOutput.annotation.id}@${lmBOutput.annotation.revision}`,
          "--idempotency-key",
          "dist-slicer-t2-cli",
          "--json",
        ],
        cliEnv,
      )
      expect(cliDist.exitCode).toBe(0)
      const cliDistJson = JSON.parse(cliDist.stdout) as { ok: boolean; data: unknown }
      expect(cliDistJson.ok).toBe(true)
      expect(hasLeakedPathInJson(cliDistJson)).toBe(false)
      const cliDistJob = JobRecordSchema.parse(cliDistJson.data)
      const cliDistOutput = SpatialDistanceOutputSchema.parse(cliDistJob.result)
      expect(cliDistOutput.distanceMm).toBeCloseTo(5.0, 9)
      expect(cliDistOutput.resultDigestSha256).toBe(distRes.output.resultDigestSha256)

      // Swapped transform order has SAME 5.0 mm distance, but BOTH endpoints shift by sqrt(200)=14.142 mm!
      const swappedDist = await (
        await proj.spatial.distance({
          definition: "point-to-point",
          pointA: {
            kind: "inline",
            pointLPS: swappedTx.transformedPoints[0],
            frameId: "frame-slicer-world",
            label: "F1_Swapped",
          },
          pointB: {
            kind: "inline",
            pointLPS: swappedTx.transformedPoints[1],
            frameId: "frame-slicer-world",
            label: "F2_Swapped",
          },
          idempotencyKey: "dist-slicer-swapped",
        })
      ).waitForResult()
      expect(swappedDist.distanceMm).toBeCloseTo(5.0, 9)
      expect(swappedDist.pointA).toEqual([-7, -2, 4])
      expect(swappedDist.pointB).toEqual([-3, -5, 4])
      expect(swappedDist.pointA).not.toEqual(distRes.pointA)

      // Coincident points -> 0.0 mm
      const zeroDist = await (
        await proj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: lmA.annotation },
          pointB: { kind: "landmark", annotation: lmA.annotation },
          idempotencyKey: "dist-coincident",
        })
      ).waitForResult()
      expect(zeroDist.distanceMm).toBe(0)
      expect(zeroDist.output.isCoincident).toBe(true)

      // Unregistered / mismatched frameId -> SPATIAL_MISMATCH (422)
      await expect(
        proj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: lmA.annotation },
          pointB: { kind: "inline", pointLPS: [0, 0, 0], frameId: "frame-other" },
          idempotencyKey: "dist-frame-mismatch",
        }),
      ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

      // Read-only principal can inspectDistance, rejected on createPoint
      const roInspected = await readerProj.spatial.inspectDistance(distRes.measurement)
      expect(roInspected.distanceMm).toBeCloseTo(5.0, 9)
      expect(roInspected.isHistorical).toBe(false)

      await expect(
        readerProj.annotations.createPoint({
          label: "RO_Denied",
          pointLPS: [0, 0, 0],
          frameId: "frame-slicer-world",
          idempotencyKey: "ro-denied",
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

      // Verify interactive worker pool NEVER loaded VTK or SimpleITK during point-to-point!
      const health = await writer.health()
      expect(health.data.worker.status).toBe("ok")
      expect(health.data.worker.loadedHeavyModules ?? []).toEqual([])
    },
    120_000,
  )

  it(
    "verifies continuous triangle surface distance (parallel, intersecting, face-interior, approx bound, degenerate/empty/frame errors) and stale-source lifecycle with pinned reproducibility",
    async () => {
      const wsDir = makeTempDir("ms50-e2e-surf-")
      const fixDir = makeTempDir("ms50-fix-")
      const fixtures = generateSyntheticMeshesAndNifti(fixDir)

      const writerToken = "ms50-surf-writer-token"
      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms50-surf",
        hostName: "ms50-e2e-surf",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [fixDir],
        initialCredentials: [
          {
            token: writerToken,
            principal: {
              schemaVersion: 1,
              actorId: "researcher-ms50",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms50-surf"],
              allowedProjects: ["*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.PROJECT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.EVENTS_READ,
              ],
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned workspace service")
      runningServices.push(svc)
      const writer = createClient({
        baseUrl: svc.baseUrl,
        token: writerToken,
        workspaceId: "ws-ms50-surf",
      })
      const createdProj = await writer.projects.create({
        name: "MS-50 Surface Geometry",
        projectId: "proj-surf",
        idempotencyKey: "ms50-proj-surf",
      })
      const projectId = createdProj.projectId
      const proj = writer.projects.open(projectId)
      const cliEnv = {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: writerToken,
        MS_WORKSPACE_ID: "ws-ms50-surf",
        MS_PROJECT_ID: projectId,
      }

      // Seed exact Float64 synthetic VTP & degenerate MSBG meshes
      const mParA = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-par-a",
        segId: "seg-syn",
        segmentId: "s-par-a",
        label: "ParallelA",
        frameId: "frame-syn",
        filePath: fixtures.parallelAVtp,
        format: "vtp",
        vertexCount: 4,
        triangleCount: 2,
      })
      const mParB = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-par-b",
        segId: "seg-syn",
        segmentId: "s-par-b",
        label: "ParallelB",
        frameId: "frame-syn",
        filePath: fixtures.parallelBVtp,
        format: "vtp",
        vertexCount: 4,
        triangleCount: 2,
      })
      const mIntPlane = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-int-plane",
        segId: "seg-syn",
        segmentId: "s-plane",
        label: "InteriorPlane",
        frameId: "frame-syn",
        filePath: fixtures.interiorPlaneVtp,
        format: "vtp",
        vertexCount: 3,
        triangleCount: 1,
      })
      const mIntApex = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-int-apex",
        segId: "seg-syn",
        segmentId: "s-apex",
        label: "InteriorApex",
        frameId: "frame-syn",
        filePath: fixtures.interiorApexVtp,
        format: "vtp",
        vertexCount: 3,
        triangleCount: 1,
      })
      const mCrossA = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-cross-a",
        segId: "seg-syn",
        segmentId: "s-cross-a",
        label: "CrossA",
        frameId: "frame-syn",
        filePath: fixtures.intersectAVtp,
        format: "vtp",
        vertexCount: 3,
        triangleCount: 1,
      })
      const mCrossB = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-cross-b",
        segId: "seg-syn",
        segmentId: "s-cross-b",
        label: "CrossB",
        frameId: "frame-syn",
        filePath: fixtures.intersectBVtp,
        format: "vtp",
        vertexCount: 3,
        triangleCount: 1,
      })
      const mNan = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-nan",
        segId: "seg-syn",
        segmentId: "s-nan",
        label: "DegenNaN",
        frameId: "frame-syn",
        filePath: fixtures.degenerateNanMsbg,
        format: "msbg",
        vertexCount: 3,
        triangleCount: 1,
      })
      const mZeroArea = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-zero-area",
        segId: "seg-syn",
        segmentId: "s-zero",
        label: "DegenZeroArea",
        frameId: "frame-syn",
        filePath: fixtures.degenerateZeroAreaMsbg,
        format: "msbg",
        vertexCount: 3,
        triangleCount: 1,
      })
      const mOtherFrame = seedSyntheticMeshFromFile(svc, {
        projectId,
        meshId: "m-other-frame",
        segId: "seg-other-frame",
        segmentId: "s-other",
        label: "OtherFrame",
        frameId: "frame-unregistered-other",
        filePath: fixtures.parallelAVtp,
        format: "vtp",
        vertexCount: 4,
        triangleCount: 2,
      })

      // 1. Parallel planes -> exact 7.5 mm
      const parRes = await (
        await proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: mParA,
          meshB: mParB,
          idempotencyKey: "surf-par-1",
        })
      ).waitForResult()
      expect(parRes.distanceMm).toBeCloseTo(7.5, 9)
      expect(parRes.output.surfacesIntersect).toBe(false)
      expect(parRes.output.algorithmId).toBe(SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID)
      expect(parRes.output.algorithmVersion).toBe(
        SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
      )
      expect(parRes.output.isApproximation).toBe(false)
      expect(parRes.output.simplificationParameters?.meshA.vertexPrecisionBits).toBe(64)

      // 2. Triangle interior closest point -> exact 3.25 mm at (1.5, -2.0, 0.0) with featureA="face-interior"
      const intExact = await (
        await proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: mIntPlane,
          meshB: mIntApex,
          approximationMode: "exact-continuous-triangle",
          idempotencyKey: "surf-int-exact",
        })
      ).waitForResult()
      expect(intExact.distanceMm).toBeCloseTo(3.25, 9)
      expect(intExact.pointA[0]).toBeCloseTo(1.5, 9)
      expect(intExact.pointA[1]).toBeCloseTo(-2.0, 9)
      expect(intExact.pointA[2]).toBeCloseTo(0.0, 9)
      expect(intExact.pointB).toEqual([1.5, -2.0, 3.25])
      expect(intExact.output.endpointA.feature).toBe("face-interior")
      expect(intExact.output.endpointB.feature).toBe("vertex")
      expect(intExact.output.isApproximation).toBe(false)

      // Declared approximate vertex-sampled mode via CLI -> flags isApproximation=true + rigorous error bound
      const cliApprox = await runCliSubprocess(
        [
          "spatial",
          "distance",
          "--definition",
          "surface-to-surface",
          "--mesh-a",
          `${mIntPlane.id}@${mIntPlane.revision}`,
          "--mesh-b",
          `${mIntApex.id}@${mIntApex.revision}`,
          "--approximation-mode",
          "vertex-sampled-approx",
          "--idempotency-key",
          "surf-int-approx-cli",
          "--json",
        ],
        cliEnv,
      )
      expect(cliApprox.exitCode).toBe(0)
      const cliApproxJob = JobRecordSchema.parse(
        (JSON.parse(cliApprox.stdout) as { data: unknown }).data,
      )
      const approxOut = SpatialDistanceOutputSchema.parse(cliApproxJob.result)
      expect(approxOut.algorithmId).toBe(SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID)
      expect(approxOut.isApproximation).toBe(true)
      expect(approxOut.distanceMm).toBeGreaterThan(10.0)
      expect(approxOut.maxErrorBoundMm).toBeGreaterThan(0)
      expect(approxOut.distanceLowerBoundMm).toBeLessThanOrEqual(3.25 + 1e-9)
      expect(approxOut.distanceUpperBoundMm).toBeGreaterThanOrEqual(3.25 - 1e-9)
      expect(
        approxOut.diagnostics.some((d) => d.code === "APPROXIMATE_DISTANCE_MODE"),
      ).toBe(true)
      expect(hasLeakedPathInJson(approxOut)).toBe(false)

      // 3. Intersecting surfaces -> distanceMm === 0, surfacesIntersect === true
      const crossRes = await (
        await proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: mCrossA,
          meshB: mCrossB,
          idempotencyKey: "surf-cross-1",
        })
      ).waitForResult()
      expect(crossRes.distanceMm).toBe(0)
      expect(crossRes.output.surfacesIntersect).toBe(true)
      expect(crossRes.pointA).toEqual(crossRes.pointB)

      // 4. Degenerate meshes (NaN vertex & zero-area triangle) rejected cleanly in worker
      await expect(
        (
          await proj.spatial.distance({
            definition: "surface-to-surface",
            meshA: mNan,
            meshB: mParB,
            idempotencyKey: "surf-nan-fail",
          })
        ).waitForResult(),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { reason: "DEGENERATE_MESH_NON_FINITE_VERTICES" },
      })

      await expect(
        (
          await proj.spatial.distance({
            definition: "surface-to-surface",
            meshA: mZeroArea,
            meshB: mParB,
            idempotencyKey: "surf-zero-fail",
          })
        ).waitForResult(),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { reason: "DEGENERATE_MESH_TRIANGLES" },
      })

      // 5. Frame mismatch via CLI -> exitCode 6 (SPATIAL_MISMATCH)
      const cliFrameErr = await runCliSubprocess(
        [
          "spatial",
          "distance",
          "--definition",
          "surface-to-surface",
          "--mesh-a",
          `${mParA.id}@${mParA.revision}`,
          "--mesh-b",
          `${mOtherFrame.id}@${mOtherFrame.revision}`,
          "--idempotency-key",
          "surf-frame-err",
          "--json",
        ],
        cliEnv,
      )
      expect(cliFrameErr.exitCode).toBe(6)
      const cliFrameErrJson = JSON.parse(cliFrameErr.stdout) as {
        ok: boolean
        error: { code: string; details?: Record<string, unknown> }
      }
      expect(cliFrameErrJson.ok).toBe(false)
      expect(cliFrameErrJson.error.code).toBe("SPATIAL_MISMATCH")
      expect(hasLeakedPathInJson(cliFrameErrJson)).toBe(false)

      // 6. Real NIfTI import -> spatial.reconstruct (Box A, Box B, Empty) -> distance 6.0 mm -> draft edit -> stale diagnostics & pinned reproducibility!
      const volImp = await proj.nifti.importVolume({
        source: { kind: "path", path: fixtures.niftiVolPath },
        idempotencyKey: "ms50-nifti-vol",
      })
      const segImp = await proj.nifti.importMask({
        referenceVolume: volImp.volume,
        source: { kind: "path", path: fixtures.niftiMaskDir },
        segments: [
          { segmentId: "box-a", label: "BoxA", fileName: "box_a.nii.gz" },
          { segmentId: "box-b", label: "BoxB", fileName: "box_b.nii.gz" },
          { segmentId: "empty-seg", label: "EmptySeg", fileName: "empty_seg.nii.gz" },
        ],
        idempotencyKey: "ms50-nifti-seg",
      })

      const recA = await (
        await proj.spatial.reconstruct({
          segmentation: segImp.segmentation,
          segmentId: "box-a",
          idempotencyKey: "ms50-rec-a",
        })
      ).waitForResult()
      const recB = await (
        await proj.spatial.reconstruct({
          segmentation: segImp.segmentation,
          segmentId: "box-b",
          idempotencyKey: "ms50-rec-b",
        })
      ).waitForResult()
      const recEmpty = await (
        await proj.spatial.reconstruct({
          segmentation: segImp.segmentation,
          segmentId: "empty-seg",
          idempotencyKey: "ms50-rec-empty",
        })
      ).waitForResult()
      expect(recEmpty.output.isEmpty).toBe(true)

      // Empty reconstructed mesh rejected synchronously with EMPTY_SURFACE_MESH
      await expect(
        proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: recEmpty.mesh,
          meshB: recB.mesh,
          idempotencyKey: "ms50-empty-rec-fail",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { reason: "EMPTY_SURFACE_MESH" },
      })

      // Real Flying Edges reconstructed BoxA vs BoxB -> exact 6.0 mm separation!
      const boxDist1 = await (
        await proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: recA.mesh,
          meshB: recB.mesh,
          idempotencyKey: "ms50-box-dist-1",
        })
      ).waitForResult()
      expect(boxDist1.distanceMm).toBeCloseTo(6.0, 4)
      expect(boxDist1.isHistorical).toBe(false)
      expect(boxDist1.staleSources).toEqual([])

      // Advance seg@1 -> seg@2 via a real draft paint stroke (making recA@1, recB@1, and boxDist1 stale!)
      const draft = await proj.drafts.create({
        base: segImp.segmentation,
        idempotencyKey: "ms50-draft-stale",
      })
      const stroke = await proj.drafts.applyStroke({
        draftId: draft.draft.draftId,
        expectedHead: draft.draft.head,
        segmentId: "box-a",
        operation: "paint",
        plane: "axial",
        sliceIndex: 6,
        pointsLPS: [[7.0, 6.0, 6.0]],
        radiusMm: 1.5,
        idempotencyKey: "ms50-stroke-stale",
      })
      expect(stroke.head.revision).toBe(2)

      // Inspect old measurement via CLI -> live isHistorical === true + explicit STALE_SOURCE_REVISION diagnostic, exact original distance preserved!
      const cliInspect = await runCliSubprocess(
        [
          "spatial",
          "inspect-distance",
          "--measurement",
          `${boxDist1.measurement.id}@${boxDist1.measurement.revision}`,
          "--json",
        ],
        cliEnv,
      )
      expect(cliInspect.exitCode).toBe(0)
      const cliInspectJson = JSON.parse(cliInspect.stdout) as { ok: boolean; data: unknown }
      expect(cliInspectJson.ok).toBe(true)
      expect(hasLeakedPathInJson(cliInspectJson)).toBe(false)
      const inspected = SpatialInspectDistanceOutputSchema.parse(cliInspectJson.data)
      expect(inspected.distanceMm).toBeCloseTo(6.0, 4)
      expect(inspected.isHistoricalAtComputation).toBe(false)
      expect(inspected.isHistorical).toBe(true)
      expect(inspected.staleSources.length).toBeGreaterThanOrEqual(1)
      expect(inspected.staleSources[0].artifact).toEqual(segImp.segmentation)
      expect(inspected.staleSources[0].latestRevision).toBe(2)
      expect(
        inspected.diagnostics.some((d) => d.code === "STALE_SOURCE_REVISION"),
      ).toBe(true)

      // Re-measuring stale pinned meshes with rejectStaleSources: true -> REVISION_CONFLICT!
      await expect(
        proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: recA.mesh,
          meshB: recB.mesh,
          rejectStaleSources: true,
          idempotencyKey: "ms50-box-dist-reject-stale",
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        details: { reason: "STALE_SOURCE_REVISION" },
      })

      // Re-measuring stale pinned meshes with default rejectStaleSources: false reproduces EXACT same result + flags isHistorical: true!
      const boxDistRepro = await (
        await proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: recA.mesh,
          meshB: recB.mesh,
          idempotencyKey: "ms50-box-dist-repro",
        })
      ).waitForResult()
      expect(boxDistRepro.distanceMm).toBe(boxDist1.distanceMm)
      expect(boxDistRepro.pointA).toEqual(boxDist1.pointA)
      expect(boxDistRepro.pointB).toEqual(boxDist1.pointB)
      expect(boxDistRepro.output.resultDigestSha256).toBe(
        boxDist1.output.resultDigestSha256,
      )
      expect(boxDistRepro.isHistorical).toBe(true)
      expect(boxDistRepro.staleSources.length).toBeGreaterThanOrEqual(1)
    },
    180_000,
  )

  it(
    "computes real clinical CRLM-CT-1005 Tumor_1 <-> Portal and Tumor_1 <-> Liver surface distances with zero path leaks",
    async () => {
      const crlm = findLocalTciaCrlmPaths()
      if (!crlm) {
        return
      }

      const wsDir = makeTempDir("ms50-e2e-crlm-")
      const writerToken = "ms50-crlm-writer-token"
      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms50-crlm",
        hostName: "ms50-e2e-crlm",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [resolve(crlm.ctDir, "..")],
        initialCredentials: [
          {
            token: writerToken,
            principal: {
              schemaVersion: 1,
              actorId: "researcher-crlm",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms50-crlm"],
              allowedProjects: ["*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.PROJECT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.EVENTS_READ,
              ],
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned workspace service")
      runningServices.push(svc)
      const writer = createClient({
        baseUrl: svc.baseUrl,
        token: writerToken,
        workspaceId: "ws-ms50-crlm",
      })
      const created = await writer.projects.create({
        name: "CRLM-CT-1005 Distance",
        projectId: "proj-crlm-dist",
        idempotencyKey: "ms50-crlm-proj",
      })
      const proj = writer.projects.open(created.projectId)

      const ct = await proj.studies.importFromDirectory({
        directoryPath: crlm.ctDir,
        name: "CRLM-CT-1005 CT",
        idempotencyKey: "ms50-crlm-ct",
      })
      const seg = await proj.segmentations.importFromDirectory({
        volume: ct.volume,
        path: crlm.segFile,
        name: "CRLM-CT-1005 SEG",
        idempotencyKey: "ms50-crlm-seg",
      })
      const inspectedSeg = await proj.segmentations.inspect(
        seg.segmentation.id,
        seg.segmentation.revision,
      )
      const byLabel = new Map(inspectedSeg.segments.map((s) => [s.label, s]))
      const tumorSegId = byLabel.get("Tumor_1")!.segmentId
      const portalSegId = byLabel.get("Portal")!.segmentId
      const hepaticSegId = byLabel.get("Hepatic")!.segmentId

      const tumorMesh = await (
        await proj.spatial.reconstruct({
          segmentation: seg.segmentation,
          segmentId: tumorSegId,
          idempotencyKey: "ms50-crlm-rec-tumor1",
        })
      ).waitForResult()
      const portalMesh = await (
        await proj.spatial.reconstruct({
          segmentation: seg.segmentation,
          segmentId: portalSegId,
          idempotencyKey: "ms50-crlm-rec-portal",
        })
      ).waitForResult()
      const hepaticMesh = await (
        await proj.spatial.reconstruct({
          segmentation: seg.segmentation,
          segmentId: hepaticSegId,
          idempotencyKey: "ms50-crlm-rec-hepatic",
        })
      ).waitForResult()

      const tumorToPortal = await (
        await proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: tumorMesh.mesh,
          meshB: portalMesh.mesh,
          idempotencyKey: "ms50-crlm-dist-t1-portal",
        })
      ).waitForResult()

      const tumorToHepatic = await (
        await proj.spatial.distance({
          definition: "surface-to-surface",
          meshA: tumorMesh.mesh,
          meshB: hepaticMesh.mesh,
          idempotencyKey: "ms50-crlm-dist-t1-hepatic",
        })
      ).waitForResult()

      expect(tumorToPortal.distanceMm).toBeGreaterThan(0)
      expect(tumorToPortal.output.surfacesIntersect).toBe(false)
      // In CRLM-CT-1005, Tumor_1 directly contacts/intersects the Hepatic vein!
      expect(tumorToHepatic.distanceMm).toBeGreaterThanOrEqual(0)
      expect(tumorToHepatic.output.surfacesIntersect).toBe(
        tumorToHepatic.distanceMm === 0,
      )
      expect(tumorToPortal.output.isApproximation).toBe(false)
      expect(tumorToPortal.output.unit).toBe("mm")
      expect(tumorToPortal.output.coordinateSystem).toBe("LPS")
      expect(hasLeakedPathInJson(tumorToPortal.output)).toBe(false)
      expect(hasLeakedPathInJson(tumorToHepatic.output)).toBe(false)

      // Endpoint-to-endpoint Euclidean distance MUST match reported distanceMm
      const dP = Math.hypot(
        tumorToPortal.pointB[0] - tumorToPortal.pointA[0],
        tumorToPortal.pointB[1] - tumorToPortal.pointA[1],
        tumorToPortal.pointB[2] - tumorToPortal.pointA[2],
      )
      expect(dP).toBeCloseTo(tumorToPortal.distanceMm, 6)

      // Also verify saving the two clinical endpoints as landmarks & measuring point-to-point matches surface distance!
      const lmP1 = await proj.annotations.createPoint({
        label: "Tumor1_Closest_To_Portal",
        pointLPS: tumorToPortal.pointA,
        referenceArtifact: tumorMesh.mesh,
        idempotencyKey: "ms50-crlm-lm-t1",
      })
      const lmP2 = await proj.annotations.createPoint({
        label: "Portal_Closest_To_Tumor1",
        pointLPS: tumorToPortal.pointB,
        referenceArtifact: portalMesh.mesh,
        idempotencyKey: "ms50-crlm-lm-portal",
      })
      const ptCheck = await (
        await proj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: lmP1.annotation },
          pointB: { kind: "landmark", annotation: lmP2.annotation },
          idempotencyKey: "ms50-crlm-pt-check",
        })
      ).waitForResult()
      expect(ptCheck.distanceMm).toBeCloseTo(tumorToPortal.distanceMm, 9)
    },
    240_000,
  )
})

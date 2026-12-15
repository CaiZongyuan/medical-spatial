import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  JobRecordSchema,
  MeshPayloadSchema,
  SERVICE_PERMISSIONS,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
  SpatialInspectMeshOutputSchema,
  SpatialReconstructOutputSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  createClient,
  decodeSurfaceBinaryGeometry,
} from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  ensureWorkspaceService,
  type OwnedWorkspaceService,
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
        timeout: 120_000,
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

function generateSurfaceNiftiPhantomFixture(outDir: string): {
  volumePath: string
  maskDir: string
} {
  mkdirSync(outDir, { recursive: true })
  const maskDir = join(outDir, "masks")
  mkdirSync(maskDir, { recursive: true })
  const volumePath = join(outDir, "surface_phantom_ct.nii.gz")

  const pyScript = `
import pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"

# 16 x 14 x 12 grid, spacing 0.5 x 0.75 x 2.0 mm, non-zero origin (100, -50, 20), X-axis FLIPPED (det = -0.75 < 0)!
spacing = (0.5, 0.75, 2.0)
origin = (100.0, -50.0, 20.0)
direction = (-1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

def write_nii(arr_zyx, path):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(spacing)
    img.SetOrigin(origin)
    img.SetDirection(direction)
    sitk.WriteImage(img, str(path))

ct = np.full((12, 14, 16), -1000, dtype=np.int16)
ct[2:10, 2:12, 2:14] = 85
write_nii(ct, out_dir / "surface_phantom_ct.nii.gz")

# Segment 1: Solid block touching x=0 and z=0 boundaries (x in [0..10), y in [2..10), z in [0..6) -> 480 voxels, 360.0 mm^3)
m1 = np.zeros((12, 14, 16), dtype=np.uint8)
m1[0:6, 2:10, 0:10] = 1
write_nii(m1, mask_dir / "boundary_flipped_block.nii.gz")

# Segment 2: Interior sphere-like object (editable via annotation.applyStroke)
m2 = np.zeros((12, 14, 16), dtype=np.uint8)
m2[3:9, 4:10, 4:12] = 1
write_nii(m2, mask_dir / "interior_block.nii.gz")

# Segment 3: Empty object
m3 = np.zeros((12, 14, 16), dtype=np.uint8)
write_nii(m3, mask_dir / "empty_seg.nii.gz")
`
  execFileSync(resolveVenvPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })
  return { volumePath, maskDir }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    try {
      await svc.stop()
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-28 spatial.reconstruct & spatial.inspectMesh E2E (VTK Flying Edges, WebGL2 Binary, Cache, Source Staleness & Real CRLM-CT-1005 Parity)", () => {
  async function startService(options: {
    wsDir: string
    workspaceId: string
    allowedImportRoots: string[]
    persistentWorker?: boolean
    workerEnvOverrides?: Record<string, string | undefined>
  }) {
    const svc = await ensureWorkspaceService({
      workspaceDir: options.wsDir,
      workspaceId: options.workspaceId,
      hostName: "ms28-e2e-host",
      mode: "standalone",
      port: 0,
      persistentWorker: options.persistentWorker ?? true,
      allowedImportRoots: options.allowedImportRoots,
      workerOptions: {
        envOverrides: options.workerEnvOverrides,
      },
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-ms28",
            principalKind: "cli",
            allowedWorkspaces: [options.workspaceId],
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
          principal: {
            actorId: "observer-readonly-ms28",
            principalKind: "cli",
            allowedWorkspaces: [options.workspaceId],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
      ],
    })
    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service.")
    }
    runningServices.push(svc)
    return {
      svc,
      writerToken: svc.issuedCredentials[0].token,
      readerToken: svc.issuedCredentials[1].token,
    }
  }

  it("reconstructs flipped-axis boundary-touching, preview-smoothed, and empty meshes via CLI/SDK/HTTP with WebGL2 binary download and verified cache reuse", async () => {
    const wsDir = makeTempDir("ms28-e2e-ws-")
    const fixtureDir = makeTempDir("ms28-e2e-fix-")
    const { volumePath, maskDir } = generateSurfaceNiftiPhantomFixture(fixtureDir)
    const workspaceId = "ws-ms28-e2e"
    const projectId = "proj-surface"

    const { svc, writerToken, readerToken } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
    })

    const writer = createClient({
      baseUrl: svc.baseUrl,
      token: writerToken,
      workspaceId,
      projectId,
    })
    const reader = createClient({
      baseUrl: svc.baseUrl,
      token: readerToken,
      workspaceId,
      projectId,
    })

    await writer.projects.create({
      projectId,
      name: "Surface Reconstruction E2E",
      idempotencyKey: "ms28-proj-1",
    })
    const writerProj = writer.projects.open(projectId)
    const readerProj = reader.projects.open(projectId)

    const volImport = await writerProj.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      name: "Flipped Anisotropic Phantom",
      idempotencyKey: "ms28-vol-1",
    })
    const maskImport = await writerProj.nifti.importMask({
      referenceVolume: volImport.volume,
      source: { kind: "path", path: maskDir },
      name: "Flipped Boundary + Empty Mask Set",
      idempotencyKey: "ms28-mask-1",
      segments: [
        {
          segmentId: "seg-1-boundary",
          segmentNumber: 1,
          label: "Boundary Flipped Block",
          fileName: "boundary_flipped_block.nii.gz",
        },
        {
          segmentId: "seg-2-interior",
          segmentNumber: 2,
          label: "Interior Block",
          fileName: "interior_block.nii.gz",
        },
        {
          segmentId: "seg-3-empty",
          segmentNumber: 3,
          label: "Empty Segment",
          fileName: "empty_seg.nii.gz",
        },
      ],
    })
    const segRef = maskImport.segmentation

    // 1. Read-only user rejected 403 on spatial.reconstruct
    await expect(
      readerProj.spatial.reconstruct({
        segmentation: segRef,
        segmentId: "seg-1-boundary",
        idempotencyKey: "ms28-ro-denied",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError &&
        err.httpStatus === 403 &&
        err.code === "PERMISSION_DENIED",
    )

    // 2. CLI reconstruct formal mesh on flipped-axis boundary-touching segment
    const cliFormal = await runCliSubprocess(
      [
        "spatial",
        "reconstruct",
        "--segmentation",
        `${segRef.id}@${segRef.revision}`,
        "--segment",
        "seg-1-boundary",
        "--role",
        "formal",
        "--idempotency-key",
        "ms28-cli-formal-1",
        "--json",
      ],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: writerToken,
        MS_WORKSPACE_ID: workspaceId,
        MS_PROJECT_ID: projectId,
      },
    )
    expect(cliFormal.exitCode).toBe(0)
    const cliFormalBody = JSON.parse(cliFormal.stdout) as {
      ok: boolean
      data: unknown
    }
    expect(cliFormalBody.ok).toBe(true)
    expect(hasLeakedPathInJson(cliFormalBody)).toBe(false)
    const formalJob = JobRecordSchema.parse(cliFormalBody.data)
    expect(formalJob.status).toBe("succeeded")
    const formalOut = SpatialReconstructOutputSchema.parse(formalJob.result)

    expect(formalOut.cacheHit).toBe(false)
    expect(formalOut.meshRole).toBe("formal")
    expect(formalOut.isHistorical).toBe(false)
    expect(formalOut.latestSourceRevision).toBe(1)
    expect(formalOut.algorithmId).toBe(SPATIAL_RECONSTRUCT_ALGORITHM_ID)
    expect(formalOut.algorithmVersion).toBe(SPATIAL_RECONSTRUCT_ALGORITHM_VERSION)
    expect(formalOut.isovalue).toBe(0.5)
    expect(formalOut.boundaryPadVoxels).toBe(1)
    expect(formalOut.degenerateTriangleCount).toBe(0)
    expect(formalOut.sourceMaskVoxelCount).toBe(480)
    expect(formalOut.sourceMaskVolumeMm3).toBeCloseTo(360.0, 5)
    expect(formalOut.cropGeometry?.affineDeterminantSign).toBe(-1)
    expect(formalOut.cropGeometry?.touchedGridBoundary).toBe(true)

    // Exact analytical 0.5 isosurface LPS bounds for x in [-0.5, 9.5], y in [1.5, 9.5], z in [-0.5, 5.5]
    // X = 100 - 0.5*x -> [95.25, 100.25]; Y = -50 + 0.75*y -> [-48.875, -42.875]; Z = 20 + 2.0*z -> [19.0, 31.0]
    expect(formalOut.boundsLPS).not.toBeNull()
    const expectedBounds = [95.25, 100.25, -48.875, -42.875, 19.0, 31.0]
    for (let i = 0; i < 6; i += 1) {
      expect(Math.abs(formalOut.boundsLPS![i] - expectedBounds[i])).toBeLessThanOrEqual(
        1e-4,
      )
    }

    // 3. Download packed WebGL2 MSBG binary & VTP via authorized GET /v1/assets/:assetId as read-only user!
    expect(formalOut.binaryGeometryAssetRef).not.toBeNull()
    expect(formalOut.vtpAssetRef).not.toBeNull()
    const binAssetRes = await readerProj.assets.read(
      formalOut.binaryGeometryAssetRef!.assetId,
    )
    expect(binAssetRes.sha256).toBe(formalOut.binaryGeometryAssetRef!.sha256)
    const decodedGeom = decodeSurfaceBinaryGeometry(binAssetRes.bytes)
    expect(decodedGeom.vertexCount).toBe(formalOut.vertexCount)
    expect(decodedGeom.triangleCount).toBe(formalOut.triangleCount)
    expect(decodedGeom.vertices).toBeInstanceOf(Float32Array)
    expect(decodedGeom.normals).toBeInstanceOf(Float32Array)
    expect(decodedGeom.indices).toBeInstanceOf(Uint32Array)

    // Verify decoded WebGL2 vertices match reported boundsLPS directly!
    let minX = Infinity
    let maxX = -Infinity
    for (let i = 0; i < decodedGeom.vertexCount; i += 1) {
      const x = decodedGeom.vertices[i * 3]
      if (x < minX) minX = x
      if (x > maxX) maxX = x
    }
    expect(Math.abs(minX - formalOut.boundsLPS![0])).toBeLessThan(1e-3)
    expect(Math.abs(maxX - formalOut.boundsLPS![1])).toBeLessThan(1e-3)

    const vtpAssetRes = await readerProj.assets.read(formalOut.vtpAssetRef!.assetId)
    expect(vtpAssetRes.sha256).toBe(formalOut.vtpAssetRef!.sha256)
    expect(Buffer.from(vtpAssetRes.bytes).toString("utf8", 0, 64)).toContain(
      "<VTKFile",
    )

    // 4. Cache reuse: identical (source, segment, formal, default params) with NEW idempotencyKey -> cacheHit: true!
    const cachedRes = await writerProj.reconstructSurface({
      segmentation: segRef,
      segmentId: "seg-1-boundary",
      meshRole: "formal",
      idempotencyKey: "ms28-sdk-cache-hit-1",
    })
    expect(cachedRes.cacheHit).toBe(true)
    expect(cachedRes.cachedFromMesh).toEqual(formalOut.mesh)
    expect(cachedRes.mesh).toEqual(formalOut.mesh)
    expect(cachedRes.surfaceSha256).toBe(formalOut.surfaceSha256)

    // 5. Preview mesh with smoothing & decimation: distinct meshRole="preview", fewer tris, IDENTICAL sourceMaskVolumeMm3!
    const previewRes = await writerProj.reconstructSurface({
      segmentation: segRef,
      segmentId: "seg-1-boundary",
      meshRole: "preview",
      smoothingIterations: 15,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0.4,
      idempotencyKey: "ms28-sdk-preview-smooth-1",
    })
    expect(previewRes.cacheHit).toBe(false)
    expect(previewRes.meshRole).toBe("preview")
    expect(previewRes.mesh.id).not.toBe(formalOut.mesh.id)
    expect(previewRes.triangleCount).toBeLessThan(formalOut.triangleCount)
    expect(previewRes.degenerateTriangleCount).toBe(0)
    expect(previewRes.sourceMaskVoxelCount).toBe(480)
    expect(previewRes.sourceMaskVolumeMm3).toBeCloseTo(360.0, 5)
    expect(previewRes.surfaceSha256).not.toBe(formalOut.surfaceSha256)

    // 6. Empty segment handled cleanly without crashing VTK
    const emptyRes = await writerProj.reconstructSurface({
      segmentation: segRef,
      segmentId: "seg-3-empty",
      meshRole: "formal",
      idempotencyKey: "ms28-sdk-empty-1",
    })
    expect(emptyRes.output.isEmpty).toBe(true)
    expect(emptyRes.vertexCount).toBe(0)
    expect(emptyRes.triangleCount).toBe(0)
    expect(emptyRes.degenerateTriangleCount).toBe(0)
    expect(emptyRes.boundsLPS).toBeNull()
    expect(emptyRes.sourceMaskVoxelCount).toBe(0)
    const emptyBin = decodeSurfaceBinaryGeometry(
      (await readerProj.assets.read(emptyRes.binaryGeometryAssetRef!.assetId)).bytes,
    )
    expect(emptyBin.vertexCount).toBe(0)
    expect(emptyBin.triangleCount).toBe(0)

    // 7. Read-only inspect-mesh via CLI
    const cliInspect = await runCliSubprocess(
      [
        "spatial",
        "inspect-mesh",
        "--mesh",
        `${formalOut.mesh.id}@${formalOut.mesh.revision}`,
        "--json",
      ],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: readerToken,
        MS_WORKSPACE_ID: workspaceId,
        MS_PROJECT_ID: projectId,
      },
    )
    expect(cliInspect.exitCode).toBe(0)
    const inspectBody = JSON.parse(cliInspect.stdout) as { ok: boolean; data: unknown }
    const inspected = SpatialInspectMeshOutputSchema.parse(inspectBody.data)
    expect(inspected.mesh).toEqual(formalOut.mesh)
    expect(inspected.isHistorical).toBe(false)
    expect(inspected.latestSourceRevision).toBe(1)
  }, 60_000)

  it("marks old meshes historical on seg@1->seg@2 edit, keeps late seg@1 jobs strictly pinned to seg@1, and rejects invalid output with 0 published meshes", async () => {
    const wsDir = makeTempDir("ms28-stale-ws-")
    const fixtureDir = makeTempDir("ms28-stale-fix-")
    const { volumePath, maskDir } = generateSurfaceNiftiPhantomFixture(fixtureDir)
    const workspaceId = "ws-ms28-stale"
    const projectId = "proj-stale"

    const { svc, writerToken, readerToken } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
      persistentWorker: false,
      workerEnvOverrides: { MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS: "600" },
    })

    const writer = createClient({
      baseUrl: svc.baseUrl,
      token: writerToken,
      workspaceId,
      projectId,
    })
    const reader = createClient({
      baseUrl: svc.baseUrl,
      token: readerToken,
      workspaceId,
      projectId,
    })

    await writer.projects.create({
      projectId,
      name: "Staleness & Late Job Study",
      idempotencyKey: "ms28-stale-proj",
    })
    const writerProj = writer.projects.open(projectId)
    const readerProj = reader.projects.open(projectId)

    const volImport = await writerProj.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      idempotencyKey: "ms28-stale-vol",
    })
    const maskImport = await writerProj.nifti.importMask({
      referenceVolume: volImport.volume,
      source: { kind: "path", path: maskDir },
      idempotencyKey: "ms28-stale-mask",
      segments: [
        {
          segmentId: "seg-2-interior",
          segmentNumber: 2,
          label: "Interior Block",
          fileName: "interior_block.nii.gz",
        },
      ],
    })
    const segRev1 = maskImport.segmentation

    // 1. Reconstruct initial formal mesh on seg@1
    const mesh1 = await writerProj.reconstructSurface({
      segmentation: segRev1,
      segmentId: "seg-2-interior",
      meshRole: "formal",
      smoothingIterations: 0,
      idempotencyKey: "ms28-stale-mesh-r1",
    })
    expect(mesh1.sourceSegmentation).toEqual(segRev1)
    expect(mesh1.isHistorical).toBe(false)
    expect(mesh1.latestSourceRevision).toBe(1)
    const origVoxels = mesh1.sourceMaskVoxelCount
    expect(origVoxels).toBe(6 * 6 * 8) // 288 voxels

    // 2. Submit a SECOND job on seg@1 (with smoothingIterations=8 so it misses cache & runs ~500ms)
    const lateHandle = await writerProj.spatial.reconstruct({
      segmentation: segRev1,
      segmentId: "seg-2-interior",
      meshRole: "formal",
      smoothingIterations: 8,
      idempotencyKey: "ms28-stale-late-r1",
    })

    // 3. Immediately open draft from seg@1 and apply an additive stroke on slice z=10 (outside z=3..9) -> creates seg@2!
    const draft = await writerProj.drafts.create({
      base: segRev1,
      idempotencyKey: "ms28-stale-draft",
    })
    // On this grid: X = 100 - 0.5*x, Y = -50 + 0.75*y, Z = 20 + 2.0*z
    // At voxel (8, 7, 10) -> LPS (96.0, -44.75, 40.0)
    const strokeRes = await writerProj.drafts.applyStroke({
      draftId: draft.draft.draftId,
      expectedHead: segRev1,
      segmentId: "seg-2-interior",
      operation: "paint",
      plane: "axial",
      sliceIndex: 10,
      pointsLPS: [[96.0, -44.75, 40.0]],
      radiusMm: 2.0,
      idempotencyKey: "ms28-stale-stroke",
    })
    const segRev2 = strokeRes.head
    expect(segRev2).toEqual({ id: segRev1.id, revision: 2 })
    expect(strokeRes.addedVoxels).toBeGreaterThan(0)

    // 4. Wait for late-arriving seg@1 job to finish -> MUST remain strictly pinned to seg@1 and marked isHistorical: true!
    const lateResult = await lateHandle.waitForResult()
    expect(lateResult.sourceSegmentation).toEqual(segRev1)
    expect(lateResult.sourceMaskVoxelCount).toBe(origVoxels)
    expect(lateResult.isHistorical).toBe(true)
    expect(lateResult.latestSourceRevision).toBe(2)

    // 5. Inspect original mesh1 -> now automatically flagged isHistorical: true, latestSourceRevision: 2, still 100% queryable!
    const mesh1AfterEdit = await readerProj.spatial.inspectMesh(mesh1.mesh)
    expect(mesh1AfterEdit.sourceSegmentation).toEqual(segRev1)
    expect(mesh1AfterEdit.isHistorical).toBe(true)
    expect(mesh1AfterEdit.latestSourceRevision).toBe(2)
    expect(mesh1AfterEdit.sourceMaskVoxelCount).toBe(origVoxels)

    // 6. Reconstruct fresh mesh2 on seg@2 -> isHistorical: false, updated voxel count & expanded maxZ bound!
    const mesh2 = await writerProj.reconstructSurface({
      segmentation: segRev2,
      segmentId: "seg-2-interior",
      meshRole: "formal",
      smoothingIterations: 0,
      idempotencyKey: "ms28-stale-mesh-r2",
    })
    expect(mesh2.sourceSegmentation).toEqual(segRev2)
    expect(mesh2.isHistorical).toBe(false)
    expect(mesh2.latestSourceRevision).toBe(2)
    expect(mesh2.sourceMaskVoxelCount).toBe(origVoxels + strokeRes.addedVoxels)
    expect(mesh2.boundsLPS![5]).toBeGreaterThan(mesh1.boundsLPS![5])

    // 7. Invalid output validation test (real worker rejects invalid output & publishes ZERO mesh artifacts!)
    const wsDirBad = makeTempDir("ms28-badout-ws-")
    const { svc: svcBad, writerToken: writerBadToken } = await startService({
      wsDir: wsDirBad,
      workspaceId: "ws-ms28-badout",
      allowedImportRoots: [fixtureDir],
      workerEnvOverrides: { MS_SPATIAL_RECONSTRUCT_INJECT_INVALID_OUTPUT: "1" },
    })
    const badClient = createClient({
      baseUrl: svcBad.baseUrl,
      token: writerBadToken,
      workspaceId: "ws-ms28-badout",
      projectId: "proj-bad",
    })
    await badClient.projects.create({
      projectId: "proj-bad",
      name: "Invalid Output Rejection",
      idempotencyKey: "ms28-bad-proj",
    })
    const badProj = badClient.projects.open("proj-bad")
    const badVol = await badProj.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      idempotencyKey: "ms28-bad-vol",
    })
    const badMask = await badProj.nifti.importMask({
      referenceVolume: badVol.volume,
      source: { kind: "path", path: maskDir },
      idempotencyKey: "ms28-bad-mask",
      segments: [
        {
          segmentId: "seg-2-interior",
          segmentNumber: 2,
          label: "Interior Block",
          fileName: "interior_block.nii.gz",
        },
      ],
    })
    const badHandle = await badProj.spatial.reconstruct({
      segmentation: badMask.segmentation,
      segmentId: "seg-2-interior",
      idempotencyKey: "ms28-bad-rec",
    })
    const badJob = await badClient.waitForJob(badHandle.jobId, {
      workspaceId: "ws-ms28-badout",
      pollIntervalMs: 25,
    })
    expect(badJob.status).toBe("failed")
    expect(badJob.error?.code).toBe("WORKER_FAILED")
    expect(badJob.receipt).toBeNull()
    const meshesAfterFail = await badClient.artifacts.list({
      workspaceId: "ws-ms28-badout",
      projectId: "proj-bad",
      kind: "mesh",
    })
    expect(meshesAfterFail.totalCount).toBe(0)
  }, 60_000)

  it("achieves exact Slicer 5.12.4 topology & <= 1e-5 mm bounds parity on real TCIA CRLM-CT-1005 Liver & Tumor_1 with smoothing volume invariance and cache hit", async () => {
    const crlm = findLocalTciaCrlmPaths()
    if (!crlm) {
      return
    }

    const wsDir = makeTempDir("ms28-crlm-ws-")
    const workspaceId = "ws-ms28-crlm"
    const projectId = "proj-crlm-1005"

    const { svc, writerToken, readerToken } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [dirname(crlm.ctDir)],
    })

    const writer = createClient({
      baseUrl: svc.baseUrl,
      token: writerToken,
      workspaceId,
      projectId,
    })
    const reader = createClient({
      baseUrl: svc.baseUrl,
      token: readerToken,
      workspaceId,
      projectId,
    })

    await writer.projects.create({
      projectId,
      name: "CRLM-CT-1005 Surface Parity",
      idempotencyKey: "ms28-crlm-proj",
    })
    const proj = writer.projects.open(projectId)
    const readerProj = reader.projects.open(projectId)

    const ctImport = await proj.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 CT",
      idempotencyKey: "ms28-crlm-ct",
    })
    const segImport = await proj.segmentations.importFromDirectory({
      volume: ctImport.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 SEG",
      idempotencyKey: "ms28-crlm-seg",
    })
    const segRef = segImport.segmentation

    // Reconstruct Liver (#1) and Tumor_1 (#5) formal unsmoothed surfaces
    const liverMesh = await proj.reconstructSurface({
      segmentation: segRef,
      segmentId: "seg-1-liver",
      meshRole: "formal",
      smoothingIterations: 0,
      idempotencyKey: "ms28-crlm-liver",
    })
    const tumorMesh = await proj.reconstructSurface({
      segmentation: segRef,
      segmentId: "seg-5-tumor-1",
      meshRole: "formal",
      smoothingIterations: 0,
      idempotencyKey: "ms28-crlm-tumor1",
    })

    // Authoritative 3D Slicer 5.12.4 parity assertions (docs/evidence/M0/MS-05.md)
    expect(liverMesh.vertexCount).toBe(141_278)
    expect(liverMesh.triangleCount).toBe(282_552)
    expect(liverMesh.degenerateTriangleCount).toBe(0)
    expect(liverMesh.sourceMaskVoxelCount).toBe(1_413_327)
    expect(liverMesh.sourceMaskVolumeMm3).toBeCloseTo(1_261_791.977701, 2)
    const liverSlicerBounds = [
      -157.768574, 25.073134, -135.965858, 53.819206, -383.25, -234.75,
    ]
    for (let i = 0; i < 6; i += 1) {
      expect(
        Math.abs(liverMesh.boundsLPS![i] - liverSlicerBounds[i]),
      ).toBeLessThanOrEqual(1e-5)
    }

    expect(tumorMesh.vertexCount).toBe(15_420)
    expect(tumorMesh.triangleCount).toBe(30_836)
    expect(tumorMesh.degenerateTriangleCount).toBe(0)
    expect(tumorMesh.sourceMaskVoxelCount).toBe(52_187)
    expect(tumorMesh.sourceMaskVolumeMm3).toBeCloseTo(46_591.579967, 2)
    const tumorSlicerBounds = [
      -126.909214, -78.305722, -119.764694, -54.960038, -317.25, -272.25,
    ]
    for (let i = 0; i < 6; i += 1) {
      expect(
        Math.abs(tumorMesh.boundsLPS![i] - tumorSlicerBounds[i]),
      ).toBeLessThanOrEqual(1e-5)
    }

    // Landmark check: tumor_1_interior (-101.835984, -84.662172, -292.5) lies strictly inside both Tumor_1 & Liver bounds
    const landmark: [number, number, number] = [-101.835984, -84.662172, -292.5]
    for (const m of [liverMesh, tumorMesh]) {
      const b = m.boundsLPS!
      expect(landmark[0]).toBeGreaterThan(b[0])
      expect(landmark[0]).toBeLessThan(b[1])
      expect(landmark[1]).toBeGreaterThan(b[2])
      expect(landmark[1]).toBeLessThan(b[3])
      expect(landmark[2]).toBeGreaterThan(b[4])
      expect(landmark[2]).toBeLessThan(b[5])
    }

    // Verify WebGL2 MSBG binary download for Tumor_1
    const tumorBin = decodeSurfaceBinaryGeometry(
      (await readerProj.assets.read(tumorMesh.binaryGeometryAssetRef!.assetId)).bytes,
    )
    expect(tumorBin.vertexCount).toBe(15_420)
    expect(tumorBin.triangleCount).toBe(30_836)

    // Verify smoothed + decimated preview for Tumor_1 keeps authoritative sourceMaskVolumeMm3 100% invariant
    const tumorPreview = await proj.reconstructSurface({
      segmentation: segRef,
      segmentId: "seg-5-tumor-1",
      meshRole: "preview",
      smoothingIterations: 15,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0.5,
      idempotencyKey: "ms28-crlm-tumor1-preview",
    })
    expect(tumorPreview.meshRole).toBe("preview")
    expect(tumorPreview.triangleCount).toBeLessThan(tumorMesh.triangleCount * 0.65)
    expect(tumorPreview.sourceMaskVoxelCount).toBe(52_187)
    expect(tumorPreview.sourceMaskVolumeMm3).toBeCloseTo(46_591.579967, 2)
    expect(tumorPreview.degenerateTriangleCount).toBe(0)

    // Verify cache hit for Tumor_1 formal with a new idempotencyKey
    const tumorCached = await proj.reconstructSurface({
      segmentation: segRef,
      segmentId: "seg-5-tumor-1",
      meshRole: "formal",
      smoothingIterations: 0,
      idempotencyKey: "ms28-crlm-tumor1-cache-hit",
    })
    expect(tumorCached.cacheHit).toBe(true)
    expect(tumorCached.cachedFromMesh).toEqual(tumorMesh.mesh)

    // Verify persisted mesh revision metadata & source_edges
    const meshRev = await readerProj.artifacts.getRevision(
      tumorMesh.mesh.id,
      tumorMesh.mesh.revision,
    )
    expect(meshRev.artifact.kind).toBe("mesh")
    expect(meshRev.revision.sources).toEqual([segRef])
    const parsedPayload = MeshPayloadSchema.parse(meshRev.revision.payload)
    expect(parsedPayload.jobId).toBe(tumorMesh.jobId)
  }, 120_000)
})

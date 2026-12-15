import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  ApplyContourOutputSchema,
  ApplyPatchOutputSchema,
  SERVICE_PERMISSIONS,
  UpdateSegmentSemanticsOutputSchema,
  type Vec3,
  VectorContourAnnotationPayloadSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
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

function findCrlmDataRoot(): string | null {
  let current = REPO_ROOT
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = resolve(current, ".scratch", "data", "tcia-crlm")
    if (
      existsSync(resolve(candidate, "ct")) &&
      existsSync(resolve(candidate, "seg"))
    ) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function hasLeakedPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some((item) => hasLeakedPath(item))
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      hasLeakedPath(v),
    )
  }
  return false
}

function voxelToLps(
  voxelToWorld: readonly number[],
  x: number,
  y: number,
  z: number,
): Vec3 {
  return [
    voxelToWorld[0] * x +
      voxelToWorld[1] * y +
      voxelToWorld[2] * z +
      voxelToWorld[3],
    voxelToWorld[4] * x +
      voxelToWorld[5] * y +
      voxelToWorld[6] * z +
      voxelToWorld[7],
    voxelToWorld[8] * x +
      voxelToWorld[9] * y +
      voxelToWorld[10] * z +
      voxelToWorld[11],
  ]
}

function rectPolygonLps(
  voxelToWorld: readonly number[],
  z: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): Vec3[] {
  return [
    voxelToLps(voxelToWorld, x0, y0, z),
    voxelToLps(voxelToWorld, x1, y0, z),
    voxelToLps(voxelToWorld, x1, y1, z),
    voxelToLps(voxelToWorld, x0, y1, z),
  ]
}

function formatPolygonFlag(poly: readonly Vec3[]): string {
  return poly.map((p) => p.map((c) => Number(c.toFixed(6))).join(",")).join(";")
}

interface CliRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

async function runCli(
  args: string[],
  env?: Record<string, string>,
): Promise<CliRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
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

function synthesizeMutexNiftiCase(outRoot: string): {
  volPath: string
  masksDir: string
  liverVoxels: number
  zoneAVoxels: number
  zoneBVoxels: number
} {
  const script = `
import json, pathlib, sys
import numpy as np
from medical_spatial_engine.nifti_io import write_nifti_file

root = pathlib.Path(sys.argv[1])
masks_dir = root / "masks"
masks_dir.mkdir(parents=True, exist_ok=True)

nx, ny, nz = 40, 32, 10
vol = np.zeros((nz, ny, nx), dtype=np.int16)
vol[2:8, 6:26, 6:34] = 65

affine_ras = np.array([
    [-1.0,  0.0, 0.0,  100.0],
    [ 0.0, -1.0, 0.0,   50.0],
    [ 0.0,  0.0, 2.0,  -20.0],
    [ 0.0,  0.0, 0.0,    1.0],
], dtype=np.float64)

vol_path = root / "liver_mutex_ct.nii.gz"
write_nifti_file(vol_path, vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:8, 6:26, 6:34] = 1
zone_a = np.zeros((nz, ny, nx), dtype=np.uint8)
zone_a[3:7, 8:24, 8:20] = 1   # x in [8,20)
zone_b = np.zeros((nz, ny, nx), dtype=np.uint8)
zone_b[3:7, 8:24, 20:32] = 1  # x in [20,32), disjoint from zone_a

write_nifti_file(masks_dir / "liver.nii.gz", liver, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(masks_dir / "zone_a.nii.gz", zone_a, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(masks_dir / "zone_b.nii.gz", zone_b, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

print(json.dumps({
    "volPath": str(vol_path),
    "masksDir": str(masks_dir),
    "liverVoxels": int(np.count_nonzero(liver)),
    "zoneAVoxels": int(np.count_nonzero(zone_a)),
    "zoneBVoxels": int(np.count_nonzero(zone_b)),
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", script, outRoot], {
    encoding: "utf8",
    timeout: 30_000,
  })
  return JSON.parse(stdout.trim()) as {
    volPath: string
    masksDir: string
    liverVoxels: number
    zoneAVoxels: number
    zoneBVoxels: number
  }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    await svc.stop()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-22 E2E Contour, Scissors, Local Patch, Overlap & Mutually-Exclusive Partition API/SDK/CLI", () => {
  it("Golden Set 2 (Mutex) + Semantics Grid Invariance + Scissors + Local Binary Patch + Negative Matrix via SDK & CLI", async () => {
    const wsDir = makeTempDir("ms22-api-mutex-ws-")
    const dataDir = makeTempDir("ms22-api-mutex-data-")
    const synth = synthesizeMutexNiftiCase(dataDir)

    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms22-mutex",
      hostName: "ms22-mutex-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [dataDir],
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-full",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms22-mutex"],
            allowedProjects: ["proj-mutex"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
            ],
          },
        },
        {
          principal: {
            actorId: "researcher-zone-a-only",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms22-mutex"],
            allowedProjects: ["proj-mutex"],
            allowedSegments: ["seg-zone-a"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          } as unknown as NonNullable<
            Parameters<typeof ensureWorkspaceService>[0]["initialCredentials"]
          >[number]["principal"],
        },
      ],
    })
    if (!svc.isOwner) throw new Error("Expected owned workspace service.")
    runningServices.push(svc)

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms22-mutex").store
    store.createProject({ projectId: "proj-mutex", name: "Couinaud Mutex Case" })

    const fullToken = svc.issuedCredentials[0].token
    const restrictedToken = svc.issuedCredentials[1].token

    const sdk = createClient({
      baseUrl: svc.baseUrl,
      token: fullToken,
      workspaceId: "ws-ms22-mutex",
      projectId: "proj-mutex",
    })
    const project = sdk.projects.open("proj-mutex")

    const restrictedSdk = createClient({
      baseUrl: svc.baseUrl,
      token: restrictedToken,
      workspaceId: "ws-ms22-mutex",
      projectId: "proj-mutex",
    })
    const restrictedProject = restrictedSdk.projects.open("proj-mutex")

    // Import NIfTI CT + 3 segments (Liver + ZoneA + ZoneB)
    const volImport = await project.nifti.importVolume({
      source: { kind: "path", path: synth.volPath },
      name: "Liver Mutex CT",
      idempotencyKey: "ms22-vol-1",
    })
    const segImport = await project.nifti.importMask({
      referenceVolume: volImport.volume,
      source: { kind: "path", path: synth.masksDir },
      segments: [
        { segmentId: "seg-liver", label: "Liver", fileName: "liver.nii.gz" },
        { segmentId: "seg-zone-a", label: "ZoneA", fileName: "zone_a.nii.gz" },
        { segmentId: "seg-zone-b", label: "ZoneB", fileName: "zone_b.nii.gz" },
      ],
      name: "Liver + Zones Segmentation",
      idempotencyKey: "ms22-seg-1",
    })
    const baseSeg = segImport.segmentation
    const grid = segImport.referenceGrid

    const draft = await project.drafts.create({
      base: baseSeg,
      draftId: "draft-mutex-e2e",
      idempotencyKey: "ms22-draft-1",
    })

    // 1. Update segment semantics via CLI (assign partitionGroup + display layer metadata) -> RegularGrid preserved!
    const semCliA = await runCli(
      [
        "draft",
        "semantics",
        "--draft",
        draft.draft.draftId,
        "--expected-head",
        `${draft.head.id}@${draft.head.revision}`,
        "--segment",
        "seg-zone-a",
        "--label",
        "ZoneA_Couinaud",
        "--partition-group",
        "couinaud-lr",
        "--hidden-segments",
        "seg-liver",
        "--idempotency-key",
        "ms22-sem-a",
        "--json",
      ],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: fullToken,
        MS_WORKSPACE_ID: "ws-ms22-mutex",
        MS_PROJECT_ID: "proj-mutex",
      },
    )
    expect(semCliA.exitCode).toBe(0)
    const semJsonA = JSON.parse(semCliA.stdout) as { ok: boolean; data: unknown }
    expect(semJsonA.ok).toBe(true)
    const semOutA = UpdateSegmentSemanticsOutputSchema.parse(semJsonA.data)
    expect(semOutA.gridPreserved).toBe(true)
    expect(semOutA.maskDigestsPreserved).toBe(true)
    expect(semOutA.regularGrid).toEqual(grid)
    expect(hasLeakedPath(semJsonA)).toBe(false)

    // Blocker-4 regression: TS updateSegmentSemantics digests on an integer-affine grid MUST match
    // Python Spatial Worker's canonical JSON float serialization byte-for-byte on a subsequent no-op contour!
    const emptyCornerPoly = rectPolygonLps(grid.voxelToWorld, 0, 1, 3, 1, 3)
    const noopCheck = await project.drafts.applyContour({
      draftId: draft.draft.draftId,
      expectedHead: semOutA.head,
      segmentId: "seg-zone-a",
      action: "erase",
      plane: "axial",
      sliceIndex: 0,
      polygonLPS: emptyCornerPoly,
      normalLPS: [0, 0, 1],
      idempotencyKey: "ms22-b4-digest-parity-noop",
    })
    expect(noopCheck.noChange).toBe(true)
    expect(noopCheck.head).toEqual(semOutA.head)
    expect(noopCheck.segmentPatches[0].beforeObjectDigestSha256).toBe(
      semOutA.segment.objectDigestSha256,
    )
    expect(noopCheck.contentDigestSha256).toBe(semOutA.contentDigestSha256)
    expect(noopCheck.segmentationLogicalDigestSha256).toBe(
      semOutA.segmentationLogicalDigestSha256,
    )

    const semOutB = await project.drafts.updateSegmentSemantics({
      draftId: draft.draft.draftId,
      expectedHead: semOutA.head,
      segmentId: "seg-zone-b",
      partitionGroup: "couinaud-lr",
      idempotencyKey: "ms22-sem-b",
    })
    expect(semOutB.gridPreserved).toBe(true)

    const baselineInspected = await project.segmentations.inspect(
      semOutB.head.id,
      semOutB.head.revision,
    )
    const baseLiver = baselineInspected.segments.find((s) => s.segmentId === "seg-liver")!
    const baseZoneA = baselineInspected.segments.find((s) => s.segmentId === "seg-zone-a")!
    const baseZoneB = baselineInspected.segments.find((s) => s.segmentId === "seg-zone-b")!

    // 2. Negative Matrix (Zero Partial Success!) on current head:
    const overlapPoly = rectPolygonLps(grid.voxelToWorld, 5, 16, 24, 10, 20)

    // 2a. Non-coplanar polygon
    const nonCoplanarPoly: Vec3[] = [
      overlapPoly[0],
      overlapPoly[1],
      [overlapPoly[2][0], overlapPoly[2][1], overlapPoly[2][2] + 0.25],
      overlapPoly[3],
    ]
    await expect(
      project.drafts.applyContour({
        draftId: draft.draft.draftId,
        expectedHead: semOutB.head,
        segmentId: "seg-zone-a",
        action: "fill",
        plane: "axial",
        sliceIndex: 5,
        polygonLPS: nonCoplanarPoly,
        normalLPS: [0, 0, 1],
        idempotencyKey: "ms22-neg-noncoplanar",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: {
        reason: "NON_COPLANAR_POLYGON",
        failedObjects: [expect.objectContaining({ segmentId: "seg-zone-a" })],
      },
    })

    // 2b. Degenerate / collinear polygon
    await expect(
      project.drafts.applyContour({
        draftId: draft.draft.draftId,
        expectedHead: semOutB.head,
        segmentId: "seg-zone-a",
        action: "fill",
        plane: "axial",
        sliceIndex: 5,
        polygonLPS: [
          voxelToLps(grid.voxelToWorld, 10, 10, 5),
          voxelToLps(grid.voxelToWorld, 15, 15, 5),
          voxelToLps(grid.voxelToWorld, 20, 20, 5),
        ],
        normalLPS: [0, 0, 1],
        idempotencyKey: "ms22-neg-degenerate",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: {
        reason: "DEGENERATE_POLYGON",
        failedObjects: [expect.objectContaining({ segmentId: "seg-zone-a" })],
      },
    })

    // 2c. Unauthorized neighbor segment (principal only has seg-zone-a, NOT seg-zone-b!) -> 403 PERMISSION_DENIED, zero partial mutation!
    await expect(
      restrictedProject.drafts.applyContour({
        draftId: draft.draft.draftId,
        expectedHead: semOutB.head,
        segmentId: "seg-zone-a",
        action: "fill",
        plane: "axial",
        sliceIndex: 5,
        polygonLPS: overlapPoly,
        normalLPS: [0, 0, 1],
        partitionPolicy: {
          mode: "mutually-exclusive",
          mutexSegmentIds: ["seg-zone-b"],
        },
        idempotencyKey: "ms22-neg-unauth-neighbor",
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      httpStatus: 403,
      details: {
        reason: "UNAUTHORIZED_NEIGHBOR_SEGMENT",
        failedObjects: [expect.objectContaining({ segmentId: "seg-zone-b" })],
      },
    })

    // Verify head did NOT advance after all negative rejections
    const afterNegDraft = await project.drafts.inspect(draft.draft.draftId)
    expect(afterNegDraft.draft.head).toEqual(semOutB.head)

    // 3. Golden Set 2: Mutually-exclusive contour fill via CLI using partitionGroup 'couinaud-lr'
    // Polygon covers x in [16..24] (overlap with ZoneB is x=20..24 => 5 cols x 11 rows = 55 voxels!)
    const mutexCli = await runCli(
      [
        "draft",
        "contour",
        "--draft",
        draft.draft.draftId,
        "--expected-head",
        `${semOutB.head.id}@${semOutB.head.revision}`,
        "--segment",
        "seg-zone-a",
        "--action",
        "fill",
        "--plane",
        "axial",
        "--slice",
        "5",
        "--polygon",
        formatPolygonFlag(overlapPoly),
        "--normal",
        "0,0,1",
        "--partition-group",
        "couinaud-lr",
        "--idempotency-key",
        "ms22-mutex-fill-1",
        "--json",
      ],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: fullToken,
        MS_WORKSPACE_ID: "ws-ms22-mutex",
        MS_PROJECT_ID: "proj-mutex",
      },
    )
    expect(mutexCli.exitCode).toBe(0)
    const mutexJson = JSON.parse(mutexCli.stdout) as { ok: boolean; data: unknown }
    expect(mutexJson.ok).toBe(true)
    const mutexOut = ApplyContourOutputSchema.parse(mutexJson.data)
    expect(hasLeakedPath(mutexJson)).toBe(false)

    // Committed atomically in ONE revision affecting BOTH ZoneA and ZoneB!
    expect(mutexOut.head.revision).toBe(semOutB.head.revision + 1)
    expect(mutexOut.affectedSegmentIds).toEqual(["seg-zone-a", "seg-zone-b"])
    const patchA = mutexOut.segmentPatches.find((p) => p.segmentId === "seg-zone-a")!
    const patchB = mutexOut.segmentPatches.find((p) => p.segmentId === "seg-zone-b")!
    expect(patchA.addedVoxels).toBe(55)
    expect(patchB.removedVoxels).toBe(55)
    expect(patchB.role).toBe("mutex-linked")

    // Pairwise overlap ZoneA ∩ ZoneB MUST be 0!
    const ovAB = mutexOut.overlapSummary.find(
      (o) =>
        o.segmentIds.includes("seg-zone-a") &&
        o.segmentIds.includes("seg-zone-b"),
    )!
    expect(ovAB.overlapVoxelCount).toBe(0)
    expect(ovAB.relation).toBe("disjoint")

    // Liver bystander completely untouched (XOR == 0)!
    const midInspected = await project.segmentations.inspect(
      mutexOut.head.id,
      mutexOut.head.revision,
    )
    const midLiver = midInspected.segments.find((s) => s.segmentId === "seg-liver")!
    expect(midLiver.voxelCount).toBe(baseLiver.voxelCount)
    expect(midLiver.logicalMaskSha256).toBe(baseLiver.logicalMaskSha256)

    // Vector annotation artifact persisted and linked in sources!
    expect(mutexOut.vectorAnnotationRef).not.toBeNull()
    expect(mutexOut.sources).toContainEqual(mutexOut.vectorAnnotationRef)
    const annDetail = await sdk.artifacts.getRevision(
      mutexOut.vectorAnnotationRef!.id,
      mutexOut.vectorAnnotationRef!.revision,
      { workspaceId: "ws-ms22-mutex", projectId: "proj-mutex" },
    )
    const annPayload = VectorContourAnnotationPayloadSchema.parse(
      annDetail.revision.payload,
    )
    expect(annPayload.action).toBe("fill")
    expect(annPayload.resultingSegmentation).toEqual(mutexOut.head)

    // 4. Local Binary Patch pre-value mismatch rejection (409 REVISION_CONFLICT, zero head advance!)
    await expect(
      project.drafts.applyPatch({
        draftId: draft.draft.draftId,
        expectedHead: mutexOut.head,
        segmentId: "seg-zone-a",
        bboxIjk: patchA.bboxIjk!,
        expectedBeforeDigestSha256: "f".repeat(64),
        patchEncoding: patchA.encoding,
        patchAssetId: patchA.patchAssetRef!.assetId,
        idempotencyKey: "ms22-patch-wrong-pre",
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      httpStatus: 409,
      details: {
        reason: "PATCH_BEFORE_VALUE_MISMATCH",
        failedObjects: [expect.objectContaining({ segmentId: "seg-zone-a" })],
      },
    })

    // 5. Atomic Inverse Multi-Object Restoration in ONE revision via CLI (`--inverse-of`)!
    const invCli = await runCli(
      [
        "draft",
        "apply-patch",
        "--draft",
        draft.draft.draftId,
        "--expected-head",
        `${mutexOut.head.id}@${mutexOut.head.revision}`,
        "--inverse-of",
        String(mutexOut.head.revision),
        "--idempotency-key",
        "ms22-mutex-inv-1",
        "--json",
      ],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: fullToken,
        MS_WORKSPACE_ID: "ws-ms22-mutex",
        MS_PROJECT_ID: "proj-mutex",
      },
    )
    expect(invCli.exitCode).toBe(0)
    const invJson = JSON.parse(invCli.stdout) as { ok: boolean; data: unknown }
    expect(invJson.ok).toBe(true)
    const invOut = ApplyPatchOutputSchema.parse(invJson.data)
    expect(invOut.head.revision).toBe(mutexOut.head.revision + 1)
    expect(invOut.affectedSegmentIds).toEqual(["seg-zone-a", "seg-zone-b"])

    // Verify BOTH ZoneA and ZoneB restored bit-for-bit to baseline!
    const restoredInspected = await project.segmentations.inspect(
      invOut.head.id,
      invOut.head.revision,
    )
    const resZoneA = restoredInspected.segments.find((s) => s.segmentId === "seg-zone-a")!
    const resZoneB = restoredInspected.segments.find((s) => s.segmentId === "seg-zone-b")!
    expect(resZoneA.voxelCount).toBe(baseZoneA.voxelCount)
    expect(resZoneA.logicalMaskSha256).toBe(baseZoneA.logicalMaskSha256)
    expect(resZoneB.voxelCount).toBe(baseZoneB.voxelCount)
    expect(resZoneB.logicalMaskSha256).toBe(baseZoneB.logicalMaskSha256)

    // 6. Scissors cut-inside on ZoneA
    const cutPoly = rectPolygonLps(grid.voxelToWorld, 5, 10, 14, 10, 14) // 5x5 = 25 voxels
    const cutOut = await project.drafts.applyContour({
      draftId: draft.draft.draftId,
      expectedHead: invOut.head,
      segmentId: "seg-zone-a",
      action: "scissors-cut-inside",
      plane: "axial",
      sliceIndex: 5,
      polygonLPS: cutPoly,
      normalLPS: [0, 0, 1],
      idempotencyKey: "ms22-scissors-cut-1",
    })
    expect(cutOut.segmentPatches[0].removedVoxels).toBe(25)

    // 7. Re-apply direct local binary patch via CLI using --payload-b64 to restore the 25 cut voxels!
    const cutPatchAsset = await project.assets.read(
      cutOut.segmentPatches[0].patchAssetRef!.assetId,
    )
    const patchPayloadB64 = Buffer.from(cutPatchAsset.bytes).toString("base64")
    const directPatchCli = await runCli(
      [
        "draft",
        "apply-patch",
        "--draft",
        draft.draft.draftId,
        "--expected-head",
        `${cutOut.head.id}@${cutOut.head.revision}`,
        "--segment",
        "seg-zone-a",
        "--bbox",
        cutOut.segmentPatches[0].bboxIjk!.join(","),
        "--before-sha256",
        cutOut.segmentPatches[0].afterRegionDigestSha256!,
        "--encoding",
        cutOut.segmentPatches[0].encoding,
        "--payload-b64",
        patchPayloadB64,
        "--idempotency-key",
        "ms22-direct-patch-restore",
        "--json",
      ],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: fullToken,
        MS_WORKSPACE_ID: "ws-ms22-mutex",
        MS_PROJECT_ID: "proj-mutex",
      },
    )
    expect(directPatchCli.exitCode).toBe(0)
    const directOut = ApplyPatchOutputSchema.parse(
      (JSON.parse(directPatchCli.stdout) as { data: unknown }).data,
    )
    expect(directOut.segmentPatches[0].afterDigestSha256).toBe(
      baseZoneA.logicalMaskSha256,
    )

    expect(store.verifyWorkspace().ok).toBe(true)
  }, 90_000)

  it("Golden Set 1 on real CRLM-CT-1005 (visible vs hidden Liver -> identical Tumor_1 delta, Liver XOR == 0, inverse restores intersection)", async () => {
    const crlmRoot = findCrlmDataRoot()
    if (!crlmRoot) {
      // Skip gracefully only in environments without local TCIA data
      return
    }
    const ctDir = resolve(crlmRoot, "ct")
    const segDir = resolve(crlmRoot, "seg")
    const segFiles = readdirSync(segDir).filter((f) => f.endsWith(".dcm"))
    if (segFiles.length === 0) return

    const wsDir = makeTempDir("ms22-api-crlm-ws-")
    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms22-crlm",
      hostName: "ms22-crlm-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [crlmRoot],
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-crlm",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms22-crlm"],
            allowedProjects: ["proj-crlm"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
            ],
          },
        },
      ],
    })
    if (!svc.isOwner) throw new Error("Expected owned workspace service.")
    runningServices.push(svc)

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms22-crlm").store
    store.createProject({ projectId: "proj-crlm", name: "CRLM-CT-1005" })
    const token = svc.issuedCredentials[0].token

    const sdk = createClient({
      baseUrl: svc.baseUrl,
      token,
      workspaceId: "ws-ms22-crlm",
      projectId: "proj-crlm",
    })
    const project = sdk.projects.open("proj-crlm")

    const studyImport = await project.studies.importFromDirectory({
      directoryPath: ctDir,
      name: "CRLM-CT-1005",
      idempotencyKey: "crlm-ct-ms22",
    })
    const segImport = await project.segmentations.importFromDirectory({
      volume: studyImport.volume,
      path: resolve(segDir, segFiles[0]),
      name: "CRLM-CT-1005 SEG",
      idempotencyKey: "crlm-seg-ms22",
    })

    const baseRef = segImport.segmentation
    const grid = segImport.regularGrid
    const liverBase = segImport.segments.find((s) =>
      s.label.toLowerCase().includes("liver"),
    )!
    const tumorBase = segImport.segments.find((s) =>
      s.label.toLowerCase().includes("tumor"),
    )!
    const baseOverlap = segImport.overlapSummary.find(
      (o) =>
        o.segmentIds.includes(liverBase.segmentId) &&
        o.segmentIds.includes(tumorBase.segmentId),
    )!

    // Pick a slice inside tumorBase bbox
    const [tx0, _tx1, ty0, _ty1, tz0, tz1] = tumorBase.bboxIjk!
    const targetZ = Math.floor((tz0 + tz1) / 2)
    // Closed polygon expanding Tumor_1 cleanly inside Liver around the tumor edge
    const px0 = Math.max(0, tx0 - 4)
    const px1 = Math.min(grid.dimensionsXYZ[0] - 1, tx0 + 6)
    const py0 = Math.max(0, ty0 - 4)
    const py1 = Math.min(grid.dimensionsXYZ[1] - 1, ty0 + 6)
    const lesionPoly = rectPolygonLps(grid.voxelToWorld, targetZ, px0, px1, py0, py1)

    // Open two drafts from the EXACT SAME baseline seg@1:
    // Draft A: Liver VISIBLE
    const draftVisible = await project.drafts.create({
      base: baseRef,
      draftId: "draft-crlm-liver-visible",
      idempotencyKey: "crlm-draft-vis",
    })
    // Draft B: Liver HIDDEN
    const draftHidden = await project.drafts.create({
      base: baseRef,
      draftId: "draft-crlm-liver-hidden",
      idempotencyKey: "crlm-draft-hid",
    })

    const outVisible = await project.drafts.applyContour({
      draftId: draftVisible.draft.draftId,
      expectedHead: baseRef,
      segmentId: tumorBase.segmentId,
      action: "fill",
      plane: "axial",
      sliceIndex: targetZ,
      polygonLPS: lesionPoly,
      normalLPS: [0, 0, 1],
      partitionPolicy: { mode: "allow-overlap" },
      displayState: {
        visibleSegmentIds: [liverBase.segmentId, tumorBase.segmentId],
        hiddenSegmentIds: [],
      },
      idempotencyKey: "crlm-contour-vis",
    })

    // Run hidden-liver edit via CLI subprocess (Ship demo parity!)
    const cliHidden = await runCli(
      [
        "draft",
        "contour",
        "--draft",
        draftHidden.draft.draftId,
        "--expected-head",
        `${baseRef.id}@${baseRef.revision}`,
        "--segment",
        tumorBase.segmentId,
        "--action",
        "fill",
        "--plane",
        "axial",
        "--slice",
        String(targetZ),
        "--polygon",
        formatPolygonFlag(lesionPoly),
        "--normal",
        "0,0,1",
        "--hidden-segments",
        liverBase.segmentId,
        "--idempotency-key",
        "crlm-contour-hid",
        "--json",
      ],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: token,
        MS_WORKSPACE_ID: "ws-ms22-crlm",
        MS_PROJECT_ID: "proj-crlm",
      },
    )
    expect(cliHidden.exitCode).toBe(0)
    const cliHiddenJson = JSON.parse(cliHidden.stdout) as { ok: boolean; data: unknown }
    expect(cliHiddenJson.ok).toBe(true)
    const outHidden = ApplyContourOutputSchema.parse(cliHiddenJson.data)
    expect(hasLeakedPath(cliHiddenJson)).toBe(false)

    // 1. Identical Tumor_1 delta between Liver-visible and Liver-hidden!
    const patchVis = outVisible.segmentPatches[0]
    const patchHid = outHidden.segmentPatches[0]
    expect(patchVis.addedVoxels).toBeGreaterThan(0)
    expect(patchVis.addedVoxels).toBe(patchHid.addedVoxels)
    expect(patchVis.removedVoxels).toBe(patchHid.removedVoxels)
    expect(patchVis.afterDigestSha256).toBe(patchHid.afterDigestSha256)
    expect(patchVis.patchAssetRef!.sha256).toBe(patchHid.patchAssetRef!.sha256)

    // 2. Liver XOR == 0 in BOTH drafts!
    const inspVis = await project.segmentations.inspect(
      outVisible.head.id,
      outVisible.head.revision,
    )
    const inspHid = await project.segmentations.inspect(
      outHidden.head.id,
      outHidden.head.revision,
    )
    const liverAfterVis = inspVis.segments.find(
      (s) => s.segmentId === liverBase.segmentId,
    )!
    const liverAfterHid = inspHid.segments.find(
      (s) => s.segmentId === liverBase.segmentId,
    )!
    expect(liverAfterVis.voxelCount).toBe(liverBase.voxelCount)
    expect(liverAfterVis.logicalMaskSha256).toBe(liverBase.logicalMaskSha256)
    expect(liverAfterHid.voxelCount).toBe(liverBase.voxelCount)
    expect(liverAfterHid.logicalMaskSha256).toBe(liverBase.logicalMaskSha256)

    // 3. Overlap Liver ∩ Tumor_1 identical across visible & hidden!
    const ovVis = outVisible.overlapSummary.find(
      (o) =>
        o.segmentIds.includes(liverBase.segmentId) &&
        o.segmentIds.includes(tumorBase.segmentId),
    )!
    const ovHid = outHidden.overlapSummary.find(
      (o) =>
        o.segmentIds.includes(liverBase.segmentId) &&
        o.segmentIds.includes(tumorBase.segmentId),
    )!
    expect(ovVis.overlapVoxelCount).toBe(ovHid.overlapVoxelCount)
    expect(ovVis.overlapVoxelCount).toBeGreaterThanOrEqual(
      baseOverlap.overlapVoxelCount,
    )

    // 4. Ship Demo: Invert/undo edit on hidden-Liver draft -> Tumor_1 AND Liver ∩ Tumor_1 intersection restored bit-for-bit!
    const invHidden = await project.drafts.applyPatch({
      draftId: draftHidden.draft.draftId,
      expectedHead: outHidden.head,
      inverseOfPatchRevision: outHidden.head.revision,
      idempotencyKey: "crlm-inv-hid",
    })
    const inspRestored = await project.segmentations.inspect(
      invHidden.head.id,
      invHidden.head.revision,
    )
    const tumorRestored = inspRestored.segments.find(
      (s) => s.segmentId === tumorBase.segmentId,
    )!
    const liverRestored = inspRestored.segments.find(
      (s) => s.segmentId === liverBase.segmentId,
    )!
    const ovRestored = inspRestored.overlapSummary.find(
      (o) =>
        o.segmentIds.includes(liverBase.segmentId) &&
        o.segmentIds.includes(tumorBase.segmentId),
    )!
    expect(tumorRestored.voxelCount).toBe(tumorBase.voxelCount)
    expect(tumorRestored.logicalMaskSha256).toBe(tumorBase.logicalMaskSha256)
    expect(liverRestored.logicalMaskSha256).toBe(liverBase.logicalMaskSha256)
    expect(ovRestored.overlapVoxelCount).toBe(baseOverlap.overlapVoxelCount)
    expect(ovRestored.relation).toBe(baseOverlap.relation)

    expect(store.verifyWorkspace().ok).toBe(true)
  }, 120_000)
})

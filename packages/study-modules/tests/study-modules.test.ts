import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  LIVER_REMNANT_AB_MANIFEST,
  LIVER_REMNANT_AB_MODULE_ID,
  LiverRemnantAbRunInputSchema,
  STUDY_MODULE_REGISTRY,
  type LiverRemnantAbRunRecord,
  type LiverRemnantPlanSpec,
  autoSuggestRoleBindings,
  buildLiverRemnantRecomputeInput,
  buildLiverRemnantSwapInput,
  checkStaleness,
  getStudyModule,
  isStudyModuleRunRecord,
  listStudyModuleRuns,
  listStudyModules,
  runLiverRemnantAb,
} from "../src/index.js"
import type { ProjectClient } from "@medical-spatial/sdk"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const SERVER_MANAGER_URL = new URL(
  `file:///${resolve(REPO_ROOT, "apps", "server", "dist", "service-manager.js").replaceAll("\\", "/")}`,
).href

interface OwnedServiceLike {
  readonly baseUrl: string
  readonly isOwner: boolean
  readonly stop: () => Promise<void>
}

type EnsureWorkspaceServiceFn = (
  options: Record<string, unknown>,
) => Promise<OwnedServiceLike>

const tempDirs: string[] = []
const runningServices: OwnedServiceLike[] = []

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

function hasLeakedPathInValue(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some((item) => hasLeakedPathInValue(item))
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInValue(entry),
    )
  }
  return false
}

function generateLiverPhantomFixtures(outDir: string): {
  readonly volumePath: string
  readonly maskDir: string
  readonly mismatchedVolumePath: string
  readonly mismatchedMaskDir: string
} {
  mkdirSync(outDir, { recursive: true })
  const maskDir = join(outDir, "masks")
  const mismatchedMaskDir = join(outDir, "mismatched-masks")
  mkdirSync(maskDir, { recursive: true })
  mkdirSync(mismatchedMaskDir, { recursive: true })

  const pyScript = `
import pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"
mis_dir = out_dir / "mismatched-masks"

def write_nii(arr_zyx, path, org, sp):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(sp)
    img.SetOrigin(org)
    img.SetDirection((1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0))
    sitk.WriteImage(img, str(path))

# Grid: 16 x 12 x 8 (ZYX shape: 8, 12, 16), spacing (1.0, 1.0, 2.0) mm -> voxelVol = 2.0 mm^3
origin = (0.0, 0.0, 0.0)
spacing = (1.0, 1.0, 2.0)
ct = np.full((8, 12, 16), -1000, dtype=np.int16)
ct[1:7, 2:10, 2:14] = 65
write_nii(ct, out_dir / "liver_ct.nii.gz", origin, spacing)

# Whole liver: x in [2,14) (12), y in [2,10) (8), z in [1,7) (6) -> 576 voxels = 1152 mm^3 = 1.152 mL
whole = np.zeros((8, 12, 16), dtype=np.uint8)
whole[1:7, 2:10, 2:14] = 1
write_nii(whole, mask_dir / "whole_liver.nii.gz", origin, spacing)

# Couinaud S2: x in [2,6) (4) -> 4*8*6 = 192 voxels = 384 mm^3 = 0.384 mL
s2 = np.zeros((8, 12, 16), dtype=np.uint8)
s2[1:7, 2:10, 2:6] = 1
write_nii(s2, mask_dir / "couinaud_s2.nii.gz", origin, spacing)

# Couinaud S3: x in [6,8) (2) -> 2*8*6 = 96 voxels = 192 mm^3 = 0.192 mL
# Union S2 U S3 -> x in [2,8) -> 288 voxels = 576 mm^3 = 0.576 mL (50.0% of whole liver)
s3 = np.zeros((8, 12, 16), dtype=np.uint8)
s3[1:7, 2:10, 6:8] = 1
write_nii(s3, mask_dir / "couinaud_s3.nii.gz", origin, spacing)

# Overlapping lesions:
# lesion_1: x in [3,6) (3), y in [4,7) (3), z in [2,5) (3) -> 27 voxels = 54 mm^3 = 0.054 mL
lesion_1 = np.zeros((8, 12, 16), dtype=np.uint8)
lesion_1[2:5, 4:7, 3:6] = 1
write_nii(lesion_1, mask_dir / "lesion_1.nii.gz", origin, spacing)

# lesion_2: x in [5,9) (4), y in [4,7) (3), z in [2,5) (3) -> 36 voxels = 72 mm^3 = 0.072 mL
# Overlap at x=5 -> 9 voxels! True union x in [3,9) -> 54 voxels = 108 mm^3 = 0.108 mL (NOT 63 voxels!)
lesion_2 = np.zeros((8, 12, 16), dtype=np.uint8)
lesion_2[2:5, 4:7, 5:9] = 1
write_nii(lesion_2, mask_dir / "lesion_2.nii.gz", origin, spacing)

# Second mismatched grid volume & mask (different spacing & origin)
mis_origin = (50.0, 50.0, 0.0)
mis_spacing = (2.0, 2.0, 2.0)
ct_mis = np.full((8, 12, 16), -1000, dtype=np.int16)
ct_mis[1:7, 2:10, 2:14] = 55
write_nii(ct_mis, out_dir / "mismatched_ct.nii.gz", mis_origin, mis_spacing)

mis_mask = np.zeros((8, 12, 16), dtype=np.uint8)
mis_mask[1:7, 2:10, 2:10] = 1
write_nii(mis_mask, mis_dir / "mis_remnant.nii.gz", mis_origin, mis_spacing)
`
  execFileSync(resolveVenvPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })

  return {
    volumePath: join(outDir, "liver_ct.nii.gz"),
    maskDir,
    mismatchedVolumePath: join(outDir, "mismatched_ct.nii.gz"),
    mismatchedMaskDir,
  }
}

async function startLiveService(params: {
  readonly wsDir: string
  readonly workspaceId: string
  readonly allowedImportRoots: string[]
  readonly token: string
}) {
  const mod = (await import(SERVER_MANAGER_URL)) as {
    ensureWorkspaceService: EnsureWorkspaceServiceFn
  }
  const svc = await mod.ensureWorkspaceService({
    workspaceId: params.workspaceId,
    workspaceDir: params.wsDir,
    hostName: "d1-study-modules-test",
    mode: "standalone",
    port: 0,
    allowedImportRoots: params.allowedImportRoots,
    persistentWorker: true,
    initialCredentials: [
      {
        principal: {
          schemaVersion: 1,
          actorId: "researcher-d1",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [params.workspaceId],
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
        token: params.token,
      },
    ],
  })
  runningServices.push(svc)
  return svc
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()
    if (svc) {
      await svc.stop()
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch {
        // ignore transient Windows cleanup delay
      }
    }
  }
})

describe("@medical-spatial/study-modules contracts & helpers", () => {
  it("registers liver.remnant-ab cleanly in STUDY_MODULE_REGISTRY", () => {
    const modules = listStudyModules()
    expect(modules.length).toBeGreaterThanOrEqual(1)
    expect(STUDY_MODULE_REGISTRY[LIVER_REMNANT_AB_MODULE_ID]).toBe(
      LIVER_REMNANT_AB_MANIFEST,
    )
    expect(getStudyModule("liver.remnant-ab")?.moduleId).toBe("liver.remnant-ab")
    expect(getStudyModule("  liver.remnant-ab  ")?.version).toBe("1.0.0")
    expect(getStudyModule("nonexistent.module")).toBeUndefined()
  })

  it("auto-suggests roles cleanly on CRLM-CT-1005 and Couinaud multi-segment labels", () => {
    const crlmBindings = autoSuggestRoleBindings(
      LIVER_REMNANT_AB_MANIFEST,
      [
        { segmentId: "seg-1", segmentNumber: 1, label: "Liver" },
        { segmentId: "seg-2", segmentNumber: 2, label: "Liver Remnant" },
        { segmentId: "seg-3", segmentNumber: 3, label: "Hepatic" },
        { segmentId: "seg-4", segmentNumber: 4, label: "Portal" },
        { segmentId: "seg-5", segmentNumber: 5, label: "Tumor_1" },
      ],
      { id: "seg-crlm", revision: 1 },
    )
    expect(crlmBindings).toEqual([
      {
        roleId: "whole_liver",
        segmentation: { id: "seg-crlm", revision: 1 },
        segmentIds: ["seg-1"],
      },
      {
        roleId: "reference_remnant",
        segmentation: { id: "seg-crlm", revision: 1 },
        segmentIds: ["seg-2"],
      },
      {
        roleId: "lesions",
        segmentation: { id: "seg-crlm", revision: 1 },
        segmentIds: ["seg-5"],
      },
    ])

    const couinaudBindings = autoSuggestRoleBindings(
      LIVER_REMNANT_AB_MANIFEST,
      [
        { segmentId: "whole", label: "Whole Liver" },
        { segmentId: "s2", label: "Liver_S2" },
        { segmentId: "s3", label: "Liver_S3" },
        { segmentId: "l1", label: "Lesion_1" },
        { segmentId: "l2", label: "Lesion_2" },
      ],
      { id: "seg-couinaud", revision: 2 },
    )
    expect(couinaudBindings).toEqual([
      {
        roleId: "whole_liver",
        segmentation: { id: "seg-couinaud", revision: 2 },
        segmentIds: ["whole"],
      },
      {
        roleId: "reference_remnant",
        segmentation: { id: "seg-couinaud", revision: 2 },
        segmentIds: ["s2", "s3"],
      },
      {
        roleId: "lesions",
        segmentation: { id: "seg-couinaud", revision: 2 },
        segmentIds: ["l1", "l2"],
      },
    ])
  })

  it("checkStaleness detects fresh, revision-advanced, artifact-replaced, and missing bindings", () => {
    const sampleRecord = {
      schemaVersion: 1 as const,
      moduleId: "liver.remnant-ab",
      moduleVersion: "1.0.0",
      projectId: "proj-1",
      volumeRef: { id: "vol-1", revision: 1 },
      roleBindings: [
        {
          roleId: "whole_liver",
          segmentation: { id: "seg-a", revision: 1 },
          segmentIds: ["liver"],
        },
        {
          roleId: "reference_remnant",
          segmentation: { id: "seg-a", revision: 1 },
          segmentIds: ["remnant"],
        },
        {
          roleId: "lesions",
          segmentation: { id: "seg-b", revision: 2 },
          segmentIds: ["tumor"],
        },
      ],
      parameters: {},
      results: {},
      provenance: {
        algorithmName: "study-module.liver.remnant-ab",
        algorithmVersion: "1.0.0",
        executedOperations: [],
        derivedArtifactRefs: [],
        clinicalDisclaimer: "research-only",
      },
      createdAt: "2026-12-24T00:00:00.000Z",
    }

    // 1. Fresh (by artifactId)
    const fresh = checkStaleness(sampleRecord, {
      "seg-a": { id: "seg-a", revision: 1 },
      "seg-b": { id: "seg-b", revision: 2 },
    })
    expect(fresh.isStale).toBe(false)
    expect(fresh.staleBindings).toHaveLength(0)

    // 2. Revision advanced (@1 -> @2) + artifact replaced + missing
    const stale = checkStaleness(sampleRecord, {
      whole_liver: { id: "seg-a", revision: 2 },
      reference_remnant: { id: "seg-new", revision: 1 },
    })
    expect(stale.isStale).toBe(true)
    expect(stale.staleBindings).toEqual([
      {
        roleId: "whole_liver",
        recordedRef: { id: "seg-a", revision: 1 },
        currentRef: { id: "seg-a", revision: 2 },
        reason: "revision-advanced",
      },
      {
        roleId: "reference_remnant",
        recordedRef: { id: "seg-a", revision: 1 },
        currentRef: { id: "seg-new", revision: 1 },
        reason: "artifact-replaced",
      },
      {
        roleId: "lesions",
        recordedRef: { id: "seg-b", revision: 2 },
        currentRef: { id: "seg-b", revision: 2 },
        reason: "missing",
      },
    ])
    expect(stale.summary).toContain("3 stale role binding(s)")
    expect(stale.summary).toContain("seg-a@1 -> seg-a@2")
  })

  it("enforces strict Zod v4 schemas & path-leak rejection for records and run inputs", () => {
    const validRecord = {
      schemaVersion: 1 as const,
      moduleId: "liver.remnant-ab",
      moduleVersion: "1.0.0",
      projectId: "proj-1",
      volumeRef: { id: "vol-1", revision: 1 },
      roleBindings: [
        {
          roleId: "whole_liver",
          segmentation: { id: "seg-a", revision: 1 },
          segmentIds: ["liver"],
        },
      ],
      parameters: {
        planA: {
          kind: "reference-mask" as const,
          segmentation: { id: "seg-a", revision: 1 },
          segmentIds: ["remnant"],
        },
        planB: {
          kind: "plane" as const,
          planeOriginLPS: [0, 0, 0] as [number, number, number],
          planeNormalLPS: [-1, 0, 0] as [number, number, number],
          remnantSide: "positive" as const,
        },
      },
      results: { wholeLiverVolumeMl: 100 },
      provenance: {
        algorithmName: "study-module.liver.remnant-ab",
        algorithmVersion: "1.0.0",
        executedOperations: [],
        derivedArtifactRefs: [],
        clinicalDisclaimer: "research-only",
        idempotencyKeyPrefix: "key-1",
      },
      createdAt: "2026-12-24T00:00:00.000Z",
    }

    expect(isStudyModuleRunRecord(validRecord)).toBe(true)
    // Reject arrays where plain records/objects are expected
    expect(isStudyModuleRunRecord({ ...validRecord, parameters: [] })).toBe(false)
    expect(isStudyModuleRunRecord({ ...validRecord, results: [] })).toBe(false)
    expect(isStudyModuleRunRecord({ ...validRecord, provenance: [] })).toBe(false)
    // Reject missing required provenance fields
    expect(
      isStudyModuleRunRecord({
        ...validRecord,
        provenance: { algorithmName: "study-module.liver.remnant-ab" },
      }),
    ).toBe(false)
    // Reject local filesystem path leaks in nested strings
    expect(
      isStudyModuleRunRecord({
        ...validRecord,
        provenance: {
          ...validRecord.provenance,
          idempotencyKeyPrefix: "C:\\Users\\alice\\secret",
        },
      }),
    ).toBe(false)
    expect(
      isStudyModuleRunRecord({
        ...validRecord,
        parameters: { note: "/Users/alice/private.nii.gz" },
      }),
    ).toBe(false)

    // Input schema checks
    const validInput = {
      volumeRef: { id: "vol-1", revision: 1 },
      wholeLiver: {
        segmentation: { id: "seg-a", revision: 1 },
        segmentIds: ["liver"],
      },
      lesions: {
        segmentation: { id: "seg-a", revision: 1 },
        segmentIds: [],
      },
      planA: {
        kind: "reference-mask" as const,
        segmentation: { id: "seg-a", revision: 1 },
        segmentIds: ["remnant"],
      },
      planB: {
        kind: "plane" as const,
        planeOriginLPS: [0, 0, 0] as [number, number, number],
        planeNormalLPS: [-1, 0, 0] as [number, number, number],
        remnantSide: "positive" as const,
      },
    }
    expect(LiverRemnantAbRunInputSchema.safeParse(validInput).success).toBe(true)
    expect(
      LiverRemnantAbRunInputSchema.safeParse({ ...validInput, persist: "false" })
        .success,
    ).toBe(false)
    expect(
      LiverRemnantAbRunInputSchema.safeParse({
        ...validInput,
        idempotencyKeyPrefix: "C:\\Users\\alice\\run",
      }).success,
    ).toBe(false)
    expect(
      LiverRemnantAbRunInputSchema.safeParse({
        ...validInput,
        measurementArtifactId: "/home/alice/meas",
      }).success,
    ).toBe(false)
    expect(
      LiverRemnantAbRunInputSchema.safeParse({
        ...validInput,
        planB: { ...validInput.planB, onPlaneSide: "both" },
      }).success,
    ).toBe(false)
    expect(
      LiverRemnantAbRunInputSchema.safeParse({
        ...validInput,
        wholeLiver: {
          segmentation: { id: "seg-a", revision: 1 },
          segmentIds: [123],
        },
      }).success,
    ).toBe(false)

    // Shared pure swap & recompute builders
    const fakeRec = validRecord as unknown as LiverRemnantAbRunRecord
    const swapped = buildLiverRemnantSwapInput(fakeRec)
    expect(swapped?.planA).toEqual(validRecord.parameters.planB)
    expect(swapped?.planB).toEqual(validRecord.parameters.planA)

    const recomputed = buildLiverRemnantRecomputeInput(fakeRec, {
      "seg-a": { id: "seg-a", revision: 2 },
    })
    expect(recomputed?.wholeLiver.segmentation).toEqual({ id: "seg-a", revision: 2 })
    expect(
      recomputed?.planA.kind === "reference-mask"
        ? recomputed.planA.segmentation
        : null,
    ).toEqual({ id: "seg-a", revision: 2 })
  })

  it("invokes best-effort handle.cancel() when AbortSignal aborts an in-flight Core job", async () => {
    let cancelCalls = 0
    const ac = new AbortController()
    const grid = {
      schemaVersion: 1 as const,
      spatial: {
        kind: "patient" as const,
        frameId: "frame-abort-test",
        coordinateSystem: "LPS" as const,
        unit: "mm" as const,
      },
      dimensionsXYZ: [4, 4, 4] as [number, number, number],
      voxelToWorld: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest" as const,
      dtype: "int16" as const,
    }
    const mockProject = {
      projectId: "proj-abort",
      artifacts: {
        getRevision: async () => ({
          artifactRef: { id: "vol-1", revision: 1 },
          payload: {
            schemaVersion: 1,
            kind: "volume",
            grid,
            arrayDescriptor: {
              schemaVersion: 1,
              memoryOrder: "zyx",
              storageOrder: "x-fastest",
              endianness: "little",
              shapeZYX: [4, 4, 4],
              dtype: "int16",
              byteLength: 128,
            },
          },
          assets: [
            {
              assetId: "asset-1",
              sha256: "a".repeat(64),
              mediaType: "application/octet-stream",
              byteLength: 128,
            },
          ],
        }),
      },
      segmentations: {
        inspect: async () => ({
          regularGrid: grid,
          contentDigestSha256: "b".repeat(64),
          segments: [
            { segmentId: "liver", segmentNumber: 1, label: "Liver" },
            { segmentId: "rem", segmentNumber: 2, label: "Remnant" },
          ],
        }),
      },
      spatial: {
        volume: async () => ({
          jobId: "job-vol-abort",
          status: "running",
          cancel: async () => {
            cancelCalls += 1
            return {}
          },
          waitForResult: ({ signal }: { signal?: AbortSignal } = {}) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"))
              })
              queueMicrotask(() => ac.abort())
            }),
        }),
      },
    } as unknown as ProjectClient

    await expect(
      runLiverRemnantAb(mockProject, {
        volumeRef: { id: "vol-1", revision: 1 },
        wholeLiver: {
          segmentation: { id: "seg-1", revision: 1 },
          segmentIds: ["liver"],
        },
        planA: {
          kind: "reference-mask",
          segmentation: { id: "seg-1", revision: 1 },
          segmentIds: ["rem"],
        },
        planB: {
          kind: "plane",
          planeOriginLPS: [2, 2, 2],
          planeNormalLPS: [-1, 0, 0],
          remnantSide: "positive",
        },
        persist: false,
        signal: ac.signal,
      }),
    ).rejects.toThrow()

    expect(cancelCalls).toBe(1)
  })
})

describe("liver.remnant-ab live Core + Python spatial worker E2E", () => {
  it("computes multi-segment Couinaud Plan A vs plane Plan B, deduplicates overlapping lesions, enforces A/B swap sign flip, persists across restart, flags staleness @1->@2, and fails closed on grid mismatch", async () => {
    const fixtureDir = makeTempDir("d1-fixtures-")
    const wsDir = makeTempDir("d1-ws-")
    const fixtures = generateLiverPhantomFixtures(fixtureDir)
    const workspaceId = "ws-d1-liver-e2e"
    const token = "d1-e2e-writer-token"

    const svc1 = await startLiveService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
      token,
    })

    const client1 = createClient({
      baseUrl: svc1.baseUrl,
      token,
      workspaceId,
    })
    const createdProj = await client1.projects.create({
      name: "D1 Liver Planning E2E",
      idempotencyKey: "d1-proj-create-1",
    })
    const projectId = createdProj.project.projectId
    const project1 = client1.projects.open(projectId)

    // Import primary 3D NIfTI volume + 5-segment mask (whole liver, S2, S3, overlapping lesion_1 & lesion_2)
    const volRes = await project1.nifti.importVolume({
      source: { kind: "path", path: fixtures.volumePath },
      name: "Liver Planning CT",
      intensityUnit: "HU",
      idempotencyKey: "d1-import-vol-1",
    })
    const maskRes = await project1.nifti.importMask({
      referenceVolume: volRes.volume,
      source: { kind: "path", path: fixtures.maskDir },
      name: "Liver Couinaud + Overlapping Lesions",
      segments: [
        { segmentId: "whole-liver", label: "Liver", fileName: "whole_liver.nii.gz" },
        { segmentId: "couinaud-s2", label: "Liver_S2", fileName: "couinaud_s2.nii.gz" },
        { segmentId: "couinaud-s3", label: "Liver_S3", fileName: "couinaud_s3.nii.gz" },
        { segmentId: "lesion-1", label: "Tumor_1", fileName: "lesion_1.nii.gz" },
        { segmentId: "lesion-2", label: "Tumor_2", fileName: "lesion_2.nii.gz" },
      ],
      idempotencyKey: "d1-import-mask-1",
    })

    // Plan A: Couinaud multi-segment union (S2 U S3 -> x in [2,8) -> 288 voxels = 576 mm^3 = 0.576 mL)
    const planA: LiverRemnantPlanSpec = {
      kind: "reference-mask",
      label: "Couinaud S2+S3",
      segmentation: maskRes.segmentation,
      segmentIds: ["couinaud-s2", "couinaud-s3"],
    }
    // Plan B: LPS plane at x = 9.5, normal = [-1, 0, 0], remnantSide = "positive" -> x in [2,9] (384 voxels = 768 mm^3 = 0.768 mL)
    const planB: LiverRemnantPlanSpec = {
      kind: "plane",
      label: "Resection Plane x<=9.5",
      planeOriginLPS: [9.5, 0, 0],
      planeNormalLPS: [-1, 0, 0],
      remnantSide: "positive",
    }

    // 1. Run (Plan A, Plan B) with overlapping lesions
    const runAB = await runLiverRemnantAb(project1, {
      volumeRef: volRes.volume,
      wholeLiver: {
        segmentation: maskRes.segmentation,
        segmentIds: ["whole-liver"],
      },
      lesions: {
        segmentation: maskRes.segmentation,
        segmentIds: ["lesion-1", "lesion-2"],
      },
      planA,
      planB,
      idempotencyKeyPrefix: "d1-run-ab",
    })

    expect(runAB.schemaVersion).toBe(1)
    expect(runAB.moduleId).toBe("liver.remnant-ab")
    expect(runAB.recordArtifactRef).toBeDefined()
    expect(hasLeakedPathInValue(runAB)).toBe(false)

    // Verify exact whole liver & lesion union deduplication (54 voxels, NOT 27+36=63!)
    expect(runAB.results.wholeLiverVoxelCount).toBe(576)
    expect(runAB.results.wholeLiverVolumeMm3).toBeCloseTo(1152, 6)
    expect(runAB.results.wholeLiverVolumeMl).toBeCloseTo(1.152, 6)
    expect(runAB.results.lesionBound).toBe(true)
    expect(runAB.results.lesionUnionApplied).toBe(true)
    expect(runAB.results.lesionTotalVoxelCount).toBe(54)
    expect(runAB.results.lesionTotalVolumeMm3).toBeCloseTo(108, 6)
    expect(runAB.results.lesionTotalVolumeMl).toBeCloseTo(0.108, 6)
    expect(runAB.results.lesionInWholeLiverVoxelCount).toBe(54)
    expect(runAB.results.functionalWholeLiverVoxelCount).toBe(522)
    expect(runAB.results.functionalWholeLiverVolumeMl).toBeCloseTo(1.044, 6)

    // Verify Plan A (Couinaud S2+S3 union ∩ Whole Liver)
    expect(runAB.results.planA.remnantVoxelCount).toBe(288)
    expect(runAB.results.planA.remnantVolumeMm3).toBeCloseTo(576, 6)
    expect(runAB.results.planA.remnantVolumeMl).toBeCloseTo(0.576, 6)
    expect(runAB.results.planA.remnantFractionPct).toBeCloseTo(50.0, 6)
    expect(runAB.results.planA.lesionInRemnantVoxelCount).toBe(45)
    expect(runAB.results.planA.lesionInRemnantVolumeMl).toBeCloseTo(0.09, 6)
    expect(runAB.results.planA.functionalRemnantVoxelCount).toBe(243)
    expect(runAB.results.planA.functionalRemnantVolumeMl).toBeCloseTo(0.486, 6)
    expect(runAB.results.planA.functionalRemnantFractionPct).toBeCloseTo(
      (486 / 1044) * 100,
      6,
    )

    // Verify Plan B (Plane split + conservation)
    expect(runAB.results.planB.remnantVoxelCount).toBe(384)
    expect(runAB.results.planB.remnantVolumeMm3).toBeCloseTo(768, 6)
    expect(runAB.results.planB.remnantVolumeMl).toBeCloseTo(0.768, 6)
    expect(runAB.results.planB.remnantFractionPct).toBeCloseTo(
      (384 / 576) * 100,
      6,
    )
    expect(runAB.results.planB.conservation).not.toBeNull()
    expect(runAB.results.planB.conservation?.intersectionVoxelCount).toBe(0)
    expect(runAB.results.planB.conservation?.voxelSumEqualsSource).toBe(true)
    expect(runAB.results.planB.conservation?.unionEqualsSource).toBe(true)
    expect(runAB.results.planB.conservation?.positiveVoxelCount).toBe(384)
    expect(runAB.results.planB.conservation?.negativeVoxelCount).toBe(192)
    expect(runAB.results.planB.lesionInRemnantVoxelCount).toBe(54)
    expect(runAB.results.planB.lesionInRemnantVolumeMl).toBeCloseTo(0.108, 6)
    expect(runAB.results.planB.functionalRemnantVoxelCount).toBe(330)
    expect(runAB.results.planB.functionalRemnantVolumeMl).toBeCloseTo(0.66, 6)

    // Verify signed B - A delta
    expect(runAB.results.deltaBMinusA.remnantVoxelCount).toBe(96)
    expect(runAB.results.deltaBMinusA.remnantVolumeMm3).toBeCloseTo(192, 6)
    expect(runAB.results.deltaBMinusA.remnantVolumeMl).toBeCloseTo(0.192, 6)
    expect(runAB.results.deltaBMinusA.functionalRemnantVolumeMl).toBeCloseTo(
      0.174,
      6,
    )

    // 1b. Idempotent Retry Invariant: repeating with the EXACT same idempotencyKeyPrefix
    // succeeds cleanly (zero 409 IDEMPOTENCY_CONFLICT) and returns the exact same recordArtifactRef & metrics!
    const runABRetry = await runLiverRemnantAb(project1, {
      volumeRef: volRes.volume,
      wholeLiver: {
        segmentation: maskRes.segmentation,
        segmentIds: ["whole-liver"],
      },
      lesions: {
        segmentation: maskRes.segmentation,
        segmentIds: ["lesion-1", "lesion-2"],
      },
      planA,
      planB,
      idempotencyKeyPrefix: "d1-run-ab",
    })
    expect(runABRetry.recordArtifactRef).toEqual(runAB.recordArtifactRef)
    expect(runABRetry.createdAt).toBe(runAB.createdAt)
    expect(runABRetry.results.deltaBMinusA).toEqual(runAB.results.deltaBMinusA)

    // Reusing the SAME idempotencyKeyPrefix with DIFFERENT inputs fails closed with 409 IDEMPOTENCY_CONFLICT!
    await expect(
      runLiverRemnantAb(project1, {
        volumeRef: volRes.volume,
        wholeLiver: {
          segmentation: maskRes.segmentation,
          segmentIds: ["whole-liver"],
        },
        planA: planB,
        planB: planA,
        idempotencyKeyPrefix: "d1-run-ab",
      }),
    ).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
      httpStatus: 409,
    })

    // 2. Hard Invariant: Swap Plan A and Plan B -> EVERY signed delta flips sign identically!
    const runBA = await runLiverRemnantAb(project1, {
      volumeRef: volRes.volume,
      wholeLiver: {
        segmentation: maskRes.segmentation,
        segmentIds: ["whole-liver"],
      },
      lesions: {
        segmentation: maskRes.segmentation,
        segmentIds: ["lesion-1", "lesion-2"],
      },
      planA: planB,
      planB: planA,
      idempotencyKeyPrefix: "d1-run-ba",
    })

    const normalize = (n: number) => (Object.is(n, -0) || n === 0 ? 0 : n)
    for (const key of Object.keys(runAB.results.deltaBMinusA) as Array<
      keyof typeof runAB.results.deltaBMinusA
    >) {
      expect(runBA.results.deltaBMinusA[key]).toBe(
        normalize(-runAB.results.deltaBMinusA[key]),
      )
    }

    // 3. Fail-closed checks: mismatched grid -> SPATIAL_MISMATCH; zero normal -> INVALID_ARGUMENT
    const misVolRes = await project1.nifti.importVolume({
      source: { kind: "path", path: fixtures.mismatchedVolumePath },
      name: "Mismatched CT",
      idempotencyKey: "d1-import-mis-vol",
    })
    const misMaskRes = await project1.nifti.importMask({
      referenceVolume: misVolRes.volume,
      source: { kind: "path", path: fixtures.mismatchedMaskDir },
      name: "Mismatched Remnant",
      segments: [
        { segmentId: "mis-rem", label: "Remnant", fileName: "mis_remnant.nii.gz" },
      ],
      idempotencyKey: "d1-import-mis-mask",
    })

    await expect(
      runLiverRemnantAb(project1, {
        volumeRef: volRes.volume,
        wholeLiver: {
          segmentation: maskRes.segmentation,
          segmentIds: ["whole-liver"],
        },
        planA: {
          kind: "reference-mask",
          segmentation: misMaskRes.segmentation,
          segmentIds: ["mis-rem"],
        },
        planB,
        persist: false,
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      httpStatus: 422,
    })

    await expect(
      runLiverRemnantAb(project1, {
        volumeRef: volRes.volume,
        wholeLiver: {
          segmentation: maskRes.segmentation,
          segmentIds: ["whole-liver"],
        },
        planA,
        planB: {
          kind: "plane",
          planeOriginLPS: [9.5, 0, 0],
          planeNormalLPS: [0, 0, 0],
          remnantSide: "positive",
        },
        persist: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError && err.code === "INVALID_ARGUMENT",
    )

    // 4. Advance segmentation @1 -> @2 via draft stroke, then STOP & RESTART Core service
    const draft = await project1.drafts.create({
      base: maskRes.segmentation,
      idempotencyKey: "d1-draft-advance",
    })
    const stroke = await project1.drafts.applyStroke({
      draftId: draft.draft.draftId,
      expectedHead: draft.draft.head,
      segmentId: "whole-liver",
      operation: "paint",
      plane: "axial",
      sliceIndex: 3,
      pointsLPS: [[14, 5, 6]],
      radiusMm: 1.0,
      idempotencyKey: "d1-stroke-advance",
    })
    expect(stroke.head.revision).toBe(2)

    await svc1.stop()
    runningServices.pop()

    const svc2 = await startLiveService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
      token,
    })
    const client2 = createClient({
      baseUrl: svc2.baseUrl,
      token,
      workspaceId,
    })
    const project2 = client2.projects.open(projectId)

    // Reload persisted StudyModuleRunRecords after Core restart
    const reloaded = (await listStudyModuleRuns(project2, {
      moduleId: LIVER_REMNANT_AB_MODULE_ID,
      volumeId: volRes.volume.id,
    })) as LiverRemnantAbRunRecord[]

    expect(reloaded.length).toBe(2)
    const reloadedAB = reloaded.find(
      (r) => r.recordArtifactRef?.id === runAB.recordArtifactRef?.id,
    )
    expect(reloadedAB).toBeDefined()
    expect(reloadedAB?.results.deltaBMinusA.remnantVolumeMl).toBeCloseTo(
      0.192,
      6,
    )

    // Verify checkStaleness flags @1 -> @2 accurately while historical result remains preserved
    const staleness = checkStaleness(reloadedAB!, {
      [maskRes.segmentation.id]: stroke.head,
    })
    expect(staleness.isStale).toBe(true)
    expect(staleness.staleBindings.map((b) => b.roleId)).toEqual([
      "whole_liver",
      "reference_remnant",
      "lesions",
    ])
    for (const item of staleness.staleBindings) {
      expect(item.recordedRef).toEqual(maskRes.segmentation)
      expect(item.currentRef).toEqual(stroke.head)
      expect(item.reason).toBe("revision-advanced")
    }
  })
})

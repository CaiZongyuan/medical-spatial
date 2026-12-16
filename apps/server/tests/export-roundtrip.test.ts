import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  ExportInspectOutputSchema,
  ExportMeshOutputSchema,
  ExportNiftiOutputSchema,
  ExportSegOutputSchema,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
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
        timeout: 60_000,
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

function synthesizeCtSegAndNiftiFixtures(outRoot: string): {
  ctDir: string
  segFile: string
  niftiVolFile: string
} {
  const pythonScript = `
import json, pathlib, sys
import numpy as np
import pydicom
import SimpleITK as sitk
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, SegmentationStorage, UID

root = pathlib.Path(sys.argv[1])
STUDY_UID = "1.2.826.0.1.3680043.8.498.52001"
CT_SERIES_UID = "1.2.826.0.1.3680043.8.498.52002"
SEG_SERIES_UID = "1.2.826.0.1.3680043.8.498.52003"
FOR_UID = "1.2.826.0.1.3680043.8.498.52004"

nx, ny, nz = 18, 16, 10
dx, dy, dz = 1.0, 1.0, 1.5
origin = (-80.0, -90.0, -200.0)

ct_dir = root / "ct"
ct_dir.mkdir(parents=True)
sops = []
ipps = []
for z in range(nz):
    sop = f"1.2.826.0.1.3680043.8.498.5210.{z+1}"
    ipp = [origin[0], origin[1], origin[2] + z * dz]
    sops.append(sop)
    ipps.append(ipp)
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(CTImageStorage))
    fm.MediaStorageSOPInstanceUID = UID(sop)
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    ds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    ds.SOPClassUID = CTImageStorage
    ds.SOPInstanceUID = UID(sop)
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(CT_SERIES_UID)
    ds.FrameOfReferenceUID = UID(FOR_UID)
    ds.Modality = "CT"
    ds.InstanceNumber = z + 1
    ds.Rows = ny
    ds.Columns = nx
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 16
    ds.BitsStored = 16
    ds.HighBit = 15
    ds.PixelRepresentation = 1
    ds.ImagePositionPatient = [str(v) for v in ipp]
    ds.ImageOrientationPatient = ["1", "0", "0", "0", "1", "0"]
    ds.PixelSpacing = [str(dy), str(dx)]
    ds.SliceThickness = str(dz)
    ds.RescaleSlope = "1"
    ds.RescaleIntercept = "0"
    arr = np.full((ny, nx), 40 + z * 5, dtype="<i2")
    ds.PixelData = arr.tobytes()
    ds.save_as(str(ct_dir / f"slice_{z:03d}.dcm"), enforce_file_format=True)

# Masks: Liver (boundary-touching, sparse slices z=0,2,3,4,5,9), Tumor (overlaps Liver on z=3,4), Empty_ROI (0 voxels)
mask1 = np.zeros((nz, ny, nx), dtype=np.uint8)
mask1[0, 0:4, 0:5] = 1
mask1[2:6, 3:12, 3:13] = 1
mask1[9, 12:16, 13:18] = 1

mask2 = np.zeros((nz, ny, nx), dtype=np.uint8)
mask2[3:5, 5:10, 5:11] = 1

mask3 = np.zeros((nz, ny, nx), dtype=np.uint8)

frames = []
frame_meta = []
for seg_num, m in [(1, mask1), (2, mask2)]:
    for z in range(nz):
        if np.any(m[z]):
            frames.append(m[z])
            frame_meta.append((seg_num, z))

seg_sop = "1.2.826.0.1.3680043.8.498.5299.1"
fm = FileMetaDataset()
fm.MediaStorageSOPClassUID = UID(str(SegmentationStorage))
fm.MediaStorageSOPInstanceUID = UID(seg_sop)
fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
sds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
sds.SOPClassUID = SegmentationStorage
sds.SOPInstanceUID = UID(seg_sop)
sds.StudyInstanceUID = UID(STUDY_UID)
sds.SeriesInstanceUID = UID(SEG_SERIES_UID)
sds.FrameOfReferenceUID = UID(FOR_UID)
sds.Modality = "SEG"
sds.Rows = ny
sds.Columns = nx
sds.SamplesPerPixel = 1
sds.PhotometricInterpretation = "MONOCHROME2"
sds.BitsAllocated = 1
sds.BitsStored = 1
sds.HighBit = 0
sds.PixelRepresentation = 0
sds.SegmentationType = "BINARY"
sds.NumberOfFrames = str(len(frames))

shared_fg = Dataset()
po = Dataset()
po.ImageOrientationPatient = ["1", "0", "0", "0", "1", "0"]
shared_fg.PlaneOrientationSequence = Sequence([po])
pm = Dataset()
pm.PixelSpacing = [str(dy), str(dx)]
pm.SliceThickness = str(dz)
shared_fg.PixelMeasuresSequence = Sequence([pm])
sds.SharedFunctionalGroupsSequence = Sequence([shared_fg])

seg_items = []
for snum, slabel in [(1, "Liver"), (2, "Tumor"), (3, "Empty_ROI")]:
    si = Dataset()
    si.SegmentNumber = snum
    si.SegmentLabel = slabel
    si.SegmentAlgorithmType = "MANUAL"
    seg_items.append(si)
sds.SegmentSequence = Sequence(seg_items)

pf_items = []
for snum, z in frame_meta:
    fg = Dataset()
    sid = Dataset()
    sid.ReferencedSegmentNumber = snum
    fg.SegmentIdentificationSequence = Sequence([sid])
    pp = Dataset()
    pp.ImagePositionPatient = [str(v) for v in ipps[z]]
    fg.PlanePositionSequence = Sequence([pp])
    src = Dataset()
    src.ReferencedSOPClassUID = CTImageStorage
    src.ReferencedSOPInstanceUID = UID(sops[z])
    deriv = Dataset()
    deriv.SourceImageSequence = Sequence([src])
    fg.DerivationImageSequence = Sequence([deriv])
    pf_items.append(fg)
sds.PerFrameFunctionalGroupsSequence = Sequence(pf_items)

flat_bits = np.concatenate([f.ravel(order="C") > 0 for f in frames]).astype(np.uint8)
packed = np.packbits(flat_bits, bitorder="little").tobytes()
if len(packed) % 2 == 1:
    packed += b"\\x00"
sds.PixelData = packed

seg_file = root / "source_seg.dcm"
sds.save_as(str(seg_file), enforce_file_format=True)

# Also synthesize a simple NIfTI volume for testing non-DICOM SEG export rejection
vol_img = sitk.GetImageFromArray(np.zeros((nz, ny, nx), dtype=np.int16))
vol_img.SetOrigin(origin)
vol_img.SetSpacing((dx, dy, dz))
nifti_vol_file = root / "nifti_vol.nii.gz"
sitk.WriteImage(vol_img, str(nifti_vol_file))

print(json.dumps({
    "ctDir": str(ct_dir),
    "segFile": str(seg_file),
    "niftiVolFile": str(nifti_vol_file),
}))
`
  const out = execFileSync(resolveVenvPython(), ["-c", pythonScript, outRoot], {
    encoding: "utf8",
  })
  return JSON.parse(out.trim()) as {
    ctDir: string
    segFile: string
    niftiVolFile: string
  }
}

describe("MS-52 E2E — Authorized Export (NIfTI, DICOM BINARY SEG, Formal VTP) & Round-Trip Readback", () => {
  afterEach(async () => {
    while (runningServices.length > 0) {
      const svc = runningServices.pop()
      await svc?.stop()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it(
    "exports historical cross-checkpoint & current revisions via SDK and CLI, enforces auth on operations & /v1/assets download, and round-trips NIfTI + DICOM SEG back into Core with XOR == 0",
    { timeout: 120_000 },
    async () => {
      const fixtureRoot = makeTempDir("ms52-e2e-fix-")
      const wsDir = makeTempDir("ms52-e2e-ws-")
      const cliOutHistNifti = makeTempDir("ms52-out-hist-nifti-")
      const cliOutCurrNifti = makeTempDir("ms52-out-curr-nifti-")
      const cliOutHistSeg = makeTempDir("ms52-out-hist-seg-")
      const cliOutCurrSeg = makeTempDir("ms52-out-curr-seg-")
      const cliOutMeshRaw = makeTempDir("ms52-out-mesh-raw-")
      const cliOutMeshSimp = makeTempDir("ms52-out-mesh-simp-")

      const { ctDir, segFile } = synthesizeCtSegAndNiftiFixtures(fixtureRoot)

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms52-e2e",
        hostName: "ms52-e2e-host",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [
          fixtureRoot,
          cliOutHistNifti,
          cliOutCurrNifti,
          cliOutHistSeg,
          cliOutCurrSeg,
        ],
        initialCredentials: [
          {
            principal: {
              actorId: "exporter-ms52",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms52-e2e"],
              allowedProjects: ["proj-export"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.PROJECT_READ,
                SERVICE_PERMISSIONS.PROJECT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.EVENTS_READ,
              ],
            },
          },
          {
            principal: {
              actorId: "no-export-writer",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms52-e2e"],
              allowedProjects: ["proj-export"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
          },
          {
            principal: {
              actorId: "liver-only-exporter",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms52-e2e"],
              allowedProjects: ["proj-export"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
              allowedSegments: ["seg-1-liver"],
            },
          },
          {
            principal: {
              actorId: "proj-other-restricted-exporter",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms52-e2e"],
              allowedProjects: ["proj-other"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
              allowedSegments: ["seg-other-only"],
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned test service.")
      runningServices.push(svc)

      const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms52-e2e").store
      store.createProject({ projectId: "proj-export", name: "MS-52 Export Project" })
      store.createProject({ projectId: "proj-other", name: "MS-52 Other Project" })

      const exporterToken = svc.issuedCredentials[0].token
      const noExportToken = svc.issuedCredentials[1].token
      const liverOnlyToken = svc.issuedCredentials[2].token
      const otherProjectRestrictedToken = svc.issuedCredentials[3].token

      const sdk = createClient({
        baseUrl: svc.baseUrl,
        token: exporterToken,
        workspaceId: "ws-ms52-e2e",
        projectId: "proj-export",
      })
      const proj = sdk.projects.open("proj-export")

      // 1. Import CT + overlapping/sparse/empty SEG (seg@1)
      const ctRes = await proj.studies.importFromDirectory({
        directoryPath: ctDir,
        idempotencyKey: "ms52-import-ct",
      })
      const segImport = await proj.segmentations.importFromDirectory({
        volume: ctRes.volume,
        path: segFile,
        idempotencyKey: "ms52-import-seg",
      })
      const segRev1 = segImport.segmentation
      expect(segImport.output.segmentCount).toBe(3)

      // 2. Create draft -> stroke 1 (seg@2) -> compact checkpoint -> stroke 2 (seg@3) -> submit review!
      const draft = await proj.drafts.create({
        base: segRev1,
        idempotencyKey: "ms52-draft-1",
      })
      // Paint a few voxels onto Liver at z=6 (previously empty slice!) -> seg@2
      const stroke1 = await proj.drafts.applyStroke({
        draftId: draft.draft.draftId,
        expectedHead: draft.draft.head,
        segmentId: "seg-1-liver",
        operation: "paint",
        plane: "axial",
        sliceIndex: 6,
        radiusMm: 2.0,
        pointsLPS: [[-74.0, -84.0, -191.0]],
        idempotencyKey: "ms52-stroke-1",
      })
      const historicalSegRef = stroke1.head // seg@2 (pre-checkpoint historical revision!)
      expect(historicalSegRef.revision).toBe(2)

      // Compact checkpoint across seg@2
      await proj.drafts.compactCheckpoint({
        draftId: draft.draft.draftId,
        idempotencyKey: "ms52-compact-1",
      })

      // Paint a few voxels onto Tumor at z=6 (creating new overlap on z=6!) -> seg@3
      const stroke2 = await proj.drafts.applyStroke({
        draftId: draft.draft.draftId,
        expectedHead: historicalSegRef,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 6,
        radiusMm: 1.5,
        pointsLPS: [[-74.0, -84.0, -191.0]],
        idempotencyKey: "ms52-stroke-2",
      })
      const currentSegRef = stroke2.head // seg@3 (post-checkpoint current revision!)
      expect(currentSegRef.revision).toBe(3)

      // Validate & submit review on seg@3 so approvalStatus = "candidate-pending-review"
      const validation = await proj.reviews.validateCandidate({
        candidate: currentSegRef,
      })
      expect(validation.report.passed).toBe(true)
      await proj.reviews.submit({
        draftId: draft.draft.draftId,
        expectedCandidate: currentSegRef,
        validationId: validation.validationId,
        idempotencyKey: "ms52-submit-review",
      })

      // 3. Reconstruct formal raw mesh, formal smoothed+decimated mesh, and preview mesh on seg@3
      const rawMeshHandle = await proj.spatial.reconstruct({
        segmentation: currentSegRef,
        segmentId: "seg-1-liver",
        meshRole: "formal",
        smoothingIterations: 0,
        decimationTargetReduction: 0,
        includeVtp: true,
        idempotencyKey: "ms52-recon-raw",
      })
      const rawMesh = await rawMeshHandle.waitForResult()

      const simpMeshHandle = await proj.spatial.reconstruct({
        segmentation: currentSegRef,
        segmentId: "seg-1-liver",
        meshRole: "formal",
        smoothingIterations: 12,
        smoothingPassBand: 0.1,
        decimationTargetReduction: 0.4,
        includeVtp: true,
        idempotencyKey: "ms52-recon-simp",
      })
      const simpMesh = await simpMeshHandle.waitForResult()

      const previewMeshHandle = await proj.spatial.reconstruct({
        segmentation: currentSegRef,
        segmentId: "seg-1-liver",
        meshRole: "preview",
        includeVtp: true,
        idempotencyKey: "ms52-recon-preview",
      })
      const previewMesh = await previewMeshHandle.waitForResult()

      // 4. Export BOTH historical (seg@2) and current (seg@3) via CLI with --out-dir materialization!
      const cliEnv = {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: exporterToken,
        MS_WORKSPACE_ID: "ws-ms52-e2e",
        MS_PROJECT_ID: "proj-export",
      }

      const cliHistNifti = await runCliSubprocess(
        [
          "export",
          "nifti",
          "--segmentation",
          `${historicalSegRef.id}@${historicalSegRef.revision}`,
          "--out-dir",
          cliOutHistNifti,
          "--idempotency-key",
          "cli-exp-hist-nifti",
          "--json",
        ],
        cliEnv,
      )
      expect(cliHistNifti.exitCode).toBe(0)
      const histNiftiParsed = JSON.parse(cliHistNifti.stdout) as { ok: true; data: unknown }
      expect(hasLeakedPathInJson(histNiftiParsed)).toBe(false)
      const histNiftiOut = ExportNiftiOutputSchema.parse(histNiftiParsed.data)
      expect(histNiftiOut.approvalStatus.isHistorical).toBe(true)
      expect(histNiftiOut.approvalStatus.latestRevision).toBe(3)
      expect(histNiftiOut.manifest.segmentCount).toBe(3)

      const cliCurrNifti = await runCliSubprocess(
        [
          "export",
          "nifti",
          "--segmentation",
          `${currentSegRef.id}@${currentSegRef.revision}`,
          "--out-dir",
          cliOutCurrNifti,
          "--idempotency-key",
          "cli-exp-curr-nifti",
          "--json",
        ],
        cliEnv,
      )
      expect(cliCurrNifti.exitCode, `stdout=${cliCurrNifti.stdout}\nstderr=${cliCurrNifti.stderr}`).toBe(0)
      const currNiftiOut = ExportNiftiOutputSchema.parse(
        (JSON.parse(cliCurrNifti.stdout) as { data: unknown }).data,
      )
      expect(currNiftiOut.approvalStatus.isHistorical).toBe(false)
      expect(currNiftiOut.approvalStatus.status).toBe("candidate-pending-review")

      // Export BOTH historical (seg@2) and current (seg@3) to DICOM BINARY SEG via CLI!
      const cliHistSeg = await runCliSubprocess(
        [
          "export",
          "seg",
          "--segmentation",
          `${historicalSegRef.id}@${historicalSegRef.revision}`,
          "--out-dir",
          cliOutHistSeg,
          "--idempotency-key",
          "cli-exp-hist-seg",
          "--json",
        ],
        cliEnv,
      )
      expect(cliHistSeg.exitCode).toBe(0)
      const histSegOut = ExportSegOutputSchema.parse(
        (JSON.parse(cliHistSeg.stdout) as { data: unknown }).data,
      )
      expect(hasLeakedPathInJson(histSegOut)).toBe(false)

      const cliCurrSeg = await runCliSubprocess(
        [
          "export",
          "seg",
          "--segmentation",
          `${currentSegRef.id}@${currentSegRef.revision}`,
          "--out-dir",
          cliOutCurrSeg,
          "--idempotency-key",
          "cli-exp-curr-seg",
          "--json",
        ],
        cliEnv,
      )
      expect(cliCurrSeg.exitCode).toBe(0)
      const currSegOut = ExportSegOutputSchema.parse(
        (JSON.parse(cliCurrSeg.stdout) as { data: unknown }).data,
      )
      expect(currSegOut.approvalStatus.status).toBe("candidate-pending-review")

      // 5. ROUND-TRIP RE-IMPORT INTO CORE: verify grid equality, per-segment logicalMaskSha256,
      //    overlap preservation, and symmetric difference (XOR == 0) via public SDK operations!
      const assertSegmentationsBitIdentical = async (
        expectedRef: { id: string; revision: number },
        reimportedRef: { id: string; revision: number },
        label: string,
      ) => {
        const gridCmp = await proj.spatial.compareGrids({
          source: expectedRef,
          target: reimportedRef,
        })
        expect(gridCmp.sameFrameId).toBe(true)
        expect(gridCmp.sameDimensions).toBe(true)
        expect(gridCmp.sameVoxelToWorld).toBe(true)
        expect(gridCmp.maxCornerDeltaMm).toBeLessThan(1e-3)

        const origInspect = await proj.segmentations.inspect(
          expectedRef.id,
          expectedRef.revision,
        )
        const reimpInspect = await proj.segmentations.inspect(
          reimportedRef.id,
          reimportedRef.revision,
        )
        expect(reimpInspect.segmentCount).toBe(origInspect.segmentCount)

        const reimpByNum = new Map(
          reimpInspect.segments.map((s) => [s.segmentNumber, s]),
        )
        for (const origSeg of origInspect.segments) {
          const reimpSeg = reimpByNum.get(origSeg.segmentNumber)
          expect(reimpSeg).toBeDefined()
          expect(reimpSeg!.voxelCount).toBe(origSeg.voxelCount)
          expect(reimpSeg!.logicalMaskSha256).toBe(origSeg.logicalMaskSha256)

          // Verify symmetric difference (A \ B == 0 AND B \ A == 0 -> exact XOR == 0!)
          const diffAB = await (
            await proj.segmentations.subtract({
              left: { segmentation: expectedRef, segmentId: origSeg.segmentId },
              right: { segmentation: reimportedRef, segmentId: reimpSeg!.segmentId },
              outputMode: "derived-segmentation",
              idempotencyKey: `ms52-xor-ab-${label}-${origSeg.segmentNumber}`,
            })
          ).waitForResult()
          const diffBA = await (
            await proj.segmentations.subtract({
              left: { segmentation: reimportedRef, segmentId: reimpSeg!.segmentId },
              right: { segmentation: expectedRef, segmentId: origSeg.segmentId },
              outputMode: "derived-segmentation",
              idempotencyKey: `ms52-xor-ba-${label}-${origSeg.segmentNumber}`,
            })
          ).waitForResult()
          expect(diffAB.resultVoxelCount + diffBA.resultVoxelCount).toBe(0)
        }
      }

      for (const [tag, expectedRef, outDir, niftiOut, segOut] of [
        ["historical-r2", historicalSegRef, cliOutHistNifti, histNiftiOut, histSegOut],
        ["current-r3", currentSegRef, cliOutCurrNifti, currNiftiOut, currSegOut],
      ] as const) {
        // 5a. Re-import per-object NIfTI masks via nifti.importMask
        const niftiReimport = await proj.nifti.importMask({
          referenceVolume: ctRes.volume,
          source: { kind: "directory", path: outDir },
          segments: niftiOut.manifest.segments.map((s) => ({
            segmentId: s.segmentId,
            segmentNumber: s.segmentNumber,
            label: s.label,
            fileName: s.fileName,
          })),
          idempotencyKey: `ms52-reimport-nifti-${tag}`,
        })
        await assertSegmentationsBitIdentical(
          expectedRef,
          niftiReimport.segmentation,
          `nifti-${tag}`,
        )

        // 5b. Re-import DICOM BINARY SEG via segmentation.import
        const segOutDir = tag === "historical-r2" ? cliOutHistSeg : cliOutCurrSeg
        const segReimport = await proj.segmentations.importFromDirectory({
          volume: ctRes.volume,
          path: join(segOutDir, segOut.manifest.dicomFile.fileName),
          idempotencyKey: `ms52-reimport-seg-${tag}`,
        })
        await assertSegmentationsBitIdentical(
          expectedRef,
          segReimport.segmentation,
          `seg-${tag}`,
        )
      }

      // 6. Export formal VTP surfaces (unsimplified + smoothed/decimated) & verify preview rejection!
      const cliMeshRaw = await runCliSubprocess(
        [
          "export",
          "mesh",
          "--mesh",
          `${rawMesh.mesh.id}@${rawMesh.mesh.revision}`,
          "--out-dir",
          cliOutMeshRaw,
          "--idempotency-key",
          "cli-exp-mesh-raw",
          "--json",
        ],
        cliEnv,
      )
      expect(cliMeshRaw.exitCode).toBe(0)
      const rawMeshOut = ExportMeshOutputSchema.parse(
        (JSON.parse(cliMeshRaw.stdout) as { data: unknown }).data,
      )
      expect(rawMeshOut.manifest.simplification.isSimplifiedOrSmoothed).toBe(false)
      expect(rawMeshOut.manifest.simplification.maxSimplificationErrorMm).toBe(0)
      expect(rawMeshOut.manifest.geometry.degenerateTriangleCount).toBe(0)
      expect(existsSync(join(cliOutMeshRaw, "surface.vtp"))).toBe(true)

      const cliMeshSimp = await runCliSubprocess(
        [
          "export",
          "mesh",
          "--mesh",
          `${simpMesh.mesh.id}@${simpMesh.mesh.revision}`,
          "--out-dir",
          cliOutMeshSimp,
          "--idempotency-key",
          "cli-exp-mesh-simp",
          "--json",
        ],
        cliEnv,
      )
      expect(cliMeshSimp.exitCode).toBe(0)
      const simpMeshOut = ExportMeshOutputSchema.parse(
        (JSON.parse(cliMeshSimp.stdout) as { data: unknown }).data,
      )
      expect(simpMeshOut.manifest.simplification.isSimplifiedOrSmoothed).toBe(true)
      expect(simpMeshOut.manifest.simplification.errorMeasurementMethod).toBe(
        "vtk-cell-locator-vs-raw-flying-edges",
      )
      expect(simpMeshOut.manifest.simplification.maxSimplificationErrorMm).toBeGreaterThan(0)

      // Preview mesh MUST fail before publishing!
      await expect(
        proj.exports.mesh({
          mesh: previewMesh.mesh,
          idempotencyKey: "sdk-exp-preview-fail",
        }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" })

      // 7. Inspect & idempotency replay via SDK + CLI
      const inspectedSdk = await proj.exports.inspect(currSegOut.exportId)
      const cliInspect = await runCliSubprocess(
        ["export", "inspect", "--export", currSegOut.exportId, "--json"],
        cliEnv,
      )
      expect(cliInspect.exitCode).toBe(0)
      const inspectedCli = ExportInspectOutputSchema.parse(
        (JSON.parse(cliInspect.stdout) as { data: unknown }).data,
      )
      expect(inspectedCli).toEqual(inspectedSdk)

      // Replay idempotency key returns identical exportId without duplicating files
      const replayHandle = await proj.exports.seg({
        segmentation: currentSegRef,
        idempotencyKey: "cli-exp-curr-seg",
      })
      expect(replayHandle.replayed).toBe(true)
      const replayResult = await replayHandle.waitForResult()
      expect(replayResult.output.exportId).toBe(currSegOut.exportId)

      // 8. Authorized download via GET /v1/assets/:assetId (200 + 206 Range + 403 denials!)
      const dicomAssetId = currSegOut.dicomAsset.assetId
      const fullRes = await fetch(
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(dicomAssetId)}?workspaceId=ws-ms52-e2e&projectId=proj-export`,
        { headers: { Authorization: `Bearer ${exporterToken}` } },
      )
      expect(fullRes.status).toBe(200)
      const fullBytes = new Uint8Array(await fullRes.arrayBuffer())
      expect(createHash("sha256").update(fullBytes).digest("hex")).toBe(
        currSegOut.dicomAsset.sha256,
      )

      const rangeRes = await fetch(
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(dicomAssetId)}?workspaceId=ws-ms52-e2e&projectId=proj-export`,
        {
          headers: {
            Authorization: `Bearer ${exporterToken}`,
            Range: "bytes=0-131",
          },
        },
      )
      expect(rangeRes.status).toBe(206)
      const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer())
      expect(rangeBytes.byteLength).toBe(132)
      expect(new TextDecoder().decode(rangeBytes.slice(128, 132))).toBe("DICM")

      // Writer WITHOUT artifact.export receives 403 on BOTH export op AND /v1/assets/:assetId!
      const noExportSdk = createClient({
        baseUrl: svc.baseUrl,
        token: noExportToken,
        workspaceId: "ws-ms52-e2e",
        projectId: "proj-export",
      })
      await expect(
        noExportSdk.projects.open("proj-export").exports.nifti({
          segmentation: currentSegRef,
          idempotencyKey: "unauth-export-op",
        }),
      ).rejects.toBeInstanceOf(MedicalSpatialApiError)

      const deniedAssetRes = await fetch(
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(dicomAssetId)}?workspaceId=ws-ms52-e2e&projectId=proj-export`,
        { headers: { Authorization: `Bearer ${noExportToken}` } },
      )
      expect(deniedAssetRes.status).toBe(403)

      // Restricted allowedSegments principal receives 403 on multi-segment DICOM SEG asset download,
      // 200 on its authorized seg-1-liver NIfTI file, and 403 on seg-2-tumor NIfTI file!
      const restrictedAssetRes = await fetch(
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(dicomAssetId)}?workspaceId=ws-ms52-e2e&projectId=proj-export`,
        { headers: { Authorization: `Bearer ${liverOnlyToken}` } },
      )
      expect(restrictedAssetRes.status).toBe(403)

      const liverNiftiAssetId = currNiftiOut.files.find((f) => f.segmentId === "seg-1-liver")!.asset.assetId
      const tumorNiftiAssetId = currNiftiOut.files.find((f) => f.segmentId === "seg-2-tumor")!.asset.assetId
      const liverAllowedRes = await fetch(
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(liverNiftiAssetId)}?workspaceId=ws-ms52-e2e&projectId=proj-export`,
        { headers: { Authorization: `Bearer ${liverOnlyToken}` } },
      )
      expect(liverAllowedRes.status).toBe(200)
      const tumorDeniedRes = await fetch(
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(tumorNiftiAssetId)}?workspaceId=ws-ms52-e2e&projectId=proj-export`,
        { headers: { Authorization: `Bearer ${liverOnlyToken}` } },
      )
      expect(tumorDeniedRes.status).toBe(403)

      // Blocker #4 regression: restricted Project B caller probing Project A's exp-* assets
      // MUST fail with 403 PERMISSION_DENIED and ZERO details.segmentId metadata leak!
      for (const probeUrl of [
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(dicomAssetId)}?workspaceId=ws-ms52-e2e`,
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(dicomAssetId)}?workspaceId=ws-ms52-e2e&projectId=proj-other`,
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(liverNiftiAssetId)}?workspaceId=ws-ms52-e2e`,
      ]) {
        const crossProjRes = await fetch(probeUrl, {
          headers: { Authorization: `Bearer ${otherProjectRestrictedToken}` },
        })
        expect(crossProjRes.status).toBe(403)
        const errBody = (await crossProjRes.json()) as {
          error?: { code?: string; message?: string; details?: Record<string, unknown> }
        }
        expect(errBody.error?.code).toBe("PERMISSION_DENIED")
        expect(errBody.error?.details?.segmentId).toBeUndefined()
        const serialized = JSON.stringify(errBody)
        expect(serialized).not.toContain("seg-1-liver")
        expect(serialized).not.toContain("seg-2-tumor")
        expect(serialized).not.toContain("seg-3-empty")
      }

      // Verify downloaded label-manifest.json has zero path leaks!
      const downloadedManifest = JSON.parse(
        readFileSync(join(cliOutCurrNifti, "label-manifest.json"), "utf8"),
      ) as unknown
      expect(hasLeakedPathInJson(downloadedManifest)).toBe(false)
    },
  )
})

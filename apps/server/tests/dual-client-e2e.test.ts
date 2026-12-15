import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import type { StoreFaultHooks } from "@medical-spatial/core"
import {
  MedicalSpatialApiError,
  createClient,
  isAsyncOperationResponse,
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
const BROWSER_ORIGIN = "http://127.0.0.1:44702"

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

interface SyntheticDualClientFixtures {
  ctDir: string
  segFile: string
  niftiVolPath: string
  niftiMasksDir: string
  emptyDir: string
  landmarkVoxel: [number, number, number]
  expectedWorldLPS: [number, number, number]
  expectedHu: number
  expectedLiverVoxels: number
  expectedTumorVoxels: number
  expectedOverlapVoxels: number
}

function synthesizeDualClientFixtures(outRoot: string): SyntheticDualClientFixtures {
  const script = `
import json, pathlib, sys
import numpy as np
import pydicom
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, SegmentationStorage, UID
from medical_spatial_engine.geometry import apply_affine_4x4
from medical_spatial_engine.nifti_io import RAS_TO_LPS_4X4, write_nifti_file

root = pathlib.Path(sys.argv[1])
ct_dir = root / "ct"
ct_dir.mkdir(parents=True, exist_ok=True)
nifti_masks_dir = root / "nifti-masks"
nifti_masks_dir.mkdir(parents=True, exist_ok=True)
empty_dir = root / "empty-dir"
empty_dir.mkdir(parents=True, exist_ok=True)

STUDY_UID = "1.2.826.0.1.3680043.8.498.91501"
CT_SERIES_UID = "1.2.826.0.1.3680043.8.498.91502"
SEG_SERIES_UID = "1.2.826.0.1.3680043.8.498.91503"
FOR_UID = "1.2.826.0.1.3680043.8.498.91504"

nx, ny, nz = 20, 16, 10
dx, dy, dz = 0.75, 0.85, 1.5
origin_lps = (-100.0, -110.0, -250.0)

z_idx, y_idx, x_idx = np.meshgrid(np.arange(nz), np.arange(ny), np.arange(nx), indexing="ij")
# Calibrated HU = -100 + 2*x + 3*y + 15*z -> raw int16 = HU + 1024
hu_vol = (-100 + 2 * x_idx + 3 * y_idx + 15 * z_idx).astype(np.int16)
raw_ct_vol = (hu_vol + 1024).astype(np.int16)

sops = []
ipps = []
for z in range(nz):
    sop = f"1.2.826.0.1.3680043.8.498.9151.{z+1}"
    ipp = [origin_lps[0], origin_lps[1], origin_lps[2] + z * dz]
    sops.append(sop)
    ipps.append(ipp)
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(CTImageStorage))
    fm.MediaStorageSOPInstanceUID = UID(sop)
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    ds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    ds.PatientID = "SYNTH-MS15"
    ds.Modality = "CT"
    ds.SOPClassUID = UID(str(CTImageStorage))
    ds.SOPInstanceUID = UID(sop)
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(CT_SERIES_UID)
    ds.FrameOfReferenceUID = UID(FOR_UID)
    ds.InstanceNumber = z + 1
    ds.ImagePositionPatient = ipp
    ds.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
    ds.PixelSpacing = [dy, dx]
    ds.SliceThickness = dz
    ds.Rows = ny
    ds.Columns = nx
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 16
    ds.BitsStored = 16
    ds.HighBit = 15
    ds.PixelRepresentation = 1
    ds.RescaleSlope = 1.0
    ds.RescaleIntercept = -1024.0
    ds.PixelData = np.ascontiguousarray(raw_ct_vol[z], dtype="<i2").tobytes(order="C")
    pydicom.dcmwrite(ct_dir / f"ct_{z:03d}.dcm", ds, enforce_file_format=True)

# Overlapping segments: Liver (#1) contains Tumor_1 (#5)
liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:8, 3:13, 4:16] = 1
tumor = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor[4:7, 5:10, 7:13] = 1

# Build DICOM BINARY SEG with overlapping segments 1 (Liver) and 5 (Tumor_1)
fm_seg = FileMetaDataset()
seg_sop = "1.2.826.0.1.3680043.8.498.9159.1"
fm_seg.MediaStorageSOPClassUID = UID(str(SegmentationStorage))
fm_seg.MediaStorageSOPInstanceUID = UID(seg_sop)
fm_seg.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
fm_seg.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
seg_ds = FileDataset("", {}, file_meta=fm_seg, preamble=b"\\0" * 128)
seg_ds.PatientID = "SYNTH-MS15"
seg_ds.Modality = "SEG"
seg_ds.SOPClassUID = UID(str(SegmentationStorage))
seg_ds.SOPInstanceUID = UID(seg_sop)
seg_ds.StudyInstanceUID = UID(STUDY_UID)
seg_ds.SeriesInstanceUID = UID(SEG_SERIES_UID)
seg_ds.FrameOfReferenceUID = UID(FOR_UID)
seg_ds.SegmentationType = "BINARY"
seg_ds.Rows = ny
seg_ds.Columns = nx
seg_ds.SamplesPerPixel = 1
seg_ds.PhotometricInterpretation = "MONOCHROME2"
seg_ds.BitsAllocated = 1
seg_ds.BitsStored = 1
seg_ds.HighBit = 0
seg_ds.PixelRepresentation = 0

ref_series = Dataset()
ref_series.SeriesInstanceUID = UID(CT_SERIES_UID)
ref_instances = []
for sop in sops:
    ri = Dataset()
    ri.ReferencedSOPClassUID = UID(str(CTImageStorage))
    ri.ReferencedSOPInstanceUID = UID(sop)
    ref_instances.append(ri)
ref_series.ReferencedInstanceSequence = Sequence(ref_instances)
seg_ds.ReferencedSeriesSequence = Sequence([ref_series])

def make_seg_item(num: int, label: str) -> Dataset:
    item = Dataset()
    item.SegmentNumber = num
    item.SegmentLabel = label
    item.SegmentAlgorithmType = "MANUAL"
    cat = Dataset()
    cat.CodeValue = "123037004"
    cat.CodingSchemeDesignator = "SCT"
    cat.CodeMeaning = "Anatomical Structure"
    item.SegmentedPropertyCategoryCodeSequence = Sequence([cat])
    prop = Dataset()
    prop.CodeValue = "10200004" if num == 1 else "4147007"
    prop.CodingSchemeDesignator = "SCT"
    prop.CodeMeaning = "Liver" if num == 1 else "Mass"
    item.SegmentedPropertyTypeCodeSequence = Sequence([prop])
    return item

seg_ds.SegmentSequence = Sequence([make_seg_item(1, "Liver"), make_seg_item(5, "Tumor_1")])

shared_fg = Dataset()
plane_orient = Dataset()
plane_orient.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
shared_fg.PlaneOrientationSequence = Sequence([plane_orient])
pix_meas = Dataset()
pix_meas.PixelSpacing = [dy, dx]
pix_meas.SliceThickness = dz
shared_fg.PixelMeasuresSequence = Sequence([pix_meas])
seg_ds.SharedFunctionalGroupsSequence = Sequence([shared_fg])

per_frame_groups = []
frame_bits = []
for seg_num, mask in [(1, liver), (5, tumor)]:
    for z in range(nz):
        plane = mask[z]
        if not np.any(plane):
            continue
        fg = Dataset()
        pp = Dataset()
        pp.ImagePositionPatient = ipps[z]
        fg.PlanePositionSequence = Sequence([pp])
        si = Dataset()
        si.ReferencedSegmentNumber = seg_num
        fg.SegmentIdentificationSequence = Sequence([si])
        di = Dataset()
        si_ref = Dataset()
        si_ref.ReferencedSOPClassUID = UID(str(CTImageStorage))
        si_ref.ReferencedSOPInstanceUID = UID(sops[z])
        di.SourceImageSequence = Sequence([si_ref])
        fg.DerivationImageSequence = Sequence([di])
        per_frame_groups.append(fg)
        frame_bits.append(plane.reshape(-1))

seg_ds.NumberOfFrames = len(per_frame_groups)
seg_ds.PerFrameFunctionalGroupsSequence = Sequence(per_frame_groups)
all_bits = np.concatenate(frame_bits).astype(np.uint8)
packed = np.packbits(all_bits, bitorder="little").tobytes()
if len(packed) % 2 == 1:
    packed += b"\\0"
seg_ds.PixelData = packed

seg_file = root / "seg_binary.dcm"
pydicom.dcmwrite(seg_file, seg_ds, enforce_file_format=True)

# Write matching NIfTI volume (exact same LPS affine and calibrated HU!) & per-object masks
affine_lps = np.array([
    [dx, 0.0, 0.0, origin_lps[0]],
    [0.0, dy, 0.0, origin_lps[1]],
    [0.0, 0.0, dz, origin_lps[2]],
    [0.0, 0.0, 0.0, 1.0],
], dtype=np.float64)
affine_ras = RAS_TO_LPS_4X4 @ affine_lps

nifti_vol_path = root / "ct_nifti.nii.gz"
write_nifti_file(nifti_vol_path, hu_vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2, scl_slope=1.0, scl_inter=0.0)
write_nifti_file(nifti_masks_dir / "liver.nii.gz", liver, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)
write_nifti_file(nifti_masks_dir / "tumor_1.nii.gz", tumor, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

lx, ly, lz = 9, 7, 5
world_lps = [round(v, 6) for v in apply_affine_4x4(affine_lps, [float(lx), float(ly), float(lz)])]

print(json.dumps({
    "ctDir": str(ct_dir),
    "segFile": str(seg_file),
    "niftiVolPath": str(nifti_vol_path),
    "niftiMasksDir": str(nifti_masks_dir),
    "emptyDir": str(empty_dir),
    "landmarkVoxel": [lx, ly, lz],
    "expectedWorldLPS": world_lps,
    "expectedHu": int(hu_vol[lz, ly, lx]),
    "expectedLiverVoxels": int(liver.sum()),
    "expectedTumorVoxels": int(tumor.sum()),
    "expectedOverlapVoxels": int(np.logical_and(liver > 0, tumor > 0).sum()),
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", script, outRoot], {
    cwd: ENGINE_DIR,
    encoding: "utf8",
  })
  return JSON.parse(stdout.trim()) as SyntheticDualClientFixtures
}

async function runCliJson(
  args: string[],
  envExtra?: NodeJS.ProcessEnv,
): Promise<{
  exitCode: number
  stdout: string
  stderr: string
  json: Record<string, unknown> | null
}> {
  try {
    const res = await execFileAsync(process.execPath, [CLI_DIST, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envExtra },
      maxBuffer: 16 * 1024 * 1024,
    })
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = JSON.parse(res.stdout) as Record<string, unknown>
    } catch {
      parsed = null
    }
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr, json: parsed }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = e.stdout ? (JSON.parse(e.stdout) as Record<string, unknown>) : null
    } catch {
      parsed = null
    }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      json: parsed,
    }
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    await svc.stop().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-15 dual-client offline E2E, cache-wipe restart recovery & failure isolation", () => {
  it(
    "imports CT + BINARY SEG + NIfTI via headless CLI, verifies exact dual-client parity via read-only browser session + CORS, wipes cache & restarts Core, and reproduces exact state from pinned refs",
    async () => {
      const fixtureDir = makeTempDir("ms15-fixtures-")
      const workspaceDir = makeTempDir("ms15-ws-")
      const cliHomeDir = makeTempDir("ms15-cli-home-")
      const contextFile = join(cliHomeDir, "cli-context.json")
      const fixtures = synthesizeDualClientFixtures(fixtureDir)
      const [lx, ly, lz] = fixtures.landmarkVoxel

      const workspaceId = "ws-ms15-dual"
      const projectId = "proj-ms15-case"

      const startCoreService = async (
        faultHooksRef?: () => StoreFaultHooks | undefined,
      ): Promise<{
        svc: OwnedWorkspaceService
        cliToken: string
        browserReadOnlyToken: string
      }> => {
        const res = await ensureWorkspaceService({
          workspaceDir,
          workspaceId,
          hostName: "ms15-core-host",
          mode: "standalone",
          port: 0,
          persistentWorker: true,
          allowedImportRoots: [fixtureDir],
          getFaultHooks: faultHooksRef,
          initialCredentials: [
            {
              principal: {
                actorId: "cli-host-1",
                principalKind: "cli",
                allowedWorkspaces: [workspaceId],
                allowedProjects: ["*"],
                permissions: [
                  SERVICE_PERMISSIONS.WORKSPACE_READ,
                  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                  SERVICE_PERMISSIONS.PROJECT_READ,
                  SERVICE_PERMISSIONS.PROJECT_WRITE,
                  SERVICE_PERMISSIONS.ARTIFACT_READ,
                  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                  SERVICE_PERMISSIONS.ASSET_READ,
                  SERVICE_PERMISSIONS.EVENTS_READ,
                  SERVICE_PERMISSIONS.HOSTS_MANAGE,
                ],
              },
            },
            {
              principal: {
                actorId: "browser-host-2-readonly",
                principalKind: "browser",
                origin: BROWSER_ORIGIN,
                allowedWorkspaces: [workspaceId],
                allowedProjects: [projectId],
                permissions: [
                  SERVICE_PERMISSIONS.WORKSPACE_READ,
                  SERVICE_PERMISSIONS.PROJECT_READ,
                  SERVICE_PERMISSIONS.ARTIFACT_READ,
                  SERVICE_PERMISSIONS.ASSET_READ,
                  SERVICE_PERMISSIONS.EVENTS_READ,
                ],
              },
            },
          ],
        })
        expect(res.role).toBe("owner")
        const owned = res as OwnedWorkspaceService
        runningServices.push(owned)
        return {
          svc: owned,
          cliToken: owned.issuedCredentials[0].token,
          browserReadOnlyToken: owned.issuedCredentials[1].token,
        }
      }

      const { svc: svc1, cliToken, browserReadOnlyToken } =
        await startCoreService()

      // Host 1 connects via public host lifecycle endpoint
      const connectHost1 = await fetch(`${svc1.baseUrl}/v1/hosts/connect`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cliToken}`,
          "Content-Type": "application/json",
          "X-MS-Protocol-Version": "1",
        },
        body: JSON.stringify({ hostName: "cli-host-1", workspaceId }),
      })
      expect(connectHost1.status).toBe(200)
      const host1Lease = (await connectHost1.json()) as {
        data: { leaseId: string }
      }

      // Verify CORS preflight for browser host origin (Range + X-MS-Session + X-MS-Client-Protocol)
      const preflight = await fetch(`${svc1.baseUrl}/v1/assets/asset-probe`, {
        method: "OPTIONS",
        headers: {
          Origin: BROWSER_ORIGIN,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers":
            "range, x-ms-session, x-ms-protocol-version, x-ms-client-protocol",
        },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get("access-control-allow-origin")).toBe(
        BROWSER_ORIGIN,
      )
      const allowHeaders = (
        preflight.headers.get("access-control-allow-headers") ?? ""
      ).toLowerCase()
      expect(allowHeaders).toContain("range")
      expect(allowHeaders).toContain("x-ms-session")
      expect(allowHeaders).toContain("x-ms-protocol-version")
      expect(allowHeaders).toContain("x-ms-client-protocol")

      const cliBaseFlags = [
        "--url",
        svc1.baseUrl,
        "--token",
        cliToken,
        "--workspace",
        workspaceId,
        "--context-file",
        contextFile,
        "--json",
      ]

      // 1. Headless CLI creates & selects project
      const createProj = await runCliJson([
        "project",
        "create",
        "--name",
        "MS-15 Dual Client Case",
        "--project-id",
        projectId,
        "--idempotency-key",
        "ms15-proj-create-1",
        ...cliBaseFlags,
      ])
      expect(createProj.exitCode).toBe(0)

      const useProj = await runCliJson([
        "project",
        "use",
        projectId,
        ...cliBaseFlags,
      ])
      expect(useProj.exitCode).toBe(0)
      expect(existsSync(contextFile)).toBe(true)

      // 2. Headless CLI imports DICOM CT
      const ctImport = await runCliJson([
        "study",
        "import",
        "--path",
        fixtures.ctDir,
        "--name",
        "Synthetic CT",
        "--idempotency-key",
        "ms15-ct-import-1",
        "--wait",
        ...cliBaseFlags,
      ])
      expect(ctImport.exitCode).toBe(0)
      const ctResult = (ctImport.json?.data as { result: { volume: { id: string; revision: number } } }).result
      const ctVolRef = ctResult.volume

      // 3. Headless CLI imports DICOM BINARY SEG bound to pinned CT
      const segImport = await runCliJson([
        "segmentation",
        "import",
        "--volume",
        `${ctVolRef.id}@${ctVolRef.revision}`,
        "--path",
        fixtures.segFile,
        "--name",
        "Synthetic BINARY SEG",
        "--idempotency-key",
        "ms15-seg-import-1",
        "--wait",
        ...cliBaseFlags,
      ])
      expect(segImport.exitCode).toBe(0)
      const dicomSegRef = (
        segImport.json?.data as {
          result: { segmentation: { id: string; revision: number } }
        }
      ).result.segmentation

      // 4. Headless CLI imports NIfTI volume
      const niftiVolImport = await runCliJson([
        "nifti",
        "import-volume",
        "--path",
        fixtures.niftiVolPath,
        "--name",
        "Synthetic NIfTI CT",
        "--intensity-unit",
        "HU",
        "--idempotency-key",
        "ms15-nifti-vol-1",
        "--wait",
        ...cliBaseFlags,
      ])
      expect(niftiVolImport.exitCode).toBe(0)
      const niftiVolRef = (
        niftiVolImport.json?.data as {
          result: { volume: { id: string; revision: number } }
        }
      ).result.volume

      // 5. Headless CLI imports per-object overlapping NIfTI reference masks
      const niftiMaskImport = await runCliJson([
        "nifti",
        "import-mask",
        "--reference-volume",
        `${niftiVolRef.id}@${niftiVolRef.revision}`,
        "--path",
        fixtures.niftiMasksDir,
        "--segment",
        "seg-1-liver=Liver:liver.nii.gz",
        "--segment",
        "seg-5-tumor_1=Tumor_1:tumor_1.nii.gz",
        "--name",
        "Synthetic NIfTI Reference Masks",
        "--idempotency-key",
        "ms15-nifti-mask-1",
        "--wait",
        ...cliBaseFlags,
      ])
      expect(niftiMaskImport.exitCode).toBe(0)
      const niftiSegRef = (
        niftiMaskImport.json?.data as {
          result: { segmentation: { id: string; revision: number } }
        }
      ).result.segmentation

      // --- Client 1 (Headless CLI) independent readout ---
      const cliCtSlice = await runCliJson([
        "volume",
        "slice",
        "--volume",
        `${ctVolRef.id}@${ctVolRef.revision}`,
        "--index",
        String(lz),
        "--sample-xy",
        `${lx},${ly}`,
        ...cliBaseFlags,
      ])
      expect(cliCtSlice.exitCode).toBe(0)
      const cliCtSliceData = cliCtSlice.json!.data as {
        sliceSha256: string
        httpStatus: number
        sample: { hu: number; worldLPS: number[] }
      }
      expect(cliCtSliceData.httpStatus).toBe(206)
      expect(cliCtSliceData.sample.hu).toBe(fixtures.expectedHu)
      expect(cliCtSliceData.sample.worldLPS).toEqual(fixtures.expectedWorldLPS)

      const cliNiftiSlice = await runCliJson([
        "volume",
        "slice",
        "--volume",
        `${niftiVolRef.id}@${niftiVolRef.revision}`,
        "--index",
        String(lz),
        "--sample-xy",
        `${lx},${ly}`,
        ...cliBaseFlags,
      ])
      expect(cliNiftiSlice.exitCode).toBe(0)
      const cliNiftiSliceData = cliNiftiSlice.json!.data as {
        sliceSha256: string
        sample: { hu: number; worldLPS: number[] }
      }
      expect(cliNiftiSliceData.sample.hu).toBe(fixtures.expectedHu)
      expect(cliNiftiSliceData.sample.worldLPS).toEqual(fixtures.expectedWorldLPS)

      // Unified segmentation.inspect & segmentation.readMask on BOTH DICOM SEG and NIfTI Mask via CLI!
      const cliDicomSegInspect = await runCliJson([
        "segmentation",
        "inspect",
        "--segmentation",
        `${dicomSegRef.id}@${dicomSegRef.revision}`,
        ...cliBaseFlags,
      ])
      expect(cliDicomSegInspect.exitCode).toBe(0)
      const cliDicomSegData = cliDicomSegInspect.json!.data as {
        sourceFormat: string
        approvedHead: unknown
        segmentationLogicalDigestSha256: string
        segments: Array<{ segmentId: string; label: string; voxelCount: number }>
      }
      expect(cliDicomSegData.sourceFormat).toBe("dicom-seg")
      expect(cliDicomSegData.approvedHead).toBeNull()

      const cliNiftiSegInspect = await runCliJson([
        "segmentation",
        "inspect",
        "--segmentation",
        `${niftiSegRef.id}@${niftiSegRef.revision}`,
        ...cliBaseFlags,
      ])
      expect(cliNiftiSegInspect.exitCode).toBe(0)
      const cliNiftiSegData = cliNiftiSegInspect.json!.data as {
        sourceFormat: string
        approvedHead: unknown
        segmentationLogicalDigestSha256: string
        segments: Array<{ segmentId: string; label: string; voxelCount: number }>
      }
      expect(cliNiftiSegData.sourceFormat).toBe("nifti")
      expect(cliNiftiSegData.approvedHead).toBeNull()
      expect(cliNiftiSegData.segments.map((s) => s.voxelCount)).toEqual([
        fixtures.expectedLiverVoxels,
        fixtures.expectedTumorVoxels,
      ])

      const cliDicomTumorMask = await runCliJson([
        "segmentation",
        "read-mask",
        "--segmentation",
        `${dicomSegRef.id}@${dicomSegRef.revision}`,
        "--segment-number",
        "5",
        "--z",
        String(lz),
        ...cliBaseFlags,
      ])
      expect(cliDicomTumorMask.exitCode).toBe(0)
      const cliDicomTumorSliceDigest = (
        cliDicomTumorMask.json!.data as {
          sliceDigestsSha256: Array<{ fullSliceCanonicalDigestSha256: string }>
        }
      ).sliceDigestsSha256[0].fullSliceCanonicalDigestSha256

      const cliNiftiTumorMask = await runCliJson([
        "segmentation",
        "read-mask",
        "--segmentation",
        `${niftiSegRef.id}@${niftiSegRef.revision}`,
        "--segment",
        "seg-5-tumor_1",
        "--z",
        String(lz),
        ...cliBaseFlags,
      ])
      expect(cliNiftiTumorMask.exitCode).toBe(0)
      const cliNiftiTumorSliceDigest = (
        cliNiftiTumorMask.json!.data as {
          sliceDigestsSha256: Array<{ fullSliceCanonicalDigestSha256: string }>
        }
      ).sliceDigestsSha256[0].fullSliceCanonicalDigestSha256
      // Same binary mask slice -> identical canonical slice SHA-256 across DICOM SEG and NIfTI!
      expect(cliNiftiTumorSliceDigest).toBe(cliDicomTumorSliceDigest)

      // --- Client 2 (Read-Only Browser SDK Client via public Core HTTP APIs only) ---
      const readClient2State = async (
        baseUrl: string,
        sessionToken: string,
      ) => {
        const sdk = createClient({
          baseUrl,
          workspaceId,
          projectId,
          sessionToken,
          origin: BROWSER_ORIGIN,
        })
        const project = sdk.projects.open(projectId)
        const health = await sdk.health()
        const ws = await sdk.workspaceInspect()
        const proj = await project.inspect({ limit: 200 })
        const arts = await project.artifacts.list({ limit: 200 })

        const ctSlice = await project.volumes.readAxialSlice(
          ctVolRef.id,
          ctVolRef.revision,
          lz,
        )
        const niftiSlice = await project.volumes.readAxialSlice(
          niftiVolRef.id,
          niftiVolRef.revision,
          lz,
        )

        const dicomSegInspect = await project.segmentations.inspect(
          dicomSegRef.id,
          dicomSegRef.revision,
        )
        const niftiSegInspect = await project.segmentations.inspect(
          niftiSegRef.id,
          niftiSegRef.revision,
        )

        const dicomHits: string[] = []
        const dicomSliceDigests: Record<string, string> = {}
        for (const seg of dicomSegInspect.segments) {
          const read = await project.segmentations.readMask(
            dicomSegRef.id,
            dicomSegRef.revision,
            { segmentId: seg.segmentId, zSlice: lz },
          )
          const plane = read.unpackSlice(0)
          if (plane[lx + ctSlice.width * ly] !== 0) {
            dicomHits.push(seg.label)
          }
          dicomSliceDigests[seg.label] =
            read.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256
        }

        const niftiHits: string[] = []
        const niftiSliceDigests: Record<string, string> = {}
        for (const seg of niftiSegInspect.segments) {
          const read = await project.segmentations.readMask(
            niftiSegRef.id,
            niftiSegRef.revision,
            { segmentId: seg.segmentId, zSlice: lz },
          )
          const plane = read.unpackSlice(0)
          if (plane[lx + niftiSlice.width * ly] !== 0) {
            niftiHits.push(seg.label)
          }
          niftiSliceDigests[seg.label] =
            read.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256
        }

        return {
          sdk,
          project,
          health,
          ws,
          proj,
          arts,
          ctSliceSha256: sha256Hex(ctSlice.rawBytes),
          ctSample: ctSlice.samplePoint(lx, ly),
          ctHttpStatus: ctSlice.httpStatus,
          ctGrid: ctSlice.regularGrid,
          niftiSliceSha256: sha256Hex(niftiSlice.rawBytes),
          niftiSample: niftiSlice.samplePoint(lx, ly),
          niftiHttpStatus: niftiSlice.httpStatus,
          niftiGrid: niftiSlice.regularGrid,
          dicomSegInspect,
          niftiSegInspect,
          dicomHits,
          niftiHits,
          dicomSliceDigests,
          niftiSliceDigests,
        }
      }

      const client2Before = await readClient2State(
        svc1.baseUrl,
        browserReadOnlyToken,
      )

      // Assert exact parity between Client 1 (CLI) and Client 2 (Read-only Browser Client)
      expect(client2Before.ws.workspaceId).toBe(workspaceId)
      expect(client2Before.proj.projectId).toBe(projectId)
      expect(client2Before.arts.totalCount).toBe(5) // study + ctVol + dicomSeg + niftiVol + niftiSeg
      expect(client2Before.ctHttpStatus).toBe(206)
      expect(client2Before.niftiHttpStatus).toBe(206)
      expect(client2Before.ctSliceSha256).toBe(cliCtSliceData.sliceSha256)
      expect(client2Before.niftiSliceSha256).toBe(cliNiftiSliceData.sliceSha256)
      expect(client2Before.ctSample.hu).toBe(fixtures.expectedHu)
      expect(client2Before.niftiSample.hu).toBe(fixtures.expectedHu)
      expect(client2Before.ctSample.worldLPS).toEqual(fixtures.expectedWorldLPS)
      expect(client2Before.niftiSample.worldLPS).toEqual(fixtures.expectedWorldLPS)
      expect(client2Before.dicomHits).toEqual(["Liver", "Tumor_1"])
      expect(client2Before.niftiHits).toEqual(["Liver", "Tumor_1"])
      expect(client2Before.dicomSliceDigests.Tumor_1).toBe(
        cliDicomTumorSliceDigest,
      )
      expect(client2Before.niftiSliceDigests.Tumor_1).toBe(
        cliNiftiTumorSliceDigest,
      )

      // Regression (MS-15 Blocker 1): Non-intersecting bbox2d on a non-empty Z slice MUST return
      // identical fullSliceCanonicalDigestSha256 across NIfTI mask, DICOM SEG, and full-slice read!
      // (Tumor_1 occupies x=[7,13), y=[5,10), z=[4,7), so bbox2d=[0,2,0,2] at z=5 is disjoint in XY.)
      const dicomSubRoi = await client2Before.project.segmentations.readMask(
        dicomSegRef.id,
        dicomSegRef.revision,
        { segmentNumber: 5, zSlice: lz, bbox2d: [0, 2, 0, 2] },
      )
      const niftiSubRoi = await client2Before.project.segmentations.readMask(
        niftiSegRef.id,
        niftiSegRef.revision,
        { segmentId: "seg-5-tumor_1", zSlice: lz, bbox2d: [0, 2, 0, 2] },
      )
      expect(dicomSubRoi.nonEmptyVoxelCount).toBe(0)
      expect(niftiSubRoi.nonEmptyVoxelCount).toBe(0)
      expect(
        niftiSubRoi.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
      ).toBe(dicomSubRoi.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256)
      expect(
        niftiSubRoi.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
      ).toBe(cliDicomTumorSliceDigest)
      expect(client2Before.dicomSegInspect.approvedHead).toBeNull()
      expect(client2Before.niftiSegInspect.approvedHead).toBeNull()
      expect(client2Before.dicomSegInspect.segmentationLogicalDigestSha256).toBe(
        cliDicomSegData.segmentationLogicalDigestSha256,
      )
      expect(client2Before.niftiSegInspect.segmentationLogicalDigestSha256).toBe(
        cliNiftiSegData.segmentationLogicalDigestSha256,
      )

      // Verify CORS headers on real cross-origin HTTP 206 Range asset response
      const ctAssetId =
        client2Before.arts.items.find((a) => a.id === ctVolRef.id) &&
        (await client2Before.project.volumes.readAxialSlice(
          ctVolRef.id,
          ctVolRef.revision,
          lz,
        )).computeAssetId
      const rawRangeRes = await fetch(
        `${svc1.baseUrl}/v1/assets/${encodeURIComponent(ctAssetId!)}?workspaceId=${workspaceId}&projectId=${projectId}`,
        {
          method: "GET",
          headers: {
            Origin: BROWSER_ORIGIN,
            "X-MS-Session": browserReadOnlyToken,
            "X-MS-Protocol-Version": "1",
            Range: "bytes=0-63",
          },
        },
      )
      expect(rawRangeRes.status).toBe(206)
      expect(rawRangeRes.headers.get("access-control-allow-origin")).toBe(
        BROWSER_ORIGIN,
      )
      expect(
        (rawRangeRes.headers.get("access-control-expose-headers") ?? "").toLowerCase(),
      ).toContain("content-range")

      // --- Read-Only Isolation: Client 2 CANNOT write/import/mutate ---
      const forbiddenWrites: Array<() => Promise<unknown>> = [
        () =>
          client2Before.project.executeOperation(
            "segmentation.import",
            {
              volume: ctVolRef,
              source: { kind: "directory", path: fixtures.segFile },
            },
            { idempotencyKey: "ro-attempt-seg" },
          ),
        () =>
          client2Before.project.executeOperation(
            "study.import",
            { source: { kind: "directory", directoryPath: fixtures.ctDir } },
            { idempotencyKey: "ro-attempt-ct" },
          ),
        () =>
          client2Before.project.executeOperation(
            "nifti.importMask",
            {
              referenceVolume: niftiVolRef,
              source: { kind: "directory", path: fixtures.niftiMasksDir },
              segments: [
                { segmentId: "seg-x", label: "X", fileName: "liver.nii.gz" },
              ],
            },
            { idempotencyKey: "ro-attempt-nifti" },
          ),
      ]
      for (const attempt of forbiddenWrites) {
        await expect(attempt()).rejects.toMatchObject({
          code: "PERMISSION_DENIED",
          httpStatus: 403,
        })
      }
      const artsAfterRoAttempts = await client2Before.project.artifacts.list({
        limit: 200,
      })
      expect(artsAfterRoAttempts.totalCount).toBe(5)

      // --- Cache Wipe + Host 1 Exit + Core Service Restart Recovery ---
      const derivedCacheDir = join(workspaceDir, "cache", "derived")
      mkdirSync(derivedCacheDir, { recursive: true })
      writeFileSync(
        join(derivedCacheDir, "synthetic-preview-cache.bin"),
        Buffer.from("derived-cache-bytes"),
      )
      expect(readdirSync(derivedCacheDir).length).toBeGreaterThan(0)

      // 1. Wipe cache/derived/
      rmSync(derivedCacheDir, { recursive: true, force: true })
      mkdirSync(derivedCacheDir, { recursive: true })
      expect(readdirSync(derivedCacheDir)).toHaveLength(0)

      // 2. Disconnect & exit Host 1
      const disconnectHost1 = await fetch(
        `${svc1.baseUrl}/v1/hosts/disconnect`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cliToken}`,
            "Content-Type": "application/json",
            "X-MS-Protocol-Version": "1",
          },
          body: JSON.stringify({ leaseId: host1Lease.data.leaseId }),
        },
      )
      expect(disconnectHost1.status).toBe(200)
      rmSync(contextFile, { force: true })

      // 3. Stop Core Service #1 completely
      await svc1.stop()
      runningServices.pop()

      // 4. Restart fresh Core Service #2 on exact same workspace directory
      const { svc: svc2, browserReadOnlyToken: browserTokenAfterRestart } =
        await startCoreService()

      // 5. Client 2 reconnects with fresh session & opens EXACT original pinned refs
      const client2After = await readClient2State(
        svc2.baseUrl,
        browserTokenAfterRestart,
      )

      expect(client2After.ws.workspaceId).toBe(workspaceId)
      expect(client2After.proj.projectId).toBe(projectId)
      expect(client2After.arts.totalCount).toBe(5)
      expect(client2After.ctSliceSha256).toBe(client2Before.ctSliceSha256)
      expect(client2After.niftiSliceSha256).toBe(
        client2Before.niftiSliceSha256,
      )
      expect(client2After.ctSample).toEqual(client2Before.ctSample)
      expect(client2After.niftiSample).toEqual(client2Before.niftiSample)
      expect(client2After.ctGrid).toEqual(client2Before.ctGrid)
      expect(client2After.niftiGrid).toEqual(client2Before.niftiGrid)
      expect(client2After.dicomHits).toEqual(["Liver", "Tumor_1"])
      expect(client2After.niftiHits).toEqual(["Liver", "Tumor_1"])
      expect(client2After.dicomSliceDigests).toEqual(
        client2Before.dicomSliceDigests,
      )
      expect(client2After.niftiSliceDigests).toEqual(
        client2Before.niftiSliceDigests,
      )
      expect(client2After.dicomSegInspect.segmentationLogicalDigestSha256).toBe(
        client2Before.dicomSegInspect.segmentationLogicalDigestSha256,
      )
      expect(client2After.niftiSegInspect.segmentationLogicalDigestSha256).toBe(
        client2Before.niftiSegInspect.segmentationLogicalDigestSha256,
      )
      expect(client2After.dicomSegInspect.approvedHead).toBeNull()
      expect(client2After.niftiSegInspect.approvedHead).toBeNull()

      // Verify store integrity & zero local host paths in public API responses
      const verifyReport = svc2.workspaceRegistry
        .getMountedWorkspace(workspaceId)
        .store.verifyWorkspace()
      expect(verifyReport.ok).toBe(true)
      expect(verifyReport.missingAssetCount).toBe(0)
      expect(verifyReport.corruptAssetCount).toBe(0)
      expect(verifyReport.staleStagingCount).toBe(0)

      expect(
        containsLocalFilesystemPath(
          JSON.stringify({
            ws: client2After.ws,
            proj: client2After.proj,
            arts: client2After.arts,
            dicomSeg: client2After.dicomSegInspect,
            niftiSeg: client2After.niftiSegInspect,
          }),
        ),
      ).toBe(false)
    },
    60_000,
  )

  it(
    "preserves published-only manifest across duplicate input, delayed response, revoked auth, missing input, staging failure, and service/job interruption",
    async () => {
      const fixtureDir = makeTempDir("ms15-adv-fixtures-")
      const workspaceDir = makeTempDir("ms15-adv-ws-")
      const fixtures = synthesizeDualClientFixtures(fixtureDir)
      const workspaceId = "ws-ms15-adv"
      const projectId = "proj-ms15-adv"

      let activeFaultHooks: StoreFaultHooks | undefined

      const startAdvService = async () => {
        const res = await ensureWorkspaceService({
          workspaceDir,
          workspaceId,
          hostName: "ms15-adv-host",
          mode: "standalone",
          port: 0,
          persistentWorker: true,
          allowedImportRoots: [fixtureDir],
          getFaultHooks: () => activeFaultHooks,
          initialCredentials: [
            {
              principal: {
                actorId: "cli-writer",
                principalKind: "cli",
                allowedWorkspaces: [workspaceId],
                allowedProjects: ["*"],
                permissions: [
                  SERVICE_PERMISSIONS.WORKSPACE_READ,
                  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                  SERVICE_PERMISSIONS.PROJECT_READ,
                  SERVICE_PERMISSIONS.PROJECT_WRITE,
                  SERVICE_PERMISSIONS.ARTIFACT_READ,
                  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                  SERVICE_PERMISSIONS.ASSET_READ,
                  SERVICE_PERMISSIONS.EVENTS_READ,
                  SERVICE_PERMISSIONS.HOSTS_MANAGE,
                ],
              },
            },
            {
              principal: {
                actorId: "browser-reader",
                principalKind: "browser",
                origin: BROWSER_ORIGIN,
                allowedWorkspaces: [workspaceId],
                allowedProjects: [projectId],
                permissions: [
                  SERVICE_PERMISSIONS.WORKSPACE_READ,
                  SERVICE_PERMISSIONS.PROJECT_READ,
                  SERVICE_PERMISSIONS.ARTIFACT_READ,
                  SERVICE_PERMISSIONS.ASSET_READ,
                  SERVICE_PERMISSIONS.EVENTS_READ,
                ],
              },
            },
          ],
        })
        const owned = res as OwnedWorkspaceService
        runningServices.push(owned)
        return {
          svc: owned,
          cliToken: owned.issuedCredentials[0].token,
          browserToken: owned.issuedCredentials[1].token,
        }
      }

      const { svc, cliToken, browserToken } = await startAdvService()

      const writer = createClient({
        baseUrl: svc.baseUrl,
        workspaceId,
        projectId,
        token: cliToken,
      })
      const reader = createClient({
        baseUrl: svc.baseUrl,
        workspaceId,
        projectId,
        sessionToken: browserToken,
        origin: BROWSER_ORIGIN,
      })

      await writer.projects.create({
        name: "MS-15 Failure Isolation",
        projectId,
        idempotencyKey: "adv-proj-1",
      })
      const writerProj = writer.projects.open(projectId)
      const readerProj = reader.projects.open(projectId)

      // Baseline committed imports: CT + DICOM SEG
      const ctRes = await writerProj.studies.importFromDirectory({
        directoryPath: fixtures.ctDir,
        name: "Baseline CT",
        idempotencyKey: "adv-ct-1",
      })
      const segRes = await writerProj.segmentations.importFromDirectory({
        volume: ctRes.volume,
        path: fixtures.segFile,
        name: "Baseline SEG",
        idempotencyKey: "adv-seg-1",
      })

      const snapshotManifest = async () => {
        const list = await writerProj.artifacts.list({ limit: 200 })
        const inspect = await writerProj.inspect({ limit: 200 })
        return {
          totalCount: list.totalCount,
          inspectTotal: inspect.totalArtifactCount,
          refs: list.items.map((a) => `${a.id}@${a.latestRevision}`).sort(),
        }
      }

      const baseline = await snapshotManifest()
      expect(baseline.totalCount).toBe(3) // study + ctVol + seg

      // 1. Duplicate input (same idempotencyKey & canonical input -> replayed, 0 extra artifacts/revisions)
      const ctDup = await writerProj.studies.importFromDirectory({
        directoryPath: fixtures.ctDir,
        name: "Baseline CT",
        idempotencyKey: "adv-ct-1",
      })
      expect(ctDup.replayed).toBe(true)
      expect(ctDup.volume).toEqual(ctRes.volume)

      const segDup = await writerProj.segmentations.importFromDirectory({
        volume: ctRes.volume,
        path: fixtures.segFile,
        name: "Baseline SEG",
        idempotencyKey: "adv-seg-1",
      })
      expect(segDup.replayed).toBe(true)
      expect(segDup.segmentation).toEqual(segRes.segmentation)
      expect(await snapshotManifest()).toEqual(baseline)

      // 2. Delayed response race (stale request #1 resolves after request #2)
      let releaseDelayed!: () => void
      const delayedPromise = new Promise<void>((resolve) => {
        releaseDelayed = resolve
      })
      let delayedOnce = false
      const racingFetch: typeof fetch = async (input, init) => {
        const res = await fetch(input, init)
        const url = typeof input === "string" ? input : input.toString()
        const range = new Headers(init?.headers).get("range") ?? ""
        if (url.includes("/v1/assets/") && range.startsWith("bytes=0-") && !delayedOnce) {
          delayedOnce = true
          await delayedPromise
        }
        return res
      }
      const racingReader = createClient({
        baseUrl: svc.baseUrl,
        workspaceId,
        projectId,
        sessionToken: browserToken,
        origin: BROWSER_ORIGIN,
        fetch: racingFetch,
      }).projects.open(projectId)

      let activeGen = 0
      let appliedSliceZ = -1
      let discardedStale = 0
      const applySlice = async (z: number) => {
        const gen = ++activeGen
        const s = await racingReader.volumes.readAxialSlice(
          ctRes.volume.id,
          ctRes.volume.revision,
          z,
        )
        if (gen !== activeGen) {
          discardedStale += 1
          return
        }
        appliedSliceZ = s.sliceIndex
      }
      const slowCall = applySlice(0)
      const fastCall = applySlice(fixtures.landmarkVoxel[2])
      await fastCall
      expect(appliedSliceZ).toBe(fixtures.landmarkVoxel[2])
      releaseDelayed()
      await slowCall
      expect(appliedSliceZ).toBe(fixtures.landmarkVoxel[2])
      expect(discardedStale).toBe(1)
      expect(await snapshotManifest()).toEqual(baseline)

      // 3. Revoked auth (immediate 401 UNAUTHORIZED, study untouched)
      expect(svc.authManager.revokeToken(browserToken)).toBe(true)
      await expect(readerProj.artifacts.list()).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        httpStatus: 401,
      })
      await expect(
        readerProj.volumes.readAxialSlice(
          ctRes.volume.id,
          ctRes.volume.revision,
          fixtures.landmarkVoxel[2],
        ),
      ).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        httpStatus: 401,
      })
      expect(await snapshotManifest()).toEqual(baseline)

      // 4. Missing input (empty CT dir & missing NIfTI mask file -> rejected cleanly, manifest unchanged)
      await expect(
        writerProj.studies.importFromDirectory({
          directoryPath: fixtures.emptyDir,
          idempotencyKey: "adv-missing-ct",
        }),
      ).rejects.toBeInstanceOf(MedicalSpatialApiError)

      await expect(
        writerProj.nifti.importMask({
          referenceVolume: ctRes.volume,
          source: { kind: "directory", path: fixtures.niftiMasksDir },
          segments: [
            {
              segmentId: "seg-missing",
              label: "Missing",
              fileName: "does-not-exist.nii.gz",
            },
          ],
          idempotencyKey: "adv-missing-mask",
        }),
      ).rejects.toMatchObject({
        code: "RESOURCE_NOT_FOUND",
      })
      expect(await snapshotManifest()).toEqual(baseline)

      // 5. Staging failure (failAfterStage & failAfterRename -> zero half-published artifacts, store verifies clean)
      activeFaultHooks = { failAfterStage: true }
      await expect(
        writerProj.nifti.importVolume({
          source: { kind: "path", path: fixtures.niftiVolPath },
          idempotencyKey: "adv-stage-fail-1",
        }),
      ).rejects.toBeInstanceOf(MedicalSpatialApiError)
      activeFaultHooks = undefined
      expect(await snapshotManifest()).toEqual(baseline)

      activeFaultHooks = { failAfterRename: true }
      await expect(
        writerProj.nifti.importVolume({
          source: { kind: "path", path: fixtures.niftiVolPath },
          idempotencyKey: "adv-stage-fail-2",
        }),
      ).rejects.toBeInstanceOf(MedicalSpatialApiError)
      activeFaultHooks = undefined
      expect(await snapshotManifest()).toEqual(baseline)

      const storeVerifyAfterStageFault = svc.workspaceRegistry
        .getMountedWorkspace(workspaceId)
        .store.verifyWorkspace()
      expect(storeVerifyAfterStageFault.ok).toBe(true)
      expect(storeVerifyAfterStageFault.missingAssetCount).toBe(0)
      expect(storeVerifyAfterStageFault.corruptAssetCount).toBe(0)

      // 6. Service / job interruption (100% through public APIs):
      //    (a) Cancel an in-flight async job -> cancelled cleanly, zero partial artifacts
      const cancelSubmit = await writerProj.executeOperation(
        "probe.asyncCompute",
        { seed: "ms15-cancel-probe", byteCount: 256, delayMs: 1500 },
        { idempotencyKey: "adv-cancel-probe-1" },
      )
      expect(isAsyncOperationResponse(cancelSubmit)).toBe(true)
      const cancelJobId = (cancelSubmit as { jobId: string }).jobId
      await writer.cancelJob(cancelJobId)
      const afterCancelJob = await writer.waitForJob(cancelJobId)
      expect(afterCancelJob.status).toBe("cancelled")
      expect(await snapshotManifest()).toEqual(baseline)

      //    (b) Interrupt Core service mid-flight while an async job is executing ->
      //        stop Core, restart fresh Core service -> startup recovery cleans stale staging
      //        & fails/cancels interrupted job; manifest contains ONLY committed published artifacts;
      //        retrying with the SAME idempotencyKey succeeds cleanly without duplicates!
      const interruptedKey = "adv-interrupted-probe-key"
      const interruptInput = {
        seed: "ms15-interrupt-probe",
        byteCount: 256,
        delayMs: 800,
      }
      const interruptSubmit = await writerProj.executeOperation(
        "probe.asyncCompute",
        interruptInput,
        { idempotencyKey: interruptedKey },
      )
      expect(isAsyncOperationResponse(interruptSubmit)).toBe(true)
      const interruptedJobId = (interruptSubmit as { jobId: string }).jobId

      // Interrupt Core service mid-flight while probe.asyncCompute is running
      await svc.stop()
      runningServices.pop()

      // Restart fresh Core service -> startup recovery cleans interrupted job & stale staging
      const { svc: svcRecovered, cliToken: recoveredCliToken } =
        await startAdvService()

      expect(svcRecovered.recoverySummary.status).toBe("ok")
      expect(svcRecovered.recoverySummary.staleStagingCount).toBe(0)

      const recoveredWriter = createClient({
        baseUrl: svcRecovered.baseUrl,
        workspaceId,
        projectId,
        token: recoveredCliToken,
      })
      const recoveredProj = recoveredWriter.projects.open(projectId)

      // Interrupted job is NOT succeeded and ZERO partial artifacts exist in manifest
      const recoveredJob = await recoveredWriter.getJob(interruptedJobId)
      expect(["failed", "cancelled"]).toContain(recoveredJob.status)
      const manifestAfterRecovery = await recoveredProj.artifacts.list({
        limit: 200,
      })
      expect(manifestAfterRecovery.totalCount).toBe(baseline.totalCount)
      expect(
        manifestAfterRecovery.items
          .map((a) => `${a.id}@${a.latestRevision}`)
          .sort(),
      ).toEqual(baseline.refs)

      // Retrying with the SAME idempotencyKey & canonical input after failed/interrupted job succeeds cleanly without duplicates
      const retrySubmit = await recoveredProj.executeOperation(
        "probe.asyncCompute",
        interruptInput,
        { idempotencyKey: interruptedKey },
      )
      expect(isAsyncOperationResponse(retrySubmit)).toBe(true)
      const retriedJob = await recoveredWriter.waitForJob(
        (retrySubmit as { jobId: string }).jobId,
      )
      expect(retriedJob.status).toBe("succeeded")

      // Submitting same idempotencyKey again now replays the committed result (0 duplicates)
      const retryDup = await recoveredProj.executeOperation(
        "probe.asyncCompute",
        interruptInput,
        { idempotencyKey: interruptedKey },
      )
      expect(isAsyncOperationResponse(retryDup)).toBe(true)
      expect((retryDup as { replayed?: boolean }).replayed).toBe(true)
      expect((retryDup as { jobId: string }).jobId).toBe(retriedJob.jobId)

      // Importing NIfTI volume post-recovery also succeeds cleanly with idempotent replay
      const retryNiftiVol = await recoveredProj.nifti.importVolume({
        source: { kind: "path", path: fixtures.niftiVolPath },
        name: "Post-Recovery NIfTI CT",
        idempotencyKey: "adv-post-recovery-nifti-vol",
      })
      const retryNiftiVolDup = await recoveredProj.nifti.importVolume({
        source: { kind: "path", path: fixtures.niftiVolPath },
        name: "Post-Recovery NIfTI CT",
        idempotencyKey: "adv-post-recovery-nifti-vol",
      })
      expect(retryNiftiVolDup.replayed).toBe(true)
      expect(retryNiftiVolDup.volume).toEqual(retryNiftiVol.volume)

      const finalManifest = await recoveredProj.artifacts.list({ limit: 200 })
      expect(finalManifest.totalCount).toBe(baseline.totalCount + 2) // +1 retried probe +1 NIfTI volume

      const finalVerify = svcRecovered.workspaceRegistry
        .getMountedWorkspace(workspaceId)
        .store.verifyWorkspace()
      expect(finalVerify.ok).toBe(true)
      expect(finalVerify.staleStagingCount).toBe(0)
      expect(finalVerify.missingAssetCount).toBe(0)
      expect(finalVerify.corruptAssetCount).toBe(0)
    },
    60_000,
  )
})

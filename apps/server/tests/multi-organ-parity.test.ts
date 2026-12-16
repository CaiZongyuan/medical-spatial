import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  ExportInspectOutputSchema,
  type RegularGrid,
  SERVICE_PERMISSIONS,
  SpatialCompareGridsOutputSchema,
  SpatialVolumeOutputSchema,
  type Vec3,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  type ProjectClient,
  createClient,
} from "@medical-spatial/sdk"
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

function resolveVenvPython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function sha256Hex(bytes: Uint8Array | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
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
        timeout: 90_000,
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

function mapVoxelToLPS(grid: RegularGrid, i: number, j: number, k: number): Vec3 {
  const m = grid.voxelToWorld
  return [
    m[0] * i + m[1] * j + m[2] * k + m[3],
    m[4] * i + m[5] * j + m[6] * k + m[7],
    m[8] * i + m[9] * j + m[10] * k + m[11],
  ]
}

function gridSpacingXYZ(grid: RegularGrid): [number, number, number] {
  const m = grid.voxelToWorld
  return [
    Math.hypot(m[0], m[4], m[8]),
    Math.hypot(m[1], m[5], m[9]),
    Math.hypot(m[2], m[6], m[10]),
  ]
}

function gridVoxelVolumeMm3(grid: RegularGrid): number {
  const m = grid.voxelToWorld
  const det =
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8])
  return Math.abs(det)
}

function buildShiftedIsotropicTargetGrid(
  sourceGrid: RegularGrid,
  targetSpacingMm: [number, number, number],
): RegularGrid {
  const [nx, ny, nz] = sourceGrid.dimensionsXYZ
  const [sx, sy, sz] = gridSpacingXYZ(sourceGrid)
  const [tx, ty, tz] = targetSpacingMm

  // Preserve axis orientation signs from sourceGrid so target covers the exact same physical FOV
  const m = sourceGrid.voxelToWorld
  const ux: Vec3 = [m[0] / sx, m[4] / sx, m[8] / sx]
  const uy: Vec3 = [m[1] / sy, m[5] / sy, m[9] / sy]
  const uz: Vec3 = [m[2] / sz, m[6] / sz, m[10] / sz]

  // Shift origin by +0.4 voxel along each axis to force genuine boundary-crossing nearest resampling
  const origin: Vec3 = [
    m[3] + 0.4 * sx * ux[0] + 0.4 * sy * uy[0] + 0.4 * sz * uz[0],
    m[7] + 0.4 * sx * ux[1] + 0.4 * sy * uy[1] + 0.4 * sz * uz[1],
    m[11] + 0.4 * sx * ux[2] + 0.4 * sy * uy[2] + 0.4 * sz * uz[2],
  ]

  const outNx = Math.max(4, Math.ceil(((nx - 1) * sx) / tx) + 2)
  const outNy = Math.max(4, Math.ceil(((ny - 1) * sy) / ty) + 2)
  const outNz = Math.max(4, Math.ceil(((nz - 1) * sz) / tz) + 2)

  return {
    ...sourceGrid,
    spatial: { ...sourceGrid.spatial },
    dimensionsXYZ: [outNx, outNy, outNz],
    voxelToWorld: [
      ux[0] * tx, uy[0] * ty, uz[0] * tz, origin[0],
      ux[1] * tx, uy[1] * ty, uz[1] * tz, origin[1],
      ux[2] * tx, uy[2] * ty, uz[2] * tz, origin[2],
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "uint8",
  }
}

interface DualOrganFixtures {
  case1Dicom: { ctDir: string; segFile: string }
  case2Dicom: { ctDir: string; segFile: string }
  case3Nifti: {
    volumePath: string
    maskDir: string
    segments: Array<{ segmentId: string; label: string; fileName: string }>
  }
}

function synthesizeDualOrganFixtures(rootDir: string): DualOrganFixtures {
  const pyScript = `
import json, pathlib, sys
import numpy as np
import pydicom
import SimpleITK as sitk
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, SegmentationStorage, UID

root = pathlib.Path(sys.argv[1])

def write_dicom_case(case_dir, uid_prefix, nx, ny, nz, dx, dy, dz, origin, seg_specs, base_hu):
    ct_dir = case_dir / "ct"
    ct_dir.mkdir(parents=True, exist_ok=True)
    study_uid = f"1.2.826.0.1.3680043.8.498.{uid_prefix}.1"
    ct_series_uid = f"1.2.826.0.1.3680043.8.498.{uid_prefix}.2"
    seg_series_uid = f"1.2.826.0.1.3680043.8.498.{uid_prefix}.3"
    for_uid = f"1.2.826.0.1.3680043.8.498.{uid_prefix}.4"

    sops = []
    ipps = []
    for z in range(nz):
        sop = f"1.2.826.0.1.3680043.8.498.{uid_prefix}.10.{z+1}"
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
        ds.StudyInstanceUID = UID(study_uid)
        ds.SeriesInstanceUID = UID(ct_series_uid)
        ds.FrameOfReferenceUID = UID(for_uid)
        ds.Modality = "CT"
        ds.InstanceNumber = nz - z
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
        arr = np.full((ny, nx), base_hu + z * 3, dtype="<i2")
        ds.PixelData = arr.tobytes()
        ds.save_as(str(ct_dir / f"slice_{z:03d}.dcm"), enforce_file_format=True)

    frames = []
    frame_meta = []
    for snum, _label, mask in seg_specs:
        for z in range(nz):
            if np.any(mask[z]):
                frames.append(mask[z])
                frame_meta.append((snum, z))

    seg_sop = f"1.2.826.0.1.3680043.8.498.{uid_prefix}.99.1"
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(SegmentationStorage))
    fm.MediaStorageSOPInstanceUID = UID(seg_sop)
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    sds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    sds.SOPClassUID = SegmentationStorage
    sds.SOPInstanceUID = UID(seg_sop)
    sds.StudyInstanceUID = UID(study_uid)
    sds.SeriesInstanceUID = UID(seg_series_uid)
    sds.FrameOfReferenceUID = UID(for_uid)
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
    for snum, slabel, _mask in seg_specs:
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

    seg_file = case_dir / "seg.dcm"
    sds.save_as(str(seg_file), enforce_file_format=True)
    return {"ctDir": str(ct_dir), "segFile": str(seg_file)}

# Case 1 (Abdomen / Liver-like): 18x16x10, 0.8x0.8x1.5 mm
nx1, ny1, nz1 = 18, 16, 10
c1_m1 = np.zeros((nz1, ny1, nx1), dtype=np.uint8)
c1_m1[2:8, 2:13, 2:14] = 1  # primary solid organ (792 vox)
c1_m2 = np.zeros((nz1, ny1, nx1), dtype=np.uint8)
c1_m2[3:7, 4:9, 4:9] = 1    # overlapping lesion (100 vox, inside m1)
c1_m2[1:3, 12:14, 14:16] = 1  # second disconnected component (8 vox)
c1_m3 = np.zeros((nz1, ny1, nx1), dtype=np.uint8)
c1_m3[4:7, 10:14, 11:15] = 1  # partially overlapping vessel branch A (48 vox)
c1_m3[1:3, 1:3, 1:3] = 1      # disconnected vessel branch B (8 vox -> 2 components)
c1_m4 = np.zeros((nz1, ny1, nx1), dtype=np.uint8)  # empty control

case1 = write_dicom_case(
    root / "case1-liver",
    "5301",
    nx1, ny1, nz1,
    0.8, 0.8, 1.5,
    (-120.0, -140.0, -280.0),
    [
        (1, "Hepatic_Parenchyma", c1_m1),
        (2, "Focal_Lesion", c1_m2),
        (3, "Vascular_Branch", c1_m3),
        (4, "Empty_Control", c1_m4),
    ],
    60,
)

# Case 2 (Thorax / Non-Liver Lung + Nodule + Spine): 22x18x14, 1.0x1.0x2.5 mm, distinct origin & HU
nx2, ny2, nz2 = 22, 18, 14
c2_m1 = np.zeros((nz2, ny2, nx2), dtype=np.uint8)
c2_m1[2:12, 2:14, 2:11] = 1   # Lung_Left (1080 vox)
c2_m2 = np.zeros((nz2, ny2, nx2), dtype=np.uint8)
c2_m2[3:11, 3:13, 13:20] = 1  # Lung_Right (560 vox, disjoint from Lung_Left!)
c2_m3 = np.zeros((nz2, ny2, nx2), dtype=np.uint8)
c2_m3[5:9, 5:9, 4:8] = 1      # Pulmonary_Nodule (64 vox, inside Lung_Left)
c2_m3[10:12, 10:12, 7:9] = 1  # satellite focus (8 vox -> 2 components)
c2_m4 = np.zeros((nz2, ny2, nx2), dtype=np.uint8)
c2_m4[1:13, 14:17, 9:13] = 1  # Spinal_Canal (144 vox, disjoint from both lungs)

case2 = write_dicom_case(
    root / "case2-lung",
    "5302",
    nx2, ny2, nz2,
    1.0, 1.0, 2.5,
    (-180.0, -160.0, -120.0),
    [
        (1, "Lung_Left", c2_m1),
        (2, "Lung_Right", c2_m2),
        (3, "Pulmonary_Nodule", c2_m3),
        (4, "Spinal_Canal", c2_m4),
    ],
    -750,
)

# Case 3 (NIfTI Non-Liver Spleen + Kidney with negative X/Y axes like clinical RAS NIfTI): 16x14x12, 1.2x1.2x2.0 mm
nifti_dir = root / "case3-nifti-spleen"
nifti_masks = nifti_dir / "masks"
nifti_masks.mkdir(parents=True, exist_ok=True)
nx3, ny3, nz3 = 16, 14, 12
origin3 = (140.0, 95.0, -60.0)
spacing3 = (1.2, 1.2, 2.0)
direction3 = (-1.0, 0.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 1.0)

def write_nii(arr, path):
    img = sitk.GetImageFromArray(arr)
    img.SetOrigin(origin3)
    img.SetSpacing(spacing3)
    img.SetDirection(direction3)
    sitk.WriteImage(img, str(path))

ct3 = np.full((nz3, ny3, nx3), -950, dtype=np.int16)
ct3[2:10, 2:12, 2:14] = 55
vol3_path = nifti_dir / "abdomen_ct.nii.gz"
write_nii(ct3, vol3_path)

spleen = np.zeros((nz3, ny3, nx3), dtype=np.uint8)
spleen[2:9, 2:10, 2:9] = 1
write_nii(spleen, nifti_masks / "spleen.nii.gz")

kidney_l = np.zeros((nz3, ny3, nx3), dtype=np.uint8)
kidney_l[4:10, 6:12, 10:14] = 1
write_nii(kidney_l, nifti_masks / "kidney_left.nii.gz")

print(json.dumps({
    "case1Dicom": case1,
    "case2Dicom": case2,
    "case3Nifti": {
        "volumePath": str(vol3_path),
        "maskDir": str(nifti_masks),
        "segments": [
            {"segmentId": "seg-1-spleen", "label": "Spleen", "fileName": "spleen.nii.gz"},
            {"segmentId": "seg-2-kidney-left", "label": "Kidney_Left", "fileName": "kidney_left.nii.gz"},
        ],
    },
}))
`
  const out = execFileSync(resolveVenvPython(), ["-c", pyScript, rootDir], {
    encoding: "utf8",
  })
  return JSON.parse(out.trim()) as DualOrganFixtures
}

type ImportSpec =
  | { kind: "dicom"; ctDir: string; segFile: string }
  | {
      kind: "nifti"
      volumePath: string
      maskDir: string
      segments: Array<{ segmentId: string; label: string; fileName: string }>
    }

interface GenericWorkflowSummary {
  caseKey: string
  importKind: "dicom" | "nifti"
  dimensionsXYZ: [number, number, number]
  spacingXYZ: [number, number, number]
  frameId: string
  discoveredSegmentLabels: string[]
  primarySegmentId: string
  secondarySegmentId: string
  editChangedVoxels: number
  undoRestoredExactDigest: boolean
  redoRestoredExactDigest: boolean
  primaryVolumeMl: number
  secondaryVolumeMl: number
  formalMeshTrianglesA: number
  formalMeshTrianglesB: number
  pointDistanceMm: number
  surfaceDistanceMm: number
  componentsCount6: number
  componentsCount26: number
  booleanUnionVoxels: number
  booleanIntersectVoxels: number
  booleanSubtractABVoxels: number
  booleanSubtractBAVoxels: number
  splitPositiveVoxels: number
  splitNegativeVoxels: number
  splitUnionExactShaMatch: boolean
  splitIntersectZero: boolean
  resampleTargetDimensionsXYZ: [number, number, number]
  resamplePrimaryOrigMl: number
  resamplePrimaryResampledMl: number
  resamplePrimaryVolumeDriftPct: number
  resamplePrimaryRoundTripDice: number
  resamplePrimaryRoundTripXorVoxels: number
  niftiExportRoundTripXorVoxels: number
  segExportRoundTripXorVoxels: number | null
  segExportUnsupportedReason: string | null
  meshExportVtpVerified: boolean
  cliParityVerified: boolean
}

/**
 * Single organ-agnostic public workflow executed identically across every organ.
 * Contains ZERO organ-specific branches, hardcoded labels, or fixed slice-count assumptions.
 */
async function runGenericOrganWorkflow(options: {
  caseKey: string
  importSpec: ImportSpec
  targetResampleSpacingMm: [number, number, number]
  proj: ProjectClient
  sdk: ReturnType<typeof createClient>
  cliEnv: Record<string, string>
  scratchOutDir: string
}): Promise<GenericWorkflowSummary> {
  const { caseKey, importSpec, targetResampleSpacingMm, proj, sdk, cliEnv, scratchOutDir } =
    options

  // 1. Import volume + reference segmentation using public entrypoints
  let volumeRef: { id: string; revision: number }
  let segRef: { id: string; revision: number }

  if (importSpec.kind === "dicom") {
    const ctRes = await proj.studies.importFromDirectory({
      directoryPath: importSpec.ctDir,
      idempotencyKey: `${caseKey}-imp-ct`,
    })
    expect(hasLeakedPathInJson(ctRes)).toBe(false)
    volumeRef = ctRes.volume
    const segRes = await proj.segmentations.importFromDirectory({
      volume: volumeRef,
      path: importSpec.segFile,
      idempotencyKey: `${caseKey}-imp-seg`,
    })
    expect(hasLeakedPathInJson(segRes)).toBe(false)
    segRef = segRes.segmentation
  } else {
    const volRes = await proj.nifti.importVolume({
      source: { kind: "path", path: importSpec.volumePath },
      intensityUnit: "HU",
      idempotencyKey: `${caseKey}-imp-nifti-vol`,
    })
    expect(hasLeakedPathInJson(volRes)).toBe(false)
    volumeRef = volRes.volume
    const segRes = await proj.nifti.importMask({
      referenceVolume: volumeRef,
      source: { kind: "path", path: importSpec.maskDir },
      segments: importSpec.segments,
      idempotencyKey: `${caseKey}-imp-nifti-seg`,
    })
    expect(hasLeakedPathInJson(segRes)).toBe(false)
    segRef = segRes.segmentation
  }

  // Verify same-grid alignment via spatial.compareGrids (SDK + CLI)
  const cmpSame = await proj.spatial.compareGrids({
    source: segRef,
    target: volumeRef,
  })
  expect(hasLeakedPathInJson(cmpSame)).toBe(false)
  expect(cmpSame.sameFrameId).toBe(true)
  expect(cmpSame.sameDimensions).toBe(true)
  expect(cmpSame.sameVoxelToWorld).toBe(true)
  expect(cmpSame.requiresResample).toBe(false)
  expect(cmpSame.maxCornerDeltaMm).toBeLessThan(1e-4)

  const cmpCli = await runCliSubprocess(
    [
      "spatial",
      "compare-grids",
      "--source",
      `${segRef.id}@${segRef.revision}`,
      "--target",
      `${volumeRef.id}@${volumeRef.revision}`,
      "--json",
    ],
    cliEnv,
  )
  expect(cmpCli.exitCode).toBe(0)
  const cmpCliParsed = JSON.parse(cmpCli.stdout) as { ok: boolean; data: unknown }
  expect(cmpCliParsed.ok).toBe(true)
  expect(SpatialCompareGridsOutputSchema.parse(cmpCliParsed.data)).toEqual(cmpSame)

  // Dynamically discover non-empty segments & grid from Core inspect (zero hardcoded labels!)
  const inspected = await proj.segmentations.inspect(segRef.id, segRef.revision)
  expect(hasLeakedPathInJson(inspected)).toBe(false)
  const volumeGrid = inspected.regularGrid
  const nonEmpty = [...inspected.segments]
    .filter((s) => s.voxelCount > 0 && s.bboxIjk !== null)
    .sort((a, b) => b.voxelCount - a.voxelCount)
  expect(nonEmpty.length).toBeGreaterThanOrEqual(2)

  const primarySeg = nonEmpty[0]
  const secondarySeg = nonEmpty[nonEmpty.length - 1]
  const voxelVolMm3 = gridVoxelVolumeMm3(volumeGrid)
  const spacing = gridSpacingXYZ(volumeGrid)
  const frameId = volumeGrid.spatial.frameId

  // 2. Interactive draft edit -> undo -> redo + history.diff
  const draftRes = await proj.drafts.create({
    base: segRef,
    idempotencyKey: `${caseKey}-draft-create`,
  })
  expect(hasLeakedPathInJson(draftRes)).toBe(false)
  const draftId = draftRes.draft.draftId

  const [sx0, sx1, sy0, sy1, sz0, sz1] = secondarySeg.bboxIjk!
  const editSliceZ = Math.min(
    volumeGrid.dimensionsXYZ[2] - 1,
    Math.max(0, Math.floor((sz0 + sz1) / 2)),
  )
  // Pick a voxel inside the volume strictly outside or at the edge of secondarySeg's bbox so paint always adds voxels
  const targetEditI =
    sx1 < volumeGrid.dimensionsXYZ[0] ? sx1 : Math.max(0, sx0 - 1)
  const targetEditJ = Math.floor((sy0 + sy1) / 2)
  const strokeLPS = mapVoxelToLPS(volumeGrid, targetEditI, targetEditJ, editSliceZ)
  const brushRadiusMm = Math.max(spacing[0], spacing[1]) * 1.5

  const strokeRes = await proj.drafts.applyStroke({
    draftId,
    expectedHead: draftRes.draft.head,
    segmentId: secondarySeg.segmentId,
    operation: "paint",
    plane: "axial",
    sliceIndex: editSliceZ,
    pointsLPS: [strokeLPS],
    radiusMm: brushRadiusMm,
    idempotencyKey: `${caseKey}-stroke-1`,
  })
  expect(hasLeakedPathInJson(strokeRes)).toBe(false)
  const editedRef = strokeRes.head
  expect(editedRef.revision).toBe(2)

  const diffAfterEdit = await proj.history.diff({
    from: segRef,
    to: editedRef,
  })
  const secEditDiff = diffAfterEdit.segments.find(
    (s) => s.segmentId === secondarySeg.segmentId,
  )
  expect(secEditDiff).toBeDefined()
  expect(secEditDiff!.addedVoxels).toBeGreaterThan(0)
  const editChangedVoxels = secEditDiff!.addedVoxels + secEditDiff!.removedVoxels

  // Confirm primary segment was untouched by editing secondary segment
  const primEditDiff = diffAfterEdit.segments.find(
    (s) => s.segmentId === primarySeg.segmentId,
  )
  expect(primEditDiff?.addedVoxels ?? 0).toBe(0)
  expect(primEditDiff?.removedVoxels ?? 0).toBe(0)

  const undoRes = await proj.drafts.undo({
    draftId,
    expectedHead: editedRef,
    idempotencyKey: `${caseKey}-undo-1`,
  })
  expect(hasLeakedPathInJson(undoRes)).toBe(false)
  const undoneInspect = await proj.segmentations.inspect(
    undoRes.head.id,
    undoRes.head.revision,
  )
  const undoneSec = undoneInspect.segments.find(
    (s) => s.segmentId === secondarySeg.segmentId,
  )!
  const undoRestoredExactDigest =
    undoneSec.logicalMaskSha256 === secondarySeg.logicalMaskSha256 &&
    undoneSec.voxelCount === secondarySeg.voxelCount
  expect(undoRestoredExactDigest).toBe(true)

  const redoRes = await proj.drafts.redo({
    draftId,
    expectedHead: undoRes.head,
    idempotencyKey: `${caseKey}-redo-1`,
  })
  expect(hasLeakedPathInJson(redoRes)).toBe(false)
  const redoneRef = redoRes.head
  const editedInspect = await proj.segmentations.inspect(
    editedRef.id,
    editedRef.revision,
  )
  const redoneInspect = await proj.segmentations.inspect(
    redoneRef.id,
    redoneRef.revision,
  )
  const editedSec = editedInspect.segments.find(
    (s) => s.segmentId === secondarySeg.segmentId,
  )!
  const redoneSec = redoneInspect.segments.find(
    (s) => s.segmentId === secondarySeg.segmentId,
  )!
  const redoRestoredExactDigest =
    redoneSec.logicalMaskSha256 === editedSec.logicalMaskSha256 &&
    redoneSec.voxelCount === editedSec.voxelCount
  expect(redoRestoredExactDigest).toBe(true)

  // 3. Volume measurement (SDK + CLI) on rev 1 and rev 4
  const volOrigHandle = await proj.spatial.volume({
    segmentation: segRef,
    idempotencyKey: `${caseKey}-vol-r1`,
  })
  const volOrig = await volOrigHandle.waitForResult()
  expect(hasLeakedPathInJson(volOrig.output)).toBe(false)
  const volOrigPrimary = volOrig.output.segments.find(
    (s) => s.segmentId === primarySeg.segmentId,
  )!
  const volOrigSecondary = volOrig.output.segments.find(
    (s) => s.segmentId === secondarySeg.segmentId,
  )!
  expect(volOrigPrimary.volumeMm3).toBeCloseTo(primarySeg.voxelCount * voxelVolMm3, 5)
  expect(volOrigSecondary.volumeMm3).toBeCloseTo(secondarySeg.voxelCount * voxelVolMm3, 5)

  const volCli = await runCliSubprocess(
    [
      "spatial",
      "volume",
      "--segmentation",
      `${redoneRef.id}@${redoneRef.revision}`,
      "--idempotency-key",
      `${caseKey}-vol-r4-cli`,
      "--json",
    ],
    cliEnv,
  )
  expect(volCli.exitCode).toBe(0)
  const volCliParsed = JSON.parse(volCli.stdout) as {
    ok: boolean
    data: { result?: unknown }
  }
  expect(volCliParsed.ok).toBe(true)
  const volRedone = SpatialVolumeOutputSchema.parse(volCliParsed.data.result)
  const volRedoneSecondary = volRedone.segments.find(
    (s) => s.segmentId === secondarySeg.segmentId,
  )!
  expect(volRedoneSecondary.volumeMm3 - volOrigSecondary.volumeMm3).toBeCloseTo(
    (secEditDiff!.addedVoxels - secEditDiff!.removedVoxels) * voxelVolMm3,
    5,
  )

  // 4. Formal 3D surface reconstruction + inspectMesh on primary and secondary segments
  const meshAHandle = await proj.spatial.reconstruct({
    segmentation: segRef,
    segmentId: primarySeg.segmentId,
    meshRole: "formal",
    includeVtp: true,
    smoothingIterations: 0,
    decimationTargetReduction: 0,
    idempotencyKey: `${caseKey}-mesh-a`,
  })
  const meshARes = await meshAHandle.waitForResult()
  expect(hasLeakedPathInJson(meshARes.output)).toBe(false)
  const meshAInspect = await proj.spatial.inspectMesh(meshARes.output.mesh)
  expect(meshAInspect.triangleCount).toBeGreaterThan(0)
  expect(meshAInspect.degenerateTriangleCount).toBe(0)
  expect(meshAInspect.frameId).toBe(frameId)
  expect(meshAInspect.isHistorical).toBe(true) // segRef@1 is superseded by rev 4!

  const meshBHandle = await proj.spatial.reconstruct({
    segmentation: segRef,
    segmentId: secondarySeg.segmentId,
    meshRole: "formal",
    includeVtp: true,
    smoothingIterations: 0,
    decimationTargetReduction: 0,
    idempotencyKey: `${caseKey}-mesh-b`,
  })
  const meshBRes = await meshBHandle.waitForResult()
  const meshBInspect = await proj.spatial.inspectMesh(meshBRes.output.mesh)
  expect(meshBInspect.triangleCount).toBeGreaterThan(0)
  expect(meshBInspect.degenerateTriangleCount).toBe(0)

  // 5. Point-to-point & surface-to-surface distance + inspectDistance
  const [px0, px1, py0, py1, pz0, pz1] = primarySeg.bboxIjk!
  const ptALPS = mapVoxelToLPS(
    volumeGrid,
    (px0 + px1 - 1) / 2,
    (py0 + py1 - 1) / 2,
    (pz0 + pz1 - 1) / 2,
  )
  const ptBLPS = mapVoxelToLPS(
    volumeGrid,
    (sx0 + sx1 - 1) / 2,
    (sy0 + sy1 - 1) / 2,
    (sz0 + sz1 - 1) / 2,
  )
  const expectedPtDistMm = Math.hypot(
    ptBLPS[0] - ptALPS[0],
    ptBLPS[1] - ptALPS[1],
    ptBLPS[2] - ptALPS[2],
  )

  const annA = await proj.annotations.createPoint({
    label: `${caseKey}_Center_A`,
    pointLPS: ptALPS,
    frameId,
    referenceArtifact: volumeRef,
    idempotencyKey: `${caseKey}-pt-a`,
  })
  const annB = await proj.annotations.createPoint({
    label: `${caseKey}_Center_B`,
    pointLPS: ptBLPS,
    frameId,
    referenceArtifact: volumeRef,
    idempotencyKey: `${caseKey}-pt-b`,
  })

  const ptDistHandle = await proj.spatial.distance({
    definition: "point-to-point",
    pointA: { kind: "landmark", annotation: annA.annotation },
    pointB: { kind: "landmark", annotation: annB.annotation },
    idempotencyKey: `${caseKey}-dist-pt`,
  })
  const ptDistRes = await ptDistHandle.waitForResult()
  expect(hasLeakedPathInJson(ptDistRes.output)).toBe(false)
  expect(ptDistRes.output.distanceMm).toBeCloseTo(expectedPtDistMm, 6)

  const surfDistHandle = await proj.spatial.distance({
    definition: "surface-to-surface",
    meshA: meshARes.output.mesh,
    meshB: meshBRes.output.mesh,
    approximationMode: "exact-continuous-triangle",
    idempotencyKey: `${caseKey}-dist-surf`,
  })
  const surfDistRes = await surfDistHandle.waitForResult()
  expect(hasLeakedPathInJson(surfDistRes.output)).toBe(false)
  const surfDistInsp = await proj.spatial.inspectDistance(
    surfDistRes.output.measurement,
  )
  expect(surfDistInsp.distanceMm).toBeGreaterThanOrEqual(0)
  const epA = surfDistInsp.pointA
  const epB = surfDistInsp.pointB
  const epNorm = Math.hypot(epB[0] - epA[0], epB[1] - epA[1], epB[2] - epA[2])
  expect(epNorm).toBeCloseTo(surfDistInsp.distanceMm, 4)

  // 6. Connected components (6-face & 26-corner + interior anchor readMask) & Boolean set ops
  const comp6Handle = await proj.segmentations.components({
    segmentation: segRef,
    segmentId: secondarySeg.segmentId,
    connectivity: "6-face",
    idempotencyKey: `${caseKey}-comp-6`,
  })
  const comp6 = await comp6Handle.waitForResult()
  const comp6Sum = comp6.output.components.reduce((acc, c) => acc + c.voxelCount, 0)
  expect(comp6Sum).toBe(secondarySeg.voxelCount)

  const topAnchor = comp6.output.components[0].anchorVoxelIjk
  const anchorMask = await proj.segmentations.readMask(segRef.id, segRef.revision, {
    segmentId: secondarySeg.segmentId,
    roiIjk: [
      topAnchor[0],
      topAnchor[0] + 1,
      topAnchor[1],
      topAnchor[1] + 1,
      topAnchor[2],
      topAnchor[2] + 1,
    ],
  })
  expect(anchorMask.nonEmptyVoxelCount).toBe(1)

  const comp26Handle = await proj.segmentations.components({
    segmentation: segRef,
    segmentId: secondarySeg.segmentId,
    connectivity: "26-corner",
    idempotencyKey: `${caseKey}-comp-26`,
  })
  const comp26 = await comp26Handle.waitForResult()
  expect(comp26.output.components.length).toBeLessThanOrEqual(
    comp6.output.components.length,
  )

  const leftOp = { segmentation: segRef, segmentId: primarySeg.segmentId }
  const rightOp = { segmentation: segRef, segmentId: secondarySeg.segmentId }
  const boolUnion = await (
    await proj.segmentations.union({
      left: leftOp,
      right: rightOp,
      outputSegmentLabel: `${caseKey}_Union`,
      idempotencyKey: `${caseKey}-bool-union`,
    })
  ).waitForResult()
  const boolInter = await (
    await proj.segmentations.intersect({
      left: leftOp,
      right: rightOp,
      outputSegmentLabel: `${caseKey}_Intersect`,
      idempotencyKey: `${caseKey}-bool-inter`,
    })
  ).waitForResult()
  const boolSubAB = await (
    await proj.segmentations.subtract({
      left: leftOp,
      right: rightOp,
      outputSegmentLabel: `${caseKey}_SubAB`,
      idempotencyKey: `${caseKey}-bool-sub-ab`,
    })
  ).waitForResult()
  const boolSubBA = await (
    await proj.segmentations.subtract({
      left: rightOp,
      right: leftOp,
      outputSegmentLabel: `${caseKey}_SubBA`,
      idempotencyKey: `${caseKey}-bool-sub-ba`,
    })
  ).waitForResult()

  const nA = primarySeg.voxelCount
  const nB = secondarySeg.voxelCount
  const nUnion = boolUnion.output.resultVoxelCount
  const nInter = boolInter.output.resultVoxelCount
  const nSubAB = boolSubAB.output.resultVoxelCount
  const nSubBA = boolSubBA.output.resultVoxelCount
  expect(nUnion).toBe(nA + nB - nInter)
  expect(nSubAB + nInter).toBe(nA)
  expect(nSubBA + nInter).toBe(nB)
  expect(nSubAB + nSubBA + nInter).toBe(nUnion)

  // 7. LPS plane split & exact conservation (pos n neg == empty, pos u neg == src bit-for-bit)
  const splitRes = await (
    await proj.spatial.splitByPlane({
      segmentation: segRef,
      segmentId: primarySeg.segmentId,
      planeOriginLPS: ptALPS,
      planeNormalLPS: [0.96, 0.28, 0.0],
      frameId,
      idempotencyKey: `${caseKey}-split`,
    })
  ).waitForResult()
  expect(hasLeakedPathInJson(splitRes.output)).toBe(false)
  const splitSegRef = splitRes.output.segmentation
  const posSegId = splitRes.output.positive.segmentId
  const negSegId = splitRes.output.negative.segmentId
  expect(splitRes.output.positive.voxelCount).toBeGreaterThan(0)
  expect(splitRes.output.negative.voxelCount).toBeGreaterThan(0)
  expect(
    splitRes.output.positive.voxelCount + splitRes.output.negative.voxelCount,
  ).toBe(primarySeg.voxelCount)
  expect(splitRes.output.conservation.volumeSumDeltaMm3).toBeLessThan(1e-6)
  expect(splitRes.output.conservation.unionEqualsSource).toBe(true)

  const splitUnionCheck = await (
    await proj.segmentations.union({
      left: { segmentation: splitSegRef, segmentId: posSegId },
      right: { segmentation: splitSegRef, segmentId: negSegId },
      outputSegmentLabel: `${caseKey}_SplitUnion`,
      idempotencyKey: `${caseKey}-split-union`,
    })
  ).waitForResult()
  const splitUnionExactShaMatch =
    splitUnionCheck.output.resultVoxelCount === primarySeg.voxelCount &&
    splitUnionCheck.output.resultLogicalMaskSha256 === primarySeg.logicalMaskSha256
  expect(splitUnionExactShaMatch).toBe(true)

  const splitInterCheck = await (
    await proj.segmentations.intersect({
      left: { segmentation: splitSegRef, segmentId: posSegId },
      right: { segmentation: splitSegRef, segmentId: negSegId },
      outputSegmentLabel: `${caseKey}_SplitInter`,
      idempotencyKey: `${caseKey}-split-inter`,
    })
  ).waitForResult()
  const splitIntersectZero = splitInterCheck.output.resultVoxelCount === 0
  expect(splitIntersectZero).toBe(true)

  // 8. Explicit lossy resampling onto shifted isotropic grid + round-trip lossy error vs exact metrics
  const targetGrid = buildShiftedIsotropicTargetGrid(volumeGrid, targetResampleSpacingMm)
  const resampledHandle = await proj.spatial.resample({
    source: segRef,
    targetGrid,
    interpolation: "nearest",
    outsideValue: 0,
    idempotencyKey: `${caseKey}-resample-iso`,
  })
  const resampledRes = await resampledHandle.waitForResult()
  expect(hasLeakedPathInJson(resampledRes.output)).toBe(false)
  const resampledSegRef = resampledRes.output.output

  // Verify compareGrids explicitly flags the resampled grid as different from original volume
  const cmpResampled = await proj.spatial.compareGrids({
    source: resampledSegRef,
    target: volumeRef,
  })
  expect(cmpResampled.sameFrameId).toBe(true)
  expect(cmpResampled.sameVoxelToWorld).toBe(false)
  expect(cmpResampled.requiresResample).toBe(true)

  // Measure resampled volume vs original volume
  const volResampled = await (
    await proj.spatial.volume({
      segmentation: resampledSegRef,
      idempotencyKey: `${caseKey}-vol-resampled`,
    })
  ).waitForResult()
  const resampledPrimaryVol = volResampled.output.segments.find(
    (s) => s.segmentId === primarySeg.segmentId,
  )!
  const resamplePrimaryVolumeDriftPct =
    (Math.abs(resampledPrimaryVol.volumeMl - volOrigPrimary.volumeMl) /
      volOrigPrimary.volumeMl) *
    100

  // Resample back to original grid to quantify lossy round-trip Dice & XOR voxels via public boolean ops
  const backResampled = await (
    await proj.spatial.resample({
      source: resampledSegRef,
      targetGridArtifact: volumeRef,
      interpolation: "nearest",
      outsideValue: 0,
      idempotencyKey: `${caseKey}-resample-back`,
    })
  ).waitForResult()
  const backRef = backResampled.output.output
  const backInspect = await proj.segmentations.inspect(backRef.id, backRef.revision)
  const backPrimary = backInspect.segments.find(
    (s) => s.segmentId === primarySeg.segmentId,
  )!

  const rtInter = await (
    await proj.segmentations.intersect({
      left: { segmentation: segRef, segmentId: primarySeg.segmentId },
      right: { segmentation: backRef, segmentId: primarySeg.segmentId },
      outputSegmentLabel: `${caseKey}_RtInter`,
      idempotencyKey: `${caseKey}-rt-inter`,
    })
  ).waitForResult()
  const rtSub1 = await (
    await proj.segmentations.subtract({
      left: { segmentation: segRef, segmentId: primarySeg.segmentId },
      right: { segmentation: backRef, segmentId: primarySeg.segmentId },
      outputSegmentLabel: `${caseKey}_RtSub1`,
      idempotencyKey: `${caseKey}-rt-sub1`,
    })
  ).waitForResult()
  const rtSub2 = await (
    await proj.segmentations.subtract({
      left: { segmentation: backRef, segmentId: primarySeg.segmentId },
      right: { segmentation: segRef, segmentId: primarySeg.segmentId },
      outputSegmentLabel: `${caseKey}_RtSub2`,
      idempotencyKey: `${caseKey}-rt-sub2`,
    })
  ).waitForResult()
  const resamplePrimaryRoundTripDice =
    (2 * rtInter.output.resultVoxelCount) /
    (primarySeg.voxelCount + backPrimary.voxelCount)
  const resamplePrimaryRoundTripXorVoxels =
    rtSub1.output.resultVoxelCount + rtSub2.output.resultVoxelCount
  expect(resamplePrimaryRoundTripDice).toBeGreaterThan(0.5)

  // Verify original segRef@1 remained 100% immutable after all operations
  const origStillIntact = await proj.segmentations.inspect(segRef.id, segRef.revision)
  expect(
    origStillIntact.segments.find((s) => s.segmentId === primarySeg.segmentId)!
      .logicalMaskSha256,
  ).toBe(primarySeg.logicalMaskSha256)

  // 9. Authorized Export (NIfTI, DICOM SEG if DICOM-backed, Formal VTP) & Round-Trip Readback (XOR == 0)
  const niftiExpRes = await (
    await proj.exports.nifti({
      segmentation: redoneRef,
      compression: "gzip",
      niftiVersion: "nifti-1",
      idempotencyKey: `${caseKey}-exp-nifti`,
    })
  ).waitForResult()
  expect(hasLeakedPathInJson(niftiExpRes.output)).toBe(false)

  const niftiExpCli = await runCliSubprocess(
    ["export", "inspect", "--export", niftiExpRes.output.exportId, "--json"],
    cliEnv,
  )
  expect(niftiExpCli.exitCode).toBe(0)
  const niftiExpCliJson = JSON.parse(niftiExpCli.stdout) as { ok: boolean; data: unknown }
  expect(niftiExpCliJson.ok).toBe(true)
  const niftiExpInspected = ExportInspectOutputSchema.parse(niftiExpCliJson.data)
  expect(niftiExpInspected.sourceSegmentation).toEqual(redoneRef)

  // Download exported per-object NIfTI files via GET /v1/assets/:assetId, verify SHA-256, and re-import!
  const niftiReimportDir = join(scratchOutDir, `${caseKey}-reimport-nifti`)
  mkdirSync(niftiReimportDir, { recursive: true })
  const reimportSegments: Array<{ segmentId: string; label: string; fileName: string }> = []
  for (const fileEntry of niftiExpRes.output.files) {
    const assetData = await sdk.assets.read(fileEntry.asset.assetId)
    expect(sha256Hex(assetData.bytes)).toBe(fileEntry.asset.sha256)
    writeFileSync(join(niftiReimportDir, fileEntry.fileName), assetData.bytes)
    if (fileEntry.fileName.endsWith(".nii.gz") && fileEntry.segmentId) {
      const segMeta = redoneInspect.segments.find((s) => s.segmentId === fileEntry.segmentId)!
      reimportSegments.push({
        segmentId: segMeta.segmentId,
        label: segMeta.label,
        fileName: fileEntry.fileName,
      })
    }
  }
  const reimportedNifti = await proj.nifti.importMask({
    referenceVolume: volumeRef,
    source: { kind: "path", path: niftiReimportDir },
    segments: reimportSegments,
    idempotencyKey: `${caseKey}-reimp-nifti`,
  })
  let niftiExportRoundTripXorVoxels = 0
  for (const seg of redoneInspect.segments) {
    const d1 = await (
      await proj.segmentations.subtract({
        left: { segmentation: redoneRef, segmentId: seg.segmentId },
        right: { segmentation: reimportedNifti.segmentation, segmentId: seg.segmentId },
        outputSegmentLabel: `${caseKey}_NiiXor1_${seg.segmentId}`,
        idempotencyKey: `${caseKey}-nii-xor1-${seg.segmentId}`,
      })
    ).waitForResult()
    const d2 = await (
      await proj.segmentations.subtract({
        left: { segmentation: reimportedNifti.segmentation, segmentId: seg.segmentId },
        right: { segmentation: redoneRef, segmentId: seg.segmentId },
        outputSegmentLabel: `${caseKey}_NiiXor2_${seg.segmentId}`,
        idempotencyKey: `${caseKey}-nii-xor2-${seg.segmentId}`,
      })
    ).waitForResult()
    niftiExportRoundTripXorVoxels += d1.output.resultVoxelCount + d2.output.resultVoxelCount
  }
  expect(niftiExportRoundTripXorVoxels).toBe(0)

  // DICOM SEG export: succeeds & round-trips XOR == 0 for DICOM CT volumes; rejects explicitly for NIfTI volumes!
  let segExportRoundTripXorVoxels: number | null = null
  let segExportUnsupportedReason: string | null = null
  if (importSpec.kind === "dicom") {
    const segExpRes = await (
      await proj.exports.seg({
        segmentation: redoneRef,
        omitEmptyFrames: true,
        idempotencyKey: `${caseKey}-exp-seg`,
      })
    ).waitForResult()
    expect(hasLeakedPathInJson(segExpRes.output)).toBe(false)
    const dcmEntry = segExpRes.output.files.find((f) =>
      f.fileName.endsWith(".dcm"),
    )!
    const dcmAsset = await sdk.assets.read(dcmEntry.asset.assetId)
    expect(sha256Hex(dcmAsset.bytes)).toBe(dcmEntry.asset.sha256)
    const segReimportFile = join(scratchOutDir, `${caseKey}-reimport-seg.dcm`)
    writeFileSync(segReimportFile, dcmAsset.bytes)

    const reimportedSeg = await proj.segmentations.importFromDirectory({
      volume: volumeRef,
      path: segReimportFile,
      idempotencyKey: `${caseKey}-reimp-seg`,
    })
    const reimpInspect = await proj.segmentations.inspect(
      reimportedSeg.segmentation.id,
      reimportedSeg.segmentation.revision,
    )
    expect(reimpInspect.segments.length).toBe(redoneInspect.segments.length)

    segExportRoundTripXorVoxels = 0
    for (const origSeg of redoneInspect.segments) {
      const matched = reimpInspect.segments.find(
        (s) => s.segmentNumber === origSeg.segmentNumber,
      )!
      expect(matched.label).toBe(origSeg.label)
      expect(matched.logicalMaskSha256).toBe(origSeg.logicalMaskSha256)
      const d1 = await (
        await proj.segmentations.subtract({
          left: { segmentation: redoneRef, segmentId: origSeg.segmentId },
          right: { segmentation: reimportedSeg.segmentation, segmentId: matched.segmentId },
          outputSegmentLabel: `${caseKey}_SegXor1_${origSeg.segmentNumber}`,
          idempotencyKey: `${caseKey}-seg-xor1-${origSeg.segmentNumber}`,
        })
      ).waitForResult()
      const d2 = await (
        await proj.segmentations.subtract({
          left: { segmentation: reimportedSeg.segmentation, segmentId: matched.segmentId },
          right: { segmentation: redoneRef, segmentId: origSeg.segmentId },
          outputSegmentLabel: `${caseKey}_SegXor2_${origSeg.segmentNumber}`,
          idempotencyKey: `${caseKey}-seg-xor2-${origSeg.segmentNumber}`,
        })
      ).waitForResult()
      segExportRoundTripXorVoxels += d1.output.resultVoxelCount + d2.output.resultVoxelCount
    }
    expect(segExportRoundTripXorVoxels).toBe(0)
  } else {
    let segErr: unknown = null
    try {
      await proj.exports.seg({
        segmentation: redoneRef,
        idempotencyKey: `${caseKey}-exp-seg-unsupported`,
      })
    } catch (err) {
      segErr = err
    }
    expect(segErr).toBeInstanceOf(MedicalSpatialApiError)
    const apiErr = segErr as MedicalSpatialApiError
    expect(apiErr.code).toBe("UNSUPPORTED_FORMAT")
    segExportUnsupportedReason = String(
      (apiErr.details as Record<string, unknown> | undefined)?.reason ?? apiErr.code,
    )
  }

  // Formal VTP surface export + asset SHA-256 + embedded LPS FieldData check
  const meshExpRes = await (
    await proj.exports.mesh({
      mesh: meshARes.output.mesh,
      idempotencyKey: `${caseKey}-exp-mesh`,
    })
  ).waitForResult()
  expect(hasLeakedPathInJson(meshExpRes.output)).toBe(false)
  const vtpEntry = meshExpRes.output.files.find((f) =>
    f.fileName.endsWith(".vtp"),
  )!
  const vtpAsset = await sdk.assets.read(vtpEntry.asset.assetId)
  expect(sha256Hex(vtpAsset.bytes)).toBe(vtpEntry.asset.sha256)
  const vtpText = Buffer.from(vtpAsset.bytes).toString("utf8")
  const meshExportVtpVerified =
    vtpText.includes("VTKFile") &&
    vtpText.includes("ms_coordinate_system") &&
    vtpText.includes("ms_algorithm_id")
  expect(meshExportVtpVerified).toBe(true)

  return {
    caseKey,
    importKind: importSpec.kind,
    dimensionsXYZ: volumeGrid.dimensionsXYZ,
    spacingXYZ: spacing,
    frameId,
    discoveredSegmentLabels: inspected.segments.map((s) => s.label),
    primarySegmentId: primarySeg.segmentId,
    secondarySegmentId: secondarySeg.segmentId,
    editChangedVoxels,
    undoRestoredExactDigest,
    redoRestoredExactDigest,
    primaryVolumeMl: volOrigPrimary.volumeMl,
    secondaryVolumeMl: volOrigSecondary.volumeMl,
    formalMeshTrianglesA: meshAInspect.triangleCount,
    formalMeshTrianglesB: meshBInspect.triangleCount,
    pointDistanceMm: ptDistRes.output.distanceMm,
    surfaceDistanceMm: surfDistInsp.distanceMm,
    componentsCount6: comp6.output.components.length,
    componentsCount26: comp26.output.components.length,
    booleanUnionVoxels: nUnion,
    booleanIntersectVoxels: nInter,
    booleanSubtractABVoxels: nSubAB,
    booleanSubtractBAVoxels: nSubBA,
    splitPositiveVoxels: splitRes.output.positive.voxelCount,
    splitNegativeVoxels: splitRes.output.negative.voxelCount,
    splitUnionExactShaMatch,
    splitIntersectZero,
    resampleTargetDimensionsXYZ: targetGrid.dimensionsXYZ,
    resamplePrimaryOrigMl: volOrigPrimary.volumeMl,
    resamplePrimaryResampledMl: resampledPrimaryVol.volumeMl,
    resamplePrimaryVolumeDriftPct,
    resamplePrimaryRoundTripDice,
    resamplePrimaryRoundTripXorVoxels,
    niftiExportRoundTripXorVoxels,
    segExportRoundTripXorVoxels,
    segExportUnsupportedReason,
    meshExportVtpVerified,
    cliParityVerified: true,
  }
}

describe("MS-53 Multi-Organ Generalization Parity (Zero Organ-Specific Code Paths)", () => {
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
    "runs the exact same 9-stage public SDK/CLI workflow across distinct organs (Liver DICOM, Lung DICOM, and RAS-flipped Spleen/Kidney NIfTI) with zero hardcoded labels or slice-count assumptions",
    { timeout: 180_000 },
    async () => {
      const fixtureRoot = makeTempDir("ms53-fix-")
      const wsDir = makeTempDir("ms53-ws-")
      const scratchOut = makeTempDir("ms53-out-")

      const fixtures = synthesizeDualOrganFixtures(fixtureRoot)

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms53-parity",
        hostName: "ms53-parity-host",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [fixtureRoot, scratchOut],
        initialCredentials: [
          {
            principal: {
              actorId: "researcher-ms53",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms53-parity"],
              allowedProjects: ["proj-organ-1", "proj-organ-2", "proj-organ-3"],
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
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned workspace service.")
      runningServices.push(svc)

      const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms53-parity").store
      store.createProject({ projectId: "proj-organ-1", name: "Organ 1 Liver Baseline" })
      store.createProject({ projectId: "proj-organ-2", name: "Organ 2 Lung Thorax" })
      store.createProject({ projectId: "proj-organ-3", name: "Organ 3 Spleen Kidney NIfTI" })

      const token = svc.issuedCredentials[0].token
      const sdk = createClient({
        baseUrl: svc.baseUrl,
        token,
        workspaceId: "ws-ms53-parity",
      })

      const runCase = async (
        projectId: string,
        caseKey: string,
        importSpec: ImportSpec,
        targetResampleSpacingMm: [number, number, number],
      ) =>
        runGenericOrganWorkflow({
          caseKey,
          importSpec,
          targetResampleSpacingMm,
          proj: sdk.projects.open(projectId),
          sdk,
          cliEnv: {
            MS_SERVICE_URL: svc.baseUrl,
            MS_TOKEN: token,
            MS_WORKSPACE_ID: "ws-ms53-parity",
            MS_PROJECT_ID: projectId,
          },
          scratchOutDir: scratchOut,
        })

      const res1 = await runCase(
        "proj-organ-1",
        "organ1-liver",
        { kind: "dicom", ...fixtures.case1Dicom },
        [1.35, 1.35, 2.2],
      )
      const res2 = await runCase(
        "proj-organ-2",
        "organ2-lung",
        { kind: "dicom", ...fixtures.case2Dicom },
        [1.75, 1.75, 3.5],
      )
      const res3 = await runCase(
        "proj-organ-3",
        "organ3-spleen-nifti",
        { kind: "nifti", ...fixtures.case3Nifti },
        [1.85, 1.85, 2.8],
      )

      // Prove distinct grids, slice counts, and zero liver-label overlap between organs
      expect(res1.dimensionsXYZ).toEqual([18, 16, 10])
      expect(res2.dimensionsXYZ).toEqual([22, 18, 14])
      expect(res3.dimensionsXYZ).toEqual([16, 14, 12])
      expect(res2.discoveredSegmentLabels).toEqual([
        "Lung_Left",
        "Lung_Right",
        "Pulmonary_Nodule",
        "Spinal_Canal",
      ])
      expect(res3.discoveredSegmentLabels).toEqual(["Spleen", "Kidney_Left"])

      // Disjoint structures in Case 3 (Spleen vs Kidney_Left) yield strictly positive surface distance
      expect(res3.surfaceDistanceMm).toBeGreaterThan(0)
      expect(res3.segExportUnsupportedReason).toBe("MISSING_DICOM_SOURCE_REFERENCE")

      // Both DICOM organs achieved 0-XOR round-trip across NIfTI AND DICOM SEG, plus exact split conservation
      for (const r of [res1, res2]) {
        expect(r.splitUnionExactShaMatch).toBe(true)
        expect(r.splitIntersectZero).toBe(true)
        expect(r.niftiExportRoundTripXorVoxels).toBe(0)
        expect(r.segExportRoundTripXorVoxels).toBe(0)
        expect(r.meshExportVtpVerified).toBe(true)
        expect(r.componentsCount6).toBeGreaterThanOrEqual(2)
        expect(r.resamplePrimaryRoundTripXorVoxels).toBeGreaterThan(0)
        expect(r.resamplePrimaryRoundTripDice).toBeGreaterThan(0.6)
      }
      expect(res3.niftiExportRoundTripXorVoxels).toBe(0)
      expect(res3.splitUnionExactShaMatch).toBe(true)
      expect(res3.splitIntersectZero).toBe(true)
    },
  )
})

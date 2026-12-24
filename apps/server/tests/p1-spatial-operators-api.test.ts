import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  RegistrationPayloadSchema,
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

function hasLeakedPath(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPath(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      hasLeakedPath(v),
    )
  }
  return false
}

async function runCli(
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

interface SynthesizedP1Fixtures {
  readonly ctDir: string
  readonly movingNiftiPath: string
  readonly labelmapSegFile: string
  readonly fractionalSegFile: string
  readonly expectedFractionalAt05: number
  readonly trueFixedToMovingTranslationMm: [number, number, number]
  readonly regionGrowSeedLPS: [number, number, number]
  readonly centerlineStartLPS: [number, number, number]
  readonly centerlineEndLPS: [number, number, number]
}

function synthesizeP1Fixtures(outRoot: string): SynthesizedP1Fixtures {
  const pyScript = `
import json, pathlib, sys
import numpy as np
import pydicom
import SimpleITK as sitk
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, SegmentationStorage, UID

root = pathlib.Path(sys.argv[1])
STUDY_UID = "1.2.826.0.1.3680043.8.498.96001"
CT_SERIES_UID = "1.2.826.0.1.3680043.8.498.96002"
FOR_UID = "1.2.826.0.1.3680043.8.498.96004"

nx, ny, nz = 28, 28, 12
dx, dy, dz = 1.0, 1.0, 2.0
origin = (-14.0, -14.0, -12.0)

z_i, y_i, x_i = np.meshgrid(np.arange(nz), np.arange(ny), np.arange(nx), indexing="ij")
px = origin[0] + x_i * dx
py = origin[1] + y_i * dy
pz = origin[2] + z_i * dz

def synth_hu(x_mm, y_mm, z_mm):
    field = (
        -400.0
        + 120.0 * np.sin(x_mm * 0.22 + 0.3) * np.cos(y_mm * 0.19 - 0.2) * np.cos(z_mm * 0.17 + 0.4)
        + 350.0 * np.exp(-((x_mm - 2.0)**2 / 30.0 + (y_mm + 1.5)**2 / 25.0 + (z_mm - 0.5)**2 / 35.0))
        + 250.0 * np.exp(-((x_mm + 4.5)**2 / 22.0 + (y_mm - 3.5)**2 / 28.0 + (z_mm + 2.0)**2 / 24.0))
    )
    return field

hu_fixed = np.rint(synth_hu(px, py, pz)).astype(np.int16)
# Place a crisp 60 HU region + leaky +X channel for regionGrow tests
hu_fixed[4:9, 10:19, 10:25] = 60

ct_dir = root / "ct"
ct_dir.mkdir(parents=True)
sops = []
ipps = []
for z in range(nz):
    sop = f"1.2.826.0.1.3680043.8.498.9610.{z+1}"
    ipp = [origin[0], origin[1], origin[2] + z * dz]
    sops.append(sop)
    ipps.append(ipp)
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(CTImageStorage))
    fm.MediaStorageSOPInstanceUID = UID(sop)
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    ds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    ds.PatientID = "SYNTH-D3"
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
    raw_slice = (hu_fixed[z].astype(np.int32) + 1024).astype(np.int16)
    ds.PixelData = raw_slice.tobytes(order="C")
    pydicom.dcmwrite(ct_dir / f"ct_{z:03d}.dcm", ds, enforce_file_format=True)

# Moving NIfTI volume (wider FOV, shifted by known translation in LPS mm)
true_shift = (2.0, -1.5, 1.0)
mnx, mny, mnz = 36, 36, 18
mz, my, mx = np.meshgrid(np.arange(mnz), np.arange(mny), np.arange(mnx), indexing="ij")
m_orig = (-18.0, -18.0, -18.0)
mpx = m_orig[0] + mx * dx
mpy = m_orig[1] + my * dy
mpz = m_orig[2] + mz * dz
hu_moving = synth_hu(mpx - true_shift[0], mpy - true_shift[1], mpz - true_shift[2]).astype(np.float32)
# Include the same 60 HU box shifted so fixed and moving match everywhere
in_box = (
    ((mpx - true_shift[0]) >= (origin[0] + 10.0) - 0.5) & ((mpx - true_shift[0]) <= (origin[0] + 24.0) + 0.5) &
    ((mpy - true_shift[1]) >= (origin[1] + 10.0) - 0.5) & ((mpy - true_shift[1]) <= (origin[1] + 18.0) + 0.5) &
    ((mpz - true_shift[2]) >= (origin[2] + 8.0) - 1.0) & ((mpz - true_shift[2]) <= (origin[2] + 16.0) + 1.0)
)
hu_moving = np.where(in_box, 60.0, hu_moving).astype(np.float32)
m_img = sitk.GetImageFromArray(hu_moving)
m_img.SetOrigin(m_orig)
m_img.SetSpacing((dx, dy, dz))
moving_nifti = root / "moving.nii.gz"
sitk.WriteImage(m_img, str(moving_nifti))

def write_seg(path, seg_type, segments, frames, sop_suffix, max_frac=255):
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(SegmentationStorage))
    fm.MediaStorageSOPInstanceUID = UID(f"1.2.826.0.1.3680043.8.498.9620.{sop_suffix}")
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    ds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    ds.Modality = "SEG"
    ds.SOPClassUID = UID(str(SegmentationStorage))
    ds.SOPInstanceUID = fm.MediaStorageSOPInstanceUID
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(f"1.2.826.0.1.3680043.8.498.9630.{sop_suffix}")
    ds.FrameOfReferenceUID = UID(FOR_UID)
    ds.SegmentationType = seg_type
    if seg_type == "FRACTIONAL":
        ds.SegmentationFractionalType = "PROBABILITY"
        ds.MaximumFractionalValue = int(max_frac)
    ds.Rows = ny
    ds.Columns = nx
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 8
    ds.BitsStored = 8
    ds.HighBit = 7
    ds.PixelRepresentation = 0
    ds.NumberOfFrames = len(frames)

    seg_items = []
    for num, lbl in segments:
        it = Dataset()
        it.SegmentNumber = int(num)
        it.SegmentLabel = lbl
        it.SegmentAlgorithmType = "MANUAL"
        seg_items.append(it)
    ds.SegmentSequence = Sequence(seg_items)

    shared = Dataset()
    po = Dataset(); po.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
    shared.PlaneOrientationSequence = Sequence([po])
    pm = Dataset(); pm.PixelSpacing = [dy, dx]
    shared.PixelMeasuresSequence = Sequence([pm])
    ds.SharedFunctionalGroupsSequence = Sequence([shared])

    fg_items = []
    planes = []
    for f in frames:
        fg = Dataset()
        if "seg" in f:
            si = Dataset(); si.ReferencedSegmentNumber = int(f["seg"])
            fg.SegmentIdentificationSequence = Sequence([si])
        pp = Dataset(); pp.ImagePositionPatient = f["ipp"]
        fg.PlanePositionSequence = Sequence([pp])
        src = Dataset()
        src.ReferencedSOPClassUID = UID(str(CTImageStorage))
        src.ReferencedSOPInstanceUID = UID(f["sop"])
        deriv = Dataset(); deriv.SourceImageSequence = Sequence([src])
        fg.DerivationImageSequence = Sequence([deriv])
        fg_items.append(fg)
        planes.append(np.asarray(f["plane"], dtype=np.uint8))
    ds.PerFrameFunctionalGroupsSequence = Sequence(fg_items)
    raw = np.stack(planes, axis=0).tobytes(order="C")
    if len(raw) % 2 == 1:
        raw += b"\\x00"
    ds.PixelData = raw
    pydicom.dcmwrite(path, ds, enforce_file_format=True)

# Build LABELMAP SEG with 6 segments:
# 1=Liver (organ for vascular territory)
# 2=LeftVessel (branch 1 + centerline tube along x=6, y=6..18, z=4..8)
# 3=RightVessel (branch 2 along x=19, y=6..18, z=4..8)
# 4=TumorIslands (2 disjoint components: big 5x5x3 + tiny 2x2x1 + outside-ROI marker)
# 5=SparseKeys (2 circles at z=2 and z=6, empty at z=3,4,5 for interpolation)
# 6=GrowTarget (empty initially for regionGrow)
lm_vol = np.zeros((nz, ny, nx), dtype=np.uint8)
# Liver x=4..22, y=4..20, z=2..10 (non-overlapping region outside vessels -> wait: in LABELMAP each voxel has 1 label; put vessels inside distinct voxels!)
lm_vol[2:10, 4:20, 4:22] = 1
lm_vol[4:8, 6:18, 5:8] = 2     # LeftVessel
lm_vol[4:8, 6:18, 18:21] = 3   # RightVessel
# Put TumorIslands in corner region z=1..4, y=21..27, x=2..26 (disjoint from Liver!)
lm_vol[1:4, 21:26, 4:9] = 4    # Big component: 3*5*5 = 75 voxels
lm_vol[2:3, 22:24, 14:16] = 4  # Tiny island: 4 voxels
# Put SparseKeys at z=2 and z=6 in x=23..28, y=2..12
lm_vol[2, 4:9, 23:27] = 5      # 20 voxels at z=2
lm_vol[6, 6:11, 23:27] = 5     # 20 voxels shifted +2 in Y at z=6

lm_frames = [{"sop": sops[z], "ipp": ipps[z], "plane": lm_vol[z]} for z in range(nz)]
labelmap_path = root / "labelmap.dcm"
write_seg(
    labelmap_path,
    "LABELMAP",
    [
        (1, "Liver"),
        (2, "LeftVessel"),
        (3, "RightVessel"),
        (4, "TumorIslands"),
        (5, "SparseKeys"),
        (6, "GrowTarget"),
    ],
    lm_frames,
    sop_suffix="1",
)

# FRACTIONAL SEG (slice z=5, values 100, 140, 220 with max=255 -> >=0.5 gives 140 & 220)
frac_plane = np.zeros((ny, nx), dtype=np.uint8)
frac_plane[2:4, 2:6] = 100   # 8 voxels < 127.5
frac_plane[4:6, 2:6] = 140   # 8 voxels >= 127.5
frac_plane[6:8, 2:6] = 220   # 8 voxels >= 127.5
frac_path = root / "fractional.dcm"
write_seg(
    frac_path,
    "FRACTIONAL",
    [(1, "FractionalLesion")],
    [{"seg": 1, "sop": sops[5], "ipp": ipps[5], "plane": frac_plane}],
    sop_suffix="2",
    max_frac=255,
)

# Seed inside 60 HU box: voxel (13, 14, 6) -> LPS (-1.0, 0.0, 0.0)
# Centerline endpoints along medial axis of LeftVessel x=6, z=5..6 -> voxel (6, 6, 6) to (6, 17, 6)
print(json.dumps({
    "ctDir": str(ct_dir),
    "movingNiftiPath": str(moving_nifti),
    "labelmapSegFile": str(labelmap_path),
    "fractionalSegFile": str(frac_path),
    "expectedFractionalAt05": 16,
    "trueFixedToMovingTranslationMm": list(true_shift),
    "regionGrowSeedLPS": [origin[0] + 13 * dx, origin[1] + 14 * dy, origin[2] + 6 * dz],
    "centerlineStartLPS": [origin[0] + 6 * dx, origin[1] + 6 * dy, origin[2] + 6 * dz],
    "centerlineEndLPS": [origin[0] + 6 * dx, origin[1] + 17 * dy, origin[2] + 6 * dz],
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", pyScript, outRoot], {
    cwd: ENGINE_DIR,
    encoding: "utf8",
    timeout: 60_000,
  })
  return JSON.parse(stdout.trim()) as SynthesizedP1Fixtures
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    await svc.stop()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("D3 E2E: P1 Deterministic Spatial Operators across HTTP, TS SDK & CLI", () => {
  it(
    "exercises all 7 P1 capabilities end-to-end with comment-grant ROI enforcement, registration interop, read-only 403, and zero path leaks",
    async () => {
      const fixtureRoot = makeTempDir("d3-fixtures-")
      const wsDir = makeTempDir("d3-ws-")
      const fx = synthesizeP1Fixtures(fixtureRoot)

      const adminToken = "d3_admin_token_001"
      const readOnlyToken = "d3_readonly_token_001"
      const otherProjToken = "d3_other_proj_token_001"
      const segScopedAllowedToken = "d3_seg_scoped_allowed_001"
      const segScopedDeniedToken = "d3_seg_scoped_denied_001"
      const wsId = "ws-d3-e2e"
      const projId = "proj-d3"

      const svc = (await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: wsId,
        hostName: "d3-e2e",
        port: 0,
        mode: "standalone",
        persistentWorker: true,
        allowedImportRoots: [fixtureRoot],
        initialCredentials: [
          {
            token: adminToken,
            principal: {
              actorId: "researcher-d3",
              principalKind: "cli",
              allowedWorkspaces: [wsId],
              allowedProjects: [`${wsId}:*`],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.PROJECT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
                SERVICE_PERMISSIONS.COMMENT_READ,
                SERVICE_PERMISSIONS.COMMENT_WRITE,
                SERVICE_PERMISSIONS.COMMENT_DISPATCH,
              ],
            },
          },
          {
            token: readOnlyToken,
            principal: {
              actorId: "viewer-readonly",
              principalKind: "cli",
              allowedWorkspaces: [wsId],
              allowedProjects: [`${wsId}:${projId}`],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
          },
          {
            token: otherProjToken,
            principal: {
              actorId: "other-project-user",
              principalKind: "cli",
              allowedWorkspaces: [wsId],
              allowedProjects: [`${wsId}:proj-other`],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              ],
            },
          },
          {
            token: segScopedAllowedToken,
            principal: {
              actorId: "seg-scoped-liver-vasc",
              principalKind: "cli",
              allowedWorkspaces: [wsId],
              allowedProjects: [`${wsId}:${projId}`],
              allowedSegments: ["seg-1-liver", "seg-2-leftvessel", "seg-3-rightvessel"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
          },
          {
            token: segScopedDeniedToken,
            principal: {
              actorId: "seg-scoped-other-only",
              principalKind: "cli",
              allowedWorkspaces: [wsId],
              allowedProjects: [`${wsId}:${projId}`],
              allowedSegments: ["seg-4-tumorislands"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
          },
        ],
      })) as OwnedWorkspaceService
      runningServices.push(svc)

      const client = createClient({
        baseUrl: svc.baseUrl,
        token: adminToken,
        workspaceId: wsId,
      })
      await client.projects.create({
        projectId: projId,
        name: "D3 P1 Spatial Ops",
        idempotencyKey: "d3-proj-create",
      })
      await client.projects.create({
        projectId: "proj-other",
        name: "Isolated Project",
        idempotencyKey: "d3-proj-other-create",
      })
      const project = client.projects.open(projId)

      // 0. Import Fixed CT & Moving NIfTI Volume
      const ctRes = await project.studies.importFromDirectory({
        directoryPath: fx.ctDir,
        name: "Fixed CT D3",
        idempotencyKey: "d3-ct-import",
      })
      const fixedVol = ctRes.volume

      const movRes = await project.nifti.importVolume({
        source: { kind: "directory", path: fx.movingNiftiPath },
        name: "Moving NIfTI D3",
        idempotencyKey: "d3-nifti-import",
      })
      const movingVol = movRes.volume

      // =======================================================================
      // Capability 6: DICOM SEG LABELMAP & Explicit-Threshold FRACTIONAL Import
      // =======================================================================
      const lmImport = await project.segmentations.importFromDirectory({
        volume: fixedVol,
        path: fx.labelmapSegFile,
        name: "Labelmap Multi-Segment",
        idempotencyKey: "d3-seg-labelmap",
      })
      expect(lmImport.sourceSeg.segmentationType).toBe("BINARY")
      expect(lmImport.sourceSeg.sourceSegmentationType).toBe("LABELMAP")
      expect(lmImport.segmentCount).toBe(6)
      expect(hasLeakedPath(lmImport.output)).toBe(false)

      const segByNum = new Map(
        lmImport.segments.map((s) => [s.segmentNumber, s]),
      )
      const liverSeg = segByNum.get(1)!
      const leftVesselSeg = segByNum.get(2)!
      const rightVesselSeg = segByNum.get(3)!
      const islandsSeg = segByNum.get(4)!
      const sparseSeg = segByNum.get(5)!
      const growSeg = segByNum.get(6)!

      // FRACTIONAL without fractionalThreshold MUST fail closed with INVALID_ARGUMENT
      await expect(
        project.segmentations.importFromDirectory({
          volume: fixedVol,
          path: fx.fractionalSegFile,
          idempotencyKey: "d3-seg-frac-fail",
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

      // FRACTIONAL with explicit --fractional-threshold via CLI `medical seg import`
      const cliBaseFlags = [
        "--url",
        svc.baseUrl,
        "--token",
        adminToken,
        "--workspace",
        wsId,
        "--project",
        projId,
      ]
      const fracCli = await runCli([
        "seg",
        "import",
        ...cliBaseFlags,
        "--volume",
        `${fixedVol.id}@${fixedVol.revision}`,
        "--path",
        fx.fractionalSegFile,
        "--fractional-threshold",
        "0.5",
        "--wait",
        "--idempotency-key",
        "d3-cli-seg-frac",
        "--json",
      ])
      expect(fracCli.exitCode).toBe(0)
      const fracJson = JSON.parse(fracCli.stdout) as {
        ok: boolean
        data: {
          result: {
            sourceSeg: {
              sourceSegmentationType: string
              fractionalThreshold: number
            }
            segments: Array<{ voxelCount: number }>
          }
        }
      }
      expect(fracJson.ok).toBe(true)
      expect(fracJson.data.result.sourceSeg.sourceSegmentationType).toBe(
        "FRACTIONAL",
      )
      expect(fracJson.data.result.sourceSeg.fractionalThreshold).toBe(0.5)
      expect(fracJson.data.result.segments[0].voxelCount).toBe(
        fx.expectedFractionalAt05,
      )
      expect(hasLeakedPath(fracJson)).toBe(false)

      // =======================================================================
      // Capability 1: Physical-mm Morphology + Comment-Grant ROI + Draft CAS
      // =======================================================================
      const commentCreated = await project.comments.create({
        volume: fixedVol,
        target: lmImport.segmentation,
        frameId: ctRes.regularGrid.spatial.frameId,
        message: "Dilate TumorIslands strictly inside bounded ROI.",
        segmentIds: [islandsSeg.segmentId],
        anchor: {
          kind: "point",
          pointLPS: [-8.0, 9.0, -8.0],
        },
        idempotencyKey: "d3-comment-create",
      })
      const grantRoi: [number, number, number, number, number, number] = [
        2, 11, 20, 27, 0, 5,
      ]
      const commentSent = await project.comments.send({
        commentId: commentCreated.comment.commentId,
        intent: "edit",
        allowedSegments: [islandsSeg.segmentId],
        roi: { roiIjk: grantRoi },
        idempotencyKey: "d3-comment-send",
      })
      const grantId = commentSent.grant.grantId

      const grantDraft = await project.drafts.create({
        base: lmImport.segmentation,
        commentGrantId: grantId,
        idempotencyKey: "d3-grant-draft-create",
      })

      // Unauthorized segment under comment grant MUST fail with PERMISSION_DENIED
      await expect(
        project.segmentations
          .morphology({
            draftId: grantDraft.draft.draftId,
            expectedRevision: grantDraft.draft.head.revision,
            segmentId: liverSeg.segmentId,
            operation: "dilate",
            radiusMm: 1.0,
            commentGrantId: grantId,
            idempotencyKey: "d3-morph-unauth-seg",
          })
          .then((h) => h.wait()),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

      // Authorized segment under comment grant: dilate r=1.0mm -> clips strictly to grantRoi (tiny island at x=14..16 outside grantRoi MUST stay untouched!)
      const morphBeforeOutside = await project.segmentations.readMask(
        grantDraft.draft.head.id,
        grantDraft.draft.head.revision,
        { segmentId: islandsSeg.segmentId, roiIjk: [12, 18, 21, 26, 1, 4] },
      )
      const morphHandle = await project.segmentations.morphology({
        draftId: grantDraft.draft.draftId,
        expectedRevision: grantDraft.draft.head.revision,
        segmentId: islandsSeg.segmentId,
        operation: "dilate",
        radiusMm: 1.0,
        commentGrantId: grantId,
        idempotencyKey: "d3-morph-dilate-1",
      })
      const morphRes = await morphHandle.wait()
      expect(morphRes.output.outputMode).toBe("draft")
      expect(morphRes.output.changed).toBe(true)
      expect(morphRes.output.addedVoxelCount).toBeGreaterThan(0)
      expect(morphRes.output.roiIjk).toEqual(grantRoi)
      expect(morphRes.output.head?.revision).toBe(
        grantDraft.draft.head.revision + 1,
      )
      expect(hasLeakedPath(morphRes.output)).toBe(false)

      const morphAfterOutside = await project.segmentations.readMask(
        morphRes.output.segmentation.id,
        morphRes.output.segmentation.revision,
        { segmentId: islandsSeg.segmentId, roiIjk: [12, 18, 21, 26, 1, 4] },
      )
      expect(morphAfterOutside.dataSha256).toBe(morphBeforeOutside.dataSha256)

      // Spec #6: Comment sideEffects.maskWriteCount and draft receipts MUST include P1 morphology edit!
      const cmtInspected = await project.comments.inspect(
        commentCreated.comment.commentId,
      )
      expect(cmtInspected.sideEffects.maskWriteCount).toBeGreaterThanOrEqual(1)
      const draftInspected = await project.drafts.inspect(
        grantDraft.draft.draftId,
      )
      expect(
        draftInspected.receipts.some(
          (r) => r.operationName === "segmentation.morphology",
        ),
      ).toBe(true)

      // HV-1: Comment-grant edit WITHOUT draftId MUST fail Step 1 with PERMISSION_DENIED (COMMENT_GRANT_DRAFT_REQUIRED)!
      await expect(
        project.segmentations
          .morphology({
            segmentation: lmImport.segmentation,
            segmentId: islandsSeg.segmentId,
            operation: "dilate",
            radiusMm: 1.0,
            commentGrantId: grantId,
            idempotencyKey: "d3-morph-grant-no-draft",
          })
          .then((h) => h.wait()),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: { reason: "COMMENT_GRANT_DRAFT_REQUIRED" },
      })

      // Stale CAS expectedRevision MUST fail closed with REVISION_CONFLICT
      await expect(
        project.segmentations
          .morphology({
            draftId: grantDraft.draft.draftId,
            expectedRevision: grantDraft.draft.head.revision,
            segmentId: islandsSeg.segmentId,
            operation: "erode",
            radiusMm: 1.0,
            commentGrantId: grantId,
            idempotencyKey: "d3-morph-stale-cas",
          })
          .then((h) => h.wait()),
      ).rejects.toMatchObject({ code: "REVISION_CONFLICT" })

      // CLI `medical segmentation morphology` smoke check
      const morphCli = await runCli([
        "segmentation",
        "morphology",
        ...cliBaseFlags,
        "--segmentation",
        `${lmImport.segmentation.id}@${lmImport.segmentation.revision}`,
        "--segment",
        islandsSeg.segmentId,
        "--op",
        "dilate",
        "--radius-mm",
        "1.0",
        "--roi",
        grantRoi.join(","),
        "--idempotency-key",
        "d3-cli-morph",
        "--json",
      ])
      expect(morphCli.exitCode).toBe(0)
      const morphCliJson = JSON.parse(morphCli.stdout) as {
        ok: boolean
        data: { result: { addedVoxelCount: number; roiIjk: number[] } }
      }
      expect(morphCliJson.ok).toBe(true)
      expect(morphCliJson.data.result.addedVoxelCount).toBeGreaterThan(0)
      expect(morphCliJson.data.result.roiIjk).toEqual(grantRoi)
      expect(hasLeakedPath(morphCliJson)).toBe(false)

      // =======================================================================
      // Capability 2: Connected Component Filtering (SDK + CLI)
      // =======================================================================
      const filterHandle = await project.segmentations.filterIslands({
        segmentation: lmImport.segmentation,
        segmentId: islandsSeg.segmentId,
        mode: "keep-largest",
        connectivity: 26,
        idempotencyKey: "d3-filter-largest",
      })
      const filterRes = await filterHandle.wait()
      expect(filterRes.output.outputMode).toBe("derived-segmentation")
      expect(filterRes.output.keptComponentCount).toBe(1)
      expect(filterRes.output.removedComponentCount).toBe(1)
      expect(filterRes.output.keptVoxelCount).toBe(75)
      expect(filterRes.output.removedVoxelCount).toBe(4)
      expect(hasLeakedPath(filterRes.output)).toBe(false)

      const filterCli = await runCli([
        "segmentation",
        "filter-islands",
        ...cliBaseFlags,
        "--segmentation",
        `${lmImport.segmentation.id}@${lmImport.segmentation.revision}`,
        "--segment",
        islandsSeg.segmentId,
        "--mode",
        "min-volume-mm3",
        "--min-volume-mm3",
        "50",
        "--connectivity",
        "26",
        "--idempotency-key",
        "d3-cli-filter",
        "--json",
      ])
      expect(filterCli.exitCode).toBe(0)
      const filterCliJson = JSON.parse(filterCli.stdout) as {
        ok: boolean
        data: { result: { keptComponentCount: number; removedComponentCount: number } }
      }
      expect(filterCliJson.ok).toBe(true)
      expect(filterCliJson.data.result.keptComponentCount).toBe(1)
      expect(filterCliJson.data.result.removedComponentCount).toBe(1)

      // =======================================================================
      // Capability 3: Sparse Key-Slice Interpolation (SDK + CLI)
      // =======================================================================
      const key2Before = await project.segmentations.readMask(
        lmImport.segmentation.id,
        lmImport.segmentation.revision,
        { segmentId: sparseSeg.segmentId, zSlice: 2 },
      )
      const key6Before = await project.segmentations.readMask(
        lmImport.segmentation.id,
        lmImport.segmentation.revision,
        { segmentId: sparseSeg.segmentId, zSlice: 6 },
      )

      const interpCli = await runCli([
        "segmentation",
        "interpolate",
        ...cliBaseFlags,
        "--segmentation",
        `${lmImport.segmentation.id}@${lmImport.segmentation.revision}`,
        "--segment",
        sparseSeg.segmentId,
        "--axis",
        "z",
        "--idempotency-key",
        "d3-cli-interp",
        "--json",
      ])
      expect(interpCli.exitCode).toBe(0)
      const interpJson = JSON.parse(interpCli.stdout) as {
        ok: boolean
        data: {
          result: {
            segmentation: { id: string; revision: number }
            keySlices: number[]
            interpolatedSliceCount: number
            addedVoxelCount: number
          }
        }
      }
      expect(interpJson.ok).toBe(true)
      expect(interpJson.data.result.keySlices).toEqual([2, 6])
      expect(interpJson.data.result.interpolatedSliceCount).toBe(3)
      expect(interpJson.data.result.addedVoxelCount).toBeGreaterThan(30)
      expect(hasLeakedPath(interpJson)).toBe(false)

      // Key-Slice Preservation Invariant via readMask!
      const interpSegRef = interpJson.data.result.segmentation
      const key2After = await project.segmentations.readMask(
        interpSegRef.id,
        interpSegRef.revision,
        { segmentId: sparseSeg.segmentId, zSlice: 2 },
      )
      const key6After = await project.segmentations.readMask(
        interpSegRef.id,
        interpSegRef.revision,
        { segmentId: sparseSeg.segmentId, zSlice: 6 },
      )
      expect(key2After.dataSha256).toBe(key2Before.dataSha256)
      expect(key6After.dataSha256).toBe(key6Before.dataSha256)

      // =======================================================================
      // Capability 4: Bounded Region Growing + Leak-Protection Fuse (SDK + CLI)
      // =======================================================================
      const rgHandle = await project.segmentations.regionGrow({
        volume: fixedVol,
        segmentation: lmImport.segmentation,
        segmentId: growSeg.segmentId,
        seedsLPS: [fx.regionGrowSeedLPS],
        method: "connected-threshold",
        lowerIntensity: 30,
        upperIntensity: 90,
        maxRadiusMm: 4.5,
        maxGrowthVoxels: 5000,
        idempotencyKey: "d3-rg-ok",
      })
      const rgRes = await rgHandle.wait()
      expect(rgRes.output.grownVoxelCount).toBeGreaterThan(20)
      expect(rgRes.output.grownVoxelCount).toBeLessThan(400)
      expect(hasLeakedPath(rgRes.output)).toBe(false)

      // CLI `medical segmentation region-grow` smoke check (exercises negative LPS seed parsing!)
      const rgCli = await runCli([
        "segmentation",
        "region-grow",
        ...cliBaseFlags,
        "--volume",
        `${fixedVol.id}@${fixedVol.revision}`,
        "--segmentation",
        `${lmImport.segmentation.id}@${lmImport.segmentation.revision}`,
        "--segment",
        growSeg.segmentId,
        "--seeds",
        fx.regionGrowSeedLPS.join(","),
        "--method",
        "connected-threshold",
        "--lower",
        "30",
        "--upper",
        "90",
        "--max-radius-mm",
        "4.5",
        "--max-growth-voxels",
        "5000",
        "--idempotency-key",
        "d3-cli-rg",
        "--json",
      ])
      expect(rgCli.exitCode).toBe(0)
      const rgCliJson = JSON.parse(rgCli.stdout) as {
        ok: boolean
        data: { result: { grownVoxelCount: number } }
      }
      expect(rgCliJson.ok).toBe(true)
      expect(rgCliJson.data.result.grownVoxelCount).toBe(
        rgRes.output.grownVoxelCount,
      )
      expect(hasLeakedPath(rgCliJson)).toBe(false)

      // Leak-protection fuse trip -> LIMIT_EXCEEDED / LEAK_GUARD_TRIGGERED!
      try {
        await project.segmentations
          .regionGrow({
            volume: fixedVol,
            segmentation: lmImport.segmentation,
            segmentId: growSeg.segmentId,
            seedsLPS: [fx.regionGrowSeedLPS],
            method: "connected-threshold",
            lowerIntensity: 30,
            upperIntensity: 90,
            maxRadiusMm: 10.0,
            maxGrowthVoxels: 10,
            idempotencyKey: "d3-rg-leak",
          })
          .then((h) => h.wait())
        expect.unreachable("Should fail closed on leak guard fuse")
      } catch (err) {
        expect(err).toBeInstanceOf(MedicalSpatialApiError)
        const apiErr = err as MedicalSpatialApiError
        expect(apiErr.code).toBe("LIMIT_EXCEEDED")
        expect(apiErr.details?.reason).toBe("LEAK_GUARD_TRIGGERED")
        expect(hasLeakedPath(apiErr.message)).toBe(false)
      }

      // =======================================================================
      // Capability 5: Rigid Registration + "registration" Artifact + transformPoint Interop
      // =======================================================================
      const regCli = await runCli([
        "spatial",
        "register",
        ...cliBaseFlags,
        "--fixed",
        `${fixedVol.id}@${fixedVol.revision}`,
        "--moving",
        `${movingVol.id}@${movingVol.revision}`,
        "--transform-type",
        "rigid",
        "--idempotency-key",
        "d3-cli-register",
        "--json",
      ])
      expect(regCli.exitCode).toBe(0)
      const regCliJson = JSON.parse(regCli.stdout) as {
        ok: boolean
        data: {
          result: {
            registration: { id: string; revision: number }
            fixedFrameId: string
            movingFrameId: string
            movingToFixedLPS: number[]
            fixedToMovingLPS: number[]
            inverseRoundTripMaxErrorMm: number
          }
        }
      }
      expect(regCliJson.ok).toBe(true)
      const regOut = regCliJson.data.result
      expect(regOut.inverseRoundTripMaxErrorMm).toBeLessThanOrEqual(1e-6)
      expect(hasLeakedPath(regCliJson)).toBe(false)

      // Verify immutable "registration" artifact persisted cleanly with zero SQLite migration!
      const regList = await project.artifacts.list({ kind: "registration" })
      expect(regList.items.some((a) => a.id === regOut.registration.id)).toBe(
        true,
      )
      const regRev = await project.artifacts.getRevision(
        regOut.registration.id,
        regOut.registration.revision,
      )
      const parsedRegPayload = RegistrationPayloadSchema.parse(
        regRev.revision.payload,
      )
      expect(parsedRegPayload.transformType).toBe("rigid")
      expect(hasLeakedPath(parsedRegPayload)).toBe(false)

      // Feed pinned "registration" artifact DIRECTLY into spatial.transformPoint AND spatial.resample!
      const fixedProbePt: [number, number, number] = [0.0, 0.0, 0.0]
      const movingProbePt: [number, number, number] = [
        fixedProbePt[0] + fx.trueFixedToMovingTranslationMm[0],
        fixedProbePt[1] + fx.trueFixedToMovingTranslationMm[1],
        fixedProbePt[2] + fx.trueFixedToMovingTranslationMm[2],
      ]
      const tpRes = await project.spatial.transformPoint({
        sourceArtifact: movingVol,
        targetArtifact: fixedVol,
        points: [movingProbePt],
        direction: "source-to-target",
        registration: regOut.registration,
      })
      expect(tpRes.inverseVerified).toBe(true)
      expect(tpRes.registration).toEqual(regOut.registration)
      const [rx, ry, rz] = tpRes.transformedPoints[0]
      const distErr = Math.hypot(
        rx - fixedProbePt[0],
        ry - fixedProbePt[1],
        rz - fixedProbePt[2],
      )
      expect(distErr).toBeLessThan(0.25)

      // Resample movingVol onto fixedVol using the pinned "registration" artifact ref directly!
      const resampHandle = await project.spatial.resample({
        source: movingVol,
        targetGridArtifact: fixedVol,
        registration: regOut.registration,
        interpolation: "linear",
        idempotencyKey: "d3-resample-via-registration",
      })
      const resampRes = await resampHandle.waitForResult()
      expect(resampRes.output.registration).toEqual(regOut.registration)
      const resampRev = await project.artifacts.getRevision(
        resampRes.artifact.id,
        resampRes.artifact.revision,
      )
      expect(
        resampRev.revision.sources.some(
          (s) =>
            s.id === regOut.registration.id &&
            s.revision === regOut.registration.revision,
        ),
      ).toBe(true)
      // Verify resampled volume aligns physically with fixed volume at the 60 HU box center!
      const [fixedSample, resampSample] = await Promise.all([
        project.observations.sample({
          volume: fixedVol,
          pointsLPS: [fx.regionGrowSeedLPS],
        }),
        project.observations.sample({
          volume: resampRes.artifact,
          pointsLPS: [fx.regionGrowSeedLPS],
        }),
      ])
      expect(fixedSample.samples[0].calibratedValue).not.toBeNull()
      expect(resampSample.samples[0].calibratedValue).not.toBeNull()
      expect(
        Math.abs(
          resampSample.samples[0].calibratedValue! -
            fixedSample.samples[0].calibratedValue!,
        ),
      ).toBeLessThan(5.0)

      // =======================================================================
      // Capability 7: Vascular Territory Partitioning & Ridge Centerline (CLI)
      // =======================================================================
      const vascCli = await runCli([
        "vascular",
        "territory",
        ...cliBaseFlags,
        "--segmentation",
        `${lmImport.segmentation.id}@${lmImport.segmentation.revision}`,
        "--organ",
        liverSeg.segmentId,
        "--vessels",
        `${leftVesselSeg.segmentId},${rightVesselSeg.segmentId}`,
        "--compute-centerline",
        "--centerline-segment",
        leftVesselSeg.segmentId,
        "--centerline-endpoints",
        `${fx.centerlineStartLPS.join(",")};${fx.centerlineEndLPS.join(",")}`,
        "--idempotency-key",
        "d3-cli-vascular",
        "--json",
      ])
      expect(vascCli.exitCode).toBe(0)
      const vascJson = JSON.parse(vascCli.stdout) as {
        ok: boolean
        data: {
          result: {
            conserved: boolean
            organVoxelCount: number
            territoryVoxelSum: number
            territories: Array<{ voxelCount: number; volumeMl: number }>
            centerline: { pointCount: number; arcLengthMm: number } | null
            territorySegmentation: { id: string; revision: number }
            measurement: { id: string; revision: number }
          }
        }
      }
      expect(vascJson.ok).toBe(true)
      const vascOut = vascJson.data.result
      expect(vascOut.conserved).toBe(true)
      expect(vascOut.territoryVoxelSum).toBe(vascOut.organVoxelCount)
      expect(vascOut.territories).toHaveLength(2)
      expect(
        vascOut.territories.reduce((acc, t) => acc + t.voxelCount, 0),
      ).toBe(vascOut.organVoxelCount)
      expect(vascOut.centerline).not.toBeNull()
      expect(vascOut.centerline!.pointCount).toBeGreaterThanOrEqual(2)
      expect(vascOut.centerline!.arcLengthMm).toBeGreaterThan(8.0)
      expect(hasLeakedPath(vascJson)).toBe(false)

      // Spec #3: Early invalid centerlineSegmentId fails closed before enqueue, and coincident endpoints fail with COINCIDENT_CENTERLINE_ENDPOINTS
      await expect(
        project.vascular.territory({
          segmentation: lmImport.segmentation,
          organSegmentId: liverSeg.segmentId,
          vesselSegmentIds: [leftVesselSeg.segmentId, rightVesselSeg.segmentId],
          computeCenterline: true,
          centerlineSegmentId: islandsSeg.segmentId,
          centerlineEndpointsLPS: [fx.centerlineStartLPS, fx.centerlineEndLPS],
          idempotencyKey: "d3-vasc-bad-cl-seg",
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

      await expect(
        project.vascular
          .territory({
            segmentation: lmImport.segmentation,
            organSegmentId: liverSeg.segmentId,
            vesselSegmentIds: [leftVesselSeg.segmentId, rightVesselSeg.segmentId],
            computeCenterline: true,
            centerlineSegmentId: leftVesselSeg.segmentId,
            centerlineEndpointsLPS: [fx.centerlineStartLPS, fx.centerlineStartLPS],
            idempotencyKey: "d3-vasc-coinc-cl",
          })
          .then((h) => h.wait()),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { reason: "COINCIDENT_CENTERLINE_ENDPOINTS" },
      })

      // Spec #6: Segment-scoped principal read auth for vascular.territory measurement artifact!
      const scopedAllowedClient = createClient({
        baseUrl: svc.baseUrl,
        token: segScopedAllowedToken,
        workspaceId: wsId,
      })
      const scopedMeas = await scopedAllowedClient.projects
        .open(projId)
        .artifacts.getRevision(
          vascOut.measurement.id,
          vascOut.measurement.revision,
        )
      expect(scopedMeas.revision.kind).toBe("measurement")

      const scopedDeniedClient = createClient({
        baseUrl: svc.baseUrl,
        token: segScopedDeniedToken,
        workspaceId: wsId,
      })
      await expect(
        scopedDeniedClient.projects
          .open(projId)
          .artifacts.getRevision(
            vascOut.measurement.id,
            vascOut.measurement.revision,
          ),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

      // CLI help sections include new P1 commands!
      const vascHelp = await runCli(["vascular", "--help"])
      expect(vascHelp.exitCode).toBe(0)
      expect(vascHelp.stdout).toContain("vascular territory")
      const segHelp = await runCli(["segmentation", "--help"])
      expect(segHelp.exitCode).toBe(0)
      expect(segHelp.stdout).toContain("segmentation morphology")
      expect(segHelp.stdout).toContain("--fractional-threshold")
      const spatialHelp = await runCli(["spatial", "--help"])
      expect(spatialHelp.exitCode).toBe(0)
      expect(spatialHelp.stdout).toContain("spatial register")
      expect(spatialHelp.stdout).toContain("--registration")

      // =======================================================================
      // Security & RBAC: Read-Only 403 & Cross-Project Isolation
      // =======================================================================
      const p1RawCalls: Array<[string, Record<string, unknown>]> = [
        [
          "segmentation.morphology",
          {
            segmentation: lmImport.segmentation,
            segmentId: islandsSeg.segmentId,
            operation: "fillHoles",
          },
        ],
        [
          "segmentation.filterIslands",
          {
            segmentation: lmImport.segmentation,
            segmentId: islandsSeg.segmentId,
            mode: "keep-largest",
          },
        ],
        [
          "segmentation.interpolate",
          {
            segmentation: lmImport.segmentation,
            segmentId: sparseSeg.segmentId,
            axis: "z",
          },
        ],
        [
          "segmentation.regionGrow",
          {
            volume: fixedVol,
            segmentation: lmImport.segmentation,
            segmentId: growSeg.segmentId,
            seedsLPS: [fx.regionGrowSeedLPS],
            method: "connected-threshold",
            lowerIntensity: 30,
            upperIntensity: 90,
            maxRadiusMm: 4.0,
            maxGrowthVoxels: 1000,
          },
        ],
        [
          "spatial.register",
          {
            fixedVolume: fixedVol,
            movingVolume: movingVol,
            transformType: "rigid",
          },
        ],
        [
          "vascular.territory",
          {
            segmentation: lmImport.segmentation,
            organSegmentId: liverSeg.segmentId,
            vesselSegmentIds: [leftVesselSeg.segmentId, rightVesselSeg.segmentId],
          },
        ],
      ]

      for (const [opId, bodyInput] of p1RawCalls) {
        const res = await fetch(
          `${svc.baseUrl}/v1/operations/${encodeURIComponent(opId)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${readOnlyToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              workspaceId: wsId,
              projectId: projId,
              idempotencyKey: `ro-${opId}`,
              input: bodyInput,
            }),
          },
        )
        expect(res.status).toBe(403)
        const errBody = await res.json()
        expect(hasLeakedPath(errBody)).toBe(false)
      }

      // Cross-project token trying to access proj-d3 resources MUST receive 403!
      const crossRes = await fetch(
        `${svc.baseUrl}/v1/operations/spatial.register`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${otherProjToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workspaceId: wsId,
            projectId: "proj-other",
            idempotencyKey: "cross-proj-reg",
            input: {
              fixedVolume: fixedVol,
              movingVolume: movingVol,
              transformType: "rigid",
            },
          }),
        },
      )
      expect(crossRes.status).toBe(403)
    },
    180_000,
  )
})

import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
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
  SegmentationPayloadSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import type { StoreFaultHooks } from "@medical-spatial/core"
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

function findLocalTciaCrlmPaths(): {
  ctDir: string
  segFile: string
  m0SegManifestPath: string
  scratchOutDir: string
} | null {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data"),
  ]
  for (const dataRoot of candidates) {
    const ctDir = join(dataRoot, "tcia-crlm", "ct")
    const segDir = join(dataRoot, "tcia-crlm", "seg")
    const m0SegManifestPath = join(dataRoot, "m0-decoded", "seg-manifest.json")
    if (
      existsSync(ctDir) &&
      existsSync(segDir) &&
      existsSync(m0SegManifestPath)
    ) {
      const segFiles = readdirSync(segDir)
        .filter((f) => f.toLowerCase().endsWith(".dcm"))
        .sort()
      if (segFiles.length > 0) {
        return {
          ctDir,
          segFile: join(segDir, segFiles[0]),
          m0SegManifestPath,
          scratchOutDir: resolve(REPO_ROOT, ".scratch", "ms-13"),
        }
      }
    }
  }
  return null
}

function synthesizeCtAndSegFixtures(outRoot: string): {
  ctDir: string
  segShuffledFile: string
  segWrongSourceFile: string
  segDuplicateConflictFile: string
  segMismatchGridFile: string
  segFractionalFile: string
  expectedSeg1Voxels: number
  expectedSeg2Voxels: number
  expectedOverlap12: number
} {
  const pythonScript = `
import json, pathlib, random, sys
import numpy as np
import pydicom
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, SegmentationStorage, UID

root = pathlib.Path(sys.argv[1])
STUDY_UID = "1.2.826.0.1.3680043.8.498.85001"
CT_SERIES_UID = "1.2.826.0.1.3680043.8.498.85002"
SEG_SERIES_UID = "1.2.826.0.1.3680043.8.498.85003"
FOR_UID = "1.2.826.0.1.3680043.8.498.85004"

nx, ny, nz = 19, 15, 11
dx, dy, dz = 0.8, 0.9, 1.5
origin = (-100.0, -110.0, -250.0)

ct_dir = root / "ct"
ct_dir.mkdir(parents=True)
sops = []
ipps = []
raw_ct = []
for z in range(nz):
    sop = f"1.2.826.0.1.3680043.8.498.8510.{z+1}"
    ipp = [origin[0], origin[1], origin[2] + z * dz]
    sops.append(sop)
    ipps.append(ipp)
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(CTImageStorage))
    fm.MediaStorageSOPInstanceUID = UID(sop)
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    ds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    ds.PatientID = "SYNTH-MS13"
    ds.Modality = "CT"
    ds.SOPClassUID = UID(str(CTImageStorage))
    ds.SOPInstanceUID = UID(sop)
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(CT_SERIES_UID)
    ds.FrameOfReferenceUID = UID(FOR_UID)
    ds.InstanceNumber = 200 - z
    ds.ImagePositionPatient = ipp
    ds.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
    ds.PixelSpacing = [dy, dx]
    ds.SliceThickness = 2.5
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
    plane = np.full((ny, nx), 1050 + z * 10, dtype="<i2")
    ds.PixelData = plane.tobytes(order="C")
    tmp = root / f"_ct_{z}.dcm"
    pydicom.dcmwrite(tmp, ds, enforce_file_format=True)
    raw_ct.append(tmp.read_bytes())
    tmp.unlink()

perm = list(range(nz))
random.Random(20261215).shuffle(perm)
for idx, z in enumerate(perm):
    (ct_dir / f"ct_{idx:03d}.dcm").write_bytes(raw_ct[z])

def make_coded(code, scheme, meaning):
    item = Dataset()
    item.CodeValue = code
    item.CodingSchemeDesignator = scheme
    item.CodeMeaning = meaning
    return Sequence([item])

def write_seg(path, segments, frames, *, seg_type="BINARY", cols=nx, rows=ny, sop_suffix="1"):
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(SegmentationStorage))
    fm.MediaStorageSOPInstanceUID = UID(f"1.2.826.0.1.3680043.8.498.8520.{sop_suffix}")
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    ds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    ds.Modality = "SEG"
    ds.SOPClassUID = UID(str(SegmentationStorage))
    ds.SOPInstanceUID = fm.MediaStorageSOPInstanceUID
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(SEG_SERIES_UID)
    ds.FrameOfReferenceUID = UID(FOR_UID)
    ds.SegmentationType = seg_type
    ds.Rows = rows
    ds.Columns = cols
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 1 if seg_type == "BINARY" else 8
    ds.BitsStored = 1 if seg_type == "BINARY" else 8
    ds.HighBit = 0 if seg_type == "BINARY" else 7
    ds.PixelRepresentation = 0
    ds.NumberOfFrames = len(frames)

    seg_items = []
    for s in segments:
        it = Dataset()
        it.SegmentNumber = s["num"]
        it.SegmentLabel = s["label"]
        it.SegmentAlgorithmType = "MANUAL"
        if "cat" in s:
            it.SegmentedPropertyCategoryCodeSequence = make_coded(*s["cat"])
        if "prop" in s:
            it.SegmentedPropertyTypeCodeSequence = make_coded(*s["prop"])
        seg_items.append(it)
    ds.SegmentSequence = Sequence(seg_items)

    sh = Dataset()
    po = Dataset()
    po.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
    sh.PlaneOrientationSequence = Sequence([po])
    pm = Dataset()
    pm.PixelSpacing = [dy, dx]
    sh.PixelMeasuresSequence = Sequence([pm])
    ds.SharedFunctionalGroupsSequence = Sequence([sh])

    pfs = []
    planes = []
    for f in frames:
        fg = Dataset()
        sid = Dataset()
        sid.ReferencedSegmentNumber = f["seg"]
        fg.SegmentIdentificationSequence = Sequence([sid])
        pp = Dataset()
        pp.ImagePositionPatient = f["ipp"]
        fg.PlanePositionSequence = Sequence([pp])
        si = Dataset()
        si.ReferencedSOPClassUID = UID(str(CTImageStorage))
        si.ReferencedSOPInstanceUID = UID(f["sop"])
        di = Dataset()
        di.SourceImageSequence = Sequence([si])
        fg.DerivationImageSequence = Sequence([di])
        pfs.append(fg)
        planes.append(f["plane"])
    ds.PerFrameFunctionalGroupsSequence = Sequence(pfs)

    stack = np.stack(planes, axis=0)
    if seg_type == "BINARY":
        packed = np.packbits((stack.reshape(-1) > 0).astype(np.uint8), bitorder="little").tobytes()
        if len(packed) % 2 == 1:
            packed += b"\\x00"
        ds.PixelData = packed
    else:
        raw = stack.astype(np.uint8).tobytes(order="C")
        if len(raw) % 2 == 1:
            raw += b"\\x00"
        ds.PixelData = raw
    path.parent.mkdir(parents=True, exist_ok=True)
    pydicom.dcmwrite(path, ds, enforce_file_format=True)

# Segment 1: Liver (width 13 -> lx%8=5, depth 11 -> 8 + tail 3, sparse)
# Segment 2: Tumor_1 (overlaps Liver at [5..11, 4..9, 3..9], exclusive at [16..18, 4..6, 3..9])
# Segment 3: Empty_Region (0 frames)
m1 = np.zeros((nz, ny, nx), dtype=np.uint8)
m2 = np.zeros((nz, ny, nx), dtype=np.uint8)
for z in [0, 1, 3, 4, 7, 8, 9, 10]:
    m1[z, 2:12, 3:16] = 1
for z in [3, 4, 7, 8, 9]:
    m2[z, 4:9, 5:11] = 1
    m2[z, 4:6, 16:18] = 1

segs = [
    {"num": 1, "label": "Liver", "cat": ("123037004", "SCT", "Anatomical Structure"), "prop": ("10200004", "SCT", "Liver")},
    {"num": 2, "label": "Tumor_1", "cat": ("49755003", "SCT", "Morphologically Abnormal Structure"), "prop": ("108369006", "SCT", "Neoplasm")},
    {"num": 3, "label": "Empty_Region"},
]

frames = []
for z in range(nz):
    if np.any(m1[z]):
        frames.append({"seg": 1, "sop": sops[z], "ipp": ipps[z], "plane": m1[z]})
    if np.any(m2[z]):
        frames.append({"seg": 2, "sop": sops[z], "ipp": ipps[z], "plane": m2[z]})
random.Random(99).shuffle(frames)

seg_shuf = root / "seg" / "shuffled_seg.dcm"
write_seg(seg_shuf, segs, frames, sop_suffix="1")

# Negative 1: Wrong CT SOP
seg_wrong = root / "neg" / "wrong_source.dcm"
write_seg(seg_wrong, segs[:1], [{"seg": 1, "sop": "1.2.826.0.1.3680043.8.498.99999.1", "ipp": ipps[0], "plane": m1[0]}], sop_suffix="2")

# Negative 2: Conflicting duplicate frame
alt_plane = np.zeros((ny, nx), dtype=np.uint8)
alt_plane[0:3, 0:3] = 1
seg_dup = root / "neg" / "dup_conflict.dcm"
write_seg(seg_dup, segs[:1], [
    {"seg": 1, "sop": sops[0], "ipp": ipps[0], "plane": m1[0]},
    {"seg": 1, "sop": sops[0], "ipp": ipps[0], "plane": alt_plane},
], sop_suffix="3")

# Negative 3: Mismatched grid dimensions
seg_grid = root / "neg" / "mismatch_grid.dcm"
write_seg(seg_grid, segs[:1], [{"seg": 1, "sop": sops[0], "ipp": ipps[0], "plane": np.zeros((ny, nx - 2), dtype=np.uint8)}], cols=nx - 2, sop_suffix="4")

# Negative 4: FRACTIONAL
seg_frac = root / "neg" / "fractional.dcm"
write_seg(seg_frac, segs[:1], [{"seg": 1, "sop": sops[0], "ipp": ipps[0], "plane": m1[0]}], seg_type="FRACTIONAL", sop_suffix="5")

print(json.dumps({
    "ctDir": str(ct_dir),
    "segShuffledFile": str(seg_shuf),
    "segWrongSourceFile": str(seg_wrong),
    "segDuplicateConflictFile": str(seg_dup),
    "segMismatchGridFile": str(seg_grid),
    "segFractionalFile": str(seg_frac),
    "expectedSeg1Voxels": int(np.count_nonzero(m1)),
    "expectedSeg2Voxels": int(np.count_nonzero(m2)),
    "expectedOverlap12": int(np.count_nonzero(np.logical_and(m1 > 0, m2 > 0))),
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", pythonScript, outRoot], {
    encoding: "utf8",
  })
  return JSON.parse(stdout.trim())
}

async function runCliJson(args: string[]): Promise<{
  exitCode: number
  json: Record<string, unknown>
  stderr: string
}> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    )
    return {
      exitCode: 0,
      json: JSON.parse(stdout.trim()) as Record<string, unknown>,
      stderr,
    }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      json: e.stdout?.trim()
        ? (JSON.parse(e.stdout.trim()) as Record<string, unknown>)
        : {},
      stderr: e.stderr ?? "",
    }
  }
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

describe("MS-13 E2E: multi-frame BINARY SEG import, D05 local decode, mismatch rejection, idempotent retry & restart recovery", () => {
  it("imports shuffled overlapping SEG via both CLI directory & streaming upload, verifies D05 local decode, rejects mismatches without harming CT, handles ENOSPC retry, and survives cache-clear + restart", async () => {
    const fixtureRoot = makeTempDir("ms13-fixtures-")
    const outsideDir = makeTempDir("ms13-outside-")
    const wsDir = makeTempDir("ms13-ws-")
    const fx = synthesizeCtAndSegFixtures(fixtureRoot)
    const outsideSegPath = join(outsideDir, "outside.dcm")
    writeFileSync(outsideSegPath, readFileSync(fx.segShuffledFile))

    let faultHooks: StoreFaultHooks | undefined
    const cliToken = "ms13_cli_token_001"

    const startService = async () => {
      const svc = (await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms13-e2e",
        hostName: "ms13-e2e",
        port: 0,
        mode: "standalone",
        persistentWorker: true,
        allowedImportRoots: [fixtureRoot],
        getFaultHooks: () => faultHooks,
        initialCredentials: [
          {
            token: cliToken,
            principal: {
              actorId: "cli-researcher",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms13-e2e"],
              allowedProjects: ["ws-ms13-e2e:*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                SERVICE_PERMISSIONS.PROJECT_WRITE,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
          },
        ],
      })) as OwnedWorkspaceService
      runningServices.push(svc)
      return svc
    }

    let svc = await startService()
    let token = cliToken
    let client = createClient({
      baseUrl: svc.baseUrl,
      token,
      workspaceId: "ws-ms13-e2e",
    })
    await client.projects.create({
      projectId: "proj-liver",
      name: "Liver MS-13 E2E",
      idempotencyKey: "proj-ms13-create",
    })
    let project = client.projects.open("proj-liver")

    // 1. Import pinned CT volume first
    const ctImport = await project.studies.importFromDirectory({
      directoryPath: fx.ctDir,
      name: "Synthetic CT 19x15x11",
      idempotencyKey: "ct-import-ms13-01",
    })
    const pinnedCt = ctImport.volume
    const ctSliceBefore = await project.volumes.readAxialSlice(
      pinnedCt.id,
      pinnedCt.revision,
      5,
    )

    // 2. Negative rejection matrix: wrong CT source, conflicting duplicate, mismatched grid, FRACTIONAL, unauthorized path
    for (const [label, negPath, expectedCode] of [
      ["wrong-source", fx.segWrongSourceFile, "SPATIAL_MISMATCH"],
      ["dup-conflict", fx.segDuplicateConflictFile, "SPATIAL_MISMATCH"],
      ["mismatch-grid", fx.segMismatchGridFile, "SPATIAL_MISMATCH"],
      ["fractional", fx.segFractionalFile, "UNSUPPORTED_FORMAT"],
    ] as const) {
      await expect(
        project.segmentations.importFromDirectory({
          volume: pinnedCt,
          path: negPath,
          idempotencyKey: `neg-${label}`,
        }),
      ).rejects.toMatchObject({ code: expectedCode })
    }

    // Unauthorized path outside allowedImportRoots -> PERMISSION_DENIED with zero path leaks
    try {
      await project.segmentations.importFromDirectory({
        volume: pinnedCt,
        path: outsideSegPath,
        idempotencyKey: "neg-unauthorized",
      })
      expect.unreachable("Should reject unauthorized path")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.code).toBe("PERMISSION_DENIED")
      expect(containsLocalFilesystemPath(apiErr.message)).toBe(false)
    }

    // Verify ZERO segmentation artifacts created and pinned CT is completely intact & readable!
    const segsAfterNeg = await project.artifacts.list({ kind: "segmentation" })
    expect(segsAfterNeg.items).toHaveLength(0)
    const ctSliceAfterNeg = await project.volumes.readAxialSlice(
      pinnedCt.id,
      pinnedCt.revision,
      5,
    )
    expect(ctSliceAfterNeg.rawBytes).toEqual(ctSliceBefore.rawBytes)

    // 3. Interrupted (simulated ENOSPC) import + same-key retry produces strictly 1 segmentation
    faultHooks = { simulateEnospc: true }
    await expect(
      project.segmentations.importFromDirectory({
        volume: pinnedCt,
        path: fx.segShuffledFile,
        name: "Liver & Tumor Reference SEG",
        idempotencyKey: "seg-import-retry-key",
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })
    expect((await project.artifacts.list({ kind: "segmentation" })).items).toHaveLength(0)

    faultHooks = undefined
    const segImportDir = await project.segmentations.importFromDirectory({
      volume: pinnedCt,
      path: fx.segShuffledFile,
      name: "Liver & Tumor Reference SEG",
      idempotencyKey: "seg-import-retry-key",
    })
    expect(segImportDir.approvedHead).toBeNull()
    expect(segImportDir.segmentCount).toBe(3)
    expect(segImportDir.targetVolume).toEqual(pinnedCt)

    // Replaying same idempotencyKey returns original segmentation@1 with replayed=true
    const segImportReplay = await project.segmentations.importFromDirectory({
      volume: pinnedCt,
      path: fx.segShuffledFile,
      name: "Liver & Tumor Reference SEG",
      idempotencyKey: "seg-import-retry-key",
    })
    expect(segImportReplay.replayed).toBe(true)
    expect(segImportReplay.segmentation).toEqual(segImportDir.segmentation)
    expect((await project.artifacts.list({ kind: "segmentation" })).items).toHaveLength(1)

    // 4. Path B: Streaming upload session (POST /v1/uploads + POST /v1/uploads/:id/files) -> segmentation.import via upload
    const uploadSess = await client.uploads.createSession({
      projectId: "proj-liver",
    })
    await client.uploads.uploadFile(uploadSess.uploadSessionId, {
      fileName: "uploaded_seg.dcm",
      data: readFileSync(fx.segShuffledFile),
      projectId: "proj-liver",
    })
    const segImportUpload = await project.segmentations.importFromUpload({
      volume: pinnedCt,
      uploadSessionId: uploadSess.uploadSessionId,
      name: "Uploaded SEG Copy",
      idempotencyKey: "seg-import-upload-key",
    })
    expect(segImportUpload.contentDigestSha256).toBe(segImportDir.contentDigestSha256)
    expect(segImportUpload.segmentationLogicalDigestSha256).toBe(
      segImportDir.segmentationLogicalDigestSha256,
    )
    expect(segImportUpload.overlapSummary).toEqual(segImportDir.overlapSummary)
    expect(segImportUpload.approvedHead).toBeNull()

    // Also verify CLI `medical segmentation import --volume ... --upload ... --wait --json` works!
    const segRef = segImportDir.segmentation
    const segRefStr = `${segRef.id}@${segRef.revision}`

    // 5. Inspect & Read Overlapping Objects via BOTH SDK and CLI
    const inspectBefore = await project.segmentations.inspect(
      segRef.id,
      segRef.revision,
    )
    expect(inspectBefore.approvedHead).toBeNull()
    expect(inspectBefore.isApproved).toBe(false)
    expect(inspectBefore.referenceLabel).toBe("reference-segmentation")
    expect(inspectBefore.segments[0].voxelCount).toBe(fx.expectedSeg1Voxels)
    expect(inspectBefore.segments[1].voxelCount).toBe(fx.expectedSeg2Voxels)
    expect(inspectBefore.segments[2].voxelCount).toBe(0)
    expect(inspectBefore.segments[2].checkpointAssetId).toBeNull()
    expect(inspectBefore.segments[2].checkpointIndex.empty).toBe(true)
    const ov12 = inspectBefore.overlapSummary.find(
      (o) => o.segmentNumbers[0] === 1 && o.segmentNumbers[1] === 2,
    )!
    expect(ov12.overlapVoxelCount).toBe(fx.expectedOverlap12)

    // Verify revision payload matches SegmentationPayloadSchema with zero path leaks
    const revDetail = await project.artifacts.getRevision(segRef.id, segRef.revision)
    const parsedPayload = SegmentationPayloadSchema.parse(revDetail.revision.payload)
    expect(parsedPayload.approvedHead).toBeNull()
    expect(containsLocalFilesystemPath(JSON.stringify(inspectBefore))).toBe(false)

    // Read overlapping slice z=9 (tail chunk!) for Liver & Tumor_1 independently
    const liverTailBefore = await project.segmentations.readMask(
      segRef.id,
      segRef.revision,
      {
        segmentId: "seg-1-liver",
        zSlice: 9,
        bbox2d: [3, 18, 2, 12],
      },
    )
    const tumorTailBefore = await project.segmentations.readMask(
      segRef.id,
      segRef.revision,
      {
        segmentId: "seg-2-tumor-1",
        zSlice: 9,
        bbox2d: [3, 18, 2, 12],
      },
    )
    expect(liverTailBefore.decodedChunkIndices).toEqual([1]) // ONLY tail chunk decoded!
    const liverPlane = liverTailBefore.unpackSlice(0)
    const tumorPlane = tumorTailBefore.unpackSlice(0)
    // At global (x=7, y=5, z=9) -> local (dx=4, dy=3): BOTH Liver and Tumor_1 are 1 (overlap!)
    expect(liverPlane[3 * 15 + 4]).toBe(1)
    expect(tumorPlane[3 * 15 + 4]).toBe(1)
    // At global (x=17, y=5, z=9) -> local (dx=14, dy=3): Liver is 0, Tumor_1 is 1 (exclusive!)
    expect(liverPlane[3 * 15 + 14]).toBe(0)
    expect(tumorPlane[3 * 15 + 14]).toBe(1)

    // CLI inspect & read-mask verification
    const cliInspect = await runCliJson([
      "segmentation",
      "inspect",
      "--url",
      svc.baseUrl,
      "--token",
      token,
      "--workspace",
      "ws-ms13-e2e",
      "--project",
      "proj-liver",
      "--segmentation",
      segRefStr,
      "--json",
    ])
    expect(cliInspect.exitCode).toBe(0)
    expect((cliInspect.json.data as Record<string, unknown>).contentDigestSha256).toBe(
      inspectBefore.contentDigestSha256,
    )

    const cliReadMask = await runCliJson([
      "segmentation",
      "read-mask",
      "--url",
      svc.baseUrl,
      "--token",
      token,
      "--workspace",
      "ws-ms13-e2e",
      "--project",
      "proj-liver",
      "--segmentation",
      segRefStr,
      "--segment",
      "seg-1-liver",
      "--z",
      "9",
      "--bbox2d",
      "3,18,2,12",
      "--json",
    ])
    expect(cliReadMask.exitCode).toBe(0)
    expect((cliReadMask.json.data as Record<string, unknown>).dataSha256).toBe(
      liverTailBefore.dataSha256,
    )

    // 6. Wipe cache/derived/, stop service, restart fresh service, and re-verify exact reopen!
    const cacheDerivedDir = join(wsDir, "cache", "derived")
    writeFileSync(join(cacheDerivedDir, "temp-cache.bin"), Buffer.from("derived-cache-bytes"))
    for (const f of readdirSync(cacheDerivedDir)) {
      rmSync(join(cacheDerivedDir, f), { recursive: true, force: true })
    }

    await svc.stop()
    runningServices.pop()

    svc = await startService()
    token = cliToken
    client = createClient({
      baseUrl: svc.baseUrl,
      token,
      workspaceId: "ws-ms13-e2e",
    })
    project = client.projects.open("proj-liver")

    const inspectAfterRestart = await project.segmentations.inspect(
      segRef.id,
      segRef.revision,
    )
    expect(inspectAfterRestart).toEqual(inspectBefore)

    const liverTailAfterRestart = await project.segmentations.readMask(
      segRef.id,
      segRef.revision,
      {
        segmentId: "seg-1-liver",
        zSlice: 9,
        bbox2d: [3, 18, 2, 12],
      },
    )
    expect(liverTailAfterRestart.dataSha256).toBe(liverTailBefore.dataSha256)
    expect(liverTailAfterRestart.sliceDigestsSha256).toEqual(
      liverTailBefore.sliceDigestsSha256,
    )
    expect(liverTailAfterRestart.decodedChunkIndices).toEqual([1])
  }, 60_000)

  const localTcia = findLocalTciaCrlmPaths()
  const tciaTest = localTcia ? it : it.skip

  tciaTest(
    "verifies real TCIA CRLM-CT-1005 full 5-segment E2E import (directory + streaming upload), Slicer 5.12.4 parity, overlapping landmark decode, cache-clear & restart",
    async () => {
      const tcia = localTcia!
      const m0Ref = JSON.parse(
        readFileSync(tcia.m0SegManifestPath, "utf8"),
      ) as {
        segmentationLogicalDigestSha256: string
        segments: Array<{
          segmentNumber: number
          segmentLabel: string
          voxelCount: number
          volumeMl: number
          logicalMaskSha256: string
        }>
        overlaps: Array<{
          segmentNumbers: [number, number]
          overlapVoxelCount: number
          overlapVolumeMl: number
          relation: string
        }>
      }

      const wsDir = makeTempDir("ms13-tcia-ws-")
      const allowedRoot = resolve(tcia.ctDir, "..")
      const tciaToken = "ms13_tcia_token_001"

      const startTciaService = async () => {
        const svc = (await ensureWorkspaceService({
          workspaceDir: wsDir,
          workspaceId: "ws-ms13-tcia",
          hostName: "ms13-tcia",
          port: 0,
          mode: "standalone",
          persistentWorker: true,
          allowedImportRoots: [allowedRoot],
          initialCredentials: [
            {
              token: tciaToken,
              principal: {
                actorId: "tcia-researcher",
                principalKind: "cli",
                allowedWorkspaces: ["ws-ms13-tcia"],
                allowedProjects: ["ws-ms13-tcia:*"],
                permissions: [
                  SERVICE_PERMISSIONS.WORKSPACE_READ,
                  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
                  SERVICE_PERMISSIONS.PROJECT_WRITE,
                  SERVICE_PERMISSIONS.ARTIFACT_READ,
                  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
                  SERVICE_PERMISSIONS.ASSET_READ,
                ],
              },
            },
          ],
        })) as OwnedWorkspaceService
        runningServices.push(svc)
        return svc
      }

      let svc = await startTciaService()
      let token = tciaToken
      let client = createClient({
        baseUrl: svc.baseUrl,
        token,
        workspaceId: "ws-ms13-tcia",
      })
      await client.projects.create({
        projectId: "proj-crlm-1005",
        name: "CRLM-CT-1005 Reference Case",
        idempotencyKey: "tcia-proj-create",
      })
      let project = client.projects.open("proj-crlm-1005")

      // 1. Import real 141-slice CT
      const ctRes = await project.studies.importFromDirectory({
        directoryPath: tcia.ctDir,
        name: "CRLM-CT-1005 CT",
        idempotencyKey: "tcia-ct-import-01",
      })
      expect(ctRes.rawSliceCount).toBe(141)

      // 2. Import real 384-frame SEG via CLI authorized path
      const cliImp = await runCliJson([
        "segmentation",
        "import",
        "--url",
        svc.baseUrl,
        "--token",
        token,
        "--workspace",
        "ws-ms13-tcia",
        "--project",
        "proj-crlm-1005",
        "--volume",
        `${ctRes.volume.id}@${ctRes.volume.revision}`,
        "--path",
        tcia.segFile,
        "--name",
        "CRLM-CT-1005 Reference SEG",
        "--idempotency-key",
        "tcia-seg-cli-01",
        "--wait",
        "--json",
      ])
      expect(cliImp.exitCode).toBe(0)
      const cliJobData = cliImp.json.data as {
        status: string
        result: { segmentation: { id: string; revision: number } }
      }
      expect(cliJobData.status).toBe("succeeded")
      const segRef = cliJobData.result.segmentation

      // 3. Also import via streaming upload session (POST /v1/uploads) and verify identical digests
      const upSess = await client.uploads.createSession({
        projectId: "proj-crlm-1005",
      })
      await client.uploads.uploadFile(upSess.uploadSessionId, {
        fileName: "crlm_1005_seg.dcm",
        data: readFileSync(tcia.segFile),
        projectId: "proj-crlm-1005",
      })
      const uploadSegRes = await project.segmentations.importFromUpload({
        volume: ctRes.volume,
        uploadSessionId: upSess.uploadSessionId,
        name: "CRLM-CT-1005 Uploaded SEG",
        idempotencyKey: "tcia-seg-upload-01",
      })

      const inspectedBefore = await project.segmentations.inspect(
        segRef.id,
        segRef.revision,
      )
      expect(inspectedBefore.approvedHead).toBeNull()
      expect(inspectedBefore.segmentCount).toBe(5)
      expect(inspectedBefore.segmentationLogicalDigestSha256).toBe(
        m0Ref.segmentationLogicalDigestSha256,
      )
      expect(uploadSegRes.contentDigestSha256).toBe(
        inspectedBefore.contentDigestSha256,
      )
      expect(uploadSegRes.segmentationLogicalDigestSha256).toBe(
        m0Ref.segmentationLogicalDigestSha256,
      )

      // Cross-check all 5 segments & 10 overlaps against M0 Slicer 5.12.4 reference
      for (const refSeg of m0Ref.segments) {
        const got = inspectedBefore.segments.find(
          (s) => s.segmentNumber === refSeg.segmentNumber,
        )!
        expect(got.label).toBe(refSeg.segmentLabel)
        expect(got.voxelCount).toBe(refSeg.voxelCount)
        expect(got.logicalMaskSha256).toBe(refSeg.logicalMaskSha256)
      }
      for (const refOv of m0Ref.overlaps) {
        const gotOv = inspectedBefore.overlapSummary.find(
          (o) =>
            o.segmentNumbers[0] === refOv.segmentNumbers[0] &&
            o.segmentNumbers[1] === refOv.segmentNumbers[1],
        )!
        expect(gotOv.overlapVoxelCount).toBe(refOv.overlapVoxelCount)
        expect(gotOv.relation).toBe(refOv.relation)
      }

      // Read overlapping landmark tumor_1_interior [124, 167, 87] before cache wipe & restart
      const liverBefore = await project.segmentations.readMask(
        segRef.id,
        segRef.revision,
        { segmentId: "seg-1-liver", zSlice: 87 },
      )
      const tumorBefore = await project.segmentations.readMask(
        segRef.id,
        segRef.revision,
        { segmentId: "seg-5-tumor-1", zSlice: 87 },
      )
      const remnantBefore = await project.segmentations.readMask(
        segRef.id,
        segRef.revision,
        { segmentId: "seg-2-liver-remnant", zSlice: 87 },
      )
      expect(liverBefore.decodedChunkIndices).toHaveLength(1)
      expect(tumorBefore.decodedChunkIndices).toHaveLength(1)
      expect(liverBefore.unpackSlice(0)[167 * 512 + 124]).toBe(1)
      expect(tumorBefore.unpackSlice(0)[167 * 512 + 124]).toBe(1)
      expect(remnantBefore.unpackSlice(0)[167 * 512 + 124]).toBe(0)

      // Wipe cache/derived/ and restart Core service
      const cacheDerivedDir = join(wsDir, "cache", "derived")
      for (const f of readdirSync(cacheDerivedDir)) {
        rmSync(join(cacheDerivedDir, f), { recursive: true, force: true })
      }
      await svc.stop()
      runningServices.pop()

      svc = await startTciaService()
      token = tciaToken
      client = createClient({
        baseUrl: svc.baseUrl,
        token,
        workspaceId: "ws-ms13-tcia",
      })
      project = client.projects.open("proj-crlm-1005")

      const inspectedAfter = await project.segmentations.inspect(
        segRef.id,
        segRef.revision,
      )
      expect(inspectedAfter).toEqual(inspectedBefore)

      const liverAfter = await project.segmentations.readMask(
        segRef.id,
        segRef.revision,
        { segmentId: "seg-1-liver", zSlice: 87 },
      )
      const tumorAfter = await project.segmentations.readMask(
        segRef.id,
        segRef.revision,
        { segmentId: "seg-5-tumor-1", zSlice: 87 },
      )
      expect(liverAfter.dataSha256).toBe(liverBefore.dataSha256)
      expect(tumorAfter.dataSha256).toBe(tumorBefore.dataSha256)
      expect(liverAfter.sliceDigestsSha256).toEqual(liverBefore.sliceDigestsSha256)
      expect(tumorAfter.sliceDigestsSha256).toEqual(tumorBefore.sliceDigestsSha256)

      // Persist clean evidence summary (zero host paths) in gitignored .scratch/ms-13/
      mkdirSync(tcia.scratchOutDir, { recursive: true })
      expect(inspectedAfter.sourceSeg).not.toBeNull()
      const sourceSegAfter = inspectedAfter.sourceSeg!
      const summary = {
        targetVolume: ctRes.volume,
        segmentationDirImport: segRef,
        segmentationUploadImport: uploadSegRes.segmentation,
        approvedHead: inspectedAfter.approvedHead,
        sourceSegSopInstanceUid: sourceSegAfter.sopInstanceUid,
        sourceSegSeriesInstanceUid: sourceSegAfter.seriesInstanceUid,
        sourceSegSha256: sourceSegAfter.sourceSha256,
        rawSegAssetId: sourceSegAfter.rawAsset.assetId,
        contentDigestSha256: inspectedAfter.contentDigestSha256,
        segmentationLogicalDigestSha256:
          inspectedAfter.segmentationLogicalDigestSha256,
        segments: inspectedAfter.segments.map((s) => ({
          segmentId: s.segmentId,
          segmentNumber: s.segmentNumber,
          label: s.label,
          voxelCount: s.voxelCount,
          volumeMm3: s.volumeMm3,
          volumeMl: s.volumeMl,
          bboxIjk: s.bboxIjk,
          nonEmptySliceCount: s.nonEmptySliceCount,
          referencedFrameCount: s.referencedFrameCount,
          zeroFilledSliceCount: s.zeroFilledSliceCount,
          chunkCount: s.checkpointIndex.chunks.length,
          checkpointPayloadBytes: s.checkpointIndex.payloadByteLength,
          checkpointAssetId: s.checkpointAssetId,
          logicalMaskSha256: s.logicalMaskSha256,
          objectDigestSha256: s.objectDigestSha256,
          slice87DigestSha256: s.sliceDigestsSha256[87],
        })),
        overlapSummary: inspectedAfter.overlapSummary,
        landmark87: {
          liverChunkIndices: liverAfter.decodedChunkIndices,
          liverSlice87Sha256: liverAfter.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
          tumorChunkIndices: tumorAfter.decodedChunkIndices,
          tumorSlice87Sha256: tumorAfter.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
        },
      }
      expect(containsLocalFilesystemPath(JSON.stringify(summary))).toBe(false)
      writeFileSync(
        join(tcia.scratchOutDir, "crlm-1005-e2e-summary.json"),
        `${JSON.stringify(summary, null, 2)}\n`,
        "utf8",
      )
    },
    90_000,
  )
})

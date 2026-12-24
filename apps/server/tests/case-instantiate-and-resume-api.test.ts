import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type CasePackageInitialDisplayScene,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import type { CasePackageInstantiatorFaultHooks } from "../src/case-package-instantiator.js"
import type { CasePackageManifestOverride } from "../src/case-package-manager.js"
import {
  ensureWorkspaceService,
  type OwnedWorkspaceService,
} from "../src/service-manager.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")

const tempDirs: string[] = []
const runningServices: OwnedWorkspaceService[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex")
}

function resolveVenvPython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function computeAggregateSha256(
  entries: ReadonlyArray<{
    relativePath: string
    byteLength: number
    sha256: string
  }>,
): string {
  const sorted = [...entries].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath),
  )
  const canonical =
    sorted
      .map((e) => `${e.relativePath}\t${e.byteLength}\t${e.sha256}`)
      .join("\n") + "\n"
  return createHash("sha256").update(canonical, "utf8").digest("hex")
}

const VALID_CONTENT_ORIGINS = {
  "original-imaging": {
    category: "original-imaging",
    displayLabelZh: "原始影像",
    included: true,
    immutable: true,
  },
  "reference-segmentation": {
    category: "reference-segmentation",
    displayLabelZh: "参考分割",
    included: true,
    immutable: true,
    approvedByDefault: false,
  },
  "initial-display-scene": {
    category: "initial-display-scene",
    displayLabelZh: "初始场景",
    included: true,
    presentationOnly: true,
  },
  prediction: {
    category: "prediction",
    displayLabelZh: "无模型预测",
    included: false,
    status: "none",
    modelCount: 0,
  },
  "manual-human-edit": {
    category: "manual-human-edit",
    displayLabelZh: "人工草稿",
    included: false,
    initialState: "empty",
  },
}

/**
 * Generates a genuine, minimal Explicit VR Little Endian DICOM CT (6 slices) +
 * multi-frame BINARY DICOM SEG (5 overlapping segments #1..#5) case pack on disk
 * so tests exercise the full real DICOM study.import -> segmentation.import -> scene.save
 * pipeline with the real Python worker!
 */
function buildVerifiedDicomCasePack(params: {
  readonly bundledRootDir: string
  readonly caseId: string
  readonly caseVersion: string
}): {
  readonly packDir: string
  readonly override: CasePackageManifestOverride
} {
  const packDir = join(params.bundledRootDir, params.caseId, params.caseVersion)
  mkdirSync(packDir, { recursive: true })

  const script = `
import json, pathlib, sys
import numpy as np
import pydicom
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, SegmentationStorage, UID

pack_dir = pathlib.Path(sys.argv[1])
ct_dir = pack_dir / "ct"
seg_dir = pack_dir / "seg"
ct_dir.mkdir(parents=True, exist_ok=True)
seg_dir.mkdir(parents=True, exist_ok=True)

STUDY_UID = "1.2.826.0.1.3680043.8.498.91001"
CT_SERIES_UID = "1.2.826.0.1.3680043.8.498.91002"
SEG_SERIES_UID = "1.2.826.0.1.3680043.8.498.91003"
FOR_UID = "1.2.826.0.1.3680043.8.498.91004"

nx, ny, nz = 16, 16, 6
dx, dy, dz = 1.0, 1.0, 1.5
origin = (-100.0, -100.0, -200.0)

sops = []
ipps = []
ct_rel = []
for z in range(nz):
    sop = f"1.2.826.0.1.3680043.8.498.9110.{z+1}"
    ipp = [origin[0], origin[1], origin[2] + z * dz]
    sops.append(sop)
    ipps.append(ipp)

    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(CTImageStorage))
    fm.MediaStorageSOPInstanceUID = UID(sop)
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    ds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    ds.PatientID = "CRLM-CT-1005"
    ds.Modality = "CT"
    ds.SOPClassUID = UID(str(CTImageStorage))
    ds.SOPInstanceUID = UID(sop)
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(CT_SERIES_UID)
    ds.FrameOfReferenceUID = UID(FOR_UID)
    ds.InstanceNumber = nz - z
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
    ds.RescaleIntercept = 0.0
    arr = np.full((ny, nx), -1000, dtype=np.int16)
    arr[2:14, 2:14] = 60
    arr[6:10, 6:10] = 77
    ds.PixelData = arr.tobytes()
    out_file = ct_dir / f"{sop}.dcm"
    pydicom.dcmwrite(str(out_file), ds, enforce_file_format=True)
    ct_rel.append({"relativePath": f"ct/{sop}.dcm", "sopInstanceUID": sop})

# Multi-frame BINARY SEG with 5 overlapping segments matching CRLM-CT-1005 numbers 1..5
seg_sop = "1.2.826.0.1.3680043.8.498.9120.1"
fm = FileMetaDataset()
fm.MediaStorageSOPClassUID = UID(str(SegmentationStorage))
fm.MediaStorageSOPInstanceUID = UID(seg_sop)
fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
sds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
sds.PatientID = "CRLM-CT-1005"
sds.Modality = "SEG"
sds.SOPClassUID = UID(str(SegmentationStorage))
sds.SOPInstanceUID = UID(seg_sop)
sds.StudyInstanceUID = UID(STUDY_UID)
sds.SeriesInstanceUID = UID(SEG_SERIES_UID)
sds.FrameOfReferenceUID = UID(FOR_UID)
sds.SegmentationType = "BINARY"
sds.Rows = ny
sds.Columns = nx
sds.SamplesPerPixel = 1
sds.PhotometricInterpretation = "MONOCHROME2"
sds.BitsAllocated = 1
sds.BitsStored = 1
sds.HighBit = 0
sds.PixelRepresentation = 0

seg_defs = [
    (1, "Liver", (2, 14, 2, 14, 1, 5)),
    (2, "Liver Remnant", (2, 10, 2, 14, 1, 5)),
    (3, "Hepatic", (4, 8, 4, 8, 2, 4)),
    (4, "Portal", (5, 9, 8, 12, 2, 4)),
    (5, "Tumor_1", (6, 10, 6, 10, 2, 4)),
]
seg_seq = Sequence()
for seg_num, seg_label, _ in seg_defs:
    sitem = Dataset()
    sitem.SegmentNumber = seg_num
    sitem.SegmentLabel = seg_label
    sitem.SegmentAlgorithmType = "MANUAL"
    seg_seq.append(sitem)
sds.SegmentSequence = seg_seq

shared = Dataset()
po = Dataset()
po.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
shared.PlaneOrientationSequence = Sequence([po])
pm = Dataset()
pm.PixelSpacing = [dy, dx]
pm.SliceThickness = dz
shared.PixelMeasuresSequence = Sequence([pm])
sds.SharedFunctionalGroupsSequence = Sequence([shared])

per_frame = Sequence()
frame_bits = []
for seg_num, _label, (x0, x1, y0, y1, z0, z1) in seg_defs:
    for z in range(z0, z1):
        fg = Dataset()
        pp = Dataset()
        pp.ImagePositionPatient = ipps[z]
        fg.PlanePositionSequence = Sequence([pp])
        si = Dataset()
        si.ReferencedSegmentNumber = seg_num
        fg.SegmentIdentificationSequence = Sequence([si])
        di = Dataset()
        src = Dataset()
        src.ReferencedSOPClassUID = UID(str(CTImageStorage))
        src.ReferencedSOPInstanceUID = UID(sops[z])
        di.SourceImageSequence = Sequence([src])
        fg.DerivationImageSequence = Sequence([di])
        per_frame.append(fg)
        plane = np.zeros((ny, nx), dtype=np.uint8)
        plane[y0:y1, x0:x1] = 1
        frame_bits.append(plane.reshape(-1))

sds.NumberOfFrames = len(frame_bits)
sds.PerFrameFunctionalGroupsSequence = per_frame
all_bits = np.concatenate(frame_bits)
packed = np.packbits(all_bits, bitorder="little")
if len(packed) % 2 == 1:
    packed = np.concatenate([packed, np.array([0], dtype=np.uint8)])
sds.PixelData = packed.tobytes()

seg_out = seg_dir / f"{seg_sop}.dcm"
pydicom.dcmwrite(str(seg_out), sds, enforce_file_format=True)

print(json.dumps({
    "ctSeriesInstanceUID": CT_SERIES_UID,
    "segSeriesInstanceUID": SEG_SERIES_UID,
    "ct": ct_rel,
    "seg": [{"relativePath": f"seg/{seg_sop}.dcm", "sopInstanceUID": seg_sop}],
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", script, packDir], {
    encoding: "utf8",
  })
  const generated = JSON.parse(stdout.trim()) as {
    ctSeriesInstanceUID: string
    segSeriesInstanceUID: string
    ct: Array<{ relativePath: string; sopInstanceUID: string }>
    seg: Array<{ relativePath: string; sopInstanceUID: string }>
  }

  const ctEntries = generated.ct.map((entry) => {
    const buf = readFileSync(join(packDir, entry.relativePath))
    return {
      relativePath: entry.relativePath,
      sopInstanceUID: entry.sopInstanceUID,
      byteLength: buf.byteLength,
      sha256: sha256(buf),
    }
  })
  const segEntries = generated.seg.map((entry) => {
    const buf = readFileSync(join(packDir, entry.relativePath))
    return {
      relativePath: entry.relativePath,
      sopInstanceUID: entry.sopInstanceUID,
      byteLength: buf.byteLength,
      sha256: sha256(buf),
    }
  })

  const aggregateInventorySha256 = computeAggregateSha256([
    ...ctEntries,
    ...segEntries,
  ])

  const initialDisplayScene: CasePackageInitialDisplayScene = {
    schemaVersion: SCHEMA_VERSION,
    originCategory: "initial-display-scene",
    name: "Initial Display Scene · CRLM-CT-1005 Mini",
    layout: "mpr",
    show3DPanel: true,
    windowWidth: 150,
    windowLevel: 30,
    windowPresetId: "liver-narrow",
    crosshairVoxel: [8, 8, 3],
    sliceIndex: 3,
    targetSegmentNumber: 5,
    targetSegmentLabel: "Tumor_1",
    camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
    reconstructionOrder: [1, 5, 3, 4, 2],
    segmentAppearance: [
      {
        segmentNumber: 1,
        segmentLabel: "Liver",
        visible: true,
        opacity: 0.35,
        color: "#C96D53",
        visible3D: true,
        opacity3D: 0.34,
        reconstructionOrder: 1,
      },
      {
        segmentNumber: 2,
        segmentLabel: "Liver Remnant",
        visible: true,
        opacity: 0.45,
        color: "#14B8A6",
        visible3D: false,
        opacity3D: 0.55,
        reconstructionOrder: 5,
      },
      {
        segmentNumber: 3,
        segmentLabel: "Hepatic",
        visible: true,
        opacity: 0.45,
        color: "#3B82F6",
        visible3D: true,
        opacity3D: 0.85,
        reconstructionOrder: 3,
      },
      {
        segmentNumber: 4,
        segmentLabel: "Portal",
        visible: true,
        opacity: 0.45,
        color: "#9333EA",
        visible3D: true,
        opacity3D: 0.85,
        reconstructionOrder: 4,
      },
      {
        segmentNumber: 5,
        segmentLabel: "Tumor_1",
        visible: true,
        opacity: 0.65,
        color: "#EAB308",
        visible3D: true,
        opacity3D: 0.95,
        reconstructionOrder: 2,
      },
    ],
  }

  const licenseNoticeText = "# License Notice\nCC BY 4.0 Synthetic DICOM Test Pack\n"
  const licenseBuf = Buffer.from(licenseNoticeText, "utf8")
  const sceneBuf = Buffer.from(
    `${JSON.stringify(initialDisplayScene, null, 2)}\n`,
    "utf8",
  )

  writeFileSync(join(packDir, "LICENSE-NOTICE.md"), licenseBuf)
  writeFileSync(join(packDir, "initial-display-scene.json"), sceneBuf)

  const ctBytes = ctEntries.reduce((a, f) => a + f.byteLength, 0)
  const segBytes = segEntries.reduce((a, f) => a + f.byteLength, 0)
  const packManifest = {
    manifestSchemaVersion: 1,
    packId: params.caseId,
    packVersion: params.caseVersion,
    contentOrigins: VALID_CONTENT_ORIGINS,
    regularGrid: {
      dimensionsXYZ: [16, 16, 6],
    },
    initialDisplayScene,
    files: {
      counts: {
        ctFiles: ctEntries.length,
        segFiles: segEntries.length,
        totalDicomFiles: ctEntries.length + segEntries.length,
        totalCtByteLength: ctBytes,
        totalSegByteLength: segBytes,
        totalDicomByteLength: ctBytes + segBytes,
      },
      aggregateInventorySha256,
      licenseNotice: {
        relativePath: "LICENSE-NOTICE.md",
        byteLength: licenseBuf.byteLength,
        sha256: sha256(licenseBuf),
      },
      initialDisplayScene: {
        relativePath: "initial-display-scene.json",
        byteLength: sceneBuf.byteLength,
        sha256: sha256(sceneBuf),
      },
      ct: ctEntries,
      seg: segEntries,
    },
  }
  writeFileSync(
    join(packDir, "pack-manifest.json"),
    `${JSON.stringify(packManifest, null, 2)}\n`,
  )

  const override: CasePackageManifestOverride = {
    caseId: params.caseId,
    caseVersion: params.caseVersion,
    displayName: "CRLM-CT-1005 Test Pack",
    patientId: "CRLM-CT-1005",
    modality: "CT + DICOM SEG",
    organ: "Liver",
    isDefault: false,
    licenseId: "CC-BY-4.0",
    attribution: "TCIA CRLM Test Attribution",
    doiUrl: "https://doi.org/10.7937/QXK2-QG03",
    ctSeriesInstanceUID: generated.ctSeriesInstanceUID,
    segSeriesInstanceUID: generated.segSeriesInstanceUID,
    licenseNoticeText,
    initialDisplayScene,
    segments: [
      { segmentNumber: 1, segmentLabel: "Liver", voxelCount: 576, volumeMl: 0.864 },
      {
        segmentNumber: 2,
        segmentLabel: "Liver Remnant",
        voxelCount: 384,
        volumeMl: 0.576,
      },
      { segmentNumber: 3, segmentLabel: "Hepatic", voxelCount: 32, volumeMl: 0.048 },
      { segmentNumber: 4, segmentLabel: "Portal", voxelCount: 32, volumeMl: 0.048 },
      { segmentNumber: 5, segmentLabel: "Tumor_1", voxelCount: 32, volumeMl: 0.048 },
    ],
    ctFiles: ctEntries,
    segFiles: segEntries,
    aggregateInventorySha256,
  }

  return { packDir, override }
}

function assertZeroStagedUploads(wsDir: string): void {
  const uploadsDir = join(wsDir, "staging", "uploads")
  if (!existsSync(uploadsDir)) return
  expect(readdirSync(uploadsDir)).toEqual([])
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    try {
      await svc.stop()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("B3: Resumable Case Package Instantiation & Cross-Port Resume API (Real Core + Python Worker)", () => {
  it("instantiates 2 independent synthetic projects, preserves rename-resilient caseOrigin, handles concurrent duplicate creationRequestKey replay, and rejects conflicting key reuse", async () => {
    const wsDir = makeTempDir("b3-inst-synth-ws-")
    const caseCacheDir = makeTempDir("b3-inst-synth-cache-")

    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-b3-synth",
      hostName: "b3-test",
      port: 0,
      persistentWorker: true,
      caseCacheDir,
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-1",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-b3-synth"],
            allowedProjects: ["ws-b3-synth:*"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
          token: "tok-b3-admin",
        },
      ],
    })
    if (!svc.isOwner) throw new Error("Expected owned workspace service.")
    runningServices.push(svc)

    const client = createClient({
      baseUrl: svc.baseUrl,
      workspaceId: "ws-b3-synth",
      token: "tok-b3-admin",
    })

    // 1. Concurrent duplicate calls sharing creationRequestKey -> single-winner replay, zero duplicates
    const [instA1, instA2] = await Promise.all([
      client.casePackages.instantiate("synthetic-liver-phantom", "1.0.0", {
        creationRequestKey: "req-synth-A",
        projectName: "Liver Experiment A",
      }),
      client.casePackages.instantiate("synthetic-liver-phantom", "1.0.0", {
        creationRequestKey: "req-synth-A",
        projectName: "Liver Experiment A",
      }),
    ])

    expect(instA1.projectId).toBe(instA2.projectId)
    expect([instA1.replayed, instA2.replayed].sort()).toEqual([false, true])
    expect(instA1.caseOrigin.setupStatus).toBe("ready")
    expect(instA1.volumeRef).not.toBeNull()
    expect(instA1.segmentationRef).not.toBeNull()
    expect(instA1.sceneRef).not.toBeNull()
    expect(instA1.caseOrigin.segmentNumberMap).toEqual({
      "1": "seg-1-synthetic-liver",
      "2": "seg-2-synthetic-lesion",
      "3": "seg-3-synthetic-vessel",
    })

    // Inspect initial display scene bound to volumeRef + segmentationRef
    const projA = client.projects.open(instA1.projectId)
    const sceneInspect = await projA.scenes.inspect(instA1.sceneRef!)
    expect(sceneInspect.volumeRef).toEqual(instA1.volumeRef)
    expect(sceneInspect.segmentationRef).toEqual(instA1.segmentationRef)
    expect(sceneInspect.viewport.windowWidth).toBe(400)
    expect(sceneInspect.viewport.windowLevel).toBe(40)
    expect(sceneInspect.viewport.crosshairVoxel).toEqual([32, 32, 16])
    expect(sceneInspect.viewport.selectedSegmentId).toBe("seg-2-synthetic-lesion")

    // Reusing the same creationRequestKey with a DIFFERENT caseId MUST return 409 IDEMPOTENCY_CONFLICT
    await expect(
      client.casePackages.instantiate("default-case-crlm-ct-1005", "1.0.0", {
        creationRequestKey: "req-synth-A",
      }),
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: "IDEMPOTENCY_CONFLICT",
    })

    // 2. Instantiate independent Project B from the same case
    const instB = await client.casePackages.instantiate(
      "synthetic-liver-phantom",
      "1.0.0",
      {
        creationRequestKey: "req-synth-B",
        projectName: "Liver Experiment B",
      },
    )
    expect(instB.replayed).toBe(false)
    expect(instB.projectId).not.toBe(instA1.projectId)
    expect(instB.volumeRef!.id).not.toBe(instA1.volumeRef!.id)
    expect(instB.segmentationRef!.id).not.toBe(instA1.segmentationRef!.id)

    // 3. Rename Project A -> project.list still tracks caseOrigin.caseId cleanly!
    const store = svc.workspaceRegistry.getMountedWorkspace("ws-b3-synth").store
    store.renameProject(instA1.projectId, "Custom Renamed Hepatic Cohort")

    const projectList = await client.projects.list()
    expect(projectList.items).toHaveLength(2)
    const listedA = projectList.items.find((p) => p.projectId === instA1.projectId)
    const listedB = projectList.items.find((p) => p.projectId === instB.projectId)
    expect(listedA?.name).toBe("Custom Renamed Hepatic Cohort")
    expect(listedA?.caseOrigin?.caseId).toBe("synthetic-liver-phantom")
    expect(listedB?.caseOrigin?.caseId).toBe("synthetic-liver-phantom")

    // associatedProjectCount reflects both instantiated projects
    const pkgs = await client.casePackages.list()
    const synthSummary = pkgs.items.find(
      (i) => i.caseId === "synthetic-liver-phantom",
    )
    expect(synthSummary?.associatedProjectCount).toBe(2)

    // 4. Editing Project A leaves Project B's segmentation revision untouched at @1
    const draftA = await projA.drafts.create({
      base: instA1.segmentationRef!,
      idempotencyKey: "draft-a-edit-1",
    })
    const strokeOut = await projA.drafts.applyStroke({
      draftId: draftA.draft.draftId,
      expectedHead: draftA.draft.head,
      segmentId: "seg-2-synthetic-lesion",
      operation: "paint",
      plane: "axial",
      sliceIndex: 16,
      radiusMm: 2,
      pointsLPS: [[22, 22, 0]],
      idempotencyKey: "stroke-a-1",
    })
    expect(strokeOut.head.revision).toBe(2)

    const projBSegLatest = await client.artifacts.getRevision(
      instB.segmentationRef!.id,
      1,
      { projectId: instB.projectId },
    )
    expect(projBSegLatest.artifact.latestRevision).toBe(1)

    // 5. HV-6: Zero leftover staged upload directories in <workspace>/staging/uploads/
    assertZeroStagedUploads(wsDir)

    // 6. HV-3: Invalid creationRequestKey returns 400 INVALID_ARGUMENT and creates ZERO orphan projects!
    const countBeforeInvalid = (await client.projects.list()).items.length
    for (const badKey of [
      "bad key with spaces",
      "req..traversal",
      "a".repeat(129),
    ]) {
      const badResp = await fetch(
        `${svc.baseUrl}/v1/case-packages/synthetic-liver-phantom/1.0.0/instantiate`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer tok-b3-admin",
          },
          body: JSON.stringify({
            workspaceId: "ws-b3-synth",
            creationRequestKey: badKey,
          }),
        },
      )
      expect(badResp.status).toBe(400)
      const badJson = (await badResp.json()) as { ok: boolean; error?: { code?: string } }
      expect(badJson.ok).toBe(false)
      expect(badJson.error?.code).toBe("INVALID_ARGUMENT")
    }
    expect((await client.projects.list()).items).toHaveLength(countBeforeInvalid)

    // 7. HV-1 / C2a: Restricted principal calling /instantiate with another project's creationRequestKey
    //    (WITHOUT resumeProjectId) MUST receive 403 PERMISSION_DENIED with zero metadata leak!
    svc.authManager.issueCredential({
      principal: {
        actorId: "restricted-writer",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: ["ws-b3-synth"],
        allowedProjects: [`ws-b3-synth:${instB.projectId}`],
        permissions: Object.values(SERVICE_PERMISSIONS),
      },
      token: "tok-b3-restricted-writer",
    })
    const restrictedWriter = createClient({
      baseUrl: svc.baseUrl,
      workspaceId: "ws-b3-synth",
      token: "tok-b3-restricted-writer",
    })

    // Attempt replay of instA1's key (same caseId) without resumeProjectId -> 403!
    await expect(
      restrictedWriter.casePackages.instantiate("synthetic-liver-phantom", "1.0.0", {
        creationRequestKey: "req-synth-A",
      }),
    ).rejects.toMatchObject({
      httpStatus: 403,
      code: "PERMISSION_DENIED",
    })

    // Attempt with DIFFERENT caseId using instA1's key -> STILL 403 (must NOT leak 409 existingCaseId!)
    let crossCaseErr: unknown
    try {
      await restrictedWriter.casePackages.instantiate(
        "default-case-crlm-ct-1005",
        "1.0.0",
        { creationRequestKey: "req-synth-A" },
      )
    } catch (err) {
      crossCaseErr = err
    }
    expect(crossCaseErr).toBeInstanceOf(MedicalSpatialApiError)
    const apiErr = crossCaseErr as MedicalSpatialApiError
    expect(apiErr.httpStatus).toBe(403)
    expect(apiErr.code).toBe("PERMISSION_DENIED")
    expect(JSON.stringify(apiErr.details ?? {})).not.toContain("synthetic-liver-phantom")
    expect(JSON.stringify(apiErr.details ?? {})).not.toContain(instA1.projectId)

    // 8. HV-2 / C2b: GET /v1/case-packages & GET /v1/case-packages/:id/:ver count ONLY authorized projects
    //    across ONLY authorized workspaces!
    const restrictedPkgs = await restrictedWriter.casePackages.list()
    const restrictedSynth = restrictedPkgs.items.find(
      (i) => i.caseId === "synthetic-liver-phantom",
    )
    expect(restrictedSynth?.associatedProjectCount).toBe(1)

    const restrictedDetail = await restrictedWriter.casePackages.get(
      "synthetic-liver-phantom",
      "1.0.0",
    )
    expect(restrictedDetail.associatedProjectCount).toBe(1)

    // Mount a second workspace with another synthetic project and verify ws-b3-synth-only principal NEVER counts it!
    const wsDir2 = makeTempDir("b3-inst-synth-ws2-")
    const mountedWs2 = await svc.workspaceRegistry.mountWorkspace({
      workspaceDir: wsDir2,
      workspaceId: "ws-b3-second",
      host: "127.0.0.1",
    })
    mountedWs2.store.createProject({ projectId: "proj-ws2-1", name: "WS2 Case Study" })
    mountedWs2.store.upsertProjectCaseOrigin({
      projectId: "proj-ws2-1",
      caseId: "synthetic-liver-phantom",
      caseVersion: "1.0.0",
      manifestSha256: instA1.caseOrigin.manifestSha256,
      creationRequestKey: "req-ws2-1",
      setupStatus: "ready",
    })

    // Admin allowed ONLY on ws-b3-synth still sees associatedProjectCount === 2 (NOT 3!)
    const ws1AdminPkgs = await client.casePackages.list()
    expect(
      ws1AdminPkgs.items.find((i) => i.caseId === "synthetic-liver-phantom")
        ?.associatedProjectCount,
    ).toBe(2)

    // Multi-workspace admin sees 3!
    svc.authManager.issueCredential({
      principal: {
        actorId: "multi-ws-admin",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: ["ws-b3-synth", "ws-b3-second"],
        allowedProjects: ["ws-b3-synth:*", "ws-b3-second:*"],
        permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
      },
      token: "tok-b3-multi-ws-admin",
    })
    const multiWsClient = createClient({
      baseUrl: svc.baseUrl,
      workspaceId: "ws-b3-synth",
      token: "tok-b3-multi-ws-admin",
    })
    expect(
      (await multiWsClient.casePackages.list()).items.find(
        (i) => i.caseId === "synthetic-liver-phantom",
      )?.associatedProjectCount,
    ).toBe(3)
  }, 60_000)

  it("handles CT-succeeds / SEG-fails partial failure, resumes skipping CT, deletes case cache after ready without breaking project, and rejects uncached clinical packs with zero orphans", async () => {
    const wsDir = makeTempDir("b3-dicom-ws-")
    const caseCacheDir = makeTempDir("b3-dicom-cache-")
    const bundledRootDir = makeTempDir("b3-dicom-bundled-")

    const { packDir, override } = buildVerifiedDicomCasePack({
      bundledRootDir,
      caseId: "test-clinical-crlm-mini",
      caseVersion: "1.0.0",
    })

    let faultHook: CasePackageInstantiatorFaultHooks | undefined = undefined

    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-b3-dicom",
      hostName: "b3-dicom-test",
      port: 0,
      persistentWorker: true,
      caseCacheDir,
      bundledCasePacksDir: bundledRootDir,
      casePackageManifestOverrides: [override],
      getCaseInstantiateFaultHooks: () => faultHook,
      initialCredentials: [
        {
          principal: {
            actorId: "clinician-1",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-b3-dicom"],
            allowedProjects: ["ws-b3-dicom:*"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
          token: "tok-b3-dicom",
        },
      ],
    })
    if (!svc.isOwner) throw new Error("Expected owned workspace service.")
    runningServices.push(svc)

    const client = createClient({
      baseUrl: svc.baseUrl,
      workspaceId: "ws-b3-dicom",
      token: "tok-b3-dicom",
    })

    // 1. Uncached real default CRLM pack (both 1.1.0 default and 1.0.0 legacy) fails cleanly without creating any orphan project
    await expect(
      client.casePackages.instantiate("default-case-crlm-ct-1005", "1.1.0", {
        creationRequestKey: "req-uncached-crlm-110",
      }),
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: "REVISION_CONFLICT",
    })
    await expect(
      client.casePackages.instantiate("default-case-crlm-ct-1005", "1.0.0", {
        creationRequestKey: "req-uncached-crlm",
      }),
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: "REVISION_CONFLICT",
    })
    expect((await client.projects.list()).items).toHaveLength(0)

    // 2. Inject failure at importing_seg -> CT succeeds & commits, SEG fails with sanitized error
    faultHook = {
      failAtStep: "importing_seg",
      failOnce: true,
      errorCode: "WORKER_FAILED",
      errorMessage: "Simulated SEG decode failure at C:\\Users\\secret\\seg.dcm",
    }

    let segFailErr: unknown
    try {
      await client.casePackages.instantiate("test-clinical-crlm-mini", "1.0.0", {
        creationRequestKey: "req-dicom-resume-1",
        projectName: "CRLM Resumable Study",
      })
    } catch (err) {
      segFailErr = err
    }
    expect(segFailErr).toBeInstanceOf(MedicalSpatialApiError)
    expect(containsLocalFilesystemPath((segFailErr as Error).message)).toBe(false)

    // Verify partial failure state persisted cleanly with committed CT volumeRef
    const listedAfterFail = await client.projects.list()
    expect(listedAfterFail.items).toHaveLength(1)
    const partialProj = listedAfterFail.items[0]!
    expect(partialProj.caseOrigin?.setupStatus).toBe("failed")
    expect(partialProj.caseOrigin?.studyRef).not.toBeNull()
    expect(partialProj.caseOrigin?.volumeRef).not.toBeNull()
    expect(partialProj.caseOrigin?.segmentationRef).toBeNull()
    expect(partialProj.caseOrigin?.sceneRef).toBeNull()
    expect(
      containsLocalFilesystemPath(
        partialProj.caseOrigin?.lastError?.message ?? "",
      ),
    ).toBe(false)

    const committedVolumeBeforeResume = partialProj.caseOrigin!.volumeRef!
    const committedStudyBeforeResume = partialProj.caseOrigin!.studyRef!
    const failedUpdatedAtBefore = partialProj.caseOrigin!.updatedAt
    const failedLastErrorBefore = partialProj.caseOrigin!.lastError

    // HV-6: Even after partial failure, staged upload directories MUST be cleaned up!
    assertZeroStagedUploads(wsDir)

    // HV-1 / C2a: Unauthorized restricted principal trying to resume failed project via creationRequestKey
    // (without resumeProjectId) MUST receive 403 and MUST NOT mutate failed origin state!
    svc.authManager.issueCredential({
      principal: {
        actorId: "unauth-resumer",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: ["ws-b3-dicom"],
        allowedProjects: ["ws-b3-dicom:proj-unrelated-only"],
        permissions: Object.values(SERVICE_PERMISSIONS),
      },
      token: "tok-b3-dicom-unauth",
    })
    const unauthDicomClient = createClient({
      baseUrl: svc.baseUrl,
      workspaceId: "ws-b3-dicom",
      token: "tok-b3-dicom-unauth",
    })
    await expect(
      unauthDicomClient.casePackages.instantiate("test-clinical-crlm-mini", "1.0.0", {
        creationRequestKey: "req-dicom-resume-1",
      }),
    ).rejects.toMatchObject({
      httpStatus: 403,
      code: "PERMISSION_DENIED",
    })
    const originAfterUnauth = svc.workspaceRegistry
      .getMountedWorkspace("ws-b3-dicom")
      .store.getProjectCaseOrigin(partialProj.projectId)
    expect(originAfterUnauth?.setupStatus).toBe("failed")
    expect(originAfterUnauth?.updatedAt).toBe(failedUpdatedAtBefore)
    expect(originAfterUnauth?.lastError).toEqual(failedLastErrorBefore)

    // 3. Resume with SAME creationRequestKey + resumeProjectId -> skips CT, finishes SEG & Scene!
    const resumed = await client.casePackages.instantiate(
      "test-clinical-crlm-mini",
      "1.0.0",
      {
        creationRequestKey: "req-dicom-resume-1",
        resumeProjectId: partialProj.projectId,
      },
    )
    expect(resumed.resumed).toBe(true)
    expect(resumed.replayed).toBe(false)
    expect(resumed.projectId).toBe(partialProj.projectId)
    expect(resumed.volumeRef).toEqual(committedVolumeBeforeResume)
    expect(resumed.studyRef).toEqual(committedStudyBeforeResume)
    expect(resumed.segmentationRef).not.toBeNull()
    expect(resumed.sceneRef).not.toBeNull()
    expect(resumed.caseOrigin.setupStatus).toBe("ready")
    expect(Object.keys(resumed.caseOrigin.segmentNumberMap).sort()).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ])

    // Initial scene mapped Tumor_1 (#5), preserved W150/L30, and resolved all 5 2D/3D/color presets via segmentNumberMap
    const projClient = client.projects.open(resumed.projectId)
    const sceneOut = await projClient.scenes.inspect(resumed.sceneRef!)
    expect(sceneOut.viewport.windowWidth).toBe(150)
    expect(sceneOut.viewport.windowLevel).toBe(30)
    expect(sceneOut.viewport.crosshairVoxel).toEqual([8, 8, 3])
    expect(sceneOut.viewport.selectedSegmentId).toBe(
      resumed.caseOrigin.segmentNumberMap["5"],
    )
    expect(sceneOut.viewport.reconstructionOrder).toEqual([1, 5, 3, 4, 2])
    const bySegId = new Map(
      sceneOut.viewport.segmentAppearance.map((item) => [item.segmentId, item]),
    )
    expect(bySegId.get(resumed.caseOrigin.segmentNumberMap["1"]!)).toMatchObject({
      visible: true,
      opacity: 0.35,
      color: "#C96D53",
      visible3D: true,
      opacity3D: 0.34,
    })
    expect(bySegId.get(resumed.caseOrigin.segmentNumberMap["2"]!)).toMatchObject({
      visible: true,
      opacity: 0.45,
      color: "#14B8A6",
      visible3D: false,
      opacity3D: 0.55,
    })
    expect(bySegId.get(resumed.caseOrigin.segmentNumberMap["3"]!)).toMatchObject({
      visible: true,
      opacity: 0.45,
      color: "#3B82F6",
      visible3D: true,
      opacity3D: 0.85,
    })
    expect(bySegId.get(resumed.caseOrigin.segmentNumberMap["4"]!)).toMatchObject({
      visible: true,
      opacity: 0.45,
      color: "#9333EA",
      visible3D: true,
      opacity3D: 0.85,
    })
    expect(bySegId.get(resumed.caseOrigin.segmentNumberMap["5"]!)).toMatchObject({
      visible: true,
      opacity: 0.65,
      color: "#EAB308",
      visible3D: true,
      opacity3D: 0.95,
    })

    // 4. Delete the case package cache/bundled directory -> instantiated project remains 100% readable!
    rmSync(packDir, { recursive: true, force: true })
    rmSync(caseCacheDir, { recursive: true, force: true })
    expect(existsSync(packDir)).toBe(false)

    const volRev = await client.artifacts.getRevision(
      resumed.volumeRef!.id,
      resumed.volumeRef!.revision,
      { projectId: resumed.projectId },
    )
    expect(volRev.assets.length).toBeGreaterThan(0)
    const segRev = await client.artifacts.getRevision(
      resumed.segmentationRef!.id,
      resumed.segmentationRef!.revision,
      { projectId: resumed.projectId },
    )
    expect(segRev.assets.length).toBeGreaterThan(0)

    // Replay still returns replayed=true even after cache deletion!
    const replayAfterDelete = await client.casePackages.instantiate(
      "test-clinical-crlm-mini",
      "1.0.0",
      {
        creationRequestKey: "req-dicom-resume-1",
      },
    )
    expect(replayAfterDelete.replayed).toBe(true)
    expect(replayAfterDelete.projectId).toBe(resumed.projectId)

    // HV-6: Zero leftover staged upload directories after successful DICOM resume!
    assertZeroStagedUploads(wsDir)
  }, 60_000)

  it("persists cross-port resume records, enforces restricted principal isolation & read-only/comment-grant 403, and flags revisionStale on external @3", async () => {
    const wsDir = makeTempDir("b3-resume-port-ws-")
    const caseCacheDir = makeTempDir("b3-resume-port-cache-")

    const startServiceOnNewPort = async (): Promise<OwnedWorkspaceService> => {
      const res = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-b3-resume",
        hostName: "b3-resume-host",
        port: 0,
        persistentWorker: true,
        caseCacheDir,
        initialCredentials: [
          {
            principal: {
              actorId: "operator-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-b3-resume"],
              allowedProjects: ["ws-b3-resume:*"],
              permissions: Object.values(SERVICE_PERMISSIONS),
            },
            token: "tok-operator-alpha-1",
          },
          {
            principal: {
              actorId: "operator-b",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-b3-resume"],
              allowedProjects: ["ws-b3-resume:*"],
              permissions: Object.values(SERVICE_PERMISSIONS),
            },
            token: "tok-operator-beta-2",
          },
          {
            principal: {
              actorId: "operator-a",
              actorType: "human",
              principalKind: "browser",
              origin: "http://127.0.0.1:43103",
              allowedWorkspaces: ["ws-b3-resume"],
              allowedProjects: ["ws-b3-resume:*"],
              permissions: [
                SERVICE_PERMISSIONS.WORKSPACE_READ,
                SERVICE_PERMISSIONS.PROJECT_READ,
                SERVICE_PERMISSIONS.ARTIFACT_READ,
                SERVICE_PERMISSIONS.ASSET_READ,
              ],
            },
            token: "tok-readonly-embed-3",
          },
          {
            principal: {
              actorId: "agent-grant",
              actorType: "agent",
              principalKind: "cli",
              commentGrantId: "cgrant-1",
              allowedWorkspaces: ["ws-b3-resume"],
              allowedProjects: ["ws-b3-resume:*"],
              permissions: Object.values(SERVICE_PERMISSIONS),
            },
            token: "tok-comment-grant-4",
          },
        ],
      })
      if (!res.isOwner) throw new Error("Expected owned workspace service.")
      return res
    }

    // --- Port 1 ---
    const svc1 = await startServiceOnNewPort()
    runningServices.push(svc1)
    const port1 = svc1.port

    const clientA = createClient({
      baseUrl: svc1.baseUrl,
      workspaceId: "ws-b3-resume",
      token: "tok-operator-alpha-1",
    })
    const clientB = createClient({
      baseUrl: svc1.baseUrl,
      workspaceId: "ws-b3-resume",
      token: "tok-operator-beta-2",
    })
    const readOnlyClient = createClient({
      baseUrl: svc1.baseUrl,
      workspaceId: "ws-b3-resume",
      sessionToken: "tok-readonly-embed-3",
      origin: "http://127.0.0.1:43103",
    })
    const commentGrantClient = createClient({
      baseUrl: svc1.baseUrl,
      workspaceId: "ws-b3-resume",
      token: "tok-comment-grant-4",
    })

    // Comment-grant token MUST be rejected with 403 on /instantiate
    await expect(
      commentGrantClient.casePackages.instantiate(
        "synthetic-liver-phantom",
        "1.0.0",
        { creationRequestKey: "req-grant-blocked" },
      ),
    ).rejects.toMatchObject({
      httpStatus: 403,
      code: "PERMISSION_DENIED",
    })

    // Instantiate 2 projects
    const instA = await clientA.casePackages.instantiate(
      "synthetic-liver-phantom",
      "1.0.0",
      { creationRequestKey: "req-res-a", projectName: "Resume Project A" },
    )
    const instB = await clientA.casePackages.instantiate(
      "synthetic-liver-phantom",
      "1.0.0",
      { creationRequestKey: "req-res-b", projectName: "Resume Project B" },
    )

    // Create draft & advance segmentation in Project A to @2
    const projA = clientA.projects.open(instA.projectId)
    const draftA = await projA.drafts.create({
      base: instA.segmentationRef!,
      idempotencyKey: "draft-res-a-1",
    })
    const rev2 = await projA.drafts.applyStroke({
      draftId: draftA.draft.draftId,
      expectedHead: draftA.draft.head,
      segmentId: "seg-2-synthetic-lesion",
      operation: "paint",
      plane: "axial",
      sliceIndex: 16,
      radiusMm: 2,
      pointsLPS: [[22, 22, 0]],
      idempotencyKey: "stroke-res-a-rev2",
    })
    expect(rev2.head.revision).toBe(2)

    // Read-only token calling PUT resume-record MUST receive 403 and write ZERO rows!
    await expect(
      readOnlyClient.projects.open(instA.projectId).saveResumeRecord({
        volumeRef: instA.volumeRef!,
        segmentationRef: rev2.head,
        draftId: draftA.draft.draftId,
        draftHeadRevision: 2,
      }),
    ).rejects.toMatchObject({
      httpStatus: 403,
      code: "PERMISSION_DENIED",
    })
    expect((await clientA.workspaces.listResumeRecords()).items).toHaveLength(0)

    // Comment-grant token calling PUT resume-record MUST receive 403!
    await expect(
      commentGrantClient.projects.open(instA.projectId).saveResumeRecord({
        volumeRef: instA.volumeRef!,
      }),
    ).rejects.toMatchObject({
      httpStatus: 403,
      code: "PERMISSION_DENIED",
    })

    // Operator A saves resume records for both Project A (@2) and Project B (@1)
    const savedA = await projA.saveResumeRecord({
      volumeRef: instA.volumeRef!,
      segmentationRef: rev2.head,
      draftId: draftA.draft.draftId,
      draftHeadRevision: 2,
      activeModuleId: "analysis",
      viewportState: {
        layout: "mpr",
        show3DPanel: true,
        activePlane: "axial",
        crosshairVoxel: [30, 31, 16],
        zoom: 1.75,
        pan: [12, -8],
        windowWidth: 150,
        windowLevel: 30,
        showOverlay: true,
        selectedSegmentId: "seg-2-synthetic-lesion",
        camera3D: { azimuthRad: -0.4, elevationRad: 0.35, zoomFactor: 1.2 },
        segmentAppearance: [
          {
            segmentId: "seg-1-synthetic-liver",
            visible: true,
            opacity: 0.34,
          },
        ],
      },
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    expect(savedA.revisionStale).toBe(false)
    expect(savedA.latestSegmentationRevision).toBe(2)
    expect(savedA.draftStatus).toBe("open")

    await clientA.projects.open(instB.projectId).saveResumeRecord({
      volumeRef: instB.volumeRef!,
      segmentationRef: instB.segmentationRef!,
    })

    // Issue a restricted principal for operator-a allowed ONLY on instA.projectId
    svc1.authManager.issueCredential({
      principal: {
        actorId: "operator-a",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: ["ws-b3-resume"],
        allowedProjects: [`ws-b3-resume:${instA.projectId}`],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
        ],
      },
      token: "tok-op-a-restricted",
    })
    const restrictedA = createClient({
      baseUrl: svc1.baseUrl,
      workspaceId: "ws-b3-resume",
      token: "tok-op-a-restricted",
    })

    const restrictedList = await restrictedA.workspaces.listResumeRecords()
    expect(restrictedList.items).toHaveLength(1)
    expect(restrictedList.items[0]!.projectId).toBe(instA.projectId)

    // Operator B sees ZERO of Operator A's resume records
    expect((await clientB.workspaces.listResumeRecords()).items).toHaveLength(0)

    // External SDK advances Project A's segmentation from @2 -> @3 while operator A is away!
    const rev3 = await projA.drafts.applyStroke({
      draftId: draftA.draft.draftId,
      expectedHead: rev2.head,
      segmentId: "seg-2-synthetic-lesion",
      operation: "paint",
      plane: "axial",
      sliceIndex: 17,
      radiusMm: 2,
      pointsLPS: [[18, 18, 2]],
      idempotencyKey: "stroke-res-a-rev3",
    })
    expect(rev3.head.revision).toBe(3)

    // --- Shut down Port 1, restart fresh Core service on Port 2 ---
    await svc1.stop()
    runningServices.pop()

    const svc2 = await startServiceOnNewPort()
    runningServices.push(svc2)
    expect(svc2.port).not.toBe(port1)

    const clientAPort2 = createClient({
      baseUrl: svc2.baseUrl,
      workspaceId: "ws-b3-resume",
      token: "tok-operator-alpha-1",
    })

    const resumedList = await clientAPort2.workspaces.listResumeRecords()
    expect(resumedList.items).toHaveLength(2)
    const recA = resumedList.items.find((r) => r.projectId === instA.projectId)
    expect(recA).toBeDefined()
    expect(recA!.segmentationRef).toEqual({
      id: instA.segmentationRef!.id,
      revision: 2,
    })
    expect(recA!.latestSegmentationRevision).toBe(3)
    expect(recA!.revisionStale).toBe(true)
    expect(recA!.draftId).toBe(draftA.draft.draftId)
    expect(recA!.draftStatus).toBe("open")
    expect(recA!.activeModuleId).toBe("analysis")
    expect(recA!.viewportState?.crosshairVoxel).toEqual([30, 31, 16])
    expect(recA!.viewportState?.windowWidth).toBe(150)
    expect(recA!.viewportState?.windowLevel).toBe(30)
    expect(recA!.viewportState?.zoom).toBe(1.75)
  }, 60_000)
})

import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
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
  CtVolumePayloadSchema,
  SERVICE_PERMISSIONS,
  StudyPayloadSchema,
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

/**
 * Generates realistic synthetic single-frame CT DICOM series offline via pydicom.
 * Supports clean shuffled series plus targeted negative-case mutations.
 */
function synthesizeCtFixtures(outRoot: string): {
  shuffledDir: string
  duplicateDir: string
  missingGapDir: string
  irregularSpacingDir: string
  gantryTiltDir: string
  iopChangeDir: string
  multiForDir: string
  multiframeDir: string
  compressedDir: string
  nonDicomDir: string
  nonCtDir: string
  expectedSlice0OriginLPS: [number, number, number]
  expectedSlice1OriginLPS: [number, number, number]
  expectedSampleSlice0: { x: number; y: number; raw: number; hu: number; slope: number; intercept: number }
  expectedSampleSlice1: { x: number; y: number; raw: number; hu: number; slope: number; intercept: number }
  expectedCtRawSha256: string
} {
  const pythonScript = `
import hashlib, json, pathlib, random, sys
import numpy as np
import pydicom
from pydicom.dataset import FileDataset, FileMetaDataset
from pydicom.encaps import encapsulate
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, UID

root = pathlib.Path(sys.argv[1])
STUDY_UID = "1.2.826.0.1.3680043.8.498.71001"
SERIES_UID = "1.2.826.0.1.3680043.8.498.71002"
FOR_UID = "1.2.826.0.1.3680043.8.498.71003"
ENHANCED_CT = "1.2.840.10008.5.1.4.1.1.2.1"

nx, ny, nz = 24, 16, 6
dx, dy, dz = 0.75, 0.8, 1.5
origin = (-120.5, -140.25, -300.0)

def make_slice(
    z, sop_uid, ipp,
    iop=(1.0, 0.0, 0.0, 0.0, 1.0, 0.0),
    instance_number=1,
    slope=1.0,
    intercept=-1024.0,
    for_uid=FOR_UID,
    ts_uid=str(ExplicitVRLittleEndian),
    sop_class=str(CTImageStorage),
    modality="CT",
    num_frames=None,
    encapsulated=False,
):
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(sop_class)
    fm.MediaStorageSOPInstanceUID = UID(sop_uid)
    fm.TransferSyntaxUID = UID(ts_uid)
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")
    ds = FileDataset("", {}, file_meta=fm, preamble=b"\\0" * 128)
    ds.PatientID = "SYNTH-MS12"
    ds.Modality = modality
    ds.SOPClassUID = UID(sop_class)
    ds.SOPInstanceUID = UID(sop_uid)
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(SERIES_UID)
    ds.FrameOfReferenceUID = UID(for_uid)
    ds.InstanceNumber = instance_number
    ds.ImagePositionPatient = [float(v) for v in ipp]
    ds.ImageOrientationPatient = [float(v) for v in iop]
    ds.PixelSpacing = [float(dy), float(dx)]
    ds.SliceThickness = 2.5
    ds.Rows = ny
    ds.Columns = nx
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 16
    ds.BitsStored = 16
    ds.HighBit = 15
    ds.PixelRepresentation = 1
    ds.RescaleSlope = float(slope)
    ds.RescaleIntercept = float(intercept)
    # Include Display Window/Level tags to prove they do NOT alter stored raw int16 samples!
    ds.WindowCenter = 40.0
    ds.WindowWidth = 400.0
    if num_frames is not None:
        ds.NumberOfFrames = num_frames
    yy, xx = np.mgrid[0:ny, 0:nx]
    plane = (1000 + z * 50 + yy * 3 + xx).astype("<i2")
    plane[0, 0] = -2000
    if encapsulated:
        ds.PixelData = encapsulate([b"\\x00\\x01\\x02\\x03"])
    else:
        ds.PixelData = plane.tobytes(order="C")
    return ds, plane

# 1. Valid shuffled CT series (per-slice varying RescaleIntercept, descending InstanceNumber)
shuf_dir = root / "shuffled"
shuf_dir.mkdir(parents=True)
vol = np.empty((nz, ny, nx), dtype="<i2", order="C")
raw_items = []
for z in range(nz):
    intercept = -1024.0 if (z % 2 == 0) else -1000.0
    ds, plane = make_slice(
        z,
        f"1.2.826.0.1.3680043.8.498.7110.{z+1}",
        (origin[0], origin[1], origin[2] + z * dz),
        instance_number=200 - z,
        slope=1.0,
        intercept=intercept,
    )
    vol[z] = plane
    tmp = root / f"_tmp_{z}.dcm"
    pydicom.dcmwrite(tmp, ds, enforce_file_format=True)
    raw_items.append(tmp.read_bytes())
    tmp.unlink()

rng = random.Random(20261215)
perm = list(range(nz))
rng.shuffle(perm)
for idx, orig_z in enumerate(perm):
    (shuf_dir / f"rand_{idx:03d}.dcm").write_bytes(raw_items[orig_z])

# 2. Duplicate slice position
dup_dir = root / "duplicate"
dup_dir.mkdir()
for idx, z_pos in enumerate([0, 1, 1, 2]):
    ds, _ = make_slice(idx, f"1.2.826.0.1.3680043.8.498.7120.{idx}", (0.0, 0.0, z_pos * dz))
    pydicom.dcmwrite(dup_dir / f"d{idx}.dcm", ds, enforce_file_format=True)

# 3. Missing slice gap
gap_dir = root / "missing_gap"
gap_dir.mkdir()
for z in [0, 1, 3, 4]:
    ds, _ = make_slice(z, f"1.2.826.0.1.3680043.8.498.7130.{z}", (0.0, 0.0, z * dz))
    pydicom.dcmwrite(gap_dir / f"g{z}.dcm", ds, enforce_file_format=True)

# 4. Irregular spacing
irreg_dir = root / "irregular"
irreg_dir.mkdir()
for idx, z_mm in enumerate([0.0, 1.5, 3.4, 4.9]):
    ds, _ = make_slice(idx, f"1.2.826.0.1.3680043.8.498.7140.{idx}", (0.0, 0.0, z_mm))
    pydicom.dcmwrite(irreg_dir / f"i{idx}.dcm", ds, enforce_file_format=True)

# 5. Gantry tilt / lateral drift
tilt_dir = root / "tilt"
tilt_dir.mkdir()
for z in range(4):
    ds, _ = make_slice(z, f"1.2.826.0.1.3680043.8.498.7150.{z}", (0.0, z * 0.4, z * dz))
    pydicom.dcmwrite(tilt_dir / f"t{z}.dcm", ds, enforce_file_format=True)

# 6. IOP change
iop_dir = root / "iop_change"
iop_dir.mkdir()
for z in range(3):
    iop = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0) if z < 2 else (0.0, 1.0, 0.0, -1.0, 0.0, 0.0)
    ds, _ = make_slice(z, f"1.2.826.0.1.3680043.8.498.7160.{z}", (0.0, 0.0, z * dz), iop=iop)
    pydicom.dcmwrite(iop_dir / f"o{z}.dcm", ds, enforce_file_format=True)

# 7. Multiple FrameOfReferenceUID
mfor_dir = root / "multi_for"
mfor_dir.mkdir()
for z in range(3):
    fuid = FOR_UID if z < 2 else f"{FOR_UID}.99"
    ds, _ = make_slice(z, f"1.2.826.0.1.3680043.8.498.7170.{z}", (0.0, 0.0, z * dz), for_uid=fuid)
    pydicom.dcmwrite(mfor_dir / f"f{z}.dcm", ds, enforce_file_format=True)

# 8. Enhanced multi-frame CT
mf_dir = root / "multiframe"
mf_dir.mkdir()
for z in range(2):
    ds, _ = make_slice(z, f"1.2.826.0.1.3680043.8.498.7180.{z}", (0.0, 0.0, z * dz), sop_class=ENHANCED_CT, num_frames=4)
    pydicom.dcmwrite(mf_dir / f"m{z}.dcm", ds, enforce_file_format=True)

# 9. Compressed TransferSyntaxUID (JPEG2000)
comp_dir = root / "compressed"
comp_dir.mkdir()
for z in range(2):
    ds, _ = make_slice(z, f"1.2.826.0.1.3680043.8.498.7190.{z}", (0.0, 0.0, z * dz), ts_uid="1.2.840.10008.1.2.4.90", encapsulated=True)
    pydicom.dcmwrite(comp_dir / f"c{z}.dcm", ds, enforce_file_format=True)

# 10. Non-DICOM files
non_dcm_dir = root / "non_dicom"
non_dcm_dir.mkdir()
(non_dcm_dir / "bad0.dcm").write_bytes(b"definitely-not-dicom-0")
(non_dcm_dir / "bad1.dcm").write_bytes(b"definitely-not-dicom-1")

# 11. Non-CT modality
non_ct_dir = root / "non_ct"
non_ct_dir.mkdir()
for z in range(2):
    ds, _ = make_slice(z, f"1.2.826.0.1.3680043.8.498.7200.{z}", (0.0, 0.0, z * dz), modality="MR")
    pydicom.dcmwrite(non_ct_dir / f"mr{z}.dcm", ds, enforce_file_format=True)

raw_sha = hashlib.sha256(vol.tobytes(order="C")).hexdigest()
sx, sy = 5, 7
raw0 = int(vol[0, sy, sx])
raw1 = int(vol[1, sy, sx])
print(json.dumps({
    "shuffledDir": str(shuf_dir),
    "duplicateDir": str(dup_dir),
    "missingGapDir": str(gap_dir),
    "irregularSpacingDir": str(irreg_dir),
    "gantryTiltDir": str(tilt_dir),
    "iopChangeDir": str(iop_dir),
    "multiForDir": str(mfor_dir),
    "multiframeDir": str(mf_dir),
    "compressedDir": str(comp_dir),
    "nonDicomDir": str(non_dcm_dir),
    "nonCtDir": str(non_ct_dir),
    "expectedSlice0OriginLPS": [origin[0], origin[1], origin[2]],
    "expectedSlice1OriginLPS": [origin[0], origin[1], origin[2] + dz],
    "expectedSampleSlice0": {"x": sx, "y": sy, "raw": raw0, "hu": raw0 - 1024.0, "slope": 1.0, "intercept": -1024.0},
    "expectedSampleSlice1": {"x": sx, "y": sy, "raw": raw1, "hu": raw1 - 1000.0, "slope": 1.0, "intercept": -1000.0},
    "expectedCtRawSha256": raw_sha,
}))
`
  const stdout = execFileSync(resolveVenvPython(), ["-c", pythonScript, outRoot], {
    encoding: "utf8",
    timeout: 60_000,
  })
  return JSON.parse(stdout)
}

async function captureCli(
  argv: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...argv],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          ...env,
        },
      },
    )
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }
  }
}

function assertNoPathLeaks(obj: unknown): void {
  const serialized = typeof obj === "string" ? obj : JSON.stringify(obj)
  expect(containsLocalFilesystemPath(serialized)).toBe(false)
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

describe("MS-12 End-to-End CT DICOM Import, Streaming Upload Staging, Range Slice Probe & Fault Isolation", () => {
  it("imports identical shuffled CT via CLI directory and browser streaming POST /v1/uploads, survives cache wipe & restart, and reads axial slices via Range", async () => {
    const fixtureRoot = makeTempDir("ms12-fixtures-")
    const wsDir = makeTempDir("ms12-ws-")
    const outDir = makeTempDir("ms12-cli-out-")
    const fixtures = synthesizeCtFixtures(fixtureRoot)

    const browserOrigin = "http://127.0.0.1:43103"
    const svc1 = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms12-e2e",
      hostName: "ms12-test",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [fixtureRoot],
      initialCredentials: [
        {
          token: "ms12_cli_token_alpha_001",
          principal: {
            actorId: "cli-researcher",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms12-e2e"],
            allowedProjects: ["ws-ms12-e2e:*"],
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
          token: "ms12_browser_session_001",
          principal: {
            actorId: "browser-researcher",
            principalKind: "browser",
            origin: browserOrigin,
            allowedWorkspaces: ["ws-ms12-e2e"],
            allowedProjects: ["ws-ms12-e2e:proj-ct"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc1)

    // Verify GET /v1/schemas exposes MS-12 schemas and study.import is discoverable
    const schemasRes = await fetch(`${svc1.baseUrl}/v1/schemas`)
    expect(schemasRes.status).toBe(200)
    const schemasBody = (await schemasRes.json()) as {
      data: { schemas: Record<string, unknown> }
    }
    expect(schemasBody.data.schemas.UploadSession).toBeDefined()
    expect(schemasBody.data.schemas.StudyImportInput).toBeDefined()
    expect(schemasBody.data.schemas.StudyImportOutput).toBeDefined()
    expect(schemasBody.data.schemas.CtVolumePayload).toBeDefined()
    expect(schemasBody.data.schemas.WorkerDicomDecodeCtRequest).toBeDefined()

    const cliSdk = createClient({
      baseUrl: svc1.baseUrl,
      token: "ms12_cli_token_alpha_001",
      workspaceId: "ws-ms12-e2e",
    })
    const ops = await cliSdk.listOperations()
    expect(ops.some((o) => o.id === "study.import")).toBe(true)

    await cliSdk.projects.create({
      projectId: "proj-ct",
      name: "CT Liver Cohort",
      idempotencyKey: "create-proj-ct",
    })

    // --- Path A: CLI directory import (`medical study import --path ... --wait --json`) ---
    const cliEnv = {
      MS_SERVICE_URL: svc1.baseUrl,
      MS_TOKEN: "ms12_cli_token_alpha_001",
      MS_WORKSPACE_ID: "ws-ms12-e2e",
      MS_PROJECT_ID: "proj-ct",
    }
    const cliImport = await captureCli(
      [
        "study",
        "import",
        "--path",
        fixtures.shuffledDir,
        "--name",
        "CLI Shuffled CT",
        "--idempotency-key",
        "cli-import-ct-01",
        "--wait",
        "--json",
      ],
      cliEnv,
    )
    expect(cliImport.code).toBe(0)
    assertNoPathLeaks(cliImport.stdout)
    const cliImportJson = JSON.parse(cliImport.stdout) as {
      ok: boolean
      data: {
        status: string
        result: {
          study: { id: string; revision: number }
          volume: { id: string; revision: number }
          ctRawBinarySha256: string
          sourceSeriesDigestSha256: string
          regularGrid: unknown
          arrayDescriptor: unknown
          computeAsset: { assetId: string; sha256: string; byteLength: number }
          rawSliceCount: number
          sliceRescale: Array<{
            zIndex: number
            slope: number
            intercept: number
            sopInstanceUid: string
            rawAssetId: string
          }>
        }
      }
    }
    expect(cliImportJson.ok).toBe(true)
    expect(cliImportJson.data.status).toBe("succeeded")
    const cliOut = cliImportJson.data.result
    expect(cliOut.ctRawBinarySha256).toBe(fixtures.expectedCtRawSha256)
    expect(cliOut.rawSliceCount).toBe(6)
    expect(cliOut.sliceRescale).toHaveLength(6)

    // Replay same CLI idempotency key -> exact replay, 0 duplicate studies/volumes
    const cliReplay = await captureCli(
      [
        "study",
        "import",
        "--path",
        fixtures.shuffledDir,
        "--name",
        "CLI Shuffled CT",
        "--idempotency-key",
        "cli-import-ct-01",
        "--wait",
        "--json",
      ],
      cliEnv,
    )
    expect(cliReplay.code).toBe(0)
    expect(JSON.parse(cliReplay.stdout).replayed).toBe(true)

    // --- Path B: Browser-style streaming POST /v1/uploads + study.import ---
    const browserSdk = createClient({
      baseUrl: svc1.baseUrl,
      sessionToken: "ms12_browser_session_001",
      origin: browserOrigin,
      workspaceId: "ws-ms12-e2e",
      projectId: "proj-ct",
    })
    const uploadSession = await browserSdk.uploads.createSession({
      projectId: "proj-ct",
      ttlSeconds: 300,
    })
    assertNoPathLeaks(uploadSession)
    expect(uploadSession.uploadSessionId).toMatch(/^upl-/)

    const shuffledFiles = readdirSync(fixtures.shuffledDir).sort()
    for (const fileName of shuffledFiles) {
      const fileBytes = readFileSync(join(fixtures.shuffledDir, fileName))
      const expectedHash = createHash("sha256").update(fileBytes).digest("hex")
      // Stream via ReadableStream in chunks to prove streaming upload (never base64 JSON!)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const mid = Math.floor(fileBytes.byteLength / 2)
          controller.enqueue(new Uint8Array(fileBytes.subarray(0, mid)))
          controller.enqueue(new Uint8Array(fileBytes.subarray(mid)))
          controller.close()
        },
      })
      const staged = await browserSdk.uploads.uploadFile(
        uploadSession.uploadSessionId,
        {
          fileName,
          data: stream,
          mediaType: "application/dicom",
        },
      )
      assertNoPathLeaks(staged)
      expect(staged.file.sha256).toBe(expectedHash)
      expect(staged.file.byteLength).toBe(fileBytes.byteLength)
    }

    const inspectedSession = await browserSdk.uploads.getSession(
      uploadSession.uploadSessionId,
    )
    expect(inspectedSession.fileCount).toBe(6)

    const browserProject = browserSdk.projects.open("proj-ct")
    const browserOut = await browserProject.studies.importFromUpload({
      uploadSessionId: uploadSession.uploadSessionId,
      name: "Browser Uploaded Shuffled CT",
      idempotencyKey: "browser-import-ct-01",
    })
    assertNoPathLeaks(browserOut)

    // Assert exact parity between CLI directory import and Browser streaming upload import!
    expect(browserOut.ctRawBinarySha256).toBe(cliOut.ctRawBinarySha256)
    expect(browserOut.sourceSeriesDigestSha256).toBe(
      cliOut.sourceSeriesDigestSha256,
    )
    expect(browserOut.regularGrid).toEqual(cliOut.regularGrid)
    expect(browserOut.arrayDescriptor).toEqual(cliOut.arrayDescriptor)
    expect(browserOut.computeAsset.assetId).toBe(cliOut.computeAsset.assetId)
    expect(browserOut.sliceRescale.map((s) => s.sopInstanceUid)).toEqual(
      cliOut.sliceRescale.map((s) => s.sopInstanceUid),
    )
    expect(browserOut.sliceRescale.map((s) => s.rawAssetId)).toEqual(
      cliOut.sliceRescale.map((s) => s.rawAssetId),
    )

    // Verify Study & CT Volume payloads and raw asset preservation
    const studyDetail = await browserProject.artifacts.getRevision(
      browserOut.study.id,
      browserOut.study.revision,
    )
    const parsedStudy = StudyPayloadSchema.parse(studyDetail.revision.payload)
    expect(parsedStudy.rawSliceCount).toBe(6)
    expect(studyDetail.assets).toHaveLength(6)

    const volDetail = await browserProject.artifacts.getRevision(
      browserOut.volume.id,
      browserOut.volume.revision,
    )
    const parsedVol = CtVolumePayloadSchema.parse(volDetail.revision.payload)
    expect(parsedVol.displayWindowLevelAppliedToRawSamples).toBe(false)
    expect(parsedVol.studyRef).toEqual(browserOut.study)
    expect(volDetail.revision.sources).toEqual([browserOut.study])

    // Read slice 0 via SDK before restart to capture baseline
    const preRestartSlice0 = await browserProject.volumes.readAxialSlice(
      cliOut.volume.id,
      cliOut.volume.revision,
      0,
    )
    expect(preRestartSlice0.httpStatus).toBe(206)
    expect(preRestartSlice0.byteLength).toBe(24 * 16 * 2)

    // --- Wipe cache/derived/ and fully restart Core service (no Studio, no model) ---
    const cacheDerivedDir = join(wsDir, "cache", "derived")
    writeFileSync(join(cacheDerivedDir, "dummy-cache.bin"), Buffer.from("derived"))
    rmSync(cacheDerivedDir, { recursive: true, force: true })
    mkdirSync(cacheDerivedDir, { recursive: true })

    await svc1.stop()
    runningServices.pop()

    const svc2 = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms12-e2e",
      hostName: "ms12-test-restarted",
      port: 0,
      persistentWorker: false,
      allowedImportRoots: [fixtureRoot],
      initialCredentials: [
        {
          token: "ms12_cli_token_restarted_002",
          principal: {
            actorId: "cli-researcher",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms12-e2e"],
            allowedProjects: ["ws-ms12-e2e:proj-ct"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc2)

    // Headless TS SDK Range slice read after cache wipe + restart
    const sdk2 = createClient({
      baseUrl: svc2.baseUrl,
      token: "ms12_cli_token_restarted_002",
      workspaceId: "ws-ms12-e2e",
    })
    const proj2 = sdk2.projects.open("proj-ct")

    const slice0 = await proj2.volumes.readAxialSlice(
      cliOut.volume.id,
      cliOut.volume.revision,
      0,
    )
    const slice1 = await proj2.volumes.readAxialSlice(
      cliOut.volume.id,
      cliOut.volume.revision,
      1,
    )

    expect(slice0.httpStatus).toBe(206)
    expect(slice0.byteLength).toBe(24 * 16 * 2)
    expect(slice0.contentRange).toBe(`bytes 0-${24 * 16 * 2 - 1}/${24 * 16 * 6 * 2}`)
    expect(slice0.rawBytes).toEqual(preRestartSlice0.rawBytes)
    expect(slice0.sliceOriginLPS).toEqual(fixtures.expectedSlice0OriginLPS)
    expect(slice0.rescaleSlope).toBe(fixtures.expectedSampleSlice0.slope)
    expect(slice0.rescaleIntercept).toBe(fixtures.expectedSampleSlice0.intercept)
    expect(
      slice0.sampleHu(
        fixtures.expectedSampleSlice0.x,
        fixtures.expectedSampleSlice0.y,
      ),
    ).toBe(fixtures.expectedSampleSlice0.hu)
    expect(slice0.rawInt16[0]).toBe(-2000) // raw GE corner pad untouched by Window/Level!

    expect(slice1.httpStatus).toBe(206)
    expect(slice1.sliceOriginLPS).toEqual(fixtures.expectedSlice1OriginLPS)
    expect(slice1.rescaleIntercept).toBe(fixtures.expectedSampleSlice1.intercept)
    expect(
      slice1.sampleHu(
        fixtures.expectedSampleSlice1.x,
        fixtures.expectedSampleSlice1.y,
      ),
    ).toBe(fixtures.expectedSampleSlice1.hu)

    // Headless CLI Range slice read after cache wipe + restart -> exact parity with SDK!
    const sliceOutPath = join(outDir, "slice0.int16.bin")
    const cliSlice0 = await captureCli(
      [
        "volume",
        "slice",
        "--volume",
        `${cliOut.volume.id}@${cliOut.volume.revision}`,
        "--index",
        "0",
        "--sample-xy",
        `${fixtures.expectedSampleSlice0.x},${fixtures.expectedSampleSlice0.y}`,
        "--out",
        sliceOutPath,
        "--json",
      ],
      {
        MS_SERVICE_URL: svc2.baseUrl,
        MS_TOKEN: "ms12_cli_token_restarted_002",
        MS_WORKSPACE_ID: "ws-ms12-e2e",
        MS_PROJECT_ID: "proj-ct",
      },
    )
    expect(cliSlice0.code).toBe(0)
    assertNoPathLeaks(cliSlice0.stdout)
    const cliSliceJson = JSON.parse(cliSlice0.stdout) as {
      ok: boolean
      data: {
        httpStatus: number
        byteLength: number
        sliceOriginLPS: [number, number, number]
        sliceSha256: string
        sample: { rawValue: number; hu: number }
      }
    }
    expect(cliSliceJson.ok).toBe(true)
    expect(cliSliceJson.data.httpStatus).toBe(206)
    expect(cliSliceJson.data.byteLength).toBe(slice0.byteLength)
    expect(cliSliceJson.data.sliceOriginLPS).toEqual(slice0.sliceOriginLPS)
    expect(cliSliceJson.data.sample.rawValue).toBe(
      fixtures.expectedSampleSlice0.raw,
    )
    expect(cliSliceJson.data.sample.hu).toBe(fixtures.expectedSampleSlice0.hu)
    expect(readFileSync(sliceOutPath)).toEqual(Buffer.from(slice0.rawBytes))
  }, 60_000)

  it("explicitly rejects every negative geometry/format/auth/expiry/interruption/ENOSPC case with zero partial artifacts and zero path leaks", async () => {
    const fixtureRoot = makeTempDir("ms12-neg-fixtures-")
    const outsideRoot = makeTempDir("ms12-neg-outside-")
    const wsDir = makeTempDir("ms12-neg-ws-")
    const fixtures = synthesizeCtFixtures(fixtureRoot)

    let fakeNowMs = Date.parse("2026-12-15T14:00:00.000Z")
    let faultHooks: StoreFaultHooks | undefined

    const svc = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms12-neg",
      hostName: "ms12-neg-test",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [fixtureRoot],
      nowMs: () => fakeNowMs,
      getFaultHooks: () => faultHooks,
      initialCredentials: [
        {
          token: "ms12_neg_actor_a",
          principal: {
            actorId: "actor-a",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms12-neg"],
            allowedProjects: ["ws-ms12-neg:proj-a", "ws-ms12-neg:proj-b"],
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
        {
          token: "ms12_neg_actor_b",
          principal: {
            actorId: "actor-b",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms12-neg"],
            allowedProjects: ["ws-ms12-neg:proj-b"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc)

    const mounted = svc.workspaceRegistry.getMountedWorkspace("ws-ms12-neg")
    mounted.store.createProject({ projectId: "proj-a", name: "Project A" })
    mounted.store.createProject({ projectId: "proj-b", name: "Project B" })

    const sdkA = createClient({
      baseUrl: svc.baseUrl,
      token: "ms12_neg_actor_a",
      workspaceId: "ws-ms12-neg",
    })
    const sdkB = createClient({
      baseUrl: svc.baseUrl,
      token: "ms12_neg_actor_b",
      workspaceId: "ws-ms12-neg",
    })
    const projA = sdkA.projects.open("proj-a")
    const projB = sdkB.projects.open("proj-b")

    // Seed one valid committed study+volume FIRST so we prove failed imports & ENOSPC NEVER corrupt existing data!
    const baseline = await projA.studies.importFromDirectory({
      directoryPath: fixtures.shuffledDir,
      name: "Baseline Committed CT",
      idempotencyKey: "neg-baseline-ok",
    })
    expect(baseline.ctRawBinarySha256).toBe(fixtures.expectedCtRawSha256)
    const baselineArtifactCount = mounted.store.listArtifacts({
      projectId: "proj-a",
    }).length
    expect(baselineArtifactCount).toBe(2)

    // 1. Unauthorized directory outside allowedImportRoots -> 403 PERMISSION_DENIED, zero path leaks
    try {
      await projA.studies.importFromDirectory({
        directoryPath: outsideRoot,
        idempotencyKey: "neg-outside-root",
      })
      expect.unreachable("Expected PERMISSION_DENIED")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.code).toBe("PERMISSION_DENIED")
      expect(apiErr.httpStatus).toBe(403)
      assertNoPathLeaks(apiErr.toJSON())
    }

    // 2. Geometry & format negative matrix (all rejected with exact code & details.reason, zero partial artifacts!)
    const matrix: Array<{
      label: string
      dir: string
      expectedCode: string
      expectedReason?: string
    }> = [
      {
        label: "duplicate_slice",
        dir: fixtures.duplicateDir,
        expectedCode: "SPATIAL_MISMATCH",
        expectedReason: "DUPLICATE_SLICE_POSITION",
      },
      {
        label: "missing_gap",
        dir: fixtures.missingGapDir,
        expectedCode: "SPATIAL_MISMATCH",
        expectedReason: "MISSING_SLICE_GAP",
      },
      {
        label: "irregular_spacing",
        dir: fixtures.irregularSpacingDir,
        expectedCode: "SPATIAL_MISMATCH",
        expectedReason: "IRREGULAR_SLICE_SPACING",
      },
      {
        label: "gantry_tilt",
        dir: fixtures.gantryTiltDir,
        expectedCode: "SPATIAL_MISMATCH",
        expectedReason: "GANTRY_TILT_OR_LATERAL_DRIFT",
      },
      {
        label: "iop_change",
        dir: fixtures.iopChangeDir,
        expectedCode: "SPATIAL_MISMATCH",
        expectedReason: "IOP_CHANGE_DETECTED",
      },
      {
        label: "multi_for",
        dir: fixtures.multiForDir,
        expectedCode: "SPATIAL_MISMATCH",
        expectedReason: "MULTIPLE_FRAME_OF_REFERENCE",
      },
      {
        label: "multiframe_ct",
        dir: fixtures.multiframeDir,
        expectedCode: "UNSUPPORTED_FORMAT",
        expectedReason: "UNSUPPORTED_MULTIFRAME_CT",
      },
      {
        label: "compressed_ts",
        dir: fixtures.compressedDir,
        expectedCode: "UNSUPPORTED_FORMAT",
        expectedReason: "UNSUPPORTED_TRANSFER_SYNTAX",
      },
      {
        label: "non_dicom",
        dir: fixtures.nonDicomDir,
        expectedCode: "INVALID_ARGUMENT",
      },
      {
        label: "non_ct",
        dir: fixtures.nonCtDir,
        expectedCode: "UNSUPPORTED_FORMAT",
        expectedReason: "UNSUPPORTED_MODALITY",
      },
    ]

    for (const item of matrix) {
      try {
        await projA.studies.importFromDirectory({
          directoryPath: item.dir,
          idempotencyKey: `neg-case-${item.label}`,
        })
        expect.unreachable(`Expected ${item.label} to fail with ${item.expectedCode}`)
      } catch (err) {
        expect(err).toBeInstanceOf(MedicalSpatialApiError)
        const apiErr = err as MedicalSpatialApiError
        expect(apiErr.code, `Case ${item.label}`).toBe(item.expectedCode)
        if (item.expectedReason) {
          expect(apiErr.details?.reason, `Case ${item.label}`).toBe(
            item.expectedReason,
          )
        }
        assertNoPathLeaks(apiErr.toJSON())
      }
    }

    // 3. Cross-project / cross-actor upload session hijack -> 403 PERMISSION_DENIED
    const sessionA = await sdkA.uploads.createSession({
      projectId: "proj-a",
      ttlSeconds: 30,
    })
    const firstFileName = readdirSync(fixtures.shuffledDir).sort()[0]
    const firstFileBytes = readFileSync(join(fixtures.shuffledDir, firstFileName))
    await sdkA.uploads.uploadFile(sessionA.uploadSessionId, {
      fileName: firstFileName,
      data: firstFileBytes,
    })

    // Actor B trying to inspect, upload into, or import Actor A's upload session -> 403
    await expect(
      sdkB.uploads.getSession(sessionA.uploadSessionId),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })
    await expect(
      sdkB.uploads.uploadFile(sessionA.uploadSessionId, {
        fileName: "hijack.dcm",
        data: firstFileBytes,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })
    await expect(
      projB.studies.importFromUpload({
        uploadSessionId: sessionA.uploadSessionId,
        idempotencyKey: "neg-hijack-import",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // 4. Interrupted / incomplete upload (only 1 file uploaded, or 0-byte upload) -> INVALID_ARGUMENT
    await expect(
      sdkA.uploads.uploadFile(sessionA.uploadSessionId, {
        fileName: "empty.dcm",
        data: new Uint8Array(0),
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "EMPTY_UPLOAD" },
    })

    await expect(
      projA.studies.importFromUpload({
        uploadSessionId: sessionA.uploadSessionId,
        idempotencyKey: "neg-incomplete-upload",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "INCOMPLETE_UPLOAD" },
    })

    // 5. Expired uploadSessionId -> rejected BEFORE worker execution with INVALID_ARGUMENT / UPLOAD_EXPIRED
    fakeNowMs += 31_000
    await expect(
      projA.studies.importFromUpload({
        uploadSessionId: sessionA.uploadSessionId,
        idempotencyKey: "neg-expired-upload",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      httpStatus: 400,
      details: { reason: "UPLOAD_EXPIRED" },
    })

    // 6. Simulated ENOSPC during study.import staging -> LIMIT_EXCEEDED, ZERO new artifacts published, baseline intact!
    faultHooks = { simulateEnospc: true }
    try {
      await projA.studies.importFromDirectory({
        directoryPath: fixtures.shuffledDir,
        name: "Should Fail ENOSPC",
        idempotencyKey: "neg-enospc-import",
      })
      expect.unreachable("Expected ENOSPC LIMIT_EXCEEDED")
    } catch (err) {
      expect(err).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = err as MedicalSpatialApiError
      expect(apiErr.code).toBe("LIMIT_EXCEEDED")
      expect(apiErr.details?.errno).toBe("ENOSPC")
      assertNoPathLeaks(apiErr.toJSON())
    } finally {
      faultHooks = undefined
    }

    // Verify ZERO partial studies or volumes were added across ALL negative cases!
    expect(mounted.store.listArtifacts({ projectId: "proj-a" })).toHaveLength(
      baselineArtifactCount,
    )
    expect(mounted.store.listArtifacts({ projectId: "proj-b" })).toHaveLength(0)

    // Baseline committed volume is 100% intact and readable via Range!
    const baselineSlice = await projA.volumes.readAxialSlice(
      baseline.volume.id,
      baseline.volume.revision,
      0,
    )
    expect(
      baselineSlice.sampleHu(
        fixtures.expectedSampleSlice0.x,
        fixtures.expectedSampleSlice0.y,
      ),
    ).toBe(fixtures.expectedSampleSlice0.hu)

    // Store integrity verification passes with 0 errors
    expect(mounted.store.verifyWorkspace().ok).toBe(true)
  }, 90_000)

  it("enforces upload quotas under concurrent HTTP uploads, rejects Windows ADS/reserved/dot filenames with 400 and zero disk files, and returns 403 for unauthorized workspaceId without leaking mount status", async () => {
    const wsDir = makeTempDir("ms12-http-sec-")
    const svc = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms12-sec",
      hostName: "ms12-sec-test",
      port: 0,
      persistentWorker: false,
      uploadLimits: {
        maxBytes: 1000,
        maxFileBytes: 800,
        maxFiles: 2,
      },
      initialCredentials: [
        {
          token: "ms12_sec_actor_token",
          principal: {
            actorId: "sec-actor",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms12-sec"],
            allowedProjects: ["ws-ms12-sec:proj-sec"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
            ],
          },
        },
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc)

    const mounted = svc.workspaceRegistry.getMountedWorkspace("ws-ms12-sec")
    mounted.store.createProject({ projectId: "proj-sec", name: "Sec Project" })

    const sdk = createClient({
      baseUrl: svc.baseUrl,
      token: "ms12_sec_actor_token",
      workspaceId: "ws-ms12-sec",
    })

    // 1. Unsafe filenames over HTTP (foo:bar.dcm, C:evil.dcm, .hidden.dcm) -> HTTP 400 INVALID_ARGUMENT, zero files on disk
    const nameSess = await sdk.uploads.createSession({
      projectId: "proj-sec",
      ttlSeconds: 300,
    })
    for (const unsafeName of ["foo:bar.dcm", "C:evil.dcm", ".hidden.dcm"]) {
      await expect(
        sdk.uploads.uploadFile(nameSess.uploadSessionId, {
          fileName: unsafeName,
          data: new Uint8Array([1, 2, 3, 4]),
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        httpStatus: 400,
        details: { reason: "INVALID_FILE_NAME" },
      })
    }
    const nameFilesDir = join(
      mounted.store.paths.rootDir,
      "staging",
      "uploads",
      nameSess.uploadSessionId,
      "files",
    )
    expect(readdirSync(nameFilesDir)).toEqual([])

    // 2. Concurrent HTTP uploads race: 3 x 600 B into maxBytes=1000, maxFiles=2
    const raceSess = await sdk.uploads.createSession({
      projectId: "proj-sec",
      ttlSeconds: 300,
    })
    const payload600 = new Uint8Array(600).fill(0x5a)
    const results = await Promise.allSettled([
      sdk.uploads.uploadFile(raceSess.uploadSessionId, {
        fileName: "slice_1.dcm",
        data: payload600,
      }),
      sdk.uploads.uploadFile(raceSess.uploadSessionId, {
        fileName: "slice_2.dcm",
        data: payload600,
      }),
      sdk.uploads.uploadFile(raceSess.uploadSessionId, {
        fileName: "slice_3.dcm",
        data: payload600,
      }),
    ])
    const succeeded = results.filter((r) => r.status === "fulfilled")
    const failed = results.filter((r) => r.status === "rejected")
    expect(succeeded.length).toBe(1)
    expect(failed.length).toBe(2)
    for (const f of failed) {
      expect(f.reason).toBeInstanceOf(MedicalSpatialApiError)
      expect((f.reason as MedicalSpatialApiError).code).toBe("LIMIT_EXCEEDED")
      expect((f.reason as MedicalSpatialApiError).httpStatus).toBe(422)
    }

    const inspected = await sdk.uploads.getSession(raceSess.uploadSessionId)
    expect(inspected.fileCount).toBe(1)
    expect(inspected.totalBytes).toBe(600)
    const raceFilesDir = join(
      mounted.store.paths.rootDir,
      "staging",
      "uploads",
      raceSess.uploadSessionId,
      "files",
    )
    expect(readdirSync(raceFilesDir)).toEqual(
      inspected.files.map((f) => f.fileName),
    )

    // 3. Unauthorized workspaceId query param returns 403 PERMISSION_DENIED without leaking whether workspace is mounted
    await expect(
      sdk.uploads.getSession(raceSess.uploadSessionId, {
        workspaceId: "ws-secret-unmounted",
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      httpStatus: 403,
    })
    await expect(
      sdk.uploads.uploadFile(raceSess.uploadSessionId, {
        fileName: "ok.dcm",
        data: new Uint8Array([1, 2, 3, 4]),
        workspaceId: "ws-secret-unmounted",
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      httpStatus: 403,
    })
  }, 30_000)
})

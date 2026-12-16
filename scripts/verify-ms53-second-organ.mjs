#!/usr/bin/env node
/**
 * MS-53 (#55, SP-02.f) — Dual-Organ Generalization Verification Runner
 *
 * Executes the EXACT SAME organ-agnostic public SDK & CLI workflow on:
 *   Case 1 (Default Liver): TCIA Colorectal-Liver-Metastases CRLM-CT-1005 (CC BY 4.0)
 *   Case 2 (Second Organ):  TCIA/NCI IDC NSCLC-Radiomics LUNG1-215 (CC BY 3.0)
 *
 * Proves ZERO organ-specific branches, hardcoded labels, or fixed slice-count assumptions,
 * compares explicit lossy resampling error vs exact same-grid metrics, verifies NIfTI/SEG/VTP
 * export round-trips (XOR == 0) via both Core re-import and independent SimpleITK/pydicom/VTK
 * readback, and verifies AC3 exclusion guards on screened incompatible public candidates.
 */

import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  ExportInspectOutputSchema,
  SERVICE_PERMISSIONS,
  SpatialCompareGridsOutputSchema,
  SpatialVolumeOutputSchema,
  containsLocalFilesystemPath,
} from "../packages/contracts/dist/index.js"
import { MedicalSpatialApiError, createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

function parseArgs(argv) {
  const args = {}
  for (let i = 2; i < argv.length; i += 1) {
    const k = argv[i]
    if (k.startsWith("--") && i + 1 < argv.length) {
      args[k.slice(2)] = argv[i + 1]
      i += 1
    }
  }
  return args
}

function resolveVenvPython() {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function resolveScratchDataRoot() {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data"),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return candidates[0]
}

function resolveCaseDir(explicitDir, fallbackSubpath) {
  const dir = explicitDir
    ? resolve(explicitDir)
    : resolve(resolveScratchDataRoot(), fallbackSubpath)
  const ctDir = resolve(dir, "ct")
  const segDir = resolve(dir, "seg")
  if (!existsSync(ctDir) || !existsSync(segDir)) {
    throw new Error(`Missing ct/ or seg/ directory for case (${fallbackSubpath}).`)
  }
  const segFiles = readdirSync(segDir).filter((f) => f.toLowerCase().endsWith(".dcm"))
  if (segFiles.length === 0) {
    throw new Error(`No .dcm SEG file found in seg/ for case (${fallbackSubpath}).`)
  }
  return { rootDir: dir, ctDir, segFile: resolve(segDir, segFiles[0]) }
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function hasLeakedPathInJson(value) {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some((item) => hasLeakedPathInJson(item))
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((entry) => hasLeakedPathInJson(entry))
  }
  return false
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`)
}

async function runCliSubprocess(args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_DIST, ...args], {
      cwd: REPO_ROOT,
      timeout: 180_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, ...(env ?? {}) },
    })
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    }
  }
}

function mapVoxelToLPS(grid, i, j, k) {
  const m = grid.voxelToWorld
  return [
    m[0] * i + m[1] * j + m[2] * k + m[3],
    m[4] * i + m[5] * j + m[6] * k + m[7],
    m[8] * i + m[9] * j + m[10] * k + m[11],
  ]
}

function gridSpacingXYZ(grid) {
  const m = grid.voxelToWorld
  return [
    Math.hypot(m[0], m[4], m[8]),
    Math.hypot(m[1], m[5], m[9]),
    Math.hypot(m[2], m[6], m[10]),
  ]
}

function gridVoxelVolumeMm3(grid) {
  const m = grid.voxelToWorld
  return Math.abs(
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
      m[1] * (m[4] * m[10] - m[6] * m[8]) +
      m[2] * (m[4] * m[9] - m[5] * m[8]),
  )
}

function buildShiftedIsotropicTargetGrid(sourceGrid, targetSpacingMm) {
  const [nx, ny, nz] = sourceGrid.dimensionsXYZ
  const [sx, sy, sz] = gridSpacingXYZ(sourceGrid)
  const [tx, ty, tz] = targetSpacingMm
  const m = sourceGrid.voxelToWorld
  const ux = [m[0] / sx, m[4] / sx, m[8] / sx]
  const uy = [m[1] / sy, m[5] / sy, m[9] / sy]
  const uz = [m[2] / sz, m[6] / sz, m[10] / sz]

  const origin = [
    m[3] + 0.5 * sx * ux[0] + 0.5 * sy * uy[0] + 0.5 * sz * uz[0],
    m[7] + 0.5 * sx * ux[1] + 0.5 * sy * uy[1] + 0.5 * sz * uz[1],
    m[11] + 0.5 * sx * ux[2] + 0.5 * sy * uy[2] + 0.5 * sz * uz[2],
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

/**
 * Independent external library verification using SimpleITK, pydicom, and VTK.
 * Cross-checks exported NIfTI masks, exported DICOM BINARY SEG, and formal VTP surface.
 */
function runIndependentExternalReadback({ niftiDir, segFile, vtpFile, expectedMesh }) {
  const pyCode = `
import json, pathlib, sys
import numpy as np
import pydicom
import SimpleITK as sitk
import vtk

nifti_dir = pathlib.Path(sys.argv[1])
seg_file = pathlib.Path(sys.argv[2])
vtp_file = pathlib.Path(sys.argv[3])
expected_mesh = json.loads(sys.argv[4])

manifest = json.loads((nifti_dir / "label-manifest.json").read_text(encoding="utf-8"))
nifti_results = []
nifti_arrays = {}
for seg in manifest["segments"]:
    p = nifti_dir / seg["fileName"]
    img = sitk.ReadImage(str(p))
    arr = (sitk.GetArrayFromImage(img) > 0).astype(np.uint8)
    vox = int(np.count_nonzero(arr))
    nifti_arrays[int(seg["segmentNumber"])] = arr
    nifti_results.append({
        "segmentId": seg["segmentId"],
        "segmentNumber": int(seg["segmentNumber"]),
        "label": seg["label"],
        "expectedVoxels": int(seg["voxelCount"]),
        "sitkVoxels": vox,
        "match": vox == int(seg["voxelCount"]),
        "sizeXYZ": list(img.GetSize()),
        "spacingXYZ": [round(float(x), 6) for x in img.GetSpacing()],
    })

# Independent pydicom BINARY SEG frame-by-frame readback compared against SimpleITK NIfTI arrays
ds = pydicom.dcmread(str(seg_file))
assert str(ds.SegmentationType) == "BINARY"
px = ds.pixel_array
if px.ndim == 2:
    px = px[np.newaxis, :, :]
nz, ny, nx = next(iter(nifti_arrays.values())).shape
# Map z from NIfTI LPS origin + spacing via SimpleITK reference image
ref_img = sitk.ReadImage(str(nifti_dir / manifest["segments"][0]["fileName"]))
ref_origin = np.array(ref_img.GetOrigin(), dtype=np.float64)
ref_spacing = np.array(ref_img.GetSpacing(), dtype=np.float64)
ref_dir = np.array(ref_img.GetDirection(), dtype=np.float64).reshape(3, 3)
ref_z_axis = ref_dir[:, 2]

seg_arrays = {int(s.SegmentNumber): np.zeros((nz, ny, nx), dtype=np.uint8) for s in ds.SegmentSequence}
for idx, fg in enumerate(ds.PerFrameFunctionalGroupsSequence):
    snum = int(fg.SegmentIdentificationSequence[0].ReferencedSegmentNumber)
    ipp = np.array([float(v) for v in fg.PlanePositionSequence[0].ImagePositionPatient], dtype=np.float64)
    z_idx = int(round(float(np.dot(ipp - ref_origin, ref_z_axis) / ref_spacing[2])))
    seg_arrays[snum][z_idx] = (px[idx] > 0).astype(np.uint8)

seg_results = []
total_sitk_vs_seg_xor = 0
for s in ds.SegmentSequence:
    snum = int(s.SegmentNumber)
    xor_vox = int(np.count_nonzero(nifti_arrays[snum] ^ seg_arrays[snum]))
    total_sitk_vs_seg_xor += xor_vox
    seg_results.append({
        "segmentNumber": snum,
        "label": str(s.SegmentLabel),
        "pydicomVoxels": int(np.count_nonzero(seg_arrays[snum])),
        "xorVsSitkNifti": xor_vox,
    })

# Independent VTK vtkXMLPolyDataReader readback of formal VTP surface
reader = vtk.vtkXMLPolyDataReader()
reader.SetFileName(str(vtp_file))
reader.Update()
poly = reader.GetOutput()
n_pts = int(poly.GetNumberOfPoints())
n_polys = int(poly.GetNumberOfPolys())
b = [float(x) for x in poly.GetBounds()]
exp_b = expected_mesh["boundsLPS"]
bounds_delta = max(abs(b[i] - exp_b[i]) for i in range(6))
fd = poly.GetFieldData()
field_data = {}
for i in range(fd.GetNumberOfArrays()):
    arr_fd = fd.GetAbstractArray(i)
    name = arr_fd.GetName()
    if arr_fd.GetNumberOfTuples() > 0:
        field_data[name] = str(arr_fd.GetVariantValue(0).ToString())

print(json.dumps({
    "simpleItkVersion": sitk.Version_VersionString(),
    "pydicomVersion": pydicom.__version__,
    "vtkVersion": vtk.vtkVersion.GetVTKVersion(),
    "niftiAllMatch": all(r["match"] for r in nifti_results),
    "niftiSegments": nifti_results,
    "dicomSegType": str(ds.SegmentationType),
    "dicomSegFrames": int(ds.NumberOfFrames),
    "dicomSegTransferSyntax": str(ds.file_meta.TransferSyntaxUID),
    "dicomSegSegments": seg_results,
    "totalSitkVsDicomSegXor": total_sitk_vs_seg_xor,
    "vtp": {
        "vertexCount": n_pts,
        "triangleCount": n_polys,
        "matchesExpectedCounts": (n_pts == expected_mesh["vertexCount"] and n_polys == expected_mesh["triangleCount"]),
        "boundsDeltaMm": round(bounds_delta, 9),
        "coordinateSystem": field_data.get("ms_coordinate_system"),
        "unit": field_data.get("ms_unit"),
        "algorithmId": field_data.get("ms_algorithm_id"),
        "approvalStatus": field_data.get("ms_approval_status"),
    },
}))
`
  const out = execFileSync(
    resolveVenvPython(),
    ["-c", pyCode, niftiDir, segFile, vtpFile, JSON.stringify(expectedMesh)],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  )
  return JSON.parse(out.trim())
}

/**
 * Single organ-agnostic 9-stage public workflow executed identically on BOTH Case 1 & Case 2.
 * ZERO organ-specific branches, ZERO hardcoded label strings, ZERO fixed slice counts.
 */
async function runGenericClinicalOrganWorkflow({
  caseKey,
  caseLabel,
  ctDir,
  segFile,
  targetResampleSpacingMm,
  proj,
  sdk,
  cliEnv,
  scratchOutDir,
}) {
  const t0 = Date.now()
  const trace = []

  // Stage 1: Import DICOM CT + multi-frame BINARY SEG + compareGrids (SDK + CLI)
  const ctRes = await proj.studies.importFromDirectory({
    directoryPath: ctDir,
    idempotencyKey: `${caseKey}-imp-ct`,
  })
  assert(!hasLeakedPathInJson(ctRes), `${caseKey} ct.import leaked host path`)
  const volumeRef = ctRes.volume
  trace.push({ step: 1, op: "study.import", artifact: `${volumeRef.id}@${volumeRef.revision}` })

  const segRes = await proj.segmentations.importFromDirectory({
    volume: volumeRef,
    path: segFile,
    idempotencyKey: `${caseKey}-imp-seg`,
  })
  assert(!hasLeakedPathInJson(segRes), `${caseKey} segmentation.import leaked host path`)
  const segRef = segRes.segmentation
  trace.push({ step: 2, op: "segmentation.import", artifact: `${segRef.id}@${segRef.revision}` })

  const cmpSame = await proj.spatial.compareGrids({ source: segRef, target: volumeRef })
  assert(!hasLeakedPathInJson(cmpSame), `${caseKey} compareGrids leaked host path`)
  assert(cmpSame.sameFrameId && cmpSame.sameDimensions && cmpSame.sameVoxelToWorld && !cmpSame.requiresResample,
    `${caseKey} initial grid alignment failed`)

  const cmpCli = await runCliSubprocess(
    [
      "spatial", "compare-grids",
      "--source", `${segRef.id}@${segRef.revision}`,
      "--target", `${volumeRef.id}@${volumeRef.revision}`,
      "--json",
    ],
    cliEnv,
  )
  assert(cmpCli.exitCode === 0, `${caseKey} CLI compare-grids failed: ${cmpCli.stderr}`)
  const cmpCliParsed = JSON.parse(cmpCli.stdout)
  assert(cmpCliParsed.ok === true, `${caseKey} CLI compare-grids ok !== true`)
  SpatialCompareGridsOutputSchema.parse(cmpCliParsed.data)
  trace.push({ step: 3, op: "spatial.compareGrids (SDK+CLI)", relation: cmpSame.relation, maxCornerDeltaMm: cmpSame.maxCornerDeltaMm })

  const inspected = await proj.segmentations.inspect(segRef.id, segRef.revision)
  assert(!hasLeakedPathInJson(inspected), `${caseKey} segmentation.inspect leaked host path`)
  const volumeGrid = inspected.regularGrid
  const spacing = gridSpacingXYZ(volumeGrid)
  const voxelVolMm3 = gridVoxelVolumeMm3(volumeGrid)
  const frameId = volumeGrid.spatial.frameId

  // Dynamically discover primary (largest) and secondary (smallest non-empty) segments
  const nonEmpty = [...inspected.segments]
    .filter((s) => s.voxelCount > 0 && s.bboxIjk !== null)
    .sort((a, b) => b.voxelCount - a.voxelCount)
  assert(nonEmpty.length >= 2, `${caseKey} requires at least 2 non-empty segments`)
  const primarySeg = nonEmpty[0]
  const secondarySeg = nonEmpty[nonEmpty.length - 1]
  // Pick a third distinct segment if available for surface-to-surface margin distance, else primarySeg
  const tertiarySeg = nonEmpty.length >= 3 ? nonEmpty[nonEmpty.length - 2] : primarySeg

  // Stage 2: Interactive Draft Edit -> Undo -> Redo + history.diff
  const draftRes = await proj.drafts.create({
    base: segRef,
    idempotencyKey: `${caseKey}-draft-create`,
  })
  const draftId = draftRes.draft.draftId
  const [sx0, sx1, sy0, sy1, sz0, sz1] = secondarySeg.bboxIjk
  const editSliceZ = Math.min(
    volumeGrid.dimensionsXYZ[2] - 1,
    Math.max(0, Math.floor((sz0 + sz1) / 2)),
  )
  const targetEditI = sx1 < volumeGrid.dimensionsXYZ[0] ? sx1 : Math.max(0, sx0 - 1)
  const targetEditJ = Math.floor((sy0 + sy1) / 2)
  const strokeLPS = mapVoxelToLPS(volumeGrid, targetEditI, targetEditJ, editSliceZ)
  const brushRadiusMm = Math.max(spacing[0], spacing[1]) * 3.0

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
  const editedRef = strokeRes.head
  const diffEdit = await proj.history.diff({ from: segRef, to: editedRef })
  const secDiff = diffEdit.segments.find((s) => s.segmentId === secondarySeg.segmentId)
  const primDiff = diffEdit.segments.find((s) => s.segmentId === primarySeg.segmentId)
  assert(secDiff && secDiff.addedVoxels > 0, `${caseKey} edit added 0 voxels`)
  assert((primDiff?.addedVoxels ?? 0) === 0 && (primDiff?.removedVoxels ?? 0) === 0,
    `${caseKey} primary segment unexpectedly modified by secondary edit`)

  const undoRes = await proj.drafts.undo({
    draftId,
    expectedHead: editedRef,
    idempotencyKey: `${caseKey}-undo-1`,
  })
  const undoneInspect = await proj.segmentations.inspect(undoRes.head.id, undoRes.head.revision)
  const undoneSec = undoneInspect.segments.find((s) => s.segmentId === secondarySeg.segmentId)
  assert(undoneSec.logicalMaskSha256 === secondarySeg.logicalMaskSha256,
    `${caseKey} undo did not restore exact logicalMaskSha256`)

  const redoRes = await proj.drafts.redo({
    draftId,
    expectedHead: undoRes.head,
    idempotencyKey: `${caseKey}-redo-1`,
  })
  const redoneRef = redoRes.head
  const editedInspect = await proj.segmentations.inspect(editedRef.id, editedRef.revision)
  const redoneInspect = await proj.segmentations.inspect(redoneRef.id, redoneRef.revision)
  const editedSec = editedInspect.segments.find((s) => s.segmentId === secondarySeg.segmentId)
  const redoneSec = redoneInspect.segments.find((s) => s.segmentId === secondarySeg.segmentId)
  assert(redoneSec.logicalMaskSha256 === editedSec.logicalMaskSha256,
    `${caseKey} redo did not restore exact edited logicalMaskSha256`)
  trace.push({
    step: 4,
    op: "draft.create + applyStroke + undo + redo",
    targetSegment: `${secondarySeg.segmentId} (${secondarySeg.label})`,
    sliceZ: editSliceZ,
    addedVoxels: secDiff.addedVoxels,
    undoExactSha: true,
    redoExactSha: true,
  })

  // Stage 3: Volume measurement (SDK on rev 1 + CLI on rev 4)
  const volOrig = await (
    await proj.spatial.volume({
      segmentation: segRef,
      idempotencyKey: `${caseKey}-vol-r1`,
    })
  ).waitForResult()
  const volOrigPrim = volOrig.output.segments.find((s) => s.segmentId === primarySeg.segmentId)
  const volOrigSec = volOrig.output.segments.find((s) => s.segmentId === secondarySeg.segmentId)
  assert(Math.abs(volOrigPrim.volumeMm3 - primarySeg.voxelCount * voxelVolMm3) < 1e-4,
    `${caseKey} primary volume mismatch`)

  const volCli = await runCliSubprocess(
    [
      "spatial", "volume",
      "--segmentation", `${redoneRef.id}@${redoneRef.revision}`,
      "--idempotency-key", `${caseKey}-vol-r4-cli`,
      "--json",
    ],
    cliEnv,
  )
  assert(volCli.exitCode === 0, `${caseKey} CLI spatial volume failed: ${volCli.stderr}`)
  const volCliParsed = JSON.parse(volCli.stdout)
  const volRedone = SpatialVolumeOutputSchema.parse(volCliParsed.data.result)
  const volRedoneSec = volRedone.segments.find((s) => s.segmentId === secondarySeg.segmentId)
  const observedVolDeltaMm3 = volRedoneSec.volumeMm3 - volOrigSec.volumeMm3
  const expectedVolDeltaMm3 = (secDiff.addedVoxels - secDiff.removedVoxels) * voxelVolMm3
  assert(Math.abs(observedVolDeltaMm3 - expectedVolDeltaMm3) < 1e-4,
    `${caseKey} post-edit volume delta mismatch`)
  trace.push({
    step: 5,
    op: "spatial.volume (SDK+CLI)",
    primaryMl: Number(volOrigPrim.volumeMl.toFixed(4)),
    secondaryOrigMl: Number(volOrigSec.volumeMl.toFixed(4)),
    secondaryEditedMl: Number(volRedoneSec.volumeMl.toFixed(4)),
    volDeltaResidualMm3: Number(Math.abs(observedVolDeltaMm3 - expectedVolDeltaMm3).toExponential(3)),
  })

  // Stage 4: Formal 3D Surface Reconstruction + inspectMesh on secondary & tertiary segments
  const meshSecRes = await (
    await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: secondarySeg.segmentId,
      meshRole: "formal",
      includeVtp: true,
      smoothingIterations: 0,
      decimationTargetReduction: 0,
      idempotencyKey: `${caseKey}-mesh-sec`,
    })
  ).waitForResult()
  const meshSecInsp = await proj.spatial.inspectMesh(meshSecRes.output.mesh)
  assert(meshSecInsp.triangleCount > 0 && meshSecInsp.degenerateTriangleCount === 0,
    `${caseKey} meshSec degenerate or empty`)
  assert(meshSecInsp.isHistorical === true, `${caseKey} meshSec should detect rev 1 is superseded`)

  const meshTertRes = await (
    await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: tertiarySeg.segmentId,
      meshRole: "formal",
      includeVtp: true,
      smoothingIterations: 0,
      decimationTargetReduction: 0,
      idempotencyKey: `${caseKey}-mesh-tert`,
    })
  ).waitForResult()
  const meshTertInsp = await proj.spatial.inspectMesh(meshTertRes.output.mesh)
  assert(meshTertInsp.triangleCount > 0 && meshTertInsp.degenerateTriangleCount === 0,
    `${caseKey} meshTert degenerate or empty`)
  trace.push({
    step: 6,
    op: "spatial.reconstruct + inspectMesh",
    meshA: `${secondarySeg.label} (${meshSecInsp.vertexCount}v / ${meshSecInsp.triangleCount}t, deg=0, hist=${meshSecInsp.isHistorical})`,
    meshB: `${tertiarySeg.label} (${meshTertInsp.vertexCount}v / ${meshTertInsp.triangleCount}t, deg=0)`,
  })

  // Stage 5: Point-to-point & exact continuous surface-to-surface distance + inspectDistance
  const [px0, px1, py0, py1, pz0, pz1] = primarySeg.bboxIjk
  const ptALPS = mapVoxelToLPS(volumeGrid, (px0 + px1 - 1) / 2, (py0 + py1 - 1) / 2, (pz0 + pz1 - 1) / 2)
  const ptBLPS = mapVoxelToLPS(volumeGrid, (sx0 + sx1 - 1) / 2, (sy0 + sy1 - 1) / 2, (sz0 + sz1 - 1) / 2)
  const expectedPtDistMm = Math.hypot(ptBLPS[0] - ptALPS[0], ptBLPS[1] - ptALPS[1], ptBLPS[2] - ptALPS[2])

  const annA = await proj.annotations.createPoint({
    label: `${caseKey}_PrimaryCenter`,
    pointLPS: ptALPS,
    frameId,
    referenceArtifact: volumeRef,
    idempotencyKey: `${caseKey}-pt-a`,
  })
  const annB = await proj.annotations.createPoint({
    label: `${caseKey}_SecondaryCenter`,
    pointLPS: ptBLPS,
    frameId,
    referenceArtifact: volumeRef,
    idempotencyKey: `${caseKey}-pt-b`,
  })
  const ptDistRes = await (
    await proj.spatial.distance({
      definition: "point-to-point",
      pointA: { kind: "landmark", annotation: annA.annotation },
      pointB: { kind: "landmark", annotation: annB.annotation },
      idempotencyKey: `${caseKey}-dist-pt`,
    })
  ).waitForResult()
  const ptDistResidualMm = Math.abs(ptDistRes.output.distanceMm - expectedPtDistMm)
  assert(ptDistResidualMm < 1e-6, `${caseKey} point distance residual too large: ${ptDistResidualMm}`)

  const surfDistRes = await (
    await proj.spatial.distance({
      definition: "surface-to-surface",
      meshA: meshSecRes.output.mesh,
      meshB: meshTertRes.output.mesh,
      approximationMode: "exact-continuous-triangle",
      idempotencyKey: `${caseKey}-dist-surf`,
    })
  ).waitForResult()
  const surfDistInsp = await proj.spatial.inspectDistance(surfDistRes.output.measurement)
  const epNorm = Math.hypot(
    surfDistInsp.pointB[0] - surfDistInsp.pointA[0],
    surfDistInsp.pointB[1] - surfDistInsp.pointA[1],
    surfDistInsp.pointB[2] - surfDistInsp.pointA[2],
  )
  assert(Math.abs(epNorm - surfDistInsp.distanceMm) < 1e-4, `${caseKey} surface distance endpoint norm mismatch`)
  trace.push({
    step: 7,
    op: "annotation.createPoint + spatial.distance (pt + surf) + inspectDistance",
    pointDistanceMm: Number(ptDistRes.output.distanceMm.toFixed(6)),
    pointResidualMm: Number(ptDistResidualMm.toExponential(3)),
    surfacePair: `${secondarySeg.label} <-> ${tertiarySeg.label}`,
    surfaceDistanceMm: Number(surfDistInsp.distanceMm.toFixed(6)),
    surfacesIntersect: surfDistInsp.surfacesIntersect,
  })

  // Stage 6: Connected Components (6-face & 26-corner + readMask interior anchor) & Boolean Set Ops
  const comp6 = await (
    await proj.segmentations.components({
      segmentation: segRef,
      segmentId: secondarySeg.segmentId,
      connectivity: "6-face",
      idempotencyKey: `${caseKey}-comp-6`,
    })
  ).waitForResult()
  const comp26 = await (
    await proj.segmentations.components({
      segmentation: segRef,
      segmentId: secondarySeg.segmentId,
      connectivity: "26-corner",
      idempotencyKey: `${caseKey}-comp-26`,
    })
  ).waitForResult()
  const comp6Sum = comp6.output.components.reduce((acc, c) => acc + c.voxelCount, 0)
  assert(comp6Sum === secondarySeg.voxelCount, `${caseKey} components voxel sum mismatch`)
  assert(comp26.output.components.length <= comp6.output.components.length, `${caseKey} 26-conn > 6-conn`)

  const topAnchor = comp6.output.components[0].anchorVoxelIjk
  const anchorMask = await proj.segmentations.readMask(segRef.id, segRef.revision, {
    segmentId: secondarySeg.segmentId,
    roiIjk: [
      topAnchor[0], topAnchor[0] + 1,
      topAnchor[1], topAnchor[1] + 1,
      topAnchor[2], topAnchor[2] + 1,
    ],
  })
  assert(anchorMask.nonEmptyVoxelCount === 1, `${caseKey} component anchor not foreground`)

  const leftOp = { segmentation: segRef, segmentId: primarySeg.segmentId }
  const rightOp = { segmentation: segRef, segmentId: secondarySeg.segmentId }
  const boolUnion = await (await proj.segmentations.union({ left: leftOp, right: rightOp, outputSegmentLabel: `${caseKey}_Union`, idempotencyKey: `${caseKey}-bool-u` })).waitForResult()
  const boolInter = await (await proj.segmentations.intersect({ left: leftOp, right: rightOp, outputSegmentLabel: `${caseKey}_Inter`, idempotencyKey: `${caseKey}-bool-i` })).waitForResult()
  const boolSubAB = await (await proj.segmentations.subtract({ left: leftOp, right: rightOp, outputSegmentLabel: `${caseKey}_SubAB`, idempotencyKey: `${caseKey}-bool-ab` })).waitForResult()
  const boolSubBA = await (await proj.segmentations.subtract({ left: rightOp, right: leftOp, outputSegmentLabel: `${caseKey}_SubBA`, idempotencyKey: `${caseKey}-bool-ba` })).waitForResult()

  const nA = primarySeg.voxelCount
  const nB = secondarySeg.voxelCount
  const nU = boolUnion.output.resultVoxelCount
  const nI = boolInter.output.resultVoxelCount
  const nAB = boolSubAB.output.resultVoxelCount
  const nBA = boolSubBA.output.resultVoxelCount
  assert(nU === nA + nB - nI && nAB + nI === nA && nBA + nI === nB && nAB + nBA + nI === nU,
    `${caseKey} boolean set identity violation`)
  trace.push({
    step: 8,
    op: "segmentation.components + union/intersect/subtract",
    components6: comp6.output.components.length,
    components26: comp26.output.components.length,
    anchorForegroundVerified: true,
    unionVoxels: nU,
    intersectVoxels: nI,
    subABVoxels: nAB,
    subBAVoxels: nBA,
    identitiesExactZeroError: true,
  })

  // Stage 7: LPS Plane Split & Exact Conservation (0-diff same-grid metric!)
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
  const splitSegRef = splitRes.output.segmentation
  const posId = splitRes.output.positive.segmentId
  const negId = splitRes.output.negative.segmentId
  assert(splitRes.output.positive.voxelCount > 0 && splitRes.output.negative.voxelCount > 0,
    `${caseKey} split produced an empty half`)
  assert(splitRes.output.positive.voxelCount + splitRes.output.negative.voxelCount === primarySeg.voxelCount,
    `${caseKey} split voxel sum mismatch`)
  assert(splitRes.output.conservation.volumeSumDeltaMm3 < 1e-6, `${caseKey} split volume conservation drift`)

  const splitUnion = await (
    await proj.segmentations.union({
      left: { segmentation: splitSegRef, segmentId: posId },
      right: { segmentation: splitSegRef, segmentId: negId },
      outputSegmentLabel: `${caseKey}_SplitUnion`,
      idempotencyKey: `${caseKey}-split-u`,
    })
  ).waitForResult()
  const splitInter = await (
    await proj.segmentations.intersect({
      left: { segmentation: splitSegRef, segmentId: posId },
      right: { segmentation: splitSegRef, segmentId: negId },
      outputSegmentLabel: `${caseKey}_SplitInter`,
      idempotencyKey: `${caseKey}-split-i`,
    })
  ).waitForResult()
  assert(splitUnion.output.resultLogicalMaskSha256 === primarySeg.logicalMaskSha256,
    `${caseKey} split union SHA mismatch`)
  assert(splitInter.output.resultVoxelCount === 0, `${caseKey} split intersection non-zero`)
  trace.push({
    step: 9,
    op: "spatial.splitByPlane + independent union/intersect conservation",
    positiveVoxels: splitRes.output.positive.voxelCount,
    negativeVoxels: splitRes.output.negative.voxelCount,
    positiveRatioPct: Number((splitRes.output.positive.geometricRatio * 100).toFixed(2)),
    negativeRatioPct: Number((splitRes.output.negative.geometricRatio * 100).toFixed(2)),
    volumeSumDeltaMm3: splitRes.output.conservation.volumeSumDeltaMm3,
    unionExactShaMatch: true,
    intersectionVoxels: 0,
  })

  // Stage 8: Explicit Lossy Resample onto shifted isotropic 2.0 mm grid vs same-grid exact metrics
  const targetGrid = buildShiftedIsotropicTargetGrid(volumeGrid, targetResampleSpacingMm)
  const resampledRes = await (
    await proj.spatial.resample({
      source: segRef,
      targetGrid,
      interpolation: "nearest",
      outsideValue: 0,
      idempotencyKey: `${caseKey}-resample-iso`,
    })
  ).waitForResult()
  const resampledRef = resampledRes.output.output
  const cmpResampled = await proj.spatial.compareGrids({ source: resampledRef, target: volumeRef })
  assert(cmpResampled.sameFrameId && !cmpResampled.sameVoxelToWorld && cmpResampled.requiresResample,
    `${caseKey} compareGrids failed to report resample difference`)

  const volResampled = await (
    await proj.spatial.volume({
      segmentation: resampledRef,
      idempotencyKey: `${caseKey}-vol-resampled`,
    })
  ).waitForResult()

  // Resample back onto original grid to measure exact lossy round-trip Dice & XOR voxels per primary/secondary segment
  const backRes = await (
    await proj.spatial.resample({
      source: resampledRef,
      targetGridArtifact: volumeRef,
      interpolation: "nearest",
      outsideValue: 0,
      idempotencyKey: `${caseKey}-resample-back`,
    })
  ).waitForResult()
  const backRef = backRes.output.output
  const backInsp = await proj.segmentations.inspect(backRef.id, backRef.revision)

  const resampleMetrics = []
  for (const seg of [primarySeg, secondarySeg]) {
    const origVol = volOrig.output.segments.find((s) => s.segmentId === seg.segmentId)
    const isoVol = volResampled.output.segments.find((s) => s.segmentId === seg.segmentId)
    const backSeg = backInsp.segments.find((s) => s.segmentId === seg.segmentId)
    const rtI = await (await proj.segmentations.intersect({
      left: { segmentation: segRef, segmentId: seg.segmentId },
      right: { segmentation: backRef, segmentId: seg.segmentId },
      outputSegmentLabel: `${caseKey}_RtI_${seg.segmentNumber}`,
      idempotencyKey: `${caseKey}-rti-${seg.segmentNumber}`,
    })).waitForResult()
    const rtS1 = await (await proj.segmentations.subtract({
      left: { segmentation: segRef, segmentId: seg.segmentId },
      right: { segmentation: backRef, segmentId: seg.segmentId },
      outputSegmentLabel: `${caseKey}_RtS1_${seg.segmentNumber}`,
      idempotencyKey: `${caseKey}-rts1-${seg.segmentNumber}`,
    })).waitForResult()
    const rtS2 = await (await proj.segmentations.subtract({
      left: { segmentation: backRef, segmentId: seg.segmentId },
      right: { segmentation: segRef, segmentId: seg.segmentId },
      outputSegmentLabel: `${caseKey}_RtS2_${seg.segmentNumber}`,
      idempotencyKey: `${caseKey}-rts2-${seg.segmentNumber}`,
    })).waitForResult()
    const dice = (2 * rtI.output.resultVoxelCount) / (seg.voxelCount + backSeg.voxelCount)
    const xorVox = rtS1.output.resultVoxelCount + rtS2.output.resultVoxelCount
    const volDeltaMl = isoVol.volumeMl - origVol.volumeMl
    const relDriftPct = (Math.abs(volDeltaMl) / origVol.volumeMl) * 100
    resampleMetrics.push({
      segmentId: seg.segmentId,
      label: seg.label,
      origVoxels: seg.voxelCount,
      origVolumeMl: Number(origVol.volumeMl.toFixed(6)),
      isoVoxels: isoVol.voxelCount,
      isoVolumeMl: Number(isoVol.volumeMl.toFixed(6)),
      volumeDeltaMl: Number(volDeltaMl.toFixed(6)),
      relativeVolumeDriftPct: Number(relDriftPct.toFixed(4)),
      roundTripDice: Number(dice.toFixed(6)),
      roundTripXorVoxels: xorVox,
    })
  }
  trace.push({
    step: 10,
    op: "spatial.resample (shifted 2.0mm iso + round-trip lossy error)",
    targetDimensionsXYZ: targetGrid.dimensionsXYZ,
    originDeltaMm: Number(cmpResampled.originDeltaMm.toFixed(4)),
    metrics: resampleMetrics,
  })

  // Stage 9: Authorized Export (NIfTI, DICOM BINARY SEG, Formal VTP) + Core Re-Import + External SimpleITK/pydicom/VTK Readback
  const niftiExp = await (
    await proj.exports.nifti({
      segmentation: redoneRef,
      compression: "gzip",
      niftiVersion: "nifti-1",
      idempotencyKey: `${caseKey}-exp-nifti`,
    })
  ).waitForResult()
  const segExp = await (
    await proj.exports.seg({
      segmentation: redoneRef,
      omitEmptyFrames: true,
      idempotencyKey: `${caseKey}-exp-seg`,
    })
  ).waitForResult()
  const meshExp = await (
    await proj.exports.mesh({
      mesh: meshSecRes.output.mesh,
      idempotencyKey: `${caseKey}-exp-mesh`,
    })
  ).waitForResult()

  // Verify export.inspect via CLI
  const expCli = await runCliSubprocess(
    ["export", "inspect", "--export", niftiExp.output.exportId, "--json"],
    cliEnv,
  )
  assert(expCli.exitCode === 0, `${caseKey} CLI export inspect failed`)
  const expCliJson = JSON.parse(expCli.stdout)
  ExportInspectOutputSchema.parse(expCliJson.data)

  // Download all exported assets via GET /v1/assets/:assetId & verify SHA-256
  const caseOutDir = join(scratchOutDir, caseKey)
  const niftiOutDir = join(caseOutDir, "nifti")
  mkdirSync(niftiOutDir, { recursive: true })
  const reimportSegments = []
  for (const f of niftiExp.output.files) {
    const asset = await sdk.assets.read(f.asset.assetId)
    assert(sha256Hex(asset.bytes) === f.asset.sha256, `${caseKey} NIfTI asset SHA mismatch`)
    writeFileSync(join(niftiOutDir, f.fileName), asset.bytes)
    if (f.fileName.endsWith(".nii.gz") && f.segmentId) {
      const segMeta = redoneInspect.segments.find((s) => s.segmentId === f.segmentId)
      reimportSegments.push({ segmentId: segMeta.segmentId, label: segMeta.label, fileName: f.fileName })
    }
  }

  const dcmEntry = segExp.output.files.find((f) => f.fileName.endsWith(".dcm"))
  const dcmAsset = await sdk.assets.read(dcmEntry.asset.assetId)
  assert(sha256Hex(dcmAsset.bytes) === dcmEntry.asset.sha256, `${caseKey} SEG asset SHA mismatch`)
  const segOutFile = join(caseOutDir, "exported-seg.dcm")
  writeFileSync(segOutFile, dcmAsset.bytes)

  const vtpEntry = meshExp.output.files.find((f) => f.fileName.endsWith(".vtp"))
  const vtpAsset = await sdk.assets.read(vtpEntry.asset.assetId)
  assert(sha256Hex(vtpAsset.bytes) === vtpEntry.asset.sha256, `${caseKey} VTP asset SHA mismatch`)
  const vtpOutFile = join(caseOutDir, "exported-surface.vtp")
  writeFileSync(vtpOutFile, vtpAsset.bytes)

  // Independent Core re-import of exported NIfTI & DICOM SEG -> XOR == 0 across ALL segments!
  const reimpNifti = await proj.nifti.importMask({
    referenceVolume: volumeRef,
    source: { kind: "path", path: niftiOutDir },
    segments: reimportSegments,
    idempotencyKey: `${caseKey}-reimp-nifti`,
  })
  const reimpSeg = await proj.segmentations.importFromDirectory({
    volume: volumeRef,
    path: segOutFile,
    idempotencyKey: `${caseKey}-reimp-seg`,
  })
  const reimpNiftiInsp = await proj.segmentations.inspect(reimpNifti.segmentation.id, reimpNifti.segmentation.revision)
  const reimpSegInsp = await proj.segmentations.inspect(reimpSeg.segmentation.id, reimpSeg.segmentation.revision)

  let totalCoreNiftiXor = 0
  let totalCoreSegXor = 0
  for (const origSeg of redoneInspect.segments) {
    const nSeg = reimpNiftiInsp.segments.find((s) => s.segmentId === origSeg.segmentId)
    const dSeg = reimpSegInsp.segments.find((s) => s.segmentNumber === origSeg.segmentNumber)
    assert(nSeg && nSeg.logicalMaskSha256 === origSeg.logicalMaskSha256, `${caseKey} NIfTI re-import digest mismatch`)
    assert(dSeg && dSeg.logicalMaskSha256 === origSeg.logicalMaskSha256 && dSeg.label === origSeg.label,
      `${caseKey} DICOM SEG re-import digest/label mismatch`)
    const nd1 = await (await proj.segmentations.subtract({ left: { segmentation: redoneRef, segmentId: origSeg.segmentId }, right: { segmentation: reimpNifti.segmentation, segmentId: nSeg.segmentId }, outputSegmentLabel: `nx1_${origSeg.segmentNumber}`, idempotencyKey: `${caseKey}-nx1-${origSeg.segmentNumber}` })).waitForResult()
    const nd2 = await (await proj.segmentations.subtract({ left: { segmentation: reimpNifti.segmentation, segmentId: nSeg.segmentId }, right: { segmentation: redoneRef, segmentId: origSeg.segmentId }, outputSegmentLabel: `nx2_${origSeg.segmentNumber}`, idempotencyKey: `${caseKey}-nx2-${origSeg.segmentNumber}` })).waitForResult()
    totalCoreNiftiXor += nd1.output.resultVoxelCount + nd2.output.resultVoxelCount

    const sd1 = await (await proj.segmentations.subtract({ left: { segmentation: redoneRef, segmentId: origSeg.segmentId }, right: { segmentation: reimpSeg.segmentation, segmentId: dSeg.segmentId }, outputSegmentLabel: `sx1_${origSeg.segmentNumber}`, idempotencyKey: `${caseKey}-sx1-${origSeg.segmentNumber}` })).waitForResult()
    const sd2 = await (await proj.segmentations.subtract({ left: { segmentation: reimpSeg.segmentation, segmentId: dSeg.segmentId }, right: { segmentation: redoneRef, segmentId: origSeg.segmentId }, outputSegmentLabel: `sx2_${origSeg.segmentNumber}`, idempotencyKey: `${caseKey}-sx2-${origSeg.segmentNumber}` })).waitForResult()
    totalCoreSegXor += sd1.output.resultVoxelCount + sd2.output.resultVoxelCount
  }
  assert(totalCoreNiftiXor === 0 && totalCoreSegXor === 0, `${caseKey} Core re-import XOR !== 0`)

  // Independent external library readback (SimpleITK + pydicom + VTK)
  const externalReadback = runIndependentExternalReadback({
    niftiDir: niftiOutDir,
    segFile: segOutFile,
    vtpFile: vtpOutFile,
    expectedMesh: {
      vertexCount: meshSecInsp.vertexCount,
      triangleCount: meshSecInsp.triangleCount,
      boundsLPS: meshSecInsp.boundsLPS,
    },
  })
  assert(externalReadback.niftiAllMatch, `${caseKey} SimpleITK NIfTI readback mismatch`)
  assert(externalReadback.totalSitkVsDicomSegXor === 0, `${caseKey} SimpleITK vs pydicom SEG XOR !== 0`)
  assert(externalReadback.vtp.matchesExpectedCounts && externalReadback.vtp.boundsDeltaMm < 1e-6,
    `${caseKey} VTK VTP readback mismatch`)

  trace.push({
    step: 11,
    op: "export.nifti + export.seg + export.mesh + Core re-import + SimpleITK/pydicom/VTK readback",
    exportedRevision: `${redoneRef.id}@${redoneRef.revision}`,
    coreNiftiRoundTripXor: totalCoreNiftiXor,
    coreSegRoundTripXor: totalCoreSegXor,
    sitkVsPydicomSegXor: externalReadback.totalSitkVsDicomSegXor,
    vtpBoundsDeltaMm: externalReadback.vtp.boundsDeltaMm,
    niftiManifestSha256: niftiExp.output.manifestAsset.sha256,
    segDcmSha256: dcmEntry.asset.sha256,
    vtpSha256: vtpEntry.asset.sha256,
  })

  return {
    caseKey,
    caseLabel,
    elapsedMs: Date.now() - t0,
    grid: {
      dimensionsXYZ: volumeGrid.dimensionsXYZ,
      spacingXYZ: spacing.map((v) => Number(v.toFixed(6))),
      voxelVolumeMm3: Number(voxelVolMm3.toFixed(6)),
      frameId,
      originLPS: [volumeGrid.voxelToWorld[3], volumeGrid.voxelToWorld[7], volumeGrid.voxelToWorld[11]].map((v) => Number(v.toFixed(4))),
    },
    segments: inspected.segments.map((s) => ({
      segmentId: s.segmentId,
      segmentNumber: s.segmentNumber,
      label: s.label,
      description: s.description ?? null,
      voxelCount: s.voxelCount,
      volumeMl: Number(s.volumeMl.toFixed(6)),
      nonEmptySliceCount: s.nonEmptySliceCount,
      bboxIjk: s.bboxIjk,
      logicalMaskSha256Prefix: s.logicalMaskSha256.slice(0, 16),
    })),
    overlaps: inspected.overlapSummary.map((o) => ({
      segmentLabels: o.segmentLabels,
      overlapVoxelCount: o.overlapVoxelCount,
      relation: o.relation,
    })),
    selectedDynamicRoles: {
      primary: { segmentId: primarySeg.segmentId, label: primarySeg.label, voxelCount: primarySeg.voxelCount },
      secondary: { segmentId: secondarySeg.segmentId, label: secondarySeg.label, voxelCount: secondarySeg.voxelCount },
      tertiary: { segmentId: tertiarySeg.segmentId, label: tertiarySeg.label, voxelCount: tertiarySeg.voxelCount },
    },
    sameGridExactMetrics: {
      compareGridsMaxCornerDeltaMm: cmpSame.maxCornerDeltaMm,
      editUndoExactSha: true,
      editRedoExactSha: true,
      volumeEditDeltaResidualMm3: Number(Math.abs(observedVolDeltaMm3 - expectedVolDeltaMm3).toExponential(3)),
      pointDistanceResidualMm: Number(ptDistResidualMm.toExponential(3)),
      booleanIdentitiesErrorVoxels: 0,
      splitConservationUnionExactSha: true,
      splitConservationIntersectVoxels: 0,
      splitConservationVolumeDeltaMm3: splitRes.output.conservation.volumeSumDeltaMm3,
      exportCoreNiftiXorVoxels: totalCoreNiftiXor,
      exportCoreSegXorVoxels: totalCoreSegXor,
      exportExternalSitkVsSegXorVoxels: externalReadback.totalSitkVsDicomSegXor,
      exportVtpBoundsDeltaMm: externalReadback.vtp.boundsDeltaMm,
    },
    lossyResampleMetrics: {
      targetSpacingMm: targetResampleSpacingMm,
      targetDimensionsXYZ: targetGrid.dimensionsXYZ,
      originDeltaMm: Number(cmpResampled.originDeltaMm.toFixed(4)),
      maxCornerDeltaMm: Number(cmpResampled.maxCornerDeltaMm.toFixed(4)),
      perSegment: resampleMetrics,
    },
    externalReadback,
    trace,
  }
}

async function runAc3ExclusionProbes(proj, scratchDataRoot) {
  const probes = []
  const niftiZeroUnit = resolve(scratchDataRoot, "second-organ", "totalseg-abdomen-nonliver", "example_ct_sm.nii.gz")
  if (existsSync(niftiZeroUnit)) {
    const insp = await proj.nifti.inspectHeader({ source: { kind: "path", path: niftiZeroUnit } })
    assert(insp.valid === false, "Expected TotalSegmentator xyzt_units=0 NIfTI to fail header inspection")
    assert(!hasLeakedPathInJson(insp), "inspectHeader leaked host path")
    probes.push({
      candidate: "TotalSegmentator tests/reference_files/example_ct_sm.nii.gz",
      operation: "nifti.inspectHeader",
      valid: insp.valid,
      code: insp.diagnostic?.code ?? null,
      reason: insp.diagnostic?.details?.reason ?? null,
      message: insp.diagnostic?.message ?? null,
    })
  }

  const j2kDicomDir = resolve(scratchDataRoot, "second-organ", "totalseg-example-dicom", "ct")
  if (existsSync(j2kDicomDir)) {
    let errObj = null
    try {
      await proj.studies.importFromDirectory({
        directoryPath: j2kDicomDir,
        idempotencyKey: "ms53-excl-j2k",
      })
    } catch (err) {
      errObj = err
    }
    assert(errObj instanceof MedicalSpatialApiError, "Expected JPEG 2000 DICOM CT import to reject cleanly")
    assert(errObj.code === "UNSUPPORTED_FORMAT", `Expected UNSUPPORTED_FORMAT, got ${errObj.code}`)
    probes.push({
      candidate: "TotalSegmentator tests/reference_files/example_ct_dicom (JPEG2000 1.2.840.10008.1.2.4.90)",
      operation: "study.import",
      valid: false,
      code: errObj.code,
      reason: errObj.details?.reason ?? errObj.code,
      message: errObj.message,
    })
  }
  return probes
}

async function main() {
  const args = parseArgs(process.argv)
  const scratchDataRoot = resolveScratchDataRoot()
  const case1 = resolveCaseDir(args["case1-dir"], "tcia-crlm")
  const case2 = resolveCaseDir(args["case2-dir"], join("second-organ", "idc-nsclc-lung1-215"))
  const reportPath = args.out
    ? resolve(args.out)
    : resolve(REPO_ROOT, ".scratch", "ms-53", "ms53-dual-organ-report.json")
  mkdirSync(dirname(reportPath), { recursive: true })

  const wsDir = mkdtempSync(join(tmpdir(), "ms53-real-ws-"))
  const scratchOutDir = mkdtempSync(join(tmpdir(), "ms53-real-out-"))
  let svc = null

  try {
    const allowedRoots = [case1.rootDir, case2.rootDir, scratchOutDir]
    const exclRoot = resolve(scratchDataRoot, "second-organ")
    if (existsSync(exclRoot)) allowedRoots.push(exclRoot)

    svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms53-real",
      hostName: "ms53-real-verifier",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: allowedRoots,
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-ms53",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms53-real"],
            allowedProjects: ["proj-crlm-liver", "proj-nsclc-lung", "proj-ac3-probes"],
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

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms53-real").store
    store.createProject({ projectId: "proj-crlm-liver", name: "Case 1 Liver (CRLM-CT-1005)" })
    store.createProject({ projectId: "proj-nsclc-lung", name: "Case 2 Lung (LUNG1-215)" })
    store.createProject({ projectId: "proj-ac3-probes", name: "AC3 Exclusion Probes" })

    const token = svc.issuedCredentials[0].token
    const sdk = createClient({
      baseUrl: svc.baseUrl,
      token,
      workspaceId: "ws-ms53-real",
    })

    const runOne = (projectId, caseKey, caseLabel, paths) =>
      runGenericClinicalOrganWorkflow({
        caseKey,
        caseLabel,
        ctDir: paths.ctDir,
        segFile: paths.segFile,
        targetResampleSpacingMm: [2.0, 2.0, 2.0],
        proj: sdk.projects.open(projectId),
        sdk,
        cliEnv: {
          MS_SERVICE_URL: svc.baseUrl,
          MS_TOKEN: token,
          MS_WORKSPACE_ID: "ws-ms53-real",
          MS_PROJECT_ID: projectId,
        },
        scratchOutDir,
      })

    console.log("[MS-53] Running generic 9-stage workflow on Case 1: CRLM-CT-1005 (Liver)...")
    const result1 = await runOne("proj-crlm-liver", "case1-crlm-1005", "TCIA CRLM-CT-1005 (Liver)", case1)
    console.log(`[MS-53] Case 1 PASSED in ${(result1.elapsedMs / 1000).toFixed(1)}s!`)

    console.log("[MS-53] Running EXACT SAME generic 9-stage workflow on Case 2: LUNG1-215 (Thorax/Lung)...")
    const result2 = await runOne("proj-nsclc-lung", "case2-lung1-215", "TCIA/IDC NSCLC-Radiomics LUNG1-215 (Lung/Thorax)", case2)
    console.log(`[MS-53] Case 2 PASSED in ${(result2.elapsedMs / 1000).toFixed(1)}s!`)

    console.log("[MS-53] Running AC3 exclusion probes on screened incompatible public candidates...")
    const exclusionProbes = await runAc3ExclusionProbes(sdk.projects.open("proj-ac3-probes"), scratchDataRoot)

    const report = {
      schemaVersion: 1,
      ticket: "MS-53",
      generatedAt: new Date().toISOString(),
      zeroOrganSpecificBranches: true,
      identicalPipelineStages: result1.trace.length === result2.trace.length ? result1.trace.length : -1,
      cases: {
        case1_liver: result1,
        case2_secondOrgan: result2,
      },
      ac3ExclusionProbes: exclusionProbes,
    }

    assert(!hasLeakedPathInJson(report), "Final MS-53 JSON report contains leaked local host filesystem path!")
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log("[MS-53] Dual-organ parity report written cleanly (zero host path leaks).")
    console.log(
      JSON.stringify(
        {
          ok: true,
          case1: {
            dims: result1.grid.dimensionsXYZ,
            spacing: result1.grid.spacingXYZ,
            primary: result1.selectedDynamicRoles.primary,
            secondary: result1.selectedDynamicRoles.secondary,
            exactMetrics: result1.sameGridExactMetrics,
            lossyResample: result1.lossyResampleMetrics.perSegment,
          },
          case2: {
            dims: result2.grid.dimensionsXYZ,
            spacing: result2.grid.spacingXYZ,
            primary: result2.selectedDynamicRoles.primary,
            secondary: result2.selectedDynamicRoles.secondary,
            exactMetrics: result2.sameGridExactMetrics,
            lossyResample: result2.lossyResampleMetrics.perSegment,
          },
          exclusionProbesCount: exclusionProbes.length,
        },
        null,
        2,
      ),
    )
  } finally {
    if (svc) await svc.stop().catch(() => {})
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(scratchOutDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error("[MS-53] FAILED:", err)
  process.exit(1)
})

import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { DEFAULT_LOCKED_MANIFEST_PATH, sha256Buffer } from "./default-case-pack.mjs"

const TCIA_PROJECT_ID = "example-crlm-ct-1005"
const TCIA_PROJECT_NAME = "TCIA · CRLM-CT-1005 (Liver CT)"
const ATLAS_PROJECT_ID = "example-liver-atlas-case01"
const ATLAS_PROJECT_NAME = "TCIA CRLM · Case 01 (Liver + Vessels + Tumor)"
const LUNG_PROJECT_ID = "example-lung1-215"
const LUNG_PROJECT_NAME = "IDC · LUNG1-215 (Thorax CT)"

function runUvPythonJson(args, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("uv", ["run", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    const onAbort = () => {
      try { child.kill() } catch {}
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    let outText = ""
    let errText = ""
    child.stdout?.on("data", chunk => { outText += String(chunk) })
    child.stderr?.on("data", chunk => {
      const text = String(chunk)
      errText += text
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("[fetch]")) console.log(line)
      }
    })
    child.on("error", err => {
      signal?.removeEventListener("abort", onAbort)
      rejectPromise(err)
    })
    child.on("exit", code => {
      signal?.removeEventListener("abort", onAbort)
      if (signal?.aborted) return resolvePromise(null)
      if (code !== 0) {
        return rejectPromise(new Error(errText.trim() || `uv exited with code ${code}`))
      }
      const lines = outText.trim().split(/\r?\n/).filter(Boolean)
      const last = lines[lines.length - 1] ?? "{}"
      try {
        resolvePromise(JSON.parse(last))
      } catch (err) {
        rejectPromise(new Error(`Invalid JSON from fetch helper: ${err.message}`))
      }
    })
  })
}

async function prebuild3DSurfaces(project, segmentationRef, segmentIds, signal) {
  const inspected = await project.inspect()
  const existingMeshSegIds = new Set(
    inspected.artifacts
      .filter(a => a.artifact.kind === "mesh")
      .map(a => a.artifact.payload?.segmentId)
      .filter(Boolean),
  )
  for (const segmentId of segmentIds) {
    if (signal?.aborted || existingMeshSegIds.has(segmentId)) continue
    try {
      const handle = await project.spatial.reconstruct({
        segmentation: segmentationRef,
        segmentId,
        meshRole: "formal",
        smoothingIterations: segmentId.includes("tumor") ? 4 : 12,
        smoothingPassBand: 0.08,
        decimationTargetReduction: segmentId.includes("liver") ? 0.5 : 0.25,
        includeVtp: true,
        includeBrowserBinary: true,
        idempotencyKey: `seed-mesh-${segmentationRef.id}-r${segmentationRef.revision}-${segmentId}`,
        signal,
      })
      await handle.waitForResult({ pollIntervalMs: 60, timeoutMs: 120_000, signal })
    } catch (err) {
      if (signal?.aborted) return
      console.warn(`3D surface prebuild skipped for ${segmentId}:`, err?.message ?? err)
    }
  }
}

async function importVerifiedTciaCrlm(client, sourceDir, signal) {
  const { items } = await client.projects.list({ limit: 50 })
  const existing = items.find(p => p.projectId === TCIA_PROJECT_ID)
  const project = client.projects.open(TCIA_PROJECT_ID)
  const artifacts = existing ? (await project.inspect()).artifacts : []
  const existingVol = artifacts.find(entry => entry.artifact.kind === "volume")?.pinnedRef
  const existingSeg = artifacts.find(entry => entry.artifact.kind === "segmentation")?.pinnedRef
  if (existingVol && existingSeg) {
    return new URLSearchParams({ projectId: TCIA_PROJECT_ID, volumeId: existingVol.id })
  }

  const { files } = JSON.parse(readFileSync(DEFAULT_LOCKED_MANIFEST_PATH, "utf8"))
  function readVerified(entry) {
    const data = readFileSync(join(sourceDir, entry.relativePath))
    if (data.length !== entry.byteLength || sha256Buffer(data) !== entry.sha256) {
      throw new Error("Sample checksum mismatch")
    }
    return { fileName: basename(entry.relativePath), data }
  }
  const slices = files.ct.map(readVerified)
  const segmentation = files.seg.map(readVerified)
  console.log("Importing TCIA CRLM-CT-1005 (141 real CT slices + 5-segment DICOM SEG)…")

  if (!existing) {
    await client.projects.create({
      projectId: TCIA_PROJECT_ID,
      name: TCIA_PROJECT_NAME,
      idempotencyKey: TCIA_PROJECT_ID,
    })
  }
  async function upload(entries) {
    const { uploadSessionId } = await client.uploads.createSession({ projectId: TCIA_PROJECT_ID })
    for (const entry of entries) {
      await client.uploads.uploadFile(uploadSessionId, {
        ...entry,
        projectId: TCIA_PROJECT_ID,
        mediaType: "application/dicom",
      })
    }
    return uploadSessionId
  }

  let volume = existingVol
  if (!volume) {
    const study = await project.studies.importFromUpload({
      uploadSessionId: await upload(slices),
      name: TCIA_PROJECT_NAME,
      idempotencyKey: crypto.randomUUID(),
    })
    volume = study.volume
  }
  const segRes = await project.segmentations.importFromUpload({
    volume,
    uploadSessionId: await upload(segmentation),
    fileName: segmentation[0].fileName,
    name: TCIA_PROJECT_NAME + " · SEG",
    idempotencyKey: crypto.randomUUID(),
  })
  const segInspect = await project.segmentations.inspect(segRes.segmentation)
  const targetSegIds = segInspect.segments
    .filter(s => !s.label.toLowerCase().includes("remnant"))
    .map(s => s.segmentId)
  console.log("Reconstructing 3D VTK surfaces for TCIA CRLM-CT-1005…")
  await prebuild3DSurfaces(project, segRes.segmentation, targetSegIds, signal)
  return new URLSearchParams({ projectId: TCIA_PROJECT_ID, volumeId: volume.id })
}

async function importRealLiverAtlasCase(client, signal) {
  const { items } = await client.projects.list({ limit: 50 })
  const existing = items.find(p => p.projectId === ATLAS_PROJECT_ID)
  const project = client.projects.open(ATLAS_PROJECT_ID)
  if (existing) {
    const arts = (await project.inspect()).artifacts
    const vol = arts.find(a => a.artifact.kind === "volume")?.pinnedRef
    const seg = arts.find(a => a.artifact.kind === "segmentation")?.pinnedRef
    if (vol && seg) {
      return new URLSearchParams({ projectId: ATLAS_PROJECT_ID, volumeId: vol.id })
    }
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "ms-liver-atlas-"))
  try {
    console.log("Preparing real CRLM Liver CT case (TCIA Colorectal-Liver-Metastases Case 01, CC BY 4.0)…")
    const fetchArgs = [
      resolve("scripts/fetch-public-cases.py"),
      "liver-atlas",
      "--case",
      "case01",
      "--cache",
      resolve(".scratch/data/liver-atlas"),
      "--out",
      tmpDir,
    ]
    if (process.env.MS_LIVER_ATLAS_DIR) {
      fetchArgs.push("--local-dir", process.env.MS_LIVER_ATLAS_DIR)
    }
    const meta = await runUvPythonJson(fetchArgs, signal)
    if (!meta || signal?.aborted) return undefined

    if (!existing) {
      await client.projects.create({
        projectId: ATLAS_PROJECT_ID,
        name: ATLAS_PROJECT_NAME,
        idempotencyKey: ATLAS_PROJECT_ID,
      })
    }

    const ctUpload = await client.uploads.createSession({ projectId: ATLAS_PROJECT_ID })
    await client.uploads.uploadFile(ctUpload.uploadSessionId, {
      projectId: ATLAS_PROJECT_ID,
      fileName: meta.ctFileName,
      data: readFileSync(join(tmpDir, meta.ctFileName)),
      mediaType: "application/gzip",
    })
    const volRes = await project.nifti.importVolume({
      source: { kind: "upload", uploadId: ctUpload.uploadSessionId, fileName: meta.ctFileName },
      name: "CRLM Case 01 · Abdominal Liver CT",
      intensityUnit: "HU",
      idempotencyKey: crypto.randomUUID(),
    })

    const maskUpload = await client.uploads.createSession({ projectId: ATLAS_PROJECT_ID })
    for (const seg of meta.segments) {
      await client.uploads.uploadFile(maskUpload.uploadSessionId, {
        projectId: ATLAS_PROJECT_ID,
        fileName: seg.fileName,
        data: readFileSync(join(tmpDir, seg.fileName)),
        mediaType: "application/gzip",
      })
    }
    const segRes = await project.nifti.importMask({
      referenceVolume: volRes.volume,
      source: { kind: "upload", uploadId: maskUpload.uploadSessionId },
      name: "CRLM Case 01 · Reference Anatomy (5 structures)",
      segments: meta.segments.map(({ segmentId, segmentNumber, label, fileName }) => ({
        segmentId,
        segmentNumber,
        label,
        fileName,
      })),
      idempotencyKey: crypto.randomUUID(),
    })

    console.log("Reconstructing 3D VTK surfaces (Liver, Portal Vein, Hepatic Vein, Tumor_1)…")
    await prebuild3DSurfaces(
      project,
      segRes.segmentation,
      ["liver", "portal-vein", "hepatic-vein", "tumor-1"],
      signal,
    )
    console.log("Ready: Real CRLM Liver CT + 3D VTK surfaces loaded.")
    return new URLSearchParams({ projectId: ATLAS_PROJECT_ID, volumeId: volRes.volume.id })
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function importIdcLungCaseInBackground(client, lungDir, signal) {
  const manifestPath = resolve("fixtures/idc-nsclc-lung1-215/manifest.json")
  if (!existsSync(manifestPath)) return
  const { items } = await client.projects.list({ limit: 50 })
  const existing = items.find(p => p.projectId === LUNG_PROJECT_ID)
  const project = client.projects.open(LUNG_PROJECT_ID)
  if (existing) {
    const arts = (await project.inspect()).artifacts
    if (arts.some(a => a.artifact.kind === "segmentation")) return
  }

  console.log("Downloading second clinical case in background: IDC NSCLC LUNG1-215 (75 thorax DICOM CT + SEG)…")
  const fetched = await runUvPythonJson(
    [resolve("scripts/fetch-public-cases.py"), "idc-lung1", "--manifest", manifestPath, "--out", lungDir],
    signal,
  )
  if (!fetched || signal?.aborted) return

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  const ctEntries = manifest.series.ct.instances
  const segEntry = manifest.series.seg.instances[0]

  if (!existing) {
    await client.projects.create({
      projectId: LUNG_PROJECT_ID,
      name: LUNG_PROJECT_NAME,
      idempotencyKey: LUNG_PROJECT_ID,
    })
  }
  const ctUpload = await client.uploads.createSession({ projectId: LUNG_PROJECT_ID })
  for (const entry of ctEntries) {
    await client.uploads.uploadFile(ctUpload.uploadSessionId, {
      projectId: LUNG_PROJECT_ID,
      fileName: basename(entry.relativePath),
      data: readFileSync(join(lungDir, entry.relativePath)),
      mediaType: "application/dicom",
    })
  }
  const study = await project.studies.importFromUpload({
    uploadSessionId: ctUpload.uploadSessionId,
    name: LUNG_PROJECT_NAME,
    idempotencyKey: crypto.randomUUID(),
  })
  const segUpload = await client.uploads.createSession({ projectId: LUNG_PROJECT_ID })
  await client.uploads.uploadFile(segUpload.uploadSessionId, {
    projectId: LUNG_PROJECT_ID,
    fileName: basename(segEntry.relativePath),
    data: readFileSync(join(lungDir, segEntry.relativePath)),
    mediaType: "application/dicom",
  })
  await project.segmentations.importFromUpload({
    volume: study.volume,
    uploadSessionId: segUpload.uploadSessionId,
    fileName: basename(segEntry.relativePath),
    name: LUNG_PROJECT_NAME + " · SEG",
    idempotencyKey: crypto.randomUUID(),
  })
  console.log("Ready: IDC LUNG1-215 (real 512x512 thorax DICOM CT) imported — click 返回项目 in Studio to switch cases.")
}

export async function loadStudioExample(client, sourceDir, options = {}) {
  const signal = options.signal
  const autoFetch = process.env.MS_AUTO_FETCH_SAMPLES !== "0"
  const hasTciaLocal =
    existsSync(join(sourceDir, "ct")) &&
    existsSync(join(sourceDir, "seg"))

  // 1. Prefer verified local full 512x512x141 TCIA CRLM-CT-1005 DICOM if present.
  if (hasTciaLocal) {
    return await importVerifiedTciaCrlm(client, sourceDir, signal)
  }

  // 2. Otherwise fetch & import REAL human CRLM Liver CT (Liver Atlas Case 01, ~2 MB, 3-5s) + 3D VTK surfaces!
  let initialStudy
  if (autoFetch) {
    try {
      initialStudy = await importRealLiverAtlasCase(client, signal)
    } catch (err) {
      if (!signal?.aborted) {
        console.warn("Could not fetch real Liver Atlas Case 01:", err?.message ?? err)
      }
    }

    // 3. Also download a second full 512x512 clinical DICOM case (IDC LUNG1-215, AWS S3) in the background.
    if (!signal?.aborted) {
      void importIdcLungCaseInBackground(client, resolve(".scratch/data/idc-lung1-215"), signal).catch(err => {
        if (!signal?.aborted) console.warn("Background IDC LUNG1-215 download skipped:", err?.message ?? err)
      })
    }
  }

  return initialStudy
}

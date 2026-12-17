import { existsSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { DEFAULT_LOCKED_MANIFEST_PATH, sha256Buffer } from "./default-case-pack.mjs"

const projectId = "example-crlm-ct-1005"
const name = "TCIA · CRLM-CT-1005"

export async function loadStudioExample(client, sourceDir) {
  const { items, totalCount } = await client.projects.list({ limit: 1 })
  if (totalCount > 1) return
  if (totalCount === 1 && (items[0].projectId !== projectId || items[0].name !== name)) return

  const project = client.projects.open(projectId)
  const artifacts = totalCount ? (await project.inspect()).artifacts : []
  if (artifacts.some(entry => entry.artifact.kind === "segmentation")) return

  if (!existsSync(sourceDir)) {
    console.log("Optional TCIA sample missing. See fixtures/default-case-crlm-ct-1005/README.md for download instructions.")
    return
  }

  // Upload only the exact bytes verified against the public case manifest.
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
  console.log("Importing TCIA CRLM-CT-1005 (CT + reference segmentation)…")

  if (!totalCount) {
    await client.projects.create({ projectId, name, idempotencyKey: projectId })
  }
  async function upload(entries) {
    const { uploadSessionId } = await client.uploads.createSession({ projectId })
    for (const entry of entries) {
      await client.uploads.uploadFile(uploadSessionId, {
        ...entry, projectId, mediaType: "application/dicom",
      })
    }
    return uploadSessionId
  }

  let volume = artifacts.find(entry => entry.artifact.kind === "volume")?.pinnedRef
  if (!volume) {
    const study = await project.studies.importFromUpload({
      uploadSessionId: await upload(slices),
      name,
      idempotencyKey: crypto.randomUUID(),
    })
    volume = study.volume
  }
  await project.segmentations.importFromUpload({
    volume,
    uploadSessionId: await upload(segmentation),
    fileName: segmentation[0].fileName,
    name: name + " · SEG",
    idempotencyKey: crypto.randomUUID(),
  })
  return new URLSearchParams({ projectId, volumeId: volume.id })
}

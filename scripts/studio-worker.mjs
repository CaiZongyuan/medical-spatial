#!/usr/bin/env node
import { subscribe } from "node:diagnostics_channel"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import { SERVICE_PERMISSIONS as permissions } from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"

const projectId = process.argv[4]
const volumeId = projectId === "clinmesh-research" ? "clinmesh-phantom" : "demo-ct"
const segmentationId = projectId === "clinmesh-research" ? "clinmesh-masks" : "demo-masks"
const lifetime = 60 * 60 * 1000

const READ_ONLY_PERMISSIONS = [
  permissions.WORKSPACE_READ,
  permissions.PROJECT_READ,
  permissions.ARTIFACT_READ,
  permissions.ASSET_READ,
  permissions.EVENTS_READ,
  permissions.COMMENT_READ,
]

const READ_WRITE_PERMISSIONS = [
  ...READ_ONLY_PERMISSIONS,
  permissions.WORKSPACE_WRITE,
  permissions.PROJECT_WRITE,
  permissions.ARTIFACT_WRITE,
  permissions.ARTIFACT_EXPORT,
  permissions.COMMENT_WRITE,
  permissions.REVIEW_APPROVE,
  permissions.REVIEW_REJECT,
]

function makePhantom() {
  const width = 128
  const depth = 64
  const voxels = width * width * depth
  const ct = Buffer.alloc(voxels * 2)
  const labels = Buffer.alloc(voxels)
  for (let index = 0; index < voxels; index++) {
    const x = index % width - width / 2
    const y = Math.floor(index / width) % width - width / 2
    const z = Math.floor(index / (width * width)) * 2 - depth
    const body = (x / 58) ** 2 + (y / 46) ** 2 + (z / 85) ** 2
    const liver = ((x + 14) / 32) ** 2 + ((y + 6) / 23) ** 2 + (z / 40) ** 2
    const lesion = (x + 9) ** 2 + (y + 4) ** 2 + z ** 2
    let hu = -1000
    if (body <= 1) hu = body > 0.85 ? -90 : 35
    if (x ** 2 + (y - 23) ** 2 < 60) hu = 400
    if (liver <= 1) {
      labels[index] = 1
      hu = 100
    }
    if (lesion <= 64) {
      labels[index] = 2
      hu = 55
    }
    ct.writeInt16LE(hu, 2 * index)
  }

  function nifti(data, datatype, bits) {
    const header = Buffer.alloc(352)
    header.writeInt32LE(348)
    const dimensions = [3, width, width, depth, 1, 1, 1, 1]
    dimensions.forEach((value, i) => header.writeInt16LE(value, 40 + 2 * i))
    header.writeInt16LE(datatype, 70)
    header.writeInt16LE(bits, 72)
    const spacing = [1, 1, 1, 2]
    spacing.forEach((value, i) => header.writeFloatLE(value, 76 + 4 * i))
    header.writeFloatLE(352, 108)
    header.writeFloatLE(1, 112)
    header[123] = 2 // millimeters
    header.writeInt16LE(1, 254) // RAS sform, increasing voxel indices follow LPS
    header.writeFloatLE(-1, 280)
    header.writeFloatLE(-1, 300)
    header.writeFloatLE(2, 320)
    header.write("n+1", 344)
    return Buffer.concat([header, data])
  }
  return { volume: nifti(ct, 4, 16), mask: nifti(labels, 2, 8) }
}

async function prepareStudy(client) {
  const { totalCount } = await client.projects.list({ limit: 1 })
  if (!totalCount) {
    await client.projects.create({ projectId, name: "Research", idempotencyKey: projectId })
  }
  const project = client.projects.open(projectId)
  const { artifacts } = await project.inspect()
  let volume = artifacts.find(entry => entry.pinnedRef.id === volumeId)?.pinnedRef
  let segmentation = artifacts.find(entry => entry.pinnedRef.id === segmentationId)?.pinnedRef

  async function upload(fileName, data) {
    const { uploadSessionId } = await client.uploads.createSession({ projectId })
    await client.uploads.uploadFile(uploadSessionId, {
      projectId, fileName, data, mediaType: "application/octet-stream",
    })
    return { kind: "upload", uploadId: uploadSessionId, fileName }
  }

  if (!volume || !segmentation) {
    const phantom = makePhantom()
    if (!volume) {
      const result = await project.nifti.importVolume({
        source: await upload("phantom.nii", phantom.volume),
        volumeArtifactId: volumeId,
        name: "Synthetic abdominal CT",
        intensityUnit: "HU",
        idempotencyKey: crypto.randomUUID(),
      })
      volume = result.volume
    }
    if (!segmentation) {
      const result = await project.nifti.importMask({
        source: await upload("mask.nii", phantom.mask),
        referenceVolume: volume,
        segmentationArtifactId: segmentationId,
        name: "Synthetic liver and lesion",
        segments: [
          { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
          { segmentId: "seg-lesion", label: "Lesion", labelValue: 2 },
        ],
        idempotencyKey: crypto.randomUUID(),
      })
      segmentation = result.segmentation
    }
  }
  return {
    volumeRef: volume.id + "@" + volume.revision,
    segmentationRef: segmentation.id + "@" + segmentation.revision,
  }
}

async function findExistingStudy(client) {
  const { totalCount } = await client.projects.list({ limit: 1 })
  if (!totalCount) return null
  const { artifacts } = await client.projects.open(projectId).inspect()
  const volume =
    artifacts.find(entry => entry.pinnedRef.id === volumeId && entry.artifact.kind === "volume")?.pinnedRef ??
    artifacts.find(entry => entry.artifact.kind === "volume")?.pinnedRef
  const segmentation =
    artifacts.find(entry => entry.pinnedRef.id === segmentationId && entry.artifact.kind === "segmentation")?.pinnedRef ??
    artifacts.find(entry => entry.artifact.kind === "segmentation")?.pinnedRef
  if (!volume || !segmentation) return null
  return {
    volumeRef: volume.id + "@" + volume.revision,
    segmentationRef: segmentation.id + "@" + segmentation.revision,
  }
}

async function launch(
  workspaceDir,
  parentOrigin,
  _projectIdArg,
  accessMode = "readwrite",
  uiMode = "web",
) {
  const parent = new URL(parentOrigin)
  if (
    !workspaceDir?.trim() ||
    parent.origin !== parentOrigin ||
    parent.protocol !== "http:" ||
    parent.hostname !== "127.0.0.1" ||
    parent.port === "0" ||
    !process.send ||
    !projectId ||
    (accessMode !== "readonly" && accessMode !== "readwrite") ||
    (uiMode !== "web" && uiMode !== "headless")
  ) {
    throw new Error("Invalid launch parameters")
  }
  const readOnly = accessMode === "readonly"
  const headless = uiMode === "headless"
  const resolvedWorkspaceDir = resolve(workspaceDir)
  if (readOnly && !existsSync(join(resolvedWorkspaceDir, "core.sqlite"))) {
    throw new Error("Read-only workspace has no existing study")
  }

  let shuttingDown = false
  const shutdown = Promise.withResolvers()
  const triggerShutdown = () => {
    shuttingDown = true
    shutdown.resolve()
  }
  process.once("disconnect", triggerShutdown)
  process.once("SIGINT", triggerShutdown)
  process.once("SIGTERM", triggerShutdown)

  let service
  let timer
  let server
  let sessionToken
  let studyPromise
  // Long-lived Studio event streams would otherwise keep server.close() pending.
  subscribe("http.server.request.start", event => {
    if (service && event.socket.localPort === service.port) server = event.server
  })
  try {
    process.env.MS_RESEARCH_EXECUTOR_MODE = "unavailable"
    const defaultWebDir = resolve(import.meta.dirname, "../apps/studio/dist")
    service = await ensureWorkspaceService({
      workspaceDir: resolvedWorkspaceDir,
      host: "127.0.0.1",
      port: 0,
      mode: "host-managed",
      persistentWorker: true,
      ...(headless ? {} : { webDir: defaultWebDir }),
      allowedEmbedOrigins: [parentOrigin],
      allowedImportRoots: [],
      allowedRestoreRoots: [],
    })
    if (!service.isOwner) throw new Error("Workspace busy")
    const origin = service.baseUrl
    const { workspaceId } = service.discovery
    timer = setTimeout(triggerShutdown, lifetime)
    const issued = service.authManager.issueCredential({
      principal: {
        actorId: "studio-operator",
        actorType: "human",
        principalKind: "browser",
        origin,
        allowedWorkspaces: [workspaceId],
        allowedProjects: [projectId],
        expiresAt: new Date(Date.now() + lifetime).toISOString(),
        permissions: readOnly ? READ_ONLY_PERMISSIONS : READ_WRITE_PERMISSIONS,
      },
    })
    sessionToken = issued.token
    const sessionClient = createClient({ baseUrl: origin, origin, workspaceId, sessionToken })
    const resolveStudy = async () => {
      const existing = await findExistingStudy(sessionClient)
      if (existing) return existing
      if (readOnly) {
        throw new Error("Read-only workspace has no existing study")
      }
      return prepareStudy(sessionClient)
    }
    studyPromise = resolveStudy()
    // Attach rejection handler so an early shutdown race never surfaces an unhandled rejection.
    studyPromise.catch(() => {})
    const study = await Promise.race([studyPromise, shutdown.promise])
    if (study && !shuttingDown) {
      if (process.connected) process.send({ origin, workspaceId, projectId, ...study, sessionToken })
      await shutdown.promise
    }
  } finally {
    clearTimeout(timer)
    if (sessionToken) {
      service?.authManager.revokeToken(sessionToken)
    }
    const stopped = service?.stop()
    server?.closeAllConnections()
    await studyPromise?.catch(() => {})
    await stopped
    if (process.connected) process.disconnect()
  }
}

launch(...process.argv.slice(2)).catch(() => {
  process.exitCode = 1
})

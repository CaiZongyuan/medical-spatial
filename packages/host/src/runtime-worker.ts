import { randomUUID } from "node:crypto"
import { subscribe } from "node:diagnostics_channel"
import { existsSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isLocalOrigin } from "./session.js"

export type WorkerSeedFixture = "none" | "synthetic-phantom"

export interface WorkerLaunchConfig {
  workspaceDir: string
  parentOrigin: string
  projectId: string
  readOnly: boolean
  headless: boolean
  seedFixture: WorkerSeedFixture
  serverEntry: string
  webDir?: string
  workerCommand?: string
  workerArgs?: readonly string[]
  maxLifetimeMs?: number
}

interface ArtifactRefLike {
  id: string
  revision: number
}

interface ManagedServerLike {
  isOwner: boolean
  baseUrl: string
  port: number
  discovery: { workspaceId: string }
  authManager: {
    issueCredential(input: {
      principal: {
        actorId: string
        actorType: "human"
        principalKind: "browser"
        origin: string
        allowedWorkspaces: string[]
        allowedProjects: string[]
        expiresAt: string
        permissions: readonly string[]
      }
    }): { token: string }
    revokeToken(token: string): void
  }
  stop(): Promise<void>
}

interface HttpServerLike {
  closeAllConnections?: () => void
}

const DEFAULT_INSTANCE_LIFETIME_MS = 60 * 60 * 1000
const PHANTOM_VOLUME_ID = "phantom-ct"
const PHANTOM_SEGMENTATION_ID = "phantom-masks"

const READ_ONLY_PERMISSIONS = [
  "workspace.read",
  "project.read",
  "artifact.read",
  "asset.read",
  "events.read",
  "comment.read",
] as const

const READ_WRITE_PERMISSIONS = [
  ...READ_ONLY_PERMISSIONS,
  "workspace.write",
  "project.write",
  "artifact.write",
  "artifact.export",
  "comment.write",
  "review.approve",
  "review.reject",
] as const

// Aligned with packages/contracts/src/paths.ts + credential/token redaction
const WINDOWS_PATH_RE = /(?:^|[\s"'`(=:\[,])([A-Za-z]:[\\/][^\s"'`)\]]+)/
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"'`)\]]+/
const FILE_URI_RE = /\bfile:\/\/\/?[^\s"'`)\]]+/i
const POSIX_LOCAL_PATH_RE =
  /(?:^|[\s"'`(=:\[,])\/(?:Users|home|root|var|tmp|opt|etc|usr|Volumes|mnt|srv|media|private\/var)\/[^\s"'`)\]]+/
const TOKEN_OR_SECRET_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._-]{8,}|ms_(?:browser|cli|agent|service)_[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9]{20,})\b/i

export function sanitizeWorkerErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  const trimmed = raw.trim()
  if (
    !trimmed ||
    WINDOWS_PATH_RE.test(trimmed) ||
    UNC_PATH_RE.test(trimmed) ||
    FILE_URI_RE.test(trimmed) ||
    POSIX_LOCAL_PATH_RE.test(trimmed) ||
    TOKEN_OR_SECRET_RE.test(trimmed)
  ) {
    return fallback
  }
  return trimmed.slice(0, 240)
}

function parsePinnedArtifactRef(raw: string): ArtifactRefLike {
  const at = raw.lastIndexOf("@")
  if (at <= 0 || at === raw.length - 1) {
    throw new Error("Invalid pinned artifact reference")
  }
  const id = raw.slice(0, at)
  const revStr = raw.slice(at + 1)
  if (!/^\d+$/.test(revStr)) {
    throw new Error("Invalid pinned artifact revision")
  }
  const revision = Number(revStr)
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("Invalid pinned artifact revision")
  }
  return { id, revision }
}

function makeSyntheticPhantom(): { volume: Buffer; mask: Buffer } {
  const width = 128
  const depth = 64
  const voxels = width * width * depth
  const ct = Buffer.alloc(voxels * 2)
  const labels = Buffer.alloc(voxels)
  for (let index = 0; index < voxels; index += 1) {
    const x = (index % width) - width / 2
    const y = (Math.floor(index / width) % width) - width / 2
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

  function wrapNifti(data: Buffer, datatype: number, bits: number): Buffer {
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

  return {
    volume: wrapNifti(ct, 4, 16),
    mask: wrapNifti(labels, 2, 8),
  }
}

interface CoreHttpClient {
  execOp(
    operationId: string,
    payload: {
      projectId?: string
      idempotencyKey?: string
      input: Record<string, unknown>
    },
  ): Promise<Record<string, unknown>>
  waitForJob(jobId: string): Promise<Record<string, unknown>>
  uploadFile(projectId: string, fileName: string, data: Buffer): Promise<{
    kind: "upload"
    uploadId: string
    fileName: string
  }>
}

function createCoreHttpClient(params: {
  origin: string
  workspaceId: string
  sessionToken: string
}): CoreHttpClient {
  const baseHeaders = {
    Origin: params.origin,
    "X-MS-Session": params.sessionToken,
    Accept: "application/json",
  }

  async function requestJson(
    path: string,
    init: RequestInit,
  ): Promise<Record<string, unknown>> {
    const response = await fetch(`${params.origin}${path}`, {
      ...init,
      headers: {
        ...baseHeaders,
        ...(init.headers ?? {}),
      },
    })
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
    if (!response.ok || !body) {
      const errObj = body?.error as { code?: string; message?: string } | undefined
      throw new Error(
        errObj?.message || `Core request ${path} failed (HTTP ${response.status})`,
      )
    }
    return body
  }

  return {
    async execOp(operationId, payload) {
      return requestJson(`/v1/operations/${encodeURIComponent(operationId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: params.workspaceId,
          ...(payload.projectId ? { projectId: payload.projectId } : {}),
          ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
          input: payload.input,
        }),
      })
    },
    async waitForJob(jobId) {
      const deadline = Date.now() + 120_000
      while (Date.now() < deadline) {
        const resp = await requestJson(
          `/v1/jobs/${encodeURIComponent(jobId)}?workspaceId=${encodeURIComponent(params.workspaceId)}`,
          { method: "GET" },
        )
        const job = (resp.data as Record<string, unknown> | undefined) ?? resp
        const status = job.status
        if (status === "succeeded") {
          return job
        }
        if (status === "failed" || status === "cancelled") {
          const errObj = job.error as { message?: string } | undefined
          throw new Error(errObj?.message || `Core job ended with status "${String(status)}"`)
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error("Core job timed out")
    },
    async uploadFile(projectId, fileName, data) {
      const created = await requestJson("/v1/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: params.workspaceId,
          projectId,
        }),
      })
      const uploadSessionId = (created.data as { uploadSessionId?: string } | undefined)
        ?.uploadSessionId
      if (!uploadSessionId) {
        throw new Error("Core upload session failed")
      }
      const query = new URLSearchParams({
        workspaceId: params.workspaceId,
        projectId,
        fileName,
      })
      await requestJson(
        `/v1/uploads/${encodeURIComponent(uploadSessionId)}/files?${query.toString()}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-MS-File-Name": fileName,
            "X-MS-Workspace-Id": params.workspaceId,
            "X-MS-Project-Id": projectId,
          },
          body: new Uint8Array(data),
        },
      )
      return { kind: "upload", uploadId: uploadSessionId, fileName }
    },
  }
}

interface DiscoveredStudy {
  volumeRef?: string
  segmentationRef?: string
}

async function findExistingStudy(
  client: CoreHttpClient,
  projectId: string,
): Promise<{ projectExists: boolean; study: DiscoveredStudy }> {
  const listResp = await client.execOp("project.list", { input: { limit: 100 } })
  const listData = listResp.data as
    | { items?: Array<{ projectId: string }>; totalCount?: number }
    | undefined
  const projects = listData?.items ?? []
  const projectExists = projects.some((p) => p.projectId === projectId)
  if (!projectExists) {
    return { projectExists: false, study: {} }
  }
  const inspectResp = await client.execOp("project.inspect", {
    projectId,
    input: {},
  })
  const artifacts =
    ((inspectResp.data as {
      artifacts?: Array<{
        pinnedRef: ArtifactRefLike
        artifact: { kind: string }
      }>
    })?.artifacts ?? [])
  const volume =
    artifacts.find(
      (entry) =>
        entry.pinnedRef.id === PHANTOM_VOLUME_ID && entry.artifact.kind === "volume",
    )?.pinnedRef ??
    artifacts.find((entry) => entry.artifact.kind === "volume")?.pinnedRef
  const segmentation =
    artifacts.find(
      (entry) =>
        entry.pinnedRef.id === PHANTOM_SEGMENTATION_ID &&
        entry.artifact.kind === "segmentation",
    )?.pinnedRef ??
    artifacts.find((entry) => entry.artifact.kind === "segmentation")?.pinnedRef
  return {
    projectExists: true,
    study: {
      ...(volume ? { volumeRef: `${volume.id}@${volume.revision}` } : {}),
      ...(segmentation
        ? { segmentationRef: `${segmentation.id}@${segmentation.revision}` }
        : {}),
    },
  }
}

async function seedSyntheticPhantomStudy(
  client: CoreHttpClient,
  projectId: string,
  projectExists: boolean,
  existing: DiscoveredStudy,
): Promise<DiscoveredStudy> {
  if (!projectExists) {
    await client.execOp("project.create", {
      idempotencyKey: `host-seed-proj-${projectId}`,
      input: { projectId, name: "Research" },
    })
  }
  let volumeRefStr = existing.volumeRef
  let volumeRefObj: ArtifactRefLike | undefined = volumeRefStr
    ? parsePinnedArtifactRef(volumeRefStr)
    : undefined
  let segmentationRefStr = existing.segmentationRef

  if (!volumeRefObj || !segmentationRefStr) {
    const phantom = makeSyntheticPhantom()
    if (!volumeRefObj) {
      const upload = await client.uploadFile(projectId, "phantom.nii", phantom.volume)
      const asyncRes = await client.execOp("nifti.importVolume", {
        projectId,
        idempotencyKey: `host-seed-vol-${randomUUID()}`,
        input: {
          source: upload,
          volumeArtifactId: PHANTOM_VOLUME_ID,
          name: "Synthetic abdominal CT",
          intensityUnit: "HU",
        },
      })
      const jobId = typeof asyncRes.jobId === "string" ? asyncRes.jobId : ""
      if (!jobId) throw new Error("Expected async jobId from nifti.importVolume")
      const job = await client.waitForJob(jobId)
      const vol = (job.result as { volume?: ArtifactRefLike } | undefined)?.volume
      if (!vol) throw new Error("nifti.importVolume returned no volume reference")
      volumeRefObj = vol
      volumeRefStr = `${vol.id}@${vol.revision}`
    }
    if (!segmentationRefStr) {
      const upload = await client.uploadFile(projectId, "mask.nii", phantom.mask)
      const asyncRes = await client.execOp("nifti.importMask", {
        projectId,
        idempotencyKey: `host-seed-mask-${randomUUID()}`,
        input: {
          source: upload,
          referenceVolume: volumeRefObj,
          segmentationArtifactId: PHANTOM_SEGMENTATION_ID,
          name: "Synthetic liver and lesion",
          segments: [
            { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
            { segmentId: "seg-lesion", label: "Lesion", labelValue: 2 },
          ],
        },
      })
      const jobId = typeof asyncRes.jobId === "string" ? asyncRes.jobId : ""
      if (!jobId) throw new Error("Expected async jobId from nifti.importMask")
      const job = await client.waitForJob(jobId)
      const seg = (job.result as { segmentation?: ArtifactRefLike } | undefined)
        ?.segmentation
      if (!seg) throw new Error("nifti.importMask returned no segmentation reference")
      segmentationRefStr = `${seg.id}@${seg.revision}`
    }
  }

  return {
    ...(volumeRefStr ? { volumeRef: volumeRefStr } : {}),
    ...(segmentationRefStr ? { segmentationRef: segmentationRefStr } : {}),
  }
}

function sendIpc(payload: Record<string, unknown>): void {
  if (typeof process.send === "function" && process.connected) {
    process.send(payload)
  }
}

function sendIpcAsync(payload: Record<string, unknown>): Promise<void> {
  return new Promise((resolveSend) => {
    if (typeof process.send !== "function" || !process.connected) {
      resolveSend()
      return
    }
    try {
      process.send(payload, () => resolveSend())
    } catch {
      resolveSend()
    }
  })
}

async function launch(config: WorkerLaunchConfig): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  let service: ManagedServerLike | undefined
  let httpServer: HttpServerLike | undefined
  let sessionToken: string | undefined
  let studyPromise: Promise<DiscoveredStudy> | undefined

  try {
    if (
      !config ||
      typeof config.workspaceDir !== "string" ||
      !config.workspaceDir.trim() ||
      typeof config.parentOrigin !== "string" ||
      !isLocalOrigin(config.parentOrigin) ||
      typeof config.projectId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(config.projectId) ||
      typeof config.readOnly !== "boolean" ||
      typeof config.headless !== "boolean" ||
      (config.seedFixture !== "none" && config.seedFixture !== "synthetic-phantom") ||
      typeof config.serverEntry !== "string" ||
      !config.serverEntry.trim() ||
      typeof process.send !== "function"
    ) {
      throw new Error("Invalid Studio worker launch configuration")
    }

    if (config.readOnly && config.seedFixture !== "none") {
      throw new Error("Fixture seeding is forbidden in read-only mode")
    }

    const resolvedWorkspaceDir = resolve(config.workspaceDir.trim())
    if (config.readOnly && !existsSync(join(resolvedWorkspaceDir, "core.sqlite"))) {
      throw new Error("Read-only workspace has no existing study")
    }

    const resolvedServerEntry = resolve(config.serverEntry.trim())
    let serverEntryIsFile = false
    try {
      serverEntryIsFile = statSync(resolvedServerEntry).isFile()
    } catch {
      serverEntryIsFile = false
    }
    if (!serverEntryIsFile) {
      throw new Error("Configured Core server entry file was not found")
    }

    const resolvedWebDir = config.webDir?.trim() ? resolve(config.webDir.trim()) : undefined
    if (!config.headless) {
      if (!resolvedWebDir || !existsSync(join(resolvedWebDir, "index.html"))) {
        throw new Error("Configured Studio web bundle index.html was not found")
      }
    }

    const lifetimeMs =
      typeof config.maxLifetimeMs === "number" &&
      Number.isSafeInteger(config.maxLifetimeMs) &&
      config.maxLifetimeMs >= 100
        ? config.maxLifetimeMs
        : DEFAULT_INSTANCE_LIFETIME_MS

    let shuttingDown = false
    let resolveShutdown!: () => void
    const shutdownPromise = new Promise<void>((res) => {
      resolveShutdown = res
    })
    const triggerShutdown = () => {
      if (!shuttingDown) {
        shuttingDown = true
        resolveShutdown()
      }
    }

    const armLifetimeTimer = (durationMs: number) => {
      clearTimeout(timer)
      timer = setTimeout(triggerShutdown, durationMs)
    }

    process.once("disconnect", triggerShutdown)
    process.once("SIGINT", triggerShutdown)
    process.once("SIGTERM", triggerShutdown)
    process.on("message", (msg: unknown) => {
      if (!msg || typeof msg !== "object") return
      const type = (msg as { type?: unknown }).type
      if (type === "stop") {
        triggerShutdown()
      } else if (type === "renew" && !shuttingDown) {
        const extendMs = (msg as { extendMs?: unknown }).extendMs
        const nextDuration =
          typeof extendMs === "number" && Number.isSafeInteger(extendMs) && extendMs >= 100
            ? extendMs
            : lifetimeMs
        armLifetimeTimer(nextDuration)
      }
    })

    // Long-lived Studio SSE streams would otherwise keep http.Server.close() pending.
    subscribe("http.server.request.start", (rawEvent: unknown) => {
      const event = rawEvent as {
        socket?: { localPort?: number }
        server?: HttpServerLike
      }
      if (service && event.socket?.localPort === service.port && event.server) {
        httpServer = event.server
      }
    })

    process.env.MS_RESEARCH_EXECUTOR_MODE = "unavailable"
    const serverMod = (await import(pathToFileURL(resolvedServerEntry).href)) as {
      ensureWorkspaceService?: (
        options: Record<string, unknown>,
      ) => Promise<ManagedServerLike>
    }
    if (typeof serverMod.ensureWorkspaceService !== "function") {
      throw new Error("Configured Core server entry does not export ensureWorkspaceService")
    }

    const trimmedWorkerCmd = config.workerCommand?.trim()
    const workerOptions = trimmedWorkerCmd
      ? {
          commandSpec: {
            command: trimmedWorkerCmd,
            args: [...(config.workerArgs ?? [])],
          },
        }
      : undefined

    service = await serverMod.ensureWorkspaceService({
      workspaceDir: resolvedWorkspaceDir,
      hostName: "medical-spatial-host",
      host: "127.0.0.1",
      port: 0,
      mode: "host-managed",
      persistentWorker: true,
      ...(config.headless ? {} : { webDir: resolvedWebDir }),
      ...(workerOptions ? { workerOptions } : {}),
      allowedEmbedOrigins: [config.parentOrigin],
      allowedImportRoots: [],
      allowedRestoreRoots: [],
    })
    if (!service.isOwner) {
      throw new Error("Workspace busy")
    }

    const origin = service.baseUrl
    const { workspaceId } = service.discovery
    armLifetimeTimer(lifetimeMs)

    // Token lifetime comfortably exceeds initial lifetime so renewed leases keep valid auth
    const tokenLifetimeMs = Math.max(lifetimeMs * 24, 24 * 60 * 60 * 1000)
    const issued = service.authManager.issueCredential({
      principal: {
        actorId: "studio-operator",
        actorType: "human",
        principalKind: "browser",
        origin,
        allowedWorkspaces: [workspaceId],
        allowedProjects: [config.projectId],
        expiresAt: new Date(Date.now() + tokenLifetimeMs).toISOString(),
        permissions: config.readOnly ? READ_ONLY_PERMISSIONS : READ_WRITE_PERMISSIONS,
      },
    })
    sessionToken = issued.token
    const httpClient = createCoreHttpClient({ origin, workspaceId, sessionToken })

    const resolveStudy = async (): Promise<DiscoveredStudy> => {
      const { projectExists, study } = await findExistingStudy(
        httpClient,
        config.projectId,
      )
      if (config.readOnly) {
        if (!study.volumeRef) {
          throw new Error("Read-only workspace has no existing study")
        }
        return study
      }
      if (study.volumeRef && (config.seedFixture === "none" || study.segmentationRef)) {
        return study
      }
      if (config.seedFixture === "synthetic-phantom") {
        return seedSyntheticPhantomStudy(
          httpClient,
          config.projectId,
          projectExists,
          study,
        )
      }
      // Default `seedFixture: "none"`: NEVER silently create projects or phantom data!
      return study
    }

    studyPromise = resolveStudy()
    studyPromise.catch(() => {})
    const resolved = await Promise.race([
      studyPromise.then((study) => ({ kind: "ready" as const, study })),
      shutdownPromise.then(() => ({ kind: "shutdown" as const })),
    ])

    if (resolved.kind === "ready" && !shuttingDown) {
      sendIpc({
        type: "ready",
        session: {
          origin,
          workspaceId,
          projectId: config.projectId,
          sessionToken,
          ...resolved.study,
        },
      })
      await shutdownPromise
    }
  } catch (err) {
    await sendIpcAsync({
      type: "error",
      message: sanitizeWorkerErrorMessage(err, "Studio launch failed"),
    })
    process.exitCode = 1
  } finally {
    clearTimeout(timer)
    if (sessionToken) {
      service?.authManager.revokeToken(sessionToken)
    }
    const stopped = service?.stop()
    httpServer?.closeAllConnections?.()
    await studyPromise?.catch(() => {})
    await stopped
    if (process.connected) process.disconnect()
  }
}

// Guard CLI execution so unit tests importing sanitizeWorkerErrorMessage never block on IPC.
const isDirectEntry =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(import.meta.filename)

if (isDirectEntry) {
  const startupMessage = await new Promise<WorkerLaunchConfig | null>((resolveMsg) => {
    const timer = setTimeout(() => resolveMsg(null), 15_000)
    const onDisconnect = () => {
      clearTimeout(timer)
      resolveMsg(null)
    }
    const onMessage = (msg: unknown) => {
      if (
        msg &&
        typeof msg === "object" &&
        (msg as { type?: unknown }).type === "start" &&
        (msg as { config?: unknown }).config
      ) {
        clearTimeout(timer)
        process.off("disconnect", onDisconnect)
        process.off("message", onMessage)
        resolveMsg((msg as { config: WorkerLaunchConfig }).config)
      }
    }
    process.once("disconnect", onDisconnect)
    process.on("message", onMessage)
  })

  if (startupMessage) {
    await launch(startupMessage)
  } else {
    process.exitCode = 1
  }
}

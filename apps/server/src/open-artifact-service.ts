import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import {
  OPEN_ARTIFACT_HARNESS_NAME,
  OpenArtifactConfigSchema,
  OpenArtifactStatusResponseSchema,
  OpenArtifactSummarySchema,
  OpenArtifactTypeInfoSchema,
  VerifiedOpenArtifactReceiptSchema,
  type OpenArtifactConfig,
  type OpenArtifactDaemonState,
  type OpenArtifactListResponse,
  type OpenArtifactOpenResponse,
  type OpenArtifactPendingWake,
  type OpenArtifactSseEvent,
  type OpenArtifactStatusResponse,
  type OpenArtifactSummary,
  type OpenArtifactToolCallResponse,
  type OpenArtifactToolName,
  type OpenArtifactTypeInfo,
  type UpdateOpenArtifactConfigRequest,
  type UpdateOpenArtifactMetadataRequest,
  type VerifiedOpenArtifactReceipt,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"
import {
  api as daemonApi,
  createHarness,
  daemonStartPlan,
  openArtifactsHome,
  readDaemon,
  readRuntimesFile,
  type ArtifactReport,
  type Harness,
  type HarnessOptions,
  type OpenRequest,
  type WakeAnswer,
} from "@openartifactsai/harness-kit"
import {
  toolCallContent,
  type DaemonState,
  type SessionStatus,
  type ToolCallResult,
  type WakeDeliverParams,
} from "@openartifactsai/protocol"
import type { StudioAgentSessionStore } from "./agent-session-store.js"

const MAX_WORKSPACE_FILE_BYTES = 1_048_576 // 1 MiB
const MAX_THUMBNAIL_BYTES = 5 * 1_048_576 // 5 MiB
const FORBIDDEN_ROOT_SUBDIRS = new Set([
  "_blobs",
  "_agent",
  ".git",
  "node_modules",
])
const FORBIDDEN_ROOT_FILES = new Set([".artifact.json"])
const ALLOWED_THUMBNAIL_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

export const DEFAULT_OPEN_ARTIFACT_CONFIG: OpenArtifactConfig = {
  enabled: true,
  autoStart: true,
  allowRemoteTypes: false,
}

export interface OpenArtifactServiceOptions {
  readonly stateDir: string
  readonly workspaceDir: string
  readonly primaryWorkspaceId: string
  readonly sessionStore?: StudioAgentSessionStore
  readonly home?: string
  readonly daemonBin?: string
  readonly trustedOrigins?: readonly string[]
  readonly defaultEnabled?: boolean
  readonly harnessFactory?: (options: HarnessOptions) => Promise<Harness>
}

function normalizePathForCompare(p: string): string {
  const normalized = resolve(p).replaceAll("\\", "/")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function canonicalizeExistingOrAncestor(targetPath: string): string {
  const abs = resolve(targetPath)
  const suffixParts: string[] = []
  let probe = abs
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    const name = probe.slice(parent.length).replace(/^[/\\]+/, "")
    if (name) suffixParts.unshift(name)
    probe = parent
  }
  let base = probe
  try {
    base = realpathSync(probe)
  } catch {
    base = resolve(probe)
  }
  return suffixParts.length > 0 ? join(base, ...suffixParts) : base
}

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const cand = normalizePathForCompare(canonicalizeExistingOrAncestor(candidatePath))
  const root = normalizePathForCompare(canonicalizeExistingOrAncestor(rootDir))
  if (cand === root) return true
  const prefix = root.endsWith("/") ? root : `${root}/`
  return cand.startsWith(prefix)
}

function assertNoHostFileArgs(
  args: Record<string, unknown>,
  toolLabel: string,
): void {
  if (args.file_path !== undefined && args.file_path !== null) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `禁止在 ${toolLabel} 中传入宿主机文件路径参数 file_path。`,
    )
  }
  if (args.out_file !== undefined && args.out_file !== null) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `禁止在 ${toolLabel} 中传入宿主机输出路径参数 out_file。`,
    )
  }
}

export function assertSafeOpenArtifactToolArgs(
  toolName: OpenArtifactToolName,
  args: Record<string, unknown>,
): void {
  if (toolName === "Artifact") {
    const action =
      typeof args.action === "string"
        ? args.action.trim().toLowerCase()
        : "publish"
    if (args.folder !== undefined && args.folder !== null) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        "禁止在 Open Artifacts 工具中指定宿主机目录路径参数 folder。",
      )
    }
    assertNoHostFileArgs(args, "Open Artifacts 工具")
    if (action === "adopt") {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        "禁止调用 Artifact adopt 接管宿主机任意目录。",
      )
    }
    if (action === "list") {
      const scope =
        typeof args.scope === "string" ? args.scope.trim().toLowerCase() : "mine"
      if (scope === "all") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          '禁止调用 Artifact list(scope="all") 枚举全局其他应用产物。',
        )
      }
    }
    if (action === "call") {
      const callArgs =
        args.args && typeof args.args === "object" && !Array.isArray(args.args)
          ? (args.args as Record<string, unknown>)
          : null
      if (callArgs) {
        for (const key of [
          "file",
          "files",
          "file_path",
          "filePath",
          "out_file",
          "outFile",
        ]) {
          if (callArgs[key] !== undefined && callArgs[key] !== null) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `禁止在 Artifact call 中传入宿主机文件路径参数 ${key}。`,
            )
          }
        }
      }
    }
    if (action === "publish") {
      const files =
        args.files && typeof args.files === "object" && !Array.isArray(args.files)
          ? (args.files as Record<string, unknown>)
          : null
      if (files) {
        for (const fileKey of Object.keys(files)) {
          const normalized = fileKey.replaceAll("\\", "/").trim()
          const segments = normalized.split("/").filter(Boolean)
          if (
            normalized.length === 0 ||
            normalized.includes("\0") ||
            normalized.startsWith("/") ||
            /^[A-Za-z]:/.test(normalized) ||
            segments.some((seg) => seg === "..") ||
            (segments[0] !== undefined &&
              (FORBIDDEN_ROOT_SUBDIRS.has(segments[0]) ||
                FORBIDDEN_ROOT_FILES.has(segments[0])))
          ) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Artifact publish 包含非法或保留文件路径：${fileKey}`,
            )
          }
        }
      }
    }
    return
  }

  if (toolName === "ArtifactData") {
    assertNoHostFileArgs(args, "ArtifactData")
    if (Array.isArray(args.writes)) {
      for (const item of args.writes) {
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>
          if (
            (rec.file_path !== undefined && rec.file_path !== null) ||
            (rec.out_file !== undefined && rec.out_file !== null)
          ) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              "禁止在 ArtifactData batch writes 中传入 file_path / out_file。",
            )
          }
        }
      }
    }
  }
}

function extractArtifactIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const m = url.match(/open-artifacts?:\/\/artifact\/([^/?#]+)/i)
  if (m?.[1]) return m[1]
  const m2 = url.match(/\/a\/([^/?#]+)/i)
  if (m2?.[1]) return m2[1]
  return null
}

function extractReceiptFromArtifactResult(
  action: string,
  result: ToolCallResult,
  args: Record<string, unknown>,
  rawText: string,
): VerifiedOpenArtifactReceipt | null {
  const structured =
    result.structuredContent && typeof result.structuredContent === "object"
      ? (result.structuredContent as Record<string, unknown>)
      : null

  const tryObj = (obj: Record<string, unknown> | null): VerifiedOpenArtifactReceipt | null => {
    if (!obj) return null
    const nestedArtifact =
      obj.artifact && typeof obj.artifact === "object"
        ? (obj.artifact as Record<string, unknown>)
        : null
    const src = nestedArtifact ?? obj
    const url =
      (typeof src.url === "string" && src.url) ||
      (typeof obj.url === "string" && obj.url) ||
      (typeof args.url === "string" && args.url) ||
      ""
    const id =
      (typeof src.id === "string" && src.id) ||
      (typeof obj.id === "string" && obj.id) ||
      extractArtifactIdFromUrl(url) ||
      ""
    if (!id || !url) return null
    const viewUrl =
      (typeof src.view_url === "string" && src.view_url) ||
      (typeof src.viewUrl === "string" && src.viewUrl) ||
      (typeof obj.view_url === "string" && obj.view_url) ||
      (typeof obj.viewUrl === "string" && obj.viewUrl) ||
      null
    const title =
      (typeof src.title === "string" && src.title.trim()) ||
      (typeof obj.title === "string" && obj.title.trim()) ||
      (typeof args.title === "string" && args.title.trim()) ||
      id
    const artifactType =
      (typeof src.type === "string" && src.type.trim()) ||
      (typeof obj.type === "string" && obj.type.trim()) ||
      (typeof args.type === "string" && args.type.trim()) ||
      (typeof args.type_url === "string"
        ? args.type_url.replace(/^open-artifacts?:\/\/type\//i, "").trim()
        : "") ||
      "page"
    const root =
      (typeof src.root === "string" && src.root) ||
      (typeof obj.root === "string" && obj.root) ||
      null
    const parsed = VerifiedOpenArtifactReceiptSchema.safeParse({
      ok: true,
      kind: "open-artifact",
      action,
      artifactId: id,
      url,
      viewUrl,
      artifactType,
      title,
      ...(root ? { root } : {}),
    })
    return parsed.success ? parsed.data : null
  }

  const fromStructured = tryObj(structured)
  if (fromStructured) return fromStructured

  try {
    const parsedJson = JSON.parse(rawText) as unknown
    if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
      const fromJson = tryObj(parsedJson as Record<string, unknown>)
      if (fromJson) return fromJson
    }
  } catch {
    // Non-JSON text output; fall back to link regex extraction
  }

  const urlMatch = rawText.match(/open-artifacts?:\/\/artifact\/([a-zA-Z0-9._-]+)/i)
  const viewMatch = rawText.match(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/a\/([a-zA-Z0-9._-]+)/i)
  const rootMatch = rawText.match(/\broot\s*[:=]\s*([^\r\n]+)/i)
  const artifactId = urlMatch?.[1] ?? viewMatch?.[1] ?? extractArtifactIdFromUrl(typeof args.url === "string" ? args.url : null)
  if (!artifactId) return null
  const url = urlMatch?.[0] ?? `open-artifacts://artifact/${artifactId}`
  const viewUrl = viewMatch?.[0] ?? null
  const title =
    (typeof args.title === "string" && args.title.trim()) || artifactId
  const artifactType =
    (typeof args.type === "string" && args.type.trim()) ||
    (typeof args.type_url === "string"
      ? args.type_url.replace(/^open-artifacts?:\/\/type\//i, "").trim()
      : "") ||
    "page"
  return VerifiedOpenArtifactReceiptSchema.parse({
    ok: true,
    kind: "open-artifact",
    action,
    artifactId,
    url,
    viewUrl,
    artifactType,
    title,
    ...(rootMatch?.[1]?.trim() ? { root: rootMatch[1].trim() } : {}),
  })
}

function formatToolResultText(result: ToolCallResult): string {
  const texts: string[] = []
  const contentBlocks = (result as { readonly content?: unknown }).content
  if (Array.isArray(contentBlocks)) {
    for (const item of contentBlocks) {
      if (
        item &&
        typeof item === "object" &&
        "text" in item &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        texts.push((item as { text: string }).text)
      }
    }
  }
  if (texts.length > 0) return texts.join("\n")
  const normalized = toolCallContent(result)
  if (normalized && typeof normalized === "object") {
    return JSON.stringify(normalized)
  }
  if (result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent)
  }
  return ""
}

export class OpenArtifactService {
  readonly #configPath: string
  readonly #workspaceDir: string
  readonly #primaryWorkspaceId: string
  readonly #sessionStore?: StudioAgentSessionStore
  readonly #home?: string
  readonly #daemonBin?: string
  readonly #harnessFactory: (options: HarnessOptions) => Promise<Harness>
  readonly #trustedOrigins = new Set<string>()
  readonly #listeners = new Set<(event: OpenArtifactSseEvent) => void>()
  readonly #trackedRootsBySession = new Map<string, Set<string>>()
  readonly #allTrackedRoots = new Set<string>()
  readonly #attachedSessions = new Set<string>()

  #config: OpenArtifactConfig
  #harness: Harness | null = null
  #connectPromise: Promise<Harness | null> | null = null
  #daemonState: OpenArtifactDaemonState = "disconnected"
  #daemonUrl: string | null = null
  #daemonVersion: string | null = null
  #daemonError: string | null = null
  #embedOrigins: string[] = []
  #unsubscribes: Array<() => void> = []
  #closed = false

  constructor(options: OpenArtifactServiceOptions) {
    this.#configPath = join(options.stateDir, "open-artifact-config.json")
    this.#workspaceDir = resolve(options.workspaceDir)
    this.#primaryWorkspaceId = options.primaryWorkspaceId
    this.#sessionStore = options.sessionStore
    this.#home = options.home
    this.#daemonBin = options.daemonBin
    this.#harnessFactory = options.harnessFactory ?? createHarness
    for (const origin of options.trustedOrigins ?? []) {
      const clean = this.#normalizeOrigin(origin)
      if (clean) this.#trustedOrigins.add(clean)
    }
    this.#config = this.#loadConfig(options.defaultEnabled)
    if (!this.#config.enabled) {
      this.#daemonState = "disabled"
    }
  }

  #normalizeOrigin(raw: string | null | undefined): string | null {
    if (!raw || !raw.trim()) return null
    try {
      const parsed = new URL(raw.trim())
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
      return parsed.origin
    } catch {
      return null
    }
  }

  registerHostOrigin(rawOriginOrUrl: string | null | undefined): void {
    const origin = this.#normalizeOrigin(rawOriginOrUrl)
    if (!origin) return
    if (!this.#trustedOrigins.has(origin)) {
      this.#trustedOrigins.add(origin)
      try {
        const parsed = new URL(origin)
        if (parsed.hostname === "127.0.0.1") {
          this.#trustedOrigins.add(`${parsed.protocol}//localhost${parsed.port ? `:${parsed.port}` : ""}`)
        } else if (parsed.hostname === "localhost") {
          this.#trustedOrigins.add(`${parsed.protocol}//127.0.0.1${parsed.port ? `:${parsed.port}` : ""}`)
        }
      } catch {
        // ignore
      }
    }
  }

  #loadConfig(defaultEnabled?: boolean): OpenArtifactConfig {
    const fallback: OpenArtifactConfig = {
      ...DEFAULT_OPEN_ARTIFACT_CONFIG,
      ...(defaultEnabled !== undefined ? { enabled: defaultEnabled } : {}),
    }
    if (!existsSync(this.#configPath)) return fallback
    try {
      const raw = JSON.parse(readFileSync(this.#configPath, "utf8")) as unknown
      const parsed = OpenArtifactConfigSchema.safeParse(raw)
      if (parsed.success) return parsed.data
    } catch {
      // ignore corrupted config file
    }
    return fallback
  }

  #saveConfig(next: OpenArtifactConfig): void {
    this.#config = next
    try {
      mkdirSync(dirname(this.#configPath), { recursive: true })
      writeFileSync(this.#configPath, JSON.stringify(next, null, 2), "utf8")
    } catch {
      // ignore write failure in read-only test dirs
    }
  }

  #emit(event: OpenArtifactSseEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event)
      } catch {
        // ignore listener errors
      }
    }
  }

  #emitState(): void {
    this.#emit({
      type: "state",
      daemonState: this.#daemonState,
      daemonUrl: this.#daemonUrl,
      daemonVersion: this.#daemonVersion,
      daemonError: this.#daemonError,
      embedOrigins: [...this.#embedOrigins],
    })
  }

  #isRuntimeAvailable(): boolean {
    if (this.#daemonBin || process.env.OPEN_ARTIFACTS_DAEMON_BIN) return true
    try {
      const plan = daemonStartPlan({
        ...(this.#home ? { home: this.#home } : {}),
      })
      if (plan.tries.length > 0) return true
    } catch {
      // fallback check below
    }
    try {
      const home = openArtifactsHome(this.#home)
      const runtimes = readRuntimesFile(home)
      if (Array.isArray(runtimes?.runtimes) && runtimes.runtimes.length > 0) {
        return true
      }
    } catch {
      // ignore
    }
    return false
  }

  #collectRuntimeReadDirs(): string[] {
    const dirs: string[] = []
    try {
      const home = openArtifactsHome(this.#home)
      const skillsDir = join(home, "skills")
      if (existsSync(skillsDir)) dirs.push(skillsDir)
      const runtimes = readRuntimesFile(home)
      for (const entry of runtimes?.runtimes ?? []) {
        if (entry?.dir && existsSync(entry.dir)) {
          dirs.push(entry.dir)
        }
      }
    } catch {
      // ignore
    }
    return dirs
  }

  #recordRootForSession(sessionId: string, rootDir: string | null | undefined): void {
    if (!rootDir || !isAbsolute(rootDir) || rootDir.includes("\0")) return
    const canon = canonicalizeExistingOrAncestor(rootDir)
    let set = this.#trackedRootsBySession.get(sessionId)
    if (!set) {
      set = new Set<string>()
      this.#trackedRootsBySession.set(sessionId, set)
    }
    set.add(canon)
    this.#allTrackedRoots.add(canon)
  }

  async #refreshDaemonMeta(harness: Harness): Promise<void> {
    try {
      const state = await readDaemon(this.#home)
      if (state) {
        this.#daemonUrl = state.url
        this.#daemonVersion = state.version ?? this.#daemonVersion
      }
    } catch {
      // ignore
    }
    try {
      const originsRes = await harness.embedOrigins()
      if (Array.isArray(originsRes?.origins)) {
        this.#embedOrigins = [...new Set(originsRes.origins)]
      }
    } catch {
      if (this.#daemonUrl) {
        const origin = this.#normalizeOrigin(this.#daemonUrl)
        if (origin && !this.#embedOrigins.includes(origin)) {
          this.#embedOrigins = [origin]
        }
      }
    }
    if (this.#embedOrigins.length === 0 && this.#daemonUrl) {
      const origin = this.#normalizeOrigin(this.#daemonUrl)
      if (origin) this.#embedOrigins = [origin]
    }
  }

  async #ensureConnected(options: { readonly allowAutoStart?: boolean } = {}): Promise<Harness | null> {
    if (this.#closed) return null
    if (!this.#config.enabled) {
      this.#daemonState = "disabled"
      return null
    }
    if (this.#harness?.connected) {
      this.#daemonState = "connected"
      await this.#refreshDaemonMeta(this.#harness)
      return this.#harness
    }
    if (this.#connectPromise) {
      return this.#connectPromise
    }

    const allowStart = options.allowAutoStart ?? this.#config.autoStart
    const runtimeAvailable = this.#isRuntimeAvailable()
    const existingDaemon = await readDaemon(this.#home).catch(() => null)
    if (!existingDaemon && !runtimeAvailable) {
      this.#daemonState = "unavailable"
      this.#daemonUrl = null
      this.#daemonError = "未检测到本机 Open Artifacts 运行时，请先安装或启动 Open Artifacts。"
      return null
    }

    this.#daemonState = "connecting"
    this.#daemonError = null

    const task = (async (): Promise<Harness | null> => {
      try {
        if (this.#harness) {
          this.#disconnectHarnessOnly()
        }
        const trustedOrigins = [...this.#trustedOrigins]
        const harness = await this.#harnessFactory({
          harness: OPEN_ARTIFACT_HARNESS_NAME,
          agentName: "Medical Spatial Studio",
          commands: ["artifact"],
          profile: {
            title: "Medical Spatial Studio",
          },
          caps: {
            wake: { resume: true, mode: "draft" },
            tools: "native",
            library: "cards",
          },
          embed: {
            origins: trustedOrigins.length > 0 ? trustedOrigins : ["http://127.0.0.1:43101"],
            mode: "frame",
            remote: this.#config.allowRemoteTypes ? "allow" : "deny",
          },
          ...(this.#home ? { home: this.#home } : {}),
          autoStart: allowStart,
          ...(this.#daemonBin ? { daemon: { bin: this.#daemonBin } } : {}),
          wake: (params) => this.#handleWake(params),
          open: (req) => this.#handleHostOpen(req),
        })

        this.#harness = harness
        this.#unsubscribes.push(
          harness.on("state", (st) => {
            if (st === "connected") {
              this.#daemonState = "connected"
              this.#daemonError = null
              void this.#refreshDaemonMeta(harness).then(() => this.#emitState())
            } else if (st === "stopped") {
              this.#daemonState = "stopped"
              this.#emitState()
            } else {
              this.#daemonState = "disconnected"
              this.#emitState()
            }
          }),
          harness.on("artifact", (report: ArtifactReport) => {
            this.#emit({
              type: "artifact-changed",
              change: report.change,
              sessionId: report.session ?? null,
              artifactId: report.artifact.id,
              url: report.artifact.url,
              title: report.artifact.title ?? null,
              artifactType: report.artifact.type ?? null,
              viewUrl: report.artifact.viewUrl ?? null,
              updatedAt: report.artifact.updatedAt ?? new Date().toISOString(),
            })
          }),
          harness.on("event", (evt) => {
            if (evt && typeof evt === "object" && (evt as { type?: unknown }).type === "embed/origins") {
              const origins = (evt as { origins?: unknown }).origins
              if (Array.isArray(origins)) {
                this.#embedOrigins = origins.filter((o): o is string => typeof o === "string")
                this.#emitState()
              }
            }
          }),
        )

        if (harness.connected) {
          this.#daemonState = "connected"
          this.#daemonError = null
          await this.#refreshDaemonMeta(harness)
          this.#emitState()
          return harness
        }

        if (allowStart) {
          await harness.ready()
          if (harness.connected) {
            this.#daemonState = "connected"
            this.#daemonError = null
            await this.#refreshDaemonMeta(harness)
            this.#emitState()
            return harness
          }
        }

        this.#daemonState = existingDaemon ? "disconnected" : "stopped"
        this.#emitState()
        return harness.connected ? harness : null
      } catch (err) {
        this.#daemonState = "error"
        this.#daemonError =
          err instanceof Error ? err.message : "连接 Open Artifacts 守护进程失败。"
        this.#emitState()
        return null
      } finally {
        this.#connectPromise = null
      }
    })()

    this.#connectPromise = task
    return task
  }

  #handleHostOpen(req: OpenRequest): boolean {
    const artifactId = extractArtifactIdFromUrl(req.url) ?? extractArtifactIdFromUrl(req.viewUrl) ?? "artifact"
    const viewOrigin = this.#normalizeOrigin(req.viewUrl)
    if (viewOrigin && !this.#embedOrigins.includes(viewOrigin)) {
      this.#embedOrigins = [...this.#embedOrigins, viewOrigin]
    }
    this.#emit({
      type: "host-open",
      sessionId: req.session ?? null,
      artifactId,
      url: req.url,
      viewUrl: req.viewUrl,
      title: req.title ?? artifactId,
      artifactType: null,
      embedOrigins: [...this.#embedOrigins],
      openedAt: new Date().toISOString(),
    })
    return true
  }

  #handleWake(params: WakeDeliverParams): WakeAnswer {
    const sessionId = params.session?.trim() ?? ""
    if (!sessionId) return "failed"
    const sourceRec =
      params.source && typeof params.source === "object"
        ? (params.source as unknown as Record<string, unknown>)
        : null
    const fromObj =
      sourceRec?.from && typeof sourceRec.from === "object"
        ? (sourceRec.from as Record<string, unknown>)
        : null
    const fromKind =
      typeof fromObj?.kind === "string" && fromObj.kind.trim()
        ? fromObj.kind.trim()
        : "owner"

    const artifactUrl =
      (typeof params.artifact === "string" && params.artifact) ||
      (typeof sourceRec?.url === "string" && sourceRec.url) ||
      null
    const artifactId =
      (typeof sourceRec?.artifactId === "string" && sourceRec.artifactId) ||
      extractArtifactIdFromUrl(artifactUrl) ||
      null
    const artifactTitle =
      (typeof sourceRec?.title === "string" && sourceRec.title.trim()) ||
      artifactId

    const rawText = (params.text ?? "").trim()
    if (!rawText) return "failed"
    const prefixedText =
      fromKind === "owner"
        ? rawText
        : `[来自协作者 (${fromKind}) 的只读评论，仅供参考] ${rawText}`

    let persistedWake: OpenArtifactPendingWake | null = null
    if (this.#sessionStore) {
      const found = this.#sessionStore.findSessionWorkspace(sessionId)
      const wsId = found?.workspaceId ?? this.#primaryWorkspaceId
      persistedWake = this.#sessionStore.addPendingWake(wsId, {
        sessionId,
        artifactId,
        artifactUrl,
        artifactTitle,
        text: prefixedText,
        fromKind,
      })
    }

    const wakePayload: OpenArtifactPendingWake = persistedWake ?? {
      wakeId: `wake-${Date.now().toString(36)}`,
      sessionId,
      artifactId,
      artifactUrl,
      artifactTitle,
      text: prefixedText,
      fromKind,
      createdAt: new Date().toISOString(),
    }

    this.#emit({
      type: "wake",
      wake: wakePayload,
    })

    return "drafted"
  }

  #disconnectHarnessOnly(): void {
    for (const unsub of this.#unsubscribes) {
      try {
        unsub()
      } catch {
        // ignore
      }
    }
    this.#unsubscribes = []
    if (this.#harness) {
      try {
        this.#harness.close()
      } catch {
        // ignore
      }
      this.#harness = null
    }
    this.#attachedSessions.clear()
  }

  subscribe(listener: (event: OpenArtifactSseEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  async #fetchDaemonLibrary(daemon: DaemonState): Promise<{
    readonly artifacts: OpenArtifactSummary[]
    readonly types: OpenArtifactTypeInfo[]
  }> {
    const artifacts: OpenArtifactSummary[] = []
    const types: OpenArtifactTypeInfo[] = []

    try {
      const listRes = (await daemonApi(daemon, "artifacts.list", {
        method: "GET",
      })) as Record<string, unknown>
      const items = Array.isArray(listRes?.artifacts)
        ? listRes.artifacts
        : Array.isArray(listRes)
          ? listRes
          : []
      for (const raw of items) {
        if (!raw || typeof raw !== "object") continue
        const rec = raw as Record<string, unknown>
        const id = typeof rec.id === "string" ? rec.id : ""
        if (!id) continue
        const url =
          typeof rec.url === "string"
            ? rec.url
            : `open-artifacts://artifact/${id}`
        const owner =
          rec.owner && typeof rec.owner === "object"
            ? (rec.owner as Record<string, unknown>)
            : null
        const sessionId =
          typeof owner?.session === "string"
            ? owner.session
            : typeof rec.session === "string"
              ? rec.session
              : null
        const root =
          typeof rec.root === "string"
            ? rec.root
            : typeof rec.folder === "string"
              ? rec.folder
              : null
        if (root && sessionId) {
          this.#recordRootForSession(sessionId, root)
        } else if (root) {
          this.#allTrackedRoots.add(canonicalizeExistingOrAncestor(root))
        }
        const viewUrl =
          typeof rec.view_url === "string"
            ? rec.view_url
            : typeof rec.viewUrl === "string"
              ? rec.viewUrl
              : `${daemon.url.replace(/\/$/, "")}/a/${encodeURIComponent(id)}`
        artifacts.push(
          OpenArtifactSummarySchema.parse({
            id,
            url,
            title:
              typeof rec.title === "string" && rec.title.trim()
                ? rec.title.trim()
                : id,
            type:
              typeof rec.type === "string" && rec.type.trim()
                ? rec.type.trim()
                : "page",
            viewUrl,
            publicUrl:
              typeof rec.public_url === "string"
                ? rec.public_url
                : typeof rec.publicUrl === "string"
                  ? rec.publicUrl
                  : null,
            thumbnail:
              typeof rec.thumbnail === "string" && rec.thumbnail
                ? rec.thumbnail
                : null,
            sessionId,
            workspace:
              typeof rec.workspace === "string" ? rec.workspace : null,
            pinned: typeof rec.pinned === "boolean" ? rec.pinned : undefined,
            updatedAt:
              typeof rec.updated_at === "string"
                ? rec.updated_at
                : typeof rec.updatedAt === "string"
                  ? rec.updatedAt
                  : new Date().toISOString(),
          }),
        )
      }
    } catch {
      // non-fatal if daemon does not support artifacts.list
    }

    try {
      const typesRes = (await daemonApi(daemon, "types.list", {
        method: "GET",
      })) as Record<string, unknown>
      const items = Array.isArray(typesRes?.types)
        ? typesRes.types
        : Array.isArray(typesRes)
          ? typesRes
          : []
      for (const raw of items) {
        if (!raw || typeof raw !== "object") continue
        const rec = raw as Record<string, unknown>
        const id = typeof rec.id === "string" ? rec.id : ""
        if (!id) continue
        types.push(
          OpenArtifactTypeInfoSchema.parse({
            id,
            name:
              typeof rec.name === "string" && rec.name.trim()
                ? rec.name.trim()
                : id,
            description:
              typeof rec.description === "string" ? rec.description : "",
            version: typeof rec.version === "string" ? rec.version : null,
            remote: typeof rec.remote === "boolean" ? rec.remote : undefined,
            url: typeof rec.url === "string" ? rec.url : null,
          }),
        )
      }
    } catch {
      // ignore
    }

    return { artifacts, types }
  }

  async getStatus(options: { readonly probeConnect?: boolean } = {}): Promise<OpenArtifactStatusResponse> {
    const runtimeAvailable = this.#isRuntimeAvailable()
    if (!this.#config.enabled) {
      this.#daemonState = "disabled"
      return OpenArtifactStatusResponseSchema.parse({
        harnessName: OPEN_ARTIFACT_HARNESS_NAME,
        config: this.#config,
        daemonState: "disabled",
        daemonUrl: null,
        daemonVersion: null,
        daemonError: null,
        runtimeAvailable,
        embedOrigins: [],
        types: [],
        artifacts: [],
      })
    }

    if (options.probeConnect !== false && !this.#harness?.connected) {
      await this.#ensureConnected({ allowAutoStart: false })
    }

    const daemon = await readDaemon(this.#home).catch(() => null)
    let artifacts: OpenArtifactSummary[] = []
    let types: OpenArtifactTypeInfo[] = []
    if (daemon) {
      this.#daemonUrl = daemon.url
      this.#daemonVersion = daemon.version ?? this.#daemonVersion
      const origin = this.#normalizeOrigin(daemon.url)
      if (origin && !this.#embedOrigins.includes(origin)) {
        this.#embedOrigins = [...this.#embedOrigins, origin]
      }
      const lib = await this.#fetchDaemonLibrary(daemon)
      artifacts = lib.artifacts
      types = lib.types
    }

    return OpenArtifactStatusResponseSchema.parse({
      harnessName: OPEN_ARTIFACT_HARNESS_NAME,
      config: this.#config,
      daemonState: this.#daemonState,
      daemonUrl: this.#daemonUrl,
      daemonVersion: this.#daemonVersion,
      daemonError: this.#daemonError,
      runtimeAvailable,
      embedOrigins: [...this.#embedOrigins],
      types,
      artifacts,
    })
  }

  async updateConfig(
    patch: UpdateOpenArtifactConfigRequest,
  ): Promise<OpenArtifactStatusResponse> {
    const prev = this.#config
    const next: OpenArtifactConfig = {
      enabled: patch.enabled ?? prev.enabled,
      autoStart: patch.autoStart ?? prev.autoStart,
      allowRemoteTypes: patch.allowRemoteTypes ?? prev.allowRemoteTypes,
    }
    this.#saveConfig(next)

    if (!next.enabled) {
      this.#disconnectHarnessOnly()
      this.#daemonState = "disabled"
      this.#daemonError = null
      this.#emitState()
    } else if (
      next.enabled &&
      (!prev.enabled || prev.allowRemoteTypes !== next.allowRemoteTypes)
    ) {
      this.#disconnectHarnessOnly()
      await this.#ensureConnected({ allowAutoStart: next.autoStart })
    }
    return this.getStatus({ probeConnect: false })
  }

  async startDaemon(): Promise<OpenArtifactStatusResponse> {
    if (!this.#config.enabled) {
      this.#saveConfig({ ...this.#config, enabled: true })
    }
    const harness = await this.#ensureConnected({ allowAutoStart: true })
    if (harness && !harness.connected) {
      await harness.daemon.start()
      this.#daemonState = "connected"
      this.#daemonError = null
      await this.#refreshDaemonMeta(harness)
      this.#emitState()
    }
    return this.getStatus({ probeConnect: false })
  }

  async stopDaemon(): Promise<OpenArtifactStatusResponse> {
    if (this.#harness) {
      try {
        await this.#harness.daemon.stop()
      } catch (err) {
        this.#daemonError =
          err instanceof Error ? err.message : "停止 Open Artifacts 守护进程失败。"
      }
    }
    this.#daemonState = "stopped"
    this.#emitState()
    return this.getStatus({ probeConnect: false })
  }

  async restartDaemon(): Promise<OpenArtifactStatusResponse> {
    if (!this.#config.enabled) {
      this.#saveConfig({ ...this.#config, enabled: true })
    }
    const harness = await this.#ensureConnected({ allowAutoStart: true })
    if (harness) {
      await harness.daemon.restart()
      this.#daemonState = "connected"
      this.#daemonError = null
      await this.#refreshDaemonMeta(harness)
      this.#emitState()
    }
    return this.getStatus({ probeConnect: false })
  }

  async attachSession(
    sessionId: string,
    title?: string,
    status: SessionStatus = "idle",
  ): Promise<{ readonly attached: boolean }> {
    if (!this.#config.enabled) return { attached: false }
    const harness = await this.#ensureConnected({ allowAutoStart: this.#config.autoStart })
    if (!harness || !harness.connected) return { attached: false }
    try {
      await harness.attach({
        session: sessionId,
        workspace: this.#workspaceDir,
        ...(title ? { title } : {}),
        status,
      })
      this.#attachedSessions.add(sessionId)
      return { attached: true }
    } catch {
      return { attached: false }
    }
  }

  async setSessionStatus(
    sessionId: string,
    status: SessionStatus,
  ): Promise<void> {
    if (!this.#config.enabled || !this.#harness?.connected) return
    try {
      if (!this.#attachedSessions.has(sessionId)) {
        await this.#harness.attach({
          session: sessionId,
          workspace: this.#workspaceDir,
          status,
        })
        this.#attachedSessions.add(sessionId)
      } else {
        await this.#harness.status(
          { session: sessionId, workspace: this.#workspaceDir },
          status,
        )
      }
    } catch {
      // non-fatal
    }
  }

  async listArtifacts(): Promise<OpenArtifactListResponse> {
    const status = await this.getStatus({ probeConnect: true })
    return {
      artifacts: status.artifacts,
      embedOrigins: status.embedOrigins,
    }
  }

  async openArtifact(artifactId: string): Promise<OpenArtifactOpenResponse> {
    if (!this.#config.enabled) {
      throw new CoreStoreError("WORKER_UNAVAILABLE", "Open Artifacts 协作画布尚未启用。")
    }
    const harness = await this.#ensureConnected({ allowAutoStart: true })
    const daemon = await readDaemon(this.#home).catch(() => null)
    if (!daemon) {
      throw new CoreStoreError("WORKER_UNAVAILABLE", "Open Artifacts 守护进程未运行。")
    }
    const lib = await this.#fetchDaemonLibrary(daemon)
    const found = lib.artifacts.find((a) => a.id === artifactId)
    if (!found) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `未找到产物 ${artifactId}。`)
    }
    let viewUrl = found.viewUrl ?? `${daemon.url.replace(/\/$/, "")}/a/${encodeURIComponent(artifactId)}`
    if (harness?.connected) {
      try {
        const resolved = await harness.viewUrl(found.url)
        if (resolved) viewUrl = resolved
      } catch {
        // fallback to daemon URL
      }
      await this.#refreshDaemonMeta(harness)
    }
    const viewOrigin = this.#normalizeOrigin(viewUrl)
    if (viewOrigin && !this.#embedOrigins.includes(viewOrigin)) {
      this.#embedOrigins = [...this.#embedOrigins, viewOrigin]
    }
    return {
      artifact: { ...found, viewUrl },
      viewUrl,
      embedOrigins: [...this.#embedOrigins],
    }
  }

  async updateArtifactMetadata(
    artifactId: string,
    patch: UpdateOpenArtifactMetadataRequest,
  ): Promise<OpenArtifactSummary> {
    const daemon = await readDaemon(this.#home).catch(() => null)
    if (!daemon) {
      throw new CoreStoreError("WORKER_UNAVAILABLE", "Open Artifacts 守护进程未运行。")
    }
    await daemonApi(daemon, "artifacts.update", {
      method: "POST",
      body: {
        id: artifactId,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      },
    })
    const lib = await this.#fetchDaemonLibrary(daemon)
    const updated = lib.artifacts.find((a) => a.id === artifactId)
    if (!updated) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `未找到产物 ${artifactId}。`)
    }
    return updated
  }

  async deleteArtifact(artifactId: string): Promise<{ readonly deleted: true; readonly id: string }> {
    const daemon = await readDaemon(this.#home).catch(() => null)
    if (!daemon) {
      throw new CoreStoreError("WORKER_UNAVAILABLE", "Open Artifacts 守护进程未运行。")
    }
    await daemonApi(daemon, "artifacts.delete", {
      method: "POST",
      body: { id: artifactId },
    })
    return { deleted: true, id: artifactId }
  }

  async fetchArtifactThumbnail(
    artifactId: string,
    version?: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly contentType: string } | null> {
    const daemon = await readDaemon(this.#home).catch(() => null)
    if (!daemon) return null
    const qs = version ? `?v=${encodeURIComponent(version)}` : ""
    const url = `${daemon.url.replace(/\/$/, "")}/api/open-artifacts.artifacts.thumbnail?id=${encodeURIComponent(artifactId)}${qs ? `&v=${encodeURIComponent(version ?? "")}` : ""}`
    try {
      const resp = await fetch(url, {
        headers: daemon.token ? { Authorization: `Bearer ${daemon.token}` } : {},
      })
      if (!resp.ok) return null
      const contentType = (resp.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
      if (!ALLOWED_THUMBNAIL_MIMES.has(contentType)) return null
      const buf = new Uint8Array(await resp.arrayBuffer())
      if (buf.byteLength === 0 || buf.byteLength > MAX_THUMBNAIL_BYTES) return null
      return { bytes: buf, contentType }
    } catch {
      return null
    }
  }

  async callTool(
    toolName: OpenArtifactToolName,
    args: Record<string, unknown>,
    sessionId: string,
    sessionTitle?: string,
  ): Promise<OpenArtifactToolCallResponse> {
    if (!this.#config.enabled) {
      throw new CoreStoreError("WORKER_UNAVAILABLE", "Open Artifacts 协作画布已关闭，请在设置中启用。")
    }
    assertSafeOpenArtifactToolArgs(toolName, args)
    const harness = await this.#ensureConnected({ allowAutoStart: true })
    if (!harness || !harness.connected) {
      throw new CoreStoreError(
        "WORKER_UNAVAILABLE",
        this.#daemonError ?? "Open Artifacts 守护进程未连接，请在设置中启动。",
      )
    }

    if (!this.#attachedSessions.has(sessionId)) {
      await this.attachSession(sessionId, sessionTitle, "running")
    }

    const result = await harness.call(toolName, args, {
      session: sessionId,
      workspace: this.#workspaceDir,
    })

    const rawText = formatToolResultText(result)
    const action =
      typeof args.action === "string" && args.action.trim()
        ? args.action.trim().toLowerCase()
        : toolName === "Artifact"
          ? "publish"
          : "call"

    const receipt =
      toolName === "Artifact" && !result.isError
        ? extractReceiptFromArtifactResult(action, result, args, rawText)
        : null

    if (receipt?.root) {
      this.#recordRootForSession(sessionId, receipt.root)
    }

    // Also refresh library roots if publish/quickstart succeeded
    if (toolName === "Artifact" && !result.isError) {
      const daemon = await readDaemon(this.#home).catch(() => null)
      if (daemon) {
        await this.#fetchDaemonLibrary(daemon).catch(() => undefined)
      }
    }

    const suffix = receipt
      ? `\n\n<!--MS_OA_RECEIPT:${JSON.stringify(receipt)}-->`
      : ""

    return {
      ok: !result.isError,
      text: `${rawText || JSON.stringify(result)}${suffix}`,
      receipt,
      ...(result.isError ? { isError: true } : {}),
    }
  }

  #assertAllowedArtifactPath(
    rawPath: string,
    mode: "read" | "write",
    sessionId: string,
  ): { readonly resolvedPath: string } {
    if (!rawPath || !isAbsolute(rawPath) || rawPath.includes("\0")) {
      throw new CoreStoreError("PERMISSION_DENIED", "仅允许使用位于 Open Artifacts 产物 <root> 目录内的绝对路径。")
    }
    const candidate = canonicalizeExistingOrAncestor(rawPath)
    const sessionRoots = this.#trackedRootsBySession.get(sessionId)
    const candidateRoots = new Set<string>([
      ...(sessionRoots ?? []),
      ...this.#allTrackedRoots,
    ])

    for (const rootDir of candidateRoots) {
      if (!isInsideDir(candidate, rootDir)) continue
      const rel = relative(canonicalizeExistingOrAncestor(rootDir), candidate).replaceAll("\\", "/")
      const segments = rel.split("/").filter(Boolean)
      if (
        segments.some((seg) => seg === "..") ||
        (segments[0] !== undefined &&
          (FORBIDDEN_ROOT_SUBDIRS.has(segments[0]) ||
            FORBIDDEN_ROOT_FILES.has(segments[0])))
      ) {
        throw new CoreStoreError("PERMISSION_DENIED", "禁止访问 Open Artifacts 保留目录或元数据文件。")
      }
      return { resolvedPath: candidate }
    }

    if (mode === "read") {
      for (const dir of this.#collectRuntimeReadDirs()) {
        if (!isInsideDir(candidate, dir)) continue
        const rel = relative(canonicalizeExistingOrAncestor(dir), candidate).replaceAll("\\", "/")
        if (
          rel === "" ||
          rel === "SKILL.md" ||
          rel === "README.md" ||
          rel.endsWith("/SKILL.md") ||
          rel.startsWith("reference/") ||
          rel.includes("/reference/") ||
          rel.startsWith("vendor/artifact-types/") ||
          rel.startsWith("open-artifacts/")
        ) {
          return { resolvedPath: candidate }
        }
      }
    }

    throw new CoreStoreError(
      "PERMISSION_DENIED",
      mode === "write"
        ? "仅允许写入 Open Artifacts 已创建产物的 <root> 目录内文件（请先调用 Artifact publish 获取 root）。"
        : "仅允许读取 Open Artifacts 产物目录或类型规范（SKILL.md / reference/）内的文件。",
    )
  }

  async listArtifactFiles(
    dirPath: string,
    sessionId: string,
  ): Promise<Array<{ readonly path: string; readonly kind: "file" | "dir"; readonly bytes: number }>> {
    const daemon = await readDaemon(this.#home).catch(() => null)
    if (daemon) await this.#fetchDaemonLibrary(daemon).catch(() => undefined)
    const { resolvedPath } = this.#assertAllowedArtifactPath(dirPath, "read", sessionId)
    const results: Array<{ path: string; kind: "file" | "dir"; bytes: number }> = []
    const walk = async (current: string, depth: number) => {
      if (depth > 4 || results.length >= 200) return
      const entries = await readdir(current, { withFileTypes: true })
      for (const entry of entries) {
        if (results.length >= 200) break
        if (FORBIDDEN_ROOT_SUBDIRS.has(entry.name)) continue
        const full = join(current, entry.name)
        const rel = relative(resolvedPath, full).replaceAll("\\", "/")
        if (entry.isDirectory()) {
          results.push({ path: rel, kind: "dir", bytes: 0 })
          await walk(full, depth + 1)
        } else if (entry.isFile()) {
          const st = await stat(full).catch(() => null)
          results.push({ path: rel, kind: "file", bytes: st?.size ?? 0 })
        }
      }
    }
    await walk(resolvedPath, 0)
    return results
  }

  async readArtifactFile(
    filePath: string,
    sessionId: string,
  ): Promise<{ readonly path: string; readonly content: string; readonly bytes: number }> {
    const daemon = await readDaemon(this.#home).catch(() => null)
    if (daemon) await this.#fetchDaemonLibrary(daemon).catch(() => undefined)
    const { resolvedPath } = this.#assertAllowedArtifactPath(filePath, "read", sessionId)
    const st = await stat(resolvedPath).catch(() => null)
    if (!st || !st.isFile()) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", "指定的 Open Artifacts 产物文件不存在。")
    }
    if (st.size > MAX_WORKSPACE_FILE_BYTES) {
      throw new CoreStoreError("LIMIT_EXCEEDED", "文件体积超过 1 MiB 读取上限。")
    }
    const content = await readFile(resolvedPath, "utf8")
    return { path: resolvedPath, content, bytes: st.size }
  }

  async writeArtifactFile(
    filePath: string,
    content: string,
    sessionId: string,
  ): Promise<{ readonly path: string; readonly bytes: number; readonly notifiedDaemon: boolean }> {
    const daemon = await readDaemon(this.#home).catch(() => null)
    if (daemon) await this.#fetchDaemonLibrary(daemon).catch(() => undefined)
    const bytes = Buffer.byteLength(content, "utf8")
    if (bytes > MAX_WORKSPACE_FILE_BYTES) {
      throw new CoreStoreError("LIMIT_EXCEEDED", "单次写入文件超过 1 MiB 上限。")
    }
    const { resolvedPath } = this.#assertAllowedArtifactPath(filePath, "write", sessionId)
    await mkdir(dirname(resolvedPath), { recursive: true })
    await writeFile(resolvedPath, content, "utf8")

    let notifiedDaemon = false
    if (this.#harness?.connected) {
      try {
        await this.#harness.wrote([resolvedPath], {
          session: sessionId,
          workspace: this.#workspaceDir,
        })
        notifiedDaemon = true
      } catch {
        // non-fatal; daemon file watcher also detects edits
      }
    }
    return { path: resolvedPath, bytes, notifiedDaemon }
  }

  registerTrustedRootForTest(sessionId: string, rootDir: string): void {
    this.#recordRootForSession(sessionId, rootDir)
  }

  close(): void {
    this.#closed = true
    this.#listeners.clear()
    this.#disconnectHarnessOnly()
  }
}

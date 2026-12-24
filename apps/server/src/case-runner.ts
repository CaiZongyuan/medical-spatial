import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { StringDecoder } from "node:string_decoder"
import {
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"

export interface CaseScriptParamOption {
  readonly value: string
  readonly label: string
}

export interface CaseScriptParamSpec {
  readonly name: string
  readonly label: string
  readonly type: "select" | "text"
  readonly default?: string
  readonly placeholder?: string
  readonly options?: readonly CaseScriptParamOption[]
}

export interface CaseScriptDefinition {
  readonly id: string
  readonly stage: string
  readonly label: string
  readonly description: string
  readonly scriptFile: string
  readonly fixedArgs?: readonly string[]
  readonly params?: readonly CaseScriptParamSpec[]
}

export interface RegisteredCaseDefinition {
  readonly id: string
  readonly title: string
  readonly organ: string
  readonly modality: string
  readonly source: string
  readonly summary: string
  readonly bundleId?: string
  readonly studioProjectId?: string
  readonly scripts: readonly CaseScriptDefinition[]
}

interface LoadedCaseEntry {
  readonly def: RegisteredCaseDefinition
  readonly caseRoot: string
  readonly scriptsDir: string
  readonly uvDirectory: string | null
  readonly uvEnvLabel: string
}

export interface CaseScriptJobRecord {
  readonly jobId: string
  readonly kind: "case-script" | "download-model" | "install-runtime"
  readonly caseId: string
  readonly scriptId: string
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled"
  progress: number
  phase: string
  message: string
  logs: string[]
  result: Record<string, unknown> | null
  error: string | null
  readonly createdAt: string
  updatedAt: string
}

export interface LiveCoreBridgeConfig {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly token: string
  readonly revokeToken: () => void
}

export interface WorkspaceProjectLookupItem {
  readonly projectId: string
  readonly name: string
  readonly volumeId: string | null
  readonly hasSegmentation: boolean
  readonly meshCount: number
}

const PROGRESS_RE = /^\[\s*(\d{1,3})%\]\s*\(([^)]+)\)\s*(.*)$/
const RESULT_PREFIX = "__CASE_RESULT__:"
const MAX_LOG_LINES = 300
// Strip ANSI CSI/OSC escape codes that corrupt browser log panes
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g
const TQDM_PCT_RE = /(\d{1,3})%\|[^|]*\|\s*([^\r\n]*)/

function sanitizeLogLine(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\u0000/g, "")
    .trimEnd()
}

export interface ModelPresetOverride {
  displayName?: string
  enabled?: boolean
  note?: string
}

const INFERENCE_BACKEND_SPECS = [
  { id: "totalsegmentator", defaultLabel: "本机深度学习引擎 (GPU/CPU)" },
  { id: "http", defaultLabel: "远程 HTTP 推理服务" },
  { id: "heuristic-smoke", defaultLabel: "快速烟测引擎 (零 GPU)" },
] as const

export interface WorkbenchModelConfig {
  backend: string
  task: string
  device: string
  defaultModelId: string
  autoReconstruct3d: boolean
  modelEndpoint: string
  atlasDir: string
  weightsDir: string
  modelPresets: Record<string, ModelPresetOverride>
  backendLabels: Record<string, string>
}

export interface PublicWorkbenchModelConfig {
  readonly backend: string
  readonly task: string
  readonly device: string
  readonly defaultModelId: string
  readonly autoReconstruct3d: boolean
  readonly modelEndpoint: string
  readonly atlasDirConfigured: boolean
  readonly weightsDirConfigured: boolean
  readonly modelPresets: Record<string, ModelPresetOverride>
  readonly backendLabels: Record<string, string>
}

const ALLOWED_DEVICE_IDS = new Set(["auto", "gpu", "cpu"])
const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function isValidPublicModelEndpoint(raw: string): boolean {
  if (raw === "") return true
  if (containsLocalFilesystemPath(raw)) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function redactLocalPath(value: string, fallback = ""): string {
  return containsLocalFilesystemPath(value) ? fallback : value
}

function toPublicModelConfig(config: WorkbenchModelConfig): PublicWorkbenchModelConfig {
  const backendLabels: Record<string, string> = {}
  for (const [id, label] of Object.entries(config.backendLabels)) {
    const clean = redactLocalPath(label)
    if (clean) backendLabels[id] = clean
  }

  const modelPresets: Record<string, ModelPresetOverride> = {}
  for (const [id, preset] of Object.entries(config.modelPresets)) {
    const entry: ModelPresetOverride = {}
    if (preset.displayName) {
      const cleanName = redactLocalPath(preset.displayName)
      if (cleanName) entry.displayName = cleanName
    }
    if (typeof preset.enabled === "boolean") {
      entry.enabled = preset.enabled
    }
    if (preset.note) {
      const cleanNote = redactLocalPath(preset.note)
      if (cleanNote) entry.note = cleanNote
    }
    modelPresets[id] = entry
  }

  const safeBackend = INFERENCE_BACKEND_SPECS.some((b) => b.id === config.backend)
    ? config.backend
    : "totalsegmentator"
  const safeDevice = ALLOWED_DEVICE_IDS.has(config.device) ? config.device : "auto"
  const safeDefaultModelId = TOTALSEG_MODEL_SPECS.some((s) => s.id === config.defaultModelId)
    ? config.defaultModelId
    : "liver_vessels"
  const safeTask = SAFE_TASK_ID_RE.test(config.task)
    ? config.task
    : "liver_and_lesions"
  const safeEndpoint = isValidPublicModelEndpoint(config.modelEndpoint)
    ? config.modelEndpoint
    : ""

  return {
    backend: safeBackend,
    task: safeTask,
    device: safeDevice,
    defaultModelId: safeDefaultModelId,
    autoReconstruct3d: config.autoReconstruct3d,
    modelEndpoint: safeEndpoint,
    atlasDirConfigured: config.atlasDir.trim().length > 0,
    weightsDirConfigured: config.weightsDir.trim().length > 0,
    modelPresets,
    backendLabels,
  }
}

const TOTALSEG_MODEL_SPECS = [
  {
    id: "liver_vessels",
    category: "liver",
    organLabel: "肝脏 · 血管与肿瘤",
    modality: "CT",
    label: "肝脏血管与病灶分割",
    datasetPrefix: "Dataset008_HepaticVessel",
    taskId: 8,
    outputs: ["liver_vessels", "liver_tumor"],
    description: "检测门静脉/肝静脉血管树与肝脏占位病灶",
  },
  {
    id: "liver_fast",
    category: "liver",
    organLabel: "肝脏 · 全肝与病灶",
    modality: "CT",
    label: "全肝轮廓与血管病灶分割",
    datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
    taskId: 297,
    outputs: ["liver", "liver_vessels", "liver_tumor"],
    description: "联合提取肝脏整体轮廓、肝内血管与占位病灶",
  },
  {
    id: "liver_segments",
    category: "liver",
    organLabel: "肝脏 · 8 肝段",
    modality: "CT",
    label: "Couinaud 8 肝段全量分割",
    datasetPrefix: "Dataset570_ct_liver_segments",
    taskId: 570,
    outputs: [
      "liver_segment_1",
      "liver_segment_2",
      "liver_segment_3",
      "liver_segment_4",
      "liver_segment_5",
      "liver_segment_6",
      "liver_segment_7",
      "liver_segment_8",
    ],
    description: "自动划分 S1–S8 八个肝段，支持切除模拟与体积统计",
  },
  {
    id: "lung_nodules",
    category: "thorax",
    organLabel: "胸部 · 肺结节",
    modality: "CT",
    label: "肺结节与肺实质检测",
    datasetPrefix: "Dataset913_lung_nodules",
    taskId: 913,
    outputs: ["lung", "lung_nodules"],
    description: "胸部 CT 肺结节自动检出与 3D 定位（权重缺失时按需自动下载）",
  },
  {
    id: "total_fast",
    category: "abdomen",
    organLabel: "全身 · 胸腹多器官",
    modality: "CT",
    label: "胸腹多器官快速分割",
    datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
    taskId: 297,
    outputs: ["liver", "spleen", "kidney_left", "kidney_right", "pancreas", "aorta", "stomach"],
    description: "3mm 快速提取肝、脾、双肾、胰腺、主动脉与胃部轮廓并构建 3D",
  },
] as const

function findNearestPyprojectDir(startDir: string): string | null {
  let cur = resolve(startDir)
  for (let depth = 0; depth < 4; depth++) {
    if (existsSync(join(cur, "pyproject.toml"))) return cur
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function isSafeFileName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..") &&
    !name.includes("\0")
  )
}

function defaultStudioProjectIdsForCase(def: RegisteredCaseDefinition): string[] {
  const candidates: string[] = []
  if (def.studioProjectId) candidates.push(def.studioProjectId)
  if (def.id === "case01") {
    candidates.push("atlas-case01", "example-liver-atlas-case01")
  } else if (def.id === "case02") {
    candidates.push("atlas-case02")
  } else if (def.id === "idc-nsclc-lung1-215") {
    candidates.push("idc-nsclc-lung1-215", "example-lung1-215")
  } else if (def.id === "custom-nifti-ct") {
    candidates.push("study-custom-nifti-ct")
  } else {
    candidates.push(def.id, `atlas-${def.id}`, `study-${def.id}`)
  }
  return candidates
}

function buildCliPreview(entry: LoadedCaseEntry, script: CaseScriptDefinition, params?: Record<string, string>): string {
  const base = entry.uvDirectory
    ? `uv run --directory ${entry.uvEnvLabel} python cases/scripts/${script.scriptFile}`
    : `uv run cases/scripts/${script.scriptFile}`
  const parts = [base, ...(script.fixedArgs ?? [])]
  for (const spec of script.params ?? []) {
    const val = params?.[spec.name] ?? spec.default ?? ""
    if (val) {
      parts.push(`--${spec.name}`, val)
    }
  }
  return parts.join(" ")
}

function hasAnyWeightsFiles(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true })
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith(".pth")) return true
      if (ent.isDirectory()) {
        if (ent.name === "fold_0") return true
        if (hasAnyWeightsFiles(join(dirPath, ent.name))) return true
      }
    }
  } catch {
    return false
  }
  return false
}

let cachedGpuProbe: { checked: boolean; gpuName: string | null } = {
  checked: false,
  gpuName: null,
}

function detectNvidiaGpuName(): string | null {
  if (cachedGpuProbe.checked) return cachedGpuProbe.gpuName
  try {
    const raw = execFileSync("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], {
      timeout: 2000,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const first = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean)
    cachedGpuProbe = { checked: true, gpuName: first ?? null }
  } catch {
    cachedGpuProbe = { checked: true, gpuName: null }
  }
  return cachedGpuProbe.gpuName
}

export interface CaseScriptRunnerOptions {
  readonly caseRoots: readonly string[]
  readonly bundlesDir: string
  readonly workspaceDir: string
  readonly repoRoot?: string
}

export class CaseScriptRunner {
  private readonly caseRoots: string[]
  private readonly bundlesDir: string
  private readonly workspaceDir: string
  private readonly repoRoot: string
  private readonly jobs = new Map<string, CaseScriptJobRecord>()
  private readonly activeProcs = new Map<string, { proc: ChildProcess; revoke: () => void }>()

  constructor(options: CaseScriptRunnerOptions) {
    this.caseRoots = options.caseRoots.map((r) => resolve(r))
    this.bundlesDir = resolve(options.bundlesDir)
    this.workspaceDir = resolve(options.workspaceDir)
    this.repoRoot = resolve(options.repoRoot ?? process.cwd())
  }

  get enabled(): boolean {
    return this.caseRoots.length > 0
  }

  private loadEntries(): LoadedCaseEntry[] {
    const out: LoadedCaseEntry[] = []
    const seenIds = new Set<string>()
    for (const root of this.caseRoots) {
      const regPath = join(root, "registry.json")
      if (!existsSync(regPath)) continue
      try {
        const parsed = JSON.parse(readFileSync(regPath, "utf8")) as { cases?: RegisteredCaseDefinition[] }
        const uvDir = findNearestPyprojectDir(root)
        const uvLabel = uvDir
          ? relative(this.repoRoot, uvDir).replaceAll("\\", "/") || basename(uvDir)
          : "uv"
        const scriptsDir = resolve(root, "scripts")
        for (const def of parsed.cases ?? []) {
          if (!def?.id || seenIds.has(def.id)) continue
          seenIds.add(def.id)
          out.push({
            def,
            caseRoot: root,
            scriptsDir,
            uvDirectory: uvDir,
            uvEnvLabel: uvLabel,
          })
        }
      } catch {
        // Skip unreadable registry cleanly
      }
    }
    return out
  }

  private resolveScript(caseId: string, scriptId: string): {
    entry: LoadedCaseEntry
    script: CaseScriptDefinition
    scriptPath: string
  } {
    const entry = this.loadEntries().find((e) => e.def.id === caseId)
    if (!entry) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `Case "${caseId}" was not found in configured case roots.`)
    }
    const script = entry.def.scripts.find((s) => s.id === scriptId)
    if (!script) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `Script "${scriptId}" was not found for case "${caseId}".`)
    }
    if (!isSafeFileName(script.scriptFile)) {
      throw new CoreStoreError("INVALID_ARGUMENT", "Case script filename is invalid.")
    }
    const scriptPath = resolve(entry.scriptsDir, script.scriptFile)
    const allowedPrefix = entry.scriptsDir.endsWith(sep) ? entry.scriptsDir : `${entry.scriptsDir}${sep}`
    if (!scriptPath.startsWith(allowedPrefix) || !existsSync(scriptPath)) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `Registered script file "${script.scriptFile}" is missing.`)
    }
    return { entry, script, scriptPath }
  }

  listDirectory(projects: readonly WorkspaceProjectLookupItem[]) {
    const byId = new Map(projects.map((p) => [p.projectId, p]))
    const entries = this.loadEntries()
    return entries.map((entry) => {
      const def = entry.def
      const candidateIds = defaultStudioProjectIdsForCase(def)
      let matchedProject: WorkspaceProjectLookupItem | undefined
      for (const cid of candidateIds) {
        const found = byId.get(cid)
        if (found && found.volumeId) {
          matchedProject = found
          break
        }
      }
      const bundleId = def.bundleId ?? def.id
      const manifestPath = join(this.bundlesDir, bundleId, "manifest.json")
      let bundleSurfaceCount = 0
      if (existsSync(manifestPath)) {
        try {
          const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { surfaces?: unknown[] }
          bundleSurfaceCount = Array.isArray(m.surfaces) ? m.surfaces.length : 0
        } catch {
          // ignore
        }
      }
      return {
        id: def.id,
        title: def.title,
        organ: def.organ,
        modality: def.modality,
        source: def.source,
        summary: def.summary,
        uvEnv: entry.uvEnvLabel,
        studyReady: Boolean(matchedProject?.volumeId),
        studioProjectId: matchedProject?.projectId ?? null,
        studioVolumeId: matchedProject?.volumeId ?? null,
        meshCount: matchedProject?.meshCount ?? bundleSurfaceCount,
        scripts: def.scripts.map((s) => ({
          ...s,
          cliPreview: buildCliPreview(entry, s),
        })),
      }
    })
  }

  getScriptSource(caseId: string, scriptId: string) {
    const { entry, script, scriptPath } = this.resolveScript(caseId, scriptId)
    return {
      caseId: entry.def.id,
      scriptId: script.id,
      label: script.label,
      uvEnv: entry.uvEnvLabel,
      scriptFile: `cases/scripts/${script.scriptFile}`,
      cliPreview: buildCliPreview(entry, script),
      source: readFileSync(scriptPath, "utf8"),
    }
  }

  private buildValidatedArgs(
    script: CaseScriptDefinition,
    userParams: Record<string, unknown>,
  ): { cliArgs: string[]; normalizedParams: Record<string, string> } {
    const cliArgs: string[] = [...(script.fixedArgs ?? [])]
    const normalizedParams: Record<string, string> = {}

    for (const spec of script.params ?? []) {
      const raw = userParams[spec.name] ?? spec.default ?? ""
      const val = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim()
      if (spec.type === "select") {
        const allowed = new Set((spec.options ?? []).map((o) => o.value))
        if (!allowed.has(val)) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Invalid value "${val}" for parameter "${spec.name}".`,
          )
        }
        cliArgs.push(`--${spec.name}`, val)
        normalizedParams[spec.name] = val
      } else {
        if (!val) {
          throw new CoreStoreError("INVALID_ARGUMENT", `Parameter "${spec.label}" is required.`)
        }
        if (val.includes("\0") || val.includes("\n") || val.includes("\r")) {
          throw new CoreStoreError("INVALID_ARGUMENT", `Parameter "${spec.name}" contains disallowed characters.`)
        }
        cliArgs.push(`--${spec.name}`, val)
        normalizedParams[spec.name] = val
      }
    }

    cliArgs.push("--bundles-dir", this.bundlesDir, "--workspace-dir", this.workspaceDir)
    return { cliArgs, normalizedParams }
  }

  private createJob(kind: CaseScriptJobRecord["kind"], caseId: string, scriptId: string, message: string): CaseScriptJobRecord {
    const now = new Date().toISOString()
    const rec: CaseScriptJobRecord = {
      jobId: `casejob-${randomUUID().slice(0, 10)}`,
      kind,
      caseId,
      scriptId,
      status: "running",
      progress: 2,
      phase: "launching",
      message,
      logs: [],
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    }
    this.jobs.set(rec.jobId, rec)
    return rec
  }

  private appendLog(job: CaseScriptJobRecord, line: string) {
    const clean = sanitizeLogLine(line)
    if (!clean.trim()) return
    const prev = job.logs[job.logs.length - 1]
    const isProgressBar = TQDM_PCT_RE.test(clean)
    if (isProgressBar && prev && TQDM_PCT_RE.test(prev)) {
      // Coalesce consecutive tqdm progress bar ticks in place for clean readable live logs
      job.logs[job.logs.length - 1] = clean
    } else {
      job.logs.push(clean)
      if (job.logs.length > MAX_LOG_LINES) {
        job.logs.splice(0, job.logs.length - MAX_LOG_LINES)
      }
    }
    job.updatedAt = new Date().toISOString()
  }

  private updateLiveProgressFromOutput(job: CaseScriptJobRecord, line: string) {
    const trimmed = line.trim()
    if (!trimmed) return

    const m = PROGRESS_RE.exec(trimmed)
    if (m) {
      job.progress = Math.max(0, Math.min(100, Number(m[1])))
      job.phase = m[2]!.trim()
      job.message = m[3]!.trim()
      job.updatedAt = new Date().toISOString()
      return
    }

    // Surface detailed real-time stages from TotalSegmentator / nnU-Net / weight downloader
    const tqdm = TQDM_PCT_RE.exec(trimmed)
    if (tqdm) {
      const pct = Math.max(0, Math.min(100, Number(tqdm[1])))
      const stats = tqdm[2]?.trim() ?? ""
      if (job.kind === "download-model" || job.phase === "weights" || /MB|MiB|GB|GiB|kB|B\/s/i.test(stats)) {
        job.phase = "weights"
        const mapped = job.kind === "download-model" ? Math.max(15, Math.min(94, pct)) : Math.max(job.progress, 26 + Math.round(pct * 0.14))
        job.progress = mapped
        job.message = `正在下载模型权重 ${pct}%${stats ? ` (${stats})` : ""}`
      } else {
        job.phase = "predict"
        job.progress = Math.max(job.progress, 40 + Math.round(pct * 0.25))
        job.message = `神经网络推理中 ${pct}%${stats ? ` (${stats})` : ""}`
      }
      job.updatedAt = new Date().toISOString()
      return
    }

    if (/downloading pretrained weights|downloading\s+http|downloading\s+model/i.test(trimmed)) {
      job.phase = "weights"
      job.progress = Math.max(job.progress, job.kind === "download-model" ? 20 : 28)
      job.message = `正在下载预训练权重：${trimmed.slice(0, 100)}`
      job.updatedAt = new Date().toISOString()
    } else if (/unpacking|extracting/i.test(trimmed)) {
      job.phase = "weights"
      job.progress = Math.max(job.progress, job.kind === "download-model" ? 88 : 36)
      job.message = "正在解压并校验模型权重…"
      job.updatedAt = new Date().toISOString()
    } else if (/resampling/i.test(trimmed)) {
      job.phase = "resampling"
      job.progress = Math.max(job.progress, 38)
      job.message = "正在重采样 CT 体素至模型输入分辨率…"
      job.updatedAt = new Date().toISOString()
    } else if (/predicting part|running inference|using device|predict_from_raw_data/i.test(trimmed)) {
      job.phase = "predict"
      job.progress = Math.max(job.progress, 44)
      job.message = `正在加载权重并执行推理：${trimmed.slice(0, 96)}`
      job.updatedAt = new Date().toISOString()
    } else if (/saving segmentations|predicted in/i.test(trimmed)) {
      job.phase = "saving"
      job.progress = Math.max(job.progress, 66)
      job.message = `模型推理完成，正在导出掩膜：${trimmed.slice(0, 96)}`
      job.updatedAt = new Date().toISOString()
    }
  }

  private spawnUvJob(params: {
    job: CaseScriptJobRecord
    uvDirectory: string | null
    scriptPath: string
    cliArgs: string[]
    displayCommand: string
    liveCore?: LiveCoreBridgeConfig
  }): CaseScriptJobRecord {
    const { job, uvDirectory, scriptPath, cliArgs, displayCommand, liveCore } = params
    // CRITICAL: When `.venv` already exists (e.g. with `--extra ai` PyTorch + TotalSegmentator),
    // pass `--no-sync` so `uv run` starts instantly and NEVER uninstalls optional AI extras!
    const hasExistingVenv = Boolean(uvDirectory && existsSync(join(uvDirectory, ".venv")))
    const uvArgs = uvDirectory
      ? [
          "run",
          ...(hasExistingVenv ? ["--no-sync"] : []),
          "--directory",
          uvDirectory,
          "python",
          "-u",
          scriptPath,
          ...cliArgs,
        ]
      : ["run", scriptPath, ...cliArgs]

    this.appendLog(job, `$ ${displayCommand}`)

    const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || ""
    const noProxy = existingNoProxy
      ? `${existingNoProxy},127.0.0.1,localhost`
      : "127.0.0.1,localhost"
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: "1",
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8:replace",
      LANG: "C.UTF-8",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      TERM: "dumb",
      NO_PROXY: noProxy,
      no_proxy: noProxy,
    }
    if (liveCore) {
      env.MS_LIVE_CORE_URL = liveCore.baseUrl
      env.MS_LIVE_CORE_TOKEN = liveCore.token
      env.MS_LIVE_CORE_WORKSPACE_ID = liveCore.workspaceId
    }

    const proc = spawn("uv", uvArgs, {
      cwd: uvDirectory ?? this.repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env,
    })

    const revoke = liveCore?.revokeToken ?? (() => {})
    this.activeProcs.set(job.jobId, { proc, revoke })

    const stdoutDecoder = new StringDecoder("utf8")
    const stderrDecoder = new StringDecoder("utf8")
    let stdoutBuf = ""
    let stderrBuf = ""
    let parsedResult: Record<string, unknown> | null = null

    const handleLine = (rawLine: string) => {
      const line = sanitizeLogLine(rawLine)
      if (!line.trim()) return
      if (line.startsWith(RESULT_PREFIX)) {
        try {
          parsedResult = JSON.parse(line.slice(RESULT_PREFIX.length)) as Record<string, unknown>
        } catch {
          // ignore malformed result line
        }
        return
      }
      this.appendLog(job, line)
      this.updateLiveProgressFromOutput(job, line)
    }

    const drainStream = (buf: string): string => {
      const parts = buf.split(/\r\n|\n|\r/)
      const remainder = parts.pop() ?? ""
      for (const line of parts) handleLine(line)
      return remainder
    }

    proc.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf = drainStream(stdoutBuf + stdoutDecoder.write(chunk))
    })
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf = drainStream(stderrBuf + stderrDecoder.write(chunk))
    })

    const finalize = (code: number | null, errMsg?: string) => {
      stdoutBuf += stdoutDecoder.end()
      stderrBuf += stderrDecoder.end()
      if (stdoutBuf) handleLine(stdoutBuf)
      if (stderrBuf) handleLine(stderrBuf)
      this.activeProcs.delete(job.jobId)
      revoke()
      if (job.status === "cancelled") {
        job.updatedAt = new Date().toISOString()
        return
      }
      if (errMsg) {
        job.status = "failed"
        job.phase = "error"
        job.error = errMsg
        job.message = errMsg
      } else if (code === 0) {
        job.status = "succeeded"
        job.progress = 100
        job.phase = "done"
        job.message = job.message || "Completed"
        job.result = parsedResult ?? { caseId: job.caseId }
      } else {
        job.status = "failed"
        job.phase = "error"
        // Surface the most informative error line from stderr/stdout logs instead of a bare exit code
        const meaningfulLine = [...job.logs]
          .reverse()
          .find((l) => /error|exception|runtimeerror|valueerror|traceback|not installed|failed/i.test(l))
        job.error = meaningfulLine
          ? `${meaningfulLine} (exit ${code ?? "unknown"})`
          : `uv script exited with code ${code ?? "unknown"}`
        job.message = job.error
      }
      job.updatedAt = new Date().toISOString()
    }

    proc.on("error", (err) => finalize(1, `Failed to launch uv: ${err.message}`))
    proc.on("exit", (code) => finalize(code))
    return job
  }

  runScript(
    caseId: string,
    scriptId: string,
    userParams: Record<string, unknown>,
    liveCore: LiveCoreBridgeConfig,
  ): CaseScriptJobRecord {
    const { entry, script, scriptPath } = this.resolveScript(caseId, scriptId)
    const { cliArgs, normalizedParams } = this.buildValidatedArgs(script, userParams)
    const job = this.createJob("case-script", entry.def.id, script.id, `Launching ${script.scriptFile}…`)
    return this.spawnUvJob({
      job,
      uvDirectory: entry.uvDirectory,
      scriptPath,
      cliArgs,
      displayCommand: buildCliPreview(entry, script, normalizedParams),
      liveCore,
    })
  }

  getJob(jobId: string): CaseScriptJobRecord | null {
    return this.jobs.get(jobId) ?? null
  }

  listJobs(limit = 20): CaseScriptJobRecord[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
  }

  cancelJob(jobId: string): CaseScriptJobRecord {
    const job = this.jobs.get(jobId)
    if (!job) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `Case script job "${jobId}" was not found.`)
    }
    const active = this.activeProcs.get(jobId)
    if (active) {
      job.status = "cancelled"
      job.phase = "cancelled"
      job.message = "Cancelled by operator"
      this.appendLog(job, "[cancelled] Process terminated by user.")
      try {
        active.proc.kill()
      } catch {
        // ignore
      }
      active.revoke()
      this.activeProcs.delete(jobId)
    }
    return job
  }

  private getConfigPath(): string {
    return join(this.bundlesDir, "workbench-config.json")
  }

  private readModelConfig(): WorkbenchModelConfig {
    const defaults: WorkbenchModelConfig = {
      backend: "totalsegmentator",
      task: "liver_and_lesions",
      device: "auto",
      defaultModelId: "liver_vessels",
      autoReconstruct3d: true,
      modelEndpoint: "",
      atlasDir: "",
      weightsDir: "",
      modelPresets: {},
      backendLabels: {},
    }
    const cfgPath = this.getConfigPath()
    if (existsSync(cfgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>
        for (const key of ["backend", "task", "device", "defaultModelId", "modelEndpoint", "atlasDir", "weightsDir"] as const) {
          if (typeof parsed[key] === "string") defaults[key] = parsed[key] as string
        }
        if (typeof parsed.autoReconstruct3d === "boolean") {
          defaults.autoReconstruct3d = parsed.autoReconstruct3d
        }
        if (parsed.backendLabels && typeof parsed.backendLabels === "object" && !Array.isArray(parsed.backendLabels)) {
          const sanitizedLabels: Record<string, string> = {}
          for (const [bid, rawLabel] of Object.entries(parsed.backendLabels as Record<string, unknown>)) {
            if (!INFERENCE_BACKEND_SPECS.some((b) => b.id === bid)) continue
            if (typeof rawLabel === "string" && rawLabel.trim()) {
              sanitizedLabels[bid] = rawLabel.trim().slice(0, 80)
            }
          }
          defaults.backendLabels = sanitizedLabels
        }
        if (parsed.modelPresets && typeof parsed.modelPresets === "object" && !Array.isArray(parsed.modelPresets)) {
          const sanitized: Record<string, ModelPresetOverride> = {}
          for (const [mid, rawPreset] of Object.entries(parsed.modelPresets as Record<string, unknown>)) {
            if (!TOTALSEG_MODEL_SPECS.some((s) => s.id === mid)) continue
            if (!rawPreset || typeof rawPreset !== "object" || Array.isArray(rawPreset)) continue
            const p = rawPreset as Record<string, unknown>
            const entry: ModelPresetOverride = {}
            if (typeof p.displayName === "string" && p.displayName.trim()) {
              entry.displayName = p.displayName.trim().slice(0, 80)
            }
            if (typeof p.enabled === "boolean") {
              entry.enabled = p.enabled
            }
            if (typeof p.note === "string" && p.note.trim()) {
              entry.note = p.note.trim().slice(0, 200)
            }
            sanitized[mid] = entry
          }
          defaults.modelPresets = sanitized
        }
      } catch {
        // ignore
      }
    }
    return defaults
  }

  private resolveModelSpec(
    modelIdOrAlias: string,
    publicCfg: PublicWorkbenchModelConfig = toPublicModelConfig(this.readModelConfig()),
  ): {
    readonly spec: (typeof TOTALSEG_MODEL_SPECS)[number]
    readonly displayName: string
  } {
    const raw = modelIdOrAlias.trim()
    const direct = TOTALSEG_MODEL_SPECS.find((s) => s.id === raw)
    if (direct) {
      const displayName = publicCfg.modelPresets[direct.id]?.displayName || direct.label
      return { spec: direct, displayName }
    }
    const lower = raw.toLowerCase()
    for (const s of TOTALSEG_MODEL_SPECS) {
      const alias = publicCfg.modelPresets[s.id]?.displayName?.trim()
      if (
        (alias && (alias.toLowerCase() === lower || alias.toLowerCase().includes(lower) || lower.includes(alias.toLowerCase()))) ||
        s.label.toLowerCase() === lower
      ) {
        return { spec: s, displayName: alias || s.label }
      }
    }
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      sanitizePublicMessage(`Unknown modelId or alias "${raw}".`, "Unknown modelId or alias."),
    )
  }

  saveModelConfig(patch: Record<string, unknown>) {
    const cfg = this.readModelConfig()
    if (typeof patch.backend === "string") {
      const val = patch.backend.trim()
      if (!INFERENCE_BACKEND_SPECS.some((b) => b.id === val)) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Unsupported inference backend.", {
          details: { field: "backend" },
        })
      }
      cfg.backend = val
    }
    if (typeof patch.device === "string") {
      const val = patch.device.trim()
      if (!ALLOWED_DEVICE_IDS.has(val)) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Unsupported compute device.", {
          details: { field: "device" },
        })
      }
      cfg.device = val
    }
    if (typeof patch.defaultModelId === "string") {
      const val = patch.defaultModelId.trim()
      if (!TOTALSEG_MODEL_SPECS.some((s) => s.id === val)) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Unknown defaultModelId.", {
          details: { field: "defaultModelId" },
        })
      }
      cfg.defaultModelId = val
    }
    if (typeof patch.task === "string") {
      const val = patch.task.trim()
      if (!SAFE_TASK_ID_RE.test(val)) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Invalid model task identifier.", {
          details: { field: "task" },
        })
      }
      cfg.task = val
    }
    if (typeof patch.modelEndpoint === "string") {
      const val = patch.modelEndpoint.trim()
      if (!isValidPublicModelEndpoint(val)) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "modelEndpoint must be empty or an http(s) URL without local filesystem paths.",
          { details: { field: "modelEndpoint" } },
        )
      }
      cfg.modelEndpoint = val
    }
    for (const key of ["atlasDir", "weightsDir"] as const) {
      if (typeof patch[key] === "string") {
        cfg[key] = (patch[key] as string).trim()
      }
    }
    if (typeof patch.autoReconstruct3d === "boolean") {
      cfg.autoReconstruct3d = patch.autoReconstruct3d
    }
    if (patch.backendLabels && typeof patch.backendLabels === "object" && !Array.isArray(patch.backendLabels)) {
      const nextLabels: Record<string, string> = { ...cfg.backendLabels }
      for (const [bid, rawLabel] of Object.entries(patch.backendLabels as Record<string, unknown>)) {
        if (!INFERENCE_BACKEND_SPECS.some((b) => b.id === bid)) continue
        if (typeof rawLabel === "string" && rawLabel.trim()) {
          const val = rawLabel.trim().slice(0, 80)
          if (containsLocalFilesystemPath(val)) {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              "Backend label must not contain local filesystem paths.",
              { details: { field: `backendLabels.${bid}` } },
            )
          }
          nextLabels[bid] = val
        } else {
          delete nextLabels[bid]
        }
      }
      cfg.backendLabels = nextLabels
    }
    if (patch.modelPresets && typeof patch.modelPresets === "object" && !Array.isArray(patch.modelPresets)) {
      const nextPresets: Record<string, ModelPresetOverride> = { ...cfg.modelPresets }
      for (const [mid, rawPreset] of Object.entries(patch.modelPresets as Record<string, unknown>)) {
        if (!TOTALSEG_MODEL_SPECS.some((s) => s.id === mid)) continue
        if (rawPreset === null) {
          delete nextPresets[mid]
          continue
        }
        if (typeof rawPreset !== "object" || Array.isArray(rawPreset)) continue
        const p = rawPreset as Record<string, unknown>
        const cur: ModelPresetOverride = { ...(nextPresets[mid] ?? {}) }
        if ("displayName" in p) {
          if (typeof p.displayName === "string" && p.displayName.trim()) {
            const val = p.displayName.trim().slice(0, 80)
            if (containsLocalFilesystemPath(val)) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                "Model displayName must not contain local filesystem paths.",
                { details: { field: `modelPresets.${mid}.displayName` } },
              )
            }
            cur.displayName = val
          } else {
            delete cur.displayName
          }
        }
        if (typeof p.enabled === "boolean") {
          cur.enabled = p.enabled
        }
        if ("note" in p) {
          if (typeof p.note === "string" && p.note.trim()) {
            const val = p.note.trim().slice(0, 200)
            if (containsLocalFilesystemPath(val)) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                "Model note must not contain local filesystem paths.",
                { details: { field: `modelPresets.${mid}.note` } },
              )
            }
            cur.note = val
          } else {
            delete cur.note
          }
        }
        nextPresets[mid] = cur
      }
      cfg.modelPresets = nextPresets
    }
    mkdirSync(this.bundlesDir, { recursive: true })
    writeFileSync(this.getConfigPath(), JSON.stringify(cfg, null, 2), "utf8")
    return this.inspectModels()
  }

  inspectModels() {
    const config = this.readModelConfig()
    const weightsRoot = config.weightsDir
      ? resolve(config.weightsDir)
      : process.env.TOTALSEG_WEIGHTS_PATH?.trim()
        ? resolve(process.env.TOTALSEG_WEIGHTS_PATH.trim())
        : join(homedir(), ".totalsegmentator", "nnunet", "results")

    const firstUvDir = this.loadEntries().find((e) => e.uvDirectory)?.uvDirectory ?? null
    const sitePackages = firstUvDir
      ? [
          join(firstUvDir, ".venv", "Lib", "site-packages"),
          join(firstUvDir, ".venv", "lib", "python3.12", "site-packages"),
        ].find((p) => existsSync(p))
      : undefined
    const torchInstalled = Boolean(sitePackages && existsSync(join(sitePackages, "torch")))
    const totalsegInstalled = Boolean(sitePackages && existsSync(join(sitePackages, "totalsegmentator")))
    const rawGpuName = detectNvidiaGpuName()
    const gpuName = rawGpuName && !containsLocalFilesystemPath(rawGpuName) ? rawGpuName : null
    const cudaAvailable = Boolean(torchInstalled && gpuName)
    const publicConfig = toPublicModelConfig(config)

    return {
      config: publicConfig,
      runtime: {
        torchInstalled,
        totalsegmentatorInstalled: totalsegInstalled,
        cudaAvailable,
        gpuName,
        installAiHint: "uv sync --directory examples/liver-ai-workbench --extra ai",
      },
      backends: INFERENCE_BACKEND_SPECS.map((b) => ({
        id: b.id,
        label: publicConfig.backendLabels[b.id] || b.defaultLabel,
        defaultLabel: b.defaultLabel,
        customLabel: publicConfig.backendLabels[b.id] ?? "",
      })),
      models: TOTALSEG_MODEL_SPECS.map((spec) => {
        const preset = publicConfig.modelPresets[spec.id]
        const displayName = preset?.displayName || spec.label
        return {
          id: spec.id,
          category: spec.category,
          organLabel: spec.organLabel,
          modality: spec.modality,
          label: displayName,
          displayName,
          defaultLabel: spec.label,
          customAlias: preset?.displayName ?? "",
          customNote: preset?.note ?? "",
          enabled: preset?.enabled !== false,
          isDefault: publicConfig.defaultModelId === spec.id,
          taskId: spec.taskId,
          outputs: [...spec.outputs],
          description: preset?.note || spec.description,
          weightsReady: hasAnyWeightsFiles(join(weightsRoot, spec.datasetPrefix)),
          runtimeReady: totalsegInstalled,
        }
      }),
    }
  }

  downloadModelWeights(modelId: string): CaseScriptJobRecord {
    const publicCfg = toPublicModelConfig(this.readModelConfig())
    const { spec, displayName } = this.resolveModelSpec(modelId, publicCfg)
    const entry = this.loadEntries().find((e) => existsSync(join(e.scriptsDir, "download_model_weights.py")))
    if (!entry) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", "Model weight download uv script is not configured.")
    }
    const scriptPath = join(entry.scriptsDir, "download_model_weights.py")
    const job = this.createJob("download-model", "models", spec.id, `正在下载「${displayName}」预训练权重…`)
    return this.spawnUvJob({
      job,
      uvDirectory: entry.uvDirectory,
      scriptPath,
      cliArgs: ["--model", spec.id, "--bundles-dir", this.bundlesDir],
      displayCommand: `uv run --directory ${entry.uvEnvLabel} python cases/scripts/download_model_weights.py --model ${spec.id}`,
    })
  }

  runStudySegmentation(
    params: {
      readonly projectId: string
      readonly volumeId: string
      readonly volumeRevision?: number
      readonly modelId: string
      readonly backend?: string
      readonly device?: string
      readonly autoReconstruct3d?: boolean
    },
    liveCore: LiveCoreBridgeConfig,
  ): CaseScriptJobRecord {
    const publicCfg = toPublicModelConfig(this.readModelConfig())
    const { spec, displayName } = this.resolveModelSpec(params.modelId, publicCfg)
    const effectiveBackend = params.backend ?? publicCfg.backend
    const backend =
      effectiveBackend === "heuristic-smoke" || effectiveBackend === "http"
        ? effectiveBackend
        : "totalsegmentator"
    const effectiveDevice = params.device ?? publicCfg.device
    const device =
      effectiveDevice === "gpu" || effectiveDevice === "cpu" ? effectiveDevice : "auto"
    const revision =
      typeof params.volumeRevision === "number" && Number.isInteger(params.volumeRevision) && params.volumeRevision >= 1
        ? params.volumeRevision
        : 1
    const autoReconstruct = params.autoReconstruct3d ?? publicCfg.autoReconstruct3d

    const entry = this.loadEntries().find((e) => existsSync(join(e.scriptsDir, "run_study_segment.py")))
    if (!entry) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", "Study AI segmentation uv script is not configured.")
    }
    const scriptPath = join(entry.scriptsDir, "run_study_segment.py")
    const cliArgs = [
      "--project-id",
      params.projectId,
      "--volume-id",
      params.volumeId,
      "--volume-revision",
      String(revision),
      "--model",
      spec.id,
      "--display-name",
      displayName,
      "--backend",
      backend,
      "--device",
      device,
      "--auto-reconstruct",
      autoReconstruct ? "true" : "false",
      "--bundles-dir",
      this.bundlesDir,
      "--workspace-dir",
      this.workspaceDir,
    ]
    const backendSpec = INFERENCE_BACKEND_SPECS.find((b) => b.id === backend)
    const backendLabel = publicCfg.backendLabels[backend] || backendSpec?.defaultLabel || backend
    const job = this.createJob(
      "case-script",
      params.projectId,
      `segment:${spec.id}`,
      `正在启动「${displayName}」本地 AI 分割（${backendLabel} · ${device}）…`,
    )
    return this.spawnUvJob({
      job,
      uvDirectory: entry.uvDirectory,
      scriptPath,
      cliArgs,
      displayCommand: `uv run --directory ${entry.uvEnvLabel} python cases/scripts/run_study_segment.py --project-id ${params.projectId} --volume-id ${params.volumeId} --model ${spec.id} --backend ${backend} --device ${device}`,
      liveCore,
    })
  }

  installAiRuntime(): CaseScriptJobRecord {
    const entry = this.loadEntries().find((e) => Boolean(e.uvDirectory))
    if (!entry?.uvDirectory) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", "No uv Python AI environment directory is configured.")
    }
    const job = this.createJob(
      "install-runtime",
      "runtime",
      "install-ai",
      "正在通过 uv 安装内置深度学习推理环境…",
    )
    const displayCommand = `uv sync --directory ${entry.uvEnvLabel} --extra ai`
    this.appendLog(job, `$ ${displayCommand}`)

    const proc = spawn("uv", ["sync", "--directory", entry.uvDirectory, "--extra", "ai"], {
      cwd: entry.uvDirectory,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8:replace",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        TERM: "dumb",
      },
    })

    this.activeProcs.set(job.jobId, { proc, revoke: () => {} })

    const decoder = new StringDecoder("utf8")
    let buf = ""
    let lineCount = 0
    const pushChunk = (chunk: Buffer) => {
      buf += decoder.write(chunk)
      const lines = buf.split(/\r\n|\n|\r/)
      buf = lines.pop() ?? ""
      for (const raw of lines) {
        const line = sanitizeLogLine(raw).trim()
        if (!line) continue
        this.appendLog(job, line)
        lineCount += 1
        if (/resolving/i.test(line)) {
          job.progress = Math.max(job.progress, 12)
          job.phase = "resolve"
          job.message = line
        } else if (/downloading/i.test(line)) {
          job.progress = Math.min(72, Math.max(job.progress + 3, 22))
          job.phase = "download"
          job.message = line
        } else if (/installing|installed/i.test(line)) {
          job.progress = Math.min(95, Math.max(job.progress + 5, 76))
          job.phase = "install"
          job.message = line
        } else {
          job.progress = Math.min(90, Math.max(job.progress, 10 + Math.min(lineCount, 40)))
          job.message = line
        }
        job.updatedAt = new Date().toISOString()
      }
    }

    proc.stdout?.on("data", pushChunk)
    proc.stderr?.on("data", pushChunk)

    const finalize = (code: number | null, errMsg?: string) => {
      const rem = sanitizeLogLine(buf + decoder.end()).trim()
      if (rem) this.appendLog(job, rem)
      this.activeProcs.delete(job.jobId)
      if (job.status === "cancelled") {
        job.updatedAt = new Date().toISOString()
        return
      }
      if (errMsg) {
        job.status = "failed"
        job.phase = "error"
        job.error = errMsg
        job.message = errMsg
      } else if (code === 0) {
        job.status = "succeeded"
        job.progress = 100
        job.phase = "done"
        job.message = "内置深度学习推理环境安装完成！"
        job.result = { installed: true, models: this.inspectModels() }
      } else {
        const errLine = [...job.logs].reverse().find((l) => /error|failed|denied/i.test(l))
        job.status = "failed"
        job.phase = "error"
        job.error = errLine || `uv sync --extra ai exited with code ${code ?? "unknown"}`
        job.message = job.error
      }
      job.updatedAt = new Date().toISOString()
    }

    proc.on("error", (err) => finalize(1, `Failed to launch uv sync: ${err.message}`))
    proc.on("exit", (code) => finalize(code))
    return job
  }

  close() {
    for (const [jobId, active] of [...this.activeProcs.entries()]) {
      try {
        active.proc.kill()
      } catch {
        // ignore
      }
      active.revoke()
      this.activeProcs.delete(jobId)
    }
  }
}

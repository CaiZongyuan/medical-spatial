import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type CasePackageActionData,
  type CasePackageActionKind,
  type CasePackageCacheStatus,
  type CasePackageCounts,
  type CasePackageDetail,
  CasePackageDetailSchema,
  type CasePackageError,
  type CasePackageInitialDisplayScene,
  CasePackageInitialDisplaySceneSchema,
  type CasePackageListData,
  type CasePackageProgress,
  type CasePackageReferenceMetric,
  type CasePackageSourceKind,
  type CasePackageSummary,
  CasePackageSummarySchema,
  type CaseSeriesKey,
  type CaseSeriesProgress,
  SCHEMA_VERSION,
  SafeRelativeRefSchema,
  containsNestedLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  CasePackageArchiveError,
  extractAndValidateSeriesZip,
  generateDeterministicPreviewPng,
  isSafeRelativePath,
  normalizeRelativePath,
} from "./case-package-archive.js"

export const DEFAULT_CLINICAL_CASE_ID = "default-case-crlm-ct-1005" as const
export const DEFAULT_CLINICAL_CASE_VERSION = "1.0.0" as const
export const SYNTHETIC_FALLBACK_CASE_ID = "synthetic-liver-phantom" as const
export const SYNTHETIC_FALLBACK_CASE_VERSION = "1.0.0" as const

const DEFAULT_TCIA_API_BASE_URL =
  "https://services.cancerimagingarchive.net/nbia-api/services/v1"
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000
const ALLOWED_PACK_ROOT_ENTRIES = new Set([
  "ct",
  "seg",
  "LICENSE-NOTICE.md",
  "initial-display-scene.json",
  "pack-manifest.json",
])
const REQUIRED_CONTENT_ORIGIN_CATEGORIES = [
  "original-imaging",
  "reference-segmentation",
  "initial-display-scene",
  "prediction",
  "manual-human-edit",
] as const
const STORAGE_FS_ERROR_CODES = new Set([
  "ENOSPC",
  "EPERM",
  "EACCES",
  "EROFS",
  "ENOENT",
  "EISDIR",
  "ENOTDIR",
  "EMFILE",
  "ENFILE",
  "EIO",
  "EXDEV",
  "EBUSY",
  "EEXIST",
  "ELOOP",
  "ENAMETOOLONG",
])

export interface CasePackageFileEntry {
  readonly relativePath: string
  readonly sopInstanceUID: string
  readonly byteLength: number
  readonly sha256: string
  readonly instanceNumber?: number
  readonly zIndex?: number
  readonly transferSyntaxUID?: string
  readonly originCategory?: string
}

export interface CasePackageManifestOverride {
  readonly caseId: string
  readonly caseVersion: string
  readonly displayName?: string
  readonly patientId?: string
  readonly modality?: string
  readonly organ?: string
  readonly isDefault?: boolean
  readonly licenseId?: string
  readonly attribution?: string
  readonly doiUrl?: string | null
  readonly apiBaseUrl?: string
  readonly ctSeriesInstanceUID?: string
  readonly segSeriesInstanceUID?: string
  readonly licenseNoticeText?: string
  readonly initialDisplayScene?: CasePackageInitialDisplayScene
  readonly segments?: ReadonlyArray<{
    readonly segmentNumber: number
    readonly segmentLabel: string
    readonly voxelCount: number
    readonly volumeMl: number
  }>
  readonly ctFiles: readonly CasePackageFileEntry[]
  readonly segFiles: readonly CasePackageFileEntry[]
  readonly aggregateInventorySha256?: string
}

export interface CasePackageManagerOptions {
  readonly caseCacheDir?: string
  readonly bundledCasePacksDir?: string
  readonly fetchImpl?: typeof globalThis.fetch
  readonly manifestOverrides?: readonly CasePackageManifestOverride[]
  readonly countAssociatedProjects?: (
    caseId: string,
    caseVersion: string,
  ) => number
  readonly now?: () => Date
  readonly autoPrepareDefaultCase?: boolean
  readonly downloadTimeoutMs?: number
}

interface ResolvedCasePackageDefinition {
  readonly key: string
  readonly caseId: string
  readonly caseVersion: string
  readonly manifestSha256: string
  readonly displayName: string
  readonly patientId: string
  readonly modality: string
  readonly organ: string
  readonly isSynthetic: boolean
  readonly isDefault: boolean
  readonly licenseId: string
  readonly attribution: string
  readonly doiUrl: string | null
  readonly apiBaseUrl: string
  readonly ctSeriesInstanceUID: string
  readonly segSeriesInstanceUID: string
  readonly counts: CasePackageCounts
  readonly referenceMetrics: readonly CasePackageReferenceMetric[]
  readonly initialDisplayScene: CasePackageInitialDisplayScene
  readonly initialDisplaySceneCanonicalJson: string
  readonly legacyInitialDisplaySceneCanonicalJson: string | null
  readonly regularGridDimensionsXYZ: readonly [number, number, number] | null
  readonly licenseNoticeText: string
  readonly licenseNoticeByteLength: number
  readonly licenseNoticeSha256: string
  readonly ctFiles: readonly CasePackageFileEntry[]
  readonly segFiles: readonly CasePackageFileEntry[]
  readonly aggregateInventorySha256: string | null
  readonly rawLockedManifestMeta: Record<string, unknown>
}

interface PersistedPackageVersionState {
  caseId: string
  caseVersion: string
  manifestSha256: string
  sourceKind: CasePackageSourceKind
  cacheStatus: CasePackageCacheStatus
  stagingAttemptDirName: string | null
  series: {
    ct: CaseSeriesProgress
    seg: CaseSeriesProgress
  }
  lastError: CasePackageError | null
  updatedAt: string | null
}

interface PersistedStateFile {
  schemaVersion: 1
  lastKnownGoodByCaseId: Record<string, string | null>
  packages: Record<string, PersistedPackageVersionState>
}

interface SeriesCheckpointFile {
  schemaVersion: 1
  caseId: string
  caseVersion: string
  manifestSha256: string
  seriesKey: CaseSeriesKey
  verifiedAt: string
  fileCount: number
  totalBytes: number
  seriesSha256: string
}

interface ActiveTask {
  readonly controller: AbortController
  readonly promise: Promise<void>
}

interface PackVerificationResult {
  readonly ok: boolean
  readonly issues: CasePackageError[]
  readonly verifiedCtFiles: number
  readonly verifiedCtBytes: number
  readonly verifiedSegFiles: number
  readonly verifiedSegBytes: number
}

class CasePackageFailure extends Error {
  readonly code: string
  readonly canRetry: boolean
  readonly relativePath?: string
  readonly statusKind: "failed" | "corrupt"

  constructor(
    code: string,
    message: string,
    options?: {
      canRetry?: boolean
      relativePath?: string
      statusKind?: "failed" | "corrupt"
    },
  ) {
    super(
      sanitizePublicMessage(
        message,
        `Case package operation failed (${code}).`,
      ),
    )
    this.name = "CasePackageFailure"
    this.code = code
    this.canRetry = options?.canRetry ?? true
    this.relativePath = options?.relativePath
    this.statusKind = options?.statusKind ?? "failed"
  }
}

function packageKey(caseId: string, caseVersion: string): string {
  return `${caseId}@${caseVersion}`
}

function sha256Buffer(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n")
}

function toSafeRelativePath(rel: string | undefined): string | undefined {
  if (!rel) return undefined
  const norm = normalizeRelativePath(rel)
  return SafeRelativeRefSchema.safeParse(norm).success ? norm : undefined
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`
}

function stripOptionalB4SceneFieldsCanonical(
  scene: CasePackageInitialDisplayScene,
): string | null {
  const { reconstructionOrder: _topOrder, segmentAppearance, ...rest } = scene
  let strippedAny = _topOrder !== undefined
  const strippedAppearance = segmentAppearance.map((entry) => {
    const {
      color: _c,
      visible3D: _v3,
      opacity3D: _o3,
      reconstructionOrder: _r,
      ...legacyEntry
    } = entry
    if (
      _c !== undefined ||
      _v3 !== undefined ||
      _o3 !== undefined ||
      _r !== undefined
    ) {
      strippedAny = true
    }
    return legacyEntry
  })
  if (!strippedAny) return null
  return canonicalJson({
    ...rest,
    segmentAppearance: strippedAppearance,
  })
}

function compareSemver(a: string, b: string): number {
  const semverRe = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
  const ma = semverRe.exec(a)
  const mb = semverRe.exec(b)
  if (!ma || !mb) {
    return a.localeCompare(b, undefined, { numeric: true })
  }
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return diff
  }
  const preA = ma[4]
  const preB = mb[4]
  if (!preA && !preB) return 0
  if (!preA) return 1 // release > prerelease
  if (!preB) return -1
  return preA.localeCompare(preB, undefined, { numeric: true })
}

function computeAggregateInventorySha256(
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

function readRegularFileDigestSafe(
  filePath: string,
):
  | { ok: true; byteLength: number; sha256: string; buffer: Buffer }
  | { ok: false; code: string; message: string } {
  let st
  try {
    st = lstatSync(filePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === "ENOENT") {
      return { ok: false, code: "MISSING_PACK_FILE", message: "Required pack file is missing." }
    }
    return {
      ok: false,
      code: "STORAGE_IO_ERROR",
      message: `Unable to inspect pack file (${code ?? "IO"}).`,
    }
  }

  if (st.isSymbolicLink()) {
    return {
      ok: false,
      code: "PATH_TRAVERSAL_REJECTED",
      message: "Symbolic links are prohibited inside case packages.",
    }
  }
  if (!st.isFile()) {
    return {
      ok: false,
      code: "FILE_DIGEST_MISMATCH",
      message: "Expected regular file inside case package, found non-regular entry.",
    }
  }

  try {
    const buffer = readFileSync(filePath)
    return {
      ok: true,
      byteLength: buffer.byteLength,
      sha256: sha256Buffer(buffer),
      buffer,
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    return {
      ok: false,
      code: "STORAGE_IO_ERROR",
      message: `Unable to read pack file (${code ?? "IO"}).`,
    }
  }
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  const maxAttempts = 5
  let lastErr: unknown
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(src, dest)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
        throw err
      }
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, 20 * (attempt + 1)),
      )
    }
  }
  throw lastErr
}

function writeFileAtomicSync(filePath: string, data: Buffer | string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`
  try {
    writeFileSync(tmpPath, data)
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

async function writeFileAtomic(
  filePath: string,
  data: Buffer | string,
): Promise<void> {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`
  try {
    writeFileSync(tmpPath, data)
    await renameWithRetry(tmpPath, filePath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

function listFilesRelativeSafe(
  baseDir: string,
  subDirName: string,
  ts: string,
): { files: string[]; issues: CasePackageError[] } {
  const fullSub = join(baseDir, subDirName)
  const files: string[] = []
  const issues: CasePackageError[] = []

  let rootStat
  try {
    rootStat = lstatSync(fullSub)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === "ENOENT") return { files, issues }
    issues.push({
      code: "STORAGE_IO_ERROR",
      message: `Unable to inspect ${subDirName} directory (${code ?? "IO"}).`,
      canRetry: true,
      occurredAt: ts,
    })
    return { files, issues }
  }

  if (rootStat.isSymbolicLink()) {
    issues.push({
      code: "PATH_TRAVERSAL_REJECTED",
      message: `Symbolic link directory prohibited for ${subDirName}.`,
      canRetry: true,
      occurredAt: ts,
    })
    return { files, issues }
  }
  if (!rootStat.isDirectory()) {
    issues.push({
      code: "FILE_DIGEST_MISMATCH",
      message: `Expected ${subDirName} to be a directory.`,
      canRetry: true,
      occurredAt: ts,
    })
    return { files, issues }
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > 8) {
      issues.push({
        code: "UNEXPECTED_PACK_FILE",
        message: `Directory nesting in ${subDirName} exceeds maximum depth.`,
        canRetry: true,
        occurredAt: ts,
      })
      return
    }
    let dirEntries: string[]
    try {
      dirEntries = readdirSync(dir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      issues.push({
        code: "STORAGE_IO_ERROR",
        message: `Unable to list directory contents in ${subDirName} (${code ?? "IO"}).`,
        canRetry: true,
        occurredAt: ts,
      })
      return
    }

    for (const entry of dirEntries) {
      const full = join(dir, entry)
      const rel = normalizeRelativePath(relative(baseDir, full))
      const safeRel = toSafeRelativePath(rel)
      let st
      try {
        st = lstatSync(full)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        issues.push({
          code: "STORAGE_IO_ERROR",
          message: `Unable to stat entry in ${subDirName} (${code ?? "IO"}).`,
          canRetry: true,
          ...(safeRel ? { relativePath: safeRel } : {}),
          occurredAt: ts,
        })
        continue
      }

      if (st.isSymbolicLink()) {
        issues.push({
          code: "PATH_TRAVERSAL_REJECTED",
          message: `Symbolic link detected in ${subDirName} directory.`,
          canRetry: true,
          ...(safeRel ? { relativePath: safeRel } : {}),
          occurredAt: ts,
        })
      } else if (st.isDirectory()) {
        walk(full, depth + 1)
      } else if (st.isFile()) {
        files.push(rel)
      } else {
        issues.push({
          code: "UNEXPECTED_PACK_FILE",
          message: `Non-regular file entry detected in ${subDirName} directory.`,
          canRetry: true,
          ...(safeRel ? { relativePath: safeRel } : {}),
          occurredAt: ts,
        })
      }
    }
  }

  walk(fullSub, 0)
  return { files: files.sort(), issues }
}

function validateContentOrigins(
  contentOrigins: unknown,
  ts: string,
): CasePackageError[] {
  const issues: CasePackageError[] = []
  if (
    !contentOrigins ||
    typeof contentOrigins !== "object" ||
    Array.isArray(contentOrigins)
  ) {
    issues.push({
      code: "INVALID_CONTENT_ORIGINS",
      message:
        "contentOrigins must be an object classifying all five required content categories.",
      canRetry: true,
      relativePath: "pack-manifest.json",
      occurredAt: ts,
    })
    return issues
  }

  const map = contentOrigins as Record<string, Record<string, unknown> | undefined>
  for (const cat of REQUIRED_CONTENT_ORIGIN_CATEGORIES) {
    const entry = map[cat]
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      issues.push({
        code: "INVALID_CONTENT_ORIGINS",
        message: `Missing required content origin classification: ${cat}.`,
        canRetry: true,
        relativePath: "pack-manifest.json",
        occurredAt: ts,
      })
      continue
    }
    if (entry.category !== cat) {
      issues.push({
        code: "INVALID_CONTENT_ORIGINS",
        message: `Origin entry category mismatch for ${cat}.`,
        canRetry: true,
        relativePath: "pack-manifest.json",
        occurredAt: ts,
      })
    }
    if (
      typeof entry.displayLabelZh !== "string" ||
      entry.displayLabelZh.trim().length === 0
    ) {
      issues.push({
        code: "INVALID_CONTENT_ORIGINS",
        message: `Missing displayLabelZh for origin category ${cat}.`,
        canRetry: true,
        relativePath: "pack-manifest.json",
        occurredAt: ts,
      })
    }
  }

  const origImg = map["original-imaging"]
  if (origImg && (origImg.included !== true || origImg.immutable !== true)) {
    issues.push({
      code: "INVALID_CONTENT_ORIGINS",
      message: "original-imaging must have included=true and immutable=true.",
      canRetry: true,
      relativePath: "pack-manifest.json",
      occurredAt: ts,
    })
  }

  const refSeg = map["reference-segmentation"]
  if (
    refSeg &&
    (refSeg.included !== true ||
      refSeg.immutable !== true ||
      refSeg.approvedByDefault !== false)
  ) {
    issues.push({
      code: "INVALID_CONTENT_ORIGINS",
      message:
        "reference-segmentation must have included=true, immutable=true, and approvedByDefault=false.",
      canRetry: true,
      relativePath: "pack-manifest.json",
      occurredAt: ts,
    })
  }

  const initScene = map["initial-display-scene"]
  if (
    initScene &&
    (initScene.included !== true || initScene.presentationOnly !== true)
  ) {
    issues.push({
      code: "INVALID_CONTENT_ORIGINS",
      message:
        "initial-display-scene must have included=true and presentationOnly=true.",
      canRetry: true,
      relativePath: "pack-manifest.json",
      occurredAt: ts,
    })
  }

  const pred = map.prediction
  if (
    pred &&
    (pred.included !== false || pred.status !== "none" || pred.modelCount !== 0)
  ) {
    issues.push({
      code: "INVALID_CONTENT_ORIGINS",
      message:
        "Zero-model pack must declare prediction with included=false, status='none', and modelCount=0.",
      canRetry: true,
      relativePath: "pack-manifest.json",
      occurredAt: ts,
    })
  }

  const manual = map["manual-human-edit"]
  if (
    manual &&
    (manual.included !== false || manual.initialState !== "empty")
  ) {
    issues.push({
      code: "INVALID_CONTENT_ORIGINS",
      message:
        "Default pack must declare manual-human-edit with included=false and initialState='empty'.",
      canRetry: true,
      relativePath: "pack-manifest.json",
      occurredAt: ts,
    })
  }

  return issues
}

function extractDimensionsXYZ(
  regularGrid: unknown,
): readonly [number, number, number] | null {
  if (!regularGrid || typeof regularGrid !== "object") return null
  const dims = (regularGrid as { dimensionsXYZ?: unknown }).dimensionsXYZ
  if (
    Array.isArray(dims) &&
    dims.length === 3 &&
    dims.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0)
  ) {
    return [dims[0] as number, dims[1] as number, dims[2] as number]
  }
  return null
}

function findFixturesRoot(): string {
  const candidates = [
    resolve(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "..",
      "fixtures",
    ),
    resolve(process.cwd(), "fixtures"),
    resolve(process.cwd(), "..", "..", "fixtures"),
  ]
  for (const cand of candidates) {
    if (existsSync(join(cand, "default-case-crlm-ct-1005", "manifest.json"))) {
      return cand
    }
  }
  throw new Error(
    "Authoritative fixtures/default-case-crlm-ct-1005/manifest.json not found.",
  )
}

interface RawDefaultCaseManifest {
  manifestSchemaVersion: number
  packId: string
  packVersion: string
  role?: string
  sourceFixtureRef?: string
  source: {
    collection?: string
    doi?: string
    doiUrl: string
    collectionUrl?: string
    releaseVersion?: string
    licenseId: string
    licenseName?: string
    licenseUrl?: string
    attribution: string
    repositoryCitation?: string
    modificationStatement?: string
    redistributionConditions?: string
  }
  case: {
    patientId: string
    studyInstanceUID?: string
    frameOfReferenceUID?: string
    studyDescription?: string
    site?: string
    ctSeriesInstanceUID: string
    segSeriesInstanceUID: string
  }
  contentOrigins?: Record<string, unknown>
  regularGrid?: Record<string, unknown>
  segments: Array<{
    segmentNumber: number
    segmentLabel: string
    segmentAlgorithmType?: string
    voxelCount: number
    volumeMm3?: number
    volumeMl: number
    zRangeInclusive?: number[]
  }>
  landmarks?: unknown[]
  initialDisplayScene: CasePackageInitialDisplayScene
  files: {
    counts: {
      ctFiles: number
      segFiles: number
      totalDicomFiles: number
      totalCtByteLength: number
      totalSegByteLength: number
      totalDicomByteLength: number
    }
    aggregateInventorySha256: string
    licenseNotice?: {
      relativePath: string
      byteLength: number
      sha256: string
    }
    ct: CasePackageFileEntry[]
    seg: CasePackageFileEntry[]
  }
}

function loadDefaultClinicalDefinition(): ResolvedCasePackageDefinition {
  const fixturesRoot = findFixturesRoot()
  const packFixtureDir = join(fixturesRoot, "default-case-crlm-ct-1005")
  const manifestPath = join(packFixtureDir, "manifest.json")
  const licensePath = join(packFixtureDir, "LICENSE-NOTICE.md")

  const rawManifestText = normalizeLf(readFileSync(manifestPath, "utf8"))
  const parsed = JSON.parse(rawManifestText) as RawDefaultCaseManifest
  const manifestSha256 = sha256Buffer(Buffer.from(rawManifestText, "utf8"))

  let apiBaseUrl = DEFAULT_TCIA_API_BASE_URL
  const tciaManifestPath = join(fixturesRoot, "tcia-crlm", "manifest.json")
  if (existsSync(tciaManifestPath)) {
    try {
      const tciaRaw = JSON.parse(readFileSync(tciaManifestPath, "utf8")) as {
        source?: { apiBaseUrl?: string }
      }
      if (tciaRaw.source?.apiBaseUrl) {
        apiBaseUrl = tciaRaw.source.apiBaseUrl.replace(/\/+$/, "")
      }
    } catch {
      // keep default NBIA URL
    }
  }

  const licenseNoticeText = existsSync(licensePath)
    ? normalizeLf(readFileSync(licensePath, "utf8"))
    : `# License Notice — ${parsed.case.patientId}\n${parsed.source.attribution}\n`
  const licenseBuf = Buffer.from(licenseNoticeText, "utf8")

  const ctFiles = parsed.files.ct
  const segFiles = parsed.files.seg
  const ctBytes = ctFiles.reduce((acc, f) => acc + f.byteLength, 0)
  const segBytes = segFiles.reduce((acc, f) => acc + f.byteLength, 0)
  const initialDisplayScene = CasePackageInitialDisplaySceneSchema.parse(
    parsed.initialDisplayScene,
  )

  return {
    key: packageKey(parsed.packId, parsed.packVersion),
    caseId: parsed.packId,
    caseVersion: parsed.packVersion,
    manifestSha256,
    displayName: `TCIA ${parsed.case.patientId} · Colorectal Liver Metastases`,
    patientId: parsed.case.patientId,
    modality: "CT + DICOM SEG",
    organ: "Liver",
    isSynthetic: false,
    isDefault: true,
    licenseId: parsed.source.licenseId,
    attribution: parsed.source.attribution,
    doiUrl: parsed.source.doiUrl,
    apiBaseUrl,
    ctSeriesInstanceUID: parsed.case.ctSeriesInstanceUID,
    segSeriesInstanceUID: parsed.case.segSeriesInstanceUID,
    counts: {
      ctFiles: ctFiles.length,
      segFiles: segFiles.length,
      totalFiles: ctFiles.length + segFiles.length,
      segmentCount: parsed.segments.length,
      ctBytes,
      segBytes,
      totalBytes: ctBytes + segBytes,
    },
    referenceMetrics: parsed.segments.map((seg) => ({
      segmentNumber: seg.segmentNumber,
      label: seg.segmentLabel,
      voxelCount: seg.voxelCount,
      volumeMl: seg.volumeMl,
    })),
    initialDisplayScene,
    initialDisplaySceneCanonicalJson: canonicalJson(initialDisplayScene),
    legacyInitialDisplaySceneCanonicalJson:
      stripOptionalB4SceneFieldsCanonical(initialDisplayScene),
    regularGridDimensionsXYZ: extractDimensionsXYZ(parsed.regularGrid),
    licenseNoticeText,
    licenseNoticeByteLength:
      parsed.files.licenseNotice?.byteLength ?? licenseBuf.byteLength,
    licenseNoticeSha256:
      parsed.files.licenseNotice?.sha256 ?? sha256Buffer(licenseBuf),
    ctFiles,
    segFiles,
    aggregateInventorySha256: parsed.files.aggregateInventorySha256,
    rawLockedManifestMeta: {
      manifestSchemaVersion: parsed.manifestSchemaVersion,
      role: parsed.role,
      sourceFixtureRef: parsed.sourceFixtureRef,
      source: parsed.source,
      case: parsed.case,
      contentOrigins: parsed.contentOrigins,
      regularGrid: parsed.regularGrid,
      segments: parsed.segments,
      landmarks: parsed.landmarks,
    },
  }
}

function buildSyntheticFallbackDefinition(): ResolvedCasePackageDefinition {
  const initialDisplayScene = CasePackageInitialDisplaySceneSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    originCategory: "initial-display-scene",
    name: "Initial Display Scene · Synthetic Liver Phantom",
    layout: "mpr",
    show3DPanel: true,
    windowWidth: 400,
    windowLevel: 40,
    windowPresetId: "abdomen-soft-tissue",
    crosshairVoxel: [32, 32, 16],
    sliceIndex: 16,
    targetSegmentNumber: 2,
    targetSegmentLabel: "Synthetic Lesion",
    camera3D: {
      azimuthRad: -0.5,
      elevationRad: 0.3,
      zoomFactor: 1,
    },
    segmentAppearance: [
      {
        segmentNumber: 1,
        segmentLabel: "Synthetic Liver",
        visible: true,
        opacity: 0.35,
      },
      {
        segmentNumber: 2,
        segmentLabel: "Synthetic Lesion",
        visible: true,
        opacity: 0.7,
      },
      {
        segmentNumber: 3,
        segmentLabel: "Synthetic Vessel",
        visible: true,
        opacity: 0.5,
      },
    ],
  })

  const referenceMetrics: CasePackageReferenceMetric[] = [
    {
      segmentNumber: 1,
      label: "Synthetic Liver",
      voxelCount: 16384,
      volumeMl: 32.768,
    },
    {
      segmentNumber: 2,
      label: "Synthetic Lesion",
      voxelCount: 1024,
      volumeMl: 2.048,
    },
    {
      segmentNumber: 3,
      label: "Synthetic Vessel",
      voxelCount: 512,
      volumeMl: 1.024,
    },
  ]

  const licenseNoticeText = [
    "# License & Origin Notice — Synthetic Liver Phantom (`synthetic-liver-phantom`)",
    "",
    "- **License**: MIT License (Medical Spatial built-in deterministic offline phantom)",
    "- **Origin**: Deterministically synthesized offline with zero network dependency and zero patient data.",
    "- **Clinical Disclaimer**: Non-clinical synthetic reference geometry intended for offline testing and fallback validation.",
    "",
  ].join("\n")

  const licenseBuf = Buffer.from(licenseNoticeText, "utf8")
  const manifestCanonical = JSON.stringify({
    manifestSchemaVersion: 1,
    packId: SYNTHETIC_FALLBACK_CASE_ID,
    packVersion: SYNTHETIC_FALLBACK_CASE_VERSION,
    isSynthetic: true,
    referenceMetrics,
    initialDisplayScene,
  })

  return {
    key: packageKey(
      SYNTHETIC_FALLBACK_CASE_ID,
      SYNTHETIC_FALLBACK_CASE_VERSION,
    ),
    caseId: SYNTHETIC_FALLBACK_CASE_ID,
    caseVersion: SYNTHETIC_FALLBACK_CASE_VERSION,
    manifestSha256: sha256Buffer(manifestCanonical),
    displayName: "Synthetic Liver Phantom (Offline Fallback)",
    patientId: "SYNTH-LIVER-001",
    modality: "CT (Synthetic)",
    organ: "Liver",
    isSynthetic: true,
    isDefault: false,
    licenseId: "MIT",
    attribution:
      "Medical Spatial deterministic synthetic anisotropic liver phantom (generated offline; non-clinical reference data).",
    doiUrl: null,
    apiBaseUrl: "",
    ctSeriesInstanceUID: "",
    segSeriesInstanceUID: "",
    counts: {
      ctFiles: 0,
      segFiles: 0,
      totalFiles: 0,
      segmentCount: referenceMetrics.length,
      ctBytes: 0,
      segBytes: 0,
      totalBytes: 0,
    },
    referenceMetrics,
    initialDisplayScene,
    initialDisplaySceneCanonicalJson: canonicalJson(initialDisplayScene),
    legacyInitialDisplaySceneCanonicalJson:
      stripOptionalB4SceneFieldsCanonical(initialDisplayScene),
    regularGridDimensionsXYZ: [64, 64, 32],
    licenseNoticeText,
    licenseNoticeByteLength: licenseBuf.byteLength,
    licenseNoticeSha256: sha256Buffer(licenseBuf),
    ctFiles: [],
    segFiles: [],
    aggregateInventorySha256: null,
    rawLockedManifestMeta: {
      manifestSchemaVersion: 1,
    },
  }
}

function applyManifestOverride(
  override: CasePackageManifestOverride,
  baseByCaseId: Map<string, ResolvedCasePackageDefinition>,
): ResolvedCasePackageDefinition {
  const base =
    baseByCaseId.get(override.caseId) ??
    baseByCaseId.get(DEFAULT_CLINICAL_CASE_ID)!
  const ctFiles = override.ctFiles
  const segFiles = override.segFiles
  const ctBytes = ctFiles.reduce((acc, f) => acc + f.byteLength, 0)
  const segBytes = segFiles.reduce((acc, f) => acc + f.byteLength, 0)
  const aggregateInventorySha256 =
    override.aggregateInventorySha256 ??
    computeAggregateInventorySha256([...ctFiles, ...segFiles])

  const licenseNoticeText = normalizeLf(
    override.licenseNoticeText ?? base.licenseNoticeText,
  )
  const licenseBuf = Buffer.from(licenseNoticeText, "utf8")
  const initialDisplayScene = CasePackageInitialDisplaySceneSchema.parse(
    override.initialDisplayScene ?? base.initialDisplayScene,
  )
  const referenceMetrics = override.segments
    ? override.segments.map((s) => ({
        segmentNumber: s.segmentNumber,
        label: s.segmentLabel,
        voxelCount: s.voxelCount,
        volumeMl: s.volumeMl,
      }))
    : base.referenceMetrics

  const manifestCanonical = JSON.stringify({
    manifestSchemaVersion: 1,
    packId: override.caseId,
    packVersion: override.caseVersion,
    aggregateInventorySha256,
    licenseSha256: sha256Buffer(licenseBuf),
    ctSeriesInstanceUID:
      override.ctSeriesInstanceUID ?? base.ctSeriesInstanceUID,
    segSeriesInstanceUID:
      override.segSeriesInstanceUID ?? base.segSeriesInstanceUID,
    initialDisplayScene,
  })

  return {
    ...base,
    key: packageKey(override.caseId, override.caseVersion),
    caseId: override.caseId,
    caseVersion: override.caseVersion,
    manifestSha256: sha256Buffer(manifestCanonical),
    displayName: override.displayName ?? base.displayName,
    patientId: override.patientId ?? base.patientId,
    modality: override.modality ?? base.modality,
    organ: override.organ ?? base.organ,
    isSynthetic: false,
    isDefault: override.isDefault ?? base.isDefault,
    licenseId: override.licenseId ?? base.licenseId,
    attribution: override.attribution ?? base.attribution,
    doiUrl: override.doiUrl !== undefined ? override.doiUrl : base.doiUrl,
    apiBaseUrl: (override.apiBaseUrl ?? base.apiBaseUrl).replace(/\/+$/, ""),
    ctSeriesInstanceUID:
      override.ctSeriesInstanceUID ?? base.ctSeriesInstanceUID,
    segSeriesInstanceUID:
      override.segSeriesInstanceUID ?? base.segSeriesInstanceUID,
    counts: {
      ctFiles: ctFiles.length,
      segFiles: segFiles.length,
      totalFiles: ctFiles.length + segFiles.length,
      segmentCount: referenceMetrics.length,
      ctBytes,
      segBytes,
      totalBytes: ctBytes + segBytes,
    },
    referenceMetrics,
    initialDisplayScene,
    initialDisplaySceneCanonicalJson: canonicalJson(initialDisplayScene),
    legacyInitialDisplaySceneCanonicalJson:
      stripOptionalB4SceneFieldsCanonical(initialDisplayScene),
    licenseNoticeText,
    licenseNoticeByteLength: licenseBuf.byteLength,
    licenseNoticeSha256: sha256Buffer(licenseBuf),
    ctFiles,
    segFiles,
    aggregateInventorySha256,
  }
}

function makeInitialSeriesProgress(
  def: ResolvedCasePackageDefinition,
  seriesKey: CaseSeriesKey,
  verified: boolean,
  verifiedAt: string | null,
): CaseSeriesProgress {
  const files = seriesKey === "ct" ? def.ctFiles : def.segFiles
  const expectedBytes = files.reduce((acc, f) => acc + f.byteLength, 0)
  return {
    seriesKey,
    status: verified ? "verified" : "pending",
    expectedFileCount: files.length,
    verifiedFileCount: verified ? files.length : 0,
    expectedBytes,
    downloadedBytes: verified ? expectedBytes : 0,
    verifiedBytes: verified ? expectedBytes : 0,
    verifiedAt: verified ? verifiedAt : null,
    error: null,
  }
}

function buildProgress(
  def: ResolvedCasePackageDefinition,
  state: PersistedPackageVersionState,
): CasePackageProgress {
  if (def.isSynthetic) {
    return {
      totalFiles: 0,
      verifiedFiles: 0,
      totalBytes: 0,
      downloadedBytes: 0,
      verifiedBytes: 0,
      percent: 100,
      currentStep: null,
      series: [],
      updatedAt: state.updatedAt,
    }
  }

  const series = [state.series.ct, state.series.seg]
  const totalFiles = def.counts.totalFiles
  const verifiedFiles = series.reduce((sum, s) => sum + s.verifiedFileCount, 0)
  const totalBytes = def.counts.totalBytes
  const downloadedBytes = Math.min(
    totalBytes,
    series.reduce((sum, s) => sum + s.downloadedBytes, 0),
  )
  const verifiedBytes = series.reduce((sum, s) => sum + s.verifiedBytes, 0)

  let percent = 0
  if (state.cacheStatus === "ready") {
    percent = 100
  } else if (totalBytes > 0) {
    const weighted =
      verifiedBytes + Math.max(0, downloadedBytes - verifiedBytes) * 0.5
    percent = Math.min(99, Math.round((weighted / totalBytes) * 1000) / 10)
  }

  let currentStep: string | null = null
  if (state.cacheStatus === "verifying") {
    currentStep = "verify"
  } else if (
    state.cacheStatus === "downloading" ||
    state.cacheStatus === "paused"
  ) {
    if (state.series.ct.status !== "verified") {
      currentStep = "ct"
    } else if (state.series.seg.status !== "verified") {
      currentStep = "seg"
    } else {
      currentStep = "verify"
    }
  }

  return {
    totalFiles,
    verifiedFiles,
    totalBytes,
    downloadedBytes,
    verifiedBytes,
    percent,
    currentStep,
    series,
    updatedAt: state.updatedAt,
  }
}

export class CasePackageManager {
  private readonly caseCacheDir: string
  private readonly bundledCasePacksDir?: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly countAssociatedProjects: (
    caseId: string,
    caseVersion: string,
  ) => number
  private readonly now: () => Date
  private readonly downloadTimeoutMs: number

  private readonly definitions = new Map<string, ResolvedCasePackageDefinition>()
  private readonly definitionOrder: string[] = []
  private readonly states = new Map<string, PersistedPackageVersionState>()
  private readonly lastKnownGoodByCaseId = new Map<string, string | null>()
  private readonly verifiedBundledDirs = new Map<string, string>()
  private readonly activeTasks = new Map<string, ActiveTask>()
  private readonly operationLocks = new Map<string, Promise<void>>()
  private readonly fsPublishLocks = new Map<string, Promise<void>>()
  private readonly previewCache = new Map<string, Buffer>()
  private closed = false

  constructor(options: CasePackageManagerOptions = {}) {
    this.caseCacheDir = resolve(
      options.caseCacheDir ?? join(process.cwd(), ".scratch", "case-packages"),
    )
    this.bundledCasePacksDir = options.bundledCasePacksDir
      ? resolve(options.bundledCasePacksDir)
      : undefined
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.countAssociatedProjects =
      options.countAssociatedProjects ?? (() => 0)
    this.now = options.now ?? (() => new Date())
    this.downloadTimeoutMs =
      options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS

    const defaultClinical = loadDefaultClinicalDefinition()
    const syntheticFallback = buildSyntheticFallbackDefinition()

    const baseByCaseId = new Map<string, ResolvedCasePackageDefinition>([
      [defaultClinical.caseId, defaultClinical],
      [syntheticFallback.caseId, syntheticFallback],
    ])

    this.registerDefinition(defaultClinical)
    this.registerDefinition(syntheticFallback)

    for (const override of options.manifestOverrides ?? []) {
      const resolvedDef = applyManifestOverride(override, baseByCaseId)
      this.registerDefinition(resolvedDef)
    }

    this.reconcileOnBoot()

    if (options.autoPrepareDefaultCase) {
      const defaultState = this.states.get(
        packageKey(DEFAULT_CLINICAL_CASE_ID, DEFAULT_CLINICAL_CASE_VERSION),
      )
      if (defaultState && defaultState.cacheStatus === "not_cached") {
        void this.prepare(
          DEFAULT_CLINICAL_CASE_ID,
          DEFAULT_CLINICAL_CASE_VERSION,
        ).catch(() => {
          // Background auto-prepare failure is captured in state.lastError
        })
      }
    }
  }

  private registerDefinition(def: ResolvedCasePackageDefinition): void {
    if (!this.definitions.has(def.key)) {
      this.definitionOrder.push(def.key)
    }
    this.definitions.set(def.key, def)
  }

  private withKeyLock<T>(
    lockMap: Map<string, Promise<void>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = lockMap.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock
    })
    const chained = prev.then(() => current)
    lockMap.set(key, chained)
    return prev.then(async () => {
      try {
        return await fn()
      } finally {
        release()
        if (lockMap.get(key) === chained) {
          lockMap.delete(key)
        }
      }
    })
  }

  private runSerialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.withKeyLock(this.operationLocks, key, fn)
  }

  private runPublishCritical<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.withKeyLock(this.fsPublishLocks, key, fn)
  }

  private nowIso(): string {
    return this.now().toISOString()
  }

  private stateFilePath(): string {
    return join(this.caseCacheDir, "state.json")
  }

  private publishedDirFor(caseId: string, caseVersion: string): string {
    return join(this.caseCacheDir, "published", caseId, caseVersion)
  }

  private stagingVersionDirFor(caseId: string, caseVersion: string): string {
    return join(this.caseCacheDir, "staging", caseId, caseVersion)
  }

  private quarantineVersionDirFor(caseId: string, caseVersion: string): string {
    return join(this.caseCacheDir, "quarantine", caseId, caseVersion)
  }

  private resolveBundledPackCandidateDir(
    def: ResolvedCasePackageDefinition,
  ): string | null {
    if (!this.bundledCasePacksDir || !existsSync(this.bundledCasePacksDir)) {
      return null
    }
    // If explicit <bundledCasePacksDir>/<caseId>/<version> exists, ALWAYS return it
    // so missing/corrupt/version-mismatched pack-manifest.json surfaces as "corrupt".
    const explicitVersionDir = join(
      this.bundledCasePacksDir,
      def.caseId,
      def.caseVersion,
    )
    if (existsSync(explicitVersionDir)) {
      return explicitVersionDir
    }

    const fallbacks = [
      join(this.bundledCasePacksDir, def.caseId),
      this.bundledCasePacksDir,
    ]
    for (const cand of fallbacks) {
      const manifestFile = join(cand, "pack-manifest.json")
      if (!existsSync(manifestFile)) continue
      try {
        const raw = JSON.parse(readFileSync(manifestFile, "utf8")) as {
          packId?: unknown
          packVersion?: unknown
        }
        if (raw.packId === def.caseId && raw.packVersion === def.caseVersion) {
          return cand
        }
      } catch {
        continue
      }
    }
    return null
  }

  private loadPersistedState(): PersistedStateFile | null {
    const path = this.stateFilePath()
    if (!existsSync(path)) return null
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as PersistedStateFile
      if (
        parsed &&
        parsed.schemaVersion === 1 &&
        typeof parsed.packages === "object"
      ) {
        return parsed
      }
      return null
    } catch {
      return null
    }
  }

  private buildStatePayload(): string {
    const payload: PersistedStateFile = {
      schemaVersion: 1,
      lastKnownGoodByCaseId: Object.fromEntries(
        this.lastKnownGoodByCaseId.entries(),
      ),
      packages: Object.fromEntries(this.states.entries()),
    }
    return `${JSON.stringify(payload, null, 2)}\n`
  }

  private persistStateSync(): void {
    writeFileAtomicSync(this.stateFilePath(), this.buildStatePayload())
  }

  private async persistState(): Promise<void> {
    await writeFileAtomic(this.stateFilePath(), this.buildStatePayload())
  }

  private makeDefaultState(
    def: ResolvedCasePackageDefinition,
  ): PersistedPackageVersionState {
    const ts = def.isSynthetic ? this.nowIso() : null
    return {
      caseId: def.caseId,
      caseVersion: def.caseVersion,
      manifestSha256: def.manifestSha256,
      sourceKind: def.isSynthetic ? "synthetic-offline" : "remote-tcia-nbia",
      cacheStatus: def.isSynthetic ? "ready" : "not_cached",
      stagingAttemptDirName: null,
      series: {
        ct: makeInitialSeriesProgress(def, "ct", def.isSynthetic, ts),
        seg: makeInitialSeriesProgress(def, "seg", def.isSynthetic, ts),
      },
      lastError: null,
      updatedAt: ts,
    }
  }

  private reconcileOnBoot(): void {
    const persisted = this.loadPersistedState()
    if (persisted) {
      for (const [caseId, version] of Object.entries(
        persisted.lastKnownGoodByCaseId ?? {},
      )) {
        this.lastKnownGoodByCaseId.set(caseId, version ?? null)
      }
    }

    let stateDirty = false

    for (const key of this.definitionOrder) {
      const def = this.definitions.get(key)!
      if (def.isSynthetic) {
        this.states.set(key, this.makeDefaultState(def))
        this.lastKnownGoodByCaseId.set(def.caseId, def.caseVersion)
        continue
      }

      const prior = persisted?.packages?.[key]
      const state = this.makeDefaultState(def)
      const publishedDir = this.publishedDirFor(def.caseId, def.caseVersion)

      if (existsSync(publishedDir)) {
        const result = this.verifyPackDirectory(publishedDir, def)
        if (result.ok) {
          this.markReadyState(
            state,
            def,
            prior?.sourceKind === "bundled-offline-pack"
              ? "bundled-offline-pack"
              : "remote-tcia-nbia",
            prior?.updatedAt ?? this.nowIso(),
          )
        } else {
          this.quarantinePublishedDirSync(def.caseId, def.caseVersion)
          this.applyCorruptionState(state, def, result.issues)
          stateDirty = true
        }
        this.states.set(key, state)
        continue
      }

      const bundledCandidate = this.resolveBundledPackCandidateDir(def)
      if (bundledCandidate) {
        const result = this.verifyPackDirectory(bundledCandidate, def)
        if (result.ok) {
          this.markReadyState(state, def, "bundled-offline-pack", this.nowIso())
          this.verifiedBundledDirs.set(key, bundledCandidate)
        } else {
          state.sourceKind = "bundled-offline-pack"
          this.applyCorruptionState(state, def, result.issues)
        }
        this.states.set(key, state)
        continue
      }

      if (prior && prior.manifestSha256 === def.manifestSha256) {
        state.stagingAttemptDirName = prior.stagingAttemptDirName
        state.updatedAt = prior.updatedAt
        state.lastError = prior.lastError

        const stagingDir = this.resolveExistingStagingDir(def, state)
        let anySeriesVerified = false
        if (stagingDir) {
          for (const seriesKey of ["ct", "seg"] as const) {
            const checkpoint = this.verifySeriesCheckpoint(
              stagingDir,
              def,
              seriesKey,
            )
            if (checkpoint) {
              anySeriesVerified = true
              state.series[seriesKey] = makeInitialSeriesProgress(
                def,
                seriesKey,
                true,
                checkpoint.verifiedAt,
              )
            }
          }
        }

        if (
          prior.cacheStatus === "paused" ||
          prior.cacheStatus === "downloading" ||
          prior.cacheStatus === "verifying"
        ) {
          if (
            prior.cacheStatus === "downloading" ||
            prior.cacheStatus === "verifying"
          ) {
            stateDirty = true
          }
          state.cacheStatus =
            anySeriesVerified || prior.cacheStatus === "paused"
              ? "paused"
              : "not_cached"
          state.lastError = null
        } else if (
          prior.cacheStatus === "failed" ||
          prior.cacheStatus === "corrupt"
        ) {
          state.cacheStatus = prior.cacheStatus
        } else if (prior.cacheStatus === "ready") {
          // Persisted as ready, but published dir is missing on disk at boot
          stateDirty = true
          this.applyCorruptionState(state, def, [
            {
              code: "MISSING_PACK_FILE",
              message: "Previously published case package directory is missing.",
              canRetry: true,
              occurredAt: this.nowIso(),
            },
          ])
        }
      }

      this.states.set(key, state)
    }

    // Reconcile lastKnownGoodByCaseId against actually intact published/bundled versions
    for (const caseId of new Set(
      [...this.definitions.values()].map((d) => d.caseId),
    )) {
      const before = this.lastKnownGoodByCaseId.get(caseId) ?? null
      this.reconcileLastKnownGoodForCase(caseId)
      const after = this.lastKnownGoodByCaseId.get(caseId) ?? null
      if (persisted && before !== after) {
        stateDirty = true
      }
    }

    if (stateDirty) {
      this.persistStateSync()
    }
  }

  private computeIntactLastKnownGoodForCase(
    caseId: string,
    excludeVersion?: string,
  ): string | null {
    const intactVersions = [...this.definitions.values()]
      .filter(
        (d) =>
          d.caseId === caseId &&
          d.caseVersion !== excludeVersion &&
          this.states.get(d.key)?.cacheStatus === "ready" &&
          this.isPublishedAvailable(d),
      )
      .map((d) => d.caseVersion)
      .sort(compareSemver)

    return intactVersions.length > 0
      ? intactVersions[intactVersions.length - 1]!
      : null
  }

  private reconcileLastKnownGoodForCase(caseId: string): void {
    this.lastKnownGoodByCaseId.set(
      caseId,
      this.computeIntactLastKnownGoodForCase(caseId),
    )
  }

  private applyCorruptionState(
    state: PersistedPackageVersionState,
    def: ResolvedCasePackageDefinition,
    issues: readonly CasePackageError[],
  ): void {
    const ts = this.nowIso()
    const primaryError: CasePackageError = issues[0] ?? {
      code: "FILE_DIGEST_MISMATCH",
      message: "Cached case package failed integrity verification.",
      canRetry: true,
      occurredAt: ts,
    }
    state.cacheStatus = "corrupt"
    state.lastError = {
      ...primaryError,
      canRetry: true,
      occurredAt: primaryError.occurredAt ?? ts,
    }
    state.updatedAt = ts
    state.series.ct = {
      ...makeInitialSeriesProgress(def, "ct", false, null),
      status: issues.some((i) => i.relativePath?.startsWith("ct/"))
        ? "corrupt"
        : "pending",
      error: issues.find((i) => i.relativePath?.startsWith("ct/")) ?? null,
    }
    state.series.seg = {
      ...makeInitialSeriesProgress(def, "seg", false, null),
      status: issues.some((i) => i.relativePath?.startsWith("seg/"))
        ? "corrupt"
        : "pending",
      error: issues.find((i) => i.relativePath?.startsWith("seg/")) ?? null,
    }
    this.reconcileLastKnownGoodForCase(def.caseId)
  }

  private quarantinePublishedDirSync(
    caseId: string,
    caseVersion: string,
  ): void {
    const publishedDir = this.publishedDirFor(caseId, caseVersion)
    if (!existsSync(publishedDir)) return
    const quarantineParent = this.quarantineVersionDirFor(caseId, caseVersion)
    mkdirSync(quarantineParent, { recursive: true })
    const stamp = `${Date.now()}-${randomBytes(4).toString("hex")}`
    renameSync(publishedDir, join(quarantineParent, stamp))
  }

  private async quarantinePublishedDir(
    caseId: string,
    caseVersion: string,
  ): Promise<void> {
    const publishedDir = this.publishedDirFor(caseId, caseVersion)
    if (!existsSync(publishedDir)) return
    const quarantineParent = this.quarantineVersionDirFor(caseId, caseVersion)
    mkdirSync(quarantineParent, { recursive: true })
    const stamp = `${Date.now()}-${randomBytes(4).toString("hex")}`
    await renameWithRetry(publishedDir, join(quarantineParent, stamp))
  }

  private resolveExistingStagingDir(
    def: ResolvedCasePackageDefinition,
    state: PersistedPackageVersionState,
  ): string | null {
    if (!state.stagingAttemptDirName) return null
    if (!isSafeRelativePath(state.stagingAttemptDirName)) return null
    const stagingVersionRoot = resolve(
      this.stagingVersionDirFor(def.caseId, def.caseVersion),
    )
    const candidate = resolve(stagingVersionRoot, state.stagingAttemptDirName)
    const rel = relative(stagingVersionRoot, candidate)
    if (rel.startsWith("..") || isAbsolute(rel)) return null
    return existsSync(candidate) ? candidate : null
  }

  private markReadyState(
    state: PersistedPackageVersionState,
    def: ResolvedCasePackageDefinition,
    sourceKind: CasePackageSourceKind,
    timestamp: string,
  ): void {
    state.sourceKind = sourceKind
    state.cacheStatus = "ready"
    state.lastError = null
    state.series.ct = makeInitialSeriesProgress(def, "ct", true, timestamp)
    state.series.seg = makeInitialSeriesProgress(def, "seg", true, timestamp)
    state.updatedAt = timestamp
    this.reconcileLastKnownGoodForCase(def.caseId)
  }

  private buildActionResult(
    action: CasePackageActionKind,
    accepted: boolean,
    def: ResolvedCasePackageDefinition,
    verificationIssues?: CasePackageError[],
    detailOverride?: CasePackageDetail,
    countAssociatedProjects?: (caseId: string, caseVersion: string) => number,
  ): CasePackageActionData {
    return {
      schemaVersion: SCHEMA_VERSION,
      action,
      accepted,
      casePackage:
        detailOverride ??
        this.buildDetail(def, { countAssociatedProjects }),
      ...(verificationIssues !== undefined ? { verificationIssues } : {}),
    }
  }

  private verifySeriesFilesInDir(
    baseDir: string,
    def: ResolvedCasePackageDefinition,
    seriesKey: CaseSeriesKey,
  ): {
    ok: boolean
    issues: CasePackageError[]
    verifiedFiles: number
    verifiedBytes: number
    actualEntries: Array<{
      relativePath: string
      byteLength: number
      sha256: string
    }>
    seriesSha256: string | null
  } {
    const expectedEntries = seriesKey === "ct" ? def.ctFiles : def.segFiles
    const issues: CasePackageError[] = []
    const expectedRelSet = new Set<string>()
    const actualEntries: Array<{
      relativePath: string
      byteLength: number
      sha256: string
    }> = []
    let verifiedFiles = 0
    let verifiedBytes = 0
    const ts = this.nowIso()

    for (const entry of expectedEntries) {
      const rel = normalizeRelativePath(entry.relativePath)
      const safeRel = toSafeRelativePath(rel)
      if (!isSafeRelativePath(rel)) {
        issues.push({
          code: "INVALID_MANIFEST",
          message: `Unsafe relative path declared for ${seriesKey} series.`,
          canRetry: false,
          occurredAt: ts,
        })
        continue
      }
      expectedRelSet.add(rel)
      const filePath = join(baseDir, rel)
      const readRes = readRegularFileDigestSafe(filePath)
      if (!readRes.ok) {
        issues.push({
          code: readRes.code,
          message:
            readRes.code === "MISSING_PACK_FILE"
              ? `Missing required DICOM file: ${rel}.`
              : readRes.message,
          canRetry: true,
          ...(safeRel ? { relativePath: safeRel } : {}),
          occurredAt: ts,
        })
        continue
      }

      actualEntries.push({
        relativePath: rel,
        byteLength: readRes.byteLength,
        sha256: readRes.sha256,
      })
      if (
        readRes.byteLength !== entry.byteLength ||
        readRes.sha256 !== entry.sha256
      ) {
        issues.push({
          code: "FILE_DIGEST_MISMATCH",
          message: `Integrity mismatch detected for ${rel}.`,
          canRetry: true,
          ...(safeRel ? { relativePath: safeRel } : {}),
          occurredAt: ts,
        })
        continue
      }
      verifiedFiles += 1
      verifiedBytes += readRes.byteLength
    }

    const listed = listFilesRelativeSafe(baseDir, seriesKey, ts)
    issues.push(...listed.issues)
    for (const actualRel of listed.files) {
      if (!expectedRelSet.has(actualRel)) {
        const safeRel = toSafeRelativePath(actualRel)
        issues.push({
          code: "UNEXPECTED_PACK_FILE",
          message: safeRel
            ? `Unexpected untracked file found in ${seriesKey} series: ${safeRel}.`
            : `Unexpected untracked file found in ${seriesKey} series.`,
          canRetry: true,
          ...(safeRel ? { relativePath: safeRel } : {}),
          occurredAt: ts,
        })
      }
    }

    const seriesSha256 =
      issues.length === 0 && actualEntries.length === expectedEntries.length
        ? computeAggregateInventorySha256(actualEntries)
        : null

    return {
      ok: issues.length === 0,
      issues,
      verifiedFiles,
      verifiedBytes,
      actualEntries,
      seriesSha256,
    }
  }

  private verifySeriesCheckpoint(
    stagingDir: string,
    def: ResolvedCasePackageDefinition,
    seriesKey: CaseSeriesKey,
  ): SeriesCheckpointFile | null {
    const checkpointPath = join(stagingDir, `${seriesKey}.verified.json`)
    const readRes = readRegularFileDigestSafe(checkpointPath)
    if (!readRes.ok) return null
    let checkpoint: SeriesCheckpointFile
    try {
      checkpoint = JSON.parse(
        readRes.buffer.toString("utf8"),
      ) as SeriesCheckpointFile
    } catch {
      return null
    }
    if (
      checkpoint.schemaVersion !== 1 ||
      checkpoint.caseId !== def.caseId ||
      checkpoint.caseVersion !== def.caseVersion ||
      checkpoint.manifestSha256 !== def.manifestSha256 ||
      checkpoint.seriesKey !== seriesKey
    ) {
      return null
    }

    const filesCheck = this.verifySeriesFilesInDir(stagingDir, def, seriesKey)
    if (!filesCheck.ok || filesCheck.seriesSha256 !== checkpoint.seriesSha256) {
      return null
    }
    return checkpoint
  }

  private verifyPackDirectory(
    packDir: string,
    def: ResolvedCasePackageDefinition,
  ): PackVerificationResult {
    const issues: CasePackageError[] = []
    const ts = this.nowIso()

    // 0. Check pack root directory itself & reject unexpected root-level entries or symlinks
    let rootStat
    try {
      rootStat = lstatSync(packDir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      return {
        ok: false,
        issues: [
          {
            code: code === "ENOENT" ? "MISSING_PACK_FILE" : "STORAGE_IO_ERROR",
            message:
              code === "ENOENT"
                ? "Case package directory is missing."
                : `Unable to inspect case package directory (${code ?? "IO"}).`,
            canRetry: true,
            occurredAt: ts,
          },
        ],
        verifiedCtFiles: 0,
        verifiedCtBytes: 0,
        verifiedSegFiles: 0,
        verifiedSegBytes: 0,
      }
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return {
        ok: false,
        issues: [
          {
            code: rootStat.isSymbolicLink()
              ? "PATH_TRAVERSAL_REJECTED"
              : "FILE_DIGEST_MISMATCH",
            message: "Case package root must be a regular directory.",
            canRetry: true,
            occurredAt: ts,
          },
        ],
        verifiedCtFiles: 0,
        verifiedCtBytes: 0,
        verifiedSegFiles: 0,
        verifiedSegBytes: 0,
      }
    }

    try {
      for (const entryName of readdirSync(packDir)) {
        const entryFull = join(packDir, entryName)
        const safeRel = toSafeRelativePath(entryName)
        let entryStat
        try {
          entryStat = lstatSync(entryFull)
        } catch {
          issues.push({
            code: "STORAGE_IO_ERROR",
            message: "Unable to inspect root entry in case package.",
            canRetry: true,
            ...(safeRel ? { relativePath: safeRel } : {}),
            occurredAt: ts,
          })
          continue
        }
        if (entryStat.isSymbolicLink()) {
          issues.push({
            code: "PATH_TRAVERSAL_REJECTED",
            message: "Symbolic links are prohibited in case package root.",
            canRetry: true,
            ...(safeRel ? { relativePath: safeRel } : {}),
            occurredAt: ts,
          })
          continue
        }
        if (!ALLOWED_PACK_ROOT_ENTRIES.has(entryName)) {
          issues.push({
            code: "UNEXPECTED_PACK_FILE",
            message: safeRel
              ? `Unexpected root-level entry found in pack: ${safeRel}.`
              : "Unexpected root-level entry found in pack.",
            canRetry: true,
            ...(safeRel ? { relativePath: safeRel } : {}),
            occurredAt: ts,
          })
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      issues.push({
        code: "STORAGE_IO_ERROR",
        message: `Unable to list case package directory (${code ?? "IO"}).`,
        canRetry: true,
        occurredAt: ts,
      })
    }

    // 1. pack-manifest.json + contentOrigins
    const packManifestPath = join(packDir, "pack-manifest.json")
    let packManifest: Record<string, unknown> | null = null
    const manifestRead = readRegularFileDigestSafe(packManifestPath)
    if (!manifestRead.ok) {
      issues.push({
        code: manifestRead.code,
        message:
          manifestRead.code === "MISSING_PACK_FILE"
            ? "Missing required pack-manifest.json."
            : manifestRead.message,
        canRetry: true,
        relativePath: "pack-manifest.json",
        occurredAt: ts,
      })
    } else {
      try {
        packManifest = JSON.parse(
          manifestRead.buffer.toString("utf8"),
        ) as Record<string, unknown>
        if (
          packManifest.manifestSchemaVersion !== 1 ||
          packManifest.packId !== def.caseId ||
          packManifest.packVersion !== def.caseVersion
        ) {
          issues.push({
            code: "PACK_VERSION_MISMATCH",
            message:
              "Pack manifest identity or version does not match locked case definition.",
            canRetry: true,
            relativePath: "pack-manifest.json",
            occurredAt: ts,
          })
        }
        if (containsNestedLocalFilesystemPath(packManifest)) {
          issues.push({
            code: "INVALID_MANIFEST",
            message:
              "pack-manifest.json contains a disallowed local filesystem path.",
            canRetry: true,
            relativePath: "pack-manifest.json",
            occurredAt: ts,
          })
        }
        issues.push(
          ...validateContentOrigins(packManifest.contentOrigins, ts),
        )
      } catch {
        issues.push({
          code: "INVALID_MANIFEST",
          message: "pack-manifest.json is not valid JSON.",
          canRetry: true,
          relativePath: "pack-manifest.json",
          occurredAt: ts,
        })
      }
    }

    // 2. LICENSE-NOTICE.md
    const licensePath = join(packDir, "LICENSE-NOTICE.md")
    const licenseRead = readRegularFileDigestSafe(licensePath)
    if (!licenseRead.ok) {
      issues.push({
        code: licenseRead.code,
        message:
          licenseRead.code === "MISSING_PACK_FILE"
            ? "Missing required LICENSE-NOTICE.md."
            : licenseRead.message,
        canRetry: true,
        relativePath: "LICENSE-NOTICE.md",
        occurredAt: ts,
      })
    } else if (
      licenseRead.byteLength !== def.licenseNoticeByteLength ||
      licenseRead.sha256 !== def.licenseNoticeSha256
    ) {
      issues.push({
        code: "FILE_DIGEST_MISMATCH",
        message: "LICENSE-NOTICE.md digest does not match locked manifest.",
        canRetry: true,
        relativePath: "LICENSE-NOTICE.md",
        occurredAt: ts,
      })
    }

    // 3. initial-display-scene.json (schema, regularGrid bounds, locked parity, and digest)
    const scenePath = join(packDir, "initial-display-scene.json")
    const sceneRead = readRegularFileDigestSafe(scenePath)
    if (!sceneRead.ok) {
      issues.push({
        code: sceneRead.code,
        message:
          sceneRead.code === "MISSING_PACK_FILE"
            ? "Missing required initial-display-scene.json."
            : sceneRead.message,
        canRetry: true,
        relativePath: "initial-display-scene.json",
        occurredAt: ts,
      })
    } else {
      const manifestFiles = (packManifest?.files ?? null) as {
        initialDisplayScene?: { byteLength?: number; sha256?: string }
        aggregateInventorySha256?: string
      } | null
      if (
        manifestFiles?.initialDisplayScene &&
        (sceneRead.byteLength !==
          manifestFiles.initialDisplayScene.byteLength ||
          sceneRead.sha256 !== manifestFiles.initialDisplayScene.sha256)
      ) {
        issues.push({
          code: "FILE_DIGEST_MISMATCH",
          message: "initial-display-scene.json digest mismatch.",
          canRetry: true,
          relativePath: "initial-display-scene.json",
          occurredAt: ts,
        })
      }
      try {
        const parsedScene = JSON.parse(sceneRead.buffer.toString("utf8"))
        const sceneValid =
          CasePackageInitialDisplaySceneSchema.safeParse(parsedScene)
        if (!sceneValid.success) {
          issues.push({
            code: "INVALID_INITIAL_SCENE",
            message: "initial-display-scene.json failed schema validation.",
            canRetry: true,
            relativePath: "initial-display-scene.json",
            occurredAt: ts,
          })
        } else {
          // Validate crosshairVoxel bounds against regularGrid.dimensionsXYZ
          const dims =
            def.regularGridDimensionsXYZ ??
            extractDimensionsXYZ(packManifest?.regularGrid)
          if (dims) {
            for (let axis = 0; axis < 3; axis += 1) {
              if (sceneValid.data.crosshairVoxel[axis]! >= dims[axis]!) {
                issues.push({
                  code: "INVALID_INITIAL_SCENE",
                  message: `initial-display-scene.json crosshairVoxel[${axis}] exceeds grid bounds (${dims[axis]}).`,
                  canRetry: true,
                  relativePath: "initial-display-scene.json",
                  occurredAt: ts,
                })
              }
            }
          }
          // Verify exact parity with locked definition initialDisplayScene
          // (also accepting pre-B4 1.0.0 packs omitting optional color/3D/order fields)
          const actualSceneCanonical = canonicalJson(sceneValid.data)
          const matchesLockedScene =
            actualSceneCanonical === def.initialDisplaySceneCanonicalJson ||
            (def.legacyInitialDisplaySceneCanonicalJson !== null &&
              actualSceneCanonical ===
                def.legacyInitialDisplaySceneCanonicalJson)
          if (!matchesLockedScene) {
            issues.push({
              code: "FILE_DIGEST_MISMATCH",
              message:
                "initial-display-scene.json does not match locked case display preset.",
              canRetry: true,
              relativePath: "initial-display-scene.json",
              occurredAt: ts,
            })
          }
        }
      } catch {
        issues.push({
          code: "INVALID_INITIAL_SCENE",
          message: "initial-display-scene.json is not valid JSON.",
          canRetry: true,
          relativePath: "initial-display-scene.json",
          occurredAt: ts,
        })
      }
    }

    // 4. CT & SEG DICOM files
    const ctCheck = this.verifySeriesFilesInDir(packDir, def, "ct")
    const segCheck = this.verifySeriesFilesInDir(packDir, def, "seg")
    issues.push(...ctCheck.issues, ...segCheck.issues)

    // 5. Aggregate inventory SHA-256 computed from actual on-disk verified file digests
    if (def.aggregateInventorySha256 && ctCheck.ok && segCheck.ok) {
      const actualAgg = computeAggregateInventorySha256([
        ...ctCheck.actualEntries,
        ...segCheck.actualEntries,
      ])
      const manifestAgg = (
        packManifest?.files as { aggregateInventorySha256?: string } | undefined
      )?.aggregateInventorySha256
      if (
        actualAgg !== def.aggregateInventorySha256 ||
        (packManifest !== null && manifestAgg !== def.aggregateInventorySha256)
      ) {
        issues.push({
          code: "FILE_DIGEST_MISMATCH",
          message: "Aggregate DICOM inventory SHA-256 mismatch.",
          canRetry: true,
          relativePath: "pack-manifest.json",
          occurredAt: ts,
        })
      }
    }

    return {
      ok: issues.length === 0,
      issues,
      verifiedCtFiles: ctCheck.verifiedFiles,
      verifiedCtBytes: ctCheck.verifiedBytes,
      verifiedSegFiles: segCheck.verifiedFiles,
      verifiedSegBytes: segCheck.verifiedBytes,
    }
  }

  private isPublishedAvailable(def: ResolvedCasePackageDefinition): boolean {
    if (def.isSynthetic) return true
    const state = this.states.get(def.key)
    if (!state || state.cacheStatus !== "ready") return false
    if (existsSync(this.publishedDirFor(def.caseId, def.caseVersion))) {
      return true
    }
    const bundled = this.verifiedBundledDirs.get(def.key)
    return Boolean(bundled && existsSync(bundled))
  }

  private getRequiredDefinition(
    caseId: string,
    caseVersion: string,
  ): ResolvedCasePackageDefinition | null {
    return this.definitions.get(packageKey(caseId, caseVersion)) ?? null
  }

  private buildSummary(
    def: ResolvedCasePackageDefinition,
    overrides?: {
      state?: PersistedPackageVersionState
      lastKnownGoodVersion?: string | null
      countAssociatedProjects?: (caseId: string, caseVersion: string) => number
    },
  ): CasePackageSummary {
    const state =
      overrides?.state ?? this.states.get(def.key) ?? this.makeDefaultState(def)
    const lastKnownGoodVersion =
      overrides?.lastKnownGoodVersion !== undefined
        ? overrides.lastKnownGoodVersion
        : (this.lastKnownGoodByCaseId.get(def.caseId) ?? null)
    const counter =
      overrides?.countAssociatedProjects ?? this.countAssociatedProjects
    return CasePackageSummarySchema.parse({
      schemaVersion: SCHEMA_VERSION,
      caseId: def.caseId,
      caseVersion: def.caseVersion,
      manifestSha256: def.manifestSha256,
      displayName: def.displayName,
      patientId: def.patientId,
      modality: def.modality,
      organ: def.organ,
      sourceKind: state.sourceKind,
      isSynthetic: def.isSynthetic,
      isDefault: def.isDefault,
      licenseId: def.licenseId,
      attribution: def.attribution,
      doiUrl: def.doiUrl,
      previewUrl: `/v1/case-packages/${encodeURIComponent(def.caseId)}/${encodeURIComponent(def.caseVersion)}/preview`,
      counts: def.counts,
      referenceMetrics: [...def.referenceMetrics],
      cacheStatus: state.cacheStatus,
      lastKnownGoodVersion,
      progress: buildProgress(def, state),
      lastError: state.lastError,
      associatedProjectCount: counter(def.caseId, def.caseVersion),
    })
  }

  private buildDetail(
    def: ResolvedCasePackageDefinition,
    overrides?: {
      state?: PersistedPackageVersionState
      lastKnownGoodVersion?: string | null
      publishedAvailable?: boolean
      countAssociatedProjects?: (caseId: string, caseVersion: string) => number
    },
  ): CasePackageDetail {
    return CasePackageDetailSchema.parse({
      ...this.buildSummary(def, overrides),
      initialDisplayScene: def.initialDisplayScene,
      licenseNoticeText: def.licenseNoticeText,
      publishedAvailable:
        overrides?.publishedAvailable ?? this.isPublishedAvailable(def),
    })
  }

  private buildReadOnlyCorruptDetail(
    def: ResolvedCasePackageDefinition,
    baseState: PersistedPackageVersionState,
    issues: readonly CasePackageError[],
    sourceKindOverride?: CasePackageSourceKind,
    countAssociatedProjects?: (caseId: string, caseVersion: string) => number,
  ): CasePackageDetail {
    const snapshot: PersistedPackageVersionState = {
      ...baseState,
      sourceKind: sourceKindOverride ?? baseState.sourceKind,
      series: {
        ct: { ...baseState.series.ct },
        seg: { ...baseState.series.seg },
      },
    }
    const ts = this.nowIso()
    const primaryError: CasePackageError = issues[0] ?? {
      code: "FILE_DIGEST_MISMATCH",
      message: "Cached case package failed integrity verification.",
      canRetry: true,
      occurredAt: ts,
    }
    snapshot.cacheStatus = "corrupt"
    snapshot.lastError = {
      ...primaryError,
      canRetry: true,
      occurredAt: primaryError.occurredAt ?? ts,
    }
    snapshot.updatedAt = ts
    snapshot.series.ct = {
      ...makeInitialSeriesProgress(def, "ct", false, null),
      status: issues.some((i) => i.relativePath?.startsWith("ct/"))
        ? "corrupt"
        : "pending",
      error: issues.find((i) => i.relativePath?.startsWith("ct/")) ?? null,
    }
    snapshot.series.seg = {
      ...makeInitialSeriesProgress(def, "seg", false, null),
      status: issues.some((i) => i.relativePath?.startsWith("seg/"))
        ? "corrupt"
        : "pending",
      error: issues.find((i) => i.relativePath?.startsWith("seg/")) ?? null,
    }
    const lastKnownGoodVersion = this.computeIntactLastKnownGoodForCase(
      def.caseId,
      def.caseVersion,
    )
    return this.buildDetail(def, {
      state: snapshot,
      lastKnownGoodVersion,
      publishedAvailable: false,
      countAssociatedProjects,
    })
  }

  list(options?: {
    readonly countAssociatedProjects?: (
      caseId: string,
      caseVersion: string,
    ) => number
  }): CasePackageListData {
    const items = this.definitionOrder.map((key) =>
      this.buildSummary(this.definitions.get(key)!, {
        countAssociatedProjects: options?.countAssociatedProjects,
      }),
    )
    return {
      schemaVersion: SCHEMA_VERSION,
      items,
      totalCount: items.length,
    }
  }

  get(
    caseId: string,
    caseVersion: string,
    options?: {
      readonly countAssociatedProjects?: (
        caseId: string,
        caseVersion: string,
      ) => number
    },
  ): CasePackageDetail | null {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null
    return this.buildDetail(def, {
      countAssociatedProjects: options?.countAssociatedProjects,
    })
  }

  getPreviewPng(caseId: string, caseVersion: string): Buffer | null {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null
    const cached = this.previewCache.get(def.key)
    if (cached) return cached
    const png = generateDeterministicPreviewPng(
      def.caseId,
      def.caseVersion,
      def.isSynthetic,
    )
    this.previewCache.set(def.key, png)
    return png
  }

  /**
   * Internal server-only helper returning the verified pack directory for downstream
   * server import workflows (never exposed over public HTTP).
   */
  getVerifiedPackDir(caseId: string, caseVersion: string): string | null {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def || def.isSynthetic || !this.isPublishedAvailable(def)) {
      return null
    }
    const publishedDir = this.publishedDirFor(def.caseId, def.caseVersion)
    if (existsSync(publishedDir)) return publishedDir
    const bundled = this.verifiedBundledDirs.get(def.key)
    return bundled && existsSync(bundled) ? bundled : null
  }

  async prepare(
    caseId: string,
    caseVersion: string,
    options?: {
      wait?: boolean
      countAssociatedProjects?: (caseId: string, caseVersion: string) => number
    },
  ): Promise<CasePackageActionData | null> {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null
    if (def.isSynthetic) {
      return this.buildActionResult(
        "prepare",
        false,
        def,
        undefined,
        undefined,
        options?.countAssociatedProjects,
      )
    }

    const { task, accepted } = await this.runSerialized(def.key, async () => {
      const state = this.states.get(def.key)!
      if (state.cacheStatus === "ready" && this.isPublishedAvailable(def)) {
        return { task: null as ActiveTask | null, accepted: false }
      }
      const started = await this.startOrJoinDownloadLocked(def, {
        clean: false,
      })
      return { task: started, accepted: true }
    })

    if (options?.wait && task) {
      await task.promise
    }

    return this.buildActionResult(
      "prepare",
      accepted,
      def,
      undefined,
      undefined,
      options?.countAssociatedProjects,
    )
  }

  async pause(
    caseId: string,
    caseVersion: string,
    options?: {
      countAssociatedProjects?: (caseId: string, caseVersion: string) => number
    },
  ): Promise<CasePackageActionData | null> {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null
    if (def.isSynthetic) {
      return this.buildActionResult(
        "pause",
        false,
        def,
        undefined,
        undefined,
        options?.countAssociatedProjects,
      )
    }

    return this.runSerialized(def.key, async () => {
      const active = this.activeTasks.get(def.key)
      if (active) {
        active.controller.abort()
        await active.promise
        return this.buildActionResult(
          "pause",
          true,
          def,
          undefined,
          undefined,
          options?.countAssociatedProjects,
        )
      }

      const state = this.states.get(def.key)!
      if (
        state.cacheStatus === "downloading" ||
        state.cacheStatus === "verifying"
      ) {
        state.cacheStatus = "paused"
        state.updatedAt = this.nowIso()
        await this.persistState()
        return this.buildActionResult(
          "pause",
          true,
          def,
          undefined,
          undefined,
          options?.countAssociatedProjects,
        )
      }

      return this.buildActionResult(
        "pause",
        state.cacheStatus === "paused",
        def,
        undefined,
        undefined,
        options?.countAssociatedProjects,
      )
    })
  }

  async retry(
    caseId: string,
    caseVersion: string,
    options?: {
      clean?: boolean
      wait?: boolean
      countAssociatedProjects?: (caseId: string, caseVersion: string) => number
    },
  ): Promise<CasePackageActionData | null> {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null
    if (def.isSynthetic) {
      return this.buildActionResult(
        "retry",
        false,
        def,
        undefined,
        undefined,
        options?.countAssociatedProjects,
      )
    }

    const clean = Boolean(options?.clean)
    const task = await this.runSerialized(def.key, async () => {
      if (clean) {
        const active = this.activeTasks.get(def.key)
        if (active) {
          active.controller.abort()
          await active.promise
        }
        await this.runPublishCritical(def.key, async () => {
          await this.cleanBrokenArtifacts(def)
        })
      }
      return this.startOrJoinDownloadLocked(def, { clean })
    })

    if (options?.wait) {
      await task.promise
    }

    return this.buildActionResult(
      "retry",
      true,
      def,
      undefined,
      undefined,
      options?.countAssociatedProjects,
    )
  }

  async verify(
    caseId: string,
    caseVersion: string,
    options?: {
      allowQuarantine?: boolean
      countAssociatedProjects?: (caseId: string, caseVersion: string) => number
    },
  ): Promise<CasePackageActionData | null> {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null
    if (def.isSynthetic) {
      return this.buildActionResult(
        "verify",
        true,
        def,
        [],
        undefined,
        options?.countAssociatedProjects,
      )
    }

    const allowQuarantine = options?.allowQuarantine ?? true
    const counter = options?.countAssociatedProjects

    return this.runSerialized(def.key, async () =>
      this.runPublishCritical(def.key, async () => {
        const state = this.states.get(def.key)!
        const active = this.activeTasks.get(def.key)
        if (active && !active.controller.signal.aborted) {
          return this.buildActionResult("verify", false, def, [], undefined, counter)
        }
        const publishedDir = this.publishedDirFor(def.caseId, def.caseVersion)

        if (existsSync(publishedDir)) {
          const result = this.verifyPackDirectory(publishedDir, def)
          if (result.ok) {
            if (allowQuarantine) {
              this.markReadyState(state, def, state.sourceKind, this.nowIso())
              await this.persistState()
            }
            return this.buildActionResult("verify", true, def, [], undefined, counter)
          }

          if (!allowQuarantine) {
            return this.buildActionResult(
              "verify",
              true,
              def,
              result.issues,
              this.buildReadOnlyCorruptDetail(
                def,
                state,
                result.issues,
                undefined,
                counter,
              ),
              counter,
            )
          }

          await this.quarantinePublishedDir(def.caseId, def.caseVersion)
          this.applyCorruptionState(state, def, result.issues)
          await this.persistState()
          return this.buildActionResult(
            "verify",
            true,
            def,
            result.issues,
            undefined,
            counter,
          )
        }

        const bundledCandidate =
          this.verifiedBundledDirs.get(def.key) ??
          this.resolveBundledPackCandidateDir(def)
        if (bundledCandidate && existsSync(bundledCandidate)) {
          const result = this.verifyPackDirectory(bundledCandidate, def)
          if (result.ok) {
            if (allowQuarantine) {
              this.markReadyState(
                state,
                def,
                "bundled-offline-pack",
                this.nowIso(),
              )
              this.verifiedBundledDirs.set(def.key, bundledCandidate)
            }
            return this.buildActionResult("verify", true, def, [], undefined, counter)
          }

          if (!allowQuarantine) {
            return this.buildActionResult(
              "verify",
              true,
              def,
              result.issues,
              this.buildReadOnlyCorruptDetail(
                def,
                state,
                result.issues,
                "bundled-offline-pack",
                counter,
              ),
              counter,
            )
          }

          this.verifiedBundledDirs.delete(def.key)
          state.sourceKind = "bundled-offline-pack"
          this.applyCorruptionState(state, def, result.issues)
          await this.persistState()
          return this.buildActionResult(
            "verify",
            true,
            def,
            result.issues,
            undefined,
            counter,
          )
        }

        // Neither publishedDir nor bundledCandidate exists on disk.
        // If state previously claimed "ready" and no download is active, surface MISSING_PACK_FILE!
        if (state.cacheStatus === "ready" && !active) {
          const missingIssue: CasePackageError = {
            code: "MISSING_PACK_FILE",
            message: "Published case package directory is missing from cache.",
            canRetry: true,
            occurredAt: this.nowIso(),
          }
          if (!allowQuarantine) {
            return this.buildActionResult(
              "verify",
              true,
              def,
              [missingIssue],
              this.buildReadOnlyCorruptDetail(
                def,
                state,
                [missingIssue],
                undefined,
                counter,
              ),
              counter,
            )
          }
          this.verifiedBundledDirs.delete(def.key)
          this.applyCorruptionState(state, def, [missingIssue])
          await this.persistState()
          return this.buildActionResult(
            "verify",
            true,
            def,
            [missingIssue],
            undefined,
            counter,
          )
        }

        return this.buildActionResult("verify", true, def, [], undefined, counter)
      }),
    )
  }

  async close(): Promise<void> {
    this.closed = true
    const pending: Promise<void>[] = []
    for (const task of this.activeTasks.values()) {
      task.controller.abort()
      pending.push(task.promise)
    }
    await Promise.allSettled(pending)
  }

  private async cleanBrokenArtifacts(
    def: ResolvedCasePackageDefinition,
  ): Promise<void> {
    const state = this.states.get(def.key)!

    const stagingVersionDir = this.stagingVersionDirFor(
      def.caseId,
      def.caseVersion,
    )
    if (existsSync(stagingVersionDir)) {
      rmSync(stagingVersionDir, { recursive: true, force: true })
    }

    const quarantineVersionDir = this.quarantineVersionDirFor(
      def.caseId,
      def.caseVersion,
    )
    if (existsSync(quarantineVersionDir)) {
      rmSync(quarantineVersionDir, { recursive: true, force: true })
    }

    const publishedDir = this.publishedDirFor(def.caseId, def.caseVersion)
    if (existsSync(publishedDir)) {
      rmSync(publishedDir, { recursive: true, force: true })
    }

    this.verifiedBundledDirs.delete(def.key)
    state.stagingAttemptDirName = null
    state.lastError = null
    state.cacheStatus = "not_cached"
    state.series.ct = makeInitialSeriesProgress(def, "ct", false, null)
    state.series.seg = makeInitialSeriesProgress(def, "seg", false, null)
    state.updatedAt = this.nowIso()
    this.reconcileLastKnownGoodForCase(def.caseId)
    await this.persistState()
  }

  private async startOrJoinDownloadLocked(
    def: ResolvedCasePackageDefinition,
    options: { clean: boolean },
  ): Promise<ActiveTask> {
    const existing = this.activeTasks.get(def.key)
    if (existing) {
      if (!existing.controller.signal.aborted) {
        return existing
      }
      // Never join an already-aborted task; wait for it to finish unwinding first
      await existing.promise
    }

    const state = this.states.get(def.key)!
    state.cacheStatus = "downloading"
    state.sourceKind = "remote-tcia-nbia"
    state.lastError = null
    state.updatedAt = this.nowIso()
    await this.persistState()

    const controller = new AbortController()
    const promise = this.runDownloadPipeline(
      def,
      controller,
      options,
    ).finally(() => {
      if (this.activeTasks.get(def.key)?.controller === controller) {
        this.activeTasks.delete(def.key)
      }
    })

    const task: ActiveTask = { controller, promise }
    this.activeTasks.set(def.key, task)
    return task
  }

  private async ensureStagingDir(
    def: ResolvedCasePackageDefinition,
    state: PersistedPackageVersionState,
    clean: boolean,
  ): Promise<string> {
    if (!clean) {
      const existing = this.resolveExistingStagingDir(def, state)
      if (existing) return existing
    }
    const attemptName = `${Date.now()}-${randomBytes(4).toString("hex")}`
    const stagingDir = join(
      this.stagingVersionDirFor(def.caseId, def.caseVersion),
      attemptName,
    )
    mkdirSync(stagingDir, { recursive: true })
    state.stagingAttemptDirName = attemptName
    state.updatedAt = this.nowIso()
    await this.persistState()
    return stagingDir
  }

  private isCurrentTask(
    key: string,
    controller: AbortController,
  ): boolean {
    const active = this.activeTasks.get(key)
    return !active || active.controller === controller
  }

  private async runDownloadPipeline(
    def: ResolvedCasePackageDefinition,
    controller: AbortController,
    options: { clean: boolean },
  ): Promise<void> {
    const signal = controller.signal
    const state = this.states.get(def.key)!
    let activeSeriesKey: CaseSeriesKey | null = null

    try {
      const stagingDir = await this.ensureStagingDir(def, state, options.clean)

      for (const seriesKey of ["ct", "seg"] as const) {
        activeSeriesKey = seriesKey
        if (signal.aborted || this.closed) {
          await this.markPaused(def, state, controller)
          return
        }

        if (!options.clean) {
          const checkpoint = this.verifySeriesCheckpoint(
            stagingDir,
            def,
            seriesKey,
          )
          if (checkpoint) {
            state.series[seriesKey] = makeInitialSeriesProgress(
              def,
              seriesKey,
              true,
              checkpoint.verifiedAt,
            )
            state.updatedAt = this.nowIso()
            await this.persistState()
            continue
          }
        }

        rmSync(join(stagingDir, seriesKey), { recursive: true, force: true })
        rmSync(join(stagingDir, `${seriesKey}.verified.json`), { force: true })

        state.series[seriesKey] = {
          ...makeInitialSeriesProgress(def, seriesKey, false, null),
          status: "downloading",
        }
        state.updatedAt = this.nowIso()
        await this.persistState()

        const seriesUid =
          seriesKey === "ct"
            ? def.ctSeriesInstanceUID
            : def.segSeriesInstanceUID
        const url = `${def.apiBaseUrl}/getImage?SeriesInstanceUID=${encodeURIComponent(seriesUid)}`

        const zipBuf = await this.streamDownloadZip(
          url,
          signal,
          def,
          state,
          seriesKey,
        )

        if (signal.aborted || this.closed) {
          await this.markPaused(def, state, controller)
          return
        }

        state.series[seriesKey].status = "verifying"
        state.updatedAt = this.nowIso()

        // Two-phase validated extraction: zero disk writes if archive fails validation
        const validatedFiles = extractAndValidateSeriesZip({
          zipBuf,
          stagingRoot: stagingDir,
          seriesKey,
          expectedEntries: seriesKey === "ct" ? def.ctFiles : def.segFiles,
        })
        for (const file of validatedFiles) {
          await writeFileAtomic(
            join(stagingDir, file.targetRelativePath),
            file.data,
          )
        }

        const verifyRes = this.verifySeriesFilesInDir(
          stagingDir,
          def,
          seriesKey,
        )
        if (!verifyRes.ok || !verifyRes.seriesSha256) {
          const firstIssue = verifyRes.issues[0]
          throw new CasePackageFailure(
            firstIssue?.code ?? "FILE_DIGEST_MISMATCH",
            firstIssue?.message ??
              `Series ${seriesKey} failed digest verification.`,
            {
              canRetry: true,
              relativePath: firstIssue?.relativePath ?? undefined,
              statusKind:
                firstIssue?.code === "FILE_DIGEST_MISMATCH"
                  ? "corrupt"
                  : "failed",
            },
          )
        }

        const verifiedAt = this.nowIso()
        const checkpointPayload: SeriesCheckpointFile = {
          schemaVersion: 1,
          caseId: def.caseId,
          caseVersion: def.caseVersion,
          manifestSha256: def.manifestSha256,
          seriesKey,
          verifiedAt,
          fileCount: verifyRes.verifiedFiles,
          totalBytes: verifyRes.verifiedBytes,
          seriesSha256: verifyRes.seriesSha256,
        }
        await writeFileAtomic(
          join(stagingDir, `${seriesKey}.verified.json`),
          `${JSON.stringify(checkpointPayload, null, 2)}\n`,
        )

        state.series[seriesKey] = makeInitialSeriesProgress(
          def,
          seriesKey,
          true,
          verifiedAt,
        )
        state.updatedAt = verifiedAt
        await this.persistState()
      }

      activeSeriesKey = null
      if (signal.aborted || this.closed) {
        await this.markPaused(def, state, controller)
        return
      }

      // Finalize metadata, delete transient checkpoints BEFORE verification & atomic publish swap
      state.cacheStatus = "verifying"
      state.updatedAt = this.nowIso()
      await this.persistState()

      const licenseBuf = Buffer.from(def.licenseNoticeText, "utf8")
      await writeFileAtomic(join(stagingDir, "LICENSE-NOTICE.md"), licenseBuf)

      const sceneBuf = Buffer.from(
        `${JSON.stringify(def.initialDisplayScene, null, 2)}\n`,
        "utf8",
      )
      await writeFileAtomic(
        join(stagingDir, "initial-display-scene.json"),
        sceneBuf,
      )

      const packManifest = {
        ...def.rawLockedManifestMeta,
        manifestSchemaVersion: 1,
        packId: def.caseId,
        packVersion: def.caseVersion,
        initialDisplayScene: def.initialDisplayScene,
        files: {
          counts: {
            ctFiles: def.counts.ctFiles,
            segFiles: def.counts.segFiles,
            totalDicomFiles: def.counts.totalFiles,
            totalCtByteLength: def.counts.ctBytes,
            totalSegByteLength: def.counts.segBytes,
            totalDicomByteLength: def.counts.totalBytes,
          },
          aggregateInventorySha256: def.aggregateInventorySha256,
          licenseNotice: {
            relativePath: "LICENSE-NOTICE.md",
            byteLength: licenseBuf.byteLength,
            sha256: sha256Buffer(licenseBuf),
          },
          initialDisplayScene: {
            relativePath: "initial-display-scene.json",
            byteLength: sceneBuf.byteLength,
            sha256: sha256Buffer(sceneBuf),
          },
          ct: def.ctFiles,
          seg: def.segFiles,
        },
      }
      await writeFileAtomic(
        join(stagingDir, "pack-manifest.json"),
        `${JSON.stringify(packManifest, null, 2)}\n`,
      )

      // Remove transient series checkpoint files BEFORE full verification & atomic publish
      rmSync(join(stagingDir, "ct.verified.json"), { force: true })
      rmSync(join(stagingDir, "seg.verified.json"), { force: true })

      const fullVerify = this.verifyPackDirectory(stagingDir, def)
      if (!fullVerify.ok) {
        const firstIssue = fullVerify.issues[0]
        throw new CasePackageFailure(
          firstIssue?.code ?? "FILE_DIGEST_MISMATCH",
          firstIssue?.message ??
            "Staged case package failed final verification.",
          {
            canRetry: true,
            relativePath: firstIssue?.relativePath ?? undefined,
            statusKind: "corrupt",
          },
        )
      }

      // Atomic publish swap serialized against verify()
      await this.runPublishCritical(def.key, async () => {
        if (signal.aborted || this.closed) {
          await this.markPaused(def, state, controller)
          return
        }

        const publishedDir = this.publishedDirFor(def.caseId, def.caseVersion)
        mkdirSync(dirname(publishedDir), { recursive: true })

        let backupDir: string | null = null
        if (existsSync(publishedDir)) {
          backupDir = join(
            dirname(publishedDir),
            `.${def.caseVersion}.bak-${Date.now()}-${randomBytes(4).toString("hex")}`,
          )
          await renameWithRetry(publishedDir, backupDir)
        }

        try {
          await renameWithRetry(stagingDir, publishedDir)
        } catch (renameErr) {
          if (backupDir && existsSync(backupDir) && !existsSync(publishedDir)) {
            try {
              await renameWithRetry(backupDir, publishedDir)
            } catch {
              // best-effort rollback
            }
          }
          throw renameErr
        }

        if (backupDir && existsSync(backupDir)) {
          rmSync(backupDir, { recursive: true, force: true })
        }

        const publishedAt = this.nowIso()
        state.stagingAttemptDirName = null
        this.markReadyState(state, def, "remote-tcia-nbia", publishedAt)
        await this.persistState()
      })
    } catch (err) {
      if (!this.isCurrentTask(def.key, controller)) {
        return
      }
      if (
        signal.aborted ||
        this.closed ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        await this.markPaused(def, state, controller)
        return
      }

      const ts = this.nowIso()
      let errorRecord: CasePackageError
      let statusKind: "failed" | "corrupt" = "failed"
      const fsCode = (err as NodeJS.ErrnoException)?.code

      if (
        err instanceof CasePackageFailure ||
        err instanceof CasePackageArchiveError
      ) {
        statusKind = err.statusKind
        const safeRel = toSafeRelativePath(err.relativePath)
        errorRecord = {
          code: err.code,
          message: sanitizePublicMessage(
            err.message,
            `Case package operation failed (${err.code}).`,
          ),
          canRetry: err.canRetry,
          ...(safeRel ? { relativePath: safeRel } : {}),
          occurredAt: ts,
        }
      } else if (typeof fsCode === "string" && STORAGE_FS_ERROR_CODES.has(fsCode)) {
        errorRecord = {
          code: "STORAGE_IO_ERROR",
          message: `Local cache storage I/O error (${fsCode}).`,
          canRetry: true,
          occurredAt: ts,
        }
      } else {
        const rawMsg = err instanceof Error ? err.message : String(err)
        errorRecord = {
          code: "NETWORK_ERROR",
          message: sanitizePublicMessage(
            rawMsg,
            "Failed to download case package from remote source.",
          ),
          canRetry: true,
          occurredAt: ts,
        }
      }

      if (
        activeSeriesKey &&
        state.series[activeSeriesKey].status !== "verified"
      ) {
        state.series[activeSeriesKey] = {
          ...makeInitialSeriesProgress(def, activeSeriesKey, false, null),
          status: statusKind === "corrupt" ? "corrupt" : "failed",
          error: errorRecord,
        }
      }
      state.cacheStatus = statusKind
      state.lastError = errorRecord
      state.updatedAt = ts
      await this.persistState()
    }
  }

  private async markPaused(
    def: ResolvedCasePackageDefinition,
    state: PersistedPackageVersionState,
    controller: AbortController,
  ): Promise<void> {
    if (!this.isCurrentTask(def.key, controller)) return
    const ts = this.nowIso()
    for (const seriesKey of ["ct", "seg"] as const) {
      if (state.series[seriesKey].status !== "verified") {
        state.series[seriesKey] = makeInitialSeriesProgress(
          def,
          seriesKey,
          false,
          null,
        )
      }
    }
    state.cacheStatus = "paused"
    state.lastError = null
    state.updatedAt = ts
    await this.persistState()
  }

  private async streamDownloadZip(
    url: string,
    signal: AbortSignal,
    def: ResolvedCasePackageDefinition,
    state: PersistedPackageVersionState,
    seriesKey: CaseSeriesKey,
  ): Promise<Buffer> {
    const timeoutController = new AbortController()
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    const resetReadTimeout = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      timeoutTimer = setTimeout(() => {
        timeoutController.abort()
      }, this.downloadTimeoutMs)
    }

    const combinedSignal = AbortSignal.any([signal, timeoutController.signal])
    resetReadTimeout()

    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          "User-Agent": "medical-spatial-case-package-manager/1.0",
        },
        signal: combinedSignal,
      })

      if (!response.ok) {
        throw new CasePackageFailure(
          "NETWORK_ERROR",
          `Remote case source returned HTTP ${response.status} for ${seriesKey} series.`,
          { canRetry: true },
        )
      }

      const expectedBytes =
        seriesKey === "ct" ? def.counts.ctBytes : def.counts.segBytes
      const maxZipBytes = Math.max(
        expectedBytes * 2 + 16 * 1024 * 1024,
        256 * 1024 * 1024,
      )

      const contentLengthHeader = response.headers.get("content-length")
      if (contentLengthHeader !== null) {
        const declaredLength = Number(contentLengthHeader)
        if (Number.isFinite(declaredLength) && declaredLength > maxZipBytes) {
          await response.body?.cancel().catch(() => {})
          throw new CasePackageFailure(
            "INVALID_ARCHIVE",
            "Remote archive Content-Length exceeds maximum allowed size.",
          )
        }
      }

      if (!response.body) {
        const arrayBuf = await response.arrayBuffer()
        if (arrayBuf.byteLength > maxZipBytes) {
          throw new CasePackageFailure(
            "INVALID_ARCHIVE",
            "Downloaded ZIP payload exceeds maximum allowed size.",
          )
        }
        const buf = Buffer.from(arrayBuf)
        state.series[seriesKey].downloadedBytes = Math.min(
          expectedBytes,
          buf.byteLength,
        )
        return buf
      }

      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let receivedBytes = 0
      try {
        while (true) {
          if (signal.aborted || this.closed) {
            await reader.cancel().catch(() => {})
            const abortErr = new Error("Download aborted")
            abortErr.name = "AbortError"
            throw abortErr
          }
          if (timeoutController.signal.aborted) {
            await reader.cancel().catch(() => {})
            throw new CasePackageFailure(
              "NETWORK_ERROR",
              `Timed out while downloading ${seriesKey} series from remote source.`,
              { canRetry: true },
            )
          }
          resetReadTimeout()
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          receivedBytes += value.byteLength
          if (receivedBytes > maxZipBytes) {
            await reader.cancel().catch(() => {})
            throw new CasePackageFailure(
              "INVALID_ARCHIVE",
              "Downloaded ZIP payload exceeds maximum allowed size.",
            )
          }
          chunks.push(value)
          state.series[seriesKey].downloadedBytes = Math.min(
            expectedBytes,
            receivedBytes,
          )
          state.updatedAt = this.nowIso()
        }
      } finally {
        reader.releaseLock()
      }

      return Buffer.concat(chunks)
    } catch (err) {
      if (timeoutController.signal.aborted && !signal.aborted && !this.closed) {
        throw new CasePackageFailure(
          "NETWORK_ERROR",
          `Timed out while downloading ${seriesKey} series from remote source.`,
          { canRetry: true },
        )
      }
      throw err
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
    }
  }
}

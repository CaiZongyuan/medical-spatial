import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { crc32, deflateSync, inflateRawSync } from "node:zlib"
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
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"

export const DEFAULT_CLINICAL_CASE_ID = "default-case-crlm-ct-1005" as const
export const DEFAULT_CLINICAL_CASE_VERSION = "1.0.0" as const
export const SYNTHETIC_FALLBACK_CASE_ID = "synthetic-liver-phantom" as const
export const SYNTHETIC_FALLBACK_CASE_VERSION = "1.0.0" as const

const DEFAULT_TCIA_API_BASE_URL =
  "https://services.cancerimagingarchive.net/nbia-api/services/v1"
const DICOM_UID_RE = /^[0-9]+(?:\.[0-9]+)*$/
const FOUR_BYTE_LENGTH_VRS = new Set([
  "OB",
  "OD",
  "OF",
  "OL",
  "OW",
  "SQ",
  "UC",
  "UN",
  "UR",
  "UT",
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
    super(sanitizePublicMessage(message, `Case package operation failed (${code}).`))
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

function normalizeRelativePath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "")
}

function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0")) return false
  if (relPath.startsWith("/") || relPath.startsWith("\\")) return false
  if (/^[A-Za-z]:/.test(relPath)) return false
  const parts = relPath.split(/[\\/]+/)
  if (parts.some((p) => p === "..")) return false
  return true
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

function computeFileDigest(filePath: string): {
  byteLength: number
  sha256: string
} {
  const buf = readFileSync(filePath)
  return {
    byteLength: buf.byteLength,
    sha256: sha256Buffer(buf),
  }
}

function renameSyncWithRetry(src: string, dest: string): void {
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
      // Brief synchronous spin for transient Windows rename locks
      const until = Date.now() + 20 * (attempt + 1)
      while (Date.now() < until) {
        // wait
      }
    }
  }
  throw lastErr
}

function writeFileAtomic(filePath: string, data: Buffer | string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`
  try {
    writeFileSync(tmpPath, data)
    renameSyncWithRetry(tmpPath, filePath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

function listFilesRelative(baseDir: string, subDirName: string): string[] {
  const fullSub = join(baseDir, subDirName)
  if (!existsSync(fullSub)) return []
  const results: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        results.push(normalizeRelativePath(relative(baseDir, full)))
      }
    }
  }
  walk(fullSub)
  return results.sort()
}

function hasNestedLocalPath(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((v) => hasNestedLocalPath(v))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((v) => hasNestedLocalPath(v))
  }
  return false
}

function parseZipEntries(
  zipBuf: Buffer,
  maxTotalUncompressedBytes: number,
): Array<{ name: string; isDir: boolean; data: Buffer }> {
  if (zipBuf.byteLength < 22) {
    throw new CasePackageFailure(
      "INVALID_ARCHIVE",
      "Downloaded series payload is not a valid ZIP archive.",
    )
  }

  // Locate End of Central Directory (EOCD) scanning backward
  const minOffset = Math.max(0, zipBuf.byteLength - 65_557)
  let eocdOffset = -1
  for (let i = zipBuf.byteLength - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === zipBuf.byteLength) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset === -1) {
    throw new CasePackageFailure(
      "INVALID_ARCHIVE",
      "ZIP archive is missing a valid End of Central Directory record.",
    )
  }

  let totalEntries = zipBuf.readUInt16LE(eocdOffset + 10)
  let cdSize = zipBuf.readUInt32LE(eocdOffset + 12)
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)

  // Support ZIP64 EOCD if sentinel values are present
  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    const locOffset = eocdOffset - 20
    if (locOffset >= 0 && zipBuf.readUInt32LE(locOffset) === 0x07064b50) {
      const zip64EocdOffset = Number(zipBuf.readBigUInt64LE(locOffset + 8))
      if (
        zip64EocdOffset >= 0 &&
        zip64EocdOffset + 56 <= zipBuf.byteLength &&
        zipBuf.readUInt32LE(zip64EocdOffset) === 0x06064b50
      ) {
        totalEntries = Number(zipBuf.readBigUInt64LE(zip64EocdOffset + 32))
        cdSize = Number(zipBuf.readBigUInt64LE(zip64EocdOffset + 40))
        cdOffset = Number(zipBuf.readBigUInt64LE(zip64EocdOffset + 48))
      }
    }
  }

  if (cdOffset < 0 || cdOffset + cdSize > zipBuf.byteLength) {
    throw new CasePackageFailure(
      "INVALID_ARCHIVE",
      "ZIP central directory bounds exceed archive size.",
    )
  }

  const entries: Array<{ name: string; isDir: boolean; data: Buffer }> = []
  let cursor = cdOffset
  let totalUncompressed = 0

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (
      cursor + 46 > zipBuf.byteLength ||
      zipBuf.readUInt32LE(cursor) !== 0x02014b50
    ) {
      throw new CasePackageFailure(
        "INVALID_ARCHIVE",
        "Corrupted ZIP central directory entry header.",
      )
    }

    const method = zipBuf.readUInt16LE(cursor + 10)
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16)
    let compressedSize = zipBuf.readUInt32LE(cursor + 20)
    let uncompressedSize = zipBuf.readUInt32LE(cursor + 24)
    const nameLen = zipBuf.readUInt16LE(cursor + 28)
    const extraLen = zipBuf.readUInt16LE(cursor + 30)
    const commentLen = zipBuf.readUInt16LE(cursor + 32)
    let localHeaderOffset = zipBuf.readUInt32LE(cursor + 42)

    const nameStart = cursor + 46
    const extraStart = nameStart + nameLen
    const nextCursor = extraStart + extraLen + commentLen
    if (nextCursor > zipBuf.byteLength) {
      throw new CasePackageFailure(
        "INVALID_ARCHIVE",
        "ZIP central directory entry extends past end of archive.",
      )
    }

    const name = zipBuf.subarray(nameStart, extraStart).toString("utf8")

    // Check ZIP64 extra field (0x0001) if needed
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let ex = extraStart
      const exEnd = extraStart + extraLen
      while (ex + 4 <= exEnd) {
        const headerId = zipBuf.readUInt16LE(ex)
        const dataSize = zipBuf.readUInt16LE(ex + 2)
        ex += 4
        if (headerId === 0x0001 && ex + dataSize <= exEnd) {
          let fieldPos = ex
          if (uncompressedSize === 0xffffffff && fieldPos + 8 <= ex + dataSize) {
            uncompressedSize = Number(zipBuf.readBigUInt64LE(fieldPos))
            fieldPos += 8
          }
          if (compressedSize === 0xffffffff && fieldPos + 8 <= ex + dataSize) {
            compressedSize = Number(zipBuf.readBigUInt64LE(fieldPos))
            fieldPos += 8
          }
          if (localHeaderOffset === 0xffffffff && fieldPos + 8 <= ex + dataSize) {
            localHeaderOffset = Number(zipBuf.readBigUInt64LE(fieldPos))
          }
          break
        }
        ex += dataSize
      }
    }

    cursor = nextCursor

    const isDir = name.endsWith("/")
    if (isDir) {
      entries.push({ name, isDir: true, data: Buffer.alloc(0) })
      continue
    }

    totalUncompressed += uncompressedSize
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw new CasePackageFailure(
        "INVALID_ARCHIVE",
        "ZIP archive uncompressed payload exceeds safety limit.",
      )
    }

    if (
      localHeaderOffset + 30 > zipBuf.byteLength ||
      zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new CasePackageFailure(
        "INVALID_ARCHIVE",
        "ZIP local file header is missing or invalid.",
      )
    }

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > zipBuf.byteLength) {
      throw new CasePackageFailure(
        "INVALID_ARCHIVE",
        "ZIP entry compressed data extends past end of archive.",
      )
    }

    const compressedSlice = zipBuf.subarray(dataStart, dataEnd)
    let rawData: Buffer
    if (method === 0) {
      rawData = Buffer.from(compressedSlice)
    } else if (method === 8) {
      try {
        rawData = inflateRawSync(compressedSlice)
      } catch {
        throw new CasePackageFailure(
          "INVALID_ARCHIVE",
          "Failed to decompress DEFLATE entry in ZIP archive.",
        )
      }
    } else {
      throw new CasePackageFailure(
        "INVALID_ARCHIVE",
        `Unsupported ZIP compression method (${method}).`,
      )
    }

    if (rawData.byteLength !== uncompressedSize) {
      throw new CasePackageFailure(
        "INVALID_ARCHIVE",
        "ZIP entry uncompressed size mismatch.",
      )
    }
    const actualCrc = crc32(rawData) >>> 0
    if (actualCrc !== expectedCrc) {
      throw new CasePackageFailure(
        "INVALID_ARCHIVE",
        "ZIP entry CRC-32 checksum mismatch.",
      )
    }

    entries.push({ name, isDir: false, data: rawData })
  }

  return entries
}

function extractDicomSopInstanceUid(raw: Buffer): string | null {
  if (
    raw.byteLength < 136 ||
    raw.subarray(128, 132).toString("ascii") !== "DICM"
  ) {
    return null
  }

  let offset = 132
  let mediaStorageUid: string | null = null
  const limit = Math.min(raw.byteLength, 256 * 1024)

  while (offset + 8 <= limit) {
    const group = raw.readUInt16LE(offset)
    const element = raw.readUInt16LE(offset + 2)
    // Stop before pixel data
    if (group === 0x7fe0 && element === 0x0010) {
      break
    }

    const vr0 = raw[offset + 4]!
    const vr1 = raw[offset + 5]!
    const isAsciiUpper =
      vr0 >= 0x41 && vr0 <= 0x5a && vr1 >= 0x41 && vr1 <= 0x5a
    if (!isAsciiUpper) {
      break
    }

    const vr = String.fromCharCode(vr0, vr1)
    let valueLen: number
    let valueStart: number
    if (FOUR_BYTE_LENGTH_VRS.has(vr)) {
      if (offset + 12 > limit) break
      valueLen = raw.readUInt32LE(offset + 8)
      valueStart = offset + 12
    } else {
      valueLen = raw.readUInt16LE(offset + 6)
      valueStart = offset + 8
    }

    if (valueLen === 0xffffffff) {
      // Undefined-length sequence/item: stop scanning once past meta header
      break
    }

    const valueEnd = valueStart + valueLen
    if (valueEnd > raw.byteLength) {
      break
    }

    if (group === 0x0002 && element === 0x0003) {
      const candidate = raw
        .subarray(valueStart, valueEnd)
        .toString("ascii")
        .replace(/[\0\s]+$/g, "")
        .trim()
      if (DICOM_UID_RE.test(candidate)) {
        mediaStorageUid = candidate
      }
    } else if (group === 0x0008 && element === 0x0018) {
      const candidate = raw
        .subarray(valueStart, valueEnd)
        .toString("ascii")
        .replace(/[\0\s]+$/g, "")
        .trim()
      if (DICOM_UID_RE.test(candidate)) {
        return candidate
      }
    }

    offset = valueEnd
  }

  return mediaStorageUid
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii")
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.byteLength, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput) >>> 0, 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function generateDeterministicPreviewPng(
  caseId: string,
  caseVersion: string,
  isSynthetic: boolean,
): Buffer {
  const width = 160
  const height = 120
  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  const seed = createHash("sha256")
    .update(`${caseId}@${caseVersion}`)
    .digest()
  const accentShift = (seed[0]! % 24) - 12

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0 // PNG filter type 0 (None)
    const ny = (y - height / 2) / (height / 2)

    for (let x = 0; x < width; x += 1) {
      const nx = (x - width / 2) / (width / 2)
      let r = 15
      let g = 18
      let b = 24

      if (isSynthetic) {
        // Stylized synthetic phantom: calibrated dark background + grid + concentric organs
        const onGrid = x % 20 === 0 || y % 20 === 0
        if (onGrid) {
          r = 26
          g = 34
          b = 46
        }
        const bodyDist = (nx * nx) / 0.64 + (ny * ny) / 0.56
        if (bodyDist <= 1.0) {
          r = 46
          g = 58
          b = 72
        }
        const liverDist =
          ((nx + 0.14) * (nx + 0.14)) / 0.22 +
          ((ny + 0.04) * (ny + 0.04)) / 0.18
        if (liverDist <= 1.0) {
          r = 62
          g = 118 + accentShift
          b = 114
        }
        const lesionDist =
          ((nx + 0.24) * (nx + 0.24)) / 0.025 +
          ((ny - 0.08) * (ny - 0.08)) / 0.025
        if (lesionDist <= 1.0) {
          r = 224
          g = 178
          b = 58
        }
      } else {
        // Stylized axial CT liver silhouette + 5-segment accents (CRLM-CT-1005)
        const torsoDist = (nx * nx) / 0.72 + (ny * ny) / 0.58
        if (torsoDist <= 1.0) {
          const intensity = Math.round(
            38 + 30 * Math.max(0, 1 - torsoDist),
          )
          r = intensity
          g = intensity + 2
          b = intensity + 6
        }
        // Liver lobe (left side of axial image = patient right)
        const liverDist =
          ((nx + 0.24) * (nx + 0.24)) / 0.22 +
          ((ny + 0.06) * (ny + 0.06)) / 0.2
        if (liverDist <= 1.0) {
          r = 152 + accentShift
          g = 78
          b = 64
        }
        // Remnant lobe
        const remnantDist =
          ((nx + 0.04) * (nx + 0.04)) / 0.09 +
          ((ny + 0.1) * (ny + 0.1)) / 0.1
        if (remnantDist <= 1.0) {
          r = 56
          g = 136
          b = 128
        }
        // Hepatic & portal vessels
        const vesselDist =
          ((nx + 0.12) * (nx + 0.12)) / 0.008 +
          ((ny + 0.02) * (ny + 0.02)) / 0.014
        if (vesselDist <= 1.0) {
          r = 72
          g = 132
          b = 216
        }
        // Tumor_1 highlight
        const tumorDist =
          ((nx + 0.34) * (nx + 0.34)) / 0.022 +
          ((ny - 0.06) * (ny - 0.06)) / 0.022
        if (tumorDist <= 1.0) {
          r = 236
          g = 198
          b = 52
        }
      }

      const px = rowStart + 1 + x * 3
      raw[px] = Math.max(0, Math.min(255, r))
      raw[px + 1] = Math.max(0, Math.min(255, g))
      raw[px + 2] = Math.max(0, Math.min(255, b))
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB color type
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  const idat = deflateSync(raw)
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ])

  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ])
}

function findFixturesRoot(): string {
  const candidates = [
    resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "fixtures"),
    resolve(process.cwd(), "fixtures"),
    resolve(process.cwd(), "..", "..", "fixtures"),
  ]
  for (const cand of candidates) {
    if (
      existsSync(join(cand, "default-case-crlm-ct-1005", "manifest.json"))
    ) {
      return cand
    }
  }
  throw new Error("Authoritative fixtures/default-case-crlm-ct-1005/manifest.json not found.")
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
    const weighted = verifiedBytes + Math.max(0, downloadedBytes - verifiedBytes) * 0.5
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

  private readonly definitions = new Map<string, ResolvedCasePackageDefinition>()
  private readonly definitionOrder: string[] = []
  private readonly states = new Map<string, PersistedPackageVersionState>()
  private readonly lastKnownGoodByCaseId = new Map<string, string | null>()
  private readonly verifiedBundledDirs = new Map<string, string>()
  private readonly activeTasks = new Map<string, ActiveTask>()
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

  private nowIso(): string {
    return this.now().toISOString()
  }

  private stateFilePath(): string {
    return join(this.caseCacheDir, "state.json")
  }

  private publishedDirFor(caseId: string, caseVersion: string): string {
    return join(this.caseCacheDir, "published", caseId, caseVersion)
  }

  private stagingCaseDirFor(caseId: string): string {
    return join(this.caseCacheDir, "staging", caseId)
  }

  private quarantineCaseDirFor(caseId: string): string {
    return join(this.caseCacheDir, "quarantine", caseId)
  }

  private resolveBundledPackCandidateDir(
    def: ResolvedCasePackageDefinition,
  ): string | null {
    if (!this.bundledCasePacksDir || !existsSync(this.bundledCasePacksDir)) {
      return null
    }
    const candidates = [
      join(this.bundledCasePacksDir, def.caseId, def.caseVersion),
      join(this.bundledCasePacksDir, def.caseId),
      this.bundledCasePacksDir,
    ]
    for (const cand of candidates) {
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
        // Still return candidate if path matches explicit <caseId>/<version> layout so corruption is surfaced!
        if (cand === join(this.bundledCasePacksDir, def.caseId, def.caseVersion)) {
          return cand
        }
      }
    }
    return null
  }

  private loadPersistedState(): PersistedStateFile | null {
    const path = this.stateFilePath()
    if (!existsSync(path)) return null
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as PersistedStateFile
      if (parsed && parsed.schemaVersion === 1 && typeof parsed.packages === "object") {
        return parsed
      }
      return null
    } catch {
      return null
    }
  }

  private persistState(): void {
    const payload: PersistedStateFile = {
      schemaVersion: 1,
      lastKnownGoodByCaseId: Object.fromEntries(
        this.lastKnownGoodByCaseId.entries(),
      ),
      packages: Object.fromEntries(this.states.entries()),
    }
    writeFileAtomic(
      this.stateFilePath(),
      `${JSON.stringify(payload, null, 2)}\n`,
    )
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
          this.quarantinePublishedDir(def.caseId, def.caseVersion)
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

      // Check resumable staging checkpoints persisted across restarts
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
          state.cacheStatus = anySeriesVerified || prior.cacheStatus === "paused"
            ? "paused"
            : "not_cached"
          state.lastError = null
        } else if (
          prior.cacheStatus === "failed" ||
          prior.cacheStatus === "corrupt"
        ) {
          state.cacheStatus = prior.cacheStatus
        }
      }

      this.states.set(key, state)
    }

    // Reconcile lastKnownGoodByCaseId if a previously recorded version was quarantined on boot
    for (const caseId of new Set(
      [...this.definitions.values()].map((d) => d.caseId),
    )) {
      this.reconcileLastKnownGoodForCase(caseId)
    }

    if (stateDirty) {
      this.persistState()
    }
  }

  private reconcileLastKnownGoodForCase(
    caseId: string,
    corruptedVersion?: string,
  ): void {
    const current = this.lastKnownGoodByCaseId.get(caseId) ?? null
    if (corruptedVersion && current === corruptedVersion) {
      // Prefer any other currently valid/published version of this caseId
      const otherReady = [...this.definitions.values()]
        .filter(
          (d) =>
            d.caseId === caseId &&
            d.caseVersion !== corruptedVersion &&
            this.states.get(d.key)?.cacheStatus === "ready" &&
            this.isPublishedAvailable(d),
        )
        .map((d) => d.caseVersion)
        .sort()
      if (otherReady.length > 0) {
        this.lastKnownGoodByCaseId.set(
          caseId,
          otherReady[otherReady.length - 1]!,
        )
      }
      // Otherwise preserve current as the historical last known good version
    }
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
    this.reconcileLastKnownGoodForCase(def.caseId, def.caseVersion)
  }

  private quarantinePublishedDir(caseId: string, caseVersion: string): void {
    const publishedDir = this.publishedDirFor(caseId, caseVersion)
    if (!existsSync(publishedDir)) return
    const quarantineParent = this.quarantineCaseDirFor(caseId)
    mkdirSync(quarantineParent, { recursive: true })
    const stamp = `${Date.now()}-${randomBytes(4).toString("hex")}`
    const target = join(quarantineParent, `${caseVersion}-${stamp}`)
    renameSyncWithRetry(publishedDir, target)
  }

  private resolveExistingStagingDir(
    def: ResolvedCasePackageDefinition,
    state: PersistedPackageVersionState,
  ): string | null {
    if (!state.stagingAttemptDirName) return null
    if (!isSafeRelativePath(state.stagingAttemptDirName)) return null
    const stagingCaseRoot = resolve(this.stagingCaseDirFor(def.caseId))
    const candidate = resolve(stagingCaseRoot, state.stagingAttemptDirName)
    const rel = relative(stagingCaseRoot, candidate)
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
    this.lastKnownGoodByCaseId.set(def.caseId, def.caseVersion)
  }

  private buildActionResult(
    action: CasePackageActionKind,
    accepted: boolean,
    def: ResolvedCasePackageDefinition,
    verificationIssues?: CasePackageError[],
  ): CasePackageActionData {
    return {
      schemaVersion: SCHEMA_VERSION,
      action,
      accepted,
      casePackage: this.buildDetail(def),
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
      if (!existsSync(filePath)) {
        issues.push({
          code: "MISSING_PACK_FILE",
          message: `Missing required DICOM file: ${rel}.`,
          canRetry: true,
          relativePath: rel,
          occurredAt: ts,
        })
        continue
      }
      const digest = computeFileDigest(filePath)
      actualEntries.push({
        relativePath: rel,
        byteLength: digest.byteLength,
        sha256: digest.sha256,
      })
      if (
        digest.byteLength !== entry.byteLength ||
        digest.sha256 !== entry.sha256
      ) {
        issues.push({
          code: "FILE_DIGEST_MISMATCH",
          message: `Integrity mismatch detected for ${rel}.`,
          canRetry: true,
          relativePath: rel,
          occurredAt: ts,
        })
        continue
      }
      verifiedFiles += 1
      verifiedBytes += digest.byteLength
    }

    const actualRelFiles = listFilesRelative(baseDir, seriesKey)
    for (const actualRel of actualRelFiles) {
      if (!expectedRelSet.has(actualRel)) {
        issues.push({
          code: "UNEXPECTED_PACK_FILE",
          message: `Unexpected untracked file found in ${seriesKey} series: ${actualRel}.`,
          canRetry: true,
          relativePath: actualRel,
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
    if (!existsSync(checkpointPath)) return null
    let checkpoint: SeriesCheckpointFile
    try {
      checkpoint = JSON.parse(
        readFileSync(checkpointPath, "utf8"),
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

    // 1. pack-manifest.json
    const packManifestPath = join(packDir, "pack-manifest.json")
    let packManifest: Record<string, unknown> | null = null
    if (!existsSync(packManifestPath)) {
      issues.push({
        code: "MISSING_PACK_FILE",
        message: "Missing required pack-manifest.json.",
        canRetry: true,
        relativePath: "pack-manifest.json",
        occurredAt: ts,
      })
    } else {
      try {
        packManifest = JSON.parse(
          readFileSync(packManifestPath, "utf8"),
        ) as Record<string, unknown>
        if (
          packManifest.manifestSchemaVersion !== 1 ||
          packManifest.packId !== def.caseId ||
          packManifest.packVersion !== def.caseVersion
        ) {
          issues.push({
            code: "PACK_VERSION_MISMATCH",
            message: "Pack manifest identity or version does not match locked case definition.",
            canRetry: true,
            relativePath: "pack-manifest.json",
            occurredAt: ts,
          })
        }
        if (hasNestedLocalPath(packManifest)) {
          issues.push({
            code: "INVALID_MANIFEST",
            message: "pack-manifest.json contains a disallowed local filesystem path.",
            canRetry: true,
            relativePath: "pack-manifest.json",
            occurredAt: ts,
          })
        }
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
    if (!existsSync(licensePath)) {
      issues.push({
        code: "MISSING_PACK_FILE",
        message: "Missing required LICENSE-NOTICE.md.",
        canRetry: true,
        relativePath: "LICENSE-NOTICE.md",
        occurredAt: ts,
      })
    } else {
      const digest = computeFileDigest(licensePath)
      if (
        digest.byteLength !== def.licenseNoticeByteLength ||
        digest.sha256 !== def.licenseNoticeSha256
      ) {
        issues.push({
          code: "FILE_DIGEST_MISMATCH",
          message: "LICENSE-NOTICE.md digest does not match locked manifest.",
          canRetry: true,
          relativePath: "LICENSE-NOTICE.md",
          occurredAt: ts,
        })
      }
    }

    // 3. initial-display-scene.json
    const scenePath = join(packDir, "initial-display-scene.json")
    if (!existsSync(scenePath)) {
      issues.push({
        code: "MISSING_PACK_FILE",
        message: "Missing required initial-display-scene.json.",
        canRetry: true,
        relativePath: "initial-display-scene.json",
        occurredAt: ts,
      })
    } else {
      const sceneDigest = computeFileDigest(scenePath)
      const manifestFiles = (packManifest?.files ?? null) as {
        initialDisplayScene?: { byteLength?: number; sha256?: string }
        aggregateInventorySha256?: string
      } | null
      if (
        manifestFiles?.initialDisplayScene &&
        (sceneDigest.byteLength !==
          manifestFiles.initialDisplayScene.byteLength ||
          sceneDigest.sha256 !== manifestFiles.initialDisplayScene.sha256)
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
        const parsedScene = JSON.parse(readFileSync(scenePath, "utf8"))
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

    // 5. Aggregate inventory SHA-256 computed from actual on-disk file digests
    if (
      def.aggregateInventorySha256 &&
      ctCheck.ok &&
      segCheck.ok
    ) {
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
  ): CasePackageSummary {
    const state = this.states.get(def.key) ?? this.makeDefaultState(def)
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
      lastKnownGoodVersion:
        this.lastKnownGoodByCaseId.get(def.caseId) ?? null,
      progress: buildProgress(def, state),
      lastError: state.lastError,
      associatedProjectCount: this.countAssociatedProjects(
        def.caseId,
        def.caseVersion,
      ),
    })
  }

  private buildDetail(def: ResolvedCasePackageDefinition): CasePackageDetail {
    return CasePackageDetailSchema.parse({
      ...this.buildSummary(def),
      initialDisplayScene: def.initialDisplayScene,
      licenseNoticeText: def.licenseNoticeText,
      publishedAvailable: this.isPublishedAvailable(def),
    })
  }

  list(): CasePackageListData {
    const items = this.definitionOrder.map((key) =>
      this.buildSummary(this.definitions.get(key)!),
    )
    return {
      schemaVersion: SCHEMA_VERSION,
      items,
      totalCount: items.length,
    }
  }

  get(caseId: string, caseVersion: string): CasePackageDetail | null {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null
    return this.buildDetail(def)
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
    options?: { wait?: boolean },
  ): Promise<CasePackageActionData | null> {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null

    if (def.isSynthetic) {
      return this.buildActionResult("prepare", false, def)
    }

    const state = this.states.get(def.key)!
    if (state.cacheStatus === "ready" && this.isPublishedAvailable(def)) {
      return this.buildActionResult("prepare", false, def)
    }

    const task = this.startOrJoinDownload(def, { clean: false })
    if (options?.wait) {
      await task.promise
    }

    return this.buildActionResult("prepare", true, def)
  }

  async pause(
    caseId: string,
    caseVersion: string,
  ): Promise<CasePackageActionData | null> {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null

    if (def.isSynthetic) {
      return this.buildActionResult("pause", false, def)
    }

    const active = this.activeTasks.get(def.key)
    if (active) {
      active.controller.abort()
      await active.promise
      return this.buildActionResult("pause", true, def)
    }

    const state = this.states.get(def.key)!
    if (state.cacheStatus === "downloading" || state.cacheStatus === "verifying") {
      state.cacheStatus = "paused"
      state.updatedAt = this.nowIso()
      this.persistState()
      return this.buildActionResult("pause", true, def)
    }

    return this.buildActionResult("pause", state.cacheStatus === "paused", def)
  }

  async retry(
    caseId: string,
    caseVersion: string,
    options?: { clean?: boolean; wait?: boolean },
  ): Promise<CasePackageActionData | null> {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null

    if (def.isSynthetic) {
      return this.buildActionResult("retry", false, def)
    }

    const clean = Boolean(options?.clean)
    if (clean) {
      const active = this.activeTasks.get(def.key)
      if (active) {
        active.controller.abort()
        await active.promise
      }
      this.cleanBrokenArtifacts(def)
    }

    const task = this.startOrJoinDownload(def, { clean })
    if (options?.wait) {
      await task.promise
    }

    return this.buildActionResult("retry", true, def)
  }

  async verify(
    caseId: string,
    caseVersion: string,
  ): Promise<CasePackageActionData | null> {
    const def = this.getRequiredDefinition(caseId, caseVersion)
    if (!def) return null

    if (def.isSynthetic) {
      return this.buildActionResult("verify", true, def, [])
    }

    const state = this.states.get(def.key)!
    const publishedDir = this.publishedDirFor(def.caseId, def.caseVersion)

    if (existsSync(publishedDir)) {
      const result = this.verifyPackDirectory(publishedDir, def)
      if (result.ok) {
        this.markReadyState(state, def, state.sourceKind, this.nowIso())
        this.persistState()
        return this.buildActionResult("verify", true, def, [])
      }

      this.quarantinePublishedDir(def.caseId, def.caseVersion)
      this.applyCorruptionState(state, def, result.issues)
      this.persistState()
      return this.buildActionResult("verify", true, def, result.issues)
    }

    const bundledCandidate =
      this.verifiedBundledDirs.get(def.key) ??
      this.resolveBundledPackCandidateDir(def)
    if (bundledCandidate && existsSync(bundledCandidate)) {
      const result = this.verifyPackDirectory(bundledCandidate, def)
      if (result.ok) {
        this.markReadyState(state, def, "bundled-offline-pack", this.nowIso())
        this.verifiedBundledDirs.set(def.key, bundledCandidate)
        return this.buildActionResult("verify", true, def, [])
      }

      this.verifiedBundledDirs.delete(def.key)
      state.sourceKind = "bundled-offline-pack"
      this.applyCorruptionState(state, def, result.issues)
      this.persistState()
      return this.buildActionResult("verify", true, def, result.issues)
    }

    return this.buildActionResult("verify", true, def, [])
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

  private cleanBrokenArtifacts(def: ResolvedCasePackageDefinition): void {
    const state = this.states.get(def.key)!
    const prefix = `${def.caseVersion}-`

    const stagingCaseDir = this.stagingCaseDirFor(def.caseId)
    if (existsSync(stagingCaseDir)) {
      for (const entry of readdirSync(stagingCaseDir)) {
        if (entry.startsWith(prefix)) {
          rmSync(join(stagingCaseDir, entry), { recursive: true, force: true })
        }
      }
    }

    const quarantineCaseDir = this.quarantineCaseDirFor(def.caseId)
    if (existsSync(quarantineCaseDir)) {
      for (const entry of readdirSync(quarantineCaseDir)) {
        if (entry.startsWith(prefix)) {
          rmSync(join(quarantineCaseDir, entry), {
            recursive: true,
            force: true,
          })
        }
      }
    }

    const publishedDir = this.publishedDirFor(def.caseId, def.caseVersion)
    if (existsSync(publishedDir)) {
      rmSync(publishedDir, { recursive: true, force: true })
    }

    state.stagingAttemptDirName = null
    state.lastError = null
    state.cacheStatus = "not_cached"
    state.series.ct = makeInitialSeriesProgress(def, "ct", false, null)
    state.series.seg = makeInitialSeriesProgress(def, "seg", false, null)
    state.updatedAt = this.nowIso()
    this.persistState()
  }

  private startOrJoinDownload(
    def: ResolvedCasePackageDefinition,
    options: { clean: boolean },
  ): ActiveTask {
    const existing = this.activeTasks.get(def.key)
    if (existing) return existing

    const state = this.states.get(def.key)!
    state.cacheStatus = "downloading"
    state.sourceKind = "remote-tcia-nbia"
    state.lastError = null
    state.updatedAt = this.nowIso()
    this.persistState()

    const controller = new AbortController()
    const promise = this.runDownloadPipeline(def, controller.signal, options).finally(
      () => {
        if (this.activeTasks.get(def.key)?.controller === controller) {
          this.activeTasks.delete(def.key)
        }
      },
    )

    const task: ActiveTask = { controller, promise }
    this.activeTasks.set(def.key, task)
    return task
  }

  private ensureStagingDir(
    def: ResolvedCasePackageDefinition,
    state: PersistedPackageVersionState,
    clean: boolean,
  ): string {
    if (!clean) {
      const existing = this.resolveExistingStagingDir(def, state)
      if (existing) return existing
    }
    const attemptName = `${def.caseVersion}-${Date.now()}-${randomBytes(4).toString("hex")}`
    const stagingDir = join(this.stagingCaseDirFor(def.caseId), attemptName)
    mkdirSync(stagingDir, { recursive: true })
    state.stagingAttemptDirName = attemptName
    state.updatedAt = this.nowIso()
    this.persistState()
    return stagingDir
  }

  private async runDownloadPipeline(
    def: ResolvedCasePackageDefinition,
    signal: AbortSignal,
    options: { clean: boolean },
  ): Promise<void> {
    const state = this.states.get(def.key)!
    let activeSeriesKey: CaseSeriesKey | null = null

    try {
      const stagingDir = this.ensureStagingDir(def, state, options.clean)

      for (const seriesKey of ["ct", "seg"] as const) {
        activeSeriesKey = seriesKey
        if (signal.aborted || this.closed) {
          this.markPaused(def, state)
          return
        }

        // Reuse already-verified series checkpoint (even after restart!)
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
            this.persistState()
            continue
          }
        }

        // Clean any partial files from previous aborted attempt for this series
        rmSync(join(stagingDir, seriesKey), { recursive: true, force: true })
        rmSync(join(stagingDir, `${seriesKey}.verified.json`), { force: true })

        state.series[seriesKey] = {
          ...makeInitialSeriesProgress(def, seriesKey, false, null),
          status: "downloading",
        }
        state.updatedAt = this.nowIso()
        this.persistState()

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
          this.markPaused(def, state)
          return
        }

        state.series[seriesKey].status = "verifying"
        state.updatedAt = this.nowIso()
        this.extractSeriesZipSafely(zipBuf, stagingDir, def, seriesKey)

        const verifyRes = this.verifySeriesFilesInDir(stagingDir, def, seriesKey)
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
        writeFileAtomic(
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
        this.persistState()
      }

      activeSeriesKey = null
      if (signal.aborted || this.closed) {
        this.markPaused(def, state)
        return
      }

      // Assemble pack metadata files atomically in staging
      state.cacheStatus = "verifying"
      state.updatedAt = this.nowIso()
      this.persistState()

      const licenseBuf = Buffer.from(def.licenseNoticeText, "utf8")
      writeFileAtomic(join(stagingDir, "LICENSE-NOTICE.md"), licenseBuf)

      const sceneBuf = Buffer.from(
        `${JSON.stringify(def.initialDisplayScene, null, 2)}\n`,
        "utf8",
      )
      writeFileAtomic(join(stagingDir, "initial-display-scene.json"), sceneBuf)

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
      writeFileAtomic(
        join(stagingDir, "pack-manifest.json"),
        `${JSON.stringify(packManifest, null, 2)}\n`,
      )

      const fullVerify = this.verifyPackDirectory(stagingDir, def)
      if (!fullVerify.ok) {
        const firstIssue = fullVerify.issues[0]
        throw new CasePackageFailure(
          firstIssue?.code ?? "FILE_DIGEST_MISMATCH",
          firstIssue?.message ?? "Staged case package failed final verification.",
          {
            canRetry: true,
            relativePath: firstIssue?.relativePath ?? undefined,
            statusKind: "corrupt",
          },
        )
      }

      // Atomic publish: rename staging/<caseId>/<version>-<attempt> -> published/<caseId>/<version>
      const publishedDir = this.publishedDirFor(def.caseId, def.caseVersion)
      mkdirSync(dirname(publishedDir), { recursive: true })
      if (existsSync(publishedDir)) {
        rmSync(publishedDir, { recursive: true, force: true })
      }
      renameSyncWithRetry(stagingDir, publishedDir)

      // Remove transient series checkpoint files from published pack
      rmSync(join(publishedDir, "ct.verified.json"), { force: true })
      rmSync(join(publishedDir, "seg.verified.json"), { force: true })

      const publishedAt = this.nowIso()
      state.cacheStatus = "ready"
      state.sourceKind = "remote-tcia-nbia"
      state.stagingAttemptDirName = null
      state.lastError = null
      state.updatedAt = publishedAt
      this.lastKnownGoodByCaseId.set(def.caseId, def.caseVersion)
      this.persistState()
    } catch (err) {
      if (
        signal.aborted ||
        this.closed ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        this.markPaused(def, state)
        return
      }

      const ts = this.nowIso()
      let errorRecord: CasePackageError
      let statusKind: "failed" | "corrupt" = "failed"
      if (err instanceof CasePackageFailure) {
        statusKind = err.statusKind
        errorRecord = {
          code: err.code,
          message: sanitizePublicMessage(
            err.message,
            `Case package download failed (${err.code}).`,
          ),
          canRetry: err.canRetry,
          ...(err.relativePath ? { relativePath: err.relativePath } : {}),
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

      if (activeSeriesKey && state.series[activeSeriesKey].status !== "verified") {
        state.series[activeSeriesKey] = {
          ...makeInitialSeriesProgress(def, activeSeriesKey, false, null),
          status: statusKind === "corrupt" ? "corrupt" : "failed",
          error: errorRecord,
        }
      }
      state.cacheStatus = statusKind
      state.lastError = errorRecord
      state.updatedAt = ts
      this.persistState()
    }
  }

  private markPaused(
    def: ResolvedCasePackageDefinition,
    state: PersistedPackageVersionState,
  ): void {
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
    this.persistState()
  }

  private async streamDownloadZip(
    url: string,
    signal: AbortSignal,
    def: ResolvedCasePackageDefinition,
    state: PersistedPackageVersionState,
    seriesKey: CaseSeriesKey,
  ): Promise<Buffer> {
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: {
        "User-Agent": "medical-spatial-case-package-manager/1.0",
      },
      signal,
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
    const maxZipBytes = Math.max(expectedBytes * 2 + 16 * 1024 * 1024, 256 * 1024 * 1024)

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
  }

  private extractSeriesZipSafely(
    zipBuf: Buffer,
    stagingDir: string,
    def: ResolvedCasePackageDefinition,
    seriesKey: CaseSeriesKey,
  ): void {
    const expectedEntries = seriesKey === "ct" ? def.ctFiles : def.segFiles
    const expectedBytes = expectedEntries.reduce(
      (acc, e) => acc + e.byteLength,
      0,
    )
    const maxUncompressed = Math.max(
      expectedBytes * 2 + 16 * 1024 * 1024,
      256 * 1024 * 1024,
    )
    const entries = parseZipEntries(zipBuf, maxUncompressed)

    const stagingRoot = resolve(stagingDir)
    const expectedBySop = new Map<string, string>()
    const expectedBySha = new Map<string, CasePackageFileEntry>()
    for (const entry of expectedEntries) {
      expectedBySop.set(
        entry.sopInstanceUID,
        normalizeRelativePath(entry.relativePath),
      )
      expectedBySha.set(entry.sha256, entry)
    }

    for (const entry of entries) {
      // Strictly reject path traversal on EVERY archive entry before any extraction
      if (!isSafeRelativePath(entry.name)) {
        throw new CasePackageFailure(
          "PATH_TRAVERSAL_REJECTED",
          "Archive entry contains an unsafe path traversal or absolute path.",
          { canRetry: true },
        )
      }
      const checkedEntryPath = resolve(
        stagingRoot,
        normalizeRelativePath(entry.name),
      )
      const relFromRoot = relative(stagingRoot, checkedEntryPath)
      if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
        throw new CasePackageFailure(
          "PATH_TRAVERSAL_REJECTED",
          "Archive entry resolves outside staging root directory.",
          { canRetry: true },
        )
      }

      if (entry.isDir || !entry.name.toLowerCase().endsWith(".dcm")) {
        continue
      }

      // Resolve DICOM SOPInstanceUID: Part 10 header -> filename stem -> SHA-256 lookup
      let sopUid = extractDicomSopInstanceUid(entry.data)
      if (!sopUid) {
        const stem = basename(entry.name).replace(/\.dcm$/i, "")
        if (DICOM_UID_RE.test(stem)) {
          sopUid = stem
        }
      }
      if (!sopUid) {
        const matched = expectedBySha.get(sha256Buffer(entry.data))
        if (matched) {
          sopUid = matched.sopInstanceUID
        }
      }

      if (!sopUid || !DICOM_UID_RE.test(sopUid)) {
        throw new CasePackageFailure(
          "PATH_TRAVERSAL_REJECTED",
          "Extracted DICOM entry lacks a valid numeric dotted SOPInstanceUID.",
          { canRetry: true },
        )
      }

      const targetRel =
        expectedBySop.get(sopUid) ?? `${seriesKey}/${sopUid}.dcm`
      if (
        !isSafeRelativePath(targetRel) ||
        !targetRel.startsWith(`${seriesKey}/`)
      ) {
        throw new CasePackageFailure(
          "PATH_TRAVERSAL_REJECTED",
          "Resolved DICOM target path violates series staging boundary.",
          { canRetry: true },
        )
      }

      const destPath = resolve(stagingRoot, targetRel)
      const relCheck = relative(stagingRoot, destPath)
      if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
        throw new CasePackageFailure(
          "PATH_TRAVERSAL_REJECTED",
          "Resolved DICOM destination escapes staging directory.",
          { canRetry: true },
        )
      }

      writeFileAtomic(destPath, entry.data)
    }
  }
}

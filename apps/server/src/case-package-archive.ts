import { createHash } from "node:crypto"
import { isAbsolute, posix, relative, resolve } from "node:path"
import { crc32, deflateSync, inflateRawSync } from "node:zlib"
import { sanitizePublicMessage } from "@medical-spatial/contracts"

export const DICOM_UID_RE = /^[0-9]+(?:\.[0-9]+)*$/
export const MAX_DEFLATE_EXPANSION_RATIO = 100
export const DEFAULT_MAX_ZIP_ENTRIES = 4096

const MIN_EXPANSION_RATIO_FLOOR_BYTES = 64 * 1024
const MAX_DICOM_SEQUENCE_DEPTH = 32
const FOUR_BYTE_LENGTH_VRS = new Set([
  "OB",
  "OD",
  "OF",
  "OL",
  "OV",
  "OW",
  "SQ",
  "SV",
  "UC",
  "UN",
  "UR",
  "UT",
  "UV",
])

export const TRANSFER_SYNTAX_IMPLICIT_VR_LE = "1.2.840.10008.1.2"
export const TRANSFER_SYNTAX_EXPLICIT_VR_LE = "1.2.840.10008.1.2.1"
export const TRANSFER_SYNTAX_EXPLICIT_VR_BE = "1.2.840.10008.1.2.2"

export class CasePackageArchiveError extends Error {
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
      sanitizePublicMessage(message, `Case package archive error (${code}).`),
    )
    this.name = "CasePackageArchiveError"
    this.code = code
    this.canRetry = options?.canRetry ?? true
    this.relativePath = options?.relativePath
    this.statusKind = options?.statusKind ?? "failed"
  }
}

export interface ParsedZipEntryMetadata {
  readonly rawName: string
  readonly normalizedName: string
  readonly isDir: boolean
  readonly method: number
  readonly expectedCrc: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localHeaderOffset: number
}

export interface ValidatedDicomArchiveFile {
  readonly sopInstanceUID: string
  readonly targetRelativePath: string
  readonly data: Buffer
}

export function normalizeRelativePath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "")
}

export function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0")) return false
  const unified = relPath.replace(/\\/g, "/")
  if (unified.startsWith("/")) return false
  if (/^[A-Za-z]:/.test(unified)) return false
  const parts = unified.split("/")
  if (parts.some((p) => p === "..")) return false
  return true
}

function toSafeIntFromBigUInt64(raw: bigint, fieldName: string): number {
  if (raw < 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      `ZIP64 ${fieldName} exceeds safe integer range.`,
    )
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num)) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      `ZIP64 ${fieldName} is not a safe integer.`,
    )
  }
  return num
}

/**
 * Phase A: Inspect and validate every Central Directory entry without decompressing
 * any payload bytes or touching the filesystem.
 */
export function scanZipCentralDirectory(
  zipBuf: Buffer,
  options: {
    readonly maxTotalUncompressedBytes: number
    readonly maxEntries?: number
    readonly maxExpectedEntryBytes?: number
  },
): ParsedZipEntryMetadata[] {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES
  if (zipBuf.byteLength < 22) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      "Downloaded series payload is not a valid ZIP archive.",
    )
  }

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
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      "ZIP archive is missing a valid End of Central Directory record.",
    )
  }

  let totalEntries = zipBuf.readUInt16LE(eocdOffset + 10)
  let cdSize = zipBuf.readUInt32LE(eocdOffset + 12)
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)

  const needsZip64 =
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff

  if (needsZip64) {
    const locOffset = eocdOffset - 20
    if (locOffset < 0 || zipBuf.readUInt32LE(locOffset) !== 0x07064b50) {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "ZIP64 sentinel present without a valid ZIP64 End of Central Directory Locator.",
      )
    }
    const zip64EocdOffset = toSafeIntFromBigUInt64(
      zipBuf.readBigUInt64LE(locOffset + 8),
      "EOCD offset",
    )
    if (
      zip64EocdOffset + 56 > zipBuf.byteLength ||
      zipBuf.readUInt32LE(zip64EocdOffset) !== 0x06064b50
    ) {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "ZIP64 End of Central Directory record is missing or truncated.",
      )
    }
    totalEntries = toSafeIntFromBigUInt64(
      zipBuf.readBigUInt64LE(zip64EocdOffset + 32),
      "total entries",
    )
    cdSize = toSafeIntFromBigUInt64(
      zipBuf.readBigUInt64LE(zip64EocdOffset + 40),
      "central directory size",
    )
    cdOffset = toSafeIntFromBigUInt64(
      zipBuf.readBigUInt64LE(zip64EocdOffset + 48),
      "central directory offset",
    )
  }

  if (totalEntries > maxEntries) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      `ZIP archive entry count exceeds maximum allowed (${maxEntries}).`,
    )
  }

  const cdEnd = cdOffset + cdSize
  if (
    !Number.isSafeInteger(cdEnd) ||
    cdOffset < 0 ||
    cdEnd > zipBuf.byteLength ||
    cdEnd > eocdOffset
  ) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      "ZIP central directory bounds exceed archive size.",
    )
  }

  const entries: ParsedZipEntryMetadata[] = []
  let cursor = cdOffset
  let totalDeclaredUncompressed = 0

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdEnd || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "Corrupted or out-of-bounds ZIP central directory entry header.",
      )
    }

    const versionMadeBy = zipBuf.readUInt16LE(cursor + 4)
    const gpFlag = zipBuf.readUInt16LE(cursor + 8)
    const method = zipBuf.readUInt16LE(cursor + 10)
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16)
    let compressedSize = zipBuf.readUInt32LE(cursor + 20)
    let uncompressedSize = zipBuf.readUInt32LE(cursor + 24)
    const nameLen = zipBuf.readUInt16LE(cursor + 28)
    const extraLen = zipBuf.readUInt16LE(cursor + 30)
    const commentLen = zipBuf.readUInt16LE(cursor + 32)
    const externalFileAttr = zipBuf.readUInt32LE(cursor + 38)
    let localHeaderOffset = zipBuf.readUInt32LE(cursor + 42)

    if ((gpFlag & 0x0001) !== 0) {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "Encrypted ZIP entries are not supported.",
      )
    }

    // Reject Unix symbolic link entries (versionMadeBy host OS === 3, mode === S_IFLNK 0120000)
    const hostOs = versionMadeBy >> 8
    const unixFileMode = (externalFileAttr >>> 16) & 0o170000
    if (hostOs === 3 && unixFileMode === 0o120000) {
      throw new CasePackageArchiveError(
        "PATH_TRAVERSAL_REJECTED",
        "Symbolic link entries inside ZIP archives are prohibited.",
      )
    }

    const nameStart = cursor + 46
    const extraStart = nameStart + nameLen
    const nextCursor = extraStart + extraLen + commentLen
    if (nextCursor > cdEnd) {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "ZIP central directory entry extends past central directory bounds.",
      )
    }

    const rawName = zipBuf.subarray(nameStart, extraStart).toString("utf8")

    const needsEntryZip64 =
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff

    if (needsEntryZip64) {
      let resolvedUncompressed = uncompressedSize !== 0xffffffff
      let resolvedCompressed = compressedSize !== 0xffffffff
      let resolvedLocalOffset = localHeaderOffset !== 0xffffffff
      let ex = extraStart
      const exEnd = extraStart + extraLen
      while (ex + 4 <= exEnd) {
        const headerId = zipBuf.readUInt16LE(ex)
        const dataSize = zipBuf.readUInt16LE(ex + 2)
        ex += 4
        if (headerId === 0x0001 && ex + dataSize <= exEnd) {
          let fieldPos = ex
          const fieldEnd = ex + dataSize
          if (!resolvedUncompressed && fieldPos + 8 <= fieldEnd) {
            uncompressedSize = toSafeIntFromBigUInt64(
              zipBuf.readBigUInt64LE(fieldPos),
              "entry uncompressed size",
            )
            resolvedUncompressed = true
            fieldPos += 8
          }
          if (!resolvedCompressed && fieldPos + 8 <= fieldEnd) {
            compressedSize = toSafeIntFromBigUInt64(
              zipBuf.readBigUInt64LE(fieldPos),
              "entry compressed size",
            )
            resolvedCompressed = true
            fieldPos += 8
          }
          if (!resolvedLocalOffset && fieldPos + 8 <= fieldEnd) {
            localHeaderOffset = toSafeIntFromBigUInt64(
              zipBuf.readBigUInt64LE(fieldPos),
              "entry local header offset",
            )
            resolvedLocalOffset = true
          }
          break
        }
        ex += dataSize
      }
      if (
        !resolvedUncompressed ||
        !resolvedCompressed ||
        !resolvedLocalOffset
      ) {
        throw new CasePackageArchiveError(
          "INVALID_ARCHIVE",
          "ZIP64 entry sentinel missing required ZIP64 extra field data.",
        )
      }
    }

    cursor = nextCursor

    const normalizedName = rawName.replace(/\\/g, "/")
    if (!isSafeRelativePath(rawName)) {
      throw new CasePackageArchiveError(
        "PATH_TRAVERSAL_REJECTED",
        "Archive entry contains an unsafe path traversal or absolute path.",
      )
    }

    const isDir = normalizedName.endsWith("/")
    if (!isDir) {
      if (method !== 0 && method !== 8) {
        throw new CasePackageArchiveError(
          "INVALID_ARCHIVE",
          `Unsupported ZIP compression method (${method}).`,
        )
      }
      totalDeclaredUncompressed += uncompressedSize
      if (totalDeclaredUncompressed > options.maxTotalUncompressedBytes) {
        throw new CasePackageArchiveError(
          "INVALID_ARCHIVE",
          "ZIP archive uncompressed payload exceeds safety limit.",
        )
      }
      if (method === 8) {
        const isDicomEntry = normalizedName.toLowerCase().endsWith(".dcm")
        if (options.maxExpectedEntryBytes !== undefined && isDicomEntry) {
          if (uncompressedSize > options.maxExpectedEntryBytes) {
            throw new CasePackageArchiveError(
              "INVALID_ARCHIVE",
              "ZIP DICOM entry uncompressed size exceeds expected manifest limit.",
            )
          }
        } else {
          const maxByRatio = Math.max(
            compressedSize * MAX_DEFLATE_EXPANSION_RATIO,
            MIN_EXPANSION_RATIO_FLOOR_BYTES,
          )
          if (uncompressedSize > maxByRatio) {
            throw new CasePackageArchiveError(
              "INVALID_ARCHIVE",
              "ZIP entry compression ratio exceeds safety limit.",
            )
          }
        }
      }
    }

    entries.push({
      rawName,
      normalizedName,
      isDir,
      method,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    })
  }

  return entries
}

export function decompressZipEntry(
  zipBuf: Buffer,
  entry: ParsedZipEntryMetadata,
  remainingOutputBudget: number,
  maxExpectedEntryBytes?: number,
): Buffer {
  if (
    entry.localHeaderOffset + 30 > zipBuf.byteLength ||
    zipBuf.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50
  ) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      "ZIP local file header is missing or invalid.",
    )
  }

  const localNameLen = zipBuf.readUInt16LE(entry.localHeaderOffset + 26)
  const localExtraLen = zipBuf.readUInt16LE(entry.localHeaderOffset + 28)
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > zipBuf.byteLength) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      "ZIP entry compressed data extends past end of archive.",
    )
  }

  const compressedSlice = zipBuf.subarray(dataStart, dataEnd)
  const isDicomEntry = entry.normalizedName.toLowerCase().endsWith(".dcm")
  let rawData: Buffer
  if (entry.method === 0) {
    if (
      entry.compressedSize !== entry.uncompressedSize ||
      entry.uncompressedSize > remainingOutputBudget ||
      (maxExpectedEntryBytes !== undefined &&
        isDicomEntry &&
        entry.uncompressedSize > maxExpectedEntryBytes)
    ) {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "Stored ZIP entry size mismatch or exceeds budget.",
      )
    }
    rawData = Buffer.from(compressedSlice)
  } else if (entry.uncompressedSize === 0) {
    try {
      rawData = inflateRawSync(compressedSlice, { maxOutputLength: 1 })
    } catch {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "Failed to decompress empty DEFLATE entry.",
      )
    }
  } else {
    const entryCap =
      maxExpectedEntryBytes !== undefined && isDicomEntry
        ? maxExpectedEntryBytes
        : Math.max(
            entry.compressedSize * MAX_DEFLATE_EXPANSION_RATIO,
            MIN_EXPANSION_RATIO_FLOOR_BYTES,
          )
    const maxOutputLength = Math.min(
      entry.uncompressedSize,
      remainingOutputBudget,
      entryCap,
    )
    if (maxOutputLength < 1) {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "ZIP archive uncompressed output budget exhausted.",
      )
    }
    try {
      rawData = inflateRawSync(compressedSlice, { maxOutputLength })
    } catch {
      throw new CasePackageArchiveError(
        "INVALID_ARCHIVE",
        "Failed to decompress DEFLATE entry or decompressed output exceeded allowed limit.",
      )
    }
  }

  if (rawData.byteLength !== entry.uncompressedSize) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      "ZIP entry uncompressed size mismatch.",
    )
  }
  const actualCrc = crc32(rawData) >>> 0
  if (actualCrc !== entry.expectedCrc) {
    throw new CasePackageArchiveError(
      "INVALID_ARCHIVE",
      "ZIP entry CRC-32 checksum mismatch.",
    )
  }

  return rawData
}

function readU16(buf: Buffer, offset: number, bigEndian: boolean): number {
  return bigEndian ? buf.readUInt16BE(offset) : buf.readUInt16LE(offset)
}

function readU32(buf: Buffer, offset: number, bigEndian: boolean): number {
  return bigEndian ? buf.readUInt32BE(offset) : buf.readUInt32LE(offset)
}

function decodeDicomUid(buf: Buffer, start: number, end: number): string {
  return buf
    .subarray(start, end)
    .toString("ascii")
    .replace(/[\0\s]+$/g, "")
    .trim()
}

function readElementHeader(
  raw: Buffer,
  offset: number,
  implicitVr: boolean,
  bigEndian: boolean,
): {
  group: number
  element: number
  valueStart: number
  valueLen: number
} | null {
  if (offset + 8 > raw.byteLength) return null
  const group = readU16(raw, offset, bigEndian)
  const element = readU16(raw, offset + 2, bigEndian)

  // Delimitation items (FFFE,xxxx) always use 4-byte length without VR
  if (implicitVr || group === 0xfffe) {
    const valueLen = readU32(raw, offset + 4, bigEndian)
    return { group, element, valueStart: offset + 8, valueLen }
  }

  const vr0 = raw[offset + 4]!
  const vr1 = raw[offset + 5]!
  if (vr0 < 0x41 || vr0 > 0x5a || vr1 < 0x41 || vr1 > 0x5a) {
    return null
  }
  const vr = String.fromCharCode(vr0, vr1)
  if (FOUR_BYTE_LENGTH_VRS.has(vr)) {
    if (offset + 12 > raw.byteLength) return null
    const valueLen = readU32(raw, offset + 8, bigEndian)
    return { group, element, valueStart: offset + 12, valueLen }
  }
  const valueLen = readU16(raw, offset + 6, bigEndian)
  return { group, element, valueStart: offset + 8, valueLen }
}

function skipUndefinedLengthItem(
  raw: Buffer,
  startPos: number,
  implicitVr: boolean,
  bigEndian: boolean,
  depth: number,
): number {
  if (depth > MAX_DICOM_SEQUENCE_DEPTH) return -1
  let pos = startPos
  while (pos + 8 <= raw.byteLength) {
    const g = readU16(raw, pos, bigEndian)
    const e = readU16(raw, pos + 2, bigEndian)
    if (g === 0xfffe && e === 0xe00d) {
      return pos + 8
    }
    const header = readElementHeader(raw, pos, implicitVr, bigEndian)
    if (!header) return -1
    if (header.valueLen === 0xffffffff) {
      const next = skipUndefinedLengthValue(
        raw,
        header.valueStart,
        implicitVr,
        bigEndian,
        depth + 1,
      )
      if (next < 0) return -1
      pos = next
    } else {
      const valueEnd = header.valueStart + header.valueLen
      if (valueEnd > raw.byteLength) return -1
      pos = valueEnd
    }
  }
  return -1
}

function skipUndefinedLengthValue(
  raw: Buffer,
  startPos: number,
  implicitVr: boolean,
  bigEndian: boolean,
  depth: number,
): number {
  if (depth > MAX_DICOM_SEQUENCE_DEPTH) return -1
  let pos = startPos
  while (pos + 8 <= raw.byteLength) {
    const g = readU16(raw, pos, bigEndian)
    const e = readU16(raw, pos + 2, bigEndian)
    if (g === 0xfffe && e === 0xe0dd) {
      return pos + 8
    }
    if (g === 0xfffe && e === 0xe000) {
      const itemLen = readU32(raw, pos + 4, bigEndian)
      pos += 8
      if (itemLen === 0xffffffff) {
        const next = skipUndefinedLengthItem(
          raw,
          pos,
          implicitVr,
          bigEndian,
          depth + 1,
        )
        if (next < 0) return -1
        pos = next
      } else {
        if (pos + itemLen > raw.byteLength) return -1
        pos += itemLen
      }
      continue
    }
    return -1
  }
  return -1
}

export interface DicomSopExtractionResult {
  readonly isDicomPart10: boolean
  readonly sopInstanceUID: string | null
  readonly invalidHeader: boolean
}

/**
 * Extracts SOPInstanceUID from a DICOM Part 10 buffer, supporting:
 * - Group 0002 File Meta Info (Explicit VR LE), reading (0002,0010) TransferSyntaxUID
 *   and (0002,0003) MediaStorageSOPInstanceUID
 * - Dataset encoding in Explicit VR LE (1.2.840.10008.1.2.1),
 *   Implicit VR LE (1.2.840.10008.1.2), and Explicit VR BE (1.2.840.10008.1.2.2)
 * - Undefined-length sequence skipping (FFFE,E000 / E00D / E0DD) to reach (0008,0018)
 * Prefers dataset (0008,0018) SOPInstanceUID over (0002,0003) MediaStorageSOPInstanceUID.
 */
export function extractDicomSopInstanceUid(
  raw: Buffer,
): DicomSopExtractionResult {
  if (
    raw.byteLength < 136 ||
    raw.subarray(128, 132).toString("ascii") !== "DICM"
  ) {
    return { isDicomPart10: false, sopInstanceUID: null, invalidHeader: false }
  }

  let offset = 132
  let transferSyntaxUid = TRANSFER_SYNTAX_EXPLICIT_VR_LE
  let mediaStorageUid: string | null = null
  let datasetSopUid: string | null = null
  let metaEndOffset: number | null = null
  let inDataset = false
  let explicitInvalidUid = false

  while (offset + 8 <= raw.byteLength) {
    if (!inDataset) {
      if (metaEndOffset !== null && offset >= metaEndOffset) {
        inDataset = true
      } else {
        const peekGroup = raw.readUInt16LE(offset)
        if (peekGroup !== 0x0002) {
          inDataset = true
        }
      }
    }

    const implicitVr =
      inDataset && transferSyntaxUid === TRANSFER_SYNTAX_IMPLICIT_VR_LE
    const bigEndian =
      inDataset && transferSyntaxUid === TRANSFER_SYNTAX_EXPLICIT_VR_BE

    const header = readElementHeader(raw, offset, implicitVr, bigEndian)
    if (!header) {
      break
    }

    const { group, element, valueStart, valueLen } = header

    // Stop once past Group 0008 (top-level DICOM tags are ascending) or at pixel data
    if (inDataset && (group > 0x0008 || (group === 0x7fe0 && element === 0x0010))) {
      break
    }

    if (valueLen === 0xffffffff) {
      const next = skipUndefinedLengthValue(
        raw,
        valueStart,
        implicitVr,
        bigEndian,
        0,
      )
      if (next < 0) {
        break
      }
      offset = next
      continue
    }

    const valueEnd = valueStart + valueLen
    if (valueEnd > raw.byteLength) {
      break
    }

    if (!inDataset && group === 0x0002) {
      if (element === 0x0000 && valueLen === 4) {
        metaEndOffset = valueEnd + raw.readUInt32LE(valueStart)
      } else if (element === 0x0003) {
        const candidate = decodeDicomUid(raw, valueStart, valueEnd)
        if (!DICOM_UID_RE.test(candidate)) {
          explicitInvalidUid = true
          break
        }
        mediaStorageUid = candidate
      } else if (element === 0x0010) {
        const candidate = decodeDicomUid(raw, valueStart, valueEnd)
        if (DICOM_UID_RE.test(candidate)) {
          transferSyntaxUid = candidate
        }
      }
    } else if (group === 0x0008 && element === 0x0018) {
      const candidate = decodeDicomUid(raw, valueStart, valueEnd)
      if (!DICOM_UID_RE.test(candidate)) {
        explicitInvalidUid = true
        break
      }
      datasetSopUid = candidate
      break
    }

    offset = valueEnd
  }

  if (explicitInvalidUid) {
    return { isDicomPart10: true, sopInstanceUID: null, invalidHeader: true }
  }
  const resolvedUid = datasetSopUid ?? mediaStorageUid
  if (!resolvedUid) {
    return { isDicomPart10: true, sopInstanceUID: null, invalidHeader: true }
  }
  return {
    isDicomPart10: true,
    sopInstanceUID: resolvedUid,
    invalidHeader: false,
  }
}

/**
 * Validates and extracts all expected DICOM files from a series ZIP archive into
 * memory before any disk write occurs. Rejects traversal, symlinks, zip bombs,
 * encrypted entries, invalid DICOMs, duplicate SOPInstanceUIDs, and unexpected
 * untracked .dcm entries atomically with zero partial disk writes.
 */
export function extractAndValidateSeriesZip(params: {
  readonly zipBuf: Buffer
  readonly stagingRoot: string
  readonly seriesKey: "ct" | "seg"
  readonly expectedEntries: ReadonlyArray<{
    readonly relativePath: string
    readonly sopInstanceUID: string
    readonly byteLength: number
    readonly sha256: string
  }>
}): ValidatedDicomArchiveFile[] {
  const { zipBuf, stagingRoot, seriesKey, expectedEntries } = params
  const expectedBytes = expectedEntries.reduce((acc, e) => acc + e.byteLength, 0)
  const maxUncompressed = Math.max(
    expectedBytes * 2 + 16 * 1024 * 1024,
    256 * 1024 * 1024,
  )
  const maxEntries = Math.max(expectedEntries.length * 4 + 32, 64)
  const maxExpectedEntryBytes = expectedEntries.reduce(
    (max, e) => Math.max(max, e.byteLength),
    0,
  )

  // Phase A: Validate EVERY Central Directory entry BEFORE any decompression or disk write
  const cdEntries = scanZipCentralDirectory(zipBuf, {
    maxTotalUncompressedBytes: maxUncompressed,
    maxEntries,
    maxExpectedEntryBytes,
  })

  const resolvedStagingRoot = resolve(stagingRoot)
  for (const entry of cdEntries) {
    const checkedPath = resolve(
      resolvedStagingRoot,
      normalizeRelativePath(entry.normalizedName),
    )
    const relFromRoot = relative(resolvedStagingRoot, checkedPath)
    if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
      throw new CasePackageArchiveError(
        "PATH_TRAVERSAL_REJECTED",
        "Archive entry resolves outside staging root directory.",
      )
    }
  }

  const expectedBySop = new Map<string, string>()
  const expectedBySha = new Map<string, string>()
  for (const entry of expectedEntries) {
    expectedBySop.set(
      entry.sopInstanceUID,
      normalizeRelativePath(entry.relativePath),
    )
    expectedBySha.set(entry.sha256, entry.sopInstanceUID)
  }

  // Phase B: Decompress .dcm entries with strict output cap, parse DICOM SOPInstanceUID,
  // and reject duplicates or unexpected .dcm files BEFORE writing anything to disk.
  let remainingBudget = maxUncompressed
  const seenSops = new Set<string>()
  const validatedFiles: ValidatedDicomArchiveFile[] = []

  for (const entry of cdEntries) {
    if (entry.isDir || !entry.normalizedName.toLowerCase().endsWith(".dcm")) {
      continue
    }

    const rawData = decompressZipEntry(
      zipBuf,
      entry,
      remainingBudget,
      maxExpectedEntryBytes,
    )
    remainingBudget -= rawData.byteLength

    const dicom = extractDicomSopInstanceUid(rawData)
    let sopUid = dicom.sopInstanceUID
    if (dicom.isDicomPart10 && (dicom.invalidHeader || !sopUid)) {
      throw new CasePackageArchiveError(
        "INVALID_DICOM",
        "Extracted DICOM entry has a corrupt header or invalid SOPInstanceUID.",
        { statusKind: "corrupt" },
      )
    }

    if (!sopUid) {
      const stem = posix.basename(entry.normalizedName).replace(/\.dcm$/i, "")
      if (DICOM_UID_RE.test(stem)) {
        sopUid = stem
      }
    }
    if (!sopUid) {
      const digest = createHash("sha256").update(rawData).digest("hex")
      sopUid = expectedBySha.get(digest) ?? null
    }

    if (!sopUid || !DICOM_UID_RE.test(sopUid)) {
      throw new CasePackageArchiveError(
        "INVALID_DICOM",
        "Extracted .dcm entry lacks a valid numeric dotted SOPInstanceUID.",
        { statusKind: "corrupt" },
      )
    }

    if (seenSops.has(sopUid)) {
      throw new CasePackageArchiveError(
        "INVALID_DICOM",
        `Duplicate DICOM SOPInstanceUID encountered in ${seriesKey} archive.`,
        { statusKind: "corrupt" },
      )
    }
    seenSops.add(sopUid)

    const targetRel = expectedBySop.get(sopUid)
    if (!targetRel) {
      throw new CasePackageArchiveError(
        "UNEXPECTED_PACK_FILE",
        `Unexpected DICOM instance found in ${seriesKey} archive.`,
        { statusKind: "corrupt" },
      )
    }

    if (
      !isSafeRelativePath(targetRel) ||
      !targetRel.startsWith(`${seriesKey}/`)
    ) {
      throw new CasePackageArchiveError(
        "PATH_TRAVERSAL_REJECTED",
        "Resolved DICOM target path violates series staging boundary.",
      )
    }

    const destPath = resolve(resolvedStagingRoot, targetRel)
    const relCheck = relative(resolvedStagingRoot, destPath)
    if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
      throw new CasePackageArchiveError(
        "PATH_TRAVERSAL_REJECTED",
        "Resolved DICOM destination escapes staging directory.",
      )
    }

    validatedFiles.push({
      sopInstanceUID: sopUid,
      targetRelativePath: targetRel,
      data: rawData,
    })
  }

  return validatedFiles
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

export function generateDeterministicPreviewPng(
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
    raw[rowStart] = 0
    const ny = (y - height / 2) / (height / 2)

    for (let x = 0; x < width; x += 1) {
      const nx = (x - width / 2) / (width / 2)
      let r = 15
      let g = 18
      let b = 24

      if (isSynthetic) {
        if (x % 20 === 0 || y % 20 === 0) {
          r = 26
          g = 34
          b = 46
        }
        if ((nx * nx) / 0.64 + (ny * ny) / 0.56 <= 1.0) {
          r = 46
          g = 58
          b = 72
        }
        if (
          ((nx + 0.14) * (nx + 0.14)) / 0.22 +
            ((ny + 0.04) * (ny + 0.04)) / 0.18 <=
          1.0
        ) {
          r = 62
          g = 118 + accentShift
          b = 114
        }
        if (
          ((nx + 0.24) * (nx + 0.24)) / 0.025 +
            ((ny - 0.08) * (ny - 0.08)) / 0.025 <=
          1.0
        ) {
          r = 224
          g = 178
          b = 58
        }
      } else {
        const torsoDist = (nx * nx) / 0.72 + (ny * ny) / 0.58
        if (torsoDist <= 1.0) {
          const intensity = Math.round(38 + 30 * Math.max(0, 1 - torsoDist))
          r = intensity
          g = intensity + 2
          b = intensity + 6
        }
        if (
          ((nx + 0.24) * (nx + 0.24)) / 0.22 +
            ((ny + 0.06) * (ny + 0.06)) / 0.2 <=
          1.0
        ) {
          r = 152 + accentShift
          g = 78
          b = 64
        }
        if (
          ((nx + 0.04) * (nx + 0.04)) / 0.09 +
            ((ny + 0.1) * (ny + 0.1)) / 0.1 <=
          1.0
        ) {
          r = 56
          g = 136
          b = 128
        }
        if (
          ((nx + 0.12) * (nx + 0.12)) / 0.008 +
            ((ny + 0.02) * (ny + 0.02)) / 0.014 <=
          1.0
        ) {
          r = 72
          g = 132
          b = 216
        }
        if (
          ((nx + 0.34) * (nx + 0.34)) / 0.022 +
            ((ny - 0.06) * (ny - 0.06)) / 0.022 <=
          1.0
        ) {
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
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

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

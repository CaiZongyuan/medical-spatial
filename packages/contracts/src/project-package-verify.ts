import {
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "./paths.js"
import {
  PROJECT_PACKAGE_FORMAT_ID,
  PROJECT_PACKAGE_MANIFEST_PATH,
  type ProjectBundleVerifyIssue,
  type ProjectBundleVerifyReport,
  ProjectBundleVerifyReportSchema,
  type ProjectPackageManifest,
  ProjectPackageManifestSchema,
} from "./project-package.js"
import {
  ArtifactRefSchema,
  type RegularGrid,
  RegularGridSchema,
  SCHEMA_VERSION,
  checkSchemaVersion,
} from "./spatial.js"
import {
  SpatialExplicitTransformSpecSchema,
  SpatialResolvedTransformSummarySchema,
} from "./spatial-transform.js"

const CORE_ASYNC_JOB_OPERATION_ID_RE = /^op-[a-f0-9]{16,}$/i

const TAR_BLOCK_SIZE = 512
const MAX_PAX_HEADER_BYTES = 1024 * 1024 // 1 MiB safety cap for PAX extended header
const DEFAULT_MAX_MANIFEST_BYTES = 128 * 1024 * 1024 // 128 MiB safety cap for manifest.json

function utf8Encode(input: string): Uint8Array {
  const bytes: number[] = []
  for (let i = 0; i < input.length; i += 1) {
    let codePoint = input.charCodeAt(i)
    if (
      codePoint >= 0xd800 &&
      codePoint <= 0xdbff &&
      i + 1 < input.length
    ) {
      const next = input.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        i += 1
      }
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint)
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f))
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      )
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      )
    }
  }
  return new Uint8Array(bytes)
}

function utf8Decode(bytes: Uint8Array): string {
  const parts: string[] = []
  const chunkChars: number[] = []
  const flush = (): void => {
    if (chunkChars.length > 0) {
      parts.push(String.fromCharCode(...chunkChars))
      chunkChars.length = 0
    }
  }
  let i = 0
  while (i < bytes.byteLength) {
    const b0 = bytes[i]
    let cp: number
    if (b0 < 0x80) {
      cp = b0
      i += 1
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < bytes.byteLength) {
      cp = ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f)
      i += 2
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < bytes.byteLength) {
      cp =
        ((b0 & 0x0f) << 12) |
        ((bytes[i + 1] & 0x3f) << 6) |
        (bytes[i + 2] & 0x3f)
      i += 3
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < bytes.byteLength) {
      cp =
        ((b0 & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f)
      i += 4
    } else {
      cp = 0xfffd
      i += 1
    }
    if (cp <= 0xffff) {
      chunkChars.push(cp)
    } else {
      const adj = cp - 0x10000
      chunkChars.push(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff))
    }
    if (chunkChars.length >= 4096) flush()
  }
  flush()
  return parts.join("")
}

export interface StreamingSha256Hasher {
  update(chunk: Uint8Array): void
  digestHex(): string
}

export type CreateSha256Hasher = () => StreamingSha256Hasher

// Pure-JS FIPS 180-4 streaming SHA-256 fallback (used when caller does not inject node:crypto)
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

class PureJsSha256Hasher implements StreamingSha256Hasher {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ])
  private readonly w = new Uint32Array(64)
  private readonly block = new Uint8Array(64)
  private blockLen = 0
  private totalBytes = 0n

  update(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return
    this.totalBytes += BigInt(chunk.byteLength)
    let offset = 0
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, chunk.byteLength)
      this.block.set(chunk.subarray(0, take), this.blockLen)
      this.blockLen += take
      offset += take
      if (this.blockLen === 64) {
        this.compress(this.block, 0)
        this.blockLen = 0
      }
    }
    while (offset + 64 <= chunk.byteLength) {
      this.compress(chunk, offset)
      offset += 64
    }
    if (offset < chunk.byteLength) {
      const rem = chunk.byteLength - offset
      this.block.set(chunk.subarray(offset), 0)
      this.blockLen = rem
    }
  }

  private compress(buf: Uint8Array, off: number): void {
    const w = this.w
    for (let i = 0; i < 16; i += 1) {
      const p = off + i * 4
      w[i] =
        ((buf[p] << 24) |
          (buf[p + 1] << 16) |
          (buf[p + 2] << 8) |
          buf[p + 3]) >>>
        0
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]
      const w2 = w[i - 2]
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = this.h[0]
    let b = this.h[1]
    let c = this.h[2]
    let d = this.h[3]
    let e = this.h[4]
    let f = this.h[5]
    let g = this.h[6]
    let h = this.h[7]

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    this.h[0] = (this.h[0] + a) >>> 0
    this.h[1] = (this.h[1] + b) >>> 0
    this.h[2] = (this.h[2] + c) >>> 0
    this.h[3] = (this.h[3] + d) >>> 0
    this.h[4] = (this.h[4] + e) >>> 0
    this.h[5] = (this.h[5] + f) >>> 0
    this.h[6] = (this.h[6] + g) >>> 0
    this.h[7] = (this.h[7] + h) >>> 0
  }

  digestHex(): string {
    const bitLen = this.totalBytes * 8n
    const padBuf = new Uint8Array(this.blockLen < 56 ? 64 - this.blockLen : 128 - this.blockLen)
    padBuf[0] = 0x80
    const view = new DataView(padBuf.buffer, padBuf.byteOffset, padBuf.byteLength)
    view.setUint32(padBuf.byteLength - 8, Number((bitLen >> 32n) & 0xffffffffn), false)
    view.setUint32(padBuf.byteLength - 4, Number(bitLen & 0xffffffffn), false)

    // Feed padding directly into block without changing totalBytes
    let off = 0
    const take = Math.min(64 - this.blockLen, padBuf.byteLength)
    this.block.set(padBuf.subarray(0, take), this.blockLen)
    this.blockLen += take
    off += take
    if (this.blockLen === 64) {
      this.compress(this.block, 0)
      this.blockLen = 0
    }
    while (off + 64 <= padBuf.byteLength) {
      this.compress(padBuf, off)
      off += 64
    }

    let hex = ""
    for (let i = 0; i < 8; i += 1) {
      hex += this.h[i].toString(16).padStart(8, "0")
    }
    return hex
  }
}

export function createPureJsSha256Hasher(): StreamingSha256Hasher {
  return new PureJsSha256Hasher()
}

function normalizeForCanonicalJson(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON cannot encode non-finite numbers.")
    }
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForCanonicalJson(item))
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry !== undefined) {
        sorted[key] = normalizeForCanonicalJson(entry)
      }
    }
    return sorted
  }
  throw new TypeError(`Unsupported value type in canonical JSON: ${typeof value}`)
}

export function canonicalJsonStringifyPortable(value: unknown): string {
  return JSON.stringify(normalizeForCanonicalJson(value))
}

export function computeManifestDigestSha256(
  manifestBody: Record<string, unknown>,
  createSha256: CreateSha256Hasher = createPureJsSha256Hasher,
): string {
  const withoutDigest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(manifestBody)) {
    if (k === "manifestDigestSha256") continue
    withoutDigest[k] = v
  }
  const hasher = createSha256()
  hasher.update(utf8Encode(canonicalJsonStringifyPortable(withoutDigest)))
  return hasher.digestHex()
}

// --- Shared Redaction & Privacy Policy Rules (Plan §5.6 #2) ---

export const FORBIDDEN_EXPORT_KEY_RE =
  /^(?:api_?key|access_?key|secret_?key|private_?key|auth_?token|access_?token|refresh_?token|bearer_?token|session_?token|password|passwd|credential|credentials|authorization|cookie|cookies|session_?id|target_?session_?id|claimed_?by_?session_?id|previous_?session_?ids|host_?lease|lease_?id|delivery_?address|delivery_?endpoint|delivery_?url|callback_?url|webhook_?url|upload_?session_?id)$/i

export const FORBIDDEN_EXPORT_SECRET_VALUE_RE =
  /(?:^|[\s=:"',])(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|ms_tok_[A-Za-z0-9._-]{8,})/

const INFLIGHT_JOB_STATUSES = new Set([
  "queued",
  "running",
  "validating",
  "cancelling",
])

function sanitizeIssueFieldText(value: string, fallback: string): string {
  return sanitizePublicMessage(value, fallback)
}

function sanitizeVerifyIssue(
  issue: ProjectBundleVerifyIssue,
): ProjectBundleVerifyIssue {
  const safePath =
    issue.path !== undefined
      ? containsLocalFilesystemPath(issue.path)
        ? "[redacted-path]"
        : issue.path
      : undefined
  const safePkgRef =
    issue.pkgRef !== undefined
      ? containsLocalFilesystemPath(issue.pkgRef)
        ? "[redacted-ref]"
        : issue.pkgRef
      : undefined
  return {
    code: issue.code,
    severity: issue.severity,
    ...(safePath ? { path: safePath } : {}),
    ...(safePkgRef ? { pkgRef: safePkgRef } : {}),
    message: sanitizeIssueFieldText(
      issue.message,
      `Bundle verification issue (${issue.code}).`,
    ),
  }
}

export function scanManifestForRedactionViolations(
  value: unknown,
): ProjectBundleVerifyIssue[] {
  const issues: ProjectBundleVerifyIssue[] = []

  const walk = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      if (containsLocalFilesystemPath(node)) {
        issues.push(
          sanitizeVerifyIssue({
            code: "LOCAL_PATH_LEAKED",
            severity: "error",
            path,
            message: `Manifest field "${path}" contains a local filesystem path.`,
          }),
        )
      }
      if (FORBIDDEN_EXPORT_SECRET_VALUE_RE.test(node)) {
        issues.push(
          sanitizeVerifyIssue({
            code: "REDACTED_FIELD_LEAKED",
            severity: "error",
            path,
            message: `Manifest field "${path}" appears to contain a secret token or credential.`,
          }),
        )
      }
      return
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${path}[${i}]`)
      }
      return
    }
    if (node !== null && typeof node === "object") {
      const rec = node as Record<string, unknown>
      // Check for leaked active/in-flight job objects
      if (
        typeof rec.jobId === "string" &&
        typeof rec.status === "string" &&
        INFLIGHT_JOB_STATUSES.has(rec.status)
      ) {
        issues.push(
          sanitizeVerifyIssue({
            code: "INFLIGHT_JOB_LEAKED",
            severity: "error",
            path,
            message: `Manifest field "${path}" contains an in-flight job status "${rec.status}".`,
          }),
        )
      }
      for (const [key, entry] of Object.entries(rec)) {
        const keyHasPath = containsLocalFilesystemPath(key)
        const safeKey = keyHasPath ? "[redacted-key]" : key
        const childPath = path ? `${path}.${safeKey}` : safeKey
        if (keyHasPath) {
          issues.push(
            sanitizeVerifyIssue({
              code: "LOCAL_PATH_LEAKED",
              severity: "error",
              path: childPath,
              message: `Manifest object key under "${path}" contains a local filesystem path.`,
            }),
          )
        }
        if (FORBIDDEN_EXPORT_KEY_RE.test(key)) {
          issues.push(
            sanitizeVerifyIssue({
              code: "REDACTED_FIELD_LEAKED",
              severity: "error",
              path: childPath,
              message: `Manifest contains forbidden local/sensitive field "${safeKey}".`,
            }),
          )
          continue
        }
        walk(entry, childPath)
      }
    }
  }

  walk(value, "manifest")
  return issues
}

// --- Pure-TS Streaming POSIX.1-2001 PAX TAR Reader (O(1) memory per entry) ---

export interface ScannedPaxTarEntry {
  readonly path: string
  readonly byteLength: number
  readonly sha256: string
  readonly usedPaxSize: boolean
  readonly usedPaxPath: boolean
  readonly contentBytes?: Uint8Array
}

export interface ScanPaxTarResult {
  readonly ok: boolean
  readonly archiveSha256: string
  readonly archiveByteLength: number
  readonly entryCount: number
  readonly entries: readonly ScannedPaxTarEntry[]
  readonly issues: readonly ProjectBundleVerifyIssue[]
}

export interface ScanPaxTarOptions {
  readonly createSha256?: CreateSha256Hasher
  readonly captureContentPaths?: ReadonlySet<string>
  readonly maxCapturedContentBytes?: number
  readonly maxArchiveBytes?: number
  readonly maxEntries?: number
  readonly retainEntries?: boolean
  readonly onEntry?: (entry: ScannedPaxTarEntry) => void
  readonly onEntryStart?: (entry: {
    readonly path: string
    readonly declaredSize: number
    readonly usedPaxSize: boolean
    readonly usedPaxPath: boolean
  }) => Promise<void> | void
  readonly onEntryChunk?: (path: string, chunk: Uint8Array) => Promise<void> | void
  readonly onEntryEnd?: (entry: ScannedPaxTarEntry) => Promise<void> | void
}

function isAllZeroBlock(block: Uint8Array, offset: number): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (block[offset + i] !== 0) return false
  }
  return true
}

function readCString(block: Uint8Array, start: number, length: number): string {
  let end = start
  const max = start + length
  while (end < max && block[end] !== 0) {
    end += 1
  }
  return utf8Decode(block.subarray(start, end))
}

function parseTarOctalOrBase256(
  block: Uint8Array,
  start: number,
  length: number,
): number | null {
  if ((block[start] & 0x80) !== 0) {
    // GNU base-256 unsigned integer encoding
    let acc = 0n
    acc = BigInt(block[start] & 0x7f)
    for (let i = 1; i < length; i += 1) {
      acc = (acc << 8n) | BigInt(block[start + i])
    }
    if (acc > BigInt(Number.MAX_SAFE_INTEGER)) {
      return null
    }
    return Number(acc)
  }
  const raw = readCString(block, start, length).trim()
  if (raw.length === 0) return 0
  if (!/^[0-7]+$/.test(raw)) return null
  const value = Number.parseInt(raw, 8)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function verifyTarHeaderChecksum(block: Uint8Array): boolean {
  const stored = parseTarOctalOrBase256(block, 148, 8)
  if (stored === null) return false
  let unsignedSum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : block[i]
  }
  return unsignedSum === stored
}

function parsePaxRecords(
  payload: Uint8Array,
): { ok: true; attrs: Record<string, string> } | { ok: false; message: string } {
  const attrs: Record<string, string> = {}
  let pos = 0
  while (pos < payload.byteLength) {
    // Find space after decimal length
    let sp = pos
    while (sp < payload.byteLength && payload[sp] !== 0x20) {
      sp += 1
    }
    if (sp === pos || sp >= payload.byteLength) {
      return { ok: false, message: "Malformed PAX extended header length field." }
    }
    const lenStr = utf8Decode(payload.subarray(pos, sp))
    if (!/^\d+$/.test(lenStr)) {
      return { ok: false, message: "Invalid decimal length in PAX extended header." }
    }
    const recLen = Number.parseInt(lenStr, 10)
    if (!Number.isSafeInteger(recLen) || recLen < 4 || pos + recLen > payload.byteLength) {
      return { ok: false, message: "PAX extended header record length out of bounds." }
    }
    if (payload[pos + recLen - 1] !== 0x0a) {
      return { ok: false, message: "PAX extended header record missing trailing newline." }
    }
    const kvText = utf8Decode(payload.subarray(sp + 1, pos + recLen - 1))
    const eq = kvText.indexOf("=")
    if (eq <= 0) {
      return { ok: false, message: "PAX extended header record missing key=value separator." }
    }
    const key = kvText.slice(0, eq)
    const value = kvText.slice(eq + 1)
    attrs[key] = value
    pos += recLen
  }
  return { ok: true, attrs }
}

export function isSafeArchivePath(archivePath: string): boolean {
  if (!archivePath || archivePath.length > 1024) return false
  if (archivePath.includes("\0")) return false
  if (archivePath.startsWith("/") || archivePath.startsWith("\\")) return false
  if (archivePath.includes("\\")) return false
  if (/^[A-Za-z]:/.test(archivePath)) return false
  if (containsLocalFilesystemPath(archivePath)) return false
  const segments = archivePath.split("/")
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return false
    }
  }
  return true
}

export async function scanPaxTarStream(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options?: ScanPaxTarOptions,
): Promise<ScanPaxTarResult> {
  const createSha256 = options?.createSha256 ?? createPureJsSha256Hasher
  const captureSet = options?.captureContentPaths
  const maxCapture = options?.maxCapturedContentBytes ?? DEFAULT_MAX_MANIFEST_BYTES
  const maxArchiveBytes = options?.maxArchiveBytes
  const maxEntries = options?.maxEntries
  const retainEntries = options?.retainEntries ?? true

  const archiveHasher = createSha256()
  let archiveByteLength = 0
  let entryCount = 0
  const entries: ScannedPaxTarEntry[] = []
  const issues: ProjectBundleVerifyIssue[] = []
  const seenPaths = new Set<string>()

  type State =
    | { kind: "header"; buf: Uint8Array; filled: number; zeroBlocks: number }
    | {
        kind: "pax"
        buf: Uint8Array
        filled: number
        remaining: number
        padRemaining: number
        global: boolean
      }
    | {
        kind: "file"
        path: string
        declaredSize: number
        remaining: number
        padRemaining: number
        hasher: StreamingSha256Hasher
        usedPaxSize: boolean
        usedPaxPath: boolean
        captureBuf: Uint8Array | null
        captureFilled: number
      }
    | { kind: "pad"; remaining: number }

  let state: State = {
    kind: "header",
    buf: new Uint8Array(TAR_BLOCK_SIZE),
    filled: 0,
    zeroBlocks: 0,
  }
  let pendingPax: Record<string, string> | null = null
  let globalPax: Record<string, string> = {}
  let fatalContainerError = false

  const emitError = (
    code: ProjectBundleVerifyIssue["code"],
    message: string,
    path?: string,
  ): void => {
    issues.push({
      code,
      severity: "error",
      ...(path ? { path } : {}),
      message,
    })
  }

  const processHeaderBlock = async (
    header: Uint8Array,
    currentZeroBlocks: number,
  ): Promise<State> => {
    const freshHeaderState = (zeroBlocks = 0): State => ({
      kind: "header",
      buf: new Uint8Array(TAR_BLOCK_SIZE),
      filled: 0,
      zeroBlocks,
    })

    if (isAllZeroBlock(header, 0)) {
      return freshHeaderState(currentZeroBlocks + 1)
    }
    if (currentZeroBlocks >= 2) {
      emitError(
        "INVALID_CONTAINER",
        "Unexpected non-zero data found after TAR EOF zero blocks.",
      )
      fatalContainerError = true
      return freshHeaderState(currentZeroBlocks)
    }

    if (!verifyTarHeaderChecksum(header)) {
      emitError("INVALID_CONTAINER", "Invalid USTAR header checksum in TAR archive.")
      fatalContainerError = true
      return freshHeaderState()
    }

    const magic = readCString(header, 257, 6)
    if (magic !== "ustar" && magic !== "ustar ") {
      emitError("INVALID_CONTAINER", "TAR entry header is missing POSIX ustar magic.")
      fatalContainerError = true
      return freshHeaderState()
    }

    const typeFlag = header[156]
    const rawName = readCString(header, 0, 100)
    const rawPrefix = readCString(header, 345, 155)
    const ustarPath = rawPrefix ? `${rawPrefix}/${rawName}` : rawName
    const ustarSize = parseTarOctalOrBase256(header, 124, 12)
    if (ustarSize === null) {
      emitError("INVALID_CONTAINER", "Invalid USTAR size field in TAR header.")
      fatalContainerError = true
      return freshHeaderState()
    }

    // PAX extended header ('x') or global PAX header ('g')
    if (typeFlag === 0x78 || typeFlag === 0x67) {
      if (ustarSize > MAX_PAX_HEADER_BYTES) {
        emitError(
          "INVALID_CONTAINER",
          `PAX extended header exceeds safety cap (${MAX_PAX_HEADER_BYTES} bytes).`,
        )
        fatalContainerError = true
        return freshHeaderState()
      }
      const padRemaining = (TAR_BLOCK_SIZE - (ustarSize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE
      if (ustarSize === 0) {
        if (typeFlag === 0x78) {
          pendingPax = {}
        }
        return freshHeaderState()
      }
      return {
        kind: "pax",
        buf: new Uint8Array(ustarSize),
        filled: 0,
        remaining: ustarSize,
        padRemaining,
        global: typeFlag === 0x67,
      }
    }

    // Regular file ('0' or '\0')
    if (typeFlag === 0x30 || typeFlag === 0x00) {
      const effectivePax = pendingPax
      pendingPax = null

      const paxPath = effectivePax?.path ?? globalPax.path
      const paxSizeStr = effectivePax?.size ?? globalPax.size
      const usedPaxPath = paxPath !== undefined
      const usedPaxSize = paxSizeStr !== undefined

      let entrySize = ustarSize
      if (paxSizeStr !== undefined) {
        if (!/^\d+$/.test(paxSizeStr)) {
          emitError("INVALID_CONTAINER", "Invalid PAX size attribute in TAR archive.")
          fatalContainerError = true
          return freshHeaderState()
        }
        const parsedPaxSize = Number(paxSizeStr)
        if (!Number.isSafeInteger(parsedPaxSize) || parsedPaxSize < 0) {
          emitError("INVALID_CONTAINER", "PAX size attribute exceeds safe integer range.")
          fatalContainerError = true
          return freshHeaderState()
        }
        entrySize = parsedPaxSize
      }

      const entryPath = paxPath ?? ustarPath
      if (maxEntries !== undefined && entryCount + 1 > maxEntries) {
        emitError(
          "IMPORT_LIMIT_EXCEEDED",
          `Archive entry count exceeds configured limit (${maxEntries}).`,
        )
        fatalContainerError = true
        return freshHeaderState()
      }
      if (!isSafeArchivePath(entryPath)) {
        emitError(
          "UNSAFE_ARCHIVE_PATH",
          "Archive entry path violates containment or safety rules.",
        )
      } else if (seenPaths.has(entryPath)) {
        emitError(
          "DUPLICATE_ARCHIVE_PATH",
          `Archive contains duplicate entry path "${entryPath}".`,
          entryPath,
        )
      } else {
        seenPaths.add(entryPath)
      }

      const shouldCapture = captureSet?.has(entryPath) ?? false
      let captureBuf: Uint8Array | null = null
      if (shouldCapture) {
        if (entrySize > maxCapture) {
          emitError(
            "INVALID_CONTAINER",
            `Metadata entry "${entryPath}" exceeds maximum allowed size (${maxCapture} bytes).`,
            entryPath,
          )
          fatalContainerError = true
          return freshHeaderState()
        }
        captureBuf = new Uint8Array(entrySize)
      }

      const hasher = createSha256()
      const padRemaining = (TAR_BLOCK_SIZE - (entrySize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE

      if (entrySize === 0) {
        await options?.onEntryStart?.({
          path: entryPath,
          declaredSize: 0,
          usedPaxSize,
          usedPaxPath,
        })
        const scanned: ScannedPaxTarEntry = {
          path: entryPath,
          byteLength: 0,
          sha256: hasher.digestHex(),
          usedPaxSize,
          usedPaxPath,
          ...(captureBuf ? { contentBytes: captureBuf } : {}),
        }
        entryCount += 1
        if (retainEntries) entries.push(scanned)
        await options?.onEntryEnd?.(scanned)
        options?.onEntry?.(scanned)
        return freshHeaderState()
      }

      await options?.onEntryStart?.({
        path: entryPath,
        declaredSize: entrySize,
        usedPaxSize,
        usedPaxPath,
      })

      return {
        kind: "file",
        path: entryPath,
        declaredSize: entrySize,
        remaining: entrySize,
        padRemaining,
        hasher,
        usedPaxSize,
        usedPaxPath,
        captureBuf,
        captureFilled: 0,
      }
    }

    // Directory entries ('5') are tolerated only if size === 0 AND resolved path is safe
    if (typeFlag === 0x35 && ustarSize === 0) {
      const effectivePax = pendingPax
      pendingPax = null
      const rawDirPath = effectivePax?.path ?? globalPax.path ?? ustarPath
      const normalizedDirPath = rawDirPath.replace(/\/+$/, "")
      if (!normalizedDirPath || !isSafeArchivePath(normalizedDirPath)) {
        emitError(
          "UNSAFE_ARCHIVE_PATH",
          "Archive directory entry path violates containment or safety rules.",
        )
      }
      return freshHeaderState()
    }

    emitError(
      "INVALID_CONTAINER",
      `Unsupported TAR entry typeflag 0x${typeFlag.toString(16)} in portable project bundle.`,
    )
    fatalContainerError = true
    return freshHeaderState()
  }

  for await (const chunk of chunks) {
    if (chunk.byteLength === 0) continue
    archiveHasher.update(chunk)
    archiveByteLength += chunk.byteLength
    if (
      maxArchiveBytes !== undefined &&
      archiveByteLength > maxArchiveBytes
    ) {
      emitError(
        "IMPORT_LIMIT_EXCEEDED",
        `Archive byte length (${archiveByteLength} bytes) exceeds configured limit (${maxArchiveBytes} bytes).`,
      )
      fatalContainerError = true
      break
    }
    if (fatalContainerError) continue

    let offset = 0
    while (offset < chunk.byteLength && !fatalContainerError) {
      if (state.kind === "header") {
        const take = Math.min(TAR_BLOCK_SIZE - state.filled, chunk.byteLength - offset)
        state.buf.set(chunk.subarray(offset, offset + take), state.filled)
        state.filled += take
        offset += take
        if (state.filled === TAR_BLOCK_SIZE) {
          state = await processHeaderBlock(state.buf, state.zeroBlocks)
        }
      } else if (state.kind === "pax") {
        const take = Math.min(state.remaining, chunk.byteLength - offset)
        state.buf.set(chunk.subarray(offset, offset + take), state.filled)
        state.filled += take
        state.remaining -= take
        offset += take
        if (state.remaining === 0) {
          const parsed = parsePaxRecords(state.buf)
          if (!parsed.ok) {
            emitError("INVALID_CONTAINER", parsed.message)
            fatalContainerError = true
            break
          }
          if (state.global) {
            globalPax = { ...globalPax, ...parsed.attrs }
          } else {
            pendingPax = { ...(pendingPax ?? {}), ...parsed.attrs }
          }
          if (state.padRemaining > 0) {
            state = { kind: "pad", remaining: state.padRemaining }
          } else {
            state = {
              kind: "header",
              buf: new Uint8Array(TAR_BLOCK_SIZE),
              filled: 0,
              zeroBlocks: 0,
            }
          }
        }
      } else if (state.kind === "file") {
        const take = Math.min(state.remaining, chunk.byteLength - offset)
        const slice = chunk.subarray(offset, offset + take)
        state.hasher.update(slice)
        if (state.captureBuf) {
          state.captureBuf.set(slice, state.captureFilled)
          state.captureFilled += take
        }
        await options?.onEntryChunk?.(state.path, slice)
        state.remaining -= take
        offset += take
        if (state.remaining === 0) {
          const scanned: ScannedPaxTarEntry = {
            path: state.path,
            byteLength: state.declaredSize,
            sha256: state.hasher.digestHex(),
            usedPaxSize: state.usedPaxSize,
            usedPaxPath: state.usedPaxPath,
            ...(state.captureBuf ? { contentBytes: state.captureBuf } : {}),
          }
          entryCount += 1
          if (retainEntries) entries.push(scanned)
          await options?.onEntryEnd?.(scanned)
          options?.onEntry?.(scanned)

          if (state.padRemaining > 0) {
            state = { kind: "pad", remaining: state.padRemaining }
          } else {
            state = {
              kind: "header",
              buf: new Uint8Array(TAR_BLOCK_SIZE),
              filled: 0,
              zeroBlocks: 0,
            }
          }
        }
      } else if (state.kind === "pad") {
        const take = Math.min(state.remaining, chunk.byteLength - offset)
        state.remaining -= take
        offset += take
        if (state.remaining === 0) {
          state = {
            kind: "header",
            buf: new Uint8Array(TAR_BLOCK_SIZE),
            filled: 0,
            zeroBlocks: 0,
          }
        }
      }
    }
  }

  if (!fatalContainerError) {
    if (state.kind !== "header") {
      emitError("INVALID_CONTAINER", "TAR archive ended unexpectedly mid-entry.")
    } else if (state.filled !== 0) {
      emitError("INVALID_CONTAINER", "TAR archive ended with a partial 512-byte header block.")
    } else if (archiveByteLength === 0) {
      emitError("INVALID_CONTAINER", "TAR archive is empty (0 bytes).")
    } else if (state.zeroBlocks < 2) {
      emitError(
        "INVALID_CONTAINER",
        "TAR archive is missing the required 1024-byte (two zero blocks) EOF trailer.",
      )
    } else if (pendingPax !== null) {
      emitError(
        "INVALID_CONTAINER",
        "Dangling PAX extended header at end of TAR archive without a target entry.",
      )
    }
  }

  return {
    ok: issues.length === 0,
    archiveSha256: archiveHasher.digestHex(),
    archiveByteLength,
    entryCount,
    entries,
    issues,
  }
}

// --- Offline Manifest Closure, Acyclic DAG, Asset Integrity & Redaction Verifier ---

export interface ArchiveFileDigest {
  readonly path: string
  readonly sha256: string
  readonly byteLength: number
}

export function verifyProjectBundleManifest(params: {
  readonly rawManifest: unknown
  readonly archiveFiles: readonly ArchiveFileDigest[]
  readonly archiveSha256: string
  readonly archiveByteLength: number
  readonly containerIssues?: readonly ProjectBundleVerifyIssue[]
  readonly createSha256?: CreateSha256Hasher
  readonly now?: () => string
}): ProjectBundleVerifyReport {
  const verifiedAt = (params.now ?? (() => new Date().toISOString()))()
  const issues: ProjectBundleVerifyIssue[] = [...(params.containerIssues ?? [])]

  const emptyCounts = {
    tarEntries: params.archiveFiles.length,
    artifacts: 0,
    revisions: 0,
    assets: 0,
    totalAssetBytes: 0,
    drafts: 0,
    sourceReviews: 0,
    sourceReviewEvents: 0,
    sourceApprovedHeads: 0,
    comments: 0,
    commentReplies: 0,
    archivedResearchRuns: 0,
    licensesAndProvenance: 0,
  }

  // 1. Version check first (D02 forward-compatibility rule)
  const versionCheck = checkSchemaVersion(params.rawManifest, SCHEMA_VERSION)
  if (!versionCheck.ok) {
    issues.push({
      code:
        versionCheck.code === "UNSUPPORTED_SCHEMA_VERSION"
          ? "UNSUPPORTED_SCHEMA_VERSION"
          : "INVALID_MANIFEST_SCHEMA",
      severity: "error",
      path: PROJECT_PACKAGE_MANIFEST_PATH,
      message: versionCheck.message,
    })
    return ProjectBundleVerifyReportSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      format: PROJECT_PACKAGE_FORMAT_ID,
      formatVersion: null,
      exportSnapshotId: null,
      sourceWorkspaceId: null,
      sourceProjectId: null,
      projectName: null,
      entrySceneRef: null,
      entryScenePkgRef: null,
      archiveSha256: params.archiveSha256,
      archiveByteLength: params.archiveByteLength,
      manifestDigestSha256: null,
      counts: emptyCounts,
      issues: issues.map(sanitizeVerifyIssue),
      verifiedAt,
    })
  }

  // 2. Scan raw manifest for redaction/privacy violations BEFORE schema parsing drops anything
  issues.push(...scanManifestForRedactionViolations(params.rawManifest))

  // 3. Validate manifest schema
  const parsed = ProjectPackageManifestSchema.safeParse(params.rawManifest)
  if (!parsed.success) {
    for (const zodIssue of parsed.error.issues.slice(0, 20)) {
      const rawPath = zodIssue.path.map(String).join(".") || PROJECT_PACKAGE_MANIFEST_PATH
      issues.push(
        sanitizeVerifyIssue({
          code: "INVALID_MANIFEST_SCHEMA",
          severity: "error",
          path: rawPath,
          message: zodIssue.message,
        }),
      )
    }
    return ProjectBundleVerifyReportSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      format: PROJECT_PACKAGE_FORMAT_ID,
      formatVersion: null,
      exportSnapshotId: null,
      sourceWorkspaceId: null,
      sourceProjectId: null,
      projectName: null,
      entrySceneRef: null,
      entryScenePkgRef: null,
      archiveSha256: params.archiveSha256,
      archiveByteLength: params.archiveByteLength,
      manifestDigestSha256: null,
      counts: emptyCounts,
      issues: issues.map(sanitizeVerifyIssue),
      verifiedAt,
    })
  }

  const manifest: ProjectPackageManifest = parsed.data

  // 4. Verify manifestDigestSha256 against canonical JSON of the raw manifest object
  const computedDigest = computeManifestDigestSha256(
    params.rawManifest as Record<string, unknown>,
    params.createSha256,
  )
  if (computedDigest !== manifest.manifestDigestSha256) {
    issues.push({
      code: "MANIFEST_DIGEST_MISMATCH",
      severity: "error",
      path: "manifest.manifestDigestSha256",
      message: `Manifest digest mismatch: expected ${manifest.manifestDigestSha256}, computed ${computedDigest}.`,
    })
  }

  // 5. Verify global pkgRef uniqueness across all record tables
  const allPkgRefs = new Set<string>()
  const artifactRefs = new Set<string>()
  const revisionByRef = new Map<string, ProjectPackageManifest["revisions"][number]>()
  const assetByRef = new Map<string, ProjectPackageManifest["assets"][number]>()
  const draftRefs = new Set<string>()
  const validationRefs = new Set<string>()
  const reviewRefs = new Set<string>()
  const commentRefs = new Set<string>()
  const runRefs = new Set<string>()

  const registerPkgRef = (pkgRef: string, kindSet?: Set<string>): void => {
    if (allPkgRefs.has(pkgRef)) {
      issues.push({
        code: "DUPLICATE_PKG_REF",
        severity: "error",
        pkgRef,
        message: `Duplicate package-local reference "${pkgRef}" in manifest.`,
      })
      return
    }
    allPkgRefs.add(pkgRef)
    kindSet?.add(pkgRef)
  }

  for (const a of manifest.artifacts) registerPkgRef(a.pkgRef, artifactRefs)
  for (const r of manifest.revisions) {
    registerPkgRef(r.pkgRef)
    revisionByRef.set(r.pkgRef, r)
  }
  const seenAssetSha256 = new Set<string>()
  for (const asset of manifest.assets) {
    registerPkgRef(asset.pkgRef)
    assetByRef.set(asset.pkgRef, asset)
    if (seenAssetSha256.has(asset.sha256)) {
      issues.push({
        code: "DUPLICATE_ASSET_SHA256",
        severity: "error",
        pkgRef: asset.pkgRef,
        message: `Asset SHA-256 ${asset.sha256} appears multiple times; assets must be deduplicated by digest.`,
      })
    } else {
      seenAssetSha256.add(asset.sha256)
    }
  }
  for (const d of manifest.drafts) registerPkgRef(d.pkgRef, draftRefs)
  for (const v of manifest.validationReports) registerPkgRef(v.pkgRef, validationRefs)
  for (const rv of manifest.sourceReviews) registerPkgRef(rv.pkgRef, reviewRefs)
  for (const re of manifest.sourceReviewEvents) registerPkgRef(re.pkgRef)
  for (const ah of manifest.sourceApprovedHeads) registerPkgRef(ah.pkgRef)
  for (const c of manifest.comments) registerPkgRef(c.pkgRef, commentRefs)
  for (const cr of manifest.commentReplies) registerPkgRef(cr.pkgRef)
  for (const run of manifest.archivedResearchRuns) registerPkgRef(run.pkgRef, runRefs)

  const assertRefExists = (
    ref: string | null | undefined,
    expectedSet: { has(key: string): boolean },
    contextPath: string,
  ): void => {
    if (!ref) return
    if (!expectedSet.has(ref)) {
      issues.push({
        code: "DANGLING_PKG_REF",
        severity: "error",
        path: contextPath,
        pkgRef: ref,
        message: `Dangling package reference "${ref}" at ${contextPath}.`,
      })
    }
  }

  // 6. Verify complete pkgRef closure across all tables
  if (manifest.entryScenePkgRef) {
    assertRefExists(manifest.entryScenePkgRef, revisionByRef, "manifest.entryScenePkgRef")
    const entryRev = revisionByRef.get(manifest.entryScenePkgRef)
    if (entryRev && entryRev.kind !== "scene") {
      issues.push({
        code: "DANGLING_PKG_REF",
        severity: "error",
        path: "manifest.entryScenePkgRef",
        pkgRef: manifest.entryScenePkgRef,
        message: `entryScenePkgRef "${manifest.entryScenePkgRef}" points to kind "${entryRev.kind}", expected "scene".`,
      })
    }
  }

  for (const lic of manifest.licensesAndProvenance) {
    assertRefExists(lic.subjectPkgRef, revisionByRef, `licensesAndProvenance.${lic.subjectPkgRef}`)
  }

  for (const art of manifest.artifacts) {
    assertRefExists(art.latestRevisionPkgRef, revisionByRef, `${art.pkgRef}.latestRevisionPkgRef`)
    assertRefExists(art.approvedRevisionPkgRef, revisionByRef, `${art.pkgRef}.approvedRevisionPkgRef`)
  }

  for (const rev of manifest.revisions) {
    assertRefExists(rev.artifactPkgRef, artifactRefs, `${rev.pkgRef}.artifactPkgRef`)
    assertRefExists(rev.parentRevisionPkgRef, revisionByRef, `${rev.pkgRef}.parentRevisionPkgRef`)
    assertRefExists(rev.restoredFromPkgRef, revisionByRef, `${rev.pkgRef}.restoredFromPkgRef`)
    for (const edge of rev.sourceEdges) {
      assertRefExists(edge.targetPkgRef, revisionByRef, `${rev.pkgRef}.sourceEdges`)
    }
    for (const binding of rev.assetBindings) {
      assertRefExists(binding.assetPkgRef, assetByRef, `${rev.pkgRef}.assetBindings`)
      const asset = assetByRef.get(binding.assetPkgRef)
      if (asset && asset.sha256 !== binding.sha256) {
        issues.push({
          code: "ASSET_SHA256_MISMATCH",
          severity: "error",
          pkgRef: binding.assetPkgRef,
          message: `Revision ${rev.pkgRef} asset binding SHA-256 disagrees with asset entry ${binding.assetPkgRef}.`,
        })
      }
    }
  }

  for (const asset of manifest.assets) {
    for (const refBy of asset.referencedBy) {
      assertRefExists(refBy, allPkgRefs, `${asset.pkgRef}.referencedBy`)
    }
  }

  for (const draft of manifest.drafts) {
    assertRefExists(draft.artifactPkgRef, artifactRefs, `${draft.pkgRef}.artifactPkgRef`)
    assertRefExists(draft.baseRevisionPkgRef, revisionByRef, `${draft.pkgRef}.baseRevisionPkgRef`)
    assertRefExists(draft.baseApprovedRevisionPkgRef, revisionByRef, `${draft.pkgRef}.baseApprovedRevisionPkgRef`)
    assertRefExists(draft.headRevisionPkgRef, revisionByRef, `${draft.pkgRef}.headRevisionPkgRef`)
    assertRefExists(draft.adoptedFromReviewPkgRef, reviewRefs, `${draft.pkgRef}.adoptedFromReviewPkgRef`)
    assertRefExists(draft.adoptedFromCandidatePkgRef, revisionByRef, `${draft.pkgRef}.adoptedFromCandidatePkgRef`)
    assertRefExists(draft.commentPkgRef, commentRefs, `${draft.pkgRef}.commentPkgRef`)
  }

  for (const val of manifest.validationReports) {
    assertRefExists(val.candidateRevisionPkgRef, revisionByRef, `${val.pkgRef}.candidateRevisionPkgRef`)
  }

  for (const rv of manifest.sourceReviews) {
    assertRefExists(rv.draftPkgRef, draftRefs, `${rv.pkgRef}.draftPkgRef`)
    assertRefExists(rv.artifactPkgRef, artifactRefs, `${rv.pkgRef}.artifactPkgRef`)
    assertRefExists(rv.baseRevisionPkgRef, revisionByRef, `${rv.pkgRef}.baseRevisionPkgRef`)
    assertRefExists(rv.baseApprovedRevisionPkgRef, revisionByRef, `${rv.pkgRef}.baseApprovedRevisionPkgRef`)
    assertRefExists(rv.comparisonBaselinePkgRef, revisionByRef, `${rv.pkgRef}.comparisonBaselinePkgRef`)
    assertRefExists(rv.candidateRevisionPkgRef, revisionByRef, `${rv.pkgRef}.candidateRevisionPkgRef`)
    assertRefExists(rv.validationReportPkgRef, validationRefs, `${rv.pkgRef}.validationReportPkgRef`)
  }

  for (const evt of manifest.sourceReviewEvents) {
    assertRefExists(evt.reviewPkgRef, reviewRefs, `${evt.pkgRef}.reviewPkgRef`)
    assertRefExists(evt.validationReportPkgRef, validationRefs, `${evt.pkgRef}.validationReportPkgRef`)
  }

  for (const ah of manifest.sourceApprovedHeads) {
    assertRefExists(ah.artifactPkgRef, artifactRefs, `${ah.pkgRef}.artifactPkgRef`)
    assertRefExists(ah.approvedRevisionPkgRef, revisionByRef, `${ah.pkgRef}.approvedRevisionPkgRef`)
    assertRefExists(ah.reviewPkgRef, reviewRefs, `${ah.pkgRef}.reviewPkgRef`)
  }

  for (const comment of manifest.comments) {
    assertRefExists(comment.volumeRevisionPkgRef, revisionByRef, `${comment.pkgRef}.volumeRevisionPkgRef`)
    assertRefExists(comment.targetRevisionPkgRef, revisionByRef, `${comment.pkgRef}.targetRevisionPkgRef`)
    assertRefExists(comment.observationImageAssetPkgRef, assetByRef, `${comment.pkgRef}.observationImageAssetPkgRef`)
  }

  for (const reply of manifest.commentReplies) {
    assertRefExists(reply.commentPkgRef, commentRefs, `${reply.pkgRef}.commentPkgRef`)
    assertRefExists(reply.candidateRevisionPkgRef, revisionByRef, `${reply.pkgRef}.candidateRevisionPkgRef`)
    assertRefExists(reply.reviewPkgRef, reviewRefs, `${reply.pkgRef}.reviewPkgRef`)
    for (const ev of reply.evidenceRefs) {
      assertRefExists(ev.artifactRevisionPkgRef, revisionByRef, `${reply.pkgRef}.evidenceRefs`)
      assertRefExists(ev.assetPkgRef, assetByRef, `${reply.pkgRef}.evidenceRefs`)
    }
  }

  for (const run of manifest.archivedResearchRuns) {
    assertRefExists(run.derivedFromRunPkgRef, runRefs, `${run.pkgRef}.derivedFromRunPkgRef`)
    assertRefExists(run.commentPkgRef, commentRefs, `${run.pkgRef}.commentPkgRef`)
    assertRefExists(
      run.latestArchiveManifestRevisionPkgRef,
      revisionByRef,
      `${run.pkgRef}.latestArchiveManifestRevisionPkgRef`,
    )
    for (const mRef of run.archiveManifestRevisionPkgRefs) {
      assertRefExists(mRef, revisionByRef, `${run.pkgRef}.archiveManifestRevisionPkgRefs`)
    }
    for (const rvRef of run.linkedReviewPkgRefs) {
      assertRefExists(rvRef, reviewRefs, `${run.pkgRef}.linkedReviewPkgRefs`)
    }
  }

  // 7. Verify revision dependency graph (parentRevision + restoredFrom + sourceEdges) is acyclic
  const visitState = new Map<string, 0 | 1 | 2>() // 0=unvisited, 1=visiting, 2=done
  const detectCycle = (ref: string): void => {
    const st = visitState.get(ref) ?? 0
    if (st === 2) return
    if (st === 1) {
      issues.push({
        code: "REVISION_GRAPH_CYCLE",
        severity: "error",
        pkgRef: ref,
        message: `Cycle detected in revision lineage / source dependency graph at "${ref}".`,
      })
      return
    }
    visitState.set(ref, 1)
    const rev = revisionByRef.get(ref)
    if (rev) {
      if (rev.parentRevisionPkgRef && revisionByRef.has(rev.parentRevisionPkgRef)) {
        detectCycle(rev.parentRevisionPkgRef)
      }
      if (rev.restoredFromPkgRef && revisionByRef.has(rev.restoredFromPkgRef)) {
        detectCycle(rev.restoredFromPkgRef)
      }
      for (const edge of rev.sourceEdges) {
        if (revisionByRef.has(edge.targetPkgRef)) {
          detectCycle(edge.targetPkgRef)
        }
      }
    }
    visitState.set(ref, 2)
  }
  for (const rev of manifest.revisions) {
    detectCycle(rev.pkgRef)
  }

  // 8. Verify every asset in manifest exists in TAR archive with exact SHA-256 and byteLength,
  //    and no unreferenced rogue files exist in the TAR archive!
  const archiveByPath = new Map<string, ArchiveFileDigest>()
  for (const file of params.archiveFiles) {
    archiveByPath.set(file.path, file)
  }
  const expectedArchivePaths = new Set<string>([PROJECT_PACKAGE_MANIFEST_PATH])

  let totalAssetBytes = 0
  for (const asset of manifest.assets) {
    totalAssetBytes += asset.byteLength
    expectedArchivePaths.add(asset.archivePath)
    const archived = archiveByPath.get(asset.archivePath)
    if (!archived) {
      issues.push({
        code: "MISSING_ARCHIVE_ASSET",
        severity: "error",
        path: asset.archivePath,
        pkgRef: asset.pkgRef,
        message: `Referenced asset "${asset.pkgRef}" is missing from archive at "${asset.archivePath}".`,
      })
      continue
    }
    if (archived.byteLength !== asset.byteLength) {
      issues.push({
        code: "ASSET_BYTE_LENGTH_MISMATCH",
        severity: "error",
        path: asset.archivePath,
        pkgRef: asset.pkgRef,
        message: `Asset "${asset.pkgRef}" byteLength mismatch: expected ${asset.byteLength}, actual ${archived.byteLength}.`,
      })
    }
    if (archived.sha256 !== asset.sha256) {
      issues.push({
        code: "ASSET_SHA256_MISMATCH",
        severity: "error",
        path: asset.archivePath,
        pkgRef: asset.pkgRef,
        message: `Asset "${asset.pkgRef}" SHA-256 mismatch: expected ${asset.sha256}, actual ${archived.sha256}.`,
      })
    }
  }

  for (const file of params.archiveFiles) {
    if (!isSafeArchivePath(file.path)) {
      if (!issues.some((i) => i.code === "UNSAFE_ARCHIVE_PATH")) {
        issues.push({
          code: "UNSAFE_ARCHIVE_PATH",
          severity: "error",
          message: "Archive entry path violates containment or safety rules.",
        })
      }
      continue
    }
    if (!expectedArchivePaths.has(file.path)) {
      issues.push({
        code: "UNREFERENCED_ARCHIVE_ENTRY",
        severity: "error",
        path: file.path,
        message: `Archive contains unreferenced entry "${file.path}" not declared in manifest.json.`,
      })
    }
  }

  // 8b. Verify spatial regular-grid consistency & replayable checkpoint/patch/evidence asset bindings
  const GRID_TOLERANCE = 1e-5
  const gridsAlign = (a: RegularGrid, b: RegularGrid): boolean => {
    if (a.spatial.frameId !== b.spatial.frameId) return false
    if (a.storageOrder !== b.storageOrder) return false
    if (
      a.dimensionsXYZ[0] !== b.dimensionsXYZ[0] ||
      a.dimensionsXYZ[1] !== b.dimensionsXYZ[1] ||
      a.dimensionsXYZ[2] !== b.dimensionsXYZ[2]
    ) {
      return false
    }
    for (let i = 0; i < 16; i += 1) {
      if (Math.abs(a.voxelToWorld[i] - b.voxelToWorld[i]) > GRID_TOLERANCE) {
        return false
      }
    }
    return true
  }

  const revBySourceKey = new Map<string, ProjectPackageManifest["revisions"][number]>()
  const assetBySourceId = new Map<string, ProjectPackageManifest["assets"][number]>()
  const assetBySha256 = new Map<string, ProjectPackageManifest["assets"][number]>()
  for (const rev of manifest.revisions) {
    revBySourceKey.set(`${rev.sourceArtifactId}@${rev.sourceRevision}`, rev)
  }
  for (const asset of manifest.assets) {
    assetBySha256.set(asset.sha256, asset)
    for (const srcId of asset.sourceAssetIds) {
      assetBySourceId.set(srcId, asset)
    }
  }

  const validatedGridByRevPkgRef = new Map<string, RegularGrid>()
  for (const rev of manifest.revisions) {
    const rawGrid = rev.payload.regularGrid ?? rev.payload.grid
    if (rawGrid !== undefined) {
      const parsedGrid = RegularGridSchema.safeParse(rawGrid)
      if (!parsedGrid.success) {
        issues.push({
          code: "INVALID_SPATIAL_GRID",
          severity: "error",
          pkgRef: rev.pkgRef,
          path: `${rev.pkgRef}.payload.regularGrid`,
          message: `Revision "${rev.pkgRef}" declares an invalid RegularGrid: ${parsedGrid.error.issues[0]?.message ?? "invalid geometry"}.`,
        })
      } else {
        validatedGridByRevPkgRef.set(rev.pkgRef, parsedGrid.data)
      }
    }
  }

  for (const rev of manifest.revisions) {
    const revAssetIds = new Set(rev.assetBindings.map((b) => b.sourceAssetId))
    const revAssetShas = new Set(rev.assetBindings.map((b) => b.sha256))

    // Volume compute asset check
    if (rev.kind === "volume" && typeof rev.payload.computeAssetId === "string") {
      const computeId = rev.payload.computeAssetId
      if (!revAssetIds.has(computeId) && !assetBySourceId.has(computeId)) {
        issues.push({
          code: "MISSING_REPLAY_DEPENDENCY",
          severity: "error",
          pkgRef: rev.pkgRef,
          path: `${rev.pkgRef}.payload.computeAssetId`,
          message: `Volume revision "${rev.pkgRef}" references missing computeAssetId "${computeId}".`,
        })
      }
    }

    // Segmentation spatial grid alignment + checkpoint & patch replay asset checks
    if (rev.kind === "segmentation") {
      const segGrid = validatedGridByRevPkgRef.get(rev.pkgRef)
      const targetVolRef = ArtifactRefSchema.safeParse(
        rev.payload.targetVolume ?? rev.payload.volumeRef,
      )
      if (segGrid && targetVolRef.success) {
        const targetVolRev = revBySourceKey.get(
          `${targetVolRef.data.id}@${targetVolRef.data.revision}`,
        )
        const targetVolGrid = targetVolRev
          ? validatedGridByRevPkgRef.get(targetVolRev.pkgRef)
          : undefined

        const isVerifiedResampledSegmentation = ((): boolean => {
          if (!targetVolGrid) return false
          // Invariant 1: provenance.operationId must be "spatial.resample" or a Core async job op-<hex>
          const opId = rev.provenance.operationId
          if (
            opId !== "spatial.resample" &&
            !CORE_ASYNC_JOB_OPERATION_ID_RE.test(opId)
          ) {
            return false
          }
          // Invariant 2: resampleMetadata must declare spatial.resample.* algorithmId & version
          const rawMeta = rev.payload.resampleMetadata
          if (
            rawMeta === null ||
            typeof rawMeta !== "object" ||
            Array.isArray(rawMeta)
          ) {
            return false
          }
          const resampleMeta = rawMeta as Record<string, unknown>
          if (
            typeof resampleMeta.algorithmId !== "string" ||
            !resampleMeta.algorithmId.startsWith("spatial.resample.") ||
            typeof resampleMeta.algorithmVersion !== "string" ||
            resampleMeta.algorithmVersion.trim().length === 0
          ) {
            return false
          }
          // Invariant 3: sourceKind must be "segmentation"
          if (resampleMeta.sourceKind !== "segmentation") {
            return false
          }
          // Invariant 4: source must parse as ArtifactRef, resolve to a segmentation revision,
          // and be explicitly linked in rev.sourceEdges
          const sourceRefParsed = ArtifactRefSchema.safeParse(resampleMeta.source)
          if (!sourceRefParsed.success) {
            return false
          }
          const sourceRef = sourceRefParsed.data
          const sourceSegRev = revBySourceKey.get(
            `${sourceRef.id}@${sourceRef.revision}`,
          )
          if (!sourceSegRev || sourceSegRev.kind !== "segmentation") {
            return false
          }
          const hasMatchingSourceEdge = rev.sourceEdges.some(
            (edge) =>
              edge.sourceArtifactId === sourceRef.id &&
              edge.sourceRevision === sourceRef.revision,
          )
          if (!hasMatchingSourceEdge) {
            return false
          }
          // Invariant 5: binary mask resampling requires nearest interpolation & outsideValue === 0
          if (
            resampleMeta.interpolation !== "nearest" ||
            resampleMeta.outsideValue !== 0
          ) {
            return false
          }
          // Invariant 6: if targetGridArtifact is declared, it must be a valid ArtifactRef
          // and align with segGrid when present with a validated grid
          if (
            resampleMeta.targetGridArtifact !== undefined &&
            resampleMeta.targetGridArtifact !== null
          ) {
            const tgParsed = ArtifactRefSchema.safeParse(
              resampleMeta.targetGridArtifact,
            )
            if (!tgParsed.success) {
              return false
            }
            const tgRev = revBySourceKey.get(
              `${tgParsed.data.id}@${tgParsed.data.revision}`,
            )
            const tgGrid = tgRev
              ? validatedGridByRevPkgRef.get(tgRev.pkgRef)
              : undefined
            if (tgGrid && !gridsAlign(segGrid, tgGrid)) {
              return false
            }
          }
          // Invariant 7: frame consistency — any frameId change requires a valid non-empty transform chain
          const sourceSegGrid = validatedGridByRevPkgRef.get(sourceSegRev.pkgRef)
          const frameDiffersFromTargetVol =
            segGrid.spatial.frameId !== targetVolGrid.spatial.frameId
          const frameDiffersFromSourceSeg =
            sourceSegGrid !== undefined &&
            segGrid.spatial.frameId !== sourceSegGrid.spatial.frameId
          if (frameDiffersFromTargetVol || frameDiffersFromSourceSeg) {
            const rawTransform = resampleMeta.transform
            if (
              rawTransform === null ||
              typeof rawTransform !== "object" ||
              Array.isArray(rawTransform)
            ) {
              return false
            }
            const resolvedSummary =
              SpatialResolvedTransformSummarySchema.safeParse(rawTransform)
            const explicitSpec =
              SpatialExplicitTransformSpecSchema.safeParse(rawTransform)
            const hasNonEmptyResolved =
              resolvedSummary.success &&
              resolvedSummary.data.transformCount > 0 &&
              resolvedSummary.data.appliedTransforms.length > 0
            const hasNonEmptyExplicit =
              explicitSpec.success &&
              explicitSpec.data.transforms.length > 0
            if (!hasNonEmptyResolved && !hasNonEmptyExplicit) {
              return false
            }
          }
          return true
        })()

        if (
          !isVerifiedResampledSegmentation &&
          targetVolGrid &&
          !gridsAlign(segGrid, targetVolGrid)
        ) {
          issues.push({
            code: "INVALID_SPATIAL_GRID",
            severity: "error",
            pkgRef: rev.pkgRef,
            path: `${rev.pkgRef}.payload.regularGrid`,
            message: `Segmentation "${rev.pkgRef}" RegularGrid does not align with target volume "${targetVolRev!.pkgRef}".`,
          })
        }
      }

      if (Array.isArray(rev.payload.segments)) {
        for (const rawSeg of rev.payload.segments) {
          if (rawSeg === null || typeof rawSeg !== "object") continue
          const seg = rawSeg as Record<string, unknown>
          const ckptIdx =
            seg.checkpointIndex !== null && typeof seg.checkpointIndex === "object"
              ? (seg.checkpointIndex as Record<string, unknown>)
              : null
          const isEmpty = ckptIdx?.empty === true
          if (ckptIdx && !isEmpty) {
            const ckptAssetId =
              typeof seg.checkpointAssetId === "string" ? seg.checkpointAssetId : null
            const ckptAssetObj =
              seg.checkpointAsset !== null && typeof seg.checkpointAsset === "object"
                ? (seg.checkpointAsset as Record<string, unknown>)
                : null
            const ckptSha =
              typeof ckptAssetObj?.sha256 === "string" ? ckptAssetObj.sha256 : null
            const resolvedAsset =
              (ckptAssetId ? assetBySourceId.get(ckptAssetId) : undefined) ??
              (ckptSha ? assetBySha256.get(ckptSha) : undefined)
            if (!resolvedAsset) {
              issues.push({
                code: "MISSING_REPLAY_DEPENDENCY",
                severity: "error",
                pkgRef: rev.pkgRef,
                path: `${rev.pkgRef}.payload.segments`,
                message: `Segmentation "${rev.pkgRef}" non-empty segment "${String(seg.segmentId ?? "unknown")}" is missing its mask checkpoint asset in the archive.`,
              })
            } else {
              if (ckptSha && resolvedAsset.sha256 !== ckptSha) {
                issues.push({
                  code: "ASSET_SHA256_MISMATCH",
                  severity: "error",
                  pkgRef: resolvedAsset.pkgRef,
                  message: `Segment "${String(seg.segmentId ?? "unknown")}" checkpoint SHA-256 disagrees with archive asset "${resolvedAsset.pkgRef}".`,
                })
              }
              const minBytes =
                typeof ckptIdx.payloadByteLength === "number"
                  ? ckptIdx.payloadByteLength
                  : 0
              if (resolvedAsset.byteLength < minBytes) {
                issues.push({
                  code: "ASSET_BYTE_LENGTH_MISMATCH",
                  severity: "error",
                  pkgRef: resolvedAsset.pkgRef,
                  message: `Segment "${String(seg.segmentId ?? "unknown")}" checkpoint asset is truncated (${resolvedAsset.byteLength} < ${minBytes}).`,
                })
              }
            }
          }
        }
      }

      // Check declared edit patch references (patchAssetId / patchAsset / patches[])
      const checkPatchRef = (rawPatchId: unknown, rawPatchSha: unknown, fieldPath: string) => {
        const patchId = typeof rawPatchId === "string" ? rawPatchId : null
        const patchSha = typeof rawPatchSha === "string" ? rawPatchSha : null
        if (!patchId && !patchSha) return
        const foundByBinding =
          (patchId !== null && revAssetIds.has(patchId)) ||
          (patchSha !== null && revAssetShas.has(patchSha))
        const foundGlobal =
          (patchId !== null && assetBySourceId.has(patchId)) ||
          (patchSha !== null && assetBySha256.has(patchSha))
        if (!foundByBinding && !foundGlobal) {
          issues.push({
            code: "MISSING_REPLAY_DEPENDENCY",
            severity: "error",
            pkgRef: rev.pkgRef,
            path: fieldPath,
            message: `Segmentation "${rev.pkgRef}" references missing patch asset at "${fieldPath}".`,
          })
        }
      }
      if (typeof rev.payload.patchAssetId === "string") {
        const patchObj =
          rev.payload.patchAsset !== null && typeof rev.payload.patchAsset === "object"
            ? (rev.payload.patchAsset as Record<string, unknown>)
            : null
        checkPatchRef(rev.payload.patchAssetId, patchObj?.sha256, `${rev.pkgRef}.payload.patchAssetId`)
      }
      if (Array.isArray(rev.payload.patches)) {
        rev.payload.patches.forEach((rawPatch, idx) => {
          if (rawPatch === null || typeof rawPatch !== "object") return
          const p = rawPatch as Record<string, unknown>
          checkPatchRef(
            p.patchAssetId ?? p.assetId,
            p.sha256 ?? p.patchSha256,
            `${rev.pkgRef}.payload.patches[${idx}]`,
          )
        })
      }
    }

    // Archived research-run pinned observation evidence assets must be present in archive
    if (
      rev.kind === "research-run" &&
      Array.isArray(rev.payload.observationEvidence)
    ) {
      rev.payload.observationEvidence.forEach((rawEv, idx) => {
        if (rawEv === null || typeof rawEv !== "object") return
        const ev = rawEv as Record<string, unknown>
        const pinned =
          ev.pinnedAsset !== null && typeof ev.pinnedAsset === "object"
            ? (ev.pinnedAsset as Record<string, unknown>)
            : null
        if (!pinned) return
        const pAssetId = typeof pinned.assetId === "string" ? pinned.assetId : null
        const pSha = typeof pinned.sha256 === "string" ? pinned.sha256 : null
        const resolved =
          (pSha ? assetBySha256.get(pSha) : undefined) ??
          (pAssetId ? assetBySourceId.get(pAssetId) : undefined)
        if (!resolved) {
          issues.push({
            code: "MISSING_REPLAY_DEPENDENCY",
            severity: "error",
            pkgRef: rev.pkgRef,
            path: `${rev.pkgRef}.payload.observationEvidence[${idx}].pinnedAsset`,
            message: `Archived research run "${rev.pkgRef}" references missing observation evidence asset.`,
          })
        } else if (pSha && resolved.sha256 !== pSha) {
          issues.push({
            code: "ASSET_SHA256_MISMATCH",
            severity: "error",
            pkgRef: resolved.pkgRef,
            message: `Archived research run "${rev.pkgRef}" observation evidence SHA-256 mismatch.`,
          })
        }
      })
    }
  }

  for (const comment of manifest.comments) {
    const obsImgId =
      comment.observation !== null &&
      typeof comment.observation.imageAssetId === "string"
        ? comment.observation.imageAssetId
        : null
    if (obsImgId && !comment.observationImageAssetPkgRef && !assetBySourceId.has(obsImgId)) {
      issues.push({
        code: "MISSING_REPLAY_DEPENDENCY",
        severity: "error",
        pkgRef: comment.pkgRef,
        path: `${comment.pkgRef}.observation.imageAssetId`,
        message: `Comment "${comment.pkgRef}" references missing observation image asset "${obsImgId}".`,
      })
    }
  }

  const sanitizedIssues = issues.map(sanitizeVerifyIssue)

  return ProjectBundleVerifyReportSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    ok: sanitizedIssues.filter((i) => i.severity === "error").length === 0,
    format: manifest.format,
    formatVersion: manifest.formatVersion,
    exportSnapshotId: manifest.exportSnapshotId,
    sourceWorkspaceId: manifest.sourceWorkspaceId,
    sourceProjectId: manifest.sourceProjectId,
    projectName: manifest.projectName,
    entrySceneRef: manifest.entrySceneRef,
    entryScenePkgRef: manifest.entryScenePkgRef,
    archiveSha256: params.archiveSha256,
    archiveByteLength: params.archiveByteLength,
    manifestDigestSha256: manifest.manifestDigestSha256,
    counts: {
      tarEntries: params.archiveFiles.length,
      artifacts: manifest.artifacts.length,
      revisions: manifest.revisions.length,
      assets: manifest.assets.length,
      totalAssetBytes,
      drafts: manifest.drafts.length,
      sourceReviews: manifest.sourceReviews.length,
      sourceReviewEvents: manifest.sourceReviewEvents.length,
      sourceApprovedHeads: manifest.sourceApprovedHeads.length,
      comments: manifest.comments.length,
      commentReplies: manifest.commentReplies.length,
      archivedResearchRuns: manifest.archivedResearchRuns.length,
      licensesAndProvenance: manifest.licensesAndProvenance.length,
    },
    issues: sanitizedIssues,
    verifiedAt,
  })
}

export async function verifyProjectBundleStream(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options?: {
    readonly createSha256?: CreateSha256Hasher
    readonly maxManifestBytes?: number
    readonly maxArchiveBytes?: number
    readonly maxEntries?: number
    readonly now?: () => string
  },
): Promise<{
  readonly report: ProjectBundleVerifyReport
  readonly manifest: ProjectPackageManifest | null
}> {
  const verifiedAt = (options?.now ?? (() => new Date().toISOString()))()
  const scan = await scanPaxTarStream(chunks, {
    createSha256: options?.createSha256,
    captureContentPaths: new Set([PROJECT_PACKAGE_MANIFEST_PATH]),
    maxCapturedContentBytes:
      options?.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES,
    maxArchiveBytes: options?.maxArchiveBytes,
    maxEntries: options?.maxEntries,
    retainEntries: true,
  })

  const manifestEntry = scan.entries.find(
    (entry) => entry.path === PROJECT_PACKAGE_MANIFEST_PATH,
  )
  if (!manifestEntry || !manifestEntry.contentBytes) {
    const issues: ProjectBundleVerifyIssue[] = [
      ...scan.issues,
      {
        code: "MISSING_MANIFEST",
        severity: "error",
        path: PROJECT_PACKAGE_MANIFEST_PATH,
        message: `Project package archive is missing required "${PROJECT_PACKAGE_MANIFEST_PATH}".`,
      },
    ]
    return {
      report: ProjectBundleVerifyReportSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        ok: false,
        format: PROJECT_PACKAGE_FORMAT_ID,
        formatVersion: null,
        exportSnapshotId: null,
        sourceWorkspaceId: null,
        sourceProjectId: null,
        projectName: null,
        entrySceneRef: null,
        entryScenePkgRef: null,
        archiveSha256: scan.archiveSha256,
        archiveByteLength: scan.archiveByteLength,
        manifestDigestSha256: null,
        counts: {
          tarEntries: scan.entryCount,
          artifacts: 0,
          revisions: 0,
          assets: 0,
          totalAssetBytes: 0,
          drafts: 0,
          sourceReviews: 0,
          sourceReviewEvents: 0,
          sourceApprovedHeads: 0,
          comments: 0,
          commentReplies: 0,
          archivedResearchRuns: 0,
          licensesAndProvenance: 0,
        },
        issues: issues.map(sanitizeVerifyIssue),
        verifiedAt,
      }),
      manifest: null,
    }
  }

  let rawManifest: unknown
  try {
    rawManifest = JSON.parse(utf8Decode(manifestEntry.contentBytes))
  } catch {
    const issues: ProjectBundleVerifyIssue[] = [
      ...scan.issues,
      {
        code: "INVALID_MANIFEST_SCHEMA",
        severity: "error",
        path: PROJECT_PACKAGE_MANIFEST_PATH,
        message: `Manifest "${PROJECT_PACKAGE_MANIFEST_PATH}" is not valid UTF-8 JSON.`,
      },
    ]
    return {
      report: ProjectBundleVerifyReportSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        ok: false,
        format: PROJECT_PACKAGE_FORMAT_ID,
        formatVersion: null,
        exportSnapshotId: null,
        sourceWorkspaceId: null,
        sourceProjectId: null,
        projectName: null,
        entrySceneRef: null,
        entryScenePkgRef: null,
        archiveSha256: scan.archiveSha256,
        archiveByteLength: scan.archiveByteLength,
        manifestDigestSha256: null,
        counts: {
          tarEntries: scan.entryCount,
          artifacts: 0,
          revisions: 0,
          assets: 0,
          totalAssetBytes: 0,
          drafts: 0,
          sourceReviews: 0,
          sourceReviewEvents: 0,
          sourceApprovedHeads: 0,
          comments: 0,
          commentReplies: 0,
          archivedResearchRuns: 0,
          licensesAndProvenance: 0,
        },
        issues: issues.map(sanitizeVerifyIssue),
        verifiedAt,
      }),
      manifest: null,
    }
  }

  const report = verifyProjectBundleManifest({
    rawManifest,
    archiveFiles: scan.entries.map((entry) => ({
      path: entry.path,
      sha256: entry.sha256,
      byteLength: entry.byteLength,
    })),
    archiveSha256: scan.archiveSha256,
    archiveByteLength: scan.archiveByteLength,
    containerIssues: scan.issues,
    createSha256: options?.createSha256,
    now: () => verifiedAt,
  })

  const parsedManifest = ProjectPackageManifestSchema.safeParse(rawManifest)
  return {
    report,
    manifest: parsedManifest.success ? parsedManifest.data : null,
  }
}

import { createHash } from "node:crypto"
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  openSync,
  statSync,
  writeSync,
} from "node:fs"
import {
  type CreateSha256Hasher,
  type ProjectBundleVerifyReport,
  type ProjectPackageManifest,
  type StreamingSha256Hasher,
  isSafeArchivePath,
  verifyProjectBundleStream,
} from "@medical-spatial/contracts"
import { CoreStoreError, isErrnoException } from "./errors.js"

const TAR_BLOCK_SIZE = 512
const TAR_EOF_BYTES = TAR_BLOCK_SIZE * 2
/** Emit PAX `size` extended header for entries >= 4 GiB (0x100000000) so 32-bit limits are never hit. */
export const PAX_SIZE_THRESHOLD_BYTES = 0x1_0000_0000 // 4 GiB
/** Maximum value encodable in 11 octal digits of USTAR size field (8 GiB - 1). */
const USTAR_MAX_OCTAL_SIZE = 0o77777777777
const DEFAULT_STREAM_CHUNK_BYTES = 256 * 1024
const ZERO_BLOCK = new Uint8Array(TAR_BLOCK_SIZE)
const ZERO_EOF_BLOCKS = new Uint8Array(TAR_EOF_BYTES)

export function createNodeSha256Hasher(): StreamingSha256Hasher {
  const hash = createHash("sha256")
  return {
    update(chunk: Uint8Array): void {
      hash.update(chunk)
    },
    digestHex(): string {
      return hash.digest("hex")
    },
  }
}

function isPureAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

function encodePaxRecord(key: string, value: string): Uint8Array {
  const body = Buffer.from(` ${key}=${value}\n`, "utf8")
  let total = body.byteLength + 1
  while (true) {
    const next = body.byteLength + String(total).length
    if (next === total) break
    total = next
  }
  return Buffer.concat([Buffer.from(String(total), "ascii"), body])
}

export function buildPaxExtendedHeaderPayload(
  path: string,
  byteLength: number,
): Uint8Array | null {
  const needsPaxPath = !isPureAscii(path) || Buffer.byteLength(path, "utf8") > 100
  const needsPaxSize = byteLength >= PAX_SIZE_THRESHOLD_BYTES
  if (!needsPaxPath && !needsPaxSize) {
    return null
  }
  const records: Uint8Array[] = []
  if (needsPaxPath) {
    records.push(encodePaxRecord("path", path))
  }
  if (needsPaxSize) {
    records.push(encodePaxRecord("size", String(byteLength)))
  }
  return Buffer.concat(records)
}

function padToTarBlock(byteLength: number): number {
  return (TAR_BLOCK_SIZE - (byteLength % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE
}

function buildUstarHeader(params: {
  readonly name: string
  readonly size: number
  readonly typeFlag: number
  readonly mtimeSeconds: number
  readonly mode?: number
}): Uint8Array {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0)

  const safeNameBytes = Buffer.from(params.name, "utf8").subarray(0, 100)
  safeNameBytes.copy(header, 0)

  const writeOctal = (
    value: number,
    offset: number,
    fieldLength: number,
  ): void => {
    const digits = Math.max(0, Math.trunc(value))
      .toString(8)
      .padStart(fieldLength - 1, "0")
    const trimmed =
      digits.length >= fieldLength - 1
        ? digits.slice(digits.length - (fieldLength - 1))
        : digits
    header.write(`${trimmed}\0`, offset, fieldLength, "ascii")
  }

  writeOctal(params.mode ?? 0o644, 100, 8)
  writeOctal(0, 108, 8) // uid
  writeOctal(0, 116, 8) // gid
  // For sizes > USTAR 8 GiB octal ceiling, set USTAR size to 0 (POSIX.1-2001 PAX `size` governs)
  writeOctal(params.size <= USTAR_MAX_OCTAL_SIZE ? params.size : 0, 124, 12)
  writeOctal(params.mtimeSeconds, 136, 12)

  // Checksum field filled with spaces during checksum computation
  header.fill(0x20, 148, 156)
  header[156] = params.typeFlag
  // POSIX ustar magic + version "00"
  header.write("ustar\0", 257, 6, "ascii")
  header.write("00", 263, 2, "ascii")

  let sum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    sum += header[i]
  }
  const chksumOctal = sum.toString(8).padStart(6, "0")
  header.write(`${chksumOctal}\0 `, 148, 8, "ascii")

  return header
}

export function computePaxTarEntryBytes(
  path: string,
  byteLength: number,
): number {
  let total = 0
  const paxPayload = buildPaxExtendedHeaderPayload(path, byteLength)
  if (paxPayload) {
    total += TAR_BLOCK_SIZE + paxPayload.byteLength + padToTarBlock(paxPayload.byteLength)
  }
  total += TAR_BLOCK_SIZE + byteLength + padToTarBlock(byteLength)
  return total
}

export function computePaxTarArchiveBytes(
  entries: readonly { readonly path: string; readonly byteLength: number }[],
): number {
  let total = TAR_EOF_BYTES
  for (const entry of entries) {
    total += computePaxTarEntryBytes(entry.path, entry.byteLength)
  }
  return total
}

export interface PaxTarSink {
  write(chunk: Uint8Array): Promise<void> | void
  finish?(): Promise<void> | void
  abort?(): Promise<void> | void
}

export function createFilePaxTarSink(filePath: string): PaxTarSink {
  let fd: number | null = openSync(filePath, "wx")
  let closed = false

  const closeFd = (syncFirst: boolean): void => {
    if (closed || fd === null) return
    const handle = fd
    fd = null
    closed = true
    try {
      if (syncFirst) {
        fsyncSync(handle)
      }
    } finally {
      closeSync(handle)
    }
  }

  return {
    write(chunk: Uint8Array): void {
      if (fd === null) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Cannot write to a closed PAX TAR file sink.",
        )
      }
      let offset = 0
      while (offset < chunk.byteLength) {
        const written = writeSync(
          fd,
          chunk,
          offset,
          chunk.byteLength - offset,
        )
        if (written <= 0) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Short write while streaming PAX TAR project package.",
          )
        }
        offset += written
      }
    },
    finish(): void {
      closeFd(true)
    },
    abort(): void {
      try {
        closeFd(false)
      } catch {
        // best-effort close on abort
      }
    },
  }
}

export interface PaxTarWriterFaultHooks {
  readonly simulateEnospc?: boolean
  readonly enospcAfterBytes?: number
  readonly abortAfterBytes?: number
}

export interface PaxTarStreamWriterOptions {
  readonly sink: PaxTarSink
  readonly maxOutputBytes?: number
  readonly signal?: AbortSignal
  readonly defaultMtimeSeconds?: number
  readonly faults?: PaxTarWriterFaultHooks
  readonly onBytesWritten?: (bytesWritten: number) => void
}

export interface PaxTarEntryWriteResult {
  readonly path: string
  readonly byteLength: number
  readonly sha256: string
  readonly usedPaxHeader: boolean
}

export interface PaxTarFinalizeResult {
  readonly totalBytesWritten: number
  readonly archiveSha256: string
  readonly entryCount: number
}

export class PaxTarStreamWriter {
  private readonly sink: PaxTarSink
  private readonly maxOutputBytes?: number
  private readonly signal?: AbortSignal
  private readonly defaultMtimeSeconds: number
  private readonly faults?: PaxTarWriterFaultHooks
  private readonly onBytesWritten?: (bytesWritten: number) => void
  private readonly archiveHash = createHash("sha256")
  private totalBytesWritten = 0
  private entryCount = 0
  private finalized = false
  private failed = false
  private readonly writtenPaths = new Set<string>()

  constructor(options: PaxTarStreamWriterOptions) {
    this.sink = options.sink
    this.maxOutputBytes = options.maxOutputBytes
    this.signal = options.signal
    this.defaultMtimeSeconds =
      options.defaultMtimeSeconds ?? Math.floor(Date.now() / 1000)
    this.faults = options.faults
    this.onBytesWritten = options.onBytesWritten
  }

  get bytesWritten(): number {
    return this.totalBytesWritten
  }

  private assertNotCancelled(): void {
    if (this.signal?.aborted) {
      throw new CoreStoreError(
        "CANCELLED",
        "Project export streaming was cancelled before completion; zero package files were published.",
        { retryable: false, details: { bytesWrittenBeforeAbort: this.totalBytesWritten } },
      )
    }
  }

  private async writeChunk(chunk: Uint8Array): Promise<void> {
    if (chunk.byteLength === 0) return
    this.assertNotCancelled()

    if (
      this.faults?.abortAfterBytes !== undefined &&
      this.totalBytesWritten + chunk.byteLength >= this.faults.abortAfterBytes
    ) {
      throw new CoreStoreError(
        "CANCELLED",
        "Simulated mid-stream export interruption; staging cleaned and zero package files published.",
        {
          retryable: true,
          details: {
            reason: "SIMULATED_MID_STREAM_ABORT",
            bytesWrittenBeforeAbort: this.totalBytesWritten,
          },
        },
      )
    }

    if (
      this.faults?.simulateEnospc &&
      (this.faults.enospcAfterBytes === undefined ||
        this.totalBytesWritten + chunk.byteLength >= this.faults.enospcAfterBytes)
    ) {
      throw new CoreStoreError(
        "INSUFFICIENT_EXPORT_CAPACITY",
        "Insufficient disk space (ENOSPC) while streaming project package archive.",
        {
          retryable: true,
          details: {
            reason: "ENOSPC",
            bytesWrittenBeforeFailure: this.totalBytesWritten,
          },
          suggestions: [
            "Free disk space on the workspace export filesystem or increase available storage before retrying project.export.",
          ],
        },
      )
    }

    if (
      this.maxOutputBytes !== undefined &&
      this.totalBytesWritten + chunk.byteLength > this.maxOutputBytes
    ) {
      throw new CoreStoreError(
        "INSUFFICIENT_EXPORT_CAPACITY",
        `Export stream size (${this.totalBytesWritten + chunk.byteLength} bytes) exceeds configured maxOutputBytes limit (${this.maxOutputBytes} bytes).`,
        {
          retryable: false,
          details: {
            reason: "MAX_OUTPUT_BYTES_EXCEEDED",
            requiredBytes: this.totalBytesWritten + chunk.byteLength,
            availableBytes: this.maxOutputBytes,
          },
          suggestions: [
            "Increase maxOutputBytes or free sufficient storage capacity to fit the full project snapshot.",
          ],
        },
      )
    }

    try {
      await this.sink.write(chunk)
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOSPC") {
        throw new CoreStoreError(
          "INSUFFICIENT_EXPORT_CAPACITY",
          "No space left on device (ENOSPC) while writing portable project archive.",
          {
            retryable: true,
            cause: err,
            details: {
              reason: "ENOSPC",
              bytesWrittenBeforeFailure: this.totalBytesWritten,
            },
            suggestions: [
              "Free disk space on the target filesystem and retry project.export.",
            ],
          },
        )
      }
      throw err
    }

    this.archiveHash.update(chunk)
    this.totalBytesWritten += chunk.byteLength
    this.onBytesWritten?.(this.totalBytesWritten)
  }

  private async writeEntryHeaders(
    entryPath: string,
    byteLength: number,
    mtimeSeconds: number,
  ): Promise<boolean> {
    if (this.finalized || this.failed) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Cannot append entries to a finalized or failed PAX TAR writer.",
      )
    }
    if (!isSafeArchivePath(entryPath)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Archive entry path violates portable package safety rules.",
      )
    }
    if (this.writtenPaths.has(entryPath)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Duplicate archive entry path "${entryPath}" rejected.`,
      )
    }
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Invalid archive entry byteLength ${byteLength}.`,
      )
    }

    this.writtenPaths.add(entryPath)

    const paxPayload = buildPaxExtendedHeaderPayload(entryPath, byteLength)
    if (paxPayload) {
      const paxHeader = buildUstarHeader({
        name: `PaxHeaders.0/entry-${this.entryCount + 1}`,
        size: paxPayload.byteLength,
        typeFlag: 0x78, // 'x'
        mtimeSeconds,
      })
      await this.writeChunk(paxHeader)
      await this.writeChunk(paxPayload)
      const paxPad = padToTarBlock(paxPayload.byteLength)
      if (paxPad > 0) {
        await this.writeChunk(ZERO_BLOCK.subarray(0, paxPad))
      }
    }

    const ustarFallbackName =
      isPureAscii(entryPath) && Buffer.byteLength(entryPath, "utf8") <= 100
        ? entryPath
        : `pax-entry-${this.entryCount + 1}`

    const ustarHeader = buildUstarHeader({
      name: ustarFallbackName,
      size: byteLength,
      typeFlag: 0x30, // '0'
      mtimeSeconds,
    })
    await this.writeChunk(ustarHeader)
    return paxPayload !== null
  }

  async addBufferEntry(input: {
    readonly path: string
    readonly bytes: Uint8Array
    readonly mtimeSeconds?: number
  }): Promise<PaxTarEntryWriteResult> {
    try {
      const mtime = input.mtimeSeconds ?? this.defaultMtimeSeconds
      const usedPaxHeader = await this.writeEntryHeaders(
        input.path,
        input.bytes.byteLength,
        mtime,
      )
      const entryHash = createHash("sha256")
      if (input.bytes.byteLength > 0) {
        entryHash.update(input.bytes)
        await this.writeChunk(input.bytes)
        const pad = padToTarBlock(input.bytes.byteLength)
        if (pad > 0) {
          await this.writeChunk(ZERO_BLOCK.subarray(0, pad))
        }
      }
      this.entryCount += 1
      return {
        path: input.path,
        byteLength: input.bytes.byteLength,
        sha256: entryHash.digest("hex"),
        usedPaxHeader,
      }
    } catch (err) {
      this.failed = true
      await this.sink.abort?.()
      throw err
    }
  }

  async addStreamEntry(input: {
    readonly path: string
    readonly byteLength: number
    readonly stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>
    readonly expectedSha256?: string
    readonly mtimeSeconds?: number
  }): Promise<PaxTarEntryWriteResult> {
    try {
      const mtime = input.mtimeSeconds ?? this.defaultMtimeSeconds
      const usedPaxHeader = await this.writeEntryHeaders(
        input.path,
        input.byteLength,
        mtime,
      )
      const entryHash = createHash("sha256")
      let actualBytes = 0

      for await (const chunk of input.stream) {
        if (chunk.byteLength === 0) continue
        this.assertNotCancelled()
        actualBytes += chunk.byteLength
        if (actualBytes > input.byteLength) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Streamed entry "${input.path}" exceeded declared byteLength (${input.byteLength} bytes).`,
            {
              details: {
                archivePath: input.path,
                declaredByteLength: input.byteLength,
                actualBytesReadSoFar: actualBytes,
              },
            },
          )
        }
        entryHash.update(chunk)
        await this.writeChunk(chunk)
      }

      if (actualBytes !== input.byteLength) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Streamed entry "${input.path}" ended early: expected ${input.byteLength} bytes, got ${actualBytes}.`,
          {
            details: {
              archivePath: input.path,
              expectedByteLength: input.byteLength,
              actualByteLength: actualBytes,
            },
          },
        )
      }

      const sha256 = entryHash.digest("hex")
      if (input.expectedSha256 && sha256 !== input.expectedSha256) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Asset integrity mismatch while streaming "${input.path}": expected SHA-256 ${input.expectedSha256}, computed ${sha256}.`,
          {
            details: {
              archivePath: input.path,
              expectedSha256: input.expectedSha256,
              actualSha256: sha256,
            },
          },
        )
      }

      const pad = padToTarBlock(input.byteLength)
      if (pad > 0) {
        await this.writeChunk(ZERO_BLOCK.subarray(0, pad))
      }

      this.entryCount += 1
      return {
        path: input.path,
        byteLength: input.byteLength,
        sha256,
        usedPaxHeader,
      }
    } catch (err) {
      this.failed = true
      await this.sink.abort?.()
      throw err
    }
  }

  async addFileEntry(input: {
    readonly path: string
    readonly filePath: string
    readonly expectedByteLength: number
    readonly expectedSha256: string
    readonly mtimeSeconds?: number
    readonly chunkBytes?: number
  }): Promise<PaxTarEntryWriteResult> {
    if (!existsSync(input.filePath)) {
      this.failed = true
      await this.sink.abort?.()
      throw new CoreStoreError(
        "MISSING_EXPORT_DEPENDENCY",
        `Required asset file for "${input.path}" is missing from immutable storage.`,
        { details: { archivePath: input.path, expectedSha256: input.expectedSha256 } },
      )
    }
    const st = statSync(input.filePath)
    if (st.size !== input.expectedByteLength) {
      this.failed = true
      await this.sink.abort?.()
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Asset file size mismatch for "${input.path}": expected ${input.expectedByteLength} bytes, found ${st.size} bytes.`,
        {
          details: {
            archivePath: input.path,
            expectedByteLength: input.expectedByteLength,
            actualByteLength: st.size,
          },
        },
      )
    }

    const readStream = createReadStream(input.filePath, {
      highWaterMark: input.chunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES,
    })
    return this.addStreamEntry({
      path: input.path,
      byteLength: input.expectedByteLength,
      stream: readStream,
      expectedSha256: input.expectedSha256,
      mtimeSeconds: input.mtimeSeconds,
    })
  }

  async finalize(): Promise<PaxTarFinalizeResult> {
    if (this.finalized) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "PAX TAR writer has already been finalized.",
      )
    }
    if (this.failed) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Cannot finalize a failed PAX TAR writer.",
      )
    }
    try {
      await this.writeChunk(ZERO_EOF_BLOCKS)
      await this.sink.finish?.()
      this.finalized = true
      return {
        totalBytesWritten: this.totalBytesWritten,
        archiveSha256: this.archiveHash.digest("hex"),
        entryCount: this.entryCount,
      }
    } catch (err) {
      this.failed = true
      await this.sink.abort?.()
      throw err
    }
  }
}

export async function verifyProjectBundle(
  bundlePath: string,
  options?: {
    readonly createSha256?: CreateSha256Hasher
    readonly now?: () => string
  },
): Promise<{
  readonly report: ProjectBundleVerifyReport
  readonly manifest: ProjectPackageManifest | null
}> {
  if (!existsSync(bundlePath)) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      "Project bundle archive file does not exist.",
    )
  }
  const stream = createReadStream(bundlePath, {
    highWaterMark: 1024 * 1024,
  })
  return verifyProjectBundleStream(stream, {
    createSha256: options?.createSha256 ?? createNodeSha256Hasher,
    now: options?.now,
  })
}

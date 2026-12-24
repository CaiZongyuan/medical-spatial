import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"
import {
  type AiModelConfig,
  SafeIdSchema,
  containsLocalFilesystemPath,
  isValidPublicAiModelEndpoint,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"
import type {
  AiModelProviderAdapter,
  AiProviderAvailability,
  AiProviderPredictedMask,
  AiProviderSegmentationRequest,
  AiProviderSegmentationResult,
} from "./types.js"

export interface HttpInferenceAiProviderOptions {
  /**
   * Hostnames explicitly allowed in addition to loopback (`127.0.0.1`, `localhost`, `::1`).
   * Can also be configured via `MS_AI_HTTP_ALLOWLIST` (comma-separated hostnames).
   */
  readonly allowedHosts?: readonly string[]
  /**
   * Optional secret auth headers resolved internally from env/vault (never returned in public APIs).
   */
  readonly resolveAuthHeaders?: (
    endpointUrl: URL,
  ) => Readonly<Record<string, string>> | undefined
  readonly fetchImpl?: typeof globalThis.fetch
  readonly timeoutMs?: number
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

function parseAllowlist(explicit?: readonly string[]): Set<string> {
  const out = new Set<string>(LOOPBACK_HOSTS)
  for (const h of explicit ?? []) {
    const clean = h.trim().toLowerCase()
    if (clean) out.add(clean)
  }
  const envRaw = process.env.MS_AI_HTTP_ALLOWLIST?.trim()
  if (envRaw) {
    for (const item of envRaw.split(",")) {
      const clean = item.trim().toLowerCase()
      if (clean) out.add(clean)
    }
  }
  return out
}

export class HttpInferenceAiProviderAdapter implements AiModelProviderAdapter {
  readonly id = "http-inference"
  readonly kind = "http" as const
  readonly displayName = "HTTP / Triton / ONNX Inference Provider"
  readonly supportsPrompts = false
  readonly supportedBackends = ["http"] as const

  private readonly allowlist: Set<string>
  private readonly resolveAuthHeaders?: HttpInferenceAiProviderOptions["resolveAuthHeaders"]
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly timeoutMs: number

  constructor(options: HttpInferenceAiProviderOptions = {}) {
    this.allowlist = parseAllowlist(options.allowedHosts)
    this.resolveAuthHeaders = options.resolveAuthHeaders
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.timeoutMs = options.timeoutMs ?? 300_000
  }

  validateEndpointPolicy(rawEndpoint: string): URL {
    const trimmed = rawEndpoint.trim()
    if (!trimmed || !isValidPublicAiModelEndpoint(trimmed)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "HTTP AI inference requires a valid http(s) modelEndpoint without local filesystem paths.",
        { details: { field: "modelEndpoint" } },
      )
    }
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Configured modelEndpoint is not a valid URL.",
        { details: { field: "modelEndpoint" } },
      )
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Scheme "${parsed.protocol}" is forbidden for HTTP AI inference.`,
        { details: { reason: "HTTP_ENDPOINT_SCHEME_FORBIDDEN" } },
      )
    }
    if (parsed.username || parsed.password) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Embedded URL credentials are forbidden in modelEndpoint; supply credentials via secure provider headers.",
        { details: { reason: "EMBEDDED_CREDENTIALS_FORBIDDEN" } },
      )
    }
    const host = parsed.hostname.toLowerCase()
    if (!this.allowlist.has(host)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Remote HTTP inference host "${sanitizePublicMessage(host, "unknown")}" is not in the configured allowlist (loopback only by default).`,
        {
          details: { reason: "HTTP_HOST_NOT_ALLOWLISTED", host },
          suggestions: [
            "Use a loopback endpoint (127.0.0.1 / localhost) or explicitly allowlist the remote host via MS_AI_HTTP_ALLOWLIST.",
          ],
        },
      )
    }
    return parsed
  }

  async inspectAvailability(
    config: AiModelConfig,
  ): Promise<AiProviderAvailability> {
    let available = false
    if (config.modelEndpoint.trim()) {
      try {
        this.validateEndpointPolicy(config.modelEndpoint)
        available = true
      } catch {
        available = false
      }
    }
    return {
      descriptor: {
        id: this.id,
        kind: this.kind,
        displayName: this.displayName,
        available,
        supportsPrompts: false,
        bundled: false,
        licenseBoundary: "Allowlist-governed external HTTP / Triton / ONNX service",
        supportedBackends: [...this.supportedBackends],
      },
    }
  }

  async runSegmentation(
    request: AiProviderSegmentationRequest,
  ): Promise<AiProviderSegmentationResult> {
    const t0 = Date.now()
    const endpoint = this.validateEndpointPolicy(request.config.modelEndpoint)

    request.reportProgress({
      percent: 25,
      phase: "preparing",
      message: `Submitting inference request to ${endpoint.host}…`,
    })

    const rawVolumeBytes = readFileSync(request.volumePath)
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    }
    const secretAuth = this.resolveAuthHeaders?.(endpoint)
    if (secretAuth) {
      for (const [k, v] of Object.entries(secretAuth)) {
        headers[k] = v
      }
    }

    const controller = new AbortController()
    const onParentAbort = () => controller.abort()
    request.signal.addEventListener("abort", onParentAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    let resp: Response
    try {
      const targetUrl = `${endpoint.toString().replace(/\/+$/, "")}/v1/infer`
      resp = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers,
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({
          modelId: request.modelSpec.id,
          device: request.device,
          dimensionsXYZ: request.regularGrid.dimensionsXYZ,
          voxelToWorld: request.regularGrid.voxelToWorld,
          dtype: request.volumeDtype,
          ...(request.rescaleSlope !== undefined
            ? { rescaleSlope: request.rescaleSlope }
            : {}),
          ...(request.rescaleIntercept !== undefined
            ? { rescaleIntercept: request.rescaleIntercept }
            : {}),
          ...(request.sliceRescale ? { sliceRescale: request.sliceRescale } : {}),
          volumeBase64: rawVolumeBytes.toString("base64"),
        }),
      })
    } catch (err) {
      if (request.signal.aborted) {
        throw new CoreStoreError("CANCELLED", "Remote HTTP AI inference cancelled.")
      }
      const errMsg = err instanceof Error ? err.message : ""
      let combinedErrText = errMsg
      let cursor: unknown = err instanceof Error ? (err as { cause?: unknown }).cause : undefined
      for (let depth = 0; depth < 4 && cursor !== undefined && cursor !== null; depth += 1) {
        if (cursor instanceof Error) {
          combinedErrText += ` ${cursor.message}`
          cursor = (cursor as { cause?: unknown }).cause
        } else if (typeof cursor === "object" && "message" in cursor) {
          combinedErrText += ` ${String((cursor as { message?: unknown }).message ?? "")}`
          cursor = (cursor as { cause?: unknown }).cause
        } else {
          combinedErrText += ` ${String(cursor)}`
          break
        }
      }
      if (/redirect/i.test(combinedErrText)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          "Remote HTTP AI inference redirects are forbidden to prevent secret or patient data exfiltration.",
          {
            retryable: false,
            details: { reason: "HTTP_REDIRECT_FORBIDDEN" },
          },
        )
      }
      throw new CoreStoreError(
        "SERVICE_UNREACHABLE",
        sanitizePublicMessage(
          `Remote HTTP AI inference request failed: ${errMsg || "network error"}`,
          "Remote HTTP AI inference request failed.",
        ),
        { retryable: true },
      )
    } finally {
      clearTimeout(timer)
      request.signal.removeEventListener("abort", onParentAbort)
    }

    if (resp.status >= 300 && resp.status < 400) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Remote HTTP inference endpoint attempted a forbidden redirect (HTTP ${resp.status}).`,
        {
          retryable: false,
          details: { reason: "HTTP_REDIRECT_FORBIDDEN", httpStatus: resp.status },
        },
      )
    }

    if (resp.status === 507 || resp.status === 429) {
      throw new CoreStoreError(
        "LIMIT_EXCEEDED",
        `Remote HTTP inference endpoint reported resource exhaustion (HTTP ${resp.status}).`,
        {
          retryable: true,
          details: { reason: "REMOTE_RESOURCE_LIMIT", httpStatus: resp.status },
        },
      )
    }
    if (!resp.ok) {
      throw new CoreStoreError(
        "WORKER_FAILED",
        `Remote HTTP inference endpoint returned HTTP ${resp.status}.`,
        { retryable: resp.status >= 500 },
      )
    }

    const body = (await resp.json().catch(() => ({}))) as {
      modelName?: unknown
      modelVersion?: unknown
      device?: unknown
      segments?: Array<{
        segmentId?: unknown
        segmentNumber?: unknown
        label?: unknown
        empty?: unknown
        maskBase64?: unknown
        dimensionsXYZ?: unknown
        offsetIjk?: unknown
      }>
    }

    const outDir = resolve(request.stagingDir, "http-out")
    mkdirSync(outDir, { recursive: true })

    const rawSegs = Array.isArray(body.segments) ? body.segments : []
    const segments: AiProviderPredictedMask[] = []
    for (let i = 0; i < rawSegs.length; i += 1) {
      const item = rawSegs[i]!
      let segId = `http-seg-${i + 1}`
      if (item.segmentId !== undefined && item.segmentId !== null) {
        if (typeof item.segmentId !== "string") {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Remote HTTP inference returned a non-string segmentId.",
            { details: { reason: "INVALID_REMOTE_SEGMENT_ID", index: i } },
          )
        }
        const trimmedSegId = item.segmentId.trim()
        if (trimmedSegId.length > 0) {
          const parsedSegId = SafeIdSchema.safeParse(trimmedSegId)
          if (!parsedSegId.success) {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              "Remote HTTP inference returned an unsafe segmentId (path separators and traversal sequences are forbidden).",
              { details: { reason: "INVALID_REMOTE_SEGMENT_ID", index: i } },
            )
          }
          segId = parsedSegId.data
        }
      }
      const segNum =
        typeof item.segmentNumber === "number" && item.segmentNumber >= 1
          ? Math.trunc(item.segmentNumber)
          : i + 1
      const labelRaw =
        typeof item.label === "string" && !containsLocalFilesystemPath(item.label)
          ? item.label.trim()
          : segId
      const dims = Array.isArray(item.dimensionsXYZ)
        ? ([
            Number(item.dimensionsXYZ[0]),
            Number(item.dimensionsXYZ[1]),
            Number(item.dimensionsXYZ[2]),
          ] as const)
        : request.regularGrid.dimensionsXYZ
      const off = Array.isArray(item.offsetIjk)
        ? ([
            Number(item.offsetIjk[0]),
            Number(item.offsetIjk[1]),
            Number(item.offsetIjk[2]),
          ] as const)
        : ([0, 0, 0] as const)

      if (item.empty === true || typeof item.maskBase64 !== "string" || !item.maskBase64) {
        segments.push({
          segmentId: segId,
          segmentNumber: segNum,
          label: labelRaw,
          empty: true,
          voxelCount: 0,
          maskFilePath: null,
          fileName: null,
          sha256: null,
          byteLength: 0,
          dimensionsXYZ: dims,
          offsetIjk: off,
        })
        continue
      }

      const buf = Buffer.from(item.maskBase64, "base64")
      let voxelCount = 0
      for (let b = 0; b < buf.length; b += 1) {
        if (buf[b] !== 0) voxelCount += 1
      }
      if (voxelCount === 0) {
        segments.push({
          segmentId: segId,
          segmentNumber: segNum,
          label: labelRaw,
          empty: true,
          voxelCount: 0,
          maskFilePath: null,
          fileName: null,
          sha256: null,
          byteLength: 0,
          dimensionsXYZ: dims,
          offsetIjk: off,
        })
        continue
      }

      const fileName = `http-mask-${segId}.u8.bin`
      const maskFilePath = resolve(outDir, fileName)
      const rel = relative(outDir, maskFilePath)
      if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Remote HTTP inference mask output path escaped staging directory.",
          { details: { reason: "STAGING_PATH_ESCAPE" } },
        )
      }
      writeFileSync(maskFilePath, buf)
      segments.push({
        segmentId: segId,
        segmentNumber: segNum,
        label: labelRaw,
        empty: false,
        voxelCount,
        maskFilePath,
        fileName,
        sha256: createHash("sha256").update(buf).digest("hex"),
        byteLength: buf.byteLength,
        dimensionsXYZ: dims,
        offsetIjk: off,
      })
    }

    if (segments.length === 0) {
      segments.push({
        segmentId: "http-pred-1",
        segmentNumber: 1,
        label: request.modelSpec.defaultLabel,
        empty: true,
        voxelCount: 0,
        maskFilePath: null,
        fileName: null,
        sha256: null,
        byteLength: 0,
        dimensionsXYZ: request.regularGrid.dimensionsXYZ,
        offsetIjk: [0, 0, 0],
      })
    }

    const nonEmptyCount = segments.filter((s) => !s.empty && s.voxelCount > 0).length
    const predictionStatus =
      nonEmptyCount === 0
        ? "empty"
        : nonEmptyCount < segments.length
          ? "partial-empty"
          : "ok"

    return {
      algorithmName:
        typeof body.modelName === "string" &&
        !containsLocalFilesystemPath(body.modelName)
          ? body.modelName
          : "RemoteHttpInference",
      modelId: request.modelSpec.id,
      modelVersion:
        typeof body.modelVersion === "string" &&
        !containsLocalFilesystemPath(body.modelVersion)
          ? body.modelVersion
          : "1.0.0",
      deviceUsed:
        typeof body.device === "string" && !containsLocalFilesystemPath(body.device)
          ? body.device
          : request.device,
      fellBackToCpu: false,
      durationMs: Math.max(0, Date.now() - t0),
      predictionStatus,
      segments,
      parameters: {
        backend: "http",
        endpointHost: endpoint.host,
      },
    }
  }
}

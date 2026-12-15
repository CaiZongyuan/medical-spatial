import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"
import type { Hono } from "hono"
import {
  ApiErrorResponseSchema,
  CtDecodedSummarySchema,
  HuSampleSchema,
  type HuSample,
  SegmentDecodedSummarySchema,
  type SegmentDecodedSummary,
  SurfaceReconstructionResultSchema,
  type SurfaceReconstructionResult,
} from "@medical-spatial/contracts"

export interface M0ProbeRouteOptions {
  decodedDir?: string
  surfacesDir?: string
}

const ALLOWED_SURFACE_FILES = new Set([
  "vertices.f32.bin",
  "normals.f32.bin",
  "indices.u32.bin",
  "surface.vtp",
  "surface-manifest.json",
])

const POSITIVE_INT_RE = /^[1-9][0-9]{0,3}$/

function resolveWithinRoot(rootDir: string, relPath: string): string | null {
  const root = resolve(rootDir)
  const target = resolve(root, relPath)
  const rel = relative(root, target)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return null
  }
  return target
}

function readJsonSafe(filePath: string): unknown | null {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    return null
  }
}

function parseSegmentArray(raw: unknown): SegmentDecodedSummary[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null
  const out: SegmentDecodedSummary[] = []
  for (const item of raw) {
    const parsed = SegmentDecodedSummarySchema.safeParse(item)
    if (!parsed.success) return null
    out.push(parsed.data)
  }
  return out
}

function parseLandmarkArray(raw: unknown): HuSample[] {
  if (!Array.isArray(raw)) return []
  const out: HuSample[] = []
  for (const item of raw) {
    const parsed = HuSampleSchema.safeParse(item)
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

export function registerM0ProbeRoutes(
  app: Hono,
  options: M0ProbeRouteOptions = {},
): void {
  const getDecodedDir = () =>
    options.decodedDir ?? process.env.MS_M0_DECODED_DIR ?? ""
  const getSurfacesDir = () =>
    options.surfacesDir ?? process.env.MS_M0_SURFACES_DIR ?? ""

  app.get("/v1/m0-probe/manifest", (c) => {
    const decodedDir = getDecodedDir().trim()
    if (!decodedDir) {
      return c.json(
        {
          ok: true,
          operationId: "m0.probeManifest",
          available: false,
          reasonCode: "QUANTITATIVE_BLOCKED_MISSING_INPUT",
          missingInputs: ["ctVolume", "segmentMasks"],
          message:
            "M0 decoded dataset directory is not configured on Core Service.",
        },
        200,
      )
    }

    const ctManifestPath = resolveWithinRoot(decodedDir, "ct-manifest.json")
    const segManifestPath = resolveWithinRoot(decodedDir, "seg-manifest.json")
    if (
      !ctManifestPath ||
      !segManifestPath ||
      !existsSync(ctManifestPath) ||
      !existsSync(segManifestPath)
    ) {
      return c.json(
        {
          ok: true,
          operationId: "m0.probeManifest",
          available: false,
          reasonCode: "QUANTITATIVE_BLOCKED_MISSING_INPUT",
          missingInputs: ["ctVolume", "segmentMasks"],
          message:
            "Decoded CT or SEG manifest files are absent in configured M0 dataset.",
        },
        200,
      )
    }

    const rawCt = readJsonSafe(ctManifestPath)
    const rawSeg = readJsonSafe(segManifestPath)
    const parsedCt = CtDecodedSummarySchema.safeParse(rawCt)
    const segRecord = rawSeg as { segments?: unknown } | null
    const parsedSegments = parseSegmentArray(segRecord?.segments)

    if (!parsedCt.success || !parsedSegments) {
      return c.json(
        {
          ok: true,
          operationId: "m0.probeManifest",
          available: false,
          reasonCode: "QUANTITATIVE_BLOCKED_INVALID_GEOMETRY",
          missingInputs: ["validatedManifests"],
          message: "Decoded M0 manifests failed contract validation.",
        },
        200,
      )
    }

    // Optional decode-report.json landmarks
    const decodeReportPath = resolveWithinRoot(decodedDir, "decode-report.json")
    const rawDecodeReport =
      decodeReportPath && existsSync(decodeReportPath)
        ? (readJsonSafe(decodeReportPath) as { huSamples?: unknown } | null)
        : null
    const parsedLandmarks = parseLandmarkArray(rawDecodeReport?.huSamples)

    // Optional reconstructed surfaces
    const surfaces: SurfaceReconstructionResult[] = []
    const surfacesDir = getSurfacesDir().trim()
    if (surfacesDir && existsSync(surfacesDir)) {
      for (const seg of parsedSegments) {
        const surfManifestPath = resolveWithinRoot(
          surfacesDir,
          `segment_${seg.segmentNumber}/surface-manifest.json`,
        )
        if (!surfManifestPath || !existsSync(surfManifestPath)) continue
        const parsedSurf = SurfaceReconstructionResultSchema.safeParse(
          readJsonSafe(surfManifestPath),
        )
        if (parsedSurf.success) {
          surfaces.push(parsedSurf.data)
        }
      }
    }

    return c.json(
      {
        ok: true,
        operationId: "m0.probeManifest",
        available: true,
        ct: parsedCt.data,
        segments: parsedSegments,
        surfaces,
        landmarks: parsedLandmarks,
        endpoints: {
          ctBinary: "/v1/m0-probe/ct.int16.bin",
          maskTemplate: "/v1/m0-probe/masks/{segmentNumber}",
          surfaceTemplate: "/v1/m0-probe/surfaces/{segmentNumber}/{file}",
        },
      },
      200,
    )
  })

  app.get("/v1/m0-probe/ct.int16.bin", (c) => {
    const decodedDir = getDecodedDir().trim()
    if (!decodedDir) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "m0.probeCt",
        error: {
          code: "RESOURCE_NOT_FOUND",
          message: "Decoded CT volume is not configured.",
          retryable: false,
        },
      })
      return c.json(body, 404)
    }

    const ctManifestPath = resolveWithinRoot(decodedDir, "ct-manifest.json")
    const rawCt = ctManifestPath ? readJsonSafe(ctManifestPath) : null
    const parsedCt = CtDecodedSummarySchema.safeParse(rawCt)
    const relBin = parsedCt.success ? parsedCt.data.relativeBinaryPath : null
    const binPath = relBin ? resolveWithinRoot(decodedDir, relBin) : null

    if (!binPath || !existsSync(binPath)) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "m0.probeCt",
        error: {
          code: "RESOURCE_NOT_FOUND",
          message: "Decoded CT binary asset was not found.",
          retryable: false,
        },
      })
      return c.json(body, 404)
    }

    const bytes = readFileSync(binPath)
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "no-store",
      },
    })
  })

  app.get("/v1/m0-probe/masks/:segmentNumber", (c) => {
    const segParam = c.req.param("segmentNumber")
    if (!POSITIVE_INT_RE.test(segParam)) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "m0.probeMask",
        error: {
          code: "INVALID_ARGUMENT",
          message: "segmentNumber must be a positive integer.",
          retryable: false,
        },
      })
      return c.json(body, 400)
    }

    const decodedDir = getDecodedDir().trim()
    const segManifestPath = decodedDir
      ? resolveWithinRoot(decodedDir, "seg-manifest.json")
      : null
    const rawSeg =
      segManifestPath && existsSync(segManifestPath)
        ? (readJsonSafe(segManifestPath) as { segments?: unknown } | null)
        : null
    const parsedSegments = parseSegmentArray(rawSeg?.segments)
    const segNum = Number(segParam)
    const seg = parsedSegments?.find((s) => s.segmentNumber === segNum)
    const maskPath =
      seg?.relativeMaskPath && decodedDir
        ? resolveWithinRoot(decodedDir, seg.relativeMaskPath)
        : null

    if (!maskPath || !existsSync(maskPath)) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "m0.probeMask",
        error: {
          code: "RESOURCE_NOT_FOUND",
          message: `Segment mask #${segNum} was not found.`,
          retryable: false,
        },
      })
      return c.json(body, 404)
    }

    const bytes = readFileSync(maskPath)
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "no-store",
      },
    })
  })

  app.get("/v1/m0-probe/surfaces/:segmentNumber/:file", (c) => {
    const segParam = c.req.param("segmentNumber")
    const fileParam = c.req.param("file")
    if (!POSITIVE_INT_RE.test(segParam) || !ALLOWED_SURFACE_FILES.has(fileParam)) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "m0.probeSurface",
        error: {
          code: "INVALID_ARGUMENT",
          message: "Invalid surface segmentNumber or asset filename.",
          retryable: false,
        },
      })
      return c.json(body, 400)
    }

    const surfacesDir = getSurfacesDir().trim()
    const assetPath = surfacesDir
      ? resolveWithinRoot(surfacesDir, `segment_${segParam}/${fileParam}`)
      : null
    if (!assetPath || !existsSync(assetPath)) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "m0.probeSurface",
        error: {
          code: "RESOURCE_NOT_FOUND",
          message: "Requested surface asset was not found.",
          retryable: false,
        },
      })
      return c.json(body, 404)
    }

    const bytes = readFileSync(assetPath)
    const contentType = fileParam.endsWith(".json")
      ? "application/json; charset=utf-8"
      : "application/octet-stream"
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "no-store",
      },
    })
  })
}

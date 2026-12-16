import { describe, expect, it } from "vitest"
import {
  PROJECT_PACKAGE_FORMAT_ID,
  PROJECT_PACKAGE_FORMAT_VERSION,
  PROJECT_PACKAGE_MANIFEST_PATH,
  PROJECT_PACKAGE_NON_CLINICAL_NOTICE,
  ProjectBundleVerifyReportSchema,
  SCHEMA_VERSION,
  computeManifestDigestSha256,
  containsLocalFilesystemPath,
  verifyProjectBundleManifest,
  verifyProjectBundleStream,
} from "../src/index.js"

function buildRawUstarHeader(params: {
  name: string
  size: number
  typeFlag: number
}): Uint8Array {
  const header = new Uint8Array(512)
  const writeAscii = (text: string, offset: number, maxLen: number): void => {
    for (let i = 0; i < Math.min(text.length, maxLen); i += 1) {
      header[offset + i] = text.charCodeAt(i) & 0x7f
    }
  }
  const writeOctal = (val: number, offset: number, width: number): void => {
    const oct = Math.max(0, Math.trunc(val))
      .toString(8)
      .padStart(width - 1, "0")
    writeAscii(`${oct}\0`, offset, width)
  }

  writeAscii(params.name, 0, 100)
  writeOctal(params.typeFlag === 0x35 ? 0o755 : 0o644, 100, 8)
  writeOctal(0, 108, 8)
  writeOctal(0, 116, 8)
  writeOctal(params.size, 124, 12)
  writeOctal(1_765_872_000, 136, 12)
  for (let i = 148; i < 156; i += 1) header[i] = 0x20
  header[156] = params.typeFlag
  writeAscii("ustar\0", 257, 6)
  writeAscii("00", 263, 2)

  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i]
  writeAscii(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8)
  return header
}

function padBlock(bytes: Uint8Array): Uint8Array {
  const rem = bytes.byteLength % 512
  if (rem === 0) return bytes
  const out = new Uint8Array(bytes.byteLength + (512 - rem))
  out.set(bytes, 0)
  return out
}

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i) & 0x7f
  }
  return out
}

function bytesToAscii(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += String.fromCharCode(bytes[i])
  }
  return out
}

function encodePaxRecord(key: string, value: string): Uint8Array {
  const body = asciiBytes(` ${key}=${value}\n`)
  let total = body.byteLength + 1
  while (true) {
    const next = body.byteLength + String(total).length
    if (next === total) break
    total = next
  }
  const prefix = asciiBytes(String(total))
  const out = new Uint8Array(prefix.byteLength + body.byteLength)
  out.set(prefix, 0)
  out.set(body, prefix.byteLength)
  return out
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function buildMinimalValidManifestBytes(): Uint8Array {
  const body: Record<string, unknown> = {
    schemaVersion: SCHEMA_VERSION,
    format: PROJECT_PACKAGE_FORMAT_ID,
    formatVersion: PROJECT_PACKAGE_FORMAT_VERSION,
    exportSnapshotId: "snap-test-001",
    exportedAt: "2026-12-16T00:00:00.000Z",
    exportedBy: "researcher-owner",
    sourceWorkspaceId: "ws-test",
    sourceProjectId: "proj-test",
    projectName: "Test Project",
    projectCreatedAt: "2026-12-16T00:00:00.000Z",
    projectUpdatedAt: "2026-12-16T00:00:00.000Z",
    entrySceneRef: null,
    entryScenePkgRef: null,
    nonClinicalNotice: PROJECT_PACKAGE_NON_CLINICAL_NOTICE,
    snapshotBoundary: {
      capturedAt: "2026-12-16T00:00:00.000Z",
      latestWorkspaceEventSeq: 0,
      artifactCount: 0,
      revisionCount: 0,
      assetCount: 0,
      totalAssetBytes: 0,
      draftCount: 0,
      reviewCount: 0,
      commentCount: 0,
      archivedRunCount: 0,
    },
    redactionSummary: {
      strippedActiveJobCount: 0,
      strippedUnarchivedRunCount: 0,
      strippedDeliveryGrantCount: 0,
      strippedSensitiveFieldCount: 0,
      strippedLocalPathCount: 0,
    },
    licensesAndProvenance: [],
    artifacts: [],
    revisions: [],
    assets: [],
    drafts: [],
    validationReports: [],
    sourceReviews: [],
    sourceReviewEvents: [],
    sourceApprovedHeads: [],
    comments: [],
    commentReplies: [],
    archivedResearchRuns: [],
  }
  const digest = computeManifestDigestSha256(body)
  return asciiBytes(
    `${JSON.stringify({ ...body, manifestDigestSha256: digest }, null, 2)}\n`,
  )
}

function buildArchiveWithEntries(
  entries: ReadonlyArray<{
    readonly name: string
    readonly typeFlag: number
    readonly payload?: Uint8Array
    readonly paxPath?: string
  }>,
): Uint8Array {
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    if (entry.paxPath !== undefined) {
      const paxPayload = encodePaxRecord("path", entry.paxPath)
      blocks.push(
        buildRawUstarHeader({
          name: "PaxHeaders.0/evil",
          size: paxPayload.byteLength,
          typeFlag: 0x78,
        }),
      )
      blocks.push(padBlock(paxPayload))
    }
    const payload = entry.payload ?? new Uint8Array(0)
    blocks.push(
      buildRawUstarHeader({
        name: entry.name,
        size: payload.byteLength,
        typeFlag: entry.typeFlag,
      }),
    )
    if (payload.byteLength > 0) {
      blocks.push(padBlock(payload))
    }
  }
  blocks.push(new Uint8Array(1024)) // TAR EOF two zero blocks
  return concatBytes(blocks)
}

function hasAnyLocalPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some(hasAnyLocalPath)
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(hasAnyLocalPath)
  }
  return false
}

describe("MS-54 Adversarial Security Regressions: project-package-verify", () => {
  it("B1: handles unsafe Windows & POSIX entry paths cleanly with UNSAFE_ARCHIVE_PATH and ZERO unhandled ZodErrors or path leaks", async () => {
    const manifestBytes = buildMinimalValidManifestBytes()
    const payloadBytes = asciiBytes("malicious-payload")

    for (const unsafePath of [
      "C:\\evil\\a.bin",
      "C:\\Users\\alice\\secret.txt",
      "C:/evil/drive.bin",
      "/etc/passwd",
      "../escape.bin",
    ]) {
      const archive = buildArchiveWithEntries([
        { name: PROJECT_PACKAGE_MANIFEST_PATH, typeFlag: 0x30, payload: manifestBytes },
        { name: unsafePath, typeFlag: 0x30, payload: payloadBytes },
      ])

      const { report } = await verifyProjectBundleStream([archive])
      // Must validate against report schema cleanly with zero leaked local paths
      expect(() => ProjectBundleVerifyReportSchema.parse(report)).not.toThrow()
      expect(report.ok).toBe(false)
      expect(report.issues.some((i) => i.code === "UNSAFE_ARCHIVE_PATH")).toBe(true)
      expect(hasAnyLocalPath(report)).toBe(false)
    }
  })

  it("B1+Polish: sanitizes malicious manifest keys containing local paths and catches foo=sk-... inline secrets without throwing ZodError", () => {
    const validManifest = JSON.parse(
      bytesToAscii(buildMinimalValidManifestBytes()),
    ) as Record<string, unknown>

    const crafted: Record<string, unknown> = {
      ...validManifest,
      "C:\\Users\\alice\\evil-key": "benign-value",
      inlineSecret: "token=sk-live-secret-token-1234567890123456",
    }

    const report = verifyProjectBundleManifest({
      rawManifest: crafted,
      archiveFiles: [
        {
          path: PROJECT_PACKAGE_MANIFEST_PATH,
          sha256: "0".repeat(64),
          byteLength: 100,
        },
      ],
      archiveSha256: "0".repeat(64),
      archiveByteLength: 2048,
    })

    expect(() => ProjectBundleVerifyReportSchema.parse(report)).not.toThrow()
    expect(report.ok).toBe(false)
    expect(report.issues.some((i) => i.code === "LOCAL_PATH_LEAKED")).toBe(true)
    expect(report.issues.some((i) => i.code === "REDACTED_FIELD_LEAKED")).toBe(true)
    expect(hasAnyLocalPath(report)).toBe(false)
  })

  it("B2: rejects malicious TAR directory entries (typeFlag=0x35) including USTAR and PAX traversal/absolute/Windows paths, while permitting safe directories", async () => {
    const manifestBytes = buildMinimalValidManifestBytes()

    const evilDirCases: Array<{ label: string; name: string; paxPath?: string }> = [
      { label: "relative traversal", name: "../evil-dir/" },
      { label: "POSIX absolute", name: "/etc/" },
      { label: "Windows drive", name: "C:\\Windows\\" },
      { label: "PAX traversal", name: "safe-dir/", paxPath: "../evil-pax-dir/" },
      { label: "PAX POSIX root", name: "safe-dir/", paxPath: "/var/tmp/" },
      { label: "PAX Windows drive", name: "safe-dir/", paxPath: "C:\\Users\\alice\\" },
    ]

    for (const tc of evilDirCases) {
      const archive = buildArchiveWithEntries([
        { name: PROJECT_PACKAGE_MANIFEST_PATH, typeFlag: 0x30, payload: manifestBytes },
        { name: tc.name, typeFlag: 0x35, paxPath: tc.paxPath },
      ])

      const { report } = await verifyProjectBundleStream([archive])
      expect(report.ok, `expected failure for ${tc.label}`).toBe(false)
      expect(
        report.issues.some((i) => i.code === "UNSAFE_ARCHIVE_PATH"),
        `expected UNSAFE_ARCHIVE_PATH for ${tc.label}`,
      ).toBe(true)
      expect(hasAnyLocalPath(report)).toBe(false)
    }

    // Safe directory entry should still pass cleanly
    const safeArchive = buildArchiveWithEntries([
      { name: "assets/sha256/", typeFlag: 0x35 },
      { name: PROJECT_PACKAGE_MANIFEST_PATH, typeFlag: 0x30, payload: manifestBytes },
    ])
    const { report: safeReport } = await verifyProjectBundleStream([safeArchive])
    expect(safeReport.ok).toBe(true)
    expect(safeReport.issues).toEqual([])
  })
})

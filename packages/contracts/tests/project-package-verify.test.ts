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

describe("MS-55 Import Integrity Verifier Extensions: project-package-verify", () => {
  it("enforces maxArchiveBytes and maxEntries stream limits with IMPORT_LIMIT_EXCEEDED", async () => {
    const manifestBytes = buildMinimalValidManifestBytes()
    const payload = asciiBytes("hello-world-asset")
    const archive = buildArchiveWithEntries([
      { name: PROJECT_PACKAGE_MANIFEST_PATH, typeFlag: 0x30, payload: manifestBytes },
      { name: "assets/sha256/aa", typeFlag: 0x30, payload },
    ])

    const { report: overBytes } = await verifyProjectBundleStream([archive], {
      maxArchiveBytes: 512,
    })
    expect(() => ProjectBundleVerifyReportSchema.parse(overBytes)).not.toThrow()
    expect(overBytes.ok).toBe(false)
    expect(overBytes.issues.some((i) => i.code === "IMPORT_LIMIT_EXCEEDED")).toBe(true)

    const { report: overEntries } = await verifyProjectBundleStream([archive], {
      maxEntries: 1,
    })
    expect(() => ProjectBundleVerifyReportSchema.parse(overEntries)).not.toThrow()
    expect(overEntries.ok).toBe(false)
    expect(overEntries.issues.some((i) => i.code === "IMPORT_LIMIT_EXCEEDED")).toBe(true)
  })

  it("flags INVALID_SPATIAL_GRID when segmentation grid diverges from its target volume grid", () => {
    const validGrid = {
      schemaVersion: 1,
      spatial: {
        kind: "patient",
        frameId: "frame-ct-001",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [16, 16, 8],
      voxelToWorld: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 2, 0,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest",
      dtype: "int16",
    }
    const mismatchedGrid = {
      ...validGrid,
      dimensionsXYZ: [32, 16, 8],
    }
    const assetSha = "a".repeat(64)
    const body: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      format: PROJECT_PACKAGE_FORMAT_ID,
      formatVersion: PROJECT_PACKAGE_FORMAT_VERSION,
      exportSnapshotId: "snap-grid-check",
      exportedAt: "2026-12-16T00:00:00.000Z",
      exportedBy: "researcher-owner",
      sourceWorkspaceId: "ws-a",
      sourceProjectId: "proj-a",
      projectName: "Grid Check",
      projectCreatedAt: "2026-12-16T00:00:00.000Z",
      projectUpdatedAt: "2026-12-16T00:00:00.000Z",
      entrySceneRef: null,
      entryScenePkgRef: null,
      nonClinicalNotice: PROJECT_PACKAGE_NON_CLINICAL_NOTICE,
      snapshotBoundary: {
        capturedAt: "2026-12-16T00:00:00.000Z",
        latestWorkspaceEventSeq: 2,
        artifactCount: 2,
        revisionCount: 2,
        assetCount: 1,
        totalAssetBytes: 16,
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
      artifacts: [
        {
          pkgRef: "pkg:artifact:0001",
          sourceArtifactId: "art-vol",
          kind: "volume",
          name: "CT",
          latestRevisionPkgRef: "pkg:revision:0001",
          approvedRevisionPkgRef: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          pkgRef: "pkg:artifact:0002",
          sourceArtifactId: "art-seg",
          kind: "segmentation",
          name: "Seg",
          latestRevisionPkgRef: "pkg:revision:0002",
          approvedRevisionPkgRef: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
      revisions: [
        {
          pkgRef: "pkg:revision:0001",
          artifactPkgRef: "pkg:artifact:0001",
          sourceArtifactId: "art-vol",
          sourceRevision: 1,
          kind: "volume",
          name: "CT",
          parentRevisionPkgRef: null,
          restoredFromPkgRef: null,
          sourceEdges: [],
          assetBindings: [
            {
              role: "primary",
              assetPkgRef: "pkg:asset:0001",
              sha256: assetSha,
              mediaType: "application/octet-stream",
              byteLength: 16,
              sourceAssetId: "asset-vol-1",
            },
          ],
          provenance: {
            operationId: "nifti.importVolume",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: "e".repeat(64),
            actorId: "researcher-owner",
            createdAt: "2026-12-16T00:00:00.000Z",
          },
          payload: { regularGrid: validGrid },
          contentSha256: "b".repeat(64),
          createdAt: "2026-12-16T00:00:00.000Z",
        },
        {
          pkgRef: "pkg:revision:0002",
          artifactPkgRef: "pkg:artifact:0002",
          sourceArtifactId: "art-seg",
          sourceRevision: 1,
          kind: "segmentation",
          name: "Seg",
          parentRevisionPkgRef: null,
          restoredFromPkgRef: null,
          sourceEdges: [
            {
              targetPkgRef: "pkg:revision:0001",
              relation: "targetVolume",
              sourceArtifactId: "art-vol",
              sourceRevision: 1,
            },
          ],
          assetBindings: [
            {
              role: "checkpoint",
              assetPkgRef: "pkg:asset:0001",
              sha256: assetSha,
              mediaType: "application/octet-stream",
              byteLength: 16,
              sourceAssetId: "asset-seg-1",
            },
          ],
          provenance: {
            operationId: "nifti.importMask",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: "f".repeat(64),
            actorId: "researcher-owner",
            createdAt: "2026-12-16T00:00:00.000Z",
          },
          payload: {
            targetVolume: { id: "art-vol", revision: 1 },
            regularGrid: mismatchedGrid,
          },
          contentSha256: "c".repeat(64),
          createdAt: "2026-12-16T00:00:00.000Z",
        },
      ],
      assets: [
        {
          pkgRef: "pkg:asset:0001",
          archivePath: `assets/sha256/${assetSha}`,
          sha256: assetSha,
          byteLength: 16,
          mediaType: "application/octet-stream",
          sourceAssetIds: ["asset-vol-1", "asset-seg-1"],
          referencedBy: ["pkg:revision:0001", "pkg:revision:0002"],
        },
      ],
      drafts: [],
      validationReports: [],
      sourceReviews: [],
      sourceReviewEvents: [],
      sourceApprovedHeads: [],
      comments: [],
      commentReplies: [],
      archivedResearchRuns: [],
    }
    const manifest = { ...body, manifestDigestSha256: computeManifestDigestSha256(body) }

    const report = verifyProjectBundleManifest({
      rawManifest: manifest,
      archiveFiles: [
        { path: PROJECT_PACKAGE_MANIFEST_PATH, sha256: "0".repeat(64), byteLength: 100 },
        { path: `assets/sha256/${assetSha}`, sha256: assetSha, byteLength: 16 },
      ],
      archiveSha256: "1".repeat(64),
      archiveByteLength: 2048,
    })

    expect(() => ProjectBundleVerifyReportSchema.parse(report)).not.toThrow()
    expect(report.ok).toBe(false)
    expect(report.issues.some((i) => i.code === "INVALID_SPATIAL_GRID")).toBe(true)
  })

  it("flags MISSING_REPLAY_DEPENDENCY when a non-empty segmentation checkpoint or patch asset is absent from the bundle", () => {
    const body: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      format: PROJECT_PACKAGE_FORMAT_ID,
      formatVersion: PROJECT_PACKAGE_FORMAT_VERSION,
      exportSnapshotId: "snap-replay-check",
      exportedAt: "2026-12-16T00:00:00.000Z",
      exportedBy: "researcher-owner",
      sourceWorkspaceId: "ws-a",
      sourceProjectId: "proj-a",
      projectName: "Replay Check",
      projectCreatedAt: "2026-12-16T00:00:00.000Z",
      projectUpdatedAt: "2026-12-16T00:00:00.000Z",
      entrySceneRef: null,
      entryScenePkgRef: null,
      nonClinicalNotice: PROJECT_PACKAGE_NON_CLINICAL_NOTICE,
      snapshotBoundary: {
        capturedAt: "2026-12-16T00:00:00.000Z",
        latestWorkspaceEventSeq: 1,
        artifactCount: 1,
        revisionCount: 1,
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
      artifacts: [
        {
          pkgRef: "pkg:artifact:0001",
          sourceArtifactId: "art-seg",
          kind: "segmentation",
          name: "Seg",
          latestRevisionPkgRef: "pkg:revision:0001",
          approvedRevisionPkgRef: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
      revisions: [
        {
          pkgRef: "pkg:revision:0001",
          artifactPkgRef: "pkg:artifact:0001",
          sourceArtifactId: "art-seg",
          sourceRevision: 1,
          kind: "segmentation",
          name: "Seg",
          parentRevisionPkgRef: null,
          restoredFromPkgRef: null,
          sourceEdges: [],
          assetBindings: [],
          provenance: {
            operationId: "nifti.importMask",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: "f".repeat(64),
            actorId: "researcher-owner",
            createdAt: "2026-12-16T00:00:00.000Z",
          },
          payload: {
            segments: [
              {
                segmentId: "seg-liver",
                label: "Liver",
                checkpointIndex: { empty: false, tileCount: 1 },
                checkpointAssetId: "missing-checkpoint-asset",
              },
            ],
            patches: [
              {
                patchId: "patch-1",
                patchAssetId: "missing-patch-asset",
              },
            ],
          },
          contentSha256: "d".repeat(64),
          createdAt: "2026-12-16T00:00:00.000Z",
        },
      ],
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
    const manifest = { ...body, manifestDigestSha256: computeManifestDigestSha256(body) }

    const report = verifyProjectBundleManifest({
      rawManifest: manifest,
      archiveFiles: [
        { path: PROJECT_PACKAGE_MANIFEST_PATH, sha256: "0".repeat(64), byteLength: 100 },
      ],
      archiveSha256: "2".repeat(64),
      archiveByteLength: 1024,
    })

    expect(() => ProjectBundleVerifyReportSchema.parse(report)).not.toThrow()
    expect(report.ok).toBe(false)
    expect(report.issues.filter((i) => i.code === "MISSING_REPLAY_DEPENDENCY").length).toBeGreaterThanOrEqual(2)
  })

  it("validates resampled segmentation grid invariants strictly and rejects spoofed resampleMetadata (B1)", () => {
    const baseGrid = {
      schemaVersion: 1,
      spatial: {
        schemaVersion: 1,
        kind: "patient",
        frameId: "frame-orig",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [32, 32, 16],
      voxelToWorld: [1, 0, 0, -16, 0, 1, 0, -16, 0, 0, 2, -16, 0, 0, 0, 1],
      storageOrder: "x-fastest",
      dtype: "int16",
    }
    const resampledGrid = {
      ...baseGrid,
      dimensionsXYZ: [16, 16, 16],
      voxelToWorld: [2, 0, 0, -16, 0, 2, 0, -16, 0, 0, 2, -16, 0, 0, 0, 1],
      dtype: "uint8",
    }
    const otherGrid = {
      ...baseGrid,
      dimensionsXYZ: [8, 8, 8],
      voxelToWorld: [4, 0, 0, -16, 0, 4, 0, -16, 0, 0, 4, -16, 0, 0, 0, 1],
      dtype: "int16",
    }
    const crossFrameGrid = {
      ...resampledGrid,
      spatial: { ...resampledGrid.spatial, frameId: "frame-target-b" },
    }
    const identity4x4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    const shift4x4 = [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

    const buildResampledManifest = (overrides?: {
      operationId?: string
      segGrid?: Record<string, unknown>
      resampleMetadata?: Record<string, unknown> | null
      includeSourceEdge?: boolean
      includeTargetGridVolume?: boolean
    }) => {
      const includeSourceEdge = overrides?.includeSourceEdge ?? true
      const includeTargetGridVolume = overrides?.includeTargetGridVolume ?? false
      const defaultMeta: Record<string, unknown> = {
        source: { id: "seg-orig", revision: 1 },
        sourceKind: "segmentation",
        targetGridArtifact: includeTargetGridVolume
          ? { id: "vol-target", revision: 1 }
          : null,
        algorithmId: "spatial.resample.simpleitk",
        algorithmVersion: "1.0.0",
        interpolation: "nearest",
        outsideValue: 0,
        transform: {
          isIdentity: true,
          direction: "source-to-target",
          transformCount: 0,
          appliedTransforms: [],
          sourceToTargetMatrix: identity4x4,
          targetToSourceMatrix: identity4x4,
        },
      }
      const artifacts = [
        {
          pkgRef: "pkg:artifact:0001",
          sourceArtifactId: "vol-orig",
          kind: "volume",
          name: "CT",
          latestRevisionPkgRef: "pkg:revision:0001",
          approvedRevisionPkgRef: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          pkgRef: "pkg:artifact:0002",
          sourceArtifactId: "seg-orig",
          kind: "segmentation",
          name: "Seg Orig",
          latestRevisionPkgRef: "pkg:revision:0002",
          approvedRevisionPkgRef: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          pkgRef: "pkg:artifact:0003",
          sourceArtifactId: "seg-resamp",
          kind: "segmentation",
          name: "Seg Resampled",
          latestRevisionPkgRef: "pkg:revision:0003",
          approvedRevisionPkgRef: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ]
      const revisions: Array<Record<string, unknown>> = [
        {
          pkgRef: "pkg:revision:0001",
          artifactPkgRef: "pkg:artifact:0001",
          sourceArtifactId: "vol-orig",
          sourceRevision: 1,
          kind: "volume",
          name: "CT",
          parentRevisionPkgRef: null,
          restoredFromPkgRef: null,
          sourceEdges: [],
          assetBindings: [],
          provenance: {
            operationId: "study.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: "a".repeat(64),
            actorId: "researcher-1",
            createdAt: "2026-12-16T00:00:00.000Z",
          },
          payload: { regularGrid: baseGrid },
          contentSha256: "1".repeat(64),
          createdAt: "2026-12-16T00:00:00.000Z",
        },
        {
          pkgRef: "pkg:revision:0002",
          artifactPkgRef: "pkg:artifact:0002",
          sourceArtifactId: "seg-orig",
          sourceRevision: 1,
          kind: "segmentation",
          name: "Seg Orig",
          parentRevisionPkgRef: null,
          restoredFromPkgRef: null,
          sourceEdges: [],
          assetBindings: [],
          provenance: {
            operationId: "segmentation.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: "b".repeat(64),
            actorId: "researcher-1",
            createdAt: "2026-12-16T00:00:00.000Z",
          },
          payload: {
            targetVolume: { id: "vol-orig", revision: 1 },
            regularGrid: baseGrid,
            segments: [],
          },
          contentSha256: "2".repeat(64),
          createdAt: "2026-12-16T00:00:00.000Z",
        },
        {
          pkgRef: "pkg:revision:0003",
          artifactPkgRef: "pkg:artifact:0003",
          sourceArtifactId: "seg-resamp",
          sourceRevision: 1,
          kind: "segmentation",
          name: "Seg Resampled",
          parentRevisionPkgRef: null,
          restoredFromPkgRef: null,
          sourceEdges: includeSourceEdge
            ? [
                {
                  targetPkgRef: "pkg:revision:0002",
                  relation: "derived-from",
                  sourceArtifactId: "seg-orig",
                  sourceRevision: 1,
                },
              ]
            : [],
          assetBindings: [],
          provenance: {
            operationId: overrides?.operationId ?? "spatial.resample",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: "c".repeat(64),
            actorId: "researcher-1",
            createdAt: "2026-12-16T00:00:00.000Z",
          },
          payload: {
            targetVolume: { id: "vol-orig", revision: 1 },
            regularGrid: overrides?.segGrid ?? resampledGrid,
            segments: [],
            ...(overrides?.resampleMetadata === null
              ? {}
              : {
                  resampleMetadata: overrides?.resampleMetadata ?? defaultMeta,
                }),
          },
          contentSha256: "3".repeat(64),
          createdAt: "2026-12-16T00:00:00.000Z",
        },
      ]
      if (includeTargetGridVolume) {
        artifacts.push({
          pkgRef: "pkg:artifact:0004",
          sourceArtifactId: "vol-target",
          kind: "volume",
          name: "Target Grid Vol",
          latestRevisionPkgRef: "pkg:revision:0004",
          approvedRevisionPkgRef: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        })
        revisions.push({
          pkgRef: "pkg:revision:0004",
          artifactPkgRef: "pkg:artifact:0004",
          sourceArtifactId: "vol-target",
          sourceRevision: 1,
          kind: "volume",
          name: "Target Grid Vol",
          parentRevisionPkgRef: null,
          restoredFromPkgRef: null,
          sourceEdges: [],
          assetBindings: [],
          provenance: {
            operationId: "study.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: "d".repeat(64),
            actorId: "researcher-1",
            createdAt: "2026-12-16T00:00:00.000Z",
          },
          payload: { regularGrid: otherGrid },
          contentSha256: "4".repeat(64),
          createdAt: "2026-12-16T00:00:00.000Z",
        })
      }

      const body = {
        schemaVersion: 1,
        format: PROJECT_PACKAGE_FORMAT_ID,
        formatVersion: "1.0.0",
        exportSnapshotId: "snap-resample-b1",
        exportedAt: "2026-12-16T00:00:00.000Z",
        exportedBy: "researcher-1",
        sourceWorkspaceId: "ws-src",
        sourceProjectId: "proj-src",
        projectName: "Resample Test",
        projectCreatedAt: "2026-12-16T00:00:00.000Z",
        projectUpdatedAt: "2026-12-16T00:00:00.000Z",
        entrySceneRef: null,
        entryScenePkgRef: null,
        nonClinicalNotice: "Research use only.",
        snapshotBoundary: {
          capturedAt: "2026-12-16T00:00:00.000Z",
          latestWorkspaceEventSeq: 3,
          artifactCount: artifacts.length,
          revisionCount: revisions.length,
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
        artifacts,
        revisions,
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
      return { ...body, manifestDigestSha256: computeManifestDigestSha256(body) }
    }

    const verify = (manifest: Record<string, unknown>) =>
      verifyProjectBundleManifest({
        rawManifest: manifest,
        archiveFiles: [
          {
            path: PROJECT_PACKAGE_MANIFEST_PATH,
            sha256: "0".repeat(64),
            byteLength: 100,
          },
        ],
        archiveSha256: "2".repeat(64),
        archiveByteLength: 1024,
      })

    // 1. Genuine spatial.resample segmentation (same frame, nearest, outsideValue=0, linked sourceEdge) -> PASS
    expect(verify(buildResampledManifest()).ok).toBe(true)
    // Also passes with Core async job operationId (op-<20 hex>)
    expect(
      verify(
        buildResampledManifest({ operationId: "op-0123456789abcdef0123" }),
      ).ok,
    ).toBe(true)

    // 2. Spoofed non-resample provenance.operationId (e.g. nifti.importMask) -> REJECT INVALID_SPATIAL_GRID
    const badOp = verify(
      buildResampledManifest({ operationId: "nifti.importMask" }),
    )
    expect(badOp.ok).toBe(false)
    expect(badOp.issues.some((i) => i.code === "INVALID_SPATIAL_GRID")).toBe(
      true,
    )

    // 3. Spoofed wrong frameId without non-empty transform chain -> REJECT INVALID_SPATIAL_GRID
    const badFrame = verify(
      buildResampledManifest({ segGrid: crossFrameGrid }),
    )
    expect(badFrame.ok).toBe(false)
    expect(badFrame.issues.some((i) => i.code === "INVALID_SPATIAL_GRID")).toBe(
      true,
    )

    // 3b. Cross-frame resample WITH valid non-empty transform chain -> PASS
    const goodCrossFrame = verify(
      buildResampledManifest({
        segGrid: crossFrameGrid,
        resampleMetadata: {
          source: { id: "seg-orig", revision: 1 },
          sourceKind: "segmentation",
          targetGridArtifact: null,
          algorithmId: "spatial.resample.simpleitk",
          algorithmVersion: "1.0.0",
          interpolation: "nearest",
          outsideValue: 0,
          transform: {
            isIdentity: false,
            direction: "source-to-target",
            transformCount: 1,
            appliedTransforms: [
              {
                applicationIndex: 0,
                orderIndex: 0,
                kind: "affine4x4",
                matrix: shift4x4,
                determinant3x3: 1,
              },
            ],
            sourceToTargetMatrix: shift4x4,
            targetToSourceMatrix: [
              1, 0, 0, -5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
            ],
          },
        },
      }),
    )
    expect(goodCrossFrame.ok).toBe(true)

    // 4. Spoofed interpolation: "linear" -> REJECT INVALID_SPATIAL_GRID
    const badInterp = verify(
      buildResampledManifest({
        resampleMetadata: {
          source: { id: "seg-orig", revision: 1 },
          sourceKind: "segmentation",
          targetGridArtifact: null,
          algorithmId: "spatial.resample.simpleitk",
          algorithmVersion: "1.0.0",
          interpolation: "linear",
          outsideValue: 0,
        },
      }),
    )
    expect(badInterp.ok).toBe(false)
    expect(badInterp.issues.some((i) => i.code === "INVALID_SPATIAL_GRID")).toBe(
      true,
    )

    // 5. Missing sourceEdge / missing required fields -> REJECT INVALID_SPATIAL_GRID
    const missingEdge = verify(
      buildResampledManifest({ includeSourceEdge: false }),
    )
    expect(missingEdge.ok).toBe(false)
    expect(
      missingEdge.issues.some((i) => i.code === "INVALID_SPATIAL_GRID"),
    ).toBe(true)

    const minimalSpoof = verify(
      buildResampledManifest({
        resampleMetadata: { algorithmId: "spatial.resample.fake" },
      }),
    )
    expect(minimalSpoof.ok).toBe(false)
    expect(
      minimalSpoof.issues.some((i) => i.code === "INVALID_SPATIAL_GRID"),
    ).toBe(true)

    // 6. Disagreeing targetGridArtifact -> REJECT INVALID_SPATIAL_GRID
    const badTargetGrid = verify(
      buildResampledManifest({ includeTargetGridVolume: true }),
    )
    expect(badTargetGrid.ok).toBe(false)
    expect(
      badTargetGrid.issues.some((i) => i.code === "INVALID_SPATIAL_GRID"),
    ).toBe(true)
  })
})

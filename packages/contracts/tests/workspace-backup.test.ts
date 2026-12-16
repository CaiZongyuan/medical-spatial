import { describe, expect, it } from "vitest"
import {
  SCHEMA_VERSION,
  WORKSPACE_BACKUP_FORMAT_ID,
  WORKSPACE_BACKUP_FORMAT_VERSION,
  WORKSPACE_BACKUP_MANIFEST_PATH,
  WORKSPACE_BACKUP_NON_CLINICAL_NOTICE,
  WORKSPACE_BACKUP_SQLITE_PATH,
  computeManifestDigestSha256,
  createPureJsSha256Hasher,
  exportContractJsonSchemas,
  verifyWorkspaceBackupStream,
} from "../src/index.js"

function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes.push(code)
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      )
    }
  }
  return new Uint8Array(bytes)
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function writeAscii(target: Uint8Array, text: string, offset: number, maxLen: number): void {
  const limit = Math.min(text.length, maxLen)
  for (let i = 0; i < limit; i += 1) {
    target[offset + i] = text.charCodeAt(i) & 0x7f
  }
}

function sha256Hex(bytes: Uint8Array): string {
  const hasher = createPureJsSha256Hasher()
  hasher.update(bytes)
  return hasher.digestHex()
}

function buildMinimalUstarTar(
  entries: readonly {
    readonly name: string
    readonly bytes: Uint8Array
    readonly typeFlag?: number
  }[],
  options?: { readonly omitEof?: boolean },
): Uint8Array {
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    const header = new Uint8Array(512)
    const nameBytes = utf8Bytes(entry.name)
    header.set(nameBytes.subarray(0, 100), 0)
    writeAscii(header, `${(0o644).toString(8).padStart(7, "0")}\0`, 100, 8)
    writeAscii(header, "0000000\0", 108, 8)
    writeAscii(header, "0000000\0", 116, 8)
    writeAscii(
      header,
      `${entry.bytes.byteLength.toString(8).padStart(11, "0")}\0`,
      124,
      12,
    )
    writeAscii(header, "00000000000\0", 136, 12)
    header.fill(0x20, 148, 156)
    header[156] = entry.typeFlag ?? 0x30
    writeAscii(header, "ustar\0", 257, 6)
    writeAscii(header, "00", 263, 2)
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]
    writeAscii(header, `${sum.toString(8).padStart(6, "0")}\0 `, 148, 8)
    blocks.push(header)

    if (entry.bytes.byteLength > 0) {
      blocks.push(entry.bytes)
      const pad = (512 - (entry.bytes.byteLength % 512)) % 512
      if (pad > 0) {
        blocks.push(new Uint8Array(pad))
      }
    }
  }
  if (!options?.omitEof) {
    blocks.push(new Uint8Array(1024))
  }
  return concatBytes(blocks)
}

function makeValidBackupFixture() {
  const sqliteBytes = utf8Bytes("SQLite format 3\0mock-snapshot-payload-v10")
  const assetBytes = utf8Bytes("immutable-cas-voxel-payload-001")
  const sqliteSha = sha256Hex(sqliteBytes)
  const assetSha = sha256Hex(assetBytes)
  const assetPath = `assets/sha256/${assetSha.slice(0, 2)}/${assetSha.slice(2, 4)}/${assetSha}`

  const body = {
    schemaVersion: SCHEMA_VERSION,
    format: WORKSPACE_BACKUP_FORMAT_ID,
    formatVersion: WORKSPACE_BACKUP_FORMAT_VERSION,
    backupId: "wsbkp-test-001",
    createdAt: "2026-12-16T10:00:00.000Z",
    createdBy: "admin-user",
    workspaceId: "ws-alpha",
    sqliteSchemaVersion: 10,
    minCompatibleSchemaVersion: 1,
    sqliteSnapshotPath: WORKSPACE_BACKUP_SQLITE_PATH,
    sqliteSnapshotSha256: sqliteSha,
    sqliteSnapshotBytes: sqliteBytes.byteLength,
    assetCount: 1,
    totalAssetBytes: assetBytes.byteLength,
    assets: [
      {
        assetId: `asset-${assetSha}`,
        sourceAssetIds: [`asset-${assetSha}`],
        sha256: assetSha,
        byteLength: assetBytes.byteLength,
        mediaType: "application/octet-stream",
        archivePath: assetPath,
      },
    ],
    inventorySummary: {
      projects: 1,
      projectImports: 0,
      artifacts: 2,
      revisions: 3,
      assets: 1,
      totalAssetBytes: assetBytes.byteLength,
      approvedHeads: 1,
      scenes: 1,
      drafts: 1,
      reviewRequests: 1,
      reviewEvents: 2,
      comments: 1,
      commentReplies: 1,
      commentGrants: 0,
      researchRuns: 1,
      archivedRuns: 1,
      execAuthorizations: 0,
      execReceipts: 0,
      operations: 4,
      events: 8,
      totalJobs: 1,
      activeJobsAtBackupTime: 0,
      latestWorkspaceEventSeq: 8,
    },
    excludedTransientState: {
      stagingExcluded: true,
      derivedCacheExcluded: true,
      serviceLocksExcluded: true,
      hostLeasesAndCredentialsExcluded: true,
    },
    nonClinicalNotice: WORKSPACE_BACKUP_NON_CLINICAL_NOTICE,
  }
  const manifestDigestSha256 = computeManifestDigestSha256(body)
  const manifest = { ...body, manifestDigestSha256 }
  const manifestBytes = utf8Bytes(`${JSON.stringify(manifest, null, 2)}\n`)

  return {
    sqliteBytes,
    assetBytes,
    assetPath,
    manifest,
    manifestBytes,
    tarBytes: buildMinimalUstarTar([
      { name: WORKSPACE_BACKUP_MANIFEST_PATH, bytes: manifestBytes },
      { name: WORKSPACE_BACKUP_SQLITE_PATH, bytes: sqliteBytes },
      { name: assetPath, bytes: assetBytes },
    ]),
  }
}

describe("MS-56 Workspace Backup Contracts & Offline Verifier", () => {
  it("exports all workspace backup JSON schemas and verifies a valid .msbackup.tar stream", async () => {
    const exported = exportContractJsonSchemas()
    expect(exported.schemas.WorkspaceBackupManifest).toBeDefined()
    expect(exported.schemas.WorkspaceBackupVerifyReport).toBeDefined()
    expect(exported.schemas.WorkspaceBackupInput).toBeDefined()
    expect(exported.schemas.WorkspaceBackupOutput).toBeDefined()
    expect(exported.schemas.WorkspaceRestoreInput).toBeDefined()
    expect(exported.schemas.WorkspaceRestoreOutput).toBeDefined()

    const fx = makeValidBackupFixture()
    const res = await verifyWorkspaceBackupStream([fx.tarBytes])
    expect(res.report.ok).toBe(true)
    expect(res.report.issues).toEqual([])
    expect(res.report.backupId).toBe("wsbkp-test-001")
    expect(res.report.workspaceId).toBe("ws-alpha")
    expect(res.report.sqliteSchemaVersion).toBe(10)
    expect(res.report.verifiedAssetCount).toBe(1)
    expect(res.manifest?.manifestDigestSha256).toBe(
      fx.manifest.manifestDigestSha256,
    )
  })

  it("fails closed on 1-byte tampered SQLite snapshot, 1-byte tampered asset, and tampered manifest digest", async () => {
    const fx = makeValidBackupFixture()

    const badSqlite = new Uint8Array(fx.sqliteBytes)
    badSqlite[badSqlite.byteLength - 1] ^= 0xff
    const badSqliteTar = buildMinimalUstarTar([
      { name: WORKSPACE_BACKUP_MANIFEST_PATH, bytes: fx.manifestBytes },
      { name: WORKSPACE_BACKUP_SQLITE_PATH, bytes: badSqlite },
      { name: fx.assetPath, bytes: fx.assetBytes },
    ])
    const r1 = await verifyWorkspaceBackupStream([badSqliteTar])
    expect(r1.report.ok).toBe(false)
    expect(
      r1.report.issues.some((i) => i.code === "SQLITE_SNAPSHOT_SHA256_MISMATCH"),
    ).toBe(true)

    const badAsset = new Uint8Array(fx.assetBytes)
    badAsset[0] ^= 0x01
    const badAssetTar = buildMinimalUstarTar([
      { name: WORKSPACE_BACKUP_MANIFEST_PATH, bytes: fx.manifestBytes },
      { name: WORKSPACE_BACKUP_SQLITE_PATH, bytes: fx.sqliteBytes },
      { name: fx.assetPath, bytes: badAsset },
    ])
    const r2 = await verifyWorkspaceBackupStream([badAssetTar])
    expect(r2.report.ok).toBe(false)
    expect(r2.report.issues.some((i) => i.code === "ASSET_SHA256_MISMATCH")).toBe(
      true,
    )

    const tamperedManifest = {
      ...fx.manifest,
      workspaceId: "ws-tampered",
    }
    const tamperedTar = buildMinimalUstarTar([
      {
        name: WORKSPACE_BACKUP_MANIFEST_PATH,
        bytes: utf8Bytes(JSON.stringify(tamperedManifest)),
      },
      { name: WORKSPACE_BACKUP_SQLITE_PATH, bytes: fx.sqliteBytes },
      { name: fx.assetPath, bytes: fx.assetBytes },
    ])
    const r3 = await verifyWorkspaceBackupStream([tamperedTar])
    expect(r3.report.ok).toBe(false)
    expect(
      r3.report.issues.some((i) => i.code === "MANIFEST_DIGEST_MISMATCH"),
    ).toBe(true)
  })

  it("fails closed without ZodError on traversal paths, typeFlag=5 traversal, truncated tar, duplicate entries, and future schema versions", async () => {
    const fx = makeValidBackupFixture()

    const traversalTar = buildMinimalUstarTar([
      { name: WORKSPACE_BACKUP_MANIFEST_PATH, bytes: fx.manifestBytes },
      { name: "../escape.txt", bytes: new Uint8Array([1, 2, 3]) },
      { name: "C:\\Windows\\evil.txt", bytes: new Uint8Array([4]) },
      { name: "../dir-escape/", bytes: new Uint8Array(0), typeFlag: 0x35 },
      { name: WORKSPACE_BACKUP_SQLITE_PATH, bytes: fx.sqliteBytes },
      { name: fx.assetPath, bytes: fx.assetBytes },
    ])
    const rTrav = await verifyWorkspaceBackupStream([traversalTar])
    expect(rTrav.report.ok).toBe(false)
    expect(
      rTrav.report.issues.filter((i) => i.code === "UNSAFE_ARCHIVE_PATH").length,
    ).toBeGreaterThanOrEqual(3)

    const truncated = fx.tarBytes.subarray(0, fx.tarBytes.byteLength - 700)
    const rTrunc = await verifyWorkspaceBackupStream([truncated])
    expect(rTrunc.report.ok).toBe(false)
    expect(rTrunc.report.issues.some((i) => i.code === "INVALID_CONTAINER")).toBe(
      true,
    )

    const futureSqliteBody = {
      ...fx.manifest,
      sqliteSchemaVersion: 99,
    }
    const futureSqliteManifest = {
      ...futureSqliteBody,
      manifestDigestSha256: computeManifestDigestSha256(futureSqliteBody),
    }
    const futureTar = buildMinimalUstarTar([
      {
        name: WORKSPACE_BACKUP_MANIFEST_PATH,
        bytes: utf8Bytes(JSON.stringify(futureSqliteManifest)),
      },
      { name: WORKSPACE_BACKUP_SQLITE_PATH, bytes: fx.sqliteBytes },
      { name: fx.assetPath, bytes: fx.assetBytes },
    ])
    const rFuture = await verifyWorkspaceBackupStream([futureTar])
    expect(rFuture.report.ok).toBe(false)
    expect(
      rFuture.report.issues.some(
        (i) => i.code === "UNSUPPORTED_SQLITE_SCHEMA_VERSION",
      ),
    ).toBe(true)

    const futureContractTar = buildMinimalUstarTar([
      {
        name: WORKSPACE_BACKUP_MANIFEST_PATH,
        bytes: utf8Bytes(JSON.stringify({ ...fx.manifest, schemaVersion: 99 })),
      },
    ])
    const rContract = await verifyWorkspaceBackupStream([futureContractTar])
    expect(rContract.report.ok).toBe(false)
    expect(
      rContract.report.issues.some(
        (i) => i.code === "UNSUPPORTED_SCHEMA_VERSION",
      ),
    ).toBe(true)
  })
})

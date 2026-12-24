import assert from "node:assert/strict"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import {
  CORE_PROTOCOL_VERSION,
  CORE_RELEASE_VERSION,
  CORE_SQLITE_SCHEMA_VERSION,
  findLocalPathOrSecretLeaks,
  sha256Buffer,
} from "./core-release-lib.mjs"
import {
  WEB_EMBED_PROTOCOL_ID,
  WEB_EMBED_PROTOCOL_VERSION,
  WEB_RELEASE_VERSION,
  auditStudioOfflineBundle,
  buildWebCompatibilityMatrix,
  buildWebLicenseInventory,
  buildWebSbom,
  createDeterministicTarGz,
  extractTarGzSafe,
  readNpmLicenseFromPnpmStore,
  validateWebSbomDocument,
} from "./web-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const WEB_RELEASE_DOCS_DIR = join(REPO_ROOT, "docs", "release", "web-v1")

test("committed Web CycloneDX 1.5 SBOM matches live pnpm-lock.yaml and excludes Core server & mandatory LLMs", () => {
  const sbomPath = join(WEB_RELEASE_DOCS_DIR, "sbom.cdx.json")
  assert.equal(existsSync(sbomPath), true, "docs/release/web-v1/sbom.cdx.json must exist")
  const committed = JSON.parse(readFileSync(sbomPath, "utf8"))

  const validation = validateWebSbomDocument(committed)
  assert.equal(
    validation.ok,
    true,
    `Committed Web SBOM failed validation: ${validation.issues.join("; ")}`,
  )

  const { sbom: live, lockDigests } = buildWebSbom({ repoRoot: REPO_ROOT })
  assert.equal(committed.bomFormat, "CycloneDX")
  assert.equal(committed.specVersion, "1.5")
  assert.equal(committed.serialNumber, live.serialNumber)

  const propMap = new Map(committed.metadata.properties.map((p) => [p.name, p.value]))
  assert.equal(
    propMap.get("ms:lockSha256:pnpm-lock.yaml"),
    lockDigests["pnpm-lock.yaml"].sha256,
    "Web SBOM pnpm-lock.yaml canonical LF digest mismatch",
  )
  assert.equal(propMap.get("ms:requiredCoreSqliteSchemaVersion"), String(CORE_SQLITE_SCHEMA_VERSION))
  assert.equal(propMap.get("ms:onlineLlmMandatory"), "false")
  assert.equal(propMap.get("ms:coreServerBundled"), "false")

  const committedRefs = committed.components.map((c) => c["bom-ref"]).sort()
  const liveRefs = live.components.map((c) => c["bom-ref"]).sort()
  assert.deepEqual(committedRefs, liveRefs)
  assert.deepEqual(committed.dependencies, live.dependencies)
  assert.deepEqual(findLocalPathOrSecretLeaks(committed), [])
})

test("committed Web license inventory is complete with zero unknown and zero strong copyleft licenses", () => {
  const sbom = JSON.parse(readFileSync(join(WEB_RELEASE_DOCS_DIR, "sbom.cdx.json"), "utf8"))
  const committed = JSON.parse(readFileSync(join(WEB_RELEASE_DOCS_DIR, "licenses.json"), "utf8"))
  const live = buildWebLicenseInventory({ sbom, repoRoot: REPO_ROOT })

  assert.deepEqual(committed, live)
  assert.equal(committed.auditSummary.unknownLicenseCount, 0)
  assert.equal(committed.auditSummary.strongCopyleftCount, 0)
  assert.equal(committed.auditSummary.coreServerBundled, false)
  assert.equal(committed.auditSummary.onlineLlmMandatory, false)
  assert.equal(committed.auditSummary.offlineFontsBundled, true)
  assert.equal(committed.components.length, sbom.components.length)
  assert.equal(committed.publicCaseDataAttribution.spdxLicense, "CC-BY-4.0")
  assert.equal(committed.publicCaseDataAttribution.rawBinariesCommittedToGit, false)
  assert.deepEqual(findLocalPathOrSecretLeaks(committed), [])
})

test("committed Web compatibility matrix aligns Core v1.0 & Web v1.0 digests, SQLite v11, evidence reports & separate verdicts", () => {
  const matrixPath = join(WEB_RELEASE_DOCS_DIR, "compatibility-matrix.json")
  assert.equal(existsSync(matrixPath), true)
  const committed = JSON.parse(readFileSync(matrixPath, "utf8"))
  const { lockDigests } = buildWebSbom({ repoRoot: REPO_ROOT })
  const live = buildWebCompatibilityMatrix({ repoRoot: REPO_ROOT, lockDigests })

  assert.equal(committed.releaseVersion, WEB_RELEASE_VERSION)
  assert.equal(committed.requiredCoreRelease.releaseVersion, CORE_RELEASE_VERSION)
  assert.equal(committed.requiredCoreRelease.sqliteSchemaVersion, CORE_SQLITE_SCHEMA_VERSION)
  assert.equal(committed.requiredCoreRelease.serviceProtocolVersion, CORE_PROTOCOL_VERSION)
  assert.equal(committed.embedProtocol.protocolId, WEB_EMBED_PROTOCOL_ID)
  assert.equal(committed.embedProtocol.protocolVersion, WEB_EMBED_PROTOCOL_VERSION)
  assert.equal(committed.webBuildProvenance.offlineSelfContained, true)
  assert.equal(committed.webBuildProvenance.externalCdnUrlCount, 0)
  assert.equal(committed.webBuildProvenance.onlineLlmMandatory, false)

  assert.deepEqual(committed.lockfiles, live.lockfiles)
  assert.deepEqual(committed.requiredCoreRelease.lockfiles, live.requiredCoreRelease.lockfiles)
  assert.deepEqual(committed.deliverables, live.deliverables)
  assert.equal(committed.deliverables.hostSdkPackage?.name, "@medical-spatial/host")
  assert.ok(
    Array.isArray(committed.releaseArtifacts) &&
      committed.releaseArtifacts.length >= 5 &&
      committed.releaseArtifacts.some((a) => a.packageName === "@medical-spatial/host"),
    "Web compatibility-matrix.json must record packed Web release artifact SHA-256 digests including @medical-spatial/host",
  )

  // Separate Core vs Web acceptance verdicts MUST be recorded explicitly
  assert.ok(committed.acceptanceVerdicts?.coreV1?.verdict)
  assert.ok(committed.acceptanceVerdicts?.webStudioV1?.verdict)

  for (const relPath of Object.values(committed.requiredCoreRelease.coreReleaseDocs)) {
    assert.equal(existsSync(join(REPO_ROOT, relPath)), true, `Missing Core release doc: ${relPath}`)
  }
  for (const relPath of Object.values(committed.linkedEvidenceReports)) {
    assert.equal(existsSync(join(REPO_ROOT, relPath)), true, `Missing linked evidence report: ${relPath}`)
  }
  assert.deepEqual(
    findLocalPathOrSecretLeaks(
      readFileSync(join(REPO_ROOT, "docs", "evidence", "M5", "MS-70.md"), "utf8"),
    ),
    [],
    "docs/evidence/M5/MS-70.md must contain zero local filesystem path or secret leaks",
  )
  assert.deepEqual(findLocalPathOrSecretLeaks(committed), [])
})

test("Web delivery guide covers startup, migration/rollback, permissions, API, examples, MS-69 eval, MS-60 vs MS-70 perf & residual limits with zero path leaks", () => {
  const guidePath = join(WEB_RELEASE_DOCS_DIR, "delivery-guide.md")
  assert.equal(existsSync(guidePath), true, "docs/release/web-v1/delivery-guide.md must exist")
  const text = readFileSync(guidePath, "utf8")
  assert.deepEqual(findLocalPathOrSecretLeaks(text), [])

  const requiredTopics = [
    "medical serve",
    "--web",
    "--web-dir",
    "--allowed-embed-origins",
    "SHA256SUMS.txt",
    "v10",
    "UNSUPPORTED_SCHEMA_VERSION",
    "WORKER_UNAVAILABLE",
    "WebGL",
    "Last-Event-ID",
    "426",
    "workspace.backup",
    "workspace.restore",
    "review.approve",
    "MS-60",
    "MS-69",
    "MS-70",
    "Minimal Host",
    "Studio",
    "not_executed_unconfigured_credential",
  ]
  for (const token of requiredTopics) {
    assert.equal(
      text.includes(token),
      true,
      `delivery-guide.md must document required topic "${token}"`,
    )
  }
})

test("Studio offline bundle has zero external CDN/font URLs and deterministic tar.gz packing is reproducible", () => {
  const studioDist = join(REPO_ROOT, "apps", "studio", "dist")
  if (existsSync(join(studioDist, "index.html"))) {
    const audit = auditStudioOfflineBundle(studioDist)
    assert.equal(audit.ok, true, `Studio offline audit failed: ${audit.issues.join("; ")}`)
    assert.equal(audit.externalCdnMatches.length, 0)
    assert.ok(audit.bundledFontCount >= 1, "Expected bundled local .woff2 fonts")
  }

  const tmp = mkdtempSync(join(tmpdir(), "ms70-tar-unit-"))
  try {
    const src = join(tmp, "src")
    mkdirSync(join(src, "assets"), { recursive: true })
    writeFileSync(join(src, "index.html"), "<!doctype html><html><body>OK</body></html>\n", "utf8")
    writeFileSync(join(src, "assets", "app.js"), "console.log('offline');\n", "utf8")

    const tgzA = join(tmp, "a.tar.gz")
    const tgzB = join(tmp, "b.tar.gz")
    const resA = createDeterministicTarGz(src, tgzA, { prefix: "studio-web-v1.0" })
    const resB = createDeterministicTarGz(src, tgzB, { prefix: "studio-web-v1.0" })
    assert.equal(resA.sha256, resB.sha256, "Deterministic tar.gz must produce bit-identical SHA-256")
    assert.equal(resA.entryCount, 2)

    const outDir = join(tmp, "unpacked")
    const extracted = extractTarGzSafe(tgzA, outDir)
    assert.equal(extracted.length, 2)
    assert.equal(
      readFileSync(join(outDir, "studio-web-v1.0", "assets", "app.js"), "utf8"),
      "console.log('offline');\n",
    )
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient cleanup delay
    }
  }
})

function buildCraftedTarGz(entries) {
  const chunks = []
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0)
    const data = entry.data ? Buffer.from(entry.data) : Buffer.alloc(0)
    const declaredSize = entry.declaredSize ?? data.byteLength
    header.write(entry.name, 0, 100, "utf8")
    header.write("0000644\0", 100, "ascii")
    header.write("0000000\0", 108, "ascii")
    header.write("0000000\0", 116, "ascii")
    header.write(`${declaredSize.toString(8).padStart(11, "0")}\0`, 124, "ascii")
    header.write("00000000000\0", 136, "ascii")
    header.fill(0x20, 148, 156)
    header[156] = entry.typeFlag ?? 0x30
    header.write("ustar\0", 257, "ascii")
    header.write("00", 263, "ascii")
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii")
    chunks.push(header)
    if (data.byteLength > 0) {
      chunks.push(data)
      const rem = data.byteLength % 512
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

test("extractTarGzSafe rejects Windows drive escapes, symlinks, hardlinks, PAX, GNU LongName, collisions & duplicate paths fail-closed (B1)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ms70-tar-sec-"))
  try {
    const cases = [
      {
        label: "windows-backslash-drive",
        entries: [{ name: "C:\\evil.txt", data: "pwned" }],
      },
      {
        label: "windows-relative-drive",
        entries: [{ name: "Z:evil-rel.txt", data: "pwned" }],
      },
      {
        label: "symlink-0x32",
        entries: [{ name: "link.txt", typeFlag: 0x32, data: "" }],
      },
      {
        label: "hardlink-0x31",
        entries: [{ name: "hlink.txt", typeFlag: 0x31, data: "" }],
      },
      {
        label: "pax-header-0x78",
        entries: [{ name: "PaxHeader/foo", typeFlag: 0x78, data: "12 path=ok\n" }],
      },
      {
        label: "gnu-longname-0x4c",
        entries: [{ name: "././@LongLink", typeFlag: 0x4c, data: "longname.txt\0" }],
      },
      {
        label: "duplicate-normalized-path",
        entries: [
          { name: "a/b.txt", data: "first" },
          { name: "./a/b.txt", data: "second" },
        ],
      },
      {
        label: "duplicate-case-folded-path",
        entries: [
          { name: "a/b.txt", data: "first" },
          { name: "a/B.txt", data: "second" },
        ],
      },
      {
        label: "file-vs-parent-dir-collision",
        entries: [
          { name: "a/b", data: "file" },
          { name: "a/b/c.txt", data: "child" },
        ],
      },
      {
        label: "size-out-of-bounds",
        entries: [{ name: "trunc.txt", data: "hi", declaredSize: 65536 }],
      },
    ]

    for (const tc of cases) {
      const tgzPath = join(tmp, `${tc.label}.tar.gz`)
      const outDir = join(tmp, `out-${tc.label}`)
      writeFileSync(tgzPath, buildCraftedTarGz(tc.entries))
      assert.throws(
        () => extractTarGzSafe(tgzPath, outDir),
        `Expected extractTarGzSafe to reject adversarial archive "${tc.label}"`,
      )
      assert.equal(
        existsSync(outDir),
        false,
        `Rejected archive "${tc.label}" must not leave partial extracted files on disk`,
      )
    }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient cleanup delay
    }
  }
})

test("auditStudioOfflineBundle rejects external https, protocol-relative //, CSS url(), and CSS @import remote URLs (B2)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ms70-offline-sec-"))
  try {
    function makeBundle(name, { html, css, js }) {
      const dir = join(tmp, name)
      mkdirSync(join(dir, "assets"), { recursive: true })
      writeFileSync(join(dir, "index.html"), html, "utf8")
      writeFileSync(join(dir, "assets", "app.css"), css, "utf8")
      writeFileSync(join(dir, "assets", "app.js"), js, "utf8")
      writeFileSync(join(dir, "assets", "geist.woff2"), Buffer.from("wOF2"))
      return dir
    }

    const baseHtml = '<!doctype html><html><head><link rel="stylesheet" href="./assets/app.css"></head><body><script type="module" src="./assets/app.js"></script></body></html>'
    const baseCss = '@font-face { font-family: Geist; src: url("./geist.woff2") format("woff2"); }'
    const baseJs = 'console.log("strictly offline");'

    // Clean baseline passes
    const cleanAudit = auditStudioOfflineBundle(
      makeBundle("clean", { html: baseHtml, css: baseCss, js: baseJs }),
    )
    assert.equal(cleanAudit.ok, true)

    const adversarial = [
      {
        name: "html-google-fonts",
        html: baseHtml.replace("</head>", '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter"></head>'),
        css: baseCss,
        js: baseJs,
      },
      {
        name: "html-protocol-relative-script",
        html: baseHtml.replace("</body>", '<script src="//cdn.example.com/app.js"></script></body>'),
        css: baseCss,
        js: baseJs,
      },
      {
        name: "css-https-url",
        html: baseHtml,
        css: `${baseCss}\n.x { background: url(https://evil.test/font.woff2); }`,
        js: baseJs,
      },
      {
        name: "css-protocol-relative-url",
        html: baseHtml,
        css: `${baseCss}\n.x { background: url(//evil.test/font.woff2); }`,
        js: baseJs,
      },
      {
        name: "css-remote-import",
        html: baseHtml,
        css: `@import "https://evil.test/styles.css";\n${baseCss}`,
        js: baseJs,
      },
      {
        name: "js-protocol-relative-literal",
        html: baseHtml,
        css: baseCss,
        js: 'const cdn = "//cdn.example.com/app.js"; console.log(cdn);',
      },
    ]

    for (const tc of adversarial) {
      const res = auditStudioOfflineBundle(makeBundle(tc.name, tc))
      assert.equal(
        res.ok,
        false,
        `Expected auditStudioOfflineBundle to reject "${tc.name}"`,
      )
      assert.ok(
        res.externalCdnMatches.length >= 1,
        `Expected externalCdnMatches >= 1 for "${tc.name}"`,
      )
    }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient cleanup delay
    }
  }
})

test("readNpmLicenseFromPnpmStore reads hash-truncated pnpm store package licenses directly from disk", () => {
  const lic = readNpmLicenseFromPnpmStore(REPO_ROOT, "@cornerstonejs/metadata", "5.29.5")
  assert.equal(lic, "MIT")
})

test("live upgrade-failure rollback preserves workspaceId, projectId & approvedHead after v999 schema rejection", async () => {
  const coreDist = join(REPO_ROOT, "packages", "core", "dist", "index.js")
  const serverDist = join(REPO_ROOT, "apps", "server", "dist", "service-manager.js")
  const sdkDist = join(REPO_ROOT, "packages", "sdk", "dist", "index.js")
  const contractsDist = join(REPO_ROOT, "packages", "contracts", "dist", "index.js")
  if (!existsSync(coreDist) || !existsSync(serverDist) || !existsSync(sdkDist)) {
    return
  }

  const {
    CoreStoreError,
    OperationRegistry,
    WorkspaceStore,
    computeSegmentationContentHash,
    registerDefaultCoreOperations,
  } = await import("../packages/core/dist/index.js")
  const { ensureWorkspaceService } = await import("../apps/server/dist/service-manager.js")
  const { createClient } = await import("../packages/sdk/dist/index.js")
  const {
    SCHEMA_VERSION,
    SERVICE_PERMISSIONS,
    verifyWorkspaceBackupStream,
  } = await import("../packages/contracts/dist/index.js")

  const tmp = mkdtempSync(join(tmpdir(), "ms70-rollback-unit-"))
  const wsDir = join(tmp, "ws-live")
  const failDir = join(tmp, "ws-failed-upgrade")
  const restoreAdminDir = join(tmp, "ws-restore-admin")
  const restoreRootDir = join(tmp, "restore-roots")
  const rollbackDir = join(restoreRootDir, "ws-restored")
  const backupDir = join(tmp, "backups")
  for (const d of [wsDir, failDir, restoreAdminDir, rollbackDir, backupDir]) {
    mkdirSync(d, { recursive: true })
  }

  let svc = null
  let restoreAdmin = null
  try {
    // 1. Seed a real v10 workspace with a project and human-approved segmentation (`approvedHead = seg-rb-1@2`)
    const wsId = "ws-ms70-rollback-test"
    const projId = "proj-ms70-rollback"
    const seedStore = WorkspaceStore.open({ workspaceDir: wsDir, workspaceId: wsId })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => seedStore }),
    )
    const owner = {
      actorId: "clinician-owner-rb",
      actorType: "human",
      principalKind: "cli",
      allowedWorkspaces: [wsId],
      allowedProjects: ["*"],
      permissions: Object.values(SERVICE_PERMISSIONS),
    }
    const reviewer = {
      actorId: "clinician-reviewer-rb",
      actorType: "human",
      principalKind: "cli",
      allowedWorkspaces: [wsId],
      allowedProjects: ["*"],
      permissions: Object.values(SERVICE_PERMISSIONS),
    }
    seedStore.createProject({ projectId: projId, name: "Rollback Test Project" })

    const grid = {
      schemaVersion: SCHEMA_VERSION,
      spatial: {
        kind: "patient",
        frameId: "frame-lps-ms70-rb",
        dicomFrameOfReferenceUID: "1.2.840.10008.99.70.1",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [4, 4, 2],
      voxelToWorld: [1, 0, 0, -10, 0, 1, 0, -20, 0, 0, 2, 0, 0, 0, 0, 1],
      storageOrder: "x-fastest",
      dtype: "int16",
    }
    const volBytes = new Uint8Array(4 * 4 * 2 * 2)
    volBytes.fill(7)
    const volume = seedStore.putVolume({
      projectId: projId,
      artifactId: "vol-rb-1",
      name: "Rollback CT Volume",
      actorId: owner.actorId,
      idempotencyKey: "rb-vol-1",
      grid,
      bytes: volBytes,
      metadata: {},
    })
    const volRef = { id: volume.revision.id, revision: volume.revision.revision }
    const ckptV1 = seedStore.putArtifact({
      projectId: projId,
      artifactId: "seg-rb-1",
      kind: "segmentation",
      name: "Rollback Seg",
      actorId: owner.actorId,
      idempotencyKey: "rb-seg-v1",
      operationName: "segmentation.import",
      bytes: Buffer.from("ZSTD-MASK-RB-V1", "utf8"),
      mediaType: "application/zstd",
      assetRole: "mask-checkpoint",
      spatial: grid.spatial,
      sources: [volRef],
      payload: { placeholder: true },
    })
    const ckptAsset = ckptV1.revision.assets[0]
    const segGrid = { ...grid, dtype: "uint8" }
    const sliceDigests = [
      sha256Buffer(Buffer.from("rb-slice-0", "utf8")),
      sha256Buffer(Buffer.from("rb-slice-1", "utf8")),
    ]
    const draftSegPayload = {
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      targetVolume: volRef,
      grid: segGrid,
      regularGrid: segGrid,
      overlapPolicy: "allow-overlap",
      approvedHead: null,
      referenceStatus: "unapproved-reference",
      sourceSeg: null,
      segmentCount: 1,
      segments: [
        {
          segmentId: "seg-tumor",
          segmentNumber: 1,
          label: "Tumor",
          voxelCount: 6,
          volumeMm3: 12,
          volumeMl: 0.012,
          bboxIjk: [0, 2, 0, 2, 0, 2],
          nonEmptySlices: [0, 1],
          nonEmptySliceCount: 2,
          sliceDigestsSha256: sliceDigests,
          logicalMaskSha256: "0".repeat(64),
          objectDigestSha256: "0".repeat(64),
          checkpointIndex: {
            schemaVersion: SCHEMA_VERSION,
            encodingVersion: 1,
            codec: "zstd",
            compressionLevel: 1,
            chunkDepthZ: 2,
            segmentNumber: 1,
            segmentLabel: "Tumor",
            referenceGrid: segGrid,
            empty: false,
            bboxXYZ: [0, 2, 0, 2, 0, 2],
            localDimsXYZ: [2, 2, 2],
            rowStrideBytes: 1,
            voxelCount: 6,
            logicalMaskSha256: "0".repeat(64),
            payloadByteLength: ckptAsset.byteLength,
            indexByteLength: 64,
            chunks: [
              {
                chunkIndex: 0,
                localZStart: 0,
                localZEnd: 2,
                globalZStart: 0,
                globalZEnd: 2,
                byteOffset: 0,
                compressedByteLength: ckptAsset.byteLength,
                uncompressedByteLength: 4,
                compressedSha256: ckptAsset.sha256,
                uncompressedSha256: ckptAsset.sha256,
              },
            ],
          },
          checkpointAssetId: ckptAsset.assetId,
          checkpointAsset: {
            assetId: ckptAsset.assetId,
            sha256: ckptAsset.sha256,
            byteLength: ckptAsset.byteLength,
            mediaType: ckptAsset.mediaType,
          },
          referencedFrameCount: 2,
          zeroFilledSliceCount: 0,
          sourceFrameCount: 2,
          sourceSopReferences: [],
        },
      ],
      overlapSummary: [],
      contentDigestSha256: "0".repeat(64),
      segmentationLogicalDigestSha256: "0".repeat(64),
    }
    const computed = computeSegmentationContentHash({
      ...draftSegPayload,
      sourceFormat: "nifti",
    })
    const logical = computed.recomputedLogicalDigests.get("seg-tumor")
    const objectDigest = computed.recomputedObjectDigests.get("seg-tumor")
    const segPayloadV2 = {
      ...draftSegPayload,
      segments: [
        {
          ...draftSegPayload.segments[0],
          logicalMaskSha256: logical,
          objectDigestSha256: objectDigest,
          checkpointIndex: {
            ...draftSegPayload.segments[0].checkpointIndex,
            logicalMaskSha256: logical,
          },
        },
      ],
      contentDigestSha256: computed.contentHash,
      segmentationLogicalDigestSha256: logical,
    }

    const segV2 = seedStore.putArtifact({
      projectId: projId,
      artifactId: "seg-rb-1",
      kind: "segmentation",
      name: "Rollback Seg",
      actorId: owner.actorId,
      idempotencyKey: "rb-seg-v2",
      operationName: "segmentation.applyPatch",
      parentRevision: 1,
      bytes: Buffer.from("ZSTD-MASK-RB-V1", "utf8"),
      mediaType: "application/zstd",
      assetRole: "mask-checkpoint",
      spatial: grid.spatial,
      sources: [volRef],
      payload: segPayloadV2,
    })
    const segRef = { id: segV2.revision.id, revision: segV2.revision.revision }

    const valRes = await registry.execute({
      operationId: "review.validateCandidate",
      principal: owner,
      workspaceId: wsId,
      projectId: projId,
      input: { candidate: segRef },
    })
    assert.equal(valRes.kind, "sync")
    const valData = valRes.response.data
    assert.equal(valData.passed, true)

    const draftRes = await registry.execute({
      operationId: "draft.create",
      principal: owner,
      workspaceId: wsId,
      projectId: projId,
      idempotencyKey: "rb-draft-1",
      input: { base: segRef },
    })
    const draftId = draftRes.response.data.draft.draftId

    const subRes = await registry.execute({
      operationId: "draft.submitReview",
      principal: owner,
      workspaceId: wsId,
      projectId: projId,
      idempotencyKey: "rb-submit-1",
      input: {
        draftId,
        expectedCandidate: segRef,
        validationId: valData.validationId,
        note: "Pre-upgrade candidate",
      },
    })
    const reviewId = subRes.response.data.reviewId

    const appRes = await registry.execute({
      operationId: "review.approve",
      principal: reviewer,
      workspaceId: wsId,
      projectId: projId,
      idempotencyKey: "rb-approve-1",
      input: {
        reviewId,
        expectedCandidate: segRef,
        expectedBaseApproved: null,
        expectedContentHash: valData.contentHash,
        validationId: valData.validationId,
        reason: "Approved before upgrade",
      },
    })
    assert.equal(appRes.kind, "sync")
    assert.deepEqual(appRes.response.data.approvedHead, segRef)
    assert.equal(seedStore.getWorkspaceInfo().sqlite.schemaUserVersion, CORE_SQLITE_SCHEMA_VERSION)
    seedStore.close()

    // 2. Take authoritative online backup via Core Service
    svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: wsId,
      hostName: "ms70-rollback-unit",
      mode: "standalone",
      port: 0,
      persistentWorker: false,
      initialCredentials: [
        {
          principal: {
            actorId: "admin-rb",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [wsId],
            allowedProjects: ["*"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
      ],
    })
    const client = createClient({
      baseUrl: svc.baseUrl,
      token: svc.issuedCredentials[0].token,
      workspaceId: wsId,
    })
    const backup = await client.backupWorkspace({
      workspaceId: wsId,
      backupId: "wsbkp-unit-rb",
      idempotencyKey: "ms70-unit-rb-backup",
    })
    const backupBytes = (await client.assets.read(backup.data.packageAsset.assetId)).bytes
    const backupPath = join(backupDir, "pre-upgrade.msbackup.tar")
    writeFileSync(backupPath, backupBytes)
    const backupShaBefore = sha256Buffer(backupBytes)

    // Verify backup 100% offline
    const offlineCheck = await verifyWorkspaceBackupStream(
      (async function* () {
        yield backupBytes
      })(),
      { backupFileName: "pre-upgrade.msbackup.tar" },
    )
    assert.equal(offlineCheck.report.ok, true)

    await svc.stop()
    svc = null

    // 3. Simulate failed upgrade (`PRAGMA user_version = 999`) -> must fail closed!
    copyFileSync(join(wsDir, "core.sqlite"), join(failDir, "core.sqlite"))
    const rawDb = new DatabaseSync(join(failDir, "core.sqlite"))
    rawDb.exec("PRAGMA user_version = 999;")
    rawDb.close()

    assert.throws(
      () => WorkspaceStore.open({ workspaceDir: failDir, workspaceId: wsId }),
      (err) =>
        err instanceof CoreStoreError &&
        err.code === "UNSUPPORTED_SCHEMA_VERSION" &&
        err.details?.databaseSchemaVersion === 999,
    )
    assert.equal(sha256Buffer(readFileSync(backupPath)), backupShaBefore)

    // 4. Clean empty-target rollback restore -> verify workspaceId, projectId & approvedHead preserved!
    restoreAdmin = await ensureWorkspaceService({
      workspaceDir: restoreAdminDir,
      workspaceId: "ws-ms70-rb-admin",
      hostName: "ms70-rb-admin",
      mode: "standalone",
      port: 0,
      persistentWorker: false,
      allowedImportRoots: [backupDir],
      allowedRestoreRoots: [restoreRootDir, wsDir],
      initialCredentials: [
        {
          principal: {
            actorId: "admin-rb-restore",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["*", "ws-ms70-rb-admin", wsId],
            allowedProjects: ["*"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
      ],
    })
    const restoreClient = createClient({
      baseUrl: restoreAdmin.baseUrl,
      token: restoreAdmin.issuedCredentials[0].token,
      workspaceId: wsId,
    })
    const restored = await restoreClient.restoreWorkspace({
      workspaceId: wsId,
      backupBytes,
      targetWorkspaceDir: rollbackDir,
      sourceWorkspaceDir: wsDir,
      sourceQuiesced: true,
    })
    const restoredPayload = restored.data ?? restored
    assert.equal(restoredPayload.workspaceId, wsId)
    assert.equal(restoredPayload.reauthRequired, true)
    await restoreAdmin.stop()
    restoreAdmin = null

    const restoredStore = WorkspaceStore.open({ workspaceDir: rollbackDir, workspaceId: wsId })
    try {
      const restoredRegistry = registerDefaultCoreOperations(
        new OperationRegistry({ resolveStore: () => restoredStore }),
      )
      assert.equal(restoredStore.getWorkspaceInfo().workspaceId, wsId)
      assert.equal(restoredStore.getWorkspaceInfo().sqlite.schemaUserVersion, CORE_SQLITE_SCHEMA_VERSION)
      assert.equal(restoredStore.getProject(projId)?.projectId, projId)
      const headRes = await restoredRegistry.execute({
        operationId: "review.getApprovedHead",
        principal: owner,
        workspaceId: wsId,
        projectId: projId,
        input: { artifactId: "seg-rb-1" },
      })
      assert.equal(headRes.kind, "sync")
      assert.deepEqual(headRes.response.data.approvedHead, { id: "seg-rb-1", revision: 2 })
      assert.equal(restoredStore.verifyWorkspace().ok, true)
    } finally {
      restoredStore.close()
    }
  } finally {
    if (svc) await svc.stop().catch(() => {})
    if (restoreAdmin) await restoreAdmin.stop().catch(() => {})
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient Windows cleanup delay
    }
  }
})

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  DEFAULT_LICENSE_NOTICE_PATH,
  DEFAULT_LOCKED_MANIFEST_PATH,
  DEFAULT_PACK_FIXTURE_DIR,
  PACK_ERROR_CODES,
  SUPPORTED_MANIFEST_SCHEMA_VERSION,
  SUPPORTED_PACK_VERSION,
  buildDefaultCasePack,
  computeAggregateInventorySha256,
  computeFileDigest,
  containsLocalPathLeak,
  validateLockedManifestObject,
  verifyDefaultCasePack,
} from "./default-case-pack.mjs"

function createSyntheticFixture(rootDir) {
  const rawDir = join(rootDir, "raw-source")
  mkdirSync(join(rawDir, "ct"), { recursive: true })
  mkdirSync(join(rawDir, "seg"), { recursive: true })

  const ct1Path = join(rawDir, "ct", "1.2.3.1.dcm")
  const ct2Path = join(rawDir, "ct", "1.2.3.2.dcm")
  const seg1Path = join(rawDir, "seg", "1.2.3.99.dcm")
  writeFileSync(ct1Path, Buffer.from("DICM-SYNTH-CT-SLICE-001", "utf8"))
  writeFileSync(ct2Path, Buffer.from("DICM-SYNTH-CT-SLICE-002", "utf8"))
  writeFileSync(seg1Path, Buffer.from("DICM-SYNTH-BINARY-SEG-001", "utf8"))

  const licensePath = join(rootDir, "LICENSE-NOTICE.md")
  writeFileSync(licensePath, "# Synthetic CC BY 4.0 Attribution Notice\n", "utf8")

  const ct1Digest = computeFileDigest(ct1Path)
  const ct2Digest = computeFileDigest(ct2Path)
  const seg1Digest = computeFileDigest(seg1Path)
  const licenseDigest = computeFileDigest(licensePath)

  const ctEntries = [
    {
      relativePath: "ct/1.2.3.1.dcm",
      sopInstanceUID: "1.2.3.1",
      zIndex: 0,
      instanceNumber: 2,
      byteLength: ct1Digest.byteLength,
      sha256: ct1Digest.sha256,
      transferSyntaxUID: "1.2.840.10008.1.2.1",
      originCategory: "original-imaging",
    },
    {
      relativePath: "ct/1.2.3.2.dcm",
      sopInstanceUID: "1.2.3.2",
      zIndex: 1,
      instanceNumber: 1,
      byteLength: ct2Digest.byteLength,
      sha256: ct2Digest.sha256,
      transferSyntaxUID: "1.2.840.10008.1.2.1",
      originCategory: "original-imaging",
    },
  ]
  const segEntries = [
    {
      relativePath: "seg/1.2.3.99.dcm",
      sopInstanceUID: "1.2.3.99",
      instanceNumber: 1,
      byteLength: seg1Digest.byteLength,
      sha256: seg1Digest.sha256,
      transferSyntaxUID: "1.2.840.10008.1.2.1",
      originCategory: "reference-segmentation",
    },
  ]
  const aggSha = computeAggregateInventorySha256([...ctEntries, ...segEntries])

  const manifest = {
    manifestSchemaVersion: SUPPORTED_MANIFEST_SCHEMA_VERSION,
    packId: "synthetic-default-case-test",
    packVersion: SUPPORTED_PACK_VERSION,
    role: "alpha1-default-clinical-case-pack",
    sourceFixtureRef: "synthetic",
    source: {
      collection: "Synthetic-Test",
      doi: "10.7937/QXK2-QG03",
      licenseId: "CC-BY-4.0",
    },
    case: {
      patientId: "SYNTH-001",
    },
    contentOrigins: {
      "original-imaging": {
        category: "original-imaging",
        displayLabelZh: "原始影像",
        displayLabelEn: "Original Imaging",
        included: true,
        immutable: true,
        fileCount: 2,
      },
      "reference-segmentation": {
        category: "reference-segmentation",
        displayLabelZh: "参考分割",
        displayLabelEn: "Reference Segmentation",
        included: true,
        immutable: true,
        approvedByDefault: false,
        fileCount: 1,
      },
      "initial-display-scene": {
        category: "initial-display-scene",
        displayLabelZh: "初始场景",
        displayLabelEn: "Initial Display Scene",
        included: true,
        presentationOnly: true,
        relativePath: "initial-display-scene.json",
      },
      prediction: {
        category: "prediction",
        displayLabelZh: "无模型预测",
        displayLabelEn: "Model Prediction (None)",
        included: false,
        status: "none",
        modelCount: 0,
      },
      "manual-human-edit": {
        category: "manual-human-edit",
        displayLabelZh: "人工草稿",
        displayLabelEn: "Manual Human Edit",
        included: false,
        initialState: "empty",
      },
    },
    regularGrid: {
      dimensionsXYZ: [64, 64, 2],
    },
    segments: [{ segmentNumber: 1, segmentLabel: "Tumor_1", voxelCount: 100 }],
    landmarks: [],
    initialDisplayScene: {
      schemaVersion: 1,
      originCategory: "initial-display-scene",
      name: "初始显示场景 · Synthetic",
      layout: "mpr",
      show3DPanel: true,
      windowWidth: 150,
      windowLevel: 30,
      crosshairVoxel: [32, 32, 1],
      sliceIndex: 1,
      targetSegmentNumber: 1,
      targetSegmentLabel: "Tumor_1",
      camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1.0 },
      segmentAppearance: [
        { segmentNumber: 1, segmentLabel: "Tumor_1", visible: true, opacity: 0.65 },
      ],
    },
    files: {
      counts: {
        ctFiles: 2,
        segFiles: 1,
        totalDicomFiles: 3,
        totalDicomByteLength:
          ct1Digest.byteLength + ct2Digest.byteLength + seg1Digest.byteLength,
      },
      aggregateInventorySha256: aggSha,
      licenseNotice: {
        relativePath: "LICENSE-NOTICE.md",
        byteLength: licenseDigest.byteLength,
        sha256: licenseDigest.sha256,
      },
      ct: ctEntries,
      seg: segEntries,
    },
  }

  const manifestPath = join(rootDir, "locked-manifest.json")
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")

  return { rawDir, manifestPath, licensePath }
}

test("locked fixtures/default-case-crlm-ct-1005 manifest, README & LICENSE-NOTICE are valid with zero path leaks", () => {
  const manifest = JSON.parse(readFileSync(DEFAULT_LOCKED_MANIFEST_PATH, "utf8"))
  const issues = validateLockedManifestObject(manifest)
  assert.deepEqual(issues, [], `Locked manifest issues: ${JSON.stringify(issues)}`)

  assert.equal(manifest.manifestSchemaVersion, 1)
  assert.equal(manifest.packVersion, "1.0.0")
  assert.equal(manifest.case.patientId, "CRLM-CT-1005")
  assert.equal(manifest.source.doi, "10.7937/QXK2-QG03")
  assert.equal(manifest.source.licenseId, "CC-BY-4.0")
  assert.equal(manifest.files.ct.length, 141)
  assert.equal(manifest.files.seg.length, 1)
  assert.equal(manifest.files.counts.totalDicomFiles, 142)
  assert.equal(manifest.files.counts.totalDicomByteLength, 87_112_054)

  const licenseDigest = computeFileDigest(DEFAULT_LICENSE_NOTICE_PATH)
  assert.equal(manifest.files.licenseNotice.sha256, licenseDigest.sha256)
  assert.equal(manifest.files.licenseNotice.byteLength, licenseDigest.byteLength)

  const readmeText = readFileSync(join(DEFAULT_PACK_FIXTURE_DIR, "README.md"), "utf8")
  const licenseText = readFileSync(DEFAULT_LICENSE_NOTICE_PATH, "utf8")
  assert.equal(containsLocalPathLeak(manifest), false)
  assert.equal(containsLocalPathLeak(readmeText), false)
  assert.equal(containsLocalPathLeak(licenseText), false)
})

test("buildDefaultCasePack & verifyDefaultCasePack succeed on intact pack and reject corruptions/tampering", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "ms32-pack-test-"))
  try {
    const { rawDir, manifestPath, licensePath } = createSyntheticFixture(tempRoot)
    const packDir = join(tempRoot, "built-pack")

    // 1. Happy path build + verify
    const buildRes = buildDefaultCasePack({
      sourceDir: rawDir,
      outDir: packDir,
      manifestPath,
      licenseNoticePath: licensePath,
    })
    assert.equal(buildRes.ok, true, `Build failed: ${JSON.stringify(buildRes.issues)}`)
    assert.equal(buildRes.verifiedDicomFiles, 3)
    assert.equal(buildRes.issues.length, 0)

    const verifyOk = verifyDefaultCasePack({
      packDir,
      lockedManifestPath: manifestPath,
    })
    assert.equal(verifyOk.ok, true)
    assert.equal(verifyOk.verifiedDicomFiles, 3)
    assert.equal(containsLocalPathLeak(verifyOk), false)

    // 2. Reject wrong packVersion & manifestSchemaVersion (PACK_VERSION_MISMATCH)
    const packManifestFile = join(packDir, "pack-manifest.json")
    const origManifestText = readFileSync(packManifestFile, "utf8")
    const badVer = JSON.parse(origManifestText)
    badVer.packVersion = "9.9.9"
    badVer.manifestSchemaVersion = 99
    writeFileSync(packManifestFile, JSON.stringify(badVer, null, 2), "utf8")
    const resBadVer = verifyDefaultCasePack({ packDir, lockedManifestPath: manifestPath })
    assert.equal(resBadVer.ok, false)
    assert.ok(
      resBadVer.issues.some((i) => i.code === PACK_ERROR_CODES.PACK_VERSION_MISMATCH),
      `Expected PACK_VERSION_MISMATCH, got ${JSON.stringify(resBadVer.issues)}`,
    )
    writeFileSync(packManifestFile, origManifestText, "utf8")

    // 3. Reject invalid contentOrigins (INVALID_CONTENT_ORIGINS)
    const badOrigins = JSON.parse(origManifestText)
    badOrigins.contentOrigins.prediction.included = true
    badOrigins.contentOrigins.prediction.status = "ai-generated"
    writeFileSync(packManifestFile, JSON.stringify(badOrigins, null, 2), "utf8")
    const resBadOrigins = verifyDefaultCasePack({ packDir, lockedManifestPath: manifestPath })
    assert.equal(resBadOrigins.ok, false)
    assert.ok(
      resBadOrigins.issues.some((i) => i.code === PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS),
      `Expected INVALID_CONTENT_ORIGINS, got ${JSON.stringify(resBadOrigins.issues)}`,
    )
    writeFileSync(packManifestFile, origManifestText, "utf8")

    // 4. Reject bit-flipped CT file (FILE_DIGEST_MISMATCH)
    const ct1Target = join(packDir, "ct", "1.2.3.1.dcm")
    const origCt1 = readFileSync(ct1Target)
    const flippedCt1 = Buffer.from(origCt1)
    flippedCt1[0] ^= 0xff
    writeFileSync(ct1Target, flippedCt1)
    const resBitFlipCt = verifyDefaultCasePack({ packDir, lockedManifestPath: manifestPath })
    assert.equal(resBitFlipCt.ok, false)
    assert.ok(
      resBitFlipCt.issues.some(
        (i) =>
          i.code === PACK_ERROR_CODES.FILE_DIGEST_MISMATCH &&
          i.relativePath === "ct/1.2.3.1.dcm",
      ),
      `Expected FILE_DIGEST_MISMATCH on CT, got ${JSON.stringify(resBitFlipCt.issues)}`,
    )
    writeFileSync(ct1Target, origCt1)

    // 5. Reject missing SEG file (MISSING_PACK_FILE)
    const segTarget = join(packDir, "seg", "1.2.3.99.dcm")
    const origSeg = readFileSync(segTarget)
    unlinkSync(segTarget)
    const resMissingSeg = verifyDefaultCasePack({ packDir, lockedManifestPath: manifestPath })
    assert.equal(resMissingSeg.ok, false)
    assert.ok(
      resMissingSeg.issues.some(
        (i) =>
          i.code === PACK_ERROR_CODES.MISSING_PACK_FILE &&
          i.relativePath === "seg/1.2.3.99.dcm",
      ),
      `Expected MISSING_PACK_FILE on SEG, got ${JSON.stringify(resMissingSeg.issues)}`,
    )
    writeFileSync(segTarget, origSeg)

    // 6. Reject invalid initial-display-scene.json (INVALID_INITIAL_SCENE & FILE_DIGEST_MISMATCH)
    const sceneTarget = join(packDir, "initial-display-scene.json")
    const origScene = readFileSync(sceneTarget, "utf8")
    const badScene = JSON.parse(origScene)
    badScene.layout = "invalid-3d-only"
    badScene.crosshairVoxel = [999, 0, 0]
    writeFileSync(sceneTarget, JSON.stringify(badScene, null, 2), "utf8")
    const resBadScene = verifyDefaultCasePack({ packDir, lockedManifestPath: manifestPath })
    assert.equal(resBadScene.ok, false)
    assert.ok(
      resBadScene.issues.some((i) => i.code === PACK_ERROR_CODES.INVALID_INITIAL_SCENE),
      `Expected INVALID_INITIAL_SCENE, got ${JSON.stringify(resBadScene.issues)}`,
    )
    assert.ok(
      resBadScene.issues.some((i) => i.code === PACK_ERROR_CODES.FILE_DIGEST_MISMATCH),
      `Expected FILE_DIGEST_MISMATCH on scene, got ${JSON.stringify(resBadScene.issues)}`,
    )
    writeFileSync(sceneTarget, origScene, "utf8")

    // 7. Reject unexpected untracked DICOM file (UNEXPECTED_PACK_FILE)
    const extraFile = join(packDir, "ct", "untracked.dcm")
    writeFileSync(extraFile, Buffer.from("EXTRA", "utf8"))
    const resExtra = verifyDefaultCasePack({ packDir, lockedManifestPath: manifestPath })
    assert.equal(resExtra.ok, false)
    assert.ok(
      resExtra.issues.some(
        (i) =>
          i.code === PACK_ERROR_CODES.UNEXPECTED_PACK_FILE &&
          i.relativePath === "ct/untracked.dcm",
      ),
      `Expected UNEXPECTED_PACK_FILE, got ${JSON.stringify(resExtra.issues)}`,
    )
    unlinkSync(extraFile)

    // 8. CLI entrypoint smoke test (exit 0 on valid pack, exit 1 on tampered pack)
    const cliStdout = execFileSync(
      process.execPath,
      [
        "scripts/default-case-pack.mjs",
        "verify",
        "--pack",
        packDir,
        "--manifest",
        manifestPath,
        "--json",
      ],
      { encoding: "utf8" },
    )
    const cliParsed = JSON.parse(cliStdout)
    assert.equal(cliParsed.ok, true)
    assert.equal(cliParsed.verifiedDicomFiles, 3)

    // Tamper and verify CLI exits non-zero with machine-readable JSON
    writeFileSync(ct1Target, flippedCt1)
    let failedExitCode = 0
    let failedStdout = ""
    try {
      execFileSync(
        process.execPath,
        [
          "scripts/default-case-pack.mjs",
          "verify",
          "--pack",
          packDir,
          "--manifest",
          manifestPath,
          "--json",
        ],
        { encoding: "utf8" },
      )
    } catch (err) {
      failedExitCode = err.status
      failedStdout = err.stdout
    }
    assert.equal(failedExitCode, 1)
    const cliFailParsed = JSON.parse(failedStdout)
    assert.equal(cliFailParsed.ok, false)
    assert.ok(
      cliFailParsed.issues.some((i) => i.code === PACK_ERROR_CODES.FILE_DIGEST_MISMATCH),
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

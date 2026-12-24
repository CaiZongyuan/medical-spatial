import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(THIS_DIR, "..")
export const DEFAULT_PACK_FIXTURE_DIR = resolve(
  REPO_ROOT,
  "fixtures",
  "default-case-crlm-ct-1005",
)
export const DEFAULT_LOCKED_MANIFEST_PATH = join(
  DEFAULT_PACK_FIXTURE_DIR,
  "manifest.json",
)
export const DEFAULT_LEGACY_V1_0_0_MANIFEST_PATH = join(
  DEFAULT_PACK_FIXTURE_DIR,
  "manifest.v1.0.0.json",
)
export const DEFAULT_LICENSE_NOTICE_PATH = join(
  DEFAULT_PACK_FIXTURE_DIR,
  "LICENSE-NOTICE.md",
)

export const SUPPORTED_MANIFEST_SCHEMA_VERSION = 1
export const LEGACY_PACK_VERSION = "1.0.0"
export const SUPPORTED_PACK_VERSION = "1.1.0"
export const SUPPORTED_PACK_VERSIONS = new Set([
  LEGACY_PACK_VERSION,
  SUPPORTED_PACK_VERSION,
])

function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`
}

export const REQUIRED_CONTENT_ORIGIN_CATEGORIES = Object.freeze([
  "original-imaging",
  "reference-segmentation",
  "initial-display-scene",
  "prediction",
  "manual-human-edit",
])

export const PACK_ERROR_CODES = Object.freeze({
  PACK_VERSION_MISMATCH: "PACK_VERSION_MISMATCH",
  FILE_DIGEST_MISMATCH: "FILE_DIGEST_MISMATCH",
  MISSING_PACK_FILE: "MISSING_PACK_FILE",
  INVALID_CONTENT_ORIGINS: "INVALID_CONTENT_ORIGINS",
  INVALID_INITIAL_SCENE: "INVALID_INITIAL_SCENE",
  UNEXPECTED_PACK_FILE: "UNEXPECTED_PACK_FILE",
  INVALID_MANIFEST: "INVALID_MANIFEST",
})

const LOCAL_PATH_PATTERNS = [
  /(?:^|[\s"'(=:])[A-Za-z]:\\/,
  /(?:^|[\s"'(=:])[A-Za-z]:\/(?:Users|Windows|Projects|Program Files|tmp|var|home)/i,
  /(?:^|[\s"'(=:])\/(?:Users|home|private\/var|root)\/[^\s"'<>]+/,
  /\\\\[A-Za-z0-9._-]+\\/,
]

export function containsLocalPathLeak(value) {
  if (typeof value === "string") {
    return LOCAL_PATH_PATTERNS.some((re) => re.test(value))
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsLocalPathLeak(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((entry) => containsLocalPathLeak(entry))
  }
  return false
}

export function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex")
}

export function computeFileDigest(filePath) {
  const buf = readFileSync(filePath)
  return {
    byteLength: buf.byteLength,
    sha256: sha256Buffer(buf),
  }
}

export function computeAggregateInventorySha256(entries) {
  const sorted = [...entries].sort((a, b) =>
    String(a.relativePath).localeCompare(String(b.relativePath)),
  )
  const canonical =
    sorted
      .map((e) => `${e.relativePath}\t${e.byteLength}\t${e.sha256}`)
      .join("\n") + "\n"
  return createHash("sha256").update(canonical, "utf8").digest("hex")
}

export function validateContentOrigins(contentOrigins) {
  const issues = []
  if (!contentOrigins || typeof contentOrigins !== "object" || Array.isArray(contentOrigins)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
      message: "contentOrigins must be an object classifying all five required content categories.",
    })
    return issues
  }

  for (const cat of REQUIRED_CONTENT_ORIGIN_CATEGORIES) {
    const entry = contentOrigins[cat]
    if (!entry || typeof entry !== "object") {
      issues.push({
        code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
        category: cat,
        message: `Missing required content origin classification: ${cat}.`,
      })
      continue
    }
    if (entry.category !== cat) {
      issues.push({
        code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
        category: cat,
        message: `Origin entry category mismatch for ${cat}: got ${String(entry.category)}.`,
      })
    }
    if (typeof entry.displayLabelZh !== "string" || entry.displayLabelZh.trim().length === 0) {
      issues.push({
        code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
        category: cat,
        message: `Missing displayLabelZh for origin category ${cat}.`,
      })
    }
  }

  const origImg = contentOrigins["original-imaging"]
  if (origImg && (origImg.included !== true || origImg.immutable !== true)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
      category: "original-imaging",
      message: "original-imaging must have included=true and immutable=true.",
    })
  }

  const refSeg = contentOrigins["reference-segmentation"]
  if (
    refSeg &&
    (refSeg.included !== true || refSeg.immutable !== true || refSeg.approvedByDefault !== false)
  ) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
      category: "reference-segmentation",
      message:
        "reference-segmentation must have included=true, immutable=true, and approvedByDefault=false.",
    })
  }

  const initScene = contentOrigins["initial-display-scene"]
  if (initScene && (initScene.included !== true || initScene.presentationOnly !== true)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
      category: "initial-display-scene",
      message: "initial-display-scene must have included=true and presentationOnly=true.",
    })
  }

  const pred = contentOrigins.prediction
  if (pred && (pred.included !== false || pred.status !== "none" || pred.modelCount !== 0)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
      category: "prediction",
      message:
        "Alpha 1 zero-model pack must declare prediction with included=false, status='none', and modelCount=0.",
    })
  }

  const manual = contentOrigins["manual-human-edit"]
  if (manual && (manual.included !== false || manual.initialState !== "empty")) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_CONTENT_ORIGINS,
      category: "manual-human-edit",
      message:
        "Default pack must declare manual-human-edit with included=false and initialState='empty'.",
    })
  }

  return issues
}

export function validateInitialDisplayScene(scene, expectedDimensionsXYZ = null) {
  const issues = []
  if (!scene || typeof scene !== "object" || Array.isArray(scene)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: "initialDisplayScene must be a valid JSON object.",
    })
    return issues
  }

  if (scene.schemaVersion !== 1) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: `initialDisplayScene.schemaVersion must be 1, got ${String(scene.schemaVersion)}.`,
    })
  }
  if (scene.originCategory !== "initial-display-scene") {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: `initialDisplayScene.originCategory must be 'initial-display-scene', got ${String(scene.originCategory)}.`,
    })
  }
  if (scene.layout !== "mpr" && scene.layout !== "refine") {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: `initialDisplayScene.layout must be 'mpr' or 'refine', got ${String(scene.layout)}.`,
    })
  }
  if (
    typeof scene.windowWidth !== "number" ||
    !Number.isFinite(scene.windowWidth) ||
    scene.windowWidth <= 0
  ) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: "initialDisplayScene.windowWidth must be a positive finite number.",
    })
  }
  if (typeof scene.windowLevel !== "number" || !Number.isFinite(scene.windowLevel)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: "initialDisplayScene.windowLevel must be a finite number.",
    })
  }
  if (
    !Array.isArray(scene.crosshairVoxel) ||
    scene.crosshairVoxel.length !== 3 ||
    !scene.crosshairVoxel.every((n) => Number.isInteger(n) && n >= 0)
  ) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: "initialDisplayScene.crosshairVoxel must be a 3-element non-negative integer tuple.",
    })
  } else if (Array.isArray(expectedDimensionsXYZ) && expectedDimensionsXYZ.length === 3) {
    for (let axis = 0; axis < 3; axis++) {
      if (scene.crosshairVoxel[axis] >= expectedDimensionsXYZ[axis]) {
        issues.push({
          code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
          message: `initialDisplayScene.crosshairVoxel[${axis}]=${scene.crosshairVoxel[axis]} out of bounds (${expectedDimensionsXYZ[axis]}).`,
        })
      }
    }
  }
  if (
    !scene.camera3D ||
    typeof scene.camera3D !== "object" ||
    !Number.isFinite(scene.camera3D.azimuthRad) ||
    !Number.isFinite(scene.camera3D.elevationRad) ||
    !Number.isFinite(scene.camera3D.zoomFactor) ||
    scene.camera3D.zoomFactor <= 0
  ) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: "initialDisplayScene.camera3D must contain finite azimuthRad, elevationRad, and positive zoomFactor.",
    })
  }
  if (scene.reconstructionOrder !== undefined) {
    if (
      !Array.isArray(scene.reconstructionOrder) ||
      !scene.reconstructionOrder.every((n) => Number.isInteger(n) && n >= 1)
    ) {
      issues.push({
        code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
        message: "initialDisplayScene.reconstructionOrder must be an array of positive integers.",
      })
    }
  }
  if (!Array.isArray(scene.segmentAppearance) || scene.segmentAppearance.length === 0) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: "initialDisplayScene.segmentAppearance must be a non-empty array.",
    })
  } else {
    for (const entry of scene.segmentAppearance) {
      if (
        entry?.color !== undefined &&
        (typeof entry.color !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(entry.color))
      ) {
        issues.push({
          code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
          message: "initialDisplayScene.segmentAppearance[].color must be a #RRGGBB hex string.",
        })
      }
      if (entry?.visible3D !== undefined && typeof entry.visible3D !== "boolean") {
        issues.push({
          code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
          message: "initialDisplayScene.segmentAppearance[].visible3D must be a boolean.",
        })
      }
      if (
        entry?.opacity3D !== undefined &&
        (typeof entry.opacity3D !== "number" ||
          !Number.isFinite(entry.opacity3D) ||
          entry.opacity3D < 0 ||
          entry.opacity3D > 1)
      ) {
        issues.push({
          code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
          message: "initialDisplayScene.segmentAppearance[].opacity3D must be finite in [0, 1].",
        })
      }
      if (
        entry?.reconstructionOrder !== undefined &&
        (!Number.isInteger(entry.reconstructionOrder) || entry.reconstructionOrder < 1)
      ) {
        issues.push({
          code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
          message: "initialDisplayScene.segmentAppearance[].reconstructionOrder must be a positive integer.",
        })
      }
    }
  }
  if (containsLocalPathLeak(scene)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
      message: "initialDisplayScene must not contain local host filesystem paths.",
    })
  }

  return issues
}

function normalizeRelativePath(relPath) {
  return String(relPath).replace(/\\/g, "/").replace(/^\/+/, "")
}

function isSafeRelativePath(relPath) {
  const norm = normalizeRelativePath(relPath)
  if (!norm || norm.includes("..") || /^[A-Za-z]:/.test(norm)) {
    return false
  }
  return true
}

function listFilesRelative(baseDir, subDirName) {
  const fullSub = join(baseDir, subDirName)
  if (!existsSync(fullSub)) return []
  const results = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        results.push(normalizeRelativePath(relative(baseDir, full)))
      }
    }
  }
  walk(fullSub)
  return results.sort()
}

function loadJsonFile(filePath, missingCode = PACK_ERROR_CODES.MISSING_PACK_FILE) {
  if (!existsSync(filePath)) {
    return {
      ok: false,
      issue: {
        code: missingCode,
        relativePath: filePath,
        message: "Required JSON file is missing.",
      },
    }
  }
  try {
    const raw = readFileSync(filePath, "utf8")
    return { ok: true, data: JSON.parse(raw), raw }
  } catch (err) {
    return {
      ok: false,
      issue: {
        code: PACK_ERROR_CODES.INVALID_MANIFEST,
        message: `Failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`,
      },
    }
  }
}

export function validateLockedManifestObject(manifest) {
  const issues = []
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_MANIFEST,
      message: "Manifest root must be a JSON object.",
    })
    return issues
  }

  if (
    manifest.manifestSchemaVersion !== SUPPORTED_MANIFEST_SCHEMA_VERSION ||
    !SUPPORTED_PACK_VERSIONS.has(manifest.packVersion)
  ) {
    issues.push({
      code: PACK_ERROR_CODES.PACK_VERSION_MISMATCH,
      expectedSchemaVersion: SUPPORTED_MANIFEST_SCHEMA_VERSION,
      actualSchemaVersion: manifest.manifestSchemaVersion,
      expectedPackVersion: SUPPORTED_PACK_VERSION,
      supportedPackVersions: [...SUPPORTED_PACK_VERSIONS],
      actualPackVersion: manifest.packVersion,
      message: `Unsupported manifest version: schemaVersion=${String(manifest.manifestSchemaVersion)} (expected ${SUPPORTED_MANIFEST_SCHEMA_VERSION}), packVersion=${String(manifest.packVersion)} (expected one of ${[...SUPPORTED_PACK_VERSIONS].join(", ")}).`,
    })
  }

  issues.push(...validateContentOrigins(manifest.contentOrigins))
  issues.push(
    ...validateInitialDisplayScene(
      manifest.initialDisplayScene,
      manifest.regularGrid?.dimensionsXYZ ?? null,
    ),
  )

  const ctFiles = Array.isArray(manifest.files?.ct) ? manifest.files.ct : null
  const segFiles = Array.isArray(manifest.files?.seg) ? manifest.files.seg : null
  if (!ctFiles || ctFiles.length === 0 || !segFiles || segFiles.length === 0) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_MANIFEST,
      message: "Manifest files.ct and files.seg must both be non-empty arrays.",
    })
  } else {
    const expectedAgg = computeAggregateInventorySha256([...ctFiles, ...segFiles])
    if (manifest.files.aggregateInventorySha256 !== expectedAgg) {
      issues.push({
        code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
        relativePath: "pack-manifest.json",
        expectedSha256: expectedAgg,
        actualSha256: manifest.files.aggregateInventorySha256,
        message: "Manifest aggregateInventorySha256 does not match the DICOM inventory entries.",
      })
    }
  }

  if (containsLocalPathLeak(manifest)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_MANIFEST,
      message: "Manifest contains a local host filesystem path leak.",
    })
  }

  return issues
}

/**
 * Assemble a self-contained, integrity-verified local Default Clinical Case Pack from raw DICOM source files.
 */
export function buildDefaultCasePack({
  sourceDir,
  outDir,
  manifestPath = DEFAULT_LOCKED_MANIFEST_PATH,
  licenseNoticePath = DEFAULT_LICENSE_NOTICE_PATH,
}) {
  if (!sourceDir || !outDir) {
    throw new Error("Both sourceDir and outDir are required to build the default case pack.")
  }

  const resolvedSource = resolve(sourceDir)
  const resolvedOut = resolve(outDir)
  const resolvedManifest = resolve(manifestPath)
  const resolvedLicense = resolve(licenseNoticePath)

  const loaded = loadJsonFile(resolvedManifest)
  if (!loaded.ok) {
    return {
      ok: false,
      action: "build",
      issues: [loaded.issue],
    }
  }
  const locked = loaded.data
  const manifestIssues = validateLockedManifestObject(locked)
  if (manifestIssues.length > 0) {
    return {
      ok: false,
      action: "build",
      packId: locked.packId ?? null,
      packVersion: locked.packVersion ?? null,
      manifestSchemaVersion: locked.manifestSchemaVersion ?? null,
      issues: manifestIssues,
    }
  }

  if (!existsSync(resolvedLicense)) {
    return {
      ok: false,
      action: "build",
      packId: locked.packId,
      packVersion: locked.packVersion,
      manifestSchemaVersion: locked.manifestSchemaVersion,
      issues: [
        {
          code: PACK_ERROR_CODES.MISSING_PACK_FILE,
          relativePath: "LICENSE-NOTICE.md",
          message: "Locked LICENSE-NOTICE.md template file is missing.",
        },
      ],
    }
  }

  // Normalize CRLF -> LF on build so Windows core.autocrlf=true checkouts still emit
  // canonical LF bytes matching the locked manifest, while verify stays raw byte-exact.
  const canonicalLicenseBuf = Buffer.from(
    readFileSync(resolvedLicense, "utf8").replace(/\r\n/g, "\n"),
    "utf8",
  )
  const licenseDigest = {
    byteLength: canonicalLicenseBuf.byteLength,
    sha256: sha256Buffer(canonicalLicenseBuf),
  }
  if (
    locked.files?.licenseNotice?.sha256 &&
    (licenseDigest.sha256 !== locked.files.licenseNotice.sha256 ||
      licenseDigest.byteLength !== locked.files.licenseNotice.byteLength)
  ) {
    return {
      ok: false,
      action: "build",
      packId: locked.packId,
      packVersion: locked.packVersion,
      manifestSchemaVersion: locked.manifestSchemaVersion,
      issues: [
        {
          code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
          relativePath: "LICENSE-NOTICE.md",
          expectedSha256: locked.files.licenseNotice.sha256,
          actualSha256: licenseDigest.sha256,
          message: "LICENSE-NOTICE.md digest does not match locked manifest.",
        },
      ],
    }
  }

  // Step 1: Verify every source DICOM file BEFORE writing anything to outDir (atomic / no half-published pack!)
  const allDicomEntries = [...locked.files.ct, ...locked.files.seg]
  const precheckIssues = []
  for (const entry of allDicomEntries) {
    const rel = normalizeRelativePath(entry.relativePath)
    if (!isSafeRelativePath(rel)) {
      precheckIssues.push({
        code: PACK_ERROR_CODES.INVALID_MANIFEST,
        relativePath: rel,
        message: `Unsafe relativePath in manifest: ${rel}`,
      })
      continue
    }
    const srcFile = join(resolvedSource, rel)
    if (!existsSync(srcFile)) {
      precheckIssues.push({
        code: PACK_ERROR_CODES.MISSING_PACK_FILE,
        relativePath: rel,
        message: `Missing source DICOM file: ${rel}`,
      })
      continue
    }
    const digest = computeFileDigest(srcFile)
    if (digest.byteLength !== entry.byteLength || digest.sha256 !== entry.sha256) {
      precheckIssues.push({
        code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
        relativePath: rel,
        expectedByteLength: entry.byteLength,
        actualByteLength: digest.byteLength,
        expectedSha256: entry.sha256,
        actualSha256: digest.sha256,
        message: `Source DICOM digest mismatch for ${rel}.`,
      })
    }
  }

  if (precheckIssues.length > 0) {
    return {
      ok: false,
      action: "build",
      packId: locked.packId,
      packVersion: locked.packVersion,
      manifestSchemaVersion: locked.manifestSchemaVersion,
      issues: precheckIssues,
    }
  }

  // Step 2: Assemble cleanly into outDir
  rmSync(resolvedOut, { recursive: true, force: true })
  mkdirSync(join(resolvedOut, "ct"), { recursive: true })
  mkdirSync(join(resolvedOut, "seg"), { recursive: true })

  for (const entry of allDicomEntries) {
    const rel = normalizeRelativePath(entry.relativePath)
    const srcFile = join(resolvedSource, rel)
    const destFile = join(resolvedOut, rel)
    mkdirSync(dirname(destFile), { recursive: true })
    copyFileSync(srcFile, destFile)
  }

  writeFileSync(join(resolvedOut, "LICENSE-NOTICE.md"), canonicalLicenseBuf)

  const sceneJsonText = `${JSON.stringify(locked.initialDisplayScene, null, 2)}\n`
  const sceneBuf = Buffer.from(sceneJsonText, "utf8")
  const sceneSha256 = sha256Buffer(sceneBuf)
  writeFileSync(join(resolvedOut, "initial-display-scene.json"), sceneBuf)

  const packManifest = {
    manifestSchemaVersion: locked.manifestSchemaVersion,
    packId: locked.packId,
    packVersion: locked.packVersion,
    role: locked.role,
    sourceFixtureRef: locked.sourceFixtureRef,
    source: locked.source,
    case: locked.case,
    contentOrigins: locked.contentOrigins,
    regularGrid: locked.regularGrid,
    segments: locked.segments,
    landmarks: locked.landmarks,
    initialDisplayScene: locked.initialDisplayScene,
    files: {
      counts: locked.files.counts,
      aggregateInventorySha256: locked.files.aggregateInventorySha256,
      licenseNotice: {
        relativePath: "LICENSE-NOTICE.md",
        byteLength: licenseDigest.byteLength,
        sha256: licenseDigest.sha256,
      },
      initialDisplayScene: {
        relativePath: "initial-display-scene.json",
        byteLength: sceneBuf.byteLength,
        sha256: sceneSha256,
      },
      ct: locked.files.ct,
      seg: locked.files.seg,
    },
  }
  writeFileSync(
    join(resolvedOut, "pack-manifest.json"),
    `${JSON.stringify(packManifest, null, 2)}\n`,
    "utf8",
  )

  // Step 3: Re-verify assembled pack against locked manifest
  const verification = verifyDefaultCasePack({
    packDir: resolvedOut,
    lockedManifestPath: resolvedManifest,
  })
  return {
    ...verification,
    action: "build",
  }
}

/**
 * Verify an assembled local Default Clinical Case Pack for version compatibility,
 * content origin integrity, initial scene validity, and exact byte-length + SHA-256 parity.
 */
export function verifyDefaultCasePack({
  packDir,
  lockedManifestPath = null,
}) {
  if (!packDir) {
    throw new Error("packDir is required to verify a default case pack.")
  }

  const resolvedPack = resolve(packDir)
  const issues = []

  const packManifestFile = join(resolvedPack, "pack-manifest.json")
  const loadedPack = loadJsonFile(packManifestFile, PACK_ERROR_CODES.MISSING_PACK_FILE)
  if (!loadedPack.ok) {
    return {
      ok: false,
      action: "verify",
      packId: null,
      packVersion: null,
      manifestSchemaVersion: null,
      verifiedDicomFiles: 0,
      verifiedTotalBytes: 0,
      aggregateInventorySha256: null,
      contentOriginsSummary: null,
      issues: [
        {
          ...loadedPack.issue,
          relativePath: "pack-manifest.json",
        },
      ],
    }
  }

  const manifest = loadedPack.data

  // 1. Version check
  if (
    manifest.manifestSchemaVersion !== SUPPORTED_MANIFEST_SCHEMA_VERSION ||
    !SUPPORTED_PACK_VERSIONS.has(manifest.packVersion)
  ) {
    issues.push({
      code: PACK_ERROR_CODES.PACK_VERSION_MISMATCH,
      expectedSchemaVersion: SUPPORTED_MANIFEST_SCHEMA_VERSION,
      actualSchemaVersion: manifest.manifestSchemaVersion,
      expectedPackVersion: SUPPORTED_PACK_VERSION,
      supportedPackVersions: [...SUPPORTED_PACK_VERSIONS],
      actualPackVersion: manifest.packVersion,
      message: `Pack version mismatch: schemaVersion=${String(manifest.manifestSchemaVersion)} (expected ${SUPPORTED_MANIFEST_SCHEMA_VERSION}), packVersion=${String(manifest.packVersion)} (expected one of ${[...SUPPORTED_PACK_VERSIONS].join(", ")}).`,
    })
  }

  // 2. Content origins check
  issues.push(...validateContentOrigins(manifest.contentOrigins))

  // 3. No local host path leak check
  if (containsLocalPathLeak(manifest)) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_MANIFEST,
      relativePath: "pack-manifest.json",
      message: "pack-manifest.json contains a local host filesystem path leak.",
    })
  }

  // 4. Optional locked manifest cross-check (prevents dual tampering of file + pack-manifest.json)
  let lockedManifest = null
  if (lockedManifestPath) {
    const loadedLocked = loadJsonFile(resolve(lockedManifestPath))
    if (!loadedLocked.ok) {
      issues.push(loadedLocked.issue)
    } else {
      lockedManifest = loadedLocked.data
      if (
        SUPPORTED_PACK_VERSIONS.has(manifest.packVersion) &&
        lockedManifest.packVersion !== manifest.packVersion
      ) {
        issues.push({
          code: PACK_ERROR_CODES.PACK_VERSION_MISMATCH,
          expectedPackVersion: lockedManifest.packVersion,
          actualPackVersion: manifest.packVersion,
          message: "pack-manifest.json packVersion does not match locked manifest.",
        })
      }
      if (
        manifest.files?.aggregateInventorySha256 &&
        lockedManifest.files?.aggregateInventorySha256 &&
        manifest.files.aggregateInventorySha256 !==
          lockedManifest.files.aggregateInventorySha256
      ) {
        issues.push({
          code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
          relativePath: "pack-manifest.json",
          expectedSha256: lockedManifest.files.aggregateInventorySha256,
          actualSha256: manifest.files.aggregateInventorySha256,
          message:
            "pack-manifest.json aggregateInventorySha256 does not match locked reference manifest.",
        })
      }
    }
  }

  // 5. Verify initial-display-scene.json
  const sceneRel = "initial-display-scene.json"
  const sceneFile = join(resolvedPack, sceneRel)
  if (!existsSync(sceneFile)) {
    issues.push({
      code: PACK_ERROR_CODES.MISSING_PACK_FILE,
      relativePath: sceneRel,
      message: "Missing initial-display-scene.json.",
    })
  } else {
    const sceneDigest = computeFileDigest(sceneFile)
    const expectedSceneEntry = manifest.files?.initialDisplayScene
    if (
      expectedSceneEntry &&
      (sceneDigest.byteLength !== expectedSceneEntry.byteLength ||
        sceneDigest.sha256 !== expectedSceneEntry.sha256)
    ) {
      issues.push({
        code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
        relativePath: sceneRel,
        expectedByteLength: expectedSceneEntry.byteLength,
        actualByteLength: sceneDigest.byteLength,
        expectedSha256: expectedSceneEntry.sha256,
        actualSha256: sceneDigest.sha256,
        message: "initial-display-scene.json digest mismatch.",
      })
    }
    try {
      const parsedScene = JSON.parse(readFileSync(sceneFile, "utf8"))
      issues.push(
        ...validateInitialDisplayScene(
          parsedScene,
          manifest.regularGrid?.dimensionsXYZ ?? null,
        ),
      )
      // Strict per-version scene parity against locked manifest (blocks dual-tampering and cross-version scene swaps)
      if (
        lockedManifest?.initialDisplayScene &&
        canonicalJson(parsedScene) !==
          canonicalJson(lockedManifest.initialDisplayScene)
      ) {
        issues.push({
          code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
          relativePath: sceneRel,
          message:
            "initial-display-scene.json does not match locked manifest initialDisplayScene for this pack version.",
        })
      }
    } catch (err) {
      issues.push({
        code: PACK_ERROR_CODES.INVALID_INITIAL_SCENE,
        relativePath: sceneRel,
        message: `initial-display-scene.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  // 6. Verify LICENSE-NOTICE.md
  const licenseRel = "LICENSE-NOTICE.md"
  const licenseFile = join(resolvedPack, licenseRel)
  if (!existsSync(licenseFile)) {
    issues.push({
      code: PACK_ERROR_CODES.MISSING_PACK_FILE,
      relativePath: licenseRel,
      message: "Missing LICENSE-NOTICE.md attribution & license notice.",
    })
  } else {
    const licenseDigest = computeFileDigest(licenseFile)
    const expectedLicense =
      lockedManifest?.files?.licenseNotice ?? manifest.files?.licenseNotice
    if (
      expectedLicense &&
      (licenseDigest.byteLength !== expectedLicense.byteLength ||
        licenseDigest.sha256 !== expectedLicense.sha256)
    ) {
      issues.push({
        code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
        relativePath: licenseRel,
        expectedByteLength: expectedLicense.byteLength,
        actualByteLength: licenseDigest.byteLength,
        expectedSha256: expectedLicense.sha256,
        actualSha256: licenseDigest.sha256,
        message: "LICENSE-NOTICE.md digest mismatch.",
      })
    }
  }

  // 7. Verify all DICOM CT + SEG files against expected inventory
  const referenceInventorySource = lockedManifest?.files ?? manifest.files
  const expectedCt = Array.isArray(referenceInventorySource?.ct)
    ? referenceInventorySource.ct
    : []
  const expectedSeg = Array.isArray(referenceInventorySource?.seg)
    ? referenceInventorySource.seg
    : []
  const allExpectedDicom = [...expectedCt, ...expectedSeg]

  if (allExpectedDicom.length === 0) {
    issues.push({
      code: PACK_ERROR_CODES.INVALID_MANIFEST,
      relativePath: "pack-manifest.json",
      message: "Manifest does not declare any CT or SEG DICOM files.",
    })
  }

  let verifiedDicomFiles = 0
  let verifiedTotalBytes = 0
  const expectedRelSet = new Set()
  const actualInventoryEntries = []

  for (const entry of allExpectedDicom) {
    const rel = normalizeRelativePath(entry.relativePath)
    if (!isSafeRelativePath(rel)) {
      issues.push({
        code: PACK_ERROR_CODES.INVALID_MANIFEST,
        relativePath: rel,
        message: `Unsafe relativePath in manifest: ${rel}`,
      })
      continue
    }
    expectedRelSet.add(rel)
    const filePath = join(resolvedPack, rel)
    if (!existsSync(filePath)) {
      issues.push({
        code: PACK_ERROR_CODES.MISSING_PACK_FILE,
        relativePath: rel,
        message: `Missing required DICOM file: ${rel}`,
      })
      continue
    }
    const digest = computeFileDigest(filePath)
    actualInventoryEntries.push({
      relativePath: rel,
      byteLength: digest.byteLength,
      sha256: digest.sha256,
    })
    if (digest.byteLength !== entry.byteLength || digest.sha256 !== entry.sha256) {
      issues.push({
        code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
        relativePath: rel,
        expectedByteLength: entry.byteLength,
        actualByteLength: digest.byteLength,
        expectedSha256: entry.sha256,
        actualSha256: digest.sha256,
        message: `Corrupted or modified DICOM file detected: ${rel}`,
      })
      continue
    }
    verifiedDicomFiles += 1
    verifiedTotalBytes += digest.byteLength
  }

  // 8. Check aggregate inventory digest
  const actualAggregateSha256 =
    actualInventoryEntries.length > 0
      ? computeAggregateInventorySha256(actualInventoryEntries)
      : null
  const expectedAggregateSha256 =
    lockedManifest?.files?.aggregateInventorySha256 ??
    manifest.files?.aggregateInventorySha256 ??
    null
  if (
    expectedAggregateSha256 &&
    actualAggregateSha256 &&
    actualInventoryEntries.length === allExpectedDicom.length &&
    actualAggregateSha256 !== expectedAggregateSha256
  ) {
    issues.push({
      code: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
      relativePath: "pack-manifest.json",
      expectedSha256: expectedAggregateSha256,
      actualSha256: actualAggregateSha256,
      message: "Aggregate DICOM inventory SHA-256 mismatch.",
    })
  }

  // 9. Detect unexpected extra files in ct/ or seg/
  const actualDicomRelFiles = [
    ...listFilesRelative(resolvedPack, "ct"),
    ...listFilesRelative(resolvedPack, "seg"),
  ]
  for (const actualRel of actualDicomRelFiles) {
    if (!expectedRelSet.has(actualRel)) {
      issues.push({
        code: PACK_ERROR_CODES.UNEXPECTED_PACK_FILE,
        relativePath: actualRel,
        message: `Unexpected untracked file found in pack: ${actualRel}`,
      })
    }
  }

  const contentOriginsSummary =
    manifest.contentOrigins && typeof manifest.contentOrigins === "object"
      ? Object.fromEntries(
          REQUIRED_CONTENT_ORIGIN_CATEGORIES.map((cat) => [
            cat,
            {
              displayLabelZh: manifest.contentOrigins[cat]?.displayLabelZh ?? null,
              included: manifest.contentOrigins[cat]?.included ?? null,
            },
          ]),
        )
      : null

  return {
    ok: issues.length === 0,
    action: "verify",
    packId: manifest.packId ?? null,
    packVersion: manifest.packVersion ?? null,
    manifestSchemaVersion: manifest.manifestSchemaVersion ?? null,
    ctFileCount: expectedCt.length,
    segFileCount: expectedSeg.length,
    verifiedDicomFiles,
    verifiedTotalBytes,
    aggregateInventorySha256: actualAggregateSha256,
    contentOriginsSummary,
    issues,
  }
}

function parseCliArgs(argv) {
  const command = argv[0]
  const opts = { json: false }
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--json") {
      opts.json = true
    } else if (arg === "--source" && i + 1 < argv.length) {
      opts.source = argv[++i]
    } else if (arg === "--out" && i + 1 < argv.length) {
      opts.out = argv[++i]
    } else if (arg === "--pack" && i + 1 < argv.length) {
      opts.pack = argv[++i]
    } else if (arg === "--manifest" && i + 1 < argv.length) {
      opts.manifest = argv[++i]
    } else if (arg === "--license" && i + 1 < argv.length) {
      opts.license = argv[++i]
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true
    }
  }
  return { command, opts }
}

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/default-case-pack.mjs build --source <raw_crlm_dir> --out <pack_dir> [--manifest <path>] [--json]",
      "  node scripts/default-case-pack.mjs verify --pack <pack_dir> [--manifest <path>] [--json]",
    ].join("\n"),
  )
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  const { command, opts } = parseCliArgs(process.argv.slice(2))
  if (opts.help || !command || (command !== "build" && command !== "verify")) {
    printUsage()
    process.exitCode = opts.help ? 0 : 1
  } else if (command === "build") {
    if (!opts.source || !opts.out) {
      console.error("Missing required --source and/or --out options.")
      printUsage()
      process.exitCode = 1
    } else {
      const result = buildDefaultCasePack({
        sourceDir: opts.source,
        outDir: opts.out,
        manifestPath: opts.manifest ?? DEFAULT_LOCKED_MANIFEST_PATH,
        licenseNoticePath: opts.license ?? DEFAULT_LICENSE_NOTICE_PATH,
      })
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2))
      } else if (result.ok) {
        console.log(
          `OK: Built & verified ${result.packId} v${result.packVersion} (${result.verifiedDicomFiles} DICOM files, ${result.verifiedTotalBytes} bytes, sha256=${result.aggregateInventorySha256})`,
        )
      } else {
        console.error(
          `FAILED: ${result.issues.map((i) => `${i.code}: ${i.message}`).join("; ")}`,
        )
      }
      process.exitCode = result.ok ? 0 : 1
    }
  } else if (command === "verify") {
    if (!opts.pack) {
      console.error("Missing required --pack option.")
      printUsage()
      process.exitCode = 1
    } else {
      const result = verifyDefaultCasePack({
        packDir: opts.pack,
        lockedManifestPath: opts.manifest ?? null,
      })
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2))
      } else if (result.ok) {
        console.log(
          `OK: Verified ${result.packId} v${result.packVersion} (${result.verifiedDicomFiles} DICOM files, ${result.verifiedTotalBytes} bytes, sha256=${result.aggregateInventorySha256})`,
        )
      } else {
        console.error(
          `FAILED: ${result.issues.map((i) => `${i.code}: ${i.message}`).join("; ")}`,
        )
      }
      process.exitCode = result.ok ? 0 : 1
    }
  }
}

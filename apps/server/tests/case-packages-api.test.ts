import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { crc32, deflateRawSync } from "node:zlib"
import {
  CasePackageActionResponseSchema,
  CasePackageDetailResponseSchema,
  CasePackageListResponseSchema,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { createServerRuntime, type ServerRuntime } from "../src/app.js"
import type { CasePackageManifestOverride } from "../src/case-package-manager.js"
import { ensureWorkspaceService } from "../src/service-manager.js"

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
])

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex")
}

function computeAggregateSha256(
  entries: ReadonlyArray<{
    relativePath: string
    byteLength: number
    sha256: string
  }>,
): string {
  const sorted = [...entries].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath),
  )
  const canonical =
    sorted
      .map((e) => `${e.relativePath}\t${e.byteLength}\t${e.sha256}`)
      .join("\n") + "\n"
  return createHash("sha256").update(canonical, "utf8").digest("hex")
}

function makeMinimalDicomPart10(sopUid: string, payloadTag: string): Buffer {
  const preamble = Buffer.alloc(128, 0)
  const magic = Buffer.from("DICM", "ascii")
  const uidRaw = Buffer.from(sopUid, "ascii")
  const uidPadded =
    uidRaw.byteLength % 2 === 1
      ? Buffer.concat([uidRaw, Buffer.from([0x00])])
      : uidRaw

  const metaEl = Buffer.alloc(8 + uidPadded.byteLength)
  metaEl.writeUInt16LE(0x0002, 0)
  metaEl.writeUInt16LE(0x0003, 2)
  metaEl.write("UI", 4, "ascii")
  metaEl.writeUInt16LE(uidPadded.byteLength, 6)
  uidPadded.copy(metaEl, 8)

  const sopEl = Buffer.alloc(8 + uidPadded.byteLength)
  sopEl.writeUInt16LE(0x0008, 0)
  sopEl.writeUInt16LE(0x0018, 2)
  sopEl.write("UI", 4, "ascii")
  sopEl.writeUInt16LE(uidPadded.byteLength, 6)
  uidPadded.copy(sopEl, 8)

  const payload = Buffer.from(`SYNTHETIC-DICOM-BYTES:${payloadTag}`, "utf8")
  return Buffer.concat([preamble, magic, metaEl, sopEl, payload])
}

function makeImplicitVrLeDicomWithUndefinedSq(
  sopUid: string,
  payloadTag: string,
): Buffer {
  const preamble = Buffer.alloc(128, 0)
  const magic = Buffer.from("DICM", "ascii")

  const padEven = (s: string) => {
    const raw = Buffer.from(s, "ascii")
    return raw.byteLength % 2 === 1
      ? Buffer.concat([raw, Buffer.from([0x00])])
      : raw
  }

  // Group 0002 (always Explicit VR LE): TransferSyntaxUID = 1.2.840.10008.1.2 (Implicit VR LE)
  // Intentionally omit (0002,0003) so extraction MUST parse Implicit VR LE dataset & skip SQ!
  const tsBytes = padEven("1.2.840.10008.1.2")
  const tsEl = Buffer.alloc(8 + tsBytes.byteLength)
  tsEl.writeUInt16LE(0x0002, 0)
  tsEl.writeUInt16LE(0x0010, 2)
  tsEl.write("UI", 4, "ascii")
  tsEl.writeUInt16LE(tsBytes.byteLength, 6)
  tsBytes.copy(tsEl, 8)

  // Implicit VR LE undefined-length sequence (0008,0006) containing an undefined-length item
  const sqStart = Buffer.alloc(8)
  sqStart.writeUInt16LE(0x0008, 0)
  sqStart.writeUInt16LE(0x0006, 2)
  sqStart.writeUInt32LE(0xffffffff, 4)

  const itemStart = Buffer.alloc(8)
  itemStart.writeUInt16LE(0xfffe, 0)
  itemStart.writeUInt16LE(0xe000, 2)
  itemStart.writeUInt32LE(0xffffffff, 4)

  const innerVal = padEven("ISO_IR 100")
  const innerEl = Buffer.alloc(8 + innerVal.byteLength)
  innerEl.writeUInt16LE(0x0008, 0)
  innerEl.writeUInt16LE(0x0005, 2)
  innerEl.writeUInt32LE(innerVal.byteLength, 4)
  innerVal.copy(innerEl, 8)

  const itemEnd = Buffer.alloc(8)
  itemEnd.writeUInt16LE(0xfffe, 0)
  itemEnd.writeUInt16LE(0xe00d, 2)
  itemEnd.writeUInt32LE(0, 4)

  const sqEnd = Buffer.alloc(8)
  sqEnd.writeUInt16LE(0xfffe, 0)
  sqEnd.writeUInt16LE(0xe0dd, 2)
  sqEnd.writeUInt32LE(0, 4)

  // Implicit VR LE (0008,0018) SOPInstanceUID
  const uidBytes = padEven(sopUid)
  const sopEl = Buffer.alloc(8 + uidBytes.byteLength)
  sopEl.writeUInt16LE(0x0008, 0)
  sopEl.writeUInt16LE(0x0018, 2)
  sopEl.writeUInt32LE(uidBytes.byteLength, 4)
  uidBytes.copy(sopEl, 8)

  const payload = Buffer.from(`IMPLICIT-VR-LE:${payloadTag}`, "utf8")
  return Buffer.concat([
    preamble,
    magic,
    tsEl,
    sqStart,
    itemStart,
    innerEl,
    itemEnd,
    sqEnd,
    sopEl,
    payload,
  ])
}

function createZipBuffer(
  entries: ReadonlyArray<{
    name: string
    data: Buffer
    compress?: boolean
    gpFlag?: number
    versionMadeBy?: number
    externalFileAttr?: number
    declaredUncompressedSize?: number
  }>,
): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8")
    const uncompressed = entry.data
    const method = entry.compress ? 8 : 0
    const compressed = entry.compress
      ? deflateRawSync(uncompressed)
      : uncompressed
    const checksum = crc32(uncompressed) >>> 0
    const declaredUncompressed =
      entry.declaredUncompressedSize ?? uncompressed.byteLength
    const gpFlag = entry.gpFlag ?? 0
    const versionMadeBy = entry.versionMadeBy ?? 20
    const externalFileAttr = (entry.externalFileAttr ?? 0) >>> 0

    const localHeader = Buffer.alloc(30 + nameBuf.byteLength)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(gpFlag, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(compressed.byteLength, 18)
    localHeader.writeUInt32LE(declaredUncompressed, 22)
    localHeader.writeUInt16LE(nameBuf.byteLength, 26)
    localHeader.writeUInt16LE(0, 28)
    nameBuf.copy(localHeader, 30)

    localParts.push(localHeader, compressed)

    const centralHeader = Buffer.alloc(46 + nameBuf.byteLength)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(versionMadeBy, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(gpFlag, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(compressed.byteLength, 20)
    centralHeader.writeUInt32LE(declaredUncompressed, 24)
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(externalFileAttr, 38)
    centralHeader.writeUInt32LE(offset, 42)
    nameBuf.copy(centralHeader, 46)

    centralParts.push(centralHeader)
    offset += localHeader.byteLength + compressed.byteLength
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.byteLength, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

const VALID_TEST_CONTENT_ORIGINS = {
  "original-imaging": {
    category: "original-imaging",
    displayLabelZh: "原始影像",
    included: true,
    immutable: true,
  },
  "reference-segmentation": {
    category: "reference-segmentation",
    displayLabelZh: "参考分割",
    included: true,
    immutable: true,
    approvedByDefault: false,
  },
  "initial-display-scene": {
    category: "initial-display-scene",
    displayLabelZh: "初始场景",
    included: true,
    presentationOnly: true,
  },
  prediction: {
    category: "prediction",
    displayLabelZh: "无模型预测",
    included: false,
    status: "none",
    modelCount: 0,
  },
  "manual-human-edit": {
    category: "manual-human-edit",
    displayLabelZh: "人工草稿",
    included: false,
    initialState: "empty",
  },
}

const VALID_TEST_INITIAL_SCENE = {
  schemaVersion: 1 as const,
  originCategory: "initial-display-scene" as const,
  name: "Initial Display Scene · CRLM-CT-1005",
  layout: "mpr" as const,
  show3DPanel: true,
  windowWidth: 150,
  windowLevel: 30,
  windowPresetId: "liver-narrow",
  crosshairVoxel: [124, 167, 87] as [number, number, number],
  sliceIndex: 87,
  targetSegmentNumber: 5,
  targetSegmentLabel: "Tumor_1",
  camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
  segmentAppearance: [
    { segmentNumber: 1, segmentLabel: "Liver", visible: true, opacity: 0.35 },
    { segmentNumber: 5, segmentLabel: "Tumor_1", visible: true, opacity: 0.65 },
  ],
}

function createFixtureCaseOverride(caseVersion = "1.0.0") {
  const ct1Uid = "1.2.826.0.1.3680043.8.498.1001"
  const ct2Uid = "1.2.826.0.1.3680043.8.498.1002"
  const segUid = "1.2.826.0.1.3680043.8.498.2001"
  const ctSeriesUid = `1.2.826.0.1.3680043.8.498.9001.${caseVersion.replaceAll(".", "")}`
  const segSeriesUid = `1.2.826.0.1.3680043.8.498.9002.${caseVersion.replaceAll(".", "")}`

  const ct1Buf = makeMinimalDicomPart10(ct1Uid, `ct-slice-0-${caseVersion}`)
  const ct2Buf = makeMinimalDicomPart10(ct2Uid, `ct-slice-1-${caseVersion}`)
  const segBuf = makeMinimalDicomPart10(segUid, `seg-binary-${caseVersion}`)

  const ctFiles = [
    {
      relativePath: `ct/${ct1Uid}.dcm`,
      sopInstanceUID: ct1Uid,
      byteLength: ct1Buf.byteLength,
      sha256: sha256(ct1Buf),
      zIndex: 0,
      instanceNumber: 2,
    },
    {
      relativePath: `ct/${ct2Uid}.dcm`,
      sopInstanceUID: ct2Uid,
      byteLength: ct2Buf.byteLength,
      sha256: sha256(ct2Buf),
      zIndex: 1,
      instanceNumber: 1,
    },
  ]
  const segFiles = [
    {
      relativePath: `seg/${segUid}.dcm`,
      sopInstanceUID: segUid,
      byteLength: segBuf.byteLength,
      sha256: sha256(segBuf),
      instanceNumber: 1,
    },
  ]
  const aggregateInventorySha256 = computeAggregateSha256([
    ...ctFiles,
    ...segFiles,
  ])

  const ctZip = createZipBuffer([
    { name: "1-001.dcm", data: ct1Buf, compress: true },
    { name: "1-002.dcm", data: ct2Buf, compress: false },
  ])
  const segZip = createZipBuffer([
    { name: "1-001.dcm", data: segBuf, compress: true },
  ])

  const licenseNoticeText =
    `# License Notice (CRLM-CT-1005 v${caseVersion})\nCC-BY-4.0 attribution.\n`

  const override: CasePackageManifestOverride = {
    caseId: "default-case-crlm-ct-1005",
    caseVersion,
    ctSeriesInstanceUID: ctSeriesUid,
    segSeriesInstanceUID: segSeriesUid,
    ctFiles,
    segFiles,
    aggregateInventorySha256,
    licenseNoticeText,
    initialDisplayScene: VALID_TEST_INITIAL_SCENE,
  }

  return {
    override,
    ctSeriesUid,
    segSeriesUid,
    ctZip,
    segZip,
    ct1Buf,
    ct2Buf,
    segBuf,
    ct1Rel: ctFiles[0]!.relativePath,
    ct2Rel: ctFiles[1]!.relativePath,
    segRel: segFiles[0]!.relativePath,
    licenseNoticeText,
    aggregateInventorySha256,
  }
}

function writeValidBundledPack(
  bundledRootDir: string,
  fixture: ReturnType<typeof createFixtureCaseOverride>,
): string {
  const packDir = join(
    bundledRootDir,
    fixture.override.caseId,
    fixture.override.caseVersion,
  )
  mkdirSync(join(packDir, "ct"), { recursive: true })
  mkdirSync(join(packDir, "seg"), { recursive: true })
  writeFileSync(join(packDir, fixture.ct1Rel), fixture.ct1Buf)
  writeFileSync(join(packDir, fixture.ct2Rel), fixture.ct2Buf)
  writeFileSync(join(packDir, fixture.segRel), fixture.segBuf)

  const licenseBuf = Buffer.from(fixture.licenseNoticeText, "utf8")
  writeFileSync(join(packDir, "LICENSE-NOTICE.md"), licenseBuf)

  const initialDisplayScene = VALID_TEST_INITIAL_SCENE
  const sceneBuf = Buffer.from(
    `${JSON.stringify(initialDisplayScene, null, 2)}\n`,
    "utf8",
  )
  writeFileSync(join(packDir, "initial-display-scene.json"), sceneBuf)

  const packManifest = {
    manifestSchemaVersion: 1,
    packId: fixture.override.caseId,
    packVersion: fixture.override.caseVersion,
    contentOrigins: VALID_TEST_CONTENT_ORIGINS,
    regularGrid: { dimensionsXYZ: [512, 512, 141] },
    initialDisplayScene,
    files: {
      aggregateInventorySha256: fixture.aggregateInventorySha256,
      licenseNotice: {
        relativePath: "LICENSE-NOTICE.md",
        byteLength: licenseBuf.byteLength,
        sha256: sha256(licenseBuf),
      },
      initialDisplayScene: {
        relativePath: "initial-display-scene.json",
        byteLength: sceneBuf.byteLength,
        sha256: sha256(sceneBuf),
      },
      ct: fixture.override.ctFiles,
      seg: fixture.override.segFiles,
    },
  }
  writeFileSync(
    join(packDir, "pack-manifest.json"),
    `${JSON.stringify(packManifest, null, 2)}\n`,
    "utf8",
  )
  return packDir
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("Versioned Case Package Manager & API (B2)", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }

  function issueHeaders(
    runtime: ServerRuntime,
    permissions: string[] = Object.values(SERVICE_PERMISSIONS),
    actorId = "test-case-pkg-operator",
  ): Record<string, string> {
    const issued = runtime.authManager.issueCredential({
      principal: {
        actorId,
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: ["*"],
        allowedProjects: ["*"],
        permissions,
      },
    })
    return {
      Host: "127.0.0.1:43221",
      Authorization: `Bearer ${issued.token}`,
      "Content-Type": "application/json",
    }
  }

  it("loads the real fixtures/default-case-crlm-ct-1005/manifest.json with exact counts, 5 segments, offline synthetic fallback, and valid PNG previews without network", async () => {
    const cacheDir = makeTempDir("ms-b2-real-manifest-")
    let networkCalls = 0
    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageFetchImpl: async () => {
        networkCalls += 1
        throw new Error("Unexpected network call during offline catalog read")
      },
    })
    cleanups.push(() => runtime.close())

    const headers = issueHeaders(runtime)
    const listResp = await runtime.app.request("/v1/case-packages", {
      method: "GET",
      headers,
    })
    expect(listResp.status).toBe(200)
    const rawList = await listResp.text()
    expect(containsLocalFilesystemPath(rawList)).toBe(false)

    const parsedList = CasePackageListResponseSchema.parse(JSON.parse(rawList))
    expect(networkCalls).toBe(0)
    expect(parsedList.data.totalCount).toBe(2)

    const crlm = parsedList.data.items.find(
      (i) => i.caseId === "default-case-crlm-ct-1005",
    )
    expect(crlm).toBeDefined()
    expect(crlm!.caseVersion).toBe("1.1.0")
    expect(crlm!.patientId).toBe("CRLM-CT-1005")
    expect(crlm!.isDefault).toBe(true)
    expect(crlm!.isSynthetic).toBe(false)
    expect(crlm!.sourceKind).toBe("remote-tcia-nbia")
    expect(crlm!.licenseId).toBe("CC-BY-4.0")
    expect(crlm!.doiUrl).toBe("https://doi.org/10.7937/QXK2-QG03")
    expect(crlm!.cacheStatus).toBe("not_cached")
    expect(crlm!.counts).toEqual({
      ctFiles: 141,
      segFiles: 1,
      totalFiles: 142,
      segmentCount: 5,
      ctBytes: 74300964,
      segBytes: 12811090,
      totalBytes: 87112054,
    })
    expect(crlm!.referenceMetrics).toHaveLength(5)
    expect(crlm!.referenceMetrics.map((m) => m.label)).toEqual([
      "Liver",
      "Liver Remnant",
      "Hepatic",
      "Portal",
      "Tumor_1",
    ])
    expect(crlm!.referenceMetrics[4]!.voxelCount).toBe(52187)

    const synth = parsedList.data.items.find(
      (i) => i.caseId === "synthetic-liver-phantom",
    )
    expect(synth).toBeDefined()
    expect(synth!.caseVersion).toBe("1.0.0")
    expect(synth!.isSynthetic).toBe(true)
    expect(synth!.isDefault).toBe(false)
    expect(synth!.sourceKind).toBe("synthetic-offline")
    expect(synth!.cacheStatus).toBe("ready")
    expect(synth!.licenseId).not.toBe(crlm!.licenseId)
    expect(synth!.attribution).not.toBe(crlm!.attribution)

    // Detail endpoint for CRLM-CT-1005 v1.1.0 (default)
    const detailResp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.1.0",
      { method: "GET", headers },
    )
    expect(detailResp.status).toBe(200)
    const rawDetail = await detailResp.text()
    expect(containsLocalFilesystemPath(rawDetail)).toBe(false)
    const detail = CasePackageDetailResponseSchema.parse(JSON.parse(rawDetail))
    expect(detail.data.caseVersion).toBe("1.1.0")
    expect(detail.data.publishedAvailable).toBe(false)
    expect(detail.data.initialDisplayScene.windowWidth).toBe(150)
    expect(detail.data.initialDisplayScene.windowLevel).toBe(30)
    expect(detail.data.initialDisplayScene.crosshairVoxel).toEqual([
      124, 167, 87,
    ])
    expect(detail.data.initialDisplayScene.targetSegmentNumber).toBe(5)
    expect(detail.data.initialDisplayScene.targetSegmentLabel).toBe("Tumor_1")
    expect(detail.data.initialDisplayScene.reconstructionOrder).toEqual([
      1, 5, 3, 4, 2,
    ])
    const bySegNum = new Map(
      detail.data.initialDisplayScene.segmentAppearance.map((s) => [
        s.segmentNumber,
        s,
      ]),
    )
    expect(bySegNum.get(1)).toMatchObject({
      segmentLabel: "Liver",
      visible: true,
      visible3D: true,
      opacity3D: 0.34,
      color: "#C96D53",
      reconstructionOrder: 1,
    })
    expect(bySegNum.get(5)).toMatchObject({
      segmentLabel: "Tumor_1",
      visible: true,
      visible3D: true,
      opacity3D: 0.95,
      color: "#EAB308",
      reconstructionOrder: 2,
    })
    expect(bySegNum.get(3)).toMatchObject({
      segmentLabel: "Hepatic",
      visible: true,
      visible3D: true,
      opacity3D: 0.85,
      color: "#3B82F6",
      reconstructionOrder: 3,
    })
    expect(bySegNum.get(4)).toMatchObject({
      segmentLabel: "Portal",
      visible: true,
      visible3D: true,
      opacity3D: 0.85,
      color: "#9333EA",
      reconstructionOrder: 4,
    })
    expect(bySegNum.get(2)).toMatchObject({
      segmentLabel: "Liver Remnant",
      visible: true,
      visible3D: false,
      opacity3D: 0.55,
      color: "#14B8A6",
      reconstructionOrder: 5,
    })
    expect(detail.data.licenseNoticeText).toContain("CC BY 4.0")

    // Backward-compatible 1.0.0 detail endpoint remains resolvable with its unmodified 1.0.0 manifest & scene
    const legacyDetailResp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
      { method: "GET", headers },
    )
    expect(legacyDetailResp.status).toBe(200)
    const legacyDetail = CasePackageDetailResponseSchema.parse(
      await legacyDetailResp.json(),
    ).data
    expect(legacyDetail.caseVersion).toBe("1.0.0")
    expect(legacyDetail.manifestSha256).toBe(
      "18ddd69845c513fc8ae3fb281ad40257bec1cc28081c1c3d54827282095dc33f",
    )
    expect(legacyDetail.manifestSha256).not.toBe(detail.data.manifestSha256)
    expect(legacyDetail.initialDisplayScene.reconstructionOrder).toBeUndefined()
    expect(
      legacyDetail.initialDisplayScene.segmentAppearance[0]?.color,
    ).toBeUndefined()
    expect(
      legacyDetail.initialDisplayScene.segmentAppearance[0]?.visible3D,
    ).toBeUndefined()

    // Preview PNG endpoints return valid PNG buffers with zero local paths
    for (const previewPath of [crlm!.previewUrl, synth!.previewUrl]) {
      const pngResp = await runtime.app.request(previewPath, {
        method: "GET",
        headers,
      })
      expect(pngResp.status).toBe(200)
      expect(pngResp.headers.get("content-type")).toContain("image/png")
      const pngBytes = Buffer.from(await pngResp.arrayBuffer())
      expect(pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true)
      expect(containsLocalFilesystemPath(pngBytes.toString("latin1"))).toBe(false)
    }
  })

  it("boots directly to ready from a valid bundled offline pack with 0 network calls and rejects tampered bundled packs", async () => {
    const cacheDir = makeTempDir("ms-b2-bundled-cache-")
    const bundledDir = makeTempDir("ms-b2-bundled-packs-")
    const fixture = createFixtureCaseOverride("1.0.0")
    const packDir = writeValidBundledPack(bundledDir, fixture)

    let networkCalls = 0
    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      bundledCasePacksDir: bundledDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async () => {
        networkCalls += 1
        throw new Error("Must not hit network when bundled pack is valid")
      },
    })
    cleanups.push(() => runtime.close())

    const headers = issueHeaders(runtime)
    const resp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
      { method: "GET", headers },
    )
    expect(resp.status).toBe(200)
    const raw = await resp.text()
    expect(containsLocalFilesystemPath(raw)).toBe(false)
    const detail = CasePackageDetailResponseSchema.parse(JSON.parse(raw)).data
    expect(networkCalls).toBe(0)
    expect(detail.sourceKind).toBe("bundled-offline-pack")
    expect(detail.cacheStatus).toBe("ready")
    expect(detail.publishedAvailable).toBe(true)
    expect(detail.lastKnownGoodVersion).toBe("1.0.0")
    expect(detail.licenseId).toBe("CC-BY-4.0")
    expect(detail.progress.percent).toBe(100)
    expect(detail.progress.series.every((s) => s.status === "verified")).toBe(
      true,
    )

    // Tamper 1 byte in bundled pack and boot a fresh runtime -> must NOT report ready
    const ct1Path = join(packDir, fixture.ct1Rel)
    const tampered = Buffer.from(readFileSync(ct1Path))
    tampered[tampered.byteLength - 1] ^= 0xff
    writeFileSync(ct1Path, tampered)

    const cacheDir2 = makeTempDir("ms-b2-bundled-tampered-")
    const runtime2 = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir2,
      bundledCasePacksDir: bundledDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async () => {
        networkCalls += 1
        throw new Error("offline")
      },
    })
    cleanups.push(() => runtime2.close())

    const headers2 = issueHeaders(runtime2)
    const resp2 = await runtime2.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
      { method: "GET", headers: headers2 },
    )
    const detail2 = CasePackageDetailResponseSchema.parse(
      await resp2.json(),
    ).data
    expect(detail2.cacheStatus).toBe("corrupt")
    expect(detail2.publishedAvailable).toBe(false)
    expect(detail2.lastError?.code).toBe("FILE_DIGEST_MISMATCH")
    expect(detail2.lastError?.canRetry).toBe(true)
    expect(networkCalls).toBe(0)
  })

  it("supports streaming download, pause after CT verification, restart recovery, and sequence-level resume without re-fetching CT", async () => {
    const cacheDir = makeTempDir("ms-b2-resume-")
    const fixture = createFixtureCaseOverride("1.0.0")

    let ctFetchCount = 0
    let segFetchCount = 0
    const segStarted = createDeferred<void>()

    const mockFetchRun1: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.includes(fixture.ctSeriesUid)) {
        ctFetchCount += 1
        // Stream CT ZIP in 2 chunks to exercise streaming reader
        const mid = Math.floor(fixture.ctZip.byteLength / 2)
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(fixture.ctZip.subarray(0, mid))
            controller.enqueue(fixture.ctZip.subarray(mid))
            controller.close()
          },
        })
        return new Response(stream, { status: 200 })
      }
      if (url.includes(fixture.segSeriesUid)) {
        segFetchCount += 1
        segStarted.resolve()
        // Wait until aborted by pause()
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            const abortErr = new Error("Aborted by pause")
            abortErr.name = "AbortError"
            reject(abortErr)
          }
          if (init?.signal?.aborted) {
            onAbort()
            return
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true })
        })
      }
      return new Response("Not Found", { status: 404 })
    }

    const runtime1 = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: mockFetchRun1,
    })
    cleanups.push(() => runtime1.close())
    const headers1 = issueHeaders(runtime1)

    // Kick off non-blocking prepare
    const prepResp = await runtime1.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
      {
        method: "POST",
        headers: headers1,
        body: JSON.stringify({}),
      },
    )
    expect(prepResp.status).toBe(202)

    // Wait until CT has verified and SEG download starts, then pause immediately
    await segStarted.promise
    const pauseResp = await runtime1.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/pause",
      { method: "POST", headers: headers1 },
    )
    expect(pauseResp.status).toBe(200)
    const pauseBody = CasePackageActionResponseSchema.parse(
      await pauseResp.json(),
    )
    expect(pauseBody.data.action).toBe("pause")
    expect(pauseBody.data.casePackage.cacheStatus).toBe("paused")
    const ctSeries = pauseBody.data.casePackage.progress.series.find(
      (s) => s.seriesKey === "ct",
    )
    const segSeries = pauseBody.data.casePackage.progress.series.find(
      (s) => s.seriesKey === "seg",
    )
    expect(ctSeries?.status).toBe("verified")
    expect(ctSeries?.verifiedFileCount).toBe(2)
    expect(segSeries?.status).toBe("pending")
    expect(ctFetchCount).toBe(1)
    expect(segFetchCount).toBe(1)

    // Confirm state.json and nested staging/<caseId>/<version>/<attempt>/ct.verified.json exist
    expect(existsSync(join(cacheDir, "state.json"))).toBe(true)
    const stagingVersionDir = join(
      cacheDir,
      "staging",
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    const attemptDirs = readdirSync(stagingVersionDir)
    expect(attemptDirs.length).toBeGreaterThanOrEqual(1)
    expect(
      existsSync(join(stagingVersionDir, attemptDirs[0]!, "ct.verified.json")),
    ).toBe(true)

    // Close runtime1 and create fresh runtime2 pointing at the SAME cacheDir (simulating restart)
    await runtime1.close()

    const mockFetchRun2: typeof globalThis.fetch = async (input) => {
      const url = String(input)
      if (url.includes(fixture.ctSeriesUid)) {
        ctFetchCount += 1
        return new Response(new Uint8Array(fixture.ctZip), { status: 200 })
      }
      if (url.includes(fixture.segSeriesUid)) {
        segFetchCount += 1
        return new Response(new Uint8Array(fixture.segZip), { status: 200 })
      }
      return new Response("Not Found", { status: 404 })
    }

    const runtime2 = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: mockFetchRun2,
    })
    cleanups.push(() => runtime2.close())
    const headers2 = issueHeaders(runtime2)

    // Before resume, fresh runtime reports paused with CT verified
    const beforeResume = CasePackageDetailResponseSchema.parse(
      await (
        await runtime2.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
          { method: "GET", headers: headers2 },
        )
      ).json(),
    ).data
    expect(beforeResume.cacheStatus).toBe("paused")
    expect(
      beforeResume.progress.series.find((s) => s.seriesKey === "ct")?.status,
    ).toBe("verified")

    // Resume and wait for atomic publish
    const resumeResp = await runtime2.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
      {
        method: "POST",
        headers: headers2,
        body: JSON.stringify({ wait: true }),
      },
    )
    expect(resumeResp.status).toBe(200)
    const resumeBody = CasePackageActionResponseSchema.parse(
      await resumeResp.json(),
    )
    expect(resumeBody.data.casePackage.cacheStatus).toBe("ready")
    expect(resumeBody.data.casePackage.publishedAvailable).toBe(true)
    expect(resumeBody.data.casePackage.lastKnownGoodVersion).toBe("1.0.0")
    expect(resumeBody.data.casePackage.progress.percent).toBe(100)

    // CRITICAL: CT must NOT have been re-fetched across restart!
    expect(ctFetchCount).toBe(1)
    expect(segFetchCount).toBe(2)

    // Published pack directory exists cleanly
    const publishedDir = join(
      cacheDir,
      "published",
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    expect(existsSync(join(publishedDir, fixture.ct1Rel))).toBe(true)
    expect(existsSync(join(publishedDir, fixture.segRel))).toBe(true)
    expect(existsSync(join(publishedDir, "pack-manifest.json"))).toBe(true)
    expect(existsSync(join(publishedDir, "LICENSE-NOTICE.md"))).toBe(true)
    expect(existsSync(join(publishedDir, "initial-display-scene.json"))).toBe(
      true,
    )
  })

  it("detects 1-byte published corruption, quarantines broken copy, preserves lastKnownGoodVersion, and restores via retry", async () => {
    const cacheDir = makeTempDir("ms-b2-corrupt-")
    const fixtureV1 = createFixtureCaseOverride("1.0.0")
    const fixtureV2 = createFixtureCaseOverride("1.1.0")

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input)
      if (url.includes(fixtureV1.ctSeriesUid)) {
        return new Response(new Uint8Array(fixtureV1.ctZip), { status: 200 })
      }
      if (url.includes(fixtureV1.segSeriesUid)) {
        return new Response(new Uint8Array(fixtureV1.segZip), { status: 200 })
      }
      if (url.includes(fixtureV2.ctSeriesUid)) {
        return new Response(new Uint8Array(fixtureV2.ctZip), { status: 200 })
      }
      if (url.includes(fixtureV2.segSeriesUid)) {
        return new Response(new Uint8Array(fixtureV2.segZip), { status: 200 })
      }
      return new Response("Not Found", { status: 404 })
    }

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixtureV1.override, fixtureV2.override],
      casePackageFetchImpl: mockFetch,
    })
    cleanups.push(() => runtime.close())
    const headers = issueHeaders(runtime)

    // Publish v1.0.0 first so it is a known-good version
    const prepV1 = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(prepV1.data.casePackage.cacheStatus).toBe("ready")
    expect(prepV1.data.casePackage.lastKnownGoodVersion).toBe("1.0.0")

    // Publish v1.1.0 as well, then tamper 1 byte in v1.1.0's published DICOM file
    const prepV2 = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.1.0/prepare",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(prepV2.data.casePackage.cacheStatus).toBe("ready")

    const v2PublishedCt1 = join(
      cacheDir,
      "published",
      "default-case-crlm-ct-1005",
      "1.1.0",
      fixtureV2.ct1Rel,
    )
    const rawBytes = Buffer.from(readFileSync(v2PublishedCt1))
    rawBytes[rawBytes.byteLength - 1] ^= 0x01
    writeFileSync(v2PublishedCt1, rawBytes)

    // Verify v1.1.0 -> corrupt with FILE_DIGEST_MISMATCH, quarantined, lastKnownGoodVersion preserved as 1.0.0
    const verifyResp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.1.0/verify",
      { method: "POST", headers },
    )
    expect(verifyResp.status).toBe(200)
    const verifyRaw = await verifyResp.text()
    expect(containsLocalFilesystemPath(verifyRaw)).toBe(false)
    const verifyBody = CasePackageActionResponseSchema.parse(
      JSON.parse(verifyRaw),
    )
    expect(verifyBody.data.casePackage.cacheStatus).toBe("corrupt")
    expect(verifyBody.data.casePackage.publishedAvailable).toBe(false)
    expect(verifyBody.data.casePackage.lastError?.code).toBe(
      "FILE_DIGEST_MISMATCH",
    )
    expect(verifyBody.data.casePackage.lastError?.canRetry).toBe(true)
    expect(verifyBody.data.casePackage.lastKnownGoodVersion).toBe("1.0.0")
    expect(
      existsSync(
        join(cacheDir, "published", "default-case-crlm-ct-1005", "1.1.0"),
      ),
    ).toBe(false)
    const quarantineVersionDir = join(
      cacheDir,
      "quarantine",
      "default-case-crlm-ct-1005",
      "1.1.0",
    )
    expect(existsSync(quarantineVersionDir)).toBe(true)
    expect(readdirSync(quarantineVersionDir).length).toBeGreaterThanOrEqual(1)

    // Prior v1.0.0 remains intact and ready
    const v1Detail = CasePackageDetailResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
          { method: "GET", headers },
        )
      ).json(),
    ).data
    expect(v1Detail.cacheStatus).toBe("ready")
    expect(v1Detail.publishedAvailable).toBe(true)

    // Retry with clean: true clears broken staging/quarantine and restores ready
    const retryResp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.1.0/retry",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ clean: true, wait: true }),
      },
    )
    expect(retryResp.status).toBe(200)
    const retryBody = CasePackageActionResponseSchema.parse(
      await retryResp.json(),
    )
    expect(retryBody.data.casePackage.cacheStatus).toBe("ready")
    expect(retryBody.data.casePackage.publishedAvailable).toBe(true)
    expect(retryBody.data.casePackage.lastError).toBeNull()
    expect(retryBody.data.casePackage.lastKnownGoodVersion).toBe("1.1.0")
    expect(existsSync(quarantineVersionDir)).toBe(false)
  })

  it("handles network failures with sanitized errors and canRetry while synthetic-liver-phantom remains ready offline", async () => {
    const cacheDir = makeTempDir("ms-b2-netfail-")
    const fixture = createFixtureCaseOverride("1.0.0")

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async () => {
        throw new Error(
          "connect ECONNREFUSED while reading C:\\Users\\secret\\proxy.conf",
        )
      },
    })
    cleanups.push(() => runtime.close())
    const headers = issueHeaders(runtime)

    const prepResp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ wait: true }),
      },
    )
    expect(prepResp.status).toBe(200)
    const raw = await prepResp.text()
    expect(containsLocalFilesystemPath(raw)).toBe(false)
    const body = CasePackageActionResponseSchema.parse(JSON.parse(raw))
    expect(body.data.casePackage.cacheStatus).toBe("failed")
    expect(body.data.casePackage.lastError?.canRetry).toBe(true)
    expect(
      containsLocalFilesystemPath(body.data.casePackage.lastError?.message ?? ""),
    ).toBe(false)

    // Synthetic fallback remains ready with zero network dependency
    const synthResp = await runtime.app.request(
      "/v1/case-packages/synthetic-liver-phantom/1.0.0/verify",
      { method: "POST", headers },
    )
    expect(synthResp.status).toBe(200)
    const synthBody = CasePackageActionResponseSchema.parse(
      await synthResp.json(),
    )
    expect(synthBody.data.casePackage.cacheStatus).toBe("ready")
    expect(synthBody.data.casePackage.isSynthetic).toBe(true)
    expect(synthBody.data.casePackage.publishedAvailable).toBe(true)
  })

  it("rejects ZIP path traversal entries without writing outside staging", async () => {
    const cacheDir = makeTempDir("ms-b2-traversal-")
    const fixture = createFixtureCaseOverride("1.0.0")
    const maliciousZip = createZipBuffer([
      {
        name: "../../escaped-evil.dcm",
        data: fixture.ct1Buf,
      },
    ])

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async () =>
        new Response(new Uint8Array(maliciousZip), { status: 200 }),
    })
    cleanups.push(() => runtime.close())
    const headers = issueHeaders(runtime)

    const resp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ wait: true }),
      },
    )
    expect(resp.status).toBe(200)
    const body = CasePackageActionResponseSchema.parse(await resp.json())
    expect(body.data.casePackage.cacheStatus).toBe("failed")
    expect(body.data.casePackage.lastError?.code).toBe("PATH_TRAVERSAL_REJECTED")
    expect(existsSync(join(cacheDir, "escaped-evil.dcm"))).toBe(false)
    expect(existsSync(join(cacheDir, "staging", "escaped-evil.dcm"))).toBe(false)
  })

  it("enforces RBAC (WORKSPACE_READ vs WORKSPACE_WRITE) and completes TypeScript SDK round-trip over loopback HTTP", async () => {
    const workspaceDir = makeTempDir("ms-b2-ws-")
    const cacheDir = makeTempDir("ms-b2-sdk-cache-")
    const fixture = createFixtureCaseOverride("1.0.0")

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input)
      if (url.includes(fixture.ctSeriesUid)) {
        return new Response(new Uint8Array(fixture.ctZip), { status: 200 })
      }
      if (url.includes(fixture.segSeriesUid)) {
        return new Response(new Uint8Array(fixture.segZip), { status: 200 })
      }
      return new Response("Not Found", { status: 404 })
    }

    const svc = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: "ws-b2",
      hostName: "b2-test-host",
      host: "127.0.0.1",
      port: 0,
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: mockFetch,
      initialCredentials: [
        {
          principal: {
            actorId: "reader-user",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-b2"],
            allowedProjects: ["*"],
            permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
          },
        },
        {
          principal: {
            actorId: "writer-user",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-b2"],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
            ],
          },
        },
      ],
    })
    cleanups.push(() => svc.stop())
    expect(svc.role).toBe("owner")
    if (svc.role !== "owner") return

    const readToken = svc.issuedCredentials[0]!.token
    const writeToken = svc.issuedCredentials[1]!.token

    const readClient = createClient({
      baseUrl: svc.baseUrl,
      token: readToken,
      workspaceId: "ws-b2",
    })
    const writeClient = createClient({
      baseUrl: svc.baseUrl,
      token: writeToken,
      workspaceId: "ws-b2",
    })

    // Unauthenticated rejected with 401
    const unauthRes = await fetch(`${svc.baseUrl}/v1/case-packages`)
    expect(unauthRes.status).toBe(401)

    // WORKSPACE_READ allowed on list, get, preview, verify
    const list = await readClient.casePackages.list()
    expect(list.items.length).toBeGreaterThanOrEqual(2)
    expect(containsLocalFilesystemPath(JSON.stringify(list))).toBe(false)

    const detail = await readClient.casePackages.get(
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    expect(detail.cacheStatus).toBe("not_cached")

    const previewBytes = await readClient.casePackages.getPreview(
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    expect(Buffer.from(previewBytes.subarray(0, 8)).equals(PNG_SIGNATURE)).toBe(
      true,
    )

    const verifiedBefore = await readClient.casePackages.verify(
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    expect(verifiedBefore.casePackage.cacheStatus).toBe("not_cached")

    // WORKSPACE_READ denied (403) on prepare, pause, retry
    await expect(
      readClient.casePackages.prepare("default-case-crlm-ct-1005", "1.0.0"),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })
    await expect(
      readClient.casePackages.pause("default-case-crlm-ct-1005", "1.0.0"),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })
    await expect(
      readClient.casePackages.retry("default-case-crlm-ct-1005", "1.0.0"),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

    // WORKSPACE_WRITE prepares, verifies, pauses, and retries cleanly via SDK
    const prepared = await writeClient.casePackages.prepare(
      "default-case-crlm-ct-1005",
      "1.0.0",
      { wait: true },
    )
    expect(prepared.casePackage.cacheStatus).toBe("ready")
    expect(prepared.casePackage.publishedAvailable).toBe(true)

    const verifiedAfter = await readClient.casePackages.verify(
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    expect(verifiedAfter.casePackage.cacheStatus).toBe("ready")

    const pausedNoop = await writeClient.casePackages.pause(
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    expect(pausedNoop.casePackage.cacheStatus).toBe("ready")

    const retried = await writeClient.casePackages.retry(
      "default-case-crlm-ct-1005",
      "1.0.0",
      { clean: true, wait: true },
    )
    expect(retried.casePackage.cacheStatus).toBe("ready")
    expect(containsLocalFilesystemPath(JSON.stringify(retried))).toBe(false)
  })

  it("detects missing published files (MISSING_PACK_FILE) and re-fetches CT if staging checkpoint was tampered before resume", async () => {
    const cacheDir = makeTempDir("ms-b2-missing-and-tamper-staging-")
    const fixture = createFixtureCaseOverride("1.0.0")
    let ctFetchCount = 0
    let segFetchCount = 0
    const segStarted = createDeferred<void>()
    let blockSeg = true

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.includes(fixture.ctSeriesUid)) {
        ctFetchCount += 1
        return new Response(new Uint8Array(fixture.ctZip), { status: 200 })
      }
      if (url.includes(fixture.segSeriesUid)) {
        segFetchCount += 1
        if (blockSeg) {
          segStarted.resolve()
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                const err = new Error("Aborted")
                err.name = "AbortError"
                rej(err)
              },
              { once: true },
            )
          })
        }
        return new Response(new Uint8Array(fixture.segZip), { status: 200 })
      }
      return new Response("Not Found", { status: 404 })
    }

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: mockFetch,
    })
    cleanups.push(() => runtime.close())
    const headers = issueHeaders(runtime)

    // Pause after CT verifies
    await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
      { method: "POST", headers, body: JSON.stringify({}) },
    )
    await segStarted.promise
    await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/pause",
      { method: "POST", headers },
    )
    expect(ctFetchCount).toBe(1)

    // Tamper 1 byte in staged CT file before resuming -> resume MUST re-verify and re-fetch CT
    const stagingVersionDir = join(
      cacheDir,
      "staging",
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    const attemptDir = join(stagingVersionDir, readdirSync(stagingVersionDir)[0]!)
    const stagedCt1 = join(attemptDir, fixture.ct1Rel)
    const tamperedBytes = Buffer.from(readFileSync(stagedCt1))
    tamperedBytes[tamperedBytes.byteLength - 1] ^= 0xaa
    writeFileSync(stagedCt1, tamperedBytes)

    blockSeg = false
    const resumed = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          { method: "POST", headers, body: JSON.stringify({ wait: true }) },
        )
      ).json(),
    )
    expect(resumed.data.casePackage.cacheStatus).toBe("ready")
    expect(ctFetchCount).toBe(2)
    expect(segFetchCount).toBe(2)

    // Delete a published CT slice and verify -> MISSING_PACK_FILE, quarantined, sole version broken so lastKnownGoodVersion cleared to null
    const publishedCt1 = join(
      cacheDir,
      "published",
      "default-case-crlm-ct-1005",
      "1.0.0",
      fixture.ct1Rel,
    )
    rmSync(publishedCt1)

    const verifiedMissing = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/verify",
          { method: "POST", headers },
        )
      ).json(),
    )
    expect(verifiedMissing.data.casePackage.cacheStatus).toBe("corrupt")
    expect(verifiedMissing.data.casePackage.lastError?.code).toBe(
      "MISSING_PACK_FILE",
    )
    expect(verifiedMissing.data.casePackage.lastError?.canRetry).toBe(true)
    expect(verifiedMissing.data.casePackage.lastKnownGoodVersion).toBeNull()
    expect(verifiedMissing.data.casePackage.publishedAvailable).toBe(false)
  })

  it("rejects lying-header DEFLATE zip bombs, encrypted entries, and Unix symlink entries with zero partial writes", async () => {
    const fixture = createFixtureCaseOverride("1.0.0")

    // 1. Lying-header DEFLATE zip bomb: declares 100 bytes uncompressed while DEFLATE stream expands to 2 MiB
    const cacheDirBomb = makeTempDir("ms-b2-zipbomb-")
    const bombPayload = Buffer.alloc(2 * 1024 * 1024, 0x00)
    const bombZip = createZipBuffer([
      {
        name: "1-001.dcm",
        data: bombPayload,
        compress: true,
        declaredUncompressedSize: 100,
      },
    ])
    const rtBomb = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDirBomb,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async () =>
        new Response(new Uint8Array(bombZip), { status: 200 }),
    })
    cleanups.push(() => rtBomb.close())
    const bombRes = CasePackageActionResponseSchema.parse(
      await (
        await rtBomb.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          {
            method: "POST",
            headers: issueHeaders(rtBomb),
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(bombRes.data.casePackage.cacheStatus).toBe("failed")
    expect(bombRes.data.casePackage.lastError?.code).toBe("INVALID_ARCHIVE")

    // 2. Encrypted ZIP entry (GP bit 0) rejected cleanly
    const cacheDirEnc = makeTempDir("ms-b2-zipenc-")
    const encZip = createZipBuffer([
      { name: "1-001.dcm", data: fixture.ct1Buf, gpFlag: 0x0001 },
    ])
    const rtEnc = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDirEnc,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async () =>
        new Response(new Uint8Array(encZip), { status: 200 }),
    })
    cleanups.push(() => rtEnc.close())
    const encRes = CasePackageActionResponseSchema.parse(
      await (
        await rtEnc.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          {
            method: "POST",
            headers: issueHeaders(rtEnc),
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(encRes.data.casePackage.cacheStatus).toBe("failed")
    expect(encRes.data.casePackage.lastError?.code).toBe("INVALID_ARCHIVE")

    // 3. Unix symlink entry (host OS = 3, mode S_IFLNK = 0120000) rejected BEFORE any file is written
    const cacheDirSym = makeTempDir("ms-b2-zipsym-")
    const symZip = createZipBuffer([
      { name: "1-001.dcm", data: fixture.ct1Buf },
      {
        name: "1-002.dcm",
        data: Buffer.from("/etc/passwd"),
        versionMadeBy: (3 << 8) | 20,
        externalFileAttr: 0o120777 << 16,
      },
    ])
    const rtSym = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDirSym,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async () =>
        new Response(new Uint8Array(symZip), { status: 200 }),
    })
    cleanups.push(() => rtSym.close())
    const symRes = CasePackageActionResponseSchema.parse(
      await (
        await rtSym.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          {
            method: "POST",
            headers: issueHeaders(rtSym),
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(symRes.data.casePackage.cacheStatus).toBe("failed")
    expect(symRes.data.casePackage.lastError?.code).toBe(
      "PATH_TRAVERSAL_REJECTED",
    )
    // Zero partial writes to staging/ct/
    const symStagingVer = join(
      cacheDirSym,
      "staging",
      "default-case-crlm-ct-1005",
      "1.0.0",
    )
    const symAttempt = readdirSync(symStagingVer)[0]!
    expect(existsSync(join(symStagingVer, symAttempt, "ct"))).toBe(false)
  })

  it("extracts Implicit VR Little Endian DICOMs with undefined-length SQ and classifies corrupt DICOM headers as INVALID_DICOM", async () => {
    const cacheDir = makeTempDir("ms-b2-implicit-vr-")
    const ctUid = "1.2.826.0.1.3680043.8.498.3001"
    const segUid = "1.2.826.0.1.3680043.8.498.3002"
    const ctBuf = makeImplicitVrLeDicomWithUndefinedSq(ctUid, "ct-implicit")
    const segBuf = makeImplicitVrLeDicomWithUndefinedSq(segUid, "seg-implicit")
    const ctFiles = [
      {
        relativePath: `ct/${ctUid}.dcm`,
        sopInstanceUID: ctUid,
        byteLength: ctBuf.byteLength,
        sha256: sha256(ctBuf),
      },
    ]
    const segFiles = [
      {
        relativePath: `seg/${segUid}.dcm`,
        sopInstanceUID: segUid,
        byteLength: segBuf.byteLength,
        sha256: sha256(segBuf),
      },
    ]
    const override: CasePackageManifestOverride = {
      caseId: "default-case-crlm-ct-1005",
      caseVersion: "1.0.0",
      ctSeriesInstanceUID: "1.2.826.0.1.3680043.8.498.9101",
      segSeriesInstanceUID: "1.2.826.0.1.3680043.8.498.9102",
      ctFiles,
      segFiles,
      aggregateInventorySha256: computeAggregateSha256([
        ...ctFiles,
        ...segFiles,
      ]),
      initialDisplayScene: VALID_TEST_INITIAL_SCENE,
    }
    const ctZip = createZipBuffer([{ name: "slice-a.dcm", data: ctBuf }])
    const segZip = createZipBuffer([{ name: "seg-a.dcm", data: segBuf }])

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [override],
      casePackageFetchImpl: async (input) => {
        const url = String(input)
        if (url.includes("9101")) {
          return new Response(new Uint8Array(ctZip), { status: 200 })
        }
        return new Response(new Uint8Array(segZip), { status: 200 })
      },
    })
    cleanups.push(() => runtime.close())

    const res = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          {
            method: "POST",
            headers: issueHeaders(runtime),
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(res.data.casePackage.cacheStatus).toBe("ready")
    expect(res.data.casePackage.publishedAvailable).toBe(true)

    // Corrupt DICOM header -> INVALID_DICOM (corrupt), NOT PATH_TRAVERSAL_REJECTED
    const cacheDirBad = makeTempDir("ms-b2-bad-dicom-")
    const badDicom = Buffer.concat([
      Buffer.alloc(128, 0),
      Buffer.from("DICM", "ascii"),
      Buffer.from([0x02, 0x00, 0x03, 0x00, 0x55, 0x49, 0x08, 0x00]),
      Buffer.from("NOT-AUID", "ascii"),
    ])
    const badZip = createZipBuffer([{ name: "bad.dcm", data: badDicom }])
    const rtBad = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDirBad,
      casePackageManifestOverrides: [override],
      casePackageFetchImpl: async () =>
        new Response(new Uint8Array(badZip), { status: 200 }),
    })
    cleanups.push(() => rtBad.close())

    const badRes = CasePackageActionResponseSchema.parse(
      await (
        await rtBad.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          {
            method: "POST",
            headers: issueHeaders(rtBad),
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(badRes.data.casePackage.cacheStatus).toBe("corrupt")
    expect(badRes.data.casePackage.lastError?.code).toBe("INVALID_DICOM")
  })

  it("handles concurrent prepare/retry/pause/verify safely, isolates nested version dirs, and sorts lastKnownGoodVersion by SemVer", async () => {
    const cacheDir = makeTempDir("ms-b2-concurrency-")
    const f100 = createFixtureCaseOverride("1.0.0")
    const f100Rc1 = createFixtureCaseOverride("1.0.0-rc1")
    const f120 = createFixtureCaseOverride("1.2.0")
    const f1100 = createFixtureCaseOverride("1.10.0")

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const seriesParam = new URL(String(input)).searchParams.get(
        "SeriesInstanceUID",
      )
      for (const f of [f100, f100Rc1, f120, f1100]) {
        if (seriesParam === f.ctSeriesUid) {
          await new Promise((r) => setTimeout(r, 15))
          return new Response(new Uint8Array(f.ctZip), { status: 200 })
        }
        if (seriesParam === f.segSeriesUid) {
          await new Promise((r) => setTimeout(r, 15))
          return new Response(new Uint8Array(f.segZip), { status: 200 })
        }
      }
      return new Response("Not Found", { status: 404 })
    }

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [
        f100.override,
        f100Rc1.override,
        f120.override,
        f1100.override,
      ],
      casePackageFetchImpl: mockFetch,
    })
    cleanups.push(() => runtime.close())
    const headers = issueHeaders(runtime)

    // Prepare 1.0.0-rc1, 1.2.0, and 1.10.0 first
    for (const ver of ["1.0.0-rc1", "1.2.0", "1.10.0"]) {
      const r = CasePackageActionResponseSchema.parse(
        await (
          await runtime.app.request(
            `/v1/case-packages/default-case-crlm-ct-1005/${ver}/prepare`,
            { method: "POST", headers, body: JSON.stringify({ wait: true }) },
          )
        ).json(),
      )
      expect(r.data.casePackage.cacheStatus).toBe("ready")
    }
    // SemVer sort: 1.10.0 > 1.2.0 (not lexicographical)
    const afterSemver = CasePackageDetailResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.2.0",
          { method: "GET", headers },
        )
      ).json(),
    ).data
    expect(afterSemver.lastKnownGoodVersion).toBe("1.10.0")

    // Fire concurrent prepare + retry(clean) + pause + verify against 1.0.0
    const results = await Promise.all([
      runtime.app.request(
        "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
        { method: "POST", headers, body: JSON.stringify({ wait: true }) },
      ),
      runtime.app.request(
        "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/retry",
        {
          method: "POST",
          headers,
          body: JSON.stringify({ clean: true, wait: true }),
        },
      ),
      runtime.app.request(
        "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/pause",
        { method: "POST", headers },
      ),
      runtime.app.request(
        "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/verify",
        { method: "POST", headers },
      ),
    ])
    for (const r of results) {
      expect([200, 202]).toContain(r.status)
    }

    // Cleaning 1.0.0 must NOT have deleted 1.0.0-rc1
    expect(
      existsSync(
        join(cacheDir, "published", "default-case-crlm-ct-1005", "1.0.0-rc1"),
      ),
    ).toBe(true)

    // Final retry(wait: true) cleanly finishes to ready
    const finalRetry = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/retry",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ clean: true, wait: true }),
          },
        )
      ).json(),
    )
    expect(finalRetry.data.casePackage.cacheStatus).toBe("ready")
  })

  it("surfaces corrupt for deleted published dir, explicit bundled dir with missing/mismatched manifest, contentOrigins/license/scene tampering, .. untracked files, EISDIR, and preserves non-mutating read-only verify", async () => {
    const fixture = createFixtureCaseOverride("1.0.0")

    // 1. Deleted published dir at runtime + non-mutating WORKSPACE_READ verify vs mutating WORKSPACE_WRITE verify
    const cacheDir = makeTempDir("ms-b2-verify-edge-")
    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async (input) =>
        new Response(
          new Uint8Array(
            String(input).includes(fixture.ctSeriesUid)
              ? fixture.ctZip
              : fixture.segZip,
          ),
          { status: 200 },
        ),
    })
    cleanups.push(() => runtime.close())
    const writeHeaders = issueHeaders(runtime, [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    ])
    const readHeaders = issueHeaders(
      runtime,
      [SERVICE_PERMISSIONS.WORKSPACE_READ],
      "ro-verifier",
    )

    await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
      { method: "POST", headers: writeHeaders, body: JSON.stringify({ wait: true }) },
    )

    const pubDir = join(
      cacheDir,
      "published",
      "default-case-crlm-ct-1005",
      "1.0.0",
    )

    // Tamper 1 byte -> WORKSPACE_READ verify returns corrupt WITHOUT quarantining published/
    const ct1Path = join(pubDir, fixture.ct1Rel)
    const ct1Orig = readFileSync(ct1Path)
    const ct1Bad = Buffer.from(ct1Orig)
    ct1Bad[ct1Bad.byteLength - 1] ^= 0x0f
    writeFileSync(ct1Path, ct1Bad)

    const roVerify = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/verify",
          { method: "POST", headers: readHeaders },
        )
      ).json(),
    )
    expect(roVerify.data.casePackage.cacheStatus).toBe("corrupt")
    expect(roVerify.data.casePackage.lastError?.code).toBe(
      "FILE_DIGEST_MISMATCH",
    )
    expect(roVerify.data.casePackage.lastKnownGoodVersion).toBeNull()
    expect(existsSync(pubDir)).toBe(true) // NOT quarantined by read-only caller!

    // Restore ct1, then delete entire published/ directory at runtime -> verify reports MISSING_PACK_FILE & clears lastKnownGoodVersion
    writeFileSync(ct1Path, ct1Orig)
    rmSync(pubDir, { recursive: true, force: true })
    const deletedVerify = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/verify",
          { method: "POST", headers: writeHeaders },
        )
      ).json(),
    )
    expect(deletedVerify.data.casePackage.cacheStatus).toBe("corrupt")
    expect(deletedVerify.data.casePackage.lastError?.code).toBe(
      "MISSING_PACK_FILE",
    )
    expect(deletedVerify.data.casePackage.lastKnownGoodVersion).toBeNull()

    // 2. Explicit bundled dir with missing pack-manifest.json -> corrupt (not not_cached)
    const bundledMissing = makeTempDir("ms-b2-bundled-missing-")
    mkdirSync(
      join(bundledMissing, "default-case-crlm-ct-1005", "1.0.0"),
      { recursive: true },
    )
    const rtMissing = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: makeTempDir("ms-b2-c1-"),
      bundledCasePacksDir: bundledMissing,
      casePackageManifestOverrides: [fixture.override],
    })
    cleanups.push(() => rtMissing.close())
    const dMissing = CasePackageDetailResponseSchema.parse(
      await (
        await rtMissing.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
          { method: "GET", headers: issueHeaders(rtMissing) },
        )
      ).json(),
    ).data
    expect(dMissing.cacheStatus).toBe("corrupt")
    expect(dMissing.lastError?.code).toBe("MISSING_PACK_FILE")

    // 3. Explicit bundled dir with version-mismatched pack-manifest.json -> PACK_VERSION_MISMATCH
    const bundledMismatch = makeTempDir("ms-b2-bundled-mismatch-")
    const packMismatch = writeValidBundledPack(bundledMismatch, fixture)
    const badManifest = JSON.parse(
      readFileSync(join(packMismatch, "pack-manifest.json"), "utf8"),
    )
    badManifest.packVersion = "9.9.9"
    writeFileSync(
      join(packMismatch, "pack-manifest.json"),
      JSON.stringify(badManifest),
    )
    const rtMismatch = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: makeTempDir("ms-b2-c2-"),
      bundledCasePacksDir: bundledMismatch,
      casePackageManifestOverrides: [fixture.override],
    })
    cleanups.push(() => rtMismatch.close())
    const dMismatch = CasePackageDetailResponseSchema.parse(
      await (
        await rtMismatch.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
          { method: "GET", headers: issueHeaders(rtMismatch) },
        )
      ).json(),
    ).data
    expect(dMismatch.cacheStatus).toBe("corrupt")
    expect(dMismatch.lastError?.code).toBe("PACK_VERSION_MISMATCH")

    // 4. Invalid contentOrigins, tampered LICENSE-NOTICE.md, out-of-bounds crosshairVoxel,
    //    untracked ct/notes..txt (contains ".."), and EISDIR at expected file path -> all structured corrupt, zero HTTP 500
    const bundledScenarios: Array<{
      name: string
      mutate: (packDir: string) => void
      expectedCode: string
    }> = [
      {
        name: "missing contentOrigins",
        mutate: (dir) => {
          const m = JSON.parse(
            readFileSync(join(dir, "pack-manifest.json"), "utf8"),
          )
          delete m.contentOrigins
          writeFileSync(join(dir, "pack-manifest.json"), JSON.stringify(m))
        },
        expectedCode: "INVALID_CONTENT_ORIGINS",
      },
      {
        name: "tampered LICENSE-NOTICE.md",
        mutate: (dir) => {
          writeFileSync(join(dir, "LICENSE-NOTICE.md"), "Tampered license\n")
        },
        expectedCode: "FILE_DIGEST_MISMATCH",
      },
      {
        name: "out-of-bounds crosshairVoxel in initial-display-scene.json",
        mutate: (dir) => {
          const s = JSON.parse(
            readFileSync(join(dir, "initial-display-scene.json"), "utf8"),
          )
          s.crosshairVoxel = [999, 167, 87]
          const buf = Buffer.from(JSON.stringify(s))
          writeFileSync(join(dir, "initial-display-scene.json"), buf)
          const m = JSON.parse(
            readFileSync(join(dir, "pack-manifest.json"), "utf8"),
          )
          m.files.initialDisplayScene = {
            relativePath: "initial-display-scene.json",
            byteLength: buf.byteLength,
            sha256: sha256(buf),
          }
          writeFileSync(join(dir, "pack-manifest.json"), JSON.stringify(m))
        },
        expectedCode: "INVALID_INITIAL_SCENE",
      },
      {
        name: "untracked file containing .. in filename",
        mutate: (dir) => {
          writeFileSync(join(dir, "ct", "notes..txt"), "unexpected")
        },
        expectedCode: "UNEXPECTED_PACK_FILE",
      },
      {
        name: "EISDIR directory at expected DICOM file path",
        mutate: (dir) => {
          const target = join(dir, fixture.ct1Rel)
          rmSync(target)
          mkdirSync(target, { recursive: true })
        },
        expectedCode: "FILE_DIGEST_MISMATCH",
      },
    ]

    for (const scenario of bundledScenarios) {
      const bDir = makeTempDir("ms-b2-scen-")
      const pDir = writeValidBundledPack(bDir, fixture)
      scenario.mutate(pDir)

      const rt = createServerRuntime({
        persistentWorker: false,
        caseRoots: [],
        caseCacheDir: makeTempDir("ms-b2-scen-cache-"),
        bundledCasePacksDir: bDir,
        casePackageManifestOverrides: [fixture.override],
      })
      cleanups.push(() => rt.close())

      const listResp = await rt.app.request("/v1/case-packages", {
        method: "GET",
        headers: issueHeaders(rt),
      })
      expect(listResp.status, scenario.name).toBe(200)
      const listRaw = await listResp.text()
      expect(containsLocalFilesystemPath(listRaw), scenario.name).toBe(false)
      const listParsed = CasePackageListResponseSchema.parse(JSON.parse(listRaw))
      const entry = listParsed.data.items.find(
        (i) =>
          i.caseId === "default-case-crlm-ct-1005" && i.caseVersion === "1.0.0",
      )!
      expect(entry.cacheStatus, scenario.name).toBe("corrupt")
      expect(entry.lastError?.code, scenario.name).toBe(scenario.expectedCode)
    }
  })

  it("kicks off non-blocking background preparation when autoPrepareDefaultCase is enabled", async () => {
    const cacheDir = makeTempDir("ms-b2-autoprep-")
    const fixture = createFixtureCaseOverride("1.1.0")
    const gate = createDeferred<void>()

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [fixture.override],
      autoPrepareDefaultCase: true,
      casePackageFetchImpl: async (input) => {
        await gate.promise
        return new Response(
          new Uint8Array(
            String(input).includes(fixture.ctSeriesUid)
              ? fixture.ctZip
              : fixture.segZip,
          ),
          { status: 200 },
        )
      },
    })
    cleanups.push(() => runtime.close())
    const headers = issueHeaders(runtime)

    // Immediately accessible without blocking while background prepare is in progress
    const initial = CasePackageDetailResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.1.0",
          { method: "GET", headers },
        )
      ).json(),
    ).data
    expect(["downloading", "not_cached"]).toContain(initial.cacheStatus)

    gate.resolve()
    // Poll briefly until background prepare reaches ready
    let finalStatus = initial.cacheStatus
    for (let i = 0; i < 40; i += 1) {
      const curr = CasePackageDetailResponseSchema.parse(
        await (
          await runtime.app.request(
            "/v1/case-packages/default-case-crlm-ct-1005/1.1.0",
            { method: "GET", headers },
          )
        ).json(),
      ).data
      finalStatus = curr.cacheStatus
      if (finalStatus === "ready") break
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(finalStatus).toBe("ready")
  })

  it("extracts highly compressible sparse ~12 MB DICOM SEG (>130:1 DEFLATE ratio matching manifest) while rejecting oversized bombs", async () => {
    const cacheDir = makeTempDir("ms-b2-sparse-seg-")
    const ctUid = "1.2.826.0.1.3680043.8.498.5001"
    const segUid = "1.2.826.0.1.3680043.8.498.5002"
    const ctBuf = makeMinimalDicomPart10(ctUid, "ct-slice-sparse-test")
    // Sparse ~12.5 MiB BINARY DICOM SEG (99.9% zeroes -> >500:1 DEFLATE compression ratio!)
    const segHeader = makeMinimalDicomPart10(segUid, "sparse-binary-seg")
    const segZeros = Buffer.alloc(12 * 1024 * 1024, 0x00)
    const segBuf = Buffer.concat([segHeader, segZeros])

    const segZip = createZipBuffer([
      { name: "1-001.dcm", data: segBuf, compress: true },
    ])
    // Confirm the test actually exercises >130:1 compression ratio
    expect(segBuf.byteLength / segZip.byteLength).toBeGreaterThan(130)

    const ctZip = createZipBuffer([
      { name: "1-001.dcm", data: ctBuf, compress: true },
    ])

    const ctFiles = [
      {
        relativePath: `ct/${ctUid}.dcm`,
        sopInstanceUID: ctUid,
        byteLength: ctBuf.byteLength,
        sha256: sha256(ctBuf),
      },
    ]
    const segFiles = [
      {
        relativePath: `seg/${segUid}.dcm`,
        sopInstanceUID: segUid,
        byteLength: segBuf.byteLength,
        sha256: sha256(segBuf),
      },
    ]
    const override: CasePackageManifestOverride = {
      caseId: "default-case-crlm-ct-1005",
      caseVersion: "1.0.0",
      ctSeriesInstanceUID: "1.2.826.0.1.3680043.8.498.9501",
      segSeriesInstanceUID: "1.2.826.0.1.3680043.8.498.9502",
      ctFiles,
      segFiles,
      aggregateInventorySha256: computeAggregateSha256([
        ...ctFiles,
        ...segFiles,
      ]),
      initialDisplayScene: VALID_TEST_INITIAL_SCENE,
    }

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      casePackageManifestOverrides: [override],
      casePackageFetchImpl: async (input) => {
        const seriesUid = new URL(String(input)).searchParams.get(
          "SeriesInstanceUID",
        )
        return new Response(
          new Uint8Array(seriesUid === override.ctSeriesInstanceUID ? ctZip : segZip),
          { status: 200 },
        )
      },
    })
    cleanups.push(() => runtime.close())

    const prepRes = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          {
            method: "POST",
            headers: issueHeaders(runtime),
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(prepRes.data.casePackage.cacheStatus).toBe("ready")
    expect(prepRes.data.casePackage.publishedAvailable).toBe(true)

    // Oversized bomb declaring > expected manifest file size still fails with INVALID_ARCHIVE
    const cacheDirOversized = makeTempDir("ms-b2-oversized-bomb-")
    const oversizedBuf = Buffer.concat([segBuf, Buffer.alloc(1024 * 1024, 0x00)])
    const oversizedZip = createZipBuffer([
      { name: "1-001.dcm", data: oversizedBuf, compress: true },
    ])
    const rtOversized = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDirOversized,
      casePackageManifestOverrides: [override],
      casePackageFetchImpl: async (input) => {
        const seriesUid = new URL(String(input)).searchParams.get(
          "SeriesInstanceUID",
        )
        return new Response(
          new Uint8Array(
            seriesUid === override.ctSeriesInstanceUID ? ctZip : oversizedZip,
          ),
          { status: 200 },
        )
      },
    })
    cleanups.push(() => rtOversized.close())

    const bombRes = CasePackageActionResponseSchema.parse(
      await (
        await rtOversized.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          {
            method: "POST",
            headers: issueHeaders(rtOversized),
            body: JSON.stringify({ wait: true }),
          },
        )
      ).json(),
    )
    expect(bombRes.data.casePackage.cacheStatus).toBe("failed")
    expect(bombRes.data.casePackage.lastError?.code).toBe("INVALID_ARCHIVE")
  })

  it("does not allow POST /verify to clobber an in-flight download recovering over a corrupt bundled pack", async () => {
    const cacheDir = makeTempDir("ms-b2-verify-inflight-cache-")
    const bundledDir = makeTempDir("ms-b2-verify-inflight-bundled-")
    const fixture = createFixtureCaseOverride("1.0.0")
    const packDir = writeValidBundledPack(bundledDir, fixture)

    // Corrupt bundled pack so boot marks it corrupt
    const ct1Bundled = join(packDir, fixture.ct1Rel)
    const tampered = Buffer.from(readFileSync(ct1Bundled))
    tampered[tampered.byteLength - 1] ^= 0xff
    writeFileSync(ct1Bundled, tampered)

    const ctFetchStarted = createDeferred<void>()
    const releaseDownload = createDeferred<void>()

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      bundledCasePacksDir: bundledDir,
      casePackageManifestOverrides: [fixture.override],
      casePackageFetchImpl: async (input) => {
        const seriesUid = new URL(String(input)).searchParams.get(
          "SeriesInstanceUID",
        )
        if (seriesUid === fixture.ctSeriesUid) {
          ctFetchStarted.resolve()
          await releaseDownload.promise
          return new Response(new Uint8Array(fixture.ctZip), { status: 200 })
        }
        return new Response(new Uint8Array(fixture.segZip), { status: 200 })
      },
    })
    cleanups.push(() => runtime.close())
    const headers = issueHeaders(runtime)

    // Initially corrupt from tampered bundled pack
    const initial = CasePackageDetailResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
          { method: "GET", headers },
        )
      ).json(),
    ).data
    expect(initial.cacheStatus).toBe("corrupt")

    // Start remote recovery download (non-blocking)
    const prepResp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
      { method: "POST", headers, body: JSON.stringify({}) },
    )
    expect(prepResp.status).toBe(202)
    await ctFetchStarted.promise

    // Call POST /verify while download is in flight -> must NOT clobber downloading state!
    const verifyMidFlight = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/verify",
          { method: "POST", headers },
        )
      ).json(),
    )
    expect(verifyMidFlight.data.accepted).toBe(false)
    expect(verifyMidFlight.data.casePackage.cacheStatus).toBe("downloading")

    // Release remote download and wait for completion -> transitions cleanly to ready
    releaseDownload.resolve()
    const finalPrep = CasePackageActionResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/prepare",
          { method: "POST", headers, body: JSON.stringify({ wait: true }) },
        )
      ).json(),
    )
    expect(finalPrep.data.casePackage.cacheStatus).toBe("ready")
    expect(finalPrep.data.casePackage.publishedAvailable).toBe(true)
    expect(finalPrep.data.casePackage.sourceKind).toBe("remote-tcia-nbia")
  })

  it("enforces strict per-version scene parity across 1.0.0 and 1.1.0 bundled packs (no cross-version scene stripping)", async () => {
    const cacheDir = makeTempDir("ms-b4-versioned-cache-")
    const bundledDir = makeTempDir("ms-b4-versioned-bundled-")
    const fixtureV100 = createFixtureCaseOverride("1.0.0")
    const fixtureV110Base = createFixtureCaseOverride("1.1.0")
    const enrichedV110Scene = {
      ...VALID_TEST_INITIAL_SCENE,
      reconstructionOrder: [1, 5],
      segmentAppearance: [
        {
          segmentNumber: 1,
          segmentLabel: "Liver",
          visible: true,
          opacity: 0.35,
          color: "#C96D53",
          visible3D: true,
          opacity3D: 0.34,
          reconstructionOrder: 1,
        },
        {
          segmentNumber: 5,
          segmentLabel: "Tumor_1",
          visible: true,
          opacity: 0.65,
          color: "#EAB308",
          visible3D: true,
          opacity3D: 0.95,
          reconstructionOrder: 2,
        },
      ],
    }
    const fixtureV110 = {
      ...fixtureV110Base,
      override: {
        ...fixtureV110Base.override,
        initialDisplayScene: enrichedV110Scene,
      },
    }

    // Write valid 1.0.0 bundled pack (with 1.0.0 scene) AND valid 1.1.0 bundled pack (with 1.1.0 scene)
    writeValidBundledPack(bundledDir, fixtureV100)
    const v110PackDir = writeValidBundledPack(bundledDir, fixtureV110)
    const v110SceneBuf = Buffer.from(
      `${JSON.stringify(enrichedV110Scene, null, 2)}\n`,
      "utf8",
    )
    writeFileSync(join(v110PackDir, "initial-display-scene.json"), v110SceneBuf)
    const v110ManifestPath = join(v110PackDir, "pack-manifest.json")
    const v110Manifest = JSON.parse(readFileSync(v110ManifestPath, "utf8"))
    v110Manifest.initialDisplayScene = enrichedV110Scene
    v110Manifest.files.initialDisplayScene = {
      relativePath: "initial-display-scene.json",
      byteLength: v110SceneBuf.byteLength,
      sha256: sha256(v110SceneBuf),
    }
    writeFileSync(v110ManifestPath, `${JSON.stringify(v110Manifest, null, 2)}\n`)

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: cacheDir,
      bundledCasePacksDir: bundledDir,
      casePackageManifestOverrides: [fixtureV100.override, fixtureV110.override],
    })
    cleanups.push(() => runtime.close())
    const headers = issueHeaders(runtime)

    // Both 1.0.0 and 1.1.0 boot cleanly to ready
    const d100 = CasePackageDetailResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
          { method: "GET", headers },
        )
      ).json(),
    ).data
    expect(d100.cacheStatus).toBe("ready")
    expect(d100.initialDisplayScene.segmentAppearance[0]?.opacity3D).toBeUndefined()

    const d110 = CasePackageDetailResponseSchema.parse(
      await (
        await runtime.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.1.0",
          { method: "GET", headers },
        )
      ).json(),
    ).data
    expect(d110.cacheStatus).toBe("ready")
    expect(d110.initialDisplayScene.segmentAppearance[0]?.opacity3D).toBe(0.34)
    expect(d110.lastKnownGoodVersion).toBe("1.1.0")

    // Replacing 1.1.0 pack's initial-display-scene.json with a legacy 1.0.0 scene (even updating pack-manifest digest!)
    // MUST fail strict per-version parity (FILE_DIGEST_MISMATCH) while preserving 1.0.0 as lastKnownGoodVersion!
    const strippedSceneBuf = Buffer.from(
      `${JSON.stringify(VALID_TEST_INITIAL_SCENE, null, 2)}\n`,
      "utf8",
    )
    writeFileSync(join(v110PackDir, "initial-display-scene.json"), strippedSceneBuf)
    v110Manifest.initialDisplayScene = VALID_TEST_INITIAL_SCENE
    v110Manifest.files.initialDisplayScene = {
      relativePath: "initial-display-scene.json",
      byteLength: strippedSceneBuf.byteLength,
      sha256: sha256(strippedSceneBuf),
    }
    writeFileSync(v110ManifestPath, `${JSON.stringify(v110Manifest, null, 2)}\n`)

    const rt2 = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      caseCacheDir: makeTempDir("ms-b4-strict-parity-cache-"),
      bundledCasePacksDir: bundledDir,
      casePackageManifestOverrides: [fixtureV100.override, fixtureV110.override],
    })
    cleanups.push(() => rt2.close())
    const d110Tampered = CasePackageDetailResponseSchema.parse(
      await (
        await rt2.app.request(
          "/v1/case-packages/default-case-crlm-ct-1005/1.1.0",
          { method: "GET", headers: issueHeaders(rt2) },
        )
      ).json(),
    ).data
    expect(d110Tampered.cacheStatus).toBe("corrupt")
    expect(d110Tampered.lastError?.code).toBe("FILE_DIGEST_MISMATCH")
    expect(d110Tampered.lastKnownGoodVersion).toBe("1.0.0")
  })
})

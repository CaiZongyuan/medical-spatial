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

function createZipBuffer(
  entries: ReadonlyArray<{ name: string; data: Buffer; compress?: boolean }>,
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

    const localHeader = Buffer.alloc(30 + nameBuf.byteLength)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(compressed.byteLength, 18)
    localHeader.writeUInt32LE(uncompressed.byteLength, 22)
    localHeader.writeUInt16LE(nameBuf.byteLength, 26)
    localHeader.writeUInt16LE(0, 28)
    nameBuf.copy(localHeader, 30)

    localParts.push(localHeader, compressed)

    const centralHeader = Buffer.alloc(46 + nameBuf.byteLength)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(compressed.byteLength, 20)
    centralHeader.writeUInt32LE(uncompressed.byteLength, 24)
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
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

  const initialDisplayScene = {
    schemaVersion: 1,
    originCategory: "initial-display-scene",
    name: "Initial Display Scene · CRLM-CT-1005",
    layout: "mpr",
    show3DPanel: true,
    windowWidth: 150,
    windowLevel: 30,
    windowPresetId: "liver-narrow",
    crosshairVoxel: [124, 167, 87],
    sliceIndex: 87,
    targetSegmentNumber: 5,
    targetSegmentLabel: "Tumor_1",
    camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
    segmentAppearance: [
      { segmentNumber: 1, segmentLabel: "Liver", visible: true, opacity: 0.35 },
      {
        segmentNumber: 5,
        segmentLabel: "Tumor_1",
        visible: true,
        opacity: 0.65,
      },
    ],
  }
  const sceneBuf = Buffer.from(
    `${JSON.stringify(initialDisplayScene, null, 2)}\n`,
    "utf8",
  )
  writeFileSync(join(packDir, "initial-display-scene.json"), sceneBuf)

  const packManifest = {
    manifestSchemaVersion: 1,
    packId: fixture.override.caseId,
    packVersion: fixture.override.caseVersion,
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
    expect(crlm!.caseVersion).toBe("1.0.0")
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

    // Detail endpoint for CRLM-CT-1005
    const detailResp = await runtime.app.request(
      "/v1/case-packages/default-case-crlm-ct-1005/1.0.0",
      { method: "GET", headers },
    )
    expect(detailResp.status).toBe(200)
    const rawDetail = await detailResp.text()
    expect(containsLocalFilesystemPath(rawDetail)).toBe(false)
    const detail = CasePackageDetailResponseSchema.parse(JSON.parse(rawDetail))
    expect(detail.data.publishedAvailable).toBe(false)
    expect(detail.data.initialDisplayScene.windowWidth).toBe(150)
    expect(detail.data.initialDisplayScene.windowLevel).toBe(30)
    expect(detail.data.initialDisplayScene.crosshairVoxel).toEqual([
      124, 167, 87,
    ])
    expect(detail.data.licenseNoticeText).toContain("CC BY 4.0")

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

    // Confirm state.json and staging ct.verified.json exist on disk
    expect(existsSync(join(cacheDir, "state.json"))).toBe(true)
    const stagingCaseDir = join(
      cacheDir,
      "staging",
      "default-case-crlm-ct-1005",
    )
    const attemptDirs = readdirSync(stagingCaseDir)
    expect(attemptDirs.length).toBeGreaterThanOrEqual(1)
    expect(
      existsSync(join(stagingCaseDir, attemptDirs[0]!, "ct.verified.json")),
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
    const quarantineDir = join(
      cacheDir,
      "quarantine",
      "default-case-crlm-ct-1005",
    )
    expect(existsSync(quarantineDir)).toBe(true)
    expect(
      readdirSync(quarantineDir).some((entry) => entry.startsWith("1.1.0-")),
    ).toBe(true)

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
    expect(
      readdirSync(quarantineDir).some((entry) => entry.startsWith("1.1.0-")),
    ).toBe(false)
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
    const stagingCaseDir = join(
      cacheDir,
      "staging",
      "default-case-crlm-ct-1005",
    )
    const attemptDir = join(stagingCaseDir, readdirSync(stagingCaseDir)[0]!)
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

    // Delete a published CT slice and verify -> MISSING_PACK_FILE, quarantined, lastKnownGoodVersion preserved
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
    expect(verifiedMissing.data.casePackage.lastKnownGoodVersion).toBe("1.0.0")
    expect(verifiedMissing.data.casePackage.publishedAvailable).toBe(false)
  })
})

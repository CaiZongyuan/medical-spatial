import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { containsLocalFilesystemPath } from "@medical-spatial/contracts"
import { createServerRuntime } from "../src/app.js"

describe("M0 read-only probe routes", () => {
  it("reports structured QUANTITATIVE_BLOCKED_MISSING_INPUT when unconfigured without leaking paths", async () => {
    const runtime = createServerRuntime({
      persistentWorker: false,
      m0ProbeOptions: { decodedDir: "", surfacesDir: "" },
    })
    try {
      const res = await runtime.app.request("/v1/m0-probe/manifest")
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(containsLocalFilesystemPath(text)).toBe(false)
      const json = JSON.parse(text)
      expect(json.ok).toBe(true)
      expect(json.available).toBe(false)
      expect(json.reasonCode).toBe("QUANTITATIVE_BLOCKED_MISSING_INPUT")
    } finally {
      await runtime.close()
    }
  })

  it("serves validated decoded CT, masks, and surfaces within sandbox and rejects traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms05-probe-server-"))
    const decodedDir = join(dir, "decoded")
    const surfacesDir = join(dir, "surfaces")
    mkdirSync(join(decodedDir, "masks"), { recursive: true })
    mkdirSync(join(surfacesDir, "segment_1"), { recursive: true })

    try {
      const ctRaw = new Int16Array(4 * 4 * 2).fill(1100)
      const maskRaw = new Uint8Array(4 * 4 * 2).fill(1)
      writeFileSync(join(decodedDir, "ct.int16.bin"), Buffer.from(ctRaw.buffer))
      writeFileSync(
        join(decodedDir, "masks", "segment_1.u8.bin"),
        Buffer.from(maskRaw.buffer),
      )

      const grid = {
        schemaVersion: 1,
        spatial: {
          kind: "patient",
          frameId: "frame-test",
          coordinateSystem: "LPS",
          unit: "mm",
        },
        dimensionsXYZ: [4, 4, 2],
        voxelToWorld: [
          1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          0, 0, 0, 1,
        ],
        storageOrder: "x-fastest",
        dtype: "int16",
      }

      const sha = "a".repeat(64)
      writeFileSync(
        join(decodedDir, "ct-manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          studyInstanceUID: "1.2.3",
          seriesInstanceUID: "1.2.3.1",
          frameOfReferenceUID: "1.2.3.0",
          modality: "CT",
          transferSyntaxUID: "1.2.840.10008.1.2.1",
          sliceCount: 2,
          sliceThicknessTagMm: 1.0,
          physicalSliceSpacingMm: 1.0,
          physicalSpacingMaxDeviationMm: 0.0,
          maxLateralDriftMm: 0.0,
          instanceNumberOrderRelativeToNormal: "ascending",
          grid,
          arrayDescriptor: {
            schemaVersion: 1,
            memoryOrder: "zyx",
            storageOrder: "x-fastest",
            endianness: "little",
            shapeZYX: [2, 4, 4],
            dtype: "int16",
            byteLength: ctRaw.byteLength,
          },
          rawBinarySha256: sha,
          relativeBinaryPath: "ct.int16.bin",
          relativeManifestPath: "ct-manifest.json",
          rescaleUniform: true,
          rescaleSlopeRange: [1, 1],
          rescaleInterceptRange: [-1024, -1024],
          huRange: { min: 76, max: 76 },
          fovComparison: {
            originalFovBoundsLPS: { minLPS: [0, 0, 0], maxLPS: [3, 3, 1] },
            reconstructedFovBoundsLPS: { minLPS: [0, 0, 0], maxLPS: [3, 3, 1] },
            maxBoundsDiffMm: 0,
            extentMmXYZ: [3, 3, 1],
            matchesOriginalFov: true,
          },
          sourceSeriesDigestSha256: sha,
          sliceOrder: [
            {
              zIndex: 0,
              sopInstanceUID: "1.2.3.1.1",
              instanceNumber: 1,
              imagePositionPatient: [0, 0, 0],
              rescaleSlope: 1,
              rescaleIntercept: -1024,
              sourceSha256: sha,
            },
            {
              zIndex: 1,
              sopInstanceUID: "1.2.3.1.2",
              instanceNumber: 2,
              imagePositionPatient: [0, 0, 1],
              rescaleSlope: 1,
              rescaleIntercept: -1024,
              sourceSha256: sha,
            },
          ],
        }),
      )

      writeFileSync(
        join(decodedDir, "seg-manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          segments: [
            {
              segmentNumber: 1,
              segmentLabel: "Liver",
              voxelCount: 32,
              volumeMm3: 32,
              volumeMl: 0.032,
              nonEmptySliceCount: 2,
              referencedFrameCount: 2,
              zeroFilledSliceCount: 0,
              boundingBoxXYZHalfOpen: { minXYZ: [0, 0, 0], maxXYZ: [4, 4, 2] },
              logicalMaskSha256: sha,
              relativeMaskPath: "masks/segment_1.u8.bin",
              maskByteLength: 32,
              maskFileSha256: sha,
            },
          ],
        }),
      )

      writeFileSync(
        join(surfacesDir, "segment_1", "vertices.f32.bin"),
        Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer),
      )

      const runtime = createServerRuntime({
        persistentWorker: false,
        m0ProbeOptions: { decodedDir, surfacesDir },
      })
      try {
        const mRes = await runtime.app.request("/v1/m0-probe/manifest")
        expect(mRes.status).toBe(200)
        const mText = await mRes.text()
        expect(containsLocalFilesystemPath(mText)).toBe(false)
        const mJson = JSON.parse(mText)
        expect(mJson.available).toBe(true)
        expect(mJson.segments).toHaveLength(1)

        const ctRes = await runtime.app.request("/v1/m0-probe/ct.int16.bin")
        expect(ctRes.status).toBe(200)
        expect((await ctRes.arrayBuffer()).byteLength).toBe(ctRaw.byteLength)

        const maskRes = await runtime.app.request("/v1/m0-probe/masks/1")
        expect(maskRes.status).toBe(200)
        expect((await maskRes.arrayBuffer()).byteLength).toBe(32)

        const vertRes = await runtime.app.request(
          "/v1/m0-probe/surfaces/1/vertices.f32.bin",
        )
        expect(vertRes.status).toBe(200)
        expect((await vertRes.arrayBuffer()).byteLength).toBe(36)

        // Reject invalid filename / traversal attempt
        const badFileRes = await runtime.app.request(
          "/v1/m0-probe/surfaces/1/..%2Fct.int16.bin",
        )
        expect(badFileRes.status).toBe(400)
      } finally {
        await runtime.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

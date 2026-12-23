// Run with CHROME_PATH and the unpacked @ohif/app@3.14.0 dist directory.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { importCtFiles } from "../packages/imaging/dist/dicom-import.js"
const { DicomDict, DicomMetaDictionary } = createRequire(
  new URL("../packages/imaging/package.json", import.meta.url),
)("dcmjs").data
function synthetic(z) {
  const SOPClassUID = "1.2.840.10008.5.1.4.1.1.2"
  const SOPInstanceUID = "2.25.1002." + (z + 1)
  const dict = new DicomDict(
    DicomMetaDictionary.denaturalizeDataset({
      FileMetaInformationVersion: new Uint8Array([0, 1]).buffer,
      ImplementationClassUID: "2.25.90000",
      MediaStorageSOPClassUID: SOPClassUID,
      MediaStorageSOPInstanceUID: SOPInstanceUID,
      TransferSyntaxUID: "1.2.840.10008.1.2.1",
    }),
  )
  const pixels = Int16Array.from({ length: 3072 }, (_, i) =>
    Math.hypot((i % 64) - 26, Math.floor(i / 64) - 21, (z - 12) * 1.4) < 13 ? 1750 : 120,
  )
  dict.dict = DicomMetaDictionary.denaturalizeDataset({
    SOPClassUID,
    SOPInstanceUID,
    PatientID: "SYNTHETIC",
    SeriesInstanceUID: "2.25.1001",
    StudyInstanceUID: "2.25.9",
    FrameOfReferenceUID: "2.25.1000",
    StudyDate: "20260101",
    BitsAllocated: 16,
    BitsStored: 16,
    HighBit: 15,
    Rows: 48,
    Columns: 64,
    ImageOrientationPatient: [1, 0, 0, 0, 1, 0],
    ImagePositionPatient: [-10, -10, z * 1.25],
    PixelSpacing: [0.7, 0.8],
    SliceThickness: 1.25,
    InstanceNumber: z + 1,
    SeriesNumber: 1,
    Modality: "CT",
    SeriesDescription: "Synthetic CT",
    PhotometricInterpretation: "MONOCHROME2",
    SamplesPerPixel: 1,
    RescaleSlope: 1,
    RescaleIntercept: -1024,
    PixelRepresentation: 1,
    WindowWidth: 2000,
    WindowCenter: 0,
    PixelData: [pixels.buffer],
    _vrMap: { PixelData: "OW" },
  })
  return { name: "slice" + z + ".dcm", mimeType: "application/dicom", buffer: Buffer.from(dict.write()) }
}
const files = Array.from({ length: 25 }, (_, i) => synthetic((i * 3) % 25))
const stack = await importCtFiles(
  files.map((f) => new File([f.buffer], f.name)),
  new AbortController().signal,
)
console.log("SDK", stack.dimensions, stack.spacing)
import { chromium } from "playwright-core"
import { resolve, extname, sep } from "node:path"
import { readFile } from "node:fs/promises"

assert.deepEqual(stack.dimensions, [64, 48, 25])
assert.deepEqual(stack.spacing, [0.8, 0.7, 1.25])
const root = resolve(process.argv[2])
const origin = "http://127.0.0.1:43990"
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH })
try {
  const page = await browser.newPage({ serviceWorkers: "block" })
  const mime = {
    ".js": "text/javascript",
    ".css": "text/css",
    ".wasm": "application/wasm",
    ".json": "application/json",
    ".html": "text/html",
    ".svg": "image/svg+xml",
  }
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === "/host")
      return route.fulfill({
        contentType: "text/html",
        body: '<iframe src="/localbasic" width="1160" height="700"></iframe>',
      })
    const name =
      url.pathname === "/localbasic" || url.pathname.startsWith("/viewer") ? "/index.html" : url.pathname
    const path = resolve(root, "." + name)
    if (!path.startsWith(root + sep)) return route.abort()
    try {
      let body = await readFile(path)
      if (name === "/app-config.js")
        body =
          body.toString() +
          `
        window.config.dataSources = [{ namespace:'@ohif/extension-default.dataSourcesModule.dicomlocal',sourceName:'dicomlocal', configuration:{} }]
        window.config.defaultDataSourceName='dicomlocal'
        window.config.showStudyList=false
        window.config.showWarningMessageForCrossOrigin=false`
      await route.fulfill({ body, contentType: mime[extname(path)] ?? "application/octet-stream" })
    } catch {
      await route.fulfill({ status: 404 })
    }
  })
  const errors = []
  page.on("pageerror", (error) => errors.push(error.name))
  await page.goto(origin + "/host")
  const frame = page.frameLocator("iframe")
  const start = performance.now()
  await frame.locator("input[type=file]").first().setInputFiles(files)
  await frame.getByText("I:25 (1/25)", { exact: true }).first().waitFor({ timeout: 15000 })
  const canvas = frame.locator("canvas").first()
  await canvas.waitFor()
  const firstFrameMs = Math.round(performance.now() - start)
  await canvas.hover()
  await page.mouse.wheel(0, 120)
  await frame.getByText("I:24 (2/25)", { exact: true }).first().waitFor({ timeout: 5000 })
  await frame.locator('[data-cy="Length-btn"]').click({ timeout: 4000 })
  const box = await canvas.boundingBox()
  assert.ok(box)
  await page.mouse.move(box.x + box.width * 0.42, box.y + box.height * 0.5)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * 0.5, {steps: 6})
  await page.mouse.up()
  const length = frame.getByText(/^\d+(?:\.\d+)? mm$/).first()
  await length.waitFor({ timeout: 5000 })
  // The image is fitted to the viewport, so compare against the physical field of view.
  const [nx, ny] = stack.dimensions
  const [dx, dy] = stack.spacing
  const mmPerCssPixel = Math.max(nx * dx / box.width, ny * dy / box.height)
  const expectedMm = 0.16 * box.width * mmPerCssPixel
  let measuredMm = 0
  for (let i = 0; i < 20; i++) {
    const current = Number.parseFloat(await length.textContent())
    if (current === measuredMm && Math.abs(current - expectedMm) <= 2 * mmPerCssPixel + 0.01) break
    measuredMm = current
    await page.waitForTimeout(100)
  }
  console.log({expectedMm, measuredMm})
  assert.ok(Math.abs(measuredMm - expectedMm) <= 2 * mmPerCssPixel + 0.01)
  assert.deepEqual(errors, [])
  console.log({ firstFrameMs, instances: 25, sliceAfterScroll: 2, measuredMm })
} finally {
  await browser.close()
}

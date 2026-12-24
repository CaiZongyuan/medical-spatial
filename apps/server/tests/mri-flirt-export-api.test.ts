import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  createFslBetExternalCliHandler,
  resolveFslBetSpawnSpec,
  validateExternalNiftiBinaryMask,
  windowsPathToWslPath,
} from "../src/ai-providers/index.js"
import { ensureWorkspaceService } from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

type Mat4 = [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
]

function mat4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0)
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      let s = 0
      for (let k = 0; k < 4; k += 1) {
        s += a[r * 4 + k]! * b[k * 4 + c]!
      }
      out[r * 4 + c] = s
    }
  }
  return out as Mat4
}

function mat4Vec3(m: Mat4, v: [number, number, number]): [number, number, number] {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2] + m[3],
    m[4] * v[0] + m[5] * v[1] + m[6] * v[2] + m[7],
    m[8] * v[0] + m[9] * v[1] + m[10] * v[2] + m[11],
  ]
}

function mat4InvRigidOrAffine(m: Mat4): Mat4 {
  const a00 = m[0], a01 = m[1], a02 = m[2]
  const a10 = m[4], a11 = m[5], a12 = m[6]
  const a20 = m[8], a21 = m[9], a22 = m[10]
  const det =
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20)
  const invDet = 1 / det
  const i00 = (a11 * a22 - a12 * a21) * invDet
  const i01 = (a02 * a21 - a01 * a22) * invDet
  const i02 = (a01 * a12 - a02 * a11) * invDet
  const i10 = (a12 * a20 - a10 * a22) * invDet
  const i11 = (a00 * a22 - a02 * a20) * invDet
  const i12 = (a02 * a10 - a00 * a12) * invDet
  const i20 = (a10 * a21 - a11 * a20) * invDet
  const i21 = (a01 * a20 - a00 * a21) * invDet
  const i22 = (a00 * a11 - a01 * a10) * invDet
  const tx = -(i00 * m[3] + i01 * m[7] + i02 * m[11])
  const ty = -(i10 * m[3] + i11 * m[7] + i12 * m[11])
  const tz = -(i20 * m[3] + i21 * m[7] + i22 * m[11])
  return [
    i00, i01, i02, tx,
    i10, i11, i12, ty,
    i20, i21, i22, tz,
    0, 0, 0, 1,
  ]
}

function lpsToRas(mLps: Mat4): Mat4 {
  return [
    -mLps[0], -mLps[1], -mLps[2], -mLps[3],
    -mLps[4], -mLps[5], -mLps[6], -mLps[7],
    mLps[8], mLps[9], mLps[10], mLps[11],
    0, 0, 0, 1,
  ]
}

function makeObliqueLpsAffine(opts: {
  handedness: "radiological" | "neurological"
  spacing: [number, number, number]
  rotZDeg: number
  rotYDeg: number
  originLps: [number, number, number]
}): Mat4 {
  const rz = (opts.rotZDeg * Math.PI) / 180
  const ry = (opts.rotYDeg * Math.PI) / 180
  const cz = Math.cos(rz), sz = Math.sin(rz)
  const cy = Math.cos(ry), sy = Math.sin(ry)
  const Rz: Mat4 = [
    cz, -sz, 0, 0,
    sz, cz, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]
  const Ry: Mat4 = [
    cy, 0, sy, 0,
    0, 1, 0, 0,
    -sy, 0, cy, 0,
    0, 0, 0, 1,
  ]
  const signX = opts.handedness === "radiological" ? -1 : 1
  const S: Mat4 = [
    signX * opts.spacing[0], 0, 0, 0,
    0, opts.spacing[1], 0, 0,
    0, 0, opts.spacing[2], 0,
    0, 0, 0, 1,
  ]
  const lin = mat4Mul(mat4Mul(Rz, Ry), S)
  lin[3] = opts.originLps[0]
  lin[7] = opts.originLps[1]
  lin[11] = opts.originLps[2]
  return lin
}

/**
 * Minimal pure-TS NIfTI-1 (.nii.gz) builder for test fixtures (supports 3D float32/int16 and 4D test headers).
 */
function buildNifti1Gz(opts: {
  dimsXYZ: [number, number, number]
  affineLps: Mat4
  voxels: Float32Array | Int16Array
  calMin?: number
  calMax?: number
  dim4Length?: number
  trSec?: number
}): Buffer {
  const [nx, ny, nz] = opts.dimsXYZ
  const isFloat = opts.voxels instanceof Float32Array
  const hdr = Buffer.alloc(352, 0)
  hdr.writeInt32LE(348, 0)
  hdr.writeInt16LE(opts.dim4Length && opts.dim4Length > 1 ? 4 : 3, 40)
  hdr.writeInt16LE(nx, 42)
  hdr.writeInt16LE(ny, 44)
  hdr.writeInt16LE(nz, 46)
  hdr.writeInt16LE(opts.dim4Length && opts.dim4Length > 1 ? opts.dim4Length : 1, 48)
  hdr.writeInt16LE(isFloat ? 16 : 4, 70)
  hdr.writeInt16LE(isFloat ? 32 : 16, 72)

  const ras = lpsToRas(opts.affineLps)
  const sx = Math.hypot(ras[0], ras[4], ras[8])
  const sy = Math.hypot(ras[1], ras[5], ras[9])
  const sz = Math.hypot(ras[2], ras[6], ras[10])
  hdr.writeFloatLE(1.0, 76)
  hdr.writeFloatLE(sx, 80)
  hdr.writeFloatLE(sy, 84)
  hdr.writeFloatLE(sz, 88)
  if (opts.trSec !== undefined) {
    hdr.writeFloatLE(opts.trSec, 92)
  }
  hdr.writeFloatLE(352.0, 108)
  hdr.writeFloatLE(1.0, 112)
  hdr.writeFloatLE(0.0, 116)
  // xyzt_units: spatial=mm(2), temporal=sec(8) if 4D
  hdr.writeUInt8(opts.trSec !== undefined ? 2 | 8 : 2, 123)
  hdr.writeFloatLE(opts.calMax ?? 0.0, 124)
  hdr.writeFloatLE(opts.calMin ?? 0.0, 128)
  // sform only (code 1) to avoid float32 quaternion rounding drift in test helper
  hdr.writeInt16LE(0, 252)
  hdr.writeInt16LE(1, 254)
  for (let i = 0; i < 4; i += 1) {
    hdr.writeFloatLE(ras[i]!, 280 + i * 4)
    hdr.writeFloatLE(ras[4 + i]!, 296 + i * 4)
    hdr.writeFloatLE(ras[8 + i]!, 312 + i * 4)
  }
  hdr.write("n+1\0", 344, 4, "ascii")

  const voxelBuf = Buffer.from(
    opts.voxels.buffer,
    opts.voxels.byteOffset,
    opts.voxels.byteLength,
  )
  return gzipSync(Buffer.concat([hdr, voxelBuf]))
}

/**
 * Deterministic Node.js stub mimicking FSL `bet <in.nii.gz> <out_prefix> -m -n -f <val>`.
 * Reads the input NIfTI-1 (.nii.gz), thresholds voxels > 100 into a binary uint8 mask,
 * copies the exact input header (or shifts origin by `shiftOriginMm` for mismatch tests),
 * and writes `<out_prefix>_mask.nii.gz`.
 */
function writeStubBetScript(dir: string, options?: { shiftOriginMm?: number }): string {
  const scriptPath = join(dir, options?.shiftOriginMm ? "stub_bet_mismatch.mjs" : "stub_bet.mjs")
  const shiftMm = options?.shiftOriginMm ?? 0
  const source = `
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";

const [inputPath, outputPrefix] = process.argv.slice(2);
const rawIn = readFileSync(inputPath);
const buf = rawIn[0] === 0x1f && rawIn[1] === 0x8b ? gunzipSync(rawIn) : rawIn;
const nx = buf.readInt16LE(42);
const ny = buf.readInt16LE(44);
const nz = buf.readInt16LE(46);
const dtCode = buf.readInt16LE(70);
const voxOffset = Math.trunc(buf.readFloatLE(108));
const total = nx * ny * nz;

const outHdr = Buffer.from(buf.subarray(0, 352));
outHdr.writeInt16LE(2, 70);   // uint8
outHdr.writeInt16LE(8, 72);   // bitpix = 8
outHdr.writeFloatLE(352, 108);
outHdr.writeFloatLE(1.0, 112); // scl_slope
outHdr.writeFloatLE(0.0, 116); // scl_inter
if (${shiftMm} !== 0) {
  // Corrupt origin by shifting srow_x[3] and qoffset_x to simulate a spatially mismatched external mask
  outHdr.writeFloatLE(outHdr.readFloatLE(292) + ${shiftMm}, 292);
  if (outHdr.readInt16LE(252) > 0) {
    outHdr.writeFloatLE(outHdr.readFloatLE(268) + ${shiftMm}, 268);
  }
}

const mask = Buffer.alloc(total, 0);
for (let i = 0; i < total; i += 1) {
  let v = 0;
  if (dtCode === 16) v = buf.readFloatLE(voxOffset + i * 4);
  else if (dtCode === 4) v = buf.readInt16LE(voxOffset + i * 2);
  else if (dtCode === 2) v = buf.readUInt8(voxOffset + i);
  if (v > 100) mask[i] = 1;
}

writeFileSync(outputPrefix + "_mask.nii.gz", gzipSync(Buffer.concat([outHdr, mask])));
`
  writeFileSync(scriptPath, source, "utf8")
  return scriptPath
}

function buildFslScaledVoxelMatrix(mLps: Mat4, dimsXYZ: [number, number, number]): Mat4 {
  const mRas = lpsToRas(mLps)
  const sx = Math.hypot(mRas[0], mRas[4], mRas[8])
  const sy = Math.hypot(mRas[1], mRas[5], mRas[9])
  const sz = Math.hypot(mRas[2], mRas[6], mRas[10])
  const det =
    mRas[0] * (mRas[5] * mRas[10] - mRas[6] * mRas[9]) -
    mRas[1] * (mRas[4] * mRas[10] - mRas[6] * mRas[8]) +
    mRas[2] * (mRas[4] * mRas[9] - mRas[5] * mRas[8])
  if (det < 0) {
    return [
      sx, 0, 0, 0,
      0, sy, 0, 0,
      0, 0, sz, 0,
      0, 0, 0, 1,
    ]
  }
  return [
    -sx, 0, 0, (dimsXYZ[0] - 1) * sx,
    0, sy, 0, 0,
    0, 0, sz, 0,
    0, 0, 0, 1,
  ]
}

describe("Ticket D4 — MRI 4-Stage Blueprint (Non-HU, export.volumeNifti, External FSL BET, Mixed-Handedness FLIRT)", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function startD4Service(options?: {
    betScriptPath?: string
  }) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms-d4-ws-"))
    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-d4-mri",
      hostName: "d4-test-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      caseRoots: [],
      ...(options?.betScriptPath
        ? {
            aiRuntimeOptions: {
              externalCliProviderOptions: {
                tools: {
                  fsl_bet: createFslBetExternalCliHandler({
                    runtime: "native",
                    executable: process.execPath,
                    prefixArgs: [options.betScriptPath],
                    fractionalIntensity: 0.45,
                    timeoutMs: 30_000,
                  }),
                },
              },
            },
          }
        : {}),
      initialCredentials: [
        {
          principal: {
            actorId: "mri-researcher",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-d4-mri"],
            allowedProjects: ["proj-mri"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
      ],
    })

    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service.")
    }

    cleanups.push(async () => {
      await svc.stop()
      rmSync(wsDir, { recursive: true, force: true })
    })

    const token = svc.issuedCredentials[0]!.token
    const sdk = createClient({
      baseUrl: svc.baseUrl,
      token,
      workspaceId: "ws-d4-mri",
      projectId: "proj-mri",
    })
    await sdk.projects.create({
      projectId: "proj-mri",
      name: "D4 MRI Project",
      idempotencyKey: "d4-proj-create",
    })
    const project = sdk.projects.open("proj-mri", { workspaceId: "ws-d4-mri" })
    return { svc, sdk, project, token, wsDir }
  }

  async function uploadAndImportNiftiVolume(
    sdk: ReturnType<typeof createClient>,
    project: ReturnType<ReturnType<typeof createClient>["projects"]["open"]>,
    fileName: string,
    bytes: Buffer,
    opts: { name: string; modality?: string; intensityUnit?: string; key: string },
  ) {
    const session = await sdk.uploads.createSession({
      workspaceId: "ws-d4-mri",
      projectId: "proj-mri",
    })
    await sdk.uploads.uploadFile(session.uploadSessionId, {
      workspaceId: "ws-d4-mri",
      projectId: "proj-mri",
      fileName,
      data: bytes,
      mediaType: "application/gzip",
    })
    return project.nifti.importVolume({
      source: {
        kind: "upload",
        uploadId: session.uploadSessionId,
        fileName,
      },
      name: opts.name,
      modality: opts.modality,
      intensityUnit: opts.intensityUnit,
      idempotencyKey: opts.key,
    })
  }

  it("Stage 1 & 4: imports oblique non-HU T1 MRI, observes non-HU slice/sample, exports lossless NIfTI via SDK & CLI with <=1e-4mm roundtrip, and rejects 4D fMRI fail-closed", async () => {
    const { svc, sdk, project, token } = await startD4Service()
    const dims: [number, number, number] = [12, 12, 8]
    const affineLps = makeObliqueLpsAffine({
      handedness: "radiological",
      spacing: [1.0, 1.1, 1.8],
      rotZDeg: 8,
      rotYDeg: -6,
      originLps: [-24.0, -30.0, 10.0],
    })
    const voxels = new Float32Array(dims[0] * dims[1] * dims[2])
    for (let z = 1; z < 7; z += 1) {
      for (let y = 2; y < 10; y += 1) {
        for (let x = 2; x < 10; x += 1) {
          voxels[x + dims[0] * (y + dims[1] * z)] = 200 + x * 25 + y * 15 + z * 10
        }
      }
    }
    voxels[6 + dims[0] * (6 + dims[1] * 4)] = 8500 // outlier rejected by robust 2-98%

    const niiGz = buildNifti1Gz({ dimsXYZ: dims, affineLps, voxels })
    const imported = await uploadAndImportNiftiVolume(sdk, project, "t1_mri.nii.gz", niiGz, {
      name: "T1 Structural MRI",
      modality: "MR",
      intensityUnit: "signal",
      key: "d4-import-t1",
    })

    expect(imported.output.modality).toBe("MR")
    expect(imported.output.intensityUnit).toBe("signal")
    expect(imported.output.displayWindow?.source).toBe("robust_center50_p2_p98")
    expect(imported.output.displayWindow?.robustMax).toBeLessThan(1200)
    expect(imported.output.calibration.hasObliqueOrientation).toBe(true)
    expect(imported.output.calibration.isSheared).toBe(false)
    expect(containsLocalFilesystemPath(JSON.stringify(imported.output))).toBe(false)

    // Non-HU observation: image.slice auto-applies displayWindow; image.sample sets hu=null
    const sliceRes = await project.observations.slice({
      volume: imported.volume,
      plane: "axial",
      sliceIndex: 4,
    })
    expect(sliceRes.modality).toBe("MR")
    expect(sliceRes.intensityUnit).toBe("signal")
    expect(sliceRes.windowSource).toBe("robust_center50_p2_p98")

    const sampleRes = await project.observations.sample({
      volume: imported.volume,
      voxelsIjk: [[5, 5, 4]],
    })
    expect(sampleRes.modality).toBe("MR")
    expect(sampleRes.intensityUnit).toBe("signal")
    expect(sampleRes.samples[0]!.calibratedValue).toBeCloseTo(200 + 5 * 25 + 5 * 15 + 4 * 10, 3)
    expect(sampleRes.samples[0]!.intensityUnit).toBe("signal")
    expect(sampleRes.samples[0]!.hu).toBeNull()

    // Lossless export.volumeNifti via TS SDK
    const expHandle = await project.exports.volumeNifti({
      volume: imported.volume,
      compression: "gzip",
      niftiVersion: "nifti-1",
      idempotencyKey: "d4-exp-vol-1",
    })
    const expResult = await expHandle.waitForResult()
    expect(expResult.output.format).toBe("nifti-volume-v1")
    expect(containsLocalFilesystemPath(JSON.stringify(expResult.output))).toBe(false)

    const primaryFile = expResult.output.files.find((f) => f.role === "nifti-volume")!
    expect(primaryFile).toBeDefined()
    const downloaded = await project.assets.read(primaryFile.asset.assetId)
    expect(createHash("sha256").update(downloaded.bytes).digest("hex")).toBe(
      primaryFile.asset.sha256,
    )

    // Re-import exported NIfTI & verify <= 1e-4 mm affine + exact voxel parity
    const reimported = await uploadAndImportNiftiVolume(
      sdk,
      project,
      "t1_roundtrip.nii.gz",
      Buffer.from(downloaded.bytes),
      { name: "T1 Roundtrip", modality: "MR", intensityUnit: "signal", key: "d4-reimport-t1" },
    )
    for (let i = 0; i < 16; i += 1) {
      expect(
        Math.abs(reimported.regularGrid.voxelToWorld[i]! - imported.regularGrid.voxelToWorld[i]!),
      ).toBeLessThanOrEqual(1e-4)
    }
    const origArr = await project.assets.read(imported.arrayAssetRef.assetId)
    const rtArr = await project.assets.read(reimported.arrayAssetRef.assetId)
    expect(Buffer.compare(Buffer.from(origArr.bytes), Buffer.from(rtArr.bytes))).toBe(0)

    // export.inspect succeeds cleanly
    const inspectedExp = await project.exports.inspect(expResult.output.exportId)
    expect(inspectedExp.format).toBe("nifti-volume-v1")
    expect(inspectedExp.sourceSegmentation).toBeNull()

    // CLI medical export volume-nifti --out downloads SHA-256-verified file & leaks zero paths
    const cliTmpDir = mkdtempSync(join(tmpdir(), "ms-d4-cli-exp-"))
    cleanups.push(() => rmSync(cliTmpDir, { recursive: true, force: true }))
    const cliOutPath = join(cliTmpDir, "t1_cli_export.nii.gz")
    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      [
        CLI_DIST_PATH,
        "export",
        "volume-nifti",
        "--url",
        svc.baseUrl,
        "--token",
        token,
        "--workspace",
        "ws-d4-mri",
        "--project",
        "proj-mri",
        "--volume",
        `${imported.volume.id}@${imported.volume.revision}`,
        "--gzip",
        "--out",
        cliOutPath,
        "--idempotency-key",
        "d4-cli-exp-vol",
        "--json",
      ],
    )
    expect(containsLocalFilesystemPath(cliOut)).toBe(false)
    const parsedCli = JSON.parse(cliOut)
    expect(parsedCli.ok).toBe(true)
    expect(parsedCli.operationId).toBe("export.volumeNifti")
    expect(existsSync(cliOutPath)).toBe(true)
    const cliDiskSha = createHash("sha256").update(readFileSync(cliOutPath)).digest("hex")
    expect(cliDiskSha).toBe(parsedCli.downloadedFiles[0].sha256)

    // CLI non-JSON text output prints actual niftiVersion & compression (never undefined)
    const { stdout: cliTextOut } = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "export",
      "volume-nifti",
      "--url",
      svc.baseUrl,
      "--token",
      token,
      "--workspace",
      "ws-d4-mri",
      "--project",
      "proj-mri",
      "--volume",
      `${imported.volume.id}@${imported.volume.revision}`,
      "--gzip",
      "--idempotency-key",
      "d4-cli-exp-vol-text",
    ])
    expect(cliTextOut).toContain("nifti-1")
    expect(cliTextOut).toContain("compression=gzip")
    expect(cliTextOut).not.toContain("undefined")

    // CLI rejects conflicting --gzip and --no-gzip flags fail-closed
    await expect(
      execFileAsync(process.execPath, [
        CLI_DIST_PATH,
        "export",
        "volume-nifti",
        "--url",
        svc.baseUrl,
        "--token",
        token,
        "--workspace",
        "ws-d4-mri",
        "--project",
        "proj-mri",
        "--volume",
        `${imported.volume.id}@${imported.volume.revision}`,
        "--gzip",
        "--no-gzip",
        "--json",
      ]),
    ).rejects.toMatchObject({ code: expect.any(Number) })

    // Stage 4: 4D fMRI NIfTI fails closed with structured temporal metadata
    const fmri4d = buildNifti1Gz({
      dimsXYZ: [4, 4, 4],
      affineLps: makeObliqueLpsAffine({
        handedness: "radiological",
        spacing: [2, 2, 2],
        rotZDeg: 0,
        rotYDeg: 0,
        originLps: [0, 0, 0],
      }),
      voxels: new Int16Array(4 * 4 * 4),
      dim4Length: 60,
      trSec: 1.5,
    })
    const up4d = await sdk.uploads.createSession({
      workspaceId: "ws-d4-mri",
      projectId: "proj-mri",
    })
    await sdk.uploads.uploadFile(up4d.uploadSessionId, {
      workspaceId: "ws-d4-mri",
      projectId: "proj-mri",
      fileName: "fmri4d.nii.gz",
      data: fmri4d,
      mediaType: "application/gzip",
    })
    const inspected4d = await project.nifti.inspectHeader({
      source: { kind: "upload", uploadId: up4d.uploadSessionId, fileName: "fmri4d.nii.gz" },
    })
    expect(inspected4d.valid).toBe(false)
    expect(inspected4d.diagnostic?.code).toBe("UNSUPPORTED_FORMAT")
    const diagDetails = inspected4d.diagnostic?.details as
      | Record<string, unknown>
      | undefined
    expect(diagDetails?.reason).toBe("NIFTI_4D_TEMPORAL_NOT_YET_ENABLED")
    expect(diagDetails?.temporalLength).toBe(60)
    expect(Number(diagDetails?.trSeconds)).toBeCloseTo(1.5, 4)
  })

  it("Stage 2 & 4 Seam: runs license-isolated ExternalCliAiProviderAdapter FSL BET stub into unapproved candidate, blocks mismatched mask with SPATIAL_MISMATCH, and preserves InteractivePromptAiProviderAdapter seam", async () => {
    // 2a. Verify default unconfigured service exposes fsl_bet as non-bundled / non-commercial + interactive-prompt seam intact
    const defaultSvc = await startD4Service()
    const defaultModels = await defaultSvc.sdk.ai.listModels()
    const fslEntry = defaultModels.models.find((m) => m.id === "fsl_bet")
    expect(fslEntry).toBeDefined()
    expect(fslEntry?.providerId).toBe("external-cli")
    expect(fslEntry?.nonCommercial).toBe(true)
    expect(fslEntry?.weightsReady).toBe(false)
    expect(
      defaultModels.providers.some((p) => p.id === "interactive-prompt"),
    ).toBe(true)
    expect(containsLocalFilesystemPath(JSON.stringify(defaultModels))).toBe(false)

    // 2b. Configured external FSL BET stub -> produces unapproved candidate via algorithm.submitResult
    const stubDir = mkdtempSync(join(tmpdir(), "ms-d4-bet-stub-"))
    cleanups.push(() => rmSync(stubDir, { recursive: true, force: true }))
    const goodBetStub = writeStubBetScript(stubDir)

    const { sdk, project } = await startD4Service({ betScriptPath: goodBetStub })
    const dims: [number, number, number] = [10, 10, 6]
    const affineLps = makeObliqueLpsAffine({
      handedness: "neurological",
      spacing: [1.0, 1.0, 2.0],
      rotZDeg: 5,
      rotYDeg: 0,
      originLps: [-10, -10, -5],
    })
    const voxels = new Float32Array(dims[0] * dims[1] * dims[2])
    let expectedBrainVoxels = 0
    for (let z = 1; z <= 4; z += 1) {
      for (let y = 2; y <= 7; y += 1) {
        for (let x = 2; x <= 7; x += 1) {
          voxels[x + dims[0] * (y + dims[1] * z)] = 350.0
          expectedBrainVoxels += 1
        }
      }
    }
    const niiGz = buildNifti1Gz({ dimsXYZ: dims, affineLps, voxels })
    const mri = await uploadAndImportNiftiVolume(sdk, project, "brain_t1.nii.gz", niiGz, {
      name: "Brain T1",
      modality: "MR",
      intensityUnit: "signal",
      key: "d4-bet-mri",
    })

    const listedConfigured = await sdk.ai.listModels()
    const configuredFsl = listedConfigured.models.find((m) => m.id === "fsl_bet")
    expect(configuredFsl?.weightsReady).toBe(true)

    // Omitting `backend` for modelId="fsl_bet" MUST auto-route to "external-cli" (not config.backend)
    const runHandle = await sdk.ai.runSegmentation({
      volume: mri.volume,
      modelId: "fsl_bet",
      idempotencyKey: "d4-bet-run-1",
    })
    const betRes = await runHandle.waitForResult()
    expect(betRes.status).toBe("succeeded")
    expect(betRes.output.providerId).toBe("external-cli")
    expect(betRes.output.predictionStatus).toBe("ok")
    expect(betRes.output.segments[0]?.voxelCount).toBe(expectedBrainVoxels)
    expect(containsLocalFilesystemPath(JSON.stringify(betRes.output))).toBe(false)

    // Explicit incompatible backend for external-cli model fails closed with INVALID_ARGUMENT
    const mismatchBackendHandle = await sdk.ai.runSegmentation({
      volume: mri.volume,
      modelId: "fsl_bet",
      backend: "totalsegmentator",
      idempotencyKey: "d4-bet-wrong-backend",
    })
    await expect(mismatchBackendHandle.waitForResult()).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    })

    // Verify submitted candidate provenance explicitly records non-bundled external FSL provenance
    const inspectedAlg = await project.algorithm.inspectResult(betRes.output.segmentation)
    expect(inspectedAlg.externalAlgorithmProvenance.callerDeclared.algorithmName).toContain("fsl")
    expect(inspectedAlg.externalAlgorithmProvenance.callerDeclared.parameters.bundled).toBe(false)
    expect(inspectedAlg.approvedHead).toBeNull()
    expect(containsLocalFilesystemPath(JSON.stringify(inspectedAlg))).toBe(false)

    // 2c. Spatially mismatched external BET mask MUST fail closed with SPATIAL_MISMATCH (never silently resampled!)
    const badBetStub = writeStubBetScript(stubDir, { shiftOriginMm: 5.0 })
    const badSvc = await startD4Service({ betScriptPath: badBetStub })
    const mriBad = await uploadAndImportNiftiVolume(
      badSvc.sdk,
      badSvc.project,
      "brain_t1_bad.nii.gz",
      niiGz,
      { name: "Brain T1 Bad", modality: "MR", intensityUnit: "signal", key: "d4-bet-mri-bad" },
    )
    const badHandle = await badSvc.sdk.ai.runSegmentation({
      volume: mriBad.volume,
      modelId: "fsl_bet",
      backend: "external-cli",
      idempotencyKey: "d4-bet-run-bad",
    })
    await expect(badHandle.waitForResult()).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
    })
  })

  it("Stage 3: spatial.importFlirtRegistration handles mixed-handedness oblique T2->T1 (neuro->rad), plugs directly into spatial.transformPoint & spatial.resample, and works via CLI", async () => {
    const { svc, sdk, project, token } = await startD4Service()

    const dimsFixed: [number, number, number] = [16, 16, 12]
    const dimsMoving: [number, number, number] = [14, 16, 10]
    const mFixedLps = makeObliqueLpsAffine({
      handedness: "radiological",
      spacing: [1.0, 1.0, 1.5],
      rotZDeg: -6,
      rotYDeg: 4,
      originLps: [10.0, -20.0, -5.0],
    })
    const mMovingLps = makeObliqueLpsAffine({
      handedness: "neurological",
      spacing: [1.1, 0.95, 1.8],
      rotZDeg: 9,
      rotYDeg: -7,
      originLps: [-8.0, -18.0, -4.0],
    })

    // True patient-LPS moving -> fixed rigid transform (zero L-R mirroring)
    const tTrueLps = makeObliqueLpsAffine({
      handedness: "neurological", // signX = +1 => pure positive-det rotation!
      spacing: [1.0, 1.0, 1.0],
      rotZDeg: 6,
      rotYDeg: -4,
      originLps: [1.5, -1.25, 1.25],
    })

    // Plant a bright anatomical landmark bead in moving T2 at interior voxel (7, 8, 4)
    const movingVoxels = new Float32Array(dimsMoving[0] * dimsMoving[1] * dimsMoving[2])
    movingVoxels.fill(10.0)
    const landmarkIjkMoving: [number, number, number] = [7, 8, 4]
    for (let dz = -1; dz <= 1; dz += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const dist = Math.hypot(dx, dy, dz)
          const idx =
            landmarkIjkMoving[0] +
            dx +
            dimsMoving[0] * (landmarkIjkMoving[1] + dy + dimsMoving[1] * (landmarkIjkMoving[2] + dz))
          movingVoxels[idx] = dist === 0 ? 900.0 : 500.0
        }
      }
    }
    const fixedVoxels = new Float32Array(dimsFixed[0] * dimsFixed[1] * dimsFixed[2]).fill(50.0)

    const fixedVol = await uploadAndImportNiftiVolume(
      sdk,
      project,
      "t1_fixed_rad.nii.gz",
      buildNifti1Gz({ dimsXYZ: dimsFixed, affineLps: mFixedLps, voxels: fixedVoxels }),
      { name: "T1 Fixed Rad", modality: "MR", intensityUnit: "signal", key: "d4-flirt-fixed" },
    )
    const movingVol = await uploadAndImportNiftiVolume(
      sdk,
      project,
      "t2_moving_neuro.nii.gz",
      buildNifti1Gz({ dimsXYZ: dimsMoving, affineLps: mMovingLps, voxels: movingVoxels }),
      { name: "T2 Moving Neuro", modality: "MR", intensityUnit: "signal", key: "d4-flirt-moving" },
    )

    // Ground-truth FLIRT matrix: F = S_dst @ inv(M_dst_lps) @ T_true_lps @ M_src_lps @ inv(S_src)
    const sSrc = buildFslScaledVoxelMatrix(mMovingLps, dimsMoving)
    const sDst = buildFslScaledVoxelMatrix(mFixedLps, dimsFixed)
    const F = mat4Mul(
      mat4Mul(mat4Mul(sDst, mat4InvRigidOrAffine(mFixedLps)), tTrueLps),
      mat4Mul(mMovingLps, mat4InvRigidOrAffine(sSrc)),
    )
    const flirtText = [0, 1, 2, 3]
      .map((r) => [0, 1, 2, 3].map((c) => F[r * 4 + c]!.toFixed(12)).join("  "))
      .join("\n")

    // 1. Import FLIRT via TS SDK
    const reg = await project.spatial.importFlirtRegistration({
      fixedVolume: fixedVol.volume,
      movingVolume: movingVol.volume,
      flirtMatrixText: flirtText,
      transformType: "rigid",
      name: "T2-to-T1 FLIRT",
      idempotencyKey: "d4-flirt-import-sdk",
    })
    expect(reg.movingHandedness).toBe("neurological")
    expect(reg.fixedHandedness).toBe("radiological")
    expect(reg.xAxisFlipAppliedMoving).toBe(true)
    expect(reg.xAxisFlipAppliedFixed).toBe(false)
    expect(reg.determinantMovingToFixed).toBeGreaterThan(0)
    expect(reg.matrixInverseMaxError).toBeLessThanOrEqual(1e-6)
    expect(reg.inverseRoundTripMaxErrorMm).toBeLessThanOrEqual(1e-6)
    expect(containsLocalFilesystemPath(JSON.stringify(reg))).toBe(false)

    // 2. Plug directly into D3 spatial.transformPoint({ registration }) -> <= 1e-3 mm error!
    const landmarkMovingLps = mat4Vec3(mMovingLps, landmarkIjkMoving)
    const expectedFixedLps = mat4Vec3(tTrueLps, landmarkMovingLps)

    const transformed = await project.spatial.transformPoint({
      sourceArtifact: movingVol.volume,
      targetArtifact: fixedVol.volume,
      registration: reg.registration,
      points: [landmarkMovingLps],
      direction: "source-to-target",
      verifyInverse: true,
    })
    const actualFixedLps = transformed.points[0]!.transformedPointLPS
    const landmarkErrMm = Math.hypot(
      actualFixedLps[0] - expectedFixedLps[0],
      actualFixedLps[1] - expectedFixedLps[1],
      actualFixedLps[2] - expectedFixedLps[2],
    )
    expect(landmarkErrMm).toBeLessThanOrEqual(1e-3)

    // 3. Plug directly into D3 spatial.resample({ source, targetGridArtifact, registration })!
    const resampleHandle = await project.spatial.resample({
      source: movingVol.volume,
      targetGridArtifact: fixedVol.volume,
      registration: reg.registration,
      interpolation: "linear",
      outsideValue: 0,
      idempotencyKey: "d4-flirt-resample",
    })
    const resampled = await resampleHandle.waitForResult()
    expect(resampled.output.targetGrid.dimensionsXYZ).toEqual(dimsFixed)

    // Sample resampled volume at expectedFixedLps -> should recover the bright T2 landmark bead!
    const sampledAfter = await project.observations.sample({
      volume: resampled.output.output,
      pointsLPS: [expectedFixedLps],
    })
    expect(sampledAfter.samples[0]!.inBounds).toBe(true)
    expect(sampledAfter.samples[0]!.calibratedValue).toBeGreaterThan(550)

    // 4. CLI `medical spatial import-flirt --matrix <local .mat file>` reads client-side with zero path leak
    const matDir = mkdtempSync(join(tmpdir(), "ms-d4-mat-"))
    cleanups.push(() => rmSync(matDir, { recursive: true, force: true }))
    const matPath = join(matDir, "t2_to_t1.mat")
    writeFileSync(matPath, flirtText, "utf8")

    const { stdout: flirtCliOut } = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "spatial",
      "import-flirt",
      "--url",
      svc.baseUrl,
      "--token",
      token,
      "--workspace",
      "ws-d4-mri",
      "--project",
      "proj-mri",
      "--fixed",
      `${fixedVol.volume.id}@${fixedVol.volume.revision}`,
      "--moving",
      `${movingVol.volume.id}@${movingVol.volume.revision}`,
      "--matrix",
      matPath,
      "--transform-type",
      "affine",
      "--idempotency-key",
      "d4-flirt-cli-1",
      "--json",
    ])
    expect(containsLocalFilesystemPath(flirtCliOut)).toBe(false)
    const parsedFlirtCli = JSON.parse(flirtCliOut)
    expect(parsedFlirtCli.ok).toBe(true)
    expect(parsedFlirtCli.operationId).toBe("spatial.importFlirtRegistration")
    expect(parsedFlirtCli.data.movingHandedness).toBe("neurological")
    expect(parsedFlirtCli.data.fixedHandedness).toBe("radiological")

    // 5. CLI single-line 16 whitespace-separated numbers also accepted (sent as flirtMatrix array)
    const singleLineFlirt = F.map((v) => v.toFixed(12)).join(" ")
    const { stdout: flirtInlineOut } = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "spatial",
      "import-flirt",
      "--url",
      svc.baseUrl,
      "--token",
      token,
      "--workspace",
      "ws-d4-mri",
      "--project",
      "proj-mri",
      "--fixed",
      `${fixedVol.volume.id}@${fixedVol.volume.revision}`,
      "--moving",
      `${movingVol.volume.id}@${movingVol.volume.revision}`,
      "--matrix",
      singleLineFlirt,
      "--transform-type",
      "affine",
      "--idempotency-key",
      "d4-flirt-cli-inline",
      "--json",
    ])
    const parsedInline = JSON.parse(flirtInlineOut)
    expect(parsedInline.ok).toBe(true)
    expect(parsedInline.data.movingHandedness).toBe("neurological")
    expect(parsedInline.data.fixedHandedness).toBe("radiological")
  })

  it("Stage 2 Security & Fail-Closed Hardening: WSL default args and NIfTI NaN / vox_offset / NIfTI-2 4D mask guards", () => {
    // 1. WSL runtime defaults to `wsl -- bet <wslInput> <wslOut> -m -n -f <val>`
    const wslSpec = resolveFslBetSpawnSpec(
      { runtime: "wsl", fractionalIntensity: 0.4 },
      "X:/tmp/ms-fsl/input.nii.gz",
      "X:/tmp/ms-fsl/bet_out",
    )
    expect(wslSpec.executable).toBe("wsl")
    expect(wslSpec.args.slice(0, 4)).toEqual([
      "--",
      "bet",
      "/mnt/x/tmp/ms-fsl/input.nii.gz",
      "/mnt/x/tmp/ms-fsl/bet_out",
    ])
    expect(wslSpec.args.slice(4)).toEqual(["-m", "-n", "-f", "0.4"])
    expect(windowsPathToWslPath("Z:/work/case/a.nii.gz")).toBe("/mnt/z/work/case/a.nii.gz")

    // 2. Fail-closed NIfTI mask validation guards
    const tmpDir = mkdtempSync(join(tmpdir(), "ms-d4-mask-guards-"))
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }))
    const expectedGrid = {
      schemaVersion: 1 as const,
      spatial: {
        schemaVersion: 1 as const,
        kind: "patient" as const,
        frameId: "frame-guard",
        coordinateSystem: "LPS" as const,
        unit: "mm" as const,
      },
      dimensionsXYZ: [4, 4, 2] as [number, number, number],
      voxelToWorld: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest" as const,
      dtype: "float32" as const,
    }

    const makeBaseNifti1 = () => {
      const buf = Buffer.alloc(352 + 32, 0)
      buf.writeInt32LE(348, 0)
      buf.writeInt16LE(3, 40)
      buf.writeInt16LE(4, 42)
      buf.writeInt16LE(4, 44)
      buf.writeInt16LE(2, 46)
      buf.writeInt16LE(2, 70) // uint8
      buf.writeInt16LE(8, 72)
      buf.writeFloatLE(1, 76)
      buf.writeFloatLE(1, 80)
      buf.writeFloatLE(1, 84)
      buf.writeFloatLE(1, 88)
      buf.writeFloatLE(352, 108)
      buf.writeFloatLE(1, 112)
      buf.writeFloatLE(0, 116)
      buf.writeUInt8(2, 123) // mm
      buf.writeInt16LE(0, 252)
      buf.writeInt16LE(1, 254)
      // sform RAS = diag(-1,-1,1,1) @ I_lps
      buf.writeFloatLE(-1, 280)
      buf.writeFloatLE(-1, 300)
      buf.writeFloatLE(1, 320)
      buf.write("n+1\0", 344, 4, "ascii")
      return buf
    }

    // 2a. NaN entry in sform affine MUST fail closed (never bypassed by `NaN > tol === false`)
    const nanAffineBuf = makeBaseNifti1()
    nanAffineBuf.writeFloatLE(Number.NaN, 292)
    const nanAffinePath = join(tmpDir, "nan_affine.nii")
    writeFileSync(nanAffinePath, nanAffineBuf)
    expect(() =>
      validateExternalNiftiBinaryMask({ maskPath: nanAffinePath, expectedGrid }),
    ).toThrowError(/non-finite affine/i)

    // 2b. NaN vox_offset MUST fail closed
    const nanVoxOffBuf = makeBaseNifti1()
    nanVoxOffBuf.writeFloatLE(Number.NaN, 108)
    const nanVoxOffPath = join(tmpDir, "nan_voxoff.nii")
    writeFileSync(nanVoxOffPath, nanVoxOffBuf)
    expect(() =>
      validateExternalNiftiBinaryMask({ maskPath: nanVoxOffPath, expectedGrid }),
    ).toThrowError(/vox_offset/i)

    // 2c. NIfTI-2 4D mask MUST fail closed (dim[4] > 1) & invalid magic MUST fail closed
    const makeBaseNifti2 = () => {
      const buf = Buffer.alloc(540 + 32, 0)
      buf.writeInt32LE(540, 0)
      Buffer.from([0x6e, 0x2b, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 4)
      buf.writeInt16LE(2, 12) // uint8
      buf.writeBigInt64LE(4n, 16) // ndim = 4
      buf.writeBigInt64LE(4n, 24)
      buf.writeBigInt64LE(4n, 32)
      buf.writeBigInt64LE(2n, 40)
      buf.writeBigInt64LE(5n, 48) // dim[4] = 5 (4D!)
      buf.writeBigInt64LE(540n, 168)
      buf.writeInt32LE(2, 500)
      return buf
    }
    const n2FourDPath = join(tmpDir, "nifti2_4d.nii")
    writeFileSync(n2FourDPath, makeBaseNifti2())
    expect(() =>
      validateExternalNiftiBinaryMask({ maskPath: n2FourDPath, expectedGrid }),
    ).toThrowError(/3D scalar mask/i)

    const n2BadMagic = makeBaseNifti2()
    n2BadMagic.write("badmagic", 4, 8, "ascii")
    const n2BadMagicPath = join(tmpDir, "nifti2_badmagic.nii")
    writeFileSync(n2BadMagicPath, n2BadMagic)
    expect(() =>
      validateExternalNiftiBinaryMask({ maskPath: n2BadMagicPath, expectedGrid }),
    ).toThrowError(/NIfTI-2 magic/i)
  })
})

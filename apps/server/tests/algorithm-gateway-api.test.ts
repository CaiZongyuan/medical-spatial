import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  AlgorithmInspectResultOutputSchema,
  AlgorithmReadRoiInputOutputSchema,
  AlgorithmSubmitResultOutputSchema,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  type OwnedWorkspaceService,
  ensureWorkspaceService,
} from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const EXAMPLE_SCRIPT = resolve(
  REPO_ROOT,
  "examples",
  "external-algorithm",
  "run-roi-refiner.mjs",
)

const tempDirs: string[] = []
const runningServices: OwnedWorkspaceService[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function resolveVenvPython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function hasLeakedPathInJson(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInJson(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInJson(entry),
    )
  }
  return false
}

async function runNodeScript(
  scriptPath: string,
  args: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [scriptPath, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...(env ?? {}) },
      },
    )
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }
  }
}

/**
 * Creates a real NIfTI-1 CT volume (14x12x10, int16, HU-like intensities)
 * and two overlapping binary segment NIfTI masks (liver + lesion) for end-to-end testing.
 */
function buildSyntheticNiftiFixture(fixtureDir: string): {
  volPath: string
  liverMaskPath: string
  lesionMaskPath: string
} {
  mkdirSync(fixtureDir, { recursive: true })
  const volPath = resolve(fixtureDir, "ct-phantom.nii.gz")
  const liverMaskPath = resolve(fixtureDir, "liver-mask.nii.gz")
  const lesionMaskPath = resolve(fixtureDir, "lesion-mask.nii.gz")

  const pyScript = `
import sys, numpy as np, SimpleITK as sitk
out_vol, out_liver, out_lesion = sys.argv[1], sys.argv[2], sys.argv[3]
nx, ny, nz = 14, 12, 10
vol = np.full((nz, ny, nx), -900, dtype=np.int16)
# Liver-intensity tissue inside [2..10, 2..9, 2..7]
vol[2:7, 2:9, 2:10] = 60
# Slight hypodense lesion inside [5..8, 4..7, 3..6]
vol[3:6, 4:7, 5:8] = 20

liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:6, 3:7, 3:8] = 1  # 4*4*5 = 80 voxels

lesion = np.zeros((nz, ny, nx), dtype=np.uint8)
lesion[3:6, 4:7, 5:8] = 1  # 3*3*3 = 27 voxels (overlaps liver!)

for arr, path in [(vol, out_vol), (liver, out_liver), (lesion, out_lesion)]:
    img = sitk.GetImageFromArray(arr)
    img.SetOrigin((-10.0, -20.0, 100.0))
    img.SetSpacing((0.5, 0.75, 2.0))
    img.SetDirection((1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0))
    sitk.WriteImage(img, path)
`
  execFileSync(
    resolveVenvPython(),
    ["-c", pyScript, volPath, liverMaskPath, lesionMaskPath],
    { cwd: ENGINE_DIR, stdio: "pipe" },
  )
  return { volPath, liverMaskPath, lesionMaskPath }
}

function packMaskLsb(maskU8: Uint8Array, rx: number, ry: number, rz: number): Uint8Array {
  const rowStride = Math.ceil(rx / 8)
  const out = new Uint8Array(rz * ry * rowStride)
  for (let z = 0; z < rz; z += 1) {
    for (let y = 0; y < ry; y += 1) {
      for (let x = 0; x < rx; x += 1) {
        const bit = maskU8[x + rx * (y + ry * z)] ? 1 : 0
        if (bit) {
          out[(z * ry + y) * rowStride + (x >> 3)] |= 1 << (x & 7)
        }
      }
    }
  }
  return out
}

describe("MS-57 External Algorithm Result Gateway (HTTP, SDK, CLI & Standalone External Script)", () => {
  afterEach(async () => {
    while (runningServices.length > 0) {
      const svc = runningServices.pop()
      await svc?.stop()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  async function startGatewayService(options?: { nowMs?: () => number }) {
    const wsDir = makeTempDir("ms57-api-ws-")
    const importRoot = makeTempDir("ms57-api-import-")
    const fx = buildSyntheticNiftiFixture(importRoot)

    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms57-api",
      hostName: "ms57-api-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [importRoot],
      nowMs: options?.nowMs,
      initialCredentials: [
        {
          principal: {
            actorId: "external-alg-client",
            actorType: "service",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms57-api"],
            allowedProjects: ["proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "human-reviewer-ms57",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms57-api"],
            allowedProjects: ["proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
              SERVICE_PERMISSIONS.REVIEW_REJECT,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "other-project-client",
            actorType: "service",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms57-api"],
            allowedProjects: ["proj-other"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })
    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service.")
    }
    runningServices.push(svc)

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms57-api").store
    store.createProject({ projectId: "proj-liver", name: "Liver External Alg" })
    store.createProject({ projectId: "proj-other", name: "Isolated Other Project" })

    const algToken = svc.issuedCredentials[0].token
    const reviewerToken = svc.issuedCredentials[1].token
    const otherProjToken = svc.issuedCredentials[2].token

    const algClient = createClient({
      baseUrl: svc.baseUrl,
      token: algToken,
      workspaceId: "ws-ms57-api",
      projectId: "proj-liver",
    })
    const reviewerClient = createClient({
      baseUrl: svc.baseUrl,
      token: reviewerToken,
      workspaceId: "ws-ms57-api",
      projectId: "proj-liver",
    })
    const otherClient = createClient({
      baseUrl: svc.baseUrl,
      token: otherProjToken,
      workspaceId: "ws-ms57-api",
      projectId: "proj-other",
    })

    const projLiver = reviewerClient.projects.open("proj-liver")
    const importedVol = await projLiver.nifti.importVolume({
      source: { kind: "directory", path: fx.volPath },
      name: "Liver Phantom CT",
      intensityUnit: "HU",
      idempotencyKey: "seed-vol-nifti",
    })
    const importedSeg = await projLiver.nifti.importMask({
      referenceVolume: importedVol.volume,
      source: { kind: "directory", path: importRoot },
      segments: [
        { segmentId: "seg-1-liver", label: "Liver", fileName: "liver-mask.nii.gz" },
        { segmentId: "seg-2-lesion", label: "Lesion", fileName: "lesion-mask.nii.gz" },
      ],
      name: "Liver + Lesion Reference",
      idempotencyKey: "seed-seg-nifti",
    })

    const projOther = otherClient.projects.open("proj-other")
    const otherVol = await projOther.nifti.importVolume({
      source: { kind: "directory", path: fx.volPath },
      name: "Other Project CT",
      intensityUnit: "HU",
      idempotencyKey: "seed-other-vol",
    })

    return {
      svc,
      store,
      baseUrl: svc.baseUrl,
      algToken,
      reviewerToken,
      otherProjToken,
      algClient,
      reviewerClient,
      otherClient,
      algProj: algClient.projects.open("proj-liver"),
      reviewerProj: projLiver,
      otherProj: projOther,
      volRef: importedVol.volume,
      volDigest: importedVol.output.arrayAssetRef.sha256,
      grid: importedVol.regularGrid,
      segRef: importedSeg.segmentation,
      segContentDigest: importedSeg.output.segmentationLogicalDigestSha256,
      otherVolRef: otherVol.volume,
      otherVolDigest: otherVol.output.arrayAssetRef.sha256,
    }
  }

  it("runs standalone external script in out-of-bounds (rejected) vs legal (accepted) modes, then verifies diff, validation, and human-only approval via second client", async () => {
    const h = await startGatewayService()

    // Open an independent draft from pinned reference segmentation
    const draftRes = await h.algProj.drafts.create({
      base: h.segRef,
      idempotencyKey: "open-draft-ext-1",
    })
    const draftId = draftRes.draft.draftId
    const authorizedRoi = "2,10,2,9,2,7"

    // 1. Standalone external script in OUT-OF-BOUNDS mode -> rejected atomically, zero draft mutation!
    const oobRun = await runNodeScript(EXAMPLE_SCRIPT, [
      "--url", h.baseUrl,
      "--token", h.algToken,
      "--workspace", "ws-ms57-api",
      "--project", "proj-liver",
      "--volume", `${h.volRef.id}@${h.volRef.revision}`,
      "--segmentation", `${h.segRef.id}@${h.segRef.revision}`,
      "--segment", "seg-1-liver",
      "--draft", draftId,
      "--expected-head", `${draftRes.head.id}@${draftRes.head.revision}`,
      "--roi", authorizedRoi,
      "--mode", "out-of-bounds",
      "--idempotency-key", "ship-oob-candidate-1",
    ])
    expect(oobRun.exitCode).toBe(3)
    const oobJson = JSON.parse(oobRun.stdout) as {
      ok: boolean
      mode: string
      error: { code: string; details: { reason: string; outOfRoiChangedVoxelCount: number } }
    }
    expect(oobJson.ok).toBe(false)
    expect(oobJson.mode).toBe("out-of-bounds")
    expect(oobJson.error.code).toBe("PERMISSION_DENIED")
    expect(oobJson.error.details.reason).toBe("OUT_OF_ROI_BOUNDS")
    expect(oobJson.error.details.outOfRoiChangedVoxelCount).toBeGreaterThan(0)
    expect(hasLeakedPathInJson(oobJson)).toBe(false)

    // Draft head MUST remain completely untouched at revision 1!
    const draftAfterOob = await h.reviewerProj.drafts.inspect(draftId)
    expect(draftAfterOob.draft.head).toEqual(draftRes.head)

    // 2. Standalone external script in LEGAL mode -> validated & atomically advances draft head!
    const legalRun = await runNodeScript(EXAMPLE_SCRIPT, [
      "--url", h.baseUrl,
      "--token", h.algToken,
      "--workspace", "ws-ms57-api",
      "--project", "proj-liver",
      "--volume", `${h.volRef.id}@${h.volRef.revision}`,
      "--segmentation", `${h.segRef.id}@${h.segRef.revision}`,
      "--segment", "seg-1-liver",
      "--draft", draftId,
      "--expected-head", `${draftRes.head.id}@${draftRes.head.revision}`,
      "--roi", authorizedRoi,
      "--mode", "legal",
      "--idempotency-key", "ship-legal-candidate-1",
    ])
    expect(legalRun.exitCode).toBe(0)
    const legalJson = JSON.parse(legalRun.stdout) as {
      ok: boolean
      jobId: string
      upload: { expiresAt: string; measuredSha256: string; localComputedSha256: string }
      result: unknown
      receipt: { status: string }
    }
    expect(legalJson.ok).toBe(true)
    expect(legalJson.upload.measuredSha256).toBe(legalJson.upload.localComputedSha256)
    expect(Date.parse(legalJson.upload.expiresAt)).toBeGreaterThan(Date.now())
    expect(hasLeakedPathInJson(legalJson)).toBe(false)

    const submitOut = AlgorithmSubmitResultOutputSchema.parse(legalJson.result)
    expect(submitOut.resultType).toBe("local-mask-draft")
    expect(submitOut.publishedArtifact.revision).toBe(2)
    expect(submitOut.maskDelta).not.toBeNull()
    expect(submitOut.maskDelta!.addedVoxelCount).toBeGreaterThan(0)
    expect(submitOut.maskDelta!.outOfRoiChangedVoxelCount).toBe(0)
    // Declared vs Core-measured provenance verification
    expect(submitOut.externalAlgorithmProvenance.callerDeclared.algorithmName).toBe(
      "external-roi-intensity-refiner",
    )
    expect(submitOut.externalAlgorithmProvenance.coreMeasured.actorId).toBe(
      "external-alg-client",
    )
    expect(submitOut.externalAlgorithmProvenance.coreMeasured.actorType).toBe("service")
    expect(submitOut.externalAlgorithmProvenance.coreMeasured.measuredUploadSha256).toBe(
      legalJson.upload.measuredSha256,
    )

    // 3. Second client (CLI subprocess) inspects published result & exact diff
    const cliEnv = {
      MS_SERVICE_URL: h.baseUrl,
      MS_TOKEN: h.reviewerToken,
      MS_WORKSPACE_ID: "ws-ms57-api",
      MS_PROJECT_ID: "proj-liver",
    }
    const cliInspect = await runNodeScript(
      CLI_DIST,
      [
        "algorithm",
        "inspect-result",
        "--artifact",
        `${submitOut.publishedArtifact.id}@${submitOut.publishedArtifact.revision}`,
        "--json",
      ],
      cliEnv,
    )
    expect(cliInspect.exitCode).toBe(0)
    const inspectedPayload = JSON.parse(cliInspect.stdout) as { ok: boolean; data: unknown }
    const inspected = AlgorithmInspectResultOutputSchema.parse(inspectedPayload.data)
    expect(inspected.externalAlgorithmProvenance.callerDeclared.algorithmName).toBe(
      "external-roi-intensity-refiner",
    )
    expect(inspected.externalAlgorithmProvenance.coreMeasured.changedVoxelCount).toBe(
      submitOut.maskDelta!.changedVoxelCount,
    )
    expect(hasLeakedPathInJson(inspectedPayload)).toBe(false)

    const cliDiff = await runNodeScript(
      CLI_DIST,
      [
        "history",
        "diff",
        "--from",
        `${h.segRef.id}@${h.segRef.revision}`,
        "--to",
        `${submitOut.publishedArtifact.id}@${submitOut.publishedArtifact.revision}`,
        "--json",
      ],
      cliEnv,
    )
    expect(cliDiff.exitCode).toBe(0)
    const diffBody = JSON.parse(cliDiff.stdout) as {
      ok: boolean
      data: {
        totals: { addedVoxels: number; removedVoxels: number; netDeltaVoxels: number }
        segments: Array<{ segmentId: string; addedVoxels: number; removedVoxels: number }>
      }
    }
    expect(diffBody.data.totals.addedVoxels).toBe(submitOut.maskDelta!.addedVoxelCount)
    expect(diffBody.data.totals.removedVoxels).toBe(submitOut.maskDelta!.removedVoxelCount)
    // Untouched segment (seg-2-lesion) MUST have 0 voxel changes!
    const lesionDiff = diffBody.data.segments.find((s) => s.segmentId === "seg-2-lesion")
    expect(lesionDiff?.addedVoxels ?? 0).toBe(0)
    expect(lesionDiff?.removedVoxels ?? 0).toBe(0)

    // 4. Independent validation, submitReview, and human-only review.approve!
    const validation = await h.reviewerProj.reviews.validateCandidate({
      candidate: submitOut.publishedArtifact,
      draftId,
    })
    expect(validation.passed).toBe(true)

    const submittedReview = await h.algProj.drafts.submitReview({
      draftId,
      expectedCandidate: submitOut.publishedArtifact,
      validationId: validation.validationId,
      expectedContentHash: validation.contentHash,
      note: "External ROI refiner candidate ready for independent review.",
      idempotencyKey: "submit-review-ext-1",
    })
    expect(submittedReview.review.status).toBe("pending")

    // External service principal MUST NOT be allowed to approve its own candidate!
    await expect(
      h.algProj.reviews.approve({
        reviewId: submittedReview.reviewId,
        expectedCandidate: submitOut.publishedArtifact,
        expectedBaseApproved: null,
        expectedContentHash: validation.contentHash,
        validationId: validation.validationId,
        idempotencyKey: "illegal-service-approve",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Independent Human Reviewer approves -> approvedHead advances cleanly!
    const approved = await h.reviewerProj.reviews.approve({
      reviewId: submittedReview.reviewId,
      expectedCandidate: submitOut.publishedArtifact,
      expectedBaseApproved: null,
      expectedContentHash: validation.contentHash,
      validationId: validation.validationId,
      reason: "Verified ROI-bounded boundary refinement and zero out-of-ROI edits.",
      idempotencyKey: "human-approve-ext-1",
    })
    expect(approved.decision).toBe("approved")
    expect(approved.approvedHead).toEqual(submitOut.publishedArtifact)
  }, 60_000)

  it("supports all 3 result types (packed-lsb derived-segmentation, CLI derived-measurement, CLI/SDK readRoi parity)", async () => {
    const h = await startGatewayService()

    // 1. CLI vs SDK parity for algorithm.readRoiInput
    const roiTuple: [number, number, number, number, number, number] = [3, 9, 3, 8, 2, 6]
    const sdkRoi = await h.algProj.algorithm.readRoiInput({
      sourceVolume: h.volRef,
      sourceSegmentation: h.segRef,
      segmentId: "seg-1-liver",
      roiIjk: roiTuple,
      includeVolumeData: true,
      maskEncoding: "packed-lsb",
    })
    const cliEnv = {
      MS_SERVICE_URL: h.baseUrl,
      MS_TOKEN: h.algToken,
      MS_WORKSPACE_ID: "ws-ms57-api",
      MS_PROJECT_ID: "proj-liver",
    }
    const cliRoiRes = await runNodeScript(
      CLI_DIST,
      [
        "algorithm",
        "read-roi",
        "--volume", `${h.volRef.id}@${h.volRef.revision}`,
        "--segmentation", `${h.segRef.id}@${h.segRef.revision}`,
        "--segment", "seg-1-liver",
        "--roi", roiTuple.join(","),
        "--encoding", "packed-lsb",
        "--json",
      ],
      cliEnv,
    )
    expect(cliRoiRes.exitCode).toBe(0)
    const cliRoi = AlgorithmReadRoiInputOutputSchema.parse(
      (JSON.parse(cliRoiRes.stdout) as { data: unknown }).data,
    )
    expect(cliRoi.verifiedInputDigestSha256).toBe(sdkRoi.verifiedInputDigestSha256)
    expect(cliRoi.roiOffsetIjk).toEqual([3, 3, 2])
    expect(cliRoi.roiDimensionsXYZ).toEqual([6, 5, 4])
    expect(cliRoi.volumeRoi?.sha256).toBe(sdkRoi.volumeRoi?.sha256)
    expect(cliRoi.maskRoi?.sha256).toBe(sdkRoi.maskRoi?.sha256)

    // 2. Derived-segmentation with packed-lsb upload + independent spatial.volume verification
    const rx = 4
    const ry = 4
    const rz = 2
    const derivedU8 = new Uint8Array(rx * ry * rz).fill(1) // 32 foreground voxels
    const packedBytes = packMaskLsb(derivedU8, rx, ry, rz)
    const sess1 = await h.algClient.uploads.createSession({
      projectId: "proj-liver",
      ttlSeconds: 300,
    })
    const staged1 = await h.algClient.uploads.uploadFile(sess1.uploadSessionId, {
      fileName: "derived-region.packed.bin",
      mediaType: "application/octet-stream",
      data: packedBytes,
    })
    const derivedHandle = await h.algProj.algorithm.submitResult({
      upload: {
        uploadSessionId: sess1.uploadSessionId,
        fileName: "derived-region.packed.bin",
        expectedSha256: staged1.file.sha256,
        expectedByteLength: staged1.file.byteLength,
      },
      resultType: "derived-segmentation",
      declaredAlgorithm: {
        algorithmName: "liver-subregion-detector",
        algorithmVersion: "0.9.1",
        environment: "python-3.12-external",
        parameters: { thresholdHu: 40 },
      },
      declaredInputs: {
        sourceVolume: h.volRef,
        sourceVolumeDigestSha256: h.volDigest,
      },
      targetGrid: h.grid,
      authorizedRoiIjk: [4, 8, 3, 7, 2, 4],
      maskPayload: {
        format: "packed-lsb",
        dtype: "uint8",
        dimensionsXYZ: [rx, ry, rz],
        offsetIjk: [4, 3, 2],
        storageOrder: "x-fastest",
        targetSegmentId: "seg-ext-subregion",
        targetSegmentLabel: "External_Subregion",
        targetSegmentNumber: 1,
      },
      idempotencyKey: "derived-seg-packed-1",
    })
    const derivedDone = await derivedHandle.waitForResult()
    expect(derivedDone.data.resultType).toBe("derived-segmentation")
    expect(derivedDone.data.maskDelta?.afterVoxelCount).toBe(32)
    expect(derivedDone.data.maskDelta?.afterVolumeMm3).toBeCloseTo(32 * 0.5 * 0.75 * 2.0, 6)

    // Independent spatial.volume check on published derived segmentation!
    const volJob = await h.reviewerProj.spatial.volume({
      segmentation: derivedDone.data.publishedArtifact,
      idempotencyKey: "verify-derived-vol-1",
    })
    const volDone = await volJob.waitForResult()
    expect(volDone.output.segments[0].voxelCount).toBe(32)
    expect(volDone.output.segments[0].volumeMm3).toBeCloseTo(24.0, 6)

    // 3. Derived-measurement via CLI `medical algorithm submit-result`
    const metricsJson = {
      meanHu: 58.4,
      stdHu: 4.1,
      lesionToLiverRatio: 0.3375,
      roiVoxelCount: 32,
    }
    const metricsBytes = new TextEncoder().encode(JSON.stringify(metricsJson))
    const sess2 = await h.algClient.uploads.createSession({
      projectId: "proj-liver",
      ttlSeconds: 300,
    })
    const staged2 = await h.algClient.uploads.uploadFile(sess2.uploadSessionId, {
      fileName: "radiomics-table.json",
      mediaType: "application/json",
      data: metricsBytes,
    })

    const cliSubmitMeas = await runNodeScript(
      CLI_DIST,
      [
        "algorithm",
        "submit-result",
        "--upload", sess2.uploadSessionId,
        "--file-name", "radiomics-table.json",
        "--expected-sha256", staged2.file.sha256,
        "--result-type", "derived-measurement",
        "--algorithm-name", "external-radiomics-v1",
        "--algorithm-version", "1.0.3",
        "--environment", "python-3.12-standalone",
        "--params", JSON.stringify({ binWidthHu: 10 }),
        "--source-volume", `${h.volRef.id}@${h.volRef.revision}`,
        "--source-volume-digest", h.volDigest,
        "--source-segmentation", `${h.segRef.id}@${h.segRef.revision}`,
        "--source-segmentation-digest", h.segContentDigest,
        "--measurement-kind", "radiomics-summary",
        "--unit", "HU",
        "--segment", "seg-1-liver",
        "--idempotency-key", "cli-derived-meas-1",
        "--json",
      ],
      cliEnv,
    )
    expect(cliSubmitMeas.exitCode).toBe(0)
    const measBody = JSON.parse(cliSubmitMeas.stdout) as { ok: boolean; data: unknown }
    const measOut = AlgorithmSubmitResultOutputSchema.parse(measBody.data)
    expect(measOut.resultType).toBe("derived-measurement")
    expect(measOut.publishedArtifactKind).toBe("measurement")
    expect(measOut.measurementSummary?.measurementKind).toBe("radiomics-summary")
    expect(hasLeakedPathInJson(measBody)).toBe(false)

    // Inspect derived measurement via second client SDK
    const inspectedMeas = await h.reviewerProj.algorithm.inspectResult(
      measOut.publishedArtifact,
    )
    expect(inspectedMeas.measurementData).toEqual(metricsJson)
    expect(inspectedMeas.externalAlgorithmProvenance.callerDeclared.algorithmName).toBe(
      "external-radiomics-v1",
    )
    expect(inspectedMeas.externalAlgorithmProvenance.coreMeasured.actorId).toBe(
      "external-alg-client",
    )
  }, 60_000)

  it("enforces every AC3 negative & security case via public HTTP/SDK (wrong grid, bad dtype, non-binary, cross-project, stale head, expired upload, duplicate/partial upload, idempotency replay vs conflict, executable plugin rejection)", async () => {
    let fakeNowMs = Date.parse("2026-12-16T03:00:00.000Z")
    const h = await startGatewayService({ nowMs: () => fakeNowMs })

    // 1. Executable/plugin uploads rejected via HTTP POST /v1/uploads/:id/files
    const secSess = await h.algClient.uploads.createSession({
      projectId: "proj-liver",
      ttlSeconds: 300,
    })
    for (const bad of [
      { fileName: "evil.py", mediaType: "text/x-python", bytes: new TextEncoder().encode("import os\n") },
      { fileName: "libbad.so", mediaType: "application/octet-stream", bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]) },
      { fileName: "bad.dll", mediaType: "application/octet-stream", bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 3, 0, 0, 0, 0x50, 0x45, 0, 0]) },
      { fileName: "disguised.mask.u8", mediaType: "application/octet-stream", bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]) },
      { fileName: "disguised_pe.mask.u8", mediaType: "application/octet-stream", bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 3, 0, 0, 0, 0x50, 0x45, 0, 0]) },
      { fileName: "disguised_shebang.json", mediaType: "application/json", bytes: new TextEncoder().encode("#!/bin/sh\necho hi\n") },
      { fileName: "disguised_shebang_env.bin", mediaType: "application/octet-stream", bytes: new TextEncoder().encode("#!/usr/bin/env python3\nprint(1)\n") },
      { fileName: "disguised_shebang_sp.bin", mediaType: "application/octet-stream", bytes: new TextEncoder().encode("#! /bin/bash\necho hi\n") },
    ]) {
      await expect(
        h.algClient.uploads.uploadFile(secSess.uploadSessionId, {
          fileName: bad.fileName,
          mediaType: bad.mediaType,
          data: bad.bytes,
        }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_FORMAT",
        httpStatus: 422,
        details: { reason: "EXECUTABLE_PLUGIN_FORBIDDEN" },
      })
    }

    // 2. Duplicate upload deduplicates cleanly; interrupted partial upload rejected!
    const validMaskBytes = new Uint8Array(4 * 4 * 2).fill(1)
    const up1 = await h.algClient.uploads.uploadFile(secSess.uploadSessionId, {
      fileName: "roi.mask.u8",
      mediaType: "application/octet-stream",
      data: validMaskBytes,
    })
    expect(up1.duplicate).toBe(false)
    const upDup = await h.algClient.uploads.uploadFile(secSess.uploadSessionId, {
      fileName: "roi.mask.u8",
      mediaType: "application/octet-stream",
      data: validMaskBytes,
    })
    expect(upDup.duplicate).toBe(true)
    expect(upDup.file.sha256).toBe(up1.file.sha256)
    expect(upDup.fileCount).toBe(1)

    // Non-binary mask values {0, 1, 2, 255} uploaded for worker verification
    const nonBinBytes = new Uint8Array(4 * 4 * 2).fill(2)
    const upNonBin = await h.algClient.uploads.uploadFile(secSess.uploadSessionId, {
      fileName: "nonbin.mask.u8",
      mediaType: "application/octet-stream",
      data: nonBinBytes,
    })

    // Interrupted partial upload (empty body rejected)
    const partialRes = await fetch(
      `${h.baseUrl}/v1/uploads/${encodeURIComponent(secSess.uploadSessionId)}/files?workspaceId=ws-ms57-api&projectId=proj-liver&fileName=empty.mask.u8`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${h.algToken}`,
          "Content-Type": "application/octet-stream",
          "X-MS-File-Name": "empty.mask.u8",
        },
        body: new Uint8Array(0),
      },
    )
    expect(partialRes.status).toBe(400)
    const partialBody = (await partialRes.json()) as { error: { code: string; details: { reason: string } } }
    expect(partialBody.error.code).toBe("INVALID_ARGUMENT")
    expect(partialBody.error.details.reason).toBe("EMPTY_UPLOAD")

    const draftRes = await h.algProj.drafts.create({
      base: h.segRef,
      idempotencyKey: "neg-draft-1",
    })

    const baseDraftSubmit = {
      upload: {
        uploadSessionId: secSess.uploadSessionId,
        fileName: "roi.mask.u8",
        expectedSha256: up1.file.sha256,
      },
      resultType: "local-mask-draft" as const,
      declaredAlgorithm: {
        algorithmName: "neg-suite-alg",
        algorithmVersion: "1.0.0",
        environment: "external-test",
        parameters: { step: 1 },
      },
      declaredInputs: {
        sourceVolume: h.volRef,
        sourceVolumeDigestSha256: h.volDigest,
        sourceSegmentation: h.segRef,
        sourceSegmentationContentDigestSha256: h.segContentDigest,
      },
      targetGrid: h.grid,
      authorizedRoiIjk: [2, 10, 2, 9, 2, 7] as [number, number, number, number, number, number],
      maskPayload: {
        format: "raw-u8" as const,
        dtype: "uint8",
        dimensionsXYZ: [4, 4, 2] as [number, number, number],
        offsetIjk: [3, 3, 2] as [number, number, number],
        storageOrder: "x-fastest" as const,
        targetSegmentId: "seg-1-liver",
        draftId: draftRes.draft.draftId,
        expectedHead: draftRes.head,
      },
    }

    // 3. Wrong grid / mismatched frameId -> 422 SPATIAL_MISMATCH
    await expect(
      h.algProj.algorithm.submitResult({
        ...baseDraftSubmit,
        targetGrid: {
          ...h.grid,
          spatial: { ...h.grid.spatial, frameId: "dicom-for:wrong-frame" },
        },
        idempotencyKey: "neg-wrong-frame",
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH", httpStatus: 422 })

    // 4. Wrong dtype ("float32") -> 400 INVALID_ARGUMENT (UNSUPPORTED_MASK_DTYPE)
    await expect(
      h.algProj.algorithm.submitResult({
        ...baseDraftSubmit,
        maskPayload: { ...baseDraftSubmit.maskPayload, dtype: "float32" },
        idempotencyKey: "neg-wrong-dtype",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      httpStatus: 400,
      details: { reason: "UNSUPPORTED_MASK_DTYPE" },
    })

    // 5. Non-binary mask values -> worker rejects cleanly (INVALID_ARGUMENT, NON_BINARY_MASK_VALUES), draft untouched!
    const nonBinHandle = await h.algProj.algorithm.submitResult({
      ...baseDraftSubmit,
      upload: {
        uploadSessionId: secSess.uploadSessionId,
        fileName: "nonbin.mask.u8",
        expectedSha256: upNonBin.file.sha256,
      },
      idempotencyKey: "neg-non-binary",
    })
    await expect(nonBinHandle.waitForResult()).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "NON_BINARY_MASK_VALUES" },
    })

    // 6. Mismatched input digest -> 400 INVALID_ARGUMENT (INPUT_DIGEST_MISMATCH)
    await expect(
      h.algProj.algorithm.submitResult({
        ...baseDraftSubmit,
        declaredInputs: {
          ...baseDraftSubmit.declaredInputs,
          sourceVolumeDigestSha256: "0".repeat(64),
        },
        idempotencyKey: "neg-bad-input-digest",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "INPUT_DIGEST_MISMATCH" },
    })

    // 7. Cross-project sourceVolume -> 403 PERMISSION_DENIED
    await expect(
      h.algProj.algorithm.submitResult({
        ...baseDraftSubmit,
        declaredInputs: {
          ...baseDraftSubmit.declaredInputs,
          sourceVolume: h.otherVolRef,
          sourceVolumeDigestSha256: h.otherVolDigest,
        },
        idempotencyKey: "neg-cross-project-vol",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // 8. Commit one valid submission -> advances draft head to rev 2
    const okHandle = await h.algProj.algorithm.submitResult({
      ...baseDraftSubmit,
      idempotencyKey: "neg-commit-valid-1",
    })
    const okDone = await okHandle.waitForResult()
    expect(okDone.data.publishedArtifact.revision).toBe(2)

    // 9. Same-key idempotent retry returns identical receipt; different params -> 409 IDEMPOTENCY_CONFLICT!
    const retryHandle = await h.algProj.algorithm.submitResult({
      ...baseDraftSubmit,
      idempotencyKey: "neg-commit-valid-1",
    })
    expect(retryHandle.replayed).toBe(true)
    expect(retryHandle.jobId).toBe(okHandle.jobId)

    await expect(
      h.algProj.algorithm.submitResult({
        ...baseDraftSubmit,
        declaredAlgorithm: {
          ...baseDraftSubmit.declaredAlgorithm,
          algorithmVersion: "2.0.0",
        },
        idempotencyKey: "neg-commit-valid-1",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", httpStatus: 409 })

    // 10. Stale expectedHead (rev 1 when draft head is now rev 2) -> 409 REVISION_CONFLICT
    await expect(
      h.algProj.algorithm.submitResult({
        ...baseDraftSubmit,
        idempotencyKey: "neg-stale-head",
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      httpStatus: 409,
      details: { reason: "STALE_DRAFT_HEAD" },
    })

    // 11. Expired upload reference -> 400 INVALID_ARGUMENT (UPLOAD_EXPIRED)
    fakeNowMs += 305_000
    await expect(
      h.algProj.algorithm.submitResult({
        ...baseDraftSubmit,
        maskPayload: {
          ...baseDraftSubmit.maskPayload,
          expectedHead: okDone.data.publishedArtifact,
        },
        idempotencyKey: "neg-expired-upload",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      httpStatus: 400,
      details: { reason: "UPLOAD_EXPIRED" },
    })

    // 12. Regression: tampered sourceSegmentLogicalMaskSha256 on derived-measurement MUST fail 400 INPUT_DIGEST_MISMATCH
    const freshSess = await h.algClient.uploads.createSession({
      projectId: "proj-liver",
      ttlSeconds: 300,
    })
    const measBytes = new TextEncoder().encode(JSON.stringify({ meanHu: 55.0 }))
    const stagedMeas = await h.algClient.uploads.uploadFile(freshSess.uploadSessionId, {
      fileName: "meas-check.json",
      mediaType: "application/json",
      data: measBytes,
    })
    await expect(
      h.algProj.algorithm.submitResult({
        upload: {
          uploadSessionId: freshSess.uploadSessionId,
          fileName: "meas-check.json",
          expectedSha256: stagedMeas.file.sha256,
        },
        resultType: "derived-measurement",
        declaredAlgorithm: {
          algorithmName: "meas-digest-check",
          algorithmVersion: "1.0.0",
          environment: "external-test",
          parameters: {},
        },
        declaredInputs: {
          sourceVolume: h.volRef,
          sourceVolumeDigestSha256: h.volDigest,
          sourceSegmentation: h.segRef,
          sourceSegmentationContentDigestSha256: h.segContentDigest,
          sourceSegmentLogicalMaskSha256: "e".repeat(64),
        },
        targetGrid: h.grid,
        measurementPayload: {
          format: "json",
          measurementKind: "radiomics-summary",
          segmentId: "seg-1-liver",
        },
        idempotencyKey: "neg-meas-tampered-seg-digest",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      httpStatus: 400,
      details: {
        reason: "INPUT_DIGEST_MISMATCH",
        field: "declaredInputs.sourceSegmentLogicalMaskSha256",
      },
    })

    // 13. Regression: valid packed-lsb binary masks starting with [0x23, 0x21, 0x00, 0x00] and [0x4d, 0x5a, 0x00, 0x01] upload & publish cleanly!
    for (const [label, bytes, expectedCount] of [
      ["packed-2321", new Uint8Array([0x23, 0x21, 0x00, 0x00]), 5],
      ["packed-4d5a", new Uint8Array([0x4d, 0x5a, 0x00, 0x01]), 9],
    ] as const) {
      const stagedEdge = await h.algClient.uploads.uploadFile(
        freshSess.uploadSessionId,
        {
          fileName: `${label}.mask.bin`,
          mediaType: "application/octet-stream",
          data: bytes,
        },
      )
      const edgeHandle = await h.algProj.algorithm.submitResult({
        upload: {
          uploadSessionId: freshSess.uploadSessionId,
          fileName: `${label}.mask.bin`,
          expectedSha256: stagedEdge.file.sha256,
          expectedByteLength: bytes.byteLength,
        },
        resultType: "derived-segmentation",
        declaredAlgorithm: {
          algorithmName: "packed-edge-verifier",
          algorithmVersion: "1.0.0",
          environment: "external-test",
          parameters: { label },
        },
        declaredInputs: {
          sourceVolume: h.volRef,
          sourceVolumeDigestSha256: h.volDigest,
        },
        targetGrid: h.grid,
        authorizedRoiIjk: [0, 8, 0, 2, 0, 2],
        maskPayload: {
          format: "packed-lsb",
          dtype: "uint8",
          dimensionsXYZ: [8, 2, 2],
          offsetIjk: [0, 0, 0],
          storageOrder: "x-fastest",
          targetSegmentId: `seg-${label}`,
          targetSegmentLabel: label,
        },
        idempotencyKey: `ok-${label}`,
      })
      const edgeDone = await edgeHandle.waitForResult()
      expect(edgeDone.data.maskDelta?.afterVoxelCount).toBe(expectedCount)
    }
  }, 60_000)
})

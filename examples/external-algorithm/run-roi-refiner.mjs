#!/usr/bin/env node
/**
 * Standalone External Algorithm Client Example (MS-57 / ALG-01).
 *
 * Demonstrates an external program running strictly outside Medical Spatial Core
 * using ONLY public HTTP v1 endpoints (zero internal workspace imports):
 *   1. POST /v1/operations/algorithm.readRoiInput  -> scoped ROI voxels, mask, offset & verified digests
 *   2. Independent local ROI refinement in caller's own process
 *   3. POST /v1/uploads & POST /v1/uploads/:id/files -> expiring upload ref & Core-measured SHA-256
 *   4. POST /v1/operations/algorithm.submitResult  -> pre-publish verification & atomic draft publish
 *   5. GET  /v1/jobs/:jobId                        -> final committed receipt (or structured rejection)
 *
 * Supports `--mode legal` (modifies only authorized ROI voxels -> passes validation & human review)
 * and `--mode out-of-bounds` (writes outside authorized ROI -> atomically rejected with OUT_OF_ROI_BOUNDS).
 */

import { createHash } from "node:crypto"
import { parseArgs } from "node:util"

function parsePinnedRef(raw, flagName) {
  const idx = raw.lastIndexOf("@")
  if (idx <= 0 || idx === raw.length - 1) {
    throw new Error(`Flag --${flagName} must be "<artifactId>@<revision>".`)
  }
  const id = raw.slice(0, idx).trim()
  const revision = Number(raw.slice(idx + 1).trim())
  if (!id || !Number.isInteger(revision) || revision < 1) {
    throw new Error(`Invalid pinned artifact ref for --${flagName}.`)
  }
  return { id, revision }
}

function parseIntTuple(raw, len, flagName) {
  const parts = raw.split(",").map((s) => Number(s.trim()))
  if (parts.length !== len || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Flag --${flagName} must be ${len} comma-separated non-negative integers.`)
  }
  return parts
}

async function httpJson(url, options) {
  const res = await fetch(url, options)
  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    body = { ok: false, error: { code: "INTERNAL_ERROR", message: `Non-JSON HTTP ${res.status}` } }
  }
  return { status: res.status, body }
}

function readTypedVoxelArray(bytes, dtype) {
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  if (dtype === "int16") return new Int16Array(ab)
  if (dtype === "uint16") return new Uint16Array(ab)
  if (dtype === "float32") return new Float32Array(ab)
  return new Uint8Array(ab)
}

function refineMaskExternally({ volumeArr, maskArr, dimsXYZ, offsetIjk, authorizedRoiIjk, mode }) {
  const [rx, ry, rz] = dimsXYZ
  const [ox, oy, oz] = offsetIjk
  const [ax0, ax1, ay0, ay1, az0, az1] = authorizedRoiIjk
  const out = new Uint8Array(maskArr)

  // Compute foreground intensity statistics inside existing mask (if present)
  let fgSum = 0
  let fgCount = 0
  for (let i = 0; i < maskArr.length; i += 1) {
    if (maskArr[i] === 1) {
      fgSum += volumeArr[i]
      fgCount += 1
    }
  }
  const meanFg = fgCount > 0 ? fgSum / fgCount : 0

  let legalFlipped = 0
  // Deterministic 1-voxel boundary expansion inside authorized ROI where intensity is near foreground
  for (let lz = 0; lz < rz; lz += 1) {
    const gz = oz + lz
    for (let ly = 0; ly < ry; ly += 1) {
      const gy = oy + ly
      for (let lx = 0; lx < rx; lx += 1) {
        const gx = ox + lx
        const idx = lx + rx * (ly + ry * lz)
        const inAuth =
          gx >= ax0 && gx < ax1 && gy >= ay0 && gy < ay1 && gz >= az0 && gz < az1
        if (!inAuth) continue
        if (maskArr[idx] === 0) {
          // Check 6-connected in-ROI neighbor in original mask
          const hasFgNeighbor =
            (lx > 0 && maskArr[idx - 1] === 1) ||
            (lx + 1 < rx && maskArr[idx + 1] === 1) ||
            (ly > 0 && maskArr[idx - rx] === 1) ||
            (ly + 1 < ry && maskArr[idx + rx] === 1) ||
            (lz > 0 && maskArr[idx - rx * ry] === 1) ||
            (lz + 1 < rz && maskArr[idx + rx * ry] === 1)
          if (hasFgNeighbor && Math.abs(volumeArr[idx] - meanFg) <= 250) {
            out[idx] = 1
            legalFlipped += 1
          }
        }
      }
    }
  }

  // Guarantee deterministic visible modification even on uniform synthetic fixtures
  if (legalFlipped === 0) {
    for (let lz = 0; lz < rz; lz += 1) {
      const gz = oz + lz
      for (let ly = 0; ly < ry; ly += 1) {
        const gy = oy + ly
        for (let lx = 0; lx < rx; lx += 1) {
          const gx = ox + lx
          if (gx >= ax0 && gx < ax1 && gy >= ay0 && gy < ay1 && gz >= az0 && gz < az1) {
            const idx = lx + rx * (ly + ry * lz)
            out[idx] = maskArr[idx] === 1 ? 0 : 1
            legalFlipped += 1
            break
          }
        }
        if (legalFlipped > 0) break
      }
      if (legalFlipped > 0) break
    }
  }

  // In out-of-bounds mode, intentionally flip voxels strictly outside authorizedRoiIjk
  // to demonstrate Core's atomic OUT_OF_ROI_BOUNDS rejection.
  let outOfBoundsFlipped = 0
  if (mode === "out-of-bounds") {
    for (let lz = 0; lz < rz; lz += 1) {
      const gz = oz + lz
      for (let ly = 0; ly < ry; ly += 1) {
        const gy = oy + ly
        for (let lx = 0; lx < rx; lx += 1) {
          const gx = ox + lx
          const inAuth =
            gx >= ax0 && gx < ax1 && gy >= ay0 && gy < ay1 && gz >= az0 && gz < az1
          if (!inAuth) {
            const idx = lx + rx * (ly + ry * lz)
            out[idx] = maskArr[idx] === 1 ? 0 : 1
            outOfBoundsFlipped += 1
            if (outOfBoundsFlipped >= 4) break
          }
        }
        if (outOfBoundsFlipped >= 4) break
      }
      if (outOfBoundsFlipped >= 4) break
    }
  }

  return {
    refinedMaskU8: out,
    legalFlipped,
    outOfBoundsFlipped,
  }
}

async function pollJob(baseUrl, authHeaders, workspaceId, jobId) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const { status, body } = await httpJson(
      `${baseUrl}/v1/jobs/${encodeURIComponent(jobId)}?workspaceId=${encodeURIComponent(workspaceId)}`,
      { method: "GET", headers: authHeaders },
    )
    if (status !== 200 || !body?.ok) {
      throw new Error(`Failed to query job ${jobId}: ${body?.error?.message ?? status}`)
    }
    const job = body.data
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return job
    }
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`Timed out waiting for job ${jobId}.`)
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      url: { type: "string" },
      token: { type: "string" },
      workspace: { type: "string" },
      project: { type: "string" },
      volume: { type: "string" },
      segmentation: { type: "string" },
      segment: { type: "string" },
      draft: { type: "string" },
      "expected-head": { type: "string" },
      roi: { type: "string" },
      mode: { type: "string", default: "legal" },
      "idempotency-key": { type: "string" },
      "algorithm-name": { type: "string", default: "external-roi-intensity-refiner" },
      "algorithm-version": { type: "string", default: "1.2.0" },
    },
  })

  const baseUrl = (values.url || process.env.MS_SERVICE_URL || "").replace(/\/+$/, "")
  const token = values.token || process.env.MS_TOKEN || ""
  const workspaceId = values.workspace || process.env.MS_WORKSPACE_ID || ""
  const projectId = values.project || process.env.MS_PROJECT_ID || ""
  const mode = values.mode || "legal"

  if (!baseUrl || !token || !workspaceId || !projectId) {
    throw new Error("Required arguments: --url, --token, --workspace, --project.")
  }
  if (mode !== "legal" && mode !== "out-of-bounds") {
    throw new Error('--mode must be "legal" or "out-of-bounds".')
  }

  const sourceVolume = parsePinnedRef(values.volume || "", "volume")
  const sourceSegmentation = parsePinnedRef(values.segmentation || "", "segmentation")
  const expectedHead = parsePinnedRef(values["expected-head"] || "", "expected-head")
  const segmentId = (values.segment || "").trim()
  const draftId = (values.draft || "").trim()
  const authorizedRoiIjk = parseIntTuple(values.roi || "", 6, "roi")
  const idempotencyKey =
    (values["idempotency-key"] || "").trim() || `ext-alg-${mode}-${Date.now()}`

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-MS-Protocol-Version": "1",
  }

  // Step 1: Fetch pinned ROI input (for out-of-bounds mode, expand read ROI by 1 voxel when possible)
  let readRoiIjk = [...authorizedRoiIjk]
  if (mode === "out-of-bounds") {
    // Query volume grid dimensions first via revision metadata
    const volMeta = await httpJson(
      `${baseUrl}/v1/artifacts/${encodeURIComponent(sourceVolume.id)}/revisions/${sourceVolume.revision}?workspaceId=${encodeURIComponent(workspaceId)}&projectId=${encodeURIComponent(projectId)}`,
      { method: "GET", headers: authHeaders },
    )
    if (volMeta.status !== 200 || !volMeta.body?.ok) {
      throw new Error(`Could not inspect source volume: ${volMeta.body?.error?.message ?? volMeta.status}`)
    }
    const grid =
      volMeta.body.data.revision.payload.regularGrid ??
      volMeta.body.data.revision.payload.grid
    const [nx, ny, nz] = grid.dimensionsXYZ
    readRoiIjk = [
      Math.max(0, authorizedRoiIjk[0] - 1),
      Math.min(nx, authorizedRoiIjk[1] + 1),
      Math.max(0, authorizedRoiIjk[2] - 1),
      Math.min(ny, authorizedRoiIjk[3] + 1),
      Math.max(0, authorizedRoiIjk[4]),
      Math.min(nz, authorizedRoiIjk[5]),
    ]
  }

  const roiResp = await httpJson(`${baseUrl}/v1/operations/algorithm.readRoiInput`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      workspaceId,
      projectId,
      input: {
        sourceVolume,
        sourceSegmentation,
        segmentId,
        roiIjk: readRoiIjk,
        includeVolumeData: true,
        maskEncoding: "u8-base64",
      },
    }),
  })
  if (roiResp.status !== 200 || !roiResp.body?.ok) {
    process.stdout.write(`${JSON.stringify(roiResp.body, null, 2)}\n`)
    process.exitCode = 1
    return
  }

  const roiData = roiResp.body.data
  const volBytes = Buffer.from(roiData.volumeRoi.dataBase64, "base64")
  const maskBytes = Buffer.from(roiData.maskRoi.dataBase64, "base64")
  const volumeArr = readTypedVoxelArray(volBytes, roiData.volumeRoi.dtype)
  const maskArr = new Uint8Array(
    maskBytes.buffer,
    maskBytes.byteOffset,
    maskBytes.byteLength,
  )

  // Step 2: Execute external algorithm computation locally in this standalone process
  const { refinedMaskU8, legalFlipped, outOfBoundsFlipped } = refineMaskExternally({
    volumeArr,
    maskArr,
    dimsXYZ: roiData.roiDimensionsXYZ,
    offsetIjk: roiData.roiOffsetIjk,
    authorizedRoiIjk,
    mode,
  })
  const localComputedSha256 = createHash("sha256").update(refinedMaskU8).digest("hex")

  // Step 3: Create scoped expiring upload session & stream binary candidate mask
  const sessResp = await httpJson(`${baseUrl}/v1/uploads`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ workspaceId, projectId, ttlSeconds: 300 }),
  })
  if (sessResp.status !== 201 || !sessResp.body?.ok) {
    process.stdout.write(`${JSON.stringify(sessResp.body, null, 2)}\n`)
    process.exitCode = 1
    return
  }
  const uploadSession = sessResp.body.data
  const fileName = `candidate-${mode}.mask.u8`
  const stageRes = await fetch(
    `${baseUrl}/v1/uploads/${encodeURIComponent(uploadSession.uploadSessionId)}/files?workspaceId=${encodeURIComponent(workspaceId)}&projectId=${encodeURIComponent(projectId)}&fileName=${encodeURIComponent(fileName)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
        "X-MS-File-Name": fileName,
        "X-MS-Protocol-Version": "1",
      },
      body: refinedMaskU8,
    },
  )
  const stageBody = await stageRes.json()
  if (stageRes.status !== 201 || !stageBody?.ok) {
    process.stdout.write(`${JSON.stringify(stageBody, null, 2)}\n`)
    process.exitCode = 1
    return
  }
  const staged = stageBody.data

  // Step 4: Submit candidate via algorithm.submitResult
  const submitResp = await httpJson(`${baseUrl}/v1/operations/algorithm.submitResult`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      workspaceId,
      projectId,
      idempotencyKey,
      input: {
        upload: {
          uploadSessionId: uploadSession.uploadSessionId,
          fileName,
          expectedSha256: staged.file.sha256,
          expectedByteLength: staged.file.byteLength,
        },
        resultType: "local-mask-draft",
        declaredAlgorithm: {
          algorithmName: values["algorithm-name"],
          algorithmVersion: values["algorithm-version"],
          environment: `node-${process.version}-standalone-http-client`,
          parameters: {
            mode,
            intensityWindowHu: 250,
            connectivity: "6-face",
            legalFlipped,
            outOfBoundsFlipped,
          },
          description: `Standalone external ROI refinement (${mode} mode).`,
        },
        declaredInputs: {
          sourceVolume,
          sourceVolumeDigestSha256: roiData.sourceVolumeDigestSha256,
          sourceSegmentation,
          sourceSegmentationContentDigestSha256: roiData.sourceSegmentationContentDigestSha256,
          sourceSegmentLogicalMaskSha256: roiData.sourceSegmentLogicalMaskSha256,
          verifiedInputDigestSha256: roiData.verifiedInputDigestSha256,
        },
        targetGrid: roiData.sourceGrid,
        authorizedRoiIjk,
        maskPayload: {
          format: "raw-u8",
          dtype: "uint8",
          dimensionsXYZ: roiData.roiDimensionsXYZ,
          offsetIjk: roiData.roiOffsetIjk,
          storageOrder: "x-fastest",
          targetSegmentId: segmentId,
          draftId,
          expectedHead,
        },
      },
    }),
  })

  if (submitResp.status !== 202 || !submitResp.body?.ok) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: false,
          mode,
          stage: "submit-enqueue",
          httpStatus: submitResp.status,
          upload: {
            uploadSessionId: uploadSession.uploadSessionId,
            expiresAt: staged.expiresAt,
            measuredSha256: staged.file.sha256,
            localComputedSha256,
          },
          error: submitResp.body?.error ?? null,
        },
        null,
        2,
      )}\n`,
    )
    process.exitCode = submitResp.status === 403 ? 3 : 2
    return
  }

  // Step 5: Poll job until completion
  const job = await pollJob(baseUrl, authHeaders, workspaceId, submitResp.body.jobId)
  if (job.status !== "succeeded") {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: false,
          mode,
          stage: "job-terminal",
          jobId: job.jobId,
          jobStatus: job.status,
          upload: {
            uploadSessionId: uploadSession.uploadSessionId,
            expiresAt: staged.expiresAt,
            measuredSha256: staged.file.sha256,
            localComputedSha256,
          },
          error: job.error,
        },
        null,
        2,
      )}\n`,
    )
    process.exitCode = job.error?.code === "PERMISSION_DENIED" ? 3 : 2
    return
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        mode,
        jobId: job.jobId,
        replayed: Boolean(submitResp.body.replayed),
        roiInput: {
          roiIjk: roiData.roiIjk,
          roiOffsetIjk: roiData.roiOffsetIjk,
          roiDimensionsXYZ: roiData.roiDimensionsXYZ,
          verifiedInputDigestSha256: roiData.verifiedInputDigestSha256,
        },
        upload: {
          uploadSessionId: uploadSession.uploadSessionId,
          fileName,
          expiresAt: staged.expiresAt,
          measuredSha256: staged.file.sha256,
          measuredByteLength: staged.file.byteLength,
          localComputedSha256,
        },
        result: job.result,
        receipt: job.receipt,
      },
      null,
      2,
    )}\n`,
  )
}

main().catch((err) => {
  process.stderr.write(`[external-algorithm] error: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
})

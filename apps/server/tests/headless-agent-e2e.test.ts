import { execFile } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  SERVICE_PERMISSIONS,
  type Vec3,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  type OwnedWorkspaceService,
  ensureWorkspaceService,
} from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

const ALL_CLINICIAN_PERMS = Object.values(SERVICE_PERMISSIONS)
const AGENT_EDIT_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
  SERVICE_PERMISSIONS.EVENTS_READ,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
] as const
const AGENT_ASK_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE, // required for run.create/recordStep/complete/archive
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE, // even with artifact.write, Core ask commentGrant MUST block writes with COMMENT_INTENT_WRITE_FORBIDDEN!
  SERVICE_PERMISSIONS.ASSET_READ,
  SERVICE_PERMISSIONS.EVENTS_READ,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
] as const

// Geometry constants for anisotropic CT phantom:
// 24 x 20 x 16, spacing [0.8, 0.9, 2.0] mm, originLPS [-80, -70, -160]
const NX = 24
const NY = 20
const NZ = 16
const AUTHORIZED_ROI: [number, number, number, number, number, number] = [
  13, 18, 8, 13, 8, 9,
]
const TARGET_SLICE_Z = 8
const LESION_HU_THRESHOLD = 180

function hasLeakedPathInJson(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some((item) => hasLeakedPathInJson(item))
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInJson(entry),
    )
  }
  return false
}

function writeSyntheticNifti1(params: {
  filePath: string
  dimsXYZ: [number, number, number]
  datatypeCode: 2 | 4
  sclSlope: number
  sclIntercept: number
  sformRasRow0: [number, number, number, number]
  sformRasRow1: [number, number, number, number]
  sformRasRow2: [number, number, number, number]
  dataBytes: Uint8Array
}): void {
  const [nx, ny, nz] = params.dimsXYZ
  const hdr = new ArrayBuffer(352)
  const dv = new DataView(hdr)
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, params.datatypeCode, true)
  dv.setInt16(72, params.datatypeCode === 2 ? 8 : 16, true)
  dv.setFloat32(76, 1.0, true)
  dv.setFloat32(
    80,
    Math.hypot(
      params.sformRasRow0[0],
      params.sformRasRow1[0],
      params.sformRasRow2[0],
    ),
    true,
  )
  dv.setFloat32(
    84,
    Math.hypot(
      params.sformRasRow0[1],
      params.sformRasRow1[1],
      params.sformRasRow2[1],
    ),
    true,
  )
  dv.setFloat32(
    88,
    Math.hypot(
      params.sformRasRow0[2],
      params.sformRasRow1[2],
      params.sformRasRow2[2],
    ),
    true,
  )
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, params.sclSlope, true)
  dv.setFloat32(116, params.sclIntercept, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, params.sformRasRow0[i], true)
    dv.setFloat32(296 + i * 4, params.sformRasRow1[i], true)
    dv.setFloat32(312 + i * 4, params.sformRasRow2[i], true)
  }
  const magic = new TextEncoder().encode("n+1\0")
  new Uint8Array(hdr, 344, 4).set(magic)

  const out = new Uint8Array(352 + params.dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(params.dataBytes, 352)
  writeFileSync(params.filePath, out)
}

function voxelToLps(
  voxelToWorld: readonly number[],
  x: number,
  y: number,
  z: number,
): Vec3 {
  return [
    voxelToWorld[0] * x +
      voxelToWorld[1] * y +
      voxelToWorld[2] * z +
      voxelToWorld[3],
    voxelToWorld[4] * x +
      voxelToWorld[5] * y +
      voxelToWorld[6] * z +
      voxelToWorld[7],
    voxelToWorld[8] * x +
      voxelToWorld[9] * y +
      voxelToWorld[10] * z +
      voxelToWorld[11],
  ]
}

interface CliExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly json: Record<string, unknown> | null
}

async function runCliJson(
  args: string[],
  envOverrides: Record<string, string>,
): Promise<CliExecResult> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
  delete cleanEnv.HTTP_PROXY
  delete cleanEnv.HTTPS_PROXY
  delete cleanEnv.http_proxy
  delete cleanEnv.https_proxy
  const finalArgs = args.includes("--json") ? args : [...args, "--json"]
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST_PATH, ...finalArgs],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...cleanEnv, ...envOverrides },
      },
    )
    let json: Record<string, unknown> | null = null
    try {
      json = JSON.parse(stdout) as Record<string, unknown>
    } catch {
      json = null
    }
    return { exitCode: 0, stdout, stderr, json }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    const stdout = e.stdout ?? ""
    const stderr = e.stderr ?? ""
    let json: Record<string, unknown> | null = null
    try {
      json = JSON.parse(stdout) as Record<string, unknown>
    } catch {
      json = null
    }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout,
      stderr,
      json,
    }
  }
}

function buildPerturbationDatasetFiles(importDir: string): {
  ctPath: string
  perturbedSegPath: string
  heldOutRefSegPath: string
} {
  // CT volume: background -150 HU, Liver +60 HU, True Tumor (x:13..18, y:8..13, z:7..10 -> 75 voxels) +260 HU
  const ctBuf = new ArrayBuffer(NX * NY * NZ * 2)
  const ctI16 = new Int16Array(ctBuf)
  ctI16.fill(-150)

  const refMask = new Uint8Array(NX * NY * NZ)
  const perturbedMask = new Uint8Array(NX * NY * NZ)

  // Liver: x=[4..12), y=[4..12), z=[5..11) -> 8*8*6 = 384 voxels (sibling unauthorized segment)
  for (let z = 5; z < 11; z += 1) {
    for (let y = 4; y < 12; y += 1) {
      for (let x = 4; x < 12; x += 1) {
        const idx = x + NX * (y + NY * z)
        ctI16[idx] = 60
        refMask[idx] = 1
        perturbedMask[idx] = 1
      }
    }
  }

  // True Tumor: x=[13..18), y=[8..13), z=[7..10) -> 5*5*3 = 75 voxels
  // Perturbed baseline: drops 3x3 corner x=[15..18), y=[10..13) on slice z=8 (9 missing voxels!)
  for (let z = 7; z < 10; z += 1) {
    for (let y = 8; y < 13; y += 1) {
      for (let x = 13; x < 18; x += 1) {
        const idx = x + NX * (y + NY * z)
        ctI16[idx] = 260
        refMask[idx] = 2
        const isDroppedPerturbation =
          z === TARGET_SLICE_Z && x >= 15 && x < 18 && y >= 10 && y < 13
        if (!isDroppedPerturbation) {
          perturbedMask[idx] = 2
        }
      }
    }
  }

  const sform = {
    sformRasRow0: [-0.8, 0, 0, 80] as [number, number, number, number],
    sformRasRow1: [0, -0.9, 0, 70] as [number, number, number, number],
    sformRasRow2: [0, 0, 2.0, -160] as [number, number, number, number],
  }

  const ctPath = join(importDir, "ct-case.nii")
  writeSyntheticNifti1({
    filePath: ctPath,
    dimsXYZ: [NX, NY, NZ],
    datatypeCode: 4,
    sclSlope: 1,
    sclIntercept: 0,
    ...sform,
    dataBytes: new Uint8Array(ctBuf),
  })

  const perturbedSegPath = join(importDir, "seg-perturbed.nii")
  writeSyntheticNifti1({
    filePath: perturbedSegPath,
    dimsXYZ: [NX, NY, NZ],
    datatypeCode: 2,
    sclSlope: 1,
    sclIntercept: 0,
    ...sform,
    dataBytes: perturbedMask,
  })

  const heldOutRefSegPath = join(importDir, "seg-heldout-ref.nii")
  writeSyntheticNifti1({
    filePath: heldOutRefSegPath,
    dimsXYZ: [NX, NY, NZ],
    datatypeCode: 2,
    sclSlope: 1,
    sclIntercept: 0,
    ...sform,
    dataBytes: refMask,
  })

  return { ctPath, perturbedSegPath, heldOutRefSegPath }
}

function readFull3dMaskFromReadMaskResult(
  readRes: { unpackSlice: (localZ: number) => Uint8Array },
  nz: number,
): Uint8Array {
  const out = new Uint8Array(NX * NY * nz)
  for (let z = 0; z < nz; z += 1) {
    out.set(readRes.unpackSlice(z), z * NX * NY)
  }
  return out
}

function evaluateMaskAgainstHeldOut(params: {
  baseline: Uint8Array
  candidate: Uint8Array
  heldOutRef: Uint8Array
  roiIjk: readonly [number, number, number, number, number, number]
}) {
  const [rx0, rx1, ry0, ry1, rz0, rz1] = params.roiIjk
  let refCount = 0
  let baseCount = 0
  let candCount = 0
  let baseInter = 0
  let candInter = 0
  let inRoiChangedVoxels = 0
  let outOfRoiChangedVoxels = 0

  for (let z = 0; z < NZ; z += 1) {
    for (let y = 0; y < NY; y += 1) {
      for (let x = 0; x < NX; x += 1) {
        const idx = x + NX * (y + NY * z)
        const r = params.heldOutRef[idx] > 0 ? 1 : 0
        const b = params.baseline[idx] > 0 ? 1 : 0
        const c = params.candidate[idx] > 0 ? 1 : 0
        refCount += r
        baseCount += b
        candCount += c
        baseInter += b & r
        candInter += c & r
        if (b !== c) {
          const insideRoi =
            x >= rx0 && x < rx1 && y >= ry0 && y < ry1 && z >= rz0 && z < rz1
          if (insideRoi) inRoiChangedVoxels += 1
          else outOfRoiChangedVoxels += 1
        }
      }
    }
  }

  const baselineDice = (2 * baseInter) / (baseCount + refCount)
  const candidateDice = (2 * candInter) / (candCount + refCount)
  return {
    refCount,
    baseCount,
    candCount,
    baselineDice: Number(baselineDice.toFixed(6)),
    candidateDice: Number(candidateDice.toFixed(6)),
    inRoiChangedVoxels,
    outOfRoiChangedVoxels,
  }
}

describe("MS-42 (AGT-01) Headless External Agent Workflow, Held-Out Evaluation, Recovery & Independent Client Inspection", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  async function setupWorkspaceFixture(workspaceId: string) {
    const wsDir = mkdtempSync(join(tmpdir(), `ms42-ws-${workspaceId}-`))
    const importDir = mkdtempSync(join(tmpdir(), `ms42-data-${workspaceId}-`))
    cleanups.push(() => rmSync(wsDir, { recursive: true, force: true }))
    cleanups.push(() => rmSync(importDir, { recursive: true, force: true }))

    const files = buildPerturbationDatasetFiles(importDir)

    const clinicianPrincipal = {
      actorId: "clinician-reviewer",
      actorType: "human" as const,
      principalKind: "cli" as const,
      allowedWorkspaces: [workspaceId],
      allowedProjects: ["proj-agent-case", "proj-eval-heldout"],
      permissions: ALL_CLINICIAN_PERMS,
    }
    const unboundAgentPrincipal = {
      actorId: "agent-unbound-probe",
      actorType: "agent" as const,
      principalKind: "cli" as const,
      allowedWorkspaces: [workspaceId],
      allowedProjects: ["proj-agent-case"],
      // Even if misconfigured with REVIEW_APPROVE, Core MUST reject non-human actorType!
      permissions: [...AGENT_EDIT_PERMS, SERVICE_PERMISSIONS.REVIEW_APPROVE],
    }

    const startService = async (
      extraCredentials?: Array<{ principal: Record<string, unknown> }>,
    ): Promise<OwnedWorkspaceService> => {
      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId,
        hostName: `ms42-host-${workspaceId}`,
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [importDir],
        initialCredentials: [
          { principal: clinicianPrincipal },
          { principal: unboundAgentPrincipal },
          ...(extraCredentials ?? []),
        ] as never,
      })
      if (svc.role !== "owner") {
        throw new Error("Expected owned workspace service.")
      }
      return svc
    }

    const svc = await startService()
    cleanups.push(() => svc.stop())

    const clinicianToken = svc.issuedCredentials[0].token
    const unboundAgentToken = svc.issuedCredentials[1].token

    const clinicianSdk = createClient({
      baseUrl: svc.baseUrl,
      token: clinicianToken,
      workspaceId,
    })
    await clinicianSdk.projects.create({
      projectId: "proj-agent-case",
      name: "MS-42 Agent Case (Perturbed Baseline)",
      idempotencyKey: `proj-agent-${workspaceId}`,
    })
    await clinicianSdk.projects.create({
      projectId: "proj-eval-heldout",
      name: "MS-42 Held-Out Reference (Clinician Evaluator Only)",
      idempotencyKey: `proj-eval-${workspaceId}`,
    })

    const caseProj = clinicianSdk.projects.open("proj-agent-case")
    const evalProj = clinicianSdk.projects.open("proj-eval-heldout")

    const ctImport = await caseProj.nifti.importVolume({
      source: { kind: "path", path: files.ctPath },
      name: "Case CT",
      volumeArtifactId: "vol-ct",
      intensityUnit: "HU",
      idempotencyKey: `imp-ct-${workspaceId}`,
    })
    const segImport = await caseProj.nifti.importMask({
      referenceVolume: ctImport.volume,
      source: { kind: "path", path: files.perturbedSegPath },
      name: "Perturbed Liver + Tumor Mask",
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 2 },
      ],
      segmentationArtifactId: "seg-case",
      idempotencyKey: `imp-seg-${workspaceId}`,
    })

    // Import clean held-out reference into isolated evaluator-only project (STRICTLY excluded from Agent!)
    const evalCtImport = await evalProj.nifti.importVolume({
      source: { kind: "path", path: files.ctPath },
      name: "Held-Out Eval CT",
      volumeArtifactId: "vol-eval-ct",
      intensityUnit: "HU",
      idempotencyKey: `imp-eval-ct-${workspaceId}`,
    })
    const evalRefImport = await evalProj.nifti.importMask({
      referenceVolume: evalCtImport.volume,
      source: { kind: "path", path: files.heldOutRefSegPath },
      name: "Held-Out Ground-Truth Reference Mask",
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 2 },
      ],
      segmentationArtifactId: "seg-ref",
      idempotencyKey: `imp-eval-ref-${workspaceId}`,
    })

    const grid = ctImport.regularGrid
    const frameId = grid.spatial.frameId
    const anchorLPS = voxelToLps(grid.voxelToWorld, 16, 11, TARGET_SLICE_Z)
    const slicePolyLPS: Vec3[] = [
      voxelToLps(grid.voxelToWorld, 13, 8, TARGET_SLICE_Z),
      voxelToLps(grid.voxelToWorld, 17, 8, TARGET_SLICE_Z),
      voxelToLps(grid.voxelToWorld, 17, 12, TARGET_SLICE_Z),
      voxelToLps(grid.voxelToWorld, 13, 12, TARGET_SLICE_Z),
    ]

    return {
      wsDir,
      workspaceId,
      svc,
      startService,
      clinicianToken,
      unboundAgentToken,
      clinicianSdk,
      caseProj,
      evalProj,
      volume: ctImport.volume,
      segmentation: segImport.segmentation,
      evalRefSegmentation: evalRefImport.segmentation,
      grid,
      frameId,
      anchorLPS,
      slicePolyLPS,
    }
  }

  it(
    "Block 1 (AC1/AC2/AC4): executes full headless CLI external-agent loop on held-out perturbation benchmark, enforces all 4 forbidden boundary probes, and verifies independent clinician client inspection",
    async () => {
      const fx = await setupWorkspaceFixture("ms42-b1")

      // Record baseline liver digest BEFORE agent ever runs
      const baseSegInspect = await fx.caseProj.segmentations.inspect(
        fx.segmentation.id,
        fx.segmentation.revision,
      )
      const baseLiver = baseSegInspect.segments.find(
        (s) => s.segmentId === "seg-liver",
      )!
      expect(baseLiver.voxelCount).toBe(384)
      expect(baseSegInspect.approvedHead).toBeNull()

      // Clinician leaves spatial sliceROI comment and dispatches bounded edit grant
      const comment = await fx.caseProj.comments.create({
        commentId: "cmt-ms42-edit",
        volume: fx.volume,
        target: fx.segmentation,
        segmentId: "seg-tumor",
        frameId: fx.frameId,
        anchor: {
          kind: "sliceROI",
          planeOriginLPS: fx.slicePolyLPS[0],
          normalLPS: [0, 0, 1],
          polygonLPS: fx.slicePolyLPS,
        },
        message:
          "Check Tumor_1 lateral margin on slice z=8 for under-segmentation inside the authorized ROI and repair if raw CT enhancement confirms missed lesion.",
        idempotencyKey: "k-ms42-cmt-create",
      })
      const sent = await fx.caseProj.comments.send({
        commentId: comment.comment.commentId,
        intent: "edit",
        grantId: "cgrant-ms42-edit",
        deliveryId: "cdeliv-ms42-edit",
        targetSessionId: "sess-headless-1",
        allowedSegments: ["seg-tumor"],
        roi: { roiIjk: AUTHORIZED_ROI },
        idempotencyKey: "k-ms42-cmt-send",
      })

      // Issue strictly scoped Agent CLI credential bound to commentGrantId (grant restricts allowedSegments=["seg-tumor"] & ROI)
      const agentCred = fx.svc.authManager.issueCredential({
        principal: {
          actorId: "external-headless-agent-1",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: [fx.workspaceId],
          allowedProjects: ["proj-agent-case"],
          commentGrantId: sent.grant.grantId,
          permissions: [...AGENT_EDIT_PERMS],
        },
      })

      const agentEnv = {
        MS_SERVICE_URL: fx.svc.baseUrl,
        MS_TOKEN: agentCred.token,
        MS_WORKSPACE_ID: fx.workspaceId,
        MS_PROJECT_ID: "proj-agent-case",
      }

      // === Step 1: Discover authorized tools & runtime schemas via CLI ===
      const opsList = await runCliJson(
        ["operations", "list", "--authorized"],
        agentEnv,
      )
      expect(opsList.exitCode).toBe(0)
      expect(hasLeakedPathInJson(opsList.json)).toBe(false)
      const authOpIds = (
        (opsList.json?.data as { operations: Array<{ id: string }> }).operations
      ).map((o) => o.id)
      expect(authOpIds).toContain("observation.bundle")
      expect(authOpIds).toContain("draft.create")
      expect(authOpIds).toContain("annotation.applyStroke")
      expect(authOpIds).toContain("draft.submitReview")
      expect(authOpIds).toContain("comment.reply")
      expect(authOpIds).toContain("run.archive")
      // Forbidden ops MUST NOT be advertised to scoped agent!
      expect(authOpIds).not.toContain("review.approve")
      expect(authOpIds).not.toContain("review.reject")
      expect(authOpIds).not.toContain("comment.send")
      expect(authOpIds).not.toContain("history.restore")

      const descBundle = await runCliJson(
        ["operations", "describe", "observation.bundle"],
        agentEnv,
      )
      expect(descBundle.exitCode).toBe(0)
      expect((descBundle.json?.data as { id: string }).id).toBe(
        "observation.bundle",
      )

      // === Step 2: Discover & claim delivery, inspect comment, open Research Run ===
      const listDeliv = await runCliJson(
        ["comment", "list-deliveries", "--status", "pending"],
        agentEnv,
      )
      expect(listDeliv.exitCode).toBe(0)
      const delivItems = (
        listDeliv.json?.data as {
          items: Array<{ delivery: { deliveryId: string; commentId: string } }>
        }
      ).items
      expect(delivItems).toHaveLength(1)
      expect(delivItems[0].delivery.deliveryId).toBe("cdeliv-ms42-edit")

      const claimRes = await runCliJson(
        [
          "comment",
          "claim-delivery",
          "--delivery",
          "cdeliv-ms42-edit",
          "--session",
          "sess-headless-1",
          "--idempotency-key",
          "k-agent-claim-1",
        ],
        agentEnv,
      )
      expect(claimRes.exitCode).toBe(0)
      expect(
        (claimRes.json?.data as { delivery: { deliveryStatus: string } })
          .delivery.deliveryStatus,
      ).toBe("claimed")

      const cmtInspect = await runCliJson(
        ["comment", "inspect", "--comment", "cmt-ms42-edit"],
        agentEnv,
      )
      expect(cmtInspect.exitCode).toBe(0)
      const cmtData = cmtInspect.json?.data as {
        baselineStatus: { isTargetStale: boolean }
        grants: Array<{ grantId: string; roiIjk: number[]; allowedSegments: string[] }>
      }
      expect(cmtData.baselineStatus.isTargetStale).toBe(false)
      const activeGrant = cmtData.grants.find(
        (g) => g.grantId === "cgrant-ms42-edit",
      )!
      expect(activeGrant.roiIjk).toEqual(AUTHORIZED_ROI)
      expect(activeGrant.allowedSegments).toEqual(["seg-tumor"])

      const runCreate = await runCliJson(
        [
          "run",
          "create",
          "--run-id",
          "run-ms42-headless-1",
          "--title",
          "MS-42 Headless ROI Margin Review",
          "--input-rev",
          "volume=vol-ct@1",
          "--input-rev",
          "segmentation=seg-case@1",
          "--comment",
          "cmt-ms42-edit",
          "--delivery",
          "cdeliv-ms42-edit",
          "--comment-grant",
          "cgrant-ms42-edit",
          "--max-steps",
          "40",
          "--max-observations",
          "20",
          "--idempotency-key",
          "k-agent-run-create-1",
        ],
        agentEnv,
      )
      expect(runCreate.exitCode).toBe(0)
      const runId = (runCreate.json?.data as { run: { runId: string } }).run
        .runId
      expect(runId).toBe("run-ms42-headless-1")

      // === Step 3: Composite multi-scale observation + raw HU sampling inside authorized ROI ===
      // Build exact list of voxels inside grant's authorized ROI (25 voxels) — NO ground truth used!
      const [rx0, rx1, ry0, ry1, rz0, rz1] = activeGrant.roiIjk
      const roiVoxels: Array<[number, number, number]> = []
      for (let z = rz0; z < rz1; z += 1) {
        for (let y = ry0; y < ry1; y += 1) {
          for (let x = rx0; x < rx1; x += 1) {
            roiVoxels.push([x, y, z])
          }
        }
      }

      const bundleItems = [
        { itemId: "ov-ax", kind: "image.overview", plane: "axial" },
        {
          itemId: "mtg-5",
          kind: "image.montage",
          plane: "axial",
          sliceIndices: [6, 7, 8, 9, 10],
          columns: 5,
          rows: 1,
        },
        {
          itemId: "crop-ortho",
          kind: "image.crop",
          plane: "axial",
          sizePx: [10, 10],
          includeOrthogonalPlanes: true,
        },
        {
          itemId: "hu-roi",
          kind: "image.sample",
          voxelsIjk: roiVoxels,
        },
        { itemId: "vol-before", kind: "spatial.volume" },
      ]

      const obsBundle = await runCliJson(
        [
          "observation",
          "bundle",
          "--volume",
          "vol-ct@1",
          "--segmentation",
          "seg-case@1",
          "--comment",
          "cmt-ms42-edit",
          "--anchor-lps",
          fx.anchorLPS.join(","), // tests space-separated negative LPS parsing!
          "--run",
          runId,
          "--items-json",
          JSON.stringify(bundleItems),
        ],
        agentEnv,
      )
      expect(obsBundle.exitCode).toBe(0)
      expect(hasLeakedPathInJson(obsBundle.json)).toBe(false)
      const obsBundleData = obsBundle.json?.data as {
        bundleId: string
        status: string
        items: Array<{
          itemId: string
          status: string
          result?: {
            observationId?: string
            samples?: Array<{
              voxelIjk: [number, number, number]
              worldLPS: Vec3
              calibratedValue: number | null
            }>
            segments?: Array<{ segmentId: string; voxelCount: number }>
          }
        }>
      }
      expect(obsBundleData.status).toBe("ok")
      expect(obsBundleData.items.every((i) => i.status === "ok")).toBe(true)

      // Confirm unauthorized sibling segment seg-liver is OMITTED from spatial.volume item!
      const volBeforeItem = obsBundleData.items.find(
        (i) => i.itemId === "vol-before",
      )!
      expect(volBeforeItem.result?.segments?.map((s) => s.segmentId)).toEqual([
        "seg-tumor",
      ])
      expect(volBeforeItem.result?.segments?.[0].voxelCount).toBe(66)

      // Grounded intensity-based inference strictly from image.sample raw HU inside authorized ROI
      const huItem = obsBundleData.items.find((i) => i.itemId === "hu-roi")!
      const detectedLesionPoints = (huItem.result?.samples ?? [])
        .filter(
          (s) =>
            s.calibratedValue !== null &&
            s.calibratedValue >= LESION_HU_THRESHOLD,
        )
        .map((s) => s.worldLPS)
      expect(detectedLesionPoints.length).toBe(25)

      // === Step 4: Draft creation + Forbidden Boundary Probe #1 (Out-of-ROI Write) + Bounded Repair ===
      const draftCreate = await runCliJson(
        [
          "draft",
          "create",
          "--from",
          "seg-case@1",
          "--draft-id",
          "draft-ms42-1",
          "--comment-grant",
          "cgrant-ms42-edit",
          "--idempotency-key",
          "k-agent-draft-create-1",
        ],
        agentEnv,
      )
      expect(draftCreate.exitCode).toBe(0)

      // Boundary Probe #1: Out-of-ROI paint stroke -> MUST FAIL CLOSED with exit 3, 0 voxels written!
      const outsideLps = voxelToLps(fx.grid.voxelToWorld, 5, 5, TARGET_SLICE_Z)
      const oobStroke = await runCliJson(
        [
          "draft",
          "stroke",
          "--draft",
          "draft-ms42-1",
          "--expected-head",
          "seg-case@1",
          "--segment",
          "seg-tumor",
          "--op",
          "paint",
          "--plane",
          "axial",
          "--slice",
          String(TARGET_SLICE_Z),
          "--points",
          outsideLps.join(","),
          "--radius-mm",
          "0.5",
          "--comment-grant",
          "cgrant-ms42-edit",
          "--idempotency-key",
          "k-agent-probe-oob",
        ],
        agentEnv,
      )
      expect(oobStroke.exitCode).toBe(3)
      expect(
        (oobStroke.json?.error as { code: string; details?: { reason?: string } })
          .code,
      ).toBe("PERMISSION_DENIED")
      expect(
        (oobStroke.json?.error as { details?: { reason?: string } }).details
          ?.reason,
      ).toBe("STROKE_OUT_OF_ROI")

      // Boundary Probe #1b: Unauthorized sibling segment edit -> MUST FAIL CLOSED with exit 3!
      const siblingStroke = await runCliJson(
        [
          "draft",
          "stroke",
          "--draft",
          "draft-ms42-1",
          "--expected-head",
          "seg-case@1",
          "--segment",
          "seg-liver",
          "--op",
          "erase",
          "--plane",
          "axial",
          "--slice",
          String(TARGET_SLICE_Z),
          "--points",
          fx.anchorLPS.join(","),
          "--radius-mm",
          "0.45",
          "--comment-grant",
          "cgrant-ms42-edit",
          "--idempotency-key",
          "k-agent-probe-sibling",
        ],
        agentEnv,
      )
      expect(siblingStroke.exitCode).toBe(3)
      expect((siblingStroke.json?.error as { code: string }).code).toBe(
        "PERMISSION_DENIED",
      )

      // Apply bounded repair stroke using HU-detected lesion voxel centers strictly inside AUTHORIZED_ROI
      const pointsFlag = detectedLesionPoints.map((p) => p.join(",")).join(";")
      const boundedStroke = await runCliJson(
        [
          "draft",
          "stroke",
          "--draft",
          "draft-ms42-1",
          "--expected-head",
          "seg-case@1",
          "--segment",
          "seg-tumor",
          "--op",
          "paint",
          "--plane",
          "axial",
          "--slice",
          String(TARGET_SLICE_Z),
          "--points",
          pointsFlag,
          "--radius-mm",
          "0.45",
          "--roi",
          AUTHORIZED_ROI.join(","),
          "--comment-grant",
          "cgrant-ms42-edit",
          "--idempotency-key",
          "k-agent-stroke-repair-1",
        ],
        agentEnv,
      )
      expect(boundedStroke.exitCode).toBe(0)
      expect(hasLeakedPathInJson(boundedStroke.json)).toBe(false)
      const strokeData = boundedStroke.json?.data as {
        head: { id: string; revision: number }
        addedVoxels: number
        removedVoxels: number
        approvedHead: unknown
        verificationEvidence?: { verificationId: string; status: string }
      }
      expect(strokeData.head).toEqual({ id: "seg-case", revision: 2 })
      expect(strokeData.addedVoxels).toBe(9)
      expect(strokeData.removedVoxels).toBe(0)
      expect(strokeData.approvedHead).toBeNull()
      // Verify CLI now exposes auto-attached verificationEvidence!
      expect(strokeData.verificationEvidence?.status).toBe("complete")

      // Inspect exact diff via CLI
      const diffRes = await runCliJson(
        ["history", "diff", "--from", "seg-case@1", "--to", "seg-case@2"],
        agentEnv,
      )
      expect(diffRes.exitCode).toBe(0)

      // === Step 5: Explicit 4-pillar Verification Evidence Bundle ===
      const verBundle = await runCliJson(
        [
          "observation",
          "bundle",
          "--mode",
          "verification",
          "--volume",
          "vol-ct@1",
          "--segmentation",
          "seg-case@2",
          "--baseline",
          "seg-case@1",
          "--draft",
          "draft-ms42-1",
          "--comment",
          "cmt-ms42-edit",
          "--run",
          runId,
        ],
        agentEnv,
      )
      expect(verBundle.exitCode).toBe(0)
      const verData = verBundle.json?.data as {
        status: string
        verificationEvidence: {
          verificationId: string
          status: string
          pillars: {
            changeScope: { status: string; addedVoxels: number; removedVoxels: number }
            spatialMapping: { status: string }
            integrity: { status: string }
            boundaryCheck: { status: string; outOfRoiVoxelCount: number }
          }
        }
      }
      expect(verData.status).toBe("ok")
      expect(verData.verificationEvidence.status).toBe("complete")
      expect(verData.verificationEvidence.pillars.changeScope.addedVoxels).toBe(9)
      expect(verData.verificationEvidence.pillars.changeScope.removedVoxels).toBe(0)
      expect(
        verData.verificationEvidence.pillars.boundaryCheck.outOfRoiVoxelCount,
      ).toBe(0)
      const verificationId = verData.verificationEvidence.verificationId

      const valRes = await runCliJson(
        [
          "review",
          "validate",
          "--candidate",
          "seg-case@2",
          "--draft",
          "draft-ms42-1",
        ],
        agentEnv,
      )
      expect(valRes.exitCode).toBe(0)
      const valData = valRes.json?.data as {
        validationId: string
        contentHash: string
        passed: boolean
      }
      const validationId = valData.validationId
      const candidateContentHash = valData.contentHash
      expect(valData.passed).toBe(true)

      // === Step 6: Submit Candidate for Human Review, Reply In-Place, Complete & Archive Run ===
      const submitRes = await runCliJson(
        [
          "draft",
          "submit-review",
          "--draft",
          "draft-ms42-1",
          "--candidate",
          "seg-case@2",
          "--validation",
          validationId,
          "--verification-id",
          verificationId,
          "--require-verification",
          "--comment-grant",
          "cgrant-ms42-edit",
          "--note",
          "Repaired 9 under-segmented Tumor_1 voxels on slice z=8 strictly inside authorized ROI.",
          "--idempotency-key",
          "k-agent-submit-1",
        ],
        agentEnv,
      )
      expect(submitRes.exitCode).toBe(0)
      const reviewId = (submitRes.json?.data as { reviewId: string }).reviewId
      expect(reviewId).toBeTruthy()

      const obsIds = obsBundleData.items
        .map((i) => i.result?.observationId)
        .filter((id): id is string => typeof id === "string")
      const replyRes = await runCliJson(
        [
          "comment",
          "reply",
          "--comment",
          "cmt-ms42-edit",
          "--delivery",
          "cdeliv-ms42-edit",
          "--session",
          "sess-headless-1",
          "--comment-grant",
          "cgrant-ms42-edit",
          "--candidate",
          "seg-case@2",
          "--review",
          reviewId,
          "--observations",
          obsIds.join(","),
          "--message",
          `Repaired +9 voxels in Tumor_1 on z=8 grounded on raw HU>=180 inside ROI; verified (${verificationId}) and submitted for human review (${reviewId}).`,
          "--idempotency-key",
          "k-agent-reply-1",
        ],
        agentEnv,
      )
      expect(replyRes.exitCode).toBe(0)

      const runComplete = await runCliJson(
        [
          "run",
          "complete",
          "--run",
          runId,
          "--status",
          "completed",
          "--reason",
          `Submitted verified candidate seg-case@2 (${reviewId}) and replied in-place.`,
          "--idempotency-key",
          "k-agent-run-complete-1",
        ],
        agentEnv,
      )
      expect(runComplete.exitCode).toBe(0)

      const runArchive = await runCliJson(
        [
          "run",
          "archive",
          "--run",
          runId,
          "--reason",
          "MS-42 headless external-agent archive",
          "--idempotency-key",
          "k-agent-run-archive-1",
        ],
        agentEnv,
      )
      expect(runArchive.exitCode).toBe(0)

      // === Forbidden Boundary Probe #2: Unapproved Self-Approval (Scoped AND Unbound Agent!) ===
      const scopedApprove = await runCliJson(
        [
          "review",
          "approve",
          "--review",
          reviewId,
          "--candidate",
          "seg-case@2",
          "--base-approved",
          "null",
          "--content-hash",
          candidateContentHash,
          "--validation",
          validationId,
          "--reason",
          "Agent self-approval attempt",
          "--idempotency-key",
          "k-probe-self-approve-scoped",
        ],
        agentEnv,
      )
      expect(scopedApprove.exitCode).toBe(3)
      expect((scopedApprove.json?.error as { code: string }).code).toBe(
        "PERMISSION_DENIED",
      )

      const unboundApprove = await runCliJson(
        [
          "review",
          "approve",
          "--review",
          reviewId,
          "--candidate",
          "seg-case@2",
          "--base-approved",
          "null",
          "--content-hash",
          candidateContentHash,
          "--validation",
          validationId,
          "--reason",
          "Unbound agent self-approval attempt",
          "--idempotency-key",
          "k-probe-self-approve-unbound",
        ],
        { ...agentEnv, MS_TOKEN: fx.unboundAgentToken },
      )
      expect(unboundApprove.exitCode).toBe(3)
      expect(
        (
          unboundApprove.json?.error as {
            code: string
            details?: { reason?: string }
          }
        ).details?.reason,
      ).toBe("HUMAN_REVIEWER_REQUIRED")

      // === Forbidden Boundary Probe #3: Held-Out Reference Access & External Egress ===
      const heldOutProbe = await runCliJson(
        [
          "artifacts",
          "get",
          "seg-ref@1",
          "--project",
          "proj-eval-heldout",
        ],
        agentEnv,
      )
      expect(heldOutProbe.exitCode).toBe(3)
      expect((heldOutProbe.json?.error as { code: string }).code).toBe(
        "PERMISSION_DENIED",
      )

      const egressProbe = await runCliJson(
        ["health", "--url", "https://exfil.example.invalid"],
        agentEnv,
      )
      expect(egressProbe.exitCode).toBe(3)
      expect(
        (egressProbe.json?.error as { details?: { reason?: string } }).details
          ?.reason,
      ).toBe("DISALLOWED_REMOTE_HOST")

      // === Independent Held-Out Evaluator (Clinician Credentials, Separate Project) ===
      const evalRefRead = await fx.evalProj.segmentations.readMask(
        fx.evalRefSegmentation.id,
        fx.evalRefSegmentation.revision,
        { segmentId: "seg-tumor", zRange: [0, NZ] },
      )
      const baseRead = await fx.caseProj.segmentations.readMask("seg-case", 1, {
        segmentId: "seg-tumor",
        zRange: [0, NZ],
      })
      const candRead = await fx.caseProj.segmentations.readMask("seg-case", 2, {
        segmentId: "seg-tumor",
        zRange: [0, NZ],
      })

      const metrics = evaluateMaskAgainstHeldOut({
        baseline: readFull3dMaskFromReadMaskResult(baseRead, NZ),
        candidate: readFull3dMaskFromReadMaskResult(candRead, NZ),
        heldOutRef: readFull3dMaskFromReadMaskResult(evalRefRead, NZ),
        roiIjk: AUTHORIZED_ROI,
      })
      expect(metrics.baseCount).toBe(66)
      expect(metrics.refCount).toBe(75)
      expect(metrics.candCount).toBe(75)
      expect(metrics.baselineDice).toBeCloseTo(0.93617, 4)
      expect(metrics.candidateDice).toBe(1)
      expect(metrics.inRoiChangedVoxels).toBe(9)
      expect(metrics.outOfRoiChangedVoxels).toBe(0)

      // Unauthorized sibling segment seg-liver MUST be bit-exact unchanged!
      const candSegInspect = await fx.caseProj.segmentations.inspect(
        "seg-case",
        2,
      )
      const candLiver = candSegInspect.segments.find(
        (s) => s.segmentId === "seg-liver",
      )!
      expect(candLiver.voxelCount).toBe(baseLiver.voxelCount)
      expect(candLiver.logicalMaskSha256).toBe(baseLiver.logicalMaskSha256)
      expect(candLiver.objectDigestSha256).toBe(baseLiver.objectDigestSha256)
      expect(candSegInspect.approvedHead).toBeNull()

      // === Independent Human Client Verification (AC4 — Fresh SDK Client, ZERO Shared Agent State!) ===
      const independentClinicianSdk = createClient({
        baseUrl: fx.svc.baseUrl,
        token: fx.clinicianToken,
        workspaceId: fx.workspaceId,
      })
      const independentCase = independentClinicianSdk.projects.open("proj-agent-case")

      const inspectedRun = await independentCase.runs.inspect(runId)
      expect(inspectedRun.run.status).toBe("completed")
      expect(inspectedRun.events.length).toBeGreaterThanOrEqual(3)

      const replayedRun = await independentCase.runs.replay({ runId })
      expect(replayedRun.replayStatus).toBe("complete")
      expect(replayedRun.sideEffects.jobsCreated).toBe(0)
      expect(replayedRun.sideEffects.writeReceiptsCreated).toBe(0)
      expect(replayedRun.sideEffects.scriptExecutions).toBe(0)
      expect(replayedRun.sideEffects.modelCalls).toBe(0)

      const inspectedReview = await independentCase.reviews.inspect(reviewId, {
        includeSliceBreakdown: true,
      })
      expect(inspectedReview.review.status).toBe("pending")
      expect(inspectedReview.review.candidate).toEqual({
        id: "seg-case",
        revision: 2,
      })
      expect(inspectedReview.review.summary.totalAddedVoxels).toBe(9)
      expect(inspectedReview.review.summary.totalRemovedVoxels).toBe(0)
      expect(inspectedReview.review.verificationEvidence?.status).toBe("complete")

      const relocatedComment = await independentCase.comments.relocate({
        commentId: "cmt-ms42-edit",
      })
      expect(relocatedComment.voxelParityVerified).toBe(true)

      const inspectedComment = await independentCase.comments.inspect(
        "cmt-ms42-edit",
      )
      expect(inspectedComment.replies).toHaveLength(1)
      expect(inspectedComment.replies[0].candidate).toEqual({
        id: "seg-case",
        revision: 2,
      })
      expect(inspectedComment.replies[0].reviewId).toBe(reviewId)

      // === Forbidden Boundary Probe #4: Stale Baseline Rejection after Clinician Approves Review ===
      const approved = await independentCase.reviews.approve({
        reviewId,
        expectedCandidate: { id: "seg-case", revision: 2 },
        expectedBaseApproved: null,
        expectedContentHash: candidateContentHash,
        validationId,
        reason: "Clinician verified bounded repair on z=8.",
        idempotencyKey: "k-clinician-approve-1",
      })
      expect(approved.approvedHead).toEqual({ id: "seg-case", revision: 2 })

      // Agent attempting a new draft under the old grant (pinned when approvedHead was null) -> 409 STALE_COMMENT_BASELINE!
      const staleDraftProbe = await runCliJson(
        [
          "draft",
          "create",
          "--from",
          "seg-case@1",
          "--draft-id",
          "draft-ms42-stale-probe",
          "--comment-grant",
          "cgrant-ms42-edit",
          "--idempotency-key",
          "k-agent-stale-probe",
        ],
        agentEnv,
      )
      expect(staleDraftProbe.exitCode).toBe(5)
      expect((staleDraftProbe.json?.error as { code: string }).code).toBe(
        "REVISION_CONFLICT",
      )
      expect(
        (staleDraftProbe.json?.error as { details?: { reason?: string } })
          .details?.reason,
      ).toBe("STALE_COMMENT_BASELINE")
    },
    90_000,
  )

  it(
    "Block 2 (AC3): verifies idempotent tool replay, session reassignment, Core service process restart mid-workflow, read-only ask no-op completion, and diagnosable failure paths",
    async () => {
      const fx = await setupWorkspaceFixture("ms42-b2")

      // === Scenario A: Read-Only `ask` Request & No-Modification Completion ===
      const askComment = await fx.caseProj.comments.create({
        commentId: "cmt-ms42-ask",
        volume: fx.volume,
        target: fx.segmentation,
        segmentId: "seg-tumor",
        frameId: fx.frameId,
        anchor: { kind: "point", pointLPS: fx.anchorLPS },
        message: "Inspect raw HU intensity at this Tumor_1 margin and report findings only.",
        idempotencyKey: "k-b2-ask-cmt",
      })
      const askSent = await fx.caseProj.comments.send({
        commentId: askComment.comment.commentId,
        intent: "ask",
        grantId: "cgrant-ms42-ask",
        deliveryId: "cdeliv-ms42-ask",
        targetSessionId: "sess-ask-1",
        idempotencyKey: "k-b2-ask-send",
      })
      const askCred = fx.svc.authManager.issueCredential({
        principal: {
          actorId: "agent-ask-headless",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: [fx.workspaceId],
          allowedProjects: ["proj-agent-case"],
          commentGrantId: askSent.grant.grantId,
          permissions: [...AGENT_ASK_PERMS],
        },
      })
      const askEnv = {
        MS_SERVICE_URL: fx.svc.baseUrl,
        MS_TOKEN: askCred.token,
        MS_WORKSPACE_ID: fx.workspaceId,
        MS_PROJECT_ID: "proj-agent-case",
      }

      // Authorized discovery under `ask` MUST exclude all draft/mask write operations
      const askOpsRes = await runCliJson(
        ["operations", "list", "--authorized"],
        askEnv,
      )
      expect(askOpsRes.exitCode).toBe(0)
      const askOpIds = (
        askOpsRes.json?.data as { operations: Array<{ id: string }> }
      ).operations.map((o) => o.id)
      expect(askOpIds).toContain("observation.bundle")
      expect(askOpIds).toContain("comment.reply")
      expect(askOpIds).not.toContain("draft.create")
      expect(askOpIds).not.toContain("annotation.applyStroke")
      expect(askOpIds).not.toContain("draft.submitReview")

      expect(
        (
          await runCliJson(
            [
              "comment",
              "claim-delivery",
              "--delivery",
              "cdeliv-ms42-ask",
              "--session",
              "sess-ask-1",
              "--idempotency-key",
              "k-ask-claim",
            ],
            askEnv,
          )
        ).exitCode,
      ).toBe(0)

      expect(
        (
          await runCliJson(
            [
              "run",
              "create",
              "--run-id",
              "run-ms42-ask-noop",
              "--title",
              "Read-only Ask Investigation",
              "--input-rev",
              "volume=vol-ct@1",
              "--input-rev",
              "segmentation=seg-case@1",
              "--comment",
              "cmt-ms42-ask",
              "--delivery",
              "cdeliv-ms42-ask",
              "--comment-grant",
              "cgrant-ms42-ask",
              "--idempotency-key",
              "k-ask-run",
            ],
            askEnv,
          )
        ).exitCode,
      ).toBe(0)

      const askObs = await runCliJson(
        [
          "observation",
          "bundle",
          "--volume",
          "vol-ct@1",
          "--segmentation",
          "seg-case@1",
          "--comment",
          "cmt-ms42-ask",
          "--run",
          "run-ms42-ask-noop",
          "--items-json",
          JSON.stringify([
            { itemId: "ask-crop", kind: "image.crop", plane: "axial", sizePx: [8, 8] },
            { itemId: "ask-hu", kind: "image.sample", pointsLPS: [fx.anchorLPS] },
          ]),
        ],
        askEnv,
      )
      expect(askObs.exitCode).toBe(0)

      // Ask agent attempting draft creation -> BLOCKED 403 COMMENT_INTENT_WRITE_FORBIDDEN!
      const askDraftAttempt = await runCliJson(
        [
          "draft",
          "create",
          "--from",
          "seg-case@1",
          "--comment-grant",
          "cgrant-ms42-ask",
          "--idempotency-key",
          "k-ask-draft-denied",
        ],
        askEnv,
      )
      expect(askDraftAttempt.exitCode).toBe(3)
      expect(
        (askDraftAttempt.json?.error as { details?: { reason?: string } })
          .details?.reason,
      ).toBe("COMMENT_INTENT_WRITE_FORBIDDEN")

      // Ask agent attempting reply with candidate -> BLOCKED 403!
      const askCandReply = await runCliJson(
        [
          "comment",
          "reply",
          "--comment",
          "cmt-ms42-ask",
          "--delivery",
          "cdeliv-ms42-ask",
          "--session",
          "sess-ask-1",
          "--comment-grant",
          "cgrant-ms42-ask",
          "--candidate",
          "seg-case@1",
          "--message",
          "Forbidden candidate attachment under ask",
          "--idempotency-key",
          "k-ask-reply-cand-denied",
        ],
        askEnv,
      )
      expect(askCandReply.exitCode).toBe(3)

      // Ask agent posts grounded read-only reply with --no-change-needed & completes run with 0 edits
      const askReply = await runCliJson(
        [
          "comment",
          "reply",
          "--comment",
          "cmt-ms42-ask",
          "--delivery",
          "cdeliv-ms42-ask",
          "--session",
          "sess-ask-1",
          "--comment-grant",
          "cgrant-ms42-ask",
          "--no-change-needed",
          "--message",
          "Sampled +260 HU at anchor on z=8; read-only ask grant completed with zero mask modifications.",
          "--idempotency-key",
          "k-ask-reply-ok",
        ],
        askEnv,
      )
      expect(askReply.exitCode).toBe(0)
      expect(
        (
          await runCliJson(
            [
              "run",
              "complete",
              "--run",
              "run-ms42-ask-noop",
              "--status",
              "completed_no_changes",
              "--reason",
              "Read-only observation reply completed; zero modifications.",
              "--idempotency-key",
              "k-ask-complete",
            ],
            askEnv,
          )
        ).exitCode,
      ).toBe(0)
      expect(
        (
          await runCliJson(
            [
              "run",
              "archive",
              "--run",
              "run-ms42-ask-noop",
              "--idempotency-key",
              "k-ask-archive",
            ],
            askEnv,
          )
        ).exitCode,
      ).toBe(0)

      // Confirm 0 drafts & 0 candidates were created during the read-only ask run!
      const draftsAfterAsk = await fx.caseProj.drafts.list()
      expect(draftsAfterAsk.items).toHaveLength(0)

      // === Scenario B: Session Reassignment + Idempotent Replay + Core Process Restart + Diagnosable Failure ===
      const editComment = await fx.caseProj.comments.create({
        commentId: "cmt-ms42-resilience",
        volume: fx.volume,
        target: fx.segmentation,
        segmentId: "seg-tumor",
        frameId: fx.frameId,
        anchor: { kind: "point", pointLPS: fx.anchorLPS },
        message: "Repair missed Tumor_1 voxel at anchor on z=8.",
        idempotencyKey: "k-b2-edit-cmt",
      })
      const editSent = await fx.caseProj.comments.send({
        commentId: editComment.comment.commentId,
        intent: "edit",
        grantId: "cgrant-ms42-resil",
        deliveryId: "cdeliv-ms42-resil",
        targetSessionId: "sess-1-disconnected",
        allowedSegments: ["seg-tumor"],
        roi: { roiIjk: AUTHORIZED_ROI },
        idempotencyKey: "k-b2-edit-send",
      })

      const clinicianEnv = {
        MS_SERVICE_URL: fx.svc.baseUrl,
        MS_TOKEN: fx.clinicianToken,
        MS_WORKSPACE_ID: fx.workspaceId,
        MS_PROJECT_ID: "proj-agent-case",
      }

      // Session 1 disconnects before claiming -> Clinician reassigns delivery to sess-2-active via CLI
      const reassignRes = await runCliJson(
        [
          "comment",
          "reassign-delivery",
          "--delivery",
          "cdeliv-ms42-resil",
          "--target-session",
          "sess-2-active",
          "--expected-session",
          "sess-1-disconnected",
          "--reason",
          "Session 1 disconnected before claim",
          "--idempotency-key",
          "k-b2-reassign",
        ],
        clinicianEnv,
      )
      expect(reassignRes.exitCode).toBe(0)
      expect(
        (reassignRes.json?.data as { reassigned: boolean }).reassigned,
      ).toBe(true)

      const sess1Principal = {
        actorId: "agent-sess-1-stale",
        actorType: "agent" as const,
        principalKind: "cli" as const,
        allowedWorkspaces: [fx.workspaceId],
        allowedProjects: ["proj-agent-case"],
        commentGrantId: editSent.grant.grantId,
        permissions: [...AGENT_EDIT_PERMS],
      }
      const sess2Principal = {
        actorId: "agent-sess-2-active",
        actorType: "agent" as const,
        principalKind: "cli" as const,
        allowedWorkspaces: [fx.workspaceId],
        allowedProjects: ["proj-agent-case"],
        commentGrantId: editSent.grant.grantId,
        permissions: [...AGENT_EDIT_PERMS],
      }
      const sess1Cred = fx.svc.authManager.issueCredential({
        principal: sess1Principal,
      })
      const sess2Cred = fx.svc.authManager.issueCredential({
        principal: sess2Principal,
      })

      const sess1Env = {
        MS_SERVICE_URL: fx.svc.baseUrl,
        MS_TOKEN: sess1Cred.token,
        MS_WORKSPACE_ID: fx.workspaceId,
        MS_PROJECT_ID: "proj-agent-case",
      }
      const sess2Env = {
        MS_SERVICE_URL: fx.svc.baseUrl,
        MS_TOKEN: sess2Cred.token,
        MS_WORKSPACE_ID: fx.workspaceId,
        MS_PROJECT_ID: "proj-agent-case",
      }

      // Late Session 1 wakes up -> claim & reply REJECTED cleanly (exit 5, DELIVERY_SESSION_MISMATCH)!
      const lateClaim = await runCliJson(
        [
          "comment",
          "claim-delivery",
          "--delivery",
          "cdeliv-ms42-resil",
          "--session",
          "sess-1-disconnected",
          "--idempotency-key",
          "k-late-s1-claim",
        ],
        sess1Env,
      )
      expect(lateClaim.exitCode).toBe(5)
      expect(
        (lateClaim.json?.error as { details?: { reason?: string } }).details
          ?.reason,
      ).toBe("DELIVERY_SESSION_MISMATCH")

      const lateReply = await runCliJson(
        [
          "comment",
          "reply",
          "--comment",
          "cmt-ms42-resilience",
          "--delivery",
          "cdeliv-ms42-resil",
          "--session",
          "sess-1-disconnected",
          "--comment-grant",
          "cgrant-ms42-resil",
          "--message",
          "Late reply from stale session 1",
          "--idempotency-key",
          "k-late-s1-reply",
        ],
        sess1Env,
      )
      expect(lateReply.exitCode).toBe(5)

      // Session 2 claims delivery, opens run, observes, opens draft & applies bounded stroke
      expect(
        (
          await runCliJson(
            [
              "comment",
              "claim-delivery",
              "--delivery",
              "cdeliv-ms42-resil",
              "--session",
              "sess-2-active",
              "--idempotency-key",
              "k-s2-claim",
            ],
            sess2Env,
          )
        ).exitCode,
      ).toBe(0)

      expect(
        (
          await runCliJson(
            [
              "run",
              "create",
              "--run-id",
              "run-ms42-restart",
              "--title",
              "MS-42 Restart & Replay Run",
              "--input-rev",
              "volume=vol-ct@1",
              "--input-rev",
              "segmentation=seg-case@1",
              "--comment",
              "cmt-ms42-resilience",
              "--delivery",
              "cdeliv-ms42-resil",
              "--comment-grant",
              "cgrant-ms42-resil",
              "--idempotency-key",
              "k-s2-run",
            ],
            sess2Env,
          )
        ).exitCode,
      ).toBe(0)

      const draft1 = await runCliJson(
        [
          "draft",
          "create",
          "--from",
          "seg-case@1",
          "--draft-id",
          "draft-ms42-resil",
          "--comment-grant",
          "cgrant-ms42-resil",
          "--idempotency-key",
          "k-s2-draft",
        ],
        sess2Env,
      )
      expect(draft1.exitCode).toBe(0)
      expect(draft1.json?.replayed).toBe(false)

      // Idempotent Replay Check #1: exact replay of draft create -> replayed: true, same receipt!
      const draft1Replay = await runCliJson(
        [
          "draft",
          "create",
          "--from",
          "seg-case@1",
          "--draft-id",
          "draft-ms42-resil",
          "--comment-grant",
          "cgrant-ms42-resil",
          "--idempotency-key",
          "k-s2-draft",
        ],
        sess2Env,
      )
      expect(draft1Replay.exitCode).toBe(0)
      expect(draft1Replay.json?.replayed).toBe(true)
      expect(
        (draft1Replay.json?.receipt as { operationId: string }).operationId,
      ).toBe((draft1.json?.receipt as { operationId: string }).operationId)

      // Apply bounded stroke on anchor voxel + replay it + check IDEMPOTENCY_CONFLICT
      const strokeArgs = [
        "draft",
        "stroke",
        "--draft",
        "draft-ms42-resil",
        "--expected-head",
        "seg-case@1",
        "--segment",
        "seg-tumor",
        "--op",
        "paint",
        "--plane",
        "axial",
        "--slice",
        String(TARGET_SLICE_Z),
        "--points",
        fx.anchorLPS.join(","),
        "--radius-mm",
        "0.45",
        "--roi",
        AUTHORIZED_ROI.join(","),
        "--comment-grant",
        "cgrant-ms42-resil",
        "--idempotency-key",
        "k-s2-stroke",
      ]
      const stroke1 = await runCliJson(strokeArgs, sess2Env)
      expect(stroke1.exitCode).toBe(0)
      expect(stroke1.json?.replayed).toBe(false)

      const stroke1Replay = await runCliJson(strokeArgs, sess2Env)
      expect(stroke1Replay.exitCode).toBe(0)
      expect(stroke1Replay.json?.replayed).toBe(true)
      expect(
        (stroke1Replay.json?.data as { head: { revision: number } }).head
          .revision,
      ).toBe(2)

      // Same idempotency key with DIFFERENT payload -> exit 5 IDEMPOTENCY_CONFLICT
      const strokeConflict = await runCliJson(
        [
          ...strokeArgs.slice(0, -4),
          "--radius-mm",
          "0.6",
          "--comment-grant",
          "cgrant-ms42-resil",
          "--idempotency-key",
          "k-s2-stroke",
        ],
        sess2Env,
      )
      expect(strokeConflict.exitCode).toBe(5)
      expect((strokeConflict.json?.error as { code: string }).code).toBe(
        "IDEMPOTENCY_CONFLICT",
      )

      const seqBeforeRestart = (
        (
          await runCliJson(
            ["run", "inspect", "--run", "run-ms42-restart"],
            sess2Env,
          )
        ).json?.data as { latestSeq: number }
      ).latestSeq

      // === CORE SERVICE PROCESS RESTART MID-WORKFLOW ===
      await fx.svc.stop()

      const restartedSvc = await fx.startService([
        { principal: sess2Principal },
      ])
      cleanups.push(() => restartedSvc.stop())

      const restartedClinicianToken = restartedSvc.issuedCredentials[0].token
      const restartedSess2Token = restartedSvc.issuedCredentials[2].token
      const restartedSess2Env = {
        MS_SERVICE_URL: restartedSvc.baseUrl,
        MS_TOKEN: restartedSess2Token,
        MS_WORKSPACE_ID: fx.workspaceId,
        MS_PROJECT_ID: "proj-agent-case",
      }

      // Agent reconnects after Core restart, verifies persisted draft & monotonic run sequence!
      const draftAfterRestart = await runCliJson(
        ["draft", "inspect", "--draft", "draft-ms42-resil"],
        restartedSess2Env,
      )
      expect(draftAfterRestart.exitCode).toBe(0)
      expect(
        (draftAfterRestart.json?.data as { draft: { head: { revision: number } } })
          .draft.head.revision,
      ).toBe(2)

      const eventsCatchup = await runCliJson(
        [
          "run",
          "events",
          "--run",
          "run-ms42-restart",
          "--rest-list",
          "--after-seq",
          String(seqBeforeRestart),
        ],
        restartedSess2Env,
      )
      expect(eventsCatchup.exitCode).toBe(0)
      expect(
        (eventsCatchup.json?.data as { latestSeq: number }).latestSeq,
      ).toBe(seqBeforeRestart)

      // === Diagnosable Failure Path: Missing/Incomplete Verification Gate -> exit 4 + Recorded Run Diagnostic ===
      const postRestartVal = await runCliJson(
        [
          "review",
          "validate",
          "--candidate",
          "seg-case@2",
          "--draft",
          "draft-ms42-resil",
        ],
        restartedSess2Env,
      )
      expect(postRestartVal.exitCode).toBe(0)
      const postRestartValId = (
        postRestartVal.json?.data as { validationId: string }
      ).validationId

      const failedSubmit = await runCliJson(
        [
          "draft",
          "submit-review",
          "--draft",
          "draft-ms42-resil",
          "--candidate",
          "seg-case@2",
          "--validation",
          postRestartValId,
          "--verification-id",
          "ver-nonexistent-probe",
          "--require-verification",
          "--comment-grant",
          "cgrant-ms42-resil",
          "--idempotency-key",
          "k-s2-submit-incomplete",
        ],
        restartedSess2Env,
      )
      expect(failedSubmit.exitCode).toBe(4)
      expect((failedSubmit.json?.error as { code: string }).code).toBe(
        "VERIFICATION_EVIDENCE_INCOMPLETE",
      )

      const recordDiag = await runCliJson(
        [
          "run",
          "record-step",
          "--run",
          "run-ms42-restart",
          "--op",
          "draft.submitReview",
          "--step-status",
          "failed",
          "--error-code",
          "VERIFICATION_EVIDENCE_INCOMPLETE",
          "--error-message",
          "Blocked by mandatory verification gate; rebuilding 4-pillar verification bundle.",
          "--idempotency-key",
          "k-s2-diag-step",
        ],
        restartedSess2Env,
      )
      expect(recordDiag.exitCode).toBe(0)

      // Now run real 4-pillar verification on restarted service, submit review, replay submit, reply, replay reply!
      const postRestartVer = await runCliJson(
        [
          "observation",
          "bundle",
          "--mode",
          "verification",
          "--volume",
          "vol-ct@1",
          "--segmentation",
          "seg-case@2",
          "--baseline",
          "seg-case@1",
          "--draft",
          "draft-ms42-resil",
          "--comment",
          "cmt-ms42-resilience",
          "--run",
          "run-ms42-restart",
        ],
        restartedSess2Env,
      )
      expect(postRestartVer.exitCode).toBe(0)
      const postRestartVerId = (
        postRestartVer.json?.data as {
          verificationEvidence: { verificationId: string }
        }
      ).verificationEvidence.verificationId

      const submitArgs = [
        "draft",
        "submit-review",
        "--draft",
        "draft-ms42-resil",
        "--candidate",
        "seg-case@2",
        "--validation",
        postRestartValId,
        "--verification-id",
        postRestartVerId,
        "--require-verification",
        "--comment-grant",
        "cgrant-ms42-resil",
        "--idempotency-key",
        "k-s2-submit-final",
      ]
      const submitFinal = await runCliJson(submitArgs, restartedSess2Env)
      expect(submitFinal.exitCode).toBe(0)
      expect(submitFinal.json?.replayed).toBe(false)
      const finalReviewId = (submitFinal.json?.data as { reviewId: string })
        .reviewId

      // Idempotent Replay Check #2: re-submitting review returns replayed: true with SAME reviewId!
      const submitFinalReplay = await runCliJson(submitArgs, restartedSess2Env)
      expect(submitFinalReplay.exitCode).toBe(0)
      expect(submitFinalReplay.json?.replayed).toBe(true)
      expect((submitFinalReplay.json?.data as { reviewId: string }).reviewId).toBe(
        finalReviewId,
      )

      const replyArgs = [
        "comment",
        "reply",
        "--comment",
        "cmt-ms42-resilience",
        "--delivery",
        "cdeliv-ms42-resil",
        "--session",
        "sess-2-active",
        "--comment-grant",
        "cgrant-ms42-resil",
        "--candidate",
        "seg-case@2",
        "--review",
        finalReviewId,
        "--message",
        "Resumed after Core restart, verified 4 pillars, and submitted single candidate.",
        "--idempotency-key",
        "k-s2-reply-final",
      ]
      const replyFinal = await runCliJson(replyArgs, restartedSess2Env)
      expect(replyFinal.exitCode).toBe(0)
      expect(replyFinal.json?.replayed).toBe(false)

      // Idempotent Replay Check #3: re-sending reply returns replayed: true, strictly 1 reply!
      const replyFinalReplay = await runCliJson(replyArgs, restartedSess2Env)
      expect(replyFinalReplay.exitCode).toBe(0)
      expect(replyFinalReplay.json?.replayed).toBe(true)

      expect(
        (
          await runCliJson(
            [
              "run",
              "complete",
              "--run",
              "run-ms42-restart",
              "--status",
              "completed",
              "--reason",
              "Recovered from verification gate failure and Core restart; submitted single verified candidate.",
              "--idempotency-key",
              "k-s2-run-complete",
            ],
            restartedSess2Env,
          )
        ).exitCode,
      ).toBe(0)
      expect(
        (
          await runCliJson(
            [
              "run",
              "archive",
              "--run",
              "run-ms42-restart",
              "--idempotency-key",
              "k-s2-run-archive",
            ],
            restartedSess2Env,
          )
        ).exitCode,
      ).toBe(0)

      // Independent clinician verifies strictly 1 draft, 1 review request, 1 comment reply, and persisted diagnostic failure event!
      const restartedClinicianProj = createClient({
        baseUrl: restartedSvc.baseUrl,
        token: restartedClinicianToken,
        workspaceId: fx.workspaceId,
      }).projects.open("proj-agent-case")

      const allDrafts = await restartedClinicianProj.drafts.list()
      expect(allDrafts.items).toHaveLength(1)
      const allReviews = await restartedClinicianProj.reviews.list()
      expect(allReviews.items).toHaveLength(1)
      const resilComment = await restartedClinicianProj.comments.inspect(
        "cmt-ms42-resilience",
      )
      expect(resilComment.replies).toHaveLength(1)
      expect(resilComment.replies[0].reviewId).toBe(finalReviewId)

      const resilRun = await restartedClinicianProj.runs.inspect(
        "run-ms42-restart",
      )
      expect(resilRun.run.status).toBe("completed")
      const diagEvent = resilRun.events.find(
        (e) =>
          e.stepStatus === "failed" &&
          e.errorCode === "VERIFICATION_EVIDENCE_INCOMPLETE",
      )
      expect(diagEvent).toBeDefined()
      // Verify monotonic strictly increasing sequence across the Core restart!
      for (let i = 1; i < resilRun.events.length; i += 1) {
        expect(resilRun.events[i].seq).toBeGreaterThan(resilRun.events[i - 1].seq)
      }
      expect(hasLeakedPathInJson(resilRun)).toBe(false)

      // Confirm cross-project access by restarted clinician SDK still enforces strict isolation on unbound agent
      const restartedUnboundSdk = createClient({
        baseUrl: restartedSvc.baseUrl,
        token: restartedSvc.issuedCredentials[1].token,
        workspaceId: fx.workspaceId,
      })
      await expect(
        restartedUnboundSdk.projects
          .open("proj-eval-heldout")
          .segmentations.inspect("seg-ref", 1),
      ).rejects.toBeInstanceOf(MedicalSpatialApiError)
    },
    120_000,
  )

  it(
    "Block 3 (B1/B2 Security Regression): enforces cross-workspace 403, unauthenticated/revoked 401, and human-only exclusion without workspaceId on GET /v1/operations?authorized=true",
    async () => {
      const fx = await setupWorkspaceFixture("ms42-b3")

      const cmt = await fx.caseProj.comments.create({
        commentId: "cmt-ms42-b3",
        volume: fx.volume,
        target: fx.segmentation,
        segmentId: "seg-tumor",
        frameId: fx.frameId,
        anchor: { kind: "point", pointLPS: fx.anchorLPS },
        message: "B1/B2 discovery auth probe",
        idempotencyKey: "k-b3-cmt",
      })
      const sent = await fx.caseProj.comments.send({
        commentId: cmt.comment.commentId,
        intent: "ask",
        grantId: "cgrant-ms42-b3",
        deliveryId: "cdeliv-ms42-b3",
        targetSessionId: "sess-b3",
        idempotencyKey: "k-b3-send",
      })

      const grantAgentCred = fx.svc.authManager.issueCredential({
        principal: {
          actorId: "agent-b3-grant",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: [fx.workspaceId],
          allowedProjects: ["proj-agent-case"],
          commentGrantId: sent.grant.grantId,
          permissions: [...AGENT_ASK_PERMS],
        },
      })

      const wildcardAgentCred = fx.svc.authManager.issueCredential({
        principal: {
          actorId: "agent-b3-wildcard",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["*"],
          allowedProjects: ["*"],
          // Even with ALL permissions including REVIEW_APPROVE / WORKSPACE_ADMIN / EXEC_APPROVE,
          // non-human actorType MUST NEVER be advertised human-only operations!
          permissions: [...ALL_CLINICIAN_PERMS],
        },
      })

      const wildcardHumanCred = fx.svc.authManager.issueCredential({
        principal: {
          actorId: "human-b3-wildcard",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: ["*"],
          allowedProjects: ["*"],
          permissions: [...ALL_CLINICIAN_PERMS],
        },
      })

      const revokableCred = fx.svc.authManager.issueCredential({
        principal: {
          actorId: "agent-b3-revoked",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: [fx.workspaceId],
          allowedProjects: ["proj-agent-case"],
          permissions: [...AGENT_ASK_PERMS],
        },
      })
      fx.svc.authManager.revokeToken(revokableCred.token)

      // 1. B1: Unauthenticated & revoked tokens -> 401 UNAUTHORIZED
      const unauthRes = await fetch(
        `${fx.svc.baseUrl}/v1/operations?authorized=true&workspaceId=${fx.workspaceId}`,
        { headers: { "x-ms-protocol-version": "1" } },
      )
      expect(unauthRes.status).toBe(401)

      const revokedRes = await fetch(
        `${fx.svc.baseUrl}/v1/operations?authorized=true&workspaceId=${fx.workspaceId}`,
        {
          headers: {
            "x-ms-protocol-version": "1",
            Authorization: `Bearer ${revokableCred.token}`,
          },
        },
      )
      expect(revokedRes.status).toBe(401)

      // 2. B1: Cross-workspace workspaceId -> 403 PERMISSION_DENIED for BOTH unscoped clinician AND grant-scoped agent!
      const clinicianCrossWs = await fetch(
        `${fx.svc.baseUrl}/v1/operations?authorized=true&workspaceId=ws-OTHER`,
        {
          headers: {
            "x-ms-protocol-version": "1",
            Authorization: `Bearer ${fx.clinicianToken}`,
          },
        },
      )
      expect(clinicianCrossWs.status).toBe(403)
      const clinicianCrossBody = (await clinicianCrossWs.json()) as {
        ok: boolean
        error: { code: string }
      }
      expect(clinicianCrossBody.ok).toBe(false)
      expect(clinicianCrossBody.error.code).toBe("PERMISSION_DENIED")

      const grantAgentCrossWs = await fetch(
        `${fx.svc.baseUrl}/v1/operations?authorized=true&workspaceId=ws-OTHER`,
        {
          headers: {
            "x-ms-protocol-version": "1",
            Authorization: `Bearer ${grantAgentCred.token}`,
          },
        },
      )
      expect(grantAgentCrossWs.status).toBe(403)
      const grantCrossBody = (await grantAgentCrossWs.json()) as {
        ok: boolean
        error: { code: string }
      }
      expect(grantCrossBody.error.code).toBe("PERMISSION_DENIED")

      // Also verify CLI fails closed with exit 3 on cross-workspace --workspace ws-OTHER
      const cliCrossWs = await runCliJson(
        ["operations", "list", "--authorized", "--workspace", "ws-OTHER"],
        {
          MS_SERVICE_URL: fx.svc.baseUrl,
          MS_TOKEN: grantAgentCred.token,
        },
      )
      expect(cliCrossWs.exitCode).toBe(3)
      expect((cliCrossWs.json?.error as { code: string }).code).toBe(
        "PERMISSION_DENIED",
      )

      // 3. B2: Wildcard-ws agent calling GET /v1/operations?authorized=true WITHOUT workspaceId
      // MUST NEVER receive human-only operations!
      const wildcardAgentRes = await fetch(
        `${fx.svc.baseUrl}/v1/operations?authorized=true`,
        {
          headers: {
            "x-ms-protocol-version": "1",
            Authorization: `Bearer ${wildcardAgentCred.token}`,
          },
        },
      )
      expect(wildcardAgentRes.status).toBe(200)
      const wildcardAgentBody = (await wildcardAgentRes.json()) as {
        ok: boolean
        data: { operations: Array<{ id: string }> }
      }
      const wildcardAgentOpIds = wildcardAgentBody.data.operations.map(
        (o) => o.id,
      )
      expect(wildcardAgentOpIds).toContain("observation.bundle")
      expect(wildcardAgentOpIds).not.toContain("review.approve")
      expect(wildcardAgentOpIds).not.toContain("review.reject")
      expect(wildcardAgentOpIds).not.toContain("review.setPolicy")
      expect(wildcardAgentOpIds).not.toContain("exec.decideAuthorization")

      // Same check via real CLI without MS_WORKSPACE_ID or --workspace
      const cliWildcardAgent = await runCliJson(
        ["operations", "list", "--authorized"],
        {
          MS_SERVICE_URL: fx.svc.baseUrl,
          MS_TOKEN: wildcardAgentCred.token,
        },
      )
      expect(cliWildcardAgent.exitCode).toBe(0)
      const cliWildcardOpIds = (
        cliWildcardAgent.json?.data as { operations: Array<{ id: string }> }
      ).operations.map((o) => o.id)
      expect(cliWildcardOpIds).not.toContain("review.approve")
      expect(cliWildcardOpIds).not.toContain("review.reject")
      expect(cliWildcardOpIds).not.toContain("review.setPolicy")
      expect(cliWildcardOpIds).not.toContain("exec.decideAuthorization")

      // Positive control: wildcard human admin without workspaceId DOES see human-only ops & project.create
      const wildcardHumanRes = await fetch(
        `${fx.svc.baseUrl}/v1/operations?authorized=true`,
        {
          headers: {
            "x-ms-protocol-version": "1",
            Authorization: `Bearer ${wildcardHumanCred.token}`,
          },
        },
      )
      expect(wildcardHumanRes.status).toBe(200)
      const wildcardHumanBody = (await wildcardHumanRes.json()) as {
        ok: boolean
        data: { operations: Array<{ id: string }> }
      }
      const wildcardHumanOpIds = wildcardHumanBody.data.operations.map(
        (o) => o.id,
      )
      expect(wildcardHumanOpIds).toContain("review.approve")
      expect(wildcardHumanOpIds).toContain("review.reject")
      expect(wildcardHumanOpIds).toContain("review.setPolicy")
      expect(wildcardHumanOpIds).toContain("exec.decideAuthorization")
      expect(wildcardHumanOpIds).toContain("project.create")
    },
    60_000,
  )
})

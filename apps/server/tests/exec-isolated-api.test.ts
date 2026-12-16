import { execFile, execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  ExecCancelOutputSchema,
  ExecGetAvailabilityOutputSchema,
  ExecRunOutputSchema,
  ResearchRunBudgetSchema,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  IsolatedPythonResearchExecutorAdapter,
  type WorkspaceStore,
} from "@medical-spatial/core"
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

// Resolve optional local read-only TCIA CRLM-CT-1005 cache relative to repo/worktree root (zero hardcoded personal paths)
function resolveOptionalCrlmDicomDir(): string | null {
  const candidates = [
    process.env.MS_CRLM_DICOM_DIR?.trim(),
    resolve(REPO_ROOT, ".scratch", "data", "tcia-crlm"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data", "tcia-crlm"),
  ].filter((p): p is string => Boolean(p))
  for (const dir of candidates) {
    if (existsSync(resolve(dir, "ct")) && existsSync(resolve(dir, "seg"))) {
      return dir
    }
  }
  return null
}

const CRLM_DICOM_DIR = resolveOptionalCrlmDicomDir()

const ALL_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.PROJECT_READ,
  SERVICE_PERMISSIONS.PROJECT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
  SERVICE_PERMISSIONS.EVENTS_READ,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_DISPATCH,
  SERVICE_PERMISSIONS.REVIEW_APPROVE,
  SERVICE_PERMISSIONS.REVIEW_REJECT,
]

const tempDirs: string[] = []
const runningServices: OwnedWorkspaceService[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function resolveEngineVenvPython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function listExecTempDirs(store: WorkspaceStore): string[] {
  if (!existsSync(store.paths.stagingRootDir)) return []
  return readdirSync(store.paths.stagingRootDir).filter((e) =>
    e.startsWith("exec-"),
  )
}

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
vol[2:7, 2:9, 2:10] = 60
vol[3:6, 4:7, 5:8] = 20

liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[2:6, 3:7, 3:8] = 1

lesion = np.zeros((nz, ny, nx), dtype=np.uint8)
lesion[3:6, 4:7, 5:8] = 1

for arr, path in [(vol, out_vol), (liver, out_liver), (lesion, out_lesion)]:
    img = sitk.GetImageFromArray(arr)
    img.SetOrigin((-10.0, -20.0, 100.0))
    img.SetSpacing((0.5, 0.75, 2.0))
    img.SetDirection((1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0))
    sitk.WriteImage(img, path)
`
  execFileSync(
    resolveEngineVenvPython(),
    ["-c", pyScript, volPath, liverMaskPath, lesionMaskPath],
    { cwd: ENGINE_DIR, stdio: "pipe" },
  )
  return { volPath, liverMaskPath, lesionMaskPath }
}

async function runCliJson(args: string[]): Promise<{
  exitCode: number
  stdout: string
  stderr: string
  json: unknown
}> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          HTTP_PROXY: "",
          HTTPS_PROXY: "",
          http_proxy: "",
          https_proxy: "",
        },
      },
    )
    return {
      exitCode: 0,
      stdout,
      stderr,
      json: stdout.trim() ? JSON.parse(stdout) : null,
    }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    let parsed: unknown = null
    try {
      if (e.stdout?.trim()) parsed = JSON.parse(e.stdout)
    } catch {
      // ignore parse errors
    }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      json: parsed,
    }
  }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    try {
      await runningServices.pop()?.stop()
    } catch {
      // ignore stop errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup race
    }
  }
})

describe("MS-65 Isolated Python Research Executor — HTTP, SDK, CLI & Real Spatial Worker", () => {
  it("wires real IsolatedPythonResearchExecutorAdapter by default and serves HTTP/SDK/CLI availability + full read_only_stats & draft_candidate validation with real Spatial Worker", async () => {
    const wsDir = makeTempDir("ms65-api-ws-")
    const fixtureDir = makeTempDir("ms65-api-nifti-")
    const fixture = buildSyntheticNiftiFixture(fixtureDir)

    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms65-api",
      hostName: "ms65-api-test",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [fixtureDir],
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-1",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms65-api"],
            allowedProjects: ["ws-ms65-api:*"],
            permissions: ALL_PERMS,
          },
        },
      ],
    })
    if (!svc.isOwner) throw new Error("Expected owned service")
    runningServices.push(svc)

    const token = svc.issuedCredentials[0]!.token
    const client = createClient({ baseUrl: svc.baseUrl, token })
    await client.projects.create({
      workspaceId: "ws-ms65-api",
      projectId: "proj-ms65-api",
      name: "MS-65 Real Worker Project",
      idempotencyKey: "proj-create-1",
    })
    const project = client.projects.open("proj-ms65-api", {
      workspaceId: "ws-ms65-api",
    })

    // 1. Check availability via HTTP REST, SDK, and CLI
    const httpAvailRes = await fetch(
      `${svc.baseUrl}/v1/exec/availability?workspaceId=ws-ms65-api`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    expect(httpAvailRes.status).toBe(200)
    const httpAvailBody = (await httpAvailRes.json()) as {
      ok: boolean
      data: unknown
    }
    expect(httpAvailBody.ok).toBe(true)
    const availData = ExecGetAvailabilityOutputSchema.parse(httpAvailBody.data)
    expect(availData.executorStatus.availability).toBe("available")
    expect(availData.executorStatus.platform).toBe(process.platform)
    expect(availData.executorStatus.environmentLock?.lockfileSha256).toMatch(
      /^[0-9a-f]{64}$/,
    )
    expect(containsLocalFilesystemPath(JSON.stringify(availData))).toBe(false)

    const sdkAvail = await project.exec.getAvailability()
    expect(sdkAvail.executorStatus.environmentLock?.lockfileSha256).toBe(
      availData.executorStatus.environmentLock?.lockfileSha256,
    )

    const cliAvail = await runCliJson([
      "exec",
      "availability",
      "--url",
      svc.baseUrl,
      "--token",
      token,
      "--workspace",
      "ws-ms65-api",
      "--project",
      "proj-ms65-api",
      "--json",
    ])
    expect(cliAvail.exitCode).toBe(0)
    const cliAvailJson = cliAvail.json as {
      ok: boolean
      data: { executorStatus: { availability: string } }
    }
    expect(cliAvailJson.ok).toBe(true)
    expect(cliAvailJson.data.executorStatus.availability).toBe("available")

    // 2. Import real NIfTI CT volume & 2-segment mask via real Spatial Worker
    const volImport = await project.nifti.importVolume({
      source: { kind: "directory", path: fixture.volPath },
      name: "Phantom CT",
      intensityUnit: "HU",
      idempotencyKey: "import-vol-1",
    })
    const volRef = volImport.volume

    const segImport = await project.nifti.importMask({
      referenceVolume: volRef,
      source: { kind: "directory", path: fixtureDir },
      name: "Liver + Lesion Reference",
      segments: [
        {
          segmentId: "seg-liver",
          label: "Liver",
          fileName: "liver-mask.nii.gz",
        },
        {
          segmentId: "seg-lesion",
          label: "Lesion",
          fileName: "lesion-mask.nii.gz",
        },
      ],
      idempotencyKey: "import-seg-1",
    })
    const segRef = segImport.segmentation

    // Create Research Run
    const runCreated = await project.runs.create({
      runId: "run-worker-e2e",
      title: "MS-65 Real Worker ROI Calculation",
      question: "Quantify Lesion ROI HU and propose bounded ROI refinement",
      inputRevisions: [
        { role: "volume", artifact: volRef },
        { role: "segmentation", artifact: segRef },
      ],
      budget: ResearchRunBudgetSchema.parse({}),
      idempotencyKey: "run-create-worker-e2e",
    })
    expect(runCreated.run.runId).toBe("run-worker-e2e")

    const envLock = availData.executorStatus.environmentLock!

    // 3. Execute read_only_stats restricted ONLY to allowedSegments: ["seg-lesion"]
    const statsCode = [
      "import numpy as np",
      "def run(ctx):",
      "    m = ctx['manifest']",
      "    staged_seg_ids = [s['segmentId'] for s in m['segments']]",
      "    vol = ctx['load_roi_volume']()",
      "    lesion = ctx['load_roi_mask']('seg-lesion')",
      "    masked = vol[lesion == 1]",
      "    return {",
      "        'summary': {",
      "            'stagedSegments': staged_seg_ids,",
      "            'lesionVoxels': int(masked.size),",
      "            'meanHu': float(np.mean(masked)),",
      "        },",
      "        'measurement': {",
      "            'measurementKind': 'lesion-roi-hu',",
      "            'unit': 'HU',",
      "            'segmentId': 'seg-lesion',",
      "            'name': 'Lesion ROI HU Stats',",
      "            'data': {",
      "                'lesionVoxels': int(masked.size),",
      "                'meanHu': float(np.mean(masked)),",
      "                'minHu': int(np.min(masked)),",
      "                'maxHu': int(np.max(masked)),",
      "            },",
      "        },",
      "    }",
    ].join("\n")

    const statsReq = await project.exec.requestAuthorization({
      authorizationId: "auth-stats-worker",
      runId: "run-worker-e2e",
      purpose: "Compute masked Lesion ROI HU stats",
      expectedOutputs: {
        kind: "measurement",
        description: "Lesion voxel count and HU summary",
      },
      codeSource: statsCode,
      environmentLock: envLock,
      inputScope: {
        inputRevisions: [volRef, segRef],
        allowedSegments: ["seg-lesion"],
        roiBoundsIjk: [4, 9, 3, 8, 2, 7],
        readOnlyInputs: true,
        writeIntent: "read_only_stats",
      },
      idempotencyKey: "req-stats-worker",
    })
    await project.exec.decideAuthorization({
      authorizationId: "auth-stats-worker",
      decision: "approve",
      expectedBindingDigestSha256: statsReq.authorization.bindingDigestSha256,
      idempotencyKey: "dec-stats-worker",
    })
    const statsRun = await project.exec.run({
      authorizationId: "auth-stats-worker",
      expectedBindingDigestSha256: statsReq.authorization.bindingDigestSha256,
    })
    expect(statsRun.receipt.errorMessage).toBeNull()
    expect(statsRun.receipt.status).toBe("succeeded")
    expect(statsRun.receipt.outcome).toBe("succeeded")
    expect(statsRun.receipt.approvedHeadMutated).toBe(false)
    // Verify unauthorized segment 'seg-liver' was NEVER staged into inputs/
    expect(statsRun.receipt.summary.stagedSegments).toEqual(["seg-lesion"])
    expect(statsRun.receipt.summary.lesionVoxels).toBe(27)
    expect(statsRun.receipt.summary.meanHu).toBeCloseTo(20.0, 6)
    expect(statsRun.receipt.outputArtifacts).toHaveLength(1)
    expect(
      containsLocalFilesystemPath(JSON.stringify(statsRun.receipt)),
    ).toBe(false)

    // 4. Open draft on segRef@1 and run draft_candidate script -> Core + Worker validates & advances draft head to @2!
    const draftCreated = await project.drafts.create({
      base: segRef,
      idempotencyKey: "draft-create-ms65",
    })
    expect(draftCreated.draft.head.revision).toBe(1)

    const refineCode = [
      "import os, numpy as np",
      "def run(ctx):",
      "    m = ctx['manifest']",
      "    lesion = ctx['load_roi_mask']('seg-lesion').copy()",
      "    # Add 2 voxels strictly inside roiIjk [4..9, 3..8, 2..7]",
      "    # Local indices (z=1, y=1, x=0) => global (4, 4, 3) and (4, 5, 3)",
      "    lesion[1, 1, 0] = 1",
      "    lesion[1, 2, 0] = 1",
      "    out_path = os.path.join(ctx['output_dir'], 'refined_lesion.bin')",
      "    lesion.astype(np.uint8).tofile(out_path)",
      "    return {",
      "        'summary': {'newVoxelCount': int(np.count_nonzero(lesion))},",
      "        'maskCandidate': {",
      "            'targetSegmentId': 'seg-lesion',",
      "            'maskFile': 'refined_lesion.bin',",
      "            'format': 'raw-u8',",
      "            'dtype': 'uint8',",
      "            'dimensionsXYZ': list(m['roiDimensionsXYZ']),",
      "            'offsetIjk': list(m['roiOffsetIjk']),",
      `            'draftId': '${draftCreated.draft.draftId}',`,
      `            'expectedHead': {'id': '${segRef.id}', 'revision': 1},`,
      "            'name': 'Bounded Lesion Refinement',",
      "        },",
      "    }",
    ].join("\n")

    const refineReq = await project.exec.requestAuthorization({
      authorizationId: "auth-draft-refine",
      runId: "run-worker-e2e",
      purpose: "Propose bounded ROI lesion candidate revision",
      expectedOutputs: {
        kind: "draft-candidate",
        description: "Refined lesion mask within authorized ROI",
      },
      codeSource: refineCode,
      environmentLock: envLock,
      inputScope: {
        inputRevisions: [volRef, segRef],
        allowedSegments: ["seg-lesion"],
        roiBoundsIjk: [4, 9, 3, 8, 2, 7],
        readOnlyInputs: true,
        writeIntent: "draft_candidate",
      },
      idempotencyKey: "req-draft-refine",
    })
    await project.exec.decideAuthorization({
      authorizationId: "auth-draft-refine",
      decision: "approve",
      expectedBindingDigestSha256: refineReq.authorization.bindingDigestSha256,
      idempotencyKey: "dec-draft-refine",
    })
    const refineRun = await project.exec.run({
      authorizationId: "auth-draft-refine",
      expectedBindingDigestSha256: refineReq.authorization.bindingDigestSha256,
    })
    expect(refineRun.receipt.status).toBe("succeeded")
    expect(refineRun.receipt.outcome).toBe("succeeded")
    expect(refineRun.receipt.approvedHeadMutated).toBe(false)
    expect(refineRun.receipt.outputArtifacts).toEqual([
      { id: segRef.id, revision: 2 },
    ])
    const draftAfter = await project.drafts.inspect(draftCreated.draft.draftId)
    expect(draftAfter.draft.head.revision).toBe(2)

    // Verify approvedHead was NEVER mutated
    const approvedHead = await project.reviews.getApprovedHead(segRef.id)
    expect(approvedHead.approvedHead).toBeNull()

    // 5. Out-of-ROI modification under draft_candidate MUST be atomically rejected by Core + real Spatial Worker!
    const oobWorkerCode = [
      "import os, numpy as np",
      "def run(ctx):",
      "    # Emit a 6x6x6 mask starting at (3, 2, 1) where voxel (3, 2, 1) is OUTSIDE roiBoundsIjk [4..9, 3..8, 2..7]",
      "    arr = np.zeros((6, 6, 6), dtype=np.uint8)",
      "    arr[0, 0, 0] = 1",
      "    out_path = os.path.join(ctx['output_dir'], 'oob_worker.bin')",
      "    arr.tofile(out_path)",
      "    return {",
      "        'summary': {'attemptedOob': True},",
      "        'maskCandidate': {",
      "            'targetSegmentId': 'seg-lesion',",
      "            'maskFile': 'oob_worker.bin',",
      "            'format': 'raw-u8',",
      "            'dtype': 'uint8',",
      "            'dimensionsXYZ': [6, 6, 6],",
      "            'offsetIjk': [3, 2, 1],",
      `            'draftId': '${draftCreated.draft.draftId}',`,
      `            'expectedHead': {'id': '${segRef.id}', 'revision': 2},`,
      "            'name': 'Out-of-ROI Lesion Edit',",
      "        },",
      "    }",
    ].join("\n")

    const oobWorkerReq = await project.exec.requestAuthorization({
      authorizationId: "auth-oob-worker",
      runId: "run-worker-e2e",
      purpose: "Test out-of-ROI atomic rejection on real Spatial Worker",
      expectedOutputs: {
        kind: "draft-candidate",
        description: "Out-of-ROI mask candidate",
      },
      codeSource: oobWorkerCode,
      environmentLock: envLock,
      inputScope: {
        inputRevisions: [volRef, segRef],
        allowedSegments: ["seg-lesion"],
        roiBoundsIjk: [4, 9, 3, 8, 2, 7],
        readOnlyInputs: true,
        writeIntent: "draft_candidate",
      },
      idempotencyKey: "req-oob-worker",
    })
    await project.exec.decideAuthorization({
      authorizationId: "auth-oob-worker",
      decision: "approve",
      expectedBindingDigestSha256: oobWorkerReq.authorization.bindingDigestSha256,
      idempotencyKey: "dec-oob-worker",
    })
    const oobWorkerRun = await project.exec.run({
      authorizationId: "auth-oob-worker",
      expectedBindingDigestSha256: oobWorkerReq.authorization.bindingDigestSha256,
    })
    expect(oobWorkerRun.receipt.status).toBe("failed")
    expect(oobWorkerRun.receipt.outcome).toBe("validation_rejected")
    expect(oobWorkerRun.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(oobWorkerRun.receipt.summary.reason).toBe("OUT_OF_ROI_BOUNDS")
    expect(oobWorkerRun.receipt.outputArtifacts).toHaveLength(0)
    expect((await project.drafts.inspect(draftCreated.draft.draftId)).draft.head.revision).toBe(2)

    // 6. Stale expectedHead (revision 1 when draft is now at revision 2) MUST be rejected by Core!
    const staleReq = await project.exec.requestAuthorization({
      authorizationId: "auth-stale-head",
      runId: "run-worker-e2e",
      purpose: "Test stale expectedHead rejection",
      expectedOutputs: {
        kind: "draft-candidate",
        description: "Stale head candidate",
      },
      codeSource: refineCode,
      environmentLock: envLock,
      inputScope: {
        inputRevisions: [volRef, segRef],
        allowedSegments: ["seg-lesion"],
        roiBoundsIjk: [4, 9, 3, 8, 2, 7],
        readOnlyInputs: true,
        writeIntent: "draft_candidate",
      },
      idempotencyKey: "req-stale-head",
    })
    await project.exec.decideAuthorization({
      authorizationId: "auth-stale-head",
      decision: "approve",
      expectedBindingDigestSha256: staleReq.authorization.bindingDigestSha256,
      idempotencyKey: "dec-stale-head",
    })
    const staleRun = await project.exec.run({
      authorizationId: "auth-stale-head",
      expectedBindingDigestSha256: staleReq.authorization.bindingDigestSha256,
    })
    expect(staleRun.receipt.status).toBe("failed")
    expect(staleRun.receipt.outcome).toBe("validation_rejected")
    expect(staleRun.receipt.errorCode).toBe("REVISION_CONFLICT")
    expect(staleRun.receipt.outputArtifacts).toHaveLength(0)

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms65-api").store
    expect(listExecTempDirs(store)).toHaveLength(0)
    expect(store.verifyWorkspace().ok).toBe(true)
    expect(store.verifyWorkspace().staleStagingCount).toBe(0)
  }, 60_000)

  it("supports HTTP/CLI active cancel, mid-execution restart recovery, and zero script re-execution on replay", async () => {
    const wsDir = makeTempDir("ms65-cancel-restart-ws-")
    let resolveStarted!: (stagingDir: string) => void
    const startedPromise = new Promise<string>((r) => {
      resolveStarted = r
    })
    const customAdapter = new IsolatedPythonResearchExecutorAdapter({
      onProcessStarted: (info) => {
        resolveStarted(info.stagingDir)
      },
    })
    const envLock = (await customAdapter.checkAvailability()).environmentLock!

    const svc1 = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms65-rec",
      hostName: "ms65-rec-test",
      port: 0,
      researchExecutorAdapter: customAdapter,
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-1",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms65-rec"],
            allowedProjects: ["ws-ms65-rec:*"],
            permissions: ALL_PERMS,
          },
        },
      ],
    })
    if (!svc1.isOwner) throw new Error("Expected owned service")
    runningServices.push(svc1)

    const token1 = svc1.issuedCredentials[0]!.token
    const store1 = svc1.workspaceRegistry.getMountedWorkspace("ws-ms65-rec").store
    store1.createProject({ projectId: "proj-rec", name: "Restart Recovery" })
    store1.putVolume({
      projectId: "proj-rec",
      artifactId: "vol-1",
      name: "CT",
      actorId: "seed",
      idempotencyKey: "seed-v1",
      grid: {
        schemaVersion: 1,
        spatial: {
          kind: "patient",
          frameId: "frame-rec",
          coordinateSystem: "LPS",
          unit: "mm",
        },
        dimensionsXYZ: [4, 4, 2],
        voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        storageOrder: "x-fastest",
        dtype: "int16",
      },
      bytes: new Uint8Array(4 * 4 * 2 * 2),
      intensityUnit: "HU",
    })

    const client1 = createClient({ baseUrl: svc1.baseUrl, token: token1 })
    const project1 = client1.projects.open("proj-rec", {
      workspaceId: "ws-ms65-rec",
    })
    await project1.runs.create({
      runId: "run-rec",
      title: "Cancel & Restart Test",
      question: "Verify cancel + crash recovery",
      inputRevisions: [{ role: "volume", artifact: { id: "vol-1", revision: 1 } }],
      budget: ResearchRunBudgetSchema.parse({}),
      idempotencyKey: "run-create-rec",
    })

    // 1. CLI active stop via `medical exec cancel`
    const cancelCard = await project1.exec.requestAuthorization({
      authorizationId: "auth-cli-cancel",
      runId: "run-rec",
      purpose: "Long-running calculation cancelled via CLI",
      expectedOutputs: { kind: "summary", description: "Summary" },
      codeSource: "import time\ntime.sleep(30)\n",
      environmentLock: envLock,
      inputScope: {
        inputRevisions: [{ id: "vol-1", revision: 1 }],
        allowedSegments: [],
        roiBoundsIjk: [0, 4, 0, 4, 0, 2],
        readOnlyInputs: true,
        writeIntent: "read_only_stats",
      },
      resourceBudget: { maxDurationMs: 25_000 },
      idempotencyKey: "req-cli-cancel",
    })
    await project1.exec.decideAuthorization({
      authorizationId: "auth-cli-cancel",
      decision: "approve",
      expectedBindingDigestSha256: cancelCard.authorization.bindingDigestSha256,
      idempotencyKey: "dec-cli-cancel",
    })

    const runPromise = project1.exec.run({
      authorizationId: "auth-cli-cancel",
      expectedBindingDigestSha256: cancelCard.authorization.bindingDigestSha256,
    })

    const activeStagingDir = await startedPromise
    expect(existsSync(activeStagingDir)).toBe(true)

    const cliCancel = await runCliJson([
      "exec",
      "cancel",
      "auth-cli-cancel",
      "--reason",
      "Stopped from CLI",
      "--url",
      svc1.baseUrl,
      "--token",
      token1,
      "--workspace",
      "ws-ms65-rec",
      "--project",
      "proj-rec",
      "--json",
    ])
    expect(cliCancel.exitCode).toBe(0)
    const cliCancelData = ExecCancelOutputSchema.parse(
      (cliCancel.json as { data: unknown }).data,
    )
    expect(cliCancelData.cancelled).toBe(true)
    expect(cliCancelData.state).toBe("cancelling")

    const cancelledRun = ExecRunOutputSchema.parse(await runPromise)
    expect(cancelledRun.receipt.outcome).toBe("cancelled")
    expect(cancelledRun.receipt.errorCode).toBe("CANCELLED")
    expect(existsSync(activeStagingDir)).toBe(false)

    // 2. Simulate unclean mid-execution crash + service restart
    const crashCard = await project1.exec.requestAuthorization({
      authorizationId: "auth-srv-crash",
      runId: "run-rec",
      purpose: "Simulate mid-execution server crash",
      expectedOutputs: { kind: "summary", description: "Summary" },
      codeSource: "def run(ctx): return {'ok': True}",
      environmentLock: envLock,
      inputScope: {
        inputRevisions: [{ id: "vol-1", revision: 1 }],
        allowedSegments: [],
        roiBoundsIjk: [0, 4, 0, 4, 0, 2],
        readOnlyInputs: true,
        writeIntent: "read_only_stats",
      },
      idempotencyKey: "req-srv-crash",
    })
    await project1.exec.decideAuthorization({
      authorizationId: "auth-srv-crash",
      decision: "approve",
      expectedBindingDigestSha256: crashCard.authorization.bindingDigestSha256,
      idempotencyKey: "dec-srv-crash",
    })
    const crashExecId = "execrun-srv-midflight"
    store1.consumeExecAuthorizationCas({
      authorizationId: "auth-srv-crash",
      projectId: "proj-rec",
      actorId: "researcher-1",
      expectedBindingDigestSha256: crashCard.authorization.bindingDigestSha256,
      executionId: crashExecId,
      nowIso: new Date().toISOString(),
    })
    const orphanExecDir = join(
      store1.paths.stagingRootDir,
      `exec-${crashExecId}`,
      "inputs",
    )
    mkdirSync(orphanExecDir, { recursive: true })
    const orphanFile = join(orphanExecDir, "manifest.json")
    writeFileSync(orphanFile, '{"orphan":1}', "utf8")
    chmodSync(orphanFile, 0o444)

    await svc1.stop()
    runningServices.pop()

    // Restart Core service with an adapter that throws if ANY script is ever executed!
    const noExecAdapter = new IsolatedPythonResearchExecutorAdapter({
      onProcessStarted: () => {
        throw new Error("Restart/reconnect/replay MUST NEVER re-execute scripts!")
      },
    })
    const svc2 = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms65-rec",
      hostName: "ms65-rec-test-2",
      port: 0,
      researchExecutorAdapter: noExecAdapter,
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-1",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms65-rec"],
            allowedProjects: ["ws-ms65-rec:*"],
            permissions: ALL_PERMS,
          },
        },
      ],
    })
    if (!svc2.isOwner) throw new Error("Expected owned service on restart")
    runningServices.push(svc2)

    expect(svc2.recoverySummary.status).toBe("ok")
    expect(svc2.recoverySummary.staleStagingCount).toBe(0)
    expect(existsSync(orphanExecDir)).toBe(false)

    const client2 = createClient({
      baseUrl: svc2.baseUrl,
      token: svc2.issuedCredentials[0]!.token,
    })
    const project2 = client2.projects.open("proj-rec", {
      workspaceId: "ws-ms65-rec",
    })
    const inspected = await project2.exec.inspectAuthorization("auth-srv-crash")
    expect(inspected.authorization.status).toBe("consumed")
    expect(inspected.authorization.executionReceipt?.outcome).toBe("interrupted")
    expect(inspected.authorization.executionReceipt?.executionId).toBe(
      crashExecId,
    )

    // Complete, archive, and replay run -> 0 script executions!
    await project2.runs.complete({
      runId: "run-rec",
      status: "failed",
      terminalReason: "Verified cancel and restart recovery",
      idempotencyKey: "complete-rec",
    })
    const archived = await project2.runs.archive({
      runId: "run-rec",
      idempotencyKey: "archive-rec",
    })
    const replayed = await project2.runs.replay({
      runId: "run-rec",
      manifest: archived.manifestRef,
    })
    expect(replayed.sideEffects.scriptExecutions).toBe(0)
    expect(replayed.sideEffects.jobsCreated).toBe(0)
  }, 60_000)

  it.runIf(CRLM_DICOM_DIR !== null)(
    "AC4: executes real authorized isolated Python ROI calculation on public clinical case CRLM-CT-1005 (TCIA Liver CT + BINARY SEG, CC BY 4.0)",
    async () => {
      const wsDir = makeTempDir("ms65-crlm-ws-")
      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms65-crlm",
        hostName: "ms65-crlm-test",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [CRLM_DICOM_DIR!],
        initialCredentials: [
          {
            principal: {
              actorId: "clinical-researcher",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms65-crlm"],
              allowedProjects: ["ws-ms65-crlm:*"],
              permissions: ALL_PERMS,
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned service")
      runningServices.push(svc)

      const client = createClient({
        baseUrl: svc.baseUrl,
        token: svc.issuedCredentials[0]!.token,
      })
      await client.projects.create({
        workspaceId: "ws-ms65-crlm",
        projectId: "proj-crlm-1005",
        name: "CRLM-CT-1005 Liver Research",
        idempotencyKey: "proj-crlm-create",
      })
      const project = client.projects.open("proj-crlm-1005", {
        workspaceId: "ws-ms65-crlm",
      })

      // Import real TCIA CRLM-CT-1005 CT (141 slices) + multi-frame BINARY DICOM SEG (5 segments)
      const ctRes = await project.studies.importFromDirectory({
        directoryPath: resolve(CRLM_DICOM_DIR!, "ct"),
        name: "CRLM-CT-1005 CT",
        idempotencyKey: "import-crlm-ct",
      })
      const ctVolumeRef = ctRes.volume

      const segFiles = readdirSync(resolve(CRLM_DICOM_DIR!, "seg")).filter((f) =>
        f.endsWith(".dcm"),
      )
      const segFilePath = resolve(CRLM_DICOM_DIR!, "seg", segFiles[0]!)
      const segRes = await project.segmentations.importFromDirectory({
        volume: ctVolumeRef,
        path: segFilePath,
        name: "CRLM-CT-1005 BINARY SEG",
        idempotencyKey: "import-crlm-seg",
      })
      const segRef = segRes.segmentation
      const segDetail = await project.segmentations.inspect(
        segRef.id,
        segRef.revision,
      )
      const tumorSeg = segDetail.segments.find(
        (s) => s.segmentNumber === 5 || s.label === "Tumor_1",
      )!
      expect(tumorSeg).toBeDefined()
      expect(tumorSeg.voxelCount).toBe(52187)
      const tumorBbox = tumorSeg.bboxIjk!

      const avail = await project.exec.getAvailability()
      const envLock = avail.executorStatus.environmentLock!

      await project.runs.create({
        runId: "run-crlm-tumor-hu",
        title: "CRLM-CT-1005 Tumor_1 ROI HU Quantification",
        question:
          "Quantify Tumor_1 ROI HU distribution and verify landmark [124, 167, 87]",
        inputRevisions: [
          { role: "volume", artifact: ctVolumeRef },
          { role: "segmentation", artifact: segRef },
        ],
        budget: ResearchRunBudgetSchema.parse({}),
        idempotencyKey: "run-crlm-create",
      })

      const crlmCode = [
        "import numpy as np",
        "def run(ctx):",
        "    m = ctx['manifest']",
        "    vol_raw = ctx['load_roi_volume']().astype(np.float64)",
        "    slope = float(m['sourceVolume'].get('rescaleSlope', 1.0))",
        "    intercept = float(m['sourceVolume'].get('rescaleIntercept', 0.0))",
        "    vol = vol_raw * slope + intercept",
        `    seg_id = '${tumorSeg.segmentId}'`,
        "    mask = ctx['load_roi_mask'](seg_id)",
        "    masked_hu = vol[mask == 1]",
        "    ox, oy, oz = m['roiOffsetIjk']",
        "    landmark_hu = int(round(vol[87 - oz, 167 - oy, 124 - ox]))",
        "    # Voxel volume from regularGrid diagonal spacing (0.771484 * 0.771484 * 1.5)",
        "    v2w = m['roiGrid']['voxelToWorld']",
        "    voxel_vol_mm3 = abs(v2w[0] * v2w[5] * v2w[10])",
        "    vol_ml = float(masked_hu.size * voxel_vol_mm3 / 1000.0)",
        "    stats = {",
        "        'patientId': 'CRLM-CT-1005',",
        "        'segmentLabel': 'Tumor_1',",
        "        'stagedSegmentIds': [s['segmentId'] for s in m['segments']],",
        "        'voxelCount': int(masked_hu.size),",
        "        'volumeMl': round(vol_ml, 6),",
        "        'meanHu': round(float(np.mean(masked_hu)), 4),",
        "        'stdHu': round(float(np.std(masked_hu)), 4),",
        "        'medianHu': round(float(np.median(masked_hu)), 4),",
        "        'minHu': int(np.min(masked_hu)),",
        "        'maxHu': int(np.max(masked_hu)),",
        "        'landmarkTumor1InteriorHu': landmark_hu,",
        "    }",
        "    return {",
        "        'summary': stats,",
        "        'measurement': {",
        "            'measurementKind': 'tumor-roi-hu-quantification',",
        "            'unit': 'HU',",
        "            'segmentId': seg_id,",
        "            'name': 'CRLM-CT-1005 Tumor_1 ROI HU Quantification',",
        "            'data': stats,",
        "        },",
        "    }",
      ].join("\n")

      const cardReq = await project.exec.requestAuthorization({
        authorizationId: "auth-crlm-tumor1",
        runId: "run-crlm-tumor-hu",
        purpose:
          "Compute Tumor_1 ROI HU statistics on public clinical case CRLM-CT-1005 (CC BY 4.0)",
        expectedOutputs: {
          kind: "measurement",
          description:
            "Verified Tumor_1 voxel count, volume (mL), HU statistics, and landmark HU",
        },
        codeSource: crlmCode,
        environmentLock: envLock,
        inputScope: {
          inputRevisions: [ctVolumeRef, segRef],
          allowedSegments: [tumorSeg.segmentId],
          roiBoundsIjk: tumorBbox,
          readOnlyInputs: true,
          writeIntent: "read_only_stats",
        },
        idempotencyKey: "req-crlm-tumor1",
      })

      await project.exec.decideAuthorization({
        authorizationId: "auth-crlm-tumor1",
        decision: "approve",
        expectedBindingDigestSha256: cardReq.authorization.bindingDigestSha256,
        idempotencyKey: "dec-crlm-tumor1",
      })

      const executed = await project.exec.run({
        authorizationId: "auth-crlm-tumor1",
        expectedBindingDigestSha256: cardReq.authorization.bindingDigestSha256,
      })

      expect(executed.receipt.status).toBe("succeeded")
      expect(executed.receipt.outcome).toBe("succeeded")
      expect(executed.receipt.exitCode).toBe(0)
      expect(executed.receipt.approvedHeadMutated).toBe(false)
      expect(executed.receipt.summary.stagedSegmentIds).toEqual([
        tumorSeg.segmentId,
      ])
      expect(executed.receipt.summary.voxelCount).toBe(52187)
      expect(Number(executed.receipt.summary.volumeMl)).toBeCloseTo(46.5916, 3)
      expect(executed.receipt.summary.landmarkTumor1InteriorHu).toBe(77)
      expect(executed.receipt.outputArtifacts).toHaveLength(1)
      expect(
        containsLocalFilesystemPath(JSON.stringify(executed.receipt)),
      ).toBe(false)

      // Confirm approvedHead untouched on both CT & SEG & published measurement
      expect((await project.reviews.getApprovedHead(segRef.id)).approvedHead).toBeNull()
      expect(
        (
          await project.reviews.getApprovedHead(
            executed.receipt.outputArtifacts[0]!.id,
          )
        ).approvedHead,
      ).toBeNull()

      const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms65-crlm").store
      expect(listExecTempDirs(store)).toHaveLength(0)
      expect(store.verifyWorkspace().ok).toBe(true)
      expect(store.verifyWorkspace().staleStagingCount).toBe(0)
    },
    120_000,
  )
})

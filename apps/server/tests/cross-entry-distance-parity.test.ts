import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import {
  AnnotationCreatePointOutputSchema,
  JobRecordSchema,
  SERVICE_PERMISSIONS,
  SpatialDistanceOutputSchema,
  SpatialInspectDistanceOutputSchema,
  containsLocalFilesystemPath,
  type ArtifactRef,
  type RegularGrid,
  type Vec3,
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
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const PY_SDK_DIR = resolve(REPO_ROOT, "packages", "sdk-python")
const STUDIO_TOOL_REGISTRY_PATH = resolve(
  REPO_ROOT,
  "apps",
  "studio",
  "src",
  "ui-bridge",
  "tool-registry.ts",
)
const TSX_CLI_PATH = resolve(
  THIS_DIR,
  "..",
  "node_modules",
  "tsx",
  "dist",
  "cli.mjs",
)

const tempDirs: string[] = []
const runningServices: OwnedWorkspaceService[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function resolvePythonSdkExecutable(): { command: string; prefixArgs: string[] } {
  const winPy = resolve(PY_SDK_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return { command: winPy, prefixArgs: [] }
  const posixPy = resolve(PY_SDK_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return { command: posixPy, prefixArgs: [] }
  return {
    command: "uv",
    prefixArgs: ["run", "--directory", PY_SDK_DIR, "--locked", "python"],
  }
}

function hasLeakedPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some(hasLeakedPath)
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(hasLeakedPath)
  }
  return false
}

async function runCliJson(
  args: string[],
  env: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string; json: unknown }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...env },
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
      parsed = e.stdout?.trim() ? JSON.parse(e.stdout) : null
    } catch {
      // non-json error output
    }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      json: parsed,
    }
  }
}

async function runPythonSdkScript(
  script: string,
  env: Record<string, string>,
): Promise<Record<string, unknown>> {
  const { command, prefixArgs } = resolvePythonSdkExecutable()
  const { stdout } = await execFileAsync(
    command,
    [...prefixArgs, "-c", script],
    {
      cwd: PY_SDK_DIR,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...env },
    },
  )
  return JSON.parse(stdout.trim()) as Record<string, unknown>
}

async function runAgentToolRegistrySubprocess(
  payload: Record<string, unknown>,
  tmpDir: string,
): Promise<Record<string, unknown>> {
  const scriptPath = join(tmpDir, "agent-distance-runner.mts")
  const registryUrl = pathToFileURL(STUDIO_TOOL_REGISTRY_PATH).href
  const sdkUrl = pathToFileURL(
    resolve(REPO_ROOT, "packages", "sdk", "dist", "index.js"),
  ).href
  const scriptContent = `
import { createClient } from ${JSON.stringify(sdkUrl)};
import { createStudioPiToolRegistry } from ${JSON.stringify(registryUrl)};

const cfg = JSON.parse(process.env.C1_AGENT_PAYLOAD!);
const client = createClient({
  baseUrl: cfg.baseUrl,
  token: cfg.token,
  workspaceId: cfg.workspaceId,
});

const scope = {
  workspaceId: cfg.workspaceId,
  projectId: cfg.projectId,
  authorizationEpoch: "epoch-c1-parity",
  principalId: "agent-c1-parity",
  sessionId: "sess-c1-parity",
  taskIntent: "edit",
  pinnedVolumeRef: cfg.volumeRef,
  pinnedSegmentationRef: null,
  frameId: cfg.frameId,
  commentId: null,
  deliveryId: null,
  commentGrantId: null,
  runId: null,
  allowedSegmentIds: null,
  roiBoundsIjk: null,
  liveUiSessionId: null,
  allowLiveUiActions: false,
};

const hostScope = {
  workspaceId: scope.workspaceId,
  principalId: scope.principalId,
  actorRole: "researcher",
  authorizationEpoch: scope.authorizationEpoch,
  pinnedRevisions: {
    volume: \`\${scope.pinnedVolumeRef.id}@\${scope.pinnedVolumeRef.revision}\`,
  },
  domainAttributes: {
    projectId: scope.projectId,
    taskIntent: scope.taskIntent,
  },
};

const registry = createStudioPiToolRegistry({
  client,
  getTaskScope: () => scope,
  liveUiBridge: {
    isConnected: () => false,
    getSnapshot: () => null,
    focus: async () => { throw new Error("unused"); },
  },
});

registry.setActiveWorkflowGroups(["measure"]);
const listedTools = await registry.port.listTools(hostScope);
const toolNames = listedTools.map((t) => t.name);

const createPointTool = await registry.port.getTool("annotation.createPoint", hostScope);
const distanceTool = await registry.port.getTool("spatial.distance", hostScope);
const inspectDistanceTool = await registry.port.getTool("spatial.inspectDistance", hostScope);
if (!createPointTool || !distanceTool || !inspectDistanceTool) {
  throw new Error("Missing measurement tools in StudioPiToolRegistry: " + JSON.stringify(toolNames));
}

const mkCtx = (key) => ({
  scope: hostScope,
  idempotencyKey: key,
  turnId: "turn-c1",
  callId: key,
});

const lmA = await createPointTool.execute(
  { label: cfg.labelA, pointLPS: cfg.pointA },
  mkCtx(cfg.idempotencyPrefix + ":pt-a"),
);
const lmB = await createPointTool.execute(
  { label: cfg.labelB, pointLPS: cfg.pointB },
  mkCtx(cfg.idempotencyPrefix + ":pt-b"),
);
const dist = await distanceTool.execute(
  {
    definition: "point-to-point",
    pointA: { kind: "landmark", annotation: lmA.output.annotation },
    pointB: { kind: "landmark", annotation: lmB.output.annotation },
  },
  mkCtx(cfg.idempotencyPrefix + ":dist"),
);
const inspectedOwn = await inspectDistanceTool.execute(
  { measurement: dist.output.measurement },
  mkCtx(cfg.idempotencyPrefix + ":inspect-own"),
);
const inspectedExternal = await inspectDistanceTool.execute(
  { measurement: cfg.externalMeasurementRef },
  mkCtx(cfg.idempotencyPrefix + ":inspect-ext"),
);

process.stdout.write(JSON.stringify({
  toolNames,
  toolPromptBytes: registry.getMetrics().toolPromptBytes,
  lmA: lmA.output,
  lmB: lmB.output,
  dist: dist.output,
  inspectedOwn: inspectedOwn.output,
  inspectedExternal: inspectedExternal.output,
}));
`
  writeFileSync(scriptPath, scriptContent, "utf8")
  const { stdout } = await execFileAsync(
    process.execPath,
    [TSX_CLI_PATH, scriptPath],
    {
      cwd: REPO_ROOT,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        C1_AGENT_PAYLOAD: JSON.stringify(payload),
      },
    },
  )
  return JSON.parse(stdout.trim()) as Record<string, unknown>
}

function seedVolumeArtifact(
  svc: OwnedWorkspaceService,
  workspaceId: string,
  projectId: string,
  volumeId: string,
  grid: RegularGrid,
): ArtifactRef {
  const store = svc.runtime.workspaceRegistry.getMountedWorkspace(workspaceId).store
  const [nx, ny, nz] = grid.dimensionsXYZ
  const rawBytes = new Uint8Array(nx * ny * nz * 2)
  const sha = sha256Hex(rawBytes)
  const res = store.putArtifact({
    projectId,
    artifactId: volumeId,
    kind: "volume",
    name: `Seed Volume ${volumeId}`,
    actorId: "seed-actor",
    idempotencyKey: `seed-vol-${volumeId}`,
    operationName: "study.import",
    bytes: rawBytes,
    mediaType: "application/octet-stream",
    assetRole: "volume-data",
    spatial: grid.spatial,
    payload: {
      schemaVersion: 1,
      kind: "volume",
      grid,
      regularGrid: grid,
      arrayDescriptor: {
        schemaVersion: 1,
        dtype: "int16",
        endianness: "little",
        memoryOrder: "zyx",
        storageOrder: "x-fastest",
        shapeZYX: [nz, ny, nx],
        byteOffset: 0,
        byteLength: rawBytes.byteLength,
      },
      computeAssetId: `asset-${sha}`,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
    },
  })
  return { id: res.revision.id, revision: res.revision.revision }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    try {
      await runningServices.pop()!.stop()
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {
      // ignore temp cleanup errors
    }
  }
})

describe("C1: Cross-Entry 5.000000 mm Landmark Distance Parity (CLI / TS SDK / Python SDK / Agent / Restart Replay)", () => {
  it(
    "verifies exact 5.000000 mm parity across CLI, TypeScript SDK, Python SDK, StudioPiToolRegistry Agent, and Core restart replay on both Slicer T2 and CRLM oblique pairs, plus 422 SPATIAL_MISMATCH and zero-VTK interactive pool",
    async () => {
      const wsDir = makeTempDir("c1-parity-ws-")
      const runnerDir = makeTempDir("c1-parity-run-")
      const workspaceId = "ws-c1-parity"
      const writerToken = "c1-parity-writer-token"
      const readerToken = "c1-parity-reader-token"

      const credentials = [
        {
          token: writerToken,
          principal: {
            schemaVersion: 1 as const,
            actorId: "researcher-c1",
            principalKind: "cli" as const,
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          token: readerToken,
          principal: {
            schemaVersion: 1 as const,
            actorId: "reader-c1",
            principalKind: "cli" as const,
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ]

      const svc1 = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId,
        hostName: "c1-parity-1",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        initialCredentials: credentials,
      })
      if (!svc1.isOwner) throw new Error("Expected owned Core service")
      runningServices.push(svc1)

      const tsWriter = createClient({
        baseUrl: svc1.baseUrl,
        token: writerToken,
        workspaceId,
      })
      const createdProj = await tsWriter.projects.create({
        name: "C1 Cross-Entry 5mm Parity",
        projectId: "proj-c1-parity",
        idempotencyKey: "c1-create-proj",
      })
      const projectId = createdProj.projectId
      const tsProj = tsWriter.projects.open(projectId)

      // Seed CRLM-compatible anisotropic volume (spacing 0.75 x 0.75 x 2.0 mm) for oblique 3D 5.000000 mm landmarks:
      // Point A = [-100, -120, -250], Point B = [-97, -120, -246] -> delta = [3, 0, 4] (spans 2 axial slices!) -> exact 5.000000 mm!
      const CRLM_FRAME = "frame-crlm-oblique"
      const crlmGrid: RegularGrid = {
        schemaVersion: 1,
        spatial: {
          kind: "patient",
          frameId: CRLM_FRAME,
          dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.8.498.1005",
          coordinateSystem: "LPS",
          unit: "mm",
        },
        dimensionsXYZ: [32, 32, 24],
        voxelToWorld: [
          0.75, 0, 0, -100,
          0, 0.75, 0, -120,
          0, 0, 2.0, -250,
          0, 0, 0, 1,
        ],
        storageOrder: "x-fastest",
        dtype: "int16",
      }
      const crlmVolRef = seedVolumeArtifact(
        svc1,
        workspaceId,
        projectId,
        "vol-crlm-1005-syn",
        crlmGrid,
      )

      const SLICER_FRAME = "frame-slicer-world"
      const SLICER_A: Vec3 = [3, -12, 4]
      const SLICER_B: Vec3 = [7, -15, 4]

      const CRLM_OBLIQUE_A: Vec3 = [-100, -120, -250]
      const CRLM_OBLIQUE_B: Vec3 = [-97, -120, -246]

      const cliEnv = {
        MS_SERVICE_URL: svc1.baseUrl,
        MS_TOKEN: writerToken,
        MS_WORKSPACE_ID: workspaceId,
        MS_PROJECT_ID: projectId,
      }

      // --- Entry 1: CLI (Slicer T2 exact 5.000000 mm pair) ---
      const cliLmA = await runCliJson(
        [
          "annotation",
          "create-point",
          "--label",
          "CLI_Slicer_F1",
          "--point-lps",
          "3,-12,4",
          "--frame-id",
          SLICER_FRAME,
          "--idempotency-key",
          "c1-cli-lm-a",
          "--json",
        ],
        cliEnv,
      )
      expect(cliLmA.exitCode).toBe(0)
      const lmACli = AnnotationCreatePointOutputSchema.parse(
        (cliLmA.json as { data: unknown }).data,
      )

      const cliLmB = await runCliJson(
        [
          "annotation",
          "create-point",
          "--label",
          "CLI_Slicer_F2",
          "--point-lps",
          "7,-15,4",
          "--frame-id",
          SLICER_FRAME,
          "--idempotency-key",
          "c1-cli-lm-b",
          "--json",
        ],
        cliEnv,
      )
      expect(cliLmB.exitCode).toBe(0)
      const lmBCli = AnnotationCreatePointOutputSchema.parse(
        (cliLmB.json as { data: unknown }).data,
      )

      const cliDistRes = await runCliJson(
        [
          "spatial",
          "distance",
          "--definition",
          "point-to-point",
          "--point-a",
          `${lmACli.annotation.id}@${lmACli.annotation.revision}`,
          "--point-b",
          `${lmBCli.annotation.id}@${lmBCli.annotation.revision}`,
          "--idempotency-key",
          "c1-cli-dist-slicer",
          "--json",
        ],
        cliEnv,
      )
      expect(cliDistRes.exitCode).toBe(0)
      expect(hasLeakedPath(cliDistRes.json)).toBe(false)
      const cliJob = JobRecordSchema.parse(
        (cliDistRes.json as { data: unknown }).data,
      )
      const cliDist = SpatialDistanceOutputSchema.parse(cliJob.result)
      expect(Math.abs(cliDist.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(cliDist.unit).toBe("mm")
      expect(cliDist.coordinateSystem).toBe("LPS")
      expect(cliDist.frameId).toBe(SLICER_FRAME)
      expect(cliDist.pointA).toEqual(SLICER_A)
      expect(cliDist.pointB).toEqual(SLICER_B)

      const cliInspectRes = await runCliJson(
        [
          "spatial",
          "inspect-distance",
          "--measurement",
          `${cliDist.measurement.id}@${cliDist.measurement.revision}`,
          "--json",
        ],
        cliEnv,
      )
      expect(cliInspectRes.exitCode).toBe(0)
      const cliInspected = SpatialInspectDistanceOutputSchema.parse(
        (cliInspectRes.json as { data: unknown }).data,
      )
      expect(cliInspected.resultDigestSha256).toBe(cliDist.resultDigestSha256)

      // --- Entry 2: TypeScript SDK (creates Slicer T2 & CRLM oblique 5.000000 mm, inspects CLI result) ---
      const tsInspectCli = await tsProj.spatial.inspectDistance(cliDist.measurement)
      expect(Math.abs(tsInspectCli.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(tsInspectCli.resultDigestSha256).toBe(cliDist.resultDigestSha256)
      expect(tsInspectCli.pointA).toEqual(SLICER_A)
      expect(tsInspectCli.pointB).toEqual(SLICER_B)

      const tsLmA = await tsProj.annotations.createPoint({
        label: "TS_CRLM_Oblique_A",
        pointLPS: CRLM_OBLIQUE_A,
        referenceArtifact: crlmVolRef,
        idempotencyKey: "c1-ts-crlm-a",
      })
      const tsLmB = await tsProj.annotations.createPoint({
        label: "TS_CRLM_Oblique_B",
        pointLPS: CRLM_OBLIQUE_B,
        referenceArtifact: crlmVolRef,
        idempotencyKey: "c1-ts-crlm-b",
      })
      const tsDistCrlm = await (
        await tsProj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: tsLmA.annotation },
          pointB: { kind: "landmark", annotation: tsLmB.annotation },
          idempotencyKey: "c1-ts-dist-crlm",
        })
      ).waitForResult()
      expect(Math.abs(tsDistCrlm.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(tsDistCrlm.output.unit).toBe("mm")
      expect(tsDistCrlm.output.frameId).toBe(CRLM_FRAME)
      expect(tsDistCrlm.pointA).toEqual(CRLM_OBLIQUE_A)
      expect(tsDistCrlm.pointB).toEqual(CRLM_OBLIQUE_B)

      // --- Entry 3: Python SDK (same live Core server!) ---
      const pyScript = `
import json, os
from medical_spatial import MedicalSpatialClient

with MedicalSpatialClient(
    os.environ["MS_SERVICE_URL"],
    token=os.environ["MS_TOKEN"],
    workspace_id=os.environ["MS_WORKSPACE_ID"],
    project_id=os.environ["MS_PROJECT_ID"],
) as client:
    proj = client.projects.open(os.environ["MS_PROJECT_ID"])
    lm_a = proj.execute_operation(
        "annotation.createPoint",
        {
            "label": "PY_Slicer_F1",
            "pointLPS": [3, -12, 4],
            "frameId": ${JSON.stringify(SLICER_FRAME)},
        },
        idempotency_key="c1-py-lm-a",
    )["data"]
    lm_b = proj.execute_operation(
        "annotation.createPoint",
        {
            "label": "PY_Slicer_F2",
            "pointLPS": [7, -15, 4],
            "frameId": ${JSON.stringify(SLICER_FRAME)},
        },
        idempotency_key="c1-py-lm-b",
    )["data"]
    dist_res = proj.execute_operation(
        "spatial.distance",
        {
            "definition": "point-to-point",
            "pointA": {"kind": "landmark", "annotation": lm_a["annotation"]},
            "pointB": {"kind": "landmark", "annotation": lm_b["annotation"]},
        },
        idempotency_key="c1-py-dist-slicer",
    )
    if "jobId" in dist_res:
        job = proj.jobs.wait(dist_res["jobId"], raise_on_failure=True)
        dist_out = job["result"]
    else:
        dist_out = dist_res["data"]

    inspected_cli = proj.execute_operation(
        "spatial.inspectDistance",
        {"measurement": json.loads(os.environ["CLI_MEAS_REF"])},
    )["data"]
    inspected_crlm = proj.execute_operation(
        "spatial.inspectDistance",
        {"measurement": json.loads(os.environ["CRLM_MEAS_REF"])},
    )["data"]
    print(json.dumps({
        "dist": dist_out,
        "inspectedCli": inspected_cli,
        "inspectedCrlm": inspected_crlm,
    }))
`
      const pyResult = await runPythonSdkScript(pyScript, {
        ...cliEnv,
        CLI_MEAS_REF: JSON.stringify(cliDist.measurement),
        CRLM_MEAS_REF: JSON.stringify(tsDistCrlm.measurement),
      })
      expect(hasLeakedPath(pyResult)).toBe(false)
      const pyDist = SpatialDistanceOutputSchema.parse(pyResult.dist)
      const pyInspectCli = SpatialInspectDistanceOutputSchema.parse(
        pyResult.inspectedCli,
      )
      const pyInspectCrlm = SpatialInspectDistanceOutputSchema.parse(
        pyResult.inspectedCrlm,
      )
      expect(Math.abs(pyDist.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(pyDist.pointA).toEqual(SLICER_A)
      expect(pyDist.pointB).toEqual(SLICER_B)
      expect(pyDist.resultDigestSha256).toBe(cliDist.resultDigestSha256)
      expect(pyInspectCli.resultDigestSha256).toBe(cliDist.resultDigestSha256)
      expect(Math.abs(pyInspectCrlm.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(pyInspectCrlm.resultDigestSha256).toBe(
        tsDistCrlm.output.resultDigestSha256,
      )

      // --- Entry 4: Agent tool path (real StudioPiToolRegistry against SAME live Core server!) ---
      const agentRes = await runAgentToolRegistrySubprocess(
        {
          baseUrl: svc1.baseUrl,
          token: writerToken,
          workspaceId,
          projectId,
          volumeRef: crlmVolRef,
          frameId: CRLM_FRAME,
          labelA: "Agent_CRLM_A",
          labelB: "Agent_CRLM_B",
          pointA: CRLM_OBLIQUE_A,
          pointB: CRLM_OBLIQUE_B,
          idempotencyPrefix: "c1-agent-crlm",
          externalMeasurementRef: tsDistCrlm.measurement,
        },
        runnerDir,
      )
      expect(hasLeakedPath(agentRes)).toBe(false)
      expect(agentRes.toolNames).toContain("annotation.createPoint")
      expect(agentRes.toolNames).toContain("spatial.distance")
      expect(agentRes.toolNames).toContain("spatial.inspectDistance")
      expect(Number(agentRes.toolPromptBytes)).toBeLessThanOrEqual(6_144)

      const agentDist = SpatialDistanceOutputSchema.parse(agentRes.dist)
      const agentInspectOwn = SpatialInspectDistanceOutputSchema.parse(
        agentRes.inspectedOwn,
      )
      const agentInspectTs = SpatialInspectDistanceOutputSchema.parse(
        agentRes.inspectedExternal,
      )
      expect(Math.abs(agentDist.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(agentDist.unit).toBe("mm")
      expect(agentDist.frameId).toBe(CRLM_FRAME)
      expect(agentDist.pointA).toEqual(CRLM_OBLIQUE_A)
      expect(agentDist.pointB).toEqual(CRLM_OBLIQUE_B)
      expect(agentDist.resultDigestSha256).toBe(tsDistCrlm.output.resultDigestSha256)
      expect(agentInspectOwn.resultDigestSha256).toBe(agentDist.resultDigestSha256)
      expect(agentInspectTs.resultDigestSha256).toBe(
        tsDistCrlm.output.resultDigestSha256,
      )

      // --- Negative Checks BEFORE restart ---
      // 1. Cross-frame distance strictly rejected with HTTP 422 SPATIAL_MISMATCH
      await expect(
        tsProj.spatial.distance({
          definition: "point-to-point",
          pointA: { kind: "landmark", annotation: lmACli.annotation }, // frame-slicer-world
          pointB: { kind: "landmark", annotation: tsLmA.annotation }, // frame-crlm-oblique
          idempotencyKey: "c1-neg-cross-frame",
        }),
      ).rejects.toMatchObject({
        code: "SPATIAL_MISMATCH",
        httpStatus: 422,
      })

      // 2. Interactive worker pool loaded ZERO heavy modules (VTK / SimpleITK) for point-to-point distance!
      const healthBeforeRestart = await tsWriter.health()
      expect(healthBeforeRestart.data.worker.status).toBe("ok")
      expect(healthBeforeRestart.data.worker.loadedHeavyModules ?? []).toEqual([])

      // --- Entry 5: Core Restart Replay ---
      await svc1.stop()
      runningServices.pop()

      const svc2 = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId,
        hostName: "c1-parity-restarted",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        initialCredentials: credentials,
      })
      if (!svc2.isOwner) throw new Error("Expected owned restarted Core service")
      runningServices.push(svc2)

      const tsReaderAfter = createClient({
        baseUrl: svc2.baseUrl,
        token: readerToken,
        workspaceId,
      })
      const roProjAfter = tsReaderAfter.projects.open(projectId)

      // Inspect ALL persisted measurements (CLI, TS SDK, Python SDK, Agent) after restart!
      const [
        afterCli,
        afterTsCrlm,
        afterPy,
        afterAgent,
      ] = await Promise.all([
        roProjAfter.spatial.inspectDistance(cliDist.measurement),
        roProjAfter.spatial.inspectDistance(tsDistCrlm.measurement),
        roProjAfter.spatial.inspectDistance(pyDist.measurement),
        roProjAfter.spatial.inspectDistance(agentDist.measurement),
      ])

      for (const rec of [afterCli, afterPy]) {
        expect(Math.abs(rec.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
        expect(rec.unit).toBe("mm")
        expect(rec.coordinateSystem).toBe("LPS")
        expect(rec.frameId).toBe(SLICER_FRAME)
        expect(rec.pointA).toEqual(SLICER_A)
        expect(rec.pointB).toEqual(SLICER_B)
        expect(rec.resultDigestSha256).toBe(cliDist.resultDigestSha256)
      }
      for (const rec of [afterTsCrlm, afterAgent]) {
        expect(Math.abs(rec.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
        expect(rec.unit).toBe("mm")
        expect(rec.coordinateSystem).toBe("LPS")
        expect(rec.frameId).toBe(CRLM_FRAME)
        expect(rec.pointA).toEqual(CRLM_OBLIQUE_A)
        expect(rec.pointB).toEqual(CRLM_OBLIQUE_B)
        expect(rec.resultDigestSha256).toBe(tsDistCrlm.output.resultDigestSha256)
      }

      // Also verify CLI & Python SDK replay identically against the restarted Core server!
      const cliReplay = await runCliJson(
        [
          "spatial",
          "inspect-distance",
          "--measurement",
          `${agentDist.measurement.id}@${agentDist.measurement.revision}`,
          "--json",
        ],
        {
          ...cliEnv,
          MS_SERVICE_URL: svc2.baseUrl,
          MS_TOKEN: readerToken,
        },
      )
      expect(cliReplay.exitCode).toBe(0)
      const cliReplayData = SpatialInspectDistanceOutputSchema.parse(
        (cliReplay.json as { data: unknown }).data,
      )
      expect(Math.abs(cliReplayData.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(cliReplayData.resultDigestSha256).toBe(
        tsDistCrlm.output.resultDigestSha256,
      )

      const pyReplayScript = `
import json, os
from medical_spatial import MedicalSpatialClient

with MedicalSpatialClient(
    os.environ["MS_SERVICE_URL"],
    token=os.environ["MS_TOKEN"],
    workspace_id=os.environ["MS_WORKSPACE_ID"],
    project_id=os.environ["MS_PROJECT_ID"],
) as client:
    proj = client.projects.open(os.environ["MS_PROJECT_ID"])
    out = proj.execute_operation(
        "spatial.inspectDistance",
        {"measurement": json.loads(os.environ["AGENT_MEAS_REF"])},
    )["data"]
    print(json.dumps(out))
`
      const pyReplay = SpatialInspectDistanceOutputSchema.parse(
        await runPythonSdkScript(pyReplayScript, {
          ...cliEnv,
          MS_SERVICE_URL: svc2.baseUrl,
          MS_TOKEN: readerToken,
          AGENT_MEAS_REF: JSON.stringify(agentDist.measurement),
        }),
      )
      expect(Math.abs(pyReplay.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(pyReplay.resultDigestSha256).toBe(
        tsDistCrlm.output.resultDigestSha256,
      )

      // Post-restart interactive worker still loaded ZERO heavy VTK/SimpleITK modules!
      const healthAfterRestart = await tsReaderAfter.health()
      expect(healthAfterRestart.data.worker.loadedHeavyModules ?? []).toEqual([])
    },
    120_000,
  )
})

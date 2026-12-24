import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  AgentRuntimeError,
  AgentSessionRuntime,
  ModelCatalogService,
  type EgressAuthorizationPolicy,
  type HostIdentityPort,
  type HostSessionScope,
  type HostStoragePort,
  type ModelTurnStreamEvent,
} from "@medical-spatial/agent-sdk"
import type {
  AgentChatCompletionRequest,
  AgentChatCompletionResult,
  AgentChatStreamEvent,
  ArtifactRef,
} from "@medical-spatial/contracts"
import { createClient, type MedicalSpatialClient } from "@medical-spatial/sdk"
import {
  ServerProxyModelDriver,
  type ServerProxyProviderTarget,
} from "../src/lib/server-proxy-model-driver.js"
import {
  StudioAgentSessionStorage,
  StudioPiAgentOrchestrator,
} from "../src/lib/studio-pi-orchestrator.js"
import {
  StudioLiveUiBridge,
  StudioUiBridgeError,
  createStudioPiToolRegistry,
  type StudioLiveUiSessionAdapter,
  type StudioTaskAuthorizationScope,
  type StudioToolWorkflowGroup,
} from "../src/ui-bridge/index.js"

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const SERVER_MANAGER_URL = new URL(
  `file:///${resolve(REPO_ROOT, "apps", "server", "dist", "service-manager.js").replaceAll("\\", "/")}`,
).href
const CONTRACTS_URL = new URL(
  `file:///${resolve(REPO_ROOT, "packages", "contracts", "dist", "index.js").replaceAll("\\", "/")}`,
).href

function makeLiveUiBridge(scope: StudioTaskAuthorizationScope) {
  const adapter: StudioLiveUiSessionAdapter = {
    getBinding: () => ({
      connected: true,
      sessionId: scope.liveUiSessionId ?? "ui-sess-1",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      authorizationEpoch: scope.authorizationEpoch,
      activeViewportId: "vp-axial",
      isUserDrawing: false,
    }),
    getViewState: () => ({
      sessionId: scope.liveUiSessionId ?? "ui-sess-1",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      activeViewportId: "vp-axial",
      plane: "axial",
      sliceIndex: 10,
      windowWidth: 400,
      windowLevel: 40,
      crosshairVoxel: [32, 32, 10],
      viewportRevision: 1,
      followModeActive: false,
    }),
    captureViewerSnapshot: () => ({
      sessionId: scope.liveUiSessionId ?? "ui-sess-1",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      viewportId: "vp-axial",
      viewportRevision: 1,
      plane: "axial",
      sliceIndex: 10,
      windowWidth: 400,
      windowLevel: 40,
      pixelWidth: 256,
      pixelHeight: 256,
      imageDigestSha256: "a".repeat(64),
      excludesOverlays: true,
    }),
    focusAnchor: (req) => ({
      focused: true,
      plane: req.plane,
      sliceIndex: req.sliceIndex,
      preservedUserReturnView: true,
    }),
  }
  return new StudioLiveUiBridge(adapter)
}

function makeHostScope(
  scope: StudioTaskAuthorizationScope,
  extraDomain?: Record<string, string | number | boolean | null>,
): HostSessionScope {
  return {
    workspaceId: scope.workspaceId,
    principalId: scope.principalId,
    actorRole: "researcher",
    authorizationEpoch: scope.authorizationEpoch,
    pinnedRevisions: {
      volume: `${scope.pinnedVolumeRef.id}@${scope.pinnedVolumeRef.revision}`,
      ...(scope.pinnedSegmentationRef
        ? {
            segmentation: `${scope.pinnedSegmentationRef.id}@${scope.pinnedSegmentationRef.revision}`,
          }
        : {}),
    },
    domainAttributes: {
      projectId: scope.projectId,
      taskIntent: scope.taskIntent,
      ...(extraDomain ?? {}),
    },
  }
}

interface LiveGrantCoreHandle {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly askGrantId: string
  readonly askGrantToken: string
  readonly editGrantId: string
  readonly editGrantToken: string
  readonly commentId: string
  readonly deliveryId: string
  readonly stop: () => Promise<void>
}

async function startLiveCoreWithCommentGrants(): Promise<LiveGrantCoreHandle> {
  const wsDir = mkdtempSync(join(tmpdir(), "ms-studio-a2-live-"))
  const script = `
    import { ensureWorkspaceService } from ${JSON.stringify(SERVER_MANAGER_URL)};
    import { SERVICE_PERMISSIONS } from ${JSON.stringify(CONTRACTS_URL)};
    const wsDir = process.env.MS_LIVE_WS_DIR;
    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-live-grant",
      hostName: "studio-a2-live",
      mode: "standalone",
      port: 0,
      persistentWorker: false,
      initialCredentials: [{
        principal: {
          actorId: "clinician-admin",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: ["ws-live-grant"],
          allowedProjects: ["proj-live"],
          permissions: Object.values(SERVICE_PERMISSIONS),
        },
      }],
    });
    const store = svc.workspaceRegistry.getMountedWorkspace("ws-live-grant").store;
    store.createProject({ projectId: "proj-live", name: "Live Grant Study" });
    const volGrid = {
      schemaVersion: 1,
      spatial: {
        kind: "patient",
        frameId: "frame-live-1",
        dicomFrameOfReferenceUID: "1.2.840.10008.77.2.1",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [4, 4, 2],
      voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      storageOrder: "x-fastest",
      dtype: "int16",
    };
    const vol = store.putVolume({
      projectId: "proj-live",
      artifactId: "vol-ct",
      name: "Live CT Volume",
      actorId: "clinician-admin",
      idempotencyKey: "k-seed-vol",
      grid: volGrid,
      bytes: new Uint8Array(64),
      metadata: {},
    });
    store.createComment({
      projectId: "proj-live",
      commentId: "cmt-live-1",
      volume: { id: vol.revision.id, revision: vol.revision.revision },
      target: null,
      segmentIds: [],
      frameId: "frame-live-1",
      anchor: {
        kind: "point",
        pointLPS: [1, 2, 0],
        voxelIjk: [1, 2, 0],
        continuousVoxelIjk: [1, 2, 0],
        sliceIndex: 0,
        plane: "axial",
        matchedVoxelCount: 1,
        voxelSetSha256: "0".repeat(64),
      },
      observation: null,
      message: "Check lesion margin and measure distance.",
      actorId: "clinician-admin",
      idempotencyKey: "k-seed-cmt",
      inputHash: "a".repeat(64),
      buildOutput: (comment, sideEffects) => ({ comment, sideEffects }),
    });
    store.createCommentGrant({
      projectId: "proj-live",
      commentId: "cmt-live-1",
      grantId: "cgrant-live-ask",
      deliveryId: "cdeliv-live-ask",
      intent: "ask",
      targetSessionId: "sess-live-ask",
      target: null,
      baseApprovedAtGrant: null,
      allowedSegments: [],
      roiIjk: null,
      roiBoundsLPS: null,
      roiPolygon: null,
      allowedOperations: [
        "observation.bundle",
        "image.slice",
        "image.montage",
        "image.crop",
        "segmentation.inspect",
        "history.diff",
        "comment.inspect",
        "comment.reply",
        "run.inspect",
        "spatial.inspectDistance",
      ],
      allowMaskWrite: false,
      allowDraftCreate: false,
      allowSubmitReview: false,
      actorId: "clinician-admin",
      idempotencyKey: "k-seed-grant-ask",
      inputHash: "b".repeat(64),
      buildOutput: (comment, grant, delivery, sideEffects) => ({ comment, grant, delivery, sideEffects }),
    });
    store.createCommentGrant({
      projectId: "proj-live",
      commentId: "cmt-live-1",
      grantId: "cgrant-live-edit",
      deliveryId: "cdeliv-live-edit",
      intent: "edit",
      targetSessionId: "sess-live-edit",
      target: null,
      baseApprovedAtGrant: null,
      allowedSegments: [],
      roiIjk: null,
      roiBoundsLPS: null,
      roiPolygon: null,
      allowedOperations: [
        "observation.bundle",
        "image.slice",
        "image.montage",
        "image.crop",
        "segmentation.inspect",
        "history.diff",
        "comment.inspect",
        "comment.reply",
        "run.inspect",
        "spatial.inspectDistance",
        "annotation.createPoint",
        "spatial.distance",
        "draft.create",
        "segmentation.applyPatch",
        "annotation.applyStroke",
        "draft.submitReview",
      ],
      allowMaskWrite: true,
      allowDraftCreate: true,
      allowSubmitReview: true,
      actorId: "clinician-admin",
      idempotencyKey: "k-seed-grant-edit",
      inputHash: "c".repeat(64),
      buildOutput: (comment, grant, delivery, sideEffects) => ({ comment, grant, delivery, sideEffects }),
    });
    const fullPerms = Object.values(SERVICE_PERMISSIONS);
    const askCred = svc.authManager.issueCredential({
      principal: {
        actorId: "agent-live-ask",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: ["ws-live-grant"],
        allowedProjects: ["proj-live"],
        permissions: fullPerms,
        commentGrantId: "cgrant-live-ask",
      },
    });
    const editCred = svc.authManager.issueCredential({
      principal: {
        actorId: "agent-live-edit",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: ["ws-live-grant"],
        allowedProjects: ["proj-live"],
        permissions: fullPerms,
        commentGrantId: "cgrant-live-edit",
      },
    });
    process.stdout.write(JSON.stringify({
      baseUrl: svc.baseUrl,
      workspaceId: "ws-live-grant",
      projectId: "proj-live",
      askGrantId: "cgrant-live-ask",
      askGrantToken: askCred.token,
      editGrantId: "cgrant-live-edit",
      editGrantToken: editCred.token,
      commentId: "cmt-live-1",
      deliveryId: "cdeliv-live-ask",
    }) + "\\n");
    process.stdin.resume();
    const shutdown = async () => {
      await svc.stop();
      process.exit(0);
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    process.stdin.once("end", shutdown);
  `

  const child: ChildProcess = spawn(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, MS_LIVE_WS_DIR: wsDir },
    },
  )

  const info = await new Promise<Omit<LiveGrantCoreHandle, "stop">>(
    (resolveReady, rejectReady) => {
      let out = ""
      let err = ""
      const timer = setTimeout(() => {
        child.kill("SIGTERM")
        rejectReady(new Error(`Live grant Core startup timeout.\nout=${out}\nerr=${err}`))
      }, 20_000)

      child.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8")
        const nl = out.indexOf("\n")
        if (nl !== -1) {
          clearTimeout(timer)
          try {
            resolveReady(
              JSON.parse(out.slice(0, nl).trim()) as Omit<
                LiveGrantCoreHandle,
                "stop"
              >,
            )
          } catch (e) {
            rejectReady(e)
          }
        }
      })
      child.stderr?.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8")
      })
      child.once("exit", (code) => {
        clearTimeout(timer)
        rejectReady(new Error(`Live grant Core exited early (${code}).\nerr=${err}`))
      })
    },
  )

  const stop = async () => {
    if (!child.killed && child.exitCode === null) {
      child.stdin?.end()
      child.kill("SIGTERM")
      await new Promise<void>((done) => {
        const force = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL")
          done()
        }, 5_000)
        child.once("exit", () => {
          clearTimeout(force)
          done()
        })
      })
    }
    rmSync(wsDir, { recursive: true, force: true })
  }

  return { ...info, stop }
}

function createDiscoveryMockClient(config: {
  availableOperationIds: () => string[] | unknown
  workspaceInspectDenied?: boolean
  projectInspectDenied?: boolean
  workspaceInspectDelay?: () => Promise<void>
}) {
  const calls = {
    workspaceInspect: 0,
    projectInspect: 0,
    listSummary: 0,
    sliceArgs: [] as Array<Record<string, unknown>>,
    bundleArgs: [] as Array<Record<string, unknown>>,
    replyArgs: [] as Array<Record<string, unknown>>,
    draftCreateArgs: [] as Array<Record<string, unknown>>,
    applyPatchArgs: [] as Array<Record<string, unknown>>,
    createPointArgs: [] as Array<Record<string, unknown>>,
    distanceArgs: [] as Array<Record<string, unknown>>,
    inspectDistanceArgs: [] as ArtifactRef[],
  }

  const projectClient = {
    inspect: async () => {
      calls.projectInspect += 1
      if (config.projectInspectDenied) {
        const err = new Error("Forbidden for grant-scoped token") as Error & {
          code?: string
          httpStatus?: number
        }
        err.code = "PERMISSION_DENIED"
        err.httpStatus = 403
        throw err
      }
      return {
        schemaVersion: 1,
        workspaceId: "ws-disc",
        projectId: "proj-a",
        project: {
          projectId: "proj-a",
          workspaceId: "ws-disc",
          name: "Project A",
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
        entrySceneRef: null,
        artifacts: [],
        totalArtifactCount: 0,
        nextCursor: null,
        availableOperationIds: config.availableOperationIds(),
      }
    },
    observations: {
      slice: async (opts: Record<string, unknown>) => {
        calls.sliceArgs.push(opts)
        return {
          observationId: "obs-slice-1",
          plane: opts.plane ?? "axial",
          widthPx: 64,
          heightPx: 64,
        }
      },
      montage: async () => ({
        observationId: "obs-m-1",
        widthPx: 128,
        heightPx: 64,
        tiles: [],
      }),
      crop: async () => ({
        observationId: "obs-c-1",
        widthPx: 64,
        heightPx: 64,
      }),
      bundle: async (opts: Record<string, unknown>) => {
        calls.bundleArgs.push(opts)
        return {
          bundleId: "bnd-1",
          status: "complete",
          items: [],
          metrics: { actualPixels: 1024 },
        }
      },
    },
    segmentations: {
      inspect: async (id: string, revision: number) => ({
        segmentation: { id, revision },
        segments: [],
      }),
    },
    history: {
      diff: async () => ({ unchanged: true }),
    },
    comments: {
      inspect: async (commentId: string) => ({
        comment: { commentId },
        replies: [],
        grants: [],
      }),
      reply: async (opts: Record<string, unknown>) => {
        calls.replyArgs.push(opts)
        return {
          reply: {
            replyId: String(opts.replyId ?? "reply-1"),
            reviewId: opts.reviewId ?? null,
          },
          receipt: { operationId: "op-reply-1" },
          replayed: false,
        }
      },
    },
    annotations: {
      createPoint: async (opts: Record<string, unknown>) => {
        calls.createPointArgs.push(opts)
        return {
          output: {
            annotation: { id: "ann-p1", revision: 1 },
            label: opts.label,
            pointLPS: opts.pointLPS,
            frameId: opts.frameId ?? "frame-ct-1",
            unit: "mm",
          },
          annotation: { id: "ann-p1", revision: 1 },
          receipt: { operationId: "op-ann-1" },
          replayed: false,
        }
      },
    },
    spatial: {
      distance: async (opts: Record<string, unknown>) => {
        calls.distanceArgs.push(opts)
        return {
          jobId: "job-dist-1",
          status: "queued",
          replayed: false,
          waitForResult: async () => ({
            jobId: "job-dist-1",
            status: "succeeded",
            replayed: false,
            receipt: { operationId: "op-dist-1" },
            output: {
              measurement: { id: "meas-1", revision: 1 },
              definition: opts.definition,
              distanceMm: 5.0,
              unit: "mm",
              frameId: "frame-ct-1",
              pointA: [0, 0, 0],
              pointB: [5, 0, 0],
            },
          }),
        }
      },
      inspectDistance: async (measurement: ArtifactRef) => {
        calls.inspectDistanceArgs.push(measurement)
        return {
          measurement,
          definition: "point-to-point",
          distanceMm: 5.0,
          unit: "mm",
          frameId: "frame-ct-1",
          pointA: [0, 0, 0],
          pointB: [5, 0, 0],
          isHistorical: false,
        }
      },
    },
    runs: {
      inspect: async () => ({
        run: { runId: "run-1", status: "running" },
        events: [],
      }),
      recordStep: async () => ({
        event: { sequence: 1 },
        receipt: { operationId: "op-step-1" },
        replayed: false,
      }),
    },
    drafts: {
      list: async () => ({ items: [], totalCount: 0 }),
      create: async (opts: Record<string, unknown>) => {
        calls.draftCreateArgs.push(opts)
        return {
          draft: {
            draftId: String(opts.draftId ?? "draft-1"),
            base: opts.base,
            head: opts.base,
            status: "open",
          },
          receipt: { operationId: "op-draft-1" },
          replayed: false,
        }
      },
      applyPatch: async (opts: Record<string, unknown>) => {
        calls.applyPatchArgs.push(opts)
        return {
          head: { id: "seg-liver", revision: 2 },
          totalChangedVoxelCount: 4,
          receipt: { operationId: "op-patch-1" },
          replayed: false,
        }
      },
      inspect: async () => {
        const err = new Error("Not found") as Error & { httpStatus?: number }
        err.httpStatus = 404
        throw err
      },
    },
    reviews: {
      list: async () => ({ items: [], totalCount: 0 }),
    },
    exec: {
      listAuthorizations: async () => ({ items: [] }),
    },
  }

  const client = {
    workspaceInspect: async () => {
      calls.workspaceInspect += 1
      if (config.workspaceInspectDelay) {
        await config.workspaceInspectDelay()
      }
      if (config.workspaceInspectDenied) {
        const err = new Error(
          "Principal lacks workspace:read permission.",
        ) as Error & { code?: string; httpStatus?: number }
        err.code = "PERMISSION_DENIED"
        err.httpStatus = 403
        throw err
      }
      return {
        schemaVersion: 1,
        protocolVersion: 1,
        workspaceId: "ws-disc",
        workspace: {
          workspaceId: "ws-disc",
          name: "Discovery WS",
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
        projects: [],
        totalProjectCount: 1,
        nextProjectCursor: null,
        activeJobs: [],
        availableOperationIds: config.availableOperationIds(),
        latestEventSequence: 1,
      }
    },
    listOperationsSummary: async () => {
      calls.listSummary += 1
      const raw = config.availableOperationIds()
      const ids = Array.isArray(raw) ? (raw as string[]) : []
      return ids.map((id) => ({
        id,
        version: "1.0.0",
        description: `Op ${id}`,
        mode: "sync" as const,
        effect: "read" as const,
        permissions: [],
        idempotencyRequired: false,
      }))
    },
    projects: {
      open: () => projectClient,
    },
  } as unknown as MedicalSpatialClient

  return { client, calls }
}

describe("Studio 2-Stage Progressive Tool Discovery, Workflow Budget <= 6 KB & Host-Bound Enforcement (A2)", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  const ALL_ASK_OPS = [
    "observation.bundle",
    "image.slice",
    "image.montage",
    "image.crop",
    "segmentation.inspect",
    "history.diff",
    "comment.inspect",
    "comment.reply",
    "run.inspect",
    "spatial.inspectDistance",
  ]

  const ALL_EDIT_OPS = [
    ...ALL_ASK_OPS,
    "annotation.createPoint",
    "spatial.distance",
    "draft.create",
    "segmentation.applyPatch",
    "annotation.applyStroke",
    "draft.submitReview",
    "exec.requestAuthorization",
    "exec.run",
  ]

  it("REAL CORE ORACLE: comment-grant-scoped principal falls back past 403 workspace.inspect & 403 project.inspect to GET /v1/operations?authorized=true&view=summary with <= 6 KB tool prompt", async () => {
    const live = await startLiveCoreWithCommentGrants()
    cleanups.push(live.stop)

    // 1. Ask grant-scoped real Core client
    const askClient = createClient({
      baseUrl: live.baseUrl,
      token: live.askGrantToken,
      workspaceId: live.workspaceId,
      projectId: live.projectId,
    })

    // Confirm real Core truly returns 403 on BOTH workspace.inspect and project.inspect!
    await expect(
      askClient.workspaceInspect({ workspaceId: live.workspaceId }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })
    await expect(
      askClient.projects.open(live.projectId).inspect(),
    ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })

    const askScope: StudioTaskAuthorizationScope = {
      workspaceId: live.workspaceId,
      projectId: live.projectId,
      authorizationEpoch: "epoch-live-1",
      principalId: "agent-live-ask",
      sessionId: "sess-live-ask",
      taskIntent: "ask",
      pinnedVolumeRef: { id: "vol-ct", revision: 1 },
      pinnedSegmentationRef: { id: "seg-liver", revision: 1 },
      frameId: "frame-live-1",
      commentId: live.commentId,
      deliveryId: live.deliveryId,
      commentGrantId: live.askGrantId,
      runId: null,
      allowedSegmentIds: ["seg-1"],
      roiBoundsIjk: null,
      liveUiSessionId: null,
      allowLiveUiActions: false,
    }
    const askRegistry = createStudioPiToolRegistry({
      client: askClient,
      getTaskScope: () => askScope,
      liveUiBridge: makeLiveUiBridge(askScope),
    })

    const askTools = await askRegistry.port.listTools(makeHostScope(askScope))
    expect(askTools.map((t) => t.name)).toContain("image.slice")
    expect(askTools.map((t) => t.name)).toContain("comment.reply")
    expect(askTools.map((t) => t.name)).toContain("spatial.inspectDistance")
    expect(askTools.map((t) => t.name)).not.toContain("draft.create")
    expect(askTools.map((t) => t.name)).not.toContain("annotation.createPoint")
    expect(askTools.map((t) => t.name)).not.toContain("review.approve")
    expect(askRegistry.getMetrics().toolPromptBytes).toBeLessThanOrEqual(6_144)

    // 2. Edit grant-scoped real Core client -> falls back to summary and exposes edit/measurement tools across workflow groups <= 6 KB per turn!
    const editClient = createClient({
      baseUrl: live.baseUrl,
      token: live.editGrantToken,
      workspaceId: live.workspaceId,
      projectId: live.projectId,
    })
    const editScope: StudioTaskAuthorizationScope = {
      ...askScope,
      principalId: "agent-live-edit",
      sessionId: "sess-live-edit",
      taskIntent: "edit",
      commentGrantId: live.editGrantId,
      roiBoundsIjk: [0, 10, 0, 10, 0, 10],
    }
    const editRegistry = createStudioPiToolRegistry({
      client: editClient,
      getTaskScope: () => editScope,
      liveUiBridge: makeLiveUiBridge(editScope),
    })

    const editObserveTurn = await editRegistry.port.listTools(
      makeHostScope(editScope),
    )
    expect(editObserveTurn.map((t) => t.name)).toContain("image.slice")
    expect(editObserveTurn.map((t) => t.name)).toContain("comment.reply")
    expect(editRegistry.getMetrics().toolPromptBytes).toBeLessThanOrEqual(6_144)

    // Switch workflow group to measure -> <= 6 KB
    editRegistry.setActiveWorkflowGroups(["measure", "comment"])
    const measureTurn = await editRegistry.port.listTools(
      makeHostScope(editScope),
    )
    expect(measureTurn.map((t) => t.name)).toContain("annotation.createPoint")
    expect(measureTurn.map((t) => t.name)).toContain("spatial.distance")
    expect(editRegistry.getMetrics().toolPromptBytes).toBeLessThanOrEqual(6_144)

    // Switch workflow group to draft_edit + review_run -> <= 6 KB
    editRegistry.setActiveWorkflowGroups(["draft_edit", "review_run"])
    const draftTurn = await editRegistry.port.listTools(
      makeHostScope(editScope),
    )
    expect(draftTurn.map((t) => t.name)).toContain("draft.create")
    expect(draftTurn.map((t) => t.name)).toContain("draft.applyPatch")
    expect(draftTurn.map((t) => t.name)).toContain("draft.submitReview")
    expect(editRegistry.getMetrics().toolPromptBytes).toBeLessThanOrEqual(6_144)
  }, 30_000)

  it("enforces <= 6 KB single-turn budget across ALL workflow groups, handles TOCTOU stale invalidation, and fails closed on malformed inspect", async () => {
    let activeOps: unknown = [...ALL_EDIT_OPS]
    let releaseFirstInspect: (() => void) | null = null
    let firstInspectBlocked = false

    const mock = createDiscoveryMockClient({
      availableOperationIds: () => activeOps,
      workspaceInspectDelay: async () => {
        if (!firstInspectBlocked) {
          firstInspectBlocked = true
          await new Promise<void>((res) => {
            releaseFirstInspect = res
          })
        }
      },
    })

    let scope: StudioTaskAuthorizationScope = {
      workspaceId: "ws-disc",
      projectId: "proj-a",
      authorizationEpoch: "epoch-1",
      principalId: "agent-1",
      sessionId: "sess-1",
      taskIntent: "edit",
      pinnedVolumeRef: { id: "vol-ct", revision: 1 },
      pinnedSegmentationRef: { id: "seg-liver", revision: 1 },
      frameId: "frame-ct-1",
      commentId: "cmt-1",
      deliveryId: "del-1",
      commentGrantId: "grant-1",
      runId: "run-1",
      allowedSegmentIds: ["seg-1"],
      roiBoundsIjk: [0, 10, 0, 10, 0, 10],
      liveUiSessionId: "ui-1",
      allowLiveUiActions: true,
    }

    const registry = createStudioPiToolRegistry({
      client: mock.client,
      getTaskScope: () => scope,
      liveUiBridge: makeLiveUiBridge(scope),
    })

    // TOCTOU race: start listTools while inspect is in-flight, invalidate + revoke mid-flight!
    const inFlight = registry.port.listTools(makeHostScope(scope))
    await new Promise((r) => setTimeout(r, 15))
    expect(releaseFirstInspect).not.toBeNull()
    activeOps = ["image.slice", "spatial.inspectDistance"]
    registry.invalidateDiscoveryCache()
    releaseFirstInspect!()
    await inFlight

    // Because cacheGeneration incremented while in-flight, stale full op list MUST NOT have poisoned cache!
    const afterRevoke = await registry.listAllAuthorizedTools(
      makeHostScope(scope),
    )
    expect(mock.calls.workspaceInspect).toBe(2)
    expect(afterRevoke.map((t) => t.name)).toContain("image.slice")
    expect(afterRevoke.map((t) => t.name)).toContain("spatial.inspectDistance")
    expect(afterRevoke.map((t) => t.name)).not.toContain("draft.create")

    // Restore full edit ops & test EVERY workflow group stays strictly <= 6,144 B!
    activeOps = [...ALL_EDIT_OPS]
    registry.invalidateDiscoveryCache()
    const phaseSets: Array<readonly StudioToolWorkflowGroup[]> = [
      ["observe", "comment", "live_ui"],
      ["draft_edit", "comment", "review_run"],
      ["measure", "comment"],
      ["case_ai", "review_run", "comment"],
    ]
    for (const groups of phaseSets) {
      await registry.listToolsForGroups(makeHostScope(scope), groups)
      expect(
        registry.getMetrics().toolPromptBytes,
        `Workflow groups [${groups.join(",")}] exceeded 6 KB budget`,
      ).toBeLessThanOrEqual(6_144)
    }

    // Also verify orchestrator invalidates discovery cache on updateTaskScope and reverifyScope("reconnect")
    const orch = await StudioPiAgentOrchestrator.create({
      client: mock.client,
      workspaceId: "ws-disc",
      projectId: "proj-a",
      studyName: "Test Study",
      pinnedVolumeRef: { id: "vol-ct", revision: 1 },
      pinnedSegmentationRef: { id: "seg-liver", revision: 1 },
      taskIntent: "ask",
      storage: new StudioAgentSessionStorage(),
    })
    const beforeCalls = mock.calls.workspaceInspect
    await orch.listAuthorizedToolNames()
    expect(mock.calls.workspaceInspect).toBe(beforeCalls + 1)
    orch.updateTaskScope({ commentGrantId: "grant-rotated" })
    await orch.listAuthorizedToolNames()
    expect(mock.calls.workspaceInspect).toBe(beforeCalls + 2)
    await orch.reverifyScope("reconnect")
    await orch.listAuthorizedToolNames()
    expect(mock.calls.workspaceInspect).toBe(beforeCalls + 3)

    // Non-array availableOperationIds on live inspect MUST NOT fail open to null!
    const badInspectMock = createDiscoveryMockClient({
      availableOperationIds: () => "not-an-array",
      projectInspectDenied: true,
    })
    // Override listOperationsSummary to fail with 403 -> must fail closed with 0 Core tools!
    ;(
      badInspectMock.client as unknown as {
        listOperationsSummary: () => Promise<never>
      }
    ).listOperationsSummary = async () => {
      const err = new Error("Forbidden") as Error & { httpStatus?: number }
      err.httpStatus = 403
      throw err
    }
    const failClosedReg = createStudioPiToolRegistry({
      client: badInspectMock.client,
      getTaskScope: () => ({ ...scope, allowLiveUiActions: false }),
      liveUiBridge: makeLiveUiBridge(scope),
    })
    expect(
      await failClosedReg.listAllAuthorizedTools(makeHostScope(scope)),
    ).toEqual([])
  })

  it("enforces hostBoundFields centrally across ALL tools (draft.applyPatch, draft.create, comment.reply, observation.bundle, image.slice) and guarantees zero runId writes in readonly_replay", async () => {
    let scope: StudioTaskAuthorizationScope = {
      workspaceId: "ws-disc",
      projectId: "proj-a",
      authorizationEpoch: "epoch-1",
      principalId: "agent-1",
      sessionId: "sess-1",
      taskIntent: "edit",
      pinnedVolumeRef: { id: "vol-pinned", revision: 3 },
      pinnedSegmentationRef: { id: "seg-liver", revision: 1 },
      frameId: "frame-ct-1",
      commentId: "cmt-1",
      deliveryId: "del-1",
      commentGrantId: "grant-1",
      runId: "run-99",
      allowedSegmentIds: ["seg-1"],
      roiBoundsIjk: [2, 8, 2, 8, 1, 5],
      liveUiSessionId: null,
      allowLiveUiActions: false,
    }
    const mock = createDiscoveryMockClient({
      availableOperationIds: () => ALL_EDIT_OPS,
    })
    const registry = createStudioPiToolRegistry({
      client: mock.client,
      getTaskScope: () => scope,
      liveUiBridge: makeLiveUiBridge(scope),
    })

    const hostScope = makeHostScope(scope)
    const ctx = (key: string) => ({
      sessionId: "sess-1",
      turnId: "t1",
      toolCallId: `c-${key}`,
      idempotencyKey: key,
      scope: hostScope,
    })

    // 1. image.slice compact (~459 B) & rejects volume override
    const sliceTool = (await registry.port.getTool("image.slice", hostScope))!
    expect(
      new TextEncoder().encode(JSON.stringify(sliceTool.parameters)).byteLength,
    ).toBeLessThan(650)
    await expect(
      sliceTool.execute(
        { volume: { id: "vol-other", revision: 1 }, sliceIndex: 5 },
        ctx("k-slice-bad"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })

    // 2. draft.applyPatch rejects spoofed roiIjk, allowedSegmentIds, commentGrantId!
    const patchTool = (await registry.port.getTool(
      "draft.applyPatch",
      hostScope,
    ))!
    await expect(
      patchTool.execute(
        {
          draftId: "d1",
          expectedHead: { id: "seg-liver", revision: 1 },
          roiIjk: [0, 512, 0, 512, 0, 200],
        },
        ctx("k-patch-roi"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })
    await expect(
      patchTool.execute(
        {
          draftId: "d1",
          expectedHead: { id: "seg-liver", revision: 1 },
          allowedSegmentIds: ["seg-other"],
        },
        ctx("k-patch-seg"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })
    await expect(
      patchTool.execute(
        {
          draftId: "d1",
          expectedHead: { id: "seg-liver", revision: 1 },
          commentGrantId: "grant-forged",
        },
        ctx("k-patch-grant"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })
    expect(mock.calls.applyPatchArgs).toHaveLength(0)

    // 3. draft.create rejects spoofed base & commentGrantId
    const draftCreate = (await registry.port.getTool("draft.create", hostScope))!
    await expect(
      draftCreate.execute(
        { base: { id: "seg-other", revision: 1 } },
        ctx("k-dc-base"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })
    expect(mock.calls.draftCreateArgs).toHaveLength(0)

    // 4. comment.reply rejects spoofed deliveryId / replyId / commentGrantId
    const replyTool = (await registry.port.getTool("comment.reply", hostScope))!
    await expect(
      replyTool.execute(
        { message: "hi", deliveryId: "del-other" },
        ctx("k-rep-del"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })
    await expect(
      replyTool.execute(
        { message: "hi", replyId: "forged-reply-id" },
        ctx("k-rep-id"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })

    // 5. observation.bundle rejects spoofed volume & foreign segmentation artifact
    const bundleTool = (await registry.port.getTool(
      "observation.bundle",
      hostScope,
    ))!
    await expect(
      bundleTool.execute(
        { volume: { id: "vol-foreign", revision: 1 } },
        ctx("k-bnd-vol"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })
    await expect(
      bundleTool.execute(
        { segmentation: { id: "seg-foreign", revision: 1 } },
        ctx("k-bnd-seg"),
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })

    // 6. Verify schemas retained required verification/compute fields (not over-pruned)
    const submitReview = (await registry.port.getTool(
      "draft.submitReview",
      hostScope,
    ))!
    expect(submitReview.parameters?.properties.verificationId).toBeDefined()
    expect(
      submitReview.parameters?.properties.verificationEvidence,
    ).toBeDefined()
    expect(bundleTool.parameters?.properties.baselineSegmentation).toBeDefined()
    expect(bundleTool.parameters?.properties.draftId).toBeDefined()
    const execReq = (await registry.port.getTool(
      "exec.requestAuthorization",
      hostScope,
    ))!
    expect(execReq.parameters?.properties.expectedOutputs).toBeDefined()
    expect(execReq.parameters?.properties.environmentLock).toBeDefined()
    expect(execReq.parameters?.properties.inputScope).toBeDefined()

    // 7. readonly_replay MUST NOT forward runId on image.slice or observation.bundle (zero run writes!)
    scope = { ...scope, taskIntent: "readonly_replay" }
    const replayHostScope = makeHostScope(scope)
    const replaySlice = (await registry.port.getTool(
      "image.slice",
      replayHostScope,
    ))!
    await replaySlice.execute(
      { plane: "axial", sliceIndex: 2 },
      { ...ctx("k-rep-slice"), scope: replayHostScope },
    )
    expect(mock.calls.sliceArgs[0]).not.toHaveProperty("runId")

    const replayBundle = (await registry.port.getTool(
      "observation.bundle",
      replayHostScope,
    ))!
    await replayBundle.execute(
      { mode: "observation", items: [] },
      { ...ctx("k-rep-bnd"), scope: replayHostScope },
    )
    expect(mock.calls.bundleArgs[0]).not.toHaveProperty("runId")

    // Also confirm comment.reply omitted in readonly_replay & ask rejects candidate
    expect(
      await registry.port.getTool("comment.reply", replayHostScope),
    ).toBeNull()
    scope = { ...scope, taskIntent: "ask" }
    const askHostScope = makeHostScope(scope)
    const askReply = (await registry.port.getTool(
      "comment.reply",
      askHostScope,
    ))!
    expect(askReply.parameters?.properties.candidate).toBeUndefined()
    await expect(
      askReply.execute(
        { message: "bad", candidate: { id: "seg-liver", revision: 2 } },
        { ...ctx("k-ask-cand"), scope: askHostScope },
      ),
    ).rejects.toMatchObject({ code: "TASK_INTENT_DENIED" })
    expect(registry.getMetrics().invalidArgRetries).toBeGreaterThanOrEqual(8)
  })
})

describe("ServerProxyModelDriver end-to-end inside AgentSessionRuntime & fail-closed security (A2)", () => {
  function createRuntimeHarness(options: {
    target: ServerProxyProviderTarget
    egressPolicy: EgressAuthorizationPolicy
    explicitMockEnabled?: boolean
    modelPixelAccessAuthorized?: boolean
    streamChatImpl: NonNullable<
      ConstructorParameters<typeof ServerProxyModelDriver>[0]["streamChatImpl"]
    >
    resolveImageAttachments?: NonNullable<
      ConstructorParameters<
        typeof ServerProxyModelDriver
      >[0]["resolveImageAttachments"]
    >
  }) {
    const catalog = new ModelCatalogService({
      serverConfigModels: [
        {
          providerId: "local-ollama",
          modelId: "qwen2.5vl:7b",
          displayName: "Local Vision",
          api: "openai-completions",
          destinationClass: "local_loopback",
          endpointUrl: "http://127.0.0.1:11434/v1",
          supportsImages: true,
          supportsTools: true,
          reasoning: true,
          isDefault: true,
        },
      ],
    })
    const driver = new ServerProxyModelDriver({
      connection: {
        baseUrl: "http://127.0.0.1:43241",
        workspaceId: "ws-1",
        token: "tok-1",
      },
      target: options.target,
      egressPolicy: options.egressPolicy,
      explicitMockEnabled: options.explicitMockEnabled,
      resolveImageAttachments: options.resolveImageAttachments,
      streamChatImpl: options.streamChatImpl,
    })

    const storage: HostStoragePort = new StudioAgentSessionStorage()
    const identity: HostIdentityPort = {
      async resolveInitialScope(req) {
        return {
          workspaceId: req.workspaceId,
          principalId: req.principalId ?? "user-1",
          actorRole: "researcher",
          authorizationEpoch: "epoch-1",
          pinnedRevisions: { volume: "vol-1@1" },
          domainAttributes: {
            projectId: "proj-1",
            ...(options.modelPixelAccessAuthorized !== undefined
              ? {
                  modelPixelAccessAuthorized:
                    options.modelPixelAccessAuthorized,
                }
              : {}),
          },
        }
      },
      async refreshScope(session) {
        return { status: "active", scope: session.scope }
      },
      async validateRebindScope(session) {
        return { status: "active", scope: session.scope }
      },
    }

    const toolCallsExecuted: Array<Record<string, unknown>> = []
    const sliceTool = {
      name: "image.slice",
      description: "Read single 2D slice.",
      sideEffectKind: "read" as const,
      requiresHumanApproval: false,
      idempotent: true,
      parameters: {
        type: "object" as const,
        properties: { sliceIndex: { type: "integer", minimum: 0 } },
        required: ["sliceIndex"],
        additionalProperties: false,
      },
      units: { sliceIndex: "0-based voxel index" },
      async execute(args: Record<string, unknown>) {
        toolCallsExecuted.push(args)
        return {
          output: { observationId: "obs-slice-11", sliceIndex: args.sliceIndex },
          externalReceiptId: "obs-slice-11",
          observationSummary: `Observed z=${args.sliceIndex}`,
        }
      },
    }

    const runtime = new AgentSessionRuntime({
      identity,
      storage,
      tools: {
        listTools: async () => [sliceTool],
        getTool: async (name) => (name === "image.slice" ? sliceTool : null),
      },
      modelCatalog: catalog,
      driver,
      egressPolicy: options.egressPolicy,
    })

    return { runtime, driver, toolCallsExecuted }
  }

  it("executes multi-step streaming tool call end-to-end inside AgentSessionRuntime with NO duplicate user/image message and valid assistant.toolCalls + tool.toolCallId pairing", async () => {
    const capturedPayloads: AgentChatCompletionRequest[] = []
    const { runtime, toolCallsExecuted } = createRuntimeHarness({
      target: {
        mode: "byok",
        provider: "ollama",
        // Omitted baseUrl on ollama -> pinned explicitly to 127.0.0.1:11434!
        modelId: "qwen2.5vl:7b",
      },
      egressPolicy: {
        allowedDestinations: ["local_loopback"],
        allowCloudText: false,
        allowCloudImages: false,
        requireExplicitMockOptIn: true,
      },
      resolveImageAttachments: () => [
        {
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          label: "axial-z10",
        },
      ],
      streamChatImpl: async (_conn, payload, opts) => {
        capturedPayloads.push(payload)
        if (capturedPayloads.length === 1) {
          // Turn 1: propose tool call without final assistant text -> triggers follow-up turn!
          const res: AgentChatCompletionResult = {
            provider: "ollama",
            modelId: "qwen2.5vl:7b",
            api: "openai-completions",
            latencyMs: 20,
            content: "",
            toolCalls: [
              {
                id: "call-slice-1",
                name: "image.slice",
                arguments: JSON.stringify({ sliceIndex: 11 }),
              },
            ],
            usage: { promptTokens: 80, completionTokens: 15 },
          }
          opts.onEvent({
            type: "start",
            provider: "ollama",
            modelId: "qwen2.5vl:7b",
            api: "openai-completions",
          })
          opts.onEvent({ type: "done", result: res })
          return res
        }
        // Turn 2 (follow-up after tool result): emit streamed final answer!
        const res: AgentChatCompletionResult = {
          provider: "ollama",
          modelId: "qwen2.5vl:7b",
          api: "openai-completions",
          latencyMs: 25,
          content: "Verified lesion on z=11.",
          toolCalls: [],
          usage: { promptTokens: 110, completionTokens: 12 },
        }
        opts.onEvent({ type: "text_delta", delta: "Verified " })
        opts.onEvent({ type: "text_delta", delta: "lesion on z=11." })
        opts.onEvent({ type: "done", result: res })
        return res
      },
    })

    const session = await runtime.createSession({
      workspaceId: "ws-1",
      principalId: "user-1",
    })
    const streamEvents: ModelTurnStreamEvent[] = []
    const receipt = await runtime.submitTurn(session.sessionId, {
      message: "Check axial slice 11",
      parts: [
        {
          type: "image",
          mimeType: "image/png",
          byteLength: 128,
          digest: "d1",
          label: "axial-z10",
        },
      ],
      onStreamEvent: (e) => streamEvents.push(e),
    })

    expect(receipt.status).toBe("completed")
    expect(receipt.assistantText).toBe("Verified lesion on z=11.")
    expect(toolCallsExecuted).toEqual([{ sliceIndex: 11 }])
    expect(capturedPayloads).toHaveLength(2)
    // Ollama omitted baseUrl was explicitly pinned to loopback /v1!
    expect(capturedPayloads[0]!.baseUrl).toBe("http://127.0.0.1:11434/v1")

    // Turn 1 had 1 user message WITH image attachment
    const turn1Users = capturedPayloads[0]!.messages.filter(
      (m) => m.role === "user",
    )
    expect(turn1Users).toHaveLength(1)
    expect(turn1Users[0]!.images).toHaveLength(1)

    // Turn 2 (follow-up after tool result) MUST NOT duplicate user message or re-attach PNG!
    const turn2Messages = capturedPayloads[1]!.messages
    const turn2Users = turn2Messages.filter((m) => m.role === "user")
    expect(turn2Users).toHaveLength(1)
    expect(turn2Users[0]!.images).toBeUndefined()

    // Turn 2 MUST pair assistant(toolCalls) + tool(toolCallId, toolName)!
    const assistantMsg = turn2Messages.find(
      (m) => m.role === "assistant" && Array.isArray(m.toolCalls),
    )
    const toolMsg = turn2Messages.find((m) => m.role === "tool")
    expect(assistantMsg?.toolCalls?.[0]).toMatchObject({
      id: "call-slice-1",
      name: "image.slice",
    })
    expect(toolMsg).toMatchObject({
      role: "tool",
      toolCallId: "call-slice-1",
      toolName: "image.slice",
    })
    expect(streamEvents.some((e) => e.type === "text_delta")).toBe(true)
  })

  it("blocks cloud baseUrl even when endpointUrl is empty or loopback, enforces requireExplicitMockOptIn, enforces modelPixelAccessAuthorized=false, rejects malformed tool JSON, and redacts proxy errors", async () => {
    let streamCalls = 0
    const strictCloudPolicy: EgressAuthorizationPolicy = {
      allowedDestinations: ["local_loopback", "private_lan", "external_cloud"],
      allowCloudText: true,
      allowCloudImages: false,
      requireExplicitMockOptIn: true,
    }

    // 1. Empty endpointUrl "" MUST NOT shadow cloud baseUrl!
    const h1 = createRuntimeHarness({
      target: {
        mode: "byok",
        provider: "openai-compatible",
        endpointUrl: "",
        baseUrl: "https://api.openai.com/v1",
        modelId: "gpt-4o",
      },
      egressPolicy: strictCloudPolicy,
      resolveImageAttachments: () => [
        {
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        },
      ],
      streamChatImpl: async () => {
        streamCalls += 1
        throw new Error("Should never be reached")
      },
    })
    const s1 = await h1.runtime.createSession({ workspaceId: "ws-1" })
    await expect(
      h1.runtime.submitTurn(s1.sessionId, {
        message: "Inspect",
        parts: [
          { type: "image", mimeType: "image/png", byteLength: 64, digest: "x" },
        ],
      }),
    ).rejects.toMatchObject({ code: "EGRESS_DESTINATION_DENIED" })

    // 2. Loopback endpointUrl MUST NOT shadow cloud baseUrl!
    const h2 = createRuntimeHarness({
      target: {
        mode: "byok",
        provider: "openai-compatible",
        endpointUrl: "http://127.0.0.1:11434/v1",
        baseUrl: "https://api.openai.com/v1",
        modelId: "gpt-4o",
      },
      egressPolicy: strictCloudPolicy,
      resolveImageAttachments: () => [
        {
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        },
      ],
      streamChatImpl: async () => {
        streamCalls += 1
        throw new Error("Should never be reached")
      },
    })
    const s2 = await h2.runtime.createSession({ workspaceId: "ws-1" })
    await expect(
      h2.runtime.submitTurn(s2.sessionId, {
        message: "Inspect",
        parts: [
          { type: "image", mimeType: "image/png", byteLength: 64, digest: "x" },
        ],
      }),
    ).rejects.toMatchObject({ code: "EGRESS_DESTINATION_DENIED" })

    // 3. mode: "mock" MUST fail with MOCK_NOT_EXPLICITLY_ENABLED when explicitMockEnabled is not opted in!
    const h3 = createRuntimeHarness({
      target: { mode: "mock", modelId: "mock-v1" },
      egressPolicy: strictCloudPolicy,
      explicitMockEnabled: false,
      streamChatImpl: async () => {
        streamCalls += 1
        throw new Error("Should never be reached")
      },
    })
    const s3 = await h3.runtime.createSession({ workspaceId: "ws-1" })
    await expect(
      h3.runtime.submitTurn(s3.sessionId, { message: "Hello" }),
    ).rejects.toMatchObject({ code: "MOCK_NOT_EXPLICITLY_ENABLED" })

    // 4. modelPixelAccessAuthorized: false blocks CT image egress even on loopback!
    const h4 = createRuntimeHarness({
      target: {
        mode: "byok",
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
      },
      egressPolicy: {
        allowedDestinations: ["local_loopback"],
        allowCloudText: false,
        allowCloudImages: false,
        requireExplicitMockOptIn: true,
      },
      modelPixelAccessAuthorized: false,
      resolveImageAttachments: () => [
        {
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        },
      ],
      streamChatImpl: async () => {
        streamCalls += 1
        throw new Error("Should never be reached")
      },
    })
    const s4 = await h4.runtime.createSession({ workspaceId: "ws-1" })
    await expect(
      h4.runtime.submitTurn(s4.sessionId, {
        message: "Inspect",
        parts: [
          { type: "image", mimeType: "image/png", byteLength: 64, digest: "x" },
        ],
      }),
    ).rejects.toMatchObject({ code: "EGRESS_DESTINATION_DENIED" })
    expect(streamCalls).toBe(0)

    // 5. Malformed tool-call JSON fails closed with INVALID_TOOL_ARGUMENTS (never silently coerces to {})!
    const h5 = createRuntimeHarness({
      target: {
        mode: "byok",
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
      },
      egressPolicy: {
        allowedDestinations: ["local_loopback"],
        allowCloudText: false,
        allowCloudImages: false,
        requireExplicitMockOptIn: true,
      },
      streamChatImpl: async () => ({
        provider: "ollama",
        modelId: "qwen2.5vl:7b",
        api: "openai-completions",
        latencyMs: 10,
        content: "",
        toolCalls: [
          {
            id: "bad-tc",
            name: "image.slice",
            arguments: "{truncated-json",
          },
        ],
      }),
    })
    const s5 = await h5.runtime.createSession({ workspaceId: "ws-1" })
    await expect(
      h5.runtime.submitTurn(s5.sessionId, { message: "Slice" }),
    ).rejects.toMatchObject({ code: "INVALID_TOOL_ARGUMENTS" })
    expect(h5.toolCallsExecuted).toHaveLength(0)

    // 6. Proxy failure containing secret token & local path is redacted and wrapped as AgentRuntimeError -> structured turn.failed!
    const h6 = createRuntimeHarness({
      target: {
        mode: "byok",
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
      },
      egressPolicy: {
        allowedDestinations: ["local_loopback"],
        allowCloudText: false,
        allowCloudImages: false,
        requireExplicitMockOptIn: true,
      },
      streamChatImpl: async () => {
        throw new Error(
          "Upstream failed with Authorization: Bearer secret1234567890 reading C:\\Users\\alice\\ct.dcm",
        )
      },
    })
    const s6 = await h6.runtime.createSession({ workspaceId: "ws-1" })
    let caughtErr: unknown = null
    try {
      await h6.runtime.submitTurn(s6.sessionId, { message: "Test error" })
    } catch (e) {
      caughtErr = e
    }
    expect(caughtErr).toBeInstanceOf(AgentRuntimeError)
    expect((caughtErr as AgentRuntimeError).code).toBe("MODEL_INVOCATION_FAILED")
    expect((caughtErr as AgentRuntimeError).message).not.toContain(
      "secret1234567890",
    )
    expect((caughtErr as AgentRuntimeError).message).not.toContain("alice")
    const failedSession = await h6.runtime.getSession(s6.sessionId)
    expect(failedSession.turnReceipts.at(-1)?.status).toBe("error")
    expect(failedSession.turnReceipts.at(-1)?.errorCode).toBe(
      "MODEL_INVOCATION_FAILED",
    )

    // 7. BYOK non-ollama (openai) with loopback endpointUrl + omitted baseUrl MUST NOT downgrade below external_cloud!
    const h7 = createRuntimeHarness({
      target: {
        mode: "byok",
        provider: "openai",
        endpointUrl: "http://127.0.0.1:11434/v1",
        modelId: "gpt-4.1",
      },
      egressPolicy: strictCloudPolicy,
      resolveImageAttachments: () => [
        {
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        },
      ],
      streamChatImpl: async () => {
        streamCalls += 1
        throw new Error("Should never be reached")
      },
    })
    const s7 = await h7.runtime.createSession({ workspaceId: "ws-1" })
    await expect(
      h7.runtime.submitTurn(s7.sessionId, {
        message: "Inspect",
        parts: [
          { type: "image", mimeType: "image/png", byteLength: 64, digest: "x" },
        ],
      }),
    ).rejects.toMatchObject({ code: "EGRESS_DESTINATION_DENIED" })
    expect(streamCalls).toBe(0)

    // 8. Ollama BYOK with omitted baseUrl (both without and with endpointUrl) pins baseUrl: "http://127.0.0.1:11434/v1"!
    const capturedOllamaPayloads: Array<Record<string, unknown>> = []
    for (const target of [
      { mode: "byok" as const, provider: "ollama" as const, modelId: "qwen2.5vl:7b" },
      {
        mode: "byok" as const,
        provider: "ollama" as const,
        endpointUrl: "http://127.0.0.1:11434",
        modelId: "qwen2.5vl:7b",
      },
    ]) {
      const h8 = createRuntimeHarness({
        target,
        egressPolicy: {
          allowedDestinations: ["local_loopback"],
          allowCloudText: false,
          allowCloudImages: false,
          requireExplicitMockOptIn: true,
        },
        streamChatImpl: async (_conn, payload) => {
          capturedOllamaPayloads.push(payload as unknown as Record<string, unknown>)
          return {
            provider: "ollama",
            modelId: "qwen2.5vl:7b",
            api: "openai-completions",
            latencyMs: 5,
            content: "ok",
            toolCalls: [],
          }
        },
      })
      const s8 = await h8.runtime.createSession({ workspaceId: "ws-1" })
      await h8.runtime.submitTurn(s8.sessionId, { message: "Check ollama pin" })
    }
    expect(capturedOllamaPayloads).toHaveLength(2)
    expect(capturedOllamaPayloads[0]?.baseUrl).toBe("http://127.0.0.1:11434/v1")
    expect(capturedOllamaPayloads[1]?.baseUrl).toBe("http://127.0.0.1:11434/v1")
  })
})

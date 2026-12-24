import { describe, expect, it } from "vitest"
import {
  AgentRuntimeError,
  ModelCatalogService,
  type EgressAuthorizationPolicy,
  type HostSessionScope,
  type ModelTurnStreamEvent,
} from "@medical-spatial/agent-sdk"
import type {
  AgentChatCompletionRequest,
  AgentChatCompletionResult,
  AgentChatStreamEvent,
  ArtifactRef,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import {
  ServerProxyModelDriver,
  type ServerProxyProviderTarget,
} from "../src/lib/server-proxy-model-driver.js"
import {
  StudioLiveUiBridge,
  StudioUiBridgeError,
  createStudioPiToolRegistry,
  type StudioLiveUiSessionAdapter,
  type StudioTaskAuthorizationScope,
} from "../src/ui-bridge/index.js"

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

function makeHostScope(scope: StudioTaskAuthorizationScope): HostSessionScope {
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
    },
  }
}

function createDiscoveryMockClient(config: {
  availableOperationIds: () => string[]
  workspaceInspectDenied?: boolean
}) {
  const calls = {
    workspaceInspect: 0,
    projectInspect: 0,
    sliceArgs: [] as Array<Record<string, unknown>>,
    replyArgs: [] as Array<Record<string, unknown>>,
    createPointArgs: [] as Array<Record<string, unknown>>,
    distanceArgs: [] as Array<Record<string, unknown>>,
    inspectDistanceArgs: [] as ArtifactRef[],
  }

  const projectClient = {
    inspect: async () => {
      calls.projectInspect += 1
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
      bundle: async () => ({
        bundleId: "bnd-1",
        status: "complete",
        items: [],
        metrics: { actualPixels: 1024 },
      }),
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
    projects: {
      open: () => projectClient,
    },
  } as unknown as MedicalSpatialClient

  return { client, calls }
}

describe("Studio 2-Stage Progressive Tool Discovery & Model-Fillable Schemas (A2)", () => {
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

  it("discovers via workspace.inspect once (cached), falls back to project.inspect on 403, and invalidates on project switch, epoch rotation, or revocation", async () => {
    let activeOps = [...ALL_EDIT_OPS]
    let currentScope: StudioTaskAuthorizationScope = {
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
      liveUiSessionId: null,
      allowLiveUiActions: false,
    }

    const mock = createDiscoveryMockClient({
      availableOperationIds: () => activeOps,
    })
    const registry = createStudioPiToolRegistry({
      client: mock.client,
      getTaskScope: () => currentScope,
      liveUiBridge: makeLiveUiBridge(currentScope),
    })

    // First listTools triggers Stage 1 workspace.inspect (1 round trip)
    const tools1 = await registry.port.listTools(makeHostScope(currentScope))
    expect(mock.calls.workspaceInspect).toBe(1)
    expect(mock.calls.projectInspect).toBe(0)
    expect(tools1.map((t) => t.name)).toContain("image.slice")
    expect(tools1.map((t) => t.name)).toContain("annotation.createPoint")
    expect(tools1.map((t) => t.name)).toContain("spatial.distance")
    expect(tools1.map((t) => t.name)).toContain("spatial.inspectDistance")

    const metrics1 = registry.getMetrics()
    expect(metrics1.discoveryRoundTrips).toBe(1)
    expect(metrics1.discoveryPayloadBytes).toBeGreaterThan(0)
    expect(metrics1.discoveryPayloadBytes).toBeLessThan(8_000)
    expect(metrics1.toolPromptBytes).toBeGreaterThan(0)
    expect(metrics1.toolPromptBytes).toBeLessThan(15_000)

    // Second listTools + getTool hit cache -> 0 extra round trips
    await registry.port.listTools(makeHostScope(currentScope))
    expect(
      await registry.port.getTool("image.slice", makeHostScope(currentScope)),
    ).not.toBeNull()
    expect(mock.calls.workspaceInspect).toBe(1)

    // Project switch invalidates cache
    currentScope = { ...currentScope, projectId: "proj-b" }
    await registry.port.listTools(makeHostScope(currentScope))
    expect(mock.calls.workspaceInspect).toBe(2)

    // Epoch rotation invalidates cache
    currentScope = { ...currentScope, authorizationEpoch: "epoch-2" }
    await registry.port.listTools(makeHostScope(currentScope))
    expect(mock.calls.workspaceInspect).toBe(3)

    // Explicit revocation / rebind invalidates cache and drops revoked ops
    activeOps = ["image.slice", "spatial.inspectDistance"]
    registry.invalidateDiscoveryCache()
    const afterRevoke = await registry.port.listTools(
      makeHostScope(currentScope),
    )
    expect(mock.calls.workspaceInspect).toBe(4)
    expect(afterRevoke.map((t) => t.name).sort()).toEqual([
      "image.slice",
      "spatial.inspectDistance",
    ])
    expect(
      await registry.port.getTool("draft.create", makeHostScope(currentScope)),
    ).toBeNull()

    // Fallback to project.inspect when principal lacks workspace:read (403)
    const fallbackMock = createDiscoveryMockClient({
      availableOperationIds: () => ALL_ASK_OPS,
      workspaceInspectDenied: true,
    })
    const askScope: StudioTaskAuthorizationScope = {
      ...currentScope,
      taskIntent: "ask",
    }
    const fallbackRegistry = createStudioPiToolRegistry({
      client: fallbackMock.client,
      getTaskScope: () => askScope,
      liveUiBridge: makeLiveUiBridge(askScope),
    })
    const fallbackTools = await fallbackRegistry.port.listTools(
      makeHostScope(askScope),
    )
    expect(fallbackMock.calls.workspaceInspect).toBe(1)
    expect(fallbackMock.calls.projectInspect).toBe(1)
    expect(fallbackTools.map((t) => t.name)).toContain("image.slice")
    expect(fallbackTools.map((t) => t.name)).toContain("spatial.inspectDistance")
    expect(fallbackTools.map((t) => t.name)).not.toContain("annotation.createPoint")
    expect(fallbackTools.map((t) => t.name)).not.toContain("spatial.distance")
    expect(fallbackRegistry.getMetrics().toolPromptBytes).toBeLessThan(6_500)
  })

  it("exposes compact (~480 B) image.slice schema with HU/index units and strictly enforces host volume pinning", async () => {
    const scope: StudioTaskAuthorizationScope = {
      workspaceId: "ws-disc",
      projectId: "proj-a",
      authorizationEpoch: "epoch-1",
      principalId: "agent-1",
      sessionId: "sess-1",
      taskIntent: "ask",
      pinnedVolumeRef: { id: "vol-pinned", revision: 3 },
      pinnedSegmentationRef: null,
      frameId: "frame-ct-1",
      commentId: "cmt-1",
      deliveryId: "del-1",
      commentGrantId: "grant-1",
      runId: "run-99",
      allowedSegmentIds: [],
      roiBoundsIjk: null,
      liveUiSessionId: null,
      allowLiveUiActions: false,
    }
    const mock = createDiscoveryMockClient({
      availableOperationIds: () => ALL_ASK_OPS,
    })
    const registry = createStudioPiToolRegistry({
      client: mock.client,
      getTaskScope: () => scope,
      liveUiBridge: makeLiveUiBridge(scope),
    })

    const hostScope = makeHostScope(scope)
    const sliceTool = await registry.port.getTool("image.slice", hostScope)
    expect(sliceTool).not.toBeNull()
    expect(sliceTool!.hostBoundFields).toEqual(["volume", "runId"])
    expect(sliceTool!.units).toEqual({
      sliceIndex: "0-based voxel index",
      windowWidth: "HU",
      windowLevel: "HU",
    })
    expect(sliceTool!.parameters?.properties.volume).toBeUndefined()
    expect(sliceTool!.parameters?.properties.runId).toBeUndefined()
    expect(Object.keys(sliceTool!.parameters!.properties).sort()).toEqual([
      "plane",
      "sliceIndex",
      "windowLevel",
      "windowWidth",
    ])
    const paramsBytes = new TextEncoder().encode(
      JSON.stringify(sliceTool!.parameters),
    ).byteLength
    expect(paramsBytes).toBeLessThan(650)

    // Rejects model attempt to override volume outside pinned scope
    await expect(
      sliceTool!.execute(
        {
          volume: { id: "vol-other", revision: 1 },
          plane: "axial",
          sliceIndex: 5,
        },
        {
          sessionId: "sess-1",
          turnId: "t1",
          toolCallId: "c1",
          idempotencyKey: "k1",
          scope: hostScope,
        },
      ),
    ).rejects.toMatchObject({ code: "SCOPE_VERIFICATION_FAILED" })
    expect(mock.calls.sliceArgs).toHaveLength(0)

    // Rejects negative sliceIndex and tracks invalidArgRetries
    await expect(
      sliceTool!.execute(
        { plane: "axial", sliceIndex: -1 },
        {
          sessionId: "sess-1",
          turnId: "t1",
          toolCallId: "c2",
          idempotencyKey: "k2",
          scope: hostScope,
        },
      ),
    ).rejects.toBeInstanceOf(StudioUiBridgeError)
    expect(registry.getMetrics().invalidArgRetries).toBe(2)

    // Valid call injects host-pinned volume and runId
    await sliceTool!.execute(
      { plane: "coronal", sliceIndex: 12, windowWidth: 150, windowLevel: 30 },
      {
        sessionId: "sess-1",
        turnId: "t1",
        toolCallId: "c3",
        idempotencyKey: "k3",
        scope: hostScope,
      },
    )
    expect(mock.calls.sliceArgs).toHaveLength(1)
    expect(mock.calls.sliceArgs[0]).toMatchObject({
      volume: { id: "vol-pinned", revision: 3 },
      plane: "coronal",
      sliceIndex: 12,
      windowWidth: 150,
      windowLevel: 30,
      runId: "run-99",
    })
  })

  it("enforces intent-scoped comment.reply across readonly_replay, ask, and edit", async () => {
    const baseScope: StudioTaskAuthorizationScope = {
      workspaceId: "ws-disc",
      projectId: "proj-a",
      authorizationEpoch: "epoch-1",
      principalId: "agent-1",
      sessionId: "sess-1",
      taskIntent: "readonly_replay",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-1", revision: 1 },
      frameId: "frame-ct-1",
      commentId: "cmt-1",
      deliveryId: "del-1",
      commentGrantId: "grant-1",
      runId: "run-1",
      allowedSegmentIds: ["seg-1"],
      roiBoundsIjk: null,
      liveUiSessionId: null,
      allowLiveUiActions: false,
    }
    let scope = baseScope
    const mock = createDiscoveryMockClient({
      availableOperationIds: () => ALL_EDIT_OPS,
    })
    const registry = createStudioPiToolRegistry({
      client: mock.client,
      getTaskScope: () => scope,
      liveUiBridge: makeLiveUiBridge(scope),
    })

    // 1. readonly_replay: omitted in listTools() and null in getTool()
    const replayTools = await registry.port.listTools(makeHostScope(scope))
    expect(replayTools.map((t) => t.name)).not.toContain("comment.reply")
    expect(
      await registry.port.getTool("comment.reply", makeHostScope(scope)),
    ).toBeNull()

    // 2. ask: strips candidate/reviewId/linkedReviewId from parameters AND rejects at execute
    scope = { ...baseScope, taskIntent: "ask" }
    const askReply = await registry.port.getTool(
      "comment.reply",
      makeHostScope(scope),
    )
    expect(askReply).not.toBeNull()
    expect(askReply!.hostBoundFields).toEqual(
      expect.arrayContaining([
        "commentId",
        "deliveryId",
        "commentGrantId",
        "sessionId",
        "idempotencyKey",
      ]),
    )
    expect(askReply!.parameters?.properties.candidate).toBeUndefined()
    expect(askReply!.parameters?.properties.reviewId).toBeUndefined()
    expect(askReply!.parameters?.properties.linkedReviewId).toBeUndefined()
    expect(askReply!.parameters?.properties.commentId).toBeUndefined()

    await expect(
      askReply!.execute(
        {
          message: "Trying to attach candidate under ask",
          candidate: { id: "seg-1", revision: 2 },
        },
        {
          sessionId: "sess-1",
          turnId: "t1",
          toolCallId: "c1",
          idempotencyKey: "k-ask-bad",
          scope: makeHostScope(scope),
        },
      ),
    ).rejects.toMatchObject({ code: "TASK_INTENT_DENIED" })
    expect(mock.calls.replyArgs).toHaveLength(0)

    // 3. edit: exposes candidate/reviewId/linkedReviewId and forwards them at execute
    scope = { ...baseScope, taskIntent: "edit" }
    const editReply = await registry.port.getTool(
      "comment.reply",
      makeHostScope(scope),
    )
    expect(editReply!.parameters?.properties.candidate).toBeDefined()
    expect(editReply!.parameters?.properties.reviewId).toBeDefined()
    expect(editReply!.parameters?.properties.linkedReviewId).toBeDefined()

    await editReply!.execute(
      {
        message: "Prepared candidate review.",
        candidate: { id: "seg-1", revision: 2 },
        linkedReviewId: "rev-100",
      },
      {
        sessionId: "sess-1",
        turnId: "t2",
        toolCallId: "c2",
        idempotencyKey: "k-edit-ok",
        scope: makeHostScope(scope),
      },
    )
    expect(mock.calls.replyArgs).toHaveLength(1)
    expect(mock.calls.replyArgs[0]).toMatchObject({
      commentId: "cmt-1",
      deliveryId: "del-1",
      commentGrantId: "grant-1",
      sessionId: "sess-1",
      candidate: { id: "seg-1", revision: 2 },
      reviewId: "rev-100",
      idempotencyKey: "k-edit-ok",
    })
  })

  it("registers and executes measurement tools (annotation.createPoint, spatial.distance, spatial.inspectDistance) with LPS units and host-bound frameId/referenceArtifact", async () => {
    const scope: StudioTaskAuthorizationScope = {
      workspaceId: "ws-disc",
      projectId: "proj-a",
      authorizationEpoch: "epoch-1",
      principalId: "agent-1",
      sessionId: "sess-1",
      taskIntent: "edit",
      pinnedVolumeRef: { id: "vol-ct", revision: 2 },
      pinnedSegmentationRef: null,
      frameId: "frame-ct-1",
      commentId: "cmt-1",
      deliveryId: "del-1",
      commentGrantId: "grant-1",
      runId: "run-1",
      allowedSegmentIds: [],
      roiBoundsIjk: null,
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
    const createPoint = await registry.port.getTool(
      "annotation.createPoint",
      hostScope,
    )
    const distance = await registry.port.getTool("spatial.distance", hostScope)
    const inspectDistance = await registry.port.getTool(
      "spatial.inspectDistance",
      hostScope,
    )
    expect(createPoint).not.toBeNull()
    expect(distance).not.toBeNull()
    expect(inspectDistance).not.toBeNull()

    expect(createPoint!.units).toEqual({ pointLPS: "mm (patient LPS)" })
    expect(createPoint!.hostBoundFields).toEqual(
      expect.arrayContaining(["frameId", "referenceArtifact"]),
    )
    expect(createPoint!.parameters?.properties.frameId).toBeUndefined()
    expect(
      createPoint!.parameters?.properties.referenceArtifact,
    ).toBeUndefined()

    expect(distance!.units?.pointLPS).toBe("mm (patient LPS)")

    // Execute createPoint -> host injects pinnedVolumeRef & frameId
    await createPoint!.execute(
      { label: "Landmark_A", pointLPS: [10, 20, 30] },
      {
        sessionId: "sess-1",
        turnId: "t1",
        toolCallId: "cp1",
        idempotencyKey: "k-cp1",
        scope: hostScope,
      },
    )
    expect(mock.calls.createPointArgs[0]).toMatchObject({
      label: "Landmark_A",
      pointLPS: [10, 20, 30],
      referenceArtifact: { id: "vol-ct", revision: 2 },
      frameId: "frame-ct-1",
      idempotencyKey: "k-cp1",
    })

    // Execute spatial.distance with inline points (host fills frameId!)
    const distRes = await distance!.execute(
      {
        definition: "point-to-point",
        pointA: { kind: "inline", pointLPS: [0, 0, 0] },
        pointB: { kind: "inline", pointLPS: [5, 0, 0] },
      },
      {
        sessionId: "sess-1",
        turnId: "t1",
        toolCallId: "d1",
        idempotencyKey: "k-d1",
        scope: hostScope,
      },
    )
    expect(mock.calls.distanceArgs[0]).toMatchObject({
      definition: "point-to-point",
      pointA: { kind: "inline", pointLPS: [0, 0, 0], frameId: "frame-ct-1" },
      pointB: { kind: "inline", pointLPS: [5, 0, 0], frameId: "frame-ct-1" },
    })
    expect((distRes.output as { distanceMm?: number }).distanceMm).toBe(5)

    // Execute spatial.inspectDistance
    await inspectDistance!.execute(
      { measurement: { id: "meas-1", revision: 1 } },
      {
        sessionId: "sess-1",
        turnId: "t1",
        toolCallId: "id1",
        idempotencyKey: "k-id1",
        scope: hostScope,
      },
    )
    expect(mock.calls.inspectDistanceArgs).toEqual([
      { id: "meas-1", revision: 1 },
    ])
  })
})

describe("ServerProxyModelDriver egress enforcement & streaming (A2)", () => {
  function makeTurnRequest(overrides?: {
    destinationClass?: "local_loopback" | "private_lan" | "external_cloud"
    endpointHost?: string | null
    hasImagePart?: boolean
  }) {
    const catalog = new ModelCatalogService({
      serverConfigModels: [
        {
          providerId: "test-provider",
          modelId: "vision-model",
          displayName: "Vision Model",
          api: "openai-completions",
          destinationClass: overrides?.destinationClass ?? "local_loopback",
          endpointUrl: overrides?.endpointHost ?? "http://127.0.0.1:11434/v1",
          supportsImages: true,
          supportsTools: true,
          reasoning: true,
        },
      ],
    })
    const model = catalog.resolveDefaultModel()
    return {
      sessionId: "sess-proxy-1",
      turnId: "turn-proxy-1",
      model,
      selection: {
        providerId: model.providerId,
        modelId: model.modelId,
        sourceKind: model.sourceKind,
        destinationClass: model.destinationClass,
        requestedThinkingLevel: "medium" as const,
        submittedThinkingLevel: "medium" as const,
        fallbackApplied: false,
        fallbackReason: "supported" as const,
        thinkingMode: "auto" as const,
        supportsImages: true,
        supportsTools: true,
      },
      submittedThinkingLevel: "medium" as const,
      thinkingMode: "auto" as const,
      scope: {
        workspaceId: "ws-1",
        principalId: "user-1",
        actorRole: "researcher",
        authorizationEpoch: "epoch-1",
        pinnedRevisions: { volume: "vol-1@1" },
        domainAttributes: { projectId: "proj-1" },
      },
      compactionSummary: null,
      history: [],
      parts: overrides?.hasImagePart
        ? [
            { type: "text" as const, text: "Check CT slice" },
            {
              type: "image" as const,
              mimeType: "image/png",
              byteLength: 128,
              digest: "abc123",
              label: "axial-z10",
            },
          ]
        : [{ type: "text" as const, text: "Check CT slice" }],
      tools: [
        {
          name: "image.slice",
          description: "Read slice",
          sideEffectKind: "read" as const,
          requiresHumanApproval: false,
          idempotent: true,
          parameters: {
            type: "object" as const,
            properties: {
              sliceIndex: { type: "integer", minimum: 0 },
            },
            required: ["sliceIndex"],
            additionalProperties: false,
          },
          units: { sliceIndex: "0-based voxel index" },
        },
      ],
    }
  }

  it("fails closed BEFORE sending any CT PNG attachment to an unauthorized external cloud provider", async () => {
    let streamCalls = 0
    const strictPolicy: EgressAuthorizationPolicy = {
      allowedDestinations: ["local_loopback", "private_lan", "external_cloud"],
      allowCloudText: true,
      allowCloudImages: false,
      requireExplicitMockOptIn: true,
    }

    const cloudTarget: ServerProxyProviderTarget = {
      mode: "byok",
      provider: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      modelId: "gpt-4o",
    }

    const driver = new ServerProxyModelDriver({
      connection: {
        baseUrl: "http://127.0.0.1:43241",
        workspaceId: "ws-1",
        token: "tok-1",
      },
      target: cloudTarget,
      egressPolicy: strictPolicy,
      resolveImageAttachments: () => [
        {
          dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          label: "axial-z10",
        },
      ],
      streamChatImpl: async () => {
        streamCalls += 1
        throw new Error("Should never have been called!")
      },
    })

    // Even if request.model claims local_loopback, actual provider URL is external_cloud -> fail closed!
    const request = makeTurnRequest({
      destinationClass: "local_loopback",
      endpointHost: "http://127.0.0.1:11434/v1",
      hasImagePart: true,
    })

    await expect(driver.invokeTurn(request)).rejects.toMatchObject({
      code: "EGRESS_DESTINATION_DENIED",
    })
    await expect(
      driver.streamTurn(request, () => {}),
    ).rejects.toBeInstanceOf(AgentRuntimeError)
    expect(streamCalls).toBe(0)
  })

  it("allows CT PNG image egress to local loopback provider and streams deltas + tool calls cleanly", async () => {
    const capturedPayloads: AgentChatCompletionRequest[] = []
    const strictPolicy: EgressAuthorizationPolicy = {
      allowedDestinations: ["local_loopback"],
      allowCloudText: false,
      allowCloudImages: false,
      requireExplicitMockOptIn: true,
    }

    const localTarget: ServerProxyProviderTarget = {
      mode: "byok",
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      modelId: "qwen2.5vl:7b",
    }

    const driver = new ServerProxyModelDriver({
      connection: {
        baseUrl: "http://127.0.0.1:43241",
        workspaceId: "ws-1",
        token: "tok-1",
      },
      target: localTarget,
      egressPolicy: strictPolicy,
      resolveImageAttachments: () => [
        {
          dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          label: "axial-z10",
        },
      ],
      streamChatImpl: async (_conn, payload, opts) => {
        capturedPayloads.push(payload)
        const result: AgentChatCompletionResult = {
          provider: "ollama",
          modelId: "qwen2.5vl:7b",
          api: "openai-completions",
          latencyMs: 42,
          content: "Lesion visible on z=10.",
          thinking: "Checking axial slice",
          toolCalls: [
            {
              id: "tc-1",
              name: "image.slice",
              arguments: JSON.stringify({ sliceIndex: 11 }),
            },
          ],
          usage: { promptTokens: 120, completionTokens: 25 },
        }
        const events: AgentChatStreamEvent[] = [
          {
            type: "start",
            provider: "ollama",
            modelId: "qwen2.5vl:7b",
            api: "openai-completions",
          },
          { type: "thinking_delta", delta: "Checking axial slice" },
          { type: "text_delta", delta: "Lesion visible on z=10." },
          { type: "done", result },
        ]
        for (const evt of events) {
          opts.onEvent(evt)
        }
        return result
      },
    })

    const receivedEvents: ModelTurnStreamEvent[] = []
    const res = await driver.streamTurn(
      makeTurnRequest({ hasImagePart: true }),
      (evt) => receivedEvents.push(evt),
    )

    expect(capturedPayloads).toHaveLength(1)
    expect(capturedPayloads[0]!.tools).toHaveLength(1)
    expect(capturedPayloads[0]!.tools![0]!.name).toBe("image.slice")
    expect(
      capturedPayloads[0]!.messages.some(
        (m) => Array.isArray(m.images) && m.images.length === 1,
      ),
    ).toBe(true)

    expect(res.assistantText).toBe("Lesion visible on z=10.")
    expect(res.toolCalls).toEqual([
      {
        callId: "tc-1",
        name: "image.slice",
        arguments: { sliceIndex: 11 },
      },
    ])
    expect(res.usage).toEqual({
      inputTokens: 120,
      outputTokens: 25,
      totalTokens: 145,
    })
    expect(receivedEvents.map((e) => e.type)).toEqual([
      "start",
      "thinking_delta",
      "text_delta",
      "tool_call",
      "done",
    ])
  })
})

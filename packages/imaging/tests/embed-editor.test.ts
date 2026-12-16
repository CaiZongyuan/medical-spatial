// @vitest-environment happy-dom
import type { ArtifactRef, RegularGrid } from "@medical-spatial/contracts"
import { describe, expect, it, vi } from "vitest"
import {
  DEFAULT_MAX_UNCONFIRMED_BYTES,
  DEFAULT_MAX_UNCONFIRMED_STROKES,
  type EmbedApplyStrokeReceipt,
  type EmbedApplyStrokeRequest,
  type EmbedEditorAdapter,
  type EmbedEditorEvent,
  StrokeCommitQueueError,
  mountEmbedAnnotationEditor,
} from "../src/embed-editor.js"
import { loadEmbedAnnotationTools } from "../src/index.js"

function makeTestGrid(nx = 32, ny = 32, nz = 8): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId: "frame-ms23-unit",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [nx, ny, nz],
    voxelToWorld: [
      1, 0, 0, -16,
      0, 1, 0, -16,
      0, 0, 2, -8,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface MockBackend {
  readonly adapter: EmbedEditorAdapter
  readonly volumeRef: ArtifactRef
  readonly baseSegRef: ArtifactRef
  readonly applyCalls: EmbedApplyStrokeRequest[]
  readonly officialMasks: Map<string, Uint8Array>
  setHead: (draftId: string, head: ArtifactRef) => void
  setApplyHandler: (
    fn: (
      req: EmbedApplyStrokeRequest,
      signal: AbortSignal | undefined,
      defaultApply: () => EmbedApplyStrokeReceipt,
    ) => Promise<EmbedApplyStrokeReceipt>,
  ) => void
}

function createMockBackend(options?: {
  readonly volumeId?: string
  readonly segId?: string
  readonly readOnly?: boolean
}): MockBackend {
  const nx = 32
  const ny = 32
  const nz = 8
  const grid = makeTestGrid(nx, ny, nz)
  const volumeRef: ArtifactRef = {
    id: options?.volumeId ?? "vol-unit-a",
    revision: 1,
  }
  const baseSegRef: ArtifactRef = {
    id: options?.segId ?? "seg-unit-a",
    revision: 1,
  }

  const draftHeads = new Map<string, ArtifactRef>()
  const idempotencyReceipts = new Map<string, EmbedApplyStrokeReceipt>()
  const officialMasks = new Map<string, Uint8Array>()
  const applyCalls: EmbedApplyStrokeRequest[] = []
  let revCounter = 1
  const undoStack: ArtifactRef[] = []
  const redoStack: ArtifactRef[] = []

  const maskKey = (ref: ArtifactRef, segId: string, z: number) =>
    `${ref.id}@${ref.revision}:${segId}:${z}`

  // Initialize base slice mask with 4 voxels
  const initMask = new Uint8Array(nx * ny)
  initMask[5 + nx * 5] = 1
  initMask[6 + nx * 5] = 1
  initMask[5 + nx * 6] = 1
  initMask[6 + nx * 6] = 1
  officialMasks.set(maskKey(baseSegRef, "seg-liver", 3), initMask)

  let customApplyHandler:
    | ((
        req: EmbedApplyStrokeRequest,
        signal: AbortSignal | undefined,
        defaultApply: () => EmbedApplyStrokeReceipt,
      ) => Promise<EmbedApplyStrokeReceipt>)
    | null = null

  const executeDefaultApply = (
    req: EmbedApplyStrokeRequest,
  ): EmbedApplyStrokeReceipt => {
    if (options?.readOnly) {
      const err = new Error("Read-only session cannot mutate drafts.") as Error & {
        code: string
        httpStatus: number
        retryable: boolean
      }
      err.code = "PERMISSION_DENIED"
      err.httpStatus = 403
      err.retryable = false
      throw err
    }

    const existing = idempotencyReceipts.get(req.idempotencyKey)
    if (existing) {
      return { ...existing, replayed: true }
    }

    const currentHead = draftHeads.get(req.draftId) ?? baseSegRef
    if (
      currentHead.id !== req.expectedHead.id ||
      currentHead.revision !== req.expectedHead.revision
    ) {
      const err = new Error(
        `Draft head conflict: expected ${req.expectedHead.id}@${req.expectedHead.revision}, actual ${currentHead.id}@${currentHead.revision}`,
      ) as Error & {
        code: string
        httpStatus: number
        retryable: boolean
        details: Record<string, unknown>
      }
      err.code = "REVISION_CONFLICT"
      err.httpStatus = 409
      err.retryable = false
      err.details = { currentHead: { ...currentHead } }
      throw err
    }

    const prevMask =
      officialMasks.get(maskKey(currentHead, req.segmentId, req.sliceIndex)) ??
      new Uint8Array(nx * ny)
    const nextMask = prevMask.slice()
    let added = 0
    let removed = 0
    for (const [lx, ly] of req.pointsLPS) {
      const cx = Math.round(lx + 16)
      const cy = Math.round(ly + 16)
      const r = Math.ceil(req.radiusMm)
      for (let y = Math.max(0, cy - r); y <= Math.min(ny - 1, cy + r); y += 1) {
        for (let x = Math.max(0, cx - r); x <= Math.min(nx - 1, cx + r); x += 1) {
          if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= req.radiusMm * req.radiusMm) {
            const idx = x + nx * y
            if (req.operation === "paint" && nextMask[idx] === 0) {
              nextMask[idx] = 1
              added += 1
            } else if (req.operation === "erase" && nextMask[idx] === 1) {
              nextMask[idx] = 0
              removed += 1
            }
          }
        }
      }
    }

    let beforeCount = 0
    let afterCount = 0
    for (let i = 0; i < prevMask.length; i += 1) {
      if (prevMask[i]) beforeCount += 1
      if (nextMask[i]) afterCount += 1
    }

    revCounter += 1
    const nextHead: ArtifactRef = { id: currentHead.id, revision: revCounter }
    undoStack.push({ ...currentHead })
    redoStack.length = 0
    draftHeads.set(req.draftId, nextHead)
    officialMasks.set(maskKey(nextHead, req.segmentId, req.sliceIndex), nextMask)

    const digestChar = ((revCounter % 16) + 16).toString(16).slice(-1)
    const receipt: EmbedApplyStrokeReceipt = {
      draftId: req.draftId,
      commandId: req.commandId,
      changed: added > 0 || removed > 0,
      noChange: added === 0 && removed === 0,
      previousHead: { ...currentHead },
      head: { ...nextHead },
      approvedHead: null,
      segmentId: req.segmentId,
      addedVoxels: added,
      removedVoxels: removed,
      netDeltaVoxels: added - removed,
      voxelCountBefore: beforeCount,
      voxelCountAfter: afterCount,
      contentDigestSha256: digestChar.repeat(64),
      segmentationLogicalDigestSha256: digestChar.repeat(64),
      recomputedSlices: [req.sliceIndex],
      receiptId: `rcpt-${revCounter}`,
      replayed: false,
    }
    idempotencyReceipts.set(req.idempotencyKey, receipt)
    return receipt
  }

  const adapter: EmbedEditorAdapter = {
    id: `mock-${volumeRef.id}`,
    workspaceId: "ws-unit",
    projectId: "proj-unit",
    readOnly: options?.readOnly ?? false,
    permissions: options?.readOnly
      ? ["artifact:read"]
      : ["artifact:read", "artifact:write"],
    async readVolumeMetadata() {
      return {
        volumeRef,
        name: `Unit Volume ${volumeRef.id}`,
        grid,
        defaultRescaleSlope: 1,
        defaultRescaleIntercept: -1024,
        initialSliceIndex: 3,
      }
    },
    async readAxialSlice(_vol, z) {
      const raw = new Int16Array(nx * ny).fill(1064)
      return {
        sliceIndex: z,
        width: nx,
        height: ny,
        dtype: "int16",
        rawValues: raw,
        rescaleSlope: 1,
        rescaleIntercept: -1024,
        byteLength: nx * ny * 2,
      }
    },
    async readSegmentationMetadata() {
      return {
        segmentationRef: baseSegRef,
        name: "Unit Seg",
        targetVolume: volumeRef,
        approvedHead: null,
        segments: [
          {
            segmentId: "seg-liver",
            segmentNumber: 1,
            label: "Liver",
            colorRgb: [54, 199, 134],
            voxelCount: 4,
            volumeMm3: 8,
            volumeMl: 0.008,
            visible: true,
            opacity: 0.4,
          },
        ],
      }
    },
    async readSegmentMaskSlice(seg, segmentId, z) {
      const m =
        officialMasks.get(maskKey(seg, segmentId, z)) ??
        officialMasks.get(maskKey(baseSegRef, segmentId, z)) ??
        new Uint8Array(nx * ny)
      return {
        segmentId,
        segmentNumber: 1,
        sliceIndex: z,
        width: nx,
        height: ny,
        maskU8: m.slice(),
      }
    },
    async createDraft(input) {
      const draftId = input.draftId ?? `draft-${volumeRef.id}`
      draftHeads.set(draftId, { ...input.base })
      return {
        draft: {
          draftId,
          base: { ...input.base },
          baseApproved: null,
          head: { ...input.base },
          status: "open",
        },
        base: { ...input.base },
        baseApproved: null,
        head: { ...input.base },
      }
    },
    async applyStroke(req, opts) {
      applyCalls.push(req)
      if (customApplyHandler) {
        return customApplyHandler(req, opts?.signal, () =>
          executeDefaultApply(req),
        )
      }
      return executeDefaultApply(req)
    },
    async inspectDraft(draftId) {
      const head = draftHeads.get(draftId) ?? baseSegRef
      return {
        draft: {
          draftId,
          base: { ...baseSegRef },
          baseApproved: null,
          head: { ...head },
          status: "open",
        },
      }
    },
    async undo(input) {
      const currentHead = draftHeads.get(input.draftId) ?? baseSegRef
      const prev = undoStack.pop() ?? baseSegRef
      revCounter += 1
      const nextHead: ArtifactRef = { id: currentHead.id, revision: revCounter }
      redoStack.push({ ...currentHead })
      draftHeads.set(input.draftId, nextHead)
      const prevMask =
        officialMasks.get(maskKey(prev, "seg-liver", 3)) ??
        new Uint8Array(nx * ny)
      officialMasks.set(maskKey(nextHead, "seg-liver", 3), prevMask.slice())
      return {
        draftId: input.draftId,
        commandId: input.commandId ?? "cmd-undo",
        changed: true,
        noChange: false,
        previousHead: { ...currentHead },
        head: { ...nextHead },
        addedVoxels: 0,
        removedVoxels: 1,
        netDeltaVoxels: -1,
      }
    },
    async redo(input) {
      const currentHead = draftHeads.get(input.draftId) ?? baseSegRef
      const target = redoStack.pop() ?? currentHead
      revCounter += 1
      const nextHead: ArtifactRef = { id: currentHead.id, revision: revCounter }
      undoStack.push({ ...currentHead })
      draftHeads.set(input.draftId, nextHead)
      const targetMask =
        officialMasks.get(maskKey(target, "seg-liver", 3)) ??
        new Uint8Array(nx * ny)
      officialMasks.set(maskKey(nextHead, "seg-liver", 3), targetMask.slice())
      return {
        draftId: input.draftId,
        commandId: input.commandId ?? "cmd-redo",
        changed: true,
        noChange: false,
        previousHead: { ...currentHead },
        head: { ...nextHead },
        addedVoxels: 1,
        removedVoxels: 0,
        netDeltaVoxels: 1,
      }
    },
  }

  return {
    adapter,
    volumeRef,
    baseSegRef,
    applyCalls,
    officialMasks,
    setHead: (draftId, head) => {
      draftHeads.set(draftId, { ...head })
    },
    setApplyHandler: (fn) => {
      customApplyHandler = fn
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 5))
}

describe("MS-23 EmbedAnnotationEditor & StrokeCommitQueue", () => {
  it("loads annotation tools cleanly on demand via loadEmbedAnnotationTools()", async () => {
    const mod = await loadEmbedAnnotationTools()
    expect(typeof mod.mountEmbedAnnotationEditor).toBe("function")
    expect(typeof mod.EmbedAnnotationEditor).toBe("function")
    expect(typeof mod.StrokeCommitQueue).toBe("function")
    expect(mod.DEFAULT_MAX_UNCONFIRMED_STROKES).toBe(8)
    expect(mod.DEFAULT_MAX_UNCONFIRMED_BYTES).toBe(8 * 1024 * 1024)
  })

  it("pins observation on pointerdown, updates ONLY local preview on pointermove (0 HTTP), and reconciles with official receipt on pointerup", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const backend = createMockBackend()
    const slowCommit = createDeferred<EmbedApplyStrokeReceipt>()
    let runDefault!: () => EmbedApplyStrokeReceipt

    backend.setApplyHandler(async (_req, _signal, defaultApply) => {
      runDefault = defaultApply
      return slowCommit.promise
    })

    const events: EmbedEditorEvent[] = []
    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      initialRadiusMm: 2,
      onEvent: (e) => events.push(e),
    })

    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
      studySessionId: "study-a",
    })

    // 1. pointerdown pins observation + head, zero HTTP calls
    expect(editor.beginStroke([14, 14])).toBe(true)
    const afterDown = editor.getEditorState()
    expect(afterDown.activeStrokeInProgress).toBe(true)
    expect(afterDown.dirty).toBe(true)
    expect(afterDown.status).toBe("dirty")
    expect(afterDown.previewPixelCount).toBeGreaterThan(0)
    expect(backend.applyCalls.length).toBe(0)

    // 2. pointermove updates ONLY local overlay preview, still zero HTTP calls
    expect(editor.moveStroke([16, 14])).toBe(true)
    expect(editor.moveStroke([18, 14])).toBe(true)
    const afterMove = editor.getEditorState()
    expect(afterMove.activeStrokePointCount).toBe(3)
    expect(afterMove.previewPixelCount).toBeGreaterThan(
      afterDown.previewPixelCount,
    )
    expect(backend.applyCalls.length).toBe(0)
    expect(afterMove.httpCommitCallsDuringDrag).toBe(0)

    // 3. pointerup submits stroke -> status transitions to submitting while preview stays visible
    const enq = editor.endStroke()
    expect(enq?.accepted).toBe(true)
    await flushMicrotasks()
    const whileSubmitting = editor.getEditorState()
    expect(whileSubmitting.status).toBe("submitting")
    expect(whileSubmitting.dirty).toBe(true)
    expect(whileSubmitting.unconfirmedCount).toBe(1)
    expect(whileSubmitting.previewPixelCount).toBeGreaterThan(0)
    expect(backend.applyCalls.length).toBe(1)
    expect(backend.applyCalls[0].observation?.plane).toBe("axial")
    expect(backend.applyCalls[0].observation?.sliceIndex).toBe(3)
    expect(backend.applyCalls[0].observation?.frameId).toBe("frame-ms23-unit")
    expect(backend.applyCalls[0].pointsLPS.length).toBe(3)

    // 4. Official Core receipt arrives -> reconciles preview with authoritative mask
    const receipt = runDefault()
    slowCommit.resolve(receipt)
    await editor.waitForPendingCommits()
    await flushMicrotasks()

    const afterSaved = editor.getEditorState()
    expect(afterSaved.status).toBe("saved")
    expect(afterSaved.dirty).toBe(false)
    expect(afterSaved.draftHead?.revision).toBe(2)
    expect(afterSaved.previewPixelCount).toBe(0)
    expect(editor.getPreviewMaskSlice()).toBeNull()
    const officialMask = editor.getActiveMaskSlice("seg-liver")!
    expect(officialMask[16 + 32 * 14]).toBe(1)

    const eventTypes = events.map((e) => e.type)
    expect(eventTypes).toContain("pointerdown")
    expect(eventTypes).toContain("previewUpdated")
    expect(eventTypes).toContain("commitQueued")
    expect(eventTypes).toContain("commitStarted")
    expect(eventTypes).toContain("commitSucceeded")
    expect(eventTypes).toContain("reconciled")

    editor.dispose()
    container.remove()
  })

  it("chains commits strictly serially per draft with previous receipt supplying next expectedHead", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    const gates: Array<{
      readonly deferred: Deferred<EmbedApplyStrokeReceipt>
      readonly run: () => EmbedApplyStrokeReceipt
    }> = []
    let maxConcurrent = 0
    let currentInFlight = 0

    backend.setApplyHandler(async (_req, _signal, defaultApply) => {
      currentInFlight += 1
      maxConcurrent = Math.max(maxConcurrent, currentInFlight)
      const deferred = createDeferred<EmbedApplyStrokeReceipt>()
      gates.push({ deferred, run: defaultApply })
      try {
        return await deferred.promise
      } finally {
        currentInFlight -= 1
      }
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      initialRadiusMm: 1.5,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    editor.performStroke([[10, 10], [11, 10]])
    editor.performStroke([[14, 10], [15, 10]])
    editor.performStroke([[18, 10], [19, 10]])
    await flushMicrotasks()

    // Strictly 1 in-flight commit at a time!
    expect(backend.applyCalls.length).toBe(1)
    expect(maxConcurrent).toBe(1)
    expect(backend.applyCalls[0].expectedHead.revision).toBe(1)

    // Complete stroke #1 -> receipt rev 2 -> feeds expectedHead: 2 into stroke #2
    gates[0].deferred.resolve(gates[0].run())
    await flushMicrotasks()
    expect(backend.applyCalls.length).toBe(2)
    expect(backend.applyCalls[1].expectedHead.revision).toBe(2)

    // Complete stroke #2 -> receipt rev 3 -> feeds expectedHead: 3 into stroke #3
    gates[1].deferred.resolve(gates[1].run())
    await flushMicrotasks()
    expect(backend.applyCalls.length).toBe(3)
    expect(backend.applyCalls[2].expectedHead.revision).toBe(3)

    // Complete stroke #3 -> rev 4, queue drained
    gates[2].deferred.resolve(gates[2].run())
    await editor.waitForPendingCommits()
    await flushMicrotasks()

    expect(maxConcurrent).toBe(1)
    expect(editor.getEditorState().draftHead?.revision).toBe(4)
    expect(editor.getEditorState().status).toBe("saved")
    editor.dispose()
  })

  it("pauses new strokes at 8 unconfirmed strokes and resumes once a receipt arrives", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    const gates: Array<{
      readonly deferred: Deferred<EmbedApplyStrokeReceipt>
      readonly run: () => EmbedApplyStrokeReceipt
    }> = []

    backend.setApplyHandler(async (_req, _signal, defaultApply) => {
      const deferred = createDeferred<EmbedApplyStrokeReceipt>()
      gates.push({ deferred, run: defaultApply })
      return deferred.promise
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      initialRadiusMm: 1.5,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    for (let i = 0; i < DEFAULT_MAX_UNCONFIRMED_STROKES; i += 1) {
      const res = editor.performStroke([[4 + i * 2, 12]])
      expect(res?.accepted).toBe(true)
    }

    const pausedState = editor.getEditorState()
    expect(pausedState.unconfirmedCount).toBe(8)
    expect(pausedState.backpressurePaused).toBe(true)
    expect(pausedState.backpressureReason).toBe("stroke-limit")

    // 9th stroke must be rejected while at 8 unconfirmed strokes
    expect(editor.beginStroke([20, 20])).toBe(false)

    // Release 1st commit -> drops to 7 unconfirmed -> backpressure clears
    await flushMicrotasks()
    gates[0].deferred.resolve(gates[0].run())
    await flushMicrotasks()

    expect(editor.getEditorState().unconfirmedCount).toBe(7)
    expect(editor.getEditorState().backpressurePaused).toBe(false)
    const ninth = editor.performStroke([[20, 20]])
    expect(ninth?.accepted).toBe(true)
    expect(editor.getEditorState().unconfirmedCount).toBe(8)
    expect(editor.getEditorState().backpressurePaused).toBe(true)

    editor.dispose()
  })

  it("pauses new strokes at 8 MiB unconfirmed payload AND stages oversized single strokes separately", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    const gates: Array<{
      readonly deferred: Deferred<EmbedApplyStrokeReceipt>
      readonly run: () => EmbedApplyStrokeReceipt
    }> = []

    backend.setApplyHandler(async (_req, _signal, defaultApply) => {
      const deferred = createDeferred<EmbedApplyStrokeReceipt>()
      gates.push({ deferred, run: defaultApply })
      return deferred.promise
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      initialRadiusMm: 1.5,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    // Part A: Reach 8 MiB across two 4 MiB strokes
    const halfLimit = DEFAULT_MAX_UNCONFIRMED_BYTES / 2
    const r1 = editor.performStroke([[8, 8]], {
      payloadBytesOverride: halfLimit,
    })
    expect(r1?.accepted).toBe(true)
    expect(editor.getEditorState().backpressurePaused).toBe(false)

    const r2 = editor.performStroke([[12, 8]], {
      payloadBytesOverride: halfLimit,
    })
    expect(r2?.accepted).toBe(true)
    expect(editor.getEditorState().unconfirmedBytes).toBe(
      DEFAULT_MAX_UNCONFIRMED_BYTES,
    )
    expect(editor.getEditorState().backpressurePaused).toBe(true)
    expect(editor.getEditorState().backpressureReason).toBe("byte-limit")
    expect(editor.beginStroke([16, 8])).toBe(false)

    // Drain both strokes
    await flushMicrotasks()
    gates[0].deferred.resolve(gates[0].run())
    await flushMicrotasks()
    gates[1].deferred.resolve(gates[1].run())
    await editor.waitForPendingCommits()
    await flushMicrotasks()
    expect(editor.getEditorState().backpressurePaused).toBe(false)

    // Part B: Oversized single stroke (> 8 MiB) is staged separately and blocks new strokes until receipt
    const oversizedBytes = DEFAULT_MAX_UNCONFIRMED_BYTES + 1024 * 1024
    const rBig = editor.performStroke([[20, 20]], {
      payloadBytesOverride: oversizedBytes,
    })
    expect(rBig?.accepted).toBe(true)
    expect(rBig?.oversizedStaged).toBe(true)
    const bigState = editor.getEditorState()
    expect(bigState.oversizedStaging).toBe(true)
    expect(bigState.backpressurePaused).toBe(true)
    expect(bigState.backpressureReason).toBe("oversized-staging")
    expect(editor.beginStroke([22, 22])).toBe(false)

    // Resolve oversized stroke -> staging clears and normal editing resumes
    await flushMicrotasks()
    gates[2].deferred.resolve(gates[2].run())
    await editor.waitForPendingCommits()
    await flushMicrotasks()

    expect(editor.getEditorState().oversizedStaging).toBe(false)
    expect(editor.getEditorState().backpressurePaused).toBe(false)
    editor.dispose()
  })

  it("blocks save / export / submitReview via flushBeforeAction() until pending receipts arrive", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    const gate = createDeferred<EmbedApplyStrokeReceipt>()
    let runDefault!: () => EmbedApplyStrokeReceipt

    backend.setApplyHandler(async (_req, _signal, defaultApply) => {
      runDefault = defaultApply
      return gate.promise
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    editor.performStroke([[15, 15]])
    await flushMicrotasks()

    let saveResolved = false
    let exportResolved = false
    let submitResolved = false
    const saveP = editor.flushBeforeAction("save").then((snap) => {
      saveResolved = true
      return snap
    })
    const exportP = editor.flushBeforeAction("export").then((snap) => {
      exportResolved = true
      return snap
    })
    const submitP = editor.flushBeforeAction("submitReview").then((snap) => {
      submitResolved = true
      return snap
    })

    await flushMicrotasks()
    expect(saveResolved).toBe(false)
    expect(exportResolved).toBe(false)
    expect(submitResolved).toBe(false)

    gate.resolve(runDefault())
    const [s1, s2, s3] = await Promise.all([saveP, exportP, submitP])
    expect(saveResolved).toBe(true)
    expect(exportResolved).toBe(true)
    expect(submitResolved).toBe(true)
    expect(s1.confirmedHead?.revision).toBe(2)
    expect(s2.confirmedHead?.revision).toBe(2)
    expect(s3.confirmedHead?.revision).toBe(2)
    editor.dispose()
  })

  it("preserves preview on network failure/timeout and retries with the EXACT same idempotencyKey (0 duplicates)", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    let failNext = true

    backend.setApplyHandler(async (_req, _signal, defaultApply) => {
      if (failNext) {
        failNext = false
        throw new TypeError("Failed to fetch: network disconnected")
      }
      return defaultApply()
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      initialRadiusMm: 2,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    const enq = editor.performStroke([[12, 12], [14, 12]])
    expect(enq?.accepted).toBe(true)
    await flushMicrotasks()

    // Failed state preserves uncommitted preview
    const failedState = editor.getEditorState()
    expect(failedState.status).toBe("error")
    expect(failedState.detailedStatus).toBe("offline-paused")
    expect(failedState.lastError?.kind).toBe("network")
    expect(failedState.lastError?.retryable).toBe(true)
    expect(failedState.previewPixelCount).toBeGreaterThan(0)
    expect(editor.getPreviewMaskSlice()).not.toBeNull()

    // flushBeforeAction rejects while error unresolved
    await expect(editor.flushBeforeAction("save")).rejects.toBeInstanceOf(
      StrokeCommitQueueError,
    )

    // Retry reuses the EXACT same commandId, idempotencyKey, and expectedHead
    expect(editor.retryPending()).toBe(true)
    await editor.waitForPendingCommits()
    await flushMicrotasks()

    expect(backend.applyCalls.length).toBe(2)
    expect(backend.applyCalls[1].idempotencyKey).toBe(
      backend.applyCalls[0].idempotencyKey,
    )
    expect(backend.applyCalls[1].commandId).toBe(
      backend.applyCalls[0].commandId,
    )
    expect(backend.applyCalls[1].expectedHead).toEqual(
      backend.applyCalls[0].expectedHead,
    )

    const recoveredState = editor.getEditorState()
    expect(recoveredState.status).toBe("saved")
    expect(recoveredState.dirty).toBe(false)
    expect(recoveredState.draftHead?.revision).toBe(2)
    expect(recoveredState.previewPixelCount).toBe(0)
    editor.dispose()
  })

  it("handles same-draft REVISION_CONFLICT preserving preview, surfacing latest server head, and supporting explicit rebase or discard", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      initialRadiusMm: 2,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    const draftId = editor.getEditorState().draftId!
    // Another client advances the same draft head on the server to revision 5!
    backend.setHead(draftId, { id: backend.baseSegRef.id, revision: 5 })

    editor.performStroke([[18, 18]])
    await flushMicrotasks()

    const conflictState = editor.getEditorState()
    expect(conflictState.status).toBe("error")
    expect(conflictState.detailedStatus).toBe("conflict")
    expect(conflictState.lastError?.code).toBe("REVISION_CONFLICT")
    expect(conflictState.lastError?.latestServerHead?.revision).toBe(5)
    expect(conflictState.previewPixelCount).toBeGreaterThan(0)

    // Explicit rebase & retry commits cleanly on top of server head rev 5
    const rebased = await editor.rebaseAndRetryPending()
    expect(rebased).toBe(true)
    await editor.waitForPendingCommits()
    await flushMicrotasks()

    expect(editor.getEditorState().status).toBe("saved")
    expect(editor.getEditorState().draftHead?.revision).toBe(2)
    expect(editor.getEditorState().previewPixelCount).toBe(0)
    editor.dispose()
  })

  it("isolates late Study A receipt strictly to draftA when user switches to Study B", async () => {
    const container = document.createElement("div")
    const backendA = createMockBackend({ volumeId: "vol-a", segId: "seg-a" })
    const backendB = createMockBackend({ volumeId: "vol-b", segId: "seg-b" })
    const slowGateA = createDeferred<EmbedApplyStrokeReceipt>()
    let runA!: () => EmbedApplyStrokeReceipt

    backendA.setApplyHandler(async (_req, _signal, defaultApply) => {
      runA = defaultApply
      return slowGateA.promise
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backendA.adapter,
      initialRadiusMm: 2,
    })

    await editor.openStudy({
      volume: backendA.volumeRef,
      segmentation: backendA.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
      studySessionId: "session-study-a",
    })
    const draftA = editor.getEditorState().draftId!

    // Submit slow stroke on Study A
    editor.performStroke([[15, 15]])
    await flushMicrotasks()
    expect(editor.getEditorState().status).toBe("submitting")

    // Switch immediately to Study B before Study A's commit returns!
    await editor.openStudy({
      volume: backendB.volumeRef,
      segmentation: backendB.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
      studySessionId: "session-study-b",
      adapter: backendB.adapter,
    })
    const stateBBeforeLate = editor.getEditorState()
    const draftB = stateBBeforeLate.draftId!
    expect(draftB).not.toBe(draftA)
    expect(stateBBeforeLate.draftHead).toEqual({ id: "seg-b", revision: 1 })
    expect(stateBBeforeLate.status).toBe("saved")

    // Late response from Study A arrives now!
    slowGateA.resolve(runA())
    await flushMicrotasks()

    // Study B must be 100% untouched!
    const stateBAfterLate = editor.getEditorState()
    expect(stateBAfterLate.studySessionId).toBe("session-study-b")
    expect(stateBAfterLate.draftId).toBe(draftB)
    expect(stateBAfterLate.draftHead).toEqual({ id: "seg-b", revision: 1 })
    expect(stateBAfterLate.status).toBe("saved")
    expect(stateBAfterLate.isolatedDraftReceiptCount).toBe(1)
    expect(stateBAfterLate.isolatedDraftReceipts[0].draftId).toBe(draftA)

    // Meanwhile draftA's own record WAS updated with its official receipt!
    const recA = editor.getDraftRecord(draftA)
    expect(recA?.confirmedHead).toEqual({ id: "seg-a", revision: 2 })
    expect(recA?.isolatedUpdatesCount).toBe(1)
    editor.dispose()
  })

  it("surfaces server-enforced 403 PERMISSION_DENIED on read-only adapter without mutating official mask", async () => {
    const container = document.createElement("div")
    const roBackend = createMockBackend({ readOnly: true })
    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: roBackend.adapter,
      initialRadiusMm: 2,
    })

    await editor.openStudy({
      volume: roBackend.volumeRef,
      segmentation: roBackend.baseSegRef,
      draftId: "draft-ro",
      draftHead: roBackend.baseSegRef,
      sliceIndex: 3,
    })

    const maskBefore = editor.getActiveMaskSlice("seg-liver")!
    editor.performStroke([[20, 20]])
    await flushMicrotasks()

    const state = editor.getEditorState()
    expect(state.readOnly).toBe(true)
    expect(state.status).toBe("error")
    expect(state.lastError?.code).toBe("PERMISSION_DENIED")
    expect(state.lastError?.httpStatus).toBe(403)
    expect(state.lastError?.retryable).toBe(false)
    expect(state.draftHead?.revision).toBe(1)
    expect(editor.getActiveMaskSlice("seg-liver")).toEqual(maskBefore)

    // Discard restores clean read-only view
    expect(editor.discardPending()).toBe(1)
    expect(editor.getEditorState().previewPixelCount).toBe(0)
    expect(editor.getEditorState().status).toBe("saved")
    editor.dispose()
  })

  it("supports undo/redo and releases all DOM children & listeners cleanly on AbortSignal / dispose", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    const abortCtrl = new AbortController()
    const onState = vi.fn()
    const onEv = vi.fn()

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      signal: abortCtrl.signal,
      initialRadiusMm: 2,
      onStateChange: onState,
      onEvent: onEv,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    editor.performStroke([[22, 22]])
    await editor.waitForPendingCommits()
    await flushMicrotasks()
    expect(editor.getEditorState().draftHead?.revision).toBe(2)

    const undoReceipt = await editor.undo()
    expect(undoReceipt.head.revision).toBe(3)
    expect(editor.getEditorState().draftHead?.revision).toBe(3)

    const redoReceipt = await editor.redo()
    expect(redoReceipt.head.revision).toBe(4)
    expect(editor.getEditorState().draftHead?.revision).toBe(4)

    expect(container.children.length).toBe(1)
    expect(editor.getEditorState().activeListenerCount).toBeGreaterThan(0)

    // AbortSignal triggers complete clean disposal
    abortCtrl.abort()
    const disposedState = editor.getEditorState()
    expect(disposedState.disposed).toBe(true)
    expect(disposedState.mounted).toBe(false)
    expect(disposedState.activeListenerCount).toBe(0)
    expect(container.children.length).toBe(0)
  })

  it("handles commitTimeoutMs timeout preserving preview, real DOM PointerEvents, and mid-commit dispose with zero unhandled rejections", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const backend = createMockBackend()
    let hangFirst = true

    backend.setApplyHandler(async (_req, signal, defaultApply) => {
      if (hangFirst) {
        hangFirst = false
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const err = new Error("Aborted by timeout")
            err.name = "AbortError"
            reject(err)
          })
        })
      }
      return defaultApply()
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      commitTimeoutMs: 25,
      initialRadiusMm: 2,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    // Dispatch real DOM PointerEvents on overlay canvas
    const overlay = editor.getOverlayCanvas()
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 320,
      height: 320,
      right: 320,
      bottom: 320,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        pointerId: 1,
        clientX: 160,
        clientY: 160,
      }),
    )
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        button: 0,
        pointerId: 1,
        clientX: 180,
        clientY: 160,
      }),
    )
    expect(editor.getEditorState().status).toBe("dirty")
    expect(backend.applyCalls.length).toBe(0)

    overlay.dispatchEvent(
      new PointerEvent("pointerup", {
        button: 0,
        pointerId: 1,
        clientX: 180,
        clientY: 160,
      }),
    )

    // Wait for 25ms commit timeout to trigger
    await new Promise((r) => setTimeout(r, 60))
    const timedOutState = editor.getEditorState()
    expect(timedOutState.status).toBe("error")
    expect(timedOutState.detailedStatus).toBe("offline-paused")
    expect(timedOutState.lastError?.kind).toBe("timeout")
    expect(timedOutState.lastError?.code).toBe("COMMIT_TIMEOUT")
    expect(timedOutState.previewPixelCount).toBeGreaterThan(0)

    // Retry with exact same idempotencyKey succeeds
    expect(editor.retryPending()).toBe(true)
    await editor.waitForPendingCommits()
    await flushMicrotasks()
    expect(backend.applyCalls[1].idempotencyKey).toBe(
      backend.applyCalls[0].idempotencyKey,
    )
    expect(editor.getEditorState().status).toBe("saved")

    // Mid-commit dispose produces 0 unhandled rejections
    backend.setApplyHandler(
      async () => new Promise<EmbedApplyStrokeReceipt>(() => {}),
    )
    editor.performStroke([[10, 10]])
    await flushMicrotasks()
    editor.dispose()
    expect(editor.getEditorState().disposed).toBe(true)
    expect(container.children.length).toBe(0)
    container.remove()
  })

  it("preserves strictly-1-in-flight serial invariant when discardPending() is called mid-in-flight and followed synchronously by a new stroke (Blocker 1 regression)", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    let activeCount = 0
    let maxConcurrent = 0
    const dispatchedIds: string[] = []
    const gates = new Map<
      string,
      {
        readonly deferred: Deferred<EmbedApplyStrokeReceipt>
        readonly run: () => EmbedApplyStrokeReceipt
      }
    >()

    backend.setApplyHandler(async (req, signal, defaultApply) => {
      activeCount += 1
      maxConcurrent = Math.max(maxConcurrent, activeCount)
      dispatchedIds.push(req.commandId)

      const deferred = createDeferred<EmbedApplyStrokeReceipt>()
      gates.set(req.commandId, { deferred, run: defaultApply })
      signal?.addEventListener(
        "abort",
        () => {
          const err = new Error("Aborted on discard")
          err.name = "AbortError"
          deferred.reject(err)
        },
        { once: true },
      )

      try {
        return await deferred.promise
      } finally {
        activeCount -= 1
      }
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      initialRadiusMm: 1.5,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    // Start cmd-first and let it enter in-flight state
    editor.performStroke([[10, 10]], { commandId: "cmd-first" })
    await flushMicrotasks()
    expect(dispatchedIds).toEqual(["cmd-first"])

    // Synchronously discardPending() mid-in-flight and immediately enqueue cmd-second + cmd-third!
    expect(editor.discardPending()).toBe(1)
    const second = editor.performStroke([[14, 14]], { commandId: "cmd-second" })
    const third = editor.performStroke([[18, 18]], { commandId: "cmd-third" })
    expect(second?.accepted).toBe(true)
    expect(third?.accepted).toBe(true)

    await flushMicrotasks()

    // cmd-second MUST have been dispatched strictly ONCE and never concurrently with cmd-third
    expect(dispatchedIds.filter((id) => id === "cmd-second").length).toBe(1)
    expect(dispatchedIds.filter((id) => id === "cmd-third").length).toBe(0)
    expect(maxConcurrent).toBe(1)

    // Complete cmd-second -> cmd-third chains cleanly with expectedHead @2
    const gate2 = gates.get("cmd-second")!
    gate2.deferred.resolve(gate2.run())
    await flushMicrotasks()

    expect(dispatchedIds.filter((id) => id === "cmd-third").length).toBe(1)
    expect(maxConcurrent).toBe(1)
    const req3 = backend.applyCalls.find((c) => c.commandId === "cmd-third")!
    expect(req3.expectedHead.revision).toBe(2)

    const gate3 = gates.get("cmd-third")!
    gate3.deferred.resolve(gate3.run())
    await editor.waitForPendingCommits()
    await flushMicrotasks()

    expect(editor.getEditorState().draftHead?.revision).toBe(3)
    expect(editor.getEditorState().status).toBe("saved")
    editor.dispose()
  })

  it("enforces commitTimeoutMs even when adapter completely ignores AbortSignal, with 0 unhandled rejections and successful same-key retry (Blocker 2 regression)", async () => {
    const container = document.createElement("div")
    const backend = createMockBackend()
    const orphanedDeferred = createDeferred<EmbedApplyStrokeReceipt>()
    let firstAttempt = true

    backend.setApplyHandler(async (_req, _ignoredSignal, defaultApply) => {
      if (firstAttempt) {
        firstAttempt = false
        // Deliberately ignore AbortSignal completely!
        return orphanedDeferred.promise
      }
      return defaultApply()
    })

    const editor = mountEmbedAnnotationEditor({
      container,
      adapter: backend.adapter,
      commitTimeoutMs: 30,
      initialRadiusMm: 2,
    })
    await editor.openStudy({
      volume: backend.volumeRef,
      segmentation: backend.baseSegRef,
      autoCreateDraft: true,
      sliceIndex: 3,
    })

    const enq = editor.performStroke([[16, 16]], {
      commandId: "cmd-ignore-abort",
    })
    expect(enq?.accepted).toBe(true)

    // Wait beyond 30ms timeout: MUST transition to COMMIT_TIMEOUT / offline-paused even though signal was ignored!
    await new Promise((r) => setTimeout(r, 80))

    const timedOutState = editor.getEditorState()
    expect(timedOutState.status).toBe("error")
    expect(timedOutState.detailedStatus).toBe("offline-paused")
    expect(timedOutState.lastError?.code).toBe("COMMIT_TIMEOUT")
    expect(timedOutState.lastError?.kind).toBe("timeout")
    expect(timedOutState.previewPixelCount).toBeGreaterThan(0)

    // Even if the orphaned promise rejects late, zero unhandled rejections occur and state stays intact
    orphanedDeferred.reject(new Error("late orphaned failure"))
    await flushMicrotasks()
    expect(editor.getEditorState().detailedStatus).toBe("offline-paused")

    // Exact same-key retry succeeds cleanly
    expect(editor.retryPending()).toBe(true)
    await editor.waitForPendingCommits()
    await flushMicrotasks()

    expect(backend.applyCalls.length).toBe(2)
    expect(backend.applyCalls[1].idempotencyKey).toBe(
      backend.applyCalls[0].idempotencyKey,
    )
    expect(editor.getEditorState().status).toBe("saved")
    expect(editor.getEditorState().draftHead?.revision).toBe(2)
    editor.dispose()
  })
})

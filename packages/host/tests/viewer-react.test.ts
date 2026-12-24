import { afterEach, describe, expect, it, vi } from "vitest"
import { computeFilesKey } from "../src/react.js"
import { mountStudio, StudioEmbedError, type StudioSession } from "../src/viewer.js"

const PROTOCOL = "medical-spatial.studio.embed"
const PROTOCOL_VERSION = "1.0"
const STUDIO_ORIGIN = "http://127.0.0.1:43501"
const HOST_ORIGIN = "http://127.0.0.1:43502"

interface PostedEnvelope {
  targetOrigin: string
  data: {
    protocol: string
    protocolVersion: string
    sessionId: string
    requestId: string
    type: string
    payload: Record<string, unknown>
  }
}

function createMockBrowserEnv() {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const posted: PostedEnvelope[] = []
  let removed = false

  const frameContentWindow = {
    postMessage(data: PostedEnvelope["data"], targetOrigin: string) {
      posted.push({ targetOrigin, data })
    },
  }

  const fakeIframe = {
    tagName: "IFRAME",
    title: "",
    referrerPolicy: "",
    src: "",
    style: { cssText: "" },
    contentWindow: frameContentWindow,
    remove() {
      removed = true
    },
  }

  const container = {
    children: [] as unknown[],
    append(node: unknown) {
      this.children.push(node)
    },
  }

  const fakeWindow = {
    addEventListener(
      type: string,
      fn: (event: unknown) => void,
      opts?: { signal?: AbortSignal },
    ) {
      if (opts?.signal?.aborted) return
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
      opts?.signal?.addEventListener("abort", () => set?.delete(fn), { once: true })
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn)
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    dispatchMessage(event: { origin: string; source: unknown; data: unknown }) {
      for (const fn of [...(listeners.get("message") ?? [])]) {
        fn(event)
      }
    },
  }

  const fakeDocument = {
    createElement(tag: string) {
      if (tag === "iframe") return fakeIframe
      throw new Error(`Unexpected tag ${tag}`)
    },
  }

  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevLocation = (globalThis as Record<string, unknown>).location

  ;(globalThis as Record<string, unknown>).window = fakeWindow
  ;(globalThis as Record<string, unknown>).document = fakeDocument
  ;(globalThis as Record<string, unknown>).location = { origin: HOST_ORIGIN }

  return {
    container: container as unknown as HTMLElement,
    frameContentWindow,
    fakeIframe,
    posted,
    isRemoved: () => removed,
    dispatchFromStudio(data: Record<string, unknown>, origin = STUDIO_ORIGIN) {
      fakeWindow.dispatchMessage({ origin, source: frameContentWindow, data })
    },
    dispatchFromOtherWindow(data: Record<string, unknown>) {
      fakeWindow.dispatchMessage({ origin: STUDIO_ORIGIN, source: {}, data })
    },
    restore() {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWindow
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = prevDocument
      if (prevLocation === undefined) delete (globalThis as Record<string, unknown>).location
      else (globalThis as Record<string, unknown>).location = prevLocation
    },
  }
}

describe("host viewer embed command surface & error propagation", () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it("supports open, view, operate, focusComment, closeCheck, and structured StudioEmbedError propagation", async () => {
    const env = createMockBrowserEnv()
    cleanups.push(() => env.restore())

    const session: StudioSession = {
      origin: STUDIO_ORIGIN,
      workspaceId: "ws-embed",
      projectId: "proj-alpha",
      volumeRef: "vol-1@1",
      segmentationRef: "seg-1@1",
      sessionToken: "tok-embed-1",
    }

    const statuses: string[] = []
    const dirtyStates: boolean[] = []
    const seenErrors: StudioEmbedError[] = []
    let registeredTools: string[] = []

    const handle = mountStudio(env.container, {
      connect: async () => session,
      permissions: ["read", "navigate", "compute"],
      onStatus: (s) => statuses.push(s),
      onDirty: (d) => dirtyStates.push(d),
      onTools: (t) => {
        registeredTools = t.map((tool) => tool.name)
      },
      onError: (e) => seenErrors.push(e),
    })
    cleanups.push(() => handle.dispose())

    // Wait for async connect() microtask to attach listener & iframe
    await Promise.resolve()
    await Promise.resolve()
    expect(statuses).toEqual(["loading"])
    expect(env.fakeIframe.src).toContain(`embed=1`)
    expect(env.fakeIframe.src).toContain(`workspaceId=ws-embed`)

    // Studio sends ready with full capabilities
    const sid = "embed-sess-1"
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      type: "ready",
      payload: {
        sessionId: sid,
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          open: true,
          view: true,
          operate: true,
          focusComment: true,
          closeCheck: true,
          readOnly: false,
        },
      },
    })

    // Host automatically sent initial "open" command
    expect(env.posted).toHaveLength(1)
    expect(env.posted[0]!.data.type).toBe("open")
    expect(env.posted[0]!.targetOrigin).toBe(STUDIO_ORIGIN)

    // Untrusted origin / wrong source window MUST be ignored
    env.dispatchFromStudio(
      {
        protocol: PROTOCOL,
        protocolVersion: PROTOCOL_VERSION,
        sessionId: sid,
        type: "dirtyChanged",
        payload: { dirty: true },
      },
      "http://127.0.0.1:49999",
    )
    env.dispatchFromOtherWindow({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      type: "dirtyChanged",
      payload: { dirty: true },
    })
    expect(handle.dirty).toBe(false)

    // Studio renders first frame -> host transitions to ready & registers all 3 agent tools
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      type: "frameShown",
      payload: {
        projectId: "proj-alpha",
        volumeRef: { id: "vol-1", revision: 1 },
        segmentationRef: { id: "seg-1", revision: 1 },
        plane: "axial",
        sliceIndex: 12,
        widthPx: 512,
        heightPx: 512,
      },
    })
    expect(statuses).toEqual(["loading", "ready"])
    expect(registeredTools).toEqual(["medical_view", "medical_display", "medical_compute"])

    // 1. view()
    const viewPromise = handle.view(24)
    const viewReq = env.posted.at(-1)!
    expect(viewReq.data.type).toBe("view")
    expect(viewReq.data.payload).toEqual({ sliceIndex: 24 })
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: viewReq.data.requestId,
      type: "viewState",
      payload: { sliceIndex: 24, sliceCount: 64 },
    })
    await expect(viewPromise).resolves.toEqual({ sliceIndex: 24, sliceCount: 64 })

    // 2. operate()
    const opPromise = handle.operate("volume")
    const opReq = env.posted.at(-1)!
    expect(opReq.data.type).toBe("operate")
    expect(opReq.data.payload).toEqual({ action: "volume" })
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: opReq.data.requestId,
      type: "operationResult",
      payload: { voxelCount: 1200, volumeMl: 2.4 },
    })
    await expect(opPromise).resolves.toEqual({ voxelCount: 1200, volumeMl: 2.4 })

    // 3. focusComment()
    const focusPromise = handle.focusComment("cmt-liver-margin")
    const focusReq = env.posted.at(-1)!
    expect(focusReq.data.type).toBe("focusComment")
    expect(focusReq.data.payload).toEqual({
      projectId: "proj-alpha",
      commentId: "cmt-liver-margin",
    })
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: focusReq.data.requestId,
      type: "commentFocused",
      payload: {
        projectId: "proj-alpha",
        commentId: "cmt-liver-margin",
        targetPlane: "axial",
        targetSlice: 32,
        targetVoxel: [124, 167, 87],
      },
    })
    await expect(focusPromise).resolves.toEqual({
      projectId: "proj-alpha",
      commentId: "cmt-liver-margin",
      targetPlane: "axial",
      targetSlice: 32,
      targetVoxel: [124, 167, 87],
    })

    // 4. open() (switch study after ready)
    const switchPromise = handle.open({
      projectId: "proj-beta",
      volumeRef: "vol-2@1",
      segmentationRef: "seg-2@1",
    })
    const openReq = env.posted.at(-1)!
    expect(openReq.data.type).toBe("open")
    expect(openReq.data.payload.projectId).toBe("proj-beta")
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: openReq.data.requestId,
      type: "frameShown",
      payload: {
        projectId: "proj-beta",
        volumeRef: { id: "vol-2", revision: 1 },
        segmentationRef: { id: "seg-2", revision: 1 },
        plane: "axial",
        sliceIndex: 10,
        widthPx: 256,
        heightPx: 256,
      },
    })
    await expect(switchPromise).resolves.toMatchObject({
      projectId: "proj-beta",
      sliceIndex: 10,
    })

    // 5. Structured error propagation + activeProject updated to proj-beta after open()
    const errPromise = handle.focusComment("cmt-missing")
    const errReq = env.posted.at(-1)!
    expect(errReq.data.payload).toEqual({
      projectId: "proj-beta",
      commentId: "cmt-missing",
    })
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: errReq.data.requestId,
      type: "error",
      payload: {
        code: "RESOURCE_NOT_FOUND",
        message: 'Comment "cmt-missing" does not exist in project "proj-beta".',
        retryable: false,
        commandType: "focusComment",
      },
    })
    await expect(errPromise).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof StudioEmbedError &&
        err.code === "RESOURCE_NOT_FOUND" &&
        err.commandType === "focusComment" &&
        err.retryable === false &&
        err.message.includes("cmt-missing")
      )
    })
    expect(seenErrors).toHaveLength(1)
    expect(seenErrors[0]!.code).toBe("RESOURCE_NOT_FOUND")

    // 6. closeCheck()
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      type: "dirtyChanged",
      payload: { dirty: true },
    })
    expect(handle.dirty).toBe(true)
    expect(dirtyStates).toEqual([true])

    const closePromise = handle.closeCheck({ teardown: false })
    const closeReq = env.posted.at(-1)!
    expect(closeReq.data.type).toBe("closeCheck")
    expect(closeReq.data.payload).toEqual({ teardown: false })
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: closeReq.data.requestId,
      type: "closeCheckResult",
      payload: {
        canCloseImmediately: false,
        projectId: "proj-beta",
        dirty: true,
        pendingStrokeCount: 2,
        activeDraftId: "draft-1",
        commitLifecycle: "committing",
      },
    })
    await expect(closePromise).resolves.toMatchObject({
      canCloseImmediately: false,
      dirty: true,
      pendingStrokeCount: 2,
    })

    // 7. dispose() tears down iframe & clears tools
    handle.dispose()
    expect(env.isRemoved()).toBe(true)
    expect(registeredTools).toEqual([])
  })

  it("gates unsupported commands with structured UNSUPPORTED_COMMAND errors", async () => {
    const env = createMockBrowserEnv()
    cleanups.push(() => env.restore())

    const handle = mountStudio(env.container, {
      connect: async () => ({
        origin: STUDIO_ORIGIN,
        workspaceId: "ws-min",
        projectId: "proj-min",
        sessionToken: "tok-min",
      }),
    })
    cleanups.push(() => handle.dispose())
    await Promise.resolve()
    await Promise.resolve()

    const sid = "embed-sess-min"
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      type: "ready",
      payload: {
        capabilities: { open: true, view: true, operate: false, focusComment: false, closeCheck: false },
      },
    })
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      type: "frameShown",
      payload: { projectId: "proj-min", sliceIndex: 0 },
    })

    await expect(handle.operate("volume")).rejects.toSatisfy(
      (e: unknown) => e instanceof StudioEmbedError && e.code === "UNSUPPORTED_COMMAND" && e.commandType === "operate",
    )
    await expect(handle.focusComment("cmt-1")).rejects.toSatisfy(
      (e: unknown) => e instanceof StudioEmbedError && e.code === "UNSUPPORTED_COMMAND" && e.commandType === "focusComment",
    )
    await expect(handle.closeCheck()).rejects.toSatisfy(
      (e: unknown) => e instanceof StudioEmbedError && e.code === "UNSUPPORTED_COMMAND" && e.commandType === "closeCheck",
    )
  })

  it("supports empty-workspace shell boot, blocks readOnly downgrade, supersedes overlapping open(), and ignores outgoing-study frames", async () => {
    const env = createMockBrowserEnv()
    cleanups.push(() => env.restore())

    const statuses: string[] = []
    const handle = mountStudio(env.container, {
      connect: async () => ({
        origin: STUDIO_ORIGIN,
        workspaceId: "ws-empty",
        projectId: "research",
        sessionToken: "tok-ro",
      }),
      readOnly: true,
      onStatus: (s) => statuses.push(s),
    })
    cleanups.push(() => handle.dispose())
    await Promise.resolve()
    await Promise.resolve()

    const sid = "embed-sess-ro"
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      type: "ready",
      payload: {
        capabilities: { open: true, view: true, operate: true, focusComment: true, closeCheck: true, readOnly: true },
      },
    })

    // Initial open on empty workspace has no volumeRef and readOnly: true
    const initOpen = env.posted.at(-1)!
    expect(initOpen.data.type).toBe("open")
    expect(initOpen.data.payload.readOnly).toBe(true)
    expect(initOpen.data.payload.volumeRef).toBeUndefined()

    // Studio emits workspace-shell frameShown with volumeRef: null -> transitions cleanly to ready
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: initOpen.data.requestId,
      type: "frameShown",
      payload: {
        mode: "workspace-shell",
        projectId: "research",
        volumeRef: null,
        segmentationRef: null,
      },
    })
    expect(statuses).toEqual(["loading", "ready"])

    // Attempting to downgrade readOnly: true -> false MUST fail closed with PERMISSION_DENIED
    await expect(
      handle.open({ projectId: "proj-a", volumeRef: "vol-a@1", readOnly: false }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof StudioEmbedError && e.code === "PERMISSION_DENIED" && e.commandType === "open",
    )

    // Overlapping open(): second call supersedes first call deterministically with SUPERSEDED
    const openFirst = handle.open({ projectId: "proj-a", volumeRef: "vol-a@1" })
    const openSecond = handle.open({ projectId: "proj-b", volumeRef: "vol-b@1" })
    await expect(openFirst).rejects.toSatisfy(
      (e: unknown) => e instanceof StudioEmbedError && e.code === "SUPERSEDED" && e.commandType === "open",
    )

    // Outgoing-study frame from proj-a (no matching requestId / wrong projectId) MUST NOT resolve openSecond
    let secondResolved = false
    void openSecond.then(() => {
      secondResolved = true
    })
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      type: "frameShown",
      payload: {
        mode: "study",
        projectId: "proj-a",
        volumeRef: { id: "vol-a", revision: 1 },
        sliceIndex: 3,
      },
    })
    await Promise.resolve()
    expect(secondResolved).toBe(false)

    // Matching frame for proj-b resolves openSecond and forces readOnly: true on payload
    const openSecondReq = env.posted.at(-1)!
    expect(openSecondReq.data.payload.readOnly).toBe(true)
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: openSecondReq.data.requestId,
      type: "frameShown",
      payload: {
        mode: "study",
        projectId: "proj-b",
        volumeRef: { id: "vol-b", revision: 1 },
        sliceIndex: 7,
      },
    })
    await expect(openSecond).resolves.toMatchObject({
      mode: "study",
      projectId: "proj-b",
      volumeRef: { id: "vol-b", revision: 1 },
      sliceIndex: 7,
    })

    // Subsequent focusComment targets updated activeProject ("proj-b")
    const fcPromise = handle.focusComment("cmt-b")
    const fcReq = env.posted.at(-1)!
    expect(fcReq.data.payload).toEqual({ projectId: "proj-b", commentId: "cmt-b" })
    env.dispatchFromStudio({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      sessionId: sid,
      requestId: fcReq.data.requestId,
      type: "commentFocused",
      payload: { projectId: "proj-b", commentId: "cmt-b" },
    })
    await expect(fcPromise).resolves.toMatchObject({ projectId: "proj-b", commentId: "cmt-b" })
  })
})

describe("host react files prop stability", () => {
  it("computes stable keys for fresh File[] arrays with identical files and changes when file metadata changes", () => {
    const f1a = new File(["ct-bytes-1"], "slice_001.dcm", {
      type: "application/dicom",
      lastModified: 1_700_000_000_000,
    })
    const f2a = new File(["ct-bytes-22"], "slice_002.dcm", {
      type: "application/dicom",
      lastModified: 1_700_000_000_001,
    })
    const f1b = new File(["ct-bytes-1"], "slice_001.dcm", {
      type: "application/dicom",
      lastModified: 1_700_000_000_000,
    })
    const f2b = new File(["ct-bytes-22"], "slice_002.dcm", {
      type: "application/dicom",
      lastModified: 1_700_000_000_001,
    })
    const f2Modified = new File(["ct-bytes-22-changed"], "slice_002.dcm", {
      type: "application/dicom",
      lastModified: 1_700_000_000_001,
    })

    expect(computeFilesKey(undefined)).toBe("")
    expect(computeFilesKey([])).toBe("")
    expect(computeFilesKey([f1a, f2a])).toBe(computeFilesKey([f1b, f2b]))
    expect(computeFilesKey([f1a, f2a])).not.toBe(computeFilesKey([f2a, f1a]))
    expect(computeFilesKey([f1a, f2a])).not.toBe(computeFilesKey([f1a, f2Modified]))
  })

  it("does not tear down and remount the iframe when MedicalSpatial re-renders with a fresh File[] holding identical files", async () => {
    vi.resetModules()

    const mountCalls: unknown[] = []
    const disposeSpy = vi.fn()
    vi.doMock("../src/viewer.js", () => ({
      mountStudio: (container: unknown, options: unknown) => {
        mountCalls.push({ container, options })
        return { dispose: disposeSpy }
      },
    }))

    // Minimal deterministic React hook runner to test MedicalSpatial's exact useEffect deps
    let refs: Array<{ current: unknown }> = []
    let refCursor = 0
    let lastDeps: unknown[] | undefined
    let activeCleanup: (() => void) | undefined
    const fakeContainer = { tagName: "DIV" }

    vi.doMock("react", () => ({
      createElement: (type: unknown, props: Record<string, unknown>) => {
        const refObj = props.ref as { current: unknown } | undefined
        if (refObj && !refObj.current) refObj.current = fakeContainer
        return { type, props }
      },
      useRef: (initial: unknown) => {
        const idx = refCursor++
        if (!refs[idx]) refs[idx] = { current: initial }
        return refs[idx]
      },
      useLayoutEffect: (fn: () => void) => {
        fn()
      },
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const changed =
          !lastDeps ||
          !deps ||
          lastDeps.length !== deps.length ||
          deps.some((d, i) => !Object.is(d, lastDeps![i]))
        if (changed) {
          activeCleanup?.()
          lastDeps = deps
          const ret = fn()
          activeCleanup = typeof ret === "function" ? ret : undefined
        }
      },
    }))

    try {
      const { MedicalSpatial } = await import("../src/react.js")
      const connect = async () => ({
        origin: STUDIO_ORIGIN,
        workspaceId: "ws-r",
        projectId: "proj-r",
        sessionToken: "tok-r",
      })
      const makeFile = (name: string, content: string, ts: number) =>
        new File([content], name, { type: "application/dicom", lastModified: ts })

      const render = (files: File[]) => {
        refCursor = 0
        MedicalSpatial({ connect, files, readOnly: false, permissions: ["read", "navigate"] })
      }

      // Render 1: initial mount
      render([makeFile("a.dcm", "1234", 1000)])
      expect(mountCalls).toHaveLength(1)
      expect(disposeSpy).toHaveBeenCalledTimes(0)

      // Render 2: parent passes a BRAND-NEW array & File instance with identical metadata -> NO remount!
      render([makeFile("a.dcm", "1234", 1000)])
      expect(mountCalls).toHaveLength(1)
      expect(disposeSpy).toHaveBeenCalledTimes(0)

      // Render 3: genuinely different file -> disposes old mount and mounts once more
      render([makeFile("b.dcm", "56789", 2000)])
      expect(disposeSpy).toHaveBeenCalledTimes(1)
      expect(mountCalls).toHaveLength(2)
    } finally {
      activeCleanup?.()
      vi.doUnmock("../src/viewer.js")
      vi.doUnmock("react")
      vi.resetModules()
    }
  })
})

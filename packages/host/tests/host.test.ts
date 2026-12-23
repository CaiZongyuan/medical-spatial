import { describe, expect, it, vi } from "vitest"
import { createMedicalTools } from "../src/agent.js"
import { createStudioRuntime } from "../src/runtime.js"
import { validateSession } from "../src/session.js"

describe("host adapter", () => {
  it("projects only slice numbers, with one-based tool arguments", async () => {
    const view = vi.fn(async () => ({ sliceIndex: 3, sliceCount: 5, private: "ignored" }))
    expect(createMedicalTools({ view }, [])).toEqual([])
    const [reader] = createMedicalTools({ view }, ["read"])
    await expect(reader.execute({ slice: 1 })).rejects.toThrow()
    const [tool] = createMedicalTools({ view }, ["read", "navigate"])
    for (const args of [{ slice: 0 }, { slice: 1.5 }, { slice: "2" }, { projectId: "other" }]) {
      await expect(tool.execute(args)).rejects.toThrow()
    }
    expect(view).not.toHaveBeenCalled()
    expect(await tool.execute({ slice: 4 })).toEqual({ output: { slice: 4, sliceCount: 5 } })
    expect(view).toHaveBeenCalledWith(3)
  })

  it("restricts display and computation to separate capabilities and returns numeric summaries", async () => {
    const operate = vi.fn(async () => ({ voxelCount: 7, volumeMl: 0.014, extra: 1 }))
    const viewer = { view: vi.fn(), operate }
    const tools = createMedicalTools(viewer, ["read", "navigate"])
    expect(tools.map(t => t.name)).toEqual(["medical_view", "medical_display"])
    await expect(tools[1].execute({ action: "volume" })).rejects.toThrow()
    const compute = createMedicalTools(viewer, ["read", "compute"])[1]
    await expect(compute.execute({ action: "volume", file: "extra" })).rejects.toThrow()
    expect(operate).not.toHaveBeenCalled()
    expect(await compute.execute({ action: "volume" })).toEqual({ output: { voxelCount: 7, volumeMl: 0.014 } })
    await expect(compute.execute({ action: "reconstruct" })).rejects.toThrow()
  })

  it("rejects unexpected origins and does not forward unrelated session properties", () => {
    const info = { workspaceId: "w", projectId: "p", sessionToken: "demo", volumeRef: "v@1", segmentationRef: "s@1" }
    for (const origin of ["http://127.0.0.1:42/", "http://example.com:81", "http://127.0.0.1:0"]) {
      expect(() => validateSession({ ...info, origin })).toThrow()
    }
    const origin = "http://127.0.0.1:43222"
    expect(validateSession({ ...info, origin, extra: true })).toEqual({ ...info, origin })
  })

  it("rejects new launches after shutdown", async () => {
    const runtime = createStudioRuntime({ root: process.cwd() })
    await runtime.shutdown()
    await expect(runtime.open({ workspaceDir: "demo", parentOrigin: "http://127.0.0.1:43100" })).rejects.toThrow()
  })
})

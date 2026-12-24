import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMedicalTools } from "../src/agent.js"
import { createStudioRuntime } from "../src/runtime.js"
import { validateSession } from "../src/session.js"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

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

  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("rejects new launches after shutdown", async () => {
    const runtime = createStudioRuntime({ root: process.cwd() })
    await runtime.shutdown()
    await expect(runtime.open({ workspaceDir: "demo", parentOrigin: "http://127.0.0.1:43100" })).rejects.toThrow()
  })

  it(
    "mints a strictly read-only Core credential when readOnly: true so direct Core writes fail closed with HTTP 403",
    async () => {
      const wsDir = mkdtempSync(join(tmpdir(), "ms-host-ro-ws-"))
      cleanups.push(() => rmSync(wsDir, { recursive: true, force: true }))

      const runtime = createStudioRuntime({ root: REPO_ROOT, projectId: "host-ro-test" })
      cleanups.push(() => runtime.shutdown())

      const parentOrigin = "http://127.0.0.1:43201"
      const session = await runtime.acquire({
        workspaceDir: wsDir,
        parentOrigin,
        readOnly: true,
      })

      // Re-opening the same workspace with a different readOnly mode must fail closed
      await expect(
        runtime.open({ workspaceDir: wsDir, parentOrigin, readOnly: false }),
      ).rejects.toThrow(/already bound/i)

      const authHeaders = {
        Origin: session.origin,
        "X-MS-Session": session.sessionToken,
        "Content-Type": "application/json",
      }
      const [volId, volRev] = session.volumeRef.split("@")
      const [segId, segRevRaw] = session.segmentationRef.split("@")

      // Positive read check proves the browser session credential is valid and authenticated
      const readResp = await fetch(
        `${session.origin}/v1/artifacts/${encodeURIComponent(volId!)}/revisions/${encodeURIComponent(volRev!)}?workspaceId=${encodeURIComponent(session.workspaceId)}&projectId=${encodeURIComponent(session.projectId)}`,
        {
          method: "GET",
          headers: {
            Origin: session.origin,
            "X-MS-Session": session.sessionToken,
          },
        },
      )
      expect(readResp.status).toBe(200)

      // Direct Core writes MUST fail closed with HTTP 403 PERMISSION_DENIED
      const projectCreateResp = await fetch(
        `${session.origin}/v1/workspaces/${encodeURIComponent(session.workspaceId)}/projects`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            projectId: "ro-denied-proj",
            name: "Should Be Rejected",
          }),
        },
      )
      expect(projectCreateResp.status).toBe(403)
      const projectCreateBody = (await projectCreateResp.json()) as {
        error: { code: string }
      }
      expect(projectCreateBody.error.code).toBe("PERMISSION_DENIED")

      const draftCreateResp = await fetch(`${session.origin}/v1/operations/draft.create`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          workspaceId: session.workspaceId,
          projectId: session.projectId,
          idempotencyKey: "k-ro-draft-create",
          input: {
            base: { id: segId, revision: Number(segRevRaw) },
          },
        }),
      })
      expect(draftCreateResp.status).toBe(403)
      const draftCreateBody = (await draftCreateResp.json()) as {
        error: { code: string }
      }
      expect(draftCreateBody.error.code).toBe("PERMISSION_DENIED")

      const reviewApproveResp = await fetch(
        `${session.origin}/v1/operations/review.approve`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            workspaceId: session.workspaceId,
            projectId: session.projectId,
            idempotencyKey: "k-ro-review-approve",
            input: {
              reviewId: "rev-nonexistent",
              comment: "Should fail closed",
            },
          }),
        },
      )
      expect(reviewApproveResp.status).toBe(403)
      const reviewApproveBody = (await reviewApproveResp.json()) as {
        error: { code: string }
      }
      expect(reviewApproveBody.error.code).toBe("PERMISSION_DENIED")

      const uploadResp = await fetch(`${session.origin}/v1/uploads`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          workspaceId: session.workspaceId,
          projectId: session.projectId,
        }),
      })
      expect(uploadResp.status).toBe(403)
      const uploadBody = (await uploadResp.json()) as {
        error: { code: string }
      }
      expect(uploadBody.error.code).toBe("PERMISSION_DENIED")

      runtime.release(wsDir, session.leaseId)
      await runtime.close(wsDir)

      // Default (readOnly: false) still grants write access on the same workspace
      const rwSession = await runtime.open({ workspaceDir: wsDir, parentOrigin })
      const rwDraftResp = await fetch(`${rwSession.origin}/v1/operations/draft.create`, {
        method: "POST",
        headers: {
          Origin: rwSession.origin,
          "X-MS-Session": rwSession.sessionToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: rwSession.workspaceId,
          projectId: rwSession.projectId,
          idempotencyKey: "k-rw-draft-create",
          input: {
            base: { id: segId, revision: Number(segRevRaw) },
          },
        }),
      })
      expect(rwDraftResp.status).toBe(200)
    },
    60_000,
  )
})

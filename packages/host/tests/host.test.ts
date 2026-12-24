import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMedicalTools } from "../src/agent.js"
import { createStudioRuntime } from "../src/runtime.js"
import { sanitizeWorkerErrorMessage } from "../src/runtime-worker.js"
import { validateSession } from "../src/session.js"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const SERVER_ENTRY = join(REPO_ROOT, "apps", "server", "dist", "service-manager.js")
const STUDIO_WEB_DIR = join(REPO_ROOT, "apps", "studio", "dist")
const ENGINE_PYTHON =
  process.platform === "win32"
    ? join(REPO_ROOT, "engine", "spatial", ".venv", "Scripts", "python.exe")
    : join(REPO_ROOT, "engine", "spatial", ".venv", "bin", "python")

function makeSmallNiftiPair() {
  const width = 8
  const depth = 4
  const voxels = width * width * depth
  const ct = Buffer.alloc(voxels * 2)
  const mask = Buffer.alloc(voxels)
  for (let i = 0; i < voxels; i += 1) {
    ct.writeInt16LE(50, i * 2)
    mask[i] = i % 7 === 0 ? 1 : 0
  }
  const wrap = (data: Buffer, datatype: number, bits: number) => {
    const header = Buffer.alloc(352)
    header.writeInt32LE(348)
    ;[3, width, width, depth, 1, 1, 1, 1].forEach((v, idx) =>
      header.writeInt16LE(v, 40 + 2 * idx),
    )
    header.writeInt16LE(datatype, 70)
    header.writeInt16LE(bits, 72)
    ;[1, 1, 1, 2].forEach((v, idx) => header.writeFloatLE(v, 76 + 4 * idx))
    header.writeFloatLE(352, 108)
    header.writeFloatLE(1, 112)
    header[123] = 2
    header.writeInt16LE(1, 254)
    header.writeFloatLE(-1, 280)
    header.writeFloatLE(-1, 300)
    header.writeFloatLE(2, 320)
    header.write("n+1", 344)
    return Buffer.concat([header, data])
  }
  return {
    volume: wrap(ct, 4, 16),
    mask: wrap(mask, 2, 8),
  }
}

async function waitUntilServerStops(origin: string, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fetch(`${origin}/`, { signal: AbortSignal.timeout(1_500) })
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        continue
      }
      return true
    }
    await new Promise((r) => setTimeout(r, 80))
  }
  return false
}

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
    expect(tools.map((t) => t.name)).toEqual(["medical_view", "medical_display"])
    await expect(tools[1].execute({ action: "volume" })).rejects.toThrow()
    const compute = createMedicalTools(viewer, ["read", "compute"])[1]
    await expect(compute.execute({ action: "volume", file: "extra" })).rejects.toThrow()
    expect(operate).not.toHaveBeenCalled()
    expect(await compute.execute({ action: "volume" })).toEqual({
      output: { voxelCount: 7, volumeMl: 0.014 },
    })
    await expect(compute.execute({ action: "reconstruct" })).rejects.toThrow()
  })

  it("rejects unexpected origins and does not forward unrelated session properties", () => {
    const info = {
      workspaceId: "w",
      projectId: "p",
      sessionToken: "demo",
      volumeRef: "v@1",
      segmentationRef: "s@1",
    }
    for (const origin of ["http://127.0.0.1:42/", "http://example.com:81", "http://127.0.0.1:0"]) {
      expect(() => validateSession({ ...info, origin })).toThrow()
    }
    const origin = "http://127.0.0.1:43222"
    expect(validateSession({ ...info, origin, extra: true })).toEqual({ ...info, origin })

    // Empty-workspace session without volumeRef/segmentationRef is valid and strips extra fields
    expect(
      validateSession({
        origin,
        workspaceId: "w",
        projectId: "p",
        sessionToken: "demo",
        extra: "strip-me",
      }),
    ).toEqual({
      origin,
      workspaceId: "w",
      projectId: "p",
      sessionToken: "demo",
    })
    expect(() =>
      validateSession({
        origin,
        workspaceId: "w",
        projectId: "p",
        sessionToken: "demo",
        volumeRef: "",
      }),
    ).toThrow()
  })

  it("validates runtime configuration options strictly and sanitizes worker errors against path and token leaks", () => {
    expect(() => createStudioRuntime({})).toThrow(/Invalid Studio runtime configuration/i)
    expect(() =>
      createStudioRuntime({ serverEntry: SERVER_ENTRY, workerArgs: ["-m", "x"] }),
    ).toThrow(/workerArgs/i)
    expect(() =>
      createStudioRuntime({ serverEntry: SERVER_ENTRY, leaseTtlMs: 10 }),
    ).toThrow(/Invalid Studio runtime configuration/i)
    expect(() =>
      createStudioRuntime({ serverEntry: SERVER_ENTRY, maxLifetimeMs: 10 }),
    ).toThrow(/Invalid Studio runtime configuration/i)

    // Path & token redaction parity with packages/contracts/src/paths.ts
    const leakedSamples = [
      "ENOENT: no such file C:\\Users\\alice\\ws\\core.sqlite",
      "Failed reading \\\\fileserver\\share\\study.dcm",
      "Import failed at file:///D:/Projects/secret/app.js",
      "Permission denied: /tmp/ms-ws/core.sqlite",
      "Permission denied: /var/lib/medical/db",
      "Permission denied: /Users/bob/Documents/scan.nii",
      "Permission denied: /home/bob/data/scan.nii",
      "Auth failed for Bearer eyJhbGciOiJIUzI1NiJ9.secret",
      "Token rejected: ms_browser_abc123456789",
    ]
    for (const sample of leakedSamples) {
      expect(sanitizeWorkerErrorMessage(new Error(sample), "Safe fallback")).toBe("Safe fallback")
    }
    expect(sanitizeWorkerErrorMessage(new Error("Studio web bundle not found"), "Safe fallback")).toBe(
      "Studio web bundle not found",
    )
  })

  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("rejects new launches after shutdown", async () => {
    const runtime = createStudioRuntime({ serverEntry: SERVER_ENTRY })
    await runtime.shutdown()
    await expect(
      runtime.open({ workspaceDir: "demo", parentOrigin: "http://127.0.0.1:43100", headless: true }),
    ).rejects.toThrow()
  })

  it(
    "launches strictly from explicit serverEntry/webDir/workerCommand without root, creates zero silent phantom data by default, and enforces lease TTL heartbeats",
    async () => {
      const parentOrigin = "http://127.0.0.1:43211"
      const emptyWsDir = mkdtempSync(join(tmpdir(), "ms-host-explicit-empty-"))
      cleanups.push(() => rmSync(emptyWsDir, { recursive: true, force: true }))

      const runtime = createStudioRuntime({
        serverEntry: SERVER_ENTRY,
        webDir: STUDIO_WEB_DIR,
        ...(existsSync(ENGINE_PYTHON)
          ? {
              workerCommand: ENGINE_PYTHON,
              workerArgs: ["-m", "medical_spatial_engine.worker"],
            }
          : {}),
        projectId: "clinmesh-research", // must NOT trigger any legacy magic phantom seeding
        leaseTtlMs: 1_500,
        idleGraceMs: 80,
      })
      cleanups.push(() => runtime.shutdown())

      const lease = await runtime.acquire({
        workspaceDir: emptyWsDir,
        parentOrigin,
        readOnly: false,
        headless: !existsSync(join(STUDIO_WEB_DIR, "index.html")),
      })

      expect(lease.projectId).toBe("clinmesh-research")
      expect(lease.volumeRef).toBeUndefined()
      expect(lease.segmentationRef).toBeUndefined()
      expect(typeof lease.leaseId).toBe("string")
      expect(lease.leaseId.length).toBeGreaterThan(0)

      // Verify zero projects were silently fabricated
      const listResp = await fetch(`${lease.origin}/v1/operations/project.list`, {
        method: "POST",
        headers: {
          Origin: lease.origin,
          "X-MS-Session": lease.sessionToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ workspaceId: lease.workspaceId, input: { limit: 10 } }),
      })
      expect(listResp.status).toBe(200)
      const listBody = (await listResp.json()) as { data: { totalCount: number } }
      expect(listBody.data.totalCount).toBe(0)

      // When Studio bundle is built, verify Studio index.html is served from explicit webDir
      if (existsSync(join(STUDIO_WEB_DIR, "index.html"))) {
        const htmlResp = await fetch(`${lease.origin}/`)
        expect(htmlResp.status).toBe(200)
        const htmlText = await htmlResp.text()
        expect(htmlText).toContain("<!doctype html>")
      }

      // Renew lease before TTL expires so worker stays alive past initial 1500ms TTL
      await new Promise((r) => setTimeout(r, 700))
      expect(runtime.renewLease(emptyWsDir, lease.leaseId)).toBe(true)
      await new Promise((r) => setTimeout(r, 950))
      // Now ~1650ms past acquire (> initial 1500ms TTL) and ~550ms before renewed deadline
      const stillAliveResp = await fetch(`${lease.origin}/v1/operations/project.list`, {
        method: "POST",
        headers: {
          Origin: lease.origin,
          "X-MS-Session": lease.sessionToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ workspaceId: lease.workspaceId, input: { limit: 1 } }),
      })
      expect(stillAliveResp.status).toBe(200)

      // Stop renewing -> lease expires after remaining TTL + 80ms idle grace and reaps worker automatically
      const stopped = await waitUntilServerStops(lease.origin, 6_000)
      expect(stopped).toBe(true)
      expect(runtime.renewLease(emptyWsDir, lease.leaseId)).toBe(false)
    },
    60_000,
  )

  it(
    "rejects directory serverEntry cleanly and extends worker maxLifetimeMs when renewLease is called",
    async () => {
      const parentOrigin = "http://127.0.0.1:43212"
      const tmpDir = mkdtempSync(join(tmpdir(), "ms-host-lifetime-"))
      cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }))

      // 1. Passing a directory instead of a file as serverEntry must fail closed without leaking paths
      const badRuntime = createStudioRuntime({ serverEntry: tmpDir })
      cleanups.push(() => badRuntime.shutdown())
      await expect(
        badRuntime.open({ workspaceDir: tmpDir, parentOrigin, headless: true }),
      ).rejects.toThrow(/Core server entry file was not found/i)

      // 2. renewLease extends worker maxLifetimeMs past initial maxLifetimeMs
      const runtime = createStudioRuntime({
        serverEntry: SERVER_ENTRY,
        ...(existsSync(ENGINE_PYTHON)
          ? { workerCommand: ENGINE_PYTHON, workerArgs: ["-m", "medical_spatial_engine.worker"] }
          : {}),
        leaseTtlMs: 2_000,
        maxLifetimeMs: 2_200,
        idleGraceMs: 80,
      })
      cleanups.push(() => runtime.shutdown())

      const lease = await runtime.acquire({
        workspaceDir: tmpDir,
        parentOrigin,
        headless: true,
      })

      // Renew at 1.2s -> resets maxLifetimeMs deadline to ~3.4s from start
      await new Promise((r) => setTimeout(r, 1_200))
      expect(runtime.renewLease(tmpDir, lease.leaseId)).toBe(true)

      // At ~2.5s from start (> initial 2.2s maxLifetimeMs), worker MUST still be alive!
      await new Promise((r) => setTimeout(r, 1_300))
      const resp = await fetch(`${lease.origin}/v1/operations/project.list`, {
        method: "POST",
        headers: {
          Origin: lease.origin,
          "X-MS-Session": lease.sessionToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ workspaceId: lease.workspaceId, input: { limit: 1 } }),
      })
      expect(resp.status).toBe(200)

      // Stop renewing -> expires cleanly
      expect(await waitUntilServerStops(lease.origin, 6_000)).toBe(true)
    },
    60_000,
  )

  it(
    "fails closed without writing to disk on an empty workspace when readOnly: true, and enforces Core HTTP 403 on populated seeded and custom-named studies",
    async () => {
      const parentOrigin = "http://127.0.0.1:43201"

      // 1. Genuinely empty workspace with readOnly: true MUST fail closed with ZERO disk writes
      const emptyDir = mkdtempSync(join(tmpdir(), "ms-host-ro-empty-"))
      cleanups.push(() => rmSync(emptyDir, { recursive: true, force: true }))
      const emptyRuntime = createStudioRuntime({ root: REPO_ROOT, projectId: "host-ro-empty" })
      cleanups.push(() => emptyRuntime.shutdown())
      await expect(
        emptyRuntime.open({
          workspaceDir: emptyDir,
          parentOrigin,
          readOnly: true,
          headless: true,
        }),
      ).rejects.toThrow()
      expect(readdirSync(emptyDir)).toEqual([])

      // readOnly: true + explicit seedFixture MUST reject immediately with ZERO disk writes
      await expect(
        emptyRuntime.open({
          workspaceDir: emptyDir,
          parentOrigin,
          readOnly: true,
          headless: true,
          seedFixture: "synthetic-phantom",
        }),
      ).rejects.toThrow(/read-only/i)
      expect(readdirSync(emptyDir)).toEqual([])

      // 2. Populated workspace: seed explicitly via seedFixture: "synthetic-phantom", then reopen readOnly: true
      const wsDir = mkdtempSync(join(tmpdir(), "ms-host-ro-ws-"))
      cleanups.push(() => rmSync(wsDir, { recursive: true, force: true }))

      const runtime = createStudioRuntime({ root: REPO_ROOT, projectId: "host-ro-test" })
      cleanups.push(() => runtime.shutdown())

      // Default (headless: false) must NOT silently omit webDir when Studio bundle is absent
      if (!existsSync(join(REPO_ROOT, "apps/studio/dist/index.html"))) {
        await expect(
          runtime.open({ workspaceDir: wsDir, parentOrigin }),
        ).rejects.toThrow()
      }

      // Populate study in read-write mode (headless: true, explicit seedFixture), and verify write access works
      const rwSession = await runtime.open({
        workspaceDir: wsDir,
        parentOrigin,
        readOnly: false,
        headless: true,
        seedFixture: "synthetic-phantom",
      })
      expect(rwSession.volumeRef).toBe("phantom-ct@1")
      expect(rwSession.segmentationRef).toBe("phantom-masks@1")
      const [segId, segRevRaw] = rwSession.segmentationRef!.split("@")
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
      await runtime.close(wsDir)

      // Reopen populated workspace in strictly readOnly: true mode (ZERO write credentials minted)
      const session = await runtime.acquire({
        workspaceDir: wsDir,
        parentOrigin,
        readOnly: true,
        headless: true,
      })

      // Re-opening OR acquiring the same workspace with a different readOnly mode must fail closed
      await expect(
        runtime.open({ workspaceDir: wsDir, parentOrigin, readOnly: false, headless: true }),
      ).rejects.toThrow(/already bound/i)
      await expect(
        runtime.acquire({ workspaceDir: wsDir, parentOrigin, readOnly: false, headless: true }),
      ).rejects.toThrow(/already bound/i)

      const authHeaders = {
        Origin: session.origin,
        "X-MS-Session": session.sessionToken,
        "Content-Type": "application/json",
      }
      const [volId, volRev] = session.volumeRef!.split("@")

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
      const writeChecks: Array<{ label: string; url: string; body: Record<string, unknown> }> = [
        {
          label: "project.create",
          url: `${session.origin}/v1/workspaces/${encodeURIComponent(session.workspaceId)}/projects`,
          body: { projectId: "ro-denied-proj", name: "Should Be Rejected" },
        },
        {
          label: "draft.create",
          url: `${session.origin}/v1/operations/draft.create`,
          body: {
            workspaceId: session.workspaceId,
            projectId: session.projectId,
            idempotencyKey: "k-ro-draft-create",
            input: { base: { id: segId, revision: Number(segRevRaw) } },
          },
        },
        {
          label: "review.approve",
          url: `${session.origin}/v1/operations/review.approve`,
          body: {
            workspaceId: session.workspaceId,
            projectId: session.projectId,
            idempotencyKey: "k-ro-review-approve",
            input: { reviewId: "rev-nonexistent", comment: "Should fail closed" },
          },
        },
        {
          label: "uploads.createSession",
          url: `${session.origin}/v1/uploads`,
          body: { workspaceId: session.workspaceId, projectId: session.projectId },
        },
      ]
      for (const check of writeChecks) {
        const resp = await fetch(check.url, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify(check.body),
        })
        expect(resp.status, `Expected 403 for ${check.label}`).toBe(403)
        const body = (await resp.json()) as { error: { code: string } }
        expect(body.error.code).toBe("PERMISSION_DENIED")
      }

      runtime.release(wsDir, session.leaseId)
      await runtime.close(wsDir)

      // 3. Non-demo-named real study in a populated workspace is discovered cleanly in readOnly: true mode
      const customWsDir = mkdtempSync(join(tmpdir(), "ms-host-ro-custom-"))
      cleanups.push(() => rmSync(customWsDir, { recursive: true, force: true }))
      const customProjectId = "clinical-liver-case"
      const customRuntime = createStudioRuntime({
        serverEntry: SERVER_ENTRY,
        projectId: customProjectId,
      })
      cleanups.push(() => customRuntime.shutdown())

      // Seed workspace with custom non-demo volume & segmentation IDs via ensureWorkspaceService + public HTTP API
      const { ensureWorkspaceService } = await import(
        "../../../apps/server/dist/service-manager.js"
      )
      const { SERVICE_PERMISSIONS } = await import(
        "../../../packages/contracts/dist/index.js"
      )
      const { createClient } = await import(
        "../../../packages/sdk/dist/index.js"
      )
      const seedSvc = await ensureWorkspaceService({
        workspaceDir: customWsDir,
        hostName: "host-custom-seed",
        host: "127.0.0.1",
        port: 0,
        mode: "standalone",
        persistentWorker: true,
        initialCredentials: [
          {
            principal: {
              actorId: "seed-clinician",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-custom-ro"],
              allowedProjects: [customProjectId],
              permissions: Object.values(SERVICE_PERMISSIONS),
            },
          },
        ],
        workspaceId: "ws-custom-ro",
      })
      if (!seedSvc.isOwner) throw new Error("Expected owned seed workspace")
      try {
        const seedClient = createClient({
          baseUrl: seedSvc.baseUrl,
          token: seedSvc.issuedCredentials[0]!.token,
          workspaceId: "ws-custom-ro",
        })
        await seedClient.projects.create({
          projectId: customProjectId,
          name: "Clinical Liver Case",
          idempotencyKey: "k-custom-proj",
        })
        const proj = seedClient.projects.open(customProjectId)
        const pair = makeSmallNiftiPair()
        const uploadFile = async (fileName: string, data: Buffer) => {
          const { uploadSessionId } = await seedClient.uploads.createSession({
            projectId: customProjectId,
          })
          await seedClient.uploads.uploadFile(uploadSessionId, {
            projectId: customProjectId,
            fileName,
            data,
            mediaType: "application/octet-stream",
          })
          return { kind: "upload" as const, uploadId: uploadSessionId, fileName }
        }
        const volRes = await proj.nifti.importVolume({
          source: await uploadFile("ct_liver_01.nii", pair.volume),
          volumeArtifactId: "ct-liver-01",
          name: "Clinical Liver CT",
          intensityUnit: "HU",
          idempotencyKey: "k-custom-vol",
        })
        await proj.nifti.importMask({
          source: await uploadFile("seg_liver_01.nii", pair.mask),
          referenceVolume: volRes.volume,
          segmentationArtifactId: "seg-liver-01",
          name: "Clinical Liver Mask",
          segments: [{ segmentId: "seg-liver", label: "Liver", labelValue: 1 }],
          idempotencyKey: "k-custom-seg",
        })
      } finally {
        await seedSvc.stop()
      }

      const customRoSession = await customRuntime.acquire({
        workspaceDir: customWsDir,
        parentOrigin,
        readOnly: true,
        headless: true,
      })
      expect(customRoSession.volumeRef).toBe("ct-liver-01@1")
      expect(customRoSession.segmentationRef).toBe("seg-liver-01@1")

      const customWriteResp = await fetch(
        `${customRoSession.origin}/v1/operations/draft.create`,
        {
          method: "POST",
          headers: {
            Origin: customRoSession.origin,
            "X-MS-Session": customRoSession.sessionToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workspaceId: customRoSession.workspaceId,
            projectId: customRoSession.projectId,
            idempotencyKey: "k-custom-ro-draft",
            input: { base: { id: "seg-liver-01", revision: 1 } },
          }),
        },
      )
      expect(customWriteResp.status).toBe(403)
      customRuntime.release(customWsDir, customRoSession.leaseId)
    },
    90_000,
  )
})

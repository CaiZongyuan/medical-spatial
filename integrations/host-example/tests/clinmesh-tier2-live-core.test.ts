// @vitest-environment happy-dom
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  containsLocalFilesystemPath,
  containsNestedLocalFilesystemPath,
  type ArtifactRef,
} from "@medical-spatial/contracts"
import {
  ClinMeshReadOnlyError,
  getGlobalCornerstoneAnnotationCount,
  getGlobalCornerstoneToolGroupCount,
  type ClinMeshFrameShownEvent,
  type ClinMeshIsolatedLateEvent,
} from "@medical-spatial/imaging"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { describe, expect, it } from "vitest"
import { mountClinMeshChestCtHost } from "../src/clinmesh-tier2-host.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const SERVER_MANAGER_URL = pathToFileURL(
  resolve(REPO_ROOT, "apps", "server", "dist", "service-manager.js"),
).href
const CONTRACTS_URL = pathToFileURL(
  resolve(REPO_ROOT, "packages", "contracts", "dist", "index.js"),
).href

function resolveEnginePython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

interface LiveClinMeshCoreFixture {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly origin: string
  readonly readOnlyTokenEpoch1: string
  readonly readOnlyTokenEpoch2: string
  readonly chestVolumeA: ArtifactRef
  readonly chestVolumeB: ArtifactRef
  readonly noduleSegmentation: ArtifactRef
  readonly frameIdA: string
  readonly stop: () => Promise<void>
}

async function startLiveClinMeshCore(): Promise<LiveClinMeshCoreFixture> {
  const wsDir = mkdtempSync(join(tmpdir(), "ms-clinmesh-d2-ws-"))
  const importDir = mkdtempSync(join(tmpdir(), "ms-clinmesh-d2-imp-"))
  mkdirSync(importDir, { recursive: true })

  const ctAPath = join(importDir, "chest-ct-a.nii.gz")
  const ctBPath = join(importDir, "chest-ct-b.nii.gz")
  const maskAPath = join(importDir, "chest-nodule-a.nii.gz")

  execFileSync(
    resolveEnginePython(),
    [
      "-c",
      `import numpy as np, SimpleITK as sitk
# Synthetic Chest CT A (16x16x10): air=-1000 HU, lung=-700 HU, pulmonary nodule=-140 HU
arr_a = np.full((10, 16, 16), -1000, dtype=np.int16)
arr_a[2:8, 3:13, 3:13] = -700
arr_a[4:7, 7:10, 7:10] = -140
img_a = sitk.GetImageFromArray(arr_a)
img_a.SetSpacing((0.7, 0.7, 1.5))
img_a.SetOrigin((-180.0, -160.0, -240.0))
sitk.WriteImage(img_a, ${JSON.stringify(ctAPath)})

# Synthetic Nodule Mask aligned to Chest CT A
mask_a = np.zeros((10, 16, 16), dtype=np.uint8)
mask_a[4:7, 7:10, 7:10] = 1
mimg_a = sitk.GetImageFromArray(mask_a)
mimg_a.CopyInformation(img_a)
sitk.WriteImage(mimg_a, ${JSON.stringify(maskAPath)})

# Synthetic Chest CT B (16x16x10): distinct encounter study with nodule=+45 HU
arr_b = np.full((10, 16, 16), -1000, dtype=np.int16)
arr_b[2:8, 3:13, 3:13] = -680
arr_b[4:7, 7:10, 7:10] = 45
img_b = sitk.GetImageFromArray(arr_b)
img_b.SetSpacing((0.7, 0.7, 1.5))
img_b.SetOrigin((-180.0, -160.0, -240.0))
sitk.WriteImage(img_b, ${JSON.stringify(ctBPath)})`,
    ],
    { cwd: ENGINE_DIR, stdio: "pipe", timeout: 60_000 },
  )

  const workspaceId = "ws-clinmesh-d2-live"
  const adminToken = "clinmesh-d2-admin-setup-token"
  const readOnlyTokenEpoch1 = "clinmesh-d2-readonly-epoch-1-token"
  const readOnlyTokenEpoch2 = "clinmesh-d2-readonly-epoch-2-token"
  const browserOrigin =
    typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null"
      ? window.location.origin
      : "http://localhost:3000"

  const script = `
import { ensureWorkspaceService } from ${JSON.stringify(SERVER_MANAGER_URL)};
import { SERVICE_PERMISSIONS } from ${JSON.stringify(CONTRACTS_URL)};
const svc = await ensureWorkspaceService({
  workspaceDir: process.env.MS_LIVE_WS_DIR,
  workspaceId: ${JSON.stringify(workspaceId)},
  hostName: "clinmesh-d2-live",
  mode: "standalone",
  port: 0,
  persistentWorker: true,
  allowedOrigins: [${JSON.stringify(browserOrigin)}],
  allowedImportRoots: [process.env.MS_LIVE_IMP_DIR],
  initialCredentials: [
    {
      token: ${JSON.stringify(adminToken)},
      principal: {
        schemaVersion: 1,
        actorId: "clinmesh-d2-setup",
        principalKind: "browser",
        origin: ${JSON.stringify(browserOrigin)},
        allowedWorkspaces: [${JSON.stringify(workspaceId)}],
        allowedProjects: ["*"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.PROJECT_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
      },
    },
    {
      token: ${JSON.stringify(readOnlyTokenEpoch1)},
      principal: {
        schemaVersion: 1,
        actorId: "clinmesh-encounter-reader-ep1",
        principalKind: "browser",
        origin: ${JSON.stringify(browserOrigin)},
        allowedWorkspaces: [${JSON.stringify(workspaceId)}],
        allowedProjects: ["proj-clinmesh-chest"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    },
    {
      token: ${JSON.stringify(readOnlyTokenEpoch2)},
      principal: {
        schemaVersion: 1,
        actorId: "clinmesh-encounter-reader-ep2",
        principalKind: "browser",
        origin: ${JSON.stringify(browserOrigin)},
        allowedWorkspaces: [${JSON.stringify(workspaceId)}],
        allowedProjects: ["proj-clinmesh-chest"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    },
  ],
});
process.stdout.write(JSON.stringify({ baseUrl: svc.baseUrl }) + "\\n");
process.stdin.resume();
process.stdin.on("end", async () => {
  await svc.stop();
  process.exit(0);
});
`

  const child: ChildProcess = spawn(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        MS_LIVE_WS_DIR: wsDir,
        MS_LIVE_IMP_DIR: importDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  )

  const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    let buf = ""
    let errBuf = ""
    const timer = setTimeout(() => {
      rejectUrl(new Error(`Live Core startup timed out. stderr=${errBuf}`))
    }, 30_000)
    child.stdout!.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8")
      const nl = buf.indexOf("\n")
      if (nl !== -1) {
        clearTimeout(timer)
        const parsed = JSON.parse(buf.slice(0, nl)) as { baseUrl: string }
        resolveUrl(parsed.baseUrl)
      }
    })
    child.stderr!.on("data", (chunk: Buffer) => {
      errBuf += chunk.toString("utf8")
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      rejectUrl(new Error(`Live Core exited early (code=${code}). stderr=${errBuf}`))
    })
  })

  const adminClient = createClient({
    baseUrl,
    sessionToken: adminToken,
    origin: browserOrigin,
    workspaceId,
  })
  const projCreate = await adminClient.projects.create({
    name: "ClinMesh Controlled Chest CT",
    projectId: "proj-clinmesh-chest",
    idempotencyKey: "clinmesh-d2-create-project",
  })
  const proj = adminClient.projects.open(projCreate.projectId)

  const volAImp = await proj.nifti.importVolume({
    source: { kind: "path", path: ctAPath },
    name: "Chest CT Encounter A",
    idempotencyKey: "clinmesh-d2-import-ct-a",
  })
  const maskAImp = await proj.nifti.importMask({
    referenceVolume: volAImp.volume,
    source: { kind: "path", path: maskAPath },
    name: "Pulmonary Nodule Reference",
    segments: [{ segmentId: "seg-nodule-1", segmentNumber: 1, label: "Pulmonary Nodule" }],
    idempotencyKey: "clinmesh-d2-import-mask-a",
  })
  const volBImp = await proj.nifti.importVolume({
    source: { kind: "path", path: ctBPath },
    name: "Chest CT Encounter B",
    idempotencyKey: "clinmesh-d2-import-ct-b",
  })

  const stop = async () => {
    try {
      child.stdin?.end()
    } catch {
      // ignore
    }
    await new Promise<void>((res) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        res()
      }, 5000)
      child.once("exit", () => {
        clearTimeout(killTimer)
        res()
      })
    })
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(importDir, { recursive: true, force: true })
  }

  return {
    baseUrl,
    workspaceId,
    projectId: projCreate.projectId,
    origin: browserOrigin,
    readOnlyTokenEpoch1,
    readOnlyTokenEpoch2,
    chestVolumeA: volAImp.volume,
    chestVolumeB: volBImp.volume,
    noduleSegmentation: maskAImp.segmentation,
    frameIdA: volAImp.regularGrid.spatial.frameId,
    stop,
  }
}

async function expectCoreForbidden403(
  operationName: string,
  fn: () => Promise<unknown>,
): Promise<void> {
  let caught: unknown = null
  try {
    await fn()
  } catch (err) {
    caught = err
  }
  expect(caught, `${operationName} MUST be rejected by Core with 403 PERMISSION_DENIED`).toBeInstanceOf(
    MedicalSpatialApiError,
  )
  const apiErr = caught as MedicalSpatialApiError
  expect(apiErr.httpStatus).toBe(403)
  expect(apiErr.code).toBe("PERMISSION_DENIED")
  expect(containsLocalFilesystemPath(apiErr.message)).toBe(false)
}

describe("@medical-spatial/host-example ClinMesh Tier-2 Live Core Verification (D2)", () => {
  it("mounts chest CT read-only against live Core (W1500/L-600, bounded-lazy-mpr, 1x onFrameShown), enforces Core 403 on all writes, isolates live Epoch switch, and cleanly unmounts", async () => {
    const live = await startLiveClinMeshCore()
    const container = document.createElement("div")
    document.body.append(container)

    const frameShownEvents: ClinMeshFrameShownEvent[] = []
    const isolatedLateEvents: ClinMeshIsolatedLateEvent[] = []
    let resolveLateObserved: (() => void) | null = null
    const lateObservedPromise = new Promise<void>((res) => {
      resolveLateObserved = res
    })

    const host = mountClinMeshChestCtHost(container, {
      onFrameShown: (ev) => frameShownEvents.push(ev),
      onIsolatedLateEvent: (ev) => {
        isolatedLateEvents.push(ev)
        if (ev.encounterId === "enc-live-a-slow") {
          resolveLateObserved?.()
        }
      },
    })

    try {
      // 1. Mount live Core Chest CT A with read-only ClinMesh encounter token (Epoch 1)
      const snapA = await host.openEncounter({
        mode: "core",
        encounterId: "enc-live-a",
        authorizationEpoch: 1,
        studyId: "study-live-chest-a",
        baseUrl: live.baseUrl,
        workspaceId: live.workspaceId,
        projectId: live.projectId,
        sessionToken: live.readOnlyTokenEpoch1,
        origin: live.origin,
        volumeRef: live.chestVolumeA,
        initialCrosshairVoxel: [8, 8, 5],
      })

      expect(snapA.status).toBe("ready")
      expect(snapA.readOnly).toBe(true)
      expect(snapA.windowLevel).toEqual({ presetId: "lung", width: 1500, level: -600 })
      expect(snapA.telemetry.volumeBackingMode).toBe("bounded-lazy-mpr")
      expect(snapA.telemetry.volumeBackingStage).toBe("axial-bounded")
      expect(snapA.telemetry.sharedVolumeBytes).toBe(0)
      expect(snapA.telemetry.gpuTextureBytes).toBe(0)
      expect(snapA.crosshair?.hu).toBe(-140)
      expect(frameShownEvents).toHaveLength(1)
      expect(frameShownEvents[0]).toMatchObject({
        encounterId: "enc-live-a",
        authorizationEpoch: 1,
        studyId: "study-live-chest-a",
        calibrated: true,
        windowLevel: { presetId: "lung", width: 1500, level: -600 },
      })

      // Verify vanilla DOM badges & chest presets
      const roBadge = container.querySelector('[data-testid="clinmesh-readonly-badge"]')
      expect(roBadge).not.toBeNull()
      expect(roBadge!.textContent).toMatch(/read-only|只读/i)
      const wlReadout = container.querySelector('[data-testid="clinmesh-wl-readout"]')
      expect(wlReadout?.textContent).toContain("1500")
      expect(wlReadout?.textContent).toContain("-600")

      // Click mediastinum & bone preset buttons and scroll live slices -> onFrameShown stays strictly 1
      const medBtn = container.querySelector(
        '[data-testid="clinmesh-preset-mediastinum"]',
      ) as HTMLButtonElement | null
      expect(medBtn).not.toBeNull()
      medBtn!.click()
      expect(host.getSnapshot().windowLevel).toEqual({
        presetId: "mediastinum",
        width: 350,
        level: 40,
      })
      const lungBtn = container.querySelector(
        '[data-testid="clinmesh-preset-lung"]',
      ) as HTMLButtonElement | null
      lungBtn!.click()
      expect(host.getSnapshot().windowLevel).toEqual({
        presetId: "lung",
        width: 1500,
        level: -600,
      })

      await host.setSlice(3)
      await host.setSlice(6)
      await host.setSlice(5)
      expect(frameShownEvents).toHaveLength(1)

      // Adapter boundary blocks mutation locally with READ_ONLY_MODE
      expect(() => host.getAdapter().createDraft({ base: live.noduleSegmentation })).toThrow(
        ClinMeshReadOnlyError,
      )

      // 2. Independently invoke Core write endpoints using the EXACT SAME read-only token -> EVERY write MUST return HTTP 403 PERMISSION_DENIED!
      const roClient = createClient({
        baseUrl: live.baseUrl,
        sessionToken: live.readOnlyTokenEpoch1,
        origin: live.origin,
        workspaceId: live.workspaceId,
      })
      const roProject = roClient.projects.open(live.projectId)

      await expectCoreForbidden403("draft.create", () =>
        roProject.drafts.create({
          base: live.noduleSegmentation,
          idempotencyKey: "clinmesh-d2-ro-forbidden-draft",
        }),
      )

      await expectCoreForbidden403("annotation.createPoint", () =>
        roProject.annotations.createPoint({
          label: "Forbidden_Nodule_Point",
          pointLPS: [-174.4, -154.4, -232.5],
          referenceArtifact: live.chestVolumeA,
          idempotencyKey: "clinmesh-d2-ro-forbidden-point",
        }),
      )

      await expectCoreForbidden403("spatial.distance", () =>
        roProject.spatial.distance({
          definition: "point-to-point",
          pointA: {
            kind: "inline",
            pointLPS: [-174.4, -154.4, -232.5],
            frameId: live.frameIdA,
            label: "A",
          },
          pointB: {
            kind: "inline",
            pointLPS: [-170.4, -151.4, -232.5],
            frameId: live.frameIdA,
            label: "B",
          },
          idempotencyKey: "clinmesh-d2-ro-forbidden-distance",
        }),
      )

      await expectCoreForbidden403("scene.save", () =>
        roProject.scenes.save({
          name: "Forbidden ClinMesh Scene",
          volumeRef: live.chestVolumeA,
          viewport: {
            layout: "refine",
            show3DPanel: false,
            activePlane: "axial",
            crosshairVoxel: [8, 8, 5],
            zoom: 1,
            pan: [0, 0],
            windowWidth: 1500,
            windowLevel: -600,
            showOverlay: false,
            selectedSegmentId: null,
            camera3D: null,
            segmentAppearance: [],
          },
          idempotencyKey: "clinmesh-d2-ro-forbidden-scene",
        }),
      )

      // 3. Live Epoch switch with deterministic fetchImpl barrier (zero setTimeout races!)
      let resolveSliceStarted!: () => void
      const sliceStartedPromise = new Promise<void>((res) => {
        resolveSliceStarted = res
      })
      let releaseLateSliceResponse!: () => void
      const releaseLateSlicePromise = new Promise<void>((res) => {
        releaseLateSliceResponse = res
      })
      let capturedLiveSliceSignal: AbortSignal | undefined

      const deterministicLateFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString()
        const isAssetRangeRead = url.includes("/assets/")
        if (!isAssetRangeRead) {
          return globalThis.fetch(input, init)
        }
        // Fetch real calibrated slice bytes from live Core, capture the real AbortSignal,
        // and hold delivery deterministically until after Encounter B paints.
        capturedLiveSliceSignal = init?.signal ?? undefined
        const realHeaders = new Headers(init?.headers)
        const realResponsePromise = globalThis.fetch(input, {
          method: init?.method,
          headers: realHeaders,
        })
        resolveSliceStarted()
        await releaseLateSlicePromise
        return realResponsePromise
      }

      const slowOpenA = host.switchEncounter({
        mode: "core",
        encounterId: "enc-live-a-slow",
        authorizationEpoch: 2,
        studyId: "study-live-chest-a",
        baseUrl: live.baseUrl,
        workspaceId: live.workspaceId,
        projectId: live.projectId,
        sessionToken: live.readOnlyTokenEpoch1,
        origin: live.origin,
        volumeRef: live.chestVolumeA,
        initialCrosshairVoxel: [8, 8, 5],
        fetchImpl: deterministicLateFetch,
      })
      slowOpenA.catch(() => {})

      await sliceStartedPromise
      expect(capturedLiveSliceSignal).toBeDefined()
      expect(capturedLiveSliceSignal!.aborted).toBe(false)

      const switchBPromise = host.switchEncounter({
        mode: "core",
        encounterId: "enc-live-b",
        authorizationEpoch: 3,
        studyId: "study-live-chest-b",
        baseUrl: live.baseUrl,
        workspaceId: live.workspaceId,
        projectId: live.projectId,
        sessionToken: live.readOnlyTokenEpoch2,
        origin: live.origin,
        volumeRef: live.chestVolumeB,
        initialCrosshairVoxel: [8, 8, 5],
      })
      // Synchronous abort of live Core slice fetch AbortSignal upon switchEncounter(B)
      expect(capturedLiveSliceSignal!.aborted).toBe(true)

      const snapB = await switchBPromise
      expect(snapB.encounterId).toBe("enc-live-b")
      expect(snapB.authorizationEpoch).toBe(3)
      expect(snapB.crosshair?.hu).toBe(45)
      expect(snapB.windowLevel).toEqual({ presetId: "lung", width: 1500, level: -600 })

      // Release slow Encounter A live Core response late & deterministically await isolation callback
      releaseLateSliceResponse()
      await lateObservedPromise

      const afterLate = host.getSnapshot()
      expect(afterLate.encounterId).toBe("enc-live-b")
      expect(afterLate.crosshair?.hu).toBe(45)
      expect(frameShownEvents.map((e) => e.encounterId)).toEqual([
        "enc-live-a",
        "enc-live-b",
      ])
      expect(isolatedLateEvents.length).toBeGreaterThanOrEqual(1)
      expect(isolatedLateEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            encounterId: "enc-live-a-slow",
            authorizationEpoch: 2,
            studyId: "study-live-chest-a",
            reason: "stale-encounter",
          }),
        ]),
      )
      expect(containsNestedLocalFilesystemPath(isolatedLateEvents)).toBe(false)

      // 4. Clean unmount releases all listeners, annotations, toolGroups, and caches to 0
      host.unmount()
      const finalTelemetry = host.getTelemetry()
      expect(host.getSnapshot().disposed).toBe(true)
      expect(finalTelemetry.activeListenerCount).toBe(0)
      expect(finalTelemetry.activeToolAnnotationCount).toBe(0)
      expect(finalTelemetry.activeToolGroupCount).toBe(0)
      expect(finalTelemetry.cachedBytes).toBe(0)
      expect(getGlobalCornerstoneAnnotationCount()).toBe(0)
      expect(getGlobalCornerstoneToolGroupCount()).toBe(0)
      expect(container.childNodes.length).toBe(0)
    } finally {
      host.unmount()
      container.remove()
      await live.stop()
    }
  }, 60_000)

  it("renders 2d-only indicator (2D-T/B/L/R) on frame-stack without 3D RegularGrid and supports AbortSignal-driven clean unmount", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const hostAbort = new AbortController()
    const frameShownEvents: ClinMeshFrameShownEvent[] = []

    const host = mountClinMeshChestCtHost(container, {
      signal: hostAbort.signal,
      onFrameShown: (ev) => frameShownEvents.push(ev),
    })

    try {
      const snap = await host.openEncounter({
        mode: "frame-stack",
        encounterId: "enc-host-2d",
        authorizationEpoch: 1,
        studyId: "study-host-2d-stack",
        frameStack: {
          studyId: "study-host-2d-stack",
          width: 16,
          height: 16,
          frameCount: 6,
          grid: null,
          has3DGeometry: false,
          initialSliceIndex: 2,
          async readFrame(sliceIndex) {
            const rawValues = new Int16Array(16 * 16).fill(324) // -700 HU
            return {
              sliceIndex,
              width: 16,
              height: 16,
              dtype: "int16",
              rawValues,
              rescaleSlope: 1,
              rescaleIntercept: -1024,
              byteLength: 16 * 16 * 2,
              httpStatus: 200,
            }
          },
        },
      })

      expect(snap.is2DOnly).toBe(true)
      expect(snap.orientationLabels).toEqual({
        top: "2D-T",
        bottom: "2D-B",
        left: "2D-L",
        right: "2D-R",
      })
      expect(frameShownEvents).toHaveLength(1)

      const geomBadge = container.querySelector('[data-testid="clinmesh-geometry-indicator"]')
      expect(geomBadge?.getAttribute("data-geometry-mode")).toBe("2d-only")
      expect(geomBadge?.getAttribute("data-orientation-labels")).toBe("2D-T,2D-B,2D-L,2D-R")
      expect(geomBadge?.textContent).toContain("2D-T/2D-B/2D-L/2D-R")

      await expect(host.getAdapter().setPlane("sagittal")).rejects.toMatchObject({
        code: "MISSING_3D_GEOMETRY",
      })

      // AbortSignal cleanly unmounts host & drops all telemetry to 0
      hostAbort.abort()
      expect(host.getSnapshot().disposed).toBe(true)
      expect(host.getTelemetry().activeListenerCount).toBe(0)
      expect(host.getTelemetry().activeToolAnnotationCount).toBe(0)
      expect(host.getTelemetry().activeToolGroupCount).toBe(0)
      expect(host.getTelemetry().cachedBytes).toBe(0)
      expect(container.childNodes.length).toBe(0)
    } finally {
      host.unmount()
      container.remove()
    }
  })
})

import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { ArtifactRef, Vec3 } from "@medical-spatial/contracts"
import { type MedicalSpatialClient, createClient } from "@medical-spatial/sdk"
import {
  StudioAgentSessionStorage,
  StudioPiAgentOrchestrator,
} from "../src/lib/studio-pi-orchestrator.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const SERVER_DIST = resolve(REPO_ROOT, "apps", "server", "dist", "index.js")
const SERVER_SRC = resolve(REPO_ROOT, "apps", "server", "src", "index.ts")
const SERVER_TSX_CLI = resolve(
  REPO_ROOT,
  "apps",
  "server",
  "node_modules",
  "tsx",
  "dist",
  "cli.mjs",
)

interface StartedCoreServer {
  readonly child: ChildProcess
  readonly baseUrl: string
  readonly workspaceId: string
  readonly cliToken: string
  readonly stop: () => Promise<void>
}

function writeSyntheticNifti1(params: {
  filePath: string
  dimsXYZ: [number, number, number]
  datatypeCode: 2 | 4
  sclSlope: number
  sclIntercept: number
  sformRasRow0: [number, number, number, number]
  sformRasRow1: [number, number, number, number]
  sformRasRow2: [number, number, number, number]
  dataBytes: Uint8Array
}): void {
  const [nx, ny, nz] = params.dimsXYZ
  const hdr = new ArrayBuffer(352)
  const dv = new DataView(hdr)
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, params.datatypeCode, true)
  dv.setInt16(72, params.datatypeCode === 2 ? 8 : 16, true)
  dv.setFloat32(76, 1.0, true)
  dv.setFloat32(
    80,
    Math.hypot(
      params.sformRasRow0[0],
      params.sformRasRow1[0],
      params.sformRasRow2[0],
    ),
    true,
  )
  dv.setFloat32(
    84,
    Math.hypot(
      params.sformRasRow0[1],
      params.sformRasRow1[1],
      params.sformRasRow2[1],
    ),
    true,
  )
  dv.setFloat32(
    88,
    Math.hypot(
      params.sformRasRow0[2],
      params.sformRasRow1[2],
      params.sformRasRow2[2],
    ),
    true,
  )
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, params.sclSlope, true)
  dv.setFloat32(116, params.sclIntercept, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, params.sformRasRow0[i], true)
    dv.setFloat32(296 + i * 4, params.sformRasRow1[i], true)
    dv.setFloat32(312 + i * 4, params.sformRasRow2[i], true)
  }
  const magic = new Uint8Array(hdr, 344, 4)
  magic.set([0x6e, 0x2b, 0x31, 0x00]) // "n+1\0"

  const out = new Uint8Array(352 + params.dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(params.dataBytes, 352)
  writeFileSync(params.filePath, out)
}

function seedFixtureNiftiDir(fixtureDir: string): void {
  const nx = 16
  const ny = 16
  const nz = 10
  const volBuf = new Int16Array(nx * ny * nz)
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        volBuf[x + nx * (y + ny * z)] = 1024 + x * 4 + y * 4 + z * 8
      }
    }
  }
  writeSyntheticNifti1({
    filePath: join(fixtureDir, "phantom.nii"),
    dimsXYZ: [nx, ny, nz],
    datatypeCode: 4,
    sclSlope: 1.0,
    sclIntercept: -1024.0,
    sformRasRow0: [-1.0, 0, 0, 16.0],
    sformRasRow1: [0, -1.0, 0, 16.0],
    sformRasRow2: [0, 0, 2.0, -10.0],
    dataBytes: new Uint8Array(volBuf.buffer),
  })

  const tumorBuf = new Uint8Array(nx * ny * nz)
  for (let z = 3; z < 7; z += 1) {
    for (let y = 5; y < 10; y += 1) {
      for (let x = 5; x < 10; x += 1) {
        tumorBuf[x + nx * (y + ny * z)] = 1
      }
    }
  }
  writeSyntheticNifti1({
    filePath: join(fixtureDir, "tumor.nii"),
    dimsXYZ: [nx, ny, nz],
    datatypeCode: 2,
    sclSlope: 0,
    sclIntercept: 0,
    sformRasRow0: [-1.0, 0, 0, 16.0],
    sformRasRow1: [0, -1.0, 0, 16.0],
    sformRasRow2: [0, 0, 2.0, -10.0],
    dataBytes: tumorBuf,
  })
}

async function startRealCoreServer(params: {
  readonly workspaceDir: string
  readonly workspaceId: string
  readonly allowedImportRoot: string
}): Promise<StartedCoreServer> {
  const cliToken = `tok-a1-recovery-${Date.now()}`
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
  delete cleanEnv.HTTP_PROXY
  delete cleanEnv.HTTPS_PROXY
  delete cleanEnv.http_proxy
  delete cleanEnv.https_proxy

  const serverEntryArgs = existsSync(SERVER_DIST)
    ? [SERVER_DIST]
    : [SERVER_TSX_CLI, SERVER_SRC]

  const child = spawn(
    process.execPath,
    [
      ...serverEntryArgs,
      "--workspace",
      params.workspaceDir,
      "--workspace-id",
      params.workspaceId,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--cli-token",
      cliToken,
      "--allowed-import-roots",
      params.allowedImportRoot,
      "--no-persistent-worker",
      "--json",
    ],
    {
      cwd: REPO_ROOT,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )

  const stop = async () => {
    if (child.exitCode !== null) return
    const exited = new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit())
    })
    if (process.platform === "win32" && child.pid) {
      try {
        execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
          stdio: "ignore",
        })
      } catch {
        child.kill()
      }
    } else {
      child.kill("SIGTERM")
    }
    await Promise.race([
      exited,
      new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 5_000)),
    ])
  }

  const ready = await new Promise<{ baseUrl: string; workspaceId: string }>(
    (resolveReady, rejectReady) => {
      let stdoutBuf = ""
      let stderrBuf = ""
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
      }
      const timer = setTimeout(() => {
        settle(() => {
          void stop().finally(() => {
            rejectReady(
              new Error(
                `Timed out waiting for Core server ready line. stderr=${stderrBuf}`,
              ),
            )
          })
        })
      }, 30_000)

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8")
        const lines = stdoutBuf.split(/\r?\n/)
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith("{")) continue
          try {
            const parsed = JSON.parse(trimmed) as {
              ok?: boolean
              baseUrl?: string
              workspaceId?: string
            }
            if (parsed.ok && typeof parsed.baseUrl === "string") {
              settle(() => {
                resolveReady({
                  baseUrl: parsed.baseUrl!,
                  workspaceId: parsed.workspaceId ?? params.workspaceId,
                })
              })
              return
            }
          } catch {
            // wait for complete JSON line
          }
        }
      })

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8")
      })

      child.once("error", (err) => {
        settle(() => {
          void stop().finally(() => {
            rejectReady(
              new Error(
                `Failed to spawn Core server: ${err.message}. stderr=${stderrBuf}`,
              ),
            )
          })
        })
      })

      child.once("exit", (code) => {
        settle(() => {
          rejectReady(
            new Error(
              `Core server exited prematurely (code=${code}). stderr=${stderrBuf}`,
            ),
          )
        })
      })
    },
  )

  return {
    child,
    baseUrl: ready.baseUrl,
    workspaceId: ready.workspaceId,
    cliToken,
    stop,
  }
}

interface InstrumentedClientHooks {
  readonly onBeforeInspectDelivery?: () => Promise<void> | void
  readonly onAfterInspectDelivery?: () => Promise<void> | void
  readonly onBeforeClaimDelivery?: () => Promise<void> | void
  readonly onBeforeRunsList?: () => Promise<void> | void
  readonly omitInspectDelivery?: boolean
}

function createInstrumentedClient(
  realClient: MedicalSpatialClient,
  hooks: InstrumentedClientHooks = {},
) {
  const counts = {
    inspectDeliveryCalls: 0,
    claimDeliveryCalls: 0,
    runsListCalls: 0,
    runsCreateCalls: 0,
    replyCalls: 0,
  }

  const wrappedClient = {
    ...realClient,
    projects: {
      ...realClient.projects,
      open: (projectId: string, opts?: { workspaceId?: string }) => {
        const pc = realClient.projects.open(projectId, opts)
        const wrappedComments = {
          ...pc.comments,
          ...(hooks.omitInspectDelivery
            ? { inspectDelivery: undefined }
            : {
                inspectDelivery: async (
                  ...args: Parameters<typeof pc.comments.inspectDelivery>
                ) => {
                  counts.inspectDeliveryCalls += 1
                  await hooks.onBeforeInspectDelivery?.()
                  const out = await pc.comments.inspectDelivery(...args)
                  await hooks.onAfterInspectDelivery?.()
                  return out
                },
              }),
          claimDelivery: async (
            ...args: Parameters<typeof pc.comments.claimDelivery>
          ) => {
            counts.claimDeliveryCalls += 1
            await hooks.onBeforeClaimDelivery?.()
            return pc.comments.claimDelivery(...args)
          },
          reply: async (...args: Parameters<typeof pc.comments.reply>) => {
            counts.replyCalls += 1
            return pc.comments.reply(...args)
          },
        }
        const wrappedRuns = {
          ...pc.runs,
          list: async (...args: Parameters<typeof pc.runs.list>) => {
            counts.runsListCalls += 1
            await hooks.onBeforeRunsList?.()
            return pc.runs.list(...args)
          },
          create: async (...args: Parameters<typeof pc.runs.create>) => {
            counts.runsCreateCalls += 1
            return pc.runs.create(...args)
          },
        }
        return {
          ...pc,
          comments: wrappedComments,
          runs: wrappedRuns,
        }
      },
    },
  } as unknown as MedicalSpatialClient

  return { client: wrappedClient, counts }
}

function voxelToLps(
  voxelToWorld: readonly number[],
  x: number,
  y: number,
  z: number,
): Vec3 {
  return [
    voxelToWorld[0]! * x +
      voxelToWorld[1]! * y +
      voxelToWorld[2]! * z +
      voxelToWorld[3]!,
    voxelToWorld[4]! * x +
      voxelToWorld[5]! * y +
      voxelToWorld[6]! * z +
      voxelToWorld[7]!,
    voxelToWorld[8]! * x +
      voxelToWorld[9]! * y +
      voxelToWorld[10]! * z +
      voxelToWorld[11]!,
  ]
}

describe("A1 Real Core HTTP/SQLite Delivery Claim, Dual-Session Reassignment & Disconnect Recovery", () => {
  const tempDirs: string[] = []
  let server: StartedCoreServer
  let adminClient: MedicalSpatialClient
  let workspaceId: string
  const projectId = "proj-a1-recovery"
  let volumeRef: ArtifactRef
  let segRef: ArtifactRef
  let frameId: string
  let anchorPointLps: Vec3

  beforeAll(async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "ms-a1-ws-"))
    const fixtureDir = mkdtempSync(join(tmpdir(), "ms-a1-fix-"))
    tempDirs.push(wsDir, fixtureDir)
    seedFixtureNiftiDir(fixtureDir)

    server = await startRealCoreServer({
      workspaceDir: wsDir,
      workspaceId: "ws-a1-recovery",
      allowedImportRoot: fixtureDir,
    })
    workspaceId = server.workspaceId

    adminClient = createClient({
      baseUrl: server.baseUrl,
      token: server.cliToken,
      workspaceId,
      projectId,
    })

    await adminClient.projects.create({
      projectId,
      name: "A1 Delivery Recovery Study",
      idempotencyKey: "k-a1-create-proj",
    })
    const proj = adminClient.projects.open(projectId)
    const volRes = await proj.nifti.importVolume({
      source: { kind: "directory", path: fixtureDir, fileName: "phantom.nii" },
      volumeArtifactId: "vol-a1",
      idempotencyKey: "k-a1-imp-vol",
    })
    const segRes = await proj.nifti.importMask({
      referenceVolume: volRes.volume,
      source: { kind: "directory", path: fixtureDir },
      segments: [
        { segmentId: "seg-tumor", label: "Tumor", fileName: "tumor.nii" },
      ],
      segmentationArtifactId: "seg-a1",
      idempotencyKey: "k-a1-imp-seg",
    })
    volumeRef = volRes.volume
    segRef = segRes.segmentation
    frameId = volRes.regularGrid.spatial.frameId
    anchorPointLps = voxelToLps(volRes.regularGrid.voxelToWorld, 7, 7, 5)
  }, 60_000)

  afterAll(async () => {
    if (server) {
      await server.stop()
    }
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        // Best-effort cleanup so one transient Windows lock doesn't abort cleaning remaining dirs
      }
    }
  })

  async function createCommentAndDispatch(params: {
    readonly commentId: string
    readonly deliveryId: string
    readonly grantId: string
    readonly targetSessionId: string | null
  }) {
    const proj = adminClient.projects.open(projectId)
    await proj.comments.create({
      commentId: params.commentId,
      volume: volumeRef,
      target: segRef,
      segmentId: "seg-tumor",
      frameId,
      anchor: { kind: "point", pointLPS: anchorPointLps },
      message: `Inspect tumor region (${params.commentId})`,
      idempotencyKey: `k-cmt-${params.commentId}`,
    })
    return proj.comments.send({
      commentId: params.commentId,
      intent: "ask",
      grantId: params.grantId,
      deliveryId: params.deliveryId,
      targetSessionId: params.targetSessionId,
      idempotencyKey: `k-send-${params.deliveryId}`,
    })
  }

  async function createOrchestrator(
    client: MedicalSpatialClient,
    storage = new StudioAgentSessionStorage(),
  ) {
    return StudioPiAgentOrchestrator.create({
      client,
      workspaceId,
      projectId,
      studyName: "A1 Delivery Recovery Study",
      pinnedVolumeRef: volumeRef,
      pinnedSegmentationRef: segRef,
      authorizationEpoch: "epoch-a1-1",
      taskIntent: "ask",
      storage,
    })
  }

  it(
    "Scenario 4 & 5 (Real Core): fails closed on transient 503 outages (inspect/claim/runs.list) then recovers once; rejects cancelled delivery with 0 runs.create",
    async () => {
      const proj = adminClient.projects.open(projectId)

      // --- Scenario 4 against real Core ---
      let failStage: "inspect" | "claim" | "runs.list" | "none" = "inspect"
      const make503 = (stage: string) =>
        Object.assign(new Error(`Injected 503 during ${stage}`), {
          httpStatus: 503,
          code: "SERVICE_UNAVAILABLE",
          retryable: true,
        })

      const inst4 = createInstrumentedClient(adminClient, {
        onBeforeInspectDelivery: () => {
          if (failStage === "inspect") throw make503("inspectDelivery")
        },
        onBeforeClaimDelivery: () => {
          if (failStage === "claim") throw make503("claimDelivery")
        },
        onBeforeRunsList: () => {
          if (failStage === "runs.list") throw make503("runs.list")
        },
      })
      const orch4 = await createOrchestrator(inst4.client)
      await createCommentAndDispatch({
        commentId: "cmt-real-s4",
        deliveryId: "del-real-s4",
        grantId: "grant-real-s4",
        targetSessionId: orch4.sessionId,
      })

      const task4 = {
        commentId: "cmt-real-s4",
        deliveryId: "del-real-s4",
        commentGrantId: "grant-real-s4",
        intent: "ask" as const,
        observeSliceIndices: [4, 5],
      }

      await expect(orch4.executeSpatialCommentTask(task4)).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })
      expect(inst4.counts.runsCreateCalls).toBe(0)

      failStage = "claim"
      await expect(orch4.executeSpatialCommentTask(task4)).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })
      expect(inst4.counts.runsCreateCalls).toBe(0)

      failStage = "runs.list"
      await expect(orch4.executeSpatialCommentTask(task4)).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })
      expect(inst4.counts.runsCreateCalls).toBe(0)
      expect((await proj.runs.list({ deliveryId: "del-real-s4" })).items).toHaveLength(0)

      failStage = "none"
      const completed4 = await orch4.executeSpatialCommentTask(task4)
      expect(completed4.status).toBe("completed")
      expect(completed4.duplicateCoreWrites).toBe(0)
      expect(inst4.counts.runsCreateCalls).toBe(1)
      expect(inst4.counts.replyCalls).toBe(1)
      expect((await proj.runs.list({ deliveryId: "del-real-s4" })).items).toHaveLength(1)
      const inspected4 = await proj.comments.inspectDelivery("del-real-s4")
      expect(inspected4.delivery.deliveryStatus).toBe("replied")
      expect(inspected4.replies).toHaveLength(1)

      // --- Scenario 5 against real Core ---
      const inst5 = createInstrumentedClient(adminClient)
      const orch5 = await createOrchestrator(inst5.client)
      await createCommentAndDispatch({
        commentId: "cmt-real-s5",
        deliveryId: "del-real-s5",
        grantId: "grant-real-s5",
        targetSessionId: orch5.sessionId,
      })
      await proj.comments.cancelDelivery({
        deliveryId: "del-real-s5",
        reason: "Clinician cancelled request",
        idempotencyKey: "k-cancel-s5",
      })
      const cancelledOut = await orch5.executeSpatialCommentTask({
        commentId: "cmt-real-s5",
        deliveryId: "del-real-s5",
        commentGrantId: "grant-real-s5",
        intent: "ask",
        observeSliceIndices: [4, 5],
      })
      expect(cancelledOut.status).toBe("delivery_cancelled")
      expect(inst5.counts.claimDeliveryCalls).toBe(0)
      expect(inst5.counts.runsCreateCalls).toBe(0)
      expect((await proj.runs.list({ deliveryId: "del-real-s5" })).items).toHaveLength(0)
    },
    60_000,
  )

  it(
    "Scenario 6 (Real Core): dual-session reassignment (A -> B) + disconnect + sequential & concurrent duplicate wakes executes strictly once on B and zero times on A",
    async () => {
      const proj = adminClient.projects.open(projectId)
      const instA = createInstrumentedClient(adminClient)
      const instAStaleRace = createInstrumentedClient(adminClient, {
        omitInspectDelivery: true,
      })
      const instB = createInstrumentedClient(adminClient)

      const orchA = await createOrchestrator(instA.client)
      const orchB = await createOrchestrator(instB.client)

      await createCommentAndDispatch({
        commentId: "cmt-real-s6",
        deliveryId: "del-real-s6",
        grantId: "grant-real-s6",
        targetSessionId: orchA.sessionId,
      })

      // Session A disconnects before claiming; human reassigns A -> B
      const reassigned = await proj.comments.reassignDelivery({
        deliveryId: "del-real-s6",
        targetSessionId: orchB.sessionId,
        expectedTargetSessionId: orchA.sessionId,
        reason: "Session A disconnected before claiming",
        idempotencyKey: "k-reassign-s6",
      })
      expect(reassigned.reassigned).toBe(true)
      expect(reassigned.delivery.targetSessionId).toBe(orchB.sessionId)

      // Reconnect recovery queries strictly isolate pending ownership
      const recoverableA = await orchA.listRecoverableDeliveries({
        commentId: "cmt-real-s6",
      })
      const recoverableB = await orchB.listRecoverableDeliveries({
        commentId: "cmt-real-s6",
      })
      expect(recoverableA).toHaveLength(0)
      expect(recoverableB.map((item) => item.delivery.deliveryId)).toEqual([
        "del-real-s6",
      ])

      const task6 = {
        commentId: "cmt-real-s6",
        deliveryId: "del-real-s6",
        commentGrantId: "grant-real-s6",
        intent: "ask" as const,
        observeSliceIndices: [4, 5],
      }

      // Late wake hits Session A -> 0 claimDelivery, 0 runs.create, 0 replies
      const lateA = await orchA.executeSpatialCommentTask(task6)
      expect(lateA.status).toBe("reassigned_to_other_session")
      expect(lateA.targetSessionId).toBe(orchB.sessionId)
      expect(instA.counts.claimDeliveryCalls).toBe(0)
      expect(instA.counts.runsCreateCalls).toBe(0)
      expect(instA.counts.replyCalls).toBe(0)

      // Even if Session A raced directly into claimDelivery without inspectDelivery -> Core 409 -> 0 runs.create
      const orchAStale = await StudioPiAgentOrchestrator.restartFromSnapshot({
        snapshot: orchA.storage.exportSnapshot(),
        sessionId: orchA.sessionId,
        client: instAStaleRace.client,
        workspaceId,
        projectId,
        studyName: "A1 Delivery Recovery Study",
        pinnedVolumeRef: volumeRef,
        pinnedSegmentationRef: segRef,
        taskIntent: "ask",
      })
      const staleRaceA = await orchAStale.executeSpatialCommentTask(task6)
      expect(staleRaceA.status).toBe("reassigned_to_other_session")
      expect(staleRaceA.targetSessionId).toBe(orchB.sessionId)
      expect(instAStaleRace.counts.claimDeliveryCalls).toBe(1)
      expect(instAStaleRace.counts.runsCreateCalls).toBe(0)
      expect(instAStaleRace.counts.replyCalls).toBe(0)

      // Concurrent duplicate wakes on Session B via Promise.all
      const [concB1, concB2] = await Promise.all([
        orchB.executeSpatialCommentTask(task6),
        orchB.executeSpatialCommentTask(task6),
      ])
      expect([concB1.status, concB2.status].sort()).toEqual([
        "completed",
        "deduplicated",
      ])
      const completedB = concB1.status === "completed" ? concB1 : concB2
      expect(completedB.duplicateCoreWrites).toBe(0)

      // Sequential duplicate wake on Session B (including same sessionId restarted with wiped local handledDeliveries cache!)
      const seqBLocal = await orchB.executeSpatialCommentTask(task6)
      expect(seqBLocal.status).toBe("deduplicated")

      const wipedSnapB = {
        ...orchB.storage.exportSnapshot(),
        handledDeliveries: {},
      }
      const orchBColdReplay = await StudioPiAgentOrchestrator.restartFromSnapshot({
        snapshot: wipedSnapB,
        sessionId: orchB.sessionId,
        client: instB.client,
        workspaceId,
        projectId,
        studyName: "A1 Delivery Recovery Study",
        pinnedVolumeRef: volumeRef,
        pinnedSegmentationRef: segRef,
        authorizationEpoch: "epoch-a1-1",
        taskIntent: "ask",
      })
      expect(orchBColdReplay.sessionId).toBe(orchB.sessionId)
      const seqBRemote = await orchBColdReplay.executeSpatialCommentTask(task6)
      expect(seqBRemote.status).toBe("already_replied")
      expect(seqBRemote.existingReplyId).toBe(completedB.replyId)
      expect(seqBRemote.observedSlices).toEqual([])

      // Authoritative Core SQLite assertions: 1 claim receipt, 1 run, 1 reply, 0 duplicate writes
      expect(instB.counts.runsCreateCalls).toBe(1)
      expect(instB.counts.replyCalls).toBe(1)
      const coreRuns = await proj.runs.list({ deliveryId: "del-real-s6" })
      expect(coreRuns.items).toHaveLength(1)
      const inspected = await proj.comments.inspectDelivery("del-real-s6")
      expect(inspected.delivery.deliveryStatus).toBe("replied")
      expect(inspected.delivery.claimedBySessionId).toBe(orchB.sessionId)
      expect(inspected.claimReceipt?.operationId).toBe(
        inspected.delivery.claimOperationId,
      )
      expect(inspected.replies).toHaveLength(1)

      // Late wake on Session A after B replied -> already_replied, 0 runs.create
      const lateAAfterReply = await orchA.executeSpatialCommentTask(task6)
      expect(lateAAfterReply.status).toBe("already_replied")
      expect(lateAAfterReply.existingReplyId).toBe(completedB.replyId)
      expect(instA.counts.runsCreateCalls).toBe(0)
    },
    60_000,
  )

  it(
    "Scenario 7 (Real Core): dual-session concurrent unassigned claim race (same actorId, different sessionIds) has strictly 1 winner and 1 loser with 0 IDEMPOTENCY_CONFLICT",
    async () => {
      const proj = adminClient.projects.open(projectId)

      // 2-party barrier after inspectDelivery so both sessions genuinely collide at Core claimDelivery!
      let arrived = 0
      let releaseBarrier!: () => void
      const barrier = new Promise<void>((resolveBarrier) => {
        releaseBarrier = resolveBarrier
      })
      const waitAtBarrier = async () => {
        arrived += 1
        if (arrived >= 2) releaseBarrier()
        await barrier
      }

      // Both A and B use the exact same adminClient token -> IDENTICAL actorId ("cli-local-operator")!
      const instA = createInstrumentedClient(adminClient, {
        onAfterInspectDelivery: waitAtBarrier,
      })
      const instB = createInstrumentedClient(adminClient, {
        onAfterInspectDelivery: waitAtBarrier,
      })
      const orchA = await createOrchestrator(instA.client)
      const orchB = await createOrchestrator(instB.client)
      expect(orchA.sessionId).not.toBe(orchB.sessionId)

      await createCommentAndDispatch({
        commentId: "cmt-real-s7",
        deliveryId: "del-real-s7",
        grantId: "grant-real-s7",
        targetSessionId: null, // unassigned!
      })

      const task7 = {
        commentId: "cmt-real-s7",
        deliveryId: "del-real-s7",
        commentGrantId: "grant-real-s7",
        intent: "ask" as const,
        observeSliceIndices: [4, 5],
      }

      const [outA, outB] = await Promise.all([
        orchA.executeSpatialCommentTask(task7),
        orchB.executeSpatialCommentTask(task7),
      ])

      const outcomes = [
        { sessionId: orchA.sessionId, out: outA, counts: instA.counts },
        { sessionId: orchB.sessionId, out: outB, counts: instB.counts },
      ]
      const winners = outcomes.filter((x) => x.out.status === "completed")
      const losers = outcomes.filter(
        (x) =>
          x.out.status === "claimed_by_other_session" ||
          x.out.status === "already_replied",
      )

      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)
      const winner = winners[0]!
      const loser = losers[0]!

      // Both sessions genuinely attempted claimDelivery at Core (race collision, zero IDEMPOTENCY_CONFLICT)
      expect(instA.counts.claimDeliveryCalls).toBe(1)
      expect(instB.counts.claimDeliveryCalls).toBe(1)
      expect(winner.counts.runsCreateCalls).toBe(1)
      expect(winner.counts.replyCalls).toBe(1)
      expect(winner.out.duplicateCoreWrites).toBe(0)
      expect(loser.counts.runsCreateCalls).toBe(0)
      expect(loser.counts.replyCalls).toBe(0)
      expect(loser.out.claimedBySessionId).toBe(winner.sessionId)
      expect(loser.out.observedSlices).toEqual([])

      // Real Core SQLite truth
      const coreRuns = await proj.runs.list({ deliveryId: "del-real-s7" })
      expect(coreRuns.items).toHaveLength(1)
      const inspected = await proj.comments.inspectDelivery("del-real-s7")
      expect(inspected.delivery.deliveryStatus).toBe("replied")
      expect(inspected.delivery.claimedBySessionId).toBe(winner.sessionId)
      expect(inspected.replies).toHaveLength(1)
    },
    60_000,
  )

  it(
    "Scenario 8 (Real Core): claimed-before-disconnect reassign does not clobber A, B produces 0 runs.create, and A reconnects via self-reclaim to complete cleanly",
    async () => {
      const proj = adminClient.projects.open(projectId)

      // Session A claims delivery, then disconnects right after claim (simulated by transient 503 on runs.list)
      let disconnectAfterClaim = true
      const instA1 = createInstrumentedClient(adminClient, {
        onBeforeRunsList: () => {
          if (disconnectAfterClaim) {
            throw Object.assign(new Error("Session A disconnected right after claim"), {
              httpStatus: 503,
              code: "SERVICE_UNAVAILABLE",
              retryable: true,
            })
          }
        },
      })
      const instB = createInstrumentedClient(adminClient)

      const orchA1 = await createOrchestrator(instA1.client)
      const orchB = await createOrchestrator(instB.client)

      await createCommentAndDispatch({
        commentId: "cmt-real-s8",
        deliveryId: "del-real-s8",
        grantId: "grant-real-s8",
        targetSessionId: orchA1.sessionId,
      })

      const task8 = {
        commentId: "cmt-real-s8",
        deliveryId: "del-real-s8",
        commentGrantId: "grant-real-s8",
        intent: "ask" as const,
        observeSliceIndices: [4, 5],
      }

      // A claims on Core, then disconnects before runs.create
      await expect(orchA1.executeSpatialCommentTask(task8)).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })
      expect(instA1.counts.claimDeliveryCalls).toBe(1)
      expect(instA1.counts.runsCreateCalls).toBe(0)

      const beforeReassign = await proj.comments.inspectDelivery("del-real-s8")
      expect(beforeReassign.delivery.deliveryStatus).toBe("claimed")
      expect(beforeReassign.delivery.claimedBySessionId).toBe(orchA1.sessionId)
      const originalClaimOpId = beforeReassign.delivery.claimOperationId
      expect(originalClaimOpId).toBeTruthy()

      // While A is disconnected, human attempts reassignDelivery(A -> B) -> Core returns already_claimed without clobbering!
      const reassignRes = await proj.comments.reassignDelivery({
        deliveryId: "del-real-s8",
        targetSessionId: orchB.sessionId,
        reason: "Tried reassign while A disconnected",
        idempotencyKey: "k-reassign-s8",
      })
      expect(reassignRes.reassigned).toBe(false)
      expect(reassignRes.outcome).toBe("already_claimed")
      expect(reassignRes.existingProgress?.claimedBySessionId).toBe(
        orchA1.sessionId,
      )

      // B wakes up -> sees claimed_by_other_session, 0 claimDelivery, 0 runs.create, 0 replies
      expect(
        await orchB.listRecoverableDeliveries({ commentId: "cmt-real-s8" }),
      ).toHaveLength(0)
      const outB = await orchB.executeSpatialCommentTask(task8)
      expect(outB.status).toBe("claimed_by_other_session")
      expect(outB.claimedBySessionId).toBe(orchA1.sessionId)
      expect(instB.counts.claimDeliveryCalls).toBe(0)
      expect(instB.counts.runsCreateCalls).toBe(0)
      expect(instB.counts.replyCalls).toBe(0)

      // A reconnects from its persisted session snapshot -> discovers its claimed delivery -> self-reclaims & completes!
      disconnectAfterClaim = false
      const instA2 = createInstrumentedClient(adminClient)
      const orchA2 = await StudioPiAgentOrchestrator.restartFromSnapshot({
        snapshot: orchA1.storage.exportSnapshot(),
        sessionId: orchA1.sessionId,
        client: instA2.client,
        workspaceId,
        projectId,
        studyName: "A1 Delivery Recovery Study",
        pinnedVolumeRef: volumeRef,
        pinnedSegmentationRef: segRef,
        taskIntent: "ask",
      })

      const recoverableA2 = await orchA2.listRecoverableDeliveries({
        commentId: "cmt-real-s8",
      })
      expect(recoverableA2.map((item) => item.delivery.deliveryId)).toEqual([
        "del-real-s8",
      ])
      expect(recoverableA2[0]?.delivery.deliveryStatus).toBe("claimed")

      const outA2 = await orchA2.executeSpatialCommentTask(task8)
      expect(outA2.status).toBe("completed")
      expect(outA2.duplicateCoreWrites).toBe(0)
      expect(instA2.counts.runsCreateCalls).toBe(1)
      expect(instA2.counts.replyCalls).toBe(1)

      // Core SQLite truth: same original claim receipt, 1 run, 1 reply
      const afterComplete = await proj.comments.inspectDelivery("del-real-s8")
      expect(afterComplete.delivery.deliveryStatus).toBe("replied")
      expect(afterComplete.delivery.claimedBySessionId).toBe(orchA1.sessionId)
      expect(afterComplete.delivery.claimOperationId).toBe(originalClaimOpId)
      expect(afterComplete.replies).toHaveLength(1)
      expect((await proj.runs.list({ deliveryId: "del-real-s8" })).items).toHaveLength(1)
    },
    60_000,
  )
})

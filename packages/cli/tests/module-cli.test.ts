import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import {
  type LiverRemnantAbRunRecord,
  runLiverRemnantAb,
} from "@medical-spatial/study-modules"
import { afterEach, describe, expect, it } from "vitest"
import { runMedicalCli } from "../src/index.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const SERVER_MANAGER_URL = new URL(
  `file:///${resolve(REPO_ROOT, "apps", "server", "dist", "service-manager.js").replaceAll("\\", "/")}`,
).href

interface OwnedServiceLike {
  readonly baseUrl: string
  readonly stop: () => Promise<void>
}

const tempDirs: string[] = []
const runningServices: OwnedServiceLike[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function resolveVenvPython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function makeCaptureIo(env?: NodeJS.ProcessEnv) {
  let stdout = ""
  let stderr = ""
  return {
    io: {
      stdout: (chunk: string) => {
        stdout += chunk
      },
      stderr: (chunk: string) => {
        stderr += chunk
      },
      env: env ?? {},
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  }
}

function hasLeakedPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some((item) => hasLeakedPath(item))
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      hasLeakedPath(v),
    )
  }
  return false
}

function generateFixtures(outDir: string) {
  mkdirSync(outDir, { recursive: true })
  const maskDir = join(outDir, "masks")
  mkdirSync(maskDir, { recursive: true })
  const py = `
import pathlib, SimpleITK as sitk, numpy as np
out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"
def w(arr, p):
    img = sitk.GetImageFromArray(arr)
    img.SetSpacing((1.0, 1.0, 2.0))
    img.SetOrigin((0.0, 0.0, 0.0))
    img.SetDirection((1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0))
    sitk.WriteImage(img, str(p))
ct = np.full((6, 10, 12), -1000, dtype=np.int16)
ct[1:5, 2:8, 2:10] = 60
w(ct, out_dir / "ct.nii.gz")
whole = np.zeros((6, 10, 12), dtype=np.uint8)
whole[1:5, 2:8, 2:10] = 1
w(whole, mask_dir / "whole.nii.gz")
ref = np.zeros((6, 10, 12), dtype=np.uint8)
ref[1:5, 2:8, 2:6] = 1
w(ref, mask_dir / "ref.nii.gz")
les1 = np.zeros((6, 10, 12), dtype=np.uint8)
les1[2:4, 3:6, 3:5] = 1
w(les1, mask_dir / "les1.nii.gz")
les2 = np.zeros((6, 10, 12), dtype=np.uint8)
les2[2:4, 3:6, 4:7] = 1
w(les2, mask_dir / "les2.nii.gz")
`
  execFileSync(resolveVenvPython(), ["-c", py], { cwd: ENGINE_DIR, stdio: "pipe" })
  return { volumePath: join(outDir, "ct.nii.gz"), maskDir }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    await runningServices.pop()?.stop()
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient Windows cleanup
    }
  }
})

describe("medical module CLI (list, run liver.remnant-ab, A/B swap & SDK parity)", () => {
  it("lists study modules offline via `medical module list --json` and rejects unknown module cleanly", async () => {
    const cap = makeCaptureIo()
    const code = await runMedicalCli(["module", "list", "--json"], cap.io)
    expect(code).toBe(0)
    expect(cap.getStderr()).toBe("")
    const json = JSON.parse(cap.getStdout()) as {
      ok: boolean
      operationId: string
      data: { modules: Array<{ moduleId: string; version: string }>; count: number }
    }
    expect(json.ok).toBe(true)
    expect(json.operationId).toBe("module.list")
    expect(json.data.count).toBeGreaterThanOrEqual(1)
    expect(json.data.modules.some((m) => m.moduleId === "liver.remnant-ab")).toBe(
      true,
    )
    expect(hasLeakedPath(json)).toBe(false)

    // Unknown module fails with exit code 2 (INVALID_ARGUMENT) and strict JSON stdout
    const capBad = makeCaptureIo({
      MS_SERVICE_URL: "http://127.0.0.1:43199",
      MS_TOKEN: "dummy",
      MS_WORKSPACE_ID: "ws-1",
      MS_PROJECT_ID: "proj-1",
    })
    const badCode = await runMedicalCli(
      ["module", "run", "unknown.module", "--json"],
      capBad.io,
    )
    expect(badCode).toBe(2)
    const badJson = JSON.parse(capBad.getStdout()) as {
      ok: boolean
      error: { code: string }
    }
    expect(badJson.ok).toBe(false)
    expect(badJson.error.code).toBe("INVALID_ARGUMENT")
    expect(capBad.getStderr()).toContain("INVALID_ARGUMENT")
  })

  it("fails closed on empty CSV tokens, malformed JSON fields, and invalid persist/onPlaneSide/segmentIds", async () => {
    const dummyEnv: NodeJS.ProcessEnv = {
      MS_SERVICE_URL: "http://127.0.0.1:43199",
      MS_TOKEN: "dummy",
      MS_WORKSPACE_ID: "ws-1",
      MS_PROJECT_ID: "proj-1",
    }

    const expectInvalidArg = async (args: string[]) => {
      const cap = makeCaptureIo(dummyEnv)
      const code = await runMedicalCli(
        ["module", "run", "liver.remnant-ab", ...args, "--json"],
        cap.io,
      )
      expect(code).toBe(2)
      const out = JSON.parse(cap.getStdout()) as {
        ok: boolean
        error: { code: string }
      }
      expect(out.ok).toBe(false)
      expect(out.error.code).toBe("INVALID_ARGUMENT")
    }

    // Empty CSV tokens must NOT be coerced to 0
    await expectInvalidArg([
      "--volume", "vol-1@1",
      "--segmentation", "seg-1@1",
      "--whole-liver", "whole",
      "--reference-remnant", "ref",
      "--origin", "1,,3",
      "--normal", "-1,0,0",
    ])
    await expectInvalidArg([
      "--volume", "vol-1@1",
      "--segmentation", "seg-1@1",
      "--whole-liver", "whole",
      "--reference-remnant", "ref",
      "--origin", "1,2,3",
      "--normal", ",,1",
    ])
    await expectInvalidArg([
      "--volume", "vol-1@1",
      "--segmentation", "seg-1@1",
      "--whole-liver", "whole",
      "--reference-remnant", "ref",
      "--origin", "1,2,3",
      "--normal", "-1,0,0",
      "--tolerance-mm", "",
    ])

    // Malformed JSON spec fields must fail closed (never silently dropped or coerced)
    const baseSpec = {
      volumeRef: "vol-1@1",
      wholeLiver: { segmentation: "seg-1@1", segmentIds: ["whole"] },
      planA: { kind: "reference-mask", segmentation: "seg-1@1", segmentIds: ["ref"] },
      planB: {
        kind: "plane",
        planeOriginLPS: [1, 2, 3],
        planeNormalLPS: [-1, 0, 0],
        remnantSide: "positive",
      },
    }

    await expectInvalidArg([
      "--spec-json",
      JSON.stringify({ ...baseSpec, persist: "false" }),
    ])
    await expectInvalidArg([
      "--spec-json",
      JSON.stringify({
        ...baseSpec,
        planB: { ...baseSpec.planB, onPlaneSide: "both" },
      }),
    ])
    await expectInvalidArg([
      "--spec-json",
      JSON.stringify({
        ...baseSpec,
        planB: { ...baseSpec.planB, planeToleranceMm: "0.1" },
      }),
    ])
    await expectInvalidArg([
      "--spec-json",
      JSON.stringify({
        ...baseSpec,
        wholeLiver: { segmentation: "seg-1@1", segmentIds: ["whole", 123] },
      }),
    ])
    await expectInvalidArg([
      "--spec-json",
      JSON.stringify({
        ...baseSpec,
        idempotencyKeyPrefix: "C:\\Users\\alice\\key",
      }),
    ])
  })

  it("runs `medical module run liver.remnant-ab --json` against live Core with bit-for-bit SDK parity & exact A/B swap sign flip", async () => {
    const fixtureDir = makeTempDir("cli-mod-fix-")
    const wsDir = makeTempDir("cli-mod-ws-")
    const fixtures = generateFixtures(fixtureDir)
    const workspaceId = "ws-cli-module-test"
    const token = "cli-module-secret-token"

    const mod = (await import(SERVER_MANAGER_URL)) as {
      ensureWorkspaceService: (
        opts: Record<string, unknown>,
      ) => Promise<OwnedServiceLike>
    }
    const svc = await mod.ensureWorkspaceService({
      workspaceId,
      workspaceDir: wsDir,
      hostName: "cli-module-host",
      mode: "standalone",
      port: 0,
      allowedImportRoots: [fixtureDir],
      persistentWorker: true,
      initialCredentials: [
        {
          principal: {
            schemaVersion: 1,
            actorId: "cli-mod-researcher",
            actorType: "human",
            principalKind: "cli",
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
          token,
        },
      ],
    })
    runningServices.push(svc)

    const client = createClient({
      baseUrl: svc.baseUrl,
      token,
      workspaceId,
    })
    const projCreated = await client.projects.create({
      name: "CLI Module Parity Project",
      idempotencyKey: "cli-mod-proj-1",
    })
    const projectId = projCreated.project.projectId
    const project = client.projects.open(projectId)

    const volRes = await project.nifti.importVolume({
      source: { kind: "path", path: fixtures.volumePath },
      name: "CLI Liver CT",
      idempotencyKey: "cli-mod-vol-1",
    })
    const segRes = await project.nifti.importMask({
      referenceVolume: volRes.volume,
      source: { kind: "path", path: fixtures.maskDir },
      name: "CLI Liver Mask",
      segments: [
        { segmentId: "whole", label: "Liver", fileName: "whole.nii.gz" },
        { segmentId: "ref", label: "Liver Remnant", fileName: "ref.nii.gz" },
        { segmentId: "les1", label: "Tumor_1", fileName: "les1.nii.gz" },
        { segmentId: "les2", label: "Tumor_2", fileName: "les2.nii.gz" },
      ],
      idempotencyKey: "cli-mod-seg-1",
    })

    const env: NodeJS.ProcessEnv = {
      MS_SERVICE_URL: svc.baseUrl,
      MS_TOKEN: token,
      MS_WORKSPACE_ID: workspaceId,
      MS_PROJECT_ID: projectId,
    }
    const volStr = `${volRes.volume.id}@${volRes.volume.revision}`
    const segStr = `${segRes.segmentation.id}@${segRes.segmentation.revision}`

    // 1. Direct SDK run
    const sdkRun = await runLiverRemnantAb(project, {
      volumeRef: volRes.volume,
      wholeLiver: { segmentation: segRes.segmentation, segmentIds: ["whole"] },
      lesions: {
        segmentation: segRes.segmentation,
        segmentIds: ["les1", "les2"],
      },
      planA: {
        kind: "reference-mask",
        segmentation: segRes.segmentation,
        segmentIds: ["ref"],
      },
      planB: {
        kind: "plane",
        planeOriginLPS: [6.5, 0, 0],
        planeNormalLPS: [-1, 0, 0],
        remnantSide: "positive",
      },
      idempotencyKeyPrefix: "sdk-parity-ab",
    })

    // 2. CLI run via ergonomic flags -> bit-for-bit numeric parity with SDK!
    const capCli = makeCaptureIo(env)
    const cliCode = await runMedicalCli(
      [
        "module",
        "run",
        "liver.remnant-ab",
        "--project",
        projectId,
        "--volume",
        volStr,
        "--segmentation",
        segStr,
        "--whole-liver",
        "whole",
        "--reference-remnant",
        "ref",
        "--lesions",
        "les1,les2",
        "--origin",
        "6.5,0,0",
        "--normal",
        "-1,0,0",
        "--remnant-side",
        "positive",
        "--idempotency-key",
        "cli-parity-ab",
        "--json",
      ],
      capCli.io,
    )
    expect(cliCode).toBe(0)
    expect(capCli.getStderr()).toBe("")
    const cliOut = JSON.parse(capCli.getStdout()) as {
      ok: boolean
      operationId: string
      data: LiverRemnantAbRunRecord
    }
    expect(cliOut.ok).toBe(true)
    expect(cliOut.operationId).toBe("module.run.liver.remnant-ab")
    expect(hasLeakedPath(cliOut)).toBe(false)
    expect(capCli.getStdout()).not.toContain(token)

    // Exact bit-for-bit numeric parity between CLI and SDK!
    expect(cliOut.data.results.wholeLiverVolumeMm3).toBe(
      sdkRun.results.wholeLiverVolumeMm3,
    )
    expect(cliOut.data.results.lesionTotalVolumeMm3).toBe(
      sdkRun.results.lesionTotalVolumeMm3,
    )
    expect(cliOut.data.results.planA.remnantVolumeMl).toBe(
      sdkRun.results.planA.remnantVolumeMl,
    )
    expect(cliOut.data.results.planB.remnantVolumeMl).toBe(
      sdkRun.results.planB.remnantVolumeMl,
    )
    expect(cliOut.data.results.deltaBMinusA).toEqual(sdkRun.results.deltaBMinusA)

    // 3. CLI run via --input <jsonFile> with --swap-ab -> exact sign flip!
    const specFile = join(fixtureDir, "liver-spec.json")
    writeFileSync(
      specFile,
      JSON.stringify({
        volumeRef: volRes.volume,
        wholeLiver: { segmentation: segRes.segmentation, segmentIds: ["whole"] },
        lesions: {
          segmentation: segRes.segmentation,
          segmentIds: ["les1", "les2"],
        },
        planA: {
          kind: "reference-mask",
          segmentation: segRes.segmentation,
          segmentIds: ["ref"],
        },
        planB: {
          kind: "plane",
          planeOriginLPS: [6.5, 0, 0],
          planeNormalLPS: [-1, 0, 0],
          remnantSide: "positive",
        },
      }),
      "utf8",
    )

    const capSwapped = makeCaptureIo(env)
    const swapCode = await runMedicalCli(
      [
        "module",
        "run",
        "liver.remnant-ab",
        "--input",
        specFile,
        "--swap-ab",
        "--idempotency-key",
        "cli-parity-ba",
        "--json",
      ],
      capSwapped.io,
    )
    expect(swapCode).toBe(0)
    const swappedOut = JSON.parse(capSwapped.getStdout()) as {
      ok: boolean
      data: LiverRemnantAbRunRecord
    }
    expect(hasLeakedPath(swappedOut)).toBe(false)
    const norm = (n: number) => (Object.is(n, -0) || n === 0 ? 0 : n)
    for (const k of Object.keys(cliOut.data.results.deltaBMinusA) as Array<
      keyof typeof cliOut.data.results.deltaBMinusA
    >) {
      expect(swappedOut.data.results.deltaBMinusA[k]).toBe(
        norm(-cliOut.data.results.deltaBMinusA[k]),
      )
    }

    // 4. Explicit CLI flags override --input JSON spec + empty lesions segmentIds[] accepted cleanly!
    const overrideSpecFile = join(fixtureDir, "liver-override-spec.json")
    writeFileSync(
      overrideSpecFile,
      JSON.stringify({
        volumeRef: volRes.volume,
        wholeLiver: { segmentation: segRes.segmentation, segmentIds: ["whole"] },
        lesions: { segmentation: segRes.segmentation, segmentIds: [] },
        planA: {
          kind: "reference-mask",
          segmentation: segRes.segmentation,
          segmentIds: ["ref"],
        },
        planB: {
          kind: "plane",
          planeOriginLPS: [6.5, 0, 0],
          planeNormalLPS: [-1, 0, 0],
          remnantSide: "positive",
        },
      }),
      "utf8",
    )

    const capOverride = makeCaptureIo(env)
    const overrideCode = await runMedicalCli(
      [
        "module",
        "run",
        "liver.remnant-ab",
        "--input",
        overrideSpecFile,
        "--segmentation",
        segStr,
        "--reference-remnant",
        "whole",
        "--origin",
        "6.5,0,0",
        "--normal",
        "-1,0,0",
        "--remnant-side",
        "negative",
        "--no-persist",
        "--json",
      ],
      capOverride.io,
    )
    expect(overrideCode).toBe(0)
    const overrideOut = JSON.parse(capOverride.getStdout()) as {
      ok: boolean
      data: LiverRemnantAbRunRecord
    }
    expect(overrideOut.ok).toBe(true)
    expect(overrideOut.data.results.lesionBound).toBe(false)
    // CLI --reference-remnant whole overrode spec.planA ("ref") -> 100% of whole liver!
    expect(overrideOut.data.results.planA.remnantFractionPct).toBeCloseTo(100, 6)
    // CLI --remnant-side negative overrode spec.planB ("positive")!
    expect(overrideOut.data.results.planB.remnantSide).toBe("negative")
    expect(overrideOut.data.recordArtifactRef).toBeUndefined()

    // 5. `medical module runs --json` lists all 3 persisted runs cleanly
    const capRuns = makeCaptureIo(env)
    const runsCode = await runMedicalCli(
      ["module", "runs", "--module", "liver.remnant-ab", "--json"],
      capRuns.io,
    )
    expect(runsCode).toBe(0)
    const runsOut = JSON.parse(capRuns.getStdout()) as {
      ok: boolean
      data: { runs: LiverRemnantAbRunRecord[]; count: number }
    }
    expect(runsOut.ok).toBe(true)
    expect(runsOut.data.count).toBe(3)
    expect(hasLeakedPath(runsOut)).toBe(false)
  }, 120_000)
})

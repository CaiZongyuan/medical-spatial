import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  PROJECT_PACKAGE_FORMAT_ID,
  ProjectBundleVerifyReportSchema,
  ProjectExportOutputSchema,
  ProjectInspectExportOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  createClient,
  verifyProjectBundleStream,
} from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  type OwnedWorkspaceService,
  ensureWorkspaceService,
} from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

const tempDirs: string[] = []
const runningServices: OwnedWorkspaceService[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function hasAnyLocalPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some(hasAnyLocalPath)
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(hasAnyLocalPath)
  }
  return false
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const cleanEnv = { ...process.env }
    delete cleanEnv.MS_SERVICE_URL
    delete cleanEnv.MS_TOKEN
    delete cleanEnv.MS_WORKSPACE_ID
    delete cleanEnv.MS_PROJECT_ID
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...cleanEnv, ...(env ?? {}) },
      },
    )
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }
  }
}

function sampleGrid() {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient" as const,
      frameId: "frame-api-001",
      dicomFrameOfReferenceUID: "1.2.840.10008.77.1.1",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [4, 4, 2] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    try {
      await svc.stop()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe("MS-54 (PROJ-02.a): HTTP / SDK / CLI Project Export Parity & D03 Authorization", () => {
  it("supports REST, SDK, and CLI project export + 100% offline CLI verify-bundle + enforces D03 auth-before-idempotency and download ACLs", async () => {
    const wsDir = makeTempDir("ms54-api-ws-")
    const outDir = makeTempDir("ms54-api-out-")
    const workspaceId = "ws-ms54-api"
    const projectMain = "proj-main"
    const projectOther = "proj-other"

    const started = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "ms54-test-host",
      port: 0,
      initialCredentials: [
        {
          principal: {
            actorId: "owner-alice",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectMain, projectOther],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.COMMENT_READ,
              SERVICE_PERMISSIONS.COMMENT_WRITE,
              SERVICE_PERMISSIONS.COMMENT_DISPATCH,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
            ],
          },
        },
        {
          principal: {
            actorId: "viewer-no-export",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectMain],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "other-project-owner",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectOther],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "seg-restricted-user",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectMain],
            allowedSegments: ["seg-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })
    expect(started.isOwner).toBe(true)
    if (!started.isOwner) return
    runningServices.push(started)

    const ownerToken = started.issuedCredentials[0].token
    const viewerToken = started.issuedCredentials[1].token
    const otherProjToken = started.issuedCredentials[2].token
    const segRestrictedToken = started.issuedCredentials[3].token

    // Seed projectMain with volume, segmentation, scene, comment, and comment grant
    const store = started.workspaceRegistry.getMountedWorkspace(workspaceId).store
    store.createProject({ projectId: projectMain, name: "Neuro & Liver Portable Case" })
    store.createProject({ projectId: projectOther, name: "Unrelated Project" })

    const volBytes = new Uint8Array(64)
    volBytes.fill(7)
    const vol = store.putVolume({
      projectId: projectMain,
      artifactId: "vol-main-01",
      name: "CT Main Volume",
      actorId: "owner-alice",
      idempotencyKey: "seed-vol-1",
      grid: sampleGrid(),
      bytes: volBytes,
      metadata: {
        license: "CC-BY-4.0",
        localScratch: "D:\\Users\\alice\\temp\\raw.dcm",
      },
    })
    const scene = store.putArtifact({
      projectId: projectMain,
      artifactId: "scene-main-01",
      kind: "scene",
      name: "Main Entry Scene",
      actorId: "owner-alice",
      idempotencyKey: "seed-scene-1",
      operationName: "scene.save",
      bytes: Buffer.from(JSON.stringify({ layout: "mpr" }), "utf8"),
      mediaType: "application/json",
      assetRole: "scene-json",
      spatial: sampleGrid().spatial,
      sources: [{ id: vol.revision.id, revision: vol.revision.revision }],
      payload: { schemaVersion: SCHEMA_VERSION, kind: "scene", layout: "mpr" },
    })
    const cmt = store.createComment({
      projectId: projectMain,
      commentId: "cmt-api-01",
      volume: { id: vol.revision.id, revision: vol.revision.revision },
      target: null,
      segmentIds: [],
      frameId: "frame-api-001",
      anchor: {
        kind: "point",
        pointLPS: [1, 2, 0],
        voxelIjk: [1, 2, 0],
        continuousVoxelIjk: [1, 2, 0],
        sliceIndex: 0,
        plane: "axial",
        matchedVoxelCount: 1,
        voxelSetSha256: createHash("sha256").update("1,2,0").digest("hex"),
      },
      observation: null,
      message: "Baseline review landmark",
      actorId: "owner-alice",
      idempotencyKey: "seed-cmt-1",
      inputHash: createHash("sha256").update("seed-cmt-1").digest("hex"),
      buildOutput: (c) => ({ comment: c }),
    })
    const grant = store.createCommentGrant({
      projectId: projectMain,
      commentId: cmt.comment.commentId,
      grantId: "grant-api-01",
      deliveryId: "deliv-api-01",
      intent: "ask",
      targetSessionId: "sess-api-agent-1",
      target: null,
      baseApprovedAtGrant: null,
      allowedSegments: [],
      roiIjk: null,
      roiBoundsLPS: null,
      roiPolygon: null,
      allowedOperations: ["obs.imageSlice", "comment.reply"],
      allowMaskWrite: false,
      allowDraftCreate: false,
      allowSubmitReview: false,
      actorId: "owner-alice",
      idempotencyKey: "seed-grant-1",
      inputHash: createHash("sha256").update("seed-grant-1").digest("hex"),
      buildOutput: (c, g, d) => ({ comment: c, grant: g, delivery: d }),
    })

    // Issue a commentGrant-scoped credential!
    const grantCred = started.authManager.issueCredential({
      principal: {
        actorId: "agent-grant-scoped",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: [projectMain],
        commentGrantId: grant.grant.grantId,
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    })

    // 1. Export via REST convenience route POST /v1/projects/:projectId/export
    const restIdemKey = "rest-proj-export-001"
    const restRes = await fetch(
      `${started.baseUrl}/v1/projects/${projectMain}/export`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": restIdemKey,
        },
        body: JSON.stringify({
          workspaceId,
          exportId: "exp-rest-001",
        }),
      },
    )
    expect(restRes.status).toBe(202)
    const restBody = (await restRes.json()) as { ok: boolean; jobId: string }
    expect(restBody.ok).toBe(true)

    const ownerClient = createClient({
      baseUrl: started.baseUrl,
      token: ownerToken,
      workspaceId,
      projectId: projectMain,
    })
    const restJob = await ownerClient.waitForJob(restBody.jobId, { workspaceId })
    expect(restJob.status).toBe("succeeded")
    const restOut = ProjectExportOutputSchema.parse(restJob.result)
    expect(restOut.format).toBe(PROJECT_PACKAGE_FORMAT_ID)
    expect(restOut.entrySceneRef).toEqual({
      id: scene.revision.id,
      revision: scene.revision.revision,
    })
    expect(hasAnyLocalPath(restOut)).toBe(false)

    // Inspect via REST GET /v1/projects/:projectId/exports/:exportId
    const inspectRestRes = await fetch(
      `${started.baseUrl}/v1/projects/${projectMain}/exports/exp-rest-001?workspaceId=${workspaceId}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )
    expect(inspectRestRes.status).toBe(200)
    const inspectRestJson = (await inspectRestRes.json()) as {
      ok: boolean
      data: unknown
    }
    const inspectedRecord = ProjectInspectExportOutputSchema.parse(
      inspectRestJson.data,
    )
    expect(inspectedRecord.exportId).toBe("exp-rest-001")
    expect(hasAnyLocalPath(inspectedRecord)).toBe(false)

    // 2. D03 Auth-Before-Idempotency: unauthorized principals MUST get 403 PERMISSION_DENIED
    //    even if they reuse the owner's idempotencyKey!
    const forbiddenPrincipals = [
      { label: "non-export viewer", token: viewerToken },
      { label: "cross-project owner", token: otherProjToken },
      { label: "commentGrant-scoped agent", token: grantCred.token },
      { label: "segment-restricted principal", token: segRestrictedToken },
    ]
    for (const fp of forbiddenPrincipals) {
      const deniedExport = await fetch(
        `${started.baseUrl}/v1/projects/${projectMain}/export`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${fp.token}`,
            "Content-Type": "application/json",
            "Idempotency-Key": restIdemKey,
          },
          body: JSON.stringify({ workspaceId, exportId: "exp-rest-001" }),
        },
      )
      expect(deniedExport.status, `expected 403 for ${fp.label}`).toBe(403)
      const deniedJson = (await deniedExport.json()) as {
        ok: boolean
        error: { code: string }
      }
      expect(deniedJson.ok).toBe(false)
      expect(deniedJson.error.code).toBe("PERMISSION_DENIED")

      // Also verify unauthorized principals CANNOT download the published project bundle asset!
      const deniedAsset = await fetch(
        `${started.baseUrl}/v1/assets/${restOut.packageAsset.assetId}?workspaceId=${workspaceId}&projectId=${projectMain}`,
        { headers: { Authorization: `Bearer ${fp.token}` } },
      )
      expect(deniedAsset.status, `expected 403 asset download for ${fp.label}`).toBe(403)
    }

    // 3. SDK project.export + idempotency replay + SDK offline stream verification
    const sdkExport1 = await ownerClient.projects.open(projectMain).export({
      exportId: "exp-sdk-001",
      idempotencyKey: "sdk-idem-001",
    })
    expect(sdkExport1.replayed).toBe(false)
    expect(sdkExport1.output.exportId).toBe("exp-sdk-001")

    const sdkExportReplay = await ownerClient.projects.open(projectMain).export({
      exportId: "exp-sdk-001",
      idempotencyKey: "sdk-idem-001",
    })
    expect(sdkExportReplay.replayed).toBe(true)
    expect(sdkExportReplay.jobId).toBe(sdkExport1.jobId)

    // Idempotency conflict: same key, different exportId -> IDEMPOTENCY_CONFLICT
    await expect(
      ownerClient.projects.open(projectMain).export({
        exportId: "exp-sdk-different",
        idempotencyKey: "sdk-idem-001",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError &&
        err.code === "IDEMPOTENCY_CONFLICT",
    )

    // Download via SDK & verify using isomorphic SDK verifyProjectBundleStream
    const downloaded = await ownerClient.assets.read(
      sdkExport1.output.packageAsset.assetId,
      { workspaceId, projectId: projectMain },
    )
    const sdkVerified = await verifyProjectBundleStream([downloaded.bytes])
    expect(sdkVerified.report.ok).toBe(true)
    expect(sdkVerified.report.archiveSha256).toBe(
      sdkExport1.output.packageAsset.sha256,
    )

    // 4. CLI `medical project export --out <file> --json`
    const cliOutFile = join(outDir, "cli-exported.msproj.tar")
    const cliExport = await runCliSubprocess([
      "project",
      "export",
      projectMain,
      "--url",
      started.baseUrl,
      "--token",
      ownerToken,
      "--workspace",
      workspaceId,
      "--export-id",
      "exp-cli-001",
      "--out",
      cliOutFile,
      "--json",
    ])
    expect(cliExport.exitCode, cliExport.stderr).toBe(0)
    const cliExportJson = JSON.parse(cliExport.stdout) as {
      ok: boolean
      downloaded: boolean
      data: unknown
    }
    expect(cliExportJson.ok).toBe(true)
    expect(cliExportJson.downloaded).toBe(true)
    expect(hasAnyLocalPath(cliExportJson.data)).toBe(false)
    expect(existsSync(cliOutFile)).toBe(true)

    // 5. STOP the Core server completely and prove `medical project verify-bundle` works 100% OFFLINE!
    await started.stop()
    runningServices.pop()

    const cliVerifyOffline = await runCliSubprocess([
      "project",
      "verify-bundle",
      cliOutFile,
      "--json",
    ])
    expect(cliVerifyOffline.exitCode, cliVerifyOffline.stderr).toBe(0)
    const verifyJson = JSON.parse(cliVerifyOffline.stdout) as {
      ok: boolean
      operationId: string
      data: unknown
    }
    expect(verifyJson.ok).toBe(true)
    expect(verifyJson.operationId).toBe("project.verifyBundle")
    const verifyReport = ProjectBundleVerifyReportSchema.parse(verifyJson.data)
    expect(verifyReport.ok).toBe(true)
    expect(verifyReport.issues).toEqual([])
    expect(verifyReport.sourceProjectId).toBe(projectMain)
    expect(hasAnyLocalPath(verifyReport)).toBe(false)

    // Tamper the offline bundle and prove CLI verify-bundle exits with code 4 (CORRUPT_ASSET)
    const tamperedFile = join(outDir, "tampered.msproj.tar")
    const tamperedBytes = Buffer.from(readFileSync(cliOutFile))
    const scenePayloadIdx = tamperedBytes.indexOf(Buffer.from('"layout":"mpr"', "utf8"))
    expect(scenePayloadIdx).toBeGreaterThan(0)
    tamperedBytes[scenePayloadIdx] ^= 0xff
    writeFileSync(tamperedFile, tamperedBytes)

    const cliVerifyTampered = await runCliSubprocess([
      "project",
      "verify-bundle",
      tamperedFile,
      "--json",
    ])
    expect(cliVerifyTampered.exitCode).toBe(4)
    const tamperedJson = JSON.parse(cliVerifyTampered.stdout) as {
      ok: boolean
      data: { ok: boolean; issues: Array<{ code: string }> }
    }
    expect(tamperedJson.ok).toBe(false)
    expect(tamperedJson.data.ok).toBe(false)
    expect(tamperedJson.data.issues.length).toBeGreaterThan(0)

    // B1 + B2 CLI Offline Adversarial Regression: unsafe Windows/POSIX file & dir entries
    // MUST exit cleanly with code 4 (NOT unhandled ZodError exit 1) and zero leaked paths!
    const buildRawUstarHeader = (name: string, size: number, typeFlag: number): Buffer => {
      const h = Buffer.alloc(512, 0)
      h.write(name, 0, Math.min(Buffer.byteLength(name), 100), "utf8")
      h.write(`${(typeFlag === 0x35 ? 0o755 : 0o644).toString(8).padStart(7, "0")}\0`, 100, 8, "ascii")
      h.write("0000000\0", 108, 8, "ascii")
      h.write("0000000\0", 116, 8, "ascii")
      h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii")
      h.write("15116220000\0", 136, 12, "ascii")
      h.fill(0x20, 148, 156)
      h[156] = typeFlag
      h.write("ustar\0", 257, 6, "ascii")
      h.write("00", 263, 2, "ascii")
      let sum = 0
      for (let i = 0; i < 512; i += 1) sum += h[i]
      h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii")
      return h
    }
    const pad512 = (buf: Buffer): Buffer => {
      const rem = buf.byteLength % 512
      return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)])
    }
    const validTarBuf = readFileSync(cliOutFile)
    // Strip trailing 1024-byte EOF zero blocks from the valid exported bundle and append malicious entries
    const prefixWithoutEof = validTarBuf.subarray(0, validTarBuf.byteLength - 1024)
    const evilPayload = Buffer.from("evil-bytes", "utf8")
    const maliciousTar = Buffer.concat([
      prefixWithoutEof,
      buildRawUstarHeader("C:\\evil\\a.bin", evilPayload.byteLength, 0x30),
      pad512(evilPayload),
      buildRawUstarHeader("C:\\Users\\alice\\secret.txt", evilPayload.byteLength, 0x30),
      pad512(evilPayload),
      buildRawUstarHeader("/etc/passwd", evilPayload.byteLength, 0x30),
      pad512(evilPayload),
      buildRawUstarHeader("../evil-dir/", 0, 0x35),
      Buffer.alloc(1024, 0),
    ])
    const maliciousFile = join(outDir, "malicious-paths.msproj.tar")
    writeFileSync(maliciousFile, maliciousTar)

    const cliVerifyMalicious = await runCliSubprocess([
      "project",
      "verify-bundle",
      maliciousFile,
      "--json",
    ])
    expect(cliVerifyMalicious.exitCode, cliVerifyMalicious.stderr).toBe(4)
    const maliciousJson = JSON.parse(cliVerifyMalicious.stdout) as {
      ok: boolean
      operationId: string
      data: unknown
    }
    expect(maliciousJson.ok).toBe(false)
    expect(maliciousJson.operationId).toBe("project.verifyBundle")
    const maliciousReport = ProjectBundleVerifyReportSchema.parse(maliciousJson.data)
    expect(maliciousReport.ok).toBe(false)
    expect(
      maliciousReport.issues.filter((i) => i.code === "UNSAFE_ARCHIVE_PATH").length,
    ).toBeGreaterThanOrEqual(4)
    expect(hasAnyLocalPath(maliciousReport)).toBe(false)
  })
})

import { request as httpRequest } from "node:http"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  ApiErrorResponseSchema,
  SERVICE_PERMISSIONS,
} from "@medical-spatial/contracts"
import { ensureWorkspaceService } from "../src/service-manager.js"
import {
  buildWebCspHeader,
  createSameOriginWebProxyApp,
  normalizeAllowedEmbedOrigins,
  prepareStaticWebConfig,
  startSameOriginWebProxyServer,
  validateLoopbackUpstreamBaseUrl,
} from "../src/web-static.js"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeStudioBundle(rootDir: string): {
  webDir: string
  outsideSecretPath: string
} {
  const webDir = join(rootDir, "studio-dist")
  const assetsDir = join(webDir, "assets")
  mkdirSync(assetsDir, { recursive: true })
  writeFileSync(
    join(webDir, "index.html"),
    '<!doctype html><html><head><title>Studio Offline</title></head><body><div id="root"></div><script type="module" src="/assets/app-abc123.js"></script></body></html>',
    "utf8",
  )
  writeFileSync(
    join(assetsDir, "app-abc123.js"),
    'console.log("offline-studio-bundle");\n',
    "utf8",
  )
  writeFileSync(
    join(assetsDir, "app-abc123.css"),
    "body { margin: 0; }\n",
    "utf8",
  )
  const outsideSecretPath = join(rootDir, "outside-secret.txt")
  writeFileSync(outsideSecretPath, "TOP_SECRET_OUTSIDE_WEBROOT\n", "utf8")
  return { webDir, outsideSecretPath }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("MS-63 static web serving, CSP frame-ancestors, confinement & same-origin proxy", () => {
  it("validates allowedEmbedOrigins strictly (rejects wildcards/paths/non-http) and builds secure CSP headers", () => {
    expect(buildWebCspHeader([])).toContain("frame-ancestors 'none'")
    expect(
      buildWebCspHeader(["http://127.0.0.1:46310", "http://localhost:46311"]),
    ).toContain(
      "frame-ancestors 'self' http://127.0.0.1:46310 http://localhost:46311",
    )

    expect(
      normalizeAllowedEmbedOrigins([
        "http://127.0.0.1:46310",
        "http://127.0.0.1:46310",
      ]),
    ).toEqual(["http://127.0.0.1:46310"])

    expect(() => normalizeAllowedEmbedOrigins(["*"])).toThrow(/forbidden/i)
    expect(() =>
      normalizeAllowedEmbedOrigins(["http://*.example.com"]),
    ).toThrow(/forbidden/i)
    expect(() =>
      normalizeAllowedEmbedOrigins(["http://127.0.0.1:46310/subpath"]),
    ).toThrow(/forbidden|without path/i)
    expect(() =>
      normalizeAllowedEmbedOrigins(["javascript:alert(1)"]),
    ).toThrow(/forbidden/i)

    const emptyDir = makeTempDir("ms-web-empty-")
    expect(() => prepareStaticWebConfig({ webDir: emptyDir })).toThrow(
      /index\.html/i,
    )
  })

  it("blocks SSRF in same-origin web proxy by rejecting non-loopback, credentialed, or non-root upstreamBaseUrl (B1)", () => {
    const root = makeTempDir("ms63-proxy-ssrf-")
    const { webDir } = createFakeStudioBundle(root)

    expect(validateLoopbackUpstreamBaseUrl("http://127.0.0.1:43100")).toBe(
      "http://127.0.0.1:43100",
    )
    expect(validateLoopbackUpstreamBaseUrl("http://localhost:43100/")).toBe(
      "http://localhost:43100",
    )
    expect(validateLoopbackUpstreamBaseUrl("http://[::1]:43100")).toBe(
      "http://[::1]:43100",
    )

    for (const badUpstream of [
      "",
      "http://169.254.169.254",
      "http://169.254.169.254/latest/meta-data/",
      "https://example.com",
      "http://evil.internal:8080",
      "file:///etc/passwd",
      "http://user:pass@127.0.0.1:43100",
      "http://127.0.0.1:43100/subpath",
      "http://127.0.0.1:43100?x=1",
      "http://127.0.0.1:43100#frag",
    ]) {
      expect(
        () =>
          createSameOriginWebProxyApp({
            upstreamBaseUrl: badUpstream,
            webDir,
          }),
        `Expected SSRF guard to reject upstreamBaseUrl="${badUpstream}"`,
      ).toThrow()
    }
  })

  it("serves built Studio assets on same origin as /v1/*, enforces CSP frame-ancestors, blocks path & symlink traversal, and preserves Range 206 + SSE parity", async () => {
    const root = makeTempDir("ms63-web-serve-")
    const workspaceDir = join(root, "ws")
    mkdirSync(workspaceDir, { recursive: true })
    const { webDir, outsideSecretPath } = createFakeStudioBundle(root)

    // Attempt symlink escape inside webDir (skip cleanly only if OS blocks symlinks)
    let symlinkCreated = false
    const escapeLink = join(webDir, "escape.txt")
    try {
      symlinkSync(outsideSecretPath, escapeLink)
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }

    const allowedEmbedOrigin = "http://127.0.0.1:46310"
    const svc = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: "ws-ms63-static",
      hostName: "ms63-static-test",
      mode: "standalone",
      host: "127.0.0.1",
      port: 0,
      persistentWorker: false,
      webDir,
      allowedEmbedOrigins: [allowedEmbedOrigin],
    })

    expect(svc.role).toBe("owner")
    if (svc.role !== "owner") return

    try {
      const cliCred = svc.authManager.issueCredential({
        principal: {
          actorId: "cli-ms63",
          principalKind: "cli",
          allowedWorkspaces: ["ws-ms63-static"],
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
      })
      const browserCred = svc.authManager.issueCredential({
        principal: {
          actorId: "browser-ms63",
          principalKind: "browser",
          origin: svc.baseUrl,
          allowedWorkspaces: ["ws-ms63-static"],
          allowedProjects: ["*"],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.PROJECT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ASSET_READ,
            SERVICE_PERMISSIONS.EVENTS_READ,
          ],
        },
      })

      // 1. Static root + hashed asset + SPA fallback + missing asset 404
      const indexRes = await fetch(`${svc.baseUrl}/`)
      expect(indexRes.status).toBe(200)
      expect(indexRes.headers.get("content-type")).toContain("text/html")
      expect(indexRes.headers.get("content-security-policy")).toContain(
        `frame-ancestors 'self' ${allowedEmbedOrigin}`,
      )
      expect(indexRes.headers.get("x-content-type-options")).toBe("nosniff")
      expect(await indexRes.text()).toContain("Studio Offline")

      const jsRes = await fetch(`${svc.baseUrl}/assets/app-abc123.js`)
      expect(jsRes.status).toBe(200)
      expect(jsRes.headers.get("content-type")).toContain("application/javascript")
      expect(jsRes.headers.get("cache-control")).toContain("immutable")
      expect(await jsRes.text()).toContain("offline-studio-bundle")

      const spaRes = await fetch(`${svc.baseUrl}/projects/proj-alpha/study`)
      expect(spaRes.status).toBe(200)
      expect(spaRes.headers.get("content-type")).toContain("text/html")
      expect(await spaRes.text()).toContain("Studio Offline")

      const missingAsset = await fetch(`${svc.baseUrl}/assets/nonexistent.js`)
      expect(missingAsset.status).toBe(404)
      expect(missingAsset.headers.get("content-type")).toContain("application/json")

      const unknownApi = await fetch(`${svc.baseUrl}/v1/does-not-exist`)
      expect(unknownApi.status).toBe(404)
      expect(
        ApiErrorResponseSchema.parse(await unknownApi.json()).error.code,
      ).toBe("RESOURCE_NOT_FOUND")

      // 2. Path traversal confinement (raw HTTP /%2e%2e/..., raw /assets/../../..., and symlink escape)
      const sendRawHttpGet = (rawPath: string) =>
        new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: svc.port,
              method: "GET",
              path: rawPath,
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on("data", (d: Buffer) => chunks.push(d))
              res.on("end", () =>
                resolveReq({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              )
            },
          )
          req.on("error", rejectReq)
          req.end()
        })

      const encodedTraversal = await sendRawHttpGet("/%2e%2e/outside-secret.txt")
      expect([400, 403]).toContain(encodedTraversal.status)
      expect(encodedTraversal.body).not.toContain("TOP_SECRET_OUTSIDE_WEBROOT")

      const rawDotDotTraversal = await sendRawHttpGet(
        "/assets/../../outside-secret.txt",
      )
      expect([400, 403, 404]).toContain(rawDotDotTraversal.status)
      expect(rawDotDotTraversal.body).not.toContain("TOP_SECRET_OUTSIDE_WEBROOT")

      // Also verify our handler directly returns 403 on encoded backslash / traversal segments
      const handlerTraversal = await svc.runtime.app.request(
        "http://127.0.0.1/assets/%5c..%5coutside-secret.txt",
        { headers: { Host: "127.0.0.1:43100" } },
      )
      expect(handlerTraversal.status).toBe(403)
      expect(await handlerTraversal.text()).not.toContain(
        "TOP_SECRET_OUTSIDE_WEBROOT",
      )

      if (symlinkCreated) {
        const symRes = await fetch(`${svc.baseUrl}/escape.txt`)
        expect(symRes.status).toBe(403)
        expect(await symRes.text()).not.toContain("TOP_SECRET_OUTSIDE_WEBROOT")
      }

      // 3. Create project & seed an immutable binary volume asset via Core API
      const createProjRes = await fetch(
        `${svc.baseUrl}/v1/workspaces/ws-ms63-static/projects`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cliCred.token}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "ms63-create-proj-1",
          },
          body: JSON.stringify({
            projectId: "proj-ms63",
            name: "MS-63 Static Test Project",
          }),
        },
      )
      expect([200, 201]).toContain(createProjRes.status)

      const payloadBytes = new Uint8Array(64)
      for (let i = 0; i < 64; i += 1) payloadBytes[i] = i + 10
      const putRes = await fetch(
        `${svc.baseUrl}/v1/workspaces/ws-ms63-static/projects/proj-ms63/volumes`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cliCred.token}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "ms63-seed-vol-1",
          },
          body: JSON.stringify({
            artifactId: "vol-ms63-range",
            name: "MS-63 Range Volume",
            grid: {
              schemaVersion: 1,
              spatial: {
                schemaVersion: 1,
                kind: "patient",
                frameId: "frame-ms63",
                coordinateSystem: "LPS",
                unit: "mm",
              },
              dimensionsXYZ: [4, 4, 2],
              voxelToWorld: [
                1, 0, 0, 0,
                0, 1, 0, 0,
                0, 0, 1, 0,
                0, 0, 0, 1,
              ],
              storageOrder: "x-fastest",
              dtype: "int16",
            },
            dataBase64: Buffer.from(payloadBytes).toString("base64"),
          }),
        },
      )
      expect(putRes.status).toBe(201)
      const putJson = (await putRes.json()) as {
        data: {
          asset?: { assetId: string; sha256: string }
          revision?: { assets: Array<{ assetId: string; sha256: string }> }
        }
      }
      const seededAsset = putJson.data.asset ?? putJson.data.revision!.assets[0]
      const assetId = seededAsset.assetId
      const assetSha = seededAsset.sha256

      // 4. Same-origin browser GET with Sec-Fetch-Site: same-origin (no Origin header) succeeds,
      //    while missing BOTH Origin and Sec-Fetch-Site still returns 403 PERMISSION_DENIED!
      const noOriginNoSec = await fetch(
        `${svc.baseUrl}/v1/workspaces/ws-ms63-static/assets/${assetId}`,
        {
          headers: {
            "X-MS-Session": browserCred.token,
            Range: "bytes=8-23",
          },
        },
      )
      expect(noOriginNoSec.status).toBe(403)

      const sameOriginRange = await fetch(
        `${svc.baseUrl}/v1/workspaces/ws-ms63-static/assets/${assetId}`,
        {
          headers: {
            "X-MS-Session": browserCred.token,
            "Sec-Fetch-Site": "same-origin",
            Range: "bytes=8-23",
          },
        },
      )
      expect(sameOriginRange.status).toBe(206)
      expect(sameOriginRange.headers.get("content-range")).toBe("bytes 8-23/64")
      expect(sameOriginRange.headers.get("accept-ranges")).toBe("bytes")
      expect(sameOriginRange.headers.get("x-ms-asset-sha256")).toBe(assetSha)
      expect(new Uint8Array(await sameOriginRange.arrayBuffer())).toEqual(
        payloadBytes.slice(8, 24),
      )

      // 5. Compare direct single-origin Core+Web vs Same-Origin Web Proxy to an API-only Core (plan §12.2)
      const proxy = await startSameOriginWebProxyServer({
        host: "127.0.0.1",
        port: 0,
        upstreamBaseUrl: svc.baseUrl,
        webDir,
        allowedEmbedOrigins: [allowedEmbedOrigin],
      })
      try {
        const directHealth = (await (
          await fetch(`${svc.baseUrl}/v1/health`)
        ).json()) as {
          ok: boolean
          data: { service: { protocolVersion: number } }
        }
        const proxyHealth = (await (
          await fetch(`${proxy.baseUrl}/v1/health`)
        ).json()) as {
          ok: boolean
          data: { service: { protocolVersion: number } }
        }
        expect(proxyHealth.ok).toBe(true)
        expect(proxyHealth.data.service.protocolVersion).toBe(
          directHealth.data.service.protocolVersion,
        )

        const directOps = (await (
          await fetch(`${svc.baseUrl}/v1/operations`, {
            headers: { Authorization: `Bearer ${cliCred.token}` },
          })
        ).json()) as { data: { operations: unknown[] } }
        const proxyOps = (await (
          await fetch(`${proxy.baseUrl}/v1/operations`, {
            headers: { Authorization: `Bearer ${cliCred.token}` },
          })
        ).json()) as { data: { operations: unknown[] } }
        expect(proxyOps.data.operations.length).toBe(
          directOps.data.operations.length,
        )

        const proxyRange = await fetch(
          `${proxy.baseUrl}/v1/workspaces/ws-ms63-static/assets/${assetId}`,
          {
            headers: {
              Authorization: `Bearer ${cliCred.token}`,
              Range: "bytes=8-23",
            },
          },
        )
        expect(proxyRange.status).toBe(206)
        expect(proxyRange.headers.get("content-range")).toBe("bytes 8-23/64")
        expect(proxyRange.headers.get("x-ms-asset-sha256")).toBe(assetSha)
        expect(new Uint8Array(await proxyRange.arrayBuffer())).toEqual(
          payloadBytes.slice(8, 24),
        )

        // SSE /v1/events parity via proxy (Accept: text/event-stream)
        const ac = new AbortController()
        const sseRes = await fetch(
          `${proxy.baseUrl}/v1/events?workspaceId=ws-ms63-static&afterSeq=0`,
          {
            headers: {
              Authorization: `Bearer ${cliCred.token}`,
              Accept: "text/event-stream",
            },
            signal: ac.signal,
          },
        )
        expect(sseRes.status).toBe(200)
        expect(sseRes.headers.get("content-type")).toContain("text/event-stream")
        const reader = sseRes.body?.getReader()
        expect(reader).toBeDefined()
        const chunk = await reader!.read()
        const decoded = new TextDecoder().decode(chunk.value)
        expect(decoded).toContain("event:")
        ac.abort()
        await reader!.cancel().catch(() => {})

        // Proxy static HTML also sets CSP frame-ancestors
        const proxyHtml = await fetch(`${proxy.baseUrl}/`)
        expect(proxyHtml.status).toBe(200)
        expect(proxyHtml.headers.get("content-security-policy")).toContain(
          `frame-ancestors 'self' ${allowedEmbedOrigin}`,
        )

        // B2 + P4 Regression: Browser X-MS-Session auth & cross-port origin isolation through proxy
        const proxyBrowserCred = svc.authManager.issueCredential({
          principal: {
            actorId: "browser-ms63-proxy",
            principalKind: "browser",
            origin: proxy.baseUrl,
            allowedWorkspaces: ["ws-ms63-static"],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        })

        // 1) proxy.baseUrl-bound cred succeeds on GET with Sec-Fetch-Site: same-origin (no Origin)
        const proxyBrowserGetOk = await fetch(
          `${proxy.baseUrl}/v1/workspaces/ws-ms63-static/assets/${assetId}`,
          {
            headers: {
              "X-MS-Session": proxyBrowserCred.token,
              "Sec-Fetch-Site": "same-origin",
              Range: "bytes=0-7",
            },
          },
        )
        expect(proxyBrowserGetOk.status).toBe(206)

        // 2) proxy.baseUrl-bound cred succeeds on POST with explicit Origin: proxy.baseUrl
        const proxyBrowserPostOk = await fetch(
          `${proxy.baseUrl}/v1/operations/workspace.inspect`,
          {
            method: "POST",
            headers: {
              "X-MS-Session": proxyBrowserCred.token,
              Origin: proxy.baseUrl,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              workspaceId: "ws-ms63-static",
              input: {},
            }),
          },
        )
        expect(proxyBrowserPostOk.status).toBe(200)

        // 3) P4: POST without Origin (even with Sec-Fetch-Site: same-origin) is rejected 403!
        const proxyBrowserPostNoOrigin = await fetch(
          `${proxy.baseUrl}/v1/operations/workspace.inspect`,
          {
            method: "POST",
            headers: {
              "X-MS-Session": proxyBrowserCred.token,
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              workspaceId: "ws-ms63-static",
              input: {},
            }),
          },
        )
        expect(proxyBrowserPostNoOrigin.status).toBe(403)

        // 4) B2 cross-port origin isolation: upstreamBaseUrl-bound cred MUST fail 403 via proxy.baseUrl!
        const upstreamCredViaProxy = await fetch(
          `${proxy.baseUrl}/v1/workspaces/ws-ms63-static/assets/${assetId}`,
          {
            headers: {
              "X-MS-Session": browserCred.token,
              "Sec-Fetch-Site": "same-origin",
              Range: "bytes=0-7",
            },
          },
        )
        expect(upstreamCredViaProxy.status).toBe(403)

        // 5) B2 no browser headers: proxy.baseUrl-bound cred with NO Origin/Sec-Fetch-Site/Referer MUST fail 403!
        const proxyCredNoHeaders = await fetch(
          `${proxy.baseUrl}/v1/workspaces/ws-ms63-static/assets/${assetId}`,
          {
            headers: {
              "X-MS-Session": proxyBrowserCred.token,
              Range: "bytes=0-7",
            },
          },
        )
        expect(proxyCredNoHeaders.status).toBe(403)
      } finally {
        await proxy.stop()
      }
    } finally {
      await svc.stop()
    }
  })

  it("maintains strict Core isolation: apps/server & packages/cli have ZERO static dependencies on Studio or Agent SDK", async () => {
    const repoRoot = resolve(import.meta.dirname, "..", "..", "..")
    const mod = (await import(
      new URL("../../../scripts/check-deps.mjs", import.meta.url).href
    )) as {
      checkWorkspaceDependencies: (root: string) => {
        ok: boolean
        violations: unknown[]
        graph: Record<string, { workspaceDependencies: string[] }>
      }
    }
    const res = mod.checkWorkspaceDependencies(repoRoot)
    expect(res.ok).toBe(true)
    expect(res.violations).toEqual([])
    expect(res.graph["@medical-spatial/server"].workspaceDependencies).not.toContain(
      "@medical-spatial/studio",
    )
    expect(res.graph["@medical-spatial/cli"].workspaceDependencies).not.toContain(
      "@medical-spatial/studio",
    )
    expect(res.graph["@medical-spatial/cli"].workspaceDependencies).not.toContain(
      "@medical-spatial/server",
    )
  })
})

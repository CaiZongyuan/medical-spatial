# Medical Spatial Second-Site `iframe` Embed Host Example

Standalone, zero-dependency second-site web host demonstrating cross-origin embedding of the full Medical Spatial Studio editor (`MS-63` / `plan.md` §11.3).

## Quick Start

1. Build the workspace so `apps/studio/dist` and `apps/server/dist` exist:
   ```bash
   pnpm build
   ```

2. Start Medical Spatial Core + Studio on one loopback origin (`46301`), explicitly authorizing the second-site host origin (`http://127.0.0.1:46310`) in CSP `frame-ancestors`:
   ```bash
   node packages/cli/dist/index.js serve \
     --workspace ./research \
     --web \
     --web-dir ./apps/studio/dist \
     --port 46301 \
     --allowed-embed-origins http://127.0.0.1:46310
   ```

3. Start the standalone second-site host on a distinct origin (`46310`):
   ```bash
   node examples/embed-host/embed-host.mjs --port 46310
   ```

4. Open `http://127.0.0.1:46310` in a browser, enter the Studio origin (`http://127.0.0.1:46301`), workspace/project/pinned refs, and session token, then click **Mount / Remount Iframe**.

## Protocol Timeline (`medical-spatial.studio.embed` v1.0)

- **Studio -> Host**:
  - `ready` (fresh per-mount `sessionId`, `protocolVersion: "1.0"`, capabilities)
  - `frameShown` (emitted strictly after real medical slice pixels are drawn on canvas)
  - `dirtyChanged` (real uncommitted stroke/edit state)
  - `revisionCommitted` (Core commit receipt with `projectId`, `artifactRef`, `revision`, `operationId`)
  - `commentCreated` (persisted `commentId`; delivery continues strictly via Core §10.3 authorized channel)
  - `commentFocused`, `unsavedState`, `closeCheckResult`, `error`
- **Host -> Studio**:
  - `open` (`projectId`, optional `volumeRef`, `segmentationRef`, `commentId`, `sessionToken`, `readOnly`)
  - `focusComment` (`projectId`, `commentId`)
  - `queryUnsavedState`
  - `closeCheck`

## Security Checks Demonstrated

- Exact `allowedParentOrigin` validation (wildcards `"*"` are rejected)
- Exact `event.source === window.parent` validation
- Strict `protocolVersion: "1.0"` check (click **Bad protocolVersion (9.9)** to verify rejection)
- Strict per-mount `sessionId` binding (click **Stale sessionId** or remount to verify isolation)
- Read-only mode enforcement (check **Open in Read-Only Embed Mode** or pass a read-only Core token)

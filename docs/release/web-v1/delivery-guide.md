# Medical Spatial Studio Web v1.0 — Operator Delivery, Startup, Migration, Permissions & Diagnostics Guide

- **Release**: `medical-spatial-studio-web` **`v0.1.0`** (`studio-web-v1`)
- **Required Core Release**: `medical-spatial-core` **`v0.1.0`** (`standalone-core-v1`, HTTP `/v1`, Protocol `v1`, Contract Schema `v1`, SQLite **`v10`**, upgrade path `v1 -> v10`)
- **Offline Capability**: 100% self-contained static bundle (`0` external CDN/Google Fonts/LLM calls required; local Geist `.woff2` fonts bundled; Assistant defaults to **OFF**)
- **Authoritative Release Manifests**:
  - Web SBOM (CycloneDX 1.5): [docs/release/web-v1/sbom.cdx.json](./sbom.cdx.json)
  - Web Production Licenses: [docs/release/web-v1/licenses.json](./licenses.json)
  - Web Compatibility Matrix (Core + Web Provenance & Separate Verdicts): [docs/release/web-v1/compatibility-matrix.json](./compatibility-matrix.json)
  - Core Release Manifests & API Reference: [docs/release/core-v1/api-and-permissions.md](../core-v1/api-and-permissions.md), [docs/release/core-v1/compatibility-matrix.json](../core-v1/compatibility-matrix.json)

---

## 1. Independent Release Installation Order (Core v1.0 First → Web Studio v1.0 Second)

Medical Spatial releases **Standalone Programmable Medical Core v1.0** and **Web Studio v1.0** independently so headless/embedded consumers never inherit UI or Agent SDK dependencies. Recipients MUST verify checksums and install in strict order:

### Step A — Verify & Install Released Core v1.0

1. Verify Core archive checksums against `core-dist/manifests/SHA256SUMS.txt` (`17` artifacts: 7 Node `.tgz`, 2 Python `.whl` + `.tar.gz`, 3 skill files, 3 `CRLM-CT-1005` case-tool files).
2. Install Core Node packages (`@medical-spatial/{contracts,spatial,core,sdk,cli,server}`) into a clean directory (Node `>=24.0.0 <25.0.0`, pnpm `11.22.0`).
3. Create the locked Python Spatial Worker environment (Python `3.12.x`, `uv`):
   ```bash
   uv sync --directory ./worker-env --locked --no-dev --no-install-project --offline
   uv pip install --python ./worker-env/.venv/bin/python --no-deps --offline ./core-dist/python/worker/medical_spatial_engine-0.1.0-py3-none-any.whl
   ```
4. Verify the default public liver case (`CRLM-CT-1005`, TCIA `CC-BY-4.0`, DOI `10.7937/QXK2-QG03`) using `core-dist/case-tools/default-case-pack.mjs` (`142` DICOM files, aggregate inventory SHA-256 `e0dfe9b8e50b4513260d0a6ea15c6b8f785bb8247a6320ef43be6a2b3903f5f2`).

### Step B — Verify, Unpack & Start Web Studio v1.0 Against Installed Core v1.0

1. Verify Web Studio checksums against `web-dist/manifests/SHA256SUMS.txt`:
   - `web/studio-web-bundle-v1.0.tar.gz` — Pre-built offline Studio static bundle (`0` external CDN URLs, `5` local `.woff2` fonts)
   - `examples/embed-host-v1.0.tar.gz` — Standalone zero-dependency second-site `iframe` host
   - `npm/medical-spatial-agent-sdk-0.1.0.tgz` *(optional)* — Shared Agent SDK runtime
   - `npm/medical-spatial-agent-sdk-ui-0.1.0.tgz` *(optional)* — Shared React Assistant UI primitives
2. Unpack `studio-web-bundle-v1.0.tar.gz` to `./studio-web/` and (optionally) `embed-host-v1.0.tar.gz` to `./embed-host/`.
3. Launch the single loopback entrypoint serving both Core `/v1` API and Studio static files:
   ```bash
   export MS_WORKER_COMMAND='["./worker-env/.venv/bin/python","-m","medical_spatial_engine.worker"]'
   export MS_RESEARCH_UV_PROJECT_DIR='./worker-env'

   # Single-entry Core + Offline Web Studio (loopback-only!)
   medical serve \
     --workspace ./research-ws \
     --workspace-id ws-research \
     --host 127.0.0.1 \
     --port 47001 \
     --web \
     --web-dir ./studio-web/studio-web-v1.0 \
     --server-entry ./clean-core/node_modules/@medical-spatial/server/dist/index.js \
     --allowed-embed-origins http://127.0.0.1:47010 \
     --allowed-import-roots ./cases \
     --json
   ```
4. Confirm `GET http://127.0.0.1:47001/v1/health` returns `status: "ok"`, `worker.status: "ok"`, and SQLite `schemaUserVersion: 10`.
5. Open `http://127.0.0.1:47001/` in Chromium with zero outbound internet access. If an API-only Core service is already running on `./research-ws`, invoking `medical serve --workspace ./research-ws --web --web-dir ...` automatically mounts a same-origin Web proxy (`mode: "serve-web-proxy"`) forwarding `/v1/*` and SSE `/v1/events` to the existing Core service.

---

## 2. SQLite `v10` Upgrade Migration & Upgrade-Failure Rollback Procedure

1. **Mandatory Pre-Upgrade Backup (`workspace.backup`)**:
   - Before upgrading Core or Web, create a point-in-time consistent `.msbackup.tar` backup (SQLite `VACUUM INTO` + pinned CAS assets, zero locks/tokens/staging):
     ```bash
     medical workspace backup --workspace ws-research --backup-id pre-upgrade-v10 --json
     medical workspace verify-backup ./pre-upgrade-v10.msbackup.tar --json
     ```
   - `medical workspace verify-backup` runs 100% offline with zero server or token required.
2. **Automatic Forward Migrations (`v1 -> v10`)**:
   - Opening a `v1..v9` workspace automatically runs transactional migrations inside `BEGIN IMMEDIATE ... COMMIT` and verifies `PRAGMA integrity_check` + `PRAGMA foreign_key_check`.
3. **Fail-Closed Protection on Future/Incompatible Schema (`UNSUPPORTED_SCHEMA_VERSION`)**:
   - If an interrupted or incompatible upgrade writes a future schema version (`PRAGMA user_version > 10`), Core refuses to open the database with `CoreStoreError("UNSUPPORTED_SCHEMA_VERSION")`, leaves the backup untouched, and returns actionable upgrade/rollback suggestions.
4. **Safe Rollback (`workspace.restore`)**:
   - Stop/quiesce the affected workspace service (`POST /v1/admin/shutdown`).
   - Restore the verified pre-upgrade `.msbackup.tar` into a strictly empty target directory:
     ```bash
     medical workspace restore ./pre-upgrade-v10.msbackup.tar --target ./research-ws-restored --json
     ```
   - Rollback preserves exact `workspaceId`, `projectId`s, revision graphs, idempotency receipts, and local `approvedHead`, while clearing inherited host leases (`activeHostLeasesInherited: 0`, `reauthRequired: true`; pre-rollback tokens fail closed with HTTP `401`).

---

## 3. Permissions, Security Boundaries & API Surface

Web Studio consumes Core strictly through the documented `/v1` HTTP/SSE contract ([docs/release/core-v1/api-and-permissions.md](../core-v1/api-and-permissions.md)):

- **Loopback-Only Enforcement**: Core rejects non-loopback `Host` headers (`403 PERMISSION_DENIED`) and enforces strict `Origin` validation on mutating browser requests.
- **Content-Security-Policy**: Default `frame-ancestors 'none'`. Embedding is enabled ONLY for exact `http(s)` origins listed via `--allowed-embed-origins` (wildcards `*` are rejected).
- **URL Token Scrubbing**: Browser `?sessionToken=` bootstrap parameters are scrubbed immediately from `window.location` and never persisted into Core SQLite or logs.
- **D03 Human-Only Medical Adjudication**:
  - `review.approve`, `review.reject`, `review.setPolicy`, and `exec.decideAuthorization` require `actorType === "human"`.
  - Built-in Studio Pi Assistant strictly excludes `review.approve`, `review.reject`, `exec.decideAuthorization`, `shell.*`, `bash.*`, `fs.*`, `net.*`, `workspace.backup`, and `workspace.restore` from its tool registry.
  - Approving a one-shot Python compute authorization card (`exec.decideAuthorization`) NEVER mutates `approvedHead`; medical review remains an independent human decision.
- **Portable Project Import vs Workspace Restore**:
  - `project.import` (`.msproj.tar`) remaps local IDs and ALWAYS resets `localApprovedHead: null` (`source_approved_local_pending`) so imported cases require fresh local review.
  - `workspace.restore` (`.msbackup.tar`) preserves local `approvedHead` and workspace/project IDs while forcing re-authentication.
- **Staged File Uploads (`POST /v1/uploads`)**:
  - Browser file imports stream binary payloads into quota-enforced staging sessions (`POST /v1/uploads` → `POST /v1/uploads/:id/files` → `GET /v1/uploads/:id`) verified by SHA-256 before invoking `study.import`, `segmentation.import`, or `nifti.importVolume` (`source: { kind: "upload", uploadId, fileName }`).

---

## 4. Operation Examples (3 Supported Paths)

### Path 1 — No-Model Deterministic Workflow (Default, Assistant OFF)
- Open Studio at `http://127.0.0.1:47001/` (`data-assistant-enabled="false"`, `0` model initializations, `0` extra image fetches).
- Browse linked 3-plane MPR (`CRLM-CT-1005`), draw brush/erase edits, reload the browser (draft revision recovers automatically from Core), run `spatial.volume` / `spatial.reconstruct`, submit candidate for review, approve as human clinician, and export/import portable `.msproj.tar` bundles.

### Path 2 — Optional Assistant Collaboration (Assistant ON)
- Click the Studio Assistant toggle to lazily mount `StudioAssistantHostPanel` (`0` extra image fetches on mount; session storage isolated from Core SQLite).
- Create a spatial comment on a pinned slice/ROI and send an `edit` delivery; continue reading another slice while the assistant observes independently, requests one-shot compute authorization (if applicable), submits a bounded ROI candidate draft with 4-pillar verification, and leaves final medical approval to the human reviewer.

### Path 3 — Second-Site Independent Host `iframe` Embed
- Start the unpacked standalone embed host on a distinct loopback origin:
  ```bash
  node ./embed-host/embed-host-v1.0/embed-host.mjs --host 127.0.0.1 --port 47010
  ```
- Protocol `medical-spatial.studio.embed` v`1.0`:
  - Studio emits `ready` with a fresh per-mount `sessionId`.
  - Host sends `open` (delivering token over `postMessage`, never in the iframe URL) and receives `frameShown` (strictly post-canvas draw), `commentFocused`, `dirtyChanged`, and `revisionCommitted`.
  - Read-only embeds disable UI edit buttons (`studio-readonly-badge`) AND Core independently rejects direct write API calls with HTTP `403 PERMISSION_DENIED`.
  - Bad `protocolVersion`, stale `sessionId`, unauthorized projects, and disallowed origins are rejected fail-closed.

---

## 5. Runtime Diagnostics Matrix (All 4 Required Scenarios)

| Scenario | Observable Signal / Error Code | User-Facing Recovery Action |
| --- | --- | --- |
| **Missing Python Spatial Worker** | `GET /v1/health` returns `status: "degraded"`, `worker.degradedReason.code: "WORKER_UNAVAILABLE"`; Studio displays `[data-testid="worker-unavailable-banner"]` | Existing slices, comments, and history remain browsable; click **恢复 Worker** (`POST /v1/worker/recover`) or verify `MS_WORKER_COMMAND` & locked worker `.venv`. |
| **WebGL / WebGL2 Unavailable** | Studio displays non-blocking `[data-testid="webgl-unavailable-banner"]` in 3D Surface panel | 2D MPR viewing, window/level, scrolling, and mask editing continue uninterrupted; click retry once GPU/WebGL2 is restored. |
| **SSE Disconnect → Reconnect Resync** | Stream drops on `/v1/events`; client reconnects with `Last-Event-ID: <lastSeq>` / `afterSeq=<lastSeq>` | Core replays missed monotonic workspace/run events (or snapshot resync on gap) with zero missed state transitions; Studio refreshes job/draft state before unlocking mutating controls. |
| **Incompatible Old/Future Protocol or Schema** | `X-MS-Protocol-Version != 1` → HTTP **`426 SERVICE_PROTOCOL_INCOMPATIBLE`**; `X-MS-Schema-Version != 1` → HTTP **`426 UNSUPPORTED_SCHEMA_VERSION`**; SQLite `user_version > 10` → fail-closed **`UNSUPPORTED_SCHEMA_VERSION`** | Displays supported version and upgrade/rollback guidance; refuses partial reads or destructive downgrades. |

---

## 6. Agent Evaluation Summary (`MS-69`)

Full reproducible benchmark report: [docs/evidence/M5/MS-69.md](../../evidence/M5/MS-69.md) (`docs/evidence/M5/MS-69-benchmark-summary.json`).

- **Protocol**: `20` completely isolated runs (`4` methods × `5` cases across 3 separated tiers: 2 synthetic phantoms, 2 real multi-organ controlled perturbations on `CRLM-CT-1005` & `LUNG1-215`, 1 real unreferenced clinical QA case), frozen budgets (`8` turns, `1,572,864 px`, `60 s`, `$0.25`), strict GT isolation in a separate Python subprocess, and `approvedHeadAfterRun === null` across `20/20` runs.
- **Key Findings**:
  - **Method A (Pure UI / Computer Use)** suffered screen-space drift outside authorized ROIs on phantoms (`30` & `168` out-of-ROI voxels; vascular `clDice 0.9032 → 0.5911`) and `0.0%` repair on real `CRLM-CT-1005`.
  - **Method B (CLI + single slice)** and **Method C (UI Bridge + 2 slices)** enforced `0` out-of-ROI edits via Core grants, yet missed off-anchor defects (on `CRLM-CT-1005`, Method B single-slice editing worsened 3D HD95 `6.637 → 8.205 mm`).
  - **Method D (Full Medical Observation + Bounded Action + Spatial Tools)** achieved `100.0%` local repair on both phantoms (including vascular `clDice 0.9032 → 1.0000`) and `90.0%` repair on real `CRLM-CT-1005` (`Dice 0.9802 → 0.9979`, `HD95 6.637 → 0.000 mm`, `0` out-of-ROI, complete 4-pillar verification).
  - **Atomic vs Composite (`observation.bundle`)**: `-87.5%` HTTP round-trips (`8 → 1`), bit-exact `7/7` digest parity, `0.000000 mm` LPS mapping error, and `4,096 px` exact duplicate pixels eliminated.
  - **Honest Clinical Limitation**: On pleural-adjacent `LUNG1-215 GTV-1`, deterministic intensity thresholds over-segmented adjacent chest wall (`netRoiErrorReductionRate = -30.5%`, flagged `degraded`), proving deterministic policies cannot replace anatomical judgment or mandatory human review.

---

## 7. Performance Reference: Native Minimal Host (`MS-60`) vs Integrated Web Studio (`MS-70`)

Per Plan §16.3 and `MS-70` AC2, **Minimal Host (`integrations/host-example`, `MS-60`)** and **Integrated Web Studio (`apps/studio`, `MS-70`)** measurements are reported strictly separately:

| Metric | Minimal Host Baseline (`MS-60`, Hardware WebGL2) | Integrated Web Studio (`MS-70`, Clean-Dir Offline, SwiftShader) | Plan §16.3 Target / Notes |
| --- | ---: | ---: | --- |
| **Cold First Frame** | `180.31 ms` (Basic) / `170.42 ms` (Standard) | **`1,960.51 ms`** (`CRLM-CT-1005` `512×512×141`, 5 segs) | `≤ 3,000 ms` (**PASS** on both) |
| **Scroll Frame Time p50 / p95** | `6.20 / 12.30 ms` (Basic), `12.10 / 18.30 ms` (Standard) | **`6.40 / 105.41 ms`** (`60` wheel frames, max `141.30 ms`) | Minimal Host **PASS** (`≤ 33 ms`); Integrated Studio p50 is `6.40 ms` while SwiftShader + React shell redraw spikes hit `p95 = 105.41 ms` (disclosed) |
| **Brush Preview Latency p50 / p95** | `1.45 / 5.60 ms` (Basic), `1.95 / 13.34 ms` (Standard) | **`14.60 / 26.84 ms`** (`20` strokes, max `54.10 ms`) | `≤ 50 ms` (**PASS** on both) |
| **Study Switch JS Heap Growth** | `+1.109%` over 20 rounds (`647.09 → 654.26 MiB`) | **`-12.50%` (`-49.83 MiB`)** over 6 cycles (`398.62 → 348.79 MiB`, peak `468.13 MiB`) | `≤ 10%` (**PASS** on both) |
| **100-Stroke Burst Queued Receipt p95** | `9.39 s` (Basic) / `25.71–26.19 s` (Standard) | Inherits Core D05 stroke commit path | `≤ 250 ms` (**EXCEEDS_TARGET** — honestly disclosed Core caveat; `100/100` exact correctness) |

---

## 8. Residual Limits & Non-Clinical Research Notice

1. **Non-Clinical Research Software**: Medical Spatial v1.0 is for research and algorithm development only and is not cleared for clinical diagnosis or surgical decision-making.
2. **External Multimodal Cloud LLM (`not_executed_unconfigured_credential`)**: No cloud LLM API credentials are bundled or configured by default. Cloud image/text egress is denied by default (`cloudImagesAllowedByDefault = false`) and requires explicit operator credentials and `--real-model` opt-in.
3. **100-Stroke Rapid Burst Durable Receipt p95 (`MS-60`)**: Continuous rapid 100-stroke bursts exceed the `250 ms` queued receipt p95 target due to synchronous per-stroke Zstd checkpoint re-encoding and full logical SHA-256 recomputation; interactive brush preview (`5.6–26.8 ms`) and bit-exact durability (`100/100` strokes, `0` conflicts) remain intact. Post-v1.0 remediation appends XOR delta patches on the hot path with async checkpoint compaction.
4. **Integrated Studio Scroll Frame p95 Under Software WebGL (SwiftShader)**: Under headless SwiftShader software rendering, Studio's React shell + 2×2 MPR redraws achieve `p50 = 6.40 ms` with `p95 = 105.41 ms` spikes (compared to `12.3–18.3 ms` on hardware WebGL2 Minimal Host). Operators running high-frequency interactive scroll on large studies should use hardware-accelerated WebGL2.

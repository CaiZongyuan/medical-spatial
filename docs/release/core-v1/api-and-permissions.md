# Medical Spatial Core v1.0 — API, Permissions, Error Codes & Upgrade Safety Reference

- **Release Profile**: `standalone-core-v1` (`v0.1.0`)
- **HTTP API Prefix**: `/v1`
- **Service Protocol Version**: `1` (`X-MS-Protocol-Version: 1`)
- **Worker Protocol Version**: `1` (newline-delimited JSONL over stdio)
- **Contract Schema Version**: `1` (`X-MS-Schema-Version: 1`)
- **Authoritative Storage**: SQLite `v10` (`node:sqlite` WAL + `PRAGMA foreign_keys = ON`) + SHA-256 content-addressed immutable asset store (CAS)
- **Standalone Exclusions**: Zero Web Studio (`@medical-spatial/studio`), zero Shared Agent SDK (`@earendil-works/*`), zero online LLM models or external telemetry.

---

## 1. Standalone Core Service Startup, Discovery & Version Negotiation

### Loopback-Only Binding & Discovery
- Core binds strictly to loopback (`127.0.0.1`, `localhost`, or `::1`). Non-loopback `Host` headers fail closed with HTTP `403 PERMISSION_DENIED`.
- Each workspace directory enforces an exclusive process lock (`.service/writer.lock`) and publishes a secret-free discovery record at `<workspace>/.service/discovery.json` (`schemaVersion`, `protocolVersion`, `serviceId`, `pid`, `host`, `port`, `workspaceId`, `mode`).
- Clients (`@medical-spatial/sdk`, `medical` CLI, Python `medical_spatial`) validate discovery records against live `GET /v1/health` and reject remote non-loopback hosts by default (`DISALLOWED_REMOTE_HOST`).

### Protocol & Contract Schema Negotiation
Every `/v1/*` request accepts optional negotiation headers and returns `X-MS-Protocol-Version: 1`:

| Header | Supported Value | Mismatch HTTP Status | Error Code | Actionable Diagnostic |
| --- | --- | ---: | --- | --- |
| `X-MS-Protocol-Version` | `1` | `426` | `SERVICE_PROTOCOL_INCOMPATIBLE` | Reports `requestedProtocolVersion`, `supportedProtocolVersion`, and upgrade/downgrade guidance. |
| `X-MS-Schema-Version` | `1` | `426` | `UNSUPPORTED_SCHEMA_VERSION` | Reports `requestedSchemaVersion`, `supportedSchemaVersion`, and points to `GET /v1/schemas`. |

---

## 2. Core HTTP `/v1` Surface

All JSON responses follow the envelope `{ ok: true, operationId, data, ... }` or `{ ok: false, operationId?, error: { code, message, details?, retryable, suggestions? } }`. Local filesystem paths and tokens are scrubbed from all public error responses.

### Health, Discovery & Schemas
| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `GET /v1/health` | Public (loopback) | Service status (`ok` / `degraded`), SQLite `v10` probe, Spatial Worker health (`ok` / `degraded` with `WORKER_UNAVAILABLE`), scheduler/prefetch status. |
| `POST /v1/worker/recover` | `workspace.admin` | Recovers a crashed/degraded Spatial Worker process cleanly. |
| `GET /v1/schemas` | Public (loopback) | Exports single-source JSON Schemas derived from `@medical-spatial/contracts`. |
| `GET /v1/operations` | Authenticated | Lists registered Core operations. Pass `?authorized=true&workspaceId=<id>` to filter strictly to the caller's effective permission and `commentGrantId` scope. |
| `GET /v1/operations/:id` | Authenticated | Describes one operation's input/output JSON Schemas, mode (`sync`/`async`), effect, and idempotency requirement. |
| `POST /v1/operations/:id` | Authenticated | Unified execution entrypoint for all registered Core operations (with `workspaceId`, optional `projectId`, `idempotencyKey`, and `input`). |

### Workspaces, Projects, Artifacts, Assets & Uploads
| Method & Path | Primary Scope | Purpose |
| --- | --- | --- |
| `GET /v1/workspaces/:workspaceId` | `workspace.read` | Inspect workspace identity, SQLite schema version, and project catalog. |
| `POST /v1/workspaces/:workspaceId/projects` | `project.write` | Create a project inside a mounted workspace. |
| `GET /v1/artifacts` | `artifact.read` | List artifacts in an authorized project. |
| `GET /v1/artifacts/:id/revisions/:rev` | `artifact.read` | Inspect pinned immutable revision metadata, spatial grid, provenance, and asset digests. |
| `GET /v1/assets/:assetId` | `asset.read` | Stream immutable CAS asset bytes (`HTTP 200`) or contiguous byte slices (`HTTP 206` via `Range: bytes=start-end`), with `X-MS-Asset-Sha256`. Workspace backup assets enforce admin-only access. |
| `POST /v1/uploads` / `POST /v1/uploads/:id/files` / `GET /v1/uploads/:id` | `artifact.write` | Staged binary upload sessions for external algorithms, NIfTI/DICOM imports, and mask patches (size/quota enforced). |

### Jobs, Events, Observations & Research Runs
| Method & Path | Primary Scope | Purpose |
| --- | --- | --- |
| `GET /v1/jobs/:jobId` / `POST /v1/jobs/:jobId/cancel` | `artifact.read` / `artifact.write` | Poll durable async job status/progress/result receipt or cooperatively cancel a running background job. |
| `GET /v1/events` | `events.read` | Monotonic workspace/project event stream (SSE or REST catch-up by `afterSeq`). |
| `POST /v1/observations/bundle` | `artifact.read` | Composite pinned multi-scale observation or 4-pillar verification bundle (`changeScope`, `spatialMapping`, `integrity`, `boundaryCheck`). |
| `GET /v1/runs/:runId/events` / `POST /v1/runs/:runId/archive` / `GET /v1/runs/:runId/replay` / `POST /v1/runs/:runId/recompute` | `artifact.read` / `artifact.write` | Append-only Research Run event log, immutable manifest archive, zero-side-effect replay (`scriptExecutions === 0`, `writeReceiptsCreated === 0`), and explicit recompute. |

### Portable Project Handoff (`MS-54`/`MS-55`) & Full Workspace Backup/Restore (`MS-56`)
| Method & Path | Primary Scope | Purpose |
| --- | --- | --- |
| `POST /v1/projects/:projectId/export` / `GET /v1/projects/:projectId/exports/:exportId` | `artifact.export` | Export self-contained `.msproj.tar` (`msproj-pax-tar-v1`) preserving revisions, reviews, and archived run evidence. |
| `POST /v1/projects/import` / `GET /v1/projects/:projectId/provenance` | `project.write`, `artifact.write` | Import `.msproj.tar` into target workspace with remapped local IDs and **`approvedHead === null`** (`source_approved_local_pending`). |
| `POST /v1/workspaces/:workspaceId/backup` / `GET /v1/workspaces/:workspaceId/backups/:backupId` | `workspace.admin` + `workspace.write` + all-project scope | Point-in-time consistent SQLite `VACUUM INTO` + pinned CAS `.msbackup.tar` (`msbackup-pax-tar-v1`), excluding transient staging/cache/locks/tokens. |
| `POST /v1/workspaces/restore` | `workspace.admin` + `workspace.write` + `allowedRestoreRoots` | Empty-target disaster-recovery restore preserving exact `workspaceId`, `projectId`s, revision graphs, receipts, and local `approvedHead`, while clearing inherited host leases (`reauthRequired: true`). |

### Host Leases & Lifecycle
| Method & Path | Primary Scope | Purpose |
| --- | --- | --- |
| `POST /v1/hosts/connect` / `POST /v1/hosts/disconnect` / `GET /v1/hosts` | `hosts.manage` | Multi-host lease registration, heartbeat, and clean disconnect without terminating peer hosts or in-flight jobs. |
| `POST /v1/admin/shutdown` | `workspace.admin` | Graceful service shutdown (flushes SQLite WAL, terminates workers, removes `.service/writer.lock`). |

---

## 3. D03 Authorization & Permission Scopes

Every authenticated request resolves to an `AuthPrincipal` validated server-side **before** idempotency replay, staging, or worker dispatch:

- **Principal Attributes**:
  - `actorId`: stable caller identifier recorded in immutable provenance and audit logs.
  - `actorType`: `"human" | "agent" | "service"`. Medical adjudication (`review.approve`, `review.reject`, `review.setPolicy`) strictly requires `actorType === "human"` (`403 HUMAN_REVIEWER_REQUIRED`).
  - `principalKind`: `"cli"` (Bearer token) or `"browser"` (session token bound to an explicit loopback `origin`).
  - `allowedWorkspaces`: explicit workspace ID list (or `"*"` for global restore admin).
  - `allowedProjects`: explicit project IDs, `<workspaceId>:*`, or `"*"`.
  - `allowedSegments` *(optional)*: restricts segment reads and writes to the named segment IDs.
  - `commentGrantId` *(optional)*: binds an external Agent to a single dispatched spatial comment (`ask` = strictly read-only observation + `--no-change-needed` reply; `edit` = bounded draft edits strictly inside `roiIjk` & `allowedSegments`, zero self-approval).

### Standard Permission Identifiers (`SERVICE_PERMISSIONS`)

| Permission | Grants | Restricted From Agents by Default? |
| --- | --- | --- |
| `workspace.read` | Inspect workspace metadata & catalog | Allowed (scoped) |
| `workspace.write` | Mutate workspace-level state | Restricted |
| `workspace.admin` | Workspace backup, restore, worker recovery, shutdown | **Yes (Admin only)** |
| `project.read` | Inspect authorized projects | Allowed (scoped) |
| `project.write` | Create/import projects | **Yes** |
| `artifact.read` | Inspect volumes, segmentations, observations, measurements, runs | Allowed (scoped) |
| `artifact.write` | Stage uploads, create drafts, apply bounded strokes/patches, submit reviews/algorithms | Only under `edit` grant / explicit write principal |
| `artifact.export` | Export NIfTI/mesh/SEG or `.msproj.tar` project bundles | **Yes (Explicit opt-in)** |
| `asset.read` | Download authorized CAS asset bytes & HTTP 206 slices | Allowed (scoped; excludes workspace backups) |
| `events.read` | Subscribe to workspace/project/run SSE and event logs | Allowed (scoped) |
| `hosts.manage` | Register/release host leases (`/v1/hosts/*`) | Host runtime only |
| `review.approve` | Advance `approvedHead` on a verified candidate | **Yes (`human` only)** |
| `review.reject` | Reject a pending candidate review | **Yes (`human` only)** |
| `comment.read` | Read spatial comments and deliveries | Allowed (scoped) |
| `comment.write` | Create comments / post replies | Reply only under grant |
| `comment.dispatch` | Dispatch comment deliveries & reassign sessions | **Yes (Human/host only)** |

---

## 4. Error Codes, Actionable Diagnostics & CLI Exit Codes

| Error Code | HTTP | CLI Exit | Retryable | Trigger & Remediation |
| --- | ---: | ---: | --- | --- |
| `INVALID_ARGUMENT` | `400` | `2` | No | Schema validation failure, invalid ROI, wrong array axis order (`AXIS_ORDER_MISMATCH`), or missing explicit `segmentId` on multi-segment mask. |
| `UNAUTHORIZED` | `401` | `3` | No | Missing, expired, or revoked credential. Re-authenticate via host or issue a fresh token. |
| `PERMISSION_DENIED` | `403` | `3` | No | Cross-project access, `STROKE_OUT_OF_ROI`, `SEGMENT_NOT_AUTHORIZED`, `HUMAN_REVIEWER_REQUIRED`, `COMMENT_INTENT_WRITE_FORBIDDEN`, `DISALLOWED_REMOTE_HOST`, or path outside `allowedImportRoots` / `allowedRestoreRoots`. |
| `RESOURCE_NOT_FOUND` | `404` | `4` | No | Unknown workspace, project, artifact revision, asset, job, or backup ID. |
| `REVISION_CONFLICT` | `409` | `5` | Rebase | Stale `expectedHead`, `STALE_COMMENT_BASELINE`, or `DELIVERY_SESSION_MISMATCH`. Re-inspect head revision before retrying. |
| `IDEMPOTENCY_CONFLICT` | `409` | `5` | No | Same `idempotencyKey` reused with a different request payload hash. |
| `TARGET_WORKSPACE_NOT_EMPTY` | `409` | `5` | No | `workspace.restore` target directory is non-empty; existing files are never overwritten. |
| `SOURCE_WORKSPACE_NOT_QUIESCED` | `409` | `5` | Yes | `workspace.restore` source workspace is still mounted or holds a live `writer.lock`. Stop source service first. |
| `SERVICE_PROTOCOL_INCOMPATIBLE` | `426` / `409` | `6` | No | Client `X-MS-Protocol-Version` does not match service protocol version (`1`). |
| `UNSUPPORTED_SCHEMA_VERSION` | `426` / `422` | `4` | No | Incompatible `X-MS-Schema-Version`, future SQLite `PRAGMA user_version > 10`, or unsupported archive `schemaVersion`. Upgrade Core runtime before opening. |
| `VERIFICATION_EVIDENCE_INCOMPLETE` | `422` | `4` | Yes | Required 4-pillar verification bundle missing or partial before `draft.submitReview --require-verification`. |
| `CORRUPT_ASSET` | `422` | `4` | No | SHA-256 mismatch, tampered `.msproj.tar` / `.msbackup.tar`, path traversal entry, or SQLite integrity failure. |
| `LIMIT_EXCEEDED` | `422` | `4` | Yes | Memory/voxel/upload quota exceeded (`RESOURCE_BUDGET_EXCEEDED`, `SYSTEM_FREE_MEMORY_LOW` < 2 GiB free RAM). |
| `WORKER_FAILED` | `502` | `7` | Yes | Spatial worker process error during computation; staging is rolled back cleanly. |
| `WORKER_UNAVAILABLE` | `503` | `6` | Yes | Python Spatial Worker binary/venv missing or failed to start. Check `MS_WORKER_COMMAND`, verify `medical-spatial-engine` venv is installed, or call `POST /v1/worker/recover`. |
| `OPTIONAL_DEPENDENCY_MISSING` *(Python SDK)* | N/A | N/A | No | Base `medical-spatial` wheel invoked an array helper without NumPy installed; remediate with `pip install "medical-spatial[numpy]"`. |

---

## 5. SQLite `v10` Upgrade Migration & Operational Safety

1. **Forward-Only Transactional Migrations (`v1 -> v10`)**:
   - Opening any pre-existing workspace SQLite database (`PRAGMA user_version` in `1..9`) automatically executes each pending migration inside an atomic `BEGIN IMMEDIATE ... COMMIT` transaction, records applied rows in `schema_migrations`, updates `PRAGMA user_version = 10`, and verifies foreign keys (`PRAGMA foreign_keys = ON`).
   - Failed migrations roll back completely with zero partial DDL left behind.
2. **Fail-Closed Future Schema Protection**:
   - Opening a workspace whose `PRAGMA user_version > 10` immediately fails closed with `CoreStoreError("UNSUPPORTED_SCHEMA_VERSION")` and actionable upgrade instructions (`Upgrade @medical-spatial/core to support workspace schema version <N>`), never downgrading or mutating the database.
3. **Crash Recovery & Verification**:
   - On service startup (and after stale lock reclamation), Core runs `verifyWorkspace()` (`PRAGMA integrity_check`, `PRAGMA foreign_key_check`, CAS asset SHA-256 verification) and `recoverInterruptedJobs()` (marking interrupted in-flight jobs `failed` with `SERVICE_INTERRUPTED` and releasing orphaned staging/backup pins with zero duplicate writes).
4. **Offline Archive Verifiers (Zero Server Required)**:
   - Project handoff bundles: `medical project verify-bundle <path.msproj.tar> --json` (or `verifyProjectBundleStream` in `@medical-spatial/contracts` / `@medical-spatial/sdk`).
   - Workspace backups: `medical workspace verify-backup <path.msbackup.tar> --json` (or `verifyWorkspaceBackupStream` in `@medical-spatial/contracts` / `@medical-spatial/sdk`).

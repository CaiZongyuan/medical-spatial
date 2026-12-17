# Development Guide

This guide describes how to set up, run, and verify **Medical Spatial Core**, the **Python Spatial Worker**, the **Native DOM Host Example**, and the **Studio UI SDK Shell** in a clean environment.

## Prerequisites

Verified toolchain versions (see `docs/compatibility-matrix.md` for full details):

- **Node.js**: `24.18.0` (`>=24.0.0 <25.0.0`, built-in `node:sqlite`)
- **pnpm**: `11.22.0`
- **uv**: `0.11.28`
- **Python**: `3.12.13` (managed automatically by `uv`)

## 1. Clean Environment Setup

```sh
pnpm install --frozen-lockfile
uv sync --directory engine/spatial --locked
```

Build and verify all workspace packages:

```sh
pnpm check:deps
pnpm typecheck
pnpm build
pnpm test
uv run --directory engine/spatial --locked pytest -v
```

## 2. Independent 3-Way Startup & Shutdown

Each runtime unit can be started and inspected independently without requiring a browser, Pi runtime, or LLM model configuration.

### 2.1 Core Service (Headless HTTP + Managed Worker)

```sh
MS_SERVER_PORT=43101 HOST=127.0.0.1 pnpm --filter @medical-spatial/server start
```

Query health from any HTTP client:

```sh
curl http://127.0.0.1:43101/v1/health
```

Stop cleanly with `Ctrl+C` (`SIGINT`) or `SIGTERM`; the server closes the HTTP listener and sends a JSONL `shutdown` message to the managed Python worker before exiting.

### 2.2 Standalone Python Spatial Worker Probe

```sh
uv run --directory engine/spatial --locked python -m medical_spatial_engine.worker
```

Send a JSONL probe on `stdin` and shut down cleanly:

```json
{"schemaVersion":1,"id":"probe-1","type":"probe"}
{"schemaVersion":1,"id":"bye-1","type":"shutdown"}
```

Diagnostic logs go exclusively to `stderr`; `stdout` emits only structured JSONL responses with no local filesystem paths.

### 2.3 Minimal Native DOM Host Example (Zero React / Zero Studio)

```sh
VITE_PORT=43102 VITE_API_TARGET=http://127.0.0.1:43101 pnpm --filter @medical-spatial/host-example dev
```

Open `http://127.0.0.1:43102/` in a browser to inspect:
- Live `/v1/health` status validated via `@medical-spatial/contracts`
- Synthetic calibration slice viewport (`<canvas>` + slice slider + window presets)
- Explicit **Unmount & Release** / **Mount Viewport** lifecycle controls verifying DOM teardown, listener cleanup, and `AbortController` cancellation

### 2.4 Studio Web Shell (React + Vite + shadcn UI SDK Base)

Run `pnpm dev:studio` from the repository root for an authenticated Studio tab with React Fast Refresh and CSS hot updates. The launcher checks locked dependencies, incrementally compiles the supporting TypeScript packages and starts Core, its Python worker and Vite. Stop any other service using the same workspace first. Press Enter to reopen Studio or Ctrl+C to stop it.

Vite starts at port 43103 and tries the next available port unless you explicitly set `VITE_PORT`. Core uses an available port by default. Set `MS_SERVER_PORT` to pin it. Restart the command after editing shared packages, Core or Python.

To use a separately managed Core service, set `VITE_API_TARGET`. This starts Vite alone and leaves authentication to the host. For example, run the following from a POSIX shell after building the shared packages.

```sh
VITE_PORT=43103 VITE_API_TARGET=http://127.0.0.1:43101 pnpm --filter @medical-spatial/studio dev
```

Open `http://127.0.0.1:43103/` and use Core connection settings to enter a session credential issued for that origin.

## 3. Verifying Degraded States & Recovery

- **Worker stopped / crashed**: Terminate the Python worker PID logged on server `stderr`. `GET /v1/health` immediately returns `status: "degraded"` with `worker.degradedReason.code: "WORKER_CRASHED"` and no local paths. Call `POST /v1/worker/recover` (or click **Recover Worker** in the native host) to respawn and recover independently without restarting Core Service.
- **Missing worker binary**: Start with `MS_WORKER_COMMAND=nonexistent-worker` -> `GET /v1/health` returns `WORKER_UNAVAILABLE`.
- **Protocol version mismatch**: Start with `MS_WORKER_PROTOCOL_OVERRIDE=99` -> `GET /v1/health` returns `WORKER_PROTOCOL_MISMATCH` (`protocolVersion: 99`, `expectedProtocolVersion: 1`).

## 4. Hono CLI Developer Inspection

`@hono/cli` inspects routes and sends direct requests to `apps/server/src/app.ts` without starting a socket server:

```sh
pnpm --filter @medical-spatial/server exec hono routes src/app.ts
pnpm --filter @medical-spatial/server exec hono request /v1/health src/app.ts
```

Note: `@hono/cli` is a developer verification tool only, not the end-user Medical CLI.

## 5. Parallel Worktree Port & Output Isolation

Assign distinct port blocks and scratch/SQLite paths per parallel worktree to avoid collisions:

| Worktree / Ticket | Core Server (`MS_SERVER_PORT`) | Native Host (`VITE_PORT`) | Studio / Reserve (`VITE_PORT`) | SQLite / Scratch Dir |
| --- | --- | --- | --- | --- |
| Default local dev | `43100` | `43110` | `43120` | `./.scratch/local/` |
| `MS-02` (`work/ms-02-bootstrap`) | `43101` | `43102` | `43103` | `./.scratch/ms-02/` |
| `MS-03`+ (next worktrees) | `43111`, `43121`, ... | `43112`, `43122`, ... | `43113`, `43123`, ... | `./.scratch/<ticket>/` |

All automated tests use ephemeral loopback ports (`port: 0`) and temporary directories (`os.tmpdir()`), so `pnpm test` is safe to run concurrently across worktrees.

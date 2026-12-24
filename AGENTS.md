# AGENTS.md — Medical Spatial Engineering Guide

This repository delivers **Medical Spatial Core** (primary product: local service, managed Python spatial worker, shared contracts, SDKs, CLI, embeddable browser imaging/annotation packages) and **Medical Spatial Studio** (first-party React/Vite Web workbench built exclusively on Core's public contracts).

Refer to `docs/plan.md`, `GLOSSARY.md`, and `docs/adr/` for architectural authority.

## 1. Directory Responsibilities & Dependency Direction

Enforced automatically by `pnpm check:deps` (`scripts/check-deps.mjs`):

| Directory | Package | Responsibility | Must NOT Depend On |
| --- | --- | --- | --- |
| `packages/contracts/` | `@medical-spatial/contracts` | Single-source Zod v4 (Standard Schema v1) runtime schemas, JSON Schema exports, TS types, path-redaction helpers, shared `vectors/` | Workspace packages, Hono, React, Cornerstone, UI SDK, Pi, `node:*` |
| `packages/spatial/` | `@medical-spatial/spatial` | Pure Node/browser-safe spatial geometry engine (RegularGrid validation, voxel<->LPS affine/inverse, RAS->LPS transform chains, subgrid, grid comparison, deterministic phantom) | All workspace packages except `@medical-spatial/contracts`; Hono, React, Cornerstone, UI SDK, Pi, `node:*` |
| `packages/core/` | `@medical-spatial/core` | Authoritative workspace store (`node:sqlite` + content-addressed immutable asset store, forward schema migrations, atomic stage->verify->rename->commit publish, operation registry & persistent job lifecycle, idempotency receipts, monotonic events, safe GC, integrity verification, minimal local resource CLI) | All workspace packages except `@medical-spatial/contracts` & `@medical-spatial/spatial`; Hono, React, Cornerstone, UI SDK, Pi, `apps/*`, `better-sqlite3` |
| `packages/sdk/` | `@medical-spatial/sdk` | First-party TypeScript HTTP & SSE client (`MedicalSpatialClient`, `createClient`, `MedicalSpatialApiError`) built on Web Fetch/Streams | All workspace packages except `@medical-spatial/contracts`; Hono, Core, SQLite, React, Cornerstone, UI SDK, Pi, `node:*` |
| `packages/study-modules/` | `@medical-spatial/study-modules` | Pure headless on-demand specialty study modules SDK (`StudyModuleManifest`, `checkStaleness`, `autoSuggestRoleBindings`, flagship `liver.remnant-ab` workflow, lightweight `./manifests` entry) composed strictly over public Core SDK APIs | All workspace packages except `@medical-spatial/contracts`, `@medical-spatial/spatial` & `@medical-spatial/sdk`; Hono, Core, SQLite, React, Cornerstone, UI SDK, Pi, `node:*` or bare Node built-ins |
| `packages/cli/` | `@medical-spatial/cli` | First-party thin `medical` CLI wrapper over `@medical-spatial/sdk` and `@medical-spatial/study-modules` (strict `--json` stdout, stderr diagnostics, deterministic exit codes, schema-derived help) | All workspace packages except `@medical-spatial/contracts`, `@medical-spatial/sdk` & `@medical-spatial/study-modules`; Hono, Core, `node:sqlite`, React, Cornerstone, UI SDK, Pi |
| `packages/imaging/` | `@medical-spatial/imaging` | Pure non-React browser imaging engine (`M0ViewerController`, Cornerstone3D shared-volume 3-plane MPR, independent overlapping mask overlays, WebGL2 LPS 3D surface viewport, quantitative guard & resource telemetry) | All workspace packages except `@medical-spatial/contracts` & `@medical-spatial/spatial`; React, Studio, Hono, UI SDK, Pi, `node:*` |
| `packages/host/` | `@medical-spatial/host` | Embeddable host runtime and browser/React/agent iframe bridge (`./runtime`, `./viewer`, `./react`, `./agent`) connecting external hosts to Studio via public contracts | All workspace packages except `@medical-spatial/contracts`; Hono, `@hono/*`, `node:sqlite`, `sqlite`, `better-sqlite3`, Cornerstone, Pi, UI SDK, `react-dom`; browser entries (`viewer`, `react`, `agent`, `session`) must NOT import `node:*`, bare Node built-ins, or `./runtime` (only `runtime.ts` and `runtime-worker.ts` may use `node:*`) |
| `apps/server/` | `@medical-spatial/server` | Hono 5 HTTP adapter, SQLite probe/store (`node:sqlite`), managed Python Worker lifecycle, public geometry probe | React, Cornerstone, UI SDK, Pi, Studio |
| `engine/spatial/` | `medical-spatial-engine` (Python, `uv`) | Managed Python spatial worker over stdio JSONL (`numpy`, `SimpleITK`, `vtk`, `pydicom`, `zstandard`) | External auth, direct authoritative SQLite writes |
| `integrations/host-example/` | `@medical-spatial/host-example` | Minimal pure vanilla TypeScript/Vite native DOM embeddable viewport host | React, UI SDK, Studio, Server internals, Hono |
| `apps/studio/` | `@medical-spatial/studio` | First-party React 19 + Vite + Tailwind + shadcn (`--base ui-sdk`) workbench | Server internals, Hono, `node:sqlite`, direct DB access |
| `fixtures/` | Public case manifests | Verifiable TCIA / synthetic case manifests, hashes, licensing, and fetch steps | Raw untracked clinical data or private PHI |
| `docs/` | Architecture & evidence | `plan.md`, `adr/`, `development.md`, `compatibility-matrix.md`, `evidence/` | Local usernames, tokens, or unredacted absolute paths |

## 2. Canonical Spatial & Coordinate Rules

Every spatial algorithm, storage layer, and viewer adapter must uphold these invariants:

1. **Voxel indexing**: Zero-based voxel center (`[i, j, k]`, starting at `0`). User-facing 1-based slice numbers are converted strictly at the UI boundary.
2. **Patient coordinate system**: Patient **LPS** (Left, Posterior, Superior) in **millimeters (mm)**.
   - Converting 3D Slicer world **RAS** `(x, y, z)` to LPS: apply parent transforms first, then negate the first two axes `(-x, -y, z)`.
3. **Dimensions vs. memory layout**:
   - Logical grid dimensions: **`XYZ`** (`dimensionsXYZ: [nx, ny, nz]`).
   - Voxel arrays in memory / NumPy: **`ZYX`**, **X-fastest** (C-contiguous; flat offset `x + nx * (y + ny * z)`).
4. **Affine matrix (`voxelToWorld`)**: Row-major invertible 4x4 matrix (16 finite numbers) mapping zero-based voxel center `[i, j, k, 1]` to patient LPS mm.
5. **Grid & Frame integrity**: Never equate `SliceThickness` with physical slice spacing. Sort slices by normal projection, reject ambiguous/missing/conflicting geometry explicitly, and never silently resample across mismatched grids.

## 3. Public Entrypoints & Verification Commands

Test through public contracts (HTTP, CLI, stdio JSONL worker, DOM mount API, SDKs) rather than private internals (Decision T1):

```sh
# Install locked dependencies (Node + Python)
pnpm install --frozen-lockfile
uv sync --directory engine/spatial --locked

# Verify boundaries, types, builds, and all tests
pnpm check:deps
pnpm typecheck
pnpm build
pnpm test
uv run --directory engine/spatial --locked pytest -v

# Compare live HTTP vs @hono/cli request semantics
pnpm --filter @medical-spatial/server exec hono routes src/app.ts
pnpm --filter @medical-spatial/server exec hono request /v1/health src/app.ts
```

### Independent 3-Way Startup (Configurable Ports)

```sh
# 1. Core Service (no browser, Pi, or model config required)
MS_SERVER_PORT=43101 HOST=127.0.0.1 pnpm --filter @medical-spatial/server start

# 2. Standalone Python Worker probe over stdio JSONL
uv run --directory engine/spatial --locked python -m medical_spatial_engine.worker

# 3. Minimal Native DOM Host (vanilla TS/Vite, zero React)
VITE_PORT=43102 VITE_API_TARGET=http://127.0.0.1:43101 pnpm --filter @medical-spatial/host-example dev

# 4. Optional Studio UI SDK Shell (React + Vite + shadcn --base ui-sdk)
VITE_PORT=43103 VITE_API_TARGET=http://127.0.0.1:43101 pnpm --filter @medical-spatial/studio dev
```

## 4. Fixtures & Case Acquisition

- Public liver reference case manifests live under `fixtures/tcia-crlm/` (TCIA Colorectal Liver Metastases, DOI `10.7937/QXK2-QG03`, CC BY 4.0).
- Never commit raw DICOM/NIfTI binaries (`*.dcm`, `*.nii`, `*.nii.gz`) or SQLite databases (`*.sqlite*`) into git. Follow the manifest fetch and SHA-256 verification scripts in `fixtures/`.

## 5. Parallel Worktree Isolation (Ports & Outputs)

When multiple tickets run in parallel under `.worktrees/<branch>/`, each worktree MUST use isolated ports, SQLite paths, and scratch outputs (`.scratch/<ticket>/`) so concurrent runs never collide:

- Set `MS_SERVER_PORT` / `PORT`, `VITE_PORT`, `VITE_API_TARGET`, and `MS_SQLITE_PATH` explicitly per worktree.
- Automated tests should bind to ephemeral loopback ports (`port: 0`) and temporary OS directories (`mkdtempSync`).
- Always stop background servers/workers before completing a task.

## 6. Privacy & Security Constraints

- Default bind address is loopback (`127.0.0.1`).
- Public HTTP responses, worker stdout JSONL, CLI JSON, and committed evidence MUST NOT leak local absolute paths (`C:\...`, `D:\...`, `/Users/...`, `/home/...`), OS usernames, credentials, tokens, or private clinical data.
- `packages/contracts` enforces path-leak checks on public `degradedReason.message` payloads via `containsLocalFilesystemPath()`.
- Never bypass permissions, CORS origin checks, or schema validation.

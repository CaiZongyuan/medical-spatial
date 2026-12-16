# `@medical-spatial/agent-sdk`

Shared, harness-agnostic Agent SDK runtime extracted from the Pi Durable `1.7.0` behavioral contract for reuse across dual hosts (**Medical Spatial Studio** and **ClinMesh**).

## Architecture & Dependency Boundary

- **Zero framework or domain coupling**: No `hono`, `react`, `better-sqlite3`, `node:sqlite`, HIS modules, or Medical Spatial Core/Imaging imports.
- **Core stays 100% harness-agnostic**: `@medical-spatial/core`, `@medical-spatial/contracts`, `@medical-spatial/sdk`, `@medical-spatial/cli`, `@medical-spatial/imaging`, and `@medical-spatial/server` never import this package.
- **Pure dependency inversion**: Each host injects four ports:
  - `HostIdentityPort` — principal, scoped workspace/study or encounter context, authorization epoch refresh, and scope rebinding.
  - `HostStoragePort` — host-owned durable persistence for sessions, monotonic events, compaction snapshots, and idempotent tool receipts.
  - `HostToolRegistryPort` — host-owned domain tools with per-tool `requiresHumanApproval`, `sideEffectKind`, and `idempotencyKey` semantics.
  - `ModelInferenceDriverPort` — pluggable provider transport or explicit deterministic `MockModelDriver`.

## Exports

- `@medical-spatial/agent-sdk` — `ModelCatalogService`, `resolveThinkingLevelFallback`, `evaluateEgressPolicy`, `AgentSessionRuntime`, `createAgentRuntimeAdapter`, `MockModelDriver`, `StructuredProviderDriver`, `AGENT_SDK_COMPATIBILITY`, and Zod schemas.
- `@medical-spatial/agent-sdk/testing` — `InMemoryHostStorage` and `executeDualHostContractScenario` for verifying any host adapter against the shared dual-host contract matrix.

## Compatibility

- **Package Version**: `0.1.0`
- **Protocol Version**: `1.0`
- **Pi Durable Behavioral Baseline**: `1.7.0`
- **Owner**: `medical-spatial`

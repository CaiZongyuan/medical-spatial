import type {
  ArtifactRef,
  ExecEnvironmentLock,
  ExecExpectedOutputs,
  ExecInputScope,
  ExecResourceBudget,
} from "@medical-spatial/contracts"
import { canonicalJsonStringify, sha256CanonicalJson } from "./canonical.js"

/**
 * Live availability probe returned by a ResearchExecutorAdapter.
 *
 * When `available === false`, Core MUST refuse execution (`503 WORKER_UNAVAILABLE` /
 * `reason: "EXEC_EXECUTOR_UNAVAILABLE"`) while still allowing code draft storage,
 * inspection, and export (Plan §10.6).
 */
export interface ExecExecutorAvailabilityResult {
  readonly available: boolean
  readonly sandboxKind: string
  readonly reason?: string
}

/**
 * Cryptographically verified execution request passed to `ResearchExecutorAdapter.execute()`
 * strictly AFTER:
 * 1. D03 principal/project/segment/comment-grant authorization,
 * 2. bindingDigestSha256 & pinned revision digest verification,
 * 3. human approval & expiration checks, and
 * 4. atomic SQLite one-shot CAS consumption of the authorization card.
 *
 * Designed for direct handoff to MS-65 (real isolated Python executor).
 */
export interface ValidatedExecRequest {
  readonly executionId: string
  readonly authorizationId: string
  readonly workspaceId: string
  readonly projectId: string
  readonly runId: string
  readonly bindingDigestSha256: string
  readonly executedBy: string
  readonly commentGrantId: string | null
  readonly codeSource: string
  readonly codeSha256: string
  readonly environmentLock: ExecEnvironmentLock
  readonly inputScope: ExecInputScope
  readonly resourceBudget: ExecResourceBudget
  readonly expectedOutputs: ExecExpectedOutputs
}

/**
 * Result returned by a ResearchExecutorAdapter implementation (mock or real MS-65 sandbox).
 * Core validates and persists this into `research_exec_receipts` and appends a step
 * to the linked Research Run without ever advancing `approvedHead`.
 */
export interface ExecAdapterResult {
  readonly ok: boolean
  readonly sandboxKind: string
  readonly exitCode: number
  readonly durationMs: number
  readonly outputDigestSha256: string | null
  readonly outputByteLength: number
  readonly summary: Record<string, unknown>
  readonly outputArtifacts?: readonly ArtifactRef[]
  readonly errorCode?: string
  readonly errorMessage?: string
}

/**
 * Pluggable research Python execution adapter boundary.
 *
 * - MS-64 supplies `MockResearchExecutorAdapter` to verify accept, reject, and unavailable branches.
 * - MS-65 supplies the real isolated Python executor (`uv` locked environment, read-only mounted
 *   inputs, temp output dir, network disabled, CPU/memory/duration/output enforcement).
 */
export interface ResearchExecutorAdapter {
  checkAvailability(): Promise<ExecExecutorAvailabilityResult>
  execute(
    request: ValidatedExecRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ExecAdapterResult>
}

export type MockExecutorMode = "accept" | "unavailable" | "fail_execution"

export interface MockResearchExecutorAdapterOptions {
  readonly mode?: MockExecutorMode
  readonly unavailableReason?: string
  readonly sandboxKind?: string
  readonly delayMs?: number
  readonly onExecute?: (request: ValidatedExecRequest) => void
}

export class MockResearchExecutorAdapter implements ResearchExecutorAdapter {
  private mode: MockExecutorMode
  private unavailableReason: string
  private readonly sandboxKind: string
  private readonly delayMs: number
  private readonly onExecute?: (request: ValidatedExecRequest) => void
  readonly invocations: ValidatedExecRequest[] = []

  constructor(options?: MockResearchExecutorAdapterOptions) {
    this.mode = options?.mode ?? "accept"
    this.unavailableReason =
      options?.unavailableReason ??
      "Isolated research Python executor is unavailable in this environment; only code draft inspection and export are permitted."
    this.sandboxKind = options?.sandboxKind ?? "mock"
    this.delayMs = Math.max(0, Math.trunc(options?.delayMs ?? 0))
    this.onExecute = options?.onExecute
  }

  setMode(mode: MockExecutorMode, unavailableReason?: string): void {
    this.mode = mode
    if (unavailableReason !== undefined) {
      this.unavailableReason = unavailableReason
    }
  }

  getMode(): MockExecutorMode {
    return this.mode
  }

  async checkAvailability(): Promise<ExecExecutorAvailabilityResult> {
    // Yield a microtask so concurrent callers can exercise the atomic SQLite CAS race reliably
    await Promise.resolve()
    if (this.mode === "unavailable") {
      return {
        available: false,
        sandboxKind: "unavailable",
        reason: this.unavailableReason,
      }
    }
    return {
      available: true,
      sandboxKind: this.sandboxKind,
    }
  }

  async execute(
    request: ValidatedExecRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ExecAdapterResult> {
    if (options?.signal?.aborted) {
      return {
        ok: false,
        sandboxKind: this.sandboxKind,
        exitCode: 130,
        durationMs: 0,
        outputDigestSha256: null,
        outputByteLength: 0,
        summary: {
          mode: "mock",
          aborted: true,
          bindingDigestSha256: request.bindingDigestSha256,
        },
        errorCode: "CANCELLED",
        errorMessage: "Mock research execution was cancelled before completion.",
      }
    }

    const startMs = Date.now()
    if (this.delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.delayMs))
    }

    this.invocations.push(request)
    this.onExecute?.(request)

    const elapsedMs = Math.max(1, Date.now() - startMs)

    if (this.mode === "fail_execution") {
      const summary = {
        mode: "mock",
        outcome: "failed",
        bindingDigestSha256: request.bindingDigestSha256,
        codeSha256: request.codeSha256,
        writeIntent: request.inputScope.writeIntent,
      }
      return {
        ok: false,
        sandboxKind: this.sandboxKind,
        exitCode: 1,
        durationMs: elapsedMs,
        outputDigestSha256: sha256CanonicalJson(summary),
        outputByteLength: Buffer.byteLength(
          canonicalJsonStringify(summary),
          "utf8",
        ),
        summary,
        outputArtifacts: [],
        errorCode: "WORKER_FAILED",
        errorMessage:
          "Mock research executor simulated a non-zero Python script exit status.",
      }
    }

    const summary = {
      mode: "mock",
      outcome: "succeeded",
      bindingDigestSha256: request.bindingDigestSha256,
      codeSha256: request.codeSha256,
      lockfileSha256: request.environmentLock.lockfileSha256,
      inputRevisionCount: request.inputScope.inputRevisions.length,
      allowedSegments: [...request.inputScope.allowedSegments],
      writeIntent: request.inputScope.writeIntent,
      expectedOutputKind: request.expectedOutputs.kind,
      networkDisabled: request.resourceBudget.networkDisabled,
      readOnlyInputs: request.inputScope.readOnlyInputs,
      mockComputedStat: Number.parseInt(
        request.bindingDigestSha256.slice(0, 6),
        16,
      ),
    }

    return {
      ok: true,
      sandboxKind: this.sandboxKind,
      exitCode: 0,
      durationMs: elapsedMs,
      outputDigestSha256: sha256CanonicalJson(summary),
      outputByteLength: Buffer.byteLength(
        canonicalJsonStringify(summary),
        "utf8",
      ),
      summary,
      outputArtifacts: [],
    }
  }
}

export function resolveDefaultResearchExecutorAdapter(): ResearchExecutorAdapter {
  const envMode = process.env.MS_RESEARCH_EXECUTOR_MODE?.trim().toLowerCase()
  if (envMode === "unavailable") {
    return new MockResearchExecutorAdapter({ mode: "unavailable" })
  }
  if (envMode === "fail_execution") {
    return new MockResearchExecutorAdapter({ mode: "fail_execution" })
  }
  return new MockResearchExecutorAdapter({ mode: "accept" })
}

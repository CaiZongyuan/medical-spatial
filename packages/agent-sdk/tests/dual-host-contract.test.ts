import { describe, expect, it } from "vitest"
import { AGENT_SDK_COMPATIBILITY } from "../src/index.js"
import { executeDualHostContractScenario } from "../src/testing.js"
import { createClinMeshClinicalHostFixture } from "./hosts/clinmesh-clinical-host.js"
import { createStudioMedicalHostFixture } from "./hosts/studio-medical-host.js"

const SHARED_SHIP_PROMPT =
  "Inspect current authorized scope, verify egress & thinking fallback across models, compact history, and recover approval-gated tool execution."

describe("MS-66 Dual-Host Shared Contract Matrix (Studio Medical Host + ClinMesh Clinical Host)", () => {
  const hosts = [
    createStudioMedicalHostFixture(),
    createClinMeshClinicalHostFixture(),
  ]

  it("exposes Pi Durable 1.7.0 behavioral compatibility metadata with zero host coupling", () => {
    expect(AGENT_SDK_COMPATIBILITY.packageName).toBe(
      "@medical-spatial/agent-sdk",
    )
    expect(AGENT_SDK_COMPATIBILITY.packageVersion).toBe("0.1.0")
    expect(AGENT_SDK_COMPATIBILITY.piDurableBaselineVersion).toBe("1.7.0")
    expect(AGENT_SDK_COMPATIBILITY.capabilities.modelSources).toEqual([
      "server_config",
      "user_config",
      "approved_local_cli",
      "explicit_mock",
    ])
  })

  for (const fixture of hosts) {
    it(`passes the full shared contract scenario on ${fixture.hostName}`, async () => {
      const report = await executeDualHostContractScenario(
        fixture,
        SHARED_SHIP_PROMPT,
      )

      // 1. All 4 model catalog sources + explicit_mock opt-in enforcement
      expect(report.catalog.discoveredSources).toEqual([
        "approved_local_cli",
        "explicit_mock",
        "server_config",
        "user_config",
      ])
      expect(report.catalog.mockBlockedWithoutOptIn).toBe(true)

      // 2. Egress destination enforcement (fail closed with 0 driver calls)
      expect(report.egress.cloudBlockedErrorCode).toBe(
        "EGRESS_DESTINATION_DENIED",
      )
      expect(report.egress.driverCallsDuringCloudBlock).toBe(0)

      // 3. Model switching, deterministic thinking-level fallback & capability recording
      expect(report.modelSwitchingAndFallback.initialSubmittedThinking).toBe(
        "high",
      )
      expect(report.modelSwitchingAndFallback.afterLowSwitchRequested).toBe(
        "high",
      )
      expect(report.modelSwitchingAndFallback.afterLowSwitchSubmitted).toBe(
        "low",
      )
      expect(
        report.modelSwitchingAndFallback.afterLowSwitchFallbackApplied,
      ).toBe(true)
      expect(report.modelSwitchingAndFallback.afterOffSwitchSubmitted).toBe(
        "off",
      )
      expect(
        report.modelSwitchingAndFallback.afterOffSwitchFallbackApplied,
      ).toBe(true)
      expect(
        report.modelSwitchingAndFallback.imageBlockedOnTextOnlyErrorCode,
      ).toBe("MODEL_IMAGE_UNSUPPORTED")
      expect(report.modelSwitchingAndFallback.textOnlyTurnSupportsImages).toBe(
        false,
      )
      expect(report.modelSwitchingAndFallback.textOnlyTurnSupportsTools).toBe(
        false,
      )

      // 4. In-flight context compaction preserves pinned domain revisions & tool receipts
      expect(report.compaction.compactedTurnCount).toBeGreaterThan(0)
      expect(
        Object.keys(report.compaction.pinnedRevisionsPreserved).length,
      ).toBeGreaterThan(0)
      expect(report.compaction.preservedToolReceiptCount).toBeGreaterThanOrEqual(
        1,
      )

      // 5. SSE disconnect/resume (strictly monotonic, zero duplicates) + gap snapshot resync
      expect(report.sseResume.normalResumeEventCount).toBeGreaterThan(0)
      expect(report.sseResume.normalResumeStrictlyMonotonic).toBe(true)
      expect(report.sseResume.normalResumeZeroDuplicates).toBe(true)
      expect(report.sseResume.gapResyncRequired).toBe(true)
      expect(report.sseResume.gapSnapshotIncluded).toBe(true)
      expect(report.sseResume.gapFirstFrameIsSnapshot).toBe(true)

      // 6. Tool approval wait, simulated process restart & idempotent replay (executions === 1)
      expect(report.toolRecoveryAndRestart.approvalRecordKind).toBe(
        "tool_execution_approval",
      )
      expect(report.toolRecoveryAndRestart.preRestartExecutionCount).toBe(0)
      expect(report.toolRecoveryAndRestart.postRestartExecutionCount).toBe(1)
      expect(report.toolRecoveryAndRestart.duplicateApprovalReplayed).toBe(true)
      expect(report.toolRecoveryAndRestart.duplicateTurnReplayed).toBe(true)
      expect(report.toolRecoveryAndRestart.finalExecutionCount).toBe(1)
      expect(report.toolRecoveryAndRestart.externalReceiptId).toBeTruthy()

      // 7. Expired authorization -> awaiting_rebind -> stale observation invalidation -> rebind recovery
      expect(report.scopeRebind.expiredErrorCode).toBe(
        "SESSION_AWAITING_REBIND",
      )
      expect(report.scopeRebind.sessionStatusWhileExpired).toBe(
        "awaiting_rebind",
      )
      expect(
        report.scopeRebind.preExpiryObservationsInvalidated,
      ).toBeGreaterThanOrEqual(1)
      expect(report.scopeRebind.statusAfterRebind).toBe("idle")
      expect(report.scopeRebind.epochAfterRebind).not.toBe(
        report.scopeRebind.epochBeforeRebind,
      )
      expect(report.scopeRebind.postRebindTurnSucceeded).toBe(true)
    })
  }
})

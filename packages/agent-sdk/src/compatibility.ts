export const AGENT_SDK_COMPATIBILITY = {
  packageName: "@medical-spatial/agent-sdk",
  packageVersion: "0.1.0",
  protocolVersion: "1.0",
  piDurableBaselineVersion: "1.7.0",
  owner: "medical-spatial",
  intendedHosts: ["medical-spatial-studio", "clinmesh"] as const,
  capabilities: {
    modelSources: [
      "server_config",
      "user_config",
      "approved_local_cli",
      "explicit_mock",
    ] as const,
    thinkingLevels: [
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ] as const,
    egressDestinationPolicy: true,
    inFlightCompaction: true,
    monotonicSseResumeWithGapSnapshot: true,
    scopeRefreshAndRebindWait: true,
    durableToolApprovalAndIdempotentReplay: true,
  },
} as const

export type AgentSdkCompatibility = typeof AGENT_SDK_COMPATIBILITY

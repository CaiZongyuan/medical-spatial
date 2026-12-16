import type {
  CreateSessionRequest,
  HostIdentityPort,
  HostRebindGrant,
  HostScopeRefreshResult,
  HostSessionScope,
  HostToolDefinition,
  HostToolRegistryPort,
} from "../../src/index.js"
import {
  InMemoryHostStorage,
  type DualHostContractFixture,
  type DualHostContractHarness,
} from "../../src/testing.js"

/**
 * Host 1: Medical Spatial Studio Host Fixture
 * - Owns project/study/revision/commentGrant scope, Medical SDK observation &
 *   draft tools, and clinical pixel egress policy.
 * - Contains ZERO HIS / patient / encounter / Hono / SQLite code.
 */
export function createStudioMedicalHostFixture(): DualHostContractFixture {
  return {
    hostName: "Medical Spatial Studio Host",
    createHarness(): DualHostContractHarness {
      const storage = new InMemoryHostStorage()
      let authStatus: "active" | "expired" = "active"
      let currentEpoch = "studio-grant-epoch-1"
      let currentRevisions: Record<string, string> = {
        volume: "vol-liver-ct@1",
        segmentation: "seg-liver-case@1",
      }
      let readExecutions = 0
      let draftExecutions = 0

      const identity: HostIdentityPort = {
        async resolveInitialScope(
          request: CreateSessionRequest,
        ): Promise<HostSessionScope> {
          return {
            workspaceId: request.workspaceId,
            principalId: request.principalId ?? "researcher-studio-01",
            actorRole: "imaging-researcher",
            authorizationEpoch: currentEpoch,
            pinnedRevisions: { ...currentRevisions },
            domainAttributes: {
              projectId: "proj-liver-study",
              studyId: "study-ct-001",
              commentGrantId: "cgrant-roi-edit-1",
              allowedSegment: "seg-tumor",
            },
          }
        },
        async refreshScope(session): Promise<HostScopeRefreshResult> {
          if (authStatus === "expired") {
            return {
              status: "expired",
              scope: session.scope,
              staleObservationReason: "studio_comment_grant_expired",
            }
          }
          return {
            status: "active",
            scope: {
              ...session.scope,
              authorizationEpoch: currentEpoch,
              pinnedRevisions: { ...currentRevisions },
            },
          }
        },
        async validateRebindScope(
          session,
          freshGrant: HostRebindGrant,
        ): Promise<HostScopeRefreshResult> {
          if (!freshGrant.grantToken.startsWith("studio-fresh-")) {
            return { status: "revoked", scope: session.scope }
          }
          authStatus = "active"
          currentEpoch = freshGrant.authorizationEpoch ?? "studio-grant-epoch-2"
          if (freshGrant.pinnedRevisions) {
            currentRevisions = { ...freshGrant.pinnedRevisions }
          }
          return {
            status: "active",
            scope: {
              ...session.scope,
              authorizationEpoch: currentEpoch,
              pinnedRevisions: { ...currentRevisions },
              domainAttributes: {
                ...session.scope.domainAttributes,
                ...(freshGrant.domainAttributes ?? {}),
              },
            },
          }
        },
        async authorizeSessionAccess({ session, actorId, action }) {
          if (actorId === session.scope.principalId) {
            return { allowed: true }
          }
          if (
            action === "resolve_tool_approval" &&
            actorId === "clinician-reviewer-01"
          ) {
            return { allowed: true, reason: "delegated_clinical_reviewer" }
          }
          return { allowed: false, reason: "cross_actor_access_denied" }
        },
      }

      const observationBundleTool: HostToolDefinition = {
        name: "medical.observation.bundle",
        description:
          "Read multi-scale calibrated CT slices and ROI statistics via Medical SDK.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          readExecutions += 1
          return {
            output: {
              projectId: ctx.scope.domainAttributes.projectId,
              volumeRef: ctx.scope.pinnedRevisions.volume,
              segmentationRef: ctx.scope.pinnedRevisions.segmentation,
              roiIjk: args.roiIjk,
              meanHu: 248.4,
            },
            externalReceiptId: `core-obs-${readExecutions}`,
            observationSummary: `Observed ${ctx.scope.pinnedRevisions.volume} ROI meanHu=248.4`,
          }
        },
      }

      const draftStrokeTool: HostToolDefinition = {
        name: "medical.draft.apply_stroke",
        description:
          "Apply an ROI-bounded candidate mask stroke via Medical SDK (requires operator execution approval; never approves medical revision).",
        sideEffectKind: "draft",
        requiresHumanApproval: true,
        idempotent: true,
        async execute(args, ctx) {
          draftExecutions += 1
          return {
            output: {
              draftHead: "seg-liver-case@2",
              segmentId: args.segmentId,
              addedVoxels: 9,
              approvedHead: null,
              approvalId: ctx.approvalId,
            },
            externalReceiptId: `core-op-draft-${draftExecutions}`,
            observationSummary: `Created candidate draft seg-liver-case@2 (+9 voxels, approvedHead=null)`,
          }
        },
      }

      const toolMap = new Map<string, HostToolDefinition>([
        [observationBundleTool.name, observationBundleTool],
        [draftStrokeTool.name, draftStrokeTool],
      ])

      const tools: HostToolRegistryPort = {
        async listTools() {
          return Array.from(toolMap.values())
        },
        async getTool(name) {
          return toolMap.get(name) ?? null
        },
      }

      return {
        hostName: "Medical Spatial Studio Host",
        hostKind: "studio-medical",
        storage,
        identity,
        tools,
        egressPolicy: {
          allowedDestinations: ["local_loopback", "private_lan"],
          allowCloudText: false,
          allowCloudImages: false,
          requireExplicitMockOptIn: true,
        },
        catalogInputs: {
          serverConfigModels: [
            {
              providerId: "studio-server-vllm",
              modelId: "qwen-vl-local-high",
              displayName: "Studio Local VLM (High)",
              api: "openai-completions",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:8080/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "minimal", "low", "medium", "high"],
              defaultThinkingLevel: "high",
              isDefault: true,
            },
            {
              providerId: "studio-server-vllm",
              modelId: "fast-text-only",
              displayName: "Studio Local Fast Text Only",
              api: "openai-completions",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:8080/v1",
              supportsImages: false,
              supportsTools: false,
              reasoning: false,
              supportedThinkingLevels: ["off"],
              defaultThinkingLevel: "off",
            },
          ],
          userConfigModels: [
            {
              providerId: "studio-user-cloud",
              modelId: "cloud-frontier-vision",
              displayName: "User BYOK Cloud Vision",
              api: "anthropic-messages",
              destinationClass: "external_cloud",
              endpointUrl: "https://api.example.invalid/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "low", "medium", "high", "max"],
              defaultThinkingLevel: "medium",
            },
          ],
          approvedLocalCliModels: [
            {
              providerId: "approved-local-pi",
              modelId: "local-cli-low-reasoner",
              displayName: "Approved Local CLI (Low Thinking)",
              api: "local-cli",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:11434/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "minimal", "low"],
              defaultThinkingLevel: "low",
            },
          ],
          approvedLocalCliProviderIds: ["approved-local-pi"],
          explicitMockModels: [
            {
              providerId: "explicit-mock",
              modelId: "mock-studio-v1",
              displayName: "Studio Deterministic Mock",
              api: "mock",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:0/mock",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "low", "medium", "high"],
              defaultThinkingLevel: "medium",
            },
          ],
        },
        models: {
          highVisionToolModel: {
            providerId: "studio-server-vllm",
            modelId: "qwen-vl-local-high",
          },
          lowThinkingModel: {
            providerId: "approved-local-pi",
            modelId: "local-cli-low-reasoner",
          },
          textOnlyNoReasoningModel: {
            providerId: "studio-server-vllm",
            modelId: "fast-text-only",
          },
          externalCloudModel: {
            providerId: "studio-user-cloud",
            modelId: "cloud-frontier-vision",
          },
          explicitMockModel: {
            providerId: "explicit-mock",
            modelId: "mock-studio-v1",
          },
        },
        createInitialSessionRequest: () => ({
          sessionId: "sess-studio-contract-1",
          title: "Studio Lesion ROI Review",
          workspaceId: "ws-studio-liver-research",
          principalId: "researcher-studio-01",
        }),
        sampleImagePart: {
          type: "image",
          mimeType: "image/png",
          byteLength: 48_200,
          digest: "sha256:ct-slice-z08-roi-crop",
          label: "axial-z08-crop",
        },
        readToolCall: {
          name: "medical.observation.bundle",
          arguments: { roiIjk: [13, 18, 8, 13, 8, 9], segmentId: "seg-tumor" },
          idempotencyKey: "studio-obs-idem-1",
        },
        approvalToolCall: {
          name: "medical.draft.apply_stroke",
          arguments: {
            segmentId: "seg-tumor",
            voxels: [[15, 10, 8]],
            baseRevision: "seg-liver-case@1",
          },
          idempotencyKey: "studio-draft-idem-1",
        },
        operatorId: "clinician-reviewer-01",
        expireAuthorization() {
          authStatus = "expired"
        },
        createFreshRebindGrant(): HostRebindGrant {
          return {
            grantToken: "studio-fresh-grant-2",
            authorizationEpoch: "studio-grant-epoch-2",
            pinnedRevisions: {
              volume: "vol-liver-ct@1",
              segmentation: "seg-liver-case@2",
            },
            domainAttributes: {
              commentGrantId: "cgrant-roi-edit-2",
            },
          }
        },
        getApprovalToolExecutionCount: () => draftExecutions,
        getReadToolExecutionCount: () => readExecutions,
      }
    },
  }
}

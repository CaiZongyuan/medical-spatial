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
 * Host 2: ClinMesh-Style Clinical Host Fixture
 * - Owns HIS patient/encounter/role/epoch scope, clinical lookup & order tools,
 *   and host-local session storage.
 * - Contains ZERO Medical Spatial imaging / volume / segmentation / Core code.
 */
export function createClinMeshClinicalHostFixture(): DualHostContractFixture {
  return {
    hostName: "ClinMesh-Style Clinical Host",
    createHarness(): DualHostContractHarness {
      const storage = new InMemoryHostStorage()
      let authStatus: "active" | "expired" = "active"
      let currentEpoch = "his-sim-epoch-1"
      let currentRevisions: Record<string, string> = {
        encounter: "enc-outpatient-402@3",
        medicationList: "meds-402@2",
      }
      let readExecutions = 0
      let orderExecutions = 0

      const identity: HostIdentityPort = {
        async resolveInitialScope(
          request: CreateSessionRequest,
        ): Promise<HostSessionScope> {
          return {
            workspaceId: request.workspaceId,
            principalId: request.principalId ?? "physician-attending-09",
            actorRole: "attending-physician",
            authorizationEpoch: currentEpoch,
            pinnedRevisions: { ...currentRevisions },
            domainAttributes: {
              patientId: "pat-sim-402",
              encounterId: "enc-outpatient-402",
              caseId: "case-cardio-402",
              roleCode: "attending-physician",
            },
          }
        },
        async refreshScope(session): Promise<HostScopeRefreshResult> {
          if (authStatus === "expired") {
            return {
              status: "expired",
              scope: session.scope,
              staleObservationReason: "his_ephemeral_auth_ttl_expired",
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
          if (!freshGrant.grantToken.startsWith("his-fresh-")) {
            return { status: "revoked", scope: session.scope }
          }
          authStatus = "active"
          currentEpoch = freshGrant.authorizationEpoch ?? "his-sim-epoch-2"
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
      }

      const readVisibleCaseTool: HostToolDefinition = {
        name: "his.read_visible_case",
        description:
          "Read visible encounter facts, recent labs, and active medications.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          readExecutions += 1
          return {
            output: {
              encounterId: ctx.scope.domainAttributes.encounterId,
              encounterRef: ctx.scope.pinnedRevisions.encounter,
              section: args.section,
              eGFR: 54,
            },
            externalReceiptId: `his-read-${readExecutions}`,
            observationSummary: `Read encounter ${ctx.scope.pinnedRevisions.encounter} labs eGFR=54`,
          }
        },
      }

      const draftOrderSetTool: HostToolDefinition = {
        name: "his.draft_order_set",
        description:
          "Draft a structured clinical order set in HIS (requires attending confirmation).",
        sideEffectKind: "write",
        requiresHumanApproval: true,
        idempotent: true,
        async execute(args, ctx) {
          orderExecutions += 1
          return {
            output: {
              orderDraftId: `ord-draft-${orderExecutions}`,
              encounterId: ctx.scope.domainAttributes.encounterId,
              orderCode: args.orderCode,
              signed: false,
              approvalId: ctx.approvalId,
            },
            externalReceiptId: `his-order-receipt-${orderExecutions}`,
            observationSummary: `Drafted HIS order ${String(args.orderCode)} (unsigned)`,
          }
        },
      }

      const toolMap = new Map<string, HostToolDefinition>([
        [readVisibleCaseTool.name, readVisibleCaseTool],
        [draftOrderSetTool.name, draftOrderSetTool],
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
        hostName: "ClinMesh-Style Clinical Host",
        hostKind: "clinmesh-clinical",
        storage,
        identity,
        tools,
        egressPolicy: {
          allowedDestinations: ["local_loopback"],
          allowCloudText: false,
          allowCloudImages: false,
          requireExplicitMockOptIn: true,
        },
        catalogInputs: {
          serverConfigModels: [
            {
              providerId: "clinmesh-hospital-gateway",
              modelId: "clinical-vlm-high",
              displayName: "Hospital Local Clinical VLM",
              api: "openai-responses",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:9000/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "low", "medium", "high", "xhigh"],
              defaultThinkingLevel: "high",
              isDefault: true,
            },
            {
              providerId: "clinmesh-hospital-gateway",
              modelId: "clinical-summary-text-only",
              displayName: "Hospital Summary Text Model",
              api: "openai-completions",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:9000/v1",
              supportsImages: false,
              supportsTools: false,
              reasoning: false,
              supportedThinkingLevels: ["off"],
              defaultThinkingLevel: "off",
            },
          ],
          userConfigModels: [
            {
              providerId: "clinmesh-byok-cloud",
              modelId: "cloud-llm-vision",
              displayName: "BYOK External Cloud Model",
              api: "openai-responses",
              destinationClass: "external_cloud",
              endpointUrl: "https://cloud.example.invalid/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "low", "medium", "high"],
              defaultThinkingLevel: "medium",
            },
          ],
          approvedLocalCliModels: [
            {
              providerId: "approved-local-codex",
              modelId: "codex-local-low",
              displayName: "Approved Local CLI (Low Effort)",
              api: "local-cli",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:11435/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "minimal", "low"],
              defaultThinkingLevel: "low",
            },
          ],
          approvedLocalCliProviderIds: ["approved-local-codex"],
          explicitMockModels: [
            {
              providerId: "explicit-mock",
              modelId: "mock-clinmesh-v1",
              displayName: "ClinMesh Deterministic Mock",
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
            providerId: "clinmesh-hospital-gateway",
            modelId: "clinical-vlm-high",
          },
          lowThinkingModel: {
            providerId: "approved-local-codex",
            modelId: "codex-local-low",
          },
          textOnlyNoReasoningModel: {
            providerId: "clinmesh-hospital-gateway",
            modelId: "clinical-summary-text-only",
          },
          externalCloudModel: {
            providerId: "clinmesh-byok-cloud",
            modelId: "cloud-llm-vision",
          },
          explicitMockModel: {
            providerId: "explicit-mock",
            modelId: "mock-clinmesh-v1",
          },
        },
        createInitialSessionRequest: () => ({
          sessionId: "sess-clinmesh-contract-1",
          title: "ClinMesh Outpatient Cardiology Consult",
          workspaceId: "ws-clinmesh-hospital-sim",
          principalId: "physician-attending-09",
        }),
        sampleImagePart: {
          type: "image",
          mimeType: "image/png",
          byteLength: 32_100,
          digest: "sha256:ecg-lead-ii-strip-402",
          label: "ecg-strip-402",
        },
        readToolCall: {
          name: "his.read_visible_case",
          arguments: { section: "renal-labs", encounterId: "enc-outpatient-402" },
          idempotencyKey: "his-read-idem-1",
        },
        approvalToolCall: {
          name: "his.draft_order_set",
          arguments: {
            orderCode: "RENAL-PANEL-FOLLOWUP",
            priority: "routine",
          },
          idempotencyKey: "his-order-idem-1",
        },
        operatorId: "physician-attending-09",
        expireAuthorization() {
          authStatus = "expired"
        },
        createFreshRebindGrant(): HostRebindGrant {
          return {
            grantToken: "his-fresh-reauth-2",
            authorizationEpoch: "his-sim-epoch-2",
            pinnedRevisions: {
              encounter: "enc-outpatient-402@4",
              medicationList: "meds-402@2",
            },
          }
        },
        getApprovalToolExecutionCount: () => orderExecutions,
        getReadToolExecutionCount: () => readExecutions,
      }
    },
  }
}

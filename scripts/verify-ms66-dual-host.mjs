import assert from "node:assert/strict"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const AGENT_SDK_INDEX = pathToFileURL(
  resolve(REPO_ROOT, "packages/agent-sdk/dist/index.js"),
).href
const AGENT_SDK_TESTING = pathToFileURL(
  resolve(REPO_ROOT, "packages/agent-sdk/dist/testing.js"),
).href

const { AGENT_SDK_COMPATIBILITY } = await import(AGENT_SDK_INDEX)
const { InMemoryHostStorage, executeDualHostContractScenario } = await import(
  AGENT_SDK_TESTING
)

const SHARED_SHIP_INPUT =
  "M5 Ship Dual-Host Verification: discover 4 model sources, block unauthorized cloud egress, switch models with thinking-level fallback, compact context while preserving pinned revisions, resume monotonic SSE after disconnect/gap, recover approval-gated tool across restart with idempotent replay, and rebind after scope expiry."

function createStudioHostFixture() {
  return {
    hostName: "Medical Spatial Studio Host",
    createHarness() {
      const storage = new InMemoryHostStorage()
      let authStatus = "active"
      let epoch = "studio-grant-epoch-1"
      let revisions = {
        volume: "vol-liver-ct@1",
        segmentation: "seg-liver-case@1",
      }
      let readCount = 0
      let draftCount = 0

      return {
        hostName: "Medical Spatial Studio Host",
        hostKind: "studio-medical",
        storage,
        identity: {
          async resolveInitialScope(request) {
            return {
              workspaceId: request.workspaceId,
              principalId: request.principalId ?? "researcher-studio-01",
              actorRole: "imaging-researcher",
              authorizationEpoch: epoch,
              pinnedRevisions: { ...revisions },
              domainAttributes: {
                projectId: "proj-liver-study",
                studyId: "study-ct-001",
                commentGrantId: "cgrant-roi-edit-1",
              },
            }
          },
          async refreshScope(session) {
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
                authorizationEpoch: epoch,
                pinnedRevisions: { ...revisions },
              },
            }
          },
          async validateRebindScope(session, freshGrant) {
            if (!freshGrant.grantToken.startsWith("studio-fresh-")) {
              return { status: "revoked", scope: session.scope }
            }
            authStatus = "active"
            epoch = freshGrant.authorizationEpoch ?? "studio-grant-epoch-2"
            if (freshGrant.pinnedRevisions) {
              revisions = { ...freshGrant.pinnedRevisions }
            }
            return {
              status: "active",
              scope: {
                ...session.scope,
                authorizationEpoch: epoch,
                pinnedRevisions: { ...revisions },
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
        },
        tools: {
          async listTools() {
            return [
              {
                name: "medical.observation.bundle",
                description: "Read multi-scale calibrated CT ROI observations.",
                sideEffectKind: "read",
                requiresHumanApproval: false,
                idempotent: true,
                async execute(args, ctx) {
                  readCount += 1
                  return {
                    output: {
                      volumeRef: ctx.scope.pinnedRevisions.volume,
                      roiIjk: args.roiIjk,
                      meanHu: 248.4,
                    },
                    externalReceiptId: `core-obs-${readCount}`,
                    observationSummary: `Observed ${ctx.scope.pinnedRevisions.volume} meanHu=248.4`,
                  }
                },
              },
              {
                name: "medical.draft.apply_stroke",
                description: "Apply ROI-bounded candidate draft stroke.",
                sideEffectKind: "draft",
                requiresHumanApproval: true,
                idempotent: true,
                async execute(args, ctx) {
                  draftCount += 1
                  return {
                    output: {
                      draftHead: "seg-liver-case@2",
                      segmentId: args.segmentId,
                      approvedHead: null,
                      approvalId: ctx.approvalId,
                    },
                    externalReceiptId: `core-op-draft-${draftCount}`,
                    observationSummary: `Created draft seg-liver-case@2 (approvedHead=null)`,
                  }
                },
              },
            ]
          },
          async getTool(name) {
            const list = await this.listTools()
            return list.find((item) => item.name === name) ?? null
          },
        },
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
              displayName: "Studio Local Text Only",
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
          sessionId: "sess-ship-studio-1",
          title: "Studio Ship Verification",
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
          arguments: { roiIjk: [13, 18, 8, 13, 8, 9] },
          idempotencyKey: "ship-studio-obs-1",
        },
        approvalToolCall: {
          name: "medical.draft.apply_stroke",
          arguments: { segmentId: "seg-tumor", baseRevision: "seg-liver-case@1" },
          idempotencyKey: "ship-studio-draft-1",
        },
        operatorId: "clinician-reviewer-01",
        expireAuthorization() {
          authStatus = "expired"
        },
        createFreshRebindGrant: () => ({
          grantToken: "studio-fresh-grant-2",
          authorizationEpoch: "studio-grant-epoch-2",
          pinnedRevisions: {
            volume: "vol-liver-ct@1",
            segmentation: "seg-liver-case@2",
          },
        }),
        getApprovalToolExecutionCount: () => draftCount,
        getReadToolExecutionCount: () => readCount,
      }
    },
  }
}

function createClinMeshHostFixture() {
  return {
    hostName: "ClinMesh-Style Clinical Host",
    createHarness() {
      const storage = new InMemoryHostStorage()
      let authStatus = "active"
      let epoch = "his-sim-epoch-1"
      let revisions = {
        encounter: "enc-outpatient-402@3",
        medicationList: "meds-402@2",
      }
      let readCount = 0
      let orderCount = 0

      return {
        hostName: "ClinMesh-Style Clinical Host",
        hostKind: "clinmesh-clinical",
        storage,
        identity: {
          async resolveInitialScope(request) {
            return {
              workspaceId: request.workspaceId,
              principalId: request.principalId ?? "physician-attending-09",
              actorRole: "attending-physician",
              authorizationEpoch: epoch,
              pinnedRevisions: { ...revisions },
              domainAttributes: {
                patientId: "pat-sim-402",
                encounterId: "enc-outpatient-402",
                caseId: "case-cardio-402",
              },
            }
          },
          async refreshScope(session) {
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
                authorizationEpoch: epoch,
                pinnedRevisions: { ...revisions },
              },
            }
          },
          async validateRebindScope(session, freshGrant) {
            if (!freshGrant.grantToken.startsWith("his-fresh-")) {
              return { status: "revoked", scope: session.scope }
            }
            authStatus = "active"
            epoch = freshGrant.authorizationEpoch ?? "his-sim-epoch-2"
            if (freshGrant.pinnedRevisions) {
              revisions = { ...freshGrant.pinnedRevisions }
            }
            return {
              status: "active",
              scope: {
                ...session.scope,
                authorizationEpoch: epoch,
                pinnedRevisions: { ...revisions },
              },
            }
          },
          async authorizeSessionAccess({ session, actorId }) {
            return actorId === session.scope.principalId
              ? { allowed: true }
              : { allowed: false, reason: "his_session_owner_mismatch" }
          },
        },
        tools: {
          async listTools() {
            return [
              {
                name: "his.read_visible_case",
                description: "Read visible clinical encounter labs & chart.",
                sideEffectKind: "read",
                requiresHumanApproval: false,
                idempotent: true,
                async execute(args, ctx) {
                  readCount += 1
                  return {
                    output: {
                      encounterRef: ctx.scope.pinnedRevisions.encounter,
                      section: args.section,
                      eGFR: 54,
                    },
                    externalReceiptId: `his-read-${readCount}`,
                    observationSummary: `Read ${ctx.scope.pinnedRevisions.encounter} eGFR=54`,
                  }
                },
              },
              {
                name: "his.draft_order_set",
                description: "Draft clinical order set pending attending approval.",
                sideEffectKind: "write",
                requiresHumanApproval: true,
                idempotent: true,
                async execute(args, ctx) {
                  orderCount += 1
                  return {
                    output: {
                      orderDraftId: `ord-draft-${orderCount}`,
                      orderCode: args.orderCode,
                      approvalId: ctx.approvalId,
                    },
                    externalReceiptId: `his-order-receipt-${orderCount}`,
                    observationSummary: `Drafted HIS order ${String(args.orderCode)}`,
                  }
                },
              },
            ]
          },
          async getTool(name) {
            const list = await this.listTools()
            return list.find((item) => item.name === name) ?? null
          },
        },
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
          sessionId: "sess-ship-clinmesh-1",
          title: "ClinMesh Ship Verification",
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
          arguments: { section: "renal-labs" },
          idempotencyKey: "ship-his-read-1",
        },
        approvalToolCall: {
          name: "his.draft_order_set",
          arguments: { orderCode: "RENAL-PANEL-FOLLOWUP" },
          idempotencyKey: "ship-his-order-1",
        },
        operatorId: "physician-attending-09",
        expireAuthorization() {
          authStatus = "expired"
        },
        createFreshRebindGrant: () => ({
          grantToken: "his-fresh-reauth-2",
          authorizationEpoch: "his-sim-epoch-2",
          pinnedRevisions: {
            encounter: "enc-outpatient-402@4",
            medicationList: "meds-402@2",
          },
        }),
        getApprovalToolExecutionCount: () => orderCount,
        getReadToolExecutionCount: () => readCount,
      }
    },
  }
}

const studioReport = await executeDualHostContractScenario(
  createStudioHostFixture(),
  SHARED_SHIP_INPUT,
)
const clinMeshReport = await executeDualHostContractScenario(
  createClinMeshHostFixture(),
  SHARED_SHIP_INPUT,
)

for (const report of [studioReport, clinMeshReport]) {
  assert.deepEqual(report.catalog.discoveredSources, [
    "approved_local_cli",
    "explicit_mock",
    "server_config",
    "user_config",
  ])
  assert.equal(report.catalog.mockBlockedWithoutOptIn, true)
  assert.equal(report.egress.cloudBlockedErrorCode, "EGRESS_DESTINATION_DENIED")
  assert.equal(report.egress.driverCallsDuringCloudBlock, 0)
  assert.equal(report.modelSwitchingAndFallback.afterLowSwitchSubmitted, "low")
  assert.equal(report.modelSwitchingAndFallback.afterOffSwitchSubmitted, "off")
  assert.equal(
    report.modelSwitchingAndFallback.imageBlockedOnTextOnlyErrorCode,
    "MODEL_IMAGE_UNSUPPORTED",
  )
  assert.equal(report.sseResume.normalResumeStrictlyMonotonic, true)
  assert.equal(report.sseResume.normalResumeZeroDuplicates, true)
  assert.equal(report.sseResume.gapResyncRequired, true)
  assert.equal(report.sseResume.gapFirstFrameIsSnapshot, true)
  assert.equal(report.toolRecoveryAndRestart.finalExecutionCount, 1)
  assert.equal(report.toolRecoveryAndRestart.duplicateApprovalReplayed, true)
  assert.equal(report.toolRecoveryAndRestart.duplicateTurnReplayed, true)
  assert.equal(report.scopeRebind.expiredErrorCode, "SESSION_AWAITING_REBIND")
  assert.equal(report.scopeRebind.postRebindTurnSucceeded, true)
}

const output = {
  ok: true,
  compatibility: AGENT_SDK_COMPATIBILITY,
  sharedInput: SHARED_SHIP_INPUT,
  hosts: [studioReport, clinMeshReport],
}
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)

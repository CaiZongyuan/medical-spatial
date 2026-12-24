import type { AiModelConfig } from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"
import type {
  AiModelProviderAdapter,
  AiProviderAvailability,
  AiProviderSegmentationRequest,
  AiProviderSegmentationResult,
} from "./types.js"

/**
 * Isolated External CLI Provider Adapter reserved for Phase 4 FSL (`BET` / `FLIRT`).
 *
 * Enforces strict non-bundled license boundary: FSL executables are NEVER bundled with
 * Medical Spatial Core/Worker and are invoked only when an operator explicitly configures
 * an external user-installed runtime (Linux/macOS or Windows WSL2), with zero local paths
 * leaked into Core public payloads.
 */
export interface ExternalCliToolHandler {
  readonly toolId: string
  readonly licenseNotice: string
  execute(
    request: AiProviderSegmentationRequest,
  ): Promise<AiProviderSegmentationResult>
}

export interface ExternalCliAiProviderOptions {
  readonly tools?: Readonly<Record<string, ExternalCliToolHandler>>
}

export class ExternalCliAiProviderAdapter implements AiModelProviderAdapter {
  readonly id = "external-cli"
  readonly kind = "external-cli" as const
  readonly displayName = "External CLI Provider (FSL BET/FLIRT Non-Bundled Boundary)"
  readonly supportsPrompts = false
  readonly supportedBackends = ["external-cli"] as const

  private readonly tools: Readonly<Record<string, ExternalCliToolHandler>>

  constructor(options: ExternalCliAiProviderOptions = {}) {
    this.tools = options.tools ?? {}
  }

  async inspectAvailability(
    _config: AiModelConfig,
  ): Promise<AiProviderAvailability> {
    const toolCount = Object.keys(this.tools).length
    return {
      descriptor: {
        id: this.id,
        kind: this.kind,
        displayName: this.displayName,
        available: toolCount > 0,
        supportsPrompts: false,
        bundled: false,
        licenseBoundary:
          "Non-commercial external binary only (FSL BET/FLIRT never bundled in Core)",
        supportedBackends: [...this.supportedBackends],
        note:
          toolCount > 0
            ? `${toolCount} user-configured external CLI tool(s) available.`
            : "Reserved for Phase 4 user-installed external CLI tools (e.g. FSL BET/FLIRT).",
      },
    }
  }

  async runSegmentation(
    request: AiProviderSegmentationRequest,
  ): Promise<AiProviderSegmentationResult> {
    const handler = this.tools[request.modelSpec.id]
    if (!handler) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        `External CLI tool for model "${request.modelSpec.id}" is not configured. Non-commercial external CLI binaries (such as FSL BET/FLIRT) are intentionally not bundled with Medical Spatial Core.`,
        {
          details: {
            reason: "EXTERNAL_CLI_NOT_CONFIGURED",
            providerId: this.id,
            bundled: false,
          },
          suggestions: [
            "Configure an external user-installed CLI handler or choose a local uv/HTTP model backend.",
          ],
        },
      )
    }
    return handler.execute(request)
  }
}

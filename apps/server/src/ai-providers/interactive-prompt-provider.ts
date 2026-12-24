import {
  type AiModelConfig,
  type AiPromptItem,
  AiPromptItemSchema,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"
import type {
  AiModelProviderAdapter,
  AiProviderAvailability,
  AiProviderSegmentationRequest,
  AiProviderSegmentationResult,
} from "./types.js"

/**
 * Interactive Prompt 3D Segmentation Provider Adapter reserved for future `nnInteractive`.
 *
 * Accepts positive/negative patient-LPS `AiPromptItem[]` (`point` | `box` | `scribble`)
 * strictly validated before inference and designed to write into ROI-bounded drafts
 * (`resultMode: "local-mask-draft"`).
 */
export interface InteractivePromptEngineHandler {
  readonly engineName: string
  readonly engineVersion: string
  inferFromPrompts(
    request: AiProviderSegmentationRequest & {
      readonly prompts: readonly AiPromptItem[]
    },
  ): Promise<AiProviderSegmentationResult>
}

export interface InteractivePromptAiProviderOptions {
  readonly engineHandler?: InteractivePromptEngineHandler
}

export class InteractivePromptAiProviderAdapter
  implements AiModelProviderAdapter
{
  readonly id = "interactive-prompt"
  readonly kind = "interactive-prompt" as const
  readonly displayName = "Interactive Prompt 3D Provider (nnInteractive Boundary)"
  readonly supportsPrompts = true
  readonly supportedBackends = ["interactive-prompt"] as const

  private readonly engineHandler?: InteractivePromptEngineHandler

  constructor(options: InteractivePromptAiProviderOptions = {}) {
    this.engineHandler = options.engineHandler
  }

  async inspectAvailability(
    _config: AiModelConfig,
  ): Promise<AiProviderAvailability> {
    return {
      descriptor: {
        id: this.id,
        kind: this.kind,
        displayName: this.displayName,
        available: Boolean(this.engineHandler),
        supportsPrompts: true,
        bundled: false,
        licenseBoundary:
          "ROI-bounded patient-LPS interactive prompt adapter (nnInteractive)",
        supportedBackends: [...this.supportedBackends],
        note: this.engineHandler
          ? `Connected interactive prompt engine: ${this.engineHandler.engineName}@${this.engineHandler.engineVersion}`
          : "Reserved interface accepting patient-LPS point/box/scribble prompts into ROI-bounded drafts.",
      },
    }
  }

  async runSegmentation(
    request: AiProviderSegmentationRequest,
  ): Promise<AiProviderSegmentationResult> {
    const prompts = request.prompts ?? []
    if (prompts.length === 0) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Interactive prompt segmentation requires at least one patient-LPS prompt (point, box, or scribble).",
        { details: { field: "prompts" } },
      )
    }
    const validatedPrompts: AiPromptItem[] = prompts.map((p) =>
      AiPromptItemSchema.parse(p),
    )
    if (!this.engineHandler) {
      throw new CoreStoreError(
        "WORKER_UNAVAILABLE",
        "Interactive prompt 3D segmentation provider (nnInteractive) is not attached to this runtime.",
        {
          retryable: false,
          details: {
            reason: "INTERACTIVE_PROMPT_PROVIDER_UNAVAILABLE",
            promptCount: validatedPrompts.length,
          },
          suggestions: [
            "Configure an interactive prompt engine adapter or switch to an automated segmentation backend.",
          ],
        },
      )
    }
    return this.engineHandler.inferFromPrompts({
      ...request,
      prompts: validatedPrompts,
    })
  }
}

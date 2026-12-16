import { estimateTextTokens } from "./digest.js"
import type {
  CompactionSummaryRequest,
  ModelInferenceDriverPort,
  ModelTurnRequest,
  ModelTurnResponse,
} from "./ports.js"

export type MockTurnResponder = (
  request: ModelTurnRequest,
  callIndex: number,
) => ModelTurnResponse | Promise<ModelTurnResponse>

export interface RecordedModelTurnCall {
  callIndex: number
  request: ModelTurnRequest
  response: ModelTurnResponse
}

/**
 * Explicit deterministic inference driver for offline CI, dual-host contract
 * verification, and reproducible debugging. Records every single call so tests
 * can assert exact submitted thinking levels, capabilities, and zero-egress
 * fail-closed enforcement.
 */
export class MockModelDriver implements ModelInferenceDriverPort {
  readonly #queue: Array<ModelTurnResponse | MockTurnResponder> = []
  readonly #calls: RecordedModelTurnCall[] = []
  readonly #defaultResponder?: MockTurnResponder

  constructor(options: { defaultResponder?: MockTurnResponder } = {}) {
    this.#defaultResponder = options.defaultResponder
  }

  enqueueResponse(response: ModelTurnResponse | MockTurnResponder): this {
    this.#queue.push(response)
    return this
  }

  get calls(): readonly RecordedModelTurnCall[] {
    return this.#calls
  }

  get callCount(): number {
    return this.#calls.length
  }

  clearRecordedCalls(): void {
    this.#calls.length = 0
  }

  async invokeTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    const callIndex = this.#calls.length
    const next = this.#queue.shift()

    let response: ModelTurnResponse
    if (typeof next === "function") {
      response = await next(request, callIndex)
    } else if (next !== undefined) {
      response = next
    } else if (this.#defaultResponder !== undefined) {
      response = await this.#defaultResponder(request, callIndex)
    } else {
      const textParts = request.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(" ")
      const toolSuffix =
        request.toolResults && request.toolResults.length > 0
          ? ` | tools=${request.toolResults.map((item) => item.toolName).join(",")}`
          : ""
      const assistantText = `[${request.model.modelId}@${request.submittedThinkingLevel}] ${textParts}${toolSuffix}`.trim()
      const inputTokens =
        estimateTextTokens(textParts) +
        request.history.reduce((sum, msg) => sum + msg.estimatedTokens, 0)
      const outputTokens = estimateTextTokens(assistantText)
      response = {
        assistantText,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
      }
    }

    if (!response.usage) {
      const inputTokens =
        request.parts.reduce(
          (sum, part) =>
            sum + (part.type === "text" ? estimateTextTokens(part.text) : 64),
          0,
        ) + request.history.reduce((sum, msg) => sum + msg.estimatedTokens, 0)
      const outputTokens = estimateTextTokens(response.assistantText)
      response = {
        ...response,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
      }
    }

    this.#calls.push({ callIndex, request, response })
    return response
  }

  async summarizeForCompaction(
    request: CompactionSummaryRequest,
  ): Promise<string> {
    const pinned = Object.entries(request.scope.pinnedRevisions)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")
    const receipts = request.preservedToolReceipts
      .map((receipt) => `${receipt.toolName}:${receipt.receiptId}`)
      .join(", ")
    const note = request.instructions ? ` | note=${request.instructions}` : ""
    return `Compacted ${request.messages.length} messages [workspace=${request.scope.workspaceId}; epoch=${request.scope.authorizationEpoch}; pinned=${pinned || "none"}; receipts=${receipts || "none"}]${note}`
  }
}

export interface StructuredProviderAdapterOptions {
  transport: (request: ModelTurnRequest) => Promise<ModelTurnResponse>
  compactionTransport?: (request: CompactionSummaryRequest) => Promise<string>
}

/**
 * Lightweight structured provider adapter allowing hosts to connect real
 * OpenAI-compatible, Anthropic, Gemini, or local CLI transports without
 * coupling `@medical-spatial/agent-sdk` to any HTTP framework or vendor SDK.
 */
export class StructuredProviderDriver implements ModelInferenceDriverPort {
  readonly #transport: StructuredProviderAdapterOptions["transport"]
  readonly #compactionTransport?: StructuredProviderAdapterOptions["compactionTransport"]

  constructor(options: StructuredProviderAdapterOptions) {
    this.#transport = options.transport
    this.#compactionTransport = options.compactionTransport
  }

  invokeTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    return this.#transport(request)
  }

  summarizeForCompaction(request: CompactionSummaryRequest): Promise<string> {
    if (this.#compactionTransport) {
      return this.#compactionTransport(request)
    }
    return Promise.resolve(
      `Compacted ${request.messages.length} messages for workspace ${request.scope.workspaceId} (epoch ${request.scope.authorizationEpoch}).`,
    )
  }
}

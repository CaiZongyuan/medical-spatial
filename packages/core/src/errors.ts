import {
  type ApiError,
  ApiErrorSchema,
  type ErrorCode,
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"

function sanitizeUnknown(value: unknown): unknown {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value) ? "[redacted-path]" : value
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknown(item))
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeUnknown(v)
    }
    return out
  }
  return value
}

export class CoreStoreError extends Error {
  readonly code: ErrorCode
  readonly retryable: boolean
  readonly details?: Record<string, unknown>
  readonly suggestions?: string[]

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      retryable?: boolean
      details?: Record<string, unknown>
      suggestions?: string[]
      cause?: unknown
    },
  ) {
    super(sanitizePublicMessage(message, `Core store error (${code}).`), {
      cause: options?.cause,
    })
    this.name = "CoreStoreError"
    this.code = code
    this.retryable = options?.retryable ?? false
    this.details = options?.details
      ? (sanitizeUnknown(options.details) as Record<string, unknown>)
      : undefined
    this.suggestions = options?.suggestions?.map((s) =>
      sanitizePublicMessage(s, "Check store configuration and inputs."),
    )
  }

  toApiError(): ApiError {
    return ApiErrorSchema.parse({
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
      retryable: this.retryable,
      ...(this.suggestions && this.suggestions.length > 0
        ? { suggestions: this.suggestions }
        : {}),
    })
  }
}

export function isErrnoException(
  err: unknown,
): err is NodeJS.ErrnoException {
  return (
    err instanceof Error &&
    "code" in err &&
    typeof (err as NodeJS.ErrnoException).code === "string"
  )
}

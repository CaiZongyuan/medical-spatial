import { createHash } from "node:crypto"

function normalizeForCanonicalJson(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON cannot encode non-finite numbers.")
    }
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForCanonicalJson(item))
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry !== undefined) {
        sorted[key] = normalizeForCanonicalJson(entry)
      }
    }
    return sorted
  }
  throw new TypeError(`Unsupported value type in canonical JSON: ${typeof value}`)
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(normalizeForCanonicalJson(value))
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function sha256CanonicalJson(value: unknown): string {
  return createHash("sha256")
    .update(canonicalJsonStringify(value), "utf8")
    .digest("hex")
}

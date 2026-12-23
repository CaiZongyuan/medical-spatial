import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import type {
  LlmByokProviderKind,
  LlmStoredCredentialStatus,
} from "@medical-spatial/contracts"
import { sanitizeBaseUrlHost } from "./local-cli-providers.js"

interface StoredCredentialEntry {
  readonly apiKey: string
  readonly baseUrl?: string
  readonly updatedAt: string
}

interface EncryptedEnvelope {
  readonly version: 1
  readonly ivHex: string
  readonly tagHex: string
  readonly ciphertextHex: string
}

const BYOK_PROVIDERS: readonly LlmByokProviderKind[] = [
  "openai-compatible",
  "anthropic",
  "gemini",
  "ollama",
]

function maskApiKey(key: string): string {
  const trimmed = key.trim()
  if (trimmed.length <= 8) return "••••"
  const prefix = trimmed.slice(0, 3)
  const suffix = trimmed.slice(-4)
  return `${prefix}••••${suffix}`
}

/**
 * Server-side AES-256-GCM encrypted BYOK credential store.
 *
 * Security invariants:
 * - Stored outside business SQLite and NEVER persisted in browser localStorage.
 * - Public status returns ONLY masked previews (`sk-••••1234`) and sanitized hostnames.
 */
export class ServerLlmCredentialStore {
  readonly #filePath: string | null
  readonly #keyPath: string | null
  #keyBuffer: Buffer | null = null
  #entries: Partial<Record<LlmByokProviderKind, StoredCredentialEntry>> = {}

  constructor(stateDir?: string) {
    if (stateDir && stateDir.trim().length > 0) {
      this.#filePath = join(stateDir, "llm-credentials.enc.json")
      this.#keyPath = join(stateDir, "llm-credentials.key")
      this.#loadFromDisk()
    } else {
      this.#filePath = null
      this.#keyPath = null
    }
  }

  getStatus(): Record<LlmByokProviderKind, LlmStoredCredentialStatus> {
    const out = {} as Record<LlmByokProviderKind, LlmStoredCredentialStatus>
    for (const provider of BYOK_PROVIDERS) {
      const entry = this.#entries[provider]
      out[provider] = entry
        ? {
            configured: true,
            keyPreview: maskApiKey(entry.apiKey),
            baseUrlHost: sanitizeBaseUrlHost(entry.baseUrl),
            updatedAt: entry.updatedAt,
          }
        : {
            configured: false,
            keyPreview: null,
            baseUrlHost: null,
            updatedAt: null,
          }
    }
    return out
  }

  save(
    provider: LlmByokProviderKind,
    apiKey: string,
    baseUrl?: string,
  ): LlmStoredCredentialStatus {
    const trimmedKey = apiKey.trim()
    const trimmedBase = baseUrl?.trim()
    this.#entries[provider] = {
      apiKey: trimmedKey,
      ...(trimmedBase ? { baseUrl: trimmedBase } : {}),
      updatedAt: new Date().toISOString(),
    }
    this.#persistToDisk()
    return this.getStatus()[provider]
  }

  delete(provider: LlmByokProviderKind): LlmStoredCredentialStatus {
    delete this.#entries[provider]
    this.#persistToDisk()
    return this.getStatus()[provider]
  }

  resolve(
    provider: LlmByokProviderKind,
  ): { readonly apiKey: string; readonly baseUrl?: string } | null {
    const entry = this.#entries[provider]
    if (!entry) return null
    return {
      apiKey: entry.apiKey,
      ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
    }
  }

  getKnownSecrets(): string[] {
    return Object.values(this.#entries)
      .map((entry) => entry?.apiKey)
      .filter((val): val is string => typeof val === "string" && val.length >= 4)
  }

  #ensureMasterKey(): Buffer {
    if (this.#keyBuffer) return this.#keyBuffer
    if (this.#keyPath && existsSync(this.#keyPath)) {
      try {
        const hex = readFileSync(this.#keyPath, "utf8").trim()
        if (/^[0-9a-f]{64}$/i.test(hex)) {
          this.#keyBuffer = Buffer.from(hex, "hex")
          return this.#keyBuffer
        }
      } catch {
        // regenerate below
      }
    }
    const fresh = randomBytes(32)
    this.#keyBuffer = fresh
    if (this.#keyPath) {
      try {
        mkdirSync(dirname(this.#keyPath), { recursive: true })
        writeFileSync(this.#keyPath, fresh.toString("hex"), {
          encoding: "utf8",
          mode: 0o600,
        })
      } catch {
        // Keep in memory if filesystem is read-only.
      }
    }
    return fresh
  }

  #loadFromDisk(): void {
    if (!this.#filePath || !this.#keyPath) return
    if (!existsSync(this.#filePath) || !existsSync(this.#keyPath)) return
    try {
      const keyHex = readFileSync(this.#keyPath, "utf8").trim()
      if (!/^[0-9a-f]{64}$/i.test(keyHex)) return
      const key = Buffer.from(keyHex, "hex")
      this.#keyBuffer = key
      const env = JSON.parse(
        readFileSync(this.#filePath, "utf8"),
      ) as EncryptedEnvelope
      if (env.version !== 1) return
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(env.ivHex, "hex"),
      )
      decipher.setAuthTag(Buffer.from(env.tagHex, "hex"))
      const plain = Buffer.concat([
        decipher.update(Buffer.from(env.ciphertextHex, "hex")),
        decipher.final(),
      ]).toString("utf8")
      const parsed = JSON.parse(plain) as Record<string, StoredCredentialEntry>
      if (parsed && typeof parsed === "object") {
        for (const p of BYOK_PROVIDERS) {
          const item = parsed[p]
          if (item && typeof item.apiKey === "string" && item.apiKey.trim()) {
            this.#entries[p] = item
          }
        }
      }
    } catch {
      this.#entries = {}
    }
  }

  #persistToDisk(): void {
    if (!this.#filePath) return
    try {
      const key = this.#ensureMasterKey()
      const iv = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key, iv)
      const plaintext = Buffer.from(JSON.stringify(this.#entries), "utf8")
      const ciphertext = Buffer.concat([
        cipher.update(plaintext),
        cipher.final(),
      ])
      const tag = cipher.getAuthTag()
      const payload: EncryptedEnvelope = {
        version: 1,
        ivHex: iv.toString("hex"),
        tagHex: tag.toString("hex"),
        ciphertextHex: ciphertext.toString("hex"),
      }
      mkdirSync(dirname(this.#filePath), { recursive: true })
      writeFileSync(this.#filePath, JSON.stringify(payload), {
        encoding: "utf8",
        mode: 0o600,
      })
    } catch {
      // Fall back silently to memory-only when directory is read-only.
    }
  }
}

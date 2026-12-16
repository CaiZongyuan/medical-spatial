import { redactSecrets } from "@medical-spatial/agent-sdk"

const MAX_DIAGNOSTIC_LENGTH = 360

const SENSITIVE_PATTERNS: ReadonlyArray<{
  readonly label: string
  readonly re: RegExp
  readonly replacement: string
}> = [
  // Inline base64 / data-URI image or DICOM blobs (run BEFORE header scrubbing!)
  {
    label: "data-uri",
    re: /data:(?:image|application)\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/gi,
    replacement: "[BINARY_PAYLOAD_REDACTED]",
  },
  // Query-string tokens / secrets
  {
    label: "query-secret",
    re: /([?&](?:token|session_token|api_key|apikey|access_token|secret|password|key)=)(?!\[REDACTED\])[^&\s"'<>|]+/gi,
    replacement: "$1[REDACTED]",
  },
  // Authorization / Cookie / API key HTTP headers
  {
    label: "auth-header",
    re: /\b(Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token|Cookie|Set-Cookie)\s*:[ \t]*(?!\[REDACTED\])\S[^\r\n;,|]*/gi,
    replacement: "$1: [REDACTED]",
  },
  // GitHub / provider tokens
  {
    label: "provider-token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr|xoxb|xoxp|hf)_[A-Za-z0-9_-]{12,}\b/g,
    replacement: "[REDACTED]",
  },
  // Raw DICOM / PHI / prompt dump markers
  {
    label: "dicom-phi-tag",
    re: /\b(PatientName|PatientID|PatientBirthDate|AccessionNumber|InstitutionName|StudyInstanceUID|SeriesInstanceUID)\s*[:=][ \t]*(?!\[DICOM_REDACTED\])\S[^\r\n,;}|]*/gi,
    replacement: "$1=[DICOM_REDACTED]",
  },
  {
    label: "raw-prompt-dump",
    re: /\b(system_prompt|raw_prompt|full_prompt|dicom_header)\s*[:=][ \t]*(?!\[PROMPT_REDACTED\])\S[^\r\n|]*/gi,
    replacement: "$1=[PROMPT_REDACTED]",
  },
  // Windows drive paths (backslash or forward-slash)
  {
    label: "windows-path",
    re: /(?:[A-Za-z]:\\(?:[^\s"'<>|]+))|(?:[A-Za-z]:\/(?:Users|Windows|Projects|Program Files|DevStorage|tmp|var|home|opt|etc)[^\s"'<>|]*)/gi,
    replacement: "[PATH_REDACTED]",
  },
  // UNC paths
  {
    label: "unc-path",
    re: /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|]+/g,
    replacement: "[PATH_REDACTED]",
  },
  // POSIX local user/system paths
  {
    label: "posix-path",
    re: /(^|[\s"'(=:|])\/(?:Users|home|private\/var|root|etc\/secrets)\/[^\s"'<>|]+/g,
    replacement: "$1[PATH_REDACTED]",
  },
]

/**
 * Strictly sanitizes diagnostic strings before rendering in shared assistant UI.
 * Strips local filesystem paths, bearer/API tokens, auth headers, base64 image payloads,
 * DICOM header/PHI tags, and raw prompt dumps while keeping safe operation IDs,
 * error codes, timings, and resource refs readable.
 */
export function sanitizeDiagnosticText(
  raw: string | null | undefined,
  knownSecrets: Iterable<string> = [],
): string {
  if (!raw) return ""
  let clean = redactSecrets(String(raw), knownSecrets)
  for (const rule of SENSITIVE_PATTERNS) {
    clean = clean.replace(rule.re, rule.replacement)
  }
  clean = clean.replace(/\s+/g, " ").trim()
  if (clean.length > MAX_DIAGNOSTIC_LENGTH) {
    return `${clean.slice(0, MAX_DIAGNOSTIC_LENGTH - 1)}…`
  }
  return clean
}

const SENSITIVE_KEY_RE =
  /(token|secret|password|apikey|api_key|authorization|cookie|prompt|dicom|pixel|imagebase64|rawimage|localpath|filepath|credentials)/i

/**
 * Recursively sanitizes a diagnostic metadata record, dropping secret/binary keys
 * and scrubbing values via `sanitizeDiagnosticText`.
 */
export function sanitizeDiagnosticDetails(
  details: Readonly<Record<string, unknown>> | null | undefined,
  knownSecrets: Iterable<string> = [],
): Record<string, string> {
  if (!details) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(details)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = "[REDACTED]"
      continue
    }
    if (value === null || value === undefined) continue
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[key] = sanitizeDiagnosticText(String(value), knownSecrets)
    } else if (Array.isArray(value)) {
      out[key] = sanitizeDiagnosticText(
        value
          .slice(0, 8)
          .map((item) => (typeof item === "object" ? "[object]" : String(item)))
          .join(", "),
        knownSecrets,
      )
    } else {
      out[key] = "[structured]"
    }
  }
  return out
}

/**
 * Checks whether a rendered string still contains any forbidden local path,
 * bearer/API secret, auth header, data URI, or DICOM tag leak.
 */
export function hasSensitiveLeak(text: string): boolean {
  if (/(Bearer\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/i.test(text)) {
    return true
  }
  if (/\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})\b/.test(text)) {
    return true
  }
  for (const rule of SENSITIVE_PATTERNS) {
    rule.re.lastIndex = 0
    if (rule.re.test(text)) {
      return true
    }
  }
  return false
}

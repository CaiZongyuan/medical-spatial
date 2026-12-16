import { redactSecrets } from "@medical-spatial/agent-sdk"

const MAX_DIAGNOSTIC_LENGTH = 360

const ALREADY_REDACTED =
  "(?!\\[(?:REDACTED|DICOM_REDACTED|PROMPT_REDACTED|PATH_REDACTED|BINARY_PAYLOAD_REDACTED)\\])"

const SENSITIVE_PATTERNS: ReadonlyArray<{
  readonly label: string
  readonly re: RegExp
  readonly replacement: string
}> = [
  // Parameterized or plain inline base64 / data-URI image or DICOM blobs (run BEFORE header scrubbing!)
  {
    label: "data-uri",
    re: /data:(?:image|application)\/[A-Za-z0-9.+-]+(?:;[^;,\s"'<>|]+)*;base64,[A-Za-z0-9+/=]{8,}/gi,
    replacement: "[BINARY_PAYLOAD_REDACTED]",
  },
  // Query-string & inline secret assignments (api_key=, token=, session_token=, secret=, password=, etc.)
  {
    label: "inline-secret-assignment",
    re: new RegExp(
      `((?:^|[\\s?&;,|({"'])(?:token|session_token|api_key|apikey|access_token|refresh_token|secret|password|passwd|auth_token)["']?\\s*[:=][ \\t]*["']?)${ALREADY_REDACTED}[^\\s&"'<>|,;)}\\r\\n]+`,
      "gi",
    ),
    replacement: "$1[REDACTED]",
  },
  // JSON-quoted or plain HTTP authorization / API key / cookie headers
  {
    label: "auth-header",
    re: new RegExp(
      `(["']?(?:Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token|Cookie|Set-Cookie)["']?\\s*[:=][ \\t]*["']?)${ALREADY_REDACTED}[^\\s"'|,;}\\r\\n][^\\r\\n;,|}"']*`,
      "gi",
    ),
    replacement: "$1[REDACTED]",
  },
  // GitHub / Slack / HuggingFace / OpenAI / Google provider tokens
  {
    label: "provider-token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr|xoxb|xoxp|hf)_[A-Za-z0-9_-]{12,}\b/g,
    replacement: "[REDACTED]",
  },
  // Numeric DICOM PHI / study tags e.g. (0010,0010) DOE^JANE or 0008,0050=ACC-123
  {
    label: "dicom-numeric-tag",
    re: /\(?(?:0010|0008),[0-9A-Fa-f]{4}\)?(?:\s*[:=]?\s*(?!\[DICOM_REDACTED\])(?:(?!\(?(?:0010|0008),[0-9A-Fa-f]{4}\b)[^\r\n,;}|"])+)?/g,
    replacement: "[DICOM_REDACTED]",
  },
  // JSON-quoted or plain named DICOM / PHI tags
  {
    label: "dicom-phi-tag",
    re: new RegExp(
      `(["']?(?:PatientName|PatientID|PatientBirthDate|AccessionNumber|InstitutionName|StudyInstanceUID|SeriesInstanceUID|MedicalRecordNumber|MRN)["']?\\s*[:=][ \\t]*["']?)${ALREADY_REDACTED}[^\\s"'|,;}\\r\\n][^\\r\\n,;}|"']*`,
      "gi",
    ),
    replacement: "$1[DICOM_REDACTED]",
  },
  // JSON-quoted or plain raw prompt / DICOM header dumps
  {
    label: "raw-prompt-dump",
    re: new RegExp(
      `(["']?(?:system_prompt|raw_prompt|full_prompt|dicom_header)["']?\\s*[:=][ \\t]*["']?)${ALREADY_REDACTED}[^\\s"'|,;}\\r\\n][^\\r\\n|"']*`,
      "gi",
    ),
    replacement: "$1[PROMPT_REDACTED]",
  },
  // Windows drive paths with backslash OR forward slash, including spaces in directory segments
  {
    label: "windows-path",
    re: /\b[A-Za-z]:[\\/][^\r\n"'<>|,;{}\[\]]+(?:[\\/][^\r\n"'<>|,;{}\[\]]*)*/g,
    replacement: "[PATH_REDACTED]",
  },
  // UNC paths
  {
    label: "unc-path",
    re: /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|]+/g,
    replacement: "[PATH_REDACTED]",
  },
  // POSIX host/temp/system paths (/Users, /home, /root, /private, /var/tmp, /tmp, /var, /etc, /opt, /srv, /mnt, /Volumes)
  {
    label: "posix-path",
    re: /(^|[\s"'(=:|{])\/(?:Users|home|private|root|var|tmp|etc|opt|srv|mnt|Volumes)(?:\/[^\s"'<>|,;{}\[\]]*)+/g,
    replacement: "$1[PATH_REDACTED]",
  },
]

/**
 * Strictly sanitizes diagnostic strings before rendering in shared assistant UI.
 * Strips local Windows/POSIX/UNC paths, bearer/API tokens, inline secrets, auth headers,
 * base64 data URIs (including parameterized MIME types), named & numeric DICOM PHI tags,
 * and raw prompt dumps while keeping safe operation IDs, error codes, timings, and resource refs readable.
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
    let truncated = clean.slice(0, MAX_DIAGNOSTIC_LENGTH - 1)
    // Never slice mid-redaction marker (e.g. "secret=[REDACTED…"): close or strip partial "[..."
    const lastOpen = truncated.lastIndexOf("[")
    const lastClose = truncated.lastIndexOf("]")
    if (lastOpen > lastClose) {
      truncated = `${truncated.slice(0, lastOpen)}[REDACTED]`
    }
    return `${truncated}…`
  }
  return clean
}

const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|apikey|api_key|authorization|auth|header|cookie|prompt|dicom|pixel|imagebase64|rawimage|localpath|filepath|path|file|dir|credentials|patient|accession|birth|mrn|institution|studyinstanceuid|seriesinstanceuid)/i

/**
 * Recursively sanitizes a diagnostic metadata record, redacting secret/PHI/path/header keys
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
 * bearer/API secret, inline secret assignment, auth header, data URI, or DICOM PHI leak.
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

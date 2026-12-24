const WINDOWS_BACKSLASH_PATH_PATTERN = /(?:^|[\s"'`(=:])([A-Za-z]:\\[^\s"'`)]+)/
const WINDOWS_FORWARDSLASH_PATH_PATTERN =
  /(?:^|[\s"'`(=:])([A-Za-z]:\/[^\s"'`)]+)/
const UNC_PATH_PATTERN = /\\\\[A-Za-z0-9._-]+\\[^\s"'`)]+/
const POSIX_USER_PATH_PATTERN =
  /\/(?:Users|home|root|var|tmp|opt|etc|usr|private\/var|Volumes|mnt)\/[^\s"'`)]+/

export function containsLocalFilesystemPath(text: string): boolean {
  return (
    WINDOWS_BACKSLASH_PATH_PATTERN.test(text) ||
    WINDOWS_FORWARDSLASH_PATH_PATTERN.test(text) ||
    UNC_PATH_PATTERN.test(text) ||
    POSIX_USER_PATH_PATTERN.test(text)
  )
}

export function containsNestedLocalFilesystemPath(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsNestedLocalFilesystemPath(entry))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((entry) =>
      containsNestedLocalFilesystemPath(entry),
    )
  }
  return false
}

export function sanitizePublicMessage(text: string, fallback: string): string {
  const trimmed = text.trim()
  if (!trimmed || containsLocalFilesystemPath(trimmed)) {
    return fallback
  }
  return trimmed
}

const WINDOWS_PATH_PATTERN = /(?:^|[\s"'`(])([A-Za-z]:\\[^\s"'`)]+)/
const UNC_PATH_PATTERN = /\\\\[A-Za-z0-9._-]+\\[^\s"'`)]+/
const POSIX_USER_PATH_PATTERN =
  /\/(?:Users|home|root|var|tmp|opt|etc|usr)\/[^\s"'`)]+/

export function containsLocalFilesystemPath(text: string): boolean {
  return (
    WINDOWS_PATH_PATTERN.test(text) ||
    UNC_PATH_PATTERN.test(text) ||
    POSIX_USER_PATH_PATTERN.test(text)
  )
}

export function sanitizePublicMessage(text: string, fallback: string): string {
  const trimmed = text.trim()
  if (!trimmed || containsLocalFilesystemPath(trimmed)) {
    return fallback
  }
  return trimmed
}

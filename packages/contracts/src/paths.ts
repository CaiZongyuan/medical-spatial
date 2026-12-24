const WINDOWS_PATH_PATTERN = /(?:^|[\s"'`(=:\[,])([A-Za-z]:[\\/][^\s"'`)\]]+)/
const UNC_PATH_PATTERN = /\\\\[A-Za-z0-9._-]+\\[^\s"'`)\]]+/
const FILE_URI_PATTERN = /\bfile:\/\/\/?[^\s"'`)\]]+/i
const POSIX_LOCAL_PATH_PATTERN =
  /(?:^|[\s"'`(=:\[,])\/(?:Users|home|root|var|tmp|opt|etc|usr|Volumes|mnt|srv|media|private\/var)\/[^\s"'`)\]]+/

export function containsLocalFilesystemPath(text: string): boolean {
  return (
    WINDOWS_PATH_PATTERN.test(text) ||
    UNC_PATH_PATTERN.test(text) ||
    FILE_URI_PATTERN.test(text) ||
    POSIX_LOCAL_PATH_PATTERN.test(text)
  )
}

export function sanitizePublicMessage(text: string, fallback: string): string {
  const trimmed = text.trim()
  if (!trimmed || containsLocalFilesystemPath(trimmed)) {
    return fallback
  }
  return trimmed
}

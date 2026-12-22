export interface StudioSession {
  origin: string
  workspaceId: string
  projectId: string
  volumeRef: string
  segmentationRef: string
  sessionToken: string
}

export function isLocalOrigin(value: string) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return url.origin === value && url.protocol === "http:" && url.hostname === "127.0.0.1" && Number(url.port) > 0
}

export function validateSession(value: unknown): StudioSession {
  const info = value as Partial<StudioSession> | null
  if (!info || typeof info.origin !== "string" || !isLocalOrigin(info.origin)) throw new Error("Invalid Studio origin")
  const { origin, projectId, workspaceId, volumeRef, segmentationRef, sessionToken } = info
  if (typeof projectId !== "string" || !projectId || typeof workspaceId !== "string" || !workspaceId ||
    typeof sessionToken !== "string" || !sessionToken || typeof volumeRef !== "string" || !volumeRef ||
    typeof segmentationRef !== "string" || !segmentationRef) throw new Error("Invalid Studio session")
  return { origin, projectId, workspaceId, volumeRef, segmentationRef, sessionToken }
}

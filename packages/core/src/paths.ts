import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { WorkspaceLayout } from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"

export const WORKSPACE_LAYOUT: WorkspaceLayout = {
  databaseFile: "core.sqlite",
  assetsDir: "assets/sha256",
  stagingDir: "staging",
  cacheDir: "cache/derived",
  exportsDir: "exports",
}

const SHA256_RE = /^[0-9a-f]{64}$/
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface WorkspacePaths {
  readonly rootDir: string
  readonly dbPath: string
  readonly assetsRootDir: string
  readonly stagingRootDir: string
  readonly cacheDerivedDir: string
  readonly exportsDir: string
}

export function isContainedPath(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath)
  if (rel === "") return true
  if (isAbsolute(rel)) return false
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
    return false
  }
  return true
}

export function assertSafeSegment(segment: string, label: string): string {
  if (!SAFE_SEGMENT_RE.test(segment) || segment.includes("..")) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Invalid ${label}: must be a safe path segment without separators or traversal.`,
      { details: { field: label } },
    )
  }
  return segment
}

export function resolveContainedPath(
  canonicalRootDir: string,
  ...segments: string[]
): string {
  if (segments.length === 0) {
    return canonicalRootDir
  }
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment.includes("\0") ||
      segment.includes("..") ||
      segment.includes("/") ||
      segment.includes("\\") ||
      isAbsolute(segment)
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Workspace path segment violates containment boundaries.",
      )
    }
  }

  const candidate = resolve(canonicalRootDir, ...segments)
  if (!isContainedPath(canonicalRootDir, candidate)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Resolved path escapes workspace root boundary.",
    )
  }

  // Verify the deepest existing ancestor resolves canonically inside rootDir (blocks symlink escape)
  let probe = candidate
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (existsSync(probe)) {
    const canonicalProbe = realpathSync(probe)
    if (!isContainedPath(canonicalRootDir, canonicalProbe)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        "Symlink target escapes workspace root boundary.",
      )
    }
  }

  return candidate
}

export function ensureWorkspaceLayout(workspaceDir: string): WorkspacePaths {
  if (!workspaceDir || typeof workspaceDir !== "string") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Workspace directory must be a non-empty path.",
    )
  }

  const resolvedRoot = resolve(workspaceDir)
  mkdirSync(resolvedRoot, { recursive: true })
  const canonicalRoot = realpathSync(resolvedRoot)

  const assetsRootDir = resolveContainedPath(canonicalRoot, "assets", "sha256")
  const stagingRootDir = resolveContainedPath(canonicalRoot, "staging")
  const cacheDerivedDir = resolveContainedPath(canonicalRoot, "cache", "derived")
  const exportsDir = resolveContainedPath(canonicalRoot, "exports")
  const dbPath = resolveContainedPath(canonicalRoot, "core.sqlite")

  mkdirSync(assetsRootDir, { recursive: true })
  mkdirSync(stagingRootDir, { recursive: true })
  mkdirSync(cacheDerivedDir, { recursive: true })
  mkdirSync(exportsDir, { recursive: true })

  return {
    rootDir: canonicalRoot,
    dbPath,
    assetsRootDir,
    stagingRootDir,
    cacheDerivedDir,
    exportsDir,
  }
}

export function resolveExistingWorkspaceDbPath(workspaceDir: string): string {
  const resolvedRoot = resolve(workspaceDir)
  return join(resolvedRoot, WORKSPACE_LAYOUT.databaseFile)
}

export function assetIdFromSha256(sha256: string): string {
  const normalized = sha256.toLowerCase()
  if (!SHA256_RE.test(normalized)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Asset digest must be a 64-character lowercase hexadecimal SHA-256 string.",
    )
  }
  return `asset-${normalized}`
}

export function assetRelativeRef(sha256: string): string {
  const normalized = sha256.toLowerCase()
  if (!SHA256_RE.test(normalized)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Asset digest must be a 64-character lowercase hexadecimal SHA-256 string.",
    )
  }
  return `assets/sha256/${normalized.slice(0, 2)}/${normalized.slice(2, 4)}/${normalized}`
}

export function assetDiskPath(canonicalRootDir: string, sha256: string): string {
  const normalized = sha256.toLowerCase()
  if (!SHA256_RE.test(normalized)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Asset digest must be a 64-character lowercase hexadecimal SHA-256 string.",
    )
  }
  return resolveContainedPath(
    canonicalRootDir,
    "assets",
    "sha256",
    normalized.slice(0, 2),
    normalized.slice(2, 4),
    normalized,
  )
}

export function stagingDirPath(canonicalRootDir: string, opId: string): string {
  const safeOpId = assertSafeSegment(opId, "operationId")
  return resolveContainedPath(canonicalRootDir, "staging", safeOpId)
}

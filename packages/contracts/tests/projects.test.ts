import { describe, expect, it } from "vitest"
import {
  ArtifactListResponseSchema,
  ArtifactRevisionDetailResponseSchema,
  AuthPrincipalSchema,
  CreateProjectRequestSchema,
  ProjectCreateInputSchema,
  ProjectCreateOutputSchema,
  ProjectInspectInputSchema,
  ProjectInspectOutputSchema,
  ProjectListInputSchema,
  ProjectListOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SERVICE_PROTOCOL_VERSION,
  WORKSPACE_SCOPE_SENTINEL,
  WorkspaceInspectInputSchema,
  WorkspaceInspectOutputSchema,
  exportContractJsonSchemas,
  isProjectAllowedForPrincipal,
  resolveAuthorizedProjectIds,
} from "../src/index.js"

describe("MS-11 Project, Workspace & Artifact Query Contracts", () => {
  it("exports all MS-11 JSON Schemas from exportContractJsonSchemas()", () => {
    const exported = exportContractJsonSchemas()
    expect(exported.schemaVersion).toBe(SCHEMA_VERSION)
    const keys = Object.keys(exported.schemas)
    for (const expected of [
      "ProjectCreateInput",
      "ProjectCreateOutput",
      "ProjectSummary",
      "ProjectListInput",
      "ProjectListOutput",
      "ProjectCatalogEntry",
      "ProjectInspectInput",
      "ProjectInspectOutput",
      "WorkspaceInspectInput",
      "WorkspaceInspectOutput",
      "ArtifactListData",
      "ArtifactListResponse",
      "ArtifactRevisionDetailData",
      "ArtifactRevisionDetailResponse",
    ]) {
      expect(keys).toContain(expected)
      expect(exported.schemas[expected as keyof typeof exported.schemas]).toMatchObject({
        type: "object",
      })
    }
  })

  it("validates ProjectCreateInput/Output, preserves unknown fields (looseObject), and blocks local paths", () => {
    const input = ProjectCreateInputSchema.parse({
      name: "Liver Baseline Study",
      projectId: "proj-alpha",
      extraFutureField: true,
    })
    expect(input.name).toBe("Liver Baseline Study")
    expect(input.projectId).toBe("proj-alpha")
    expect((input as Record<string, unknown>).extraFutureField).toBe(true)

    expect(() =>
      ProjectCreateInputSchema.parse({
        name: "C:\\Users\\alice\\secret",
      }),
    ).toThrow()

    expect(() =>
      ProjectCreateInputSchema.parse({
        name: "Valid Name",
        projectId: "../escape",
      }),
    ).toThrow()

    expect(() =>
      ProjectCreateInputSchema.parse({
        name: "Reserved Sentinel",
        projectId: WORKSPACE_SCOPE_SENTINEL,
      }),
    ).toThrow()

    expect(() =>
      CreateProjectRequestSchema.parse({
        name: "Reserved Sentinel",
        projectId: WORKSPACE_SCOPE_SENTINEL,
      }),
    ).toThrow()

    const now = "2026-12-15T12:00:00.000Z"
    const output = ProjectCreateOutputSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      projectId: "proj-alpha",
      project: {
        schemaVersion: 1,
        workspaceId: "ws-01",
        projectId: "proj-alpha",
        name: "Liver Baseline Study",
        createdAt: now,
        updatedAt: now,
      },
      extraMeta: "keep",
    })
    expect(output.workspaceId).toBe("ws-01")
    expect(output.projectId).toBe("proj-alpha")
    expect((output as Record<string, unknown>).extraMeta).toBe("keep")
  })

  it("validates ProjectList, ProjectInspect, WorkspaceInspect, ArtifactList, and ArtifactRevisionDetail schemas", () => {
    const now = "2026-12-15T12:00:00.000Z"
    const sha = "a".repeat(64)
    const listInput = ProjectListInputSchema.parse({})
    expect(listInput.limit).toBe(50)

    const listOutput = ProjectListOutputSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      items: [
        {
          schemaVersion: 1,
          workspaceId: "ws-01",
          projectId: "proj-alpha",
          name: "Alpha",
          artifactCount: 2,
          entrySceneRef: { id: "scene-main", revision: 1 },
          createdAt: now,
          updatedAt: now,
        },
      ],
      totalCount: 1,
      nextCursor: null,
    })
    expect(listOutput.items).toHaveLength(1)

    const inspectInput = ProjectInspectInputSchema.parse({})
    expect(inspectInput.limit).toBe(50)

    const artifact = {
      schemaVersion: 1 as const,
      workspaceId: "ws-01",
      projectId: "proj-alpha",
      id: "vol-alpha-01",
      kind: "volume" as const,
      name: "liver-ct-baseline",
      latestRevision: 1,
      approvedRevision: null,
      createdAt: now,
      updatedAt: now,
    }
    const asset = {
      assetId: `sha256-${sha.slice(0, 16)}`,
      sha256: sha,
      mediaType: "application/octet-stream",
      byteLength: 128,
    }
    const provenance = {
      operationId: "op-001",
      operationVersion: "1.0.0",
      engineVersion: "0.1.0",
      parametersHash: sha,
      actorId: "actor-a",
      createdAt: now,
    }

    const inspectOutput = ProjectInspectOutputSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      projectId: "proj-alpha",
      project: {
        schemaVersion: 1,
        workspaceId: "ws-01",
        projectId: "proj-alpha",
        name: "Alpha",
        createdAt: now,
        updatedAt: now,
      },
      entrySceneRef: { id: "scene-main", revision: 1 },
      artifacts: [
        {
          schemaVersion: 1,
          artifact,
          pinnedRef: { id: "vol-alpha-01", revision: 1 },
          latestContentSha256: sha,
          sources: [],
          assets: [asset],
          provenance,
        },
      ],
      totalArtifactCount: 1,
      nextCursor: null,
      availableOperationIds: ["project.inspect", "project.list"],
    })
    expect(inspectOutput.entrySceneRef).toEqual({ id: "scene-main", revision: 1 })

    const wsInput = WorkspaceInspectInputSchema.parse({})
    expect(wsInput.includeJobs).toBe(true)
    expect(wsInput.projectLimit).toBe(50)

    const wsOutput = WorkspaceInspectOutputSchema.parse({
      schemaVersion: 1,
      protocolVersion: SERVICE_PROTOCOL_VERSION,
      workspaceId: "ws-01",
      workspace: {
        schemaVersion: 1,
        workspaceId: "ws-01",
        createdAt: now,
        sqlite: {
          driver: "node:sqlite",
          sqliteVersion: "3.49.0",
          schemaUserVersion: 4,
          foreignKeysEnabled: true,
          journalMode: "wal",
          synchronousMode: "FULL",
          busyTimeoutMs: 5000,
        },
        appliedMigrations: [
          { version: 1, name: "v1_core_baseline", appliedAt: now },
        ],
        layout: {
          databaseFile: "core.sqlite",
          assetsDir: "assets/sha256",
          stagingDir: "staging",
          cacheDir: "cache/derived",
          exportsDir: "exports",
        },
      },
      projects: listOutput.items,
      totalProjectCount: 1,
      nextProjectCursor: null,
      activeJobs: [],
      availableOperationIds: ["workspace.inspect"],
      latestEventSequence: 3,
    })
    expect(wsOutput.protocolVersion).toBe(1)

    const artList = ArtifactListResponseSchema.parse({
      ok: true,
      operationId: "artifacts.list",
      data: {
        schemaVersion: 1,
        workspaceId: "ws-01",
        projectId: "proj-alpha",
        kind: "volume",
        items: [artifact],
        totalCount: 1,
        nextCursor: null,
      },
    })
    expect(artList.data.items[0]?.name).toBe("liver-ct-baseline")

    const detail = ArtifactRevisionDetailResponseSchema.parse({
      ok: true,
      operationId: "artifacts.getRevision",
      data: {
        schemaVersion: 1,
        workspaceId: "ws-01",
        projectId: "proj-alpha",
        artifactRef: { id: "vol-alpha-01", revision: 1 },
        artifact,
        revision: {
          schemaVersion: 1,
          workspaceId: "ws-01",
          projectId: "proj-alpha",
          id: "vol-alpha-01",
          revision: 1,
          kind: "volume",
          name: "liver-ct-baseline",
          parentRevision: null,
          restoredFrom: null,
          sources: [],
          assets: [asset],
          assetBindings: [{ role: "volume-data", asset }],
          provenance,
          payload: { note: "baseline" },
          contentSha256: sha,
        },
        assets: [asset],
        sources: [],
        provenance,
        payload: { note: "baseline" },
      },
    })
    expect(detail.data.workspaceId).toBe("ws-01")
    expect(detail.data.projectId).toBe("proj-alpha")
  })

  it("resolves workspace and project authorization scope accurately without cross-workspace bleed", () => {
    expect(WORKSPACE_SCOPE_SENTINEL).toBe("__workspace__")

    const scopedPrincipal = AuthPrincipalSchema.parse({
      schemaVersion: 1,
      actorId: "actor-b",
      principalKind: "cli",
      allowedWorkspaces: ["ws-1"],
      allowedProjects: ["ws-1:proj-beta", "ws-2:proj-secret", "proj-shared"],
      permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    })

    expect(isProjectAllowedForPrincipal(scopedPrincipal, "ws-1", "proj-beta")).toBe(true)
    expect(isProjectAllowedForPrincipal(scopedPrincipal, "ws-1", "proj-shared")).toBe(true)
    expect(isProjectAllowedForPrincipal(scopedPrincipal, "ws-1", "proj-alpha")).toBe(false)
    expect(isProjectAllowedForPrincipal(scopedPrincipal, "ws-1", "proj-secret")).toBe(false)
    expect(isProjectAllowedForPrincipal(scopedPrincipal, "ws-2", "proj-secret")).toBe(false)
    expect(resolveAuthorizedProjectIds(scopedPrincipal, "ws-1")).toEqual([
      "proj-beta",
      "proj-shared",
    ])
    expect(resolveAuthorizedProjectIds(scopedPrincipal, "ws-2")).toEqual([])

    const wildcardPrincipal = AuthPrincipalSchema.parse({
      schemaVersion: 1,
      actorId: "actor-a",
      principalKind: "cli",
      allowedWorkspaces: ["ws-1"],
      allowedProjects: ["ws-1:*"],
      permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ, SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    })
    expect(resolveAuthorizedProjectIds(wildcardPrincipal, "ws-1")).toBe("all")
    expect(isProjectAllowedForPrincipal(wildcardPrincipal, "ws-1", "proj-anything")).toBe(true)
    expect(isProjectAllowedForPrincipal(wildcardPrincipal, "ws-2", "proj-anything")).toBe(false)
  })
})

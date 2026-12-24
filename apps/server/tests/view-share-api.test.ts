import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type LiveViewportSnapshot,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { ensureWorkspaceService } from "../src/service-manager.js"

// Real valid 1x1 PNG rendered purely from medical render layer (no UI chrome)
const REAL_RENDER_LAYER_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const REAL_RENDER_LAYER_PNG_SHA256 = createHash("sha256")
  .update(Buffer.from(REAL_RENDER_LAYER_PNG_BASE64, "base64"))
  .digest("hex")

function hasLeakedPathInJson(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInJson(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInJson(entry),
    )
  }
  return false
}

/**
 * Self-contained uncompressed NIfTI-1 writer for real Python worker ingestion
 * (16 x 16 x 30 so z=12..16 and z=22 are genuine physical axial slices).
 */
function writeSyntheticNifti1(params: {
  filePath: string
  dimsXYZ: [number, number, number]
  datatypeCode: 2 | 4
  sclSlope: number
  sclIntercept: number
  sformRasRow0: [number, number, number, number]
  sformRasRow1: [number, number, number, number]
  sformRasRow2: [number, number, number, number]
  dataBytes: Uint8Array
}): void {
  const [nx, ny, nz] = params.dimsXYZ
  const hdr = new ArrayBuffer(352)
  const dv = new DataView(hdr)
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, params.datatypeCode, true)
  dv.setInt16(72, params.datatypeCode === 2 ? 8 : 16, true)
  dv.setFloat32(76, 1.0, true)
  dv.setFloat32(
    80,
    Math.hypot(
      params.sformRasRow0[0],
      params.sformRasRow1[0],
      params.sformRasRow2[0],
    ),
    true,
  )
  dv.setFloat32(
    84,
    Math.hypot(
      params.sformRasRow0[1],
      params.sformRasRow1[1],
      params.sformRasRow2[1],
    ),
    true,
  )
  dv.setFloat32(
    88,
    Math.hypot(
      params.sformRasRow0[2],
      params.sformRasRow1[2],
      params.sformRasRow2[2],
    ),
    true,
  )
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, params.sclSlope, true)
  dv.setFloat32(116, params.sclIntercept, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, params.sformRasRow0[i], true)
    dv.setFloat32(296 + i * 4, params.sformRasRow1[i], true)
    dv.setFloat32(312 + i * 4, params.sformRasRow2[i], true)
  }
  new Uint8Array(hdr, 344, 4).set(new TextEncoder().encode("n+1\0"))

  const out = new Uint8Array(352 + params.dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(params.dataBytes, 352)
  writeFileSync(params.filePath, out)
}

function makeSnapshot(params: {
  sessionId: string
  workspaceId: string
  projectId: string
  studyId: string
  viewportId: string
  viewportRevision: number
  sliceIndex: number
  volume: { id: string; revision: number }
  segmentation: { id: string; revision: number }
  frameId: string
  visibleSegmentIds?: string[]
}): LiveViewportSnapshot {
  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId: params.sessionId,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    studyId: params.studyId,
    viewportId: params.viewportId,
    viewportRevision: params.viewportRevision,
    plane: "axial",
    sliceIndex: params.sliceIndex,
    worldCrosshairLPS: [8.0, 8.0, params.sliceIndex * 2.5],
    windowWidth: 400,
    windowLevel: 40,
    zoom: 1.25,
    panPx: [4, -6],
    volume: params.volume,
    segmentation: params.segmentation,
    visibleSegmentIds: params.visibleSegmentIds ?? ["seg-liver", "seg-tumor"],
    frameId: params.frameId,
    originLPS: [0, 0, params.sliceIndex * 2.5],
    stepULPS: [1.0, 0, 0],
    stepVLPS: [0, 1.0, 0],
    widthPx: 16,
    heightPx: 16,
    imagePngBase64: REAL_RENDER_LAYER_PNG_BASE64,
    imageSha256: REAL_RENDER_LAYER_PNG_SHA256,
    capturedAt: "2026-12-16T12:00:00.000Z",
    renderLayerOnly: true,
    excludedUiChrome: [
      "activity_bar",
      "virtual_cursor",
      "hover_tooltips",
      "agent_presence_overlay",
    ],
  }
}

describe("MS-43 Live View-Share Authorization & viewer.snapshot API (Real Core HTTP + Python Worker)", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("enforces one-shot share_once consumption, independent model pixel access, edit-permission separation, cross-project/segment isolation, and 503 UI_SESSION_UNAVAILABLE while headless observations stay 100% available", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "ms43-nifti-fix-"))
    const wsDir = mkdtempSync(join(tmpdir(), "ms43-ws-"))
    cleanups.push(() => rmSync(fixtureDir, { recursive: true, force: true }))
    cleanups.push(() => rmSync(wsDir, { recursive: true, force: true }))

    // Create real 16x16x30 CT + 2-segment label NIfTI fixture
    const [nx, ny, nz] = [16, 16, 30]
    const ctVoxels = new Int16Array(nx * ny * nz)
    const segVoxels = new Uint8Array(nx * ny * nz)
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const idx = x + nx * (y + ny * z)
          ctVoxels[idx] = -200 + x * 10 + y * 5 + z * 8
          if (x >= 3 && x <= 12 && y >= 3 && y <= 12 && z >= 10 && z <= 24) {
            segVoxels[idx] = 1
          }
          if (x >= 6 && x <= 9 && y >= 6 && y <= 9 && z >= 12 && z <= 16) {
            segVoxels[idx] = 2
          }
        }
      }
    }

    const ctPath = join(fixtureDir, "ct_liver_30.nii")
    const segPath = join(fixtureDir, "seg_liver_30.nii")
    writeSyntheticNifti1({
      filePath: ctPath,
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 4,
      sclSlope: 1,
      sclIntercept: 0,
      sformRasRow0: [-1, 0, 0, 0],
      sformRasRow1: [0, -1, 0, 0],
      sformRasRow2: [0, 0, 2.5, 0],
      dataBytes: new Uint8Array(ctVoxels.buffer),
    })
    writeSyntheticNifti1({
      filePath: segPath,
      dimsXYZ: [nx, ny, nz],
      datatypeCode: 2,
      sclSlope: 1,
      sclIntercept: 0,
      sformRasRow0: [-1, 0, 0, 0],
      sformRasRow1: [0, -1, 0, 0],
      sformRasRow2: [0, 0, 2.5, 0],
      dataBytes: segVoxels,
    })

    const workspaceId = "ws-ms43-e2e"
    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "ms43-test-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [fixtureDir],
      initialCredentials: [
        {
          token: "ms_cli_admin_ms43_0001",
          principal: {
            actorId: "admin-ms43",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["*"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          // Read-only viewer principal (NO ARTIFACT_WRITE!) -> proves view share != edit permission!
          token: "ms_cli_readonly_viewer_ms43",
          principal: {
            actorId: "viewer-readonly",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-a"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          // Same-project Clinician B (human, proj-a) -> must NOT hijack Clinician A's session (B1)
          token: "ms_cli_clinician_b_ms43",
          principal: {
            actorId: "clinician-b",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-a"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          // Segment-restricted agent principal (ONLY allowed to see seg-liver, NOT seg-tumor!)
          token: "ms_cli_agent_seg_scoped_ms43",
          principal: {
            actorId: "agent-scoped",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-a"],
            allowedSegments: ["seg-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          // Unrestricted same-project agent -> still CANNOT register/share/mutate human UI sessions (B1)
          token: "ms_cli_agent_full_ms43",
          principal: {
            actorId: "agent-full-proj-a",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-a"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
        {
          // Project B principal -> must be rejected with 403 when touching Project A's view session/grant
          token: "ms_cli_proj_b_ms43",
          principal: {
            actorId: "actor-proj-b",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-b"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
            ],
          },
        },
      ],
    })
    cleanups.push(async () => {
      await svc.stop()
    })

    const adminClient = createClient({
      baseUrl: svc.baseUrl,
      workspaceId,
      token: "ms_cli_admin_ms43_0001",
    })
    const readOnlyViewerClient = createClient({
      baseUrl: svc.baseUrl,
      workspaceId,
      token: "ms_cli_readonly_viewer_ms43",
    })
    const clinicianBClient = createClient({
      baseUrl: svc.baseUrl,
      workspaceId,
      token: "ms_cli_clinician_b_ms43",
    })
    const scopedAgentClient = createClient({
      baseUrl: svc.baseUrl,
      workspaceId,
      token: "ms_cli_agent_seg_scoped_ms43",
    })
    const fullAgentClient = createClient({
      baseUrl: svc.baseUrl,
      workspaceId,
      token: "ms_cli_agent_full_ms43",
    })
    const projBClient = createClient({
      baseUrl: svc.baseUrl,
      workspaceId,
      token: "ms_cli_proj_b_ms43",
    })

    await adminClient.projects.create({
      projectId: "proj-a",
      name: "MS-43 Project A",
      idempotencyKey: "ms43-create-proj-a",
    })
    await adminClient.projects.create({
      projectId: "proj-b",
      name: "MS-43 Project B",
      idempotencyKey: "ms43-create-proj-b",
    })

    const projAAdmin = adminClient.projects.open("proj-a")
    const projAViewer = readOnlyViewerClient.projects.open("proj-a")
    const projAClinicianB = clinicianBClient.projects.open("proj-a")
    const projAAgent = scopedAgentClient.projects.open("proj-a")
    const projAFullAgent = fullAgentClient.projects.open("proj-a")
    const projB = projBClient.projects.open("proj-b")

    // Import real NIfTI CT + Segmentation
    const volImported = await projAAdmin.nifti.importVolume({
      source: { kind: "path", path: ctPath },
      name: "Liver CT 30-slice",
      idempotencyKey: "ms43-vol-import-1",
    })
    const segImported = await projAAdmin.nifti.importMask({
      source: { kind: "path", path: segPath },
      referenceVolume: volImported.volume,
      name: "Liver & Tumor Seg",
      segments: [
        { labelValue: 1, segmentId: "seg-liver", label: "Liver" },
        { labelValue: 2, segmentId: "seg-tumor", label: "Tumor" },
      ],
      idempotencyKey: "ms43-seg-import-1",
    })
    const frameId = volImported.regularGrid.spatial.frameId

    // 1. No live UI session -> viewer.snapshot fails with 503 UI_SESSION_UNAVAILABLE,
    //    while headless image.montage (z=12..16) & observation.bundle work 100% unaffected!
    let noSessionErr: unknown
    try {
      await projAAgent.observations.viewerSnapshot({ viewportId: "main-axial" })
    } catch (err) {
      noSessionErr = err
    }
    expect(noSessionErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((noSessionErr as MedicalSpatialApiError).httpStatus).toBe(503)
    expect((noSessionErr as MedicalSpatialApiError).code).toBe("UI_SESSION_UNAVAILABLE")

    const headlessMontage = await projAAgent.observations.montage({
      volume: volImported.volume,
      segmentation: segImported.segmentation,
      plane: "axial",
      sliceIndices: [12, 13, 14, 15, 16],
    })
    expect(headlessMontage.sliceIndices).toEqual([12, 13, 14, 15, 16])
    expect(headlessMontage.observationViewState.independent).toBe(true)
    expect(headlessMontage.observationViewState.userViewportMutated).toBe(false)

    const headlessBundle = await projAAgent.observations.bundle({
      volume: volImported.volume,
      segmentation: segImported.segmentation,
      frameId,
      items: [
        {
          itemId: "item-montage-12-16",
          kind: "image.montage",
          plane: "axial",
          sliceIndices: [12, 13, 14, 15, 16],
        },
        {
          itemId: "item-slice-14",
          kind: "image.slice",
          plane: "axial",
          sliceIndex: 14,
        },
      ],
    })
    expect(headlessBundle.status).toBe("ok")
    expect(headlessBundle.items).toHaveLength(2)

    // 2. Register live UI session using READ-ONLY viewer principal (proves view share != edit permission!)
    const sessionId = "ui-session-ms43-a"
    const studyId = volImported.volume.id
    const reg = await projAViewer.viewSessions.register(sessionId, {
      studyId,
      viewportIds: ["main-axial", "coronal", "sagittal"],
      activeViewportId: "main-axial",
    })
    expect(reg.connected).toBe(true)
    expect(reg.projectId).toBe("proj-a")

    // Verify read-only viewer still CANNOT write medical edits (draft.create -> 403 PERMISSION_DENIED)
    let writeErr: unknown
    try {
      await projAViewer.drafts.create({
        base: segImported.segmentation,
        idempotencyKey: "ms43-readonly-write-attempt",
      })
    } catch (err) {
      writeErr = err
    }
    expect(writeErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((writeErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((writeErr as MedicalSpatialApiError).code).toBe("PERMISSION_DENIED")

    // 3. Grant one-shot share_once on z=22 (viewportRevision=7) WITHOUT model pixel access
    const snapRev7 = makeSnapshot({
      sessionId,
      workspaceId,
      projectId: "proj-a",
      studyId,
      viewportId: "main-axial",
      viewportRevision: 7,
      sliceIndex: 22,
      volume: volImported.volume,
      segmentation: segImported.segmentation,
      frameId,
      visibleSegmentIds: ["seg-liver", "seg-tumor"],
    })

    const sharedOnce = await projAViewer.viewSessions.share(sessionId, {
      studyId,
      viewportId: "main-axial",
      mode: "share_once",
      modelPixelAccessAuthorized: false,
      snapshot: snapRev7,
    })
    expect(sharedOnce.grant.mode).toBe("share_once")
    expect(sharedOnce.grant.allowedViewportRevision).toBe(7)
    expect(sharedOnce.grant.modelPixelAccessAuthorized).toBe(false)
    expect(sharedOnce.grant.allowEditWrite).toBe(false)
    expect(hasLeakedPathInJson(sharedOnce)).toBe(false)

    // 3a. Cross-project caller (Project B) touching Project A's sessionId / grantId -> 403 PERMISSION_DENIED
    let crossProjErr: unknown
    try {
      await projB.observations.viewerSnapshot({
        sessionId,
        viewportId: "main-axial",
        grantId: sharedOnce.grant.grantId,
      })
    } catch (err) {
      crossProjErr = err
    }
    expect(crossProjErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((crossProjErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((crossProjErr as MedicalSpatialApiError).code).toBe("PERMISSION_DENIED")

    // 3b. Unauthorized viewport ("coronal") -> 403 PERMISSION_DENIED
    let unauthVpErr: unknown
    try {
      await projAAgent.observations.viewerSnapshot({
        sessionId,
        viewportId: "coronal",
      })
    } catch (err) {
      unauthVpErr = err
    }
    expect(unauthVpErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((unauthVpErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((unauthVpErr as MedicalSpatialApiError).code).toBe("PERMISSION_DENIED")

    // 3c. Independent model pixel access check -> 403 MODEL_PIXEL_ACCESS_DENIED (without consuming grant!)
    let modelDeniedErr: unknown
    try {
      await projAAgent.observations.viewerSnapshot({
        sessionId,
        viewportId: "main-axial",
        forModelInference: true,
      })
    } catch (err) {
      modelDeniedErr = err
    }
    expect(modelDeniedErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((modelDeniedErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((modelDeniedErr as MedicalSpatialApiError).code).toBe(
      "MODEL_PIXEL_ACCESS_DENIED",
    )

    // 3d. B3 FAIL-CLOSED segment authorization: snapshot rendered with ["seg-liver", "seg-tumor"]
    //     MUST reject allowedSegments=["seg-liver"] caller with 403 PERMISSION_DENIED (SEGMENT_NOT_AUTHORIZED)
    //     WITHOUT consuming the share_once grant!
    let segLeakErr: unknown
    try {
      await projAAgent.observations.viewerSnapshot({
        sessionId,
        viewportId: "main-axial",
        expectedViewportRevision: 7,
      })
    } catch (err) {
      segLeakErr = err
    }
    expect(segLeakErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((segLeakErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((segLeakErr as MedicalSpatialApiError).code).toBe("PERMISSION_DENIED")
    expect(
      ((segLeakErr as MedicalSpatialApiError).details as { reason?: string } | undefined)
        ?.reason,
    ).toBe("SEGMENT_NOT_AUTHORIZED")

    // Grant was NOT consumed by the rejected caller: unrestricted agent captures ONCE with TRUE rendered segments!
    const snapOut = await projAFullAgent.observations.viewerSnapshot({
      sessionId,
      viewportId: "main-axial",
      expectedViewportRevision: 7,
    })
    expect(snapOut.sourceViewportRevision).toBe(7)
    expect(snapOut.sliceIndex).toBe(22)
    expect(snapOut.renderLayerOnly).toBe(true)
    expect(snapOut.grantConsumed).toBe(true)
    expect(snapOut.allowEditWrite).toBe(false)
    expect(snapOut.originLPS).toEqual([0, 0, 55])
    expect(snapOut.stepULPS).toEqual([1, 0, 0])
    expect(snapOut.stepVLPS).toEqual([0, 1, 0])
    expect(snapOut.visibleSegmentIds).toEqual(["seg-liver", "seg-tumor"])
    expect(snapOut.image.sha256).toBe(REAL_RENDER_LAYER_PNG_SHA256)
    expect(hasLeakedPathInJson(snapOut)).toBe(false)

    // B3 asset-level isolation: downloading raw snapshot PNG via GET /v1/assets/:assetId
    // MUST return 403 for allowedSegments=["seg-liver"] caller (zero seg-tumor pixel leak!),
    // while unrestricted caller receives 200 OK!
    const deniedAssetRes = await fetch(
      `${svc.baseUrl}/v1/assets/${encodeURIComponent(snapOut.image.assetId)}?workspaceId=${encodeURIComponent(workspaceId)}&projectId=proj-a`,
      {
        headers: { Authorization: "Bearer ms_cli_agent_seg_scoped_ms43" },
      },
    )
    expect(deniedAssetRes.status).toBe(403)
    const allowedAssetRes = await fetch(
      `${svc.baseUrl}/v1/assets/${encodeURIComponent(snapOut.image.assetId)}?workspaceId=${encodeURIComponent(workspaceId)}&projectId=proj-a`,
      {
        headers: { Authorization: "Bearer ms_cli_agent_full_ms43" },
      },
    )
    expect(allowedAssetRes.status).toBe(200)

    // 3e. 2nd viewer.snapshot call MUST FAIL with 403 VIEW_SHARE_EXPIRED_OR_CONSUMED
    let secondCallErr: unknown
    try {
      await projAFullAgent.observations.viewerSnapshot({
        sessionId,
        viewportId: "main-axial",
      })
    } catch (err) {
      secondCallErr = err
    }
    expect(secondCallErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((secondCallErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((secondCallErr as MedicalSpatialApiError).code).toBe(
      "VIEW_SHARE_EXPIRED_OR_CONSUMED",
    )

    // 3f. Subsequent viewport heartbeat (rev=8, z=23) does NOT auto-share or re-authorize!
    await projAViewer.viewSessions.heartbeat(sessionId, {
      snapshot: makeSnapshot({
        sessionId,
        workspaceId,
        projectId: "proj-a",
        studyId,
        viewportId: "main-axial",
        viewportRevision: 8,
        sliceIndex: 23,
        volume: volImported.volume,
        segmentation: segImported.segmentation,
        frameId,
      }),
    })
    let afterScrollErr: unknown
    try {
      await projAFullAgent.observations.viewerSnapshot({
        sessionId,
        viewportId: "main-axial",
      })
    } catch (err) {
      afterScrollErr = err
    }
    expect(afterScrollErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((afterScrollErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((afterScrollErr as MedicalSpatialApiError).code).toBe(
      "VIEW_SHARE_EXPIRED_OR_CONSUMED",
    )

    // 4. Re-grant WITH modelPixelAccessAuthorized=true + destination allowlist + ONLY ["seg-liver"] rendered
    //    -> proves allowedSegments=["seg-liver"] caller succeeds ONLY when all rendered segments are authorized!
    await projAViewer.viewSessions.share(sessionId, {
      studyId,
      viewportId: "main-axial",
      mode: "share_once",
      modelPixelAccessAuthorized: true,
      allowedModelDestinations: ["local-vlm"],
      snapshot: makeSnapshot({
        sessionId,
        workspaceId,
        projectId: "proj-a",
        studyId,
        viewportId: "main-axial",
        viewportRevision: 8,
        sliceIndex: 23,
        volume: volImported.volume,
        segmentation: segImported.segmentation,
        frameId,
        visibleSegmentIds: ["seg-liver"],
      }),
    })

    // Disallowed destination -> 403 MODEL_PIXEL_ACCESS_DENIED
    let badDestErr: unknown
    try {
      await projAAgent.observations.viewerSnapshot({
        sessionId,
        viewportId: "main-axial",
        forModelInference: true,
        modelDestination: "external-cloud-provider",
      })
    } catch (err) {
      badDestErr = err
    }
    expect(badDestErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((badDestErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((badDestErr as MedicalSpatialApiError).code).toBe(
      "MODEL_PIXEL_ACCESS_DENIED",
    )

    // Allowed destination + matching rendered segments ["seg-liver"] -> succeeds & consumes grant
    const modelOkOut = await projAAgent.observations.viewerSnapshot({
      sessionId,
      viewportId: "main-axial",
      forModelInference: true,
      modelDestination: "local-vlm",
    })
    expect(modelOkOut.modelPixelAccessAuthorized).toBe(true)
    expect(modelOkOut.sourceViewportRevision).toBe(8)
    expect(modelOkOut.grantConsumed).toBe(true)
    expect(modelOkOut.visibleSegmentIds).toEqual(["seg-liver"])

    // Scoped agent CAN download the ["seg-liver"]-only snapshot asset
    const liverOnlyAssetRes = await fetch(
      `${svc.baseUrl}/v1/assets/${encodeURIComponent(modelOkOut.image.assetId)}?workspaceId=${encodeURIComponent(workspaceId)}&projectId=proj-a`,
      {
        headers: { Authorization: "Bearer ms_cli_agent_seg_scoped_ms43" },
      },
    )
    expect(liverOnlyAssetRes.status).toBe(200)

    // 4b. B1 Regression: Same-project agent AND same-project Clinician B CANNOT hijack Clinician A's session
    //     or self-grant view shares across ALL 5 mutating endpoints!
    const hijackSnap = makeSnapshot({
      sessionId,
      workspaceId,
      projectId: "proj-a",
      studyId,
      viewportId: "main-axial",
      viewportRevision: 99,
      sliceIndex: 22,
      volume: volImported.volume,
      segmentation: segImported.segmentation,
      frameId,
      visibleSegmentIds: ["seg-liver"],
    })

    const expectForbiddenWithReason = async (
      fn: () => Promise<unknown>,
      expectedReason: string,
    ) => {
      let caught: unknown
      try {
        await fn()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(MedicalSpatialApiError)
      const apiErr = caught as MedicalSpatialApiError
      expect(apiErr.httpStatus).toBe(403)
      expect(apiErr.code).toBe("PERMISSION_DENIED")
      expect((apiErr.details as { reason?: string } | undefined)?.reason).toBe(
        expectedReason,
      )
    }

    // Same-project agent-a blocked on all 5 mutating endpoints + new session registration (HUMAN_SESSION_REQUIRED)
    await expectForbiddenWithReason(
      () =>
        projAFullAgent.viewSessions.register(sessionId, {
          studyId,
          viewportIds: ["main-axial"],
        }),
      "HUMAN_SESSION_REQUIRED",
    )
    await expectForbiddenWithReason(
      () =>
        projAFullAgent.viewSessions.register("agent-forged-session", {
          studyId,
          viewportIds: ["main-axial"],
        }),
      "HUMAN_SESSION_REQUIRED",
    )
    await expectForbiddenWithReason(
      () => projAFullAgent.viewSessions.heartbeat(sessionId, { snapshot: hijackSnap }),
      "HUMAN_SESSION_REQUIRED",
    )
    await expectForbiddenWithReason(
      () =>
        projAFullAgent.viewSessions.share(sessionId, {
          studyId,
          viewportId: "main-axial",
          mode: "share_once",
          modelPixelAccessAuthorized: true,
          snapshot: hijackSnap,
        }),
      "HUMAN_SESSION_REQUIRED",
    )
    await expectForbiddenWithReason(
      () => projAFullAgent.viewSessions.revoke(sessionId),
      "HUMAN_SESSION_REQUIRED",
    )
    await expectForbiddenWithReason(
      () => projAFullAgent.viewSessions.disconnect(sessionId),
      "HUMAN_SESSION_REQUIRED",
    )

    // Same-project Clinician B (human non-owner) blocked on all 5 mutating endpoints (SESSION_OWNER_MISMATCH)
    await expectForbiddenWithReason(
      () =>
        projAClinicianB.viewSessions.register(sessionId, {
          studyId,
          viewportIds: ["main-axial"],
        }),
      "SESSION_OWNER_MISMATCH",
    )
    await expectForbiddenWithReason(
      () => projAClinicianB.viewSessions.heartbeat(sessionId, { snapshot: hijackSnap }),
      "SESSION_OWNER_MISMATCH",
    )
    await expectForbiddenWithReason(
      () =>
        projAClinicianB.viewSessions.share(sessionId, {
          studyId,
          viewportId: "main-axial",
          mode: "share_once",
          modelPixelAccessAuthorized: true,
          snapshot: hijackSnap,
        }),
      "SESSION_OWNER_MISMATCH",
    )
    await expectForbiddenWithReason(
      () => projAClinicianB.viewSessions.revoke(sessionId),
      "SESSION_OWNER_MISMATCH",
    )
    await expectForbiddenWithReason(
      () => projAClinicianB.viewSessions.disconnect(sessionId),
      "SESSION_OWNER_MISMATCH",
    )

    // 4c. B2 Regression: commentGrant-scoped callers (BOTH ask and edit) are forbidden from ALL 6 /v1/view-sessions/* routes
    //     AND cannot download unauthorized-segment snapshot PNGs via GET /v1/assets/:assetId!
    const createdComment = await projAAdmin.comments.create({
      volume: volImported.volume,
      target: segImported.segmentation,
      segmentId: "seg-liver",
      frameId,
      anchor: { kind: "point", pointLPS: [8, 8, 35] },
      message: "Check liver boundary on z=14",
      idempotencyKey: "ms43-comment-1",
    })
    const sentAsk = await projAAdmin.comments.send({
      commentId: createdComment.comment.commentId,
      intent: "ask",
      targetSessionId: "agent-sess-ask-43",
      idempotencyKey: "ms43-comment-send-ask",
    })
    const sentEdit = await projAAdmin.comments.send({
      commentId: createdComment.comment.commentId,
      intent: "edit",
      targetSessionId: "agent-sess-edit-43",
      allowedSegments: ["seg-liver"],
      roi: {
        roiIjk: [3, 12, 3, 12, 12, 17],
      },
      idempotencyKey: "ms43-comment-send-edit",
    })

    if (!("authManager" in svc)) {
      throw new Error("Expected started workspace service with authManager")
    }
    const askCred = svc.authManager.issueCredential({
      principal: {
        actorId: "ask-grant-actor",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: ["proj-a"],
        commentGrantId: sentAsk.grant.grantId,
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    })
    const editCred = svc.authManager.issueCredential({
      principal: {
        actorId: "edit-grant-actor",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: ["proj-a"],
        commentGrantId: sentEdit.grant.grantId,
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    })

    for (const grantCred of [askCred, editCred]) {
      const grantClient = createClient({
        baseUrl: svc.baseUrl,
        workspaceId,
        token: grantCred.token,
      }).projects.open("proj-a")

      await expectForbiddenWithReason(
        () =>
          grantClient.viewSessions.register(sessionId, {
            studyId,
            viewportIds: ["main-axial"],
          }),
        "COMMENT_GRANT_OPERATION_FORBIDDEN",
      )
      await expectForbiddenWithReason(
        () => grantClient.viewSessions.heartbeat(sessionId, { snapshot: hijackSnap }),
        "COMMENT_GRANT_OPERATION_FORBIDDEN",
      )
      await expectForbiddenWithReason(
        () =>
          grantClient.viewSessions.share(sessionId, {
            studyId,
            viewportId: "main-axial",
            mode: "share_once",
            modelPixelAccessAuthorized: true,
            snapshot: hijackSnap,
          }),
        "COMMENT_GRANT_OPERATION_FORBIDDEN",
      )
      await expectForbiddenWithReason(
        () => grantClient.viewSessions.revoke(sessionId),
        "COMMENT_GRANT_OPERATION_FORBIDDEN",
      )
      await expectForbiddenWithReason(
        () => grantClient.viewSessions.disconnect(sessionId),
        "COMMENT_GRANT_OPERATION_FORBIDDEN",
      )
      await expectForbiddenWithReason(
        () => grantClient.viewSessions.inspect(sessionId),
        "COMMENT_GRANT_OPERATION_FORBIDDEN",
      )

      // B3: seg-liver-scoped commentGrant MUST get 403 downloading the ["seg-liver", "seg-tumor"] snapshot PNG!
      const grantAssetRes = await fetch(
        `${svc.baseUrl}/v1/assets/${encodeURIComponent(snapOut.image.assetId)}?workspaceId=${encodeURIComponent(workspaceId)}&projectId=proj-a`,
        {
          headers: { Authorization: `Bearer ${grantCred.token}` },
        },
      )
      expect(grantAssetRes.status).toBe(403)
    }

    // 5. Disconnect live UI session -> viewer.snapshot returns 503 UI_SESSION_UNAVAILABLE,
    //    while headless image.slice / image.montage STILL work 100% unaffected!
    const disc = await projAViewer.viewSessions.disconnect(sessionId, {
      reason: "session_disconnected",
    })
    expect(disc.connected).toBe(false)
    expect(disc.activeGrants).toHaveLength(0)

    let discErr: unknown
    try {
      await projAAgent.observations.viewerSnapshot({
        sessionId,
        viewportId: "main-axial",
      })
    } catch (err) {
      discErr = err
    }
    expect(discErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((discErr as MedicalSpatialApiError).httpStatus).toBe(503)
    expect((discErr as MedicalSpatialApiError).code).toBe("UI_SESSION_UNAVAILABLE")

    const headlessAfterDisconnect = await projAAgent.observations.slice({
      volume: volImported.volume,
      plane: "axial",
      sliceIndex: 14,
    })
    expect(headlessAfterDisconnect.sliceIndex).toBe(14)
    expect(headlessAfterDisconnect.observationViewState?.independent).toBe(true)

    // 6. Re-register session, test follow_bound grant, study switch revocation, and explicit revoke
    await projAViewer.viewSessions.register(sessionId, {
      studyId,
      viewportIds: ["main-axial", "coronal"],
      activeViewportId: "main-axial",
    })
    const followShare = await projAViewer.viewSessions.share(sessionId, {
      studyId,
      viewportId: "main-axial",
      authorizedViewportIds: ["main-axial"],
      mode: "follow_bound",
      modelPixelAccessAuthorized: false,
      snapshot: makeSnapshot({
        sessionId,
        workspaceId,
        projectId: "proj-a",
        studyId,
        viewportId: "main-axial",
        viewportRevision: 10,
        sliceIndex: 15,
        volume: volImported.volume,
        segmentation: segImported.segmentation,
        frameId,
      }),
    })
    expect(followShare.grant.mode).toBe("follow_bound")
    expect(followShare.grant.allowEditWrite).toBe(false)

    // Follow-bound allows multiple captures while active, updating with heartbeat
    const f1 = await projAFullAgent.observations.viewerSnapshot({
      sessionId,
      viewportId: "main-axial",
    })
    expect(f1.grantConsumed).toBe(false)
    expect(f1.sourceViewportRevision).toBe(10)

    await projAViewer.viewSessions.heartbeat(sessionId, {
      snapshot: makeSnapshot({
        sessionId,
        workspaceId,
        projectId: "proj-a",
        studyId,
        viewportId: "main-axial",
        viewportRevision: 11,
        sliceIndex: 16,
        volume: volImported.volume,
        segmentation: segImported.segmentation,
        frameId,
      }),
    })
    const f2 = await projAFullAgent.observations.viewerSnapshot({
      sessionId,
      viewportId: "main-axial",
    })
    expect(f2.sourceViewportRevision).toBe(11)
    expect(f2.sliceIndex).toBe(16)

    // Study switch on heartbeat IMMEDIATELY revokes all active follow grants!
    const switched = await projAViewer.viewSessions.heartbeat(sessionId, {
      studyId: "study-switched-other",
    })
    expect(switched.studyId).toBe("study-switched-other")
    expect(switched.activeGrants).toHaveLength(0)

    let afterStudySwitchErr: unknown
    try {
      await projAAgent.observations.viewerSnapshot({
        sessionId,
        viewportId: "main-axial",
      })
    } catch (err) {
      afterStudySwitchErr = err
    }
    expect(afterStudySwitchErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((afterStudySwitchErr as MedicalSpatialApiError).httpStatus).toBe(403)
    expect((afterStudySwitchErr as MedicalSpatialApiError).code).toBe(
      "VIEW_SHARE_EXPIRED_OR_CONSUMED",
    )

    // Verify SQLite schema version stayed strictly at current version (zero schema bump for ephemeral view-share state!)
    const wsInspect = await adminClient.workspaceInspect()
    expect(wsInspect.workspace.sqlite.schemaUserVersion).toBe(11)
  }, 60_000)
})

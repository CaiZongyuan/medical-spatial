import { describe, expect, it } from "vitest"
import {
  ErrorCodeSchema,
  LiveViewportSnapshotSchema,
  SCHEMA_VERSION,
  ViewShareGrantSchema,
  ViewerSnapshotInputSchema,
  exportContractJsonSchemas,
} from "../src/index.js"

describe("MS-43 View-Share & Live Viewport Snapshot Contracts", () => {
  it("exports MS-43 error codes and JSON schemas", () => {
    expect(ErrorCodeSchema.parse("VIEW_SHARE_EXPIRED_OR_CONSUMED")).toBe(
      "VIEW_SHARE_EXPIRED_OR_CONSUMED",
    )
    expect(ErrorCodeSchema.parse("MODEL_PIXEL_ACCESS_DENIED")).toBe(
      "MODEL_PIXEL_ACCESS_DENIED",
    )
    expect(ErrorCodeSchema.parse("UI_SESSION_UNAVAILABLE")).toBe(
      "UI_SESSION_UNAVAILABLE",
    )

    const exported = exportContractJsonSchemas()
    expect(exported.schemas.LiveViewportSnapshot).toBeDefined()
    expect(exported.schemas.ViewShareGrant).toBeDefined()
    expect(exported.schemas.LiveViewSessionRecord).toBeDefined()
    expect(exported.schemas.ViewSessionShareRequest).toBeDefined()
  })

  it("enforces renderLayerOnly: true on LiveViewportSnapshot and allowEditWrite: false on ViewShareGrant", () => {
    const validSnap = LiveViewportSnapshotSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "sess-1",
      projectId: "proj-1",
      studyId: "study-1",
      viewportId: "main-axial",
      viewportRevision: 3,
      plane: "axial",
      sliceIndex: 22,
      worldCrosshairLPS: [10, -20, 55],
      windowWidth: 400,
      windowLevel: 40,
      zoom: 1.5,
      panPx: [0, 0],
      volume: { id: "vol-1", revision: 1 },
      visibleSegmentIds: ["seg-liver"],
      frameId: "frame-1",
      originLPS: [-100, -100, 55],
      stepULPS: [1, 0, 0],
      stepVLPS: [0, 1, 0],
      widthPx: 256,
      heightPx: 256,
      capturedAt: "2026-12-16T12:00:00.000Z",
      renderLayerOnly: true,
    })
    expect(validSnap.renderLayerOnly).toBe(true)

    expect(() =>
      LiveViewportSnapshotSchema.parse({
        ...validSnap,
        renderLayerOnly: false,
      }),
    ).toThrow()

    const validGrant = ViewShareGrantSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      grantId: "vsg-1",
      mode: "share_once",
      workspaceId: "ws-1",
      projectId: "proj-1",
      studyId: "study-1",
      sessionId: "sess-1",
      viewportId: "main-axial",
      authorizedViewportIds: ["main-axial"],
      allowedViewportRevision: 3,
      expiresAt: "2026-12-16T12:05:00.000Z",
      createdAt: "2026-12-16T12:00:00.000Z",
      grantedByActorId: "user-1",
      consumedAt: null,
      revokedAt: null,
      status: "active",
      modelPixelAccessAuthorized: false,
      allowEditWrite: false,
    })
    expect(validGrant.allowEditWrite).toBe(false)

    expect(() =>
      ViewShareGrantSchema.parse({
        ...validGrant,
        allowEditWrite: true,
      }),
    ).toThrow()

    const inputParsed = ViewerSnapshotInputSchema.parse({
      viewportId: "main-axial",
      forModelInference: true,
      modelDestination: "local-vlm",
    })
    expect(inputParsed.forModelInference).toBe(true)
  })
})

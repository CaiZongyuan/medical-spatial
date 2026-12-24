import { describe, expect, it } from "vitest"
import {
  CasePackageInitialDisplaySceneSchema,
  CasePackageInitialSceneSegmentAppearanceSchema,
  SCHEMA_VERSION,
  SceneInspectOutputSchema,
  ScenePayloadSchema,
  SceneSaveInputSchema,
  SceneSegmentAppearanceSchema,
  SceneViewportStateSchema,
  exportContractJsonSchemas,
} from "../src/index.js"

const SAMPLE_SHA256 =
  "e0dfe9b8e50b4513260d0a6ea15c6b8f785bb8247a6320ef43be6a2b3903f5f2"

describe("SceneSegmentAppearance & Case Initial Display Scene 3D/Color Extensions (B4)", () => {
  it("parses legacy SceneSegmentAppearance & ScenePayload omitting color, visible3D, and opacity3D", () => {
    const legacyAppearance = SceneSegmentAppearanceSchema.parse({
      segmentId: "seg-1-liver",
      visible: true,
      opacity: 0.35,
    })
    expect(legacyAppearance.segmentId).toBe("seg-1-liver")
    expect(legacyAppearance.visible).toBe(true)
    expect(legacyAppearance.opacity).toBe(0.35)
    expect(legacyAppearance.color).toBeUndefined()
    expect(legacyAppearance.visible3D).toBeUndefined()
    expect(legacyAppearance.opacity3D).toBeUndefined()

    const legacyViewport = SceneViewportStateSchema.parse({
      layout: "mpr",
      show3DPanel: true,
      activePlane: "axial",
      crosshairVoxel: [124, 167, 87],
      zoom: 1,
      pan: [0, 0],
      windowWidth: 150,
      windowLevel: 30,
      showOverlay: true,
      selectedSegmentId: "seg-5-tumor",
      camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
      segmentAppearance: [
        { segmentId: "seg-1-liver", visible: true, opacity: 0.35 },
        { segmentId: "seg-2-remnant", visible: true, opacity: 0.45 },
      ],
    })
    expect(legacyViewport.reconstructionOrder).toBeUndefined()
    expect(legacyViewport.segmentAppearance[0]?.color).toBeUndefined()
    expect(legacyViewport.segmentAppearance[1]?.visible3D).toBeUndefined()
    expect(legacyViewport.segmentAppearance[1]?.opacity3D).toBeUndefined()

    const legacyPayload = ScenePayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "scene",
      name: "Legacy Scene v1",
      description: null,
      volumeRef: { id: "vol-1", revision: 1 },
      segmentationRef: { id: "seg-1", revision: 1 },
      meshRefs: [],
      measurementRefs: [],
      draftId: null,
      viewport: legacyViewport,
      pinnedDigests: {
        volumeContentSha256: SAMPLE_SHA256,
        segmentationContentSha256: SAMPLE_SHA256,
        segmentationLogicalDigestSha256: SAMPLE_SHA256,
      },
      savedAt: "2026-12-24T00:00:00.000Z",
    })
    expect(legacyPayload.viewport.segmentAppearance).toHaveLength(2)

    const inspected = SceneInspectOutputSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: "ws-1",
      projectId: "proj-1",
      scene: { id: "scene-1", revision: 1 },
      contentSha256: SAMPLE_SHA256,
      name: "Legacy Scene v1",
      description: null,
      volumeRef: { id: "vol-1", revision: 1 },
      segmentationRef: { id: "seg-1", revision: 1 },
      meshRefs: [],
      measurementRefs: [],
      draftId: null,
      viewport: legacyViewport,
      pinnedDigests: legacyPayload.pinnedDigests,
      isHistorical: false,
      latestSegmentationRevision: 1,
      latestVolumeRevision: 1,
      medicalDigestUnchanged: true,
      savedAt: "2026-12-24T00:00:00.000Z",
    })
    expect(inspected.viewport.segmentAppearance[0]?.opacity3D).toBeUndefined()
  })

  it("accepts valid #RRGGBB color, visible3D, and opacity3D overrides on SceneSegmentAppearance", () => {
    const parsed = SceneSaveInputSchema.parse({
      name: "CRLM 5-Object Preset",
      volumeRef: { id: "vol-1", revision: 1 },
      segmentationRef: { id: "seg-1", revision: 1 },
      viewport: {
        layout: "mpr",
        show3DPanel: true,
        activePlane: "axial",
        crosshairVoxel: [124, 167, 87],
        windowWidth: 150,
        windowLevel: 30,
        selectedSegmentId: "seg-tumor",
        camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
        reconstructionOrder: [1, 5, 3, 4, 2],
        segmentAppearance: [
          {
            segmentId: "seg-liver",
            visible: true,
            opacity: 0.35,
            color: "#C96D53",
            visible3D: true,
            opacity3D: 0.34,
          },
          {
            segmentId: "seg-remnant",
            visible: true,
            opacity: 0.45,
            color: "#14b8a6",
            visible3D: false,
            opacity3D: 0.55,
          },
          {
            segmentId: "seg-zero-edge",
            visible: false,
            opacity: 0,
            color: "#000000",
            visible3D: false,
            opacity3D: 0,
          },
          {
            segmentId: "seg-one-edge",
            visible: true,
            opacity: 1,
            color: "#ffffff",
            visible3D: true,
            opacity3D: 1,
          },
        ],
      },
    })

    expect(parsed.viewport.reconstructionOrder).toEqual([1, 5, 3, 4, 2])
    expect(parsed.viewport.segmentAppearance[0]).toMatchObject({
      segmentId: "seg-liver",
      visible: true,
      opacity: 0.35,
      color: "#C96D53",
      visible3D: true,
      opacity3D: 0.34,
    })
    expect(parsed.viewport.segmentAppearance[1]).toMatchObject({
      segmentId: "seg-remnant",
      visible: true,
      opacity: 0.45,
      color: "#14b8a6",
      visible3D: false,
      opacity3D: 0.55,
    })
  })

  it("rejects invalid #RRGGBB color strings and out-of-range/non-finite opacity3D values", () => {
    const invalidColors = [
      "red",
      "#FFF",
      "#C96D5",
      "#C96D5300",
      "C96D53",
      "#GGGGGG",
      "rgb(201,109,83)",
      "",
    ]
    for (const badColor of invalidColors) {
      expect(
        SceneSegmentAppearanceSchema.safeParse({
          segmentId: "seg-1",
          visible: true,
          opacity: 0.5,
          color: badColor,
        }).success,
      ).toBe(false)
    }

    const invalidOpacities = [-0.01, -1, 1.01, 2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
    for (const badOpacity3D of invalidOpacities) {
      expect(
        SceneSegmentAppearanceSchema.safeParse({
          segmentId: "seg-1",
          visible: true,
          opacity: 0.5,
          opacity3D: badOpacity3D,
        }).success,
      ).toBe(false)
    }

    expect(
      SceneSegmentAppearanceSchema.safeParse({
        segmentId: "seg-1",
        visible: true,
        opacity: 0.5,
        visible3D: "true",
      }).success,
    ).toBe(false)

    expect(
      SceneViewportStateSchema.safeParse({
        layout: "mpr",
        crosshairVoxel: [0, 0, 0],
        windowWidth: 150,
        windowLevel: 30,
        reconstructionOrder: [0, 1],
      }).success,
    ).toBe(false)
  })

  it("supports optional color, visible3D, opacity3D, and reconstructionOrder on CasePackageInitialDisplayScene while preserving 1.0.0 compatibility", () => {
    // Legacy 1.0.0 scene without optional 3D/color/order fields
    const legacyInitial = CasePackageInitialDisplaySceneSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      originCategory: "initial-display-scene",
      name: "Initial Display Scene · Legacy 1.0.0",
      layout: "mpr",
      show3DPanel: true,
      windowWidth: 150,
      windowLevel: 30,
      crosshairVoxel: [124, 167, 87],
      targetSegmentNumber: 5,
      camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
      segmentAppearance: [
        { segmentNumber: 1, segmentLabel: "Liver", visible: true, opacity: 0.35 },
      ],
    })
    expect(legacyInitial.reconstructionOrder).toBeUndefined()
    expect(legacyInitial.segmentAppearance[0]?.color).toBeUndefined()
    expect(legacyInitial.segmentAppearance[0]?.reconstructionOrder).toBeUndefined()

    // Enriched 5-object CRLM-CT-1005 preset scene
    const enriched = CasePackageInitialDisplaySceneSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      originCategory: "initial-display-scene",
      name: "Initial Display Scene · CRLM-CT-1005",
      layout: "mpr",
      show3DPanel: true,
      windowWidth: 150,
      windowLevel: 30,
      crosshairVoxel: [124, 167, 87],
      sliceIndex: 87,
      targetSegmentNumber: 5,
      targetSegmentLabel: "Tumor_1",
      camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
      reconstructionOrder: [1, 5, 3, 4, 2],
      segmentAppearance: [
        {
          segmentNumber: 1,
          segmentLabel: "Liver",
          visible: true,
          opacity: 0.35,
          color: "#C96D53",
          visible3D: true,
          opacity3D: 0.34,
          reconstructionOrder: 1,
        },
        {
          segmentNumber: 2,
          segmentLabel: "Liver Remnant",
          visible: true,
          opacity: 0.45,
          color: "#14B8A6",
          visible3D: false,
          opacity3D: 0.55,
          reconstructionOrder: 5,
        },
      ],
    })
    expect(enriched.reconstructionOrder).toEqual([1, 5, 3, 4, 2])
    expect(enriched.segmentAppearance[0]?.color).toBe("#C96D53")
    expect(enriched.segmentAppearance[0]?.opacity3D).toBe(0.34)
    expect(enriched.segmentAppearance[1]?.visible3D).toBe(false)
    expect(enriched.segmentAppearance[1]?.reconstructionOrder).toBe(5)

    // Invalid hex color & invalid reconstructionOrder rejected
    expect(
      CasePackageInitialSceneSegmentAppearanceSchema.safeParse({
        segmentNumber: 1,
        segmentLabel: "Liver",
        visible: true,
        opacity: 0.35,
        color: "brown-red",
      }).success,
    ).toBe(false)

    expect(
      CasePackageInitialSceneSegmentAppearanceSchema.safeParse({
        segmentNumber: 1,
        segmentLabel: "Liver",
        visible: true,
        opacity: 0.35,
        reconstructionOrder: 0,
      }).success,
    ).toBe(false)

    expect(
      CasePackageInitialDisplaySceneSchema.safeParse({
        ...enriched,
        reconstructionOrder: [0, 1],
      }).success,
    ).toBe(false)

    // Exported JSON schemas include optional color, visible3D, opacity3D
    const exported = exportContractJsonSchemas()
    const props = (
      exported.schemas.SceneSegmentAppearance as {
        properties?: Record<string, unknown>
      }
    ).properties
    expect(props?.color).toBeDefined()
    expect(props?.visible3D).toBeDefined()
    expect(props?.opacity3D).toBeDefined()
  })
})

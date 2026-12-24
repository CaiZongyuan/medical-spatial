import { describe, expect, it } from "vitest"
import {
  CasePackageActionResponseSchema,
  CasePackageCacheStatusSchema,
  CasePackageDetailResponseSchema,
  CasePackageDetailSchema,
  CasePackageListResponseSchema,
  CasePackageReferenceMetricSchema,
  CasePackageSourceKindSchema,
  CasePackageSummarySchema,
  CaseSeriesProgressSchema,
  CaseSeriesStepStatusSchema,
  SCHEMA_VERSION,
  exportContractJsonSchemas,
} from "../src/index.js"

const SAMPLE_SHA256 =
  "e0dfe9b8e50b4513260d0a6ea15c6b8f785bb8247a6320ef43be6a2b3903f5f2"

function makeSampleSummary() {
  return {
    schemaVersion: SCHEMA_VERSION,
    caseId: "default-case-crlm-ct-1005",
    caseVersion: "1.0.0",
    manifestSha256: SAMPLE_SHA256,
    displayName: "TCIA CRLM-CT-1005 · Colorectal Liver Metastases",
    patientId: "CRLM-CT-1005",
    modality: "CT + DICOM SEG",
    organ: "Liver",
    sourceKind: "remote-tcia-nbia" as const,
    isSynthetic: false,
    isDefault: true,
    licenseId: "CC-BY-4.0",
    attribution:
      "Simpson et al. (2023), Colorectal-Liver-Metastases, TCIA, DOI 10.7937/QXK2-QG03.",
    doiUrl: "https://doi.org/10.7937/QXK2-QG03",
    previewUrl: "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/preview",
    counts: {
      ctFiles: 141,
      segFiles: 1,
      totalFiles: 142,
      segmentCount: 5,
      ctBytes: 74300964,
      segBytes: 12811090,
      totalBytes: 87112054,
    },
    referenceMetrics: [
      {
        segmentNumber: 1,
        label: "Liver",
        voxelCount: 1413327,
        volumeMl: 1261.791978,
      },
      {
        segmentNumber: 5,
        label: "Tumor_1",
        voxelCount: 52187,
        volumeMl: 46.59158,
      },
    ],
    cacheStatus: "paused" as const,
    lastKnownGoodVersion: null,
    progress: {
      totalFiles: 142,
      verifiedFiles: 141,
      totalBytes: 87112054,
      downloadedBytes: 74300964,
      verifiedBytes: 74300964,
      percent: 85.3,
      currentStep: "seg",
      series: [
        {
          seriesKey: "ct" as const,
          status: "verified" as const,
          expectedFileCount: 141,
          verifiedFileCount: 141,
          expectedBytes: 74300964,
          downloadedBytes: 74300964,
          verifiedBytes: 74300964,
          verifiedAt: "2026-12-24T00:00:00.000Z",
          error: null,
        },
        {
          seriesKey: "seg" as const,
          status: "pending" as const,
          expectedFileCount: 1,
          verifiedFileCount: 0,
          expectedBytes: 12811090,
          downloadedBytes: 0,
          verifiedBytes: 0,
          verifiedAt: null,
          error: null,
        },
      ],
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    lastError: null,
    associatedProjectCount: 0,
  }
}

function makeSampleDetail() {
  return {
    ...makeSampleSummary(),
    initialDisplayScene: {
      schemaVersion: SCHEMA_VERSION,
      originCategory: "initial-display-scene" as const,
      name: "Initial Display Scene · CRLM-CT-1005",
      layout: "mpr" as const,
      show3DPanel: true,
      windowWidth: 150,
      windowLevel: 30,
      windowPresetId: "liver-narrow",
      crosshairVoxel: [124, 167, 87] as [number, number, number],
      sliceIndex: 87,
      targetSegmentNumber: 5,
      targetSegmentLabel: "Tumor_1",
      camera3D: {
        azimuthRad: -0.65,
        elevationRad: 0.25,
        zoomFactor: 1,
      },
      segmentAppearance: [
        {
          segmentNumber: 1,
          segmentLabel: "Liver",
          visible: true,
          opacity: 0.35,
        },
      ],
    },
    licenseNoticeText: "# License Notice\nCC BY 4.0",
    publishedAvailable: false,
  }
}

describe("Case Package Contracts (B2)", () => {
  it("validates enum values, summary, detail, list, and action responses", () => {
    expect(CasePackageSourceKindSchema.options).toEqual([
      "bundled-offline-pack",
      "remote-tcia-nbia",
      "synthetic-offline",
    ])
    expect(CasePackageCacheStatusSchema.options).toEqual([
      "not_cached",
      "downloading",
      "paused",
      "verifying",
      "ready",
      "corrupt",
      "failed",
    ])
    expect(CaseSeriesStepStatusSchema.options).toEqual([
      "pending",
      "downloading",
      "downloaded",
      "verifying",
      "verified",
      "failed",
      "corrupt",
    ])

    const summary = CasePackageSummarySchema.parse(makeSampleSummary())
    expect(summary.counts.ctFiles).toBe(141)
    expect(summary.progress.series).toHaveLength(2)

    expect(
      CaseSeriesProgressSchema.parse(summary.progress.series[0]).seriesKey,
    ).toBe("ct")
    expect(
      CasePackageReferenceMetricSchema.parse(summary.referenceMetrics[0]).label,
    ).toBe("Liver")

    const detail = CasePackageDetailSchema.parse(makeSampleDetail())
    expect(detail.publishedAvailable).toBe(false)
    expect(detail.initialDisplayScene.windowWidth).toBe(150)

    const listResp = CasePackageListResponseSchema.parse({
      ok: true,
      operationId: "casePackages.list",
      data: {
        schemaVersion: SCHEMA_VERSION,
        items: [summary],
        totalCount: 1,
      },
    })
    expect(listResp.data.totalCount).toBe(1)

    const detailResp = CasePackageDetailResponseSchema.parse({
      ok: true,
      operationId: "casePackages.get",
      data: detail,
    })
    expect(detailResp.data.caseId).toBe("default-case-crlm-ct-1005")

    const actionResp = CasePackageActionResponseSchema.parse({
      ok: true,
      operationId: "casePackages.verify",
      data: {
        schemaVersion: SCHEMA_VERSION,
        action: "verify",
        accepted: true,
        casePackage: detail,
        verificationIssues: [
          {
            code: "FILE_DIGEST_MISMATCH",
            message: "Digest mismatch for ct/1.2.3.dcm.",
            canRetry: true,
            relativePath: "ct/1.2.3.dcm",
          },
        ],
      },
    })
    expect(actionResp.data.action).toBe("verify")
    expect(actionResp.data.verificationIssues).toHaveLength(1)
  })

  it("rejects local filesystem path leaks across summary, errors, license notice, and scene", () => {
    const baseSummary = makeSampleSummary()

    expect(() =>
      CasePackageSummarySchema.parse({
        ...baseSummary,
        attribution: "Loaded from C:\\Users\\alice\\fixtures\\manifest.json",
      }),
    ).toThrow()

    expect(() =>
      CasePackageSummarySchema.parse({
        ...baseSummary,
        lastError: {
          code: "FILE_DIGEST_MISMATCH",
          message: "Failed reading /Users/alice/cache/file.dcm",
          canRetry: true,
        },
      }),
    ).toThrow()

    expect(() =>
      CasePackageSummarySchema.parse({
        ...baseSummary,
        progress: {
          ...baseSummary.progress,
          series: [
            {
              ...baseSummary.progress.series[0],
              error: {
                code: "MISSING_PACK_FILE",
                message: "Missing \\\\fileserver\\share\\slice.dcm",
                canRetry: true,
              },
            },
          ],
        },
      }),
    ).toThrow()

    const baseDetail = makeSampleDetail()
    expect(() =>
      CasePackageDetailSchema.parse({
        ...baseDetail,
        licenseNoticeText: "Copied from /home/dev/medical-spatial/LICENSE",
      }),
    ).toThrow()

    expect(() =>
      CasePackageDetailSchema.parse({
        ...baseDetail,
        initialDisplayScene: {
          ...baseDetail.initialDisplayScene,
          extraDebugPath: "D:\\Projects\\secret\\pack",
        },
      }),
    ).toThrow()

    // Forward-slash Windows paths, macOS /private/var & /Volumes, Linux /mnt, and loose extra keys
    expect(() =>
      CasePackageSummarySchema.parse({
        ...baseSummary,
        extraMeta: "D:/Projects/secret/cache",
      }),
    ).toThrow()

    expect(() =>
      CasePackageSummarySchema.parse({
        ...baseSummary,
        lastError: {
          code: "STORAGE_IO_ERROR",
          message: "Failed at /private/var/folders/tmp/pack",
          canRetry: true,
        },
      }),
    ).toThrow()

    expect(() =>
      CasePackageDetailSchema.parse({
        ...baseDetail,
        extraDetailField: "/Volumes/ClinicalDrive/patient-01",
      }),
    ).toThrow()

    expect(() =>
      CasePackageSummarySchema.parse({
        ...baseSummary,
        attribution: "Mounted at /mnt/c/Users/dev/data",
      }),
    ).toThrow()
  })

  it("exports case package JSON Schemas via exportContractJsonSchemas()", () => {
    const exported = exportContractJsonSchemas()
    expect(exported.schemas.CasePackageSourceKind).toBeDefined()
    expect(exported.schemas.CasePackageCacheStatus).toBeDefined()
    expect(exported.schemas.CaseSeriesStepStatus).toBeDefined()
    expect(exported.schemas.CaseSeriesProgress).toBeDefined()
    expect(exported.schemas.CasePackageReferenceMetric).toBeDefined()
    expect(exported.schemas.CasePackageSummary).toBeDefined()
    expect(exported.schemas.CasePackageDetail).toBeDefined()
    expect(exported.schemas.CasePackageListResponse).toBeDefined()
    expect(exported.schemas.CasePackageDetailResponse).toBeDefined()
    expect(exported.schemas.CasePackageActionResponse).toBeDefined()
  })
})

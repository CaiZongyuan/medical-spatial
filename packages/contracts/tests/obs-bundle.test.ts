import { describe, expect, it } from "vitest"
import {
  ErrorCodeSchema,
  ObservationBundleInputSchema,
  SCHEMA_VERSION,
  VERIFICATION_PILLAR_NAMES,
  type VerificationEvidenceBundle,
  VerificationEvidenceBundleSchema,
  evaluateVerificationEvidenceGate,
  exportContractJsonSchemas,
} from "../src/index.js"

const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)
const HASH_C = "c".repeat(64)

function makeValidVerificationEvidence(
  overrides?: Partial<VerificationEvidenceBundle>,
): VerificationEvidenceBundle {
  return VerificationEvidenceBundleSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    verificationId: "ver-test-001",
    bundleId: "bnd-test-001",
    draftId: "draft-001",
    volume: { id: "vol-1", revision: 1 },
    baseline: { id: "seg-1", revision: 1 },
    baselineContentHash: HASH_A,
    candidate: { id: "seg-1", revision: 2 },
    candidateContentHash: HASH_B,
    candidateDigestSha256: HASH_C,
    status: "complete",
    generatedAt: "2026-12-16T00:00:00.000Z",
    pillars: {
      changeScope: {
        status: "ok",
        affectedSliceRange: [8, 8],
        changedSlices: [8],
        addedVoxels: 12,
        removedVoxels: 0,
        unchangedVoxels: 100,
        netDeltaVoxels: 12,
        volumeDeltaMm3: 17.28,
        volumeDeltaMl: 0.01728,
      },
      spatialMapping: {
        status: "ok",
        frameId: "frame-ct-001",
        regularGridMatch: true,
        maxAffineDiffMm: 0,
        plane: "axial",
        sliceIndex: 8,
        originLPS: [-80, -70, -144],
        stepULPS: [0.8, 0, 0],
        stepVLPS: [0, 0.9, 0],
        widthPx: 24,
        heightPx: 20,
      },
      integrity: {
        status: "ok",
        candidateContentHash: HASH_B,
        candidateLogicalDigestSha256: HASH_C,
        assetsVerified: true,
        baselineAncestryVerified: true,
      },
      boundaryCheck: {
        status: "ok",
        outOfRoiVoxelCount: 0,
        outOfGridBoundsCount: 0,
        unauthorizedSegmentCount: 0,
        roiIjk: [0, 24, 0, 20, 0, 16],
        checkedSegmentIds: ["seg-tumor"],
      },
    },
    missingPillars: [],
    failedPillars: [],
    ...overrides,
  })
}

describe("MS-41 Observation Bundle & Verification Evidence Contracts", () => {
  it("registers VERIFICATION_EVIDENCE_INCOMPLETE and VERIFICATION_EVIDENCE_STALE error codes and JSON schemas", () => {
    expect(ErrorCodeSchema.parse("VERIFICATION_EVIDENCE_INCOMPLETE")).toBe(
      "VERIFICATION_EVIDENCE_INCOMPLETE",
    )
    expect(ErrorCodeSchema.parse("VERIFICATION_EVIDENCE_STALE")).toBe(
      "VERIFICATION_EVIDENCE_STALE",
    )

    const catalog = exportContractJsonSchemas()
    expect(catalog.schemas.ObservationBundleInput).toBeDefined()
    expect(catalog.schemas.ObservationBundleOutput).toBeDefined()
    expect(catalog.schemas.VerificationEvidenceBundle).toBeDefined()
    expect(catalog.schemas.ObservationBundleFillInSpec).toBeDefined()
  })

  it("enforces strict read-only purity and unique itemIds on ObservationBundleInputSchema", () => {
    const writeAttempt = ObservationBundleInputSchema.safeParse({
      volume: { id: "vol-1", revision: 1 },
      items: [
        {
          itemId: "illegal-write",
          kind: "annotation.applyStroke",
          draftId: "draft-1",
        },
      ],
    })
    expect(writeAttempt.success).toBe(false)

    const dupIds = ObservationBundleInputSchema.safeParse({
      volume: { id: "vol-1", revision: 1 },
      items: [
        { itemId: "dup-1", kind: "image.slice", plane: "axial", sliceIndex: 4 },
        { itemId: "dup-1", kind: "image.slice", plane: "axial", sliceIndex: 5 },
      ],
    })
    expect(dupIds.success).toBe(false)

    const emptyObs = ObservationBundleInputSchema.safeParse({
      volume: { id: "vol-1", revision: 1 },
      mode: "observation",
      items: [],
    })
    expect(emptyObs.success).toBe(false)

    const validVerification = ObservationBundleInputSchema.safeParse({
      volume: { id: "vol-1", revision: 1 },
      segmentation: { id: "seg-1", revision: 2 },
      baselineSegmentation: { id: "seg-1", revision: 1 },
      mode: "verification",
    })
    expect(validVerification.success).toBe(true)
  })

  it("passes complete fresh verification evidence and rejects every missing pillar with VERIFICATION_EVIDENCE_INCOMPLETE", () => {
    const valid = makeValidVerificationEvidence()
    expect(
      evaluateVerificationEvidenceGate({
        evidence: valid,
        expectedCandidate: { id: "seg-1", revision: 2 },
        expectedBaseline: { id: "seg-1", revision: 1 },
        actualCandidateContentHash: HASH_B,
        actualCandidateLogicalDigestSha256: HASH_C,
        expectedFrameId: "frame-ct-001",
      }),
    ).toEqual({ ok: true })

    for (const pillar of VERIFICATION_PILLAR_NAMES) {
      const partialPillars = { ...valid.pillars }
      delete partialPillars[pillar]
      const incomplete = makeValidVerificationEvidence({
        status: "incomplete",
        pillars: partialPillars,
        missingPillars: [pillar],
      })
      const res = evaluateVerificationEvidenceGate({
        evidence: incomplete,
        expectedCandidate: { id: "seg-1", revision: 2 },
        expectedBaseline: { id: "seg-1", revision: 1 },
        actualCandidateContentHash: HASH_B,
        actualCandidateLogicalDigestSha256: HASH_C,
        expectedFrameId: "frame-ct-001",
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe("VERIFICATION_EVIDENCE_INCOMPLETE")
        expect(res.actionRequired).toBe("complete_verification")
        expect(res.missingVerificationItems).toEqual([pillar])
      }
    }
  })

  it("rejects out-of-ROI boundary failure and stale candidate/baseline revisions or digests", () => {
    const valid = makeValidVerificationEvidence()
    const outOfRoi = makeValidVerificationEvidence({
      pillars: {
        ...valid.pillars,
        boundaryCheck: {
          status: "ok",
          outOfRoiVoxelCount: 3,
          outOfGridBoundsCount: 0,
          unauthorizedSegmentCount: 0,
        },
      },
    })
    const boundaryRes = evaluateVerificationEvidenceGate({
      evidence: outOfRoi,
      expectedCandidate: { id: "seg-1", revision: 2 },
      expectedBaseline: { id: "seg-1", revision: 1 },
      actualCandidateContentHash: HASH_B,
      actualCandidateLogicalDigestSha256: HASH_C,
      expectedFrameId: "frame-ct-001",
    })
    expect(boundaryRes.ok).toBe(false)
    if (!boundaryRes.ok) {
      expect(boundaryRes.code).toBe("VERIFICATION_EVIDENCE_INCOMPLETE")
      expect(boundaryRes.failedVerificationItems).toContain("boundaryCheck")
    }

    const staleCandidate = evaluateVerificationEvidenceGate({
      evidence: valid,
      expectedCandidate: { id: "seg-1", revision: 3 },
      expectedBaseline: { id: "seg-1", revision: 1 },
      actualCandidateContentHash: HASH_B,
      actualCandidateLogicalDigestSha256: HASH_C,
      expectedFrameId: "frame-ct-001",
    })
    expect(staleCandidate.ok).toBe(false)
    if (!staleCandidate.ok) {
      expect(staleCandidate.code).toBe("VERIFICATION_EVIDENCE_STALE")
      expect(staleCandidate.reason).toBe("CANDIDATE_REVISION_CHANGED")
      expect(staleCandidate.actionRequired).toBe("rebuild_verification")
    }

    const staleDigest = evaluateVerificationEvidenceGate({
      evidence: valid,
      expectedCandidate: { id: "seg-1", revision: 2 },
      expectedBaseline: { id: "seg-1", revision: 1 },
      actualCandidateContentHash: "f".repeat(64),
      actualCandidateLogicalDigestSha256: HASH_C,
      expectedFrameId: "frame-ct-001",
    })
    expect(staleDigest.ok).toBe(false)
    if (!staleDigest.ok) {
      expect(staleDigest.code).toBe("VERIFICATION_EVIDENCE_STALE")
      expect(staleDigest.reason).toBe("CANDIDATE_DIGEST_MISMATCH")
    }

    const crossDraft = evaluateVerificationEvidenceGate({
      evidence: valid,
      expectedCandidate: { id: "seg-1", revision: 2 },
      expectedBaseline: { id: "seg-1", revision: 1 },
      actualCandidateContentHash: HASH_B,
      actualCandidateLogicalDigestSha256: HASH_C,
      expectedFrameId: "frame-ct-001",
      expectedDraftId: "draft-completely-different",
    })
    expect(crossDraft.ok).toBe(false)
    if (!crossDraft.ok) {
      expect(crossDraft.code).toBe("VERIFICATION_EVIDENCE_STALE")
      expect(crossDraft.reason).toBe("DRAFT_MISMATCH")
      expect(crossDraft.actionRequired).toBe("rebuild_verification")
    }
  })
})

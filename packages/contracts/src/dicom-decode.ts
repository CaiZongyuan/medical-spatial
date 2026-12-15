import { z } from "zod"
import { containsLocalFilesystemPath } from "./paths.js"
import {
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
  VolumeArrayDescriptorSchema,
} from "./spatial.js"

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/

function isSafeRelativeOutputPath(value: string): boolean {
  if (!value || containsLocalFilesystemPath(value)) {
    return false
  }
  if (value.startsWith("/") || value.startsWith("\\")) {
    return false
  }
  const normalized = value.replaceAll("\\", "/")
  const segments = normalized.split("/")
  return segments.every((segment) => segment !== "" && segment !== ".." && segment !== ".")
}

export const SafeRelativePathSchema = z
  .string()
  .min(1)
  .refine(isSafeRelativeOutputPath, {
    message: "Path must be a clean relative path without host path leakage or traversal.",
  })

export const Sha256HexSchema = z.string().regex(SHA256_HEX_REGEX)

export const VoxelIndexXYZSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
])

export type VoxelIndexXYZ = z.infer<typeof VoxelIndexXYZSchema>

export const BoundingBoxXYZHalfOpenSchema = z.looseObject({
  minXYZ: VoxelIndexXYZSchema,
  maxXYZ: z.tuple([
    z.number().int().min(1),
    z.number().int().min(1),
    z.number().int().min(1),
  ]),
})

export type BoundingBoxXYZHalfOpen = z.infer<typeof BoundingBoxXYZHalfOpenSchema>

export const SliceRescaleMappingSchema = z.looseObject({
  zIndex: z.number().int().nonnegative(),
  sopInstanceUID: z.string().min(1),
  instanceNumber: z.number().int().nullable(),
  imagePositionPatient: Vec3Schema,
  rescaleSlope: z.number().finite().refine((v) => v !== 0, {
    message: "rescaleSlope must be non-zero.",
  }),
  rescaleIntercept: z.number().finite(),
  sourceSha256: Sha256HexSchema,
})

export type SliceRescaleMapping = z.infer<typeof SliceRescaleMappingSchema>

export const FovBoundsLPSSchema = z.looseObject({
  minLPS: Vec3Schema,
  maxLPS: Vec3Schema,
})

export type FovBoundsLPS = z.infer<typeof FovBoundsLPSSchema>

export const PhysicalFovComparisonSchema = z.looseObject({
  originalFovBoundsLPS: FovBoundsLPSSchema,
  reconstructedFovBoundsLPS: FovBoundsLPSSchema,
  maxBoundsDiffMm: z.number().finite().nonnegative(),
  extentMmXYZ: Vec3Schema,
  matchesOriginalFov: z.boolean(),
})

export type PhysicalFovComparison = z.infer<typeof PhysicalFovComparisonSchema>

export const HuSampleSchema = z.looseObject({
  id: z.string().min(1),
  voxelXYZ: VoxelIndexXYZSchema,
  lpsMm: Vec3Schema,
  rawValue: z.number().finite(),
  rescaleSlope: z.number().finite(),
  rescaleIntercept: z.number().finite(),
  hu: z.number().finite(),
  segmentNumbers: z.array(z.number().int().min(1)),
  segmentLabels: z.array(z.string().min(1)),
})

export type HuSample = z.infer<typeof HuSampleSchema>

export const InstanceNumberOrderSchema = z.enum([
  "ascending",
  "descending",
  "mixed",
  "unknown",
])

export type InstanceNumberOrder = z.infer<typeof InstanceNumberOrderSchema>

export const CtDecodedSummarySchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  patientId: z.string().min(1).optional(),
  studyInstanceUID: z.string().min(1),
  seriesInstanceUID: z.string().min(1),
  frameOfReferenceUID: z.string().min(1),
  modality: z.literal("CT"),
  transferSyntaxUID: z.string().min(1),
  sliceCount: z.number().int().min(2),
  sliceThicknessTagMm: z.number().finite().positive().nullable(),
  physicalSliceSpacingMm: z.number().finite().positive(),
  physicalSpacingMaxDeviationMm: z.number().finite().nonnegative(),
  maxLateralDriftMm: z.number().finite().nonnegative(),
  instanceNumberOrderRelativeToNormal: InstanceNumberOrderSchema,
  grid: RegularGridSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  rawBinarySha256: Sha256HexSchema,
  relativeBinaryPath: SafeRelativePathSchema.nullable(),
  relativeManifestPath: SafeRelativePathSchema.nullable(),
  rescaleUniform: z.boolean(),
  rescaleSlopeRange: z.tuple([z.number().finite(), z.number().finite()]),
  rescaleInterceptRange: z.tuple([z.number().finite(), z.number().finite()]),
  huRange: z.looseObject({
    min: z.number().finite(),
    max: z.number().finite(),
  }),
  fovComparison: PhysicalFovComparisonSchema,
  sourceSeriesDigestSha256: Sha256HexSchema,
  sliceOrder: z.array(SliceRescaleMappingSchema).min(2),
})

export type CtDecodedSummary = z.infer<typeof CtDecodedSummarySchema>

export const SourceFrameMappingSchema = z.looseObject({
  frameIndex: z.number().int().nonnegative(),
  segmentNumber: z.number().int().min(1),
  referencedSopInstanceUid: z.string().min(1),
  ctSliceIndex: z.number().int().nonnegative(),
  sourceSegSopInstanceUid: z.string().min(1),
  imagePositionPatient: Vec3Schema,
  positionErrorMm: z.number().finite().nonnegative(),
  nonZeroVoxelCount: z.number().int().nonnegative(),
})

export type SourceFrameMapping = z.infer<typeof SourceFrameMappingSchema>

export const SegmentDecodedSummarySchema = z.looseObject({
  segmentNumber: z.number().int().min(1),
  segmentLabel: z.string().min(1),
  segmentAlgorithmType: z.string().min(1).optional(),
  categoryCodeMeaning: z.string().min(1).optional(),
  propertyTypeCodeMeaning: z.string().min(1).optional(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  nonEmptySliceCount: z.number().int().nonnegative(),
  referencedFrameCount: z.number().int().nonnegative(),
  zeroFilledSliceCount: z.number().int().nonnegative(),
  boundingBoxXYZHalfOpen: BoundingBoxXYZHalfOpenSchema.nullable(),
  logicalMaskSha256: Sha256HexSchema,
  relativeMaskPath: SafeRelativePathSchema.nullable(),
  maskByteLength: z.number().int().min(1),
  maskFileSha256: Sha256HexSchema.nullable(),
})

export type SegmentDecodedSummary = z.infer<typeof SegmentDecodedSummarySchema>

export const SegmentOverlapRelationSchema = z.enum([
  "disjoint",
  "partial_overlap",
  "a_contains_b",
  "b_contains_a",
  "identical",
])

export type SegmentOverlapRelation = z.infer<typeof SegmentOverlapRelationSchema>

export const SegmentOverlapEntrySchema = z.looseObject({
  segmentNumbers: z.tuple([z.number().int().min(1), z.number().int().min(1)]),
  segmentLabels: z.tuple([z.string().min(1), z.string().min(1)]),
  overlapVoxelCount: z.number().int().nonnegative(),
  overlapVolumeMm3: z.number().finite().nonnegative(),
  overlapVolumeMl: z.number().finite().nonnegative(),
  relation: SegmentOverlapRelationSchema,
})

export type SegmentOverlapEntry = z.infer<typeof SegmentOverlapEntrySchema>

export const DicomPairingCaseSummarySchema = z.looseObject({
  patientId: z.string().min(1).optional(),
  studyInstanceUID: z.string().min(1),
  frameOfReferenceUID: z.string().min(1),
  segSeriesInstanceUID: z.string().min(1),
  segSopInstanceUID: z.string().min(1),
  segSourceSha256: Sha256HexSchema,
  segTransferSyntaxUID: z.string().min(1),
  segSegmentationType: z.literal("BINARY"),
  segFrameCount: z.number().int().nonnegative(),
  segmentCount: z.number().int().min(1),
})

export type DicomPairingCaseSummary = z.infer<typeof DicomPairingCaseSummarySchema>

export const DicomPairingProbeResultSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  caseSummary: DicomPairingCaseSummarySchema,
  ct: CtDecodedSummarySchema,
  segments: z.array(SegmentDecodedSummarySchema).min(1),
  overlaps: z.array(SegmentOverlapEntrySchema),
  huSamples: z.array(HuSampleSchema),
  sourceFrameMappings: z.array(SourceFrameMappingSchema),
  segmentationLogicalDigestSha256: Sha256HexSchema,
  relativeSegManifestPath: SafeRelativePathSchema.nullable(),
})

export type DicomPairingProbeResult = z.infer<typeof DicomPairingProbeResultSchema>

export const SampleVoxelSpecSchema = z.looseObject({
  id: z.string().min(1),
  voxelXYZ: VoxelIndexXYZSchema,
})

export type SampleVoxelSpec = z.infer<typeof SampleVoxelSpecSchema>

export const DicomDecodePairRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  ctDir: z.string().min(1),
  segFile: z.string().min(1),
  outDir: z.string().min(1).optional(),
  allowedRoot: z.string().min(1).optional(),
  sampleVoxels: z.array(SampleVoxelSpecSchema).max(256).optional(),
})

export type DicomDecodePairRequest = z.infer<typeof DicomDecodePairRequestSchema>

export const WorkerDicomDecodePairRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("dicom.decodePair"),
  payload: DicomDecodePairRequestSchema,
})

export type WorkerDicomDecodePairRequest = z.infer<
  typeof WorkerDicomDecodePairRequestSchema
>

export const WorkerDicomDecodePairResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("dicom.decodePair"),
  result: DicomPairingProbeResultSchema,
})

export type WorkerDicomDecodePairResponse = z.infer<
  typeof WorkerDicomDecodePairResponseSchema
>

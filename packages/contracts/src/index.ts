import { z } from "zod"
import { containsLocalFilesystemPath } from "./paths.js"
import {
  CtDecodedSummarySchema,
  DicomDecodePairRequestSchema,
  DicomPairingProbeResultSchema,
  HuSampleSchema,
  SegmentDecodedSummarySchema,
  SegmentOverlapEntrySchema,
  SourceFrameMappingSchema,
} from "./dicom-decode.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  GeometryProbeRequestSchema,
  GeometryProbeResponseSchema,
  PatientSpatialReferenceSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  SpatialReferenceSchema,
  VolumeArrayDescriptorSchema,
} from "./spatial.js"
import {
  MaskCheckpointManifestSchema,
  MaskChunkIndexEntrySchema,
  StorageBenchmarkReportSchema,
} from "./mask-checkpoint.js"
import {
  MeshBoundsLPSTupleSchema,
  MeshParametersSchema,
  MeshPayloadSchema,
  MeshRoleSchema,
  SpatialInspectMeshInputSchema,
  SpatialInspectMeshOutputSchema,
  SpatialReconstructInputSchema,
  SpatialReconstructOutputSchema,
  SurfaceBoundsLPSSchema,
  SurfaceCropGeometrySchema,
  SurfaceMeshFilesSchema,
  SurfaceReconstructionRequestSchema,
  SurfaceReconstructionResultSchema,
  WorkerSpatialReconstructDataSchema,
  WorkerSpatialReconstructPayloadSchema,
  WorkerSpatialReconstructRequestSchema,
  WorkerSpatialReconstructResponseSchema,
} from "./surface.js"
import {
  ArtifactRecordSchema,
  OperationReceiptSchema,
  ProjectRecordSchema,
  ProvenanceSchema,
  RevisionRecordSchema,
  SafeIdSchema,
  StoreGcReportSchema,
  StoreVerifyReportSchema,
  VolumePayloadSchema,
  WorkspaceEventSchema,
  WorkspaceInfoSchema,
} from "./store.js"
import {
  AuthPrincipalSchema,
  HostLeaseSchema,
  ServiceDiscoveryRecordSchema,
  ServiceModeSchema,
  ServiceRecoverySummarySchema,
} from "./service.js"
import {
  AsyncOperationResponseSchema,
  JobProgressSchema,
  JobRecordSchema,
  OperationDescriptorSchema,
  OperationEffectSchema,
  OperationExecuteRequestSchema,
  OperationModeSchema,
  OperationSummarySchema,
  ProbeAsyncComputeInputSchema,
  ProbeAsyncComputeOutputSchema,
  ProbeSyncReadInputSchema,
  ProbeSyncReadOutputSchema,
  SseEventEnvelopeSchema,
  SseResyncSnapshotSchema,
  SyncOperationResponseSchema,
  WorkerProbeComputeDataSchema,
  WorkerProbeComputeResponseSchema,
  WorkerProgressMessageSchema,
} from "./operations.js"

import {
  ArtifactListDataSchema,
  ArtifactListResponseSchema,
  ArtifactRevisionDetailDataSchema,
  ArtifactRevisionDetailResponseSchema,
  ProjectCatalogEntrySchema,
  ProjectCreateInputSchema,
  ProjectCreateOutputSchema,
  ProjectInspectInputSchema,
  ProjectInspectOutputSchema,
  ProjectListInputSchema,
  ProjectListOutputSchema,
  ProjectSummarySchema,
  ResumeDraftStatusSchema,
  WorkspaceInspectInputSchema,
  WorkspaceInspectOutputSchema,
  WorkspaceResumeRecordListDataSchema,
  WorkspaceResumeRecordListResponseSchema,
  WorkspaceResumeRecordPutRequestSchema,
  WorkspaceResumeRecordPutResponseSchema,
  WorkspaceResumeRecordSchema,
} from "./projects.js"
import {
  FillHolesModeSchema,
  FilterIslandsConnectivitySchema,
  FilterIslandsModeSchema,
  InterpolateAxisSchema,
  MorphologyOperationKindSchema,
  RegionGrowCombineModeSchema,
  RegionGrowMethodSchema,
  RegistrationHandednessSchema,
  RegistrationPayloadSchema,
  RegistrationSourceMethodSchema,
  RegistrationTransformTypeSchema,
  SegmentationFilterIslandsInputSchema,
  SegmentationFilterIslandsOutputSchema,
  SegmentationInterpolateInputSchema,
  SegmentationInterpolateOutputSchema,
  SegmentationMorphologyInputSchema,
  SegmentationMorphologyOutputSchema,
  SegmentationRegionGrowInputSchema,
  SegmentationRegionGrowOutputSchema,
  SpatialImportFlirtRegistrationInputSchema,
  SpatialImportFlirtRegistrationOutputSchema,
  SpatialRegisterInputSchema,
  SpatialRegisterOutputSchema,
  VascularCenterlineResultSchema,
  VascularTerritoryInputSchema,
  VascularTerritoryMeasurementPayloadSchema,
  VascularTerritoryOutputSchema,
  VascularTerritorySegmentMetricSchema,
} from "./p1-spatial-ops.js"

import {
  CtSliceRescaleEntrySchema,
  CtVolumePayloadSchema,
  DicomDecodeCtRequestSchema,
  StudyImportInputSchema,
  StudyImportOutputSchema,
  StudyImportSourceSchema,
  StudyPayloadSchema,
  UploadFileResponseSchema,
  UploadSessionCreateRequestSchema,
  UploadSessionResponseSchema,
  UploadSessionSchema,
  UploadStagedFileSchema,
  WorkerDicomDecodeCtDataSchema,
  WorkerDicomDecodeCtRequestSchema,
  WorkerDicomDecodeCtResponseSchema,
} from "./io-ct.js"

import {
  DicomCodedEntrySchema,
  DicomSourceSegmentationTypeSchema,
  SegmentationImportInputSchema,
  SegmentationImportOutputSchema,
  SegmentationImportSourceSchema,
  SegmentationInspectInputSchema,
  SegmentationInspectOutputSchema,
  SegmentationOverlapEntrySchema,
  SegmentationPayloadSchema,
  SegmentationReadMaskInputSchema,
  SegmentationReadMaskOutputSchema,
  SegmentationSegmentRecordSchema,
  SegmentationSourceMetadataSchema,
  WorkerSegImportDataSchema,
  WorkerSegImportPayloadSchema,
  WorkerSegImportRequestSchema,
  WorkerSegImportResponseSchema,
  WorkerSegReadMaskDataSchema,
  WorkerSegReadMaskPayloadSchema,
  WorkerSegReadMaskRequestSchema,
  WorkerSegReadMaskResponseSchema,
} from "./io-seg.js"

import {
  NiftiHeaderCalibrationSchema,
  NiftiImportMaskInputSchema,
  NiftiImportMaskOutputSchema,
  NiftiImportSourceSchema,
  NiftiImportVolumeInputSchema,
  NiftiImportVolumeOutputSchema,
  NiftiInspectHeaderInputSchema,
  NiftiInspectHeaderOutputSchema,
  NiftiSegmentationPayloadSchema,
  NiftiVolumePayloadSchema,
  WorkerNiftiDecodeMaskSetDataSchema,
  WorkerNiftiDecodeMaskSetRequestSchema,
  WorkerNiftiDecodeMaskSetResponseSchema,
  WorkerNiftiDecodeVolumeDataSchema,
  WorkerNiftiDecodeVolumeRequestSchema,
  WorkerNiftiDecodeVolumeResponseSchema,
  WorkerNiftiInspectHeaderRequestSchema,
  WorkerNiftiInspectHeaderResponseSchema,
} from "./io-nifti.js"

import {
  ApplyStrokeOutputSchema,
  ClientPatchInputSchema,
  DraftCreateInputSchema,
  DraftCreateOutputSchema,
  DraftInspectInputSchema,
  DraftInspectOutputSchema,
  DraftListInputSchema,
  DraftListOutputSchema,
  DraftRecordSchema,
  EditStrokeInputSchema,
  SegmentationPatchRecordSchema,
  StrokeObservationMappingSchema,
  WorkerAnnotationApplyStrokeDataSchema,
  WorkerAnnotationApplyStrokePayloadSchema,
  WorkerAnnotationApplyStrokeRequestSchema,
  WorkerAnnotationApplyStrokeResponseSchema,
} from "./annotation.js"

import {
  ImageCropInputSchema,
  ImageCropOutputSchema,
  ImageMontageInputSchema,
  ImageMontageOutputSchema,
  ImageOverviewInputSchema,
  ImageOverviewOutputSchema,
  ImageSampleInputSchema,
  ImageSampleOutputSchema,
  ImageSliceInputSchema,
  ImageSliceOutputSchema,
  MontageTileSchema,
  ObservationBudgetExceededDetailsSchema,
  ObservationViewStateSchema,
  Screenshot3DPointPromotionInputSchema,
  SegmentationOverlayInputSchema,
  SegmentationOverlayOutputSchema,
  SliceObservationSchema,
  ViewerSnapshotInputSchema,
  ViewerSnapshotOutputSchema,
  WorkerImageCropRequestSchema,
  WorkerImageCropResponseSchema,
  WorkerImageMontageRequestSchema,
  WorkerImageMontageResponseSchema,
  WorkerImageOverviewRequestSchema,
  WorkerImageOverviewResponseSchema,
  WorkerImageSampleRequestSchema,
  WorkerImageSampleResponseSchema,
  WorkerImageSliceRequestSchema,
  WorkerImageSliceResponseSchema,
  WorkerSegmentationOverlayRequestSchema,
  WorkerSegmentationOverlayResponseSchema,
} from "./obs.js"
import {
  ObservationBundleBudgetSchema,
  ObservationBundleFillInSpecSchema,
  ObservationBundleInputSchema,
  ObservationBundleItemInputSchema,
  ObservationBundleItemResultSchema,
  ObservationBundleMetricsSchema,
  ObservationBundleMissingItemSchema,
  ObservationBundleOutputSchema,
  VerificationEvidenceBundleSchema,
} from "./obs-bundle.js"

import {
  CheckpointCompactInputSchema,
  CheckpointCompactOutputSchema,
  CheckpointPolicyConfigSchema,
  DraftCheckpointDiagnosticSchema,
  DraftCheckpointStatusSchema,
  DraftHistoryStateSummarySchema,
  DraftRedoInputSchema,
  DraftRedoOutputSchema,
  DraftUndoInputSchema,
  DraftUndoOutputSchema,
  HistoryDiffInputSchema,
  HistoryDiffOutputSchema,
  HistoryDiffSegmentEntrySchema,
  HistoryRestoreInputSchema,
  HistoryRestoreOutputSchema,
  WorkerHistoryApplyPatchRequestSchema,
  WorkerHistoryApplyPatchResponseSchema,
  WorkerHistoryCompactRequestSchema,
  WorkerHistoryCompactResponseSchema,
  WorkerHistoryDiffRequestSchema,
  WorkerHistoryDiffResponseSchema,
} from "./history.js"
import {
  ApplyContourInputSchema,
  ApplyContourOutputSchema,
  ApplyPatchInputSchema,
  ApplyPatchOutputSchema,
  DisplayLayerStateSchema,
  LocalBinaryPatchSpecSchema,
  ObjectFailureDiagnosticSchema,
  PartitionPolicySchema,
  SegmentPatchEntrySchema,
  UpdateSegmentSemanticsInputSchema,
  UpdateSegmentSemanticsOutputSchema,
  VectorContourAnnotationPayloadSchema,
  WorkerAnnotationApplyContourDataSchema,
  WorkerAnnotationApplyContourPayloadSchema,
  WorkerAnnotationApplyContourRequestSchema,
  WorkerAnnotationApplyContourResponseSchema,
  WorkerSegmentationApplyPatchDataSchema,
  WorkerSegmentationApplyPatchPayloadSchema,
  WorkerSegmentationApplyPatchRequestSchema,
  WorkerSegmentationApplyPatchResponseSchema,
} from "./segment-ops.js"
import {
  MeasurementPayloadSchema,
  SpatialVolumeInputSchema,
  SpatialVolumeOutputSchema,
  SpatialVolumeSegmentResultSchema,
  WorkerSpatialVolumeDataSchema,
  WorkerSpatialVolumePayloadSchema,
  WorkerSpatialVolumeRequestSchema,
  WorkerSpatialVolumeResponseSchema,
  WorkerSpatialVolumeSegmentInputSchema,
} from "./spatial-compute.js"

import {
  SchedulerResourceBudgetSchema,
  WorkerPoolNameSchema,
  WorkerResourceLimitsSchema,
  WorkerSchedulerTelemetrySchema,
  WorkerThreadBudgetSchema,
} from "./scheduler.js"
import {
  ApprovedHeadRecordSchema,
  DraftSubmitReviewInputSchema,
  DraftSubmitReviewOutputSchema,
  ReviewAdoptToDraftInputSchema,
  ReviewAdoptToDraftOutputSchema,
  ReviewApprovalHistoryEntrySchema,
  ReviewApproveInputSchema,
  ReviewApproveOutputSchema,
  ReviewDiffSummarySchema,
  ReviewEventRecordSchema,
  ReviewGetApprovedHeadInputSchema,
  ReviewGetApprovedHeadOutputSchema,
  ReviewInspectInputSchema,
  ReviewInspectOutputSchema,
  ReviewListInputSchema,
  ReviewListOutputSchema,
  ReviewModeSchema,
  ReviewPolicySchema,
  ReviewRejectInputSchema,
  ReviewRejectOutputSchema,
  ReviewRequestRecordSchema,
  ReviewSegmentDiffEntrySchema,
  ReviewSetPolicyInputSchema,
  ReviewSetPolicyOutputSchema,
  ReviewSliceDiffEntrySchema,
  ReviewStatusSchema,
  ReviewValidateCandidateInputSchema,
  ReviewValidateCandidateOutputSchema,
  ValidationCheckItemSchema,
  ValidationCheckKindSchema,
  ValidationReportSchema,
} from "./review.js"
import {
  BooleanGridDiffSchema,
  BooleanOperationKindSchema,
  BooleanOutputModeSchema,
  ComponentsMeasurementPayloadSchema,
  ConnectedComponentRecordSchema,
  ConnectivityRuleSchema,
  SegmentationBooleanInputSchema,
  SegmentationBooleanOutputSchema,
  SegmentationComponentsInputSchema,
  SegmentationComponentsOutputSchema,
  SegmentationOperandRefSchema,
  SegmentationOperandSummarySchema,
  WorkerSegmentationBooleanDataSchema,
  WorkerSegmentationBooleanPayloadSchema,
  WorkerSegmentationBooleanRequestSchema,
  WorkerSegmentationBooleanResponseSchema,
  WorkerSegmentationComponentsDataSchema,
  WorkerSegmentationComponentsPayloadSchema,
  WorkerSegmentationComponentsRequestSchema,
  WorkerSegmentationComponentsResponseSchema,
} from "./spatial-boolean.js"
import {
  ResampleInterpolationSchema,
  SpatialAffineTransformStepSchema,
  SpatialCompareGridsInputSchema,
  SpatialCompareGridsOutputSchema,
  SpatialExplicitTransformSpecSchema,
  SpatialResampleInputSchema,
  SpatialResampleOutputSchema,
  SpatialTransformPointInputSchema,
  SpatialTransformPointOutputSchema,
  TransformDirectionSchema,
  WorkerSpatialResampleDataSchema,
  WorkerSpatialResamplePayloadSchema,
  WorkerSpatialResampleRequestSchema,
  WorkerSpatialResampleResponseSchema,
  WorkerSpatialTransformPointDataSchema,
  WorkerSpatialTransformPointPayloadSchema,
  WorkerSpatialTransformPointRequestSchema,
  WorkerSpatialTransformPointResponseSchema,
} from "./spatial-transform.js"
import {
  PlaneOnPlaneSideSchema,
  PlaneSplitSemanticsSchema,
  SpatialSplitByPlaneInputSchema,
  SpatialSplitByPlaneOutputSchema,
  SplitByPlaneMeasurementPayloadSchema,
  SplitByPlaneOutputModeSchema,
  SplitConservationReportSchema,
  SplitHalfOutputRefSchema,
  SplitHalfSummarySchema,
  SplitPlaneDefinitionSchema,
  WorkerSpatialSplitByPlaneDataSchema,
  WorkerSpatialSplitByPlanePayloadSchema,
  WorkerSpatialSplitByPlaneRequestSchema,
  WorkerSpatialSplitByPlaneResponseSchema,
} from "./spatial-split.js"
import {
  AnnotationCreatePointInputSchema,
  AnnotationCreatePointOutputSchema,
  DistanceDefinitionSchema,
  DistanceDiagnosticSchema,
  DistanceEndpointRecordSchema,
  DistanceMeasurementPayloadSchema,
  DistancePointOperandSchema,
  DistanceSimplificationSummarySchema,
  DistanceSourceProvenanceSchema,
  DistanceStaleSourceSchema,
  PointLandmarkAnnotationPayloadSchema,
  SpatialDistanceInputSchema,
  SpatialDistanceOutputSchema,
  SpatialInspectDistanceInputSchema,
  SpatialInspectDistanceOutputSchema,
  SurfaceDistanceApproximationModeSchema,
  WorkerSpatialDistancePointDataSchema,
  WorkerSpatialDistancePointPayloadSchema,
  WorkerSpatialDistancePointRequestSchema,
  WorkerSpatialDistancePointResponseSchema,
  WorkerSpatialDistanceSurfaceDataSchema,
  WorkerSpatialDistanceSurfacePayloadSchema,
  WorkerSpatialDistanceSurfaceRequestSchema,
  WorkerSpatialDistanceSurfaceResponseSchema,
} from "./spatial-distance.js"
import {
  CommentCancelDeliveryInputSchema,
  CommentCancelDeliveryOutputSchema,
  CommentClaimDeliveryInputSchema,
  CommentClaimDeliveryOutputSchema,
  CommentCreateInputSchema,
  CommentCreateOutputSchema,
  CommentDeliveryListItemSchema,
  CommentDeliveryProgressSchema,
  CommentDeliveryReassignOutcomeSchema,
  CommentDeliveryRecordSchema,
  CommentDeliveryStatusSchema,
  CommentDispatchIntentSchema,
  CommentEditRoiInputSchema,
  CommentEvidenceRefSchema,
  CommentGrantRecordSchema,
  CommentGrantStatusSchema,
  CommentInspectDeliveryInputSchema,
  CommentInspectDeliveryOutputSchema,
  CommentInspectInputSchema,
  CommentInspectOutputSchema,
  CommentIntentSchema,
  CommentListDeliveriesInputSchema,
  CommentListDeliveriesOutputSchema,
  CommentListInputSchema,
  CommentListItemSchema,
  CommentListOutputSchema,
  CommentObservationRefSchema,
  CommentReassignDeliveryInputSchema,
  CommentReassignDeliveryOutputSchema,
  CommentRelocateInputSchema,
  CommentRelocateOutputSchema,
  CommentRelocateViewProjectionSchema,
  CommentReplyInputSchema,
  CommentReplyOutputSchema,
  CommentReplyRecordSchema,
  CommentResolveInputSchema,
  CommentResolveOutputSchema,
  CommentRoiPolygonConstraintSchema,
  CommentSendInputSchema,
  CommentSendOutputSchema,
  CommentSideEffectSummarySchema,
  CommentStatusSchema,
  CommentTargetBaselineStatusSchema,
  SpatialAnchorInputSchema,
  SpatialAnchorSchema,
  SpatialCommentRecordSchema,
} from "./comments.js"

import {
  AiBackendOptionSchema,
  AiComputeDeviceSchema,
  AiConfigureModelsInputSchema,
  AiConfigureModelsOutputSchema,
  AiDatasetWeightCheckSchema,
  AiListModelsInputSchema,
  AiListModelsOutputSchema,
  AiModelCatalogEntrySchema,
  AiModelConfigSchema,
  AiModelPresetPatchSchema,
  AiModelPresetSchema,
  AiPrepareWeightsInputSchema,
  AiPrepareWeightsOutputSchema,
  AiPromptItemSchema,
  AiProviderBackendIdSchema,
  AiProviderDescriptorSchema,
  AiRunSegmentationInputSchema,
  AiRunSegmentationOutputSchema,
  AiRuntimeSummarySchema,
  AiSegmentationResultModeSchema,
} from "./ai-models.js"
import {
  AlgorithmInspectResultInputSchema,
  AlgorithmInspectResultOutputSchema,
  AlgorithmMaskDeltaSummarySchema,
  AlgorithmMaskFormatSchema,
  AlgorithmMeasurementPayloadSchema,
  AlgorithmPredictionStatusSchema,
  AlgorithmReadRoiInputOutputSchema,
  AlgorithmReadRoiInputSchema,
  AlgorithmResultTypeSchema,
  AlgorithmSubmitMaskPayloadSchema,
  AlgorithmSubmitMaskSetPayloadSchema,
  AlgorithmSubmitMeasurementPayloadSchema,
  AlgorithmSubmitResultInputSchema,
  AlgorithmSubmitResultOutputSchema,
  AlgorithmSubmitSegmentEntrySchema,
  AlgorithmSubmitUploadRefSchema,
  CallerDeclaredAlgorithmProvenanceSchema,
  CoreMeasuredAlgorithmProvenanceSchema,
  CoreMeasuredSegmentSummarySchema,
  DeclaredAlgorithmInputsSchema,
  DeclaredAlgorithmMetadataSchema,
  ExternalAlgorithmProvenanceSchema,
  WorkerAlgorithmApplyMaskDataSchema,
  WorkerAlgorithmApplyMaskPayloadSchema,
  WorkerAlgorithmApplyMaskRequestSchema,
  WorkerAlgorithmApplyMaskResponseSchema,
  WorkerAlgorithmApplyMaskSetDataSchema,
  WorkerAlgorithmApplyMaskSetPayloadSchema,
  WorkerAlgorithmApplyMaskSetRequestSchema,
  WorkerAlgorithmApplyMaskSetResponseSchema,
  WorkerAlgorithmApplyMaskSetSegmentInputSchema,
  WorkerAlgorithmReadRoiDataSchema,
  WorkerAlgorithmReadRoiPayloadSchema,
  WorkerAlgorithmReadRoiRequestSchema,
  WorkerAlgorithmReadRoiResponseSchema,
} from "./algorithm-gateway.js"
import {
  DicomSegExportManifestSchema,
  ExportApprovalStatusSchema,
  ExportBundleRecordSchema,
  ExportFileEntrySchema,
  ExportFormatSchema,
  ExportInspectInputSchema,
  ExportInspectOutputSchema,
  ExportMeshInputSchema,
  ExportMeshOutputSchema,
  ExportNiftiInputSchema,
  ExportNiftiOutputSchema,
  ExportSegInputSchema,
  ExportSegOutputSchema,
  ExportVolumeNiftiInputSchema,
  ExportVolumeNiftiOutputSchema,
  FormalSurfaceExportManifestSchema,
  FormalSurfaceSimplificationMetricsSchema,
  NiftiLabelManifestSchema,
  VolumeNiftiExportManifestSchema,
  WorkerExportMeshDataSchema,
  WorkerExportMeshPayloadSchema,
  WorkerExportMeshRequestSchema,
  WorkerExportMeshResponseSchema,
  WorkerExportNiftiDataSchema,
  WorkerExportNiftiPayloadSchema,
  WorkerExportNiftiRequestSchema,
  WorkerExportNiftiResponseSchema,
  WorkerExportSegDataSchema,
  WorkerExportSegPayloadSchema,
  WorkerExportSegRequestSchema,
  WorkerExportSegResponseSchema,
  WorkerExportVolumeNiftiDataSchema,
  WorkerExportVolumeNiftiPayloadSchema,
  WorkerExportVolumeNiftiRequestSchema,
  WorkerExportVolumeNiftiResponseSchema,
} from "./export.js"
import {
  SceneCamera3DSchema,
  SceneInspectInputSchema,
  SceneInspectOutputSchema,
  SceneLayoutModeSchema,
  SceneListInputSchema,
  SceneListItemSchema,
  SceneListOutputSchema,
  ScenePayloadSchema,
  ScenePinnedDigestsSchema,
  ScenePlaneSchema,
  SceneSaveInputSchema,
  SceneSaveOutputSchema,
  SceneSegmentAppearanceSchema,
  SceneViewportStateSchema,
} from "./scene.js"
import {
  RecomputeComparisonStatusSchema,
  ReplayMissingEvidenceReasonSchema,
  ResearchRunArchiveCostSummarySchema,
  ResearchRunArchiveStepRecordSchema,
  ResearchRunArchivedOutputArtifactSchema,
  ResearchRunBudgetSchema,
  ResearchRunBudgetUsageSchema,
  ResearchRunEventRecordSchema,
  ResearchRunEvidenceAnomalySchema,
  ResearchRunEvidenceCostSchema,
  ResearchRunEvidenceDimensionsSchema,
  ResearchRunEvidencePinModeSchema,
  ResearchRunEvidenceSpatialMappingSchema,
  ResearchRunInputRevisionSchema,
  ResearchRunLinkedJobSchema,
  ResearchRunManifestPayloadSchema,
  ResearchRunObservationEvidenceSchema,
  ResearchRunObservationLedgerSchema,
  ResearchRunObservationRefSchema,
  ResearchRunPinnedAssetSchema,
  ResearchRunPreservedOutputsSchema,
  ResearchRunRecomputeMetricDiffSchema,
  ResearchRunRecomputeStepComparisonSchema,
  ResearchRunReconstructionRecipeSchema,
  ResearchRunRecordSchema,
  ResearchRunReplayArtifactItemSchema,
  ResearchRunReplayEvidenceItemSchema,
  ResearchRunReplaySideEffectsSchema,
  ResearchRunReviewSummarySchema,
  ResearchRunSequenceRangeSchema,
  ResearchRunSnapshotDataSchema,
  ResearchRunStatusSchema,
  ResearchRunToolAuthorizationSchema,
  ResearchRunVerdictSnapshotSchema,
  RunArchiveInputSchema,
  RunArchiveOutputSchema,
  RunCancelInputSchema,
  RunCancelOutputSchema,
  RunCompleteInputSchema,
  RunCompleteOutputSchema,
  RunCreateInputSchema,
  RunCreateOutputSchema,
  RunInspectInputSchema,
  RunInspectOutputSchema,
  RunListEventsInputSchema,
  RunListEventsOutputSchema,
  RunListInputSchema,
  RunListOutputSchema,
  RunRecomputeInputSchema,
  RunRecomputeOutputSchema,
  RunRecordStepInputSchema,
  RunRecordStepOutputSchema,
  RunReplayInputSchema,
  RunReplayOutputSchema,
  RunSseEventEnvelopeSchema,
  RunSseResyncSnapshotSchema,
} from "./runs.js"
import {
  ProjectBundleVerifyReportSchema,
  ProjectExportBundleRecordSchema,
  ProjectExportInputSchema,
  ProjectExportOutputSchema,
  ProjectImportInputSchema,
  ProjectImportOutputSchema,
  ProjectImportProvenanceRecordSchema,
  ProjectInspectExportInputSchema,
  ProjectInspectExportOutputSchema,
  ProjectInspectImportProvenanceInputSchema,
  ProjectInspectImportProvenanceOutputSchema,
  ProjectPackageManifestSchema,
} from "./project-package.js"
import {
  ExecAuthorizationCardSchema,
  ExecAuthorizationStatusSchema,
  ExecCancelInputSchema,
  ExecCancelOutputSchema,
  ExecDecideAuthorizationInputSchema,
  ExecDecideAuthorizationOutputSchema,
  ExecDecisionSchema,
  ExecEnvironmentLockSchema,
  ExecExecutionOutcomeSchema,
  ExecExecutionReceiptSchema,
  ExecExecutorAvailabilitySchema,
  ExecExecutorStatusSchema,
  ExecExpectedOutputKindSchema,
  ExecExpectedOutputsSchema,
  ExecGetAvailabilityInputSchema,
  ExecGetAvailabilityOutputSchema,
  ExecInputScopeInputSchema,
  ExecInputScopeSchema,
  ExecInspectAuthorizationInputSchema,
  ExecInspectAuthorizationOutputSchema,
  ExecListAuthorizationsInputSchema,
  ExecListAuthorizationsOutputSchema,
  ExecPinnedInputRevisionInputSchema,
  ExecPinnedInputRevisionSchema,
  ExecRequestAuthorizationInputSchema,
  ExecRequestAuthorizationOutputSchema,
  ExecResourceBudgetSchema,
  ExecRunInputSchema,
  ExecRunOutputSchema,
  ExecWriteIntentSchema,
} from "./exec.js"
import {
  LiveViewSessionRecordSchema,
  LiveViewportSnapshotSchema,
  ViewSessionDisconnectRequestSchema,
  ViewSessionHeartbeatRequestSchema,
  ViewSessionRegisterRequestSchema,
  ViewSessionResponseSchema,
  ViewSessionRevokeRequestSchema,
  ViewSessionShareRequestSchema,
  ViewShareGrantResponseSchema,
  ViewShareGrantSchema,
} from "./view-session.js"
import {
  WorkspaceBackupInputSchema,
  WorkspaceBackupManifestSchema,
  WorkspaceBackupOutputSchema,
  WorkspaceBackupRecordSchema,
  WorkspaceBackupVerifyReportSchema,
  WorkspaceInspectBackupInputSchema,
  WorkspaceInspectBackupOutputSchema,
  WorkspaceRestoreInputSchema,
  WorkspaceRestoreOutputSchema,
} from "./workspace-backup.js"
import {
  CasePackageActionDataSchema,
  CasePackageActionKindSchema,
  CasePackageActionResponseSchema,
  CasePackageCacheStatusSchema,
  CasePackageCountsSchema,
  CasePackageDetailResponseSchema,
  CasePackageDetailSchema,
  CasePackageErrorSchema,
  CasePackageInitialDisplaySceneSchema,
  CasePackageInstantiateDataSchema,
  CasePackageInstantiateRequestSchema,
  CasePackageInstantiateResponseSchema,
  CasePackageListDataSchema,
  CasePackageListResponseSchema,
  CasePackagePrepareRequestSchema,
  CasePackageProgressSchema,
  CasePackageReferenceMetricSchema,
  CasePackageRetryRequestSchema,
  CasePackageSourceKindSchema,
  CasePackageSummarySchema,
  CaseSeriesKeySchema,
  CaseSeriesProgressSchema,
  CaseSeriesStepStatusSchema,
  ProjectCaseOriginErrorSchema,
  ProjectCaseOriginSchema,
  ProjectCaseSetupStatusSchema,
} from "./case-packages.js"

export * from "./ai-models.js"
export * from "./algorithm-gateway.js"
export * from "./annotation.js"
export * from "./case-packages.js"
export * from "./comments.js"
export * from "./dicom-decode.js"
export * from "./exec.js"
export * from "./export.js"
export * from "./history.js"
export * from "./io-ct.js"
export * from "./io-nifti.js"
export * from "./io-seg.js"
export * from "./mask-checkpoint.js"
export * from "./obs.js"
export * from "./obs-bundle.js"
export * from "./operations.js"
export * from "./p1-spatial-ops.js"
export * from "./paths.js"
export * from "./project-package.js"
export * from "./project-package-verify.js"
export * from "./projects.js"
export * from "./review.js"
export * from "./runs.js"
export * from "./scene.js"
export * from "./scheduler.js"
export * from "./segment-ops.js"
export * from "./service.js"
export * from "./spatial-boolean.js"
export * from "./spatial-compute.js"
export * from "./spatial-distance.js"
export * from "./spatial-split.js"
export * from "./spatial-transform.js"
export * from "./spatial.js"
export * from "./store.js"
export * from "./surface.js"
export * from "./agent-llm.js"
export * from "./open-artifact.js"
export * from "./studio-agent-sessions.js"
export * from "./view-session.js"
export * from "./workspace-backup.js"
export * from "./workspace-backup-verify.js"

export const WORKER_PROTOCOL_VERSION = 1 as const

export const ErrorCodeSchema = z.enum([
  "INVALID_ARGUMENT",
  "SPATIAL_MISMATCH",
  "UNSUPPORTED_FORMAT",
  "CORRUPT_ASSET",
  "UNSUPPORTED_OPERATION",
  "UNSUPPORTED_SCHEMA_VERSION",
  "RESOURCE_NOT_FOUND",
  "REVISION_CONFLICT",
  "STALE_OBSERVATION",
  "VERIFICATION_EVIDENCE_INCOMPLETE",
  "VERIFICATION_EVIDENCE_STALE",
  "UNAUTHORIZED",
  "PERMISSION_DENIED",
  "VIEW_SHARE_EXPIRED_OR_CONSUMED",
  "MODEL_PIXEL_ACCESS_DENIED",
  "LIMIT_EXCEEDED",
  "MISSING_EXPORT_DEPENDENCY",
  "INSUFFICIENT_EXPORT_CAPACITY",
  "DUPLICATE_IMPORT_SOURCE",
  "TARGET_WORKSPACE_NOT_EMPTY",
  "SOURCE_WORKSPACE_NOT_QUIESCED",
  "IDEMPOTENCY_CONFLICT",
  "SERVICE_PROTOCOL_INCOMPATIBLE",
  "SERVICE_UNREACHABLE",
  "SERVICE_LOCK_CONFLICT",
  "WORKER_FAILED",
  "WORKER_UNAVAILABLE",
  "WORKER_PROTOCOL_MISMATCH",
  "UI_SESSION_UNAVAILABLE",
  "CANCELLED",
  "INTERNAL_ERROR",
])

export type ErrorCode = z.infer<typeof ErrorCodeSchema>

export const ApiErrorSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
  retryable: z.boolean(),
  suggestions: z.array(z.string().min(1)).optional(),
})

export type ApiError = z.infer<typeof ApiErrorSchema>

export const ApiErrorResponseSchema = z.object({
  ok: z.literal(false),
  error: ApiErrorSchema,
  operationId: z.string().min(1).optional(),
})

export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>

export const DegradedReasonCodeSchema = z.enum([
  "WORKER_UNAVAILABLE",
  "WORKER_CRASHED",
  "WORKER_PROTOCOL_MISMATCH",
  "WORKER_TIMEOUT",
  "WORKER_INVALID_RESPONSE",
  "SQLITE_UNAVAILABLE",
])

export type DegradedReasonCode = z.infer<typeof DegradedReasonCodeSchema>

export const DegradedReasonSchema = z.object({
  code: DegradedReasonCodeSchema,
  message: z
    .string()
    .min(1)
    .refine((value) => !containsLocalFilesystemPath(value), {
      message: "Degraded reason message must not leak local filesystem paths.",
    }),
})

export type DegradedReason = z.infer<typeof DegradedReasonSchema>

export const WorkerProbeRequestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("probe"),
  verifyImports: z.boolean().optional(),
})

export type WorkerProbeRequest = z.infer<typeof WorkerProbeRequestSchema>

export const WorkerProbeResponseSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  protocolVersion: z.number().int(),
  engineVersion: z.string().min(1),
  pythonVersion: z.string().min(1),
  libraries: z.record(z.string(), z.string()),
  loadedHeavyModules: z.array(z.string().min(1)).optional(),
  threadBudget: WorkerThreadBudgetSchema.optional(),
  workerPool: WorkerPoolNameSchema.optional(),
})

export type WorkerProbeResponse = z.infer<typeof WorkerProbeResponseSchema>

export const WorkerErrorResponseSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().nullable(),
  ok: z.literal(false),
  error: ApiErrorSchema,
})

export type WorkerErrorResponse = z.infer<typeof WorkerErrorResponseSchema>

export const HealthStatusSchema = z.enum(["ok", "degraded"])
export type HealthStatus = z.infer<typeof HealthStatusSchema>

export const ServiceHealthSchema = z.object({
  name: z.literal("medical-spatial-core"),
  version: z.string().min(1),
  runtime: z.literal("node"),
  nodeVersion: z.string().min(1),
  protocolVersion: z.number().int().min(1).optional(),
  serviceId: SafeIdSchema.optional(),
  mode: ServiceModeSchema.optional(),
  workspaces: z.array(SafeIdSchema).optional(),
})

export const SqliteHealthSchema = z.object({
  driver: z.literal("node:sqlite"),
  status: HealthStatusSchema,
  sqliteVersion: z.string().min(1).optional(),
  journalMode: z.string().min(1).optional(),
  foreignKeysEnabled: z.boolean().optional(),
  degradedReason: DegradedReasonSchema.optional(),
})

export const WorkerHealthSchema = z.object({
  status: HealthStatusSchema,
  protocolVersion: z.number().int().nullable(),
  expectedProtocolVersion: z.number().int(),
  engineVersion: z.string().min(1).optional(),
  pythonVersion: z.string().min(1).optional(),
  libraries: z.record(z.string(), z.string()).optional(),
  loadedHeavyModules: z.array(z.string().min(1)).optional(),
  threadBudget: WorkerThreadBudgetSchema.optional(),
  workerPool: WorkerPoolNameSchema.optional(),
  degradedReason: DegradedReasonSchema.optional(),
})

export const HealthDataSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: HealthStatusSchema,
  service: ServiceHealthSchema,
  sqlite: SqliteHealthSchema,
  worker: WorkerHealthSchema,
  scheduler: WorkerSchedulerTelemetrySchema.optional(),
  checkedAt: z.iso.datetime(),
})

export type HealthData = z.infer<typeof HealthDataSchema>

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  data: HealthDataSchema,
  operationId: z.literal("system.health"),
})

export type HealthResponse = z.infer<typeof HealthResponseSchema>

export interface ContractJsonSchemas {
  schemaVersion: typeof SCHEMA_VERSION
  schemas: {
    HealthResponse: Record<string, unknown>
    HealthData: Record<string, unknown>
    WorkerProbeRequest: Record<string, unknown>
    WorkerProbeResponse: Record<string, unknown>
    ApiError: Record<string, unknown>
    ApiErrorResponse: Record<string, unknown>
    ArtifactRef: Record<string, unknown>
    AssetRef: Record<string, unknown>
    PatientSpatialReference: Record<string, unknown>
    SpatialReference: Record<string, unknown>
    RegularGrid: Record<string, unknown>
    VolumeArrayDescriptor: Record<string, unknown>
    GeometryProbeRequest: Record<string, unknown>
    GeometryProbeResponse: Record<string, unknown>
    DicomDecodePairRequest: Record<string, unknown>
    DicomPairingProbeResult: Record<string, unknown>
    CtDecodedSummary: Record<string, unknown>
    SegmentDecodedSummary: Record<string, unknown>
    SegmentOverlapEntry: Record<string, unknown>
    HuSample: Record<string, unknown>
    SourceFrameMapping: Record<string, unknown>
    SurfaceBoundsLPS: Record<string, unknown>
    SurfaceCropGeometry: Record<string, unknown>
    SurfaceMeshFiles: Record<string, unknown>
    SurfaceReconstructionRequest: Record<string, unknown>
    SurfaceReconstructionResult: Record<string, unknown>
    MaskChunkIndexEntry: Record<string, unknown>
    MaskCheckpointManifest: Record<string, unknown>
    StorageBenchmarkReport: Record<string, unknown>
    ProjectRecord: Record<string, unknown>
    ArtifactRecord: Record<string, unknown>
    RevisionRecord: Record<string, unknown>
    VolumePayload: Record<string, unknown>
    Provenance: Record<string, unknown>
    OperationReceipt: Record<string, unknown>
    WorkspaceEvent: Record<string, unknown>
    WorkspaceInfo: Record<string, unknown>
    StoreGcReport: Record<string, unknown>
    StoreVerifyReport: Record<string, unknown>
    ServiceDiscoveryRecord: Record<string, unknown>
    AuthPrincipal: Record<string, unknown>
    HostLease: Record<string, unknown>
    ServiceRecoverySummary: Record<string, unknown>
    OperationMode: Record<string, unknown>
    OperationEffect: Record<string, unknown>
    OperationDescriptor: Record<string, unknown>
    OperationSummary: Record<string, unknown>
    OperationExecuteRequest: Record<string, unknown>
    SyncOperationResponse: Record<string, unknown>
    AsyncOperationResponse: Record<string, unknown>
    JobProgress: Record<string, unknown>
    JobRecord: Record<string, unknown>
    SseEventEnvelope: Record<string, unknown>
    SseResyncSnapshot: Record<string, unknown>
    ProbeSyncReadInput: Record<string, unknown>
    ProbeSyncReadOutput: Record<string, unknown>
    ProbeAsyncComputeInput: Record<string, unknown>
    ProbeAsyncComputeOutput: Record<string, unknown>
    WorkerProgressMessage: Record<string, unknown>
    WorkerProbeComputeData: Record<string, unknown>
    WorkerProbeComputeResponse: Record<string, unknown>
    ProjectCreateInput: Record<string, unknown>
    ProjectCreateOutput: Record<string, unknown>
    ProjectSummary: Record<string, unknown>
    ProjectListInput: Record<string, unknown>
    ProjectListOutput: Record<string, unknown>
    ProjectCatalogEntry: Record<string, unknown>
    ProjectInspectInput: Record<string, unknown>
    ProjectInspectOutput: Record<string, unknown>
    WorkspaceInspectInput: Record<string, unknown>
    WorkspaceInspectOutput: Record<string, unknown>
    ArtifactListData: Record<string, unknown>
    ArtifactListResponse: Record<string, unknown>
    ArtifactRevisionDetailData: Record<string, unknown>
    ArtifactRevisionDetailResponse: Record<string, unknown>
    UploadStagedFile: Record<string, unknown>
    UploadSession: Record<string, unknown>
    UploadSessionCreateRequest: Record<string, unknown>
    UploadSessionResponse: Record<string, unknown>
    UploadFileResponse: Record<string, unknown>
    StudyImportSource: Record<string, unknown>
    StudyImportInput: Record<string, unknown>
    StudyImportOutput: Record<string, unknown>
    StudyPayload: Record<string, unknown>
    CtSliceRescaleEntry: Record<string, unknown>
    CtVolumePayload: Record<string, unknown>
    DicomDecodeCtRequest: Record<string, unknown>
    WorkerDicomDecodeCtData: Record<string, unknown>
    WorkerDicomDecodeCtRequest: Record<string, unknown>
    WorkerDicomDecodeCtResponse: Record<string, unknown>
    DicomCodedEntry: Record<string, unknown>
    SegmentationSourceMetadata: Record<string, unknown>
    SegmentationSegmentRecord: Record<string, unknown>
    SegmentationOverlapEntry: Record<string, unknown>
    SegmentationPayload: Record<string, unknown>
    SegmentationImportSource: Record<string, unknown>
    SegmentationImportInput: Record<string, unknown>
    SegmentationImportOutput: Record<string, unknown>
    SegmentationInspectInput: Record<string, unknown>
    SegmentationInspectOutput: Record<string, unknown>
    SegmentationReadMaskInput: Record<string, unknown>
    SegmentationReadMaskOutput: Record<string, unknown>
    WorkerSegImportPayload: Record<string, unknown>
    WorkerSegImportData: Record<string, unknown>
    WorkerSegImportRequest: Record<string, unknown>
    WorkerSegImportResponse: Record<string, unknown>
    WorkerSegReadMaskPayload: Record<string, unknown>
    WorkerSegReadMaskData: Record<string, unknown>
    WorkerSegReadMaskRequest: Record<string, unknown>
    WorkerSegReadMaskResponse: Record<string, unknown>
    NiftiImportSource: Record<string, unknown>
    NiftiHeaderCalibration: Record<string, unknown>
    NiftiInspectHeaderInput: Record<string, unknown>
    NiftiInspectHeaderOutput: Record<string, unknown>
    NiftiVolumePayload: Record<string, unknown>
    NiftiImportVolumeInput: Record<string, unknown>
    NiftiImportVolumeOutput: Record<string, unknown>
    NiftiSegmentationPayload: Record<string, unknown>
    NiftiImportMaskInput: Record<string, unknown>
    NiftiImportMaskOutput: Record<string, unknown>
    WorkerNiftiInspectHeaderRequest: Record<string, unknown>
    WorkerNiftiInspectHeaderResponse: Record<string, unknown>
    WorkerNiftiDecodeVolumeData: Record<string, unknown>
    WorkerNiftiDecodeVolumeRequest: Record<string, unknown>
    WorkerNiftiDecodeVolumeResponse: Record<string, unknown>
    WorkerNiftiDecodeMaskSetData: Record<string, unknown>
    WorkerNiftiDecodeMaskSetRequest: Record<string, unknown>
    WorkerNiftiDecodeMaskSetResponse: Record<string, unknown>
    DraftRecord: Record<string, unknown>
    StrokeObservationMapping: Record<string, unknown>
    ClientPatchInput: Record<string, unknown>
    SegmentationPatchRecord: Record<string, unknown>
    DraftCreateInput: Record<string, unknown>
    DraftCreateOutput: Record<string, unknown>
    DraftInspectInput: Record<string, unknown>
    DraftInspectOutput: Record<string, unknown>
    DraftListInput: Record<string, unknown>
    DraftListOutput: Record<string, unknown>
    EditStrokeInput: Record<string, unknown>
    ApplyStrokeOutput: Record<string, unknown>
    WorkerAnnotationApplyStrokePayload: Record<string, unknown>
    WorkerAnnotationApplyStrokeData: Record<string, unknown>
    WorkerAnnotationApplyStrokeRequest: Record<string, unknown>
    WorkerAnnotationApplyStrokeResponse: Record<string, unknown>
    SliceObservation: Record<string, unknown>
    ObservationViewState: Record<string, unknown>
    ObservationBudgetExceededDetails: Record<string, unknown>
    Screenshot3DPointPromotionInput: Record<string, unknown>
    ImageOverviewInput: Record<string, unknown>
    ImageOverviewOutput: Record<string, unknown>
    ImageMontageInput: Record<string, unknown>
    ImageMontageOutput: Record<string, unknown>
    MontageTile: Record<string, unknown>
    ImageSliceInput: Record<string, unknown>
    ImageSliceOutput: Record<string, unknown>
    ImageCropInput: Record<string, unknown>
    ImageCropOutput: Record<string, unknown>
    ImageSampleInput: Record<string, unknown>
    ImageSampleOutput: Record<string, unknown>
    SegmentationOverlayInput: Record<string, unknown>
    SegmentationOverlayOutput: Record<string, unknown>
    ViewerSnapshotInput: Record<string, unknown>
    ViewerSnapshotOutput: Record<string, unknown>
    LiveViewportSnapshot: Record<string, unknown>
    ViewShareGrant: Record<string, unknown>
    LiveViewSessionRecord: Record<string, unknown>
    ViewSessionRegisterRequest: Record<string, unknown>
    ViewSessionHeartbeatRequest: Record<string, unknown>
    ViewSessionDisconnectRequest: Record<string, unknown>
    ViewSessionShareRequest: Record<string, unknown>
    ViewSessionRevokeRequest: Record<string, unknown>
    ViewSessionResponse: Record<string, unknown>
    ViewShareGrantResponse: Record<string, unknown>
    WorkerImageOverviewRequest: Record<string, unknown>
    WorkerImageOverviewResponse: Record<string, unknown>
    WorkerImageMontageRequest: Record<string, unknown>
    WorkerImageMontageResponse: Record<string, unknown>
    WorkerImageSliceRequest: Record<string, unknown>
    WorkerImageSliceResponse: Record<string, unknown>
    WorkerImageCropRequest: Record<string, unknown>
    WorkerImageCropResponse: Record<string, unknown>
    WorkerImageSampleRequest: Record<string, unknown>
    WorkerImageSampleResponse: Record<string, unknown>
    WorkerSegmentationOverlayRequest: Record<string, unknown>
    WorkerSegmentationOverlayResponse: Record<string, unknown>
    CheckpointPolicyConfig: Record<string, unknown>
    DraftCheckpointDiagnostic: Record<string, unknown>
    DraftCheckpointStatus: Record<string, unknown>
    DraftHistoryStateSummary: Record<string, unknown>
    DraftUndoInput: Record<string, unknown>
    DraftUndoOutput: Record<string, unknown>
    DraftRedoInput: Record<string, unknown>
    DraftRedoOutput: Record<string, unknown>
    HistoryDiffInput: Record<string, unknown>
    HistoryDiffSegmentEntry: Record<string, unknown>
    HistoryDiffOutput: Record<string, unknown>
    HistoryRestoreInput: Record<string, unknown>
    HistoryRestoreOutput: Record<string, unknown>
    CheckpointCompactInput: Record<string, unknown>
    CheckpointCompactOutput: Record<string, unknown>
    WorkerHistoryApplyPatchRequest: Record<string, unknown>
    WorkerHistoryApplyPatchResponse: Record<string, unknown>
    WorkerHistoryDiffRequest: Record<string, unknown>
    WorkerHistoryDiffResponse: Record<string, unknown>
    WorkerHistoryCompactRequest: Record<string, unknown>
    WorkerHistoryCompactResponse: Record<string, unknown>
    PartitionPolicy: Record<string, unknown>
    DisplayLayerState: Record<string, unknown>
    ObjectFailureDiagnostic: Record<string, unknown>
    SegmentPatchEntry: Record<string, unknown>
    VectorContourAnnotationPayload: Record<string, unknown>
    ApplyContourInput: Record<string, unknown>
    ApplyContourOutput: Record<string, unknown>
    LocalBinaryPatchSpec: Record<string, unknown>
    ApplyPatchInput: Record<string, unknown>
    ApplyPatchOutput: Record<string, unknown>
    UpdateSegmentSemanticsInput: Record<string, unknown>
    UpdateSegmentSemanticsOutput: Record<string, unknown>
    WorkerAnnotationApplyContourPayload: Record<string, unknown>
    WorkerAnnotationApplyContourData: Record<string, unknown>
    WorkerAnnotationApplyContourRequest: Record<string, unknown>
    WorkerAnnotationApplyContourResponse: Record<string, unknown>
    WorkerSegmentationApplyPatchPayload: Record<string, unknown>
    WorkerSegmentationApplyPatchData: Record<string, unknown>
    WorkerSegmentationApplyPatchRequest: Record<string, unknown>
    WorkerSegmentationApplyPatchResponse: Record<string, unknown>
    SpatialVolumeInput: Record<string, unknown>
    SpatialVolumeSegmentResult: Record<string, unknown>
    MeasurementPayload: Record<string, unknown>
    SpatialVolumeOutput: Record<string, unknown>
    WorkerSpatialVolumeSegmentInput: Record<string, unknown>
    WorkerSpatialVolumePayload: Record<string, unknown>
    WorkerSpatialVolumeData: Record<string, unknown>
    WorkerSpatialVolumeRequest: Record<string, unknown>
    WorkerSpatialVolumeResponse: Record<string, unknown>
    MeshRole: Record<string, unknown>
    MeshBoundsLPSTuple: Record<string, unknown>
    MeshParameters: Record<string, unknown>
    SpatialReconstructInput: Record<string, unknown>
    MeshPayload: Record<string, unknown>
    SpatialReconstructOutput: Record<string, unknown>
    SpatialInspectMeshInput: Record<string, unknown>
    SpatialInspectMeshOutput: Record<string, unknown>
    WorkerSpatialReconstructPayload: Record<string, unknown>
    WorkerSpatialReconstructData: Record<string, unknown>
    WorkerSpatialReconstructRequest: Record<string, unknown>
    WorkerSpatialReconstructResponse: Record<string, unknown>
    WorkerPoolName: Record<string, unknown>
    WorkerThreadBudget: Record<string, unknown>
    WorkerResourceLimits: Record<string, unknown>
    SchedulerResourceBudget: Record<string, unknown>
    WorkerSchedulerTelemetry: Record<string, unknown>
    ValidationCheckKind: Record<string, unknown>
    ValidationCheckItem: Record<string, unknown>
    ValidationReport: Record<string, unknown>
    ReviewStatus: Record<string, unknown>
    ReviewMode: Record<string, unknown>
    ReviewPolicy: Record<string, unknown>
    ApprovedHeadRecord: Record<string, unknown>
    ReviewApprovalHistoryEntry: Record<string, unknown>
    ReviewEventRecord: Record<string, unknown>
    ReviewSliceDiffEntry: Record<string, unknown>
    ReviewSegmentDiffEntry: Record<string, unknown>
    ReviewDiffSummary: Record<string, unknown>
    ReviewRequestRecord: Record<string, unknown>
    ReviewValidateCandidateInput: Record<string, unknown>
    ReviewValidateCandidateOutput: Record<string, unknown>
    DraftSubmitReviewInput: Record<string, unknown>
    DraftSubmitReviewOutput: Record<string, unknown>
    ReviewInspectInput: Record<string, unknown>
    ReviewInspectOutput: Record<string, unknown>
    ReviewListInput: Record<string, unknown>
    ReviewListOutput: Record<string, unknown>
    ReviewApproveInput: Record<string, unknown>
    ReviewApproveOutput: Record<string, unknown>
    ReviewRejectInput: Record<string, unknown>
    ReviewRejectOutput: Record<string, unknown>
    ReviewAdoptToDraftInput: Record<string, unknown>
    ReviewAdoptToDraftOutput: Record<string, unknown>
    ReviewGetApprovedHeadInput: Record<string, unknown>
    ReviewGetApprovedHeadOutput: Record<string, unknown>
    ReviewSetPolicyInput: Record<string, unknown>
    ReviewSetPolicyOutput: Record<string, unknown>
    BooleanOperationKind: Record<string, unknown>
    BooleanOutputMode: Record<string, unknown>
    ConnectivityRule: Record<string, unknown>
    SegmentationOperandRef: Record<string, unknown>
    SegmentationOperandSummary: Record<string, unknown>
    BooleanGridDiff: Record<string, unknown>
    SegmentationBooleanInput: Record<string, unknown>
    SegmentationBooleanOutput: Record<string, unknown>
    ConnectedComponentRecord: Record<string, unknown>
    ComponentsMeasurementPayload: Record<string, unknown>
    SegmentationComponentsInput: Record<string, unknown>
    SegmentationComponentsOutput: Record<string, unknown>
    WorkerSegmentationBooleanPayload: Record<string, unknown>
    WorkerSegmentationBooleanData: Record<string, unknown>
    WorkerSegmentationBooleanRequest: Record<string, unknown>
    WorkerSegmentationBooleanResponse: Record<string, unknown>
    WorkerSegmentationComponentsPayload: Record<string, unknown>
    WorkerSegmentationComponentsData: Record<string, unknown>
    WorkerSegmentationComponentsRequest: Record<string, unknown>
    WorkerSegmentationComponentsResponse: Record<string, unknown>
    TransformDirection: Record<string, unknown>
    ResampleInterpolation: Record<string, unknown>
    SpatialAffineTransformStep: Record<string, unknown>
    SpatialExplicitTransformSpec: Record<string, unknown>
    SpatialCompareGridsInput: Record<string, unknown>
    SpatialCompareGridsOutput: Record<string, unknown>
    SpatialTransformPointInput: Record<string, unknown>
    SpatialTransformPointOutput: Record<string, unknown>
    SpatialResampleInput: Record<string, unknown>
    SpatialResampleOutput: Record<string, unknown>
    WorkerSpatialTransformPointPayload: Record<string, unknown>
    WorkerSpatialTransformPointData: Record<string, unknown>
    WorkerSpatialTransformPointRequest: Record<string, unknown>
    WorkerSpatialTransformPointResponse: Record<string, unknown>
    WorkerSpatialResamplePayload: Record<string, unknown>
    WorkerSpatialResampleData: Record<string, unknown>
    WorkerSpatialResampleRequest: Record<string, unknown>
    WorkerSpatialResampleResponse: Record<string, unknown>
    PlaneOnPlaneSide: Record<string, unknown>
    SplitByPlaneOutputMode: Record<string, unknown>
    PlaneSplitSemantics: Record<string, unknown>
    SplitPlaneDefinition: Record<string, unknown>
    SplitHalfOutputRef: Record<string, unknown>
    SplitHalfSummary: Record<string, unknown>
    SplitConservationReport: Record<string, unknown>
    SplitByPlaneMeasurementPayload: Record<string, unknown>
    SpatialSplitByPlaneInput: Record<string, unknown>
    SpatialSplitByPlaneOutput: Record<string, unknown>
    WorkerSpatialSplitByPlanePayload: Record<string, unknown>
    WorkerSpatialSplitByPlaneData: Record<string, unknown>
    WorkerSpatialSplitByPlaneRequest: Record<string, unknown>
    WorkerSpatialSplitByPlaneResponse: Record<string, unknown>
    DistanceDefinition: Record<string, unknown>
    SurfaceDistanceApproximationMode: Record<string, unknown>
    AnnotationCreatePointInput: Record<string, unknown>
    PointLandmarkAnnotationPayload: Record<string, unknown>
    AnnotationCreatePointOutput: Record<string, unknown>
    DistancePointOperand: Record<string, unknown>
    SpatialDistanceInput: Record<string, unknown>
    DistanceStaleSource: Record<string, unknown>
    DistanceDiagnostic: Record<string, unknown>
    DistanceEndpointRecord: Record<string, unknown>
    DistanceSimplificationSummary: Record<string, unknown>
    DistanceSourceProvenance: Record<string, unknown>
    DistanceMeasurementPayload: Record<string, unknown>
    SpatialDistanceOutput: Record<string, unknown>
    SpatialInspectDistanceInput: Record<string, unknown>
    SpatialInspectDistanceOutput: Record<string, unknown>
    WorkerSpatialDistancePointPayload: Record<string, unknown>
    WorkerSpatialDistancePointData: Record<string, unknown>
    WorkerSpatialDistancePointRequest: Record<string, unknown>
    WorkerSpatialDistancePointResponse: Record<string, unknown>
    WorkerSpatialDistanceSurfacePayload: Record<string, unknown>
    WorkerSpatialDistanceSurfaceData: Record<string, unknown>
    WorkerSpatialDistanceSurfaceRequest: Record<string, unknown>
    WorkerSpatialDistanceSurfaceResponse: Record<string, unknown>
    CommentIntent: Record<string, unknown>
    CommentDispatchIntent: Record<string, unknown>
    CommentStatus: Record<string, unknown>
    CommentGrantStatus: Record<string, unknown>
    CommentDeliveryStatus: Record<string, unknown>
    CommentDeliveryReassignOutcome: Record<string, unknown>
    CommentEvidenceRef: Record<string, unknown>
    CommentObservationRef: Record<string, unknown>
    SpatialAnchorInput: Record<string, unknown>
    SpatialAnchor: Record<string, unknown>
    CommentRoiPolygonConstraint: Record<string, unknown>
    CommentEditRoiInput: Record<string, unknown>
    CommentSideEffectSummary: Record<string, unknown>
    CommentGrantRecord: Record<string, unknown>
    CommentDeliveryRecord: Record<string, unknown>
    CommentDeliveryProgress: Record<string, unknown>
    CommentReplyRecord: Record<string, unknown>
    SpatialCommentRecord: Record<string, unknown>
    CommentTargetBaselineStatus: Record<string, unknown>
    CommentCreateInput: Record<string, unknown>
    CommentCreateOutput: Record<string, unknown>
    CommentSendInput: Record<string, unknown>
    CommentSendOutput: Record<string, unknown>
    CommentInspectInput: Record<string, unknown>
    CommentInspectOutput: Record<string, unknown>
    CommentListInput: Record<string, unknown>
    CommentListItem: Record<string, unknown>
    CommentListOutput: Record<string, unknown>
    CommentRelocateInput: Record<string, unknown>
    CommentRelocateViewProjection: Record<string, unknown>
    CommentRelocateOutput: Record<string, unknown>
    CommentReplyInput: Record<string, unknown>
    CommentReplyOutput: Record<string, unknown>
    CommentResolveInput: Record<string, unknown>
    CommentResolveOutput: Record<string, unknown>
    CommentClaimDeliveryInput: Record<string, unknown>
    CommentClaimDeliveryOutput: Record<string, unknown>
    CommentReassignDeliveryInput: Record<string, unknown>
    CommentReassignDeliveryOutput: Record<string, unknown>
    CommentInspectDeliveryInput: Record<string, unknown>
    CommentInspectDeliveryOutput: Record<string, unknown>
    CommentDeliveryListItem: Record<string, unknown>
    CommentListDeliveriesInput: Record<string, unknown>
    CommentListDeliveriesOutput: Record<string, unknown>
    CommentCancelDeliveryInput: Record<string, unknown>
    CommentCancelDeliveryOutput: Record<string, unknown>
    AlgorithmResultType: Record<string, unknown>
    AlgorithmMaskFormat: Record<string, unknown>
    DeclaredAlgorithmMetadata: Record<string, unknown>
    DeclaredAlgorithmInputs: Record<string, unknown>
    CallerDeclaredAlgorithmProvenance: Record<string, unknown>
    CoreMeasuredAlgorithmProvenance: Record<string, unknown>
    ExternalAlgorithmProvenance: Record<string, unknown>
    AlgorithmReadRoiInput: Record<string, unknown>
    AlgorithmReadRoiInputOutput: Record<string, unknown>
    AlgorithmSubmitUploadRef: Record<string, unknown>
    AlgorithmSubmitMaskPayload: Record<string, unknown>
    AlgorithmSubmitMeasurementPayload: Record<string, unknown>
    AlgorithmSubmitResultInput: Record<string, unknown>
    AlgorithmMaskDeltaSummary: Record<string, unknown>
    AlgorithmMeasurementPayload: Record<string, unknown>
    AlgorithmSubmitResultOutput: Record<string, unknown>
    AlgorithmInspectResultInput: Record<string, unknown>
    AlgorithmInspectResultOutput: Record<string, unknown>
    WorkerAlgorithmReadRoiPayload: Record<string, unknown>
    WorkerAlgorithmReadRoiData: Record<string, unknown>
    WorkerAlgorithmReadRoiRequest: Record<string, unknown>
    WorkerAlgorithmReadRoiResponse: Record<string, unknown>
    WorkerAlgorithmApplyMaskPayload: Record<string, unknown>
    WorkerAlgorithmApplyMaskData: Record<string, unknown>
    WorkerAlgorithmApplyMaskRequest: Record<string, unknown>
    WorkerAlgorithmApplyMaskResponse: Record<string, unknown>
    ExportFormat: Record<string, unknown>
    ExportApprovalStatus: Record<string, unknown>
    ExportFileEntry: Record<string, unknown>
    ExportNiftiInput: Record<string, unknown>
    NiftiLabelManifest: Record<string, unknown>
    ExportNiftiOutput: Record<string, unknown>
    ExportSegInput: Record<string, unknown>
    DicomSegExportManifest: Record<string, unknown>
    ExportSegOutput: Record<string, unknown>
    ExportMeshInput: Record<string, unknown>
    FormalSurfaceSimplificationMetrics: Record<string, unknown>
    FormalSurfaceExportManifest: Record<string, unknown>
    ExportMeshOutput: Record<string, unknown>
    ExportBundleRecord: Record<string, unknown>
    ExportInspectInput: Record<string, unknown>
    ExportInspectOutput: Record<string, unknown>
    WorkerExportNiftiPayload: Record<string, unknown>
    WorkerExportNiftiData: Record<string, unknown>
    WorkerExportNiftiRequest: Record<string, unknown>
    WorkerExportNiftiResponse: Record<string, unknown>
    WorkerExportSegPayload: Record<string, unknown>
    WorkerExportSegData: Record<string, unknown>
    WorkerExportSegRequest: Record<string, unknown>
    WorkerExportSegResponse: Record<string, unknown>
    WorkerExportMeshPayload: Record<string, unknown>
    WorkerExportMeshData: Record<string, unknown>
    WorkerExportMeshRequest: Record<string, unknown>
    WorkerExportMeshResponse: Record<string, unknown>
    SceneLayoutMode: Record<string, unknown>
    ScenePlane: Record<string, unknown>
    SceneCamera3D: Record<string, unknown>
    SceneSegmentAppearance: Record<string, unknown>
    SceneViewportState: Record<string, unknown>
    ScenePinnedDigests: Record<string, unknown>
    ScenePayload: Record<string, unknown>
    SceneSaveInput: Record<string, unknown>
    SceneSaveOutput: Record<string, unknown>
    SceneInspectInput: Record<string, unknown>
    SceneInspectOutput: Record<string, unknown>
    SceneListInput: Record<string, unknown>
    SceneListItem: Record<string, unknown>
    SceneListOutput: Record<string, unknown>
    ResearchRunStatus: Record<string, unknown>
    ResearchRunBudget: Record<string, unknown>
    ResearchRunBudgetUsage: Record<string, unknown>
    ResearchRunInputRevision: Record<string, unknown>
    ResearchRunObservationRef: Record<string, unknown>
    ResearchRunToolAuthorization: Record<string, unknown>
    ResearchRunReviewSummary: Record<string, unknown>
    ResearchRunLinkedJob: Record<string, unknown>
    ResearchRunPreservedOutputs: Record<string, unknown>
    ResearchRunRecord: Record<string, unknown>
    ResearchRunEventRecord: Record<string, unknown>
    ResearchRunSnapshotData: Record<string, unknown>
    RunSseEventEnvelope: Record<string, unknown>
    RunSseResyncSnapshot: Record<string, unknown>
    RunCreateInput: Record<string, unknown>
    RunCreateOutput: Record<string, unknown>
    RunRecordStepInput: Record<string, unknown>
    RunRecordStepOutput: Record<string, unknown>
    RunCompleteInput: Record<string, unknown>
    RunCompleteOutput: Record<string, unknown>
    RunCancelInput: Record<string, unknown>
    RunCancelOutput: Record<string, unknown>
    RunInspectInput: Record<string, unknown>
    RunInspectOutput: Record<string, unknown>
    RunListInput: Record<string, unknown>
    RunListOutput: Record<string, unknown>
    RunListEventsInput: Record<string, unknown>
    RunListEventsOutput: Record<string, unknown>
    ResearchRunSequenceRange: Record<string, unknown>
    ResearchRunEvidencePinMode: Record<string, unknown>
    ResearchRunEvidenceDimensions: Record<string, unknown>
    ResearchRunEvidenceSpatialMapping: Record<string, unknown>
    ResearchRunReconstructionRecipe: Record<string, unknown>
    ResearchRunEvidenceCost: Record<string, unknown>
    ResearchRunEvidenceAnomaly: Record<string, unknown>
    ResearchRunPinnedAsset: Record<string, unknown>
    ResearchRunObservationEvidence: Record<string, unknown>
    ResearchRunObservationLedger: Record<string, unknown>
    ResearchRunArchivedOutputArtifact: Record<string, unknown>
    ResearchRunVerdictSnapshot: Record<string, unknown>
    ResearchRunArchiveStepRecord: Record<string, unknown>
    ResearchRunArchiveCostSummary: Record<string, unknown>
    ResearchRunManifestPayload: Record<string, unknown>
    RunArchiveInput: Record<string, unknown>
    RunArchiveOutput: Record<string, unknown>
    ReplayMissingEvidenceReason: Record<string, unknown>
    ResearchRunReplayEvidenceItem: Record<string, unknown>
    ResearchRunReplayArtifactItem: Record<string, unknown>
    ResearchRunReplaySideEffects: Record<string, unknown>
    RunReplayInput: Record<string, unknown>
    RunReplayOutput: Record<string, unknown>
    RecomputeComparisonStatus: Record<string, unknown>
    ResearchRunRecomputeMetricDiff: Record<string, unknown>
    ResearchRunRecomputeStepComparison: Record<string, unknown>
    RunRecomputeInput: Record<string, unknown>
    RunRecomputeOutput: Record<string, unknown>
    ProjectPackageManifest: Record<string, unknown>
    ProjectExportInput: Record<string, unknown>
    ProjectExportOutput: Record<string, unknown>
    ProjectExportBundleRecord: Record<string, unknown>
    ProjectInspectExportInput: Record<string, unknown>
    ProjectInspectExportOutput: Record<string, unknown>
    ProjectBundleVerifyReport: Record<string, unknown>
    ProjectImportInput: Record<string, unknown>
    ProjectImportOutput: Record<string, unknown>
    ProjectImportProvenanceRecord: Record<string, unknown>
    ProjectInspectImportProvenanceInput: Record<string, unknown>
    ProjectInspectImportProvenanceOutput: Record<string, unknown>
    ExecAuthorizationStatus: Record<string, unknown>
    ExecDecision: Record<string, unknown>
    ExecWriteIntent: Record<string, unknown>
    ExecExpectedOutputKind: Record<string, unknown>
    ExecExecutorAvailability: Record<string, unknown>
    ExecExecutionOutcome: Record<string, unknown>
    ExecEnvironmentLock: Record<string, unknown>
    ExecPinnedInputRevisionInput: Record<string, unknown>
    ExecPinnedInputRevision: Record<string, unknown>
    ExecInputScopeInput: Record<string, unknown>
    ExecInputScope: Record<string, unknown>
    ExecResourceBudget: Record<string, unknown>
    ExecExpectedOutputs: Record<string, unknown>
    ExecExecutorStatus: Record<string, unknown>
    ExecExecutionReceipt: Record<string, unknown>
    ExecAuthorizationCard: Record<string, unknown>
    ExecRequestAuthorizationInput: Record<string, unknown>
    ExecRequestAuthorizationOutput: Record<string, unknown>
    ExecDecideAuthorizationInput: Record<string, unknown>
    ExecDecideAuthorizationOutput: Record<string, unknown>
    ExecInspectAuthorizationInput: Record<string, unknown>
    ExecInspectAuthorizationOutput: Record<string, unknown>
    ExecListAuthorizationsInput: Record<string, unknown>
    ExecListAuthorizationsOutput: Record<string, unknown>
    ExecRunInput: Record<string, unknown>
    ExecRunOutput: Record<string, unknown>
    ExecGetAvailabilityInput: Record<string, unknown>
    ExecGetAvailabilityOutput: Record<string, unknown>
    ExecCancelInput: Record<string, unknown>
    ExecCancelOutput: Record<string, unknown>
    WorkspaceBackupManifest: Record<string, unknown>
    WorkspaceBackupVerifyReport: Record<string, unknown>
    WorkspaceBackupInput: Record<string, unknown>
    WorkspaceBackupOutput: Record<string, unknown>
    WorkspaceBackupRecord: Record<string, unknown>
    WorkspaceInspectBackupInput: Record<string, unknown>
    WorkspaceInspectBackupOutput: Record<string, unknown>
    WorkspaceRestoreInput: Record<string, unknown>
    WorkspaceRestoreOutput: Record<string, unknown>
    ObservationBundleBudget: Record<string, unknown>
    ObservationBundleItemInput: Record<string, unknown>
    ObservationBundleInput: Record<string, unknown>
    ObservationBundleItemResult: Record<string, unknown>
    ObservationBundleMissingItem: Record<string, unknown>
    ObservationBundleFillInSpec: Record<string, unknown>
    ObservationBundleMetrics: Record<string, unknown>
    VerificationEvidenceBundle: Record<string, unknown>
    ObservationBundleOutput: Record<string, unknown>
    CasePackageSourceKind: Record<string, unknown>
    CasePackageCacheStatus: Record<string, unknown>
    CaseSeriesKey: Record<string, unknown>
    CaseSeriesStepStatus: Record<string, unknown>
    CasePackageError: Record<string, unknown>
    CaseSeriesProgress: Record<string, unknown>
    CasePackageProgress: Record<string, unknown>
    CasePackageCounts: Record<string, unknown>
    CasePackageReferenceMetric: Record<string, unknown>
    CasePackageInitialDisplayScene: Record<string, unknown>
    CasePackageSummary: Record<string, unknown>
    CasePackageDetail: Record<string, unknown>
    CasePackageActionKind: Record<string, unknown>
    CasePackagePrepareRequest: Record<string, unknown>
    CasePackageRetryRequest: Record<string, unknown>
    CasePackageListData: Record<string, unknown>
    CasePackageListResponse: Record<string, unknown>
    CasePackageDetailResponse: Record<string, unknown>
    CasePackageActionData: Record<string, unknown>
    CasePackageActionResponse: Record<string, unknown>
    ProjectCaseSetupStatus: Record<string, unknown>
    ProjectCaseOriginError: Record<string, unknown>
    ProjectCaseOrigin: Record<string, unknown>
    CasePackageInstantiateRequest: Record<string, unknown>
    CasePackageInstantiateData: Record<string, unknown>
    CasePackageInstantiateResponse: Record<string, unknown>
    ResumeDraftStatus: Record<string, unknown>
    WorkspaceResumeRecord: Record<string, unknown>
    WorkspaceResumeRecordPutRequest: Record<string, unknown>
    WorkspaceResumeRecordListData: Record<string, unknown>
    WorkspaceResumeRecordListResponse: Record<string, unknown>
    WorkspaceResumeRecordPutResponse: Record<string, unknown>
    AlgorithmPredictionStatus: Record<string, unknown>
    CoreMeasuredSegmentSummary: Record<string, unknown>
    AlgorithmSubmitSegmentEntry: Record<string, unknown>
    AlgorithmSubmitMaskSetPayload: Record<string, unknown>
    WorkerAlgorithmApplyMaskSetSegmentInput: Record<string, unknown>
    WorkerAlgorithmApplyMaskSetPayload: Record<string, unknown>
    WorkerAlgorithmApplyMaskSetData: Record<string, unknown>
    WorkerAlgorithmApplyMaskSetRequest: Record<string, unknown>
    WorkerAlgorithmApplyMaskSetResponse: Record<string, unknown>
    AiProviderBackendId: Record<string, unknown>
    AiComputeDevice: Record<string, unknown>
    AiSegmentationResultMode: Record<string, unknown>
    AiPromptItem: Record<string, unknown>
    AiModelPreset: Record<string, unknown>
    AiModelPresetPatch: Record<string, unknown>
    AiModelConfig: Record<string, unknown>
    AiDatasetWeightCheck: Record<string, unknown>
    AiModelCatalogEntry: Record<string, unknown>
    AiBackendOption: Record<string, unknown>
    AiProviderDescriptor: Record<string, unknown>
    AiRuntimeSummary: Record<string, unknown>
    AiListModelsInput: Record<string, unknown>
    AiListModelsOutput: Record<string, unknown>
    AiConfigureModelsInput: Record<string, unknown>
    AiConfigureModelsOutput: Record<string, unknown>
    AiPrepareWeightsInput: Record<string, unknown>
    AiPrepareWeightsOutput: Record<string, unknown>
    AiRunSegmentationInput: Record<string, unknown>
    AiRunSegmentationOutput: Record<string, unknown>
    DicomSourceSegmentationType: Record<string, unknown>
    MorphologyOperationKind: Record<string, unknown>
    FillHolesMode: Record<string, unknown>
    SegmentationMorphologyInput: Record<string, unknown>
    SegmentationMorphologyOutput: Record<string, unknown>
    FilterIslandsMode: Record<string, unknown>
    FilterIslandsConnectivity: Record<string, unknown>
    SegmentationFilterIslandsInput: Record<string, unknown>
    SegmentationFilterIslandsOutput: Record<string, unknown>
    InterpolateAxis: Record<string, unknown>
    SegmentationInterpolateInput: Record<string, unknown>
    SegmentationInterpolateOutput: Record<string, unknown>
    RegionGrowMethod: Record<string, unknown>
    RegionGrowCombineMode: Record<string, unknown>
    SegmentationRegionGrowInput: Record<string, unknown>
    SegmentationRegionGrowOutput: Record<string, unknown>
    RegistrationTransformType: Record<string, unknown>
    RegistrationPayload: Record<string, unknown>
    SpatialRegisterInput: Record<string, unknown>
    SpatialRegisterOutput: Record<string, unknown>
    RegistrationHandedness: Record<string, unknown>
    RegistrationSourceMethod: Record<string, unknown>
    SpatialImportFlirtRegistrationInput: Record<string, unknown>
    SpatialImportFlirtRegistrationOutput: Record<string, unknown>
    ExportVolumeNiftiInput: Record<string, unknown>
    ExportVolumeNiftiOutput: Record<string, unknown>
    VolumeNiftiExportManifest: Record<string, unknown>
    WorkerExportVolumeNiftiPayload: Record<string, unknown>
    WorkerExportVolumeNiftiData: Record<string, unknown>
    WorkerExportVolumeNiftiRequest: Record<string, unknown>
    WorkerExportVolumeNiftiResponse: Record<string, unknown>
    VascularTerritorySegmentMetric: Record<string, unknown>
    VascularCenterlineResult: Record<string, unknown>
    VascularTerritoryMeasurementPayload: Record<string, unknown>
    VascularTerritoryInput: Record<string, unknown>
    VascularTerritoryOutput: Record<string, unknown>
  }
}

export function exportContractJsonSchemas(): ContractJsonSchemas {
  return {
    schemaVersion: SCHEMA_VERSION,
    schemas: {
      HealthResponse: z.toJSONSchema(HealthResponseSchema) as Record<
        string,
        unknown
      >,
      HealthData: z.toJSONSchema(HealthDataSchema) as Record<string, unknown>,
      WorkerProbeRequest: z.toJSONSchema(WorkerProbeRequestSchema) as Record<
        string,
        unknown
      >,
      WorkerProbeResponse: z.toJSONSchema(WorkerProbeResponseSchema) as Record<
        string,
        unknown
      >,
      ApiError: z.toJSONSchema(ApiErrorSchema) as Record<string, unknown>,
      ApiErrorResponse: z.toJSONSchema(ApiErrorResponseSchema) as Record<
        string,
        unknown
      >,
      ArtifactRef: z.toJSONSchema(ArtifactRefSchema) as Record<string, unknown>,
      AssetRef: z.toJSONSchema(AssetRefSchema) as Record<string, unknown>,
      PatientSpatialReference: z.toJSONSchema(
        PatientSpatialReferenceSchema,
      ) as Record<string, unknown>,
      SpatialReference: z.toJSONSchema(SpatialReferenceSchema) as Record<
        string,
        unknown
      >,
      RegularGrid: z.toJSONSchema(RegularGridSchema) as Record<string, unknown>,
      VolumeArrayDescriptor: z.toJSONSchema(
        VolumeArrayDescriptorSchema,
      ) as Record<string, unknown>,
      GeometryProbeRequest: z.toJSONSchema(
        GeometryProbeRequestSchema,
      ) as Record<string, unknown>,
      GeometryProbeResponse: z.toJSONSchema(
        GeometryProbeResponseSchema,
      ) as Record<string, unknown>,
      DicomDecodePairRequest: z.toJSONSchema(
        DicomDecodePairRequestSchema,
      ) as Record<string, unknown>,
      DicomPairingProbeResult: z.toJSONSchema(
        DicomPairingProbeResultSchema,
      ) as Record<string, unknown>,
      CtDecodedSummary: z.toJSONSchema(CtDecodedSummarySchema) as Record<
        string,
        unknown
      >,
      SegmentDecodedSummary: z.toJSONSchema(
        SegmentDecodedSummarySchema,
      ) as Record<string, unknown>,
      SegmentOverlapEntry: z.toJSONSchema(SegmentOverlapEntrySchema) as Record<
        string,
        unknown
      >,
      HuSample: z.toJSONSchema(HuSampleSchema) as Record<string, unknown>,
      SourceFrameMapping: z.toJSONSchema(SourceFrameMappingSchema) as Record<
        string,
        unknown
      >,
      SurfaceBoundsLPS: z.toJSONSchema(SurfaceBoundsLPSSchema) as Record<
        string,
        unknown
      >,
      SurfaceCropGeometry: z.toJSONSchema(SurfaceCropGeometrySchema) as Record<
        string,
        unknown
      >,
      SurfaceMeshFiles: z.toJSONSchema(SurfaceMeshFilesSchema) as Record<
        string,
        unknown
      >,
      SurfaceReconstructionRequest: z.toJSONSchema(
        SurfaceReconstructionRequestSchema,
      ) as Record<string, unknown>,
      SurfaceReconstructionResult: z.toJSONSchema(
        SurfaceReconstructionResultSchema,
      ) as Record<string, unknown>,
      MaskChunkIndexEntry: z.toJSONSchema(MaskChunkIndexEntrySchema) as Record<
        string,
        unknown
      >,
      MaskCheckpointManifest: z.toJSONSchema(
        MaskCheckpointManifestSchema,
      ) as Record<string, unknown>,
      StorageBenchmarkReport: z.toJSONSchema(
        StorageBenchmarkReportSchema,
      ) as Record<string, unknown>,
      ProjectRecord: z.toJSONSchema(ProjectRecordSchema) as Record<
        string,
        unknown
      >,
      ArtifactRecord: z.toJSONSchema(ArtifactRecordSchema) as Record<
        string,
        unknown
      >,
      RevisionRecord: z.toJSONSchema(RevisionRecordSchema) as Record<
        string,
        unknown
      >,
      VolumePayload: z.toJSONSchema(VolumePayloadSchema) as Record<
        string,
        unknown
      >,
      Provenance: z.toJSONSchema(ProvenanceSchema) as Record<string, unknown>,
      OperationReceipt: z.toJSONSchema(OperationReceiptSchema) as Record<
        string,
        unknown
      >,
      WorkspaceEvent: z.toJSONSchema(WorkspaceEventSchema) as Record<
        string,
        unknown
      >,
      WorkspaceInfo: z.toJSONSchema(WorkspaceInfoSchema) as Record<
        string,
        unknown
      >,
      StoreGcReport: z.toJSONSchema(StoreGcReportSchema) as Record<
        string,
        unknown
      >,
      StoreVerifyReport: z.toJSONSchema(StoreVerifyReportSchema) as Record<
        string,
        unknown
      >,
      ServiceDiscoveryRecord: z.toJSONSchema(
        ServiceDiscoveryRecordSchema,
      ) as Record<string, unknown>,
      AuthPrincipal: z.toJSONSchema(AuthPrincipalSchema) as Record<
        string,
        unknown
      >,
      HostLease: z.toJSONSchema(HostLeaseSchema) as Record<string, unknown>,
      ServiceRecoverySummary: z.toJSONSchema(
        ServiceRecoverySummarySchema,
      ) as Record<string, unknown>,
      OperationMode: z.toJSONSchema(OperationModeSchema) as Record<
        string,
        unknown
      >,
      OperationEffect: z.toJSONSchema(OperationEffectSchema) as Record<
        string,
        unknown
      >,
      OperationDescriptor: z.toJSONSchema(OperationDescriptorSchema) as Record<
        string,
        unknown
      >,
      OperationSummary: z.toJSONSchema(OperationSummarySchema) as Record<
        string,
        unknown
      >,
      OperationExecuteRequest: z.toJSONSchema(
        OperationExecuteRequestSchema,
      ) as Record<string, unknown>,
      SyncOperationResponse: z.toJSONSchema(
        SyncOperationResponseSchema,
      ) as Record<string, unknown>,
      AsyncOperationResponse: z.toJSONSchema(
        AsyncOperationResponseSchema,
      ) as Record<string, unknown>,
      JobProgress: z.toJSONSchema(JobProgressSchema) as Record<string, unknown>,
      JobRecord: z.toJSONSchema(JobRecordSchema) as Record<string, unknown>,
      SseEventEnvelope: z.toJSONSchema(SseEventEnvelopeSchema) as Record<
        string,
        unknown
      >,
      SseResyncSnapshot: z.toJSONSchema(SseResyncSnapshotSchema) as Record<
        string,
        unknown
      >,
      ProbeSyncReadInput: z.toJSONSchema(ProbeSyncReadInputSchema) as Record<
        string,
        unknown
      >,
      ProbeSyncReadOutput: z.toJSONSchema(ProbeSyncReadOutputSchema) as Record<
        string,
        unknown
      >,
      ProbeAsyncComputeInput: z.toJSONSchema(
        ProbeAsyncComputeInputSchema,
      ) as Record<string, unknown>,
      ProbeAsyncComputeOutput: z.toJSONSchema(
        ProbeAsyncComputeOutputSchema,
      ) as Record<string, unknown>,
      WorkerProgressMessage: z.toJSONSchema(
        WorkerProgressMessageSchema,
      ) as Record<string, unknown>,
      WorkerProbeComputeData: z.toJSONSchema(
        WorkerProbeComputeDataSchema,
      ) as Record<string, unknown>,
      WorkerProbeComputeResponse: z.toJSONSchema(
        WorkerProbeComputeResponseSchema,
      ) as Record<string, unknown>,
      ProjectCreateInput: z.toJSONSchema(ProjectCreateInputSchema) as Record<
        string,
        unknown
      >,
      ProjectCreateOutput: z.toJSONSchema(ProjectCreateOutputSchema) as Record<
        string,
        unknown
      >,
      ProjectSummary: z.toJSONSchema(ProjectSummarySchema) as Record<
        string,
        unknown
      >,
      ProjectListInput: z.toJSONSchema(ProjectListInputSchema) as Record<
        string,
        unknown
      >,
      ProjectListOutput: z.toJSONSchema(ProjectListOutputSchema) as Record<
        string,
        unknown
      >,
      ProjectCatalogEntry: z.toJSONSchema(ProjectCatalogEntrySchema) as Record<
        string,
        unknown
      >,
      ProjectInspectInput: z.toJSONSchema(ProjectInspectInputSchema) as Record<
        string,
        unknown
      >,
      ProjectInspectOutput: z.toJSONSchema(
        ProjectInspectOutputSchema,
      ) as Record<string, unknown>,
      WorkspaceInspectInput: z.toJSONSchema(
        WorkspaceInspectInputSchema,
      ) as Record<string, unknown>,
      WorkspaceInspectOutput: z.toJSONSchema(
        WorkspaceInspectOutputSchema,
      ) as Record<string, unknown>,
      ArtifactListData: z.toJSONSchema(ArtifactListDataSchema) as Record<
        string,
        unknown
      >,
      ArtifactListResponse: z.toJSONSchema(
        ArtifactListResponseSchema,
      ) as Record<string, unknown>,
      ArtifactRevisionDetailData: z.toJSONSchema(
        ArtifactRevisionDetailDataSchema,
      ) as Record<string, unknown>,
      ArtifactRevisionDetailResponse: z.toJSONSchema(
        ArtifactRevisionDetailResponseSchema,
      ) as Record<string, unknown>,
      UploadStagedFile: z.toJSONSchema(UploadStagedFileSchema) as Record<
        string,
        unknown
      >,
      UploadSession: z.toJSONSchema(UploadSessionSchema) as Record<
        string,
        unknown
      >,
      UploadSessionCreateRequest: z.toJSONSchema(
        UploadSessionCreateRequestSchema,
      ) as Record<string, unknown>,
      UploadSessionResponse: z.toJSONSchema(
        UploadSessionResponseSchema,
      ) as Record<string, unknown>,
      UploadFileResponse: z.toJSONSchema(UploadFileResponseSchema) as Record<
        string,
        unknown
      >,
      StudyImportSource: z.toJSONSchema(StudyImportSourceSchema) as Record<
        string,
        unknown
      >,
      StudyImportInput: z.toJSONSchema(StudyImportInputSchema) as Record<
        string,
        unknown
      >,
      StudyImportOutput: z.toJSONSchema(StudyImportOutputSchema) as Record<
        string,
        unknown
      >,
      StudyPayload: z.toJSONSchema(StudyPayloadSchema) as Record<
        string,
        unknown
      >,
      CtSliceRescaleEntry: z.toJSONSchema(CtSliceRescaleEntrySchema) as Record<
        string,
        unknown
      >,
      CtVolumePayload: z.toJSONSchema(CtVolumePayloadSchema) as Record<
        string,
        unknown
      >,
      DicomDecodeCtRequest: z.toJSONSchema(
        DicomDecodeCtRequestSchema,
      ) as Record<string, unknown>,
      WorkerDicomDecodeCtData: z.toJSONSchema(
        WorkerDicomDecodeCtDataSchema,
      ) as Record<string, unknown>,
      WorkerDicomDecodeCtRequest: z.toJSONSchema(
        WorkerDicomDecodeCtRequestSchema,
      ) as Record<string, unknown>,
      WorkerDicomDecodeCtResponse: z.toJSONSchema(
        WorkerDicomDecodeCtResponseSchema,
      ) as Record<string, unknown>,
      DicomCodedEntry: z.toJSONSchema(DicomCodedEntrySchema) as Record<
        string,
        unknown
      >,
      SegmentationSourceMetadata: z.toJSONSchema(
        SegmentationSourceMetadataSchema,
      ) as Record<string, unknown>,
      SegmentationSegmentRecord: z.toJSONSchema(
        SegmentationSegmentRecordSchema,
      ) as Record<string, unknown>,
      SegmentationOverlapEntry: z.toJSONSchema(
        SegmentationOverlapEntrySchema,
      ) as Record<string, unknown>,
      SegmentationPayload: z.toJSONSchema(SegmentationPayloadSchema) as Record<
        string,
        unknown
      >,
      SegmentationImportSource: z.toJSONSchema(
        SegmentationImportSourceSchema,
      ) as Record<string, unknown>,
      SegmentationImportInput: z.toJSONSchema(
        SegmentationImportInputSchema,
      ) as Record<string, unknown>,
      SegmentationImportOutput: z.toJSONSchema(
        SegmentationImportOutputSchema,
      ) as Record<string, unknown>,
      SegmentationInspectInput: z.toJSONSchema(
        SegmentationInspectInputSchema,
      ) as Record<string, unknown>,
      SegmentationInspectOutput: z.toJSONSchema(
        SegmentationInspectOutputSchema,
      ) as Record<string, unknown>,
      SegmentationReadMaskInput: z.toJSONSchema(
        SegmentationReadMaskInputSchema,
      ) as Record<string, unknown>,
      SegmentationReadMaskOutput: z.toJSONSchema(
        SegmentationReadMaskOutputSchema,
      ) as Record<string, unknown>,
      WorkerSegImportPayload: z.toJSONSchema(
        WorkerSegImportPayloadSchema,
      ) as Record<string, unknown>,
      WorkerSegImportData: z.toJSONSchema(WorkerSegImportDataSchema) as Record<
        string,
        unknown
      >,
      WorkerSegImportRequest: z.toJSONSchema(
        WorkerSegImportRequestSchema,
      ) as Record<string, unknown>,
      WorkerSegImportResponse: z.toJSONSchema(
        WorkerSegImportResponseSchema,
      ) as Record<string, unknown>,
      WorkerSegReadMaskPayload: z.toJSONSchema(
        WorkerSegReadMaskPayloadSchema,
      ) as Record<string, unknown>,
      WorkerSegReadMaskData: z.toJSONSchema(
        WorkerSegReadMaskDataSchema,
      ) as Record<string, unknown>,
      WorkerSegReadMaskRequest: z.toJSONSchema(
        WorkerSegReadMaskRequestSchema,
      ) as Record<string, unknown>,
      WorkerSegReadMaskResponse: z.toJSONSchema(
        WorkerSegReadMaskResponseSchema,
      ) as Record<string, unknown>,
      NiftiImportSource: z.toJSONSchema(NiftiImportSourceSchema) as Record<
        string,
        unknown
      >,
      NiftiHeaderCalibration: z.toJSONSchema(
        NiftiHeaderCalibrationSchema,
      ) as Record<string, unknown>,
      NiftiInspectHeaderInput: z.toJSONSchema(
        NiftiInspectHeaderInputSchema,
      ) as Record<string, unknown>,
      NiftiInspectHeaderOutput: z.toJSONSchema(
        NiftiInspectHeaderOutputSchema,
      ) as Record<string, unknown>,
      NiftiVolumePayload: z.toJSONSchema(NiftiVolumePayloadSchema) as Record<
        string,
        unknown
      >,
      NiftiImportVolumeInput: z.toJSONSchema(
        NiftiImportVolumeInputSchema,
      ) as Record<string, unknown>,
      NiftiImportVolumeOutput: z.toJSONSchema(
        NiftiImportVolumeOutputSchema,
      ) as Record<string, unknown>,
      NiftiSegmentationPayload: z.toJSONSchema(
        NiftiSegmentationPayloadSchema,
      ) as Record<string, unknown>,
      NiftiImportMaskInput: z.toJSONSchema(NiftiImportMaskInputSchema) as Record<
        string,
        unknown
      >,
      NiftiImportMaskOutput: z.toJSONSchema(
        NiftiImportMaskOutputSchema,
      ) as Record<string, unknown>,
      WorkerNiftiInspectHeaderRequest: z.toJSONSchema(
        WorkerNiftiInspectHeaderRequestSchema,
      ) as Record<string, unknown>,
      WorkerNiftiInspectHeaderResponse: z.toJSONSchema(
        WorkerNiftiInspectHeaderResponseSchema,
      ) as Record<string, unknown>,
      WorkerNiftiDecodeVolumeData: z.toJSONSchema(
        WorkerNiftiDecodeVolumeDataSchema,
      ) as Record<string, unknown>,
      WorkerNiftiDecodeVolumeRequest: z.toJSONSchema(
        WorkerNiftiDecodeVolumeRequestSchema,
      ) as Record<string, unknown>,
      WorkerNiftiDecodeVolumeResponse: z.toJSONSchema(
        WorkerNiftiDecodeVolumeResponseSchema,
      ) as Record<string, unknown>,
      WorkerNiftiDecodeMaskSetData: z.toJSONSchema(
        WorkerNiftiDecodeMaskSetDataSchema,
      ) as Record<string, unknown>,
      WorkerNiftiDecodeMaskSetRequest: z.toJSONSchema(
        WorkerNiftiDecodeMaskSetRequestSchema,
      ) as Record<string, unknown>,
      WorkerNiftiDecodeMaskSetResponse: z.toJSONSchema(
        WorkerNiftiDecodeMaskSetResponseSchema,
      ) as Record<string, unknown>,
      DraftRecord: z.toJSONSchema(DraftRecordSchema) as Record<string, unknown>,
      StrokeObservationMapping: z.toJSONSchema(
        StrokeObservationMappingSchema,
      ) as Record<string, unknown>,
      ClientPatchInput: z.toJSONSchema(ClientPatchInputSchema) as Record<
        string,
        unknown
      >,
      SegmentationPatchRecord: z.toJSONSchema(
        SegmentationPatchRecordSchema,
      ) as Record<string, unknown>,
      DraftCreateInput: z.toJSONSchema(DraftCreateInputSchema) as Record<
        string,
        unknown
      >,
      DraftCreateOutput: z.toJSONSchema(DraftCreateOutputSchema) as Record<
        string,
        unknown
      >,
      DraftInspectInput: z.toJSONSchema(DraftInspectInputSchema) as Record<
        string,
        unknown
      >,
      DraftInspectOutput: z.toJSONSchema(DraftInspectOutputSchema) as Record<
        string,
        unknown
      >,
      DraftListInput: z.toJSONSchema(DraftListInputSchema) as Record<
        string,
        unknown
      >,
      DraftListOutput: z.toJSONSchema(DraftListOutputSchema) as Record<
        string,
        unknown
      >,
      EditStrokeInput: z.toJSONSchema(EditStrokeInputSchema) as Record<
        string,
        unknown
      >,
      ApplyStrokeOutput: z.toJSONSchema(ApplyStrokeOutputSchema) as Record<
        string,
        unknown
      >,
      WorkerAnnotationApplyStrokePayload: z.toJSONSchema(
        WorkerAnnotationApplyStrokePayloadSchema,
      ) as Record<string, unknown>,
      WorkerAnnotationApplyStrokeData: z.toJSONSchema(
        WorkerAnnotationApplyStrokeDataSchema,
      ) as Record<string, unknown>,
      WorkerAnnotationApplyStrokeRequest: z.toJSONSchema(
        WorkerAnnotationApplyStrokeRequestSchema,
      ) as Record<string, unknown>,
      WorkerAnnotationApplyStrokeResponse: z.toJSONSchema(
        WorkerAnnotationApplyStrokeResponseSchema,
      ) as Record<string, unknown>,
      SliceObservation: z.toJSONSchema(SliceObservationSchema) as Record<
        string,
        unknown
      >,
      ObservationViewState: z.toJSONSchema(
        ObservationViewStateSchema,
      ) as Record<string, unknown>,
      ObservationBudgetExceededDetails: z.toJSONSchema(
        ObservationBudgetExceededDetailsSchema,
      ) as Record<string, unknown>,
      Screenshot3DPointPromotionInput: z.toJSONSchema(
        Screenshot3DPointPromotionInputSchema,
      ) as Record<string, unknown>,
      ImageOverviewInput: z.toJSONSchema(ImageOverviewInputSchema) as Record<
        string,
        unknown
      >,
      ImageOverviewOutput: z.toJSONSchema(ImageOverviewOutputSchema) as Record<
        string,
        unknown
      >,
      ImageMontageInput: z.toJSONSchema(ImageMontageInputSchema) as Record<
        string,
        unknown
      >,
      ImageMontageOutput: z.toJSONSchema(ImageMontageOutputSchema) as Record<
        string,
        unknown
      >,
      MontageTile: z.toJSONSchema(MontageTileSchema) as Record<string, unknown>,
      ImageSliceInput: z.toJSONSchema(ImageSliceInputSchema) as Record<
        string,
        unknown
      >,
      ImageSliceOutput: z.toJSONSchema(ImageSliceOutputSchema) as Record<
        string,
        unknown
      >,
      ImageCropInput: z.toJSONSchema(ImageCropInputSchema) as Record<
        string,
        unknown
      >,
      ImageCropOutput: z.toJSONSchema(ImageCropOutputSchema) as Record<
        string,
        unknown
      >,
      ImageSampleInput: z.toJSONSchema(ImageSampleInputSchema) as Record<
        string,
        unknown
      >,
      ImageSampleOutput: z.toJSONSchema(ImageSampleOutputSchema) as Record<
        string,
        unknown
      >,
      SegmentationOverlayInput: z.toJSONSchema(
        SegmentationOverlayInputSchema,
      ) as Record<string, unknown>,
      SegmentationOverlayOutput: z.toJSONSchema(
        SegmentationOverlayOutputSchema,
      ) as Record<string, unknown>,
      ViewerSnapshotInput: z.toJSONSchema(ViewerSnapshotInputSchema) as Record<
        string,
        unknown
      >,
      ViewerSnapshotOutput: z.toJSONSchema(
        ViewerSnapshotOutputSchema,
      ) as Record<string, unknown>,
      LiveViewportSnapshot: z.toJSONSchema(
        LiveViewportSnapshotSchema,
      ) as Record<string, unknown>,
      ViewShareGrant: z.toJSONSchema(ViewShareGrantSchema) as Record<
        string,
        unknown
      >,
      LiveViewSessionRecord: z.toJSONSchema(
        LiveViewSessionRecordSchema,
      ) as Record<string, unknown>,
      ViewSessionRegisterRequest: z.toJSONSchema(
        ViewSessionRegisterRequestSchema,
      ) as Record<string, unknown>,
      ViewSessionHeartbeatRequest: z.toJSONSchema(
        ViewSessionHeartbeatRequestSchema,
      ) as Record<string, unknown>,
      ViewSessionDisconnectRequest: z.toJSONSchema(
        ViewSessionDisconnectRequestSchema,
      ) as Record<string, unknown>,
      ViewSessionShareRequest: z.toJSONSchema(
        ViewSessionShareRequestSchema,
      ) as Record<string, unknown>,
      ViewSessionRevokeRequest: z.toJSONSchema(
        ViewSessionRevokeRequestSchema,
      ) as Record<string, unknown>,
      ViewSessionResponse: z.toJSONSchema(ViewSessionResponseSchema) as Record<
        string,
        unknown
      >,
      ViewShareGrantResponse: z.toJSONSchema(
        ViewShareGrantResponseSchema,
      ) as Record<string, unknown>,
      WorkerImageOverviewRequest: z.toJSONSchema(
        WorkerImageOverviewRequestSchema,
      ) as Record<string, unknown>,
      WorkerImageOverviewResponse: z.toJSONSchema(
        WorkerImageOverviewResponseSchema,
      ) as Record<string, unknown>,
      WorkerImageMontageRequest: z.toJSONSchema(
        WorkerImageMontageRequestSchema,
      ) as Record<string, unknown>,
      WorkerImageMontageResponse: z.toJSONSchema(
        WorkerImageMontageResponseSchema,
      ) as Record<string, unknown>,
      WorkerImageSliceRequest: z.toJSONSchema(
        WorkerImageSliceRequestSchema,
      ) as Record<string, unknown>,
      WorkerImageSliceResponse: z.toJSONSchema(
        WorkerImageSliceResponseSchema,
      ) as Record<string, unknown>,
      WorkerImageCropRequest: z.toJSONSchema(
        WorkerImageCropRequestSchema,
      ) as Record<string, unknown>,
      WorkerImageCropResponse: z.toJSONSchema(
        WorkerImageCropResponseSchema,
      ) as Record<string, unknown>,
      WorkerImageSampleRequest: z.toJSONSchema(
        WorkerImageSampleRequestSchema,
      ) as Record<string, unknown>,
      WorkerImageSampleResponse: z.toJSONSchema(
        WorkerImageSampleResponseSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationOverlayRequest: z.toJSONSchema(
        WorkerSegmentationOverlayRequestSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationOverlayResponse: z.toJSONSchema(
        WorkerSegmentationOverlayResponseSchema,
      ) as Record<string, unknown>,
      CheckpointPolicyConfig: z.toJSONSchema(
        CheckpointPolicyConfigSchema,
      ) as Record<string, unknown>,
      DraftCheckpointDiagnostic: z.toJSONSchema(
        DraftCheckpointDiagnosticSchema,
      ) as Record<string, unknown>,
      DraftCheckpointStatus: z.toJSONSchema(
        DraftCheckpointStatusSchema,
      ) as Record<string, unknown>,
      DraftHistoryStateSummary: z.toJSONSchema(
        DraftHistoryStateSummarySchema,
      ) as Record<string, unknown>,
      DraftUndoInput: z.toJSONSchema(DraftUndoInputSchema) as Record<
        string,
        unknown
      >,
      DraftUndoOutput: z.toJSONSchema(DraftUndoOutputSchema) as Record<
        string,
        unknown
      >,
      DraftRedoInput: z.toJSONSchema(DraftRedoInputSchema) as Record<
        string,
        unknown
      >,
      DraftRedoOutput: z.toJSONSchema(DraftRedoOutputSchema) as Record<
        string,
        unknown
      >,
      HistoryDiffInput: z.toJSONSchema(HistoryDiffInputSchema) as Record<
        string,
        unknown
      >,
      HistoryDiffSegmentEntry: z.toJSONSchema(
        HistoryDiffSegmentEntrySchema,
      ) as Record<string, unknown>,
      HistoryDiffOutput: z.toJSONSchema(HistoryDiffOutputSchema) as Record<
        string,
        unknown
      >,
      HistoryRestoreInput: z.toJSONSchema(HistoryRestoreInputSchema) as Record<
        string,
        unknown
      >,
      HistoryRestoreOutput: z.toJSONSchema(
        HistoryRestoreOutputSchema,
      ) as Record<string, unknown>,
      CheckpointCompactInput: z.toJSONSchema(
        CheckpointCompactInputSchema,
      ) as Record<string, unknown>,
      CheckpointCompactOutput: z.toJSONSchema(
        CheckpointCompactOutputSchema,
      ) as Record<string, unknown>,
      WorkerHistoryApplyPatchRequest: z.toJSONSchema(
        WorkerHistoryApplyPatchRequestSchema,
      ) as Record<string, unknown>,
      WorkerHistoryApplyPatchResponse: z.toJSONSchema(
        WorkerHistoryApplyPatchResponseSchema,
      ) as Record<string, unknown>,
      WorkerHistoryDiffRequest: z.toJSONSchema(
        WorkerHistoryDiffRequestSchema,
      ) as Record<string, unknown>,
      WorkerHistoryDiffResponse: z.toJSONSchema(
        WorkerHistoryDiffResponseSchema,
      ) as Record<string, unknown>,
      WorkerHistoryCompactRequest: z.toJSONSchema(
        WorkerHistoryCompactRequestSchema,
      ) as Record<string, unknown>,
      WorkerHistoryCompactResponse: z.toJSONSchema(
        WorkerHistoryCompactResponseSchema,
      ) as Record<string, unknown>,
      PartitionPolicy: z.toJSONSchema(PartitionPolicySchema) as Record<
        string,
        unknown
      >,
      DisplayLayerState: z.toJSONSchema(DisplayLayerStateSchema) as Record<
        string,
        unknown
      >,
      ObjectFailureDiagnostic: z.toJSONSchema(
        ObjectFailureDiagnosticSchema,
      ) as Record<string, unknown>,
      SegmentPatchEntry: z.toJSONSchema(SegmentPatchEntrySchema) as Record<
        string,
        unknown
      >,
      VectorContourAnnotationPayload: z.toJSONSchema(
        VectorContourAnnotationPayloadSchema,
      ) as Record<string, unknown>,
      ApplyContourInput: z.toJSONSchema(ApplyContourInputSchema) as Record<
        string,
        unknown
      >,
      ApplyContourOutput: z.toJSONSchema(ApplyContourOutputSchema) as Record<
        string,
        unknown
      >,
      LocalBinaryPatchSpec: z.toJSONSchema(
        LocalBinaryPatchSpecSchema,
      ) as Record<string, unknown>,
      ApplyPatchInput: z.toJSONSchema(ApplyPatchInputSchema) as Record<
        string,
        unknown
      >,
      ApplyPatchOutput: z.toJSONSchema(ApplyPatchOutputSchema) as Record<
        string,
        unknown
      >,
      UpdateSegmentSemanticsInput: z.toJSONSchema(
        UpdateSegmentSemanticsInputSchema,
      ) as Record<string, unknown>,
      UpdateSegmentSemanticsOutput: z.toJSONSchema(
        UpdateSegmentSemanticsOutputSchema,
      ) as Record<string, unknown>,
      WorkerAnnotationApplyContourPayload: z.toJSONSchema(
        WorkerAnnotationApplyContourPayloadSchema,
      ) as Record<string, unknown>,
      WorkerAnnotationApplyContourData: z.toJSONSchema(
        WorkerAnnotationApplyContourDataSchema,
      ) as Record<string, unknown>,
      WorkerAnnotationApplyContourRequest: z.toJSONSchema(
        WorkerAnnotationApplyContourRequestSchema,
      ) as Record<string, unknown>,
      WorkerAnnotationApplyContourResponse: z.toJSONSchema(
        WorkerAnnotationApplyContourResponseSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationApplyPatchPayload: z.toJSONSchema(
        WorkerSegmentationApplyPatchPayloadSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationApplyPatchData: z.toJSONSchema(
        WorkerSegmentationApplyPatchDataSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationApplyPatchRequest: z.toJSONSchema(
        WorkerSegmentationApplyPatchRequestSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationApplyPatchResponse: z.toJSONSchema(
        WorkerSegmentationApplyPatchResponseSchema,
      ) as Record<string, unknown>,
      SpatialVolumeInput: z.toJSONSchema(SpatialVolumeInputSchema) as Record<
        string,
        unknown
      >,
      SpatialVolumeSegmentResult: z.toJSONSchema(
        SpatialVolumeSegmentResultSchema,
      ) as Record<string, unknown>,
      MeasurementPayload: z.toJSONSchema(MeasurementPayloadSchema) as Record<
        string,
        unknown
      >,
      SpatialVolumeOutput: z.toJSONSchema(SpatialVolumeOutputSchema) as Record<
        string,
        unknown
      >,
      WorkerSpatialVolumeSegmentInput: z.toJSONSchema(
        WorkerSpatialVolumeSegmentInputSchema,
      ) as Record<string, unknown>,
      WorkerSpatialVolumePayload: z.toJSONSchema(
        WorkerSpatialVolumePayloadSchema,
      ) as Record<string, unknown>,
      WorkerSpatialVolumeData: z.toJSONSchema(
        WorkerSpatialVolumeDataSchema,
      ) as Record<string, unknown>,
      WorkerSpatialVolumeRequest: z.toJSONSchema(
        WorkerSpatialVolumeRequestSchema,
      ) as Record<string, unknown>,
      WorkerSpatialVolumeResponse: z.toJSONSchema(
        WorkerSpatialVolumeResponseSchema,
      ) as Record<string, unknown>,
      MeshRole: z.toJSONSchema(MeshRoleSchema) as Record<string, unknown>,
      MeshBoundsLPSTuple: z.toJSONSchema(MeshBoundsLPSTupleSchema) as Record<
        string,
        unknown
      >,
      MeshParameters: z.toJSONSchema(MeshParametersSchema) as Record<
        string,
        unknown
      >,
      SpatialReconstructInput: z.toJSONSchema(
        SpatialReconstructInputSchema,
      ) as Record<string, unknown>,
      MeshPayload: z.toJSONSchema(MeshPayloadSchema) as Record<string, unknown>,
      SpatialReconstructOutput: z.toJSONSchema(
        SpatialReconstructOutputSchema,
      ) as Record<string, unknown>,
      SpatialInspectMeshInput: z.toJSONSchema(
        SpatialInspectMeshInputSchema,
      ) as Record<string, unknown>,
      SpatialInspectMeshOutput: z.toJSONSchema(
        SpatialInspectMeshOutputSchema,
      ) as Record<string, unknown>,
      WorkerSpatialReconstructPayload: z.toJSONSchema(
        WorkerSpatialReconstructPayloadSchema,
      ) as Record<string, unknown>,
      WorkerSpatialReconstructData: z.toJSONSchema(
        WorkerSpatialReconstructDataSchema,
      ) as Record<string, unknown>,
      WorkerSpatialReconstructRequest: z.toJSONSchema(
        WorkerSpatialReconstructRequestSchema,
      ) as Record<string, unknown>,
      WorkerSpatialReconstructResponse: z.toJSONSchema(
        WorkerSpatialReconstructResponseSchema,
      ) as Record<string, unknown>,
      WorkerPoolName: z.toJSONSchema(WorkerPoolNameSchema) as Record<
        string,
        unknown
      >,
      WorkerThreadBudget: z.toJSONSchema(WorkerThreadBudgetSchema) as Record<
        string,
        unknown
      >,
      WorkerResourceLimits: z.toJSONSchema(
        WorkerResourceLimitsSchema,
      ) as Record<string, unknown>,
      SchedulerResourceBudget: z.toJSONSchema(
        SchedulerResourceBudgetSchema,
      ) as Record<string, unknown>,
      WorkerSchedulerTelemetry: z.toJSONSchema(
        WorkerSchedulerTelemetrySchema,
      ) as Record<string, unknown>,
      ValidationCheckKind: z.toJSONSchema(
        ValidationCheckKindSchema,
      ) as Record<string, unknown>,
      ValidationCheckItem: z.toJSONSchema(
        ValidationCheckItemSchema,
      ) as Record<string, unknown>,
      ValidationReport: z.toJSONSchema(ValidationReportSchema) as Record<
        string,
        unknown
      >,
      ReviewStatus: z.toJSONSchema(ReviewStatusSchema) as Record<
        string,
        unknown
      >,
      ReviewMode: z.toJSONSchema(ReviewModeSchema) as Record<string, unknown>,
      ReviewPolicy: z.toJSONSchema(ReviewPolicySchema) as Record<
        string,
        unknown
      >,
      ApprovedHeadRecord: z.toJSONSchema(ApprovedHeadRecordSchema) as Record<
        string,
        unknown
      >,
      ReviewApprovalHistoryEntry: z.toJSONSchema(
        ReviewApprovalHistoryEntrySchema,
      ) as Record<string, unknown>,
      ReviewEventRecord: z.toJSONSchema(ReviewEventRecordSchema) as Record<
        string,
        unknown
      >,
      ReviewSliceDiffEntry: z.toJSONSchema(
        ReviewSliceDiffEntrySchema,
      ) as Record<string, unknown>,
      ReviewSegmentDiffEntry: z.toJSONSchema(
        ReviewSegmentDiffEntrySchema,
      ) as Record<string, unknown>,
      ReviewDiffSummary: z.toJSONSchema(ReviewDiffSummarySchema) as Record<
        string,
        unknown
      >,
      ReviewRequestRecord: z.toJSONSchema(
        ReviewRequestRecordSchema,
      ) as Record<string, unknown>,
      ReviewValidateCandidateInput: z.toJSONSchema(
        ReviewValidateCandidateInputSchema,
      ) as Record<string, unknown>,
      ReviewValidateCandidateOutput: z.toJSONSchema(
        ReviewValidateCandidateOutputSchema,
      ) as Record<string, unknown>,
      DraftSubmitReviewInput: z.toJSONSchema(
        DraftSubmitReviewInputSchema,
      ) as Record<string, unknown>,
      DraftSubmitReviewOutput: z.toJSONSchema(
        DraftSubmitReviewOutputSchema,
      ) as Record<string, unknown>,
      ReviewInspectInput: z.toJSONSchema(ReviewInspectInputSchema) as Record<
        string,
        unknown
      >,
      ReviewInspectOutput: z.toJSONSchema(ReviewInspectOutputSchema) as Record<
        string,
        unknown
      >,
      ReviewListInput: z.toJSONSchema(ReviewListInputSchema) as Record<
        string,
        unknown
      >,
      ReviewListOutput: z.toJSONSchema(ReviewListOutputSchema) as Record<
        string,
        unknown
      >,
      ReviewApproveInput: z.toJSONSchema(ReviewApproveInputSchema) as Record<
        string,
        unknown
      >,
      ReviewApproveOutput: z.toJSONSchema(ReviewApproveOutputSchema) as Record<
        string,
        unknown
      >,
      ReviewRejectInput: z.toJSONSchema(ReviewRejectInputSchema) as Record<
        string,
        unknown
      >,
      ReviewRejectOutput: z.toJSONSchema(ReviewRejectOutputSchema) as Record<
        string,
        unknown
      >,
      ReviewAdoptToDraftInput: z.toJSONSchema(
        ReviewAdoptToDraftInputSchema,
      ) as Record<string, unknown>,
      ReviewAdoptToDraftOutput: z.toJSONSchema(
        ReviewAdoptToDraftOutputSchema,
      ) as Record<string, unknown>,
      ReviewGetApprovedHeadInput: z.toJSONSchema(
        ReviewGetApprovedHeadInputSchema,
      ) as Record<string, unknown>,
      ReviewGetApprovedHeadOutput: z.toJSONSchema(
        ReviewGetApprovedHeadOutputSchema,
      ) as Record<string, unknown>,
      ReviewSetPolicyInput: z.toJSONSchema(
        ReviewSetPolicyInputSchema,
      ) as Record<string, unknown>,
      ReviewSetPolicyOutput: z.toJSONSchema(
        ReviewSetPolicyOutputSchema,
      ) as Record<string, unknown>,
      BooleanOperationKind: z.toJSONSchema(
        BooleanOperationKindSchema,
      ) as Record<string, unknown>,
      BooleanOutputMode: z.toJSONSchema(BooleanOutputModeSchema) as Record<
        string,
        unknown
      >,
      ConnectivityRule: z.toJSONSchema(ConnectivityRuleSchema) as Record<
        string,
        unknown
      >,
      SegmentationOperandRef: z.toJSONSchema(
        SegmentationOperandRefSchema,
      ) as Record<string, unknown>,
      SegmentationOperandSummary: z.toJSONSchema(
        SegmentationOperandSummarySchema,
      ) as Record<string, unknown>,
      BooleanGridDiff: z.toJSONSchema(BooleanGridDiffSchema) as Record<
        string,
        unknown
      >,
      SegmentationBooleanInput: z.toJSONSchema(
        SegmentationBooleanInputSchema,
      ) as Record<string, unknown>,
      SegmentationBooleanOutput: z.toJSONSchema(
        SegmentationBooleanOutputSchema,
      ) as Record<string, unknown>,
      ConnectedComponentRecord: z.toJSONSchema(
        ConnectedComponentRecordSchema,
      ) as Record<string, unknown>,
      ComponentsMeasurementPayload: z.toJSONSchema(
        ComponentsMeasurementPayloadSchema,
      ) as Record<string, unknown>,
      SegmentationComponentsInput: z.toJSONSchema(
        SegmentationComponentsInputSchema,
      ) as Record<string, unknown>,
      SegmentationComponentsOutput: z.toJSONSchema(
        SegmentationComponentsOutputSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationBooleanPayload: z.toJSONSchema(
        WorkerSegmentationBooleanPayloadSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationBooleanData: z.toJSONSchema(
        WorkerSegmentationBooleanDataSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationBooleanRequest: z.toJSONSchema(
        WorkerSegmentationBooleanRequestSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationBooleanResponse: z.toJSONSchema(
        WorkerSegmentationBooleanResponseSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationComponentsPayload: z.toJSONSchema(
        WorkerSegmentationComponentsPayloadSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationComponentsData: z.toJSONSchema(
        WorkerSegmentationComponentsDataSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationComponentsRequest: z.toJSONSchema(
        WorkerSegmentationComponentsRequestSchema,
      ) as Record<string, unknown>,
      WorkerSegmentationComponentsResponse: z.toJSONSchema(
        WorkerSegmentationComponentsResponseSchema,
      ) as Record<string, unknown>,
      TransformDirection: z.toJSONSchema(TransformDirectionSchema) as Record<
        string,
        unknown
      >,
      ResampleInterpolation: z.toJSONSchema(
        ResampleInterpolationSchema,
      ) as Record<string, unknown>,
      SpatialAffineTransformStep: z.toJSONSchema(
        SpatialAffineTransformStepSchema,
      ) as Record<string, unknown>,
      SpatialExplicitTransformSpec: z.toJSONSchema(
        SpatialExplicitTransformSpecSchema,
      ) as Record<string, unknown>,
      SpatialCompareGridsInput: z.toJSONSchema(
        SpatialCompareGridsInputSchema,
      ) as Record<string, unknown>,
      SpatialCompareGridsOutput: z.toJSONSchema(
        SpatialCompareGridsOutputSchema,
      ) as Record<string, unknown>,
      SpatialTransformPointInput: z.toJSONSchema(
        SpatialTransformPointInputSchema,
      ) as Record<string, unknown>,
      SpatialTransformPointOutput: z.toJSONSchema(
        SpatialTransformPointOutputSchema,
      ) as Record<string, unknown>,
      SpatialResampleInput: z.toJSONSchema(SpatialResampleInputSchema) as Record<
        string,
        unknown
      >,
      SpatialResampleOutput: z.toJSONSchema(
        SpatialResampleOutputSchema,
      ) as Record<string, unknown>,
      WorkerSpatialTransformPointPayload: z.toJSONSchema(
        WorkerSpatialTransformPointPayloadSchema,
      ) as Record<string, unknown>,
      WorkerSpatialTransformPointData: z.toJSONSchema(
        WorkerSpatialTransformPointDataSchema,
      ) as Record<string, unknown>,
      WorkerSpatialTransformPointRequest: z.toJSONSchema(
        WorkerSpatialTransformPointRequestSchema,
      ) as Record<string, unknown>,
      WorkerSpatialTransformPointResponse: z.toJSONSchema(
        WorkerSpatialTransformPointResponseSchema,
      ) as Record<string, unknown>,
      WorkerSpatialResamplePayload: z.toJSONSchema(
        WorkerSpatialResamplePayloadSchema,
      ) as Record<string, unknown>,
      WorkerSpatialResampleData: z.toJSONSchema(
        WorkerSpatialResampleDataSchema,
      ) as Record<string, unknown>,
      WorkerSpatialResampleRequest: z.toJSONSchema(
        WorkerSpatialResampleRequestSchema,
      ) as Record<string, unknown>,
      WorkerSpatialResampleResponse: z.toJSONSchema(
        WorkerSpatialResampleResponseSchema,
      ) as Record<string, unknown>,
      PlaneOnPlaneSide: z.toJSONSchema(PlaneOnPlaneSideSchema) as Record<
        string,
        unknown
      >,
      SplitByPlaneOutputMode: z.toJSONSchema(
        SplitByPlaneOutputModeSchema,
      ) as Record<string, unknown>,
      PlaneSplitSemantics: z.toJSONSchema(PlaneSplitSemanticsSchema) as Record<
        string,
        unknown
      >,
      SplitPlaneDefinition: z.toJSONSchema(
        SplitPlaneDefinitionSchema,
      ) as Record<string, unknown>,
      SplitHalfOutputRef: z.toJSONSchema(SplitHalfOutputRefSchema) as Record<
        string,
        unknown
      >,
      SplitHalfSummary: z.toJSONSchema(SplitHalfSummarySchema) as Record<
        string,
        unknown
      >,
      SplitConservationReport: z.toJSONSchema(
        SplitConservationReportSchema,
      ) as Record<string, unknown>,
      SplitByPlaneMeasurementPayload: z.toJSONSchema(
        SplitByPlaneMeasurementPayloadSchema,
      ) as Record<string, unknown>,
      SpatialSplitByPlaneInput: z.toJSONSchema(
        SpatialSplitByPlaneInputSchema,
      ) as Record<string, unknown>,
      SpatialSplitByPlaneOutput: z.toJSONSchema(
        SpatialSplitByPlaneOutputSchema,
      ) as Record<string, unknown>,
      WorkerSpatialSplitByPlanePayload: z.toJSONSchema(
        WorkerSpatialSplitByPlanePayloadSchema,
      ) as Record<string, unknown>,
      WorkerSpatialSplitByPlaneData: z.toJSONSchema(
        WorkerSpatialSplitByPlaneDataSchema,
      ) as Record<string, unknown>,
      WorkerSpatialSplitByPlaneRequest: z.toJSONSchema(
        WorkerSpatialSplitByPlaneRequestSchema,
      ) as Record<string, unknown>,
      WorkerSpatialSplitByPlaneResponse: z.toJSONSchema(
        WorkerSpatialSplitByPlaneResponseSchema,
      ) as Record<string, unknown>,
      DistanceDefinition: z.toJSONSchema(DistanceDefinitionSchema) as Record<
        string,
        unknown
      >,
      SurfaceDistanceApproximationMode: z.toJSONSchema(
        SurfaceDistanceApproximationModeSchema,
      ) as Record<string, unknown>,
      AnnotationCreatePointInput: z.toJSONSchema(
        AnnotationCreatePointInputSchema,
      ) as Record<string, unknown>,
      PointLandmarkAnnotationPayload: z.toJSONSchema(
        PointLandmarkAnnotationPayloadSchema,
      ) as Record<string, unknown>,
      AnnotationCreatePointOutput: z.toJSONSchema(
        AnnotationCreatePointOutputSchema,
      ) as Record<string, unknown>,
      DistancePointOperand: z.toJSONSchema(
        DistancePointOperandSchema,
      ) as Record<string, unknown>,
      SpatialDistanceInput: z.toJSONSchema(
        SpatialDistanceInputSchema,
      ) as Record<string, unknown>,
      DistanceStaleSource: z.toJSONSchema(DistanceStaleSourceSchema) as Record<
        string,
        unknown
      >,
      DistanceDiagnostic: z.toJSONSchema(DistanceDiagnosticSchema) as Record<
        string,
        unknown
      >,
      DistanceEndpointRecord: z.toJSONSchema(
        DistanceEndpointRecordSchema,
      ) as Record<string, unknown>,
      DistanceSimplificationSummary: z.toJSONSchema(
        DistanceSimplificationSummarySchema,
      ) as Record<string, unknown>,
      DistanceSourceProvenance: z.toJSONSchema(
        DistanceSourceProvenanceSchema,
      ) as Record<string, unknown>,
      DistanceMeasurementPayload: z.toJSONSchema(
        DistanceMeasurementPayloadSchema,
      ) as Record<string, unknown>,
      SpatialDistanceOutput: z.toJSONSchema(
        SpatialDistanceOutputSchema,
      ) as Record<string, unknown>,
      SpatialInspectDistanceInput: z.toJSONSchema(
        SpatialInspectDistanceInputSchema,
      ) as Record<string, unknown>,
      SpatialInspectDistanceOutput: z.toJSONSchema(
        SpatialInspectDistanceOutputSchema,
      ) as Record<string, unknown>,
      WorkerSpatialDistancePointPayload: z.toJSONSchema(
        WorkerSpatialDistancePointPayloadSchema,
      ) as Record<string, unknown>,
      WorkerSpatialDistancePointData: z.toJSONSchema(
        WorkerSpatialDistancePointDataSchema,
      ) as Record<string, unknown>,
      WorkerSpatialDistancePointRequest: z.toJSONSchema(
        WorkerSpatialDistancePointRequestSchema,
      ) as Record<string, unknown>,
      WorkerSpatialDistancePointResponse: z.toJSONSchema(
        WorkerSpatialDistancePointResponseSchema,
      ) as Record<string, unknown>,
      WorkerSpatialDistanceSurfacePayload: z.toJSONSchema(
        WorkerSpatialDistanceSurfacePayloadSchema,
      ) as Record<string, unknown>,
      WorkerSpatialDistanceSurfaceData: z.toJSONSchema(
        WorkerSpatialDistanceSurfaceDataSchema,
      ) as Record<string, unknown>,
      WorkerSpatialDistanceSurfaceRequest: z.toJSONSchema(
        WorkerSpatialDistanceSurfaceRequestSchema,
      ) as Record<string, unknown>,
      WorkerSpatialDistanceSurfaceResponse: z.toJSONSchema(
        WorkerSpatialDistanceSurfaceResponseSchema,
      ) as Record<string, unknown>,
      CommentIntent: z.toJSONSchema(CommentIntentSchema) as Record<string, unknown>,
      CommentDispatchIntent: z.toJSONSchema(
        CommentDispatchIntentSchema,
      ) as Record<string, unknown>,
      CommentStatus: z.toJSONSchema(CommentStatusSchema) as Record<string, unknown>,
      CommentGrantStatus: z.toJSONSchema(CommentGrantStatusSchema) as Record<
        string,
        unknown
      >,
      CommentDeliveryStatus: z.toJSONSchema(
        CommentDeliveryStatusSchema,
      ) as Record<string, unknown>,
      CommentDeliveryReassignOutcome: z.toJSONSchema(
        CommentDeliveryReassignOutcomeSchema,
      ) as Record<string, unknown>,
      CommentEvidenceRef: z.toJSONSchema(
        CommentEvidenceRefSchema,
      ) as Record<string, unknown>,
      CommentObservationRef: z.toJSONSchema(
        CommentObservationRefSchema,
      ) as Record<string, unknown>,
      SpatialAnchorInput: z.toJSONSchema(SpatialAnchorInputSchema) as Record<
        string,
        unknown
      >,
      SpatialAnchor: z.toJSONSchema(SpatialAnchorSchema) as Record<string, unknown>,
      CommentRoiPolygonConstraint: z.toJSONSchema(
        CommentRoiPolygonConstraintSchema,
      ) as Record<string, unknown>,
      CommentEditRoiInput: z.toJSONSchema(CommentEditRoiInputSchema) as Record<
        string,
        unknown
      >,
      CommentSideEffectSummary: z.toJSONSchema(
        CommentSideEffectSummarySchema,
      ) as Record<string, unknown>,
      CommentGrantRecord: z.toJSONSchema(CommentGrantRecordSchema) as Record<
        string,
        unknown
      >,
      CommentDeliveryRecord: z.toJSONSchema(
        CommentDeliveryRecordSchema,
      ) as Record<string, unknown>,
      CommentDeliveryProgress: z.toJSONSchema(
        CommentDeliveryProgressSchema,
      ) as Record<string, unknown>,
      CommentReplyRecord: z.toJSONSchema(CommentReplyRecordSchema) as Record<
        string,
        unknown
      >,
      SpatialCommentRecord: z.toJSONSchema(SpatialCommentRecordSchema) as Record<
        string,
        unknown
      >,
      CommentTargetBaselineStatus: z.toJSONSchema(
        CommentTargetBaselineStatusSchema,
      ) as Record<string, unknown>,
      CommentCreateInput: z.toJSONSchema(CommentCreateInputSchema) as Record<
        string,
        unknown
      >,
      CommentCreateOutput: z.toJSONSchema(CommentCreateOutputSchema) as Record<
        string,
        unknown
      >,
      CommentSendInput: z.toJSONSchema(CommentSendInputSchema) as Record<
        string,
        unknown
      >,
      CommentSendOutput: z.toJSONSchema(CommentSendOutputSchema) as Record<
        string,
        unknown
      >,
      CommentInspectInput: z.toJSONSchema(CommentInspectInputSchema) as Record<
        string,
        unknown
      >,
      CommentInspectOutput: z.toJSONSchema(CommentInspectOutputSchema) as Record<
        string,
        unknown
      >,
      CommentListInput: z.toJSONSchema(CommentListInputSchema) as Record<
        string,
        unknown
      >,
      CommentListItem: z.toJSONSchema(CommentListItemSchema) as Record<
        string,
        unknown
      >,
      CommentListOutput: z.toJSONSchema(CommentListOutputSchema) as Record<
        string,
        unknown
      >,
      CommentRelocateInput: z.toJSONSchema(CommentRelocateInputSchema) as Record<
        string,
        unknown
      >,
      CommentRelocateViewProjection: z.toJSONSchema(
        CommentRelocateViewProjectionSchema,
      ) as Record<string, unknown>,
      CommentRelocateOutput: z.toJSONSchema(
        CommentRelocateOutputSchema,
      ) as Record<string, unknown>,
      CommentReplyInput: z.toJSONSchema(CommentReplyInputSchema) as Record<
        string,
        unknown
      >,
      CommentReplyOutput: z.toJSONSchema(CommentReplyOutputSchema) as Record<
        string,
        unknown
      >,
      CommentResolveInput: z.toJSONSchema(CommentResolveInputSchema) as Record<
        string,
        unknown
      >,
      CommentResolveOutput: z.toJSONSchema(CommentResolveOutputSchema) as Record<
        string,
        unknown
      >,
      CommentClaimDeliveryInput: z.toJSONSchema(
        CommentClaimDeliveryInputSchema,
      ) as Record<string, unknown>,
      CommentClaimDeliveryOutput: z.toJSONSchema(
        CommentClaimDeliveryOutputSchema,
      ) as Record<string, unknown>,
      CommentReassignDeliveryInput: z.toJSONSchema(
        CommentReassignDeliveryInputSchema,
      ) as Record<string, unknown>,
      CommentReassignDeliveryOutput: z.toJSONSchema(
        CommentReassignDeliveryOutputSchema,
      ) as Record<string, unknown>,
      CommentInspectDeliveryInput: z.toJSONSchema(
        CommentInspectDeliveryInputSchema,
      ) as Record<string, unknown>,
      CommentInspectDeliveryOutput: z.toJSONSchema(
        CommentInspectDeliveryOutputSchema,
      ) as Record<string, unknown>,
      CommentDeliveryListItem: z.toJSONSchema(
        CommentDeliveryListItemSchema,
      ) as Record<string, unknown>,
      CommentListDeliveriesInput: z.toJSONSchema(
        CommentListDeliveriesInputSchema,
      ) as Record<string, unknown>,
      CommentListDeliveriesOutput: z.toJSONSchema(
        CommentListDeliveriesOutputSchema,
      ) as Record<string, unknown>,
      CommentCancelDeliveryInput: z.toJSONSchema(
        CommentCancelDeliveryInputSchema,
      ) as Record<string, unknown>,
      CommentCancelDeliveryOutput: z.toJSONSchema(
        CommentCancelDeliveryOutputSchema,
      ) as Record<string, unknown>,
      AlgorithmResultType: z.toJSONSchema(AlgorithmResultTypeSchema) as Record<
        string,
        unknown
      >,
      AlgorithmMaskFormat: z.toJSONSchema(AlgorithmMaskFormatSchema) as Record<
        string,
        unknown
      >,
      DeclaredAlgorithmMetadata: z.toJSONSchema(
        DeclaredAlgorithmMetadataSchema,
      ) as Record<string, unknown>,
      DeclaredAlgorithmInputs: z.toJSONSchema(
        DeclaredAlgorithmInputsSchema,
      ) as Record<string, unknown>,
      CallerDeclaredAlgorithmProvenance: z.toJSONSchema(
        CallerDeclaredAlgorithmProvenanceSchema,
      ) as Record<string, unknown>,
      CoreMeasuredAlgorithmProvenance: z.toJSONSchema(
        CoreMeasuredAlgorithmProvenanceSchema,
      ) as Record<string, unknown>,
      ExternalAlgorithmProvenance: z.toJSONSchema(
        ExternalAlgorithmProvenanceSchema,
      ) as Record<string, unknown>,
      AlgorithmReadRoiInput: z.toJSONSchema(
        AlgorithmReadRoiInputSchema,
      ) as Record<string, unknown>,
      AlgorithmReadRoiInputOutput: z.toJSONSchema(
        AlgorithmReadRoiInputOutputSchema,
      ) as Record<string, unknown>,
      AlgorithmSubmitUploadRef: z.toJSONSchema(
        AlgorithmSubmitUploadRefSchema,
      ) as Record<string, unknown>,
      AlgorithmSubmitMaskPayload: z.toJSONSchema(
        AlgorithmSubmitMaskPayloadSchema,
      ) as Record<string, unknown>,
      AlgorithmSubmitMeasurementPayload: z.toJSONSchema(
        AlgorithmSubmitMeasurementPayloadSchema,
      ) as Record<string, unknown>,
      AlgorithmSubmitResultInput: z.toJSONSchema(
        AlgorithmSubmitResultInputSchema,
      ) as Record<string, unknown>,
      AlgorithmMaskDeltaSummary: z.toJSONSchema(
        AlgorithmMaskDeltaSummarySchema,
      ) as Record<string, unknown>,
      AlgorithmMeasurementPayload: z.toJSONSchema(
        AlgorithmMeasurementPayloadSchema,
      ) as Record<string, unknown>,
      AlgorithmSubmitResultOutput: z.toJSONSchema(
        AlgorithmSubmitResultOutputSchema,
      ) as Record<string, unknown>,
      AlgorithmInspectResultInput: z.toJSONSchema(
        AlgorithmInspectResultInputSchema,
      ) as Record<string, unknown>,
      AlgorithmInspectResultOutput: z.toJSONSchema(
        AlgorithmInspectResultOutputSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmReadRoiPayload: z.toJSONSchema(
        WorkerAlgorithmReadRoiPayloadSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmReadRoiData: z.toJSONSchema(
        WorkerAlgorithmReadRoiDataSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmReadRoiRequest: z.toJSONSchema(
        WorkerAlgorithmReadRoiRequestSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmReadRoiResponse: z.toJSONSchema(
        WorkerAlgorithmReadRoiResponseSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskPayload: z.toJSONSchema(
        WorkerAlgorithmApplyMaskPayloadSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskData: z.toJSONSchema(
        WorkerAlgorithmApplyMaskDataSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskRequest: z.toJSONSchema(
        WorkerAlgorithmApplyMaskRequestSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskResponse: z.toJSONSchema(
        WorkerAlgorithmApplyMaskResponseSchema,
      ) as Record<string, unknown>,
      ExportFormat: z.toJSONSchema(ExportFormatSchema) as Record<string, unknown>,
      ExportApprovalStatus: z.toJSONSchema(ExportApprovalStatusSchema) as Record<
        string,
        unknown
      >,
      ExportFileEntry: z.toJSONSchema(ExportFileEntrySchema) as Record<
        string,
        unknown
      >,
      ExportNiftiInput: z.toJSONSchema(ExportNiftiInputSchema) as Record<
        string,
        unknown
      >,
      NiftiLabelManifest: z.toJSONSchema(NiftiLabelManifestSchema) as Record<
        string,
        unknown
      >,
      ExportNiftiOutput: z.toJSONSchema(ExportNiftiOutputSchema) as Record<
        string,
        unknown
      >,
      ExportSegInput: z.toJSONSchema(ExportSegInputSchema) as Record<
        string,
        unknown
      >,
      DicomSegExportManifest: z.toJSONSchema(
        DicomSegExportManifestSchema,
      ) as Record<string, unknown>,
      ExportSegOutput: z.toJSONSchema(ExportSegOutputSchema) as Record<
        string,
        unknown
      >,
      ExportMeshInput: z.toJSONSchema(ExportMeshInputSchema) as Record<
        string,
        unknown
      >,
      FormalSurfaceSimplificationMetrics: z.toJSONSchema(
        FormalSurfaceSimplificationMetricsSchema,
      ) as Record<string, unknown>,
      FormalSurfaceExportManifest: z.toJSONSchema(
        FormalSurfaceExportManifestSchema,
      ) as Record<string, unknown>,
      ExportMeshOutput: z.toJSONSchema(ExportMeshOutputSchema) as Record<
        string,
        unknown
      >,
      ExportBundleRecord: z.toJSONSchema(ExportBundleRecordSchema) as Record<
        string,
        unknown
      >,
      ExportInspectInput: z.toJSONSchema(ExportInspectInputSchema) as Record<
        string,
        unknown
      >,
      ExportInspectOutput: z.toJSONSchema(ExportInspectOutputSchema) as Record<
        string,
        unknown
      >,
      WorkerExportNiftiPayload: z.toJSONSchema(
        WorkerExportNiftiPayloadSchema,
      ) as Record<string, unknown>,
      WorkerExportNiftiData: z.toJSONSchema(
        WorkerExportNiftiDataSchema,
      ) as Record<string, unknown>,
      WorkerExportNiftiRequest: z.toJSONSchema(
        WorkerExportNiftiRequestSchema,
      ) as Record<string, unknown>,
      WorkerExportNiftiResponse: z.toJSONSchema(
        WorkerExportNiftiResponseSchema,
      ) as Record<string, unknown>,
      WorkerExportSegPayload: z.toJSONSchema(
        WorkerExportSegPayloadSchema,
      ) as Record<string, unknown>,
      WorkerExportSegData: z.toJSONSchema(WorkerExportSegDataSchema) as Record<
        string,
        unknown
      >,
      WorkerExportSegRequest: z.toJSONSchema(
        WorkerExportSegRequestSchema,
      ) as Record<string, unknown>,
      WorkerExportSegResponse: z.toJSONSchema(
        WorkerExportSegResponseSchema,
      ) as Record<string, unknown>,
      WorkerExportMeshPayload: z.toJSONSchema(
        WorkerExportMeshPayloadSchema,
      ) as Record<string, unknown>,
      WorkerExportMeshData: z.toJSONSchema(
        WorkerExportMeshDataSchema,
      ) as Record<string, unknown>,
      WorkerExportMeshRequest: z.toJSONSchema(
        WorkerExportMeshRequestSchema,
      ) as Record<string, unknown>,
      WorkerExportMeshResponse: z.toJSONSchema(
        WorkerExportMeshResponseSchema,
      ) as Record<string, unknown>,
      SceneLayoutMode: z.toJSONSchema(SceneLayoutModeSchema) as Record<
        string,
        unknown
      >,
      ScenePlane: z.toJSONSchema(ScenePlaneSchema) as Record<string, unknown>,
      SceneCamera3D: z.toJSONSchema(SceneCamera3DSchema) as Record<
        string,
        unknown
      >,
      SceneSegmentAppearance: z.toJSONSchema(
        SceneSegmentAppearanceSchema,
      ) as Record<string, unknown>,
      SceneViewportState: z.toJSONSchema(SceneViewportStateSchema) as Record<
        string,
        unknown
      >,
      ScenePinnedDigests: z.toJSONSchema(ScenePinnedDigestsSchema) as Record<
        string,
        unknown
      >,
      ScenePayload: z.toJSONSchema(ScenePayloadSchema) as Record<
        string,
        unknown
      >,
      SceneSaveInput: z.toJSONSchema(SceneSaveInputSchema) as Record<
        string,
        unknown
      >,
      SceneSaveOutput: z.toJSONSchema(SceneSaveOutputSchema) as Record<
        string,
        unknown
      >,
      SceneInspectInput: z.toJSONSchema(SceneInspectInputSchema) as Record<
        string,
        unknown
      >,
      SceneInspectOutput: z.toJSONSchema(SceneInspectOutputSchema) as Record<
        string,
        unknown
      >,
      SceneListInput: z.toJSONSchema(SceneListInputSchema) as Record<
        string,
        unknown
      >,
      SceneListItem: z.toJSONSchema(SceneListItemSchema) as Record<
        string,
        unknown
      >,
      SceneListOutput: z.toJSONSchema(SceneListOutputSchema) as Record<
        string,
        unknown
      >,
      ResearchRunStatus: z.toJSONSchema(ResearchRunStatusSchema) as Record<
        string,
        unknown
      >,
      ResearchRunBudget: z.toJSONSchema(ResearchRunBudgetSchema) as Record<
        string,
        unknown
      >,
      ResearchRunBudgetUsage: z.toJSONSchema(
        ResearchRunBudgetUsageSchema,
      ) as Record<string, unknown>,
      ResearchRunInputRevision: z.toJSONSchema(
        ResearchRunInputRevisionSchema,
      ) as Record<string, unknown>,
      ResearchRunObservationRef: z.toJSONSchema(
        ResearchRunObservationRefSchema,
      ) as Record<string, unknown>,
      ResearchRunToolAuthorization: z.toJSONSchema(
        ResearchRunToolAuthorizationSchema,
      ) as Record<string, unknown>,
      ResearchRunReviewSummary: z.toJSONSchema(
        ResearchRunReviewSummarySchema,
      ) as Record<string, unknown>,
      ResearchRunLinkedJob: z.toJSONSchema(
        ResearchRunLinkedJobSchema,
      ) as Record<string, unknown>,
      ResearchRunPreservedOutputs: z.toJSONSchema(
        ResearchRunPreservedOutputsSchema,
      ) as Record<string, unknown>,
      ResearchRunRecord: z.toJSONSchema(ResearchRunRecordSchema) as Record<
        string,
        unknown
      >,
      ResearchRunEventRecord: z.toJSONSchema(
        ResearchRunEventRecordSchema,
      ) as Record<string, unknown>,
      ResearchRunSnapshotData: z.toJSONSchema(
        ResearchRunSnapshotDataSchema,
      ) as Record<string, unknown>,
      RunSseEventEnvelope: z.toJSONSchema(RunSseEventEnvelopeSchema) as Record<
        string,
        unknown
      >,
      RunSseResyncSnapshot: z.toJSONSchema(
        RunSseResyncSnapshotSchema,
      ) as Record<string, unknown>,
      RunCreateInput: z.toJSONSchema(RunCreateInputSchema) as Record<
        string,
        unknown
      >,
      RunCreateOutput: z.toJSONSchema(RunCreateOutputSchema) as Record<
        string,
        unknown
      >,
      RunRecordStepInput: z.toJSONSchema(RunRecordStepInputSchema) as Record<
        string,
        unknown
      >,
      RunRecordStepOutput: z.toJSONSchema(RunRecordStepOutputSchema) as Record<
        string,
        unknown
      >,
      RunCompleteInput: z.toJSONSchema(RunCompleteInputSchema) as Record<
        string,
        unknown
      >,
      RunCompleteOutput: z.toJSONSchema(RunCompleteOutputSchema) as Record<
        string,
        unknown
      >,
      RunCancelInput: z.toJSONSchema(RunCancelInputSchema) as Record<
        string,
        unknown
      >,
      RunCancelOutput: z.toJSONSchema(RunCancelOutputSchema) as Record<
        string,
        unknown
      >,
      RunInspectInput: z.toJSONSchema(RunInspectInputSchema) as Record<
        string,
        unknown
      >,
      RunInspectOutput: z.toJSONSchema(RunInspectOutputSchema) as Record<
        string,
        unknown
      >,
      RunListInput: z.toJSONSchema(RunListInputSchema) as Record<
        string,
        unknown
      >,
      RunListOutput: z.toJSONSchema(RunListOutputSchema) as Record<
        string,
        unknown
      >,
      RunListEventsInput: z.toJSONSchema(RunListEventsInputSchema) as Record<
        string,
        unknown
      >,
      RunListEventsOutput: z.toJSONSchema(RunListEventsOutputSchema) as Record<
        string,
        unknown
      >,
      ResearchRunSequenceRange: z.toJSONSchema(
        ResearchRunSequenceRangeSchema,
      ) as Record<string, unknown>,
      ResearchRunEvidencePinMode: z.toJSONSchema(
        ResearchRunEvidencePinModeSchema,
      ) as Record<string, unknown>,
      ResearchRunEvidenceDimensions: z.toJSONSchema(
        ResearchRunEvidenceDimensionsSchema,
      ) as Record<string, unknown>,
      ResearchRunEvidenceSpatialMapping: z.toJSONSchema(
        ResearchRunEvidenceSpatialMappingSchema,
      ) as Record<string, unknown>,
      ResearchRunReconstructionRecipe: z.toJSONSchema(
        ResearchRunReconstructionRecipeSchema,
      ) as Record<string, unknown>,
      ResearchRunEvidenceCost: z.toJSONSchema(
        ResearchRunEvidenceCostSchema,
      ) as Record<string, unknown>,
      ResearchRunEvidenceAnomaly: z.toJSONSchema(
        ResearchRunEvidenceAnomalySchema,
      ) as Record<string, unknown>,
      ResearchRunPinnedAsset: z.toJSONSchema(
        ResearchRunPinnedAssetSchema,
      ) as Record<string, unknown>,
      ResearchRunObservationEvidence: z.toJSONSchema(
        ResearchRunObservationEvidenceSchema,
      ) as Record<string, unknown>,
      ResearchRunObservationLedger: z.toJSONSchema(
        ResearchRunObservationLedgerSchema,
      ) as Record<string, unknown>,
      ResearchRunArchivedOutputArtifact: z.toJSONSchema(
        ResearchRunArchivedOutputArtifactSchema,
      ) as Record<string, unknown>,
      ResearchRunVerdictSnapshot: z.toJSONSchema(
        ResearchRunVerdictSnapshotSchema,
      ) as Record<string, unknown>,
      ResearchRunArchiveStepRecord: z.toJSONSchema(
        ResearchRunArchiveStepRecordSchema,
      ) as Record<string, unknown>,
      ResearchRunArchiveCostSummary: z.toJSONSchema(
        ResearchRunArchiveCostSummarySchema,
      ) as Record<string, unknown>,
      ResearchRunManifestPayload: z.toJSONSchema(
        ResearchRunManifestPayloadSchema,
      ) as Record<string, unknown>,
      RunArchiveInput: z.toJSONSchema(RunArchiveInputSchema) as Record<
        string,
        unknown
      >,
      RunArchiveOutput: z.toJSONSchema(RunArchiveOutputSchema) as Record<
        string,
        unknown
      >,
      ReplayMissingEvidenceReason: z.toJSONSchema(
        ReplayMissingEvidenceReasonSchema,
      ) as Record<string, unknown>,
      ResearchRunReplayEvidenceItem: z.toJSONSchema(
        ResearchRunReplayEvidenceItemSchema,
      ) as Record<string, unknown>,
      ResearchRunReplayArtifactItem: z.toJSONSchema(
        ResearchRunReplayArtifactItemSchema,
      ) as Record<string, unknown>,
      ResearchRunReplaySideEffects: z.toJSONSchema(
        ResearchRunReplaySideEffectsSchema,
      ) as Record<string, unknown>,
      RunReplayInput: z.toJSONSchema(RunReplayInputSchema) as Record<
        string,
        unknown
      >,
      RunReplayOutput: z.toJSONSchema(RunReplayOutputSchema) as Record<
        string,
        unknown
      >,
      RecomputeComparisonStatus: z.toJSONSchema(
        RecomputeComparisonStatusSchema,
      ) as Record<string, unknown>,
      ResearchRunRecomputeMetricDiff: z.toJSONSchema(
        ResearchRunRecomputeMetricDiffSchema,
      ) as Record<string, unknown>,
      ResearchRunRecomputeStepComparison: z.toJSONSchema(
        ResearchRunRecomputeStepComparisonSchema,
      ) as Record<string, unknown>,
      RunRecomputeInput: z.toJSONSchema(RunRecomputeInputSchema) as Record<
        string,
        unknown
      >,
      RunRecomputeOutput: z.toJSONSchema(RunRecomputeOutputSchema) as Record<
        string,
        unknown
      >,
      ProjectPackageManifest: z.toJSONSchema(
        ProjectPackageManifestSchema,
      ) as Record<string, unknown>,
      ProjectExportInput: z.toJSONSchema(ProjectExportInputSchema) as Record<
        string,
        unknown
      >,
      ProjectExportOutput: z.toJSONSchema(ProjectExportOutputSchema) as Record<
        string,
        unknown
      >,
      ProjectExportBundleRecord: z.toJSONSchema(
        ProjectExportBundleRecordSchema,
      ) as Record<string, unknown>,
      ProjectInspectExportInput: z.toJSONSchema(
        ProjectInspectExportInputSchema,
      ) as Record<string, unknown>,
      ProjectInspectExportOutput: z.toJSONSchema(
        ProjectInspectExportOutputSchema,
      ) as Record<string, unknown>,
      ProjectBundleVerifyReport: z.toJSONSchema(
        ProjectBundleVerifyReportSchema,
      ) as Record<string, unknown>,
      ProjectImportInput: z.toJSONSchema(ProjectImportInputSchema) as Record<
        string,
        unknown
      >,
      ProjectImportOutput: z.toJSONSchema(ProjectImportOutputSchema) as Record<
        string,
        unknown
      >,
      ProjectImportProvenanceRecord: z.toJSONSchema(
        ProjectImportProvenanceRecordSchema,
      ) as Record<string, unknown>,
      ProjectInspectImportProvenanceInput: z.toJSONSchema(
        ProjectInspectImportProvenanceInputSchema,
      ) as Record<string, unknown>,
      ProjectInspectImportProvenanceOutput: z.toJSONSchema(
        ProjectInspectImportProvenanceOutputSchema,
      ) as Record<string, unknown>,
      ExecAuthorizationStatus: z.toJSONSchema(
        ExecAuthorizationStatusSchema,
      ) as Record<string, unknown>,
      ExecDecision: z.toJSONSchema(ExecDecisionSchema) as Record<
        string,
        unknown
      >,
      ExecWriteIntent: z.toJSONSchema(ExecWriteIntentSchema) as Record<
        string,
        unknown
      >,
      ExecExpectedOutputKind: z.toJSONSchema(
        ExecExpectedOutputKindSchema,
      ) as Record<string, unknown>,
      ExecExecutorAvailability: z.toJSONSchema(
        ExecExecutorAvailabilitySchema,
      ) as Record<string, unknown>,
      ExecExecutionOutcome: z.toJSONSchema(
        ExecExecutionOutcomeSchema,
      ) as Record<string, unknown>,
      ExecEnvironmentLock: z.toJSONSchema(ExecEnvironmentLockSchema) as Record<
        string,
        unknown
      >,
      ExecPinnedInputRevisionInput: z.toJSONSchema(
        ExecPinnedInputRevisionInputSchema,
      ) as Record<string, unknown>,
      ExecPinnedInputRevision: z.toJSONSchema(
        ExecPinnedInputRevisionSchema,
      ) as Record<string, unknown>,
      ExecInputScopeInput: z.toJSONSchema(ExecInputScopeInputSchema) as Record<
        string,
        unknown
      >,
      ExecInputScope: z.toJSONSchema(ExecInputScopeSchema) as Record<
        string,
        unknown
      >,
      ExecResourceBudget: z.toJSONSchema(ExecResourceBudgetSchema) as Record<
        string,
        unknown
      >,
      ExecExpectedOutputs: z.toJSONSchema(ExecExpectedOutputsSchema) as Record<
        string,
        unknown
      >,
      ExecExecutorStatus: z.toJSONSchema(ExecExecutorStatusSchema) as Record<
        string,
        unknown
      >,
      ExecExecutionReceipt: z.toJSONSchema(
        ExecExecutionReceiptSchema,
      ) as Record<string, unknown>,
      ExecAuthorizationCard: z.toJSONSchema(
        ExecAuthorizationCardSchema,
      ) as Record<string, unknown>,
      ExecRequestAuthorizationInput: z.toJSONSchema(
        ExecRequestAuthorizationInputSchema,
      ) as Record<string, unknown>,
      ExecRequestAuthorizationOutput: z.toJSONSchema(
        ExecRequestAuthorizationOutputSchema,
      ) as Record<string, unknown>,
      ExecDecideAuthorizationInput: z.toJSONSchema(
        ExecDecideAuthorizationInputSchema,
      ) as Record<string, unknown>,
      ExecDecideAuthorizationOutput: z.toJSONSchema(
        ExecDecideAuthorizationOutputSchema,
      ) as Record<string, unknown>,
      ExecInspectAuthorizationInput: z.toJSONSchema(
        ExecInspectAuthorizationInputSchema,
      ) as Record<string, unknown>,
      ExecInspectAuthorizationOutput: z.toJSONSchema(
        ExecInspectAuthorizationOutputSchema,
      ) as Record<string, unknown>,
      ExecListAuthorizationsInput: z.toJSONSchema(
        ExecListAuthorizationsInputSchema,
      ) as Record<string, unknown>,
      ExecListAuthorizationsOutput: z.toJSONSchema(
        ExecListAuthorizationsOutputSchema,
      ) as Record<string, unknown>,
      ExecRunInput: z.toJSONSchema(ExecRunInputSchema) as Record<
        string,
        unknown
      >,
      ExecRunOutput: z.toJSONSchema(ExecRunOutputSchema) as Record<
        string,
        unknown
      >,
      ExecGetAvailabilityInput: z.toJSONSchema(
        ExecGetAvailabilityInputSchema,
      ) as Record<string, unknown>,
      ExecGetAvailabilityOutput: z.toJSONSchema(
        ExecGetAvailabilityOutputSchema,
      ) as Record<string, unknown>,
      ExecCancelInput: z.toJSONSchema(ExecCancelInputSchema) as Record<
        string,
        unknown
      >,
      ExecCancelOutput: z.toJSONSchema(ExecCancelOutputSchema) as Record<
        string,
        unknown
      >,
      WorkspaceBackupManifest: z.toJSONSchema(
        WorkspaceBackupManifestSchema,
      ) as Record<string, unknown>,
      WorkspaceBackupVerifyReport: z.toJSONSchema(
        WorkspaceBackupVerifyReportSchema,
      ) as Record<string, unknown>,
      WorkspaceBackupInput: z.toJSONSchema(WorkspaceBackupInputSchema) as Record<
        string,
        unknown
      >,
      WorkspaceBackupOutput: z.toJSONSchema(
        WorkspaceBackupOutputSchema,
      ) as Record<string, unknown>,
      WorkspaceBackupRecord: z.toJSONSchema(
        WorkspaceBackupRecordSchema,
      ) as Record<string, unknown>,
      WorkspaceInspectBackupInput: z.toJSONSchema(
        WorkspaceInspectBackupInputSchema,
      ) as Record<string, unknown>,
      WorkspaceInspectBackupOutput: z.toJSONSchema(
        WorkspaceInspectBackupOutputSchema,
      ) as Record<string, unknown>,
      WorkspaceRestoreInput: z.toJSONSchema(
        WorkspaceRestoreInputSchema,
      ) as Record<string, unknown>,
      WorkspaceRestoreOutput: z.toJSONSchema(
        WorkspaceRestoreOutputSchema,
      ) as Record<string, unknown>,
      ObservationBundleBudget: z.toJSONSchema(
        ObservationBundleBudgetSchema,
      ) as Record<string, unknown>,
      ObservationBundleItemInput: z.toJSONSchema(
        ObservationBundleItemInputSchema,
      ) as Record<string, unknown>,
      ObservationBundleInput: z.toJSONSchema(
        ObservationBundleInputSchema,
      ) as Record<string, unknown>,
      ObservationBundleItemResult: z.toJSONSchema(
        ObservationBundleItemResultSchema,
      ) as Record<string, unknown>,
      ObservationBundleMissingItem: z.toJSONSchema(
        ObservationBundleMissingItemSchema,
      ) as Record<string, unknown>,
      ObservationBundleFillInSpec: z.toJSONSchema(
        ObservationBundleFillInSpecSchema,
      ) as Record<string, unknown>,
      ObservationBundleMetrics: z.toJSONSchema(
        ObservationBundleMetricsSchema,
      ) as Record<string, unknown>,
      VerificationEvidenceBundle: z.toJSONSchema(
        VerificationEvidenceBundleSchema,
      ) as Record<string, unknown>,
      ObservationBundleOutput: z.toJSONSchema(
        ObservationBundleOutputSchema,
      ) as Record<string, unknown>,
      CasePackageSourceKind: z.toJSONSchema(
        CasePackageSourceKindSchema,
      ) as Record<string, unknown>,
      CasePackageCacheStatus: z.toJSONSchema(
        CasePackageCacheStatusSchema,
      ) as Record<string, unknown>,
      CaseSeriesKey: z.toJSONSchema(CaseSeriesKeySchema) as Record<
        string,
        unknown
      >,
      CaseSeriesStepStatus: z.toJSONSchema(
        CaseSeriesStepStatusSchema,
      ) as Record<string, unknown>,
      CasePackageError: z.toJSONSchema(CasePackageErrorSchema) as Record<
        string,
        unknown
      >,
      CaseSeriesProgress: z.toJSONSchema(CaseSeriesProgressSchema) as Record<
        string,
        unknown
      >,
      CasePackageProgress: z.toJSONSchema(CasePackageProgressSchema) as Record<
        string,
        unknown
      >,
      CasePackageCounts: z.toJSONSchema(CasePackageCountsSchema) as Record<
        string,
        unknown
      >,
      CasePackageReferenceMetric: z.toJSONSchema(
        CasePackageReferenceMetricSchema,
      ) as Record<string, unknown>,
      CasePackageInitialDisplayScene: z.toJSONSchema(
        CasePackageInitialDisplaySceneSchema,
      ) as Record<string, unknown>,
      CasePackageSummary: z.toJSONSchema(CasePackageSummarySchema) as Record<
        string,
        unknown
      >,
      CasePackageDetail: z.toJSONSchema(CasePackageDetailSchema) as Record<
        string,
        unknown
      >,
      CasePackageActionKind: z.toJSONSchema(
        CasePackageActionKindSchema,
      ) as Record<string, unknown>,
      CasePackagePrepareRequest: z.toJSONSchema(
        CasePackagePrepareRequestSchema,
      ) as Record<string, unknown>,
      CasePackageRetryRequest: z.toJSONSchema(
        CasePackageRetryRequestSchema,
      ) as Record<string, unknown>,
      CasePackageListData: z.toJSONSchema(CasePackageListDataSchema) as Record<
        string,
        unknown
      >,
      CasePackageListResponse: z.toJSONSchema(
        CasePackageListResponseSchema,
      ) as Record<string, unknown>,
      CasePackageDetailResponse: z.toJSONSchema(
        CasePackageDetailResponseSchema,
      ) as Record<string, unknown>,
      CasePackageActionData: z.toJSONSchema(
        CasePackageActionDataSchema,
      ) as Record<string, unknown>,
      CasePackageActionResponse: z.toJSONSchema(
        CasePackageActionResponseSchema,
      ) as Record<string, unknown>,
      ProjectCaseSetupStatus: z.toJSONSchema(
        ProjectCaseSetupStatusSchema,
      ) as Record<string, unknown>,
      ProjectCaseOriginError: z.toJSONSchema(
        ProjectCaseOriginErrorSchema,
      ) as Record<string, unknown>,
      ProjectCaseOrigin: z.toJSONSchema(
        ProjectCaseOriginSchema,
      ) as Record<string, unknown>,
      CasePackageInstantiateRequest: z.toJSONSchema(
        CasePackageInstantiateRequestSchema,
      ) as Record<string, unknown>,
      CasePackageInstantiateData: z.toJSONSchema(
        CasePackageInstantiateDataSchema,
      ) as Record<string, unknown>,
      CasePackageInstantiateResponse: z.toJSONSchema(
        CasePackageInstantiateResponseSchema,
      ) as Record<string, unknown>,
      ResumeDraftStatus: z.toJSONSchema(
        ResumeDraftStatusSchema,
      ) as Record<string, unknown>,
      WorkspaceResumeRecord: z.toJSONSchema(
        WorkspaceResumeRecordSchema,
      ) as Record<string, unknown>,
      WorkspaceResumeRecordPutRequest: z.toJSONSchema(
        WorkspaceResumeRecordPutRequestSchema,
      ) as Record<string, unknown>,
      WorkspaceResumeRecordListData: z.toJSONSchema(
        WorkspaceResumeRecordListDataSchema,
      ) as Record<string, unknown>,
      WorkspaceResumeRecordListResponse: z.toJSONSchema(
        WorkspaceResumeRecordListResponseSchema,
      ) as Record<string, unknown>,
      WorkspaceResumeRecordPutResponse: z.toJSONSchema(
        WorkspaceResumeRecordPutResponseSchema,
      ) as Record<string, unknown>,
      AlgorithmPredictionStatus: z.toJSONSchema(
        AlgorithmPredictionStatusSchema,
      ) as Record<string, unknown>,
      CoreMeasuredSegmentSummary: z.toJSONSchema(
        CoreMeasuredSegmentSummarySchema,
      ) as Record<string, unknown>,
      AlgorithmSubmitSegmentEntry: z.toJSONSchema(
        AlgorithmSubmitSegmentEntrySchema,
      ) as Record<string, unknown>,
      AlgorithmSubmitMaskSetPayload: z.toJSONSchema(
        AlgorithmSubmitMaskSetPayloadSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskSetSegmentInput: z.toJSONSchema(
        WorkerAlgorithmApplyMaskSetSegmentInputSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskSetPayload: z.toJSONSchema(
        WorkerAlgorithmApplyMaskSetPayloadSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskSetData: z.toJSONSchema(
        WorkerAlgorithmApplyMaskSetDataSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskSetRequest: z.toJSONSchema(
        WorkerAlgorithmApplyMaskSetRequestSchema,
      ) as Record<string, unknown>,
      WorkerAlgorithmApplyMaskSetResponse: z.toJSONSchema(
        WorkerAlgorithmApplyMaskSetResponseSchema,
      ) as Record<string, unknown>,
      AiProviderBackendId: z.toJSONSchema(
        AiProviderBackendIdSchema,
      ) as Record<string, unknown>,
      AiComputeDevice: z.toJSONSchema(AiComputeDeviceSchema) as Record<
        string,
        unknown
      >,
      AiSegmentationResultMode: z.toJSONSchema(
        AiSegmentationResultModeSchema,
      ) as Record<string, unknown>,
      AiPromptItem: z.toJSONSchema(AiPromptItemSchema) as Record<
        string,
        unknown
      >,
      AiModelPreset: z.toJSONSchema(AiModelPresetSchema) as Record<
        string,
        unknown
      >,
      AiModelPresetPatch: z.toJSONSchema(AiModelPresetPatchSchema) as Record<
        string,
        unknown
      >,
      AiModelConfig: z.toJSONSchema(AiModelConfigSchema) as Record<
        string,
        unknown
      >,
      AiDatasetWeightCheck: z.toJSONSchema(
        AiDatasetWeightCheckSchema,
      ) as Record<string, unknown>,
      AiModelCatalogEntry: z.toJSONSchema(AiModelCatalogEntrySchema) as Record<
        string,
        unknown
      >,
      AiBackendOption: z.toJSONSchema(AiBackendOptionSchema) as Record<
        string,
        unknown
      >,
      AiProviderDescriptor: z.toJSONSchema(
        AiProviderDescriptorSchema,
      ) as Record<string, unknown>,
      AiRuntimeSummary: z.toJSONSchema(AiRuntimeSummarySchema) as Record<
        string,
        unknown
      >,
      AiListModelsInput: z.toJSONSchema(AiListModelsInputSchema) as Record<
        string,
        unknown
      >,
      AiListModelsOutput: z.toJSONSchema(AiListModelsOutputSchema) as Record<
        string,
        unknown
      >,
      AiConfigureModelsInput: z.toJSONSchema(
        AiConfigureModelsInputSchema,
      ) as Record<string, unknown>,
      AiConfigureModelsOutput: z.toJSONSchema(
        AiConfigureModelsOutputSchema,
      ) as Record<string, unknown>,
      AiPrepareWeightsInput: z.toJSONSchema(
        AiPrepareWeightsInputSchema,
      ) as Record<string, unknown>,
      AiPrepareWeightsOutput: z.toJSONSchema(
        AiPrepareWeightsOutputSchema,
      ) as Record<string, unknown>,
      AiRunSegmentationInput: z.toJSONSchema(
        AiRunSegmentationInputSchema,
      ) as Record<string, unknown>,
      AiRunSegmentationOutput: z.toJSONSchema(
        AiRunSegmentationOutputSchema,
      ) as Record<string, unknown>,
      DicomSourceSegmentationType: z.toJSONSchema(
        DicomSourceSegmentationTypeSchema,
      ) as Record<string, unknown>,
      MorphologyOperationKind: z.toJSONSchema(
        MorphologyOperationKindSchema,
      ) as Record<string, unknown>,
      FillHolesMode: z.toJSONSchema(FillHolesModeSchema) as Record<
        string,
        unknown
      >,
      SegmentationMorphologyInput: z.toJSONSchema(
        SegmentationMorphologyInputSchema,
      ) as Record<string, unknown>,
      SegmentationMorphologyOutput: z.toJSONSchema(
        SegmentationMorphologyOutputSchema,
      ) as Record<string, unknown>,
      FilterIslandsMode: z.toJSONSchema(FilterIslandsModeSchema) as Record<
        string,
        unknown
      >,
      FilterIslandsConnectivity: z.toJSONSchema(
        FilterIslandsConnectivitySchema,
      ) as Record<string, unknown>,
      SegmentationFilterIslandsInput: z.toJSONSchema(
        SegmentationFilterIslandsInputSchema,
      ) as Record<string, unknown>,
      SegmentationFilterIslandsOutput: z.toJSONSchema(
        SegmentationFilterIslandsOutputSchema,
      ) as Record<string, unknown>,
      InterpolateAxis: z.toJSONSchema(InterpolateAxisSchema) as Record<
        string,
        unknown
      >,
      SegmentationInterpolateInput: z.toJSONSchema(
        SegmentationInterpolateInputSchema,
      ) as Record<string, unknown>,
      SegmentationInterpolateOutput: z.toJSONSchema(
        SegmentationInterpolateOutputSchema,
      ) as Record<string, unknown>,
      RegionGrowMethod: z.toJSONSchema(RegionGrowMethodSchema) as Record<
        string,
        unknown
      >,
      RegionGrowCombineMode: z.toJSONSchema(
        RegionGrowCombineModeSchema,
      ) as Record<string, unknown>,
      SegmentationRegionGrowInput: z.toJSONSchema(
        SegmentationRegionGrowInputSchema,
      ) as Record<string, unknown>,
      SegmentationRegionGrowOutput: z.toJSONSchema(
        SegmentationRegionGrowOutputSchema,
      ) as Record<string, unknown>,
      RegistrationTransformType: z.toJSONSchema(
        RegistrationTransformTypeSchema,
      ) as Record<string, unknown>,
      RegistrationPayload: z.toJSONSchema(RegistrationPayloadSchema) as Record<
        string,
        unknown
      >,
      SpatialRegisterInput: z.toJSONSchema(
        SpatialRegisterInputSchema,
      ) as Record<string, unknown>,
      SpatialRegisterOutput: z.toJSONSchema(
        SpatialRegisterOutputSchema,
      ) as Record<string, unknown>,
      RegistrationHandedness: z.toJSONSchema(
        RegistrationHandednessSchema,
      ) as Record<string, unknown>,
      RegistrationSourceMethod: z.toJSONSchema(
        RegistrationSourceMethodSchema,
      ) as Record<string, unknown>,
      SpatialImportFlirtRegistrationInput: z.toJSONSchema(
        SpatialImportFlirtRegistrationInputSchema,
      ) as Record<string, unknown>,
      SpatialImportFlirtRegistrationOutput: z.toJSONSchema(
        SpatialImportFlirtRegistrationOutputSchema,
      ) as Record<string, unknown>,
      ExportVolumeNiftiInput: z.toJSONSchema(
        ExportVolumeNiftiInputSchema,
      ) as Record<string, unknown>,
      ExportVolumeNiftiOutput: z.toJSONSchema(
        ExportVolumeNiftiOutputSchema,
      ) as Record<string, unknown>,
      VolumeNiftiExportManifest: z.toJSONSchema(
        VolumeNiftiExportManifestSchema,
      ) as Record<string, unknown>,
      WorkerExportVolumeNiftiPayload: z.toJSONSchema(
        WorkerExportVolumeNiftiPayloadSchema,
      ) as Record<string, unknown>,
      WorkerExportVolumeNiftiData: z.toJSONSchema(
        WorkerExportVolumeNiftiDataSchema,
      ) as Record<string, unknown>,
      WorkerExportVolumeNiftiRequest: z.toJSONSchema(
        WorkerExportVolumeNiftiRequestSchema,
      ) as Record<string, unknown>,
      WorkerExportVolumeNiftiResponse: z.toJSONSchema(
        WorkerExportVolumeNiftiResponseSchema,
      ) as Record<string, unknown>,
      VascularTerritorySegmentMetric: z.toJSONSchema(
        VascularTerritorySegmentMetricSchema,
      ) as Record<string, unknown>,
      VascularCenterlineResult: z.toJSONSchema(
        VascularCenterlineResultSchema,
      ) as Record<string, unknown>,
      VascularTerritoryMeasurementPayload: z.toJSONSchema(
        VascularTerritoryMeasurementPayloadSchema,
      ) as Record<string, unknown>,
      VascularTerritoryInput: z.toJSONSchema(
        VascularTerritoryInputSchema,
      ) as Record<string, unknown>,
      VascularTerritoryOutput: z.toJSONSchema(
        VascularTerritoryOutputSchema,
      ) as Record<string, unknown>,
    },
  }
}

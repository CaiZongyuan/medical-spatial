import {
  AI_CONFIGURE_MODELS_OP_ID,
  AI_LIST_MODELS_OP_ID,
  AI_PREPARE_WEIGHTS_OP_ID,
  AI_RUN_SEGMENTATION_OP_ID,
  type AiConfigureModelsInput,
  type AiConfigureModelsOutput,
  AiConfigureModelsOutputSchema,
  type AiListModelsInput,
  type AiListModelsOutput,
  AiListModelsOutputSchema,
  type AiPrepareWeightsInput,
  type AiPrepareWeightsOutput,
  AiPrepareWeightsOutputSchema,
  type AiRunSegmentationInput,
  type AiRunSegmentationOutput,
  AiRunSegmentationOutputSchema,
  type AiSegmentationResultMode,
  type AlgorithmInspectResultOutput,
  AlgorithmInspectResultOutputSchema,
  type AlgorithmMaskDeltaSummary,
  type AlgorithmMaskFormat,
  type AlgorithmMeasurementPayload,
  type AlgorithmReadRoiInputOutput,
  AlgorithmReadRoiInputOutputSchema,
  type AlgorithmResultType,
  type AlgorithmSubmitMaskPayload,
  type AlgorithmSubmitMeasurementPayload,
  type AlgorithmSubmitResultOutput,
  AlgorithmSubmitResultOutputSchema,
  type AlgorithmSubmitUploadRef,
  type AnnotationCreatePointOutput,
  AnnotationCreatePointOutputSchema,
  type AnnotationPlane,
  ApiErrorResponseSchema,
  type ApplyContourOutput,
  ApplyContourOutputSchema,
  type ApplyPatchOutput,
  ApplyPatchOutputSchema,
  type ApplyStrokeOutput,
  ApplyStrokeOutputSchema,
  type ArtifactKind,
  type ArtifactListData,
  ArtifactListResponseSchema,
  type ArtifactRef,
  type ArtifactRevisionDetailData,
  ArtifactRevisionDetailResponseSchema,
  type AssetRef,
  type AsyncOperationResponse,
  AsyncOperationResponseSchema,
  type BooleanOperationKind,
  type BooleanOutputMode,
  type CallerDeclaredAlgorithmProvenance,
  type CasePackageActionData,
  type CasePackageActionKind,
  CasePackageActionResponseSchema,
  type CasePackageCacheStatus,
  type CasePackageCounts,
  type CasePackageDetail,
  CasePackageDetailResponseSchema,
  type CasePackageError,
  type CasePackageInitialDisplayScene,
  type CasePackageInstantiateData,
  type CasePackageInstantiateRequest,
  CasePackageInstantiateResponseSchema,
  type CasePackageListData,
  CasePackageListResponseSchema,
  type CasePackageProgress,
  type CasePackageReferenceMetric,
  type CasePackageSourceKind,
  type CasePackageSummary,
  type CaseSeriesKey,
  type CaseSeriesProgress,
  type CaseSeriesStepStatus,
  type ProjectCaseOrigin,
  type ProjectCaseOriginError,
  type ProjectCaseSetupStatus,
  type ResumeDraftStatus,
  type CheckpointCompactOutput,
  CheckpointCompactOutputSchema,
  type CheckpointTriggerReason,
  type ClientPatchInput,
  type CommentCancelDeliveryOutput,
  CommentCancelDeliveryOutputSchema,
  type CommentClaimDeliveryOutput,
  CommentClaimDeliveryOutputSchema,
  type CommentCreateOutput,
  CommentCreateOutputSchema,
  type CommentDeliveryStatus,
  type CommentDispatchIntent,
  type CommentEditRoiInput,
  type CommentEvidenceRef,
  type CommentInspectDeliveryOutput,
  CommentInspectDeliveryOutputSchema,
  type CommentInspectOutput,
  CommentInspectOutputSchema,
  type CommentIntent,
  type CommentListDeliveriesOutput,
  CommentListDeliveriesOutputSchema,
  type CommentListOutput,
  CommentListOutputSchema,
  type CommentObservationRef,
  type CommentReassignDeliveryOutput,
  CommentReassignDeliveryOutputSchema,
  type CommentRelocateOutput,
  CommentRelocateOutputSchema,
  type CommentReplyOutput,
  CommentReplyOutputSchema,
  type CommentResolveOutput,
  CommentResolveOutputSchema,
  type CommentSendOutput,
  CommentSendOutputSchema,
  type CommentStatus,
  type ConnectedComponentRecord,
  type SpatialAnchorInput,
  type ConnectivityRule,
  type ContourAction,
  type CoreMeasuredAlgorithmProvenance,
  type CtSliceRescaleEntry,
  CtVolumePayloadSchema,
  type DeclaredAlgorithmInputs,
  type DeclaredAlgorithmMetadata,
  type ExecAuthorizationStatus,
  type ExecCancelOutput,
  ExecCancelOutputSchema,
  type ExecDecideAuthorizationOutput,
  ExecDecideAuthorizationOutputSchema,
  type ExecDecision,
  type ExecEnvironmentLock,
  type ExecExpectedOutputs,
  type ExecGetAvailabilityOutput,
  ExecGetAvailabilityOutputSchema,
  type ExecInputScopeInput,
  type ExecInspectAuthorizationOutput,
  ExecInspectAuthorizationOutputSchema,
  type ExecListAuthorizationsOutput,
  ExecListAuthorizationsOutputSchema,
  type ExecRequestAuthorizationOutput,
  ExecRequestAuthorizationOutputSchema,
  type ExecResourceBudget,
  type ExecRunOutput,
  ExecRunOutputSchema,
  type ExecWriteIntent,
  type DicomCodedEntry,
  type DicomSourceSegmentationType,
  type DisplayLayerState,
  type FillHolesMode,
  type FilterIslandsConnectivity,
  type FilterIslandsMode,
  type InterpolateAxis,
  type MorphologyOperationKind,
  type RegionGrowCombineMode,
  type RegionGrowMethod,
  type RegistrationPayload,
  type RegistrationHandedness,
  type RegistrationSourceMethod,
  type RegistrationTransformType,
  type SegmentationFilterIslandsOutput,
  SegmentationFilterIslandsOutputSchema,
  type SegmentationInterpolateOutput,
  SegmentationInterpolateOutputSchema,
  type SegmentationMorphologyOutput,
  SegmentationMorphologyOutputSchema,
  type SegmentationRegionGrowOutput,
  SegmentationRegionGrowOutputSchema,
  type SpatialImportFlirtRegistrationOutput,
  SpatialImportFlirtRegistrationOutputSchema,
  type SpatialRegisterOutput,
  SpatialRegisterOutputSchema,
  type VascularCenterlineResult,
  type VascularTerritoryMeasurementPayload,
  type VascularTerritoryOutput,
  VascularTerritoryOutputSchema,
  type VascularTerritorySegmentMetric,
  type DraftCreateOutput,
  DraftCreateOutputSchema,
  type DraftInspectOutput,
  DraftInspectOutputSchema,
  type DraftListOutput,
  DraftListOutputSchema,
  type DraftRecord,
  type DraftRedoOutput,
  DraftRedoOutputSchema,
  type DraftStatus,
  type DraftSubmitReviewOutput,
  DraftSubmitReviewOutputSchema,
  type DraftUndoOutput,
  DraftUndoOutputSchema,
  type DicomSegExportManifest,
  type ErrorCode,
  ErrorCodeSchema,
  type ExternalAlgorithmProvenance,
  type ExportApprovalStatus,
  type ExportBundleRecord,
  type ExportFileEntry,
  type ExportFormat,
  type ExportInspectOutput,
  ExportInspectOutputSchema,
  type ExportMeshOutput,
  ExportMeshOutputSchema,
  type ExportNiftiOutput,
  ExportNiftiOutputSchema,
  type ExportSegOutput,
  ExportSegOutputSchema,
  type ExportVolumeNiftiOutput,
  ExportVolumeNiftiOutputSchema,
  type VolumeNiftiExportManifest,
  type FormalSurfaceExportManifest,
  type FormalSurfaceSimplificationMetrics,
  type HealthResponse,
  HealthResponseSchema,
  type HistoryDiffOutput,
  HistoryDiffOutputSchema,
  type HistoryRestoreOutput,
  HistoryRestoreOutputSchema,
  type ImageCropOutput,
  ImageCropOutputSchema,
  type ImageMontageOutput,
  ImageMontageOutputSchema,
  type ImageOverviewOutput,
  ImageOverviewOutputSchema,
  type ImageSampleOutput,
  ImageSampleOutputSchema,
  type ImageSliceOutput,
  ImageSliceOutputSchema,
  type JobRecord,
  type JobStatus,
  JobRecordSchema,
  type LocalBinaryPatchSpec,
  type NiftiDisplayWindow,
  type NiftiImportMaskOutput,
  NiftiImportMaskOutputSchema,
  type NiftiImportSource,
  type NiftiImportVolumeOutput,
  NiftiImportVolumeOutputSchema,
  type NiftiIntensityCalibration,
  type NiftiExportCompression,
  type NiftiExportVersion,
  type NiftiLabelManifest,
  type NiftiInspectHeaderOutput,
  NiftiInspectHeaderOutputSchema,
  type NiftiMaskSegmentInput,
  NiftiVolumePayloadSchema,
  type MontagePixelRect,
  type MontageTile,
  type MontageTileMappingLike,
  type MontagePixelToLpsResult,
  type MaskBboxXYZHalfOpen,
  type ObservationBudgetCounters,
  type ObservationBudgetExceededDetails,
  type ObservationBudgetRemaining,
  type ObservationBundleBudget,
  type ObservationBundleFillInSpec,
  type ObservationBundleInput,
  type ObservationBundleItemInput,
  type ObservationBundleItemRequest,
  type ObservationBundleItemResult,
  type ObservationBundleMetrics,
  type ObservationBundleMissingItem,
  type ObservationBundleMode,
  type ObservationBundleOutput,
  ObservationBundleOutputSchema,
  type ObservationCrop2D,
  type VerificationEvidenceBundle,
  type VerificationGateEvaluation,
  type VerificationPillarName,
  evaluateVerificationEvidenceGate,
  type ObservationNarrowingOption,
  type ObservationPlane,
  type ObservationRotateDeg,
  type ObservationRunAccounting,
  type ObservationSamplingScale,
  type ObservationUncoveredRange,
  type ObservationViewState,
  type ObservationWriteEligibilityResult,
  type ObservationWriteGrounding,
  type OverviewSegmentBbox,
  type ProviderDownsampledMapping,
  type ResearchRunObservationLedger,
  type ResearchRunObservationLedgerEntry,
  type Screenshot3DPointPromotionInput,
  type Screenshot3DPointPromotionResult,
  type VolumeOrientationMetadata,
  type OperationDescriptor,
  OperationDescriptorSchema,
  type OperationSummary,
  OperationSummarySchema,
  type OperationReceipt,
  OperationReceiptSchema,
  type PartitionPolicy,
  type PatchEncoding,
  type ProjectCreateOutput,
  ProjectCreateOutputSchema,
  type ProjectBundleVerifyReport,
  type ProjectExportBundleRecord,
  type ProjectExportOutput,
  ProjectExportOutputSchema,
  type ProjectImportDuplicateStrategy,
  type ProjectImportOutput,
  ProjectImportOutputSchema,
  type ProjectImportSource,
  type ProjectInspectExportOutput,
  ProjectInspectExportOutputSchema,
  type ProjectInspectImportProvenanceOutput,
  ProjectInspectImportProvenanceOutputSchema,
  type ProjectInspectOutput,
  ProjectInspectOutputSchema,
  type ProjectListOutput,
  ProjectListOutputSchema,
  type ProjectPackageManifest,
  PROJECT_PACKAGE_FILE_EXTENSION,
  PROJECT_PACKAGE_FORMAT_ID,
  PROJECT_PACKAGE_FORMAT_VERSION,
  PROJECT_PACKAGE_MANIFEST_PATH,
  PROJECT_PACKAGE_MEDIA_TYPE,
  type ProjectRecord,
  scanPaxTarStream,
  verifyProjectBundleManifest,
  verifyProjectBundleStream,
  WORKSPACE_BACKUP_FILE_EXTENSION,
  WORKSPACE_BACKUP_FORMAT_ID,
  WORKSPACE_BACKUP_FORMAT_VERSION,
  WORKSPACE_BACKUP_MANIFEST_PATH,
  WORKSPACE_BACKUP_MEDIA_TYPE,
  WORKSPACE_BACKUP_SQLITE_PATH,
  type WorkspaceBackupAssetEntry,
  type WorkspaceBackupExcludedTransientState,
  type WorkspaceBackupInput,
  type WorkspaceBackupInventorySummary,
  type WorkspaceBackupManifest,
  type WorkspaceBackupOutput,
  WorkspaceBackupOutputSchema,
  type WorkspaceBackupRecord,
  type WorkspaceBackupVerifyIssue,
  type WorkspaceBackupVerifyReport,
  type WorkspaceInspectBackupOutput,
  WorkspaceInspectBackupOutputSchema,
  type WorkspaceRestoreInput,
  type WorkspaceRestoreOutput,
  WorkspaceRestoreOutputSchema,
  type WorkspaceRestoreSource,
  verifyWorkspaceBackupManifest,
  verifyWorkspaceBackupStream,
  type RegularGrid,
  type RecomputeComparisonStatus,
  type ReplayMissingEvidenceReason,
  type ResearchRunArchiveCostSummary,
  type ResearchRunArchiveStepRecord,
  type ResearchRunArchivedOutputArtifact,
  type ResearchRunBudget,
  type ResearchRunBudgetUsage,
  type ResearchRunCompleteStatus,
  type ResearchRunEventKind,
  type ResearchRunEventRecord,
  type ResearchRunEvidenceAnomaly,
  type ResearchRunEvidenceCost,
  type ResearchRunEvidenceDimensions,
  type ResearchRunEvidencePinMode,
  type ResearchRunEvidenceSpatialMapping,
  type ResearchRunInputRevision,
  type ResearchRunInputRevisionInput,
  type ResearchRunLinkedJob,
  type ResearchRunManifestPayload,
  type ResearchRunObservationEvidence,
  type ResearchRunObservationRef,
  type ResearchRunPinnedAsset,
  type ResearchRunPreservedOutputs,
  type ResearchRunRecomputeMetricDiff,
  type ResearchRunRecomputeStepComparison,
  type ResearchRunReconstructionRecipe,
  type ResearchRunRecord,
  type ResearchRunReplayArtifactItem,
  type ResearchRunReplayEvidenceItem,
  type ResearchRunReplaySideEffects,
  type ResearchRunReviewSummary,
  type ResearchRunSequenceRange,
  type ResearchRunSnapshotData,
  type ResearchRunStatus,
  type ResearchRunStepStatus,
  type ResearchRunToolAuthorization,
  type ResearchRunVerdictSnapshot,
  type RunArchiveEvidenceOverride,
  type RunArchiveOutput,
  RunArchiveOutputSchema,
  type RunCancelOutput,
  RunCancelOutputSchema,
  type RunCompleteOutput,
  RunCompleteOutputSchema,
  type RunCreateOutput,
  RunCreateOutputSchema,
  type RunInspectOutput,
  RunInspectOutputSchema,
  type RunListEventsOutput,
  RunListEventsOutputSchema,
  type RunListOutput,
  RunListOutputSchema,
  type RunRecomputeOutput,
  RunRecomputeOutputSchema,
  type RunRecordStepOutput,
  RunRecordStepOutputSchema,
  type RunReplayOutput,
  RunReplayOutputSchema,
  type RunSseEventEnvelope,
  RunSseEventEnvelopeSchema,
  type RunSseResyncSnapshot,
  RunSseResyncSnapshotSchema,
  type ApprovedHeadRecord,
  type ReviewAdoptToDraftOutput,
  ReviewAdoptToDraftOutputSchema,
  type ReviewApprovalHistoryEntry,
  type ReviewApproveOutput,
  ReviewApproveOutputSchema,
  type ReviewDiffSummary,
  type ReviewEventRecord,
  type ReviewGetApprovedHeadOutput,
  ReviewGetApprovedHeadOutputSchema,
  type ReviewInspectOutput,
  ReviewInspectOutputSchema,
  type ReviewListOutput,
  ReviewListOutputSchema,
  type ReviewMode,
  type ReviewPolicy,
  type ReviewRejectOutput,
  ReviewRejectOutputSchema,
  type ReviewRequestRecord,
  type ReviewSegmentDiffEntry,
  type ReviewSetPolicyOutput,
  ReviewSetPolicyOutputSchema,
  type ReviewSubmitAsIsInput,
  type ReviewSubmitAsIsOutput,
  ReviewSubmitAsIsOutputSchema,
  type ReviewSliceDiffEntry,
  type ReviewStatus,
  type ReviewValidateCandidateOutput,
  ReviewValidateCandidateOutputSchema,
  type RgbColor,
  type SceneCamera3D,
  type SceneInspectOutput,
  SceneInspectOutputSchema,
  type SceneLayoutMode,
  type SceneListItem,
  type SceneListOutput,
  SceneListOutputSchema,
  type ScenePayload,
  type ScenePinnedDigests,
  type ScenePlane,
  type SceneSaveOutput,
  SceneSaveOutputSchema,
  type SceneSegmentAppearance,
  type SceneViewportState,
  SERVICE_PROTOCOL_VERSION,
  type SegmentationBooleanOutput,
  SegmentationBooleanOutputSchema,
  type SegmentationComponentsOutput,
  SegmentationComponentsOutputSchema,
  type SegmentationImportOutput,
  SegmentationImportOutputSchema,
  type SegmentationInspectOutput,
  SegmentationInspectOutputSchema,
  type SegmentationOperandRef,
  type SegmentationOperandSummary,
  type SegmentationOverlayOutput,
  SegmentationOverlayOutputSchema,
  type SegmentationReadMaskOutput,
  SegmentationReadMaskOutputSchema,
  type SegmentationSegmentRecord,
  type SegmentationOverlapEntry,
  type SegmentationPatchRecord,
  type SegmentPatchEntry,
  type SegmentationSourceMetadata,
  type SliceObservation,
  type SliceObservationPlaneMapping,
  type MaskReadEncoding,
  type MeasurementPayload,
  type MeshBoundsLPSTuple,
  type MeshParameters,
  type MeshPayload,
  type MeshRole,
  SURFACE_BINARY_FORMAT_VERSION,
  type SpatialCompareGridsOutput,
  SpatialCompareGridsOutputSchema,
  type DistanceDefinition,
  type DistanceDiagnostic,
  type DistanceEndpointRecord,
  type DistanceMeasurementPayload,
  type DistancePointOperand,
  type DistanceSimplificationSummary,
  type DistanceSourceProvenance,
  type DistanceStaleSource,
  type LocalCoordinateSystem,
  type PointLandmarkAnnotationPayload,
  type SpatialDistanceOutput,
  SpatialDistanceOutputSchema,
  type SpatialExplicitTransformSpec,
  type SpatialInspectDistanceOutput,
  SpatialInspectDistanceOutputSchema,
  type SpatialInspectMeshOutput,
  SpatialInspectMeshOutputSchema,
  type SpatialReconstructOutput,
  SpatialReconstructOutputSchema,
  type SpatialResampleOutput,
  SpatialResampleOutputSchema,
  type SpatialSplitByPlaneOutput,
  SpatialSplitByPlaneOutputSchema,
  type PlaneOnPlaneSide,
  type PlaneSplitSemantics,
  type SplitByPlaneOutputMode,
  type SplitConservationReport,
  type SplitHalfSummary,
  type SplitPlaneDefinition,
  type SpatialTransformPointOutput,
  SpatialTransformPointOutputSchema,
  type SurfaceDistanceApproximationMode,
  type SpatialAffineTransformStep,
  type ResampleInterpolation,
  type TransformDirection,
  type SpatialVolumeOutput,
  SpatialVolumeOutputSchema,
  type SpatialVolumeSegmentResult,
  type SseEventEnvelope,
  SseEventEnvelopeSchema,
  type SseResyncSnapshot,
  SseResyncSnapshotSchema,
  type StrokeObservationMapping,
  type StrokeOperation,
  type StudyImportOutput,
  StudyImportOutputSchema,
  type SyncOperationResponse,
  SyncOperationResponseSchema,
  type UpdateSegmentSemanticsOutput,
  UpdateSegmentSemanticsOutputSchema,
  type UploadFileResponse,
  UploadFileResponseSchema,
  type UploadFileStageData,
  type UploadSession,
  UploadSessionResponseSchema,
  type ValidationCheckItem,
  type ValidationReport,
  type Vec2,
  type Vec3,
  type ViewerSnapshotOutput,
  ViewerSnapshotOutputSchema,
  type FollowUnbindReason,
  type LiveViewSessionRecord,
  type LiveViewportSnapshot,
  type ManualTakeoverReason,
  type ViewShareAuthorizationBadge,
  type ViewShareGrant,
  type ViewShareGrantStatus,
  type ViewShareMode,
  ViewSessionResponseSchema,
  ViewShareGrantResponseSchema,
  type VolumeArrayDescriptor,
  VolumePayloadSchema,
  type VoxelDtype,
  type WorldToPixelProjection,
  type WorkspaceInspectOutput,
  WorkspaceInspectOutputSchema,
  type WorkspaceResumeRecord,
  type WorkspaceResumeRecordListData,
  WorkspaceResumeRecordListResponseSchema,
  type WorkspaceResumeRecordPutInput,
  type WorkspaceResumeRecordPutRequest,
  WorkspaceResumeRecordPutResponseSchema,
  applyProviderDownsampleMapping,
  checkObservationWriteEligibility,
  montagePixelToLps,
  pixelToLps,
  pixelToWorldLPS,
  validate3DScreenshotPointPromotion,
  worldLPSToPixel,
} from "@medical-spatial/contracts"

export {
  applyProviderDownsampleMapping,
  checkObservationWriteEligibility,
  evaluateVerificationEvidenceGate,
  montagePixelToLps,
  pixelToLps,
  pixelToWorldLPS,
  validate3DScreenshotPointPromotion,
  worldLPSToPixel,
  type ObservationBundleBudget,
  type ObservationBundleFillInSpec,
  type ObservationBundleInput,
  type ObservationBundleItemInput,
  type ObservationBundleItemRequest,
  type ObservationBundleItemResult,
  type ObservationBundleMetrics,
  type ObservationBundleMissingItem,
  type ObservationBundleMode,
  type ObservationBundleOutput,
  type VerificationEvidenceBundle,
  type VerificationGateEvaluation,
  type VerificationPillarName,
  type SliceObservation,
  type SliceObservationPlaneMapping,
  type WorldToPixelProjection,
  type ProviderDownsampledMapping,
  type MontageTileMappingLike,
  type MontagePixelToLpsResult,
  type Screenshot3DPointPromotionInput,
  type Screenshot3DPointPromotionResult,
  type ObservationWriteGrounding,
  type ObservationWriteEligibilityResult,
  type ObservationViewState,
  type ObservationSamplingScale,
  type MaskBboxXYZHalfOpen,
  type ObservationBudgetCounters,
  type ObservationBudgetRemaining,
  type ObservationRunAccounting,
  type ObservationNarrowingOption,
  type ObservationUncoveredRange,
  type ObservationBudgetExceededDetails,
  type VolumeOrientationMetadata,
  type OverviewSegmentBbox,
  type MontagePixelRect,
  type MontageTile,
  type ImageOverviewOutput,
  type ImageMontageOutput,
  type ResearchRunObservationLedger,
  type ResearchRunObservationLedgerEntry,
  type ImageSliceOutput,
  type ImageCropOutput,
  type ImageSampleOutput,
  type SegmentationOverlayOutput,
  type ViewerSnapshotOutput,
  type FollowUnbindReason,
  type LiveViewSessionRecord,
  type LiveViewportSnapshot,
  type ManualTakeoverReason,
  type ViewShareAuthorizationBadge,
  type ViewShareGrant,
  type ViewShareGrantStatus,
  type ViewShareMode,
  type DraftUndoOutput,
  type DraftRedoOutput,
  type HistoryDiffOutput,
  type HistoryRestoreOutput,
  type CheckpointCompactOutput,
  type MeasurementPayload,
  type SpatialVolumeOutput,
  type SpatialVolumeSegmentResult,
  type MeshBoundsLPSTuple,
  type MeshParameters,
  type MeshPayload,
  type MeshRole,
  type SpatialInspectMeshOutput,
  type SpatialReconstructOutput,
  type SpatialSplitByPlaneOutput,
  type DicomSourceSegmentationType,
  type FillHolesMode,
  type FilterIslandsConnectivity,
  type FilterIslandsMode,
  type InterpolateAxis,
  type MorphologyOperationKind,
  type RegionGrowCombineMode,
  type RegionGrowMethod,
  type RegistrationPayload,
  type RegistrationHandedness,
  type RegistrationSourceMethod,
  type RegistrationTransformType,
  type SegmentationFilterIslandsOutput,
  type SegmentationInterpolateOutput,
  type SegmentationMorphologyOutput,
  type SegmentationRegionGrowOutput,
  type SpatialImportFlirtRegistrationOutput,
  type SpatialRegisterOutput,
  type VascularCenterlineResult,
  type VascularTerritoryMeasurementPayload,
  type VascularTerritoryOutput,
  type VascularTerritorySegmentMetric,
  type PlaneOnPlaneSide,
  type PlaneSplitSemantics,
  type SplitByPlaneOutputMode,
  type SplitConservationReport,
  type SplitHalfSummary,
  type SplitPlaneDefinition,
  type AnnotationCreatePointOutput,
  type PointLandmarkAnnotationPayload,
  type DistanceDefinition,
  type DistanceDiagnostic,
  type DistanceEndpointRecord,
  type DistanceMeasurementPayload,
  type DistancePointOperand,
  type DistanceSimplificationSummary,
  type DistanceSourceProvenance,
  type DistanceStaleSource,
  type LocalCoordinateSystem,
  type SpatialDistanceOutput,
  type SpatialInspectDistanceOutput,
  type SurfaceDistanceApproximationMode,
  type ValidationCheckItem,
  type ValidationReport,
  type ReviewStatus,
  type ReviewMode,
  type ReviewPolicy,
  type ApprovedHeadRecord,
  type ReviewApprovalHistoryEntry,
  type ReviewEventRecord,
  type ReviewSliceDiffEntry,
  type ReviewSegmentDiffEntry,
  type ReviewDiffSummary,
  type ReviewRequestRecord,
  type ReviewValidateCandidateOutput,
  type DraftSubmitReviewOutput,
  type ReviewInspectOutput,
  type ReviewListOutput,
  type ReviewApproveOutput,
  type ReviewRejectOutput,
  type ReviewAdoptToDraftOutput,
  type ReviewGetApprovedHeadOutput,
  type ReviewSetPolicyOutput,
  type AlgorithmResultType,
  type AlgorithmMaskFormat,
  type DeclaredAlgorithmMetadata,
  type DeclaredAlgorithmInputs,
  type CallerDeclaredAlgorithmProvenance,
  type CoreMeasuredAlgorithmProvenance,
  type ExternalAlgorithmProvenance,
  type AlgorithmReadRoiInputOutput,
  type AlgorithmSubmitUploadRef,
  type AlgorithmSubmitMaskPayload,
  type AlgorithmSubmitMeasurementPayload,
  type AlgorithmMaskDeltaSummary,
  type AlgorithmMeasurementPayload,
  type AlgorithmSubmitResultOutput,
  type AlgorithmInspectResultOutput,
  type ExportFormat,
  type ExportApprovalStatus,
  type ExportFileEntry,
  type ExportBundleRecord,
  type NiftiExportCompression,
  type NiftiExportVersion,
  type NiftiLabelManifest,
  type ExportNiftiOutput,
  type ExportVolumeNiftiOutput,
  type VolumeNiftiExportManifest,
  type NiftiDisplayWindow,
  type NiftiIntensityCalibration,
  type DicomSegExportManifest,
  type ExportSegOutput,
  type FormalSurfaceSimplificationMetrics,
  type FormalSurfaceExportManifest,
  type ExportMeshOutput,
  type ExportInspectOutput,
  type ProjectPackageManifest,
  type ProjectExportOutput,
  type ProjectExportBundleRecord,
  type ProjectInspectExportOutput,
  type ProjectBundleVerifyReport,
  PROJECT_PACKAGE_FORMAT_ID,
  PROJECT_PACKAGE_FORMAT_VERSION,
  PROJECT_PACKAGE_MEDIA_TYPE,
  PROJECT_PACKAGE_FILE_EXTENSION,
  PROJECT_PACKAGE_MANIFEST_PATH,
  scanPaxTarStream,
  verifyProjectBundleManifest,
  verifyProjectBundleStream,
  WORKSPACE_BACKUP_FILE_EXTENSION,
  WORKSPACE_BACKUP_FORMAT_ID,
  WORKSPACE_BACKUP_FORMAT_VERSION,
  WORKSPACE_BACKUP_MANIFEST_PATH,
  WORKSPACE_BACKUP_MEDIA_TYPE,
  WORKSPACE_BACKUP_SQLITE_PATH,
  type WorkspaceBackupAssetEntry,
  type WorkspaceBackupExcludedTransientState,
  type WorkspaceBackupInput,
  type WorkspaceBackupInventorySummary,
  type WorkspaceBackupManifest,
  type WorkspaceBackupOutput,
  type WorkspaceBackupRecord,
  type WorkspaceBackupVerifyIssue,
  type WorkspaceBackupVerifyReport,
  type WorkspaceInspectBackupOutput,
  type WorkspaceRestoreInput,
  type WorkspaceRestoreOutput,
  type WorkspaceRestoreSource,
  type CasePackageActionData,
  type CasePackageActionKind,
  type CasePackageCacheStatus,
  type CasePackageCounts,
  type CasePackageDetail,
  type CasePackageError,
  type CasePackageInitialDisplayScene,
  type CasePackageInstantiateData,
  type CasePackageInstantiateRequest,
  type CasePackageListData,
  type CasePackageProgress,
  type CasePackageReferenceMetric,
  type CasePackageSourceKind,
  type CasePackageSummary,
  type CaseSeriesKey,
  type CaseSeriesProgress,
  type CaseSeriesStepStatus,
  type ProjectCaseOrigin,
  type ProjectCaseOriginError,
  type ProjectCaseSetupStatus,
  type ResumeDraftStatus,
  type WorkspaceResumeRecord,
  type WorkspaceResumeRecordListData,
  type WorkspaceResumeRecordPutInput,
  type WorkspaceResumeRecordPutRequest,
  verifyWorkspaceBackupManifest,
  verifyWorkspaceBackupStream,
  type SceneLayoutMode,
  type ScenePlane,
  type SceneCamera3D,
  type SceneSegmentAppearance,
  type SceneViewportState,
  type ScenePinnedDigests,
  type ScenePayload,
  type SceneSaveOutput,
  type SceneInspectOutput,
  type SceneListItem,
  type SceneListOutput,
  type RecomputeComparisonStatus,
  type ReplayMissingEvidenceReason,
  type ResearchRunArchiveCostSummary,
  type ResearchRunArchiveStepRecord,
  type ResearchRunArchivedOutputArtifact,
  type ResearchRunBudget,
  type ResearchRunBudgetUsage,
  type ResearchRunCompleteStatus,
  type ResearchRunEventKind,
  type ResearchRunEventRecord,
  type ResearchRunEvidenceAnomaly,
  type ResearchRunEvidenceCost,
  type ResearchRunEvidenceDimensions,
  type ResearchRunEvidencePinMode,
  type ResearchRunEvidenceSpatialMapping,
  type ResearchRunInputRevision,
  type ResearchRunInputRevisionInput,
  type ResearchRunLinkedJob,
  type ResearchRunManifestPayload,
  type ResearchRunObservationEvidence,
  type ResearchRunObservationRef,
  type ResearchRunPinnedAsset,
  type ResearchRunPreservedOutputs,
  type ResearchRunRecomputeMetricDiff,
  type ResearchRunRecomputeStepComparison,
  type ResearchRunReconstructionRecipe,
  type ResearchRunRecord,
  type ResearchRunReplayArtifactItem,
  type ResearchRunReplayEvidenceItem,
  type ResearchRunReplaySideEffects,
  type ResearchRunReviewSummary,
  type ResearchRunSequenceRange,
  type ResearchRunSnapshotData,
  type ResearchRunStatus,
  type ResearchRunStepStatus,
  type ResearchRunToolAuthorization,
  type ResearchRunVerdictSnapshot,
  type RunArchiveEvidenceOverride,
  type RunCreateOutput,
  type RunRecordStepOutput,
  type RunCompleteOutput,
  type RunCancelOutput,
  type RunInspectOutput,
  type RunListOutput,
  type RunListEventsOutput,
  type RunArchiveOutput,
  type RunReplayOutput,
  type RunRecomputeOutput,
  type RunSseEventEnvelope,
  type RunSseResyncSnapshot,
}

export class MedicalSpatialApiError extends Error {
  readonly code: ErrorCode
  readonly httpStatus: number
  readonly retryable: boolean
  readonly details?: Record<string, unknown>
  readonly suggestions?: string[]
  readonly operationId?: string

  constructor(params: {
    code: ErrorCode
    message: string
    httpStatus: number
    retryable: boolean
    details?: Record<string, unknown>
    suggestions?: string[]
    operationId?: string
  }) {
    super(params.message)
    this.name = "MedicalSpatialApiError"
    this.code = params.code
    this.httpStatus = params.httpStatus
    this.retryable = params.retryable
    this.details = params.details
    this.suggestions = params.suggestions
    this.operationId = params.operationId
  }

  toJSON(): Record<string, unknown> {
    return {
      ok: false,
      ...(this.operationId ? { operationId: this.operationId } : {}),
      httpStatus: this.httpStatus,
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
        retryable: this.retryable,
        ...(this.suggestions ? { suggestions: this.suggestions } : {}),
      },
    }
  }
}

export interface MedicalSpatialClientOptions {
  readonly baseUrl: string
  readonly token?: string
  readonly sessionToken?: string
  readonly origin?: string
  readonly workspaceId?: string
  readonly projectId?: string
  readonly protocolVersion?: number | string
  readonly fetch?: typeof globalThis.fetch
  readonly headers?: Record<string, string>
}

export interface WorkspaceInspectOptions {
  readonly workspaceId?: string
  readonly includeJobs?: boolean
  readonly projectLimit?: number
  readonly projectCursor?: string
  readonly signal?: AbortSignal
}

export interface CasePackageRequestOptions {
  readonly signal?: AbortSignal
}

export interface CasePackagePrepareOptions {
  readonly wait?: boolean
  readonly signal?: AbortSignal
}

export interface CasePackageRetryOptions {
  readonly clean?: boolean
  readonly wait?: boolean
  readonly signal?: AbortSignal
}

export interface CasePackageInstantiateInput {
  readonly workspaceId?: string
  readonly creationRequestKey: string
  readonly projectName?: string
  readonly resumeProjectId?: string
}

export interface ListWorkspaceResumeRecordsOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly limit?: number
  readonly signal?: AbortSignal
}

export interface SaveProjectResumeRecordOptions {
  readonly signal?: AbortSignal
}

export interface CreateProjectOptions {
  readonly name: string
  readonly projectId?: string
  readonly idempotencyKey: string
  readonly workspaceId?: string
  readonly signal?: AbortSignal
}

export interface CreateProjectResult {
  readonly workspaceId: string
  readonly projectId: string
  readonly project: ProjectRecord
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ListProjectsOptions {
  readonly workspaceId?: string
  readonly limit?: number
  readonly cursor?: string
  readonly signal?: AbortSignal
}

export interface ProjectInspectOptions {
  readonly kind?: ArtifactKind
  readonly limit?: number
  readonly cursor?: string
  readonly signal?: AbortSignal
}

export interface ProjectExportOptions {
  readonly exportId?: string
  readonly maxOutputBytes?: number
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface ProjectExportResult {
  readonly jobId: string
  readonly status: JobStatus
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: ProjectExportOutput
}

export interface ProjectExportSubmission {
  readonly jobId: string
  readonly status: JobStatus
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: ExportWaitOptions,
  ) => Promise<ProjectExportResult>
}

export interface ProjectImportOptions {
  readonly workspaceId?: string
  readonly bundleBytes?: Uint8Array | ArrayBuffer | Blob
  readonly source?: ProjectImportSource
  readonly projectId?: string
  readonly projectName?: string
  readonly duplicateStrategy?: ProjectImportDuplicateStrategy
  readonly maxImportBytes?: number
  readonly maxImportEntries?: number
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface ProjectImportResult {
  readonly data: ProjectImportOutput
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface WorkspaceBackupOptions {
  readonly workspaceId?: string
  readonly backupId?: string
  readonly maxOutputBytes?: number
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface WorkspaceBackupResult {
  readonly data: WorkspaceBackupOutput
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface WorkspaceInspectBackupOptions {
  readonly workspaceId?: string
  readonly signal?: AbortSignal
}

export interface WorkspaceRestoreOptions {
  readonly workspaceId?: string
  readonly backupBytes?: Uint8Array | ArrayBuffer
  readonly backupPath?: string
  readonly source?: WorkspaceRestoreSource
  readonly targetWorkspaceDir: string
  readonly sourceWorkspaceDir?: string
  readonly sourceQuiesced?: boolean
  readonly maxRestoreBytes?: number
  readonly maxRestoreEntries?: number
  readonly signal?: AbortSignal
}

export interface ReviewSubmitAsIsOptions {
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface ReviewSubmitAsIsResult {
  readonly data: ReviewSubmitAsIsOutput
  readonly receipt: OperationReceipt | null
  readonly replayed: boolean
}

export interface ListArtifactsOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly kind?: ArtifactKind
  readonly limit?: number
  readonly cursor?: string
  readonly signal?: AbortSignal
}

export interface GetArtifactRevisionOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly signal?: AbortSignal
}

export type ByteRangeSpec =
  | string
  | { readonly start: number; readonly end?: number }

export interface ReadAssetOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly range?: ByteRangeSpec
  readonly signal?: AbortSignal
}

export interface ReadAssetResponse {
  readonly assetId: string
  readonly workspaceId: string
  readonly projectId: string | null
  readonly status: number
  readonly mediaType: string
  readonly byteLength: number
  readonly bytes: Uint8Array
  readonly sha256: string | null
  readonly cacheStatus: string | null
  readonly contentRange: string | null
  readonly acceptRanges: string | null
}

export interface ExecuteOperationOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface WaitForJobOptions {
  readonly workspaceId?: string
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export type SseStreamItem =
  | {
      readonly kind: "event"
      readonly id: number
      readonly event: SseEventEnvelope
    }
  | {
      readonly kind: "resync"
      readonly id: number
      readonly snapshot: SseResyncSnapshot
    }

export interface ReadEventsSnapshotOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly runId?: string
  readonly afterSeq?: number
  readonly lastEventId?: number
  readonly maxEvents?: number
  readonly signal?: AbortSignal
}

export interface SubscribeEventsOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly runId?: string
  readonly afterSeq?: number
  readonly lastEventId?: number
  readonly maxEvents?: number
  readonly follow?: boolean
  readonly reconnect?: boolean
  readonly reconnectDelayMs?: number
  readonly maxReconnectAttempts?: number
  readonly onEvent?: (event: SseEventEnvelope) => void
  readonly onResync?: (snapshot: SseResyncSnapshot) => void
  readonly signal?: AbortSignal
}

export interface EventsSnapshotResult {
  readonly events: SseEventEnvelope[]
  readonly resyncs: SseResyncSnapshot[]
  readonly lastEventId: number | null
}

export type RunSseStreamItem =
  | {
      readonly kind: "event"
      readonly id: number
      readonly event: RunSseEventEnvelope
    }
  | {
      readonly kind: "resync_required"
      readonly id: number
      readonly snapshot: RunSseResyncSnapshot
    }

export interface SubscribeRunEventsOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly afterSeq?: number
  readonly lastEventId?: number
  readonly maxEvents?: number
  readonly retentionLimit?: number
  readonly follow?: boolean
  readonly reconnect?: boolean
  readonly reconnectDelayMs?: number
  readonly maxReconnectAttempts?: number
  readonly onEvent?: (event: RunSseEventEnvelope) => void
  readonly onResync?: (snapshot: RunSseResyncSnapshot) => void
  readonly signal?: AbortSignal
}

export interface ReadRunEventsSnapshotOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly afterSeq?: number
  readonly lastEventId?: number
  readonly maxEvents?: number
  readonly retentionLimit?: number
  readonly signal?: AbortSignal
}

export interface RunEventsSnapshotResult {
  readonly events: RunSseEventEnvelope[]
  readonly resyncs: RunSseResyncSnapshot[]
  readonly lastEventId: number | null
}

export interface RunCreateOptions {
  readonly runId?: string
  readonly title: string
  readonly question?: string
  readonly inputRevisions: readonly ResearchRunInputRevisionInput[]
  readonly commentId?: string
  readonly deliveryId?: string
  readonly commentGrantId?: string
  readonly budget?: Partial<ResearchRunBudget>
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface RunCreateResult extends RunCreateOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface RunRecordStepOptions {
  readonly runId: string
  readonly stepId?: string
  readonly parentStepId?: string | null
  readonly eventKind?:
    | "step.recorded"
    | "observation.recorded"
    | "job.linked"
    | "job.updated"
    | "review.linked"
    | "review.verdict_linked"
  readonly operationId: string
  readonly operationVersion?: string
  readonly stepStatus?: ResearchRunStepStatus
  readonly params?: Record<string, unknown>
  readonly inputs?: readonly ArtifactRef[]
  readonly outputs?: readonly ArtifactRef[]
  readonly receiptOperationId?: string
  readonly jobId?: string
  readonly reviewId?: string
  readonly observationRef?: ResearchRunObservationRef
  readonly durationMs?: number
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface RunRecordStepResult extends RunRecordStepOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface RunCompleteOptions {
  readonly runId: string
  readonly status?: ResearchRunCompleteStatus
  readonly terminalReason: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface RunCompleteResult extends RunCompleteOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface RunCancelOptions {
  readonly runId: string
  readonly reason: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface RunCancelResult extends RunCancelOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface RunInspectOptions {
  readonly includeEvents?: boolean
  readonly afterSeq?: number
  readonly limit?: number
  readonly signal?: AbortSignal
}

export interface RunListOptions {
  readonly status?: ResearchRunStatus
  readonly commentId?: string
  readonly deliveryId?: string
  readonly initiatorActorId?: string
  readonly limit?: number
  readonly cursor?: string
  readonly signal?: AbortSignal
}

export interface RunListEventsOptions {
  readonly afterSeq?: number
  readonly limit?: number
  readonly retentionLimit?: number
  readonly signal?: AbortSignal
}

export interface RunArchiveOptions {
  readonly runId: string
  readonly manifestArtifactId?: string
  readonly toSequence?: number
  readonly reason?: string
  readonly environmentVersion?: string
  readonly evidenceMetadata?: Readonly<Record<string, RunArchiveEvidenceOverride>>
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface RunArchiveResult extends RunArchiveOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface RunReplayOptions {
  readonly runId?: string
  readonly manifest?: ArtifactRef
  readonly manifestRevision?: number
  readonly toSequence?: number
  readonly signal?: AbortSignal
}

export interface RunRecomputeOptions {
  readonly runId?: string
  readonly manifest?: ArtifactRef
  readonly manifestRevision?: number
  readonly newRunId?: string
  readonly title?: string
  readonly reason?: string
  readonly stepIds?: readonly string[]
  readonly numericTolerance?: number
  readonly environmentVersion?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface RunRecomputeResult extends RunRecomputeOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CreateUploadSessionOptions {
  readonly workspaceId?: string
  readonly projectId: string
  readonly ttlSeconds?: number
  readonly signal?: AbortSignal
}

export interface UploadSessionFileOptions {
  readonly fileName: string
  readonly data: Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>
  readonly mediaType?: string
  readonly workspaceId?: string
  readonly projectId?: string
  readonly signal?: AbortSignal
}

export interface GetUploadSessionOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly signal?: AbortSignal
}

export interface StudyImportFromDirectoryOptions {
  readonly directoryPath: string
  readonly name?: string
  readonly studyArtifactId?: string
  readonly volumeArtifactId?: string
  readonly idempotencyKey: string
  readonly expectedLatestRevision?: number
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface StudyImportFromUploadOptions {
  readonly uploadSessionId: string
  readonly name?: string
  readonly studyArtifactId?: string
  readonly volumeArtifactId?: string
  readonly idempotencyKey: string
  readonly expectedLatestRevision?: number
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface StudyImportResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly output: StudyImportOutput
  readonly study: ArtifactRef
  readonly volume: ArtifactRef
  readonly studyInstanceUid: string
  readonly seriesInstanceUid: string
  readonly frameOfReferenceUid: string
  readonly regularGrid: RegularGrid
  readonly arrayDescriptor: VolumeArrayDescriptor
  readonly computeAsset: AssetRef
  readonly rawSliceCount: number
  readonly sourceSeriesDigestSha256: string
  readonly ctRawBinarySha256: string
  readonly sliceRescale: CtSliceRescaleEntry[]
}

export interface NiftiInspectHeaderOptions {
  readonly source: NiftiImportSource
  readonly referenceVolume?: ArtifactRef
  readonly signal?: AbortSignal
}

export interface NiftiImportVolumeOptions {
  readonly source: NiftiImportSource
  readonly name?: string
  readonly volumeArtifactId?: string
  readonly modality?: string
  readonly intensityUnit?: string
  readonly idempotencyKey: string
  readonly expectedLatestRevision?: number
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface NiftiImportVolumeResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly output: NiftiImportVolumeOutput
  readonly volume: ArtifactRef
  readonly localFrameId: string
  readonly regularGrid: RegularGrid
  readonly arrayDescriptor: VolumeArrayDescriptor
  readonly rawAssetRef: AssetRef
  readonly arrayAssetRef: AssetRef
}

export interface NiftiImportMaskOptions {
  readonly referenceVolume: ArtifactRef
  readonly source: NiftiImportSource
  readonly segments: readonly NiftiMaskSegmentInput[]
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly sampleVoxels?: ReadonlyArray<{
    readonly id: string
    readonly voxelXYZ: [number, number, number]
  }>
  readonly idempotencyKey: string
  readonly expectedLatestRevision?: number
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface NiftiImportMaskResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly output: NiftiImportMaskOutput
  readonly segmentation: ArtifactRef
  readonly referenceVolume: ArtifactRef
  readonly approvedHead: null
  readonly referenceGrid: RegularGrid
}

export interface ReadAxialSliceOptions {
  readonly signal?: AbortSignal
}

export interface AxialSliceSamplePoint {
  readonly voxelXYZ: [number, number, number]
  readonly worldLPS: Vec3
  readonly rawValue: number
  readonly rescaleSlope: number
  readonly rescaleIntercept: number
  readonly hu: number
}

export interface AxialSliceReadResult {
  readonly volumeRef: ArtifactRef
  readonly computeAssetId: string
  readonly sliceIndex: number
  readonly width: number
  readonly height: number
  readonly dtype: VoxelDtype
  readonly endianness: "little"
  readonly byteOffset: number
  readonly byteLength: number
  readonly contentRange: string | null
  readonly httpStatus: number
  readonly rawBytes: Uint8Array
  readonly rawInt16: Int16Array
  readonly rawValues: Int16Array | Uint16Array | Uint8Array | Float32Array
  readonly huFloat32: Float32Array
  readonly sliceOriginLPS: Vec3
  readonly rescaleSlope: number
  readonly rescaleIntercept: number
  readonly sopInstanceUid: string | null
  readonly rawAssetId: string | null
  readonly regularGrid: RegularGrid
  readonly sampleHu: (x: number, y: number) => number
  readonly samplePoint: (x: number, y: number) => AxialSliceSamplePoint
}

export interface SegmentationImportFromDirectoryOptions {
  readonly volume: ArtifactRef
  readonly path: string
  readonly fractionalThreshold?: number
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly idempotencyKey: string
  readonly expectedLatestRevision?: number
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface SegmentationImportFromUploadOptions {
  readonly volume: ArtifactRef
  readonly uploadSessionId: string
  readonly fileName?: string
  readonly fractionalThreshold?: number
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly idempotencyKey: string
  readonly expectedLatestRevision?: number
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface P1JobWaitOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface P1JobResult<TOutput> {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly output: TOutput
}

export interface P1JobHandle<TOutput> {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly wait: (options?: P1JobWaitOptions) => Promise<P1JobResult<TOutput>>
}

export interface SegmentationMorphologyOptions {
  readonly segmentation?: ArtifactRef
  readonly draftId?: string
  readonly expectedHead?: ArtifactRef
  readonly expectedRevision?: number
  readonly segmentId: string
  readonly operation: MorphologyOperationKind
  readonly radiusMm?: number
  readonly fillHolesMode?: FillHolesMode
  readonly roiIjk?: MaskBboxXYZHalfOpen
  readonly allowedSegmentIds?: readonly string[]
  readonly commentGrantId?: string
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SegmentationFilterIslandsOptions {
  readonly segmentation?: ArtifactRef
  readonly draftId?: string
  readonly expectedHead?: ArtifactRef
  readonly expectedRevision?: number
  readonly segmentId: string
  readonly mode: FilterIslandsMode
  readonly topK?: number
  readonly minVolumeMm3?: number
  readonly connectivity?: FilterIslandsConnectivity
  readonly roiIjk?: MaskBboxXYZHalfOpen
  readonly allowedSegmentIds?: readonly string[]
  readonly commentGrantId?: string
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SegmentationInterpolateOptions {
  readonly segmentation?: ArtifactRef
  readonly draftId?: string
  readonly expectedHead?: ArtifactRef
  readonly expectedRevision?: number
  readonly segmentId: string
  readonly axis?: InterpolateAxis
  readonly keySlices?: readonly number[]
  readonly roiIjk?: MaskBboxXYZHalfOpen
  readonly allowedSegmentIds?: readonly string[]
  readonly commentGrantId?: string
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SegmentationRegionGrowOptions {
  readonly volume: ArtifactRef
  readonly segmentation?: ArtifactRef
  readonly draftId?: string
  readonly expectedHead?: ArtifactRef
  readonly expectedRevision?: number
  readonly segmentId: string
  readonly seedsLPS: readonly Vec3[]
  readonly method: RegionGrowMethod
  readonly lowerIntensity?: number
  readonly upperIntensity?: number
  readonly multiplier?: number
  readonly iterations?: number
  readonly initialNeighborhoodRadius?: number
  readonly combineMode?: RegionGrowCombineMode
  readonly maxRadiusMm: number
  readonly maxGrowthVoxels: number
  readonly roiIjk?: MaskBboxXYZHalfOpen
  readonly allowedSegmentIds?: readonly string[]
  readonly commentGrantId?: string
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SpatialRegisterOptions {
  readonly fixedVolume: ArtifactRef
  readonly movingVolume: ArtifactRef
  readonly transformType?: RegistrationTransformType
  readonly histogramBins?: number
  readonly maxIterations?: number
  readonly samplingPercentage?: number
  readonly samplingSeed?: number
  readonly name?: string
  readonly registrationArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SpatialImportFlirtRegistrationOptions {
  readonly fixedVolume: ArtifactRef
  readonly movingVolume: ArtifactRef
  readonly flirtMatrix?: readonly number[]
  readonly flirtMatrixText?: string
  readonly transformType?: RegistrationTransformType
  readonly name?: string
  readonly registrationArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SpatialImportFlirtRegistrationResult
  extends SpatialImportFlirtRegistrationOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface VascularTerritoryOptions {
  readonly segmentation: ArtifactRef
  readonly organSegmentId: string
  readonly vesselSegmentIds: readonly string[]
  readonly computeCenterline?: boolean
  readonly centerlineSegmentId?: string
  readonly centerlineEndpointsLPS?: readonly [Vec3, Vec3]
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly measurementArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SegmentationImportResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly output: SegmentationImportOutput
  readonly segmentation: ArtifactRef
  readonly targetVolume: ArtifactRef
  readonly approvedHead: ArtifactRef | null
  readonly regularGrid: RegularGrid
  readonly sourceSeg: SegmentationSourceMetadata
  readonly segmentCount: number
  readonly segments: SegmentationSegmentRecord[]
  readonly overlapSummary: SegmentationOverlapEntry[]
  readonly contentDigestSha256: string
  readonly segmentationLogicalDigestSha256: string
}

export interface SegmentationReadMaskOptions {
  readonly segmentId?: string
  readonly segmentNumber?: number
  readonly zSlice?: number
  readonly zRange?: [number, number]
  readonly bbox2d?: [number, number, number, number]
  readonly roiIjk?: [number, number, number, number, number, number]
  readonly encoding?: MaskReadEncoding
  readonly signal?: AbortSignal
}

export interface SegmentationReadMaskResult extends SegmentationReadMaskOutput {
  readonly rawBytes: Uint8Array
  readonly unpackSlice: (localZ?: number) => Uint8Array
}

export interface DraftCreateOptions {
  readonly base: ArtifactRef
  readonly draftId?: string
  readonly adoptedFromReviewId?: string
  readonly adoptedSegmentIds?: readonly string[]
  readonly adoptionNote?: string
  readonly commentGrantId?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface DraftCreateResult extends DraftCreateOutput {
  readonly draft: DraftRecord
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface DraftListOptions {
  readonly artifactId?: string
  readonly status?: DraftStatus
  readonly signal?: AbortSignal
}

export interface ReviewValidateCandidateOptions {
  readonly candidate: ArtifactRef
  readonly draftId?: string
  readonly signal?: AbortSignal
}

export interface DraftSubmitReviewOptions {
  readonly draftId: string
  readonly expectedCandidate: ArtifactRef
  readonly validationId?: string
  readonly expectedContentHash?: string
  readonly reviewId?: string
  readonly note?: string
  readonly commentGrantId?: string
  readonly verificationId?: string
  readonly verificationEvidence?: VerificationEvidenceBundle
  readonly requireVerificationEvidence?: boolean
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface DraftSubmitReviewResult extends DraftSubmitReviewOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ReviewInspectOptions {
  readonly includeSliceBreakdown?: boolean
  readonly signal?: AbortSignal
}

export interface ReviewListOptions {
  readonly status?: ReviewStatus
  readonly artifactId?: string
  readonly draftId?: string
  readonly signal?: AbortSignal
}

export interface ReviewApproveOptions {
  readonly reviewId: string
  readonly expectedCandidate: ArtifactRef
  readonly expectedBaseApproved: ArtifactRef | null
  readonly expectedContentHash: string
  readonly validationId: string
  readonly explicitSelfReview?: boolean
  readonly reason?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface ReviewApproveResult extends ReviewApproveOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ReviewRejectOptions {
  readonly reviewId: string
  readonly reason: string
  readonly expectedCandidate?: ArtifactRef
  readonly expectedContentHash?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface ReviewRejectResult extends ReviewRejectOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ReviewAdoptToDraftOptions {
  readonly reviewId: string
  readonly base?: ArtifactRef
  readonly draftId?: string
  readonly adoptedSegmentIds?: readonly string[]
  readonly note?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface ReviewAdoptToDraftResult extends ReviewAdoptToDraftOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ReviewSetPolicyOptions {
  readonly mode: ReviewMode
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface ReviewSetPolicyResult extends ReviewSetPolicyOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ApplyStrokeOptions {
  readonly commandId?: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly segmentId: string
  readonly operation: StrokeOperation
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly pointsLPS?: readonly Vec3[]
  readonly pointsPixel?: readonly Vec2[]
  readonly observation?: StrokeObservationMapping
  readonly radiusMm: number
  readonly unit?: "mm"
  readonly expectedGrid?: RegularGrid
  readonly expectedFrameId?: string
  readonly expectedGridDigestSha256?: string
  readonly roiIjk?: [number, number, number, number, number, number]
  readonly allowedSegmentIds?: readonly string[]
  readonly commentGrantId?: string
  readonly clientPatch?: ClientPatchInput
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface ApplyStrokeResult extends ApplyStrokeOutput {
  readonly patch: SegmentationPatchRecord
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface DraftUndoOptions {
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly commandId?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface DraftUndoResult extends DraftUndoOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface DraftRedoOptions {
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly commandId?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface DraftRedoResult extends DraftRedoOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CompactCheckpointOptions {
  readonly draftId: string
  readonly targetRevision?: ArtifactRef
  readonly triggerReasons?: readonly CheckpointTriggerReason[]
  readonly idempotencyKey: string
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface CompactCheckpointResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly output: CheckpointCompactOutput
}

export interface HistoryDiffOptions {
  readonly from: ArtifactRef
  readonly to: ArtifactRef
  readonly segmentIds?: readonly string[]
  readonly signal?: AbortSignal
}

export interface HistoryRestoreOptions {
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly restoreFrom: ArtifactRef
  readonly commandId?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface HistoryRestoreResult extends HistoryRestoreOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ApplyContourOptions {
  readonly commandId?: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly segmentId: string
  readonly action: ContourAction
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly polygonLPS: readonly Vec3[]
  readonly normalLPS: Vec3
  readonly expectedGrid?: RegularGrid
  readonly expectedFrameId?: string
  readonly expectedGridDigestSha256?: string
  readonly roiIjk?: [number, number, number, number, number, number]
  readonly allowedSegmentIds?: readonly string[]
  readonly commentGrantId?: string
  readonly partitionPolicy?: PartitionPolicy
  readonly displayState?: DisplayLayerState
  readonly preserveVectorAnnotation?: boolean
  readonly annotationName?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface ApplyContourResult extends ApplyContourOutput {
  readonly segmentPatches: SegmentPatchEntry[]
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ApplyPatchOptions {
  readonly commandId?: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly segmentId?: string
  readonly bboxIjk?: [number, number, number, number, number, number]
  readonly expectedBeforeDigestSha256?: string
  readonly expectedBeforeBitsBase64?: string
  readonly patchEncoding?: PatchEncoding
  readonly payloadBase64?: string
  readonly xorBitsBase64?: string
  readonly patchAssetId?: string
  readonly segmentPatches?: readonly LocalBinaryPatchSpec[]
  readonly inverseOfPatchRevision?: number
  readonly expectedGrid?: RegularGrid
  readonly expectedFrameId?: string
  readonly expectedGridDigestSha256?: string
  readonly roiIjk?: [number, number, number, number, number, number]
  readonly allowedSegmentIds?: readonly string[]
  readonly commentGrantId?: string
  readonly partitionPolicy?: PartitionPolicy
  readonly displayState?: DisplayLayerState
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface CommentCreateOptions {
  readonly commentId?: string
  readonly volume: ArtifactRef
  readonly target?: ArtifactRef
  readonly segmentId?: string
  readonly segmentIds?: readonly string[]
  readonly frameId: string
  readonly anchor: SpatialAnchorInput
  readonly observation?: CommentObservationRef
  readonly message: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface CommentCreateResult extends CommentCreateOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CommentSendOptions {
  readonly commentId: string
  readonly intent: CommentDispatchIntent
  readonly grantId?: string
  readonly deliveryId?: string
  readonly targetSessionId?: string | null
  readonly allowedSegments?: readonly string[]
  readonly roi?: CommentEditRoiInput
  readonly editBase?: ArtifactRef
  readonly expectedApprovedHead?: ArtifactRef | null
  readonly note?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface CommentSendResult extends CommentSendOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CommentInspectOptions {
  readonly includeReplies?: boolean
  readonly includeGrants?: boolean
  readonly signal?: AbortSignal
}

export interface CommentListOptions {
  readonly volumeId?: string
  readonly targetId?: string
  readonly segmentId?: string
  readonly intent?: CommentIntent
  readonly status?: CommentStatus
  readonly signal?: AbortSignal
}

export interface CommentRelocateOptions {
  readonly commentId: string
  readonly observation?: CommentObservationRef
  readonly signal?: AbortSignal
}

export interface CommentReplyOptions {
  readonly commentId: string
  readonly replyId?: string
  readonly commentGrantId?: string
  readonly deliveryId?: string
  readonly sessionId?: string
  readonly message: string
  readonly observationIds?: readonly string[]
  readonly evidenceRefs?: readonly CommentEvidenceRef[]
  readonly candidate?: ArtifactRef
  readonly reviewId?: string
  readonly linkedReviewId?: string
  readonly noChangeNeeded?: boolean
  readonly noChangeConclusion?: boolean
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface CommentReplyResult extends CommentReplyOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CommentResolveOptions {
  readonly commentId: string
  readonly status?: CommentStatus
  readonly resolutionNote?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface CommentResolveResult extends CommentResolveOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CommentClaimDeliveryOptions {
  readonly deliveryId: string
  readonly sessionId: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface CommentClaimDeliveryResult extends CommentClaimDeliveryOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CommentReassignDeliveryOptions {
  readonly deliveryId: string
  readonly targetSessionId: string | null
  readonly expectedTargetSessionId?: string | null
  readonly reason?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface CommentReassignDeliveryResult
  extends CommentReassignDeliveryOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CommentInspectDeliveryOptions {
  readonly includeComment?: boolean
  readonly includeReplies?: boolean
  readonly signal?: AbortSignal
}

export interface CommentListDeliveriesOptions {
  readonly commentId?: string
  readonly deliveryStatus?: CommentDeliveryStatus
  readonly targetSessionId?: string
  readonly claimedBySessionId?: string
  readonly unassignedOnly?: boolean
  readonly intent?: CommentDispatchIntent
  readonly signal?: AbortSignal
}

export interface CommentCancelDeliveryOptions {
  readonly deliveryId: string
  readonly reason?: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface CommentCancelDeliveryResult extends CommentCancelDeliveryOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ApplyPatchResult extends ApplyPatchOutput {
  readonly segmentPatches: SegmentPatchEntry[]
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface UpdateSegmentSemanticsOptions {
  readonly commandId?: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly segmentId: string
  readonly label?: string
  readonly description?: string | null
  readonly codedEntry?: DicomCodedEntry
  readonly segmentedPropertyCategory?: DicomCodedEntry
  readonly segmentedPropertyType?: DicomCodedEntry
  readonly partitionGroup?: string | null
  readonly selected?: boolean
  readonly displayState?: DisplayLayerState
  readonly intensitySourceRef?: ArtifactRef
  readonly expectedGrid?: RegularGrid
  readonly expectedFrameId?: string
  readonly expectedGridDigestSha256?: string
  readonly allowedSegmentIds?: readonly string[]
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface UpdateSegmentSemanticsResult
  extends UpdateSegmentSemanticsOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ObservationBundleOptions {
  readonly volume: ArtifactRef
  readonly segmentation?: ArtifactRef
  readonly baselineSegmentation?: ArtifactRef
  readonly draftId?: string
  readonly frameId?: string
  readonly anchorLPS?: Vec3
  readonly commentId?: string
  readonly roiIjk?: MaskBboxXYZHalfOpen
  readonly mode?: ObservationBundleMode
  readonly verificationPillars?: readonly VerificationPillarName[]
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly bundleBudget?: ObservationBundleBudget
  readonly fillInForBundleId?: string
  readonly runId?: string
  readonly parentStepId?: string | null
  readonly stepId?: string
  readonly items?: readonly ObservationBundleItemRequest[]
  readonly signal?: AbortSignal
}

export interface ImageOverviewOptions {
  readonly volume: ArtifactRef
  readonly segmentation?: ArtifactRef
  readonly segmentIds?: readonly string[]
  readonly segmentColors?: Readonly<Record<string, RgbColor>>
  readonly opacity?: number
  readonly plane?: ObservationPlane
  readonly representativeSliceIndex?: number
  readonly downsampleFactor?: number
  readonly sliceStride?: number
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly rotateDeg?: ObservationRotateDeg
  readonly flipHorizontal?: boolean
  readonly flipVertical?: boolean
  readonly flipX?: boolean
  readonly flipY?: boolean
  readonly providerDownsampleScale?: number
  readonly runId?: string
  readonly parentStepId?: string | null
  readonly stepId?: string
  readonly signal?: AbortSignal
}

export interface ImageMontageOptions {
  readonly volume: ArtifactRef
  readonly segmentation?: ArtifactRef
  readonly segmentIds?: readonly string[]
  readonly segmentColors?: Readonly<Record<string, RgbColor>>
  readonly opacity?: number
  readonly plane?: ObservationPlane
  readonly sliceIndices?: readonly number[]
  readonly startSlice?: number
  readonly count?: number
  readonly stride?: number
  readonly columns?: number
  readonly rows?: number
  readonly gutterPx?: number
  readonly crop?: ObservationCrop2D
  readonly centerLPS?: Vec3
  readonly sizePx?: [number, number]
  readonly extentMm?: [number, number]
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly rotateDeg?: ObservationRotateDeg
  readonly flipHorizontal?: boolean
  readonly flipVertical?: boolean
  readonly flipX?: boolean
  readonly flipY?: boolean
  readonly zoom?: number
  readonly scaleFactor?: number
  readonly downsampleFactor?: number
  readonly providerDownsampleScale?: number
  readonly allowMissingFrames?: boolean
  readonly runId?: string
  readonly parentStepId?: string | null
  readonly stepId?: string
  readonly signal?: AbortSignal
}

export interface ImageSliceOptions {
  readonly volume: ArtifactRef
  readonly plane?: ObservationPlane
  readonly sliceIndex: number
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly rotateDeg?: ObservationRotateDeg
  readonly flipHorizontal?: boolean
  readonly flipVertical?: boolean
  readonly flipX?: boolean
  readonly flipY?: boolean
  readonly zoom?: number
  readonly scaleFactor?: number
  readonly downsampleFactor?: number
  readonly providerDownsampleScale?: number
  readonly allowMissingFrame?: boolean
  readonly runId?: string
  readonly parentStepId?: string | null
  readonly stepId?: string
  readonly signal?: AbortSignal
}

export interface ImageCropOptions {
  readonly volume: ArtifactRef
  readonly plane?: ObservationPlane
  readonly sliceIndex?: number
  readonly crop?: ObservationCrop2D
  readonly centerLPS?: Vec3
  readonly anchorLPS?: Vec3
  readonly commentId?: string
  readonly sizePx?: [number, number]
  readonly extentMm?: [number, number]
  readonly includeOrthogonalPlanes?: boolean
  readonly orthogonalPlanes?: readonly ObservationPlane[]
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly rotateDeg?: ObservationRotateDeg
  readonly flipHorizontal?: boolean
  readonly flipVertical?: boolean
  readonly flipX?: boolean
  readonly flipY?: boolean
  readonly zoom?: number
  readonly scaleFactor?: number
  readonly downsampleFactor?: number
  readonly providerDownsampleScale?: number
  readonly allowMissingFrame?: boolean
  readonly runId?: string
  readonly parentStepId?: string | null
  readonly stepId?: string
  readonly signal?: AbortSignal
}

export interface ImageSampleOptions {
  readonly volume: ArtifactRef
  readonly pointsLPS?: readonly Vec3[]
  readonly voxelsIjk?: ReadonlyArray<readonly [number, number, number]>
  readonly roiIjk?: readonly [number, number, number, number, number, number]
  readonly runId?: string
  readonly parentStepId?: string | null
  readonly stepId?: string
  readonly signal?: AbortSignal
}

export interface SegmentationOverlayOptions {
  readonly volume: ArtifactRef
  readonly segmentation: ArtifactRef
  readonly plane?: ObservationPlane
  readonly sliceIndex?: number
  readonly crop?: ObservationCrop2D
  readonly centerLPS?: Vec3
  readonly sizePx?: [number, number]
  readonly extentMm?: [number, number]
  readonly segmentIds?: readonly string[]
  readonly segmentColors?: Readonly<Record<string, RgbColor>>
  readonly opacity?: number
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly rotateDeg?: ObservationRotateDeg
  readonly flipHorizontal?: boolean
  readonly flipVertical?: boolean
  readonly flipX?: boolean
  readonly flipY?: boolean
  readonly zoom?: number
  readonly scaleFactor?: number
  readonly downsampleFactor?: number
  readonly providerDownsampleScale?: number
  readonly allowMissingFrame?: boolean
  readonly runId?: string
  readonly parentStepId?: string | null
  readonly stepId?: string
  readonly signal?: AbortSignal
}

export interface ViewerSnapshotOptions {
  readonly viewportId?: string
  readonly sessionId?: string
  readonly studyId?: string
  readonly grantId?: string
  readonly expectedViewportRevision?: number
  readonly forModelInference?: boolean
  readonly modelDestination?: string
  readonly signal?: AbortSignal
}

export interface ViewSessionRegisterOptions {
  readonly studyId: string
  readonly viewportIds: readonly string[]
  readonly activeViewportId?: string
  readonly initialSnapshot?: LiveViewportSnapshot
  readonly signal?: AbortSignal
}

export interface ViewSessionHeartbeatOptions {
  readonly studyId?: string
  readonly activeViewportId?: string
  readonly snapshot?: LiveViewportSnapshot
  readonly signal?: AbortSignal
}

export interface ViewSessionDisconnectOptions {
  readonly reason?: FollowUnbindReason
  readonly signal?: AbortSignal
}

export interface ViewSessionShareOptions {
  readonly studyId: string
  readonly viewportId: string
  readonly authorizedViewportIds?: readonly string[]
  readonly mode?: ViewShareMode
  readonly ttlMs?: number
  readonly modelPixelAccessAuthorized?: boolean
  readonly allowedModelDestinations?: readonly string[]
  readonly snapshot: LiveViewportSnapshot
  readonly signal?: AbortSignal
}

export interface ViewSessionRevokeOptions {
  readonly grantId?: string
  readonly viewportId?: string
  readonly reason?: FollowUnbindReason
  readonly signal?: AbortSignal
}

export interface SpatialVolumeOptions {
  readonly segmentation: ArtifactRef
  readonly segmentId?: string
  readonly segmentIds?: readonly string[]
  readonly name?: string
  readonly measurementArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SpatialVolumeWaitOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface SpatialVolumeResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: SpatialVolumeOutput
  readonly measurement: ArtifactRef
  readonly measurementAsset: AssetRef
  readonly sourceSegmentation: ArtifactRef
  readonly grid: RegularGrid
  readonly algorithmId: SpatialVolumeOutput["algorithmId"]
  readonly algorithmVersion: SpatialVolumeOutput["algorithmVersion"]
  readonly definition: SpatialVolumeOutput["definition"]
  readonly toleranceMm3: number
  readonly affineDeterminant: number
  readonly voxelVolumeMm3: number
  readonly segments: readonly SpatialVolumeSegmentResult[]
  readonly totalMeasuredSegments: number
  readonly computedAt: string
}

export interface SpatialVolumeJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: SpatialVolumeWaitOptions,
  ) => Promise<SpatialVolumeResult>
}

export interface SpatialReconstructOptions {
  readonly segmentation: ArtifactRef
  readonly segmentId: string
  readonly meshRole?: MeshRole
  readonly smoothingIterations?: number
  readonly smoothingPassBand?: number
  readonly decimationTargetReduction?: number
  readonly includeVtp?: boolean
  readonly includeBrowserBinary?: boolean
  readonly name?: string
  readonly meshArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SpatialReconstructWaitOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface SpatialReconstructResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: SpatialReconstructOutput
  readonly mesh: ArtifactRef
  readonly cacheHit: boolean
  readonly cachedFromMesh: ArtifactRef | null
  readonly isHistorical: boolean
  readonly latestSourceRevision: number
  readonly meshRole: MeshRole
  readonly sourceSegmentation: ArtifactRef
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly boundsLPS: MeshBoundsLPSTuple | null
  readonly vertexCount: number
  readonly triangleCount: number
  readonly degenerateTriangleCount: number
  readonly surfaceAreaMm2: number
  readonly meshEnclosedVolumeMm3: number
  readonly sourceMaskVoxelCount: number
  readonly sourceMaskVolumeMm3: number
  readonly sourceMaskVolumeMl: number
  readonly vtpAssetRef: AssetRef | null
  readonly binaryGeometryAssetRef: AssetRef | null
  readonly cacheKeySha256: string
  readonly surfaceSha256: string
}

export interface SpatialReconstructJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: SpatialReconstructWaitOptions,
  ) => Promise<SpatialReconstructResult>
}

export interface SegmentationBooleanOptions {
  readonly left: SegmentationOperandRef
  readonly right: SegmentationOperandRef
  readonly outputMode?: BooleanOutputMode
  readonly outputSegmentLabel?: string
  readonly outputSegmentId?: string
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly draftId?: string
  readonly expectedHead?: ArtifactRef
  readonly displayState?: readonly DisplayLayerState[]
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SegmentationBooleanWaitOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface SegmentationBooleanResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: SegmentationBooleanOutput
  readonly operation: BooleanOperationKind
  readonly outputMode: BooleanOutputMode
  readonly segmentation: ArtifactRef
  readonly approvedHead: ArtifactRef | null
  readonly draft: DraftRecord | null
  readonly left: SegmentationOperandSummary
  readonly right: SegmentationOperandSummary
  readonly sources: readonly ArtifactRef[]
  readonly outputSegment: SegmentationSegmentRecord
  readonly leftVoxelCount: number
  readonly rightVoxelCount: number
  readonly resultVoxelCount: number
  readonly resultVolumeMm3: number
  readonly resultVolumeMl: number
  readonly resultLogicalMaskSha256: string
  readonly isEmpty: boolean
  readonly grid: RegularGrid
  readonly computedAt: string
}

export interface SegmentationBooleanJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: SegmentationBooleanWaitOptions,
  ) => Promise<SegmentationBooleanResult>
}

export interface SegmentationComponentsOptions {
  readonly segmentation: ArtifactRef
  readonly segmentId: string
  readonly connectivity?: ConnectivityRule
  readonly minVoxels?: number
  readonly name?: string
  readonly measurementArtifactId?: string
  readonly createDraftFromComponentRank?: number
  readonly draftId?: string
  readonly expectedHead?: ArtifactRef
  readonly componentArtifactId?: string
  readonly componentSegmentLabel?: string
  readonly componentSegmentId?: string
  readonly displayState?: readonly DisplayLayerState[]
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SegmentationComponentsWaitOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface SegmentationComponentsResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: SegmentationComponentsOutput
  readonly measurement: ArtifactRef
  readonly measurementAsset: AssetRef
  readonly sourceSegmentation: ArtifactRef
  readonly sourceSegmentId: string
  readonly connectivity: ConnectivityRule
  readonly connectivityDescription: string
  readonly minVoxels: number
  readonly totalSourceVoxels: number
  readonly totalSourceVolumeMm3: number
  readonly totalSourceVolumeMl: number
  readonly totalComponentCount: number
  readonly filteredComponentCount: number
  readonly excludedComponentCount: number
  readonly components: readonly ConnectedComponentRecord[]
  readonly extractedComponentRank: number | null
  readonly extractedComponentId: string | null
  readonly componentSegmentation: ArtifactRef | null
  readonly draft: DraftRecord | null
  readonly grid: RegularGrid
  readonly computedAt: string
}

export interface SegmentationComponentsJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: SegmentationComponentsWaitOptions,
  ) => Promise<SegmentationComponentsResult>
}

export interface SpatialCompareGridsOptions {
  readonly source: ArtifactRef
  readonly target: ArtifactRef
  readonly toleranceMm?: number
  readonly signal?: AbortSignal
}

export interface SpatialTransformPointOptions {
  readonly points: readonly Vec3[]
  readonly sourceFrameId?: string
  readonly targetFrameId?: string
  readonly sourceArtifact?: ArtifactRef
  readonly targetArtifact?: ArtifactRef
  readonly unit?: "mm"
  readonly coordinateSystem?: "LPS"
  readonly direction?: TransformDirection
  readonly transforms?: readonly SpatialAffineTransformStep[]
  readonly registration?: ArtifactRef
  readonly verifyInverse?: boolean
  readonly inverseToleranceMm?: number
  readonly signal?: AbortSignal
}

export interface SpatialResampleOptions {
  readonly source: ArtifactRef
  readonly targetGrid?: RegularGrid
  readonly targetGridArtifact?: ArtifactRef
  readonly transform?: SpatialExplicitTransformSpec
  readonly registration?: ArtifactRef
  readonly interpolation?: ResampleInterpolation
  readonly outsideValue?: number
  readonly toleranceMm?: number
  readonly outputDtype?: VoxelDtype
  readonly name?: string
  readonly outputArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SpatialResampleWaitOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface SpatialResampleResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: SpatialResampleOutput
  readonly artifact: ArtifactRef
  readonly source: ArtifactRef
  readonly sourceKind: SpatialResampleOutput["sourceKind"]
  readonly outputKind: SpatialResampleOutput["outputKind"]
  readonly targetGridArtifact: ArtifactRef | null
  readonly interpolation: ResampleInterpolation
  readonly outsideValue: number
  readonly toleranceMm: number
  readonly sourceGrid: RegularGrid
  readonly targetGrid: RegularGrid
  readonly transform: SpatialResampleOutput["transform"]
  readonly sourceContentSha256: string
  readonly outputContentSha256: string
  readonly volumeSummary?: SpatialResampleOutput["volumeSummary"]
  readonly segmentationSummary?: SpatialResampleOutput["segmentationSummary"]
  readonly computedAt: string
}

export interface SpatialResampleJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: SpatialResampleWaitOptions,
  ) => Promise<SpatialResampleResult>
}

export interface SpatialSplitByPlaneOptions {
  readonly segmentation: ArtifactRef
  readonly segmentId: string
  readonly planeOriginLPS: Vec3
  readonly planeNormalLPS: Vec3
  readonly frameId?: string
  readonly planeCoordinateSystem?: string
  readonly planeUnit?: string
  readonly planeToleranceMm?: number
  readonly onPlaneSide?: PlaneOnPlaneSide
  readonly outputMode?: SplitByPlaneOutputMode
  readonly positiveSegmentLabel?: string
  readonly negativeSegmentLabel?: string
  readonly positiveSegmentId?: string
  readonly negativeSegmentId?: string
  readonly name?: string
  readonly segmentationArtifactId?: string
  readonly measurementArtifactId?: string
  readonly draftId?: string
  readonly expectedHead?: ArtifactRef
  readonly displayState?: readonly DisplayLayerState[]
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SpatialSplitByPlaneWaitOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface SpatialSplitByPlaneResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: SpatialSplitByPlaneOutput
  readonly outputMode: SplitByPlaneOutputMode
  readonly segmentation: ArtifactRef
  readonly measurement: ArtifactRef
  readonly measurementAsset: AssetRef
  readonly approvedHead: ArtifactRef | null
  readonly draft: DraftRecord | null
  readonly source: SegmentationOperandSummary
  readonly sources: readonly ArtifactRef[]
  readonly positive: SplitHalfSummary
  readonly negative: SplitHalfSummary
  readonly plane: SplitPlaneDefinition
  readonly semantics: PlaneSplitSemantics
  readonly conservation: SplitConservationReport
  readonly grid: RegularGrid
  readonly computedAt: string
}

export interface SpatialSplitByPlaneJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: SpatialSplitByPlaneWaitOptions,
  ) => Promise<SpatialSplitByPlaneResult>
}

export interface AnnotationCreatePointOptions {
  readonly label: string
  readonly pointLPS: Vec3
  readonly frameId?: string
  readonly dicomFrameOfReferenceUID?: string
  readonly referenceArtifact?: ArtifactRef
  readonly segmentId?: string
  readonly description?: string
  readonly localPoint?: Vec3
  readonly localCoordinateSystem?: LocalCoordinateSystem
  readonly appliedTransforms?: readonly SpatialAffineTransformStep[]
  readonly name?: string
  readonly annotationArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface AnnotationCreatePointResult {
  readonly output: AnnotationCreatePointOutput
  readonly annotation: ArtifactRef
  readonly receipt: OperationReceipt | null
  readonly replayed: boolean
}

export interface SpatialDistanceOptions {
  readonly definition: DistanceDefinition
  readonly pointA?: DistancePointOperand
  readonly pointB?: DistancePointOperand
  readonly meshA?: ArtifactRef
  readonly meshB?: ArtifactRef
  readonly approximationMode?: SurfaceDistanceApproximationMode
  readonly rejectStaleSources?: boolean
  readonly name?: string
  readonly measurementArtifactId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface SpatialDistanceWaitOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export interface SpatialDistanceResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: SpatialDistanceOutput
  readonly measurement: ArtifactRef
  readonly distanceMm: number
  readonly pointA: Vec3
  readonly pointB: Vec3
  readonly isHistorical: boolean
  readonly staleSources: readonly DistanceStaleSource[]
  readonly diagnostics: readonly DistanceDiagnostic[]
}

export interface SpatialDistanceJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: SpatialDistanceWaitOptions,
  ) => Promise<SpatialDistanceResult>
}

export interface AlgorithmReadRoiInputOptions {
  readonly sourceVolume: ArtifactRef
  readonly sourceSegmentation?: ArtifactRef
  readonly segmentId?: string
  readonly roiIjk: [number, number, number, number, number, number]
  readonly includeVolumeData?: boolean
  readonly maskEncoding?: MaskReadEncoding
  readonly signal?: AbortSignal
}

export interface AlgorithmSubmitResultOptions {
  readonly upload: AlgorithmSubmitUploadRef
  readonly resultType: AlgorithmResultType
  readonly declaredAlgorithm: DeclaredAlgorithmMetadata
  readonly declaredInputs: DeclaredAlgorithmInputs
  readonly targetGrid: RegularGrid
  readonly authorizedRoiIjk?: [number, number, number, number, number, number]
  readonly maskPayload?: AlgorithmSubmitMaskPayload
  readonly measurementPayload?: AlgorithmSubmitMeasurementPayload
  readonly name?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface AlgorithmSubmitResultCompleted {
  readonly job: JobRecord
  readonly data: AlgorithmSubmitResultOutput
  readonly receipt: OperationReceipt | null
  readonly replayed: boolean
}

export interface AlgorithmSubmitResultJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: SpatialVolumeWaitOptions,
  ) => Promise<AlgorithmSubmitResultCompleted>
}

export interface DecodedSurfaceBinaryGeometry {
  readonly formatVersion: typeof SURFACE_BINARY_FORMAT_VERSION
  readonly vertexCount: number
  readonly triangleCount: number
  readonly flags: number
  readonly vertices: Float32Array
  readonly normals: Float32Array
  readonly indices: Uint32Array
}

/**
 * Decodes an MSBG v1 binary surface geometry asset (`binaryGeometryAssetRef`)
 * into patient-LPS Float32 vertices/normals and Uint32 triangle indices ready for WebGL2.
 */
export function decodeSurfaceBinaryGeometry(
  bytes: Uint8Array,
): DecodedSurfaceBinaryGeometry {
  if (bytes.byteLength < 24) {
    throw new MedicalSpatialApiError({
      code: "CORRUPT_ASSET",
      message: `Surface binary geometry is truncated (${bytes.byteLength} bytes < 24-byte MSBG header).`,
      httpStatus: 422,
      retryable: false,
    })
  }
  if (
    bytes[0] !== 0x4d || // 'M'
    bytes[1] !== 0x53 || // 'S'
    bytes[2] !== 0x42 || // 'B'
    bytes[3] !== 0x47 // 'G'
  ) {
    throw new MedicalSpatialApiError({
      code: "CORRUPT_ASSET",
      message: "Surface binary geometry header magic does not match 'MSBG'.",
      httpStatus: 422,
      retryable: false,
    })
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const formatVersion = view.getUint32(4, true)
  if (formatVersion !== SURFACE_BINARY_FORMAT_VERSION) {
    throw new MedicalSpatialApiError({
      code: "UNSUPPORTED_FORMAT",
      message: `Unsupported MSBG binary geometry version ${formatVersion}; expected ${SURFACE_BINARY_FORMAT_VERSION}.`,
      httpStatus: 422,
      retryable: false,
    })
  }
  const vertexCount = view.getUint32(8, true)
  const triangleCount = view.getUint32(12, true)
  const flags = view.getUint32(16, true)

  const vertsBytes = vertexCount * 3 * 4
  const normsBytes = vertexCount * 3 * 4
  const trisBytes = triangleCount * 3 * 4
  const expectedTotal = 24 + vertsBytes + normsBytes + trisBytes
  if (bytes.byteLength !== expectedTotal) {
    throw new MedicalSpatialApiError({
      code: "CORRUPT_ASSET",
      message: `Surface binary geometry byteLength ${bytes.byteLength} does not match expected ${expectedTotal}.`,
      httpStatus: 422,
      retryable: false,
    })
  }

  // Copy into cleanly aligned ArrayBuffers so typed array views work regardless of byteOffset alignment
  const vertsBuf = bytes.slice(24, 24 + vertsBytes)
  const normsBuf = bytes.slice(24 + vertsBytes, 24 + vertsBytes + normsBytes)
  const trisBuf = bytes.slice(24 + vertsBytes + normsBytes, expectedTotal)

  const vertices = new Float32Array(
    vertsBuf.buffer,
    vertsBuf.byteOffset,
    vertexCount * 3,
  )
  const normals = new Float32Array(
    normsBuf.buffer,
    normsBuf.byteOffset,
    vertexCount * 3,
  )
  const indices = new Uint32Array(
    trisBuf.buffer,
    trisBuf.byteOffset,
    triangleCount * 3,
  )

  for (let i = 0; i < vertices.length; i += 1) {
    if (!Number.isFinite(vertices[i]) || !Number.isFinite(normals[i])) {
      throw new MedicalSpatialApiError({
        code: "CORRUPT_ASSET",
        message: "Surface binary geometry contains non-finite vertex or normal values.",
        httpStatus: 422,
        retryable: false,
      })
    }
  }
  for (let i = 0; i < indices.length; i += 1) {
    if (indices[i] >= vertexCount) {
      throw new MedicalSpatialApiError({
        code: "CORRUPT_ASSET",
        message: `Surface binary geometry triangle index ${indices[i]} exceeds vertexCount ${vertexCount}.`,
        httpStatus: 422,
        retryable: false,
      })
    }
  }

  return {
    formatVersion: SURFACE_BINARY_FORMAT_VERSION,
    vertexCount,
    triangleCount,
    flags,
    vertices,
    normals,
    indices,
  }
}

function decodeBase64ToBytes(encoded: string): Uint8Array {
  const binary = globalThis.atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function unpackMaskSliceFromOutput(
  output: SegmentationReadMaskOutput,
  rawBytes: Uint8Array,
  localZ: number,
): Uint8Array {
  const [dx, dy, dz] = output.dimensionsXYZ
  if (!Number.isInteger(localZ) || localZ < 0 || localZ >= dz) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `localZ ${localZ} is out of bounds for ROI depth dz=${dz}.`,
      httpStatus: 400,
      retryable: false,
      operationId: "segmentation.readMask",
    })
  }
  const planePixels = dx * dy
  if (output.encoding === "u8-base64") {
    const start = localZ * planePixels
    return rawBytes.slice(start, start + planePixels)
  }
  const stride = output.rowStrideBytes
  const sliceOffset = localZ * dy * stride
  const unpacked = new Uint8Array(planePixels)
  for (let y = 0; y < dy; y += 1) {
    const rowByteOffset = sliceOffset + y * stride
    const rowPixelOffset = y * dx
    for (let x = 0; x < dx; x += 1) {
      const byteVal = rawBytes[rowByteOffset + (x >> 3)]
      unpacked[rowPixelOffset + x] = (byteVal >> (x & 7)) & 1
    }
  }
  return unpacked
}

function isTerminalJobStatus(status: JobRecord["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled"
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error("Aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

interface ParsedSseBlock {
  readonly id?: string
  readonly event: string
  readonly data: string
}

function parseSseFrame(rawBlock: string): ParsedSseBlock | null {
  const lines = rawBlock.split(/\r?\n/)
  let eventName = "message"
  let id: string | undefined
  const dataLines: string[] = []

  for (const line of lines) {
    if (!line || line.startsWith(":")) continue
    const colonIdx = line.indexOf(":")
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1)
    if (value.startsWith(" ")) {
      value = value.slice(1)
    }
    if (field === "event") {
      eventName = value
    } else if (field === "id") {
      id = value
    } else if (field === "data") {
      dataLines.push(value)
    }
  }

  if (dataLines.length === 0) return null
  return {
    ...(id !== undefined ? { id } : {}),
    event: eventName,
    data: dataLines.join("\n"),
  }
}

function assertSyncOperationResponse<TData>(
  res: SyncOperationResponse<TData> | AsyncOperationResponse,
  operationId: string,
): SyncOperationResponse<TData> {
  if (isAsyncOperationResponse(res)) {
    throw new MedicalSpatialApiError({
      code: "INTERNAL_ERROR",
      message: `Unexpected async response from ${operationId}.`,
      httpStatus: 202,
      retryable: false,
      operationId,
    })
  }
  return res
}

function formatRangeHeader(range: ByteRangeSpec): string {
  if (typeof range === "string") {
    const trimmed = range.trim()
    return trimmed.toLowerCase().startsWith("bytes=")
      ? trimmed
      : `bytes=${trimmed}`
  }
  return range.end !== undefined
    ? `bytes=${range.start}-${range.end}`
    : `bytes=${range.start}-`
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

function roundCoord(value: number): number {
  return normalizeZero(Math.round(value * 1e6) / 1e6)
}

function voxelToWorldLPS(
  voxelToWorld: readonly number[],
  x: number,
  y: number,
  z: number,
): Vec3 {
  const lx =
    voxelToWorld[0] * x +
    voxelToWorld[1] * y +
    voxelToWorld[2] * z +
    voxelToWorld[3]
  const ly =
    voxelToWorld[4] * x +
    voxelToWorld[5] * y +
    voxelToWorld[6] * z +
    voxelToWorld[7]
  const lz =
    voxelToWorld[8] * x +
    voxelToWorld[9] * y +
    voxelToWorld[10] * z +
    voxelToWorld[11]
  return [roundCoord(lx), roundCoord(ly), roundCoord(lz)]
}

function isReadableStreamLike(
  value: unknown,
): value is ReadableStream<Uint8Array> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as ReadableStream<Uint8Array>).getReader === "function"
  )
}

export interface ExportWaitOptions {
  pollIntervalMs?: number
  timeoutMs?: number
  onProgress?: (job: JobRecord) => void
  signal?: AbortSignal
}

export interface ExportNiftiOptions {
  segmentation: ArtifactRef
  segmentIds?: string[]
  compression?: NiftiExportCompression
  niftiVersion?: NiftiExportVersion
  exportId?: string
  idempotencyKey?: string
  signal?: AbortSignal
}

export interface ExportNiftiResult {
  jobId: string
  status: JobRecord["status"]
  replayed: boolean
  job: JobRecord
  receipt: OperationReceipt | null
  output: ExportNiftiOutput
}

export interface ExportNiftiJobHandle {
  jobId: string
  status: JobRecord["status"]
  replayed: boolean
  getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  waitForResult: (options?: ExportWaitOptions) => Promise<ExportNiftiResult>
}

export interface ExportVolumeNiftiOptions {
  volume: ArtifactRef
  compression?: NiftiExportCompression
  niftiVersion?: NiftiExportVersion
  exportId?: string
  idempotencyKey?: string
  signal?: AbortSignal
}

export interface ExportVolumeNiftiResult {
  jobId: string
  status: JobRecord["status"]
  replayed: boolean
  job: JobRecord
  receipt: OperationReceipt | null
  output: ExportVolumeNiftiOutput
}

export interface ExportVolumeNiftiJobHandle {
  jobId: string
  status: JobRecord["status"]
  replayed: boolean
  getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  waitForResult: (
    options?: ExportWaitOptions,
  ) => Promise<ExportVolumeNiftiResult>
}

export interface ExportSegOptions {
  segmentation: ArtifactRef
  segmentIds?: string[]
  omitEmptyFrames?: boolean
  seriesDescription?: string
  exportId?: string
  idempotencyKey?: string
  signal?: AbortSignal
}

export interface ExportSegResult {
  jobId: string
  status: JobRecord["status"]
  replayed: boolean
  job: JobRecord
  receipt: OperationReceipt | null
  output: ExportSegOutput
}

export interface ExportSegJobHandle {
  jobId: string
  status: JobRecord["status"]
  replayed: boolean
  getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  waitForResult: (options?: ExportWaitOptions) => Promise<ExportSegResult>
}

export interface ExportMeshOptions {
  mesh: ArtifactRef
  exportId?: string
  idempotencyKey?: string
  signal?: AbortSignal
}

export interface ExportMeshResult {
  jobId: string
  status: JobRecord["status"]
  replayed: boolean
  job: JobRecord
  receipt: OperationReceipt | null
  output: ExportMeshOutput
}

export interface ExportMeshJobHandle {
  jobId: string
  status: JobRecord["status"]
  replayed: boolean
  getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  waitForResult: (options?: ExportWaitOptions) => Promise<ExportMeshResult>
}

export interface SceneSaveOptions {
  readonly name: string
  readonly description?: string | null
  readonly sceneArtifactId?: string
  readonly volumeRef: ArtifactRef
  readonly segmentationRef?: ArtifactRef | null
  readonly meshRefs?: readonly ArtifactRef[]
  readonly measurementRefs?: readonly ArtifactRef[]
  readonly draftId?: string | null
  readonly viewport: SceneViewportState
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface SceneSaveResult extends SceneSaveOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface SceneListOptions {
  readonly volumeId?: string
  readonly limit?: number
  readonly signal?: AbortSignal
}

export class ProjectClient {
  readonly workspaceId: string
  readonly projectId: string
  private readonly client: MedicalSpatialClient

  readonly artifacts: {
    list: (
      options?: Omit<ListArtifactsOptions, "workspaceId" | "projectId">,
    ) => Promise<ArtifactListData>
    getRevision: (
      artifactId: string,
      revision: number,
      options?: Omit<GetArtifactRevisionOptions, "workspaceId" | "projectId">,
    ) => Promise<ArtifactRevisionDetailData>
  }

  readonly assets: {
    read: (
      assetId: string,
      options?: Omit<ReadAssetOptions, "workspaceId" | "projectId">,
    ) => Promise<ReadAssetResponse>
  }

  readonly uploads: {
    createSession: (
      options?: Omit<CreateUploadSessionOptions, "workspaceId" | "projectId">,
    ) => Promise<UploadSession>
    uploadFile: (
      uploadSessionId: string,
      options: Omit<UploadSessionFileOptions, "workspaceId" | "projectId">,
    ) => Promise<UploadFileStageData>
    getSession: (
      uploadSessionId: string,
      options?: Omit<GetUploadSessionOptions, "workspaceId" | "projectId">,
    ) => Promise<UploadSession>
  }

  readonly studies: {
    importFromDirectory: (
      options: StudyImportFromDirectoryOptions,
    ) => Promise<StudyImportResult>
    importFromUpload: (
      options: StudyImportFromUploadOptions,
    ) => Promise<StudyImportResult>
  }

  readonly volumes: {
    readAxialSlice: (
      volumeId: string,
      revision: number,
      sliceIndex: number,
      options?: ReadAxialSliceOptions,
    ) => Promise<AxialSliceReadResult>
  }

  readonly segmentations: {
    importFromDirectory: (
      options: SegmentationImportFromDirectoryOptions,
    ) => Promise<SegmentationImportResult>
    importFromUpload: (
      options: SegmentationImportFromUploadOptions,
    ) => Promise<SegmentationImportResult>
    inspect: (
      segmentationId: string,
      revision: number,
      options?: { signal?: AbortSignal },
    ) => Promise<SegmentationInspectOutput>
    readMask: (
      segmentationId: string,
      revision: number,
      options: SegmentationReadMaskOptions,
    ) => Promise<SegmentationReadMaskResult>
    union: (
      options: SegmentationBooleanOptions,
    ) => Promise<SegmentationBooleanJobHandle>
    intersect: (
      options: SegmentationBooleanOptions,
    ) => Promise<SegmentationBooleanJobHandle>
    subtract: (
      options: SegmentationBooleanOptions,
    ) => Promise<SegmentationBooleanJobHandle>
    components: (
      options: SegmentationComponentsOptions,
    ) => Promise<SegmentationComponentsJobHandle>
    morphology: (
      options: SegmentationMorphologyOptions,
    ) => Promise<P1JobHandle<SegmentationMorphologyOutput>>
    filterIslands: (
      options: SegmentationFilterIslandsOptions,
    ) => Promise<P1JobHandle<SegmentationFilterIslandsOutput>>
    interpolate: (
      options: SegmentationInterpolateOptions,
    ) => Promise<P1JobHandle<SegmentationInterpolateOutput>>
    regionGrow: (
      options: SegmentationRegionGrowOptions,
    ) => Promise<P1JobHandle<SegmentationRegionGrowOutput>>
  }

  readonly nifti: {
    inspectHeader: (
      options: NiftiInspectHeaderOptions,
    ) => Promise<NiftiInspectHeaderOutput>
    importVolume: (
      options: NiftiImportVolumeOptions,
    ) => Promise<NiftiImportVolumeResult>
    importMask: (
      options: NiftiImportMaskOptions,
    ) => Promise<NiftiImportMaskResult>
  }

  readonly drafts: {
    create: (options: DraftCreateOptions) => Promise<DraftCreateResult>
    inspect: (
      draftId: string,
      options?: { signal?: AbortSignal },
    ) => Promise<DraftInspectOutput>
    list: (options?: DraftListOptions) => Promise<DraftListOutput>
    applyStroke: (options: ApplyStrokeOptions) => Promise<ApplyStrokeResult>
    undo: (options: DraftUndoOptions) => Promise<DraftUndoResult>
    redo: (options: DraftRedoOptions) => Promise<DraftRedoResult>
    compactCheckpoint: (
      options: CompactCheckpointOptions,
    ) => Promise<CompactCheckpointResult>
    applyContour: (options: ApplyContourOptions) => Promise<ApplyContourResult>
    applyPatch: (options: ApplyPatchOptions) => Promise<ApplyPatchResult>
    updateSegmentSemantics: (
      options: UpdateSegmentSemanticsOptions,
    ) => Promise<UpdateSegmentSemanticsResult>
    submitReview: (
      options: DraftSubmitReviewOptions,
    ) => Promise<DraftSubmitReviewResult>
  }

  readonly reviews: {
    validateCandidate: (
      options: ReviewValidateCandidateOptions,
    ) => Promise<ReviewValidateCandidateOutput>
    submit: (
      options: DraftSubmitReviewOptions,
    ) => Promise<DraftSubmitReviewResult>
    inspect: (
      reviewId: string,
      options?: ReviewInspectOptions,
    ) => Promise<ReviewInspectOutput>
    list: (options?: ReviewListOptions) => Promise<ReviewListOutput>
    approve: (options: ReviewApproveOptions) => Promise<ReviewApproveResult>
    reject: (options: ReviewRejectOptions) => Promise<ReviewRejectResult>
    adoptToDraft: (
      options: ReviewAdoptToDraftOptions,
    ) => Promise<ReviewAdoptToDraftResult>
    getApprovedHead: (
      artifactId: string,
      options?: { signal?: AbortSignal },
    ) => Promise<ReviewGetApprovedHeadOutput>
    setPolicy: (
      options: ReviewSetPolicyOptions,
    ) => Promise<ReviewSetPolicyResult>
  }

  readonly comments: {
    create: (options: CommentCreateOptions) => Promise<CommentCreateResult>
    send: (options: CommentSendOptions) => Promise<CommentSendResult>
    inspect: (
      commentId: string,
      options?: CommentInspectOptions,
    ) => Promise<CommentInspectOutput>
    list: (options?: CommentListOptions) => Promise<CommentListOutput>
    relocate: (options: CommentRelocateOptions) => Promise<CommentRelocateOutput>
    reply: (options: CommentReplyOptions) => Promise<CommentReplyResult>
    resolve: (options: CommentResolveOptions) => Promise<CommentResolveResult>
    claimDelivery: (
      options: CommentClaimDeliveryOptions,
    ) => Promise<CommentClaimDeliveryResult>
    reassignDelivery: (
      options: CommentReassignDeliveryOptions,
    ) => Promise<CommentReassignDeliveryResult>
    inspectDelivery: (
      deliveryId: string,
      options?: CommentInspectDeliveryOptions,
    ) => Promise<CommentInspectDeliveryOutput>
    listDeliveries: (
      options?: CommentListDeliveriesOptions,
    ) => Promise<CommentListDeliveriesOutput>
    cancelDelivery: (
      options: CommentCancelDeliveryOptions,
    ) => Promise<CommentCancelDeliveryResult>
  }

  readonly runs: {
    create: (options: RunCreateOptions) => Promise<RunCreateResult>
    recordStep: (options: RunRecordStepOptions) => Promise<RunRecordStepResult>
    complete: (options: RunCompleteOptions) => Promise<RunCompleteResult>
    cancel: (options: RunCancelOptions) => Promise<RunCancelResult>
    inspect: (
      runId: string,
      options?: RunInspectOptions,
    ) => Promise<RunInspectOutput>
    list: (options?: RunListOptions) => Promise<RunListOutput>
    listEvents: (
      runId: string,
      options?: RunListEventsOptions,
    ) => Promise<RunListEventsOutput>
    archive: (options: RunArchiveOptions) => Promise<RunArchiveResult>
    replay: (options: RunReplayOptions) => Promise<RunReplayOutput>
    recompute: (options: RunRecomputeOptions) => Promise<RunRecomputeResult>
    subscribeEvents: (
      runId: string,
      options?: Omit<SubscribeRunEventsOptions, "workspaceId" | "projectId">,
    ) => AsyncGenerator<RunSseStreamItem, void, unknown>
    readEventsSnapshot: (
      runId: string,
      options?: Omit<ReadRunEventsSnapshotOptions, "workspaceId" | "projectId">,
    ) => Promise<RunEventsSnapshotResult>
  }

  readonly history: {
    diff: (options: HistoryDiffOptions) => Promise<HistoryDiffOutput>
    restore: (options: HistoryRestoreOptions) => Promise<HistoryRestoreResult>
  }

  readonly observations: {
    overview: (options: ImageOverviewOptions) => Promise<ImageOverviewOutput>
    montage: (options: ImageMontageOptions) => Promise<ImageMontageOutput>
    slice: (options: ImageSliceOptions) => Promise<ImageSliceOutput>
    crop: (options: ImageCropOptions) => Promise<ImageCropOutput>
    sample: (options: ImageSampleOptions) => Promise<ImageSampleOutput>
    overlay: (
      options: SegmentationOverlayOptions,
    ) => Promise<SegmentationOverlayOutput>
    bundle: (
      options: ObservationBundleOptions,
    ) => Promise<ObservationBundleOutput>
    viewerSnapshot: (
      options?: ViewerSnapshotOptions,
    ) => Promise<ViewerSnapshotOutput>
  }

  readonly viewSessions: {
    register: (
      sessionId: string,
      options: ViewSessionRegisterOptions,
    ) => Promise<LiveViewSessionRecord>
    heartbeat: (
      sessionId: string,
      options?: ViewSessionHeartbeatOptions,
    ) => Promise<LiveViewSessionRecord>
    disconnect: (
      sessionId: string,
      options?: ViewSessionDisconnectOptions,
    ) => Promise<LiveViewSessionRecord>
    share: (
      sessionId: string,
      options: ViewSessionShareOptions,
    ) => Promise<{ session: LiveViewSessionRecord; grant: ViewShareGrant }>
    revoke: (
      sessionId: string,
      options?: ViewSessionRevokeOptions,
    ) => Promise<LiveViewSessionRecord>
    inspect: (
      sessionId: string,
      options?: { signal?: AbortSignal },
    ) => Promise<LiveViewSessionRecord>
  }

  readonly annotations: {
    createPoint: (
      options: AnnotationCreatePointOptions,
    ) => Promise<AnnotationCreatePointResult>
  }

  readonly spatial: {
    volume: (options: SpatialVolumeOptions) => Promise<SpatialVolumeJobHandle>
    reconstruct: (
      options: SpatialReconstructOptions,
    ) => Promise<SpatialReconstructJobHandle>
    inspectMesh: (
      mesh: ArtifactRef,
      options?: { signal?: AbortSignal },
    ) => Promise<SpatialInspectMeshOutput>
    compareGrids: (
      options: SpatialCompareGridsOptions,
    ) => Promise<SpatialCompareGridsOutput>
    transformPoint: (
      options: SpatialTransformPointOptions,
    ) => Promise<SpatialTransformPointOutput>
    resample: (
      options: SpatialResampleOptions,
    ) => Promise<SpatialResampleJobHandle>
    splitByPlane: (
      options: SpatialSplitByPlaneOptions,
    ) => Promise<SpatialSplitByPlaneJobHandle>
    distance: (
      options: SpatialDistanceOptions,
    ) => Promise<SpatialDistanceJobHandle>
    inspectDistance: (
      measurement: ArtifactRef,
      options?: { signal?: AbortSignal },
    ) => Promise<SpatialInspectDistanceOutput>
    register: (
      options: SpatialRegisterOptions,
    ) => Promise<P1JobHandle<SpatialRegisterOutput>>
    importFlirtRegistration: (
      options: SpatialImportFlirtRegistrationOptions,
    ) => Promise<SpatialImportFlirtRegistrationResult>
  }

  readonly vascular: {
    territory: (
      options: VascularTerritoryOptions,
    ) => Promise<P1JobHandle<VascularTerritoryOutput>>
  }

  readonly algorithm: {
    readRoiInput: (
      options: AlgorithmReadRoiInputOptions,
    ) => Promise<AlgorithmReadRoiInputOutput>
    submitResult: (
      options: AlgorithmSubmitResultOptions,
    ) => Promise<AlgorithmSubmitResultJobHandle>
    inspectResult: (
      artifact: ArtifactRef,
      options?: { signal?: AbortSignal },
    ) => Promise<AlgorithmInspectResultOutput>
  }

  readonly exports: {
    nifti: (options: ExportNiftiOptions) => Promise<ExportNiftiJobHandle>
    volumeNifti: (
      options: ExportVolumeNiftiOptions,
    ) => Promise<ExportVolumeNiftiJobHandle>
    seg: (options: ExportSegOptions) => Promise<ExportSegJobHandle>
    mesh: (options: ExportMeshOptions) => Promise<ExportMeshJobHandle>
    inspect: (
      exportId: string,
      options?: { signal?: AbortSignal },
    ) => Promise<ExportInspectOutput>
  }

  readonly scenes: {
    save: (options: SceneSaveOptions) => Promise<SceneSaveResult>
    inspect: (
      scene: ArtifactRef,
      options?: { signal?: AbortSignal },
    ) => Promise<SceneInspectOutput>
    list: (options?: SceneListOptions) => Promise<SceneListOutput>
  }

  readonly exec: {
    getAvailability: (options?: {
      signal?: AbortSignal
    }) => Promise<ExecGetAvailabilityOutput>
    requestAuthorization: (
      options: ExecRequestAuthorizationOptions,
    ) => Promise<ExecRequestAuthorizationResult>
    decideAuthorization: (
      options: ExecDecideAuthorizationOptions,
    ) => Promise<ExecDecideAuthorizationResult>
    inspectAuthorization: (
      authorizationId: string,
      options?: { signal?: AbortSignal },
    ) => Promise<ExecInspectAuthorizationOutput>
    listAuthorizations: (
      options?: ExecListAuthorizationsOptions,
    ) => Promise<ExecListAuthorizationsOutput>
    run: (options: ExecRunOptions) => Promise<ExecRunResult>
    cancel: (options: ExecCancelOptions) => Promise<ExecCancelOutput>
  }

  constructor(
    client: MedicalSpatialClient,
    workspaceId: string,
    projectId: string,
  ) {
    this.client = client
    this.workspaceId = workspaceId
    this.projectId = projectId

    this.artifacts = Object.freeze({
      list: (options?: Omit<ListArtifactsOptions, "workspaceId" | "projectId">) =>
        this.client.artifacts.list({
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      getRevision: (
        artifactId: string,
        revision: number,
        options?: Omit<GetArtifactRevisionOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.artifacts.getRevision(artifactId, revision, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
    })

    this.assets = Object.freeze({
      read: (
        assetId: string,
        options?: Omit<ReadAssetOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.assets.read(assetId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
    })

    this.uploads = Object.freeze({
      createSession: (
        options?: Omit<CreateUploadSessionOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.uploads.createSession({
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      uploadFile: (
        uploadSessionId: string,
        options: Omit<UploadSessionFileOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.uploads.uploadFile(uploadSessionId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      getSession: (
        uploadSessionId: string,
        options?: Omit<GetUploadSessionOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.uploads.getSession(uploadSessionId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
    })

    this.studies = Object.freeze({
      importFromDirectory: (options: StudyImportFromDirectoryOptions) =>
        this.runStudyImport(
          {
            source: {
              kind: "directory",
              directoryPath: options.directoryPath,
            },
            ...(options.name !== undefined ? { name: options.name } : {}),
            ...(options.studyArtifactId !== undefined
              ? { studyArtifactId: options.studyArtifactId }
              : {}),
            ...(options.volumeArtifactId !== undefined
              ? { volumeArtifactId: options.volumeArtifactId }
              : {}),
          },
          options,
        ),
      importFromUpload: (options: StudyImportFromUploadOptions) =>
        this.runStudyImport(
          {
            source: {
              kind: "uploadSession",
              uploadSessionId: options.uploadSessionId,
            },
            ...(options.name !== undefined ? { name: options.name } : {}),
            ...(options.studyArtifactId !== undefined
              ? { studyArtifactId: options.studyArtifactId }
              : {}),
            ...(options.volumeArtifactId !== undefined
              ? { volumeArtifactId: options.volumeArtifactId }
              : {}),
          },
          options,
        ),
    })

    this.volumes = Object.freeze({
      readAxialSlice: (
        volumeId: string,
        revision: number,
        sliceIndex: number,
        options?: ReadAxialSliceOptions,
      ) => this.readAxialSlice(volumeId, revision, sliceIndex, options),
    })

    this.segmentations = Object.freeze({
      importFromDirectory: (options: SegmentationImportFromDirectoryOptions) =>
        this.importSegmentation({
          kind: "directory",
          ...options,
        }),
      importFromUpload: (options: SegmentationImportFromUploadOptions) =>
        this.importSegmentation({
          kind: "uploadSession",
          ...options,
        }),
      inspect: (
        segmentationId: string,
        revision: number,
        options?: { signal?: AbortSignal },
      ) =>
        this.inspectSegmentation(
          { id: segmentationId, revision },
          options,
        ),
      readMask: (
        segmentationId: string,
        revision: number,
        options: SegmentationReadMaskOptions,
      ) =>
        this.readSegmentationMask(
          { id: segmentationId, revision },
          options,
        ),
      union: (options: SegmentationBooleanOptions) =>
        this.submitSegmentationBoolean("union", options),
      intersect: (options: SegmentationBooleanOptions) =>
        this.submitSegmentationBoolean("intersect", options),
      subtract: (options: SegmentationBooleanOptions) =>
        this.submitSegmentationBoolean("subtract", options),
      components: (options: SegmentationComponentsOptions) =>
        this.submitSegmentationComponents(options),
      morphology: (options: SegmentationMorphologyOptions) =>
        this.submitSegmentationMorphology(options),
      filterIslands: (options: SegmentationFilterIslandsOptions) =>
        this.submitSegmentationFilterIslands(options),
      interpolate: (options: SegmentationInterpolateOptions) =>
        this.submitSegmentationInterpolate(options),
      regionGrow: (options: SegmentationRegionGrowOptions) =>
        this.submitSegmentationRegionGrow(options),
    })

    this.nifti = Object.freeze({
      inspectHeader: (options: NiftiInspectHeaderOptions) =>
        this.inspectNiftiHeader(options),
      importVolume: (options: NiftiImportVolumeOptions) =>
        this.importNiftiVolume(options),
      importMask: (options: NiftiImportMaskOptions) =>
        this.importNiftiMask(options),
    })

    this.drafts = Object.freeze({
      create: (options: DraftCreateOptions) => this.createDraft(options),
      inspect: (draftId: string, options?: { signal?: AbortSignal }) =>
        this.inspectDraft(draftId, options),
      list: (options?: DraftListOptions) => this.listDrafts(options),
      applyStroke: (options: ApplyStrokeOptions) => this.applyStroke(options),
      undo: (options: DraftUndoOptions) => this.undoDraft(options),
      redo: (options: DraftRedoOptions) => this.redoDraft(options),
      compactCheckpoint: (options: CompactCheckpointOptions) =>
        this.compactDraftCheckpoint(options),
      applyContour: (options: ApplyContourOptions) => this.applyContour(options),
      applyPatch: (options: ApplyPatchOptions) => this.applyPatch(options),
      updateSegmentSemantics: (options: UpdateSegmentSemanticsOptions) =>
        this.updateSegmentSemantics(options),
      submitReview: (options: DraftSubmitReviewOptions) =>
        this.submitDraftReview(options),
    })

    this.reviews = Object.freeze({
      validateCandidate: (options: ReviewValidateCandidateOptions) =>
        this.validateReviewCandidate(options),
      submit: (options: DraftSubmitReviewOptions) =>
        this.submitDraftReview(options),
      inspect: (reviewId: string, options?: ReviewInspectOptions) =>
        this.inspectReview(reviewId, options),
      list: (options?: ReviewListOptions) => this.listReviews(options),
      approve: (options: ReviewApproveOptions) => this.approveReview(options),
      reject: (options: ReviewRejectOptions) => this.rejectReview(options),
      adoptToDraft: (options: ReviewAdoptToDraftOptions) =>
        this.adoptReviewToDraft(options),
      getApprovedHead: (
        artifactId: string,
        options?: { signal?: AbortSignal },
      ) => this.getApprovedHead(artifactId, options),
      setPolicy: (options: ReviewSetPolicyOptions) =>
        this.setReviewPolicy(options),
    })

    this.comments = Object.freeze({
      create: (options: CommentCreateOptions) => this.createComment(options),
      send: (options: CommentSendOptions) => this.sendComment(options),
      inspect: (commentId: string, options?: CommentInspectOptions) =>
        this.inspectComment(commentId, options),
      list: (options?: CommentListOptions) => this.listComments(options),
      relocate: (options: CommentRelocateOptions) =>
        this.relocateComment(options),
      reply: (options: CommentReplyOptions) => this.replyToComment(options),
      resolve: (options: CommentResolveOptions) => this.resolveComment(options),
      claimDelivery: (options: CommentClaimDeliveryOptions) =>
        this.claimCommentDelivery(options),
      reassignDelivery: (options: CommentReassignDeliveryOptions) =>
        this.reassignCommentDelivery(options),
      inspectDelivery: (
        deliveryId: string,
        options?: CommentInspectDeliveryOptions,
      ) => this.inspectCommentDelivery(deliveryId, options),
      listDeliveries: (options?: CommentListDeliveriesOptions) =>
        this.listCommentDeliveries(options),
      cancelDelivery: (options: CommentCancelDeliveryOptions) =>
        this.cancelCommentDelivery(options),
    })

    this.runs = Object.freeze({
      create: (options: RunCreateOptions) => this.createRun(options),
      recordStep: (options: RunRecordStepOptions) => this.recordRunStep(options),
      complete: (options: RunCompleteOptions) => this.completeRun(options),
      cancel: (options: RunCancelOptions) => this.cancelRun(options),
      inspect: (runId: string, options?: RunInspectOptions) =>
        this.inspectRun(runId, options),
      list: (options?: RunListOptions) => this.listRuns(options),
      listEvents: (runId: string, options?: RunListEventsOptions) =>
        this.listRunEvents(runId, options),
      archive: (options: RunArchiveOptions) => this.archiveRun(options),
      replay: (options: RunReplayOptions) => this.replayRun(options),
      recompute: (options: RunRecomputeOptions) => this.recomputeRun(options),
      subscribeEvents: (
        runId: string,
        options?: Omit<SubscribeRunEventsOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.subscribeRunEvents(runId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      readEventsSnapshot: (
        runId: string,
        options?: Omit<ReadRunEventsSnapshotOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.readRunEventsSnapshot(runId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
    })

    this.history = Object.freeze({
      diff: (options: HistoryDiffOptions) => this.diffHistory(options),
      restore: (options: HistoryRestoreOptions) => this.restoreHistory(options),
    })

    this.observations = Object.freeze({
      overview: (options: ImageOverviewOptions) => this.imageOverview(options),
      montage: (options: ImageMontageOptions) => this.imageMontage(options),
      slice: (options: ImageSliceOptions) => this.imageSlice(options),
      crop: (options: ImageCropOptions) => this.imageCrop(options),
      sample: (options: ImageSampleOptions) => this.imageSample(options),
      overlay: (options: SegmentationOverlayOptions) =>
        this.segmentationOverlay(options),
      bundle: (options: ObservationBundleOptions) =>
        this.observationBundle(options),
      viewerSnapshot: (options?: ViewerSnapshotOptions) =>
        this.viewerSnapshot(options),
    })

    this.viewSessions = Object.freeze({
      register: (sessionId: string, options: ViewSessionRegisterOptions) =>
        this.client.registerViewSession(sessionId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      heartbeat: (sessionId: string, options?: ViewSessionHeartbeatOptions) =>
        this.client.heartbeatViewSession(sessionId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      disconnect: (sessionId: string, options?: ViewSessionDisconnectOptions) =>
        this.client.disconnectViewSession(sessionId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      share: (sessionId: string, options: ViewSessionShareOptions) =>
        this.client.shareViewSession(sessionId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      revoke: (sessionId: string, options?: ViewSessionRevokeOptions) =>
        this.client.revokeViewSession(sessionId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      inspect: (sessionId: string, options?: { signal?: AbortSignal }) =>
        this.client.inspectViewSession(sessionId, {
          workspaceId: this.workspaceId,
          projectId: this.projectId,
          signal: options?.signal,
        }),
    })

    this.annotations = Object.freeze({
      createPoint: (options: AnnotationCreatePointOptions) =>
        this.createPointLandmark(options),
    })

    this.spatial = Object.freeze({
      volume: (options: SpatialVolumeOptions) =>
        this.submitSpatialVolume(options),
      reconstruct: (options: SpatialReconstructOptions) =>
        this.submitSpatialReconstruct(options),
      inspectMesh: (mesh: ArtifactRef, options?: { signal?: AbortSignal }) =>
        this.inspectMesh(mesh, options),
      compareGrids: (options: SpatialCompareGridsOptions) =>
        this.compareGrids(options),
      transformPoint: (options: SpatialTransformPointOptions) =>
        this.transformPoint(options),
      resample: (options: SpatialResampleOptions) =>
        this.submitSpatialResample(options),
      splitByPlane: (options: SpatialSplitByPlaneOptions) =>
        this.submitSpatialSplitByPlane(options),
      distance: (options: SpatialDistanceOptions) =>
        this.submitSpatialDistance(options),
      inspectDistance: (
        measurement: ArtifactRef,
        options?: { signal?: AbortSignal },
      ) => this.inspectDistance(measurement, options),
      register: (options: SpatialRegisterOptions) =>
        this.submitSpatialRegister(options),
      importFlirtRegistration: (
        options: SpatialImportFlirtRegistrationOptions,
      ) => this.importFlirtRegistration(options),
    })

    this.vascular = Object.freeze({
      territory: (options: VascularTerritoryOptions) =>
        this.submitVascularTerritory(options),
    })

    this.algorithm = Object.freeze({
      readRoiInput: (options: AlgorithmReadRoiInputOptions) =>
        this.readAlgorithmRoiInput(options),
      submitResult: (options: AlgorithmSubmitResultOptions) =>
        this.submitAlgorithmResult(options),
      inspectResult: (
        artifact: ArtifactRef,
        options?: { signal?: AbortSignal },
      ) => this.inspectAlgorithmResult(artifact, options),
    })

    this.exports = Object.freeze({
      nifti: (options: ExportNiftiOptions) => this.submitExportNifti(options),
      volumeNifti: (options: ExportVolumeNiftiOptions) =>
        this.submitExportVolumeNifti(options),
      seg: (options: ExportSegOptions) => this.submitExportSeg(options),
      mesh: (options: ExportMeshOptions) => this.submitExportMesh(options),
      inspect: (exportId: string, options?: { signal?: AbortSignal }) =>
        this.inspectExport(exportId, options),
    })

    this.scenes = Object.freeze({
      save: (options: SceneSaveOptions) => this.saveScene(options),
      inspect: (scene: ArtifactRef, options?: { signal?: AbortSignal }) =>
        this.inspectScene(scene, options),
      list: (options?: SceneListOptions) => this.listScenes(options),
    })

    this.exec = Object.freeze({
      requestAuthorization: (options: ExecRequestAuthorizationOptions) =>
        this.requestExecAuthorization(options),
      decideAuthorization: (options: ExecDecideAuthorizationOptions) =>
        this.decideExecAuthorization(options),
      inspectAuthorization: (
        authorizationId: string,
        options?: { signal?: AbortSignal },
      ) => this.inspectExecAuthorization(authorizationId, options),
      listAuthorizations: (options?: ExecListAuthorizationsOptions) =>
        this.listExecAuthorizations(options),
      run: (options: ExecRunOptions) => this.runExecAuthorization(options),
      getAvailability: (options?: { signal?: AbortSignal }) =>
        this.getExecAvailability(options),
      cancel: (options: ExecCancelOptions) =>
        this.cancelExecAuthorization(options),
    })

    Object.freeze(this)
  }

  async saveScene(options: SceneSaveOptions): Promise<SceneSaveResult> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-scene-save-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      name: options.name,
      ...(options.description !== undefined
        ? { description: options.description }
        : {}),
      ...(options.sceneArtifactId !== undefined
        ? { sceneArtifactId: options.sceneArtifactId }
        : {}),
      volumeRef: options.volumeRef,
      ...(options.segmentationRef !== undefined
        ? { segmentationRef: options.segmentationRef }
        : {}),
      ...(options.meshRefs !== undefined
        ? { meshRefs: [...options.meshRefs] }
        : {}),
      ...(options.measurementRefs !== undefined
        ? { measurementRefs: [...options.measurementRefs] }
        : {}),
      ...(options.draftId !== undefined ? { draftId: options.draftId } : {}),
      viewport: options.viewport,
    }
    const res = await this.executeOperation<SceneSaveOutput>(
      "scene.save",
      payload,
      {
        idempotencyKey,
        signal: options.signal,
      },
    )
    if (isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected synchronous response from scene.save.",
        httpStatus: 202,
        retryable: false,
        operationId: "scene.save",
      })
    }
    const data = SceneSaveOutputSchema.parse(res.data)
    if (!res.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in scene.save response.",
        httpStatus: 200,
        retryable: false,
        operationId: "scene.save",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(res.receipt),
      replayed: Boolean(res.replayed),
    }
  }

  async inspectScene(
    scene: ArtifactRef,
    options?: { signal?: AbortSignal },
  ): Promise<SceneInspectOutput> {
    const res = await this.executeOperation<SceneInspectOutput>(
      "scene.inspect",
      {
        schemaVersion: 1,
        scene,
      },
      { signal: options?.signal },
    )
    if (isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected synchronous response from scene.inspect.",
        httpStatus: 202,
        retryable: false,
        operationId: "scene.inspect",
      })
    }
    return SceneInspectOutputSchema.parse(res.data)
  }

  async listScenes(options?: SceneListOptions): Promise<SceneListOutput> {
    const res = await this.executeOperation<SceneListOutput>(
      "scene.list",
      {
        schemaVersion: 1,
        ...(options?.volumeId !== undefined
          ? { volumeId: options.volumeId }
          : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      },
      { signal: options?.signal },
    )
    if (isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected synchronous response from scene.list.",
        httpStatus: 202,
        retryable: false,
        operationId: "scene.list",
      })
    }
    return SceneListOutputSchema.parse(res.data)
  }

  async submitExportNifti(
    options: ExportNiftiOptions,
  ): Promise<ExportNiftiJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-export-nifti-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      segmentation: options.segmentation,
      ...(options.segmentIds ? { segmentIds: options.segmentIds } : {}),
      ...(options.compression ? { compression: options.compression } : {}),
      ...(options.niftiVersion ? { niftiVersion: options.niftiVersion } : {}),
      ...(options.exportId ? { exportId: options.exportId } : {}),
    }
    const res = await this.executeOperation("export.nifti", payload, {
      idempotencyKey,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from export.nifti.",
        httpStatus: 200,
        retryable: false,
        operationId: "export.nifti",
      })
    }
    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, { workspaceId: this.workspaceId, signal: opts?.signal }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, { workspaceId: this.workspaceId, signal: opts?.signal }),
      waitForResult: async (waitOpts?: ExportWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `export.nifti job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "export.nifti",
          })
        }
        const output = ExportNiftiOutputSchema.parse(job.result)
        return { jobId: job.jobId, status: job.status, replayed, job, receipt: job.receipt, output }
      },
    }
  }

  async submitExportVolumeNifti(
    options: ExportVolumeNiftiOptions,
  ): Promise<ExportVolumeNiftiJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-export-vol-nifti-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      volume: options.volume,
      ...(options.compression ? { compression: options.compression } : {}),
      ...(options.niftiVersion ? { niftiVersion: options.niftiVersion } : {}),
      ...(options.exportId ? { exportId: options.exportId } : {}),
    }
    const res = await this.executeOperation("export.volumeNifti", payload, {
      idempotencyKey,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message:
          "Expected asynchronous job response from export.volumeNifti.",
        httpStatus: 200,
        retryable: false,
        operationId: "export.volumeNifti",
      })
    }
    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: ExportWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `export.volumeNifti job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "export.volumeNifti",
          })
        }
        const output = ExportVolumeNiftiOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
        }
      },
    }
  }

  async submitExportSeg(
    options: ExportSegOptions,
  ): Promise<ExportSegJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-export-seg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      segmentation: options.segmentation,
      ...(options.segmentIds ? { segmentIds: options.segmentIds } : {}),
      ...(options.omitEmptyFrames !== undefined
        ? { omitEmptyFrames: options.omitEmptyFrames }
        : {}),
      ...(options.seriesDescription
        ? { seriesDescription: options.seriesDescription }
        : {}),
      ...(options.exportId ? { exportId: options.exportId } : {}),
    }
    const res = await this.executeOperation("export.seg", payload, {
      idempotencyKey,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from export.seg.",
        httpStatus: 200,
        retryable: false,
        operationId: "export.seg",
      })
    }
    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, { workspaceId: this.workspaceId, signal: opts?.signal }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, { workspaceId: this.workspaceId, signal: opts?.signal }),
      waitForResult: async (waitOpts?: ExportWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `export.seg job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "export.seg",
          })
        }
        const output = ExportSegOutputSchema.parse(job.result)
        return { jobId: job.jobId, status: job.status, replayed, job, receipt: job.receipt, output }
      },
    }
  }

  async submitExportMesh(
    options: ExportMeshOptions,
  ): Promise<ExportMeshJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-export-mesh-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      mesh: options.mesh,
      ...(options.exportId ? { exportId: options.exportId } : {}),
    }
    const res = await this.executeOperation("export.mesh", payload, {
      idempotencyKey,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from export.mesh.",
        httpStatus: 200,
        retryable: false,
        operationId: "export.mesh",
      })
    }
    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, { workspaceId: this.workspaceId, signal: opts?.signal }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, { workspaceId: this.workspaceId, signal: opts?.signal }),
      waitForResult: async (waitOpts?: ExportWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `export.mesh job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "export.mesh",
          })
        }
        const output = ExportMeshOutputSchema.parse(job.result)
        return { jobId: job.jobId, status: job.status, replayed, job, receipt: job.receipt, output }
      },
    }
  }

  async inspectExport(
    exportId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ExportInspectOutput> {
    const res = await this.executeOperation(
      "export.inspect",
      { schemaVersion: 1, exportId },
      { signal: options?.signal },
    )
    if (isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected synchronous response from export.inspect.",
        httpStatus: 202,
        retryable: false,
        operationId: "export.inspect",
      })
    }
    return ExportInspectOutputSchema.parse(res.data)
  }

  async submitSpatialVolume(
    options: SpatialVolumeOptions,
  ): Promise<SpatialVolumeJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-spatial-volume-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      segmentation: options.segmentation,
      ...(options.segmentId !== undefined
        ? { segmentId: options.segmentId }
        : {}),
      ...(options.segmentIds !== undefined
        ? { segmentIds: options.segmentIds }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.measurementArtifactId !== undefined
        ? { measurementArtifactId: options.measurementArtifactId }
        : {}),
    }

    const res = await this.executeOperation("spatial.volume", payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from spatial.volume.",
        httpStatus: 200,
        retryable: false,
        operationId: "spatial.volume",
      })
    }

    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: SpatialVolumeWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 120_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `spatial.volume job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "spatial.volume",
          })
        }
        const output = SpatialVolumeOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
          measurement: output.measurement,
          measurementAsset: output.measurementAsset,
          sourceSegmentation: output.sourceSegmentation,
          grid: output.grid,
          algorithmId: output.algorithmId,
          algorithmVersion: output.algorithmVersion,
          definition: output.definition,
          toleranceMm3: output.toleranceMm3,
          affineDeterminant: output.affineDeterminant,
          voxelVolumeMm3: output.voxelVolumeMm3,
          segments: output.segments,
          totalMeasuredSegments: output.totalMeasuredSegments,
          computedAt: output.computedAt,
        }
      },
    }
  }

  async computeVolume(
    options: SpatialVolumeOptions & SpatialVolumeWaitOptions,
  ): Promise<SpatialVolumeResult> {
    const handle = await this.submitSpatialVolume(options)
    return handle.waitForResult({
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      onProgress: options.onProgress,
      signal: options.signal,
    })
  }

  async submitSegmentationBoolean(
    operation: BooleanOperationKind,
    options: SegmentationBooleanOptions,
  ): Promise<SegmentationBooleanJobHandle> {
    const operationId = `segmentation.${operation}`
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-seg-${operation}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      left: options.left,
      right: options.right,
      ...(options.outputMode !== undefined
        ? { outputMode: options.outputMode }
        : {}),
      ...(options.outputSegmentLabel !== undefined
        ? { outputSegmentLabel: options.outputSegmentLabel }
        : {}),
      ...(options.outputSegmentId !== undefined
        ? { outputSegmentId: options.outputSegmentId }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.segmentationArtifactId !== undefined
        ? { segmentationArtifactId: options.segmentationArtifactId }
        : {}),
      ...(options.draftId !== undefined ? { draftId: options.draftId } : {}),
      ...(options.expectedHead !== undefined
        ? { expectedHead: options.expectedHead }
        : {}),
      ...(options.displayState !== undefined
        ? { displayState: options.displayState }
        : {}),
    }

    const res = await this.executeOperation(operationId, payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: `Expected asynchronous job response from ${operationId}.`,
        httpStatus: 200,
        retryable: false,
        operationId,
      })
    }

    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: SegmentationBooleanWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `${operationId} job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId,
          })
        }
        const output = SegmentationBooleanOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
          operation: output.operation,
          outputMode: output.outputMode,
          segmentation: output.segmentation,
          approvedHead: output.approvedHead,
          draft: output.draft,
          left: output.left,
          right: output.right,
          sources: output.sources,
          outputSegment: output.outputSegment,
          leftVoxelCount: output.leftVoxelCount,
          rightVoxelCount: output.rightVoxelCount,
          resultVoxelCount: output.resultVoxelCount,
          resultVolumeMm3: output.resultVolumeMm3,
          resultVolumeMl: output.resultVolumeMl,
          resultLogicalMaskSha256: output.resultLogicalMaskSha256,
          isEmpty: output.isEmpty,
          grid: output.grid,
          computedAt: output.computedAt,
        }
      },
    }
  }

  async booleanOp(
    operation: BooleanOperationKind,
    options: SegmentationBooleanOptions & SegmentationBooleanWaitOptions,
  ): Promise<SegmentationBooleanResult> {
    const handle = await this.submitSegmentationBoolean(operation, options)
    return handle.waitForResult({
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      onProgress: options.onProgress,
      signal: options.signal,
    })
  }

  async submitSegmentationComponents(
    options: SegmentationComponentsOptions,
  ): Promise<SegmentationComponentsJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-seg-components-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      segmentation: options.segmentation,
      segmentId: options.segmentId,
      ...(options.connectivity !== undefined
        ? { connectivity: options.connectivity }
        : {}),
      ...(options.minVoxels !== undefined
        ? { minVoxels: options.minVoxels }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.measurementArtifactId !== undefined
        ? { measurementArtifactId: options.measurementArtifactId }
        : {}),
      ...(options.createDraftFromComponentRank !== undefined
        ? { createDraftFromComponentRank: options.createDraftFromComponentRank }
        : {}),
      ...(options.draftId !== undefined ? { draftId: options.draftId } : {}),
      ...(options.expectedHead !== undefined
        ? { expectedHead: options.expectedHead }
        : {}),
      ...(options.componentArtifactId !== undefined
        ? { componentArtifactId: options.componentArtifactId }
        : {}),
      ...(options.componentSegmentLabel !== undefined
        ? { componentSegmentLabel: options.componentSegmentLabel }
        : {}),
      ...(options.componentSegmentId !== undefined
        ? { componentSegmentId: options.componentSegmentId }
        : {}),
      ...(options.displayState !== undefined
        ? { displayState: options.displayState }
        : {}),
    }

    const res = await this.executeOperation("segmentation.components", payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from segmentation.components.",
        httpStatus: 200,
        retryable: false,
        operationId: "segmentation.components",
      })
    }

    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: SegmentationComponentsWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `segmentation.components job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "segmentation.components",
          })
        }
        const output = SegmentationComponentsOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
          measurement: output.measurement,
          measurementAsset: output.measurementAsset,
          sourceSegmentation: output.sourceSegmentation,
          sourceSegmentId: output.sourceSegmentId,
          connectivity: output.connectivity,
          connectivityDescription: output.connectivityDescription,
          minVoxels: output.minVoxels,
          totalSourceVoxels: output.totalSourceVoxels,
          totalSourceVolumeMm3: output.totalSourceVolumeMm3,
          totalSourceVolumeMl: output.totalSourceVolumeMl,
          totalComponentCount: output.totalComponentCount,
          filteredComponentCount: output.filteredComponentCount,
          excludedComponentCount: output.excludedComponentCount,
          components: output.components,
          extractedComponentRank: output.extractedComponentRank,
          extractedComponentId: output.extractedComponentId,
          componentSegmentation: output.componentSegmentation,
          draft: output.draft,
          grid: output.grid,
          computedAt: output.computedAt,
        }
      },
    }
  }

  async connectedComponents(
    options: SegmentationComponentsOptions & SegmentationComponentsWaitOptions,
  ): Promise<SegmentationComponentsResult> {
    const handle = await this.submitSegmentationComponents(options)
    return handle.waitForResult({
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      onProgress: options.onProgress,
      signal: options.signal,
    })
  }

  async submitSpatialReconstruct(
    options: SpatialReconstructOptions,
  ): Promise<SpatialReconstructJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-spatial-reconstruct-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      segmentation: options.segmentation,
      segmentId: options.segmentId,
      ...(options.meshRole !== undefined ? { meshRole: options.meshRole } : {}),
      ...(options.smoothingIterations !== undefined
        ? { smoothingIterations: options.smoothingIterations }
        : {}),
      ...(options.smoothingPassBand !== undefined
        ? { smoothingPassBand: options.smoothingPassBand }
        : {}),
      ...(options.decimationTargetReduction !== undefined
        ? { decimationTargetReduction: options.decimationTargetReduction }
        : {}),
      ...(options.includeVtp !== undefined
        ? { includeVtp: options.includeVtp }
        : {}),
      ...(options.includeBrowserBinary !== undefined
        ? { includeBrowserBinary: options.includeBrowserBinary }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.meshArtifactId !== undefined
        ? { meshArtifactId: options.meshArtifactId }
        : {}),
    }

    const res = await this.executeOperation("spatial.reconstruct", payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from spatial.reconstruct.",
        httpStatus: 200,
        retryable: false,
        operationId: "spatial.reconstruct",
      })
    }

    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: SpatialReconstructWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `spatial.reconstruct job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "spatial.reconstruct",
          })
        }
        const output = SpatialReconstructOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
          mesh: output.mesh,
          cacheHit: output.cacheHit,
          cachedFromMesh: output.cachedFromMesh,
          isHistorical: output.isHistorical,
          latestSourceRevision: output.latestSourceRevision,
          meshRole: output.meshRole,
          sourceSegmentation: output.sourceSegmentation,
          segmentId: output.segmentId,
          segmentNumber: output.segmentNumber,
          label: output.label,
          boundsLPS: output.boundsLPS,
          vertexCount: output.vertexCount,
          triangleCount: output.triangleCount,
          degenerateTriangleCount: output.degenerateTriangleCount,
          surfaceAreaMm2: output.surfaceAreaMm2,
          meshEnclosedVolumeMm3: output.meshEnclosedVolumeMm3,
          sourceMaskVoxelCount: output.sourceMaskVoxelCount,
          sourceMaskVolumeMm3: output.sourceMaskVolumeMm3,
          sourceMaskVolumeMl: output.sourceMaskVolumeMl,
          vtpAssetRef: output.vtpAssetRef,
          binaryGeometryAssetRef: output.binaryGeometryAssetRef,
          cacheKeySha256: output.cacheKeySha256,
          surfaceSha256: output.surfaceSha256,
        }
      },
    }
  }

  async reconstructSurface(
    options: SpatialReconstructOptions & SpatialReconstructWaitOptions,
  ): Promise<SpatialReconstructResult> {
    const handle = await this.submitSpatialReconstruct(options)
    return handle.waitForResult({
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      onProgress: options.onProgress,
      signal: options.signal,
    })
  }

  async inspectMesh(
    mesh: ArtifactRef,
    options?: { signal?: AbortSignal },
  ): Promise<SpatialInspectMeshOutput> {
    const res = await this.executeOperation<SpatialInspectMeshOutput>(
      "spatial.inspectMesh",
      {
        schemaVersion: 1,
        mesh,
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "spatial.inspectMesh")
    return SpatialInspectMeshOutputSchema.parse(syncRes.data)
  }

  async compareGrids(
    options: SpatialCompareGridsOptions,
  ): Promise<SpatialCompareGridsOutput> {
    const res = await this.executeOperation<SpatialCompareGridsOutput>(
      "spatial.compareGrids",
      {
        schemaVersion: 1,
        source: options.source,
        target: options.target,
        ...(options.toleranceMm !== undefined
          ? { toleranceMm: options.toleranceMm }
          : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "spatial.compareGrids")
    return SpatialCompareGridsOutputSchema.parse(syncRes.data)
  }

  async transformPoint(
    options: SpatialTransformPointOptions,
  ): Promise<SpatialTransformPointOutput> {
    const res = await this.executeOperation<SpatialTransformPointOutput>(
      "spatial.transformPoint",
      {
        schemaVersion: 1,
        points: options.points,
        ...(options.sourceFrameId !== undefined
          ? { sourceFrameId: options.sourceFrameId }
          : {}),
        ...(options.targetFrameId !== undefined
          ? { targetFrameId: options.targetFrameId }
          : {}),
        ...(options.sourceArtifact !== undefined
          ? { sourceArtifact: options.sourceArtifact }
          : {}),
        ...(options.targetArtifact !== undefined
          ? { targetArtifact: options.targetArtifact }
          : {}),
        ...(options.unit !== undefined ? { unit: options.unit } : {}),
        ...(options.coordinateSystem !== undefined
          ? { coordinateSystem: options.coordinateSystem }
          : {}),
        ...(options.direction !== undefined
          ? { direction: options.direction }
          : {}),
        ...(options.transforms !== undefined
          ? { transforms: options.transforms }
          : {}),
        ...(options.registration !== undefined
          ? { registration: options.registration }
          : {}),
        ...(options.verifyInverse !== undefined
          ? { verifyInverse: options.verifyInverse }
          : {}),
        ...(options.inverseToleranceMm !== undefined
          ? { inverseToleranceMm: options.inverseToleranceMm }
          : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "spatial.transformPoint")
    return SpatialTransformPointOutputSchema.parse(syncRes.data)
  }

  async submitSpatialResample(
    options: SpatialResampleOptions,
  ): Promise<SpatialResampleJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-spatial-resample-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      source: options.source,
      ...(options.targetGrid !== undefined
        ? { targetGrid: options.targetGrid }
        : {}),
      ...(options.targetGridArtifact !== undefined
        ? { targetGridArtifact: options.targetGridArtifact }
        : {}),
      ...(options.transform !== undefined
        ? { transform: options.transform }
        : {}),
      ...(options.registration !== undefined
        ? { registration: options.registration }
        : {}),
      ...(options.interpolation !== undefined
        ? { interpolation: options.interpolation }
        : {}),
      ...(options.outsideValue !== undefined
        ? { outsideValue: options.outsideValue }
        : {}),
      ...(options.toleranceMm !== undefined
        ? { toleranceMm: options.toleranceMm }
        : {}),
      ...(options.outputDtype !== undefined
        ? { outputDtype: options.outputDtype }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.outputArtifactId !== undefined
        ? { outputArtifactId: options.outputArtifactId }
        : {}),
    }

    const res = await this.executeOperation("spatial.resample", payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from spatial.resample.",
        httpStatus: 200,
        retryable: false,
        operationId: "spatial.resample",
      })
    }

    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: SpatialResampleWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `spatial.resample job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "spatial.resample",
          })
        }
        const output = SpatialResampleOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
          artifact: output.output,
          source: output.source,
          sourceKind: output.sourceKind,
          outputKind: output.outputKind,
          targetGridArtifact: output.targetGridArtifact,
          interpolation: output.interpolation,
          outsideValue: output.outsideValue,
          toleranceMm: output.toleranceMm,
          sourceGrid: output.sourceGrid,
          targetGrid: output.targetGrid,
          transform: output.transform,
          sourceContentSha256: output.sourceContentSha256,
          outputContentSha256: output.outputContentSha256,
          volumeSummary: output.volumeSummary,
          segmentationSummary: output.segmentationSummary,
          computedAt: output.computedAt,
        }
      },
    }
  }

  async createPointLandmark(
    options: AnnotationCreatePointOptions,
  ): Promise<AnnotationCreatePointResult> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-ann-pt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      label: options.label,
      pointLPS: options.pointLPS,
      ...(options.frameId !== undefined ? { frameId: options.frameId } : {}),
      ...(options.dicomFrameOfReferenceUID !== undefined
        ? { dicomFrameOfReferenceUID: options.dicomFrameOfReferenceUID }
        : {}),
      ...(options.referenceArtifact !== undefined
        ? { referenceArtifact: options.referenceArtifact }
        : {}),
      ...(options.segmentId !== undefined
        ? { segmentId: options.segmentId }
        : {}),
      ...(options.description !== undefined
        ? { description: options.description }
        : {}),
      ...(options.localPoint !== undefined
        ? { localPoint: options.localPoint }
        : {}),
      ...(options.localCoordinateSystem !== undefined
        ? { localCoordinateSystem: options.localCoordinateSystem }
        : {}),
      ...(options.appliedTransforms !== undefined
        ? { appliedTransforms: options.appliedTransforms }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.annotationArtifactId !== undefined
        ? { annotationArtifactId: options.annotationArtifactId }
        : {}),
    }

    const res = await this.executeOperation("annotation.createPoint", payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected synchronous response from annotation.createPoint.",
        httpStatus: 202,
        retryable: false,
        operationId: "annotation.createPoint",
      })
    }
    const output = AnnotationCreatePointOutputSchema.parse(res.data)
    return {
      output,
      annotation: output.annotation,
      receipt: res.receipt ?? null,
      replayed: Boolean(res.replayed),
    }
  }

  async inspectDistance(
    measurement: ArtifactRef,
    options?: { signal?: AbortSignal },
  ): Promise<SpatialInspectDistanceOutput> {
    const res = await this.executeOperation(
      "spatial.inspectDistance",
      {
        schemaVersion: 1,
        measurement,
      },
      { signal: options?.signal },
    )
    if (isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected synchronous response from spatial.inspectDistance.",
        httpStatus: 202,
        retryable: false,
        operationId: "spatial.inspectDistance",
      })
    }
    return SpatialInspectDistanceOutputSchema.parse(res.data)
  }

  async submitSpatialDistance(
    options: SpatialDistanceOptions,
  ): Promise<SpatialDistanceJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-spatial-dist-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      definition: options.definition,
      ...(options.pointA !== undefined ? { pointA: options.pointA } : {}),
      ...(options.pointB !== undefined ? { pointB: options.pointB } : {}),
      ...(options.meshA !== undefined ? { meshA: options.meshA } : {}),
      ...(options.meshB !== undefined ? { meshB: options.meshB } : {}),
      ...(options.approximationMode !== undefined
        ? { approximationMode: options.approximationMode }
        : {}),
      ...(options.rejectStaleSources !== undefined
        ? { rejectStaleSources: options.rejectStaleSources }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.measurementArtifactId !== undefined
        ? { measurementArtifactId: options.measurementArtifactId }
        : {}),
    }

    const res = await this.executeOperation("spatial.distance", payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from spatial.distance.",
        httpStatus: 200,
        retryable: false,
        operationId: "spatial.distance",
      })
    }

    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: SpatialDistanceWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `spatial.distance job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "spatial.distance",
          })
        }
        const output = SpatialDistanceOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
          measurement: output.measurement,
          distanceMm: output.distanceMm,
          pointA: output.pointA,
          pointB: output.pointB,
          isHistorical: output.isHistorical,
          staleSources: output.staleSources,
          diagnostics: output.diagnostics,
        }
      },
    }
  }

  async resample(
    options: SpatialResampleOptions & SpatialResampleWaitOptions,
  ): Promise<SpatialResampleResult> {
    const handle = await this.submitSpatialResample(options)
    return handle.waitForResult({
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      onProgress: options.onProgress,
      signal: options.signal,
    })
  }

  private async submitP1Job<TOutput>(params: {
    readonly operationId: string
    readonly payload: Record<string, unknown>
    readonly parseOutput: (raw: unknown) => TOutput
    readonly idempotencyKey?: string
    readonly expectedLatestRevision?: number
    readonly signal?: AbortSignal
    readonly defaultTimeoutMs?: number
  }): Promise<P1JobHandle<TOutput>> {
    const idempotencyKey =
      params.idempotencyKey?.trim() ||
      `sdk-${params.operationId.replaceAll(".", "-")}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const res = await this.executeOperation(params.operationId, params.payload, {
      idempotencyKey,
      expectedLatestRevision: params.expectedLatestRevision,
      signal: params.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: `Expected asynchronous job response from ${params.operationId}.`,
        httpStatus: 200,
        retryable: false,
        operationId: params.operationId,
      })
    }
    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      wait: async (waitOpts?: P1JobWaitOptions): Promise<P1JobResult<TOutput>> => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? params.defaultTimeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedCode.success ? parsedCode.data : fallbackCode,
            message:
              job.error?.message ??
              `${params.operationId} job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: params.operationId,
          })
        }
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          output: params.parseOutput(job.result),
        }
      },
    }
  }

  async submitSegmentationMorphology(
    options: SegmentationMorphologyOptions,
  ): Promise<P1JobHandle<SegmentationMorphologyOutput>> {
    const { idempotencyKey, expectedLatestRevision, signal, ...payload } = options
    return this.submitP1Job({
      operationId: "segmentation.morphology",
      payload: { schemaVersion: 1, ...payload },
      parseOutput: (raw) => SegmentationMorphologyOutputSchema.parse(raw),
      idempotencyKey,
      expectedLatestRevision,
      signal,
    })
  }

  async submitSegmentationFilterIslands(
    options: SegmentationFilterIslandsOptions,
  ): Promise<P1JobHandle<SegmentationFilterIslandsOutput>> {
    const { idempotencyKey, expectedLatestRevision, signal, ...payload } = options
    return this.submitP1Job({
      operationId: "segmentation.filterIslands",
      payload: { schemaVersion: 1, ...payload },
      parseOutput: (raw) => SegmentationFilterIslandsOutputSchema.parse(raw),
      idempotencyKey,
      expectedLatestRevision,
      signal,
    })
  }

  async submitSegmentationInterpolate(
    options: SegmentationInterpolateOptions,
  ): Promise<P1JobHandle<SegmentationInterpolateOutput>> {
    const { idempotencyKey, expectedLatestRevision, signal, ...payload } = options
    return this.submitP1Job({
      operationId: "segmentation.interpolate",
      payload: { schemaVersion: 1, ...payload },
      parseOutput: (raw) => SegmentationInterpolateOutputSchema.parse(raw),
      idempotencyKey,
      expectedLatestRevision,
      signal,
    })
  }

  async submitSegmentationRegionGrow(
    options: SegmentationRegionGrowOptions,
  ): Promise<P1JobHandle<SegmentationRegionGrowOutput>> {
    const { idempotencyKey, expectedLatestRevision, signal, ...payload } = options
    return this.submitP1Job({
      operationId: "segmentation.regionGrow",
      payload: { schemaVersion: 1, ...payload },
      parseOutput: (raw) => SegmentationRegionGrowOutputSchema.parse(raw),
      idempotencyKey,
      expectedLatestRevision,
      signal,
    })
  }

  async submitSpatialRegister(
    options: SpatialRegisterOptions,
  ): Promise<P1JobHandle<SpatialRegisterOutput>> {
    const { idempotencyKey, expectedLatestRevision, signal, ...payload } = options
    return this.submitP1Job({
      operationId: "spatial.register",
      payload: { schemaVersion: 1, ...payload },
      parseOutput: (raw) => SpatialRegisterOutputSchema.parse(raw),
      idempotencyKey,
      expectedLatestRevision,
      signal,
      defaultTimeoutMs: 300_000,
    })
  }

  async importFlirtRegistration(
    options: SpatialImportFlirtRegistrationOptions,
  ): Promise<SpatialImportFlirtRegistrationResult> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-spatial-flirt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const res = await this.executeOperation<SpatialImportFlirtRegistrationOutput>(
      "spatial.importFlirtRegistration",
      {
        schemaVersion: 1,
        fixedVolume: options.fixedVolume,
        movingVolume: options.movingVolume,
        ...(options.flirtMatrix !== undefined
          ? { flirtMatrix: options.flirtMatrix }
          : {}),
        ...(options.flirtMatrixText !== undefined
          ? { flirtMatrixText: options.flirtMatrixText }
          : {}),
        ...(options.transformType !== undefined
          ? { transformType: options.transformType }
          : {}),
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.registrationArtifactId !== undefined
          ? { registrationArtifactId: options.registrationArtifactId }
          : {}),
      },
      {
        idempotencyKey,
        expectedLatestRevision: options.expectedLatestRevision,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(
      res,
      "spatial.importFlirtRegistration",
    )
    const data = SpatialImportFlirtRegistrationOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in spatial.importFlirtRegistration response.",
        httpStatus: 200,
        retryable: false,
        operationId: "spatial.importFlirtRegistration",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async submitVascularTerritory(
    options: VascularTerritoryOptions,
  ): Promise<P1JobHandle<VascularTerritoryOutput>> {
    const { idempotencyKey, expectedLatestRevision, signal, ...payload } = options
    return this.submitP1Job({
      operationId: "vascular.territory",
      payload: { schemaVersion: 1, ...payload },
      parseOutput: (raw) => VascularTerritoryOutputSchema.parse(raw),
      idempotencyKey,
      expectedLatestRevision,
      signal,
    })
  }

  async submitSpatialSplitByPlane(
    options: SpatialSplitByPlaneOptions,
  ): Promise<SpatialSplitByPlaneJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-spatial-split-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      schemaVersion: 1,
      segmentation: options.segmentation,
      segmentId: options.segmentId,
      planeOriginLPS: options.planeOriginLPS,
      planeNormalLPS: options.planeNormalLPS,
      ...(options.frameId !== undefined ? { frameId: options.frameId } : {}),
      ...(options.planeCoordinateSystem !== undefined
        ? { planeCoordinateSystem: options.planeCoordinateSystem }
        : {}),
      ...(options.planeUnit !== undefined
        ? { planeUnit: options.planeUnit }
        : {}),
      ...(options.planeToleranceMm !== undefined
        ? { planeToleranceMm: options.planeToleranceMm }
        : {}),
      ...(options.onPlaneSide !== undefined
        ? { onPlaneSide: options.onPlaneSide }
        : {}),
      ...(options.outputMode !== undefined
        ? { outputMode: options.outputMode }
        : {}),
      ...(options.positiveSegmentLabel !== undefined
        ? { positiveSegmentLabel: options.positiveSegmentLabel }
        : {}),
      ...(options.negativeSegmentLabel !== undefined
        ? { negativeSegmentLabel: options.negativeSegmentLabel }
        : {}),
      ...(options.positiveSegmentId !== undefined
        ? { positiveSegmentId: options.positiveSegmentId }
        : {}),
      ...(options.negativeSegmentId !== undefined
        ? { negativeSegmentId: options.negativeSegmentId }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.segmentationArtifactId !== undefined
        ? { segmentationArtifactId: options.segmentationArtifactId }
        : {}),
      ...(options.measurementArtifactId !== undefined
        ? { measurementArtifactId: options.measurementArtifactId }
        : {}),
      ...(options.draftId !== undefined ? { draftId: options.draftId } : {}),
      ...(options.expectedHead !== undefined
        ? { expectedHead: options.expectedHead }
        : {}),
      ...(options.displayState !== undefined
        ? { displayState: options.displayState }
        : {}),
    }

    const res = await this.executeOperation("spatial.splitByPlane", payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message:
          "Expected asynchronous job response from spatial.splitByPlane.",
        httpStatus: 200,
        retryable: false,
        operationId: "spatial.splitByPlane",
      })
    }

    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: SpatialSplitByPlaneWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `spatial.splitByPlane job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus: 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "spatial.splitByPlane",
          })
        }
        const output = SpatialSplitByPlaneOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
          outputMode: output.outputMode,
          segmentation: output.segmentation,
          measurement: output.measurement,
          measurementAsset: output.measurementAsset,
          approvedHead: output.approvedHead,
          draft: output.draft,
          source: output.source,
          sources: output.sources,
          positive: output.positive,
          negative: output.negative,
          plane: output.plane,
          semantics: output.semantics,
          conservation: output.conservation,
          grid: output.grid,
          computedAt: output.computedAt,
        }
      },
    }
  }

  async splitByPlane(
    options: SpatialSplitByPlaneOptions & SpatialSplitByPlaneWaitOptions,
  ): Promise<SpatialSplitByPlaneResult> {
    const handle = await this.submitSpatialSplitByPlane(options)
    return handle.waitForResult({
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      onProgress: options.onProgress,
      signal: options.signal,
    })
  }

  async createDraft(options: DraftCreateOptions): Promise<DraftCreateResult> {
    const res = await this.executeOperation<DraftCreateOutput>(
      "draft.create",
      {
        base: options.base,
        ...(options.draftId !== undefined ? { draftId: options.draftId } : {}),
        ...(options.adoptedFromReviewId !== undefined
          ? { adoptedFromReviewId: options.adoptedFromReviewId }
          : {}),
        ...(options.adoptedSegmentIds !== undefined
          ? { adoptedSegmentIds: [...options.adoptedSegmentIds] }
          : {}),
        ...(options.adoptionNote !== undefined
          ? { adoptionNote: options.adoptionNote }
          : {}),
        ...(options.commentGrantId !== undefined
          ? { commentGrantId: options.commentGrantId }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "draft.create")
    const data = DraftCreateOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in draft.create response.",
        httpStatus: 200,
        retryable: false,
        operationId: "draft.create",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async inspectDraft(
    draftId: string,
    options?: { signal?: AbortSignal },
  ): Promise<DraftInspectOutput> {
    const res = await this.executeOperation<DraftInspectOutput>(
      "draft.inspect",
      { draftId },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "draft.inspect")
    return DraftInspectOutputSchema.parse(syncRes.data)
  }

  async listDrafts(options?: DraftListOptions): Promise<DraftListOutput> {
    const res = await this.executeOperation<DraftListOutput>(
      "draft.list",
      {
        ...(options?.artifactId !== undefined
          ? { artifactId: options.artifactId }
          : {}),
        ...(options?.status !== undefined ? { status: options.status } : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "draft.list")
    return DraftListOutputSchema.parse(syncRes.data)
  }

  async validateReviewCandidate(
    options: ReviewValidateCandidateOptions,
  ): Promise<ReviewValidateCandidateOutput> {
    const res = await this.executeOperation<ReviewValidateCandidateOutput>(
      "review.validateCandidate",
      {
        candidate: options.candidate,
        ...(options.draftId !== undefined ? { draftId: options.draftId } : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "review.validateCandidate")
    return ReviewValidateCandidateOutputSchema.parse(syncRes.data)
  }

  async submitDraftReview(
    options: DraftSubmitReviewOptions,
  ): Promise<DraftSubmitReviewResult> {
    const res = await this.executeOperation<DraftSubmitReviewOutput>(
      "draft.submitReview",
      {
        draftId: options.draftId,
        expectedCandidate: options.expectedCandidate,
        ...(options.validationId !== undefined
          ? { validationId: options.validationId }
          : {}),
        ...(options.expectedContentHash !== undefined
          ? { expectedContentHash: options.expectedContentHash }
          : {}),
        ...(options.reviewId !== undefined
          ? { reviewId: options.reviewId }
          : {}),
        ...(options.note !== undefined ? { note: options.note } : {}),
        ...(options.commentGrantId !== undefined
          ? { commentGrantId: options.commentGrantId }
          : {}),
        ...(options.verificationId !== undefined
          ? { verificationId: options.verificationId }
          : {}),
        ...(options.verificationEvidence !== undefined
          ? { verificationEvidence: options.verificationEvidence }
          : {}),
        ...(options.requireVerificationEvidence !== undefined
          ? {
              requireVerificationEvidence: options.requireVerificationEvidence,
            }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "draft.submitReview")
    const data = DraftSubmitReviewOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in draft.submitReview response.",
        httpStatus: 200,
        retryable: false,
        operationId: "draft.submitReview",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async inspectReview(
    reviewId: string,
    options?: ReviewInspectOptions,
  ): Promise<ReviewInspectOutput> {
    const res = await this.executeOperation<ReviewInspectOutput>(
      "review.inspect",
      {
        reviewId,
        ...(options?.includeSliceBreakdown !== undefined
          ? { includeSliceBreakdown: options.includeSliceBreakdown }
          : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "review.inspect")
    return ReviewInspectOutputSchema.parse(syncRes.data)
  }

  async listReviews(options?: ReviewListOptions): Promise<ReviewListOutput> {
    const res = await this.executeOperation<ReviewListOutput>(
      "review.list",
      {
        ...(options?.status !== undefined ? { status: options.status } : {}),
        ...(options?.artifactId !== undefined
          ? { artifactId: options.artifactId }
          : {}),
        ...(options?.draftId !== undefined ? { draftId: options.draftId } : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "review.list")
    return ReviewListOutputSchema.parse(syncRes.data)
  }

  async approveReview(
    options: ReviewApproveOptions,
  ): Promise<ReviewApproveResult> {
    const res = await this.executeOperation<ReviewApproveOutput>(
      "review.approve",
      {
        reviewId: options.reviewId,
        expectedCandidate: options.expectedCandidate,
        expectedBaseApproved: options.expectedBaseApproved,
        expectedContentHash: options.expectedContentHash,
        validationId: options.validationId,
        ...(options.explicitSelfReview !== undefined
          ? { explicitSelfReview: options.explicitSelfReview }
          : {}),
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "review.approve")
    const data = ReviewApproveOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in review.approve response.",
        httpStatus: 200,
        retryable: false,
        operationId: "review.approve",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async rejectReview(
    options: ReviewRejectOptions,
  ): Promise<ReviewRejectResult> {
    const res = await this.executeOperation<ReviewRejectOutput>(
      "review.reject",
      {
        reviewId: options.reviewId,
        reason: options.reason,
        ...(options.expectedCandidate !== undefined
          ? { expectedCandidate: options.expectedCandidate }
          : {}),
        ...(options.expectedContentHash !== undefined
          ? { expectedContentHash: options.expectedContentHash }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "review.reject")
    const data = ReviewRejectOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in review.reject response.",
        httpStatus: 200,
        retryable: false,
        operationId: "review.reject",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async adoptReviewToDraft(
    options: ReviewAdoptToDraftOptions,
  ): Promise<ReviewAdoptToDraftResult> {
    const res = await this.executeOperation<ReviewAdoptToDraftOutput>(
      "review.adoptToDraft",
      {
        reviewId: options.reviewId,
        ...(options.base !== undefined ? { base: options.base } : {}),
        ...(options.draftId !== undefined ? { draftId: options.draftId } : {}),
        ...(options.adoptedSegmentIds !== undefined
          ? { adoptedSegmentIds: [...options.adoptedSegmentIds] }
          : {}),
        ...(options.note !== undefined ? { note: options.note } : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "review.adoptToDraft")
    const data = ReviewAdoptToDraftOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in review.adoptToDraft response.",
        httpStatus: 200,
        retryable: false,
        operationId: "review.adoptToDraft",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async getApprovedHead(
    artifactId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReviewGetApprovedHeadOutput> {
    const res = await this.executeOperation<ReviewGetApprovedHeadOutput>(
      "review.getApprovedHead",
      { artifactId },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "review.getApprovedHead")
    return ReviewGetApprovedHeadOutputSchema.parse(syncRes.data)
  }

  async setReviewPolicy(
    options: ReviewSetPolicyOptions,
  ): Promise<ReviewSetPolicyResult> {
    const res = await this.executeOperation<ReviewSetPolicyOutput>(
      "review.setPolicy",
      { mode: options.mode },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "review.setPolicy")
    const data = ReviewSetPolicyOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in review.setPolicy response.",
        httpStatus: 200,
        retryable: false,
        operationId: "review.setPolicy",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async createComment(
    options: CommentCreateOptions,
  ): Promise<CommentCreateResult> {
    const res = await this.executeOperation<CommentCreateOutput>(
      "comment.create",
      {
        ...(options.commentId !== undefined
          ? { commentId: options.commentId }
          : {}),
        volume: options.volume,
        ...(options.target !== undefined ? { target: options.target } : {}),
        ...(options.segmentId !== undefined
          ? { segmentId: options.segmentId }
          : {}),
        ...(options.segmentIds !== undefined
          ? { segmentIds: [...options.segmentIds] }
          : {}),
        frameId: options.frameId,
        anchor: options.anchor,
        ...(options.observation !== undefined
          ? { observation: options.observation }
          : {}),
        message: options.message,
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.create")
    const data = CommentCreateOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in comment.create response.",
        httpStatus: 200,
        retryable: false,
        operationId: "comment.create",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async sendComment(options: CommentSendOptions): Promise<CommentSendResult> {
    const res = await this.executeOperation<CommentSendOutput>(
      "comment.send",
      {
        commentId: options.commentId,
        intent: options.intent,
        ...(options.grantId !== undefined ? { grantId: options.grantId } : {}),
        ...(options.deliveryId !== undefined
          ? { deliveryId: options.deliveryId }
          : {}),
        ...(options.targetSessionId !== undefined
          ? { targetSessionId: options.targetSessionId }
          : {}),
        ...(options.allowedSegments !== undefined
          ? { allowedSegments: [...options.allowedSegments] }
          : {}),
        ...(options.roi !== undefined ? { roi: options.roi } : {}),
        ...(options.editBase !== undefined ? { editBase: options.editBase } : {}),
        ...(options.expectedApprovedHead !== undefined
          ? { expectedApprovedHead: options.expectedApprovedHead }
          : {}),
        ...(options.note !== undefined ? { note: options.note } : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.send")
    const data = CommentSendOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in comment.send response.",
        httpStatus: 200,
        retryable: false,
        operationId: "comment.send",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async inspectComment(
    commentId: string,
    options?: CommentInspectOptions,
  ): Promise<CommentInspectOutput> {
    const res = await this.executeOperation<CommentInspectOutput>(
      "comment.inspect",
      {
        commentId,
        ...(options?.includeReplies !== undefined
          ? { includeReplies: options.includeReplies }
          : {}),
        ...(options?.includeGrants !== undefined
          ? { includeGrants: options.includeGrants }
          : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.inspect")
    return CommentInspectOutputSchema.parse(syncRes.data)
  }

  async listComments(
    options?: CommentListOptions,
  ): Promise<CommentListOutput> {
    const res = await this.executeOperation<CommentListOutput>(
      "comment.list",
      {
        ...(options?.volumeId !== undefined
          ? { volumeId: options.volumeId }
          : {}),
        ...(options?.targetId !== undefined
          ? { targetId: options.targetId }
          : {}),
        ...(options?.segmentId !== undefined
          ? { segmentId: options.segmentId }
          : {}),
        ...(options?.intent !== undefined ? { intent: options.intent } : {}),
        ...(options?.status !== undefined ? { status: options.status } : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.list")
    return CommentListOutputSchema.parse(syncRes.data)
  }

  async relocateComment(
    options: CommentRelocateOptions,
  ): Promise<CommentRelocateOutput> {
    const res = await this.executeOperation<CommentRelocateOutput>(
      "comment.relocate",
      {
        commentId: options.commentId,
        ...(options.observation !== undefined
          ? { observation: options.observation }
          : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.relocate")
    return CommentRelocateOutputSchema.parse(syncRes.data)
  }

  async replyToComment(
    options: CommentReplyOptions,
  ): Promise<CommentReplyResult> {
    const res = await this.executeOperation<CommentReplyOutput>(
      "comment.reply",
      {
        commentId: options.commentId,
        ...(options.replyId !== undefined ? { replyId: options.replyId } : {}),
        ...(options.commentGrantId !== undefined
          ? { commentGrantId: options.commentGrantId }
          : {}),
        ...(options.deliveryId !== undefined
          ? { deliveryId: options.deliveryId }
          : {}),
        ...(options.sessionId !== undefined
          ? { sessionId: options.sessionId }
          : {}),
        message: options.message,
        ...(options.observationIds !== undefined
          ? { observationIds: [...options.observationIds] }
          : {}),
        ...(options.evidenceRefs !== undefined
          ? { evidenceRefs: [...options.evidenceRefs] }
          : {}),
        ...(options.candidate !== undefined
          ? { candidate: options.candidate }
          : {}),
        ...(options.reviewId !== undefined
          ? { reviewId: options.reviewId }
          : {}),
        ...(options.linkedReviewId !== undefined
          ? { linkedReviewId: options.linkedReviewId }
          : {}),
        ...(options.noChangeNeeded !== undefined
          ? { noChangeNeeded: options.noChangeNeeded }
          : {}),
        ...(options.noChangeConclusion !== undefined
          ? { noChangeConclusion: options.noChangeConclusion }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.reply")
    const data = CommentReplyOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in comment.reply response.",
        httpStatus: 200,
        retryable: false,
        operationId: "comment.reply",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async resolveComment(
    options: CommentResolveOptions,
  ): Promise<CommentResolveResult> {
    const res = await this.executeOperation<CommentResolveOutput>(
      "comment.resolve",
      {
        commentId: options.commentId,
        ...(options.status !== undefined ? { status: options.status } : {}),
        ...(options.resolutionNote !== undefined
          ? { resolutionNote: options.resolutionNote }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.resolve")
    const data = CommentResolveOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in comment.resolve response.",
        httpStatus: 200,
        retryable: false,
        operationId: "comment.resolve",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async claimCommentDelivery(
    options: CommentClaimDeliveryOptions,
  ): Promise<CommentClaimDeliveryResult> {
    const res = await this.executeOperation<CommentClaimDeliveryOutput>(
      "comment.claimDelivery",
      {
        deliveryId: options.deliveryId,
        sessionId: options.sessionId,
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.claimDelivery")
    const data = CommentClaimDeliveryOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in comment.claimDelivery response.",
        httpStatus: 200,
        retryable: false,
        operationId: "comment.claimDelivery",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async reassignCommentDelivery(
    options: CommentReassignDeliveryOptions,
  ): Promise<CommentReassignDeliveryResult> {
    const res = await this.executeOperation<CommentReassignDeliveryOutput>(
      "comment.reassignDelivery",
      {
        deliveryId: options.deliveryId,
        targetSessionId: options.targetSessionId,
        ...(options.expectedTargetSessionId !== undefined
          ? { expectedTargetSessionId: options.expectedTargetSessionId }
          : {}),
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.reassignDelivery")
    const data = CommentReassignDeliveryOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in comment.reassignDelivery response.",
        httpStatus: 200,
        retryable: false,
        operationId: "comment.reassignDelivery",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async inspectCommentDelivery(
    deliveryId: string,
    options?: CommentInspectDeliveryOptions,
  ): Promise<CommentInspectDeliveryOutput> {
    const res = await this.executeOperation<CommentInspectDeliveryOutput>(
      "comment.inspectDelivery",
      {
        deliveryId,
        ...(options?.includeComment !== undefined
          ? { includeComment: options.includeComment }
          : {}),
        ...(options?.includeReplies !== undefined
          ? { includeReplies: options.includeReplies }
          : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.inspectDelivery")
    return CommentInspectDeliveryOutputSchema.parse(syncRes.data)
  }

  async listCommentDeliveries(
    options?: CommentListDeliveriesOptions,
  ): Promise<CommentListDeliveriesOutput> {
    const res = await this.executeOperation<CommentListDeliveriesOutput>(
      "comment.listDeliveries",
      {
        ...(options?.commentId !== undefined
          ? { commentId: options.commentId }
          : {}),
        ...(options?.deliveryStatus !== undefined
          ? { deliveryStatus: options.deliveryStatus }
          : {}),
        ...(options?.targetSessionId !== undefined
          ? { targetSessionId: options.targetSessionId }
          : {}),
        ...(options?.claimedBySessionId !== undefined
          ? { claimedBySessionId: options.claimedBySessionId }
          : {}),
        ...(options?.unassignedOnly !== undefined
          ? { unassignedOnly: options.unassignedOnly }
          : {}),
        ...(options?.intent !== undefined ? { intent: options.intent } : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.listDeliveries")
    return CommentListDeliveriesOutputSchema.parse(syncRes.data)
  }

  async cancelCommentDelivery(
    options: CommentCancelDeliveryOptions,
  ): Promise<CommentCancelDeliveryResult> {
    const res = await this.executeOperation<CommentCancelDeliveryOutput>(
      "comment.cancelDelivery",
      {
        deliveryId: options.deliveryId,
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "comment.cancelDelivery")
    const data = CommentCancelDeliveryOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in comment.cancelDelivery response.",
        httpStatus: 200,
        retryable: false,
        operationId: "comment.cancelDelivery",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async createRun(options: RunCreateOptions): Promise<RunCreateResult> {
    const res = await this.executeOperation<RunCreateOutput>(
      "run.create",
      {
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        title: options.title,
        ...(options.question !== undefined ? { question: options.question } : {}),
        inputRevisions: [...options.inputRevisions],
        ...(options.commentId !== undefined
          ? { commentId: options.commentId }
          : {}),
        ...(options.deliveryId !== undefined
          ? { deliveryId: options.deliveryId }
          : {}),
        ...(options.commentGrantId !== undefined
          ? { commentGrantId: options.commentGrantId }
          : {}),
        ...(options.budget !== undefined ? { budget: options.budget } : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "run.create")
    const data = RunCreateOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in run.create response.",
        httpStatus: 200,
        retryable: false,
        operationId: "run.create",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async recordRunStep(
    options: RunRecordStepOptions,
  ): Promise<RunRecordStepResult> {
    const res = await this.executeOperation<RunRecordStepOutput>(
      "run.recordStep",
      {
        runId: options.runId,
        ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
        ...(options.parentStepId !== undefined
          ? { parentStepId: options.parentStepId }
          : {}),
        ...(options.eventKind !== undefined
          ? { eventKind: options.eventKind }
          : {}),
        operationId: options.operationId,
        ...(options.operationVersion !== undefined
          ? { operationVersion: options.operationVersion }
          : {}),
        ...(options.stepStatus !== undefined
          ? { stepStatus: options.stepStatus }
          : {}),
        ...(options.params !== undefined ? { params: options.params } : {}),
        ...(options.inputs !== undefined ? { inputs: [...options.inputs] } : {}),
        ...(options.outputs !== undefined
          ? { outputs: [...options.outputs] }
          : {}),
        ...(options.receiptOperationId !== undefined
          ? { receiptOperationId: options.receiptOperationId }
          : {}),
        ...(options.jobId !== undefined ? { jobId: options.jobId } : {}),
        ...(options.reviewId !== undefined ? { reviewId: options.reviewId } : {}),
        ...(options.observationRef !== undefined
          ? { observationRef: options.observationRef }
          : {}),
        ...(options.durationMs !== undefined
          ? { durationMs: options.durationMs }
          : {}),
        ...(options.errorCode !== undefined
          ? { errorCode: options.errorCode }
          : {}),
        ...(options.errorMessage !== undefined
          ? { errorMessage: options.errorMessage }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "run.recordStep")
    const data = RunRecordStepOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in run.recordStep response.",
        httpStatus: 200,
        retryable: false,
        operationId: "run.recordStep",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async completeRun(options: RunCompleteOptions): Promise<RunCompleteResult> {
    const res = await this.executeOperation<RunCompleteOutput>(
      "run.complete",
      {
        runId: options.runId,
        ...(options.status !== undefined ? { status: options.status } : {}),
        terminalReason: options.terminalReason,
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "run.complete")
    const data = RunCompleteOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in run.complete response.",
        httpStatus: 200,
        retryable: false,
        operationId: "run.complete",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async cancelRun(options: RunCancelOptions): Promise<RunCancelResult> {
    const res = await this.executeOperation<RunCancelOutput>(
      "run.cancel",
      {
        runId: options.runId,
        reason: options.reason,
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "run.cancel")
    const data = RunCancelOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in run.cancel response.",
        httpStatus: 200,
        retryable: false,
        operationId: "run.cancel",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async inspectRun(
    runId: string,
    options?: RunInspectOptions,
  ): Promise<RunInspectOutput> {
    const res = await this.executeOperation<RunInspectOutput>(
      "run.inspect",
      {
        runId,
        ...(options?.includeEvents !== undefined
          ? { includeEvents: options.includeEvents }
          : {}),
        ...(options?.afterSeq !== undefined
          ? { afterSeq: options.afterSeq }
          : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "run.inspect")
    return RunInspectOutputSchema.parse(syncRes.data)
  }

  async listRuns(options?: RunListOptions): Promise<RunListOutput> {
    const res = await this.executeOperation<RunListOutput>(
      "run.list",
      {
        ...(options?.status !== undefined ? { status: options.status } : {}),
        ...(options?.commentId !== undefined
          ? { commentId: options.commentId }
          : {}),
        ...(options?.deliveryId !== undefined
          ? { deliveryId: options.deliveryId }
          : {}),
        ...(options?.initiatorActorId !== undefined
          ? { initiatorActorId: options.initiatorActorId }
          : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "run.list")
    return RunListOutputSchema.parse(syncRes.data)
  }

  async listRunEvents(
    runId: string,
    options?: RunListEventsOptions,
  ): Promise<RunListEventsOutput> {
    const res = await this.executeOperation<RunListEventsOutput>(
      "run.listEvents",
      {
        runId,
        ...(options?.afterSeq !== undefined
          ? { afterSeq: options.afterSeq }
          : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.retentionLimit !== undefined
          ? { retentionLimit: options.retentionLimit }
          : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "run.listEvents")
    return RunListEventsOutputSchema.parse(syncRes.data)
  }

  async archiveRun(options: RunArchiveOptions): Promise<RunArchiveResult> {
    const res = await this.executeOperation<RunArchiveOutput>(
      "run.archive",
      {
        runId: options.runId,
        ...(options.manifestArtifactId !== undefined
          ? { manifestArtifactId: options.manifestArtifactId }
          : {}),
        ...(options.toSequence !== undefined
          ? { toSequence: options.toSequence }
          : {}),
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        ...(options.environmentVersion !== undefined
          ? { environmentVersion: options.environmentVersion }
          : {}),
        ...(options.evidenceMetadata !== undefined
          ? { evidenceMetadata: options.evidenceMetadata }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "run.archive")
    const data = RunArchiveOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in run.archive response.",
        httpStatus: 200,
        retryable: false,
        operationId: "run.archive",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async replayRun(options: RunReplayOptions): Promise<RunReplayOutput> {
    const res = await this.executeOperation<RunReplayOutput>(
      "run.replay",
      {
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.manifest !== undefined
          ? { manifest: options.manifest }
          : {}),
        ...(options.manifestRevision !== undefined
          ? { manifestRevision: options.manifestRevision }
          : {}),
        ...(options.toSequence !== undefined
          ? { toSequence: options.toSequence }
          : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "run.replay")
    return RunReplayOutputSchema.parse(syncRes.data)
  }

  async recomputeRun(
    options: RunRecomputeOptions,
  ): Promise<RunRecomputeResult> {
    const res = await this.executeOperation<RunRecomputeOutput>(
      "run.recompute",
      {
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.manifest !== undefined
          ? { manifest: options.manifest }
          : {}),
        ...(options.manifestRevision !== undefined
          ? { manifestRevision: options.manifestRevision }
          : {}),
        ...(options.newRunId !== undefined
          ? { newRunId: options.newRunId }
          : {}),
        ...(options.title !== undefined ? { title: options.title } : {}),
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        ...(options.stepIds !== undefined
          ? { stepIds: [...options.stepIds] }
          : {}),
        ...(options.numericTolerance !== undefined
          ? { numericTolerance: options.numericTolerance }
          : {}),
        ...(options.environmentVersion !== undefined
          ? { environmentVersion: options.environmentVersion }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "run.recompute")
    const data = RunRecomputeOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in run.recompute response.",
        httpStatus: 200,
        retryable: false,
        operationId: "run.recompute",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async requestExecAuthorization(
    options: ExecRequestAuthorizationOptions,
  ): Promise<ExecRequestAuthorizationResult> {
    const res = await this.executeOperation<ExecRequestAuthorizationOutput>(
      "exec.requestAuthorization",
      {
        ...(options.authorizationId !== undefined
          ? { authorizationId: options.authorizationId }
          : {}),
        runId: options.runId,
        ...(options.commentGrantId !== undefined
          ? { commentGrantId: options.commentGrantId }
          : {}),
        purpose: options.purpose,
        expectedOutputs: options.expectedOutputs,
        codeSource: options.codeSource,
        environmentLock: options.environmentLock,
        inputScope: options.inputScope,
        ...(options.resourceBudget !== undefined
          ? { resourceBudget: options.resourceBudget }
          : {}),
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.saveDraftOnly !== undefined
          ? { saveDraftOnly: options.saveDraftOnly }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(
      res,
      "exec.requestAuthorization",
    )
    const data = ExecRequestAuthorizationOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in exec.requestAuthorization response.",
        httpStatus: 200,
        retryable: false,
        operationId: "exec.requestAuthorization",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async decideExecAuthorization(
    options: ExecDecideAuthorizationOptions,
  ): Promise<ExecDecideAuthorizationResult> {
    const res = await this.executeOperation<ExecDecideAuthorizationOutput>(
      "exec.decideAuthorization",
      {
        authorizationId: options.authorizationId,
        decision: options.decision,
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        ...(options.expectedBindingDigestSha256 !== undefined
          ? {
              expectedBindingDigestSha256:
                options.expectedBindingDigestSha256,
            }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(
      res,
      "exec.decideAuthorization",
    )
    const data = ExecDecideAuthorizationOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in exec.decideAuthorization response.",
        httpStatus: 200,
        retryable: false,
        operationId: "exec.decideAuthorization",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async inspectExecAuthorization(
    authorizationId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ExecInspectAuthorizationOutput> {
    const res = await this.executeOperation<ExecInspectAuthorizationOutput>(
      "exec.inspectAuthorization",
      { authorizationId },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(
      res,
      "exec.inspectAuthorization",
    )
    return ExecInspectAuthorizationOutputSchema.parse(syncRes.data)
  }

  async listExecAuthorizations(
    options?: ExecListAuthorizationsOptions,
  ): Promise<ExecListAuthorizationsOutput> {
    const res = await this.executeOperation<ExecListAuthorizationsOutput>(
      "exec.listAuthorizations",
      {
        ...(options?.runId !== undefined ? { runId: options.runId } : {}),
        ...(options?.status !== undefined ? { status: options.status } : {}),
        ...(options?.requestedBy !== undefined
          ? { requestedBy: options.requestedBy }
          : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "exec.listAuthorizations")
    return ExecListAuthorizationsOutputSchema.parse(syncRes.data)
  }

  async runExecAuthorization(options: ExecRunOptions): Promise<ExecRunResult> {
    const res = await this.executeOperation<ExecRunOutput>(
      "exec.run",
      {
        authorizationId: options.authorizationId,
        ...(options.expectedBindingDigestSha256 !== undefined
          ? {
              expectedBindingDigestSha256:
                options.expectedBindingDigestSha256,
            }
          : {}),
        ...(options.codeSource !== undefined
          ? { codeSource: options.codeSource }
          : {}),
        ...(options.codeSha256 !== undefined
          ? { codeSha256: options.codeSha256 }
          : {}),
        ...(options.environmentLock !== undefined
          ? { environmentLock: options.environmentLock }
          : {}),
        ...(options.lockfileSha256 !== undefined
          ? { lockfileSha256: options.lockfileSha256 }
          : {}),
        ...(options.inputScope !== undefined
          ? { inputScope: options.inputScope }
          : {}),
        ...(options.resourceBudget !== undefined
          ? { resourceBudget: options.resourceBudget }
          : {}),
        ...(options.writeIntent !== undefined
          ? { writeIntent: options.writeIntent }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "exec.run")
    const data = ExecRunOutputSchema.parse(syncRes.data)
    return {
      ...data,
      ...(syncRes.receipt
        ? { operationReceipt: OperationReceiptSchema.parse(syncRes.receipt) }
        : {}),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async getExecAvailability(options?: {
    signal?: AbortSignal
  }): Promise<ExecGetAvailabilityOutput> {
    const res = await this.client.executeOperation<ExecGetAvailabilityOutput>(
      "exec.getAvailability",
      {},
      {
        workspaceId: this.workspaceId,
        signal: options?.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "exec.getAvailability")
    return ExecGetAvailabilityOutputSchema.parse(syncRes.data)
  }

  async cancelExecAuthorization(
    options: ExecCancelOptions,
  ): Promise<ExecCancelOutput> {
    const res = await this.executeOperation<ExecCancelOutput>(
      "exec.cancel",
      {
        authorizationId: options.authorizationId,
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
      },
      {
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "exec.cancel")
    return ExecCancelOutputSchema.parse(syncRes.data)
  }

  async applyStroke(options: ApplyStrokeOptions): Promise<ApplyStrokeResult> {
    const res = await this.executeOperation<ApplyStrokeOutput>(
      "annotation.applyStroke",
      {
        ...(options.commandId !== undefined
          ? { commandId: options.commandId }
          : {}),
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        operation: options.operation,
        plane: options.plane,
        sliceIndex: options.sliceIndex,
        ...(options.pointsLPS !== undefined
          ? { pointsLPS: [...options.pointsLPS] }
          : {}),
        ...(options.pointsPixel !== undefined
          ? { pointsPixel: [...options.pointsPixel] }
          : {}),
        ...(options.observation !== undefined
          ? { observation: options.observation }
          : {}),
        radiusMm: options.radiusMm,
        ...(options.unit !== undefined ? { unit: options.unit } : {}),
        ...(options.expectedGrid !== undefined
          ? { expectedGrid: options.expectedGrid }
          : {}),
        ...(options.expectedFrameId !== undefined
          ? { expectedFrameId: options.expectedFrameId }
          : {}),
        ...(options.expectedGridDigestSha256 !== undefined
          ? { expectedGridDigestSha256: options.expectedGridDigestSha256 }
          : {}),
        ...(options.roiIjk !== undefined ? { roiIjk: [...options.roiIjk] } : {}),
        ...(options.allowedSegmentIds !== undefined
          ? { allowedSegmentIds: [...options.allowedSegmentIds] }
          : {}),
        ...(options.commentGrantId !== undefined
          ? { commentGrantId: options.commentGrantId }
          : {}),
        ...(options.clientPatch !== undefined
          ? { clientPatch: options.clientPatch }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "annotation.applyStroke")
    const data = ApplyStrokeOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in annotation.applyStroke response.",
        httpStatus: 200,
        retryable: false,
        operationId: "annotation.applyStroke",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async undoDraft(options: DraftUndoOptions): Promise<DraftUndoResult> {
    const res = await this.executeOperation<DraftUndoOutput>(
      "draft.undo",
      {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        ...(options.commandId !== undefined
          ? { commandId: options.commandId }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "draft.undo")
    const data = DraftUndoOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in draft.undo response.",
        httpStatus: 200,
        retryable: false,
        operationId: "draft.undo",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async redoDraft(options: DraftRedoOptions): Promise<DraftRedoResult> {
    const res = await this.executeOperation<DraftRedoOutput>(
      "draft.redo",
      {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        ...(options.commandId !== undefined
          ? { commandId: options.commandId }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "draft.redo")
    const data = DraftRedoOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in draft.redo response.",
        httpStatus: 200,
        retryable: false,
        operationId: "draft.redo",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async compactDraftCheckpoint(
    options: CompactCheckpointOptions,
  ): Promise<CompactCheckpointResult> {
    const res = await this.executeOperation(
      "checkpoint.compact",
      {
        draftId: options.draftId,
        ...(options.targetRevision !== undefined
          ? { targetRevision: options.targetRevision }
          : {}),
        ...(options.triggerReasons !== undefined
          ? { triggerReasons: [...options.triggerReasons] }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message:
          "Expected asynchronous job response from checkpoint.compact.",
        httpStatus: 200,
        retryable: false,
        operationId: "checkpoint.compact",
      })
    }
    const job = await this.client.waitForJob(res.jobId, {
      workspaceId: this.workspaceId,
      pollIntervalMs: options.pollIntervalMs ?? 50,
      timeoutMs: options.timeoutMs ?? 120_000,
      onProgress: options.onProgress,
      signal: options.signal,
    })
    if (job.status !== "succeeded" || !job.result) {
      const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
      const fallbackCode: ErrorCode =
        job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
      throw new MedicalSpatialApiError({
        code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
        message:
          job.error?.message ??
          `checkpoint.compact job "${job.jobId}" ended with status "${job.status}".`,
        httpStatus: 422,
        retryable: job.error?.retryable ?? false,
        details: job.error?.details,
        suggestions: job.error?.suggestions,
        operationId: "checkpoint.compact",
      })
    }
    const output = CheckpointCompactOutputSchema.parse(job.result)
    return {
      jobId: job.jobId,
      status: job.status,
      replayed: Boolean(res.replayed),
      job,
      output,
    }
  }

  async diffHistory(options: HistoryDiffOptions): Promise<HistoryDiffOutput> {
    const res = await this.executeOperation<HistoryDiffOutput>(
      "history.diff",
      {
        from: options.from,
        to: options.to,
        ...(options.segmentIds !== undefined
          ? { segmentIds: [...options.segmentIds] }
          : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "history.diff")
    return HistoryDiffOutputSchema.parse(syncRes.data)
  }

  async restoreHistory(
    options: HistoryRestoreOptions,
  ): Promise<HistoryRestoreResult> {
    const res = await this.executeOperation<HistoryRestoreOutput>(
      "history.restore",
      {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        restoreFrom: options.restoreFrom,
        ...(options.commandId !== undefined
          ? { commandId: options.commandId }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "history.restore")
    const data = HistoryRestoreOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in history.restore response.",
        httpStatus: 200,
        retryable: false,
        operationId: "history.restore",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async applyContour(options: ApplyContourOptions): Promise<ApplyContourResult> {
    const res = await this.executeOperation<ApplyContourOutput>(
      "annotation.applyContour",
      {
        ...(options.commandId !== undefined
          ? { commandId: options.commandId }
          : {}),
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        action: options.action,
        plane: options.plane,
        sliceIndex: options.sliceIndex,
        polygonLPS: [...options.polygonLPS],
        normalLPS: options.normalLPS,
        ...(options.expectedGrid !== undefined
          ? { expectedGrid: options.expectedGrid }
          : {}),
        ...(options.expectedFrameId !== undefined
          ? { expectedFrameId: options.expectedFrameId }
          : {}),
        ...(options.expectedGridDigestSha256 !== undefined
          ? { expectedGridDigestSha256: options.expectedGridDigestSha256 }
          : {}),
        ...(options.roiIjk !== undefined ? { roiIjk: [...options.roiIjk] } : {}),
        ...(options.allowedSegmentIds !== undefined
          ? { allowedSegmentIds: [...options.allowedSegmentIds] }
          : {}),
        ...(options.commentGrantId !== undefined
          ? { commentGrantId: options.commentGrantId }
          : {}),
        ...(options.partitionPolicy !== undefined
          ? { partitionPolicy: options.partitionPolicy }
          : {}),
        ...(options.displayState !== undefined
          ? { displayState: options.displayState }
          : {}),
        ...(options.preserveVectorAnnotation !== undefined
          ? { preserveVectorAnnotation: options.preserveVectorAnnotation }
          : {}),
        ...(options.annotationName !== undefined
          ? { annotationName: options.annotationName }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "annotation.applyContour")
    const data = ApplyContourOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in annotation.applyContour response.",
        httpStatus: 200,
        retryable: false,
        operationId: "annotation.applyContour",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async applyPatch(options: ApplyPatchOptions): Promise<ApplyPatchResult> {
    const res = await this.executeOperation<ApplyPatchOutput>(
      "segmentation.applyPatch",
      {
        ...(options.commandId !== undefined
          ? { commandId: options.commandId }
          : {}),
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        ...(options.segmentId !== undefined
          ? { segmentId: options.segmentId }
          : {}),
        ...(options.bboxIjk !== undefined ? { bboxIjk: [...options.bboxIjk] } : {}),
        ...(options.expectedBeforeDigestSha256 !== undefined
          ? { expectedBeforeDigestSha256: options.expectedBeforeDigestSha256 }
          : {}),
        ...(options.expectedBeforeBitsBase64 !== undefined
          ? { expectedBeforeBitsBase64: options.expectedBeforeBitsBase64 }
          : {}),
        ...(options.patchEncoding !== undefined
          ? { patchEncoding: options.patchEncoding }
          : {}),
        ...(options.payloadBase64 !== undefined
          ? { payloadBase64: options.payloadBase64 }
          : {}),
        ...(options.xorBitsBase64 !== undefined
          ? { xorBitsBase64: options.xorBitsBase64 }
          : {}),
        ...(options.patchAssetId !== undefined
          ? { patchAssetId: options.patchAssetId }
          : {}),
        ...(options.segmentPatches !== undefined
          ? { segmentPatches: [...options.segmentPatches] }
          : {}),
        ...(options.inverseOfPatchRevision !== undefined
          ? { inverseOfPatchRevision: options.inverseOfPatchRevision }
          : {}),
        ...(options.expectedGrid !== undefined
          ? { expectedGrid: options.expectedGrid }
          : {}),
        ...(options.expectedFrameId !== undefined
          ? { expectedFrameId: options.expectedFrameId }
          : {}),
        ...(options.expectedGridDigestSha256 !== undefined
          ? { expectedGridDigestSha256: options.expectedGridDigestSha256 }
          : {}),
        ...(options.roiIjk !== undefined ? { roiIjk: [...options.roiIjk] } : {}),
        ...(options.allowedSegmentIds !== undefined
          ? { allowedSegmentIds: [...options.allowedSegmentIds] }
          : {}),
        ...(options.commentGrantId !== undefined
          ? { commentGrantId: options.commentGrantId }
          : {}),
        ...(options.partitionPolicy !== undefined
          ? { partitionPolicy: options.partitionPolicy }
          : {}),
        ...(options.displayState !== undefined
          ? { displayState: options.displayState }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "segmentation.applyPatch")
    const data = ApplyPatchOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in segmentation.applyPatch response.",
        httpStatus: 200,
        retryable: false,
        operationId: "segmentation.applyPatch",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async updateSegmentSemantics(
    options: UpdateSegmentSemanticsOptions,
  ): Promise<UpdateSegmentSemanticsResult> {
    const res = await this.executeOperation<UpdateSegmentSemanticsOutput>(
      "segmentation.updateSegmentSemantics",
      {
        ...(options.commandId !== undefined
          ? { commandId: options.commandId }
          : {}),
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        ...(options.label !== undefined ? { label: options.label } : {}),
        ...(options.description !== undefined
          ? { description: options.description }
          : {}),
        ...(options.codedEntry !== undefined
          ? { codedEntry: options.codedEntry }
          : {}),
        ...(options.segmentedPropertyCategory !== undefined
          ? { segmentedPropertyCategory: options.segmentedPropertyCategory }
          : {}),
        ...(options.segmentedPropertyType !== undefined
          ? { segmentedPropertyType: options.segmentedPropertyType }
          : {}),
        ...(options.partitionGroup !== undefined
          ? { partitionGroup: options.partitionGroup }
          : {}),
        ...(options.selected !== undefined ? { selected: options.selected } : {}),
        ...(options.displayState !== undefined
          ? { displayState: options.displayState }
          : {}),
        ...(options.intensitySourceRef !== undefined
          ? { intensitySourceRef: options.intensitySourceRef }
          : {}),
        ...(options.expectedGrid !== undefined
          ? { expectedGrid: options.expectedGrid }
          : {}),
        ...(options.expectedFrameId !== undefined
          ? { expectedFrameId: options.expectedFrameId }
          : {}),
        ...(options.expectedGridDigestSha256 !== undefined
          ? { expectedGridDigestSha256: options.expectedGridDigestSha256 }
          : {}),
        ...(options.allowedSegmentIds !== undefined
          ? { allowedSegmentIds: [...options.allowedSegmentIds] }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(
      res,
      "segmentation.updateSegmentSemantics",
    )
    const data = UpdateSegmentSemanticsOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing receipt in segmentation.updateSegmentSemantics response.",
        httpStatus: 200,
        retryable: false,
        operationId: "segmentation.updateSegmentSemantics",
      })
    }
    return {
      ...data,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  async inspectNiftiHeader(
    options: NiftiInspectHeaderOptions,
  ): Promise<NiftiInspectHeaderOutput> {
    const res = await this.executeOperation<NiftiInspectHeaderOutput>(
      "nifti.inspectHeader",
      {
        source: options.source,
        ...(options.referenceVolume !== undefined
          ? { referenceVolume: options.referenceVolume }
          : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "nifti.inspectHeader")
    return NiftiInspectHeaderOutputSchema.parse(syncRes.data)
  }

  async importNiftiVolume(
    options: NiftiImportVolumeOptions,
  ): Promise<NiftiImportVolumeResult> {
    const res = await this.executeOperation(
      "nifti.importVolume",
      {
        source: options.source,
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.volumeArtifactId !== undefined
          ? { volumeArtifactId: options.volumeArtifactId }
          : {}),
        ...(options.modality !== undefined
          ? { modality: options.modality }
          : {}),
        ...(options.intensityUnit !== undefined
          ? { intensityUnit: options.intensityUnit }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        expectedLatestRevision: options.expectedLatestRevision,
        signal: options.signal,
      },
    )
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from nifti.importVolume.",
        httpStatus: 200,
        retryable: false,
        operationId: "nifti.importVolume",
      })
    }
    const job = await this.client.waitForJob(res.jobId, {
      workspaceId: this.workspaceId,
      pollIntervalMs: options.pollIntervalMs ?? 50,
      timeoutMs: options.timeoutMs ?? 120_000,
      onProgress: options.onProgress,
      signal: options.signal,
    })
    if (job.status !== "succeeded" || !job.result) {
      const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
      const fallbackCode: ErrorCode =
        job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
      throw new MedicalSpatialApiError({
        code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
        message:
          job.error?.message ??
          `nifti.importVolume job "${job.jobId}" ended with status "${job.status}".`,
        httpStatus: 422,
        retryable: job.error?.retryable ?? false,
        details: job.error?.details,
        suggestions: job.error?.suggestions,
        operationId: "nifti.importVolume",
      })
    }
    const output = NiftiImportVolumeOutputSchema.parse(job.result)
    return {
      jobId: job.jobId,
      status: job.status,
      replayed: Boolean(res.replayed),
      job,
      output,
      volume: output.volume,
      localFrameId: output.localFrameId,
      regularGrid: output.regularGrid,
      arrayDescriptor: output.arrayDescriptor,
      rawAssetRef: output.rawAssetRef,
      arrayAssetRef: output.arrayAssetRef,
    }
  }

  async importNiftiMask(
    options: NiftiImportMaskOptions,
  ): Promise<NiftiImportMaskResult> {
    const res = await this.executeOperation(
      "nifti.importMask",
      {
        referenceVolume: options.referenceVolume,
        source: options.source,
        segments: [...options.segments],
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.segmentationArtifactId !== undefined
          ? { segmentationArtifactId: options.segmentationArtifactId }
          : {}),
        ...(options.sampleVoxels !== undefined
          ? { sampleVoxels: [...options.sampleVoxels] }
          : {}),
      },
      {
        idempotencyKey: options.idempotencyKey,
        expectedLatestRevision: options.expectedLatestRevision,
        signal: options.signal,
      },
    )
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from nifti.importMask.",
        httpStatus: 200,
        retryable: false,
        operationId: "nifti.importMask",
      })
    }
    const job = await this.client.waitForJob(res.jobId, {
      workspaceId: this.workspaceId,
      pollIntervalMs: options.pollIntervalMs ?? 50,
      timeoutMs: options.timeoutMs ?? 120_000,
      onProgress: options.onProgress,
      signal: options.signal,
    })
    if (job.status !== "succeeded" || !job.result) {
      const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
      const fallbackCode: ErrorCode =
        job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
      throw new MedicalSpatialApiError({
        code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
        message:
          job.error?.message ??
          `nifti.importMask job "${job.jobId}" ended with status "${job.status}".`,
        httpStatus: 422,
        retryable: job.error?.retryable ?? false,
        details: job.error?.details,
        suggestions: job.error?.suggestions,
        operationId: "nifti.importMask",
      })
    }
    const output = NiftiImportMaskOutputSchema.parse(job.result)
    return {
      jobId: job.jobId,
      status: job.status,
      replayed: Boolean(res.replayed),
      job,
      output,
      segmentation: output.segmentation,
      referenceVolume: output.referenceVolume,
      approvedHead: output.approvedHead,
      referenceGrid: output.referenceGrid,
    }
  }

  private async runStudyImport(
    input: Record<string, unknown>,
    options: {
      readonly idempotencyKey: string
      readonly expectedLatestRevision?: number
      readonly pollIntervalMs?: number
      readonly timeoutMs?: number
      readonly onProgress?: (job: JobRecord) => void
      readonly signal?: AbortSignal
    },
  ): Promise<StudyImportResult> {
    const res = await this.executeOperation("study.import", input, {
      idempotencyKey: options.idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from study.import.",
        httpStatus: 200,
        retryable: false,
        operationId: "study.import",
      })
    }
    const job = await this.client.waitForJob(res.jobId, {
      workspaceId: this.workspaceId,
      pollIntervalMs: options.pollIntervalMs ?? 50,
      timeoutMs: options.timeoutMs ?? 120_000,
      onProgress: options.onProgress,
      signal: options.signal,
    })
    if (job.status !== "succeeded" || !job.result) {
      const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
      const fallbackCode: ErrorCode =
        job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
      throw new MedicalSpatialApiError({
        code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
        message:
          job.error?.message ??
          `study.import job "${job.jobId}" ended with status "${job.status}".`,
        httpStatus: 422,
        retryable: job.error?.retryable ?? false,
        details: job.error?.details,
        suggestions: job.error?.suggestions,
        operationId: "study.import",
      })
    }

    const output = StudyImportOutputSchema.parse(job.result)
    return {
      jobId: job.jobId,
      status: job.status,
      replayed: Boolean(res.replayed),
      job,
      output,
      study: output.study,
      volume: output.volume,
      studyInstanceUid: output.studyInstanceUid,
      seriesInstanceUid: output.seriesInstanceUid,
      frameOfReferenceUid: output.frameOfReferenceUid,
      regularGrid: output.regularGrid,
      arrayDescriptor: output.arrayDescriptor,
      computeAsset: output.computeAsset,
      rawSliceCount: output.rawSliceCount,
      sourceSeriesDigestSha256: output.sourceSeriesDigestSha256,
      ctRawBinarySha256: output.ctRawBinarySha256,
      sliceRescale: output.sliceRescale,
    }
  }

  private async readAxialSlice(
    volumeId: string,
    revision: number,
    sliceIndex: number,
    options?: ReadAxialSliceOptions,
  ): Promise<AxialSliceReadResult> {
    if (!Number.isInteger(sliceIndex) || sliceIndex < 0) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: "sliceIndex must be a non-negative integer.",
        httpStatus: 400,
        retryable: false,
        operationId: "volume.readAxialSlice",
      })
    }

    const detail = await this.artifacts.getRevision(volumeId, revision, {
      signal: options?.signal,
    })
    if (detail.artifact.kind !== "volume") {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Artifact ${volumeId}@${revision} has kind "${detail.artifact.kind}", expected "volume".`,
        httpStatus: 400,
        retryable: false,
        operationId: "volume.readAxialSlice",
      })
    }

    const ctParsed = CtVolumePayloadSchema.safeParse(detail.revision.payload)
    let grid: RegularGrid
    let arrayDescriptor: VolumeArrayDescriptor
    let computeAssetId: string | undefined
    let rescaleSlope = 1
    let rescaleIntercept = 0
    let sopInstanceUid: string | null = null
    let rawAssetId: string | null = null

    if (ctParsed.success) {
      grid = ctParsed.data.regularGrid
      arrayDescriptor = ctParsed.data.arrayDescriptor
      computeAssetId = ctParsed.data.computeAssetId
      const sliceEntry = ctParsed.data.sliceRescale.find(
        (s) => s.zIndex === sliceIndex,
      )
      if (sliceEntry) {
        rescaleSlope = sliceEntry.slope
        rescaleIntercept = sliceEntry.intercept
        sopInstanceUid = sliceEntry.sopInstanceUid
        rawAssetId = sliceEntry.rawAssetId
      } else {
        rescaleSlope = ctParsed.data.rescaleSlope ?? 1
        rescaleIntercept = ctParsed.data.rescaleIntercept ?? 0
      }
    } else {
      const niftiParsed = NiftiVolumePayloadSchema.safeParse(detail.revision.payload)
      if (niftiParsed.success) {
        grid = niftiParsed.data.regularGrid
        arrayDescriptor = niftiParsed.data.arrayDescriptor
        computeAssetId = niftiParsed.data.computeAssetId
        rawAssetId = niftiParsed.data.rawAssetId
        rescaleSlope = niftiParsed.data.rescaleSlope
        rescaleIntercept = niftiParsed.data.rescaleIntercept
      } else {
        const volParsed = VolumePayloadSchema.safeParse(detail.revision.payload)
        if (!volParsed.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: `Volume ${volumeId}@${revision} payload does not conform to VolumePayloadSchema.`,
            httpStatus: 400,
            retryable: false,
            operationId: "volume.readAxialSlice",
          })
        }
        grid = volParsed.data.grid
        arrayDescriptor = volParsed.data.arrayDescriptor
        rescaleSlope = volParsed.data.rescaleSlope ?? 1
        rescaleIntercept = volParsed.data.rescaleIntercept ?? 0
      }
    }

    const [nx, ny, nz] = grid.dimensionsXYZ
    if (sliceIndex >= nz) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `sliceIndex ${sliceIndex} is out of bounds for volume depth nz=${nz} (valid 0..${nz - 1}).`,
        httpStatus: 400,
        retryable: false,
        details: { sliceIndex, nz },
        operationId: "volume.readAxialSlice",
      })
    }

    const bytesPerVoxelByDtype: Record<VoxelDtype, number> = {
      uint8: 1,
      int16: 2,
      uint16: 2,
      float32: 4,
    }

    if (
      arrayDescriptor.memoryOrder !== "zyx" ||
      arrayDescriptor.storageOrder !== "x-fastest" ||
      arrayDescriptor.endianness !== "little" ||
      arrayDescriptor.dtype !== grid.dtype
    ) {
      throw new MedicalSpatialApiError({
        code: "UNSUPPORTED_FORMAT",
        message: `Unsupported volume array layout for axial slice read (dtype=${arrayDescriptor.dtype}, endianness=${arrayDescriptor.endianness}, order=${arrayDescriptor.memoryOrder}/${arrayDescriptor.storageOrder}).`,
        httpStatus: 422,
        retryable: false,
        operationId: "volume.readAxialSlice",
      })
    }

    const resolvedAssetId =
      computeAssetId ??
      detail.revision.assetBindings.find((b) => b.role === "volume-data")?.asset
        .assetId ??
      detail.assets[0]?.assetId
    if (!resolvedAssetId) {
      throw new MedicalSpatialApiError({
        code: "CORRUPT_ASSET",
        message: `Volume ${volumeId}@${revision} has no compute data asset binding.`,
        httpStatus: 422,
        retryable: false,
        operationId: "volume.readAxialSlice",
      })
    }

    const dtype = arrayDescriptor.dtype
    const bytesPerVoxel = bytesPerVoxelByDtype[dtype]
    const sliceVoxelCount = nx * ny
    const sliceByteLength = sliceVoxelCount * bytesPerVoxel
    const baseOffset = arrayDescriptor.byteOffset ?? 0
    const rangeStart = baseOffset + sliceIndex * sliceByteLength
    const rangeEnd = rangeStart + sliceByteLength - 1

    const assetRead = await this.assets.read(resolvedAssetId, {
      range: { start: rangeStart, end: rangeEnd },
      signal: options?.signal,
    })

    if (assetRead.byteLength !== sliceByteLength) {
      throw new MedicalSpatialApiError({
        code: "CORRUPT_ASSET",
        message: `Axial slice Range read returned ${assetRead.byteLength} bytes, expected ${sliceByteLength} bytes.`,
        httpStatus: 500,
        retryable: false,
        details: {
          sliceIndex,
          expectedByteLength: sliceByteLength,
          actualByteLength: assetRead.byteLength,
        },
        operationId: "volume.readAxialSlice",
      })
    }

    // Explicit little-endian decoding (endianness-independent) without mutating raw bytes
    const view = new DataView(
      assetRead.bytes.buffer,
      assetRead.bytes.byteOffset,
      assetRead.bytes.byteLength,
    )
    const huFloat32 = new Float32Array(sliceVoxelCount)
    let rawInt16: Int16Array
    let rawValues: Int16Array | Uint16Array | Uint8Array | Float32Array

    if (dtype === "int16") {
      rawInt16 = new Int16Array(sliceVoxelCount)
      for (let i = 0; i < sliceVoxelCount; i += 1) {
        const raw = view.getInt16(i * 2, true)
        rawInt16[i] = raw
        huFloat32[i] = raw * rescaleSlope + rescaleIntercept
      }
      rawValues = rawInt16
    } else if (dtype === "uint16") {
      rawInt16 = new Int16Array(0)
      const arr = new Uint16Array(sliceVoxelCount)
      for (let i = 0; i < sliceVoxelCount; i += 1) {
        const raw = view.getUint16(i * 2, true)
        arr[i] = raw
        huFloat32[i] = raw * rescaleSlope + rescaleIntercept
      }
      rawValues = arr
    } else if (dtype === "uint8") {
      rawInt16 = new Int16Array(0)
      const arr = new Uint8Array(sliceVoxelCount)
      for (let i = 0; i < sliceVoxelCount; i += 1) {
        const raw = view.getUint8(i)
        arr[i] = raw
        huFloat32[i] = raw * rescaleSlope + rescaleIntercept
      }
      rawValues = arr
    } else {
      rawInt16 = new Int16Array(0)
      const arr = new Float32Array(sliceVoxelCount)
      for (let i = 0; i < sliceVoxelCount; i += 1) {
        const raw = view.getFloat32(i * 4, true)
        arr[i] = raw
        huFloat32[i] = raw * rescaleSlope + rescaleIntercept
      }
      rawValues = arr
    }

    const sliceOriginLPS = voxelToWorldLPS(grid.voxelToWorld, 0, 0, sliceIndex)

    const samplePoint = (x: number, y: number): AxialSliceSamplePoint => {
      if (
        !Number.isInteger(x) ||
        !Number.isInteger(y) ||
        x < 0 ||
        x >= nx ||
        y < 0 ||
        y >= ny
      ) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Sample coordinate (${x}, ${y}) is out of bounds for slice dimensions (${nx}x${ny}).`,
          httpStatus: 400,
          retryable: false,
          details: { x, y, width: nx, height: ny },
          operationId: "volume.readAxialSlice",
        })
      }
      const rawValue = rawValues[x + nx * y]
      const hu = normalizeZero(rawValue * rescaleSlope + rescaleIntercept)
      return {
        voxelXYZ: [x, y, sliceIndex],
        worldLPS: voxelToWorldLPS(grid.voxelToWorld, x, y, sliceIndex),
        rawValue,
        rescaleSlope,
        rescaleIntercept,
        hu,
      }
    }

    return {
      volumeRef: detail.artifactRef,
      computeAssetId: resolvedAssetId,
      sliceIndex,
      width: nx,
      height: ny,
      dtype,
      endianness: "little",
      byteOffset: rangeStart,
      byteLength: sliceByteLength,
      contentRange: assetRead.contentRange,
      httpStatus: assetRead.status,
      rawBytes: assetRead.bytes,
      rawInt16,
      rawValues,
      huFloat32,
      sliceOriginLPS,
      rescaleSlope,
      rescaleIntercept,
      sopInstanceUid,
      rawAssetId,
      regularGrid: grid,
      sampleHu: (x: number, y: number) => samplePoint(x, y).hu,
      samplePoint,
    }
  }

  async importSegmentation(
    options:
      | ({ readonly kind: "directory" } & SegmentationImportFromDirectoryOptions)
      | ({ readonly kind: "uploadSession" } & SegmentationImportFromUploadOptions),
  ): Promise<SegmentationImportResult> {
    const source =
      options.kind === "directory"
        ? { kind: "directory" as const, path: options.path }
        : {
            kind: "uploadSession" as const,
            uploadSessionId: options.uploadSessionId,
            ...(options.fileName !== undefined
              ? { fileName: options.fileName }
              : {}),
          }
    const input = {
      volume: options.volume,
      source,
      ...(options.fractionalThreshold !== undefined
        ? { fractionalThreshold: options.fractionalThreshold }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.segmentationArtifactId !== undefined
        ? { segmentationArtifactId: options.segmentationArtifactId }
        : {}),
    }

    const res = await this.executeOperation("segmentation.import", input, {
      idempotencyKey: options.idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message:
          "Expected asynchronous job response from segmentation.import.",
        httpStatus: 200,
        retryable: false,
        operationId: "segmentation.import",
      })
    }
    const job = await this.client.waitForJob(res.jobId, {
      workspaceId: this.workspaceId,
      pollIntervalMs: options.pollIntervalMs ?? 50,
      timeoutMs: options.timeoutMs ?? 120_000,
      onProgress: options.onProgress,
      signal: options.signal,
    })
    if (job.status !== "succeeded" || !job.result) {
      const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
      const fallbackCode: ErrorCode =
        job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
      throw new MedicalSpatialApiError({
        code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
        message:
          job.error?.message ??
          `segmentation.import job "${job.jobId}" ended with status "${job.status}".`,
        httpStatus: 422,
        retryable: job.error?.retryable ?? false,
        details: job.error?.details,
        suggestions: job.error?.suggestions,
        operationId: "segmentation.import",
      })
    }

    const output = SegmentationImportOutputSchema.parse(job.result)
    return {
      jobId: job.jobId,
      status: job.status,
      replayed: Boolean(res.replayed),
      job,
      output,
      segmentation: output.segmentation,
      targetVolume: output.targetVolume,
      approvedHead: output.approvedHead,
      regularGrid: output.regularGrid,
      sourceSeg: output.sourceSeg,
      segmentCount: output.segmentCount,
      segments: output.segments,
      overlapSummary: output.overlapSummary,
      contentDigestSha256: output.contentDigestSha256,
      segmentationLogicalDigestSha256: output.segmentationLogicalDigestSha256,
    }
  }

  async inspectSegmentation(
    segmentation: ArtifactRef,
    options?: { signal?: AbortSignal },
  ): Promise<SegmentationInspectOutput> {
    const res = await this.executeOperation<SegmentationInspectOutput>(
      "segmentation.inspect",
      { segmentation },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "segmentation.inspect")
    return SegmentationInspectOutputSchema.parse(syncRes.data)
  }

  async readSegmentationMask(
    segmentation: ArtifactRef,
    options: SegmentationReadMaskOptions,
  ): Promise<SegmentationReadMaskResult> {
    const res = await this.executeOperation<SegmentationReadMaskOutput>(
      "segmentation.readMask",
      {
        segmentation,
        ...(options.segmentId !== undefined
          ? { segmentId: options.segmentId }
          : {}),
        ...(options.segmentNumber !== undefined
          ? { segmentNumber: options.segmentNumber }
          : {}),
        ...(options.zSlice !== undefined ? { zSlice: options.zSlice } : {}),
        ...(options.zRange !== undefined ? { zRange: options.zRange } : {}),
        ...(options.bbox2d !== undefined ? { bbox2d: options.bbox2d } : {}),
        ...(options.roiIjk !== undefined ? { roiIjk: options.roiIjk } : {}),
        ...(options.encoding !== undefined
          ? { encoding: options.encoding }
          : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "segmentation.readMask")
    const output = SegmentationReadMaskOutputSchema.parse(syncRes.data)
    const rawBytes = decodeBase64ToBytes(output.dataBase64)
    return {
      ...output,
      rawBytes,
      unpackSlice: (localZ = 0) =>
        unpackMaskSliceFromOutput(output, rawBytes, localZ),
    }
  }

  async observationBundle(
    options: ObservationBundleOptions,
  ): Promise<ObservationBundleOutput> {
    const res = await this.executeOperation<ObservationBundleOutput>(
      "observation.bundle",
      {
        volume: options.volume,
        ...(options.segmentation !== undefined
          ? { segmentation: options.segmentation }
          : {}),
        ...(options.baselineSegmentation !== undefined
          ? { baselineSegmentation: options.baselineSegmentation }
          : {}),
        ...(options.draftId !== undefined ? { draftId: options.draftId } : {}),
        ...(options.frameId !== undefined ? { frameId: options.frameId } : {}),
        ...(options.anchorLPS !== undefined
          ? { anchorLPS: options.anchorLPS }
          : {}),
        ...(options.commentId !== undefined
          ? { commentId: options.commentId }
          : {}),
        ...(options.roiIjk !== undefined ? { roiIjk: options.roiIjk } : {}),
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
        ...(options.verificationPillars !== undefined
          ? { verificationPillars: [...options.verificationPillars] }
          : {}),
        ...(options.windowWidth !== undefined
          ? { windowWidth: options.windowWidth }
          : {}),
        ...(options.windowLevel !== undefined
          ? { windowLevel: options.windowLevel }
          : {}),
        ...(options.bundleBudget !== undefined
          ? { bundleBudget: options.bundleBudget }
          : {}),
        ...(options.fillInForBundleId !== undefined
          ? { fillInForBundleId: options.fillInForBundleId }
          : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.parentStepId !== undefined
          ? { parentStepId: options.parentStepId }
          : {}),
        ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
        ...(options.items !== undefined ? { items: [...options.items] } : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "observation.bundle")
    return ObservationBundleOutputSchema.parse(syncRes.data)
  }

  async imageOverview(
    options: ImageOverviewOptions,
  ): Promise<ImageOverviewOutput> {
    const res = await this.executeOperation<ImageOverviewOutput>(
      "image.overview",
      {
        volume: options.volume,
        ...(options.segmentation !== undefined
          ? { segmentation: options.segmentation }
          : {}),
        ...(options.segmentIds !== undefined
          ? { segmentIds: [...options.segmentIds] }
          : {}),
        ...(options.segmentColors !== undefined
          ? { segmentColors: { ...options.segmentColors } }
          : {}),
        ...(options.opacity !== undefined ? { opacity: options.opacity } : {}),
        plane: options.plane ?? "axial",
        ...(options.representativeSliceIndex !== undefined
          ? { representativeSliceIndex: options.representativeSliceIndex }
          : {}),
        ...(options.downsampleFactor !== undefined
          ? { downsampleFactor: options.downsampleFactor }
          : {}),
        ...(options.sliceStride !== undefined
          ? { sliceStride: options.sliceStride }
          : {}),
        ...(options.windowWidth !== undefined
          ? { windowWidth: options.windowWidth }
          : {}),
        ...(options.windowLevel !== undefined
          ? { windowLevel: options.windowLevel }
          : {}),
        ...(options.rotateDeg !== undefined
          ? { rotateDeg: options.rotateDeg }
          : {}),
        ...(options.flipHorizontal !== undefined
          ? { flipHorizontal: options.flipHorizontal }
          : {}),
        ...(options.flipVertical !== undefined
          ? { flipVertical: options.flipVertical }
          : {}),
        ...(options.flipX !== undefined ? { flipX: options.flipX } : {}),
        ...(options.flipY !== undefined ? { flipY: options.flipY } : {}),
        ...(options.providerDownsampleScale !== undefined
          ? { providerDownsampleScale: options.providerDownsampleScale }
          : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.parentStepId !== undefined
          ? { parentStepId: options.parentStepId }
          : {}),
        ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "image.overview")
    return ImageOverviewOutputSchema.parse(syncRes.data)
  }

  async imageMontage(
    options: ImageMontageOptions,
  ): Promise<ImageMontageOutput> {
    const res = await this.executeOperation<ImageMontageOutput>(
      "image.montage",
      {
        volume: options.volume,
        ...(options.segmentation !== undefined
          ? { segmentation: options.segmentation }
          : {}),
        ...(options.segmentIds !== undefined
          ? { segmentIds: [...options.segmentIds] }
          : {}),
        ...(options.segmentColors !== undefined
          ? { segmentColors: { ...options.segmentColors } }
          : {}),
        ...(options.opacity !== undefined ? { opacity: options.opacity } : {}),
        plane: options.plane ?? "axial",
        ...(options.sliceIndices !== undefined
          ? { sliceIndices: [...options.sliceIndices] }
          : {}),
        ...(options.startSlice !== undefined
          ? { startSlice: options.startSlice }
          : {}),
        ...(options.count !== undefined ? { count: options.count } : {}),
        ...(options.stride !== undefined ? { stride: options.stride } : {}),
        ...(options.columns !== undefined ? { columns: options.columns } : {}),
        ...(options.rows !== undefined ? { rows: options.rows } : {}),
        ...(options.gutterPx !== undefined ? { gutterPx: options.gutterPx } : {}),
        ...(options.crop !== undefined ? { crop: options.crop } : {}),
        ...(options.centerLPS !== undefined
          ? { centerLPS: options.centerLPS }
          : {}),
        ...(options.sizePx !== undefined ? { sizePx: options.sizePx } : {}),
        ...(options.extentMm !== undefined
          ? { extentMm: options.extentMm }
          : {}),
        ...(options.windowWidth !== undefined
          ? { windowWidth: options.windowWidth }
          : {}),
        ...(options.windowLevel !== undefined
          ? { windowLevel: options.windowLevel }
          : {}),
        ...(options.rotateDeg !== undefined
          ? { rotateDeg: options.rotateDeg }
          : {}),
        ...(options.flipHorizontal !== undefined
          ? { flipHorizontal: options.flipHorizontal }
          : {}),
        ...(options.flipVertical !== undefined
          ? { flipVertical: options.flipVertical }
          : {}),
        ...(options.flipX !== undefined ? { flipX: options.flipX } : {}),
        ...(options.flipY !== undefined ? { flipY: options.flipY } : {}),
        ...(options.zoom !== undefined ? { zoom: options.zoom } : {}),
        ...(options.scaleFactor !== undefined
          ? { scaleFactor: options.scaleFactor }
          : {}),
        ...(options.downsampleFactor !== undefined
          ? { downsampleFactor: options.downsampleFactor }
          : {}),
        ...(options.providerDownsampleScale !== undefined
          ? { providerDownsampleScale: options.providerDownsampleScale }
          : {}),
        ...(options.allowMissingFrames !== undefined
          ? { allowMissingFrames: options.allowMissingFrames }
          : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.parentStepId !== undefined
          ? { parentStepId: options.parentStepId }
          : {}),
        ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "image.montage")
    return ImageMontageOutputSchema.parse(syncRes.data)
  }

  async imageSlice(options: ImageSliceOptions): Promise<ImageSliceOutput> {
    const res = await this.executeOperation<ImageSliceOutput>(
      "image.slice",
      {
        volume: options.volume,
        plane: options.plane ?? "axial",
        sliceIndex: options.sliceIndex,
        ...(options.windowWidth !== undefined
          ? { windowWidth: options.windowWidth }
          : {}),
        ...(options.windowLevel !== undefined
          ? { windowLevel: options.windowLevel }
          : {}),
        ...(options.rotateDeg !== undefined
          ? { rotateDeg: options.rotateDeg }
          : {}),
        ...(options.flipHorizontal !== undefined
          ? { flipHorizontal: options.flipHorizontal }
          : {}),
        ...(options.flipVertical !== undefined
          ? { flipVertical: options.flipVertical }
          : {}),
        ...(options.flipX !== undefined ? { flipX: options.flipX } : {}),
        ...(options.flipY !== undefined ? { flipY: options.flipY } : {}),
        ...(options.zoom !== undefined ? { zoom: options.zoom } : {}),
        ...(options.scaleFactor !== undefined
          ? { scaleFactor: options.scaleFactor }
          : {}),
        ...(options.downsampleFactor !== undefined
          ? { downsampleFactor: options.downsampleFactor }
          : {}),
        ...(options.providerDownsampleScale !== undefined
          ? { providerDownsampleScale: options.providerDownsampleScale }
          : {}),
        ...(options.allowMissingFrame !== undefined
          ? { allowMissingFrame: options.allowMissingFrame }
          : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.parentStepId !== undefined
          ? { parentStepId: options.parentStepId }
          : {}),
        ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "image.slice")
    return ImageSliceOutputSchema.parse(syncRes.data)
  }

  async imageCrop(options: ImageCropOptions): Promise<ImageCropOutput> {
    const res = await this.executeOperation<ImageCropOutput>(
      "image.crop",
      {
        volume: options.volume,
        plane: options.plane ?? "axial",
        ...(options.sliceIndex !== undefined
          ? { sliceIndex: options.sliceIndex }
          : {}),
        ...(options.crop !== undefined ? { crop: options.crop } : {}),
        ...(options.centerLPS !== undefined
          ? { centerLPS: options.centerLPS }
          : {}),
        ...(options.anchorLPS !== undefined
          ? { anchorLPS: options.anchorLPS }
          : {}),
        ...(options.commentId !== undefined
          ? { commentId: options.commentId }
          : {}),
        ...(options.sizePx !== undefined ? { sizePx: options.sizePx } : {}),
        ...(options.extentMm !== undefined
          ? { extentMm: options.extentMm }
          : {}),
        ...(options.includeOrthogonalPlanes !== undefined
          ? { includeOrthogonalPlanes: options.includeOrthogonalPlanes }
          : {}),
        ...(options.orthogonalPlanes !== undefined
          ? { orthogonalPlanes: [...options.orthogonalPlanes] }
          : {}),
        ...(options.windowWidth !== undefined
          ? { windowWidth: options.windowWidth }
          : {}),
        ...(options.windowLevel !== undefined
          ? { windowLevel: options.windowLevel }
          : {}),
        ...(options.rotateDeg !== undefined
          ? { rotateDeg: options.rotateDeg }
          : {}),
        ...(options.flipHorizontal !== undefined
          ? { flipHorizontal: options.flipHorizontal }
          : {}),
        ...(options.flipVertical !== undefined
          ? { flipVertical: options.flipVertical }
          : {}),
        ...(options.flipX !== undefined ? { flipX: options.flipX } : {}),
        ...(options.flipY !== undefined ? { flipY: options.flipY } : {}),
        ...(options.zoom !== undefined ? { zoom: options.zoom } : {}),
        ...(options.scaleFactor !== undefined
          ? { scaleFactor: options.scaleFactor }
          : {}),
        ...(options.downsampleFactor !== undefined
          ? { downsampleFactor: options.downsampleFactor }
          : {}),
        ...(options.providerDownsampleScale !== undefined
          ? { providerDownsampleScale: options.providerDownsampleScale }
          : {}),
        ...(options.allowMissingFrame !== undefined
          ? { allowMissingFrame: options.allowMissingFrame }
          : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.parentStepId !== undefined
          ? { parentStepId: options.parentStepId }
          : {}),
        ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "image.crop")
    return ImageCropOutputSchema.parse(syncRes.data)
  }

  async imageSample(options: ImageSampleOptions): Promise<ImageSampleOutput> {
    const res = await this.executeOperation<ImageSampleOutput>(
      "image.sample",
      {
        volume: options.volume,
        ...(options.pointsLPS !== undefined
          ? { pointsLPS: [...options.pointsLPS] }
          : {}),
        ...(options.voxelsIjk !== undefined
          ? { voxelsIjk: options.voxelsIjk.map((v) => [...v]) }
          : {}),
        ...(options.roiIjk !== undefined ? { roiIjk: [...options.roiIjk] } : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.parentStepId !== undefined
          ? { parentStepId: options.parentStepId }
          : {}),
        ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "image.sample")
    return ImageSampleOutputSchema.parse(syncRes.data)
  }

  async segmentationOverlay(
    options: SegmentationOverlayOptions,
  ): Promise<SegmentationOverlayOutput> {
    const res = await this.executeOperation<SegmentationOverlayOutput>(
      "segmentation.overlay",
      {
        volume: options.volume,
        segmentation: options.segmentation,
        plane: options.plane ?? "axial",
        ...(options.sliceIndex !== undefined
          ? { sliceIndex: options.sliceIndex }
          : {}),
        ...(options.crop !== undefined ? { crop: options.crop } : {}),
        ...(options.centerLPS !== undefined
          ? { centerLPS: options.centerLPS }
          : {}),
        ...(options.sizePx !== undefined ? { sizePx: options.sizePx } : {}),
        ...(options.extentMm !== undefined
          ? { extentMm: options.extentMm }
          : {}),
        ...(options.segmentIds !== undefined
          ? { segmentIds: [...options.segmentIds] }
          : {}),
        ...(options.segmentColors !== undefined
          ? { segmentColors: { ...options.segmentColors } }
          : {}),
        ...(options.opacity !== undefined ? { opacity: options.opacity } : {}),
        ...(options.windowWidth !== undefined
          ? { windowWidth: options.windowWidth }
          : {}),
        ...(options.windowLevel !== undefined
          ? { windowLevel: options.windowLevel }
          : {}),
        ...(options.rotateDeg !== undefined
          ? { rotateDeg: options.rotateDeg }
          : {}),
        ...(options.flipHorizontal !== undefined
          ? { flipHorizontal: options.flipHorizontal }
          : {}),
        ...(options.flipVertical !== undefined
          ? { flipVertical: options.flipVertical }
          : {}),
        ...(options.flipX !== undefined ? { flipX: options.flipX } : {}),
        ...(options.flipY !== undefined ? { flipY: options.flipY } : {}),
        ...(options.zoom !== undefined ? { zoom: options.zoom } : {}),
        ...(options.scaleFactor !== undefined
          ? { scaleFactor: options.scaleFactor }
          : {}),
        ...(options.downsampleFactor !== undefined
          ? { downsampleFactor: options.downsampleFactor }
          : {}),
        ...(options.providerDownsampleScale !== undefined
          ? { providerDownsampleScale: options.providerDownsampleScale }
          : {}),
        ...(options.allowMissingFrame !== undefined
          ? { allowMissingFrame: options.allowMissingFrame }
          : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.parentStepId !== undefined
          ? { parentStepId: options.parentStepId }
          : {}),
        ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "segmentation.overlay")
    return SegmentationOverlayOutputSchema.parse(syncRes.data)
  }

  async viewerSnapshot(
    options?: ViewerSnapshotOptions,
  ): Promise<ViewerSnapshotOutput> {
    const res = await this.executeOperation<ViewerSnapshotOutput>(
      "viewer.snapshot",
      {
        ...(options?.viewportId !== undefined
          ? { viewportId: options.viewportId }
          : {}),
        ...(options?.sessionId !== undefined
          ? { sessionId: options.sessionId }
          : {}),
        ...(options?.studyId !== undefined ? { studyId: options.studyId } : {}),
        ...(options?.grantId !== undefined ? { grantId: options.grantId } : {}),
        ...(options?.expectedViewportRevision !== undefined
          ? { expectedViewportRevision: options.expectedViewportRevision }
          : {}),
        ...(options?.forModelInference !== undefined
          ? { forModelInference: options.forModelInference }
          : {}),
        ...(options?.modelDestination !== undefined
          ? { modelDestination: options.modelDestination }
          : {}),
      },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "viewer.snapshot")
    return ViewerSnapshotOutputSchema.parse(syncRes.data)
  }

  async readAlgorithmRoiInput(
    options: AlgorithmReadRoiInputOptions,
  ): Promise<AlgorithmReadRoiInputOutput> {
    const res = await this.executeOperation<AlgorithmReadRoiInputOutput>(
      "algorithm.readRoiInput",
      {
        sourceVolume: options.sourceVolume,
        ...(options.sourceSegmentation !== undefined
          ? { sourceSegmentation: options.sourceSegmentation }
          : {}),
        ...(options.segmentId !== undefined
          ? { segmentId: options.segmentId }
          : {}),
        roiIjk: options.roiIjk,
        ...(options.includeVolumeData !== undefined
          ? { includeVolumeData: options.includeVolumeData }
          : {}),
        ...(options.maskEncoding !== undefined
          ? { maskEncoding: options.maskEncoding }
          : {}),
      },
      { signal: options.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "algorithm.readRoiInput")
    return AlgorithmReadRoiInputOutputSchema.parse(syncRes.data)
  }

  async submitAlgorithmResult(
    options: AlgorithmSubmitResultOptions,
  ): Promise<AlgorithmSubmitResultJobHandle> {
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-alg-submit-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const payload: Record<string, unknown> = {
      upload: options.upload,
      resultType: options.resultType,
      declaredAlgorithm: options.declaredAlgorithm,
      declaredInputs: options.declaredInputs,
      targetGrid: options.targetGrid,
      ...(options.authorizedRoiIjk !== undefined
        ? { authorizedRoiIjk: options.authorizedRoiIjk }
        : {}),
      ...(options.maskPayload !== undefined
        ? { maskPayload: options.maskPayload }
        : {}),
      ...(options.measurementPayload !== undefined
        ? { measurementPayload: options.measurementPayload }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
    }

    const res = await this.executeOperation("algorithm.submitResult", payload, {
      idempotencyKey,
      expectedLatestRevision: options.expectedLatestRevision,
      signal: options.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected asynchronous job response from algorithm.submitResult.",
        httpStatus: 200,
        retryable: false,
        operationId: "algorithm.submitResult",
      })
    }

    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: SpatialVolumeWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 120_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `algorithm.submitResult job "${jobId}" ended with status "${job.status}".`,
            httpStatus:
              job.error?.code === "PERMISSION_DENIED"
                ? 403
                : job.error?.code === "REVISION_CONFLICT"
                  ? 409
                  : job.error?.code === "INVALID_ARGUMENT"
                    ? 400
                    : job.error?.code === "SPATIAL_MISMATCH" ||
                        job.error?.code === "LIMIT_EXCEEDED" ||
                        job.error?.code === "UNSUPPORTED_FORMAT"
                      ? 422
                      : job.status === "cancelled"
                        ? 409
                        : 502,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "algorithm.submitResult",
          })
        }
        return {
          job,
          data: AlgorithmSubmitResultOutputSchema.parse(job.result),
          receipt: job.receipt,
          replayed,
        }
      },
    }
  }

  async inspectAlgorithmResult(
    artifact: ArtifactRef,
    options?: { signal?: AbortSignal },
  ): Promise<AlgorithmInspectResultOutput> {
    const res = await this.executeOperation<AlgorithmInspectResultOutput>(
      "algorithm.inspectResult",
      { artifact },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "algorithm.inspectResult")
    return AlgorithmInspectResultOutputSchema.parse(syncRes.data)
  }

  async inspect(
    options?: ProjectInspectOptions,
  ): Promise<ProjectInspectOutput> {
    const res = await this.client.executeOperation<ProjectInspectOutput>(
      "project.inspect",
      {
        ...(options?.kind !== undefined ? { kind: options.kind } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
      },
      {
        workspaceId: this.workspaceId,
        projectId: this.projectId,
        signal: options?.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "project.inspect")
    return ProjectInspectOutputSchema.parse(syncRes.data)
  }

  async submitProjectExport(
    options?: ProjectExportOptions,
  ): Promise<ProjectExportSubmission> {
    const idempotencyKey =
      options?.idempotencyKey?.trim() ||
      `sdk-proj-export-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const res = await this.executeOperation(
      "project.export",
      {
        schemaVersion: 1,
        ...(options?.exportId !== undefined ? { exportId: options.exportId } : {}),
        ...(options?.maxOutputBytes !== undefined
          ? { maxOutputBytes: options.maxOutputBytes }
          : {}),
      },
      {
        idempotencyKey,
        signal: options?.signal,
      },
    )
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected async job response from project.export.",
        httpStatus: 200,
        retryable: false,
        operationId: "project.export",
      })
    }
    const jobId = res.jobId
    const replayed = res.replayed ?? false
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts?: { signal?: AbortSignal }) =>
        this.client.getJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      cancel: (opts?: { signal?: AbortSignal }) =>
        this.client.cancelJob(jobId, {
          workspaceId: this.workspaceId,
          signal: opts?.signal,
        }),
      waitForResult: async (waitOpts?: ExportWaitOptions) => {
        const job = await this.client.waitForJob(jobId, {
          workspaceId: this.workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs ?? 50,
          timeoutMs: waitOpts?.timeoutMs ?? 180_000,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (job.status !== "succeeded" || !job.result) {
          const parsedErrCode = ErrorCodeSchema.safeParse(job.error?.code)
          const fallbackCode: ErrorCode =
            job.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"
          throw new MedicalSpatialApiError({
            code: parsedErrCode.success ? parsedErrCode.data : fallbackCode,
            message:
              job.error?.message ??
              `project.export job "${job.jobId}" ended with status "${job.status}".`,
            httpStatus:
              parsedErrCode.success &&
              parsedErrCode.data === "INSUFFICIENT_EXPORT_CAPACITY"
                ? 507
                : 422,
            retryable: job.error?.retryable ?? false,
            details: job.error?.details,
            suggestions: job.error?.suggestions,
            operationId: "project.export",
          })
        }
        const output = ProjectExportOutputSchema.parse(job.result)
        return {
          jobId: job.jobId,
          status: job.status,
          replayed,
          job,
          receipt: job.receipt,
          output,
        }
      },
    }
  }

  async export(
    options?: ProjectExportOptions & ExportWaitOptions,
  ): Promise<ProjectExportResult> {
    const submission = await this.submitProjectExport(options)
    return submission.waitForResult(options)
  }

  async inspectProjectExport(
    exportId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ProjectInspectExportOutput> {
    const res = await this.executeOperation(
      "project.inspectExport",
      { schemaVersion: 1, exportId },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "project.inspectExport")
    return ProjectInspectExportOutputSchema.parse(syncRes.data)
  }

  async inspectProvenance(options?: {
    signal?: AbortSignal
  }): Promise<ProjectInspectImportProvenanceOutput> {
    const res = await this.executeOperation(
      "project.inspectImportProvenance",
      { schemaVersion: 1 },
      { signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(
      res,
      "project.inspectImportProvenance",
    )
    return ProjectInspectImportProvenanceOutputSchema.parse(syncRes.data)
  }

  async submitReviewAsIs(
    input: ReviewSubmitAsIsInput,
    options?: ReviewSubmitAsIsOptions,
  ): Promise<ReviewSubmitAsIsResult> {
    const idempotencyKey =
      options?.idempotencyKey?.trim() ||
      `sdk-review-asis-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const res = await this.executeOperation(
      "review.submitAsIs",
      input,
      { idempotencyKey, signal: options?.signal },
    )
    const syncRes = assertSyncOperationResponse(res, "review.submitAsIs")
    return {
      data: ReviewSubmitAsIsOutputSchema.parse(syncRes.data),
      receipt: syncRes.receipt ? OperationReceiptSchema.parse(syncRes.receipt) : null,
      replayed: Boolean(syncRes.replayed),
    }
  }

  saveResumeRecord(
    input: WorkspaceResumeRecordPutInput,
    options?: SaveProjectResumeRecordOptions,
  ): Promise<WorkspaceResumeRecord> {
    return this.client.saveProjectResumeRecord(this.projectId, input, {
      workspaceId: this.workspaceId,
      signal: options?.signal,
    })
  }

  executeOperation<TData = unknown>(
    operationId: string,
    input: unknown,
    options?: Omit<ExecuteOperationOptions, "workspaceId" | "projectId">,
  ): Promise<SyncOperationResponse<TData> | AsyncOperationResponse> {
    return this.client.executeOperation<TData>(operationId, input, {
      ...options,
      workspaceId: this.workspaceId,
      projectId: this.projectId,
    })
  }

  readEventsSnapshot(
    options?: Omit<ReadEventsSnapshotOptions, "workspaceId" | "projectId">,
  ): Promise<EventsSnapshotResult> {
    return this.client.readEventsSnapshot({
      ...options,
      workspaceId: this.workspaceId,
      projectId: this.projectId,
    })
  }

  subscribeEvents(
    options?: Omit<SubscribeEventsOptions, "workspaceId" | "projectId">,
  ): AsyncGenerator<SseStreamItem, void, unknown> {
    return this.client.subscribeEvents({
      ...options,
      workspaceId: this.workspaceId,
      projectId: this.projectId,
    })
  }
}

export class MedicalSpatialClient {
  private readonly baseUrl: string
  private readonly token?: string
  private readonly sessionToken?: string
  private readonly origin?: string
  private readonly defaultWorkspaceId?: string
  private readonly defaultProjectId?: string
  private readonly protocolVersion: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly extraHeaders: Record<string, string>

  readonly projects: {
    create: (options: CreateProjectOptions) => Promise<CreateProjectResult>
    import: (options: ProjectImportOptions) => Promise<ProjectImportResult>
    list: (options?: ListProjectsOptions) => Promise<ProjectListOutput>
    open: (projectId: string, options?: { workspaceId?: string }) => ProjectClient
  }

  readonly workspaces: {
    open: (workspaceId: string) => {
      readonly workspaceId: string
      readonly inspect: (
        options?: Omit<WorkspaceInspectOptions, "workspaceId">,
      ) => Promise<WorkspaceInspectOutput>
      readonly listResumeRecords: (
        options?: Omit<ListWorkspaceResumeRecordsOptions, "workspaceId">,
      ) => Promise<WorkspaceResumeRecordListData>
      readonly importProject: (
        options: Omit<ProjectImportOptions, "workspaceId">,
      ) => Promise<ProjectImportResult>
      readonly backup: (
        options?: Omit<WorkspaceBackupOptions, "workspaceId">,
      ) => Promise<WorkspaceBackupResult>
      readonly inspectBackup: (
        backupId: string,
        options?: Omit<WorkspaceInspectBackupOptions, "workspaceId">,
      ) => Promise<WorkspaceInspectBackupOutput>
    }
    listResumeRecords: (
      options?: ListWorkspaceResumeRecordsOptions,
    ) => Promise<WorkspaceResumeRecordListData>
    restore: (options: WorkspaceRestoreOptions) => Promise<WorkspaceRestoreOutput>
  }

  readonly artifacts: {
    list: (options?: ListArtifactsOptions) => Promise<ArtifactListData>
    getRevision: (
      artifactId: string,
      revision: number,
      options?: GetArtifactRevisionOptions,
    ) => Promise<ArtifactRevisionDetailData>
  }

  readonly assets: {
    read: (
      assetId: string,
      options?: ReadAssetOptions,
    ) => Promise<ReadAssetResponse>
  }

  readonly uploads: {
    createSession: (options: CreateUploadSessionOptions) => Promise<UploadSession>
    uploadFile: (
      uploadSessionId: string,
      options: UploadSessionFileOptions,
    ) => Promise<UploadFileStageData>
    getSession: (
      uploadSessionId: string,
      options?: GetUploadSessionOptions,
    ) => Promise<UploadSession>
  }

  readonly casePackages: {
    list: (options?: CasePackageRequestOptions) => Promise<CasePackageListData>
    get: (
      caseId: string,
      version: string,
      options?: CasePackageRequestOptions,
    ) => Promise<CasePackageDetail>
    getPreview: (
      caseId: string,
      version: string,
      options?: CasePackageRequestOptions,
    ) => Promise<Uint8Array>
    prepare: (
      caseId: string,
      version: string,
      options?: CasePackagePrepareOptions,
    ) => Promise<CasePackageActionData>
    pause: (
      caseId: string,
      version: string,
      options?: CasePackageRequestOptions,
    ) => Promise<CasePackageActionData>
    retry: (
      caseId: string,
      version: string,
      options?: CasePackageRetryOptions,
    ) => Promise<CasePackageActionData>
    verify: (
      caseId: string,
      version: string,
      options?: CasePackageRequestOptions,
    ) => Promise<CasePackageActionData>
    instantiate: (
      caseId: string,
      version: string,
      request: CasePackageInstantiateInput,
      options?: CasePackageRequestOptions,
    ) => Promise<CasePackageInstantiateData>
  }

  readonly ai: {
    listModels: (options?: AiListModelsOptions) => Promise<AiListModelsOutput>
    configureModels: (
      input: Partial<AiConfigureModelsInput>,
      options?: AiConfigureModelsOptions,
    ) => Promise<AiConfigureModelsResult>
    prepareWeights: (
      input: Partial<AiPrepareWeightsInput> & { readonly modelId: string },
      options?: AiPrepareWeightsOptions,
    ) => Promise<AiPrepareWeightsJobHandle>
    runSegmentation: (
      input: AiRunSegmentationRequestInput,
      options?: AiRunSegmentationOptions,
    ) => Promise<AiRunSegmentationJobHandle>
  }

  constructor(options: MedicalSpatialClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "")
    this.token = options.token
    this.sessionToken = options.sessionToken
    this.origin = options.origin
    this.defaultWorkspaceId = options.workspaceId
    this.defaultProjectId = options.projectId
    this.protocolVersion = String(
      options.protocolVersion ?? SERVICE_PROTOCOL_VERSION,
    )
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.extraHeaders = { ...(options.headers ?? {}) }

    this.projects = Object.freeze({
      create: (opts: CreateProjectOptions) => this.createProject(opts),
      import: (opts: ProjectImportOptions) => this.importProject(opts),
      list: (opts?: ListProjectsOptions) => this.listProjects(opts),
      open: (projectId: string, opts?: { workspaceId?: string }) =>
        this.openProject(projectId, opts),
    })

    this.workspaces = Object.freeze({
      open: (workspaceId: string) =>
        Object.freeze({
          workspaceId,
          inspect: (opts?: Omit<WorkspaceInspectOptions, "workspaceId">) =>
            this.workspaceInspect({ ...opts, workspaceId }),
          listResumeRecords: (
            opts?: Omit<ListWorkspaceResumeRecordsOptions, "workspaceId">,
          ) => this.listWorkspaceResumeRecords({ ...opts, workspaceId }),
          importProject: (opts: Omit<ProjectImportOptions, "workspaceId">) =>
            this.importProject({ ...opts, workspaceId }),
          backup: (opts?: Omit<WorkspaceBackupOptions, "workspaceId">) =>
            this.backupWorkspace({ ...opts, workspaceId }),
          inspectBackup: (
            backupId: string,
            opts?: Omit<WorkspaceInspectBackupOptions, "workspaceId">,
          ) => this.inspectWorkspaceBackup(backupId, { ...opts, workspaceId }),
          restore: (opts: Omit<WorkspaceRestoreOptions, "workspaceId">) =>
            this.restoreWorkspace({ ...opts, workspaceId }),
        }),
      listResumeRecords: (opts?: ListWorkspaceResumeRecordsOptions) =>
        this.listWorkspaceResumeRecords(opts),
      restore: (opts: WorkspaceRestoreOptions) => this.restoreWorkspace(opts),
    })

    this.artifacts = Object.freeze({
      list: (opts?: ListArtifactsOptions) => this.listArtifacts(opts),
      getRevision: (
        artifactId: string,
        revision: number,
        opts?: GetArtifactRevisionOptions,
      ) => this.getArtifactRevision(artifactId, revision, opts),
    })

    this.assets = Object.freeze({
      read: (assetId: string, opts?: ReadAssetOptions) =>
        this.readAsset(assetId, opts),
    })

    this.uploads = Object.freeze({
      createSession: (opts: CreateUploadSessionOptions) =>
        this.createUploadSession(opts),
      uploadFile: (uploadSessionId: string, opts: UploadSessionFileOptions) =>
        this.uploadSessionFile(uploadSessionId, opts),
      getSession: (uploadSessionId: string, opts?: GetUploadSessionOptions) =>
        this.getUploadSession(uploadSessionId, opts),
    })

    this.casePackages = Object.freeze({
      list: (opts?: CasePackageRequestOptions) => this.listCasePackages(opts),
      get: (
        caseId: string,
        version: string,
        opts?: CasePackageRequestOptions,
      ) => this.getCasePackage(caseId, version, opts),
      getPreview: (
        caseId: string,
        version: string,
        opts?: CasePackageRequestOptions,
      ) => this.getCasePackagePreview(caseId, version, opts),
      prepare: (
        caseId: string,
        version: string,
        opts?: CasePackagePrepareOptions,
      ) => this.prepareCasePackage(caseId, version, opts),
      pause: (
        caseId: string,
        version: string,
        opts?: CasePackageRequestOptions,
      ) => this.pauseCasePackage(caseId, version, opts),
      retry: (
        caseId: string,
        version: string,
        opts?: CasePackageRetryOptions,
      ) => this.retryCasePackage(caseId, version, opts),
      verify: (
        caseId: string,
        version: string,
        opts?: CasePackageRequestOptions,
      ) => this.verifyCasePackage(caseId, version, opts),
      instantiate: (
        caseId: string,
        version: string,
        request: CasePackageInstantiateInput,
        opts?: CasePackageRequestOptions,
      ) => this.instantiateCasePackage(caseId, version, request, opts),
    })

    this.ai = Object.freeze({
      listModels: (opts?: AiListModelsOptions) => this.aiListModels(opts),
      configureModels: (
        input: Partial<AiConfigureModelsInput>,
        opts?: AiConfigureModelsOptions,
      ) => this.aiConfigureModels(input, opts),
      prepareWeights: (
        input: Partial<AiPrepareWeightsInput> & { readonly modelId: string },
        opts?: AiPrepareWeightsOptions,
      ) => this.aiPrepareWeights(input, opts),
      runSegmentation: (
        input: AiRunSegmentationRequestInput,
        opts?: AiRunSegmentationOptions,
      ) => this.aiRunSegmentation(input, opts),
    })
  }

  private resolveRequiredWorkspaceId(
    explicitWorkspaceId: string | undefined,
    operationId: string,
  ): string {
    const workspaceId = explicitWorkspaceId ?? this.defaultWorkspaceId
    if (!workspaceId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          "workspaceId must be provided either in client options or call options.",
        httpStatus: 400,
        retryable: false,
        operationId,
      })
    }
    return workspaceId
  }

  private buildHeaders(
    additional?: Record<string, string | undefined>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      "X-MS-Protocol-Version": this.protocolVersion,
      ...this.extraHeaders,
    }
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`
    } else if (this.sessionToken) {
      headers["X-MS-Session"] = this.sessionToken
      if (this.origin) {
        headers["Origin"] = this.origin
      }
    }
    for (const [k, v] of Object.entries(additional ?? {})) {
      if (v !== undefined) {
        headers[k] = v
      }
    }
    return headers
  }

  private async throwForErrorResponse(
    res: Response,
    fallbackOperationId?: string,
  ): Promise<never> {
    let rawBody: unknown
    try {
      rawBody = await res.json()
    } catch {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: `HTTP ${res.status} error from Medical Spatial service.`,
        httpStatus: res.status,
        retryable: res.status >= 500,
        operationId: fallbackOperationId,
      })
    }

    const parsed = ApiErrorResponseSchema.safeParse(rawBody)
    if (parsed.success) {
      throw new MedicalSpatialApiError({
        code: parsed.data.error.code,
        message: parsed.data.error.message,
        httpStatus: res.status,
        retryable: parsed.data.error.retryable,
        details: parsed.data.error.details,
        suggestions: parsed.data.error.suggestions,
        operationId: parsed.data.operationId ?? fallbackOperationId,
      })
    }

    throw new MedicalSpatialApiError({
      code: "INTERNAL_ERROR",
      message: `Unexpected HTTP ${res.status} response from Medical Spatial service.`,
      httpStatus: res.status,
      retryable: res.status >= 500,
      operationId: fallbackOperationId,
    })
  }

  private async requestJson(
    path: string,
    init: {
      method: "GET" | "POST" | "PUT"
      body?: unknown
      headers?: Record<string, string | undefined>
      signal?: AbortSignal
      operationId?: string
    },
  ): Promise<{ status: number; json: unknown }> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: this.buildHeaders({
        Accept: "application/json",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      }),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: init.signal,
    })

    if (!res.ok) {
      await this.throwForErrorResponse(res, init.operationId)
    }

    const json = (await res.json()) as unknown
    return { status: res.status, json }
  }

  async registerViewSession(
    sessionId: string,
    options: ViewSessionRegisterOptions & {
      readonly workspaceId?: string
      readonly projectId: string
    },
  ): Promise<LiveViewSessionRecord> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "viewSession.register",
    )
    const { json } = await this.requestJson(
      `/v1/view-sessions/${encodeURIComponent(sessionId)}/register`,
      {
        method: "POST",
        body: {
          workspaceId,
          projectId: options.projectId,
          studyId: options.studyId,
          viewportIds: [...options.viewportIds],
          ...(options.activeViewportId !== undefined
            ? { activeViewportId: options.activeViewportId }
            : {}),
          ...(options.initialSnapshot !== undefined
            ? { initialSnapshot: options.initialSnapshot }
            : {}),
        },
        signal: options.signal,
        operationId: "viewSession.register",
      },
    )
    return ViewSessionResponseSchema.parse(json).data
  }

  async heartbeatViewSession(
    sessionId: string,
    options: ViewSessionHeartbeatOptions & {
      readonly workspaceId?: string
      readonly projectId: string
    },
  ): Promise<LiveViewSessionRecord> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "viewSession.heartbeat",
    )
    const { json } = await this.requestJson(
      `/v1/view-sessions/${encodeURIComponent(sessionId)}/heartbeat`,
      {
        method: "POST",
        body: {
          workspaceId,
          projectId: options.projectId,
          ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
          ...(options.activeViewportId !== undefined
            ? { activeViewportId: options.activeViewportId }
            : {}),
          ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
        },
        signal: options.signal,
        operationId: "viewSession.heartbeat",
      },
    )
    return ViewSessionResponseSchema.parse(json).data
  }

  async disconnectViewSession(
    sessionId: string,
    options: ViewSessionDisconnectOptions & {
      readonly workspaceId?: string
      readonly projectId: string
    },
  ): Promise<LiveViewSessionRecord> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "viewSession.disconnect",
    )
    const { json } = await this.requestJson(
      `/v1/view-sessions/${encodeURIComponent(sessionId)}/disconnect`,
      {
        method: "POST",
        body: {
          workspaceId,
          projectId: options.projectId,
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
        },
        signal: options.signal,
        operationId: "viewSession.disconnect",
      },
    )
    return ViewSessionResponseSchema.parse(json).data
  }

  async shareViewSession(
    sessionId: string,
    options: ViewSessionShareOptions & {
      readonly workspaceId?: string
      readonly projectId: string
    },
  ): Promise<{ session: LiveViewSessionRecord; grant: ViewShareGrant }> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "viewSession.share",
    )
    const { json } = await this.requestJson(
      `/v1/view-sessions/${encodeURIComponent(sessionId)}/share`,
      {
        method: "POST",
        body: {
          workspaceId,
          projectId: options.projectId,
          studyId: options.studyId,
          viewportId: options.viewportId,
          ...(options.authorizedViewportIds !== undefined
            ? { authorizedViewportIds: [...options.authorizedViewportIds] }
            : {}),
          mode: options.mode ?? "share_once",
          ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
          modelPixelAccessAuthorized: options.modelPixelAccessAuthorized ?? false,
          ...(options.allowedModelDestinations !== undefined
            ? { allowedModelDestinations: [...options.allowedModelDestinations] }
            : {}),
          snapshot: options.snapshot,
        },
        signal: options.signal,
        operationId: "viewSession.share",
      },
    )
    return ViewShareGrantResponseSchema.parse(json).data
  }

  async revokeViewSession(
    sessionId: string,
    options: ViewSessionRevokeOptions & {
      readonly workspaceId?: string
      readonly projectId: string
    },
  ): Promise<LiveViewSessionRecord> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "viewSession.revoke",
    )
    const { json } = await this.requestJson(
      `/v1/view-sessions/${encodeURIComponent(sessionId)}/revoke`,
      {
        method: "POST",
        body: {
          workspaceId,
          projectId: options.projectId,
          ...(options.grantId !== undefined ? { grantId: options.grantId } : {}),
          ...(options.viewportId !== undefined
            ? { viewportId: options.viewportId }
            : {}),
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
        },
        signal: options.signal,
        operationId: "viewSession.revoke",
      },
    )
    return ViewSessionResponseSchema.parse(json).data
  }

  async inspectViewSession(
    sessionId: string,
    options: {
      readonly workspaceId?: string
      readonly projectId: string
      readonly signal?: AbortSignal
    },
  ): Promise<LiveViewSessionRecord> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "viewSession.inspect",
    )
    const query = new URLSearchParams({
      workspaceId,
      projectId: options.projectId,
    })
    const { json } = await this.requestJson(
      `/v1/view-sessions/${encodeURIComponent(sessionId)}?${query.toString()}`,
      {
        method: "GET",
        signal: options.signal,
        operationId: "viewSession.inspect",
      },
    )
    return ViewSessionResponseSchema.parse(json).data
  }

  async health(options?: {
    verifyImports?: boolean
    signal?: AbortSignal
  }): Promise<HealthResponse> {
    const query = options?.verifyImports ? "?verifyImports=1" : ""
    const { json } = await this.requestJson(`/v1/health${query}`, {
      method: "GET",
      signal: options?.signal,
      operationId: "system.health",
    })
    return HealthResponseSchema.parse(json)
  }

  async workspaceInspect(
    options?: WorkspaceInspectOptions,
  ): Promise<WorkspaceInspectOutput> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "workspace.inspect",
    )
    const res = await this.executeOperation<WorkspaceInspectOutput>(
      "workspace.inspect",
      {
        ...(options?.includeJobs !== undefined
          ? { includeJobs: options.includeJobs }
          : {}),
        ...(options?.projectLimit !== undefined
          ? { projectLimit: options.projectLimit }
          : {}),
        ...(options?.projectCursor !== undefined
          ? { projectCursor: options.projectCursor }
          : {}),
      },
      {
        workspaceId,
        projectId: undefined,
        signal: options?.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "workspace.inspect")
    return WorkspaceInspectOutputSchema.parse(syncRes.data)
  }

  private async createProject(
    options: CreateProjectOptions,
  ): Promise<CreateProjectResult> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "project.create",
    )
    const res = await this.executeOperation<ProjectCreateOutput>(
      "project.create",
      {
        name: options.name,
        ...(options.projectId !== undefined
          ? { projectId: options.projectId }
          : {}),
      },
      {
        workspaceId,
        projectId: undefined,
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "project.create")
    const parsedData = ProjectCreateOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing operation receipt from project.create.",
        httpStatus: 200,
        retryable: false,
        operationId: "project.create",
      })
    }
    const parsedReceipt = OperationReceiptSchema.parse(syncRes.receipt)
    return {
      workspaceId: parsedData.workspaceId,
      projectId: parsedData.projectId,
      project: parsedData.project,
      receipt: parsedReceipt,
      replayed: Boolean(syncRes.replayed),
    }
  }

  async backupWorkspace(
    options: WorkspaceBackupOptions = {},
  ): Promise<WorkspaceBackupResult> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "workspace.backup",
    )
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-ws-backup-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

    const res = await this.fetchImpl(
      `${this.baseUrl}/v1/workspaces/${encodeURIComponent(workspaceId)}/backup`,
      {
        method: "POST",
        headers: this.buildHeaders({
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        }),
        body: JSON.stringify({
          ...(options.backupId ? { backupId: options.backupId } : {}),
          ...(options.maxOutputBytes !== undefined
            ? { maxOutputBytes: options.maxOutputBytes }
            : {}),
        }),
        signal: options.signal,
      },
    )
    if (!res.ok) {
      await this.throwForErrorResponse(res, "workspace.backup")
    }
    const parsedBody = SyncOperationResponseSchema.parse(await res.json())
    const parsedData = WorkspaceBackupOutputSchema.parse(parsedBody.data)
    if (!parsedBody.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing operation receipt from workspace.backup.",
        httpStatus: res.status,
        retryable: false,
        operationId: "workspace.backup",
      })
    }
    return {
      data: parsedData,
      receipt: OperationReceiptSchema.parse(parsedBody.receipt),
      replayed: Boolean(parsedBody.replayed),
    }
  }

  async inspectWorkspaceBackup(
    backupId: string,
    options: WorkspaceInspectBackupOptions = {},
  ): Promise<WorkspaceInspectBackupOutput> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "workspace.inspectBackup",
    )
    const res = await this.fetchImpl(
      `${this.baseUrl}/v1/workspaces/${encodeURIComponent(workspaceId)}/backups/${encodeURIComponent(backupId)}`,
      {
        method: "GET",
        headers: this.buildHeaders(),
        signal: options.signal,
      },
    )
    if (!res.ok) {
      await this.throwForErrorResponse(res, "workspace.inspectBackup")
    }
    const parsedBody = SyncOperationResponseSchema.parse(await res.json())
    return WorkspaceInspectBackupOutputSchema.parse(parsedBody.data)
  }

  async restoreWorkspace(
    options: WorkspaceRestoreOptions,
  ): Promise<WorkspaceRestoreOutput> {
    const resolvedWorkspaceId =
      options.workspaceId?.trim() || this.defaultWorkspaceId || undefined
    if (options.backupBytes !== undefined) {
      const qs = new URLSearchParams({
        targetWorkspaceDir: options.targetWorkspaceDir,
      })
      if (resolvedWorkspaceId) {
        qs.set("workspaceId", resolvedWorkspaceId)
      }
      if (options.sourceWorkspaceDir) {
        qs.set("sourceWorkspaceDir", options.sourceWorkspaceDir)
      }
      if (options.sourceQuiesced !== undefined) {
        qs.set("sourceQuiesced", String(options.sourceQuiesced))
      }
      if (options.maxRestoreBytes !== undefined) {
        qs.set("maxRestoreBytes", String(options.maxRestoreBytes))
      }
      if (options.maxRestoreEntries !== undefined) {
        qs.set("maxRestoreEntries", String(options.maxRestoreEntries))
      }

      const rawBytes = new Uint8Array(options.backupBytes)
      const res = await this.fetchImpl(
        `${this.baseUrl}/v1/workspaces/restore?${qs.toString()}`,
        {
          method: "POST",
          headers: this.buildHeaders({
            "Content-Type": WORKSPACE_BACKUP_MEDIA_TYPE,
          }),
          body: rawBytes,
          signal: options.signal,
        },
      )
      if (!res.ok) {
        await this.throwForErrorResponse(res, "workspace.restore")
      }
      const parsedBody = SyncOperationResponseSchema.parse(await res.json())
      return WorkspaceRestoreOutputSchema.parse(parsedBody.data)
    }

    const backupPath =
      options.backupPath?.trim() ||
      (options.source?.kind === "backupPath"
        ? options.source.backupPath.trim()
        : "")
    if (!backupPath) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          'Either "backupBytes" or "backupPath" is required for restoreWorkspace().',
        httpStatus: 400,
        retryable: false,
        operationId: "workspace.restore",
      })
    }

    const res = await this.fetchImpl(`${this.baseUrl}/v1/workspaces/restore`, {
      method: "POST",
      headers: this.buildHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        backupPath,
        targetWorkspaceDir: options.targetWorkspaceDir,
        ...(options.sourceWorkspaceDir
          ? { sourceWorkspaceDir: options.sourceWorkspaceDir }
          : {}),
        ...(options.sourceQuiesced !== undefined
          ? { sourceQuiesced: options.sourceQuiesced }
          : {}),
        ...(options.maxRestoreBytes !== undefined
          ? { maxRestoreBytes: options.maxRestoreBytes }
          : {}),
        ...(options.maxRestoreEntries !== undefined
          ? { maxRestoreEntries: options.maxRestoreEntries }
          : {}),
      }),
      signal: options.signal,
    })
    if (!res.ok) {
      await this.throwForErrorResponse(res, "workspace.restore")
    }
    const parsedBody = SyncOperationResponseSchema.parse(await res.json())
    return WorkspaceRestoreOutputSchema.parse(parsedBody.data)
  }

  async importProject(
    options: ProjectImportOptions,
  ): Promise<ProjectImportResult> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "project.import",
    )
    const idempotencyKey =
      options.idempotencyKey?.trim() ||
      `sdk-proj-import-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

    if (options.bundleBytes !== undefined) {
      const qs = new URLSearchParams({ workspaceId })
      if (options.projectId) qs.set("projectId", options.projectId)
      if (options.projectName) qs.set("projectName", options.projectName)
      if (options.duplicateStrategy) {
        qs.set("duplicateStrategy", options.duplicateStrategy)
      }
      if (options.maxImportBytes !== undefined) {
        qs.set("maxImportBytes", String(options.maxImportBytes))
      }
      if (options.maxImportEntries !== undefined) {
        qs.set("maxImportEntries", String(options.maxImportEntries))
      }

      const bodyPayload: BodyInit =
        options.bundleBytes instanceof Blob
          ? options.bundleBytes
          : new Uint8Array(options.bundleBytes)

      const res = await this.fetchImpl(
        `${this.baseUrl}/v1/projects/import?${qs.toString()}`,
        {
          method: "POST",
          headers: this.buildHeaders({
            "Content-Type": PROJECT_PACKAGE_MEDIA_TYPE,
            "Idempotency-Key": idempotencyKey,
          }),
          body: bodyPayload,
          signal: options.signal,
        },
      )
      if (!res.ok) {
        await this.throwForErrorResponse(res, "project.import")
      }
      const parsedBody = SyncOperationResponseSchema.parse(await res.json())
      const parsedData = ProjectImportOutputSchema.parse(parsedBody.data)
      if (!parsedBody.receipt) {
        throw new MedicalSpatialApiError({
          code: "INTERNAL_ERROR",
          message: "Missing operation receipt from project.import.",
          httpStatus: res.status,
          retryable: false,
          operationId: "project.import",
        })
      }
      return {
        data: parsedData,
        receipt: OperationReceiptSchema.parse(parsedBody.receipt),
        replayed: Boolean(parsedBody.replayed),
      }
    }

    if (!options.source) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          'Either "bundleBytes" or "source" is required for importProject().',
        httpStatus: 400,
        retryable: false,
        operationId: "project.import",
      })
    }

    const res = await this.executeOperation<ProjectImportOutput>(
      "project.import",
      {
        schemaVersion: 1,
        source: options.source,
        ...(options.projectId !== undefined
          ? { projectId: options.projectId }
          : {}),
        ...(options.projectName !== undefined
          ? { projectName: options.projectName }
          : {}),
        ...(options.duplicateStrategy !== undefined
          ? { duplicateStrategy: options.duplicateStrategy }
          : {}),
        ...(options.maxImportBytes !== undefined
          ? { maxImportBytes: options.maxImportBytes }
          : {}),
        ...(options.maxImportEntries !== undefined
          ? { maxImportEntries: options.maxImportEntries }
          : {}),
      },
      {
        workspaceId,
        projectId: undefined,
        idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "project.import")
    const parsedData = ProjectImportOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing operation receipt from project.import.",
        httpStatus: 200,
        retryable: false,
        operationId: "project.import",
      })
    }
    return {
      data: parsedData,
      receipt: OperationReceiptSchema.parse(syncRes.receipt),
      replayed: Boolean(syncRes.replayed),
    }
  }

  private async listProjects(
    options?: ListProjectsOptions,
  ): Promise<ProjectListOutput> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "project.list",
    )
    const res = await this.executeOperation<ProjectListOutput>(
      "project.list",
      {
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
      },
      {
        workspaceId,
        projectId: undefined,
        signal: options?.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "project.list")
    return ProjectListOutputSchema.parse(syncRes.data)
  }

  private openProject(
    projectId: string,
    options?: { workspaceId?: string },
  ): ProjectClient {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "project.open",
    )
    const trimmedProjectId = projectId.trim()
    if (!trimmedProjectId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: "projectId must be a non-empty string.",
        httpStatus: 400,
        retryable: false,
        operationId: "project.open",
      })
    }
    return new ProjectClient(this, workspaceId, trimmedProjectId)
  }

  private async listArtifacts(
    options?: ListArtifactsOptions,
  ): Promise<ArtifactListData> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "artifacts.list",
    )
    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const params = new URLSearchParams()
    params.set("workspaceId", workspaceId)
    if (projectId) params.set("projectId", projectId)
    if (options?.kind) params.set("kind", options.kind)
    if (options?.limit !== undefined) params.set("limit", String(options.limit))
    if (options?.cursor) params.set("cursor", options.cursor)

    const { json } = await this.requestJson(
      `/v1/artifacts?${params.toString()}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId: "artifacts.list",
      },
    )
    return ArtifactListResponseSchema.parse(json).data
  }

  private casePackageBasePath(caseId: string, version: string): string {
    return `/v1/case-packages/${encodeURIComponent(caseId)}/${encodeURIComponent(version)}`
  }

  private async listCasePackages(
    options?: CasePackageRequestOptions,
  ): Promise<CasePackageListData> {
    const { json } = await this.requestJson("/v1/case-packages", {
      method: "GET",
      signal: options?.signal,
      operationId: "casePackages.list",
    })
    return CasePackageListResponseSchema.parse(json).data
  }

  private async getCasePackage(
    caseId: string,
    version: string,
    options?: CasePackageRequestOptions,
  ): Promise<CasePackageDetail> {
    const { json } = await this.requestJson(
      this.casePackageBasePath(caseId, version),
      {
        method: "GET",
        signal: options?.signal,
        operationId: "casePackages.get",
      },
    )
    return CasePackageDetailResponseSchema.parse(json).data
  }

  private async getCasePackagePreview(
    caseId: string,
    version: string,
    options?: CasePackageRequestOptions,
  ): Promise<Uint8Array> {
    const res = await this.fetchImpl(
      `${this.baseUrl}${this.casePackageBasePath(caseId, version)}/preview`,
      {
        method: "GET",
        headers: this.buildHeaders({ Accept: "image/png" }),
        signal: options?.signal,
      },
    )
    if (!res.ok) {
      await this.throwForErrorResponse(res, "casePackages.preview")
    }
    return new Uint8Array(await res.arrayBuffer())
  }

  private async prepareCasePackage(
    caseId: string,
    version: string,
    options?: CasePackagePrepareOptions,
  ): Promise<CasePackageActionData> {
    const { json } = await this.requestJson(
      `${this.casePackageBasePath(caseId, version)}/prepare`,
      {
        method: "POST",
        body: options?.wait !== undefined ? { wait: options.wait } : {},
        signal: options?.signal,
        operationId: "casePackages.prepare",
      },
    )
    return CasePackageActionResponseSchema.parse(json).data
  }

  private async pauseCasePackage(
    caseId: string,
    version: string,
    options?: CasePackageRequestOptions,
  ): Promise<CasePackageActionData> {
    const { json } = await this.requestJson(
      `${this.casePackageBasePath(caseId, version)}/pause`,
      {
        method: "POST",
        signal: options?.signal,
        operationId: "casePackages.pause",
      },
    )
    return CasePackageActionResponseSchema.parse(json).data
  }

  private async retryCasePackage(
    caseId: string,
    version: string,
    options?: CasePackageRetryOptions,
  ): Promise<CasePackageActionData> {
    const body: Record<string, unknown> = {}
    if (options?.clean !== undefined) body.clean = options.clean
    if (options?.wait !== undefined) body.wait = options.wait
    const { json } = await this.requestJson(
      `${this.casePackageBasePath(caseId, version)}/retry`,
      {
        method: "POST",
        body,
        signal: options?.signal,
        operationId: "casePackages.retry",
      },
    )
    return CasePackageActionResponseSchema.parse(json).data
  }

  private async verifyCasePackage(
    caseId: string,
    version: string,
    options?: CasePackageRequestOptions,
  ): Promise<CasePackageActionData> {
    const { json } = await this.requestJson(
      `${this.casePackageBasePath(caseId, version)}/verify`,
      {
        method: "POST",
        signal: options?.signal,
        operationId: "casePackages.verify",
      },
    )
    return CasePackageActionResponseSchema.parse(json).data
  }

  private async instantiateCasePackage(
    caseId: string,
    version: string,
    request: CasePackageInstantiateInput,
    options?: CasePackageRequestOptions,
  ): Promise<CasePackageInstantiateData> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      request.workspaceId,
      "casePackages.instantiate",
    )
    const body: CasePackageInstantiateRequest = {
      workspaceId,
      creationRequestKey: request.creationRequestKey,
      ...(request.projectName !== undefined
        ? { projectName: request.projectName }
        : {}),
      ...(request.resumeProjectId !== undefined
        ? { resumeProjectId: request.resumeProjectId }
        : {}),
    }
    const { json } = await this.requestJson(
      `${this.casePackageBasePath(caseId, version)}/instantiate`,
      {
        method: "POST",
        body,
        signal: options?.signal,
        operationId: "casePackages.instantiate",
      },
    )
    return CasePackageInstantiateResponseSchema.parse(json).data
  }

  async listWorkspaceResumeRecords(
    options?: ListWorkspaceResumeRecordsOptions,
  ): Promise<WorkspaceResumeRecordListData> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "workspaces.listResumeRecords",
    )
    const params = new URLSearchParams()
    if (options?.projectId) params.set("projectId", options.projectId)
    if (options?.limit !== undefined) params.set("limit", String(options.limit))
    const qs = params.toString()
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/resume-records${qs ? `?${qs}` : ""}`
    const { json } = await this.requestJson(path, {
      method: "GET",
      signal: options?.signal,
      operationId: "workspaces.listResumeRecords",
    })
    return WorkspaceResumeRecordListResponseSchema.parse(json).data
  }

  async saveProjectResumeRecord(
    projectId: string,
    input: WorkspaceResumeRecordPutInput,
    options?: { readonly workspaceId?: string; readonly signal?: AbortSignal },
  ): Promise<WorkspaceResumeRecord> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "projects.saveResumeRecord",
    )
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/resume-record`
    const { json } = await this.requestJson(path, {
      method: "PUT",
      body: input,
      signal: options?.signal,
      operationId: "projects.saveResumeRecord",
    })
    return WorkspaceResumeRecordPutResponseSchema.parse(json).data
  }

  private async getArtifactRevision(
    artifactId: string,
    revision: number,
    options?: GetArtifactRevisionOptions,
  ): Promise<ArtifactRevisionDetailData> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "artifacts.getRevision",
    )
    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const params = new URLSearchParams()
    params.set("workspaceId", workspaceId)
    if (projectId) params.set("projectId", projectId)

    const { json } = await this.requestJson(
      `/v1/artifacts/${encodeURIComponent(artifactId)}/revisions/${encodeURIComponent(String(revision))}?${params.toString()}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId: "artifacts.getRevision",
      },
    )
    return ArtifactRevisionDetailResponseSchema.parse(json).data
  }

  private async readAsset(
    assetId: string,
    options?: ReadAssetOptions,
  ): Promise<ReadAssetResponse> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "asset.read",
    )
    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const params = new URLSearchParams()
    params.set("workspaceId", workspaceId)
    if (projectId) params.set("projectId", projectId)

    const headers = this.buildHeaders(
      options?.range !== undefined
        ? { Range: formatRangeHeader(options.range) }
        : undefined,
    )

    const res = await this.fetchImpl(
      `${this.baseUrl}/v1/assets/${encodeURIComponent(assetId)}?${params.toString()}`,
      {
        method: "GET",
        headers,
        signal: options?.signal,
      },
    )

    if (!res.ok) {
      await this.throwForErrorResponse(res, "asset.read")
    }

    const buffer = await res.arrayBuffer()
    const bytes = new Uint8Array(buffer)
    return {
      assetId,
      workspaceId,
      projectId: projectId ?? null,
      status: res.status,
      mediaType:
        res.headers.get("content-type") ?? "application/octet-stream",
      byteLength: bytes.byteLength,
      bytes,
      sha256: res.headers.get("x-ms-asset-sha256"),
      cacheStatus: res.headers.get("x-ms-cache"),
      contentRange: res.headers.get("content-range"),
      acceptRanges: res.headers.get("accept-ranges"),
    }
  }

  private async createUploadSession(
    options: CreateUploadSessionOptions,
  ): Promise<UploadSession> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "uploads.createSession",
    )
    const { json } = await this.requestJson("/v1/uploads", {
      method: "POST",
      body: {
        workspaceId,
        projectId: options.projectId,
        ...(options.ttlSeconds !== undefined
          ? { ttlSeconds: options.ttlSeconds }
          : {}),
      },
      signal: options.signal,
      operationId: "uploads.createSession",
    })
    return UploadSessionResponseSchema.parse(json).data
  }

  private async uploadSessionFile(
    uploadSessionId: string,
    options: UploadSessionFileOptions,
  ): Promise<UploadFileStageData> {
    const workspaceId = options.workspaceId ?? this.defaultWorkspaceId
    const projectId = options.projectId ?? this.defaultProjectId
    const params = new URLSearchParams()
    if (workspaceId) params.set("workspaceId", workspaceId)
    if (projectId) params.set("projectId", projectId)
    params.set("fileName", options.fileName)

    const isStream = isReadableStreamLike(options.data)
    const bodyInit: BodyInit =
      options.data instanceof Uint8Array
        ? new Uint8Array(options.data)
        : (options.data as BodyInit)

    const init: RequestInit & { duplex?: "half" } = {
      method: "POST",
      headers: this.buildHeaders({
        Accept: "application/json",
        "Content-Type": options.mediaType ?? "application/dicom",
        "X-MS-File-Name": options.fileName,
        ...(workspaceId ? { "X-MS-Workspace-Id": workspaceId } : {}),
        ...(projectId ? { "X-MS-Project-Id": projectId } : {}),
      }),
      body: bodyInit,
      signal: options.signal,
      ...(isStream ? { duplex: "half" as const } : {}),
    }

    const res = await this.fetchImpl(
      `${this.baseUrl}/v1/uploads/${encodeURIComponent(uploadSessionId)}/files?${params.toString()}`,
      init,
    )
    if (!res.ok) {
      await this.throwForErrorResponse(res, "uploads.stageFile")
    }
    const json = (await res.json()) as unknown
    const parsed: UploadFileResponse = UploadFileResponseSchema.parse(json)
    return parsed.data
  }

  private async getUploadSession(
    uploadSessionId: string,
    options?: GetUploadSessionOptions,
  ): Promise<UploadSession> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    const projectId = options?.projectId ?? this.defaultProjectId
    const params = new URLSearchParams()
    if (workspaceId) params.set("workspaceId", workspaceId)
    if (projectId) params.set("projectId", projectId)
    const qs = params.toString() ? `?${params.toString()}` : ""
    const { json } = await this.requestJson(
      `/v1/uploads/${encodeURIComponent(uploadSessionId)}${qs}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId: "uploads.getSession",
      },
    )
    return UploadSessionResponseSchema.parse(json).data
  }

  async listOperations(options: {
    view: "summary"
    authorizedOnly?: boolean
    workspaceId?: string
    ids?: readonly string[]
    signal?: AbortSignal
  }): Promise<OperationSummary[]>
  async listOperations(options?: {
    view?: "full"
    authorizedOnly?: boolean
    workspaceId?: string
    ids?: readonly string[]
    signal?: AbortSignal
  }): Promise<OperationDescriptor[]>
  async listOperations(options?: {
    view?: "full" | "summary"
    authorizedOnly?: boolean
    workspaceId?: string
    ids?: readonly string[]
    signal?: AbortSignal
  }): Promise<OperationDescriptor[] | OperationSummary[]> {
    const params = new URLSearchParams()
    if (options?.authorizedOnly) {
      params.set("authorized", "true")
      const wsId = options.workspaceId ?? this.defaultWorkspaceId
      if (wsId) {
        params.set("workspaceId", wsId)
      }
    }
    if (options?.view === "summary") {
      params.set("view", "summary")
    }
    if (options?.ids !== undefined) {
      params.set("ids", options.ids.join(","))
    }
    const qs = params.toString()
    const path = qs ? `/v1/operations?${qs}` : "/v1/operations"
    const { json } = await this.requestJson(path, {
      method: "GET",
      signal: options?.signal,
      operationId: "operations.list",
    })
    const envelope = json as { data?: { operations?: unknown[] } }
    const rawOps = envelope?.data?.operations
    if (!Array.isArray(rawOps)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Malformed operations list response from service.",
        httpStatus: 200,
        retryable: false,
        operationId: "operations.list",
      })
    }
    if (options?.view === "summary") {
      return rawOps.map((item) => OperationSummarySchema.parse(item))
    }
    return rawOps.map((item) => OperationDescriptorSchema.parse(item))
  }

  async listOperationsSummary(options?: {
    authorizedOnly?: boolean
    workspaceId?: string
    ids?: readonly string[]
    signal?: AbortSignal
  }): Promise<OperationSummary[]> {
    return this.listOperations({ ...options, view: "summary" })
  }

  async describeOperation(
    operationId: string,
    options?: { signal?: AbortSignal },
  ): Promise<OperationDescriptor> {
    const { json } = await this.requestJson(
      `/v1/operations/${encodeURIComponent(operationId)}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId,
      },
    )
    const envelope = json as { data?: unknown }
    return OperationDescriptorSchema.parse(envelope?.data)
  }

  async executeOperation<TData = unknown>(
    operationId: string,
    input: unknown,
    options?: ExecuteOperationOptions,
  ): Promise<SyncOperationResponse<TData> | AsyncOperationResponse> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    if (!workspaceId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          "workspaceId must be provided either in client options or executeOperation options.",
        httpStatus: 400,
        retryable: false,
        operationId,
      })
    }

    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const { status, json } = await this.requestJson(
      `/v1/operations/${encodeURIComponent(operationId)}`,
      {
        method: "POST",
        headers: options?.idempotencyKey
          ? { "Idempotency-Key": options.idempotencyKey }
          : undefined,
        body: {
          workspaceId,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(options?.idempotencyKey !== undefined
            ? { idempotencyKey: options.idempotencyKey }
            : {}),
          ...(options?.expectedLatestRevision !== undefined
            ? { expectedLatestRevision: options.expectedLatestRevision }
            : {}),
          input,
        },
        signal: options?.signal,
        operationId,
      },
    )

    if (status === 202) {
      return AsyncOperationResponseSchema.parse(json)
    }
    return SyncOperationResponseSchema.parse(json) as SyncOperationResponse<TData>
  }

  async getJob(
    jobId: string,
    options?: { workspaceId?: string; signal?: AbortSignal },
  ): Promise<JobRecord> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    const qs = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : ""
    const { json } = await this.requestJson(
      `/v1/jobs/${encodeURIComponent(jobId)}${qs}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId: "jobs.get",
      },
    )
    const envelope = json as { data?: unknown }
    return JobRecordSchema.parse(envelope?.data)
  }

  async waitForJob(
    jobId: string,
    options?: WaitForJobOptions,
  ): Promise<JobRecord> {
    const pollIntervalMs = options?.pollIntervalMs ?? 50
    const timeoutMs = options?.timeoutMs ?? 30_000
    const deadline = Date.now() + timeoutMs
    let lastProgressKey = ""

    while (true) {
      const job = await this.getJob(jobId, {
        workspaceId: options?.workspaceId,
        signal: options?.signal,
      })
      const progressKey = `${job.status}:${job.progress?.percent ?? -1}:${job.progress?.phase ?? ""}`
      if (progressKey !== lastProgressKey) {
        lastProgressKey = progressKey
        options?.onProgress?.(job)
      }
      if (isTerminalJobStatus(job.status)) {
        return job
      }
      if (Date.now() >= deadline) {
        throw new MedicalSpatialApiError({
          code: "WORKER_FAILED",
          message: `Timed out waiting for job "${jobId}" to finish (last status: ${job.status}).`,
          httpStatus: 504,
          retryable: true,
          details: { jobId, lastStatus: job.status },
          operationId: job.operationId,
        })
      }
      await sleep(pollIntervalMs, options?.signal)
    }
  }

  async cancelJob(
    jobId: string,
    options?: { workspaceId?: string; signal?: AbortSignal },
  ): Promise<JobRecord> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    const qs = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : ""
    const { json } = await this.requestJson(
      `/v1/jobs/${encodeURIComponent(jobId)}/cancel${qs}`,
      {
        method: "POST",
        body: workspaceId ? { workspaceId } : {},
        signal: options?.signal,
        operationId: "jobs.cancel",
      },
    )
    const envelope = json as { data?: unknown }
    return JobRecordSchema.parse(envelope?.data)
  }

  async readEventsSnapshot(
    options?: ReadEventsSnapshotOptions,
  ): Promise<EventsSnapshotResult> {
    const events: SseEventEnvelope[] = []
    const resyncs: SseResyncSnapshot[] = []
    let lastEventId: number | null = null

    for await (const item of this.subscribeEvents({
      workspaceId: options?.workspaceId,
      projectId: options?.projectId,
      runId: options?.runId,
      afterSeq: options?.afterSeq,
      lastEventId: options?.lastEventId,
      maxEvents: options?.maxEvents,
      follow: false,
      reconnect: false,
      signal: options?.signal,
    })) {
      lastEventId = item.id
      if (item.kind === "event") {
        events.push(item.event)
      } else {
        resyncs.push(item.snapshot)
      }
    }

    return { events, resyncs, lastEventId }
  }

  async *subscribeEvents(
    options?: SubscribeEventsOptions,
  ): AsyncGenerator<SseStreamItem, void, unknown> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    if (!workspaceId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          "workspaceId must be provided either in client options or subscribeEvents options.",
        httpStatus: 400,
        retryable: false,
        operationId: "events.stream",
      })
    }

    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const follow = options?.follow ?? true
    const reconnect = options?.reconnect ?? false
    const reconnectDelayMs = options?.reconnectDelayMs ?? 150
    const maxReconnectAttempts = options?.maxReconnectAttempts ?? 5

    let cursorLastEventId: number | undefined = options?.lastEventId
    let initialAfterSeq: number | undefined = options?.afterSeq
    let yieldedCount = 0
    let reconnectAttempt = 0

    while (true) {
      if (options?.signal?.aborted) {
        return
      }
      if (
        options?.maxEvents !== undefined &&
        yieldedCount >= options.maxEvents
      ) {
        return
      }

      const params = new URLSearchParams()
      params.set("workspaceId", workspaceId)
      if (projectId) params.set("projectId", projectId)
      if (options?.runId) params.set("runId", options.runId)
      if (!follow) params.set("follow", "0")
      if (options?.maxEvents !== undefined) {
        const remaining = options.maxEvents - yieldedCount
        params.set("maxEvents", String(Math.max(1, remaining)))
      }
      if (cursorLastEventId === undefined && initialAfterSeq !== undefined) {
        params.set("afterSeq", String(initialAfterSeq))
      }

      const headers = this.buildHeaders({
        Accept: "text/event-stream",
        ...(cursorLastEventId !== undefined
          ? { "Last-Event-ID": String(cursorLastEventId) }
          : {}),
      })

      let res: Response
      try {
        res = await this.fetchImpl(
          `${this.baseUrl}/v1/events?${params.toString()}`,
          {
            method: "GET",
            headers,
            signal: options?.signal,
          },
        )
      } catch (err) {
        if (options?.signal?.aborted) return
        if (reconnect && reconnectAttempt < maxReconnectAttempts) {
          reconnectAttempt += 1
          await sleep(reconnectDelayMs, options?.signal)
          continue
        }
        throw err
      }

      if (!res.ok) {
        await this.throwForErrorResponse(res, "events.stream")
      }
      if (!res.body) {
        return
      }

      reconnectAttempt = 0
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })

          let boundaryMatch = /\r?\n\r?\n/.exec(buffer)
          while (boundaryMatch) {
            const rawBlock = buffer.slice(0, boundaryMatch.index)
            buffer = buffer.slice(
              boundaryMatch.index + boundaryMatch[0].length,
            )
            const frame = parseSseFrame(rawBlock)
            if (frame) {
              const parsedJson = JSON.parse(frame.data) as unknown
              if (frame.event === "resync") {
                const snapshot = SseResyncSnapshotSchema.parse(parsedJson)
                const frameId =
                  frame.id !== undefined ? Number(frame.id) : snapshot.latestSeq
                cursorLastEventId = frameId
                initialAfterSeq = undefined
                options?.onResync?.(snapshot)
                yieldedCount += 1
                yield { kind: "resync", id: frameId, snapshot }
              } else {
                const event = SseEventEnvelopeSchema.parse(parsedJson)
                const frameId =
                  frame.id !== undefined ? Number(frame.id) : event.sequence
                cursorLastEventId = frameId
                initialAfterSeq = undefined
                options?.onEvent?.(event)
                yieldedCount += 1
                yield { kind: "event", id: frameId, event }
              }

              if (
                options?.maxEvents !== undefined &&
                yieldedCount >= options.maxEvents
              ) {
                await reader.cancel().catch(() => {})
                return
              }
            }
            boundaryMatch = /\r?\n\r?\n/.exec(buffer)
          }
        }
      } catch (err) {
        if (options?.signal?.aborted) return
        if (!reconnect || reconnectAttempt >= maxReconnectAttempts) {
          throw err
        }
      } finally {
        reader.releaseLock()
      }

      if (!follow || !reconnect) {
        return
      }
      if (
        options?.maxEvents !== undefined &&
        yieldedCount >= options.maxEvents
      ) {
        return
      }
      reconnectAttempt += 1
      if (reconnectAttempt > maxReconnectAttempts) {
        return
      }
      await sleep(reconnectDelayMs, options?.signal)
    }
  }

  async aiListModels(
    options?: AiListModelsOptions,
  ): Promise<AiListModelsOutput> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      AI_LIST_MODELS_OP_ID,
    )
    const payload: Partial<AiListModelsInput> = {
      ...(options?.configKey ? { configKey: options.configKey } : {}),
      ...(options?.includeDisabled !== undefined
        ? { includeDisabled: options.includeDisabled }
        : {}),
    }
    const res = await this.executeOperation(AI_LIST_MODELS_OP_ID, payload, {
      workspaceId,
      signal: options?.signal,
    })
    const sync = assertSyncOperationResponse(res, AI_LIST_MODELS_OP_ID)
    return AiListModelsOutputSchema.parse(sync.data)
  }

  async aiConfigureModels(
    input: Partial<AiConfigureModelsInput>,
    options?: AiConfigureModelsOptions,
  ): Promise<AiConfigureModelsResult> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      AI_CONFIGURE_MODELS_OP_ID,
    )
    const idempotencyKey =
      options?.idempotencyKey?.trim() ||
      `sdk-ai-cfg-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const res = await this.executeOperation(AI_CONFIGURE_MODELS_OP_ID, input, {
      workspaceId,
      idempotencyKey,
      signal: options?.signal,
    })
    const sync = assertSyncOperationResponse(res, AI_CONFIGURE_MODELS_OP_ID)
    const data = AiConfigureModelsOutputSchema.parse(sync.data)
    return {
      ...data,
      receipt: sync.receipt ?? null,
      replayed: Boolean(sync.replayed),
    }
  }

  async aiPrepareWeights(
    input: Partial<AiPrepareWeightsInput> & { readonly modelId: string },
    options?: AiPrepareWeightsOptions,
  ): Promise<AiPrepareWeightsJobHandle> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      AI_PREPARE_WEIGHTS_OP_ID,
    )
    const idempotencyKey =
      options?.idempotencyKey?.trim() ||
      `sdk-ai-weights-${input.modelId}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const res = await this.executeOperation(AI_PREPARE_WEIGHTS_OP_ID, input, {
      workspaceId,
      idempotencyKey,
      signal: options?.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected async job response from ai.prepareWeights.",
        httpStatus: 200,
        retryable: false,
        operationId: AI_PREPARE_WEIGHTS_OP_ID,
      })
    }
    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts) =>
        this.getJob(jobId, { workspaceId, signal: opts?.signal }),
      cancel: (opts) =>
        this.cancelJob(jobId, { workspaceId, signal: opts?.signal }),
      waitForResult: async (waitOpts) => {
        const finalJob = await this.waitForJob(jobId, {
          workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs,
          timeoutMs: waitOpts?.timeoutMs,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (finalJob.status !== "succeeded" || !finalJob.result) {
          throw new MedicalSpatialApiError({
            code: (finalJob.error?.code as ErrorCode) ?? "WORKER_FAILED",
            message:
              finalJob.error?.message ??
              `ai.prepareWeights job "${jobId}" ended with status "${finalJob.status}".`,
            httpStatus: finalJob.status === "cancelled" ? 409 : 502,
            retryable: Boolean(finalJob.error?.retryable),
            details: finalJob.error?.details,
            suggestions: finalJob.error?.suggestions,
            operationId: AI_PREPARE_WEIGHTS_OP_ID,
          })
        }
        return {
          jobId,
          status: finalJob.status,
          replayed,
          job: finalJob,
          receipt: finalJob.receipt,
          output: AiPrepareWeightsOutputSchema.parse(finalJob.result),
        }
      },
    }
  }

  async aiRunSegmentation(
    input: AiRunSegmentationRequestInput,
    options?: AiRunSegmentationOptions,
  ): Promise<AiRunSegmentationJobHandle> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      AI_RUN_SEGMENTATION_OP_ID,
    )
    const projectId = options?.projectId ?? this.defaultProjectId
    if (!projectId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: "projectId is required for ai.runSegmentation.",
        httpStatus: 400,
        retryable: false,
        operationId: AI_RUN_SEGMENTATION_OP_ID,
      })
    }
    const idempotencyKey =
      options?.idempotencyKey?.trim() ||
      `sdk-ai-seg-${input.modelId}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const res = await this.executeOperation(AI_RUN_SEGMENTATION_OP_ID, input, {
      workspaceId,
      projectId,
      idempotencyKey,
      signal: options?.signal,
    })
    if (!isAsyncOperationResponse(res)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Expected async job response from ai.runSegmentation.",
        httpStatus: 200,
        retryable: false,
        operationId: AI_RUN_SEGMENTATION_OP_ID,
      })
    }
    const jobId = res.jobId
    const replayed = Boolean(res.replayed)
    return {
      jobId,
      status: res.status,
      replayed,
      getJob: (opts) =>
        this.getJob(jobId, { workspaceId, signal: opts?.signal }),
      cancel: (opts) =>
        this.cancelJob(jobId, { workspaceId, signal: opts?.signal }),
      waitForResult: async (waitOpts) => {
        const finalJob = await this.waitForJob(jobId, {
          workspaceId,
          pollIntervalMs: waitOpts?.pollIntervalMs,
          timeoutMs: waitOpts?.timeoutMs,
          onProgress: waitOpts?.onProgress,
          signal: waitOpts?.signal,
        })
        if (finalJob.status !== "succeeded" || !finalJob.result) {
          throw new MedicalSpatialApiError({
            code: (finalJob.error?.code as ErrorCode) ?? "WORKER_FAILED",
            message:
              finalJob.error?.message ??
              `ai.runSegmentation job "${jobId}" ended with status "${finalJob.status}".`,
            httpStatus:
              finalJob.error?.code === "LIMIT_EXCEEDED"
                ? 422
                : finalJob.status === "cancelled"
                  ? 409
                  : 502,
            retryable: Boolean(finalJob.error?.retryable),
            details: finalJob.error?.details,
            suggestions: finalJob.error?.suggestions,
            operationId: AI_RUN_SEGMENTATION_OP_ID,
          })
        }
        return {
          jobId,
          status: finalJob.status,
          replayed,
          job: finalJob,
          receipt: finalJob.receipt,
          output: AiRunSegmentationOutputSchema.parse(finalJob.result),
        }
      },
    }
  }

  async readRunEventsSnapshot(
    runId: string,
    options?: ReadRunEventsSnapshotOptions,
  ): Promise<RunEventsSnapshotResult> {
    const events: RunSseEventEnvelope[] = []
    const resyncs: RunSseResyncSnapshot[] = []
    let lastEventId: number | null = null

    for await (const item of this.subscribeRunEvents(runId, {
      workspaceId: options?.workspaceId,
      projectId: options?.projectId,
      afterSeq: options?.afterSeq,
      lastEventId: options?.lastEventId,
      maxEvents: options?.maxEvents,
      retentionLimit: options?.retentionLimit,
      follow: false,
      reconnect: false,
      signal: options?.signal,
    })) {
      lastEventId = item.id
      if (item.kind === "event") {
        events.push(item.event)
      } else {
        resyncs.push(item.snapshot)
      }
    }

    return { events, resyncs, lastEventId }
  }

  async *subscribeRunEvents(
    runId: string,
    options?: SubscribeRunEventsOptions,
  ): AsyncGenerator<RunSseStreamItem, void, unknown> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    if (!workspaceId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          "workspaceId must be provided either in client options or subscribeRunEvents options.",
        httpStatus: 400,
        retryable: false,
        operationId: "runs.events.stream",
      })
    }

    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const follow = options?.follow ?? true
    const reconnect = options?.reconnect ?? false
    const reconnectDelayMs = options?.reconnectDelayMs ?? 150
    const maxReconnectAttempts = options?.maxReconnectAttempts ?? 5

    let cursorLastEventId: number | undefined = options?.lastEventId
    let initialAfterSeq: number | undefined = options?.afterSeq
    let lastDeliveredSeq = 0
    let yieldedCount = 0
    let reconnectAttempt = 0

    while (true) {
      if (options?.signal?.aborted) {
        return
      }
      if (
        options?.maxEvents !== undefined &&
        yieldedCount >= options.maxEvents
      ) {
        return
      }

      const params = new URLSearchParams()
      params.set("workspaceId", workspaceId)
      if (projectId) params.set("projectId", projectId)
      if (!follow) params.set("follow", "0")
      if (options?.retentionLimit !== undefined) {
        params.set("retentionLimit", String(options.retentionLimit))
      }
      if (options?.maxEvents !== undefined) {
        const remaining = options.maxEvents - yieldedCount
        params.set("maxEvents", String(Math.max(1, remaining)))
      }
      if (cursorLastEventId === undefined && initialAfterSeq !== undefined) {
        params.set("afterSeq", String(initialAfterSeq))
      }

      const headers = this.buildHeaders({
        Accept: "text/event-stream",
        ...(cursorLastEventId !== undefined
          ? { "Last-Event-ID": String(cursorLastEventId) }
          : {}),
      })

      let res: Response
      try {
        res = await this.fetchImpl(
          `${this.baseUrl}/v1/runs/${encodeURIComponent(runId)}/events?${params.toString()}`,
          {
            method: "GET",
            headers,
            signal: options?.signal,
          },
        )
      } catch (err) {
        if (options?.signal?.aborted) return
        if (reconnect && reconnectAttempt < maxReconnectAttempts) {
          reconnectAttempt += 1
          await sleep(reconnectDelayMs, options?.signal)
          continue
        }
        throw err
      }

      if (!res.ok) {
        await this.throwForErrorResponse(res, "runs.events.stream")
      }
      if (!res.body) {
        return
      }

      reconnectAttempt = 0
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })

          let boundaryMatch = /\r?\n\r?\n/.exec(buffer)
          while (boundaryMatch) {
            const rawBlock = buffer.slice(0, boundaryMatch.index)
            buffer = buffer.slice(
              boundaryMatch.index + boundaryMatch[0].length,
            )
            const frame = parseSseFrame(rawBlock)
            if (frame) {
              const parsedJson = JSON.parse(frame.data) as Record<
                string,
                unknown
              >
              if (frame.event === "error") {
                const rawCode =
                  typeof parsedJson.code === "string"
                    ? parsedJson.code
                    : "UNAUTHORIZED"
                const parsedCode = ErrorCodeSchema.safeParse(rawCode)
                const code = parsedCode.success
                  ? parsedCode.data
                  : "UNAUTHORIZED"
                const message =
                  typeof parsedJson.message === "string"
                    ? parsedJson.message
                    : "Run SSE stream terminated by server authorization error."
                await reader.cancel().catch(() => {})
                throw new MedicalSpatialApiError({
                  code,
                  message,
                  httpStatus: code === "UNAUTHORIZED" ? 401 : 403,
                  retryable: false,
                  operationId: "runs.events.stream",
                })
              }
              if (frame.event === "resync_required") {
                const snapshot = RunSseResyncSnapshotSchema.parse(parsedJson)
                const frameId =
                  frame.id !== undefined
                    ? Number(frame.id)
                    : snapshot.latestSeq
                cursorLastEventId = frameId
                lastDeliveredSeq = Math.max(lastDeliveredSeq, snapshot.latestSeq)
                initialAfterSeq = undefined
                options?.onResync?.(snapshot)
                yieldedCount += 1
                yield { kind: "resync_required", id: frameId, snapshot }
              } else {
                const event = RunSseEventEnvelopeSchema.parse(parsedJson)
                const frameId =
                  frame.id !== undefined ? Number(frame.id) : event.seq
                if (event.seq <= lastDeliveredSeq) {
                  // Strictly deduplicate across reconnects
                  boundaryMatch = /\r?\n\r?\n/.exec(buffer)
                  continue
                }
                cursorLastEventId = frameId
                lastDeliveredSeq = event.seq
                initialAfterSeq = undefined
                options?.onEvent?.(event)
                yieldedCount += 1
                yield { kind: "event", id: frameId, event }
              }

              if (
                options?.maxEvents !== undefined &&
                yieldedCount >= options.maxEvents
              ) {
                await reader.cancel().catch(() => {})
                return
              }
            }
            boundaryMatch = /\r?\n\r?\n/.exec(buffer)
          }
        }
      } catch (err) {
        if (err instanceof MedicalSpatialApiError) {
          throw err
        }
        if (options?.signal?.aborted) return
        if (!reconnect || reconnectAttempt >= maxReconnectAttempts) {
          throw err
        }
      } finally {
        reader.releaseLock()
      }

      if (!follow || !reconnect) {
        return
      }
      if (
        options?.maxEvents !== undefined &&
        yieldedCount >= options.maxEvents
      ) {
        return
      }
      reconnectAttempt += 1
      if (reconnectAttempt > maxReconnectAttempts) {
        return
      }
      await sleep(reconnectDelayMs, options?.signal)
    }
  }
}

export function isAsyncOperationResponse(
  response: SyncOperationResponse | AsyncOperationResponse,
): response is AsyncOperationResponse {
  return (
    typeof (response as { jobId?: unknown }).jobId === "string" &&
    typeof (response as { status?: unknown }).status === "string"
  )
}

export function createClient(
  options: MedicalSpatialClientOptions,
): MedicalSpatialClient {
  return new MedicalSpatialClient(options)
}

export interface ExecRequestAuthorizationOptions {
  readonly authorizationId?: string
  readonly runId: string
  readonly commentGrantId?: string
  readonly purpose: string
  readonly expectedOutputs: ExecExpectedOutputs
  readonly codeSource: string
  readonly environmentLock: ExecEnvironmentLock
  readonly inputScope: ExecInputScopeInput
  readonly resourceBudget?: Partial<ExecResourceBudget>
  readonly ttlMs?: number
  readonly saveDraftOnly?: boolean
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface ExecRequestAuthorizationResult
  extends ExecRequestAuthorizationOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ExecDecideAuthorizationOptions {
  readonly authorizationId: string
  readonly decision: ExecDecision
  readonly reason?: string
  readonly expectedBindingDigestSha256?: string
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface ExecDecideAuthorizationResult
  extends ExecDecideAuthorizationOutput {
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ExecListAuthorizationsOptions {
  readonly runId?: string
  readonly status?: ExecAuthorizationStatus
  readonly requestedBy?: string
  readonly limit?: number
  readonly cursor?: string
  readonly signal?: AbortSignal
}

export interface ExecRunOptions {
  readonly authorizationId: string
  readonly expectedBindingDigestSha256?: string
  readonly codeSource?: string
  readonly codeSha256?: string
  readonly environmentLock?: ExecEnvironmentLock
  readonly lockfileSha256?: string
  readonly inputScope?: ExecInputScopeInput
  readonly resourceBudget?: Partial<ExecResourceBudget>
  readonly writeIntent?: ExecWriteIntent
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface ExecRunResult extends ExecRunOutput {
  readonly operationReceipt?: OperationReceipt
  readonly replayed: boolean
}

export interface ExecCancelOptions {
  readonly authorizationId: string
  readonly reason?: string
  readonly signal?: AbortSignal
}

export interface AiListModelsOptions {
  readonly workspaceId?: string
  readonly configKey?: string
  readonly includeDisabled?: boolean
  readonly signal?: AbortSignal
}

export interface AiConfigureModelsOptions {
  readonly workspaceId?: string
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface AiConfigureModelsResult extends AiConfigureModelsOutput {
  readonly receipt: OperationReceipt | null
  readonly replayed: boolean
}

export interface AiPrepareWeightsOptions {
  readonly workspaceId?: string
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface AiPrepareWeightsResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: AiPrepareWeightsOutput
}

export interface AiPrepareWeightsJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: ExportWaitOptions,
  ) => Promise<AiPrepareWeightsResult>
}

export type AiRunSegmentationRequestInput = Omit<
  AiRunSegmentationInput,
  "fallbackToCpu" | "resultMode" | "configKey"
> & {
  readonly fallbackToCpu?: boolean
  readonly resultMode?: AiSegmentationResultMode
  readonly configKey?: string
}

export interface AiRunSegmentationOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface AiRunSegmentationResult {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly job: JobRecord
  readonly receipt: OperationReceipt | null
  readonly output: AiRunSegmentationOutput
}

export interface AiRunSegmentationJobHandle {
  readonly jobId: string
  readonly status: JobRecord["status"]
  readonly replayed: boolean
  readonly getJob: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly cancel: (options?: { signal?: AbortSignal }) => Promise<JobRecord>
  readonly waitForResult: (
    options?: ExportWaitOptions,
  ) => Promise<AiRunSegmentationResult>
}

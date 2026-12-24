#!/usr/bin/env node
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
  type AlgorithmMaskFormat,
  AlgorithmMaskFormatSchema,
  type AlgorithmResultType,
  AlgorithmResultTypeSchema,
  type AnnotationPlane,
  AnnotationPlaneSchema,
  ArtifactKindSchema,
  type BooleanOperationKind,
  type BooleanOutputMode,
  BooleanOutputModeSchema,
  type CommentDeliveryStatus,
  CommentDeliveryStatusSchema,
  type CommentDispatchIntent,
  CommentDispatchIntentSchema,
  type CommentEditRoiInput,
  CommentEditRoiInputSchema,
  type CommentEvidenceRef,
  CommentEvidenceRefSchema,
  type CommentIntent,
  CommentIntentSchema,
  type CommentObservationRef,
  CommentObservationRefSchema,
  type CommentStatus,
  CommentStatusSchema,
  type ConnectivityRule,
  ConnectivityRuleSchema,
  type SpatialAnchorInput,
  SpatialAnchorInputSchema,
  type ContourAction,
  ContourActionSchema,
  DistanceDefinitionSchema,
  type DistancePointOperand,
  type DraftStatus,
  DraftStatusSchema,
  type ErrorCode,
  type ExecAuthorizationStatus,
  ExecAuthorizationStatusSchema,
  type ExecDecision,
  ExecDecisionSchema,
  ExecEnvironmentLockSchema,
  ExecExpectedOutputsSchema,
  ExecInputScopeInputSchema,
  ExecResourceBudgetSchema,
  type ExecWriteIntent,
  ExecWriteIntentSchema,
  type JobRecord,
  LocalCoordinateSystemSchema,
  LoopbackHostSchema,
  type NiftiExportCompression,
  NiftiExportCompressionSchema,
  type NiftiExportVersion,
  NiftiExportVersionSchema,
  type NiftiImportSource,
  type NiftiMaskSegmentInput,
  type ObservationBundleItemInput,
  type ObservationBundleMode,
  type ObservationPlane,
  type ObservationRotateDeg,
  type VerificationPillarName,
  type OperationDescriptor,
  type PartitionPolicy,
  type PatchEncoding,
  PatchEncodingSchema,
  type ResearchRunCompleteStatus,
  ResearchRunCompleteStatusSchema,
  type ResearchRunInputRevisionInput,
  ResearchRunInputRevisionInputSchema,
  type ResearchRunObservationRef,
  ResearchRunObservationRefSchema,
  type ResearchRunStatus,
  ResearchRunStatusSchema,
  type ResearchRunStepStatus,
  ResearchRunStepStatusSchema,
  type ReviewMode,
  ReviewModeSchema,
  type ReviewStatus,
  ReviewStatusSchema,
  SCHEMA_VERSION,
  type StrokeOperation,
  StrokeOperationSchema,
  SurfaceDistanceApproximationModeSchema,
  type Vec3,
  type ProjectBundleVerifyReport,
  type ProjectImportDuplicateStrategy,
  ProjectImportDuplicateStrategySchema,
  type StreamingSha256Hasher,
  type WorkspaceBackupVerifyReport,
  sanitizePublicMessage,
  verifyProjectBundleStream,
  verifyWorkspaceBackupStream,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  createClient,
  isAsyncOperationResponse,
} from "@medical-spatial/sdk"
import {
  MCP_EXCLUDED_OPERATIONS,
  createMedicalMcpHandler,
  runMedicalMcpStdioServer,
} from "./mcp-server.js"
import {
  handleModuleListCommand,
  handleModuleRunCommand,
  handleModuleRunsCommand,
} from "./module-command.js"

export {
  MCP_EXCLUDED_OPERATIONS,
  createMedicalMcpHandler,
  runMedicalMcpStdioServer,
}

export interface MedicalCliIo {
  stdout: (chunk: string) => void
  stderr: (chunk: string) => void
  stdin?: NodeJS.ReadableStream
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  fetch?: typeof globalThis.fetch
  spawn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ReturnType<typeof nodeSpawn>
}

const USAGE_TEXT = `Usage: medical <command> [options]

Commands:
  serve                                 Start or attach to a local loopback Core service (add --web to mount Studio)
  health                                Check Core service, SQLite, and Python worker health
  workspace inspect                     Inspect workspace metadata, authorized projects, active jobs, and operations
  workspace backup                      Create a point-in-time consistent .msbackup.tar workspace backup (admin only)
  workspace inspect-backup <backupId>   Inspect a committed workspace backup manifest and downloadable AssetRefs
  workspace verify-backup <backupPath>  Verify a .msbackup.tar backup 100% offline (zero server required)
  workspace restore <backupPath>        Restore a verified .msbackup.tar backup into a strictly empty --target directory
  project create                        Create a project (workspace-scoped idempotent)
  project list                          List authorized projects in the workspace
  project use <projectId>               Select active project in caller-local CLI context file
  project inspect                       Inspect project metadata, entry scene, artifact catalog, and available operations
  project export [projectId]            Export a self-contained portable .msproj.tar bundle
  project import <bundlePath>           Offline-verify and import a .msproj.tar bundle into a fresh local project
  ai list-models                        List specialized AI models, composite weight checks, GPU/VRAM & config
  ai configure                          Update workspace AI model defaults, presets, and GPU concurrency limit
  ai prepare-weights --model <id>       Prepare and SHA-256 verify required dataset weights (async Core job)
  ai run --volume <v@r> --model <id>    Run Core-governed AI segmentation job (multi-segment & empty-safe)
  module list                           List registered on-demand specialty study modules (offline)
  module run <moduleId>                 Run a specialty study module (e.g. liver.remnant-ab) via public SDK
  module runs                           List persisted study module runs in the active project
  project provenance [projectId]        Inspect durable import provenance lineage and local vs source approval status
  project verify-bundle <bundlePath>    Verify a .msproj.tar bundle 100% offline (zero server required)
  study import                          Import a single-frame CT DICOM directory via study.import
  segmentation import                   Import a multi-frame DICOM SEG (BINARY, LABELMAP, or FRACTIONAL with --fractional-threshold)
  seg import                            Alias for 'segmentation import'
  segmentation inspect                  Inspect a pinned segmentation revision (segments, overlaps, approvedHead)
  segmentation read-mask                Read a local bitmap slice or ROI from a segment's D05 checkpoint
  segmentation union                    Compute binary set union (left U right) on two same-grid segments
  segmentation intersect                Compute binary set intersection (left n right) on two same-grid segments
  segmentation subtract                 Compute ordered binary set difference (left \\ right) on two same-grid segments
  segmentation components               Label 3D connected components (6-face/18-edge/26-corner) & optionally create draft
  segmentation morphology               Apply physical-mm SDF morphology (dilate/erode/open/close/fillHoles) with ROI clipping
  segmentation filter-islands           Filter 3D connected components (keep-largest/keep-top-k/min-volume-mm3)
  segmentation interpolate              Interpolate sparse key slices via centroid-aligned 2D SDF preserving drawn key slices
  segmentation region-grow              Bounded 3D region growing with mandatory --max-radius-mm & --max-growth-voxels leak fuse
  draft create                          Open an independent draft from a pinned segmentation revision
  draft inspect                         Inspect a draft's base, head, approvedHead, edits, added/removed voxels & receipts
  draft list                            List drafts in a project (optionally filtered by artifact or status)
  draft stroke                          Apply a physical-mm paint/erase stroke inside an open draft
  draft undo                            Auditably undo the top edit step in an open draft into a new child revision
  draft redo                            Branch-safe redo of the last undone step in an open draft
  draft checkpoint                      Compact a draft's XOR patch chain into a verified D05 checkpoint
  draft contour                         Apply a closed vector contour (fill/erase/scissors) with overlap or mutex policy
  draft apply-patch                     Apply a local binary XOR patch (or invert a prior patch revision) with pre-value check
  draft semantics                       Update segment label, description, partitionGroup, or display metadata preserving grid
  draft submit-review                   Freeze an open draft head into an immutable pending ReviewRequest
  review validate                       Run independent spatial/asset/mask/job validation on a pinned candidate revision
  review inspect                        Inspect an immutable ReviewRequest, its validation report, and per-object/per-slice diffs
  review list                           List review requests in a project (filterable by status, artifact, or draft)
  review approve                        Atomically approve a pending ReviewRequest (human-only, CAS on approvedHead)
  review reject                         Reject a pending ReviewRequest with mandatory reason (leaves approvedHead unchanged)
  review adopt-to-draft                 Open a new draft from current approvedHead recording adoptedFromReviewId provenance
  review approved-head                  Query live approvedHead, project review policy, and historical approval audit trail
  review set-policy                     Configure project review policy ('multi-reviewer' or 'solo-research', human admin only)
  comment create                        Create a spatial comment ('note', zero dispatch/model/mask side effects)
  comment send                          Explicitly dispatch a spatial comment with intent 'ask' or 'edit' (bounded ROI + segments)
  comment inspect                       Inspect a spatial comment, grants, replies, side effects, and live baseline staleness
  comment list                          List spatial comments in a project (filterable by volume, target, segment, intent, status)
  comment relocate                      Re-locate a spatial comment on its pinned volume and optionally project onto a view
  comment reply                         Post an auditable reply to a spatial comment (candidate/review forbidden under 'ask')
  comment resolve                       Mark a spatial comment resolved or open (separate from medical review approval)
  comment claim-delivery                Atomically claim a pending comment delivery for a target session
  comment reassign-delivery             Atomically reassign a pending delivery (or return existing progress if claimed/replied)
  comment inspect-delivery              Inspect a comment delivery's lifecycle status, claim receipt, and linked replies
  comment list-deliveries               List spatial comment deliveries in a project (filterable by status/session/comment)
  comment wait-delivery                 Wait until a pending/claimed delivery appears for --session (or timeout cleanly)
  comment cancel-delivery               Cancel a pending/claimed comment delivery and revoke its associated grant
  history diff                          Compute exact per-segment voxel and volume diff between two pinned revisions
  history restore                       Restore an older pinned revision into an open draft as a new child revision
  segmentation overlay                  Render headless volume + segmentation RGB PNG overlay with LPS mapping
  spatial volume                        Compute physical volume(s) (mm^3, mL) for a pinned segmentation in background
  spatial reconstruct                   Reconstruct a patient-LPS VTK Flying Edges 3D surface for a pinned segment
  spatial inspect-mesh                  Inspect a pinned mesh@rev artifact and its live historical status
  spatial compare-grids                 Compare two pinned resources' spatial frames and regular grids with explainable diffs
  spatial transform-point               Explicitly transform 3D LPS mm points with declared direction, order, and inverse check
  spatial resample                      Resample a pinned volume or binary segmentation onto a target grid as a new revision
  spatial split-by-plane                Split a pinned binary mask along an LPS plane into complementary halves and recompute volumes
  spatial distance                      Measure Euclidean point-to-point or continuous triangle-mesh minimum surface distance (mm)
  spatial inspect-distance              Inspect a pinned spatial.distance measurement artifact and live staleness diagnostics
  spatial register                      Rigid/Affine 3D registration (Mattes MI) persisting an immutable 'registration' artifact
  spatial import-flirt                  Convert a 4x4 FSL FLIRT matrix to patient-LPS mm and persist an immutable 'registration' artifact
  vascular territory                    Physical-mm Voronoi vascular territory partitioning & optional ridge centerline
  annotation create-point               Save a named patient-LPS 3D point landmark annotation for reproducible measurements
  algorithm read-roi                    Read an authorized ROI subvolume + optional mask with offset, affine, and SHA-256 digests
  algorithm submit-result               Validate and atomically publish an externally computed uploaded mask or JSON measurement
  algorithm inspect-result              Inspect a published external algorithm result and its declared vs Core-measured provenance
  image overview                        Produce multi-scale overview (orientation, LPS coverage, segment bboxes, stride/downsample thumbnail)
  image montage                         Render ordered multi-slice montage PNG with per-tile LPS mapping and missing-frame flags
  image slice                           Render headless axial/coronal/sagittal PNG slice with exact LPS mapping
  image crop                            Render headless cropped ROI PNG with edge clamping, direct anchor, orthogonal planes & LPS mapping
  image sample                          Sample raw calibrated physical intensity (HU) independent of W/L
  observation bundle                    Execute read-only composite observation.bundle (or verification bundle) on shared pinned revisions
  viewer snapshot                       Request live browser viewport snapshot (reports UI_SESSION_UNAVAILABLE headless)
  nifti inspect                         Inspect a NIfTI (.nii/.nii.gz) header & spatial calibration diagnostics
  nifti import-volume                   Import a NIfTI (.nii/.nii.gz) volume via nifti.importVolume
  nifti import-mask                     Import NIfTI reference label mask(s) bound to a pinned reference volume
  export nifti                          Export a pinned segmentation revision as per-object NIfTI masks + label manifest
  export volume-nifti                   Export a pinned scalar volume as a lossless NIfTI (.nii / .nii.gz) with exact RAS+ affine
  export seg                            Export a pinned segmentation revision as a verified multi-frame DICOM BINARY SEG
  export mesh                           Export a pinned formal 3D VTP surface with spatial, algorithm & simplification error metadata
  export inspect                        Inspect a committed export bundle, manifest, approval status & downloadable asset refs
  scene save                            Save a presentation scene artifact separately from medical revisions
  scene inspect                         Inspect a pinned scene@rev artifact, viewport state, and medical digest parity
  scene list                            List saved presentation scenes in the project (filterable by --volume)
  volume slice                          Read a single axial volume slice via authorized HTTP Range with on-demand rescale
  artifacts list                        List authorized artifacts with pagination and optional kind/project filter
  artifacts get <artifactId>@<rev>      Inspect a pinned immutable artifact revision
  assets read <assetId>                 Read authorized asset bytes (supports HTTP Range and --out)
  operations list [--authorized]        List registered operations (supports --summary, --ids-only, --ids <csv>)
  operations describe <id>              Inspect runtime schema, permissions, and parameters (supports --input-only)
  mcp serve                             Run lightweight JSON-RPC 2.0 stdio MCP server exposing progressive Core tools
  run create                            Create a pinned Research Run (project, initiator, input revisions, budget, optional comment)
  run record-step                       Record a monotonic ordered step event on an active Research Run
  run complete                          Complete a Research Run with explicit status & terminal reason (never mutates approvedHead)
  run cancel                            Atomically cancel a Research Run, rejecting new steps & cancelling active linked jobs
  run inspect                           Inspect a Research Run's authoritative snapshot, grants, reviews, jobs & events
  run list                              List Research Runs in the authorized project
  run events                            Stream or list monotonic Research Run events with Last-Event-ID resume & gap resync
  run archive                           Archive a Research Run into an immutable manifest & retention pins
  run replay                            Read-only replay of an archived Research Run (zero medical writes, zero code execution)
  run recompute                         Create a new Research Run recomputing deterministic steps against archived outputs
  run <operationId>                     Execute a synchronous or asynchronous operation
  exec availability                     Check isolated Python executor availability
  exec request                          Request a cryptographically bound one-shot Python Execution Authorization Card
  exec decide                           Human-only decision on an Execution Authorization Card (approve/reject/save_draft_only/revoke)
  exec inspect <authorizationId>        Inspect a persisted Execution Authorization Card, code draft, decision & receipt
  exec list                             List Execution Authorization Cards in the project (filterable by --run/--status)
  exec run <authorizationId>            Consume an approved one-shot Execution Authorization Card and run via executor adapter
  exec cancel <authorizationId>         Cancel an active Python execution job
  jobs status <jobId>                   Query persistent job status, progress, and committed result
  jobs cancel <jobId>                   Request cancellation of an active job
  events tail                           Stream workspace SSE events (with cursor replay & resync)
  help                                  Show this help message

Common Options:
  --url <url>                           Core service URL (or MS_SERVICE_URL)
  --token <token>                       CLI Bearer token (or MS_TOKEN)
  --workspace <id>                      Workspace ID (or MS_WORKSPACE_ID)
  --project <id>                        Project ID (overrides MS_PROJECT_ID and local context file)
  --context-file <path>                 Caller-local CLI context file path (or MS_CONTEXT_FILE)
  --protocol-version <v>                Protocol version header override (or MS_PROTOCOL_VERSION)
  --json                                Emit strict machine-readable JSON on stdout (diagnostics on stderr)
  -h, --help                            Show help

Project & Query Options:
  --name <name>                         Project display name (for 'project create')
  --project-id <id>                     Optional explicit project ID (for 'project create')
  --kind <kind>                         Artifact kind filter (study, volume, segmentation, mesh, scene, ...)
  --limit <n>                           Page size limit (1..200)
  --cursor <cursor>                     Opaque pagination cursor
  --range <start-end>                   Byte range for 'assets read' (e.g. 0-63 or bytes=0-63)
  --out <file>                          Write raw bytes to file (for 'assets read' or 'volume slice')
  --path <dir-or-file>                  Authorized local DICOM directory, SEG file, or NIfTI file/directory path
  --upload <uploadSessionId>            Active uploadSessionId staged via POST /v1/uploads
  --file-name <name>                    Optional staged filename within an upload session (for 'segmentation import')
  --file <name>                         Optional filename inside directory or upload session (for 'nifti ...')
  --volume <id>@<rev>                   Pinned volume artifact reference (for 'volume slice', 'segmentation import')
  --reference-volume <id>@<rev>         Pinned reference volume artifact (for 'nifti import-mask' / 'nifti inspect')
  --segmentation <id>@<rev>             Pinned segmentation artifact reference (for 'segmentation inspect/read-mask')
  --segment <val>                       Segment ID (for 'segmentation read-mask') or repeatable id=label[:file[:val]] (for 'nifti import-mask')
  --segment-number <n>                  Positive DICOM SegmentNumber (for 'segmentation read-mask')
  --z <index>                           Zero-based global axial slice index (for 'segmentation read-mask')
  --z-range <z0,z1>                     Half-open global Z range (for 'segmentation read-mask')
  --bbox2d <x0,x1,y0,y1>                Optional half-open 2D ROI (for 'segmentation read-mask')
  --roi <x0,x1,y0,y1,z0,z1>             Half-open 3D ROI (for 'segmentation read-mask' or 'draft stroke')
  --from <segId>@<rev>                  Pinned base segmentation reference (for 'draft create')
  --draft <draftId>                     Draft identifier (for 'draft inspect', 'draft stroke', 'draft submit-review')
  --draft-id <draftId>                  Optional explicit draft identifier (for 'draft create')
  --candidate <segId>@<rev>             Pinned candidate segmentation ref (for 'review validate', 'draft submit-review')
  --validation <validationId>           Passed validationId from 'review validate' (for 'draft submit-review')
  --content-hash <sha256>               Optional expected collection contentHash (for 'draft submit-review')
  --review <reviewId>                   Review request identifier (for 'review inspect/approve/reject/adopt-to-draft')
  --review-id <reviewId>                Optional explicit review request identifier (for 'draft submit-review')
  --base-approved <segId>@<rev>|null    Expected current approvedHead for CAS check (for 'review approve')
  --explicit-self-review                Explicit self-review confirmation in solo-research mode (for 'review approve')
  --reason <text>                       Approval note or mandatory rejection rationale (for 'review approve/reject')
  --mode <multi-reviewer|solo-research> Project review policy mode (for 'review set-policy')
  --adopted-from-review <reviewId>      Optional source reviewId provenance (for 'draft create')
  --note <text>                         Optional submission or partial-adoption note
  --per-slice / --no-per-slice          Include or omit per-slice diff breakdown (for 'review inspect')
  --artifact <segId>                    Optional artifactId filter (for 'draft list')
  --status <open|submitted|closed>      Optional status filter (for 'draft list')
  --expected-head <segId>@<rev>         Expected current draft head (for 'draft stroke')
  --op <paint|erase>                    Stroke operation (for 'draft stroke')
  --plane <axial|coronal|sagittal>      Orthogonal slice plane (for 'draft stroke')
  --slice <index>                       Zero-based slice index (for 'draft stroke')
  --points <x,y,z;...>                  Semicolon-separated patient LPS mm vertices (for 'draft stroke')
  --radius-mm <mm>                      Physical brush/erase radius in mm (for 'draft stroke')
  --expected-frame-id <frameId>         Optional expected spatial frameId (for 'draft stroke')
  --encoding <packed-lsb|u8-base64>     Mask bitmap encoding (default: packed-lsb)
  --intensity-unit <unit>               Optional explicit intensity unit for 'nifti import-volume'
  --index <z>                           Zero-based slice index along the plane normal axis
  --plane <axial|coronal|sagittal>      Orthogonal observation plane (default: axial)
  --ww <n>                              Display window width (for 'image slice/crop', 'segmentation overlay')
  --wl <n>                              Display window level (for 'image slice/crop', 'segmentation overlay')
  --rotate <0|90|180|270>               Clockwise rotation degrees (default: 0)
  --flip-h                              Flip rendered image horizontally
  --flip-v                              Flip rendered image vertically
  --scale <f>                           Positive output scale factor (default: 1)
  --allow-missing-frame                 Return blank PNG with missingFrameFlag=true on out-of-range sliceIndex
  --u0 <n> --u1 <n> --v0 <n> --v1 <n>   Native-plane half-open crop bounds (for 'image crop' / 'segmentation overlay')
  --center-lps <x,y,z>                  Crop center in patient LPS mm (requires --size-px or --extent-mm)
  --size-px <w,h>                       Native-plane crop pixel size around --center-lps
  --extent-mm <w,h>                     Physical crop extent in mm around --center-lps
  --point-lps <x,y,z>                   Repeatable patient LPS mm coordinate (for 'image sample')
  --voxel <x,y,z>                       Repeatable zero-based voxel coordinate (for 'image sample')
  --segments <id1,id2>                  Comma-separated segmentIds filter (for 'segmentation overlay')
  --opacity <0..1>                      Overlay blend opacity (default: 0.45)
  --viewport <id>                       Optional live browser viewport ID (for 'viewer snapshot')
  --session <id>                        Optional live browser session ID (for 'viewer snapshot')
  --sample-xy <x,y>                     Optional zero-based in-slice coordinate to evaluate world LPS & HU

Run Options:
  --input <json|@file>                  JSON input payload (or @path to JSON file)
  --idempotency-key <key>               Idempotency key for write/derive operations
  --expected-latest-revision <n>        Expected latest artifact revision precondition
  --wait                                Wait for async job completion and print final job record
  --no-wait                             Submit async spatial job and exit immediately with jobId (202)
  --artifact-id <id>                    Optional explicit artifact ID for derived measurement artifact

Events Options:
  --after-seq <n>                       Resume after event sequence number (or send Last-Event-ID)
  --last-event-id <n>                   Send explicit Last-Event-ID header on SSE reconnect
  --max-events <n>                      Stop after receiving N SSE events/resyncs
  --no-follow                           Read catch-up/resync snapshot and exit immediately

Exit Codes:
  0  Success
  2  INVALID_ARGUMENT / UNSUPPORTED_OPERATION
  3  UNAUTHORIZED / PERMISSION_DENIED (including OUT_OF_ROI, HUMAN_REVIEWER_REQUIRED, DISALLOWED_REMOTE_HOST)
  4  RESOURCE_NOT_FOUND / CORRUPT_ASSET / MISSING_EXPORT_DEPENDENCY / VERIFICATION_EVIDENCE_INCOMPLETE
  5  IDEMPOTENCY_CONFLICT / REVISION_CONFLICT / STALE_OBSERVATION / VERIFICATION_EVIDENCE_STALE / SERVICE_LOCK_CONFLICT / SERVICE_PROTOCOL_INCOMPATIBLE
  6  UNSUPPORTED_SCHEMA_VERSION / UNSUPPORTED_FORMAT / SPATIAL_MISMATCH
  7  LIMIT_EXCEEDED / WORKER_FAILED / WORKER_UNAVAILABLE / UI_SESSION_UNAVAILABLE / CANCELLED / SERVICE_UNREACHABLE
  1  INTERNAL_ERROR
`

const COMMAND_HELP_SECTIONS: Readonly<Record<string, string>> = {
  operations: `Usage: medical operations <list|describe> [options]

Subcommands:
  operations list [--authorized] [--summary|--ids-only] [--ids <csv>]
                                        List registered or authorized operations (use --summary or --ids-only for compact discovery)
  operations describe <operationId> [--input-only]
                                        Print input/output JSON Schema, permissions, and idempotency (--input-only omits outputJsonSchema)

Examples:
  medical operations list --authorized --summary --workspace <wsId> --json
  medical operations list --authorized --ids-only --workspace <wsId> --json
  medical operations describe image.slice --input-only --json
  medical operations describe observation.bundle --json
`,
  mcp: `Usage: medical mcp serve [options]

Subcommands:
  mcp serve                             Start a local loopback-authenticated JSON-RPC 2.0 stdio MCP bridge over Core

Notes:
  - Strictly requires a loopback Core URL (MS_SERVICE_URL / --url).
  - Honors caller principal permissions and strictly excludes human-only review approval / workspace admin operations.
`,
  comment: `Usage: medical comment <subcommand> [options]

Subcommands:
  comment create                        Create a spatial note (zero dispatch/model/mask side effects)
  comment send                          Dispatch a comment with --intent ask|edit (bounded --segments & --roi)
  comment inspect --comment <id>        Inspect comment, grants, replies, and live baseline staleness
  comment list                          List comments (filter by --volume, --target, --segment, --intent, --status)
  comment relocate --comment <id>       Re-locate pinned anchor and verify voxelSetSha256 parity
  comment reply --comment <id>          Append an auditable reply (--candidate/--review allowed only under edit; --no-change-needed for no-op)
  comment resolve --comment <id>        Mark comment resolved/open (separate from medical review approval)
  comment claim-delivery                Atomically claim a pending delivery (--delivery <id> --session <id> --idempotency-key <k>)
  comment reassign-delivery             Reassign pending delivery to a new session (--delivery <id> --target-session <id>)
  comment inspect-delivery              Inspect delivery status, claim receipt, and linked replies
  comment list-deliveries               List deliveries (filter by --comment, --status, --session, --intent)
  comment wait-delivery                 Wait for a pending/claimed delivery for --session [--timeout <sec>] [--poll-ms <ms>]
  comment cancel-delivery               Cancel pending/claimed delivery and revoke its grant
`,
  observation: `Usage: medical observation bundle [options]

Key Options:
  --mode <observation|verification>     Observation bundle (default) or 4-pillar verification bundle
  --volume <volId>@<rev>                Required pinned volume reference
  --segmentation <segId>@<rev>          Optional pinned segmentation (candidate in verification mode)
  --baseline <segId>@<rev>              Baseline segmentation (required in verification mode)
  --draft <draftId>                     Draft identifier (for verification mode)
  --comment <commentId>                 Optional spatial comment anchor
  --anchor-lps <x,y,z>                  Optional LPS focus point in mm
  --items-json <json> | --items-file    Read-only item array (image.overview|montage|crop|slice|sample, segmentation.overlay|inspect, spatial.volume, history.diff)
  --fill-in-for <bundleId>              Fill missing items/pillars on the exact same pinned snapshot
  --verification-pillars <p1,p2>        Specific verification pillars to fill (changeScope,spatialMapping,integrity,boundaryCheck)
  --max-frames / --max-pixels / --max-bytes / --max-elapsed-ms   Per-bundle budget limits
  --run <runId>                         Attach observation accounting to an active Research Run
`,
  image: `Usage: medical image <overview|montage|slice|crop|sample|bundle> [options]

Subcommands:
  image overview --volume <id@rev>      Low-resolution multi-scale overview + segment bounding boxes
  image montage --volume <id@rev>       Multi-slice grid (--slices 6,7,8,9,10 or --start-slice/--count/--stride)
  image slice --volume <id@rev>         Single orthogonal slice (--plane axial|coronal|sagittal --index <n>)
  image crop --volume <id@rev>          Native-resolution ROI crop (--anchor-lps x,y,z --size-px w,h [--orthogonal])
  image sample --volume <id@rev>        Raw calibrated HU intensity (--point-lps x,y,z | --voxel x,y,z | --roi x0,x1,y0,y1,z0,z1)
  image bundle --volume <id@rev>        Alias for 'medical observation bundle'
`,
  draft: `Usage: medical draft <subcommand> [options]

Subcommands:
  draft create --from <seg@rev>         Open draft (--comment-grant <id> --idempotency-key <k>)
  draft inspect --draft <id>            Inspect draft head, edits, added/removed voxels, and receipts
  draft list                            List drafts in project (--artifact <id> --status open|submitted|closed)
  draft stroke                          Bounded paint/erase stroke (--draft --expected-head --segment --op paint|erase --plane --slice --points --radius-mm [--roi] [--comment-grant])
  draft contour                         Bounded vector contour (--draft --expected-head --segment --action fill|erase|... --plane --slice --polygon --normal [--roi] [--comment-grant])
  draft apply-patch                     Local XOR patch (--draft --expected-head --segment --bbox --before-sha256 --encoding --payload-b64 [--roi] [--comment-grant])
  draft undo / draft redo               Auditable undo/redo (--draft <id> --expected-head <seg@rev>)
  draft checkpoint                      Compact XOR chain into verified D05 checkpoint
  draft semantics                       Update segment metadata while preserving voxel grid
  draft submit-review                   Freeze candidate into pending ReviewRequest (--draft --candidate [--verification-id <id>] [--require-verification] [--comment-grant])
`,
  review: `Usage: medical review <validate|inspect|list|approve|reject|adopt-to-draft|approved-head|set-policy> [options]

Notes:
  - Agents may call 'review validate' (under edit grant) and 'draft submit-review'.
  - 'review approve', 'review reject', and 'review set-policy' are strictly human-only (Core rejects agents with 403 HUMAN_REVIEWER_REQUIRED).
`,
  run: `Usage: medical run <create|record-step|complete|cancel|inspect|list|events|archive|replay|recompute|operationId> [options]

Subcommands:
  run create --title <t> --input-rev <role=id@rev>   Create pinned Research Run (--comment --delivery --comment-grant --max-steps --max-observations)
  run record-step --run <id> --op <opId>             Record monotonic step event (--step-status --error-code --error-message --review)
  run complete --run <id> --reason <text>            Complete run (--status completed|completed_no_changes|partial_failure|failed)
  run cancel --run <id> --reason <text>              Atomically cancel run & linked jobs
  run inspect --run <id>                             Inspect snapshot, events, reviews, and jobs
  run list                                           List Research Runs in project
  run events --run <id> [--rest-list] [--after-seq]  List or stream SSE run events with resume
  run archive --run <id>                             Archive immutable run manifest & retention pins
  run replay --run <id>                              Read-only replay (zero medical writes, zero code execution)
  run recompute --run <id>                           Create a new run comparing recomputed outputs
`,
  history: `Usage: medical history <diff|restore> [options]

Subcommands:
  history diff --from <seg@rev> --to <seg@rev>       Per-segment voxel and volume diff between pinned revisions
  history restore                                    Restore older revision into open draft (forbidden under comment grants)
`,
  spatial: `Usage: medical spatial <volume|reconstruct|inspect-mesh|compare-grids|transform-point|resample|split-by-plane|distance|inspect-distance|register|import-flirt> [options]

Key Subcommands:
  spatial volume --segmentation <seg@rev> [--segment <id>] [--wait]
  spatial distance --definition point-to-point|surface-min ...
  spatial compare-grids --source <a@rev> --target <b@rev>
  spatial register --fixed <vol@rev> --moving <vol@rev> [--transform-type rigid|affine]
  spatial import-flirt --fixed <vol@rev> --moving <vol@rev> --matrix <path|json> [--transform-type rigid|affine]
  spatial transform-point --points "x,y,z" [--registration <reg@rev> | --matrix <16 floats>]
  spatial resample --source <art@rev> --target-grid <tgt@rev> [--registration <reg@rev> | --matrix <16 floats>]
`,
  segmentation: `Usage: medical segmentation <import|inspect|read-mask|overlay|union|intersect|subtract|components|morphology|filter-islands|interpolate|region-grow> [options]

Key Subcommands:
  segmentation import --volume <vol@rev> --path <seg.dcm> [--fractional-threshold <0..1>]
  segmentation inspect --segmentation <seg@rev>
  segmentation overlay --volume <vol@rev> --segmentation <seg@rev> --plane axial --index <z>
  segmentation components --segmentation <seg@rev> --segment <id> [--connectivity 6-face|18-edge|26-corner]
  segmentation morphology --segmentation <seg@rev>|--draft <id> --segment <id> --op dilate|erode|open|close|fillHoles [--radius-mm <mm>] [--roi <x0,x1,y0,y1,z0,z1>]
  segmentation filter-islands --segmentation <seg@rev>|--draft <id> --segment <id> --mode keep-largest|keep-top-k|min-volume-mm3
  segmentation interpolate --segmentation <seg@rev>|--draft <id> --segment <id> [--axis z|y|x] [--key-slices <k1,k2,...>]
  segmentation region-grow --volume <vol@rev> --segmentation <seg@rev>|--draft <id> --segment <id> --seeds <x,y,z;...> --method connected-threshold|confidence-connected --max-radius-mm <mm> --max-growth-voxels <n>
`,
  vascular: `Usage: medical vascular territory [options]

Subcommands:
  vascular territory --segmentation <seg@rev> --organ <segId> --vessels <id1,id2,...> [--compute-centerline --centerline-endpoints <x1,y1,z1;x2,y2,z2> [--centerline-segment <id>]]
`,
  module: `Usage: medical module <list|run|runs> [options]

Subcommands:
  module list [--json]
  module run liver.remnant-ab --project <id> --volume <vol@rev> [options] [--json]
  module runs [--module <id>] [--volume <volId|vol@rev>] [--limit <n>] [--json]

Options for "module run liver.remnant-ab":
  --input <jsonFile|@file|json>         Structured JSON specification (volumeRef, wholeLiver, lesions, planA, planB)
  --spec-json <json>                    Inline JSON specification
  --volume <vol@rev>                    Pinned source volume revision
  --segmentation <seg@rev>              Default pinned segmentation for role shorthands
  --whole-liver <[seg@rev:]id1,id2>     Whole liver segment(s) (unioned if multiple)
  --reference-remnant <[seg@rev:]ids>   Plan A reference remnant or Couinaud segment(s)
  --lesions <[seg@rev:]id1,id2>         Optional lesion segment(s) (unioned first to prevent overlap double-counting)
  --origin <x,y,z> --normal <nx,ny,nz>  Plan B patient-LPS resection plane (mm, unit normal)
  --remnant-side <positive|negative>    Remnant half side for Plan B plane (default: positive)
  --on-plane-side <positive|negative>   Deterministic ownership for on-plane voxels (default: positive)
  --plan-a-json <json>                  Explicit symmetric Plan A JSON ("reference-mask" or "plane")
  --plan-b-json <json>                  Explicit symmetric Plan B JSON ("reference-mask" or "plane")
  --swap-ab                             Swap Plan A and Plan B (strictly flips signed B - A deltas)
  --no-persist                          Compute without persisting a Core derived-measurement artifact
  --idempotency-key <prefix>            Deterministic idempotency key prefix
`,
  serve: `Usage: medical serve --workspace <dir> [options]

Options:
  --workspace <dir>                     Workspace root directory (required)
  --workspace-id <id>                   Optional logical workspace ID (default: directory basename or existing ID)
  --host <127.0.0.1|localhost|::1>      Loopback bind host (default: 127.0.0.1)
  --port <n>                            Listening port (default: 43100, or 0 for ephemeral)
  --web                                 Mount pre-built Studio static web bundle on the same origin
  --web-dir <dir>                       Explicit path to built Studio dist directory (implies --web)
  --allowed-embed-origins <csv>         Comma-separated exact http(s) origins allowed in CSP frame-ancestors
  --allowed-import-roots <paths>        Optional authorized local import roots
  --browser-token <token>               Optional explicit browser session token
  --read-only-token <token>             Optional explicit read-only browser session token
  --cli-token <token>                   Optional explicit CLI Bearer token
  --no-persistent-worker                Disable persistent Python spatial worker warm-up
  --json                                Print machine-readable startup JSON line on stdout

Examples:
  medical serve --workspace ./research
  medical serve --workspace ./research --web --port 43100
  medical serve --workspace ./research --web --web-dir ./apps/studio/dist --allowed-embed-origins http://127.0.0.1:46310
`,
}

export function formatCommandHelpText(command?: string): string {
  const key = command?.trim().toLowerCase()
  if (key && key in COMMAND_HELP_SECTIONS) {
    return `${COMMAND_HELP_SECTIONS[key]}\nCommon options: --url, --token, --workspace, --project, --json, -h/--help\n`
  }
  return USAGE_TEXT
}

export function exitCodeForErrorCode(code: string): number {
  switch (code as ErrorCode) {
    case "INVALID_ARGUMENT":
    case "UNSUPPORTED_OPERATION":
      return 2
    case "UNAUTHORIZED":
    case "PERMISSION_DENIED":
    case "VIEW_SHARE_EXPIRED_OR_CONSUMED":
    case "MODEL_PIXEL_ACCESS_DENIED":
      return 3
    case "RESOURCE_NOT_FOUND":
    case "CORRUPT_ASSET":
    case "MISSING_EXPORT_DEPENDENCY":
    case "VERIFICATION_EVIDENCE_INCOMPLETE":
      return 4
    case "IDEMPOTENCY_CONFLICT":
    case "DUPLICATE_IMPORT_SOURCE":
    case "TARGET_WORKSPACE_NOT_EMPTY":
    case "SOURCE_WORKSPACE_NOT_QUIESCED":
    case "REVISION_CONFLICT":
    case "STALE_OBSERVATION":
    case "VERIFICATION_EVIDENCE_STALE":
    case "SERVICE_LOCK_CONFLICT":
    case "SERVICE_PROTOCOL_INCOMPATIBLE":
      return 5
    case "UNSUPPORTED_SCHEMA_VERSION":
    case "UNSUPPORTED_FORMAT":
    case "SPATIAL_MISMATCH":
      return 6
    case "LIMIT_EXCEEDED":
    case "INSUFFICIENT_EXPORT_CAPACITY":
    case "WORKER_FAILED":
    case "WORKER_UNAVAILABLE":
    case "WORKER_PROTOCOL_MISMATCH":
    case "UI_SESSION_UNAVAILABLE":
    case "CANCELLED":
    case "SERVICE_UNREACHABLE":
      return 7
    default:
      return 1
  }
}

export function formatOperationHelpText(descriptor: OperationDescriptor): string {
  const schema = descriptor.inputJsonSchema as {
    properties?: Record<
      string,
      { type?: string | string[]; description?: string; default?: unknown }
    >
    required?: string[]
  }
  const requiredSet = new Set(schema.required ?? [])
  const lines: string[] = [
    `Operation: ${descriptor.id} (v${descriptor.version})`,
    `Description: ${descriptor.description}`,
    `Mode: ${descriptor.mode} | Effect: ${descriptor.effect} | Idempotency required: ${descriptor.idempotencyRequired ? "yes" : "no"}`,
    `Permissions: ${descriptor.permissions.length > 0 ? descriptor.permissions.join(", ") : "(none)"}`,
    `Parameters:`,
  ]

  const entries = Object.entries(schema.properties ?? {})
  if (entries.length === 0) {
    lines.push("  (no parameters)")
  } else {
    for (const [name, prop] of entries) {
      const typeLabel = Array.isArray(prop.type)
        ? prop.type.join("|")
        : prop.type ?? "unknown"
      const reqLabel = requiredSet.has(name) ? "required" : "optional"
      const defLabel =
        prop.default !== undefined ? ` (default: ${JSON.stringify(prop.default)})` : ""
      const descLabel = prop.description ? ` — ${prop.description}` : ""
      lines.push(`  - ${name} <${typeLabel}> [${reqLabel}]${defLabel}${descLabel}`)
    }
  }
  return `${lines.join("\n")}\n`
}

function parseIntArg(raw: string, flagName: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Flag "--${flagName}" must be a non-negative integer.`,
      httpStatus: 400,
      retryable: false,
      details: { flag: flagName },
    })
  }
  return value
}

function parseSignedIntArg(raw: string, flagName: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value)) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Flag "--${flagName}" must be an integer.`,
      httpStatus: 400,
      retryable: false,
      details: { flag: flagName },
    })
  }
  return value
}

function parseFiniteNumArg(raw: string, flagName: string): number {
  const value = Number(raw)
  if (!Number.isFinite(value)) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Flag "--${flagName}" must be a finite number.`,
      httpStatus: 400,
      retryable: false,
      details: { flag: flagName },
    })
  }
  return value
}

function parsePlaneArg(raw: string | undefined): ObservationPlane {
  const v = (raw?.trim() || "axial").toLowerCase()
  if (v === "axial" || v === "coronal" || v === "sagittal") {
    return v
  }
  throw new MedicalSpatialApiError({
    code: "INVALID_ARGUMENT",
    message: `Flag "--plane" must be axial, coronal, or sagittal (received "${sanitizePublicMessage(v, "unknown")}").`,
    httpStatus: 400,
    retryable: false,
    details: { flag: "plane" },
  })
}

function parseRotateArg(raw: string | undefined): ObservationRotateDeg | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (n === 0 || n === 90 || n === 180 || n === 270) {
    return n
  }
  throw new MedicalSpatialApiError({
    code: "INVALID_ARGUMENT",
    message: 'Flag "--rotate" must be one of 0, 90, 180, or 270.',
    httpStatus: 400,
    retryable: false,
    details: { flag: "rotate" },
  })
}

function parseFloatTupleArg(
  raw: string,
  expectedLen: number,
  flagName: string,
): number[] {
  const parts = raw.split(",").map((p) => Number(p.trim()))
  if (parts.length !== expectedLen || parts.some((n) => !Number.isFinite(n))) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Flag "--${flagName}" must contain ${expectedLen} comma-separated finite numbers.`,
      httpStatus: 400,
      retryable: false,
      details: { flag: flagName },
    })
  }
  return parts
}

function parseRoiIjkFlag(
  raw: string,
  flagName: string,
): [number, number, number, number, number, number] {
  const parts = raw.split(",").map((p) => Number(p.trim()))
  if (
    parts.length !== 6 ||
    parts.some((n) => !Number.isInteger(n) || n < 0)
  ) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Flag "--${flagName}" must contain 6 comma-separated non-negative integers (x0,x1,y0,y1,z0,z1).`,
      httpStatus: 400,
      retryable: false,
      details: { flag: flagName },
    })
  }
  return [parts[0], parts[1], parts[2], parts[3], parts[4], parts[5]]
}

function parseLpsPointsFlag(raw: string, flagName: string): Vec3[] {
  const tokens = raw
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
  if (tokens.length === 0) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Flag "--${flagName}" must contain at least one "x,y,z" LPS mm coordinate.`,
      httpStatus: 400,
      retryable: false,
      details: { flag: flagName },
    })
  }
  return tokens.map((tok) => {
    const t = parseFloatTupleArg(tok, 3, flagName)
    return [t[0], t[1], t[2]] as Vec3
  })
}

function parseCliObservationCommonFlags(values: {
  u0?: string
  u1?: string
  v0?: string
  v1?: string
  "center-lps"?: string
  "size-px"?: string
  "extent-mm"?: string
  ww?: string
  wl?: string
  rotate?: string
  "flip-h"?: boolean
  "flip-v"?: boolean
  scale?: string
  downsample?: string
  "provider-scale"?: string
  "allow-missing-frame"?: boolean
  run?: string
}) {
  const hasAnyCropBound =
    values.u0 !== undefined ||
    values.u1 !== undefined ||
    values.v0 !== undefined ||
    values.v1 !== undefined
  let crop: { uRange: [number, number]; vRange: [number, number] } | undefined
  if (hasAnyCropBound) {
    if (
      values.u0 === undefined ||
      values.u1 === undefined ||
      values.v0 === undefined ||
      values.v1 === undefined
    ) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: 'Specify all four "--u0", "--u1", "--v0", and "--v1" when cropping.',
        httpStatus: 400,
        retryable: false,
      })
    }
    crop = {
      uRange: [
        parseSignedIntArg(values.u0, "u0"),
        parseSignedIntArg(values.u1, "u1"),
      ],
      vRange: [
        parseSignedIntArg(values.v0, "v0"),
        parseSignedIntArg(values.v1, "v1"),
      ],
    }
  }
  const centerLPS = values["center-lps"]?.trim()
    ? (parseFloatTupleArg(values["center-lps"].trim(), 3, "center-lps") as Vec3)
    : undefined
  const sizePx = values["size-px"]?.trim()
    ? (parseFloatTupleArg(values["size-px"].trim(), 2, "size-px").map((n) =>
        Math.trunc(n),
      ) as [number, number])
    : undefined
  const extentMm = values["extent-mm"]?.trim()
    ? (parseFloatTupleArg(values["extent-mm"].trim(), 2, "extent-mm") as [
        number,
        number,
      ])
    : undefined

  return {
    ...(crop ? { crop } : {}),
    ...(centerLPS ? { centerLPS } : {}),
    ...(sizePx ? { sizePx } : {}),
    ...(extentMm ? { extentMm } : {}),
    ...(values.ww !== undefined
      ? { windowWidth: parseFiniteNumArg(values.ww, "ww") }
      : {}),
    ...(values.wl !== undefined
      ? { windowLevel: parseFiniteNumArg(values.wl, "wl") }
      : {}),
    ...(values.rotate !== undefined
      ? { rotateDeg: parseRotateArg(values.rotate) }
      : {}),
    ...(values["flip-h"] ? { flipHorizontal: true } : {}),
    ...(values["flip-v"] ? { flipVertical: true } : {}),
    ...(values.scale !== undefined
      ? { scaleFactor: parseFiniteNumArg(values.scale, "scale") }
      : {}),
    ...(values.downsample !== undefined
      ? { downsampleFactor: parseSignedIntArg(values.downsample, "downsample") }
      : {}),
    ...(values["provider-scale"] !== undefined
      ? {
          providerDownsampleScale: parseFiniteNumArg(
            values["provider-scale"],
            "provider-scale",
          ),
        }
      : {}),
    ...(values["allow-missing-frame"] ? { allowMissingFrame: true } : {}),
    ...(values.run?.trim() ? { runId: values.run.trim() } : {}),
  }
}

async function maybeWriteObservationPng(
  outFlag: string | undefined,
  assetId: string,
  readAsset: (id: string) => Promise<{ bytes: Uint8Array }>,
): Promise<{ outputWritten: true; outputByteLength: number } | Record<string, never>> {
  const outFile = outFlag?.trim()
  if (!outFile) return {}
  const pngAsset = await readAsset(assetId)
  const absOut = resolve(outFile)
  mkdirSync(dirname(absOut), { recursive: true })
  writeFileSync(absOut, pngAsset.bytes)
  return {
    outputWritten: true,
    outputByteLength: pngAsset.bytes.byteLength,
  }
}

function parseJsonInputArg(raw: string | undefined): unknown {
  if (raw === undefined) {
    return {}
  }
  let text = raw
  if (raw.startsWith("@")) {
    const filePath = raw.slice(1)
    if (!filePath) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: 'Flag "--input" with "@" prefix must specify a JSON file path.',
        httpStatus: 400,
        retryable: false,
      })
    }
    try {
      text = readFileSync(filePath, "utf8")
    } catch {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: "Unable to read JSON file specified by --input.",
        httpStatus: 400,
        retryable: false,
      })
    }
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: 'Flag "--input" must be valid JSON.',
      httpStatus: 400,
      retryable: false,
    })
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  )
}

function requireUrl(
  flagUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const url = flagUrl?.trim() || env.MS_SERVICE_URL?.trim()
  if (!url) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: "Service URL is required via --url <url> or MS_SERVICE_URL.",
      httpStatus: 400,
      retryable: false,
      suggestions: ["Pass --url http://127.0.0.1:<port> or set MS_SERVICE_URL."],
    })
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: "Service URL must be a valid http:// or https:// URL.",
      httpStatus: 400,
      retryable: false,
      suggestions: ["Pass --url http://127.0.0.1:<port> or set MS_SERVICE_URL."],
    })
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Unsupported service URL protocol "${parsedUrl.protocol}"; expected http: or https:.`,
      httpStatus: 400,
      retryable: false,
    })
  }
  if (
    !isLoopbackHostname(parsedUrl.hostname) &&
    env.MS_ALLOW_REMOTE_URL?.trim() !== "1"
  ) {
    throw new MedicalSpatialApiError({
      code: "PERMISSION_DENIED",
      message: `Outbound request to non-loopback host "${parsedUrl.hostname}" is blocked by default local-only policy.`,
      httpStatus: 403,
      retryable: false,
      details: {
        reason: "DISALLOWED_REMOTE_HOST",
        hostname: parsedUrl.hostname,
      },
      suggestions: [
        "Connect only to the local Core service on 127.0.0.1 or localhost (set MS_ALLOW_REMOTE_URL=1 only for explicitly authorized remote hosts).",
      ],
    })
  }
  return url
}

function resolveToken(
  flagToken: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return flagToken?.trim() || env.MS_TOKEN?.trim() || undefined
}

interface CliContextRecord {
  schemaVersion: 1
  workspaceId: string
  projectId: string
  updatedAt: string
}

function resolveContextFilePath(
  flagContextFile: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const explicit = flagContextFile?.trim() || env.MS_CONTEXT_FILE?.trim()
  if (explicit) {
    return resolve(explicit)
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  return join(home, ".medical-spatial", "cli-context.json")
}

function readCliContext(contextFilePath: string): CliContextRecord | null {
  if (!existsSync(contextFilePath)) {
    return null
  }
  try {
    const raw = JSON.parse(readFileSync(contextFilePath, "utf8")) as Partial<CliContextRecord>
    if (
      raw &&
      raw.schemaVersion === 1 &&
      typeof raw.workspaceId === "string" &&
      raw.workspaceId.trim().length > 0 &&
      typeof raw.projectId === "string" &&
      raw.projectId.trim().length > 0
    ) {
      return {
        schemaVersion: 1,
        workspaceId: raw.workspaceId.trim(),
        projectId: raw.projectId.trim(),
        updatedAt:
          typeof raw.updatedAt === "string"
            ? raw.updatedAt
            : new Date().toISOString(),
      }
    }
  } catch {
    // ignore malformed local context file
  }
  return null
}

function writeCliContext(
  contextFilePath: string,
  record: CliContextRecord,
): void {
  mkdirSync(dirname(contextFilePath), { recursive: true })
  writeFileSync(contextFilePath, `${JSON.stringify(record, null, 2)}\n`, "utf8")
}

function parsePinnedArtifactRef(raw: string): { id: string; revision: number } {
  const atIndex = raw.lastIndexOf("@")
  if (atIndex <= 0 || atIndex === raw.length - 1) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Pinned artifact reference must use "<artifactId>@<revision>" syntax (e.g. vol-001@1).',
      httpStatus: 400,
      retryable: false,
    })
  }
  const id = raw.slice(0, atIndex).trim()
  const revRaw = raw.slice(atIndex + 1).trim()
  const revision = Number(revRaw)
  if (!id || !Number.isInteger(revision) || revision < 1) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Pinned artifact reference revision must be a positive integer ("<artifactId>@<revision>").',
      httpStatus: 400,
      retryable: false,
    })
  }
  return { id, revision }
}

function parseArtifactKindFlag(
  raw: string | undefined,
): ReturnType<typeof ArtifactKindSchema.parse> | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const parsed = ArtifactKindSchema.safeParse(trimmed)
  if (!parsed.success) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Invalid --kind value "${sanitizePublicMessage(trimmed, "unknown")}".`,
      httpStatus: 400,
      retryable: false,
    })
  }
  return parsed.data
}

function resolveWorkspace(
  flagWorkspace: string | undefined,
  env: NodeJS.ProcessEnv,
  context: CliContextRecord | null,
): string | undefined {
  return (
    flagWorkspace?.trim() ||
    env.MS_WORKSPACE_ID?.trim() ||
    context?.workspaceId ||
    undefined
  )
}

function resolveProject(
  flagProject: string | undefined,
  env: NodeJS.ProcessEnv,
  context: CliContextRecord | null,
  activeWorkspaceId: string | undefined,
): string | undefined {
  const explicit = flagProject?.trim()
  if (explicit) return explicit
  const envProject = env.MS_PROJECT_ID?.trim()
  if (envProject) return envProject
  if (
    context &&
    (!activeWorkspaceId || context.workspaceId === activeWorkspaceId)
  ) {
    return context.projectId
  }
  return undefined
}

function requireWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: "Workspace ID is required via --workspace <id> or MS_WORKSPACE_ID.",
      httpStatus: 400,
      retryable: false,
    })
  }
  return workspaceId
}

function requireProjectId(projectId: string | undefined): string {
  if (!projectId) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        "Project ID is required via --project <id>, MS_PROJECT_ID, or 'medical project use <projectId>'.",
      httpStatus: 400,
      retryable: false,
    })
  }
  return projectId
}

function formatJobSummary(job: JobRecord): string {
  const progressStr = job.progress
    ? ` (${job.progress.percent}% ${job.progress.phase})`
    : ""
  const lines = [
    `Job: ${job.jobId} | Operation: ${job.operationId}@${job.operationVersion}`,
    `Workspace: ${job.workspaceId}${job.projectId ? ` / ${job.projectId}` : ""}`,
    `Status: ${job.status}${progressStr}`,
  ]
  if (job.error) {
    lines.push(`Error: [${job.error.code}] ${job.error.message}`)
  }
  return `${lines.join("\n")}\n`
}

function parseNiftiSegmentFlag(raw: string): NiftiMaskSegmentInput {
  const eqIndex = raw.indexOf("=")
  if (eqIndex <= 0 || eqIndex === raw.length - 1) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Flag "--segment" must use "<segmentId>=<label>[:<fileName>[:<labelValue>]]" syntax.',
      httpStatus: 400,
      retryable: false,
    })
  }
  const segmentId = raw.slice(0, eqIndex).trim()
  const rest = raw.slice(eqIndex + 1)
  const parts = rest.split(":")
  if (parts.length > 3) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Flag "--segment" has too many ":" parts; expected "<segmentId>=<label>[:<fileName>[:<labelValue>]]".',
      httpStatus: 400,
      retryable: false,
    })
  }
  const label = parts[0]?.trim() ?? ""
  const fileName = parts[1]?.trim() || undefined
  const rawLabelVal = parts[2]?.trim() || undefined
  if (!segmentId || !label) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: 'Flag "--segment" requires non-empty segmentId and label.',
      httpStatus: 400,
      retryable: false,
    })
  }
  let labelValue: number | undefined
  if (rawLabelVal !== undefined) {
    const parsed = Number(rawLabelVal)
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: 'Flag "--segment" labelValue must be a positive integer.',
        httpStatus: 400,
        retryable: false,
      })
    }
    labelValue = parsed
  }
  return {
    segmentId,
    label,
    ...(fileName !== undefined ? { fileName } : {}),
    ...(labelValue !== undefined ? { labelValue } : {}),
  }
}

function buildNiftiCliSource(
  rawPath: string | undefined,
  rawUpload: string | undefined,
  rawFile: string | undefined,
): NiftiImportSource {
  const pathVal = rawPath?.trim()
  const uploadVal = rawUpload?.trim()
  const fileName = rawFile?.trim() || undefined
  if ((pathVal && uploadVal) || (!pathVal && !uploadVal)) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Specify exactly one of "--path <file-or-dir>" or "--upload <uploadId>".',
      httpStatus: 400,
      retryable: false,
    })
  }
  if (uploadVal) {
    return {
      kind: "upload",
      uploadId: uploadVal,
      ...(fileName ? { fileName } : {}),
    }
  }
  return {
    kind: "path",
    path: resolve(pathVal!),
    ...(fileName ? { fileName } : {}),
  }
}

const NEGATIVE_NUMERIC_VALUE_FLAGS = new Set([
  "--index",
  "--ww",
  "--wl",
  "--u0",
  "--u1",
  "--v0",
  "--v1",
  "--anchor-lps",
  "--center-lps",
  "--point-lps",
  "--plane-origin-lps",
  "--point-a",
  "--point-b",
  "--local-point",
  "--points",
  "--polygon",
  "--origin",
  "--normal",
  "--voxel",
  "--scale",
  "--outside-value",
  "--matrix",
  "--seeds",
  "--centerline-endpoints",
  "--lower",
  "--upper",
])

function normalizeNegativeOptionValues(argv: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (
      NEGATIVE_NUMERIC_VALUE_FLAGS.has(arg) &&
      next !== undefined &&
      /^-[\d.]/.test(next)
    ) {
      out.push(`${arg}=${next}`)
      i += 1
    } else {
      out.push(arg)
    }
  }
  return out
}

export async function runMedicalCli(
  argv: readonly string[],
  io: MedicalCliIo = {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    env: process.env,
  },
): Promise<number> {
  const env = io.env ?? process.env
  const jsonRequested = argv.includes("--json")

  try {
    const parsed = parseArgs({
      args: normalizeNegativeOptionValues(argv),
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        authorized: { type: "boolean" },
        "ids-only": { type: "boolean" },
        summary: { type: "boolean" },
        "input-only": { type: "boolean" },
        ids: { type: "string" },
        timeout: { type: "string" },
        "poll-ms": { type: "string" },
        url: { type: "string" },
        token: { type: "string" },
        workspace: { type: "string" },
        project: { type: "string" },
        "context-file": { type: "string" },
        "protocol-version": { type: "string" },
        name: { type: "string" },
        "project-id": { type: "string" },
        kind: { type: "string" },
        limit: { type: "string" },
        cursor: { type: "string" },
        range: { type: "string" },
        out: { type: "string" },
        path: { type: "string" },
        upload: { type: "string" },
        "file-name": { type: "string" },
        file: { type: "string" },
        "reference-volume": { type: "string" },
        modality: { type: "string" },
        "intensity-unit": { type: "string" },
        gzip: { type: "boolean" },
        "no-gzip": { type: "boolean" },
        volume: { type: "string" },
        scene: { type: "string" },
        segmentation: { type: "string" },
        segment: { type: "string", multiple: true },
        "segment-number": { type: "string" },
        z: { type: "string" },
        "z-range": { type: "string" },
        bbox2d: { type: "string" },
        roi: { type: "string" },
        encoding: { type: "string" },
        index: { type: "string" },
        plane: { type: "string" },
        ww: { type: "string" },
        wl: { type: "string" },
        rotate: { type: "string" },
        "flip-h": { type: "boolean" },
        "flip-v": { type: "boolean" },
        scale: { type: "string" },
        downsample: { type: "string" },
        "provider-scale": { type: "string" },
        stride: { type: "string" },
        slices: { type: "string" },
        "start-slice": { type: "string" },
        count: { type: "string" },
        columns: { type: "string" },
        rows: { type: "string" },
        gutter: { type: "string" },
        "anchor-lps": { type: "string" },
        orthogonal: { type: "boolean" },
        "orthogonal-planes": { type: "string" },
        "no-allow-missing-frames": { type: "boolean" },
        "allow-missing-frame": { type: "boolean" },
        u0: { type: "string" },
        u1: { type: "string" },
        v0: { type: "string" },
        v1: { type: "string" },
        "center-lps": { type: "string" },
        "size-px": { type: "string" },
        "extent-mm": { type: "string" },
        "point-lps": { type: "string", multiple: true },
        voxel: { type: "string", multiple: true },
        segments: { type: "string" },
        opacity: { type: "string" },
        viewport: { type: "string" },
        session: { type: "string" },
        "sample-xy": { type: "string" },
        input: { type: "string" },
        "idempotency-key": { type: "string" },
        "expected-latest-revision": { type: "string" },
        "artifact-id": { type: "string" },
        wait: { type: "boolean" },
        "no-wait": { type: "boolean" },
        "verify-imports": { type: "boolean" },
        "after-seq": { type: "string" },
        "last-event-id": { type: "string" },
        "max-events": { type: "string" },
        "no-follow": { type: "boolean" },
        from: { type: "string" },
        to: { type: "string" },
        target: { type: "string" },
        draft: { type: "string" },
        "draft-id": { type: "string" },
        artifact: { type: "string" },
        status: { type: "string" },
        "expected-head": { type: "string" },
        op: { type: "string" },
        slice: { type: "string" },
        points: { type: "string" },
        "radius-mm": { type: "string" },
        "expected-frame-id": { type: "string" },
        action: { type: "string" },
        polygon: { type: "string" },
        normal: { type: "string" },
        mutex: { type: "string" },
        "partition-group": { type: "string" },
        "hidden-segments": { type: "string" },
        bbox: { type: "string" },
        "before-sha256": { type: "string" },
        "payload-b64": { type: "string" },
        "patch-asset": { type: "string" },
        "inverse-of": { type: "string" },
        label: { type: "string" },
        description: { type: "string" },
        "intensity-source": { type: "string" },
        mesh: { type: "string" },
        role: { type: "string" },
        smooth: { type: "string" },
        "pass-band": { type: "string" },
        decimate: { type: "string" },
        "no-vtp": { type: "boolean" },
        "no-binary": { type: "boolean" },
        candidate: { type: "string" },
        validation: { type: "string" },
        "content-hash": { type: "string" },
        review: { type: "string" },
        "review-id": { type: "string" },
        "base-approved": { type: "string" },
        "explicit-self-review": { type: "boolean" },
        reason: { type: "string" },
        mode: { type: "string" },
        "adopted-from-review": { type: "string" },
        note: { type: "string" },
        "per-slice": { type: "boolean" },
        "no-per-slice": { type: "boolean" },
        left: { type: "string" },
        right: { type: "string" },
        "output-mode": { type: "string" },
        "output-segment-id": { type: "string" },
        connectivity: { type: "string" },
        "min-voxels": { type: "string" },
        "create-draft-rank": { type: "string" },
        source: { type: "string" },
        "source-frame": { type: "string" },
        "target-frame": { type: "string" },
        direction: { type: "string" },
        matrix: { type: "string", multiple: true },
        "no-verify-inverse": { type: "boolean" },
        "target-grid": { type: "string" },
        "target-grid-json": { type: "string" },
        interpolation: { type: "string" },
        "outside-value": { type: "string" },
        "tolerance-mm": { type: "string" },
        "output-dtype": { type: "string" },
        origin: { type: "string" },
        "frame-id": { type: "string" },
        "on-plane-side": { type: "string" },
        "positive-label": { type: "string" },
        "negative-label": { type: "string" },
        "positive-segment-id": { type: "string" },
        "negative-segment-id": { type: "string" },
        "measurement-id": { type: "string" },
        definition: { type: "string" },
        "point-a": { type: "string" },
        "point-b": { type: "string" },
        "mesh-a": { type: "string" },
        "mesh-b": { type: "string" },
        "approximation-mode": { type: "string" },
        "reject-stale": { type: "boolean" },
        measurement: { type: "string" },
        reference: { type: "string" },
        "local-point": { type: "string" },
        "local-cs": { type: "string" },
        comment: { type: "string" },
        "comment-id": { type: "string" },
        "comment-grant": { type: "string" },
        "grant-id": { type: "string" },
        delivery: { type: "string" },
        "delivery-id": { type: "string" },
        "target-session": { type: "string" },
        "expected-session": { type: "string" },
        "claimed-by-session": { type: "string" },
        "unassigned-only": { type: "boolean" },
        "evidence-json": { type: "string" },
        "linked-review": { type: "string" },
        "no-change": { type: "boolean" },
        "reply-id": { type: "string" },
        intent: { type: "string" },
        message: { type: "string" },
        "plane-origin-lps": { type: "string" },
        "anchor-json": { type: "string" },
        "observation-json": { type: "string" },
        "roi-json": { type: "string" },
        "use-anchor-roi": { type: "boolean" },
        "roi-margin-mm": { type: "string" },
        "edit-base": { type: "string" },
        observations: { type: "string" },
        "no-change-needed": { type: "boolean" },
        "no-volume-data": { type: "boolean" },
        "result-type": { type: "string" },
        "algorithm-name": { type: "string" },
        "algorithm-version": { type: "string" },
        environment: { type: "string" },
        params: { type: "string" },
        "source-volume": { type: "string" },
        "source-volume-digest": { type: "string" },
        "source-segmentation": { type: "string" },
        "source-segmentation-digest": { type: "string" },
        "authorized-roi": { type: "string" },
        offset: { type: "string" },
        dimensions: { type: "string" },
        dtype: { type: "string" },
        format: { type: "string" },
        "measurement-kind": { type: "string" },
        unit: { type: "string" },
        "expected-sha256": { type: "string" },
        "out-dir": { type: "string" },
        "max-output-bytes": { type: "string" },
        compression: { type: "string" },
        "nifti-version": { type: "string" },
        "omit-empty-frames": { type: "boolean" },
        "include-empty-frames": { type: "boolean" },
        "series-description": { type: "string" },
        "export-id": { type: "string" },
        export: { type: "string" },
        run: { type: "string" },
        "run-id": { type: "string" },
        title: { type: "string" },
        question: { type: "string" },
        "input-rev": { type: "string", multiple: true },
        "input-revisions-json": { type: "string" },
        "budget-json": { type: "string" },
        "max-steps": { type: "string" },
        "max-observations": { type: "string" },
        "max-jobs": { type: "string" },
        "max-duration-ms": { type: "string" },
        baseline: { type: "string" },
        "items-json": { type: "string" },
        "items-file": { type: "string" },
        "max-frames": { type: "string" },
        "max-pixels": { type: "string" },
        "max-bytes": { type: "string" },
        "max-elapsed-ms": { type: "string" },
        "fill-in-for": { type: "string" },
        "verification-id": { type: "string" },
        "require-verification": { type: "boolean" },
        "verification-pillars": { type: "string" },
        "step-id": { type: "string" },
        "parent-step": { type: "string" },
        "event-kind": { type: "string" },
        "step-status": { type: "string" },
        "inputs-json": { type: "string" },
        "outputs-json": { type: "string" },
        "receipt-op": { type: "string" },
        job: { type: "string" },
        "obs-ref-json": { type: "string" },
        "duration-ms": { type: "string" },
        "error-code": { type: "string" },
        "error-message": { type: "string" },
        initiator: { type: "string" },
        "retention-limit": { type: "string" },
        "no-events": { type: "boolean" },
        "rest-list": { type: "boolean" },
        "manifest-id": { type: "string" },
        manifest: { type: "string" },
        "manifest-rev": { type: "string" },
        "to-seq": { type: "string" },
        "new-run-id": { type: "string" },
        step: { type: "string", multiple: true },
        tolerance: { type: "string" },
        "env-version": { type: "string" },
        "auth-id": { type: "string" },
        decision: { type: "string" },
        purpose: { type: "string" },
        code: { type: "string" },
        "code-file": { type: "string" },
        "env-lock-json": { type: "string" },
        "input-scope-json": { type: "string" },
        "expected-outputs-json": { type: "string" },
        "ttl-ms": { type: "string" },
        "save-draft-only": { type: "boolean" },
        "binding-digest": { type: "string" },
        "write-intent": { type: "string" },
        "requested-by": { type: "string" },
        "code-sha256": { type: "string" },
        "lockfile-sha256": { type: "string" },
        "project-name": { type: "string" },
        "duplicate-strategy": { type: "string" },
        "max-import-bytes": { type: "string" },
        "max-import-entries": { type: "string" },
        "backup-id": { type: "string" },
        "source-workspace-dir": { type: "string" },
        "source-quiesced": { type: "string" },
        "max-restore-bytes": { type: "string" },
        "max-restore-entries": { type: "string" },
        host: { type: "string" },
        port: { type: "string" },
        "workspace-id": { type: "string" },
        web: { type: "boolean" },
        "web-dir": { type: "string" },
        "allowed-embed-origins": { type: "string" },
        "allowed-import-roots": { type: "string" },
        "browser-token": { type: "string" },
        "read-only-token": { type: "string" },
        "cli-token": { type: "string" },
        "browser-origin": { type: "string" },
        "no-persistent-worker": { type: "boolean" },
        "server-entry": { type: "string" },
        model: { type: "string" },
        "default-model": { type: "string" },
        backend: { type: "string" },
        device: { type: "string" },
        "gpu-concurrency": { type: "string" },
        "auto-reconstruct-3d": { type: "boolean" },
        "model-endpoint": { type: "string" },
        "verify-only": { type: "boolean" },
        "fallback-to-cpu": { type: "boolean" },
        "include-disabled": { type: "boolean" },
        "fractional-threshold": { type: "string" },
        "fill-holes-mode": { type: "string" },
        "top-k": { type: "string" },
        "min-volume-mm3": { type: "string" },
        axis: { type: "string" },
        "key-slices": { type: "string" },
        seeds: { type: "string" },
        method: { type: "string" },
        lower: { type: "string" },
        upper: { type: "string" },
        multiplier: { type: "string" },
        iterations: { type: "string" },
        "init-radius": { type: "string" },
        "combine-mode": { type: "string" },
        "max-radius-mm": { type: "string" },
        "max-growth-voxels": { type: "string" },
        "expected-revision": { type: "string" },
        "allowed-segments": { type: "string" },
        fixed: { type: "string" },
        moving: { type: "string" },
        "transform-type": { type: "string" },
        "histogram-bins": { type: "string" },
        "max-iterations": { type: "string" },
        "sampling-percentage": { type: "string" },
        "sampling-seed": { type: "string" },
        organ: { type: "string" },
        vessels: { type: "string" },
        "compute-centerline": { type: "boolean" },
        "centerline-segment": { type: "string" },
        "centerline-endpoints": { type: "string" },
        registration: { type: "string" },
        "spec-json": { type: "string" },
        "whole-liver": { type: "string" },
        "reference-remnant": { type: "string" },
        lesions: { type: "string" },
        "plan-a-json": { type: "string" },
        "plan-b-json": { type: "string" },
        "remnant-side": { type: "string" },
        "swap-ab": { type: "boolean" },
        "no-persist": { type: "boolean" },
        module: { type: "string" },
      },
    })

    const { values, positionals } = parsed
    const jsonMode = Boolean(values.json)
    const cmd = positionals[0]

    if (!cmd || cmd === "help" || values.help) {
      const targetCommand =
        cmd === "help" ? positionals[1] : cmd
      const helpText = formatCommandHelpText(targetCommand)
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              ...(targetCommand ? { command: targetCommand } : {}),
              usage: helpText.trim(),
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(helpText)
      }
      return 0
    }

    // Local loopback service launcher (MS-63 / WEB-01.b) — zero static dependency on server or Studio!
    if (cmd === "serve") {
      const workspaceDirRaw = (values.workspace ?? positionals[1])?.trim()
      if (!workspaceDirRaw) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: 'Missing required "--workspace <dir>" for "medical serve".',
          httpStatus: 400,
          retryable: false,
          suggestions: ['Run: medical serve --workspace ./research [--web]'],
        })
      }

      const rawHost = values.host?.trim() || "127.0.0.1"
      const parsedHost = LoopbackHostSchema.safeParse(rawHost)
      if (!parsedHost.success) {
        throw new MedicalSpatialApiError({
          code: "PERMISSION_DENIED",
          message:
            'Core service binds strictly to loopback hosts ("127.0.0.1", "localhost", or "::1").',
          httpStatus: 403,
          retryable: false,
          details: { reason: "DISALLOWED_REMOTE_HOST" },
        })
      }

      const rawPort = values.port?.trim()
      let port = 43100
      if (rawPort !== undefined) {
        const parsedPort = Number(rawPort)
        if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--port" must be an integer between 0 and 65535.',
            httpStatus: 400,
            retryable: false,
          })
        }
        port = parsedPort
      }

      const webEnabled = Boolean(values.web || values["web-dir"]?.trim())
      const explicitWebDir = values["web-dir"]?.trim()
      if (explicitWebDir) {
        const resolvedWeb = resolve(explicitWebDir)
        if (!existsSync(join(resolvedWeb, "index.html"))) {
          throw new MedicalSpatialApiError({
            code: "RESOURCE_NOT_FOUND",
            message:
              'Specified "--web-dir" does not contain a built index.html bundle.',
            httpStatus: 404,
            retryable: false,
          })
        }
      }

      const rawEmbedOrigins = values["allowed-embed-origins"]?.trim()
      if (rawEmbedOrigins) {
        const parts = rawEmbedOrigins
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        for (const origin of parts) {
          let validOrigin = false
          if (origin !== "*" && !origin.includes("*")) {
            try {
              const u = new URL(origin)
              validOrigin =
                (u.protocol === "http:" || u.protocol === "https:") &&
                u.origin === origin &&
                u.pathname === "/" &&
                u.search === "" &&
                u.hash === ""
            } catch {
              validOrigin = false
            }
          }
          if (!validOrigin) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--allowed-embed-origins" requires comma-separated exact http(s) origins without wildcards or paths.',
              httpStatus: 400,
              retryable: false,
            })
          }
        }
      }

      const cliDir = dirname(fileURLToPath(import.meta.url))
      const env = io.env ?? process.env
      const serverEntryCandidates = [
        values["server-entry"]?.trim(),
        env.MS_SERVER_ENTRY?.trim(),
        resolve(cliDir, "..", "..", "..", "apps", "server", "dist", "index.js"),
        resolve(process.cwd(), "apps", "server", "dist", "index.js"),
      ].filter((p): p is string => Boolean(p))

      const serverEntry = serverEntryCandidates.find((p) => existsSync(p))
      if (!serverEntry) {
        throw new MedicalSpatialApiError({
          code: "RESOURCE_NOT_FOUND",
          message:
            "Built Core server entrypoint not found. Run `pnpm build` or pass --server-entry / MS_SERVER_ENTRY.",
          httpStatus: 404,
          retryable: false,
        })
      }

      const serverArgs: string[] = [
        serverEntry,
        "--workspace",
        resolve(workspaceDirRaw),
        "--host",
        parsedHost.data,
        "--port",
        String(port),
      ]
      if (values["workspace-id"]?.trim()) {
        serverArgs.push("--workspace-id", values["workspace-id"].trim())
      }
      if (webEnabled) {
        serverArgs.push("--web")
      }
      if (explicitWebDir) {
        serverArgs.push("--web-dir", resolve(explicitWebDir))
      }
      if (rawEmbedOrigins) {
        serverArgs.push("--allowed-embed-origins", rawEmbedOrigins)
      }
      if (values["allowed-import-roots"]?.trim()) {
        serverArgs.push("--allowed-import-roots", values["allowed-import-roots"].trim())
      }
      if (values["browser-token"]?.trim()) {
        serverArgs.push("--browser-token", values["browser-token"].trim())
      }
      if (values["read-only-token"]?.trim()) {
        serverArgs.push("--read-only-token", values["read-only-token"].trim())
      }
      if (values["cli-token"]?.trim()) {
        serverArgs.push("--cli-token", values["cli-token"].trim())
      }
      if (values["browser-origin"]?.trim()) {
        serverArgs.push("--browser-origin", values["browser-origin"].trim())
      }
      if (values["no-persistent-worker"]) {
        serverArgs.push("--no-persistent-worker")
      }
      if (jsonMode) {
        serverArgs.push("--json")
      }

      const spawnFn = io.spawn ?? nodeSpawn
      const child = spawnFn(process.execPath, serverArgs, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })

      child.stdout?.on("data", (chunk: Buffer | string) => {
        io.stdout(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
      })
      child.stderr?.on("data", (chunk: Buffer | string) => {
        io.stderr(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
      })

      const forwardSigint = () => {
        child.kill("SIGINT")
      }
      const forwardSigterm = () => {
        child.kill("SIGTERM")
      }
      process.on("SIGINT", forwardSigint)
      process.on("SIGTERM", forwardSigterm)

      const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
        child.on("error", (err) => rejectExit(err))
        child.on("close", (code) => resolveExit(code ?? 0))
      }).finally(() => {
        process.off("SIGINT", forwardSigint)
        process.off("SIGTERM", forwardSigterm)
      })

      return exitCode
    }

    // Offline workspace backup verifier (MS-56 / BACKUP-01) — requires ZERO running Core server or token!
    if (cmd === "workspace" && positionals[1] === "verify-backup") {
      const backupPath = (positionals[2] ?? values.path)?.trim()
      if (!backupPath) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message:
            'Missing <backupPath> for "medical workspace verify-backup <path>".',
          httpStatus: 400,
          retryable: false,
        })
      }
      if (!existsSync(backupPath)) {
        throw new MedicalSpatialApiError({
          code: "RESOURCE_NOT_FOUND",
          message: "Workspace backup file does not exist.",
          httpStatus: 404,
          retryable: false,
        })
      }
      const createNodeSha256 = (): StreamingSha256Hasher => {
        const hash = createHash("sha256")
        return {
          update(chunk: Uint8Array): void {
            hash.update(chunk)
          },
          digestHex(): string {
            return hash.digest("hex")
          },
        }
      }
      const verified = await verifyWorkspaceBackupStream(
        createReadStream(backupPath, { highWaterMark: 1024 * 1024 }),
        { createSha256: createNodeSha256 },
      )
      const report: WorkspaceBackupVerifyReport = verified.report
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: report.ok,
              operationId: "workspace.verifyBackup",
              data: report,
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Workspace backup verification: ${report.ok ? "OK" : "FAILED"} (${report.format}${report.formatVersion ? ` v${report.formatVersion}` : ""})\n` +
            `Backup: ${report.backupId ?? "(unknown)"} | Workspace: ${report.workspaceId ?? "(unknown)"} | SQLite schema: v${report.sqliteSchemaVersion ?? "?"}\n` +
            `Archive: ${report.archiveByteLength} bytes | sha256=${report.archiveSha256}\n` +
            `Manifest digest: ${report.manifestDigestSha256 ?? "(invalid)"}\n` +
            `Verified assets: ${report.verifiedAssetCount} | TAR entries: ${report.tarEntryCount}\n`,
        )
        if (report.issues.length > 0) {
          io.stdout(`Issues (${report.issues.length}):\n`)
          for (const issue of report.issues) {
            io.stdout(
              `  - [${issue.severity.toUpperCase()} ${issue.code}] ${issue.message}\n`,
            )
          }
        }
      }
      return report.ok ? 0 : 4
    }

    // Offline project bundle verifier (MS-54 / PROJ-02.a) — requires ZERO running Core server or token!
    if (cmd === "project" && positionals[1] === "verify-bundle") {
      const bundlePath = (positionals[2] ?? values.path)?.trim()
      if (!bundlePath) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message:
            'Missing <bundlePath> for "medical project verify-bundle <path>".',
          httpStatus: 400,
          retryable: false,
        })
      }
      if (!existsSync(bundlePath)) {
        throw new MedicalSpatialApiError({
          code: "RESOURCE_NOT_FOUND",
          message: "Project bundle file does not exist.",
          httpStatus: 404,
          retryable: false,
        })
      }
      const createNodeSha256 = (): StreamingSha256Hasher => {
        const hash = createHash("sha256")
        return {
          update(chunk: Uint8Array): void {
            hash.update(chunk)
          },
          digestHex(): string {
            return hash.digest("hex")
          },
        }
      }
      const verified = await verifyProjectBundleStream(
        createReadStream(bundlePath, { highWaterMark: 1024 * 1024 }),
        { createSha256: createNodeSha256 },
      )
      const report: ProjectBundleVerifyReport = verified.report
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: report.ok,
              operationId: "project.verifyBundle",
              data: report,
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Bundle verification: ${report.ok ? "OK" : "FAILED"} (${report.format}${report.formatVersion ? ` v${report.formatVersion}` : ""})\n` +
            `Snapshot: ${report.exportSnapshotId ?? "(unknown)"} | Project: ${report.sourceProjectId ?? "(unknown)"}${report.projectName ? ` (${report.projectName})` : ""}\n` +
            `Entry scene: ${report.entrySceneRef ? `${report.entrySceneRef.id}@${report.entrySceneRef.revision}` : "(none)"}\n` +
            `Archive: ${report.archiveByteLength} bytes | sha256=${report.archiveSha256}\n` +
            `Manifest digest: ${report.manifestDigestSha256 ?? "(invalid)"}\n` +
            `Counts: tarEntries=${report.counts.tarEntries}, artifacts=${report.counts.artifacts}, revisions=${report.counts.revisions}, assets=${report.counts.assets} (${report.counts.totalAssetBytes} bytes), drafts=${report.counts.drafts}, reviews=${report.counts.sourceReviews}, comments=${report.counts.comments}, archivedRuns=${report.counts.archivedResearchRuns}\n`,
        )
        if (report.issues.length > 0) {
          io.stdout(`Issues (${report.issues.length}):\n`)
          for (const issue of report.issues) {
            io.stdout(
              `  - [${issue.severity.toUpperCase()} ${issue.code}] ${issue.message}\n`,
            )
          }
        }
      }
      return report.ok ? 0 : 4
    }

    if (cmd === "module" && positionals[1] === "list") {
      return handleModuleListCommand({ jsonMode, io })
    }

    const baseUrl = requireUrl(values.url, env)
    const token = resolveToken(values.token, env)
    const contextFilePath = resolveContextFilePath(values["context-file"], env)
    const cliContext = readCliContext(contextFilePath)
    const workspaceId = resolveWorkspace(values.workspace, env, cliContext)
    const projectId = resolveProject(
      values.project,
      env,
      cliContext,
      workspaceId,
    )
    const protocolVersion =
      values["protocol-version"]?.trim() ||
      env.MS_PROTOCOL_VERSION?.trim() ||
      undefined

    const client = createClient({
      baseUrl,
      token,
      workspaceId,
      projectId,
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
      fetch: io.fetch,
    })

    const runCliAsyncP1Operation = async (
      operationId: string,
      payload: Record<string, unknown>,
      opts: {
        readonly wsId: string
        readonly projId: string
        readonly keyPrefix: string
        readonly timeoutMs?: number
      },
    ): Promise<number> => {
      const idempotencyKey =
        values["idempotency-key"]?.trim() ||
        `cli-${opts.keyPrefix}-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const expectedLatestRevision =
        values["expected-latest-revision"] !== undefined
          ? parseIntArg(
              values["expected-latest-revision"],
              "expected-latest-revision",
            )
          : undefined
      const submitRes = await client.executeOperation(operationId, payload, {
        workspaceId: opts.wsId,
        projectId: opts.projId,
        idempotencyKey,
        ...(expectedLatestRevision !== undefined
          ? { expectedLatestRevision }
          : {}),
      })
      if (isAsyncOperationResponse(submitRes) && !values["no-wait"]) {
        const finalJob = await client.waitForJob(submitRes.jobId, {
          workspaceId: opts.wsId,
          timeoutMs: opts.timeoutMs ?? 180_000,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: finalJob.status === "succeeded",
                operationId: finalJob.operationId,
                jobId: finalJob.jobId,
                replayed: submitRes.replayed ?? false,
                data: finalJob,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(formatJobSummary(finalJob))
        }
        if (finalJob.status === "succeeded") return 0
        return exitCodeForErrorCode(
          finalJob.error?.code ??
            (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"),
        )
      }
      if (jsonMode) {
        io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
      } else if (isAsyncOperationResponse(submitRes)) {
        io.stdout(`Accepted ${operationId} job ${submitRes.jobId}\n`)
      }
      return 0
    }

    if (cmd === "health") {
      const health = await client.health({
        verifyImports: Boolean(values["verify-imports"]),
      })
      if (jsonMode) {
        io.stdout(`${JSON.stringify(health, null, 2)}\n`)
      } else {
        io.stdout(
          `Status: ${health.data.status} (sqlite=${health.data.sqlite.status}, worker=${health.data.worker.status})\n`,
        )
      }
      return 0
    }

    if (cmd === "workspace") {
      const sub = positionals[1]

      if (sub === "inspect") {
        const wsId = requireWorkspaceId(workspaceId)
        const projectLimit =
          values.limit !== undefined
            ? parseIntArg(values.limit, "limit")
            : undefined
        const info = await client.workspaceInspect({
          workspaceId: wsId,
          projectLimit,
          projectCursor: values.cursor?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "workspace.inspect", data: info },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Workspace: ${info.workspaceId} (protocol=v${info.protocolVersion}, schema=v${info.schemaVersion})\n` +
              `Authorized projects (${info.totalProjectCount}): ${info.projects.map((p) => `${p.projectId} (${p.name})`).join(", ") || "(none)"}\n` +
              `Active jobs: ${info.activeJobs.length} | Available ops: ${info.availableOperationIds.join(", ")}\n`,
          )
        }
        return 0
      }

      if (sub === "backup") {
        const wsId = requireWorkspaceId(workspaceId)
        const maxOutputBytes =
          values["max-output-bytes"] !== undefined
            ? parseIntArg(values["max-output-bytes"], "max-output-bytes")
            : undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-ws-backup-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const backed = await client.workspaces.open(wsId).backup({
          backupId: values["backup-id"]?.trim() || undefined,
          maxOutputBytes,
          idempotencyKey,
        })

        let downloaded = false
        const outPath = values.out?.trim()
        if (outPath) {
          const downloadedAsset = await client.assets.read(
            backed.data.packageAsset.assetId,
            { workspaceId: wsId },
          )
          const actualSha = createHash("sha256")
            .update(downloadedAsset.bytes)
            .digest("hex")
          if (actualSha !== backed.data.packageAsset.sha256) {
            throw new MedicalSpatialApiError({
              code: "CORRUPT_ASSET",
              message:
                "Downloaded workspace backup SHA-256 did not match packageAsset digest.",
              httpStatus: 422,
              retryable: true,
              operationId: "workspace.backup",
            })
          }
          mkdirSync(dirname(resolve(outPath)), { recursive: true })
          writeFileSync(resolve(outPath), downloadedAsset.bytes)
          downloaded = true
        }

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "workspace.backup",
                replayed: backed.replayed,
                downloaded,
                data: backed.data,
                receipt: backed.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Backed up workspace ${backed.data.workspaceId} -> ${backed.data.backupId} (${backed.data.format} SQLite v${backed.data.sqliteSchemaVersion})${backed.replayed ? " [replayed]" : ""}\n` +
              `Package: ${backed.data.packageFileName} (${backed.data.packageAsset.byteLength} bytes, sha256=${backed.data.packageAsset.sha256.slice(0, 12)}...)\n` +
              `Manifest digest: ${backed.data.manifestDigestSha256}\n` +
              `Inventory: projects=${backed.data.inventorySummary.projects}, artifacts=${backed.data.inventorySummary.artifacts}, revisions=${backed.data.inventorySummary.revisions}, approvedHeads=${backed.data.inventorySummary.approvedHeads}, assets=${backed.data.inventorySummary.assets}\n`,
          )
        }
        return 0
      }

      if (sub === "inspect-backup") {
        const wsId = requireWorkspaceId(workspaceId)
        const targetBackupId = (positionals[2] ?? values["backup-id"])?.trim()
        if (!targetBackupId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing <backupId> for "medical workspace inspect-backup <backupId>".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const record = await client.workspaces
          .open(wsId)
          .inspectBackup(targetBackupId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "workspace.inspectBackup", data: record },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Workspace backup: ${record.backupId} (${record.format} v${record.formatVersion}) workspace=${record.workspaceId} SQLite=v${record.sqliteSchemaVersion}\n` +
              `Package asset: ${record.packageAsset.assetId} (${record.packageAsset.byteLength} bytes)\n` +
              `Manifest digest: ${record.manifestDigestSha256}\n`,
          )
        }
        return 0
      }

      if (sub === "restore") {
        const backupPath = (positionals[2] ?? values.path)?.trim()
        if (!backupPath) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing <backupPath> for "medical workspace restore <backupPath> --target <emptyDir>".',
            httpStatus: 400,
            retryable: false,
          })
        }
        if (!existsSync(backupPath)) {
          throw new MedicalSpatialApiError({
            code: "RESOURCE_NOT_FOUND",
            message: "Workspace backup file does not exist.",
            httpStatus: 404,
            retryable: false,
          })
        }
        const targetDir = values.target?.trim()
        if (!targetDir) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--target <emptyDir>" is required for "medical workspace restore".',
            httpStatus: 400,
            retryable: false,
          })
        }
        let sourceQuiesced: boolean | undefined
        if (values["source-quiesced"]?.trim()) {
          const raw = values["source-quiesced"].trim()
          if (raw === "true") sourceQuiesced = true
          else if (raw === "false") sourceQuiesced = false
          else {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--source-quiesced" must be "true" or "false".',
              httpStatus: 400,
              retryable: false,
            })
          }
        }
        const maxRestoreBytes =
          values["max-restore-bytes"] !== undefined
            ? parseIntArg(values["max-restore-bytes"], "max-restore-bytes")
            : undefined
        const maxRestoreEntries =
          values["max-restore-entries"] !== undefined
            ? parseIntArg(values["max-restore-entries"], "max-restore-entries")
            : undefined

        const explicitRestoreWorkspaceId =
          values.workspace?.trim() || env.MS_WORKSPACE_ID?.trim() || undefined
        const backupBytes = new Uint8Array(readFileSync(backupPath))
        const restored = await client.restoreWorkspace({
          ...(explicitRestoreWorkspaceId
            ? { workspaceId: explicitRestoreWorkspaceId }
            : {}),
          backupBytes,
          targetWorkspaceDir: resolve(targetDir),
          ...(values["source-workspace-dir"]?.trim()
            ? { sourceWorkspaceDir: resolve(values["source-workspace-dir"].trim()) }
            : {}),
          ...(sourceQuiesced !== undefined ? { sourceQuiesced } : {}),
          ...(maxRestoreBytes !== undefined ? { maxRestoreBytes } : {}),
          ...(maxRestoreEntries !== undefined ? { maxRestoreEntries } : {}),
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "workspace.restore",
                data: restored,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Restored workspace ${restored.workspaceId} from backup ${restored.backupId} (SQLite v${restored.sqliteSchemaVersion}, verifyOk=${restored.verifyOk})\n` +
              `Inventory: projects=${restored.postRestoreInventory.projects}, artifacts=${restored.postRestoreInventory.artifacts}, revisions=${restored.postRestoreInventory.revisions}, approvedHeads=${restored.postRestoreInventory.approvedHeads}, assets=${restored.restoredAssetCount}\n` +
              `Reconciled jobs: ${restored.reconciledJobIds.length} | Active host leases inherited: ${restored.activeHostLeasesInherited} (reauthRequired=${restored.reauthRequired})\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown workspace subcommand "${sub ?? ""}". Expected "inspect", "backup", "inspect-backup", "verify-backup", or "restore".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "project") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)

      if (sub === "create") {
        const name = values.name?.trim()
        if (!name) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--name <name>" is required for "medical project create".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-proj-create-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const created = await client.projects.create({
          workspaceId: wsId,
          name,
          projectId: values["project-id"]?.trim() || undefined,
          idempotencyKey,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "project.create",
                replayed: created.replayed,
                data: {
                  schemaVersion: SCHEMA_VERSION,
                  workspaceId: created.workspaceId,
                  projectId: created.projectId,
                  project: created.project,
                },
                receipt: created.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Project: ${created.projectId} (${created.project.name}) workspace=${created.workspaceId}${created.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "list") {
        const limit =
          values.limit !== undefined ? parseIntArg(values.limit, "limit") : undefined
        const listed = await client.projects.list({
          workspaceId: wsId,
          limit,
          cursor: values.cursor?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "project.list", data: listed },
              null,
              2,
            )}\n`,
          )
        } else if (listed.items.length === 0) {
          io.stdout(`No authorized projects in workspace ${listed.workspaceId}.\n`)
        } else {
          for (const proj of listed.items) {
            io.stdout(
              `${proj.projectId}\t${proj.name}\tartifacts=${proj.artifactCount}${proj.entrySceneRef ? `\tscene=${proj.entrySceneRef.id}@${proj.entrySceneRef.revision}` : ""}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "use") {
        const targetProjectId = positionals[2]?.trim()
        if (!targetProjectId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Missing <projectId> for "medical project use <projectId>".',
            httpStatus: 400,
            retryable: false,
          })
        }
        // Verify project exists and caller is authorized BEFORE persisting local CLI context
        const inspected = await client.projects
          .open(targetProjectId, { workspaceId: wsId })
          .inspect({ limit: 1 })
        const updatedAt = new Date().toISOString()
        writeCliContext(contextFilePath, {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: inspected.workspaceId,
          projectId: inspected.projectId,
          updatedAt,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "project.use",
                data: {
                  schemaVersion: SCHEMA_VERSION,
                  workspaceId: inspected.workspaceId,
                  projectId: inspected.projectId,
                  project: inspected.project,
                  persisted: true,
                  updatedAt,
                },
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Selected project ${inspected.projectId} (${inspected.project.name}) in workspace ${inspected.workspaceId} (local CLI context only).\n`,
          )
        }
        return 0
      }

      if (sub === "inspect") {
        const targetProjectId = requireProjectId(
          positionals[2]?.trim() || projectId,
        )
        const kind = parseArtifactKindFlag(values.kind)
        const limit =
          values.limit !== undefined ? parseIntArg(values.limit, "limit") : undefined
        const inspected = await client.projects
          .open(targetProjectId, { workspaceId: wsId })
          .inspect({
            kind,
            limit,
            cursor: values.cursor?.trim() || undefined,
          })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "project.inspect", data: inspected },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Project: ${inspected.projectId} (${inspected.project.name}) workspace=${inspected.workspaceId}\n` +
              `Entry scene: ${inspected.entrySceneRef ? `${inspected.entrySceneRef.id}@${inspected.entrySceneRef.revision}` : "(none)"}\n` +
              `Artifacts (${inspected.totalArtifactCount}):\n`,
          )
          for (const entry of inspected.artifacts) {
            io.stdout(
              `  - ${entry.pinnedRef.id}@${entry.pinnedRef.revision} [${entry.artifact.kind}] "${entry.artifact.name}" sha256=${entry.latestContentSha256.slice(0, 12)}...\n`,
            )
          }
        }
        return 0
      }

      if (sub === "export") {
        const targetProjectId = requireProjectId(
          positionals[2]?.trim() || projectId,
        )
        const maxOutputBytes =
          values["max-output-bytes"] !== undefined
            ? parseIntArg(values["max-output-bytes"], "max-output-bytes")
            : undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-proj-export-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const exported = await client.projects
          .open(targetProjectId, { workspaceId: wsId })
          .export({
            exportId: values["export-id"]?.trim() || undefined,
            maxOutputBytes,
            idempotencyKey,
          })

        let downloaded = false
        const outPath = values.out?.trim()
        if (outPath) {
          const downloadedAsset = await client.assets.read(
            exported.output.packageAsset.assetId,
            { workspaceId: wsId, projectId: targetProjectId },
          )
          const actualSha = createHash("sha256")
            .update(downloadedAsset.bytes)
            .digest("hex")
          if (actualSha !== exported.output.packageAsset.sha256) {
            throw new MedicalSpatialApiError({
              code: "CORRUPT_ASSET",
              message:
                "Downloaded project bundle SHA-256 did not match packageAsset digest.",
              httpStatus: 422,
              retryable: true,
              operationId: "project.export",
            })
          }
          mkdirSync(dirname(resolve(outPath)), { recursive: true })
          writeFileSync(resolve(outPath), downloadedAsset.bytes)
          downloaded = true
        }

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "project.export",
                jobId: exported.jobId,
                replayed: exported.replayed,
                downloaded,
                data: exported.output,
                receipt: exported.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Exported project ${exported.output.projectId} -> ${exported.output.exportId} (${exported.output.format})\n` +
              `Snapshot: ${exported.output.exportSnapshotId} | Package: ${exported.output.packageFileName} (${exported.output.packageAsset.byteLength} bytes, sha256=${exported.output.packageAsset.sha256.slice(0, 12)}...)\n` +
              `Manifest digest: ${exported.output.manifestDigestSha256}\n` +
              `Boundary: artifacts=${exported.output.snapshotBoundary.artifactCount}, revisions=${exported.output.snapshotBoundary.revisionCount}, assets=${exported.output.snapshotBoundary.assetCount}, comments=${exported.output.snapshotBoundary.commentCount}, reviews=${exported.output.snapshotBoundary.reviewCount}, archivedRuns=${exported.output.snapshotBoundary.archivedRunCount}\n`,
          )
        }
        return 0
      }

      if (sub === "inspect-export") {
        const targetExportId = (positionals[2] ?? values["export-id"] ?? values.export)?.trim()
        if (!targetExportId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing <exportId> for "medical project inspect-export <exportId>".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const targetProjectId = requireProjectId(projectId)
        const record = await client.projects
          .open(targetProjectId, { workspaceId: wsId })
          .inspectProjectExport(targetExportId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "project.inspectExport", data: record },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Project export: ${record.exportId} (${record.format} v${record.formatVersion}) project=${record.projectId}\n` +
              `Package asset: ${record.packageAsset.assetId} (${record.packageAsset.byteLength} bytes)\n` +
              `Manifest digest: ${record.manifestDigestSha256}\n`,
          )
        }
        return 0
      }

      if (sub === "import") {
        const bundlePath = (positionals[2] ?? values.path)?.trim()
        if (!bundlePath) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing <bundlePath> for "medical project import <bundlePath>".',
            httpStatus: 400,
            retryable: false,
          })
        }
        if (!existsSync(bundlePath)) {
          throw new MedicalSpatialApiError({
            code: "RESOURCE_NOT_FOUND",
            message: "Project bundle file does not exist.",
            httpStatus: 404,
            retryable: false,
          })
        }

        let duplicateStrategy: ProjectImportDuplicateStrategy | undefined
        if (values["duplicate-strategy"]?.trim()) {
          const parsedStrat = ProjectImportDuplicateStrategySchema.safeParse(
            values["duplicate-strategy"].trim(),
          )
          if (!parsedStrat.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--duplicate-strategy" must be "prompt" or "create_new_copy".',
              httpStatus: 400,
              retryable: false,
            })
          }
          duplicateStrategy = parsedStrat.data
        }

        let maxImportBytes: number | undefined
        if (values["max-import-bytes"]?.trim()) {
          const n = Number(values["max-import-bytes"].trim())
          if (!Number.isSafeInteger(n) || n <= 0) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--max-import-bytes" must be a positive integer.',
              httpStatus: 400,
              retryable: false,
            })
          }
          maxImportBytes = n
        }

        let maxImportEntries: number | undefined
        if (values["max-import-entries"]?.trim()) {
          const n = Number(values["max-import-entries"].trim())
          if (!Number.isSafeInteger(n) || n <= 0) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--max-import-entries" must be a positive integer.',
              httpStatus: 400,
              retryable: false,
            })
          }
          maxImportEntries = n
        }

        const bundleBytes = new Uint8Array(readFileSync(bundlePath))
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-proj-import-${randomUUID().replaceAll("-", "").slice(0, 16)}`

        const projectNameOverride =
          values["project-name"]?.trim() || values.name?.trim()
        const imported = await client.importProject({
          workspaceId: wsId,
          bundleBytes,
          ...(values["project-id"]?.trim()
            ? { projectId: values["project-id"].trim() }
            : {}),
          ...(projectNameOverride ? { projectName: projectNameOverride } : {}),
          ...(duplicateStrategy ? { duplicateStrategy } : {}),
          ...(maxImportBytes !== undefined ? { maxImportBytes } : {}),
          ...(maxImportEntries !== undefined ? { maxImportEntries } : {}),
          idempotencyKey,
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "project.import",
                replayed: imported.replayed,
                data: imported.data,
                receipt: imported.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Imported project -> ${imported.data.projectId} ("${imported.data.projectName}")${imported.replayed ? " [replayed]" : ""}\n` +
              `Source: ${imported.data.sourceWorkspaceId}/${imported.data.sourceProjectId} snapshot=${imported.data.sourceSnapshotId}\n` +
              `Entry scene: ${imported.data.entrySceneRef ? `${imported.data.entrySceneRef.id}@${imported.data.entrySceneRef.revision}` : "(none)"}\n` +
              `Counts: artifacts=${imported.data.counts.artifacts}, revisions=${imported.data.counts.revisions}, assets=${imported.data.counts.assets}, comments=${imported.data.counts.comments}, archivedRuns=${imported.data.counts.archivedResearchRuns}, sourceReviews=${imported.data.counts.sourceReviews}\n` +
              `Scripts static only: ${imported.data.scriptStaticOnly} (scriptExecutions=${imported.data.scriptExecutions})\n`,
          )
        }
        return 0
      }

      if (sub === "provenance") {
        const targetProjectId = requireProjectId(
          positionals[2]?.trim() || projectId,
        )
        const prov = await client.projects
          .open(targetProjectId, { workspaceId: wsId })
          .inspectProvenance()
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "project.inspectImportProvenance",
                data: prov,
              },
              null,
              2,
            )}\n`,
          )
        } else if (!prov.imported || !prov.provenance) {
          io.stdout(
            `Project ${prov.projectId} is a locally created project (no import provenance).\n`,
          )
        } else {
          const p = prov.provenance
          io.stdout(
            `Imported Project Provenance: ${p.projectId} ("${p.projectName}")\n` +
              `Source: ${p.sourceWorkspaceId}/${p.sourceProjectId} snapshot=${p.sourceSnapshotId}\n` +
              `Manifest digest: ${p.manifestDigestSha256}\n` +
              `Provenance chain hops: ${p.sourceProvenanceChain.length}\n` +
              `Source reference revisions: ${p.sourceReferenceRevisions.length}\n`,
          )
          for (const ref of p.sourceReferenceRevisions) {
            io.stdout(
              `  - ${ref.sourceArtifactId}@${ref.sourceRevision} -> ${ref.localArtifactId}@${ref.localRevision} [${ref.localApprovalStatus}] (${ref.statusBadge})\n`,
            )
          }
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown project subcommand "${sub ?? ""}". Expected "create", "list", "use", "inspect", "export", "inspect-export", "import", "provenance", or "verify-bundle".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "study") {
      const sub = positionals[1]
      if (sub !== "import") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown study subcommand "${sub ?? ""}". Expected "import".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const rawDir = values.path?.trim()
      if (!rawDir) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: 'Flag "--path <dir>" is required for "medical study import".',
          httpStatus: 400,
          retryable: false,
        })
      }
      const directoryPath = resolve(rawDir)
      const idempotencyKey =
        values["idempotency-key"]?.trim() ||
        `cli-study-import-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const name = values.name?.trim() || undefined

      const submitRes = await client.executeOperation(
        "study.import",
        {
          source: { kind: "directory", directoryPath },
          ...(name ? { name } : {}),
        },
        {
          workspaceId: wsId,
          projectId: projId,
          idempotencyKey,
        },
      )

      if (isAsyncOperationResponse(submitRes) && values.wait) {
        io.stderr(
          `[medical] waiting for study.import job ${submitRes.jobId}...\n`,
        )
        const finalJob = await client.waitForJob(submitRes.jobId, {
          workspaceId: wsId,
          timeoutMs: 120_000,
          onProgress: (job) => {
            if (job.progress) {
              io.stderr(
                `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
              )
            }
          },
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: finalJob.status === "succeeded",
                operationId: finalJob.operationId,
                jobId: finalJob.jobId,
                replayed: submitRes.replayed ?? false,
                data: finalJob,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(formatJobSummary(finalJob))
        }

        if (finalJob.status === "succeeded") {
          return 0
        }
        const errCode =
          finalJob.error?.code ??
          (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
        return exitCodeForErrorCode(errCode)
      }

      if (jsonMode) {
        io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
      } else if (isAsyncOperationResponse(submitRes)) {
        io.stdout(
          `Accepted study.import job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
        )
      } else {
        io.stdout(`Completed study.import\n`)
      }
      return 0
    }

    if (cmd === "segmentation" || cmd === "seg") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)

      if (sub === "import") {
        const volumeArg = values.volume?.trim()
        if (!volumeArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--volume <artifactId>@<revision>" is required for "medical segmentation import".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const volumeRef = parsePinnedArtifactRef(volumeArg)
        const rawPath = values.path?.trim()
        const rawUpload = values.upload?.trim()
        if ((rawPath ? 1 : 0) + (rawUpload ? 1 : 0) !== 1) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Specify exactly one of "--path <seg>" or "--upload <uploadSessionId>" for "medical segmentation import".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const source = rawPath
          ? { kind: "directory" as const, path: resolve(rawPath) }
          : {
              kind: "uploadSession" as const,
              uploadSessionId: rawUpload!,
              ...(values["file-name"]?.trim()
                ? { fileName: values["file-name"].trim() }
                : {}),
            }

        const fractionalThreshold =
          values["fractional-threshold"] !== undefined
            ? parseFiniteNumArg(
                values["fractional-threshold"],
                "fractional-threshold",
              )
            : undefined

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-seg-import-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const name = values.name?.trim() || undefined

        const submitRes = await client.executeOperation(
          "segmentation.import",
          {
            volume: volumeRef,
            source,
            ...(fractionalThreshold !== undefined
              ? { fractionalThreshold }
              : {}),
            ...(name ? { name } : {}),
          },
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
          },
        )

        if (isAsyncOperationResponse(submitRes) && values.wait) {
          io.stderr(
            `[medical] waiting for segmentation.import job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 120_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
          }

          if (finalJob.status === "succeeded") {
            return 0
          }
          const errCode =
            finalJob.error?.code ??
            (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
          return exitCodeForErrorCode(errCode)
        }

        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted segmentation.import job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed segmentation.import\n`)
        }
        return 0
      }

      if (sub === "inspect") {
        const segArg = values.segmentation?.trim() || positionals[2]?.trim()
        if (!segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segmentation <artifactId>@<revision>" is required for "medical segmentation inspect".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segRef = parsePinnedArtifactRef(segArg)
        const inspected = await client.projects
          .open(projId, { workspaceId: wsId })
          .segmentations.inspect(segRef.id, segRef.revision)

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "segmentation.inspect", data: inspected },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Segmentation: ${inspected.segmentation.id}@${inspected.segmentation.revision} "${inspected.name}"\n` +
              `Target CT: ${inspected.targetVolume.id}@${inspected.targetVolume.revision} | Approved head: ${inspected.approvedHead ? `${inspected.approvedHead.id}@${inspected.approvedHead.revision}` : "null (reference)"}\n` +
              `Segments (${inspected.segmentCount}):\n`,
          )
          for (const seg of inspected.segments) {
            io.stdout(
              `  - #${seg.segmentNumber} ${seg.segmentId} "${seg.label}": ${seg.voxelCount} voxels (${seg.volumeMl} mL) chunks=${seg.checkpointIndex.chunks.length}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "read-mask") {
        const segArg = values.segmentation?.trim() || positionals[2]?.trim()
        if (!segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segmentation <artifactId>@<revision>" is required for "medical segmentation read-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segRef = parsePinnedArtifactRef(segArg)
        const rawSegmentFlags = values.segment ?? []
        if (rawSegmentFlags.length > 1) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segment" may only be specified once for "medical segmentation read-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segmentId = rawSegmentFlags[0]?.trim() || undefined
        const segmentNumber =
          values["segment-number"] !== undefined
            ? parseIntArg(values["segment-number"], "segment-number")
            : undefined
        if (!segmentId && segmentNumber === undefined) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Specify "--segment <segmentId>" or "--segment-number <n>" for "medical segmentation read-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const parseTuple = (
          raw: string,
          expectedLen: number,
          flagName: string,
        ): number[] => {
          const parts = raw.split(",").map((p) => Number(p.trim()))
          if (
            parts.length !== expectedLen ||
            parts.some((n) => !Number.isInteger(n) || n < 0)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Flag "--${flagName}" must contain ${expectedLen} comma-separated non-negative integers.`,
              httpStatus: 400,
              retryable: false,
              details: { flag: flagName },
            })
          }
          return parts
        }

        const zSlice =
          values.z !== undefined ? parseIntArg(values.z, "z") : undefined
        const zRange = values["z-range"]?.trim()
          ? (parseTuple(values["z-range"].trim(), 2, "z-range") as [
              number,
              number,
            ])
          : undefined
        const bbox2d = values.bbox2d?.trim()
          ? (parseTuple(values.bbox2d.trim(), 4, "bbox2d") as [
              number,
              number,
              number,
              number,
            ])
          : undefined
        const roiIjk = values.roi?.trim()
          ? (parseTuple(values.roi.trim(), 6, "roi") as [
              number,
              number,
              number,
              number,
              number,
              number,
            ])
          : undefined
        const encodingRaw = values.encoding?.trim()
        if (
          encodingRaw &&
          encodingRaw !== "packed-lsb" &&
          encodingRaw !== "u8-base64"
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--encoding" must be "packed-lsb" or "u8-base64".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const maskRes = await client.projects
          .open(projId, { workspaceId: wsId })
          .segmentations.readMask(segRef.id, segRef.revision, {
            segmentId,
            segmentNumber,
            zSlice,
            zRange,
            bbox2d,
            roiIjk,
            encoding:
              (encodingRaw as "packed-lsb" | "u8-base64" | undefined) ??
              "packed-lsb",
          })

        const { rawBytes: _rawBytes, unpackSlice: _unpack, ...serializable } =
          maskRes

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "segmentation.readMask",
                data: serializable,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Mask: ${maskRes.segmentation.id}@${maskRes.segmentation.revision} ${maskRes.segmentId} (#${maskRes.segmentNumber} "${maskRes.segmentLabel}")\n` +
              `ROI: [${maskRes.roiIjk.join(", ")}] dims=[${maskRes.dimensionsXYZ.join("x")}] nonEmpty=${maskRes.nonEmptyVoxelCount} chunksDecoded=[${maskRes.decodedChunkIndices.join(",")}]\n` +
              `Bytes: ${maskRes.dataByteLength}B (${maskRes.encoding}, sha256=${maskRes.dataSha256.slice(0, 12)}...)\n`,
          )
        }
        return 0
      }

      if (sub === "overlay") {
        const volArg = values.volume?.trim()
        const segArg = values.segmentation?.trim()
        if (!volArg || !segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Both "--volume <id>@<rev>" and "--segmentation <id>@<rev>" are required for "medical segmentation overlay".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const volume = parsePinnedArtifactRef(volArg)
        const segmentation = parsePinnedArtifactRef(segArg)
        const plane = parsePlaneArg(values.plane)
        const sliceIndex =
          values.index !== undefined
            ? parseSignedIntArg(values.index, "index")
            : undefined
        const segmentIds = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined

        const projectClient = client.projects.open(projId, { workspaceId: wsId })
        const obs = await projectClient.observations.overlay({
          volume,
          segmentation,
          plane,
          ...(sliceIndex !== undefined ? { sliceIndex } : {}),
          ...parseCliObservationCommonFlags(values),
          ...(segmentIds && segmentIds.length > 0 ? { segmentIds } : {}),
          ...(values.opacity !== undefined
            ? { opacity: parseFiniteNumArg(values.opacity, "opacity") }
            : {}),
        })

        const outInfo = await maybeWriteObservationPng(
          values.out,
          obs.image.assetId,
          (id) => projectClient.assets.read(id),
        )

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "segmentation.overlay",
                data: obs,
                ...outInfo,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Overlay: ${obs.observationId} ${obs.plane}[${obs.sliceIndex}] ${obs.widthPx}x${obs.heightPx} asset=${obs.image.assetId} overlapPx=${obs.overlapPixelCount}\n`,
          )
        }
        return 0
      }

      if (sub === "union" || sub === "intersect" || sub === "subtract") {
        const parseOperand = (
          raw: string | undefined,
          flagName: string,
        ): {
          segmentation: { id: string; revision: number }
          segmentId: string
        } => {
          const trimmed = raw?.trim()
          if (!trimmed) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Flag "--${flagName} <segId>@<rev>:<segmentId>" is required for "medical segmentation ${sub}".`,
              httpStatus: 400,
              retryable: false,
            })
          }
          const colonIdx = trimmed.lastIndexOf(":")
          if (colonIdx <= 0 || colonIdx === trimmed.length - 1) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Flag "--${flagName}" must use "<segId>@<rev>:<segmentId>" syntax (got "${trimmed}").`,
              httpStatus: 400,
              retryable: false,
            })
          }
          const segRef = parsePinnedArtifactRef(trimmed.slice(0, colonIdx))
          const segmentId = trimmed.slice(colonIdx + 1).trim()
          if (!segmentId) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Flag "--${flagName}" is missing a non-empty segmentId after ":".`,
              httpStatus: 400,
              retryable: false,
            })
          }
          return { segmentation: segRef, segmentId }
        }

        const left = parseOperand(values.left, "left")
        const right = parseOperand(values.right, "right")
        const outputModeRaw = values["output-mode"]?.trim()
        let outputMode: BooleanOutputMode | undefined
        if (outputModeRaw !== undefined) {
          const parsedMode = BooleanOutputModeSchema.safeParse(outputModeRaw)
          if (!parsedMode.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--output-mode" must be "derived-segmentation" or "draft-segment".',
              httpStatus: 400,
              retryable: false,
            })
          }
          outputMode = parsedMode.data
        }
        const draftId = values.draft?.trim() || undefined
        const expectedHead = values["expected-head"]?.trim()
          ? parsePinnedArtifactRef(values["expected-head"].trim())
          : undefined
        const outputSegmentLabel = values.label?.trim() || undefined
        const outputSegmentId = values["output-segment-id"]?.trim() || undefined
        const name = values.name?.trim() || undefined
        const segmentationArtifactId = values["artifact-id"]?.trim() || undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-seg-${sub}-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const opId = `segmentation.${sub as BooleanOperationKind}`

        const inputPayload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          left,
          right,
          ...(outputMode ? { outputMode } : {}),
          ...(outputSegmentLabel ? { outputSegmentLabel } : {}),
          ...(outputSegmentId ? { outputSegmentId } : {}),
          ...(name ? { name } : {}),
          ...(segmentationArtifactId ? { segmentationArtifactId } : {}),
          ...(draftId ? { draftId } : {}),
          ...(expectedHead ? { expectedHead } : {}),
        }

        const submitRes = await client.executeOperation(opId, inputPayload, {
          workspaceId: wsId,
          projectId: projId,
          idempotencyKey,
        })

        const shouldWait = !values["no-wait"]
        if (isAsyncOperationResponse(submitRes) && shouldWait) {
          io.stderr(
            `[medical] waiting for ${opId} job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 180_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
            const resObj = finalJob.result as
              | {
                  segmentation?: { id: string; revision: number }
                  resultVoxelCount?: number
                  resultVolumeMm3?: number
                  resultVolumeMl?: number
                }
              | null
            if (resObj?.segmentation) {
              io.stdout(
                `Result: ${resObj.segmentation.id}@${resObj.segmentation.revision} | voxels=${resObj.resultVoxelCount ?? 0} | ${resObj.resultVolumeMm3 ?? 0} mm^3 (${resObj.resultVolumeMl ?? 0} mL)\n`,
              )
            }
          }

          if (finalJob.status === "succeeded") return 0
          return exitCodeForErrorCode(
            finalJob.error?.code ??
              (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"),
          )
        }

        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted ${opId} job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed ${opId}\n`)
        }
        return 0
      }

      if (sub === "components") {
        const segArg = values.segmentation?.trim() || positionals[2]?.trim()
        if (!segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segmentation <artifactId>@<revision>" is required for "medical segmentation components".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segRef = parsePinnedArtifactRef(segArg)
        const rawSegmentFlags = values.segment ?? []
        const segmentId = rawSegmentFlags[0]?.trim()
        if (!segmentId || rawSegmentFlags.length > 1) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Exactly one "--segment <segmentId>" flag is required for "medical segmentation components".',
            httpStatus: 400,
            retryable: false,
          })
        }

        let connectivity: ConnectivityRule | undefined
        if (values.connectivity !== undefined) {
          const parsedConn = ConnectivityRuleSchema.safeParse(
            values.connectivity.trim(),
          )
          if (!parsedConn.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--connectivity" must be "6-face", "18-edge", or "26-corner".',
              httpStatus: 400,
              retryable: false,
            })
          }
          connectivity = parsedConn.data
        }

        const minVoxels =
          values["min-voxels"] !== undefined
            ? parseIntArg(values["min-voxels"], "min-voxels")
            : undefined
        const createDraftFromComponentRank =
          values["create-draft-rank"] !== undefined
            ? parseIntArg(values["create-draft-rank"], "create-draft-rank")
            : undefined
        const draftId = values.draft?.trim() || undefined
        const expectedHead = values["expected-head"]?.trim()
          ? parsePinnedArtifactRef(values["expected-head"].trim())
          : undefined
        const componentSegmentLabel = values.label?.trim() || undefined
        const name = values.name?.trim() || undefined
        const measurementArtifactId = values["artifact-id"]?.trim() || undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-seg-components-${randomUUID().replaceAll("-", "").slice(0, 16)}`

        const inputPayload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          segmentation: segRef,
          segmentId,
          ...(connectivity ? { connectivity } : {}),
          ...(minVoxels !== undefined ? { minVoxels } : {}),
          ...(createDraftFromComponentRank !== undefined
            ? { createDraftFromComponentRank }
            : {}),
          ...(draftId ? { draftId } : {}),
          ...(expectedHead ? { expectedHead } : {}),
          ...(componentSegmentLabel ? { componentSegmentLabel } : {}),
          ...(name ? { name } : {}),
          ...(measurementArtifactId ? { measurementArtifactId } : {}),
        }

        const submitRes = await client.executeOperation(
          "segmentation.components",
          inputPayload,
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
          },
        )

        const shouldWait = !values["no-wait"]
        if (isAsyncOperationResponse(submitRes) && shouldWait) {
          io.stderr(
            `[medical] waiting for segmentation.components job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 180_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
            const resObj = finalJob.result as
              | {
                  measurement?: { id: string; revision: number }
                  connectivity?: string
                  filteredComponentCount?: number
                  components?: Array<{
                    rank: number
                    componentId: string
                    voxelCount: number
                    volumeMm3: number
                    volumeMl: number
                    anchorLPS: [number, number, number]
                  }>
                  draft?: { draftId: string; head: { id: string; revision: number } } | null
                }
              | null
            if (resObj?.measurement) {
              io.stdout(
                `Components (${resObj.connectivity ?? "6-face"}): ${resObj.filteredComponentCount ?? 0} | measurement=${resObj.measurement.id}@${resObj.measurement.revision}\n`,
              )
            }
            for (const c of (resObj?.components ?? []).slice(0, 10)) {
              io.stdout(
                `  #${c.rank} ${c.componentId}: ${c.voxelCount} voxels (${c.volumeMl} mL) anchorLPS=[${c.anchorLPS.join(", ")}]\n`,
              )
            }
            if (resObj?.draft) {
              io.stdout(
                `Draft: ${resObj.draft.draftId} head=${resObj.draft.head.id}@${resObj.draft.head.revision}\n`,
              )
            }
          }

          if (finalJob.status === "succeeded") return 0
          return exitCodeForErrorCode(
            finalJob.error?.code ??
              (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"),
          )
        }

        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted segmentation.components job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed segmentation.components\n`)
        }
        return 0
      }

      if (
        sub === "morphology" ||
        sub === "filter-islands" ||
        sub === "interpolate" ||
        sub === "region-grow"
      ) {
        const opId =
          sub === "morphology"
            ? "segmentation.morphology"
            : sub === "filter-islands"
              ? "segmentation.filterIslands"
              : sub === "interpolate"
                ? "segmentation.interpolate"
                : "segmentation.regionGrow"
        const segmentId = values.segment?.[0]?.trim()
        if (!segmentId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: `Flag "--segment <segmentId>" is required for "medical segmentation ${sub}".`,
            httpStatus: 400,
            retryable: false,
          })
        }
        const draftId = values.draft?.trim() || undefined
        const segRef = values.segmentation?.trim()
          ? parsePinnedArtifactRef(values.segmentation.trim())
          : undefined
        const expectedHead = values["expected-head"]?.trim()
          ? parsePinnedArtifactRef(values["expected-head"].trim())
          : undefined
        const expectedRevision =
          values["expected-revision"] !== undefined
            ? parseIntArg(values["expected-revision"], "expected-revision")
            : undefined
        const roiIjk = values.roi?.trim()
          ? parseRoiIjkFlag(values.roi.trim(), "roi")
          : undefined
        const allowedSegmentIds = values["allowed-segments"]?.trim()
          ? values["allowed-segments"]
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
        const commentGrantId =
          values["comment-grant"]?.trim() ||
          values["grant-id"]?.trim() ||
          undefined

        const payload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          segmentId,
          ...(segRef ? { segmentation: segRef } : {}),
          ...(draftId ? { draftId } : {}),
          ...(expectedHead ? { expectedHead } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(roiIjk ? { roiIjk } : {}),
          ...(allowedSegmentIds && allowedSegmentIds.length > 0
            ? { allowedSegmentIds }
            : {}),
          ...(commentGrantId ? { commentGrantId } : {}),
          ...(values.name?.trim() ? { name: values.name.trim() } : {}),
          ...(values["artifact-id"]?.trim()
            ? { segmentationArtifactId: values["artifact-id"].trim() }
            : {}),
        }

        if (sub === "morphology") {
          const morphOp = (values.op ?? values.action)?.trim()
          if (!morphOp) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--op <dilate|erode|open|close|fillHoles>" is required for "medical segmentation morphology".',
              httpStatus: 400,
              retryable: false,
            })
          }
          payload.operation = morphOp
          if (values["radius-mm"] !== undefined) {
            payload.radiusMm = parseFiniteNumArg(
              values["radius-mm"],
              "radius-mm",
            )
          }
          if (values["fill-holes-mode"]?.trim()) {
            payload.fillHolesMode = values["fill-holes-mode"].trim()
          }
        } else if (sub === "filter-islands") {
          const mode = values.mode?.trim()
          if (!mode) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--mode <keep-largest|keep-top-k|min-volume-mm3>" is required for "medical segmentation filter-islands".',
              httpStatus: 400,
              retryable: false,
            })
          }
          payload.mode = mode
          if (values["top-k"] !== undefined) {
            payload.topK = parseIntArg(values["top-k"], "top-k")
          }
          if (values["min-volume-mm3"] !== undefined) {
            payload.minVolumeMm3 = parseFiniteNumArg(
              values["min-volume-mm3"],
              "min-volume-mm3",
            )
          }
          if (values.connectivity !== undefined) {
            payload.connectivity = parseIntArg(
              values.connectivity,
              "connectivity",
            )
          }
        } else if (sub === "interpolate") {
          if (values.axis?.trim()) {
            payload.axis = values.axis.trim()
          }
          if (values["key-slices"]?.trim()) {
            payload.keySlices = values["key-slices"]
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => parseIntArg(s, "key-slices"))
          }
        } else {
          const volArg = values.volume?.trim()
          const seedsRaw = values.seeds?.trim()
          const method = values.method?.trim()
          if (!volArg || !seedsRaw || !method) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flags "--volume <v@r>", "--seeds <x,y,z;...>", and "--method <connected-threshold|confidence-connected>" are required for "medical segmentation region-grow".',
              httpStatus: 400,
              retryable: false,
            })
          }
          if (
            values["max-radius-mm"] === undefined ||
            values["max-growth-voxels"] === undefined
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Mandatory leak-guard flags "--max-radius-mm <mm>" and "--max-growth-voxels <n>" are required for "medical segmentation region-grow".',
              httpStatus: 400,
              retryable: false,
            })
          }
          payload.volume = parsePinnedArtifactRef(volArg)
          payload.seedsLPS = parseLpsPointsFlag(seedsRaw, "seeds")
          payload.method = method
          payload.maxRadiusMm = parseFiniteNumArg(
            values["max-radius-mm"],
            "max-radius-mm",
          )
          payload.maxGrowthVoxels = parseIntArg(
            values["max-growth-voxels"],
            "max-growth-voxels",
          )
          if (values.lower !== undefined) {
            payload.lowerIntensity = parseFiniteNumArg(values.lower, "lower")
          }
          if (values.upper !== undefined) {
            payload.upperIntensity = parseFiniteNumArg(values.upper, "upper")
          }
          if (values.multiplier !== undefined) {
            payload.multiplier = parseFiniteNumArg(
              values.multiplier,
              "multiplier",
            )
          }
          if (values.iterations !== undefined) {
            payload.iterations = parseIntArg(values.iterations, "iterations")
          }
          if (values["init-radius"] !== undefined) {
            payload.initialNeighborhoodRadius = parseIntArg(
              values["init-radius"],
              "init-radius",
            )
          }
          if (values["combine-mode"]?.trim()) {
            payload.combineMode = values["combine-mode"].trim()
          }
        }

        return runCliAsyncP1Operation(opId, payload, {
          wsId,
          projId,
          keyPrefix: sub,
        })
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown segmentation subcommand "${sub ?? ""}". Expected "import", "inspect", "read-mask", "overlay", "union", "intersect", "subtract", "components", "morphology", "filter-islands", "interpolate", or "region-grow".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "observation" || (cmd === "image" && positionals[1] === "bundle")) {
      const sub = positionals[1]
      if (sub !== "bundle") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown observation subcommand "${sub ?? ""}". Expected "bundle".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })
      const volArg = values.volume?.trim()
      if (!volArg) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message:
            'Flag "--volume <artifactId>@<revision>" is required for "medical observation bundle".',
          httpStatus: 400,
          retryable: false,
        })
      }
      const volume = parsePinnedArtifactRef(volArg)
      const segmentation = values.segmentation?.trim()
        ? parsePinnedArtifactRef(values.segmentation.trim())
        : undefined
      const baselineSegmentation = values.baseline?.trim()
        ? parsePinnedArtifactRef(values.baseline.trim())
        : undefined
      const modeRaw = values.mode?.trim() || "observation"
      if (modeRaw !== "observation" && modeRaw !== "verification") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: 'Flag "--mode" must be "observation" or "verification".',
          httpStatus: 400,
          retryable: false,
        })
      }
      const mode: ObservationBundleMode = modeRaw
      let items: ObservationBundleItemInput[] | undefined
      if (values["items-file"]?.trim()) {
        const rawText = readFileSync(values["items-file"].trim(), "utf8")
        try {
          items = JSON.parse(rawText) as ObservationBundleItemInput[]
        } catch {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--items-file" must contain valid JSON.',
            httpStatus: 400,
            retryable: false,
          })
        }
      } else if (values["items-json"]?.trim()) {
        try {
          items = JSON.parse(
            values["items-json"].trim(),
          ) as ObservationBundleItemInput[]
        } catch {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--items-json" must be valid JSON.',
            httpStatus: 400,
            retryable: false,
          })
        }
      }
      const anchorLPS = values["anchor-lps"]?.trim()
        ? (parseFloatTupleArg(
            values["anchor-lps"].trim(),
            3,
            "anchor-lps",
          ) as [number, number, number])
        : undefined
      const verificationPillars = values["verification-pillars"]?.trim()
        ? (values["verification-pillars"]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean) as VerificationPillarName[])
        : undefined
      const maxFrames =
        values["max-frames"] !== undefined
          ? parseIntArg(values["max-frames"], "max-frames")
          : undefined
      const maxPixels =
        values["max-pixels"] !== undefined
          ? parseIntArg(values["max-pixels"], "max-pixels")
          : undefined
      const maxBytes =
        values["max-bytes"] !== undefined
          ? parseIntArg(values["max-bytes"], "max-bytes")
          : undefined
      const maxElapsedMs =
        values["max-elapsed-ms"] !== undefined
          ? parseIntArg(values["max-elapsed-ms"], "max-elapsed-ms")
          : undefined
      const hasBudget =
        maxFrames !== undefined ||
        maxPixels !== undefined ||
        maxBytes !== undefined ||
        maxElapsedMs !== undefined
      const roiIjk = values.roi?.trim()
        ? (parseFloatTupleArg(values.roi.trim(), 6, "roi").map((n) =>
            Math.trunc(n),
          ) as [number, number, number, number, number, number])
        : undefined
      const bundle = await projectClient.observations.bundle({
        volume,
        ...(segmentation ? { segmentation } : {}),
        ...(baselineSegmentation ? { baselineSegmentation } : {}),
        ...(values.draft?.trim() ? { draftId: values.draft.trim() } : {}),
        ...(values["frame-id"]?.trim()
          ? { frameId: values["frame-id"].trim() }
          : {}),
        ...(anchorLPS ? { anchorLPS } : {}),
        ...(values.comment?.trim() ? { commentId: values.comment.trim() } : {}),
        ...(roiIjk ? { roiIjk } : {}),
        mode,
        ...(verificationPillars && verificationPillars.length > 0
          ? { verificationPillars }
          : {}),
        ...(values.ww !== undefined
          ? { windowWidth: parseFiniteNumArg(values.ww, "ww") }
          : {}),
        ...(values.wl !== undefined
          ? { windowLevel: parseFiniteNumArg(values.wl, "wl") }
          : {}),
        ...(hasBudget
          ? {
              bundleBudget: {
                ...(maxFrames !== undefined ? { maxFrames } : {}),
                ...(maxPixels !== undefined ? { maxPixels } : {}),
                ...(maxBytes !== undefined ? { maxBytes } : {}),
                ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
              },
            }
          : {}),
        ...(values["fill-in-for"]?.trim()
          ? { fillInForBundleId: values["fill-in-for"].trim() }
          : {}),
        ...(values.run?.trim() ? { runId: values.run.trim() } : {}),
        ...(items !== undefined ? { items } : {}),
      })
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              operationId: "observation.bundle",
              data: bundle,
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Bundle: ${bundle.bundleId} mode=${bundle.mode} status=${bundle.status} items=${bundle.metrics.succeededItems}/${bundle.metrics.totalItems} dedup=${bundle.metrics.deduplicatedItems} pixels=${bundle.metrics.pixelsDelivered}/${bundle.metrics.pixelsRequested} savedPx=${bundle.metrics.deduplicatedPixelsSaved} elapsedMs=${bundle.metrics.totalElapsedMs}${bundle.verificationEvidence ? ` verification=${bundle.verificationEvidence.verificationId}(${bundle.verificationEvidence.status})` : ""}\n`,
        )
      }
      return 0
    }

    if (cmd === "image") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      const volArg = values.volume?.trim()
      if (!volArg) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Flag "--volume <artifactId>@<revision>" is required for "medical image ${sub ?? ""}".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const volume = parsePinnedArtifactRef(volArg)

      if (sub === "overview") {
        const plane = parsePlaneArg(values.plane)
        const segmentation = values.segmentation?.trim()
          ? parsePinnedArtifactRef(values.segmentation.trim())
          : undefined
        const segmentIds = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
        const common = parseCliObservationCommonFlags(values)
        const obs = await projectClient.observations.overview({
          volume,
          ...(segmentation ? { segmentation } : {}),
          ...(segmentIds && segmentIds.length > 0 ? { segmentIds } : {}),
          ...(values.opacity !== undefined
            ? { opacity: parseFiniteNumArg(values.opacity, "opacity") }
            : {}),
          plane,
          ...(values.index !== undefined
            ? { representativeSliceIndex: parseSignedIntArg(values.index, "index") }
            : {}),
          ...(common.downsampleFactor !== undefined
            ? { downsampleFactor: common.downsampleFactor }
            : {}),
          ...(values.stride !== undefined
            ? { sliceStride: parseSignedIntArg(values.stride, "stride") }
            : {}),
          ...(common.windowWidth !== undefined
            ? { windowWidth: common.windowWidth }
            : {}),
          ...(common.windowLevel !== undefined
            ? { windowLevel: common.windowLevel }
            : {}),
          ...(common.rotateDeg !== undefined ? { rotateDeg: common.rotateDeg } : {}),
          ...(common.flipHorizontal !== undefined
            ? { flipHorizontal: common.flipHorizontal }
            : {}),
          ...(common.flipVertical !== undefined
            ? { flipVertical: common.flipVertical }
            : {}),
          ...(common.providerDownsampleScale !== undefined
            ? { providerDownsampleScale: common.providerDownsampleScale }
            : {}),
          ...(common.runId ? { runId: common.runId } : {}),
        })

        const outInfo = await maybeWriteObservationPng(
          values.out,
          obs.image.assetId,
          (id) => projectClient.assets.read(id),
        )

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "image.overview",
                data: obs,
                ...outInfo,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Overview: ${obs.observationId} ${obs.plane}[${obs.representativeSliceIndex}] ${obs.widthPx}x${obs.heightPx} downsample=${obs.downsampleFactor} stride=${obs.sliceStride} segments=${obs.segmentBoundingBoxes.length} asset=${obs.image.assetId}\n`,
          )
        }
        return 0
      }

      if (sub === "montage") {
        const plane = parsePlaneArg(values.plane)
        const segmentation = values.segmentation?.trim()
          ? parsePinnedArtifactRef(values.segmentation.trim())
          : undefined
        const segmentIds = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
        const sliceIndices = values.slices?.trim()
          ? values.slices
              .split(",")
              .map((s) => parseSignedIntArg(s.trim(), "slices"))
          : undefined
        const startSlice =
          values["start-slice"] !== undefined
            ? parseSignedIntArg(values["start-slice"], "start-slice")
            : undefined
        const count =
          values.count !== undefined
            ? parseSignedIntArg(values.count, "count")
            : undefined
        const stride =
          values.stride !== undefined
            ? parseSignedIntArg(values.stride, "stride")
            : undefined
        const columns =
          values.columns !== undefined
            ? parseSignedIntArg(values.columns, "columns")
            : undefined
        const rows =
          values.rows !== undefined
            ? parseSignedIntArg(values.rows, "rows")
            : undefined
        const gutterPx =
          values.gutter !== undefined
            ? parseSignedIntArg(values.gutter, "gutter")
            : undefined
        const common = parseCliObservationCommonFlags(values)
        const obs = await projectClient.observations.montage({
          volume,
          ...(segmentation ? { segmentation } : {}),
          ...(segmentIds && segmentIds.length > 0 ? { segmentIds } : {}),
          ...(values.opacity !== undefined
            ? { opacity: parseFiniteNumArg(values.opacity, "opacity") }
            : {}),
          plane,
          ...(sliceIndices ? { sliceIndices } : {}),
          ...(startSlice !== undefined ? { startSlice } : {}),
          ...(count !== undefined ? { count } : {}),
          ...(stride !== undefined ? { stride } : {}),
          ...(columns !== undefined ? { columns } : {}),
          ...(rows !== undefined ? { rows } : {}),
          ...(gutterPx !== undefined ? { gutterPx } : {}),
          ...(values["no-allow-missing-frames"]
            ? { allowMissingFrames: false }
            : {}),
          ...common,
        })

        const outInfo = await maybeWriteObservationPng(
          values.out,
          obs.image.assetId,
          (id) => projectClient.assets.read(id),
        )

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "image.montage",
                data: obs,
                ...outInfo,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Montage: ${obs.observationId} ${obs.plane} ${obs.columns}x${obs.rows} tiles=${obs.tileCount} missing=${obs.missingFrameCount} ${obs.widthPx}x${obs.heightPx} asset=${obs.image.assetId}\n`,
          )
        }
        return 0
      }

      if (sub === "slice") {
        if (values.index === undefined) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--index <n>" is required for "medical image slice".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const common = parseCliObservationCommonFlags(values)
        const obs = await projectClient.observations.slice({
          volume,
          plane: parsePlaneArg(values.plane),
          sliceIndex: parseSignedIntArg(values.index, "index"),
          windowWidth: common.windowWidth,
          windowLevel: common.windowLevel,
          rotateDeg: common.rotateDeg,
          flipHorizontal: common.flipHorizontal,
          flipVertical: common.flipVertical,
          scaleFactor: common.scaleFactor,
          downsampleFactor: common.downsampleFactor,
          providerDownsampleScale: common.providerDownsampleScale,
          allowMissingFrame: common.allowMissingFrame,
          ...(common.runId ? { runId: common.runId } : {}),
        })

        const outInfo = await maybeWriteObservationPng(
          values.out,
          obs.image.assetId,
          (id) => projectClient.assets.read(id),
        )

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "image.slice",
                data: obs,
                ...outInfo,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Slice: ${obs.observationId} ${obs.plane}[${obs.sliceIndex}] ${obs.widthPx}x${obs.heightPx} WW/WL=${obs.windowWidth}/${obs.windowLevel} asset=${obs.image.assetId}\n`,
          )
        }
        return 0
      }

      if (sub === "crop") {
        const plane = parsePlaneArg(values.plane)
        const sliceIndex =
          values.index !== undefined
            ? parseSignedIntArg(values.index, "index")
            : undefined
        const anchorLPS = values["anchor-lps"]?.trim()
          ? (parseFloatTupleArg(values["anchor-lps"].trim(), 3, "anchor-lps") as Vec3)
          : undefined
        const commentId = values.comment?.trim() || undefined
        const orthogonalPlanes = values["orthogonal-planes"]?.trim()
          ? values["orthogonal-planes"]
              .split(",")
              .map((p) => parsePlaneArg(p.trim()))
          : undefined

        const obs = await projectClient.observations.crop({
          volume,
          plane,
          ...(sliceIndex !== undefined ? { sliceIndex } : {}),
          ...(anchorLPS ? { anchorLPS } : {}),
          ...(commentId ? { commentId } : {}),
          ...(values.orthogonal ? { includeOrthogonalPlanes: true } : {}),
          ...(orthogonalPlanes ? { orthogonalPlanes } : {}),
          ...parseCliObservationCommonFlags(values),
        })

        const outInfo = await maybeWriteObservationPng(
          values.out,
          obs.image.assetId,
          (id) => projectClient.assets.read(id),
        )

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "image.crop",
                data: obs,
                ...outInfo,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Crop: ${obs.observationId} ${obs.plane}[${obs.sliceIndex}] ${obs.widthPx}x${obs.heightPx} clipped=${obs.clipped} asset=${obs.image.assetId}\n`,
          )
        }
        return 0
      }

      if (sub === "sample") {
        const rawPointsLps = values["point-lps"] ?? []
        const rawVoxels = values.voxel ?? []
        const pointsLPS =
          rawPointsLps.length > 0
            ? rawPointsLps.map(
                (p) => parseFloatTupleArg(p.trim(), 3, "point-lps") as Vec3,
              )
            : undefined
        const voxelsIjk =
          rawVoxels.length > 0
            ? rawVoxels.map(
                (v) =>
                  parseFloatTupleArg(v.trim(), 3, "voxel") as [
                    number,
                    number,
                    number,
                  ],
              )
            : undefined
        const roiIjk = values.roi?.trim()
          ? (parseFloatTupleArg(values.roi.trim(), 6, "roi").map((n) => {
              if (!Number.isInteger(n) || n < 0) {
                throw new MedicalSpatialApiError({
                  code: "INVALID_ARGUMENT",
                  message:
                    'Flag "--roi" must contain 6 comma-separated non-negative integers.',
                  httpStatus: 400,
                  retryable: false,
                })
              }
              return n
            }) as [number, number, number, number, number, number])
          : undefined

        const sample = await projectClient.observations.sample({
          volume,
          ...(pointsLPS ? { pointsLPS } : {}),
          ...(voxelsIjk ? { voxelsIjk } : {}),
          ...(roiIjk ? { roiIjk } : {}),
          ...(values.run?.trim() ? { runId: values.run.trim() } : {}),
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "image.sample",
                data: sample,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Sample: ${sample.volume.id}@${sample.volume.revision} unit=${sample.unit ?? "none"} points=${sample.samples.length}${sample.roiStats ? ` roiCount=${sample.roiStats.count} mean=${sample.roiStats.mean}` : ""}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown image subcommand "${sub ?? ""}". Expected "overview", "montage", "slice", "crop", or "sample".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "viewer") {
      const sub = positionals[1]
      if (sub !== "snapshot") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown viewer subcommand "${sub ?? ""}". Expected "snapshot".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const snap = await client.projects
        .open(projId, { workspaceId: wsId })
        .observations.viewerSnapshot({
          ...(values.viewport?.trim()
            ? { viewportId: values.viewport.trim() }
            : {}),
          ...(values.session?.trim()
            ? { sessionId: values.session.trim() }
            : {}),
        })
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            { ok: true, operationId: "viewer.snapshot", data: snap },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Snapshot: ${snap.observationId} viewport=${snap.viewportId} ${snap.widthPx}x${snap.heightPx}\n`,
        )
      }
      return 0
    }

    if (cmd === "nifti") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)

      if (sub === "inspect") {
        const source = buildNiftiCliSource(
          values.path,
          values.upload,
          values.file,
        )
        const refArg = values["reference-volume"]?.trim()
        const referenceVolume = refArg ? parsePinnedArtifactRef(refArg) : undefined
        const inspected = await client.projects
          .open(projId, { workspaceId: wsId })
          .inspectNiftiHeader({
            source,
            ...(referenceVolume ? { referenceVolume } : {}),
          })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "nifti.inspectHeader",
                data: inspected,
              },
              null,
              2,
            )}\n`,
          )
        } else if (inspected.valid && inspected.calibration) {
          const cal = inspected.calibration
          io.stdout(
            `NIfTI (${cal.formatVersion}${cal.compressed ? " .gz" : ""}): ${cal.sourceFileName} dims=${cal.dimensionsXYZ.join("x")} dtype=${cal.rawDatatype}->${cal.storedDtype} unit=${cal.spatialUnit}\n` +
              `Transform: ${cal.selectedTransform} (${cal.selectionRule}) qform=${cal.qformCode} sform=${cal.sformCode} deltaMm=${cal.transformMaxDeltaMm ?? "n/a"}\n`,
          )
        } else {
          io.stdout(
            `NIfTI Header Diagnostic (${inspected.sourceFileName}): ${JSON.stringify(inspected.diagnostic)}\n`,
          )
        }
        return 0
      }

      const finishAsyncNiftiJob = async (
        operationLabel: string,
        submitRes: Awaited<ReturnType<typeof client.executeOperation>>,
      ): Promise<number> => {
        if (isAsyncOperationResponse(submitRes) && values.wait) {
          io.stderr(
            `[medical] waiting for ${operationLabel} job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 120_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
          }
          if (finalJob.status === "succeeded") return 0
          return exitCodeForErrorCode(
            finalJob.error?.code ??
              (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"),
          )
        }
        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted ${operationLabel} job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed ${operationLabel}\n`)
        }
        return 0
      }

      if (sub === "import-volume") {
        const source = buildNiftiCliSource(
          values.path,
          values.upload,
          values.file,
        )
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-nifti-vol-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const name = values.name?.trim() || undefined
        const modality = values.modality?.trim() || undefined
        const intensityUnit = values["intensity-unit"]?.trim() || undefined

        const submitRes = await client.executeOperation(
          "nifti.importVolume",
          {
            source,
            ...(name ? { name } : {}),
            ...(modality ? { modality } : {}),
            ...(intensityUnit ? { intensityUnit } : {}),
          },
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
          },
        )
        return finishAsyncNiftiJob("nifti.importVolume", submitRes)
      }

      if (sub === "import-mask") {
        const refArg = values["reference-volume"]?.trim()
        if (!refArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--reference-volume <artifactId>@<revision>" is required for "medical nifti import-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const referenceVolume = parsePinnedArtifactRef(refArg)
        const source = buildNiftiCliSource(
          values.path,
          values.upload,
          values.file,
        )
        const rawSegments = values.segment ?? []
        if (rawSegments.length === 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'At least one "--segment <id=label[:file[:val]]>" flag is required for "medical nifti import-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segments = rawSegments.map((s) => parseNiftiSegmentFlag(s))
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-nifti-mask-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const name = values.name?.trim() || undefined

        const submitRes = await client.executeOperation(
          "nifti.importMask",
          {
            referenceVolume,
            source,
            segments,
            ...(name ? { name } : {}),
          },
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
          },
        )
        return finishAsyncNiftiJob("nifti.importMask", submitRes)
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown nifti subcommand "${sub ?? ""}". Expected "inspect", "import-volume", or "import-mask".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "volume") {
      const sub = positionals[1]
      if (sub !== "slice") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown volume subcommand "${sub ?? ""}". Expected "slice".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const volumeArg = values.volume?.trim() || positionals[2]?.trim()
      if (!volumeArg) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message:
            'Flag "--volume <artifactId>@<revision>" is required for "medical volume slice".',
          httpStatus: 400,
          retryable: false,
        })
      }
      if (values.index === undefined) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: 'Flag "--index <z>" is required for "medical volume slice".',
          httpStatus: 400,
          retryable: false,
        })
      }
      const volumeRef = parsePinnedArtifactRef(volumeArg)
      const sliceIndex = parseIntArg(values.index, "index")

      let sampleCoords: [number, number] | undefined
      const sampleRaw = values["sample-xy"]?.trim()
      if (sampleRaw) {
        const parts = sampleRaw.split(",").map((p) => p.trim())
        if (parts.length !== 2) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--sample-xy" must use "<x>,<y>" integer syntax (e.g. 124,167).',
            httpStatus: 400,
            retryable: false,
          })
        }
        const sx = Number(parts[0])
        const sy = Number(parts[1])
        if (!Number.isInteger(sx) || sx < 0 || !Number.isInteger(sy) || sy < 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--sample-xy" coordinates must be non-negative integers.',
            httpStatus: 400,
            retryable: false,
          })
        }
        sampleCoords = [sx, sy]
      }

      const slice = await client.projects
        .open(projId, { workspaceId: wsId })
        .volumes.readAxialSlice(volumeRef.id, volumeRef.revision, sliceIndex)

      const sample = sampleCoords
        ? slice.samplePoint(sampleCoords[0], sampleCoords[1])
        : undefined

      const sliceSha256 = createHash("sha256")
        .update(slice.rawBytes)
        .digest("hex")

      let rawMin = Number.POSITIVE_INFINITY
      let rawMax = Number.NEGATIVE_INFINITY
      let huMin = Number.POSITIVE_INFINITY
      let huMax = Number.NEGATIVE_INFINITY
      for (let i = 0; i < slice.rawValues.length; i += 1) {
        const r = slice.rawValues[i]
        const h = slice.huFloat32[i]
        if (r < rawMin) rawMin = r
        if (r > rawMax) rawMax = r
        if (h < huMin) huMin = h
        if (h > huMax) huMax = h
      }

      const outFile = values.out?.trim()
      if (outFile) {
        const resolvedOut = resolve(outFile)
        mkdirSync(dirname(resolvedOut), { recursive: true })
        writeFileSync(resolvedOut, slice.rawBytes)
      }

      const dataPayload = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: wsId,
        projectId: projId,
        volumeRef: slice.volumeRef,
        computeAssetId: slice.computeAssetId,
        sliceIndex: slice.sliceIndex,
        width: slice.width,
        height: slice.height,
        dtype: slice.dtype,
        endianness: slice.endianness,
        byteOffset: slice.byteOffset,
        byteLength: slice.byteLength,
        httpStatus: slice.httpStatus,
        contentRange: slice.contentRange,
        sliceSha256,
        sliceOriginLPS: slice.sliceOriginLPS,
        rescaleSlope: slice.rescaleSlope,
        rescaleIntercept: slice.rescaleIntercept,
        sopInstanceUid: slice.sopInstanceUid,
        rawAssetId: slice.rawAssetId,
        rawRange: { min: rawMin, max: rawMax },
        huRange: { min: huMin, max: huMax },
        writtenToOutput: Boolean(outFile),
        ...(sample ? { sample } : {}),
      }

      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              operationId: "volume.slice",
              data: dataPayload,
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Volume: ${slice.volumeRef.id}@${slice.volumeRef.revision} z=${slice.sliceIndex} (${slice.width}x${slice.height} ${slice.dtype} ${slice.endianness})\n` +
            `Range: ${slice.contentRange ?? "-"} (${slice.byteLength}B, sha256=${sliceSha256.slice(0, 12)}...)\n` +
            `Origin LPS (mm): [${slice.sliceOriginLPS.join(", ")}] | slope=${slice.rescaleSlope} intercept=${slice.rescaleIntercept}\n` +
            (sample
              ? `Sample [${sample.voxelXYZ.join(",")}]: raw=${sample.rawValue} HU=${sample.hu} LPS=[${sample.worldLPS.join(", ")}]\n`
              : ""),
        )
      }
      return 0
    }

    if (cmd === "artifacts") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)

      if (sub === "list") {
        const kind = parseArtifactKindFlag(values.kind)
        const limit =
          values.limit !== undefined ? parseIntArg(values.limit, "limit") : undefined
        const listed = await client.artifacts.list({
          workspaceId: wsId,
          projectId,
          kind,
          limit,
          cursor: values.cursor?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "artifacts.list", data: listed },
              null,
              2,
            )}\n`,
          )
        } else if (listed.items.length === 0) {
          io.stdout(`No artifacts found in workspace ${listed.workspaceId}.\n`)
        } else {
          for (const art of listed.items) {
            io.stdout(
              `${art.id}@${art.latestRevision}\t[${art.kind}]\t${art.projectId}\t"${art.name}"\n`,
            )
          }
        }
        return 0
      }

      if (sub === "get") {
        const refArg = positionals[2]?.trim()
        if (!refArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing <artifactId>@<revision> for "medical artifacts get <artifactId>@<revision>".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const ref = parsePinnedArtifactRef(refArg)
        const detail = await client.artifacts.getRevision(ref.id, ref.revision, {
          workspaceId: wsId,
          projectId,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "artifacts.getRevision", data: detail },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Artifact: ${detail.artifactRef.id}@${detail.artifactRef.revision} [${detail.artifact.kind}] "${detail.artifact.name}"\n` +
              `Scope: workspace=${detail.workspaceId} project=${detail.projectId}\n` +
              `Content SHA-256: ${detail.revision.contentSha256}\n` +
              `Assets: ${detail.assets.map((a) => `${a.assetId} (${a.byteLength}B, sha256=${a.sha256.slice(0, 12)}...)`).join(", ") || "(none)"}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown artifacts subcommand "${sub ?? ""}". Expected "list" or "get".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "assets") {
      const sub = positionals[1]
      if (sub !== "read") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown assets subcommand "${sub ?? ""}". Expected "read".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const assetId = positionals[2]?.trim()
      if (!assetId) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: 'Missing <assetId> for "medical assets read <assetId>".',
          httpStatus: 400,
          retryable: false,
        })
      }

      const result = await client.assets.read(assetId, {
        workspaceId: wsId,
        projectId,
        range: values.range?.trim() || undefined,
      })
      const sliceSha256 = createHash("sha256").update(result.bytes).digest("hex")
      const outFile = values.out?.trim()
      if (outFile) {
        const resolvedOut = resolve(outFile)
        mkdirSync(dirname(resolvedOut), { recursive: true })
        writeFileSync(resolvedOut, result.bytes)
      }

      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              operationId: "asset.read",
              data: {
                schemaVersion: SCHEMA_VERSION,
                workspaceId: result.workspaceId,
                projectId: result.projectId,
                assetId: result.assetId,
                status: result.status,
                mediaType: result.mediaType,
                byteLength: result.byteLength,
                sha256: result.sha256,
                sliceSha256,
                cacheStatus: result.cacheStatus,
                contentRange: result.contentRange,
                acceptRanges: result.acceptRanges,
                writtenToOutput: Boolean(outFile),
                ...(!outFile
                  ? { dataBase64: Buffer.from(result.bytes).toString("base64") }
                  : {}),
              },
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Asset: ${result.assetId} status=${result.status} bytes=${result.byteLength} cache=${result.cacheStatus ?? "-"} sha256=${result.sha256 ?? "-"} sliceSha256=${sliceSha256}${result.contentRange ? ` range=${result.contentRange}` : ""}\n`,
        )
      }
      return 0
    }

    if (cmd === "spatial") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)

      if (sub === "volume") {
        const segArg = values.segmentation?.trim() || positionals[2]?.trim()
        if (!segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segmentation <artifactId>@<revision>" is required for "medical spatial volume".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segRef = parsePinnedArtifactRef(segArg)
        const segmentFlags = [
          ...(values.segment ?? []).map((s) => s.trim()).filter(Boolean),
          ...(values.segments
            ? values.segments
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : []),
        ]
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-spatial-volume-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const expectedLatestRevision =
          values["expected-latest-revision"] !== undefined
            ? parseIntArg(
                values["expected-latest-revision"],
                "expected-latest-revision",
              )
            : undefined
        const name = values.name?.trim() || undefined
        const measurementArtifactId = values["artifact-id"]?.trim() || undefined

        const inputPayload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          segmentation: segRef,
          ...(segmentFlags.length > 0 ? { segmentIds: segmentFlags } : {}),
          ...(name ? { name } : {}),
          ...(measurementArtifactId ? { measurementArtifactId } : {}),
        }

        const submitRes = await client.executeOperation(
          "spatial.volume",
          inputPayload,
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
            expectedLatestRevision,
          },
        )

        const shouldWait = !values["no-wait"]
        if (isAsyncOperationResponse(submitRes) && shouldWait) {
          io.stderr(
            `[medical] waiting for spatial.volume job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 120_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
            const resObj = finalJob.result as
              | {
                  measurement?: { id: string; revision: number }
                  segments?: Array<{
                    segmentId: string
                    label: string
                    voxelCount: number
                    volumeMm3: number
                    volumeMl: number
                  }>
                }
              | null
            if (resObj?.measurement) {
              io.stdout(
                `Measurement: ${resObj.measurement.id}@${resObj.measurement.revision}\n`,
              )
            }
            for (const seg of resObj?.segments ?? []) {
              io.stdout(
                `  - ${seg.segmentId} "${seg.label}": ${seg.voxelCount} voxels | ${seg.volumeMm3.toFixed(6)} mm^3 | ${seg.volumeMl.toFixed(6)} mL\n`,
              )
            }
          }

          if (finalJob.status === "succeeded") {
            return 0
          }
          const errCode =
            finalJob.error?.code ??
            (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
          return exitCodeForErrorCode(errCode)
        }

        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted spatial.volume job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed spatial.volume\n`)
        }
        return 0
      }

      if (sub === "reconstruct") {
        const segArg = values.segmentation?.trim() || positionals[2]?.trim()
        if (!segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segmentation <artifactId>@<revision>" is required for "medical spatial reconstruct".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segRef = parsePinnedArtifactRef(segArg)
        const segmentFlags = (values.segment ?? []).map((s) => s.trim()).filter(Boolean)
        if (segmentFlags.length !== 1) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Exactly one "--segment <segmentId>" flag is required for "medical spatial reconstruct".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segmentId = segmentFlags[0]
        const rawRole = values.role?.trim()
        if (rawRole !== undefined && rawRole !== "formal" && rawRole !== "preview") {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--role" must be "formal" or "preview".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const smoothingIterations =
          values.smooth !== undefined
            ? parseIntArg(values.smooth, "smooth")
            : undefined
        const smoothingPassBand =
          values["pass-band"] !== undefined
            ? Number(values["pass-band"].trim())
            : undefined
        if (
          smoothingPassBand !== undefined &&
          (!Number.isFinite(smoothingPassBand) ||
            smoothingPassBand <= 0 ||
            smoothingPassBand > 2)
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--pass-band" must be a finite number in (0, 2].',
            httpStatus: 400,
            retryable: false,
          })
        }
        const decimationTargetReduction =
          values.decimate !== undefined
            ? Number(values.decimate.trim())
            : undefined
        if (
          decimationTargetReduction !== undefined &&
          (!Number.isFinite(decimationTargetReduction) ||
            decimationTargetReduction < 0 ||
            decimationTargetReduction > 0.9)
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--decimate" must be a finite number in [0, 0.9].',
            httpStatus: 400,
            retryable: false,
          })
        }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-spatial-reconstruct-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const expectedLatestRevision =
          values["expected-latest-revision"] !== undefined
            ? parseIntArg(
                values["expected-latest-revision"],
                "expected-latest-revision",
              )
            : undefined
        const name = values.name?.trim() || undefined
        const meshArtifactId = values["artifact-id"]?.trim() || undefined

        const inputPayload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          segmentation: segRef,
          segmentId,
          ...(rawRole !== undefined ? { meshRole: rawRole } : {}),
          ...(smoothingIterations !== undefined
            ? { smoothingIterations }
            : {}),
          ...(smoothingPassBand !== undefined ? { smoothingPassBand } : {}),
          ...(decimationTargetReduction !== undefined
            ? { decimationTargetReduction }
            : {}),
          ...(values["no-vtp"] ? { includeVtp: false } : {}),
          ...(values["no-binary"] ? { includeBrowserBinary: false } : {}),
          ...(name ? { name } : {}),
          ...(meshArtifactId ? { meshArtifactId } : {}),
        }

        const submitRes = await client.executeOperation(
          "spatial.reconstruct",
          inputPayload,
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
            expectedLatestRevision,
          },
        )

        const shouldWait = !values["no-wait"]
        if (isAsyncOperationResponse(submitRes) && shouldWait) {
          io.stderr(
            `[medical] waiting for spatial.reconstruct job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 180_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
            const resObj = finalJob.result as
              | {
                  mesh?: { id: string; revision: number }
                  meshRole?: string
                  cacheHit?: boolean
                  isHistorical?: boolean
                  vertexCount?: number
                  triangleCount?: number
                  sourceMaskVolumeMm3?: number
                  meshEnclosedVolumeMm3?: number
                }
              | null
            if (resObj?.mesh) {
              io.stdout(
                `Mesh: ${resObj.mesh.id}@${resObj.mesh.revision} [${resObj.meshRole ?? "formal"}] verts=${resObj.vertexCount ?? 0} tris=${resObj.triangleCount ?? 0} cacheHit=${Boolean(resObj.cacheHit)} historical=${Boolean(resObj.isHistorical)}\n`,
              )
            }
          }

          if (finalJob.status === "succeeded") {
            return 0
          }
          const errCode =
            finalJob.error?.code ??
            (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
          return exitCodeForErrorCode(errCode)
        }

        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted spatial.reconstruct job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed spatial.reconstruct\n`)
        }
        return 0
      }

      if (sub === "inspect-mesh") {
        const meshArg = values.mesh?.trim() || positionals[2]?.trim()
        if (!meshArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--mesh <artifactId>@<revision>" is required for "medical spatial inspect-mesh".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const meshRef = parsePinnedArtifactRef(meshArg)
        const inspected = await client.projects
          .open(projId, { workspaceId: wsId })
          .spatial.inspectMesh(meshRef)

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "spatial.inspectMesh", data: inspected },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Mesh: ${inspected.mesh.id}@${inspected.mesh.revision} [${inspected.meshRole}] "${inspected.name}"\n` +
              `Source: ${inspected.sourceSegmentation.id}@${inspected.sourceSegmentation.revision} (latest=${inspected.latestSourceRevision}, isHistorical=${inspected.isHistorical}) segment=${inspected.segmentId}\n` +
              `Geometry: ${inspected.vertexCount} verts, ${inspected.triangleCount} tris, degenerate=${inspected.degenerateTriangleCount}, surfaceArea=${inspected.surfaceAreaMm2} mm^2, maskVol=${inspected.sourceMaskVolumeMm3} mm^3\n`,
          )
        }
        return 0
      }

      if (sub === "compare-grids") {
        const sourceArg = values.source?.trim()
        const targetArg = values.target?.trim()
        if (!sourceArg || !targetArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Both "--source <id>@<rev>" and "--target <id>@<rev>" are required for "medical spatial compare-grids".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const sourceRef = parsePinnedArtifactRef(sourceArg)
        const targetRef = parsePinnedArtifactRef(targetArg)
        const toleranceMm =
          values["tolerance-mm"] !== undefined
            ? parseFiniteNumArg(values["tolerance-mm"], "tolerance-mm")
            : undefined

        const compared = await client.projects
          .open(projId, { workspaceId: wsId })
          .spatial.compareGrids({
            source: sourceRef,
            target: targetRef,
            ...(toleranceMm !== undefined ? { toleranceMm } : {}),
          })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "spatial.compareGrids", data: compared },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Grid Comparison: ${compared.source.id}@${compared.source.revision} (${compared.sourceKind}) vs ${compared.target.id}@${compared.target.revision} (${compared.targetKind})\n` +
              `Relation: ${compared.relation} | requiresResample=${compared.requiresResample} | requiresExplicitFrameTransform=${compared.requiresExplicitFrameTransform}\n` +
              `Deltas: origin=${compared.originDeltaMm.toFixed(6)} mm | maxCorner=${compared.maxCornerDeltaMm.toFixed(6)} mm | orientation=${compared.orientationDeltaDeg.toFixed(4)} deg\n` +
              `Explanation: ${compared.explanation}\n`,
          )
        }
        return 0
      }

      if (sub === "transform-point") {
        const rawPointsStr = values.points?.trim()
        if (!rawPointsStr) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--points <x,y,z;x2,y2,z2>" is required for "medical spatial transform-point".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const pointsList: [number, number, number][] = rawPointsStr
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((entry) => {
            const coords = parseFloatTupleArg(entry, 3, "points")
            return [coords[0], coords[1], coords[2]]
          })
        if (pointsList.length === 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--points" must specify at least one x,y,z point.',
            httpStatus: 400,
            retryable: false,
          })
        }

        const sourceFrameId = values["source-frame"]?.trim() || undefined
        const targetFrameId = values["target-frame"]?.trim() || undefined
        const sourceArtifact = values.source?.trim()
          ? parsePinnedArtifactRef(values.source.trim())
          : undefined
        const targetArtifact = values.target?.trim()
          ? parsePinnedArtifactRef(values.target.trim())
          : undefined

        const rawDirection = values.direction?.trim()
        if (
          rawDirection !== undefined &&
          rawDirection !== "source-to-target" &&
          rawDirection !== "target-to-source"
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--direction" must be "source-to-target" or "target-to-source".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const transforms = (values.matrix ?? []).map((rawMat, idx) => ({
          kind: "affine4x4" as const,
          matrix: parseFloatTupleArg(rawMat, 16, "matrix"),
          orderIndex: idx,
        }))
        const registrationRef = values.registration?.trim()
          ? parsePinnedArtifactRef(values.registration.trim())
          : undefined

        const result = await client.projects
          .open(projId, { workspaceId: wsId })
          .spatial.transformPoint({
            points: pointsList,
            ...(sourceFrameId !== undefined ? { sourceFrameId } : {}),
            ...(targetFrameId !== undefined ? { targetFrameId } : {}),
            ...(sourceArtifact !== undefined ? { sourceArtifact } : {}),
            ...(targetArtifact !== undefined ? { targetArtifact } : {}),
            ...(rawDirection !== undefined ? { direction: rawDirection } : {}),
            ...(transforms.length > 0 ? { transforms } : {}),
            ...(registrationRef !== undefined ? { registration: registrationRef } : {}),
            verifyInverse: !values["no-verify-inverse"],
          })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "spatial.transformPoint", data: result },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Transform Point (${result.direction}): ${result.inputFrameId} -> ${result.outputFrameId} [${result.coordinateSystem} ${result.unit}] transforms=${result.transformCount} maxInvErr=${result.maxInverseErrorMm.toExponential(3)} mm\n`,
          )
          for (const pt of result.points) {
            io.stdout(
              `  [${pt.index}] (${pt.inputPointLPS.join(", ")}) -> (${pt.transformedPointLPS.join(", ")})\n`,
            )
          }
        }
        return 0
      }

      if (sub === "resample") {
        const sourceArg = values.source?.trim() || positionals[2]?.trim()
        if (!sourceArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--source <artifactId>@<revision>" is required for "medical spatial resample".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const sourceRef = parsePinnedArtifactRef(sourceArg)

        const targetGridArg = values["target-grid"]?.trim()
        const targetGridJsonArg = values["target-grid-json"]?.trim()
        if (Boolean(targetGridArg) === Boolean(targetGridJsonArg)) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Specify exactly one of "--target-grid <id>@<rev>" or "--target-grid-json <json>" for "medical spatial resample".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const targetGridArtifact = targetGridArg
          ? parsePinnedArtifactRef(targetGridArg)
          : undefined
        let targetGridObj: unknown
        if (targetGridJsonArg) {
          try {
            targetGridObj = JSON.parse(targetGridJsonArg) as unknown
          } catch {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--target-grid-json" must be valid JSON.',
              httpStatus: 400,
              retryable: false,
            })
          }
        }

        const rawInterp = values.interpolation?.trim()
        if (
          rawInterp !== undefined &&
          rawInterp !== "nearest" &&
          rawInterp !== "linear" &&
          rawInterp !== "bspline"
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--interpolation" must be "nearest", "linear", or "bspline".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const outsideValue =
          values["outside-value"] !== undefined
            ? parseFiniteNumArg(values["outside-value"], "outside-value")
            : undefined
        const toleranceMm =
          values["tolerance-mm"] !== undefined
            ? parseFiniteNumArg(values["tolerance-mm"], "tolerance-mm")
            : undefined
        const outputDtype = values["output-dtype"]?.trim() || undefined

        const rawDirection = values.direction?.trim()
        if (
          rawDirection !== undefined &&
          rawDirection !== "source-to-target" &&
          rawDirection !== "target-to-source"
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--direction" must be "source-to-target" or "target-to-source".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const matrixFlags = values.matrix ?? []
        const registrationRef = values.registration?.trim()
          ? parsePinnedArtifactRef(values.registration.trim())
          : undefined
        const transformSpec =
          matrixFlags.length > 0 || rawDirection !== undefined
            ? {
                direction: rawDirection ?? "source-to-target",
                transforms: matrixFlags.map((rawMat, idx) => ({
                  kind: "affine4x4" as const,
                  matrix: parseFloatTupleArg(rawMat, 16, "matrix"),
                  orderIndex: idx,
                })),
              }
            : undefined

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-spatial-resample-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const expectedLatestRevision =
          values["expected-latest-revision"] !== undefined
            ? parseIntArg(
                values["expected-latest-revision"],
                "expected-latest-revision",
              )
            : undefined
        const name = values.name?.trim() || undefined
        const outputArtifactId = values["artifact-id"]?.trim() || undefined

        const inputPayload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          source: sourceRef,
          ...(targetGridArtifact ? { targetGridArtifact } : {}),
          ...(targetGridObj !== undefined ? { targetGrid: targetGridObj } : {}),
          ...(transformSpec ? { transform: transformSpec } : {}),
          ...(registrationRef ? { registration: registrationRef } : {}),
          ...(rawInterp !== undefined ? { interpolation: rawInterp } : {}),
          ...(outsideValue !== undefined ? { outsideValue } : {}),
          ...(toleranceMm !== undefined ? { toleranceMm } : {}),
          ...(outputDtype !== undefined ? { outputDtype } : {}),
          ...(name ? { name } : {}),
          ...(outputArtifactId ? { outputArtifactId } : {}),
        }

        const submitRes = await client.executeOperation(
          "spatial.resample",
          inputPayload,
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
            expectedLatestRevision,
          },
        )

        const shouldWait = !values["no-wait"]
        if (isAsyncOperationResponse(submitRes) && shouldWait) {
          io.stderr(
            `[medical] waiting for spatial.resample job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 180_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
            const resObj = finalJob.result as
              | {
                  output?: { id: string; revision: number }
                  outputKind?: string
                  interpolation?: string
                  outsideValue?: number
                }
              | null
            if (resObj?.output) {
              io.stdout(
                `Resampled ${resObj.outputKind ?? "artifact"}: ${resObj.output.id}@${resObj.output.revision} (interp=${resObj.interpolation}, outside=${resObj.outsideValue})\n`,
              )
            }
          }

          if (finalJob.status === "succeeded") {
            return 0
          }
          const errCode =
            finalJob.error?.code ??
            (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
          return exitCodeForErrorCode(errCode)
        }

        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted spatial.resample job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed spatial.resample\n`)
        }
        return 0
      }

      if (sub === "split-by-plane") {
        const segArg = values.segmentation?.trim() || positionals[2]?.trim()
        if (!segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segmentation <artifactId>@<revision>" is required for "medical spatial split-by-plane".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segIds = (values.segment ?? []).map((s) => s.trim()).filter(Boolean)
        if (segIds.length !== 1) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Exactly one "--segment <segmentId>" flag is required for "medical spatial split-by-plane".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const originRaw = values.origin?.trim()
        const normalRaw = values.normal?.trim()
        if (!originRaw || !normalRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--origin <x,y,z>" and "--normal <nx,ny,nz>" are required for "medical spatial split-by-plane".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segRef = parsePinnedArtifactRef(segArg)
        const planeOriginLPS = parseFloatTupleArg(originRaw, 3, "origin") as Vec3
        const planeNormalLPS = parseFloatTupleArg(normalRaw, 3, "normal") as Vec3

        const frameIdArg =
          values["frame-id"]?.trim() ||
          values["expected-frame-id"]?.trim() ||
          undefined
        const toleranceMm =
          values["tolerance-mm"] !== undefined
            ? parseFiniteNumArg(values["tolerance-mm"], "tolerance-mm")
            : undefined
        const onPlaneSide = values["on-plane-side"]?.trim() || undefined
        if (
          onPlaneSide !== undefined &&
          onPlaneSide !== "positive" &&
          onPlaneSide !== "negative"
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--on-plane-side" must be "positive" or "negative".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const outputMode = values["output-mode"]?.trim() || undefined
        if (
          outputMode !== undefined &&
          outputMode !== "derived-segmentation" &&
          outputMode !== "draft-segment"
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--output-mode" must be "derived-segmentation" or "draft-segment".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const draftId = values.draft?.trim() || undefined
        const expectedHead = values["expected-head"]?.trim()
          ? parsePinnedArtifactRef(values["expected-head"].trim())
          : undefined
        const positiveSegmentLabel = values["positive-label"]?.trim() || undefined
        const negativeSegmentLabel = values["negative-label"]?.trim() || undefined
        const positiveSegmentId =
          values["positive-segment-id"]?.trim() || undefined
        const negativeSegmentId =
          values["negative-segment-id"]?.trim() || undefined
        const name = values.name?.trim() || undefined
        const segmentationArtifactId = values["artifact-id"]?.trim() || undefined
        const measurementArtifactId =
          values["measurement-id"]?.trim() || undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-spatial-split-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const expectedLatestRevision =
          values["expected-latest-revision"] !== undefined
            ? parseIntArg(
                values["expected-latest-revision"],
                "expected-latest-revision",
              )
            : undefined

        const inputPayload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          segmentation: segRef,
          segmentId: segIds[0],
          planeOriginLPS,
          planeNormalLPS,
          ...(frameIdArg ? { frameId: frameIdArg } : {}),
          ...(toleranceMm !== undefined
            ? { planeToleranceMm: toleranceMm }
            : {}),
          ...(onPlaneSide ? { onPlaneSide } : {}),
          ...(outputMode ? { outputMode } : {}),
          ...(positiveSegmentLabel ? { positiveSegmentLabel } : {}),
          ...(negativeSegmentLabel ? { negativeSegmentLabel } : {}),
          ...(positiveSegmentId ? { positiveSegmentId } : {}),
          ...(negativeSegmentId ? { negativeSegmentId } : {}),
          ...(name ? { name } : {}),
          ...(segmentationArtifactId ? { segmentationArtifactId } : {}),
          ...(measurementArtifactId ? { measurementArtifactId } : {}),
          ...(draftId ? { draftId } : {}),
          ...(expectedHead ? { expectedHead } : {}),
        }

        const submitRes = await client.executeOperation(
          "spatial.splitByPlane",
          inputPayload,
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
            expectedLatestRevision,
          },
        )

        const shouldWait = !values["no-wait"]
        if (isAsyncOperationResponse(submitRes) && shouldWait) {
          io.stderr(
            `[medical] waiting for spatial.splitByPlane job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 180_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
            const resObj = finalJob.result as
              | {
                  segmentation?: { id: string; revision: number }
                  measurement?: { id: string; revision: number }
                  positive?: {
                    segmentId: string
                    voxelCount: number
                    volumeMl: number
                    geometricPercent: number | null
                  }
                  negative?: {
                    segmentId: string
                    voxelCount: number
                    volumeMl: number
                    geometricPercent: number | null
                  }
                }
              | null
            if (resObj?.segmentation && resObj.positive && resObj.negative) {
              io.stdout(
                `Split output: ${resObj.segmentation.id}@${resObj.segmentation.revision} (report ${resObj.measurement?.id}@${resObj.measurement?.revision})\n` +
                  `  (+) ${resObj.positive.segmentId}: ${resObj.positive.voxelCount} voxels, ${resObj.positive.volumeMl.toFixed(6)} mL` +
                  (resObj.positive.geometricPercent !== null
                    ? ` (${resObj.positive.geometricPercent.toFixed(2)}% research-only geometric)`
                    : "") +
                  `\n` +
                  `  (-) ${resObj.negative.segmentId}: ${resObj.negative.voxelCount} voxels, ${resObj.negative.volumeMl.toFixed(6)} mL` +
                  (resObj.negative.geometricPercent !== null
                    ? ` (${resObj.negative.geometricPercent.toFixed(2)}% research-only geometric)`
                    : "") +
                  `\n`,
              )
            }
          }

          if (finalJob.status === "succeeded") {
            return 0
          }
          const errCode =
            finalJob.error?.code ??
            (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
          return exitCodeForErrorCode(errCode)
        }

        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted spatial.splitByPlane job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed spatial.splitByPlane\n`)
        }
        return 0
      }

      if (sub === "distance") {
        const defRaw = values.definition?.trim()
        const parsedDef = DistanceDefinitionSchema.safeParse(defRaw)
        if (!parsedDef.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--definition" is required for "medical spatial distance" and must be "point-to-point" or "surface-to-surface".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-spatial-dist-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const expectedLatestRevision =
          values["expected-latest-revision"] !== undefined
            ? parseIntArg(
                values["expected-latest-revision"],
                "expected-latest-revision",
              )
            : undefined

        const parsePointOperand = (
          raw: string | undefined,
          flagName: string,
        ): DistancePointOperand => {
          const trimmed = raw?.trim()
          if (!trimmed) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Flag "--${flagName}" is required when --definition is "point-to-point".`,
              httpStatus: 400,
              retryable: false,
            })
          }
          if (trimmed.includes("@")) {
            return { kind: "landmark", annotation: parsePinnedArtifactRef(trimmed) }
          }
          const rawParts = trimmed.split(",").map((s) => s.trim())
          const parts = rawParts.map((s) => Number(s))
          if (
            rawParts.length !== 3 ||
            rawParts.some((s) => s.length === 0) ||
            !parts.every((n) => Number.isFinite(n))
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Flag "--${flagName}" must be "<annId>@<rev>" or 3 finite LPS coordinates "x,y,z".`,
              httpStatus: 400,
              retryable: false,
            })
          }
          const frameId = values["frame-id"]?.trim()
          if (!frameId) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Flag "--frame-id" is required when passing inline coordinates to "--${flagName}".`,
              httpStatus: 400,
              retryable: false,
            })
          }
          return {
            kind: "inline",
            pointLPS: [parts[0], parts[1], parts[2]],
            frameId,
          }
        }

        const payload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          definition: parsedDef.data,
          ...(values["reject-stale"] ? { rejectStaleSources: true } : {}),
          ...(values.name?.trim() ? { name: values.name.trim() } : {}),
          ...(values["artifact-id"]?.trim()
            ? { measurementArtifactId: values["artifact-id"].trim() }
            : {}),
        }

        if (parsedDef.data === "point-to-point") {
          payload.pointA = parsePointOperand(values["point-a"], "point-a")
          payload.pointB = parsePointOperand(values["point-b"], "point-b")
        } else {
          const meshARaw = values["mesh-a"]?.trim()
          const meshBRaw = values["mesh-b"]?.trim()
          if (!meshARaw || !meshBRaw) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flags "--mesh-a <id>@<rev>" and "--mesh-b <id>@<rev>" are required when --definition is "surface-to-surface".',
              httpStatus: 400,
              retryable: false,
            })
          }
          payload.meshA = parsePinnedArtifactRef(meshARaw)
          payload.meshB = parsePinnedArtifactRef(meshBRaw)
          if (values["approximation-mode"]?.trim()) {
            const parsedMode = SurfaceDistanceApproximationModeSchema.safeParse(
              values["approximation-mode"].trim(),
            )
            if (!parsedMode.success) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flag "--approximation-mode" must be "exact-continuous-triangle" or "vertex-sampled-approx".',
                httpStatus: 400,
                retryable: false,
              })
            }
            payload.approximationMode = parsedMode.data
          }
        }

        const projectClient = client.projects.open(projId, { workspaceId: wsId })
        const submitRes = await projectClient.executeOperation(
          "spatial.distance",
          payload,
          { idempotencyKey, expectedLatestRevision },
        )

        const shouldWait = !values["no-wait"]
        if (isAsyncOperationResponse(submitRes) && shouldWait) {
          io.stderr(
            `[medical] waiting for spatial.distance job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 180_000,
            onProgress: (job) => {
              if (job.progress) {
                io.stderr(
                  `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
                )
              }
            },
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: finalJob.status === "succeeded",
                  operationId: finalJob.operationId,
                  jobId: finalJob.jobId,
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
            const resObj = finalJob.result as
              | {
                  measurement?: { id: string; revision: number }
                  distanceMm?: number
                  pointA?: Vec3
                  pointB?: Vec3
                  definition?: string
                  isHistorical?: boolean
                }
              | null
            if (resObj?.measurement && typeof resObj.distanceMm === "number") {
              io.stdout(
                `Distance (${resObj.definition}): ${resObj.distanceMm.toFixed(6)} mm | A=[${resObj.pointA?.join(", ")}] | B=[${resObj.pointB?.join(", ")}] | measurement=${resObj.measurement.id}@${resObj.measurement.revision}${resObj.isHistorical ? " [HISTORICAL]" : ""}\n`,
              )
            }
          }

          if (finalJob.status === "succeeded") {
            return 0
          }
          const errCode =
            finalJob.error?.code ??
            (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
          return exitCodeForErrorCode(errCode)
        }

        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted spatial.distance job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed spatial.distance\n`)
        }
        return 0
      }

      if (sub === "inspect-distance") {
        const measRaw = values.measurement?.trim() ?? positionals[2]?.trim()
        if (!measRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--measurement <measId>@<rev>" is required for "medical spatial inspect-distance".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const measRef = parsePinnedArtifactRef(measRaw)
        const projectClient = client.projects.open(projId, { workspaceId: wsId })
        const inspected = await projectClient.spatial.inspectDistance(measRef)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "spatial.inspectDistance",
                data: inspected,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Measurement ${inspected.measurement.id}@${inspected.measurement.revision} (${inspected.definition}): ${inspected.distanceMm.toFixed(6)} mm | A=[${inspected.pointA.join(", ")}] | B=[${inspected.pointB.join(", ")}] | algo=${inspected.algorithmId}@${inspected.algorithmVersion} | historical=${inspected.isHistorical}\n`,
          )
        }
        return 0
      }

      if (sub === "register") {
        const fixedArg = values.fixed?.trim()
        const movingArg = values.moving?.trim()
        if (!fixedArg || !movingArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--fixed <vol@rev>" and "--moving <vol@rev>" are required for "medical spatial register".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const payload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          fixedVolume: parsePinnedArtifactRef(fixedArg),
          movingVolume: parsePinnedArtifactRef(movingArg),
          ...(values["transform-type"]?.trim()
            ? { transformType: values["transform-type"].trim() }
            : {}),
          ...(values["histogram-bins"] !== undefined
            ? {
                histogramBins: parseIntArg(
                  values["histogram-bins"],
                  "histogram-bins",
                ),
              }
            : {}),
          ...(values["max-iterations"] !== undefined
            ? {
                maxIterations: parseIntArg(
                  values["max-iterations"],
                  "max-iterations",
                ),
              }
            : {}),
          ...(values["sampling-percentage"] !== undefined
            ? {
                samplingPercentage: parseFiniteNumArg(
                  values["sampling-percentage"],
                  "sampling-percentage",
                ),
              }
            : {}),
          ...(values["sampling-seed"] !== undefined
            ? {
                samplingSeed: parseIntArg(
                  values["sampling-seed"],
                  "sampling-seed",
                ),
              }
            : {}),
          ...(values.name?.trim() ? { name: values.name.trim() } : {}),
          ...(values["artifact-id"]?.trim()
            ? { registrationArtifactId: values["artifact-id"].trim() }
            : {}),
        }
        return runCliAsyncP1Operation("spatial.register", payload, {
          wsId,
          projId,
          keyPrefix: "spatial-register",
          timeoutMs: 300_000,
        })
      }

      if (sub === "import-flirt") {
        const fixedArg = values.fixed?.trim()
        const movingArg = values.moving?.trim()
        const matrixArg = values.matrix?.[0]?.trim()
        if (!fixedArg || !movingArg || !matrixArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--fixed <vol@rev>", "--moving <vol@rev>", and "--matrix <path|json>" are required for "medical spatial import-flirt".',
            httpStatus: 400,
            retryable: false,
            operationId: "spatial.importFlirtRegistration",
          })
        }
        const fixedVolume = parsePinnedArtifactRef(fixedArg)
        const movingVolume = parsePinnedArtifactRef(movingArg)

        let flirtMatrix: number[] | undefined
        let flirtMatrixText: string | undefined
        if (matrixArg.startsWith("[")) {
          let parsedJson: unknown
          try {
            parsedJson = JSON.parse(matrixArg)
          } catch {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--matrix" JSON value could not be parsed as a 16-number 4x4 array.',
              httpStatus: 400,
              retryable: false,
              operationId: "spatial.importFlirtRegistration",
            })
          }
          if (
            !Array.isArray(parsedJson) ||
            parsedJson.length !== 16 ||
            !parsedJson.every(
              (v) => typeof v === "number" && Number.isFinite(v),
            )
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--matrix" JSON array must contain exactly 16 finite numbers.',
              httpStatus: 400,
              retryable: false,
              operationId: "spatial.importFlirtRegistration",
            })
          }
          flirtMatrix = parsedJson
        } else {
          const commaTokens = matrixArg
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
          if (
            commaTokens.length === 16 &&
            commaTokens.every((t) => Number.isFinite(Number(t)))
          ) {
            flirtMatrix = commaTokens.map(Number)
          } else if (existsSync(matrixArg)) {
            flirtMatrixText = readFileSync(matrixArg, "utf8")
          } else {
            const wsTokens = matrixArg.trim().split(/\s+/)
            if (
              wsTokens.length === 16 &&
              wsTokens.every((t) => Number.isFinite(Number(t)))
            ) {
              flirtMatrix = wsTokens.map(Number)
            } else {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flag "--matrix" must be an existing FLIRT .mat file path, a 16-number JSON array, or 16 whitespace/comma-separated numbers.',
                httpStatus: 400,
                retryable: false,
                operationId: "spatial.importFlirtRegistration",
              })
            }
          }
        }

        const transformTypeRaw = values["transform-type"]?.trim()
        let transformType: "rigid" | "affine" | undefined
        if (transformTypeRaw) {
          if (transformTypeRaw !== "rigid" && transformTypeRaw !== "affine") {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--transform-type" must be "rigid" or "affine".',
              httpStatus: 400,
              retryable: false,
              operationId: "spatial.importFlirtRegistration",
            })
          }
          transformType = transformTypeRaw
        }

        const projectClient = client.projects.open(projId, {
          workspaceId: wsId,
        })
        const result = await projectClient.spatial.importFlirtRegistration({
          fixedVolume,
          movingVolume,
          ...(flirtMatrix ? { flirtMatrix } : {}),
          ...(flirtMatrixText !== undefined ? { flirtMatrixText } : {}),
          ...(transformType ? { transformType } : {}),
          ...(values.name?.trim() ? { name: values.name.trim() } : {}),
          ...(values["artifact-id"]?.trim()
            ? { registrationArtifactId: values["artifact-id"].trim() }
            : {}),
          ...(values["idempotency-key"]?.trim()
            ? { idempotencyKey: values["idempotency-key"].trim() }
            : {}),
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "spatial.importFlirtRegistration",
                replayed: result.replayed,
                receipt: result.receipt,
                data: result,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `FLIRT registration imported: ${result.registration.id}@${result.registration.revision} (moving=${result.movingHandedness} -> fixed=${result.fixedHandedness}, inverseErr=${result.matrixInverseMaxError.toExponential(2)})\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown spatial subcommand "${sub ?? ""}". Expected "volume", "reconstruct", "inspect-mesh", "compare-grids", "transform-point", "resample", "split-by-plane", "distance", "inspect-distance", "register", or "import-flirt".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "vascular") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)

      if (sub === "territory") {
        const segArg = values.segmentation?.trim()
        const organSegmentId = values.organ?.trim()
        const vesselsRaw = values.vessels?.trim()
        if (!segArg || !organSegmentId || !vesselsRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--segmentation <s@r>", "--organ <segId>", and "--vessels <id1,id2,...>" are required for "medical vascular territory".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const vesselSegmentIds = vesselsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        const computeCenterline = Boolean(values["compute-centerline"])
        let centerlineEndpointsLPS: [Vec3, Vec3] | undefined
        if (values["centerline-endpoints"]?.trim()) {
          const pts = parseLpsPointsFlag(
            values["centerline-endpoints"].trim(),
            "centerline-endpoints",
          )
          if (pts.length !== 2) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--centerline-endpoints" must specify exactly 2 semicolon-separated LPS points ("x1,y1,z1;x2,y2,z2").',
              httpStatus: 400,
              retryable: false,
            })
          }
          centerlineEndpointsLPS = [pts[0], pts[1]]
        }

        const payload: Record<string, unknown> = {
          schemaVersion: SCHEMA_VERSION,
          segmentation: parsePinnedArtifactRef(segArg),
          organSegmentId,
          vesselSegmentIds,
          computeCenterline,
          ...(values["centerline-segment"]?.trim()
            ? { centerlineSegmentId: values["centerline-segment"].trim() }
            : {}),
          ...(centerlineEndpointsLPS ? { centerlineEndpointsLPS } : {}),
          ...(values.name?.trim() ? { name: values.name.trim() } : {}),
          ...(values["artifact-id"]?.trim()
            ? { segmentationArtifactId: values["artifact-id"].trim() }
            : {}),
          ...(values["measurement-id"]?.trim()
            ? { measurementArtifactId: values["measurement-id"].trim() }
            : {}),
        }
        return runCliAsyncP1Operation("vascular.territory", payload, {
          wsId,
          projId,
          keyPrefix: "vascular-territory",
        })
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown vascular subcommand "${sub ?? ""}". Expected "territory".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "annotation") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      if (sub === "create-point") {
        const label = values.label?.trim()
        const ptRaw = values["point-lps"]?.[0]?.trim()
        if (!label || !ptRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--label <name>" and "--point-lps <x,y,z>" are required for "medical annotation create-point".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const rawPtParts = ptRaw.split(",").map((s) => s.trim())
        const ptParts = rawPtParts.map((s) => Number(s))
        if (
          rawPtParts.length !== 3 ||
          rawPtParts.some((s) => s.length === 0) ||
          !ptParts.every((n) => Number.isFinite(n))
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--point-lps" must be 3 finite coordinates "x,y,z".',
            httpStatus: 400,
            retryable: false,
          })
        }
        let localPoint: Vec3 | undefined
        if (values["local-point"]?.trim()) {
          const rawLpParts = values["local-point"]
            .trim()
            .split(",")
            .map((s) => s.trim())
          const lpParts = rawLpParts.map((s) => Number(s))
          if (
            rawLpParts.length !== 3 ||
            rawLpParts.some((s) => s.length === 0) ||
            !lpParts.every((n) => Number.isFinite(n))
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--local-point" must be 3 finite coordinates "x,y,z".',
              httpStatus: 400,
              retryable: false,
            })
          }
          localPoint = [lpParts[0], lpParts[1], lpParts[2]]
        }
        let localCoordinateSystem: "LPS" | "RAS" | undefined
        if (values["local-cs"]?.trim()) {
          const parsedCs = LocalCoordinateSystemSchema.safeParse(
            values["local-cs"].trim().toUpperCase(),
          )
          if (!parsedCs.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--local-cs" must be "LPS" or "RAS".',
              httpStatus: 400,
              retryable: false,
            })
          }
          localCoordinateSystem = parsedCs.data
        }
        const referenceArtifact = values.reference?.trim()
          ? parsePinnedArtifactRef(values.reference.trim())
          : undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-ann-pt-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.annotations.createPoint({
          label,
          pointLPS: [ptParts[0], ptParts[1], ptParts[2]],
          ...(values["frame-id"]?.trim()
            ? { frameId: values["frame-id"].trim() }
            : {}),
          ...(referenceArtifact ? { referenceArtifact } : {}),
          ...(values.segment?.[0]?.trim()
            ? { segmentId: values.segment[0].trim() }
            : {}),
          ...(values.description?.trim()
            ? { description: values.description.trim() }
            : {}),
          ...(localPoint ? { localPoint } : {}),
          ...(localCoordinateSystem ? { localCoordinateSystem } : {}),
          ...(values.name?.trim() ? { name: values.name.trim() } : {}),
          ...(values["artifact-id"]?.trim()
            ? { annotationArtifactId: values["artifact-id"].trim() }
            : {}),
          idempotencyKey,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "annotation.createPoint",
                replayed: result.replayed,
                data: result.output,
                receipt: result.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Landmark ${result.output.annotation.id}@${result.output.annotation.revision} "${result.output.label}" pointLPS=[${result.output.pointLPS.join(", ")}] frame=${result.output.frameId}${result.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown annotation subcommand "${sub ?? ""}". Expected "create-point".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "operations") {
      const sub = positionals[1]
      if (sub === "list") {
        const authorizedOnly = Boolean(values.authorized)
        const idsOnly = Boolean(values["ids-only"])
        const summaryMode = Boolean(values.summary)
        if (idsOnly && summaryMode) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--ids-only" and "--summary" are mutually exclusive for "medical operations list".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const idsFilter =
          values.ids !== undefined
            ? values.ids
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined

        if (idsOnly) {
          const ops = await client.listOperationsSummary({
            authorizedOnly,
            workspaceId: authorizedOnly ? workspaceId : undefined,
            ...(idsFilter !== undefined ? { ids: idsFilter } : {}),
          })
          const operationIds = ops.map((op) => op.id)
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "operations.list",
                  data: {
                    ...(authorizedOnly ? { authorizedOnly: true } : {}),
                    view: "ids-only",
                    count: operationIds.length,
                    operationIds,
                  },
                },
                null,
                2,
              )}\n`,
            )
          } else {
            for (const id of operationIds) {
              io.stdout(`${id}\n`)
            }
          }
          return 0
        }

        if (summaryMode) {
          const operations = await client.listOperationsSummary({
            authorizedOnly,
            workspaceId: authorizedOnly ? workspaceId : undefined,
            ...(idsFilter !== undefined ? { ids: idsFilter } : {}),
          })
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "operations.list",
                  data: {
                    ...(authorizedOnly ? { authorizedOnly: true } : {}),
                    view: "summary",
                    operations,
                  },
                },
                null,
                2,
              )}\n`,
            )
          } else {
            for (const op of operations) {
              io.stdout(
                `${op.id}@${op.version} [${op.mode}/${op.effect}] perms=[${op.permissions.join(",")}] — ${op.description}\n`,
              )
            }
          }
          return 0
        }

        const operations = await client.listOperations(
          authorizedOnly || idsFilter !== undefined
            ? {
                ...(authorizedOnly ? { authorizedOnly: true, workspaceId } : {}),
                ...(idsFilter !== undefined ? { ids: idsFilter } : {}),
              }
            : undefined,
        )
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "operations.list",
                data: {
                  ...(authorizedOnly ? { authorizedOnly: true } : {}),
                  operations,
                },
              },
              null,
              2,
            )}\n`,
          )
        } else {
          for (const op of operations) {
            io.stdout(
              `${op.id}@${op.version} [${op.mode}/${op.effect}] perms=[${op.permissions.join(",")}] — ${op.description}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "describe") {
        const opId = positionals[2]
        if (!opId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: "Missing operation ID for 'medical operations describe <id>'.",
            httpStatus: 400,
            retryable: false,
          })
        }
        const descriptor = await client.describeOperation(opId)
        const inputOnly = Boolean(values["input-only"])
        if (jsonMode) {
          const data = inputOnly
            ? {
                schemaVersion: descriptor.schemaVersion,
                id: descriptor.id,
                version: descriptor.version,
                description: descriptor.description,
                mode: descriptor.mode,
                effect: descriptor.effect,
                permissions: descriptor.permissions,
                idempotencyRequired: descriptor.idempotencyRequired,
                inputJsonSchema: descriptor.inputJsonSchema,
              }
            : descriptor
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "operations.describe", data }, null, 2)}\n`,
          )
        } else {
          io.stdout(formatOperationHelpText(descriptor))
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown operations subcommand "${sub ?? ""}". Expected "list" or "describe".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "mcp") {
      const sub = positionals[1]
      if (sub === "serve") {
        // Strict loopback enforcement for MCP bridge (NEVER bypassed by MS_ALLOW_REMOTE_URL)
        const parsedBase = new URL(baseUrl)
        if (!isLoopbackHostname(parsedBase.hostname)) {
          throw new MedicalSpatialApiError({
            code: "PERMISSION_DENIED",
            message:
              'MCP bridge "medical mcp serve" strictly requires a loopback Core URL (127.0.0.1, localhost, or ::1).',
            httpStatus: 403,
            retryable: false,
            details: { reason: "DISALLOWED_REMOTE_HOST" },
          })
        }
        const stdinStream = io.stdin ?? process.stdin
        return runMedicalMcpStdioServer({
          client,
          workspaceId,
          projectId,
          stdin: stdinStream,
          stdout: io.stdout,
          stderr: io.stderr,
        })
      }
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown mcp subcommand "${sub ?? ""}". Expected "serve".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "run") {
      const sub = positionals[1]
      const RESEARCH_RUN_SUBCOMMANDS = new Set([
        "create",
        "record-step",
        "complete",
        "cancel",
        "inspect",
        "list",
        "events",
        "archive",
        "replay",
        "recompute",
      ])
      if (sub && RESEARCH_RUN_SUBCOMMANDS.has(sub)) {
        const wsId = requireWorkspaceId(workspaceId)
        const projId = requireProjectId(projectId)
        const projectClient = client.projects.open(projId, { workspaceId: wsId })

        if (sub === "create") {
          const title = values.title?.trim() || values.name?.trim()
          if (!title) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--title <title>" is required for "medical run create".',
              httpStatus: 400,
              retryable: false,
            })
          }

          let inputRevisions: ResearchRunInputRevisionInput[] = []
          if (values["input-revisions-json"]?.trim()) {
            let parsedJson: unknown
            try {
              parsedJson = JSON.parse(values["input-revisions-json"].trim())
            } catch {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: 'Flag "--input-revisions-json" must be valid JSON.',
                httpStatus: 400,
                retryable: false,
              })
            }
            if (!Array.isArray(parsedJson)) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flag "--input-revisions-json" must be a JSON array.',
                httpStatus: 400,
                retryable: false,
              })
            }
            inputRevisions = parsedJson.map((item) =>
              ResearchRunInputRevisionInputSchema.parse(item),
            )
          } else {
            const rawRevs = values["input-rev"] ?? []
            for (const entry of rawRevs) {
              const eqIdx = entry.indexOf("=")
              if (eqIdx <= 0 || eqIdx === entry.length - 1) {
                throw new MedicalSpatialApiError({
                  code: "INVALID_ARGUMENT",
                  message:
                    'Flag "--input-rev" must use "<role>=<artifactId>@<revision>" syntax.',
                  httpStatus: 400,
                  retryable: false,
                })
              }
              const role = entry.slice(0, eqIdx).trim()
              const artifact = parsePinnedArtifactRef(entry.slice(eqIdx + 1))
              inputRevisions.push({ role, artifact })
            }
          }
          if (inputRevisions.length === 0) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'At least one "--input-rev <role>=<id>@<rev>" or "--input-revisions-json" is required for "medical run create".',
              httpStatus: 400,
              retryable: false,
            })
          }

          let budget: Record<string, unknown> | undefined
          if (values["budget-json"]?.trim()) {
            try {
              budget = JSON.parse(values["budget-json"].trim()) as Record<
                string,
                unknown
              >
            } catch {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: 'Flag "--budget-json" must be valid JSON.',
                httpStatus: 400,
                retryable: false,
              })
            }
          }
          if (
            values["max-steps"] !== undefined ||
            values["max-observations"] !== undefined ||
            values["max-jobs"] !== undefined ||
            values["max-duration-ms"] !== undefined
          ) {
            budget = {
              ...(budget ?? {}),
              ...(values["max-steps"] !== undefined
                ? { maxSteps: parseIntArg(values["max-steps"], "max-steps") }
                : {}),
              ...(values["max-observations"] !== undefined
                ? {
                    maxObservations: parseIntArg(
                      values["max-observations"],
                      "max-observations",
                    ),
                  }
                : {}),
              ...(values["max-jobs"] !== undefined
                ? { maxJobs: parseIntArg(values["max-jobs"], "max-jobs") }
                : {}),
              ...(values["max-duration-ms"] !== undefined
                ? {
                    maxDurationMs: parseIntArg(
                      values["max-duration-ms"],
                      "max-duration-ms",
                    ),
                  }
                : {}),
            }
          }

          const idempotencyKey =
            values["idempotency-key"]?.trim() ||
            `cli-run-create-${randomUUID().replaceAll("-", "").slice(0, 16)}`
          const created = await projectClient.runs.create({
            runId: values["run-id"]?.trim() || undefined,
            title,
            question: values.question?.trim() || undefined,
            inputRevisions,
            commentId:
              values.comment?.trim() || values["comment-id"]?.trim() || undefined,
            deliveryId:
              values.delivery?.trim() ||
              values["delivery-id"]?.trim() ||
              undefined,
            commentGrantId:
              values["comment-grant"]?.trim() ||
              values["grant-id"]?.trim() ||
              undefined,
            ...(budget ? { budget } : {}),
            idempotencyKey,
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "run.create",
                  replayed: created.replayed,
                  receipt: created.receipt,
                  data: {
                    schemaVersion: created.schemaVersion,
                    workspaceId: created.workspaceId,
                    projectId: created.projectId,
                    run: created.run,
                    initialEvent: created.initialEvent,
                    toolAuthorization: created.toolAuthorization,
                    reviewSummary: created.reviewSummary,
                  },
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Created run ${created.run.runId} status=${created.run.status} seq=${created.run.latestSeq} initiator=${created.run.initiatorActorId}\n`,
            )
          }
          return 0
        }

        if (sub === "record-step") {
          const runId = values.run?.trim() || positionals[2]?.trim()
          if (!runId) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--run <runId>" is required for "medical run record-step".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const stepOp = values.op?.trim()
          if (!stepOp) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--op <operationId>" is required for "medical run record-step".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const stepStatusRaw = values["step-status"]?.trim()
          let stepStatus: ResearchRunStepStatus | undefined
          if (stepStatusRaw) {
            const parsedStatus =
              ResearchRunStepStatusSchema.safeParse(stepStatusRaw)
            if (!parsedStatus.success) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: `Invalid --step-status "${sanitizePublicMessage(stepStatusRaw, "unknown")}".`,
                httpStatus: 400,
                retryable: false,
              })
            }
            stepStatus = parsedStatus.data
          }

          let paramsObj: Record<string, unknown> | undefined
          if (values.params?.trim()) {
            try {
              paramsObj = JSON.parse(values.params.trim()) as Record<
                string,
                unknown
              >
            } catch {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: 'Flag "--params" must be valid JSON.',
                httpStatus: 400,
                retryable: false,
              })
            }
          }

          let inputsArr: Array<{ id: string; revision: number }> | undefined
          if (values["inputs-json"]?.trim()) {
            try {
              inputsArr = JSON.parse(values["inputs-json"].trim()) as Array<{
                id: string
                revision: number
              }>
            } catch {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: 'Flag "--inputs-json" must be valid JSON.',
                httpStatus: 400,
                retryable: false,
              })
            }
          }

          let outputsArr: Array<{ id: string; revision: number }> | undefined
          if (values["outputs-json"]?.trim()) {
            try {
              outputsArr = JSON.parse(values["outputs-json"].trim()) as Array<{
                id: string
                revision: number
              }>
            } catch {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: 'Flag "--outputs-json" must be valid JSON.',
                httpStatus: 400,
                retryable: false,
              })
            }
          }

          let observationRef: ResearchRunObservationRef | undefined
          if (values["obs-ref-json"]?.trim()) {
            try {
              observationRef = ResearchRunObservationRefSchema.parse(
                JSON.parse(values["obs-ref-json"].trim()),
              )
            } catch {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flag "--obs-ref-json" must be a valid ResearchRunObservationRef JSON object.',
                httpStatus: 400,
                retryable: false,
              })
            }
          }

          const eventKindRaw = values["event-kind"]?.trim()
          const durationMs =
            values["duration-ms"] !== undefined
              ? parseIntArg(values["duration-ms"], "duration-ms")
              : undefined

          const idempotencyKey =
            values["idempotency-key"]?.trim() ||
            `cli-run-step-${randomUUID().replaceAll("-", "").slice(0, 16)}`

          const recorded = await projectClient.runs.recordStep({
            runId,
            stepId: values["step-id"]?.trim() || undefined,
            parentStepId: values["parent-step"]?.trim() || undefined,
            ...(eventKindRaw
              ? {
                  eventKind: eventKindRaw as
                    | "step.recorded"
                    | "observation.recorded"
                    | "job.linked"
                    | "job.updated"
                    | "review.linked"
                    | "review.verdict_linked",
                }
              : {}),
            operationId: stepOp,
            ...(stepStatus ? { stepStatus } : {}),
            ...(paramsObj ? { params: paramsObj } : {}),
            ...(inputsArr ? { inputs: inputsArr } : {}),
            ...(outputsArr ? { outputs: outputsArr } : {}),
            receiptOperationId: values["receipt-op"]?.trim() || undefined,
            jobId: values.job?.trim() || undefined,
            reviewId:
              values.review?.trim() ||
              values["linked-review"]?.trim() ||
              undefined,
            ...(observationRef ? { observationRef } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            errorCode: values["error-code"]?.trim() || undefined,
            errorMessage: values["error-message"]?.trim() || undefined,
            idempotencyKey,
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "run.recordStep",
                  replayed: recorded.replayed,
                  receipt: recorded.receipt,
                  data: {
                    schemaVersion: recorded.schemaVersion,
                    workspaceId: recorded.workspaceId,
                    projectId: recorded.projectId,
                    run: recorded.run,
                    event: recorded.event,
                  },
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Recorded step #${recorded.event.seq} (${recorded.event.stepId}) op=${recorded.event.operationId} status=${recorded.event.stepStatus}\n`,
            )
          }
          return 0
        }

        if (sub === "complete") {
          const runId = values.run?.trim() || positionals[2]?.trim()
          if (!runId) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--run <runId>" is required for "medical run complete".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const terminalReason = values.reason?.trim()
          if (!terminalReason) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--reason <text>" is required for "medical run complete".',
              httpStatus: 400,
              retryable: false,
            })
          }
          let status: ResearchRunCompleteStatus | undefined
          if (values.status?.trim()) {
            const parsedStatus = ResearchRunCompleteStatusSchema.safeParse(
              values.status.trim(),
            )
            if (!parsedStatus.success) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: `Invalid --status "${sanitizePublicMessage(values.status.trim(), "unknown")}" for run complete.`,
                httpStatus: 400,
                retryable: false,
              })
            }
            status = parsedStatus.data
          }
          const idempotencyKey =
            values["idempotency-key"]?.trim() ||
            `cli-run-complete-${randomUUID().replaceAll("-", "").slice(0, 16)}`
          const completed = await projectClient.runs.complete({
            runId,
            ...(status ? { status } : {}),
            terminalReason,
            idempotencyKey,
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "run.complete",
                  replayed: completed.replayed,
                  receipt: completed.receipt,
                  data: {
                    schemaVersion: completed.schemaVersion,
                    workspaceId: completed.workspaceId,
                    projectId: completed.projectId,
                    run: completed.run,
                    terminalEvent: completed.terminalEvent,
                    toolAuthorization: completed.toolAuthorization,
                    reviewSummary: completed.reviewSummary,
                    linkedJobs: completed.linkedJobs,
                    preservedOutputs: completed.preservedOutputs,
                  },
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Completed run ${completed.run.runId} status=${completed.run.status} seq=${completed.run.latestSeq} pendingReviews=${completed.reviewSummary.pendingReviewIds.length}\n`,
            )
          }
          return 0
        }

        if (sub === "cancel") {
          const runId = values.run?.trim() || positionals[2]?.trim()
          if (!runId) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--run <runId>" is required for "medical run cancel".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const reason = values.reason?.trim()
          if (!reason) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--reason <text>" is required for "medical run cancel".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const idempotencyKey =
            values["idempotency-key"]?.trim() ||
            `cli-run-cancel-${randomUUID().replaceAll("-", "").slice(0, 16)}`
          const cancelled = await projectClient.runs.cancel({
            runId,
            reason,
            idempotencyKey,
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "run.cancel",
                  replayed: cancelled.replayed,
                  receipt: cancelled.receipt,
                  data: {
                    schemaVersion: cancelled.schemaVersion,
                    workspaceId: cancelled.workspaceId,
                    projectId: cancelled.projectId,
                    run: cancelled.run,
                    cancelEvent: cancelled.cancelEvent,
                    cancelledJobIds: cancelled.cancelledJobIds,
                    alreadyCancelled: cancelled.alreadyCancelled,
                    toolAuthorization: cancelled.toolAuthorization,
                    reviewSummary: cancelled.reviewSummary,
                    linkedJobs: cancelled.linkedJobs,
                    preservedOutputs: cancelled.preservedOutputs,
                  },
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Cancelled run ${cancelled.run.runId} status=${cancelled.run.status} seq=${cancelled.run.latestSeq} cancelledJobs=${cancelled.cancelledJobIds.length}\n`,
            )
          }
          return 0
        }

        if (sub === "inspect") {
          const runId = values.run?.trim() || positionals[2]?.trim()
          if (!runId) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--run <runId>" is required for "medical run inspect".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const afterSeq =
            values["after-seq"] !== undefined
              ? parseIntArg(values["after-seq"], "after-seq")
              : undefined
          const limit =
            values.limit !== undefined
              ? parseIntArg(values.limit, "limit")
              : undefined
          const snapshot = await projectClient.runs.inspect(runId, {
            includeEvents: !values["no-events"],
            ...(afterSeq !== undefined ? { afterSeq } : {}),
            ...(limit !== undefined ? { limit } : {}),
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                { ok: true, operationId: "run.inspect", data: snapshot },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Run: ${snapshot.run.runId} "${snapshot.run.title}" status=${snapshot.run.status} seq=${snapshot.latestSeq}\n` +
                `Initiator: ${snapshot.run.initiatorActorId} (${snapshot.run.initiatorActorType})\n` +
                `Reviews: linked=${snapshot.reviewSummary.linkedReviewIds.length} pending=${snapshot.reviewSummary.pendingReviewIds.length} approved=${snapshot.reviewSummary.approvedReviewIds.length}\n` +
                `Jobs: ${snapshot.linkedJobs.length} | Preserved succeeded steps: ${snapshot.preservedOutputs.succeededStepCount}\n`,
            )
          }
          return 0
        }

        if (sub === "list") {
          let status: ResearchRunStatus | undefined
          if (values.status?.trim()) {
            const parsedStatus = ResearchRunStatusSchema.safeParse(
              values.status.trim(),
            )
            if (!parsedStatus.success) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: `Invalid --status "${sanitizePublicMessage(values.status.trim(), "unknown")}" for run list.`,
                httpStatus: 400,
                retryable: false,
              })
            }
            status = parsedStatus.data
          }
          const limit =
            values.limit !== undefined
              ? parseIntArg(values.limit, "limit")
              : undefined
          const listed = await projectClient.runs.list({
            ...(status ? { status } : {}),
            commentId:
              values.comment?.trim() || values["comment-id"]?.trim() || undefined,
            deliveryId:
              values.delivery?.trim() ||
              values["delivery-id"]?.trim() ||
              undefined,
            initiatorActorId: values.initiator?.trim() || undefined,
            ...(limit !== undefined ? { limit } : {}),
            cursor: values.cursor?.trim() || undefined,
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                { ok: true, operationId: "run.list", data: listed },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(`Runs (${listed.totalCount}):\n`)
            for (const item of listed.items) {
              io.stdout(
                `  ${item.runId} [${item.status}] seq=${item.latestSeq} "${item.title}"\n`,
              )
            }
          }
          return 0
        }

        if (sub === "events") {
          const runId = values.run?.trim() || positionals[2]?.trim()
          if (!runId) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--run <runId>" is required for "medical run events".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const afterSeq =
            values["after-seq"] !== undefined
              ? parseIntArg(values["after-seq"], "after-seq")
              : undefined
          const lastEventId =
            values["last-event-id"] !== undefined
              ? parseIntArg(values["last-event-id"], "last-event-id")
              : undefined
          const maxEvents =
            values["max-events"] !== undefined
              ? parseIntArg(values["max-events"], "max-events")
              : undefined
          const retentionLimit =
            values["retention-limit"] !== undefined
              ? parseIntArg(values["retention-limit"], "retention-limit")
              : undefined
          const limit =
            values.limit !== undefined
              ? parseIntArg(values.limit, "limit")
              : undefined

          if (values["rest-list"]) {
            const listed = await projectClient.runs.listEvents(runId, {
              ...(afterSeq !== undefined ? { afterSeq } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(retentionLimit !== undefined ? { retentionLimit } : {}),
            })
            if (jsonMode) {
              io.stdout(
                `${JSON.stringify(
                  { ok: true, operationId: "run.listEvents", data: listed },
                  null,
                  2,
                )}\n`,
              )
            } else {
              io.stdout(
                `Run ${listed.runId} events (latestSeq=${listed.latestSeq}, resyncRequired=${listed.resyncRequired}):\n`,
              )
              for (const evt of listed.events) {
                io.stdout(
                  `  #${evt.seq} ${evt.eventKind} step=${evt.stepId} op=${evt.operationId} status=${evt.stepStatus}\n`,
                )
              }
            }
            return 0
          }

          const follow = !values["no-follow"]
          const collectedEvents = []
          const collectedResyncs = []
          let latestId: number | null = null

          io.stderr(`[medical] subscribing to run SSE events for run=${runId}\n`)
          for await (const item of projectClient.runs.subscribeEvents(runId, {
            afterSeq,
            lastEventId,
            maxEvents,
            retentionLimit,
            follow,
          })) {
            latestId = item.id
            if (item.kind === "resync_required") {
              collectedResyncs.push(item.snapshot)
              if (jsonMode && maxEvents === undefined && follow) {
                io.stdout(
                  `${JSON.stringify({ kind: "resync_required", id: item.id, snapshot: item.snapshot })}\n`,
                )
              } else if (!jsonMode) {
                io.stdout(
                  `[resync_required] run=${item.snapshot.runId} reason=${item.snapshot.reason} latestSeq=${item.snapshot.latestSeq}\n`,
                )
              }
            } else {
              collectedEvents.push(item.event)
              if (jsonMode && maxEvents === undefined && follow) {
                io.stdout(
                  `${JSON.stringify({ kind: "event", id: item.id, event: item.event })}\n`,
                )
              } else if (!jsonMode) {
                io.stdout(
                  `#${item.event.seq} ${item.event.event.eventKind} step=${item.event.event.stepId} op=${item.event.event.operationId}\n`,
                )
              }
            }
          }

          if (jsonMode && (maxEvents !== undefined || !follow)) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "runs.events.stream",
                  workspaceId: wsId,
                  projectId: projId,
                  runId,
                  lastEventId: latestId,
                  events: collectedEvents,
                  resyncs: collectedResyncs,
                },
                null,
                2,
              )}\n`,
            )
          }
          return 0
        }

        if (sub === "archive") {
          const runId = values.run?.trim() || positionals[2]?.trim()
          if (!runId) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--run <runId>" is required for "medical run archive".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const toSequence =
            values["to-seq"] !== undefined
              ? parseIntArg(values["to-seq"], "to-seq")
              : undefined
          const idempotencyKey =
            values["idempotency-key"]?.trim() ||
            `cli-run-archive-${randomUUID().replaceAll("-", "").slice(0, 16)}`
          const archived = await projectClient.runs.archive({
            runId,
            manifestArtifactId: values["manifest-id"]?.trim() || undefined,
            ...(toSequence !== undefined ? { toSequence } : {}),
            reason: values.reason?.trim() || undefined,
            environmentVersion: values["env-version"]?.trim() || undefined,
            idempotencyKey,
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "run.archive",
                  replayed: archived.replayed,
                  receipt: archived.receipt,
                  data: {
                    schemaVersion: archived.schemaVersion,
                    workspaceId: archived.workspaceId,
                    projectId: archived.projectId,
                    runId: archived.runId,
                    manifestRef: archived.manifestRef,
                    manifestSha256: archived.manifestSha256,
                    manifest: archived.manifest,
                    pinnedAssetCount: archived.pinnedAssetCount,
                    retentionPinIds: archived.retentionPinIds,
                  },
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Archived run ${archived.runId} -> ${archived.manifestRef.id}@${archived.manifestRef.revision} ` +
                `range=${archived.manifest.sequenceRange.fromSequence}..${archived.manifest.sequenceRange.toSequence} ` +
                `pinnedAssets=${archived.pinnedAssetCount} sha256=${archived.manifestSha256.slice(0, 12)}\n`,
            )
          }
          return 0
        }

        if (sub === "replay") {
          const runId = values.run?.trim() || positionals[2]?.trim() || undefined
          const manifest = values.manifest?.trim()
            ? parsePinnedArtifactRef(values.manifest.trim())
            : undefined
          if (!runId && !manifest) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--run <runId>" or "--manifest <id@rev>" is required for "medical run replay".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const manifestRevision =
            values["manifest-rev"] !== undefined
              ? parseIntArg(values["manifest-rev"], "manifest-rev")
              : undefined
          const toSequence =
            values["to-seq"] !== undefined
              ? parseIntArg(values["to-seq"], "to-seq")
              : undefined

          const replayed = await projectClient.runs.replay({
            ...(runId ? { runId } : {}),
            ...(manifest ? { manifest } : {}),
            ...(manifestRevision !== undefined ? { manifestRevision } : {}),
            ...(toSequence !== undefined ? { toSequence } : {}),
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                { ok: true, operationId: "run.replay", data: replayed },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Replay (read-only): run=${replayed.runId} manifest=${replayed.manifestRef.id}@${replayed.manifestRef.revision} ` +
                `status=${replayed.replayStatus} range=${replayed.sequenceRange.fromSequence}..${replayed.sequenceRange.toSequence} ` +
                `evidence=${replayed.evidence.length} missing=${replayed.missingEvidenceCount} revoked=${replayed.revokedEvidenceCount} corrupt=${replayed.corruptEvidenceCount}\n`,
            )
          }
          return 0
        }

        if (sub === "recompute") {
          const runId = values.run?.trim() || positionals[2]?.trim() || undefined
          const manifest = values.manifest?.trim()
            ? parsePinnedArtifactRef(values.manifest.trim())
            : undefined
          if (!runId && !manifest) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--run <runId>" or "--manifest <id@rev>" is required for "medical run recompute".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const manifestRevision =
            values["manifest-rev"] !== undefined
              ? parseIntArg(values["manifest-rev"], "manifest-rev")
              : undefined
          let numericTolerance: number | undefined
          if (values.tolerance !== undefined) {
            const parsedTol = Number(values.tolerance)
            if (!Number.isFinite(parsedTol) || parsedTol < 0) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: 'Flag "--tolerance" must be a non-negative finite number.',
                httpStatus: 400,
                retryable: false,
              })
            }
            numericTolerance = parsedTol
          }
          const stepIds =
            values.step && values.step.length > 0
              ? values.step.map((s) => s.trim()).filter((s) => s.length > 0)
              : undefined
          const idempotencyKey =
            values["idempotency-key"]?.trim() ||
            `cli-run-recompute-${randomUUID().replaceAll("-", "").slice(0, 16)}`

          const recomputed = await projectClient.runs.recompute({
            ...(runId ? { runId } : {}),
            ...(manifest ? { manifest } : {}),
            ...(manifestRevision !== undefined ? { manifestRevision } : {}),
            newRunId: values["new-run-id"]?.trim() || undefined,
            title: values.title?.trim() || undefined,
            reason: values.reason?.trim() || undefined,
            ...(stepIds ? { stepIds } : {}),
            ...(numericTolerance !== undefined ? { numericTolerance } : {}),
            environmentVersion: values["env-version"]?.trim() || undefined,
            idempotencyKey,
          })

          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "run.recompute",
                  replayed: recomputed.replayed,
                  receipt: recomputed.receipt,
                  data: {
                    schemaVersion: recomputed.schemaVersion,
                    workspaceId: recomputed.workspaceId,
                    projectId: recomputed.projectId,
                    sourceRunId: recomputed.sourceRunId,
                    sourceManifestRef: recomputed.sourceManifestRef,
                    sourceManifestSha256: recomputed.sourceManifestSha256,
                    newRunId: recomputed.newRunId,
                    newRun: recomputed.newRun,
                    actorId: recomputed.actorId,
                    engineVersion: recomputed.engineVersion,
                    algorithmVersion: recomputed.algorithmVersion,
                    environmentVersion: recomputed.environmentVersion,
                    numericTolerance: recomputed.numericTolerance,
                    overallComparisonStatus: recomputed.overallComparisonStatus,
                    stepComparisons: recomputed.stepComparisons,
                    recomputedOutputArtifacts:
                      recomputed.recomputedOutputArtifacts,
                    originalRunPreserved: recomputed.originalRunPreserved,
                    approvedHeadMutated: recomputed.approvedHeadMutated,
                  },
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Recomputed source=${recomputed.sourceRunId} (${recomputed.sourceManifestRef.id}@${recomputed.sourceManifestRef.revision}) ` +
                `-> newRunId=${recomputed.newRunId} comparison=${recomputed.overallComparisonStatus} ` +
                `outputs=${recomputed.recomputedOutputArtifacts.length} approvedHeadMutated=${recomputed.approvedHeadMutated}\n`,
            )
          }
          return 0
        }
      }

      const opId = positionals[1]
      if (!opId) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: "Missing operationId for 'medical run <operationId>'.",
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const inputPayload = parseJsonInputArg(values.input)
      const expectedLatestRevision =
        values["expected-latest-revision"] !== undefined
          ? parseIntArg(
              values["expected-latest-revision"],
              "expected-latest-revision",
            )
          : undefined

      const result = await client.executeOperation(opId, inputPayload, {
        workspaceId: wsId,
        projectId,
        idempotencyKey: values["idempotency-key"],
        expectedLatestRevision,
      })

      if (isAsyncOperationResponse(result) && values.wait) {
        io.stderr(
          `[medical] waiting for job ${result.jobId} (${result.operationId})...\n`,
        )
        const finalJob = await client.waitForJob(result.jobId, {
          workspaceId: wsId,
          onProgress: (job) => {
            if (job.progress) {
              io.stderr(
                `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
              )
            }
          },
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: finalJob.status === "succeeded",
                operationId: finalJob.operationId,
                jobId: finalJob.jobId,
                replayed: result.replayed ?? false,
                data: finalJob,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(formatJobSummary(finalJob))
        }

        if (finalJob.status === "succeeded") {
          return 0
        }
        const errCode =
          finalJob.error?.code ??
          (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
        return exitCodeForErrorCode(errCode)
      }

      if (jsonMode) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`)
      } else if (isAsyncOperationResponse(result)) {
        io.stdout(
          `Accepted job ${result.jobId} (${result.operationId}@${result.operationVersion}) status=${result.status}${result.replayed ? " [replayed]" : ""}\n`,
        )
      } else {
        io.stdout(
          `Completed ${result.operationId}@${result.operationVersion}${result.replayed ? " [replayed]" : ""}\n`,
        )
      }
      return 0
    }

    if (cmd === "jobs") {
      const sub = positionals[1]
      const jobId = positionals[2]
      if (!jobId) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Missing jobId for 'medical jobs ${sub ?? "<subcommand>"} <jobId>'.`,
          httpStatus: 400,
          retryable: false,
        })
      }

      if (sub === "status") {
        const job = await client.getJob(jobId, { workspaceId })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "jobs.get", data: job }, null, 2)}\n`,
          )
        } else {
          io.stdout(formatJobSummary(job))
        }
        return 0
      }

      if (sub === "cancel") {
        const job = await client.cancelJob(jobId, { workspaceId })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "jobs.cancel", data: job }, null, 2)}\n`,
          )
        } else {
          io.stdout(formatJobSummary(job))
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown jobs subcommand "${sub ?? ""}". Expected "status" or "cancel".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "events") {
      const sub = positionals[1]
      if (sub !== "tail") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown events subcommand "${sub ?? ""}". Expected "tail".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)

      const afterSeq =
        values["after-seq"] !== undefined
          ? parseIntArg(values["after-seq"], "after-seq")
          : undefined
      const lastEventId =
        values["last-event-id"] !== undefined
          ? parseIntArg(values["last-event-id"], "last-event-id")
          : undefined
      const maxEvents =
        values["max-events"] !== undefined
          ? parseIntArg(values["max-events"], "max-events")
          : undefined
      const follow = !values["no-follow"]

      const collectedEvents = []
      const collectedResyncs = []
      let latestId: number | null = null

      io.stderr(`[medical] subscribing to SSE events for workspace=${wsId}\n`)
      for await (const item of client.subscribeEvents({
        workspaceId: wsId,
        projectId,
        afterSeq,
        lastEventId,
        maxEvents,
        follow,
      })) {
        latestId = item.id
        if (item.kind === "resync") {
          collectedResyncs.push(item.snapshot)
          if (jsonMode && maxEvents === undefined && follow) {
            io.stdout(`${JSON.stringify({ kind: "resync", id: item.id, snapshot: item.snapshot })}\n`)
          } else if (!jsonMode) {
            io.stdout(
              `[resync] reason=${item.snapshot.reason} latestSeq=${item.snapshot.latestSeq} activeJobs=${item.snapshot.activeJobs.length}\n`,
            )
          }
        } else {
          collectedEvents.push(item.event)
          if (jsonMode && maxEvents === undefined && follow) {
            io.stdout(`${JSON.stringify({ kind: "event", id: item.id, event: item.event })}\n`)
          } else if (!jsonMode) {
            io.stdout(
              `#${item.event.sequence} ${item.event.eventType} op=${item.event.operationId ?? "-"}\n`,
            )
          }
        }
      }

      if (jsonMode && (maxEvents !== undefined || !follow)) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              operationId: "events.tail",
              workspaceId,
              lastEventId: latestId,
              events: collectedEvents,
              resyncs: collectedResyncs,
            },
            null,
            2,
          )}\n`,
        )
      }
      return 0
    }

    if (cmd === "draft") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      if (sub === "create") {
        const fromRaw = values.from?.trim()
        if (!fromRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--from <segId>@<rev>" is required for "medical draft create".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const base = parsePinnedArtifactRef(fromRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-create-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const adoptedSegmentIds = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s.length > 0)
          : undefined
        const created = await projectClient.drafts.create({
          base,
          draftId: values["draft-id"]?.trim() || undefined,
          adoptedFromReviewId: values["adopted-from-review"]?.trim() || undefined,
          adoptedSegmentIds,
          adoptionNote: values.note?.trim() || undefined,
          commentGrantId: values["comment-grant"]?.trim() || undefined,
          idempotencyKey,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "draft.create",
                replayed: created.replayed,
                data: {
                  schemaVersion: created.schemaVersion,
                  workspaceId: created.workspaceId,
                  projectId: created.projectId,
                  draft: created.draft,
                  base: created.base,
                  baseApproved: created.baseApproved,
                  head: created.head,
                  authorId: created.authorId,
                },
                receipt: created.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Draft: ${created.draft.draftId} base=${created.base.id}@${created.base.revision} head=${created.head.id}@${created.head.revision} approved=${created.baseApproved ? `${created.baseApproved.id}@${created.baseApproved.revision}` : "null"} author=${created.authorId}${created.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "inspect") {
        const draftId = values.draft?.trim() || positionals[2]?.trim()
        if (!draftId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--draft <draftId>" is required for "medical draft inspect".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const inspected = await projectClient.drafts.inspect(draftId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "draft.inspect", data: inspected },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Draft: ${inspected.draft.draftId} status=${inspected.draft.status} author=${inspected.draft.authorId}\n` +
              `Base: ${inspected.draft.base.id}@${inspected.draft.base.revision} | Head: ${inspected.draft.head.id}@${inspected.draft.head.revision} | ApprovedHead: ${inspected.approvedHead ? `${inspected.approvedHead.id}@${inspected.approvedHead.revision}` : "null"}\n` +
              `Edits: ${inspected.totals.editCount} (+${inspected.totals.addedVoxels} / -${inspected.totals.removedVoxels}, net ${inspected.totals.netDeltaVoxels}) | Receipts: ${inspected.receipts.length}\n`,
          )
        }
        return 0
      }

      if (sub === "list") {
        let status: DraftStatus | undefined
        if (values.status !== undefined) {
          const parsedStatus = DraftStatusSchema.safeParse(values.status.trim())
          if (!parsedStatus.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--status" must be "open", "submitted", or "closed".',
              httpStatus: 400,
              retryable: false,
            })
          }
          status = parsedStatus.data
        }
        const listed = await projectClient.drafts.list({
          artifactId: values.artifact?.trim() || undefined,
          status,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "draft.list", data: listed },
              null,
              2,
            )}\n`,
          )
        } else if (listed.items.length === 0) {
          io.stdout(`No drafts found in project ${listed.projectId}.\n`)
        } else {
          for (const d of listed.items) {
            io.stdout(
              `${d.draftId}\t${d.status}\tbase=${d.base.id}@${d.base.revision}\thead=${d.head.id}@${d.head.revision}\tauthor=${d.authorId}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "stroke") {
        const draftId = values.draft?.trim()
        const expectedHeadRaw = values["expected-head"]?.trim()
        const segmentRaw = values.segment?.[0]?.trim()
        const opRaw = values.op?.trim()
        const planeRaw = values.plane?.trim()
        const sliceRaw = values.slice?.trim()
        const pointsRaw = values.points?.trim()
        const radiusRaw = values["radius-mm"]?.trim()

        if (
          !draftId ||
          !expectedHeadRaw ||
          !segmentRaw ||
          !opRaw ||
          !planeRaw ||
          sliceRaw === undefined ||
          !pointsRaw ||
          !radiusRaw
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft", "--expected-head", "--segment", "--op", "--plane", "--slice", "--points", and "--radius-mm" are required for "medical draft stroke".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const expectedHead = parsePinnedArtifactRef(expectedHeadRaw)
        const parsedOp = StrokeOperationSchema.safeParse(opRaw)
        if (!parsedOp.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--op" must be "paint" or "erase".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const parsedPlane = AnnotationPlaneSchema.safeParse(planeRaw)
        if (!parsedPlane.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--plane" must be "axial", "coronal", or "sagittal".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const sliceIndex = parseIntArg(sliceRaw, "slice")
        const radiusMm = Number(radiusRaw)
        if (!Number.isFinite(radiusMm) || radiusMm <= 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--radius-mm" must be a positive finite number in millimeters.',
            httpStatus: 400,
            retryable: false,
          })
        }

        const pointsLPS: Vec3[] = pointsRaw
          .split(";")
          .map((item) => item.trim())
          .filter(Boolean)
          .map((triple) => {
            const parts = triple.split(",").map((s) => Number(s.trim()))
            if (parts.length !== 3 || !parts.every((n) => Number.isFinite(n))) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flag "--points" must be semicolon-separated "x,y,z" LPS mm coordinates.',
                httpStatus: 400,
                retryable: false,
              })
            }
            return [parts[0], parts[1], parts[2]] as Vec3
          })
        if (pointsLPS.length === 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--points" must include at least one "x,y,z" coordinate.',
            httpStatus: 400,
            retryable: false,
          })
        }

        let roiIjk: [number, number, number, number, number, number] | undefined
        if (values.roi?.trim()) {
          const roiParts = values.roi
            .trim()
            .split(",")
            .map((s) => Number(s.trim()))
          if (
            roiParts.length !== 6 ||
            !roiParts.every((n) => Number.isInteger(n) && n >= 0)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--roi" must be 6 non-negative integers "x0,x1,y0,y1,z0,z1".',
              httpStatus: 400,
              retryable: false,
            })
          }
          roiIjk = [
            roiParts[0],
            roiParts[1],
            roiParts[2],
            roiParts[3],
            roiParts[4],
            roiParts[5],
          ]
        }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-stroke-${randomUUID().replaceAll("-", "").slice(0, 16)}`

        const result = await projectClient.drafts.applyStroke({
          draftId,
          expectedHead,
          segmentId: segmentRaw,
          operation: parsedOp.data as StrokeOperation,
          plane: parsedPlane.data as AnnotationPlane,
          sliceIndex,
          pointsLPS,
          radiusMm,
          ...(roiIjk ? { roiIjk } : {}),
          ...(values["expected-frame-id"]?.trim()
            ? { expectedFrameId: values["expected-frame-id"].trim() }
            : {}),
          ...(values["comment-grant"]?.trim()
            ? { commentGrantId: values["comment-grant"].trim() }
            : {}),
          idempotencyKey,
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "annotation.applyStroke",
                replayed: result.replayed,
                data: {
                  schemaVersion: result.schemaVersion,
                  workspaceId: result.workspaceId,
                  projectId: result.projectId,
                  draftId: result.draftId,
                  commandId: result.commandId,
                  authorId: result.authorId,
                  changed: result.changed,
                  noChange: result.noChange,
                  previousHead: result.previousHead,
                  head: result.head,
                  approvedHead: result.approvedHead,
                  segmentId: result.segmentId,
                  addedVoxels: result.addedVoxels,
                  removedVoxels: result.removedVoxels,
                  netDeltaVoxels: result.netDeltaVoxels,
                  voxelCountBefore: result.voxelCountBefore,
                  voxelCountAfter: result.voxelCountAfter,
                  patch: result.patch,
                  contentDigestSha256: result.contentDigestSha256,
                  segmentationLogicalDigestSha256:
                    result.segmentationLogicalDigestSha256,
                  sources: result.sources,
                  recomputedSlices: result.recomputedSlices,
                  ...(result.verificationEvidence
                    ? { verificationEvidence: result.verificationEvidence }
                    : {}),
                },
                receipt: result.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Stroke ${result.commandId} draft=${result.draftId} seg=${result.segmentId} head=${result.head.id}@${result.head.revision} changed=${result.changed} (+${result.addedVoxels}/-${result.removedVoxels}) encoding=${result.patch.encoding}${result.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "undo") {
        const draftId = values.draft?.trim()
        const expectedHeadRaw = values["expected-head"]?.trim()
        if (!draftId || !expectedHeadRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft <draftId>" and "--expected-head <segId>@<rev>" are required for "medical draft undo".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const expectedHead = parsePinnedArtifactRef(expectedHeadRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-undo-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.drafts.undo({
          draftId,
          expectedHead,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "draft.undo",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Undo ${data.commandId} draft=${data.draftId} head=${data.head.id}@${data.head.revision} changed=${data.changed} reason=${data.reason}${data.revertedRevision ? ` reverted=${data.revertedRevision.id}@${data.revertedRevision.revision}` : ""}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "redo") {
        const draftId = values.draft?.trim()
        const expectedHeadRaw = values["expected-head"]?.trim()
        if (!draftId || !expectedHeadRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft <draftId>" and "--expected-head <segId>@<rev>" are required for "medical draft redo".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const expectedHead = parsePinnedArtifactRef(expectedHeadRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-redo-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.drafts.redo({
          draftId,
          expectedHead,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "draft.redo",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Redo ${data.commandId} draft=${data.draftId} head=${data.head.id}@${data.head.revision} reapplied=${data.reappliedRevision.id}@${data.reappliedRevision.revision}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "checkpoint") {
        const draftId = values.draft?.trim() || positionals[2]?.trim()
        if (!draftId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--draft <draftId>" is required for "medical draft checkpoint".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const targetRevision = values.target?.trim()
          ? parsePinnedArtifactRef(values.target.trim())
          : undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-ckpt-${randomUUID().replaceAll("-", "").slice(0, 16)}`

        if (values["no-wait"]) {
          const submitted = await projectClient.executeOperation(
            "checkpoint.compact",
            {
              draftId,
              ...(targetRevision ? { targetRevision } : {}),
            },
            { idempotencyKey },
          )
          if (jsonMode) {
            io.stdout(`${JSON.stringify(submitted, null, 2)}\n`)
          } else if (isAsyncOperationResponse(submitted)) {
            io.stdout(
              `Accepted checkpoint.compact job ${submitted.jobId} status=${submitted.status}${submitted.replayed ? " [replayed]" : ""}\n`,
            )
          }
          return 0
        }

        const compacted = await projectClient.drafts.compactCheckpoint({
          draftId,
          ...(targetRevision ? { targetRevision } : {}),
          idempotencyKey,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "checkpoint.compact",
                jobId: compacted.jobId,
                replayed: compacted.replayed,
                data: compacted.output,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Compacted draft=${compacted.output.draftId} anchor=${compacted.output.anchorRevision.id}@${compacted.output.anchorRevision.revision} -> compacted=${compacted.output.compactedRevision.id}@${compacted.output.compactedRevision.revision} patches=${compacted.output.totalPatchesReplayed} replayMs=${compacted.output.replayDurationMs} bytes=${compacted.output.newCheckpointBytes}\n`,
          )
        }
        return 0
      }

      if (sub === "contour") {
        const draftId = values.draft?.trim()
        const expectedHeadRaw = values["expected-head"]?.trim()
        const segmentRaw = values.segment?.[0]?.trim()
        const actionRaw = values.action?.trim()
        const planeRaw = values.plane?.trim()
        const sliceRaw = values.slice?.trim()
        const polygonRaw = values.polygon?.trim()
        const normalRaw = values.normal?.trim()

        if (
          !draftId ||
          !expectedHeadRaw ||
          !segmentRaw ||
          !actionRaw ||
          !planeRaw ||
          sliceRaw === undefined ||
          !polygonRaw ||
          !normalRaw
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft", "--expected-head", "--segment", "--action", "--plane", "--slice", "--polygon", and "--normal" are required for "medical draft contour".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const expectedHead = parsePinnedArtifactRef(expectedHeadRaw)
        const parsedAction = ContourActionSchema.safeParse(actionRaw)
        if (!parsedAction.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--action" must be "fill", "erase", "scissors-keep-inside", or "scissors-cut-inside".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const parsedPlane = AnnotationPlaneSchema.safeParse(planeRaw)
        if (!parsedPlane.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--plane" must be "axial", "coronal", or "sagittal".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const sliceIndex = parseIntArg(sliceRaw, "slice")

        const polygonLPS: Vec3[] = polygonRaw
          .split(";")
          .map((item) => item.trim())
          .filter(Boolean)
          .map((triple) => {
            const parts = triple.split(",").map((s) => Number(s.trim()))
            if (parts.length !== 3 || !parts.every((n) => Number.isFinite(n))) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flag "--polygon" must be semicolon-separated "x,y,z" LPS mm coordinates.',
                httpStatus: 400,
                retryable: false,
              })
            }
            return [parts[0], parts[1], parts[2]] as Vec3
          })

        const normalParts = normalRaw.split(",").map((s) => Number(s.trim()))
        if (
          normalParts.length !== 3 ||
          !normalParts.every((n) => Number.isFinite(n))
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--normal" must be 3 finite numbers "nx,ny,nz".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const normalLPS: Vec3 = [normalParts[0], normalParts[1], normalParts[2]]

        let roiIjk: [number, number, number, number, number, number] | undefined
        if (values.roi?.trim()) {
          const roiParts = values.roi
            .trim()
            .split(",")
            .map((s) => Number(s.trim()))
          if (
            roiParts.length !== 6 ||
            !roiParts.every((n) => Number.isInteger(n) && n >= 0)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--roi" must be 6 non-negative integers "x0,x1,y0,y1,z0,z1".',
              httpStatus: 400,
              retryable: false,
            })
          }
          roiIjk = [
            roiParts[0],
            roiParts[1],
            roiParts[2],
            roiParts[3],
            roiParts[4],
            roiParts[5],
          ]
        }

        const mutexIds = values.mutex
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        const partitionGroup = values["partition-group"]?.trim() || undefined
        let partitionPolicy: PartitionPolicy | undefined
        if ((mutexIds && mutexIds.length > 0) || partitionGroup) {
          partitionPolicy = {
            mode: "mutually-exclusive",
            ...(mutexIds && mutexIds.length > 0 ? { mutexSegmentIds: mutexIds } : {}),
            ...(partitionGroup ? { partitionGroup } : {}),
          }
        }

        const hiddenIds = values["hidden-segments"]
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean)

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-contour-${randomUUID().replaceAll("-", "").slice(0, 16)}`

        const result = await projectClient.drafts.applyContour({
          draftId,
          expectedHead,
          segmentId: segmentRaw,
          action: parsedAction.data as ContourAction,
          plane: parsedPlane.data as AnnotationPlane,
          sliceIndex,
          polygonLPS,
          normalLPS,
          ...(roiIjk ? { roiIjk } : {}),
          ...(partitionPolicy ? { partitionPolicy } : {}),
          ...(hiddenIds && hiddenIds.length > 0
            ? { displayState: { hiddenSegmentIds: hiddenIds } }
            : {}),
          ...(values["expected-frame-id"]?.trim()
            ? { expectedFrameId: values["expected-frame-id"].trim() }
            : {}),
          ...(values["comment-grant"]?.trim()
            ? { commentGrantId: values["comment-grant"].trim() }
            : {}),
          idempotencyKey,
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "annotation.applyContour",
                replayed: result.replayed,
                data: result,
                receipt: result.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Contour ${result.commandId} draft=${result.draftId} seg=${result.segmentId} action=${result.action} head=${result.head.id}@${result.head.revision} affected=[${result.affectedSegmentIds.join(",")}]${result.vectorAnnotationRef ? ` annotation=${result.vectorAnnotationRef.id}@${result.vectorAnnotationRef.revision}` : ""}${result.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "apply-patch") {
        const draftId = values.draft?.trim()
        const expectedHeadRaw = values["expected-head"]?.trim()
        if (!draftId || !expectedHeadRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft" and "--expected-head" are required for "medical draft apply-patch".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const expectedHead = parsePinnedArtifactRef(expectedHeadRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-patch-${randomUUID().replaceAll("-", "").slice(0, 16)}`

        let roiIjk: [number, number, number, number, number, number] | undefined
        if (values.roi?.trim()) {
          const roiParts = values.roi
            .trim()
            .split(",")
            .map((s) => Number(s.trim()))
          if (
            roiParts.length !== 6 ||
            !roiParts.every((n) => Number.isInteger(n) && n >= 0)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--roi" must be 6 non-negative integers "x0,x1,y0,y1,z0,z1".',
              httpStatus: 400,
              retryable: false,
            })
          }
          roiIjk = [
            roiParts[0],
            roiParts[1],
            roiParts[2],
            roiParts[3],
            roiParts[4],
            roiParts[5],
          ]
        }

        const mutexIds = values.mutex
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        const partitionGroup = values["partition-group"]?.trim() || undefined
        const partitionPolicy: PartitionPolicy | undefined =
          (mutexIds && mutexIds.length > 0) || partitionGroup
            ? {
                mode: "mutually-exclusive",
                ...(mutexIds && mutexIds.length > 0
                  ? { mutexSegmentIds: mutexIds }
                  : {}),
                ...(partitionGroup ? { partitionGroup } : {}),
              }
            : undefined

        let result
        if (values["inverse-of"]?.trim()) {
          const inverseOfPatchRevision = parseIntArg(
            values["inverse-of"].trim(),
            "inverse-of",
          )
          result = await projectClient.drafts.applyPatch({
            draftId,
            expectedHead,
            inverseOfPatchRevision,
            ...(roiIjk ? { roiIjk } : {}),
            ...(values["expected-frame-id"]?.trim()
              ? { expectedFrameId: values["expected-frame-id"].trim() }
              : {}),
            ...(values["comment-grant"]?.trim()
              ? { commentGrantId: values["comment-grant"].trim() }
              : {}),
            idempotencyKey,
          })
        } else {
          const segmentRaw = values.segment?.[0]?.trim()
          const bboxRaw = values.bbox?.trim()
          const beforeSha = values["before-sha256"]?.trim()
          const encRaw = values.encoding?.trim()
          const payloadB64 = values["payload-b64"]?.trim()
          const patchAssetId = values["patch-asset"]?.trim()
          if (
            !segmentRaw ||
            !bboxRaw ||
            !beforeSha ||
            !encRaw ||
            (!payloadB64 && !patchAssetId)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flags "--segment", "--bbox", "--before-sha256", "--encoding", and "--payload-b64" (or "--patch-asset"), or "--inverse-of <rev>", are required for "medical draft apply-patch".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const parsedEnc = PatchEncodingSchema.safeParse(encRaw)
          if (!parsedEnc.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--encoding" must be "rle-xor" or "bitmap-xor".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const bboxParts = bboxRaw.split(",").map((s) => Number(s.trim()))
          if (
            bboxParts.length !== 6 ||
            !bboxParts.every((n) => Number.isInteger(n) && n >= 0)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--bbox" must be 6 non-negative integers "x0,x1,y0,y1,z0,z1".',
              httpStatus: 400,
              retryable: false,
            })
          }
          result = await projectClient.drafts.applyPatch({
            draftId,
            expectedHead,
            segmentId: segmentRaw,
            bboxIjk: [
              bboxParts[0],
              bboxParts[1],
              bboxParts[2],
              bboxParts[3],
              bboxParts[4],
              bboxParts[5],
            ],
            expectedBeforeDigestSha256: beforeSha,
            patchEncoding: parsedEnc.data as PatchEncoding,
            ...(payloadB64 ? { payloadBase64: payloadB64 } : {}),
            ...(patchAssetId ? { patchAssetId } : {}),
            ...(roiIjk ? { roiIjk } : {}),
            ...(partitionPolicy ? { partitionPolicy } : {}),
            ...(values["expected-frame-id"]?.trim()
              ? { expectedFrameId: values["expected-frame-id"].trim() }
              : {}),
            ...(values["comment-grant"]?.trim()
              ? { commentGrantId: values["comment-grant"].trim() }
              : {}),
            idempotencyKey,
          })
        }

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "segmentation.applyPatch",
                replayed: result.replayed,
                data: result,
                receipt: result.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Patch ${result.commandId} draft=${result.draftId} head=${result.head.id}@${result.head.revision} affected=[${result.affectedSegmentIds.join(",")}]${result.inverseOfPatchRevision ? ` inverseOf=@${result.inverseOfPatchRevision}` : ""}${result.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "semantics") {
        const draftId = values.draft?.trim()
        const expectedHeadRaw = values["expected-head"]?.trim()
        const segmentRaw = values.segment?.[0]?.trim()
        if (!draftId || !expectedHeadRaw || !segmentRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft", "--expected-head", and "--segment" are required for "medical draft semantics".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const expectedHead = parsePinnedArtifactRef(expectedHeadRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-sem-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const hiddenIds = values["hidden-segments"]
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        const intensitySourceRef = values["intensity-source"]?.trim()
          ? parsePinnedArtifactRef(values["intensity-source"].trim())
          : undefined

        const result = await projectClient.drafts.updateSegmentSemantics({
          draftId,
          expectedHead,
          segmentId: segmentRaw,
          ...(values.label?.trim() ? { label: values.label.trim() } : {}),
          ...(values.description !== undefined
            ? { description: values.description }
            : {}),
          ...(values["partition-group"] !== undefined
            ? { partitionGroup: values["partition-group"].trim() || null }
            : {}),
          ...(intensitySourceRef ? { intensitySourceRef } : {}),
          ...(hiddenIds && hiddenIds.length > 0
            ? { displayState: { hiddenSegmentIds: hiddenIds } }
            : {}),
          idempotencyKey,
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "segmentation.updateSegmentSemantics",
                replayed: result.replayed,
                data: result,
                receipt: result.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Semantics ${result.commandId} draft=${result.draftId} seg=${result.segmentId} label="${result.segment.label}" head=${result.head.id}@${result.head.revision} gridPreserved=${result.gridPreserved}${result.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "submit-review") {
        const draftId = values.draft?.trim()
        const candidateRaw =
          values.candidate?.trim() || values["expected-head"]?.trim()
        if (!draftId || !candidateRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft <draftId>" and "--candidate <segId>@<rev>" are required for "medical draft submit-review".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const expectedCandidate = parsePinnedArtifactRef(candidateRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-submit-review-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.drafts.submitReview({
          draftId,
          expectedCandidate,
          validationId: values.validation?.trim() || undefined,
          expectedContentHash: values["content-hash"]?.trim() || undefined,
          reviewId: values["review-id"]?.trim() || undefined,
          note: values.note?.trim() || undefined,
          commentGrantId: values["comment-grant"]?.trim() || undefined,
          verificationId: values["verification-id"]?.trim() || undefined,
          ...(values["require-verification"]
            ? { requireVerificationEvidence: true }
            : {}),
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "draft.submitReview",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `ReviewRequest: ${data.reviewId} status=${data.review.status} draft=${data.draftId} (${data.draft.status}) candidate=${data.review.candidate.id}@${data.review.candidate.revision} baseline=${data.review.comparisonBaseline.id}@${data.review.comparisonBaseline.revision} baseApproved=${data.review.baseApproved ? `${data.review.baseApproved.id}@${data.review.baseApproved.revision}` : "null"} changedSegments=${data.review.summary.changedSegmentCount}/${data.review.summary.totalSegmentCount} (+${data.review.summary.totalAddedVoxels}/-${data.review.summary.totalRemovedVoxels}, emptyDiff=${data.review.summary.isEmptyDiff})${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown draft subcommand "${sub ?? ""}". Expected "create", "inspect", "list", "stroke", "undo", "redo", "checkpoint", "contour", "apply-patch", "semantics", or "submit-review".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "review") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      if (sub === "validate") {
        const candidateRaw =
          values.candidate?.trim() || positionals[2]?.trim()
        if (!candidateRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--candidate <segId>@<rev>" is required for "medical review validate".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const candidate = parsePinnedArtifactRef(candidateRaw)
        const result = await projectClient.reviews.validateCandidate({
          candidate,
          draftId: values.draft?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "review.validateCandidate",
                data: result,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Validation: ${result.validationId} candidate=${result.candidate.id}@${result.candidate.revision} passed=${result.passed} contentHash=${result.contentHash}\n`,
          )
          for (const chk of result.report.checks) {
            io.stdout(
              `  [${chk.passed ? "PASS" : "FAIL"}] ${chk.kind} (${chk.checkId}): ${chk.message}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "inspect") {
        const reviewId = values.review?.trim() || positionals[2]?.trim()
        if (!reviewId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--review <reviewId>" is required for "medical review inspect".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const includeSliceBreakdown = values["no-per-slice"] ? false : true
        const inspected = await projectClient.reviews.inspect(reviewId, {
          includeSliceBreakdown,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "review.inspect",
                data: inspected,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          const r = inspected.review
          io.stdout(
            `Review: ${r.reviewId} status=${r.status} draft=${r.draftId} submittedBy=${r.submittedBy}\n` +
              `Candidate: ${r.candidate.id}@${r.candidate.revision} | Base: ${r.base.id}@${r.base.revision} | BaseApproved: ${r.baseApproved ? `${r.baseApproved.id}@${r.baseApproved.revision}` : "null"} | Baseline: ${r.comparisonBaseline.id}@${r.comparisonBaseline.revision} | StaleBaseline: ${inspected.isBaselineStale}\n` +
              `ContentHash: ${r.contentHash} | ValidationId: ${r.validationId} (passed=${r.validationReport.passed})\n` +
              `Summary: changedSegments=${r.summary.changedSegmentCount}/${r.summary.totalSegmentCount} +${r.summary.totalAddedVoxels}/-${r.summary.totalRemovedVoxels} netDeltaMl=${r.summary.netVolumeDeltaMl} isEmptyDiff=${r.summary.isEmptyDiff}\n`,
          )
          for (const seg of r.perSegmentDiffs) {
            io.stdout(
              `  ${seg.segmentId} (${seg.label}): unchanged=${seg.unchanged} +${seg.addedVoxels}/-${seg.removedVoxels} volDeltaMl=${seg.volumeDeltaMl} changedSlices=[${seg.changedSlices.join(",")}]\n`,
            )
            if (includeSliceBreakdown && seg.perSliceDiffs && seg.perSliceDiffs.length > 0) {
              for (const sl of seg.perSliceDiffs) {
                io.stdout(
                  `    z=${sl.zIndex}: +${sl.addedVoxels}/-${sl.removedVoxels} (${sl.voxelCountBefore}->${sl.voxelCountAfter})\n`,
                )
              }
            }
          }
        }
        return 0
      }

      if (sub === "list") {
        let status: ReviewStatus | undefined
        if (values.status !== undefined) {
          const parsedStatus = ReviewStatusSchema.safeParse(values.status.trim())
          if (!parsedStatus.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--status" must be "pending", "approved", or "rejected".',
              httpStatus: 400,
              retryable: false,
            })
          }
          status = parsedStatus.data
        }
        const listed = await projectClient.reviews.list({
          status,
          artifactId: values.artifact?.trim() || undefined,
          draftId: values.draft?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "review.list",
                data: listed,
              },
              null,
              2,
            )}\n`,
          )
        } else if (listed.items.length === 0) {
          io.stdout(`No review requests found in project ${listed.projectId}.\n`)
        } else {
          for (const r of listed.items) {
            io.stdout(
              `${r.reviewId}\t${r.status}\tdraft=${r.draftId}\tcandidate=${r.candidate.id}@${r.candidate.revision}\tchanged=${r.summary.changedSegmentCount}/${r.summary.totalSegmentCount}\temptyDiff=${r.summary.isEmptyDiff}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "approve") {
        const reviewId = values.review?.trim() || positionals[2]?.trim()
        const candidateRaw = values.candidate?.trim()
        const baseApprovedRaw = values["base-approved"]?.trim()
        const contentHash = values["content-hash"]?.trim()
        const validationId = values.validation?.trim()
        if (
          !reviewId ||
          !candidateRaw ||
          baseApprovedRaw === undefined ||
          !contentHash ||
          !validationId
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--review <reviewId>", "--candidate <segId>@<rev>", "--base-approved <segId>@<rev>|null", "--content-hash <sha256>", and "--validation <validationId>" are required for "medical review approve".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const expectedCandidate = parsePinnedArtifactRef(candidateRaw)
        const expectedBaseApproved =
          baseApprovedRaw.toLowerCase() === "null"
            ? null
            : parsePinnedArtifactRef(baseApprovedRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-review-approve-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const approved = await projectClient.reviews.approve({
          reviewId,
          expectedCandidate,
          expectedBaseApproved,
          expectedContentHash: contentHash,
          validationId,
          explicitSelfReview: Boolean(values["explicit-self-review"]),
          reason: values.reason?.trim() || undefined,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = approved
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "review.approve",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Approved: ${data.reviewId} approvedHead=${data.approvedHead.id}@${data.approvedHead.revision} (prev=${data.previousApprovedHead ? `${data.previousApprovedHead.id}@${data.previousApprovedHead.revision}` : "null"}) decidedBy=${data.decidedBy} selfReviewed=${data.selfReviewed} mode=${data.reviewMode} policyV=${data.policyVersion}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "reject") {
        const reviewId = values.review?.trim() || positionals[2]?.trim()
        const reason = values.reason?.trim()
        if (!reviewId || !reason) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--review <reviewId>" and "--reason <text>" are required for "medical review reject".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const expectedCandidate = values.candidate?.trim()
          ? parsePinnedArtifactRef(values.candidate.trim())
          : undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-review-reject-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const rejected = await projectClient.reviews.reject({
          reviewId,
          reason,
          expectedCandidate,
          expectedContentHash: values["content-hash"]?.trim() || undefined,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = rejected
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "review.reject",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Rejected: ${data.reviewId} decidedBy=${data.decidedBy} currentApprovedHead=${data.currentApprovedHead ? `${data.currentApprovedHead.id}@${data.currentApprovedHead.revision}` : "null"} reason=${data.reason}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "adopt-to-draft") {
        const reviewId = values.review?.trim() || positionals[2]?.trim()
        if (!reviewId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--review <reviewId>" is required for "medical review adopt-to-draft".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const base = values.from?.trim()
          ? parsePinnedArtifactRef(values.from.trim())
          : undefined
        const adoptedSegmentIds = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s.length > 0)
          : undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-review-adopt-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const adopted = await projectClient.reviews.adoptToDraft({
          reviewId,
          base,
          draftId: values["draft-id"]?.trim() || undefined,
          adoptedSegmentIds,
          note: values.note?.trim() || undefined,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = adopted
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "review.adoptToDraft",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Adopted Draft: ${data.draft.draftId} fromReview=${data.sourceReviewId} base=${data.base.id}@${data.base.revision} baseApproved=${data.baseApproved ? `${data.baseApproved.id}@${data.baseApproved.revision}` : "null"} author=${data.authorId}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "approved-head") {
        const artifactId = values.artifact?.trim() || positionals[2]?.trim()
        if (!artifactId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--artifact <segId>" is required for "medical review approved-head".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const headInfo = await projectClient.reviews.getApprovedHead(artifactId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "review.getApprovedHead",
                data: headInfo,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Artifact: ${headInfo.artifactId} status=${headInfo.status} approvedHead=${headInfo.approvedHead ? `${headInfo.approvedHead.id}@${headInfo.approvedHead.revision}` : "null"} latestRevision=${headInfo.latestRevision} mode=${headInfo.policy.mode} (v${headInfo.policy.policyVersion}) historyCount=${headInfo.approvalHistory.length}\n`,
          )
        }
        return 0
      }

      if (sub === "set-policy") {
        const modeRaw = values.mode?.trim() || positionals[2]?.trim()
        const parsedMode = ReviewModeSchema.safeParse(modeRaw)
        if (!parsedMode.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--mode <multi-reviewer|solo-research>" is required for "medical review set-policy".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-review-set-policy-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const updated = await projectClient.reviews.setPolicy({
          mode: parsedMode.data as ReviewMode,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = updated
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "review.setPolicy",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Policy: project=${data.projectId} mode=${data.policy.mode} version=${data.policy.policyVersion} allowSelfReview=${data.policy.allowSelfReviewWithExplicitFlag}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown review subcommand "${sub ?? ""}". Expected "validate", "inspect", "list", "approve", "reject", "adopt-to-draft", "approved-head", or "set-policy".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "history") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      const parseRevOrPinned = (
        raw: string,
        fallbackArtifactId: string | undefined,
        flagName: string,
      ): { id: string; revision: number } => {
        if (raw.includes("@")) {
          return parsePinnedArtifactRef(raw)
        }
        if (!fallbackArtifactId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: `Flag "--${flagName}" requires "--artifact <segId>" when given a bare revision number.`,
            httpStatus: 400,
            retryable: false,
          })
        }
        const rev = Number(raw)
        if (!Number.isInteger(rev) || rev < 1) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: `Flag "--${flagName}" must be a positive integer revision or "<artifactId>@<revision>".`,
            httpStatus: 400,
            retryable: false,
          })
        }
        return { id: fallbackArtifactId, revision: rev }
      }

      if (sub === "diff") {
        const artifactId = values.artifact?.trim() || undefined
        const fromRaw = values.from?.trim()
        const toRaw = values.to?.trim()
        if (!fromRaw || !toRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--from <revA>" and "--to <revB>" (with "--artifact <segId>") are required for "medical history diff".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const fromRef = parseRevOrPinned(fromRaw, artifactId, "from")
        const toRef = parseRevOrPinned(toRaw, artifactId ?? fromRef.id, "to")
        const segmentIds = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
        const diff = await projectClient.history.diff({
          from: fromRef,
          to: toRef,
          ...(segmentIds && segmentIds.length > 0 ? { segmentIds } : {}),
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "history.diff",
                data: diff,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Diff ${diff.from.id}@${diff.from.revision} -> ${diff.to.id}@${diff.to.revision} unchanged=${diff.unchanged} (+${diff.totals.addedVoxels}/-${diff.totals.removedVoxels}, net ${diff.totals.netDeltaVoxels} voxels, ${diff.totals.volumeDeltaMl} mL)\n`,
          )
        }
        return 0
      }

      if (sub === "restore") {
        const draftId = values.draft?.trim()
        const expectedHeadRaw = values["expected-head"]?.trim()
        const fromRaw = values.from?.trim()
        if (!draftId || !expectedHeadRaw || !fromRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft <draftId>", "--expected-head <segId>@<rev>", and "--from <revTarget>" are required for "medical history restore".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const expectedHead = parsePinnedArtifactRef(expectedHeadRaw)
        const restoreFrom = parseRevOrPinned(fromRaw, expectedHead.id, "from")
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-history-restore-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.history.restore({
          draftId,
          expectedHead,
          restoreFrom,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "history.restore",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Restore ${data.commandId} draft=${data.draftId} from=${data.restoredFrom.id}@${data.restoredFrom.revision} head=${data.head.id}@${data.head.revision} changed=${data.changed} reason=${data.reason}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown history subcommand "${sub ?? ""}". Expected "diff" or "restore".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "comment") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      const parseTripleVec3 = (raw: string, flagName: string): Vec3 => {
        const parts = raw.split(",").map((s) => Number(s.trim()))
        if (parts.length !== 3 || !parts.every((n) => Number.isFinite(n))) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: `Flag "--${flagName}" must be 3 finite numbers "x,y,z".`,
            httpStatus: 400,
            retryable: false,
          })
        }
        return [parts[0], parts[1], parts[2]]
      }

      if (sub === "create") {
        const volumeRaw = values.volume?.trim()
        const frameId = values["frame-id"]?.trim()
        const message = values.message?.trim()
        if (!volumeRaw || !frameId || !message) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--volume <id@rev>", "--frame-id <frameId>", and "--message <text>" are required for "medical comment create".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const volume = parsePinnedArtifactRef(volumeRaw)
        const target = values.target?.trim()
          ? parsePinnedArtifactRef(values.target.trim())
          : undefined
        const segList: string[] = []
        for (const s of values.segment ?? []) {
          if (s.trim()) segList.push(s.trim())
        }
        if (values.segments?.trim()) {
          for (const s of values.segments.split(",")) {
            if (s.trim()) segList.push(s.trim())
          }
        }
        const segmentIds = segList.length > 0 ? [...new Set(segList)] : undefined

        let observation: CommentObservationRef | undefined
        if (values["observation-json"]?.trim()) {
          try {
            observation = CommentObservationRefSchema.parse(
              JSON.parse(values["observation-json"].trim()),
            )
          } catch {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--observation-json" must be a valid CommentObservationRef JSON object.',
              httpStatus: 400,
              retryable: false,
            })
          }
        }

        let anchor: SpatialAnchorInput
        if (values["anchor-json"]?.trim()) {
          try {
            anchor = SpatialAnchorInputSchema.parse(
              JSON.parse(values["anchor-json"].trim()),
            )
          } catch {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--anchor-json" must be a valid SpatialAnchorInput JSON object.',
              httpStatus: 400,
              retryable: false,
            })
          }
        } else if (values["point-lps"] && values["point-lps"].length > 0) {
          anchor = {
            kind: "point",
            pointLPS: parseTripleVec3(values["point-lps"][0], "point-lps"),
          }
        } else if (values.polygon?.trim()) {
          const polygonLPS: Vec3[] = values.polygon
            .split(";")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((triple) => parseTripleVec3(triple, "polygon"))
          const normalLPS = values.normal?.trim()
            ? parseTripleVec3(values.normal.trim(), "normal")
            : undefined
          const planeOriginLPS = values["plane-origin-lps"]?.trim()
            ? parseTripleVec3(values["plane-origin-lps"].trim(), "plane-origin-lps")
            : undefined
          anchor = {
            kind: "sliceROI",
            polygonLPS,
            ...(normalLPS ? { normalLPS } : {}),
            ...(planeOriginLPS ? { planeOriginLPS } : {}),
          }
        } else {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Provide "--point-lps x,y,z", "--polygon x,y,z;... --normal nx,ny,nz", or "--anchor-json <json>" for "medical comment create".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-comment-create-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.comments.create({
          commentId: values["comment-id"]?.trim() || undefined,
          volume,
          target,
          segmentIds,
          frameId,
          anchor,
          observation,
          message,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.create",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Comment ${data.comment.commentId} intent=${data.comment.intent} anchor=${data.comment.anchor.kind} voxels=${data.comment.anchor.matchedVoxelCount} author=${data.comment.authorId}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "send") {
        const commentId = values.comment?.trim() || positionals[2]?.trim()
        const intentRaw = values.intent?.trim()
        if (!commentId || !intentRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--comment <commentId>" and "--intent <ask|edit>" are required for "medical comment send".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const parsedIntent = CommentDispatchIntentSchema.safeParse(intentRaw)
        if (!parsedIntent.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--intent" must be "ask" or "edit".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const allowedSegments = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined

        let roi: CommentEditRoiInput | undefined
        if (values["roi-json"]?.trim()) {
          try {
            roi = CommentEditRoiInputSchema.parse(
              JSON.parse(values["roi-json"].trim()),
            )
          } catch {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--roi-json" must be a valid CommentEditRoiInput JSON object.',
              httpStatus: 400,
              retryable: false,
            })
          }
        } else if (
          values.roi?.trim() ||
          values["use-anchor-roi"] ||
          values["roi-margin-mm"]?.trim()
        ) {
          let roiIjk: [number, number, number, number, number, number] | undefined
          if (values.roi?.trim()) {
            const parts = values.roi
              .trim()
              .split(",")
              .map((s) => Number(s.trim()))
            if (
              parts.length !== 6 ||
              !parts.every((n) => Number.isInteger(n) && n >= 0)
            ) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: 'Flag "--roi" must be 6 non-negative integers "x0,x1,y0,y1,z0,z1".',
                httpStatus: 400,
                retryable: false,
              })
            }
            roiIjk = [parts[0], parts[1], parts[2], parts[3], parts[4], parts[5]]
          }
          const marginMm = values["roi-margin-mm"]?.trim()
            ? Number(values["roi-margin-mm"].trim())
            : undefined
          roi = {
            ...(roiIjk ? { roiIjk } : {}),
            ...(values["use-anchor-roi"] ? { useAnchorRoi: true } : {}),
            ...(marginMm !== undefined ? { roiMarginMm: marginMm } : {}),
          }
        }

        const editBase = values["edit-base"]?.trim()
          ? parsePinnedArtifactRef(values["edit-base"].trim())
          : undefined
        let expectedApprovedHead: { id: string; revision: number } | null | undefined
        if (values["base-approved"] !== undefined) {
          const trimmed = values["base-approved"].trim()
          expectedApprovedHead =
            trimmed.toLowerCase() === "null"
              ? null
              : parsePinnedArtifactRef(trimmed)
        }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-comment-send-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.comments.send({
          commentId,
          intent: parsedIntent.data as CommentDispatchIntent,
          grantId: values["grant-id"]?.trim() || undefined,
          deliveryId: values["delivery-id"]?.trim() || undefined,
          targetSessionId: values.session?.trim() || undefined,
          allowedSegments,
          roi,
          editBase,
          expectedApprovedHead,
          note: values.note?.trim() || undefined,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.send",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `CommentGrant ${data.grant.grantId} comment=${data.comment.commentId} intent=${data.grant.intent} allowMaskWrite=${data.grant.allowMaskWrite} segments=[${data.grant.allowedSegments.join(",")}]${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "inspect") {
        const commentId = values.comment?.trim() || positionals[2]?.trim()
        if (!commentId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--comment <commentId>" is required for "medical comment inspect".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const inspected = await projectClient.comments.inspect(commentId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "comment.inspect", data: inspected },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Comment ${inspected.comment.commentId} intent=${inspected.comment.intent} status=${inspected.comment.status} stale=${inspected.baselineStatus.isTargetStale} grants=${inspected.grants.length} replies=${inspected.replies.length}\n`,
          )
        }
        return 0
      }

      if (sub === "list") {
        const intentFilter = values.intent?.trim()
          ? (CommentIntentSchema.parse(values.intent.trim()) as CommentIntent)
          : undefined
        const statusFilter = values.status?.trim()
          ? (CommentStatusSchema.parse(values.status.trim()) as CommentStatus)
          : undefined
        const listed = await projectClient.comments.list({
          volumeId: values.volume?.trim() || undefined,
          targetId: values.target?.trim() || undefined,
          segmentId: values.segment?.[0]?.trim() || undefined,
          intent: intentFilter,
          status: statusFilter,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "comment.list", data: listed },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(`Comments (${listed.totalCount}):\n`)
          for (const item of listed.items) {
            io.stdout(
              `  ${item.comment.commentId} intent=${item.comment.intent} status=${item.comment.status} anchor=${item.comment.anchor.kind} stale=${item.baselineStatus.isTargetStale}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "relocate") {
        const commentId = values.comment?.trim() || positionals[2]?.trim()
        if (!commentId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--comment <commentId>" is required for "medical comment relocate".',
            httpStatus: 400,
            retryable: false,
          })
        }
        let observation: CommentObservationRef | undefined
        if (values["observation-json"]?.trim()) {
          try {
            observation = CommentObservationRefSchema.parse(
              JSON.parse(values["observation-json"].trim()),
            )
          } catch {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--observation-json" must be a valid CommentObservationRef JSON object.',
              httpStatus: 400,
              retryable: false,
            })
          }
        }
        const relocated = await projectClient.comments.relocate({
          commentId,
          observation,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "comment.relocate", data: relocated },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Relocate ${relocated.commentId} parity=${relocated.voxelParityVerified} hash=${relocated.recomputedVoxelSetSha256.slice(0, 12)} stale=${relocated.baselineStatus.isTargetStale}\n`,
          )
        }
        return 0
      }

      if (sub === "reply") {
        const commentId = values.comment?.trim() || positionals[2]?.trim()
        const message = values.message?.trim()
        if (!commentId || !message) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--comment <commentId>" and "--message <text>" are required for "medical comment reply".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const observationIds = values.observations?.trim()
          ? values.observations
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
        const candidate = values.candidate?.trim()
          ? parsePinnedArtifactRef(values.candidate.trim())
          : undefined
        let evidenceRefs: CommentEvidenceRef[] | undefined
        if (values["evidence-json"]?.trim()) {
          try {
            const parsedRaw = JSON.parse(values["evidence-json"].trim()) as unknown
            if (!Array.isArray(parsedRaw)) {
              throw new Error("not array")
            }
            evidenceRefs = parsedRaw.map((entry) =>
              CommentEvidenceRefSchema.parse(entry),
            )
          } catch {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--evidence-json" must be a JSON array of valid CommentEvidenceRef objects.',
              httpStatus: 400,
              retryable: false,
            })
          }
        }
        const deliveryId =
          values.delivery?.trim() || values["delivery-id"]?.trim() || undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-comment-reply-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.comments.reply({
          commentId,
          replyId: values["reply-id"]?.trim() || undefined,
          commentGrantId: values["comment-grant"]?.trim() || undefined,
          deliveryId,
          sessionId: values.session?.trim() || undefined,
          message,
          observationIds,
          evidenceRefs,
          candidate,
          reviewId: values.review?.trim() || undefined,
          linkedReviewId: values["linked-review"]?.trim() || undefined,
          noChangeNeeded: Boolean(
            values["no-change-needed"] || values["no-change"],
          ),
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.reply",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Reply ${data.reply.replyId} comment=${data.commentId} author=${data.reply.authorId}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "resolve") {
        const commentId = values.comment?.trim() || positionals[2]?.trim()
        if (!commentId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--comment <commentId>" is required for "medical comment resolve".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const status = values.status?.trim()
          ? (CommentStatusSchema.parse(values.status.trim()) as CommentStatus)
          : "resolved"
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-comment-resolve-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.comments.resolve({
          commentId,
          status,
          resolutionNote: values.note?.trim() || undefined,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.resolve",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Comment ${data.comment.commentId} status=${data.comment.status}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "claim-delivery") {
        const deliveryId =
          values.delivery?.trim() ||
          values["delivery-id"]?.trim() ||
          positionals[2]?.trim()
        const sessionId =
          values.session?.trim() || values["target-session"]?.trim()
        if (!deliveryId || !sessionId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--delivery <deliveryId>" and "--session <sessionId>" are required for "medical comment claim-delivery".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-comment-claim-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.comments.claimDelivery({
          deliveryId,
          sessionId,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.claimDelivery",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Delivery ${data.delivery.deliveryId} status=${data.delivery.deliveryStatus} session=${data.delivery.claimedBySessionId ?? "none"} op=${data.claimReceiptOperationId}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "reassign-delivery") {
        const deliveryId =
          values.delivery?.trim() ||
          values["delivery-id"]?.trim() ||
          positionals[2]?.trim()
        const rawTargetSession =
          values["target-session"] !== undefined
            ? values["target-session"].trim()
            : values.session?.trim()
        if (!deliveryId || rawTargetSession === undefined || rawTargetSession === "") {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--delivery <deliveryId>" and "--target-session <sessionId|null>" (or "--session") are required for "medical comment reassign-delivery".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const targetSessionId =
          rawTargetSession.toLowerCase() === "null" ? null : rawTargetSession
        let expectedTargetSessionId: string | null | undefined
        if (values["expected-session"] !== undefined) {
          const trimmed = values["expected-session"].trim()
          expectedTargetSessionId =
            trimmed.toLowerCase() === "null" ? null : trimmed
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-comment-reassign-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.comments.reassignDelivery({
          deliveryId,
          targetSessionId,
          expectedTargetSessionId,
          reason: values.reason?.trim() || undefined,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.reassignDelivery",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Delivery ${data.delivery.deliveryId} outcome=${data.outcome} reassigned=${data.reassigned} targetSession=${data.delivery.targetSessionId ?? "null"} status=${data.delivery.deliveryStatus}${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "inspect-delivery") {
        const deliveryId =
          values.delivery?.trim() ||
          values["delivery-id"]?.trim() ||
          positionals[2]?.trim()
        if (!deliveryId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--delivery <deliveryId>" is required for "medical comment inspect-delivery".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const inspected = await projectClient.comments.inspectDelivery(deliveryId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.inspectDelivery",
                data: inspected,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Delivery ${inspected.delivery.deliveryId} comment=${inspected.delivery.commentId} status=${inspected.delivery.deliveryStatus} target=${inspected.delivery.targetSessionId ?? "null"} claimedBy=${inspected.delivery.claimedBySessionId ?? "none"} replies=${inspected.replies.length}\n`,
          )
        }
        return 0
      }

      if (sub === "list-deliveries") {
        const statusFilter = values.status?.trim()
          ? (CommentDeliveryStatusSchema.parse(
              values.status.trim(),
            ) as CommentDeliveryStatus)
          : undefined
        const intentFilter = values.intent?.trim()
          ? (CommentDispatchIntentSchema.parse(
              values.intent.trim(),
            ) as CommentDispatchIntent)
          : undefined
        const listed = await projectClient.comments.listDeliveries({
          commentId: values.comment?.trim() || undefined,
          deliveryStatus: statusFilter,
          targetSessionId:
            values["target-session"]?.trim() || values.session?.trim() || undefined,
          claimedBySessionId: values["claimed-by-session"]?.trim() || undefined,
          unassignedOnly: values["unassigned-only"] ? true : undefined,
          intent: intentFilter,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.listDeliveries",
                data: listed,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(`Comment Deliveries (${listed.totalCount}):\n`)
          for (const item of listed.items) {
            io.stdout(
              `  ${item.delivery.deliveryId} comment=${item.delivery.commentId} intent=${item.delivery.intent} status=${item.delivery.deliveryStatus} target=${item.delivery.targetSessionId ?? "null"} claimedBy=${item.delivery.claimedBySessionId ?? "none"}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "wait-delivery") {
        const sessionId =
          values.session?.trim() ||
          values["target-session"]?.trim() ||
          positionals[2]?.trim()
        if (!sessionId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--session <sessionId>" is required for "medical comment wait-delivery".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const timeoutSec =
          values.timeout !== undefined
            ? parseFiniteNumArg(values.timeout, "timeout")
            : 30
        if (timeoutSec <= 0 || timeoutSec > 3600) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--timeout" must be a finite number in (0, 3600] seconds.',
            httpStatus: 400,
            retryable: false,
          })
        }
        const pollMs =
          values["poll-ms"] !== undefined
            ? parseIntArg(values["poll-ms"], "poll-ms")
            : 250
        if (pollMs < 10 || pollMs > 60_000) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--poll-ms" must be an integer in [10, 60000] milliseconds.',
            httpStatus: 400,
            retryable: false,
          })
        }

        let intentFilter: CommentDispatchIntent | undefined
        if (values.intent?.trim()) {
          const parsedIntent = CommentDispatchIntentSchema.safeParse(
            values.intent.trim(),
          )
          if (!parsedIntent.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Invalid "--intent" value "${sanitizePublicMessage(values.intent.trim(), "unknown")}". Expected "ask" or "edit".`,
              httpStatus: 400,
              retryable: false,
            })
          }
          intentFilter = parsedIntent.data
        }
        const commentFilter = values.comment?.trim() || undefined

        const startedAt = Date.now()
        const deadline = startedAt + Math.round(timeoutSec * 1000)
        let pollCount = 0
        let matchedItem:
          | Awaited<ReturnType<typeof projectClient.comments.listDeliveries>>["items"][number]
          | null = null

        while (true) {
          if (io.signal?.aborted) break
          pollCount += 1
          const pending = await projectClient.comments.listDeliveries({
            commentId: commentFilter,
            deliveryStatus: "pending",
            targetSessionId: sessionId,
            intent: intentFilter,
            ...(io.signal ? { signal: io.signal } : {}),
          })
          if (pending.items.length > 0) {
            matchedItem = pending.items[0] ?? null
            break
          }

          if (io.signal?.aborted) break
          if (pollCount > 1 && Date.now() >= deadline) break

          const claimed = await projectClient.comments.listDeliveries({
            commentId: commentFilter,
            deliveryStatus: "claimed",
            claimedBySessionId: sessionId,
            intent: intentFilter,
            ...(io.signal ? { signal: io.signal } : {}),
          })
          if (claimed.items.length > 0) {
            matchedItem = claimed.items[0] ?? null
            break
          }

          const remainingMs = deadline - Date.now()
          if (remainingMs <= 0 || io.signal?.aborted) break
          await new Promise<void>((resolveSleep) => {
            const delay = Math.min(pollMs, remainingMs)
            const timer = setTimeout(() => {
              io.signal?.removeEventListener("abort", onAbort)
              resolveSleep()
            }, delay)
            const onAbort = () => {
              clearTimeout(timer)
              resolveSleep()
            }
            io.signal?.addEventListener("abort", onAbort, { once: true })
          })
        }

        const waitedMs = Math.max(0, Date.now() - startedAt)
        const matched = matchedItem !== null
        const data = {
          matched,
          timedOut: !matched,
          sessionId,
          waitedMs,
          pollCount,
          item: matchedItem,
          delivery: matchedItem?.delivery ?? null,
        }
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.waitDelivery",
                data,
              },
              null,
              2,
            )}\n`,
          )
        } else if (matchedItem) {
          io.stdout(
            `Delivery ${matchedItem.delivery.deliveryId} ready (status=${matchedItem.delivery.deliveryStatus}, comment=${matchedItem.delivery.commentId}, intent=${matchedItem.delivery.intent}, waited=${waitedMs}ms)\n`,
          )
        } else {
          io.stdout(
            `Timed out after ${waitedMs}ms waiting for delivery for session "${sessionId}".\n`,
          )
        }
        return 0
      }

      if (sub === "cancel-delivery") {
        const deliveryId =
          values.delivery?.trim() ||
          values["delivery-id"]?.trim() ||
          positionals[2]?.trim()
        if (!deliveryId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--delivery <deliveryId>" is required for "medical comment cancel-delivery".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-comment-cancel-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const result = await projectClient.comments.cancelDelivery({
          deliveryId,
          reason: values.reason?.trim() || undefined,
          idempotencyKey,
        })
        const { receipt, replayed, ...data } = result
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "comment.cancelDelivery",
                replayed,
                data,
                receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Delivery ${data.delivery.deliveryId} cancelled (was=${data.previousDeliveryStatus}, grantStatus=${data.grant.status})${replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown comment subcommand "${sub ?? ""}". Expected "create", "send", "inspect", "list", "relocate", "reply", "resolve", "claim-delivery", "reassign-delivery", "inspect-delivery", "list-deliveries", "wait-delivery", or "cancel-delivery".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "ai") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)

      if (sub === "list-models") {
        const data = await client.ai.listModels({
          workspaceId: wsId,
          includeDisabled: values["include-disabled"] !== false,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "ai.listModels", data },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `AI Models (${data.models.length}) · default=${data.config.defaultModelId} · backend=${data.config.backend} · gpuLimit=${data.config.gpuConcurrencyLimit}\n`,
          )
          for (const m of data.models) {
            const dsSummary = m.requiredDatasets
              .map((d) => `${d.taskId}:${d.ready ? "ok" : "missing"}`)
              .join("+")
            io.stdout(
              `  - ${m.id} [${m.organLabel}] weights=${m.weightsReady ? "ready" : "missing"} (${dsSummary}) license="${m.license}"\n`,
            )
          }
        }
        return 0
      }

      if (sub === "configure") {
        const baseInput = values.input
          ? (parseJsonInputArg(values.input) as Record<string, unknown>)
          : {}
        const patch: Record<string, unknown> = { ...baseInput }
        if (values["default-model"]) patch.defaultModelId = values["default-model"].trim()
        if (values.backend) patch.backend = values.backend.trim()
        if (values.device) patch.device = values.device.trim()
        if (values["gpu-concurrency"]) {
          patch.gpuConcurrencyLimit = parseIntArg(
            values["gpu-concurrency"],
            "gpu-concurrency",
          )
        }
        if (values["auto-reconstruct-3d"]) patch.autoReconstruct3d = true
        if (values["model-endpoint"] !== undefined) {
          patch.modelEndpoint = values["model-endpoint"].trim()
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() || `cli-ai-cfg-${randomUUID()}`
        const result = await client.ai.configureModels(patch, {
          workspaceId: wsId,
          idempotencyKey,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "ai.configureModels",
                data: result,
                replayed: result.replayed,
                ...(result.receipt ? { receipt: result.receipt } : {}),
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Updated AI config: defaultModel=${result.config.defaultModelId} backend=${result.config.backend} device=${result.config.device} gpuLimit=${result.config.gpuConcurrencyLimit}\n`,
          )
        }
        return 0
      }

      if (sub === "prepare-weights") {
        const modelId = (values.model ?? positionals[2] ?? "").trim()
        if (!modelId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Option "--model <modelId>" is required for "medical ai prepare-weights".',
            httpStatus: 400,
            retryable: false,
            operationId: "ai.prepareWeights",
          })
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-ai-weights-${modelId}-${randomUUID()}`
        const handle = await client.ai.prepareWeights(
          {
            modelId,
            verifyOnly: Boolean(values["verify-only"]),
          },
          { workspaceId: wsId, idempotencyKey },
        )
        if (values["no-wait"]) {
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "ai.prepareWeights",
                  jobId: handle.jobId,
                  status: handle.status,
                  replayed: handle.replayed,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Queued ai.prepareWeights job ${handle.jobId} for ${modelId}\n`,
            )
          }
          return 0
        }
        const finished = await handle.waitForResult()
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "ai.prepareWeights",
                jobId: finished.jobId,
                data: finished.output,
                replayed: finished.replayed,
                ...(finished.receipt ? { receipt: finished.receipt } : {}),
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Model ${finished.output.modelId} weights ready=${finished.output.ready} sha256=${finished.output.weightsSha256 ?? "none"}\n`,
          )
        }
        return 0
      }

      if (sub === "run") {
        const projId = requireProjectId(projectId)
        const volRaw = values.volume?.trim()
        const modelId = (values.model ?? "").trim()
        if (!volRaw || !modelId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Options "--volume <volId>@<rev>" and "--model <modelId>" are required for "medical ai run".',
            httpStatus: 400,
            retryable: false,
            operationId: "ai.runSegmentation",
          })
        }
        const volume = parsePinnedArtifactRef(volRaw)
        const resultMode = (values["result-type"]?.trim() ||
          "derived-segmentation-set") as
          | "derived-segmentation-set"
          | "derived-segmentation"
          | "local-mask-draft"
        const expectedHead = values["expected-head"]?.trim()
          ? parsePinnedArtifactRef(values["expected-head"].trim())
          : undefined
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-ai-run-${modelId}-${randomUUID()}`

        const handle = await client.ai.runSegmentation(
          {
            volume,
            modelId,
            ...(values.backend
              ? {
                  backend: values.backend.trim() as
                    | "totalsegmentator"
                    | "heuristic-smoke"
                    | "http"
                    | "external-cli"
                    | "interactive-prompt",
                }
              : {}),
            ...(values.device
              ? { device: values.device.trim() as "auto" | "gpu" | "cpu" }
              : {}),
            fallbackToCpu: Boolean(values["fallback-to-cpu"]),
            resultMode,
            ...(values.draft ? { draftId: values.draft.trim() } : {}),
            ...(expectedHead ? { expectedHead } : {}),
            ...(values.segment?.[0]
              ? { targetSegmentId: values.segment[0].trim() }
              : {}),
            ...(values["auto-reconstruct-3d"]
              ? { autoReconstruct3d: true }
              : {}),
            ...(values.run || values["run-id"]
              ? { runId: (values.run ?? values["run-id"])!.trim() }
              : {}),
            ...(values.name ? { name: values.name.trim() } : {}),
          },
          { workspaceId: wsId, projectId: projId, idempotencyKey },
        )

        if (values["no-wait"]) {
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "ai.runSegmentation",
                  jobId: handle.jobId,
                  status: handle.status,
                  replayed: handle.replayed,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Queued ai.runSegmentation job ${handle.jobId} for ${modelId}\n`,
            )
          }
          return 0
        }

        const finished = await handle.waitForResult()
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "ai.runSegmentation",
                jobId: finished.jobId,
                data: finished.output,
                replayed: finished.replayed,
                ...(finished.receipt ? { receipt: finished.receipt } : {}),
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `AI segmentation ${finished.output.segmentation.id}@${finished.output.segmentation.revision} status=${finished.output.predictionStatus} (${finished.output.nonEmptySegmentCount}/${finished.output.segmentCount} non-empty)\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown ai subcommand "${sub ?? ""}". Expected "list-models", "configure", "prepare-weights", or "run".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "algorithm") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      const parseIntTuple = (
        raw: string,
        expectedLen: number,
        flagName: string,
      ): number[] => {
        const parts = raw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
        if (parts.length !== expectedLen) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: `Flag "--${flagName}" must have exactly ${expectedLen} comma-separated integers.`,
            httpStatus: 400,
            retryable: false,
          })
        }
        return parts.map((p) => parseIntArg(p, flagName))
      }

      if (sub === "read-roi") {
        const volRaw = (values.volume ?? values["source-volume"])?.trim()
        const roiRaw = values.roi?.trim()
        if (!volRaw || !roiRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--volume <volId>@<rev>" and "--roi <x0,x1,y0,y1,z0,z1>" are required for "medical algorithm read-roi".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const sourceVolume = parsePinnedArtifactRef(volRaw)
        const roiIjk = parseIntTuple(roiRaw, 6, "roi") as [
          number,
          number,
          number,
          number,
          number,
          number,
        ]
        const segRaw = (
          values.segmentation ?? values["source-segmentation"]
        )?.trim()
        const sourceSegmentation = segRaw
          ? parsePinnedArtifactRef(segRaw)
          : undefined
        const segmentId = values.segment?.[0]?.trim() || undefined
        const encodingRaw = values.encoding?.trim()
        const maskEncoding =
          encodingRaw === "packed-lsb" || encodingRaw === "u8-base64"
            ? encodingRaw
            : undefined

        const out = await projectClient.algorithm.readRoiInput({
          sourceVolume,
          ...(sourceSegmentation ? { sourceSegmentation } : {}),
          ...(segmentId ? { segmentId } : {}),
          roiIjk,
          includeVolumeData: !values["no-volume-data"],
          ...(maskEncoding ? { maskEncoding } : {}),
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "algorithm.readRoiInput",
                data: out,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Algorithm ROI ${out.sourceVolume.id}@${out.sourceVolume.revision} roi=[${out.roiIjk.join(",")}] offset=[${out.roiOffsetIjk.join(",")}] dims=[${out.roiDimensionsXYZ.join(",")}] digest=${out.verifiedInputDigestSha256}\n`,
          )
        }
        return 0
      }

      if (sub === "inspect-result") {
        const artRaw = (values.artifact ?? positionals[2])?.trim()
        if (!artRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--artifact <artifactId>@<rev>" is required for "medical algorithm inspect-result".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const artifact = parsePinnedArtifactRef(artRaw)
        const inspected = await projectClient.algorithm.inspectResult(artifact)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "algorithm.inspectResult",
                data: inspected,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          const decl = inspected.externalAlgorithmProvenance.callerDeclared
          const meas = inspected.externalAlgorithmProvenance.coreMeasured
          io.stdout(
            `Algorithm Result ${inspected.artifact.id}@${inspected.artifact.revision} (${inspected.resultType}, ${inspected.artifactKind}) alg=${decl.algorithmName}@${decl.algorithmVersion} actor=${meas.actorId} (${meas.actorType}) approved=${inspected.isApproved}\n`,
          )
        }
        return 0
      }

      if (sub === "submit-result") {
        let submitPayload: Record<string, unknown>
        if (values.input?.trim()) {
          const rawInputStr = values.input.trim()
          const jsonText = rawInputStr.startsWith("@")
            ? readFileSync(rawInputStr.slice(1), "utf8")
            : rawInputStr
          const parsedObj = JSON.parse(jsonText) as unknown
          if (
            parsedObj === null ||
            typeof parsedObj !== "object" ||
            Array.isArray(parsedObj)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: "--input must be a JSON object for algorithm submit-result.",
              httpStatus: 400,
              retryable: false,
            })
          }
          submitPayload = parsedObj as Record<string, unknown>
        } else {
          const uploadSessionId = values.upload?.trim()
          const fileName = values["file-name"]?.trim()
          const resultTypeRaw = values["result-type"]?.trim()
          const algName = values["algorithm-name"]?.trim()
          const algVersion = values["algorithm-version"]?.trim()
          const environment = values.environment?.trim()
          const srcVolRaw = (values["source-volume"] ?? values.volume)?.trim()
          const srcVolDigest = values["source-volume-digest"]?.trim()
          if (
            !uploadSessionId ||
            !fileName ||
            !resultTypeRaw ||
            !algName ||
            !algVersion ||
            !environment ||
            !srcVolRaw ||
            !srcVolDigest
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flags "--upload", "--file-name", "--result-type", "--algorithm-name", "--algorithm-version", "--environment", "--source-volume", and "--source-volume-digest" (or "--input <json|@file>") are required for "medical algorithm submit-result".',
              httpStatus: 400,
              retryable: false,
            })
          }
          const parsedRt = AlgorithmResultTypeSchema.safeParse(resultTypeRaw)
          if (!parsedRt.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Invalid --result-type "${resultTypeRaw}". Expected local-mask-draft, derived-segmentation, or derived-measurement.`,
              httpStatus: 400,
              retryable: false,
            })
          }
          const resultType: AlgorithmResultType = parsedRt.data
          const sourceVolume = parsePinnedArtifactRef(srcVolRaw)
          const srcSegRaw = (
            values["source-segmentation"] ?? values.segmentation
          )?.trim()
          const sourceSegmentation = srcSegRaw
            ? parsePinnedArtifactRef(srcSegRaw)
            : undefined
          let targetGrid: unknown
          if (values["target-grid-json"]?.trim()) {
            targetGrid = JSON.parse(values["target-grid-json"].trim()) as unknown
          } else {
            const volDetail = await projectClient.artifacts.getRevision(
              sourceVolume.id,
              sourceVolume.revision,
            )
            targetGrid =
              volDetail.revision.payload.regularGrid ??
              volDetail.revision.payload.grid
          }
          const parameters = values.params?.trim()
            ? (JSON.parse(values.params.trim()) as Record<string, unknown>)
            : {}
          const authorizedRoiIjk = values["authorized-roi"]?.trim()
            ? parseIntTuple(values["authorized-roi"].trim(), 6, "authorized-roi")
            : undefined

          submitPayload = {
            upload: {
              uploadSessionId,
              fileName,
              ...(values["expected-sha256"]?.trim()
                ? { expectedSha256: values["expected-sha256"].trim() }
                : {}),
            },
            resultType,
            declaredAlgorithm: {
              algorithmName: algName,
              algorithmVersion: algVersion,
              environment,
              parameters,
            },
            declaredInputs: {
              sourceVolume,
              sourceVolumeDigestSha256: srcVolDigest,
              ...(sourceSegmentation ? { sourceSegmentation } : {}),
              ...(values["source-segmentation-digest"]?.trim()
                ? {
                    sourceSegmentationContentDigestSha256:
                      values["source-segmentation-digest"].trim(),
                  }
                : {}),
            },
            targetGrid,
            ...(authorizedRoiIjk ? { authorizedRoiIjk } : {}),
            ...(values.name?.trim() ? { name: values.name.trim() } : {}),
          }

          if (resultType === "derived-measurement") {
            const measurementKind = values["measurement-kind"]?.trim()
            if (!measurementKind) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flag "--measurement-kind" is required when --result-type is "derived-measurement".',
                httpStatus: 400,
                retryable: false,
              })
            }
            submitPayload.measurementPayload = {
              format: "json",
              measurementKind,
              ...(values.unit?.trim() ? { unit: values.unit.trim() } : {}),
              ...(values.segment?.[0]?.trim()
                ? { segmentId: values.segment[0].trim() }
                : {}),
              ...(values["artifact-id"]?.trim()
                ? { measurementArtifactId: values["artifact-id"].trim() }
                : {}),
            }
          } else {
            const dimsRaw = values.dimensions?.trim()
            const segId = values.segment?.[0]?.trim()
            if (!dimsRaw || !segId) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flags "--dimensions <nx,ny,nz>" and "--segment <segmentId>" are required for mask submissions.',
                httpStatus: 400,
                retryable: false,
              })
            }
            const dimensionsXYZ = parseIntTuple(dimsRaw, 3, "dimensions")
            const offsetIjk = values.offset?.trim()
              ? parseIntTuple(values.offset.trim(), 3, "offset")
              : [0, 0, 0]
            const fmtRaw = values.format?.trim() || "raw-u8"
            const parsedFmt = AlgorithmMaskFormatSchema.safeParse(fmtRaw)
            if (!parsedFmt.success) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message: `Invalid --format "${fmtRaw}". Expected raw-u8 or packed-lsb.`,
                httpStatus: 400,
                retryable: false,
              })
            }
            const maskFormat: AlgorithmMaskFormat = parsedFmt.data
            submitPayload.maskPayload = {
              format: maskFormat,
              dtype: values.dtype?.trim() || "uint8",
              dimensionsXYZ,
              offsetIjk,
              storageOrder: "x-fastest",
              targetSegmentId: segId,
              ...(values.label?.trim()
                ? { targetSegmentLabel: values.label.trim() }
                : {}),
              ...(values.draft?.trim() ? { draftId: values.draft.trim() } : {}),
              ...(values["expected-head"]?.trim()
                ? {
                    expectedHead: parsePinnedArtifactRef(
                      values["expected-head"].trim(),
                    ),
                  }
                : {}),
              ...(values["artifact-id"]?.trim()
                ? { segmentationArtifactId: values["artifact-id"].trim() }
                : {}),
            }
          }
        }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-alg-submit-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const handle = await projectClient.algorithm.submitResult({
          ...(submitPayload as unknown as Parameters<
            typeof projectClient.algorithm.submitResult
          >[0]),
          idempotencyKey,
        })

        if (values["no-wait"]) {
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "algorithm.submitResult",
                  jobId: handle.jobId,
                  status: handle.status,
                  replayed: handle.replayed,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Submitted algorithm.submitResult job=${handle.jobId} status=${handle.status}${handle.replayed ? " [replayed]" : ""}\n`,
            )
          }
          return 0
        }

        const completed = await handle.waitForResult()
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "algorithm.submitResult",
                jobId: handle.jobId,
                replayed: completed.replayed,
                data: completed.data,
                receipt: completed.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Published ${completed.data.resultType} ${completed.data.publishedArtifact.id}@${completed.data.publishedArtifact.revision} (${completed.data.publishedArtifactKind})${completed.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown algorithm subcommand "${sub ?? ""}". Expected "read-roi", "submit-result", or "inspect-result".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "export") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      const materializeExportFiles = async (
        files: ReadonlyArray<{ fileName: string; asset: { assetId: string; sha256: string; byteLength: number } }>,
        outDirRaw: string | undefined,
      ): Promise<Array<{ fileName: string; sha256: string; byteLength: number }>> => {
        if (!outDirRaw) return []
        const outDir = resolve(outDirRaw)
        mkdirSync(outDir, { recursive: true })
        const written: Array<{ fileName: string; sha256: string; byteLength: number }> = []
        for (const f of files) {
          const destPath = resolve(outDir, f.fileName)
          const rel = relative(outDir, destPath)
          if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Refusing to write export file "${f.fileName}" outside the requested output directory.`,
              httpStatus: 400,
              retryable: false,
              operationId: `export.${sub ?? "unknown"}`,
            })
          }
          const readRes = await projectClient.assets.read(f.asset.assetId)
          const actualSha = createHash("sha256").update(readRes.bytes).digest("hex")
          if (actualSha !== f.asset.sha256 || readRes.bytes.byteLength !== f.asset.byteLength) {
            throw new MedicalSpatialApiError({
              code: "CORRUPT_ASSET",
              message: `Downloaded export file "${f.fileName}" failed SHA-256 verification.`,
              httpStatus: 422,
              retryable: false,
              operationId: `export.${sub ?? "unknown"}`,
            })
          }
          writeFileSync(destPath, readRes.bytes)
          written.push({
            fileName: f.fileName,
            sha256: actualSha,
            byteLength: readRes.bytes.byteLength,
          })
        }
        return written
      }

      if (sub === "volume-nifti") {
        const volRaw = values.volume?.trim()
        if (!volRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--volume <volId>@<rev>" is required for "medical export volume-nifti".',
            httpStatus: 400,
            retryable: false,
            operationId: "export.volumeNifti",
          })
        }
        const volume = parsePinnedArtifactRef(volRaw)
        const outPathRaw = values.out?.trim()
        if (values.gzip && values["no-gzip"]) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Conflicting flags "--gzip" and "--no-gzip" cannot be specified together.',
            httpStatus: 400,
            retryable: false,
            operationId: "export.volumeNifti",
          })
        }
        let compression: NiftiExportCompression | undefined
        if (values.compression?.trim()) {
          const parsedComp = NiftiExportCompressionSchema.safeParse(
            values.compression.trim(),
          )
          if (!parsedComp.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--compression" must be "gzip" or "none".',
              httpStatus: 400,
              retryable: false,
              operationId: "export.volumeNifti",
            })
          }
          if (
            (parsedComp.data === "none" && values.gzip) ||
            (parsedComp.data === "gzip" && values["no-gzip"])
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Conflicting "--compression" and "--gzip"/"--no-gzip" flags.',
              httpStatus: 400,
              retryable: false,
              operationId: "export.volumeNifti",
            })
          }
          compression = parsedComp.data
        } else if (values.gzip) {
          compression = "gzip"
        } else if (values["no-gzip"]) {
          compression = "none"
        } else if (outPathRaw && outPathRaw.toLowerCase().endsWith(".nii")) {
          compression = "none"
        }

        let niftiVersion: NiftiExportVersion | undefined
        if (values["nifti-version"]?.trim()) {
          const parsedVer = NiftiExportVersionSchema.safeParse(
            values["nifti-version"].trim(),
          )
          if (!parsedVer.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--nifti-version" must be "nifti-1" or "nifti-2".',
              httpStatus: 400,
              retryable: false,
              operationId: "export.volumeNifti",
            })
          }
          niftiVersion = parsedVer.data
        }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-export-vol-nifti-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const handle = await projectClient.exports.volumeNifti({
          volume,
          ...(compression ? { compression } : {}),
          ...(niftiVersion ? { niftiVersion } : {}),
          ...(values["export-id"]?.trim()
            ? { exportId: values["export-id"].trim() }
            : {}),
          idempotencyKey,
        })
        if (values["no-wait"]) {
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "export.volumeNifti",
                  jobId: handle.jobId,
                  status: handle.status,
                  replayed: handle.replayed,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(
              `Export volume NIfTI job ${handle.jobId} submitted (status=${handle.status})\n`,
            )
          }
          return 0
        }

        const result = await handle.waitForResult()
        let downloadedFiles: Array<{
          fileName: string
          sha256: string
          byteLength: number
        }> = []
        if (outPathRaw) {
          const primaryFile = result.output.files.find(
            (f) => f.role === "nifti-volume",
          )
          if (!primaryFile) {
            throw new MedicalSpatialApiError({
              code: "INTERNAL_ERROR",
              message:
                "export.volumeNifti succeeded without a primary nifti-volume file entry.",
              httpStatus: 500,
              retryable: false,
              operationId: "export.volumeNifti",
            })
          }
          const readRes = await projectClient.assets.read(
            primaryFile.asset.assetId,
          )
          const actualSha = createHash("sha256")
            .update(readRes.bytes)
            .digest("hex")
          if (
            actualSha !== primaryFile.asset.sha256 ||
            readRes.bytes.byteLength !== primaryFile.asset.byteLength
          ) {
            throw new MedicalSpatialApiError({
              code: "CORRUPT_ASSET",
              message: `Downloaded volume NIfTI file "${primaryFile.fileName}" failed SHA-256 verification.`,
              httpStatus: 422,
              retryable: false,
              operationId: "export.volumeNifti",
            })
          }
          const destPath = resolve(outPathRaw)
          mkdirSync(dirname(destPath), { recursive: true })
          writeFileSync(destPath, readRes.bytes)
          downloadedFiles = [
            {
              fileName: primaryFile.fileName,
              sha256: actualSha,
              byteLength: readRes.bytes.byteLength,
            },
          ]
        } else if (values["out-dir"]?.trim()) {
          downloadedFiles = await materializeExportFiles(
            result.output.files,
            values["out-dir"].trim(),
          )
        }

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "export.volumeNifti",
                jobId: result.jobId,
                replayed: result.replayed,
                receipt: result.receipt,
                data: result.output,
                ...(downloadedFiles.length > 0 ? { downloadedFiles } : {}),
              },
              null,
              2,
            )}\n`,
          )
        } else {
          const niftiMeta = result.output.manifest.niftiFile
          io.stdout(
            `Exported volume NIfTI ${result.output.exportId} (${niftiMeta.niftiVersion}, compression=${niftiMeta.compression}, files=${result.output.files.length})\n`,
          )
        }
        return 0
      }

      if (sub === "nifti") {
        const segRaw = values.segmentation?.trim()
        if (!segRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--segmentation <segId>@<rev>" is required for "medical export nifti".',
            httpStatus: 400,
            retryable: false,
            operationId: "export.nifti",
          })
        }
        const segmentation = parsePinnedArtifactRef(segRaw)
        const segmentIds = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
        let compression: NiftiExportCompression | undefined
        if (values.compression?.trim()) {
          const parsed = NiftiExportCompressionSchema.safeParse(values.compression.trim())
          if (!parsed.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--compression" must be "gzip" or "none".',
              httpStatus: 400,
              retryable: false,
              operationId: "export.nifti",
            })
          }
          compression = parsed.data
        }
        let niftiVersion: NiftiExportVersion | undefined
        if (values["nifti-version"]?.trim()) {
          const parsed = NiftiExportVersionSchema.safeParse(values["nifti-version"].trim())
          if (!parsed.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--nifti-version" must be "nifti-1" or "nifti-2".',
              httpStatus: 400,
              retryable: false,
              operationId: "export.nifti",
            })
          }
          niftiVersion = parsed.data
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-export-nifti-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const handle = await projectClient.exports.nifti({
          segmentation,
          ...(segmentIds && segmentIds.length > 0 ? { segmentIds } : {}),
          ...(compression ? { compression } : {}),
          ...(niftiVersion ? { niftiVersion } : {}),
          ...(values["export-id"]?.trim() ? { exportId: values["export-id"].trim() } : {}),
          idempotencyKey,
        })
        if (values["no-wait"]) {
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "export.nifti",
                  jobId: handle.jobId,
                  status: handle.status,
                  replayed: handle.replayed,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(`Export NIfTI job ${handle.jobId} submitted (status=${handle.status})\n`)
          }
          return 0
        }
        const result = await handle.waitForResult()
        const downloadedFiles = await materializeExportFiles(
          result.output.files,
          values["out-dir"]?.trim(),
        )
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "export.nifti",
                jobId: result.jobId,
                replayed: result.replayed,
                data: result.output,
                receipt: result.receipt,
                ...(downloadedFiles.length > 0 ? { downloadedFiles } : {}),
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Exported NIfTI bundle ${result.output.exportId} (${result.output.manifest.segmentCount} segments, approval=${result.output.approvalStatus.status})\n`,
          )
        }
        return 0
      }

      if (sub === "seg") {
        const segRaw = values.segmentation?.trim()
        if (!segRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--segmentation <segId>@<rev>" is required for "medical export seg".',
            httpStatus: 400,
            retryable: false,
            operationId: "export.seg",
          })
        }
        const segmentation = parsePinnedArtifactRef(segRaw)
        const segmentIds = values.segments?.trim()
          ? values.segments
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
        const omitEmptyFrames = values["include-empty-frames"] ? false : true
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-export-seg-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const handle = await projectClient.exports.seg({
          segmentation,
          ...(segmentIds && segmentIds.length > 0 ? { segmentIds } : {}),
          omitEmptyFrames,
          ...(values["series-description"]?.trim()
            ? { seriesDescription: values["series-description"].trim() }
            : {}),
          ...(values["export-id"]?.trim() ? { exportId: values["export-id"].trim() } : {}),
          idempotencyKey,
        })
        if (values["no-wait"]) {
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "export.seg",
                  jobId: handle.jobId,
                  status: handle.status,
                  replayed: handle.replayed,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(`Export DICOM SEG job ${handle.jobId} submitted (status=${handle.status})\n`)
          }
          return 0
        }
        const result = await handle.waitForResult()
        const downloadedFiles = await materializeExportFiles(
          result.output.files,
          values["out-dir"]?.trim(),
        )
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "export.seg",
                jobId: result.jobId,
                replayed: result.replayed,
                data: result.output,
                receipt: result.receipt,
                ...(downloadedFiles.length > 0 ? { downloadedFiles } : {}),
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Exported DICOM SEG bundle ${result.output.exportId} (${result.output.manifest.dicom.numberOfFrames} frames, approval=${result.output.approvalStatus.status})\n`,
          )
        }
        return 0
      }

      if (sub === "mesh") {
        const meshRaw = values.mesh?.trim()
        if (!meshRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--mesh <meshId>@<rev>" is required for "medical export mesh".',
            httpStatus: 400,
            retryable: false,
            operationId: "export.mesh",
          })
        }
        const mesh = parsePinnedArtifactRef(meshRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-export-mesh-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const handle = await projectClient.exports.mesh({
          mesh,
          ...(values["export-id"]?.trim() ? { exportId: values["export-id"].trim() } : {}),
          idempotencyKey,
        })
        if (values["no-wait"]) {
          if (jsonMode) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  operationId: "export.mesh",
                  jobId: handle.jobId,
                  status: handle.status,
                  replayed: handle.replayed,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(`Export formal mesh job ${handle.jobId} submitted (status=${handle.status})\n`)
          }
          return 0
        }
        const result = await handle.waitForResult()
        const downloadedFiles = await materializeExportFiles(
          result.output.files,
          values["out-dir"]?.trim(),
        )
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "export.mesh",
                jobId: result.jobId,
                replayed: result.replayed,
                data: result.output,
                receipt: result.receipt,
                ...(downloadedFiles.length > 0 ? { downloadedFiles } : {}),
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Exported formal VTP bundle ${result.output.exportId} (${result.output.manifest.geometry.triangleCount} triangles, approval=${result.output.approvalStatus.status})\n`,
          )
        }
        return 0
      }

      if (sub === "inspect") {
        const exportId = values.export?.trim() || values["export-id"]?.trim() || positionals[2]?.trim()
        if (!exportId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--export <exportId>" is required for "medical export inspect".',
            httpStatus: 400,
            retryable: false,
            operationId: "export.inspect",
          })
        }
        const record = await projectClient.exports.inspect(exportId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "export.inspect",
                data: record,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Export ${record.exportId} format=${record.format} files=${record.files.length} approval=${record.approvalStatus.status}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown export subcommand "${sub ?? ""}". Expected "nifti", "volume-nifti", "seg", "mesh", or "inspect".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "scene") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, {
        workspaceId: wsId,
      })

      if (sub === "inspect") {
        const rawSceneRef = values.scene?.trim() || positionals[2]?.trim()
        if (!rawSceneRef) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--scene <sceneId>@<rev>" is required for "medical scene inspect".',
            httpStatus: 400,
            retryable: false,
            operationId: "scene.inspect",
          })
        }
        const sceneRef = parsePinnedArtifactRef(rawSceneRef)
        const inspected = await projectClient.scenes.inspect(sceneRef)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "scene.inspect",
                data: inspected,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Scene ${inspected.scene.id}@${inspected.scene.revision} "${inspected.name}" layout=${inspected.viewport.layout} W/L=${inspected.viewport.windowWidth}/${inspected.viewport.windowLevel} historical=${inspected.isHistorical} medicalDigestUnchanged=${inspected.medicalDigestUnchanged}\n`,
          )
        }
        return 0
      }

      if (sub === "list") {
        const rawVol = values.volume?.trim()
        const volumeId = rawVol ? rawVol.split("@")[0] : undefined
        const limit = values.limit ? parseIntArg(values.limit, "limit") : undefined
        const listed = await projectClient.scenes.list({
          ...(volumeId ? { volumeId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "scene.list",
                data: listed,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(`Scenes (${listed.items.length}/${listed.totalCount}):\n`)
          for (const item of listed.items) {
            io.stdout(
              `  - ${item.scene.id}@${item.scene.revision} "${item.name}" layout=${item.viewport.layout} historical=${item.isHistorical}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "save") {
        if (!values.input) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--input <json|@file>" is required for "medical scene save".',
            httpStatus: 400,
            retryable: false,
            operationId: "scene.save",
          })
        }
        const rawPayload = parseJsonInputArg(values.input)
        const idempotencyKey =
          values["idempotency-key"]?.trim() || `cli-scene-save-${randomUUID()}`
        const saved = await projectClient.scenes.save({
          ...(rawPayload as unknown as Parameters<typeof projectClient.scenes.save>[0]),
          idempotencyKey,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "scene.save",
                data: saved,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Saved scene ${saved.scene.id}@${saved.scene.revision} "${saved.name}"\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown scene subcommand "${sub ?? ""}". Expected "save", "inspect", or "list".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "exec") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, {
        workspaceId: wsId,
      })

      const parseJsonFlag = (
        flagName: string,
        rawVal: string | undefined,
      ): unknown => {
        if (!rawVal || rawVal.trim().length === 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: `Option --${flagName} is required.`,
            httpStatus: 400,
            retryable: false,
          })
        }
        try {
          return JSON.parse(rawVal)
        } catch {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: `Option --${flagName} must be valid JSON.`,
            httpStatus: 400,
            retryable: false,
          })
        }
      }

      if (sub === "availability") {
        const avail = await projectClient.exec.getAvailability()
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "exec.getAvailability", data: avail }, null, 2)}\n`,
          )
        } else {
          const st = avail.executorStatus
          io.stdout(
            `Research executor availability=${st.availability} sandbox=${st.sandboxKind} platform=${st.platform ?? "unknown"}\n`,
          )
        }
        return 0
      }

      if (sub === "request") {
        const runId = (values["run-id"] ?? values.run ?? "").trim()
        if (!runId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Missing required "--run <runId>" for "exec request".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const purpose = (values.purpose ?? "").trim()
        if (!purpose) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Missing required "--purpose <text>" for "exec request".',
            httpStatus: 400,
            retryable: false,
          })
        }
        let codeSource = values.code
        if (!codeSource && values["code-file"]) {
          codeSource = readFileSync(values["code-file"], "utf8")
        }
        if (!codeSource || codeSource.trim().length === 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Either "--code <python>" or "--code-file <path>" is required for "exec request".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const environmentLock = ExecEnvironmentLockSchema.parse(
          parseJsonFlag("env-lock-json", values["env-lock-json"]),
        )
        const inputScope = ExecInputScopeInputSchema.parse(
          parseJsonFlag("input-scope-json", values["input-scope-json"]),
        )
        const expectedOutputs = ExecExpectedOutputsSchema.parse(
          parseJsonFlag(
            "expected-outputs-json",
            values["expected-outputs-json"],
          ),
        )
        const resourceBudget = values["budget-json"]
          ? ExecResourceBudgetSchema.parse(
              parseJsonFlag("budget-json", values["budget-json"]),
            )
          : undefined
        const ttlMs = values["ttl-ms"] ? Number(values["ttl-ms"]) : undefined
        if (ttlMs !== undefined && (!Number.isInteger(ttlMs) || ttlMs < 1000)) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: '"--ttl-ms" must be an integer >= 1000.',
            httpStatus: 400,
            retryable: false,
          })
        }

        const created = await projectClient.exec.requestAuthorization({
          authorizationId: values["auth-id"]?.trim() || undefined,
          runId,
          commentGrantId:
            (values["comment-grant"] ?? values["grant-id"])?.trim() ||
            undefined,
          purpose,
          expectedOutputs,
          codeSource,
          environmentLock,
          inputScope,
          resourceBudget,
          ttlMs,
          saveDraftOnly: Boolean(values["save-draft-only"]),
          idempotencyKey:
            values["idempotency-key"]?.trim() || `cli-exec-req-${randomUUID()}`,
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "exec.requestAuthorization", data: created }, null, 2)}\n`,
          )
        } else {
          io.stdout(
            `Execution authorization ${created.authorization.authorizationId} [${created.authorization.status}] binding=${created.authorization.bindingDigestSha256}\n`,
          )
        }
        return 0
      }

      if (sub === "decide") {
        const authorizationId = (
          positionals[2] ??
          values["auth-id"] ??
          ""
        ).trim()
        if (!authorizationId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing authorizationId (positional or "--auth-id") for "exec decide".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const decisionParsed = ExecDecisionSchema.safeParse(
          values.decision?.trim(),
        )
        if (!decisionParsed.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              '"--decision" must be one of: approve, reject, save_draft_only, revoke.',
            httpStatus: 400,
            retryable: false,
          })
        }

        const decided = await projectClient.exec.decideAuthorization({
          authorizationId,
          decision: decisionParsed.data as ExecDecision,
          reason: values.reason?.trim() || undefined,
          expectedBindingDigestSha256:
            values["binding-digest"]?.trim() || undefined,
          idempotencyKey:
            values["idempotency-key"]?.trim() || `cli-exec-dec-${randomUUID()}`,
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "exec.decideAuthorization", data: decided }, null, 2)}\n`,
          )
        } else {
          io.stdout(
            `Execution authorization ${decided.authorization.authorizationId} -> ${decided.authorization.status} (approvedHeadMutated=false)\n`,
          )
        }
        return 0
      }

      if (sub === "inspect") {
        const authorizationId = (
          positionals[2] ??
          values["auth-id"] ??
          ""
        ).trim()
        if (!authorizationId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing authorizationId (positional or "--auth-id") for "exec inspect".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const inspected =
          await projectClient.exec.inspectAuthorization(authorizationId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "exec.inspectAuthorization", data: inspected }, null, 2)}\n`,
          )
        } else {
          const card = inspected.authorization
          io.stdout(
            `${card.authorizationId} status=${card.status} run=${card.runId} executor=${card.executorAvailability} binding=${card.bindingDigestSha256}\n`,
          )
        }
        return 0
      }

      if (sub === "list") {
        let statusFilter: ExecAuthorizationStatus | undefined
        if (values.status?.trim()) {
          const parsedStatus = ExecAuthorizationStatusSchema.safeParse(
            values.status.trim(),
          )
          if (!parsedStatus.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Invalid --status "${values.status.trim()}" for "exec list".`,
              httpStatus: 400,
              retryable: false,
            })
          }
          statusFilter = parsedStatus.data
        }
        const limit = values.limit ? Number(values.limit) : undefined
        const listed = await projectClient.exec.listAuthorizations({
          runId: (values["run-id"] ?? values.run)?.trim() || undefined,
          status: statusFilter,
          requestedBy: values["requested-by"]?.trim() || undefined,
          limit,
          cursor: values.cursor?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "exec.listAuthorizations", data: listed }, null, 2)}\n`,
          )
        } else {
          io.stdout(`Total execution authorizations: ${listed.totalCount}\n`)
          for (const card of listed.items) {
            io.stdout(
              `  ${card.authorizationId} [${card.status}] run=${card.runId} by=${card.requestedBy}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "run") {
        const authorizationId = (
          positionals[2] ??
          values["auth-id"] ??
          ""
        ).trim()
        if (!authorizationId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing authorizationId (positional or "--auth-id") for "exec run".',
            httpStatus: 400,
            retryable: false,
          })
        }
        let codeSource = values.code
        if (!codeSource && values["code-file"]) {
          codeSource = readFileSync(values["code-file"], "utf8")
        }
        let writeIntent: ExecWriteIntent | undefined
        if (values["write-intent"]?.trim()) {
          const parsedWi = ExecWriteIntentSchema.safeParse(
            values["write-intent"].trim(),
          )
          if (!parsedWi.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                '"--write-intent" must be "read_only_stats" or "draft_candidate".',
              httpStatus: 400,
              retryable: false,
            })
          }
          writeIntent = parsedWi.data
        }

        const executed = await projectClient.exec.run({
          authorizationId,
          expectedBindingDigestSha256:
            values["binding-digest"]?.trim() || undefined,
          codeSource,
          codeSha256: values["code-sha256"]?.trim() || undefined,
          environmentLock: values["env-lock-json"]
            ? ExecEnvironmentLockSchema.parse(
                parseJsonFlag("env-lock-json", values["env-lock-json"]),
              )
            : undefined,
          lockfileSha256: values["lockfile-sha256"]?.trim() || undefined,
          inputScope: values["input-scope-json"]
            ? ExecInputScopeInputSchema.parse(
                parseJsonFlag("input-scope-json", values["input-scope-json"]),
              )
            : undefined,
          resourceBudget: values["budget-json"]
            ? ExecResourceBudgetSchema.parse(
                parseJsonFlag("budget-json", values["budget-json"]),
              )
            : undefined,
          writeIntent,
          idempotencyKey: values["idempotency-key"]?.trim() || undefined,
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "exec.run", data: executed }, null, 2)}\n`,
          )
        } else {
          io.stdout(
            `Executed ${executed.authorization.authorizationId} -> ${executed.receipt.status} (executionId=${executed.receipt.executionId}, exitCode=${executed.receipt.exitCode})\n`,
          )
        }
        return 0
      }

      if (sub === "cancel") {
        const authorizationId = (
          positionals[2] ??
          values["auth-id"] ??
          ""
        ).trim()
        if (!authorizationId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing authorizationId (positional or "--auth-id") for "exec cancel".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const cancelled = await projectClient.exec.cancel({
          authorizationId,
          reason: values.reason?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "exec.cancel", data: cancelled }, null, 2)}\n`,
          )
        } else {
          io.stdout(
            `Execution cancel ${cancelled.authorizationId}: state=${cancelled.state} cancelled=${cancelled.cancelled}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown exec subcommand "${sub ?? ""}". Expected "availability", "request", "decide", "inspect", "list", "run", or "cancel".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "module") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })
      if (sub === "run") {
        return await handleModuleRunCommand({
          positionals,
          values,
          jsonMode,
          io,
          projectClient,
        })
      }
      if (sub === "runs") {
        return await handleModuleRunsCommand({
          values,
          jsonMode,
          io,
          projectClient,
        })
      }
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown module subcommand "${sub ?? ""}". Expected "list", "run", or "runs".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Unknown command "${cmd}". Run "medical --help" for usage.`,
      httpStatus: 400,
      retryable: false,
    })
  } catch (err) {
    if (err instanceof MedicalSpatialApiError) {
      const payload = {
        ok: false,
        ...(err.operationId ? { operationId: err.operationId } : {}),
        error: {
          code: err.code,
          message: sanitizePublicMessage(err.message, `CLI error (${err.code}).`),
          ...(err.details ? { details: err.details } : {}),
          retryable: err.retryable,
          ...(err.suggestions ? { suggestions: err.suggestions } : {}),
        },
      }
      if (jsonRequested) {
        io.stdout(`${JSON.stringify(payload, null, 2)}\n`)
      }
      io.stderr(`[medical] error (${err.code}): ${payload.error.message}\n`)
      return exitCodeForErrorCode(err.code)
    }

    const isArgParseError =
      err instanceof Error &&
      "code" in err &&
      typeof (err as { code?: unknown }).code === "string" &&
      String((err as { code?: string }).code).startsWith("ERR_PARSE_ARGS_")

    const code: ErrorCode = isArgParseError ? "INVALID_ARGUMENT" : "INTERNAL_ERROR"
    const message = sanitizePublicMessage(
      err instanceof Error ? err.message : "Unexpected CLI error.",
      `Unexpected CLI error (${code}).`,
    )
    const payload = {
      ok: false,
      error: {
        code,
        message,
        retryable: !isArgParseError,
      },
    }
    if (jsonRequested) {
      io.stdout(`${JSON.stringify(payload, null, 2)}\n`)
    }
    io.stderr(`[medical] error (${code}): ${message}\n`)
    return exitCodeForErrorCode(code)
  }
}

function isCliDirectExecution(): boolean {
  if (!process.argv[1]) return false
  const normalizePath = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  const entry = normalizePath(process.argv[1])
  const self = normalizePath(fileURLToPath(import.meta.url))
  return process.platform === "win32"
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self
}

if (isCliDirectExecution()) {
  runMedicalCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    () => {
      process.exitCode = 1
    },
  )
}

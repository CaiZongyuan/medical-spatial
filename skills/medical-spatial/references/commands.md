# Medical Spatial CLI Command Reference

Every command below maps directly to `packages/cli/src/index.ts`. Pass `--json` on all agent invocations so stdout contains strictly parseable JSON (`{ ok, operationId, data, replayed?, receipt? }`) and stderr carries diagnostics only.

Common connection flags (or env vars):
- `--url <url>` (`MS_SERVICE_URL`) — loopback Core service URL (`http://127.0.0.1:<port>`)
- `--token <token>` (`MS_TOKEN`) — scoped Bearer token
- `--workspace <id>` (`MS_WORKSPACE_ID`) — workspace ID
- `--project <id>` (`MS_PROJECT_ID`) — project ID (overrides caller-local `--context-file`)
- `--help` / `medical <command> --help [--json]` — per-command help without contacting Core

## 1. Progressive Discovery, Context & MCP Bridge

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical health --json` | `health` | Verify Core, SQLite, and Python Spatial Worker health |
| `medical workspace inspect --json` | `workspace.inspect` | Stage 1 discovery for **unscoped principals** (~3 KB): workspace metadata, authorized projects, active jobs, and `availableOperationIds` (comment-grant-scoped tokens receive `403` — use `operations list --authorized --ids-only` instead) |
| `medical project inspect --json` | `project.inspect` | Stage 1 fallback for **unscoped principals** lacking `workspace:read`; returns project catalog, entry scene, and `availableOperationIds` (comment-grant-scoped tokens receive `403`) |
| `medical operations list --authorized --ids-only --json` | `operations.list` | Ultra-compact Stage 1 discovery for **all tokens including comment-grant-scoped `ask`/`edit` tokens** (`view: "ids-only"`, ~2 KB) |
| `medical operations list --authorized --summary --json` | `operations.list` | Compact authorized operation metadata without schemas for **all tokens including comment-grant-scoped tokens** (`view: "summary"`, supports `--ids <op1,op2>`) |
| `medical operations describe <opId> --input-only --json` | `operations.describe` | Preferred Stage 2 schema fetch: `inputJsonSchema` + permissions + idempotency (omits `outputJsonSchema`) |
| `medical operations describe <opId> --json` | `operations.describe` | Full runtime input + output JSON Schema |
| `medical mcp serve` | *(stdio MCP)* | Lightweight loopback-authenticated JSON-RPC 2.0 stdio MCP bridge (`initialize`, `tools/list`, `tools/call`); excludes human-only approval/admin tools |
| `medical comment wait-delivery --session <id> [--timeout <sec>] [--poll-ms <ms>] [--comment <id>] [--intent ask\|edit] --json` | `comment.listDeliveries` | Poll cleanly until a `pending`/`claimed` delivery appears for `--session` or timeout expires (`timedOut: true`, exit `0`) |
| `medical comment list-deliveries [--status pending] [--session <id>] [--intent ask\|edit] --json` | `comment.listDeliveries` | Discover deliveries assigned to your session or grant |
| `medical comment claim-delivery --delivery <id> --session <id> --idempotency-key <k> --json` | `comment.claimDelivery` | Atomic single-winner claim; same session re-claim returns canonical receipt |
| `medical comment inspect --comment <id> --json` | `comment.inspect` | Anchor geometry, grant ROI/segments, replies, live `baselineStatus` |
| `medical comment list [--volume <id>] [--target <id>] [--segment <id>] [--intent note\|ask\|edit] [--status open\|resolved] --json` | `comment.list` | List spatial comments in project |
| `medical comment relocate --comment <id> --json` | `comment.relocate` | Re-locate anchor on pinned volume & verify `voxelSetSha256` parity |
| `medical comment inspect-delivery --delivery <id> --json` | `comment.inspectDelivery` | Inspect delivery status, claim receipt, reassignment history, linked replies |
| `medical comment cancel-delivery --delivery <id> [--reason <text>] --idempotency-key <k> --json` | `comment.cancelDelivery` | Cancel a pending/claimed delivery and revoke its associated grant |

## 2. Projects, NIfTI & Study Ingestion

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical project create --name <name> [--project-id <id>] --idempotency-key <k> --json` | `project.create` | Create a workspace-scoped research project |
| `medical project list [--limit <n>] [--cursor <c>] --json` | `project.list` | List authorized projects in workspace |
| `medical project use <projectId> [--context-file <path>]` | *(local CLI)* | Select active project in caller-local CLI context file |
| `medical project export [projectId] [--out <file>] --idempotency-key <k> --json` | `project.export` | Export self-contained portable `.msproj.tar` bundle |
| `medical project inspect-export --export <id> --json` | `project.inspectExport` | Inspect a committed project export bundle |
| `medical project import <bundlePath> [--project-name <name>] [--duplicate-strategy <s...>] --idempotency-key <k> --json` | `project.import` | Offline-verify and import a `.msproj.tar` bundle into a fresh local project |
| `medical project provenance [projectId] --json` | `project.inspectImportProvenance` | Inspect durable import provenance lineage and local vs source approval status |
| `medical project verify-bundle <bundlePath> --json` | *(offline)* | Verify `.msproj.tar` integrity 100% offline (zero Core server required) |
| `medical study import --path <dicomDir> \| --upload <id> [--wait] --idempotency-key <k> --json` | `study.import` | Import a single-frame CT DICOM series |
| `medical segmentation import --volume <v@r> (--path <seg.dcm> \| --upload <id>) [--fractional-threshold <0..1>] [--wait] --idempotency-key <k> --json` | `segmentation.import` | Import a multi-frame DICOM SEG (`BINARY`, `LABELMAP`, or `FRACTIONAL` with mandatory explicit `--fractional-threshold`); alias `medical seg import` |
| `medical nifti inspect (--path <file> \| --upload <id>) [--file <name>] [--reference-volume <v@r>] --json` | `nifti.inspectHeader` | Inspect NIfTI header, qform/sform selection, and spatial calibration diagnostics |
| `medical nifti import-volume (--path <file> \| --upload <id>) [--file <name>] [--name <n>] [--modality <MR\|CT\|OT>] [--intensity-unit <u>] [--wait] --idempotency-key <k> --json` | `nifti.importVolume` | Import `.nii`/`.nii.gz` volume with `cal_min`/`cal_max` & center-50% 2%–98% robust `displayWindow` (rejects sheared affines & 4D temporal NIfTI fail-closed) |
| `medical nifti import-mask --reference-volume <v@r> (--path <p> \| --upload <id>) --segment <id=label[:file[:val]]> [--wait] --idempotency-key <k> --json` | `nifti.importMask` | Import reference NIfTI label mask(s) bound to a pinned reference volume |

## 3. Multi-Scale & Composite Observation

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical observation bundle --volume <v@r> [--segmentation <s@r>] [--comment <id>] [--anchor-lps <x,y,z>] [--items-json <json>\|--items-file <f>] [--max-frames <n>] [--max-pixels <n>] [--max-bytes <n>] [--max-elapsed-ms <n>] [--fill-in-for <bundleId>] [--run <id>] --json` | `observation.bundle` | Read-only composite bundle on shared pinned revisions; supports `image.overview`, `image.montage`, `image.crop`, `image.slice`, `image.sample`, `segmentation.overlay`, `segmentation.inspect`, `spatial.volume`, `history.diff` |
| `medical image overview --volume <v@r> [--segmentation <s@r>] [--plane axial\|coronal\|sagittal] [--downsample <n>] [--stride <n>] [--run <id>] --json` | `image.overview` | Multi-scale overview + segment bounding boxes (not write-eligible alone) |
| `medical image montage --volume <v@r> [--segmentation <s@r>] --plane axial --slices <z1,z2,...> [--columns <n>] [--rows <n>] [--run <id>] --json` | `image.montage` | Ordered multi-slice grid with per-tile LPS mapping & missing-frame flags |
| `medical image crop --volume <v@r> --plane axial --anchor-lps <x,y,z> --size-px <w,h> [--orthogonal] [--run <id>] --json` | `image.crop` | Native-resolution ROI crop with optional 3-plane orthogonal views |
| `medical image slice --volume <v@r> --plane axial --index <z> [--ww <n>] [--wl <n>] [--run <id>] --json` | `image.slice` | Single orthogonal slice with exact LPS affine mapping (0-based `--index`, HU `--ww`/`--wl`) |
| `medical image sample --volume <v@r> [--point-lps <x,y,z>] [--voxel <x,y,z>] [--roi <x0,x1,y0,y1,z0,z1>] [--run <id>] --json` | `image.sample` | Calibrated physical intensity (HU) independent of display W/L; repeatable `--point-lps` and `--voxel` |
| `medical segmentation inspect --segmentation <s@r> --json` | `segmentation.inspect` | Segment metadata, voxel counts, digests, overlap summary, `approvedHead` |
| `medical segmentation overlay --volume <v@r> --segmentation <s@r> --plane axial --index <z> [--segments <id1,id2>] [--opacity <0..1>] [--run <id>] --json` | `segmentation.overlay` | Lossless RGB volume + mask overlay PNG with LPS back-projection |

## 4. Spatial Geometry, Measurement, Boolean & Surface Operations

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical annotation create-point --label <name> --point-lps <x,y,z> (--reference <art@rev> \| --frame-id <f>) [--segment <id>] [--local-point <x,y,z> --local-cs RAS\|LPS] --idempotency-key <k> --json` | `annotation.createPoint` | Save a reproducible patient-LPS 3D point landmark (mm) anchored to a pinned artifact/frame |
| `medical spatial distance --definition point-to-point --point-a <ann@r\|x,y,z> --point-b <ann@r\|x,y,z> [--frame-id <f>] [--reject-stale] [--no-wait] --idempotency-key <k> --json` | `spatial.distance` | Euclidean 3D LPS point-to-point distance (mm); also supports `--definition surface-to-surface --mesh-a <m@r> --mesh-b <m@r> [--approximation-mode exact-continuous-triangle\|vertex-sampled-approx]` |
| `medical spatial inspect-distance --measurement <measId>@<rev> --json` | `spatial.inspectDistance` | Inspect a pinned distance measurement artifact, endpoints, provenance, and live staleness |
| `medical spatial volume --segmentation <s@r> [--segment <id>] [--wait] --json` | `spatial.volume` | Async derived volume artifact (`voxelCount`, `volumeMm3`, `volumeMl`) |
| `medical spatial reconstruct --segmentation <s@r> --segment <id> [--role formal\|preview] [--smooth <n>] [--pass-band <f>] [--decimate <f>] [--no-wait] --idempotency-key <k> --json` | `spatial.reconstruct` | Reconstruct patient-LPS VTK Flying Edges 3D surface mesh |
| `medical spatial inspect-mesh --mesh <m@r> --json` | `spatial.inspectMesh` | Inspect pinned 3D mesh geometry, simplification metrics, and historical status |
| `medical spatial compare-grids --source <a@r> --target <b@r> [--tolerance-mm <f>] --json` | `spatial.compareGrids` | Compare two resources' frames and regular grids with explainable diffs |
| `medical spatial transform-point --points "<x,y,z;...>" (--source <a@r> --target <b@r> \| --source-frame <f> --target-frame <f>) (--registration <reg@r> \| --matrix <16-csv>) [--direction source-to-target\|target-to-source] --json` | `spatial.transformPoint` | Explicit affine point transform in LPS mm with inverse check (supports persisted `registration` artifacts) |
| `medical spatial resample --source <a@r> --target-grid <b@r> [--registration <reg@r>] [--interpolation linear\|nearest] [--no-wait] --idempotency-key <k> --json` | `spatial.resample` | Explicitly resample a volume or binary segmentation onto a target grid (supports persisted `registration` artifacts) |
| `medical spatial split-by-plane --segmentation <s@r> --segment <id> --origin <x,y,z> --normal <nx,ny,nz> [--frame-id <f>] [--on-plane-side positive\|negative] [--output-mode derived-segmentation\|draft-segment] [--positive-label <l>] [--negative-label <l>] [--no-wait] --idempotency-key <k> --json` | `spatial.splitByPlane` | Split binary mask along an LPS plane into complementary halves with conservation report and volumes |
| `medical segmentation union\|intersect\|subtract --left <s@r>:<segId> --right <s@r>:<segId> [--output-mode ...] --idempotency-key <k> --json` | `segmentation.union` / `intersect` / `subtract` | Binary set operations on same-grid segments |
| `medical segmentation components --segmentation <s@r> --segment <id> [--connectivity 6-face\|18-edge\|26-corner] [--min-voxels <n>] [--wait] --json` | `segmentation.components` | 3D connected component labeling |
| `medical segmentation morphology (--draft <id> --expected-revision <n> \| --segmentation <s@r>) --segment <id> --op dilate\|erode\|open\|close\|fillHoles [--radius-mm <mm>] [--fill-holes-mode 3d\|per-slice-axial] [--roi <x0,x1,y0,y1,z0,z1>] [--comment-grant <id>] --idempotency-key <k> --json` | `segmentation.morphology` | Physical-mm SDF morphology (`SignedMaurerDistanceMap`) & hole filling with strict `roiIjk` clipping |
| `medical segmentation filter-islands (--draft <id> --expected-revision <n> \| --segmentation <s@r>) --segment <id> --mode keep-largest\|keep-top-k\|min-volume-mm3 [--top-k <n>] [--min-volume-mm3 <v>] [--connectivity 6\|18\|26] [--roi <x0,x1,y0,y1,z0,z1>] [--comment-grant <id>] --idempotency-key <k> --json` | `segmentation.filterIslands` | Filter 3D connected components inside optional ROI and commit to draft or derived segmentation |
| `medical segmentation interpolate (--draft <id> --expected-revision <n> \| --segmentation <s@r>) --segment <id> [--axis z\|y\|x] [--key-slices <k1,k2,...>] [--roi <x0,x1,y0,y1,z0,z1>] [--comment-grant <id>] --idempotency-key <k> --json` | `segmentation.interpolate` | Centroid-aligned 2D SDF sparse key-slice interpolation preserving drawn key slices bit-for-bit |
| `medical segmentation region-grow --volume <v@r> (--draft <id> --expected-revision <n> \| --segmentation <s@r>) --segment <id> --seeds "<x,y,z;...>" --method connected-threshold\|confidence-connected [--lower <n> --upper <n> \| --multiplier <f> --iterations <n>] --max-radius-mm <mm> --max-growth-voxels <n> [--roi <x0,x1,y0,y1,z0,z1>] [--comment-grant <id>] --idempotency-key <k> --json` | `segmentation.regionGrow` | Bounded 3D region growing with mandatory physical radius envelope and voxel leak-protection fuse |
| `medical spatial register --fixed <v@r> --moving <v@r> [--transform-type rigid\|affine] [--histogram-bins <n>] [--max-iterations <n>] [--no-wait] --idempotency-key <k> --json` | `spatial.register` | Multi-resolution Mattes MI rigid/affine registration persisting an immutable `registration` artifact with invertible LPS 4×4 matrices |
| `medical spatial import-flirt --fixed <v@r> --moving <v@r> --matrix <path\|json> [--transform-type rigid\|affine] [--name <n>] [--artifact-id <id>] --idempotency-key <k> --json` | `spatial.importFlirtRegistration` | Pure-NumPy FSL `FLIRT -> LPS` 4×4 converter handling individual radiological/neurological handedness and persisting an immutable `registration` artifact |
| `medical vascular territory --segmentation <s@r> --organ <segId> --vessels <id1,id2,...> [--compute-centerline --centerline-endpoints "<x1,y1,z1;x2,y2,z2>" [--centerline-segment <id>]] [--no-wait] --idempotency-key <k> --json` | `vascular.territory` | Physical-mm masked Voronoi territory partitioning (exact volume conservation) & optional medial-ridge Dijkstra centerline |

## 5. Scoped Drafting, ROI-Bounded Editing & Diff

All mutation commands require an `edit` grant (or unscoped write principal) and an explicit `--idempotency-key`.

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical draft create --from <s@r> [--draft-id <id>] [--comment-grant <id>] --idempotency-key <k> --json` | `draft.create` | Opens independent draft pinned to baseline; never touches `approvedHead` |
| `medical draft inspect --draft <id> --json` | `draft.inspect` | Inspect current head, edit history, totals, receipts, `approvedHead` |
| `medical draft list [--artifact <segId>] [--status open\|submitted\|closed] --json` | `draft.list` | List drafts in project |
| `medical draft stroke --draft <id> --expected-head <s@r> --segment <segId> --op paint\|erase --plane axial\|coronal\|sagittal --slice <n> --points "<x,y,z;...>" --radius-mm <mm> [--roi <x0,x1,y0,y1,z0,z1>] [--expected-frame-id <f>] [--comment-grant <id>] --idempotency-key <k> --json` | `annotation.applyStroke` | Physical-mm stroke strictly validated against `roiIjk` & `allowedSegments`; returns auto-attached `verificationEvidence` |
| `medical draft contour --draft <id> --expected-head <s@r> --segment <segId> --action fill\|erase\|scissors-keep-inside\|scissors-cut-inside --plane axial --slice <n> --polygon "<x,y,z;...>" --normal <nx,ny,nz> [--roi <x0,x1,y0,y1,z0,z1>] [--comment-grant <id>] --idempotency-key <k> --json` | `annotation.applyContour` | Closed coplanar vector contour with overlap or mutex policy |
| `medical draft apply-patch --draft <id> --expected-head <s@r> --segment <segId> --bbox <x0,x1,y0,y1,z0,z1> --before-sha256 <sha> --encoding rle-xor\|bitmap-xor --payload-b64 <b64> [--roi <x0,x1,y0,y1,z0,z1>] [--comment-grant <id>] --idempotency-key <k> --json` | `segmentation.applyPatch` | Local binary XOR patch with pre-value digest verification |
| `medical draft undo --draft <id> --expected-head <s@r> --idempotency-key <k> --json` | `draft.undo` | Auditable undo into a new child revision |
| `medical draft redo --draft <id> --expected-head <s@r> --idempotency-key <k> --json` | `draft.redo` | Branch-safe redo into a new child revision |
| `medical history diff --from <s@r1> --to <s@r2> --json` | `history.diff` | Exact per-segment voxel delta, volume delta, and changed slices |

## 6. Specialized Medical AI, External Algorithms, Isolated Python Execution, Scenes & Exports

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical ai list-models [--json]` | `ai.listModels` | Lists specialized AI models (incl. Dataset 591 `liver_lesions`), composite dataset weight status, license tags, GPU/VRAM telemetry, and sanitized workspace config (zero local paths) |
| `medical ai configure [--default-model <id>] [--backend <id>] [--device auto\|gpu\|cpu] [--gpu-concurrency <1..4>] [--auto-reconstruct-3d] [--model-endpoint <url>] [--input <json\|@file>] --idempotency-key <k> --json` | `ai.configureModels` | Persists workspace AI presets, display aliases, and GPU concurrency limit (`1..4`) in SQLite v12 `ai_model_configs` |
| `medical ai prepare-weights --model <id> [--verify-only] [--no-wait] --idempotency-key <k> --json` | `ai.prepareWeights` | Cancellable persistent Core Job preparing and SHA-256 verifying all required dataset weights with per-model mutex |
| `medical ai run --volume <v@r> --model <id> [--backend <id>] [--device auto\|gpu\|cpu] [--fallback-to-cpu] [--result-type derived-segmentation-set\|derived-segmentation\|local-mask-draft] [--draft <id> --expected-head <s@r> --segment <id>] [--auto-reconstruct-3d] [--run <runId>] [--no-wait] --idempotency-key <k> --json` | `ai.runSegmentation` | Core-governed AI segmentation with GPU mutex, process-tree cancel, CUDA OOM `LIMIT_EXCEEDED`/CPU fallback, atomic multi-segment `algorithm.submitResult`, and legal 0-voxel empty prediction support |
| `medical module list [--json]` | *(offline)* | List registered on-demand specialty study modules from `@medical-spatial/study-modules` (zero Core server required) |
| `medical module run liver.remnant-ab --project <id> --volume <v@r> (--input <file\|json> \| --spec-json <json> \| --segmentation <s@r> --whole-liver <ids> --reference-remnant <ids> [--lesions <ids>] --origin <x,y,z> --normal <nx,ny,nz> [--remnant-side positive\|negative]) [--swap-ab] [--no-persist] --json` | `module.run.liver.remnant-ab` | Run hepatic remnant A/B comparison composing public Core spatial ops (`segmentation.union`/`intersect`, `spatial.splitByPlane`, `spatial.volume`) and persisting a `StudyModuleRunRecord` (`derived-measurement`); see [`references/liver-planning.md`](liver-planning.md) |
| `medical module runs [--module <id>] [--volume <vId\|v@r>] [--limit <n>] --json` | `module.runs` | Reload persisted `StudyModuleRunRecord` artifacts in the active project |
| `medical algorithm read-roi --volume <v@r> --roi <x0,x1,y0,y1,z0,z1> [--segmentation <s@r>] [--segment <id>] [--no-volume-data] --json` | `algorithm.readRoiInput` | Read authorized ROI subvolume + optional mask with offset, affine, and SHA-256 digests |
| `medical algorithm submit-result (--input <json\|@file> \| --upload <id> --file-name <f> --result-type local-mask-draft\|derived-segmentation\|derived-segmentation-set\|derived-measurement --algorithm-name <n> --algorithm-version <v> --environment <e> --source-volume <v@r> --source-volume-digest <sha>) --idempotency-key <k> --json` | `algorithm.submitResult` | Validate and atomically publish externally computed uploaded mask(s) (1..64 segments, legal empty predictions) or measurement as unapproved candidate |
| `medical algorithm inspect-result --artifact <a@r> --json` | `algorithm.inspectResult` | Inspect declared vs Core-measured algorithm provenance and approval state |
| `medical exec availability --json` | `exec.getAvailability` | Check isolated Python research executor availability & sandbox kind |
| `medical exec request --run <runId> --purpose <text> (--code <src> \| --code-file <f>) --env-lock-json <json> --input-scope-json <json> --expected-outputs-json <json> [--budget-json <json>] --idempotency-key <k> --json` | `exec.requestAuthorization` | Request cryptographically bound single-use Python Execution Authorization Card |
| `medical exec inspect <authorizationId> --json` | `exec.inspectAuthorization` | Inspect authorization card, binding digest, human decision, and execution receipt |
| `medical exec list [--run <id>] [--status pending\|approved\|rejected\|consumed] --json` | `exec.listAuthorizations` | List Python Execution Authorization Cards in project |
| `medical exec run <authorizationId> [--binding-digest <sha>] --idempotency-key <k> --json` | `exec.run` | Consume a human-approved single-use card (`exec decide` is strictly human-only) |
| `medical exec cancel <authorizationId> [--reason <text>] --json` | `exec.cancel` | Cancel an active Python execution job |
| `medical scene save --input <json\|@file> --idempotency-key <k> --json` | `scene.save` | Save presentation scene artifact separately from medical revisions |
| `medical scene inspect --scene <sceneId>@<rev> --json` | `scene.inspect` | Inspect viewport state and verify medical digest parity |
| `medical scene list [--volume <v@r>] [--limit <n>] --json` | `scene.list` | List saved presentation scenes in project |
| `medical export nifti --segmentation <s@r> [--out-dir <dir>] [--compression gzip\|none] [--nifti-version nifti-1\|nifti-2] [--no-wait] --idempotency-key <k> --json` | `export.nifti` | Export pinned segmentation as per-object NIfTI masks + label manifest |
| `medical export volume-nifti --volume <v@r> [--gzip\|--no-gzip\|--compression gzip\|none] [--nifti-version nifti-1\|nifti-2] [--out <file>\|--out-dir <dir>] [--no-wait] --idempotency-key <k> --json` | `export.volumeNifti` | Export pinned scalar volume as lossless NIfTI (`.nii`/`.nii.gz`) with exact LPS→RAS+ `sform`/`qform` and optional SHA-256-verified download |
| `medical export seg --segmentation <s@r> [--out-dir <dir>] [--series-description <t>] [--no-wait] --idempotency-key <k> --json` | `export.seg` | Export pinned segmentation as verified multi-frame DICOM BINARY SEG |
| `medical export mesh --mesh <m@r> [--out-dir <dir>] [--no-wait] --idempotency-key <k> --json` | `export.mesh` | Export pinned formal 3D VTP surface with spatial & simplification metadata |
| `medical export inspect --export <exportId> --json` | `export.inspect` | Inspect committed export bundle, manifest, approval status, and asset refs |

## 7. Verification, Review Submission, Comment Reply & Research Runs

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical observation bundle --mode verification --volume <v@r> --segmentation <cand@r> --baseline <base@r> --draft <id> [--comment <id>] [--fill-in-for <bundleId>] [--verification-pillars <p1,p2>] [--run <id>] --json` | `observation.bundle` | Generates/fills 4-pillar `verificationEvidence` (`changeScope`, `spatialMapping`, `integrity`, `boundaryCheck`) |
| `medical review validate --candidate <s@r> [--draft <id>] --json` | `review.validateCandidate` | Required independent spatial/CAS/mask-digest/pending-job validation report (`validationId`) |
| `medical draft submit-review --draft <id> --candidate <s@r> --validation <valId> --verification-id <verId> --require-verification [--comment-grant <id>] [--note <text>] --idempotency-key <k> --json` | `draft.submitReview` | Freezes candidate into immutable pending `ReviewRequest` (blocks `422` if incomplete, `409` if stale) |
| `medical comment reply --comment <id> --delivery <id> --session <id> --comment-grant <id> --message <text> [--candidate <s@r>] [--review <reviewId>] [--observations <o1,o2>] [--evidence-json <json>] [--no-change-needed] --idempotency-key <k> --json` | `comment.reply` | In-place auditable reply (`--candidate`/`--review` forbidden under `ask` grant) |
| `medical run create --title <t> --input-rev <role=id@rev> [--comment <id>] [--delivery <id>] [--comment-grant <id>] [--max-steps <n>] [--max-observations <n>] --idempotency-key <k> --json` | `run.create` | Pin Research Run inputs, comment binding, and budget |
| `medical run record-step --run <id> --op <opId> [--step-status succeeded\|failed\|cancelled] [--error-code <code>] [--error-message <msg>] [--review <id>] --idempotency-key <k> --json` | `run.recordStep` | Append monotonic step or diagnostic failure event |
| `medical run inspect --run <id> [--after-seq <n>] --json` | `run.inspect` | Authoritative run snapshot, events, linked reviews & jobs |
| `medical run events --run <id> --rest-list [--after-seq <n>] --json` | `run.listEvents` | Catch-up monotonic event list after disconnect/restart |
| `medical run complete --run <id> --status completed\|completed_no_changes\|partial_failure\|failed --reason <text> --idempotency-key <k> --json` | `run.complete` | Terminalize run (never mutates `approvedHead`) |
| `medical run archive --run <id> [--reason <text>] --idempotency-key <k> --json` | `run.archive` | Persist immutable archive manifest & retention pins |
| `medical run replay --run <id> --json` | `run.replay` | Strictly read-only replay (`0` medical writes, `0` code executions) |

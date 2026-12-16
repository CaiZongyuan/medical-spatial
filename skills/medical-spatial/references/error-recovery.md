# Medical Spatial CLI Error-Recovery Playbook

When invoked with `--json`, any failure prints `{ "ok": false, "operationId": "...", "error": { "code", "message", "details", "retryable", "suggestions" } }` to stdout and a one-line diagnostic to stderr, then exits with a deterministic code.

## CLI Exit Code Map

| Exit Code | Error Codes | Category |
| --- | --- | --- |
| `0` | — | Success (including idempotent replay `replayed: true`) |
| `2` | `INVALID_ARGUMENT`, `UNSUPPORTED_OPERATION` | Malformed flag, invalid JSON, or unsupported op |
| `3` | `UNAUTHORIZED`, `PERMISSION_DENIED` | Auth, grant intent, ROI boundary, human-only review, remote host blocked |
| `4` | `RESOURCE_NOT_FOUND`, `CORRUPT_ASSET`, `MISSING_EXPORT_DEPENDENCY`, `VERIFICATION_EVIDENCE_INCOMPLETE` | Missing resource or incomplete 4-pillar verification gate |
| `5` | `IDEMPOTENCY_CONFLICT`, `DUPLICATE_IMPORT_SOURCE`, `REVISION_CONFLICT`, `STALE_OBSERVATION`, `VERIFICATION_EVIDENCE_STALE`, `SERVICE_LOCK_CONFLICT`, `SERVICE_PROTOCOL_INCOMPATIBLE` | Stale baseline/head/verification, delivery race/reassignment, or idempotency mismatch |
| `6` | `UNSUPPORTED_SCHEMA_VERSION`, `UNSUPPORTED_FORMAT`, `SPATIAL_MISMATCH` | Frame/grid mismatch or non-coplanar geometry |
| `7` | `LIMIT_EXCEEDED`, `INSUFFICIENT_EXPORT_CAPACITY`, `WORKER_FAILED`, `WORKER_UNAVAILABLE`, `WORKER_PROTOCOL_MISMATCH`, `UI_SESSION_UNAVAILABLE`, `CANCELLED`, `SERVICE_UNREACHABLE` | Budget exceeded, transient worker/service unavailability, or cancelled |
| `1` | `INTERNAL_ERROR` | Unexpected server/CLI fault |

## Recovery Actions by Error Code & `details.reason`

| Error Code / `details.reason` | Exit | Root Cause | Recovery Procedure |
| --- | --- | --- | --- |
| `REVISION_CONFLICT` / `STALE_COMMENT_BASELINE` | `5` | `approvedHead` advanced after the comment grant was issued, or draft base differs from grant target. | Stop editing immediately. Run `medical comment inspect --comment <id> --json`, record a diagnostic step on the Research Run (`medical run record-step --step-status failed --error-code REVISION_CONFLICT`), post a reply informing the clinician to re-confirm on the current `approvedHead`, complete and archive the run. |
| `PERMISSION_DENIED` / `STROKE_OUT_OF_ROI` or `OUT_OF_ROI_BOUNDS` | `3` | Stroke, contour, patch, or algorithm output touched voxel(s) outside the grant's authorized `roiIjk` or slice polygon. | Zero voxels were written. Read `error.details.roiIjk`, clip coordinates/radius strictly inside `roiIjk`, and retry with a **new** `--idempotency-key`. If the defect truly extends outside the ROI, reply explaining the boundary limit without editing outside it. |
| `VERIFICATION_EVIDENCE_INCOMPLETE` (HTTP `422`) | `4` | One or more of the 4 pillars (`changeScope`, `spatialMapping`, `integrity`, `boundaryCheck`) is missing or failed. | Inspect `error.details.missingVerificationItems`, `failedVerificationItems`, and `fillInSpec`. If missing due to partial failure, run `medical observation bundle --mode verification --fill-in-for <bundleId> --verification-pillars <missing> ...`, then retry `draft submit-review` with the complete `verificationId`. If `boundaryCheck` failed, undo/fix the draft before re-verifying. |
| `VERIFICATION_EVIDENCE_STALE` (HTTP `409`) | `5` | Candidate revision, digest, baseline, or draft changed after verification ran (`CANDIDATE_REVISION_CHANGED`, `CANDIDATE_DIGEST_MISMATCH`, `BASELINE_REVISION_CHANGED`, `DRAFT_MISMATCH`). | Re-run a full `medical observation bundle --mode verification` pinned to the latest candidate revision `<segId>@<headRev>` and resubmit `draft submit-review` with the new `verificationId`. |
| `LIMIT_EXCEEDED` | `7` | Observation budget (`maxObservations`, `maxObservationFrames`, `maxObservationPixels`, `bundleBudget`) or `image.sample` point limit exceeded. | Inspect `error.details` for remaining budget and narrowing guidance. Reduce montage slice count, shrink crop `sizePx`, increase `downsampleFactor` for context views, or batch sample points within the limit. |
| `REVISION_CONFLICT` / `DELIVERY_ALREADY_CLAIMED` or `DELIVERY_SESSION_MISMATCH` | `5` | Another session already claimed the delivery, or a human/host reassigned the delivery to a new session. | Do not force-write. Run `medical comment inspect-delivery --delivery <id> --json` to confirm ownership; if owned by another session, abort cleanly with zero duplicate writes. |
| `PERMISSION_DENIED` / `HUMAN_REVIEWER_REQUIRED` | `3` | Non-human principal attempted `review.approve`, `review.reject`, or `review.setPolicy`. | Never retry approval as an agent. Ensure the candidate is submitted via `draft submit-review` and linked in `comment reply` so an authenticated human clinician can adjudicate. |
| `PERMISSION_DENIED` / `COMMENT_INTENT_WRITE_FORBIDDEN` | `3` | `ask`-intent grant attempted a draft/mask write or attached `--candidate`/`--review` to `comment reply`. | Switch to read-only completion: post a grounded `medical comment reply --no-change-needed` (no `--candidate`/`--review`), complete and archive the run. |
| `PERMISSION_DENIED` / `SEGMENT_NOT_AUTHORIZED`, `CROSS_PROJECT_*`, `COMMENT_GRANT_INACTIVE` | `3` | Target segment/artifact is outside principal/grant scope, or grant was revoked/cancelled. | Verify authorized targets via `medical comment inspect --comment <id> --json`. If grant is inactive/revoked, terminate cleanly without writing. |
| `PERMISSION_DENIED` / `DISALLOWED_REMOTE_HOST` | `3` | CLI URL points to a non-loopback host. | Point `--url` / `MS_SERVICE_URL` strictly to the local Core loopback endpoint (`http://127.0.0.1:<port>`). Never send clinical data to external hosts. |
| `REVISION_CONFLICT` (draft `expectedHead` mismatch) | `5` | Draft advanced since last read. | Run `medical draft inspect --draft <id> --json` to read live `head`, re-evaluate before editing, and retry with updated `--expected-head` and a new `--idempotency-key`. |
| `IDEMPOTENCY_CONFLICT` | `5` | Same `--idempotency-key` was reused with a different canonical request payload. | If retrying the exact prior request, resend the exact same parameters. If parameters intentionally changed (e.g., after clipping ROI), generate a fresh `--idempotency-key`. |
| `STALE_OBSERVATION` | `5` | Write grounded on a stale revision, downsampled overview, or missing frame. | Capture a fresh native-resolution `image.crop` (or `observation.bundle`) on the current pinned revision before editing. |
| `SERVICE_UNREACHABLE` / `WORKER_UNAVAILABLE` | `7` | Core service restarted or worker is temporarily unavailable (`retryable: true`). | Poll `medical health --json` until healthy, then recover exact progress via `medical run inspect --run <id> --json` and `medical draft inspect --draft <id> --json` and resume using idempotent writes. |

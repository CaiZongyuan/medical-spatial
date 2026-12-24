import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import type {
  AppliedMigration,
  SqliteConfigSnapshot,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"

export const CURRENT_STORE_SCHEMA_VERSION = 12 as const
export const SQLITE_BUSY_TIMEOUT_MS = 5000 as const

export interface MigrationDefinition {
  readonly version: number
  readonly name: string
  readonly sql: string
  readonly requiresForeignKeysOff?: boolean
}

const V1_CORE_BASELINE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  latest_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revisions (
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_revision INTEGER,
  spatial_json TEXT,
  payload_json TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, revision),
  FOREIGN KEY (artifact_id, parent_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS assets (
  asset_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revision_assets (
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  role TEXT NOT NULL,
  asset_id TEXT NOT NULL REFERENCES assets(asset_id),
  media_type TEXT NOT NULL,
  PRIMARY KEY (artifact_id, revision, role, asset_id),
  FOREIGN KEY (artifact_id, revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS source_edges (
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  source_artifact_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL,
  relation TEXT NOT NULL DEFAULT 'derived-from',
  PRIMARY KEY (artifact_id, revision, source_artifact_id, source_revision, relation),
  FOREIGN KEY (artifact_id, revision) REFERENCES revisions(artifact_id, revision),
  FOREIGN KEY (source_artifact_id, source_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  actor_id TEXT NOT NULL,
  operation_name TEXT NOT NULL,
  operation_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
  artifact_id TEXT,
  artifact_revision INTEGER,
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  UNIQUE (workspace_id, project_id, actor_id, operation_name, idempotency_key),
  FOREIGN KEY (artifact_id, artifact_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  operation_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'validating', 'cancelling', 'succeeded', 'failed', 'cancelled')),
  staging_op_id TEXT,
  pinned_assets_json TEXT NOT NULL DEFAULT '[]',
  input_json TEXT,
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_asset_pins (
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(asset_id),
  PRIMARY KEY (job_id, asset_id)
);

CREATE TABLE IF NOT EXISTS drafts (
  draft_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
  base_revision INTEGER NOT NULL,
  base_approved_revision INTEGER,
  head_revision INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'submitted', 'closed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (artifact_id, base_revision) REFERENCES revisions(artifact_id, revision),
  FOREIGN KEY (artifact_id, head_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS review_requests (
  review_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  draft_id TEXT NOT NULL REFERENCES drafts(draft_id),
  artifact_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  base_approved_revision INTEGER,
  candidate_revision INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  validation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (artifact_id, candidate_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS review_events (
  event_id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES review_requests(review_id),
  actor_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('submitted', 'approved', 'rejected')),
  reason TEXT,
  validation_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  project_id TEXT,
  event_type TEXT NOT NULL,
  operation_id TEXT,
  artifact_id TEXT,
  artifact_revision INTEGER,
  actor_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approved_heads (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts(artifact_id),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  approved_revision INTEGER NOT NULL,
  review_id TEXT REFERENCES review_requests(review_id),
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  FOREIGN KEY (artifact_id, approved_revision) REFERENCES revisions(artifact_id, revision)
);
`

const V2_BACKUP_PINS_AND_RESTORE_LINEAGE_SQL = `
CREATE TABLE IF NOT EXISTS backup_pins (
  pin_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  backup_id TEXT NOT NULL,
  asset_id TEXT NOT NULL REFERENCES assets(asset_id),
  created_at TEXT NOT NULL,
  expires_at TEXT
);

ALTER TABLE assets ADD COLUMN verified_at TEXT;

ALTER TABLE revisions ADD COLUMN restored_from_artifact_id TEXT;
ALTER TABLE revisions ADD COLUMN restored_from_revision INTEGER;

CREATE INDEX IF NOT EXISTS idx_backup_pins_asset ON backup_pins(asset_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_events_workspace_seq ON events(workspace_id, sequence);
CREATE INDEX IF NOT EXISTS idx_events_project_seq ON events(project_id, sequence);
CREATE INDEX IF NOT EXISTS idx_revisions_project ON revisions(project_id, artifact_id, revision);
`

const V3_JOBS_OPERATION_LIFECYCLE_SQL = `
ALTER TABLE jobs ADD COLUMN actor_id TEXT NOT NULL DEFAULT 'system';
ALTER TABLE jobs ADD COLUMN operation_version TEXT NOT NULL DEFAULT '1.0.0';
ALTER TABLE jobs ADD COLUMN idempotency_key TEXT;
ALTER TABLE jobs ADD COLUMN input_hash TEXT;
ALTER TABLE jobs ADD COLUMN progress_json TEXT;
ALTER TABLE jobs ADD COLUMN operation_id TEXT;
ALTER TABLE jobs ADD COLUMN receipt_json TEXT;
ALTER TABLE jobs ADD COLUMN completed_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idempotency
  ON jobs(workspace_id, project_id, actor_id, operation_name, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_workspace_updated
  ON jobs(workspace_id, updated_at DESC);
`

const V4_WORKSPACE_SCOPED_OPERATIONS_SQL = `
CREATE TABLE operations_v4 (
  operation_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  project_id TEXT REFERENCES projects(project_id),
  actor_id TEXT NOT NULL,
  operation_name TEXT NOT NULL,
  operation_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
  artifact_id TEXT,
  artifact_revision INTEGER,
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  UNIQUE (workspace_id, scope_key, actor_id, operation_name, idempotency_key),
  FOREIGN KEY (artifact_id, artifact_revision) REFERENCES revisions(artifact_id, revision)
);

INSERT INTO operations_v4 (
  operation_id, workspace_id, scope_key, project_id, actor_id, operation_name, operation_version,
  idempotency_key, input_hash, status, artifact_id, artifact_revision,
  result_json, error_json, created_at, completed_at
)
SELECT
  operation_id, workspace_id, project_id, project_id, actor_id, operation_name, operation_version,
  idempotency_key, input_hash, status, artifact_id, artifact_revision,
  result_json, error_json, created_at, completed_at
FROM operations;

DROP TABLE operations;
ALTER TABLE operations_v4 RENAME TO operations;

CREATE INDEX IF NOT EXISTS idx_operations_workspace_project
  ON operations(workspace_id, project_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_workspace_project_kind_order
  ON artifacts(workspace_id, project_id, kind, created_at, artifact_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_workspace_order
  ON artifacts(workspace_id, created_at, artifact_id);
`

const V5_SPATIAL_COMMENTS_AND_GRANTS_SQL = `
CREATE TABLE IF NOT EXISTS comments (
  comment_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  volume_artifact_id TEXT NOT NULL,
  volume_revision INTEGER NOT NULL,
  target_artifact_id TEXT,
  target_revision INTEGER,
  segment_ids_json TEXT NOT NULL DEFAULT '[]',
  frame_id TEXT NOT NULL,
  anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('point', 'sliceROI')),
  anchor_json TEXT NOT NULL,
  observation_json TEXT,
  message TEXT NOT NULL,
  author_id TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT 'note' CHECK (intent IN ('note', 'ask', 'edit')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolved_by TEXT,
  resolved_at TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (volume_artifact_id, volume_revision) REFERENCES revisions(artifact_id, revision),
  FOREIGN KEY (target_artifact_id, target_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS comment_grants (
  grant_id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  comment_id TEXT NOT NULL REFERENCES comments(comment_id),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  intent TEXT NOT NULL CHECK (intent IN ('ask', 'edit')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'completed')),
  delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'claimed', 'replied', 'cancelled')),
  target_session_id TEXT,
  granted_by TEXT NOT NULL,
  target_artifact_id TEXT,
  target_revision INTEGER,
  base_approved_artifact_id TEXT,
  base_approved_revision INTEGER,
  allowed_segments_json TEXT NOT NULL DEFAULT '[]',
  roi_ijk_json TEXT,
  roi_bounds_lps_json TEXT,
  roi_polygon_json TEXT,
  allowed_operations_json TEXT NOT NULL DEFAULT '[]',
  allow_mask_write INTEGER NOT NULL DEFAULT 0 CHECK (allow_mask_write IN (0, 1)),
  allow_draft_create INTEGER NOT NULL DEFAULT 0 CHECK (allow_draft_create IN (0, 1)),
  allow_submit_review INTEGER NOT NULL DEFAULT 0 CHECK (allow_submit_review IN (0, 1)),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (target_artifact_id, target_revision) REFERENCES revisions(artifact_id, revision),
  FOREIGN KEY (base_approved_artifact_id, base_approved_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS comment_replies (
  reply_id TEXT PRIMARY KEY,
  comment_id TEXT NOT NULL REFERENCES comments(comment_id),
  grant_id TEXT REFERENCES comment_grants(grant_id),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  author_id TEXT NOT NULL,
  message TEXT NOT NULL,
  observation_ids_json TEXT NOT NULL DEFAULT '[]',
  candidate_artifact_id TEXT,
  candidate_revision INTEGER,
  review_id TEXT REFERENCES review_requests(review_id),
  no_change_needed INTEGER NOT NULL DEFAULT 0 CHECK (no_change_needed IN (0, 1)),
  created_at TEXT NOT NULL,
  FOREIGN KEY (candidate_artifact_id, candidate_revision) REFERENCES revisions(artifact_id, revision)
);

ALTER TABLE drafts ADD COLUMN comment_grant_id TEXT REFERENCES comment_grants(grant_id);
ALTER TABLE drafts ADD COLUMN comment_id TEXT REFERENCES comments(comment_id);

CREATE INDEX IF NOT EXISTS idx_comments_project_order
  ON comments(project_id, created_at, comment_id);
CREATE INDEX IF NOT EXISTS idx_comments_project_target
  ON comments(project_id, target_artifact_id, target_revision);
CREATE INDEX IF NOT EXISTS idx_comments_project_volume
  ON comments(project_id, volume_artifact_id, volume_revision);
CREATE INDEX IF NOT EXISTS idx_comment_grants_comment
  ON comment_grants(comment_id, created_at, grant_id);
CREATE INDEX IF NOT EXISTS idx_comment_grants_project
  ON comment_grants(project_id, intent, status);
CREATE INDEX IF NOT EXISTS idx_comment_replies_comment
  ON comment_replies(comment_id, created_at, reply_id);
CREATE INDEX IF NOT EXISTS idx_drafts_comment_grant
  ON drafts(comment_grant_id);
`

const V6_COMMENT_DELIVERY_LIFECYCLE_SQL = `
ALTER TABLE comment_grants ADD COLUMN claimed_by_session_id TEXT;
ALTER TABLE comment_grants ADD COLUMN claimed_by_actor_id TEXT;
ALTER TABLE comment_grants ADD COLUMN claimed_at TEXT;
ALTER TABLE comment_grants ADD COLUMN claim_operation_id TEXT;
ALTER TABLE comment_grants ADD COLUMN replied_at TEXT;
ALTER TABLE comment_grants ADD COLUMN reply_id TEXT REFERENCES comment_replies(reply_id);
ALTER TABLE comment_grants ADD COLUMN linked_review_id TEXT REFERENCES review_requests(review_id);
ALTER TABLE comment_grants ADD COLUMN linked_evidence_refs_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE comment_grants ADD COLUMN reassigned_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE comment_grants ADD COLUMN reassigned_at TEXT;
ALTER TABLE comment_grants ADD COLUMN reassigned_by TEXT;
ALTER TABLE comment_grants ADD COLUMN previous_session_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE comment_grants ADD COLUMN cancelled_at TEXT;
ALTER TABLE comment_grants ADD COLUMN cancelled_by TEXT;
ALTER TABLE comment_grants ADD COLUMN cancel_reason TEXT;

ALTER TABLE comment_replies ADD COLUMN delivery_id TEXT REFERENCES comment_grants(delivery_id);
ALTER TABLE comment_replies ADD COLUMN evidence_refs_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE comment_replies ADD COLUMN session_id TEXT;

CREATE INDEX IF NOT EXISTS idx_comment_grants_delivery_project
  ON comment_grants(project_id, delivery_status, target_session_id);
CREATE INDEX IF NOT EXISTS idx_comment_grants_claimed_session
  ON comment_grants(project_id, claimed_by_session_id);
CREATE INDEX IF NOT EXISTS idx_comment_replies_delivery
  ON comment_replies(delivery_id, created_at, reply_id);
`

const V7_RESEARCH_RUNS_SQL = `
CREATE TABLE IF NOT EXISTS research_runs (
  run_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  title TEXT NOT NULL,
  question TEXT,
  initiator_actor_id TEXT NOT NULL,
  initiator_actor_type TEXT NOT NULL CHECK (initiator_actor_type IN ('human', 'agent', 'service')),
  status TEXT NOT NULL CHECK (status IN ('running', 'cancelling', 'completed', 'completed_no_changes', 'partial_failure', 'cancelled', 'failed')),
  terminal_reason TEXT,
  input_revisions_json TEXT NOT NULL DEFAULT '[]',
  comment_id TEXT REFERENCES comments(comment_id),
  delivery_id TEXT REFERENCES comment_grants(delivery_id),
  comment_grant_id TEXT REFERENCES comment_grants(grant_id),
  budget_json TEXT NOT NULL,
  latest_seq INTEGER NOT NULL DEFAULT 0 CHECK (latest_seq >= 0),
  steps_used INTEGER NOT NULL DEFAULT 0 CHECK (steps_used >= 0),
  observations_used INTEGER NOT NULL DEFAULT 0 CHECK (observations_used >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  cancelled_at TEXT,
  cancelled_by TEXT
);

CREATE TABLE IF NOT EXISTS research_run_events (
  event_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES research_runs(run_id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  workspace_event_seq INTEGER,
  event_kind TEXT NOT NULL CHECK (event_kind IN (
    'run.started', 'step.recorded', 'observation.recorded', 'job.linked', 'job.updated',
    'review.linked', 'review.verdict_linked', 'run.cancelling', 'run.completed', 'run.cancelled', 'run.failed'
  )),
  step_id TEXT NOT NULL,
  parent_step_id TEXT,
  operation_id TEXT NOT NULL,
  operation_version TEXT,
  step_status TEXT NOT NULL CHECK (step_status IN ('started', 'succeeded', 'partial', 'failed', 'cancelled', 'skipped')),
  actor_id TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  inputs_json TEXT NOT NULL DEFAULT '[]',
  outputs_json TEXT NOT NULL DEFAULT '[]',
  receipt_operation_id TEXT,
  job_id TEXT REFERENCES jobs(job_id),
  review_id TEXT REFERENCES review_requests(review_id),
  observation_ref_json TEXT,
  duration_ms INTEGER,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, seq)
);

CREATE TABLE IF NOT EXISTS research_run_jobs (
  run_id TEXT NOT NULL REFERENCES research_runs(run_id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(job_id),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  linked_at_seq INTEGER NOT NULL CHECK (linked_at_seq >= 1),
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, job_id)
);

CREATE TABLE IF NOT EXISTS research_run_reviews (
  run_id TEXT NOT NULL REFERENCES research_runs(run_id) ON DELETE CASCADE,
  review_id TEXT NOT NULL REFERENCES review_requests(review_id),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  linked_at_seq INTEGER NOT NULL CHECK (linked_at_seq >= 1),
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, review_id)
);

CREATE INDEX IF NOT EXISTS idx_research_runs_project_order
  ON research_runs(project_id, created_at DESC, run_id);
CREATE INDEX IF NOT EXISTS idx_research_runs_comment
  ON research_runs(project_id, comment_id);
CREATE INDEX IF NOT EXISTS idx_research_runs_grant
  ON research_runs(project_id, comment_grant_id);
CREATE INDEX IF NOT EXISTS idx_research_run_events_run_seq
  ON research_run_events(run_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_research_run_events_run_step
  ON research_run_events(run_id, step_id);
CREATE INDEX IF NOT EXISTS idx_research_run_jobs_job
  ON research_run_jobs(job_id, run_id);
CREATE INDEX IF NOT EXISTS idx_research_run_reviews_review
  ON research_run_reviews(review_id, run_id);
`

const V8_RESEARCH_RUN_ARCHIVES_SQL = `
ALTER TABLE research_runs ADD COLUMN derived_from_run_id TEXT REFERENCES research_runs(run_id);
ALTER TABLE research_runs ADD COLUMN source_manifest_artifact_id TEXT;
ALTER TABLE research_runs ADD COLUMN source_manifest_revision INTEGER;
ALTER TABLE research_runs ADD COLUMN latest_archive_artifact_id TEXT;
ALTER TABLE research_runs ADD COLUMN latest_archive_revision INTEGER;

CREATE TABLE IF NOT EXISTS research_run_archives (
  run_id TEXT NOT NULL REFERENCES research_runs(run_id) ON DELETE CASCADE,
  manifest_artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
  manifest_revision INTEGER NOT NULL CHECK (manifest_revision >= 1),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  from_sequence INTEGER NOT NULL CHECK (from_sequence >= 1),
  to_sequence INTEGER NOT NULL CHECK (to_sequence >= from_sequence),
  manifest_sha256 TEXT NOT NULL,
  archived_by TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, manifest_revision),
  FOREIGN KEY (manifest_artifact_id, manifest_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE TABLE IF NOT EXISTS asset_retention_pins (
  pin_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  run_id TEXT REFERENCES research_runs(run_id) ON DELETE CASCADE,
  manifest_artifact_id TEXT NOT NULL,
  manifest_revision INTEGER NOT NULL,
  asset_id TEXT NOT NULL REFERENCES assets(asset_id),
  source_asset_id TEXT,
  retention_policy TEXT NOT NULL DEFAULT 'research-run-archive',
  created_at TEXT NOT NULL,
  FOREIGN KEY (manifest_artifact_id, manifest_revision) REFERENCES revisions(artifact_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_research_runs_derived_from
  ON research_runs(derived_from_run_id);
CREATE INDEX IF NOT EXISTS idx_research_run_archives_manifest
  ON research_run_archives(manifest_artifact_id, manifest_revision);
CREATE INDEX IF NOT EXISTS idx_research_run_archives_project
  ON research_run_archives(project_id, run_id, manifest_revision);
CREATE INDEX IF NOT EXISTS idx_asset_retention_pins_asset
  ON asset_retention_pins(asset_id);
CREATE INDEX IF NOT EXISTS idx_asset_retention_pins_source
  ON asset_retention_pins(source_asset_id);
CREATE INDEX IF NOT EXISTS idx_asset_retention_pins_run
  ON asset_retention_pins(run_id, manifest_revision);
`

const V9_RESEARCH_EXEC_AUTH_SQL = `
CREATE TABLE IF NOT EXISTS research_exec_authorizations (
  authorization_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  run_id TEXT NOT NULL REFERENCES research_runs(run_id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL,
  requested_by_actor_type TEXT NOT NULL CHECK (requested_by_actor_type IN ('human', 'agent', 'service')),
  comment_grant_id TEXT REFERENCES comment_grants(grant_id),
  purpose TEXT NOT NULL,
  expected_outputs_json TEXT NOT NULL,
  authorization_effect TEXT NOT NULL,
  code_source TEXT NOT NULL,
  code_sha256 TEXT NOT NULL,
  code_byte_length INTEGER NOT NULL CHECK (code_byte_length >= 1),
  environment_lock_json TEXT NOT NULL,
  lockfile_sha256 TEXT NOT NULL,
  input_scope_json TEXT NOT NULL,
  write_intent TEXT NOT NULL CHECK (write_intent IN ('read_only_stats', 'draft_candidate')),
  resource_budget_json TEXT NOT NULL,
  binding_digest_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft_only', 'pending', 'approved', 'rejected', 'revoked', 'consumed', 'expired')),
  executor_availability TEXT NOT NULL CHECK (executor_availability IN ('available', 'unavailable')),
  executor_status_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  decision_reason TEXT,
  consumed_at TEXT,
  consumed_by TEXT,
  consumed_by_job_id TEXT
);

CREATE TABLE IF NOT EXISTS research_exec_receipts (
  execution_id TEXT PRIMARY KEY,
  authorization_id TEXT NOT NULL UNIQUE REFERENCES research_exec_authorizations(authorization_id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  run_id TEXT NOT NULL REFERENCES research_runs(run_id) ON DELETE CASCADE,
  binding_digest_sha256 TEXT NOT NULL,
  executed_by TEXT NOT NULL,
  sandbox_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
  exit_code INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  output_digest_sha256 TEXT,
  output_byte_length INTEGER NOT NULL CHECK (output_byte_length >= 0),
  summary_json TEXT NOT NULL DEFAULT '{}',
  output_artifacts_json TEXT NOT NULL DEFAULT '[]',
  error_code TEXT,
  error_message TEXT,
  executed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_research_exec_auth_project_order
  ON research_exec_authorizations(project_id, created_at DESC, authorization_id);
CREATE INDEX IF NOT EXISTS idx_research_exec_auth_run
  ON research_exec_authorizations(run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_exec_auth_status
  ON research_exec_authorizations(project_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_research_exec_receipts_run
  ON research_exec_receipts(run_id, executed_at DESC);
`

const V10_PROJECT_IMPORT_PROVENANCE_SQL = `
CREATE TABLE IF NOT EXISTS project_imports (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  source_workspace_id TEXT NOT NULL,
  source_project_id TEXT NOT NULL,
  source_snapshot_id TEXT NOT NULL,
  manifest_digest_sha256 TEXT NOT NULL,
  archive_sha256 TEXT NOT NULL,
  format TEXT NOT NULL,
  format_version TEXT NOT NULL,
  exported_at TEXT NOT NULL,
  exported_by TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  imported_by TEXT NOT NULL,
  entry_scene_artifact_id TEXT,
  entry_scene_revision INTEGER,
  source_provenance_chain_json TEXT NOT NULL DEFAULT '[]',
  pkg_ref_mapping_json TEXT NOT NULL DEFAULT '{}',
  source_reference_revisions_json TEXT NOT NULL DEFAULT '[]',
  source_reviews_json TEXT NOT NULL DEFAULT '[]',
  source_review_events_json TEXT NOT NULL DEFAULT '[]',
  source_approved_heads_json TEXT NOT NULL DEFAULT '[]',
  licenses_and_provenance_json TEXT NOT NULL DEFAULT '[]',
  non_clinical_notice TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_project_imports_source_dedup
  ON project_imports(workspace_id, source_snapshot_id, manifest_digest_sha256);
CREATE INDEX IF NOT EXISTS idx_project_imports_source_project
  ON project_imports(workspace_id, source_workspace_id, source_project_id);
`

const V11_CASE_ORIGINS_AND_RESUME_RECORDS_SQL = `
CREATE TABLE IF NOT EXISTS project_case_origins (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
  workspace_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  case_version TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  creation_request_key TEXT NOT NULL,
  setup_status TEXT NOT NULL CHECK (setup_status IN ('creating_project', 'importing_ct', 'importing_seg', 'initializing_scene', 'ready', 'failed')),
  ct_import_idempotency_key TEXT,
  seg_import_idempotency_key TEXT,
  scene_init_idempotency_key TEXT,
  study_artifact_id TEXT,
  study_revision INTEGER,
  volume_artifact_id TEXT,
  volume_revision INTEGER,
  segmentation_artifact_id TEXT,
  segmentation_revision INTEGER,
  scene_artifact_id TEXT,
  scene_revision INTEGER,
  segment_number_map_json TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, creation_request_key)
);

CREATE INDEX IF NOT EXISTS idx_project_case_origins_ws_case
  ON project_case_origins(workspace_id, case_id);

CREATE TABLE IF NOT EXISTS workspace_resume_records (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  volume_artifact_id TEXT NOT NULL,
  volume_revision INTEGER NOT NULL CHECK (volume_revision >= 1),
  segmentation_artifact_id TEXT,
  segmentation_revision INTEGER,
  draft_id TEXT,
  draft_head_revision INTEGER,
  active_module_id TEXT,
  viewport_state_json TEXT,
  linked_mesh_refs_json TEXT,
  linked_measurement_refs_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, actor_id, project_id, volume_artifact_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_resume_records_actor_recent
  ON workspace_resume_records(workspace_id, actor_id, updated_at DESC);
`

const V12_AI_MODEL_CONFIGS_SQL = `
CREATE TABLE IF NOT EXISTS ai_model_configs (
  workspace_id TEXT NOT NULL,
  config_key TEXT NOT NULL DEFAULT 'default',
  default_model_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  device TEXT NOT NULL,
  gpu_concurrency_limit INTEGER NOT NULL DEFAULT 1 CHECK (gpu_concurrency_limit >= 1 AND gpu_concurrency_limit <= 4),
  auto_reconstruct_3d INTEGER NOT NULL DEFAULT 0 CHECK (auto_reconstruct_3d IN (0, 1)),
  model_endpoint TEXT NOT NULL DEFAULT '',
  model_presets_json TEXT NOT NULL DEFAULT '{}',
  backend_labels_json TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, config_key)
);

CREATE TABLE jobs_v12 (
  job_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  project_id TEXT REFERENCES projects(project_id),
  operation_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'validating', 'cancelling', 'succeeded', 'failed', 'cancelled')),
  staging_op_id TEXT,
  pinned_assets_json TEXT NOT NULL DEFAULT '[]',
  input_json TEXT,
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  actor_id TEXT NOT NULL DEFAULT 'system',
  operation_version TEXT NOT NULL DEFAULT '1.0.0',
  idempotency_key TEXT,
  input_hash TEXT,
  progress_json TEXT,
  operation_id TEXT,
  receipt_json TEXT,
  completed_at TEXT
);

INSERT INTO jobs_v12 (
  job_id, workspace_id, scope_key, project_id, operation_name, status,
  staging_op_id, pinned_assets_json, input_json, result_json, error_json,
  created_at, updated_at, actor_id, operation_version, idempotency_key,
  input_hash, progress_json, operation_id, receipt_json, completed_at
)
SELECT
  job_id, workspace_id, COALESCE(project_id, '__workspace__'), project_id, operation_name, status,
  staging_op_id, pinned_assets_json, input_json, result_json, error_json,
  created_at, updated_at, actor_id, operation_version, idempotency_key,
  input_hash, progress_json, operation_id, receipt_json, completed_at
FROM jobs;

DROP TABLE jobs;
ALTER TABLE jobs_v12 RENAME TO jobs;

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idempotency
  ON jobs(workspace_id, scope_key, actor_id, operation_name, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_workspace_updated
  ON jobs(workspace_id, updated_at DESC);
`

export const STORE_MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: "v1_core_baseline",
    sql: V1_CORE_BASELINE_SQL,
  },
  {
    version: 2,
    name: "v2_backup_pins_and_restore_lineage",
    sql: V2_BACKUP_PINS_AND_RESTORE_LINEAGE_SQL,
  },
  {
    version: 3,
    name: "v3_jobs_operation_lifecycle",
    sql: V3_JOBS_OPERATION_LIFECYCLE_SQL,
  },
  {
    version: 4,
    name: "v4_workspace_scoped_operations",
    sql: V4_WORKSPACE_SCOPED_OPERATIONS_SQL,
  },
  {
    version: 5,
    name: "v5_spatial_comments_and_grants",
    sql: V5_SPATIAL_COMMENTS_AND_GRANTS_SQL,
  },
  {
    version: 6,
    name: "v6_comment_delivery_lifecycle",
    sql: V6_COMMENT_DELIVERY_LIFECYCLE_SQL,
  },
  {
    version: 7,
    name: "v7_research_runs",
    sql: V7_RESEARCH_RUNS_SQL,
  },
  {
    version: 8,
    name: "v8_research_run_archives",
    sql: V8_RESEARCH_RUN_ARCHIVES_SQL,
  },
  {
    version: 9,
    name: "v9_research_exec_auth",
    sql: V9_RESEARCH_EXEC_AUTH_SQL,
  },
  {
    version: 10,
    name: "v10_project_import_provenance",
    sql: V10_PROJECT_IMPORT_PROVENANCE_SQL,
  },
  {
    version: 11,
    name: "v11_case_origins_and_resume_records",
    sql: V11_CASE_ORIGINS_AND_RESUME_RECORDS_SQL,
  },
  {
    version: 12,
    name: "v12_ai_model_configs",
    sql: V12_AI_MODEL_CONFIGS_SQL,
    requiresForeignKeysOff: true,
  },
]

function mapSynchronousCode(value: number | undefined): string {
  switch (value) {
    case 0:
      return "OFF"
    case 1:
      return "NORMAL"
    case 2:
      return "FULL"
    case 3:
      return "EXTRA"
    default:
      return "UNKNOWN"
  }
}

export function assertExistingDbVersionSupported(
  dbPath: string,
  maxSupportedVersion: number = CURRENT_STORE_SCHEMA_VERSION,
): void {
  if (!existsSync(dbPath)) {
    return
  }

  let probeDb: DatabaseSync | undefined
  try {
    probeDb = new DatabaseSync(dbPath, { readOnly: true })
    const row = probeDb.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined
    const userVersion = row?.user_version ?? 0
    if (userVersion > maxSupportedVersion) {
      throw new CoreStoreError(
        "UNSUPPORTED_SCHEMA_VERSION",
        `Workspace database schema version ${userVersion} is newer than supported version ${maxSupportedVersion}.`,
        {
          retryable: false,
          details: {
            databaseSchemaVersion: userVersion,
            supportedSchemaVersion: maxSupportedVersion,
          },
          suggestions: [
            `Upgrade @medical-spatial/core to a release supporting workspace schema version ${userVersion}.`,
            "Do not downgrade the SQLite file in place; restore from a compatible backup if needed.",
          ],
        },
      )
    }
  } catch (err) {
    if (err instanceof CoreStoreError) {
      throw err
    }
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      "Existing workspace SQLite database could not be opened or inspected.",
      {
        retryable: false,
        cause: err,
        suggestions: [
          "Verify core.sqlite is a valid SQLite database and restore from backup if damaged.",
        ],
      },
    )
  } finally {
    try {
      probeDb?.close()
    } catch {
      // ignore close errors on probe handle
    }
  }
}

export function configureSqlitePragmas(db: DatabaseSync): SqliteConfigSnapshot {
  db.exec("PRAGMA foreign_keys = ON;")
  db.exec("PRAGMA journal_mode = WAL;")
  db.exec("PRAGMA synchronous = FULL;")
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`)

  const versionRow = db
    .prepare("SELECT sqlite_version() AS version")
    .get() as { version?: string } | undefined
  const fkRow = db.prepare("PRAGMA foreign_keys").get() as
    | { foreign_keys?: number }
    | undefined
  const journalRow = db.prepare("PRAGMA journal_mode").get() as
    | { journal_mode?: string }
    | undefined
  const syncRow = db.prepare("PRAGMA synchronous").get() as
    | { synchronous?: number }
    | undefined
  const busyRow = db.prepare("PRAGMA busy_timeout").get() as
    | { timeout?: number; busy_timeout?: number }
    | undefined
  const userVersionRow = db.prepare("PRAGMA user_version").get() as
    | { user_version?: number }
    | undefined

  const foreignKeysEnabled = fkRow?.foreign_keys === 1
  if (!foreignKeysEnabled) {
    throw new CoreStoreError(
      "INTERNAL_ERROR",
      "SQLite foreign_keys enforcement could not be enabled.",
    )
  }

  return {
    driver: "node:sqlite",
    sqliteVersion: versionRow?.version ?? "unknown",
    schemaUserVersion: Math.max(1, userVersionRow?.user_version ?? 1),
    foreignKeysEnabled,
    journalMode: String(journalRow?.journal_mode ?? "unknown").toLowerCase(),
    synchronousMode: mapSynchronousCode(syncRow?.synchronous),
    busyTimeoutMs: busyRow?.timeout ?? busyRow?.busy_timeout ?? SQLITE_BUSY_TIMEOUT_MS,
  }
}

export function runForwardMigrations(
  db: DatabaseSync,
  options?: {
    targetVersion?: number
    now?: () => string
  },
): {
  currentVersion: number
  appliedNow: AppliedMigration[]
  allMigrations: AppliedMigration[]
} {
  const targetVersion = options?.targetVersion ?? CURRENT_STORE_SCHEMA_VERSION
  if (
    !Number.isInteger(targetVersion) ||
    targetVersion < 1 ||
    targetVersion > CURRENT_STORE_SCHEMA_VERSION
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Unsupported target migration version ${targetVersion}.`,
      {
        details: {
          requestedVersion: targetVersion,
          maxSupportedVersion: CURRENT_STORE_SCHEMA_VERSION,
        },
      },
    )
  }

  const nowFn = options?.now ?? (() => new Date().toISOString())
  const row = db.prepare("PRAGMA user_version").get() as
    | { user_version?: number }
    | undefined
  let currentVersion = row?.user_version ?? 0

  if (currentVersion > CURRENT_STORE_SCHEMA_VERSION) {
    throw new CoreStoreError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `Workspace database schema version ${currentVersion} is newer than supported version ${CURRENT_STORE_SCHEMA_VERSION}.`,
      {
        details: {
          databaseSchemaVersion: currentVersion,
          supportedSchemaVersion: CURRENT_STORE_SCHEMA_VERSION,
        },
        suggestions: [
          `Upgrade @medical-spatial/core to support workspace schema version ${currentVersion}.`,
        ],
      },
    )
  }

  const appliedNow: AppliedMigration[] = []

  for (const migration of STORE_MIGRATIONS) {
    if (migration.version <= currentVersion) continue
    if (migration.version > targetVersion) break

    const appliedAt = nowFn()
    if (migration.requiresForeignKeysOff) {
      db.exec("PRAGMA foreign_keys = OFF;")
    }
    let committed = false
    try {
      db.exec("BEGIN IMMEDIATE;")
      db.exec(migration.sql)
      db.prepare(
        "INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, appliedAt)
      db.exec(`PRAGMA user_version = ${migration.version};`)
      if (migration.requiresForeignKeysOff) {
        const fkViolations = db.prepare("PRAGMA foreign_key_check").all()
        if (fkViolations.length > 0) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            `Foreign key integrity check failed before committing migration v${migration.version}.`,
            {
              details: {
                migrationVersion: migration.version,
                violationCount: fkViolations.length,
              },
            },
          )
        }
      }
      db.exec("COMMIT;")
      committed = true
      currentVersion = migration.version
      appliedNow.push({
        version: migration.version,
        name: migration.name,
        appliedAt,
      })
    } catch (err) {
      if (!committed) {
        try {
          db.exec("ROLLBACK;")
        } catch {
          // ignore rollback error after failed statement
        }
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        `Workspace schema migration v${migration.version} (${migration.name}) failed.`,
        {
          cause: err,
          details: {
            migrationVersion: migration.version,
            migrationName: migration.name,
          },
        },
      )
    } finally {
      if (migration.requiresForeignKeysOff) {
        try {
          db.exec("PRAGMA foreign_keys = ON;")
        } catch {
          // ignore
        }
      }
    }
  }

  const allRows = db
    .prepare(
      "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC",
    )
    .all() as Array<{ version: number; name: string; applied_at: string }>

  return {
    currentVersion,
    appliedNow,
    allMigrations: allRows.map((item) => ({
      version: item.version,
      name: item.name,
      appliedAt: item.applied_at,
    })),
  }
}

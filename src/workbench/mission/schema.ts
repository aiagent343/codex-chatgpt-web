export const MISSION_SCHEMA_VERSION = 13;

export const MISSION_SCHEMA = `
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('QUEUED','PLANNING','RUNNING','RECOVERING','VERIFYING','WAITING_USER','COMPLETED','FAILED_TERMINAL','CANCELLED')),
  current_step_id TEXT REFERENCES mission_steps(id) ON DELETE SET NULL,
  owner_instance_id TEXT,
  lease_expires_at TEXT,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  recovery_count INTEGER NOT NULL DEFAULT 0,
  last_checkpoint_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS mission_thread_leases (
  thread_id TEXT PRIMARY KEY,
  mission_id TEXT UNIQUE REFERENCES missions(id) ON DELETE SET NULL,
  owner_instance_id TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  fence_token INTEGER NOT NULL DEFAULT 0 CHECK (fence_token >= 0),
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS mission_steps (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','READY','RUNNING','RECOVERING','VERIFYING','COMPLETED','WAITING_USER','FAILED','CANCELLED')),
  dependencies_json TEXT NOT NULL DEFAULT '[]',
  input_json TEXT NOT NULL DEFAULT 'null',
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  retry_policy_json TEXT NOT NULL DEFAULT '{}',
  current_attempt_id TEXT REFERENCES mission_attempts(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(mission_id, ordinal)
);
CREATE TABLE IF NOT EXISTS mission_attempts (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL REFERENCES mission_steps(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('CREATED','STARTED','ACTIVE','SUCCEEDED','FAILED_RECOVERABLE','FAILED_TERMINAL','INTERRUPTED','ABANDONED')),
  component TEXT NOT NULL,
  codex_thread_id TEXT,
  codex_turn_id TEXT,
  request_id TEXT,
  response_id TEXT,
  trace_id TEXT,
  browser_turn_id TEXT,
  started_at TEXT,
  last_progress_at TEXT,
  ended_at TEXT,
  failure_class TEXT,
  failure_code TEXT,
  failure_summary TEXT,
  recovery_from_attempt_id TEXT REFERENCES mission_attempts(id),
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(step_id, attempt_no)
);
CREATE TABLE IF NOT EXISTS mission_operations (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL REFERENCES mission_steps(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES mission_attempts(id) ON DELETE CASCADE,
  operation_key TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  canonical_input_hash TEXT NOT NULL,
  safety_class TEXT NOT NULL CHECK (safety_class IN ('READ_ONLY','IDEMPOTENT','VERIFIABLE_SIDE_EFFECT','NON_IDEMPOTENT_SIDE_EFFECT')),
  status TEXT NOT NULL CHECK (status IN ('PREPARED','DISPATCHING','DISPATCHED','COMPLETED','FAILED','UNKNOWN','CANCELLED')),
  input_json TEXT NOT NULL,
  output_json TEXT NOT NULL DEFAULT 'null',
  output_hash TEXT,
  expected_effect_json TEXT NOT NULL DEFAULT 'null',
  observed_effect_json TEXT NOT NULL DEFAULT 'null',
  dispatch_started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(mission_id, operation_key)
);
CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL REFERENCES mission_steps(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES mission_attempts(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL REFERENCES mission_operations(id) ON DELETE CASCADE,
  operation_sequence INTEGER NOT NULL CHECK (operation_sequence > 0),
  predecessor_approval_id TEXT REFERENCES approval_requests(id) ON DELETE CASCADE,
  request_identity_key TEXT NOT NULL UNIQUE,
  server_request_id_json TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','mcpServer/elicitation/request','item/tool/call')),
  kind TEXT NOT NULL CHECK (kind IN ('COMMAND','FILE_CHANGE','PERMISSIONS','MCP_TOOL_CALL','MCP_ELICITATION','APPLICATION_LAUNCH')),
  phase TEXT NOT NULL CHECK (phase IN ('TOOL_EXECUTION','MCP_TOOL_PERMISSION','MCP_SERVER_FORM')),
  status TEXT NOT NULL CHECK (status IN ('REQUESTED','DECIDED','RESOLVED')),
  decision TEXT NOT NULL CHECK (decision IN ('PENDING','APPROVED','DECLINED','CANCELLED','TIMED_OUT')),
  response_state TEXT NOT NULL CHECK (response_state IN ('NONE','PENDING','SENT','UNKNOWN','ABANDONED')),
  app_server_thread_id TEXT NOT NULL,
  app_server_turn_id TEXT NOT NULL,
  app_server_item_id TEXT NOT NULL,
  request_json TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  operation_input_hash TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  response_json TEXT,
  response_hash TEXT,
  decision_reason TEXT,
  requested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  response_sent_at TEXT,
  resolved_at TEXT,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  CHECK (
    (decision = 'PENDING' AND decided_at IS NULL AND response_json IS NULL AND response_hash IS NULL
      AND response_state = 'NONE')
    OR (decision <> 'PENDING' AND decided_at IS NOT NULL AND response_json IS NOT NULL
      AND response_hash IS NOT NULL AND response_state <> 'NONE')
  ),
  CHECK ((status = 'REQUESTED' AND decision = 'PENDING') OR status IN ('DECIDED','RESOLVED')),
  CHECK ((response_state = 'SENT' AND response_sent_at IS NOT NULL)
    OR (response_state <> 'SENT' AND response_sent_at IS NULL)),
  CHECK ((status = 'RESOLVED' AND resolved_at IS NOT NULL)
    OR (status <> 'RESOLVED' AND resolved_at IS NULL)),
  CHECK ((operation_sequence = 1 AND predecessor_approval_id IS NULL
      AND phase IN ('TOOL_EXECUTION','MCP_TOOL_PERMISSION'))
    OR (operation_sequence = 2 AND predecessor_approval_id IS NOT NULL AND phase = 'MCP_SERVER_FORM')),
  CHECK ((kind IN ('COMMAND','FILE_CHANGE','PERMISSIONS','APPLICATION_LAUNCH') AND phase = 'TOOL_EXECUTION')
    OR (kind = 'MCP_TOOL_CALL' AND phase = 'MCP_TOOL_PERMISSION')
    OR (kind = 'MCP_ELICITATION' AND phase IN ('TOOL_EXECUTION','MCP_SERVER_FORM'))),
  UNIQUE(operation_id, operation_sequence),
  UNIQUE(operation_id, phase)
);
CREATE TABLE IF NOT EXISTS approval_events (
  id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'REQUESTED','DECISION_RECORDED','RESPONSE_SENT','RESPONSE_UNKNOWN','RESPONSE_ABANDONED','RESOLVED','TIMED_OUT'
  )),
  snapshot_json TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(approval_id, sequence)
);
CREATE TRIGGER IF NOT EXISTS trg_approval_events_immutable_update
BEFORE UPDATE ON approval_events
BEGIN
  SELECT RAISE(ABORT, 'approval event is immutable');
END;
CREATE TABLE IF NOT EXISTS dispatch_attempts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  acceptance_lineage_id TEXT NOT NULL,
  work_turn_ordinal INTEGER NOT NULL CHECK (work_turn_ordinal > 0),
  dispatch_key TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('exec_json','exec_resume')),
  payload_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PREPARED','DISPATCHING','ACKNOWLEDGED','AMBIGUOUS','TERMINAL','SETTLED')),
  evidence_json TEXT NOT NULL DEFAULT 'null',
  transition_history_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(thread_id, acceptance_lineage_id, work_turn_ordinal, dispatch_key)
);
CREATE TABLE IF NOT EXISTS dispatch_delivery_observations (
  id TEXT PRIMARY KEY,
  dispatch_attempt_id TEXT NOT NULL REFERENCES dispatch_attempts(id) ON DELETE RESTRICT,
  source TEXT NOT NULL CHECK (source = 'AUTHORITATIVE_TRANSPORT_JOURNAL'),
  disposition TEXT NOT NULL CHECK (disposition IN ('PROVEN_NEVER_DELIVERED','UNKNOWN')),
  observed_thread_id TEXT NOT NULL,
  observed_acceptance_lineage_id TEXT NOT NULL,
  proof_digest TEXT NOT NULL,
  reconciliation_decision_id TEXT UNIQUE
    REFERENCES dispatch_reconciliation_decisions(id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  reconciliation_decided_at TEXT,
  recorded_at TEXT NOT NULL,
  CHECK (
    (reconciliation_decision_id IS NULL AND reconciliation_decided_at IS NULL)
    OR (reconciliation_decision_id IS NOT NULL AND reconciliation_decided_at IS NOT NULL)
  )
);
CREATE TABLE IF NOT EXISTS dispatch_reconciliation_decisions (
  id TEXT PRIMARY KEY,
  dispatch_attempt_id TEXT NOT NULL UNIQUE REFERENCES dispatch_attempts(id) ON DELETE RESTRICT,
  observation_id TEXT NOT NULL UNIQUE REFERENCES dispatch_delivery_observations(id) ON DELETE RESTRICT,
  disposition TEXT NOT NULL CHECK (disposition IN ('PROVEN_NEVER_DELIVERED','UNKNOWN')),
  action TEXT NOT NULL CHECK (action IN ('RETRY_SAFE','WAITING_USER')),
  evidence_digest TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  CHECK (
    (disposition = 'PROVEN_NEVER_DELIVERED' AND action = 'RETRY_SAFE')
    OR (disposition = 'UNKNOWN' AND action = 'WAITING_USER')
  )
);
CREATE TRIGGER IF NOT EXISTS trg_dispatch_delivery_observation_immutable
BEFORE UPDATE ON dispatch_delivery_observations
WHEN EXISTS (
  SELECT 1 FROM dispatch_reconciliation_decisions WHERE observation_id = OLD.id
)
BEGIN
  SELECT RAISE(ABORT, 'committed dispatch delivery observation is immutable');
END;
CREATE TRIGGER IF NOT EXISTS trg_dispatch_reconciliation_decision_immutable
BEFORE UPDATE ON dispatch_reconciliation_decisions
BEGIN
  SELECT RAISE(ABORT, 'dispatch reconciliation decision is immutable');
END;
CREATE TABLE IF NOT EXISTS work_turn_sequences (
  id TEXT PRIMARY KEY,
  workflow_run_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  acceptance_lineage_id TEXT NOT NULL,
  external_human_submit_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS sequenced_work_turns (
  id TEXT PRIMARY KEY,
  sequence_id TEXT NOT NULL REFERENCES work_turn_sequences(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal IN (1,2)),
  origin TEXT NOT NULL CHECK (origin IN ('EXTERNAL_HUMAN','AUTOMATIC_CONTINUATION')),
  dispatch_attempt_id TEXT NOT NULL UNIQUE REFERENCES dispatch_attempts(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  UNIQUE(sequence_id, ordinal),
  CHECK ((ordinal = 1 AND origin = 'EXTERNAL_HUMAN')
    OR (ordinal = 2 AND origin = 'AUTOMATIC_CONTINUATION'))
);
CREATE TABLE IF NOT EXISTS sequence_internal_turns (
  id TEXT PRIMARY KEY,
  sequence_id TEXT NOT NULL REFERENCES work_turn_sequences(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('PLAN','VERIFICATION','REPAIR','RECOVERY')),
  created_at TEXT NOT NULL,
  UNIQUE(sequence_id, turn_id)
);
CREATE TABLE IF NOT EXISTS round_one_completion_authority (
  id TEXT PRIMARY KEY,
  sequence_id TEXT NOT NULL REFERENCES work_turn_sequences(id) ON DELETE CASCADE,
  round_one_dispatch_attempt_id TEXT NOT NULL REFERENCES dispatch_attempts(id) ON DELETE RESTRICT,
  source TEXT NOT NULL CHECK (source = 'CANONICAL_RUNTIME_AGGREGATE'),
  expected_thread_id TEXT NOT NULL,
  observed_thread_id TEXT NOT NULL,
  acceptance_lineage_id TEXT NOT NULL,
  harness_terminal INTEGER NOT NULL CHECK (harness_terminal IN (0,1)),
  work_turn_terminal INTEGER NOT NULL CHECK (work_turn_terminal IN (0,1)),
  final_agent_message_durable INTEGER NOT NULL CHECK (final_agent_message_durable IN (0,1)),
  items_terminal INTEGER NOT NULL CHECK (items_terminal IN (0,1)),
  operations_terminal INTEGER NOT NULL CHECK (operations_terminal IN (0,1)),
  unknown_operation_count INTEGER NOT NULL CHECK (unknown_operation_count >= 0),
  pending_approval_count INTEGER NOT NULL CHECK (pending_approval_count >= 0),
  pending_user_input_count INTEGER NOT NULL CHECK (pending_user_input_count >= 0),
  stream_drained INTEGER NOT NULL CHECK (stream_drained IN (0,1)),
  provider_in_flight_count INTEGER NOT NULL CHECK (provider_in_flight_count >= 0),
  sqlite_committed INTEGER NOT NULL CHECK (sqlite_committed IN (0,1)),
  checkpoint_committed INTEGER NOT NULL CHECK (checkpoint_committed IN (0,1)),
  outbox_committed INTEGER NOT NULL CHECK (outbox_committed IN (0,1)),
  deterministic_oracle_status TEXT NOT NULL CHECK (deterministic_oracle_status IN ('PASS','FAIL')),
  barrier_snapshot_id TEXT UNIQUE,
  barrier_committed_at TEXT,
  recorded_at TEXT NOT NULL,
  CHECK (
    (barrier_snapshot_id IS NULL AND barrier_committed_at IS NULL)
    OR (barrier_snapshot_id IS NOT NULL AND barrier_committed_at IS NOT NULL)
  )
);
CREATE TABLE IF NOT EXISTS turn_barrier_snapshots (
  id TEXT PRIMARY KEY,
  sequence_id TEXT NOT NULL UNIQUE REFERENCES work_turn_sequences(id) ON DELETE CASCADE,
  round_one_dispatch_attempt_id TEXT NOT NULL UNIQUE REFERENCES dispatch_attempts(id) ON DELETE RESTRICT,
  authority_evidence_id TEXT NOT NULL UNIQUE REFERENCES round_one_completion_authority(id) ON DELETE RESTRICT,
  expected_thread_id TEXT NOT NULL,
  observed_thread_id TEXT NOT NULL,
  acceptance_lineage_id TEXT NOT NULL,
  harness_terminal INTEGER NOT NULL CHECK (harness_terminal = 1),
  work_turn_terminal INTEGER NOT NULL CHECK (work_turn_terminal = 1),
  final_agent_message_durable INTEGER NOT NULL CHECK (final_agent_message_durable = 1),
  items_terminal INTEGER NOT NULL CHECK (items_terminal = 1),
  operations_terminal INTEGER NOT NULL CHECK (operations_terminal = 1),
  unknown_operation_count INTEGER NOT NULL CHECK (unknown_operation_count = 0),
  pending_approval_count INTEGER NOT NULL CHECK (pending_approval_count = 0),
  pending_user_input_count INTEGER NOT NULL CHECK (pending_user_input_count = 0),
  stream_drained INTEGER NOT NULL CHECK (stream_drained = 1),
  provider_in_flight_count INTEGER NOT NULL CHECK (provider_in_flight_count = 0),
  sqlite_committed INTEGER NOT NULL CHECK (sqlite_committed = 1),
  checkpoint_committed INTEGER NOT NULL CHECK (checkpoint_committed = 1),
  outbox_committed INTEGER NOT NULL CHECK (outbox_committed = 1),
  deterministic_oracle_status TEXT NOT NULL CHECK (deterministic_oracle_status = 'PASS'),
  evidence_digest TEXT NOT NULL,
  committed_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_round_one_completion_authority_immutable
BEFORE UPDATE ON round_one_completion_authority
WHEN EXISTS (
  SELECT 1 FROM turn_barrier_snapshots WHERE authority_evidence_id = OLD.id
)
BEGIN
  SELECT RAISE(ABORT, 'committed turn barrier authority evidence is immutable');
END;
CREATE TRIGGER IF NOT EXISTS trg_turn_barrier_snapshots_immutable
BEFORE UPDATE ON turn_barrier_snapshots
BEGIN
  SELECT RAISE(ABORT, 'committed turn barrier snapshot is immutable');
END;
CREATE TABLE IF NOT EXISTS mission_checkpoints (
  id TEXT PRIMARY KEY,
  sequence INTEGER NOT NULL UNIQUE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  step_id TEXT REFERENCES mission_steps(id) ON DELETE SET NULL,
  attempt_id TEXT REFERENCES mission_attempts(id) ON DELETE SET NULL,
  operation_id TEXT REFERENCES mission_operations(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('PLAN_CREATED','STEP_STARTED','MODEL_REQUEST_CREATED','TOOL_DECISION','TOOL_DISPATCHED','TOOL_COMPLETED','FILE_CHANGED','ARTIFACT_READY','MODEL_CONTINUATION','STEP_COMPLETED','VERIFY_RESULT','MISSION_STATE_CHANGE')),
  state_json TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  fencing_token INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mission_recovery_events (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  recovery_plan_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  fencing_token INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mission_verification_results (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  step_id TEXT REFERENCES mission_steps(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  criteria_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  fencing_token INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mission_journal_outbox (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  checkpoint_id TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  previous_record_hash TEXT,
  created_at TEXT NOT NULL,
  flushed_at TEXT
);
CREATE TABLE IF NOT EXISTS mission_controls (
  mission_id TEXT PRIMARY KEY REFERENCES missions(id) ON DELETE CASCADE,
  pause_requested INTEGER NOT NULL DEFAULT 0 CHECK (pause_requested IN (0,1)),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
  resume_phase TEXT CHECK (resume_phase IS NULL OR resume_phase IN ('RUNNING','RECOVERING','VERIFYING','REPAIRING')),
  reason TEXT,
  requested_at TEXT,
  paused_at TEXT,
  resumed_at TEXT,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_missions_recovery ON missions(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_missions_conversation ON missions(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mission_thread_leases_owner ON mission_thread_leases(owner_instance_id, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_mission_steps_status ON mission_steps(mission_id, status, ordinal);
CREATE INDEX IF NOT EXISTS idx_mission_attempts_status ON mission_attempts(mission_id, status);
CREATE INDEX IF NOT EXISTS idx_mission_operations_status ON mission_operations(mission_id, status);
CREATE INDEX IF NOT EXISTS idx_approval_requests_conversation
  ON approval_requests(conversation_id, requested_at);
CREATE INDEX IF NOT EXISTS idx_approval_requests_mission_status
  ON approval_requests(mission_id, status, requested_at);
CREATE INDEX IF NOT EXISTS idx_approval_events_conversation
  ON approval_events(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dispatch_attempts_thread ON dispatch_attempts(thread_id, work_turn_ordinal, created_at);
CREATE INDEX IF NOT EXISTS idx_dispatch_attempts_state ON dispatch_attempts(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_dispatch_delivery_observations_attempt
  ON dispatch_delivery_observations(dispatch_attempt_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_dispatch_reconciliation_decisions_attempt
  ON dispatch_reconciliation_decisions(dispatch_attempt_id, decided_at);
CREATE INDEX IF NOT EXISTS idx_sequenced_work_turns_sequence ON sequenced_work_turns(sequence_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_sequence_internal_turns_sequence ON sequence_internal_turns(sequence_id, created_at);
CREATE INDEX IF NOT EXISTS idx_round_one_completion_authority_sequence
  ON round_one_completion_authority(sequence_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_turn_barrier_snapshots_sequence ON turn_barrier_snapshots(sequence_id, committed_at);
CREATE INDEX IF NOT EXISTS idx_mission_checkpoints_mission ON mission_checkpoints(mission_id, sequence);
CREATE INDEX IF NOT EXISTS idx_mission_recovery_events_mission ON mission_recovery_events(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mission_journal_pending ON mission_journal_outbox(flushed_at, sequence);
CREATE INDEX IF NOT EXISTS idx_mission_controls_paused ON mission_controls(paused, pause_requested, updated_at);
`;

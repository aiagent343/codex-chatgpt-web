const { createHash } = require("node:crypto");

// This is an installation admission contract, not a task recovery engine. Collectors
// remain read-only adapters; this module has no filesystem, SQL or process authority.
const TABLES = Object.freeze([
  "approval_events", "approval_requests", "artifacts", "attachments", "conversations",
  "dispatch_attempts", "dispatch_delivery_observations", "dispatch_reconciliation_decisions",
  "maintenance_events", "maintenance_runs", "messages", "mission_attempts", "mission_checkpoints",
  "mission_controls", "mission_journal_outbox", "mission_operations", "mission_recovery_events",
  "mission_steps", "mission_thread_leases", "mission_verification_results", "missions",
  "round_one_completion_authority", "sequence_internal_turns", "sequenced_work_turns", "session_links",
  "tool_calls", "tool_outputs", "turn_barrier_snapshots", "work_turn_sequences", "workbench_meta",
]);
const ZERO_PREDICATES = Object.freeze([
  "conversationRecovery", "artifactRecovery", "approvalDeliveryRecovery", "approvalExpiry",
  "dispatchUnsettled", "missingBarrier", "recoverableMissions", "eligiblePendingPause",
  "activeAttempts", "outboxPending", "missionLeases", "threadLeases", "currentUnknown", "currentAmbiguous",
]);
const META = Object.freeze({ schema_version: "13", approval_schema_version: "5",
  artifact_schema_version: "3", artifact_idempotency_schema_version: "1", document_attachment_schema_version: "1" });
const MAX_SAMPLE_AGE_MS = 30_000;

function reject(code) {
  const error = new Error("Recovery checkpoint admission failed closed");
  error.code = code;
  throw error;
}
function requireThat(value, code = "recovery_checkpoint_invalid") { if (!value) reject(code); }
function canonical(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") { requireThat(Number.isSafeInteger(value)); return value; }
  requireThat(value && typeof value === "object");
  if (Array.isArray(value)) return value.map(canonical);
  requireThat(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}
function digest(value) { return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex"); }
function sha(value) { requireThat(typeof value === "string" && /^[a-f0-9]{64}$/.test(value)); }
function count(value) { requireThat(Number.isSafeInteger(value) && value >= 0); }
function keys(value, expected) {
  requireThat(value && !Array.isArray(value) && typeof value === "object"
    && Object.keys(value).sort().join() === [...expected].sort().join());
}
function identity(value) {
  keys(value, ["sourceCommit", "buildId", "bundleId"]);
  requireThat(typeof value.sourceCommit === "string" && /^[a-f0-9]{40}$/.test(value.sourceCommit));
  sha(value.buildId); sha(value.bundleId);
}
function fileIndex(value) {
  keys(value, ["rootIdentitySha256", "entries"]); sha(value.rootIdentitySha256);
  requireThat(Array.isArray(value.entries));
  let previous = "";
  for (const entry of value.entries) {
    keys(entry, ["pathIdentitySha256", "size", "sha256"]);
    sha(entry.pathIdentitySha256); count(entry.size); sha(entry.sha256);
    requireThat(entry.pathIdentitySha256 > previous); previous = entry.pathIdentitySha256;
  }
}
function validateState(state) {
  keys(state, ["schemaSha256", "tables", "metadata", "predicates", "artifacts", "attachments", "journal"]);
  sha(state.schemaSha256);
  requireThat(Array.isArray(state.tables) && state.tables.length === TABLES.length);
  for (const [index, table] of state.tables.entries()) {
    keys(table, ["name", "rows", "sha256"]);
    requireThat(table.name === TABLES[index]); count(table.rows); sha(table.sha256);
  }
  keys(state.metadata, ["versions", "cwdIdentitySha256"]); sha(state.metadata.cwdIdentitySha256);
  requireThat(digest(state.metadata.versions) === digest(META), "recovery_checkpoint_metadata_unsupported");
  keys(state.predicates, [...ZERO_PREDICATES, "historicalApprovalUnknown"]);
  for (const key of ZERO_PREDICATES) requireThat(state.predicates[key] === 0, "recovery_checkpoint_not_idle");
  // Historical UNKNOWN approvals stay in the checkpoint, never become retry authority.
  count(state.predicates.historicalApprovalUnknown);
  keys(state.artifacts, ["managed", "sources", "parserSourcesSha256", "validationBindingsSha256"]);
  fileIndex(state.artifacts.managed); fileIndex(state.artifacts.sources);
  sha(state.artifacts.parserSourcesSha256); sha(state.artifacts.validationBindingsSha256);
  fileIndex(state.attachments);
  keys(state.journal, ["sha256", "bytes", "records", "outboxRecords", "outboxChainSha256", "journalChainSha256", "partialTailBytes"]);
  sha(state.journal.sha256); count(state.journal.bytes); count(state.journal.records); count(state.journal.outboxRecords);
  sha(state.journal.outboxChainSha256); sha(state.journal.journalChainSha256);
  requireThat(state.journal.partialTailBytes === 0
    && state.journal.outboxRecords === state.journal.records
    && state.journal.records === state.tables.find(t => t.name === "mission_journal_outbox").rows
    && state.journal.outboxChainSha256 === state.journal.journalChainSha256, "recovery_checkpoint_journal_unproved");
  return digest(state);
}
function validateRuntime(runtime, expectedIdentity) {
  keys(runtime, ["identity", "servicePid", "serviceCreatedAtMs", "bootIdentitySha256", "generationSha256"]);
  identity(runtime.identity); identity(expectedIdentity);
  requireThat(digest(runtime.identity) === digest(expectedIdentity), "recovery_checkpoint_runtime_mismatch");
  count(runtime.servicePid); count(runtime.serviceCreatedAtMs);
  requireThat(runtime.servicePid > 0 && runtime.serviceCreatedAtMs > 0);
  sha(runtime.bootIdentitySha256); sha(runtime.generationSha256);
  return digest(runtime);
}
function validateSample(sample, { operationIdentity, boundary, nowMs }) {
  keys(sample, ["version", "operationIdentity", "boundary", "startedAtMs", "completedAtMs", "before", "after", "runtime"]);
  requireThat(sample.version === 1 && sample.operationIdentity === operationIdentity && sample.boundary === boundary,
    "recovery_checkpoint_identity_mismatch");
  count(nowMs); count(sample.startedAtMs); count(sample.completedAtMs);
  requireThat(sample.startedAtMs <= sample.completedAtMs && sample.completedAtMs <= nowMs
    && nowMs - sample.startedAtMs <= MAX_SAMPLE_AGE_MS, "recovery_checkpoint_stale");
  const stateSha256 = validateState(sample.before);
  requireThat(validateState(sample.after) === stateSha256, "recovery_checkpoint_read_drift");
  return stateSha256;
}
function prepareRecoveryCheckpoint(sample, options) {
  const stateSha256 = validateSample(sample, options);
  const runtimeSha256 = validateRuntime(sample.runtime, options.expectedIdentity);
  // Only immutable hashes/identities leave the collector boundary. Mutating an adapter's
  // previously returned object cannot change the admitted state after an await.
  return Object.freeze({ version: 1, operationIdentity: options.operationIdentity, stateSha256, runtimeSha256,
    preparedAtMs: sample.completedAtMs, expiresAtMs: sample.startedAtMs + MAX_SAMPLE_AGE_MS,
    servicePid: sample.runtime.servicePid, serviceCreatedAtMs: sample.runtime.serviceCreatedAtMs });
}
function verifyRecoveryCheckpoint(sample, binding, options) {
  requireThat(binding?.version === 1 && binding.operationIdentity === options.operationIdentity,
    "recovery_checkpoint_identity_mismatch");
  requireThat(validateSample(sample, options) === binding.stateSha256, "recovery_checkpoint_state_drift");
  if (options.beforeStop) {
    requireThat(options.nowMs <= binding.expiresAtMs, "recovery_checkpoint_stale");
    requireThat(validateRuntime(sample.runtime, options.expectedIdentity) === binding.runtimeSha256,
      "recovery_checkpoint_runtime_drift");
  } else if (options.handoff) {
    validateRuntime(sample.runtime, options.expectedIdentity);
    requireThat(sample.runtime.servicePid === options.handoff.servicePid
      && sample.runtime.serviceCreatedAtMs === options.handoff.serviceCreatedAtMs,
    "recovery_checkpoint_handoff_mismatch");
  }
  return Object.freeze({ stateSha256: binding.stateSha256, observedAtMs: sample.completedAtMs });
}
function verifyCheckpointPlan(proof, binding) {
  requireThat(proof?.checkpointStateSha256 === binding.stateSha256
    && proof?.checkpointRuntimeSha256 === binding.runtimeSha256,
  "recovery_checkpoint_plan_mismatch");
}

module.exports = { TABLES, ZERO_PREDICATES, META, MAX_SAMPLE_AGE_MS,
  prepareRecoveryCheckpoint, verifyRecoveryCheckpoint, verifyCheckpointPlan, digest };

import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";

export interface RoundOneBarrierRequest {
  sequenceId: string;
  roundOneDispatchAttemptId: string;
  authorityEvidenceId: string;
}

export interface TurnBarrierSnapshot {
  id: string;
  sequenceId: string;
  roundOneDispatchAttemptId: string;
  authorityEvidenceId: string;
  expectedThreadId: string;
  observedThreadId: string;
  acceptanceLineageId: string;
  harnessTerminal: true;
  workTurnTerminal: true;
  finalAgentMessageDurable: true;
  itemsTerminal: true;
  operationsTerminal: true;
  unknownOperationCount: 0;
  pendingApprovalCount: 0;
  pendingUserInputCount: 0;
  streamDrained: true;
  providerInFlightCount: 0;
  sqliteCommitted: true;
  checkpointCommitted: true;
  outboxCommitted: true;
  deterministicOracleStatus: "PASS";
  evidenceDigest: string;
  committed: true;
  committedAt: string;
}

interface SequenceIdentityRow {
  thread_id: string;
  acceptance_lineage_id: string;
}

interface RoundOneIdentityRow {
  dispatch_attempt_id: string;
  origin: string;
  thread_id: string;
  acceptance_lineage_id: string;
  work_turn_ordinal: number;
  state: string;
}

interface AuthorityRow {
  id: string;
  sequence_id: string;
  round_one_dispatch_attempt_id: string;
  source: "CANONICAL_RUNTIME_AGGREGATE";
  expected_thread_id: string;
  observed_thread_id: string;
  acceptance_lineage_id: string;
  harness_terminal: number;
  work_turn_terminal: number;
  final_agent_message_durable: number;
  items_terminal: number;
  operations_terminal: number;
  unknown_operation_count: number;
  pending_approval_count: number;
  pending_user_input_count: number;
  stream_drained: number;
  provider_in_flight_count: number;
  sqlite_committed: number;
  checkpoint_committed: number;
  outbox_committed: number;
  deterministic_oracle_status: "PASS" | "FAIL";
  barrier_snapshot_id: string | null;
  barrier_committed_at: string | null;
  recorded_at: string;
}

interface BarrierRow extends Omit<AuthorityRow, "id" | "source" | "recorded_at"> {
  id: string;
  authority_evidence_id: string;
  evidence_digest: string;
  committed_at: string;
}

function requiredIdentity(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`Stable completion barrier ${label} is required`);
  return normalized;
}

function requireTrue(value: number, label: string): void {
  if (value !== 1) throw new Error(`Stable completion barrier requires ${label}`);
}

function requireZero(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value !== 0) {
    throw new Error(`Stable completion barrier requires ${label}=0`);
  }
}

function validateAuthority(row: AuthorityRow): void {
  if (row.source !== "CANONICAL_RUNTIME_AGGREGATE") {
    throw new Error("Stable completion barrier rejects non-authoritative evidence source");
  }
  requireTrue(row.harness_terminal, "Harness terminal evidence");
  requireTrue(row.work_turn_terminal, "WORK Turn terminal evidence");
  requireTrue(row.final_agent_message_durable, "a durable final agent message");
  requireTrue(row.items_terminal, "all Items terminal");
  requireTrue(row.operations_terminal, "all Operations terminal");
  requireZero(row.unknown_operation_count, "unknown operation count");
  requireZero(row.pending_approval_count, "pending approval count");
  requireZero(row.pending_user_input_count, "pending user input count");
  requireTrue(row.stream_drained, "the stream to be drained");
  requireZero(row.provider_in_flight_count, "provider in-flight count");
  requireTrue(row.sqlite_committed, "SQLite commit evidence");
  requireTrue(row.checkpoint_committed, "checkpoint commit evidence");
  requireTrue(row.outbox_committed, "outbox commit evidence");
  if (row.deterministic_oracle_status !== "PASS") {
    throw new Error("Stable completion barrier requires deterministic oracle PASS");
  }
  if (row.expected_thread_id !== row.observed_thread_id) {
    throw new Error("Stable completion barrier thread identity drift");
  }
  if ((row.barrier_snapshot_id === null) !== (row.barrier_committed_at === null)) {
    throw new Error("Stable completion barrier authority snapshot binding is incomplete");
  }
  if (row.barrier_committed_at !== null && Number.isNaN(Date.parse(row.barrier_committed_at))) {
    throw new Error("Stable completion barrier authority committedAt is invalid");
  }
  if (Number.isNaN(Date.parse(row.recorded_at))) {
    throw new Error("Stable completion barrier authority recordedAt is invalid");
  }
}

function authorityDigest(row: AuthorityRow): string {
  return createHash("sha256").update(JSON.stringify({
    id: row.id,
    sequenceId: row.sequence_id,
    roundOneDispatchAttemptId: row.round_one_dispatch_attempt_id,
    source: row.source,
    expectedThreadId: row.expected_thread_id,
    observedThreadId: row.observed_thread_id,
    acceptanceLineageId: row.acceptance_lineage_id,
    harnessTerminal: row.harness_terminal,
    workTurnTerminal: row.work_turn_terminal,
    finalAgentMessageDurable: row.final_agent_message_durable,
    itemsTerminal: row.items_terminal,
    operationsTerminal: row.operations_terminal,
    unknownOperationCount: row.unknown_operation_count,
    pendingApprovalCount: row.pending_approval_count,
    pendingUserInputCount: row.pending_user_input_count,
    streamDrained: row.stream_drained,
    providerInFlightCount: row.provider_in_flight_count,
    sqliteCommitted: row.sqlite_committed,
    checkpointCommitted: row.checkpoint_committed,
    outboxCommitted: row.outbox_committed,
    deterministicOracleStatus: row.deterministic_oracle_status,
    barrierSnapshotId: row.barrier_snapshot_id,
    barrierCommittedAt: row.barrier_committed_at,
    recordedAt: row.recorded_at,
  })).digest("hex");
}

function validateSnapshot(row: BarrierRow, authority: AuthorityRow): void {
  requiredIdentity(row.id, "snapshot id");
  if (row.id !== authority.barrier_snapshot_id
    || row.committed_at !== authority.barrier_committed_at
    || row.sequence_id !== authority.sequence_id
    || row.round_one_dispatch_attempt_id !== authority.round_one_dispatch_attempt_id
    || row.authority_evidence_id !== authority.id
    || row.expected_thread_id !== authority.expected_thread_id
    || row.observed_thread_id !== authority.observed_thread_id
    || row.acceptance_lineage_id !== authority.acceptance_lineage_id
    || row.harness_terminal !== authority.harness_terminal
    || row.work_turn_terminal !== authority.work_turn_terminal
    || row.final_agent_message_durable !== authority.final_agent_message_durable
    || row.items_terminal !== authority.items_terminal
    || row.operations_terminal !== authority.operations_terminal
    || row.unknown_operation_count !== authority.unknown_operation_count
    || row.pending_approval_count !== authority.pending_approval_count
    || row.pending_user_input_count !== authority.pending_user_input_count
    || row.stream_drained !== authority.stream_drained
    || row.provider_in_flight_count !== authority.provider_in_flight_count
    || row.sqlite_committed !== authority.sqlite_committed
    || row.checkpoint_committed !== authority.checkpoint_committed
    || row.outbox_committed !== authority.outbox_committed
    || row.deterministic_oracle_status !== authority.deterministic_oracle_status
    || row.evidence_digest !== authorityDigest(authority)) {
    throw new Error("Stable completion barrier snapshot drift from authoritative evidence");
  }
}

function decode(row: BarrierRow): TurnBarrierSnapshot {
  return {
    id: row.id,
    sequenceId: row.sequence_id,
    roundOneDispatchAttemptId: row.round_one_dispatch_attempt_id,
    authorityEvidenceId: row.authority_evidence_id,
    expectedThreadId: row.expected_thread_id,
    observedThreadId: row.observed_thread_id,
    acceptanceLineageId: row.acceptance_lineage_id,
    harnessTerminal: true,
    workTurnTerminal: true,
    finalAgentMessageDurable: true,
    itemsTerminal: true,
    operationsTerminal: true,
    unknownOperationCount: 0,
    pendingApprovalCount: 0,
    pendingUserInputCount: 0,
    streamDrained: true,
    providerInFlightCount: 0,
    sqliteCommitted: true,
    checkpointCommitted: true,
    outboxCommitted: true,
    deterministicOracleStatus: "PASS",
    evidenceDigest: row.evidence_digest,
    committed: true,
    committedAt: row.committed_at,
  };
}

export class StableCompletionBarrierStore {
  constructor(private readonly sqlite: Database) {}

  commitRoundOne(input: RoundOneBarrierRequest): TurnBarrierSnapshot {
    const request = {
      sequenceId: requiredIdentity(input.sequenceId, "sequenceId"),
      roundOneDispatchAttemptId: requiredIdentity(input.roundOneDispatchAttemptId, "roundOneDispatchAttemptId"),
      authorityEvidenceId: requiredIdentity(input.authorityEvidenceId, "authorityEvidenceId"),
    };
    const transaction = this.sqlite.transaction(() => {
      const authority = this.sqlite.query(`
        SELECT * FROM round_one_completion_authority WHERE id = ?
      `).get(request.authorityEvidenceId) as AuthorityRow | null;
      if (!authority) {
        throw new Error("Stable completion barrier requires durable authoritative evidence rows");
      }
      if (authority.sequence_id !== request.sequenceId
        || authority.round_one_dispatch_attempt_id !== request.roundOneDispatchAttemptId) {
        throw new Error("Stable completion barrier authority identity drift");
      }
      validateAuthority(authority);

      const existingRow = this.findRow(request.sequenceId);
      if (existingRow) {
        validateSnapshot(existingRow, authority);
        const existing = decode(existingRow);
        if (existing.authorityEvidenceId !== request.authorityEvidenceId
          || existing.evidenceDigest !== authorityDigest(authority)) {
          throw new Error("Stable completion barrier evidence conflict");
        }
        return existing;
      }
      if (authority.barrier_snapshot_id !== null || authority.barrier_committed_at !== null) {
        throw new Error("Stable completion barrier authority has an orphaned snapshot binding");
      }

      const sequence = this.sqlite.query(`
        SELECT thread_id, acceptance_lineage_id FROM work_turn_sequences WHERE id = ?
      `).get(request.sequenceId) as SequenceIdentityRow | null;
      if (!sequence) throw new Error("Stable completion barrier sequence was not found");
      if (sequence.thread_id !== authority.expected_thread_id
        || sequence.thread_id !== authority.observed_thread_id) {
        throw new Error("Stable completion barrier thread identity drift");
      }
      if (sequence.acceptance_lineage_id !== authority.acceptance_lineage_id) {
        throw new Error("Stable completion barrier acceptance lineage drift");
      }

      const roundOne = this.sqlite.query(`
        SELECT turn.dispatch_attempt_id, turn.origin, dispatch.thread_id, dispatch.acceptance_lineage_id,
          dispatch.work_turn_ordinal, dispatch.state
        FROM sequenced_work_turns AS turn
        JOIN dispatch_attempts AS dispatch ON dispatch.id = turn.dispatch_attempt_id
        WHERE turn.sequence_id = ? AND turn.ordinal = 1
      `).get(request.sequenceId) as RoundOneIdentityRow | null;
      if (!roundOne || roundOne.dispatch_attempt_id !== request.roundOneDispatchAttemptId) {
        throw new Error("Stable completion barrier requires the durable Round 1 dispatch identity");
      }
      if (roundOne.origin !== "EXTERNAL_HUMAN" || roundOne.work_turn_ordinal !== 1
        || roundOne.thread_id !== sequence.thread_id
        || roundOne.acceptance_lineage_id !== sequence.acceptance_lineage_id) {
        throw new Error("Stable completion barrier Round 1 identity drift");
      }
      if (roundOne.state !== "SETTLED") {
        throw new Error("Stable completion barrier requires Round 1 DispatchAttempt SETTLED");
      }

      const id = randomUUID();
      const committedAt = new Date().toISOString();
      const bound = this.sqlite.query(`
        UPDATE round_one_completion_authority
        SET barrier_snapshot_id = ?, barrier_committed_at = ?
        WHERE id = ? AND barrier_snapshot_id IS NULL AND barrier_committed_at IS NULL
      `).run(id, committedAt, request.authorityEvidenceId);
      if (bound.changes !== 1) {
        throw new Error("Stable completion barrier could not bind its authoritative snapshot identity");
      }
      const boundAuthority = this.sqlite.query(`
        SELECT * FROM round_one_completion_authority WHERE id = ?
      `).get(request.authorityEvidenceId) as AuthorityRow | null;
      if (!boundAuthority) throw new Error("Stable completion barrier lost its authoritative evidence");
      validateAuthority(boundAuthority);
      const evidenceDigest = authorityDigest(boundAuthority);
      this.sqlite.query(`
        INSERT INTO turn_barrier_snapshots(
          id, sequence_id, round_one_dispatch_attempt_id, authority_evidence_id,
          expected_thread_id, observed_thread_id, acceptance_lineage_id, harness_terminal,
          work_turn_terminal, final_agent_message_durable, items_terminal, operations_terminal,
          unknown_operation_count, pending_approval_count, pending_user_input_count, stream_drained,
          provider_in_flight_count, sqlite_committed, checkpoint_committed, outbox_committed,
          deterministic_oracle_status, evidence_digest, committed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 1, 1, 1, 'PASS', ?, ?)
      `).run(id, request.sequenceId, request.roundOneDispatchAttemptId, request.authorityEvidenceId,
        boundAuthority.expected_thread_id, boundAuthority.observed_thread_id,
        boundAuthority.acceptance_lineage_id,
        evidenceDigest, committedAt);
      const committed = this.findRow(request.sequenceId);
      if (!committed) throw new Error("Stable completion barrier commit was not durable");
      validateSnapshot(committed, boundAuthority);
      return decode(committed);
    });
    return transaction();
  }

  assertRoundTwoReady(sequenceId: string): TurnBarrierSnapshot {
    const row = this.findRow(requiredIdentity(sequenceId, "sequenceId"));
    if (!row) throw new Error("Round 2 requires a committed stable completion barrier");
    const authority = this.sqlite.query("SELECT * FROM round_one_completion_authority WHERE id = ?")
      .get(row.authority_evidence_id) as AuthorityRow | null;
    if (!authority) throw new Error("Round 2 stable completion barrier lost its authoritative evidence");
    validateAuthority(authority);
    validateSnapshot(row, authority);
    return decode(row);
  }

  private findRow(sequenceId: string): BarrierRow | null {
    return this.sqlite.query("SELECT * FROM turn_barrier_snapshots WHERE sequence_id = ?")
      .get(sequenceId) as BarrierRow | null;
  }
}

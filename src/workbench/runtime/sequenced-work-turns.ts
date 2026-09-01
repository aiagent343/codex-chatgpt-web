import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { StableCompletionBarrierStore } from "./stable-completion-barrier";

export type WorkTurnOrigin = "EXTERNAL_HUMAN" | "AUTOMATIC_CONTINUATION";
export type InternalTurnKind = "PLAN" | "VERIFICATION" | "REPAIR" | "RECOVERY";

export interface WorkTurnSequenceInput {
  workflowRunId: string;
  threadId: string;
  acceptanceLineageId: string;
}

export interface WorkTurnSequenceRecord extends WorkTurnSequenceInput {
  id: string;
  externalHumanSubmitId: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface WorkTurnDispatchInput {
  ordinal: 1 | 2;
  origin: WorkTurnOrigin;
  dispatchAttemptId: string;
}

export interface WorkTurnDispatchRecord extends WorkTurnDispatchInput {
  id: string;
  sequenceId: string;
  createdAt: string;
}

export interface WorkTurnMetrics {
  EXTERNAL_HUMAN_SUBMIT_COUNT: number;
  SEQUENCED_CODEX_WORK_TURN_COUNT: number;
  AUTOMATIC_WORK_TURN_DISPATCH_COUNT: number;
}

interface SequenceRow {
  id: string;
  workflow_run_id: string;
  thread_id: string;
  acceptance_lineage_id: string;
  external_human_submit_id: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

interface WorkTurnRow {
  id: string;
  sequence_id: string;
  ordinal: 1 | 2;
  origin: WorkTurnOrigin;
  dispatch_attempt_id: string;
  created_at: string;
}

interface DispatchIdentityRow {
  thread_id: string;
  acceptance_lineage_id: string;
  work_turn_ordinal: number;
  transport: "exec_json" | "exec_resume";
  state: string;
}

function identity(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`WorkTurnSequence ${label} is required`);
  return normalized;
}

function decodeSequence(row: SequenceRow): WorkTurnSequenceRecord {
  return {
    id: row.id,
    workflowRunId: row.workflow_run_id,
    threadId: row.thread_id,
    acceptanceLineageId: row.acceptance_lineage_id,
    externalHumanSubmitId: row.external_human_submit_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function decodeWorkTurn(row: WorkTurnRow): WorkTurnDispatchRecord {
  return {
    id: row.id,
    sequenceId: row.sequence_id,
    ordinal: row.ordinal,
    origin: row.origin,
    dispatchAttemptId: row.dispatch_attempt_id,
    createdAt: row.created_at,
  };
}

export class SequencedWorkTurnStore {
  constructor(private readonly sqlite: Database) {}

  create(input: WorkTurnSequenceInput): WorkTurnSequenceRecord {
    const normalized = {
      workflowRunId: identity(input.workflowRunId, "workflowRunId"),
      threadId: identity(input.threadId, "threadId"),
      acceptanceLineageId: identity(input.acceptanceLineageId, "acceptanceLineageId"),
    };
    const existing = this.findByWorkflowRunId(normalized.workflowRunId);
    if (existing) {
      this.assertIdentity(existing.id, normalized);
      return existing;
    }
    const id = randomUUID();
    const at = new Date().toISOString();
    try {
      this.sqlite.query(`
        INSERT INTO work_turn_sequences(
          id, workflow_run_id, thread_id, acceptance_lineage_id, external_human_submit_id,
          created_at, updated_at, version
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1)
      `).run(id, normalized.workflowRunId, normalized.threadId, normalized.acceptanceLineageId, at, at);
    } catch (error) {
      const concurrent = this.findByWorkflowRunId(normalized.workflowRunId);
      if (!concurrent) throw error;
      this.assertIdentity(concurrent.id, normalized);
      return concurrent;
    }
    return this.getRequired(id);
  }

  recordExternalHumanSubmit(sequenceId: string, submitId: string): WorkTurnSequenceRecord {
    const normalizedSubmitId = identity(submitId, "externalHumanSubmitId");
    const transaction = this.sqlite.transaction(() => {
      const sequence = this.getRequired(sequenceId);
      if (sequence.externalHumanSubmitId) {
        if (sequence.externalHumanSubmitId !== normalizedSubmitId) {
          throw new Error("WorkTurnSequence requires exactly one external human submit");
        }
        return sequence;
      }
      const at = new Date().toISOString();
      const result = this.sqlite.query(`
        UPDATE work_turn_sequences
        SET external_human_submit_id = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND external_human_submit_id IS NULL AND version = ?
      `).run(normalizedSubmitId, at, sequenceId, sequence.version);
      if (result.changes !== 1) throw new Error("External human submit concurrent update rejected");
      return this.getRequired(sequenceId);
    });
    return transaction();
  }

  recordWorkTurnDispatch(sequenceId: string, input: WorkTurnDispatchInput): WorkTurnDispatchRecord {
    const transaction = this.sqlite.transaction(() => {
      const sequence = this.getRequired(sequenceId);
      const expectedOrigin: WorkTurnOrigin = input.ordinal === 1
        ? "EXTERNAL_HUMAN"
        : "AUTOMATIC_CONTINUATION";
      if (input.origin !== expectedOrigin) {
        throw new Error(`WORK Turn ${input.ordinal} must use origin ${expectedOrigin}`);
      }
      if (input.ordinal === 1 && !sequence.externalHumanSubmitId) {
        throw new Error("Round 1 requires the single external human submit first");
      }
      if (input.ordinal === 2 && !this.findWorkTurn(sequenceId, 1)) {
        throw new Error("Round 2 requires Round 1 dispatch first");
      }
      if (input.ordinal === 2) {
        new StableCompletionBarrierStore(this.sqlite).assertRoundTwoReady(sequenceId);
      }

      const existing = this.findWorkTurn(sequenceId, input.ordinal);
      if (existing) {
        if (existing.origin !== input.origin || existing.dispatchAttemptId !== input.dispatchAttemptId) {
          throw new Error("Work turn dispatch conflict: ordinal already has another dispatch identity");
        }
        return existing;
      }

      const dispatch = this.sqlite.query(`
        SELECT thread_id, acceptance_lineage_id, work_turn_ordinal, transport, state
        FROM dispatch_attempts WHERE id = ?
      `).get(input.dispatchAttemptId) as DispatchIdentityRow | null;
      if (!dispatch) throw new Error("WORK Turn requires a durable DispatchAttempt");
      this.assertIdentity(sequenceId, {
        threadId: dispatch.thread_id,
        acceptanceLineageId: dispatch.acceptance_lineage_id,
      });
      if (dispatch.work_turn_ordinal !== input.ordinal) {
        throw new Error("WORK Turn ordinal does not match its DispatchAttempt");
      }
      if (input.ordinal === 2 && dispatch.transport !== "exec_resume") {
        throw new Error("Round 2 automatic continuation requires exec_resume");
      }
      if (dispatch.state === "PREPARED") {
        throw new Error("PREPARED DispatchAttempt is not dispatch evidence");
      }
      const id = randomUUID();
      const at = new Date().toISOString();
      try {
        this.sqlite.query(`
          INSERT INTO sequenced_work_turns(id, sequence_id, ordinal, origin, dispatch_attempt_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(id, sequenceId, input.ordinal, input.origin, input.dispatchAttemptId, at);
      } catch (error) {
        const concurrent = this.findWorkTurn(sequenceId, input.ordinal);
        if (!concurrent) throw error;
        if (concurrent.origin !== input.origin || concurrent.dispatchAttemptId !== input.dispatchAttemptId) {
          throw new Error("Work turn dispatch conflict: ordinal already has another dispatch identity");
        }
        return concurrent;
      }
      return this.findWorkTurn(sequenceId, input.ordinal)!;
    });
    return transaction();
  }

  recordInternalTurn(sequenceId: string, input: { turnId: string; kind: InternalTurnKind }): void {
    this.getRequired(sequenceId);
    const turnId = identity(input.turnId, "internalTurnId");
    const existing = this.sqlite.query(`
      SELECT kind FROM sequence_internal_turns WHERE sequence_id = ? AND turn_id = ?
    `).get(sequenceId, turnId) as { kind: InternalTurnKind } | null;
    if (existing) {
      if (existing.kind !== input.kind) throw new Error("Internal turn identity conflict");
      return;
    }
    this.sqlite.query(`
      INSERT INTO sequence_internal_turns(id, sequence_id, turn_id, kind, created_at) VALUES (?, ?, ?, ?, ?)
    `).run(randomUUID(), sequenceId, turnId, input.kind, new Date().toISOString());
  }

  bindObservedThread(sequenceId: string, dispatchAttemptId: string,
    expectedThreadId: string, observedThreadId: string): WorkTurnSequenceRecord {
    const expected = identity(expectedThreadId, "expectedThreadId");
    const observed = identity(observedThreadId, "observedThreadId");
    const transaction = this.sqlite.transaction(() => {
      const sequence = this.getRequired(sequenceId);
      const dispatch = this.sqlite.query(`
        SELECT thread_id, acceptance_lineage_id, work_turn_ordinal, transport, state
        FROM dispatch_attempts WHERE id = ?
      `).get(dispatchAttemptId) as DispatchIdentityRow | null;
      if (!dispatch) throw new Error("WORK Turn thread binding requires a durable DispatchAttempt");
      if (sequence.threadId === observed && dispatch.thread_id === observed) return sequence;
      if (sequence.threadId !== expected || dispatch.thread_id !== expected) {
        throw new Error("WORK Turn provisional thread identity drift");
      }
      if (dispatch.acceptance_lineage_id !== sequence.acceptanceLineageId) {
        throw new Error("WORK Turn acceptance lineage drift during thread binding");
      }
      if (dispatch.state !== "PREPARED" && dispatch.state !== "DISPATCHING") {
        throw new Error("WORK Turn thread identity can only bind before acknowledgement");
      }
      const at = new Date().toISOString();
      const sequenceUpdate = this.sqlite.query(`
        UPDATE work_turn_sequences SET thread_id = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND thread_id = ? AND version = ?
      `).run(observed, at, sequenceId, expected, sequence.version);
      if (sequenceUpdate.changes !== 1) throw new Error("WORK Turn sequence thread binding was rejected");
      const dispatchUpdate = this.sqlite.query(`
        UPDATE dispatch_attempts SET thread_id = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND thread_id = ? AND state IN ('PREPARED','DISPATCHING')
      `).run(observed, at, dispatchAttemptId, expected);
      if (dispatchUpdate.changes !== 1) throw new Error("DispatchAttempt thread binding was rejected");
      return this.getRequired(sequenceId);
    });
    return transaction();
  }

  assertIdentity(sequenceId: string, input: { threadId: string; acceptanceLineageId: string }): void {
    const sequence = this.getRequired(sequenceId);
    if (sequence.threadId !== input.threadId) throw new Error("WORK Turn thread identity drift");
    if (sequence.acceptanceLineageId !== input.acceptanceLineageId) {
      throw new Error("WORK Turn acceptance lineage drift");
    }
  }

  metrics(sequenceId: string): WorkTurnMetrics {
    const sequence = this.getRequired(sequenceId);
    const row = this.sqlite.query(`
      SELECT COUNT(*) AS work_turn_count,
        SUM(CASE WHEN origin = 'AUTOMATIC_CONTINUATION' THEN 1 ELSE 0 END) AS automatic_count
      FROM sequenced_work_turns WHERE sequence_id = ?
    `).get(sequenceId) as { work_turn_count: number; automatic_count: number | null };
    return {
      EXTERNAL_HUMAN_SUBMIT_COUNT: sequence.externalHumanSubmitId ? 1 : 0,
      SEQUENCED_CODEX_WORK_TURN_COUNT: row.work_turn_count,
      AUTOMATIC_WORK_TURN_DISPATCH_COUNT: row.automatic_count ?? 0,
    };
  }

  listWorkTurns(sequenceId: string): WorkTurnDispatchRecord[] {
    this.getRequired(sequenceId);
    return (this.sqlite.query(`
      SELECT * FROM sequenced_work_turns WHERE sequence_id = ? ORDER BY ordinal
    `).all(sequenceId) as WorkTurnRow[]).map(decodeWorkTurn);
  }

  private findByWorkflowRunId(workflowRunId: string): WorkTurnSequenceRecord | null {
    const row = this.sqlite.query("SELECT * FROM work_turn_sequences WHERE workflow_run_id = ?")
      .get(workflowRunId) as SequenceRow | null;
    return row ? decodeSequence(row) : null;
  }

  private getRequired(id: string): WorkTurnSequenceRecord {
    const row = this.sqlite.query("SELECT * FROM work_turn_sequences WHERE id = ?").get(id) as SequenceRow | null;
    if (!row) throw new Error(`WorkTurnSequence ${id} was not found`);
    return decodeSequence(row);
  }

  private findWorkTurn(sequenceId: string, ordinal: 1 | 2): WorkTurnDispatchRecord | null {
    const row = this.sqlite.query(`
      SELECT * FROM sequenced_work_turns WHERE sequence_id = ? AND ordinal = ?
    `).get(sequenceId, ordinal) as WorkTurnRow | null;
    return row ? decodeWorkTurn(row) : null;
  }
}

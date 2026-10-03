import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

export type DispatchAttemptState =
  | "PREPARED"
  | "DISPATCHING"
  | "ACKNOWLEDGED"
  | "AMBIGUOUS"
  | "TERMINAL"
  | "SETTLED";

export type DispatchTransport = "exec_json" | "exec_resume";

export interface DispatchAttemptInput {
  threadId: string;
  acceptanceLineageId: string;
  workTurnOrdinal: number;
  dispatchKey: string;
  transport: DispatchTransport;
  payloadDigest: string;
}

export interface DispatchTransitionEvidence {
  evidence?: Record<string, unknown>;
}

export interface DispatchAttemptRecord extends DispatchAttemptInput {
  id: string;
  state: DispatchAttemptState;
  evidence: Record<string, unknown> | null;
  transitionHistory: Array<{
    from: DispatchAttemptState | null;
    to: DispatchAttemptState;
    at: string;
    evidence: Record<string, unknown> | null;
  }>;
  createdAt: string;
  updatedAt: string;
  version: number;
}

interface DispatchAttemptRow {
  id: string;
  thread_id: string;
  acceptance_lineage_id: string;
  work_turn_ordinal: number;
  dispatch_key: string;
  transport: DispatchTransport;
  payload_digest: string;
  state: DispatchAttemptState;
  evidence_json: string;
  transition_history_json: string;
  created_at: string;
  updated_at: string;
  version: number;
}

const TRANSITIONS: Readonly<Record<DispatchAttemptState, readonly DispatchAttemptState[]>> = {
  PREPARED: ["DISPATCHING"],
  DISPATCHING: ["ACKNOWLEDGED", "AMBIGUOUS"],
  ACKNOWLEDGED: ["TERMINAL"],
  AMBIGUOUS: ["ACKNOWLEDGED", "TERMINAL"],
  TERMINAL: ["SETTLED"],
  SETTLED: [],
};

function requiredIdentity(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`DispatchAttempt ${label} is required`);
  return normalized;
}

function normalizeInput(input: DispatchAttemptInput): DispatchAttemptInput {
  if (!Number.isSafeInteger(input.workTurnOrdinal) || input.workTurnOrdinal < 1) {
    throw new Error("DispatchAttempt workTurnOrdinal must be a positive integer");
  }
  if (!/^[0-9a-f]{64}$/i.test(input.payloadDigest)) {
    throw new Error("DispatchAttempt payloadDigest must be a SHA-256 digest");
  }
  return {
    threadId: requiredIdentity(input.threadId, "threadId"),
    acceptanceLineageId: requiredIdentity(input.acceptanceLineageId, "acceptanceLineageId"),
    workTurnOrdinal: input.workTurnOrdinal,
    dispatchKey: requiredIdentity(input.dispatchKey, "dispatchKey"),
    transport: input.transport,
    payloadDigest: input.payloadDigest.toLowerCase(),
  };
}

function decode(row: DispatchAttemptRow): DispatchAttemptRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    acceptanceLineageId: row.acceptance_lineage_id,
    workTurnOrdinal: row.work_turn_ordinal,
    dispatchKey: row.dispatch_key,
    transport: row.transport,
    payloadDigest: row.payload_digest,
    state: row.state,
    evidence: JSON.parse(row.evidence_json) as Record<string, unknown> | null,
    transitionHistory: JSON.parse(row.transition_history_json) as DispatchAttemptRecord["transitionHistory"],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

export class DispatchAttemptStore {
  constructor(private readonly sqlite: Database) {}

  prepare(input: DispatchAttemptInput): DispatchAttemptRecord {
    const normalized = normalizeInput(input);
    const existing = this.findIdentity(normalized);
    if (existing) {
      if (existing.transport !== normalized.transport || existing.payloadDigest !== normalized.payloadDigest) {
        throw new Error("Dispatch identity conflict: existing attempt has different transport or payload");
      }
      return existing;
    }

    const id = randomUUID();
    const at = new Date().toISOString();
    const history = [{ from: null, to: "PREPARED" as const, at, evidence: null }];
    try {
      this.sqlite.query(`
        INSERT INTO dispatch_attempts(
          id, thread_id, acceptance_lineage_id, work_turn_ordinal, dispatch_key, transport,
          payload_digest, state, evidence_json, transition_history_json, created_at, updated_at, version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PREPARED', 'null', ?, ?, ?, 1)
      `).run(id, normalized.threadId, normalized.acceptanceLineageId, normalized.workTurnOrdinal,
        normalized.dispatchKey, normalized.transport, normalized.payloadDigest, JSON.stringify(history), at, at);
    } catch (error) {
      const concurrent = this.findIdentity(normalized);
      if (!concurrent) throw error;
      if (concurrent.transport !== normalized.transport || concurrent.payloadDigest !== normalized.payloadDigest) {
        throw new Error("Dispatch identity conflict: existing attempt has different transport or payload");
      }
      return concurrent;
    }
    return this.getRequired(id);
  }

  get(id: string): DispatchAttemptRecord | null {
    const row = this.sqlite.query("SELECT * FROM dispatch_attempts WHERE id = ?").get(id) as DispatchAttemptRow | null;
    return row ? decode(row) : null;
  }

  listForThread(threadId: string): DispatchAttemptRecord[] {
    return (this.sqlite.query(`
      SELECT * FROM dispatch_attempts WHERE thread_id = ? ORDER BY work_turn_ordinal, created_at, id
    `).all(threadId) as DispatchAttemptRow[]).map(decode);
  }

  transition(id: string, next: DispatchAttemptState, input: DispatchTransitionEvidence = {}): DispatchAttemptRecord {
    const transaction = this.sqlite.transaction(() => {
      const current = this.getRequired(id);
      if (!TRANSITIONS[current.state].includes(next)) {
        throw new Error(`Invalid DispatchAttempt transition ${current.state} -> ${next}`);
      }
      const at = new Date().toISOString();
      const evidence = input.evidence ?? null;
      const history = [...current.transitionHistory, { from: current.state, to: next, at, evidence }];
      const result = this.sqlite.query(`
        UPDATE dispatch_attempts
        SET state = ?, evidence_json = ?, transition_history_json = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND state = ? AND version = ?
      `).run(next, JSON.stringify(evidence), JSON.stringify(history), at, id, current.state, current.version);
      if (result.changes !== 1) {
        throw new Error("DispatchAttempt concurrent transition rejected");
      }
      return this.getRequired(id);
    });
    return transaction();
  }

  private findIdentity(input: DispatchAttemptInput): DispatchAttemptRecord | null {
    const row = this.sqlite.query(`
      SELECT * FROM dispatch_attempts
      WHERE thread_id = ? AND acceptance_lineage_id = ? AND work_turn_ordinal = ? AND dispatch_key = ?
    `).get(input.threadId, input.acceptanceLineageId, input.workTurnOrdinal, input.dispatchKey) as DispatchAttemptRow | null;
    return row ? decode(row) : null;
  }

  private getRequired(id: string): DispatchAttemptRecord {
    const record = this.get(id);
    if (!record) throw new Error(`DispatchAttempt ${id} was not found`);
    return record;
  }
}

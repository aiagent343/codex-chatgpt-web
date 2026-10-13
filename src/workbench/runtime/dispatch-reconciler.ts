import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";

export type DeliveryDisposition = "PROVEN_NEVER_DELIVERED" | "UNKNOWN";
export type ReconciliationAction = "RETRY_SAFE" | "WAITING_USER";

export interface DispatchReconciliationRequest {
  observationId: string;
}

export interface DispatchReconciliationDecision {
  id: string;
  dispatchAttemptId: string;
  observationId: string;
  disposition: DeliveryDisposition;
  action: ReconciliationAction;
  evidenceDigest: string;
  durable: true;
  decidedAt: string;
}

interface DispatchIdentityRow {
  id: string;
  thread_id: string;
  acceptance_lineage_id: string;
  state: string;
}

interface DeliveryObservationRow {
  id: string;
  dispatch_attempt_id: string;
  source: string;
  disposition: DeliveryDisposition;
  observed_thread_id: string;
  observed_acceptance_lineage_id: string;
  proof_digest: string;
  reconciliation_decision_id: string | null;
  reconciliation_decided_at: string | null;
  recorded_at: string;
}

interface ReconciliationDecisionRow {
  id: string;
  dispatch_attempt_id: string;
  observation_id: string;
  disposition: DeliveryDisposition;
  action: ReconciliationAction;
  evidence_digest: string;
  decided_at: string;
}

function requiredIdentity(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`Dispatch reconciliation ${label} is required`);
  return normalized;
}

function validateObservation(row: DeliveryObservationRow, attempt: DispatchIdentityRow): void {
  if (row.source !== "AUTHORITATIVE_TRANSPORT_JOURNAL") {
    throw new Error("Dispatch reconciliation requires a durable authoritative observation");
  }
  if (row.dispatch_attempt_id !== attempt.id
    || row.observed_thread_id !== attempt.thread_id
    || row.observed_acceptance_lineage_id !== attempt.acceptance_lineage_id) {
    throw new Error("Dispatch reconciliation observation identity drift");
  }
  if (row.disposition !== "PROVEN_NEVER_DELIVERED" && row.disposition !== "UNKNOWN") {
    throw new Error("Dispatch reconciliation observation disposition is invalid");
  }
  if (!/^[0-9a-f]{64}$/i.test(row.proof_digest)) {
    throw new Error("Dispatch reconciliation observation proof digest is invalid");
  }
  if ((row.reconciliation_decision_id === null) !== (row.reconciliation_decided_at === null)) {
    throw new Error("Dispatch reconciliation observation decision binding is incomplete");
  }
  if (row.reconciliation_decided_at !== null
    && Number.isNaN(Date.parse(row.reconciliation_decided_at))) {
    throw new Error("Dispatch reconciliation observation decidedAt is invalid");
  }
  if (Number.isNaN(Date.parse(row.recorded_at))) {
    throw new Error("Dispatch reconciliation observation recordedAt is invalid");
  }
}

function observationDigest(row: DeliveryObservationRow): string {
  return createHash("sha256").update(JSON.stringify({
    id: row.id,
    dispatchAttemptId: row.dispatch_attempt_id,
    source: row.source,
    disposition: row.disposition,
    observedThreadId: row.observed_thread_id,
    observedAcceptanceLineageId: row.observed_acceptance_lineage_id,
    proofDigest: row.proof_digest.toLowerCase(),
    reconciliationDecisionId: row.reconciliation_decision_id,
    reconciliationDecidedAt: row.reconciliation_decided_at,
    recordedAt: row.recorded_at,
  })).digest("hex");
}

function expectedAction(disposition: DeliveryDisposition): ReconciliationAction {
  return disposition === "PROVEN_NEVER_DELIVERED" ? "RETRY_SAFE" : "WAITING_USER";
}

function validateDecision(
  row: ReconciliationDecisionRow,
  observation: DeliveryObservationRow,
  attempt: DispatchIdentityRow,
): void {
  validateObservation(observation, attempt);
  if (attempt.state !== "AMBIGUOUS") {
    throw new Error("Dispatch reconciliation requires an AMBIGUOUS attempt");
  }
  if (row.id !== observation.reconciliation_decision_id
    || row.decided_at !== observation.reconciliation_decided_at
    || row.dispatch_attempt_id !== attempt.id
    || row.observation_id !== observation.id
    || row.disposition !== observation.disposition
    || row.action !== expectedAction(observation.disposition)
    || row.evidence_digest !== observationDigest(observation)
    || Number.isNaN(Date.parse(row.decided_at))) {
    throw new Error("Dispatch reconciliation decision drift from authoritative observation");
  }
}

function decode(row: ReconciliationDecisionRow): DispatchReconciliationDecision {
  return {
    id: row.id,
    dispatchAttemptId: row.dispatch_attempt_id,
    observationId: row.observation_id,
    disposition: row.disposition,
    action: row.action,
    evidenceDigest: row.evidence_digest,
    durable: true,
    decidedAt: row.decided_at,
  };
}

export class DispatchReconciler {
  constructor(private readonly sqlite: Database) {}

  reconcile(dispatchAttemptId: string, input: DispatchReconciliationRequest): DispatchReconciliationDecision {
    const attemptId = requiredIdentity(dispatchAttemptId, "dispatchAttemptId");
    const observationId = requiredIdentity(input.observationId, "observationId");
    const transaction = this.sqlite.transaction(() => {
      const attempt = this.findAttempt(attemptId);
      if (!attempt) throw new Error(`DispatchAttempt ${attemptId} was not found`);
      if (attempt.state !== "AMBIGUOUS") {
        throw new Error("Dispatch reconciliation requires an AMBIGUOUS attempt");
      }

      const existing = this.findDecisionRow(attemptId);
      if (existing) {
        if (existing.observation_id !== observationId) {
          throw new Error("Dispatch reconciliation conflict: attempt is already resolved");
        }
        return this.validateAndDecode(existing, attempt);
      }

      const observation = this.findObservation(observationId);
      if (!observation) {
        throw new Error("Dispatch reconciliation requires a durable authoritative observation");
      }
      validateObservation(observation, attempt);
      if (observation.reconciliation_decision_id !== null
        || observation.reconciliation_decided_at !== null) {
        throw new Error("Dispatch reconciliation observation has an orphaned decision binding");
      }

      const id = randomUUID();
      const decidedAt = new Date().toISOString();
      const bound = this.sqlite.query(`
        UPDATE dispatch_delivery_observations
        SET reconciliation_decision_id = ?, reconciliation_decided_at = ?
        WHERE id = ? AND reconciliation_decision_id IS NULL AND reconciliation_decided_at IS NULL
      `).run(id, decidedAt, observationId);
      if (bound.changes !== 1) {
        throw new Error("Dispatch reconciliation could not bind its authoritative observation");
      }
      const boundObservation = this.findObservation(observationId);
      if (!boundObservation) {
        throw new Error("Dispatch reconciliation lost its authoritative observation");
      }
      validateObservation(boundObservation, attempt);
      const action = expectedAction(boundObservation.disposition);
      const evidenceDigest = observationDigest(boundObservation);
      this.sqlite.query(`
        INSERT INTO dispatch_reconciliation_decisions(
          id, dispatch_attempt_id, observation_id, disposition, action, evidence_digest, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, attemptId, observationId, boundObservation.disposition, action, evidenceDigest, decidedAt);
      const committed = this.findDecisionRow(attemptId);
      if (!committed) throw new Error("Dispatch reconciliation decision was not durable");
      return this.validateAndDecode(committed, attempt);
    });
    return transaction();
  }

  getDecision(dispatchAttemptId: string): DispatchReconciliationDecision | null {
    const attemptId = requiredIdentity(dispatchAttemptId, "dispatchAttemptId");
    const row = this.findDecisionRow(attemptId);
    if (!row) return null;
    const attempt = this.findAttempt(attemptId);
    if (!attempt) throw new Error("Dispatch reconciliation decision lost its DispatchAttempt");
    return this.validateAndDecode(row, attempt);
  }

  private validateAndDecode(
    row: ReconciliationDecisionRow,
    attempt: DispatchIdentityRow,
  ): DispatchReconciliationDecision {
    const observation = this.findObservation(row.observation_id);
    if (!observation) {
      throw new Error("Dispatch reconciliation decision lost its authoritative observation");
    }
    validateDecision(row, observation, attempt);
    return decode(row);
  }

  private findAttempt(id: string): DispatchIdentityRow | null {
    return this.sqlite.query(`
      SELECT id, thread_id, acceptance_lineage_id, state FROM dispatch_attempts WHERE id = ?
    `).get(id) as DispatchIdentityRow | null;
  }

  private findObservation(id: string): DeliveryObservationRow | null {
    return this.sqlite.query("SELECT * FROM dispatch_delivery_observations WHERE id = ?")
      .get(id) as DeliveryObservationRow | null;
  }

  private findDecisionRow(dispatchAttemptId: string): ReconciliationDecisionRow | null {
    return this.sqlite.query(`
      SELECT * FROM dispatch_reconciliation_decisions WHERE dispatch_attempt_id = ?
    `).get(dispatchAttemptId) as ReconciliationDecisionRow | null;
  }
}

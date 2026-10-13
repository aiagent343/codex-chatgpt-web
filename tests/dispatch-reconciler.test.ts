import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { DispatchAttemptStore } from "../src/workbench/runtime/dispatch-attempt";
import { DispatchReconciler } from "../src/workbench/runtime/dispatch-reconciler";

const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dispatch-reconciler-"));
  roots.push(root);
  const path = join(root, "workbench.sqlite");
  const database = new WorkbenchDatabase(path);
  const attempts = new DispatchAttemptStore(database.sqlite);
  const reconciler = new DispatchReconciler(database.sqlite);
  const prepared = attempts.prepare({
    threadId: "thread-reconcile-1",
    acceptanceLineageId: "acceptance-reconcile-1",
    workTurnOrdinal: 2,
    dispatchKey: "work-turn-2",
    transport: "exec_resume",
    payloadDigest: "d".repeat(64),
  });
  const dispatching = attempts.transition(prepared.id, "DISPATCHING", {
    evidence: { sendStarted: true },
  });
  const ambiguous = attempts.transition(dispatching.id, "AMBIGUOUS", {
    evidence: { crashWindow: "SEND_COMPLETED_BEFORE_ACK_DURABLE" },
  });
  return { root, path, database, attempts, reconciler, ambiguous };
}

type DeliveryDisposition = "PROVEN_NEVER_DELIVERED" | "UNKNOWN";

function recordAuthoritativeObservation(
  item: ReturnType<typeof fixture>,
  disposition: DeliveryDisposition,
  overrides: Partial<{ observedThreadId: string; observedAcceptanceLineageId: string }> = {},
): string {
  const id = randomUUID();
  item.database.sqlite.query(`
    INSERT INTO dispatch_delivery_observations(
      id, dispatch_attempt_id, source, disposition, observed_thread_id,
      observed_acceptance_lineage_id, proof_digest, recorded_at
    ) VALUES (?, ?, 'AUTHORITATIVE_TRANSPORT_JOURNAL', ?, ?, ?, ?, ?)
  `).run(id, item.ambiguous.id, disposition,
    overrides.observedThreadId ?? item.ambiguous.threadId,
    overrides.observedAcceptanceLineageId ?? item.ambiguous.acceptanceLineageId,
    disposition === "PROVEN_NEVER_DELIVERED" ? "e".repeat(64) : "f".repeat(64),
    new Date().toISOString());
  return id;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TP-08 Dispatch Reconciler", () => {
  test("permits retry only after durable authoritative proof that the dispatch was never delivered", () => {
    const item = fixture();
    const observationId = recordAuthoritativeObservation(item, "PROVEN_NEVER_DELIVERED");
    const decision = item.reconciler.reconcile(item.ambiguous.id, {
      observationId,
    });
    expect(decision).toMatchObject({
      dispatchAttemptId: item.ambiguous.id,
      disposition: "PROVEN_NEVER_DELIVERED",
      action: "RETRY_SAFE",
      durable: true,
    });
    expect(item.reconciler.reconcile(item.ambiguous.id, { observationId }).id).toBe(decision.id);
    expect(item.database.sqlite.query("SELECT COUNT(*) AS count FROM dispatch_reconciliation_decisions").get())
      .toEqual({ count: 1 });
    item.database.close();

    const reopened = new WorkbenchDatabase(item.path);
    expect(new DispatchReconciler(reopened.sqlite).getDecision(item.ambiguous.id))
      .toMatchObject({ id: decision.id, action: "RETRY_SAFE", durable: true });
    reopened.close();
  });

  test("fails closed on unknown delivery and never converts it into a retry", () => {
    const item = fixture();
    const unknownObservationId = recordAuthoritativeObservation(item, "UNKNOWN");
    const decision = item.reconciler.reconcile(item.ambiguous.id, {
      observationId: unknownObservationId,
    });
    expect(decision).toMatchObject({ action: "WAITING_USER", durable: true });
    expect(item.attempts.get(item.ambiguous.id)?.state).toBe("AMBIGUOUS");
    const conflictingObservationId = recordAuthoritativeObservation(item, "PROVEN_NEVER_DELIVERED");
    expect(() => item.reconciler.reconcile(item.ambiguous.id, {
      observationId: conflictingObservationId,
    })).toThrow(/reconciliation conflict|already resolved/i);
    item.database.close();
  });

  test("keeps committed observations and decisions immutable and detects legacy-row tampering", () => {
    const item = fixture();
    const observationId = recordAuthoritativeObservation(item, "PROVEN_NEVER_DELIVERED");
    const decision = item.reconciler.reconcile(item.ambiguous.id, { observationId });
    expect(() => item.database.sqlite.query(`
      UPDATE dispatch_delivery_observations SET proof_digest = ? WHERE id = ?
    `).run("a".repeat(64), observationId)).toThrow(/observation is immutable/i);
    expect(() => item.database.sqlite.query(`
      UPDATE dispatch_reconciliation_decisions SET decided_at = ? WHERE id = ?
    `).run("2099-01-01T00:00:00.000Z", decision.id)).toThrow(/decision is immutable/i);
    item.database.sqlite.exec("DROP TRIGGER trg_dispatch_reconciliation_decision_immutable");
    item.database.sqlite.query(`
      UPDATE dispatch_reconciliation_decisions SET decided_at = ? WHERE id = ?
    `).run("2099-01-01T00:00:00.000Z", decision.id);
    expect(() => item.reconciler.getDecision(item.ambiguous.id))
      .toThrow(/decision drift from authoritative observation/i);
    item.database.close();
  });

  test("rejects deletion of a durable reconciliation decision", () => {
    const item = fixture();
    const observationId = recordAuthoritativeObservation(item, "UNKNOWN");
    const decision = item.reconciler.reconcile(item.ambiguous.id, { observationId });
    expect(() => item.database.sqlite.query(`
      DELETE FROM dispatch_reconciliation_decisions WHERE id = ?
    `).run(decision.id)).toThrow(/foreign key constraint/i);
    expect(item.reconciler.getDecision(item.ambiguous.id)?.id).toBe(decision.id);
    item.database.close();
  });

  test("rejects caller assertions that are not bound to authoritative proof and dispatch identity", () => {
    const item = fixture();
    const identityDriftObservationId = recordAuthoritativeObservation(item, "PROVEN_NEVER_DELIVERED", {
      observedThreadId: "different-thread",
    });
    expect(() => item.reconciler.reconcile(item.ambiguous.id, {
      observationId: identityDriftObservationId,
    })).toThrow(/identity drift/i);
    expect(() => item.reconciler.reconcile(item.ambiguous.id, {
      observationId: randomUUID(),
    })).toThrow(/durable authoritative observation/i);
    expect(item.reconciler.getDecision(item.ambiguous.id)).toBeNull();
    expect(item.attempts.get(item.ambiguous.id)?.state).toBe("AMBIGUOUS");
    item.database.close();
  });
});

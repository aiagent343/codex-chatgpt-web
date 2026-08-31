import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { DispatchAttemptStore } from "../src/workbench/runtime/dispatch-attempt";
import { SequencedWorkTurnStore } from "../src/workbench/runtime/sequenced-work-turns";
import { StableCompletionBarrierStore } from "../src/workbench/runtime/stable-completion-barrier";

const roots: string[] = [];

function fixture(settleRoundOne = true) {
  const root = mkdtempSync(join(tmpdir(), "stable-completion-barrier-"));
  roots.push(root);
  const path = join(root, "workbench.sqlite");
  const database = new WorkbenchDatabase(path);
  const dispatches = new DispatchAttemptStore(database.sqlite);
  const turns = new SequencedWorkTurnStore(database.sqlite);
  const barriers = new StableCompletionBarrierStore(database.sqlite);
  const sequence = turns.create({
    workflowRunId: "workflow-barrier-1",
    threadId: "thread-barrier-1",
    acceptanceLineageId: "acceptance-barrier-1",
  });
  turns.recordExternalHumanSubmit(sequence.id, "human-submit-barrier-1");
  const prepared = dispatches.prepare({
    threadId: sequence.threadId,
    acceptanceLineageId: sequence.acceptanceLineageId,
    workTurnOrdinal: 1,
    dispatchKey: "work-turn-1",
    transport: "exec_json",
    payloadDigest: "1".repeat(64),
  });
  const dispatching = dispatches.transition(prepared.id, "DISPATCHING");
  turns.recordWorkTurnDispatch(sequence.id, {
    ordinal: 1,
    origin: "EXTERNAL_HUMAN",
    dispatchAttemptId: dispatching.id,
  });
  dispatches.transition(dispatching.id, "ACKNOWLEDGED");
  dispatches.transition(dispatching.id, "TERMINAL");
  if (settleRoundOne) dispatches.transition(dispatching.id, "SETTLED");
  return { root, path, database, dispatches, turns, barriers, sequence, round1DispatchId: dispatching.id };
}

type AuthorityOverrides = Partial<{
  expectedThreadId: string;
  observedThreadId: string;
  acceptanceLineageId: string;
  harnessTerminal: number;
  workTurnTerminal: number;
  finalAgentMessageDurable: number;
  itemsTerminal: number;
  operationsTerminal: number;
  unknownOperationCount: number;
  pendingApprovalCount: number;
  pendingUserInputCount: number;
  streamDrained: number;
  providerInFlightCount: number;
  sqliteCommitted: number;
  checkpointCommitted: number;
  outboxCommitted: number;
  deterministicOracleStatus: "PASS" | "FAIL";
}>;

function recordAuthorityEvidence(item: ReturnType<typeof fixture>, overrides: AuthorityOverrides = {}): string {
  const id = randomUUID();
  const evidence = {
    expectedThreadId: item.sequence.threadId,
    observedThreadId: item.sequence.threadId,
    acceptanceLineageId: item.sequence.acceptanceLineageId,
    harnessTerminal: 1,
    workTurnTerminal: 1,
    finalAgentMessageDurable: 1,
    itemsTerminal: 1,
    operationsTerminal: 1,
    unknownOperationCount: 0,
    pendingApprovalCount: 0,
    pendingUserInputCount: 0,
    streamDrained: 1,
    providerInFlightCount: 0,
    sqliteCommitted: 1,
    checkpointCommitted: 1,
    outboxCommitted: 1,
    deterministicOracleStatus: "PASS" as const,
    ...overrides,
  };
  item.database.sqlite.query(`
    INSERT INTO round_one_completion_authority(
      id, sequence_id, round_one_dispatch_attempt_id, source, expected_thread_id, observed_thread_id,
      acceptance_lineage_id, harness_terminal, work_turn_terminal, final_agent_message_durable,
      items_terminal, operations_terminal, unknown_operation_count, pending_approval_count,
      pending_user_input_count, stream_drained, provider_in_flight_count, sqlite_committed,
      checkpoint_committed, outbox_committed, deterministic_oracle_status, recorded_at
    ) VALUES (?, ?, ?, 'CANONICAL_RUNTIME_AGGREGATE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, item.sequence.id, item.round1DispatchId, evidence.expectedThreadId, evidence.observedThreadId,
    evidence.acceptanceLineageId, evidence.harnessTerminal, evidence.workTurnTerminal,
    evidence.finalAgentMessageDurable, evidence.itemsTerminal, evidence.operationsTerminal,
    evidence.unknownOperationCount, evidence.pendingApprovalCount, evidence.pendingUserInputCount,
    evidence.streamDrained, evidence.providerInFlightCount, evidence.sqliteCommitted,
    evidence.checkpointCommitted, evidence.outboxCommitted, evidence.deterministicOracleStatus,
    new Date().toISOString());
  return id;
}

function barrierRequest(item: ReturnType<typeof fixture>, authorityEvidenceId: string) {
  return {
    sequenceId: item.sequence.id,
    roundOneDispatchAttemptId: item.round1DispatchId,
    authorityEvidenceId,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TP-07 Stable Completion Barrier", () => {
  test("rejects caller self-proof when no durable authoritative evidence row exists", () => {
    const item = fixture();
    expect(() => item.barriers.commitRoundOne(barrierRequest(item, randomUUID())))
      .toThrow(/durable authoritative evidence/i);
    item.database.close();
  });

  test("persists a complete Round 1 snapshot before unlocking Round 2", () => {
    const item = fixture();
    const round2 = item.dispatches.prepare({
      threadId: item.sequence.threadId,
      acceptanceLineageId: item.sequence.acceptanceLineageId,
      workTurnOrdinal: 2,
      dispatchKey: "work-turn-2",
      transport: "exec_resume",
      payloadDigest: "2".repeat(64),
    });
    item.dispatches.transition(round2.id, "DISPATCHING");

    expect(() => item.turns.recordWorkTurnDispatch(item.sequence.id, {
      ordinal: 2,
      origin: "AUTOMATIC_CONTINUATION",
      dispatchAttemptId: round2.id,
    })).toThrow(/stable completion barrier/i);

    const authorityEvidenceId = recordAuthorityEvidence(item);
    const snapshot = item.barriers.commitRoundOne(barrierRequest(item, authorityEvidenceId));
    expect(snapshot).toMatchObject({ committed: true, authorityEvidenceId });
    expect(item.barriers.assertRoundTwoReady(item.sequence.id).id).toBe(snapshot.id);
    item.database.close();

    const reopened = new WorkbenchDatabase(item.path);
    const reopenedTurns = new SequencedWorkTurnStore(reopened.sqlite);
    const reopenedBarriers = new StableCompletionBarrierStore(reopened.sqlite);
    expect(reopenedBarriers.assertRoundTwoReady(item.sequence.id).id).toBe(snapshot.id);
    expect(reopenedTurns.recordWorkTurnDispatch(item.sequence.id, {
      ordinal: 2,
      origin: "AUTOMATIC_CONTINUATION",
      dispatchAttemptId: round2.id,
    }).ordinal).toBe(2);
    reopened.close();
  });

  test("fails closed when any durable authoritative Round 1 condition is incomplete", () => {
    const item = fixture();
    const invalidEvidence: AuthorityOverrides[] = [
      { harnessTerminal: 0 },
      { workTurnTerminal: 0 },
      { finalAgentMessageDurable: 0 },
      { itemsTerminal: 0 },
      { operationsTerminal: 0 },
      { unknownOperationCount: 1 },
      { pendingApprovalCount: 1 },
      { pendingUserInputCount: 1 },
      { streamDrained: 0 },
      { providerInFlightCount: 1 },
      { sqliteCommitted: 0 },
      { checkpointCommitted: 0 },
      { outboxCommitted: 0 },
      { deterministicOracleStatus: "FAIL" },
    ];
    for (const invalid of invalidEvidence) {
      const authorityEvidenceId = recordAuthorityEvidence(item, invalid);
      expect(() => item.barriers.commitRoundOne(barrierRequest(item, authorityEvidenceId)))
        .toThrow(/stable completion barrier requires/i);
    }
    const driftEvidenceId = recordAuthorityEvidence(item, { observedThreadId: "thread-drift" });
    expect(() => item.barriers.commitRoundOne(barrierRequest(item, driftEvidenceId)))
      .toThrow(/thread identity/i);
    expect(() => item.barriers.assertRoundTwoReady(item.sequence.id))
      .toThrow(/stable completion barrier/i);
    item.database.close();
  });

  test("requires the authoritative Round 1 dispatch to be SETTLED and commits idempotently", () => {
    const unsettled = fixture(false);
    const unsettledEvidenceId = recordAuthorityEvidence(unsettled);
    expect(() => unsettled.barriers.commitRoundOne(barrierRequest(unsettled, unsettledEvidenceId)))
      .toThrow(/DispatchAttempt SETTLED/i);
    unsettled.database.close();

    const item = fixture();
    const authorityEvidenceId = recordAuthorityEvidence(item);
    const request = barrierRequest(item, authorityEvidenceId);
    const first = item.barriers.commitRoundOne(request);
    expect(item.barriers.commitRoundOne(request).id).toBe(first.id);
    expect(item.database.sqlite.query("SELECT COUNT(*) AS count FROM turn_barrier_snapshots").get())
      .toEqual({ count: 1 });
    expect(() => item.database.sqlite.query(`
      UPDATE round_one_completion_authority SET provider_in_flight_count = 1 WHERE id = ?
    `).run(authorityEvidenceId)).toThrow(/authority evidence is immutable/i);
    expect(item.barriers.assertRoundTwoReady(item.sequence.id).id).toBe(first.id);
    item.database.close();
  });

  test("rejects direct SQLite tampering of a committed barrier snapshot", () => {
    const item = fixture();
    const authorityEvidenceId = recordAuthorityEvidence(item);
    item.barriers.commitRoundOne(barrierRequest(item, authorityEvidenceId));
    expect(() => item.database.sqlite.query(`
      UPDATE turn_barrier_snapshots SET expected_thread_id = 'evil-thread' WHERE sequence_id = ?
    `).run(item.sequence.id)).toThrow(/barrier snapshot is immutable/i);
    item.database.sqlite.exec("DROP TRIGGER trg_turn_barrier_snapshots_immutable");
    item.database.sqlite.query(`
      UPDATE turn_barrier_snapshots SET expected_thread_id = 'evil-thread' WHERE sequence_id = ?
    `).run(item.sequence.id);
    expect(() => item.barriers.assertRoundTwoReady(item.sequence.id))
      .toThrow(/snapshot drift from authoritative evidence/i);
    item.database.sqlite.query(`
      UPDATE turn_barrier_snapshots
      SET expected_thread_id = ?, committed_at = '2099-01-01T00:00:00.000Z'
      WHERE sequence_id = ?
    `).run(item.sequence.threadId, item.sequence.id);
    expect(() => item.barriers.assertRoundTwoReady(item.sequence.id))
      .toThrow(/snapshot drift from authoritative evidence/i);
    item.database.close();
  });
});

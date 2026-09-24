import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { encodeCodexAgentLoopHandoff } from "../src/workbench/mission/agent-loop-handoff";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import type { MissionStatus } from "../src/workbench/mission/types";
import { DispatchAttemptStore, type DispatchAttemptState } from "../src/workbench/runtime/dispatch-attempt";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { SequencedWorkTurnStore } from "../src/workbench/runtime/sequenced-work-turns";

const roots: string[] = [];
const databases: WorkbenchDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) { try { database.close(); } catch {} }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "durable-work-turn-startup-"));
  roots.push(root);
  const path = join(root, "workbench.sqlite");
  const database = new WorkbenchDatabase(path);
  databases.push(database);
  const attempts = new DispatchAttemptStore(database.sqlite);
  const sequences = new SequencedWorkTurnStore(database.sqlite);
  const coordinator = new DurableWorkTurnCoordinator(database.sqlite, new MissionRepository(database));
  return { path, database, attempts, sequences, coordinator };
}

function ledgerSnapshot(database: WorkbenchDatabase): string {
  return JSON.stringify(["missions", "mission_attempts", "mission_operations", "mission_controls",
    "dispatch_attempts", "work_turn_sequences", "sequenced_work_turns", "round_one_completion_authority",
    "turn_barrier_snapshots", "mission_checkpoints", "mission_journal_outbox"]
    .map(table => database.sqlite.query(`SELECT * FROM ${table} ORDER BY rowid`).all()));
}

function createAttempt(value: ReturnType<typeof fixture>, state: DispatchAttemptState, ordinal: 1 | 2 = 1) {
  const suffix = `${state.toLowerCase()}-${ordinal}`;
  const repository = new MissionRepository(value.database);
  const conversation = value.database.createConversation({ cwd: tmpdir(), model: "chatgpt-web/high", effort: "high" });
  const mission = new PostToolRecoveryCoordinator(repository).createTurnMission({
    conversationId: conversation.id, title: suffix, goal: "isolated startup boundary", threadId: `thread-${suffix}`,
  });
  const sequence = value.sequences.create({
    workflowRunId: mission.mission.id,
    threadId: `thread-${suffix}`,
    acceptanceLineageId: `acceptance-${suffix}`,
  });
  value.sequences.recordExternalHumanSubmit(sequence.id, `submit-${suffix}`);
  let attempt = value.attempts.prepare({
    threadId: sequence.threadId,
    acceptanceLineageId: sequence.acceptanceLineageId,
    workTurnOrdinal: ordinal,
    dispatchKey: `dispatch-${suffix}`,
    transport: ordinal === 1 ? "exec_json" : "exec_resume",
    payloadDigest: "a".repeat(64),
  });
  if (state !== "PREPARED") {
    attempt = value.attempts.transition(attempt.id, "DISPATCHING");
    value.sequences.recordWorkTurnDispatch(sequence.id, {
      ordinal,
      origin: ordinal === 1 ? "EXTERNAL_HUMAN" : "AUTOMATIC_CONTINUATION",
      dispatchAttemptId: attempt.id,
    });
  }
  if (["ACKNOWLEDGED", "TERMINAL", "SETTLED"].includes(state)) {
    attempt = value.attempts.transition(attempt.id, "ACKNOWLEDGED");
  }
  if (["TERMINAL", "SETTLED"].includes(state)) {
    attempt = value.attempts.transition(attempt.id, "TERMINAL");
  }
  if (state === "SETTLED") attempt = value.attempts.transition(attempt.id, "SETTLED");
  if (state === "AMBIGUOUS") attempt = value.attempts.transition(attempt.id, "AMBIGUOUS");
  return { sequence, attempt, mission, repository };
}

describe("DurableWorkTurnCoordinator startup recovery", () => {
  for (const state of ["PREPARED", "DISPATCHING", "ACKNOWLEDGED", "AMBIGUOUS", "TERMINAL"] as const) {
    for (const status of ["CANCELLED", "FAILED_TERMINAL", "COMPLETED", "WAITING_USER", "PAUSED"] as const) {
      test(`startup preserves ${status} Mission ${state} history without making it replayable`, () => {
        const value = fixture();
        const item = createAttempt(value, state);
        if (status === "PAUSED") {
          item.repository.requestPause(item.mission.mission.id, item.mission.mission.fencingToken, "RUNNING");
          item.repository.commitPause(item.mission.mission.id, item.mission.mission.fencingToken);
        } else if (status === "COMPLETED") {
          // Seed inconsistent legacy input in this temporary DB, not a successful task.
          // Startup must preserve it, not infer authority or manufacture a verifier PASS.
          value.database.sqlite.query("UPDATE missions SET status='COMPLETED' WHERE id=?").run(item.mission.mission.id);
        } else {
          item.repository.transitionMission(item.mission.mission.id, status as MissionStatus, item.mission.mission.fencingToken);
        }
        const before = ledgerSnapshot(value.database);
        value.database.close();
        for (let restart = 0; restart < 2; restart += 1) {
          const reopened = new WorkbenchDatabase(value.path);
          databases.push(reopened);
          const coordinator = new DurableWorkTurnCoordinator(reopened.sqlite, new MissionRepository(reopened));
          const report = coordinator.recoverOnStartup();
          expect(report.preservedInactiveMissionIdentities.map(row => row.identity)).toEqual([item.attempt.id]);
          expect(report.preparedSafeToSend).toEqual([]);
          expect(report.interruptedAfterAcknowledgement).toEqual([]);
          expect(report.settledFromTerminal).toEqual([]);
          expect(report.hardBlocked).toEqual([]);
          expect(coordinator.assessAutomaticMissionRecovery(item.mission.mission.id).allowed).toBe(false);
          expect(ledgerSnapshot(reopened)).toBe(before);
          reopened.close();
        }
      });
    }
  }

  test("pause request blocks startup settlement and automatic continuation before any write", () => {
    const value = fixture();
    const item = createAttempt(value, "ACKNOWLEDGED");
    item.repository.requestPause(item.mission.mission.id, item.mission.mission.fencingToken, "RUNNING");
    const before = ledgerSnapshot(value.database);
    const context = { sequenceId: item.sequence.id, workflowRunId: item.mission.mission.id,
      acceptanceLineageId: item.sequence.acceptanceLineageId, ordinal: 1 as const,
      dispatchAttemptId: item.attempt.id, threadId: item.sequence.threadId,
      itemStartedIds: new Set<string>(), itemCompletedIds: new Set<string>(),
      pendingApprovalCount: 0, pendingUserInputCount: 0 };
    expect(value.coordinator.recoverOnStartup().preservedInactiveMissionIdentities).toEqual([
      { identity: item.attempt.id, missionId: item.mission.mission.id,
        reason: "MISSION_PAUSE_REQUIRES_EXPLICIT_RESUME" },
    ]);
    expect(() => value.coordinator.beginAutomaticContinuation(context,
      { threadId: item.sequence.threadId, dispatchKey: "must-not-prepare", payload: "continue" }))
      .toThrow("MISSION_PAUSE_REQUIRES_EXPLICIT_RESUME");
    expect(ledgerSnapshot(value.database)).toBe(before);
  });

  test("inactive Mission authority is preserved without rebuilding a barrier after database reopen", () => {
    const value = fixture();
    const item = createAttempt(value, "SETTLED");
    // Deliberately incomplete legacy authority in an isolated fixture, not a claimed PASS.
    value.database.sqlite.query(`INSERT INTO round_one_completion_authority(
      id, sequence_id, round_one_dispatch_attempt_id, source, expected_thread_id, observed_thread_id,
      acceptance_lineage_id, harness_terminal, work_turn_terminal, final_agent_message_durable,
      items_terminal, operations_terminal, unknown_operation_count, pending_approval_count,
      pending_user_input_count, stream_drained, provider_in_flight_count, sqlite_committed,
      checkpoint_committed, outbox_committed, deterministic_oracle_status, recorded_at
    ) VALUES (?, ?, ?, 'CANONICAL_RUNTIME_AGGREGATE', ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'FAIL', ?)`)
      .run("inactive-authority", item.sequence.id, item.attempt.id, item.sequence.threadId,
        item.sequence.threadId, item.sequence.acceptanceLineageId, new Date().toISOString());
    item.repository.transitionMission(item.mission.mission.id, "CANCELLED", item.mission.mission.fencingToken);
    const before = ledgerSnapshot(value.database);
    value.database.close();
    const reopened = new WorkbenchDatabase(value.path);
    databases.push(reopened);
    const coordinator = new DurableWorkTurnCoordinator(reopened.sqlite, new MissionRepository(reopened));
    const report = coordinator.recoverOnStartup();
    expect(report.preservedInactiveMissionIdentities.map(row => row.identity)).toEqual([item.sequence.id]);
    expect(report.rebuiltBarrierSequenceIds).toEqual([]);
    expect(report.validatedBarrierSequenceIds).toEqual([]);
    expect(report.hardBlocked).toEqual([]);
    expect(coordinator.assessAutomaticMissionRecovery(item.mission.mission.id)).toEqual({
      allowed: false, reason: "MISSION_NOT_AUTOMATICALLY_RECOVERABLE:CANCELLED",
    });
    expect(ledgerSnapshot(reopened)).toBe(before);
  });

  test("startup acknowledged settlement is atomic and resumes only its incomplete local transaction", () => {
    const value = fixture();
    const item = createAttempt(value, "ACKNOWLEDGED");
    value.database.sqlite.exec(`CREATE TRIGGER reject_startup_settlement BEFORE UPDATE OF state ON dispatch_attempts
      WHEN NEW.state='SETTLED' BEGIN SELECT RAISE(ABORT, 'simulated startup crash'); END`);
    const before = ledgerSnapshot(value.database);
    const failed = value.coordinator.recoverOnStartup();
    expect(failed.hardBlocked).toEqual([{ identity: item.attempt.id, reason: "simulated startup crash" }]);
    expect(failed.interruptedAfterAcknowledgement).toEqual([]);
    expect(ledgerSnapshot(value.database)).toBe(before);
    value.database.sqlite.exec("DROP TRIGGER reject_startup_settlement");
    value.database.close();
    const reopened = new WorkbenchDatabase(value.path);
    databases.push(reopened);
    const coordinator = new DurableWorkTurnCoordinator(reopened.sqlite, new MissionRepository(reopened));
    expect(coordinator.recoverOnStartup().interruptedAfterAcknowledgement).toEqual([item.attempt.id]);
    expect(new DispatchAttemptStore(reopened.sqlite).get(item.attempt.id)?.evidence)
      .toMatchObject({ successful: false, interrupted: true, blindReplayAllowed: false });
    expect(coordinator.assessAutomaticMissionRecovery(item.mission.mission.id).allowed).toBe(false);
    expect(reopened.sqlite.query("SELECT COUNT(*) AS count FROM dispatch_attempts").get()).toEqual({ count: 1 });
    expect(reopened.sqlite.query("SELECT COUNT(*) AS count FROM mission_operations").get()).toEqual({ count: 0 });
  });

  test("unbound dispatch fails closed and does not rewrite its ACKNOWLEDGED evidence", () => {
    const value = fixture();
    const context = value.coordinator.beginExternal({ workflowRunId: "missing-mission",
      knownThreadId: "missing-thread", acceptanceLineageId: "missing-lineage",
      externalHumanSubmitId: "missing-submit", dispatchKey: "missing-dispatch", payload: "work" });
    value.coordinator.markDispatching(context);
    value.coordinator.observe(context, { type: "thread.started", thread_id: "missing-thread" });
    const before = value.attempts.get(context.dispatchAttemptId);
    expect(value.coordinator.recoverOnStartup().hardBlocked).toEqual([
      { identity: context.dispatchAttemptId, reason: "DURABLE_WORK_TURN_MISSION_MISSING" },
    ]);
    expect(value.attempts.get(context.dispatchAttemptId)).toEqual(before);
    expect(value.coordinator.assessAutomaticMissionRecovery("missing-mission").allowed).toBe(false);
    value.database.close();
  });

  test("rolls Round 1 settlement back atomically when authority evidence is invalid", () => {
    const value = fixture();
    const conversation = value.database.createConversation({ cwd: tmpdir(),
      model: "chatgpt-web/high", effort: "high" });
    const recovery = new PostToolRecoveryCoordinator(new MissionRepository(value.database), {
      instanceId: "durable-work-turn-atomic-test",
    });
    const mission = recovery.createTurnMission({ conversationId: conversation.id, title: "atomic",
      goal: "prove atomic barrier", threadId: "thread-atomic" });
    const acceptance = recovery.repository.getAcceptanceContract(mission.mission.id)!;
    if (!acceptance.contractId) throw new Error("test acceptance lineage missing");
    const context = value.coordinator.beginExternal({ workflowRunId: mission.mission.id,
      knownThreadId: "thread-atomic", acceptanceLineageId: acceptance.contractId,
      externalHumanSubmitId: "submit-atomic", dispatchKey: `${mission.mission.id}:work-turn:1`, payload: "atomic" });
    expect(value.attempts.get(context.dispatchAttemptId)?.state).toBe("PREPARED");
    value.coordinator.markDispatching(context);
    value.coordinator.observe(context, { type: "thread.started", thread_id: "thread-atomic" });
    const finalMessage = encodeCodexAgentLoopHandoff({ schemaVersion: 1,
      kind: "COMPLETED_OPERATION_RECONCILIATION", missionId: mission.mission.id,
      operationIds: ["not-a-durable-operation"], traceId: "atomic-trace" });

    expect(() => value.coordinator.settleRoundOneAndCommitBarrier(context, {
      exitCode: 0, threadId: "thread-atomic", stderr: "", cancelled: false,
    }, { missionId: mission.mission.id, threadId: "thread-atomic", finalMessage }))
      .toThrow("non-durable Operation");
    const dispatch = value.attempts.get(context.dispatchAttemptId)!;
    expect(dispatch).toMatchObject({ state: "ACKNOWLEDGED", transport: "exec_resume" });
    expect(dispatch.transitionHistory.map(item => item.to)).toEqual(["PREPARED", "DISPATCHING", "ACKNOWLEDGED"]);
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM round_one_completion_authority").get())
      .toEqual({ count: 0 });
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM turn_barrier_snapshots").get())
      .toEqual({ count: 0 });
    expect(value.database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE state_json LIKE '%WORK_TURN_FINAL_DURABLE%'`).get()).toEqual({ count: 0 });
    value.database.close();
  });

  test("fails closed at every non-settled restart boundary without blind replay", () => {
    const value = fixture();
    const prepared = createAttempt(value, "PREPARED");
    const dispatching = createAttempt(value, "DISPATCHING");
    const acknowledged = createAttempt(value, "ACKNOWLEDGED");
    const ambiguous = createAttempt(value, "AMBIGUOUS");
    const terminal = createAttempt(value, "TERMINAL");

    const report = value.coordinator.recoverOnStartup();

    expect(report).toMatchObject({
      preparedSafeToSend: [prepared.attempt.id],
      ambiguousAwaitingProof: [dispatching.attempt.id, ambiguous.attempt.id],
      interruptedAfterAcknowledgement: [acknowledged.attempt.id],
      settledFromTerminal: [terminal.attempt.id],
      hardBlocked: [],
    });
    expect(value.attempts.get(prepared.attempt.id)?.state).toBe("PREPARED");
    expect(value.attempts.get(dispatching.attempt.id)?.state).toBe("AMBIGUOUS");
    expect(value.attempts.get(ambiguous.attempt.id)?.state).toBe("AMBIGUOUS");
    expect(value.attempts.get(acknowledged.attempt.id)?.state).toBe("SETTLED");
    expect(value.attempts.get(terminal.attempt.id)?.state).toBe("SETTLED");
    for (const attemptId of [dispatching.attempt.id, ambiguous.attempt.id]) {
      const history = value.attempts.get(attemptId)!.transitionHistory;
      const ambiguousIndex = history.findIndex(item => item.to === "AMBIGUOUS");
      expect(history.slice(ambiguousIndex + 1).some(item => item.to === "DISPATCHING")).toBe(false);
    }

    const repeated = value.coordinator.recoverOnStartup();
    expect(repeated.ambiguousAwaitingProof).toEqual([dispatching.attempt.id, ambiguous.attempt.id]);
    expect(repeated.interruptedAfterAcknowledgement).toEqual([]);
    expect(repeated.settledFromTerminal).toEqual([]);
    expect(repeated.hardBlocked).toEqual([]);
    value.database.close();
  });
});

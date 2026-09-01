import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { encodeCodexAgentLoopHandoff } from "../src/workbench/mission/agent-loop-handoff";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { DispatchAttemptStore, type DispatchAttemptState } from "../src/workbench/runtime/dispatch-attempt";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { SequencedWorkTurnStore } from "../src/workbench/runtime/sequenced-work-turns";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "durable-work-turn-startup-"));
  roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const attempts = new DispatchAttemptStore(database.sqlite);
  const sequences = new SequencedWorkTurnStore(database.sqlite);
  const coordinator = new DurableWorkTurnCoordinator(database.sqlite, new MissionRepository(database));
  return { database, attempts, sequences, coordinator };
}

function createAttempt(value: ReturnType<typeof fixture>, state: DispatchAttemptState, ordinal: 1 | 2 = 1) {
  const suffix = `${state.toLowerCase()}-${ordinal}`;
  const sequence = value.sequences.create({
    workflowRunId: `workflow-${suffix}`,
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
  return { sequence, attempt };
}

describe("DurableWorkTurnCoordinator startup recovery", () => {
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

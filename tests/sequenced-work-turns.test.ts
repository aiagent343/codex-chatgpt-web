import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { DispatchAttemptStore } from "../src/workbench/runtime/dispatch-attempt";
import { SequencedWorkTurnStore } from "../src/workbench/runtime/sequenced-work-turns";

const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sequenced-work-turns-"));
  roots.push(root);
  const path = join(root, "workbench.sqlite");
  const database = new WorkbenchDatabase(path);
  const store = new SequencedWorkTurnStore(database.sqlite);
  const dispatches = new DispatchAttemptStore(database.sqlite);
  return { path, database, store, dispatches };
}

function dispatch(item: ReturnType<typeof fixture>, ordinal: 1 | 2,
  threadId: string, acceptanceLineageId: string) {
  const prepared = item.dispatches.prepare({
    threadId,
    acceptanceLineageId,
    workTurnOrdinal: ordinal,
    dispatchKey: `work-turn-${ordinal}`,
    transport: ordinal === 1 ? "exec_json" : "exec_resume",
    payloadDigest: String(ordinal).repeat(64),
  });
  return item.dispatches.transition(prepared.id, "DISPATCHING");
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TP-06 two sequenced WORK Turns", () => {
  test("counts one human submit and one automatic continuation as two WORK Turns", () => {
    const item = fixture();
    const sequence = item.store.create({
      workflowRunId: "workflow-1",
      threadId: "thread-1",
      acceptanceLineageId: "acceptance-1",
    });

    item.store.recordExternalHumanSubmit(sequence.id, "human-submit-1");
    const round1 = dispatch(item, 1, sequence.threadId, sequence.acceptanceLineageId);
    item.store.recordWorkTurnDispatch(sequence.id, {
      ordinal: 1,
      origin: "EXTERNAL_HUMAN",
      dispatchAttemptId: round1.id,
    });
    item.store.recordInternalTurn(sequence.id, { turnId: "plan-1", kind: "PLAN" });
    item.store.recordInternalTurn(sequence.id, { turnId: "verify-1", kind: "VERIFICATION" });
    item.store.recordInternalTurn(sequence.id, { turnId: "repair-1", kind: "REPAIR" });
    item.store.recordInternalTurn(sequence.id, { turnId: "recovery-1", kind: "RECOVERY" });
    const round2 = dispatch(item, 2, sequence.threadId, sequence.acceptanceLineageId);
    item.store.recordWorkTurnDispatch(sequence.id, {
      ordinal: 2,
      origin: "AUTOMATIC_CONTINUATION",
      dispatchAttemptId: round2.id,
    });

    expect(item.store.metrics(sequence.id)).toEqual({
      EXTERNAL_HUMAN_SUBMIT_COUNT: 1,
      SEQUENCED_CODEX_WORK_TURN_COUNT: 2,
      AUTOMATIC_WORK_TURN_DISPATCH_COUNT: 1,
    });
    expect(item.store.listWorkTurns(sequence.id).map(turn => [turn.ordinal, turn.origin])).toEqual([
      [1, "EXTERNAL_HUMAN"],
      [2, "AUTOMATIC_CONTINUATION"],
    ]);
    item.database.close();

    const reopened = new WorkbenchDatabase(item.path);
    expect(new SequencedWorkTurnStore(reopened.sqlite).metrics(sequence.id))
      .toEqual({
        EXTERNAL_HUMAN_SUBMIT_COUNT: 1,
        SEQUENCED_CODEX_WORK_TURN_COUNT: 2,
        AUTOMATIC_WORK_TURN_DISPATCH_COUNT: 1,
      });
    reopened.close();
  });

  test("fails closed on a second external submit, duplicate dispatch, or lineage drift", () => {
    const item = fixture();
    const sequence = item.store.create({
      workflowRunId: "workflow-2",
      threadId: "thread-2",
      acceptanceLineageId: "acceptance-2",
    });
    item.store.recordExternalHumanSubmit(sequence.id, "human-submit-2");
    expect(() => item.store.recordExternalHumanSubmit(sequence.id, "human-submit-3"))
      .toThrow(/exactly one external human submit/i);

    const dispatchAttempt = dispatch(item, 1, sequence.threadId, sequence.acceptanceLineageId);
    const round1 = {
      ordinal: 1 as const,
      origin: "EXTERNAL_HUMAN" as const,
      dispatchAttemptId: dispatchAttempt.id,
    };
    item.store.recordWorkTurnDispatch(sequence.id, round1);
    expect(item.store.recordWorkTurnDispatch(sequence.id, round1).dispatchAttemptId)
      .toBe(round1.dispatchAttemptId);
    expect(() => item.store.recordWorkTurnDispatch(sequence.id, {
      ...round1,
      dispatchAttemptId: "duplicate-round-1",
    })).toThrow(/work turn dispatch conflict/i);
    expect(() => item.store.assertIdentity(sequence.id, {
      threadId: "thread-other",
      acceptanceLineageId: "acceptance-2",
    })).toThrow(/thread identity drift/i);
    expect(() => item.store.create({
      workflowRunId: "workflow-2",
      threadId: "thread-other",
      acceptanceLineageId: "acceptance-2",
    })).toThrow(/thread identity drift/i);
    item.database.close();
  });

  test("requires the automatic Round 2 continuation to use exec resume", () => {
    const item = fixture();
    const sequence = item.store.create({
      workflowRunId: "workflow-3",
      threadId: "thread-3",
      acceptanceLineageId: "acceptance-3",
    });
    item.store.recordExternalHumanSubmit(sequence.id, "human-submit-3");
    const round1 = dispatch(item, 1, sequence.threadId, sequence.acceptanceLineageId);
    item.store.recordWorkTurnDispatch(sequence.id, {
      ordinal: 1,
      origin: "EXTERNAL_HUMAN",
      dispatchAttemptId: round1.id,
    });
    const wrongRound2 = item.dispatches.prepare({
      threadId: sequence.threadId,
      acceptanceLineageId: sequence.acceptanceLineageId,
      workTurnOrdinal: 2,
      dispatchKey: "wrong-round-2",
      transport: "exec_json",
      payloadDigest: "3".repeat(64),
    });
    item.dispatches.transition(wrongRound2.id, "DISPATCHING");

    expect(() => item.store.recordWorkTurnDispatch(sequence.id, {
      ordinal: 2,
      origin: "AUTOMATIC_CONTINUATION",
      dispatchAttemptId: wrongRound2.id,
    })).toThrow(/Round 2.*exec_resume/i);
    item.database.close();
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { DispatchAttemptStore } from "../src/workbench/runtime/dispatch-attempt";

const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dispatch-attempt-"));
  roots.push(root);
  const path = join(root, "workbench.sqlite");
  const database = new WorkbenchDatabase(path);
  const store = new DispatchAttemptStore(database.sqlite);
  return { path, database, store };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TP-05 durable DispatchAttempt", () => {
  test("persists one dispatch identity and returns the same attempt for an idempotent prepare", () => {
    const first = fixture();
    const input = {
      threadId: "thread-1",
      acceptanceLineageId: "acceptance-1",
      workTurnOrdinal: 1,
      dispatchKey: "work-turn-1",
      transport: "exec_json" as const,
      payloadDigest: "a".repeat(64),
    };

    const prepared = first.store.prepare(input);
    expect(prepared).toMatchObject({ ...input, state: "PREPARED" });
    expect(first.store.prepare(input).id).toBe(prepared.id);
    expect(first.store.listForThread(input.threadId)).toHaveLength(1);
    first.database.close();

    const reopened = new WorkbenchDatabase(first.path);
    const durable = new DispatchAttemptStore(reopened.sqlite).get(prepared.id);
    expect(durable).toMatchObject({ ...input, id: prepared.id, state: "PREPARED" });
    reopened.close();
  });

  test("records the authoritative lifecycle and fails closed on duplicate or skipped transitions", () => {
    const item = fixture();
    const input = {
      threadId: "thread-2",
      acceptanceLineageId: "acceptance-2",
      workTurnOrdinal: 2,
      dispatchKey: "work-turn-2",
      transport: "exec_resume" as const,
      payloadDigest: "b".repeat(64),
    };
    const prepared = item.store.prepare(input);

    expect(() => item.store.prepare({ ...input, payloadDigest: "c".repeat(64) }))
      .toThrow(/dispatch identity conflict/i);
    expect(() => item.store.transition(prepared.id, "SETTLED"))
      .toThrow(/invalid DispatchAttempt transition/i);

    const dispatching = item.store.transition(prepared.id, "DISPATCHING");
    const ambiguous = item.store.transition(dispatching.id, "AMBIGUOUS", {
      evidence: { reason: "send completed before durable acknowledgement" },
    });
    expect(ambiguous).toMatchObject({ state: "AMBIGUOUS" });
    expect(item.store.listForThread(input.threadId)).toHaveLength(1);
    expect(() => item.store.transition(ambiguous.id, "DISPATCHING"))
      .toThrow(/invalid DispatchAttempt transition/i);
    item.database.close();
  });
});

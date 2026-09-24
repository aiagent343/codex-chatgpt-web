import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRepository } from "../src/workbench/mission/repository";

const countSql = "SELECT COUNT(*) AS count FROM mission_journal_outbox WHERE flushed_at IS NULL";
const roots: string[] = [];
function root() {
  const path = mkdtempSync(join(tmpdir(), "cww-journal-count-owned-"));
  roots.push(path);
  return path;
}
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function capture(action: () => unknown) {
  try { return { threw: false, value: action() }; }
  catch (value) { return { threw: true, value }; }
}

type Faults = { count?: number; prepareError?: unknown; readError?: unknown; finalizeError?: unknown };
function controlled(faults: Faults = {}) {
  const events: string[] = [];
  const statements: Array<{ get(): { count: number }; finalize(): void }> = [];
  const sqlite = {
    query(sql: string) {
      if (sql === countSql) throw new Error("pending count must use a privately owned statement");
      if (sql === "UPDATE mission_journal_outbox SET flushed_at=NULL") return { run() {} };
      if (sql.startsWith("SELECT sequence,payload,")) return { all: () => [] };
      throw new Error("unexpected query: " + sql);
    },
    prepare(sql: string) {
      expect(sql).toBe(countSql);
      events.push("prepare");
      if (Object.hasOwn(faults, "prepareError")) throw faults.prepareError;
      const statement = {
        get() {
          events.push("get");
          if (Object.hasOwn(faults, "readError")) throw faults.readError;
          return { count: faults.count ?? 0 };
        },
        finalize() {
          events.push("finalize");
          if (Object.hasOwn(faults, "finalizeError")) throw faults.finalizeError;
        },
      };
      statements.push(statement);
      return statement;
    },
  };
  const journal = new MissionJournalFlusher({ sqlite } as unknown as WorkbenchDatabase, join(root(), "journal.jsonl"));
  return { journal, events, statements };
}

describe("journal pending-count statement ownership", () => {
  test.each([0, 7])("preserves the actual count %i and finalizes once before return", count => {
    const f = controlled({ count });
    expect(f.journal.flush()).toEqual({ validRecords: 0, truncatedBytes: 0, appendedRecords: 0, pendingRecords: count });
    expect(f.events).toEqual(["prepare", "get", "finalize"]);
  });

  test("repeat flush creates distinct owned statements instead of finalizing shared queries", () => {
    const f = controlled();
    for (let i = 0; i < 3; i++) expect(f.journal.flush().pendingRecords).toBe(0);
    expect(new Set(f.statements).size).toBe(3);
    expect(f.events).toEqual(Array(3).fill(["prepare", "get", "finalize"]).flat());
  });

  test("prepare failure propagates without attempting get or finalize", () => {
    const error = new Error("prepare denied");
    const f = controlled({ prepareError: error });
    expect(capture(() => f.journal.flush())).toEqual({ threw: true, value: error });
    expect(f.events).toEqual(["prepare"]);
    expect(f.statements).toHaveLength(0);
  });

  test.each([new Error("read failed"), undefined])("read failures preserve the thrown value after one finalize: %p", readError => {
    const f = controlled({ readError });
    const result = capture(() => f.journal.flush());
    expect(result.threw).toBe(true);
    expect(result.value).toBe(readError);
    expect(f.events).toEqual(["prepare", "get", "finalize"]);
  });

  test("finalize failure cannot turn a successful read into a successful flush", () => {
    const error = new Error("release failed");
    const f = controlled({ finalizeError: error });
    const result = capture(() => f.journal.flush());
    expect(result.threw).toBe(true);
    expect(result.value).toBe(error);
    expect(f.events).toEqual(["prepare", "get", "finalize"]);
  });

  test.each([new Error("original read failure"), undefined])("both failures remain inspectable, including a non-Error throw: %p", readError => {
    const finalizeError = new Error("release also failed");
    const f = controlled({ readError, finalizeError });
    const result = capture(() => f.journal.flush());
    expect(result.threw).toBe(true);
    expect(result.value).toBeInstanceOf(AggregateError);
    const combined = result.value as AggregateError;
    expect(combined.errors).toEqual([readError, finalizeError]);
    expect(combined.cause).toBe(readError);
    expect(f.events).toEqual(["prepare", "get", "finalize"]);
  });

  test("real flush leaves an unrelated live statement usable and strict close intact", () => {
    const path = root();
    const db = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const unrelated = db.sqlite.prepare("SELECT 42 AS still_owned");
    try {
      const journal = new MissionJournalFlusher(db, join(path, "journal.jsonl"));
      expect(journal.flush().pendingRecords).toBe(0);
      expect(journal.flush().pendingRecords).toBe(0);
      expect(unrelated.get()).toEqual({ still_owned: 42 });
    } finally {
      unrelated.finalize();
      db.close();
    }
  });

  test("real pending records, repeat flush, restart and partial-tail recovery preserve journal bytes", () => {
    const path = root(), databasePath = join(path, "workbench.sqlite"), journalPath = join(path, "journal.jsonl");
    let db = new WorkbenchDatabase(databasePath);
    let closed = false;
    try {
      const conversation = db.createConversation({ cwd: path, model: "chatgpt-web/medium", effort: "medium" });
      const repository = new MissionRepository(db);
      let mission = repository.createMission({ conversationId: conversation.id, title: "journal fixture", goal: "synthetic only" });
      mission = repository.acquireMissionLease(mission.id, "test-journal-owner", 60_000);
      repository.checkpoint({ missionId: mission.id, eventType: "PLAN_CREATED", state: { durable: true } }, mission.fencingToken);
      const payloads = db.sqlite.query("SELECT payload FROM mission_journal_outbox ORDER BY sequence").all() as Array<{ payload: string }>;
      expect(payloads.length).toBeGreaterThan(0);
      const expected = Buffer.from(payloads.map(row => row.payload + "\n").join(""));
      const journal = new MissionJournalFlusher(db, journalPath);
      expect(journal.flush()).toMatchObject({ appendedRecords: payloads.length, pendingRecords: 0 });
      expect(journal.flush()).toMatchObject({ appendedRecords: 0, pendingRecords: 0 });
      expect(readFileSync(journalPath)).toEqual(expected);
      db.close(); closed = true;
      appendFileSync(journalPath, "{partial");
      db = new WorkbenchDatabase(databasePath); closed = false;
      expect(new MissionJournalFlusher(db, journalPath).flush()).toMatchObject({ appendedRecords: 0, truncatedBytes: 8, pendingRecords: 0 });
      expect(readFileSync(journalPath)).toEqual(expected);
      expect(db.integrityCheck()).toBe("ok");
    } finally {
      if (!closed) db.close();
    }
  });
});

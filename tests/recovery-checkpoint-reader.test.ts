import { test, expect } from "bun:test";
import { linkSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkpointStorage, sha } from "./helpers/checkpoint-storage";
import { startupDatabaseCheckpoint } from "../src/workbench/checkpoint-initialization";
const { readRecoveryStartupCheckpoint, bindStartupDatabaseCheckpoint } = require("../launcher/electron/recovery-checkpoint-reader.cjs");
const { readRecoveryCheckpointState: read, createRecoveryCheckpointReader } = require("../launcher/electron/recovery-checkpoint-reader.cjs");
const { digest, prepareRecoveryCheckpoint, verifyRecoveryCheckpoint, MAX_SAMPLE_AGE_MS } = require("../launcher/electron/recovery-checkpoint.cjs");
const identity = { sourceCommit: "a".repeat(40), buildId: "b".repeat(64), bundleId: "c".repeat(64) };
const runtime = { identity, servicePid: 101, serviceCreatedAtMs: 100, bootIdentitySha256: "d".repeat(64), generationSha256: "e".repeat(64) };
const request = { readOnly: true, operationIdentity: "synthetic-unique-install", boundary: "prepare", expectedIdentity: identity };
function sample(state: any) { return { version: 1, ...request, startedAtMs: 1000, completedAtMs: 1000, before: state, after: state, runtime }; }
function bind(state: any) { const { readOnly, expectedIdentity, ...s } = sample(state); return prepareRecoveryCheckpoint(s, { ...request, nowMs: 1000 }); }

test("real readonly SQLite collector covers 30 tables, raw files and full journal without writes", async () => {
  const f = checkpointStorage();
  try {
    const dbHash = sha(readFileSync(f.databasePath)), journalHash = sha(readFileSync(f.journalPath));
    const a = read(f.options), b = read(f.options);
    expect(digest(a)).toBe(digest(b)); expect(a.tables).toHaveLength(30);
    expect(a.predicates.historicalApprovalUnknown).toBe(1);
    expect(a.artifacts.managed.entries[0]).toMatchObject({ size: 456, sha256: sha(readFileSync(f.source)) });
    expect(a.journal).toMatchObject({ records: 1, outboxRecords: 1, partialTailBytes: 0 });
    expect(bind(a).stateSha256).toBe(digest(a));
    const reader = createRecoveryCheckpointReader({ ...f.options, readRuntimeIdentity: async () => runtime, now: () => 1000 });
    expect(prepareRecoveryCheckpoint(await reader(request), { ...request, nowMs: 1000 }).stateSha256).toBe(digest(a));
    expect(sha(readFileSync(f.databasePath))).toBe(dbHash); expect(sha(readFileSync(f.journalPath))).toBe(journalHash);
    expect(() => f.readonly.exec("DELETE FROM artifacts")).toThrow();
  } finally { f.close(); }
});

test("startup database and canonical release checkpoint are distinct hashes from the same read snapshot", () => {
  const f = checkpointStorage();
  try {
    const before = readRecoveryStartupCheckpoint(f.options), after = readRecoveryStartupCheckpoint(f.options);
    const receipt = bind(before.state);
    const result = bindStartupDatabaseCheckpoint(before, after, receipt, { operationIdentity: request.operationIdentity, nowMs: 1000 });
    expect(result.databaseCheckpointSha256).toBe(startupDatabaseCheckpoint(f.readonly));
    expect(result.storageCheckpointSha256).toBe(before.storageCheckpointSha256);
    expect(result.storageAlgorithm).toBe("workbench-startup-storage-scope-v1");
    expect(result.databaseCheckpointSha256.toLowerCase()).not.toBe(receipt.stateSha256);
    expect(result.databaseCheckpointSha256.toLowerCase()).not.toBe(receipt.runtimeSha256);
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.checkpointStateSha256).toBe(receipt.stateSha256);
    expect(result.checkpointRuntimeSha256).toBe(receipt.runtimeSha256);
    for (const fault of ["wrong-hash", "wrong-algorithm", "changed-state", "changed-db", "storage-missing", "storage-algorithm", "storage-drift", "expired", "identity"]) {
      const next = structuredClone(after), options = { operationIdentity: request.operationIdentity, nowMs: 1000 };
      if (fault === "wrong-hash") next.databaseCheckpointSha256 = receipt.stateSha256;
      if (fault === "wrong-algorithm") next.databaseAlgorithm = "canonical-release-checkpoint";
      if (fault === "changed-state") next.state.tables[0].rows++;
      if (fault === "changed-db") next.databaseCheckpointSha256 = "F".repeat(64);
      if (fault === "storage-missing") delete next.storageCheckpointSha256;
      if (fault === "storage-algorithm") next.storageAlgorithm = "unproved";
      if (fault === "storage-drift") next.storageCheckpointSha256 = "F".repeat(64);
      if (fault === "expired") options.nowMs = 31001;
      if (fault === "identity") options.operationIdentity = "another-start";
      expect(() => bindStartupDatabaseCheckpoint(before, next, receipt, options)).toThrow();
    }
  } finally { f.close(); }
});

const corruptions: [string, (f: ReturnType<typeof checkpointStorage>) => void][] = [
  ["unknown table", f => f.db.exec("CREATE TABLE unproved (id TEXT)")],
  ["unsupported final approval version", f => f.db.exec("UPDATE workbench_meta SET value='4' WHERE key='approval_schema_version'")],
  ["additional metadata", f => f.db.exec("INSERT INTO workbench_meta VALUES ('unproved','1')")],
  ["active conversation", f => f.db.exec("UPDATE conversations SET status='running'")],
  ["future ISO mission lease", f => f.db.exec("INSERT INTO missions VALUES ('lease','COMPLETED','2999-01-01T00:00:00Z')")],
  ["future ISO thread lease", f => f.db.exec("INSERT INTO mission_thread_leases VALUES ('lease','2999-01-01T00:00:00Z')")],
  ["UNKNOWN dispatch", f => f.db.exec("INSERT INTO dispatch_attempts VALUES ('dispatch','UNKNOWN','thread')")],
  ["pending journal delivery", f => f.db.exec("UPDATE mission_journal_outbox SET flushed_at=NULL")],
  ["pending approval delivery", f => f.db.exec("INSERT INTO approval_requests VALUES ('new','DECIDED','PENDING')")],
  ["pending expiry", f => f.db.exec("INSERT INTO approval_requests VALUES ('new','REQUESTED','NONE')")],
  ["ready registry mismatch", f => f.db.exec("UPDATE artifacts SET id='swapped'")],
  ["source bytes changed", f => writeFileSync(f.source, "changed")],
  ["managed bytes changed", f => writeFileSync(f.managed, "changed")],
  ["source missing", f => unlinkSync(f.source)],
  ["managed orphan", f => writeFileSync(join(f.root, "artifacts", "orphan.txt"), "orphan")],
  ["parser identity drift", f => writeFileSync(f.parser, "changed")],
  ["evidence drift", f => writeFileSync(f.evidence, "changed")],
  ["duplicate parser pin", f => f.capsule.parserSources.push(f.capsule.parserSources[0]!)],
  ["PASS boolean cannot replace capsule", f => (f.options as any).parserCapsule = true],
  ["journal incomplete tail", f => writeFileSync(f.journalPath, JSON.stringify(f.journalRecord))],
  ["journal outbox hash mismatch", f => f.db.exec("UPDATE mission_journal_outbox SET payload_hash='wrong'")],
  ["journal wrong previous hash", f => f.db.exec("UPDATE mission_journal_outbox SET previous_record_hash='wrong'")],
  ["source hardlink", f => linkSync(f.source, join(f.root, "source-link"))],
];
for (const [label, corrupt] of corruptions) test(`collector/admission rejects ${label}`, () => {
  const f = checkpointStorage(); try { corrupt(f); expect(() => bind(read(f.options))).toThrow(); } finally { f.close(); }
});

test("collector rejects query_only disabled even for a physically readonly database", () => {
  const f = checkpointStorage(); try { f.readonly.exec("PRAGMA query_only=OFF"); expect(() => read(f.options)).toThrow(); } finally { f.close(); }
});
test("journal does not silently accept invalid UTF-8 as a replacement character", () => {
  const f = checkpointStorage(); try {
    const raw = JSON.stringify({ ...f.journalRecord, payload: "�" });
    f.db.query("UPDATE mission_journal_outbox SET payload=?,payload_hash=?").run(raw, sha(raw));
    const bytes = Buffer.from(raw + "\n"), i = bytes.indexOf(Buffer.from("�"));
    writeFileSync(f.journalPath, Buffer.concat([bytes.subarray(0, i), Buffer.from([0xff]), bytes.subarray(i + 3)]));
    expect(() => read(f.options)).toThrow();
  } finally { f.close(); }
});
test("required metadata transaction may finish at 6 but intermediate 4 cannot be admitted", () => {
  const f = checkpointStorage(); try {
    const initial = digest(read(f.options));
    f.db.transaction(() => {
      f.db.exec("UPDATE workbench_meta SET value='4' WHERE key='approval_schema_version'");
      f.db.exec("UPDATE workbench_meta SET value='6' WHERE key='approval_schema_version'");
    })();
    expect(digest(read(f.options))).toBe(initial);
  } finally { f.close(); }
});
for (const bytes of [Buffer.from("LF\n\n尾\n"), Buffer.from("CRLF\r\n\r\n尾\r\n"), Buffer.from("\ufeffBOM\n尾"), Buffer.from("no final newline")]) {
  test(`source byte index preserves ${sha(bytes).slice(0, 8)}`, () => {
    const f = checkpointStorage(); try {
      writeFileSync(f.source, bytes); writeFileSync(f.managed, bytes);
      const row = f.db.query("SELECT lineage_json FROM artifacts").get() as any;
      const lineage = { ...JSON.parse(row.lineage_json), sourceSizeBytes: bytes.length, sourceSha256: sha(bytes) };
      f.db.query("UPDATE artifacts SET size_bytes=?,sha256=?,lineage_json=?").run(bytes.length, sha(bytes), JSON.stringify(lineage));
      f.capsule.artifactRegistrySha256 = digest(f.db.query("SELECT * FROM artifacts WHERE status='ready' ORDER BY id").all());
      const state = read(f.options); expect(state.artifacts.sources.entries[0].sha256).toBe(sha(bytes)); expect(() => bind(state)).not.toThrow();
    } finally { f.close(); }
  });
}
test("source directory junction cannot escape ownership", () => {
  const f = checkpointStorage(); try {
    const link = join(f.root, "source-alias"); symlinkSync(join(f.root, "source"), link, process.platform === "win32" ? "junction" : "dir");
    const row = f.db.query("SELECT lineage_json FROM artifacts").get() as any;
    f.db.query("UPDATE artifacts SET lineage_json=?").run(JSON.stringify({ ...JSON.parse(row.lineage_json), sourcePath: join(link, "synthetic.md") }));
    f.db.query("UPDATE conversations SET cwd=?").run(link);
    f.capsule.artifactRegistrySha256 = digest(f.db.query("SELECT * FROM artifacts WHERE status='ready' ORDER BY id").all());
    expect(() => read(f.options)).toThrow(); unlinkSync(link);
  } finally { f.close(); }
});
test("sampling brackets reject a changed runtime identity", async () => {
  const f = checkpointStorage(); try {
    let calls = 0;
    const reader = createRecoveryCheckpointReader({ ...f.options, readRuntimeIdentity: async () => ({ ...runtime, servicePid: ++calls }), now: () => 1000 });
    await expect(reader(request)).rejects.toThrow();
  } finally { f.close(); }
});
test("fresh sampling cannot renew old admission and maintenance rows are not exempt", async () => {
  const f = checkpointStorage(); try {
    const a = read(f.options), binding = bind(a);
    const { readOnly, expectedIdentity, ...s } = sample(a);
    expect(() => verifyRecoveryCheckpoint({ ...s, startedAtMs: 40001, completedAtMs: 40001 }, binding,
      { ...request, nowMs: 40001, beforeStop: true })).toThrow();
    f.db.exec("INSERT INTO maintenance_events VALUES ('unexpected','change')");
    const b = read(f.options);
    expect(() => verifyRecoveryCheckpoint({ ...s, before: b, after: b }, binding, { ...request, nowMs: 1000 })).toThrow();
    expect(MAX_SAMPLE_AGE_MS).toBe(30000);
  } finally { f.close(); }
});

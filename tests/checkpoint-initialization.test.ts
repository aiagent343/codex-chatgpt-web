import { afterEach, expect, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { openCheckpointInitialization, startupDatabaseCheckpoint } from "../src/workbench/checkpoint-initialization";
import { launchWorkbench, type WorkbenchServerHandle } from "../src/workbench/server";
import { takeRecoveryDatabaseCheckpoint } from "../src/runtime-startup";
import { ArtifactService } from "../src/workbench/artifacts";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { cleanupOwnedFixtures } from "./helpers/fixture-cleanup";
import { spawnSync } from "node:child_process";

const roots: string[] = [], handles: WorkbenchServerHandle[] = [];
afterEach(async () => {
  await cleanupOwnedFixtures(handles, roots, root => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + "\\") && !resolve(root).startsWith(resolve(tmpdir()) + "/")) {
      throw new Error("fixture outside temporary root");
    }
    rmSync(root, { recursive: true, force: true });
  });
});
function seed() {
  const root = mkdtempSync(join(tmpdir(), "zlp-owner-startup-")); roots.push(root);
  const path = join(root, "workbench.sqlite");
  const db = new WorkbenchDatabase(path);
  const conversation = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  db.appendMessage(conversation.id, "USER", "synthetic checkpoint only\r\n保持原文\n");
  const checkpoint = startupDatabaseCheckpoint(db.sqlite);
  db.close();
  return { root, path, conversation, checkpoint };
}
function readCheckpoint(path: string) {
  const db = new Database(path, { readonly: true });
  try { return startupDatabaseCheckpoint(db); } finally { db.close(true); }
}
function competitor(path: string) {
  const db = new Database(path, { readwrite: true });
  db.exec("PRAGMA busy_timeout=0");
  return db;
}
const versionWrite = "INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('approval_schema_version', ?)";
const policy = { ddl: [], writes: [{ sql: versionWrite, bindings: ["5"] }], zeroRowWrites: [] };

test("real constructor initializes on private owner and holds writer exclusion throughout passive lifetime", () => {
  const f = seed(), writer = competitor(f.path);
  const db = new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency", recoveryDatabaseCheckpoint: f.checkpoint });
  try {
    expect(startupDatabaseCheckpoint(db.sqlite)).toBe(f.checkpoint);
    expect(db.getMeta("approval_schema_version")).toBe("5");
    expect(db.recoveryDependency).toBe(true);
    expect(() => writer.exec("UPDATE messages SET content='forbidden'")).toThrow("locked");
    expect(() => db.sqlite.prepare("UPDATE messages SET content='forbidden'").run()).toThrow();
    db.sqlite.exec("PRAGMA query_only=OFF");
    expect(() => db.sqlite.exec("UPDATE messages SET content='forbidden'")).toThrow();
    db.sqlite.exec("ROLLBACK"); // Releases only the read connection, never the private writer.
    expect(() => writer.exec("UPDATE messages SET content='forbidden'")).toThrow("locked");
  } finally { db.close(); writer.close(); }
  expect(readCheckpoint(f.path)).toBe(f.checkpoint);
  const released = competitor(f.path);
  try { released.exec("BEGIN IMMEDIATE; ROLLBACK"); } finally { released.close(true); }
  db.close(); // Idempotent.
});

test.each(["COMMIT", "ROLLBACK", "PRAGMA query_only=OFF", "ATTACH DATABASE ':memory:' AS escape",
  "VACUUM", "DELETE FROM messages", "UPDATE messages SET content='x'", "DROP TABLE messages",
  "SELECT 1; COMMIT", "WITH x AS (SELECT 1) DELETE FROM messages"])("initializer rejects direct and prepared escape: %s", sql => {
  const f = seed(), guard = openCheckpointInitialization(f.path, f.checkpoint, policy);
  try {
    expect(() => guard.connection.exec(sql)).toThrow("policy");
    expect(() => guard.connection.prepare(sql)).toThrow("policy");
    expect(() => guard.connection.query(sql)).toThrow("policy");
    expect(guard.connection.inTransaction).toBe(true);
  } finally { guard.close(); }
  expect(readCheckpoint(f.path)).toBe(f.checkpoint);
});

test("initializer facade exposes no native handle; stale statements and callbacks cannot execute after finish", () => {
  const f = seed(), guard = openCheckpointInitialization(f.path, f.checkpoint, policy), api = guard.connection as any;
  try {
    expect(Object.getPrototypeOf(api)).toBeNull();
    for (const key of ["handle", "loadExtension", "close", "serialize", "run", "constructor"]) expect(api[key]).toBeUndefined();
    const statement = api.prepare("SELECT value FROM workbench_meta WHERE key=?");
    expect(Object.getPrototypeOf(statement)).toBeNull();
    expect(statement.native).toBeUndefined();
    const nested = api.transaction(() => statement.get("approval_schema_version"));
    expect(nested.immediate().value).toBe("5");
    expect(() => api.prepare(versionWrite).run("4")).toThrow("bindings");
    guard.finish();
    expect(() => statement.get("approval_schema_version")).toThrow("not active");
    expect(() => nested()).toThrow("not active");
    expect(() => api.exec("COMMIT")).toThrow("not active");
  } finally { guard.close(); }
});

test("SQLite triggers reject historical writes even if trusted zero-row policy accidentally lists them", () => {
  const f = seed(), sql = "UPDATE messages SET content='forbidden'";
  const guard = openCheckpointInitialization(f.path, f.checkpoint, { ...policy, zeroRowWrites: [sql] });
  try { expect(() => guard.connection.prepare(sql).run()).toThrow("historical write refused"); }
  finally { guard.close(); }
  expect(readCheckpoint(f.path)).toBe(f.checkpoint);
});

test("failed initialization and stale checkpoints preserve all history and release the private owner", () => {
  const f = seed(), raw = competitor(f.path);
  raw.query("UPDATE conversations SET status='running' WHERE id=?").run(f.conversation.id);
  const running = startupDatabaseCheckpoint(raw); raw.close();
  expect(() => new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency", recoveryDatabaseCheckpoint: f.checkpoint }))
    .toThrow("stale checkpoint");
  expect(() => new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency", recoveryDatabaseCheckpoint: running }))
    .toThrow("policy");
  expect(readCheckpoint(f.path)).toBe(running);
  const released = competitor(f.path);
  try { released.exec("BEGIN IMMEDIATE; ROLLBACK"); } finally { released.close(true); }
});

test("generating Artifact is rejected rather than silently settled in checkpoint initialization", () => {
  const f = seed(), db = new WorkbenchDatabase(f.path);
  const artifact = new ArtifactService(db, join(f.root, "artifacts")).prepare(f.conversation.id, crypto.randomUUID());
  const expected = startupDatabaseCheckpoint(db.sqlite); db.close();
  expect(() => new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency", recoveryDatabaseCheckpoint: expected }))
    .toThrow("historical write refused");
  expect(readCheckpoint(f.path)).toBe(expected);
  const ro = new Database(f.path, { readonly: true });
  try { expect((ro.query("SELECT status FROM artifacts WHERE id=?").get(artifact.artifactId) as any).status).toBe("generating"); }
  finally { ro.close(); }
});

test("wrong final metadata is rolled back, no successful receipt is produced", () => {
  const f = seed(), guard = openCheckpointInitialization(f.path, f.checkpoint,
    { ddl: [], writes: [{ sql: versionWrite, bindings: ["4"] }], zeroRowWrites: [] });
  try {
    guard.connection.prepare(versionWrite).run("4");
    expect(() => guard.finish()).toThrow("final checkpoint mismatch");
  } finally { guard.close(); }
  expect(readCheckpoint(f.path)).toBe(f.checkpoint);
});

test("reader close failure keeps the private writer held until the same close succeeds", () => {
  const f = seed(), guard = openCheckpointInitialization(f.path, f.checkpoint, policy);
  const reader = guard.finish(), writer = competitor(f.path);
  const failingClose = spyOn(reader, "close").mockImplementation(() => { throw new Error("synthetic reader close failure"); });
  try {
    expect(() => guard.close()).toThrow("synthetic reader close failure");
    expect(() => writer.exec("BEGIN IMMEDIATE")).toThrow("locked");
    expect(() => guard.finish()).toThrow("not active");
  } finally { failingClose.mockRestore(); guard.close(); writer.close(true); }
  expect(readCheckpoint(f.path)).toBe(f.checkpoint);
});

test.each(["constructor-exit", "initialization-exit"])("new supported owner survives %s without history changes or retained writer", mode => {
  const f = seed();
  const child = spawnSync(process.execPath, [join(import.meta.dir, "fixtures/checkpoint-owner-exit.ts"), mode, f.path, f.checkpoint, f.root], {
    cwd: f.root, windowsHide: true, timeout: 10000, encoding: "utf8",
    env: { ...process.env, CODEX_HOME: join(f.root, "codex"), CODEX_CHATGPT_WEB_HOME: join(f.root, "app"),
      CODEX_CHATGPT_WEB_CODEX_JOURNAL: join(f.root, "route.json") },
  });
  expect(child.error).toBeUndefined(); expect(child.signal).toBeNull(); expect(child.status).toBe(23);
  expect(JSON.parse(child.stdout).phase).toBe(mode === "constructor-exit" ? "passive-owner-held" : "uncommitted-initialization");
  expect(readCheckpoint(f.path)).toBe(f.checkpoint);
  const writer = competitor(f.path);
  try { writer.exec("BEGIN IMMEDIATE; ROLLBACK"); } finally { writer.close(true); }
});

test("historical UNKNOWN approval is preserved, not resumed or resolved by the initialization seam", () => {
  const f = seed(), db = new WorkbenchDatabase(f.path), repo = new MissionRepository(db);
  const coordinator = new PostToolRecoveryCoordinator(repo, { instanceId: "synthetic-only" });
  const ctx = coordinator.createTurnMission({ conversationId: f.conversation.id, title: "synthetic",
    goal: "never execute", threadId: "synthetic-thread" });
  repo.bindAttemptRuntime(ctx.attempt.id, ctx.mission.fencingToken, { codexThreadId: "synthetic-thread", codexTurnId: "synthetic-turn" });
  const operation = repo.prepareOperation({ missionId: ctx.mission.id, stepId: ctx.step.id, attemptId: ctx.attempt.id,
    operationKey: "synthetic-op", toolName: "shell_command", safetyClass: "READ_ONLY",
    operationInput: { command: "never execute", cwd: f.root } }, ctx.mission.fencingToken);
  repo.bindOperationExecution(operation.id, ctx.mission.fencingToken, { codexItemId: "synthetic-item" });
  const service = new ApprovalLifecycleService(db, repo);
  const approval = service.observeServerRequest({ id: 1, method: "item/commandExecution/requestApproval", params: {
    threadId: "synthetic-thread", turnId: "synthetic-turn", itemId: "synthetic-item", command: "never execute",
    cwd: f.root, startedAtMs: Date.now(),
  } }, { conversationId: f.conversation.id, missionId: ctx.mission.id, stepId: ctx.step.id,
    attemptId: ctx.attempt.id, operationId: operation.id });
  service.recordDecision({ approvalId: approval.id, conversationId: f.conversation.id, decision: "decline", expectedVersion: approval.version });
  service.markResponseUnknown(approval.id, f.conversation.id);
  db.sqlite.exec("UPDATE mission_attempts SET status='FAILED_RECOVERABLE'; UPDATE missions SET status='PAUSED',lease_expires_at=NULL; UPDATE mission_operations SET status='CANCELLED'; UPDATE conversations SET status='idle'");
  const expected = startupDatabaseCheckpoint(db.sqlite), before = db.sqlite.query("SELECT * FROM approval_requests").all();
  db.close();
  const passive = new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency", recoveryDatabaseCheckpoint: expected });
  try {
    expect(passive.sqlite.query("SELECT * FROM approval_requests").all()).toEqual(before);
    expect(() => passive.sqlite.prepare("UPDATE approval_requests SET version=version+1").run()).toThrow();
  } finally { passive.close(); }
  expect(readCheckpoint(f.path)).toBe(expected);
});

test("real Workbench entrypoint uses checkpoint owner while timers/turns remain disabled; failed listener startup releases it", async () => {
  const f = seed(), timers = spyOn(globalThis, "setInterval");
  let handle: WorkbenchServerHandle;
  try {
    handle = launchWorkbench({ port: 0, dataDir: f.root, startupMode: "recovery-dependency",
      recoveryDatabaseCheckpoint: f.checkpoint, codexHome: join(f.root, "codex"), assetDir: join(import.meta.dir, "../src/workbench/web") });
    handles.push(handle);
    expect(timers).not.toHaveBeenCalled();
  } finally { timers.mockRestore(); }
  expect(handle.health()).toMatchObject({ activeTurns: 0, acceptingTurns: false, startupMode: "recovery-dependency" });
  const writer = competitor(f.path);
  try { expect(() => writer.exec("UPDATE messages SET content='forbidden'")).toThrow("locked"); }
  finally { writer.close(); }
  const initial = await fetch(handle.url), html = await initial.text();
  const cookie = initial.headers.get("set-cookie")!.split(";", 1)[0]!;
  const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
  const response = await fetch(handle.url + "/api/conversations", { method: "POST",
    headers: { cookie, origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json" }, body: "{}" });
  expect(response.status).toBe(503); await response.text();
  const occupiedPort = handle.port;
  expect(() => launchWorkbench({ port: occupiedPort, dataDir: f.root, startupMode: "recovery-dependency",
    recoveryDatabaseCheckpoint: f.checkpoint })).toThrow("locked");
  await handle.stop();
  const occupied = Bun.serve({ hostname: "127.0.0.1", port: occupiedPort, fetch: () => new Response("test only") });
  try {
    expect(() => launchWorkbench({ port: occupiedPort, dataDir: f.root, startupMode: "recovery-dependency",
      recoveryDatabaseCheckpoint: f.checkpoint })).toThrow();
  } finally { await occupied.stop(true); }
  const released = competitor(f.path);
  try { released.exec("BEGIN IMMEDIATE; ROLLBACK"); } finally { released.close(true); }
  expect(readCheckpoint(f.path)).toBe(f.checkpoint);
});

test("explicit CLI argument only; malformed, duplicate, normal-mode and injected component combinations refuse", () => {
  const hash = "a".repeat(64), good = ["--recovery-database-checkpoint", hash];
  expect(takeRecoveryDatabaseCheckpoint(good, "recovery-dependency")).toBe(hash.toUpperCase());
  expect(good).toEqual([]);
  expect(takeRecoveryDatabaseCheckpoint([], "normal")).toBeUndefined();
  for (const args of [["--recovery-database-checkpoint"], ["--recovery-database-checkpoint", "x"],
    ["--recovery-database-checkpoint", hash, "--recovery-database-checkpoint", hash],
    ["--recovery-database-checkpoint=" + hash]]) {
    expect(() => takeRecoveryDatabaseCheckpoint(args, "recovery-dependency")).toThrow("exact SHA-256");
  }
  expect(() => takeRecoveryDatabaseCheckpoint(["--recovery-database-checkpoint", hash], "normal")).toThrow("passive");
  const f = seed();
  expect(() => new WorkbenchDatabase(f.path, { recoveryDatabaseCheckpoint: f.checkpoint })).toThrow("passive");
  expect(() => launchWorkbench({ dataDir: f.root, recoveryDatabaseCheckpoint: f.checkpoint })).toThrow("passive");
  expect(() => launchWorkbench({ dataDir: f.root, startupMode: "recovery-dependency",
    recoveryDatabaseCheckpoint: f.checkpoint, manager: {} as never })).toThrow("cannot reuse");
});

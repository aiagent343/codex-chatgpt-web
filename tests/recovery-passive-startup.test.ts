import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { launchWorkbench, type WorkbenchServerHandle } from "../src/workbench/server";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { ArtifactService } from "../src/workbench/artifacts";
import { startServer } from "../src/server";
import { defaultConfig } from "../src/config";

const roots: string[] = [], handles: WorkbenchServerHandle[] = [];
afterEach(async () => {
  const ownedHandles = handles.splice(0), ownedRoots = roots.splice(0);
  for (const handle of ownedHandles) await handle.stop();
  for (const root of ownedRoots) rmSync(root, { recursive: true, force: true });
});
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function snapshot(db: Database) {
  const schema = db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
  const names = db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  return JSON.stringify({ schema, tables: names.map(({ name }) => {
    const quoted = '"' + name.replaceAll('"', '""') + '"';
    return { name, rows: db.query(`SELECT * FROM ${quoted} ORDER BY rowid`).all() };
  }) });
}

function seed() {
  const root = mkdtempSync(join(tmpdir(), "zlp-passive-recovery-")); roots.push(root);
  const path = join(root, "workbench.sqlite"), database = new WorkbenchDatabase(path);
  try {
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository, { instanceId: "synthetic-owner", leaseMs: 60_000 });
  const contexts = [];
  for (const status of ["CANCELLED", "COMPLETED", "RECOVERING"] as const) {
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const context = coordinator.createTurnMission({ conversationId: conversation.id, title: status,
      goal: "Synthetic history only; never execute", threadId: `synthetic-${status}` });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "synthetic-op", toolName: "shell_command",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { command: "never execute" } }, context.mission.fencingToken);
    repository.bindAttemptRuntime(context.attempt.id, context.mission.fencingToken,
      { codexThreadId: `synthetic-${status}`, codexTurnId: "synthetic-turn" });
    repository.bindOperationExecution(operation.id, context.mission.fencingToken, { codexItemId: "synthetic-item" });
    const approvals = new ApprovalLifecycleService(database, repository);
    const approval = approvals.observeServerRequest({ id: `approval-${status}`,
      method: "item/commandExecution/requestApproval", params: {
        threadId: `synthetic-${status}`, turnId: "synthetic-turn", itemId: "synthetic-item",
        command: "never execute", cwd: root, startedAtMs: Date.now(),
      } }, { conversationId: conversation.id, missionId: context.mission.id, stepId: context.step.id,
        attemptId: context.attempt.id, operationId: operation.id });
    approvals.recordDecision({ approvalId: approval.id, conversationId: conversation.id,
      decision: "accept", expectedVersion: approval.version });
    approvals.prepareResponseDelivery(approval.id);
    // Deliberately synthesize the failure/terminal rows; never use a formal DB.
    database.sqlite.query("UPDATE missions SET status=?,lease_expires_at='2000-01-01T00:00:00Z' WHERE id=?")
      .run(status, context.mission.id);
    database.sqlite.query("UPDATE mission_operations SET status='UNKNOWN' WHERE id=?").run(operation.id);
    database.sqlite.query("UPDATE conversations SET status='running' WHERE id=?").run(conversation.id);
    contexts.push({ conversation, context, operation, approval });
  }
  const artifacts = new ArtifactService(database, join(root, "artifacts"));
  const prepared = artifacts.prepare(contexts[0]!.conversation.id, crypto.randomUUID());
  const orphan = join(root, "artifacts", "unregistered-must-not-delete.txt");
  writeFileSync(orphan, "preserve\r\n");
  const journal = join(root, "mission-recovery.jsonl");
  writeFileSync(journal, "incomplete synthetic journal; do not truncate");
  const before = snapshot(database.sqlite);
  return { root, path, before, contexts, prepared, orphan, journal };
  } finally { database.close(); }
}

test("passive database pins one read transaction, preserves all historical rows and cannot initialize missing schema", () => {
  const f = seed(), bytes = sha(readFileSync(f.path));
  const db = new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency" });
  try {
    expect(db.sqlite.inTransaction).toBe(true);
    expect(snapshot(db.sqlite)).toBe(f.before);
    expect(() => db.setMeta("probe", "forbidden")).toThrow();
    expect(() => db.recoverInterruptedConversations()).toThrow();
    expect(() => db.recoverInterruptedArtifacts()).toThrow();
  } finally { db.close(); }
  expect(sha(readFileSync(f.path))).toBe(bytes);
  const missing = join(f.root, "absent", "workbench.sqlite");
  expect(() => new WorkbenchDatabase(missing, { startupMode: "recovery-dependency" })).toThrow("existing prepared");
  expect(existsSync(join(f.root, "absent"))).toBe(false);
  const old = new Database(f.path);
  old.query("DELETE FROM workbench_meta WHERE key='approval_schema_version'").run(); old.close();
  const oldBytes = sha(readFileSync(f.path));
  expect(() => new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency" })).toThrow("prepared approval_schema_version");
  expect(sha(readFileSync(f.path))).toBe(oldBytes);
});

test("passive read snapshot remains consistent across an external WAL writer; it is not a production handoff permit", () => {
  const f = seed(), writer = new Database(f.path);
  const db = new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency" });
  try {
    writer.query("INSERT INTO workbench_meta(key,value) VALUES ('external-change','new')").run();
    expect(db.getMeta("external-change")).toBeNull();
    expect(snapshot(db.sqlite)).toBe(f.before);
  } finally { db.close(); writer.close(); }
  const current = new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency" });
  try { expect(current.getMeta("external-change")).toBe("new"); } finally { current.close(); }
});

test("real Workbench passive startup/shutdown disables all recovery timers and denies even mutating GET routes", async () => {
  const f = seed(), bytes = sha(readFileSync(f.path));
  const timers = spyOn(globalThis, "setInterval");
  let handle: WorkbenchServerHandle;
  try {
    handle = launchWorkbench({ port: 0, dataDir: f.root, codexHome: join(f.root, "codex"),
      startupMode: "recovery-dependency", assetDir: join(import.meta.dir, "../src/workbench/web") });
    handles.push(handle);
    expect(timers).not.toHaveBeenCalled();
  } finally { timers.mockRestore(); }
  expect(handle.health()).toMatchObject({ status: "degraded", startupMode: "recovery-dependency", acceptingTurns: false,
    activeTurns: 0, activeRecoveries: 0 });
  expect(handle.artifacts.startupReconciliation.deferred).toBe(true);
  expect(() => handle.artifacts.reconcileStorage()).toThrow("deferred");
  const initial = await fetch(handle.url), html = await initial.text();
  const cookie = initial.headers.get("set-cookie")!.split(";", 1)[0]!;
  const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
  const headers = { cookie, origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json" };
  const bootstrap = await (await fetch(`${handle.url}/api/bootstrap`, { headers })).json() as any;
  expect(bootstrap.health.acceptingTurns).toBe(false);
  for (const [method, path] of [["GET", "/api/conversations"], ["POST", "/api/conversations"],
    ["POST", "/api/import"], ["POST", "/api/maintenance/events"],
    ["GET", `/api/conversations/${f.contexts[0]!.conversation.id}/artifacts/${f.prepared.artifactId}/download`],
    ["POST", `/api/conversations/${f.contexts[0]!.conversation.id}/turns`]]) {
    const response = await fetch(handle.url + path, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("recovery_dependency_passive");
  }
  await Bun.sleep(1_100);
  expect(snapshot(handle.database.sqlite)).toBe(f.before);
  await handle.stop();
  expect(sha(readFileSync(f.path))).toBe(bytes);
  expect(readFileSync(f.orphan, "utf8")).toBe("preserve\r\n");
  expect(readFileSync(f.journal, "utf8")).toBe("incomplete synthetic journal; do not truncate");
  expect(existsSync(join(f.root, "attachments"))).toBe(false);
  expect(existsSync(join(f.root, "codex"))).toBe(false);
});

test("passive Provider rejects catalog, turns, resume and browser cancellation with zero upstream calls", async () => {
  let calls = 0;
  const config = { ...defaultConfig("browser-only"), browserHost: "launcher" as const, port: 0,
    browserHostDescriptorPath: join(tmpdir(), `absent-${crypto.randomUUID()}.json`) };
  const server = startServer(config, { startupMode: "recovery-dependency",
    fetchUpstream: async () => { calls++; throw new Error("upstream must not be called"); } });
  try {
    const url = `http://127.0.0.1:${server.port}`;
    expect(await (await fetch(url + "/healthz")).json()).toMatchObject({ startup_mode: "recovery-dependency",
      accepting_turns: false, provider_ready: false, model_turns_ready: false, catalog_ready: false });
    for (const [method, path] of [["GET", "/v1/models"], ["POST", "/v1/responses"],
      ["POST", "/admin/resume"], ["POST", "/admin/cancel-browser-turns"]]) {
      const res = await fetch(url + path, { method, headers: { authorization: `Bearer ${config.controlToken}` } });
      expect(res.status).toBe(503); await res.text();
    }
    expect(calls).toBe(0);
  } finally { await server.stop(true); }
});

test("normal database startup still reconciles interrupted rows; passive mode is not an ambient override", () => {
  const f = seed();
  const normal = new WorkbenchDatabase(f.path);
  try {
    expect(normal.recoveryDependency).toBe(false);
    expect(normal.getConversation(f.contexts[0]!.conversation.id)?.status).toBe("error");
    expect(normal.getArtifact(f.prepared.artifactId)?.status).toBe("failed");
    expect(snapshot(normal.sqlite)).not.toBe(f.before);
  } finally { normal.close(); }
  expect(() => launchWorkbench({ startupMode: "invalid" as never })).toThrow("Unsupported");
  expect(() => launchWorkbench({ startupMode: "recovery-dependency", runner: {} as never })).toThrow("cannot reuse");
});

test("passive startup initialization failure closes its owned read transaction", async () => {
  const f = seed();
  const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return new Response("synthetic"); } });
  const closes = spyOn(WorkbenchDatabase.prototype, "close");
  try {
    expect(() => launchWorkbench({ port: occupied.port, dataDir: f.root,
      startupMode: "recovery-dependency", codexHome: join(f.root, "codex") })).toThrow();
    expect(closes).toHaveBeenCalledTimes(1);
  } finally { closes.mockRestore(); await occupied.stop(true); }
  const reopened = new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency" });
  try { expect(snapshot(reopened.sqlite)).toBe(f.before); } finally { reopened.close(); }
});

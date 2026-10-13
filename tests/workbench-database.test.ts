import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DATABASE_CLOSE_BUSY_RETRY_LIMIT,
  MaintenanceProgressTransitionError,
  WorkbenchDatabase,
  closeSqliteWithBusyRetry,
  deterministicTitle,
} from "../src/workbench/database";

const temporaryDirectories: string[] = [];
function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), "cww-db-"));
  temporaryDirectories.push(path);
  return path;
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("WorkbenchDatabase", () => {
  test("retries transient SQLite close locks within a finite fail-closed bound", () => {
    let closeCalls = 0;
    let gcCalls = 0;
    let waitCalls = 0;
    closeSqliteWithBusyRetry({
      close() {
        closeCalls += 1;
        if (closeCalls < 3) throw new Error("database is locked");
      },
    }, () => { gcCalls += 1; }, () => { waitCalls += 1; });
    expect({ closeCalls, gcCalls, waitCalls }).toEqual({ closeCalls: 3, gcCalls: 3, waitCalls: 2 });

    closeCalls = 0;
    expect(() => closeSqliteWithBusyRetry({
      close() {
        closeCalls += 1;
        throw new Error("database is locked");
      },
    }, () => {}, () => {})).toThrow("database is locked");
    expect(closeCalls).toBe(DATABASE_CLOSE_BUSY_RETRY_LIMIT);

    closeCalls = 0;
    expect(() => closeSqliteWithBusyRetry({
      close() {
        closeCalls += 1;
        throw new Error("database disk image is malformed");
      },
    }, () => {}, () => {})).toThrow("database disk image is malformed");
    expect(closeCalls).toBe(1);
  });

  test("persists conversations, ordered events, tools, and session links in WAL SQLite", () => {
    const path = join(temporaryDirectory(), "workbench.sqlite");
    let database = new WorkbenchDatabase(path);
    const conversation = database.createConversation({
      cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high",
    });
    database.appendMessage(conversation.id, "USER", "hello", { role: "user" });
    database.appendMessage(conversation.id, "ASSISTANT", "world", { role: "assistant" });
    database.startToolCall({
      conversationId: conversation.id, codexItemId: "item-1", name: "shell_command", command: "Get-Date",
    });
    database.completeToolCall({
      conversationId: conversation.id,
      codexItemId: "item-1",
      command: "Get-Date",
      output: "Tuesday",
      status: "completed",
      exitCode: 0,
    });
    database.upsertSessionLink({
      conversationId: conversation.id,
      codexThreadId: "019ff0ab-30ef-7220-af3d-2d5c0b09082e",
      resumable: true,
      imported: false,
      cliVersion: "0.146.1",
      source: "workbench",
    });
    expect(database.integrityCheck()).toBe("ok");
    expect(database.sqlite.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    database.close();

    database = new WorkbenchDatabase(path);
    expect(database.getConversation(conversation.id)?.codexThreadId).toBe("019ff0ab-30ef-7220-af3d-2d5c0b09082e");
    expect(database.listMessages(conversation.id).map(message => message.eventType)).toEqual([
      "USER", "ASSISTANT", "TOOL_CALL", "TOOL_OUTPUT",
    ]);
    expect(database.getToolCall(conversation.id, "item-1")?.exitCode).toBe(0);
    database.close();
  });

  test("searches, archives, deletes, and handles 100 conversations with 500 messages", () => {
    const database = new WorkbenchDatabase(":memory:");
    for (let index = 0; index < 100; index += 1) {
      const conversation = database.createConversation({
        title: index === 73 ? "Needle project" : `Conversation ${index}`,
        cwd: process.cwd(),
        model: "chatgpt-web/medium",
        effort: "high",
      });
      for (let message = 0; message < 5; message += 1) {
        database.appendMessage(conversation.id, message % 2 ? "ASSISTANT" : "USER", `message ${message}`);
      }
      if (index === 10) database.updateConversation(conversation.id, { archived: true });
    }
    expect(database.counts()).toEqual({ conversations: 100, messages: 500 });
    expect(database.listConversations({ search: "Needle" })).toHaveLength(1);
    expect(database.listConversations({ archived: true })).toHaveLength(1);
    const target = database.listConversations({ search: "Needle" })[0]!;
    expect(database.deleteConversation(target.id)).toBe(true);
    expect(database.getConversation(target.id)).toBeNull();
    expect(database.integrityCheck()).toBe("ok");
    database.close();
  });

  test("marks interrupted active turns as recoverable errors on reopen", () => {
    const path = join(temporaryDirectory(), "recovery.sqlite");
    let database = new WorkbenchDatabase(path);
    const conversation = database.createConversation({
      cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high", status: "running",
    });
    database.close();
    database = new WorkbenchDatabase(path);
    expect(database.getConversation(conversation.id)?.status).toBe("error");
    expect(database.listMessages(conversation.id).at(-1)?.metadata.code).toBe("workbench_interrupted");
    database.close();
  });

  test("builds deterministic bounded titles", () => {
    expect(deterministicTitle("  analyze\n this   project  ")).toBe("analyze this project");
    expect(deterministicTitle("x".repeat(100))).toHaveLength(72);
  });

  test("persists idempotent maintenance progress and rebuilds the latest run after reopen", () => {
    const path = join(temporaryDirectory(), "maintenance.sqlite");
    let database = new WorkbenchDatabase(path);
    const first = database.upsertMaintenanceProgress({
      runId: "ai-30-20260830t0511z",
      eventKey: "health-gate",
      title: "智罗盘AI 持续升级",
      status: "RUNNING",
      phase: "健康检查",
      summary: "A/B/C、SQLite 与 outbox 已通过。",
      currentAction: "准备运行定向测试",
      sourceCommit: "eba7593c8cb5b83762b95eff46d96c0635b1e380",
      evidence: ["17841=ok", "17842=ok", "sqlite=ok"],
    });
    expect(first.created).toBe(true);
    const duplicate = database.upsertMaintenanceProgress({
      runId: "ai-30-20260830t0511z",
      eventKey: "health-gate",
      title: "智罗盘AI 持续升级",
      status: "RUNNING",
      phase: "健康检查",
      summary: "A/B/C、SQLite 与 outbox 已通过。",
      currentAction: "准备运行定向测试",
      sourceCommit: "eba7593c8cb5b83762b95eff46d96c0635b1e380",
      evidence: ["17841=ok", "17842=ok", "sqlite=ok"],
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.progress.events).toHaveLength(1);
    const blocked = database.upsertMaintenanceProgress({
      runId: "ai-30-20260830t0511z",
      eventKey: "install-gate",
      title: "智罗盘AI 持续升级",
      status: "WAITING_USER",
      phase: "安装门",
      summary: "候选包已验证，安装等待一次性迁移决定。",
      blocker: "旧专用 Chrome 仍属于 Launcher Windows Job。",
      sourceCommit: "eba7593c8cb5b83762b95eff46d96c0635b1e380",
      buildId: "a786a0661de3509bd513a0b958b683b17e1cb4eb93d40684d96c37e1db244c47",
      evidence: ["PACKAGED_LAUNCHER_SMOKE_OK win32/x64"],
    });
    expect(blocked.progress.events.map(event => event.sequence)).toEqual([1, 2]);
    expect(blocked.progress.status).toBe("WAITING_USER");
    const completed = database.upsertMaintenanceProgress({
      runId: "ai-30-20260830t0511z",
      eventKey: "completed",
      title: "智罗盘AI 持续升级",
      status: "COMPLETED",
      phase: "维护完成",
      summary: "所有门槛均已通过。",
      sourceCommit: "eba7593c8cb5b83762b95eff46d96c0635b1e380",
    });
    expect(completed.progress.completedAt).toBeString();
    expect(() => database.upsertMaintenanceProgress({
      runId: "ai-30-20260830t0511z",
      eventKey: "late-regression",
      title: "智罗盘AI 持续升级",
      status: "RUNNING",
      phase: "错误回退",
      summary: "该事件不得写入。",
    })).toThrow(MaintenanceProgressTransitionError);
    expect(database.maintenanceProgress("ai-30-20260830t0511z")).toMatchObject({
      status: "COMPLETED",
      phase: "维护完成",
      events: [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }],
    });
    database.close();

    database = new WorkbenchDatabase(path);
    expect(database.latestMaintenanceProgress()).toMatchObject({
      runId: "ai-30-20260830t0511z",
      status: "COMPLETED",
      phase: "维护完成",
    });
    expect(database.latestMaintenanceProgress()?.events).toHaveLength(3);
    expect(database.integrityCheck()).toBe("ok");
    database.close();
  });
});

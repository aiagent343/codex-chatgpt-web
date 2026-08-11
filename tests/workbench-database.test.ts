import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase, deterministicTitle } from "../src/workbench/database";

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
});

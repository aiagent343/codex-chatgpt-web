import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import type { CodexRunner } from "../src/workbench/types";

const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function waitForIdle(manager: ConversationManager): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (manager.activeTurnCount() === 0) return;
    await Bun.sleep(2);
  }
  throw new Error("Workbench soak turn did not settle");
}

test("20 resumed turns keep tools, failures, and session state bounded", async () => {
  const root = mkdtempSync(join(tmpdir(), "cww-soak-"));
  paths.push(root);
  const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
  let invocation = 0;
  const runner: CodexRunner = {
    cliVersion: "0.146.1",
    async runTurn(options, emit) {
      invocation += 1;
      if (invocation > 1) expect(options.threadId).toBe(threadId);
      await emit({ type: "thread.started", thread_id: threadId });
      if (invocation % 3 === 0) {
        await emit({ type: "item.started", item: { id: "item_0", type: "command_execution", command: "Get-Date", status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "Get-Date", aggregated_output: `time-${invocation}`, exit_code: 0, status: "completed" } });
      }
      if (invocation % 7 === 0) {
        await emit({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "Get-Dat", status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "Get-Dat", aggregated_output: "CommandNotFoundException", exit_code: 1, status: "failed" } });
        await emit({ type: "item.started", item: { id: "item_2", type: "command_execution", command: "Get-Date", status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "item_2", type: "command_execution", command: "Get-Date", aggregated_output: "corrected", exit_code: 0, status: "completed" } });
      }
      await emit({ type: "item.completed", item: { id: "item_final", type: "agent_message", text: `final-${invocation}` } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    },
  };
  const database = new WorkbenchDatabase(":memory:");
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")));
  const conversation = manager.createConversation({ cwd: process.cwd() });
  const startHeap = process.memoryUsage().heapUsed;
  for (let turn = 1; turn <= 20; turn += 1) {
    await manager.submitTurn(conversation.id, `turn ${turn}`);
    await waitForIdle(manager);
  }
  const events = database.listMessages(conversation.id);
  expect(invocation).toBe(20);
  expect(events.filter(event => event.eventType === "USER")).toHaveLength(20);
  expect(events.filter(event => event.eventType === "ASSISTANT")).toHaveLength(20);
  expect(new Set(events.filter(event => event.eventType === "TOOL_CALL").map(event => event.itemId)).size)
    .toBe(events.filter(event => event.eventType === "TOOL_CALL").length);
  expect(manager.activeTurnCount()).toBe(0);
  expect(database.getConversation(conversation.id)?.status).toBe("idle");
  expect(database.integrityCheck()).toBe("ok");
  expect(process.memoryUsage().heapUsed - startHeap).toBeLessThan(64 * 1024 * 1024);
  database.close();
});

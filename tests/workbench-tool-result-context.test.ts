import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { classifyRepairFailure } from "../src/workbench/autonomous/repair-evidence-analyzer";
import type { MissionOperationRecord } from "../src/workbench/mission/types";
import type { CodexRunner } from "../src/workbench/types";

// Synthetic App Server events only; no model, command, Provider, or existing DB is opened.
test("manager preserves successful source-search output and still fails actual diagnostics", async () => {
  const parent = realpathSync(tmpdir());
  const root = realpathSync(mkdtempSync(join(parent, "cww-tool-context-")));
  const database = new WorkbenchDatabase(":memory:");
  const cases = [
    { id: "source-search", exitCode: 0, expected: "completed", output: [
      "history.log:42: Traceback (most recent call last):",
      'fixture.ts:43: const marker = "ParserError";',
      "history.log:44: CategoryInfo : ObjectNotFound",
    ].join("\n") },
    { id: "powershell-error", exitCode: 0, expected: "failed",
      output: "CategoryInfo : ObjectNotFound\nFullyQualifiedErrorId : CommandNotFoundException" },
    { id: "nonzero-exit", exitCode: 7, expected: "failed", output: "partial output retained" },
  ];
  let calls = 0;
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(_options, emit) {
    calls += 1;
    await emit({ type: "thread.started", thread_id: "tool-context-thread" });
    for (const item of cases) {
      // A conditional PowerShell wrapper, not a startsWith("rg") special case.
      const command = "if (Get-Command rg) { rg -n error . } else { Get-Content fixture.txt }";
      await emit({ type: "item.started", transport: "app_server", item: {
        id: item.id, type: "command_execution", command, status: "inProgress",
      } });
      await emit({ type: "item.completed", transport: "app_server", item: {
        id: item.id, type: "command_execution", command, status: "completed",
        exit_code: item.exitCode, aggregated_output: item.output,
      } });
    }
    await emit({ type: "item.completed", item: { id: "answer", type: "agent_message", text: "Inspection complete; actual failures retained." } });
    await emit({ type: "turn.completed" });
    return { exitCode: 0, threadId: "tool-context-thread", stderr: "", cancelled: false };
  } };
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "test.log")));
  try {
    const conversation = manager.createConversation({ cwd: root });
    await manager.submitTurn(conversation.id, "Inspect saved source and preserve actual failure evidence.");
    const started = Date.now();
    while (manager.activeTurnCount() !== 0) {
      if (Date.now() - started > 2_000) throw new Error("Synthetic manager turn did not settle");
      await Bun.sleep(10);
    }
    const results = database.listMessages(conversation.id).filter(item => item.eventType === "TOOL_OUTPUT");
    expect(calls).toBe(1);
    expect(results).toHaveLength(cases.length);
    for (const [index, item] of cases.entries()) {
      expect(results[index]?.metadata).toMatchObject({ exitCode: item.exitCode, status: item.expected });
      expect(results[index]?.content).toBe(item.output);
      const operation = { id: item.id, status: "COMPLETED", toolName: "shell_command",
        safetyClass: "READ_ONLY", input: { command: "rg -n error ." },
        output: { status: "completed", exitCode: item.exitCode, output: item.output } } as MissionOperationRecord;
      const before = JSON.stringify(operation);
      expect(classifyRepairFailure(operation) !== null).toBe(item.expected === "failed");
      expect(JSON.stringify(operation)).toBe(before);
    }
  } finally {
    database.close();
    const target = realpathSync(root);
    if (dirname(target) !== parent || !basename(target).startsWith("cww-tool-context-")) {
      throw new Error("Unsafe synthetic fixture cleanup");
    }
    rmSync(target, { recursive: true });
  }
});

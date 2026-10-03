import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import type { CodexParsedRequest } from "../src/types";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cww-failed-ingress-"));
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository);
  const context = coordinator.createTurnMission({ conversationId: conversation.id,
    title: "failed result ingress", goal: "protocol-only fixture", threadId: "thread-failed-ingress" });
  coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-execution");
  return { database, repository, coordinator, context, close() {
    database.close();
    const resolved = realpathSync(root), prefix = realpathSync(tmpdir()) + sep;
    if (!resolved.startsWith(prefix) || !resolved.includes("cww-failed-ingress-")) throw new Error("unsafe fixture cleanup");
    rmSync(resolved, { recursive: true });
  } };
}
function parsed(input: unknown[]): CodexParsedRequest {
  return { modelId: "gpt-5.6-sol", stream: true, options: {},
    context: { messages: [], tools: [] }, _rawBody: {
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread-failed-ingress", turn_id: "turn-failed-ingress" }) },
      input,
    } } as unknown as CodexParsedRequest;
}
function shell(callId: string, command = "Get-Item missing-fixture.txt"): BrokerToolRequest {
  return { callId, wireName: "shell_command", freeform: false, arguments: { command } };
}

for (const outputType of ["function_call_output", "custom_tool_call_output"]) {
  test(outputType + " preserves an App Server FAILED result while a sibling plan completes", () => {
    const f = fixture();
    try {
      const tool = shell("call-failed");
      const batch = f.coordinator.prepareToolBatch(parsed([]), [tool], "browser-first")!;
      const id = batch.operations[0]!.id;
      f.coordinator.beginTrustedReadOnlyAppServerCommand(f.context.mission.id, id);
      f.coordinator.confirmTrustedReadOnlyAppServerCommand(f.context.mission.id, id);
      f.coordinator.bindAppServerToolItem(f.context.mission.id, tool.callId, tool.arguments!.command as string);
      const failed = f.coordinator.settleAppServerToolItem(f.context.mission.id, tool.callId, "failed",
        { exitCode: 1, output: "fixture missing file" }, { authoritative: true }, tool.arguments!.command as string)!;
      expect(failed.status).toBe("FAILED");
      const plan: BrokerToolRequest = { callId: "call-plan", wireName: "update_plan", freeform: false,
        arguments: { plan: [{ step: "Inspect tool error", status: "in_progress" }] } };
      const planBatch = f.coordinator.prepareToolBatch(parsed([]), [plan], "browser-plan")!;
      const input = parsed([
        { type: "function_call_output", call_id: plan.callId, output: "Plan updated" },
        { type: outputType, call_id: tool.callId, output: "Exit code: 1; fixture missing file" },
      ]);
      expect(f.coordinator.persistToolOutputs(input)?.newlyCompletedOperationIds).toEqual([planBatch.operations[0]!.id]);
      expect(f.repository.getOperation(id)).toEqual(failed);
      const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
      expect(f.coordinator.persistToolOutputs(input)?.newlyCompletedOperationIds).toEqual([]);
      expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
      expect(f.repository.getOperation(id)).toEqual(failed);
      // The ordinary next model decision may be new work, but ingress itself never redispatches.
      const next = f.coordinator.prepareToolBatch(parsed([]), [shell("call-next", "Get-Date")], "browser-next")!;
      expect(next.operations).toHaveLength(1);
      expect(next.operations[0]!.id).not.toBe(id);
      expect(next.operations[0]!.status).toBe("PREPARED");
      expect(f.repository.getOperation(id)).toEqual(failed);
      expect(checkpoints.filter(c => c.eventType === "TOOL_DISPATCHED")).toHaveLength(2);
      expect(checkpoints.filter(c => c.eventType === "TOOL_COMPLETED")).toHaveLength(1);
      expect(f.database.sqlite.query("SELECT count(*) AS n FROM approval_requests").get()).toEqual({ n: 0 });
    } finally { f.close(); }
  });
}

test("a later success-looking payload cannot resolve an UNKNOWN App Server operation", () => {
  const f = fixture();
  try {
    const tool = shell("call-unknown");
    const batch = f.coordinator.prepareToolBatch(parsed([]), [tool], "browser-unknown")!;
    const id = batch.operations[0]!.id;
    f.coordinator.beginTrustedReadOnlyAppServerCommand(f.context.mission.id, id);
    f.coordinator.confirmTrustedReadOnlyAppServerCommand(f.context.mission.id, id);
    f.coordinator.bindAppServerToolItem(f.context.mission.id, tool.callId, tool.arguments!.command as string);
    const unknown = f.coordinator.settleAppServerToolItem(f.context.mission.id, tool.callId, "interrupted",
      { outcome: "UNKNOWN" }, undefined, tool.arguments!.command as string)!;
    const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
    expect(f.coordinator.persistToolOutputs(parsed([
      { type: "function_call_output", call_id: tool.callId, output: "Success", status: "completed" },
    ]))?.newlyCompletedOperationIds).toEqual([]);
    expect(f.repository.getOperation(id)).toEqual(unknown);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
    expect(f.coordinator.canRecover(f.context, "transport_disconnect")).toBe(false);
    expect(() => f.repository.transitionOperation(id, "COMPLETED", f.context.mission.fencingToken))
      .toThrow("Invalid operation transition: UNKNOWN -> COMPLETED");
  } finally { f.close(); }
});

import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator, classifyOperationSafety } from "../src/workbench/mission/post-tool-recovery";
import { CodexPlanProjectionCoordinator } from "../src/workbench/autonomous/plan-projection";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import type { CodexParsedRequest } from "../src/types";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cww-native-plan-approval-"));
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository);
  const context = coordinator.createTurnMission({ conversationId: conversation.id,
    title: "native plan", goal: "protocol-only fixture", threadId: "thread-native-plan" });
  coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-execution");
  return { database, repository, coordinator, context, close() {
    database.close();
    const resolved = realpathSync(root), prefix = realpathSync(tmpdir()) + sep;
    if (!resolved.startsWith(prefix) || !resolved.includes("cww-native-plan-approval-")) throw new Error("unsafe fixture cleanup");
    rmSync(resolved, { recursive: true });
  } };
}
function parsed(input: unknown[]): CodexParsedRequest {
  return { modelId: "gpt-5.6-sol", stream: true, options: {},
    context: { messages: [], tools: [] }, _rawBody: {
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread-native-plan", turn_id: "turn-native-plan" }) },
      input,
    } } as unknown as CodexParsedRequest;
}
const plan: BrokerToolRequest = { callId: "call-native-plan", wireName: "update_plan", freeform: false,
  arguments: { explanation: "native progress only", plan: [
    { step: "Read evidence", status: "in_progress" }, { step: "Verify evidence", status: "pending" },
  ] } };

test("native update_plan is retained and its exact tool result crosses the App Server boundary without a side-effect approval", () => {
  const f = fixture();
  try {
    const batch = f.coordinator.prepareToolBatch(parsed([]), [plan], "browser-plan")!;
    expect(batch.operations).toHaveLength(1);
    expect(f.repository.getOperation(batch.operations[0]!.id)?.status).toBe("PREPARED");
    const input = parsed([{ type: "function_call_output", call_id: plan.callId, output: "Plan updated" }]);
    const result = f.coordinator.persistToolOutputs(input)!;
    expect(result.newlyCompletedOperationIds).toEqual([batch.operations[0]!.id]);
    expect(f.repository.getOperation(batch.operations[0]!.id)).toMatchObject({ status: "COMPLETED",
      safetyClass: "READ_ONLY", input: plan.arguments, output: { callId: plan.callId, output: "Plan updated" } });
    expect(f.database.sqlite.query("SELECT count(*) AS n FROM approval_requests").get()).toEqual({ n: 0 });
    expect(new CodexPlanProjectionCoordinator(f.coordinator).projectNativePlan(f.context.mission.id)?.items)
      .toMatchObject([{ step: "Read evidence", progress: "IN_PROGRESS" }, { step: "Verify evidence", progress: "PENDING" }]);
    const checkpoints = f.repository.listCheckpoints(f.context.mission.id).length;
    expect(f.coordinator.persistToolOutputs(input)?.newlyCompletedOperationIds).toEqual([]);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toHaveLength(checkpoints);
    const replay = f.coordinator.prepareToolBatch(parsed([]), [{ ...plan, callId: "different-call-id" }], "browser-replay")!;
    expect(replay.operations).toEqual([]);
    expect(replay.replayedCompleted.map(x => x.id)).toEqual([batch.operations[0]!.id]);
  } finally { f.close(); }
});

test("no result or a foreign call_id cannot complete a prepared native plan", () => {
  const f = fixture();
  try {
    const batch = f.coordinator.prepareToolBatch(parsed([]), [plan], "browser-plan")!;
    f.coordinator.persistToolOutputs(parsed([]));
    f.coordinator.persistToolOutputs(parsed([{ type: "function_call_output", call_id: "foreign", output: "Plan updated" }]));
    expect(f.repository.getOperation(batch.operations[0]!.id)?.status).toBe("PREPARED");
    expect(new CodexPlanProjectionCoordinator(f.coordinator).projectNativePlan(f.context.mission.id)).toBeNull();
  } finally { f.close(); }
});

test("native plan exemption does not admit namespaced, freeform, or unrelated side-effect tools", () => {
  for (const tool of [{ ...plan, wireName: "mcp__service__update_plan" },
    { ...plan, freeform: true }, { ...plan, wireName: "UPDATE_PLAN" },
    { ...plan, wireName: "send_email" }]) {
    expect(classifyOperationSafety(tool)).toBe("NON_IDEMPOTENT_SIDE_EFFECT");
  }
});

test("a completed-looking result cannot approve a real file write", () => {
  const f = fixture();
  try {
    const tool: BrokerToolRequest = { callId: "call-write", wireName: "shell_command", freeform: false,
      arguments: { command: "Set-Content result.txt ok" } };
    const batch = f.coordinator.prepareToolBatch(parsed([]), [tool], "browser-write")!;
    expect(() => f.coordinator.persistToolOutputs(parsed([
      { type: "function_call_output", call_id: tool.callId, output: "Plan updated" },
    ]))).toThrow("requires an exact Approval");
    expect(f.repository.getOperation(batch.operations[0]!.id)?.status).toBe("PREPARED");
    expect(f.database.sqlite.query("SELECT count(*) AS n FROM approval_requests").get()).toEqual({ n: 0 });
  } finally { f.close(); }
});


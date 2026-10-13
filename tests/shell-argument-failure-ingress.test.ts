import { expect, test } from "bun:test";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexParsedRequest } from "../src/types";
import { missionOperationTrustedForVerification } from "../src/workbench/mission/tool-evidence";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";

const failure = 'failed to parse function arguments: invalid type: string "120000", expected u64 at line 1 column 191';
const args = { command: "Set-Content result.txt example", timeout_ms: "120000" };
function request(input: unknown[]): CodexParsedRequest {
  return { modelId: "test", stream: true, options: {}, context: { messages: [], tools: [] }, _rawBody: {
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "argument-thread", turn_id: "argument-turn" }) }, input,
  } } as unknown as CodexParsedRequest;
}
function fixture(input: Record<string, unknown> = args, wireName = "shell_command", appServer = true) {
  const db = new WorkbenchDatabase(":memory:");
  const conversation = db.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const repo = new MissionRepository(db), coordinator = new PostToolRecoveryCoordinator(repo);
  const context = coordinator.createTurnMission({ conversationId: conversation.id, title: "argument fixture", goal: "offline only", threadId: "argument-thread" });
  if (appServer) coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "argument-fixture");
  const tool = { callId: "argument-call", wireName, freeform: false, arguments: input };
  const batch = coordinator.prepareToolBatch(request([]), [tool], "fixture-browser")!;
  const history = [
    { type: "function_call", name: wireName, call_id: tool.callId, arguments: JSON.stringify(input) },
    { type: "function_call_output", call_id: tool.callId, output: failure },
  ];
  return { db, repo, coordinator, context, tool, operationId: batch.operations[0]!.id, history };
}

test("native timeout argument rejection is retained as cancelled, not dispatched or successful", () => {
  const f = fixture();
  try {
    const outcome = f.coordinator.persistToolOutputs(request(f.history))!;
    expect(outcome.newlyCompletedOperationIds).toEqual([]);
    expect(f.repo.getOperation(f.operationId)).toMatchObject({ status: "CANCELLED", input: args,
      dispatchStartedAt: null, completedAt: null, output: { output: failure, type: "function_call_output",
        failureKind: "SHELL_ARGUMENT_VALIDATION", sideEffectDispatched: false, trustedSuccess: false } });
    expect(missionOperationTrustedForVerification(f.repo.getOperation(f.operationId)!)).toBe(false);
    const checkpoints = f.repo.listCheckpoints(f.context.mission.id);
    expect(checkpoints.filter(c => c.eventType === "TOOL_DISPATCHED" || c.eventType === "TOOL_COMPLETED")).toEqual([]);
    expect(f.db.sqlite.query("SELECT count(*) n FROM approval_requests").get()).toEqual({ n: 0 });
    const before = JSON.stringify(f.repo.getOperation(f.operationId));
    f.coordinator.persistToolOutputs(request(f.history));
    expect(JSON.stringify(f.repo.getOperation(f.operationId))).toBe(before);
    expect(f.repo.listCheckpoints(f.context.mission.id)).toHaveLength(checkpoints.length);
    const corrected = f.coordinator.prepareToolBatch(request(f.history), [{ ...f.tool, callId: "corrected-call",
      arguments: { ...args, timeout_ms: 120000 } }], "corrected-browser")!;
    expect(corrected.operations).toHaveLength(1);
    expect(corrected.operations[0]?.status).toBe("PREPARED");
    expect(() => f.coordinator.persistToolOutputs(request([
      { type: "function_call_output", call_id: "corrected-call", output: "Done" },
    ]))).toThrow("requires an exact Approval");
  } finally { f.db.close(); }
});

for (const variant of ["valid-timeout", "foreign-call", "missing-call", "call-after-result", "different-arguments",
  "duplicate-call", "duplicate-output", "wrong-turn", "wrong-type", "trailing-output", "different-error-value", "namespaced-tool", "correlated-item", "stale-fence"] as const) {
  test(`argument rejection does not excuse ${variant}`, () => {
    const f = fixture(variant === "valid-timeout" ? { ...args, timeout_ms: 120000 } : args,
      variant === "namespaced-tool" ? "mcp__shell_command" : "shell_command");
    try {
      const h: Record<string, unknown>[] = structuredClone(f.history);
      if (variant === "foreign-call") h[0]!.call_id = "different";
      if (variant === "missing-call") h.shift();
      if (variant === "call-after-result") h.reverse();
      if (variant === "different-arguments") h[0]!.arguments = JSON.stringify({ ...args, command: "different" });
      if (variant === "duplicate-call") h.unshift({ ...h[0]! });
      if (variant === "duplicate-output") h.push({ ...h[1]! });
      if (variant === "wrong-turn") h[0]!.internal_chat_message_metadata_passthrough = { turn_id: "other-turn" };
      if (variant === "wrong-type") h[1]!.type = "custom_tool_call_output";
      if (variant === "trailing-output") h[1]!.output = failure + "\ncommand ran";
      if (variant === "different-error-value") h[1]!.output = failure.replace('"120000"', '"30000"');
      if (variant === "correlated-item") f.repo.bindOperationExecution(f.operationId, f.context.mission.fencingToken,
        { codexItemId: f.tool.callId, command: args.command });
      if (variant === "stale-fence") f.db.sqlite.query("UPDATE missions SET fencing_token=fencing_token+1 WHERE id=?").run(f.context.mission.id);
      if (variant === "stale-fence") {
        try { f.coordinator.persistToolOutputs(request(h)); } catch { /* stale lease must not settle */ }
      } else expect(() => f.coordinator.persistToolOutputs(request(h))).toThrow(
        variant === "correlated-item" ? "boundary is not proven" : "requires an exact Approval");
      expect(f.repo.getOperation(f.operationId)?.status).toBe("PREPARED");
    } finally { f.db.close(); }
  });
}

for (const defect of ["ended-attempt", "superseded-attempt", "expired-thread", "wrong-thread", "wrong-turn", "approval-present", "dispatch-started", "output-present"] as const) {
  test(`atomic settlement refuses ${defect}`, () => {
    const f = fixture();
    try {
      if (defect === "ended-attempt") f.repo.transitionAttempt(f.context.attempt.id, "INTERRUPTED", f.context.mission.fencingToken);
      if (defect === "superseded-attempt") f.db.sqlite.query("UPDATE mission_steps SET current_attempt_id=NULL WHERE id=?").run(f.context.step.id);
      if (defect === "expired-thread") f.db.sqlite.query("UPDATE mission_thread_leases SET lease_expires_at='2000-01-01T00:00:00Z' WHERE mission_id=?").run(f.context.mission.id);
      if (defect === "approval-present") {
        f.repo.bindOperationExecution(f.operationId, f.context.mission.fencingToken,
          { codexItemId: f.tool.callId, command: args.command });
        new ApprovalLifecycleService(f.db, f.repo).observeServerRequest({
        id: "argument-approval", method: "item/commandExecution/requestApproval", params: {
          threadId: "argument-thread", turnId: "argument-turn", itemId: f.tool.callId, command: args.command,
          cwd: process.cwd(), startedAtMs: Date.now(),
        },
      }, { conversationId: f.context.mission.conversationId, missionId: f.context.mission.id,
        stepId: f.context.step.id, attemptId: f.context.attempt.id, operationId: f.operationId });
        // Corrupt only the in-memory fixture's correlation to isolate approval_count.
        f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json='null',version=1 WHERE id=?").run(f.operationId);
      }
      if (defect === "dispatch-started") f.db.sqlite.query("UPDATE mission_operations SET dispatch_started_at=? WHERE id=?").run(new Date().toISOString(), f.operationId);
      if (defect === "output-present") f.db.sqlite.query("UPDATE mission_operations SET output_json='{}' WHERE id=?").run(f.operationId);
      const before = f.repo.getOperation(f.operationId), checkpoints = f.repo.listCheckpoints(f.context.mission.id);
      expect(() => f.repo.settlePreApprovalShellArgumentFailure(f.operationId, f.context.mission.fencingToken, {
        callId: f.tool.callId, attemptId: f.context.attempt.id, arguments: args, output: failure,
        threadId: defect === "wrong-thread" ? "other" : "argument-thread",
        turnId: defect === "wrong-turn" ? "other" : "argument-turn",
      })).toThrow("boundary is not proven");
      expect(f.repo.getOperation(f.operationId)).toEqual(before);
      expect(f.repo.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
    } finally { f.db.close(); }
  });
}

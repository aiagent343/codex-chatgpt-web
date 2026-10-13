import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";

// In-memory result-ingress tests. No model, process, business file or live DB.
function fixture() {
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "file-result-test" });
  const conversation = db.createConversation({ cwd: tmpdir(), model: "chatgpt-web/high", effort: "high" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "file-result",
    goal: "isolated ingress regression", threadId: "thread-file" });
  recovery.markAppServerExecution(context.mission.id, context.attempt.id, "execution-file");
  recovery.bindAppServerTurn(context.mission.id, context.attempt.id, "thread-file", "turn-file");
  const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "file-op", toolName: "apply_patch",
    safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { input: "fixture only" },
    expectedEffect: { relayCallId: "patch-item" } }, context.mission.fencingToken);
  recovery.bindAppServerToolItem(context.mission.id, "patch-item");
  const fields = { codexItemId: "patch-item", threadId: "thread-file", turnId: "turn-file",
    status: "completed", output: { status: "completed", changes: [] } };
  const settle = () => repository.settleUnpromptedAppServerFileChange(operation.id, context.mission.fencingToken, fields);
  return { db, repository, recovery, conversation, context, operation, fields, settle };
}

test("unprompted result does not grant dispatch, create approval or make a write replayable", () => {
  const f = fixture();
  try {
    expect(() => f.repository.transitionOperation(f.operation.id, "DISPATCHING",
      f.context.mission.fencingToken)).toThrow("requires an exact Approval");
    const result = f.settle()!;
    expect(result.status).toBe("COMPLETED");
    expect(result.dispatchStartedAt).toBeNull();
    expect(f.db.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
    expect(() => f.repository.reopenSafeOperation(f.operation.id, f.context.mission.fencingToken)).toThrow();
    const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
    expect(checkpoints.filter(c => c.eventType === "TOOL_DISPATCHED")).toHaveLength(1);
    expect(checkpoints.filter(c => c.eventType === "TOOL_COMPLETED")).toHaveLength(1);
    expect(f.recovery.settleAppServerToolItem(f.context.mission.id, "patch-item", "completed",
      f.fields.output, undefined, "", { threadId: "thread-file", turnId: "turn-file" })).toEqual(result);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
  } finally { f.db.close(); }
});

for (const defect of ["wrong-call", "wrong-thread", "wrong-turn", "missing-start", "wrong-tool",
  "wrong-safety", "missing-execution", "ended-attempt", "expired-mission", "expired-thread",
  "wrong-fence", "missing-changes", "status-mismatch"] as const) {
  test(`reject unprompted file result: ${defect}`, () => {
    const f = fixture();
    try {
      if (defect === "wrong-call") f.fields.codexItemId = "other";
      if (defect === "wrong-thread") f.fields.threadId = "other";
      if (defect === "wrong-turn") f.fields.turnId = "other";
      if (defect === "missing-start") f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json='null' WHERE id=?").run(f.operation.id);
      if (defect === "wrong-tool") f.db.sqlite.query("UPDATE mission_operations SET tool_name='shell_command' WHERE id=?").run(f.operation.id);
      if (defect === "wrong-safety") f.db.sqlite.query("UPDATE mission_operations SET safety_class='READ_ONLY' WHERE id=?").run(f.operation.id);
      if (defect === "missing-execution") f.db.sqlite.query("UPDATE mission_attempts SET request_id=NULL WHERE id=?").run(f.context.attempt.id);
      if (defect === "ended-attempt") f.repository.transitionAttempt(f.context.attempt.id, "INTERRUPTED", f.context.mission.fencingToken);
      if (defect === "expired-mission") f.db.sqlite.query("UPDATE missions SET lease_expires_at='2000-01-01T00:00:00Z' WHERE id=?").run(f.context.mission.id);
      if (defect === "expired-thread") f.db.sqlite.query("UPDATE mission_thread_leases SET lease_expires_at='2000-01-01T00:00:00Z' WHERE mission_id=?").run(f.context.mission.id);
      if (defect === "wrong-fence") f.context.mission.fencingToken += 1;
      if (defect === "missing-changes") f.fields.output.changes = null as unknown as never[];
      if (defect === "status-mismatch") f.fields.output.status = "failed";
      const before = f.repository.getOperation(f.operation.id);
      const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
      expect(f.settle).toThrow();
      expect(f.repository.getOperation(f.operation.id)).toEqual(before);
      expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
    } finally { f.db.close(); }
  });
}

for (const decision of ["pending", "declined", "delivery-unknown"] as const) {
  test(`existing ${decision} approval cannot become an unprompted result`, () => {
    const f = fixture();
    try {
      const approvals = new ApprovalLifecycleService(f.db, f.repository);
      const approval = approvals.observeServerRequest({ id: "approval-file",
        method: "item/fileChange/requestApproval", params: { threadId: "thread-file",
          turnId: "turn-file", itemId: "patch-item", startedAtMs: Date.now(), grantRoot: tmpdir() } },
      { conversationId: f.conversation.id, missionId: f.context.mission.id,
        stepId: f.context.step.id, attemptId: f.context.attempt.id, operationId: f.operation.id });
      if (decision !== "pending") approvals.recordDecision({ approvalId: approval.id,
        conversationId: f.conversation.id, expectedVersion: approval.version,
        decision: decision === "declined" ? "decline" : "accept" });
      if (decision === "delivery-unknown") {
        approvals.prepareResponseDelivery(approval.id);
        approvals.markResponseUnknown(approval.id);
      }
      const before = f.repository.getOperation(f.operation.id);
      const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
      expect(f.settle()).toBeNull();
      expect(f.repository.getOperation(f.operation.id)).toEqual(before);
      expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
    } finally { f.db.close(); }
  });
}

for (const defect of ["wrong-thread", "wrong-turn", "missing-lineage", "missing-changes", "missing-id"] as const) {
  test(`decoder rejects malformed fileChange before manager: ${defect}`, async () => {
    const f = fixture();
    try {
      const decoder = new ProcessAppServerCodexRunner({ codexHome: tmpdir(),
        repository: f.repository, postToolRecovery: f.recovery });
      const decode = (decoder as unknown as { processMessage:
        (active: unknown, message: unknown, emit: (event: unknown) => void) => Promise<unknown> }).processMessage.bind(decoder);
      const params: Record<string, unknown> = { threadId: "thread-file", turnId: "turn-file",
        item: { id: "patch-item", type: "fileChange", status: "completed", changes: [] } };
      if (defect === "wrong-thread") params.threadId = "other";
      if (defect === "wrong-turn") params.turnId = "other";
      if (defect === "missing-lineage") delete params.turnId;
      if (defect === "missing-changes") delete (params.item as Record<string, unknown>).changes;
      if (defect === "missing-id") delete (params.item as Record<string, unknown>).id;
      const events: unknown[] = [];
      await expect(decode({ threadId: "thread-file", turnId: "turn-file" },
        { method: "item/completed", params }, event => { events.push(event); })).rejects.toThrow();
      expect(events).toHaveLength(0);
      expect(f.repository.getOperation(f.operation.id)?.status).toBe("PREPARED");
    } finally { f.db.close(); }
  });
}

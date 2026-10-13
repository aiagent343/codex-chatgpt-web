import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator, classifyOperationSafety } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { ConversationManager } from "../src/workbench/manager";
import { WorkbenchLogger } from "../src/workbench/logging";
import type { CodexJsonEvent, CodexRunner } from "../src/workbench/types";
import type { OperationSafetyClass } from "../src/workbench/mission/types";

// Evidence-only fixtures. Never execute the command strings, a model, or a live DB.
const databases: WorkbenchDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const command = "$target='fixture.txt'\n$text=[System.IO.File]::ReadAllText($target, [System.Text.UTF8Encoding]::new($false))\n$text";
function fixture(safety: OperationSafetyClass = "NON_IDEMPOTENT_SIDE_EFFECT") {
  const db = new WorkbenchDatabase(":memory:"); databases.push(db);
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "completion-fixture" });
  const conversation = db.createConversation({ cwd: tmpdir(), model: "chatgpt-web/high", effort: "high" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "fixture",
    goal: "record a native result", threadId: "fixture-thread" });
  recovery.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-execution");
  recovery.bindAppServerTurn(context.mission.id, context.attempt.id, "fixture-thread", "fixture-turn");
  const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "completion", toolName: "shell_command", safetyClass: safety,
    operationInput: { command }, expectedEffect: { relayCallId: "fixture-item" } }, context.mission.fencingToken);
  recovery.bindAppServerToolItem(context.mission.id, "fixture-item", command);
  const output: Record<string, unknown> = { status: "completed", exitCode: 0, output: "original file content" };
  const fields = { codexItemId: "fixture-item", threadId: "fixture-thread", turnId: "fixture-turn",
    command, status: "completed", output };
  const settle = () => repository.settleUnpromptedAppServerCommandCompletion(operation.id, context.mission.fencingToken, fields);
  return { db, repository, recovery, conversation, context, operation, output, fields, settle };
}
for (const safety of ["READ_ONLY", "IDEMPOTENT", "VERIFIABLE_SIDE_EFFECT", "NON_IDEMPOTENT_SIDE_EFFECT"] as const) {
  test(`native completion preserves ${safety}, without dispatch authority or replay`, () => {
    const f = fixture(safety);
    expect(classifyOperationSafety({ callId: "fixture-item", wireName: "shell_command", freeform: false,
      arguments: { command } })).toBe("NON_IDEMPOTENT_SIDE_EFFECT");
    if (safety !== "READ_ONLY") expect(() => f.repository.transitionOperation(f.operation.id, "DISPATCHING",
      f.context.mission.fencingToken)).toThrow("requires an exact Approval");
    const result = f.settle()!;
    expect(result.status).toBe("COMPLETED"); expect(result.safetyClass).toBe(safety);
    expect(result.dispatchStartedAt).toBeNull(); expect(result.output).toEqual(f.output);
    expect(result.observedEffect).toMatchObject({ nativeCommandResultObserved: true, appServerStatus: "completed",
      approvalRequestObserved: false, codexThreadId: "fixture-thread", codexTurnId: "fixture-turn" });
    expect(f.db.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
    expect(() => f.repository.reopenSafeOperation(result.id, f.context.mission.fencingToken)).toThrow();
    const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
    expect(checkpoints.filter(x => x.eventType === "TOOL_COMPLETED")).toHaveLength(1);
    expect(checkpoints.some(x => (x.state as { missionEvent?: string }).missionEvent === "TOOL_DISPATCH_STARTED")).toBe(false);
    expect(f.recovery.settleAppServerToolItem(f.context.mission.id, "fixture-item", "completed", f.output,
      undefined, command, { threadId: "fixture-thread", turnId: "fixture-turn" })).toEqual(result);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
  });
}
for (const defect of ["wrong-call", "wrong-thread", "wrong-turn", "wrong-command", "missing-command", "missing-start",
  "wrong-tool", "missing-execution", "ended-attempt", "superseded-attempt", "expired-mission", "expired-thread",
  "wrong-fence", "missing-output", "null-exit", "nonzero-exit", "nan-exit", "fractional-exit", "failed-status", "status-mismatch"] as const) {
  test(`completed native ingress rejects ${defect} without mutation`, () => {
    const f = fixture();
    if (defect === "wrong-call") f.fields.codexItemId = "other";
    if (defect === "wrong-thread") f.fields.threadId = "other";
    if (defect === "wrong-turn") f.fields.turnId = "other";
    if (defect === "wrong-command") f.fields.command = "other";
    if (defect === "missing-command") f.fields.command = "";
    if (defect === "missing-start") f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json='null' WHERE id=?").run(f.operation.id);
    if (defect === "wrong-tool") f.db.sqlite.query("UPDATE mission_operations SET tool_name='mcp_tool_call' WHERE id=?").run(f.operation.id);
    if (defect === "missing-execution") f.db.sqlite.query("UPDATE mission_attempts SET request_id=NULL WHERE id=?").run(f.context.attempt.id);
    if (defect === "ended-attempt") f.repository.transitionAttempt(f.context.attempt.id, "INTERRUPTED", f.context.mission.fencingToken);
    if (defect === "superseded-attempt") f.db.sqlite.query("UPDATE mission_steps SET current_attempt_id=NULL WHERE id=?").run(f.context.step.id);
    if (defect === "expired-mission") f.db.sqlite.query("UPDATE missions SET lease_expires_at='2000-01-01T00:00:00Z' WHERE id=?").run(f.context.mission.id);
    if (defect === "expired-thread") f.db.sqlite.query("UPDATE mission_thread_leases SET lease_expires_at='2000-01-01T00:00:00Z' WHERE mission_id=?").run(f.context.mission.id);
    if (defect === "wrong-fence") f.context.mission.fencingToken++;
    if (defect === "missing-output") delete f.output.output;
    if (defect === "null-exit") f.output.exitCode = null;
    if (defect === "nonzero-exit") f.output.exitCode = 1;
    if (defect === "nan-exit") f.output.exitCode = Number.NaN;
    if (defect === "fractional-exit") f.output.exitCode = 0.5;
    if (defect === "failed-status") f.fields.status = "failed";
    if (defect === "status-mismatch") f.output.status = "failed";
    const before = f.repository.getOperation(f.operation.id), checkpoints = f.repository.listCheckpoints(f.context.mission.id);
    expect(f.settle).toThrow(); expect(f.repository.getOperation(f.operation.id)).toEqual(before);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
  });
}
for (const decision of ["pending", "declined", "delivery-unknown"] as const) {
  test(`unprompted completion excludes existing ${decision} approval`, () => {
    const f = fixture(), approvals = new ApprovalLifecycleService(f.db, f.repository);
    const approval = approvals.observeServerRequest({ id: "approval", method: "item/commandExecution/requestApproval",
      params: { threadId: "fixture-thread", turnId: "fixture-turn", itemId: "fixture-item", command,
        cwd: tmpdir(), startedAtMs: Date.now() } }, { conversationId: f.conversation.id, missionId: f.context.mission.id,
      stepId: f.context.step.id, attemptId: f.context.attempt.id, operationId: f.operation.id });
    if (decision !== "pending") approvals.recordDecision({ approvalId: approval.id, conversationId: f.conversation.id,
      expectedVersion: approval.version, decision: decision === "declined" ? "decline" : "accept" });
    if (decision === "delivery-unknown") {
      approvals.prepareResponseDelivery(approval.id); approvals.markResponseUnknown(approval.id);
    }
    const before = f.repository.getOperation(f.operation.id), checkpoints = f.repository.listCheckpoints(f.context.mission.id);
    expect(f.settle()).toBeNull();
    expect(f.repository.getOperation(f.operation.id)).toEqual(before);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
    if (decision === "delivery-unknown") {
      // Approval was accepted and prepareResponseDelivery crossed DISPATCHING.
      // Preserve the existing result path: observing completion is not redelivery.
      expect(before!.status).toBe("DISPATCHING");
      const result = f.recovery.settleAppServerToolItem(f.context.mission.id, "fixture-item", "completed", f.output,
        undefined, command, { threadId: "fixture-thread", turnId: "fixture-turn" })!;
      expect(result.status).toBe("COMPLETED");
      expect(result.dispatchStartedAt).toBe(before!.dispatchStartedAt);
      expect(result.observedEffect).not.toHaveProperty("nativeCommandResultObserved");
      expect(f.db.sqlite.query("SELECT response_state FROM approval_requests WHERE id=?").get(approval.id))
        .toEqual({ response_state: "UNKNOWN" });
      expect(() => f.repository.reopenSafeOperation(result.id, f.context.mission.fencingToken)).toThrow();
      return;
    }
    expect(() => f.recovery.settleAppServerToolItem(f.context.mission.id, "fixture-item", "completed", f.output,
      undefined, command, { threadId: "fixture-thread", turnId: "fixture-turn" })).toThrow();
    expect(f.repository.getOperation(f.operation.id)).toEqual(before);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
  });
}
test("completion reaches UI through actual decoder/manager once without retrospective approval", async () => {
  const root = mkdtempSync(join(tmpdir(), "cww-native-completion-"));
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db), recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-fixture" });
  const decoder = new ProcessAppServerCodexRunner({ codexHome: root, repository, postToolRecovery: recovery });
  const decode = (decoder as unknown as { processMessage: (active: unknown, record: unknown,
    emit: (event: CodexJsonEvent) => void | Promise<void>) => Promise<unknown> }).processMessage.bind(decoder);
  let operationId = "", calls = 0;
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    if (++calls > 1) throw Error("No second fixture turn allowed");
    const threadId = "manager-thread", turnId = "manager-turn";
    await emit({ type: "thread.started", transport: "app_server", thread_id: threadId });
    await emit({ type: "turn.started", transport: "app_server", thread_id: threadId, turn_id: turnId });
    const mission = repository.getMission(options.missionId!)!;
    recovery.markAppServerExecution(mission.id, options.attemptId!, "manager-execution");
    operationId = repository.prepareOperation({ missionId: mission.id, stepId: options.stepId!, attemptId: options.attemptId!,
      operationKey: "manager-command", toolName: "shell_command", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT",
      operationInput: { command }, expectedEffect: { relayCallId: "manager-item" } }, mission.fencingToken).id;
    const active = { threadId, turnId, readOnlyCommandRequests: new Map() };
    const notify = (method: string, item: unknown) => decode(active, { method, params: { threadId, turnId, item } }, emit);
    await notify("item/started", { id: "manager-item", type: "commandExecution", command, status: "inProgress", exitCode: null, aggregatedOutput: "" });
    const ended = { id: "manager-item", type: "commandExecution", command, status: "completed", exitCode: 0, aggregatedOutput: "original file content" };
    await notify("item/completed", ended); await notify("item/completed", ended);
    await decode(active, { method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } }, emit);
    return { exitCode: 0, threadId, stderr: "", cancelled: false };
  } };
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "fixture.log")), undefined, recovery);
  try {
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    await manager.submitTurn(conversation.id, "Read fixture and report the result.");
    const deadline = Date.now() + 2000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0);
    const operation = repository.getOperation(operationId)!;
    expect(operation.status).toBe("COMPLETED"); expect(operation.dispatchStartedAt).toBeNull();
    expect(operation.safetyClass).toBe("NON_IDEMPOTENT_SIDE_EFFECT");
    const outputs = db.listMessages(conversation.id).filter(x => x.eventType === "TOOL_OUTPUT");
    expect(outputs).toHaveLength(1); expect(outputs[0]!.metadata).toMatchObject({ status: "completed", exitCode: 0 });
    expect(db.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
  } finally {
    db.close(); const target = realpathSync(root);
    if (!target.startsWith(realpathSync(tmpdir()) + sep) || !target.includes("cww-native-completion-")) throw Error("Unsafe cleanup");
    rmSync(target, { recursive: true });
  }
});

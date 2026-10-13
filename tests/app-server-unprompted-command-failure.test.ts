import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { ConversationManager } from "../src/workbench/manager";
import { WorkbenchLogger } from "../src/workbench/logging";
import { missionOperationTrustedForVerification } from "../src/workbench/mission/tool-evidence";
import type { CodexJsonEvent, CodexRunner } from "../src/workbench/types";
import type { OperationSafetyClass } from "../src/workbench/mission/types";

// No command, provider, model, live database or old task is executed by these fixtures.
function fixture(safetyClass: OperationSafetyClass = "READ_ONLY") {
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "failed-command-test" });
  const conversation = db.createConversation({ cwd: tmpdir(), model: "chatgpt-web/high", effort: "high" });
  const context = recovery.createTurnMission({ conversationId: conversation.id,
    title: "failed command", goal: "record an expected read error", threadId: "thread-command" });
  recovery.markAppServerExecution(context.mission.id, context.attempt.id, "command-test");
  recovery.bindAppServerTurn(context.mission.id, context.attempt.id, "thread-command", "turn-command");
  const command = "Get-Content -LiteralPath './missing-check.txt'";
  const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "failed-command", toolName: "shell_command",
    safetyClass, operationInput: { command }, expectedEffect: { relayCallId: "command-item" } },
  context.mission.fencingToken);
  recovery.bindAppServerToolItem(context.mission.id, "command-item", command);
  const output: Record<string, unknown> = { status: "failed", exitCode: 1,
    output: "Cannot find path './missing-check.txt' because it does not exist." };
  const fields = { threadId: "thread-command", turnId: "turn-command", command };
  const settle = () => recovery.settleAppServerToolItem(context.mission.id, "command-item", "failed",
    output, undefined, fields.command, fields);
  return { db, repository, recovery, conversation, context, operation, command, output, fields, settle };
}

test("finite failed unprompted command is FAILED, never cancellation or dispatch authority", () => {
  const f = fixture();
  try {
    const result = f.settle()!;
    expect(result.status).toBe("FAILED");
    expect(result.output).toEqual(f.output);
    expect(result.outputHash).not.toBeNull();
    expect(missionOperationTrustedForVerification(result)).toBe(false);
    expect(result.dispatchStartedAt).toBeNull();
    expect(result.observedEffect).toMatchObject({ nativeCommandResultObserved: true,
      approvalRequestObserved: false, codexThreadId: "thread-command", codexTurnId: "turn-command" });
    expect(f.db.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
    const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
    expect(checkpoints.filter(x => x.eventType === "TOOL_DISPATCHED")).toHaveLength(1);
    expect(checkpoints.filter(x => x.eventType === "TOOL_COMPLETED")).toHaveLength(0);
    expect(checkpoints.some(x => (x.state as { missionEvent?: string }).missionEvent === "TOOL_DISPATCH_STARTED")).toBe(false);
    expect(f.settle()).toEqual(result);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
  } finally { f.db.close(); }
});

for (const safety of ["IDEMPOTENT", "VERIFIABLE_SIDE_EFFECT", "NON_IDEMPOTENT_SIDE_EFFECT"] as const) {
  test(`failed native result preserves ${safety} and partial output without granting replay`, () => {
    const f = fixture(safety);
    try {
      f.output.output = "First step completed; later step failed. Partial effects are not undone.";
      expect(() => f.repository.transitionOperation(f.operation.id, "DISPATCHING",
        f.context.mission.fencingToken)).toThrow("requires an exact Approval");
      const result = f.settle()!;
      expect(result.status).toBe("FAILED");
      expect(result.safetyClass).toBe(safety);
      expect(result.output).toEqual(f.output);
      expect(result.outputHash).not.toBeNull();
      expect(result.dispatchStartedAt).toBeNull();
      expect(missionOperationTrustedForVerification(result)).toBe(false);
      expect(result.observedEffect).toMatchObject({ nativeCommandResultObserved: true,
        approvalRequestObserved: false, appServerStatus: "failed" });
      if (safety !== "IDEMPOTENT") {
        expect(() => f.repository.reopenSafeOperation(result.id, f.context.mission.fencingToken)).toThrow("Only failed safe operations");
      }
      const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
      expect(f.settle()).toEqual(result);
      expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
      expect(checkpoints.filter(x => x.eventType === "TOOL_COMPLETED")).toHaveLength(0);
      expect(checkpoints.some(x => (x.state as { missionEvent?: string }).missionEvent === "TOOL_DISPATCH_STARTED")).toBe(false);
      expect(f.db.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
    } finally { f.db.close(); }
  });
}

for (const defect of ["wrong-thread", "wrong-turn", "missing-start", "wrong-command", "wrong-call",
  "missing-execution", "ended-attempt", "expired-thread", "superseded-attempt",
  "null-exit", "zero-exit", "nan-exit", "fractional-exit", "missing-output", "status-mismatch", "wrong-tool"] as const) {
  test(`unprompted failed command rejects ${defect} without ledger mutation`, () => {
    const f = fixture();
    try {
      if (defect === "wrong-thread") f.fields.threadId = "other";
      if (defect === "wrong-turn") f.fields.turnId = "other";
      if (defect === "wrong-command") f.fields.command = "a different command";
      if (defect === "missing-start") f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json='null' WHERE id=?").run(f.operation.id);
      if (defect === "wrong-call") f.db.sqlite.query("UPDATE mission_operations SET expected_effect_json='{}' WHERE id=?").run(f.operation.id);
      if (defect === "missing-execution") f.db.sqlite.query("UPDATE mission_attempts SET request_id=NULL WHERE id=?").run(f.context.attempt.id);
      if (defect === "ended-attempt") f.repository.transitionAttempt(f.context.attempt.id, "INTERRUPTED", f.context.mission.fencingToken);
      if (defect === "expired-thread") f.db.sqlite.query("UPDATE mission_thread_leases SET lease_expires_at='2000-01-01T00:00:00Z' WHERE mission_id=?").run(f.context.mission.id);
      if (defect === "superseded-attempt") f.db.sqlite.query("UPDATE mission_steps SET current_attempt_id=NULL WHERE id=?").run(f.context.step.id);
      if (defect === "null-exit") f.output.exitCode = null;
      if (defect === "zero-exit") f.output.exitCode = 0;
      if (defect === "nan-exit") f.output.exitCode = Number.NaN;
      if (defect === "fractional-exit") f.output.exitCode = 1.5;
      if (defect === "missing-output") delete f.output.output;
      if (defect === "status-mismatch") f.output.status = "completed";
      if (defect === "wrong-tool") f.db.sqlite.query("UPDATE mission_operations SET tool_name='mcp_tool_call' WHERE id=?").run(f.operation.id);
      const before = f.repository.getOperation(f.operation.id);
      const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
      const settle = defect === "wrong-tool"
        ? () => f.repository.settleUnpromptedAppServerCommandFailure(f.operation.id, f.context.mission.fencingToken,
          { codexItemId: "command-item", status: "failed", output: f.output, ...f.fields })
        : f.settle;
      expect(settle).toThrow();
      expect(f.repository.getOperation(f.operation.id)).toEqual(before);
      expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
    } finally { f.db.close(); }
  });
}

for (const safety of ["READ_ONLY", "NON_IDEMPOTENT_SIDE_EFFECT"] as const) {
test(`native ${safety} failed command reaches FAILED through decoder and real manager exactly once`, async () => {
  const root = mkdtempSync(join(tmpdir(), "cww-command-result-"));
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-command-result" });
  const decoder = new ProcessAppServerCodexRunner({ codexHome: root, repository, postToolRecovery: recovery });
  const decode = (decoder as unknown as { processMessage: (active: unknown, message: unknown,
    emit: (event: CodexJsonEvent) => void | Promise<void>) => Promise<unknown> }).processMessage.bind(decoder);
  let operationId = "";
  let calls = 0;
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    if (++calls > 1) throw new Error("No second fixture turn allowed");
    const threadId = "manager-thread", turnId = "manager-turn";
    await emit({ type: "thread.started", transport: "app_server", thread_id: threadId });
    await emit({ type: "turn.started", transport: "app_server", thread_id: threadId, turn_id: turnId });
    const mission = repository.getMission(options.missionId!)!;
    recovery.markAppServerExecution(mission.id, options.attemptId!, "manager-command-execution");
    const command = "Get-Content -LiteralPath './missing-check.txt'";
    operationId = repository.prepareOperation({ missionId: mission.id, stepId: options.stepId!,
      attemptId: options.attemptId!, operationKey: "manager-command", toolName: "shell_command",
      safetyClass: safety, operationInput: { command }, expectedEffect: { relayCallId: "manager-item" } },
    mission.fencingToken).id;
    const active = { threadId, turnId, readOnlyCommandRequests: new Map() };
    const notify = (method: string, item: unknown) => decode(active, { method, params: { threadId, turnId, item } }, emit);
    await notify("item/started", { id: "manager-item", type: "commandExecution", command,
      status: "inProgress", exitCode: null, aggregatedOutput: "" });
    const ended = { id: "manager-item", type: "commandExecution", command,
      status: "failed", exitCode: 1, aggregatedOutput: "Cannot find path './missing-check.txt'." };
    await notify("item/completed", ended);
    await notify("item/completed", ended);
    await decode(active, { method: "turn/completed", params: { threadId,
      turn: { id: turnId, status: "completed", items: [], error: null } } }, emit);
    return { exitCode: 0, threadId, stderr: "", cancelled: false };
  } };
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "fixture.log")), undefined, recovery);
  try {
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    await manager.submitTurn(conversation.id, "Read the missing file and report its failure.");
    const deadline = Date.now() + 2000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0);
    const operation = repository.getOperation(operationId)!;
    expect(operation.status).toBe("FAILED");
    expect(operation.output).toMatchObject({ status: "failed", exitCode: 1 });
    expect(operation.dispatchStartedAt).toBeNull();
    expect(missionOperationTrustedForVerification(operation)).toBe(false);
    const outputs = db.listMessages(conversation.id).filter(x => x.eventType === "TOOL_OUTPUT");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.metadata).toMatchObject({ status: "failed", exitCode: 1 });
    expect(repository.listCheckpoints(operation.missionId).filter(x => x.eventType === "TOOL_DISPATCHED")).toHaveLength(1);
    expect(db.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
  } finally {
    db.close();
    const resolved = realpathSync(root);
    if (!resolved.startsWith(realpathSync(tmpdir()) + sep) || !resolved.includes("cww-command-result-")) throw new Error("Unsafe fixture cleanup");
    rmSync(resolved, { recursive: true });
  }
});
}

test("a pending approval is not replaced by unprompted failure observation", () => {
  const f = fixture();
  try {
    const approvals = new ApprovalLifecycleService(f.db, f.repository);
    approvals.observeServerRequest({ id: "approval-command", method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-command", turnId: "turn-command", itemId: "command-item",
        command: f.command, cwd: tmpdir(), startedAtMs: Date.now() } },
    { conversationId: f.conversation.id, missionId: f.context.mission.id, stepId: f.context.step.id,
      attemptId: f.context.attempt.id, operationId: f.operation.id });
    expect(f.settle()?.status).toBe("CANCELLED");
    expect(f.repository.listCheckpoints(f.context.mission.id).filter(x => x.eventType === "TOOL_DISPATCHED")).toHaveLength(0);
  } finally { f.db.close(); }
});

for (const defect of ["wrong-thread", "wrong-turn", "missing-lineage", "missing-id", "missing-command"] as const) {
  test(`native command decoder rejects ${defect} before emitting an event`, async () => {
    const f = fixture();
    try {
      const decoder = new ProcessAppServerCodexRunner({ codexHome: tmpdir(), repository: f.repository, postToolRecovery: f.recovery });
      const decode = (decoder as unknown as { processMessage: (active: unknown, message: unknown,
        emit: (event: CodexJsonEvent) => void) => Promise<unknown> }).processMessage.bind(decoder);
      const item: Record<string, unknown> = { id: "command-item", type: "commandExecution", command: f.command,
        status: "failed", exitCode: 1, aggregatedOutput: f.output.output };
      const params: Record<string, unknown> = { threadId: "thread-command", turnId: "turn-command", item };
      if (defect === "wrong-thread") params.threadId = "other";
      if (defect === "wrong-turn") params.turnId = "other";
      if (defect === "missing-lineage") delete params.turnId;
      if (defect === "missing-id") delete item.id;
      if (defect === "missing-command") delete item.command;
      const events: CodexJsonEvent[] = [];
      await expect(decode({ threadId: "thread-command", turnId: "turn-command" },
        { method: "item/completed", params }, event => { events.push(event); })).rejects.toThrow();
      expect(events).toHaveLength(0);
      expect(f.repository.getOperation(f.operation.id)?.status).toBe("PREPARED");
    } finally { f.db.close(); }
  });
}

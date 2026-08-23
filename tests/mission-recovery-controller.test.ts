import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRecoveryController, type RecoveryGitState } from "../src/workbench/autonomous/recovery-controller";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import type { OperationSafetyClass } from "../src/workbench/mission/types";
import { ConversationManager } from "../src/workbench/manager";
import { WorkbenchLogger } from "../src/workbench/logging";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";

function harness() {
  const database = new WorkbenchDatabase(":memory:");
  const conversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "mission-recovery-controller-test" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "recovery",
    goal: "Create and verify a project", threadId: "thread-mission-recovery" });
  const gitState: RecoveryGitState = { cwd: conversation.cwd, repository: true,
    head: "0123456789abcdef", branch: "feature/test", statusShort: " M calculator.py", captureError: null };
  const controller = new MissionRecoveryController(recovery, () => gitState);
  return { database, conversation, repository, recovery, context, controller, gitState };
}

function completeOperation(value: ReturnType<typeof harness>, ordinal: number, input: {
  toolName: string;
  operationInput: unknown;
  output: unknown;
  safetyClass?: OperationSafetyClass;
}) {
  const mission = value.repository.getMission(value.context.mission.id)!;
  const step = value.repository.listSteps(mission.id).find(candidate => candidate.id === mission.currentStepId)!;
  const attempt = value.repository.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)!;
  let operation = value.repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    operationKey: `recovery-operation-${ordinal}`, toolName: input.toolName,
    safetyClass: input.safetyClass ?? "READ_ONLY", operationInput: input.operationInput }, mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
  return value.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken,
    { output: input.output });
}

describe("Mission Recovery Controller", () => {
  test("ordinary Tool failure is durably classified while the raw Tool Result stays unchanged", () => {
    const value = harness();
    try {
      const raw = "Get-Thing : command not found\r\nCategoryInfo: ObjectNotFound\r\n";
      const operation = completeOperation(value, 1, { toolName: "shell_command",
        operationInput: { command: "Get-Thing" }, output: { output: raw, exitCode: 1 } });
      const entry = value.controller.recordToolResult(value.context.mission.id, operation);
      expect(entry).toMatchObject({ failure_type: "TOOL_FAILURE", attempt_count: 1,
        strategy_selected: "RETURN_RAW_TOOL_RESULT_TO_CODEX", result: "PASSTHROUGH",
        operation_id: operation.id, output_hash: operation.outputHash,
        semantic_decision_owner: "CODEX" });
      expect(value.repository.getOperation(operation.id)?.output).toEqual({ output: raw, exitCode: 1 });
      expect(value.controller.ledger.list(value.context.mission.id)).toEqual([entry!]);
      expect(value.controller.recordToolResult(value.context.mission.id, operation)).toEqual(entry);
      expect(value.controller.ledger.list(value.context.mission.id)).toHaveLength(1);
    } finally { value.database.close(); }
  });

  test("same patch-format failure selects retry, reread, then non-patch rewrite without code semantics", () => {
    const value = harness();
    try {
      const entries = [1, 2, 3].map(ordinal => {
        const operation = completeOperation(value, ordinal, { toolName: "apply_patch",
          operationInput: { input: `*** Update File: calculator.py\n@@ malformed ${ordinal}` },
          output: { output: "apply_patch verification failed: invalid hunk at line 7", exitCode: 1 },
          safetyClass: "VERIFIABLE_SIDE_EFFECT" });
        return value.controller.recordToolResult(value.context.mission.id, operation)!;
      });
      expect(entries.map(entry => entry.attempt_count)).toEqual([1, 2, 3]);
      expect(entries.map(entry => entry.strategy_selected)).toEqual([
        "RETRY_ORIGINAL_PATCH", "REREAD_FILE_THEN_REPLAN", "NON_PATCH_REWRITE",
      ]);
      expect(entries.map(entry => entry.result)).toEqual([
        "RETRY_ALLOWED", "REREAD_REQUIRED", "REWRITE_REQUIRED",
      ]);
      expect(entries.every(entry => entry.failure_type === "PATCH_FAILURE"
        && entry.semantic_decision_owner === "CODEX")).toBe(true);
    } finally { value.database.close(); }
  });

  test("successful Tool Result does not create a recovery event", () => {
    const value = harness();
    try {
      const operation = completeOperation(value, 1, { toolName: "shell_command",
        operationInput: { command: "Get-Date" }, output: { output: "2026-08-23", exitCode: 0 } });
      expect(value.controller.recordToolResult(value.context.mission.id, operation)).toBeNull();
      expect(value.controller.ledger.list(value.context.mission.id)).toHaveLength(0);
    } finally { value.database.close(); }
  });

  test("context overflow creates a bounded capsule and resumes the same Codex thread", () => {
    const value = harness();
    try {
      completeOperation(value, 1, { toolName: "shell_command",
        operationInput: { command: "Get-Content calculator.py" },
        output: { output: "def add(a, b): return a + b", exitCode: 0 } });
      const failed = completeOperation(value, 2, { toolName: "shell_command",
        operationInput: { command: "python -m pytest" },
        output: { output: "AssertionError: expected 4, got 3", exitCode: 1 } });
      const decision = value.controller.prepareContextOverflowRecovery(value.context.mission.id,
        value.conversation.cwd, "context window exhausted");
      expect(decision.action).toBe("RESUME");
      if (decision.action !== "RESUME") throw new Error("context recovery did not resume");
      expect(decision.context.attempt.codexThreadId).toBe("thread-mission-recovery");
      expect(decision.context.attempt.component).toBe("autonomous-context-recovery");
      expect(decision.capsule).toMatchObject({
        kind: "MISSION_RECOVERY_CAPSULE",
        missionGoal: "Create and verify a project",
        failedOperation: { operationId: failed.id, outputHash: failed.outputHash },
        gitState: value.gitState,
      });
      expect(decision.capsule.lastOperation?.operationId).toBe(failed.id);
      expect(decision.prompt).toContain("<mission_recovery_capsule>");
      expect(decision.prompt).toContain("same native Codex thread");
      expect(decision.prompt).toContain("does not choose a technical plan");
      expect(decision.ledger).toMatchObject({ failure_type: "CONTEXT_OVERFLOW", attempt_count: 1,
        strategy_selected: "RECOVERY_CAPSULE_SAME_THREAD_RESUME", result: "RECOVERY_CAPSULE_PREPARED",
        same_thread_required: true, semantic_decision_owner: "CODEX" });
      expect(value.repository.getMission(value.context.mission.id)?.status).toBe("RUNNING");
    } finally { value.database.close(); }
  });

  test("context recovery is bounded and converges to WAITING_USER without an unsafe dispatch", () => {
    const value = harness();
    try {
      const first = value.controller.prepareContextOverflowRecovery(value.context.mission.id,
        value.conversation.cwd, "context window exhausted");
      expect(first.action).toBe("RESUME");
      const second = value.controller.prepareContextOverflowRecovery(value.context.mission.id,
        value.conversation.cwd, "context window exhausted again");
      expect(second.action).toBe("RESUME");
      const third = value.controller.prepareContextOverflowRecovery(value.context.mission.id,
        value.conversation.cwd, "context window exhausted a third time");
      expect(third).toMatchObject({ action: "WAITING_USER", reasonCode: "CONTEXT_RECOVERY_EXHAUSTED",
        ledger: { attempt_count: 3, strategy_selected: "WAITING_USER", result: "WAITING_USER" } });
      expect(value.repository.getMission(value.context.mission.id)?.status).toBe("WAITING_USER");
      expect(value.controller.ledger.list(value.context.mission.id)).toHaveLength(3);
      expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(0);
    } finally { value.database.close(); }
  });

  test("unknown non-idempotent work remains behind the WAITING_USER safety boundary", () => {
    const value = harness();
    try {
      const mission = value.repository.getMission(value.context.mission.id)!;
      const step = value.repository.listSteps(mission.id).find(candidate => candidate.id === mission.currentStepId)!;
      const attempt = value.repository.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)!;
      const operation = value.repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
        operationKey: "non-idempotent-prepared", toolName: "shell_command",
        safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { command: "external-write" } }, mission.fencingToken);
      const decision = value.controller.prepareContextOverflowRecovery(mission.id, value.conversation.cwd,
        "context window exhausted");
      expect(decision).toMatchObject({ action: "WAITING_USER", reasonCode: "CONTEXT_RECOVERY_UNSAFE" });
      expect(value.repository.getOperation(operation.id)?.status).toBe("PREPARED");
      expect(value.repository.getMission(mission.id)?.status).toBe("WAITING_USER");
    } finally { value.database.close(); }
  });

  test("Workbench uses the Recovery Controller even when Autonomous Engineer Mode is disabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-mission-recovery-standard-"));
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "mission-recovery-standard" });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09d001";
    const prompts: string[] = [];
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options: RunTurnOptions, emit: (event: CodexJsonEvent) => void | Promise<void>) {
        prompts.push(options.prompt);
        await emit({ type: "thread.started", thread_id: threadId });
        if (prompts.length === 1) {
          await emit({ type: "error", message: "context window exhausted" });
          return { exitCode: 1, threadId, stderr: "context window exhausted", cancelled: false };
        }
        if (prompts.length === 2) {
          expect(options.threadId).toBe(threadId);
          expect(options.prompt).toContain("<mission_recovery_capsule>");
          await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
            text: "Recovery validation completed." } });
          await emit({ type: "turn.completed" });
          return { exitCode: 0, threadId, stderr: "", cancelled: false };
        }
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>standard_context_recovered</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("standard context recovery timed out")), 4_000);
      const unsubscribe = manager.subscribe(conversation.id, message => {
        if (message.metadata.code !== "mission_verification_passed") return;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      });
    });
    try {
      await manager.submitTurn(conversation.id, "Complete recovery validation");
      await completed;
      for (let index = 0; index < 100 && manager.activeTurnCount() > 0; index += 1) await Bun.sleep(5);
      const mission = repository.latestMissionForConversation(conversation.id)!;
      expect(manager.autonomousEngineerModeEnabled()).toBe(false);
      expect(mission.status).toBe("COMPLETED");
      expect(prompts).toHaveLength(3);
      expect(repository.listRecoveryEvents(mission.id).some(event => {
        const plan = event.plan as Record<string, unknown>;
        return event.eventType === "MISSION_RECOVERY_POLICY_APPLIED"
          && plan.failure_type === "CONTEXT_OVERFLOW"
          && plan.strategy_selected === "RECOVERY_CAPSULE_SAME_THREAD_RESUME";
      })).toBe(true);
    } finally {
      database.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

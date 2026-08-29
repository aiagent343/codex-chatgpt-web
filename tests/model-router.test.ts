import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MODEL_CAPACITY_RETRY_DELAYS_MS, MODEL_FALLBACK_MAX_ATTEMPTS, MODEL_FALLBACK_POLICY,
  classifyAdaptiveTask, nextCapacityFallbackModel, nextCorrectnessEscalation,
  routeAdaptiveMission } from "../src/workbench/model-router";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner, RunTurnOptions } from "../src/workbench/types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function closeDatabase(database: WorkbenchDatabase): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try { database.close(); return; } catch (error) {
      if (attempt === 9) throw error;
      await Bun.sleep(50);
    }
  }
}

function capacityEvent() {
  return { type: "error", message: "stream disconnected before completion", provider: "browser_chatgpt",
    error: { code: "external_model_capacity", codex_error_info: "server_overloaded",
      message: "Selected model is at capacity. Please try a different model." } };
}

const immediateCapacityRetry = (_delayMs: number, callback: () => void): (() => void) => {
  queueMicrotask(callback);
  return () => {};
};

describe("Model Router capacity recovery", () => {
  test("adaptive routing is conservative, deterministic, and escalates only upward", () => {
    const simple = routeAdaptiveMission({ requestedModel: "chatgpt-web/medium",
      prompt: "只读检查 fixture 并返回精确答案 marker ZLP_ROUTE_OK；最多读取一个文件。" });
    expect(simple).toMatchObject({ selectedModel: "chatgpt-web/light", reasoningEffort: "low",
      verifierModel: "chatgpt-web/high", routingReason: "bounded_read_only_task_with_deterministic_oracle",
      taskFeatures: { taskClass: "SIMPLE_DETERMINISTIC_READ", readOnly: true, deterministicOracle: true } });
    const ordinary = routeAdaptiveMission({ requestedModel: "chatgpt-web/medium",
      prompt: "检查三个只读日志并汇总差异。" });
    expect(ordinary.selectedModel).toBe("chatgpt-web/medium");
    const complex = routeAdaptiveMission({ requestedModel: "chatgpt-web/medium",
      prompt: "修改多文件代码，运行测试并处理恢复检查点。" });
    expect(complex.selectedModel).toBe("chatgpt-web/high");
    const englishRepair = routeAdaptiveMission({ requestedModel: "chatgpt-web/medium",
      prompt: "Repair the production code in ledger.py and report.py. Inspect the repository, do not modify tests, and run the known-answer fixture." });
    expect(englishRepair).toMatchObject({ selectedModel: "chatgpt-web/high",
      taskFeatures: { taskClass: "COMPLEX_OR_HIGH_RISK", codeChange: true, readOnly: false } });
    const historyForced = routeAdaptiveMission({ requestedModel: "chatgpt-web/medium",
      prompt: "只读检查 fixture 并返回精确答案 marker ZLP_ROUTE_OK。",
      history: { comparableMissions: 1, comparableFailures: 0, falseSuccesses: 1 } });
    expect(historyForced).toMatchObject({ selectedModel: "chatgpt-web/high",
      routingReason: "comparable_false_success_forces_high" });
    expect(classifyAdaptiveTask("部署到生产账户").highImpact).toBe(true);
    expect(nextCorrectnessEscalation("chatgpt-web/light")).toBe("chatgpt-web/medium");
    expect(nextCorrectnessEscalation("chatgpt-web/medium")).toBe("chatgpt-web/high");
    expect(nextCorrectnessEscalation("chatgpt-web/high")).toBeNull();
  });

  test("skips same-backend effort variants and selects the real GPT-5.5 fallback", () => {
    expect(MODEL_FALLBACK_POLICY).toEqual([
      "chatgpt-web/pro", "chatgpt-web/extra-high", "chatgpt-web/high",
      "chatgpt-web/medium", "chatgpt-web/light", "chatgpt-web/gpt-5.5",
    ]);
    expect(MODEL_FALLBACK_MAX_ATTEMPTS).toBe(3);
    expect(MODEL_CAPACITY_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000]);
    expect(nextCapacityFallbackModel("chatgpt-web/pro")).toBe("chatgpt-web/gpt-5.5");
    expect(nextCapacityFallbackModel("chatgpt-web/high")).toBe("chatgpt-web/gpt-5.5");
    expect(nextCapacityFallbackModel("chatgpt-web/medium")).toBe("chatgpt-web/gpt-5.5");
    expect(nextCapacityFallbackModel("chatgpt-web/light")).toBe("chatgpt-web/gpt-5.5");
    expect(nextCapacityFallbackModel("chatgpt-web/gpt-5.5")).toBeNull();
    expect(nextCapacityFallbackModel("gpt-5.5")).toBeNull();
  });

  test("real backend fallback preserves one user task and the same Codex thread through completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-model-router-success-"));
    roots.push(root);
    const sentinel = join(root, "user-file.txt");
    writeFileSync(sentinel, "unchanged", "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "model-router-success" });
    const threadId = "01a03b7d-8df0-7000-8000-000000000101";
    const calls: RunTurnOptions[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      calls.push(options);
      await emit({ type: "thread.started", thread_id: threadId });
      if (calls.length === 1) {
        const mission = repository.latestMissionForConversation(conversation.id)!;
        const step = repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
        const attempt = repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
        let operation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
          operationKey: "read-clock-once", toolName: "shell_command", safetyClass: "READ_ONLY",
          operationInput: { command: "Get-Date" } }, mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
        repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken,
          { output: { exitCode: 0, stdout: "2026-08-24" } });
        await emit({ type: "item.started", item: { id: "read-clock", type: "command_execution",
          command: "Get-Date", status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "read-clock", type: "command_execution",
          command: "Get-Date", aggregated_output: "2026-08-24", exit_code: 0, status: "completed" } });
        await emit(capacityEvent());
        return { exitCode: 1, threadId, stderr: "external_model_capacity", cancelled: false };
      }
      if (calls.length === 2) {
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
          text: "The preserved read-only task completed after the GPT-5.5 fallback." } });
      } else {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, postTool, undefined, undefined, undefined, immediateCapacityRetry);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    const task = "Inspect this task without changing user files";
    await manager.submitTurn(conversation.id, task);
    await waitFor(() => repository.latestMissionForConversation(conversation.id)?.status === "COMPLETED", "completion");
    await waitFor(() => manager.activeTurnCount() === 0, "turn cleanup");

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const events = repository.listRecoveryEvents(mission.id);
    const messages = database.listMessages(conversation.id);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.model).toBe("chatgpt-web/high");
    expect(calls[1]).toMatchObject({ model: "chatgpt-web/gpt-5.5", effort: "medium", threadId });
    expect(calls[1]?.prompt).toContain("model_fallback_checkpoint");
    expect(calls[2]).toMatchObject({ model: "chatgpt-web/high", effort: "high", threadId });
    expect(messages.filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(mission.goal).toBe(task);
    expect(database.getConversation(conversation.id)).toMatchObject({ model: "chatgpt-web/gpt-5.5", effort: "medium" });
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_COOLDOWN_CHECKPOINT_SAVED")).toHaveLength(0);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_COOLDOWN_STARTED")).toHaveLength(0);
    expect(events.filter(event => event.eventType === "MODEL_FALLBACK_STARTED")).toHaveLength(1);
    expect(events.some(event => event.eventType === "RECOVERY_PLAN_CREATED")).toBe(false);
    expect(repository.listAttempts(mission.id).filter(attempt => attempt.codexThreadId)
      .every(attempt => attempt.codexThreadId === threadId)).toBe(true);
    const routing = repository.latestAdaptiveRouting(mission.id);
    expect(routing).toMatchObject({ requestedModel: "chatgpt-web/high", selectedModel: "chatgpt-web/high",
      verifierModel: "chatgpt-web/high", escalationCount: 0 });
    const verifierRoute = repository.listCheckpoints(mission.id).find(checkpoint =>
      (checkpoint.state as { missionEvent?: string }).missionEvent === "MISSION_MODEL_VERIFIER_ROUTED");
    expect(verifierRoute?.state).toMatchObject({ verifierModel: "chatgpt-web/high",
      executionModel: "chatgpt-web/gpt-5.5", originallySelectedModel: "chatgpt-web/high",
      independentVerifierTurn: true, differentModelRoute: true });
    const routeOutcome = repository.listCheckpoints(mission.id).find(checkpoint =>
      (checkpoint.state as { missionEvent?: string }).missionEvent === "MISSION_MODEL_ROUTE_OUTCOME");
    expect(routeOutcome?.state).toMatchObject({ finalCorrect: true, falseSuccessCount: 0,
      verifierModel: "chatgpt-web/high", published: true });
    const operations = repository.listOperations(mission.id);
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ toolName: "shell_command", status: "COMPLETED" });
    expect(fallbackCompletedIds(events)).toEqual([operations[0]!.id]);
    expect(readFileSync(sentinel, "utf8")).toBe("unchanged");
    const status = messages.find(message => message.metadata.code === "model_capacity_fallback");
    expect(status?.content).toContain("正在切换备用模型");
    expect(status?.content).toContain("ChatGPT Web — GPT-5.5");
    expect(status?.metadata).toMatchObject({ currentModel: "chatgpt-web/high",
      nextModel: "chatgpt-web/gpt-5.5", fallbackAttempt: 1, maxFallbackAttempts: 3,
      checkpointSaved: true, sameCodexThread: true, duplicateToolExecutionAllowed: false });
    await closeDatabase(database);
  });

  test("a rejected light candidate is not published and escalates once on the same Mission and thread", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-model-correctness-escalation-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "model-correctness-escalation" });
    const threadId = "01a03b7d-8df0-7000-8000-000000000199";
    const calls: RunTurnOptions[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      calls.push(options);
      await emit({ type: "thread.started", thread_id: threadId });
      if (calls.length === 1) {
        await emit({ type: "item.completed", item: { id: "wrong-candidate", type: "agent_message",
          text: "WRONG_MARKER" } });
      } else if (calls.length === 2) {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "rejected", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>FAIL_RECOVERABLE</RESULT>`
            + "<REASON_CODE>candidate_mismatch</REASON_CODE><GAPS>Expected ZLP_ROUTE_CORRECT</GAPS>"
            + `</ZLP_VERIFY nonce="${nonce}">` } });
      } else if (calls.length === 3) {
        await emit({ type: "item.completed", item: { id: "corrected-candidate", type: "agent_message",
          text: "ZLP_ROUTE_CORRECT" } });
      } else {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "accepted", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT>`
            + `<REASON_CODE>evidence_matches</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, postTool);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/medium" });
    await manager.submitTurn(conversation.id,
      "只读检查 known-answer fixture，并返回精确答案 marker ZLP_ROUTE_CORRECT。最多一个只读工具。");
    await waitFor(() => repository.latestMissionForConversation(conversation.id)?.status === "COMPLETED", "completion");
    await waitFor(() => manager.activeTurnCount() === 0, "turn cleanup");

    expect(calls.map(call => call.model)).toEqual([
      "chatgpt-web/light", "chatgpt-web/high", "chatgpt-web/medium", "chatgpt-web/high",
    ]);
    expect(calls.every(call => call.threadId === undefined || call.threadId === threadId)).toBe(true);
    const messages = database.listMessages(conversation.id);
    expect(messages.filter(message => message.eventType === "ASSISTANT").map(message => message.content))
      .toEqual(["ZLP_ROUTE_CORRECT"]);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(repository.latestAdaptiveRouting(mission.id)).toMatchObject({ selectedModel: "chatgpt-web/medium",
      verifierModel: "chatgpt-web/high", escalationCount: 1 });
    expect(repository.listCheckpoints(mission.id).filter(checkpoint =>
      (checkpoint.state as { missionEvent?: string }).missionEvent === "MISSION_MODEL_ESCALATED")).toHaveLength(1);
    const finalOutcome = repository.listCheckpoints(mission.id).findLast(checkpoint =>
      (checkpoint.state as { missionEvent?: string }).missionEvent === "MISSION_MODEL_ROUTE_OUTCOME");
    expect(finalOutcome?.state).toMatchObject({ finalCorrect: true, falseSuccessCount: 0, published: true });
    const verification = repository.latestVerificationResult(mission.id)!;
    expect(verification.requirements.filter(requirement => requirement.verificationMode === "MODEL_ASSISTED")
      .every(requirement => requirement.status === "PASS" && requirement.evidenceRefs.length > 0)).toBe(true);
    expect(database.getConversation(conversation.id)).toMatchObject({ model: "chatgpt-web/medium", effort: "medium" });
    await closeDatabase(database);
  });

  test("three same-model cooldowns are bounded and exhaustion produces the final diagnostic", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-model-router-exhausted-"));
    roots.push(root);
    const sentinel = join(root, "user-file.txt");
    writeFileSync(sentinel, "unchanged", "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "model-router-exhausted" });
    const threadId = "01a03b7d-8df0-7000-8000-000000000102";
    const models: string[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      models.push(options.model);
      await emit({ type: "thread.started", thread_id: threadId });
      await emit(capacityEvent());
      return { exitCode: 1, threadId, stderr: "external_model_capacity", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, postTool, undefined, undefined, undefined, immediateCapacityRetry);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/gpt-5.5" });
    await manager.submitTurn(conversation.id, "Preserve this task while model routes are unavailable");
    await waitFor(() => repository.latestMissionForConversation(conversation.id)?.status === "WAITING_USER", "WAITING_USER");
    await waitFor(() => manager.activeTurnCount() === 0, "turn cleanup");

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const events = repository.listRecoveryEvents(mission.id);
    const messages = database.listMessages(conversation.id);
    expect(models).toEqual(["chatgpt-web/gpt-5.5", "chatgpt-web/gpt-5.5",
      "chatgpt-web/gpt-5.5", "chatgpt-web/gpt-5.5"]);
    expect(events.filter(event => event.eventType === "MODEL_FALLBACK_STARTED")).toHaveLength(0);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_COOLDOWN_STARTED")).toHaveLength(3);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_COOLDOWN_CHECKPOINT_SAVED")).toHaveLength(3);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_WAITING_USER")).toHaveLength(1);
    expect(events.some(event => event.eventType === "RECOVERY_PLAN_CREATED")).toBe(false);
    expect(messages.filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(messages.findLast(message => message.metadata.code === "model_capacity_waiting_user")?.content)
      .toContain("任务失败");
    expect(repository.listOperations(mission.id)).toHaveLength(0);
    expect(readFileSync(sentinel, "utf8")).toBe("unchanged");
    await closeDatabase(database);
  });
});

function fallbackCompletedIds(events: ReturnType<MissionRepository["listRecoveryEvents"]>): string[] {
  const event = events.find(value => value.eventType === "MODEL_FALLBACK_CHECKPOINT_SAVED");
  const plan = event?.plan as { completedOperationIds?: unknown } | undefined;
  return Array.isArray(plan?.completedOperationIds)
    ? plan.completedOperationIds.filter((value): value is string => typeof value === "string") : [];
}

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MODEL_CAPACITY_RETRY_DELAYS_MS, MODEL_FALLBACK_MAX_ATTEMPTS, MODEL_FALLBACK_POLICY,
  nextCapacityFallbackModel } from "../src/workbench/model-router";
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
    expect(calls[2]).toMatchObject({ model: "chatgpt-web/gpt-5.5", threadId });
    expect(messages.filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(mission.goal).toBe(task);
    expect(database.getConversation(conversation.id)).toMatchObject({ model: "chatgpt-web/gpt-5.5", effort: "medium" });
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_COOLDOWN_CHECKPOINT_SAVED")).toHaveLength(0);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_COOLDOWN_STARTED")).toHaveLength(0);
    expect(events.filter(event => event.eventType === "MODEL_FALLBACK_STARTED")).toHaveLength(1);
    expect(events.some(event => event.eventType === "RECOVERY_PLAN_CREATED")).toBe(false);
    expect(repository.listAttempts(mission.id).filter(attempt => attempt.codexThreadId)
      .every(attempt => attempt.codexThreadId === threadId)).toBe(true);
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

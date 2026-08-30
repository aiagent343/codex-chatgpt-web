import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { AutonomousModeController } from "../src/workbench/autonomous/controller";
import {
  classifyMissionError,
  failureDetectorAgent,
  MissionFailureDiagnosticController,
  normalizeModelProviderFailure,
  recoveryPolicyForErrorType,
} from "../src/workbench/mission/failure-diagnostics";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import type { CodexRunner } from "../src/workbench/types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zlp-failure-diagnostics-"));
  roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "failure-diagnostic-test" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "diagnose",
    goal: "diagnose without changing files", threadId: "01a03b7d-8df0-7000-8000-000000000001" });
  const controller = new MissionFailureDiagnosticController(recovery, () => "2026-08-24T04:01:25.113Z");
  return { root, database, conversation, repository, recovery, context, controller };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function closeDatabaseAfterWindowsLock(database: WorkbenchDatabase): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      database.close();
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 9) await Bun.sleep(50);
    }
  }
  throw lastError;
}

describe("Mission failure diagnostics", () => {
  test("classifier covers every documented error family deterministically", () => {
    expect(classifyMissionError(new Error("Selected model is at capacity. Please try a different model.")))
      .toBe("MODEL_CAPACITY_ERROR");
    expect(classifyMissionError({ code: "external_model_capacity", message: "provider request failed" }))
      .toBe("MODEL_CAPACITY_ERROR");
    expect(classifyMissionError({ message: "provider request failed", error: "external_model_capacity" }))
      .toBe("MODEL_CAPACITY_ERROR");
    expect(classifyMissionError(new Error("ChatGPT login expired; sign in to ChatGPT"))).toBe("MODEL_AUTH_ERROR");
    expect(classifyMissionError({
      code: "chatgpt_browser_not_ready",
      message: "Browser ChatGPT is not ready.",
    })).toBe("MODEL_AUTH_ERROR");
    expect(classifyMissionError(new Error("stream disconnected: ERR_CONNECTION_CLOSED"))).toBe("NETWORK_ERROR");
    expect(classifyMissionError(new Error(
      "stream disconnected before completion: [native_tool_relay_pre_dispatch_validator_rejected] PowerShell pre-dispatch validation timed out repeatedly",
    ))).toBe("TOOL_EXECUTION_ERROR");
    expect(classifyMissionError(new Error("page.goto timed out after 10000ms"))).toBe("TIMEOUT_ERROR");
    expect(classifyMissionError(new Error("command exited with code 1"))).toBe("TOOL_EXECUTION_ERROR");
    expect(classifyMissionError(new Error("UnauthorizedAccessException: Access is denied"))).toBe("FILE_PERMISSION_ERROR");
    expect(classifyMissionError(new Error("Mission checkpoint validation failed"))).toBe("CHECKPOINT_FAILURE");
    expect(classifyMissionError(new Error("unclassified failure"))).toBe("UNKNOWN_ERROR");
  });

  test("normalizer preserves the real nested Provider capacity identity", () => {
    const normalized = normalizeModelProviderFailure({
      type: "error",
      message: "stream disconnected before completion",
      provider: "browser_chatgpt",
      error: {
        code: "external_model_capacity",
        codex_error_info: "server_overloaded",
        message: "Selected model is at capacity. Please try a different model.",
      },
    }, { model: "chatgpt-web/high" });
    expect(normalized).toMatchObject({
      provider: "browser_chatgpt",
      model: "chatgpt-web/high",
      code: "external_model_capacity",
      message: "Selected model is at capacity. Please try a different model.",
    });
    expect(classifyMissionError(normalized)).toBe("MODEL_CAPACITY_ERROR");
  });

  test("Failure Detector Agent is a deterministic interface with bounded policies", () => {
    const report = {
      timestamp: "2026-08-24T04:01:25.113Z", task_id: "task", mission_id: "mission",
      provider: "browser_chatgpt", component: "model", error_type: "MODEL_CAPACITY_ERROR" as const,
      error_message: "Selected model is at capacity", model: "chatgpt-web/high", retry_count: 0,
      last_state: "RUNNING",
    };
    expect(failureDetectorAgent(report)).toEqual({
      root_cause: "The selected model reported that its current serving capacity is exhausted.",
      recommended_action: "Select an available lower-capacity model or retry the same model later.",
      can_auto_fix: false,
      need_user_action: true,
    });
    expect(recoveryPolicyForErrorType("MODEL_CAPACITY_ERROR")).toMatchObject({ action: "WAITING_USER", maxRetries: 0 });
    expect(recoveryPolicyForErrorType("NETWORK_ERROR")).toMatchObject({ action: "RETRY_NETWORK", maxRetries: 3 });
    expect(recoveryPolicyForErrorType("TIMEOUT_ERROR")).toMatchObject({ action: "REBUILD_TASK_CONTEXT" });
    expect(recoveryPolicyForErrorType("CHECKPOINT_FAILURE")).toMatchObject({ action: "RESTORE_LATEST_CHECKPOINT" });
  });

  test("capacity failure writes ERROR_REPORT and checkpoint then stops without recovery or file mutation", () => {
    const value = fixture();
    const sentinel = join(value.root, "user-file.txt");
    writeFileSync(sentinel, "unchanged", "utf8");
    const before = readFileSync(sentinel, "utf8");
    const result = value.controller.handleModelCapacity({
      taskId: "task-capacity-1",
      missionId: value.context.mission.id,
      error: new Error("Selected model is at capacity. Please try a different model."),
      errorMessage: "Selected model is at capacity. Please try a different model.",
      model: "chatgpt-web/high",
      lastState: "RUNNING",
    });

    expect(result.ERROR_REPORT).toEqual({
      timestamp: "2026-08-24T04:01:25.113Z",
      task_id: "task-capacity-1",
      mission_id: value.context.mission.id,
      provider: "browser_chatgpt",
      component: "model",
      error_type: "MODEL_CAPACITY_ERROR",
      error_message: "Selected model is at capacity. Please try a different model.",
      model: "chatgpt-web/high",
      retry_count: 0,
      last_state: "RUNNING",
    });
    expect(result.checkpointSaved).toBe(true);
    expect(result.alternateModels).toEqual(["chatgpt-web/gpt-5.5"]);
    expect(result.userMessage).toContain("任务失败\n\n原因：\n当前模型容量不足");
    expect(result.userMessage).toContain("模型：\nGPT-5.6 Sol High");
    expect(result.userMessage).toContain("影响：\n未修改任何文件。");
    expect(result.userMessage).toContain("建议：\n可切换到 chatgpt-web/gpt-5.5");
    expect(result.userMessage).not.toContain("Recovering Mission after a component failure");
    expect(value.repository.getMission(value.context.mission.id)?.status).toBe("WAITING_USER");
    expect(value.repository.listSteps(value.context.mission.id).at(-1)?.status).toBe("WAITING_USER");
    expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(0);
    expect(readFileSync(sentinel, "utf8")).toBe(before);
    expect(value.repository.getMission(value.context.mission.id)?.recoveryCount).toBe(0);
    const events = value.repository.listRecoveryEvents(value.context.mission.id);
    expect(events.map(event => event.eventType)).toEqual([
      "ERROR_REPORT_GENERATED", "MISSION_FAILURE_CHECKPOINT_SAVED", "MODEL_CAPACITY_WAITING_USER",
    ]);
    expect(events.some(event => event.eventType === "RECOVERY_PLAN_CREATED")).toBe(false);
    const checkpoints = value.repository.listCheckpoints(value.context.mission.id);
    expect(checkpoints.some(checkpoint => (checkpoint.state as Record<string, unknown>)?.missionEvent
      === "MISSION_FAILURE_CHECKPOINT_SAVED")).toBe(true);
    value.database.close();
  });

  test("Workbench capacity failure emits one actionable status and never enters component recovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-capacity-manager-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "capacity-manager-test" });
    const journal = new MissionJournalFlusher(database, join(root, "mission-recovery.jsonl"));
    const processRecovery = new MissionRecoveryCoordinator(repository, journal, {
      instanceId: "capacity-manager-test", sleep: async () => {},
    });
    let turns = 0;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(_options, emit) {
        turns += 1;
        await emit({ type: "thread.started", thread_id: "01a03b7d-8df0-7000-8000-000000000002" });
        await emit({ type: "error", message: "stream disconnected before completion", provider: "browser_chatgpt",
          error: { code: "external_model_capacity", codex_error_info: "server_overloaded",
            message: "Selected model is at capacity. Please try a different model." } });
        return { exitCode: 1, threadId: "01a03b7d-8df0-7000-8000-000000000002",
          stderr: "external_model_capacity: provider request failed", cancelled: false };
      },
    };
    const autonomous = new AutonomousModeController(postTool, true);
    const immediateCapacityRetry = (_delayMs: number, callback: () => void): (() => void) => {
      queueMicrotask(callback);
      return () => {};
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, postTool, processRecovery, autonomous, undefined, immediateCapacityRetry);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/light" });

    await manager.submitTurn(conversation.id, "Run a capacity diagnostic without changing files");
    await waitFor(() => repository.latestMissionForConversation(conversation.id)?.status === "WAITING_USER", "WAITING_USER");
    await waitFor(() => manager.activeTurnCount() === 0, "active turn cleanup");

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const events = repository.listRecoveryEvents(mission.id);
    const messages = database.listMessages(conversation.id);
    const status = messages.findLast(message => message.metadata.code === "model_capacity_waiting_user");
    expect(turns).toBe(5);
    expect(events.filter(event => event.eventType === "ERROR_REPORT_GENERATED")).toHaveLength(5);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_COOLDOWN_STARTED")).toHaveLength(3);
    expect(events.filter(event => event.eventType === "MODEL_FALLBACK_STARTED")).toHaveLength(1);
    expect(events.some(event => event.eventType === "RECOVERY_PLAN_CREATED"
      || event.eventType === "COMPONENT_RESTART_STARTED")).toBe(false);
    expect(mission.recoveryCount).toBe(0);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_WAITING_USER")).toHaveLength(1);
    expect(status?.content).toContain("原因：\n当前模型容量不足");
    expect(status?.content).toContain("模型：\nGPT-5.5");
    expect(status?.content).toContain("影响：\n未修改任何文件。");
    expect(status?.content).toContain("建议：");
    expect(status?.content).not.toContain("Recovering Mission after a component failure");
    expect(status?.metadata).toMatchObject({ retryLimit: 0, automaticRetryScheduled: false,
      checkpointSaved: true, duplicateToolExecutionAllowed: false,
      ERROR_REPORT: { provider: "browser_chatgpt", error_type: "MODEL_CAPACITY_ERROR", retry_count: 4,
        model: "chatgpt-web/gpt-5.5" } });
    expect(database.listMessages(conversation.id).some(message =>
      message.metadata.code === "model_capacity_fallback"
      && message.content.includes("ChatGPT Web — GPT-5.5"))).toBe(true);
    expect(database.getConversation(conversation.id)?.status).toBe("idle");
    expect(repository.listOperations(mission.id)).toHaveLength(0);
    await closeDatabaseAfterWindowsLock(database);
  });

  test("a persisted legacy capacity recovery entry becomes a bounded cooldown instead of component recovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-capacity-legacy-plan-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "capacity-legacy-test" });
    let turns = 0;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn() {
        turns += 1;
        throw new Error("legacy capacity recovery must not start Codex");
      },
    };
    let scheduledDelay = 0;
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, postTool, undefined, undefined, undefined, (delayMs) => {
        scheduledDelay = delayMs;
        return () => {};
      });
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/gpt-5.5" });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "legacy capacity",
      goal: "preserve user files", threadId: "01a03b7d-8df0-7000-8000-000000000003" });
    postTool.markActiveAttemptFailure(context.mission.id, "EXTERNAL_MODEL_CAPACITY",
      "external_model_capacity: Selected model is at capacity. Please try a different model.");
    let mission = repository.getMission(context.mission.id)!;
    repository.transitionStep(context.step.id, "RECOVERING", mission.fencingToken);
    mission = repository.transitionMission(mission.id, "RECOVERING", mission.fencingToken);
    repository.recordRecoveryEvent(mission.id, mission.fencingToken, "RECOVERY_PLAN_CREATED", {
      failureDomain: "EXTERNAL_MODEL_CAPACITY", recommendedAction: "RESUME_SAFE",
      summary: "Selected model is at capacity. Please try a different model.",
    }, { stepId: context.step.id, attemptId: context.attempt.id });

    expect(manager.resumePhase4Mission(mission.id, "EXTERNAL_MODEL_CAPACITY")).toBe(true);
    expect(turns).toBe(0);
    expect(repository.getMission(mission.id)?.status).toBe("RUNNING");
    expect(scheduledDelay).toBe(60_000);
    expect(repository.getMission(mission.id)?.recoveryCount).toBeLessThanOrEqual(1);
    const events = repository.listRecoveryEvents(mission.id);
    expect(events.filter(event => event.eventType === "ERROR_REPORT_GENERATED")).toHaveLength(1);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_COOLDOWN_STARTED")).toHaveLength(1);
    expect(events.filter(event => event.eventType === "MODEL_CAPACITY_WAITING_USER")).toHaveLength(0);
    expect(events.filter(event => event.eventType === "RECOVERY_PLAN_CREATED")).toHaveLength(1);
    expect(database.listMessages(conversation.id).some(message =>
      message.content.includes("Recovering Mission after a component failure"))).toBe(false);
    expect(manager.stopTurn(conversation.id)).toBe(true);
    expect(repository.getMission(mission.id)?.status).toBe("WAITING_USER");
    await closeDatabaseAfterWindowsLock(database);
  });
});

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import {
  isTransientModelGenerationFailure,
  ModelGenerationRecoveryController,
} from "../src/workbench/model-generation-recovery";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";
import { AutonomousModeController } from "../src/workbench/autonomous/controller";
import { MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT } from
  "../src/workbench/autonomous/mission-checkpoint-resume";

const THREAD_ID = "01a02df0-fa81-7471-b88d-7a366758fac5";
const TRANSIENT = "stream disconnected before completion: ChatGPT browser session recovery remained unsuccessful "
  + "after 3 completed BrowserTurns (failureKind=model_response_failure, "
  + "lastCode=chatgpt_transient_generation_error)";

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 500; index += 1) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function fixture(runTurn: CodexRunner["runTurn"], autonomousEnabled = false) {
  const root = mkdtempSync(join(tmpdir(), "cww-model-generation-recovery-"));
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "model-generation-recovery-test" });
  let modelSessionResets = 0;
  const modelRecovery = new ModelGenerationRecoveryController(recovery, async input => {
    expect(input).toMatchObject({ attempt: 3 });
    modelSessionResets += 1;
  });
  const runner: CodexRunner = { cliVersion: "0.146.1", runTurn };
  const autonomous = autonomousEnabled ? new AutonomousModeController(recovery, true) : undefined;
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
    undefined, recovery, undefined, autonomous, modelRecovery);
  const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
  return { root, database, repository, recovery, modelRecovery, manager, conversation,
    modelSessionResets: () => modelSessionResets };
}

describe("Model Generation Recovery", () => {
  test("generation and Browser transport failures remain distinct", () => {
    expect(isTransientModelGenerationFailure({ code: "chatgpt_transient_generation_error", message: "Something went wrong" })).toBe(true);
    expect(isTransientModelGenerationFailure({ code: "chatgpt_transient_generation_exhausted", message: TRANSIENT })).toBe(true);
    expect(isTransientModelGenerationFailure({ code: "chatgpt_browser_session_recovery_exhausted",
      metadata: { failureKind: "model_response_failure" }, message: "session exhausted" })).toBe(true);
    expect(isTransientModelGenerationFailure({ code: "chatgpt_browser_transport_error",
      message: "stream disconnected: failureKind=browser_transport_failure" })).toBe(false);
    expect(isTransientModelGenerationFailure(new Error("stream disconnected before completion"))).toBe(false);
  });

  test("same-turn Provider retry escalates to same-thread turn and one model-session reset without replaying a completed Tool", async () => {
    const prompts: RunTurnOptions[] = [];
    let physicalToolExecutions = 0;
    let repositoryRef: MissionRepository | null = null;
    const value = fixture(async (options, emit) => {
      prompts.push(options);
      await emit({ type: "thread.started", thread_id: THREAD_ID });
      if (prompts.length === 1) {
        physicalToolExecutions += 1;
        const mission = repositoryRef!.latestMissionForConversation(options.conversationId)!;
        const step = repositoryRef!.listSteps(mission.id).find(candidate => candidate.id === mission.currentStepId)!;
        const attempt = repositoryRef!.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)!;
        repositoryRef!.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
          operationKey: "durable-tool", toolName: "shell_command", safetyClass: "READ_ONLY",
          operationInput: { command: "Get-Date" } }, mission.fencingToken);
        const item = { id: "durable-tool", type: "command_execution", command: "Get-Date",
          aggregated_output: "2026-08-23T12:00:00+08:00", exit_code: 0, status: "completed" };
        await emit({ type: "item.started", item });
        await emit({ type: "item.completed", item });
        await emit({ type: "error", message: TRANSIENT });
        return { exitCode: 1, threadId: THREAD_ID, stderr: TRANSIENT, cancelled: false, executionClosed: true };
      }
      if (prompts.length === 2) {
        expect(options.threadId).toBe(THREAD_ID);
        expect(options.prompt).toContain("preceding model generation ended in an explicit transient generation failure");
        await emit({ type: "error", message: TRANSIENT });
        return { exitCode: 1, threadId: THREAD_ID, stderr: TRANSIENT, cancelled: false, executionClosed: true };
      }
      if (prompts.length === 3) {
        expect(options.threadId).toBe(THREAD_ID);
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
          text: "The task completed after transient model recovery." } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId: THREAD_ID, stderr: "", cancelled: false, executionClosed: true };
      }
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
      if (!nonce) throw new Error("verifier nonce missing");
      await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
        text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>model_generation_recovered</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      await emit({ type: "turn.completed" });
      // The scripted runner has no child process or pending output readers.
      // Keep the production verifier's explicit closure proof; missing-proof
      // refusal is covered by workbench-verifier-unclosed.test.ts.
      return { exitCode: 0, threadId: THREAD_ID, stderr: "", cancelled: false, executionClosed: true };
    });
    repositoryRef = value.repository;
    try {
      await value.manager.submitTurn(value.conversation.id, "Inspect the project and report its state");
      await waitFor(() => value.repository.latestMissionForConversation(value.conversation.id)?.status === "COMPLETED", "Mission completion");
      const mission = value.repository.latestMissionForConversation(value.conversation.id)!;
      const entries = value.modelRecovery.list(mission.id);
      expect(entries.map(entry => [entry.attempt_count, entry.strategy_selected, entry.result])).toEqual([
        [1, "SAME_TURN_RETRY", "EXHAUSTED_IN_PROVIDER"],
        [2, "NEW_MODEL_TURN_SAME_CODEX_THREAD", "RESUME_SCHEDULED"],
        [3, "REINITIALIZE_MODEL_SESSION", "MODEL_SESSION_REINITIALIZED"],
      ]);
      expect(entries.every(entry => entry.codex_thread_id === THREAD_ID
        && entry.completed_tool_reexecution_allowed === false)).toBe(true);
      expect(value.modelSessionResets()).toBe(1);
      expect(physicalToolExecutions).toBe(1);
      const operations = value.repository.listOperations(mission.id);
      expect(operations).toHaveLength(1);
      expect(operations[0]).toMatchObject({ status: "COMPLETED", output: {
        output: "2026-08-23T12:00:00+08:00", exitCode: 0 } });
      expect(entries[0]?.last_successful_tool_operation_id).toBe(operations[0]?.id);
      expect(entries[0]?.last_successful_tool_output_hash).toBe(operations[0]?.outputHash);
      expect(value.repository.listCheckpoints(mission.id)
        .filter(checkpoint => checkpoint.eventType === "TOOL_DISPATCHED")).toHaveLength(1);
      expect(value.repository.listAttempts(mission.id).every(attempt => !attempt.codexThreadId
        || attempt.codexThreadId === THREAD_ID)).toBe(true);
      expect(value.database.listMessages(value.conversation.id)
        .filter(message => message.eventType === "USER")).toHaveLength(1);
    } finally {
      value.database.close();
      rmSync(value.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test("generation failures beyond reset converge to WAITING_USER instead of component recovery or terminal failure", async () => {
    const prompts: RunTurnOptions[] = [];
    const value = fixture(async (options, emit) => {
      prompts.push(options);
      await emit({ type: "thread.started", thread_id: THREAD_ID });
      await emit({ type: "error", message: TRANSIENT });
      return { exitCode: 1, threadId: THREAD_ID, stderr: TRANSIENT, cancelled: false, executionClosed: true };
    });
    try {
      await value.manager.submitTurn(value.conversation.id, "Run a bounded model recovery test");
      await waitFor(() => value.repository.latestMissionForConversation(value.conversation.id)?.status === "WAITING_USER", "WAITING_USER");
      await waitFor(() => value.manager.activeTurnCount() === 0, "active turn cleanup");
      const mission = value.repository.latestMissionForConversation(value.conversation.id)!;
      expect(prompts).toHaveLength(3);
      expect(prompts.slice(1).every(prompt => prompt.threadId === THREAD_ID)).toBe(true);
      expect(value.modelSessionResets()).toBe(1);
      expect(value.modelRecovery.list(mission.id).map(entry => entry.strategy_selected)).toEqual([
        "SAME_TURN_RETRY", "NEW_MODEL_TURN_SAME_CODEX_THREAD", "REINITIALIZE_MODEL_SESSION", "WAITING_USER",
      ]);
      expect(value.repository.listOperations(mission.id)).toHaveLength(0);
      expect(value.repository.listRecoveryEvents(mission.id)
        .some(event => event.eventType === "RECOVERY_PLAN_CREATED")).toBe(false);
      expect(value.database.listMessages(value.conversation.id).at(-1)).toMatchObject({
        eventType: "SYSTEM_STATUS",
        metadata: { code: "model_generation_recovery_waiting_user",
          reasonCode: "MODEL_GENERATION_RECOVERY_EXHAUSTED", duplicateToolExecutionAllowed: false },
      });
    } finally {
      value.database.close();
      rmSync(value.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test("a Codex-authored phase checkpoint makes generation recovery compact and resume the same thread", async () => {
    const turns: RunTurnOptions[] = [];
    let repositoryRef: MissionRepository | null = null;
    const value = fixture(async (options, emit) => {
      turns.push(options);
      await emit({ type: "thread.started", thread_id: THREAD_ID });
      const mission = repositoryRef!.latestMissionForConversation(options.conversationId)!;
      const step = repositoryRef!.listSteps(mission.id).find(candidate => candidate.id === mission.currentStepId)!;
      const attempt = repositoryRef!.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)!;
      if (turns.length === 1) {
        let tool = repositoryRef!.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
          operationKey: "checkpoint-scan-tool", toolName: "shell_command", safetyClass: "READ_ONLY",
          operationInput: { command: "Get-ChildItem" } }, mission.fencingToken);
        tool = repositoryRef!.transitionOperation(tool.id, "DISPATCHING", mission.fencingToken);
        tool = repositoryRef!.transitionOperation(tool.id, "DISPATCHED", mission.fencingToken);
        repositoryRef!.transitionOperation(tool.id, "COMPLETED", mission.fencingToken,
          { output: { stdout: "project scan complete", exitCode: 0 } });
        let plan = repositoryRef!.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
          operationKey: "checkpoint-native-plan", toolName: "update_plan", safetyClass: "READ_ONLY",
          operationInput: { explanation: "ZLP_MISSION_CHECKPOINT_V1 " + JSON.stringify({
            phase: "PROJECT_SCAN_COMPLETE", completed_actions: ["Scanned project files"],
            next_action: "Analyze source files", important_files: ["F:\\project\\main.py"],
          }), plan: [{ step: "Scan project", status: "completed" },
            { step: "Analyze files", status: "in_progress" }] } }, mission.fencingToken);
        plan = repositoryRef!.transitionOperation(plan.id, "DISPATCHING", mission.fencingToken);
        plan = repositoryRef!.transitionOperation(plan.id, "DISPATCHED", mission.fencingToken);
        repositoryRef!.transitionOperation(plan.id, "COMPLETED", mission.fencingToken, { output: { accepted: true } });
        await emit({ type: "error", message: TRANSIENT });
        return { exitCode: 1, threadId: THREAD_ID, stderr: TRANSIENT, cancelled: false, executionClosed: true };
      }
      if (turns.length === 2) {
        expect(options.threadId).toBe(THREAD_ID);
        expect(options.modelAutoCompactTokenLimit).toBe(MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT);
        expect(options.prompt).toContain("<mission_checkpoint_resume>");
        expect(options.prompt).toContain("PROJECT_SCAN_COMPLETE");
        expect(options.prompt).toContain("project scan complete");
        await emit({ type: "error", message: TRANSIENT });
        return { exitCode: 1, threadId: THREAD_ID, stderr: TRANSIENT, cancelled: false, executionClosed: true };
      }
      if (turns.length === 3) {
        expect(options.threadId).toBe(THREAD_ID);
        expect(options.modelAutoCompactTokenLimit).toBe(MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT);
        expect(options.prompt).toContain("<mission_checkpoint_resume>");
        expect(options.prompt).toContain("PROJECT_SCAN_COMPLETE");
        expect(options.prompt).toContain("project scan complete");
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
          text: "Completed from the durable Mission checkpoint." } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId: THREAD_ID, stderr: "", cancelled: false, executionClosed: true };
      }
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
      if (!nonce) throw new Error("verifier nonce missing");
      await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
        text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>checkpoint_recovered</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: THREAD_ID, stderr: "", cancelled: false, executionClosed: true };
    }, true);
    repositoryRef = value.repository;
    try {
      await value.manager.submitTurn(value.conversation.id, "Analyze and repair a long project");
      await waitFor(() => value.repository.latestMissionForConversation(value.conversation.id)?.status === "COMPLETED",
        "checkpoint Mission completion");
      const mission = value.repository.latestMissionForConversation(value.conversation.id)!;
      expect(turns).toHaveLength(4);
      expect(value.modelSessionResets()).toBe(1);
      expect(value.repository.listOperations(mission.id).filter(operation => operation.toolName === "shell_command"))
        .toHaveLength(1);
      expect(value.repository.listAttempts(mission.id).every(attempt => !attempt.codexThreadId
        || attempt.codexThreadId === THREAD_ID)).toBe(true);
      expect(value.repository.listCheckpoints(mission.id).some(checkpoint => {
        const state = checkpoint.state as Record<string, unknown>;
        return state?.missionEvent === "MISSION_STAGE_CHECKPOINT_RECORDED"
          && state.currentPhase === "PROJECT_SCAN_COMPLETE";
      })).toBe(true);
    } finally {
      value.database.close();
      rmSync(value.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

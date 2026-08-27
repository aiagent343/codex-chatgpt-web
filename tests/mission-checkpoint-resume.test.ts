import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionCheckpointResumeController, MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT,
  MISSION_CHECKPOINT_PHASES, parseMissionCheckpointDeclaration } from
  "../src/workbench/autonomous/mission-checkpoint-resume";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import type { MissionContext } from "../src/workbench/mission/post-tool-recovery";
import { AutonomousModeController } from "../src/workbench/autonomous/controller";

const temporaryDirectories: string[] = [];
const THREAD_ID = "01a02df0-fa81-7471-b88d-7a366758fac5";

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function closeDatabase(database: WorkbenchDatabase): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      database.close();
      return;
    } catch {
      await Bun.sleep(25);
    }
  }
  // Bun can retain an in-memory prepared statement until the full parallel test batch finishes.
  // There is no file or WAL to unlock; process teardown owns the final in-memory handle cleanup.
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cww-mission-checkpoint-"));
  temporaryDirectories.push(root);
  // The repository semantics are what this unit exercises. Using an in-memory database avoids
  // Windows WAL-close contention with the full suite's many independent persistence fixtures.
  const database = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "mission-checkpoint-test" });
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "Long task",
    goal: "Inspect, repair, and verify a long-running project", cwd: root, threadId: THREAD_ID });
  return { root, database, repository, recovery, context,
    controller: new MissionCheckpointResumeController(recovery) };
}

function completeOperation(repository: MissionRepository, context: MissionContext, input: {
  key: string; toolName: string; operationInput: unknown; output: unknown;
}) {
  const mission = repository.getMission(context.mission.id)!;
  let operation = repository.prepareOperation({ missionId: mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: input.key, toolName: input.toolName,
    safetyClass: "READ_ONLY", operationInput: input.operationInput }, mission.fencingToken);
  operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
  return repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output: input.output });
}

function declaration(phase: string, ordinal: number): string {
  return `ZLP_MISSION_CHECKPOINT_V1 ${JSON.stringify({ phase,
    completed_actions: [`completed action ${ordinal}`], next_action: `next action ${ordinal}`,
    important_files: [`F:\\project\\file-${ordinal}.py`] })}`;
}

describe("Mission Checkpoint Resume", () => {
  test("accepts only a strict Codex-authored checkpoint declaration", () => {
    const valid = declaration("PROJECT_SCAN_COMPLETE", 1);
    expect(parseMissionCheckpointDeclaration(valid)).toEqual({
      phase: "PROJECT_SCAN_COMPLETE",
      completed_actions: ["completed action 1"],
      next_action: "next action 1",
      important_files: ["F:\\project\\file-1.py"],
    });
    expect(parseMissionCheckpointDeclaration(`prefix ${valid}`)).toBeNull();
    expect(parseMissionCheckpointDeclaration("ZLP_MISSION_CHECKPOINT_V1 {bad json}")).toBeNull();
    expect(parseMissionCheckpointDeclaration(declaration("RUNTIME_CHOSE_A_PHASE", 2))).toBeNull();
    expect(parseMissionCheckpointDeclaration("ZLP_MISSION_CHECKPOINT_V1 " + JSON.stringify({
      phase: "PROJECT_SCAN_COMPLETE", completed_actions: [], next_action: "next", important_files: [],
    }))).toBeNull();
  });

  test("persists every declared milestone with goal, actions, files, next action, and last Tool Result", async () => {
    const value = fixture();
    try {
      const tool = completeOperation(value.repository, value.context, { key: "scan-project", toolName: "shell_command",
        operationInput: { command: "Get-ChildItem -Recurse" }, output: { stdout: "scan evidence", exitCode: 0 } });
      for (const [ordinal, phase] of MISSION_CHECKPOINT_PHASES.entries()) {
        completeOperation(value.repository, value.context, { key: `plan-${ordinal}`, toolName: "update_plan",
          operationInput: { explanation: declaration(phase, ordinal + 1),
            plan: [{ step: `step ${ordinal + 1}`, status: "completed" }] }, output: { accepted: true } });
      }
      const captured = value.controller.captureCodexMilestones(value.context.mission.id);
      expect(captured.map(checkpoint => checkpoint.currentPhase)).toEqual([...MISSION_CHECKPOINT_PHASES]);
      expect(captured.every(checkpoint => checkpoint.missionGoal === value.context.mission.goal
        && checkpoint.codexThreadId === THREAD_ID
        && checkpoint.lastSuccessfulToolOperationId === tool.id
        && checkpoint.lastSuccessfulToolOutputHash === tool.outputHash)).toBe(true);
      expect(captured[0]).toMatchObject({ completedActions: ["completed action 1"], nextAction: "next action 1",
        importantFiles: ["F:\\project\\file-1.py"], lastSuccessfulToolOutput: {
          stdout: "scan evidence", exitCode: 0 }, source: "CODEX_NATIVE_UPDATE_PLAN" });
      expect(value.controller.captureCodexMilestones(value.context.mission.id)).toHaveLength(0);
      expect(value.repository.listOperations(value.context.mission.id)
        .filter(operation => operation.toolName === "shell_command")).toHaveLength(1);
    } finally {
      await closeDatabase(value.database);
    }
  });

  test("multiple model failures reuse the latest bounded checkpoint on the same thread without dispatching Tools", async () => {
    const value = fixture();
    try {
      completeOperation(value.repository, value.context, { key: "analyze-file", toolName: "shell_command",
        operationInput: { command: "Get-Content F:\\project\\source.py" },
        output: { stdout: "authoritative file evidence", exitCode: 0 } });
      completeOperation(value.repository, value.context, { key: "analysis-checkpoint", toolName: "update_plan",
        operationInput: { explanation: declaration("FILE_ANALYSIS_COMPLETE", 2),
          plan: [{ step: "analyze", status: "completed" }] }, output: { accepted: true } });
      const before = value.repository.listOperations(value.context.mission.id)
        .map(operation => [operation.id, operation.status, operation.operationKey]);
      const first = value.controller.prepareModelRecovery(value.context.mission.id, "generation retry 2")!;
      const second = value.controller.prepareModelRecovery(value.context.mission.id, "generation retry 3")!;
      expect(first.modelAutoCompactTokenLimit).toBe(MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT);
      expect(value.controller.autoCompactTokenLimit(value.context.mission.id))
        .toBe(MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT);
      expect(first.checkpoint.codexThreadId).toBe(THREAD_ID);
      expect(second.checkpoint.checkpointSha256).toBe(first.checkpoint.checkpointSha256);
      expect(first.prompt).toContain("FILE_ANALYSIS_COMPLETE");
      expect(first.prompt).toContain("authoritative file evidence");
      expect(first.prompt).toContain("Never physically redispatch a terminal operation identity");
      expect(first.prompt.length).toBeLessThan(50_000);
      expect(value.repository.listOperations(value.context.mission.id)
        .map(operation => [operation.id, operation.status, operation.operationKey])).toEqual(before);
    } finally {
      await closeDatabase(value.database);
    }
  });

  test("checkpoint capture and same-thread recovery remain active when full Autonomous Engineer Mode is disabled", async () => {
    const value = fixture();
    try {
      completeOperation(value.repository, value.context, { key: "scan", toolName: "shell_command",
        operationInput: { command: "Get-Location" }, output: { stdout: value.root, exitCode: 0 } });
      completeOperation(value.repository, value.context, { key: "checkpoint", toolName: "update_plan",
        operationInput: { explanation: declaration("PROJECT_SCAN_COMPLETE", 1),
          plan: [{ step: "scan", status: "completed" }] }, output: { accepted: true } });
      const controller = new AutonomousModeController(value.recovery, false);

      expect(controller.onCodexTurnCompleted(value.context.mission.id, "scan complete"))
        .toEqual({ action: "CANDIDATE_FINAL" });
      expect(controller.checkpointResume.latest(value.context.mission.id)).toMatchObject({
        currentPhase: "PROJECT_SCAN_COMPLETE", codexThreadId: THREAD_ID,
      });
      expect(controller.checkpointAutoCompactTokenLimit(value.context.mission.id))
        .toBe(MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT);
      expect(controller.prepareCheckpointModelRecovery(value.context.mission.id, "retry")?.prompt)
        .toContain("PROJECT_SCAN_COMPLETE");
      controller.recordVerificationCheckpoint(value.context.mission.id);
      expect(controller.checkpointResume.latest(value.context.mission.id)?.currentPhase)
        .toBe("VERIFICATION_COMPLETE");
    } finally {
      await closeDatabase(value.database);
    }
  });
});

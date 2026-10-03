import { describe, expect, test } from "bun:test";
import { WorkbenchDatabase } from "../src/workbench/database";
import { PostToolRecoveryCoordinator, type CodexAgentLoopTurnOutcome } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { CODEX_AGENT_LOOP_MAX_COMPLETED_OPERATIONS_PER_TURN, deriveAgentLoopOperationBudget }
  from "../src/workbench/mission/agent-loop-progress";

function harness() {
  const database = new WorkbenchDatabase(":memory:");
  const conversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository, { instanceId: "structural-liveness-test" });
  const context = coordinator.createTurnMission({ conversationId: conversation.id, title: "progress",
    goal: "Complete a long autonomous task", threadId: "thread-progress-aware" });
  return { database, repository, coordinator, context };
}

function completeOperation(value: ReturnType<typeof harness>, ordinal: number, output: string) {
  const mission = value.repository.getMission(value.context.mission.id)!;
  const step = value.repository.listSteps(mission.id).find(candidate => candidate.id === mission.currentStepId)!;
  const attempt = value.repository.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)!;
  let operation = value.repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    operationKey: `operation-${ordinal}`, toolName: "shell_command", safetyClass: "READ_ONLY",
    operationInput: { command: `Get-ChildItem -LiteralPath C:\\path-${ordinal}` } }, mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
  return value.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken,
    { output: { output, exitCode: output.includes("Exit code: 1") ? 1 : 0 } });
}

function continued(outcome: CodexAgentLoopTurnOutcome) {
  expect(outcome.action).toBe("CONTINUE");
  if (outcome.action !== "CONTINUE") throw new Error("expected continuation");
  return outcome;
}

function envelope(prompt: string): any {
  const encoded = /<codex_agent_loop_handoff>(.*)<\/codex_agent_loop_handoff>/s.exec(prompt)?.[1];
  if (!encoded) throw new Error("handoff envelope missing");
  return JSON.parse(encoded);
}

describe("structural Codex agent-loop liveness", () => {
  test("canonical operation changes alone do not reset milestone progress", () => {
    const value = harness();
    try {
      const first = completeOperation(value, 1, "Exit code: 1\r\nPathNotFound: C:\\missing");
      const afterFirst = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [first.id]));
      expect(afterFirst.progress).toMatchObject({ progressReset: true, noProgressHandoffStreak: 0,
        mode: "NORMAL_CONTINUATION_TURN" });
      expect(afterFirst.progress.progressEventsSincePreviousHandoff.map(event => event.kind))
        .toEqual(expect.arrayContaining(["NEW_MODEL_ITEM", "NEW_STEP"]));
      const second = completeOperation(value, 2, "Exit code: 1\r\nSame path missing under another command");
      expect(second.canonicalInputHash).not.toBe(first.canonicalInputHash);
      const afterSecond = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [second.id]));
      expect(afterSecond.progress).toMatchObject({ progressReset: false, noProgressHandoffStreak: 1,
        mode: "NORMAL_CONTINUATION_TURN" });
      expect(afterSecond.progress.progressEventsSincePreviousHandoff).toHaveLength(0);
      expect(value.repository.listRecoveryEvents(value.context.mission.id)).toHaveLength(0);
    } finally { value.database.close(); }
  });

  test("one Codex turn yields after a bounded number of distinct completed operations", () => {
    const value = harness();
    try {
      const completed = Array.from({ length: CODEX_AGENT_LOOP_MAX_COMPLETED_OPERATIONS_PER_TURN }, (_, index) =>
        completeOperation(value, index + 1, `Exit code: ${index % 2}\r\nresult-${index + 1}`));
      const checkpoints = value.repository.listCheckpoints(value.context.mission.id);
      const before = deriveAgentLoopOperationBudget(checkpoints.slice(0, -1), [completed.at(-2)!.id]);
      expect(before).toMatchObject({ shouldYield: false,
        completedOperationCount: CODEX_AGENT_LOOP_MAX_COMPLETED_OPERATIONS_PER_TURN - 1 });
      const boundary = deriveAgentLoopOperationBudget(checkpoints, [completed.at(-1)!.id]);
      expect(boundary).toMatchObject({ shouldYield: true,
        completedOperationCount: CODEX_AGENT_LOOP_MAX_COMPLETED_OPERATIONS_PER_TURN });
      expect(boundary.completedOperationIds).toEqual(completed.map(operation => operation.id));

      const outcome = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id,
        boundary.completedOperationIds, new Date(), "STRUCTURAL_LIVENESS_YIELD"));
      expect(envelope(outcome.prompt)).toMatchObject({ kind: "STRUCTURAL_OPERATION_BUDGET_YIELD" });
      expect(outcome.prompt).toContain("bounded structural liveness turn boundary");
      expect(outcome.prompt).not.toContain("result-8");

      const next = completeOperation(value, 9, "Exit code: 0\r\nnew-turn");
      expect(deriveAgentLoopOperationBudget(value.repository.listCheckpoints(value.context.mission.id), [next.id]))
        .toMatchObject({ shouldYield: false, completedOperationCount: 1 });
    } finally { value.database.close(); }
  });

  test("handoff is bounded structural metadata and never duplicates task or Tool Result semantics", () => {
    const value = harness();
    try {
      const raw = "UNIQUE_RAW_TECHNICAL_OUTPUT PathNotFound C:\\secret\\missing.json";
      const operation = completeOperation(value, 1, `Exit code: 1\r\n${raw}`);
      const outcome = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [operation.id]));
      const parsed = envelope(outcome.prompt);
      expect(parsed).toMatchObject({ schemaVersion: 3, kind: "STRUCTURAL_DUPLICATE_RECONCILIATION",
        missionId: value.context.mission.id, continuationMode: "NORMAL_CONTINUATION_TURN" });
      expect(outcome.prompt).not.toContain(raw);
      expect(outcome.prompt).not.toContain("Complete a long autonomous task");
      expect(outcome.prompt).not.toContain("PathNotFound");
      expect(outcome.prompt.toLowerCase()).toContain("native codex thread history");
      expect(outcome.prompt.length).toBeLessThan(4_000);
    } finally { value.database.close(); }
  });

  test("status and repeated handoffs do not refresh meaningful progress", () => {
    const value = harness();
    try {
      const operation = completeOperation(value, 1, "Exit code: 0\r\nok");
      const completedAt = value.repository.listCheckpoints(value.context.mission.id)
        .findLast(checkpoint => checkpoint.eventType === "TOOL_COMPLETED")!.createdAt;
      const base = new Date(completedAt).getTime();
      const outcomes = Array.from({ length: 5 }, (_, index) => continued(
        value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [operation.id],
          new Date(base + (index + 1) * 90_000))));
      expect(outcomes.map(item => item.progress.noProgressHandoffStreak)).toEqual([0, 1, 2, 3, 4]);
      expect(outcomes[3]!.progress.mode).toBe("STRUCTURAL_LIVENESS_CONTINUATION_TURN");
      expect(outcomes[3]!.progress.lastMeaningfulProgressAt).toBe(outcomes[0]!.progress.lastMeaningfulProgressAt);
    } finally { value.database.close(); }
  });

  test("structural no-progress terminates without component recovery or duplicate dispatch", () => {
    const value = harness();
    try {
      const operation = completeOperation(value, 1, "Exit code: 0\r\nok");
      const completedAt = value.repository.listCheckpoints(value.context.mission.id)
        .findLast(checkpoint => checkpoint.eventType === "TOOL_COMPLETED")!.createdAt;
      const base = new Date(completedAt).getTime();
      for (let index = 0; index < 8; index += 1) value.coordinator.prepareCodexAgentLoopTurn(
        value.context.mission.id, [operation.id], new Date(base + (index + 1) * 90_000));
      const terminal = value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [operation.id],
        new Date(base + 13 * 60_000));
      expect(terminal).toMatchObject({ action: "NO_PROGRESS_TERMINAL",
        progress: { terminalNoProgress: true, noProgressHandoffStreak: 8 } });
      expect(value.repository.listRecoveryEvents(value.context.mission.id)).toHaveLength(0);
      expect(value.repository.listCheckpoints(value.context.mission.id)
        .filter(checkpoint => checkpoint.operationId === operation.id && checkpoint.eventType === "TOOL_DISPATCHED"))
        .toHaveLength(1);
      expect(value.repository.listAttempts(value.context.mission.id).at(-1)?.codexThreadId).toBe("thread-progress-aware");
    } finally { value.database.close(); }
  });
});

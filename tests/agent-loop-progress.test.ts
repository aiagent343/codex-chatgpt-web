import { describe, expect, test } from "bun:test";
import { WorkbenchDatabase } from "../src/workbench/database";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { deriveAgentLoopProgress } from "../src/workbench/mission/agent-loop-progress";
import type { CodexAgentLoopTurnOutcome } from "../src/workbench/mission/post-tool-recovery";

function harness() {
  const database = new WorkbenchDatabase(":memory:");
  const conversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository, { instanceId: "progress-aware-test" });
  const context = coordinator.createTurnMission({ conversationId: conversation.id, title: "progress",
    goal: "Complete a long autonomous task", threadId: "thread-progress-aware" });
  return { database, repository, coordinator, context };
}

function completeDistinctOperation(value: ReturnType<typeof harness>, ordinal: number, exitCode = 0) {
  const mission = value.repository.getMission(value.context.mission.id)!;
  const step = value.repository.listSteps(mission.id).find(candidate => candidate.id === mission.currentStepId)!;
  const attempt = value.repository.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)!;
  let operation = value.repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    operationKey: `progress-operation-${ordinal}`, toolName: "shell_command", safetyClass: "READ_ONLY",
    operationInput: { command: `Get-ChildItem -LiteralPath C:\\safe\\path-${ordinal}` } }, mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, {
    output: { output: exitCode
      ? `Cannot find path 'C:\\safe\\path-${ordinal}' because it does not exist.\r\nPathNotFound\r\nExit code: ${exitCode}`
      : `Exit code: 0\r\nevidence-${ordinal}`, exitCode },
  });
  return operation;
}

function completePathFailure(value: ReturnType<typeof harness>, ordinal: number, command: string, path: string) {
  const mission = value.repository.getMission(value.context.mission.id)!;
  const step = value.repository.listSteps(mission.id).find(candidate => candidate.id === mission.currentStepId)!;
  const attempt = value.repository.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)!;
  let operation = value.repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    operationKey: `semantic-path-failure-${ordinal}`, toolName: "shell_command", safetyClass: "READ_ONLY",
    operationInput: { command } }, mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
  return value.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, {
    output: { output: `Get-Content : Cannot find path '${path}' because it does not exist.\r\n`
      + `CategoryInfo : ObjectNotFound: (${path}:String) [], ItemNotFoundException\r\n`
      + "FullyQualifiedErrorId : PathNotFound\r\nExit code: 1", exitCode: 1 },
  });
}

function envelope(prompt: string): any {
  const encoded = /<codex_agent_loop_handoff>(.*)<\/codex_agent_loop_handoff>/s.exec(prompt)?.[1];
  if (!encoded) throw new Error("handoff envelope missing");
  return JSON.parse(encoded);
}

function continued(outcome: CodexAgentLoopTurnOutcome) {
  expect(outcome.action).toBe("CONTINUE");
  if (outcome.action !== "CONTINUE") throw new Error("expected Codex continuation");
  return outcome;
}

describe("progress-aware Codex agent-loop handoff", () => {
  test("11:09 and 11:11 style successful operations reset a long no-progress handoff streak", () => {
    const value = harness();
    try {
      const originalFailure = completeDistinctOperation(value, 0, 1);
      const observed: number[] = [];
      for (let index = 0; index < 7; index += 1) {
        const outcome = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [originalFailure.id]));
        observed.push(outcome.progress.noProgressHandoffStreak);
      }
      expect(observed).toEqual([0, 1, 2, 3, 4, 5, 6]);

      const successAt1109 = completeDistinctOperation(value, 1);
      const after1109 = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [successAt1109.id]));
      expect(after1109.progress).toMatchObject({ noProgressHandoffStreak: 0, progressReset: true,
        mode: "NORMAL_CONTINUATION_TURN" });
      expect(after1109.progress.progressEventsSincePreviousHandoff.map(event => event.kind))
        .toEqual(expect.arrayContaining(["NEW_TOOL_EVIDENCE"]));

      const successAt1111 = completeDistinctOperation(value, 2);
      const after1111 = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [successAt1111.id]));
      expect(after1111.progress).toMatchObject({ noProgressHandoffStreak: 0, progressReset: true });

      const laterOrdinaryFailure = completeDistinctOperation(value, 3, 1);
      const afterFailure = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [laterOrdinaryFailure.id]));
      expect(afterFailure.progress.noProgressHandoffStreak).toBe(0);
      expect(afterFailure.prompt).toContain("PathNotFound");
      expect(afterFailure.prompt).not.toContain("handoff budget was exhausted");
      expect(value.repository.getMission(value.context.mission.id)?.status).toBe("RUNNING");

      const parsed = envelope(afterFailure.prompt);
      expect(parsed).toMatchObject({ schemaVersion: 2, originalGoal: "Complete a long autonomous task",
        continuationMode: "NORMAL_CONTINUATION_TURN",
        progress: { noProgressHandoffStreak: 0, progressReset: true, totalToolOperations: 4 } });
      expect(parsed.lastToolResults).toHaveLength(1);
    } finally {
      value.database.close();
    }
  });

  test("canonical command changes do not reset progress when the same rejected path hypothesis is reused", () => {
    const value = harness();
    try {
      const priorSuccess = completeDistinctOperation(value, 0);
      continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [priorSuccess.id]));
      const missing = "C:\\safe\\missing\\remote_config.json";
      const first = completePathFailure(value, 1, `Get-Content -LiteralPath '${missing}'`, missing);
      const afterFirst = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [first.id]));
      expect(afterFirst.progress).toMatchObject({ semanticNoProgressDetected: false, progressReset: true,
        noProgressHandoffStreak: 0, mode: "NORMAL_CONTINUATION_TURN" });
      expect(afterFirst.progress.rejectedHypotheses).toEqual([expect.objectContaining({
        kind: "PATH_NOT_FOUND", subject: missing.toLowerCase(), occurrences: 1,
      })]);

      const second = completePathFailure(value, 2, `Get-ChildItem -LiteralPath '${missing}' -Force`, missing);
      expect(second.canonicalInputHash).not.toBe(first.canonicalInputHash);
      const afterSecond = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [second.id]));
      expect(afterSecond.progress).toMatchObject({ semanticNoProgressDetected: true, progressReset: false,
        noProgressHandoffStreak: 1, mode: "AUTONOMOUS_CONTINUATION_TURN",
        reusedRejectedHypothesis: { subject: missing.toLowerCase(), occurrences: 2,
          firstOperationId: first.id, latestOperationId: second.id } });
      expect(afterSecond.progress.progressEventsSincePreviousHandoff).toHaveLength(0);
      const parsed = envelope(afterSecond.prompt);
      expect(parsed).toMatchObject({ continuationMode: "AUTONOMOUS_CONTINUATION_TURN",
        unsatisfiedGoal: "Complete a long autonomous task",
        progress: { semanticNoProgressDetected: true,
          rejectedHypotheses: [expect.objectContaining({ subject: missing.toLowerCase(), occurrences: 2 })] } });
      expect(parsed.successfulPriorEvidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ operationId: priorSuccess.id, outcome: "TOOL_SUCCESS" }),
      ]));
      expect(parsed.recentFailureEvidence).toHaveLength(2);
      expect(afterSecond.prompt).toContain("canonical operation identity by itself is not Mission progress");
      expect(afterSecond.prompt).toContain("autonomous semantic replan Turn now");
      expect(value.repository.listRecoveryEvents(value.context.mission.id)).toHaveLength(0);
      expect(value.repository.listCheckpoints(value.context.mission.id)
        .filter(checkpoint => checkpoint.eventType === "TOOL_DISPATCHED")).toHaveLength(3);

      const newStrategySuccess = completeDistinctOperation(value, 3);
      const afterSuccess = continued(value.coordinator.prepareCodexAgentLoopTurn(
        value.context.mission.id, [newStrategySuccess.id]));
      expect(afterSuccess.progress).toMatchObject({ semanticNoProgressDetected: false,
        progressReset: true, noProgressHandoffStreak: 0, mode: "NORMAL_CONTINUATION_TURN" });
    } finally {
      value.database.close();
    }
  });

  test("more than eight cumulative handoffs with real progress never fails the Mission", () => {
    const value = harness();
    try {
      const failures = new Set([4, 14, 24]);
      for (let index = 0; index < 30; index += 1) {
        const operation = completeDistinctOperation(value, index, failures.has(index) ? 1 : 0);
        if (index % 3 === 2) {
          const outcome = continued(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [operation.id]));
          expect(outcome.progress.noProgressHandoffStreak).toBe(0);
          expect(outcome.progress.progressReset).toBe(true);
        }
      }
      expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(30);
      expect(value.repository.listAttempts(value.context.mission.id)
        .filter(attempt => attempt.component === "codex-agent-loop-handoff")).toHaveLength(10);
      expect(value.repository.getMission(value.context.mission.id)?.status).toBe("RUNNING");
      expect(value.repository.listCheckpoints(value.context.mission.id)
        .some(checkpoint => (checkpoint.state as any)?.missionEvent === "CODEX_AGENT_LOOP_HANDOFF_EXHAUSTED"))
        .toBe(false);
      for (const operation of value.repository.listOperations(value.context.mission.id)) {
        expect(value.repository.listCheckpoints(value.context.mission.id)
          .filter(checkpoint => checkpoint.operationId === operation.id && checkpoint.eventType === "TOOL_DISPATCHED"))
          .toHaveLength(1);
      }
    } finally {
      value.database.close();
    }
  });

  test("genuine no-progress handoffs expose usable evidence, then stop at a bounded terminal edge", () => {
    const value = harness();
    try {
      const operation = completeDistinctOperation(value, 0, 1);
      const checkpoints = value.repository.listCheckpoints(value.context.mission.id);
      const attempts = value.repository.listAttempts(value.context.mission.id);
      const lastProgressAt = checkpoints.findLast(checkpoint => checkpoint.eventType === "TOOL_COMPLETED")!.createdAt;
      const base = new Date(lastProgressAt).getTime();
      const observed: CodexAgentLoopTurnOutcome[] = [];
      for (let index = 0; index < 8; index += 1) {
        observed.push(value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [operation.id],
          new Date(base + (index + 1) * 90_000)));
      }
      expect(observed.map(outcome => outcome.progress.noProgressHandoffStreak)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      const forced = continued(observed[3]!);
      expect(forced.progress.mode).toBe("FORCE_REPLAN_TURN");
      const forcedEnvelope = envelope(forced.prompt);
      expect(forcedEnvelope.progress.recentOperationEvidence[0]).toMatchObject({
        operationId: operation.id,
        canonicalInputHash: operation.canonicalInputHash,
        outcome: "TASK_LEVEL_TOOL_FAILURE",
        exitCode: 1,
      });
      expect(JSON.stringify(forcedEnvelope.progress.recentOperationEvidence[0].output)).toContain("PathNotFound");
      expect(forced.prompt).toContain("Do not repeat any reconciled tool identity");
      expect(continued(observed[5]!).progress.mode).toBe("AUTONOMOUS_CONTINUATION_TURN");

      const terminal = value.coordinator.prepareCodexAgentLoopTurn(value.context.mission.id, [operation.id],
        new Date(base + 13 * 60_000));
      expect(terminal).toMatchObject({ action: "NO_PROGRESS_TERMINAL",
        progress: { noProgressHandoffStreak: 8, terminalNoProgress: true } });
      expect(value.repository.getMission(value.context.mission.id)?.status).toBe("FAILED_TERMINAL");
      expect(value.repository.listAttempts(value.context.mission.id).at(-1)).toMatchObject({
        status: "FAILED_TERMINAL", failureClass: "MODEL_STALL", failureCode: "mission_agent_loop_no_progress",
      });
      expect(value.repository.listCheckpoints(value.context.mission.id)
        .filter(checkpoint => (checkpoint.state as any)?.missionEvent === "CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL"))
        .toHaveLength(1);
      expect(value.repository.listRecoveryEvents(value.context.mission.id)).toHaveLength(0);
      expect(value.repository.listCheckpoints(value.context.mission.id)
        .filter(checkpoint => checkpoint.operationId === operation.id && checkpoint.eventType === "TOOL_DISPATCHED"))
        .toHaveLength(1);
      expect(value.repository.listAttempts(value.context.mission.id).at(-1)?.codexThreadId)
        .toBe("thread-progress-aware");
    } finally {
      value.database.close();
    }
  });
});

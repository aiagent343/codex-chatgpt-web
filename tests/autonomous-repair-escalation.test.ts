import { describe, expect, test } from "bun:test";
import { WorkbenchDatabase } from "../src/workbench/database";
import { encodeCodexAgentLoopHandoff } from "../src/workbench/mission/agent-loop-handoff";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { AutonomousTurnPump } from "../src/workbench/autonomous/turn-pump";
import { AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY, AutonomousRepairEscalationLayer,
  currentAutonomousRepairToolPolicy }
  from "../src/workbench/autonomous/repair-escalation";
import { RepairEvidenceAnalyzer, classifyRepairDiagnostic, classifyRepairFailure, repairOperationStrategy,
  repairOperationTargetKeys, isSuccessfulRepairVerification, isVerificationOperation,
  sameRepairDiagnostic } from "../src/workbench/autonomous/repair-evidence-analyzer";
import type { OperationSafetyClass } from "../src/workbench/mission/types";
import type { CodexParsedRequest } from "../src/types";

function harness() {
  const database = new WorkbenchDatabase(":memory:");
  const conversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "repair-escalation-test" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "repair",
    goal: "Create and verify a calculator project", threadId: "thread-repair-escalation" });
  return { database, repository, recovery, pump: new AutonomousTurnPump(recovery), context };
}

function completeOperation(value: ReturnType<typeof harness>, ordinal: number, input: {
  toolName: string;
  output: unknown;
  safetyClass?: OperationSafetyClass;
  operationInput?: unknown;
}) {
  const mission = value.repository.getMission(value.context.mission.id)!;
  const step = value.repository.listSteps(mission.id).find(candidate => candidate.id === mission.currentStepId)!;
  const attempt = value.repository.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)!;
  let operation = value.repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    operationKey: `repair-operation-${ordinal}`, toolName: input.toolName,
    safetyClass: input.safetyClass ?? "VERIFIABLE_SIDE_EFFECT",
    operationInput: input.operationInput ?? { ordinal, payload: `operation-${ordinal}` } }, mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
  return value.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output: input.output });
}

function decide(value: ReturnType<typeof harness>, operationId: string, ordinal: number) {
  return value.pump.decideAfterCompletedTurn(value.context.mission.id,
    encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
      missionId: value.context.mission.id, operationIds: [operationId], traceId: `repair-${ordinal}` }));
}

function parsedForRepair(): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: { messages: [], tools: [{ type: "function", name: "apply_patch", description: "Patch files",
      parameters: { type: "object", properties: {}, additionalProperties: true } }] },
    _rawBody: { client_metadata: { "x-codex-turn-metadata": JSON.stringify({
      thread_id: "thread-repair-escalation", turn_id: "turn-repair-escalation-next",
    }) }, input: [] },
  } as unknown as CodexParsedRequest;
}

const MALFORMED_PATCH = {
  type: "custom_tool_call_output",
  output: "apply_patch verification failed: invalid hunk at line 7, '' is not a valid hunk header",
};

describe("Autonomous repair strategy escalation", () => {
  test("the native-turn policy prohibits a third patch-format retry without choosing code semantics", () => {
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("first apply_patch format failure");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("second apply_patch format failure");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("apply_patch is prohibited");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("use Get-Content");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("whole-file rewrite or a Python file-editing script");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("Do not make a third apply_patch call");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("two failures with the same authoritative diagnostic");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("without literal leading-space runs");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("escaped character sequences, encoded bytes, or runtime repetition");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).toContain("zero tests executed is not successful verification");
    expect(AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY).not.toContain("calculator.py");
  });

  test("escalates repeated repair failures through three bounded same-thread strategies", () => {
    const value = harness();
    try {
      const first = completeOperation(value, 1, { toolName: "apply_patch", output: MALFORMED_PATCH });
      const level1 = decide(value, first.id, 1);
      expect(level1.action).toBe("HANDOFF");
      if (level1.action !== "HANDOFF" || level1.outcome.action !== "CONTINUE") throw new Error("Level 1 missing");
      expect(level1.repairEscalation).toMatchObject({ level: 1, errorClass: "PATCH_FORMAT_REJECTED",
        sourceOperationId: first.id });
      expect(level1.outcome.prompt).toContain("Use a patch-level repair once");
      expect(level1.outcome.context.attempt.codexThreadId).toBe("thread-repair-escalation");

      const duplicate = decide(value, first.id, 2);
      expect(duplicate.action).toBe("HANDOFF");
      if (duplicate.action === "HANDOFF") expect(duplicate.repairEscalation).toBeNull();

      const second = completeOperation(value, 2, { toolName: "apply_patch", output: MALFORMED_PATCH });
      const level2 = decide(value, second.id, 3);
      expect(level2.action).toBe("HANDOFF");
      if (level2.action !== "HANDOFF" || level2.outcome.action !== "CONTINUE") throw new Error("Level 2 missing");
      expect(level2.repairEscalation).toMatchObject({ level: 2, sameFailureCount: 2 });
      expect(level2.repairEscalation).toMatchObject({ patchRetryAllowed: false,
        prohibitedToolNames: ["apply_patch"] });
      expect(level2.outcome.prompt).toContain("apply_patch is prohibited");
      expect(level2.outcome.prompt).toContain("use Get-Content");
      expect(level2.outcome.prompt).toContain("whole-file rewrite or a Python file-editing script");
      expect(currentAutonomousRepairToolPolicy(value.repository, value.context.mission.id)).toEqual({
        sourceOperationId: second.id, repairLevel: 2, prohibitedToolNames: ["apply_patch"],
      });

      const operationCountBeforeBoundary = value.repository.listOperations(value.context.mission.id).length;
      const blocked = value.recovery.prepareToolBatch(parsedForRepair(), [{ callId: "third-patch-blocked",
        wireName: "apply_patch", freeform: true, arguments: { patch: "*** Begin Patch" } }],
      "browser-next-handoff")!;
      expect(blocked.operations).toHaveLength(0);
      expect(blocked.replayedTerminal.map(operation => operation.id)).toEqual([second.id]);
      expect(blocked.repairPolicyBoundary).toEqual({ sourceOperationId: second.id, repairLevel: 2,
        prohibitedToolNames: ["apply_patch"], rejectedToolNames: ["apply_patch"] });
      expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(operationCountBeforeBoundary);

      const read = completeOperation(value, 3, { toolName: "shell_command", safetyClass: "READ_ONLY",
        output: { output: "current file contents", exitCode: 0 } });
      const afterRead = decide(value, read.id, 4);
      expect(afterRead.action).toBe("HANDOFF");
      if (afterRead.action !== "HANDOFF" || afterRead.outcome.action !== "CONTINUE") {
        throw new Error("Active repair reminder missing");
      }
      expect(afterRead.repairEscalation).toMatchObject({ action: "REMIND", level: 2,
        sourceOperationId: second.id, patchRetryAllowed: false, prohibitedToolNames: ["apply_patch"] });
      expect(afterRead.outcome.prompt).toContain("apply_patch is prohibited");
      expect(afterRead.outcome.prompt).toContain("whole-file rewrite or a Python file-editing script");

      const replayedRead = decide(value, read.id, 5);
      expect(replayedRead.action).toBe("HANDOFF");
      if (replayedRead.action !== "HANDOFF" || replayedRead.outcome.action !== "CONTINUE") {
        throw new Error("Repeated active repair reminder missing");
      }
      expect(replayedRead.repairEscalation).toMatchObject({ action: "REMIND", level: 2,
        sourceOperationId: second.id, prohibitedToolNames: ["apply_patch"] });
      expect(replayedRead.outcome.prompt).toContain("apply_patch is prohibited");
      expect(value.repository.listCheckpoints(value.context.mission.id).filter(checkpoint =>
        (checkpoint.state as Record<string, unknown>)?.missionEvent === "AUTONOMOUS_REPAIR_ESCALATED"))
        .toHaveLength(2);

      const third = completeOperation(value, 4, { toolName: "apply_patch", output: MALFORMED_PATCH });
      const level3 = decide(value, third.id, 6);
      expect(level3.action).toBe("HANDOFF");
      if (level3.action !== "HANDOFF" || level3.outcome.action !== "CONTINUE") throw new Error("Level 3 missing");
      expect(level3.repairEscalation).toMatchObject({ level: 3, sameFailureCount: 3 });
      expect(level3.outcome.prompt).toContain("apply_patch remains prohibited");
      expect(level3.outcome.prompt).toContain("whole-file rewrite or a Python file-editing script");
      expect(level3.outcome.prompt).toContain("Codex must choose all content, commands, paths");

      const checkpoints = value.repository.listCheckpoints(value.context.mission.id).filter(checkpoint =>
        (checkpoint.state as Record<string, unknown>)?.missionEvent === "AUTONOMOUS_REPAIR_ESCALATED");
      expect(checkpoints.map(checkpoint => (checkpoint.state as Record<string, unknown>).repairLevel)).toEqual([1, 2, 3]);
      expect(checkpoints.every(checkpoint =>
        (checkpoint.state as Record<string, unknown>).semanticDecisionOwner === "CODEX")).toBe(true);
    } finally { value.database.close(); }
  });

  test("a successful side-effect operation records convergence and resets the bounded sequence", () => {
    const value = harness();
    try {
      const failed = completeOperation(value, 1, { toolName: "apply_patch", output: MALFORMED_PATCH });
      decide(value, failed.id, 1);
      const rewrite = completeOperation(value, 2, { toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
        operationInput: { command: "rewrite calculator.py; python -m unittest test_calculator.py" },
        output: { output: "calculator.py rewritten\nRan 2 tests\nOK", exitCode: 0 } });
      const converged = decide(value, rewrite.id, 2);
      expect(converged.action).toBe("HANDOFF");
      if (converged.action === "HANDOFF") expect(converged.repairEscalation).toBeNull();
      expect(value.repository.listCheckpoints(value.context.mission.id).some(checkpoint => {
        const state = checkpoint.state as Record<string, unknown>;
        return state?.missionEvent === "AUTONOMOUS_REPAIR_CONVERGED"
          && state.sourceOperationId === rewrite.id && state.semanticDecisionOwner === "CODEX";
      })).toBe(true);

      const laterFailure = completeOperation(value, 3, { toolName: "apply_patch", output: MALFORMED_PATCH });
      const restarted = decide(value, laterFailure.id, 3);
      expect(restarted.action).toBe("HANDOFF");
      if (restarted.action === "HANDOFF") expect(restarted.repairEscalation?.level).toBe(1);
    } finally { value.database.close(); }
  });

  test("a successful repair that proceeds directly to final still records convergence", () => {
    const value = harness();
    try {
      const failed = completeOperation(value, 1, { toolName: "apply_patch", output: MALFORMED_PATCH });
      decide(value, failed.id, 1);
      const rewrite = completeOperation(value, 2, { toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
        operationInput: { command: "rewrite calculator.py; python -m unittest test_calculator.py" },
        output: { output: "project files written\nRan 2 tests\nOK", exitCode: 0 } });
      expect(value.pump.decideAfterCompletedTurn(value.context.mission.id, "Calculator created and tests pass."))
        .toEqual({ action: "CANDIDATE_FINAL" });
      expect(value.repository.listCheckpoints(value.context.mission.id).some(checkpoint => {
        const state = checkpoint.state as Record<string, unknown>;
        return state?.missionEvent === "AUTONOMOUS_REPAIR_CONVERGED" && state.sourceOperationId === rewrite.id;
      })).toBe(true);
    } finally { value.database.close(); }
  });

  test("a completed native turn retrospectively persists a two-failure patch policy and convergence", () => {
    const value = harness();
    try {
      completeOperation(value, 1, { toolName: "apply_patch", output: MALFORMED_PATCH });
      completeOperation(value, 2, { toolName: "apply_patch", output: MALFORMED_PATCH });
      completeOperation(value, 3, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "Get-Content calculator.py" },
        output: { exitCode: 0, output: "current calculator.py" } });
      completeOperation(value, 4, { toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
        operationInput: { command: "python rewrite.py" }, output: { exitCode: 0, output: "file rewritten" } });
      const tests = completeOperation(value, 5, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "python -m unittest -v" },
        output: { exitCode: 0, output: "Ran 3 tests in 0.010s\nOK" } });

      expect(value.pump.decideAfterCompletedTurn(value.context.mission.id, "Calculator complete."))
        .toEqual({ action: "CANDIDATE_FINAL" });
      const repairStates = value.repository.listCheckpoints(value.context.mission.id)
        .map(checkpoint => checkpoint.state as Record<string, unknown>)
        .filter(state => ["AUTONOMOUS_REPAIR_ESCALATED", "AUTONOMOUS_REPAIR_CONVERGED"]
          .includes(String(state.missionEvent)));
      expect(repairStates).toHaveLength(2);
      expect(repairStates[0]).toMatchObject({ missionEvent: "AUTONOMOUS_REPAIR_ESCALATED",
        repairLevel: 2, patchRetryAllowed: false, prohibitedToolNames: ["apply_patch"] });
      expect(repairStates[1]).toMatchObject({ missionEvent: "AUTONOMOUS_REPAIR_CONVERGED",
        sourceOperationId: tests.id, priorRepairLevel: 2 });
    } finally { value.database.close(); }
  });

  test("a fourth failed repair becomes WAITING_USER without dispatching or erasing operation history", () => {
    const value = harness();
    try {
      for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
        const operation = completeOperation(value, ordinal, { toolName: "apply_patch", output: MALFORMED_PATCH });
        const decision = decide(value, operation.id, ordinal);
        expect(decision.action).toBe("HANDOFF");
      }
      const fourth = completeOperation(value, 4, { toolName: "apply_patch", output: MALFORMED_PATCH });
      const stopped = decide(value, fourth.id, 4);
      expect(stopped).toMatchObject({ action: "REPAIR_WAITING_USER", repairEscalation: {
        level: 4, sourceOperationId: fourth.id, reasonCode: "REPAIR_STRATEGY_ESCALATION_EXHAUSTED",
      } });
      expect(value.repository.getMission(value.context.mission.id)?.status).toBe("WAITING_USER");
      expect(value.repository.listSteps(value.context.mission.id).at(-1)?.status).toBe("WAITING_USER");
      expect(value.repository.listAttempts(value.context.mission.id).at(-1)).toMatchObject({
        status: "FAILED_RECOVERABLE", failureCode: "REPAIR_STRATEGY_ESCALATION_EXHAUSTED",
      });
      expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(4);
      expect(value.repository.listOperations(value.context.mission.id).every(operation =>
        operation.status === "COMPLETED")).toBe(true);
      const dispatches = value.repository.listCheckpoints(value.context.mission.id).filter(checkpoint =>
        checkpoint.eventType === "TOOL_DISPATCHED");
      expect(new Set(dispatches.map(checkpoint => checkpoint.operationId)).size).toBe(4);
    } finally { value.database.close(); }
  });

  test("Level 3 evidence collection does not exhaust the mutation budget before Codex can repair", () => {
    const value = harness();
    try {
      const rewrite1 = completeOperation(value, 1, { toolName: "shell_command",
        operationInput: { command: "python rewrite.py" },
        output: { exitCode: 1, output: "IndentationError: expected an indented block in calculator.py" } });
      decide(value, rewrite1.id, 1);
      const rewrite2 = completeOperation(value, 2, { toolName: "shell_command",
        operationInput: { command: "python rewrite-again.py" },
        output: { exitCode: 1, output: "IndentationError: expected an indented block in calculator.py" } });
      decide(value, rewrite2.id, 2);
      const rewrite3 = completeOperation(value, 3, { toolName: "shell_command",
        operationInput: { command: "Set-Content calculator.py $content" },
        output: { exitCode: 1, output: "IndentationError: expected an indented block in calculator.py" } });
      const level3 = decide(value, rewrite3.id, 3);
      expect(level3.action).toBe("HANDOFF");
      if (level3.action !== "HANDOFF") throw new Error("Level 3 missing");
      expect(level3.repairEscalation).toMatchObject({ level: 3 });
      expect(level3.outcome.action === "CONTINUE" ? level3.outcome.prompt : "")
        .toContain("whitespace-preserving serialization mechanism");
      expect(level3.outcome.action === "CONTINUE" ? level3.outcome.prompt : "")
        .toContain("without literal leading-space runs");
      expect(level3.outcome.action === "CONTINUE" ? level3.outcome.prompt : "")
        .toContain("escaped character sequences, encoded bytes, or runtime repetition");

      const evidence = completeOperation(value, 4, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "Get-Content calculator.py; python -m unittest" },
        output: { exitCode: 1, output: "calculator.py current state\nIndentationError: expected an indented block" } });
      const afterEvidence = decide(value, evidence.id, 4);
      expect(afterEvidence.action).toBe("HANDOFF");
      if (afterEvidence.action !== "HANDOFF") throw new Error("Evidence continuation missing");
      expect(afterEvidence.repairEscalation).toMatchObject({ level: 3, strategy: "TEST_EXECUTION",
        fileStateRead: true, verificationRerun: true });
      expect(value.repository.getMission(value.context.mission.id)?.status).not.toBe("WAITING_USER");

      const failedMutation = completeOperation(value, 5, { toolName: "shell_command",
        operationInput: { command: "Set-Content calculator.py $otherContent" },
        output: { exitCode: 1, output: "IndentationError: expected an indented block in calculator.py" } });
      expect(decide(value, failedMutation.id, 5).action).toBe("REPAIR_WAITING_USER");
    } finally { value.database.close(); }
  });

  test("same file, diagnostic, and patch mechanism forces evidence refresh and a different structural level", () => {
    const value = harness();
    try {
      const patchInput = { input: "*** Begin Patch\n*** Update File: calculator.py\n@@ bad\n*** End Patch" };
      const first = completeOperation(value, 1, { toolName: "apply_patch", operationInput: patchInput,
        output: MALFORMED_PATCH });
      decide(value, first.id, 1);
      const second = completeOperation(value, 2, { toolName: "apply_patch", operationInput: patchInput,
        output: MALFORMED_PATCH });
      const decision = decide(value, second.id, 2);
      expect(decision.action).toBe("HANDOFF");
      if (decision.action !== "HANDOFF" || decision.outcome.action !== "CONTINUE") throw new Error("handoff missing");
      expect(decision.repairEscalation).toMatchObject({ level: 2, diagnosticClass: "PATCH_FORMAT_ERROR",
        strategy: "PATCH", targetKeys: ["calculator.py"], sameFailureCount: 2,
        fileStateRead: false, verificationRerun: false, patchRetryAllowed: false,
        prohibitedToolNames: ["apply_patch"] });
      expect(decision.outcome.prompt).toContain("Latest file state reacquired since the prior failed repair: false");
      expect(decision.outcome.prompt).toContain("Latest verification rerun since the prior failed repair: false");
      expect(decision.outcome.prompt).toContain("apply_patch is prohibited");
    } finally { value.database.close(); }
  });

  test("three patch-format failures inside one Codex turn immediately require non-patch Level 3", () => {
    const value = harness();
    try {
      let latest = completeOperation(value, 1, { toolName: "apply_patch", output: MALFORMED_PATCH });
      latest = completeOperation(value, 2, { toolName: "apply_patch", output: MALFORMED_PATCH });
      latest = completeOperation(value, 3, { toolName: "apply_patch", output: MALFORMED_PATCH });
      const decision = decide(value, latest.id, 1);
      expect(decision.action).toBe("HANDOFF");
      if (decision.action !== "HANDOFF") throw new Error("handoff missing");
      expect(decision.repairEscalation).toMatchObject({ level: 3, sameFailureCount: 3,
        patchRetryAllowed: false, prohibitedToolNames: ["apply_patch"] });
      expect(decision.outcome.action === "CONTINUE" ? decision.outcome.prompt : "")
        .toContain("apply_patch remains prohibited");
      expect(decision.outcome.action === "CONTINUE" ? decision.outcome.prompt : "")
        .toContain("whole-file rewrite or a Python file-editing script");
    } finally { value.database.close(); }
  });

  test("zero-test success cannot reset patch failure policy or hide a supplied patch failure", () => {
    const value = harness();
    try {
      const first = completeOperation(value, 1, { toolName: "apply_patch", output: MALFORMED_PATCH });
      decide(value, first.id, 1);
      const second = completeOperation(value, 2, { toolName: "apply_patch", output: MALFORMED_PATCH });
      const zeroTests = completeOperation(value, 3, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "Get-Content calculator.py; python -m unittest -v" },
        output: { exitCode: 0, output: "Ran 0 tests in 0.000s\nOK" } });
      expect(isSuccessfulRepairVerification(zeroTests)).toBe(false);
      const noTestsFound = completeOperation(value, 4, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "jest --passWithNoTests" },
        output: { exitCode: 0, output: "No tests found, exiting with code 0" } });
      expect(isSuccessfulRepairVerification(noTestsFound)).toBe(false);
      const stalePositiveThenNoTests = completeOperation(value, 5, { toolName: "shell_command",
        safetyClass: "READ_ONLY", operationInput: { command: "jest --passWithNoTests" },
        output: { exitCode: 0, output: "Tests: 2 passed, 2 total\nNo tests found, exiting with code 0" } });
      expect(isSuccessfulRepairVerification(stalePositiveThenNoTests)).toBe(false);
      const ordinaryReadWithStaleOutput = completeOperation(value, 6, { toolName: "shell_command",
        safetyClass: "READ_ONLY", operationInput: { command: "Get-Content unittest.log" },
        output: { exitCode: 0, output: "Ran 2 tests\nOK" } });
      expect(isVerificationOperation(ordinaryReadWithStaleOutput)).toBe(false);
      expect(isSuccessfulRepairVerification(ordinaryReadWithStaleOutput)).toBe(false);
      const combined = value.pump.decideAfterCompletedTurn(value.context.mission.id,
        encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
          missionId: value.context.mission.id,
          operationIds: [second.id, zeroTests.id, noTestsFound.id, stalePositiveThenNoTests.id,
            ordinaryReadWithStaleOutput.id],
          traceId: "zero-test" }));
      expect(combined.action).toBe("HANDOFF");
      if (combined.action !== "HANDOFF") throw new Error("handoff missing");
      expect(combined.repairEscalation).toMatchObject({ level: 2, sourceOperationId: second.id,
        sameFailureCount: 2, patchRetryAllowed: false, prohibitedToolNames: ["apply_patch"] });
      expect(value.repository.listCheckpoints(value.context.mission.id).some(checkpoint =>
        (checkpoint.state as Record<string, unknown>)?.missionEvent === "AUTONOMOUS_REPAIR_CONVERGED")).toBe(false);
    } finally { value.database.close(); }
  });

  test("a new diagnostic retains every tool prohibition until the unresolved repair sequence converges", () => {
    const value = harness();
    try {
      for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
        const operation = completeOperation(value, ordinal, { toolName: "apply_patch", output: MALFORMED_PATCH });
        decide(value, operation.id, ordinal);
      }
      const testFailure = completeOperation(value, 4, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "python -m unittest test_calculator.py" },
        output: { exitCode: 1, output: "File 'test_calculator.py', line 6\nIndentationError: expected an indented block" } });
      const reset = decide(value, testFailure.id, 4);
      expect(reset.action).toBe("HANDOFF");
      if (reset.action !== "HANDOFF") throw new Error("handoff missing");
      expect(reset.repairEscalation).toMatchObject({ level: 1, diagnosticClass: "INDENTATION_ERROR",
        strategy: "TEST_EXECUTION", targetKeys: ["test_calculator.py"], patchRetryAllowed: false,
        prohibitedToolNames: ["apply_patch"] });
      expect(reset.outcome.action === "CONTINUE" ? reset.outcome.prompt : "")
        .toContain("Cumulative repair-sequence tool policy: apply_patch is prohibited");
      expect(reset.outcome.action === "CONTINUE" ? reset.outcome.prompt : "")
        .toContain("persists across diagnostic changes");
      expect(reset.outcome.action === "CONTINUE" ? reset.outcome.prompt : "")
        .toContain("Use one non-patch repair mechanism selected by Codex");
      expect(reset.outcome.action === "CONTINUE" ? reset.outcome.prompt : "")
        .not.toContain("Use a patch-level repair once");
      expect(currentAutonomousRepairToolPolicy(value.repository, value.context.mission.id)).toEqual({
        sourceOperationId: testFailure.id, repairLevel: 3, prohibitedToolNames: ["apply_patch"],
      });

      const operationCount = value.repository.listOperations(value.context.mission.id).length;
      const blocked = value.recovery.prepareToolBatch(parsedForRepair(), [{ callId: "cross-diagnostic-patch-blocked",
        wireName: "apply_patch", freeform: true, arguments: { patch: "*** Begin Patch" } }],
      "browser-cross-diagnostic-handoff")!;
      expect(blocked.operations).toHaveLength(0);
      expect(blocked.replayedTerminal.map(operation => operation.id)).toEqual([testFailure.id]);
      expect(blocked.repairPolicyBoundary).toEqual({ sourceOperationId: testFailure.id, repairLevel: 3,
        prohibitedToolNames: ["apply_patch"], rejectedToolNames: ["apply_patch"] });
      expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(operationCount);
      expect(value.repository.getMission(value.context.mission.id)?.status).not.toBe("WAITING_USER");

      const verified = completeOperation(value, 5, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "python -m unittest test_calculator.py" },
        output: { exitCode: 0, output: "Ran 2 tests\nOK" } });
      decide(value, verified.id, 5);
      expect(currentAutonomousRepairToolPolicy(value.repository, value.context.mission.id)).toBeNull();
    } finally { value.database.close(); }
  });

  test("an escalation checkpoint with an unknown source operation cannot reuse older verification", () => {
    const value = harness();
    try {
      const oldVerification = completeOperation(value, 1, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "python -m unittest test_calculator.py" },
        output: { exitCode: 0, output: "Ran 2 tests\nOK" } });
      const mission = value.repository.getMission(value.context.mission.id)!;
      value.repository.checkpoint({ missionId: mission.id, eventType: "MODEL_CONTINUATION", state: {
        schemaVersion: 1, missionEvent: "AUTONOMOUS_REPAIR_ESCALATED", repairLevel: 2,
        sourceOperationId: "missing-source-operation", toolName: "apply_patch",
        errorClass: "PATCH_FORMAT_REJECTED", sameFailureCount: 2,
        prohibitedToolNames: ["apply_patch"], semanticDecisionOwner: "CODEX",
      } }, mission.fencingToken);

      const layer = new AutonomousRepairEscalationLayer(value.recovery, new RepairEvidenceAnalyzer());
      expect(layer.assessCandidateFinal(mission.id)).toEqual({ action: "NONE" });
      expect(layer.assess(mission.id, [oldVerification.id])).toEqual({ action: "NONE" });
      expect(value.repository.listCheckpoints(mission.id).some(checkpoint =>
        (checkpoint.state as Record<string, unknown>)?.missionEvent === "AUTONOMOUS_REPAIR_CONVERGED")).toBe(false);
    } finally { value.database.close(); }
  });

  test("a successful write alone does not converge; only a passing verification does", () => {
    const value = harness();
    try {
      const failed = completeOperation(value, 1, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "python -m unittest test_calculator.py" },
        output: { exitCode: 1, output: "IndentationError: expected an indented block in test_calculator.py" } });
      decide(value, failed.id, 1);
      const write = completeOperation(value, 2, { toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
        operationInput: { command: "Set-Content test_calculator.py $content" },
        output: { exitCode: 0, output: "file written" } });
      const afterWrite = decide(value, write.id, 2);
      expect(afterWrite.action).toBe("HANDOFF");
      expect(value.repository.listCheckpoints(value.context.mission.id).some(checkpoint =>
        (checkpoint.state as Record<string, unknown>)?.missionEvent === "AUTONOMOUS_REPAIR_CONVERGED")).toBe(false);

      const testPass = completeOperation(value, 3, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "python -m unittest test_calculator.py" },
        output: { exitCode: 0, output: "Ran 2 tests\nOK" } });
      decide(value, testPass.id, 3);
      expect(value.repository.listCheckpoints(value.context.mission.id).some(checkpoint =>
        (checkpoint.state as Record<string, unknown>)?.missionEvent === "AUTONOMOUS_REPAIR_CONVERGED")).toBe(true);
    } finally { value.database.close(); }
  });

  test("classifies diagnostic and strategy evidence without interpreting source code", () => {
    const value = harness();
    try {
      const operation = completeOperation(value, 1, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "Get-Content calculator.py; python -m unittest test_calculator.py" },
        output: { exitCode: 1, output: "File 'test_calculator.py', line 6\nIndentationError: expected an indented block" } });
      expect(classifyRepairDiagnostic(JSON.stringify(operation.output))).toBe("INDENTATION_ERROR");
      expect(repairOperationStrategy(operation)).toBe("TEST_EXECUTION");
      expect(repairOperationTargetKeys(operation)).toEqual(["calculator.py", "test_calculator.py"]);
      expect(classifyRepairFailure(operation)).toMatchObject({ diagnosticClass: "INDENTATION_ERROR",
        strategy: "TEST_EXECUTION" });
    } finally { value.database.close(); }
  });

  test("correlates repeated PowerShell automatic-variable parser failures despite noisy target changes", () => {
    const value = harness();
    try {
      const first = completeOperation(value, 1, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "Get-Content C:\\alpha\\first.py | ForEach-Object { $.Length }" },
        output: { exitCode: 1, output: [
          "At line:1 char:65",
          "+ Get-Content C:\\alpha\\first.py | ForEach-Object { $.Length }",
          "+                                                                 ~",
          "ParserError: Unexpected token '$.Length' in expression or statement.",
          "FullyQualifiedErrorId : UnexpectedToken",
        ].join("\n") } });
      const second = completeOperation(value, 2, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "Get-Content C:\\beta\\second.json | ForEach-Object { $.Exception.Message }" },
        output: { exitCode: 1, output: [
          "At line:1 char:72",
          "+ Get-Content C:\\beta\\second.json | ForEach-Object { $.Exception.Message }",
          "+                                                                        ~",
          "ParserError: You must provide a value expression following the '+' operator.",
          "FullyQualifiedErrorId : ExpectedValueExpression",
        ].join("\n") } });
      const firstFailure = classifyRepairFailure(first)!;
      const secondFailure = classifyRepairFailure(second)!;
      expect(firstFailure.targetKeys).toContain("first.py");
      expect(secondFailure.targetKeys).toContain("second.json");
      expect(firstFailure.targetKeys.some(target => secondFailure.targetKeys.includes(target))).toBe(false);
      expect(firstFailure.diagnosticFingerprint).toBe("POWERSHELL_MEMBER_ACCESS_WITHOUT_AUTOMATIC_VARIABLE");
      expect(secondFailure.diagnosticFingerprint).toBe(firstFailure.diagnosticFingerprint);
      expect(firstFailure.signature).toBe(secondFailure.signature);
      expect(sameRepairDiagnostic(firstFailure, secondFailure)).toBe(true);
      expect(new RepairEvidenceAnalyzer().analyze([first, second], secondFailure).sameFailureCount).toBe(2);
    } finally { value.database.close(); }
  });

  test("classifies the frozen exit-zero PowerShell automatic-variable Tool Result as failure evidence", () => {
    const value = harness();
    try {
      const frozen = completeOperation(value, 1, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "Get-ChildItem -Filter *.xls | ForEach-Object { Write-Output \"$($.Name)\" }" },
        output: { status: "completed", exitCode: 0, output: [
          "$.Name: The term '$.Name' is not recognized as a name of a cmdlet.",
          "CategoryInfo : ObjectNotFound: ($.Name:String) [], CommandNotFoundException",
          "FullyQualifiedErrorId : CommandNotFoundException",
        ].join("\r\n") } });
      expect(classifyRepairFailure(frozen)).toMatchObject({ errorClass: "TOOL_REPORTED_FAILURE",
        diagnosticClass: "TOOL_EXECUTION_ERROR",
        diagnosticFingerprint: "POWERSHELL_MEMBER_ACCESS_WITHOUT_AUTOMATIC_VARIABLE" });
    } finally { value.database.close(); }
  });

  test("does not collapse unrelated syntax failures on different targets", () => {
    const value = harness();
    try {
      const first = completeOperation(value, 1, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "python C:\\alpha\\first.py" },
        output: { exitCode: 1, output: "C:\\alpha\\first.py: SyntaxError: '(' was never closed" } });
      const second = completeOperation(value, 2, { toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: "node C:\\beta\\second.js" },
        output: { exitCode: 1, output: "C:\\beta\\second.js: SyntaxError: Unexpected token '}'" } });
      const firstFailure = classifyRepairFailure(first)!;
      const secondFailure = classifyRepairFailure(second)!;
      expect(firstFailure.diagnosticFingerprint).toBe("SYNTAX_ERROR");
      expect(secondFailure.diagnosticFingerprint).toBe("SYNTAX_ERROR");
      expect(sameRepairDiagnostic(firstFailure, secondFailure)).toBe(false);
    } finally { value.database.close(); }
  });

  for (const [label, command, strategy] of [
    ["write then read", "Set-Content calculator.py $content; Get-Content calculator.py", "WHOLE_FILE_REWRITE"],
    ["read then write", "Get-Content calculator.py; Set-Content calculator.py $content", "WHOLE_FILE_REWRITE"],
    ["process with read and write branches", "$p = Start-Process python -PassThru; [IO.File]::ReadAllText('calculator.py'); [IO.File]::WriteAllText('calculator.py', $text)", "WHOLE_FILE_REWRITE"],
    ["function rewrite with read", "Get-Content calculator.py; $content = $content.Replace('before', 'after')", "WHOLE_FUNCTION_REWRITE"],
  ] as const) {
    test(`mixed mutation intent: ${label} is not read-only evidence`, () => {
      const value = harness();
      try {
        const prior = completeOperation(value, 1, { toolName: "shell_command",
          operationInput: { command: "Set-Content calculator.py $content" },
          output: { exitCode: 1, output: "calculator.py write failed" } });
        const mixed = completeOperation(value, 2, { toolName: "shell_command",
          operationInput: { command }, output: { exitCode: 1, output: "calculator.py read failed" } });
        const before = JSON.stringify(mixed);
        const failure = classifyRepairFailure(mixed)!;
        expect(repairOperationStrategy(mixed)).toBe(strategy);
        expect(failure.strategy).toBe(strategy);
        expect(new RepairEvidenceAnalyzer().analyze([prior, mixed], failure, prior.id)
          .fileStateReadAfterPriorFailure).toBe(false);
        expect(JSON.stringify(mixed)).toBe(before);
        expect(mixed.safetyClass).toBe("VERIFIABLE_SIDE_EFFECT");
      } finally { value.database.close(); }
    });
  }

  test("mixed mutation intent cannot bypass exhausted repair budget by containing a read", () => {
    const value = harness();
    try {
      for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
        const operation = completeOperation(value, ordinal, { toolName: "shell_command",
          operationInput: { command: `Set-Content calculator.py $content${ordinal}` },
          output: { exitCode: 1, output: "IndentationError: expected an indented block in calculator.py" } });
        expect(decide(value, operation.id, ordinal).action).toBe("HANDOFF");
      }
      const mixed = completeOperation(value, 4, { toolName: "shell_command",
        operationInput: { command: "Get-Content calculator.py; Set-Content calculator.py $next" },
        output: { exitCode: 1, output: "IndentationError: expected an indented block in calculator.py" } });
      expect(decide(value, mixed.id, 4)).toMatchObject({ action: "REPAIR_WAITING_USER",
        repairEscalation: { level: 4, strategy: "WHOLE_FILE_REWRITE",
          reasonCode: "REPAIR_STRATEGY_ESCALATION_EXHAUSTED", sameFailureCount: 4 } });
      expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(4);
    } finally { value.database.close(); }
  });
});

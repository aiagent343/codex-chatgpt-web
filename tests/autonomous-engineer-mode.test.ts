import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutonomousModeController, autonomousEngineerModeEnabled } from "../src/workbench/autonomous/controller";
import { encodeCodexPlanProjection, parseCodexPlanProjection } from "../src/workbench/autonomous/plan-projection";
import { encodeCodexAgentLoopHandoff } from "../src/workbench/mission/agent-loop-handoff";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function missionCompletion(manager: ConversationManager, conversationId: string, timeout = 4_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Timed out waiting for Autonomous Engineer Mode"));
    }, timeout);
    unsubscribe = manager.subscribe(conversationId, message => {
      if (message.metadata.code !== "mission_verification_passed") return;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    });
  });
}

async function waitForManagerQuiescence(
  manager: ConversationManager,
  database: WorkbenchDatabase,
  timeout = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let stableSamples = 0;
  while (Date.now() < deadline) {
    const states = database.sqlite.query(
      "SELECT state_json FROM mission_checkpoints WHERE event_type='MODEL_CONTINUATION'",
    ).all() as Array<{ state_json: string }>;
    const events = states.map(row => (JSON.parse(row.state_json) as { missionEvent?: string }).missionEvent);
    const queued = events.filter(event => event === "AUTONOMOUS_TURN_QUEUED").length;
    const settled = events.filter(event => event === "AUTONOMOUS_TURN_DISPATCH_COMPLETED"
      || event === "AUTONOMOUS_TURN_DISPATCH_FAILED").length;
    if (manager.activeTurnCount() === 0 && queued === settled) {
      stableSamples += 1;
      // Keep the event loop quiescent long enough for Bun's async SQLite statements and
      // autonomous-dispatch promise continuations to release their Windows file handles.
      if (stableSamples >= 20) return;
    } else {
      stableSamples = 0;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for Autonomous Engineer Mode to become durably quiescent");
}

describe("Autonomous Engineer Mode", () => {
  test("feature flag is disabled by default and requires an explicit true value", () => {
    expect(autonomousEngineerModeEnabled({})).toBe(false);
    expect(autonomousEngineerModeEnabled({ AUTONOMOUS_ENGINEER_MODE: "false" })).toBe(false);
    expect(autonomousEngineerModeEnabled({ AUTONOMOUS_ENGINEER_MODE: "true" })).toBe(true);
    expect(autonomousEngineerModeEnabled({ AUTONOMOUS_ENGINEER_MODE: "1" })).toBe(true);
  });

  test("Codex plan projection accepts only an exact nonce frame and preserves Codex fields verbatim", () => {
    const nonce = "0123456789abcdef0123456789abcdef";
    const items = [
      { phase: "实现", step: "创建 calculator.py", progress: "PENDING" as const, evidence: ["文件读取证据"] },
      { phase: "验证", step: "运行 pytest", progress: "PENDING" as const, evidence: ["测试输出"] },
    ];
    const raw = encodeCodexPlanProjection(nonce, items);
    expect(parseCodexPlanProjection(raw, "mission-plan", nonce)?.items).toEqual(items);
    expect(parseCodexPlanProjection(`解释\n${raw}`, "mission-plan", nonce)).toBeNull();
    expect(parseCodexPlanProjection(raw.replace("PENDING", "runtime-selected-command"), "mission-plan", nonce)).toBeNull();
    expect(parseCodexPlanProjection(`${raw}\n${raw}`, "mission-plan", nonce)).toBeNull();
  });

  test("one user goal creates one Mission and automatically resumes the same Codex thread", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-autonomous-phase-b-"));
    temporaryDirectories.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "autonomous-phase-b" });
    const autonomous = new AutonomousModeController(recovery, true);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09b001";
    const prompts: string[] = [];
    const goal = "创建一个测试项目并运行测试";

    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options: RunTurnOptions,
        emit: (event: CodexJsonEvent) => void | Promise<void>) {
        prompts.push(options.prompt);
        await emit({ type: "thread.started", thread_id: threadId });
        const mission = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
        const missionRecord = repository.getMission(mission.id)!;
        const attempt = repository.listAttempts(mission.id).at(-1)!;

        if (prompts.length === 1) {
          const nonce = /<ZLP_CODEX_PLAN nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("plan nonce missing");
          await emit({ type: "item.completed", item: { id: "plan", type: "agent_message",
            text: encodeCodexPlanProjection(nonce, [
              { phase: "Build", step: "Create project", progress: "PENDING", evidence: ["project directory"] },
              { phase: "Verify", step: "Run tests", progress: "PENDING", evidence: ["passing test output"] },
            ]) } });
        } else if (prompts.length === 2) {
          expect(options.threadId).toBe(threadId);
          const command = "New-Item -ItemType Directory autonomous-test-project";
          repository.prepareOperation({ missionId: mission.id, stepId: missionRecord.currentStepId!,
            attemptId: attempt.id, operationKey: "autonomous-create-project", toolName: "shell_command",
            safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { command } }, missionRecord.fencingToken);
          await emit({ type: "item.started", item: { id: "create", type: "command_execution", command,
            status: "in_progress" } });
          await emit({ type: "item.completed", item: { id: "create", type: "command_execution", command,
            aggregated_output: "project created", exit_code: 0, status: "completed" } });
          const operation = repository.listOperations(mission.id).at(-1)!;
          await emit({ type: "item.completed", item: { id: "handoff", type: "agent_message",
            text: encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
              missionId: mission.id, operationIds: [operation.id], traceId: "autonomous-phase-b-handoff" }) } });
        } else if (prompts.length === 3) {
          expect(options.threadId).toBe(threadId);
          expect(options.prompt).toContain("native Codex thread history");
          const command = "bun test";
          repository.prepareOperation({ missionId: mission.id, stepId: missionRecord.currentStepId!,
            attemptId: attempt.id, operationKey: "autonomous-run-tests", toolName: "shell_command",
            safetyClass: "READ_ONLY", operationInput: { command } }, missionRecord.fencingToken);
          await emit({ type: "item.started", item: { id: "test", type: "command_execution", command,
            status: "in_progress" } });
          await emit({ type: "item.completed", item: { id: "test", type: "command_execution", command,
            aggregated_output: "1 pass, 0 fail", exit_code: 0, status: "completed" } });
          await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
            text: "测试项目已创建，测试已运行并通过。" } });
        } else {
          expect(options.threadId).toBe(threadId);
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("verifier nonce missing");
          await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
            text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        }
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    };

    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery, undefined, autonomous);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    const completed = missionCompletion(manager, conversation.id);
    await manager.submitTurn(conversation.id, goal);
    await completed;
    await waitForManagerQuiescence(manager, database);
    expect(manager.activeTurnCount()).toBe(0);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const messages = database.listMessages(conversation.id);
    expect(manager.autonomousEngineerModeEnabled()).toBe(true);
    expect(mission.goal).toBe(goal);
    expect(mission.status).toBe("COMPLETED");
    expect(prompts).toHaveLength(4);
    expect(prompts[0]).toContain("Do not make a third apply_patch call");
    expect(prompts[1]).toContain("Do not make a third apply_patch call");
    expect(messages.filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(messages.filter(message => message.eventType === "TOOL_CALL")).toHaveLength(2);
    expect(messages.filter(message => message.eventType === "TOOL_OUTPUT")).toHaveLength(2);
    expect(messages.filter(message => message.eventType === "ASSISTANT")).toHaveLength(1);
    expect(repository.listAttempts(mission.id).every(attemptRecord =>
      !attemptRecord.codexThreadId || attemptRecord.codexThreadId === threadId)).toBe(true);
    expect(repository.listAttempts(mission.id).some(attemptRecord =>
      attemptRecord.component === "codex-agent-loop-handoff")).toBe(true);
    expect(repository.listCheckpoints(mission.id).some(checkpoint =>
      (checkpoint.state as Record<string, unknown>)?.missionEvent === "CODEX_PLAN_PROJECTED")).toBe(true);
    database.close();
  });

  test("Phase C drives tool-result, repair, and verification continuations from durable outbox events", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-autonomous-phase-c-"));
    temporaryDirectories.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "autonomous-phase-c" });
    const autonomous = new AutonomousModeController(recovery, true);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09c001";
    const prompts: string[] = [];
    const goal = "创建一个完整测试项目";

    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options: RunTurnOptions,
        emit: (event: CodexJsonEvent) => void | Promise<void>) {
        prompts.push(options.prompt);
        await emit({ type: "thread.started", thread_id: threadId });
        const missionRow = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
        const mission = repository.getMission(missionRow.id)!;
        const attempt = repository.listAttempts(mission.id).at(-1)!;
        const emitTool = async (id: string, operationKey: string, command: string, output: string, exitCode: number,
          safetyClass: "READ_ONLY" | "VERIFIABLE_SIDE_EFFECT") => {
          repository.prepareOperation({ missionId: mission.id, stepId: mission.currentStepId!, attemptId: attempt.id,
            operationKey, toolName: "shell_command", safetyClass, operationInput: { command } }, mission.fencingToken);
          await emit({ type: "item.started", item: { id, type: "command_execution", command, status: "in_progress" } });
          await emit({ type: "item.completed", item: { id, type: "command_execution", command,
            aggregated_output: output, exit_code: exitCode, status: exitCode === 0 ? "completed" : "failed" } });
        };

        if (prompts.length === 1) {
          const nonce = /<ZLP_CODEX_PLAN nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("plan nonce missing");
          await emit({ type: "item.completed", item: { id: "plan", type: "agent_message",
            text: encodeCodexPlanProjection(nonce, [
              { phase: "Implement", step: "Create complete project", progress: "PENDING", evidence: ["project files"] },
              { phase: "Test", step: "Run test suite", progress: "PENDING", evidence: ["test output"] },
              { phase: "Repair", step: "Correct failures", progress: "PENDING", evidence: ["passing rerun"] },
            ]) } });
        } else if (prompts.length === 2) {
          expect(options.threadId).toBe(threadId);
          await emitTool("create", "phase-c-create", "New-Item complete-test-project", "project created", 0,
            "VERIFIABLE_SIDE_EFFECT");
          const operation = repository.listOperations(mission.id).at(-1)!;
          await emit({ type: "item.completed", item: { id: "handoff", type: "agent_message",
            text: encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
              missionId: mission.id, operationIds: [operation.id], traceId: "phase-c-tool-result" }) } });
        } else if (prompts.length === 3) {
          expect(options.threadId).toBe(threadId);
          await emitTool("test-failed", "phase-c-test-failed", "bun test", "1 test failed", 1, "READ_ONLY");
          await emit({ type: "item.completed", item: { id: "premature-final", type: "agent_message",
            text: "项目已经创建，但测试当前未通过。" } });
        } else if (prompts.length === 4) {
          expect(options.threadId).toBe(threadId);
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("verifier nonce missing");
          await emit({ type: "item.completed", item: { id: "verification-failed", type: "agent_message",
            text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>FAIL_RECOVERABLE</RESULT><REASON_CODE>tests_failed</REASON_CODE><GAPS>The test suite is still failing and must be repaired.</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        } else if (prompts.length === 5) {
          expect(options.threadId).toBe(threadId);
          expect(options.prompt).toContain("verification found unmet requirements");
          await emitTool("test-repaired", "phase-c-test-repaired", "bun test --rerun", "2 pass, 0 fail", 0,
            "READ_ONLY");
          await emit({ type: "item.completed", item: { id: "repaired-final", type: "agent_message",
            text: "完整测试项目已创建，失败已修复，全部测试通过。" } });
        } else {
          expect(options.threadId).toBe(threadId);
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("verifier nonce missing");
          await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
            text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        }
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    };

    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery, undefined, autonomous);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    const completed = missionCompletion(manager, conversation.id);
    await manager.submitTurn(conversation.id, goal);
    await completed;
    await waitForManagerQuiescence(manager, database);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const messages = database.listMessages(conversation.id);
    const queued = repository.listCheckpoints(mission.id).filter(checkpoint => {
      const state = checkpoint.state as Record<string, unknown>;
      return state?.missionEvent === "AUTONOMOUS_TURN_QUEUED";
    });
    const kinds = queued.map(checkpoint => (checkpoint.state as Record<string, unknown>).continuationKind);
    const outboxRows = database.sqlite.query("SELECT checkpoint_id FROM mission_journal_outbox").all() as
      Array<{ checkpoint_id: string }>;
    const outboxIds = new Set(outboxRows.map(row => row.checkpoint_id));

    expect(mission.status).toBe("COMPLETED");
    expect(mission.goal).toBe(goal);
    expect(prompts).toHaveLength(6);
    expect(messages.filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(messages.filter(message => message.eventType === "TOOL_OUTPUT")).toHaveLength(3);
    expect(repository.listAttempts(mission.id).filter(value => value.component === "verify-gap-repair")).toHaveLength(1);
    expect(repository.listAttempts(mission.id).every(value => !value.codexThreadId || value.codexThreadId === threadId)).toBe(true);
    expect(kinds).toContain("TOOL_RESULT");
    expect(kinds).toContain("PLAN");
    expect(kinds).toContain("REPAIR");
    expect(kinds).toContain("VERIFICATION");
    expect(queued.every(checkpoint => outboxIds.has(checkpoint.id))).toBe(true);
    database.close();
  });

  test("Phase D projects a Codex plan then autonomously repairs and verifies a real multi-file task", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-autonomous-phase-d-"));
    temporaryDirectories.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "autonomous-phase-d" });
    const autonomous = new AutonomousModeController(recovery, true);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09d001";
    const prompts: string[] = [];
    const goal = "创建一个Python计算器项目，包含代码、测试和README";

    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options: RunTurnOptions,
        emit: (event: CodexJsonEvent) => void | Promise<void>) {
        prompts.push(options.prompt);
        await emit({ type: "thread.started", thread_id: threadId });
        const missionRow = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
        const mission = repository.getMission(missionRow.id)!;
        const step = repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
        const attempt = repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
        const emitTool = async (id: string, command: string, output: string, exitCode: number,
          safetyClass: "READ_ONLY" | "VERIFIABLE_SIDE_EFFECT", effect?: () => void) => {
          repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
            operationKey: `phase-d-${id}`, toolName: "shell_command", safetyClass,
            operationInput: { command } }, mission.fencingToken);
          await emit({ type: "item.started", item: { id, type: "command_execution", command, status: "in_progress" } });
          effect?.();
          await emit({ type: "item.completed", item: { id, type: "command_execution", command,
            aggregated_output: output, exit_code: exitCode, status: exitCode === 0 ? "completed" : "failed" } });
        };

        if (prompts.length === 1) {
          expect(options.prompt).toContain("native update_plan mechanism");
          const nativePlanInput = { explanation: "Codex selected the calculator delivery plan", plan: [
            { step: "Create the Python calculator module", status: "in_progress" },
            { step: "Create executable calculator tests", status: "pending" },
            { step: "Write usage README", status: "pending" },
            { step: "Run tests and repair any failure", status: "pending" },
          ] };
          let planOperation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
            operationKey: "phase-d-native-plan", toolName: "update_plan", safetyClass: "READ_ONLY",
            operationInput: nativePlanInput }, mission.fencingToken);
          planOperation = repository.transitionOperation(planOperation.id, "DISPATCHING", mission.fencingToken);
          planOperation = repository.transitionOperation(planOperation.id, "DISPATCHED", mission.fencingToken);
          repository.transitionOperation(planOperation.id, "COMPLETED", mission.fencingToken,
            { output: { type: "function_call_output", output: "Plan updated" } });
          await emitTool("write-code", "write calculator.py", "calculator.py created", 0, "VERIFIABLE_SIDE_EFFECT", () =>
            writeFileSync(join(root, "calculator.py"), "def add(a, b):\n    return a + b\n"));
          await emitTool("write-test", "write test_calculator.py", "test_calculator.py created", 0, "VERIFIABLE_SIDE_EFFECT", () =>
            writeFileSync(join(root, "test_calculator.py"),
              "from calculator import add, subtract\nassert add(2, 3) == 5\nassert subtract(5, 2) == 3\n"));
          await emitTool("write-readme", "write README.md", "README.md created", 0, "VERIFIABLE_SIDE_EFFECT", () =>
            writeFileSync(join(root, "README.md"), "# Python Calculator\n\nRun `python test_calculator.py`.\n"));
          await emitTool("test-fail", "python test_calculator.py", "ImportError: cannot import name 'subtract'", 1, "READ_ONLY");
          await emit({ type: "item.completed", item: { id: "candidate-needs-repair", type: "agent_message",
            text: "计算器项目文件已创建，测试已执行。" } });
        } else if (prompts.length === 2) {
          expect(options.threadId).toBe(threadId);
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("verifier nonce missing");
          await emit({ type: "item.completed", item: { id: "verification-failed", type: "agent_message",
            text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>FAIL_RECOVERABLE</RESULT><REASON_CODE>calculator_tests_failed</REASON_CODE><GAPS>The calculator tests fail because subtract is missing.</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        } else if (prompts.length === 3) {
          expect(options.threadId).toBe(threadId);
          expect(options.prompt).toContain("verification found unmet requirements");
          await emitTool("repair-code", "repair calculator.py", "subtract implemented", 0, "VERIFIABLE_SIDE_EFFECT", () =>
            writeFileSync(join(root, "calculator.py"),
              "def add(a, b):\n    return a + b\n\ndef subtract(a, b):\n    return a - b\n"));
          await emitTool("test-pass", "python test_calculator.py", "2 passed", 0, "READ_ONLY");
          await emit({ type: "item.completed", item: { id: "candidate-complete", type: "agent_message",
            text: "Python计算器、测试和README均已创建；失败已修复，复测通过。" } });
        } else {
          expect(options.threadId).toBe(threadId);
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("verifier nonce missing");
          await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
            text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>phase_d_verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        }
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    };

    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery, undefined, autonomous);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    const completed = missionCompletion(manager, conversation.id);
    await manager.submitTurn(conversation.id, goal);
    await completed;
    await waitForManagerQuiescence(manager, database);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const checkpoints = repository.listCheckpoints(mission.id).map(value => value.state as Record<string, unknown>);
    const projected = checkpoints.find(value => value.missionEvent === "CODEX_PLAN_PROJECTED")!;
    const verificationPhases = checkpoints.filter(value => value.missionEvent === "AUTONOMOUS_VERIFICATION_PROJECTED")
      .map(value => value.phase);
    const attempts = repository.listAttempts(mission.id);
    const messages = database.listMessages(conversation.id);

    expect(messages.filter(value => value.eventType === "USER")).toHaveLength(1);
    expect(mission.status).toBe("COMPLETED");
    expect(prompts).toHaveLength(4);
    expect(attempts.every(value => !value.codexThreadId || value.codexThreadId === threadId)).toBe(true);
    expect(projected.planSource).toBe("CODEX");
    expect(projected.runtimeGeneratedPlan).toBe(false);
    expect((projected.items as unknown[]).length).toBe(4);
    expect(checkpoints.some(value => value.runtimeGeneratedPlan === true)).toBe(false);
    expect(repository.listOperations(mission.id)).toHaveLength(7);
    expect(messages.filter(value => value.eventType === "TOOL_OUTPUT")).toHaveLength(6);
    expect(attempts.filter(value => value.component === "verify-gap-repair")).toHaveLength(1);
    expect(verificationPhases).toContain("REPAIR");
    expect(verificationPhases).toContain("VERIFIED");
    expect(existsSync(join(root, "calculator.py"))).toBe(true);
    expect(existsSync(join(root, "test_calculator.py"))).toBe(true);
    expect(existsSync(join(root, "README.md"))).toBe(true);
    database.close();
  });

  test("recovery continuation is dispatched from a durable event without polling", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-autonomous-recovery-event-"));
    temporaryDirectories.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "autonomous-recovery-event" });
    const autonomous = new AutonomousModeController(recovery, true);
    const context = autonomous.createMission({ conversationId: conversation.id, title: "recovery", goal: "recover",
      cwd: root });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09c002";
    autonomous.bindCodexThread(context.mission.id, context.attempt.id, threadId);
    let dispatches = 0;

    const result = await autonomous.dispatchContinuation({ missionId: context.mission.id, kind: "RECOVERY",
      stepId: context.step.id, attemptId: context.attempt.id, threadId }, () => {
      dispatches += 1;
      return threadId;
    });

    const checkpoints = repository.listCheckpoints(context.mission.id).map(value => value.state as Record<string, unknown>);
    expect(result.value).toBe(threadId);
    expect(dispatches).toBe(1);
    expect(checkpoints.some(value => value.missionEvent === "AUTONOMOUS_TURN_QUEUED"
      && value.continuationKind === "RECOVERY")).toBe(true);
    expect(checkpoints.some(value => value.missionEvent === "AUTONOMOUS_TURN_DISPATCHED"
      && value.continuationKind === "RECOVERY")).toBe(true);
    expect(checkpoints.some(value => value.missionEvent === "AUTONOMOUS_TURN_DISPATCH_COMPLETED"
      && value.continuationKind === "RECOVERY")).toBe(true);
    database.close();
  });

  test("context overflow resumes from a durable Recovery Capsule on the same Codex thread", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-autonomous-context-recovery-"));
    temporaryDirectories.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "autonomous-context-recovery" });
    const autonomous = new AutonomousModeController(recovery, true);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09c003";
    const prompts: string[] = [];

    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options: RunTurnOptions,
        emit: (event: CodexJsonEvent) => void | Promise<void>) {
        prompts.push(options.prompt);
        await emit({ type: "thread.started", thread_id: threadId });
        if (prompts.length === 1) {
          const nonce = /<ZLP_CODEX_PLAN nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("plan nonce missing");
          await emit({ type: "item.completed", item: { id: "plan", type: "agent_message",
            text: encodeCodexPlanProjection(nonce, [
              { phase: "Execute", step: "Complete the requested task", progress: "PENDING",
                evidence: ["authoritative result"] },
            ]) } });
          await emit({ type: "turn.completed" });
          return { exitCode: 0, threadId, stderr: "", cancelled: false };
        }
        if (prompts.length === 2) {
          expect(options.threadId).toBe(threadId);
          await emit({ type: "error", message: "ran out of room in the model's context window" });
          return { exitCode: 1, threadId, stderr: "context window exhausted", cancelled: false };
        }
        if (prompts.length === 3) {
          expect(options.threadId).toBe(threadId);
          expect(options.prompt).toContain("<mission_recovery_capsule>");
          expect(options.prompt).toContain("same native Codex thread");
          await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
            text: "任务已在同一 Codex thread 中恢复并完成。" } });
          await emit({ type: "turn.completed" });
          return { exitCode: 0, threadId, stderr: "", cancelled: false };
        }
        expect(options.threadId).toBe(threadId);
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>context_recovered</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    };

    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery, undefined, autonomous);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    const completed = missionCompletion(manager, conversation.id);
    await manager.submitTurn(conversation.id, "Complete one recoverable autonomous task");
    await completed;
    await waitForManagerQuiescence(manager, database);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const ledger = autonomous.missionRecovery.ledger.list(mission.id);
    const attempts = repository.listAttempts(mission.id);
    expect(mission.status).toBe("COMPLETED");
    expect(prompts).toHaveLength(4);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ failure_type: "CONTEXT_OVERFLOW", attempt_count: 1,
      strategy_selected: "RECOVERY_CAPSULE_SAME_THREAD_RESUME", result: "RECOVERY_CAPSULE_PREPARED" });
    expect(attempts.some(value => value.component === "autonomous-context-recovery")).toBe(true);
    expect(attempts.every(value => !value.codexThreadId || value.codexThreadId === threadId)).toBe(true);
    expect(database.listMessages(conversation.id).filter(value => value.eventType === "USER")).toHaveLength(1);
    database.close();
  });
});

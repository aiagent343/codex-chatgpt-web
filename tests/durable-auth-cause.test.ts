import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { classifyMissionError, normalizeModelProviderFailure, recoveryPolicyForErrorType } from "../src/workbench/mission/failure-diagnostics";
import type { CodexRunner } from "../src/workbench/types";

// Exact non-secret terminal error from fixed Codex 0.146.1, 2026-10-05.
// Scripted transport + real manager/SQLite only; no Browser or model request.
const auth = "stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out";
for (const [name, error] of [
  ["flattened", new Error(auth)],
  ["nested", { type: "error", message: "stream disconnected before completion", code: "other",
    error: { message: auth, codex_error_info: "other" } }],
  ["code-only", { message: "provider request failed", code: "other",
    error: { code: "chatgpt_authentication_required" } }],
  ["string-cause", { message: "stream disconnected before completion", cause: auth }],
] as const) test(`auth cause normalization: ${name}`, () => {
  const result = normalizeModelProviderFailure(error, { model: "chatgpt-web/high" });
  expect(result.code).toBe("chatgpt_authentication_required");
  if (name !== "code-only") expect(result.message).toBe(auth);
  expect(classifyMissionError(result)).toBe("MODEL_AUTH_ERROR");
  expect(recoveryPolicyForErrorType(classifyMissionError(result))).toMatchObject({ action: "WAITING_USER", maxRetries: 0 });
  expect(normalizeModelProviderFailure(result)).toBe(result);
});

test("unrelated transport and file permission failures do not imply expired browser login", () => {
  expect(classifyMissionError(new Error("stream disconnected: ERR_CONNECTION_RESET"))).toBe("NETWORK_ERROR");
  expect(classifyMissionError(new Error("UnauthorizedAccessException: Access is denied"))).toBe("FILE_PERMISSION_ERROR");
  expect(classifyMissionError(new Error("unclassified failure"))).toBe("UNKNOWN_ERROR");
});

for (const scenario of ["auth", "flattened", "throws", "unknown-effect", "close-unknown", "transport", "redacted", "approval-expired", "browser-idle"] as const) {
  test(`durable failure retains cause without replay: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "auth-cause-"));
    const database = new WorkbenchDatabase(join(root, "fixture.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "auth-cause" });
    const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
    let calls = 0;
    let beforeOperations = "";
    const errorText = scenario === "transport" ? "stream disconnected: ERR_CONNECTION_RESET"
      : scenario === "browser-idle" ? "stream disconnected before completion: browser session recovery remained unsuccessful after 3 completed BrowserTurns; lastCode=chatgpt_browser_idle_timeout"
      : scenario === "approval-expired" ? "运行时命令审批已超时，取消响应已确认，命令未执行。本次任务未完成，禁止自动重放。"
      : scenario === "redacted" ? auth + "; token=fixture-secret" : auth;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      calls += 1;
      await emit({ type: "thread.started", thread_id: "auth-cause-thread" });
      const mission = repository.getMission(options.missionId!)!;
      const operation = repository.prepareOperation({ missionId: mission.id, stepId: options.stepId!,
        attemptId: options.attemptId!, operationKey: "completed-fixture", toolName: "fixture-read",
        safetyClass: "READ_ONLY", operationInput: { fixtureOnly: true } }, mission.fencingToken);
      repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
      repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output: { value: "preserve" } });
      if (scenario === "unknown-effect") {
        const unknown = repository.prepareOperation({ missionId: mission.id, stepId: options.stepId!,
          attemptId: options.attemptId!, operationKey: "unknown-fixture", toolName: "fixture-read",
          safetyClass: "READ_ONLY", operationInput: { fixtureOnly: true } }, mission.fencingToken);
        repository.transitionOperation(unknown.id, "DISPATCHING", mission.fencingToken);
        repository.transitionOperation(unknown.id, "UNKNOWN", mission.fencingToken);
      }
      beforeOperations = JSON.stringify(repository.listOperations(mission.id));
      if (scenario === "throws") throw new Error(errorText);
      await emit(scenario === "flattened" || scenario === "browser-idle" ? { type: "error", message: errorText }
        : { type: "error", ...(scenario === "approval-expired" ? {} : { message: "stream disconnected before completion" }),
          error: { message: errorText, ...(scenario === "approval-expired"
            ? { code: "app_server_approval_expired" } : { codex_error_info: "other" }) } });
      return { threadId: "auth-cause-thread", exitCode: 1, stderr: errorText, cancelled: false,
        executionClosed: scenario !== "close-unknown" };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "log")),
      undefined, recovery, undefined, undefined, undefined, undefined, durable);
    try {
      const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
      await manager.submitTurn(conversation.id, "Offline error fixture. No actual tools.");
      const deadline = Date.now() + 3000;
      while (manager.activeTurnCount() !== 0 && Date.now() < deadline) await Bun.sleep(5);
      expect(manager.activeTurnCount()).toBe(0);
      expect(calls).toBe(1);
      const mission = repository.latestMissionForConversation(conversation.id)!;
      expect(mission.status).toBe("WAITING_USER");
      expect(mission.recoveryCount).toBe(0);
      expect(JSON.stringify(repository.listOperations(mission.id))).toBe(beforeOperations);
      expect(durable.assessAutomaticMissionRecovery(mission.id).allowed).toBe(false);
      expect(repository.listAttempts(mission.id)).toHaveLength(1);
      expect(repository.listAttempts(mission.id)[0]?.failureClass).toBe("WORKBENCH_PROCESS_LOST");
      expect(repository.getThreadLease("auth-cause-thread")?.ownerInstanceId)
        .toBe(["unknown-effect", "close-unknown", "throws"].includes(scenario) ? "auth-cause" : null);
      const messages = database.listMessages(conversation.id);
      expect(messages.filter(message => message.eventType === "ASSISTANT")).toHaveLength(0);
      const notices = messages.filter(message => message.metadata.code === "durable_work_turn_recovery_blocked");
      expect(notices).toHaveLength(1);
      expect(notices[0]!.metadata.blindReplayAllowed).toBe(false);
      if (scenario === "approval-expired") {
        expect(notices[0]!.content).toContain("审批已超时");
        expect(notices[0]!.content).not.toContain("手动完成登录");
        expect(notices[0]!.metadata.providerFailure).toMatchObject({ code: "app_server_approval_expired" });
        expect(repository.listAttempts(mission.id)[0]?.failureSummary)
          .toBe("WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:app_server_approval_expired");
      } else if (scenario === "browser-idle") {
        expect(notices[0]!.content).toContain("网页回复等待超时");
        expect(notices[0]!.content).toContain("未检测到可识别的回复进展");
        expect(notices[0]!.content).toContain("本次任务未完成");
        expect(notices[0]!.content).not.toContain("手动完成登录");
        expect(notices[0]!.metadata.providerFailure).toMatchObject({ errorType: "TIMEOUT_ERROR" });
        expect(notices[0]!.content).toContain(errorText);
      } else if (scenario !== "transport") {
        expect(notices[0]!.content).toContain("手动完成登录");
        expect(notices[0]!.content).toContain("登录完成后仍须核对");
        expect(notices[0]!.content).toContain(auth);
        expect(notices[0]!.metadata.providerFailure).toMatchObject({
          code: "chatgpt_authentication_required", errorType: "MODEL_AUTH_ERROR",
        });
        expect(repository.listAttempts(mission.id)[0]?.failureSummary)
          .toBe("WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:chatgpt_authentication_required");
      } else {
        expect(notices[0]!.content).not.toContain("手动完成登录");
        expect(notices[0]!.content).toContain("本次任务未完成");
        expect(notices[0]!.content).toContain("核对原任务状态和未结算副作用");
        expect(notices[0]!.metadata.providerFailure).toMatchObject({ errorType: "NETWORK_ERROR" });
      }
      expect(notices[0]!.content).not.toContain("A durable WORK Turn");
      expect(JSON.stringify(notices)).not.toContain("fixture-secret");
      expect(readFileSync(join(root, "log"), "utf8")).not.toContain("fixture-secret");
      expect(repository.listRecoveryEvents(mission.id).some(event => event.eventType === "RECOVERY_PLAN_CREATED")).toBe(false);
    } finally {
      database.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes("auth-cause-")) throw new Error("Unsafe fixture cleanup");
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("handoff status is Chinese and does not claim task completion", () => {
  // Exercise the actual status-producing method, not a second agent/model loop.
  // All scheduling/database/runner boundaries are local stubs.
  const notices: Array<{ content: string; code: string; metadata: Record<string, unknown> }> = [];
  let executions = 0;
  let artifactChecks = 0;
  const conversation = { id: "language-fixture", codexThreadId: "existing-thread" };
  const receiver = {
    active: undefined,
    nativeArtifactForContinuation() { artifactChecks++; return null; },
    database: { updateConversation() {} },
    scheduleContinuation(_conversation: unknown, _context: unknown, callback: () => void) { callback(); },
    publishStatus(_id: string, content: string, code: string, metadata: Record<string, unknown>) {
      notices.push({ content, code, metadata });
    },
    async executeTurn() { executions++; },
    logger: { write() {} },
  };
  (ConversationManager.prototype as any).handlePreparedCodexAgentLoopHandoff.call(receiver,
    conversation, "previous-run", "fixture-mission", {
      handoff: { operationIds: ["completed-operation"], traceId: "fixture-trace" },
      outcome: { action: "RESUME", prompt: "structural fixture", turnOrdinal: 1,
        context: { attempt: { id: "attempt", codexThreadId: "existing-thread" }, step: { id: "step" } },
        progress: { totalHandoffs: 0, mode: "fixture", noProgressHandoffStreak: 0, progressReset: false,
          lastMeaningfulProgressAt: "fixture", lastMeaningfulProgressSequence: 1, progressAgeMs: 0 } },
    });
  expect(notices).toHaveLength(1);
  expect(notices[0]!.code).toBe("mission_agent_loop_handoff");
  expect(notices[0]!.content).toBe("正在根据已确认完成的工具结果继续任务；这不表示任务已经完成。");
  expect(notices[0]!.metadata.operationCount).toBe(1);
  expect(artifactChecks).toBe(1);
  expect(executions).toBe(1);
});


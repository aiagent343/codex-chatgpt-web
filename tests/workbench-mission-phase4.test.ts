import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRepository } from "../src/workbench/mission/repository";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { classifyMissionFailure, componentRecoveryBackoffMs } from "../src/workbench/mission/phase4-recovery";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function closeDatabaseAfterWindowsLock(database: WorkbenchDatabase): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      database.close();
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 4) await Bun.sleep(25);
    }
  }
  throw lastError;
}

function fixture(options: { componentBudget?: number; overallBudget?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cww-phase4-")); roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "owner-a", leaseMs: 60_000 });
  const context = postTool.createTurnMission({ conversationId: conversation.id, title: "phase4", goal: "recover",
    threadId: "019ff000-0000-7000-8000-000000000004" });
  const journal = new MissionJournalFlusher(database, join(root, "mission.jsonl"));
  const recovery = new MissionRecoveryCoordinator(repository, journal, {
    instanceId: "owner-a", leaseMs: 60_000, sleep: async () => {}, ...options,
  });
  return { root, database, conversation, repository, postTool, context, journal, recovery };
}

function completeTool(value: ReturnType<typeof fixture>, key = "write", safetyClass: "READ_ONLY" | "VERIFIABLE_SIDE_EFFECT" = "VERIFIABLE_SIDE_EFFECT") {
  let operation = value.repository.prepareOperation({ missionId: value.context.mission.id, stepId: value.context.step.id,
    attemptId: value.context.attempt.id, operationKey: key, toolName: "shell_command", safetyClass,
    operationInput: { command: safetyClass === "READ_ONLY" ? "Get-Date" : "Set-Content result.txt once" } }, value.context.mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHING", value.context.mission.fencingToken);
  operation = value.repository.transitionOperation(operation.id, "DISPATCHED", value.context.mission.fencingToken);
  return value.repository.transitionOperation(operation.id, "COMPLETED", value.context.mission.fencingToken, { output: "done" });
}

describe("Mission Runtime Phase 4 process recovery", () => {
  test("failure domains remain structured and backoff is bounded with deterministic jitter", () => {
    expect(classifyMissionFailure(new Error("browser helper exited unexpectedly"))).toBe("BROWSER_WORKER_CRASH");
    expect(classifyMissionFailure(new Error("browser page crashed"))).toBe("BROWSER_PAGE_CRASH");
    expect(classifyMissionFailure(new Error("Selected model is at capacity"))).toBe("EXTERNAL_MODEL_CAPACITY");
    expect(classifyMissionFailure({ code: "external_model_capacity", message: "provider request failed" }))
      .toBe("EXTERNAL_MODEL_CAPACITY");
    expect(classifyMissionFailure(new Error("codex child exited 1"))).toBe("CODEX_CHILD_CRASH");
    expect(classifyMissionFailure(new Error("Codex ran out of room in the model's context window. Start a new thread.")))
      .toBe("CONTEXT_WINDOW_EXHAUSTED");
    expect(classifyMissionFailure(new Error("page.goto: net::ERR_CONNECTION_TIMED_OUT at https://chatgpt.com/?temporary-chat=true")))
      .toBe("BROWSER_NAVIGATION_TIMEOUT");
    expect(classifyMissionFailure(new Error("ChatGPT composer did not preserve the complete prompt")))
      .toBe("PROMPT_INTEGRITY_FAILURE");
    expect(classifyMissionFailure(new Error("ChatGPT login expired; sign in again"))).toBe("AUTH_SESSION_INVALID");
    expect(classifyMissionFailure(new Error("ChatGPT composer was not ready"))).toBe("COMPOSER_NOT_READY");
    expect(classifyMissionFailure(new Error(
      "stream disconnected before completion: [native_tool_relay_pre_dispatch_validator_rejected] no tool was dispatched",
    ))).toBe("NATIVE_TOOL_PREFLIGHT_FAILURE");
    expect(classifyMissionFailure(new Error(
      "App Server execution requires durable Mission, Step, and Attempt lineage",
    ))).toBe("NATIVE_TOOL_PREFLIGHT_FAILURE");
    const first = componentRecoveryBackoffMs("CODEX_CHILD_CRASH", 1, "mission");
    expect(first).toBe(componentRecoveryBackoffMs("CODEX_CHILD_CRASH", 1, "mission"));
    expect(componentRecoveryBackoffMs("CODEX_CHILD_CRASH", 30, "mission")).toBeLessThanOrEqual(33_000);
  });

  test("browser page, worker, and process recovery recreate only the component after completed tools", async () => {
    for (const [domain, expected] of [["BROWSER_PAGE_CRASH", "browser-page"], ["BROWSER_WORKER_CRASH", "browser-worker"],
      ["BROWSER_PROCESS_CRASH", "browser-process"]] as const) {
      const value = fixture();
      const operation = completeTool(value, domain);
      value.postTool.markActiveAttemptFailure(value.context.mission.id, domain, "crashed");
      const plan = value.recovery.planComponentFailure(value.context.mission.id, domain, "crashed");
      expect(plan.completedOperations).toEqual([operation.id]);
      expect(plan.component).toBe(expected);
      let calls = 0;
      const result = await value.recovery.execute(plan, {
        recreateBrowserPage: () => { calls += 1; }, recreateBrowserWorker: () => { calls += 1; },
        restartBrowserProcess: () => { calls += 1; },
      });
      expect(result.status).toBe("RECOVERED");
      expect(calls).toBe(1);
      expect(value.repository.getOperation(operation.id)?.status).toBe("COMPLETED");
      await closeDatabaseAfterWindowsLock(value.database);
    }
  });

  test("Codex child crash before a tool resumes the real thread with a new Attempt", async () => {
    const value = fixture();
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "CODEX_CHILD_CRASH", "child exited");
    const plan = value.recovery.planComponentFailure(value.context.mission.id, "CODEX_CHILD_CRASH", "child exited");
    expect(plan.component).toBe("codex-child");
    const mission = value.repository.getMission(value.context.mission.id)!;
    if (mission.status === "RUNNING") value.repository.transitionMission(mission.id, "RECOVERING", mission.fencingToken);
    const resumed = value.postTool.resumeAfterComponentFailure(mission.id, "CODEX_CHILD_CRASH");
    expect(resumed?.context.attempt.codexThreadId).toBe("019ff000-0000-7000-8000-000000000004");
    expect(resumed?.prompt).toContain("Native Codex thread history remains the task context");
    expect(resumed?.prompt).toContain('"totalOperations":0');
    value.database.close();
  });

  test("Codex child crash after a completed side effect never reopens it", async () => {
    const value = fixture();
    const completed = completeTool(value);
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "CODEX_CHILD_CRASH", "child exited");
    value.recovery.planComponentFailure(value.context.mission.id, "CODEX_CHILD_CRASH", "child exited");
    let mission = value.repository.getMission(value.context.mission.id)!;
    if (mission.status === "RUNNING") mission = value.repository.transitionMission(mission.id, "RECOVERING", mission.fencingToken);
    const resumed = value.postTool.resumeAfterComponentFailure(mission.id, "CODEX_CHILD_CRASH");
    expect(resumed?.prompt).toContain(completed.id);
    expect(value.repository.getOperation(completed.id)?.status).toBe("COMPLETED");
    expect(value.repository.listOperations(mission.id)).toHaveLength(1);
    value.database.close();
  });

  test("component recovery resumes RUNNING with an accurate durable recovery count", () => {
    const value = fixture();
    completeTool(value, "counted-read", "READ_ONLY");
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "TRANSPORT_DISCONNECT", "lost");
    value.recovery.planComponentFailure(value.context.mission.id, "TRANSPORT_DISCONNECT", "lost");
    expect(value.repository.getMission(value.context.mission.id)?.recoveryCount).toBe(1);

    const resumed = value.postTool.resumeAfterComponentFailure(value.context.mission.id, "TRANSPORT_DISCONNECT");
    expect(resumed).not.toBeNull();
    expect(resumed?.context.mission.status).toBe("RUNNING");
    expect(resumed?.context.step.status).toBe("RUNNING");
    expect(resumed?.context.attempt.codexThreadId).toBe(value.context.attempt.codexThreadId);
    value.database.close();
  });

  test("component recovery prompt carries bounded identities instead of duplicating durable Tool Results", () => {
    const value = fixture();
    const output = "x".repeat(64 * 1024);
    const operationIds: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      let operation = value.repository.prepareOperation({ missionId: value.context.mission.id, stepId: value.context.step.id,
        attemptId: value.context.attempt.id, operationKey: `large-read-${index}`, toolName: "shell_command", safetyClass: "READ_ONLY",
        operationInput: { command: `Get-Content file-${index}.txt` } }, value.context.mission.fencingToken);
      operation = value.repository.transitionOperation(operation.id, "DISPATCHING", value.context.mission.fencingToken);
      operation = value.repository.transitionOperation(operation.id, "DISPATCHED", value.context.mission.fencingToken);
      operation = value.repository.transitionOperation(operation.id, "COMPLETED", value.context.mission.fencingToken,
        { output: `${index}:${output}` });
      operationIds.push(operation.id);
    }
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "TRANSPORT_DISCONNECT", "lost");
    value.recovery.planComponentFailure(value.context.mission.id, "TRANSPORT_DISCONNECT", "lost");

    const resumed = value.postTool.resumeAfterComponentFailure(value.context.mission.id, "TRANSPORT_DISCONNECT");
    expect(resumed).not.toBeNull();
    const match = resumed!.prompt.match(/<continuation_recovery_envelope>(.*)<\/continuation_recovery_envelope>/s);
    expect(match).not.toBeNull();
    const envelope = JSON.parse(match![1]) as { terminalOperationIdentities: Array<{ operationId: string }> };
    expect(envelope.terminalOperationIdentities).toHaveLength(12);
    expect(envelope.terminalOperationIdentities.map(operation => operation.operationId)).toEqual(operationIds);
    expect(resumed!.prompt.length).toBeLessThan(32 * 1024);
    expect(resumed!.prompt).not.toContain(output);
    expect(resumed!.prompt).toContain(operationIds[0]);
    expect(resumed!.prompt).toContain(operationIds.at(-1)!);
    value.database.close();
  });

  test("safe interrupted operation is retryable but unknown non-idempotent enters WAITING_USER", () => {
    const safe = fixture();
    let read = safe.repository.prepareOperation({ missionId: safe.context.mission.id, stepId: safe.context.step.id,
      attemptId: safe.context.attempt.id, operationKey: "read", toolName: "shell_command", safetyClass: "READ_ONLY",
      operationInput: { command: "Get-Date" } }, safe.context.mission.fencingToken);
    read = safe.repository.transitionOperation(read.id, "DISPATCHING", safe.context.mission.fencingToken);
    safe.postTool.failSafeInFlightOperations(safe.context.mission.id);
    const safePlan = safe.recovery.planComponentFailure(safe.context.mission.id, "CODEX_CHILD_CRASH", "exit");
    expect(safePlan.retryableOperations).toEqual([read.id]);
    expect(safePlan.recoveryAction).toBe("RESUME_CODEX");
    safe.database.close();

    const unsafe = fixture();
    let send = unsafe.repository.prepareOperation({ missionId: unsafe.context.mission.id, stepId: unsafe.context.step.id,
      attemptId: unsafe.context.attempt.id, operationKey: "send", toolName: "send_email", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT",
      operationInput: { to: "test@example.invalid" } }, unsafe.context.mission.fencingToken);
    send = unsafe.repository.transitionOperation(send.id, "DISPATCHING", unsafe.context.mission.fencingToken);
    send = unsafe.repository.transitionOperation(send.id, "DISPATCHED", unsafe.context.mission.fencingToken);
    const unsafePlan = unsafe.recovery.planComponentFailure(unsafe.context.mission.id, "CODEX_CHILD_CRASH", "exit");
    expect(unsafePlan.unknownOperations).toEqual([send.id]);
    expect(unsafe.repository.getMission(unsafe.context.mission.id)?.status).toBe("WAITING_USER");
    unsafe.database.close();
  });

  test("explicit user stop settles a durable Mission without dispatching prepared work", () => {
    const value = fixture();
    const prepared = value.repository.prepareOperation({ missionId: value.context.mission.id,
      stepId: value.context.step.id, attemptId: value.context.attempt.id, operationKey: "prepared-read",
      toolName: "shell_command", safetyClass: "READ_ONLY", operationInput: { command: "Get-Date" } },
    value.context.mission.fencingToken);
    const settled = value.postTool.cancelConversationMissions(value.conversation.id);
    expect(settled.cancelledMissionIds).toEqual([value.context.mission.id]);
    expect(settled.waitingUserMissionIds).toEqual([]);
    expect(value.repository.getOperation(prepared.id)?.status).toBe("CANCELLED");
    expect(value.repository.listAttempts(value.context.mission.id).at(-1)?.status).toBe("INTERRUPTED");
    expect(value.repository.listSteps(value.context.mission.id).at(-1)?.status).toBe("CANCELLED");
    expect(value.repository.getMission(value.context.mission.id)?.status).toBe("CANCELLED");
    expect(value.repository.recoveryHealth().activeMissions).toBe(0);
    value.database.close();
  });

  test("explicit user stop preserves an uncertain side effect behind WAITING_USER", () => {
    const value = fixture();
    let operation = value.repository.prepareOperation({ missionId: value.context.mission.id,
      stepId: value.context.step.id, attemptId: value.context.attempt.id, operationKey: "possible-send",
      toolName: "send_email", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT",
      operationInput: { to: "test@example.invalid" } }, value.context.mission.fencingToken);
    operation = value.repository.transitionOperation(operation.id, "DISPATCHING", value.context.mission.fencingToken);
    operation = value.repository.transitionOperation(operation.id, "DISPATCHED", value.context.mission.fencingToken);
    const settled = value.postTool.cancelConversationMissions(value.conversation.id);
    expect(settled.cancelledMissionIds).toEqual([]);
    expect(settled.waitingUserMissionIds).toEqual([value.context.mission.id]);
    expect(value.repository.getOperation(operation.id)?.status).toBe("UNKNOWN");
    expect(value.repository.listAttempts(value.context.mission.id).at(-1)?.status).toBe("INTERRUPTED");
    expect(value.repository.listSteps(value.context.mission.id).at(-1)?.status).toBe("WAITING_USER");
    expect(value.repository.getMission(value.context.mission.id)?.status).toBe("WAITING_USER");
    value.database.close();
  });

  test("expired lease takeover fences every stale owner mutation", () => {
    const value = fixture();
    const old = value.repository.getMission(value.context.mission.id)!;
    const takeoverAt = new Date(Date.now() + 120_000);
    const next = value.repository.takeoverExpiredMission(old.id, "owner-b", 60_000, takeoverAt);
    expect(next.fencingToken).toBe(old.fencingToken + 1);
    const staleWrites = [
      () => value.repository.transitionMission(old.id, "RECOVERING", old.fencingToken),
      () => value.repository.checkpoint({ missionId: old.id, eventType: "MISSION_STATE_CHANGE", state: {} }, old.fencingToken),
      () => value.repository.bindAttemptRuntime(value.context.attempt.id, old.fencingToken, { browserTurnId: "stale" }),
    ];
    let successful = 0;
    for (const write of staleWrites) { try { write(); successful += 1; } catch (error) { expect(error).toMatchObject({ code: "fencing_conflict" }); } }
    expect(successful).toBe(0);
    value.database.close();
  });

  test("component and overall circuit breaker stop repeated restart loops", async () => {
    const value = fixture({ componentBudget: 2, overallBudget: 3 });
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "PROVIDER_PROCESS_LOST", "lost");
    const plan = value.recovery.planComponentFailure(value.context.mission.id, "PROVIDER_PROCESS_LOST", "lost");
    let restarts = 0;
    const result = await value.recovery.execute(plan, { restartProvider: () => { restarts += 1; throw new Error("start failed"); } });
    expect(result.status).toBe("TERMINAL");
    expect(restarts).toBe(2);
    expect(value.repository.getMission(value.context.mission.id)?.status).toBe("FAILED_TERMINAL");
    expect(value.repository.listRecoveryEvents(value.context.mission.id).some(event => event.eventType === "MISSION_RECOVERY_EXHAUSTED")).toBe(true);
    value.database.close();
  });

  test("post-tool resume inherits the durable thread across browser-only continuation attempts", () => {
    const value = fixture();
    const completed = completeTool(value, "committed-read", "READ_ONLY");
    const first = value.postTool.startRecovery(value.context, {
      errorClass: "temporary_generation", previousBrowserTurnId: "browser-original",
      newBrowserTurnId: "browser-recovery-1", modelRoute: "gpt-5.6-sol", effort: "high",
      originalDecisionContextHash: "decision",
    });
    value.postTool.finishRecovery(first, false);
    const second = value.postTool.startRecovery(value.context, {
      errorClass: "temporary_generation", previousBrowserTurnId: "browser-recovery-1",
      newBrowserTurnId: "browser-recovery-2", modelRoute: "gpt-5.6-sol", effort: "high",
      originalDecisionContextHash: "decision",
    });
    value.postTool.finishRecovery(second, false);
    value.postTool.markRecoveryExhausted(value.context, "temporary_generation");

    const resumed = value.postTool.resumeAfterComponentFailure(value.context.mission.id,
      "browser continuation lost after committed Tool Result");
    expect(resumed).not.toBeNull();
    expect(resumed?.context.mission.id).toBe(value.context.mission.id);
    expect(resumed?.context.attempt.codexThreadId).toBe(value.context.attempt.codexThreadId);
    expect(resumed?.prompt).not.toContain('"toolResultCommitted":true');
    expect(resumed?.prompt).toContain('"terminalOperations":1');
    expect(resumed?.prompt).toContain(`"operationId":"${completed.id}"`);
    expect(resumed?.prompt).toContain('"recoveryReason":"browser continuation lost after committed Tool Result"');
    expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(1);
    const completedCheckpoint = value.repository.listCheckpoints(value.context.mission.id)
      .findLast(checkpoint => checkpoint.eventType === "TOOL_COMPLETED");
    expect(completedCheckpoint?.state).toMatchObject({ toolResultCommitted: true, authoritative: true });
    value.database.close();
  });

  test("transport recovery switches distinct strategies instead of repeating a declined plan", async () => {
    const value = fixture();
    const completed = completeTool(value, "strategy-read", "READ_ONLY");
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "TRANSPORT_DISCONNECT", "lost");
    const plan = value.recovery.planComponentFailure(value.context.mission.id, "TRANSPORT_DISCONNECT", "lost");
    const result = await value.recovery.execute(plan, {
      recreateBrowserPage: () => false,
      restartBrowserProcess: () => false,
      restartProvider: () => true,
    });
    expect(result.status).toBe("RECOVERED");
    const started = value.repository.listRecoveryEvents(value.context.mission.id)
      .filter(event => event.eventType === "COMPONENT_RESTART_STARTED")
      .map(event => (event.plan as any).recoveryStrategy);
    expect(started).toEqual(["RECREATE_BROWSER_TURN", "RESTART_BROWSER_COMPONENT", "RESTART_PROVIDER_COMPONENT"]);
    expect(new Set(started).size).toBe(3);
    expect(value.repository.listRecoveryEvents(value.context.mission.id)
      .some(event => event.eventType === "MISSION_RECOVERY_EXHAUSTED")).toBe(false);
    expect(value.repository.getOperation(completed.id)?.status).toBe("COMPLETED");
    expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(1);
    value.database.close();
  });

  test("browser node availability failures escalate through failover-safe transport strategies", async () => {
    const value = fixture();
    const completed = completeTool(value, "browser-node-read", "READ_ONLY");
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "BROWSER_NAVIGATION_TIMEOUT", "temporary-chat navigation timed out");
    const plan = value.recovery.planComponentFailure(value.context.mission.id, "BROWSER_NAVIGATION_TIMEOUT", "temporary-chat navigation timed out");
    const result = await value.recovery.execute(plan, {
      recreateBrowserPage: () => false,
      restartBrowserProcess: () => false,
      restartProvider: () => true,
    });
    expect(result.status).toBe("RECOVERED");
    const started = value.repository.listRecoveryEvents(value.context.mission.id)
      .filter(event => event.eventType === "COMPONENT_RESTART_STARTED")
      .map(event => (event.plan as any).recoveryStrategy);
    expect(started).toEqual(["RECREATE_BROWSER_TURN", "RESTART_BROWSER_COMPONENT", "RESTART_PROVIDER_COMPONENT"]);
    expect(value.repository.getOperation(completed.id)?.status).toBe("COMPLETED");
    value.database.close();
  });

  test("native context-window exhaustion is not retried as a component restart loop", () => {
    const value = fixture();
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "CONTEXT_WINDOW_EXHAUSTED",
      "Codex ran out of room in the model's context window");
    const plan = value.recovery.planComponentFailure(value.context.mission.id, "CONTEXT_WINDOW_EXHAUSTED",
      "Codex ran out of room in the model's context window");
    expect(plan.recommendedAction).toBe("TERMINAL");
    expect(plan.recoveryAction).toBe("TERMINAL");
    expect(plan.recoveryStrategy).toBeUndefined();
    expect(value.repository.getMission(value.context.mission.id)?.status).toBe("FAILED_TERMINAL");
    expect(value.repository.listRecoveryEvents(value.context.mission.id)
      .filter(event => event.eventType === "COMPONENT_RESTART_STARTED")).toHaveLength(0);
    value.database.close();
  });

  test("authentication loss enters durable WAITING_USER instead of invisible recovery", () => {
    const value = fixture();
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "AUTH_SESSION_INVALID", "ChatGPT login expired");
    const plan = value.recovery.planComponentFailure(value.context.mission.id, "AUTH_SESSION_INVALID", "ChatGPT login expired");
    expect(plan.recommendedAction).toBe("WAITING_USER");
    expect(plan.recoveryAction).toBe("WAITING_USER");
    expect(value.repository.getMission(value.context.mission.id)?.status).toBe("WAITING_USER");
    expect(value.repository.listRecoveryEvents(value.context.mission.id)
      .map(event => event.eventType)).toContain("MISSION_RECOVERY_WAITING_USER");
    value.database.close();
  });

  test("wrapped Temporary Chat authentication failure never becomes transport recovery", async () => {
    const message = 'App Server turn did not complete safely (failed): {"message":"stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out","codexErrorInfo":"other","additionalDetails":null}';
    expect(classifyMissionFailure(new Error(message))).toBe("AUTH_SESSION_INVALID");
    expect(classifyMissionFailure({ code: "chatgpt_authentication_required", message: "stream disconnected" }))
      .toBe("AUTH_SESSION_INVALID");
    expect(classifyMissionFailure(new Error("The Temporary Chat page is signed out"))).toBe("AUTH_SESSION_INVALID");
    expect(classifyMissionFailure(new Error("stream disconnected before completion"))).toBe("TRANSPORT_DISCONNECT");
    expect(classifyMissionFailure(new Error("stream disconnected: no visible composer is present"))).toBe("TRANSPORT_DISCONNECT");
    const value = fixture();
    try {
      const operation = completeTool(value, "read-before-auth-error", "READ_ONLY");
      const domain = classifyMissionFailure(new Error(message));
      value.postTool.markActiveAttemptFailure(value.context.mission.id, domain, message);
      const plan = value.recovery.planComponentFailure(value.context.mission.id, domain, message);
      expect(plan.recommendedAction).toBe("WAITING_USER");
      let calls = 0;
      await value.recovery.execute(plan, {
        recreateBrowserPage: () => { calls += 1; return true; },
        restartBrowserProcess: () => { calls += 1; return true; },
        restartProvider: () => { calls += 1; return true; },
      });
      expect(calls).toBe(0);
      expect(value.repository.getMission(value.context.mission.id)?.status).toBe("WAITING_USER");
      expect(value.repository.getOperation(operation.id)?.status).toBe("COMPLETED");
      expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(1);
    } finally { value.database.close(); }
  });

  test("browser and Provider recovery preserve the same Mission thread and committed result", async () => {
    for (const domain of ["BROWSER_PROCESS_CRASH", "PROVIDER_PROCESS_LOST"] as const) {
      const value = fixture();
      const completed = completeTool(value, `${domain}-read`, "READ_ONLY");
      value.postTool.markActiveAttemptFailure(value.context.mission.id, domain, domain);
      const plan = value.recovery.planComponentFailure(value.context.mission.id, domain, domain);
      let resumedThread: string | null | undefined;
      const resume = () => {
        const resumed = value.postTool.resumeAfterComponentFailure(value.context.mission.id, domain);
        resumedThread = resumed?.context.attempt.codexThreadId;
        return Boolean(resumed);
      };
      const result = await value.recovery.execute(plan, {
        restartBrowserProcess: resume, restartProvider: resume,
      });
      expect(result.status).toBe("RECOVERED");
      expect(resumedThread).toBe(value.context.attempt.codexThreadId);
      expect(value.repository.getOperation(completed.id)?.status).toBe("COMPLETED");
      expect(value.repository.listOperations(value.context.mission.id)).toHaveLength(1);
      value.database.close();
    }
  });

  test("recovery journal remains transactional and flushes all component events", async () => {
    const value = fixture(); completeTool(value, "read", "READ_ONLY");
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "WORKBENCH_PROCESS_LOST", "restart");
    const plan = value.recovery.planComponentFailure(value.context.mission.id, "WORKBENCH_PROCESS_LOST", "restart");
    await value.recovery.execute(plan, { resumeWorkbench: () => true });
    expect(value.journal.flush().pendingRecords).toBe(0);
    expect(value.database.integrityCheck()).toBe("ok");
    expect(value.repository.listRecoveryEvents(value.context.mission.id).map(event => event.eventType)).toContain("MISSION_RECOVERY_SUCCEEDED");
    value.database.close();
  });

  test("startup recovery safely reconciles legacy dispatched tool_search", () => {
    const value = fixture();
    const mission = value.repository.getMission(value.context.mission.id)!;
    const operation = value.repository.prepareOperation({ missionId: mission.id, stepId: value.context.step.id,
      attemptId: value.context.attempt.id, operationKey: "legacy-search", toolName: "tool_search",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { query: "mission verifier" } }, mission.fencingToken);
    value.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
    value.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
    const scan = value.recovery.scan(new Date(Date.now() + 120_000));
    expect(scan.plans).toHaveLength(1);
    expect(value.repository.getOperation(operation.id)?.status).toBe("CANCELLED");
    expect(scan.plans[0]?.unknownOperations).toEqual([]);
    expect(scan.plans[0]?.recommendedAction).toBe("RESUME_SAFE");
    value.database.close();
  });

  test("all Phase 4 failure domains generate the documented recovery ladder", () => {
    const domains = [
      "BROWSER_PAGE_CRASH", "BROWSER_WORKER_CRASH", "BROWSER_PROCESS_CRASH", "CODEX_CHILD_CRASH",
      "PROVIDER_PROCESS_LOST", "WORKBENCH_PROCESS_LOST", "TRANSPORT_DISCONNECT", "COMPONENT_START_FAILURE",
      "LEASE_EXPIRED", "EXTERNAL_MODEL_CAPACITY", "MODEL_STALL",
      "BROWSER_NAVIGATION_TIMEOUT", "CHATGPT_NETWORK_UNREACHABLE", "AUTH_SESSION_INVALID", "COMPOSER_NOT_READY",
      "GENERATION_TRANSIENT", "PROMPT_INTEGRITY_FAILURE", "CONTEXT_WINDOW_EXHAUSTED",
    ] as const;
    for (const domain of domains) {
      const value = fixture();
      value.postTool.markActiveAttemptFailure(value.context.mission.id, domain, domain);
      const plan = value.recovery.planComponentFailure(value.context.mission.id, domain, domain);
      expect(plan.failureDomain).toBe(domain);
      if (plan.recoveryLevel === undefined) {
        expect(plan.recommendedAction).toBe("TERMINAL");
      } else {
        expect(plan.recoveryLevel).toBeGreaterThanOrEqual(1);
        expect(plan.recoveryLevel).toBeLessThanOrEqual(6);
      }
      expect(plan.fencingToken).toBe(value.repository.getMission(value.context.mission.id)?.fencingToken);
      value.database.close();
    }
  });

  test("multiple sequential component failures preserve one Mission owner", async () => {
    const value = fixture();
    const completed = completeTool(value);
    for (const domain of ["BROWSER_PAGE_CRASH", "CODEX_CHILD_CRASH", "PROVIDER_PROCESS_LOST"] as const) {
      const plan = value.recovery.planComponentFailure(value.context.mission.id, domain, domain);
      const hooks = {
        recreateBrowserPage: () => true, resumeCodex: () => true, restartProvider: () => true,
      };
      expect((await value.recovery.execute(plan, hooks)).status).toBe("RECOVERED");
      expect(value.repository.getOperation(completed.id)?.status).toBe("COMPLETED");
    }
    expect(value.repository.getMission(value.context.mission.id)?.ownerInstanceId).toBe("owner-a");
    expect(value.repository.getMission(value.context.mission.id)?.recoveryCount).toBe(3);
    expect(value.repository.recoveryHealth().orphanAttempts).toBe(0);
    value.database.close();
  });

  test("live current-owner RECOVERING missions with a safe resume plan are reconciled", () => {
    const value = fixture();
    const operation = value.repository.prepareOperation({ missionId: value.context.mission.id, stepId: value.context.step.id,
      attemptId: value.context.attempt.id, operationKey: "prepared-read", toolName: "shell_command",
      safetyClass: "READ_ONLY", operationInput: { command: "Get-Date" } }, value.context.mission.fencingToken);
    value.postTool.markActiveAttemptFailure(value.context.mission.id, "TRANSPORT_DISCONNECT", "lost after prepare");
    const plan = value.recovery.planComponentFailure(value.context.mission.id, "TRANSPORT_DISCONNECT", "lost after prepare");
    expect(plan.retryableOperations).toEqual([operation.id]);
    expect(value.repository.getMission(value.context.mission.id)?.status).toBe("RECOVERING");

    const scan = value.recovery.scan(new Date());
    expect(scan.skippedLiveLeases).toEqual([]);
    expect(scan.plans.map(candidate => candidate.missionId)).toContain(value.context.mission.id);
    expect(scan.plans.find(candidate => candidate.missionId === value.context.mission.id)?.recommendedAction)
      .toBe("RESUME_SAFE");
    value.database.close();
  });

  test("startup reconciliation preserves a prepared non-idempotent operation and awaits user decision", () => {
    const value = fixture();
    const mission = value.repository.getMission(value.context.mission.id)!;
    const operation = value.repository.prepareOperation({ missionId: mission.id, stepId: value.context.step.id,
      attemptId: value.context.attempt.id, operationKey: "prepared-send", toolName: "send_email",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { to: "test@example.invalid" } }, mission.fencingToken);

    const scan = value.recovery.scan(new Date(Date.now() + 120_000));
    const plan = scan.plans.find(candidate => candidate.missionId === mission.id)!;
    const reconciled = value.repository.getMission(mission.id)!;
    const preserved = value.repository.getOperation(operation.id)!;

    expect(plan.recommendedAction).toBe("WAITING_USER");
    expect(plan.reconciliationReason).toBe("NON_IDEMPOTENT_OPERATION_REQUIRES_USER_DECISION");
    expect(plan.unknownOperations).toEqual([operation.id]);
    expect(reconciled.status).toBe("WAITING_USER");
    expect(preserved.status).toBe("PREPARED");
    expect(preserved.dispatchStartedAt).toBeNull();
    expect(value.repository.listOperations(mission.id)).toHaveLength(1);
    expect(value.repository.listRecoveryEvents(mission.id).map(event => event.eventType))
      .toContain("NON_IDEMPOTENT_OPERATION_REQUIRES_USER_DECISION");
    expect(value.recovery.activeRecoveryCount()).toBe(0);
    value.database.close();
  });

  test("a legacy live RECOVERING safe plan is converged before it can resume a prepared non-idempotent operation", () => {
    const value = fixture();
    const mission = value.repository.getMission(value.context.mission.id)!;
    const operation = value.repository.prepareOperation({ missionId: mission.id, stepId: value.context.step.id,
      attemptId: value.context.attempt.id, operationKey: "legacy-prepared-send", toolName: "send_email",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { to: "test@example.invalid" } }, mission.fencingToken);
    value.repository.transitionMission(mission.id, "RECOVERING", mission.fencingToken);
    value.repository.recordRecoveryEvent(mission.id, mission.fencingToken, "RECOVERY_PLAN_CREATED", {
      missionId: mission.id, recommendedAction: "RESUME_SAFE", retryableOperations: [operation.id],
    });

    const scan = value.recovery.scan(new Date());
    const plan = scan.plans.find(candidate => candidate.missionId === mission.id)!;
    expect(plan.recommendedAction).toBe("WAITING_USER");
    expect(value.repository.getMission(mission.id)?.status).toBe("WAITING_USER");
    expect(value.repository.getOperation(operation.id)?.status).toBe("PREPARED");
    expect(value.repository.getOperation(operation.id)?.dispatchStartedAt).toBeNull();
    value.database.close();
  });
});

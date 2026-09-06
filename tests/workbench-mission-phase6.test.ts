import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import { missionPublicState, missionResumePhase, missionUiStatus } from "../src/workbench/mission/control";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import type { VerificationResult } from "../src/workbench/mission/acceptance";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import type { CodexParsedRequest } from "../src/types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function fixture(goal = "phase6") {
  const root = mkdtempSync(join(tmpdir(), "zlp-phase6-")); roots.push(root);
  const database = new WorkbenchDatabase(":memory:");
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const runtime = new PostToolRecoveryCoordinator(repository, { instanceId: "phase6-owner", leaseMs: 60_000 });
  const context = runtime.createTurnMission({ conversationId: conversation.id, title: goal, goal, cwd: root,
    threadId: "thread-phase6" });
  return { root, database, conversation, repository, runtime, context };
}

function pause(item: ReturnType<typeof fixture>, phase = missionResumePhase(item.repository, item.repository.getMission(item.context.mission.id)!)) {
  const mission = item.repository.getMission(item.context.mission.id)!;
  item.repository.requestPause(mission.id, mission.fencingToken, phase);
  return item.repository.commitPause(mission.id, mission.fencingToken);
}

function parsed(input: unknown[] = []): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: { messages: [], tools: [] },
    _rawBody: { model: "gpt-5.6-sol",
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread-phase6", turn_id: "turn-phase6" }) },
      input },
  } as unknown as CodexParsedRequest;
}

function tool(command: string, callId: string): BrokerToolRequest {
  return { callId, wireName: "shell_command", freeform: false, arguments: { command } };
}

describe("Mission Runtime Phase 6 durable control and UI", () => {
  test("maps RUNNING, RECOVERING, VERIFYING, REPAIRING, WAITING_USER, COMPLETED, and FAILED", () => {
    const running = fixture();
    expect(missionUiStatus(running.repository, running.repository.getMission(running.context.mission.id)!)).toBe("RUNNING");
    const repairAttempt = running.repository.createAttempt({ missionId: running.context.mission.id,
      stepId: running.context.step.id, component: "verify-gap-repair" }, running.context.mission.fencingToken);
    running.repository.transitionAttempt(repairAttempt.id, "STARTED", running.context.mission.fencingToken);
    running.repository.transitionAttempt(repairAttempt.id, "ACTIVE", running.context.mission.fencingToken);
    expect(missionUiStatus(running.repository, running.repository.getMission(running.context.mission.id)!)).toBe("REPAIRING");

    const recovering = fixture();
    recovering.repository.transitionMission(recovering.context.mission.id, "RECOVERING", recovering.context.mission.fencingToken);
    expect(missionUiStatus(recovering.repository, recovering.repository.getMission(recovering.context.mission.id)!)).toBe("RECOVERING");
    const verifying = fixture(); verifying.runtime.beginVerification(verifying.context.mission.id, "candidate");
    expect(missionUiStatus(verifying.repository, verifying.repository.getMission(verifying.context.mission.id)!)).toBe("VERIFYING");
    const waiting = fixture(); let wm = waiting.repository.getMission(waiting.context.mission.id)!;
    waiting.repository.transitionStep(waiting.context.step.id, "WAITING_USER", wm.fencingToken);
    waiting.repository.transitionMission(wm.id, "WAITING_USER", wm.fencingToken);
    expect(missionUiStatus(waiting.repository, waiting.repository.getMission(wm.id)!)).toBe("WAITING_USER");
    const failed = fixture(); let fm = failed.repository.getMission(failed.context.mission.id)!;
    failed.repository.transitionStep(failed.context.step.id, "FAILED", fm.fencingToken);
    failed.repository.transitionMission(fm.id, "FAILED_TERMINAL", fm.fencingToken);
    expect(missionUiStatus(failed.repository, failed.repository.getMission(fm.id)!)).toBe("FAILED");
  });

  test("pause RUNNING is durable, releases ownership, and restart scan does not resume it", () => {
    const item = fixture();
    pause(item);
    expect(item.repository.getMissionControl(item.context.mission.id)).toMatchObject({ paused: true, resumePhase: "RUNNING" });
    expect(item.repository.getMission(item.context.mission.id)?.ownerInstanceId).toBeNull();
    expect(missionPublicState(item.repository, item.repository.getMission(item.context.mission.id)!).status).toBe("PAUSED");
    const recovery = new MissionRecoveryCoordinator(item.repository,
      new MissionJournalFlusher(item.database, join(item.root, "phase6.jsonl")), { instanceId: "restart-owner", leaseMs: 60_000 });
    expect(recovery.scan(new Date(Date.now() + 120_000)).plans).toEqual([]);
    expect(item.repository.getMissionControl(item.context.mission.id)?.paused).toBe(true);
  });

  test("resume PAUSED reacquires a fenced lease and preserves completed operations and thread", () => {
    const item = fixture();
    let operation = item.repository.prepareOperation({ missionId: item.context.mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "write-once", toolName: "shell_command",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { command: "WriteAllText once" } }, item.context.mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "DISPATCHING", item.context.mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "DISPATCHED", item.context.mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "COMPLETED", item.context.mission.fencingToken, { output: "done" });
    pause(item);
    const beforeFence = item.repository.getMission(item.context.mission.id)!.fencingToken;
    const resumed = item.repository.resumePausedMission(item.context.mission.id, "resume-owner", 60_000);
    expect(resumed.mission.fencingToken).toBeGreaterThan(beforeFence);
    expect(item.repository.getOperation(operation.id)?.status).toBe("COMPLETED");
    expect(item.repository.listAttempts(item.context.mission.id)[0]?.codexThreadId).toBe("thread-phase6");
  });

  test("pause VERIFYING and REPAIRING remembers the exact continuation phase", () => {
    const verifying = fixture(); verifying.runtime.beginVerification(verifying.context.mission.id, "candidate");
    pause(verifying, "VERIFYING");
    expect(verifying.repository.getMissionControl(verifying.context.mission.id)?.resumePhase).toBe("VERIFYING");
    const repairing = fixture();
    const attempt = repairing.repository.createAttempt({ missionId: repairing.context.mission.id,
      stepId: repairing.context.step.id, component: "verify-gap-repair" }, repairing.context.mission.fencingToken);
    repairing.repository.transitionAttempt(attempt.id, "STARTED", repairing.context.mission.fencingToken);
    repairing.repository.transitionAttempt(attempt.id, "ACTIVE", repairing.context.mission.fencingToken);
    pause(repairing, "REPAIRING");
    expect(repairing.repository.getMissionControl(repairing.context.mission.id)?.resumePhase).toBe("REPAIRING");
  });

  test("unknown non-idempotent operation blocks replay and resumes only to WAITING_USER", () => {
    const item = fixture();
    let operation = item.repository.prepareOperation({ missionId: item.context.mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "unsafe", toolName: "external_tool",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { action: "charge" } }, item.context.mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "DISPATCHING", item.context.mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "UNKNOWN", item.context.mission.fencingToken);
    pause(item);
    const resumed = item.repository.resumePausedMission(item.context.mission.id, "resume-owner", 60_000);
    expect(resumed.mission.status).toBe("WAITING_USER");
    expect(item.repository.getOperation(operation.id)?.status).toBe("UNKNOWN");
  });

  test("conversation state is isolated and a new conversation has no inherited Mission", () => {
    const item = fixture(); pause(item);
    const other = item.database.createConversation({ cwd: item.root, model: "chatgpt-web/high", effort: "high" });
    expect(item.repository.latestMissionForConversation(item.conversation.id)?.id).toBe(item.context.mission.id);
    expect(item.repository.latestMissionForConversation(other.id)).toBeNull();
  });

  test("elapsed origin, semantic progress, and acceptance progress survive repository restart", () => {
    const item = fixture();
    const before = missionPublicState(item.repository, item.repository.getMission(item.context.mission.id)!);
    const reopened = new MissionRepository(item.database);
    const after = missionPublicState(reopened, reopened.getMission(item.context.mission.id)!);
    expect(after.startedAt).toBe(before.startedAt);
    expect(new Date(after.lastSemanticProgressAt).getTime()).toBe(new Date(before.lastSemanticProgressAt).getTime());
    expect(after.acceptance.total).toBeGreaterThan(0);
    expect(after.acceptance).toEqual(before.acceptance);
  });

  test("visible active work requires a current Attempt and SQLite-normalized live Mission/Thread leases", () => {
    const item = fixture("show durable active work");
    const missionId = item.context.mission.id;
    const offsetLease = "2026-09-03T08:00:00-04:00";
    item.database.sqlite.query("UPDATE missions SET lease_expires_at=? WHERE id=?").run(offsetLease, missionId);
    item.database.sqlite.query("UPDATE mission_thread_leases SET lease_expires_at=? WHERE mission_id=?")
      .run(offsetLease, missionId);

    const live = missionPublicState(item.repository, item.repository.getMission(missionId)!,
      new Date("2026-09-03T11:59:59Z"));
    expect(live.activity).toBe("ACTIVE");
    expect(live.details).toMatchObject({ leaseActive: true, threadLeaseActive: true, attemptStatus: "ACTIVE" });

    const expired = missionPublicState(item.repository, item.repository.getMission(missionId)!,
      new Date("2026-09-03T12:00:01Z"));
    expect(expired).toMatchObject({ status: "RUNNING", activity: "STALE", currentAction: "等待从持久检查点恢复" });
    expect(expired.details).toMatchObject({ leaseActive: false, threadLeaseActive: false });

    item.database.sqlite.query("UPDATE mission_attempts SET status='INTERRUPTED' WHERE id=?").run(item.context.attempt.id);
    const noAttempt = missionPublicState(item.repository, item.repository.getMission(missionId)!,
      new Date("2026-09-03T11:59:59Z"));
    expect(noAttempt.activity).toBe("STALE");
  });

  test("visible operation resolution is current-attempt scoped and preserves historical UNKNOWN evidence", () => {
    const item = fixture("show operation resolution");
    let historical = item.repository.prepareOperation({ missionId: item.context.mission.id,
      stepId: item.context.step.id, attemptId: item.context.attempt.id, operationKey: "historical-unknown",
      toolName: "external_tool", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { action: "unknown" } },
    item.context.mission.fencingToken);
    historical = item.repository.transitionOperation(historical.id, "DISPATCHING", item.context.mission.fencingToken);
    historical = item.repository.transitionOperation(historical.id, "UNKNOWN", item.context.mission.fencingToken);
    item.repository.transitionAttempt(item.context.attempt.id, "FAILED_RECOVERABLE", item.context.mission.fencingToken);
    const next = item.repository.createAttempt({ missionId: item.context.mission.id, stepId: item.context.step.id,
      component: "codex-work-turn" }, item.context.mission.fencingToken);
    item.repository.transitionAttempt(next.id, "STARTED", item.context.mission.fencingToken);
    item.repository.transitionAttempt(next.id, "ACTIVE", item.context.mission.fencingToken);
    let completed = item.repository.prepareOperation({ missionId: item.context.mission.id,
      stepId: item.context.step.id, attemptId: next.id, operationKey: "current-completed", toolName: "apply_patch",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { patch: "one" } }, item.context.mission.fencingToken);
    completed = item.repository.transitionOperation(completed.id, "DISPATCHING", item.context.mission.fencingToken);
    completed = item.repository.transitionOperation(completed.id, "COMPLETED", item.context.mission.fencingToken,
      { output: { ok: true, message: "token=should-never-reach-the-ui" } });

    const visible = missionPublicState(item.repository, item.repository.getMission(item.context.mission.id)!);
    expect(visible.details).toMatchObject({ attemptId: next.id, attemptStatus: "ACTIVE", operationId: completed.id,
      operationTool: "apply_patch", operationStatus: "COMPLETED", operationTrusted: true,
      unresolvedOperationCount: 0, currentUnknownOperationCount: 0 });
    expect(visible).toMatchObject({ title: "show operation resolution", request: "show operation resolution",
      currentStep: { id: item.context.step.id, title: "show operation resolution", status: "RUNNING" },
      currentAttempt: { id: next.id, component: "codex-work-turn", status: "ACTIVE" },
      codexRuntime: { threadId: "thread-phase6", turnId: null },
      latestOperation: { id: completed.id, toolName: "apply_patch", safetyClass: "VERIFIABLE_SIDE_EFFECT",
        status: "COMPLETED", trusted: true,
        resultSummary: "Tool Result 成功 · 成功 · token=[REDACTED]" } });
    expect(visible.latestOperation?.resultSummary).not.toContain("should-never-reach-the-ui");
    expect(item.repository.getOperation(historical.id)?.status).toBe("UNKNOWN");
    expect(item.repository.getOperation(completed.id)?.status).toBe("COMPLETED");
  });

  test("visible Tool Result never labels a semantically failed completion as success", () => {
    const item = fixture("show semantic Tool Result failure");
    let operation = item.repository.prepareOperation({ missionId: item.context.mission.id,
      stepId: item.context.step.id, attemptId: item.context.attempt.id, operationKey: "semantic-failure",
      toolName: "shell_command", safetyClass: "READ_ONLY", operationInput: { command: "example" } },
    item.context.mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "DISPATCHING", item.context.mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "COMPLETED", item.context.mission.fencingToken,
      { output: { exitCode: 1, output: "command failed" } });

    const visible = missionPublicState(item.repository, item.repository.getMission(item.context.mission.id)!);
    expect(visible.latestOperation).toMatchObject({ id: operation.id, status: "COMPLETED", trusted: false,
      resultSummary: "Tool Result 未通过语义校验 · 退出代码 1 · command failed" });
    expect(visible.latestOperation?.resultSummary).not.toContain("Tool Result 成功");
  });

  test("completed UI projects the latest durable verifier result instead of stale contract status", () => {
    const item = fixture("Return the verified answer");
    item.runtime.beginVerification(item.context.mission.id, "verified answer");
    const contract = item.repository.getAcceptanceContract(item.context.mission.id)!;
    const candidate = item.repository.latestCandidateFinal(item.context.mission.id)!;
    expect(contract.requirements.some(value => value.status === "PENDING")).toBe(true);
    const result: VerificationResult = {
      verificationId: "phase6-verification-pass",
      missionId: item.context.mission.id,
      checkedAt: new Date().toISOString(),
      contractVersion: contract.contractVersion,
      status: "PASS",
      requirements: contract.requirements.map(value => ({
        ...value,
        status: "PASS",
        evidenceRefs: [`evidence:${value.requirementId}`],
        reason: "independent verifier passed",
      })),
      evidence: [],
      gaps: [],
      reasonCode: "verified",
      recommendedNextAction: "COMPLETE",
      candidateFinalHash: candidate.hash,
      repairAttempt: 0,
    };
    item.runtime.verificationPassed(item.context.mission.id, result);

    const completed = missionPublicState(item.repository, item.repository.getMission(item.context.mission.id)!);
    expect(completed.status).toBe("COMPLETED");
    expect(completed.verifier).toMatchObject({ status: "PASS", reasonCode: "verified",
      summary: "Verifier PASS · verified" });
    expect(completed.acceptance.satisfied).toBe(completed.acceptance.total);
    expect(completed.acceptance.requirements.every(value => value.status === "PASS")).toBe(true);

    const reopened = new MissionRepository(item.database);
    expect(missionPublicState(reopened, reopened.getMission(item.context.mission.id)!).acceptance)
      .toEqual(completed.acceptance);
  });

  test("public UI reads are pure and never mutate Mission state", () => {
    const item = fixture();
    const before = item.repository.getMission(item.context.mission.id)!;
    for (let i = 0; i < 20; i += 1) missionPublicState(item.repository, before);
    expect(item.repository.getMission(before.id)).toEqual(before);
  });

  test("pause requested during an active shell operation is durable and blocks the next tool batch", () => {
    const item = fixture();
    let operation = item.repository.prepareOperation({ missionId: item.context.mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "sleep-30", toolName: "shell_command", safetyClass: "READ_ONLY",
      operationInput: { command: "Start-Sleep -Seconds 30" } }, item.context.mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "DISPATCHING", item.context.mission.fencingToken);
    item.repository.requestPause(item.context.mission.id, item.context.mission.fencingToken, "RUNNING");
    expect(item.repository.getMissionControl(item.context.mission.id)).toMatchObject({ pauseRequested: true, paused: false });
    expect(missionPublicState(item.repository, item.repository.getMission(item.context.mission.id)!)).toMatchObject({
      status: "RUNNING", pauseRequested: true,
    });
    operation = item.repository.transitionOperation(operation.id, "DISPATCHED", item.context.mission.fencingToken);
    item.repository.transitionOperation(operation.id, "COMPLETED", item.context.mission.fencingToken, { output: "sleep complete" });
    item.repository.commitPause(item.context.mission.id, item.context.mission.fencingToken);
    expect(item.repository.getMissionControl(item.context.mission.id)).toMatchObject({ pauseRequested: false, paused: true });
  });

  test("tool output terminal persistence commits PAUSED before any continuation", () => {
    const item = fixture();
    const batch = item.runtime.prepareToolBatch(parsed(), [tool("Start-Sleep -Seconds 5", "call-sleep")], "sleep-turn")!;
    item.runtime.markBatchDispatched(batch);
    item.repository.requestPause(item.context.mission.id, item.context.mission.fencingToken, "RUNNING");
    const result = item.runtime.persistToolOutputs(parsed([{
      type: "function_call_output", call_id: "call-sleep", output: "Process exited with code 0",
    }]));
    expect(result?.pausedAtSafeCheckpoint).toBe(true);
    expect(item.repository.getMissionControl(item.context.mission.id)).toMatchObject({ pauseRequested: false, paused: true });
    expect(item.repository.getOperation(batch.operations[0]!.id)?.status).toBe("COMPLETED");
  });

  test("timed-out sleep is one terminal result and a changed timeout is a distinct resumable identity", () => {
    const item = fixture();
    const firstRequest = tool("Start-Sleep -Seconds 60", "call-sleep-timeout");
    const first = item.runtime.prepareToolBatch(parsed(), [firstRequest], "sleep-timeout-turn")!;
    item.runtime.markBatchDispatched(first);
    item.runtime.persistToolOutputs(parsed([{
      type: "function_call_output", call_id: "call-sleep-timeout",
      output: "Process exited with code 124 after 10.1 seconds",
    }]));
    const firstOperation = item.repository.getOperation(first.operations[0]!.id)!;
    expect(firstOperation.status).toBe("COMPLETED");

    pause(item);
    item.repository.resumePausedMission(item.context.mission.id, "phase6-owner", 60_000);
    const exactReplay = item.runtime.prepareToolBatch(
      parsed(), [tool("Start-Sleep -Seconds 60", "call-sleep-replay")], "sleep-replay-turn")!;
    expect(exactReplay.operations).toEqual([]);
    expect(exactReplay.replayedTerminal.map(operation => operation.id)).toEqual([firstOperation.id]);

    const secondRequest: BrokerToolRequest = {
      callId: "call-sleep-long-timeout", wireName: "shell_command", freeform: false,
      arguments: { command: "Start-Sleep -Seconds 60", timeout_ms: 70_000 },
    };
    const second = item.runtime.prepareToolBatch(parsed(), [secondRequest], "sleep-second-turn")!;
    expect(second.operations).toHaveLength(1);
    expect(second.operations[0]!.id).not.toBe(firstOperation.id);
    expect(second.operations[0]!.canonicalInputHash).not.toBe(firstOperation.canonicalInputHash);
  });

  for (const [label, command] of [
    ["read-only", "Get-Content phase6.txt"],
    ["idempotent", "New-Item -ItemType Directory phase6 -Force"],
    ["verifiable side effect", "Set-Content phase6.txt once"],
    ["non-idempotent side effect", "Invoke-RestMethod -Method Post https://example.invalid"],
  ] as const) {
    test(`final dispatch gate blocks a prepared ${label} operation after pause`, () => {
      const item = fixture();
      const batch = item.runtime.prepareToolBatch(parsed(), [tool(command, `call-${label}`)], "prepared-turn")!;
      expect(batch.operations[0]?.status).toBe("PREPARED");
      item.repository.requestPause(item.context.mission.id, item.context.mission.fencingToken, "RUNNING");
      expect(() => item.runtime.markBatchDispatched(batch)).toThrow("final tool dispatch gate");
      expect(item.repository.getOperation(batch.operations[0]!.id)?.status).toBe("PREPARED");
      expect(item.repository.getMissionControl(item.context.mission.id)).toMatchObject({ paused: true, pauseRequested: false });
    });
  }

  test("restart commits a pending safe pause before recovery can resume the Mission", () => {
    const item = fixture();
    item.repository.requestPause(item.context.mission.id, item.context.mission.fencingToken, "RUNNING");
    const recovery = new MissionRecoveryCoordinator(item.repository,
      new MissionJournalFlusher(item.database, join(item.root, "phase6-restart.jsonl")),
      { instanceId: "restart-owner", leaseMs: 60_000 });
    const result = recovery.scan(new Date(Date.now() + 120_000));
    expect(result.plans).toEqual([]);
    expect(item.repository.getMissionControl(item.context.mission.id)).toMatchObject({ paused: true, pauseRequested: false });
  });

  test("resume reconciles legacy tool_search but preserves the same Mission and thread", () => {
    const item = fixture();
    const mission = item.repository.getMission(item.context.mission.id)!;
    const search = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "search-before-pause", toolName: "tool_search",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { query: "Completion Verifier" } }, mission.fencingToken);
    item.repository.requestPause(mission.id, mission.fencingToken, "RUNNING");
    item.repository.commitPause(mission.id, mission.fencingToken);
    // Simulate a legacy database row written by a pre-fencing runtime.  Current
    // Repository APIs must reject this post-pause stale writer instead.
    item.database.sqlite.query(`UPDATE mission_operations SET status='DISPATCHED',dispatch_started_at=?,updated_at=?
      WHERE id=?`).run(new Date().toISOString(), new Date().toISOString(), search.id);
    expect(() => item.repository.transitionOperation(search.id, "COMPLETED", mission.fencingToken))
      .toThrow("Stale Mission owner fencing token");
    const resumed = item.repository.resumePausedMission(mission.id, "resume-owner", 60_000);
    expect(resumed.mission.id).toBe(mission.id);
    expect(item.repository.listAttempts(mission.id)[0]?.codexThreadId).toBe("thread-phase6");
    expect(item.repository.getOperation(search.id)?.status).toBe("CANCELLED");
  });

  test("pause request wins component recovery and resume keeps the same Mission and thread", () => {
    const item = fixture();
    item.repository.transitionStep(item.context.step.id, "RECOVERING", item.context.mission.fencingToken);
    item.repository.transitionMission(item.context.mission.id, "RECOVERING", item.context.mission.fencingToken);
    item.repository.requestPause(item.context.mission.id, item.context.mission.fencingToken, "RECOVERING");
    expect(item.runtime.resumeAfterComponentFailure(item.context.mission.id, "CODEX_CHILD_CRASH")).toBeNull();
    expect(item.repository.getMissionControl(item.context.mission.id)?.paused).toBe(true);
    const resumed = item.repository.resumePausedMission(item.context.mission.id, "resume-owner", 60_000);
    expect(resumed.mission.id).toBe(item.context.mission.id);
    expect(item.repository.listAttempts(item.context.mission.id).at(-1)?.codexThreadId).toBe("thread-phase6");
  });
});

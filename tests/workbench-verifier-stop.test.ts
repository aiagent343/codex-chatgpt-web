import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { AutonomousModeController } from "../src/workbench/autonomous/controller";
import type { CodexRunner } from "../src/workbench/types";

// Actual manager, SQLite, cancellation coordinator and optional continuation pump.
// Scripted transport only: no Browser, model, business operation or paid request.
// Reuses the old program's closed-execution cancellation boundary (MIT, f897aec6).
const scenarios = ["closed", "late-pass", "open", "unproven", "throws", "tool-throw", "write-fails", "pause", "unknown-effect"] as const;
for (const recovered of [false, true]) for (const scenario of scenarios) {
  test(`verifier Stop ${recovered ? "recovered" : "ordinary"}: ${scenario}`, () => exercise(recovered, scenario));
}
for (const scenario of ["closed", "open", "throws", "write-fails", "pump-write-fails"] as const) {
  test(`verifier Stop durable pump: ${scenario}`, () => exercise(false, scenario, true));
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 2500;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

async function exercise(recovered: boolean, scenario: typeof scenarios[number] | "pump-write-fails", pump = false) {
  const root = mkdtempSync(join(tmpdir(), "verifier-stop-"));
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "verifier-stop" });
  const processRecovery = new MissionRecoveryCoordinator(repository,
    new MissionJournalFlusher(database, join(root, "mission.jsonl")), {
      instanceId: "verifier-stop", sleep: async () => {},
    });
  const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
  const autonomous = pump ? new AutonomousModeController(recovery, true) : undefined;
  const targetCall = recovered ? 3 : 2;
  let calls = 0;
  let ready = false;
  let workDispatchBefore = "";
  let operationsBefore = "";
  const threadId = "verifier-stop-thread";
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit, signal) {
    calls += 1;
    await emit({ type: "thread.started", thread_id: threadId });
    if (calls === 1) {
      await emit({ type: "item.completed", item: { id: "candidate", type: "agent_message", text: "Fixture candidate." } });
      await emit({ type: "turn.completed" });
      return { threadId, exitCode: 0, stderr: "", cancelled: false, executionClosed: true };
    }
    expect(options.prompt).toContain("You are the independent completion verifier");
    if (recovered && calls === 2) {
      return { threadId, exitCode: 1, stderr: "chatgpt_transient_generation_error: temporary verifier failure",
        cancelled: false, executionClosed: true };
    }
    if (calls === targetCall) {
      workDispatchBefore = JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all());
      const mission = repository.latestMissionForConversation(options.conversationId)!;
      if (scenario === "write-fails") database.sqlite.exec(`
        CREATE TRIGGER reject_cancel BEFORE UPDATE OF status ON missions
        WHEN NEW.status='CANCELLED' BEGIN SELECT RAISE(ABORT,'fixture cancellation write failed'); END`);
      if (scenario === "pump-write-fails") database.sqlite.exec(`
        CREATE TRIGGER reject_handoff BEFORE INSERT ON mission_checkpoints
        WHEN json_extract(NEW.state_json,'$.missionEvent')='AUTONOMOUS_TURN_DISPATCH_COMPLETED'
        BEGIN SELECT RAISE(ABORT,'fixture handoff write failed'); END`);
      if (scenario === "unknown-effect") {
        const operation = repository.prepareOperation({ missionId: mission.id, stepId: mission.currentStepId!,
          attemptId: options.attemptId!, operationKey: "historical-unknown", toolName: "fixture",
          safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { fixtureOnly: true } }, mission.fencingToken);
        repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
        repository.transitionOperation(operation.id, "UNKNOWN", mission.fencingToken);
      }
      operationsBefore = JSON.stringify(repository.listOperations(mission.id));
      ready = true;
      if (!signal.aborted) await new Promise<void>(resolveAbort =>
        signal.addEventListener("abort", () => resolveAbort(), { once: true }));
      if (scenario === "throws") throw new Error("fixture verifier transport close unknown");
      if (scenario === "tool-throw") await emit({ type: "item.started",
        item: { id: "rejected-tool", type: "command_execution", command: "fixture only; never executed" } });
      if (scenario !== "late-pass") return { threadId, exitCode: 0, stderr: "", cancelled: true,
        executionClosed: scenario === "open" ? false : scenario === "unproven" ? undefined : true };
    }
    // A late PASS must lose to Stop. Any unwanted restart is allowed to finish so the
    // regression fails on real extra dispatches, rather than hanging a fixture process.
    const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
    await emit({ type: "item.completed", item: { id: "verifier", type: "agent_message",
      text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
    return { threadId, exitCode: 0, stderr: "", cancelled: false, executionClosed: true };
  } };
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "log")),
    undefined, recovery, processRecovery, autonomous, undefined, undefined, durable);
  try {
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "Return a short fixture response. Do not use tools.");
    await waitFor(() => ready);
    if (scenario === "pause") manager.requestMissionPause(conversation.id);
    else expect(manager.stopTurn(conversation.id)).toBe(true);
    await waitFor(() => manager.activeTurnCount() === 0);
    await Bun.sleep(40);
    expect(calls).toBe(targetCall);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    if (scenario === "pump-write-fails") {
      expect(mission.status).toBe("VERIFYING");
      expect(autonomous!.turnPump.hasUnsettledContinuation(mission.id)).toBe(true);
      expect(database.listMessages(conversation.id).some(message =>
        message.metadata.code === "autonomous_continuation_handoff_unsettled")).toBe(true);
    } else if (scenario === "pause") {
      expect(repository.isMissionPaused(mission.id)).toBe(true);
      expect(mission.status).not.toBe("CANCELLED");
    } else {
      const uncertain = ["open", "unproven", "throws", "tool-throw", "write-fails", "unknown-effect"].includes(scenario);
      expect(mission.status).toBe(uncertain ? "WAITING_USER" : "CANCELLED");
      expect(manager.resumeVerification(mission.id)).toBe(false);
      expect(repository.listAttempts(mission.id).at(-1)?.status).toBe(
        ["closed", "late-pass", "unknown-effect"].includes(scenario) ? "INTERRUPTED" : "FAILED_RECOVERABLE");
    }
    expect(JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all())).toBe(workDispatchBefore);
    expect(JSON.stringify(repository.listOperations(mission.id))).toBe(operationsBefore);
    expect(repository.latestCandidateFinal(mission.id)?.text).toBe("Fixture candidate.");
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT")).toEqual([]);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(repository.listAttempts(mission.id).filter(attempt => attempt.component === "verify-gap-repair")).toEqual([]);
    expect(repository.listAttempts(mission.id).filter(attempt => attempt.component === "mission-verifier-restart"))
      .toHaveLength(recovered ? 1 : 0);
    if (scenario === "write-fails") expect(repository.listCheckpoints(mission.id).some(checkpoint =>
      (checkpoint.state as Record<string, unknown>)?.missionEvent === "MISSION_STOP_RECONCILIATION_STARTED")).toBe(false);
    if (pump && scenario !== "pump-write-fails") expect(autonomous!.turnPump.hasUnsettledContinuation(mission.id)).toBe(false);
  } finally {
    database.close();
    // Only this uniquely created disposable fixture, never a workspace or user directory.
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes("verifier-stop-")) throw new Error("Unsafe fixture cleanup");
    rmSync(root, { recursive: true, force: true });
  }
}

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { DispatchAttemptStore } from "../src/workbench/runtime/dispatch-attempt";
import type { CodexRunner } from "../src/workbench/types";

// Real manager/ledger, scripted transport only; never invokes a model or a business tool.
// Regression scope follows f897aec6b037185fc5ecbe4983faa27528a83a0d's cancellation tests (MIT).
for (const scenario of ["closed", "open", "unproven", "settlement-write-fails", "unknown-effect"] as const) {
  test(`live cancellation preserves its exact boundary: ${scenario}`, async () => {
    const executionClosed = scenario === "open" ? false : scenario === "unproven" ? undefined : true;
    const root = mkdtempSync(join(tmpdir(), "cancelled-work-turn-"));
    const database = new WorkbenchDatabase(join(root, "test.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "cancel-test" });
    const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
    let calls = 0;
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit, signal) {
      calls += 1;
      await emit({ type: "thread.started", thread_id: "cancel-test-thread" });
      const mission = repository.latestMissionForConversation(options.conversationId)!;
      const attempt = repository.listAttempts(mission.id).at(-1)!;
      for (const name of ["shell_command", "apply_patch"]) {
        const operation = repository.prepareOperation({ missionId: mission.id, stepId: mission.currentStepId!,
          attemptId: attempt.id, operationKey: name, toolName: name,
          safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { fixtureOnly: true } }, mission.fencingToken);
        if (scenario === "unknown-effect" && name === "apply_patch") {
          repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
        }
      }
      if (scenario === "settlement-write-fails") database.sqlite.exec(`
        CREATE TRIGGER reject_cancel BEFORE UPDATE OF state ON dispatch_attempts
        WHEN NEW.state='SETTLED' BEGIN SELECT RAISE(ABORT,'cancel settlement write failed'); END`);
      const aborted = new Promise<void>(resolve => {
        if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      ready();
      await aborted;
      return { threadId: "cancel-test-thread", exitCode: 0, stderr: "", cancelled: true, executionClosed };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "log")),
      undefined, recovery, undefined, undefined, undefined, undefined, durable);
    try {
      const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
      await manager.submitTurn(conversation.id, "Wait for an isolated stop; do not execute tools.");
      await started;
      expect(manager.stopTurn(conversation.id)).toBe(true);
      const deadline = Date.now() + 2000;
      while (manager.activeTurnCount() !== 0 && Date.now() < deadline) await Bun.sleep(5);
      expect(manager.activeTurnCount()).toBe(0);
      expect(calls).toBe(1);
      const mission = repository.latestMissionForConversation(conversation.id)!;
      expect(mission.status).toBe(["settlement-write-fails", "unknown-effect"].includes(scenario)
        ? "WAITING_USER" : "CANCELLED");
      if (scenario !== "settlement-write-fails") {
        expect(repository.listAttempts(mission.id).map(x => x.status)).toEqual(["INTERRUPTED"]);
        expect(repository.listOperations(mission.id).map(x => x.status)).toEqual(
          scenario === "unknown-effect" ? ["CANCELLED", "UNKNOWN"] : ["CANCELLED", "CANCELLED"]);
      }
      if (scenario !== "unknown-effect") {
        expect(repository.listOperations(mission.id).every(x => x.dispatchStartedAt === null)).toBe(true);
      }
      const dispatch = database.sqlite.query("SELECT state,evidence_json FROM dispatch_attempts").get() as {
        state: string; evidence_json: string;
      };
      const settled = executionClosed === true && scenario !== "settlement-write-fails";
      expect(dispatch.state).toBe(settled ? "SETTLED" : "ACKNOWLEDGED");
      if (settled) expect(JSON.parse(dispatch.evidence_json)).toMatchObject({
        cancelled: true, successful: false, executionClosed: true, blindReplayAllowed: false,
      });
      expect(database.sqlite.query("SELECT COUNT(*) AS n FROM turn_barrier_snapshots").get()).toEqual({ n: 0 });
      expect(durable.assessAutomaticMissionRecovery(mission.id).allowed).toBe(false);
      const beforeRestart = JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all());
      durable.recoverOnStartup();
      expect(JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all())).toBe(beforeRestart);
    } finally { database.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

// Ported narrowly from the original project's cancellation regression, with current
// App Server executionClosed proof. No original project files or data are changed.
for (const scenario of ["acknowledged", "before-ack", "wrong-thread", "missing-thread",
  "open-runner", "not-cancelled", "atomic-rollback"] as const) {
  test(`cancellation transport journal: ${scenario}`, () => {
    const root = mkdtempSync(join(tmpdir(), "cancelled-journal-"));
    const database = new WorkbenchDatabase(join(root, "test.sqlite"));
    try {
      const coordinator = new DurableWorkTurnCoordinator(database.sqlite, new MissionRepository(database));
      const store = new DispatchAttemptStore(database.sqlite);
      const context = coordinator.beginExternal({ workflowRunId: "isolated", knownThreadId: "thread",
        acceptanceLineageId: "lineage", externalHumanSubmitId: "human", dispatchKey: "one", payload: "fixture" });
      coordinator.markDispatching(context);
      if (scenario !== "before-ack") coordinator.observe(context, { type: "thread.started", thread_id: "thread" });
      const result = { exitCode: 0, threadId: scenario === "wrong-thread" ? "other"
        : ["missing-thread", "before-ack"].includes(scenario) ? null : "thread", stderr: "",
        cancelled: scenario !== "not-cancelled", executionClosed: scenario !== "open-runner" };
      const before = store.get(context.dispatchAttemptId);
      if (scenario === "atomic-rollback") database.sqlite.exec(`
        CREATE TRIGGER reject_cancel BEFORE UPDATE OF state ON dispatch_attempts
        WHEN NEW.state='SETTLED' BEGIN SELECT RAISE(ABORT,'cancel settlement write failed'); END`);
      if (["wrong-thread", "missing-thread", "not-cancelled", "atomic-rollback"].includes(scenario)) {
        expect(() => coordinator.settleCancelled(context, result)).toThrow();
        expect(store.get(context.dispatchAttemptId)).toEqual(before);
      } else {
        coordinator.settleCancelled(context, result);
        const after = store.get(context.dispatchAttemptId)!;
        expect(after.state).toBe(scenario === "before-ack" ? "AMBIGUOUS"
          : scenario === "open-runner" ? "ACKNOWLEDGED" : "SETTLED");
        coordinator.settleCancelled(context, result);
        expect(store.get(context.dispatchAttemptId)).toEqual(after);
        if (scenario === "acknowledged") {
          expect(after.transitionHistory.map(x => x.to))
            .toEqual(["PREPARED", "DISPATCHING", "ACKNOWLEDGED", "TERMINAL", "SETTLED"]);
          expect(after.evidence).toMatchObject({ cancelled: true, successful: false,
            executionClosed: true, blindReplayAllowed: false });
        }
      }
      expect(database.sqlite.query("SELECT COUNT(*) AS n FROM turn_barrier_snapshots").get()).toEqual({ n: 0 });
      expect(() => coordinator.markDispatching(context)).toThrow("requires PREPARED");
    } finally { database.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

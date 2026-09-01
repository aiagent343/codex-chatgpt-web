import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";

const roots: string[] = [];
const databases: WorkbenchDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) { try { database.close(); } catch {} }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function waitFor(predicate: () => boolean, timeout = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for restart recovery");
    await Bun.sleep(10);
  }
}

test("process restart resumes durable post-tool continuation without redispatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "cww-phase3-restart-")); roots.push(root);
  const path = join(root, "workbench.sqlite");
  let database = new WorkbenchDatabase(path);
  databases.push(database);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const firstRepository = new MissionRepository(database);
  const firstCoordinator = new PostToolRecoveryCoordinator(firstRepository, { leaseMs: 100 });
  const context = firstCoordinator.createTurnMission({ conversationId: conversation.id, title: "restart", goal: "finish after restart",
    threadId: "019ff000-0000-7000-8000-000000000003" });
  const operation = firstRepository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "write-once", toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
    operationInput: { command: "Set-Content phase3.txt once" } }, context.mission.fencingToken);
  firstRepository.transitionOperation(operation.id, "DISPATCHING", context.mission.fencingToken);
  firstRepository.transitionOperation(operation.id, "DISPATCHED", context.mission.fencingToken);
  firstRepository.transitionOperation(operation.id, "COMPLETED", context.mission.fencingToken, { output: { output: "written", exitCode: 0 } });
  database.close();

  database = new WorkbenchDatabase(path);
  databases.push(database);
  const repository = new MissionRepository(database);
  const journal = new MissionJournalFlusher(database, join(root, "mission.jsonl"));
  const restartAt = new Date(Date.now() + 1_000);
  const recovery = new MissionRecoveryCoordinator(repository, journal, { instanceId: "restart-owner", leaseMs: 60_000 }).scan(restartAt);
  expect(recovery.plans).toHaveLength(1);
  expect(recovery.plans[0]).toMatchObject({ completedOperations: [operation.id], retryableOperations: [],
    verifyRequiredOperations: [], unknownOperations: [], recommendedAction: "RESUME_SAFE" });

  let runnerCalls = 0;
  const runner: CodexRunner = {
    cliVersion: "0.146.1",
    async runTurn(options: RunTurnOptions, emit: (event: CodexJsonEvent) => void | Promise<void>) {
      runnerCalls += 1;
      expect(options.threadId).toBe("019ff000-0000-7000-8000-000000000003");
      if (runnerCalls === 1) {
        expect(options.prompt).toContain("continuation_recovery_envelope");
        expect(options.prompt).toContain(operation.id);
      } else expect(options.prompt).toContain("<ZLP_VERIFY nonce=");
      await emit({ type: "thread.started", thread_id: options.threadId });
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]+)">/.exec(options.prompt)?.[1];
      const text = nonce ? `<ZLP_VERIFY nonce="${nonce}">\n<RESULT>PASS</RESULT>\n<REASON_CODE>semantic_complete</REASON_CODE>\n<GAPS>NONE</GAPS>\n</ZLP_VERIFY nonce="${nonce}">`
        : "restart recovered";
      await emit({ type: "item.completed", item: { id: "final", type: "agent_message", text } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: options.threadId ?? null, stderr: "", cancelled: false };
    },
  };
  const coordinator = new PostToolRecoveryCoordinator(repository, { leaseMs: 60_000, instanceId: "restart-owner" });
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")), undefined, coordinator);
  expect(manager.resumeRecoveredMission(context.mission.id)).toBe(true);
  await waitFor(() => manager.activeTurnCount() === 0);
  expect(runnerCalls).toBe(2);
  expect(repository.listOperations(context.mission.id)).toHaveLength(1);
  expect(repository.listOperations(context.mission.id)[0]?.status).toBe("COMPLETED");
  expect(database.listMessages(conversation.id).filter(message => message.eventType === "TOOL_CALL")).toHaveLength(0);
  expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT").at(-1)?.content).toBe("restart recovered");
  expect(repository.getMission(context.mission.id)?.status).toBe("COMPLETED");
  database.close();
});

test("failed process-restart continuation remains component-recoverable without inventing user input", () => {
  const root = mkdtempSync(join(tmpdir(), "cww-phase3-restart-failed-")); roots.push(root);
  const path = join(root, "workbench.sqlite");
  let database = new WorkbenchDatabase(path); databases.push(database);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const firstRepository = new MissionRepository(database);
  const firstCoordinator = new PostToolRecoveryCoordinator(firstRepository, { instanceId: "owner-a", leaseMs: 10 });
  const context = firstCoordinator.createTurnMission({ conversationId: conversation.id, title: "restart", goal: "restart",
    threadId: "thread-restart-failed" });
  const operation = firstRepository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "completed", toolName: "shell_command", safetyClass: "READ_ONLY",
    operationInput: { command: "Get-Date" } }, context.mission.fencingToken);
  firstRepository.transitionOperation(operation.id, "DISPATCHING", context.mission.fencingToken);
  firstRepository.transitionOperation(operation.id, "DISPATCHED", context.mission.fencingToken);
  firstRepository.transitionOperation(operation.id, "COMPLETED", context.mission.fencingToken, { output: "done" });
  firstCoordinator.completeMission(context.mission.id, false);
  database.close();

  database = new WorkbenchDatabase(path); databases.push(database);
  const repository = new MissionRepository(database);
  repository.recoverExpiredMission(context.mission.id, "owner-b", 60_000, new Date(Date.now() + 60_000));
  const coordinator = new PostToolRecoveryCoordinator(repository, { instanceId: "owner-b" });
  const resumed = coordinator.resumeAfterRestart(context.mission.id)!;
  coordinator.completeMission(context.mission.id, false);
  expect(resumed.context.attempt.component).toBe("process-restart-continuation");
  expect(repository.getMission(context.mission.id)?.status).toBe("RECOVERING");
  expect(repository.listSteps(context.mission.id)[0]?.status).toBe("RECOVERING");
  expect(repository.listAttempts(context.mission.id).at(-1)?.status).toBe("FAILED_RECOVERABLE");
  database.close();
});

test("production recovery refuses an ambiguous durable dispatch instead of replaying executeTurn", () => {
  const root = mkdtempSync(join(tmpdir(), "cww-phase3-ambiguous-gate-")); roots.push(root);
  const path = join(root, "workbench.sqlite");
  let database = new WorkbenchDatabase(path); databases.push(database);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const firstRepository = new MissionRepository(database);
  const firstCoordinator = new PostToolRecoveryCoordinator(firstRepository, { instanceId: "owner-a", leaseMs: 10 });
  const context = firstCoordinator.createTurnMission({ conversationId: conversation.id, title: "ambiguous",
    goal: "never replay an unknown send", threadId: "thread-ambiguous-restart" });
  const acceptance = firstRepository.getAcceptanceContract(context.mission.id)!;
  if (!acceptance.contractId) throw new Error("acceptance lineage missing");
  const firstDurable = new DurableWorkTurnCoordinator(database.sqlite, firstRepository);
  const workTurn = firstDurable.beginExternal({ workflowRunId: context.mission.id,
    knownThreadId: "thread-ambiguous-restart", acceptanceLineageId: acceptance.contractId,
    externalHumanSubmitId: "submit-ambiguous", dispatchKey: `${context.mission.id}:work-turn:1`,
    payload: "never replay an unknown send" });
  firstDurable.markDispatching(workTurn);
  database.close();

  database = new WorkbenchDatabase(path); databases.push(database);
  const repository = new MissionRepository(database);
  const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
  expect(durable.recoverOnStartup().ambiguousAwaitingProof).toEqual([workTurn.dispatchAttemptId]);
  const journal = new MissionJournalFlusher(database, join(root, "mission.jsonl"));
  const recoveryScan = new MissionRecoveryCoordinator(repository, journal,
    { instanceId: "owner-b", leaseMs: 60_000 }).scan(new Date(Date.now() + 60_000));
  expect(recoveryScan.plans[0]?.recommendedAction).toBe("RESUME_SAFE");

  let runnerCalls = 0;
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
    runnerCalls += 1;
    throw new Error("runner must not be called for ambiguous dispatch recovery");
  } };
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "owner-b", leaseMs: 60_000 });
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
    undefined, recovery, undefined, undefined, undefined, undefined, durable);
  expect(manager.resumePhase4Mission(context.mission.id, "WORKBENCH_PROCESS_LOST")).toBe(false);
  expect(runnerCalls).toBe(0);
  expect(repository.getMission(context.mission.id)?.status).toBe("WAITING_USER");
  expect(database.sqlite.query("SELECT state FROM dispatch_attempts WHERE id = ?")
    .get(workTurn.dispatchAttemptId)).toEqual({ state: "AMBIGUOUS" });
  database.close();
});

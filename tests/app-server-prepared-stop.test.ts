import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { ConversationManager } from "../src/workbench/manager";
import { WorkbenchLogger } from "../src/workbench/logging";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import type { CodexJsonEvent, CodexRunner } from "../src/workbench/types";
import type { OperationSafetyClass } from "../src/workbench/mission/types";

// Original failure shape only: memory database, no command/model/runner execution.
const databases: WorkbenchDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture(safety: OperationSafetyClass, correlated = true) {
  const db = new WorkbenchDatabase(":memory:"); databases.push(db);
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "prepared-stop-fixture" });
  const conversation = db.createConversation({ cwd: tmpdir(), model: "chatgpt-web/high", effort: "high" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "stop fixture",
    goal: "retain uncertain native results", threadId: "fixture-thread" });
  recovery.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-execution");
  recovery.bindAppServerTurn(context.mission.id, context.attempt.id, "fixture-thread", "fixture-turn");
  const command = "Get-Content -LiteralPath fixture.txt";
  const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "prepared", toolName: "shell_command", safetyClass: safety,
    operationInput: { command }, expectedEffect: { relayCallId: "fixture-item" } }, context.mission.fencingToken);
  if (correlated) recovery.bindAppServerToolItem(context.mission.id, "fixture-item", command);
  return { db, repository, recovery, conversation, context, operation, command };
}
for (const safety of ["READ_ONLY", "IDEMPOTENT", "VERIFIABLE_SIDE_EFFECT", "NON_IDEMPOTENT_SIDE_EFFECT"] as const) {
  test(`stop retains unprompted correlated PREPARED ${safety} without inventing a result`, () => {
    const f = fixture(safety), before = f.repository.getOperation(f.operation.id);
    const settled = f.recovery.cancelConversationMissions(f.conversation.id);
    expect(settled).toEqual({ cancelledMissionIds: [], waitingUserMissionIds: [f.context.mission.id] });
    expect(f.repository.getOperation(f.operation.id)).toEqual(before);
    expect(f.repository.listAttempts(f.context.mission.id).at(-1)?.status).toBe("INTERRUPTED");
    expect(f.repository.listSteps(f.context.mission.id).at(-1)?.status).toBe("WAITING_USER");
    expect(f.repository.getMission(f.context.mission.id)?.status).toBe("WAITING_USER");
    expect(f.repository.listRecoverableMissions()).toHaveLength(0);
    const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
    expect(checkpoints.some(c => (c.state as any).missionEvent === "MISSION_STOP_RECONCILIATION_STARTED"
      && (c.state as any).unsettledPreparedOperationIds?.includes(f.operation.id))).toBe(true);
    // A repeated stop neither rewrites the unresolved history nor makes it retryable.
    expect(f.recovery.cancelConversationMissions(f.conversation.id)).toEqual({ cancelledMissionIds: [], waitingUserMissionIds: [] });
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
    expect(() => f.repository.reopenSafeOperation(f.operation.id, f.context.mission.fencingToken)).toThrow();
  });
}
test("stop still cancels a genuinely uncorrelated prepared command", () => {
  const f = fixture("NON_IDEMPOTENT_SIDE_EFFECT", false);
  expect(f.recovery.cancelConversationMissions(f.conversation.id).cancelledMissionIds).toEqual([f.context.mission.id]);
  expect(f.repository.getOperation(f.operation.id)?.status).toBe("CANCELLED");
});
test("stop does not reinterpret a correlated pending exact approval as unprompted execution", () => {
  const f = fixture("NON_IDEMPOTENT_SIDE_EFFECT");
  const approvals = new ApprovalLifecycleService(f.db, f.repository);
  const approval = approvals.observeServerRequest({ id: "pending-approval", method: "item/commandExecution/requestApproval",
    params: { threadId: "fixture-thread", turnId: "fixture-turn", itemId: "fixture-item", command: f.command,
      cwd: tmpdir(), startedAtMs: Date.now() } }, { conversationId: f.conversation.id, missionId: f.context.mission.id,
    stepId: f.context.step.id, attemptId: f.context.attempt.id, operationId: f.operation.id });
  const before = f.db.sqlite.query("SELECT * FROM approval_requests WHERE id=?").get(approval.id);
  expect(f.recovery.cancelConversationMissions(f.conversation.id).cancelledMissionIds).toEqual([f.context.mission.id]);
  expect(f.repository.getOperation(f.operation.id)?.status).toBe("CANCELLED");
  expect(f.db.sqlite.query("SELECT * FROM approval_requests WHERE id=?").get(approval.id)).toEqual(before);
});
test("stop preserves an already UNKNOWN result and keeps its Mission waiting", () => {
  const f = fixture("READ_ONLY");
  const fence = f.context.mission.fencingToken;
  f.repository.transitionOperation(f.operation.id, "DISPATCHING", fence);
  f.repository.transitionOperation(f.operation.id, "UNKNOWN", fence, { output: { status: "interrupted", exitCode: null } });
  const before = f.repository.getOperation(f.operation.id);
  expect(f.recovery.cancelConversationMissions(f.conversation.id).waitingUserMissionIds).toEqual([f.context.mission.id]);
  expect(f.repository.getOperation(f.operation.id)).toEqual(before);
  expect(f.repository.listRecoverableMissions()).toHaveLength(0);
});
test("stop preserves a command result committed before cancellation", () => {
  const f = fixture("NON_IDEMPOTENT_SIDE_EFFECT");
  f.recovery.settleAppServerToolItem(f.context.mission.id, "fixture-item", "completed",
    { status: "completed", exitCode: 0, output: "fixture content" }, undefined, f.command,
    { threadId: "fixture-thread", turnId: "fixture-turn" });
  const before = f.repository.getOperation(f.operation.id);
  expect(f.recovery.cancelConversationMissions(f.conversation.id).cancelledMissionIds).toEqual([f.context.mission.id]);
  expect(f.repository.getOperation(f.operation.id)).toEqual(before);
});
test("an existing waiting history is not rewritten by stop", () => {
  const f = fixture("NON_IDEMPOTENT_SIDE_EFFECT");
  f.repository.transitionMission(f.context.mission.id, "WAITING_USER", f.context.mission.fencingToken);
  const before = f.repository.getOperation(f.operation.id), checkpoints = f.repository.listCheckpoints(f.context.mission.id);
  expect(f.recovery.cancelConversationMissions(f.conversation.id)).toEqual({ cancelledMissionIds: [], waitingUserMissionIds: [] });
  expect(f.repository.getOperation(f.operation.id)).toEqual(before);
  expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
});
for (const [script, durableJournal, executionClosed] of [[false, false, undefined], [true, false, undefined],
  [true, true, true], [true, true, false]] as const) test(`native start and interrupted runner reach the real manager stop path without false settlement (script=${script}, durable=${durableJournal}, closed=${executionClosed})`, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cww-prepared-stop-")));
  if (script) writeFileSync(join(root, "check.ps1"), "return $false\n"); // Inert bytes, never executed.
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db), recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "stop-manager" });
  const durable = durableJournal ? new DurableWorkTurnCoordinator(db.sqlite, repository) : undefined;
  const decoder = new ProcessAppServerCodexRunner({ codexHome: root, repository, postToolRecovery: recovery });
  const decode = (decoder as unknown as { processMessage: (active: unknown, record: unknown,
    emit: (event: CodexJsonEvent) => void | Promise<void>) => Promise<unknown> }).processMessage.bind(decoder);
  let operationId = "", calls = 0;
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    if (++calls !== 1) throw Error("No replay permitted in fixture");
    const threadId = "stop-thread", turnId = "stop-turn", command = script ? ".\\check.ps1" : "Get-Content fixture.txt";
    await emit({ type: "thread.started", transport: "app_server", thread_id: threadId });
    await emit({ type: "turn.started", transport: "app_server", thread_id: threadId, turn_id: turnId });
    const mission = repository.getMission(options.missionId!)!;
    recovery.markAppServerExecution(mission.id, options.attemptId!, "stop-execution");
    const scriptBatch = script ? recovery.prepareToolBatch({ modelId: "fixture", stream: true, options: {},
      context: { messages: [], tools: [], systemPrompt: [`<environment_context><cwd>${root}</cwd><sandbox_mode>workspace-write</sandbox_mode></environment_context>`] },
      _rawBody: { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }) }, input: [] },
    }, [{ callId: "stop-item", wireName: "shell_command", freeform: false, arguments: { command, workdir: root } }], "stop-script-trace") : null;
    operationId = script ? scriptBatch!.operations[0]!.id : repository.prepareOperation({ missionId: mission.id, stepId: options.stepId!, attemptId: options.attemptId!,
      operationKey: "started-without-result", toolName: "shell_command", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT",
      operationInput: { command }, expectedEffect: { relayCallId: "stop-item" } }, mission.fencingToken).id;
    await decode({ threadId, turnId, readOnlyCommandRequests: new Map() }, { method: "item/started",
      params: { threadId, turnId, item: { id: "stop-item", type: "commandExecution", command,
        status: "inProgress", exitCode: null, aggregatedOutput: "" } } }, emit);
    return { exitCode: 1, cancelled: true, executionClosed, threadId, stderr: "" };
  } };
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "fixture.log")),
    undefined, recovery, undefined, undefined, undefined, undefined, durable);
  try {
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    await manager.submitTurn(conversation.id, "Read the fixture.");
    const deadline = Date.now() + 2000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0); expect(calls).toBe(1);
    const operation = repository.getOperation(operationId)!;
    expect(operation.status).toBe("PREPARED"); expect(operation.output).toBeNull();
    expect(operation.outputHash).toBeNull(); expect(operation.dispatchStartedAt).toBeNull();
    expect(operation.observedEffect).toMatchObject({ codexItemId: "stop-item" });
    expect(repository.getMission(operation.missionId)?.status).toBe("WAITING_USER");
    expect(repository.listRecoverableMissions()).toHaveLength(0);
    expect(db.listMessages(conversation.id).filter(x => x.eventType === "TOOL_OUTPUT")).toHaveLength(0);
    if (durable) {
      const dispatches = db.sqlite.query("SELECT state,evidence_json FROM dispatch_attempts").all() as {
        state: string; evidence_json: string;
      }[];
      expect(dispatches).toHaveLength(1);
      expect(dispatches[0]!.state).toBe(executionClosed ? "SETTLED" : "ACKNOWLEDGED");
      if (executionClosed) expect(JSON.parse(dispatches[0]!.evidence_json)).toMatchObject({
        cancelled: true, successful: false, executionClosed: true, blindReplayAllowed: false,
      });
      expect(durable.assessAutomaticMissionRecovery(operation.missionId).allowed).toBe(false);
      expect(db.sqlite.query("SELECT COUNT(*) AS n FROM turn_barrier_snapshots").get()).toEqual({ n: 0 });
    }
    if (script) {
      expect((operation.expectedEffect as any).directScriptRevision).toMatchObject({ schemaVersion: 1, path: join(root, "check.ps1"), bytes: 14 });
      expect(repository.listAttempts(operation.missionId).at(-1)!.status).toBe("INTERRUPTED");
      const checkpoints = repository.listCheckpoints(operation.missionId);
      expect(checkpoints.some(c => (c.state as any).missionEvent === "MISSION_STOP_RECONCILIATION_STARTED"
        && (c.state as any).unsettledPreparedOperationIds?.includes(operation.id))).toBe(true);
      // Diagnostic shape only: a manager cancellation is not the same as the
      // separately qualified FAILED_RECOVERABLE Provider-handoff fixture.
      console.info("SCRIPT_STOP_WRITER_SHAPE", JSON.stringify({ operationStatus: operation.status,
        operationVersion: operation.version, attemptStatus: repository.listAttempts(operation.missionId).at(-1)!.status,
        missionStatus: repository.getMission(operation.missionId)!.status, toolOutputs: 0,
        executionClosed: executionClosed ?? null, durableJournal,
        dispatches: db.sqlite.query("SELECT state,evidence_json FROM dispatch_attempts").all(),
        checkpoints: checkpoints.map(c => ({ event: c.eventType, state: c.state })) }));
    }
  } finally {
    db.close(); const target = realpathSync(root);
    if (!target.startsWith(realpathSync(tmpdir()) + sep) || !target.includes("cww-prepared-stop-")) throw Error("Unsafe cleanup");
    rmSync(target, { recursive: true });
  }
});

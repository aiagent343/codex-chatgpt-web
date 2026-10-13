// Test-only producer: actual manager/decoder/ledger/journal; simulated CLI wire.
// Never launches Codex, a shell command, a Browser, or a model.
import assert from "node:assert/strict";
import { realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../../src/workbench/database";
import { WorkbenchLogger } from "../../src/workbench/logging";
import { ConversationManager } from "../../src/workbench/manager";
import { MissionRepository } from "../../src/workbench/mission/repository";
import { MissionJournalFlusher } from "../../src/workbench/mission/journal";
import { ApprovalLifecycleService } from "../../src/workbench/mission/approval";
import { PostToolRecoveryCoordinator } from "../../src/workbench/mission/post-tool-recovery";
import { DurableWorkTurnCoordinator } from "../../src/workbench/runtime/durable-work-turn";
import { ProcessAppServerCodexRunner } from "../../src/workbench/app-server-execution";
import type { CodexJsonEvent, CodexRunner } from "../../src/workbench/types";

assert.equal(Bun.version, "1.3.14");
const root = realpathSync(process.argv[2]!);
assert(root.startsWith(realpathSync(tmpdir()) + sep) && root.includes("abandoned-runtime-test-"));
const executionClosed = process.argv[3] === "closed";
const revisionChain = process.argv[4] === "revision";
const unstarted = process.argv[5] === "unstarted";
const declined = process.argv[5] === "declined";
assert(!(unstarted || declined) || revisionChain);
const db = new WorkbenchDatabase(join(root, "workbench/workbench.sqlite"));
const repository = new MissionRepository(db);
// SQLite datetime() checks whole seconds. A multi-operation fixture must not
// enter the final fractional second of its test lease mid-ingestion.
const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "stopped-script-fixture", leaseMs: revisionChain ? 2500 : 1000 });
const durable = new DurableWorkTurnCoordinator(db.sqlite, repository);
const codexHome = join(root, "core/codex-cli");
// Only processMessage is exercised. Any accidental attempt to run this missing
// executable fails; never resolve the user's installed/production Codex.
const decoder = new ProcessAppServerCodexRunner({ executable: join(root, "NOT_RUN_FIXTURE_CODEX.exe"),
  codexHome, repository, postToolRecovery: recovery });
const decode = (decoder as unknown as { processMessage: (active: unknown, record: unknown,
  emit: (event: CodexJsonEvent) => void | Promise<void>) => Promise<unknown> }).processMessage.bind(decoder);
const threadId = "stopped-script-thread", turnId = "stopped-script-turn", callId = "stopped-script-call";
const command = ".\\check.ps1", input = { command, workdir: root };
if (!revisionChain) writeFileSync(join(root, "check.ps1"), "return $false\n"); // Inert; not executed.
let calls = 0, operationId = "";
const wire: unknown[] = [];
const append = (type: string, payload: unknown) => wire.push({ timestamp: new Date().toISOString(), type, payload });
const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
  assert.equal(++calls, 1);
  await emit({ type: "thread.started", transport: "app_server", thread_id: threadId });
  await emit({ type: "turn.started", transport: "app_server", thread_id: threadId, turn_id: turnId });
  append("session_meta", { id: threadId, cli_version: "0.146.1", cwd: root });
  append("event_msg", { type: "task_started", turn_id: turnId });
  append("response_item", { type: "message", role: "user", content: [] });
  append("turn_context", { turn_id: turnId, cwd: root });
  const mission = repository.getMission(options.missionId!)!;
  recovery.markAppServerExecution(mission.id, options.attemptId!, "stopped-script-execution");
  const parsed: any = { modelId: "fixture", stream: true, options: {},
    context: { messages: [], tools: [], systemPrompt: [`<environment_context><cwd>${root}</cwd><sandbox_mode>workspace-write</sandbox_mode></environment_context>`] },
    _rawBody: { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }) }, input: [] },
  };
  const active = { threadId, turnId, readOnlyCommandRequests: new Map() };
  const itemEvent = (method: string, item: unknown) => decode(active, { method, params: { threadId, turnId, item } }, emit);
  if (revisionChain) {
    const metadata = { turn_id: turnId };
    const patch = async (id: string, update: boolean) => {
      await Bun.sleep(5);
      const content = update ? "return $true\n" : "return $false\n";
      const text = update ? "*** Begin Patch\n*** Update File: check.ps1\n@@\n-return $false\n+return $true\n*** End Patch"
        : "*** Begin Patch\n*** Add File: check.ps1\n+return $false\n*** End Patch";
      recovery.prepareToolBatch(parsed, [{ callId: id, wireName: "apply_patch", freeform: true, input: text }], id + "-trace");
      const call = { type: "custom_tool_call", name: "apply_patch", status: "completed", call_id: id, input: text,
        internal_chat_message_metadata_passthrough: metadata };
      append("response_item", call);
      const diff = update ? "@@ -1 +1 @@\n-return $false\n+return $true\n" : content;
      const changes = [{ path: join(root, "check.ps1"), kind: update ? { type: "update", move_path: null } : { type: "add" }, diff }];
      await itemEvent("item/started", { id, type: "fileChange", status: "inProgress", changes });
      writeFileSync(join(root, "check.ps1"), content); // Fixture bytes, never apply/execute a tool.
      const stdout = `Success. Updated the following files:\n${update ? "M" : "A"} check.ps1\n`;
      append("event_msg", { type: "patch_apply_end", call_id: id, turn_id: turnId, success: true, status: "completed", stderr: "", stdout,
        changes: { [join(root, "check.ps1")]: update ? { type: "update", unified_diff: diff, move_path: null } : { type: "add", content } } });
      await itemEvent("item/completed", { id, type: "fileChange", status: "completed", changes });
      const result = { type: "custom_tool_call_output", call_id: id, output: `Exit code: 0\nWall time: 0.01 seconds\nOutput:\n${stdout}`,
        internal_chat_message_metadata_passthrough: metadata };
      append("response_item", result); parsed._rawBody.input.push(call, result);
    };
    await patch("stopped-script-add", false);
    await Bun.sleep(5);
    const id = "stopped-script-original";
    recovery.prepareToolBatch(parsed, [{ callId: id, wireName: "shell_command", freeform: false, arguments: input }], id + "-trace");
    const call = { type: "function_call", name: "shell_command", call_id: id, arguments: JSON.stringify(input),
      internal_chat_message_metadata_passthrough: metadata };
    append("response_item", call);
    await itemEvent("item/started", { id, type: "commandExecution", command, cwd: root, status: "inProgress", exitCode: null, aggregatedOutput: "" });
    await itemEvent("item/completed", { id, type: "commandExecution", command, cwd: root, status: "completed", exitCode: 0, aggregatedOutput: "False\n" });
    const result = { type: "function_call_output", call_id: id, output: "Exit code: 0\nWall time: 0.01 seconds\nOutput:\nFalse\n",
      internal_chat_message_metadata_passthrough: metadata };
    append("response_item", result); parsed._rawBody.input.push(call, result);
    await patch("stopped-script-update", true);
    await Bun.sleep(5);
  }
  const batch = recovery.prepareToolBatch(parsed, [{ callId, wireName: "shell_command", freeform: false, arguments: input }], "stopped-script-trace");
  operationId = batch!.operations[0]!.id;
  if (!unstarted) {
  append("response_item", { type: "function_call", name: "shell_command", call_id: callId,
    arguments: JSON.stringify(input), internal_chat_message_metadata_passthrough: { turn_id: turnId } });
  await decode({ threadId, turnId, readOnlyCommandRequests: new Map() }, { method: "item/started",
    params: { threadId, turnId, item: { id: callId, type: "commandExecution", command,
      status: "inProgress", exitCode: null, aggregatedOutput: "" } } }, emit);
  if (declined) {
    const approvals = new ApprovalLifecycleService(db, repository);
    const operation = repository.getOperation(operationId)!;
    const request = { id: "fixture-denial", method: "item/commandExecution/requestApproval" as const,
      params: { threadId, turnId, itemId: callId, startedAtMs: Date.now(), command, cwd: root } };
    const approval = approvals.observeServerRequest(request, { conversationId: mission.conversationId,
      missionId: operation.missionId, stepId: operation.stepId, attemptId: operation.attemptId, operationId });
    approvals.recordDecision({ approvalId: approval.id, conversationId: approval.conversationId,
      decision: "decline", expectedVersion: approval.version });
    // Delivery is simulated, not a transport send. Persistence uses the real service.
    approvals.markResponseSent(approval.id, approval.conversationId);
    approvals.observeResolvedNotification({ requestId: request.id, threadId });
    await itemEvent("item/completed", { id: callId, type: "commandExecution", command,
      status: "declined", exitCode: null, aggregatedOutput: "" });
  }
  append("response_item", { type: "function_call_output", call_id: callId,
    output: declined ? "exec command rejected by user" : "Wall time: 0.01 seconds\naborted by user", internal_chat_message_metadata_passthrough: { turn_id: turnId } });
  }
  append("event_msg", { type: "turn_aborted", turn_id: turnId, reason: "interrupted" });
  return { exitCode: 1, cancelled: true, executionClosed, threadId, stderr: "" };
} };
const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "fixture.log")),
  undefined, recovery, undefined, undefined, undefined, undefined, durable);
try {
  const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  await manager.submitTurn(conversation.id, "Read the isolated fixture.");
  const deadline = Date.now() + 2000;
  while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(5);
  assert.equal(manager.activeTurnCount(), 0); assert.equal(calls, 1);
  const operation = repository.getOperation(operationId)!;
  assert.equal(operation.status, unstarted || declined ? "CANCELLED" : "PREPARED"); assert.equal(operation.version, declined ? 3 : 2);
  if (revisionChain) {
    assert.equal(repository.listOperations(operation.missionId).length, 4);
    assert((operation.expectedEffect as any).scriptRevisionLineage);
    assert.equal((operation.observedEffect as any)?.codexExecutionCwd, undefined);
  }
  assert.deepEqual(operation.output, declined ? { approvalDecision: "DECLINED", approvalPhase: "TOOL_EXECUTION", executed: false }
    : unstarted ? { cancelled: true, reason: "USER_STOP_REQUESTED" } : null);
  assert.equal(operation.observedEffect, unstarted ? null : operation.observedEffect);
  assert.equal(repository.getMission(operation.missionId)!.status, unstarted || declined ? "CANCELLED" : "WAITING_USER");
  assert.equal(repository.listAttempts(operation.missionId).at(-1)!.status, "INTERRUPTED");
  assert.equal(durable.assessAutomaticMissionRecovery(operation.missionId).allowed, false);
  const rollout = join(codexHome, "sessions", "stopped-script-thread.jsonl");
  mkdirSync(join(codexHome, "sessions"), { recursive: true });
  writeFileSync(rollout, wire.map(value=>JSON.stringify(value)).join("\n") + "\n");
  db.upsertSessionLink({ conversationId: conversation.id, codexThreadId: threadId, rolloutPath: rollout,
    resumable: true, imported: false, cliVersion: "0.146.1", source: "workbench", verifiedAt: new Date().toISOString() });
  const flush = new MissionJournalFlusher(db, join(root, "workbench/mission-recovery.jsonl")).flush();
  assert.equal(flush.pendingRecords, 0);
  const evidence = { syntheticWire: true, physicalExecution: false, calls, executionClosed, rollout,
    mission: repository.getMission(operation.missionId), step: db.sqlite.query("SELECT * FROM mission_steps WHERE id=?").get(operation.stepId),
    attempts: repository.listAttempts(operation.missionId), operation, operations: repository.listOperations(operation.missionId), revisionChain, unstarted, declined,
    approvals: db.sqlite.query("SELECT * FROM approval_requests").all(), approvalEvents: db.sqlite.query("SELECT * FROM approval_events").all(),
    dispatches: db.sqlite.query("SELECT * FROM dispatch_attempts").all(),
    checkpoints: repository.listCheckpoints(operation.missionId), messages: db.listMessages(conversation.id) };
  writeFileSync(join(root, "writer-shape.json"), JSON.stringify(evidence, null, 2) + "\n");
  // Wait for the real test lease to expire; never clear or backdate ledger rows.
  const remaining = Date.parse(evidence.mission!.leaseExpiresAt!) - Date.now() + 30;
  assert(remaining < 4000); if (remaining > 0) await Bun.sleep(remaining);
  console.log(JSON.stringify({ operationId, missionId: operation.missionId, conversationId: conversation.id, rollout }));
} finally { db.close(); }

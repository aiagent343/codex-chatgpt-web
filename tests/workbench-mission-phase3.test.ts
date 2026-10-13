import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator, classifyOperationSafety, isInternalProtocolTool,
  postToolRecoveryBackoffMs } from "../src/workbench/mission/post-tool-recovery";
import { isOperationTerminal } from "../src/workbench/mission/types";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import type { CodexParsedRequest } from "../src/types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cww-phase3-")); roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository);
  const context = coordinator.createTurnMission({ conversationId: conversation.id, title: "phase3", goal: "recover safely", threadId: "thread-phase3" });
  return { root, database, conversation, repository, coordinator, context };
}

function request(command: string, callId = `call-${command}`): BrokerToolRequest {
  return { callId, wireName: "shell_command", freeform: false, arguments: { command } };
}

function parsed(input: unknown[]): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: { messages: [], tools: [{ type: "function", name: "shell_command", description: "shell", parameters: { type: "object" } }] },
    _rawBody: {
      model: "gpt-5.6-sol",
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread-phase3", turn_id: "turn-phase3" }) },
      input,
    },
  } as unknown as CodexParsedRequest;
}

describe("Mission Runtime Phase 3 durable operations", () => {
  test("the authoritative terminal predicate rejects completed, cancelled, and forward-compatible skipped states", () => {
    expect(isOperationTerminal("COMPLETED")).toBe(true);
    expect(isOperationTerminal("CANCELLED")).toBe(true);
    expect(isOperationTerminal("SKIPPED")).toBe(true);
    expect(isOperationTerminal("PREPARED")).toBe(false);
    expect(isOperationTerminal("FAILED")).toBe(false);
    expect(isOperationTerminal("UNKNOWN")).toBe(false);
  });

  test("tool_search is an internal protocol call and never becomes a durable business operation", () => {
    const { database, repository, coordinator, context } = fixture();
    const request: BrokerToolRequest = { callId: "call-search", wireName: "tool_search", freeform: false,
      arguments: { query: "Completion Verifier" } };
    expect(isInternalProtocolTool(request.wireName)).toBe(true);
    const batch = coordinator.prepareToolBatch(parsed([]), [request], "browser-search")!;
    expect(batch.operations).toEqual([]);
    expect(batch.replayedCompleted).toEqual([]);
    coordinator.markBatchDispatched(batch);
    expect(repository.listOperations(context.mission.id)).toEqual([]);
    database.close();
  });

  test("duplicate and distinct tool_search identities create zero durable rows", () => {
    const { database, repository, coordinator, context } = fixture();
    const searches: BrokerToolRequest[] = [
      { callId: "call-search-a", wireName: "tool_search", freeform: false, arguments: { query: "verifier" } },
      { callId: "call-search-duplicate", wireName: "tool_search", freeform: false, arguments: { query: "verifier" } },
      { callId: "call-search-b", wireName: "tool_search", freeform: false, arguments: { query: "mission completion" } },
    ];
    const batch = coordinator.prepareToolBatch(parsed([]), searches, "browser-searches")!;
    coordinator.markBatchDispatched(batch);
    expect(repository.listOperations(context.mission.id)).toHaveLength(0);
    database.close();
  });

  test("completed operation is returned from durable state and never prepared for replay", () => {
    const { database, repository, coordinator, context } = fixture();
    const tool = request("Get-Date", "call-date");
    const batch = coordinator.prepareToolBatch(parsed([]), [tool], "browser-a")!;
    expect(batch.operations).toHaveLength(1);
    expect(batch.operations[0]?.status).toBe("PREPARED");
    coordinator.markBatchDispatched(batch);
    expect(repository.getOperation(batch.operations[0]!.id)?.status).toBe("DISPATCHED");
    coordinator.persistToolOutputs(parsed([{ type: "function_call_output", call_id: "call-date", output: "Tuesday" }]));
    const completed = repository.getOperation(batch.operations[0]!.id)!;
    expect(completed.status).toBe("COMPLETED");
    expect(completed.outputHash).toHaveLength(64);
    const replay = coordinator.prepareToolBatch(parsed([]), [request("Get-Date", "call-replay")], "browser-b")!;
    expect(replay.operations).toHaveLength(0);
    expect(replay.replayedCompleted.map(operation => operation.id)).toEqual([completed.id]);
    const checkpointEvents = database.sqlite.query("SELECT event_type,state_json FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence")
      .all(context.mission.id) as Array<{ event_type: string; state_json: string }>;
    expect(checkpointEvents.some(row => row.event_type === "TOOL_COMPLETED")).toBe(true);
    database.close();
  });

  test("cancelled operation is terminal and cannot re-enter a dispatch batch", () => {
    const { database, repository, coordinator, context } = fixture();
    const tool = request("Get-Date", "call-cancelled");
    const batch = coordinator.prepareToolBatch(parsed([]), [tool], "browser-cancel")!;
    const cancelled = repository.transitionOperation(
      batch.operations[0]!.id, "CANCELLED", context.mission.fencingToken,
      { output: { cancelled: true, reason: "pause" } },
    );
    const replay = coordinator.prepareToolBatch(
      parsed([]), [request("Get-Date", "call-cancelled-replay")], "browser-replay")!;
    expect(replay.operations).toEqual([]);
    expect(replay.replayedCompleted).toEqual([]);
    expect(replay.replayedTerminal.map(operation => operation.id)).toEqual([cancelled.id]);
    coordinator.markBatchDispatched(replay);
    expect(repository.getOperation(cancelled.id)?.status).toBe("CANCELLED");
    database.close();
  });

  test("multiple completed tools and failed tool output remain completed while correction gets a new identity", () => {
    const { database, repository, coordinator } = fixture();
    const tools = [request("Get-ChildItem", "call-1"), request("Get-Content README.md", "call-2"), request("Get-Dat", "call-3")];
    const batch = coordinator.prepareToolBatch(parsed([]), tools, "browser-many")!;
    coordinator.markBatchDispatched(batch);
    for (const tool of tools) coordinator.persistToolOutputs(parsed([{
      type: "function_call_output", call_id: tool.callId,
      output: tool.callId === "call-3" ? "CommandNotFoundException" : "ok",
    }]));
    const completed = repository.listOperations(batch.context.mission.id);
    expect(completed).toHaveLength(3);
    expect(completed.every(operation => operation.status === "COMPLETED")).toBe(true);
    const corrected = coordinator.prepareToolBatch(parsed([]), [request("Get-Date", "call-4")], "browser-corrected")!;
    expect(corrected.operations[0]?.id).not.toBe(completed[2]?.id);
    expect(corrected.operations[0]?.canonicalInputHash).not.toBe(completed[2]?.canonicalInputHash);
    database.close();
  });

  test("safety classes implement safe retry, verification, and unknown non-idempotent waiting", () => {
    const read = fixture();
    const readBatch = read.coordinator.prepareToolBatch(parsed([]), [request("Get-Process", "call-read")], "read")!;
    read.coordinator.markBatchDispatched(readBatch);
    expect(read.coordinator.reconcileOperation(readBatch.operations[0]!.id).action).toBe("RETRY_SAFE");
    read.database.close();

    const idem = fixture();
    const operation = idem.repository.prepareOperation({ missionId: idem.context.mission.id, stepId: idem.context.step.id,
      attemptId: idem.context.attempt.id, operationKey: "idem", toolName: "put", safetyClass: "IDEMPOTENT",
      operationInput: { key: "stable" } }, idem.context.mission.fencingToken);
    idem.repository.transitionOperation(operation.id, "DISPATCHING", idem.context.mission.fencingToken);
    idem.repository.transitionOperation(operation.id, "DISPATCHED", idem.context.mission.fencingToken);
    expect(idem.coordinator.reconcileOperation(operation.id).action).toBe("RETRY_SAFE");
    idem.database.close();

    const verify = fixture();
    const verifiable = verify.repository.prepareOperation({ missionId: verify.context.mission.id, stepId: verify.context.step.id,
      attemptId: verify.context.attempt.id, operationKey: "verify", toolName: "write", safetyClass: "VERIFIABLE_SIDE_EFFECT",
      operationInput: { path: "x" } }, verify.context.mission.fencingToken);
    verify.repository.transitionOperation(verifiable.id, "DISPATCHING", verify.context.mission.fencingToken);
    verify.repository.transitionOperation(verifiable.id, "DISPATCHED", verify.context.mission.fencingToken);
    expect(verify.coordinator.reconcileOperation(verifiable.id, { verifyEffect: () => ({ completed: true, output: { ok: true } }) }).action)
      .toBe("COMPLETED_BY_VERIFICATION");
    verify.database.close();

    const unsafe = fixture();
    const nonIdempotent = unsafe.repository.prepareOperation({ missionId: unsafe.context.mission.id, stepId: unsafe.context.step.id,
      attemptId: unsafe.context.attempt.id, operationKey: "unsafe", toolName: "send_email", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT",
      operationInput: { message: "once" } }, unsafe.context.mission.fencingToken);
    unsafe.repository.transitionOperation(nonIdempotent.id, "DISPATCHING", unsafe.context.mission.fencingToken);
    unsafe.repository.transitionOperation(nonIdempotent.id, "DISPATCHED", unsafe.context.mission.fencingToken);
    expect(unsafe.coordinator.reconcileOperation(nonIdempotent.id).action).toBe("WAITING_USER");
    expect(unsafe.repository.getOperation(nonIdempotent.id)?.status).toBe("UNKNOWN");
    expect(unsafe.repository.getMission(unsafe.context.mission.id)?.status).toBe("WAITING_USER");
    unsafe.database.close();
  });

  test("file, git, and artifact effects reconcile by durable identity without a second dispatch", () => {
    const { root, database, repository, coordinator, context } = fixture();
    const file = join(root, "phase3-idempotency-test.txt");
    const content = "PHASE3_WRITE_ONCE\r\n";
    writeFileSync(file, content);
    const fileHash = createHash("sha256").update(readFileSync(file)).digest("hex");
    const fileOperation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "file-write", toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
      operationInput: { path: file, content }, expectedEffect: { path: file, sha256: fileHash } }, context.mission.fencingToken);
    repository.transitionOperation(fileOperation.id, "DISPATCHING", context.mission.fencingToken);
    repository.transitionOperation(fileOperation.id, "DISPATCHED", context.mission.fencingToken);
    const fileResult = coordinator.reconcileOperation(fileOperation.id, { verifyEffect: operation => {
      const expected = operation.expectedEffect as { sha256: string };
      const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
      return { completed: actual === expected.sha256, output: { path: file, sha256: actual }, observedEffect: { sha256: actual } };
    } });
    expect(fileResult.action).toBe("COMPLETED_BY_VERIFICATION");
    expect(readFileSync(file, "utf8")).toBe(content);

    const repo = join(root, "git-repo");
    Bun.spawnSync(["git", "init", repo]);
    Bun.spawnSync(["git", "-C", repo, "config", "user.email", "phase3@example.invalid"]);
    Bun.spawnSync(["git", "-C", repo, "config", "user.name", "Phase3 Test"]);
    writeFileSync(join(repo, "tracked.txt"), "once\n");
    Bun.spawnSync(["git", "-C", repo, "add", "tracked.txt"]);
    Bun.spawnSync(["git", "-C", repo, "commit", "-m", "once"]);
    const commit = new TextDecoder().decode(Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout).trim();
    const gitOperation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "git-commit", toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
      operationInput: { repo, message: "once" }, expectedEffect: { commit } }, context.mission.fencingToken);
    repository.transitionOperation(gitOperation.id, "DISPATCHING", context.mission.fencingToken);
    repository.transitionOperation(gitOperation.id, "DISPATCHED", context.mission.fencingToken);
    expect(coordinator.reconcileOperation(gitOperation.id, { verifyEffect: operation => {
      const head = new TextDecoder().decode(Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout).trim();
      return { completed: head === (operation.expectedEffect as { commit: string }).commit, output: { commit: head } };
    } }).action).toBe("COMPLETED_BY_VERIFICATION");
    expect(new TextDecoder().decode(Bun.spawnSync(["git", "-C", repo, "rev-list", "--count", "HEAD"]).stdout).trim()).toBe("1");

    const artifactPath = join(root, "artifact.pptx");
    writeFileSync(artifactPath, "pptx-once");
    const artifactHash = createHash("sha256").update(readFileSync(artifactPath)).digest("hex");
    const artifactOperation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "artifact", toolName: "pptx_artifact", safetyClass: "VERIFIABLE_SIDE_EFFECT",
      operationInput: { artifactId: "artifact-uuid" }, expectedEffect: { artifactId: "artifact-uuid", path: artifactPath, sha256: artifactHash } }, context.mission.fencingToken);
    repository.transitionOperation(artifactOperation.id, "DISPATCHING", context.mission.fencingToken);
    repository.transitionOperation(artifactOperation.id, "DISPATCHED", context.mission.fencingToken);
    expect(coordinator.reconcileOperation(artifactOperation.id, { verifyEffect: operation => {
      const effect = operation.expectedEffect as { path: string; sha256: string; artifactId: string };
      const actual = createHash("sha256").update(readFileSync(effect.path)).digest("hex");
      return { completed: actual === effect.sha256, output: { artifactId: effect.artifactId, sha256: actual } };
    } }).action).toBe("COMPLETED_BY_VERIFICATION");
    database.close();
  });

  test("recovery envelope is bounded, current-step scoped, fenced, and budgets are exponential", () => {
    const { database, repository, coordinator, context } = fixture();
    const batch = coordinator.prepareToolBatch(parsed([]), [request("Get-Date", "call-envelope")], "browser-a")!;
    coordinator.markBatchDispatched(batch);
    coordinator.persistToolOutputs(parsed([{ type: "function_call_output", call_id: "call-envelope", output: "done" }]));
    const envelope = coordinator.startRecovery(context, { errorClass: "capacity", previousBrowserTurnId: "browser-a",
      newBrowserTurnId: "browser-b", modelRoute: "gpt-5.6-sol", effort: "high", originalDecisionContextHash: "hash" });
    expect(envelope).toMatchObject({ schemaVersion: 1, missionId: context.mission.id, stepId: context.step.id,
      previousBrowserTurnId: "browser-a", newBrowserTurnId: "browser-b", recoveryAttempt: 1, errorClass: "capacity" });
    expect(envelope.completedOperations).toHaveLength(1);
    expect(envelope.continuationNonce).toHaveLength(32);
    expect(postToolRecoveryBackoffMs("capacity", 1)).toBe(5_000);
    expect(postToolRecoveryBackoffMs("capacity", 2)).toBe(10_000);
    const staleToken = context.mission.fencingToken;
    repository.takeoverExpiredMission(context.mission.id, "new-owner", 60_000, new Date(Date.now() + 25 * 60 * 60_000));
    expect(() => repository.checkpoint({ missionId: context.mission.id, eventType: "MODEL_CONTINUATION", state: {} }, staleToken))
      .toThrow("Stale Mission owner");
    database.close();
  });

  test("crash windows A-E reconcile without replaying uncertain side effects", () => {
    const preparedFixture = fixture();
    const prepared = preparedFixture.repository.prepareOperation({ missionId: preparedFixture.context.mission.id,
      stepId: preparedFixture.context.step.id, attemptId: preparedFixture.context.attempt.id, operationKey: "prepared",
      toolName: "read", safetyClass: "READ_ONLY", operationInput: { path: "x" } }, preparedFixture.context.mission.fencingToken);
    expect(preparedFixture.coordinator.reconcileOperation(prepared.id).action).toBe("RETRY_SAFE");
    preparedFixture.database.close();

    const dispatchingFixture = fixture();
    const dispatching = dispatchingFixture.repository.prepareOperation({ missionId: dispatchingFixture.context.mission.id,
      stepId: dispatchingFixture.context.step.id, attemptId: dispatchingFixture.context.attempt.id, operationKey: "dispatching",
      toolName: "send", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { value: 1 } }, dispatchingFixture.context.mission.fencingToken);
    dispatchingFixture.repository.transitionOperation(dispatching.id, "DISPATCHING", dispatchingFixture.context.mission.fencingToken);
    expect(dispatchingFixture.coordinator.reconcileOperation(dispatching.id).action).toBe("WAITING_USER");
    dispatchingFixture.database.close();

    const dispatchedFixture = fixture();
    const dispatched = dispatchedFixture.repository.prepareOperation({ missionId: dispatchedFixture.context.mission.id,
      stepId: dispatchedFixture.context.step.id, attemptId: dispatchedFixture.context.attempt.id, operationKey: "dispatched",
      toolName: "read", safetyClass: "READ_ONLY", operationInput: { path: "x" } }, dispatchedFixture.context.mission.fencingToken);
    dispatchedFixture.repository.transitionOperation(dispatched.id, "DISPATCHING", dispatchedFixture.context.mission.fencingToken);
    dispatchedFixture.repository.transitionOperation(dispatched.id, "DISPATCHED", dispatchedFixture.context.mission.fencingToken);
    expect(dispatchedFixture.coordinator.reconcileOperation(dispatched.id).action).toBe("RETRY_SAFE");
    dispatchedFixture.database.close();

    const actualEffectFixture = fixture();
    const effect = actualEffectFixture.repository.prepareOperation({ missionId: actualEffectFixture.context.mission.id,
      stepId: actualEffectFixture.context.step.id, attemptId: actualEffectFixture.context.attempt.id, operationKey: "effect-before-commit",
      toolName: "write", safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { path: "x" } }, actualEffectFixture.context.mission.fencingToken);
    actualEffectFixture.repository.transitionOperation(effect.id, "DISPATCHING", actualEffectFixture.context.mission.fencingToken);
    actualEffectFixture.repository.transitionOperation(effect.id, "DISPATCHED", actualEffectFixture.context.mission.fencingToken);
    expect(actualEffectFixture.coordinator.reconcileOperation(effect.id, { verifyEffect: () => ({ completed: true,
      output: { recovered: true }, observedEffect: { sha256: "known" } }) }).action).toBe("COMPLETED_BY_VERIFICATION");
    actualEffectFixture.database.close();

    const completedFixture = fixture();
    const completed = completedFixture.repository.prepareOperation({ missionId: completedFixture.context.mission.id,
      stepId: completedFixture.context.step.id, attemptId: completedFixture.context.attempt.id, operationKey: "completed",
      toolName: "write", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { value: 1 } }, completedFixture.context.mission.fencingToken);
    completedFixture.repository.transitionOperation(completed.id, "DISPATCHING", completedFixture.context.mission.fencingToken);
    completedFixture.repository.transitionOperation(completed.id, "DISPATCHED", completedFixture.context.mission.fencingToken);
    completedFixture.repository.transitionOperation(completed.id, "COMPLETED", completedFixture.context.mission.fencingToken, { output: { ok: true } });
    expect(completedFixture.coordinator.reconcileOperation(completed.id).action).toBe("RETURN_COMPLETED");
    completedFixture.database.close();
  });

  test("per-error and overall recovery budgets are bounded", () => {
    const { database, repository, coordinator, context } = fixture();
    const batch = coordinator.prepareToolBatch(parsed([]), [request("Get-Date", "call-budget")], "browser-a")!;
    coordinator.markBatchDispatched(batch);
    coordinator.persistToolOutputs(parsed([{ type: "function_call_output", call_id: "call-budget", output: "done" }]));
    expect(coordinator.canRecover(context, "capacity")).toBe(true);
    coordinator.startRecovery(context, { errorClass: "capacity", previousBrowserTurnId: "a", newBrowserTurnId: "b",
      modelRoute: "gpt-5.6-sol", effort: "high", originalDecisionContextHash: "hash" });
    expect(coordinator.canRecover(context, "capacity")).toBe(true);
    const secondEnvelope = coordinator.startRecovery(context, { errorClass: "capacity", previousBrowserTurnId: "b", newBrowserTurnId: "c",
      modelRoute: "gpt-5.6-sol", effort: "high", originalDecisionContextHash: "hash" });
    expect(coordinator.canRecover(context, "capacity")).toBe(false);
    const restartedCoordinator = new PostToolRecoveryCoordinator(repository);
    expect(restartedCoordinator.canRecover(context, "capacity")).toBe(false);
    expect(coordinator.canRecover(context, "transport_disconnect")).toBe(true);
    coordinator.finishRecovery(secondEnvelope, true);
    expect(restartedCoordinator.canRecover(context, "capacity")).toBe(true);
    database.close();
  });

  test("cwd bootstrap fails closed when more than one unbound Mission is active", () => {
    const root = mkdtempSync(join(tmpdir(), "cww-phase3-ambiguous-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const coordinator = new PostToolRecoveryCoordinator(repository);
    const first = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const second = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    coordinator.createTurnMission({ conversationId: first.id, title: "first", goal: "first" });
    coordinator.createTurnMission({ conversationId: second.id, title: "second", goal: "second" });
    expect(repository.findActiveMissionContext({ cwd: root })).toBeNull();
    database.close();
  });

  test("exhausted component recovery remains recoverable and never invents a user decision", () => {
    const { database, repository, coordinator, context } = fixture();
    const batch = coordinator.prepareToolBatch(parsed([]), [request("Get-Date", "call-exhausted")], "browser-a")!;
    coordinator.markBatchDispatched(batch);
    coordinator.persistToolOutputs(parsed([{ type: "function_call_output", call_id: "call-exhausted", output: "done" }]));
    coordinator.startRecovery(context, { errorClass: "capacity", previousBrowserTurnId: "a", newBrowserTurnId: "b",
      modelRoute: "gpt-5.6-sol", effort: "high", originalDecisionContextHash: "hash" });
    coordinator.startRecovery(context, { errorClass: "capacity", previousBrowserTurnId: "b", newBrowserTurnId: "c",
      modelRoute: "gpt-5.6-sol", effort: "high", originalDecisionContextHash: "hash" });
    coordinator.markRecoveryExhausted(context, "capacity");
    expect(repository.getMission(context.mission.id)?.status).toBe("RECOVERING");
    expect(repository.listSteps(context.mission.id)[0]?.status).toBe("RECOVERING");
    expect(repository.listAttempts(context.mission.id).at(-1)?.status).toBe("FAILED_RECOVERABLE");
    expect(repository.listCheckpoints(context.mission.id).at(-1)?.state).toMatchObject({
      missionEvent: "POST_TOOL_RECOVERY_EXHAUSTED", errorClass: "capacity",
      disposition: "COMPONENT_RECOVERY_REQUIRED", userDecisionRequired: false, overallRecoveryAttempts: 2,
    });
    database.close();
  });

  test("safety classifier defaults unknown side effects closed", () => {
    expect(classifyOperationSafety(request("Get-ComputerInfo"))).toBe("READ_ONLY");
    expect(classifyOperationSafety(request("Set-Content x.txt value"))).toBe("VERIFIABLE_SIDE_EFFECT");
    expect(classifyOperationSafety(request("[System.IO.File]::WriteAllText('x.txt','value')"))).toBe("VERIFIABLE_SIDE_EFFECT");
    const wrappedReadOnly = String.raw`"C:\Users\PC\.cache\codex\pwsh.exe" -NoProfile -Command "Write-Output 'scan'; Get-ChildItem -LiteralPath 'F:\project' | Select-Object -First 5; Get-Content -LiteralPath 'F:\project\config.json'"`;
    expect(classifyOperationSafety(request(wrappedReadOnly))).toBe("READ_ONLY");
    expect(classifyOperationSafety(request("$root='F:\\\\work'; $file=Join-Path $root 'main.py'; "
      + "$origin=Split-Path -Parent $file; Get-ChildItem -LiteralPath $origin | ForEach-Object { Write-Output $_.FullName }")))
      .toBe("READ_ONLY");
    expect(classifyOperationSafety(request("$p='.\\attachment-l1-beta.md'; Get-Content -LiteralPath $p; "
      + "(Get-Item -LiteralPath $p).Length; (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash")))
      .toBe("READ_ONLY");
    expect(classifyOperationSafety(request("Get-Content -LiteralPath .\\attachment-l1-beta.md"))).toBe("READ_ONLY");
    expect(classifyOperationSafety(request("Import-Csv -LiteralPath '.\\attachment-l2-alpha.csv' | "
      + "ConvertTo-Json -Compress; (Get-FileHash -Algorithm SHA256 -LiteralPath '.\\attachment-l2-alpha.csv').Hash")))
      .toBe("READ_ONLY");
    expect(classifyOperationSafety(request("Write-Output 'Remove-Item is attachment data'; "
      + "Get-Content -LiteralPath '.\\read-only-file.md'"))).toBe("READ_ONLY");
    expect(classifyOperationSafety(request("'attachment-l1-beta.md'; Remove-Item -LiteralPath '.\\real-target.md'")))
      .toBe("VERIFIABLE_SIDE_EFFECT");
    const wrappedMutation = String.raw`"C:\Users\PC\.cache\codex\pwsh.exe" -NoProfile -Command "Get-Content x.txt; Remove-Item x.txt"`;
    expect(classifyOperationSafety(request(wrappedMutation))).toBe("VERIFIABLE_SIDE_EFFECT");
    const wrappedUnknown = String.raw`"C:\Users\PC\.cache\codex\pwsh.exe" -NoProfile -Command "Get-Content x.txt; Invoke-Expression $value"`;
    expect(classifyOperationSafety(request(wrappedUnknown))).toBe("NON_IDEMPOTENT_SIDE_EFFECT");
    expect(classifyOperationSafety({ callId: "x", wireName: "send_email", freeform: false, arguments: {} }))
      .toBe("NON_IDEMPOTENT_SIDE_EFFECT");
  });
});

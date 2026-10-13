import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { directScriptRevision } from "../src/workbench/mission/script-revision";

// In-memory native-result fixtures and inert local script bytes. Never execute a shell or model.
function fixture(defect = "none") {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "cww-script-revision-")));
  const path = join(cwd, "check.ps1");
  writeFileSync(path, "return $false\n");
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "script-revision-fixture" });
  const conversation = db.createConversation({ cwd, model: "chatgpt-web/high", effort: "high" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, cwd, title: "fixture",
    goal: "Validate a repaired local script", threadId: "revision-thread" });
  recovery.markAppServerExecution(context.mission.id, context.attempt.id, "revision-execution");
  recovery.bindAppServerTurn(context.mission.id, context.attempt.id, "revision-thread", "revision-turn");
  const parsed: any = { modelId: "fixture", stream: true, options: {}, context: { messages: [], tools: [],
    systemPrompt: [`<environment_context><cwd>${cwd}</cwd><sandbox_mode>workspace-write</sandbox_mode></environment_context>`] },
    _rawBody: { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "revision-thread", turn_id: "revision-turn" }) }, input: [] } };
  const command = { wireName: "shell_command", freeform: false,
    arguments: { command: ".\\check.ps1", workdir: cwd } };
  const first = recovery.prepareToolBatch(parsed, [{ ...command, callId: "original-call" }], "first-trace")!;
  recovery.bindAppServerToolItem(context.mission.id, "original-call", command.arguments.command);
  const output = { status: "completed", exitCode: 0, output: "verification assertion was false" };
  recovery.settleAppServerToolItem(context.mission.id, "original-call", "completed", output, undefined,
    command.arguments.command, { threadId: "revision-thread", turnId: "revision-turn", cwd });
  parsed._rawBody.input.push({ type: "function_call", call_id: "original-call", name: "shell_command", arguments: JSON.stringify(command.arguments) },
    { type: "function_call_output", call_id: "original-call", output: "Exit code: 0\nverification assertion was false" });
  const patch = recovery.prepareToolBatch(parsed, [{ callId: "patch-call", wireName: "apply_patch", freeform: true,
    input: "*** Begin Patch\n*** Update File: check.ps1\n@@\n-return $false\n+return $true\n*** End Patch" }], "patch-trace")!;
  recovery.bindAppServerToolItem(context.mission.id, "patch-call");
  if (defect !== "same-bytes") writeFileSync(path, "return $true\n");
  recovery.settleAppServerToolItem(context.mission.id, "patch-call", "completed", { status: "completed", changes: [{
    path: defect === "unrelated-file" ? join(cwd, "other.ps1") : path,
    kind: { type: "update" }, diff: "-return $false\n+return $true" }] }, undefined, "",
    { threadId: "revision-thread", turnId: "revision-turn" });
  parsed._rawBody.input.push({ type: "custom_tool_call", call_id: "patch-call", name: "apply_patch", input: (patch.operations[0]!.input as any).input },
    { type: "custom_tool_call_output", call_id: "patch-call", output: "Success. Updated check.ps1" });
  const originalId = first.operations[0]!.id, patchId = patch.operations[0]!.id;
  const mutateObserved = (id: string, change: object) => db.sqlite.query("UPDATE mission_operations SET observed_effect_json=? WHERE id=?")
    .run(JSON.stringify({ ...(repository.getOperation(id)!.observedEffect as object), ...change }), id);
  if (["UNKNOWN", "DISPATCHED", "PREPARED", "FAILED"].includes(defect)) db.sqlite.query("UPDATE mission_operations SET status=? WHERE id=?").run(defect, originalId);
  if (defect === "no-original-native-proof") mutateObserved(originalId, { nativeCommandResultObserved: false });
  if (defect === "no-patch-native-proof") mutateObserved(patchId, { nativeFileResultObserved: false });
  if (defect === "wrong-native-id") mutateObserved(originalId, { codexItemId: "other" });
  if (defect === "wrong-native-turn") mutateObserved(patchId, { codexTurnId: "other" });
  if (defect === "wrong-native-cwd") mutateObserved(originalId, { codexExecutionCwd: tmpdir() });
  if (["empty-diff", "moved-file", "relative-patch-path"].includes(defect)) {
    const output = fOutput();
    if (defect === "empty-diff") output.changes[0].diff = "";
    if (defect === "moved-file") output.changes[0].kind.move_path = join(cwd, "other.ps1");
    if (defect === "relative-patch-path") output.changes[0].path = "check.ps1";
    db.sqlite.query("UPDATE mission_operations SET output_json=? WHERE id=?").run(JSON.stringify(output), patchId);
  }
  function fOutput(): any { return JSON.parse(JSON.stringify(repository.getOperation(patchId)!.output)); }
  if (defect === "missing-checkpoint") db.sqlite.query("DELETE FROM mission_checkpoints WHERE operation_id=? AND event_type='TOOL_COMPLETED'").run(patchId);
  if (defect === "tampered-patch-result") db.sqlite.query("UPDATE mission_operations SET output_hash=? WHERE id=?").run("0".repeat(64), patchId);
  if (defect === "tampered-original-result") db.sqlite.query("UPDATE mission_operations SET output_hash=? WHERE id=?").run("0".repeat(64), originalId);
  if (defect === "tampered-completion-checkpoint") db.sqlite.query("UPDATE mission_checkpoints SET state_hash=? WHERE operation_id=? AND event_type='TOOL_COMPLETED'").run("0".repeat(64), patchId);
  if (defect === "different-attempt") {
    const other = repository.createAttempt({ missionId: context.mission.id, stepId: context.step.id, component: "fixture-only" }, context.mission.fencingToken);
    db.sqlite.query("UPDATE mission_steps SET current_attempt_id=? WHERE id=?").run(context.attempt.id, context.step.id);
    db.sqlite.query("UPDATE mission_operations SET attempt_id=? WHERE id=?").run(other.id, patchId);
  }
  if (defect === "unacknowledged-patch") parsed._rawBody.input.pop();
  if (defect === "unacknowledged-original") parsed._rawBody.input.splice(1, 1);
  if (defect === "missing-environment") parsed.context.systemPrompt = [];
  if (defect === "no-byte-baseline") db.sqlite.query("UPDATE mission_operations SET expected_effect_json=? WHERE id=?").run(JSON.stringify({ relayCallId: "original-call" }), originalId);
  if (["unknown-sibling", "prepared-sibling", "failed-side-effect"].includes(defect)) {
    const sibling = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "unknown-sibling", toolName: "shell_command", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT",
    operationInput: { command: "other" } }, context.mission.fencingToken);
    db.sqlite.query("UPDATE mission_operations SET status=? WHERE id=?").run(defect === "unknown-sibling" ? "UNKNOWN" : defect === "failed-side-effect" ? "FAILED" : "PREPARED", sibling.id);
  }
  if (defect === "oversized-script") writeFileSync(path, Buffer.alloc(256 * 1024 + 1, 65));
  if (defect === "missing-script") unlinkSync(path);
  const run = (callId = "new-call") => recovery.prepareToolBatch(parsed, [{ ...command, callId }], "new-trace")!;
  const close = () => { db.close(); const resolved = realpathSync(cwd);
    if (!resolved.startsWith(realpathSync(tmpdir()) + sep) || !resolved.includes("cww-script-revision-")) throw Error("Unsafe fixture cleanup");
    rmSync(resolved, { recursive: true }); };
  return { cwd, path, db, repository, recovery, context, parsed, command, originalId, patchId, run, close };
}

test("completed native script repair prepares a distinct operation without changing raw arguments, safety or approval", () => {
  const f = fixture();
  try {
    const old = f.repository.getOperation(f.originalId)!;
    const next = f.run();
    expect(next.operations).toHaveLength(1); expect(next.replayedCompleted).toHaveLength(0);
    const revised = next.operations[0]!;
    expect(revised.id).not.toBe(old.id); expect(revised.canonicalInputHash).toBe(old.canonicalInputHash);
    expect(revised.input).toEqual(old.input); expect(revised.safetyClass).toBe("NON_IDEMPOTENT_SIDE_EFFECT");
    expect(revised.status).toBe("PREPARED"); expect(f.repository.getOperation(old.id)).toEqual(old);
    expect((revised.expectedEffect as any).scriptRevisionLineage).toEqual({ previousOperationId: f.originalId, patchOperationId: f.patchId });
    const durable = f.db.sqlite.query("SELECT expected_effect_json FROM mission_operations WHERE id=?").get(revised.id) as { expected_effect_json: string };
    expect(JSON.parse(durable.expected_effect_json).scriptRevisionLineage).toEqual({ previousOperationId: f.originalId, patchOperationId: f.patchId });
    expect(() => f.repository.transitionOperation(revised.id, "DISPATCHING", f.context.mission.fencingToken)).toThrow("requires an exact Approval");
    expect(f.db.sqlite.query("SELECT COUNT(*) AS n FROM approval_requests").get()).toEqual({ n: 0 });
    // Re-delivery and old call_id replay must stay bound to their immutable operations.
    expect(f.run().operations[0]!.id).toBe(revised.id);
    expect(f.run("original-call").replayedCompleted[0]!.id).toBe(old.id);
    f.recovery.bindAppServerToolItem(f.context.mission.id, "new-call", f.command.arguments.command);
    f.recovery.settleAppServerToolItem(f.context.mission.id, "new-call", "completed", { status: "completed", exitCode: 0, output: "second result" },
      undefined, f.command.arguments.command, { threadId: "revision-thread", turnId: "revision-turn", cwd: f.cwd });
    expect(f.run("yet-another-call").replayedCompleted[0]!.id).toBe(revised.id);
    expect(f.repository.getOperation(old.id)).toEqual(old);
  } finally { f.close(); }
});

for (const defect of ["same-bytes", "unrelated-file", "UNKNOWN", "DISPATCHED", "PREPARED", "FAILED",
  "no-original-native-proof", "no-patch-native-proof", "wrong-native-id", "wrong-native-turn", "different-attempt",
  "unacknowledged-patch", "unacknowledged-original", "missing-environment", "no-byte-baseline", "unknown-sibling",
  "prepared-sibling", "failed-side-effect", "wrong-native-cwd", "empty-diff", "moved-file", "relative-patch-path",
  "missing-checkpoint", "oversized-script", "missing-script", "tampered-patch-result", "tampered-original-result",
  "tampered-completion-checkpoint"]) {
  test(`script byte change cannot bypass ${defect}`, () => {
    const f = fixture(defect);
    try {
      const before = f.repository.listOperations(f.context.mission.id);
      if (["UNKNOWN", "DISPATCHED", "PREPARED", "FAILED"].includes(defect)) {
        expect(() => f.run()).toThrow("script_operation_reconciliation_required");
      } else {
        const result = f.run();
        expect(result.operations.every(op => op.id === f.originalId)).toBe(true);
      }
      expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
    } finally { f.close(); }
  });
}

test("only a bare direct script in the trusted workspace may be fingerprinted", () => {
  const f = fixture();
  try {
    for (const command of [".\\check.ps1; echo other", ".\\check.ps1 arg", "..\\check.ps1", "check.ps1", "& '.\\check.ps1'", ".\\sub\\check.ps1"]) {
      expect(directScriptRevision(f.parsed, "shell_command", { command, workdir: f.cwd })).toBeNull();
    }
    expect(directScriptRevision(f.parsed, "functions.shell_command", f.command.arguments)).toBeNull();
    expect(directScriptRevision(f.parsed, "shell_command", { ...f.command.arguments, workdir: "." })).toBeNull();
    expect(directScriptRevision(f.parsed, "shell_command", { ...f.command.arguments, workdir: tmpdir() })).toBeNull();
    expect(directScriptRevision(f.parsed, "shell_command", { command: f.command.arguments.command })?.bytes).toBeGreaterThan(0);
  } finally { f.close(); }
});

// Exercise actual writer terminal paths, not SQL relabelling a completed result.
// These prove retained shapes only; startup-reader admission is separate.
test("script revision terminal native failure retains snapshot lineage and failed identity", () => {
  const f = fixture();
  try {
    const original = f.repository.getOperation(f.originalId)!;
    const revised = f.run().operations[0]!;
    f.recovery.bindAppServerToolItem(f.context.mission.id, "new-call", f.command.arguments.command);
    const output = { status: "failed", exitCode: 1, output: "fixture assertion failed after partial work" };
    const failed = f.recovery.settleAppServerToolItem(f.context.mission.id, "new-call", "failed", output,
      undefined, f.command.arguments.command, { threadId: "revision-thread", turnId: "revision-turn", cwd: f.cwd })!;
    expect(failed.status).toBe("FAILED"); expect(failed.version).toBe(3);
    expect(failed.completedAt).toBeNull(); expect(failed.dispatchStartedAt).toBeNull();
    expect(failed.expectedEffect).toEqual(revised.expectedEffect); expect(failed.output).toEqual(output);
    expect((failed.observedEffect as any).nativeCommandResultObserved).toBe(true);
    expect(failed.safetyClass).toBe("NON_IDEMPOTENT_SIDE_EFFECT");
    const cps = f.repository.listCheckpoints(f.context.mission.id).filter(c => c.operationId === revised.id);
    expect(cps.map(c => c.eventType)).toEqual(["TOOL_DECISION", "MISSION_STATE_CHANGE", "TOOL_DISPATCHED", "MISSION_STATE_CHANGE"]);
    expect((cps.at(-1)!.state as any).status).toBe("FAILED");
    // FAILED is deliberately not in the global terminal predicate: safe reads
    // can be reopened elsewhere. Refuse before the adapter's wire boundary;
    // returning this same FAILED row alone would still emit another native call.
    expect(() => f.run("after-failure-call")).toThrow("script_operation_reconciliation_required");
    expect(() => f.repository.transitionOperation(revised.id, "DISPATCHING", f.context.mission.fencingToken))
      .toThrow("Invalid operation transition: FAILED -> DISPATCHING");
    expect(f.repository.getOperation(f.originalId)).toEqual(original);
    expect(f.repository.getOperation(revised.id)).toEqual(failed);
  } finally { f.close(); }
});

test("script revision terminal correlated stop preserves unknown-execution PREPARED bytes", () => {
  const f = fixture();
  try {
    const revised = f.run().operations[0]!;
    f.recovery.bindAppServerToolItem(f.context.mission.id, "new-call", f.command.arguments.command);
    const before = f.repository.getOperation(revised.id)!;
    const result = f.recovery.cancelConversationMissions(f.context.mission.conversationId);
    expect(before.status).toBe("PREPARED"); expect(before.version).toBe(2);
    expect(f.repository.getOperation(revised.id)).toEqual(before);
    expect(result.waitingUserMissionIds).toEqual([f.context.mission.id]);
    expect(result.cancelledMissionIds).toHaveLength(0);
    expect(f.repository.getMission(f.context.mission.id)!.status).toBe("WAITING_USER");
  } finally { f.close(); }
});

for (const failed of [false, true]) test(`uncertain script preflight rejects mixed batch atomically (failed=${failed})`, () => {
  const f = fixture();
  try {
    f.run();
    f.recovery.bindAppServerToolItem(f.context.mission.id, "new-call", f.command.arguments.command);
    if (failed) f.recovery.settleAppServerToolItem(f.context.mission.id, "new-call", "failed",
      { status: "failed", exitCode: 1, output: "partial work" }, undefined, f.command.arguments.command,
      { threadId: "revision-thread", turnId: "revision-turn", cwd: f.cwd });
    const before = f.repository.listOperations(f.context.mission.id);
    // Missing current bytes must not erase the existing script-family boundary.
    unlinkSync(f.path);
    expect(() => f.recovery.prepareToolBatch(f.parsed, [
      { callId: "distinct-read", wireName: "shell_command", freeform: false, arguments: { command: "Get-Location" } },
      { ...f.command, callId: "after-uncertain-call" },
    ], "mixed-repeat")).toThrow("script_operation_reconciliation_required");
    expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
    expect(() => f.run("new-call")).toThrow("script_operation_reconciliation_required");
    expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
  } finally { f.close(); }
});

test("native safe read failure still reopens the same operation without changing script failures", () => {
  const f = fixture();
  try {
    const read = { callId: "read-one", wireName: "shell_command", freeform: false, arguments: { command: "Get-Location" } };
    const batch = f.recovery.prepareToolBatch(f.parsed, [read], "read-trace")!;
    f.recovery.bindAppServerToolItem(f.context.mission.id, "read-one", read.arguments.command);
    const failed = f.recovery.settleAppServerToolItem(f.context.mission.id, "read-one", "failed",
      { status: "failed", exitCode: 1, output: "read failed" }, undefined, read.arguments.command,
      { threadId: "revision-thread", turnId: "revision-turn", cwd: f.cwd })!;
    expect(failed.status).toBe("FAILED"); expect(failed.safetyClass).toBe("READ_ONLY");
    const next = f.recovery.prepareToolBatch(f.parsed, [{ ...read, callId: "read-two" }], "retry-read")!;
    expect(next.operations).toHaveLength(1); expect(next.operations[0]!.id).toBe(batch.operations[0]!.id);
    expect(next.operations[0]!.status).toBe("PREPARED");
  } finally { f.close(); }
});

test("script revision terminal unstarted stop cancels without inventing execution", () => {
  const f = fixture();
  try {
    const revised = f.run().operations[0]!;
    const result = f.recovery.cancelConversationMissions(f.context.mission.conversationId);
    const cancelled = f.repository.getOperation(revised.id)!;
    expect(cancelled.status).toBe("CANCELLED"); expect(cancelled.version).toBe(2);
    expect(cancelled.expectedEffect).toEqual(revised.expectedEffect);
    expect(cancelled.observedEffect).toBeNull(); expect(cancelled.completedAt).toBeNull();
    expect(cancelled.dispatchStartedAt).toBeNull();
    expect(result.cancelledMissionIds).toEqual([f.context.mission.id]);
    expect(result.waitingUserMissionIds).toHaveLength(0);
  } finally { f.close(); }
});

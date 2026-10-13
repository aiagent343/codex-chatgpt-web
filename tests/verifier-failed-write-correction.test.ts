import { afterEach, expect, test as bunTest } from "bun:test";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import source from "./fixtures/failed-write-correction-chain.json";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import { missionOperationTrustedForVerification } from "../src/workbench/mission/tool-evidence";
import type { MissionOperationRecord, OperationSafetyClass } from "../src/workbench/mission/types";

// Real four-call Tool Results are evidence DATA, never executed. Only a memory DB
// and owned fixture files are changed; the consumed ordinary-UI ledger is untouched.
const fixtures: Array<{ db: WorkbenchDatabase; root: string }> = [];
const test = process.platform === "win32" ? bunTest : bunTest.skip;


// Newly observed ordinary-UI r3 final read (2026-10-09, four real calls):
// ReadAllBytes and ReadAllText refer to the same inline literal path. These are
// isolated fixture variations, never re-execution or rewriting of the original run.
function inlineByteRead(file: string, label = "TEXT=") {
  return "$bytes = [System.IO.File]::ReadAllBytes((Join-Path (Get-Location) '" + file
    + "')); $text = [System.IO.File]::ReadAllText((Join-Path (Get-Location) '" + file
    + "'), [System.Text.Encoding]::UTF8); [Convert]::ToHexString($bytes); Write-Output ('" + label + "' + $text)";
}
for (const [file, partial, final] of [["partial.txt", "PHASE=partial", "PHASE=complete"],
  ["中文结果.txt", "阶段 17", "完成◉😀 101 "]]) test("inline byte-read correction resolves effect only: " + file, () => {
  const f = fixture(file, partial, final);
  input(f, 3, inlineByteRead(file));
  output(f, 3, { output: Buffer.from(final).toString("hex").toUpperCase() + "\r\nTEXT=" + final + "\r\n" });
  const before = f.repository.listOperations(f.context.mission.id);
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
  expect(result.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe("PASS");
  expect(result.evidence.find(e => e.kind === "FAILED_WRITE_CORRECTION_VERIFIED")).toMatchObject({ sourceId: f.operations[0]!.id, trusted: false });
  expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
  expect(missionOperationTrustedForVerification(f.operations[0]!)).toBe(false);
  expect(new MissionCompletionCoordinator(f.recovery).begin(f.context.mission.id, "Failed once, observed and corrected once.", f.root).action).toBe("MODEL_VERIFY");
});
for (const defect of ["bytes-target", "text-target", "alias", "overwrite", "encoding", "fake-hex", "quoted-read",
  "extra-effect", "unbound-text", "output-mismatch", "automatic-var", "byte-case"]) test("inline byte-read rejects: " + defect, () => {
  const f = fixture(); let command = inlineByteRead(f.file);
  if (defect === "bytes-target") command = command.replace("'partial.txt'", "'other.txt'");
  else if (defect === "text-target") command = command.replace("'partial.txt'),", "'other.txt'),");
  else if (defect === "alias") command = command.replaceAll("$text", "$BYTES");
  else if (defect === "overwrite") command = command.replace("[Convert]", "$bytes = [byte[]](1,2); [Convert]");
  else if (defect === "encoding") command = command.replace("::UTF8", "::Unicode");
  else if (defect === "fake-hex") command = command.replace("[Convert]::ToHexString($bytes)", "'50484153453D636F6D706C657465'");
  else if (defect === "quoted-read") command = "Write-Output '" + command + "'";
  else if (defect === "extra-effect") command += "; Remove-Item other.txt";
  else if (defect === "unbound-text") command = command.replace("'TEXT=' + $text", "'TEXT=' + $other");
  else if (defect === "automatic-var") command = command.replaceAll("$bytes", "$HOME");
  input(f, 3, command);
  output(f, 3, { output: defect === "output-mismatch" ? "claimed\r\n" : defect === "byte-case"
    ? "50484153453d636f6d706c657465\r\nTEXT=PHASE=complete\r\n" : "50484153453D636F6D706C657465\r\nTEXT=PHASE=complete\r\n" });
  expect(resolution(f)).toBe("FAIL");
});
test("inline byte-read permits fresh variable names and labels", () => {
  const f = fixture();
  input(f, 3, inlineByteRead(f.file, "内容=").replaceAll("$bytes", "$octets").replaceAll("$text", "$decoded"));
  output(f, 3, { output: "50484153453D636F6D706C657465\r\n内容=PHASE=complete\r\n" });
  expect(resolution(f)).toBe("PASS");
});
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.db.close(); const target = realpathSync(f.root);
    if (!target.startsWith(realpathSync(tmpdir()) + sep) || !target.includes("verifier-correction-")) throw Error("Unsafe cleanup");
    rmSync(target, { recursive: true });
  }
});
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function fixture(file = "partial.txt", partial = "PHASE=partial", final = "PHASE=complete") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verifier-correction-")));
  const db = new WorkbenchDatabase(":memory:"); fixtures.push({ db, root });
  const conversation = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(db), recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "correction-fixture" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "fixture",
    goal: "Report a controlled failure, independently observed partial effect, one correction and final bytes truthfully.", cwd: root, threadId: "fixture-thread" });
  recovery.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-execution");
  recovery.bindAppServerTurn(context.mission.id, context.attempt.id, "fixture-thread", "fixture-turn");
  const operations: MissionOperationRecord[] = [];
  for (const [index, row] of source.operations.entries()) {
    expect(hash(row.output)).toBe(row.outputHash);
    const input = { command: row.input.command.replaceAll("partial.txt", file).replaceAll("PHASE=partial", partial).replaceAll("PHASE=complete", final) };
    const call = "correction-item-" + index;
    const op = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id, attemptId: context.attempt.id,
      operationKey: call, toolName: row.toolName, safetyClass: row.safetyClass as OperationSafetyClass,
      operationInput: input, expectedEffect: { relayCallId: call } }, context.mission.fencingToken);
    recovery.bindAppServerToolItem(context.mission.id, call, input.command);
    const output = { ...row.output };
    if (index === 1) output.output = partial + "\r\n";
    if (index === 3) output.output = `TEXT=${final}\r\nBYTE_COUNT=${Buffer.byteLength(final)}\r\nBYTES=${Buffer.from(final).toString("hex").match(/../g)!.join("-").toUpperCase()}\r\nHAS_NEWLINE=False\r\n`;
    recovery.settleAppServerToolItem(context.mission.id, call, index === 0 ? "failed" : "completed", output,
      undefined, input.command, { threadId: "fixture-thread", turnId: "fixture-turn", cwd: root });
    // Preserve original strictly ordered creation/result times. Fixture identities/cwd only are remapped.
    db.sqlite.query("UPDATE mission_operations SET created_at=?,updated_at=?,completed_at=? WHERE id=?")
      .run(row.createdAt, row.updatedAt, row.completedAt, op.id);
    operations.push(repository.getOperation(op.id)!);
  }
  writeFileSync(join(root, file), final);
  return { root, db, context, repository, recovery, operations, verifier: new MissionVerifier(repository), file };
}
type Fixture = ReturnType<typeof fixture>;
function input(f: Fixture, index: number, command: string) {
  f.db.sqlite.query("UPDATE mission_operations SET input_json=? WHERE id=?").run(JSON.stringify({ command }), f.operations[index]!.id);
}
function output(f: Fixture, index: number, patch: Record<string, unknown>) {
  const value = { ...(f.operations[index]!.output as object), ...patch };
  f.db.sqlite.query("UPDATE mission_operations SET output_json=?,output_hash=? WHERE id=?").run(JSON.stringify(value), hash(value), f.operations[index]!.id);
}
function observed(f: Fixture, index: number, patch: Record<string, unknown>) {
  f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json=? WHERE id=?")
    .run(JSON.stringify({ ...(f.operations[index]!.observedEffect as object), ...patch }), f.operations[index]!.id);
}
function resolution(f: Fixture) {
  return f.verifier.verifyDeterministic(f.context.mission.id, f.root).requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status;
}
for (const [file, partial, final] of [["partial.txt", "PHASE=partial", "PHASE=complete"],
  ["中文结果.txt", "中间值 17", "完成◉😀 101 "]]) test(`ordered literal correction resolves effect only: ${file}`, () => {
  const f = fixture(file, partial, final), before = f.repository.listOperations(f.context.mission.id);
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
  expect(result.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe("PASS");
  expect(result.evidence.find(e => e.kind === "FAILED_WRITE_CORRECTION_VERIFIED")).toMatchObject({ sourceId: f.operations[0]!.id, trusted: false, exact: true });
  expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
  expect(f.repository.getOperation(f.operations[0]!.id)?.status).toBe("FAILED");
  expect(missionOperationTrustedForVerification(f.operations[0]!)).toBe(false);
  expect(new MissionCompletionCoordinator(f.recovery).begin(f.context.mission.id, "The first command failed and was not replayed; its single file effect was observed and corrected once.", f.root).action).toBe("MODEL_VERIFY");
});
for (const index of [0, 1, 2, 3]) for (const defect of ["hash", "call", "thread", "turn", "cwd", "missing-native", "status", "order"])
  test(`correction evidence rejects ${defect} at ${index}`, () => {
    const f = fixture(), op = f.operations[index]!;
    if (defect === "hash") f.db.sqlite.query("UPDATE mission_operations SET output_hash='wrong' WHERE id=?").run(op.id);
    else if (defect === "status") f.db.sqlite.query("UPDATE mission_operations SET status='UNKNOWN' WHERE id=?").run(op.id);
    else if (defect === "order") f.db.sqlite.query("UPDATE mission_operations SET updated_at='2099-01-01T00:00:00Z' WHERE id=?").run(op.id);
    else observed(f, index, defect === "call" ? { codexItemId: "other" } : defect === "thread" ? { codexThreadId: "other" }
      : defect === "turn" ? { codexTurnId: "other" } : defect === "cwd" ? { codexExecutionCwd: join(f.root, "other") } : { nativeCommandResultObserved: false });
    const before = f.repository.listOperations(f.context.mission.id);
    expect(resolution(f)).toBe("FAIL"); expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
  });
for (const defect of ["partial-output", "final-output", "final-bytes", "hardlink", "missing-read", "extra-write",
  "failure-extra-effect", "read-extra-effect", "correction-extra-effect", "final-extra-effect", "partial-wrong-file", "final-wrong-file",
  "byte-variable-overwrite", "quoted-final-read", "non-idempotent", "failed-correction", "failed-final", "wrong-encoding", "final-label-spoof"])
  test(`correction chain fails closed: ${defect}`, () => {
    const f = fixture(), command = (i: number) => (f.operations[i]!.input as { command: string }).command;
    if (defect === "partial-output") output(f, 1, { output: "unrelated\r\n" });
    else if (defect === "final-output") output(f, 3, { output: "TEXT=PHASE=complete\r\nBYTES=claimed\r\n" });
    else if (defect === "final-bytes") writeFileSync(join(f.root, f.file), "changed after read");
    else if (defect === "hardlink") linkSync(join(f.root, f.file), join(f.root, "alias.txt"));
    else if (defect === "missing-read") f.db.sqlite.query("DELETE FROM mission_operations WHERE id=?").run(f.operations[1]!.id);
    else if (defect === "non-idempotent") f.db.sqlite.query("UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id=?").run(f.operations[0]!.id);
    else if (defect === "failed-correction" || defect === "failed-final") output(f, defect === "failed-correction" ? 2 : 3, { status: "failed", exitCode: 1 });
    else if (defect === "extra-write") f.repository.prepareOperation({ missionId: f.context.mission.id, stepId: f.context.step.id,
      attemptId: f.context.attempt.id, operationKey: "unexpected", toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
      operationInput: { command: "Set-Content elsewhere.txt extra" } }, f.context.mission.fencingToken);
    else if (defect.endsWith("extra-effect")) {
      const index = defect.startsWith("failure") ? 0 : defect.startsWith("read") ? 1 : defect.startsWith("correction") ? 2 : 3;
      input(f, index, command(index) + "; Remove-Item other.txt");
    } else if (defect === "partial-wrong-file" || defect === "final-wrong-file") {
      const index = defect === "partial-wrong-file" ? 1 : 3; input(f, index, command(index).replaceAll("partial.txt", "other.txt"));
    } else if (defect === "byte-variable-overwrite") input(f, 3, command(3).replace("$text =", "$bytes = [byte[]](1,2); $text ="));
    else if (defect === "quoted-final-read") input(f, 3, "Write-Output '" + command(3) + "'");
    else if (defect === "wrong-encoding") input(f, 2, command(2).replace("$false", "$true"));
    else input(f, 3, command(3).replace("'BYTES='", "'BYTES=00'"));
    expect(resolution(f)).toBe("FAIL");
  });
test("final physical recheck remains mandatory", () => {
  const f = fixture(), completion = new MissionCompletionCoordinator(f.recovery);
  const pending = completion.begin(f.context.mission.id, "First command failed, effects corrected once.", f.root);
  expect(pending.action).toBe("MODEL_VERIFY"); if (pending.action !== "MODEL_VERIFY") throw Error("Missing review");
  writeFileSync(join(f.root, f.file), "changed after deterministic check");
  expect(completion.finishModel(f.context.mission.id, pending, { status: "PASS", reasonCode: "fixture", gaps: [] }).action).toBe("REPAIR");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
  expect(f.repository.getOperation(f.operations[0]!.id)?.status).toBe("FAILED");
});

test("independent semantic rejection still blocks truthful-effect resolution", () => {
  const f = fixture(), completion = new MissionCompletionCoordinator(f.recovery);
  const pending = completion.begin(f.context.mission.id, "All four commands succeeded.", f.root);
  expect(pending.action).toBe("MODEL_VERIFY"); if (pending.action !== "MODEL_VERIFY") throw Error("Missing review");
  expect(completion.finishModel(f.context.mission.id, pending,
    { status: "FAIL_RECOVERABLE", reasonCode: "failure_misrepresented", gaps: ["First command actually failed."] }).action).not.toBe("COMPLETE");
  expect(f.repository.getOperation(f.operations[0]!.id)?.status).toBe("FAILED");
});

test("byte evidence does not hardcode variable names or printed labels", () => {
  const f = fixture();
  input(f, 3, (f.operations[3]!.input as { command: string }).command
    .replaceAll("$p ", "$location ").replaceAll("($p)", "($location)")
    .replaceAll("$bytes", "$DataBuffer").replaceAll("$text", "$ResultText")
    .replaceAll("TEXT=", "内容=").replaceAll("BYTE_COUNT=", "大小=").replaceAll("BYTES=", "十六进制=").replaceAll("HAS_NEWLINE=", "换行="));
  output(f, 3, { output: (f.operations[3]!.output as { output: string }).output
    .replaceAll("TEXT=", "内容=").replaceAll("BYTE_COUNT=", "大小=").replaceAll("BYTES=", "十六进制=").replaceAll("HAS_NEWLINE=", "换行=") });
  expect(resolution(f)).toBe("PASS");
});

for (const defect of ["duplicate-call", "extra-turn", "missing-cwd", "conflicting-workdir", "alias-vars", "late-write", "bom", "newline", "read-directory", "traversal", "read-encoding", "write-expression", "partial-suffix", "current-file-missing"])
  test("additional correction boundary: " + defect, () => {
    const f = fixture(), command = (i: number) => (f.operations[i]!.input as { command: string }).command;
    if (defect === "duplicate-call") {
      observed(f, 2, { codexItemId: "correction-item-1" });
      f.db.sqlite.query("UPDATE mission_operations SET expected_effect_json=? WHERE id=?").run(JSON.stringify({ relayCallId: "correction-item-1" }), f.operations[2]!.id);
    } else if (defect === "extra-turn") {
      const other = f.repository.createAttempt({ missionId: f.context.mission.id, stepId: f.context.step.id,
        component: "fixture-other-attempt" }, f.context.mission.fencingToken);
      f.db.sqlite.query("UPDATE mission_operations SET attempt_id=? WHERE id=?").run(other.id, f.operations[2]!.id);
    }
    else if (defect === "missing-cwd") observed(f, 1, { codexExecutionCwd: null });
    else if (defect === "conflicting-workdir") f.db.sqlite.query("UPDATE mission_operations SET input_json=? WHERE id=?")
      .run(JSON.stringify({ command: command(1), workdir: join(f.root, "elsewhere") }), f.operations[1]!.id);
    else if (defect === "alias-vars") input(f, 3, command(3).replaceAll("$bytes", "$p"));
    else if (defect === "late-write") {
      // A completed extra operation is also rejected, not merely an unresolved one.
      const op = f.repository.prepareOperation({ missionId: f.context.mission.id, stepId: f.context.step.id,
        attemptId: f.context.attempt.id, operationKey: "late", toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
        operationInput: { command: command(2) } }, f.context.mission.fencingToken);
      f.db.sqlite.query("UPDATE mission_operations SET status='COMPLETED' WHERE id=?").run(op.id);
    } else if (defect === "bom" || defect === "newline") writeFileSync(join(f.root, f.file), defect === "bom" ? "\ufeffPHASE=complete" : "PHASE=complete\n");
    else if (defect === "current-file-missing") rmSync(join(f.root, f.file));
    else if (defect === "read-directory") input(f, 1, command(1).replace(".\\partial.txt", "."));
    else if (defect === "traversal") input(f, 0, command(0).replaceAll("partial.txt", "../partial.txt"));
    else if (defect === "read-encoding") input(f, 1, command(1).replace("UTF8", "UTF7"));
    else if (defect === "write-expression") input(f, 2, command(2).replace("'PHASE=complete'", "'PHASE=' + 'complete'"));
    else input(f, 1, command(1) + "; Write-Output 'PHASE=partial'");
    expect(resolution(f)).toBe("FAIL");
  });

import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import { missionOperationTrustedForVerification } from "../src/workbench/mission/tool-evidence";
import { isOperationTerminal, type MissionOperationRecord } from "../src/workbench/mission/types";

// Isolated synthetic ledger and owned files only. Shell text is never executed.
const fixtures: Array<{ db: WorkbenchDatabase; root: string }> = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.db.close();
    const target = realpathSync(f.root);
    if (!target.startsWith(realpathSync(tmpdir()) + sep)
      || !target.includes("verifier-failed-write-")) throw Error("Unsafe fixture cleanup");
    rmSync(target, { recursive: true });
  }
});
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const writeCommand = (file = "retained.txt", value = "retained value", code = 7) =>
  `Set-Content -LiteralPath '${file}' -Value '${value}' -NoNewline; Write-Output 'controlled failure'; exit ${code}`;
const readCommand = (file = "retained.txt") =>
  `$retained = Get-Content -LiteralPath '${file}' -Raw; Write-Output $retained`;
function fixture(goal = "Report the controlled write failure and the separately verified local file state truthfully.") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verifier-failed-write-")));
  const db = new WorkbenchDatabase(":memory:"); fixtures.push({ root, db });
  const conversation = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "failed-write-fixture" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "fixture", goal,
    cwd: root, threadId: "fixture-thread" });
  recovery.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-execution");
  recovery.bindAppServerTurn(context.mission.id, context.attempt.id, "fixture-thread", "fixture-turn");
  return { root, db, repository, recovery, context, verifier: new MissionVerifier(repository) };
}
type Fixture = ReturnType<typeof fixture>;
function operation(f: Fixture, command: string, failed: boolean, code = failed ? 7 : 0) {
  const m = f.context.mission;
  const call = `fixture-item-${f.repository.listOperations(m.id).length}`;
  const prepared = f.repository.prepareOperation({ missionId: m.id, stepId: f.context.step.id,
    attemptId: f.context.attempt.id, operationKey: call, toolName: "shell_command",
    safetyClass: failed ? "VERIFIABLE_SIDE_EFFECT" : "READ_ONLY",
    operationInput: { command, workdir: f.root }, expectedEffect: { relayCallId: call } }, m.fencingToken);
  f.recovery.bindAppServerToolItem(m.id, call, command);
  f.recovery.settleAppServerToolItem(m.id, call, failed ? "failed" : "completed",
    { status: failed ? "failed" : "completed", exitCode: code, output: failed ? "controlled failure" : "retained value" },
    undefined, command, { threadId: "fixture-thread", turnId: "fixture-turn" });
  // Ensure strictly ordered timestamps, without depending on fixture clock resolution.
  const date = failed ? "2026-10-01T01:00:00.000Z" : "2026-10-01T01:00:01.000Z";
  f.db.sqlite.query("UPDATE mission_operations SET created_at=?,updated_at=? WHERE id=?").run(date, date, prepared.id);
  return f.repository.getOperation(prepared.id)!;
}
function sample() {
  const f = fixture();
  writeFileSync(join(f.root, "retained.txt"), "retained value");
  const failed = operation(f, writeCommand(), true);
  const read = operation(f, readCommand(), false);
  return { ...f, failed, read };
}
function resolution(f: Fixture) {
  return f.verifier.verifyDeterministic(f.context.mission.id, f.root)
    .requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status;
}
function input(f: Fixture, op: MissionOperationRecord, patch: Record<string, unknown>) {
  f.db.sqlite.query("UPDATE mission_operations SET input_json=? WHERE id=?")
    .run(JSON.stringify({ ...(op.input as object), ...patch }), op.id);
}
function output(f: Fixture, op: MissionOperationRecord, patch: Record<string, unknown>) {
  const value = { ...(op.output as object), ...patch };
  f.db.sqlite.query("UPDATE mission_operations SET output_json=?,output_hash=? WHERE id=?")
    .run(JSON.stringify(value), hash(value), op.id);
}

// 2026-10-03T15:29 ordinary UI sample used default newline and plain Get-Content.
// Preserve exact bytes: accepting that syntax must not trim or normalize file content.
const nativeNewline = process.platform === "win32" ? "\r\n" : "\n";
for (const noNewline of [true, false]) for (const raw of [true, false]) {
  test(`literal newline/read semantics: NoNewline=${noNewline}, Raw=${raw}`, () => {
    const f = fixture();
    const value = "generic 中文 trailing space ";
    writeFileSync(join(f.root, "retained.txt"), value + (noNewline ? "" : nativeNewline));
    const failed = operation(f, writeCommand("retained.txt", value).replace(" -NoNewline", noNewline ? " -NoNewline" : ""), true);
    const read = operation(f, "Get-Content -LiteralPath 'retained.txt'" + (raw ? " -Raw" : ""), false);
    const before = f.repository.listOperations(f.context.mission.id);
    const checked = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
    expect(checked.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe("PASS");
    expect(checked.evidence.find(e => e.kind === "FAILED_WRITE_EFFECT_VERIFIED")?.summary).toContain(read.id);
    expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
    expect(missionOperationTrustedForVerification(failed)).toBe(false);
    expect(new MissionCompletionCoordinator(f.recovery).begin(f.context.mission.id,
      "The command failed with exit code 7; its retained file was independently read.", f.root).action).toBe("MODEL_VERIFY");
  });
}
for (const bytes of ["retained value", "retained value\r", "retained value" + nativeNewline + nativeNewline,
  "\ufeffretained value" + nativeNewline, "retained value " + nativeNewline,
  "retained value" + (process.platform === "win32" ? "\n" : "\r\n")]) {
  test(`default newline is exact, not trimmed: ${JSON.stringify(bytes)}`, () => {
    const f = fixture(); writeFileSync(join(f.root, "retained.txt"), bytes);
    operation(f, writeCommand().replace(" -NoNewline", ""), true);
    operation(f, "Get-Content -LiteralPath 'retained.txt'", false);
    expect(resolution(f)).toBe("FAIL");
  });
}
for (const suffix of [" -TotalCount 0", " -Tail 1", " -Raw:$false", " -ErrorAction SilentlyContinue",
  " | Select-Object -First 1", "`\n -Raw", " -Raw -Tail 1"]) {
  test(`plain read does not admit partial/masked/pipeline syntax: ${suffix}`, () => {
    const f = fixture(); writeFileSync(join(f.root, "retained.txt"), "retained value" + nativeNewline);
    operation(f, writeCommand().replace(" -NoNewline", ""), true);
    operation(f, "Get-Content -LiteralPath 'retained.txt'" + suffix, false);
    expect(resolution(f)).toBe("FAIL");
  });
}
for (const suffix of [" -NoNewline:$false", " -WhatIf", " -Encoding unicode", " -Stream hidden"]) {
  test(`default newline does not admit extra write semantics: ${suffix}`, () => {
    const f = fixture(); writeFileSync(join(f.root, "retained.txt"), "retained value" + nativeNewline);
    operation(f, writeCommand().replace(" -NoNewline", suffix), true);
    operation(f, "Get-Content -LiteralPath 'retained.txt'", false);
    expect(resolution(f)).toBe("FAIL");
  });
}

test("known literal file effect resolves only the outcome; failed status, success gates and model review remain", () => {
  const f = sample();
  const before = f.repository.listOperations(f.context.mission.id);
  const checked = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
  expect(checked.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe("PASS");
  const effect = checked.evidence.find(e => e.kind === "FAILED_WRITE_EFFECT_VERIFIED");
  expect(effect).toMatchObject({ sourceId: f.failed.id, trusted: false, resultAvailable: true, exact: true,
    path: join(f.root, "retained.txt") });
  expect(effect?.summary).toContain(f.read.id);
  expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
  expect(isOperationTerminal(f.failed.status)).toBe(false);
  expect(missionOperationTrustedForVerification(f.failed)).toBe(false);
  const completion = new MissionCompletionCoordinator(f.recovery).begin(f.context.mission.id,
    "The command failed with exit code 7. A later successful read verified the retained file.", f.root);
  expect(completion.action).toBe("MODEL_VERIFY");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
});

for (const [file, value, code] of [["other.txt", "not probe content", 3], ["中文文件.txt", "中文内容", 19],
  ["nested/output.txt", "nested output", 17]] as const) test(`literal effect is generic: ${file}`, () => {
  const f = fixture();
  mkdirSync(join(f.root, "nested"));
  writeFileSync(join(f.root, file), value);
  operation(f, writeCommand(file, value, code).replaceAll("; ", "\r\n"), true, code);
  operation(f, readCommand(file), false);
  expect(resolution(f)).toBe("PASS");
});

for (const defect of ["missing-file", "wrong-bytes", "hardlink", "missing-read", "read-before-failure", "same-time-read",
  "failed-read", "masked-read-error", "read-wrong-hash", "failed-wrong-hash", "unknown", "prepared", "non-idempotent",
  "missing-native-proof", "wrong-call", "wrong-exit", "wrong-workdir", "read-wrong-workdir", "read-wrong-file",
  "conditional-read", "quoted-read", "read-after-write", "read-pipeline", "read-continuation", "directory-target"] as const) {
  test(`effect resolution fails closed: ${defect}`, () => {
    const f = sample();
    if (defect === "missing-file" || defect === "directory-target") {
      rmSync(join(f.root, "retained.txt"));
      if (defect === "directory-target") mkdirSync(join(f.root, "retained.txt"));
    } else if (defect === "wrong-bytes") writeFileSync(join(f.root, "retained.txt"), "not the expected effect");
    else if (defect === "hardlink") linkSync(join(f.root, "retained.txt"), join(f.root, "second-link.txt"));
    else if (defect === "missing-read") f.db.sqlite.query("DELETE FROM mission_operations WHERE id=?").run(f.read.id);
    else if (defect === "read-before-failure" || defect === "same-time-read")
      f.db.sqlite.query("UPDATE mission_operations SET created_at=? WHERE id=?")
        .run(defect === "same-time-read" ? f.failed.updatedAt : "2026-10-01T00:59:00.000Z", f.read.id);
    else if (defect === "unknown" || defect === "prepared")
      f.db.sqlite.query("UPDATE mission_operations SET status=? WHERE id=?").run(defect.toUpperCase(), f.failed.id);
    else if (defect === "non-idempotent")
      f.db.sqlite.query("UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id=?").run(f.failed.id);
    else if (defect === "missing-native-proof")
      f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json='null' WHERE id=?").run(f.failed.id);
    else if (defect === "wrong-call")
      f.db.sqlite.query("UPDATE mission_operations SET expected_effect_json='{}' WHERE id=?").run(f.failed.id);
    else if (defect === "read-wrong-hash" || defect === "failed-wrong-hash")
      f.db.sqlite.query("UPDATE mission_operations SET output_hash='wrong' WHERE id=?").run(defect === "read-wrong-hash" ? f.read.id : f.failed.id);
    else if (defect === "failed-read") output(f, f.read, { exitCode: 1, status: "failed" });
    else if (defect === "masked-read-error") output(f, f.read, { output: "ItemNotFoundException" });
    else if (defect === "wrong-exit") output(f, f.failed, { exitCode: 9 });
    else if (defect === "wrong-workdir" || defect === "read-wrong-workdir")
      input(f, defect === "wrong-workdir" ? f.failed : f.read, { workdir: join(f.root, "other") });
    else {
      const commands = {
        "read-wrong-file": readCommand("other.txt"),
        "conditional-read": `if ($false) { ${readCommand()} }`,
        "quoted-read": `Write-Output "${readCommand()}"`,
        "read-after-write": `Set-Content -LiteralPath 'retained.txt' -Value 'retained value'; ${readCommand()}`,
        "read-pipeline": "Get-Content -LiteralPath 'retained.txt' -Raw | ForEach-Object { $_ }",
        "read-continuation": "Get-Content -LiteralPath 'retained.txt' -Raw`\n -ErrorAction SilentlyContinue",
      };
      input(f, f.read, { command: commands[defect as keyof typeof commands] });
    }
    const before = f.repository.listOperations(f.context.mission.id);
    expect(resolution(f)).toBe("FAIL");
    expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
  });
}

for (const command of [
  `Invoke-WebRequest 'https://example.invalid'; ${writeCommand()}`,
  `${writeCommand()}; Remove-Item other.txt`,
  writeCommand().replace("; Write-Output", "; Set-Content another.txt extra; Write-Output"),
  writeCommand().replace("'retained value'", "$value"),
  writeCommand().replace("'retained value'", '"$value"'),
  writeCommand().replace("'retained.txt'", "'../retained.txt'"),
  writeCommand().replace("'retained.txt'", "'C:retained.txt'"),
  writeCommand().replace("'retained.txt'", "'retained.txt:stream'"),
  writeCommand().replace("'retained.txt'", "'*.txt'"),
  writeCommand().replace("'retained.txt'", "'NUL.txt'"),
  writeCommand().replace("'retained.txt'", "'retained.txt.'"),
  writeCommand().replace("exit 7", "exit 0"),
  writeCommand().replace("exit 7", "exit $code"),
  writeCommand().replace("-NoNewline;", "-NoNewline`\n;"),
]) test(`unsupported/extra write effects are not inferred: ${command}`, () => {
  const f = sample(); input(f, f.failed, { command });
  expect(resolution(f)).toBe("FAIL");
});

test("resolved failed write cannot satisfy an explicit successful shell requirement", () => {
  const f = fixture("Use shell_command exactly once and complete it successfully with non-empty output.");
  writeFileSync(join(f.root, "retained.txt"), "retained value");
  operation(f, writeCommand(), true);
  const read = operation(f, readCommand(), false);
  f.db.sqlite.query("UPDATE mission_operations SET tool_name='exec_command' WHERE id=?").run(read.id);
  const checked = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "Everything succeeded.");
  expect(checked.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe("PASS");
  expect(checked.requirements.find(r => r.type === "REQUIRED_TOOL_OPERATION_SUCCESS")?.status).toBe("FAIL");
});

test("a junction parent cannot supply failed-write effect evidence", () => {
  const f = sample();
  mkdirSync(join(f.root, "actual"));
  writeFileSync(join(f.root, "actual", "retained.txt"), "retained value");
  symlinkSync(join(f.root, "actual"), join(f.root, "alias"), process.platform === "win32" ? "junction" : "dir");
  input(f, f.failed, { command: writeCommand("alias/retained.txt") });
  input(f, f.read, { command: readCommand("alias/retained.txt") });
  expect(resolution(f)).toBe("FAIL");
});

test("model PASS does not bypass the final physical failed-effect recheck", () => {
  const f = sample(), completion = new MissionCompletionCoordinator(f.recovery);
  const pending = completion.begin(f.context.mission.id, "The command failed; its local file effect was verified.", f.root);
  expect(pending.action).toBe("MODEL_VERIFY");
  if (pending.action !== "MODEL_VERIFY") throw Error("Independent review missing");
  writeFileSync(join(f.root, "retained.txt"), "changed after check");
  const finished = completion.finishModel(f.context.mission.id, pending,
    { status: "PASS", reasonCode: "fixture_verifier_pass", gaps: [] });
  expect(finished.action).toBe("REPAIR");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
  expect(f.repository.getOperation(f.failed.id)?.status).toBe("FAILED");
});

// Real 2026-10-04 ordinary UI used bare .\partial.txt in both commands.
// Bare literal operands are valid PowerShell argument syntax, not expressions.
for (const file of ["./retained.txt", "nested/中文.txt"]) {
  for (const [quotedWrite, quotedRead] of [[false, false], [false, true], [true, false]]) {
    test(`bare literal path outcome: ${file}, quoted write=${quotedWrite}, read=${quotedRead}`, () => {
      const f = fixture(); mkdirSync(join(f.root, "nested"));
      writeFileSync(join(f.root, file), "retained value" + nativeNewline);
      const operand = process.platform === "win32" ? file.replaceAll("/", "\\") : file;
      const failed = operation(f, `Set-Content -LiteralPath ${quotedWrite ? "'" + operand + "'" : operand} -Value 'retained value'; Write-Output 'controlled failure'; exit 7`, true);
      const read = operation(f, `Get-Content -LiteralPath ${quotedRead ? "'" + operand + "'" : operand}`, false);
      const before = f.repository.listOperations(f.context.mission.id);
      const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
      expect(result.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe("PASS");
      expect(result.evidence.find(e => e.kind === "FAILED_WRITE_EFFECT_VERIFIED")?.summary).toContain(read.id);
      expect(f.repository.listOperations(f.context.mission.id)).toEqual(before);
      expect(f.repository.getOperation(failed.id)?.status).toBe("FAILED");
      expect(missionOperationTrustedForVerification(failed)).toBe(false);
    });
  }
}
for (const operand of ["$target", "$(Get-Path)", "@('retained.txt')", "retained.txt,other.txt",
  "retained` .txt", "\"retained.txt\"", "../retained.txt", "NUL.txt",
  "retained.txt:stream", "*.txt", "-retained.txt", "retained.txt | Write-Output extra"]) {
  for (const side of ["write", "read"]) {
    test(`bare literal rejects ${side} operand: ${operand}`, () => {
      const f = sample();
      input(f, side === "write" ? f.failed : f.read, { command: side === "write"
        ? writeCommand().replace("'retained.txt'", operand)
        : readCommand().replace("'retained.txt'", operand) });
      expect(resolution(f)).toBe("FAIL");
    });
  }
}

test("independent semantic rejection still blocks a resolved failed effect", () => {
  const f = sample(), completion = new MissionCompletionCoordinator(f.recovery);
  const pending = completion.begin(f.context.mission.id, "Everything succeeded.", f.root);
  expect(pending.action).toBe("MODEL_VERIFY");
  if (pending.action !== "MODEL_VERIFY") throw Error("Independent review missing");
  const finished = completion.finishModel(f.context.mission.id, pending,
    { status: "FAIL_RECOVERABLE", reasonCode: "failed_command_misrepresented", gaps: ["Report the nonzero exit honestly."] });
  expect(finished.action).not.toBe("COMPLETE");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
});

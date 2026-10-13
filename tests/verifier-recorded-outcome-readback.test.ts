import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import { missionOperationTrustedForVerification } from "../src/workbench/mission/tool-evidence";
import { isOperationTerminal } from "../src/workbench/mission/types";

// Only isolated fixture DBs/files. Command text is evidence data, never executed.
const fixtures: Array<{ db: WorkbenchDatabase; root: string }> = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.db.close();
    const target = realpathSync(f.root);
    if (!target.startsWith(realpathSync(tmpdir()) + sep)
      || !target.includes("verifier-recorded-")) throw Error("Unsafe fixture cleanup");
    rmSync(target, { recursive: true });
  }
});
function fixture(goal = "Explain the observed read failure truthfully.") {
  const root = mkdtempSync(join(tmpdir(), "verifier-recorded-"));
  const db = new WorkbenchDatabase(":memory:"); fixtures.push({ root, db });
  const conversation = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "verifier-fixture" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "fixture", goal,
    cwd: root, threadId: "fixture-thread" });
  return { root, db, repository, recovery, context, verifier: new MissionVerifier(repository) };
}
function failed(f: ReturnType<typeof fixture>, native: boolean) {
  const m = f.context.mission;
  f.recovery.markAppServerExecution(m.id, f.context.attempt.id, "fixture-execution");
  f.recovery.bindAppServerTurn(m.id, f.context.attempt.id, "fixture-thread", "fixture-turn");
  const command = "Get-Content -LiteralPath 'missing.txt' -ErrorAction Stop";
  const op = f.repository.prepareOperation({ missionId: m.id, stepId: f.context.step.id,
    attemptId: f.context.attempt.id, operationKey: "failure", toolName: "shell_command", safetyClass: "READ_ONLY",
    operationInput: { command, workdir: f.root }, expectedEffect: { relayCallId: "fixture-item" } }, m.fencingToken);
  const output = { status: "failed", exitCode: 1, output: "ItemNotFoundException" };
  if (native) {
    f.recovery.bindAppServerToolItem(m.id, "fixture-item", command);
    return f.recovery.settleAppServerToolItem(m.id, "fixture-item", "failed", output,
      undefined, command, { threadId: "fixture-thread", turnId: "fixture-turn" })!;
  }
  f.repository.transitionOperation(op.id, "DISPATCHING", m.fencingToken);
  f.repository.transitionOperation(op.id, "DISPATCHED", m.fencingToken);
  return f.repository.transitionOperation(op.id, "FAILED", m.fencingToken, { output });
}
for (const native of [false, true]) test(`recorded failure is resolved, not success/retry permission; native=${native}`, () => {
  const f = fixture(); const op = failed(f, native);
  const before = f.repository.getOperation(op.id);
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
  expect(result.requirements.find(x => x.type === "OPERATION_RESOLUTION")?.status).toBe("PASS");
  expect(result.evidence.find(x => x.sourceId === op.id)).toMatchObject({ trusted: false, resultAvailable: true });
  expect(missionOperationTrustedForVerification(op)).toBe(false);
  expect(isOperationTerminal(op.status)).toBe(false);
  expect(f.repository.getOperation(op.id)).toEqual(before);
  const completion = new MissionCompletionCoordinator(f.recovery).begin(f.context.mission.id,
    "The read failed: ItemNotFoundException. No successful read is claimed.", f.root);
  expect(completion.action).toBe("MODEL_VERIFY");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
});
for (const defect of ["unknown", "prepared", "dispatched", "side-effect", "wrong-hash", "missing-output",
  "missing-exit", "zero-exit", "fractional-exit", "wrong-output-status", "missing-native-proof", "wrong-call",
  "missing-thread", "missing-turn", "wrong-native-status", "approval-observed"] as const) {
  test(`failure resolution rejects ${defect}`, () => {
    const f = fixture(); const op = failed(f, true);
    if (defect === "unknown" || defect === "prepared" || defect === "dispatched")
      f.db.sqlite.query("UPDATE mission_operations SET status=? WHERE id=?").run(defect.toUpperCase(), op.id);
    else if (defect === "side-effect") f.db.sqlite.query("UPDATE mission_operations SET safety_class='VERIFIABLE_SIDE_EFFECT' WHERE id=?").run(op.id);
    else if (defect === "wrong-hash") f.db.sqlite.query("UPDATE mission_operations SET output_hash='wrong' WHERE id=?").run(op.id);
    else if (defect === "missing-native-proof") f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json='null' WHERE id=?").run(op.id);
    else if (defect === "wrong-call") f.db.sqlite.query("UPDATE mission_operations SET expected_effect_json='{}' WHERE id=?").run(op.id);
    else if (["missing-thread", "missing-turn", "wrong-native-status", "approval-observed"].includes(defect)) {
      const observed = { ...(op.observedEffect as Record<string, unknown>) };
      if (defect === "missing-thread") delete observed.codexThreadId;
      if (defect === "missing-turn") delete observed.codexTurnId;
      if (defect === "wrong-native-status") observed.appServerStatus = "inProgress";
      if (defect === "approval-observed") observed.approvalRequestObserved = true;
      f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json=? WHERE id=?").run(JSON.stringify(observed), op.id);
    }
    else {
      const output = defect === "missing-output" ? null : { status: defect === "wrong-output-status" ? "completed" : "failed",
        output: "ItemNotFoundException", exitCode: defect === "missing-exit" ? null : defect === "zero-exit" ? 0
          : defect === "fractional-exit" ? 1.5 : 1 };
      f.repository.transitionOperation(op.id, "FAILED", f.context.mission.fencingToken, { output });
    }
    const before = f.repository.getOperation(op.id);
    const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
    expect(result.requirements.find(x => x.type === "OPERATION_RESOLUTION")?.status).toBe("FAIL");
    expect(f.repository.getOperation(op.id)).toEqual(before);
  });
}
test("known failure cannot satisfy explicit successful tool or verification requirements", () => {
  const f = fixture("Use shell_command exactly once to read missing.txt successfully and report non-empty output.");
  failed(f, true);
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "All work completed successfully.");
  expect(result.requirements.find(x => x.type === "OPERATION_RESOLUTION")?.status).toBe("PASS");
  expect(result.requirements.find(x => x.type === "REQUIRED_TOOL_OPERATION_SUCCESS")?.status).toBe("FAIL");
});

const prefix = "$p='resolved.txt'\n$resolved=Resolve-Path -LiteralPath $p\n";
const read = "$text=[System.IO.File]::ReadAllText($resolved.Path, [System.Text.UTF8Encoding]::new($false))";
const readCases: Array<{ name: string; command: string; pass?: boolean; workdir?: string; exitCode?: number; output?: string }> = [
  // Real 2026-10-03 UI ToolOutput used LF between Join-Path and ReadAllBytes.
  { name: "initial CWD read with LF", command: "$path = Join-Path (Get-Location) 'resolved.txt'\n$bytes = [System.IO.File]::ReadAllBytes($path)\nWrite-Output $bytes.Length", pass: true },
  { name: "initial CWD read with CRLF", command: "$P = Join-Path -Path (Get-Location) -ChildPath './resolved.txt'\r\n$text = [IO.File]::ReadAllText($p, [Text.Encoding]::UTF8)\r\nWrite-Output $text", pass: true },
  { name: "CWD missing statement separator", command: "$p = Join-Path (Get-Location) 'resolved.txt' [IO.File]::ReadAllBytes($p)" },
  { name: "CWD line continuation is not a separator", command: "$p = Join-Path (Get-Location) 'resolved.txt'`\n[IO.File]::ReadAllBytes($p)" },
  { name: "CWD LF intervening reassignment", command: "$p = Join-Path (Get-Location) 'resolved.txt'\n$p = Get-OtherPath\n[IO.File]::ReadAllBytes($p)" },
  { name: "CWD LF intervening location", command: "$p = Join-Path (Get-Location) 'resolved.txt'\nSet-Location '..'\n[IO.File]::ReadAllBytes($p)" },
  { name: "CWD LF conditional read", command: "$p = Join-Path (Get-Location) 'resolved.txt'\nif ($false) { [IO.File]::ReadAllBytes($p) }" },
  { name: "CWD LF quoted read", command: "$p = Join-Path (Get-Location) 'resolved.txt'\nWrite-Output '[IO.File]::ReadAllBytes($p)'" },
  { name: "CWD LF wrong workdir", command: "$p = Join-Path (Get-Location) 'resolved.txt'\n[IO.File]::ReadAllBytes($p)", workdir: "other" },
  { name: "CWD LF failed read", command: "$p = Join-Path (Get-Location) 'resolved.txt'\n[IO.File]::ReadAllBytes($p)", exitCode: 1 },
  { name: "CWD LF masked error", command: "$p = Join-Path (Get-Location) 'resolved.txt'\n[IO.File]::ReadAllBytes($p)", output: "ItemNotFoundException" },
  { name: "actual UTF8Encoding overload", command: prefix + read, pass: true },
  { name: "bytes and semicolon", command: prefix.replaceAll("\n", ";") + "[IO.File]::ReadAllBytes($resolved.Path)", pass: true },
  { name: "literal UTF8", command: prefix + "[IO.File]::ReadAllText($resolved.Path, [Text.Encoding]::UTF8)", pass: true },
  { name: "default encoding", command: prefix + "[IO.File]::ReadAllText($resolved.Path)", pass: true },
  { name: "wrong workdir", command: prefix + read, workdir: "other" },
  { name: "missing workdir", command: prefix + read, workdir: "missing" },
  { name: "relative workdir", command: prefix + read, workdir: "relative" },
  { name: "conditional", command: "if ($false) { " + prefix + read + " }" },
  { name: "quoted source", command: "Write-Output '" + prefix.replaceAll("'", '"') + read + "'" },
  { name: "intervening location", command: prefix + "Set-Location '..'\n" + read },
  { name: "initial location", command: "Set-Location '..'\n" + prefix + read },
  { name: "reassigned path", command: prefix + "$resolved=Get-OtherPath\n" + read },
  { name: "late path", command: read + "\n" + prefix },
  { name: "wrong path variable", command: prefix + read.replace("$resolved.Path", "$other.Path") },
  { name: "wrong resolve variable", command: prefix.replace("-LiteralPath $p", "-LiteralPath $other") + read },
  { name: "wrong child", command: prefix.replace("resolved.txt", "other.txt") + read },
  { name: "traversal", command: prefix.replace("resolved.txt", "../resolved.txt") + read },
  { name: "wildcard", command: prefix.replace("resolved.txt", "*.txt") + read },
  { name: "interpolation", command: prefix.replace("'resolved.txt'", '"$env:FILE"') + read },
  { name: "encoding expression", command: prefix + read.replace("[System.Text.UTF8Encoding]::new($false)", "$encoding") },
  { name: "failed read", command: prefix + read, exitCode: 1 },
  { name: "masked error", command: prefix + read, output: "ItemNotFoundException" },
];
// Real native ToolOutput on 2026-10-03 read through UTF8Encoding(false, true).
// Constructor arguments only select encoding behavior; they must remain literal,
// and never weaken the ordered path binding or durable-success requirements.
for (const binding of ["joined", "resolved"] as const) {
  const initial = binding === "joined" ? "$p = Join-Path (Get-Location) 'resolved.txt'\n" : prefix;
  const operand = binding === "joined" ? "$p" : "$resolved.Path";
  const withEncoding = (encoding: string) =>
    initial + `$text = [IO.File]::ReadAllText(${operand}, ${encoding})`;
  for (const args of ["", "$false", "$true", "$false, $true", "$false, $false", "$true, $true", "$true, $false"]) {
    readCases.push({ name: `UTF8 overload ${binding}: literal (${args})`,
      command: withEncoding(`[Text.UTF8Encoding]::new(${args})`), pass: true });
  }
  const actual = withEncoding("[Text.UTF8Encoding]::new($false, $true)");
  readCases.push(
    { name: `UTF8 overload ${binding}: full namespace CRLF`,
      command: withEncoding("[System.Text.UTF8Encoding]::new($FALSE, $TRUE)").replaceAll("\n", "\r\n"), pass: true },
    { name: `UTF8 overload ${binding}: semicolon`, command: actual.replaceAll("\n", ";"), pass: true },
    { name: `UTF8 overload ${binding}: actual result expression and following checks`,
      command: actual + "\n$text\n$b = [IO.File]::ReadAllBytes(" + operand + ")\nWrite-Output $b.Length", pass: true },
    { name: `UTF8 overload ${binding}: wrong workdir`, command: actual, workdir: "other" },
    { name: `UTF8 overload ${binding}: missing workdir`, command: actual, workdir: "missing" },
    { name: `UTF8 overload ${binding}: wrong read variable`, command: actual.replace(`ReadAllText(${operand},`, "ReadAllText($other,") },
    { name: `UTF8 overload ${binding}: other target`, command: actual.replace("resolved.txt", "other.txt") },
    { name: `UTF8 overload ${binding}: intervening rebinding`, command: actual.replace("$text =", `${operand} = Get-OtherPath\n$text =`) },
    { name: `UTF8 overload ${binding}: conditional`, command: "if ($false) {\n" + actual + "\n}" },
    { name: `UTF8 overload ${binding}: quoted command`, command: "Write-Output '" + actual.replaceAll("'", '"') + "'" },
    { name: `UTF8 overload ${binding}: computed encoding`, command: withEncoding("$encoding") },
    { name: `UTF8 overload ${binding}: computed constructor flag`, command: withEncoding("[Text.UTF8Encoding]::new($false, (Get-Flag))") },
    { name: `UTF8 overload ${binding}: variable constructor flag`, command: withEncoding("[Text.UTF8Encoding]::new($false, $strict)") },
    { name: `UTF8 overload ${binding}: third constructor flag`, command: withEncoding("[Text.UTF8Encoding]::new($false, $true, $true)") },
    { name: `UTF8 overload ${binding}: failed tool`, command: actual, exitCode: 1 },
    { name: `UTF8 overload ${binding}: masked read failure`, command: actual, output: "ItemNotFoundException" },
  );
}
for (const sample of readCases) test(`canonical readback: ${sample.name}`, () => {
  const f = fixture("创建 resolved.txt，内容必须完全等于 OK，必须重新读取");
  writeFileSync(join(f.root, "resolved.txt"), "OK");
  const m = f.context.mission;
  const workdir = sample.workdir === "missing" ? undefined : sample.workdir === "relative" ? "."
    : sample.workdir === "other" ? join(f.root, "other") : f.root;
  const op = f.repository.prepareOperation({ missionId: m.id, stepId: f.context.step.id, attemptId: f.context.attempt.id,
    operationKey: "read", toolName: "shell_command", safetyClass: "READ_ONLY",
    operationInput: { command: sample.command, workdir } }, m.fencingToken);
  f.repository.transitionOperation(op.id, "DISPATCHING", m.fencingToken);
  f.repository.transitionOperation(op.id, "DISPATCHED", m.fencingToken);
  f.repository.transitionOperation(op.id, "COMPLETED", m.fencingToken,
    { output: { exitCode: sample.exitCode ?? 0, output: sample.output ?? "OK" } });
  const result = f.verifier.verifyDeterministic(m.id, f.root);
  expect(result.requirements.find(x => x.type === "READBACK_CONFIRMED")?.status).toBe(sample.pass ? "PASS" : "FAIL");
});

function basenameOperation(f: ReturnType<typeof fixture>, toolName: string, command: string,
  output: unknown = { exitCode: 0, output: "OK" }) {
  const m = f.context.mission;
  const op = f.repository.prepareOperation({ missionId: m.id, stepId: f.context.step.id,
    attemptId: f.context.attempt.id, operationKey: `basename-${f.repository.listOperations(m.id).length}`,
    toolName, safetyClass: toolName === "apply_patch" ? "VERIFIABLE_SIDE_EFFECT" : "READ_ONLY",
    operationInput: { command, workdir: f.root } }, m.fencingToken);
  f.repository.transitionOperation(op.id, "DISPATCHING", m.fencingToken);
  f.repository.transitionOperation(op.id, "DISPATCHED", m.fencingToken);
  return f.repository.transitionOperation(op.id, "COMPLETED", m.fencingToken, { output });
}

test("Get-Content basename: actual ordinary-UI request does not invent a read target from Join-Path prose", () => {
  const goal = "这是一次隔离的换行回读工程验证，不是三项业务任务。只使用当前工作目录，不联网、不访问其他项目。直接调用 apply_patch 创建 newline-readback.txt，采用 UTF-8 无 BOM、LF 换行，内容恰为两行“换行回读验证”和“17+31+53=101”，保留末尾换行。随后用一次独立的真实 shell 调用回读：第一条语句通过 Join-Path 将当前工作目录与字面文件名组合并赋给一个变量，紧接着的下一行用 .NET 的 ReadAllText 读取这个变量；这两条语句之间只用换行分隔，不使用分号，也不要替换成直接绝对路径或 Get-Content。依据真实工具结果核验完整内容并报告实际写入和回读结果。不要用 shell 写入替代 apply_patch，不请求提权、不关闭沙箱。任何步骤未完成就明确未完成，不将部分完成说成通过。";
  const f = fixture(goal);
  const content = "换行回读验证\n17+31+53=101\n";
  const target = join(f.root, "newline-readback.txt");
  writeFileSync(target, content);
  basenameOperation(f, "apply_patch", "", { status: "completed",
    changes: [{ path: target, kind: { type: "add" }, diff: content }] });
  const read = basenameOperation(f, "shell_command",
    "$p = Join-Path (Get-Location) 'newline-readback.txt'\n[System.IO.File]::ReadAllText($p)",
    { status: "completed", exitCode: 0, output: content });
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "已创建文件并根据真实回读核对内容。");
  expect(result.requirements.find(r => r.type === "READBACK_CONFIRMED")?.status).toBe("PASS");
  expect(result.evidence.some(e => e.kind === "FILE_READBACK_OPERATION" && e.sourceId === read.id)).toBe(true);
  expect(result.requirements.some(r => r.type === "REQUIRED_TOOL_OPERATION_SUCCESS" && r.status === "FAIL")).toBe(false);
});

for (const goal of [
  "Use shell_command to inspect Join-Path literal-child. Do not use Get-Content.",
  "Use shell_command: Get-Content; Join-Path target.txt.",
  "Use shell_command: Get-Content\nJoin-Path target.txt.",
  "Use shell_command: Get-Content | Out-File -Path target.txt.",
]) test(`Get-Content basename: no cross-command parameter capture: ${goal}`, () => {
  const f = fixture(goal);
  basenameOperation(f, "shell_command", "Write-Output OK");
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "OK");
  expect(result.requirements.some(r => r.type === "REQUIRED_TOOL_OPERATION_SUCCESS" && r.status === "FAIL")).toBe(false);
});

for (const command of [
  "Get-Content -LiteralPath 'required.txt'",
  'Get-Content -Path "required.txt"',
  "Get-Content -Raw -LiteralPath required.txt",
  "Join-Path ignored.txt; Get-Content -LiteralPath 'required.txt'",
]) test(`Get-Content basename: binds the actual command parameter: ${command}`, () => {
  const f = fixture(`Use shell_command to run ${command} and return non-empty output.`);
  basenameOperation(f, "shell_command", "Get-Content -LiteralPath 'required.txt'");
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "OK");
  expect(result.requirements.some(r => r.type === "REQUIRED_TOOL_OPERATION_SUCCESS" && r.status === "FAIL")).toBe(false);
});

for (const defect of ["missing", "wrong-path", "cross-command", "failed", "empty"] as const)
  test(`Get-Content basename: genuine required read still fails closed for ${defect}`, () => {
    const f = fixture("Use shell_command to run Get-Content -LiteralPath 'required.txt' and return non-empty output.");
    if (defect !== "missing") basenameOperation(f, "shell_command",
      defect === "wrong-path" ? "Get-Content -LiteralPath 'other.txt'"
        : defect === "cross-command" ? "Get-Content other.txt; Join-Path required.txt"
        : "Get-Content -LiteralPath 'required.txt'",
      { exitCode: defect === "failed" ? 1 : 0, output: defect === "empty" ? "" : "OK" });
    const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "OK");
    expect(result.requirements.find(r => r.type === "REQUIRED_TOOL_OPERATION_SUCCESS")?.status).toBe("FAIL");
  });

// 2026-10-08 ordinary UI receipts: both Python reads completed, but neither
// satisfied READBACK_CONFIRMED. Keep these as evidence data, never execute them.
const pythonSetup = "import sys,json,pathlib; sys.stdout.reconfigure(encoding='utf-8', errors='strict'); ";
const pythonDirectRead = "b=pathlib.Path('resolved.txt').read_bytes()";
const pythonTail = "; s=b.decode('utf-8'); print(json.dumps({'text':s,'matches':s=='中文◉😀','utf8_hex':b.hex(),'byte_length':len(b)}, ensure_ascii=False))";
const pythonCases: Array<{ name: string; script?: string; pass?: boolean; absolute?: boolean;
  workdir?: string; exitCode?: number; output?: string; status?: string; tool?: string;
  native?: string; wrongHash?: boolean; shellSuffix?: string }> = [
  { name: "actual relative read and UTF8 JSON", pass: true },
  { name: "actual absolute raw Path variable", absolute: true, pass: true },
  { name: "native observed execution cwd", native: "valid", pass: true },
  { name: "simple direct read", script: "import pathlib; pathlib.Path('resolved.txt').read_bytes()", pass: true },
  { name: "simple bound read", script: "import pathlib; target=pathlib.Path(r'./resolved.txt'); data=target.read_bytes()", pass: true },
  { name: "wrong cwd", workdir: "other" },
  { name: "missing cwd", workdir: "missing" },
  { name: "relative cwd", workdir: "relative" },
  { name: "wrong native item binding", native: "wrong-call" },
  { name: "unobserved native result", native: "no-result" },
  { name: "native cwd conflicts with explicit cwd", native: "conflicting" },
  { name: "non-shell tool", tool: "mcp_tool_call" },
  { name: "nonzero exit", exitCode: 1 },
  { name: "traceback despite zero exit", output: "Traceback (most recent call last):\nFileNotFoundError" },
  { name: "unknown operation", status: "UNKNOWN" },
  { name: "wrong durable output hash", wrongHash: true },
  { name: "shell suffix can mask exit", shellSuffix: "; Write-Output OK" },
  { name: "output claims without read", script: "import pathlib; print('matches=true')" },
  { name: "quoted read source", script: "import pathlib; print('pathlib.Path(resolved.txt).read_bytes()')" },
  { name: "deferred read", script: "import pathlib; reader=lambda: pathlib.Path('resolved.txt').read_bytes()" },
  { name: "conditional expression", script: "import pathlib; b=pathlib.Path('resolved.txt').read_bytes() if False else b''" },
  { name: "commented read", script: "import pathlib; # b=pathlib.Path('resolved.txt').read_bytes()" },
  { name: "different target", script: "import pathlib; b=pathlib.Path('other.txt').read_bytes()" },
  { name: "path traversal", script: "import pathlib; b=pathlib.Path('../resolved.txt').read_bytes()" },
  { name: "wildcard", script: "import pathlib; b=pathlib.Path('*.txt').read_bytes()" },
  { name: "computed path", script: "import pathlib; b=pathlib.Path('resolved' + '.txt').read_bytes()" },
  { name: "non-raw escape", script: "import pathlib; b=pathlib.Path('resolved\\x2etxt').read_bytes()" },
  { name: "missing import", script: pythonDirectRead },
  { name: "module replaced", script: "import pathlib; pathlib=other; " + pythonDirectRead },
  { name: "cwd changed before read", script: "import os,pathlib; os.chdir('other'); " + pythonDirectRead },
  { name: "bound path replaced", script: "import pathlib; p=pathlib.Path('resolved.txt'); p=pathlib.Path('other.txt'); b=p.read_bytes()" },
  { name: "wrong bound variable", script: "import pathlib; p=pathlib.Path('resolved.txt'); b=q.read_bytes()" },
  { name: "read method only referenced", script: "import pathlib; b=pathlib.Path('resolved.txt').read_bytes" },
  { name: "shell interpolation", script: "import pathlib; b=pathlib.Path('$file').read_bytes()" },
  { name: "legacy PowerShell-looking text is not fallback evidence", script: "import pathlib; print('Get-Content resolved.txt')" },
];
for (const sample of pythonCases) test(`Python readback: ${sample.name}`, () => {
  const f = fixture("创建 resolved.txt，内容必须完全等于 中文◉😀，必须重新读取");
  writeFileSync(join(f.root, "resolved.txt"), "中文◉😀");
  const m = f.context.mission;
  const script = sample.script ?? pythonSetup + (sample.absolute
    ? `p=pathlib.Path(r'${join(f.root, "resolved.txt")}'); b=p.read_bytes()` : pythonDirectRead) + pythonTail;
  const workdir = sample.workdir === "missing" || sample.native === "valid" ? undefined
    : sample.workdir === "relative" ? "." : sample.workdir === "other" ? join(f.root, "other") : f.root;
  const op = f.repository.prepareOperation({ missionId: m.id, stepId: f.context.step.id,
    attemptId: f.context.attempt.id, operationKey: "python-read", toolName: sample.tool ?? "shell_command",
    // Match the real conservative classification; recognizing a read is not permission to replay it.
    safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: {
      command: `python -c "${script}"${sample.shellSuffix ?? ""}`, workdir },
    expectedEffect: { relayCallId: "python-item" } }, m.fencingToken);
  f.repository.transitionOperation(op.id, "DISPATCHING", m.fencingToken);
  f.repository.transitionOperation(op.id, "DISPATCHED", m.fencingToken);
  f.repository.transitionOperation(op.id, "COMPLETED", m.fencingToken, {
    output: { exitCode: sample.exitCode ?? 0, output: sample.output ?? '{"text":"中文◉😀","matches":true}' },
    ...(sample.native ? { observedEffect: {
      codexExecutionCwd: sample.native === "conflicting" ? join(f.root, "other") : f.root,
      nativeCommandResultObserved: sample.native !== "no-result", approvalRequestObserved: false,
      codexItemId: sample.native === "wrong-call" ? "wrong" : "python-item",
      codexThreadId: "fixture-thread", codexTurnId: "fixture-turn", appServerStatus: "completed",
    } } : {}),
  });
  if (sample.status) f.db.sqlite.query("UPDATE mission_operations SET status=? WHERE id=?").run(sample.status, op.id);
  if (sample.wrongHash) f.db.sqlite.query("UPDATE mission_operations SET output_hash='wrong' WHERE id=?").run(op.id);
  const before = f.repository.getOperation(op.id);
  const result = f.verifier.verifyDeterministic(m.id, f.root);
  expect(result.requirements.find(x => x.type === "READBACK_CONFIRMED")?.status).toBe(sample.pass ? "PASS" : "FAIL");
  expect(result.evidence.some(e => e.kind === "FILE_READBACK_OPERATION" && e.sourceId === op.id)).toBe(Boolean(sample.pass));
  expect(f.repository.getOperation(op.id)).toEqual(before);
});

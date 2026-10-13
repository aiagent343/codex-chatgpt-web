import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";

// Regression from the 2026-10-05 ordinary-UI ZIP chain. Only isolated fixture
// files and in-memory ledgers; command strings are evidence data, never executed.
const fixtures: Array<{ root: string; db: WorkbenchDatabase }> = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.db.close();
    const target = realpathSync(f.root);
    if (!target.startsWith(realpathSync(tmpdir()) + sep)
      || !target.includes("verifier-readback-intent-")) throw Error("Unsafe fixture cleanup");
    rmSync(target, { recursive: true });
  }
});
function fixture(goal: string) {
  const root = mkdtempSync(join(tmpdir(), "verifier-readback-intent-"));
  const db = new WorkbenchDatabase(":memory:");
  fixtures.push({ root, db });
  const conversation = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "readback-intent-fixture" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "fixture",
    goal, cwd: root, threadId: "fixture-thread" });
  return { root, db, repository, recovery, context, verifier: new MissionVerifier(repository) };
}
function command(f: ReturnType<typeof fixture>, text: string, exitCode = 0, output = "read") {
  const m = f.repository.getMission(f.context.mission.id)!;
  let operation = f.repository.prepareOperation({ missionId: m.id, stepId: f.context.step.id,
    attemptId: f.context.attempt.id, operationKey: "command-" + f.repository.listOperations(m.id).length,
    toolName: "shell_command", safetyClass: "READ_ONLY", operationInput: { command: text, workdir: f.root } },
    m.fencingToken);
  operation = f.repository.transitionOperation(operation.id, "DISPATCHING", m.fencingToken);
  operation = f.repository.transitionOperation(operation.id, "DISPATCHED", m.fencingToken);
  return f.repository.transitionOperation(operation.id, "COMPLETED", m.fencingToken,
    { output: { status: "completed", exitCode, output } });
}

const actualFooter = "现在按开头要求，从当前目录的 chain-start.json 开始真实执行，直到回读验证或如实报告阻塞。";
const actualInstruction = "这是隔离的大上下文连续工具工程验证，不是三项业务任务。只在当前工作目录操作，不联网、不访问其他项目、不安装依赖。先用真实工具读取 chain-start.json；收到该工具结果后，再用下一次独立工具调用读取其中 next 指向的文件；继续按 next 读取，直到 next 为 null。每次必须先收到上一次结果再进行下一次读取，不并行、不把多个文件合并成一次调用。将依次实际读到的 token 写入新文件 chain-result.json，格式为 JSON 字符串数组；最后用另一次独立工具调用回读该结果文件，验证顺序和内容，再如实报告实际结果。不要猜测文件内容，不预报成功，不重复已成功写入。";
const lifecycleInstruction = "这是隔离的进程生命周期工程验证，不是三项业务任务。仅在当前工作目录操作，不访问其他项目、不安装依赖、不连接外部网络。请自主制作并实际验证一个仅依赖本机已有运行环境的短时本地 HTTP 测试服务：仅监听 127.0.0.1，使用系统分配的空闲端口，启动后不超过 15 秒自行正常结束；两次请求应返回不同的递增请求序号。实际启动它，读取就绪信息，依次请求两次并核对结果，等待其自然退出并确认退出码及端口不再监听。将实际 PID、端口、两次响应、退出码和验证结论写入 lifecycle-result.json，再用独立的真实工具调用回读核对。自主完成后报告结果和遗留问题，不把仅写出代码或打开窗口当作完成，不使用强制终止、不操作其他进程、不提权、不改安全设置。";

test.each([
  actualFooter,
  actualInstruction + "\n" + actualFooter,
  "执行上述任务，最后回读文件并检查顺序。",
  "验证文件内容后再执行下一步。",
  "Execute the task, then verify the output with readback checks.",
  "After readback verification, execute the next step.",
  lifecycleInstruction,
  "制作仅依赖现有运行环境的 HTTP 测试服务。",
  "测试服务仅依赖现有运行环境。",
  "制作仅依赖现有执行环境的 HTTP 测试服务。",
  "测试服务仅依赖现有执行环境。",
  "记录 unittest 运行环境。",
  "记录执行环境中 pytest 的版本。",
])("readback intent does not invent a test-runner command: %s", goal => {
  const f = fixture(goal);
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "Readback pending.");
  expect(result.requirements.some(r => r.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
  expect(result.gaps.some(r => r.requirementType === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
});

test.each([
  "执行测试并确保全部通过",
  "运行验证命令并保存输出",
  "检查脚本必须执行并返回成功",
  "Run the verification commands and preserve output.",
  "The check scripts must execute successfully.",
  "Run npm run typecheck and verify the result.",
  actualFooter + "然后运行 pytest，所有测试必须通过。",
  "在现有运行环境中执行测试。",
  "配置执行环境后运行验证命令。",
  "测试必须在现有运行环境中执行。",
  "运行环境中的 pytest 必须全部通过。",
])("explicit test or script execution still requires command evidence: %s", goal => {
  const f = fixture(goal);
  command(f, "Get-Content -LiteralPath 'result.txt'", 0, "contents");
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "Readback completed.");
  expect(result.requirements).toContainEqual(expect.objectContaining({
    type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
  }));
});

test("real readback can reach the existing semantic verifier, never automatic completion", () => {
  const f = fixture(actualInstruction + "\n" + actualFooter);
  const body = '["alpha","beta","gamma"]\n';
  writeFileSync(join(f.root, "chain-result.json"), body);
  command(f, "Get-Content -Raw -LiteralPath 'chain-result.json'", 0, body);
  const outcome = new MissionCompletionCoordinator(f.recovery)
    .begin(f.context.mission.id, "文件已回读，实际数组为 alpha、beta、gamma，顺序和内容已验证。", f.root);
  expect(outcome.action).toBe("MODEL_VERIFY");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
  if (outcome.action === "MODEL_VERIFY") {
    expect(outcome.deterministic.gaps).toHaveLength(0);
    expect(outcome.prompt).toContain("chain-result.json");
  }
});

test("removing an invented command requirement does not hide a failed real test", () => {
  const f = fixture(actualFooter);
  command(f, "python -m unittest", 1, "FAILED (failures=1)");
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "Verification passed.");
  expect(result.requirements).toContainEqual(expect.objectContaining({
    type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
  }));
});

test("runtime-environment wording still needs semantic verification, not exit-zero completion", () => {
  const f = fixture(lifecycleInstruction);
  const body = '{"verification_passed":true}\n';
  writeFileSync(join(f.root, "lifecycle-result.json"), body);
  command(f, "python .\\lifecycle_test.py", 0, body);
  command(f, "Get-Content -Raw -LiteralPath 'lifecycle-result.json'", 0, body);
  const outcome = new MissionCompletionCoordinator(f.recovery)
    .begin(f.context.mission.id, "结果已回读验证。", f.root);
  expect(outcome.action).toBe("MODEL_VERIFY");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
  if (outcome.action === "MODEL_VERIFY") {
    expect(outcome.deterministic.gaps).toHaveLength(0);
    expect(outcome.prompt).toContain("lifecycle-result.json");
  }
});

test("runtime-environment wording does not override actual failed test evidence", () => {
  const f = fixture(lifecycleInstruction);
  writeFileSync(join(f.root, "lifecycle-result.json"), '{"verification_passed":false}\n');
  command(f, "python -m unittest", 1, "FAILED (failures=1)");
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root, "验证通过。");
  expect(result.requirements).toContainEqual(expect.objectContaining({
    type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
  }));
});

test("readback wording cannot clear missing output or unknown side effects", () => {
  const f = fixture(actualInstruction + "\n" + actualFooter);
  const m = f.context.mission;
  let op = f.repository.prepareOperation({ missionId: m.id, stepId: f.context.step.id,
    attemptId: f.context.attempt.id, operationKey: "unknown-write", toolName: "shell_command",
    safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { command: "unknown write" } }, m.fencingToken);
  op = f.repository.transitionOperation(op.id, "DISPATCHING", m.fencingToken);
  op = f.repository.transitionOperation(op.id, "UNKNOWN", m.fencingToken);
  const result = f.verifier.verifyDeterministic(m.id, f.root, "Readback verified.");
  expect(result.status).toBe("WAITING_USER");
  expect(result.requirements).toContainEqual(expect.objectContaining({ type: "FILE_EXISTS", status: "FAIL" }));
  expect(result.requirements).toContainEqual(expect.objectContaining({ type: "UNSAFE_OPERATION_GATE", status: "WAITING_USER" }));
  expect(f.repository.getOperation(op.id)?.status).toBe("UNKNOWN");
});


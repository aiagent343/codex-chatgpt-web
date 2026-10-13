import { afterEach, expect, test } from "bun:test";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import { applicationWindowIntent, applicationWindowQuery, applicationWindowsConfirmed,
  APPLICATION_WINDOW_MAX_AGE_MS, type ApplicationWindowObservation, type ApplicationWindowObserver } from "../src/workbench/application-window";
import { AutonomousVerificationCoordinator } from "../src/workbench/autonomous/verification-coordinator";
import { readFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { ConversationManager } from "../src/workbench/manager";
import { WorkbenchLogger } from "../src/workbench/logging";
import type { CodexRunner } from "../src/workbench/types";

const databases: WorkbenchDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture(goal = "E:\\XM\\terminal64.exe，打开这个程序", observer?: ApplicationWindowObserver, now?: () => number) {
  const db = new WorkbenchDatabase(":memory:");
  databases.push(db);
  const cwd = process.cwd();
  const conversation = db.createConversation({ cwd, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "window-verification-fixture" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "fixture", goal, cwd,
    threadId: "fixture-thread" });
  const verifier = new MissionVerifier(repository, undefined, undefined, observer, now);
  return { db, cwd, repository, recovery, context, verifier,
    completion: new MissionCompletionCoordinator(recovery, verifier) };
}
function completedLaunch(f: ReturnType<typeof fixture>, output = "") {
  const m = f.repository.getMission(f.context.mission.id)!;
  let operation = f.repository.prepareOperation({ missionId: m.id, stepId: f.context.step.id,
    attemptId: f.context.attempt.id, operationKey: "launch-once", toolName: "shell_command",
    safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT",
    operationInput: { command: String.raw`Start-Process -FilePath 'E:\XM\terminal64.exe'` } }, m.fencingToken);
  operation = f.repository.transitionOperation(operation.id, "DISPATCHING", m.fencingToken);
  operation = f.repository.transitionOperation(operation.id, "DISPATCHED", m.fencingToken);
  f.repository.transitionOperation(operation.id, "COMPLETED", m.fencingToken,
    { output: { output, status: "completed", exitCode: 0 } });
}

test("actual MT5 regression: exit 0 and a model PASS must not complete an unobserved window", () => {
  const f = fixture();
  completedLaunch(f);
  let outcome = f.completion.begin(f.context.mission.id, "已启动 E:\\XM\\terminal64.exe。", f.cwd);
  if (outcome.action === "MODEL_VERIFY") outcome = f.completion.finishModel(f.context.mission.id, outcome,
    { status: "PASS", reasonCode: "operation_completed", gaps: [] });
  expect(outcome.action).toBe("WAITING_USER");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
  expect(f.repository.listOperations(f.context.mission.id)).toHaveLength(1);
});

test("model-written window evidence in ToolOutput cannot satisfy the independent window gate", () => {
  const f = fixture();
  completedLaunch(f, '{"visible":true,"windowHandle":"123","title":"MT5"}');
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.cwd, "窗口已打开。");
  expect(result.requirements).toContainEqual(expect.objectContaining({
    type: "APPLICATION_WINDOW_VISIBLE", status: "WAITING_USER",
  }));
});

function visible(): ApplicationWindowObservation {
  const sample = { observerSessionId: 1, processes: [{ path: "E:\\XM\\terminal64.exe", processId: 4321,
    sessionId: 1, startedAt: "2026-10-11T05:12:44Z", windowHandle: "123456", title: "Test Application", responding: true }] };
  return { samples: [structuredClone(sample), structuredClone(sample)] };
}

test("visible exact-target window reaches semantic verification and is freshly observed before completion", async () => {
  let calls = 0;
  const f = fixture(undefined, async () => { calls++; return visible(); });
  completedLaunch(f);
  const wrapper = new AutonomousVerificationCoordinator(f.recovery, f.completion);
  await wrapper.refreshApplicationWindowEvidence(f.context.mission.id);
  const pending = wrapper.begin(f.context.mission.id, "窗口已打开。", f.cwd);
  expect(pending.action).toBe("MODEL_VERIFY");
  if (pending.action !== "MODEL_VERIFY") throw Error("Expected independent semantic check");
  expect(pending.prompt).toContain("APPLICATION_WINDOW_OBSERVATION");
  expect(pending.prompt).toContain("shell exitCode=0");
  await wrapper.refreshApplicationWindowEvidence(f.context.mission.id);
  expect(wrapper.finishModel(f.context.mission.id, pending,
    { status: "PASS", reasonCode: "observed_window", gaps: [] }).action).toBe("COMPLETE");
  expect(calls).toBe(2);
});

test.each(["zero_handle", "empty_title", "wrong_executable", "wrong_session", "not_responding", "different_pid",
  "reused_pid", "one_sample", "query_error"])("independent observation rejects %s", async mode => {
  const observation = visible();
  const p = observation.samples[1]!.processes[0]!;
  if (mode === "zero_handle") p.windowHandle = "0";
  if (mode === "empty_title") p.title = "";
  if (mode === "wrong_executable") p.path = "E:\\Other\\terminal64.exe";
  if (mode === "wrong_session") p.sessionId = 2;
  if (mode === "not_responding") p.responding = false;
  if (mode === "different_pid") p.processId++;
  if (mode === "reused_pid") p.startedAt = "2026-10-11T05:13:00Z";
  if (mode === "one_sample") observation.samples.pop();
  if (mode === "query_error") observation.error = "timeout";
  const f = fixture(undefined, async () => observation);
  completedLaunch(f);
  await f.completion.refreshApplicationWindowEvidence(f.context.mission.id);
  const outcome = f.completion.begin(f.context.mission.id, "已打开", f.cwd);
  expect(outcome.action).toBe("WAITING_USER");
  expect(f.repository.listOperations(f.context.mission.id)).toHaveLength(1);
});

test("window closing during model verification blocks final PASS", async () => {
  let current = visible();
  const f = fixture(undefined, async () => current);
  completedLaunch(f);
  await f.completion.refreshApplicationWindowEvidence(f.context.mission.id);
  const pending = f.completion.begin(f.context.mission.id, "已打开", f.cwd);
  if (pending.action !== "MODEL_VERIFY") throw Error("Expected model verifier");
  current = { samples: [{ observerSessionId: 1, processes: [] }, { observerSessionId: 1, processes: [] }] };
  await f.completion.refreshApplicationWindowEvidence(f.context.mission.id);
  expect(f.completion.finishModel(f.context.mission.id, pending,
    { status: "PASS", reasonCode: "old_observation", gaps: [] }).action).toBe("WAITING_USER");
});

test("stale observations cannot complete and are never restored from the durable contract", async () => {
  let now = Date.now();
  const f = fixture(undefined, async () => visible(), () => now);
  completedLaunch(f);
  await f.verifier.refreshApplicationWindowEvidence(f.context.mission.id);
  expect(f.verifier.verifyDeterministic(f.context.mission.id, f.cwd).requirements.some(r =>
    r.type === "APPLICATION_WINDOW_VISIBLE" && r.status === "PASS")).toBe(true);
  now += APPLICATION_WINDOW_MAX_AGE_MS + 1;
  expect(f.verifier.verifyDeterministic(f.context.mission.id, f.cwd).status).toBe("WAITING_USER");
  expect(new MissionVerifier(f.repository).verifyDeterministic(f.context.mission.id, f.cwd).status).toBe("WAITING_USER");
});

test("legacy contract without a window requirement still rejects a model PASS", () => {
  const f = fixture();
  const contract = f.verifier.ensureContract(f.context.mission.id, f.cwd);
  f.repository.setAcceptanceContract(f.context.mission.id,
    { ...contract, requirements: contract.requirements.filter(r => r.type !== "APPLICATION_WINDOW_VISIBLE") },
    f.repository.getMission(f.context.mission.id)!.fencingToken);
  completedLaunch(f);
  expect(f.completion.begin(f.context.mission.id, "已打开", f.cwd).action).toBe("WAITING_USER");
});

test.each(["E:\\XM\\terminal64.exe，打开这个程序", "请打开 MT5", 'Launch "C:\\Program Files\\Example\\App.exe"',
  "请启动这个应用的可见窗口：E:\\XM\\terminal64.exe"])("GUI intent %s", goal => {
  expect(applicationWindowIntent(goal)).not.toBeNull();
});
test.each(["仅分析 E:\\XM\\terminal64.exe，不要启动程序", "检查 MT5 为什么没有显示窗口", "Run python.exe --version",
  "Start the headless background service", "分析桌面文件，给出每个程序的打开方式", "不要打开这个程序 E:\\XM\\terminal64.exe"])
  ("non-GUI request %s", goal => { expect(applicationWindowIntent(goal)).toBeNull(); });

test("query encodes arbitrary path data; it never starts, stops or changes a desktop", () => {
  const target = "C:\\Apps\\O'Brien $special\\App.exe";
  const script = applicationWindowQuery([target]);
  expect(script).not.toContain(target);
  expect(script).not.toMatch(/Start-Process|Stop-Process|taskkill|Add-Type|SwitchDesktop|CreateProcess/iu);
  expect(script).toContain("$candidate.Refresh()");
  expect(applicationWindowsConfirmed(["e:/xm/terminal64.exe"], visible())).toBe(true);
});

test("normal, restart and final model-PASS call sites all refresh independent window evidence", () => {
  const source = readFileSync(new URL("../src/workbench/manager.ts", import.meta.url), "utf8");
  expect(source).toMatch(/await this\.completion!\.refreshApplicationWindowEvidence\(missionId\);[\s\S]{0,180}this\.completion!\.resume/);
  expect(source).toMatch(/await this\.completion\.refreshApplicationWindowEvidence\(activeMissionId\);[\s\S]{0,180}this\.completion\.begin/);
  expect(source).toMatch(/finalDecision\.status === "PASS"[\s\S]{0,360}refreshApplicationWindowEvidence[\s\S]{0,300}finishModel/);
});

test("manager withholds completed UI and assistant claim when launch exit is zero but no window exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "zlp-window-manager-"));
  const db = new WorkbenchDatabase(":memory:");
  try {
    const repository = new MissionRepository(db);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "window-manager", leaseMs: 60_000 });
    let calls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      calls++;
      await emit({ type: "thread.started", thread_id: "window-manager-fixture" });
      // Fixture events only; this command is NEVER executed.
      const command = "Start-Process 'Z:\\nonexistent-window-fixture-379c83\\App.exe'";
      const mission = repository.getMission(options.missionId!)!;
      let operation = repository.prepareOperation({ missionId: mission.id, stepId: options.stepId!,
        attemptId: options.attemptId!, operationKey: "fixture-launch", toolName: "shell_command",
        safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { command } }, mission.fencingToken);
      operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
      operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
      repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken,
        { output: { output: "", status: "completed", exitCode: 0 } });
      await emit({ type: "item.started", item: { id: "launch", type: "command_execution", command } });
      await emit({ type: "item.completed", item: { id: "launch", type: "command_execution", command,
        aggregated_output: "", status: "completed", exit_code: 0 } });
      await emit({ type: "item.completed", item: { id: "claim", type: "agent_message", text: "已启动程序。" } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: "window-manager-fixture", stderr: "", cancelled: false, executionClosed: true };
    } };
    const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "workbench.log")), undefined, recovery);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "Z:\\nonexistent-window-fixture-379c83\\App.exe，打开这个程序");
    const started = Date.now();
    while (manager.activeTurnCount()) {
      if (Date.now() - started > 10_000) throw Error("Window manager fixture did not close");
      await Bun.sleep(10);
    }
    const messages = db.listMessages(conversation.id);
    expect(calls).toBe(1);
    expect(messages.some(m => m.metadata.code === "mission_verification_passed")).toBe(false);
    expect(messages.some(m => m.eventType === "ASSISTANT")).toBe(false);
    expect(messages.some(m => m.content.includes("未确认目标应用窗口已打开"))).toBe(true);
    const mission = db.sqlite.query("SELECT id FROM missions").get() as { id: string };
    expect(repository.getMission(mission.id)?.status).toBe("WAITING_USER");
    expect(repository.listOperations(mission.id)).toHaveLength(1);
  } finally {
    db.close();
    const target = realpathSync(root);
    if (!target.startsWith(realpathSync(tmpdir()) + sep) || !target.includes("zlp-window-manager-")) throw Error("Unsafe fixture cleanup");
    rmSync(target, { recursive: true });
  }
}, 15_000);

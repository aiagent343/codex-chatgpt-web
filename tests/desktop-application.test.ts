import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESKTOP_APPLICATION_POLICY_ENV, DESKTOP_APPLICATION_TOOL, desktopApplicationArgument,
  desktopApplicationPolicy, desktopApplicationTarget, openDesktopApplication } from "../src/workbench/desktop-application";
import { isolatedCodexChildEnvironment } from "../src/workbench/codex-runner";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService, AppServerApprovalBridge } from "../src/workbench/mission/approval";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";

const path = "E:\\XM\\terminal64.exe", goal = path + "，打开这个程序";
const policy = { targets: [{ path, sha256: "a".repeat(64), guards: [] }], userEnvironment: {
  USERPROFILE: "C:\\Users\\Test", APPDATA: "C:\\Users\\Test\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
  TEMP: "C:\\Users\\Test\\AppData\\Local\\Temp", TMP: "C:\\Users\\Test\\AppData\\Local\\Temp" } };
const env = { CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY: "on-request", CODEX_WEB_GPT_WORKBENCH_SANDBOX: "workspace-write",
  [DESKTOP_APPLICATION_POLICY_ENV]: JSON.stringify(policy) };
const databases: WorkbenchDatabase[] = [], roots: string[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true }); });

test("capability is opt-in and its configuration is not inherited by Codex commands", () => {
  expect(desktopApplicationPolicy({})).toBeNull();
  expect(desktopApplicationPolicy(env)).toEqual(policy);
  expect(isolatedCodexChildEnvironment(env)[DESKTOP_APPLICATION_POLICY_ENV]).toBeUndefined();
  expect(isolatedCodexChildEnvironment(env).CODEX_WEB_GPT_WORKBENCH_SANDBOX).toBe("workspace-write");
});
test.each([{ path, args: [] }, { path, command: "anything" }, { path: "cmd.exe" }, { path: "\\\\server\\app.exe" },
  { path: "E:\\XM\\terminal64.exe:payload" }, { path: "E:\\XM\\terminal64.exe\u0000" }])("rejects unsupported launch arguments %j", args => {
  expect(() => desktopApplicationArgument(args)).toThrow();
});
test.each(["不要打开 " + path, "仅分析 " + path, "打开 C:\\Other\\terminal64.exe", "启动 MT5"])("requires explicit target in the actual user goal: %s", text => {
  expect(() => desktopApplicationTarget(policy, text, { path })).toThrow();
});
test("rejects non-allowlisted target and malformed policies", () => {
  expect(() => desktopApplicationTarget(policy, "打开 C:\\Other\\app.exe", { path: "C:\\Other\\app.exe" })).toThrow();
  expect(() => desktopApplicationPolicy({ [DESKTOP_APPLICATION_POLICY_ENV]: JSON.stringify({ ...policy, shell: true }) })).toThrow();
  expect(desktopApplicationTarget(policy, goal, { path })).toEqual(policy.targets[0]);
});
test("invisible existing process is never relaunched", async () => {
  const root = mkdtempSync(join(tmpdir(), "desktop-capability-test-")); roots.push(root);
  const file = join(root, "pinned-fixture.exe"); writeFileSync(file, "not executable test fixture");
  const target = { path: file, sha256: createHash("sha256").update("not executable test fixture").digest("hex"), guards: [] };
  const sample = { observerSessionId: 1, processes: [{ path: file, processId: 123, sessionId: 1, startedAt: new Date().toISOString(), windowHandle: "0", title: "", responding: true }] };
  const result = await openDesktopApplication({ ...policy, targets: [target] }, target, new AbortController().signal,
    async () => ({ samples: [sample, sample] }));
  expect(result).toMatchObject({ launched: false, success: false, reason: "existing_process_without_confirmed_window_no_relaunch" });
});

function fixture(openerFailure = false) {
  const db = new WorkbenchDatabase(":memory:"); databases.push(db);
  const cwd = process.cwd(), conversation = db.createConversation({ cwd, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(db), post = new PostToolRecoveryCoordinator(repository, { instanceId: "desktop-test" });
  const context = post.createTurnMission({ conversationId: conversation.id, title: "open application", goal, cwd });
  post.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-execution");
  post.bindThread(context.mission.id, context.attempt.id, "thread-1");
  post.bindAppServerTurn(context.mission.id, context.attempt.id, "thread-1", "turn-1");
  const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "open-once", toolName: DESKTOP_APPLICATION_TOOL,
    operationInput: { path }, safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", expectedEffect: { relayCallId: "call-1" } }, context.mission.fencingToken);
  const approvals = new ApprovalLifecycleService(db, repository);
  let launches = 0;
  const runner = new ProcessAppServerCodexRunner({ env, codexHome: cwd, repository, postToolRecovery: post,
    desktopApplicationOpener: async () => { launches++; if (openerFailure) throw Error("fixture unknown");
      return { success: true, launched: true, windowConfirmed: true, path, processId: 123, reason: "fixture_visible" }; } });
  const bridge = new AppServerApprovalBridge(approvals, { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
  runner.installApprovalBridge(bridge);
  const sent: unknown[] = [];
  const active = { options: { conversationId: conversation.id, missionId: context.mission.id,
    stepId: context.step.id, attemptId: context.attempt.id }, threadId: "thread-1", turnId: "turn-1",
    approvalRequests: new Map(), desktopResults: new Map(), readOnlyCommandRequests: new Map(), signal: new AbortController().signal,
    transport: { running: true, async send(value: unknown) { sent.push(value); } } };
  (runner as any).active = active;
  const request = { id: 81, method: "item/tool/call", params: { threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: null, tool: DESKTOP_APPLICATION_TOOL, arguments: { path } } };
  const receive = (message: unknown) => (runner as any).processMessage(active, message, async (event: any) => {
    if (event.type === "item.completed") post.settleAppServerToolItem(context.mission.id, event.item.id,
      event.item.success ? "completed" : "failed", { success: event.item.success, contentItems: event.item.content_items });
  });
  return { db, conversation, context, repository, operation, runner, approvals, bridge, active, request, receive, sent, launches: () => launches };
}
test.each(["accept", "decline", "cancel"] as const)("exact %s approval controls the host launch once", async decision => {
  const f = fixture(); await f.receive(f.request);
  expect(f.launches()).toBe(0);
  const approval = f.approvals.listPublic(f.conversation.id)[0]!;
  expect(approval.kind).toBe("APPLICATION_LAUNCH"); expect(approval.command).toContain(path);
  f.approvals.recordDecision({ approvalId: approval.id, conversationId: f.conversation.id, decision, expectedVersion: approval.version });
  await f.bridge.sendPending(approval.id, f.conversation.id);
  expect(f.launches()).toBe(decision === "accept" ? 1 : 0);
  const response = (f.sent[0] as any).result;
  expect(response.success).toBe(decision === "accept");
  expect(response.contentItems[0].type).toBe("inputText");
  await f.receive({ method: "serverRequest/resolved", params: { requestId: 81, threadId: "thread-1" } });
  await f.receive({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1",
    item: { id: "call-1", type: "dynamicToolCall", tool: DESKTOP_APPLICATION_TOOL, status: response.success ? "completed" : "failed", ...response } } });
  expect(f.repository.getOperation(f.operation.id)?.status).toBe(decision === "accept" ? "COMPLETED" : "CANCELLED");
  await expect(f.receive(f.request)).rejects.toThrow(); expect(f.launches()).toBe(decision === "accept" ? 1 : 0);
});
test("host exception remains an unconfirmed failure, never a fabricated no-effect result", async () => {
  const f = fixture(true); await f.receive(f.request); const a = f.approvals.listPublic(f.conversation.id)[0]!;
  f.approvals.recordDecision({ approvalId: a.id, conversationId: f.conversation.id, decision: "accept", expectedVersion: a.version });
  await f.bridge.sendPending(a.id, f.conversation.id);
  expect(JSON.parse((f.sent[0] as any).result.contentItems[0].text)).toMatchObject({ success: false, launched: null, windowConfirmed: false });
  await expect(f.receive(f.request)).rejects.toThrow(); expect(f.launches()).toBe(1);
});
test.each(["wrong_thread", "wrong_turn", "namespace", "tool", "arguments", "item"])("rejects mismatched dynamic tool %s", async mode => {
  const f = fixture(), request = structuredClone(f.request);
  if (mode === "wrong_thread") request.params.threadId = "other";
  if (mode === "wrong_turn") request.params.turnId = "other";
  if (mode === "namespace") (request.params as any).namespace = "other";
  if (mode === "tool") request.params.tool = "arbitrary_shell";
  if (mode === "arguments") (request.params.arguments as any).args = ["/account"];
  if (mode === "item") request.params.callId = "other";
  await expect(f.receive(request)).rejects.toThrow(); expect(f.launches()).toBe(0);
});
test("fabricated completion cannot replace the actual host result", async () => {
  const f = fixture();
  await expect(f.receive({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1",
    item: { id: "call-1", type: "dynamicToolCall", tool: DESKTOP_APPLICATION_TOOL, success: true, contentItems: [] } } })).rejects.toThrow();
  expect(f.launches()).toBe(0);
});

// Fixed Codex dynamic calls finish with item/completed, without the separate
// serverRequest/resolved notification used by command/file approvals.
test.each(["accept", "decline", "cancel"] as const)("dynamic %s completion resolves its exact approval without a synthetic server notification", async decision => {
  const f = fixture(); await f.receive(f.request);
  const a = f.approvals.listPublic(f.conversation.id)[0]!;
  f.approvals.recordDecision({ approvalId: a.id, conversationId: f.conversation.id, decision, expectedVersion: a.version });
  await f.bridge.sendPending(a.id, f.conversation.id);
  const response = (f.sent[0] as any).result;
  expect(f.active.approvalRequests.size).toBe(1);
  await f.receive({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1",
    item: { id: "call-1", type: "dynamicToolCall", tool: DESKTOP_APPLICATION_TOOL,
      status: response.success ? "completed" : "failed", ...response } } });
  expect(f.active.approvalRequests.size).toBe(0);
  expect(f.approvals.listPublic(f.conversation.id)[0]).toMatchObject({status:"RESOLVED",responseState:"SENT"});
  expect(f.approvals.health()).toEqual({pendingApprovals:0,unresolvedApprovals:0,unknownApprovalResponses:0});
  expect(f.repository.getOperation(f.operation.id)?.status).toBe(decision === "accept" ? "COMPLETED" : "CANCELLED");
  expect(f.launches()).toBe(decision === "accept" ? 1 : 0);
});

test("dynamic nonterminal item cannot close the approval even when it echoes the result", async () => {
  const f = fixture(); await f.receive(f.request); const a = f.approvals.listPublic(f.conversation.id)[0]!;
  f.approvals.recordDecision({approvalId:a.id,conversationId:f.conversation.id,decision:"accept",expectedVersion:a.version});
  await f.bridge.sendPending(a.id,f.conversation.id);
  await expect(f.receive({method:"item/completed",params:{threadId:"thread-1",turnId:"turn-1",
    item:{id:"call-1",type:"dynamicToolCall",tool:DESKTOP_APPLICATION_TOOL,status:"inProgress",...(f.sent[0] as any).result}}})).rejects.toThrow();
  expect(f.active.approvalRequests.size).toBe(1);
});

test.each(["threadId","turnId","itemId","conversationId","missionId","attemptId","requestId"])("dynamic resolution rejects mismatched %s", async field => {
  const f=fixture(); await f.receive(f.request); const a=f.approvals.listPublic(f.conversation.id)[0]!;
  f.approvals.recordDecision({approvalId:a.id,conversationId:f.conversation.id,decision:"accept",expectedVersion:a.version});
  await f.bridge.sendPending(a.id,f.conversation.id);
  const input={requestId:81,threadId:"thread-1",turnId:"turn-1",itemId:"call-1",conversationId:f.conversation.id,
    missionId:f.context.mission.id,attemptId:f.context.attempt.id};
  (input as any)[field]=field==="requestId"?82:"other";
  expect(()=>f.bridge.observeDesktopToolCompleted(input)).toThrow();
  expect(f.approvals.listPublic(f.conversation.id)[0]?.status).toBe("DECIDED");
});

test("dynamic result must be durably settled before its approval resolves", async () => {
  const f=fixture(); await f.receive(f.request); const a=f.approvals.listPublic(f.conversation.id)[0]!;
  f.approvals.recordDecision({approvalId:a.id,conversationId:f.conversation.id,decision:"accept",expectedVersion:a.version});
  await f.bridge.sendPending(a.id,f.conversation.id);
  await expect((f.runner as any).processMessage(f.active,{method:"item/completed",params:{threadId:"thread-1",turnId:"turn-1",
    item:{id:"call-1",type:"dynamicToolCall",tool:DESKTOP_APPLICATION_TOOL,status:"completed",...(f.sent[0] as any).result}}},async()=>{})).rejects.toThrow("durable terminal result");
  expect(f.active.approvalRequests.size).toBe(1);
});

test("unknown response delivery is not silently converted to resolved", async () => {
  const f=fixture(); await f.receive(f.request); const a=f.approvals.listPublic(f.conversation.id)[0]!;
  f.approvals.recordDecision({approvalId:a.id,conversationId:f.conversation.id,decision:"accept",expectedVersion:a.version});
  f.active.transport.send=async value=>{f.sent.push(value);throw Error("fixture send unknown");};
  await expect(f.bridge.sendPending(a.id,f.conversation.id)).rejects.toThrow();
  await expect(f.receive({method:"item/completed",params:{threadId:"thread-1",turnId:"turn-1",
    item:{id:"call-1",type:"dynamicToolCall",tool:DESKTOP_APPLICATION_TOOL,status:"completed",...(f.sent[0] as any).result}}})).rejects.toThrow("confirmed result delivery");
  expect(f.active.approvalRequests.size).toBe(1);
  expect(f.approvals.listPublic(f.conversation.id)[0]?.responseState).toBe("UNKNOWN");
  expect(f.launches()).toBe(1);
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { Database as SqliteDatabase } from "bun:sqlite";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import {
  ApprovalLifecycleError,
  ApprovalLifecycleService,
  AppServerApprovalBridge,
  type ApprovalLineage,
} from "../src/workbench/mission/approval";
import { approvalSnapshotIsNewer, approvalStatusText } from "../src/workbench/web/approval-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(options: { now?: Date; timeoutMs?: number; toolName?: string; operationInput?: unknown } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cww-approval-")); roots.push(root);
  const databasePath = join(root, "workbench.sqlite");
  const database = new WorkbenchDatabase(databasePath);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "approval-owner", leaseMs: 60_000 });
  const threadId = "019ff000-0000-7000-8000-000000000401";
  const turnId = "019ff000-0000-7000-8000-000000000402";
  const itemId = "approval-item-1";
  const context = postTool.createTurnMission({ conversationId: conversation.id, title: "approval", goal: "approve once", threadId });
  repository.bindAttemptRuntime(context.attempt.id, context.mission.fencingToken, { codexThreadId: threadId, codexTurnId: turnId });
  const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "approval-op", toolName: options.toolName ?? "shell_command",
    safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: options.operationInput ?? { command: "Set-Content result.txt ok", cwd: root } },
  context.mission.fencingToken);
  repository.bindOperationExecution(operation.id, context.mission.fencingToken, { codexItemId: itemId });
  let current = options.now ?? new Date();
  const approvals = new ApprovalLifecycleService(database, repository,
    { clock: () => current, timeoutMs: options.timeoutMs ?? 30_000 });
  const lineage: ApprovalLineage = { conversationId: conversation.id, missionId: context.mission.id,
    stepId: context.step.id, attemptId: context.attempt.id, operationId: operation.id };
  const commandRequest = { id: 41, method: "item/commandExecution/requestApproval" as const,
    params: { threadId, turnId, itemId, startedAtMs: current.getTime(), command: "Set-Content result.txt ok", cwd: root,
      reason: "Write the requested result" } };
  return { root, databasePath, database, repository, postTool, context, operation, approvals, lineage, commandRequest,
    setNow(value: Date) { current = value; } };
}

function approveNativeMcpPermission(value: ReturnType<typeof fixture>, options: {
  id: string | number; serverName?: string; toolName?: string;
}) {
  const serverName = options.serverName ?? "fixture_server";
  const toolName = options.toolName ?? "collect";
  const request = { id: options.id, method: "mcpServer/elicitation/request" as const, params: {
    threadId: value.commandRequest.params.threadId, turnId: value.commandRequest.params.turnId,
    serverName, mode: "form", message: `Allow the ${serverName} MCP server to run tool \"${toolName}\"?`,
    requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"],
      tool_description: "Run one exact MCP tool call.", tool_params: {}, tool_params_display: [] },
  } };
  const approval = value.approvals.observeServerRequest(request, value.lineage);
  value.approvals.recordDecision({ approvalId: approval.id, conversationId: approval.conversationId,
    decision: "accept", expectedVersion: approval.version });
  expect(value.approvals.responseEnvelope(approval.id)).toEqual({ id: options.id,
    result: { action: "accept", content: {} } });
  value.approvals.prepareResponseDelivery(approval.id);
  value.approvals.markResponseSent(approval.id);
  value.approvals.observeResolvedNotification({ requestId: options.id,
    threadId: value.commandRequest.params.threadId });
  return approval;
}

describe("persistent App Server Approval lifecycle", () => {
  test("read-only transcript correlation rejects reused IDs and earlier attempts", () => {
    const value = fixture();
    const call = value.database.startToolCall({ conversationId: value.lineage.conversationId,
      codexItemId: "local-run:" + value.commandRequest.params.itemId, name: "shell_command", command: "fixture" });
    value.setNow(new Date(Date.now() + 1_000));
    const requested = value.approvals.observeServerRequest(value.commandRequest, value.lineage);
    expect(requested.toolCallMessageId).toBe(call.messageId);
    value.database.startToolCall({ conversationId: value.lineage.conversationId,
      codexItemId: "different-run:" + value.commandRequest.params.itemId, name: "shell_command", command: "fixture" });
    expect(value.approvals.observeServerRequest(value.commandRequest, value.lineage).toolCallMessageId).toBeNull();
    value.database.close();
    const older = fixture();
    older.database.startToolCall({ conversationId: older.lineage.conversationId,
      codexItemId: "previous-run:" + older.commandRequest.params.itemId, name: "shell_command", command: "fixture",
      createdAt: "2020-01-01T00:00:00Z" });
    expect(older.approvals.observeServerRequest(older.commandRequest, older.lineage).toolCallMessageId).toBeNull();
    older.database.close();
  });
  test("countdown expiry is display-only, while durable timeout is explicit", () => {
    const pending = {status:"REQUESTED",responseState:"NONE",expiresAt:"2026-10-06T05:00:00Z"};
    expect(approvalStatusText(pending, Date.parse("2026-10-06T04:58:35Z"))).toContain("1分25秒");
    expect(approvalStatusText(pending, Date.parse("2026-10-06T05:00:01Z"))).toContain("等待服务端确认");
    expect(approvalStatusText({...pending,status:"RESOLVED",responseState:"SENT",decision:"TIMED_OUT"})).toContain("不是手动拒绝");
    expect(approvalStatusText({...pending,responseState:"UNKNOWN"})).toContain("不要重试");
  });
  test("crosses the App Server operation boundary exactly around one approved response", () => {
    const approved = fixture();
    approved.postTool.markAppServerExecution(approved.context.mission.id, approved.context.attempt.id, "execution-1");
    const request = approved.approvals.observeServerRequest(approved.commandRequest, approved.lineage);
    approved.approvals.recordDecision({ approvalId: request.id, conversationId: request.conversationId,
      decision: "accept", expectedVersion: request.version });
    approved.approvals.prepareResponseDelivery(request.id, request.conversationId);
    expect(approved.repository.getOperation(approved.operation.id)?.status).toBe("DISPATCHING");
    approved.approvals.markResponseSent(request.id, request.conversationId);
    expect(approved.repository.getOperation(approved.operation.id)?.status).toBe("DISPATCHED");
    approved.approvals.observeResolvedNotification({ requestId: approved.commandRequest.id,
      threadId: approved.commandRequest.params.threadId });
    expect(approved.approvals.listPublic(request.conversationId)[0]).toMatchObject({
      status: "RESOLVED", responseState: "SENT",
    });
    approved.database.close();

    const declined = fixture();
    declined.postTool.markAppServerExecution(declined.context.mission.id, declined.context.attempt.id, "execution-2");
    const declinedRequest = declined.approvals.observeServerRequest(declined.commandRequest, declined.lineage);
    declined.approvals.recordDecision({ approvalId: declinedRequest.id, conversationId: declinedRequest.conversationId,
      decision: "decline", expectedVersion: declinedRequest.version });
    declined.approvals.prepareResponseDelivery(declinedRequest.id, declinedRequest.conversationId);
    declined.approvals.markResponseSent(declinedRequest.id, declinedRequest.conversationId);
    expect(declined.repository.getOperation(declined.operation.id)?.status).toBe("CANCELLED");
    declined.database.close();
  });

  test("marks approved App Server wire ambiguity UNKNOWN without reopening the operation", async () => {
    const value = fixture();
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id, "execution-unknown");
    const bridge = new AppServerApprovalBridge(value.approvals, {
      send() { throw new Error("wire may have crossed the physical boundary"); },
    }, () => value.lineage);
    const request = bridge.observe(value.commandRequest)!;
    value.approvals.recordDecision({ approvalId: request.id, conversationId: request.conversationId,
      decision: "accept", expectedVersion: request.version });
    await expect(bridge.sendPending(request.id, request.conversationId)).rejects.toThrow("delivery is unknown");
    expect(value.approvals.listPublic(request.conversationId)[0]).toMatchObject({ responseState: "UNKNOWN" });
    expect(value.repository.getOperation(value.operation.id)?.status).toBe("DISPATCHING");
    expect(() => value.approvals.markResponseSent(request.id, request.conversationId)).toThrow("not pending");
    value.database.close();
  });

  test("persists exact command approval and gates physical operation dispatch until response delivery", () => {
    const value = fixture();
    const requested = value.approvals.observeServerRequest(value.commandRequest, value.lineage);
    expect(requested).toMatchObject({ kind: "COMMAND", status: "REQUESTED", decision: "PENDING",
      responseState: "NONE", command: "Set-Content result.txt ok", scope: "EXACT_REQUEST",
      sessionCaching: false, sandboxExpansion: false, version: 1 });
    expect(() => value.repository.transitionOperation(value.operation.id, "DISPATCHING",
      value.context.mission.fencingToken)).toThrow("requires an exact Approval");

    const decided = value.approvals.recordDecision({ approvalId: requested.id,
      conversationId: value.lineage.conversationId, decision: "accept", expectedVersion: requested.version });
    expect(decided).toMatchObject({ decision: "APPROVED", responseState: "PENDING", version: 2 });
    expect(value.approvals.responseEnvelope(requested.id)).toEqual({ id: 41, result: { decision: "accept" } });
    expect(() => value.repository.transitionOperation(value.operation.id, "DISPATCHING",
      value.context.mission.fencingToken)).toThrow("not authoritatively settled");

    const sent = value.approvals.markResponseSent(requested.id);
    expect(sent).toMatchObject({ responseState: "SENT", version: 3 });
    const dispatching = value.repository.transitionOperation(value.operation.id, "DISPATCHING",
      value.context.mission.fencingToken);
    expect(dispatching.status).toBe("DISPATCHING");
    const resolved = value.approvals.observeResolvedNotification({ requestId: 41,
      threadId: value.commandRequest.params.threadId });
    expect(resolved).toMatchObject({ status: "RESOLVED", decision: "APPROVED", responseState: "SENT", version: 4 });
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events WHERE approval_id=?")
      .get(requested.id)).toEqual({ count: 4 });
    expect(() => value.database.sqlite.query("UPDATE approval_events SET event_type='TIMED_OUT' WHERE approval_id=?")
      .run(requested.id)).toThrow("immutable");
    expect(value.approvals.observeServerRequest(value.commandRequest, value.lineage)).toMatchObject({
      id: requested.id, status: "RESOLVED", version: 4,
    });
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events WHERE approval_id=?")
      .get(requested.id)).toEqual({ count: 4 });
    value.database.close();
  });

  test("deduplicates the same request identity and rejects semantic, stale, and session-scope replay", () => {
    const value = fixture();
    const first = value.approvals.observeServerRequest(value.commandRequest, value.lineage);
    expect(value.approvals.observeServerRequest(value.commandRequest, value.lineage)).toEqual(first);
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events").get()).toEqual({ count: 1 });
    expect(() => value.approvals.observeServerRequest({ ...value.commandRequest,
      params: { ...value.commandRequest.params, reason: "changed" } }, value.lineage))
      .toThrow("reused with different semantics");
    expect(() => value.approvals.recordDecision({ approvalId: first.id, conversationId: first.conversationId,
      decision: "accept", expectedVersion: 0 })).toThrow("stale");
    expect(() => value.approvals.recordDecision({ approvalId: first.id, conversationId: first.conversationId,
      decision: "acceptForSession" as "accept", expectedVersion: 1 })).toThrow(ApprovalLifecycleError);
    value.database.close();
  });

  test("decline and timeout never authorize an operation", () => {
    const declined = fixture();
    const request = declined.approvals.observeServerRequest(declined.commandRequest, declined.lineage);
    declined.approvals.recordDecision({ approvalId: request.id, conversationId: request.conversationId,
      decision: "decline", expectedVersion: request.version });
    declined.approvals.markResponseSent(request.id);
    expect(() => declined.repository.transitionOperation(declined.operation.id, "DISPATCHING",
      declined.context.mission.fencingToken)).toThrow("requires an exact Approval");
    declined.database.close();

    const start = new Date();
    const timed = fixture({ now: start, timeoutMs: 1_000 });
    const expiring = timed.approvals.observeServerRequest(timed.commandRequest, timed.lineage);
    timed.setNow(new Date(start.getTime() + 1_001));
    expect(() => timed.approvals.recordDecision({ approvalId: expiring.id,
      conversationId: expiring.conversationId, decision: "accept", expectedVersion: expiring.version }))
      .toThrow("expired");
    expect(timed.approvals.expireDue()).toEqual([expect.objectContaining({ id: expiring.id, decision: "TIMED_OUT",
      responseState: "PENDING" })]);
    expect(timed.approvals.responseEnvelope(expiring.id)).toEqual({ id: 41, result: { decision: "cancel" } });
    expect(() => timed.repository.transitionOperation(timed.operation.id, "DISPATCHING",
      timed.context.mission.fencingToken)).toThrow("requires an exact Approval");
    timed.database.close();
  });

  test("timeout honors exact milliseconds and emits one cancellation only at the deadline", () => {
    const start=new Date('2026-09-29T00:00:00.824Z');
    const value=fixture({now:start,timeoutMs:1_000});
    try {
      const request=value.approvals.observeServerRequest(value.commandRequest,value.lineage);
      for(const time of ['2026-09-29T00:00:01.563Z','2026-09-29T00:00:01.823Z']) {
        value.setNow(new Date(time));expect(value.approvals.expireDue()).toEqual([]);
        expect(value.approvals.listPublic(request.conversationId)).toEqual([expect.objectContaining({id:request.id,status:'REQUESTED',decision:'PENDING',responseState:'NONE'})]);
        expect(value.database.sqlite.query("SELECT count(*) n FROM approval_events WHERE event_type='TIMED_OUT'").get()).toEqual({n:0});
      }
      value.setNow(new Date('2026-09-29T00:00:01.824Z'));
      expect(value.approvals.expireDue()).toEqual([expect.objectContaining({id:request.id,decision:'TIMED_OUT',responseState:'PENDING'})]);
      expect(value.approvals.responseEnvelope(request.id)).toEqual({id:41,result:{decision:'cancel'}});
      value.setNow(new Date('2026-09-29T00:00:01.825Z'));expect(value.approvals.expireDue()).toEqual([]);
      expect(value.database.sqlite.query("SELECT count(*) n FROM approval_events WHERE event_type='TIMED_OUT'").get()).toEqual({n:1});
      expect(()=>value.repository.transitionOperation(value.operation.id,'DISPATCHING',value.context.mission.fencingToken)).toThrow('requires an exact Approval');
    } finally {value.database.close();}
  });

  test("restart preserves pending requests and fail-closes ambiguous decided response delivery", () => {
    const value = fixture();
    const request = value.approvals.observeServerRequest(value.commandRequest, value.lineage);
    value.approvals.recordDecision({ approvalId: request.id, conversationId: request.conversationId,
      decision: "accept", expectedVersion: request.version });
    value.database.close();

    const database = new WorkbenchDatabase(value.databasePath);
    const repository = new MissionRepository(database);
    const approvals = new ApprovalLifecycleService(database, repository);
    expect(approvals.listPublic(request.conversationId)).toEqual([expect.objectContaining({
      id: request.id, decision: "APPROVED", responseState: "UNKNOWN", version: 3,
    })]);
    expect(() => repository.transitionOperation(value.operation.id, "DISPATCHING",
      value.context.mission.fencingToken)).toThrow("not authoritatively settled");
    expect(() => approvals.markResponseSent(request.id)).toThrow("not pending");
    database.close();
  });

  test("file approval is exact, workspace-bounded, and cannot expand a session sandbox", () => {
    const value = fixture({ toolName: "apply_patch", operationInput: { patch: "*** Begin Patch" } });
    const fileRequest = { id: "file-request-1", method: "item/fileChange/requestApproval" as const,
      params: { threadId: value.commandRequest.params.threadId, turnId: value.commandRequest.params.turnId,
        itemId: value.commandRequest.params.itemId, startedAtMs: Date.now(), grantRoot: value.root,
        reason: "Modify one requested file" } };
    const request = value.approvals.observeServerRequest(fileRequest, value.lineage);
    expect(request).toMatchObject({ kind: "FILE_CHANGE", grantRoot: value.root,
      scope: "EXACT_REQUEST", sandboxExpansion: false, sessionCaching: false });
    const escaped = fixture({ toolName: "apply_patch", operationInput: { patch: "*** Begin Patch" } });
    expect(() => escaped.approvals.observeServerRequest({ ...fileRequest, id: "file-request-2",
      params: { ...fileRequest.params, threadId: escaped.commandRequest.params.threadId,
        turnId: escaped.commandRequest.params.turnId, itemId: escaped.commandRequest.params.itemId,
        grantRoot: join(escaped.root, "..", "escape") } }, escaped.lineage)).toThrow("escapes");
    value.database.close();
    escaped.database.close();
  });

  test("App Server file approval binds and completes the one prepared file operation", () => {
    const value = fixture({ toolName: "apply_patch", operationInput: { input: "*** Begin Patch\n*** End Patch" } });
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id, "execution-file");
    value.postTool.bindAppServerToolItem(value.context.mission.id, value.commandRequest.params.itemId);
    const fileRequest = { id: "file-request-app-server", method: "item/fileChange/requestApproval" as const,
      params: { threadId: value.commandRequest.params.threadId, turnId: value.commandRequest.params.turnId,
        itemId: value.commandRequest.params.itemId, startedAtMs: Date.now(), grantRoot: value.root,
        reason: "Modify the requested isolated file" } };
    const requested = value.approvals.observeServerRequest(fileRequest, value.lineage);
    value.approvals.recordDecision({ approvalId: requested.id, conversationId: requested.conversationId,
      decision: "accept", expectedVersion: requested.version });
    value.approvals.prepareResponseDelivery(requested.id, requested.conversationId);
    value.approvals.markResponseSent(requested.id, requested.conversationId);
    value.approvals.observeResolvedNotification({ requestId: fileRequest.id,
      threadId: fileRequest.params.threadId });
    expect(value.repository.getOperation(value.operation.id)).toMatchObject({ status: "DISPATCHED",
      observedEffect: { codexItemId: fileRequest.params.itemId } });
    expect(value.postTool.settleAppServerToolItem(value.context.mission.id, fileRequest.params.itemId,
      "completed", { status: "completed" }, { changedFiles: ["result.txt"] })).toMatchObject({
      status: "COMPLETED",
      observedEffect: { codexItemId: fileRequest.params.itemId, changedFiles: ["result.txt"] },
    });
    expect(value.approvals.listPublic(value.lineage.conversationId)).toEqual([expect.objectContaining({
      kind: "FILE_CHANGE", status: "RESOLVED", responseState: "SENT",
    })]);
    value.database.close();
  });

  test("permissions approval grants only the exact requested workspace subset for the current turn", () => {
    const value = fixture({ toolName: "request_permissions", operationInput: {
      permissions: { fileSystem: { write: ["result.txt"] } },
    } });
    expect(value.database.getMeta("approval_schema_version")).toBe("6");
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id,
      "execution-permissions-approved");
    const requestedPath = join(value.root, "requested-output");
    const permissionsRequest = { id: "permissions-request-1",
      method: "item/permissions/requestApproval" as const,
      params: { threadId: value.commandRequest.params.threadId, turnId: value.commandRequest.params.turnId,
        itemId: value.commandRequest.params.itemId, startedAtMs: Date.now(), cwd: value.root,
        environmentId: "local", reason: "Write only the isolated requested output",
        permissions: { network: null, fileSystem: { read: null, write: [requestedPath] } } } };
    const requested = value.approvals.observeServerRequest(permissionsRequest, value.lineage);
    expect(requested).toMatchObject({ kind: "PERMISSIONS", risk: "PERMISSION_GRANT",
      scope: "EXACT_REQUEST", sessionCaching: false, sandboxExpansion: false,
      permissionSummary: "network:unchanged; read:0; write:1; entries:0; scope:turn",
      requestedPermissions: { network: null, fileSystem: { read: null, write: [requestedPath] } } });
    const decided = value.approvals.recordDecision({ approvalId: requested.id,
      conversationId: requested.conversationId, decision: "accept", expectedVersion: requested.version });
    expect(value.approvals.responseEnvelope(decided.id)).toEqual({ id: permissionsRequest.id, result: {
      permissions: { network: null, fileSystem: { read: null, write: [requestedPath] } }, scope: "turn",
    } });
    value.approvals.prepareResponseDelivery(decided.id);
    value.approvals.markResponseSent(decided.id);
    value.approvals.observeResolvedNotification({ requestId: permissionsRequest.id,
      threadId: permissionsRequest.params.threadId });
    expect(value.repository.getOperation(value.operation.id)).toMatchObject({ status: "COMPLETED",
      observedEffect: { permissionsGrantedForTurn: true, permissionScope: "turn" } });
    value.database.close();
  });

  test("permissions decline, cancel, and timeout return an empty turn grant and never authorize execution", () => {
    for (const decision of ["decline", "cancel"] as const) {
      const value = fixture({ toolName: "request_permissions", operationInput: { permission: decision } });
      value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id,
        `execution-permissions-${decision}`);
      const request = value.approvals.observeServerRequest({ id: `permissions-${decision}`,
        method: "item/permissions/requestApproval", params: {
          threadId: value.commandRequest.params.threadId, turnId: value.commandRequest.params.turnId,
          itemId: value.commandRequest.params.itemId, startedAtMs: Date.now(), cwd: value.root,
          permissions: { network: { enabled: true }, fileSystem: null },
        } }, value.lineage);
      const decided = value.approvals.recordDecision({ approvalId: request.id, conversationId: request.conversationId,
        decision, expectedVersion: request.version });
      expect(value.approvals.responseEnvelope(decided.id)).toEqual({ id: `permissions-${decision}`,
        result: { permissions: {}, scope: "turn" } });
      value.approvals.markResponseSent(decided.id);
      expect(value.repository.getOperation(value.operation.id)?.status).toBe("CANCELLED");
      value.database.close();
    }

    const start = new Date();
    const timed = fixture({ now: start, timeoutMs: 1_000, toolName: "request_permissions",
      operationInput: { permission: "timeout" } });
    const expiring = timed.approvals.observeServerRequest({ id: "permissions-timeout",
      method: "item/permissions/requestApproval", params: {
        threadId: timed.commandRequest.params.threadId, turnId: timed.commandRequest.params.turnId,
        itemId: timed.commandRequest.params.itemId, startedAtMs: start.getTime(), cwd: timed.root,
        permissions: { network: null, fileSystem: { write: [timed.root] } },
      } }, timed.lineage);
    timed.setNow(new Date(start.getTime() + 1_001));
    expect(timed.approvals.expireDue()).toEqual([expect.objectContaining({ id: expiring.id,
      kind: "PERMISSIONS", decision: "TIMED_OUT", responseState: "PENDING" })]);
    expect(timed.approvals.responseEnvelope(expiring.id)).toEqual({ id: "permissions-timeout",
      result: { permissions: {}, scope: "turn" } });
    expect(timed.repository.getOperation(timed.operation.id)?.status).toBe("PREPARED");
    timed.database.close();
  });

  test("permissions approval rejects workspace escape, schema widening, and unsupported path forms", () => {
    const value = fixture({ toolName: "request_permissions", operationInput: { permission: "bounded" } });
    const base = { id: "permissions-invalid", method: "item/permissions/requestApproval" as const,
      params: { threadId: value.commandRequest.params.threadId, turnId: value.commandRequest.params.turnId,
        itemId: value.commandRequest.params.itemId, startedAtMs: Date.now(), cwd: value.root } };
    expect(() => value.approvals.observeServerRequest({ ...base, params: { ...base.params,
      permissions: { fileSystem: { write: [join(value.root, "..", "escape")] } } } }, value.lineage))
      .toThrow("escapes");
    expect(() => value.approvals.observeServerRequest({ ...base, id: "permissions-extra", params: { ...base.params,
      permissions: { network: { enabled: true, unrestricted: true } } } }, value.lineage))
      .toThrow("unsupported fields");
    expect(() => value.approvals.observeServerRequest({ ...base, id: "permissions-special", params: { ...base.params,
      permissions: { fileSystem: { entries: [{ access: "write", path: {
        type: "special", value: { kind: "root" },
      } }] } } } }, value.lineage)).toThrow("Only exact workspace paths");
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
    value.database.close();
  });

  test("persists one exact MCP form elicitation and returns validated content to the live request", () => {
    const value = fixture({ toolName: "mcp__fixture_server__collect",
      operationInput: { server: "fixture_server", tool: "collect" } });
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id, "execution-mcp-form");
    value.postTool.bindAppServerToolItem(value.context.mission.id, value.commandRequest.params.itemId, undefined,
      { mcpServerName: "fixture_server", mcpToolName: "collect" });
    const native = approveNativeMcpPermission(value, { id: 0 });
    expect(native).toMatchObject({ kind: "MCP_TOOL_CALL", phase: "MCP_TOOL_PERMISSION",
      operationSequence: 1, predecessorApprovalId: null, risk: "MCP_TOOL_EXECUTION",
      scope: "EXACT_REQUEST", sessionCaching: false, sandboxExpansion: false });
    expect(value.repository.getOperation(value.operation.id)?.status).toBe("DISPATCHED");
    const mcpRequest = { id: 0, method: "mcpServer/elicitation/request" as const, params: {
      threadId: value.commandRequest.params.threadId, turnId: null, serverName: "fixture_server",
      mode: "form", message: "Provide one bounded note.", requestedSchema: {
        type: "object", properties: {
          note: { type: "string", minLength: 1, maxLength: 20 },
          confirmed: { type: "boolean", default: false },
        }, required: ["note", "confirmed"],
      },
      _meta: null,
    } };
    const requested = value.approvals.observeServerRequest(mcpRequest, value.lineage);
    expect(requested.id).not.toBe(native.id);
    expect(requested).toMatchObject({ kind: "MCP_ELICITATION", risk: "MCP_ELICITATION",
      phase: "MCP_SERVER_FORM", operationSequence: 2, predecessorApprovalId: native.id,
      serverName: "fixture_server", elicitationMode: "form", elicitationMessage: "Provide one bounded note.",
      scope: "EXACT_REQUEST", sessionCaching: false, sandboxExpansion: false, status: "REQUESTED" });
    expect(() => value.repository.bindOperationExecution(value.operation.id,
      value.context.mission.fencingToken, { codexItemId: value.commandRequest.params.itemId,
        mcpServerName: "other_server", mcpToolName: "collect" })).toThrow("another MCP server");
    expect(() => value.approvals.recordDecision({ approvalId: requested.id,
      conversationId: requested.conversationId, decision: "accept", expectedVersion: requested.version,
      content: { note: "", confirmed: true } })).toThrow("length is invalid");
    const decided = value.approvals.recordDecision({ approvalId: requested.id,
      conversationId: requested.conversationId, decision: "accept", expectedVersion: requested.version,
      content: { note: "release-ready", confirmed: true } });
    expect(value.approvals.responseEnvelope(decided.id)).toEqual({ id: 0, result: {
      action: "accept", content: { confirmed: true, note: "release-ready" },
    } });
    value.approvals.prepareResponseDelivery(decided.id);
    value.approvals.markResponseSent(decided.id);
    expect(value.repository.getOperation(value.operation.id)?.status).toBe("DISPATCHED");
    expect(value.approvals.observeResolvedNotification({ requestId: 0,
      threadId: value.commandRequest.params.threadId })).toMatchObject({ status: "RESOLVED", decision: "APPROVED" });
    expect(value.repository.getOperation(value.operation.id)?.status).toBe("DISPATCHED");
    expect(value.postTool.settleAppServerToolItem(value.context.mission.id, value.commandRequest.params.itemId,
      "completed", { status: "completed", result: "accepted" },
      { mcpServerName: "fixture_server", mcpToolName: "collect" })).toMatchObject({ status: "COMPLETED" });
    expect(value.database.sqlite.query(`SELECT operation_sequence,phase,COUNT(*) AS count
      FROM approval_requests WHERE operation_id=? GROUP BY operation_sequence,phase ORDER BY operation_sequence`)
      .all(value.operation.id)).toEqual([
        { operation_sequence: 1, phase: "MCP_TOOL_PERMISSION", count: 1 },
        { operation_sequence: 2, phase: "MCP_SERVER_FORM", count: 1 },
      ]);
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events WHERE conversation_id=?")
      .get(value.lineage.conversationId)).toEqual({ count: 8 });
    expect(value.database.deleteConversation(value.lineage.conversationId)).toBe(true);
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
    value.database.close();
  });

  test("rejects unrecognized or widened native MCP approval metadata before persistence", () => {
    const value = fixture({ toolName: "mcp__fixture_server__collect",
      operationInput: { server: "fixture_server", tool: "collect" } });
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id,
      "execution-mcp-meta-reject");
    value.postTool.bindAppServerToolItem(value.context.mission.id, value.commandRequest.params.itemId, undefined,
      { mcpServerName: "fixture_server", mcpToolName: "collect" });
    const base = { id: "native-meta", method: "mcpServer/elicitation/request" as const, params: {
      threadId: value.commandRequest.params.threadId, turnId: value.commandRequest.params.turnId,
      serverName: "fixture_server", mode: "form", message: "Allow one MCP tool call?",
      requestedSchema: { type: "object", properties: {} }, _meta: {
        codex_approval_kind: "mcp_tool_call", persist: ["session", "always"],
        tool_description: "Run one exact MCP tool call.", tool_params: {}, tool_params_display: [],
      },
    } };
    expect(() => value.approvals.observeServerRequest({ ...base, id: "unknown-kind", params: { ...base.params,
      _meta: { ...base.params._meta, codex_approval_kind: "session_grant" } } }, value.lineage))
      .toThrow("discriminator is unsupported");
    expect(() => value.approvals.observeServerRequest({ ...base, id: "widened-form", params: { ...base.params,
      requestedSchema: { type: "object", properties: { note: { type: "string" } } } } }, value.lineage))
      .toThrow("fixed empty form schema");
    expect(() => value.approvals.observeServerRequest({ ...base, id: "bad-tool-params", params: { ...base.params,
      _meta: { ...base.params._meta, tool_params: [] } } }, value.lineage)).toThrow("parameters are invalid");
    expect(value.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
    value.database.close();
  });

  test("MCP elicitation declines and expiry cancel exactly once while malformed scope fails closed", () => {
    const declined = fixture({ toolName: "mcp__fixture_server__collect",
      operationInput: { server: "fixture_server", tool: "collect" } });
    declined.postTool.markAppServerExecution(declined.context.mission.id, declined.context.attempt.id,
      "execution-mcp-decline");
    declined.postTool.bindAppServerToolItem(declined.context.mission.id, declined.commandRequest.params.itemId, undefined,
      { mcpServerName: "fixture_server", mcpToolName: "collect" });
    const request = { id: "mcp-request-1", method: "mcpServer/elicitation/request" as const, params: {
      threadId: declined.commandRequest.params.threadId, turnId: declined.commandRequest.params.turnId,
      serverName: "fixture_server", mode: "form", message: "Confirm once.",
      requestedSchema: { type: "object", properties: { confirmed: { type: "boolean" } }, required: ["confirmed"] },
    } };
    expect(() => declined.approvals.observeServerRequest(request, declined.lineage))
      .toThrow("requires one exact preceding native tool permission");
    approveNativeMcpPermission(declined, { id: "mcp-native-decline" });
    expect(() => declined.approvals.observeServerRequest({ ...request, id: "mcp-request-bad-meta",
      params: { ...request.params, _meta: [] } }, declined.lineage)).toThrow("metadata is invalid");
    expect(() => declined.approvals.observeServerRequest({ ...request, id: "mcp-request-2",
      params: { ...request.params, serverName: "other_server" } }, declined.lineage)).toThrow("server disagrees");
    expect(() => declined.approvals.observeServerRequest({ ...request, id: "mcp-request-3",
      params: { ...request.params, requestedSchema: { type: "array" } } }, declined.lineage))
      .toThrow("must describe one object form");
    expect(() => declined.approvals.observeServerRequest({ ...request, id: "mcp-request-url",
      params: { ...request.params, mode: "url", requestedSchema: undefined,
        elicitationId: "url-once", url: "https://example.invalid/authorize?token=secret" } }, declined.lineage))
      .toThrow("outside the implemented form slice");
    const approval = declined.approvals.observeServerRequest(request, declined.lineage);
    declined.approvals.recordDecision({ approvalId: approval.id, conversationId: approval.conversationId,
      decision: "decline", expectedVersion: approval.version });
    expect(declined.approvals.responseEnvelope(approval.id)).toEqual({ id: request.id,
      result: { action: "decline" } });
    declined.approvals.markResponseSent(approval.id);
    expect(declined.repository.getOperation(declined.operation.id)?.status).toBe("CANCELLED");
    declined.database.close();

    const start = new Date();
    const timed = fixture({ now: start, timeoutMs: 1_000, toolName: "mcp__fixture_server__collect",
      operationInput: { server: "fixture_server", tool: "collect" } });
    timed.postTool.markAppServerExecution(timed.context.mission.id, timed.context.attempt.id,
      "execution-mcp-timeout");
    timed.postTool.bindAppServerToolItem(timed.context.mission.id, timed.commandRequest.params.itemId, undefined,
      { mcpServerName: "fixture_server", mcpToolName: "collect" });
    approveNativeMcpPermission(timed, { id: "mcp-native-timeout" });
    const timedApproval = timed.approvals.observeServerRequest({ ...request, id: "mcp-timeout",
      params: { ...request.params, threadId: timed.commandRequest.params.threadId,
        turnId: timed.commandRequest.params.turnId } }, timed.lineage);
    timed.setNow(new Date(start.getTime() + 1_001));
    timed.approvals.expireDue();
    expect(timed.approvals.responseEnvelope(timedApproval.id)).toEqual({ id: "mcp-timeout",
      result: { action: "cancel" } });
    timed.approvals.prepareResponseDelivery(timedApproval.id);
    timed.approvals.markResponseSent(timedApproval.id);
    expect(timed.repository.getOperation(timed.operation.id)?.status).toBe("CANCELLED");
    timed.database.close();
  });

  test("abandons a reverse request exactly once when its App Server session terminates", () => {
    const value = fixture({ toolName: "mcp__fixture_server__collect",
      operationInput: { server: "fixture_server", tool: "collect" } });
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id,
      "execution-mcp-session-terminal");
    value.postTool.bindAppServerToolItem(value.context.mission.id, value.commandRequest.params.itemId, undefined,
      { mcpServerName: "fixture_server", mcpToolName: "collect" });
    approveNativeMcpPermission(value, { id: "mcp-native-session-terminal" });
    const form = value.approvals.observeServerRequest({ id: "mcp-form-session-terminal",
      method: "mcpServer/elicitation/request", params: {
        threadId: value.commandRequest.params.threadId, turnId: null, serverName: "fixture_server",
        mode: "form", message: "Provide one bounded note.", requestedSchema: { type: "object",
          properties: { note: { type: "string", minLength: 1, maxLength: 30 } }, required: ["note"] },
        _meta: null,
      } }, value.lineage);
    const terminal = value.approvals.settleSessionTerminated({ requestId: "mcp-form-session-terminal",
      threadId: value.commandRequest.params.threadId, conversationId: value.lineage.conversationId,
      attemptId: value.context.attempt.id, deliveryStarted: false, reason: "TURN_FAILED" });
    expect(terminal).toMatchObject({ id: form.id, status: "RESOLVED", decision: "CANCELLED",
      responseState: "ABANDONED", responseSentAt: null });
    expect(value.approvals.settleSessionTerminated({ requestId: "mcp-form-session-terminal",
      threadId: value.commandRequest.params.threadId, conversationId: value.lineage.conversationId,
      attemptId: value.context.attempt.id, deliveryStarted: false, reason: "TURN_FAILED" })).toEqual(terminal);
    expect(value.database.sqlite.query(`SELECT event_type FROM approval_events WHERE approval_id=? ORDER BY sequence`)
      .all(form.id)).toEqual([
        { event_type: "REQUESTED" }, { event_type: "DECISION_RECORDED" },
        { event_type: "RESPONSE_ABANDONED" }, { event_type: "RESOLVED" },
      ]);
    expect(value.approvals.expireDue()).toEqual([]);
    expect(() => value.approvals.recordDecision({ approvalId: form.id, conversationId: form.conversationId,
      decision: "accept", expectedVersion: terminal.version })).toThrow("already decided");
    expect(value.approvals.health()).toEqual({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
    value.database.close();

    const reopened = new WorkbenchDatabase(value.databasePath);
    const recovered = new ApprovalLifecycleService(reopened, new MissionRepository(reopened));
    expect(recovered.listPublic(form.conversationId)[1]).toMatchObject({ status: "RESOLVED",
      decision: "CANCELLED", responseState: "ABANDONED" });
    expect(recovered.health()).toEqual({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
    reopened.close();
  });

  test("terminal settlement preserves a recorded decision without claiming delivery", () => {
    const value = fixture();
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id,
      "execution-command-session-terminal");
    const requested = value.approvals.observeServerRequest(value.commandRequest, value.lineage);
    value.approvals.recordDecision({ approvalId: requested.id, conversationId: requested.conversationId,
      decision: "accept", expectedVersion: requested.version });
    value.approvals.prepareResponseDelivery(requested.id, requested.conversationId);
    expect(value.approvals.markResponseUnknown(requested.id)).toMatchObject({ responseState: "UNKNOWN" });
    const terminal = value.approvals.settleSessionTerminated({ requestId: value.commandRequest.id,
      threadId: value.commandRequest.params.threadId, conversationId: value.lineage.conversationId,
      attemptId: value.context.attempt.id, deliveryStarted: true, reason: "APP_SERVER_SESSION_ENDED" });
    expect(terminal).toMatchObject({ status: "RESOLVED", decision: "APPROVED",
      responseState: "ABANDONED", responseSentAt: null });
    expect(value.repository.getOperation(value.operation.id)?.status).toBe("DISPATCHING");
    expect(() => value.repository.transitionOperation(value.operation.id, "DISPATCHING",
      value.context.mission.fencingToken)).toThrow("not authoritatively settled");
    expect(value.approvals.markResponseUnknown(requested.id)).toEqual(terminal);
    value.database.close();
  });

  test("upgrades the v4 terminal-settlement schema without rewriting UNKNOWN evidence", () => {
    const value = fixture();
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id,
      "execution-terminal-schema-upgrade");
    const requested = value.approvals.observeServerRequest(value.commandRequest, value.lineage);
    const decided = value.approvals.recordDecision({ approvalId: requested.id,
      conversationId: requested.conversationId, decision: "accept", expectedVersion: requested.version });
    value.approvals.prepareResponseDelivery(decided.id, decided.conversationId);
    value.approvals.markResponseUnknown(decided.id, decided.conversationId);
    const beforeRequest = value.database.sqlite.query("SELECT * FROM approval_requests WHERE id=?")
      .get(decided.id) as Record<string, unknown>;
    const beforeEvents = value.database.sqlite.query("SELECT * FROM approval_events WHERE approval_id=? ORDER BY sequence")
      .all(decided.id) as Array<Record<string, unknown>>;
    value.database.close();

    const legacy = new SqliteDatabase(value.databasePath, { strict: true });
    const requestSql = (legacy.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'")
      .get() as { sql: string }).sql.replace(",'ABANDONED'", "");
    const eventSql = (legacy.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_events'")
      .get() as { sql: string }).sql.replace(",'RESPONSE_ABANDONED'", "");
    legacy.exec("PRAGMA foreign_keys=OFF");
    legacy.transaction(() => {
      legacy.exec(`
        DROP TRIGGER IF EXISTS trg_approval_events_immutable_update;
        DROP INDEX IF EXISTS idx_approval_requests_conversation;
        DROP INDEX IF EXISTS idx_approval_requests_mission_status;
        DROP INDEX IF EXISTS idx_approval_requests_operation_sequence;
        DROP INDEX IF EXISTS idx_approval_events_conversation;
        ALTER TABLE approval_events RENAME TO approval_events_v5_source;
        ALTER TABLE approval_requests RENAME TO approval_requests_v5_source;
      `);
      legacy.exec(requestSql);
      legacy.exec("INSERT INTO approval_requests SELECT * FROM approval_requests_v5_source");
      legacy.exec(eventSql);
      legacy.exec("INSERT INTO approval_events SELECT * FROM approval_events_v5_source");
      legacy.exec(`
        DROP TABLE approval_events_v5_source;
        DROP TABLE approval_requests_v5_source;
        CREATE TRIGGER trg_approval_events_immutable_update BEFORE UPDATE ON approval_events
        BEGIN SELECT RAISE(ABORT, 'approval event is immutable'); END;
        CREATE INDEX idx_approval_requests_conversation ON approval_requests(conversation_id, requested_at);
        CREATE INDEX idx_approval_requests_mission_status ON approval_requests(mission_id, status, requested_at);
        CREATE INDEX idx_approval_requests_operation_sequence ON approval_requests(operation_id, operation_sequence);
        CREATE INDEX idx_approval_events_conversation ON approval_events(conversation_id, created_at);
      `);
    })();
    legacy.exec("PRAGMA foreign_keys=ON");
    legacy.close();

    const upgraded = new WorkbenchDatabase(value.databasePath);
    expect(upgraded.getMeta("approval_schema_version")).toBe("6");
    expect(upgraded.sqlite.query("SELECT * FROM approval_requests WHERE id=?").get(decided.id)).toEqual(beforeRequest);
    expect(upgraded.sqlite.query("SELECT * FROM approval_events WHERE approval_id=? ORDER BY sequence")
      .all(decided.id)).toEqual(beforeEvents);
    expect((upgraded.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'")
      .get() as { sql: string }).sql).toContain("'ABANDONED'");
    expect((upgraded.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_events'")
      .get() as { sql: string }).sql).toContain("'RESPONSE_ABANDONED'");
    expect(upgraded.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(upgraded.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    upgraded.close();
  });

  test("native MCP permission decline is final and cannot open a server form", () => {
    const value = fixture({ toolName: "mcp__fixture_server__collect",
      operationInput: { server: "fixture_server", tool: "collect" } });
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id,
      "execution-mcp-native-decline");
    value.postTool.bindAppServerToolItem(value.context.mission.id, value.commandRequest.params.itemId, undefined,
      { mcpServerName: "fixture_server", mcpToolName: "collect" });
    const nativeRequest = { id: "native-decline", method: "mcpServer/elicitation/request" as const, params: {
      threadId: value.commandRequest.params.threadId, turnId: value.commandRequest.params.turnId,
      serverName: "fixture_server", mode: "form", message: "Allow one MCP tool call?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"],
        tool_description: "Run one exact MCP tool call.", tool_params: {}, tool_params_display: [] },
    } };
    const native = value.approvals.observeServerRequest(nativeRequest, value.lineage);
    value.approvals.recordDecision({ approvalId: native.id, conversationId: native.conversationId,
      decision: "decline", expectedVersion: native.version });
    value.approvals.prepareResponseDelivery(native.id);
    value.approvals.markResponseSent(native.id);
    expect(value.repository.getOperation(value.operation.id)?.status).toBe("CANCELLED");
    expect(() => value.approvals.observeServerRequest({ id: "form-after-decline",
      method: "mcpServer/elicitation/request", params: {
        threadId: value.commandRequest.params.threadId, turnId: null, serverName: "fixture_server",
        mode: "form", message: "Provide one note.", requestedSchema: { type: "object",
          properties: { note: { type: "string" } }, required: ["note"] },
      } }, value.lineage)).toThrow("predecessor is not authoritatively approved");
    expect(value.approvals.listPublic(value.lineage.conversationId)).toHaveLength(1);
    value.database.close();
  });

  test("upgrades the pre-MCP Approval schema without changing existing rows or immutable events", () => {
    const value = fixture();
    value.postTool.markAppServerExecution(value.context.mission.id, value.context.attempt.id,
      "execution-approval-schema-upgrade");
    const requested = value.approvals.observeServerRequest(value.commandRequest, value.lineage);
    expect(requested.kind).toBe("COMMAND");
    value.database.close();

    const legacy = new SqliteDatabase(value.databasePath, { strict: true });
    const eventTable = legacy.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_events'")
      .get() as { sql: string };
    legacy.exec("PRAGMA foreign_keys=OFF");
    legacy.transaction(() => {
      legacy.exec(`
        DROP TRIGGER IF EXISTS trg_approval_events_immutable_update;
        DROP INDEX IF EXISTS idx_approval_requests_conversation;
        DROP INDEX IF EXISTS idx_approval_requests_mission_status;
        DROP INDEX IF EXISTS idx_approval_events_conversation;
        ALTER TABLE approval_events RENAME TO approval_events_current_source;
        ALTER TABLE approval_requests RENAME TO approval_requests_current_source;
        CREATE TABLE approval_requests (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
          step_id TEXT NOT NULL REFERENCES mission_steps(id) ON DELETE CASCADE,
          attempt_id TEXT NOT NULL REFERENCES mission_attempts(id) ON DELETE CASCADE,
          operation_id TEXT NOT NULL UNIQUE REFERENCES mission_operations(id) ON DELETE CASCADE,
          request_identity_key TEXT NOT NULL UNIQUE,
          server_request_id_json TEXT NOT NULL,
          method TEXT NOT NULL CHECK (method IN ('item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','mcpServer/elicitation/request')),
          kind TEXT NOT NULL CHECK (kind IN ('COMMAND','FILE_CHANGE','PERMISSIONS','MCP_ELICITATION')),
          status TEXT NOT NULL CHECK (status IN ('REQUESTED','DECIDED','RESOLVED')),
          decision TEXT NOT NULL CHECK (decision IN ('PENDING','APPROVED','DECLINED','CANCELLED','TIMED_OUT')),
          response_state TEXT NOT NULL CHECK (response_state IN ('NONE','PENDING','SENT','UNKNOWN')),
          app_server_thread_id TEXT NOT NULL,
          app_server_turn_id TEXT NOT NULL,
          app_server_item_id TEXT NOT NULL,
          request_json TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          operation_input_hash TEXT NOT NULL,
          scope_json TEXT NOT NULL,
          policy_json TEXT NOT NULL,
          response_json TEXT,
          response_hash TEXT,
          decision_reason TEXT,
          requested_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          decided_at TEXT,
          response_sent_at TEXT,
          resolved_at TEXT,
          updated_at TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          CHECK ((decision = 'PENDING' AND decided_at IS NULL AND response_json IS NULL AND response_hash IS NULL
            AND response_state = 'NONE') OR (decision <> 'PENDING' AND decided_at IS NOT NULL
            AND response_json IS NOT NULL AND response_hash IS NOT NULL AND response_state <> 'NONE')),
          CHECK ((status = 'REQUESTED' AND decision = 'PENDING') OR status IN ('DECIDED','RESOLVED')),
          CHECK ((response_state = 'SENT' AND response_sent_at IS NOT NULL)
            OR (response_state <> 'SENT' AND response_sent_at IS NULL)),
          CHECK ((status = 'RESOLVED' AND resolved_at IS NOT NULL)
            OR (status <> 'RESOLVED' AND resolved_at IS NULL))
        );
      `);
      legacy.exec(`INSERT INTO approval_requests(
        id,conversation_id,mission_id,step_id,attempt_id,operation_id,request_identity_key,
        server_request_id_json,method,kind,status,decision,response_state,app_server_thread_id,
        app_server_turn_id,app_server_item_id,request_json,request_hash,operation_input_hash,scope_json,
        policy_json,response_json,response_hash,decision_reason,requested_at,expires_at,decided_at,
        response_sent_at,resolved_at,updated_at,version
      ) SELECT id,conversation_id,mission_id,step_id,attempt_id,operation_id,request_identity_key,
        server_request_id_json,method,kind,status,decision,response_state,app_server_thread_id,
        app_server_turn_id,app_server_item_id,request_json,request_hash,operation_input_hash,scope_json,
        policy_json,response_json,response_hash,decision_reason,requested_at,expires_at,decided_at,
        response_sent_at,resolved_at,updated_at,version FROM approval_requests_current_source`);
      legacy.exec(eventTable.sql);
      legacy.exec("INSERT INTO approval_events SELECT * FROM approval_events_current_source");
      legacy.exec(`
        DROP TABLE approval_events_current_source;
        DROP TABLE approval_requests_current_source;
        CREATE TRIGGER trg_approval_events_immutable_update BEFORE UPDATE ON approval_events
        BEGIN SELECT RAISE(ABORT, 'approval event is immutable'); END;
        CREATE INDEX idx_approval_requests_conversation ON approval_requests(conversation_id, requested_at);
        CREATE INDEX idx_approval_requests_mission_status ON approval_requests(mission_id, status, requested_at);
        CREATE INDEX idx_approval_events_conversation ON approval_events(conversation_id, created_at);
      `);
    })();
    legacy.exec("PRAGMA foreign_keys=ON");
    legacy.close();

    const upgraded = new WorkbenchDatabase(value.databasePath);
    expect(upgraded.getMeta("approval_schema_version")).toBe("6");
    expect((upgraded.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'")
      .get() as { sql: string }).sql).toContain("'ABANDONED'");
    expect(upgraded.sqlite.query(`SELECT id,kind,phase,operation_sequence,predecessor_approval_id,status
      FROM approval_requests`).all()).toEqual([{
      id: requested.id, kind: "COMMAND", phase: "TOOL_EXECUTION", operation_sequence: 1,
      predecessor_approval_id: null, status: "REQUESTED",
    }]);
    expect(upgraded.sqlite.query("SELECT approval_id,event_type,sequence FROM approval_events").all()).toEqual([{
      approval_id: requested.id, event_type: "REQUESTED", sequence: 1,
    }]);
    expect(() => upgraded.sqlite.query("UPDATE approval_events SET event_type='RESOLVED' WHERE approval_id=?")
      .run(requested.id)).toThrow("approval event is immutable");
    expect(upgraded.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    upgraded.close();
  });

  test("browser state accepts only strictly newer approval snapshots", () => {
    const current = { id: "approval-a", version: 4 };
    expect(approvalSnapshotIsNewer({ id: "approval-a", version: 5 }, current)).toBe(true);
    expect(approvalSnapshotIsNewer({ id: "approval-a", version: 4 }, current)).toBe(false);
    expect(approvalSnapshotIsNewer({ id: "approval-a", version: 3 }, current)).toBe(false);
    expect(approvalSnapshotIsNewer({ id: "approval-b", version: 1 }, current)).toBe(true);
    expect(approvalSnapshotIsNewer({ id: "approval-a", version: 1.5 }, current)).toBe(false);
  });

  test("reverse-RPC bridge consumes the pinned request shape and emits one exact response", async () => {
    const value = fixture();
    const sent: unknown[] = [];
    const bridge = new AppServerApprovalBridge(value.approvals, { send(message) { sent.push(message); } },
      () => value.lineage);
    const requested = bridge.observe(value.commandRequest)!;
    value.approvals.recordDecision({ approvalId: requested.id, conversationId: requested.conversationId,
      decision: "accept", expectedVersion: requested.version });
    expect(await bridge.sendPending(requested.id, requested.conversationId)).toMatchObject({ responseState: "SENT" });
    expect(sent).toEqual([{ id: 41, result: { decision: "accept" } }]);
    expect(() => value.approvals.responseEnvelope(requested.id)).toThrow("not pending");
    expect(bridge.observe({ method: "serverRequest/resolved", params: {
      requestId: 41, threadId: value.commandRequest.params.threadId,
    } })).toMatchObject({ status: "RESOLVED" });
    expect(() => bridge.observe({ id: 42, method: "item/tool/requestUserInput", params: {} }))
      .toThrow("outside the implemented Approval slice");
    value.database.close();
  });
});

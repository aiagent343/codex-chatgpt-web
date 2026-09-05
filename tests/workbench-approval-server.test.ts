import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { launchWorkbench, type WorkbenchServerHandle } from "../src/workbench/server";
import type { ApprovalResponseEnvelope } from "../src/workbench/mission/approval";
import type { CodexRunner } from "../src/workbench/types";

const handles: WorkbenchServerHandle[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Workbench Approval HTTP and durable UI projection", () => {
  test("renders, streams, decides, and delivers one exact App Server Approval", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-approval-http-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const delivered: ApprovalResponseEnvelope[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
      return { exitCode: 0, threadId: null, stderr: "", cancelled: false };
    } };
    const handle = launchWorkbench({ port: 0, dataDir: root, database, runner,
      assetDir: join(import.meta.dir, "..", "src", "workbench", "web"),
      approvalResponseDispatcher: async envelope => { delivered.push(envelope); } });
    handles.push(handle);

    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "approval-http", leaseMs: 60_000 });
    const threadId = "019ff000-0000-7000-8000-000000000501";
    const turnId = "019ff000-0000-7000-8000-000000000502";
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "approve", goal: "write", threadId });
    repository.bindAttemptRuntime(context.attempt.id, context.mission.fencingToken, { codexThreadId: threadId, codexTurnId: turnId });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "write", toolName: "apply_patch",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { patch: "*** Begin Patch" } }, context.mission.fencingToken);
    repository.bindOperationExecution(operation.id, context.mission.fencingToken, { codexItemId: "file-item" });
    const approval = handle.approvals.observeServerRequest({ id: "server-request-501",
      method: "item/fileChange/requestApproval", params: { itemId: "file-item", threadId, turnId,
        startedAtMs: Date.now(), grantRoot: root, reason: "Apply one requested patch" } }, {
      conversationId: conversation.id, missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationId: operation.id,
    });

    const rootResponse = await fetch(handle.url);
    const html = await rootResponse.text();
    expect(html).toContain("授权请求");
    expect(html).toContain("approval-panel");
    const cookie = rootResponse.headers.get("set-cookie")!.split(";", 1)[0]!;
    const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
    const headers = new Headers({ cookie, origin: handle.url, "x-workbench-csrf": csrf,
      "content-type": "application/json" });
    const read = await (await fetch(`${handle.url}/api/conversations/${conversation.id}`, { headers: new Headers({ cookie }) })).json();
    expect(read.approvals).toEqual([expect.objectContaining({ id: approval.id, status: "REQUESTED",
      grantRoot: root, scope: "EXACT_REQUEST" })]);
    expect(handle.health()).toMatchObject({ pendingApprovals: 1, unresolvedApprovals: 1,
      unknownApprovalResponses: 0 });
    const streamResponse = await fetch(`${handle.url}/api/conversations/${conversation.id}/events`, {
      headers: new Headers({ cookie }),
    });
    const streamReader = streamResponse.body!.getReader();
    const streamChunk = await streamReader.read();
    const streamText = new TextDecoder().decode(streamChunk.value);
    expect(streamText).toContain("event: approval");
    expect(streamText).toContain(approval.id);
    await streamReader.cancel();

    const response = await fetch(`${handle.url}/api/conversations/${conversation.id}/approvals/${approval.id}/decisions`, {
      method: "POST", headers, body: JSON.stringify({ decision: "accept", expectedVersion: approval.version }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ authoritative: true, delivery: "SENT",
      approval: { id: approval.id, decision: "APPROVED", responseState: "SENT" } });
    expect(delivered).toEqual([{ id: "server-request-501", result: { decision: "accept" } }]);
    handle.approvals.observeResolvedNotification({ requestId: "server-request-501", threadId });
    expect(handle.approvals.listPublic(conversation.id)).toEqual([expect.objectContaining({ status: "RESOLVED" })]);
    expect(handle.health()).toMatchObject({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
    expect(await (await fetch(`${handle.url}/assets/approval-state.js`, { headers: new Headers({ cookie }) })).text())
      .toContain("approvalSnapshotIsNewer");
  });

  test("unknown response delivery is persisted and never presented as success", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-approval-http-fail-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
      return { exitCode: 0, threadId: null, stderr: "", cancelled: false };
    } };
    const handle = launchWorkbench({ port: 0, dataDir: root, database, runner,
      assetDir: join(import.meta.dir, "..", "src", "workbench", "web"),
      approvalResponseDispatcher: () => { throw new Error("transport lost after write boundary"); } });
    handles.push(handle);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "approval-http-fail", leaseMs: 60_000 });
    const threadId = "019ff000-0000-7000-8000-000000000511";
    const turnId = "019ff000-0000-7000-8000-000000000512";
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "approve", goal: "command", threadId });
    repository.bindAttemptRuntime(context.attempt.id, context.mission.fencingToken, { codexThreadId: threadId, codexTurnId: turnId });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "command", toolName: "shell_command",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { command: "Set-Content safe.txt ok", cwd: root } }, context.mission.fencingToken);
    repository.bindOperationExecution(operation.id, context.mission.fencingToken, { codexItemId: "command-item" });
    const approval = handle.approvals.observeServerRequest({ id: 511,
      method: "item/commandExecution/requestApproval", params: { itemId: "command-item", threadId, turnId,
        startedAtMs: Date.now(), command: "Set-Content safe.txt ok", cwd: root } }, {
      conversationId: conversation.id, missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationId: operation.id,
    });
    const rootResponse = await fetch(handle.url);
    const html = await rootResponse.text();
    const sessionCookie = rootResponse.headers.get("set-cookie")!.split(";", 1)[0]!;
    const sessionCsrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
    const response = await fetch(`${handle.url}/api/conversations/${conversation.id}/approvals/${approval.id}/decisions`, {
      method: "POST", headers: new Headers({ cookie: sessionCookie, origin: handle.url,
        "x-workbench-csrf": sessionCsrf, "content-type": "application/json" }),
      body: JSON.stringify({ decision: "accept", expectedVersion: approval.version }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "approval_delivery_unknown" } });
    expect(handle.approvals.listPublic(conversation.id)).toEqual([expect.objectContaining({
      decision: "APPROVED", responseState: "UNKNOWN",
    })]);
    expect(handle.health()).toMatchObject({ pendingApprovals: 0, unresolvedApprovals: 1,
      unknownApprovalResponses: 1 });
    expect(() => repository.transitionOperation(operation.id, "DISPATCHING", context.mission.fencingToken))
      .toThrow("not authoritatively settled");
  });

  test("projects one exact turn-only permissions request through bootstrap, SSE, and HTTP decision", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-permissions-http-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const delivered: ApprovalResponseEnvelope[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
      return { exitCode: 0, threadId: null, stderr: "", cancelled: false };
    } };
    const handle = launchWorkbench({ port: 0, dataDir: root, database, runner,
      assetDir: join(import.meta.dir, "..", "src", "workbench", "web"),
      approvalResponseDispatcher: async envelope => { delivered.push(envelope); } });
    handles.push(handle);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "permissions-http", leaseMs: 60_000 });
    const threadId = "019ff000-0000-7000-8000-000000000521";
    const turnId = "019ff000-0000-7000-8000-000000000522";
    const itemId = "permissions-item-http";
    const context = postTool.createTurnMission({ conversationId: conversation.id,
      title: "permissions", goal: "grant current turn only", threadId });
    repository.bindAttemptRuntime(context.attempt.id, context.mission.fencingToken,
      { codexThreadId: threadId, codexTurnId: turnId,
        requestId: "app-server-approval:permissions-http" });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "permissions", toolName: "request_permissions",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { permissions: { fileSystem: { write: [root] } } },
      expectedEffect: { relayCallId: itemId } }, context.mission.fencingToken);
    repository.bindOperationExecution(operation.id, context.mission.fencingToken, { codexItemId: itemId });
    const approval = handle.approvals.observeServerRequest({ id: "server-request-521",
      method: "item/permissions/requestApproval", params: { itemId, threadId, turnId,
        startedAtMs: Date.now(), cwd: root, reason: "Allow the exact workspace for this turn?",
        permissions: { network: null, fileSystem: { read: null, write: [root] } } } }, {
      conversationId: conversation.id, missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationId: operation.id,
    });
    const rootResponse = await fetch(handle.url);
    const html = await rootResponse.text();
    const cookie = rootResponse.headers.get("set-cookie")!.split(";", 1)[0]!;
    const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
    const read = await (await fetch(`${handle.url}/api/conversations/${conversation.id}`,
      { headers: new Headers({ cookie }) })).json();
    expect(read.approvals).toEqual([expect.objectContaining({ id: approval.id, kind: "PERMISSIONS",
      permissionSummary: "network:unchanged; read:0; write:1; entries:0; scope:turn",
      requestedPermissions: { network: null, fileSystem: { read: null, write: [root] } },
      sessionCaching: false })]);
    const streamResponse = await fetch(`${handle.url}/api/conversations/${conversation.id}/events`,
      { headers: new Headers({ cookie }) });
    const streamReader = streamResponse.body!.getReader();
    const streamText = new TextDecoder().decode((await streamReader.read()).value);
    expect(streamText).toContain("PERMISSIONS");
    expect(streamText).toContain("scope:turn");
    await streamReader.cancel();
    const response = await fetch(
      `${handle.url}/api/conversations/${conversation.id}/approvals/${approval.id}/decisions`, {
        method: "POST", headers: new Headers({ cookie, origin: handle.url, "x-workbench-csrf": csrf,
          "content-type": "application/json" }),
        body: JSON.stringify({ decision: "accept", expectedVersion: approval.version }),
      });
    expect(response.status).toBe(200);
    expect(delivered).toEqual([{ id: "server-request-521", result: {
      permissions: { network: null, fileSystem: { read: null, write: [root] } }, scope: "turn",
    } }]);
    handle.approvals.observeResolvedNotification({ requestId: "server-request-521", threadId });
    expect(repository.getOperation(operation.id)).toMatchObject({ status: "COMPLETED",
      observedEffect: { permissionsGrantedForTurn: true, permissionScope: "turn" } });
    expect(handle.health()).toMatchObject({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
  });

  test("projects and validates one MCP elicitation through bootstrap, SSE, UI, and HTTP", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-mcp-elicitation-http-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const delivered: ApprovalResponseEnvelope[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
      return { exitCode: 0, threadId: null, stderr: "", cancelled: false };
    } };
    const handle = launchWorkbench({ port: 0, dataDir: root, database, runner,
      assetDir: join(import.meta.dir, "..", "src", "workbench", "web"),
      approvalResponseDispatcher: async envelope => { delivered.push(envelope); } });
    handles.push(handle);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "mcp-http", leaseMs: 60_000 });
    const threadId = "019ff000-0000-7000-8000-000000000531";
    const turnId = "019ff000-0000-7000-8000-000000000532";
    const itemId = "mcp-item-http";
    const context = postTool.createTurnMission({ conversationId: conversation.id,
      title: "MCP form", goal: "collect one exact value", threadId });
    repository.bindAttemptRuntime(context.attempt.id, context.mission.fencingToken,
      { codexThreadId: threadId, codexTurnId: turnId, requestId: "app-server-approval:mcp-http" });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "mcp", toolName: "mcp__fixture_server__collect",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { server: "fixture_server", tool: "collect" } },
    context.mission.fencingToken);
    repository.bindOperationExecution(operation.id, context.mission.fencingToken, { codexItemId: itemId,
      mcpServerName: "fixture_server", mcpToolName: "collect" });
    const native = handle.approvals.observeServerRequest({ id: "native-mcp-http",
      method: "mcpServer/elicitation/request", params: { threadId, turnId, serverName: "fixture_server",
        mode: "form", message: "Allow fixture_server to run collect?",
        requestedSchema: { type: "object", properties: {} }, _meta: {
          codex_approval_kind: "mcp_tool_call", persist: ["session", "always"],
          tool_description: "Collect one exact bounded note.", tool_params: {}, tool_params_display: [],
        } } }, {
      conversationId: conversation.id, missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationId: operation.id,
    });
    const rootResponse = await fetch(handle.url);
    const html = await rootResponse.text();
    const cookie = rootResponse.headers.get("set-cookie")!.split(";", 1)[0]!;
    const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
    const nativeRead = await (await fetch(`${handle.url}/api/conversations/${conversation.id}`,
      { headers: new Headers({ cookie }) })).json();
    expect(nativeRead.approvals).toEqual([expect.objectContaining({ id: native.id, kind: "MCP_TOOL_CALL",
      phase: "MCP_TOOL_PERMISSION", operationSequence: 1, predecessorApprovalId: null,
      serverName: "fixture_server", sessionCaching: false, sandboxExpansion: false })]);
    const nativeResponse = await fetch(
      `${handle.url}/api/conversations/${conversation.id}/approvals/${native.id}/decisions`, {
        method: "POST", headers: new Headers({ cookie, origin: handle.url, "x-workbench-csrf": csrf,
          "content-type": "application/json" }),
        body: JSON.stringify({ decision: "accept", expectedVersion: native.version }),
      });
    expect(nativeResponse.status).toBe(200);
    expect(delivered).toEqual([{ id: "native-mcp-http", result: { action: "accept", content: {} } }]);
    handle.approvals.observeResolvedNotification({ requestId: "native-mcp-http", threadId });
    expect(repository.getOperation(operation.id)?.status).toBe("DISPATCHED");
    const approval = handle.approvals.observeServerRequest({ id: 0,
      method: "mcpServer/elicitation/request", params: { threadId, turnId: null, serverName: "fixture_server",
        mode: "form", message: "Provide the release note.", requestedSchema: { type: "object",
          properties: { note: { type: "string", minLength: 1, maxLength: 30 } }, required: ["note"] } } }, {
      conversationId: conversation.id, missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationId: operation.id,
    });
    const read = await (await fetch(`${handle.url}/api/conversations/${conversation.id}`,
      { headers: new Headers({ cookie }) })).json();
    expect(read.approvals).toEqual([
      expect.objectContaining({ id: native.id, kind: "MCP_TOOL_CALL", phase: "MCP_TOOL_PERMISSION",
        operationSequence: 1, predecessorApprovalId: null }),
      expect.objectContaining({ id: approval.id, kind: "MCP_ELICITATION", phase: "MCP_SERVER_FORM",
        operationSequence: 2, predecessorApprovalId: native.id, serverName: "fixture_server",
        elicitationMode: "form", elicitationMessage: "Provide the release note.",
        requestedSchema: { type: "object", properties: { note: { type: "string", minLength: 1, maxLength: 30 } },
          required: ["note"] }, sessionCaching: false, sandboxExpansion: false }),
    ]);
    const streamResponse = await fetch(`${handle.url}/api/conversations/${conversation.id}/events`,
      { headers: new Headers({ cookie }) });
    const streamReader = streamResponse.body!.getReader();
    const streamText = new TextDecoder().decode((await streamReader.read()).value);
    expect(streamText).toContain("MCP_ELICITATION");
    expect(streamText).toContain("fixture_server");
    await streamReader.cancel();
    const appAsset = await (await fetch(`${handle.url}/assets/app.js`,
      { headers: new Headers({ cookie }) })).text();
    expect(appAsset).toContain("MCP 工具执行许可");
    expect(appAsset).toContain("MCP 信息表单");
    expect(appAsset).toContain("approval-elicitation-input");
    const invalid = await fetch(
      `${handle.url}/api/conversations/${conversation.id}/approvals/${approval.id}/decisions`, {
        method: "POST", headers: new Headers({ cookie, origin: handle.url, "x-workbench-csrf": csrf,
          "content-type": "application/json" }),
        body: JSON.stringify({ decision: "accept", expectedVersion: approval.version, content: { note: "" } }),
      });
    expect(invalid.status).toBe(400);
    expect(delivered).toHaveLength(1);
    const response = await fetch(
      `${handle.url}/api/conversations/${conversation.id}/approvals/${approval.id}/decisions`, {
        method: "POST", headers: new Headers({ cookie, origin: handle.url, "x-workbench-csrf": csrf,
          "content-type": "application/json" }),
        body: JSON.stringify({ decision: "accept", expectedVersion: approval.version,
          content: { note: "release-ready" } }),
      });
    expect(response.status).toBe(200);
    expect(delivered).toEqual([
      { id: "native-mcp-http", result: { action: "accept", content: {} } },
      { id: 0, result: { action: "accept", content: { note: "release-ready" } } },
    ]);
    handle.approvals.observeResolvedNotification({ requestId: 0, threadId });
    expect(handle.approvals.listPublic(conversation.id)).toEqual([
      expect.objectContaining({ status: "RESOLVED", phase: "MCP_TOOL_PERMISSION" }),
      expect.objectContaining({ status: "RESOLVED", phase: "MCP_SERVER_FORM" }),
    ]);
    expect(repository.getOperation(operation.id)?.status).toBe("DISPATCHED");
    expect(handle.health()).toMatchObject({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
  });
});

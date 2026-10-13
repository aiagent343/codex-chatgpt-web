import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { ApprovalLifecycleService, AppServerApprovalBridge } from "../src/workbench/mission/approval";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexJsonEvent } from "../src/workbench/types";

const roots: string[] = [];
function isolatedHome(root: string): string {
  const home = join(root, "codex-home");
  mkdirSync(home);
  return home;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const fakeAppServer = String.raw`
if (Bun.argv.includes("--version")) {
  console.log("codex-cli 0.146.1");
  process.exit(0);
}
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffered = "";
let malformedMcpForm = false;
let terminalMcpForm = false;
let hangingMcpForm = false;
let terminalReadOnly = false;
let duplicateReadOnly = false;
let mismatchedReadOnly = false;
let explicitFailureAfterExpiry = false;
let activityAfterExpiry = false;
let foreignExpiryTerminal = false;
const readOnlyCommand = "$os=Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop; $totalBytes=[uint64]$os.TotalVisibleMemorySize*1KB; $availableBytes=[uint64]$os.FreePhysicalMemory*1KB; $usedBytes=$totalBytes-$availableBytes; $usagePercent=if($totalBytes -gt 0){[math]::Round(($usedBytes*100.0)/$totalBytes,2)}else{$null}; [pscustomobject]@{kind='memory';totalBytes=$totalBytes;usedBytes=$usedBytes;availableBytes=$availableBytes;usagePercent=$usagePercent}|ConvertTo-Json -Compress";
const send = value => console.log(JSON.stringify(value));
const setupDelayMs = Number(process.env.FAKE_APP_SERVER_SETUP_DELAY_MS ?? 0);
const setupDelay = async () => { if (setupDelayMs > 0) await Bun.sleep(setupDelayMs); };
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buffered += decoder.decode(value, { stream: true });
  for (;;) {
    const newline = buffered.indexOf("\n");
    if (newline < 0) break;
    const line = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
      await setupDelay();
      send({ id: message.id, result: { userAgent: "codex_cli_rs/0.146.1" } });
    } else if (message.method === "thread/start") {
      await setupDelay();
      send({ id: message.id, result: { thread: { id: "app-thread-1" } } });
    } else if (message.method === "turn/start") {
      await setupDelay();
      explicitFailureAfterExpiry = message.params.input?.[0]?.text?.includes("expiry-with-provider-error") === true;
      activityAfterExpiry = message.params.input?.[0]?.text?.includes("expiry-with-later-activity") === true;
      foreignExpiryTerminal = message.params.input?.[0]?.text?.includes("expiry-foreign-terminal") === true;
      if (process.env.FAKE_APP_SERVER_TURN_START_MARKER) {
        await Bun.write(process.env.FAKE_APP_SERVER_TURN_START_MARKER, "turn/start");
      }
      send({ id: message.id, result: { turn: { id: "app-turn-1", status: "inProgress", items: [] } } });
      send({ method: "turn/started", params: { threadId: "app-thread-1",
        turn: { id: "app-turn-1", status: "inProgress", items: [] } } });
      if (message.params.input?.[0]?.text?.includes("mcp-elicitation")
        || message.params.input?.[0]?.text?.includes("mcp-terminal-form")
        || message.params.input?.[0]?.text?.includes("mcp-hanging-form")
        || message.params.input?.[0]?.text?.includes("mcp-malformed-elicitation")) {
        malformedMcpForm = message.params.input?.[0]?.text?.includes("mcp-malformed-elicitation") === true;
        terminalMcpForm = message.params.input?.[0]?.text?.includes("mcp-terminal-form") === true;
        hangingMcpForm = message.params.input?.[0]?.text?.includes("mcp-hanging-form") === true;
        if (message.params.approvalPolicy?.granular?.mcp_elicitations !== true) {
          send({ method: "turn/completed", params: { threadId: "app-thread-1",
            turn: { id: "app-turn-1", status: "failed", items: [], error: "mcp elicitation policy missing" } } });
          continue;
        }
        send({ method: "item/started", params: { threadId: "app-thread-1", turnId: "app-turn-1",
          item: { id: "mcp-item-1", type: "mcpToolCall", server: "fixture_server", tool: "collect",
            arguments: {}, status: "inProgress", result: null, error: null } } });
        send({ id: 73, method: "mcpServer/elicitation/request", params: {
          threadId: "app-thread-1", turnId: "app-turn-1", serverName: "fixture_server", mode: "form",
          message: "Allow the fixture_server MCP server to run tool \"collect\"?",
          requestedSchema: { type: "object", properties: {} },
          _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"],
            tool_description: "Collect one exact bounded note.", tool_params: {}, tool_params_display: [] },
        } });
        continue;
      }
      if (message.params.input?.[0]?.text?.includes("permissions-only")) {
        if (message.params.approvalPolicy?.granular?.request_permissions !== true
          || message.params.approvalPolicy?.granular?.mcp_elicitations !== true) {
          send({ method: "turn/completed", params: { threadId: "app-thread-1",
            turn: { id: "app-turn-1", status: "failed", items: [], error: "granular policy missing" } } });
          continue;
        }
        send({ method: "item/started", params: { threadId: "app-thread-1", turnId: "app-turn-1",
          item: { id: "permissions-item-1", type: "dynamicToolCall", tool: "request_permissions",
            arguments: { permissions: { file_system: { write: [message.params.cwd] } } },
            status: "inProgress", success: null, contentItems: [] } } });
        send({ id: 72, method: "item/permissions/requestApproval", params: {
          threadId: "app-thread-1", turnId: "app-turn-1", itemId: "permissions-item-1",
          environmentId: "local", startedAtMs: Date.now(), cwd: message.params.cwd,
          reason: "Grant one exact isolated workspace path",
          permissions: { network: null, fileSystem: { read: null, write: [message.params.cwd] } },
        } });
        continue;
      }
      if (message.params.input?.[0]?.text?.includes("read-only-command")) {
        terminalReadOnly = message.params.input?.[0]?.text?.includes("read-only-command-terminal") === true;
        duplicateReadOnly = message.params.input?.[0]?.text?.includes("read-only-command-duplicate") === true;
        mismatchedReadOnly = message.params.input?.[0]?.text?.includes("read-only-command-mismatch") === true;
        send({ method: "item/started", params: { threadId: "app-thread-1", turnId: "app-turn-1",
          item: { id: "read-item-1", type: "commandExecution", command: readOnlyCommand,
            status: "inProgress", aggregatedOutput: "", exitCode: null } } });
        const readRequest = { id: 75, method: "item/commandExecution/requestApproval", params: {
          threadId: "app-thread-1", turnId: "app-turn-1", itemId: "read-item-1",
          startedAtMs: Date.now(), command: mismatchedReadOnly ? "Get-Process" : readOnlyCommand, cwd: message.params.cwd,
          reason: "Read current Windows memory without side effects",
        } };
        send(readRequest);
        if (duplicateReadOnly) send(readRequest);
        continue;
      }
      if (message.params.input?.[0]?.text?.includes("interrupt-now")) {
        send({ method: "turn/completed", params: { threadId: "app-thread-1",
          turn: { id: "app-turn-1", status: "interrupted", items: [], error: null } } });
        continue;
      }
      send({ method: "item/started", params: { threadId: "app-thread-1", turnId: "app-turn-1",
        item: { id: "command-item-1", type: "commandExecution", command: "Set-Content result.txt ok",
          status: "inProgress", aggregatedOutput: "", exitCode: null } } });
      send({ id: 71, method: "item/commandExecution/requestApproval", params: {
        threadId: "app-thread-1", turnId: "app-turn-1", itemId: "command-item-1",
        startedAtMs: Date.now(), command: "Set-Content result.txt ok", cwd: message.params.cwd,
        reason: "Write the requested result",
      } });
    } else if (message.id === 71 && message.result?.decision === "accept") {
      send({ method: "serverRequest/resolved", params: { requestId: 71, threadId: "app-thread-1" } });
      send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
        item: { id: "command-item-1", type: "commandExecution", command: "Set-Content result.txt ok",
          status: "completed", aggregatedOutput: "written", exitCode: 0 } } });
      send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
        item: { id: "message-item-1", type: "agentMessage", text: "Done." } } });
      send({ method: "turn/completed", params: { threadId: "app-thread-1",
        turn: { id: "app-turn-1", status: "completed", items: [], error: null } } });
    } else if (message.id === 71 && message.result?.decision === "cancel") {
      send({ method: "serverRequest/resolved", params: { requestId: 71, threadId: "app-thread-1" } });
      send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
        item: { id: "command-item-1", type: "commandExecution", command: "Set-Content result.txt ok",
          status: "declined", aggregatedOutput: "", exitCode: null } } });
      if (activityAfterExpiry) send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
        item: { id: "later-message", type: "agentMessage", text: "Later activity." } } });
      send({ method: "turn/completed", params: { threadId: "app-thread-1",
        turn: { id: foreignExpiryTerminal ? "different-turn" : "app-turn-1", status: "interrupted", items: [],
          error: explicitFailureAfterExpiry ? "explicit transport failure" : null } } });
    } else if (message.id === 72 && message.result?.scope === "turn"
      && message.result?.permissions?.fileSystem?.write?.length === 1
      && message.result?.permissions?.network === null) {
      send({ method: "serverRequest/resolved", params: { requestId: 72, threadId: "app-thread-1" } });
      send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
        item: { id: "permissions-item-1", type: "dynamicToolCall", tool: "request_permissions",
          arguments: { permissions: { file_system: { write: ["fixture"] } } },
          status: "completed", success: true, contentItems: [] } } });
      send({ method: "turn/completed", params: { threadId: "app-thread-1",
        turn: { id: "app-turn-1", status: "completed", items: [], error: null } } });
    } else if (message.id === 75 && message.result?.decision === "accept") {
      send({ method: "serverRequest/resolved", params: { requestId: 75, threadId: "app-thread-1" } });
      if (terminalReadOnly) {
        send({ method: "turn/completed", params: { threadId: "app-thread-1",
          turn: { id: "app-turn-1", status: "failed", items: [], error: "provider ended before tool result" } } });
      } else {
        send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
          item: { id: "read-item-1", type: "commandExecution", command: readOnlyCommand,
            status: "completed", aggregatedOutput: '{"kind":"memory","totalBytes":17179869184,"usedBytes":8589934592,"availableBytes":8589934592,"usagePercent":50}', exitCode: 0 } } });
        send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
          item: { id: "message-item-read", type: "agentMessage", text: "Read complete." } } });
        send({ method: "turn/completed", params: { threadId: "app-thread-1",
          turn: { id: "app-turn-1", status: "completed", items: [], error: null } } });
      }
    } else if (message.id === 73 && message.result?.action === "accept"
      && Object.keys(message.result?.content ?? {}).length === 0) {
      send({ method: "serverRequest/resolved", params: { requestId: 73, threadId: "app-thread-1" } });
      send({ id: 74, method: "mcpServer/elicitation/request", params: {
        threadId: "app-thread-1", turnId: null, serverName: "fixture_server", mode: "form",
        message: "Provide one note.", requestedSchema: { type: "object",
          properties: { note: { type: "string", minLength: 1, maxLength: 30 } }, required: ["note"] },
        _meta: malformedMcpForm ? [] : null,
      } });
      if (terminalMcpForm) {
        send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
          item: { id: "mcp-item-1", type: "mcpToolCall", server: "fixture_server", tool: "collect",
            arguments: {}, status: "failed", result: null, error: "MCP error -32001: Request timed out" } } });
        send({ method: "turn/completed", params: { threadId: "app-thread-1",
          turn: { id: "app-turn-1", status: "failed", items: [], error: "MCP tool timed out" } } });
      }
      if (hangingMcpForm) continue;
    } else if (message.id === 74 && message.result?.action === "accept"
      && message.result?.content?.note === "accepted-note") {
      send({ method: "serverRequest/resolved", params: { requestId: 74, threadId: "app-thread-1" } });
      send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
        item: { id: "mcp-item-1", type: "mcpToolCall", server: "fixture_server", tool: "collect",
          arguments: {}, status: "completed", result: { content: [{ type: "text", text: "accepted" }] },
          error: null } } });
      send({ method: "item/completed", params: { threadId: "app-thread-1", turnId: "app-turn-1",
        item: { id: "message-item-mcp", type: "agentMessage", text: "MCP completed." } } });
      send({ method: "turn/completed", params: { threadId: "app-thread-1",
        turn: { id: "app-turn-1", status: "completed", items: [], error: null } } });
    }
  }
}
`;

const canonicalMemoryCommand = "$os=Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop; $totalBytes=[uint64]$os.TotalVisibleMemorySize*1KB; $availableBytes=[uint64]$os.FreePhysicalMemory*1KB; $usedBytes=$totalBytes-$availableBytes; $usagePercent=if($totalBytes -gt 0){[math]::Round(($usedBytes*100.0)/$totalBytes,2)}else{$null}; [pscustomobject]@{kind='memory';totalBytes=$totalBytes;usedBytes=$usedBytes;availableBytes=$availableBytes;usagePercent=$usagePercent}|ConvertTo-Json -Compress";

describe("production App Server execution authority", () => {
  for (const scenario of ["expiry-only", "expiry-with-provider-error", "expiry-with-later-activity", "expiry-foreign-terminal"]) test(`preserves resolved approval expiry without masking explicit failure: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-approval-expiry-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "approval-expiry-test", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "expiry",
      goal: "Retain one expired approval; do not execute or retry", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "expiry-once", toolName: "shell_command",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { command: "Set-Content result.txt ok", cwd: root } },
    context.mission.fencingToken);
    let now = new Date();
    const approvals = new ApprovalLifecycleService(database, repository, { clock: () => now, timeoutMs: 1000 });
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, receiveTimeoutMs: 2000 });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const deliveries: Promise<unknown>[] = [];
    const unsubscribe = approvals.subscribe(conversation.id, approval => {
      if (approval.status !== "REQUESTED") return;
      deliveries.push(Promise.resolve().then(async () => {
        now = new Date(now.getTime() + 2000);
        expect(approvals.expireDue()).toHaveLength(1);
        await bridge.sendPending(approval.id, conversation.id);
      }));
    });
    const events: CodexJsonEvent[] = [];
    try {
      const result = await runner.runTurn({ conversationId: conversation.id,
        prompt: scenario, cwd: root,
        model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
        attemptId: context.attempt.id }, async event => {
        events.push(event);
        if (event.type === "thread.started" && event.thread_id) {
          postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
        } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
          postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
        } else if (event.type === "item.started" && event.item?.id && event.item.command) {
          postTool.bindAppServerToolItem(context.mission.id, event.item.id, event.item.command);
        }
      }, new AbortController().signal);
      await Promise.all(deliveries);
      expect(result).toMatchObject({ exitCode: 1, cancelled: false, executionClosed: true });
      expect(approvals.listPublic(conversation.id)).toEqual([expect.objectContaining({
        decision: "TIMED_OUT", status: "RESOLVED", responseState: "SENT" })]);
      expect(repository.getOperation(operation.id)?.status).toBe("CANCELLED");
      expect(existsSync(join(root, "result.txt"))).toBe(false);
      expect(deliveries).toHaveLength(1);
      expect(events.some(event => event.type === "turn.completed")).toBe(false);
      if (scenario !== "expiry-only") {
        if (scenario === "expiry-with-provider-error") expect(result.stderr).toContain("explicit transport failure");
        else expect(result.stderr).toContain("did not complete safely (interrupted)");
        expect(events.find(event => event.type === "error")?.error).not.toHaveProperty("code", "app_server_approval_expired");
      } else {
        expect(result.stderr).toContain("审批已超时");
        expect(events.find(event => event.type === "error")?.error).toMatchObject({ code: "app_server_approval_expired" });
      }
    } finally { unsubscribe(); database.close(); }
  });

  test("accepts one exact trusted read-only command at the reverse-approval boundary without a user Approval", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-read-only-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-read-only", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "read once",
      goal: "Run one read-only command", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "read-once", toolName: "shell_command",
      safetyClass: "READ_ONLY", operationInput: { command: canonicalMemoryCommand, timeout_ms: 30_000, cwd: root } },
    context.mission.fencingToken);
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, receiveTimeoutMs: 2_000 });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const statuses: string[] = [];
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "read-only-command", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, async event => {
      if (event.type === "thread.started" && event.thread_id) {
        postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
      } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
        postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
      } else if (event.type === "item.started" && event.item?.type === "command_execution"
        && event.item.id && event.item.command) {
        statuses.push(postTool.bindAppServerToolItem(context.mission.id, event.item.id, event.item.command)!.status);
      } else if (event.type === "item.completed" && event.item?.type === "command_execution"
        && event.item.id && event.item.command) {
        statuses.push(postTool.settleAppServerToolItem(context.mission.id, event.item.id,
          event.item.status ?? "unknown", { output: event.item.aggregated_output, exitCode: event.item.exit_code },
          undefined, event.item.command)!.status);
      }
    }, new AbortController().signal);
    expect(result).toMatchObject({ exitCode: 0, cancelled: false, threadId: "app-thread-1" });
    expect(statuses).toEqual(["PREPARED", "COMPLETED"]);
    expect(repository.getOperation(operation.id)).toMatchObject({ status: "COMPLETED",
      observedEffect: { codexItemId: "read-item-1" } });
    expect(approvals.listPublic(conversation.id)).toEqual([]);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events").get()).toEqual({ count: 0 });
    database.close();
  });

  test("terminalizes an accepted read-only command when the turn ends before an authoritative Tool Result", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-read-only-terminal-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-read-only-terminal", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "read terminal",
      goal: "Fail one interrupted read-only command closed", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "read-terminal", toolName: "shell_command",
      safetyClass: "READ_ONLY", operationInput: { command: "Get-Date", cwd: root } }, context.mission.fencingToken);
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, receiveTimeoutMs: 2_000 });
    runner.installApprovalBridge(new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request)));
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "read-only-command-terminal", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, async event => {
      if (event.type === "thread.started" && event.thread_id) {
        postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
      } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
        postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
      } else if (event.type === "item.started" && event.item?.type === "command_execution"
        && event.item.id && event.item.command) {
        postTool.bindAppServerToolItem(context.mission.id, event.item.id, event.item.command);
      }
    }, new AbortController().signal);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("provider ended before tool result");
    expect(repository.getOperation(operation.id)).toMatchObject({ status: "FAILED",
      output: { status: "failed", failure: "READ_ONLY_COMMAND_TERMINATED_WITHOUT_TOOL_RESULT",
        authoritativeToolResult: false } });
    expect(approvals.listPublic(conversation.id)).toEqual([]);
    database.close();
  });

  for (const scenario of ["duplicate", "mismatch"] as const) {
    test(`fails closed and terminalizes the read-only operation on a ${scenario} reverse request`, async () => {
      const root = mkdtempSync(join(tmpdir(), `cww-app-server-read-only-${scenario}-`)); roots.push(root);
      const script = join(root, "fake-app-server.ts");
      writeFileSync(script, fakeAppServer, "utf8");
      const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
      const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
      const repository = new MissionRepository(database);
      const postTool = new PostToolRecoveryCoordinator(repository,
        { instanceId: `app-server-read-only-${scenario}`, leaseMs: 60_000, codexResumeAfterToolOutput: true });
      const context = postTool.createTurnMission({ conversationId: conversation.id, title: `read ${scenario}`,
        goal: "Fail an invalid read-only reverse request closed", cwd: root });
      const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
        attemptId: context.attempt.id, operationKey: `read-${scenario}`, toolName: "shell_command",
        safetyClass: "READ_ONLY", operationInput: { command: canonicalMemoryCommand, timeout_ms: 30_000, cwd: root } },
      context.mission.fencingToken);
      const approvals = new ApprovalLifecycleService(database, repository);
      const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
        expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
        postToolRecovery: postTool, receiveTimeoutMs: 2_000 });
      runner.installApprovalBridge(new AppServerApprovalBridge(approvals,
        { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request)));
      const result = await runner.runTurn({ conversationId: conversation.id,
        prompt: `read-only-command-${scenario}`, cwd: root, model: "chatgpt-web/high", effort: "high",
        missionId: context.mission.id, stepId: context.step.id, attemptId: context.attempt.id }, async event => {
        if (event.type === "thread.started" && event.thread_id) {
          postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
        } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
          postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
        } else if (event.type === "item.started" && event.item?.type === "command_execution"
          && event.item.id && event.item.command) {
          postTool.bindAppServerToolItem(context.mission.id, event.item.id, event.item.command);
        }
      }, new AbortController().signal);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(scenario === "duplicate"
        ? "repeated a read-only command Approval request" : "Approval command disagrees");
      expect(repository.getOperation(operation.id)?.status).toBe(scenario === "duplicate" ? "FAILED" : "CANCELLED");
      expect(approvals.listPublic(conversation.id)).toEqual([]);
      database.close();
    });
  }

  test("keeps one live session from reverse Approval request through tool completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-execution-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-execution-test", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "write once",
      goal: "Use shell_command once to write result.txt", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "write-once", toolName: "shell_command",
      safetyClass: "VERIFIABLE_SIDE_EFFECT",
      operationInput: { command: "Set-Content result.txt ok", cwd: root } }, context.mission.fencingToken);
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({
      executable: process.execPath,
      executableArgsPrefix: [script],
      expectedExecutableSha256: null,
      codexHome: isolatedHome(root),
      repository,
      postToolRecovery: postTool,
      receiveTimeoutMs: 2_000,
    });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) },
      request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const approvalDeliveries: Promise<unknown>[] = [];
    const unsubscribe = approvals.subscribe(conversation.id, approval => {
      if (approval.status !== "REQUESTED") return;
      approvalDeliveries.push(Promise.resolve().then(async () => {
        approvals.recordDecision({ approvalId: approval.id, conversationId: conversation.id,
          decision: "accept", expectedVersion: approval.version });
        await bridge.sendPending(approval.id, conversation.id);
      }));
    });
    const events: CodexJsonEvent[] = [];
    const result = await runner.runTurn({
      conversationId: conversation.id,
      prompt: "write once",
      cwd: root,
      model: "chatgpt-web/high",
      effort: "high",
      missionId: context.mission.id,
      stepId: context.step.id,
      attemptId: context.attempt.id,
    }, async event => {
      events.push(event);
      if (event.type === "thread.started" && event.thread_id) {
        postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
      } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
        postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
      } else if (event.type === "item.started" && event.item?.type === "command_execution"
        && event.item.id && event.item.command) {
        postTool.bindAppServerToolItem(context.mission.id, event.item.id, event.item.command);
      } else if (event.type === "item.completed" && event.item?.type === "command_execution"
        && event.item.id && event.item.command) {
        postTool.settleAppServerToolItem(context.mission.id, event.item.id, event.item.status ?? "unknown", {
          output: event.item.aggregated_output ?? "", exitCode: event.item.exit_code ?? null,
        }, undefined, event.item.command);
      }
    }, new AbortController().signal);
    await Promise.all(approvalDeliveries);
    unsubscribe();

    expect(result).toMatchObject({ exitCode: 0, cancelled: false, threadId: "app-thread-1" });
    expect(events.map(event => event.type)).toEqual([
      "thread.started", "turn.started", "item.started", "item.completed", "item.completed", "turn.completed",
    ]);
    expect(repository.getOperation(operation.id)).toMatchObject({ status: "COMPLETED",
      observedEffect: { codexItemId: "command-item-1" } });
    expect(repository.listAttempts(context.mission.id)[0]?.requestId).toMatch(/^app-server-approval:/);
    expect(approvals.listPublic(conversation.id)).toEqual([expect.objectContaining({
      status: "RESOLVED", decision: "APPROVED", responseState: "SENT", operationId: operation.id,
    })]);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events").get()).toEqual({ count: 4 });
    database.close();
  });

  test("fails closed when App Server reports a non-completed terminal turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-interrupted-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-interrupted-test", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "interrupted",
      goal: "fail closed", cwd: root });
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, receiveTimeoutMs: 2_000 });
    runner.installApprovalBridge(new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request)));
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "interrupt-now", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, () => {}, new AbortController().signal);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("did not complete safely (interrupted)");
    database.close();
  });

  test("keeps permissions approval in the same live App Server session with an exact turn grant", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-permissions-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-permissions-test", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "permission once",
      goal: "Grant one exact workspace permission", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "permission-once", toolName: "request_permissions",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { cwd: root },
      expectedEffect: { relayCallId: "permissions-item-1" } }, context.mission.fencingToken);
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, receiveTimeoutMs: 2_000,
      env: { ...process.env, CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY: "granular-permissions" } });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const deliveries: Promise<unknown>[] = [];
    const unsubscribe = approvals.subscribe(conversation.id, approval => {
      if (approval.status !== "REQUESTED") return;
      deliveries.push(Promise.resolve().then(async () => {
        approvals.recordDecision({ approvalId: approval.id, conversationId: conversation.id,
          decision: "accept", expectedVersion: approval.version });
        await bridge.sendPending(approval.id, conversation.id);
      }));
    });
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "permissions-only", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, async event => {
      if (event.type === "thread.started" && event.thread_id) {
        postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
      } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
        postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
      } else if (event.type === "item.started" && event.item?.type === "dynamic_tool_call"
        && event.item.name === "request_permissions" && event.item.id) {
        postTool.bindAppServerToolItem(context.mission.id, event.item.id);
      } else if (event.type === "item.completed" && event.item?.type === "dynamic_tool_call"
        && event.item.name === "request_permissions" && event.item.id) {
        postTool.settleAppServerToolItem(context.mission.id, event.item.id,
          event.item.success === true ? "completed" : "failed", {
            status: event.item.status, success: event.item.success,
          }, { permissionsGrantedForTurn: event.item.success === true });
      }
    }, new AbortController().signal);
    await Promise.all(deliveries);
    unsubscribe();
    expect(result).toMatchObject({ exitCode: 0, cancelled: false, threadId: "app-thread-1" });
    expect(approvals.listPublic(conversation.id)).toEqual([expect.objectContaining({ kind: "PERMISSIONS",
      decision: "APPROVED", responseState: "SENT", status: "RESOLVED", sessionCaching: false })]);
    expect(repository.getOperation(operation.id)).toMatchObject({ status: "COMPLETED",
      observedEffect: { codexItemId: "permissions-item-1", permissionsGrantedForTurn: true } });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events").get()).toEqual({ count: 4 });
    database.close();
  });

  test("bridges one MCP elicitation through the live App Server request and tool item", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-mcp-elicitation-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-mcp-test", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "MCP elicitation once",
      goal: "Collect one bounded note from one MCP request", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "mcp-once", toolName: "mcp__fixture_server__collect",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { server: "fixture_server", tool: "collect" } },
    context.mission.fencingToken);
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, receiveTimeoutMs: 2_000,
      env: { ...process.env, CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY: "granular-permissions" } });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const deliveries: Promise<unknown>[] = [];
    const unsubscribe = approvals.subscribe(conversation.id, approval => {
      if (approval.status !== "REQUESTED") return;
      deliveries.push(Promise.resolve().then(async () => {
        approvals.recordDecision({ approvalId: approval.id, conversationId: conversation.id,
          decision: "accept", expectedVersion: approval.version,
          content: approval.phase === "MCP_SERVER_FORM" ? { note: "accepted-note" } : undefined });
        await bridge.sendPending(approval.id, conversation.id);
      }));
    });
    const events: CodexJsonEvent[] = [];
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "mcp-elicitation", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, async event => {
      events.push(event);
      if (event.type === "thread.started" && event.thread_id) {
        postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
      } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
        postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
      } else if (event.type === "item.started" && event.item?.type === "mcp_tool_call" && event.item.id) {
        postTool.bindAppServerToolItem(context.mission.id, event.item.id, undefined, {
          mcpServerName: String(event.item.server), mcpToolName: String(event.item.name),
        });
      } else if (event.type === "item.completed" && event.item?.type === "mcp_tool_call" && event.item.id) {
        postTool.settleAppServerToolItem(context.mission.id, event.item.id,
          event.item.status === "completed" ? "completed" : "failed", {
            status: event.item.status, result: event.item.result,
          }, { mcpServerName: String(event.item.server), mcpToolName: String(event.item.name) });
      }
    }, new AbortController().signal);
    await Promise.all(deliveries);
    unsubscribe();
    expect(result).toMatchObject({ exitCode: 0, cancelled: false, threadId: "app-thread-1" });
    expect(events.some(event => event.item?.type === "mcp_tool_call")).toBe(true);
    const persisted = approvals.listPublic(conversation.id);
    expect(persisted).toEqual([
      expect.objectContaining({ kind: "MCP_TOOL_CALL", phase: "MCP_TOOL_PERMISSION", operationSequence: 1,
        predecessorApprovalId: null, decision: "APPROVED", responseState: "SENT", status: "RESOLVED",
        serverName: "fixture_server", sessionCaching: false, sandboxExpansion: false }),
      expect.objectContaining({ kind: "MCP_ELICITATION", phase: "MCP_SERVER_FORM", operationSequence: 2,
        predecessorApprovalId: persisted[0]!.id, decision: "APPROVED", responseState: "SENT",
        status: "RESOLVED", serverName: "fixture_server", elicitationMode: "form",
        sessionCaching: false, sandboxExpansion: false }),
    ]);
    expect(repository.getOperation(operation.id)).toMatchObject({ status: "COMPLETED",
      observedEffect: { codexItemId: "mcp-item-1", mcpServerName: "fixture_server", mcpToolName: "collect" } });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events").get()).toEqual({ count: 8 });
    database.close();
  });

  test("settles the exact MCP operation when a malformed server form terminates the App Server turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-mcp-malformed-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-mcp-malformed", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "MCP malformed form",
      goal: "Reject one malformed MCP server form", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "mcp-malformed-once", toolName: "mcp__fixture_server__collect",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { server: "fixture_server", tool: "collect" } },
    context.mission.fencingToken);
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, receiveTimeoutMs: 2_000,
      env: { ...process.env, CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY: "granular-permissions" } });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const deliveries: Promise<unknown>[] = [];
    const unsubscribe = approvals.subscribe(conversation.id, approval => {
      if (approval.status !== "REQUESTED" || approval.phase !== "MCP_TOOL_PERMISSION") return;
      deliveries.push(Promise.resolve().then(async () => {
        approvals.recordDecision({ approvalId: approval.id, conversationId: conversation.id,
          decision: "accept", expectedVersion: approval.version });
        await bridge.sendPending(approval.id, conversation.id);
      }));
    });
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "mcp-malformed-elicitation",
      cwd: root, model: "chatgpt-web/high", effort: "high", missionId: context.mission.id,
      stepId: context.step.id, attemptId: context.attempt.id }, async event => {
      if (event.type === "thread.started" && event.thread_id) {
        postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
      } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
        postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
      } else if (event.type === "item.started" && event.item?.type === "mcp_tool_call" && event.item.id) {
        postTool.bindAppServerToolItem(context.mission.id, event.item.id, undefined, {
          mcpServerName: String(event.item.server), mcpToolName: String(event.item.name),
        });
      }
    }, new AbortController().signal);
    await Promise.all(deliveries);
    unsubscribe();
    expect(result).toMatchObject({ exitCode: 1, cancelled: false });
    expect(result.stderr).toContain("MCP elicitation metadata is invalid");
    expect(approvals.listPublic(conversation.id)).toEqual([
      expect.objectContaining({ phase: "MCP_TOOL_PERMISSION", status: "RESOLVED",
        decision: "APPROVED", responseState: "SENT" }),
    ]);
    expect(repository.getOperation(operation.id)).toMatchObject({
      status: "FAILED",
      output: { status: "failed", failure: "MCP_APPROVAL_REQUEST_REJECTED", authoritativeToolResult: false },
      observedEffect: { codexItemId: "mcp-item-1", mcpServerName: "fixture_server",
        mcpToolName: "collect", approvalRequestRejected: true },
    });
    expect(postTool.settleAppServerToolItem(context.mission.id, "mcp-item-1", "failed", { duplicate: true }))
      .toMatchObject({ id: operation.id, status: "FAILED" });
    expect(repository.listOperations(context.mission.id)).toHaveLength(1);
    database.close();
  });

  test("settles an unanswered MCP server form when the authoritative turn terminates", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-mcp-terminal-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-mcp-terminal", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "MCP terminal form",
      goal: "Fail one unanswered MCP form closed", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "mcp-terminal-once", toolName: "mcp__fixture_server__collect",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { server: "fixture_server", tool: "collect" } },
    context.mission.fencingToken);
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, receiveTimeoutMs: 2_000,
      env: { ...process.env, CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY: "granular-permissions" } });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const deliveries: Promise<unknown>[] = [];
    const unsubscribe = approvals.subscribe(conversation.id, approval => {
      if (approval.status !== "REQUESTED" || approval.phase !== "MCP_TOOL_PERMISSION") return;
      deliveries.push(Promise.resolve().then(async () => {
        approvals.recordDecision({ approvalId: approval.id, conversationId: conversation.id,
          decision: "accept", expectedVersion: approval.version });
        await bridge.sendPending(approval.id, conversation.id);
      }));
    });
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "mcp-terminal-form", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, async event => {
      if (event.type === "thread.started" && event.thread_id) {
        postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
      } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
        postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
      } else if (event.type === "item.started" && event.item?.type === "mcp_tool_call" && event.item.id) {
        postTool.bindAppServerToolItem(context.mission.id, event.item.id, undefined,
          { mcpServerName: String(event.item.server), mcpToolName: String(event.item.name) });
      } else if (event.type === "item.completed" && event.item?.type === "mcp_tool_call" && event.item.id) {
        postTool.settleAppServerToolItem(context.mission.id, event.item.id, "failed",
          { status: event.item.status, error: event.item.error },
          { mcpServerName: String(event.item.server), mcpToolName: String(event.item.name) });
      }
    }, new AbortController().signal);
    await Promise.all(deliveries);
    unsubscribe();
    expect(result).toMatchObject({ exitCode: 1, cancelled: false, threadId: "app-thread-1" });
    expect(result.stderr).toContain("MCP tool timed out");
    const persisted = approvals.listPublic(conversation.id);
    expect(persisted).toEqual([
      expect.objectContaining({ phase: "MCP_TOOL_PERMISSION", status: "RESOLVED",
        decision: "APPROVED", responseState: "SENT" }),
      expect.objectContaining({ phase: "MCP_SERVER_FORM", status: "RESOLVED",
        decision: "CANCELLED", responseState: "ABANDONED", responseSentAt: null }),
    ]);
    expect(repository.getOperation(operation.id)).toMatchObject({ status: "FAILED" });
    expect(approvals.health()).toEqual({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
    expect(() => approvals.recordDecision({ approvalId: persisted[1]!.id, conversationId: conversation.id,
      decision: "accept", expectedVersion: persisted[1]!.version })).toThrow("already decided");
    expect(repository.listOperations(context.mission.id)).toHaveLength(1);
    database.close();
  });

  test("sends one cancellation before abandoning a still-writable timed-out session", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-mcp-hanging-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-mcp-hanging", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "MCP hanging form",
      goal: "Cancel one hanging MCP form", cwd: root });
    const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "mcp-hanging-once", toolName: "mcp__fixture_server__collect",
      safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { server: "fixture_server", tool: "collect" } },
    context.mission.fencingToken);
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, setupReceiveTimeoutMs: 2_000, receiveTimeoutMs: 100,
      env: { ...process.env, CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY: "granular-permissions" } });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const deliveries: Promise<unknown>[] = [];
    const unsubscribe = approvals.subscribe(conversation.id, approval => {
      if (approval.status !== "REQUESTED" || approval.phase !== "MCP_TOOL_PERMISSION") return;
      deliveries.push(Promise.resolve().then(async () => {
        approvals.recordDecision({ approvalId: approval.id, conversationId: conversation.id,
          decision: "accept", expectedVersion: approval.version });
        await bridge.sendPending(approval.id, conversation.id);
      }));
    });
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "mcp-hanging-form", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, async event => {
      if (event.type === "thread.started" && event.thread_id) {
        postTool.bindThread(context.mission.id, context.attempt.id, event.thread_id);
      } else if (event.type === "turn.started" && event.thread_id && event.turn_id) {
        postTool.bindAppServerTurn(context.mission.id, context.attempt.id, event.thread_id, event.turn_id);
      } else if (event.type === "item.started" && event.item?.type === "mcp_tool_call" && event.item.id) {
        postTool.bindAppServerToolItem(context.mission.id, event.item.id, undefined,
          { mcpServerName: String(event.item.server), mcpToolName: String(event.item.name) });
      }
    }, new AbortController().signal);
    await Promise.all(deliveries);
    unsubscribe();
    expect(result).toMatchObject({ exitCode: 1, cancelled: false, threadId: "app-thread-1" });
    expect(result.stderr).toContain("receive timed out");
    const persisted = approvals.listPublic(conversation.id);
    expect(persisted[1]).toMatchObject({ phase: "MCP_SERVER_FORM", status: "RESOLVED",
      decision: "CANCELLED", responseState: "SENT" });
    expect(database.sqlite.query(`SELECT event_type,COUNT(*) AS count FROM approval_events
      WHERE approval_id=? GROUP BY event_type ORDER BY event_type`).all(persisted[1]!.id)).toEqual([
        { event_type: "DECISION_RECORDED", count: 1 }, { event_type: "REQUESTED", count: 1 },
        { event_type: "RESOLVED", count: 1 }, { event_type: "RESPONSE_SENT", count: 1 },
      ]);
    expect(repository.getOperation(operation.id)?.status).toBe("CANCELLED");
    expect(approvals.health()).toEqual({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
    expect(repository.listOperations(context.mission.id)).toHaveLength(1);
    database.close();
  });

  test("keeps cold setup response deadlines independent from the accepted-turn inactivity deadline", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-slow-setup-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    const marker = join(root, "turn-started.marker");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-slow-setup", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "slow setup",
      goal: "Keep setup and active turn deadlines separate", cwd: root });
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, setupReceiveTimeoutMs: 2_000, receiveTimeoutMs: 25,
      env: { ...process.env, FAKE_APP_SERVER_SETUP_DELAY_MS: "75",
        FAKE_APP_SERVER_TURN_START_MARKER: marker } });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "interrupt-now", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, async () => {}, new AbortController().signal);
    expect(result).toMatchObject({ exitCode: 1, cancelled: false, threadId: "app-thread-1" });
    expect(result.stderr).toContain("interrupted");
    expect(result.stderr).not.toContain("receive timed out after 25ms");
    expect(existsSync(marker)).toBeTrue();
    expect(approvals.health()).toEqual({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
    database.close();
  });

  test("fails closed before turn dispatch when the explicit setup deadline expires", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-setup-timeout-")); roots.push(root);
    const script = join(root, "fake-app-server.ts");
    const marker = join(root, "turn-started.marker");
    writeFileSync(script, fakeAppServer, "utf8");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository,
      { instanceId: "app-server-setup-timeout", leaseMs: 60_000, codexResumeAfterToolOutput: true });
    const context = postTool.createTurnMission({ conversationId: conversation.id, title: "setup timeout",
      goal: "Fail before physical turn dispatch", cwd: root });
    const approvals = new ApprovalLifecycleService(database, repository);
    const runner = new ProcessAppServerCodexRunner({ executable: process.execPath, executableArgsPrefix: [script],
      expectedExecutableSha256: null, codexHome: isolatedHome(root), repository,
      postToolRecovery: postTool, setupReceiveTimeoutMs: 25, receiveTimeoutMs: 2_000,
      env: { ...process.env, FAKE_APP_SERVER_SETUP_DELAY_MS: "150",
        FAKE_APP_SERVER_TURN_START_MARKER: marker } });
    const bridge = new AppServerApprovalBridge(approvals,
      { send: message => runner.sendApprovalResponse(message) }, request => runner.resolveApprovalLineage(request));
    runner.installApprovalBridge(bridge);
    const result = await runner.runTurn({ conversationId: conversation.id, prompt: "interrupt-now", cwd: root,
      model: "chatgpt-web/high", effort: "high", missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id }, async () => {}, new AbortController().signal);
    expect(result).toMatchObject({ exitCode: 1, cancelled: false, threadId: null });
    expect(result.stderr).toContain("initialize response timed out after 25ms");
    expect(existsSync(marker)).toBeFalse();
    expect(approvals.health()).toEqual({ pendingApprovals: 0, unresolvedApprovals: 0,
      unknownApprovalResponses: 0 });
    database.close();
  });
});

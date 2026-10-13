import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig } from "../src/config";
import { augmentNativeModelCatalog } from "../src/model-catalog";
import { responseRequest } from "../src/server";
import { WorkbenchDatabase } from "../src/workbench/database";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { ApprovalLifecycleService, AppServerApprovalBridge } from "../src/workbench/mission/approval";
import { MissionRepository } from "../src/workbench/mission/repository";
import {
  installPostToolRecoveryCoordinator,
  PostToolRecoveryCoordinator,
} from "../src/workbench/mission/post-tool-recovery";
import type { ProviderAdapter } from "../src/adapters/base";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import type { CodexTool } from "../src/types";
import type { CodexJsonEvent } from "../src/workbench/types";

type JsonObject = Record<string, unknown>;

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as JsonObject;
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}

async function main(): Promise<void> {
  const codex = process.argv[2];
  const cachePath = process.argv[3];
  const fixture = argument("--fixture");
  const reportPath = argument("--report");
  const decision = argument("--decision") ?? "accept";
  if (!codex || !cachePath || !fixture || !reportPath || !["accept", "decline"].includes(decision)) {
    throw new Error("usage: bun scripts/p4-permissions-approval-bridge-probe.ts <codex> <models-cache> --fixture <dir> --report <path> [--decision accept|decline]");
  }
  if (existsSync(fixture)) throw new Error("permissions probe fixture identity already exists");
  const codexHome = join(fixture, "codex-home");
  const workspace = join(fixture, "workspace");
  const requestedPath = join(workspace, "turn-only-output");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const database = new WorkbenchDatabase(join(fixture, "workbench.sqlite"));
  const repository = new MissionRepository(database);
  const postTool = new PostToolRecoveryCoordinator(repository,
    { instanceId: "p4-permissions-approval-probe", leaseMs: 60_000, codexResumeAfterToolOutput: true });
  installPostToolRecoveryCoordinator(postTool);
  const approvals = new ApprovalLifecycleService(database, repository);
  const conversation = database.createConversation({ cwd: workspace, model: "chatgpt-web/high", effort: "high" });
  const context = postTool.createTurnMission({ conversationId: conversation.id, title: "permissions approval probe",
    goal: "Request one exact turn-scoped workspace permission and then finish without an OS side effect.", cwd: workspace });
  const sourceCatalog = object(JSON.parse(readFileSync(cachePath, "utf8")), "models cache");
  const catalog = augmentNativeModelCatalog(sourceCatalog, defaultConfig("browser-only"));
  let responseRequests = 0;
  let activePermissionsTool: CodexTool | null = null;
  let observedToolNames: string[] = [];
  const adapter: ProviderAdapter = {
    name: "p4-permissions-approval-probe",
    async runTurn(parsed, _incoming, emit) {
      responseRequests += 1;
      const hasToolResult = parsed.context.messages.some(message => message.role === "toolResult");
      const matches = (parsed.context.tools ?? []).filter(tool => tool.name === "request_permissions");
      observedToolNames = (parsed.context.tools ?? []).map(tool => tool.name);
      if (!hasToolResult) {
        if (matches.length !== 1 || matches[0]!.freeform === true) {
          emit({ type: "text_delta", text: "Pinned Codex did not advertise request_permissions.",
            phase: "final_answer" });
          emit({ type: "done", stopReason: "stop", endTurn: true });
          return;
        }
        activePermissionsTool = matches[0]!;
        const toolRequest: BrokerToolRequest = {
          callId: "p4-permissions-probe-call",
          wireName: "request_permissions",
          freeform: false,
          arguments: {
            reason: "Allow one exact workspace subpath for this turn only?",
            permissions: { file_system: { write: [requestedPath] } },
          },
        };
        const durableBatch = postTool.prepareToolBatch(parsed, [toolRequest], "p4-permissions-probe-turn");
        if (!durableBatch || durableBatch.operations.length !== 1) {
          throw new Error("Probe could not prepare exactly one durable request_permissions operation");
        }
        postTool.markBatchDispatched(durableBatch);
        emit({ type: "tool_call_start", id: toolRequest.callId, name: toolRequest.wireName });
        emit({ type: "tool_call_delta", arguments: JSON.stringify(toolRequest.arguments) });
        emit({ type: "tool_call_end" });
        emit({ type: "done", stopReason: "tool_use", endTurn: false });
        return;
      }
      emit({ type: "text_delta", text: "Turn-scoped permissions approval probe settled.", phase: "final_answer" });
      emit({ type: "done", stopReason: "stop", endTurn: true });
    },
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/models")) return Response.json(catalog);
    if (request.method === "POST" && url.pathname.endsWith("/responses")) {
      return responseRequest(request, defaultConfig("browser-only"), () => adapter);
    }
    return new Response("not found", { status: 404 });
  } });
  writeFileSync(join(codexHome, "config.toml"), [
    'model_provider = "p4_permissions_probe"',
    "[model_providers.p4_permissions_probe]",
    'name = "P4 Permissions Probe"',
    `base_url = ${JSON.stringify(`http://127.0.0.1:${server.port}/v1`)}`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    "supports_websockets = false",
    "supports_standalone_web_search = false",
    "[features]",
    "remote_compaction_v2 = true",
    "multi_agent = true",
    "multi_agent_v2 = false",
    "request_permissions_tool = true",
    "",
  ].join("\n"));
  const env: NodeJS.ProcessEnv = { ...process.env,
    OPENAI_API_KEY: sha256(`permissions-probe:${server.port}`),
    CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY: "granular-permissions",
    CODEX_WEB_GPT_WORKBENCH_SANDBOX: "read-only",
  };
  const runner = new ProcessAppServerCodexRunner({ executable: codex, codexHome, repository,
    postToolRecovery: postTool, env, receiveTimeoutMs: 30_000 });
  const bridge = new AppServerApprovalBridge(approvals,
    { send: message => runner.sendApprovalResponse(message) },
    request => runner.resolveApprovalLineage(request));
  runner.installApprovalBridge(bridge);
  const deliveries: Promise<unknown>[] = [];
  const unsubscribe = approvals.subscribe(conversation.id, approval => {
    if (approval.status !== "REQUESTED") return;
    deliveries.push(Promise.resolve().then(async () => {
      approvals.recordDecision({ approvalId: approval.id, conversationId: conversation.id,
        decision: decision as "accept" | "decline", expectedVersion: approval.version });
      await bridge.sendPending(approval.id, conversation.id);
    }));
  });
  const events: CodexJsonEvent[] = [];
  let result: Awaited<ReturnType<typeof runner.runTurn>> | null = null;
  let scriptError: string | null = null;
  try {
    result = await runner.runTurn({ conversationId: conversation.id,
      prompt: "Request one bounded filesystem permission with request_permissions, then report the result.",
      cwd: workspace, model: "chatgpt-web/high", effort: "high",
      missionId: context.mission.id, stepId: context.step.id, attemptId: context.attempt.id,
    }, async event => {
      events.push(event);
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
  } catch (error) {
    scriptError = error instanceof Error ? error.stack ?? error.message : String(error);
  }
  const operations = repository.listOperations(context.mission.id);
  const approvalRows = approvals.listPublic(conversation.id);
  const approvalEvents = database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events").get() as { count: number };
  const expectedOperationStatus = decision === "accept" ? "COMPLETED" : "CANCELLED";
  const pass = !scriptError && result?.exitCode === 0 && result.cancelled === false
    && responseRequests === 2 && operations.length === 1 && operations[0]?.status === expectedOperationStatus
    && approvalRows.length === 1 && approvalRows[0]?.kind === "PERMISSIONS"
    && approvalRows[0]?.status === "RESOLVED" && approvalRows[0]?.responseState === "SENT"
    && approvalRows[0]?.decision === (decision === "accept" ? "APPROVED" : "DECLINED")
    && activePermissionsTool !== null && approvalEvents.count === 4;
  const tool = activePermissionsTool as CodexTool | null;
  const output = `${JSON.stringify({ pass, decision, scriptError, codexVersion: runner.cliVersion, result,
    responseRequests, identities: { conversationId: conversation.id, missionId: context.mission.id,
      stepId: context.step.id, attemptId: context.attempt.id },
    observedToolNames,
    permissionsTool: tool ? { name: tool.name, freeform: tool.freeform === true,
      schemaSha256: sha256(JSON.stringify(tool.parameters)), parameters: tool.parameters } : null,
    events: events.map(event => ({ type: event.type, itemType: event.item?.type ?? null,
      itemName: event.item?.name ?? null, itemStatus: event.item?.status ?? null })),
    operations: operations.map(operation => ({ id: operation.id, toolName: operation.toolName,
      status: operation.status, observedEffect: operation.observedEffect })),
    approvals: approvalRows, counts: { operations: operations.length, approvals: approvalRows.length,
      approvalEvents: approvalEvents.count }, formalLedgerTouched: false, falseSuccess: pass ? 0 : 1,
  }, null, 2)}\n`;
  writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(output);
  unsubscribe();
  installPostToolRecoveryCoordinator(undefined);
  server.stop(true);
  database.close();
  if (!pass) process.exitCode = 2;
}

await main();

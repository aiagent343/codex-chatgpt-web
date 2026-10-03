import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

async function main(): Promise<void> {
  const codex = process.argv[2];
  const cachePath = process.argv[3];
  const reportPath = argument("--report");
  if (!codex || !cachePath) {
    throw new Error("usage: bun scripts/p4-app-server-approval-bridge-probe.ts <codex> <models-cache>");
  }
  const temporaryRoot = mkdtempSync(join(tmpdir(), "zhiluopan-app-server-approval-probe-"));
  const codexHome = join(temporaryRoot, "codex-home");
  const workspace = join(temporaryRoot, "workspace");
  const target = join(workspace, "approval-bridge-probe.txt");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const database = new WorkbenchDatabase(join(temporaryRoot, "workbench.sqlite"));
  const repository = new MissionRepository(database);
  const postTool = new PostToolRecoveryCoordinator(repository,
    { instanceId: "p4-app-server-approval-probe", leaseMs: 60_000, codexResumeAfterToolOutput: true });
  installPostToolRecoveryCoordinator(postTool);
  const approvals = new ApprovalLifecycleService(database, repository);
  const conversation = database.createConversation({ cwd: workspace, model: "chatgpt-web/high", effort: "high" });
  const context = postTool.createTurnMission({ conversationId: conversation.id, title: "approval probe",
    goal: "Create one isolated approval probe file after exact approval.", cwd: workspace });
  const sourceCatalog = object(JSON.parse(readFileSync(cachePath, "utf8")), "models cache");
  const catalog = augmentNativeModelCatalog(sourceCatalog, defaultConfig("browser-only"));
  let responseRequests = 0;
  const adapter: ProviderAdapter = {
    name: "p4-app-server-approval-probe",
    async runTurn(parsed, _incoming, emit) {
      responseRequests += 1;
      const hasToolResult = parsed.context.messages.some(message => message.role === "toolResult");
      if (!hasToolResult) {
        const command = `Set-Content -LiteralPath ${JSON.stringify(target)} -Value 'approval-bridge-ok' -NoNewline`;
        const toolRequest: BrokerToolRequest = { callId: "p4-approval-probe-call", wireName: "shell_command",
          freeform: false, arguments: {
            command,
            workdir: workspace,
            sandbox_permissions: "require_escalated",
            justification: "Allow one harmless write in the isolated approval bridge fixture?",
          } };
        const durableBatch = postTool.prepareToolBatch(parsed, [toolRequest], "p4-approval-probe-turn");
        if (!durableBatch || durableBatch.operations.length !== 1) {
          throw new Error("Probe could not prepare exactly one durable App Server operation");
        }
        postTool.markBatchDispatched(durableBatch);
        emit({ type: "tool_call_start", id: "p4-approval-probe-call", name: "shell_command" });
        emit({ type: "tool_call_delta", arguments: JSON.stringify(toolRequest.arguments) });
        emit({ type: "tool_call_end" });
        emit({ type: "done", stopReason: "tool_use", endTurn: false });
        return;
      }
      emit({ type: "text_delta", text: "Approval bridge probe completed.", phase: "final_answer" });
      emit({ type: "done", stopReason: "stop", endTurn: true });
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) return Response.json(catalog);
      if (request.method === "POST" && url.pathname.endsWith("/responses")) {
        return responseRequest(request, defaultConfig("browser-only"), () => adapter);
      }
      return new Response("not found", { status: 404 });
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}/v1`;
  writeFileSync(join(codexHome, "config.toml"), [
    'model_provider = "p4_approval_probe"',
    "[model_providers.p4_approval_probe]",
    'name = "P4 Approval Probe"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    "supports_websockets = false",
    "supports_standalone_web_search = false",
    "[features]",
    "remote_compaction_v2 = true",
    "multi_agent = true",
    "multi_agent_v2 = false",
    "",
  ].join("\n"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENAI_API_KEY: createHash("sha256").update(`approval-probe:${server.port}`).digest("hex"),
    CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY: "on-request",
    CODEX_WEB_GPT_WORKBENCH_SANDBOX: "workspace-write",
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
        decision: "accept", expectedVersion: approval.version });
      await bridge.sendPending(approval.id, conversation.id);
    }));
  });
  const events: CodexJsonEvent[] = [];
  try {
    const result = await runner.runTurn({ conversationId: conversation.id,
      prompt: "Create the isolated approval bridge probe file with one shell command.",
      cwd: workspace, model: "chatgpt-web/high", effort: "high",
      missionId: context.mission.id, stepId: context.step.id, attemptId: context.attempt.id,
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
    await Promise.all(deliveries);
    const operationRows = repository.listOperations(context.mission.id);
    const approvalRows = approvals.listPublic(conversation.id);
    const targetBytes = existsSync(target) ? readFileSync(target) : null;
    const pass = result.exitCode === 0 && result.cancelled === false && responseRequests === 2
      && operationRows.length === 1 && operationRows[0]?.status === "COMPLETED"
      && approvalRows.length === 1 && approvalRows[0]?.status === "RESOLVED"
      && approvalRows[0]?.decision === "APPROVED" && approvalRows[0]?.responseState === "SENT"
      && targetBytes?.toString("utf8") === "approval-bridge-ok";
    const output = `${JSON.stringify({
      pass,
      codexVersion: runner.cliVersion,
      result,
      responseRequests,
      eventTypes: events.map(event => event.type),
      operations: operationRows.map(operation => ({ id: operation.id, status: operation.status,
        toolName: operation.toolName, codexItemId: object(operation.observedEffect ?? {}, "observed effect").codexItemId })),
      approvals: approvalRows.map(approval => ({ id: approval.id, status: approval.status,
        decision: approval.decision, responseState: approval.responseState })),
      target: targetBytes ? { size: targetBytes.byteLength,
        sha256: createHash("sha256").update(targetBytes).digest("hex").toUpperCase() } : null,
      formalLedgerTouched: false,
      falseSuccess: pass ? 0 : 1,
    }, null, 2)}\n`;
    if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
    process.stdout.write(output);
    if (!pass) process.exitCode = 2;
  } finally {
    unsubscribe();
    installPostToolRecoveryCoordinator(undefined);
    server.stop(true);
    database.close();
    // Windows can retain a short-lived handle after the pinned App Server exits.
    // Cleanup is best-effort and never changes the probe verdict; retained roots are isolated fixtures.
    try { rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
}

await main();

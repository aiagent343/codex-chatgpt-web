import { afterEach, expect, test } from "bun:test";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { createChatGptWebAdapter, chatGptNativeRelayRuns } from "../src/adapters/chatgpt-web/index";
import { encodeNativeToolRelayFrame } from "../src/adapters/chatgpt-web/native-relay-frame";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator, installPostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../src/types";

const cleanups: Array<() => void> = [];
afterEach(() => {
  chatGptNativeRelayRuns.clear();
  installPostToolRecoveryCoordinator(undefined);
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const database = new WorkbenchDatabase(":memory:");
  cleanups.push(() => database.close());
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository, { codexResumeAfterToolOutput: true });
  const conversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const context = coordinator.createTurnMission({ conversationId: conversation.id, title: "trace fixture",
    goal: "inspect isolated fixture", threadId: "thread-trace-fixture" });
  coordinator.bindAppServerTurn(context.mission.id, context.attempt.id, "thread-trace-fixture", "turn-trace-fixture");
  coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "trace-fixture");
  repository.bindAttemptRuntime(context.attempt.id, context.mission.fencingToken,
    { traceId: "nr-previous-tool", browserTurnId: "nr-previous-tool" });
  installPostToolRecoveryCoordinator(coordinator);
  return { database, repository, coordinator, context };
}
function request(outputs: unknown[] = []): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: { messages: [{ role: "user", content: "inspect isolated fixture", timestamp: 1 }],
      tools: [{ name: "fixture_tool", description: "isolated fixture", parameters: { type: "object" } }] },
    _rawBody: {
      model: "gpt-5.6-sol",
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({
        thread_id: "thread-trace-fixture", turn_id: "turn-trace-fixture",
      }) },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "inspect isolated fixture" }],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-trace-fixture" } }, ...outputs],
    },
  };
}
function mockBrowser(run: (turn: BrowserTurn) => Promise<string>) {
  const provider: CodexProviderConfig = { adapter: "chatgpt-web",
    baseUrl: "browser://trace-fixture-" + crypto.randomUUID(), chatgptWeb: { localToolsEnabled: false, proAvailable: true } };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const original = worker.run;
  worker.run = run;
  cleanups.push(() => { worker.run = original; });
  const adapter = createChatGptWebAdapter(provider);
  return async (parsed: CodexParsedRequest) => {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(parsed, { headers: new Headers() }, event => events.push(event));
    return events;
  };
}
function authError() {
  return new ChatGptWebAdapterError("ChatGPT authentication is required: the Temporary Chat page is signed out",
    { status: 401, errorType: "authentication_error", code: "chatgpt_authentication_required", retryable: false });
}

test("browser trace follows failed continuation and frame retry without replaying operations", async () => {
  const { repository, coordinator, context } = fixture();
  const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "prior-failed-read", toolName: "fixture_tool",
    safetyClass: "READ_ONLY", operationInput: { value: "isolated" },
    expectedEffect: { relayCallId: "already-failed-call" } }, context.mission.fencingToken);
  repository.transitionOperation(operation.id, "DISPATCHING", context.mission.fencingToken);
  repository.transitionOperation(operation.id, "DISPATCHED", context.mission.fencingToken);
  repository.transitionOperation(operation.id, "FAILED", context.mission.fencingToken,
    { output: { exitCode: 1, output: "original command failed" } });
  const beforeOperations = repository.listOperations(context.mission.id);
  const traces: string[] = [];
  const run = mockBrowser(async turn => {
    traces.push(turn.traceId);
    if (traces.length === 1) throw new ChatGptWebAdapterError("invalid JSON fixture", {
      status: 422, errorType: "invalid_request_error", code: "native_tool_presentation_invalid_json", retryable: false,
      metadata: { generationComplete: true, toolDispatched: false },
    });
    throw authError();
  });
  const parsed = request([{ type: "function_call_output", call_id: "already-failed-call", output: "original command failed" }]);
  const events = await run(parsed);
  expect(traces).toHaveLength(2);
  expect(traces[1]).toBe(traces[0] + "-frame-r1");
  expect(repository.listAttempts(context.mission.id)[0]).toMatchObject({
    traceId: traces[1], browserTurnId: traces[1], codexTurnId: "turn-trace-fixture",
    requestId: "app-server-approval:trace-fixture", status: "ACTIVE",
  });
  expect(events.at(-1)).toMatchObject({ type: "error", code: "chatgpt_authentication_required", retryable: false });
  expect(events.some(event => event.type === "tool_call_start")).toBe(false);
  expect(repository.listOperations(context.mission.id)).toEqual(beforeOperations);
  const attemptAfterFailure = repository.listAttempts(context.mission.id)[0];
  expect(await run(parsed)).toEqual(events);
  expect(traces).toHaveLength(2);
  expect(repository.listAttempts(context.mission.id)[0]).toEqual(attemptAfterFailure);
});

test("browser trace follows first explicitly bound request that fails before any tool", async () => {
  const { repository, context } = fixture();
  let trace = "";
  const run = mockBrowser(async turn => { trace = turn.traceId; throw authError(); });
  await run(request());
  expect(repository.listAttempts(context.mission.id)[0]).toMatchObject({ traceId: trace, browserTurnId: trace });
  expect(repository.listOperations(context.mission.id)).toHaveLength(0);
});

test("browser diagnostic identity follows a final answer without admitting a tool", async () => {
  const { repository, context } = fixture();
  let trace = "";
  const run = mockBrowser(async turn => {
    trace = turn.traceId;
    const prepared = await turn.prepare();
    try {
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)![1]!;
      return encodeNativeToolRelayFrame({ decision: "final", content: "isolated final" }, nonce);
    } finally { prepared.release(); }
  });
  const events = await run(request());
  expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
  expect(repository.listAttempts(context.mission.id)[0]).toMatchObject({ traceId: trace, browserTurnId: trace });
  expect(repository.listOperations(context.mission.id)).toHaveLength(0);
});

for (const invalid of ["missing-thread", "missing-turn", "wrong-thread", "wrong-turn", "unbound-turn", "terminal-attempt", "pause-requested", "paused", "foreign-lease"] as const) {
  test("browser diagnostic binding does not change " + invalid + " identity or ledger", () => {
    const { repository, coordinator, context } = fixture();
    const parsed = request();
    const raw = parsed._rawBody as { client_metadata: Record<string, string>; input: unknown[] };
    if (invalid === "missing-thread") raw.client_metadata = {};
    if (invalid === "missing-turn") {
      raw.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ thread_id: "thread-trace-fixture" });
      delete (raw.input[0] as Record<string, unknown>).internal_chat_message_metadata_passthrough;
    }
    if (invalid === "wrong-thread" || invalid === "wrong-turn") {
      raw.client_metadata["x-codex-turn-metadata"] = JSON.stringify({
        thread_id: invalid === "wrong-thread" ? "another-thread" : "thread-trace-fixture",
        turn_id: invalid === "wrong-turn" ? "another-turn" : "turn-trace-fixture",
      });
    }
    if (invalid === "unbound-turn") repository.database.sqlite.query("UPDATE mission_attempts SET codex_turn_id=NULL WHERE id=?").run(context.attempt.id);
    if (invalid === "terminal-attempt") repository.markAttemptFailure(context.attempt.id, "FAILED_RECOVERABLE",
      context.mission.fencingToken, { failureClass: "EXTERNAL_MODEL_CAPACITY", failureCode: "fixture", failureSummary: "fixture" });
    if (invalid === "paused" || invalid === "pause-requested") {
      repository.requestPause(context.mission.id, context.mission.fencingToken, "RUNNING", "fixture");
      if (invalid === "paused") repository.commitPause(context.mission.id, context.mission.fencingToken);
    }
    if (invalid === "foreign-lease") repository.database.sqlite.query(
      "UPDATE missions SET owner_instance_id=?,lease_expires_at=? WHERE id=?",
    ).run("another-owner", new Date(Date.now() + 60_000).toISOString(), context.mission.id);
    if (invalid === "foreign-lease") repository.database.sqlite.query(
      "UPDATE mission_thread_leases SET owner_instance_id=? WHERE mission_id=?",
    ).run("another-owner", context.mission.id);
    const before = repository.listAttempts(context.mission.id);
    coordinator.bindBrowserTurn(parsed, "nr-new-diagnostic");
    expect(repository.listAttempts(context.mission.id)).toEqual(before);
    expect(repository.listOperations(context.mission.id)).toHaveLength(0);
  });
}

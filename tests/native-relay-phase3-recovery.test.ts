import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { PHASE3_POST_TOOL_FAULT_ENV, resetPhase3PostToolFaultsForTest, takePhase3PostToolFault }
  from "../src/adapters/chatgpt-web/phase3-fault-injection";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptNativeRelayRuns, createChatGptWebAdapter } from "../src/adapters/chatgpt-web/index";
import { encodeNativeToolRelayFrame } from "../src/adapters/chatgpt-web/native-relay-frame";
import { WorkbenchDatabase } from "../src/workbench/database";
import { installPostToolRecoveryCoordinator, PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { classifyTerminalOperationOutcome } from "../src/workbench/mission/post-tool-recovery";
import { classifyMissionRuntimeFailure } from "../src/workbench/mission/failure-classification";
import { MissionRepository } from "../src/workbench/mission/repository";
import type { MissionOperationRecord } from "../src/workbench/mission/types";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../src/types";

const provider: CodexProviderConfig = {
  adapter: "chatgpt-web", baseUrl: "https://chatgpt.com",
  chatgptWeb: { localToolsEnabled: false, proAvailable: true },
};
const worker = ChatGptBrowserWorker.forProvider(provider);
const originalRun = (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run;
const roots: string[] = [];
const databases: WorkbenchDatabase[] = [];

afterEach(async () => {
  chatGptNativeRelayRuns.clear();
  installPostToolRecoveryCoordinator(undefined);
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  for (const database of databases.splice(0)) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { database.close(); break; } catch { await Bun.sleep(25); }
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function harness() {
  const root = mkdtempSync(join(tmpdir(), "cww-phase3-adapter-")); roots.push(root);
  const database = new WorkbenchDatabase(":memory:");
  databases.push(database);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository, { sleep: async () => {} });
  const context = coordinator.createTurnMission({ conversationId: conversation.id, title: "phase3", goal: "recover", threadId: "thread-phase3-adapter" });
  installPostToolRecoveryCoordinator(coordinator);
  return { database, repository, coordinator, context };
}

function request(input: unknown[], messages: CodexParsedRequest["context"]["messages"] = []): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: {
      messages,
      tools: [{ type: "function", name: "shell_command", description: "shell", parameters: {
        type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false,
      } }],
    },
    _rawBody: {
      model: "gpt-5.6-sol",
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread-phase3-adapter", turn_id: "turn-phase3-adapter" }) },
      input,
    },
  } as unknown as CodexParsedRequest;
}

const user = {
  type: "message", role: "user", content: [{ type: "input_text", text: "read then finish" }],
  internal_chat_message_metadata_passthrough: { turn_id: "turn-phase3-adapter" },
};

async function run(parsed: CodexParsedRequest): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  await createChatGptWebAdapter(provider).runTurn!(parsed, { headers: new Headers() }, event => events.push(event));
  return events;
}

function transient(kind: "stall" | "capacity" | "temporary" | "transport"): ChatGptWebAdapterError {
  if (kind === "stall") return new ChatGptWebAdapterError("stalled", {
    status: 504, errorType: "server_error", code: "chatgpt_browser_idle_timeout", retryable: true,
  });
  if (kind === "capacity") return new ChatGptWebAdapterError("Selected model is at capacity", {
    status: 503, errorType: "server_error", code: "chatgpt_model_at_capacity", retryable: true,
  });
  if (kind === "transport") return new ChatGptWebAdapterError("browser page crashed", {
    status: 502, errorType: "server_error", code: "chatgpt_browser_transport_error", retryable: true,
  });
  return new ChatGptWebAdapterError("ChatGPT ended the turn with 'Something went wrong'. Retry the turn.", {
    status: 502, errorType: "server_error", code: "chatgpt_transient_generation_error", retryable: true,
  });
}

describe("Phase 3 native relay post-tool recovery", () => {
  test("acceptance fault injection is explicitly gated and fires once per Mission", () => {
    const previous = process.env[PHASE3_POST_TOOL_FAULT_ENV];
    try {
      resetPhase3PostToolFaultsForTest();
      delete process.env[PHASE3_POST_TOOL_FAULT_ENV];
      expect(takePhase3PostToolFault("mission-off")).toBeNull();
      for (const fault of ["stall", "capacity", "transport_disconnect", "page_crash"] as const) {
        process.env[PHASE3_POST_TOOL_FAULT_ENV] = fault;
        const first = takePhase3PostToolFault(`mission-${fault}`);
        expect(first).toBeInstanceOf(ChatGptWebAdapterError);
        expect(takePhase3PostToolFault(`mission-${fault}`)).toBeNull();
      }
    } finally {
      if (previous === undefined) delete process.env[PHASE3_POST_TOOL_FAULT_ENV];
      else process.env[PHASE3_POST_TOOL_FAULT_ENV] = previous;
      resetPhase3PostToolFaultsForTest();
    }
  });
  for (const failure of ["stall", "capacity", "temporary", "transport"] as const) {
    test(`completed tool survives ${failure} and only its continuation gets a new BrowserTurn`, async () => {
      const { database, repository, context } = harness();
      let physicalTurns = 0;
      let continuationTurns = 0;
      const traces: string[] = [];
      (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
        physicalTurns += 1;
        traces.push(turn.traceId);
        const prepared = await turn.prepare();
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw new Error("nonce missing");
        if (prepared.text.includes('"role":"tool_result"') || prepared.text.includes("post_tool_continuation_recovery")) {
          continuationTurns += 1;
          if (continuationTurns === 1) throw transient(failure);
          expect(prepared.text).toContain("post_tool_continuation_recovery");
          return encodeNativeToolRelayFrame({ decision: "final", content: `recovered-${failure}` }, nonce);
        }
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }] }, nonce);
      };

      const first = await run(request([user]));
      const call = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
      expect(call.id).toBeTruthy();
      const continued = request([user, { type: "function_call_output", call_id: call.id, output: "Tuesday" }], [{
        role: "toolResult", toolCallId: call.id, toolName: "shell_command", isError: false,
        content: [{ type: "text", text: "Tuesday" }],
        timestamp: Date.now(),
      }]);
      const final = await run(continued);
      expect(final.find(event => event.type === "text_delta")).toMatchObject({ text: `recovered-${failure}` });
      expect(continuationTurns).toBe(2);
      expect(physicalTurns).toBe(3);
      expect(traces.at(-1)).toContain("post-tool-r1");
      const operations = repository.listOperations(context.mission.id);
      expect(operations).toHaveLength(1);
      expect(operations[0]?.status).toBe("COMPLETED");
      const checkpoints = database.sqlite.query("SELECT state_json FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence")
        .all(context.mission.id) as Array<{ state_json: string }>;
      const missionEvents = checkpoints.map(row => JSON.parse(row.state_json).missionEvent).filter(Boolean);
      expect(missionEvents).toContain("POST_TOOL_RECOVERY_STARTED");
      expect(missionEvents).toContain("POST_TOOL_RECOVERY_SUCCEEDED");
    });
  }

  test("duplicate Browser decision cannot redispatch a completed side effect", async () => {
    const { database, coordinator, context } = harness();
    const parsed = request([user]);
    const tool = { callId: "call-side-effect", wireName: "shell_command", freeform: false, arguments: { command: "Set-Content phase3.txt once" } };
    const batch = coordinator.prepareToolBatch(parsed, [tool], "browser-one")!;
    coordinator.markBatchDispatched(batch);
    coordinator.completeTool(context.mission.id, "Set-Content phase3.txt once", { output: "written", exitCode: 0 });
    const replay = coordinator.prepareToolBatch(parsed, [{ ...tool, callId: "call-duplicate" }], "browser-two")!;
    expect(replay.operations).toHaveLength(0);
    expect(replay.replayedCompleted).toHaveLength(1);
    database.close();
  });

  test("completed operation duplicate is reconciled from SQLite output without a second tool dispatch", async () => {
    const { database, repository, context } = harness();
    let browserTurns = 0;
    let reconciliationPrompts = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      if (prepared.text.includes("completed_operation_reconciliation")) {
        reconciliationPrompts += 1;
        expect(prepared.text).toContain("authoritative terminal result");
        expect(prepared.text).toContain("written-once");
        return encodeNativeToolRelayFrame({ decision: "final", content: "reconciled-final" }, nonce);
      }
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "shell_command", arguments: { command: "Set-Content phase3-reconcile.txt written-once" },
      }] }, nonce);
    };

    const first = await run(request([user]));
    const firstCalls = first.filter(event => event.type === "tool_call_start");
    expect(firstCalls).toHaveLength(1);
    const call = firstCalls[0] as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const continuation = request([user, {
      type: "function_call_output", call_id: call.id, output: "written-once",
    }], [{ role: "toolResult", toolCallId: call.id, toolName: "shell_command", isError: false,
      content: [{ type: "text", text: "written-once" }], timestamp: Date.now() }]);
    const final = await run(continuation);

    expect(final.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(final.find(event => event.type === "text_delta")).toMatchObject({ text: "reconciled-final" });
    expect(final.some(event => event.type === "error")).toBe(false);
    expect(browserTurns).toBe(3);
    expect(reconciliationPrompts).toBe(1);
    const operations = repository.listOperations(context.mission.id);
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ status: "COMPLETED", toolName: "shell_command" });
    const dispatched = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND operation_id=? AND event_type='TOOL_DISPATCHED'`)
      .get(context.mission.id, operations[0]!.id) as { count: number };
    expect(dispatched.count).toBe(1);
    const reconciled = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND state_json LIKE '%COMPLETED_OPERATION_RECONCILED%'`)
      .get(context.mission.id) as { count: number };
    expect(reconciled.count).toBe(1);
    database.close();
  });

  test("a distinct operation after completed reconciliation is dispatched normally", async () => {
    const { database, repository, context } = harness();
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      const command = prepared.text.includes("completed_operation_reconciliation")
        ? "Get-Content phase3-distinct.txt"
        : "Set-Content phase3-distinct.txt once";
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "shell_command", arguments: { command },
      }] }, nonce);
    };
    const first = await run(request([user]));
    const call = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const continued = await run(request([user, {
      type: "function_call_output", call_id: call.id, output: "once",
    }], [{ role: "toolResult", toolCallId: call.id, toolName: "shell_command", isError: false,
      content: [{ type: "text", text: "once" }], timestamp: Date.now() }]));
    const distinct = continued.filter(event => event.type === "tool_call_start") as Array<Extract<AdapterEvent, { type: "tool_call_start" }>>;
    expect(distinct).toHaveLength(1);
    expect(distinct[0]?.name).toBe("shell_command");
    expect(browserTurns).toBe(3);
    expect(repository.listOperations(context.mission.id)).toHaveLength(2);
    database.close();
  });

  test("completed-operation reconciliation is bounded and returns structured diagnostics", async () => {
    const { database, repository, context } = harness();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "shell_command", arguments: { command: "Set-Content phase3-bounded.txt once" },
      }] }, nonce);
    };
    const first = await run(request([user]));
    const call = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const exhausted = await run(request([user, {
      type: "function_call_output", call_id: call.id, output: "once",
    }], [{ role: "toolResult", toolCallId: call.id, toolName: "shell_command", isError: false,
      content: [{ type: "text", text: "once" }], timestamp: Date.now() }]));
    expect(exhausted.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(exhausted.find(event => event.type === "error")).toMatchObject({
      code: "completed_operation_reconciliation_exhausted",
      retryable: false,
      metadata: { attempts: 3 },
    });
    expect(repository.listOperations(context.mission.id)).toHaveLength(1);
    database.close();
  });

  test("failed concatenated path replans from bounded prior successful parent-list evidence", async () => {
    const { database, repository, coordinator, context } = harness();
    const parentCommand = "Get-ChildItem -Force -LiteralPath 'C:\\test\\Parent'";
    const wrongCommand = "Get-ChildItem -Force -LiteralPath 'C:\\test\\ParentChild'";
    const correctedCommand = "Get-ChildItem -Force -LiteralPath 'C:\\test\\Parent\\Child'";
    const parentOutput = ["Exit code: 0", "Directory: C:\\test\\Parent",
      ...Array.from({ length: 2_000 }, (_, index) => `irrelevant-parent-entry-${index}`),
      "d----- Child"].join("\r\n");
    const failureOutput = [
      "Exit code: 1",
      "Get-ChildItem : Cannot find path 'C:\\test\\ParentChild' because it does not exist.",
      "FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetChildItemCommand",
    ].join("\r\n");
    const parsed = request([user]);
    const parentBatch = coordinator.prepareToolBatch(parsed, [{
      callId: "call-parent-list", wireName: "shell_command", freeform: false,
      arguments: { command: parentCommand },
    }], "browser-parent")!;
    coordinator.markBatchDispatched(parentBatch);
    coordinator.completeTool(context.mission.id, parentCommand, { output: parentOutput, exitCode: 0 });

    let replanPrompts = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      if (prepared.text.includes("<task_level_failure_context>")) {
        replanPrompts += 1;
        const priorityContext = /<task_level_failure_context>\n([\s\S]*?)\n<\/task_level_failure_context>/.exec(prepared.text)?.[1];
        expect(priorityContext).toBeTruthy();
        expect(priorityContext!.length).toBeLessThan(6_000);
        expect(priorityContext).not.toContain("irrelevant-parent-entry-100");
        expect(prepared.text).toStartWith("<mission_reconciliation_priority>");
        expect(prepared.text.indexOf("relevantPriorSuccessfulOperations"))
          .toBeLessThan(prepared.text.indexOf("<codex_context_json>"));
        expect(prepared.text).toContain('"failedCommand":"Get-ChildItem -Force -LiteralPath \'C:\\\\test\\\\ParentChild\'"');
        expect(prepared.text).toContain('"failedCanonicalIdentity"');
        expect(prepared.text).toContain('"exitCode":1');
        expect(prepared.text).toContain("PathNotFound");
        expect(prepared.text).toContain('"command":"Get-ChildItem -Force -LiteralPath \'C:\\\\test\\\\Parent\'"');
        expect(prepared.text).toContain("d----- Child");
        expect(prepared.text).toContain("successful_output_contains_failed_path_tail");
        expect(prepared.text).toContain("THIS_EXACT_OPERATION_ALREADY_FAILED");
        expect(prepared.text).toContain("<task_level_replan_output_gate>");
        expect(prepared.text).toContain("REPLAN_ATTEMPT=1");
        expect(prepared.text).toContain("preserve a real path boundary");
        expect(prepared.text).toContain("OUTPUT_IDENTITY_MUST_DIFFER_FROM_FAILED_CANONICAL_IDENTITY=true");
        expect(prepared.text.trimEnd()).toEndWith("</task_level_replan_output_gate>");
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
          name: "shell_command", arguments: { command: correctedCommand },
        }] }, nonce);
      }
      if (prepared.text.includes("corrected-path-evidence")) {
        return encodeNativeToolRelayFrame({ decision: "final", content: "prior-evidence-self-correction-final" }, nonce);
      }
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "shell_command", arguments: { command: wrongCommand },
      }] }, nonce);
    };

    const first = await run(parsed);
    const failedCall = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const corrected = await run(request([user, {
      type: "function_call_output", call_id: failedCall.id, output: failureOutput,
    }], [{ role: "toolResult", toolCallId: failedCall.id, toolName: "shell_command", isError: true,
      content: [{ type: "text", text: failureOutput }], timestamp: Date.now() }]));
    const correctedCall = corrected.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(correctedCall).toBeTruthy();
    expect(replanPrompts).toBe(1);
    const final = await run(request([user,
      { type: "function_call_output", call_id: failedCall.id, output: failureOutput },
      { type: "function_call_output", call_id: correctedCall.id, output: "Exit code: 0\r\ncorrected-path-evidence" },
    ], [
      { role: "toolResult", toolCallId: failedCall.id, toolName: "shell_command", isError: true,
        content: [{ type: "text", text: failureOutput }], timestamp: Date.now() },
      { role: "toolResult", toolCallId: correctedCall.id, toolName: "shell_command", isError: false,
        content: [{ type: "text", text: "Exit code: 0\r\ncorrected-path-evidence" }], timestamp: Date.now() },
    ]));
    expect(final.find(event => event.type === "text_delta")).toMatchObject({ text: "prior-evidence-self-correction-final" });
    const operations = repository.listOperations(context.mission.id);
    expect(operations).toHaveLength(3);
    expect(operations.map(operation => operation.input)).toEqual([
      { command: parentCommand }, { command: wrongCommand }, { command: correctedCommand },
    ]);
    const failedDispatches = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND operation_id=? AND event_type='TOOL_DISPATCHED'`)
      .get(context.mission.id, operations[1]!.id) as { count: number };
    expect(failedDispatches.count).toBe(1);
    const reconciliation = database.sqlite.query(`SELECT state_json FROM mission_checkpoints
      WHERE mission_id=? AND state_json LIKE '%COMPLETED_OPERATION_RECONCILED%' ORDER BY sequence DESC LIMIT 1`)
      .get(context.mission.id) as { state_json: string };
    const reconciliationState = JSON.parse(reconciliation.state_json);
    expect(reconciliationState.relevantPriorSuccessfulOperations).toEqual([expect.objectContaining({
      operationId: operations[0]!.id,
      relevanceReasons: expect.arrayContaining(["successful_output_contains_failed_path_tail"]),
    })]);
    database.close();
  });

  test("ordinary failed shell output forces a different semantic plan without redispatching the failed operation", async () => {
    const { database, repository, context } = harness();
    const wrongCommand = "Get-ChildItem -LiteralPath 'C:\\missing\\JdCloudRemotePro_v5_9_fixed_v6213.jdcloud_remote_pro_data'";
    const correctedCommand = "Get-ChildItem -LiteralPath 'C:\\missing' -Force";
    const failureOutput = [
      "Exit code: 1",
      "Get-ChildItem : Cannot find path 'C:\\missing\\JdCloudRemotePro_v5_9_fixed_v6213.jdcloud_remote_pro_data' because it does not exist.",
      "CategoryInfo : ObjectNotFound: (C:\\missing:String) [Get-ChildItem], ItemNotFoundException",
      "FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetChildItemCommand",
    ].join("\r\n");
    let browserTurns = 0;
    let replanPrompts = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      if (prepared.text.includes("completed_operation_reconciliation")) {
        replanPrompts += 1;
        expect(prepared.text).toStartWith("<mission_reconciliation_priority>");
        expect(prepared.text).toContain("THIS IS A CONTINUATION AFTER REAL TOOL EXECUTION");
        expect(prepared.text).toContain("is FORBIDDEN in this response");
        expect(prepared.text).toContain("CLASSIFICATION: TASK_LEVEL_TOOL_FAILURE");
        expect(prepared.text).toContain("PREVIOUS_ATTEMPT_FAILED");
        expect(prepared.text).toContain("DO_NOT_REPEAT_IDENTICAL_OPERATION");
        expect(prepared.text).toContain("REPLAN_REQUIRED");
        expect(prepared.text).toContain("THIS_OPERATION_ALREADY_FAILED");
        expect(prepared.text).toContain("USE_A_DIFFERENT_APPROACH");
        expect(prepared.text).toContain("first command has already been satisfied");
        expect(prepared.text).toContain("recentTerminalOperations");
        expect(prepared.text).toContain("JdCloudRemotePro_v5_9_fixed_v6213.jdcloud_remote_pro_data");
        expect(prepared.text).toContain("PathNotFound");
        if (prepared.text.includes("corrected-directory-read")) {
          expect(prepared.text).toContain('"outcome":"TOOL_SUCCESS"');
          expect(prepared.text).toContain(correctedCommand.replaceAll("\\", "\\\\"));
          return encodeNativeToolRelayFrame({ decision: "final", content: "self-corrected-final" }, nonce);
        }
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
          name: "shell_command", arguments: { command: correctedCommand },
        }] }, nonce);
      }
      if (prepared.text.includes("corrected-directory-read")) {
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
          name: "shell_command", arguments: { command: wrongCommand },
        }] }, nonce);
      }
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "shell_command", arguments: { command: wrongCommand },
      }] }, nonce);
    };

    const first = await run(request([user]));
    const failedCall = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const corrected = await run(request([user, {
      type: "function_call_output", call_id: failedCall.id, output: failureOutput,
    }], [{ role: "toolResult", toolCallId: failedCall.id, toolName: "shell_command", isError: true,
      content: [{ type: "text", text: failureOutput }], timestamp: Date.now() }]));
    const correctedCall = corrected.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(correctedCall).toBeTruthy();
    expect(replanPrompts).toBe(1);
    expect(browserTurns).toBe(3);

    const operations = repository.listOperations(context.mission.id);
    expect(operations).toHaveLength(2);
    expect(operations[0]).toMatchObject({ status: "COMPLETED", input: { command: wrongCommand } });
    expect(operations[1]).toMatchObject({ status: "DISPATCHED", input: { command: correctedCommand } });
    const failedDispatches = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND operation_id=? AND event_type='TOOL_DISPATCHED'`)
      .get(context.mission.id, operations[0]!.id) as { count: number };
    expect(failedDispatches.count).toBe(1);
    expect(repository.listAttempts(context.mission.id)).toHaveLength(1);

    const final = await run(request([user,
      { type: "function_call_output", call_id: failedCall.id, output: failureOutput },
      { type: "function_call_output", call_id: correctedCall.id, output: "Exit code: 0\r\ncorrected-directory-read" },
    ], [
      { role: "toolResult", toolCallId: failedCall.id, toolName: "shell_command", isError: true,
        content: [{ type: "text", text: failureOutput }], timestamp: Date.now() },
      { role: "toolResult", toolCallId: correctedCall.id, toolName: "shell_command", isError: false,
        content: [{ type: "text", text: "Exit code: 0\r\ncorrected-directory-read" }], timestamp: Date.now() },
    ]));
    expect(final.find(event => event.type === "text_delta")).toMatchObject({ text: "self-corrected-final" });
    expect(final.some(event => event.type === "error")).toBe(false);
    expect(replanPrompts).toBe(2);
    expect(browserTurns).toBe(5);
    database.close();
  });

  test("repeated identical task-level failure is bounded into WAITING_USER without component recovery", async () => {
    const { database, repository, context } = harness();
    const command = "Get-Date -NonexistentParameter";
    const failureOutput = "Exit code: 1\r\nParameterBindingException: A parameter cannot be found that matches parameter name 'NonexistentParameter'.";
    let browserTurns = 0;
    const replanPromptAttempts: string[] = [];
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      if (prepared.text.includes("<task_level_replan_output_gate>")) {
        replanPromptAttempts.push(prepared.text);
        expect(prepared.text.trimEnd()).toEndWith("</task_level_replan_output_gate>");
      }
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "shell_command", arguments: { command },
      }] }, nonce);
    };
    const first = await run(request([user]));
    const call = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const exhausted = await run(request([user, {
      type: "function_call_output", call_id: call.id, output: failureOutput,
    }], [{ role: "toolResult", toolCallId: call.id, toolName: "shell_command", isError: true,
      content: [{ type: "text", text: failureOutput }], timestamp: Date.now() }]));
    expect(exhausted.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(exhausted.find(event => event.type === "error")).toMatchObject({
      code: "task_level_tool_failure_replan_exhausted",
      status: 409,
      retryable: false,
      metadata: {
        classification: "TASK_LEVEL_TOOL_FAILURE",
        recommendedAction: "WAITING_USER",
        attempts: 3,
      },
    });
    expect(browserTurns).toBe(4);
    expect(replanPromptAttempts).toHaveLength(2);
    expect(replanPromptAttempts[0]).toContain("REPLAN_ATTEMPT=1");
    expect(replanPromptAttempts[0]).not.toContain("THE PREVIOUS REPLAN RESPONSE VIOLATED THE GATE");
    expect(replanPromptAttempts[1]).toContain("REPLAN_ATTEMPT=2");
    expect(replanPromptAttempts[1]).toContain("THE PREVIOUS REPLAN RESPONSE VIOLATED THE GATE");
    expect(repository.getMission(context.mission.id)?.status).toBe("WAITING_USER");
    expect(repository.listSteps(context.mission.id).find(step => step.id === context.step.id)?.status).toBe("WAITING_USER");
    expect(repository.listAttempts(context.mission.id)).toHaveLength(1);
    const operation = repository.listOperations(context.mission.id)[0]!;
    const dispatches = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND operation_id=? AND event_type='TOOL_DISPATCHED'`)
      .get(context.mission.id, operation.id) as { count: number };
    expect(dispatches.count).toBe(1);
    const exhaustedCheckpoint = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND state_json LIKE '%TASK_LEVEL_TOOL_REPLAN_EXHAUSTED%'`)
      .get(context.mission.id) as { count: number };
    expect(exhaustedCheckpoint.count).toBe(1);
    database.close();
  });

  test("task-level failure classification covers ordinary shell failures and preserves the recovery hierarchy", () => {
    const cases = [
      "Exit code: 1\r\nPathNotFound: Cannot find path C:\\missing",
      "Exit code: 1\r\nParameterBindingException: invalid parameter",
      "Process exited with code 2\r\nItemNotFoundException: missing file",
      "Exit code: 1\r\nCommandNotFoundException: Get-Dat is not recognized",
      "Exit code: 1\r\nGet-Content: C:\\project\\wrong-file.txt does not exist",
    ];
    for (const output of cases) {
      expect(classifyTerminalOperationOutcome({
        status: "COMPLETED", output: { output },
      } as MissionOperationRecord)).toMatchObject({ outcome: "TASK_LEVEL_TOOL_FAILURE" });
    }
    expect(classifyTerminalOperationOutcome({
      status: "COMPLETED", output: { output: "Process exited with code 0\r\nok" },
    } as MissionOperationRecord)).toMatchObject({ outcome: "TOOL_SUCCESS", exitCode: 0 });

    expect(classifyMissionRuntimeFailure(new ChatGptWebAdapterError("ordinary failure", {
      status: 409, errorType: "invalid_request_error", code: "task_level_tool_failure_replan_exhausted", retryable: false,
    })).layer).toBe("TASK_LEVEL_TOOL_FAILURE");
    expect(classifyMissionRuntimeFailure(new ChatGptWebAdapterError("page crashed", {
      status: 502, errorType: "server_error", code: "chatgpt_browser_transport_error", retryable: true,
    })).layer).toBe("BROWSER_COMPONENT_FAILURE");
    expect(classifyMissionRuntimeFailure(new Error("provider health check failed")).layer).toBe("PROVIDER_COMPONENT_FAILURE");
    expect(classifyMissionRuntimeFailure(new Error("codex child exited with code 1")).layer).toBe("CODEX_CHILD_FAILURE");
    expect(classifyMissionRuntimeFailure(new Error("process pid 99 crashed")).layer).toBe("PROCESS_FAILURE");
    expect(classifyMissionRuntimeFailure(new Error("unsafe write state could not be confirmed")).layer)
      .toBe("UNKNOWN_NON_IDEMPOTENT_STATE");
  });

  test("completed tool pause checkpoint stops Browser continuation and next dispatch", async () => {
    const { database, repository, context } = harness();
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "shell_command", arguments: { command: browserTurns === 1 ? "Start-Sleep -Seconds 5" : "Get-Content phase6.txt" },
      }] }, nonce);
    };
    const first = await run(request([user]));
    const call = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    repository.requestPause(context.mission.id, context.mission.fencingToken, "RUNNING");
    const paused = await run(request([user, {
      type: "function_call_output", call_id: call.id, output: "Process exited with code 0",
    }], [{ role: "toolResult", toolCallId: call.id, toolName: "shell_command", isError: false,
      content: [{ type: "text", text: "Process exited with code 0" }], timestamp: Date.now() }]));
    expect(paused.find(event => event.type === "error")).toMatchObject({ code: "mission_paused" });
    expect(browserTurns).toBe(1);
    expect(repository.listOperations(context.mission.id)).toHaveLength(1);
    expect(repository.getMissionControl(context.mission.id)).toMatchObject({ paused: true, pauseRequested: false });
    database.close();
  });
});

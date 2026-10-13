import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { PHASE3_POST_TOOL_FAULT_ENV, resetPhase3PostToolFaultsForTest, takePhase3PostToolFault }
  from "../src/adapters/chatgpt-web/phase3-fault-injection";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptNativeRelayRuns, createChatGptWebAdapter } from "../src/adapters/chatgpt-web/index";
import { encodeNativeToolRelayFrame } from "../src/adapters/chatgpt-web/native-relay-frame";
import { PowerShellSyntaxValidatorUnavailableError } from "../src/adapters/chatgpt-web/powershell-syntax";
import { parseCodexAgentLoopHandoff } from "../src/workbench/mission/agent-loop-handoff";
import { WorkbenchDatabase } from "../src/workbench/database";
import { installPostToolRecoveryCoordinator, PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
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

function harness(codexResumeAfterToolOutput = false) {
  const root = mkdtempSync(join(tmpdir(), "cww-phase3-adapter-")); roots.push(root);
  const database = new WorkbenchDatabase(":memory:");
  databases.push(database);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository, {
    sleep: async () => {},
    codexResumeAfterToolOutput,
  });
  const context = coordinator.createTurnMission({ conversationId: conversation.id, title: "phase3", goal: "recover", threadId: "thread-phase3-adapter" });
  installPostToolRecoveryCoordinator(coordinator);
  return { root, database, repository, coordinator, context };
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

function patchRequest(input: unknown[]): CodexParsedRequest {
  const parsed = request(input);
  parsed.context.tools = [{ name: "apply_patch", description: "Patch files",
    parameters: {}, freeform: true }];
  return parsed;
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
  const windowsPowerShellTest = process.platform === "win32" ? test : test.skip;
  const WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS = 30_000;

  windowsPowerShellTest("syntax strategy change continues the same durable Mission without redispatching its completed operation", async () => {
    const { repository, context } = harness();
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns++;
      const prepared = await turn.prepare();
      try {
        const nonce = prepared.text.match(/\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/)![1]!;
        if (browserTurns >= 2 && browserTurns <= 5) {
          expect(prepared.text).toContain("FIRST_READ_CONFIRMED");
          expect(repository.listOperations(context.mission.id)).toMatchObject([{ status: "COMPLETED" }]);
        }
        if (browserTurns === 2) throw new ChatGptWebAdapterError("presentation rejected", {
          code: "native_tool_presentation_unprotected", status: 422, errorType: "invalid_request_error", retryable: false,
          metadata: { generationComplete: true, toolDispatched: false },
        });
        if (browserTurns === 5) expect(prepared.text).toContain("native_relay_powershell_strategy_change");
        return encodeNativeToolRelayFrame(browserTurns === 6
          ? { decision: "final", content: "Both read results confirmed; no writes performed." }
          : { decision: "tool_call", calls: [{ name: "shell_command", arguments: { command: browserTurns === 1
            ? "Get-Date -Format o" : browserTurns === 5 ? "Get-Date -Format yyyy" : '$broken="unclosed' } }] }, nonce);
      } finally { prepared.release(); }
    };
    const first = await run(request([user]));
    const call1 = first.find(e => e.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const output1 = { type: "function_call_output", call_id: call1.id, output: "FIRST_READ_CONFIRMED" };
    const message1 = { role: "toolResult" as const, toolCallId: call1.id, toolName: "shell_command", isError: false,
      content: [{ type: "text" as const, text: "FIRST_READ_CONFIRMED" }], timestamp: 1 };
    const continuation = request([user, output1], [message1]);
    const next = await run(continuation);
    const call2 = next.find(e => e.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(call2.id).not.toBe(call1.id);
    expect(next.filter(e => e.type === "tool_call_start")).toHaveLength(1);
    expect(await run(continuation)).toEqual(next);
    expect(browserTurns).toBe(5);
    expect(repository.listOperations(context.mission.id)).toHaveLength(2);
    const final = await run(request([user, output1, { type: "function_call_output", call_id: call2.id, output: "SECOND_READ_CONFIRMED" }],
      [message1, { ...message1, toolCallId: call2.id, content: [{ type: "text", text: "SECOND_READ_CONFIRMED" }] }]));
    expect(final.find(e => e.type === "text_delta")).toMatchObject({ text: "Both read results confirmed; no writes performed." });
    expect(repository.listOperations(context.mission.id).map(o => o.status)).toEqual(["COMPLETED", "COMPLETED"]);
    expect(repository.getMission(context.mission.id)?.id).toBe(context.mission.id);
    expect(browserTurns).toBe(6);
  }, WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS);

  windowsPowerShellTest("invalid PowerShell creates zero durable Operations before corrected dispatch", async () => {
    const { repository, context } = harness();
    let browserTurns = 0;
    const invalidCommand = "[$p='.\\attachment.txt'; Get-Content -LiteralPath $p";
    const validCommand = "$p='.\\attachment.txt'; Get-Content -LiteralPath $p";
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      if (browserTurns === 2) expect(repository.listOperations(context.mission.id)).toHaveLength(0);
      const prepared = await turn.prepare();
      try {
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw new Error("nonce missing");
        return encodeNativeToolRelayFrame({
          decision: "tool_call",
          calls: [{ name: "shell_command", arguments: {
            command: browserTurns === 1 ? invalidCommand : validCommand,
          } }],
        }, nonce);
      } finally { prepared.release(); }
    };

    const events = await run(request([user]));
    expect(browserTurns).toBe(2);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(repository.listOperations(context.mission.id)).toHaveLength(1);
    expect(repository.listOperations(context.mission.id)[0]).toMatchObject({
      status: "DISPATCHED",
      toolName: "shell_command",
      input: { command: validCommand },
    });
  }, WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS);

  test("awaits an asynchronous PowerShell validator before durable prepare and dispatch", async () => {
    const { repository, context } = harness();
    let releaseValidation!: () => void;
    let markValidationStarted!: () => void;
    const validationGate = new Promise<void>(resolve => { releaseValidation = resolve; });
    const validationStarted = new Promise<void>(resolve => { markValidationStarted = resolve; });
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      const prepared = await turn.prepare();
      try {
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw new Error("nonce missing");
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
          name: "shell_command", arguments: { command: "Get-Content -LiteralPath '.\\async-fixture.txt'" },
        }] }, nonce);
      } finally { prepared.release(); }
    };
    const events: AdapterEvent[] = [];
    const turn = createChatGptWebAdapter(provider, {
      validatePowerShellSyntax: async () => {
        markValidationStarted();
        await validationGate;
      },
    }).runTurn!(request([user]), { headers: new Headers() }, event => events.push(event));

    await validationStarted;
    expect(repository.listOperations(context.mission.id)).toHaveLength(0);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(0);

    releaseValidation();
    await turn;
    expect(repository.listOperations(context.mission.id)).toHaveLength(1);
    expect(repository.listOperations(context.mission.id)[0]?.status).toBe("DISPATCHED");
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
  });

  test("an asynchronous PowerShell validator rejection fails closed before durable prepare", async () => {
    const { repository, context } = harness();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      const prepared = await turn.prepare();
      try {
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw new Error("nonce missing");
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
          name: "shell_command", arguments: { command: "Get-Date" },
        }] }, nonce);
      } finally { prepared.release(); }
    };
    const events: AdapterEvent[] = [];
    await createChatGptWebAdapter(provider, {
      validatePowerShellSyntax: async () => {
        await Promise.resolve();
        throw new PowerShellSyntaxValidatorUnavailableError({
          reason: "parser_unavailable", toolName: "shell_command", commandSha256: "c".repeat(64),
        });
      },
    }).runTurn!(request([user]), { headers: new Headers() }, event => events.push(event));

    expect(repository.listOperations(context.mission.id)).toHaveLength(0);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(events.find(event => event.type === "error")).toMatchObject({
      code: "native_tool_relay_pre_dispatch_validator_unavailable",
      metadata: { toolDispatched: false },
    });
  });

  test.each([false, true])("bounded operation-only activity yields before another BrowserTurn (App Server: %s)", async appServer => {
    const { repository, coordinator, context } = harness(appServer);
    if (appServer) coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "bounded-loop");
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async () => {
      browserTurns += 1;
      throw new Error("BrowserTurn must not be created at the structural operation budget boundary");
    };
    for (let index = 1; index <= 7; index += 1) {
      const callId = `operation-budget-${index}`;
      const batch = coordinator.prepareToolBatch(request([user]), [{ callId, wireName: "shell_command",
        freeform: false, arguments: { command: `Get-Content fixture-${index}.txt` } }], `browser-${index}`)!;
      coordinator.markBatchDispatched(batch);
      const persisted = coordinator.persistToolOutputs(request([user,
        { type: "function_call_output", call_id: callId, output: `result-${index}` }]))!;
      expect(persisted.operationBudget.shouldYield).toBe(false);
    }
    const finalCallId = "operation-budget-8";
    const finalBatch = coordinator.prepareToolBatch(request([user]), [{ callId: finalCallId,
      wireName: "shell_command", freeform: false,
      arguments: { command: "Get-Content fixture-8.txt" } }], "browser-8")!;
    coordinator.markBatchDispatched(finalBatch);

    const events = await run(request([user,
      { type: "function_call_output", call_id: finalCallId, output: "result-8" }]));
    const handoffText = events.find(event => event.type === "text_delta");
    expect(handoffText?.type === "text_delta" ? parseCodexAgentLoopHandoff(handoffText.text) : null)
      .toMatchObject({ kind: "STRUCTURAL_LIVENESS_YIELD", missionId: context.mission.id });
    expect(browserTurns).toBe(0);
    expect(repository.listOperations(context.mission.id)).toHaveLength(8);
    expect(repository.listOperations(context.mission.id).every(operation => operation.status === "COMPLETED")).toBe(true);
    expect(repository.listCheckpoints(context.mission.id)
      .filter(checkpoint => checkpoint.eventType === "TOOL_DISPATCHED")).toHaveLength(8);
  });

  test("formal runtime ends the first Codex WORK Turn after durable tool output without a second BrowserTurn", async () => {
    const { repository, coordinator, context } = harness(true);
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async () => {
      browserTurns += 1;
      throw new Error("post-tool continuation must cross the exec-resume stable barrier");
    };
    const callId = "codex-resume-boundary";
    const batch = coordinator.prepareToolBatch(request([user]), [{ callId, wireName: "shell_command",
      freeform: false, arguments: { command: "Get-Content fixture.txt" } }], "browser-round-1")!;
    coordinator.markBatchDispatched(batch);

    const events = await run(request([user,
      { type: "function_call_output", call_id: callId, output: "durable-result" }]));
    const handoffText = events.find(event => event.type === "text_delta");
    expect(handoffText?.type === "text_delta" ? parseCodexAgentLoopHandoff(handoffText.text) : null)
      .toMatchObject({
        kind: "COMPLETED_OPERATION_RECONCILIATION",
        missionId: context.mission.id,
        operationIds: [batch.operations[0]!.id],
      });
    expect(browserTurns).toBe(0);
    expect(repository.listOperations(context.mission.id)).toMatchObject([{ status: "COMPLETED" }]);
  });

  test("App Server keeps consecutive internal plan results in the native tool loop despite legacy resume policy", async () => {
    const { repository, coordinator, context } = harness(true);
    coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "native-plan-loop");
    coordinator.bindAppServerTurn(context.mission.id, context.attempt.id,
      "thread-phase3-adapter", "turn-phase3-adapter");
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      try {
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw new Error("nonce missing");
        if (browserTurns > 1) expect(prepared.text).toContain("Plan updated");
        return encodeNativeToolRelayFrame(browserTurns <= 2
          ? { decision: "tool_call", calls: [{ name: "update_plan", arguments: {
            plan: [{ step: "Inspect isolated fixture", status: browserTurns === 1 ? "in_progress" : "completed" }],
          } }] }
          : { decision: "final", content: "Native plan loop finished" }, nonce);
      } finally { prepared.release(); }
    };
    const input: unknown[] = [user];
    const messages: CodexParsedRequest["context"]["messages"] = [];
    const planRequest = () => {
      const parsed = request([...input], [...messages]);
      parsed.context.tools = [{ name: "update_plan", description: "Update task plan", parameters: {
        type: "object", properties: { plan: { type: "array", items: {
          type: "object", properties: { step: { type: "string" }, status: { type: "string" } },
          required: ["step", "status"], additionalProperties: false,
        } } }, required: ["plan"], additionalProperties: false,
      } }];
      return parsed;
    };
    const callIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const events = await run(planRequest());
      const call = events.find(event => event.type === "tool_call_start") as
        Extract<AdapterEvent, { type: "tool_call_start" }> | undefined;
      expect(call?.name).toBe("update_plan");
      expect(events.some(event => event.type === "text_delta"
        && parseCodexAgentLoopHandoff(event.text))).toBe(false);
      callIds.push(call!.id);
      input.push({ type: "function_call", call_id: call!.id, name: "update_plan",
        arguments: JSON.stringify({ plan: [{ step: "Inspect isolated fixture",
          status: index === 0 ? "in_progress" : "completed" }] }) },
      { type: "function_call_output", call_id: call!.id, output: "Plan updated" });
      messages.push({ role: "toolResult", toolCallId: call!.id, toolName: "update_plan", isError: false,
        content: [{ type: "text", text: "Plan updated" }], timestamp: Date.now() });
    }
    const final = await run(planRequest());
    expect(final.find(event => event.type === "text_delta")).toMatchObject({ text: "Native plan loop finished" });
    expect(final.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(browserTurns).toBe(3);
    expect(new Set(callIds).size).toBe(2);
    const operations = repository.listOperations(context.mission.id);
    expect(operations).toHaveLength(2);
    expect(operations.every(operation => operation.status === "COMPLETED")).toBe(true);
    expect(repository.listAttempts(context.mission.id)).toMatchObject([{
      id: context.attempt.id, status: "ACTIVE", codexTurnId: "turn-phase3-adapter",
      requestId: "app-server-approval:native-plan-loop",
    }]);
  });

  test("acceptance fault injection is explicitly gated and fires once per Mission", () => {
    const previous = process.env[PHASE3_POST_TOOL_FAULT_ENV];
    try {
      resetPhase3PostToolFaultsForTest();
      delete process.env[PHASE3_POST_TOOL_FAULT_ENV];
      expect(takePhase3PostToolFault("mission-off")).toBeNull();
      for (const fault of ["stall", "capacity", "temporary_generation", "transport_disconnect", "page_crash"] as const) {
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
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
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

  for (const outcome of ["failed", "unsettled"] as const) test(`native script ${outcome} repeat emits zero tool calls`, async () => {
    const { root, coordinator, repository, context } = harness();
    writeFileSync(join(root, "check.ps1"), "return $false\n"); // Inert fixture; never executed.
    coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-native-script");
    coordinator.bindAppServerTurn(context.mission.id, context.attempt.id, "thread-phase3-adapter", "turn-phase3-adapter");
    const parsed = request([user]);
    parsed.context.systemPrompt = [`<environment_context><cwd>${root}</cwd><sandbox_mode>workspace-write</sandbox_mode></environment_context>`];
    const args = { command: ".\\check.ps1", workdir: root };
    const first = coordinator.prepareToolBatch(parsed, [{ callId: "original-script", wireName: "shell_command", freeform: false, arguments: args }], "fixture-first")!;
    coordinator.bindAppServerToolItem(context.mission.id, "original-script", args.command);
    if (outcome === "failed") coordinator.settleAppServerToolItem(context.mission.id, "original-script", "failed",
      { status: "failed", exitCode: 1, output: "partial work may remain" }, undefined, args.command,
      { threadId: "thread-phase3-adapter", turnId: "turn-phase3-adapter", cwd: root });
    const before = repository.getOperation(first.operations[0]!.id)!;
    expect((before.expectedEffect as any).directScriptRevision).toBeDefined();
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns++;
      const prepared = await turn.prepare();
      try {
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw Error("nonce missing");
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{ name: "shell_command", arguments: args }] }, nonce);
      } finally { prepared.release(); }
    };
    const events: AdapterEvent[] = [];
    let caught: unknown;
    try { await createChatGptWebAdapter(provider, { validatePowerShellSyntax: async () => {} })
      .runTurn!(parsed, { headers: new Headers() }, event => events.push(event)); } catch (error) { caught = error; }
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toContain("script_operation_reconciliation_required");
    expect(browserTurns).toBe(1);
    expect(repository.getOperation(before.id)).toEqual(before);
    expect(repository.listOperations(context.mission.id)).toHaveLength(1);
  });

  test("Codex command execution completion closes the durable operation across a compaction boundary", () => {
    const { database, repository, coordinator, context } = harness();
    const semanticCommand = "Get-ChildItem 'F:\\project' | Where-Object { $_.Extension -eq '.py' }";
    const tool = { callId: "call-before-compaction", wireName: "shell_command", freeform: false,
      arguments: { command: semanticCommand } };
    const batch = coordinator.prepareToolBatch(request([user]), [tool], "browser-before-compaction")!;
    coordinator.markBatchDispatched(batch);
    const codexItemId = "run-compaction:item_7";
    const launcherCommand = `\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command \"${semanticCommand}\"`;

    const started = coordinator.markToolStarted(context.mission.id, launcherCommand, codexItemId);
    expect(started?.status).toBe("DISPATCHED");
    expect((started?.observedEffect as Record<string, unknown>).codexItemId).toBe(codexItemId);

    // No Provider function_call_output pass occurs here: native compaction can move
    // directly to the next model request after Codex has already emitted this event.
    const completed = coordinator.completeTool(context.mission.id, launcherCommand, {
      output: "ParserError", status: "failed", exitCode: 124,
    }, undefined, codexItemId);
    expect(completed?.status).toBe("COMPLETED");
    expect(completed?.output).toMatchObject({ status: "failed", exitCode: 124 });
    expect(repository.listOperations(context.mission.id).filter(value => value.status === "DISPATCHED")).toHaveLength(0);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM mission_checkpoints WHERE mission_id=? AND event_type='TOOL_COMPLETED'")
      .get(context.mission.id)).toMatchObject({ count: 1 });
  });

  test("outer command correlation fails closed for ambiguous parallel operations", () => {
    const { repository, coordinator, context } = harness();
    const parsed = request([user]);
    const batch = coordinator.prepareToolBatch(parsed, [
      { callId: "call-a", wireName: "shell_command", freeform: false, arguments: { command: "Get-Date" } },
      { callId: "call-b", wireName: "shell_command", freeform: false, arguments: { command: "Get-Location" } },
    ], "parallel-browser-turn")!;
    coordinator.markBatchDispatched(batch);
    expect(coordinator.markToolStarted(context.mission.id,
      "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command \"unknown wrapper\"", "run:item-x")).toBeNull();
    expect(repository.listOperations(context.mission.id).every(value => value.observedEffect == null)).toBe(true);
  });

  test("completed operation duplicate returns a deterministic Codex handoff without a second dispatch", async () => {
    const { database, repository, context } = harness();
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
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
    const handedOff = await run(continuation);

    expect(handedOff.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    const handoffText = handedOff.find(event => event.type === "text_delta");
    expect(handoffText?.type).toBe("text_delta");
    const handoff = parseCodexAgentLoopHandoff((handoffText as Extract<AdapterEvent, { type: "text_delta" }>).text);
    expect(handoff).toMatchObject({ missionId: context.mission.id, kind: "COMPLETED_OPERATION_RECONCILIATION" });
    expect(handedOff.some(event => event.type === "error")).toBe(false);
    expect(browserTurns).toBe(2);
    const operations = repository.listOperations(context.mission.id);
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ status: "COMPLETED", toolName: "shell_command" });
    const dispatched = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND operation_id=? AND event_type='TOOL_DISPATCHED'`)
      .get(context.mission.id, operations[0]!.id) as { count: number };
    expect(dispatched.count).toBe(1);
    expect(handoff?.operationIds).toEqual([operations[0]!.id]);
    expect(repository.getMission(context.mission.id)?.status).not.toBe("WAITING_USER");
    database.close();
  }, WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS);

  test("third patch-format attempt yields to same-thread repair without physical dispatch", async () => {
    const { database, repository, context } = harness();
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "apply_patch", arguments: {
          input: `*** Begin Patch\n*** Update File: sample.py\n@@\n-bad-${browserTurns}\n+good-${browserTurns}\n*** End Patch`,
        },
      }] }, nonce);
    };
    const withPatchTool = (input: unknown[]): CodexParsedRequest => {
      const parsed = request(input);
      parsed.context.tools = [{ name: "apply_patch", description: "Patch files", parameters: {}, freeform: true }];
      return parsed;
    };

    const first = await run(withPatchTool([user]));
    const firstCall = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(firstCall.name).toBe("apply_patch");
    const failureOne = "apply_patch verification failed: invalid hunk at line 4";
    const secondRequestItems = [user,
      { type: "custom_tool_call", call_id: firstCall.id, name: "apply_patch", input: "patch-one" },
      { type: "custom_tool_call_output", call_id: firstCall.id, output: failureOne }];
    const second = await run(withPatchTool(secondRequestItems));
    const secondCall = second.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(secondCall.name).toBe("apply_patch");
    const failureTwo = "apply_patch verification failed: invalid patch: The first line must be *** Begin Patch";
    const third = await run(withPatchTool([...secondRequestItems,
      { type: "custom_tool_call", call_id: secondCall.id, name: "apply_patch", input: "patch-two" },
      { type: "custom_tool_call_output", call_id: secondCall.id, output: failureTwo }]));

    expect(third.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    const handoffText = third.find(event => event.type === "text_delta") as Extract<AdapterEvent, { type: "text_delta" }>;
    const handoff = parseCodexAgentLoopHandoff(handoffText.text);
    expect(handoff).toMatchObject({ missionId: context.mission.id,
      kind: "COMPLETED_OPERATION_RECONCILIATION" });
    expect(handoff?.operationIds).toHaveLength(2);
    expect(browserTurns).toBe(3);
    const operations = repository.listOperations(context.mission.id);
    expect(operations).toHaveLength(2);
    expect(operations.every(operation => operation.toolName === "apply_patch"
      && operation.status === "COMPLETED")).toBe(true);
    const dispatches = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND event_type='TOOL_DISPATCHED'`).get(context.mission.id) as { count: number };
    expect(dispatches.count).toBe(2);
    database.close();
  });

  test("App Server shell argument rejection returns through native relay without false dispatch or approval", async () => {
    const { database, repository, coordinator, context } = harness();
    coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "shell-argument-r1");
    const invalid = { command: "Set-Content fixture.txt ok", timeout_ms: "120000" };
    const corrected = { ...invalid, timeout_ms: 120000 };
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns++;
      const prepared = await turn.prepare();
      try {
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw new Error("nonce missing");
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{ name: "shell_command",
          arguments: browserTurns === 1 ? invalid : corrected }] }, nonce);
      } finally { prepared.release(); }
    };
    const first = await run(request([user]));
    const call = first.find(e => e.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(call.name).toBe("shell_command");
    const failure = 'failed to parse function arguments: invalid type: string "120000", expected u64 at line 1 column 191';
    const second = await run(request([user,
      { type: "function_call", call_id: call.id, name: "shell_command", arguments: JSON.stringify(invalid),
        internal_chat_message_metadata_passthrough: { turn_id: "turn-phase3-adapter" } },
      { type: "function_call_output", call_id: call.id, output: failure,
        internal_chat_message_metadata_passthrough: { turn_id: "turn-phase3-adapter" } }]));
    expect(second.filter(e => e.type === "tool_call_start")).toHaveLength(1);
    expect(browserTurns).toBe(2);
    expect(repository.listOperations(context.mission.id)).toMatchObject([
      { status: "CANCELLED", input: invalid, output: { output: failure, failureKind: "SHELL_ARGUMENT_VALIDATION",
        sideEffectDispatched: false, trustedSuccess: false } },
      { status: "PREPARED", input: corrected },
    ]);
    expect(repository.listCheckpoints(context.mission.id).filter(c => c.eventType === "TOOL_DISPATCHED"
      || c.eventType === "TOOL_COMPLETED")).toEqual([]);
    expect(database.sqlite.query("SELECT count(*) n FROM approval_requests").get()).toEqual({ n: 0 });
  });

  test("App Server pre-approval patch grammar failure is cancelled without approval and admits one correction", async () => {
    const { database, repository, coordinator, context } = harness();
    coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "preapproval-patch-r1");
    let browserTurns = 0;
    const firstPatch = "*** Begin Patch\n*** Update File: fixed.txt\n@@\n-old\n+new\n*** End Patch";
    const correctedPatch = "*** Begin Patch\n*** Add File: fixed.txt\n+fixed\n*** End Patch";
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      try {
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw new Error("nonce missing");
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
          name: "apply_patch", arguments: { input: browserTurns === 1 ? firstPatch : correctedPatch },
        }] }, nonce);
      } finally { prepared.release(); }
    };

    const first = await run(patchRequest([user]));
    const firstCall = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(firstCall.name).toBe("apply_patch");
    expect(repository.listOperations(context.mission.id)).toMatchObject([{ status: "PREPARED" }]);

    const failure = "apply_patch verification failed: invalid hunk at line 10, '' is not a valid hunk header\r\n";
    const second = await run(patchRequest([user,
      { type: "custom_tool_call", call_id: firstCall.id, name: "apply_patch", input: firstPatch },
      { type: "custom_tool_call_output", call_id: firstCall.id, output: failure }]));
    const secondCall = second.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(secondCall.name).toBe("apply_patch");
    expect(browserTurns).toBe(2);
    const operations = repository.listOperations(context.mission.id);
    expect(operations).toHaveLength(2);
    expect(operations[0]).toMatchObject({ status: "CANCELLED", output: {
      output: failure,
      authoritative: true, preApprovalValidationFailure: true,
      approvalRequestObserved: false, sideEffectDispatched: false, trustedSuccess: false,
    } });
    expect(operations[1]).toMatchObject({ status: "PREPARED", toolName: "apply_patch" });
    const counts = database.sqlite.query(`SELECT
      (SELECT COUNT(*) FROM approval_requests WHERE mission_id=?) AS approvals,
      (SELECT COUNT(*) FROM mission_checkpoints WHERE mission_id=? AND event_type='TOOL_DISPATCHED') AS dispatched,
      (SELECT COUNT(*) FROM mission_checkpoints WHERE mission_id=?
        AND json_extract(state_json,'$.missionEvent')='TOOL_PRE_APPROVAL_VALIDATION_FAILED') AS failures`)
      .get(context.mission.id, context.mission.id, context.mission.id) as {
        approvals: number; dispatched: number; failures: number;
      };
    expect(counts).toEqual({ approvals: 0, dispatched: 0, failures: 1 });
    const version = operations[0]!.version;
    expect(repository.settlePreApprovalPatchValidationFailure(operations[0]!.id,
      context.mission.fencingToken, { callId: firstCall.id, output: failure,
        outputType: "custom_tool_call_output" }).version).toBe(version);
    expect(() => repository.settlePreApprovalPatchValidationFailure(operations[0]!.id,
      context.mission.fencingToken, { callId: firstCall.id, output: `${failure}different`,
        outputType: "custom_tool_call_output" })).toThrow("does not match the replay");
    const afterReplay = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND json_extract(state_json,'$.missionEvent')='TOOL_PRE_APPROVAL_VALIDATION_FAILED'`)
      .get(context.mission.id) as { count: number };
    expect(afterReplay.count).toBe(1);
  });

  test("App Server pre-approval success-like output cannot bypass exact approval", () => {
    const { repository, coordinator, context } = harness();
    coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "preapproval-valid-r1");
    const callId = "preapproval-valid-call";
    const batch = coordinator.prepareToolBatch(patchRequest([user]), [{ callId, wireName: "apply_patch",
      freeform: true, input: "*** Begin Patch\n*** Add File: valid.txt\n+valid\n*** End Patch" }], "browser-valid")!;
    coordinator.markBatchDispatched(batch);
    expect(repository.listOperations(context.mission.id)[0]?.status).toBe("PREPARED");
    expect(() => coordinator.persistToolOutputs(patchRequest([user, {
      type: "custom_tool_call_output", call_id: callId, output: "Done!",
    }]))).toThrow("requires an exact Approval");
    expect(repository.listOperations(context.mission.id)[0]?.status).toBe("PREPARED");
  });

  test("a correlated App Server file item cannot use pre-approval failure settlement", () => {
    const { repository, coordinator, context } = harness();
    coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "preapproval-correlated-r1");
    const callId = "preapproval-correlated-call";
    const batch = coordinator.prepareToolBatch(patchRequest([user]), [{ callId, wireName: "apply_patch",
      freeform: true, input: "*** Begin Patch\n*** Add File: correlated.txt\n+value\n*** End Patch" }],
    "browser-correlated")!;
    coordinator.markBatchDispatched(batch);
    repository.bindOperationExecution(batch.operations[0]!.id, context.mission.fencingToken,
      { codexItemId: "file-change-item" });
    expect(() => coordinator.persistToolOutputs(patchRequest([user, {
      type: "custom_tool_call_output", call_id: callId,
      output: "apply_patch verification failed: invalid hunk at line 3",
    }]))).toThrow("requires an exact Approval");
    expect(repository.listOperations(context.mission.id)[0]).toMatchObject({
      status: "PREPARED", observedEffect: { codexItemId: "file-change-item" },
    });
  });

  test("two App Server pre-approval patch failures block a third patch without dispatch", async () => {
    const { database, repository, coordinator, context } = harness();
    coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "preapproval-patch-r2");
    let browserTurns = 0;
    const patches = [
      "*** Begin Patch\n*** Update File: one.txt\n@@\n-old\n+new\n*** End Patch",
      "*** Begin Patch\n*** Update File: two.txt\n@@\n-before\n+after\n*** End Patch",
      "*** Begin Patch\n*** Update File: three.txt\n@@\n-left\n+right\n*** End Patch",
    ];
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      try {
        const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
        if (!nonce) throw new Error("nonce missing");
        return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
          name: "apply_patch", arguments: { input: patches[browserTurns - 1]! },
        }] }, nonce);
      } finally { prepared.release(); }
    };
    const first = await run(patchRequest([user]));
    const firstCall = first.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const failureOne = "apply_patch verification failed: invalid hunk at line 4";
    const firstHistory = [user,
      { type: "custom_tool_call", call_id: firstCall.id, name: "apply_patch", input: patches[0] },
      { type: "custom_tool_call_output", call_id: firstCall.id, output: failureOne }];
    const second = await run(patchRequest(firstHistory));
    const secondCall = second.find(event => event.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    const failureTwo = "apply_patch verification failed: invalid patch: The first line must be *** Begin Patch";
    const third = await run(patchRequest([...firstHistory,
      { type: "custom_tool_call", call_id: secondCall.id, name: "apply_patch", input: patches[1] },
      { type: "custom_tool_call_output", call_id: secondCall.id, output: failureTwo }]));

    expect(third.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    const handoffText = third.find(event => event.type === "text_delta") as Extract<AdapterEvent, { type: "text_delta" }>;
    expect(parseCodexAgentLoopHandoff(handoffText.text)).toMatchObject({
      missionId: context.mission.id, kind: "COMPLETED_OPERATION_RECONCILIATION",
    });
    expect(browserTurns).toBe(3);
    const operations = repository.listOperations(context.mission.id);
    expect(operations).toHaveLength(2);
    expect(operations.every(operation => operation.status === "CANCELLED"
      && operation.output && (operation.output as Record<string, unknown>).preApprovalValidationFailure === true)).toBe(true);
    const counts = database.sqlite.query(`SELECT
      (SELECT COUNT(*) FROM approval_requests WHERE mission_id=?) AS approvals,
      (SELECT COUNT(*) FROM mission_checkpoints WHERE mission_id=? AND event_type='TOOL_DISPATCHED') AS dispatched`)
      .get(context.mission.id, context.mission.id) as { approvals: number; dispatched: number };
    expect(counts).toEqual({ approvals: 0, dispatched: 0 });
  });

  test("ordinary failed Tool Results stay in native Codex history while the Runtime handoff stays structural", async () => {
    const { database, repository, coordinator, context } = harness();
    const parentCommand = "Get-ChildItem -Force -LiteralPath 'C:\\test\\Parent'";
    const wrongCommand = "Get-ChildItem -Force -LiteralPath 'C:\\test\\ParentChild'";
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
    const failedBatch = coordinator.prepareToolBatch(parsed, [{
      callId: "call-path-failure", wireName: "shell_command", freeform: false,
      arguments: { command: wrongCommand },
    }], "browser-failure")!;
    coordinator.markBatchDispatched(failedBatch);
    coordinator.completeTool(context.mission.id, wrongCommand, { output: failureOutput, exitCode: 1 });
    const operation = repository.listOperations(context.mission.id).at(-1)!;
    const outcome = coordinator.prepareCodexAgentLoopTurn(context.mission.id, [operation.id]);
    expect(outcome.action).toBe("CONTINUE");
    if (outcome.action !== "CONTINUE") throw new Error("expected Codex continuation");
    expect(outcome.context.attempt.codexThreadId).toBe(context.attempt.codexThreadId);
    expect(outcome.prompt).not.toContain("PathNotFound");
    expect(outcome.prompt).not.toContain("Exit code: 1");
    expect(outcome.prompt).not.toContain(wrongCommand);
    expect(outcome.prompt).not.toContain(parentOutput);
    expect(outcome.prompt.toLowerCase()).toContain("native codex thread history");
    expect(outcome.prompt.length).toBeLessThan(4_000);
    expect(repository.getMission(context.mission.id)?.status).toBe("RUNNING");
    const dispatches = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND operation_id=? AND event_type='TOOL_DISPATCHED'`)
      .get(context.mission.id, operation.id) as { count: number };
    expect(dispatches.count).toBe(1);
    database.close();
  });

  test("Runtime does not semantically block distinct canonical operations", () => {
    const { database, repository, coordinator, context } = harness();
    const cwd = database.getConversation(context.mission.conversationId)!.cwd;
    const missing = `${cwd}\\semantic-missing.json`;
    const failure = (command: string) => ({ output: ["Exit code: 1",
      `${command.split(" ", 1)[0]} : Cannot find path '${missing}' because it does not exist.`,
      "FullyQualifiedErrorId : PathNotFound"].join("\r\n"), exitCode: 1 });
    const parsed = request([user]);
    const firstCommand = `Get-Content -LiteralPath '${missing}'`;
    const first = coordinator.prepareToolBatch(parsed, [{ callId: "semantic-first", wireName: "shell_command",
      freeform: false, arguments: { command: firstCommand } }], "semantic-first")!;
    coordinator.markBatchDispatched(first);
    coordinator.completeTool(context.mission.id, firstCommand, failure(firstCommand));

    const secondCommand = `Get-ChildItem -LiteralPath '${missing}' -Force`;
    const second = coordinator.prepareToolBatch(parsed, [{ callId: "semantic-second", wireName: "shell_command",
      freeform: false, arguments: { command: secondCommand } }], "semantic-second")!;
    coordinator.markBatchDispatched(second);
    coordinator.completeTool(context.mission.id, secondCommand, failure(secondCommand));
    expect(repository.listOperations(context.mission.id)).toHaveLength(2);

    const third = coordinator.prepareToolBatch(parsed, [{ callId: "semantic-third", wireName: "shell_command",
      freeform: false, arguments: { command: secondCommand, workdir: cwd } }], "semantic-third")!;
    expect(third.operations).toHaveLength(1);
    expect(third.replayedTerminal).toHaveLength(0);
    coordinator.markBatchDispatched(third);
    coordinator.completeTool(context.mission.id, secondCommand, failure(secondCommand));
    expect(repository.listOperations(context.mission.id)).toHaveLength(3);
    expect(repository.listRecoveryEvents(context.mission.id)).toHaveLength(0);
    const dispatches = database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_checkpoints
      WHERE mission_id=? AND event_type='TOOL_DISPATCHED'`).get(context.mission.id) as { count: number };
    expect(dispatches.count).toBe(3);
    database.close();
  });

  test("ordinary shell failures remain completed Tool Results rather than component failures", () => {
    const { database, repository, coordinator, context } = harness();
    const cases = [
      "Exit code: 1\r\nPathNotFound: Cannot find path C:\\missing",
      "Exit code: 1\r\nParameterBindingException: invalid parameter",
      "Process exited with code 2\r\nItemNotFoundException: missing file",
      "Exit code: 1\r\nCommandNotFoundException: Get-Dat is not recognized",
      "Exit code: 1\r\nGet-Content: C:\\project\\wrong-file.txt does not exist",
    ];
    const parsed = request([user]);
    cases.forEach((output, index) => {
      const command = `Get-Item -LiteralPath C:\\missing-${index}`;
      const batch = coordinator.prepareToolBatch(parsed, [{ callId: `failure-${index}`,
        wireName: "shell_command", freeform: false, arguments: { command } }], `failure-${index}`)!;
      coordinator.markBatchDispatched(batch);
      coordinator.completeTool(context.mission.id, command, { output, exitCode: 1 });
    });
    expect(repository.listOperations(context.mission.id).every(operation => operation.status === "COMPLETED")).toBe(true);
    expect(repository.listRecoveryEvents(context.mission.id)).toHaveLength(0);
    database.close();
  });

  test.each([false, true])("completed tool pause checkpoint stops Browser continuation (App Server: %s)", async appServer => {
    const { database, repository, coordinator, context } = harness(appServer);
    if (appServer) coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "paused-loop");
    let browserTurns = 0;
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      browserTurns += 1;
      const prepared = await turn.prepare();
      const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(prepared.text)?.[1];
      if (!nonce) throw new Error("nonce missing");
      return encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{
        name: "shell_command", arguments: { command: browserTurns === 1
          ? appServer ? "Get-Content phase6-before-pause.txt" : "Start-Sleep -Seconds 5"
          : "Get-Content phase6.txt" },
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

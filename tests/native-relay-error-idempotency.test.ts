import { expect, test } from "bun:test";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptNativeRelayRuns, createChatGptWebAdapter } from "../src/adapters/chatgpt-web/index";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../src/types";

function nativeRelayRequest(): CodexParsedRequest {
  const threadId = "thread_retryable_native_relay";
  const turnId = "turn_retryable_native_relay";
  return {
    modelId: CHATGPT_WEB_MODEL_ID,
    stream: true,
    context: {
      tools: [{
        name: "exec_command",
        description: "Run a command",
        parameters: { type: "object" },
      }],
      messages: [{ role: "user", content: "Inspect the project", timestamp: 1 }],
    },
    options: { reasoning: "max" },
    _rawBody: {
      prompt_cache_key: threadId,
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }),
      },
      input: [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Inspect the project" }],
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
      }],
    },
  };
}

test("retryable Native Responses browser failure replays one structured cached error without resubmitting ChatGPT", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-retry-idempotency-${Date.now()}`,
    chatgptWeb: {
      localToolsEnabled: false,
      proAvailable: true,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    expect(turn.responseTextMode).toBe("visible-text");
    throw new ChatGptWebAdapterError(
      "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
      {
        status: 502,
        errorType: "server_error",
        code: "upstream_server_error",
        retryable: true,
      },
    );
  };

  const adapter = createChatGptWebAdapter(provider);
  const request = nativeRelayRequest();
  const run = async () => {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(request, { headers: new Headers() }, event => events.push(event));
    return events;
  };

  try {
    const first = await run();
    const second = await run();
    const expectedError = {
      type: "error",
      message: "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
      status: 502,
      errorType: "server_error",
      code: "upstream_server_error",
      retryable: true,
    } as const;

    expect(first.at(-1)).toEqual(expectedError);
    expect(second.at(-1)).toEqual(expectedError);
    expect(browserStarts).toBe(1);
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("semantically identical Native retry with reordered JSON members replays the failed browser round", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-reordered-retry-${Date.now()}`,
    chatgptWeb: {
      localToolsEnabled: false,
      proAvailable: true,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async () => {
    browserStarts += 1;
    throw new ChatGptWebAdapterError(
      "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
      {
        status: 502,
        errorType: "server_error",
        code: "upstream_server_error",
        retryable: true,
      },
    );
  };

  const adapter = createChatGptWebAdapter(provider);
  const firstRequest = nativeRelayRequest();
  const firstBody = firstRequest._rawBody as {
    prompt_cache_key: string;
    client_metadata: Record<string, unknown>;
    input: Array<{
      type: string;
      role: string;
      content: Array<{ type: string; text: string }>;
      internal_chat_message_metadata_passthrough: Record<string, unknown>;
    }>;
  };
  const reorderedRequest = structuredClone(firstRequest);
  reorderedRequest._rawBody = {
    input: firstBody.input.map(item => ({
      internal_chat_message_metadata_passthrough: {
        turn_id: item.internal_chat_message_metadata_passthrough.turn_id,
      },
      content: item.content.map(part => ({ text: part.text, type: part.type })),
      role: item.role,
      type: item.type,
    })),
    client_metadata: {
      "x-codex-turn-metadata": firstBody.client_metadata["x-codex-turn-metadata"],
    },
    prompt_cache_key: firstBody.prompt_cache_key,
  };

  expect(reorderedRequest._rawBody).toEqual(firstRequest._rawBody);
  expect(JSON.stringify(reorderedRequest._rawBody)).not.toBe(JSON.stringify(firstRequest._rawBody));

  const run = async (request: CodexParsedRequest) => {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(request, { headers: new Headers() }, event => events.push(event));
    return events;
  };

  try {
    const first = await run(firstRequest);
    const replay = await run(reorderedRequest);
    expect(replay).toEqual(first);
    expect(browserStarts).toBe(1);
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("an HTTP disconnect detaches from Native relay work without cancelling its browser round", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-http-detach-${Date.now()}`,
    chatgptWeb: {
      localToolsEnabled: false,
      proAvailable: true,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  let browserSignal: AbortSignal | undefined;
  let completeBrowser!: (answer: string) => void;

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    browserSignal = turn.abortSignal;
    return await new Promise<string>(resolve => {
      completeBrowser = resolve;
    });
  };

  const adapter = createChatGptWebAdapter(provider);
  const request = nativeRelayRequest();
  const disconnected = new AbortController();
  const firstEvents: AdapterEvent[] = [];
  const first = adapter.runTurn!(
    request,
    { headers: new Headers(), abortSignal: disconnected.signal },
    event => firstEvents.push(event),
  );

  try {
    while (browserStarts === 0) await Bun.sleep(0);
    disconnected.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(browserSignal?.aborted).toBe(false);

    const replayEvents: AdapterEvent[] = [];
    const replay = adapter.runTurn!(
      request,
      { headers: new Headers() },
      event => replayEvents.push(event),
    );
    completeBrowser(JSON.stringify({
      decision: "final",
      content: "DETACHED_REPLAY_OK",
    }));
    await replay;

    expect(browserStarts).toBe(1);
    expect(replayEvents.filter(
      (event): event is Extract<AdapterEvent, { type: "text_delta" }> => event.type === "text_delta",
    ).map(event => event.text).join(""))
      .toBe("DETACHED_REPLAY_OK");
    expect(replayEvents.at(-1)).toMatchObject({ type: "done", endTurn: true });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("Native Responses tool output starts one new browser round while exact retries replay each round", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-tool-continuation-${process.pid}-${Date.now()}`,
    chatgptWeb: {
      localToolsEnabled: false,
      proAvailable: false,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    expect(turn.responseTextMode).toBe("visible-text");
    const prepared = await turn.prepare();
    try {
      if (browserStarts === 1) {
        expect(prepared.text).not.toContain("NATIVE TOOL DECISION CURRENT SOURCE");
        return JSON.stringify({
          decision: "tool_call",
          name: "exec_command",
          arguments: {
            command: "Get-Content -LiteralPath 'F:\\Tools\\repos\\codex-chatgpt-web\\NATIVE_TOOL_DECISION_CURRENT_SOURCE.txt' -TotalCount 1",
          },
        });
      }
      expect(prepared.text).toContain("NATIVE TOOL DECISION CURRENT SOURCE");
      return JSON.stringify({
        decision: "final",
        content: "E2E_NATIVE_OK:NATIVE TOOL DECISION CURRENT SOURCE",
      });
    } finally {
      prepared.release();
    }
  };

  const adapter = createChatGptWebAdapter(provider);
  const firstRequest = nativeRelayRequest();
  firstRequest.options.reasoning = "high";
  const run = async (request: CodexParsedRequest) => {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(request, { headers: new Headers() }, event => events.push(event));
    return events;
  };

  try {
    const first = await run(firstRequest);
    const firstReplay = await run(firstRequest);
    const toolCall = first.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
    );
    expect(toolCall?.name).toBe("exec_command");
    expect(firstReplay).toEqual(first);
    expect(browserStarts).toBe(1);

    const continuedRequest = structuredClone(firstRequest);
    continuedRequest.context.messages.push({
      role: "toolResult",
      toolCallId: toolCall!.id,
      toolName: "exec_command",
      content: "NATIVE TOOL DECISION CURRENT SOURCE",
      isError: false,
      timestamp: 2,
    });
    ((continuedRequest._rawBody as { input: unknown[] }).input).push(
      {
        type: "function_call",
        call_id: toolCall!.id,
        name: "exec_command",
        arguments: JSON.stringify({
          command: "Get-Content -LiteralPath 'F:\\Tools\\repos\\codex-chatgpt-web\\NATIVE_TOOL_DECISION_CURRENT_SOURCE.txt' -TotalCount 1",
        }),
      },
      {
        type: "function_call_output",
        call_id: toolCall!.id,
        output: "NATIVE TOOL DECISION CURRENT SOURCE",
      },
    );

    const continued = await run(continuedRequest);
    const continuedReplay = await run(continuedRequest);
    expect(browserStarts).toBe(2);
    expect(continuedReplay).toEqual(continued);
    expect(continued.filter(
      (event): event is Extract<AdapterEvent, { type: "text_delta" }> => event.type === "text_delta",
    ).map(event => event.text).join(""))
      .toBe("E2E_NATIVE_OK:NATIVE TOOL DECISION CURRENT SOURCE");
    expect(continued.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("one Codex thread completes three sequential tasks across two tool continuations", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-three-task-session-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: false },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    expect(turn.reasoning).toBe("medium");
    const prepared = await turn.prepare();
    try {
      if (prepared.text.includes("TASK_ONE_OUTPUT")) {
        return JSON.stringify({ decision: "final", content: "TASK_ONE_FINAL" });
      }
      if (prepared.text.includes("TASK_TWO_OUTPUT")) {
        return JSON.stringify({ decision: "final", content: "TASK_TWO_FINAL" });
      }
      if (prepared.text.includes("TASK_THREE")) {
        return JSON.stringify({ decision: "final", content: "TASK_THREE_FINAL" });
      }
      if (prepared.text.includes("TASK_ONE")) {
        return JSON.stringify({ decision: "tool_call", name: "exec_command", arguments: { command: "TASK_ONE" } });
      }
      if (prepared.text.includes("TASK_TWO")) {
        return JSON.stringify({ decision: "tool_call", name: "exec_command", arguments: { command: "TASK_TWO" } });
      }
      throw new Error("unexpected three-task browser prompt");
    } finally {
      prepared.release();
    }
  };

  const adapter = createChatGptWebAdapter(provider);
  const requestForTask = (task: string, turnId: string): CodexParsedRequest => {
    const request = nativeRelayRequest();
    request.options.reasoning = "medium";
    request.context.messages = [{ role: "user", content: task, timestamp: 1 }];
    const raw = request._rawBody as {
      client_metadata: { "x-codex-turn-metadata": string };
      input: Array<Record<string, unknown>>;
    };
    raw.client_metadata["x-codex-turn-metadata"] = JSON.stringify({
      thread_id: "thread_same_session_three_tasks",
      turn_id: turnId,
    });
    raw.input = [{
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: task }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    }];
    return request;
  };
  const run = async (request: CodexParsedRequest): Promise<AdapterEvent[]> => {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(request, { headers: new Headers() }, event => events.push(event));
    return events;
  };
  const continueWithToolOutput = (
    request: CodexParsedRequest,
    call: Extract<AdapterEvent, { type: "tool_call_start" }>,
    output: string,
  ): CodexParsedRequest => {
    const continued = structuredClone(request);
    continued.context.messages.push({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: output,
      isError: false,
      timestamp: 2,
    });
    ((continued._rawBody as { input: unknown[] }).input).push(
      { type: "function_call", call_id: call.id, name: call.name, arguments: "{}" },
      { type: "function_call_output", call_id: call.id, output },
    );
    return continued;
  };
  const finalText = (events: AdapterEvent[]): string => events
    .filter((event): event is Extract<AdapterEvent, { type: "text_delta" }> => event.type === "text_delta")
    .map(event => event.text)
    .join("");

  try {
    const taskOne = requestForTask("TASK_ONE", "turn_same_session_1");
    const taskOneInitial = await run(taskOne);
    const callOne = taskOneInitial.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
    )!;
    const taskOneFinal = await run(continueWithToolOutput(taskOne, callOne, "TASK_ONE_OUTPUT"));

    const taskTwo = requestForTask("TASK_TWO", "turn_same_session_2");
    const taskTwoInitial = await run(taskTwo);
    const callTwo = taskTwoInitial.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
    )!;
    const taskTwoFinal = await run(continueWithToolOutput(taskTwo, callTwo, "TASK_TWO_OUTPUT"));

    const taskThreeFinal = await run(requestForTask("TASK_THREE", "turn_same_session_3"));

    expect(callOne.name).toBe("exec_command");
    expect(finalText(taskOneFinal)).toBe("TASK_ONE_FINAL");
    expect(callTwo.name).toBe("exec_command");
    expect(finalText(taskTwoFinal)).toBe("TASK_TWO_FINAL");
    expect(finalText(taskThreeFinal)).toBe("TASK_THREE_FINAL");
    expect(taskOneFinal.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
    expect(taskTwoFinal.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
    expect(taskThreeFinal.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
    expect(browserStarts).toBe(5);
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

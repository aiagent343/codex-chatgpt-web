import { afterEach, expect, test } from "bun:test";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptNativeRelayRuns, createChatGptWebAdapter, NATIVE_RELAY_TRANSIENT_MAX_RECOVERIES } from "../src/adapters/chatgpt-web/index";
import { encodeNativeToolRelayFrame } from "../src/adapters/chatgpt-web/native-relay-frame";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../src/types";

const provider: CodexProviderConfig = {
  adapter: "chatgpt-web",
  baseUrl: "https://chatgpt.com",
  chatgptWeb: { localToolsEnabled: false, proAvailable: true },
};

const worker = ChatGptBrowserWorker.forProvider(provider);
const originalRun = (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run;
afterEach(() => {
  chatGptNativeRelayRuns.clear();
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
});

function parsed(toolOutputs = 0): CodexParsedRequest {
  const input: unknown[] = [{
    type: "message", role: "user", content: [{ type: "input_text", text: "inspect" }],
    internal_chat_message_metadata_passthrough: { thread_id: "thread-stall", turn_id: "turn-stall" },
  }];
  for (let index = 0; index < toolOutputs; index += 1) {
    input.push({ type: "function_call_output", call_id: `call-${index}`, output: "done" });
  }
  return {
    modelId: "gpt-5.6-sol",
    stream: true,
    options: { reasoning: "high" },
    context: {
      messages: [],
      tools: [{ type: "function", name: "shell_command", description: "shell", parameters: { type: "object" } }],
    },
    _rawBody: {
      model: "gpt-5.6-sol",
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread-stall", turn_id: "turn-stall" }),
      },
      input,
    },
  } as unknown as CodexParsedRequest;
}

async function run(request: CodexParsedRequest): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  await createChatGptWebAdapter(provider).runTurn(request, { headers: new Headers(), abortSignal: new AbortController().signal }, event => events.push(event));
  return events;
}

const stall = () => new ChatGptWebAdapterError("confirmed stall", {
  status: 504, errorType: "server_error", code: "chatgpt_browser_idle_timeout", retryable: true,
});

test("pre-tool confirmed stall abandons the old Temporary Chat and recovers with a bounded new BrowserTurn", async () => {
  const traces: string[] = [];
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    traces.push(turn.traceId);
    if (traces.length === 1) throw stall();
    const nonce = /\[\[\[JDCLOUD_NATIVE_RELAY_V2_BEGIN:([a-f0-9]{32})\]\]\]/.exec((await turn.prepare()).text)?.[1];
    if (!nonce) throw new Error("nonce missing");
    return encodeNativeToolRelayFrame({ decision: "final", content: "recovered" }, nonce);
  };
  const events = await run(parsed());
  expect(traces).toHaveLength(2);
  expect(traces[1]).toContain("transient-r1");
  expect(events.some(event => event.type === "text_delta" && event.text === "recovered")).toBe(true);
});

test("pre-tool stall recovery is finite and returns a structured exhaustion error", async () => {
  let attempts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async () => {
    attempts += 1;
    throw stall();
  };
  const events = await run(parsed());
  expect(attempts).toBe(NATIVE_RELAY_TRANSIENT_MAX_RECOVERIES + 1);
  expect(events).toContainEqual(expect.objectContaining({
    type: "error", code: "chatgpt_browser_stall_recovery_exhausted", retryable: false,
    metadata: expect.objectContaining({ phase: "pre-tool", recoveryAttempt: 3, toolState: "NONE_DISPATCHED" }),
  }));
});

test("post-tool confirmed stall never replays the continuation BrowserTurn", async () => {
  let attempts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async () => {
    attempts += 1;
    throw stall();
  };
  const events = await run(parsed(1));
  expect(attempts).toBe(1);
  expect(events).toContainEqual(expect.objectContaining({
    type: "error", code: "chatgpt_browser_idle_timeout", retryable: true,
    metadata: expect.objectContaining({
      phase: "continuation", recoveryAttempt: 1, toolState: "TOOL_COMPLETED",
    }),
  }));
});

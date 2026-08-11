import { expect, test } from "bun:test";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptNativeRelayRuns, createChatGptWebAdapter } from "../src/adapters/chatgpt-web";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { encodeNativeToolRelayFrame } from "../src/adapters/chatgpt-web/native-relay-frame";
import { parseRequest } from "../src/responses/parser";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../src/types";

const configuredDurationMs = Math.max(0, Number(process.env.CODEX_CHATGPT_WEB_SOAK_MS ?? 0));

function nonce(prompt: string): string {
  return prompt.match(/JDCLOUD_NATIVE_RELAY_V1_BEGIN:([a-f0-9]{32})/)?.[1]
    ?? (() => { throw new Error("soak relay nonce missing"); })();
}

function request(cycle: number, task: number): CodexParsedRequest {
  const id = `${cycle}_${String(task).padStart(2, "0")}`;
  return parseRequest({
    model: CHATGPT_WEB_MODEL_ID,
    stream: true,
    reasoning: { effort: "high" },
    prompt_cache_key: "thread_transient_soak",
    client_metadata: {
      "x-codex-turn-metadata": JSON.stringify({
        thread_id: "thread_transient_soak",
        turn_id: `turn_soak_${id}`,
      }),
    },
    tools: [{
      type: "function",
      name: "shell_command",
      description: "Read-only soak tool",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    }],
    input: [{
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: `SOAK_TASK_${id}` }],
      internal_chat_message_metadata_passthrough: { turn_id: `turn_soak_${id}` },
    }],
  });
}

function continueRequest(source: CodexParsedRequest, events: AdapterEvent[], output: string): CodexParsedRequest {
  const start = events.find(
    (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
  )!;
  const delta = events.find(
    (event): event is Extract<AdapterEvent, { type: "tool_call_delta" }> => event.type === "tool_call_delta",
  )!;
  const raw = structuredClone(source._rawBody) as { input: unknown[] } & Record<string, unknown>;
  raw.input.push(
    { type: "function_call", call_id: start.id, name: start.name, arguments: delta.arguments },
    { type: "function_call_output", call_id: start.id, output },
  );
  return parseRequest(raw);
}

test("native relay transient soak keeps twenty-turn sessions bounded and releases all state", async () => {
  const durationMs = configuredDurationMs;
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-soak-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const quiet = durationMs >= 60_000;
  if (quiet) {
    console.info = (...values: unknown[]) => {
      if (!String(values[0]).startsWith("[chatgpt-web]")) originalInfo(...values);
    };
    console.warn = (...values: unknown[]) => {
      if (!String(values[0]).startsWith("[chatgpt-web]")) originalWarn(...values);
    };
  }

  let activeBrowserWindows = 0;
  let maxBrowserWindows = 0;
  let physicalBrowserTurns = 0;
  let logicalBrowserTurns = 0;
  let cycles = 0;
  const attempts = new Map<string, number>();
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    physicalBrowserTurns += 1;
    activeBrowserWindows += 1;
    maxBrowserWindows = Math.max(maxBrowserWindows, activeBrowserWindows);
    const prepared = await turn.prepare();
    try {
      await Bun.sleep(2);
      const outputId = prepared.text.match(/SOAK_OUTPUT_(\d+_\d{2})/)?.[1];
      if (outputId) {
        const count = (attempts.get(outputId) ?? 0) + 1;
        attempts.set(outputId, count);
        const task = Number(outputId.split("_").at(-1));
        if ((task === 3 || task === 7) && count === 1) {
          throw new ChatGptWebAdapterError("ChatGPT ended the turn with 'Something went wrong'. Retry the turn.", {
            status: 502,
            errorType: "server_error",
            code: "chatgpt_transient_generation_error",
            retryable: true,
          });
        }
        logicalBrowserTurns += 1;
        return encodeNativeToolRelayFrame({ decision: "final", content: `SOAK_FINAL_${outputId}` }, nonce(prepared.text));
      }
      const taskId = prepared.text.match(/SOAK_TASK_(\d+_\d{2})/)?.[1];
      if (!taskId) throw new Error("soak task identity missing");
      logicalBrowserTurns += 1;
      return encodeNativeToolRelayFrame({
        decision: "tool_call",
        calls: [{ name: "shell_command", arguments: { command: `Get-Date # ${taskId}` } }],
      }, nonce(prepared.text));
    } finally {
      prepared.release();
      activeBrowserWindows -= 1;
    }
  };

  const adapter = createChatGptWebAdapter(provider);
  const start = Date.now();
  Bun.gc(true);
  const baseline = process.memoryUsage();
  const baselineListeners = process.eventNames().reduce((sum, name) => sum + process.listenerCount(name), 0);
  let maxHeapUsed = baseline.heapUsed;
  let maxRss = baseline.rss;
  try {
    do {
      cycles += 1;
      for (let task = 1; task <= 10; task += 1) {
        const initial = request(cycles, task);
        const first: AdapterEvent[] = [];
        await adapter.runTurn!(initial, { headers: new Headers() }, event => first.push(event));
        const continued = continueRequest(
          initial,
          first,
          `SOAK_OUTPUT_${cycles}_${String(task).padStart(2, "0")}\r\nexit code: 0`,
        );
        const final: AdapterEvent[] = [];
        await adapter.runTurn!(continued, { headers: new Headers() }, event => final.push(event));
        expect(final.at(-1)).toMatchObject({ type: "done", endTurn: true });
      }
      expect(logicalBrowserTurns).toBe(cycles * 20);
      expect(chatGptNativeRelayRuns.activeCount()).toBe(0);
      chatGptNativeRelayRuns.clear();
      attempts.clear();
      expect(chatGptNativeRelayRuns.cachedCount()).toBe(0);
      const memory = process.memoryUsage();
      maxHeapUsed = Math.max(maxHeapUsed, memory.heapUsed);
      maxRss = Math.max(maxRss, memory.rss);
      if (durationMs > 0 && Date.now() - start < durationMs) await Bun.sleep(500);
    } while (Date.now() - start < durationMs || cycles < 1);

    Bun.gc(true);
    const end = process.memoryUsage();
    const endListeners = process.eventNames().reduce((sum, name) => sum + process.listenerCount(name), 0);
    const report = {
      durationMs: Date.now() - start,
      cycles,
      logicalBrowserTurns,
      physicalBrowserTurns,
      transientRecoveries: physicalBrowserTurns - logicalBrowserTurns,
      heapGrowthBytes: end.heapUsed - baseline.heapUsed,
      maxHeapUsed,
      rssGrowthBytes: end.rss - baseline.rss,
      maxRss,
      maxBrowserWindows,
      activeBrowserWindows,
      activeProviderTurns: chatGptNativeRelayRuns.activeCount(),
      cachedProviderTurns: chatGptNativeRelayRuns.cachedCount(),
      listenerDelta: endListeners - baselineListeners,
      pendingBrowserPromises: activeBrowserWindows,
    };
    originalInfo(`SOAK_RESULT=${JSON.stringify(report)}`);
    expect(activeBrowserWindows).toBe(0);
    expect(maxBrowserWindows).toBe(1);
    expect(chatGptNativeRelayRuns.activeCount()).toBe(0);
    expect(chatGptNativeRelayRuns.cachedCount()).toBe(0);
    expect(endListeners - baselineListeners).toBeLessThanOrEqual(2);
    expect(end.heapUsed - baseline.heapUsed).toBeLessThan(128 * 1024 * 1024);
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    console.info = originalInfo;
    console.warn = originalWarn;
  }
}, Math.max(30_000, configuredDurationMs + 120_000));

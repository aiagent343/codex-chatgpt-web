import { expect, test } from "bun:test";
import { ChatGptNativeRelayRuns } from "../src/adapters/chatgpt-web/turn-execution";
import { chatGptNativeRelayRuns, createChatGptWebAdapter } from "../src/adapters/chatgpt-web/index";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import type { CodexParsedRequest, CodexProviderConfig } from "../src/types";

const deferred = <T = void>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => resolve = r); return { promise, resolve }; };
const scope = { threadId: "stop-thread", turnId: "stop-turn" };

test("explicit turn stop latches before start, keeps physical activity until drain, and isolates other turns", async () => {
  const runs = new ChatGptNativeRelayRuns<string>(), release = deferred<string>();
  let signal!: AbortSignal;
  const first = runs.getOrCreate("first", s => { signal = s; return release.promise; }, scope);
  const other = runs.getOrCreate("other", async () => "other", { ...scope, turnId: "another" });
  await other.entry.promise;
  try {
    let stopped = false;
    const stop = runs.cancelTurnAndWait(scope.threadId, scope.turnId).then(() => stopped = true);
    expect(signal.aborted).toBe(true);
    expect(runs.activeCount()).toBe(1);
    expect(stopped).toBe(false);
    expect(other.entry.signal.aborted).toBe(false);
    expect(() => runs.getOrCreate("new-round", async () => "must-not-start", scope)).toThrow();
    expect(() => runs.getOrCreate("first", async () => "must-not-replay", scope)).toThrow();
    release.resolve("late completion"); await first.entry.promise; await stop;
    expect(runs.activeCount()).toBe(0);
    await runs.cancelTurnAndWait(scope.threadId, scope.turnId);
  } finally { release.resolve("cleanup"); runs.clear(); }
});

test("stop immediately after admission prevents deferred browser start", async () => {
  const runs = new ChatGptNativeRelayRuns<string>(); let starts = 0;
  const run = runs.getOrCreate("scheduled", async () => { starts++; return "bad"; }, scope);
  const observed = run.entry.promise.catch(e => e);
  await runs.cancelTurnAndWait(scope.threadId, scope.turnId);
  expect((await observed).name).toBe("AbortError"); expect(starts).toBe(0); runs.clear();
});

test("cancellation before the first request rejects late rounds within bounded replay lifetime", async () => {
  let now = 0; const runs = new ChatGptNativeRelayRuns<string>(100, 2, () => now);
  await runs.cancelTurnAndWait(scope.threadId, scope.turnId);
  expect(() => runs.getOrCreate("late", async () => "bad", scope)).toThrow();
  await runs.cancelTurnAndWait("second-thread", "second-turn");
  await expect(runs.cancelTurnAndWait("third-thread", "third-turn")).rejects.toThrow(/full/);
  now = 101;
  await runs.cancelTurnAndWait("third-thread", "third-turn");
  expect(runs.cachedCount()).toBe(0); runs.clear();
});

test("cancellation tombstone never expires while original physical cleanup is still pending", async () => {
  let now = 0; const runs = new ChatGptNativeRelayRuns<string>(10, 1, () => now), release = deferred<string>();
  const run = runs.getOrCreate("held", () => release.promise, scope);
  await Promise.resolve();
  const stop = runs.cancelTurnAndWait(scope.threadId, scope.turnId); now = 100;
  try { expect(() => runs.getOrCreate("late", async () => "bad", scope)).toThrow(); expect(runs.activeCount()).toBe(1); }
  finally { release.resolve("cleanup"); await run.entry.promise; await stop; runs.clear(); }
});

test("failed original cleanup remains failed on repeated Stop even after replay TTL", async () => {
  let now = 0; const runs = new ChatGptNativeRelayRuns<string>(10, 2, () => now);
  const failure = new Error("physical cleanup unconfirmed");
  const run = runs.getOrCreate("failed-cleanup", async () => { throw failure; }, scope);
  await expect(run.entry.promise).rejects.toThrow("cleanup unconfirmed");
  await expect(runs.cancelTurnAndWait(scope.threadId, scope.turnId)).rejects.toThrow("cleanup unconfirmed");
  now = 100;
  await expect(runs.cancelTurnAndWait(scope.threadId, scope.turnId)).rejects.toThrow("cleanup unconfirmed");
  expect(() => runs.getOrCreate("late", async () => "bad", scope)).toThrow(); runs.clear();
});

test("same execution key cannot be replayed under another turn scope", async () => {
  const runs = new ChatGptNativeRelayRuns<string>();
  await runs.getOrCreate("bound-key", async () => "ok", scope).entry.promise;
  expect(() => runs.getOrCreate("bound-key", async () => "bad", { ...scope, turnId: "foreign" })).toThrow(/identity mismatch/);
  runs.clear();
});

for (const cause of ["presentation", "transient", "late-success", "cleanup-failed"] as const) {
test(`adapter does not retry or emit after explicit Stop even when browser returns ${cause}`, async () => {
  const identity = { threadId: `thread-stop-${cause}`, turnId: `turn-stop-${cause}` };
  const provider: CodexProviderConfig = { adapter: "chatgpt-web", baseUrl: `browser://explicit-stop-${cause}`, chatgptWeb: { localToolsEnabled: false, proAvailable: true } };
  const worker = ChatGptBrowserWorker.forProvider(provider), original = worker.run.bind(worker), entered = deferred(), release = deferred();
  let starts = 0, browserSignal: AbortSignal | undefined;
  worker.run = async (turn: BrowserTurn) => {
    starts++; browserSignal = turn.abortSignal; entered.resolve(); await release.promise;
    if (cause === "late-success") return "unframed late answer";
    if (cause === "cleanup-failed") throw new ChatGptWebAdapterError("cleanup unconfirmed", {
      status: 503, errorType: "server_error", code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false,
      metadata: { cleanupConfirmed: false },
    });
    throw new ChatGptWebAdapterError("offline completed rejection", { status: 502, errorType: "server_error",
      code: cause === "presentation" ? "native_tool_presentation_unprotected" : "chatgpt_transient_generation_error",
      retryable: true, metadata: { generationComplete: true, toolDispatched: false } });
  };
  const request: CodexParsedRequest = { modelId: CHATGPT_WEB_MODEL_ID, stream: true, options: { reasoning: "max" },
    context: { tools: [{ name: "exec_command", description: "offline", parameters: { type: "object" } }], messages: [{ role: "user", content: "offline stop", timestamp: 1 }] },
    _rawBody: { prompt_cache_key: identity.threadId, client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: identity.threadId, turn_id: identity.turnId }) },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "offline stop" }], internal_chat_message_metadata_passthrough: { turn_id: identity.turnId } }] } };
  const events: Array<{ type: string }> = [];
  const run = createChatGptWebAdapter(provider).runTurn!(request, { headers: new Headers() }, e => events.push(e)).catch(e => e);
  try {
    await entered.promise;
    const stop = chatGptNativeRelayRuns.cancelTurnAndWait(identity.threadId, identity.turnId);
    expect(browserSignal?.aborted).toBe(true); release.resolve();
    if (cause === "cleanup-failed") {
      await expect(stop).rejects.toThrow("cleanup unconfirmed"); await run;
      expect(events.some(e => e.type === "error")).toBe(true);
    } else { await stop; expect((await run).name).toBe("AbortError"); }
    expect(starts).toBe(1);
    expect(events.some(e => ["tool_call_start", "text_delta", "done"].includes(e.type))).toBe(false);
  } finally { release.resolve(); await run; chatGptNativeRelayRuns.clear(); worker.run = original; }
});
}

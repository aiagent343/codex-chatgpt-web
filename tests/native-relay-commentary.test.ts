import { expect, test } from "bun:test";
import { parseRequest } from "../src/responses/parser";
import { buildResponseJSON } from "../src/bridge";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";
import { parseNativeToolRelayFrame, encodeNativeToolRelayFrame } from "../src/adapters/chatgpt-web/native-relay-frame";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { createChatGptWebAdapter, chatGptNativeRelayRuns } from "../src/adapters/chatgpt-web/index";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import type { AdapterEvent, CodexProviderConfig } from "../src/types";

const nonce = "0123456789abcdef0123456789abcdef";
const commentary = "I will inspect the requested file.\n进度说明不是完成。";
const request = (choice: "auto" | "none" | "required" = "auto") => parseRequest({
  model: CHATGPT_WEB_MODEL_ID, stream: true, tool_choice: choice,
  prompt_cache_key: "thread_commentary_fixture",
  client_metadata: { "x-codex-turn-metadata": JSON.stringify({thread_id:"thread_commentary_fixture",turn_id:"turn_commentary_fixture"}) },
  instructions: "Before using a tool, send a brief progress update.",
  tools: [{ type: "function", name: "inspect_fixture", parameters: {
    type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false,
  } }], input: [{ role: "user", content: "Inspect the fixture.", internal_chat_message_metadata_passthrough: {turn_id:"turn_commentary_fixture"} }],
});
const envelope = (extra: Record<string, unknown> = {}) => ({ nonce, decision: "tool_call",
  name: "inspect_fixture", arguments: { path: "C:\\fixture\\item.txt" }, ...extra });

test("native JSON preserves optional pre-tool commentary alongside the exact tool request", () => {
  const result = parseNativeToolRelayFrame(JSON.stringify(envelope({ commentary })), nonce, request());
  expect(result).toMatchObject({ type: "tool_calls", commentary,
    requests: [{ wireName: "inspect_fixture", arguments: { path: "C:\\fixture\\item.txt" } }] });
});

test("commentary does not relax nonce, field, tool-choice, tool-name or nonempty batch guards", () => {
  for (const extra of [{ commentary, nonce: "f".repeat(32) }, { commentary, unexpected: true },
    { commentary, name: "not_in_inventory" }, { commentary: null }, { commentary: 1 },
    { commentary: { text: "not a string" } }]) {
    expect(() => parseNativeToolRelayFrame(JSON.stringify(envelope(extra)), nonce, request())).toThrow();
  }
  expect(() => parseNativeToolRelayFrame(JSON.stringify(envelope({ commentary })), nonce, request("none"))).toThrow();
  expect(() => parseNativeToolRelayFrame(JSON.stringify({nonce, decision:"tool_calls", commentary, calls:[]}), nonce, request())).toThrow();
  expect(() => parseNativeToolRelayFrame(`{"nonce":"${nonce}","decision":"tool_call","commentary":"one","commentary":"two","name":"inspect_fixture","arguments":{"path":"x"}}`, nonce, request())).toThrow();
});

test("legacy tools and honest finals retain their existing meaning without commentary inference", () => {
  expect(parseNativeToolRelayFrame(JSON.stringify(envelope()), nonce, request())).not.toHaveProperty("commentary");
  const text = "I will explain why this request is blocked.";
  const final = encodeNativeToolRelayFrame({ decision: "final", content: text }, nonce);
  expect(parseNativeToolRelayFrame(final, nonce, request("none"))).toEqual({ type: "final", content: text });
  expect(() => parseNativeToolRelayFrame(final, nonce, request("required"))).toThrow();
});

test("compiler provides a native commentary representation only together with a tool call", () => {
  const compiled = compileChatGptWebPrompt(request(), { localToolsEnabled: false, proAvailable: true }, undefined, true, nonce);
  expect(compiled.text).toContain("optional root commentary string");
  expect(compiled.text).toContain("same decision must still contain the actual tool call");
  expect(compiled.text).toContain("DECISION_FINAL ends the outer Codex turn");
});

test("native Responses output orders commentary before tool call and reuses the settled call_id", async () => {
  const provider: CodexProviderConfig = { adapter: "chatgpt-web", baseUrl: `browser://commentary-fixture-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true } };
  const worker = ChatGptBrowserWorker.forProvider(provider), originalRun = worker.run.bind(worker);
  let starts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    starts++;
    const prepared = await turn.prepare();
    const token = prepared.text.match(/"relayNonce":"([a-f0-9]{32})"/)![1]!;
    prepared.release();
    return JSON.stringify(envelope({ nonce: token, commentary }));
  };
  try {
    const adapter = createChatGptWebAdapter(provider), parsed = request();
    const run = async () => { const events: AdapterEvent[] = [];
      await adapter.runTurn!(parsed, { headers: new Headers() }, event => events.push(event)); return events; };
    const events = await run(), replay = await run();
    expect(starts).toBe(1);
    expect(replay).toEqual(events);
    expect(events.filter(e => e.type === "error")).toHaveLength(0);
    expect(events.find(e => e.type === "text_delta")).toEqual({type:"text_delta",text:commentary,phase:"commentary"});
    expect(events.findIndex(e => e.type === "text_delta")).toBeLessThan(events.findIndex(e => e.type === "tool_call_start"));
    expect(events.at(-1)).toMatchObject({type:"done",stopReason:"tool_use",endTurn:false});
    const response = buildResponseJSON(events, CHATGPT_WEB_MODEL_ID) as {output:Array<Record<string,any>>};
    expect(response.output.map(i=>i.type)).toEqual(["message","function_call"]);
    expect(response.output[0]).toMatchObject({phase:"commentary",content:[{text:commentary}]});
    expect(response.output[1]).toMatchObject({name:"inspect_fixture",arguments:JSON.stringify(envelope().arguments)});
    expect(response.output.some(i=>i.phase==="final_answer")).toBe(false);
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

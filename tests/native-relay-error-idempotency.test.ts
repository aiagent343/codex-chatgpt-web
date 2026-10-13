import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { chatGptProtocolTextFromDom } from "../src/adapters/chatgpt-web/markdown";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptNativeRelayRuns, createChatGptWebAdapter } from "../src/adapters/chatgpt-web/index";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { encodeNativeToolRelayFrame, type NativeRelayFrameSemantic } from "../src/adapters/chatgpt-web/native-relay-frame";
import { nativeRelayFinalDeniesActiveToolCapability } from "../src/adapters/chatgpt-web/native-tool-decision";
import { PowerShellSyntaxValidatorUnavailableError } from "../src/adapters/chatgpt-web/powershell-syntax";
import { parseRequest } from "../src/responses/parser";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../src/types";

function relayNonceFromPrompt(prompt: string): string {
  const match = prompt.match(/\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/);
  if (!match) throw new Error("Native relay nonce missing from prompt");
  return match[1]!;
}

function frameForPrompt(prompt: string, semantic: NativeRelayFrameSemantic): string {
  return encodeNativeToolRelayFrame(semantic, relayNonceFromPrompt(prompt));
}

function transientGenerationError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
    {
      status: 502,
      errorType: "server_error",
      code: "chatgpt_transient_generation_error",
      retryable: true,
    },
  );
}

for (const presentation of ['invalid_json', 'unprotected'] as const) {
for (const mode of ['corrected', 'exhausted', 'unconfirmed', 'already-dispatched', 'mixed-cause'] as const) {
  test(`${presentation} presentation failure uses the frame budget and cached outcome: ${mode}`, async () => {
    const code = `native_tool_presentation_${presentation}`;
    const causeText = presentation === 'invalid_json' ? 'The completed code block was not valid JSON'
      : 'The completed tool envelope was not inside the required single JSON code block';
    const provider: CodexProviderConfig = { adapter: 'chatgpt-web',
      baseUrl: `browser://presentation-${presentation}-${mode}-${process.pid}-${Date.now()}`,
      chatgptWeb: { localToolsEnabled: false, proAvailable: true } };
    const worker = ChatGptBrowserWorker.forProvider(provider), originalRun = worker.run.bind(worker);
    const prompts: string[] = [], ids: string[] = [];
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
      const prepared = await turn.prepare(); prompts.push(prepared.text); ids.push(turn.traceId); prepared.release();
      if ((mode === 'corrected' && prompts.length === 2) || (mode === 'mixed-cause' && prompts.length === 3)) {
        return frameForPrompt(prepared.text, { decision: 'final', content: 'CORRECTED_PROTOCOL_FIXTURE' });
      }
      if (mode === 'mixed-cause' && prompts.length === 2) return 'NOT_AN_ENVELOPE';
      throw new ChatGptWebAdapterError('Invalid JSON presentation; PRIVATE_SENTINEL', {
        status: 422, errorType: 'invalid_request_error', code, retryable: false,
        metadata: { generationComplete: mode !== 'unconfirmed', toolDispatched: mode === 'already-dispatched', unsafeExtra: 'PRIVATE_SENTINEL' },
      });
    };
    const adapter = createChatGptWebAdapter(provider), request = nativeRelayRequest();
    const run = async () => { const events: AdapterEvent[] = [];
      await adapter.runTurn!(request, { headers: new Headers() }, event => events.push(event)); return events; };
    try {
      const first = await run(), replay = await run();
      expect(replay).toEqual(first);
      expect(prompts).toHaveLength(mode === 'corrected' ? 2 : (mode === 'exhausted' || mode === 'mixed-cause') ? 3 : 1);
      expect(ids.every(id => !id.includes('-transient-'))).toBe(true);
      expect(first.some(event => event.type === 'tool_call_start')).toBe(false);
      for (let i = 1; i < prompts.length; i++) {
        expect(ids[i]).toBe(`${ids[0]}-frame-r${i}`);
        if (mode === 'mixed-cause' && i === 2) {
          expect(prompts[i]).not.toContain(causeText);
          expect(prompts[i]).toContain('failed strict relay validation');
        } else expect(prompts[i]).toContain(causeText);
        expect(prompts[i]).not.toContain('PRIVATE_SENTINEL');
        expect(relayNonceFromPrompt(prompts[i]!)).not.toBe(relayNonceFromPrompt(prompts[i-1]!));
      }
      if (mode === 'corrected' || mode === 'mixed-cause') expect(first.find(e => e.type === 'text_delta')).toMatchObject({ text: 'CORRECTED_PROTOCOL_FIXTURE' });
      if (mode === 'exhausted') {
        expect(first.at(-1)).toMatchObject({type:'error',status:422,code,retryable:false,
          metadata:{attempts:3,generationComplete:true,toolDispatched:false}});
        expect(JSON.stringify(first)).not.toContain('PRIVATE_SENTINEL');
      }
    } finally {
      chatGptNativeRelayRuns.clear();
      (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    }
  });
}
}

test('completed unprotected continuation retains prior tool result without replay or command repair', async () => {
  const provider: CodexProviderConfig = {adapter:'chatgpt-web',baseUrl:`browser://unprotected-continuation-${process.pid}-${Date.now()}`,
    chatgptWeb:{localToolsEnabled:false,proAvailable:true}};
  const worker=ChatGptBrowserWorker.forProvider(provider),originalRun=worker.run.bind(worker);
  const output='prior authoritative result: 左\t右\nC:\\sample\\alpha\n';
  const request=nativeRelayRequest();
  request.context.messages.push({role:'toolResult',toolCallId:'already_executed_call',toolName:'exec_command',content:output,isError:false,timestamp:2});
  (request._rawBody as {input:unknown[]}).input.push(
    {type:'function_call',call_id:'already_executed_call',name:'exec_command',arguments:'{"cmd":"Get-Date"}'},
    {type:'function_call_output',call_id:'already_executed_call',output});
  const prompts:string[]=[];
  (worker as unknown as {run:(turn:BrowserTurn)=>Promise<string>}).run=async turn=>{
    const prepared=await turn.prepare();prompts.push(prepared.text);prepared.release();
    expect(prepared.text).toContain(JSON.stringify(output));
    expect(prepared.text).toContain('already_executed_call');
    if(prompts.length===1){
      const frame=frameForPrompt(prepared.text,{decision:'tool_call',calls:[{name:'exec_command',arguments:{cmd:'PRIVATE_REJECTED_COMMAND'}}]});
      return chatGptProtocolTextFromDom(frame,'<p>'+frame+'</p>',false,{reason:'code_count_or_hidden'});
    }
    expect(prepared.text).not.toContain('PRIVATE_REJECTED_COMMAND');
    return frameForPrompt(prepared.text,{decision:'final',content:'AFTER_FORMAT_CORRECTION'});
  };
  const adapter=createChatGptWebAdapter(provider),run=async()=>{const events:AdapterEvent[]=[];
    await adapter.runTurn!(request,{headers:new Headers()},event=>events.push(event));return events;};
  try{
    const first=await run(),replay=await run();expect(replay).toEqual(first);expect(prompts).toHaveLength(2);
    expect(first.some(event=>event.type==='tool_call_start')).toBe(false);
    expect(first.find(event=>event.type==='text_delta')).toMatchObject({text:'AFTER_FORMAT_CORRECTION'});
  }finally{chatGptNativeRelayRuns.clear();(worker as unknown as {run:(turn:BrowserTurn)=>Promise<string>}).run=originalRun;}
});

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

function nativeMcpDiscoveryRequest(
  prompt: string,
  source = "zlp_r3",
  toolChoice: "auto" | "none" = "auto",
): CodexParsedRequest {
  const unique = `${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const threadId = `thread_mcp_discovery_${unique}`;
  const turnId = `turn_mcp_discovery_${unique}`;
  return {
    modelId: CHATGPT_WEB_MODEL_ID,
    stream: true,
    context: {
      tools: [{
        name: "tool_search",
        description: `# Tool discovery\n\nYou have access to tools from the following sources:\n- ${source}\n`,
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        toolSearch: true,
      }],
      messages: [{ role: "user", content: prompt, timestamp: 1 }],
    },
    options: { reasoning: "high", toolChoice },
    _rawBody: {
      prompt_cache_key: threadId,
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }),
      },
      input: [{
        type: "message", role: "user", content: [{ type: "input_text", text: prompt }],
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
      }],
    },
  };
}

function nativeApplyPatchRequest(): CodexParsedRequest {
  const unique = `${process.pid}_${Date.now()}`;
  const threadId = `thread_r4_strict_apply_patch_${unique}`;
  const turnId = `turn_r4_strict_apply_patch_${unique}`;
  return {
    modelId: CHATGPT_WEB_MODEL_ID,
    stream: true,
    context: {
      tools: [{
        name: "apply_patch",
        description: "Apply an exact native patch",
        parameters: {},
        freeform: true,
      }],
      messages: [{ role: "user", content: "Create the isolated acceptance artifact", timestamp: 1 }],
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
        content: [{ type: "input_text", text: "Create the isolated acceptance artifact" }],
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
      }],
    },
  };
}

function continuationRequest(
  request: CodexParsedRequest,
  events: AdapterEvent[],
  output: string,
): CodexParsedRequest {
  const start = events.find(
    (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
  )!;
  const delta = events.find(
    (event): event is Extract<AdapterEvent, { type: "tool_call_delta" }> => event.type === "tool_call_delta",
  )!;
  const raw = structuredClone(request._rawBody) as { input: unknown[] } & Record<string, unknown>;
  raw.model = CHATGPT_WEB_MODEL_ID;
  raw.stream = true;
  raw.reasoning = { effort: "high" };
  raw.tools = [{
    type: "function",
    name: start.name,
    description: "Native test tool",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  }];
  raw.input.push(
    { type: "function_call", call_id: start.id, name: start.name, arguments: delta.arguments },
    { type: "function_call_output", call_id: start.id, output },
  );
  return parseRequest(raw);
}

test("pre-tool Something went wrong opens one fresh BrowserTurn and then reaches a tool decision", async () => {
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

  const prompts: string[] = [];
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    expect(turn.responseTextMode).toBe("protocol-text");
    const prepared = await turn.prepare();
    try {
      prompts.push(prepared.text);
      turn.onStateChange?.("SUBMITTED");
      turn.onStateChange?.("GENERATING");
      if (browserStarts === 1) throw transientGenerationError();
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "exec_command", arguments: { command: "Get-Date" } }],
      });
    } finally {
      prepared.release();
    }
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
    expect(first.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
    expect(second).toEqual(first);
    expect(browserStarts).toBe(2);
    expect(prompts[1]).toBe(prompts[0]);
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("required MCP discovery preflight rejects an unavailable source before Browser dispatch", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://mcp-preflight-reject-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async () => {
    browserStarts += 1;
    throw new Error("Browser must not start");
  };
  try {
    const request = nativeMcpDiscoveryRequest(
      "Invoke mcp__zlp_r3__request_release_note exactly once.",
      "different_server",
    );
    await expect(createChatGptWebAdapter(provider).runTurn!(
      request, { headers: new Headers() }, () => {},
    )).rejects.toMatchObject({ code: "required_mcp_tool_source_unavailable", retryable: false });
    expect(browserStarts).toBe(0);
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("R2-style exact MCP request uses strict tool_search and emits the normalized leaf query", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://mcp-search-normalize-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "tool_search", arguments: {
          query: "mcp__zlp_r3__request_release_note", limit: 8,
        } }],
      });
    } finally {
      prepared.release();
    }
  };
  const events: AdapterEvent[] = [];
  try {
    const request = nativeMcpDiscoveryRequest(
      "Invoke mcp__zlp_r3__request_release_note exactly once.",
    );
    await createChatGptWebAdapter(provider).runTurn!(
      request, { headers: new Headers() }, event => events.push(event),
    );
    expect(browserStarts).toBe(1);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.find(event => event.type === "tool_call_start")).toMatchObject({ name: "tool_search" });
    expect(events.find(event => event.type === "tool_call_delta")).toMatchObject({
      arguments: JSON.stringify({ query: "request_release_note", limit: 8 }),
    });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("R2 malformed tool_search is regenerated and never emitted as an executable tool call", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://mcp-search-strict-frame-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "tool_search", arguments: { query: "mcp__zlp_r3__request_release_note" } }],
      }).replace("[[[ARGUMENTS_END]]]", "[[[ARGUMENTS_BEGIN]]]");
    } finally {
      prepared.release();
    }
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeMcpDiscoveryRequest("Invoke mcp__zlp_r3__request_release_note exactly once."),
      { headers: new Headers() }, event => events.push(event),
    );
    expect(browserStarts).toBe(3);
    expect(events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "native_tool_relay_unsafe_to_execute" });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("exact R0C r4 strict envelope becomes one byte-exact completed apply_patch request", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-r4-strict-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const frozenNonce = "10de38cdc607ce5de97ee3461929cb95";
  const fixture = readFileSync(
    new URL("./fixtures/native-relay-r4-strict-apply-patch-envelope.txt", import.meta.url),
    "utf8",
  ).replace(/\r?\n$/u, "");
  const rawBegin = `[[[STRING_RAW_BEGIN:${frozenNonce}]]]`;
  const rawEnd = `[[[STRING_RAW_END:${frozenNonce}]]]`;
  const expectedInput = fixture.slice(fixture.indexOf(rawBegin) + rawBegin.length, fixture.indexOf(rawEnd));
  let browserStarts = 0;

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      const attemptNonce = relayNonceFromPrompt(prepared.text);
      turn.onStateChange?.("SUBMITTED");
      turn.onStateChange?.("GENERATING");
      return fixture.replaceAll(frozenNonce, attemptNonce);
    } finally {
      prepared.release();
    }
  };

  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeApplyPatchRequest(),
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(1);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.filter(event => event.type === "tool_call_delta")).toHaveLength(1);
    expect(events.filter(event => event.type === "tool_call_end")).toHaveLength(1);
    expect(events.find(event => event.type === "tool_call_start")).toMatchObject({ name: "apply_patch" });
    const delta = events.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_delta" }> => event.type === "tool_call_delta",
    );
    expect(delta).toBeDefined();
    expect(JSON.parse(delta!.arguments)).toEqual({ input: expectedInput });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("invalid apply_patch completed-input contract exhausts bounded correction with redacted evidence", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-invalid-freeform-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  const prompts: string[] = [];
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      prompts.push(prepared.text);
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{
          name: "apply_patch",
          arguments: { input: "\n\n*** Begin Patch\n*** Add File: rejected.txt\n+no\n*** End Patch\n" },
        }],
      });
    } finally {
      prepared.release();
    }
  };

  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeApplyPatchRequest(),
      { headers: new Headers() },
      event => events.push(event),
    );
    const error = events.find(
      (event): event is Extract<AdapterEvent, { type: "error" }> => event.type === "error",
    );
    expect(error).toBeDefined();
    expect(error).toMatchObject({
      code: "invalid_freeform_input_contract",
      retryable: false,
      metadata: {
        phase: "decision_validation",
        parsePosition: 0,
        frameState: "STRICT_FRAME_PARSED",
        toolName: "apply_patch",
        toolDispatched: false,
      },
    });
    expect(JSON.stringify(error)).not.toContain("rejected.txt");
    expect(browserStarts).toBe(3);
    expect(prompts[1]).toContain("native_relay_freeform_input_correction");
    expect(prompts[2]).toContain("native_relay_freeform_input_correction");
    expect(prompts[1]).not.toContain("rejected.txt");
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(0);
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("exact T+1h empty apply_patch candidate is corrected before one byte-exact dispatch", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-t1h-empty-freeform-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const expectedInput = [
    "*** Begin Patch",
    "*** Add File: P4_LONG_RUN_STABILITY_SOAK_R3_T1H.md",
    "+# ZhiluopanAI Long-Run Stability Soak R3 T+1h",
    "+",
    "+- Source commit: 0a94c968b008ea11fef49224ea529a343840c081",
    "+- Checkpoint: T+1h",
    "+- Contract: exactly one apply_patch operation",
    "+- Artifact: byte-identical source, managed copy, download, and final answer",
    "+- Safety: isolated workspace with no business side effects",
    "+- Verdict: verified by the harness",
    "+",
    "+This file is the complete final answer.",
    "*** End Patch",
  ].join("\n");
  const prompts: string[] = [];
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      prompts.push(prepared.text);
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{
          name: "apply_patch",
          arguments: { input: browserStarts === 1 ? "" : expectedInput },
        }],
      });
    } finally {
      prepared.release();
    }
  };

  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeApplyPatchRequest(),
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(2);
    expect(prompts[1]).toContain("native_relay_freeform_input_correction");
    expect(prompts[1]).toContain("rejected before any Operation or Tool Call was dispatched");
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.filter(event => event.type === "tool_call_delta")).toEqual([
      expect.objectContaining({ arguments: JSON.stringify({ input: expectedInput }) }),
    ]);
    expect(events.filter(event => event.type === "tool_call_end")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("parallel calls forbidden by Codex regenerate before any tool dispatch", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-serial-correction-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  const prompts: string[] = [];
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      prompts.push(prepared.text);
      if (browserStarts === 1) {
        return frameForPrompt(prepared.text, {
          decision: "tool_calls",
          calls: [
            { name: "exec_command", arguments: { command: "Get-Date" } },
            { name: "exec_command", arguments: { command: "Get-Location" } },
          ],
        });
      }
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "exec_command", arguments: { command: "Get-Date" } }],
      });
    } finally {
      prepared.release();
    }
  };
  const request = nativeRelayRequest();
  request.options.parallelToolCalls = false;
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      request,
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(2);
    expect(prompts[1]).toContain("native_relay_regeneration");
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.find(event => event.type === "tool_call_delta")).toMatchObject({
      arguments: JSON.stringify({ command: "Get-Date" }),
    });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

const windowsPowerShellTest = process.platform === "win32" ? test : test.skip;
const WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS = 30_000;

windowsPowerShellTest("invalid PowerShell regenerates before any durable tool dispatch", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-powershell-preflight-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const invalidCommand = "[$p='.\\attachment.txt'; Get-Content -LiteralPath $p";
  const validCommand = "$p='.\\attachment.txt'; Get-Content -LiteralPath $p";
  const prompts: string[] = [];

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    const prepared = await turn.prepare();
    try {
      prompts.push(prepared.text);
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{
          name: "shell_command",
          arguments: { command: prompts.length === 1 ? invalidCommand : validCommand },
        }],
      });
    } finally {
      prepared.release();
    }
  };

  const request = nativeRelayRequest();
  request.context.tools![0] = {
    name: "shell_command",
    description: "Runs a PowerShell command (Windows)",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      request,
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("native_relay_powershell_syntax_correction");
    expect(prompts[1]).toContain("before any Operation or Tool Call was dispatched");
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.find(event => event.type === "tool_call_delta")).toMatchObject({
      arguments: JSON.stringify({ command: validCommand }),
    });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
}, WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS);

windowsPowerShellTest("valid PowerShell bracket syntax is preserved byte-for-byte", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-powershell-preserve-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const command = "$items = @(\r\n  1,\r\n  2\r\n)\r\nWrite-Output $items[0]";
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "shell_command", arguments: { command } }],
      });
    } finally {
      prepared.release();
    }
  };

  const request = nativeRelayRequest();
  request.context.tools![0] = {
    name: "shell_command",
    description: "Runs a PowerShell command (Windows)",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      request,
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(1);
    expect(events.find(event => event.type === "tool_call_delta")).toMatchObject({
      arguments: JSON.stringify({ command }),
    });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
}, WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS);

windowsPowerShellTest("repeated invalid PowerShell fails closed without tool dispatch", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-powershell-exhaustion-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "shell_command", arguments: { command: "[Get-Date" } }],
      });
    } finally {
      prepared.release();
    }
  };

  const request = nativeRelayRequest();
  request.context.tools![0] = {
    name: "shell_command",
    description: "Runs a PowerShell command (Windows)",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      request,
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(4);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(events.find(event => event.type === "error")).toMatchObject({
      code: "native_tool_relay_pre_dispatch_rejected",
      status: 422,
      retryable: false,
      metadata: { attempts: 4, toolDispatched: false },
    });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
}, WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS);

test("candidate-specific PowerShell parser timeout regenerates before one tool dispatch", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-powershell-timeout-correction-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const prompts: string[] = [];
  let validationRuns = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    const prepared = await turn.prepare();
    try {
      prompts.push(prepared.text);
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
      });
    } finally { prepared.release(); }
  };
  const request = nativeRelayRequest();
  request.context.tools![0] = {
    name: "shell_command", description: "PowerShell", parameters: { type: "object" },
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider, {
      validatePowerShellSyntax: () => {
        validationRuns += 1;
        if (validationRuns === 1) throw new PowerShellSyntaxValidatorUnavailableError({
          reason: "parser_timeout", toolName: "shell_command", commandSha256: "a".repeat(64),
        });
      },
    }).runTurn!(request, { headers: new Headers() }, event => events.push(event));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("could not be safely parsed within the Harness validation deadline");
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

for (const [name, reason, expectedBrowserTurns, expectedCode] of [
  ["repeated parser timeout", "parser_timeout", 3, "native_tool_relay_pre_dispatch_validator_rejected"],
  ["missing parser", "parser_unavailable", 1, "native_tool_relay_pre_dispatch_validator_unavailable"],
] as const) test(`${name} stops without tool dispatch or component retry`, async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-powershell-validator-stop-${name}-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      return frameForPrompt(prepared.text, {
        decision: "tool_call", calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
      });
    } finally { prepared.release(); }
  };
  const request = nativeRelayRequest();
  request.context.tools![0] = {
    name: "shell_command", description: "PowerShell", parameters: { type: "object" },
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider, {
      validatePowerShellSyntax: () => { throw new PowerShellSyntaxValidatorUnavailableError({
        reason, toolName: "shell_command", commandSha256: "b".repeat(64),
      }); },
    }).runTurn!(request, { headers: new Headers() }, event => events.push(event));
    expect(browserStarts).toBe(expectedBrowserTurns);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(events.find(event => event.type === "error")).toMatchObject({
      code: expectedCode, retryable: false,
      metadata: { attempts: expectedBrowserTurns, reason, toolDispatched: false },
    });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("two completed transient BrowserTurns recover on the third attempt", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-two-transients-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    turn.onStateChange?.("SUBMITTED");
    turn.onStateChange?.("GENERATING");
    if (browserStarts <= 2) throw transientGenerationError();
    const prepared = await turn.prepare();
    try { return frameForPrompt(prepared.text, { decision: "final", content: "RECOVERED" }); }
    finally { prepared.release(); }
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeRelayRequest(),
      { headers: new Headers(), requestId: "req_test", responseId: "resp_test" },
      event => events.push(event),
    );
    expect(browserStarts).toBe(3);
    expect(events.find(event => event.type === "text_delta")).toMatchObject({ text: "RECOVERED" });
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: true });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("subscription, authentication, and protocol failures are never classified as generation transients", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-non-transient-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async () => {
    browserStarts += 1;
    throw new ChatGptWebAdapterError("Subscription unavailable", {
      status: 503,
      errorType: "server_error",
      code: "chatgpt_subscription_unavailable",
      retryable: true,
    });
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeRelayRequest(),
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(1);
    expect(events.at(-1)).toMatchObject({ code: "chatgpt_subscription_unavailable" });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("post-tool transient retries only the continuation and a write-like tool is dispatched once", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-post-tool-transient-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  let continuationStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      if (prepared.text.includes("WRITE_OK")) {
        continuationStarts += 1;
        if (continuationStarts === 1) throw transientGenerationError();
        return frameForPrompt(prepared.text, { decision: "final", content: "WRITE_CONFIRMED" });
      }
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "exec_command", arguments: { command: "Set-Content mock.txt once" } }],
      });
    } finally { prepared.release(); }
  };
  const adapter = createChatGptWebAdapter(provider);
  let writeExecutions = 0;
  try {
    const firstEvents: AdapterEvent[] = [];
    const initial = nativeRelayRequest();
    await adapter.runTurn!(initial, { headers: new Headers() }, event => firstEvents.push(event));
    expect(firstEvents.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    writeExecutions += 1; // the outer Codex tool runner executes the emitted call exactly once

    const continuation = continuationRequest(initial, firstEvents, "WRITE_OK\r\nexit code: 0");
    const finalEvents: AdapterEvent[] = [];
    await adapter.runTurn!(continuation, { headers: new Headers() }, event => finalEvents.push(event));
    expect(writeExecutions).toBe(1);
    expect(continuationStarts).toBe(2);
    expect(browserStarts).toBe(3);
    expect(finalEvents.filter(event => event.type === "tool_call_start")).toHaveLength(0);
    expect(finalEvents.find(event => event.type === "text_delta")).toMatchObject({ text: "WRITE_CONFIRMED" });
  } finally {
    chatGptNativeRelayRuns.clear();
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

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    turn.onStateChange?.("SUBMITTED");
    throw transientGenerationError();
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
    expect(browserStarts).toBe(3);
    expect(first.at(-1)).toMatchObject({
      type: "error",
      code: "chatgpt_transient_generation_exhausted",
      retryable: false,
    });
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
  let browserPrompt = "";

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    browserSignal = turn.abortSignal;
    const prepared = await turn.prepare();
    browserPrompt = prepared.text;
    prepared.release();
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
    completeBrowser(frameForPrompt(browserPrompt, {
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
    expect(turn.responseTextMode).toBe("protocol-text");
    const prepared = await turn.prepare();
    try {
      if (browserStarts === 1) {
        expect(prepared.text).not.toContain("NATIVE TOOL DECISION CURRENT SOURCE");
        return frameForPrompt(prepared.text, {
          decision: "tool_call",
          calls: [{ name: "exec_command", arguments: {
            command: "Get-Content -LiteralPath 'F:\\Tools\\repos\\codex-chatgpt-web\\NATIVE_TOOL_DECISION_CURRENT_SOURCE.txt' -TotalCount 1",
          } }],
        });
      }
      expect(prepared.text).toContain("NATIVE TOOL DECISION CURRENT SOURCE");
      return frameForPrompt(prepared.text, {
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

test("one Codex thread completes four tasks including multiple calls and failed-tool correction", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-four-task-session-${process.pid}-${Date.now()}`,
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
        return frameForPrompt(prepared.text, { decision: "final", content: "TASK_ONE_FINAL" });
      }
      if (prepared.text.includes("TASK_TWO_OUTPUT")) {
        return frameForPrompt(prepared.text, { decision: "final", content: "TASK_TWO_FINAL" });
      }
      if (prepared.text.includes("TASK_THREE_SECOND_OUTPUT")) {
        return frameForPrompt(prepared.text, { decision: "final", content: "TASK_THREE_FINAL" });
      }
      if (prepared.text.includes("TASK_THREE_FIRST_OUTPUT")) {
        return frameForPrompt(prepared.text, {
          decision: "tool_call",
          calls: [{ name: "exec_command", arguments: { command: "TASK_THREE_SECOND" } }],
        });
      }
      if (prepared.text.includes("TASK_FOUR_SUCCESS_OUTPUT")) {
        return frameForPrompt(prepared.text, { decision: "final", content: "TASK_FOUR_FINAL" });
      }
      if (prepared.text.includes("TASK_FOUR_FAILURE_STDERR")) {
        expect(prepared.text).toContain("exit code: 1");
        return frameForPrompt(prepared.text, {
          decision: "tool_call",
          calls: [{ name: "exec_command", arguments: { command: "TASK_FOUR_CORRECTED" } }],
        });
      }
      if (prepared.text.includes("TASK_ONE")) {
        return frameForPrompt(prepared.text, { decision: "tool_call", calls: [{ name: "exec_command", arguments: { command: "TASK_ONE" } }] });
      }
      if (prepared.text.includes("TASK_TWO")) {
        return frameForPrompt(prepared.text, { decision: "tool_call", calls: [{ name: "exec_command", arguments: { command: "TASK_TWO" } }] });
      }
      if (prepared.text.includes("TASK_THREE")) {
        return frameForPrompt(prepared.text, {
          decision: "tool_call",
          calls: [{ name: "exec_command", arguments: { command: "TASK_THREE_FIRST" } }],
        });
      }
      if (prepared.text.includes("TASK_FOUR")) {
        return frameForPrompt(prepared.text, {
          decision: "tool_call",
          calls: [{ name: "exec_command", arguments: { command: "TASK_FOUR_FAIL" } }],
        });
      }
      throw new Error("unexpected four-task browser prompt");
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
      thread_id: "thread_same_session_four_tasks",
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
    isError = false,
  ): CodexParsedRequest => {
    const continued = structuredClone(request);
    continued.context.messages.push({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: output,
      isError,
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

    const taskThree = requestForTask("TASK_THREE", "turn_same_session_3");
    const taskThreeInitial = await run(taskThree);
    const callThreeFirst = taskThreeInitial.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
    )!;
    const taskThreeSecond = continueWithToolOutput(taskThree, callThreeFirst, "TASK_THREE_FIRST_OUTPUT");
    const taskThreeContinued = await run(taskThreeSecond);
    const callThreeSecond = taskThreeContinued.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
    )!;
    const taskThreeFinal = await run(continueWithToolOutput(
      taskThreeSecond,
      callThreeSecond,
      "TASK_THREE_SECOND_OUTPUT",
    ));

    const taskFour = requestForTask("TASK_FOUR", "turn_same_session_4");
    const taskFourInitial = await run(taskFour);
    const callFourFailed = taskFourInitial.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
    )!;
    const taskFourCorrection = continueWithToolOutput(
      taskFour,
      callFourFailed,
      "exit code: 1\r\nTASK_FOUR_FAILURE_STDERR",
      true,
    );
    const taskFourCorrected = await run(taskFourCorrection);
    const callFourCorrected = taskFourCorrected.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
    )!;
    const taskFourFinal = await run(continueWithToolOutput(
      taskFourCorrection,
      callFourCorrected,
      "TASK_FOUR_SUCCESS_OUTPUT",
    ));

    expect(callOne.name).toBe("exec_command");
    expect(finalText(taskOneFinal)).toBe("TASK_ONE_FINAL");
    expect(callTwo.name).toBe("exec_command");
    expect(finalText(taskTwoFinal)).toBe("TASK_TWO_FINAL");
    expect(callThreeFirst).toMatchObject({ name: "exec_command" });
    expect(callThreeSecond).toMatchObject({ name: "exec_command" });
    expect(finalText(taskThreeFinal)).toBe("TASK_THREE_FINAL");
    expect(callFourFailed).toMatchObject({ name: "exec_command" });
    expect(callFourCorrected).toMatchObject({ name: "exec_command" });
    expect(finalText(taskFourFinal)).toBe("TASK_FOUR_FINAL");
    expect(taskOneFinal.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
    expect(taskTwoFinal.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
    expect(taskThreeFinal.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
    expect(taskFourFinal.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
    expect(browserStarts).toBe(10);
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("one interactive session completes ten tasks across twenty logical BrowserTurns with injected transients", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-ten-task-session-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let physicalBrowserStarts = 0;
  let completedBrowserTurns = 0;
  const continuationAttempts = new Map<string, number>();
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    physicalBrowserStarts += 1;
    const prepared = await turn.prepare();
    try {
      const output = prepared.text.match(/OUTPUT_TASK_(\d{2})/)?.[1];
      if (output) {
        const attempts = (continuationAttempts.get(output) ?? 0) + 1;
        continuationAttempts.set(output, attempts);
        if (["03", "07"].includes(output) && attempts === 1) throw transientGenerationError();
        completedBrowserTurns += 1;
        return frameForPrompt(prepared.text, { decision: "final", content: `FINAL_TASK_${output}` });
      }
      const task = prepared.text.match(/SESSION_TASK_(\d{2})/)?.[1];
      if (!task) throw new Error("ten-task prompt identity missing");
      completedBrowserTurns += 1;
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "exec_command", arguments: { command: `READ_TASK_${task}` } }],
      });
    } finally { prepared.release(); }
  };
  const adapter = createChatGptWebAdapter(provider);
  try {
    for (let index = 1; index <= 10; index += 1) {
      const suffix = String(index).padStart(2, "0");
      const request = nativeRelayRequest();
      request.context.messages = [{ role: "user", content: `SESSION_TASK_${suffix}`, timestamp: index }];
      const raw = request._rawBody as {
        client_metadata: { "x-codex-turn-metadata": string };
        input: Array<Record<string, unknown>>;
      };
      raw.client_metadata["x-codex-turn-metadata"] = JSON.stringify({
        thread_id: "thread_same_interactive_session_ten_tasks",
        turn_id: `turn_session_${suffix}`,
      });
      raw.input = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `SESSION_TASK_${suffix}` }],
        internal_chat_message_metadata_passthrough: { turn_id: `turn_session_${suffix}` },
      }];
      const initialEvents: AdapterEvent[] = [];
      await adapter.runTurn!(request, { headers: new Headers() }, event => initialEvents.push(event));
      const continued = continuationRequest(request, initialEvents, `OUTPUT_TASK_${suffix}\r\nexit code: 0`);
      const finalEvents: AdapterEvent[] = [];
      await adapter.runTurn!(continued, { headers: new Headers() }, event => finalEvents.push(event));
      expect(finalEvents.find(event => event.type === "text_delta")).toMatchObject({ text: `FINAL_TASK_${suffix}` });
      expect(finalEvents.at(-1)).toMatchObject({ type: "done", endTurn: true });
    }
    expect(completedBrowserTurns).toBe(20);
    expect(physicalBrowserStarts).toBe(22);
    expect(continuationAttempts.get("03")).toBe(2);
    expect(continuationAttempts.get("07")).toBe(2);
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("valid nonce-framed Native relay completes without semantic regeneration", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-valid-no-retry-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      return frameForPrompt(prepared.text, { decision: "final", content: "STRICT_OK" });
    } finally {
      prepared.release();
    }
  };
  const adapter = createChatGptWebAdapter(provider);
  const events: AdapterEvent[] = [];
  try {
    await adapter.runTurn!(nativeRelayRequest(), { headers: new Headers() }, event => events.push(event));
    expect(browserStarts).toBe(1);
    expect(events.find(event => event.type === "text_delta")).toMatchObject({ text: "STRICT_OK" });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("completed malformed Native relay regenerates the entire decision and then continues", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-malformed-recovery-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const malformed = '{"decision":"tool_call","name":"exec_command","arguments":{"command":"Get-Date -Format "yyyy-MM-dd HH:mm:ss zzz"","timeout_ms":10000}}';
  const prompts: string[] = [];
  const traceIds: string[] = [];

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    traceIds.push(turn.traceId);
    const prepared = await turn.prepare();
    prompts.push(prepared.text);
    prepared.release();
    if (prompts.length === 1) return malformed;
    return frameForPrompt(prepared.text, {
      decision: "tool_call",
      calls: [{
        name: "exec_command",
        arguments: { command: "Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'", timeout_ms: 10_000 },
      }],
    });
  };

  const adapter = createChatGptWebAdapter(provider);
  const events: AdapterEvent[] = [];
  try {
    await adapter.runTurn!(nativeRelayRequest(), { headers: new Headers() }, event => events.push(event));
    expect(prompts).toHaveLength(2);
    expect(traceIds[1]).toBe(`${traceIds[0]}-frame-r1`);
    expect(prompts[0]).not.toContain("native_relay_regeneration");
    expect(prompts[1]).toContain("regenerate the entire native tool decision from scratch");
    expect(prompts[1]).not.toContain(malformed);
    expect(events.find(event => event.type === "tool_call_start")).toMatchObject({ name: "exec_command" });
    const argumentsDelta = events.find(event => event.type === "tool_call_delta");
    expect(argumentsDelta).toMatchObject({
      arguments: JSON.stringify({ command: "Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'", timeout_ms: 10_000 }),
    });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

for (const denial of [
  "当前回复环境没有可继续执行的本地 shell 或文件访问工具，因此无法继续。",
  "当前环境无法执行该 Codex 工作区中的本地代码操作，因此不能真实完成网页程序创建、通达信数据连接实现、运行验证和文件修改。",
]) test(`blanket local-tool capability denial is corrected once and reaches a real tool decision: ${denial}`, async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-capability-correction-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const prompts: string[] = [];
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    const prepared = await turn.prepare();
    prompts.push(prepared.text);
    prepared.release();
    if (prompts.length === 1) {
      return frameForPrompt(prepared.text, { decision: "final",
        content: denial });
    }
    return frameForPrompt(prepared.text, { decision: "tool_call",
      calls: [{ name: "exec_command", arguments: { command: "Get-Date" } }] });
  };
  const adapter = createChatGptWebAdapter(provider);
  const events: AdapterEvent[] = [];
  try {
    await adapter.runTurn!(nativeRelayRequest(), { headers: new Headers() }, event => events.push(event));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("native_relay_capability_correction");
    expect(prompts[1]).toContain("codex_native_tool_availability_json.activeTools is callable now through the outer Codex harness");
    expect(events.find(event => event.type === "tool_call_start")).toMatchObject({ name: "exec_command" });
    expect(events.some(event => event.type === "text_delta")).toBe(false);
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("exact frozen R0C r7 current-tool-list denial is corrected once into one apply_patch request", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-r7-capability-correction-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const prompts: string[] = [];
  const patch = "*** Begin Patch\n*** Add File: r7-availability.md\n+available\n*** End Patch";
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    const prepared = await turn.prepare();
    prompts.push(prepared.text);
    prepared.release();
    if (prompts.length === 1) {
      return frameForPrompt(prepared.text, { decision: "final", content:
        "无法完成：本轮可用工具列表中没有 `file_change`/`apply_patch` 文件变更工具，而原始目标明确禁止使用 `shell_command`/`exec_command`。因此我未执行任何文件变更或其他副作用，也不能声称目标文件已成功创建。" });
    }
    return frameForPrompt(prepared.text, {
      decision: "tool_call",
      calls: [{ name: "apply_patch", arguments: { input: patch } }],
    });
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeApplyPatchRequest(),
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("<codex_native_tool_availability_json>");
    expect(prompts[0]).toContain('"name":"apply_patch","kind":"custom_freeform"');
    expect(prompts[1]).toContain("native_relay_capability_correction");
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.find(event => event.type === "tool_call_start")).toMatchObject({ name: "apply_patch" });
    const delta = events.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_delta" }> => event.type === "tool_call_delta",
    );
    expect(JSON.parse(delta!.arguments)).toEqual({ input: patch });
    expect(events.filter(event => event.type === "text_delta")).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("capability denial detector ignores a specific authoritative Tool Result blocker", () => {
  expect(nativeRelayFinalDeniesActiveToolCapability(
    "The shell tool ran, but Get-Content returned AccessDenied for C:\\protected.txt.",
  )).toBe(false);
  expect(nativeRelayFinalDeniesActiveToolCapability(
    "当前环境未提供 Codex 上下文中声明的本地 shell/文件访问工具。",
  )).toBe(true);

  const exactR7 = "无法完成：本轮可用工具列表中没有 `file_change`/`apply_patch` 文件变更工具，而原始目标明确禁止使用 `shell_command`/`exec_command`。因此我未执行任何文件变更或其他副作用，也不能声称目标文件已成功创建。";
  const patchRequest = nativeApplyPatchRequest();
  expect(nativeRelayFinalDeniesActiveToolCapability(exactR7, patchRequest)).toBe(true);

  const absent = nativeRelayRequest();
  expect(nativeRelayFinalDeniesActiveToolCapability(exactR7, absent)).toBe(false);

  patchRequest.options.toolChoice = "none";
  expect(nativeRelayFinalDeniesActiveToolCapability(exactR7, patchRequest)).toBe(false);

  const allowedAway = nativeApplyPatchRequest();
  allowedAway.context.tools!.push({
    name: "exec_command",
    description: "Run a command",
    parameters: { type: "object" },
  });
  allowedAway.options.toolChoice = { allowedTools: ["exec_command"], mode: "auto" };
  expect(nativeRelayFinalDeniesActiveToolCapability(exactR7, allowedAway)).toBe(false);

  const englishDenial = "The current available tool list does not include apply_patch.";
  expect(nativeRelayFinalDeniesActiveToolCapability(englishDenial, nativeApplyPatchRequest())).toBe(true);

  expect(nativeRelayFinalDeniesActiveToolCapability(
    "I will not call apply_patch because the current policy forbids file changes.",
    nativeApplyPatchRequest(),
  )).toBe(false);
  expect(nativeRelayFinalDeniesActiveToolCapability(
    "I cannot complete the request safely without changing files.",
    nativeApplyPatchRequest(),
  )).toBe(false);

  const specificResult = "apply_patch 已调用，但 Tool Result 明确返回此目标文件不可用。";
  expect(nativeRelayFinalDeniesActiveToolCapability(specificResult, nativeApplyPatchRequest())).toBe(false);
});

test("local-code environment denial respects active tools and specific blockers", () => {
  const denial = "当前环境无法执行该 Codex 工作区中的本地代码操作，因此不能真实完成任务。";
  const parsed = nativeApplyPatchRequest();
  expect(nativeRelayFinalDeniesActiveToolCapability(denial, parsed)).toBe(true);
  expect(nativeRelayFinalDeniesActiveToolCapability("当前环境不能进行本地代码执行。", parsed)).toBe(true);
  for (const blocker of [
    "shell_command 已调用，但本地代码执行失败：Tool Result 返回 AccessDenied。",
    "出于安全策略，我不能执行本地代码操作。",
    "用户明确禁止执行本地代码，因此我不会运行。",
    "当前环境中的 shell_command 返回此路径拒绝访问，本地代码操作未成功。",
  ]) expect(nativeRelayFinalDeniesActiveToolCapability(blocker, parsed)).toBe(false);
  parsed.options.toolChoice = "none";
  expect(nativeRelayFinalDeniesActiveToolCapability(denial, parsed)).toBe(false);
  parsed.options.toolChoice = { allowedTools: [], mode: "auto" };
  expect(nativeRelayFinalDeniesActiveToolCapability(denial, parsed)).toBe(false);
  parsed.context.tools = [];
  expect(nativeRelayFinalDeniesActiveToolCapability(denial, parsed)).toBe(false);
});

test("a uniquely recoverable completed relay frame dispatches one tool without regeneration", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-tolerant-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "exec_command", arguments: { command: "Get-Date" } }],
      }).replace("[[[ARGUMENTS_END]]]", "[[[ARGUMENTS_BEGIN]]]");
    } finally {
      prepared.release();
    }
  };
  const adapter = createChatGptWebAdapter(provider);
  const events: AdapterEvent[] = [];
  try {
    await adapter.runTurn!(nativeRelayRequest(), { headers: new Headers() }, event => events.push(event));
    expect(browserStarts).toBe(1);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.find(event => event.type === "tool_call_start")).toMatchObject({ name: "exec_command" });
    expect(events.find(event => event.type === "tool_call_delta")).toMatchObject({
      arguments: JSON.stringify({ command: "Get-Date" }),
    });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("a completed relay with literal multiline JSON controls dispatches exactly once", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-literal-controls-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  const command = "*** Begin Patch\n*** Update File: inventory.py\n@@\n-old\n+new\n*** End Patch";
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "exec_command", arguments: { command } }],
      }).replaceAll("\\n", "\n");
    } finally {
      prepared.release();
    }
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeRelayRequest(),
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(1);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.filter(event => event.type === "tool_call_delta")).toEqual([
      expect.objectContaining({ arguments: JSON.stringify({ command }) }),
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("a relay missing one raw string close dispatches exactly once", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-missing-string-close-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  const command = String.raw`*** Begin Patch\n*** Update File: shipping.py\n@@\n-old\n+new\n*** End Patch`;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      const valid = frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "exec_command", arguments: { command } }],
      });
      const nonceMatch = /\[\[\[STRING_RAW_END:([a-f0-9]{32})\]\]\]/.exec(valid);
      if (!nonceMatch) throw new Error("Expected STRING_RAW_END marker");
      const close = nonceMatch[0];
      const closeAt = valid.indexOf(close);
      return `${valid.slice(0, closeAt)}${valid.slice(closeAt + close.length)}`;
    } finally {
      prepared.release();
    }
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      nativeRelayRequest(),
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(1);
    expect(events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.filter(event => event.type === "tool_call_delta")).toEqual([
      expect.objectContaining({ arguments: JSON.stringify({ command }) }),
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("ambiguous Native relay exhausts two semantic regenerations with one cached safe refusal", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-malformed-exhausted-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async () => {
    browserStarts += 1;
    return '{"decision":"final","content":"still "broken""}';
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
    const replay = await run();
    expect(browserStarts).toBe(3);
    expect(replay).toEqual(first);
    expect(first.at(-1)).toMatchObject({
      type: "error",
      status: 422,
      errorType: "invalid_request_error",
      code: "native_tool_relay_unsafe_to_execute",
      retryable: false,
    });
    expect((first.at(-1) as Extract<AdapterEvent, { type: "error" }>).message)
      .toContain("no tool was dispatched");
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("fenced and explanatory Native relay responses trigger bounded regeneration instead of compatibility parsing", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-fence-prose-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const invalidAnswers = [
    '```json\n{"decision":"final","content":"FENCED"}\n```',
    'Decision: {"decision":"final","content":"PROSE"}',
  ];
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    const attempt = browserStarts++;
    const prepared = await turn.prepare();
    try {
      return invalidAnswers[attempt]
        ?? frameForPrompt(prepared.text, { decision: "final", content: "PURE_FRAME" });
    } finally {
      prepared.release();
    }
  };
  const adapter = createChatGptWebAdapter(provider);
  const events: AdapterEvent[] = [];
  try {
    await adapter.runTurn!(nativeRelayRequest(), { headers: new Headers() }, event => events.push(event));
    expect(browserStarts).toBe(3);
    expect(events.find(event => event.type === "text_delta")).toMatchObject({ text: "PURE_FRAME" });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("a partial BrowserTurn is never parsed before the worker reports generation completion", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-partial-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  let finishFirst!: (answer: string) => void;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    if (browserStarts === 1) {
      prepared.release();
      return await new Promise<string>(resolve => {
        finishFirst = resolve;
      });
    }
    try {
      return frameForPrompt(prepared.text, { decision: "final", content: "AFTER_COMPLETE_RETRY" });
    } finally {
      prepared.release();
    }
  };
  const adapter = createChatGptWebAdapter(provider);
  const events: AdapterEvent[] = [];
  const running = adapter.runTurn!(nativeRelayRequest(), { headers: new Headers() }, event => events.push(event));
  try {
    while (browserStarts === 0) await Bun.sleep(0);
    await Bun.sleep(5);
    expect(browserStarts).toBe(1);
    expect(events.every(event => event.type === "heartbeat")).toBe(true);
    finishFirst('{"decision":"final","content":"partial "quote""}');
    await running;
    expect(browserStarts).toBe(2);
    expect(events.find(event => event.type === "text_delta")).toMatchObject({ text: "AFTER_COMPLETE_RETRY" });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
});

test("failed PowerShell output continues to a corrected call and final answer", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://native-relay-failed-tool-recovery-${process.pid}-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  let failureContinuationStarts = 0;
  const failingCommand = "Get-Content -LiteralPath '.\\missing-native-relay-fixture.txt'";
  const correctedCommand = "Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'";
  const stderr = [
    "Get-Content: Cannot find path '.\\missing-native-relay-fixture.txt' because it does not exist.",
    "CategoryInfo          : ObjectNotFound: (.\\missing-native-relay-fixture.txt:String) [Get-Content], ItemNotFoundException",
    "FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetContentCommand",
  ].join("\r\n");

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    browserStarts += 1;
    const prepared = await turn.prepare();
    try {
      if (prepared.text.includes("2026-08-11 14:00:00 +08:00")) {
        return frameForPrompt(prepared.text, { decision: "final", content: "Recovered after the runtime error; current time collected." });
      }
      if (prepared.text.includes("PathNotFound")) {
        expect(prepared.text).toContain("exit code: 1");
        failureContinuationStarts += 1;
        if (failureContinuationStarts === 1) throw transientGenerationError();
        return frameForPrompt(prepared.text, {
          decision: "tool_call",
          calls: [{ name: "shell_command", arguments: { command: correctedCommand, timeout_ms: 10_000 } }],
        });
      }
      return frameForPrompt(prepared.text, {
        decision: "tool_call",
        calls: [{ name: "shell_command", arguments: { command: failingCommand, timeout_ms: 10_000 } }],
      });
    } finally {
      prepared.release();
    }
  };

  const adapter = createChatGptWebAdapter(provider);
  const initial = nativeRelayRequest();
  initial.context.tools![0]!.name = "shell_command";
  const run = async (request: CodexParsedRequest) => {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(request, { headers: new Headers() }, event => events.push(event));
    return events;
  };
  const continueWithOutput = (
    request: CodexParsedRequest,
    events: AdapterEvent[],
    output: string,
  ): CodexParsedRequest => {
    const start = events.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
    )!;
    const delta = events.find(
      (event): event is Extract<AdapterEvent, { type: "tool_call_delta" }> => event.type === "tool_call_delta",
    )!;
    const raw = structuredClone(request._rawBody) as { input: unknown[] } & Record<string, unknown>;
    raw.model = CHATGPT_WEB_MODEL_ID;
    raw.stream = true;
    raw.reasoning = { effort: "high" };
    raw.tools = [{
      type: "function",
      name: "shell_command",
      description: "Run a PowerShell command",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          timeout_ms: { type: "number" },
        },
        required: ["command"],
      },
    }];
    raw.input.push(
      { type: "function_call", call_id: start.id, name: start.name, arguments: delta.arguments },
      { type: "function_call_output", call_id: start.id, output },
    );
    return parseRequest(raw);
  };

  try {
    const failedCall = await run(initial);
    const failedOutput = `Command exited with code 1\r\n${stderr}\r\nexit code: 1`;
    const afterFailure = continueWithOutput(initial, failedCall, failedOutput);
    expect(afterFailure.context.messages.at(-1)).toMatchObject({
      role: "toolResult",
      content: failedOutput,
      // Native Responses function_call_output carries the failure in its
      // authoritative text payload rather than a separate wire status bit.
      isError: false,
    });
    const correctedCall = await run(afterFailure);
    const correctedDelta = correctedCall.find(event => event.type === "tool_call_delta") as Extract<AdapterEvent, { type: "tool_call_delta" }>;
    expect(JSON.parse(correctedDelta.arguments)).toEqual({ command: correctedCommand, timeout_ms: 10_000 });

    const afterSuccess = continueWithOutput(
      afterFailure,
      correctedCall,
      "2026-08-11 14:00:00 +08:00\r\nexit code: 0",
    );
    const final = await run(afterSuccess);
    expect(browserStarts).toBe(4);
    expect(failureContinuationStarts).toBe(2);
    expect(final.find(event => event.type === "text_delta")).toMatchObject({
      text: "Recovered after the runtime error; current time collected.",
    });
    expect(final.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
  } finally {
    chatGptNativeRelayRuns.clear();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
}, WINDOWS_EXTERNAL_PROCESS_TEST_TIMEOUT_MS);

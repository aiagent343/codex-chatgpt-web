import { expect, test } from "bun:test";
import { bridgeToResponsesSSE } from "../src/bridge";
import type { AdapterEvent } from "../src/types";

async function* completedEvents(chunks = 1): AsyncGenerator<AdapterEvent> {
  for (let index = 0; index < chunks; index++) {
    yield { type: "text_delta", text: `chunk-${index}:` + "x".repeat(2_048) };
  }
  yield { type: "done", endTurn: true };
}

async function* failedEvents(): AsyncGenerator<AdapterEvent> {
  yield { type: "heartbeat" };
  yield {
    type: "error",
    message: "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
    status: 502,
    errorType: "server_error",
    code: "upstream_server_error",
    retryable: true,
  };
}

function responseStream(platform: NodeJS.Platform, chunks = 1): ReadableStream<Uint8Array> {
  return bridgeToResponsesSSE(
    completedEvents(chunks),
    "chatgpt-web/test",
    undefined,
    undefined,
    undefined,
    undefined,
    2_000,
    { streamPlatform: platform },
  );
}

function ssePayloads(body: string): Array<Record<string, unknown>> {
  return body.split("\n")
    .filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
    .map(line => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
}

test("Responses SSE completes through the Windows push stream", async () => {
  const body = await new Response(responseStream("win32")).text();

  expect(body).toContain("event: response.completed");
  expect(body).toEndWith("data: [DONE]\n\n");
});

test("freeform preview and completed custom tool call preserve one authoritative r4 patch input", async () => {
  const input = "\n*** Begin Patch\n*** Add File: exact-r4.txt\n+ok [literal]\n*** End Patch\n";
  async function* toolEvents(): AsyncGenerator<AdapterEvent> {
    yield { type: "tool_call_start", id: "call_r4_exact", name: "apply_patch" };
    yield { type: "tool_call_delta", arguments: JSON.stringify({ input }) };
    yield { type: "tool_call_end" };
    yield { type: "done", stopReason: "tool_use", endTurn: false };
  }
  const body = await new Response(bridgeToResponsesSSE(
    toolEvents(),
    "chatgpt-web/test",
    undefined,
    new Set(["apply_patch"]),
    undefined,
    undefined,
    2_000,
    { streamPlatform: "win32" },
  )).text();
  const payloads = ssePayloads(body);
  const deltas = payloads.filter(value => value.type === "response.custom_tool_call_input.delta");
  const done = payloads.filter(value => value.type === "response.custom_tool_call_input.done");
  const items = payloads.filter(value => value.type === "response.output_item.done")
    .map(value => value.item as Record<string, unknown>)
    .filter(item => item.type === "custom_tool_call");

  expect(deltas).toHaveLength(1);
  expect(deltas[0]?.delta).toBe(input);
  expect(done).toHaveLength(1);
  expect(done[0]?.input).toBe(input);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    call_id: "call_r4_exact",
    name: "apply_patch",
    input,
    status: "completed",
  });
});

test("Responses SSE emits one structured failed terminal frame through the Windows push stream", async () => {
  const body = await new Response(bridgeToResponsesSSE(
    failedEvents(),
    "chatgpt-web/test",
    undefined,
    undefined,
    undefined,
    undefined,
    2_000,
    { streamPlatform: "win32" },
  )).text();

  expect(body.match(/event: response\.failed/g)).toHaveLength(1);
  expect(body).toContain('"status":"failed"');
  expect(body).toContain('"type":"server_error"');
  expect(body).toContain('"code":"upstream_server_error"');
  expect(body).toContain('"retryable":true');
  expect(body).toEndWith("data: [DONE]\n\n");
});

test("Responses SSE completes through the Darwin pull stream", async () => {
  const body = await new Response(responseStream("darwin")).text();

  expect(body).toContain("event: response.completed");
  expect(body).toEndWith("data: [DONE]\n\n");
});

test("Darwin SSE remains decodable through Bun.serve under sustained chunking", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(responseStream("darwin", 64), {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "X-Accel-Buffering": "no",
        },
      });
    },
  });

  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/responses`);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(body).toContain("chunk-63:");
    expect(body).toContain("event: response.completed");
    expect(body).toEndWith("data: [DONE]\n\n");
  } finally {
    await server.stop(true);
  }
});

test("browser semantic progress renews transport liveness without becoming model output", async () => {
  async function* progressEvents(): AsyncGenerator<AdapterEvent> {
    for (let sequence = 1; sequence <= 4; sequence += 1) {
      await Bun.sleep(15);
      yield {
        type: "browser_progress",
        state: "ACTIVE",
        progressSequence: sequence,
        elapsedMs: sequence * 15,
        idleMs: 0,
        lastProgressKind: "reasoning_growth",
      };
    }
    yield { type: "text_delta", text: "complete", phase: "final_answer" };
    yield { type: "done", endTurn: true };
  }
  const body = await new Response(bridgeToResponsesSSE(
    progressEvents(), "chatgpt-web/test", undefined, undefined, undefined, undefined,
    10, { stallTimeoutSec: 0.03, streamPlatform: "win32" },
  )).text();
  expect(body).toContain("event: response.completed");
  expect(body).not.toContain("upstream_transport_timeout");
  expect(body).not.toContain("browser_progress");
  expect(body).not.toContain("reasoning_growth");
  expect(body).toContain("complete");
});

test("transport keepalive never mutates BrowserTurn semantic progress", async () => {
  const { ProgressAwareBrowserTurnSupervisor } = await import("../src/adapters/chatgpt-web/stall-supervisor");
  let mono = 0;
  const supervisor = new ProgressAwareBrowserTurnSupervisor({
    idleTimeoutMs: 100, absoluteSafetyCapMs: 1_000, diagnosticObservationMs: 20,
  }, { now: () => mono, wallNow: () => Date.parse("2026-08-12T00:00:00Z") + mono });
  supervisor.activate();
  const before = supervisor.currentSnapshot();
  for (let index = 0; index < 10; index += 1) mono += 10; // transport-only heartbeats
  const after = supervisor.currentSnapshot();
  expect(after.progressSequence).toBe(before.progressSequence);
  expect(after.idleMs).toBe(100);
  expect(supervisor.evaluate().type).toBe("diagnostic_probe");
});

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

test("Responses SSE completes through the Windows push stream", async () => {
  const body = await new Response(responseStream("win32")).text();

  expect(body).toContain("event: response.completed");
  expect(body).toEndWith("data: [DONE]\n\n");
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

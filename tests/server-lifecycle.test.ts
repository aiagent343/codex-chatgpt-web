import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatGptNativeRelayRuns } from "../src/adapters/chatgpt-web";
import { ChatGptTextFeed, ChatGptTraceFeed, chatGptTurnSessions } from "../src/adapters/chatgpt-web/turn-execution";
import { callTurnBroker, closeTurnBrokers } from "../src/adapters/chatgpt-web/turn-broker";
import { defaultBrokerEndpoint, defaultConfig } from "../src/config";
import { bridgeToResponsesSSE } from "../src/bridge";
import { HttpTurnCounter, modelCatalogTurnAdmission, startServer } from "../src/server";
import type { AdapterEvent } from "../src/types";

async function waitForTurnCount(turns: HttpTurnCounter, expected: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (turns.count() !== expected && Date.now() < deadline) await Bun.sleep(5);
  expect(turns.count()).toBe(expected);
}

test("HTTP turn tracking follows the response stream instead of Bun's global request count", async () => {
  const turns = new HttpTurnCounter();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const response = await turns.track(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
    },
  })), undefined, "darwin");
  const reader = response.body!.getReader();

  expect(turns.count()).toBe(1);
  source.enqueue(new TextEncoder().encode("data"));
  expect((await reader.read()).done).toBe(false);
  expect(turns.count()).toBe(1);
  source.close();
  expect((await reader.read()).done).toBe(true);
  await waitForTurnCount(turns, 0);
});

test("HTTP turn tracking releases a cancelled response stream", async () => {
  const turns = new HttpTurnCounter();
  const request = new AbortController();
  const response = await turns.track(
    async () => new Response(new ReadableStream<Uint8Array>({
    })),
    request.signal,
    "darwin",
  );

  expect(turns.count()).toBe(1);
  const cancelled = response.body!.cancel();
  request.abort("client disconnected");
  await cancelled;
  await waitForTurnCount(turns, 0);
});

test("HTTP turn tracking returns the original body without teeing on Windows", async () => {
  const turns = new HttpTurnCounter();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const original = new ReadableStream<Uint8Array>({
    start(controller) { source = controller; },
  });
  const response = await turns.track(async () => new Response(original), undefined, "win32");
  expect(turns.count()).toBe(0);
  expect(response.body === original).toBe(true);
  const reader = response.body!.getReader();

  source.enqueue(new TextEncoder().encode("safe"));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("safe");
  source.close();
  expect((await reader.read()).done).toBe(true);
  await waitForTurnCount(turns, 0);
});

test("Windows HTTP turn tracking follows bridge SSE completion without observing the body", async () => {
  const turns = new HttpTurnCounter();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  async function* events(): AsyncGenerator<AdapterEvent> {
    yield { type: "text_delta", text: "working" };
    await gate;
    yield { type: "done", endTurn: true };
  }
  const original = bridgeToResponsesSSE(
    events(),
    "chatgpt-web/test",
    undefined,
    undefined,
    undefined,
    undefined,
    2_000,
    { streamPlatform: "win32" },
  );
  const response = await turns.track(async () => new Response(original), undefined, "win32");
  const reader = response.body!.getReader();

  expect(response.body === original).toBe(true);
  expect(turns.count()).toBe(1);
  expect((await reader.read()).done).toBe(false);
  expect(turns.count()).toBe(1);
  finish();
  while (!(await reader.read()).done) {
    // Drain the client branch exactly as Bun's HTTP sink would.
  }
  await waitForTurnCount(turns, 0);
});

test("HTTP turn tracking uses direct pull and cancellation outside Windows", async () => {
  const turns = new HttpTurnCounter();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let sourceCancelled = false;
  const original = new ReadableStream<Uint8Array>({
    start(controller) { source = controller; },
    cancel() { sourceCancelled = true; },
  });
  const response = await turns.track(async () => new Response(original), undefined, "darwin");
  const reader = response.body!.getReader();

  source.enqueue(new TextEncoder().encode("native-pull"));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("native-pull");
  await reader.cancel("client disconnected");
  await waitForTurnCount(turns, 0);
  expect(sourceCancelled).toBe(true);
});

test("Windows HTTP turn tracking releases immediately without cancelling the native body", async () => {
  const turns = new HttpTurnCounter();
  const client = new AbortController();
  let cancelled = false;
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const response = await turns.track(
    async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
      cancel() {
        cancelled = true;
      },
    })),
    client.signal,
    "win32",
  );

  expect(turns.count()).toBe(0);
  client.abort();
  await Bun.sleep(0);
  expect(turns.count()).toBe(0);
  expect(cancelled).toBe(false);
  expect(response.body).not.toBeNull();
  source.close();
  await response.body!.cancel("HTTP server released its client branch");
  expect(cancelled).toBe(false);
});

test("Windows Bun HTTP streaming survives repeated external client disconnects", async () => {
  const turns = new HttpTurnCounter();
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      async function* events(): AsyncGenerator<AdapterEvent> {
        yield { type: "text_delta", text: "started" };
        await Bun.sleep(25);
        yield { type: "done", endTurn: true };
      }
      return turns.track(
        async () => new Response(bridgeToResponsesSSE(
          events(),
          "chatgpt-web/test",
          undefined,
          undefined,
          undefined,
          undefined,
          2_000,
          { streamPlatform: "win32" },
        ), {
          headers: { "content-type": "text/event-stream" },
        }),
        request.signal,
        "win32",
      );
    },
  });

  try {
    for (let index = 0; index < 40; index += 1) {
      const client = new AbortController();
      const response = await fetch(`http://127.0.0.1:${server.port}/abort-${index}`, {
        signal: client.signal,
      });
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      client.abort("test disconnect");
      await reader.read().catch(() => undefined);
    }
    await waitForTurnCount(turns, 0);
    Bun.gc(true);
    await Bun.sleep(50);
    expect(server.pendingRequests).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("HTTP turn tracking releases a stream requested by an already disconnected client", async () => {
  const turns = new HttpTurnCounter();
  const client = new AbortController();
  client.abort();
  await turns.track(async () => new Response(new ReadableStream<Uint8Array>()), client.signal);

  expect(turns.count()).toBe(0);
});

test("authenticated lifecycle control cancels orphaned browser turns", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  const server = startServer(config);
  let cancelled = 0;
  chatGptTurnSessions.clear();
  chatGptNativeRelayRuns.clear();
  chatGptTurnSessions.getOrCreate("orphan", () => ({
    mode: "read-only",
    browser: new Promise<string>(() => {}),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  }));

  try {
    const unauthorized = await fetch(`http://127.0.0.1:${server.port}/admin/cancel-browser-turns`, {
      method: "POST",
      headers: { authorization: "Bearer invalid" },
    });
    expect(unauthorized.status).toBe(401);
    expect(chatGptTurnSessions.activeCount()).toBe(1);

    const response = await fetch(`http://127.0.0.1:${server.port}/admin/cancel-browser-turns`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.controlToken}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "ok",
      cancelled_browser_turns: 1,
      active_http_turns: 0,
      active_browser_turns: 0,
    });
    expect(cancelled).toBe(1);
    expect(chatGptTurnSessions.activeCount()).toBe(0);
  } finally {
    chatGptTurnSessions.clear();
    chatGptNativeRelayRuns.clear();
    await server.stop(true);
  }
});

test("health and lifecycle control include active Native relay browser turns", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  const server = startServer(config);
  let aborted = false;
  chatGptNativeRelayRuns.clear();
  const active = chatGptNativeRelayRuns.getOrCreate("server-native-orphan", signal => (
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("cancelled", "AbortError"));
      }, { once: true });
    })
  ));

  try {
    expect(await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json()).toMatchObject({
      active_http_turns: 0,
      active_browser_turns: 1,
      active_native_relay_turns: 1,
      cached_native_relay_runs: 1,
    });

    const authorization = { authorization: `Bearer ${config.controlToken}` };
    expect((await fetch(`http://127.0.0.1:${server.port}/admin/drain`, {
      method: "POST",
      headers: authorization,
    })).status).toBe(200);
    const refusedShutdown = await fetch(`http://127.0.0.1:${server.port}/admin/shutdown`, {
      method: "POST",
      headers: authorization,
    });
    expect(refusedShutdown.status).toBe(409);
    expect(await refusedShutdown.json()).toMatchObject({
      status: "refused",
      active_browser_turns: 1,
      active_native_relay_turns: 1,
    });

    const response = await fetch(`http://127.0.0.1:${server.port}/admin/cancel-browser-turns`, {
      method: "POST",
      headers: authorization,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "ok",
      cancelled_browser_turns: 1,
      active_browser_turns: 0,
      active_native_relay_turns: 0,
      cached_native_relay_runs: 0,
    });
    expect(aborted).toBe(true);
    await expect(active.entry.promise).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    chatGptNativeRelayRuns.clear();
    await server.stop(true);
  }
});

test("a full-mode runtime exposes its broker endpoint before any turn registers", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-serve-"));
  // The endpoint is a Unix socket on POSIX and a named pipe on Windows, so liveness is proven by
  // the broker answering its own protocol, never by a path existing.
  const config = { ...defaultConfig("full"), port: 0, brokerSocketPath: defaultBrokerEndpoint(root) };
  const server = startServer(config);
  try {
    const deadline = Date.now() + 5_000;
    let message = "";
    for (;;) {
      try {
        await callTurnBroker(config.brokerSocketPath, { method: "claim", token: "not-a-registered-turn" });
        message = "";
        break;
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      // An in-flight ChatGPT turn calls the bridge from a separate process; it must reach the
      // broker itself rather than an endpoint that no longer exists.
      if (!message.includes("unavailable") || Date.now() >= deadline) break;
      await Bun.sleep(20);
    }
    expect(message).toContain("turn token is invalid");
  } finally {
    await server.stop(true);
    await closeTurnBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a drained runtime rejects new model-catalog work before shutdown", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  const server = startServer(config);
  const endpoint = `http://127.0.0.1:${server.port}`;
  const authorization = { authorization: `Bearer ${config.controlToken}` };
  try {
    const drain = await fetch(`${endpoint}/admin/drain`, {
      method: "POST",
      headers: authorization,
    });
    expect(drain.status).toBe(200);

    const models = await fetch(`${endpoint}/v1/models`);
    expect(models.status).toBe(503);
    expect(await models.json()).toMatchObject({
      error: {
        type: "server_error",
        message: "codex-chatgpt-web is draining for a requested service operation",
      },
    });

    const resume = await fetch(`${endpoint}/admin/resume`, {
      method: "POST",
      headers: authorization,
    });
    expect(resume.status).toBe(200);
  } finally {
    await server.stop(true);
  }
});

test("health proves that Codex received a successful augmented model catalog", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  const server = startServer(config, {
    fetchUpstream: async () => Response.json({
      models: [{
        slug: "gpt-5.5",
        display_name: "5.5",
        visibility: "list",
        supported_in_api: true,
        supported_reasoning_levels: [],
        tool_mode: null,
        apply_patch_tool_type: "freeform",
      }],
    }),
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  try {
    expect(await (await fetch(`${endpoint}/healthz`)).json()).toMatchObject({
      provider_ready: true,
      browser_ready: null,
      account_ready: null,
      catalog_ready: false,
      model_catalog_tool_capable: false,
      model_catalog_source: null,
      model_catalog_fallback_count: 0,
      last_model_catalog_http_status: null,
      successful_model_catalog_requests: 0,
      last_successful_model_catalog_request_at: null,
    });

    const models = await fetch(`${endpoint}/v1/models`, {
      headers: { authorization: "Bearer test-codex-session" },
    });
    expect(models.status).toBe(200);

    const health = await (await fetch(`${endpoint}/healthz`)).json() as Record<string, unknown>;
    expect(health.provider_ready).toBe(true);
    expect(health.browser_ready).toBeNull();
    expect(health.account_ready).toBe(true);
    expect(health.catalog_ready).toBe(true);
    expect(health.model_catalog_tool_capable).toBe(true);
    expect(health.model_catalog_source).toBe("upstream");
    expect(health.model_catalog_fallback_count).toBe(0);
    expect(health.last_model_catalog_http_status).toBe(200);
    expect(health.successful_model_catalog_requests).toBe(1);
    expect(typeof health.last_successful_model_catalog_request_at).toBe("string");
  } finally {
    await server.stop(true);
  }
});

test("a transient native catalog failure reuses only the current generation's verified tool-capable catalog", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  let requestCount = 0;
  const server = startServer(config, {
    fetchUpstream: async () => {
      requestCount += 1;
      if (requestCount > 1) {
        return Response.json({ error: { message: "temporary upstream failure" } }, { status: 503 });
      }
      return Response.json({
        models: [
          {
            slug: "gpt-5.5",
            display_name: "5.5",
            visibility: "list",
            supported_in_api: true,
            supported_reasoning_levels: [{ effort: "medium", description: "Medium" }],
            tool_mode: null,
            apply_patch_tool_type: "freeform",
            comp_hash: "3000",
          },
          {
            slug: "gpt-5.6-sol",
            display_name: "5.6 Sol",
            visibility: "list",
            supported_in_api: true,
            supported_reasoning_levels: [{ effort: "high", description: "High" }],
            tool_mode: "code_mode_only",
            apply_patch_tool_type: "freeform",
            comp_hash: "3000",
          },
        ],
      });
    },
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  const request = () => fetch(`${endpoint}/v1/models?client_version=0.146.1`, {
    headers: { authorization: "Bearer test-codex-session" },
  });
  try {
    const first = await request();
    expect(first.status).toBe(200);
    expect(first.headers.get("x-codex-model-catalog-source")).toBe("upstream");
    const firstModels = (await first.json() as { models: Array<Record<string, unknown>> }).models;
    expect(firstModels.find(model => model.slug === "gpt-5.5-chatgpt-web-high")).toMatchObject({
      tool_mode: null,
      apply_patch_tool_type: "freeform",
      comp_hash: "3000",
    });

    const second = await request();
    expect(second.status).toBe(200);
    expect(second.headers.get("x-codex-model-catalog-source")).toBe("last-known-good");
    expect((await second.json() as { models: Array<Record<string, unknown>> }).models
      .find(model => model.slug === "gpt-5.5-chatgpt-web-high")).toMatchObject({
        tool_mode: null,
        apply_patch_tool_type: "freeform",
        comp_hash: "3000",
      });

    expect(await (await fetch(`${endpoint}/healthz`)).json()).toMatchObject({
      catalog_ready: true,
      model_catalog_tool_capable: true,
      model_catalog_source: "last-known-good",
      model_catalog_fallback_count: 1,
      successful_model_catalog_requests: 2,
    });
    expect(await modelCatalogTurnAdmission({ host: "127.0.0.1", port: server.port! })).toEqual({ ready: true });
  } finally {
    await server.stop(true);
  }
});

test("catalog admission and cache fail closed before a valid tool-capable catalog and permanently invalidate it on auth rejection", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  let upstreamState: "authenticated" | "rejected" | "unavailable" = "authenticated";
  const server = startServer(config, {
    fetchUpstream: async () => upstreamState === "authenticated"
      ? Response.json({
        models: [{
          slug: "gpt-5.5",
          display_name: "5.5",
          visibility: "list",
          supported_in_api: true,
          supported_reasoning_levels: [{ effort: "high", description: "High" }],
          tool_mode: null,
          apply_patch_tool_type: "freeform",
        }],
      })
      : upstreamState === "rejected"
        ? Response.json({ error: { message: "expired" } }, { status: 401 })
        : Response.json({ error: { message: "temporary failure after rejection" } }, { status: 503 }),
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  try {
    expect(await modelCatalogTurnAdmission({ host: "127.0.0.1", port: server.port! })).toMatchObject({
      ready: false,
      code: "codex_model_catalog_not_ready",
    });
    expect((await fetch(`${endpoint}/v1/models?client_version=0.146.1`, {
      headers: { authorization: "Bearer valid" },
    })).status).toBe(200);
    upstreamState = "rejected";
    const rejected = await fetch(`${endpoint}/v1/models?client_version=0.146.1`, {
      headers: { authorization: "Bearer expired" },
    });
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("x-codex-model-catalog-failure-origin")).toBe("upstream-response");
    expect(await modelCatalogTurnAdmission({ host: "127.0.0.1", port: server.port! })).toMatchObject({
      ready: false,
      code: "codex_model_catalog_not_ready",
    });
    expect(await (await fetch(`${endpoint}/healthz`)).json()).toMatchObject({
      catalog_ready: false,
      model_catalog_tool_capable: false,
      model_catalog_source: null,
      model_catalog_fallback_count: 0,
      last_model_catalog_http_status: 401,
    });
    upstreamState = "unavailable";
    const unavailable = await fetch(`${endpoint}/v1/models?client_version=0.146.1`, {
      headers: { authorization: "Bearer expired" },
    });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("x-codex-model-catalog-failure-origin")).toBe("upstream-response");
    expect(await modelCatalogTurnAdmission({ host: "127.0.0.1", port: server.port! })).toMatchObject({
      ready: false,
      code: "codex_model_catalog_not_ready",
    });
  } finally {
    await server.stop(true);
  }
});

test("model catalog failures expose only a bounded local origin classification", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  let failure: "transport" | "invalid" = "transport";
  const server = startServer(config, {
    fetchUpstream: async () => {
      if (failure === "transport") throw new TypeError("private transport detail");
      return new Response("not-json", { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  const request = () => fetch(`${endpoint}/v1/models?client_version=0.146.1`, {
    headers: { authorization: "Bearer test-codex-session" },
  });
  try {
    const transport = await request();
    expect(transport.status).toBe(502);
    expect(transport.headers.get("x-codex-model-catalog-failure-origin")).toBe("upstream-transport");

    failure = "invalid";
    const invalid = await request();
    expect(invalid.status).toBe(502);
    expect(invalid.headers.get("x-codex-model-catalog-failure-origin")).toBe("upstream-invalid-response");
  } finally {
    await server.stop(true);
  }
});

test("launcher-backed model turns fail closed before Mission work when browser authentication is not ready", async () => {
  const root = mkdtempSync(join(tmpdir(), "cww-browser-admission-"));
  const config = {
    ...defaultConfig("browser-only"),
    port: 0,
    browserHost: "launcher" as const,
    browserHostDescriptorPath: join(root, "missing-launcher-browser.json"),
  };
  const server = startServer(config);
  const endpoint = `http://127.0.0.1:${server.port}`;
  try {
    expect(await (await fetch(`${endpoint}/healthz`)).json()).toMatchObject({
      accepting_turns: true,
      provider_ready: true,
      browser_ready: false,
      model_turns_ready: false,
      account_ready: false,
    });
    const response = await fetch(`${endpoint}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chatgpt-web/medium",
        stream: false,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
      }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        type: "invalid_request_error",
        code: "chatgpt_browser_not_ready",
      },
    });
  } finally {
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("health does not let a cached successful catalog mask missing browser authentication", async () => {
  const root = mkdtempSync(join(tmpdir(), "cww-browser-catalog-auth-"));
  const config = {
    ...defaultConfig("browser-only"),
    port: 0,
    browserHost: "launcher" as const,
    browserHostDescriptorPath: join(root, "missing-launcher-browser.json"),
  };
  const server = startServer(config, {
    fetchUpstream: async () => Response.json({
      models: [{
        slug: "gpt-5.5",
        display_name: "5.5",
        visibility: "list",
        supported_in_api: true,
        supported_reasoning_levels: [],
        tool_mode: null,
        apply_patch_tool_type: "freeform",
      }],
    }),
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  try {
    const models = await fetch(`${endpoint}/v1/models`, {
      headers: { authorization: "Bearer test-codex-session" },
    });
    expect(models.status).toBe(200);
    expect(await (await fetch(`${endpoint}/healthz`)).json()).toMatchObject({
      browser_ready: false,
      account_ready: false,
      catalog_ready: false,
      last_model_catalog_http_status: 200,
      successful_model_catalog_requests: 1,
    });
  } finally {
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("health distinguishes an expired native account from local Provider readiness", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  const server = startServer(config, {
    fetchUpstream: async () => Response.json(
      { error: { code: "token_expired", message: "expired" } },
      { status: 401 },
    ),
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  try {
    const models = await fetch(`${endpoint}/v1/models`, {
      headers: { authorization: "Bearer expired-codex-session" },
    });
    expect(models.status).toBe(401);
    expect(await (await fetch(`${endpoint}/healthz`)).json()).toMatchObject({
      status: "ok",
      provider_ready: true,
      browser_ready: null,
      account_ready: false,
      catalog_ready: false,
      last_model_catalog_http_status: 401,
      successful_model_catalog_requests: 0,
    });
  } finally {
    await server.stop(true);
  }
});

test("server exposes authenticated standalone Web Search on the routed v1 base URL", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  let upstreamRequest: Request | undefined;
  const server = startServer(config, {
    fetchUpstream: async request => {
      upstreamRequest = request;
      return Response.json({ results: ["native-search-result"] });
    },
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  try {
    const response = await fetch(`${endpoint}/v1/alpha/search`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-codex-session",
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: "bridge route" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: ["native-search-result"] });
    expect(upstreamRequest!.url).toBe("https://chatgpt.com/backend-api/codex/alpha/search");
    expect(upstreamRequest!.headers.get("authorization")).toBe("Bearer test-codex-session");
    expect(await upstreamRequest!.json()).toEqual({ query: "bridge route" });
  } finally {
    await server.stop(true);
  }
});

test("authenticated shutdown requires a verified idle drain", async () => {
  const config = { ...defaultConfig("browser-only"), port: 0 };
  const server = startServer(config);
  const endpoint = `http://127.0.0.1:${server.port}`;
  const authorization = { authorization: `Bearer ${config.controlToken}` };

  try {
    const unauthorized = await fetch(`${endpoint}/admin/shutdown`, {
      method: "POST",
      headers: { authorization: "Bearer invalid" },
    });
    expect(unauthorized.status).toBe(401);

    const undrained = await fetch(`${endpoint}/admin/shutdown`, {
      method: "POST",
      headers: authorization,
    });
    expect(undrained.status).toBe(409);

    const drain = await fetch(`${endpoint}/admin/drain`, {
      method: "POST",
      headers: authorization,
    });
    expect(drain.status).toBe(200);

    const shutdown = await fetch(`${endpoint}/admin/shutdown`, {
      method: "POST",
      headers: authorization,
    });
    expect(shutdown.status).toBe(200);
    expect(await shutdown.json()).toMatchObject({
      status: "ok",
      accepting_turns: false,
      active_http_turns: 0,
      active_browser_turns: 0,
    });

    const deadline = Date.now() + 2_000;
    let stopped = false;
    while (Date.now() < deadline && !stopped) {
      await Bun.sleep(20);
      try {
        await fetch(`${endpoint}/healthz`);
      } catch {
        stopped = true;
      }
    }
    expect(stopped).toBe(true);
  } finally {
    await server.stop(true);
  }
});

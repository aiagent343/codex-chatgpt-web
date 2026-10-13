import { chatGptNativeRelayRuns, createChatGptWebAdapter } from "./adapters/chatgpt-web";
import { closeChatGptBrowserWorkers } from "./adapters/chatgpt-web/browser-worker";
import { closeTurnBrokers, TurnBroker } from "./adapters/chatgpt-web/turn-broker";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { chatGptTurnSessions } from "./adapters/chatgpt-web/turn-execution";
import {
  bridgeToResponsesSSE,
  buildResponseJSON,
  formatErrorResponse,
  responseStreamCompletion,
} from "./bridge";
import type { AppConfig } from "./config";
import { providerConfig } from "./config";
import { AsyncEventQueue } from "./event-queue";
import { readJsonRequestBody } from "./http-body";
import { httpStatusFromTerminalError } from "./lib/errors";
import {
  augmentNativeModelCatalog,
  nativeCatalogSupportsChatGptWebDirectApplyPatch,
} from "./model-catalog";
import { hasActiveCustomFreeformFileChangeTool } from "./adapters/chatgpt-web/prompt";
import { postToolRecoveryCoordinator } from "./workbench/mission/post-tool-recovery";
import { readCodexModelContextOverride, type CodexModelContextOverride } from "./codex-integration";
import {
  isChatGptWebModelSlug,
  isChatGptWebCodexModelAlias,
  requireChatGptWebModelRoute,
  type ChatGptWebModelRoute,
} from "./chatgpt-web-models";
import { forwardNativeCodexRequest, type NativeFetch } from "./native-passthrough";
import {
  buildCompactV1Output,
  COMPACT_PROMPT,
  decodeCompactionSummary,
  extractTrailingCompletedToolLedger,
  extractCompactUserMessages,
  isNativeLocalCompactionRequest,
} from "./responses/compaction";
import { parseRequest } from "./responses/parser";
import { expandPreviousResponseInput, flushResponseState, rememberResponseState } from "./responses/state";
import { namespacedToolName, type AdapterEvent, type CodexParsedRequest } from "./types";
import type { CodexProviderConfig } from "./types";
import type { ProviderAdapter } from "./adapters/base";
import { VERSION } from "./version";
import { launcherBrowserHostReadiness } from "./launcher-browser-host";
import type { WorkbenchBrowserProvider } from "./workbench/browser-provider";

export class HttpTurnCounter {
  private active = 0;

  count(): number {
    return this.active;
  }

  async track(
    run: () => Promise<Response>,
    signal?: AbortSignal,
    platform: NodeJS.Platform = process.platform,
  ): Promise<Response> {
    this.active += 1;
    let released = false;
    let abortListener: (() => void) | undefined;
    const release = () => {
      if (released) return;
      released = true;
      this.active -= 1;
      if (signal && abortListener) {
        signal.removeEventListener("abort", abortListener);
        abortListener = undefined;
      }
    };

    try {
      const response = await run();
      if (!response.body) {
        release();
        return response;
      }
      if (signal?.aborted) {
        if (platform !== "win32") {
          void response.body.cancel(signal.reason).catch(() => {});
        }
        release();
        return response;
      }

      if (platform !== "win32") {
        // Bun's async-pull teardown bug is Windows-only. On Darwin/Linux, preserve the direct
        // pull chain: it keeps HTTP backpressure native and lets a client body cancellation reach
        // the original SSE reader without an eagerly drained tee branch racing the socket writer.
        const reader = response.body.getReader();
        abortListener = () => {
          void reader.cancel(signal?.reason).catch(() => {}).finally(release);
        };
        signal?.addEventListener("abort", abortListener, { once: true });
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) {
                release();
                controller.close();
                return;
              }
              controller.enqueue(chunk.value);
            } catch (error) {
              release();
              controller.error(error);
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              release();
            }
          },
        });
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }

      /*
       * Do not wrap, read, cancel, or tee a response body on Windows. Bun 1.3.x can crash in its
       * native HTTP sink/ReadableStream finalizers after an external client disconnects from any
       * of those shapes. Bridge-created SSE streams expose an out-of-band completion Promise, so
       * the counter stays accurate while body ownership remains wholly inside Bun's HTTP server.
       * Short/native responses without that marker are released after their factory returns.
       */
      abortListener = release;
      signal?.addEventListener("abort", abortListener, { once: true });
      const completion = responseStreamCompletion(response.body);
      if (completion) {
        void completion.then(release);
      } else {
        release();
      }
      return response;
    } catch (error) {
      release();
      throw error;
    }
  }
}

type ChatGptWebAdapterFactory = (provider: CodexProviderConfig) => ProviderAdapter;

export interface BrowserModelReadiness {
  ready: boolean | null;
  code: "ready" | "chatgpt_browser_not_ready" | "not_launcher_managed";
  message?: string;
}

export function browserModelReadiness(config: AppConfig): BrowserModelReadiness {
  if (config.browserHost !== "launcher") {
    return { ready: null, code: "not_launcher_managed" };
  }
  const readiness = launcherBrowserHostReadiness(config.browserHostDescriptorPath!);
  if (readiness.ready) return { ready: true, code: "ready" };
  return {
    ready: false,
    code: "chatgpt_browser_not_ready",
    message: "Browser ChatGPT is not ready. The program checks the saved session automatically. Only enter credentials or complete a security challenge if the page actually requires it.",
  };
}

function browserModelNotReadyResponse(readiness: BrowserModelReadiness): Response {
  return Response.json({
    error: {
      message: readiness.message ?? "Browser ChatGPT is not ready.",
      type: "invalid_request_error",
      code: "chatgpt_browser_not_ready",
    },
  }, { status: 409 });
}

export function routeChatGptWebRequest(parsed: CodexParsedRequest, config: AppConfig): ChatGptWebModelRoute {
  const route = requireChatGptWebModelRoute(parsed.modelId, config.proAvailable);
  parsed.modelId = route.backendModelId;
  parsed.options.reasoning = route.adapterEffort;
  return route;
}

interface NativeModelCatalogCache {
  nativeCatalog?: Record<string, unknown>;
}

const MODEL_CATALOG_SOURCE_HEADER = "x-codex-model-catalog-source";
const MODEL_CATALOG_FAILURE_ORIGIN_HEADER = "x-codex-model-catalog-failure-origin";

type ModelCatalogFailureOrigin =
  | "upstream-response"
  | "upstream-transport"
  | "upstream-invalid-response"
  | "last-known-good-invalid";

function modelCatalogFailureResponse(response: Response, origin: ModelCatalogFailureOrigin): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set(MODEL_CATALOG_FAILURE_ORIGIN_HEADER, origin);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function augmentedModelCatalogResponse(
  nativeCatalog: Record<string, unknown>,
  config: AppConfig,
  contextOverride: (() => CodexModelContextOverride | undefined) | undefined,
  source: "upstream" | "last-known-good",
  upstream?: Response,
): Response {
  const catalog = augmentNativeModelCatalog(nativeCatalog, config, contextOverride?.());
  const body = JSON.stringify(catalog);
  const headers = upstream ? new Headers(upstream.headers) : new Headers();
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  headers.set("cache-control", "no-store");
  headers.set(MODEL_CATALOG_SOURCE_HEADER, source);
  headers.set("etag", `W/\"${createHash("sha256").update(body).digest("base64url")}\"`);
  return new Response(body, {
    status: 200,
    statusText: source === "upstream" ? upstream?.statusText : "OK",
    headers,
  });
}

export async function modelsRequest(
  req: Request,
  config: AppConfig,
  fetchUpstream?: NativeFetch,
  contextOverride?: () => CodexModelContextOverride | undefined,
  cache?: NativeModelCatalogCache,
): Promise<Response> {
  let upstream: Response;
  try {
    upstream = await forwardNativeCodexRequest(req, "models", fetchUpstream);
  } catch (error) {
    if (cache?.nativeCatalog) {
      try {
        return augmentedModelCatalogResponse(cache.nativeCatalog, config, contextOverride, "last-known-good");
      } catch (cacheError) {
        return modelCatalogFailureResponse(formatErrorResponse(
          502,
          "invalid_response_error",
          cacheError instanceof Error ? cacheError.message : String(cacheError),
        ), "last-known-good-invalid");
      }
    }
    return modelCatalogFailureResponse(
      formatErrorResponse(502, "upstream_error", error instanceof Error ? error.message : String(error)),
      "upstream-transport",
    );
  }
  if (!upstream.ok) {
    if (upstream.status >= 500 && cache?.nativeCatalog) {
      try {
        return augmentedModelCatalogResponse(cache.nativeCatalog, config, contextOverride, "last-known-good");
      } catch (error) {
        return modelCatalogFailureResponse(
          formatErrorResponse(502, "invalid_response_error", error instanceof Error ? error.message : String(error)),
          "last-known-good-invalid",
        );
      }
    }
    if (upstream.status >= 400 && upstream.status < 500 && cache) {
      // Authentication, authorization, and request-contract failures invalidate the generation's
      // fallback authority. A later transport failure must not revive metadata obtained before a
      // definitive native-account rejection.
      delete cache.nativeCatalog;
    }
    return modelCatalogFailureResponse(upstream, "upstream-response");
  }
  let nativeCatalog: Record<string, unknown>;
  try {
    const decoded = await upstream.json();
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new Error("Native Codex models response must be a JSON object");
    }
    nativeCatalog = decoded as Record<string, unknown>;
    const response = augmentedModelCatalogResponse(nativeCatalog, config, contextOverride, "upstream", upstream);
    if (cache) cache.nativeCatalog = structuredClone(nativeCatalog);
    return response;
  } catch (error) {
    return modelCatalogFailureResponse(
      formatErrorResponse(502, "invalid_response_error", error instanceof Error ? error.message : String(error)),
      "upstream-invalid-response",
    );
  }
}

export async function modelCatalogTurnAdmission(
  config: Pick<AppConfig, "host" | "port">,
  fetchHealth: typeof fetch = fetch,
): Promise<{ ready: boolean; code?: string; message?: string }> {
  try {
    const response = await fetchHealth(`http://${config.host}:${config.port}/healthz`, {
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const health = await response.json() as Record<string, unknown>;
    if (health.catalog_ready === true && health.model_catalog_tool_capable === true) {
      return { ready: true };
    }
  } catch {
    // The structured fail-closed result below is intentionally independent of transport details.
  }
  return {
    ready: false,
    code: "codex_model_catalog_not_ready",
    message: "Codex tool-capable model metadata is not ready; retry after the model catalog refreshes.",
  };
}

export async function nativeSearchRequest(
  req: Request,
  fetchUpstream?: NativeFetch,
): Promise<Response> {
  try {
    return await forwardNativeCodexRequest(req, "alpha/search", fetchUpstream);
  } catch (error) {
    return formatErrorResponse(502, "upstream_error", error instanceof Error ? error.message : String(error));
  }
}

function toolBridgeMaps(parsed: CodexParsedRequest): {
  toolNsMap: Map<string, { namespace: string; name: string }>;
  freeformToolNames: Set<string>;
  toolSearchToolNames: Set<string>;
} {
  const toolNsMap = new Map<string, { namespace: string; name: string }>();
  const freeformToolNames = new Set<string>();
  const toolSearchToolNames = new Set<string>();
  for (const tool of parsed.context.tools ?? []) {
    if (tool.namespace) toolNsMap.set(namespacedToolName(tool.namespace, tool.name), { namespace: tool.namespace, name: tool.name });
    if (tool.freeform) freeformToolNames.add(tool.name);
    if (tool.toolSearch) toolSearchToolNames.add(tool.name);
  }
  return { toolNsMap, freeformToolNames, toolSearchToolNames };
}

export async function responseRequest(
  req: Request,
  config: AppConfig,
  adapterFactory: ChatGptWebAdapterFactory = createChatGptWebAdapter,
): Promise<Response> {
  const nativeRequest = req.clone();
  let raw: unknown;
  try {
    raw = await readJsonRequestBody(req);
  } catch (error) {
    return formatErrorResponse(
      400,
      "invalid_request_error",
      error instanceof Error ? error.message : "Request body must be valid JSON",
    );
  }
  const requestedModel = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as { model?: unknown }).model
    : undefined;
  if (typeof requestedModel === "string" && !isChatGptWebModelSlug(requestedModel)) {
    try {
      return await forwardNativeCodexRequest(nativeRequest, "responses", undefined, raw);
    } catch (error) {
      return formatErrorResponse(502, "upstream_error", error instanceof Error ? error.message : String(error));
    }
  }
  const requestedPreviousResponseId = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as { previous_response_id?: unknown }).previous_response_id
    : undefined;
  const expanded = expandPreviousResponseInput(raw);
  let parsed: CodexParsedRequest;
  let route: ChatGptWebModelRoute;
  try {
    parsed = parseRequest(expanded);
    route = routeChatGptWebRequest(parsed, config);
  } catch (error) {
    return formatErrorResponse(400, "invalid_request_error", error instanceof Error ? error.message : String(error));
  }
  const browserReadiness = browserModelReadiness(config);
  if (browserReadiness.ready === false) return browserModelNotReadyResponse(browserReadiness);
  if (typeof requestedPreviousResponseId === "string" && expanded === raw) {
    return formatErrorResponse(
      409,
      "invalid_request_error",
      "Local continuation state for previous_response_id is unavailable; refusing to run ChatGPT Web with partial Codex context. Compact the Codex task or start a new task before retrying.",
    );
  }

  const compaction = parsed._compactionRequest === true;
  // Keep the wire response format separate from the adapter's read-only purpose.
  // Local Codex compaction consumes normal text, not the remote compaction blob.
  const localCompaction = !compaction && typeof requestedModel === "string"
    && isChatGptWebCodexModelAlias(requestedModel)
    && (parsed.context.tools?.length ?? 0) === 0
    && isNativeLocalCompactionRequest(raw);
  const compactionToolLedger = compaction ? extractTrailingCompletedToolLedger(parsed._rawBody) : [];
  if (compaction || localCompaction) {
    // History compaction is a dedicated summarization turn. It must never bind the active Codex
    // tool bridge or continue an in-flight MCP round; the returned summary becomes the next turn's
    // replacement history through the Responses compaction contract.
    delete parsed.context.tools;
    delete parsed.options.toolChoice;
    delete parsed.options.parallelToolCalls;
    parsed._compactionRequest = true;
    if (compaction) parsed.context.messages.push({ role: "user", content: COMPACT_PROMPT, timestamp: Date.now() });
  }

  // The compatibility alias is used only by the nested Codex Harness. Before any Browser-side
  // physical send, prove that this exact request's post-tool_choice surface still contains the
  // native custom-freeform file tool. Catalog metadata and a tool count are not execution proof.
  // The current durable native verifier is intentionally environment-tool-free; its verdict
  // request must not require write capability. All execution turns retain the original check.
  if (!compaction && !localCompaction && typeof requestedModel === "string"
    && isChatGptWebCodexModelAlias(requestedModel)
    && !hasActiveCustomFreeformFileChangeTool(parsed)
    && !postToolRecoveryCoordinator()?.isActiveNativeVerifierTurn(parsed)) {
    return formatErrorResponse(
      409,
      "codex_active_custom_freeform_apply_patch_unavailable",
      "The actual Codex turn does not expose an active custom-freeform apply_patch/file_change tool; Browser dispatch was refused.",
    );
  }

  const adapter = adapterFactory(providerConfig(config));
  const requestId = `req_${randomUUID().replaceAll("-", "")}`;
  const responseId = `resp_${randomUUID().replaceAll("-", "")}`;
  const queue = new AsyncEventQueue<AdapterEvent>();
  const abort = new AbortController();
  if (req.signal.aborted) abort.abort();
  else req.signal.addEventListener("abort", () => abort.abort(), { once: true });
  const run = async () => {
    try {
      await adapter.runTurn!(parsed, {
        headers: req.headers,
        abortSignal: abort.signal,
        requestId,
        responseId,
      }, event => queue.push(event));
    } catch (error) {
      queue.push({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      queue.close();
    }
  };
  const maps = toolBridgeMaps(parsed);
  const responseModel = route.slug;

  if (parsed.stream) {
    void run();
    const stream = bridgeToResponsesSSE(
      queue,
      responseModel,
      maps.toolNsMap,
      maps.freeformToolNames,
      maps.toolSearchToolNames,
      () => abort.abort(),
      2_000,
      {
        responseId,
        hideThinkingSummary: parsed.options.hideThinkingSummary,
        ...(compaction ? { compaction: true, compactionToolLedger } : {
          onCompletedResponse: (response: Record<string, unknown>) => rememberResponseState(parsed._rawBody, response, { force: true }),
        }),
      },
    );
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  await run();
  const events = await queue.collect();
  const json = buildResponseJSON(events, responseModel, {
    responseId,
    hideThinkingSummary: parsed.options.hideThinkingSummary,
    toolNsMap: maps.toolNsMap,
    freeformToolNames: maps.freeformToolNames,
    toolSearchToolNames: maps.toolSearchToolNames,
    ...(compaction ? { compaction: true, compactionToolLedger } : {}),
  });
  if (!compaction) rememberResponseState(parsed._rawBody, json, { force: true });
  return Response.json(json);
}

export async function compactRequest(
  req: Request,
  config: AppConfig,
  adapterFactory: ChatGptWebAdapterFactory = createChatGptWebAdapter,
): Promise<Response> {
  const nativeRequest = req.clone();
  let raw: Record<string, unknown>;
  try {
    const parsed = await readJsonRequestBody(req);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    raw = parsed as Record<string, unknown>;
  } catch (error) {
    return formatErrorResponse(
      400,
      "invalid_request_error",
      error instanceof Error ? error.message : "Compaction request body must be a JSON object",
    );
  }
  const headerTurnMetadata = req.headers.get("x-codex-turn-metadata");
  if (headerTurnMetadata) {
    const existingMetadata = raw.client_metadata;
    const clientMetadata = existingMetadata && typeof existingMetadata === "object" && !Array.isArray(existingMetadata)
      ? existingMetadata as Record<string, unknown>
      : {};
    raw = {
      ...raw,
      client_metadata: {
        ...clientMetadata,
        // `/responses/compact` carries native turn authority in this canonical Codex header,
        // unlike ordinary `/responses` payloads where the same value also appears in the body.
        "x-codex-turn-metadata": headerTurnMetadata,
      },
    };
  }
  if (typeof raw.model !== "string" || !raw.model) {
    return formatErrorResponse(400, "invalid_request_error", "Compaction request requires a model");
  }
  if (!isChatGptWebModelSlug(raw.model)) {
    try {
      return await forwardNativeCodexRequest(nativeRequest, "responses/compact", undefined, raw);
    } catch (error) {
      return formatErrorResponse(502, "upstream_error", error instanceof Error ? error.message : String(error));
    }
  }
  try {
    requireChatGptWebModelRoute(raw.model, config.proAvailable);
  } catch (error) {
    return formatErrorResponse(400, "invalid_request_error", error instanceof Error ? error.message : String(error));
  }
  const input = Array.isArray(raw.input) ? raw.input : [];
  const headers = new Headers(req.headers);
  headers.set("content-type", "application/json");
  const internal = new Request("http://127.0.0.1/v1/responses", {
    method: "POST",
    headers,
    body: JSON.stringify({ ...raw, stream: false, input: [...input, { type: "compaction_trigger" }] }),
    signal: req.signal,
  });
  const response = await responseRequest(internal, config, adapterFactory);
  if (!response.ok) return response;
  let body: {
    output?: unknown[];
    status?: unknown;
    error?: { message?: unknown; type?: unknown; code?: unknown } | null;
  };
  try {
    body = await response.json() as typeof body;
  } catch {
    return formatErrorResponse(502, "invalid_response_error", "Compaction turn returned invalid JSON");
  }
  if (body.error) {
    const error = {
      message: typeof body.error.message === "string" ? body.error.message : "Compaction turn failed",
      type: typeof body.error.type === "string" ? body.error.type : "upstream_error",
      code: typeof body.error.code === "string" ? body.error.code : null,
    };
    return Response.json(
      { error },
      { status: httpStatusFromTerminalError(error) },
    );
  }
  if (body.status !== "completed") {
    return formatErrorResponse(502, "upstream_error", `Compaction turn failed (status: ${String(body.status ?? "unknown")})`);
  }
  const items = (body.output ?? []).filter(
    (item): item is { type: "compaction"; encrypted_content?: string } =>
      Boolean(item && typeof item === "object" && (item as { type?: string }).type === "compaction"),
  );
  if (items.length !== 1) {
    return formatErrorResponse(502, "invalid_response_error", `Compaction turn produced ${items.length} compaction items; expected one`);
  }
  const summary = typeof items[0]!.encrypted_content === "string"
    ? decodeCompactionSummary(items[0]!.encrypted_content)
    : null;
  if (!summary?.trim()) {
    return formatErrorResponse(502, "invalid_response_error", "Compaction turn produced an empty summary");
  }
  return Response.json({ output: buildCompactV1Output(extractCompactUserMessages(input), summary) });
}

export function startServer(
  config: AppConfig,
  dependencies: { fetchUpstream?: NativeFetch; onShutdown?: () => void | Promise<void>;
    startupMode?: "normal" | "recovery-dependency"; browserProvider?: WorkbenchBrowserProvider } = {},
): Bun.Server<undefined> & { shutdown(): Promise<void> } {
  const recoveryDependency = dependencies.startupMode === "recovery-dependency";
  if (dependencies.startupMode !== undefined && dependencies.startupMode !== "normal" && !recoveryDependency) {
    throw new Error("Unsupported Provider startup mode");
  }
  if (recoveryDependency && (config.mode !== "browser-only" || config.browserHost !== "launcher")) {
    throw new Error("Recovery dependency requires the prepared launcher Browser route");
  }
  const browserProvider = dependencies.browserProvider;
  if (browserProvider && (recoveryDependency || config.mode !== "browser-only")) {
    throw new Error("Local Browser catalog is only available in normal browser-only startup");
  }
  browserProvider?.assertUsable();
  const localCatalogReady = () => {
    if (!browserProvider) return false;
    try { browserProvider.assertUsable(); return true; } catch { return false; }
  };
  const startedAt = Date.now();
  if (config.mode === "full") {
    void TurnBroker.forSocket(config.brokerSocketPath).listen().catch(error => {
      console.error(
        `[chatgpt-web] turn broker endpoint is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
  let draining = recoveryDependency;
  let shutdownPromise: Promise<void> | undefined;
  let shutdownState: "idle" | "requested" | "failed" | "stopped" = "idle";
  let successfulModelCatalogRequests = 0;
  let lastSuccessfulModelCatalogRequestAt: string | null = null;
  let lastModelCatalogHttpStatus: number | null = null;
  let lastModelCatalogSource: "upstream" | "last-known-good" | "pinned-local" | null = null;
  let modelCatalogFallbackCount = 0;
  const modelCatalogCache: NativeModelCatalogCache = {};
  const httpTurns = new HttpTurnCounter();
  const activity = () => {
    const activeSessionTurns = chatGptTurnSessions.activeCount();
    const activeNativeRelayTurns = chatGptNativeRelayRuns.activeCount();
    return {
      active_http_turns: httpTurns.count(),
      active_browser_turns: activeSessionTurns + activeNativeRelayTurns,
      active_native_relay_turns: activeNativeRelayTurns,
      cached_native_relay_runs: chatGptNativeRelayRuns.cachedCount(),
    };
  };
  const controlAuthorized = (req: Request): boolean => {
    const header = req.headers.get("authorization") ?? "";
    const expected = Buffer.from(`Bearer ${config.controlToken}`);
    const actual = Buffer.from(header);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/healthz") {
        const browserReadiness = browserModelReadiness(config);
        const localReady = localCatalogReady();
        const upstreamReady = !browserProvider && lastModelCatalogHttpStatus !== null
          && lastModelCatalogHttpStatus >= 200 && lastModelCatalogHttpStatus < 300;
        const catalogAccountReady = lastModelCatalogHttpStatus === null
          ? null
          : lastModelCatalogHttpStatus === 401 || lastModelCatalogHttpStatus === 403
            ? false
            : lastModelCatalogHttpStatus >= 200 && lastModelCatalogHttpStatus < 300
              ? true
              : null;
        return Response.json({
          status: shutdownState === "failed" ? "degraded" : "ok",
          shutdown_state: shutdownState,
          service: "codex-chatgpt-web",
          version: VERSION,
          mode: config.mode,
          startup_mode: dependencies.startupMode ?? "normal",
          pid: process.pid,
          port: config.port,
          uptime: (Date.now() - startedAt) / 1_000,
          accepting_turns: !draining,
          provider_ready: !draining,
          browser_ready: browserReadiness.ready,
          model_turns_ready: !draining && browserReadiness.ready !== false,
          account_ready: browserReadiness.ready === false ? false
            : browserReadiness.ready === true ? true : catalogAccountReady,
          catalog_ready: browserReadiness.ready !== false
            && (localReady || upstreamReady),
          model_catalog_tool_capable: localReady || (upstreamReady
            && nativeCatalogSupportsChatGptWebDirectApplyPatch(modelCatalogCache.nativeCatalog)),
          model_catalog_source: browserProvider ? (localReady ? "pinned-local" : null) : lastModelCatalogSource,
          model_catalog_sha256: localReady ? browserProvider!.catalogSha256 : null,
          model_catalog_fallback_count: modelCatalogFallbackCount,
          last_model_catalog_http_status: lastModelCatalogHttpStatus,
          successful_model_catalog_requests: successfulModelCatalogRequests,
          last_successful_model_catalog_request_at: lastSuccessfulModelCatalogRequestAt,
          ...activity(),
        });
      }
      if (recoveryDependency && !(req.method === "POST"
        && (url.pathname === "/admin/shutdown" || url.pathname === "/admin/drain"))) {
        return formatErrorResponse(503, "server_error", "Recovery dependency is passive; Browser, catalog and turns are deferred");
      }
      if (req.method === "POST" && (url.pathname === "/admin/drain" || url.pathname === "/admin/resume")) {
        if (!controlAuthorized(req)) return new Response("Unauthorized", { status: 401 });
        if (url.pathname === "/admin/resume" && shutdownState !== "idle") {
          return Response.json({ status: "refused", reason: "shutdown_not_resumable",
            shutdown_state: shutdownState, accepting_turns: false, ...activity() }, { status: 409 });
        }
        draining = url.pathname === "/admin/drain";
        return Response.json({ status: "ok", accepting_turns: !draining, ...activity() });
      }
      if (req.method === "POST" && url.pathname === "/admin/cancel-browser-turns") {
        if (!controlAuthorized(req)) return new Response("Unauthorized", { status: 401 });
        const cancelled = chatGptTurnSessions.clear() + chatGptNativeRelayRuns.clear();
        return Response.json({ status: "ok", cancelled_browser_turns: cancelled, ...activity() });
      }
      if (req.method === "POST" && url.pathname === "/admin/shutdown") {
        if (!controlAuthorized(req)) return new Response("Unauthorized", { status: 401 });
        const current = activity();
        if (shutdownState === "failed") {
          return Response.json({ status: "refused", reason: "shutdown_cleanup_unconfirmed",
            shutdown_state: shutdownState, accepting_turns: false, ...current }, { status: 409 });
        }
        if (!draining || current.active_http_turns > 0 || current.active_browser_turns > 0) {
          return Response.json(
            {
              status: "refused",
              accepting_turns: !draining,
              ...current,
            },
            { status: 409 },
          );
        }
        if (shutdownState === "idle") {
          // Reserve before the deferred callback so resume cannot undo admission.
          shutdownState = "requested";
          setTimeout(shutdown, 0);
        }
        // This acknowledges the request, not successful resource settlement.
        return Response.json({ status: "ok", shutdown_state: shutdownState, accepting_turns: false, ...current });
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        if (draining) {
          return formatErrorResponse(
            503,
            "server_error",
            "codex-chatgpt-web is draining for a requested service operation",
          );
        }
        return httpTurns.track(async () => {
          const response = browserProvider
            ? (localCatalogReady()
              ? Response.json(browserProvider.catalog, { headers: {
                "cache-control": "no-store", [MODEL_CATALOG_SOURCE_HEADER]: "pinned-local",
              } })
              : formatErrorResponse(503, "server_error", "Local Browser model catalog is no longer valid"))
            : await modelsRequest(
            req,
            config,
            dependencies.fetchUpstream,
            readCodexModelContextOverride,
            modelCatalogCache,
          );
          lastModelCatalogHttpStatus = response.status;
          if (response.ok) {
            const source = response.headers.get(MODEL_CATALOG_SOURCE_HEADER);
            lastModelCatalogSource = source === "last-known-good" || source === "pinned-local" ? source : "upstream";
            if (source === "last-known-good") modelCatalogFallbackCount += 1;
            successfulModelCatalogRequests += 1;
            lastSuccessfulModelCatalogRequestAt = new Date().toISOString();
          } else {
            lastModelCatalogSource = null;
          }
          return response;
        }, req.signal);
      }
      if (req.method === "GET" && url.pathname === "/v1/responses") {
        return new Response("Responses WebSocket transport is not enabled on this local route", {
          status: 426,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/responses") {
        if (draining) return formatErrorResponse(503, "server_error", "codex-chatgpt-web is draining for a requested service operation");
        return httpTurns.track(() => responseRequest(req, config), req.signal);
      }
      if (req.method === "POST" && url.pathname === "/v1/responses/compact") {
        if (draining) return formatErrorResponse(503, "server_error", "codex-chatgpt-web is draining for a requested service operation");
        return httpTurns.track(() => compactRequest(req, config), req.signal);
      }
      if (req.method === "POST" && url.pathname === "/v1/alpha/search") {
        if (draining) return formatErrorResponse(503, "server_error", "codex-chatgpt-web is draining for a requested service operation");
        return httpTurns.track(() => nativeSearchRequest(req, dependencies.fetchUpstream), req.signal);
      }
      return new Response("Not found", { status: 404 });
    },
  });
  function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    draining = true;
    shutdownState = "requested";
    // Claim before any synchronous cleanup hook can fail or reenter this method.
    shutdownPromise = Promise.resolve().then(async () => {
      chatGptTurnSessions.clear();
      chatGptNativeRelayRuns.clear();
      flushResponseState();
      const results = await Promise.allSettled([
        Promise.resolve().then(() => closeChatGptBrowserWorkers()),
        Promise.resolve().then(() => closeTurnBrokers()),
        Promise.resolve().then(() => dependencies.onShutdown?.()),
      ]);
      const failures = results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map(result => result.reason);
      if (failures.length > 0) {
        // Keep the original errors and live holders; do not close the last
        // service listener after Workbench or another holder reports UNKNOWN.
        throw new AggregateError(failures, "Provider shutdown cleanup is unconfirmed; service remains draining");
      }
      await server.stop(true);
      shutdownState = "stopped";
    });
    // Observe for diagnostics without replacing the retained rejected promise.
    void shutdownPromise.catch(error => {
      shutdownState = "failed";
      process.exitCode = 1;
      console.error(`[codex-chatgpt-web] server shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return shutdownPromise;
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  // Startup failure must use the same retained cleanup as signals/admin shutdown,
  // not Bun's raw listener stop which does not settle owned resources.
  return Object.assign(server, { shutdown });
}

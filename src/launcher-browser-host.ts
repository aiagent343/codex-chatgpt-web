import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { expandUserPath } from "./config";
import { processRunning } from "./process";

export const LAUNCHER_BROWSER_HOST_KIND = "codex-web-gpt-launcher";
export const LAUNCHER_BROWSER_MODES = ["ELECTRON_EMBEDDED", "SYSTEM_CHROME"] as const;
export type LauncherBrowserMode = typeof LAUNCHER_BROWSER_MODES[number];

export interface LauncherBrowserHostDescriptor {
  version: 1;
  kind: typeof LAUNCHER_BROWSER_HOST_KIND;
  pid: number;
  endpoint: string;
  control: {
    endpoint: string;
    token: string;
  };
  helper: {
    executable: string;
    script: string;
  };
  partition: string;
  idleUrl: string;
  surfaceId: string;
  createdAt: string;
  browserMode: LauncherBrowserMode;
  readinessProbeOnly?: boolean;
  browserExecutable?: string;
  browserProfilePath?: string;
}

export interface LauncherBrowserConnection {
  descriptor: LauncherBrowserHostDescriptor;
  browser: Browser;
  context: BrowserContext;
  page: Page;
}

export class LauncherBrowserConnectionCleanupError extends Error {
  constructor(
    readonly browser: Browser,
    readonly originalError: unknown,
    readonly cleanupError: unknown,
  ) {
    super("Launcher browser connection cleanup is unconfirmed", { cause: originalError });
    this.name = "LauncherBrowserConnectionCleanupError";
  }
}

export interface LauncherBrowserHostReadiness {
  ready: boolean;
  reason: "READY" | "DESCRIPTOR_UNAVAILABLE" | "AUTH_CONFIRMATION_REQUIRED";
  browserMode?: LauncherBrowserMode;
}

function assertLoopbackEndpoint(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is missing`);
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw new Error(`${label} is not a valid URL`); }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    throw new Error(`${label} must use http://127.0.0.1`);
  }
  if (!parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${label} must contain only a loopback host and explicit port`);
  }
  return parsed.origin;
}

function assertDescriptorShape(value: unknown): LauncherBrowserHostDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Launcher browser descriptor is not an object");
  }
  const descriptor = value as Partial<LauncherBrowserHostDescriptor>;
  if (descriptor.version !== 1 || descriptor.kind !== LAUNCHER_BROWSER_HOST_KIND) {
    throw new Error("Launcher browser descriptor has an unsupported identity or version");
  }
  if (!Number.isInteger(descriptor.pid) || descriptor.pid! < 1) {
    throw new Error("Launcher browser descriptor has an invalid pid");
  }
  const endpoint = assertLoopbackEndpoint(descriptor.endpoint, "Launcher CDP endpoint");
  if (!descriptor.control || typeof descriptor.control !== "object") {
    throw new Error("Launcher browser descriptor is missing its control channel");
  }
  const controlEndpoint = assertLoopbackEndpoint(descriptor.control.endpoint, "Launcher control endpoint");
  if (typeof descriptor.control.token !== "string" || !/^[A-Za-z0-9_-]{40,}$/.test(descriptor.control.token)) {
    throw new Error("Launcher browser descriptor has an invalid control token");
  }
  if (!descriptor.helper || typeof descriptor.helper !== "object") {
    throw new Error("Launcher browser descriptor is missing its Node helper command");
  }
  const helperExecutable = typeof descriptor.helper.executable === "string" ? resolve(descriptor.helper.executable) : "";
  const helperScript = typeof descriptor.helper.script === "string" ? resolve(descriptor.helper.script) : "";
  if (!helperExecutable || !existsSync(helperExecutable)) {
    throw new Error("Launcher browser descriptor helper executable does not exist");
  }
  if (!helperScript || !existsSync(helperScript)) {
    throw new Error("Launcher browser descriptor helper script does not exist");
  }
  const browserMode = descriptor.browserMode ?? "ELECTRON_EMBEDDED";
  if (!LAUNCHER_BROWSER_MODES.includes(browserMode as LauncherBrowserMode)) {
    throw new Error("Launcher browser descriptor has an invalid browser mode");
  }
  const expectedPartition = browserMode === "SYSTEM_CHROME"
    ? "system:zhiluopan-ai-model-browser"
    : "persist:codex-web-gpt-chatgpt";
  if (descriptor.partition !== expectedPartition) {
    throw new Error("Launcher browser descriptor identifies an unexpected browser partition");
  }
  const expectedIdleUrl = browserMode === "SYSTEM_CHROME"
    ? "https://chatgpt.com/"
    : "about:blank#codex-web-gpt-browser-host";
  if (descriptor.idleUrl !== expectedIdleUrl) {
    throw new Error("Launcher browser descriptor identifies an unexpected idle surface");
  }
  if (typeof descriptor.surfaceId !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(descriptor.surfaceId)) {
    throw new Error("Launcher browser descriptor has an invalid owned surface id");
  }
  if (typeof descriptor.createdAt !== "string" || Number.isNaN(Date.parse(descriptor.createdAt))) {
    throw new Error("Launcher browser descriptor has an invalid creation time");
  }
  return {
    version: 1,
    kind: LAUNCHER_BROWSER_HOST_KIND,
    pid: descriptor.pid!,
    endpoint,
    control: { endpoint: controlEndpoint, token: descriptor.control.token },
    helper: { executable: helperExecutable, script: helperScript },
    partition: descriptor.partition,
    idleUrl: descriptor.idleUrl,
    surfaceId: descriptor.surfaceId,
    createdAt: descriptor.createdAt,
    browserMode,
    readinessProbeOnly: descriptor.readinessProbeOnly === true,
    ...(typeof descriptor.browserExecutable === "string" ? { browserExecutable: resolve(descriptor.browserExecutable) } : {}),
    ...(typeof descriptor.browserProfilePath === "string" ? { browserProfilePath: resolve(descriptor.browserProfilePath) } : {}),
  };
}

export function readLauncherBrowserHostDescriptor(configuredPath: string): LauncherBrowserHostDescriptor {
  const path = resolve(expandUserPath(configuredPath));
  if (!existsSync(path)) throw new Error(`Launcher browser host is unavailable: descriptor is missing at ${path}`);
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`Launcher browser descriptor is not a regular file: ${path}`);
  if (process.platform !== "win32") {
    if ((stat.mode & 0o077) !== 0) throw new Error(`Launcher browser descriptor has unsafe permissions: ${path}`);
    const getuid = process.getuid;
    if (typeof getuid === "function" && stat.uid !== getuid()) {
      throw new Error(`Launcher browser descriptor is not owned by the current user: ${path}`);
    }
  }
  let decoded: unknown;
  try { decoded = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    throw new Error(`Launcher browser descriptor is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const descriptor = assertDescriptorShape(decoded);
  if (!processRunning(descriptor.pid)) {
    throw new Error(`Launcher browser host process is not running (pid ${descriptor.pid})`);
  }
  return descriptor;
}

/**
 * A side-effect-free admission check for model turns. Descriptor publication is the launcher's
 * durable authority that manual authentication completed; a readiness-only descriptor must never
 * admit a real model request.
 */
export function launcherBrowserHostReadiness(configuredPath: string): LauncherBrowserHostReadiness {
  try {
    const descriptor = readLauncherBrowserHostDescriptor(configuredPath);
    if (descriptor.readinessProbeOnly === true) {
      return {
        ready: false,
        reason: "AUTH_CONFIRMATION_REQUIRED",
        browserMode: descriptor.browserMode,
      };
    }
    return { ready: true, reason: "READY", browserMode: descriptor.browserMode };
  } catch {
    return { ready: false, reason: "DESCRIPTOR_UNAVAILABLE" };
  }
}

async function assertCdpReady(descriptor: LauncherBrowserHostDescriptor, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${descriptor.endpoint}/json/version`, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json() as Record<string, unknown>;
    if (typeof body.webSocketDebuggerUrl !== "string" || !body.webSocketDebuggerUrl.startsWith("ws://127.0.0.1:")) {
      throw new Error("CDP metadata did not expose a loopback WebSocket endpoint");
    }
  } catch (error) {
    throw new Error(`Launcher browser CDP endpoint is not ready: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function selectLauncherPage(
  browser: Browser,
  descriptor: LauncherBrowserHostDescriptor,
  timeoutMs: number,
  surfaceId = descriptor.surfaceId,
  abortSignal?: AbortSignal,
): Promise<{ context: BrowserContext; page: Page }> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (abortSignal?.aborted) {
      throw new DOMException("Launcher browser connection aborted", "AbortError");
    }
    const candidates = browser.contexts().flatMap(context => context.pages().map(page => ({ context, page })));
    if (descriptor.browserMode === "SYSTEM_CHROME") {
      const eligible = candidates.filter(candidate => {
        try { return new URL(candidate.page.url()).origin === "https://chatgpt.com"; }
        catch { return false; }
      });
      const temporary = eligible.filter(candidate => {
        try { return new URL(candidate.page.url()).searchParams.get("temporary-chat") === "true"; }
        catch { return false; }
      });
      const preferred = temporary.length > 0 ? temporary : eligible;
      if (preferred.length === 1) return preferred[0];
      if (preferred.length > 1) {
        throw new Error(`System Chrome exposed ${preferred.length} eligible ChatGPT pages; close extras before confirming login`);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
      continue;
    }
    const inspected = await Promise.all(candidates.map(async candidate => ({
      ...candidate,
      surfaceId: await candidate.page.evaluate(
        () => (globalThis as typeof globalThis & { __CODEX_WEB_GPT_SURFACE_ID__?: unknown })
          .__CODEX_WEB_GPT_SURFACE_ID__,
      ).catch(() => undefined),
    })));
    const owned = inspected.filter(candidate => candidate.surfaceId === surfaceId);
    if (owned.length === 1) {
      return { context: owned[0].context, page: owned[0].page };
    }
    if (owned.length > 1) {
      throw new Error(`Launcher browser host exposed ${owned.length} surfaces with the same ownership id`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error("Launcher browser host did not expose its owned browser surface");
}

export async function connectLauncherBrowserHost(
  descriptorPath: string,
  timeoutMs = 20_000,
  surfaceId?: string,
  abortSignal?: AbortSignal,
): Promise<LauncherBrowserConnection> {
  if (abortSignal?.aborted) {
    throw new DOMException("Launcher browser connection aborted", "AbortError");
  }
  const descriptor = readLauncherBrowserHostDescriptor(descriptorPath);
  await assertCdpReady(descriptor, Math.min(timeoutMs, 5_000));
  let browser: Browser;
  try {
    browser = await chromium.connectOverCDP(descriptor.endpoint, { timeout: timeoutMs });
  } catch (error) {
    throw new Error(`Could not connect Playwright to the launcher browser: ${error instanceof Error ? error.message : String(error)}`);
  }
  let closePromise: Promise<void> | undefined;
  const closeOnce = () => closePromise ??= Promise.resolve().then(() => browser.close());
  // Abort and selection failure join the same disconnect, including its rejection.
  const closeOnAbort = () => { void closeOnce().catch(() => {}); };
  abortSignal?.addEventListener("abort", closeOnAbort, { once: true });
  try {
    if (abortSignal?.aborted) {
      throw new DOMException("Launcher browser connection aborted", "AbortError");
    }
    const { context, page } = await selectLauncherPage(
      browser,
      descriptor,
      timeoutMs,
      surfaceId,
      abortSignal,
    );
    if (abortSignal?.aborted) {
      throw new DOMException("Launcher browser connection aborted", "AbortError");
    }
    return { descriptor, browser, context, page };
  } catch (error) {
    try { await closeOnce(); }
    catch (cleanupError) {
      throw new LauncherBrowserConnectionCleanupError(browser, error, cleanupError);
    }
    throw error;
  } finally {
    abortSignal?.removeEventListener("abort", closeOnAbort);
  }
}

export async function inspectLauncherBrowserHost(
  descriptorPath: string,
  options: { detectPro?: boolean; timeoutMs?: number } = {},
): Promise<{ proAvailable?: boolean; url: string }> {
  const descriptor = readLauncherBrowserHostDescriptor(descriptorPath);
  const timeoutMs = options.timeoutMs ?? (options.detectPro
    ? LAUNCHER_CAPABILITY_INSPECTION_TIMEOUT_MS
    : LAUNCHER_SESSION_INSPECTION_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(`${descriptor.control.endpoint}/v1/session/inspect`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.control.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ detectPro: options.detectPro === true }),
      signal: controller.signal,
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : `HTTP ${response.status}`);
    if (body.authenticated !== true || body.temporary !== true || typeof body.url !== "string") {
      throw new Error("Launcher returned invalid ChatGPT session evidence");
    }
    if (options.detectPro && typeof body.proAvailable !== "boolean") {
      throw new Error("Launcher did not return ChatGPT Pro capability evidence");
    }
    return { url: body.url, ...(options.detectPro ? { proAvailable: body.proAvailable as boolean } : {}) };
  } catch (error) {
    const detail = timedOut
      ? `session inspection timed out after ${timeoutMs}ms`
      : error instanceof Error ? error.message : String(error);
    throw new Error(`Launcher ChatGPT session could not be verified: ${detail}`);
  } finally {
    clearTimeout(timer);
  }
}

export const LAUNCHER_SESSION_INSPECTION_TIMEOUT_MS = 30_000;
export const LAUNCHER_CAPABILITY_INSPECTION_TIMEOUT_MS = 120_000;

export type LauncherTurnActivity =
  | { phase: "start"; traceId: string; helperPid: number }
  | {
      phase: "end";
      traceId: string;
      helperPid: number;
      status: "completed" | "failed" | "aborted";
      message?: string;
    };

export interface LauncherBrowserNodeRecovery {
  traceId: string;
  helperPid: number;
  attempt: number;
  reasonCode: string;
}

export type LauncherBrowserSessionFailureKind = "browser_transport_failure" | "model_response_failure";

export interface LauncherBrowserSessionRecovery {
  traceId: string;
  helperPid: number;
  attempt: number;
  failureKind: LauncherBrowserSessionFailureKind;
}

// Turn admission proves that the persistent ChatGPT page and authenticated session are ready.
// A cold Electron surface can require a real navigation, so the control request must outlive the
// old five-second allocation-only budget without changing the model/provider request contract.
export const LAUNCHER_TURN_START_TIMEOUT_MS = 120_000;
export const LAUNCHER_TURN_END_TIMEOUT_MS = 15_000;
export const LAUNCHER_BROWSER_NODE_RECOVERY_TIMEOUT_MS = 300_000;
export const LAUNCHER_BROWSER_SESSION_RECOVERY_TIMEOUT_MS = 300_000;

export async function notifyLauncherTurn(
  descriptorPath: string,
  activity: LauncherTurnActivity,
  timeoutMs = activity.phase === "end"
    ? LAUNCHER_TURN_END_TIMEOUT_MS
    : LAUNCHER_TURN_START_TIMEOUT_MS,
): Promise<{ surfaceId?: string }> {
  const descriptor = readLauncherBrowserHostDescriptor(descriptorPath);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${descriptor.control.endpoint}/v1/turn/${activity.phase}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.control.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(activity),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
    }
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (activity.phase === "start") {
      if (typeof body.surfaceId !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(body.surfaceId)) {
        throw new Error("Launcher browser control channel returned an invalid turn surface id");
      }
      return { surfaceId: body.surfaceId };
    }
    return {};
  } catch (error) {
    throw new Error(`Launcher browser control channel failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function recoverLauncherBrowserNode(
  descriptorPath: string,
  recovery: LauncherBrowserNodeRecovery,
  timeoutMs = LAUNCHER_BROWSER_NODE_RECOVERY_TIMEOUT_MS,
): Promise<{ browser_ready: true; page_ready: true; auth_ready: true }> {
  const descriptor = readLauncherBrowserHostDescriptor(descriptorPath);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${descriptor.control.endpoint}/v1/node/recover`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.control.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(recovery),
      signal: controller.signal,
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(typeof body.error === "string" ? body.error : `HTTP ${response.status}`);
    }
    if (body.browser_ready !== true || body.page_ready !== true || body.auth_ready !== true) {
      throw new Error("Launcher browser node recovery did not prove page and authentication readiness");
    }
    return { browser_ready: true, page_ready: true, auth_ready: true };
  } catch (error) {
    throw new Error(
      `Launcher browser node recovery failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function recoverLauncherBrowserSession(
  descriptorPath: string,
  recovery: LauncherBrowserSessionRecovery,
  timeoutMs = LAUNCHER_BROWSER_SESSION_RECOVERY_TIMEOUT_MS,
): Promise<{
  browser_ready: true;
  page_ready: true;
  auth_ready: true;
  instance_reset: true;
  session_healthy: true;
  failure_kind: LauncherBrowserSessionFailureKind;
}> {
  const descriptor = readLauncherBrowserHostDescriptor(descriptorPath);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${descriptor.control.endpoint}/v1/session/recover`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.control.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(recovery),
      signal: controller.signal,
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(typeof body.error === "string" ? body.error : `HTTP ${response.status}`);
    }
    if (body.browser_ready !== true
      || body.page_ready !== true
      || body.auth_ready !== true
      || body.instance_reset !== true
      || body.session_healthy !== true
      || body.failure_kind !== recovery.failureKind) {
      throw new Error("Launcher browser session recovery did not prove instance, page, and authentication readiness");
    }
    return {
      browser_ready: true,
      page_ready: true,
      auth_ready: true,
      instance_reset: true,
      session_healthy: true,
      failure_kind: recovery.failureKind,
    };
  } catch (error) {
    throw new Error(
      `Launcher browser session recovery failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

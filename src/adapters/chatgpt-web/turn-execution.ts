import { createHash } from "node:crypto";
import type { AdapterEvent, CodexParsedRequest } from "../../types";
import type { BrowserProgressSnapshot } from "./stall-supervisor";
import type { BrokerToolRequest } from "./turn-broker";
import {
  extractChatGptCompactionSourceRevision,
  extractChatGptTurnIdentity,
  extractChatGptTurnUserRevision,
} from "./environment";
import { MAX_CHATGPT_BROWSER_TABS } from "./concurrency";

export type ChatGptBrowserOutcome =
  | { type: "final"; answer: string }
  | { type: "error"; error: Error };

export interface ChatGptTraceEvent {
  kind: "reasoning" | "commentary";
  text: string;
  continuation?: boolean;
}

interface TraceWaiter {
  resolve: (event: ChatGptTraceEvent) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class ChatGptTraceFeed {
  private readonly queued: ChatGptTraceEvent[] = [];
  private readonly waiters = new Set<TraceWaiter>();

  push(event: ChatGptTraceEvent): void {
    const normalized = event.continuation ? event.text : event.text.trim();
    if (!normalized) return;
    const normalizedEvent = { ...event, text: normalized };
    const waiter = this.waiters.values().next().value as TraceWaiter | undefined;
    if (!waiter) {
      this.queued.push(normalizedEvent);
      return;
    }
    this.waiters.delete(waiter);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve(normalizedEvent);
  }

  drain(): ChatGptTraceEvent[] {
    return this.queued.splice(0);
  }

  next(signal?: AbortSignal): Promise<ChatGptTraceEvent> {
    const queued = this.queued.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (signal?.aborted) return Promise.reject(new DOMException("trace wait aborted", "AbortError"));
    return new Promise<ChatGptTraceEvent>((resolveWait, rejectWait) => {
      const waiter: TraceWaiter = { resolve: resolveWait, reject: rejectWait, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.onAbort = () => {
          this.waiters.delete(waiter);
          rejectWait(new DOMException("trace wait aborted", "AbortError"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }
}

interface TextWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Append-only browser Markdown feed. Waiters are notifications; `drain` owns consumption. */
export class ChatGptTextFeed {
  private readonly queued: string[] = [];
  private readonly waiters = new Set<TextWaiter>();
  private text = "";

  push(delta: string): void {
    if (!delta) return;
    this.text += delta;
    this.queued.push(delta);
    const waiter = this.waiters.values().next().value as TextWaiter | undefined;
    if (!waiter) return;
    this.waiters.delete(waiter);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve();
  }

  drain(): string[] {
    return this.queued.splice(0);
  }

  value(): string {
    return this.text;
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (this.queued.length > 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new DOMException("text wait aborted", "AbortError"));
    return new Promise<void>((resolveWait, rejectWait) => {
      const waiter: TextWaiter = { resolve: resolveWait, reject: rejectWait, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.onAbort = () => {
          this.waiters.delete(waiter);
          rejectWait(new DOMException("text wait aborted", "AbortError"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }
}

interface ProgressWaiter {
  resolve: (snapshot: BrowserProgressSnapshot) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Semantic progress only. Transport heartbeats intentionally never enter this feed. */
export class ChatGptBrowserProgressFeed {
  private latest?: BrowserProgressSnapshot;
  private readonly waiters = new Set<ProgressWaiter>();

  push(snapshot: BrowserProgressSnapshot): void {
    const waiter = this.waiters.values().next().value as ProgressWaiter | undefined;
    if (!waiter) {
      this.latest = snapshot;
      return;
    }
    this.waiters.delete(waiter);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve(snapshot);
  }

  drain(): BrowserProgressSnapshot[] {
    if (!this.latest) return [];
    const snapshot = this.latest;
    this.latest = undefined;
    return [snapshot];
  }

  next(signal?: AbortSignal): Promise<BrowserProgressSnapshot> {
    const queued = this.latest;
    if (queued) {
      this.latest = undefined;
      return Promise.resolve(queued);
    }
    if (signal?.aborted) return Promise.reject(new DOMException("progress wait aborted", "AbortError"));
    return new Promise<BrowserProgressSnapshot>((resolveWait, rejectWait) => {
      const waiter: ProgressWaiter = { resolve: resolveWait, reject: rejectWait, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.onAbort = () => {
          this.waiters.delete(waiter);
          rejectWait(new DOMException("progress wait aborted", "AbortError"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }
}

interface ChatGptTurnRuntimeBase {
  browser: Promise<string>;
  trace: ChatGptTraceFeed;
  text: ChatGptTextFeed;
  progress?: ChatGptBrowserProgressFeed;
  cancel: () => void;
}

export type ChatGptTurnRuntime =
  | (ChatGptTurnRuntimeBase & { mode: "tools"; token: Promise<string> })
  | (ChatGptTurnRuntimeBase & { mode: "read-only" });

export interface ChatGptNativeRelayRunEntry<T> {
  readonly promise: Promise<T>;
  readonly signal: AbortSignal;
  settledAt?: number;
}

interface StoredNativeRelayRunEntry<T> extends ChatGptNativeRelayRunEntry<T> {
  readonly abort: () => void;
  readonly scopeKey?: string;
  lastTouchedAt: number;
}

/**
 * Bounded lifecycle registry for Native Responses browser rounds.
 *
 * HTTP disconnects do not cancel these entries: a reconnect must attach to the
 * same browser work. Explicit runtime lifecycle control does cancel them, and
 * settled replay state is oldest-first bounded so a long-lived Provider cannot
 * accumulate one Promise/decision per request without limit.
 */
export class ChatGptNativeRelayRuns<T> {
  private readonly entries = new Map<string, StoredNativeRelayRunEntry<T>>();
  // In-memory replay protection only; durable task authority remains in Workbench.
  private readonly cancelledTurns = new Map<string, { at: number; pending: boolean; failed: boolean; wait?: Promise<void> }>();

  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly maxEntries = 256,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new Error("Native relay replay TTL must be non-negative");
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("Native relay replay capacity must be positive");
  }

  getOrCreate(
    key: string,
    start: (signal: AbortSignal) => Promise<T>,
    scope?: { threadId: string; turnId: string },
  ): { entry: ChatGptNativeRelayRunEntry<T>; created: boolean } {
    this.prune();
    const scopeKey = scope ? this.turnKey(scope.threadId, scope.turnId) : undefined;
    if (scopeKey && this.cancelledTurns.has(scopeKey)) {
      throw new DOMException("Native relay turn was explicitly stopped", "AbortError");
    }
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.scopeKey !== scopeKey) throw new Error("Native relay replay identity mismatch");
      existing.lastTouchedAt = this.now();
      return { entry: existing, created: false };
    }

    this.makeRoom();
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return start(controller.signal);
    });
    const entry: StoredNativeRelayRunEntry<T> = {
      promise,
      signal: controller.signal,
      abort: () => controller.abort(),
      ...(scopeKey ? { scopeKey } : {}),
      lastTouchedAt: this.now(),
    };
    this.entries.set(key, entry);

    const settle = () => {
      if (this.entries.get(key) === entry) {
        entry.settledAt = this.now();
        entry.lastTouchedAt = entry.settledAt;
      }
    };
    void promise.then(settle, settle);
    return { entry, created: true };
  }

  activeCount(): number {
    this.prune();
    let active = 0;
    for (const entry of this.entries.values()) if (entry.settledAt === undefined) active += 1;
    return active;
  }

  cachedCount(): number {
    this.prune();
    return this.entries.size;
  }

  /** Explicit semantic Stop, never an HTTP disconnect. Await the original work. */
  async cancelTurnAndWait(threadId: string, turnId: string): Promise<void> {
    const scopeKey = this.turnKey(threadId, turnId);
    this.prune();
    const previous = this.cancelledTurns.get(scopeKey);
    if (previous) return previous.wait;
    if (this.cancelledTurns.size >= this.maxEntries) {
      throw new Error("Native relay cancellation registry is full; shutdown is unconfirmed");
    }
    // Latch synchronously, including before the first HTTP request is admitted.
    const cancellation = { at: this.now(), pending: true, failed: false, wait: undefined as Promise<void> | undefined };
    this.cancelledTurns.set(scopeKey, cancellation);
    const pending: Promise<T>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.scopeKey !== scopeKey) continue;
      pending.push(entry.promise);
      entry.abort();
    }
    cancellation.wait = Promise.allSettled(pending).then(outcomes => {
      cancellation.pending = false;
      // Keep the rejection barrier for a full replay lifetime after physical drain.
      cancellation.at = this.now();
      for (const outcome of outcomes) {
        if (outcome.status === "rejected" && !(outcome.reason instanceof DOMException
          && outcome.reason.name === "AbortError")) {
          cancellation.failed = true;
          throw outcome.reason;
        }
      }
    });
    return cancellation.wait;
  }

  private turnKey(threadId: string, turnId: string): string {
    if (!threadId.trim() || !turnId.trim()) throw new Error("Native relay Stop requires exact thread and turn identity");
    return JSON.stringify([threadId, turnId]);
  }

  /** Abort active browser work, remove all replay state, and return active cancellations. */
  clear(): number {
    let active = 0;
    for (const entry of this.entries.values()) {
      if (entry.settledAt === undefined) active += 1;
      entry.abort();
    }
    this.entries.clear();
    this.cancelledTurns.clear();
    return active;
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, entry] of this.entries) {
      if (entry.settledAt === undefined || entry.lastTouchedAt > cutoff) continue;
      this.entries.delete(key);
    }
    for (const [scopeKey, cancellation] of this.cancelledTurns) {
      if (cancellation.at > cutoff || cancellation.pending || cancellation.failed) continue;
      this.cancelledTurns.delete(scopeKey);
    }
  }

  private makeRoom(): void {
    while (this.entries.size >= this.maxEntries) {
      let oldestKey: string | undefined;
      let oldestUse = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.entries) {
        if (entry.settledAt === undefined || entry.lastTouchedAt >= oldestUse) continue;
        oldestKey = key;
        oldestUse = entry.lastTouchedAt;
      }
      if (!oldestKey) {
        throw new Error(`ChatGPT native relay registry is full (${this.maxEntries} active entries)`);
      }
      this.entries.delete(oldestKey);
    }
  }
}

function sortJsonObjectMembers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonObjectMembers);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map(key => [key, sortJsonObjectMembers(record[key])]),
  );
}

function canonicalJson(value: unknown): string {
  // Normalize through the native JSON encoder first so undefined/toJSON/non-finite
  // values keep JSON.stringify semantics. Native request bodies are already JSON,
  // but the surrounding execution-key payload also carries derived identity fields.
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("ChatGPT execution identity must be JSON-serializable");
  return JSON.stringify(sortJsonObjectMembers(JSON.parse(encoded)));
}

function executionKey(parsed: CodexParsedRequest, payload: unknown): string {
  return createHash("sha256").update(canonicalJson({
    modelId: parsed.modelId,
    reasoning: parsed.options.reasoning,
    payload,
  })).digest("hex");
}

function compactionInputRevision(parsed: CodexParsedRequest): unknown[] {
  const body = parsed._rawBody;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("ChatGPT web compaction requires the complete native Codex request body");
  }
  const input = (body as { input?: unknown }).input;
  if (!Array.isArray(input)) {
    throw new Error("ChatGPT web compaction requires the complete native Codex input history");
  }
  return input;
}

export function chatGptTurnExecutionKey(parsed: CodexParsedRequest): string {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.turnId) throw new Error("ChatGPT web requires native Codex turn_id metadata for browser-session replay");
  return executionKey(parsed, {
    threadId: identity.threadId,
    turnId: identity.turnId,
    purpose: parsed._compactionRequest ? "compaction" : "response",
    revision: parsed._compactionRequest
      ? compactionInputRevision(parsed)
      : extractChatGptTurnUserRevision(parsed),
  });
}

/**
 * Identify one exact Native Responses relay round.
 *
 * The ordinary ChatGPT turn key intentionally stays stable while Codex executes
 * MCP-brokered tools inside one browser response. Native Responses is different:
 * each function_call_output is a new model request and must start a new browser
 * reasoning round, while an HTTP/SSE retry of that same request must replay the
 * existing round. The complete native JSON value is the lossless boundary between
 * those two cases. Object member order is canonicalized because JSON objects are
 * unordered; array order and every value remain identity-bearing.
 */
export function chatGptNativeRelayExecutionKey(parsed: CodexParsedRequest): string {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.turnId) throw new Error("ChatGPT web requires native Codex turn_id metadata for browser-session replay");
  const body = parsed._rawBody;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("ChatGPT native Responses relay requires the complete native Codex request body");
  }
  return executionKey(parsed, {
    threadId: identity.threadId,
    turnId: identity.turnId,
    purpose: "native-response-round",
    request: body,
  });
}

/** Locate the browser response that a native mid-turn compaction replaces. */
export function chatGptCompactionSourceExecutionKey(parsed: CodexParsedRequest): string {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.turnId) throw new Error("ChatGPT web requires native Codex turn_id metadata for browser-session replay");
  const source = extractChatGptCompactionSourceRevision(parsed);
  return executionKey(parsed, {
    threadId: identity.threadId,
    turnId: source.turnId ?? identity.turnId,
    purpose: "response",
    revision: source.content,
  });
}

export class ChatGptTurnSession {
  readonly createdAt = Date.now();
  private lastTouchedAt = this.createdAt;
  readonly browserOutcome: Promise<ChatGptBrowserOutcome>;
  private readonly outstandingById = new Map<string, BrokerToolRequest>();
  private readonly deliveredResultIds = new Set<string>();
  private outstandingReasoning: string[] = [];
  private finalReasoning: string[] = [];
  private outstandingPrelude: AdapterEvent[] = [];
  private finalPrelude: AdapterEvent[] = [];
  private settledBrowserOutcome?: ChatGptBrowserOutcome;
  private tail: Promise<void> = Promise.resolve();

  constructor(readonly runtime: ChatGptTurnRuntime) {
    this.browserOutcome = runtime.browser
      .then(answer => ({ type: "final", answer }) as ChatGptBrowserOutcome)
      .catch(error => ({ type: "error", error: error instanceof Error ? error : new Error(String(error)) }) as ChatGptBrowserOutcome)
      .then(outcome => {
      this.settledBrowserOutcome = outcome;
      return outcome;
    });
  }

  runExclusive<T>(task: () => Promise<T>): Promise<T> {
    this.touch();
    const run = this.tail.then(task);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  touch(): void {
    this.lastTouchedAt = Date.now();
  }

  lastUsedAt(): number {
    return this.lastTouchedAt;
  }

  outstanding(): BrokerToolRequest[] {
    return [...this.outstandingById.values()];
  }

  settledOutcome(): ChatGptBrowserOutcome | undefined {
    return this.settledBrowserOutcome;
  }

  isActive(): boolean {
    return this.settledBrowserOutcome === undefined;
  }

  setOutstanding(requests: BrokerToolRequest[], reasoning: string[] = [], prelude: AdapterEvent[] = []): void {
    if (this.outstandingById.size > 0) throw new Error("cannot emit a new ChatGPT tool batch while the previous batch is unresolved");
    for (const request of requests) {
      if (this.deliveredResultIds.has(request.callId) || this.outstandingById.has(request.callId)) {
        throw new Error(`duplicate ChatGPT bridge tool call id: ${request.callId}`);
      }
      this.outstandingById.set(request.callId, request);
    }
    this.outstandingReasoning = [...reasoning];
    this.outstandingPrelude = [...prelude];
  }

  hasOutstanding(callId: string): boolean {
    return this.outstandingById.has(callId);
  }

  markResultDelivered(callId: string): void {
    if (!this.outstandingById.delete(callId)) throw new Error(`ChatGPT bridge tool result does not match an outstanding call: ${callId}`);
    this.deliveredResultIds.add(callId);
    if (this.outstandingById.size === 0) {
      this.outstandingReasoning = [];
      this.outstandingPrelude = [];
    }
  }

  reasoningForOutstandingReplay(): string[] {
    return [...this.outstandingReasoning];
  }

  eventsForOutstandingReplay(): AdapterEvent[] {
    return [...this.outstandingPrelude];
  }

  setFinalReasoning(reasoning: string[]): void {
    this.finalReasoning = [...reasoning];
  }

  reasoningForFinalReplay(): string[] {
    return [...this.finalReasoning];
  }

  setFinalEvents(events: AdapterEvent[]): void {
    this.finalPrelude = [...events];
  }

  eventsForFinalReplay(): AdapterEvent[] {
    return [...this.finalPrelude];
  }

  cancel(): void {
    this.runtime.cancel();
  }
}

export class ChatGptTurnSessions {
  private readonly entries = new Map<string, ChatGptTurnSession>();
  private readonly retirements = new Map<string, Promise<void>>();

  constructor(
    private readonly ttlMs = 30 * 60_000,
    private readonly maxEntries = 256,
  ) {}

  getOrCreate(key: string, start: () => ChatGptTurnRuntime): ChatGptTurnSession {
    this.prune();
    const existing = this.entries.get(key);
    if (existing) {
      existing.touch();
      return existing;
    }
    const active = [...this.entries.values()].filter(session => session.isActive()).length;
    if (active >= MAX_CHATGPT_BROWSER_TABS) {
      throw new Error(
        `ChatGPT Web supports at most ${MAX_CHATGPT_BROWSER_TABS} simultaneous browser turns; close or finish a browser tab before starting another`,
      );
    }
    if (this.entries.size >= this.maxEntries) throw new Error(`ChatGPT web session registry is full (${this.maxEntries} entries)`);
    const session = new ChatGptTurnSession(start());
    this.entries.set(key, session);
    return session;
  }

  async waitForRetirement(key: string): Promise<void> {
    await this.retirements.get(key);
  }

  async retireAndWait(key: string): Promise<boolean> {
    const pending = this.retirements.get(key);
    if (pending) {
      await pending;
      return true;
    }
    const session = this.entries.get(key);
    if (!session) return false;

    this.entries.delete(key);
    session.cancel();
    const retirement = session.browserOutcome.then(() => undefined);
    this.retirements.set(key, retirement);
    try {
      await retirement;
    } finally {
      if (this.retirements.get(key) === retirement) this.retirements.delete(key);
    }
    return true;
  }

  retire(key: string, session: ChatGptTurnSession): boolean {
    if (this.entries.get(key) !== session) return false;
    session.cancel();
    this.entries.delete(key);
    return true;
  }

  clear(): number {
    const cancelled = this.entries.size;
    for (const session of this.entries.values()) session.cancel();
    this.entries.clear();
    return cancelled;
  }

  activeCount(): number {
    this.prune();
    let active = 0;
    for (const session of this.entries.values()) if (session.isActive()) active += 1;
    return active;
  }

  private prune(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [key, session] of this.entries) {
      if (session.isActive() || session.lastUsedAt() >= cutoff) continue;
      session.cancel();
      this.entries.delete(key);
    }
  }
}

export const chatGptTurnSessions = new ChatGptTurnSessions();

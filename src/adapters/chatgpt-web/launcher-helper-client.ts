import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { notifyLauncherTurn, readLauncherBrowserHostDescriptor } from "../../launcher-browser-host";
import { ChatGptWebAdapterError } from "./adapter-error";
import type { CompiledChatGptWebPrompt } from "./prompt";
import type { BrowserTurn, ResolvedBrowserConfig } from "./browser-worker";
import type { BrowserProgressSnapshot, BrowserTurnStateTransition } from "./stall-supervisor";

interface PendingTurn {
  turn: BrowserTurn;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  abortListener?: () => void;
  sent?: boolean;
  terminalMessage?: HelperMessage;
}

type HelperMessage =
  | { type: "ready" }
  | { type: "event"; id: string; event: "heartbeat" | "reasoning" | "commentary" | "text" | "state" | "progress" | "supervisor"; text?: string; continuation?: boolean; state?: "SUBMITTED" | "GENERATING"; snapshot?: BrowserProgressSnapshot; transition?: BrowserTurnStateTransition }
  | { type: "result"; id: string; text: string }
  | {
      type: "error";
      id: string;
      name?: string;
      message: string;
      status?: number;
      errorType?: string;
      code?: string;
      retryable?: boolean;
      metadata?: Record<string, string | number | boolean | null | undefined>;
      responseText?: string;
    };

function parseHelperMessage(line: string): HelperMessage {
  const value = JSON.parse(line) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Launcher browser helper message is not an object");
  }
  const message = value as Record<string, unknown>;
  if (message.type === "ready") return { type: "ready" };
  if (typeof message.id !== "string" || !message.id) {
    throw new Error("Launcher browser helper message has no turn identity");
  }
  if (message.type === "event") {
    const event = message.event;
    const text = message.text;
    const continuation = message.continuation;
    const state = message.state;
    if (!["heartbeat", "reasoning", "commentary", "text", "state", "progress", "supervisor"].includes(String(event))) {
      throw new Error("Launcher browser helper emitted an unknown event");
    }
    if (text !== undefined && typeof text !== "string") {
      throw new Error("Launcher browser helper event text is invalid");
    }
    if (continuation !== undefined && typeof continuation !== "boolean") {
      throw new Error("Launcher browser helper continuation flag is invalid");
    }
    if (event === "state" && state !== "SUBMITTED" && state !== "GENERATING") {
      throw new Error("Launcher browser helper state event is invalid");
    }
    if (event !== "state" && state !== undefined) {
      throw new Error("Launcher browser helper non-state event carried state data");
    }
    if (event === "progress" && (!message.snapshot || typeof message.snapshot !== "object")) {
      throw new Error("Launcher browser helper progress event is invalid");
    }
    if (event === "supervisor" && (!message.transition || typeof message.transition !== "object")) {
      throw new Error("Launcher browser helper supervisor event is invalid");
    }
    return {
      type: "event",
      id: message.id,
      event: event as "heartbeat" | "reasoning" | "commentary" | "text" | "state" | "progress" | "supervisor",
      ...(text !== undefined ? { text: text as string } : {}),
      ...(continuation !== undefined ? { continuation: continuation as boolean } : {}),
      ...(state !== undefined ? { state: state as "SUBMITTED" | "GENERATING" } : {}),
      ...(message.snapshot !== undefined ? { snapshot: message.snapshot as BrowserProgressSnapshot } : {}),
      ...(message.transition !== undefined ? { transition: message.transition as BrowserTurnStateTransition } : {}),
    };
  }
  if (message.type === "result") {
    const text = message.text;
    if (typeof text !== "string") {
      throw new Error("Launcher browser helper result text is invalid");
    }
    return { type: "result", id: message.id, text };
  }
  if (message.type === "error") {
    const errorMessage = message.message;
    const errorName = message.name;
    const status = message.status;
    const errorType = message.errorType;
    const code = message.code;
    const retryable = message.retryable;
    const metadata = message.metadata;
    const responseText = message.responseText;
    const structured = status !== undefined
      || errorType !== undefined
      || code !== undefined
      || retryable !== undefined;
    if (typeof errorMessage !== "string"
      || (errorName !== undefined && typeof errorName !== "string")
      || (structured && (
        !Number.isInteger(status)
        || (status as number) < 400
        || (status as number) > 599
        || typeof errorType !== "string"
        || !errorType
        || typeof code !== "string"
        || !code
        || typeof retryable !== "boolean"
        || (metadata !== undefined && (!metadata || typeof metadata !== "object" || Array.isArray(metadata)))
      ))) {
      throw new Error("Launcher browser helper error payload is invalid");
    }
    const cleanupMetadata = metadata as Record<string, unknown> | undefined;
    if ((responseText !== undefined && (typeof responseText !== "string"
      || code !== "chatgpt_launcher_turn_end_unconfirmed"))
      || (code === "chatgpt_launcher_turn_end_unconfirmed" && (
        retryable !== false
        || cleanupMetadata?.cleanupConfirmed !== false
        || typeof cleanupMetadata?.responseRetained !== "boolean"
        || cleanupMetadata.responseRetained !== (typeof responseText === "string")
      ))) {
      throw new Error("Launcher browser helper retained response payload is invalid");
    }
    return {
      type: "error",
      id: message.id,
      message: errorMessage,
      ...(errorName !== undefined ? { name: errorName as string } : {}),
      ...(structured ? {
        status: status as number,
        errorType: errorType as string,
        code: code as string,
        retryable: retryable as boolean,
        ...(metadata !== undefined ? { metadata: metadata as Record<string, string | number | boolean | null | undefined> } : {}),
        ...(responseText !== undefined ? { responseText: responseText as string } : {}),
      } : {}),
    };
  }
  throw new Error("Launcher browser helper emitted an unknown message type");
}

export class LauncherBrowserHelperClient {
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private readyResolve?: () => void;
  private readyReject?: (error: Error) => void;
  private readonly pending = new Map<string, PendingTurn>();
  private admittedRuns = 0;
  private inputWriteFailure?: ChatGptWebAdapterError;
  private startupCleanupFailure?: ChatGptWebAdapterError;
  private processFailure?: ChatGptWebAdapterError & { cleanupError?: unknown };
  private closeState?: {
    child: ChildProcessWithoutNullStreams;
    promise: Promise<void>;
    status: "closing" | "closed" | "failed";
    failure?: ChatGptWebAdapterError;
    processError?: Error;
  };
  private closedTurnSettlement?: {
    child: ChildProcessWithoutNullStreams;
    promise: Promise<void>;
    failure?: ChatGptWebAdapterError;
  };

  constructor(private readonly config: ResolvedBrowserConfig) {}

  async run(turn: BrowserTurn): Promise<string> {
    this.assertClosedTurnsSettled();
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    // Reserve before the first await: preparation/startup is not yet in pending.
    this.admittedRuns++;
    try {
      const prepared = await turn.prepare();
      try {
        await this.ensureChild();
        this.assertClosedTurnsSettled();
        if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
        return await new Promise<string>((resolveResult, rejectResult) => {
          if (this.pending.has(turn.traceId)) {
            rejectResult(new Error(`Duplicate launcher browser turn: ${turn.traceId}`));
            return;
          }
          const pending: PendingTurn = { turn, resolve: resolveResult, reject: rejectResult };
          this.pending.set(turn.traceId, pending);
          if (turn.abortSignal) {
            const abortListener = () => {
              if (!pending.sent) {
                this.finishWithError(
                  turn.traceId,
                  new DOMException("ChatGPT web turn aborted", "AbortError"),
                );
                return;
              }
              void this.send({ type: "abort", id: turn.traceId }).catch(error => {
                this.failSentInput(
                  turn.traceId,
                  error instanceof Error ? error : new Error(String(error)),
                );
              });
            };
            pending.abortListener = abortListener;
            turn.abortSignal.addEventListener("abort", abortListener, { once: true });
            if (turn.abortSignal.aborted) {
              abortListener();
              return;
            }
          }
          // Setting this before the synchronous write call makes an abort either prevent dispatch or
          // queue an `abort` after the `run` frame; it can never overtake the run frame in the pipe.
          pending.sent = true;
          void this.send({
            type: "run",
            id: turn.traceId,
            config: {
              appName: this.config.appName,
              browserHostDescriptorPath: this.config.browserHostDescriptorPath!,
              ...(this.config.turnTimeoutMs !== undefined ? { turnTimeoutMs: this.config.turnTimeoutMs } : {}),
              autoApproveToolCalls: this.config.autoApproveToolCalls,
            },
            turn: {
              traceId: turn.traceId,
              modelId: turn.modelId,
              reasoning: turn.reasoning,
              capabilities: turn.capabilities,
              responseTextMode: turn.responseTextMode,
              forceTransportTier: turn.forceTransportTier,
              prepared: { text: prepared.text, images: prepared.images } satisfies CompiledChatGptWebPrompt,
            },
          }).catch(error => this.failSentInput(turn.traceId, error instanceof Error ? error : new Error(String(error))));
        });
      } finally {
        prepared.release();
      }
    } finally {
      this.admittedRuns--;
    }
  }

  async close(): Promise<void> {
    if (this.startupCleanupFailure) throw this.startupCleanupFailure;
    if (this.inputWriteFailure) throw this.inputWriteFailure;
    if (this.processFailure) throw this.processFailure;
    if (this.closeState) return this.closeState.promise;
    const settlement = this.closedTurnSettlement;
    if (settlement) {
      await settlement.promise;
      if (settlement.failure) throw settlement.failure;
      return;
    }
    if (this.admittedRuns > 0 || this.pending.size > 0) {
      // Closing is not a terminal response or permission to discard an in-flight request.
      // Keep the original pipe and handlers so its own terminal frame can still settle it.
      throw new ChatGptWebAdapterError("Launcher helper still has unsettled requests; close is not admitted", {
        status: 503,
        errorType: "server_error",
        code: "chatgpt_browser_helper_close_pending",
        retryable: false,
        metadata: {
          phase: "browser_admission", cleanupConfirmed: false,
          pendingTurns: this.pending.size, admittedRuns: this.admittedRuns,
        },
      });
    }
    const child = this.child;
    if (!child) return;
    const state: NonNullable<LauncherBrowserHelperClient["closeState"]> = {
      child, promise: Promise.resolve(), status: "closing",
    };
    // Publish before any await so every caller joins this original close attempt.
    this.closeState = state;
    state.promise = Promise.resolve().then(async () => {
      let shutdownFailed = false, shutdownError: unknown;
      let cleanupFailed = false, cleanupError: unknown;
      try { await this.sendTo(child, { type: "shutdown" }); }
      catch (error) { shutdownFailed = true; shutdownError = error; }
      // Preserve the existing cleanup attempt, without interpreting a write failure as success.
      try { await this.terminateChild(child, 2_000); }
      catch (error) { cleanupFailed = true; cleanupError = error; }
      if (shutdownFailed || cleanupFailed || state.processError) {
        const originalError = shutdownFailed ? shutdownError : state.processError ?? cleanupError;
        const failure = Object.assign(new ChatGptWebAdapterError(
          "Launcher helper close is unconfirmed; retain the original child and do not repeat cleanup",
          {
            status: 503,
            errorType: "server_error",
            code: "chatgpt_launcher_turn_end_unconfirmed",
            retryable: false,
            metadata: {
              phase: "helper_close", shutdownOutcome: shutdownFailed ? "UNKNOWN" : "WRITTEN",
              cleanupConfirmed: false, responseRetained: false,
            },
          },
        ), { originalError, shutdownError, cleanupError, processError: state.processError, child, cause: originalError });
        state.failure = failure;
        state.status = "failed";
        throw failure;
      }
      // The existing terminateChild success condition is unchanged here.
      if (this.child === child) {
        this.child = undefined;
        this.ready = undefined;
        this.readyResolve = undefined;
        this.readyReject = undefined;
      }
      state.status = "closed";
    });
    return state.promise;
  }

  private async ensureChild(): Promise<void> {
    this.assertClosedTurnsSettled();
    if (this.child
      && !this.child.killed
      && this.child.exitCode === null
      && this.child.signalCode === null
      && this.ready) {
      return this.ready;
    }
    if (this.child) {
      // Exit is not output completion: keep the original helper until its close event.
      throw new ChatGptWebAdapterError(
        "Launcher browser helper output is not closed; the original helper must not be replaced",
        {
          status: 503,
          errorType: "server_error",
          code: "chatgpt_browser_helper_close_pending",
          retryable: false,
          metadata: { phase: "browser_admission", cleanupConfirmed: false },
        },
      );
    }
    let descriptor: ReturnType<typeof readLauncherBrowserHostDescriptor>;
    try {
      descriptor = readLauncherBrowserHostDescriptor(this.config.browserHostDescriptorPath!);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/launcher browser host is unavailable|descriptor is missing/i.test(message)) {
        throw new ChatGptWebAdapterError(
          "Browser ChatGPT is not ready. Complete model-browser authentication before starting a task.",
          {
            status: 409,
            errorType: "invalid_request_error",
            code: "chatgpt_browser_not_ready",
            retryable: false,
            metadata: { phase: "browser_admission" },
          },
        );
      }
      throw error;
    }
    const child = spawn(descriptor.helper.executable, [descriptor.helper.script], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        CODEX_CHATGPT_WEB_BROWSER_HELPER_PROCESS: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.ready = new Promise<void>((resolveReady, rejectReady) => {
      this.readyResolve = resolveReady;
      this.readyReject = rejectReady;
    });
    const output = createInterface({ input: child.stdout });
    output.on("line", line => this.handleLine(child, line));
    const errors = createInterface({ input: child.stderr });
    errors.on("line", line => console.info(`[chatgpt-web-helper] ${line}`));
    const failChild = (error: Error) => {
      if (!this.handleExit(child, error)) return;
      if (Number.isInteger(child.pid) && child.exitCode === null && child.signalCode === null) {
        void this.terminateChild(child, 0).catch(cleanupError => {
          if (this.processFailure) this.processFailure.cleanupError = cleanupError;
        });
      }
    };
    child.once("error", failChild);
    child.stdin.once("error", error => {
      const sent = [...this.pending.entries()].find(([, pending]) => pending.sent);
      if (this.child === child && sent) {
        this.failSentInput(sent[0], error);
        return;
      }
      failChild(new Error(`Launcher browser helper input failed: ${error.message}`, { cause: error }));
    });
    child.once("close", (code, signal) => this.handleClosed(child, new Error(
      `Launcher browser helper closed ${signal ? `from signal ${signal}` : `with status ${code ?? 1}`}`,
    )));
    const timer = setTimeout(() => {
      if (this.child === child) this.readyReject?.(new Error("Launcher browser helper did not become ready"));
    }, 15_000);
    try {
      await this.ready;
    } catch (error) {
      // The first process/protocol failure owns cleanup; never dispatch it twice.
      if (this.processFailure) throw this.processFailure;
      try {
        await this.terminateChild(child, 500);
      } catch (cleanupError) {
        // Preserve both original failures and the child; a failed cleanup is not
        // permission for the parent Worker to release its run or start a replacement.
        this.startupCleanupFailure ??= Object.assign(new ChatGptWebAdapterError(
          "Launcher helper startup cleanup is unconfirmed; retain the original attempt",
          {
            status: 503,
            errorType: "server_error",
            code: "chatgpt_launcher_turn_end_unconfirmed",
            retryable: false,
            metadata: {
              phase: "helper_startup", dispatchOutcome: "NOT_SENT",
              cleanupConfirmed: false, responseRetained: false,
            },
          },
        ), { originalError: error, cleanupError, child, cause: error });
        throw this.startupCleanupFailure;
      }
      if (this.child === child) {
        this.child = undefined;
        this.ready = undefined;
        this.readyResolve = undefined;
        this.readyReject = undefined;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private handleLine(child: ChildProcessWithoutNullStreams, line: string): void {
    if (this.startupCleanupFailure) return;
    if (this.child !== child || this.closedTurnSettlement?.child === child) return;
    let message: HelperMessage;
    try { message = parseHelperMessage(line); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!this.handleExit(child, new Error(
        `Launcher browser helper emitted invalid protocol data: ${detail}`, { cause: error },
      ))) return;
      void this.terminateChild(child, 0).catch(cleanupError => {
        if (this.processFailure) this.processFailure.cleanupError = cleanupError;
      });
      return;
    }
    if (message.type === "ready") {
      this.readyResolve?.();
      this.readyResolve = undefined;
      this.readyReject = undefined;
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (this.inputWriteFailure || this.processFailure) {
      // A valid late terminal frame is evidence, not permission to clear an UNKNOWN request.
      if (message.type === "result" || message.type === "error") pending.terminalMessage ??= message;
      return;
    }
    if (message.type === "event") {
      if (message.event === "heartbeat") pending.turn.onHeartbeat?.();
      else if (message.event === "progress" && message.snapshot) pending.turn.onProgress?.(message.snapshot);
      else if (message.event === "supervisor" && message.transition) pending.turn.onSupervisorTransition?.(message.transition);
      else if (message.event === "state" && message.state) pending.turn.onStateChange?.(message.state);
      else if (message.event === "reasoning" && message.text) {
        pending.turn.onReasoningSummary?.(message.text, message.continuation === true);
      }
      else if (message.event === "commentary" && message.text) pending.turn.onCommentary?.(message.text, message.continuation === true);
      else if (message.event === "text" && message.text) pending.turn.onTextDelta(message.text);
      return;
    }
    if (message.type === "result") {
      this.finish(message.id);
      pending.resolve(message.text);
    } else if (message.type === "error") {
      const error = message.status !== undefined
        ? new ChatGptWebAdapterError(message.message, {
          status: message.status,
          errorType: message.errorType!,
          code: message.code!,
          retryable: message.retryable!,
          ...(message.metadata !== undefined ? { metadata: message.metadata } : {}),
          ...(message.responseText !== undefined ? { responseText: message.responseText } : {}),
        })
        : message.name === "AbortError"
          ? new DOMException(message.message, "AbortError")
          : new Error(message.message);
      this.finish(message.id);
      pending.reject(error);
    }
  }

  private finish(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.abortListener && pending.turn.abortSignal) {
      pending.turn.abortSignal.removeEventListener("abort", pending.abortListener);
    }
    this.pending.delete(id);
  }

  private failSentInput(id: string, originalError: Error): void {
    if (this.closedTurnSettlement || this.inputWriteFailure || this.processFailure) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    if (!pending.sent) {
      this.finishWithError(id, originalError);
      return;
    }
    const failure = Object.assign(new ChatGptWebAdapterError(
      "Launcher helper input delivery is unknown; retain the original request and do not replay it",
      {
        status: 503,
        errorType: "server_error",
        code: "chatgpt_launcher_turn_end_unconfirmed",
        retryable: false,
        metadata: { phase: "helper_input", dispatchOutcome: "UNKNOWN", cleanupConfirmed: false, responseRetained: false },
      },
    ), { originalError, child: this.child, pendingTurns: this.pending, cause: originalError });
    this.inputWriteFailure = failure;
    for (const retained of this.pending.values()) {
      if (retained.abortListener && retained.turn.abortSignal) {
        retained.turn.abortSignal.removeEventListener("abort", retained.abortListener);
      }
      retained.reject(failure);
    }
  }

  private finishWithError(id: string, error: Error): void {
    // A late write/abort failure must not erase the closed helper's end-notification handoff.
    if (this.closedTurnSettlement || this.inputWriteFailure || this.processFailure) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.finish(id);
    pending.reject(error);
  }

  private assertClosedTurnsSettled(): void {
    if (this.startupCleanupFailure) throw this.startupCleanupFailure;
    if (this.inputWriteFailure) throw this.inputWriteFailure;
    if (this.processFailure) throw this.processFailure;
    if (this.closeState) {
      if (this.closeState.failure) throw this.closeState.failure;
      throw new ChatGptWebAdapterError(`Launcher helper is ${this.closeState.status}; no new requests are admitted`, {
        status: 503,
        errorType: "server_error",
        code: "chatgpt_browser_helper_close_pending",
        retryable: false,
        metadata: { phase: "browser_admission", cleanupConfirmed: false },
      });
    }
    const settlement = this.closedTurnSettlement;
    if (!settlement) return;
    if (settlement.failure) throw settlement.failure;
    throw new ChatGptWebAdapterError("Launcher browser helper end notification is still pending", {
      status: 503,
      errorType: "server_error",
      code: "chatgpt_browser_helper_close_pending",
      retryable: false,
      metadata: { phase: "browser_admission", cleanupConfirmed: false },
    });
  }

  private handleClosed(child: ChildProcessWithoutNullStreams, originalError: Error): void {
    // The admitted idle close owns this child; late close cannot erase its failure.
    if (this.closeState?.child === child) return;
    if (this.startupCleanupFailure || this.inputWriteFailure || this.processFailure) return;
    if (this.child !== child || this.closedTurnSettlement) return;
    this.readyReject?.(originalError);
    this.readyReject = undefined;
    this.readyResolve = undefined;
    this.ready = undefined;
    const entries = [...this.pending.entries()];
    for (const [, pending] of entries) {
      if (pending.abortListener && pending.turn.abortSignal) {
        pending.turn.abortSignal.removeEventListener("abort", pending.abortListener);
      }
    }
    const settlement: NonNullable<LauncherBrowserHelperClient["closedTurnSettlement"]> = {
      child,
      promise: Promise.resolve(),
    };
    this.closedTurnSettlement = settlement;
    settlement.promise = Promise.resolve().then(async () => {
      await Promise.all(entries.map(async ([id, pending]) => {
        try {
          await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
            phase: "end",
            traceId: id,
            helperPid: child.pid!,
            status: "failed",
            message: "Launcher browser helper closed before completing the turn",
          });
        } catch (controlError) {
          const failure = Object.assign(new ChatGptWebAdapterError(
            "Launcher turn cleanup is unconfirmed after helper close; the original failure must not be replayed",
            {
              status: 503,
              errorType: "server_error",
              code: "chatgpt_launcher_turn_end_unconfirmed",
              retryable: false,
              metadata: { traceId: id, browserTurnId: id, terminalStatus: "failed",
                cleanupConfirmed: false, responseRetained: false },
            },
          ), { originalError, controlError, cause: originalError });
          settlement.failure ??= failure;
          // Keep the original pending record and child; failure is not cleanup confirmation.
          pending.reject(failure);
          return;
        }
        this.finish(id);
        pending.reject(originalError);
      }));
      if (!settlement.failure) {
        if (this.child === child) this.child = undefined;
        if (this.closedTurnSettlement === settlement) this.closedTurnSettlement = undefined;
      }
    });
  }

  private handleExit(child: ChildProcessWithoutNullStreams, originalError: Error): boolean {
    if (this.closeState?.child === child) {
      this.closeState.processError ??= originalError;
      return false; // The original close already owns cleanup; do not dispatch another.
    }
    if (this.startupCleanupFailure || this.inputWriteFailure || this.processFailure) return false;
    if (this.child !== child || this.closedTurnSettlement?.child === child) return false;
    // A process/protocol error is not a closed pipe or a confirmed launcher release.
    // Latch before rejecting waiters, retaining the original identity and late output.
    const failure = Object.assign(new ChatGptWebAdapterError(
      "Launcher helper failed with unconfirmed cleanup; retain the original attempt and do not replay it",
      {
        status: 503,
        errorType: "server_error",
        code: "chatgpt_launcher_turn_end_unconfirmed",
        retryable: false,
        metadata: {
          phase: "helper_process",
          dispatchOutcome: [...this.pending.values()].some(pending => pending.sent) ? "UNKNOWN" : "NOT_SENT",
          cleanupConfirmed: false, responseRetained: false,
        },
      },
    ), { originalError, child, pendingTurns: this.pending, cause: originalError });
    this.processFailure = failure;
    this.readyReject?.(failure);
    this.readyReject = undefined;
    this.readyResolve = undefined;
    for (const pending of this.pending.values()) {
      if (pending.abortListener && pending.turn.abortSignal) {
        pending.turn.abortSignal.removeEventListener("abort", pending.abortListener);
      }
      pending.reject(failure);
    }
    return true;
  }

  private async waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    return await new Promise<boolean>(resolveExit => {
      let settled = false;
      const finish = (exited: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        child.off("close", onExit);
        resolveExit(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      child.once("exit", onExit);
      child.once("close", onExit);
    });
  }

  private async terminateChild(child: ChildProcessWithoutNullStreams, gracefulTimeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    if (await this.waitForExit(child, gracefulTimeoutMs)) return;
    if (!child.kill("SIGTERM") && child.exitCode === null && child.signalCode === null) {
      throw new Error("Launcher browser helper refused termination");
    }
    if (await this.waitForExit(child, 2_000)) return;
    if (!child.kill("SIGKILL") && child.exitCode === null && child.signalCode === null) {
      throw new Error("Launcher browser helper refused forced termination");
    }
    if (!await this.waitForExit(child, 2_000)) {
      throw new Error("Launcher browser helper did not exit after forced termination");
    }
  }

  private send(message: unknown): Promise<void> {
    const child = this.child;
    if (!child
      || child.killed
      || child.exitCode !== null
      || child.signalCode !== null) {
      return Promise.reject(new Error("Launcher browser helper is not running"));
    }
    return this.sendTo(child, message);
  }

  private async sendTo(child: ChildProcessWithoutNullStreams, message: unknown): Promise<void> {
    const encoded = `${JSON.stringify(message)}\n`;
    if (child.stdin.destroyed || child.stdin.writableEnded) {
      throw new Error("Launcher browser helper input is closed");
    }
    await new Promise<void>((resolveWrite, rejectWrite) => {
      child.stdin.write(encoded, error => {
        if (error) rejectWrite(error);
        else resolveWrite();
      });
    });
  }
}

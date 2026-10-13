import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  logMalformedNativeRelayDiagnostic,
  logNativeResponsesDiagnostic,
  summarizeMalformedNativeRelay,
  summarizeNativeDecisionError,
  summarizeNativeResponsesRequest,
  summarizeNativeVisibleText,
} from "../../diagnostics/native-responses";
import { defaultBrokerEndpoint, expandUserPath, resolveBrokerEndpoint } from "../../config";
import { namespacedToolName, type AdapterEvent, type CodexContentPart, type CodexParsedRequest, type CodexProviderConfig, type CodexToolResultMessage, type CodexUsage } from "../../types";
import type { ProviderAdapter } from "../base";
import { parseDataUrl } from "../image";
import { ChatGptWebAdapterError, nativeToolPresentationDiagnostic, type NativeToolPresentationDiagnostic } from "./adapter-error";
import { ChatGptBrowserWorker } from "./browser-worker";
import {
  createNativeRelayNonce,
  NATIVE_RELAY_FRAME_VERSION,
  NativeToolRelayFrameError,
  parseNativeToolRelayFrame,
  parseNativeToolRelayFrameTolerant,
} from "./native-relay-frame";
import { countNativeToolOutputs, nativePatchFormatFailureCallIds, NativeRelayStateMachine,
  type NativeRelayStateEvent } from "./native-relay-state";
import {
  explicitRequiredMcpToolPreflight,
  nativeRelayFinalDeniesActiveToolCapability,
  NativeToolRelayDecisionError,
  type NativeToolDecision,
} from "./native-tool-decision";
import { extractChatGptTurnEnvironment, extractChatGptTurnIdentity } from "./environment";
import { resolveChatGptWebModelMode, type ChatGptWebCapabilities } from "./model";
import { chatGptReadOnlyContextWarning, compileChatGptWebPrompt,
  compileNativeRelayCapabilityCorrectionPrompt, compileNativeRelayRegenerationPrompt,
  compileNativeRelayFreeformInputCorrectionPrompt,
  compileNativeRelayPatchStrategyCorrectionPrompt, compileNativeRelayPowerShellSyntaxCorrectionPrompt,
  compilePostToolContinuationRecoveryPrompt, nativeRelayToolAvailabilityManifest } from "./prompt";
import { TurnBroker, type BrokerToolRequest, type BrokerToolResult } from "./turn-broker";
import { ChatGptBrowserProgressFeed, ChatGptNativeRelayRuns, ChatGptTextFeed, ChatGptTraceFeed, chatGptCompactionSourceExecutionKey, chatGptNativeRelayExecutionKey, chatGptTurnExecutionKey, chatGptTurnSessions, type ChatGptBrowserOutcome, type ChatGptTraceEvent, type ChatGptTurnRuntime, type ChatGptTurnSession } from "./turn-execution";
import { estimateChatGptWebUsage } from "./usage";
import { ChatGptThreadEnvironmentStore } from "./thread-environment";
import { classifyPostToolRecoveryError, isPreApprovalPatchValidationFailureOperation,
  postToolRecoveryCoordinator, type ContinuationRecoveryEnvelope,
  type PreparedBatch } from "../../workbench/mission/post-tool-recovery";
import { encodeCodexAgentLoopHandoff } from "../../workbench/mission/agent-loop-handoff";
import { takePhase3PostToolFault } from "./phase3-fault-injection";
import {
  NativeToolRelayPreDispatchError,
  PowerShellSyntaxValidatorUnavailableError,
  validatePowerShellToolSyntax,
  type PowerShellCorrectionDiagnostic,
  type PowerShellSyntaxValidationOptions,
} from "./powershell-syntax";
import { adaptWindowsNativeBaselineQueries } from "./windows-native-baseline";

function brokerSocketPath(provider: CodexProviderConfig): string {
  const configured = provider.chatgptWeb?.brokerSocketPath?.trim();
  return resolveBrokerEndpoint(configured || defaultBrokerEndpoint());
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<T>((resolveDeferred, rejectDeferred) => {
    resolvePromise = resolveDeferred;
    rejectPromise = rejectDeferred;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function abortError(): DOMException {
  return new DOMException("ChatGPT web turn aborted", "AbortError");
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolveWait, rejectWait) => {
    const onAbort = () => rejectWait(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolveWait(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        rejectWait(error);
      },
    );
  });
}

function structuredContent(text: string): unknown | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function brokerContent(content: string | CodexContentPart[]): unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map(part => {
    if (part.type === "text") return { type: "text", text: part.text };
    const parsed = parseDataUrl(part.imageUrl);
    if (parsed) return { type: "image", data: parsed.base64, mimeType: parsed.mediaType };
    return { type: "resource_link", uri: part.imageUrl, name: "Codex tool image", mimeType: "image/*" };
  });
}

function brokerResult(message: CodexToolResultMessage): BrokerToolResult {
  const content = brokerContent(message.content);
  const text = typeof message.content === "string"
    ? message.content
    : message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  const structured = structuredContent(text);
  return {
    content,
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    ...(message.isError ? { isError: true } : {}),
  };
}

function emitToolBatch(requests: BrokerToolRequest[], usage: CodexUsage, emit: (event: AdapterEvent) => void): void {
  for (const request of requests) {
    emit({ type: "tool_call_start", id: request.callId, name: request.wireName });
    emit({
      type: "tool_call_delta",
      arguments: request.freeform
        ? JSON.stringify({ input: request.input ?? "" })
        : JSON.stringify(request.arguments ?? {}),
    });
    emit({ type: "tool_call_end" });
  }
  emit({ type: "done", stopReason: "tool_use", endTurn: false, usage });
}

function emitBrowserCompletion(outcome: ChatGptBrowserOutcome, usage: CodexUsage, emit: (event: AdapterEvent) => void): void {
  if (outcome.type === "error") throw outcome.error;
  emit({ type: "done", stopReason: "stop", endTurn: true, usage });
}

function emitTraceEvents(trace: ChatGptTraceEvent[], emit: (event: AdapterEvent) => void): void {
  for (const event of trace) {
    if (!event.continuation) emit({ type: "assistant_boundary" });
    if (event.kind === "commentary") {
      emit({ type: "text_delta", text: event.text, phase: "commentary" });
    } else {
      emit({ type: "thinking_delta", thinking: event.text });
    }
  }
}

function emitTextDeltas(deltas: string[], emit: (event: AdapterEvent) => void): void {
  for (const text of deltas) emit({ type: "text_delta", text, phase: "final_answer" });
}

function emitProContextWarning(
  parsed: CodexParsedRequest,
  capabilities: ChatGptWebCapabilities,
  emit: (event: AdapterEvent) => void,
): void {
  const warning = chatGptReadOnlyContextWarning(parsed, capabilities);
  if (!warning) return;
  emit({ type: "assistant_boundary" });
  emit({ type: "text_delta", text: warning, phase: "commentary" });
  emit({ type: "assistant_boundary" });
}

function replayEvents(events: AdapterEvent[], emit: (event: AdapterEvent) => void): void {
  for (const event of events) emit(event);
}

function currentToolResults(parsed: CodexParsedRequest, session: ChatGptTurnSession): CodexToolResultMessage[] {
  const byId = new Map<string, CodexToolResultMessage>();
  for (const message of parsed.context.messages) {
    if (message.role !== "toolResult" || !session.hasOutstanding(message.toolCallId)) continue;
    if (byId.has(message.toolCallId)) throw new Error(`Codex returned duplicate results for tool call ${message.toolCallId}`);
    byId.set(message.toolCallId, message);
  }
  return [...byId.values()];
}

function validateBatchTools(parsed: CodexParsedRequest, requests: BrokerToolRequest[]): void {
  const available = new Set((parsed.context.tools ?? []).map(tool => namespacedToolName(tool.namespace, tool.name)));
  for (const request of requests) {
    if (!available.has(request.wireName)) {
      throw new Error(`ChatGPT requested a tool that the active Codex round did not advertise: ${request.wireName}`);
    }
  }
}

interface NativeRelayRunResult {
  decision: NativeToolDecision;
  state: NativeRelayStateMachine;
  durableBatch?: PreparedBatch;
}

export const chatGptNativeRelayRuns = new ChatGptNativeRelayRuns<NativeRelayRunResult>();
export const NATIVE_TOOL_RELAY_MAX_REGENERATIONS = 2;
export const NATIVE_RELAY_TRANSIENT_MAX_RECOVERIES = 2;

export interface ChatGptWebAdapterOptions {
  validatePowerShellSyntax?: (
    parsed: CodexParsedRequest,
    requests: readonly BrokerToolRequest[],
    options?: PowerShellSyntaxValidationOptions,
  ) => void | Promise<void>;
}

export function isChatGptTransientGenerationError(error: unknown): error is ChatGptWebAdapterError {
  return error instanceof ChatGptWebAdapterError
    && error.status === 502
    && error.errorType === "server_error"
    && error.code === "chatgpt_transient_generation_error"
    && error.retryable;
}

export function isPreToolBrowserStall(error: unknown): error is ChatGptWebAdapterError {
  return error instanceof ChatGptWebAdapterError
    && error.status === 504
    && error.code === "chatgpt_browser_idle_timeout"
    && error.retryable;
}

function logNativeRelayState(event: NativeRelayStateEvent): void {
  console.info(`[chatgpt-web] native relay state ${JSON.stringify(event)}`);
  logNativeResponsesDiagnostic("state", { ...event } as Record<string, unknown>);
}

export function createChatGptWebAdapter(
  provider: CodexProviderConfig,
  options: ChatGptWebAdapterOptions = {},
): ProviderAdapter {
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const broker = TurnBroker.forSocket(brokerSocketPath(provider));
  const timeoutMs = provider.chatgptWeb?.turnTimeoutMs;
  const configuredCapabilities: ChatGptWebCapabilities = {
    localToolsEnabled: provider.chatgptWeb?.localToolsEnabled === true,
    proAvailable: provider.chatgptWeb?.proAvailable === true,
  };
  const executionNamespace = createHash("sha256").update(JSON.stringify({
    baseUrl: provider.baseUrl,
    chatgptWeb: provider.chatgptWeb ?? {},
  })).digest("hex");
  const environmentStore = new ChatGptThreadEnvironmentStore(
    provider.chatgptWeb?.threadEnvironmentStatePath
      ? resolve(expandUserPath(provider.chatgptWeb.threadEnvironmentStatePath))
      : undefined,
  );

  const startRuntime = (
    parsed: CodexParsedRequest,
    environment: ReturnType<typeof extractChatGptTurnEnvironment> | undefined,
    traceId: string,
    turnCapabilities: ChatGptWebCapabilities,
  ): ChatGptTurnRuntime => {
    const mode = resolveChatGptWebModelMode(parsed.modelId, parsed.options.reasoning, turnCapabilities);
    const browserAbort = new AbortController();
    const trace = new ChatGptTraceFeed();
    const text = new ChatGptTextFeed();
    if (!mode.localTools) {
      const progress = new ChatGptBrowserProgressFeed();
      const browser = worker.run({
        traceId,
        modelId: parsed.modelId,
        reasoning: parsed.options.reasoning,
        capabilities: turnCapabilities,
        prepare: async () => ({ ...compileChatGptWebPrompt(parsed, turnCapabilities), release: () => {} }),
        abortSignal: browserAbort.signal,
        onProgress: snapshot => progress.push(snapshot),
        onReasoningSummary: (text, continuation) => trace.push({ kind: "reasoning", text, ...(continuation ? { continuation: true } : {}) }),
        onCommentary: (text, continuation) => trace.push({ kind: "commentary", text, ...(continuation ? { continuation: true } : {}) }),
        onTextDelta: delta => text.push(delta),
      });
      return {
        mode: "read-only",
        browser,
        trace,
        text,
        progress,
        cancel: () => browserAbort.abort(),
      };
    }
    if (!environment) throw new Error("Tool-capable ChatGPT web mode requires a trusted Codex environment");
    const token = deferred<string>();
    const progress = new ChatGptBrowserProgressFeed();
    let tokenSettled = false;
    let activeToken: string | undefined;
    const browser = worker.run({
      traceId,
      modelId: parsed.modelId,
      reasoning: parsed.options.reasoning,
      capabilities: turnCapabilities,
      prepare: async () => {
        const turnToken = await broker.register(
          environment,
          timeoutMs === undefined ? undefined : timeoutMs + 60_000,
          traceId,
        );
        activeToken = turnToken;
        tokenSettled = true;
        token.resolve(turnToken);
        try {
          const compiled = compileChatGptWebPrompt(parsed, turnCapabilities, turnToken);
          return { ...compiled, release: () => {} };
        } catch (error) {
          broker.revoke(turnToken);
          throw error;
        }
      },
      abortSignal: browserAbort.signal,
      onProgress: snapshot => progress.push(snapshot),
      onReasoningSummary: (text, continuation) => trace.push({ kind: "reasoning", text, ...(continuation ? { continuation: true } : {}) }),
      onCommentary: (text, continuation) => trace.push({ kind: "commentary", text, ...(continuation ? { continuation: true } : {}) }),
      onTextDelta: delta => text.push(delta),
    });
    void browser.catch(error => {
      if (!tokenSettled) {
        tokenSettled = true;
        token.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    return {
      mode: "tools",
      token: token.promise,
      browser,
      trace,
      text,
      progress,
      cancel: () => {
        browserAbort.abort();
        if (activeToken) broker.revoke(activeToken);
      },
    };
  };

  return {
    name: "chatgpt-web",
    async runTurn(parsed, incoming, emit) {
      if (parsed._opaqueMultiAgentV2Payload) {
        throw new Error(
          "ChatGPT Web subagents currently require a V1-rooted task. "
          + "Start a new task with a ChatGPT Web model before spawning ChatGPT Web Pro. "
          + "Codex MultiAgent V2 currently encrypts cross-backend task payloads.",
        );
      }
      const turnCapabilities = parsed._compactionRequest
        ? { ...configuredCapabilities, localToolsEnabled: false }
        : configuredCapabilities;
      const mode = resolveChatGptWebModelMode(parsed.modelId, parsed.options.reasoning, turnCapabilities);
      const nativeToolRelay = !parsed._compactionRequest
        && !mode.localTools
        && (parsed.context.tools?.length ?? 0) > 0;
      if (nativeToolRelay) {
        /*
         * Native Responses retries must be idempotent.
         *
         * A Codex/SSE reconnect is a retry of the SAME logical Responses
         * request, not permission to submit the prompt to ChatGPT again.
         *
         * Native tool output starts a new Responses model round inside the
         * same Codex turn. Its exact native request body distinguishes that
         * continuation from a transport retry of the preceding round.
         */
        const executionKey =
          `${executionNamespace}:native:${chatGptNativeRelayExecutionKey(parsed)}`;

        const executionDigest =
          createHash("sha256")
            .update(executionKey)
            .digest("hex")
            .slice(0, 12);

        const traceId =
          `nr-${executionDigest}`;

        const requiredMcpPreflight = explicitRequiredMcpToolPreflight(parsed);
        if (requiredMcpPreflight.status !== "not_required"
          && requiredMcpPreflight.status !== "ready_direct"
          && requiredMcpPreflight.status !== "ready_deferred") {
          const code = requiredMcpPreflight.status === "wire_name_too_long"
            ? "required_mcp_tool_name_unsupported"
            : "required_mcp_tool_source_unavailable";
          const diagnostic = {
            traceId,
            code,
            status: requiredMcpPreflight.status,
            toolName: requiredMcpPreflight.wireName,
            namespace: requiredMcpPreflight.namespace,
            toolDispatched: false,
          };
          logNativeResponsesDiagnostic("required_mcp_tool_preflight_rejection", diagnostic);
          throw new ChatGptWebAdapterError(
            `[${code}] The explicitly required MCP tool is not safely discoverable in this Codex turn; no Browser request was sent`,
            {
              status: 409,
              errorType: "invalid_request_error",
              code,
              retryable: false,
              metadata: diagnostic,
            },
          );
        }

        if (requiredMcpPreflight.status === "ready_direct"
          || requiredMcpPreflight.status === "ready_deferred") {
          logNativeResponsesDiagnostic("required_mcp_tool_preflight_pass", {
            traceId,
            status: requiredMcpPreflight.status,
            toolName: requiredMcpPreflight.wireName,
            namespace: requiredMcpPreflight.namespace,
            toolDispatched: false,
          });
        }

        logNativeResponsesDiagnostic(
          "request",
          {
            traceId,
            request: summarizeNativeResponsesRequest(parsed._rawBody),
          },
        );

        /*
         * The registry owns the browser lifetime. The incoming HTTP abort is
         * applied only by withAbort below, so reconnecting Codex clients can
         * attach to this same Promise without opening another Temporary Chat.
         */
        const relayIdentity = extractChatGptTurnIdentity(parsed);
        const run = chatGptNativeRelayRuns.getOrCreate(
          executionKey,
          browserAbortSignal => (async () => {
            const identity = extractChatGptTurnIdentity(parsed);
            const completedToolOutputs = countNativeToolOutputs(parsed._rawBody, identity.turnId);
            const missionRecovery = postToolRecoveryCoordinator();
            const persistedToolOutputs = completedToolOutputs > 0 ? missionRecovery?.persistToolOutputs(parsed) : null;
            const missionContext = persistedToolOutputs?.context ?? null;
            if (persistedToolOutputs?.pausedAtSafeCheckpoint) {
              throw new ChatGptWebAdapterError("Mission paused at the completed-tool safe checkpoint", {
                status: 409, errorType: "invalid_request_error", code: "mission_paused", retryable: false,
                metadata: { traceId, missionId: missionContext?.mission.id ?? null, completedToolOutputs },
              });
            }
            const relayState = new NativeRelayStateMachine({
              traceId,
              ...(incoming.requestId ? { requestId: incoming.requestId } : {}),
              ...(incoming.responseId ? { responseId: incoming.responseId } : {}),
              ...(identity.threadId ? { threadId: identity.threadId } : {}),
              ...(identity.turnId ? { turnId: identity.turnId } : {}),
              continuation: completedToolOutputs > 0,
              completedToolOutputs,
            }, logNativeRelayState);
            if (missionContext && persistedToolOutputs?.newlyCompletedOperationIds.length
              && missionRecovery?.requiresCodexResumeAfterToolOutput(missionContext)) {
              const operationIds = persistedToolOutputs.newlyCompletedOperationIds;
              const handoff = encodeCodexAgentLoopHandoff({
                schemaVersion: 1,
                kind: "COMPLETED_OPERATION_RECONCILIATION",
                missionId: missionContext.mission.id,
                operationIds,
                traceId,
              });
              logNativeResponsesDiagnostic("codex_resume_work_turn_boundary", {
                traceId,
                missionId: missionContext.mission.id,
                completedToolOutputs,
                operationIds: operationIds.join(","),
                browserTurnCreated: false,
                physicalRedispatch: false,
              });
              console.info(`[chatgpt-web] codex resume WORK Turn boundary ${JSON.stringify({
                traceId,
                missionId: missionContext.mission.id,
                completedToolOutputs,
                operationIds,
                browserTurnCreated: false,
                physicalRedispatch: false,
              })}`);
              relayState.decision("final");
              return { decision: { type: "final", content: handoff }, state: relayState };
            }
            if (missionContext && persistedToolOutputs?.operationBudget.shouldYield) {
              const operationIds = persistedToolOutputs.operationBudget.completedOperationIds;
              const handoff = encodeCodexAgentLoopHandoff({
                schemaVersion: 1,
                kind: "STRUCTURAL_LIVENESS_YIELD",
                missionId: missionContext.mission.id,
                operationIds,
                traceId,
              });
              logNativeResponsesDiagnostic("codex_agent_loop_operation_budget_yield", {
                traceId,
                missionId: missionContext.mission.id,
                completedOperationCount: persistedToolOutputs.operationBudget.completedOperationCount,
                operationIds: operationIds.join(","),
                lastHandoffSequence: persistedToolOutputs.operationBudget.lastHandoffSequence,
                browserTurnCreated: false,
                physicalRedispatch: false,
              });
              console.warn(`[chatgpt-web] native relay operation budget yield ${JSON.stringify({
                traceId,
                missionId: missionContext.mission.id,
                completedOperationCount: persistedToolOutputs.operationBudget.completedOperationCount,
                operationIds,
                browserTurnCreated: false,
                physicalRedispatch: false,
              })}`);
              relayState.decision("final");
              return { decision: { type: "final", content: handoff }, state: relayState };
            }
            let maxAttempts = NATIVE_TOOL_RELAY_MAX_REGENERATIONS + 1;
            let syntaxStrategyOpportunityUsed = false;
            let syntaxDiagnostic: PowerShellCorrectionDiagnostic | undefined;
            let frameDiagnostic: NativeToolRelayFrameError | undefined;
            let presentationDiagnostic: NativeToolPresentationDiagnostic | undefined;
            let correctionReason: "active_tool_capability_denied" | "patch_format_retry_exhausted"
              | "powershell_syntax_invalid" | "powershell_syntax_validator_timeout"
              | "freeform_input_contract_invalid" | "invalid_json_presentation" | "unprotected_tool_presentation" | undefined;
            frameAttempts: for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
              browserAbortSignal.throwIfAborted();
              const retryAttempt = attempt - 1;
              const baseBrowserTurnId = retryAttempt === 0
                ? traceId
                : `${traceId}-frame-r${retryAttempt}`;
              const relayNonce = createNativeRelayNonce();
              const compiledPrompt = retryAttempt === 0
                ? compileChatGptWebPrompt(parsed, turnCapabilities, undefined, true, relayNonce)
                : correctionReason === "active_tool_capability_denied"
                  ? compileNativeRelayCapabilityCorrectionPrompt(
                    parsed, turnCapabilities, relayNonce, retryAttempt,
                  )
                : correctionReason === "patch_format_retry_exhausted"
                  ? compileNativeRelayPatchStrategyCorrectionPrompt(
                    parsed, turnCapabilities, relayNonce, retryAttempt,
                  )
                : correctionReason === "powershell_syntax_invalid"
                  ? compileNativeRelayPowerShellSyntaxCorrectionPrompt(
                    parsed, turnCapabilities, relayNonce, retryAttempt, "invalid_syntax",
                    syntaxDiagnostic, syntaxStrategyOpportunityUsed,
                  )
                : correctionReason === "powershell_syntax_validator_timeout"
                  ? compileNativeRelayPowerShellSyntaxCorrectionPrompt(
                    parsed, turnCapabilities, relayNonce, retryAttempt, "validator_timeout",
                  )
                : correctionReason === "freeform_input_contract_invalid"
                  ? compileNativeRelayFreeformInputCorrectionPrompt(
                    parsed, turnCapabilities, relayNonce, retryAttempt,
                  )
                : compileNativeRelayRegenerationPrompt(parsed, turnCapabilities, relayNonce, retryAttempt,
                  correctionReason === "invalid_json_presentation" || correctionReason === "unprotected_tool_presentation"
                    ? correctionReason : undefined, frameDiagnostic, presentationDiagnostic);
              // A correction describes only the immediately preceding completed
              // candidate; a later, different rejection must not inherit it.
              correctionReason = undefined;
              syntaxDiagnostic = undefined;
              frameDiagnostic = undefined;
              presentationDiagnostic = undefined;
              let rawAnswer: string | undefined;
              let browserTurnId = baseBrowserTurnId;
              let recoveryEnvelope: ContinuationRecoveryEnvelope | undefined;
              const maxTransientAttempts = NATIVE_RELAY_TRANSIENT_MAX_RECOVERIES + 1;
              for (let transientAttempt = 1; transientAttempt <= maxTransientAttempts; transientAttempt += 1) {
                browserAbortSignal.throwIfAborted();
                browserTurnId = transientAttempt === 1
                  ? baseBrowserTurnId
                  : `${baseBrowserTurnId}-transient-r${transientAttempt - 1}`;
                if (recoveryEnvelope) browserTurnId = recoveryEnvelope.newBrowserTurnId;
                relayState.begin(browserTurnId, attempt, transientAttempt);
                try {
                  const recoveryPrompt = recoveryEnvelope
                    ? compilePostToolContinuationRecoveryPrompt(parsed, turnCapabilities, relayNonce, recoveryEnvelope)
                    : compiledPrompt;
                  const injectedFault = completedToolOutputs > 0 && missionContext && !recoveryEnvelope
                    ? takePhase3PostToolFault(missionContext.mission.id)
                    : null;
                  if (injectedFault) throw injectedFault;
                  missionRecovery?.bindBrowserTurn(parsed, browserTurnId);
                  rawAnswer = await worker.run({
                    traceId: browserTurnId,
                    modelId: parsed.modelId,
                    reasoning: parsed.options.reasoning,
                    capabilities: turnCapabilities,
                    responseTextMode: "protocol-text",
                    prepare: async () => ({ ...recoveryPrompt, release: () => {} }),
                    abortSignal: browserAbortSignal,
                    onStateChange: state => relayState.browser(state),
                    onTextDelta: () => {},
                  });
                  browserAbortSignal.throwIfAborted();
                  break;
                } catch (error) {
                  // Never turn unconfirmed physical cleanup into a successful Stop.
                  if (error instanceof ChatGptWebAdapterError && error.metadata?.cleanupConfirmed === false) throw error;
                  browserAbortSignal.throwIfAborted();
                  if (error instanceof ChatGptWebAdapterError
                    && (error.code === "native_tool_presentation_invalid_json"
                      || error.code === "native_tool_presentation_unprotected")
                    && error.metadata?.generationComplete === true
                    && error.metadata?.toolDispatched === false) {
                    if (recoveryEnvelope) missionRecovery?.finishRecovery(recoveryEnvelope, false);
                    // This is a completed pre-dispatch frame rejection, not a
                    // network/stall failure. Consume the existing frame budget
                    // and never echo malformed commands or arbitrary metadata.
                    const rejection = { traceId, browserTurnId, attempts: attempt,
                      maxAttempts, generationComplete: true, toolDispatched: false, code: error.code };
                    console.warn(`[chatgpt-web] native relay presentation rejected ${JSON.stringify(rejection)}`);
                    if (attempt < maxAttempts) {
                      correctionReason = error.code === "native_tool_presentation_invalid_json"
                        ? "invalid_json_presentation" : "unprotected_tool_presentation";
                      if (correctionReason === "invalid_json_presentation") {
                        presentationDiagnostic = nativeToolPresentationDiagnostic({
                          kind: error.metadata.jsonErrorKind, character: error.metadata.jsonErrorCharacter,
                          position: error.metadata.jsonErrorPosition,
                        });
                      }
                      relayState.abandoned(error.code);
                      continue frameAttempts;
                    }
                    relayState.fatal(error.code);
                    throw new ChatGptWebAdapterError(
                      `ChatGPT tool presentation remained invalid after ${attempt} completed attempts; no tool was dispatched`,
                      { status: 422, errorType: "invalid_request_error", code: error.code,
                        retryable: false, metadata: rejection },
                    );
                  }
                  const transient = isChatGptTransientGenerationError(error);
                  const browserStall = isPreToolBrowserStall(error);
                  const preToolStall = completedToolOutputs === 0 && browserStall;
                  const recoveryClass = completedToolOutputs > 0 ? classifyPostToolRecoveryError(error) : null;
                  if (completedToolOutputs > 0 && missionRecovery && missionContext && recoveryClass
                    && missionRecovery.canRecover(missionContext, recoveryClass)) {
                    if (recoveryEnvelope) missionRecovery.finishRecovery(recoveryEnvelope, false);
                    relayState.transient(recoveryClass);
                    relayState.abandoned(error instanceof Error ? error.message : recoveryClass);
                    const nextBrowserTurnId = `${baseBrowserTurnId}-post-tool-r${transientAttempt}`;
                    recoveryEnvelope = missionRecovery.startRecovery(missionContext, {
                      errorClass: recoveryClass,
                      previousBrowserTurnId: browserTurnId,
                      newBrowserTurnId: nextBrowserTurnId,
                      modelRoute: parsed.modelId,
                      effort: parsed.options.reasoning ?? "high",
                      originalDecisionContextHash: executionDigest,
                    });
                    relayState.recovering("durable_post_tool_continuation");
                    await missionRecovery.waitBeforeRecovery(recoveryClass, recoveryEnvelope.recoveryAttempt);
                    continue;
                  }
                  if (completedToolOutputs > 0 && missionRecovery && missionContext && (browserStall || recoveryClass)) {
                    if (recoveryEnvelope) missionRecovery.finishRecovery(recoveryEnvelope, false);
                    if (recoveryClass) missionRecovery.markRecoveryExhausted(missionContext, recoveryClass);
                    relayState.fatal(error instanceof ChatGptWebAdapterError ? error.code : recoveryClass ?? "post_tool_recovery_unsafe");
                    throw new ChatGptWebAdapterError(
                      `ChatGPT post-tool continuation could not be recovered safely (trace=${traceId}, attempts=${transientAttempt})`, {
                        status: error instanceof ChatGptWebAdapterError ? error.status : 502,
                        errorType: "server_error",
                        code: "chatgpt_post_tool_recovery_exhausted",
                        retryable: false,
                        metadata: { traceId, browserTurnId, phase: "continuation", modelRoute: parsed.modelId,
                          adapterEffort: parsed.options.reasoning ?? "high", recoveryAttempt: transientAttempt,
                          toolState: missionContext ? "TOOL_COMPLETED_DURABLE" : "TOOL_STATE_UNAVAILABLE" },
                      });
                  }
                  if (browserStall && completedToolOutputs > 0) {
                    relayState.fatal(error.code);
                    throw new ChatGptWebAdapterError(error.message, {
                      status: error.status,
                      errorType: error.errorType,
                      code: error.code,
                      retryable: error.retryable,
                      metadata: {
                        ...(error.metadata ?? {}),
                        traceId,
                        browserTurnId,
                        phase: "continuation",
                        modelRoute: parsed.modelId,
                        adapterEffort: parsed.options.reasoning ?? "high",
                        recoveryAttempt: transientAttempt,
                        toolState: "TOOL_COMPLETED",
                      },
                    });
                  }
                  if (!transient && !preToolStall) {
                    const reason = error instanceof ChatGptWebAdapterError
                      ? error.code
                      : error instanceof Error ? error.name : "unknown_error";
                    relayState.fatal(reason);
                    console.warn(`[chatgpt-web] native relay rejected before dispatch ${JSON.stringify({
                      traceId,
                      browserTurnId,
                      reason,
                      status: error instanceof ChatGptWebAdapterError ? error.status : undefined,
                      retryable: error instanceof ChatGptWebAdapterError ? error.retryable : undefined,
                    })}`);
                    throw error;
                  }
                  if (preToolStall) relayState.stall(error.code);
                  else relayState.transient(error.code);
                  console.warn(
                    `[chatgpt-web] native relay transient recovery ${JSON.stringify({
                      traceId,
                      browserTurnId,
                      requestId: incoming.requestId,
                      responseId: incoming.responseId,
                      threadId: identity.threadId,
                      turnId: identity.turnId,
                      continuation: completedToolOutputs > 0,
                      completedToolOutputs,
                      frameAttempt: attempt,
                      transientAttempt,
                      maxTransientAttempts,
                      reason: error.code,
                      recoveryClass: preToolStall ? "PRE_TOOL_STALL" : "TRANSIENT_GENERATION",
                    })}`,
                  );
                  if (transientAttempt < maxTransientAttempts) {
                    relayState.abandoned(error.code);
                    relayState.recovering("new_temporary_chat");
                    continue;
                  }
                  relayState.fatal(preToolStall
                    ? "chatgpt_browser_stall_recovery_exhausted"
                    : "chatgpt_transient_generation_exhausted");
                  const lastMetadata = error.metadata ?? {};
                  throw new ChatGptWebAdapterError(
                    `ChatGPT browser recovery remained unsuccessful after ${transientAttempt} completed BrowserTurns`
                    + ` (trace=${traceId}, phase=${completedToolOutputs > 0 ? "continuation" : "pre-tool"}, attempts=${transientAttempt})`,
                    {
                      status: preToolStall ? 504 : 502,
                      errorType: "server_error",
                      code: preToolStall
                        ? "chatgpt_browser_stall_recovery_exhausted"
                        : "chatgpt_transient_generation_exhausted",
                      retryable: false,
                      metadata: {
                        ...lastMetadata,
                        traceId,
                        browserTurnId,
                        phase: "pre-tool",
                        modelRoute: parsed.modelId,
                        adapterEffort: parsed.options.reasoning ?? "high",
                        recoveryAttempt: transientAttempt,
                        toolState: "NONE_DISPATCHED",
                      },
                    },
                  );
                }
              }
              if (rawAnswer === undefined) throw new Error("Native relay transient retry loop exited unexpectedly");
              logNativeResponsesDiagnostic(
                "visible_text",
                {
                  traceId,
                  browserTurnId,
                  attempt,
                  retryAttempt,
                  generationComplete: true,
                  wireFormat: rawAnswer.trimStart().startsWith("{")
                    ? "native-json-v1" : `nonce-frame-v${NATIVE_RELAY_FRAME_VERSION}`,
                  visibleText: summarizeNativeVisibleText(rawAnswer),
                },
              );
              try {
                let decision: NativeToolDecision;
                try {
                  decision = parseNativeToolRelayFrame(rawAnswer, relayNonce, parsed);
                } catch (strictError) {
                  if (!(strictError instanceof NativeToolRelayFrameError)) throw strictError;
                  const recovered = parseNativeToolRelayFrameTolerant(rawAnswer, relayNonce, parsed);
                  const malformed = summarizeMalformedNativeRelay(rawAnswer, strictError);
                  const repairEvidence = recovered.repairs.map(repair => ({
                    kind: repair.kind,
                    position: repair.position,
                    expected: repair.expected.replace(/:[a-f0-9]{32}(?=\])/gi, ":<nonce>"),
                    actual: repair.actual.replace(/:[a-f0-9]{32}(?=\])/gi, ":<nonce>"),
                  }));
                  const toleranceDiagnostic = {
                    traceId,
                    browserTurnId,
                    generationComplete: true,
                    attempt,
                    retryAttempt,
                    ...malformed,
                    recovered: true,
                    repairCount: repairEvidence.length,
                    repairs: repairEvidence,
                  };
                  logMalformedNativeRelayDiagnostic(toleranceDiagnostic);
                  logNativeResponsesDiagnostic("tolerant_envelope_recovery", toleranceDiagnostic);
                  console.info(`[chatgpt-web] native relay tolerant recovery ${JSON.stringify(toleranceDiagnostic)}`);
                  decision = recovered.decision;
                }
                if (decision.type === "final"
                  && (parsed.context.tools?.length ?? 0) > 0
                  && nativeRelayFinalDeniesActiveToolCapability(decision.content, parsed)) {
                  const contradiction = {
                    traceId,
                    browserTurnId,
                    attempt,
                    retryAttempt,
                    generationComplete: true,
                    toolCount: parsed.context.tools?.length ?? 0,
                    finalChars: decision.content.length,
                    finalSha256: createHash("sha256").update(decision.content).digest("hex"),
                    reason: "active_tool_capability_denied",
                  };
                  logNativeResponsesDiagnostic("capability_contradiction", contradiction);
                  console.warn(`[chatgpt-web] native relay capability contradiction ${JSON.stringify(contradiction)}`);
                  if (attempt < maxAttempts) {
                    correctionReason = "active_tool_capability_denied";
                    relayState.abandoned("active_tool_capability_denied");
                    continue;
                  }
                  throw new ChatGptWebAdapterError(
                    `ChatGPT native relay repeatedly denied an active Codex tool capability after ${attempt} completed attempts`
                    + ` (trace=${traceId})`,
                    {
                      status: 502,
                      errorType: "server_error",
                      code: "native_tool_relay_capability_contradiction",
                      retryable: false,
                      metadata: { traceId, browserTurnId, attempts: attempt,
                        toolCount: parsed.context.tools?.length ?? 0 },
                    },
                  );
                }
                if (recoveryEnvelope) missionRecovery?.finishRecovery(recoveryEnvelope, true);
                logNativeResponsesDiagnostic(
                  "decision",
                  {
                    traceId,
                    browserTurnId,
                    attempt,
                    retryAttempt,
                    outcome: decision.type,
                    toolCalls: decision.type === "tool_calls"
                      ? decision.requests.length
                      : 0,
                  },
                );
                if (decision.type === "tool_calls") {
                  const nativeBaseline = adaptWindowsNativeBaselineQueries(parsed, decision.requests);
                  if (nativeBaseline.adaptations.length > 0) {
                    decision = { type: "tool_calls", requests: nativeBaseline.requests };
                    for (const adaptation of nativeBaseline.adaptations) {
                      logNativeResponsesDiagnostic("windows_native_baseline_adaptation", {
                        traceId, browserTurnId, attempt, retryAttempt, ...adaptation, toolDispatched: false,
                      });
                      console.info(`[chatgpt-web] Windows native baseline query adapted ${JSON.stringify({
                        traceId, browserTurnId, attempt, retryAttempt, ...adaptation, toolDispatched: false,
                      })}`);
                    }
                  }
                  validateBatchTools(parsed, decision.requests);
                  await (options.validatePowerShellSyntax ?? validatePowerShellToolSyntax)(parsed, decision.requests, {
                    trustedScriptCwd: missionRecovery?.nativeScriptInspectionCwd(parsed),
                  });
                  browserAbortSignal.throwIfAborted();
                  const patchFailureCallIds = nativePatchFormatFailureCallIds(parsed._rawBody, identity.turnId);
                  const requestsPatch = decision.requests.some(request => request.wireName.toLowerCase() === "apply_patch");
                  if (requestsPatch && patchFailureCallIds.length >= 2) {
                    const terminalPatchFailures = missionContext && missionRecovery
                      ? missionRecovery.repository.listOperations(missionContext.mission.id).filter(operation => {
                        const expected = operation.expectedEffect && typeof operation.expectedEffect === "object"
                          ? operation.expectedEffect as Record<string, unknown> : undefined;
                        return (operation.status === "COMPLETED"
                            || isPreApprovalPatchValidationFailureOperation(operation))
                          && operation.toolName.toLowerCase() === "apply_patch"
                          && typeof expected?.relayCallId === "string"
                          && patchFailureCallIds.includes(expected.relayCallId);
                      })
                      : [];
                    logNativeResponsesDiagnostic("patch_strategy_boundary", {
                      traceId, browserTurnId, attempt, retryAttempt,
                      patchFormatFailureCount: patchFailureCallIds.length,
                      terminalOperationCount: terminalPatchFailures.length,
                      physicalDispatch: false,
                    });
                    if (missionContext && terminalPatchFailures.length >= 2) {
                      const operationIds = terminalPatchFailures.map(operation => operation.id);
                      const handoff = encodeCodexAgentLoopHandoff({
                        schemaVersion: 1,
                        kind: "COMPLETED_OPERATION_RECONCILIATION",
                        missionId: missionContext.mission.id,
                        operationIds,
                        traceId,
                      });
                      console.warn(`[chatgpt-web] native relay patch strategy boundary ${JSON.stringify({
                        traceId, browserTurnId, missionId: missionContext.mission.id,
                        patchFormatFailureCount: patchFailureCallIds.length,
                        terminalOperationCount: operationIds.length,
                        physicalDispatch: false,
                      })}`);
                      relayState.decision("final");
                      return { decision: { type: "final", content: handoff }, state: relayState };
                    }
                    if (attempt < maxAttempts) {
                      correctionReason = "patch_format_retry_exhausted";
                      relayState.abandoned("patch_format_retry_exhausted");
                      continue;
                    }
                    throw new ChatGptWebAdapterError(
                      `ChatGPT native relay repeated apply_patch after two authoritative patch-format failures (trace=${traceId})`,
                      {
                        status: 422,
                        errorType: "invalid_request_error",
                        code: "native_tool_relay_patch_retry_exhausted",
                        retryable: false,
                        metadata: { traceId, browserTurnId, attempts: attempt,
                          patchFormatFailureCount: patchFailureCallIds.length, toolDispatched: false },
                      },
                    );
                  }
                  const durableBatch = missionRecovery?.prepareToolBatch(parsed, decision.requests, browserTurnId);
                  if (durableBatch?.replayedTerminal.length && missionRecovery) {
                    const operationIds = durableBatch.replayedTerminal.map(operation => operation.id);
                    if (durableBatch.repairPolicyBoundary) {
                      logNativeResponsesDiagnostic("durable_repair_tool_boundary", {
                        traceId,
                        browserTurnId,
                        missionId: durableBatch.context.mission.id,
                        ...durableBatch.repairPolicyBoundary,
                        physicalDispatch: false,
                      });
                      console.warn(`[chatgpt-web] durable repair tool boundary ${JSON.stringify({
                        traceId, browserTurnId, missionId: durableBatch.context.mission.id,
                        ...durableBatch.repairPolicyBoundary, physicalDispatch: false,
                      })}`);
                    }
                    const handoff = encodeCodexAgentLoopHandoff({
                      schemaVersion: 1,
                      kind: "COMPLETED_OPERATION_RECONCILIATION",
                      missionId: durableBatch.context.mission.id,
                      operationIds,
                      traceId,
                    });
                    logNativeResponsesDiagnostic("codex_agent_loop_handoff", {
                      traceId,
                      browserTurnId,
                      missionId: durableBatch.context.mission.id,
                      operationIds: operationIds.join(","),
                      toolNames: durableBatch.replayedTerminal.map(operation => operation.toolName).join(","),
                      canonicalInputHashes: durableBatch.replayedTerminal
                        .map(operation => operation.canonicalInputHash).join(","),
                      operationStatuses: durableBatch.replayedTerminal.map(operation => operation.status).join(","),
                      outputHashes: durableBatch.replayedTerminal.map(operation => operation.outputHash ?? "").join(","),
                      physicalRedispatch: false,
                    });
                    relayState.decision("final");
                    return { decision: { type: "final", content: handoff }, state: relayState };
                  }
                  relayState.decision(decision.type);
                  return { decision, state: relayState, ...(durableBatch ? { durableBatch } : {}) };
                }
                relayState.decision(decision.type);
                return { decision, state: relayState };
              } catch (error) {
                browserAbortSignal.throwIfAborted();
                logNativeResponsesDiagnostic(
                  "decision_error",
                  {
                    traceId,
                    browserTurnId,
                    attempt,
                    retryAttempt,
                    ...summarizeNativeDecisionError(error),
                  },
                );
                if (!(error instanceof NativeToolRelayFrameError)
                  && !(error instanceof NativeToolRelayPreDispatchError)
                  && !(error instanceof PowerShellSyntaxValidatorUnavailableError)) {
                  if (error instanceof NativeToolRelayDecisionError) {
                    const rejection = {
                      traceId,
                      browserTurnId,
                      attempt,
                      retryAttempt,
                      code: error.code,
                      phase: error.phase,
                      parsePosition: error.parsePosition,
                      frameState: error.frameState,
                      toolName: error.toolName,
                      toolDispatched: error.toolDispatched,
                    };
                    logNativeResponsesDiagnostic("decision_contract_rejection", rejection);
                    console.warn(`[chatgpt-web] native relay decision rejected before dispatch ${JSON.stringify(rejection)}`);
                    if (attempt < maxAttempts) {
                      correctionReason = "freeform_input_contract_invalid";
                      relayState.abandoned(error.code);
                      continue;
                    }
                    relayState.fatal(error.code);
                    throw new ChatGptWebAdapterError(
                      `[${error.code}] ChatGPT native tool relay decision violated the completed-input contract; no tool was dispatched`,
                      {
                        status: 422,
                        errorType: "invalid_request_error",
                        code: error.code,
                        retryable: false,
                        metadata: rejection,
                      },
                    );
                  }
                  relayState.fatal(error instanceof ChatGptWebAdapterError
                    ? error.code : error instanceof Error ? error.name : "native_relay_parse_error");
                  throw error;
                }

                if (error instanceof PowerShellSyntaxValidatorUnavailableError) {
                  const rejection = {
                    traceId,
                    browserTurnId,
                    attempt,
                    retryAttempt,
                    maxAttempts,
                    reason: error.reason,
                    toolName: error.toolName,
                    commandSha256: error.commandSha256,
                    toolDispatched: false,
                  };
                  logNativeResponsesDiagnostic("pre_dispatch_validator_rejection", rejection);
                  console.warn(`[chatgpt-web] native relay parser unavailable before dispatch ${JSON.stringify(rejection)}`);
                  if (error.reason === "parser_timeout" && attempt < maxAttempts) {
                    correctionReason = "powershell_syntax_validator_timeout";
                    relayState.abandoned("powershell_syntax_validator_timeout");
                    continue;
                  }
                  const candidateRejected = error.reason === "parser_timeout";
                  const code = candidateRejected
                    ? "native_tool_relay_pre_dispatch_validator_rejected"
                    : "native_tool_relay_pre_dispatch_validator_unavailable";
                  relayState.fatal(code);
                  throw new ChatGptWebAdapterError(
                    `[${code}] PowerShell pre-dispatch validation ${candidateRejected ? "timed out repeatedly" : "was unavailable"}`
                    + ` after ${attempt} completed candidate attempt${attempt === 1 ? "" : "s"}; no tool was dispatched`,
                    {
                      status: candidateRejected ? 422 : error.status,
                      errorType: candidateRejected ? "invalid_request_error" : error.errorType,
                      code,
                      retryable: false,
                      metadata: { ...rejection, attempts: attempt },
                    },
                  );
                }

                if (error instanceof NativeToolRelayPreDispatchError) {
                  const rejection = {
                    traceId,
                    browserTurnId,
                    attempt,
                    retryAttempt,
                    maxAttempts,
                    reason: error.code,
                    toolName: error.toolName,
                    errorId: error.errorId,
                    errorCount: error.errorCount,
                    offset: error.offset,
                    commandSha256: error.commandSha256,
                    toolDispatched: false,
                  };
                  logNativeResponsesDiagnostic("pre_dispatch_rejection", rejection);
                  console.warn(`[chatgpt-web] native relay rejected before dispatch ${JSON.stringify(rejection)}`);
                  // One bounded change of strategy, only for a completed candidate rejected
                  // by the parser before prepareToolBatch. Never retry a physical tool, an
                  // unknown browser cleanup, or an unavailable validator through this branch.
                  if (attempt === maxAttempts && !syntaxStrategyOpportunityUsed) {
                    syntaxStrategyOpportunityUsed = true;
                    maxAttempts += 1;
                  }
                  if (attempt < maxAttempts) {
                    correctionReason = "powershell_syntax_invalid";
                    syntaxDiagnostic = error.correctionDiagnostic();
                    relayState.abandoned("invalid_powershell_syntax");
                    continue;
                  }
                  relayState.fatal("native_tool_relay_pre_dispatch_rejected");
                  throw new ChatGptWebAdapterError(
                    `[native_tool_relay_pre_dispatch_rejected] ChatGPT native tool relay exhausted candidate correction after ${attempt} completed attempts; no tool from this candidate batch was dispatched (earlier Tool Results are preserved)`
                    + ` (trace=${traceId}, errorId=${error.errorId})`,
                    {
                      status: 422,
                      errorType: "invalid_request_error",
                      code: "native_tool_relay_pre_dispatch_rejected",
                      retryable: false,
                      metadata: { ...rejection, attempts: attempt },
                    },
                  );
                }

                const malformed = summarizeMalformedNativeRelay(rawAnswer, error);
                const malformedDiagnostic = {
                  traceId,
                  browserTurnId,
                  generationComplete: true,
                  attempt,
                  retryAttempt,
                  maxAttempts,
                  ...malformed,
                };
                logNativeResponsesDiagnostic("malformed_envelope", malformedDiagnostic);
                logMalformedNativeRelayDiagnostic(malformedDiagnostic);

                if (attempt < maxAttempts) {
                  frameDiagnostic = error instanceof NativeToolRelayFrameError ? error : undefined;
                  continue;
                }
                relayState.fatal("native_tool_relay_unsafe_to_execute");
                throw new ChatGptWebAdapterError(
                  `[native_tool_relay_unsafe_to_execute] ChatGPT native tool relay remained ambiguous after ${attempt} completed attempts; no tool was dispatched`
                  + ` (trace=${traceId}, rawChars=${String(malformed.rawChars)}, parseError=${String(malformed.parseError)})`,
                  {
                    status: 422,
                    errorType: "invalid_request_error",
                    code: "native_tool_relay_unsafe_to_execute",
                    retryable: false,
                    metadata: {
                      traceId,
                      attempts: attempt,
                      rawChars: typeof malformed.rawChars === "number" ? malformed.rawChars : undefined,
                      rawSha256: typeof malformed.rawSha256 === "string" ? malformed.rawSha256 : undefined,
                      parsePosition: typeof malformed.parsePosition === "number" ? malformed.parsePosition : undefined,
                      expected: typeof malformed.expected === "string" ? malformed.expected : undefined,
                      actual: typeof malformed.actual === "string" ? malformed.actual : undefined,
                    },
                  },
                );
              }
            }
            throw new Error("Native tool relay retry loop exited unexpectedly");
          })(),
          relayIdentity.threadId && relayIdentity.turnId
            ? { threadId: relayIdentity.threadId, turnId: relayIdentity.turnId } : undefined,
        );
        const entry = run.entry;

        if (run.created) {
          const availability = nativeRelayToolAvailabilityManifest(
            parsed,
            "00000000000000000000000000000000",
          );
          console.info(
            `[chatgpt-web] native Responses tool relay start`
            + ` trace=${traceId}`
            + ` tools=${availability.toolCount}`
            + ` activeTools=${availability.activeToolCount}`
            + ` customFreeform=${availability.activeTools.filter(tool => tool.kind === "custom_freeform").length}`
            + ` toolSchemaSha256=${availability.fullToolSchemaSha256}`,
          );
        }
        else {
          console.info(
            `[chatgpt-web] native Responses tool relay replay`
            + ` trace=${traceId}`
            + ` settled=${entry.settledAt !== undefined}`,
          );
        }

        /*
         * Each transport connection owns only its wait/heartbeat lifecycle.
         * Aborting this connection must not abort the shared browser turn.
         */
        emit({
          type: "heartbeat",
        });

        const heartbeat =
          setInterval(
            () => emit({ type: "heartbeat" }),
            10_000,
          );

        let relayResult: NativeRelayRunResult;

        try {
          relayResult =
            await withAbort(
              entry.promise,
              incoming.abortSignal,
            );
        }
        catch (error) {
          if (error instanceof ChatGptWebAdapterError) {
            emit({
              type: "error",
              message: error.message,
              status: error.status,
              errorType: error.errorType,
              code: error.code,
              retryable: error.retryable,
              ...(error.metadata !== undefined ? { metadata: error.metadata } : {}),
            });
            return;
          }
          throw error;
        }
        finally {
          clearInterval(
            heartbeat,
          );
        }

        entry.signal.throwIfAborted();
        const decision = relayResult.decision;
        if (decision.type === "final") {
          if (decision.content) {
            emit({
              type: "text_delta",
              text: decision.content,
              phase: "final_answer",
            });
          }

          emit({
            type: "done",
            stopReason: "stop",
            endTurn: true,
            usage: estimateChatGptWebUsage(
              parsed,
              {
                answer: decision.content,
                reasoning: [],
              },
              turnCapabilities,
            ),
          });

          return;
        }

        const durableBatch = relayResult.durableBatch;
        if (durableBatch) postToolRecoveryCoordinator()?.markBatchDispatched(durableBatch);

        relayResult.state.dispatched();

        if (decision.commentary) {
          emit({ type: "text_delta", text: decision.commentary, phase: "commentary" });
        }

        emitToolBatch(
          decision.requests,
          estimateChatGptWebUsage(
            parsed,
            {
              answer: decision.commentary,
              reasoning: [],
              toolRequests: decision.requests,
            },
            turnCapabilities,
          ),
          emit,
        );

        return;
      }
      let environment: ReturnType<typeof extractChatGptTurnEnvironment> | undefined;
      if (mode.localTools) {
        try {
          environment = environmentStore.resolve(parsed);
        } catch (error) {
          const identity = extractChatGptTurnIdentity(parsed);
          console.warn(
            `[chatgpt-web] trusted environment unavailable (thread_id=${identity.threadId ? "present" : "missing"}, turn_id=${identity.turnId ? "present" : "missing"}, previous_response_id=${parsed.previousResponseId ?? "none"}, replay_prefix_items=${parsed._replayPrefixLen ?? 0}, context_messages=${parsed.context.messages.length})`,
          );
          throw error;
        }
      }
      if (parsed._compactionRequest) {
        const responseExecutionKey = `${executionNamespace}:${chatGptCompactionSourceExecutionKey(parsed)}`;
        await chatGptTurnSessions.retireAndWait(responseExecutionKey);
      }
      const executionKey = `${executionNamespace}:${chatGptTurnExecutionKey(parsed)}`;
      await chatGptTurnSessions.waitForRetirement(executionKey);
      const traceId = createHash("sha256").update(executionKey).digest("hex").slice(0, 12);
      const session = chatGptTurnSessions.getOrCreate(
        executionKey,
        () => startRuntime(parsed, environment, traceId, turnCapabilities),
      );
      const heartbeat = setInterval(() => emit({ type: "heartbeat" }), 10_000);
      try {
        emit({ type: "heartbeat" });
        await session.runExclusive(async () => {
          const settled = session.settledOutcome();
          if (settled) {
            if (settled.type === "error") throw settled.error;
            let reasoning = session.reasoningForFinalReplay();
            const replay = session.eventsForFinalReplay();
            if (replay.length > 0) {
              replayEvents(replay, emit);
            } else {
              const events: AdapterEvent[] = [];
              const emitCaptured = (event: AdapterEvent) => {
                events.push(event);
                emit(event);
              };
              if (!parsed._compactionRequest) emitProContextWarning(parsed, turnCapabilities, emitCaptured);
              const trace = session.runtime.trace.drain();
              reasoning = trace.map(event => event.text);
              emitTraceEvents(trace, emitCaptured);
              emitTextDeltas(session.runtime.text.drain(), emitCaptured);
              if (session.runtime.text.value() !== settled.answer) {
                throw new Error("ChatGPT browser Markdown stream did not reproduce the completed answer");
              }
              session.setFinalReasoning(reasoning);
              session.setFinalEvents(events);
            }
            emitBrowserCompletion(settled, estimateChatGptWebUsage(parsed, { answer: settled.answer, reasoning }, turnCapabilities), emit);
            return;
          }

          let turnToken: string | undefined;
          if (session.runtime.mode === "tools") {
            turnToken = await withAbort(session.runtime.token, incoming.abortSignal);
            if (!environment) throw new Error("Tool-capable ChatGPT web runtime lost its trusted environment");
            broker.updateEnvironment(turnToken, environment);

            const outstanding = session.outstanding();
            if (outstanding.length > 0) {
              const results = currentToolResults(parsed, session);
              if (results.length === 0) {
                const reasoning = session.reasoningForOutstandingReplay();
                replayEvents(session.eventsForOutstandingReplay(), emit);
                emitToolBatch(outstanding, estimateChatGptWebUsage(parsed, { reasoning, toolRequests: outstanding }, turnCapabilities), emit);
                return;
              }
              if (results.length !== outstanding.length) {
                throw new Error(`Codex returned ${results.length} of ${outstanding.length} results for a parallel ChatGPT tool batch`);
              }
              for (const message of results) {
                broker.completeTool(turnToken, message.toolCallId, brokerResult(message));
                session.markResultDelivered(message.toolCallId);
              }
            }
          } else if (session.outstanding().length > 0) {
            throw new Error("Read-only ChatGPT Web runtime cannot own local tool calls");
          }

          const toolWaitAbort = new AbortController();
          try {
            const roundReasoning: string[] = [];
            const roundEvents: AdapterEvent[] = [];
            const emitRound = (event: AdapterEvent) => {
              roundEvents.push(event);
              emit(event);
            };
            const emitNewTrace = (trace: ChatGptTraceEvent[]) => {
              roundReasoning.push(...trace.map(event => event.text));
              emitTraceEvents(trace, emitRound);
            };
            const emitNewText = (deltas: string[]) => emitTextDeltas(deltas, emitRound);
            if (!parsed._compactionRequest) emitProContextWarning(parsed, turnCapabilities, emitRound);
            emitNewTrace(session.runtime.trace.drain());
            emitNewText(session.runtime.text.drain());
            const nextTools = turnToken
              ? broker.nextToolBatch(turnToken, toolWaitAbort.signal).then(requests => ({ type: "tools" as const, requests }))
              : undefined;
            const browserOutcome = session.browserOutcome.then(outcome => ({ type: "browser" as const, outcome }));
            let nextTrace = session.runtime.trace.next(toolWaitAbort.signal).then(event => ({ type: "trace" as const, event }));
            let nextText = session.runtime.text.wait(toolWaitAbort.signal).then(() => ({ type: "text" as const }));
            const progressFeed = session.runtime.progress;
            let nextProgress = progressFeed?.next(toolWaitAbort.signal).then(snapshot => ({ type: "progress" as const, snapshot }));
            for (;;) {
              const next = await withAbort(
                Promise.race([
                  ...(nextTools ? [nextTools] : []),
                  browserOutcome,
                  nextTrace,
                  nextText,
                  ...(nextProgress ? [nextProgress] : []),
                ]),
                incoming.abortSignal,
              );
              if (next.type === "trace") {
                emitNewTrace([next.event]);
                nextTrace = session.runtime.trace.next(toolWaitAbort.signal).then(event => ({ type: "trace" as const, event }));
                continue;
              }
              if (next.type === "text") {
                emitNewText(session.runtime.text.drain());
                nextText = session.runtime.text.wait(toolWaitAbort.signal).then(() => ({ type: "text" as const }));
                continue;
              }
              if (next.type === "progress") {
                emit({
                  type: "browser_progress",
                  state: next.snapshot.state,
                  progressSequence: next.snapshot.progressSequence,
                  elapsedMs: next.snapshot.elapsedMs,
                  idleMs: next.snapshot.idleMs,
                  lastProgressKind: next.snapshot.lastProgressKind,
                });
                nextProgress = progressFeed!.next(toolWaitAbort.signal)
                  .then(snapshot => ({ type: "progress" as const, snapshot }));
                continue;
              }
              emitNewTrace(session.runtime.trace.drain());
              emitNewText(session.runtime.text.drain());
              if (next.type === "browser") {
                session.setFinalReasoning(roundReasoning);
                session.setFinalEvents(roundEvents);
                if (turnToken) broker.revoke(turnToken);
                if (next.outcome.type === "error") throw next.outcome.error;
                if (session.runtime.text.value() !== next.outcome.answer) {
                  throw new Error("ChatGPT browser Markdown stream did not reproduce the completed answer");
                }
                emitBrowserCompletion(
                  next.outcome,
                  estimateChatGptWebUsage(parsed, { answer: next.outcome.answer, reasoning: roundReasoning }, turnCapabilities),
                  emit,
                );
                return;
              }
              if (!turnToken || session.runtime.mode !== "tools") {
                throw new Error("Read-only ChatGPT Web runtime received a broker tool batch");
              }
              if (next.requests.length === 0) throw new Error("ChatGPT tool bridge returned an empty batch");
              validateBatchTools(parsed, next.requests);
              session.setOutstanding(next.requests, roundReasoning, roundEvents);
              emitToolBatch(
                next.requests,
                estimateChatGptWebUsage(parsed, { reasoning: roundReasoning, toolRequests: next.requests }, turnCapabilities),
                emit,
              );
              return;
            }
          } finally {
            toolWaitAbort.abort();
          }
        });
      } catch (error) {
        if (error instanceof ChatGptWebAdapterError && error.retryable) {
          // Reconnects must replay an active/successful browser turn, but retryable terminal
          // ChatGPT failures need a genuinely new Temporary Chat. Retaining a failed session here
          // made every native retry replay the same cached error for the registry's full TTL.
          chatGptTurnSessions.retire(executionKey, session);
        } else {
          session.cancel();
        }
        if (session.runtime.mode === "tools") {
          void session.runtime.token.then(turnToken => broker.revoke(turnToken)).catch(() => {});
        }
        if (error instanceof ChatGptWebAdapterError) {
          emit({
            type: "error",
            message: error.message,
            status: error.status,
            errorType: error.errorType,
            code: error.code,
            retryable: error.retryable,
            ...(error.metadata !== undefined ? { metadata: error.metadata } : {}),
          });
          return;
        }
        throw error;
      } finally {
        clearInterval(heartbeat);
      }
    },
  };
}

// GitHub Desktop manual-change detection test: 2026-08-09 01:23:28

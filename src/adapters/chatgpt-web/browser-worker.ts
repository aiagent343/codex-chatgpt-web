import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request } from "playwright-core";
import { atomicWriteFile, defaultChromeExecutable, expandUserPath, getConfigDir } from "../../config";
import type { CodexProviderConfig } from "../../types";
import { parseDataUrl } from "../image";
import {
  chatGptProtocolTextFromDom,
  ChatGptMarkdownBuffer,
  type ChatGptMarkdownSegment,
} from "./markdown";
import {
  chatGptModelLabelsMatch,
  chatGptEffortLabelsMatch,
  chatGptBinaryThinkingToggleSupportsMode,
  classifyChatGptComposerControl,
  detectChatGptModelFromSignals,
  resolveChatGptWebModelMode,
  type ChatGptWebCapabilities,
  type ChatGptWebModelMode,
} from "./model";
import { CHATGPT_MAX_INPUT_IMAGES, type CompiledChatGptWebPrompt, type ChatGptWebPromptImage } from "./prompt";
import {
  CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_CHARS,
  CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_UTF8_BYTES,
  comparePromptIntegrity,
  createLosslessTransportPlan,
  losslessTransportFallbackTier,
  promptIntegrity,
  type ChatGptLosslessTransportPlan,
  type ChatGptLosslessTransportTier,
  type ChatGptPromptFilePayload,
  type ChatGptPromptIntegrityMismatch,
} from "./lossless-transport";
import { estimateCompiledChatGptWebInputTokens } from "./usage";
import {
  assertAuthenticatedChatGptPage,
  assertNoVisibleChatGptAccountEntry,
  assertTemporaryChatPage,
  CHATGPT_ASSISTANT_TURN_SELECTOR,
  CHATGPT_COMPLETION_ACTION_SELECTOR,
  CHATGPT_COMPOSER_SELECTOR,
  CHATGPT_EFFORT_CONTROL_SELECTOR,
  CHATGPT_EFFORT_ITEM_SELECTOR,
  CHATGPT_EFFORT_MENU_SELECTOR,
  CHATGPT_EFFORT_SLIDER_SELECTOR,
  CHATGPT_REASONING_CONTROL_SELECTOR,
  CHATGPT_SEND_BUTTON_SELECTOR,
  CHATGPT_STOP_BUTTON_SELECTOR,
  CHATGPT_TEMPORARY_CHAT_URL,
  CHATGPT_USER_TURN_SELECTOR,
  parseChatGptEffortSliderState,
  isChatGptBinaryThinkingToggle,
  selectChatGptEffortSliderIndex,
  readChatGptOrdinalEffortState,
  selectChatGptOrdinalEffortIndex,
} from "../../chatgpt-session";
import { loginVerificationMarkerPath } from "../../browser-login";
import {
  connectLauncherBrowserHost,
  LauncherBrowserConnectionCleanupError,
  notifyLauncherTurn,
  recoverLauncherBrowserNode,
  recoverLauncherBrowserSession,
  type LauncherBrowserSessionFailureKind,
} from "../../launcher-browser-host";
import { resolveChatGptWebContextLimits } from "../../chatgpt-web-models";
import { LauncherBrowserHelperClient } from "./launcher-helper-client";
import { MAX_CHATGPT_BROWSER_TABS } from "./concurrency";
import { ChatGptWebAdapterError } from "./adapter-error";
import {
  ProgressAwareBrowserTurnSupervisor,
  resolveBrowserTurnTimeoutProfile,
  type BrowserProgressSnapshot,
  type BrowserTurnStateTransition,
} from "./stall-supervisor";
import {
  ChatGptSemanticSelectorSupervisor,
  CHATGPT_SELECTOR_READY_TIMEOUT_MS,
} from "./selector-readiness";

export { MAX_CHATGPT_BROWSER_TABS } from "./concurrency";

const workers = new Map<string, ChatGptBrowserWorker>();
let workersClosePromise: Promise<void> | undefined;

export function closeChatGptBrowserWorkers(): Promise<void> {
  if (workersClosePromise) return workersClosePromise;
  let resolveClose!: () => void;
  let rejectClose!: (error: unknown) => void;
  // Claim the module shutdown before any worker can yield or reenter. Keep its original result.
  workersClosePromise = new Promise<void>((resolveResult, rejectResult) => {
    resolveClose = resolveResult;
    rejectClose = rejectResult;
  });
  const active = [...workers.entries()];
  void Promise.allSettled(active.map(async ([key, worker]) => {
    await worker.close();
    // A rejected close retains that exact registered worker and its original failure.
    if (workers.get(key) === worker) workers.delete(key);
  })).then(results => {
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map(result => result.reason);
    if (failures.length > 0) {
      throw new AggregateError(failures, `${failures.length} ChatGPT browser worker(s) failed to close`);
    }
  }).then(resolveClose, rejectClose);
  return workersClosePromise;
}

export const CHATGPT_RESPONSE_DOM_GRACE_MS = 60_000;
export const CHATGPT_EMPTY_RESPONSE_GRACE_MS = 10_000;
export const CHATGPT_COMPLETION_ACTION_GRACE_MS = 60_000;
export const CHATGPT_COMPLETION_SETTLE_MS = 2_000;
export const CHATGPT_RESPONSE_IDLE_TIMEOUT_MS = 90_000;
export const CHATGPT_EMPTY_RESPONSE_RETRY_LIMIT = 1;
export const CHATGPT_BROWSER_NODE_FAILOVER_LIMIT = 2;
export const CHATGPT_BROWSER_SESSION_RECOVERY_LIMIT = 2;
export const CHATGPT_EMPTY_RESPONSE_ERROR = "ChatGPT generation stopped after producing an empty response";
export const CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS = 60_000;
/**
 * ChatGPT applies composer state asynchronously, and a fast host can reach the next step before the
 * editor has taken the previous one. This is headroom for that, not a readiness check.
 */
export const CHATGPT_UI_SETTLE_MS = 250;
export const CHATGPT_OPERATIONAL_VIEWPORT = { width: 1100, height: 720 } as const;

const settleChatGptUi = (): Promise<void> => (
  new Promise(resolveSettle => setTimeout(resolveSettle, CHATGPT_UI_SETTLE_MS))
);

/**
 * ChatGPT currently exposes the transition from its compact intelligence picker to the full model
 * picker as a sibling menu item, rather than nesting it below the active simple-view container.
 * Keep the decision semantic: the surrounding locator already requires a visible expandable menu
 * item, while these signals identify only the advanced-options action across the supported UI
 * languages. ChatGPT's current compact picker labels the same expandable action "Select model"
 * while rendering the active effort (for example, "中") as its visible text, so accept that exact
 * semantic model-action label as well. The provider still fails closed if no unique action can be
 * identified.
 */
export function isChatGptAdvancedViewToggleSignals(signals: Array<string | null | undefined>): boolean {
  return signals.some(signal => {
    const normalized = signal?.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
    if (!normalized) return false;
    return /^(?:show|display|open|expand)(?: the)? advanced(?: options?)?$/.test(normalized)
      || /^(?:显示|打开|展开)高级(?:选项)?$/.test(normalized)
      || normalized === "select model"
      || normalized === "选择模型"
      || normalized === "advanced"
      || normalized === "高级";
  });
}

export async function ensureChatGptOperationalViewport(page: Page): Promise<void> {
  const readViewport = () => page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  let viewport = await readViewport();
  if (viewport.width > 1 && viewport.height > 1) return;
  await page.setViewportSize(CHATGPT_OPERATIONAL_VIEWPORT);
  viewport = await readViewport();
  if (viewport.width <= 1 || viewport.height <= 1) {
    throw new Error(
      `ChatGPT browser surface remained unusable after viewport recovery`
      + ` (width=${viewport.width}; height=${viewport.height})`,
    );
  }
}

const chatGptRateLimitDialog = (page: Page): Locator => page.locator('[role="dialog"]')
  .filter({ hasText: /Too many requests/i })
  .filter({ hasText: /making requests too quickly/i })
  .last();

export async function throwIfChatGptRateLimitDialog(page: Page): Promise<void> {
  const dialog = chatGptRateLimitDialog(page);
  if (!await dialog.isVisible().catch(() => false)) return;

  const acknowledge = dialog.getByRole("button", { name: "Got it", exact: true }).last();
  if (await acknowledge.isVisible().catch(() => false)) {
    try {
      await acknowledge.press("Enter");
    } catch (error) {
      throw new ChatGptWebAdapterError(
        `ChatGPT rate-limit dialog is open, but its acknowledgement failed: ${error instanceof Error ? error.message : String(error)}`,
        { status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: true },
      );
    }
  }
  throw new ChatGptWebAdapterError(
    "ChatGPT rate limit: too many requests are being made too quickly. Wait before retrying.",
    { status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: true },
  );
}

type ChatGptTextScope = Pick<Locator, "getByText">;

const chatGptSessionFailureAlert = (page: Page): Locator => page
  .locator('[role="alert"]')
  .filter({ hasText: /Failed to load subscription|无法加载订阅/i })
  .last();

export async function throwIfChatGptSessionFailureAlert(page: Page): Promise<void> {
  if (!await chatGptSessionFailureAlert(page).isVisible().catch(() => false)) return;
  throw new ChatGptWebAdapterError(
    "ChatGPT could not load the account subscription. Reload ChatGPT inside the launcher and retry; sign out only if the error persists.",
    { status: 503, errorType: "server_error", code: "chatgpt_subscription_unavailable", retryable: true },
  );
}

export async function assertAuthenticatedChatGptWebPage(page: Page): Promise<void> {
  try {
    await assertAuthenticatedChatGptPage(page);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/authentication is required|signed out/i.test(message)) {
      throw new ChatGptWebAdapterError(
        `${message}. Sign in to ChatGPT in the product browser window, then retry.`,
        {
          status: 401,
          errorType: "authentication_error",
          code: "chatgpt_authentication_required",
          retryable: false,
        },
      );
    }
    throw error;
  }
}

const CHATGPT_SECURITY_CHALLENGE_URL = /(?:challenges\.cloudflare\.com|\/cdn-cgi\/challenge|\/challenge-platform\/|\/(?:mfa|2fa|captcha)(?:\/|$)|\/auth(?:entication)?\/challenge(?:\/|$))/i;
const CHATGPT_SECURITY_CHALLENGE_TEXT = /(?:verify you are human|security check|checking your browser|just a moment|captcha|multi[- ]factor authentication|two[- ]factor authentication|\b2fa\b|\bmfa\b|security key|passkey|verification code|authentication code|请验证您是真人|安全检查|正在验证|验证码|多重身份验证|双重身份验证|双因素验证|安全密钥|通行密钥)/i;
const CHATGPT_SECURITY_CHALLENGE_SURFACE = 'form, [role="dialog"], [role="alertdialog"]';
const CHATGPT_SECURITY_CHALLENGE_FRAME = 'iframe[src*="challenges.cloudflare.com"], iframe[src*="captcha" i], iframe[title*="captcha" i], iframe[title*="security challenge" i]';

async function anyVisibleLocator(locator: Locator): Promise<boolean> {
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) return true;
  }
  return false;
}

async function hasVisibleChatGptSecurityChallengeSurface(page: Page): Promise<boolean> {
  // The real post-submit failure can be an inline alert while the composer remains usable.
  // Require the observed UI role and exact error, never a mention inside conversation content.
  const inlineAlerts = page.locator('aside[role="alert"]')
    .filter({ hasText: /^\s*cloudflare_challenge(?:\s+(?:重试|Retry|Try again))?\s*$/i });
  const inlineCount = await inlineAlerts.count().catch(() => 0);
  for (let index = 0; index < inlineCount; index += 1) {
    const alert = inlineAlerts.nth(index);
    if (!await alert.isVisible().catch(() => false)) continue;
    const contentOwned = await alert.evaluate(element => Boolean(element.closest(
      '[data-message-author-role], [contenteditable="true"], [data-chatgpt-composer]',
    ))).catch(() => true);
    if (!contentOwned) return true;
  }
  const candidates = page.locator(CHATGPT_SECURITY_CHALLENGE_SURFACE)
    .filter({ hasText: CHATGPT_SECURITY_CHALLENGE_TEXT });
  const count = await candidates.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const candidate = candidates.nth(index);
    if (!await candidate.isVisible().catch(() => false)) continue;
    // The normal ChatGPT composer is itself inside a form. Prompt text that discusses
    // CAPTCHA/MFA must not turn that usable composer form into a security challenge.
    if (await anyVisibleLocator(candidate.locator(CHATGPT_COMPOSER_SELECTOR))) continue;
    // Playwright scopes ancestor matching below the locator root: the global modern
    // selector cannot match when this candidate is the composer form itself.
    // Keep the form ownership requirement; an arbitrary textbox is not an exemption.
    if (await anyVisibleLocator(candidate.locator(
      ':scope[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]',
    ))) continue;
    return true;
  }
  return false;
}

/** Fail closed on ChatGPT human verification, including an inline challenge after submission. */
export async function throwIfChatGptSecurityChallenge(page: Page): Promise<void> {
  const url = page.url();
  const text = await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
  const composerVisible = await anyVisibleLocator(page.locator(CHATGPT_COMPOSER_SELECTOR));
  const challengeSurfaceVisible = await hasVisibleChatGptSecurityChallengeSurface(page);
  const challengeFrameVisible = await anyVisibleLocator(page.locator(CHATGPT_SECURITY_CHALLENGE_FRAME));
  const fullPageChallenge = CHATGPT_SECURITY_CHALLENGE_TEXT.test(text) && !composerVisible;
  if (!CHATGPT_SECURITY_CHALLENGE_URL.test(url)
    && !fullPageChallenge
    && !challengeSurfaceVisible
    && !challengeFrameVisible) return;
  throw new ChatGptWebAdapterError(
    "AUTOMATION_TRIGGERED_SECURITY_CHALLENGE",
    {
      status: 403,
      errorType: "authentication_error",
      code: "chatgpt_security_challenge",
      retryable: false,
      metadata: { phase: "security_challenge" },
    },
  );
}

export interface ChatGptManualAuthReadiness {
  authenticated: true;
  composerReady: true;
  modelSelectorReady: true;
  url: string;
  subscriptionMetadataTransient?: true;
}

const chatGptTerminalErrorAlert = (scope: ChatGptTextScope): Locator => scope
  .getByText(/Something went wrong[\s\S]*help\.openai\.com/i)
  .last();

export async function throwIfChatGptTerminalErrorAlert(scope: ChatGptTextScope): Promise<void> {
  if (!await chatGptTerminalErrorAlert(scope).isVisible().catch(() => false)) return;
  throw new ChatGptWebAdapterError(
    "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
    { status: 502, errorType: "server_error", code: "chatgpt_transient_generation_error", retryable: true },
  );
}

const CHATGPT_PROMPT_TOO_LONG_TEXT = /(?:你提交的消息过长(?:，请编辑后重新发送)?|(?:the )?(?:message|prompt)(?: you submitted)? is too long|maximum message length)/i;

/** ChatGPT can preserve a composer payload exactly and still reject it at the conversation API. */
export async function throwIfChatGptPromptTooLongAlert(
  scope: ChatGptTextScope,
  input: {
    traceId: string;
    tier: ChatGptLosslessTransportTier;
    sourceCharLength: number;
    sourceUtf8ByteLength: number;
  },
): Promise<void> {
  const alert = scope.getByText(CHATGPT_PROMPT_TOO_LONG_TEXT).last();
  if (!await alert.isVisible().catch(() => false)) return;
  const direct = input.tier === "direct";
  throw new ChatGptWebAdapterError(
    direct
      ? "ChatGPT rejected the direct composer request as too long; retry once with the lossless attachment transport"
      : `ChatGPT rejected the ${input.tier} lossless request as too long`,
    {
      status: 413,
      errorType: "invalid_request_error",
      code: direct ? "chatgpt_direct_transport_capacity" : "chatgpt_lossless_transport_capacity_exhausted",
      retryable: direct,
      metadata: {
        traceId: input.traceId,
        browserTurnId: input.traceId,
        phase: "post-submit",
        transportTier: input.tier,
        sourceCharLength: input.sourceCharLength,
        sourceUtf8ByteLength: input.sourceUtf8ByteLength,
      },
    },
  );
}

export async function resolveChatGptToolConfirmation(
  page: Page,
  appName: string,
  autoApprove: boolean,
  signal?: AbortSignal,
  timeoutMs = CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS,
  onVisible?: () => Promise<void>,
): Promise<boolean> {
  const dialog = page.locator('[role="dialog"]')
    .filter({ hasText: `Allow ChatGPT to use ${appName}?` })
    .last();
  if (!await dialog.isVisible().catch(() => false)) return false;
  await onVisible?.();

  if (autoApprove) {
    const allowOnce = dialog.getByRole("button", { name: "Allow once", exact: true }).last();
    await allowOnce.waitFor({ state: "visible", timeout: 10_000 });
    await allowOnce.press("Enter");
    return true;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (!await dialog.isVisible().catch(() => false)) return true;
    await new Promise(resolveSleep => setTimeout(resolveSleep, Math.min(100, Math.max(1, deadline - Date.now()))));
  }

  if (!await dialog.isVisible().catch(() => false)) return true;
  const deny = dialog.getByRole("button", { name: "Deny", exact: true }).last();
  await deny.waitFor({ state: "visible", timeout: 5_000 });
  await deny.press("Enter");
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  return true;
}

export function assertChatGptWebInputWithinContextWindow(
  estimatedInputTokens: number,
  effort: ChatGptWebModelMode["effort"],
): void {
  const { contextWindow } = resolveChatGptWebContextLimits(effort);
  if (estimatedInputTokens < contextWindow) return;
  throw new ChatGptWebAdapterError(
    `This task is estimated at ${estimatedInputTokens.toLocaleString("en-US")} input tokens, which exceeds the ${contextWindow.toLocaleString("en-US")}-token context window for this ChatGPT Web model. Switch to a model with a larger context window, run /compact, then retry this Web model.`,
    { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
  );
}

const browserStageTimeouts = {
  browserPage: 60_000,
  navigation: 70_000,
  composerReady: 40_000,
  sessionVerification: 40_000,
  effortSelection: 120_000,
  promptAttachment: 60_000,
  fileAttachment: 120_000,
  losslessTransport: 420_000,
  send: 20_000,
} as const;

/**
 * Bound each CDP edit and verify the final composer value exactly. A 2026-08-16 live probe found
 * same-length mutation after a second edit at 220k and above, so chunking is an input mechanism,
 * never evidence that the resulting user message is complete.
 */
export const CHATGPT_PROMPT_INSERT_CHUNK_CHARS = 200_000;

export class ChatGptPromptIntegrityError extends Error {
  constructor(readonly mismatch: ChatGptPromptIntegrityMismatch) {
    super(
      `ChatGPT composer did not preserve the complete prompt`
      + ` (expectedChars=${mismatch.charLength}, actualChars=${mismatch.actualCharLength},`
      + ` expectedBytes=${mismatch.byteLength}, actualBytes=${mismatch.actualByteLength},`
      + ` firstMismatchIndex=${mismatch.firstMismatchIndex}, commonSuffixChars=${mismatch.commonSuffixChars},`
      + ` expectedSha256=${mismatch.sha256}, actualSha256=${mismatch.actualSha256})`,
    );
    this.name = "ChatGptPromptIntegrityError";
  }
}

class ChatGptPromptAttachmentError extends Error {
  constructor(message: string, readonly attachmentKind: "context" | "images") {
    super(message);
    this.name = "ChatGptPromptAttachmentError";
  }
}

export interface BrowserTurn {
  traceId: string;
  modelId: string;
  reasoning?: string;
  capabilities: ChatGptWebCapabilities;
  /**
   * Machine-readable native Responses decisions must bypass rendered whitespace and Markdown/Turndown.
   * Normal ChatGPT prose keeps the existing Markdown serialization path.
   */
  responseTextMode?: "markdown" | "visible-text" | "protocol-text";
  /** Internal bounded retry override; never changes the public Responses contract. */
  forceTransportTier?: ChatGptLosslessTransportTier;
  prepare: () => Promise<CompiledChatGptWebPrompt & { release: () => void }>;
  abortSignal?: AbortSignal;
  onHeartbeat?: () => void;
  /** Semantic browser progress, distinct from a transport keepalive. */
  onProgress?: (snapshot: BrowserProgressSnapshot) => void;
  onSupervisorTransition?: (transition: BrowserTurnStateTransition) => void;
  /** Browser lifecycle evidence used by state-aware native relay recovery. */
  onStateChange?: (state: "SUBMITTED" | "GENERATING") => void;
  /** Visible ChatGPT reasoning-summary step titles only; never hidden chain-of-thought. */
  onReasoningSummary?: (text: string, continuation?: boolean) => void;
  /** Stable visible ChatGPT prose between status/tool rows. */
  onCommentary?: (text: string, continuation?: boolean) => void;
  /** Append-only, structurally stable Markdown chunks. */
  onTextDelta: (delta: string) => void;
}

export interface ResolvedBrowserConfig {
  appName: string;
  browserHost: "managed-chrome" | "launcher";
  browserHostDescriptorPath?: string;
  storageStatePath: string;
  chromeExecutablePath: string;
  turnTimeoutMs?: number;
  headed: boolean;
  autoApproveToolCalls: boolean;
}

export function chatGptTurnIsComplete(state: {
  responsePresent: boolean;
  running: boolean;
  currentText: string;
  currentHtml?: string;
  completionActionVisible: boolean;
}): boolean {
  return state.responsePresent
    && !state.running
    && state.currentText.length > 0
    && state.completionActionVisible;
}

export type ChatGptSubmissionEvidence = "user_turn" | "assistant_turn" | "generation_running";

export function chatGptSubmissionEvidence(state: {
  initialUserTurnCount: number;
  userTurnCount: number;
  initialAssistantTurnCount: number;
  assistantTurnCount: number;
  generationRunning: boolean;
}): ChatGptSubmissionEvidence | undefined {
  if (state.userTurnCount > state.initialUserTurnCount) return "user_turn";
  if (state.assistantTurnCount > state.initialAssistantTurnCount) return "assistant_turn";
  if (state.generationRunning) return "generation_running";
  return undefined;
}

export class ChatGptCompletionTracker {
  private candidate?: { signature: string; since: number };

  constructor(private readonly stableMs = CHATGPT_COMPLETION_SETTLE_MS) {}

  update(state: Parameters<typeof chatGptTurnIsComplete>[0], now = Date.now()): boolean {
    if (!chatGptTurnIsComplete(state)) {
      this.candidate = undefined;
      return false;
    }
    const signature = `${state.currentText}\0${state.currentHtml ?? state.currentText}`;
    if (this.candidate?.signature !== signature) {
      this.candidate = { signature, since: now };
      return false;
    }
    return now - this.candidate.since >= this.stableMs;
  }
}

export class ChatGptTurnDomHealthTracker {
  private sawResponse = false;
  private missingResponseSince?: number;
  private emptyCompletionSince?: number;
  private missingCompletionAction?: { text: string; since: number };

  constructor(
    private readonly missingResponseMs = CHATGPT_RESPONSE_DOM_GRACE_MS,
    private readonly emptyCompletionMs = CHATGPT_EMPTY_RESPONSE_GRACE_MS,
    private readonly missingCompletionActionMs = CHATGPT_COMPLETION_ACTION_GRACE_MS,
  ) {}

  update(state: {
    responsePresent: boolean;
    running: boolean;
    generationWasObserved?: boolean;
    currentText: string;
    completionActionVisible: boolean;
  }, now = Date.now()): string | undefined {
    if (state.responsePresent) {
      // A modern pending turn can briefly match the response selector before
      // its empty shell is re-rendered. No answer has disappeared in that case.
      // Only answer text or a response-owned completion action establishes one.
      // Semantic-idle and absolute supervision still bound active generation.
      if (state.currentText.trim() || state.completionActionVisible) this.sawResponse = true;
      this.missingResponseSince = undefined;
    } else if (state.running && !this.sawResponse) {
      // Reasoning/file analysis may precede the first assistant response node.
      // The existing semantic-idle and absolute supervisors still bound this wait.
      this.missingResponseSince = undefined;
    } else {
      this.missingResponseSince ??= now;
      if (now - this.missingResponseSince >= this.missingResponseMs) {
        return this.sawResponse
          ? "ChatGPT response DOM disappeared while the browser turn was active"
          : "ChatGPT did not create a response DOM after the message was sent";
      }
    }

    const emptyCompletion = state.responsePresent
      && !state.running
      && state.currentText.length === 0
      && (state.completionActionVisible || state.generationWasObserved === true);
    if (!emptyCompletion) {
      this.emptyCompletionSince = undefined;
    } else {
      this.emptyCompletionSince ??= now;
      if (now - this.emptyCompletionSince >= this.emptyCompletionMs) {
        return CHATGPT_EMPTY_RESPONSE_ERROR;
      }
    }

    const missingCompletionAction = state.responsePresent
      && !state.running
      && state.currentText.length > 0
      && !state.completionActionVisible;
    if (!missingCompletionAction) {
      this.missingCompletionAction = undefined;
    } else if (this.missingCompletionAction?.text !== state.currentText) {
      this.missingCompletionAction = { text: state.currentText, since: now };
    } else if (now - this.missingCompletionAction.since >= this.missingCompletionActionMs) {
      return "ChatGPT stopped generating but did not expose its completed-turn action; the ChatGPT DOM may have changed";
    }
    return undefined;
  }
}

export class ChatGptTurnActivityTracker {
  private lastActivityAt: number;
  private previousSignature?: string;

  constructor(startedAt: number, private readonly idleTimeoutMs = CHATGPT_RESPONSE_IDLE_TIMEOUT_MS) {
    this.lastActivityAt = startedAt;
  }

  observe(state: {
    running: boolean;
    responsePresent: boolean;
    currentText: string;
    currentHtml: string;
    completionActionVisible: boolean;
    traceText: string;
  }, now = Date.now()): void {
    const signature = [state.currentText, state.traceText].join("\0");
    const previous = this.previousSignature?.split("\0") ?? ["", ""];
    const meaningfulGrowth = state.currentText.length > previous[0]!.length
      || state.traceText.length > previous[1]!.length;
    const completionChanged = state.completionActionVisible
      && this.previousSignature !== signature;
    if (meaningfulGrowth || completionChanged) this.lastActivityAt = now;
    this.previousSignature = signature;
  }

  idleFor(now = Date.now()): number {
    return Math.max(0, now - this.lastActivityAt);
  }

  timedOut(now = Date.now()): boolean {
    return this.idleFor(now) >= this.idleTimeoutMs;
  }
}

export function isRetryableChatGptEmptyResponse(error: unknown): boolean {
  return error instanceof Error && error.message === CHATGPT_EMPTY_RESPONSE_ERROR;
}

const CHATGPT_BROWSER_NODE_AVAILABILITY_CODES = new Set([
  "chatgpt_browser_navigation_timeout",
  "chatgpt_network_unreachable",
  "chatgpt_composer_not_ready",
  "chatgpt_prompt_integrity_failure",
  "chatgpt_model_selector_timeout",
  "chatgpt_model_advanced_view_unavailable",
  "chatgpt_model_control_ambiguous",
  "chatgpt_model_control_identity_failed",
  "chatgpt_model_choice_ambiguous",
  "chatgpt_effort_selector_timeout",
]);

export function isRetryableChatGptBrowserNodeAvailabilityError(error: unknown): error is ChatGptWebAdapterError {
  return error instanceof ChatGptWebAdapterError
    && error.retryable
    && CHATGPT_BROWSER_NODE_AVAILABILITY_CODES.has(error.code);
}

export type ChatGptBrowserSessionFailureKind = LauncherBrowserSessionFailureKind;

export function isChatGptBrowserTransportFailureMessage(message: string): boolean {
  return /tab was closed|target (?:page, context or browser|page|context|browser) (?:has been|was) closed|browser helper exited|browser disconnected|page crashed/i
    .test(message);
}

export function classifyChatGptBrowserSessionFailure(
  error: unknown,
): ChatGptBrowserSessionFailureKind | null {
  if (!(error instanceof ChatGptWebAdapterError) || !error.retryable) return null;
  if (error.code === "chatgpt_transient_generation_error"
    || error.code === "chatgpt_browser_idle_timeout") {
    return "model_response_failure";
  }
  if (error.code === "chatgpt_browser_transport_error"
    || CHATGPT_BROWSER_NODE_AVAILABILITY_CODES.has(error.code)) {
    return "browser_transport_failure";
  }
  return null;
}

function browserNodeId(traceId: string): string {
  const suffix = /-node-r(\d+)$/.exec(traceId)?.[1];
  return suffix ? `browser-node-${Number(suffix) + 1}` : "browser-node-1";
}

function classifyPreSubmitBrowserError(
  error: unknown,
  traceId: string,
  phase: "temporary_chat_navigation" | "composer_ready" | "session_verification" | "lossless_transport",
): Error {
  if (error instanceof ChatGptWebAdapterError) return error;
  if (error instanceof ChatGptPromptIntegrityError) {
    return new ChatGptWebAdapterError(error.message, {
      status: 502,
      errorType: "server_error",
      code: "chatgpt_prompt_integrity_failure",
      retryable: true,
      metadata: {
        traceId,
        browserTurnId: traceId,
        phase,
        browserNodeId: browserNodeId(traceId),
        expectedChars: error.mismatch.charLength,
        actualChars: error.mismatch.actualCharLength,
        firstMismatchIndex: error.mismatch.firstMismatchIndex,
      },
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  if (isChatGptBrowserTransportFailureMessage(message)) {
    return new ChatGptWebAdapterError(
      `ChatGPT browser transport became unavailable during ${phase}: ${message}`,
      {
        status: 502,
        errorType: "server_error",
        code: "chatgpt_browser_transport_error",
        retryable: true,
        metadata: { traceId, browserTurnId: traceId, phase, browserNodeId: browserNodeId(traceId) },
      },
    );
  }
  if (/ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_TUNNEL_CONNECTION_FAILED|ENOTFOUND/i.test(message)) {
    return new ChatGptWebAdapterError(
      `ChatGPT network is unreachable during ${phase}: ${message}`,
      {
        status: 503,
        errorType: "server_error",
        code: "chatgpt_network_unreachable",
        retryable: true,
        metadata: { traceId, browserTurnId: traceId, phase, browserNodeId: browserNodeId(traceId) },
      },
    );
  }
  if (/page\.goto|ERR_CONNECTION_TIMED_OUT|Navigation timeout|net::ERR_TIMED_OUT|timed out/i.test(message)
    && phase === "temporary_chat_navigation") {
    return new ChatGptWebAdapterError(
      `ChatGPT temporary-chat navigation timed out: ${message}`,
      {
        status: 504,
        errorType: "server_error",
        code: "chatgpt_browser_navigation_timeout",
        retryable: true,
        metadata: { traceId, browserTurnId: traceId, phase, browserNodeId: browserNodeId(traceId) },
      },
    );
  }
  if (/login is expired|authentication is required|signed out|chatgpt_authentication_required/i.test(message)) {
    return new ChatGptWebAdapterError(
      message,
      {
        status: 401,
        errorType: "authentication_error",
        code: "chatgpt_auth_session_invalid",
        retryable: false,
        metadata: { traceId, browserTurnId: traceId, phase, browserNodeId: browserNodeId(traceId) },
      },
    );
  }
  if (phase === "composer_ready" || /composer|Temporary Chat surface is unavailable/i.test(message)) {
    return new ChatGptWebAdapterError(
      `ChatGPT composer was not ready during ${phase}: ${message}`,
      {
        status: 503,
        errorType: "server_error",
        code: "chatgpt_composer_not_ready",
        retryable: true,
        metadata: { traceId, browserTurnId: traceId, phase, browserNodeId: browserNodeId(traceId) },
      },
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export async function runChatGptBrowserTurnWithEmptyResponseRetry<T extends {
  traceId: string;
  abortSignal?: AbortSignal;
}>(
  turn: T,
  runAttempt: (attemptTurn: T) => Promise<string>,
  onRetry?: (attempt: number) => void,
): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    const attemptTurn = attempt === 0
      ? turn
      : { ...turn, traceId: `${turn.traceId}-empty-retry-${attempt}` };
    try {
      return await runAttempt(attemptTurn);
    } catch (error) {
      if (attempt >= CHATGPT_EMPTY_RESPONSE_RETRY_LIMIT
        || turn.abortSignal?.aborted
        || !isRetryableChatGptEmptyResponse(error)) {
        throw error;
      }
      onRetry?.(attempt + 1);
    }
  }
}

export async function runChatGptBrowserTurnWithLosslessTransportFallback<T extends {
  traceId: string;
  abortSignal?: AbortSignal;
  forceTransportTier?: ChatGptLosslessTransportTier;
}>(
  turn: T,
  runAttempt: (attemptTurn: T) => Promise<string>,
  onFallback?: (error: ChatGptWebAdapterError) => void,
): Promise<string> {
  try {
    return await runAttempt(turn);
  } catch (error) {
    if (turn.abortSignal?.aborted
      || turn.forceTransportTier !== undefined
      || !(error instanceof ChatGptWebAdapterError)
      || error.code !== "chatgpt_direct_transport_capacity") throw error;
    onFallback?.(error);
    return runAttempt({
      ...turn,
      traceId: `${turn.traceId}-att-r1`,
      forceTransportTier: "attachment",
    });
  }
}

export async function runChatGptBrowserTurnWithNodeFailoverRetry<T extends {
  traceId: string;
  abortSignal?: AbortSignal;
}>(
  turn: T,
  runAttempt: (attemptTurn: T) => Promise<string>,
  onRetry?: (attempt: number, error: ChatGptWebAdapterError) => void | Promise<void>,
  limit = CHATGPT_BROWSER_NODE_FAILOVER_LIMIT,
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= limit; attempt += 1) {
    const attemptTurn = attempt === 0
      ? turn
      : { ...turn, traceId: `${turn.traceId}-node-r${attempt}` };
    try {
      return await runAttempt(attemptTurn);
    } catch (error) {
      lastError = error;
      if (attempt >= limit
        || turn.abortSignal?.aborted
        || !isRetryableChatGptBrowserNodeAvailabilityError(error)) {
        throw error;
      }
      await onRetry?.(attempt + 1, error);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function runChatGptBrowserTurnWithSessionRecovery<T extends {
  traceId: string;
  abortSignal?: AbortSignal;
}>(
  turn: T,
  runAttempt: (attemptTurn: T) => Promise<string>,
  onRecovery: (
    attempt: number,
    failureKind: ChatGptBrowserSessionFailureKind,
    error: ChatGptWebAdapterError,
  ) => void | Promise<void>,
  limit = CHATGPT_BROWSER_SESSION_RECOVERY_LIMIT,
): Promise<string> {
  let lastError: ChatGptWebAdapterError | undefined;
  for (let attempt = 0; attempt <= limit; attempt += 1) {
    const attemptTurn = attempt === 0
      ? turn
      : { ...turn, traceId: `${turn.traceId}-session-r${attempt}` };
    try {
      return await runAttempt(attemptTurn);
    } catch (error) {
      const failureKind = classifyChatGptBrowserSessionFailure(error);
      if (!failureKind || !(error instanceof ChatGptWebAdapterError) || turn.abortSignal?.aborted) throw error;
      lastError = error;
      if (attempt >= limit) {
        throw new ChatGptWebAdapterError(
          `ChatGPT browser session recovery remained unsuccessful after ${attempt + 1} completed BrowserTurns`
          + ` (trace=${turn.traceId}, failureKind=${failureKind}, lastCode=${error.code})`,
          {
            status: error.status,
            errorType: "server_error",
            code: "chatgpt_browser_session_recovery_exhausted",
            retryable: false,
            metadata: {
              ...(error.metadata ?? {}),
              traceId: turn.traceId,
              browserTurnId: attemptTurn.traceId,
              failureKind,
              sessionRecoveryAttempts: attempt,
              completedBrowserTurns: attempt + 1,
              lastFailureCode: error.code,
            },
          },
        );
      }
      await onRecovery(attempt + 1, failureKind, error);
    }
  }
  throw lastError ?? new Error("ChatGPT browser session recovery loop exited unexpectedly");
}

export type ChatGptBrowserRecoveryStrategy = "isolated_browser_turn" | "shared_session_reset";

export function selectChatGptBrowserRecoveryStrategy(
  failureKind: ChatGptBrowserSessionFailureKind,
  concurrentBrowserTurnCount: number,
): ChatGptBrowserRecoveryStrategy {
  // Never replace the shared authenticated browser session underneath an unrelated turn. The
  // bounded recovery loop already creates a fresh isolated BrowserTurn for the failed request.
  // An exclusive turn keeps the established v2 instance-reset behavior for both supported kinds.
  if (concurrentBrowserTurnCount > 0) {
    return "isolated_browser_turn";
  }
  return "shared_session_reset";
}

export const CHATGPT_BROWSER_READINESS_STATES = [
  "browser_ready",
  "page_ready",
  "auth_ready",
  "model_selector_ready",
  "turn_ready",
] as const;

export type ChatGptBrowserReadinessState = typeof CHATGPT_BROWSER_READINESS_STATES[number];

export class ChatGptBrowserTurnReadiness {
  private stateIndex = -1;

  constructor(
    readonly traceId: string,
    private readonly onTransition?: (
      state: ChatGptBrowserReadinessState,
      snapshot: Readonly<Record<ChatGptBrowserReadinessState, boolean>>,
    ) => void,
  ) {}

  transition(state: ChatGptBrowserReadinessState): void {
    const nextIndex = CHATGPT_BROWSER_READINESS_STATES.indexOf(state);
    if (nextIndex !== this.stateIndex + 1) {
      throw new Error(
        `ChatGPT browser readiness transition was out of order`
        + ` (trace=${this.traceId}; current=${this.current ?? "created"}; next=${state})`,
      );
    }
    this.stateIndex = nextIndex;
    this.onTransition?.(state, this.snapshot());
  }

  get current(): ChatGptBrowserReadinessState | undefined {
    return CHATGPT_BROWSER_READINESS_STATES[this.stateIndex];
  }

  snapshot(): Readonly<Record<ChatGptBrowserReadinessState, boolean>> {
    return Object.freeze(Object.fromEntries(
      CHATGPT_BROWSER_READINESS_STATES.map((state, index) => [state, index <= this.stateIndex]),
    ) as Record<ChatGptBrowserReadinessState, boolean>);
  }

  assertTurnReady(): void {
    if (this.current !== "turn_ready") {
      throw new Error(
        `ChatGPT browser turn cannot submit before transport readiness`
        + ` (trace=${this.traceId}; current=${this.current ?? "created"})`,
      );
    }
  }
}

export interface ChatGptVisibleTraceBlock {
  kind: "answer" | "commentary" | "status";
  text: string;
  key?: string;
  complete?: boolean;
  uiControl?: boolean;
}

export interface ChatGptVisibleTraceEvent {
  kind: "reasoning" | "commentary";
  text: string;
  continuation?: boolean;
}

interface ChatGptResponseDomSnapshot {
  responsePresent: boolean;
  visibleText: string;
  protocolText: string;
  toolFrameProtected: boolean;
  toolFramePresentation?: {
    reason: string;
    rendererCount: number;
    codeBlockCount?: number;
    codeTextChars?: number;
    outsideTextChars?: number;
    jsonError?: { kind: string; character: string; position?: number };
  };
  fullHtml: string;
  markdownSegments: ChatGptMarkdownSegment[];
  completionActionVisible: boolean;
  traceBlocks: ChatGptVisibleTraceBlock[];
}

const absentResponseDomSnapshot = (): ChatGptResponseDomSnapshot => ({
  responsePresent: false,
  visibleText: "",
  protocolText: "",
  toolFrameProtected: false,
  fullHtml: "",
  markdownSegments: [],
  completionActionVisible: false,
  traceBlocks: [],
});

/** Convert the public ChatGPT turn DOM into append-only Codex reasoning summaries. */
export class ChatGptVisibleTraceTracker {
  private readonly emittedTrace = new Map<string, string>();
  private readonly traceCandidates = new Map<string, { text: string; changedAt: number }>();

  constructor(private readonly traceStabilityMs = 250) {}

  observe(blocks: ChatGptVisibleTraceBlock[], completionActionVisible: boolean, now = Date.now()): ChatGptVisibleTraceEvent[] {
    const output: ChatGptVisibleTraceEvent[] = [];
    let statusSlot = 0;
    let commentarySlot = 0;
    for (const block of blocks) {
      // Final-answer roots are carried by ChatGptMarkdownBuffer. Only Markdown roots inside
      // ChatGPT's streaming-status container are explicit intermediate commentary.
      if (block.kind === "answer") continue;
      const index = block.kind === "status" ? statusSlot++ : commentarySlot++;
      const slot = block.key ? `${block.kind}:${block.key}` : `${block.kind}:${index}`;
      const stripped = block.text
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map(line => line.replace(/[\t ]+/g, " ").trim())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      const text = block.kind === "status" ? stripped.replace(/\s+/g, " ") : stripped;
      if (!text) continue;
      let candidate = this.traceCandidates.get(slot);
      if (!candidate || candidate.text !== text) {
        candidate = { text, changedAt: now };
        this.traceCandidates.set(slot, candidate);
        if (!completionActionVisible && this.traceStabilityMs > 0) continue;
      }
      // A commentary Markdown root remains mutable until ChatGPT appends the next reasoning item.
      // Emitting it earlier lets a tool-status boundary split one semantic paragraph into multiple
      // Codex messages. The next anchored item (or final completion evidence) is the stable boundary.
      if (block.kind === "commentary" && block.complete === false && !completionActionVisible) continue;
      if (!completionActionVisible && now - candidate.changedAt < this.traceStabilityMs) continue;

      const previous = this.emittedTrace.get(slot);
      if (previous === text) continue;
      this.emittedTrace.set(slot, text);
      const kind = block.kind === "commentary" ? "commentary" : "reasoning";

      if (previous && text.startsWith(previous)) {
        output.push({ kind, text: text.slice(previous.length), continuation: true });
      } else {
        output.push({ kind, text });
      }
    }
    return output;
  }
}

export function isChatGptTraceControl(block: ChatGptVisibleTraceBlock): boolean {
  if (block.kind !== "status") return false;
  const text = block.text.replace(/\s+/g, " ").trim();
  return block.uiControl === true || text === "Answer now" || text === "Thinking";
}

export function redactChatGptUiDiagnostic(value: string): string {
  return value
    .replace(/<codex_context_json>[\s\S]*?<\/codex_context_json>/gi, "<codex_context_json>[redacted]</codex_context_json>")
    .replace(/\b(turn|binding|call)_[A-Za-z0-9_-]{12,}\b/g, "$1_[redacted]");
}

function promptMismatchDiagnostic(mismatch: ChatGptPromptIntegrityMismatch): Record<string, unknown> {
  return {
    generationComplete: false,
    expectedChars: mismatch.charLength,
    actualChars: mismatch.actualCharLength,
    expectedUtf8Bytes: mismatch.byteLength,
    actualUtf8Bytes: mismatch.actualByteLength,
    expectedSha256: mismatch.sha256,
    actualSha256: mismatch.actualSha256,
    firstMismatchIndex: mismatch.firstMismatchIndex,
    commonSuffixChars: mismatch.commonSuffixChars,
    // Persist a bounded window for transport forensics. Codex context and relay handles are redacted.
    expectedWindow: redactChatGptUiDiagnostic(mismatch.expectedWindow),
    actualWindow: redactChatGptUiDiagnostic(mismatch.actualWindow),
  };
}

interface ChatGptOutboundRequestEvidence {
  endpoint: string;
  bodyBytes: number;
  bodySha256: string;
  composerTextExactJsonValue: boolean;
  exactTransportFiles: string[];
  contextEvidence?: ReturnType<typeof outboundContextEvidence>;
}

// Diagnostic only: never use a context-only match to authorize sending, retrying or completion.
// Outer paragraph serialization can differ even when the compact context JSON is byte-identical.
// Retain only hashes/lengths and bounded message/part indices, never task text or arbitrary keys.
function outboundContextEvidence(parsed: unknown, plan: ChatGptLosslessTransportPlan) {
  const inspectContext = (text: string): {
    openMarkerPresent: boolean; closeMarkerPresent: boolean;
    status: "opening_marker_missing" | "closing_marker_missing" | "marker_layout_unrecognized"
      | "invalid_json" | "non_object_json" | "valid_object";
    chars?: number; sha256?: string; value?: string;
  } => {
    const markers = { openMarkerPresent: text.includes("<codex_context_json>"),
      closeMarkerPresent: text.includes("</codex_context_json>") };
    const start = /(?:^|\n)<codex_context_json>\r?\n/.exec(text);
    if (!start) return { ...markers, status: markers.openMarkerPresent
      ? "marker_layout_unrecognized" : "opening_marker_missing" };
    const end = text.lastIndexOf("\n</codex_context_json>");
    if (end < start.index + start[0].length) return { ...markers, status: markers.closeMarkerPresent
      ? "marker_layout_unrecognized" : "closing_marker_missing" };
    // Trim only outside the serialized JSON; do not normalize or reserialize its contents.
    const value = text.slice(start.index + start[0].length, end).trim();
    const shape = { ...markers, chars: value.length,
      sha256: createHash("sha256").update(value).digest("hex") };
    try {
      const decoded: unknown = JSON.parse(value);
      if (!decoded || typeof decoded !== "object") return { ...shape, status: "non_object_json" };
    // Never persist parser messages: runtimes may include task text in them.
    } catch { return { ...shape, status: "invalid_json" }; }
    return { ...shape, status: "valid_object", value };
  };
  const expected = plan.tier === "direct" ? inspectContext(plan.composerText).value : undefined;
  const candidates: Array<{
    messageIndex: number; partIndex: number; chars: number; sha256: string;
    exactComposerText: boolean; contextComplete: boolean; contextChars?: number;
    contextSha256?: string; exactSourceContext: boolean;
    contextInspection: Omit<ReturnType<typeof inspectContext>, "value">;
  }> = [];
  const result = { applicable: expected !== undefined, layoutObserved: false, truncated: false,
    ...(expected !== undefined ? { sourceContextChars: expected.length,
      sourceContextSha256: createHash("sha256").update(expected).digest("hex") } : {}), candidates };
  if (expected === undefined || !parsed || typeof parsed !== "object") return result;
  const messages = (parsed as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return result;
  result.layoutObserved = true;
  result.truncated = messages.length > 32;
  for (let messageIndex = 0; messageIndex < Math.min(messages.length, 32); messageIndex++) {
    const parts = messages[messageIndex]?.content?.parts;
    if (!Array.isArray(parts)) continue;
    if (parts.length > 16) result.truncated = true;
    for (let partIndex = 0; partIndex < Math.min(parts.length, 16); partIndex++) {
      const text = parts[partIndex];
      if (typeof text !== "string" || (!text.includes("<codex_context_json>")
        && !text.startsWith("Act as the model backend for the Codex task encoded below."))) continue;
      if (candidates.length >= 8) { result.truncated = true; return result; }
      const { value: actual, ...contextInspection } = inspectContext(text);
      candidates.push({ messageIndex, partIndex, chars: text.length,
        sha256: createHash("sha256").update(text).digest("hex"),
        exactComposerText: text === plan.composerText, contextComplete: actual !== undefined,
        contextInspection,
        ...(actual !== undefined ? { contextChars: actual.length,
          contextSha256: createHash("sha256").update(actual).digest("hex") } : {}),
        exactSourceContext: actual !== undefined && actual === expected });
    }
  }
  return result;
}

function jsonContainsExactString(value: unknown, expected: string): boolean {
  if (value === expected) return true;
  if (Array.isArray(value)) return value.some(item => jsonContainsExactString(item, expected));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>)
      .some(item => jsonContainsExactString(item, expected));
  }
  return false;
}

export function outboundRequestEvidence(
  request: Request,
  plan: ChatGptLosslessTransportPlan,
): ChatGptOutboundRequestEvidence | undefined {
  if (request.method() !== "POST") return undefined;
  let url: URL;
  try { url = new URL(request.url()); } catch { return undefined; }
  if (
    url.hostname !== "chatgpt.com"
    && !url.hostname.endsWith(".chatgpt.com")
    && !url.hostname.endsWith(".openai.com")
    && !url.hostname.endsWith(".oaiusercontent.com")
  ) return undefined;
  const body = request.postDataBuffer();
  if (!body || body.length === 0) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { parsed = undefined; }
  const contextEvidence = ["/backend-api/conversation", "/backend-api/f/conversation",
    "/backend-api/f/conversation/prepare"].includes(url.pathname)
    ? outboundContextEvidence(parsed, plan) : undefined;
  return {
    endpoint: url.pathname,
    bodyBytes: body.length,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    composerTextExactJsonValue: jsonContainsExactString(parsed, plan.composerText),
    exactTransportFiles: plan.files
      .filter(file => body.indexOf(file.buffer) >= 0)
      .map(file => file.name),
    ...(contextEvidence ? { contextEvidence } : {}),
  };
}

const CHATGPT_BROWSER_DIAGNOSTIC_TRACE_LIMIT = 10;

export function browserDiagnosticCheckpoint(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return safe || "checkpoint";
}

function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* Windows ACLs are managed by the installer. */ }
}

function pruneBrowserDiagnostics(root: string): void {
  const traces = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[A-Za-z0-9_-]{6,128}$/.test(entry.name))
    .map(entry => {
      const path = join(root, entry.name);
      return { path, modifiedAt: statSync(path).mtimeMs };
    })
    .sort((left, right) => right.modifiedAt - left.modifiedAt);
  for (const trace of traces.slice(CHATGPT_BROWSER_DIAGNOSTIC_TRACE_LIMIT)) {
    rmSync(trace.path, { recursive: true, force: true });
  }
}

export async function captureFailureAccessibilityTree(page: Page): Promise<unknown> {
  const session = await page.context().newCDPSession(page);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      session.send("Accessibility.getFullAXTree"),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Accessibility tree capture timed out after 3000ms")), 3_000);
      }),
    ]);
    const relevantRoles = new Set([
      "alert",
      "article",
      "button",
      "group",
      "heading",
      "progressbar",
      "status",
      "textbox",
    ]);
    const nodes = result.nodes.filter(node => node.ignored !== true);
    const byId = new Map(nodes.map(node => [node.nodeId, node]));
    const selected = new Set<string>();
    // A long submitted prompt can fill the AX tail and evict an earlier error.
    // Keep bounded alert ownership/control evidence before filling the usual tail.
    // This is diagnostic evidence only, never authority to classify or retry a turn.
    const alerts = nodes.filter(node => node.role?.value === "alert" || node.role?.value === "alertdialog")
      .slice(-100);
    const retainContext = (id: string): boolean => {
      if (!byId.has(id) || selected.has(id) || selected.size >= 300) return false;
      selected.add(id);
      return true;
    };
    for (const alert of alerts) retainContext(alert.nodeId);
    for (const alert of alerts) {
      let parentId = alert.parentId;
      for (let depth = 0; parentId && depth < 8; depth++) {
        retainContext(parentId);
        parentId = byId.get(parentId)?.parentId;
      }
      const pending = (alert.childIds ?? []).slice(0, 64).map(id => ({ id, depth: 0 }));
      const visited = new Set<string>([alert.nodeId]);
      for (let index = 0; index < pending.length && index < 300 && selected.size < 300; index++) {
        const item = pending[index]!;
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        retainContext(item.id);
        if (item.depth < 8 && pending.length < 300) {
          pending.push(...(byId.get(item.id)?.childIds ?? []).slice(0, 300 - pending.length)
            .map(id => ({ id, depth: item.depth + 1 })));
        }
      }
    }
    for (let index = nodes.length - 1; index >= 0 && selected.size < 400; index--) {
      const node = nodes[index]!;
      if (relevantRoles.has(String(node.role?.value ?? ""))
        || (typeof node.name?.value === "string" && node.name.value.length > 0)) selected.add(node.nodeId);
    }
    return nodes.filter(node => selected.has(node.nodeId)).map(node => {
        const role = typeof node.role?.value === "string" ? node.role.value : null;
        const name = typeof node.name?.value === "string" ? node.name.value : "";
        const properties = Object.fromEntries((node.properties ?? [])
          .filter(property => ["busy", "disabled", "editable", "expanded", "live", "settable"].includes(property.name))
          .map(property => [property.name, property.value?.value ?? null]));
        return {
          nodeId: node.nodeId,
          parentId: node.parentId ?? null,
          backendDOMNodeId: node.backendDOMNodeId ?? null,
          role,
          nameChars: name.length,
          name: redactChatGptUiDiagnostic(name).slice(0, 300),
          childCount: node.childIds?.length ?? 0,
          properties,
        };
      });
  } finally {
    if (timer) clearTimeout(timer);
    await session.detach().catch(() => {});
  }
}

async function captureFailureResponseDom(page: Page, structureOnly = false): Promise<unknown> {
  return page.evaluate(({
    assistantSelector,
    completionActionSelector,
    composerSelector,
    stopButtonSelector,
    structureOnly,
  }) => {
    const visible = (element: Element): boolean => {
      const candidate = element as HTMLElement;
      const style = getComputedStyle(candidate);
      const rect = candidate.getBoundingClientRect();
      return style.display !== "none"
        && style.visibility !== "hidden"
        && style.opacity !== "0"
        && rect.width > 0
        && rect.height > 0;
    };
    const describe = (element: Element) => {
      const candidate = element as HTMLElement;
      const text = (candidate.innerText || candidate.textContent || "").trim();
      return {
        tag: candidate.tagName.toLowerCase(),
        role: candidate.getAttribute("role"),
        testId: candidate.getAttribute("data-testid"),
        ariaLabel: candidate.getAttribute("aria-label"),
        ariaBusy: candidate.getAttribute("aria-busy"),
        dataState: candidate.getAttribute("data-state"),
        dataTurn: candidate.getAttribute("data-turn"),
        authorRole: candidate.getAttribute("data-message-author-role"),
        streamingStatus: candidate.getAttribute("data-streaming-response-status"),
        classNames: [...candidate.classList].slice(0, 16),
        visible: visible(candidate),
        textChars: text.length,
        text: text.slice(0, 300),
        htmlChars: candidate.innerHTML.length,
        childCount: candidate.children.length,
      };
    };
    const assistants = [...document.querySelectorAll(assistantSelector)].filter(visible);
    const composers = [...document.querySelectorAll(composerSelector)].filter(visible);
    // A selector miss must remain diagnosable without capturing unmatched message content.
    // These are marker names only: never persist their values, IDs, text, URLs, or HTML.
    const structuralMarkers = [
      "data-turn-key", "data-chatgpt-conversation-selection-target",
      "data-chatgpt-search-message-ids", "data-chatgpt-selection-message-id",
      "data-content-search-turn-key", "data-content-search-unit-key",
      "data-user-message-bubble", "data-markdown-text-style",
      "data-message-author-role", "data-streaming-response-status",
    ];
    const structuralTags = new Set([
      "main", "section", "article", "aside", "div", "span", "p", "pre", "code",
      "ol", "ul", "li", "table", "tbody", "tr", "td", "th",
      "blockquote", "h1", "h2", "h3", "h4", "h5", "h6",
    ]);
    const describeStructure = (element: Element) => {
      const tag = element.tagName.toLowerCase();
      const authorRole = element.getAttribute("data-message-author-role");
      return {
        tag: structuralTags.has(tag) ? tag : "other",
        markers: structuralMarkers.filter(name => element.hasAttribute(name)),
        authorRole: authorRole === "assistant" || authorRole === "user" ? authorRole : null,
        legacyTurn: element.getAttribute("data-testid")?.startsWith("conversation-turn-") ?? false,
        uiAlert: ["alert", "alertdialog"].includes(element.getAttribute("role") ?? ""),
        markdownClass: element.classList.contains("markdown"),
        textChars: element.textContent?.length ?? 0,
        childCount: element.children.length,
      };
    };
    const unmatchedStructure = assistants.length === 0 ? (() => {
      const selector = [...structuralMarkers.map(name => `[${name}]`), ".markdown", "article", "p", "pre", "code"].join(", ");
      const excluded = `${composerSelector}, [contenteditable="true"], textarea, input, [role="textbox"]`;
      const candidates = [...document.querySelectorAll(`main :is(${selector})`)]
        .filter(element => visible(element) && !element.closest(excluded));
      // An error may be a sibling of the absent assistant, or a global overlay.
      // Capture anonymous ownership, not an inferred current-turn error or retry permission.
      const alerts = [...document.querySelectorAll('[role="alert"], [role="alertdialog"]')]
        .filter(element => visible(element) && !element.closest(excluded));
      const priority = new Set(alerts.slice(-16));
      const allCandidates = [...new Set([...candidates, ...alerts])];
      const selected = [...allCandidates.filter(element => !priority.has(element))
        .slice(-(96 - priority.size)), ...priority];
      return {
        candidateCount: allCandidates.length,
        truncated: allCandidates.length > 96,
        nodes: selected.map(element => {
          const ancestors = [];
          let parent = element.parentElement;
          while (parent && ancestors.length < 8) {
            ancestors.push(describeStructure(parent));
            if (parent.tagName.toLowerCase() === "main") break;
            parent = parent.parentElement;
          }
          // Eight nearby ancestors can miss the ownership boundaries of deeply
          // nested public progress. Record booleans only, never marker values or
          // text. This diagnostic is not evidence for admitting an answer/tool.
          const turn = element.closest("[data-turn-key]");
          const unit = element.closest("[data-chatgpt-search-message-ids]");
          return {
            ...describeStructure(element), ancestors,
            ancestorSampleTruncated: Boolean(parent && ancestors.at(-1)?.tag !== "main"),
            ownership: {
              conversationRootPresent: Boolean(element.closest("[data-chatgpt-conversation-selection-target]")),
              keyedTurnPresent: Boolean(turn),
              keyedTurnInConversation: turn
                ? Boolean(turn.closest("[data-chatgpt-conversation-selection-target]")) : null,
              messageUnitPresent: Boolean(unit),
              messageUnitInKeyedTurn: unit ? Boolean(turn && unit.closest("[data-turn-key]") === turn) : null,
              insideUserBubble: Boolean(element.closest("[data-user-message-bubble]")),
              messageUnitContainsUserBubble: unit ? Boolean(unit.querySelector("[data-user-message-bubble]")) : null,
              insideStreamingStatus: Boolean(element.closest("[data-streaming-response-status]")),
            },
          };
        }),
      };
    })() : null;
    if (structureOnly) {
      // Mid-turn probes must never include failure text, URLs, AX names, or attribute values.
      // Translated stop labels are diagnostic candidates only, not new completion evidence.
      const stopCandidates = [...document.querySelectorAll(
        `${stopButtonSelector}, button[aria-label="停止"], button[aria-label="停止生成"], button[aria-label="Stop generating"]`,
      )].filter(visible);
      return {
        assistantCount: assistants.length,
        unmatchedStructure,
        stopSelectorVisibleCount: stopCandidates.filter(element => element.matches(stopButtonSelector)).length,
        stopCandidateCount: stopCandidates.length,
        stopCandidatesTruncated: stopCandidates.length > 16,
        stopCandidates: stopCandidates.slice(-16).map(element => {
          const ancestors = [];
          let parent = element.parentElement;
          while (parent && ancestors.length < 8) {
            ancestors.push(describeStructure(parent));
            if (parent.tagName.toLowerCase() === "main") break;
            parent = parent.parentElement;
          }
          return { ...describeStructure(element), legacyStop: element.matches(stopButtonSelector), ancestors };
        }),
      };
    }
    const responseDescendantSelector = [
      ".markdown",
      "[data-streaming-response-status]",
      "button",
      "[role]",
      "[aria-label]",
      "[data-testid]",
    ].join(", ");
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      visibilityState: document.visibilityState,
      bodyTextChars: document.body?.innerText.length ?? 0,
      composer: composers.map(element => ({
        ...describe(element),
        contentChars: element.textContent?.length ?? 0,
      })),
      stopButtons: [...document.querySelectorAll(stopButtonSelector)].map(describe),
      sendButtons: [...document.querySelectorAll('[data-testid="send-button"]')].map(describe),
      completionActions: [...document.querySelectorAll(completionActionSelector)].map(describe),
      assistantCount: assistants.length,
      unmatchedStructure,
      assistants: assistants.slice(-4).map((root, index) => ({
        index: assistants.length - Math.min(assistants.length, 4) + index,
        root: describe(root),
        directChildren: [...root.children].slice(0, 80).map(describe),
        descendants: [...root.querySelectorAll(responseDescendantSelector)].slice(-160).map(describe),
      })),
    };
  }, {
    assistantSelector: CHATGPT_ASSISTANT_TURN_SELECTOR,
    completionActionSelector: CHATGPT_COMPLETION_ACTION_SELECTOR,
    composerSelector: CHATGPT_COMPOSER_SELECTOR,
    stopButtonSelector: CHATGPT_STOP_BUTTON_SELECTOR,
    structureOnly,
  });
}

class ChatGptBrowserDiagnostics {
  private readonly root = join(getConfigDir(), "diagnostics", "browser-turns");
  private readonly directory: string;
  private sequence = 0;
  private initialized = false;

  constructor(private readonly traceId: string) {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(traceId)) {
      throw new Error("ChatGPT browser diagnostic trace id is invalid");
    }
    this.directory = join(this.root, `${traceId}-${randomUUID().slice(0, 8)}`);
  }

  private initialize(): void {
    if (this.initialized) return;
    privateDirectory(this.root);
    privateDirectory(this.directory);
    pruneBrowserDiagnostics(this.root);
    this.initialized = true;
  }

  record(checkpoint: string, details: Record<string, unknown>): void {
    try {
      this.initialize();
      const sequence = String(++this.sequence).padStart(2, "0");
      const stem = `${sequence}-${browserDiagnosticCheckpoint(checkpoint)}`;
      atomicWriteFile(join(this.directory, `${stem}.json`), `${JSON.stringify({
        version: 1,
        capturedAt: new Date().toISOString(),
        traceId: this.traceId,
        checkpoint,
        ...details,
      }, null, 2)}\n`);
      console.info(`[chatgpt-web] browser diagnostic trace=${this.traceId} checkpoint=${stem} path=${this.directory}`);
    } catch (captureError) {
      console.warn(
        `[chatgpt-web] browser diagnostic record failed trace=${this.traceId}`
        + ` checkpoint=${browserDiagnosticCheckpoint(checkpoint)}:`
        + ` ${captureError instanceof Error ? captureError.message : String(captureError)}`,
      );
    }
  }

  async capture(page: Page, checkpoint: string, error?: unknown): Promise<void> {
    try {
      this.initialize();
      const sequence = String(++this.sequence).padStart(2, "0");
      const stem = `${sequence}-${browserDiagnosticCheckpoint(checkpoint)}`;
      const deepFailureCapture = error === undefined
        ? Promise.resolve(undefined)
        : Promise.all([
          captureFailureResponseDom(page).catch(captureError => ({
            captureError: captureError instanceof Error ? captureError.message : String(captureError),
          })),
          captureFailureAccessibilityTree(page).catch(captureError => ({
            captureError: captureError instanceof Error ? captureError.message : String(captureError),
          })),
        ]).then(([responseDom, accessibilityTree]) => ({ responseDom, accessibilityTree }));
      const [screenshotResult, state, failure] = await Promise.all([
        page.screenshot({ animations: "disabled", caret: "hide", timeout: 5_000, type: "png" })
          .then(bytes => ({ bytes, error: undefined }))
          .catch(screenshotError => ({
            bytes: undefined,
            error: screenshotError instanceof Error ? screenshotError.message : String(screenshotError),
          })),
        page.evaluate(({
          composerSelector,
          effortControlSelector,
          effortItemSelector,
          effortSliderSelector,
          assistantTurnSelector,
        }) => {
          const visible = (element: Element): boolean => {
            const candidate = element as HTMLElement;
            const style = getComputedStyle(candidate);
            const rect = candidate.getBoundingClientRect();
            return style.display !== "none"
              && style.visibility !== "hidden"
              && style.opacity !== "0"
              && rect.width > 0
              && rect.height > 0;
          };

          const boundedText = (element: Element): string => (
            ((element as HTMLElement).innerText || element.textContent || "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 1_000)
          );
          const rows = (selector: string, limit = 40) => [...document.querySelectorAll(selector)]
            .filter(visible)
            .slice(-limit)
            .map(element => ({
              tag: element.tagName.toLowerCase(),
              role: element.getAttribute("role"),
              testId: element.getAttribute("data-testid"),
              ariaExpanded: element.getAttribute("aria-expanded"),
              ariaChecked: element.getAttribute("aria-checked"),
              ariaSelected: element.getAttribute("aria-selected"),
              ariaLabel: element.getAttribute("aria-label"),
              ariaValueMin: element.getAttribute("aria-valuemin"),
              ariaValueMax: element.getAttribute("aria-valuemax"),
              ariaValueNow: element.getAttribute("aria-valuenow"),
              ariaValueText: element.getAttribute("aria-valuetext"),
              dataState: element.getAttribute("data-state"),
              text: boundedText(element),
            }));
          const composers = [...document.querySelectorAll(composerSelector)].filter(visible);
          const assistantTurns = [...document.querySelectorAll(assistantTurnSelector)].filter(visible);
          return {
            url: location.href,
            title: document.title,
            surfaceId: (globalThis as typeof globalThis & { __CODEX_WEB_GPT_SURFACE_ID__?: unknown })
              .__CODEX_WEB_GPT_SURFACE_ID__ ?? null,
            bodyTextChars: document.body?.innerText.length ?? 0,
            composer: {
              visibleCount: composers.length,
              textChars: composers.map(element => (element.textContent ?? "").length),
              selectedConnectors: rows('[data-id^="plugin:"][data-keyword]', 20),
            },
            effortControls: rows(effortControlSelector, 10),
            effortItems: rows(effortItemSelector, 20),
            effortSliders: rows(effortSliderSelector, 10),
            menus: rows('[role="menu"], [role="listbox"], [data-testid="composer-intelligence-picker-content"]', 20),
            candidateButtons: rows('button, [role="button"]', 60),
            candidateMenuItems: rows('[role="menuitem"], [role="menuitemradio"]', 60),
            candidateRadios: rows('[role="radiogroup"], [role="radio"]', 40),
            connectorRows: rows('.__menu-item[tabindex="0"]', 40),
            overlays: rows('[role="dialog"], [role="alert"], [role="status"]', 30),
            turns: {
              user: document.querySelectorAll('[data-testid^="conversation-turn-"][data-message-author-role="user"]').length,
              assistant: assistantTurns.map(element => ({
                textChars: (element.textContent ?? "").length,
                htmlChars: (element as HTMLElement).innerHTML.length,
              })),
            },
          };
        }, {
          composerSelector: CHATGPT_COMPOSER_SELECTOR,
          effortControlSelector: CHATGPT_REASONING_CONTROL_SELECTOR,
          effortItemSelector: CHATGPT_EFFORT_ITEM_SELECTOR,
          effortSliderSelector: CHATGPT_EFFORT_SLIDER_SELECTOR,
          assistantTurnSelector: CHATGPT_ASSISTANT_TURN_SELECTOR,
        }),
        deepFailureCapture,
      ]);
      const capturedAt = new Date().toISOString();
      const domFingerprint = createHash("sha256").update(JSON.stringify(state)).digest("hex");
      if (screenshotResult.bytes) atomicWriteFile(join(this.directory, `${stem}.png`), screenshotResult.bytes);
      atomicWriteFile(join(this.directory, `${stem}.json`), `${JSON.stringify({
        version: 1,
        capturedAt,
        traceId: this.traceId,
        checkpoint,
        ...(error !== undefined ? {
          error: redactChatGptUiDiagnostic(error instanceof Error ? error.message : String(error)),
        } : {}),
        ...(failure !== undefined ? { failure } : {}),
        ...(screenshotResult.error ? { screenshotError: redactChatGptUiDiagnostic(screenshotResult.error) } : {}),
        domFingerprint,
        state,
      }, null, 2)}\n`);
      console.info(`[chatgpt-web] browser diagnostic trace=${this.traceId} checkpoint=${stem} path=${this.directory}`);
    } catch (captureError) {
      console.warn(
        `[chatgpt-web] browser diagnostic capture failed trace=${this.traceId}`
        + ` checkpoint=${browserDiagnosticCheckpoint(checkpoint)}:`
        + ` ${captureError instanceof Error ? captureError.message : String(captureError)}`,
      );
    }
  }
}

export function resolveBrowserConfig(provider: CodexProviderConfig): ResolvedBrowserConfig {
  const configured = provider.chatgptWeb ?? {};
  const browserHost = configured.browserHost ?? "managed-chrome";
  const browserHostDescriptorPath = configured.browserHostDescriptorPath?.trim();
  const turnTimeoutMs = configured.turnTimeoutMs;
  if (browserHost === "launcher" && !browserHostDescriptorPath) {
    throw new Error("Launcher browser host requires chatgptWeb.browserHostDescriptorPath");
  }
  if (turnTimeoutMs !== undefined
    && (!Number.isFinite(turnTimeoutMs) || turnTimeoutMs <= 0)) {
    throw new Error("ChatGPT Web turnTimeoutMs must be a positive finite number");
  }
  return {
    appName: configured.appName?.trim() || "Codex Native",
    browserHost,
    ...(browserHostDescriptorPath ? { browserHostDescriptorPath: resolve(expandUserPath(browserHostDescriptorPath)) } : {}),
    storageStatePath: resolve(expandUserPath(configured.storageStatePath?.trim() || join(getConfigDir(), "browser", "storage-state.json"))),
    chromeExecutablePath: resolve(expandUserPath(configured.chromeExecutablePath?.trim() || defaultChromeExecutable())),
    ...(turnTimeoutMs !== undefined ? { turnTimeoutMs } : {}),
    headed: configured.headed !== false,
    autoApproveToolCalls: configured.autoApproveToolCalls === true,
  };
}

const imageExtensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

export function chatGptImageFilePayloads(images: ChatGptWebPromptImage[]): ChatGptPromptFilePayload[] {
  if (images.length > CHATGPT_MAX_INPUT_IMAGES) {
    throw new Error(`ChatGPT web accepts at most ${CHATGPT_MAX_INPUT_IMAGES} input images per Codex turn`);
  }
  let totalBytes = 0;
  return images.map(image => {
    const parsed = parseDataUrl(image.imageUrl);
    if (!parsed) throw new Error(`ChatGPT web input image ${image.ref} must be an inline base64 data URL`);
    const extension = imageExtensions.get(parsed.mediaType.toLowerCase());
    if (!extension) throw new Error(`ChatGPT web input image ${image.ref} has unsupported media type: ${parsed.mediaType}`);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(parsed.base64) || parsed.base64.length % 4 !== 0) {
      throw new Error(`ChatGPT web input image ${image.ref} contains invalid base64 data`);
    }
    const buffer = Buffer.from(parsed.base64, "base64");
    if (buffer.length === 0) throw new Error(`ChatGPT web input image ${image.ref} is empty`);
    if (buffer.length > 20_000_000) throw new Error(`ChatGPT web input image ${image.ref} exceeds 20 MB`);
    totalBytes += buffer.length;
    if (totalBytes > 50_000_000) throw new Error("ChatGPT web input images exceed the 50 MB per-turn limit");
    return {
      name: `${image.ref}.${extension}`,
      mimeType: parsed.mediaType.toLowerCase(),
      buffer,
      kind: "input-image" as const,
    };
  });
}

export function chatGptPromptFilePayloads(
  prompt: CompiledChatGptWebPrompt,
  transportFiles: readonly ChatGptPromptFilePayload[] = [],
): ChatGptPromptFilePayload[] {
  const files = [...transportFiles, ...chatGptImageFilePayloads(prompt.images)];
  if (files.length > CHATGPT_MAX_INPUT_IMAGES) {
    throw new Error(
      `ChatGPT web accepts at most ${CHATGPT_MAX_INPUT_IMAGES} total prompt attachments per Codex turn`
      + ` (transportFiles=${transportFiles.length}, images=${prompt.images.length})`,
    );
  }
  return files;
}

export class ChatGptBrowserWorker {
  static forProvider(provider: CodexProviderConfig): ChatGptBrowserWorker {
    if (workersClosePromise) {
      throw new ChatGptWebAdapterError("ChatGPT browser worker shutdown has begun; replacement is not allowed", {
        status: 503,
        errorType: "server_error",
        code: "chatgpt_browser_workers_shutdown",
        retryable: false,
        metadata: { phase: "browser_admission" },
      });
    }
    const config = resolveBrowserConfig(provider);
    const key = JSON.stringify(config);
    let worker = workers.get(key);
    if (!worker) {
      worker = new ChatGptBrowserWorker(config);
      workers.set(key, worker);
    }
    return worker;
  }

  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private managedBrowserReady?: Promise<{ browser: Browser; context: BrowserContext }>;
  private launcherHelper?: LauncherBrowserHelperClient;
  private launcherTurnEndFailure?: ChatGptWebAdapterError;
  private verificationTail: Promise<void> = Promise.resolve();
  private readonly activeRuns = new Map<string, Promise<string>>();
  private closeState?: {
    status: "closing" | "closed" | "failed";
    promise: Promise<void>;
    error?: unknown;
  };

  private constructor(private readonly config: ResolvedBrowserConfig) {}

  run(turn: BrowserTurn): Promise<string> {
    try { this.assertOpen(); } catch (error) { return Promise.reject(error); }
    if (this.launcherTurnEndFailure) return Promise.reject(this.launcherTurnEndFailure);
    if (this.activeRuns.has(turn.traceId)) {
      return Promise.reject(new Error(`Duplicate ChatGPT web browser turn: ${turn.traceId}`));
    }
    if (this.activeRuns.size >= MAX_CHATGPT_BROWSER_TABS) {
      return Promise.reject(new Error(
        `ChatGPT Web supports at most ${MAX_CHATGPT_BROWSER_TABS} simultaneous browser turns; close or finish a browser tab before starting another`,
      ));
    }
    const isLauncherBrowserHelper = this.config.browserHost === "launcher"
      && process.env.CODEX_CHATGPT_WEB_BROWSER_HELPER_PROCESS === "1";
    const useHelper = this.config.browserHost === "launcher" && !isLauncherBrowserHelper;
    if (useHelper) {
      this.launcherHelper ??= new LauncherBrowserHelperClient(this.config);
    }
    const run = Promise.resolve().then(() => runChatGptBrowserTurnWithSessionRecovery(
      turn,
      attemptTurn => {
        this.assertOpen();
        if (useHelper) return this.launcherHelper!.run(attemptTurn);
        if (isLauncherBrowserHelper) {
          return runChatGptBrowserTurnWithNodeFailoverRetry(
            attemptTurn,
            nodeAttemptTurn => runChatGptBrowserTurnWithLosslessTransportFallback(
              nodeAttemptTurn,
              transportAttemptTurn => runChatGptBrowserTurnWithEmptyResponseRetry(
                transportAttemptTurn,
                emptyAttemptTurn => this.runExclusive(emptyAttemptTurn),
                attempt => console.warn(
                  `[chatgpt-web] browser turn ${transportAttemptTurn.traceId} produced an empty response;`
                  + ` retrying in a fresh Temporary Chat attempt=${attempt}/${CHATGPT_EMPTY_RESPONSE_RETRY_LIMIT}`,
                ),
              ),
              error => console.warn(
                `[chatgpt-web] browser turn ${nodeAttemptTurn.traceId} direct request rejected as too long;`
                + ` retrying once with lossless attachment transport code=${error.code}`,
              ),
            ),
            async (attempt, error) => {
              console.warn(
                `[chatgpt-web] browser turn ${attemptTurn.traceId} node failover`
                + ` attempt=${attempt}/${CHATGPT_BROWSER_NODE_FAILOVER_LIMIT}`
                + ` code=${error.code}`,
              );
              await this.recoverNode({
                ownerTraceId: turn.traceId,
                traceId: attemptTurn.traceId,
                attempt,
                reasonCode: error.code,
              });
            },
          );
        }
        return runChatGptBrowserTurnWithNodeFailoverRetry(
          attemptTurn,
          nodeAttemptTurn => runChatGptBrowserTurnWithLosslessTransportFallback(
            nodeAttemptTurn,
            transportAttemptTurn => this.runExclusive(transportAttemptTurn),
            error => console.warn(
              `[chatgpt-web] browser turn ${nodeAttemptTurn.traceId} direct request rejected as too long;`
              + ` retrying once with lossless attachment transport code=${error.code}`,
            ),
          ),
          (attempt, error) => console.warn(
            `[chatgpt-web] browser turn ${attemptTurn.traceId} node failover`
            + ` attempt=${attempt}/${CHATGPT_BROWSER_NODE_FAILOVER_LIMIT}`
            + ` code=${error.code}`,
          ),
        );
      },
      async (attempt, failureKind, error) => {
        console.warn(`[chatgpt-web] browser session recovery v2 scheduled ${JSON.stringify({
          traceId: turn.traceId,
          attempt,
          maxAttempts: CHATGPT_BROWSER_SESSION_RECOVERY_LIMIT,
          failureKind,
          failureCode: error.code,
        })}`);
        try {
          await this.recoverSession({ traceId: turn.traceId, attempt, failureKind });
        } catch (recoveryError) {
          throw new ChatGptWebAdapterError(
            `ChatGPT browser instance reset or session health check failed`
            + ` (trace=${turn.traceId}, attempt=${attempt}, failureKind=${failureKind}): `
            + `${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
            {
              status: 503,
              errorType: "server_error",
              code: "chatgpt_browser_session_recovery_failed",
              retryable: true,
              metadata: {
                traceId: turn.traceId,
                browserTurnId: turn.traceId,
                recoveryAttempt: attempt,
                failureKind,
                originalFailureCode: error.code,
              },
            },
          );
        }
      },
    ));
    this.activeRuns.set(turn.traceId, run);
    const releaseRun = () => {
      if (this.activeRuns.get(turn.traceId) === run) this.activeRuns.delete(turn.traceId);
    };
    void run.then(releaseRun, error => {
      if (error instanceof ChatGptWebAdapterError && error.code === "chatgpt_launcher_turn_end_unconfirmed") {
        // Keep the original rejected run, including its result, until cleanup is actually settled.
        this.launcherTurnEndFailure ??= error;
        return;
      }
      releaseRun();
    });
    return run;
  }

  async recoverSession(input: {
    traceId: string;
    attempt: number;
    failureKind: LauncherBrowserSessionFailureKind;
  }): Promise<void> {
    this.assertOpen();
    const concurrentTraceIds = [...this.activeRuns.keys()].filter(traceId => traceId !== input.traceId);
    const strategy = selectChatGptBrowserRecoveryStrategy(input.failureKind, concurrentTraceIds.length);
    if (strategy === "isolated_browser_turn") {
      console.info(`[chatgpt-web] browser session recovery using isolated BrowserTurn ${JSON.stringify({
        ...input,
        strategy,
        sharedSessionReset: false,
        concurrentBrowserTurnCount: concurrentTraceIds.length,
      })}`);
      return;
    }
    if (this.config.browserHost !== "launcher") {
      const browser = this.browser;
      this.browser = undefined;
      this.context = undefined;
      this.page = undefined;
      this.managedBrowserReady = undefined;
      if (browser) await browser.close();
      console.info(`[chatgpt-web] managed browser session reset ${JSON.stringify(input)}`);
      return;
    }
    const evidence = await recoverLauncherBrowserSession(
      this.config.browserHostDescriptorPath!,
      {
        traceId: input.traceId,
        helperPid: process.pid,
        attempt: input.attempt,
        failureKind: input.failureKind,
      },
    );
    console.info(`[chatgpt-web] browser session recovery v2 ${JSON.stringify({
      ...input,
      strategy,
      ...evidence,
    })}`);
  }

  private async recoverNode(input: {
    ownerTraceId: string;
    traceId: string;
    attempt: number;
    reasonCode: string;
  }): Promise<void> {
    this.assertOpen();
    const concurrentTraceIds = [...this.activeRuns.keys()]
      .filter(traceId => traceId !== input.ownerTraceId);
    if (concurrentTraceIds.length > 0) {
      console.info(`[chatgpt-web] browser node recovery using isolated BrowserTurn ${JSON.stringify({
        traceId: input.traceId,
        attempt: input.attempt,
        reasonCode: input.reasonCode,
        strategy: "isolated_browser_turn",
        sharedBrowserNodeReset: false,
        concurrentBrowserTurnCount: concurrentTraceIds.length,
      })}`);
      return;
    }
    const evidence = await recoverLauncherBrowserNode(
      this.config.browserHostDescriptorPath!,
      {
        traceId: input.traceId,
        helperPid: process.pid,
        attempt: input.attempt,
        reasonCode: input.reasonCode,
      },
    );
    console.info(`[chatgpt-web] browser node recovery ${JSON.stringify({
      traceId: input.traceId,
      attempt: input.attempt,
      strategy: "shared_browser_node_reset",
      ...evidence,
    })}`);
  }

  verifyConnector(): Promise<string> {
    const verification = this.verificationTail.then(() => {
      this.assertOpen();
      if (this.activeRuns.size > 0) {
        throw new Error("ChatGPT connector verification requires all browser turns to finish");
      }
      return this.verifyConnectorExclusive();
    });
    this.verificationTail = verification.then(() => undefined, () => undefined);
    return verification;
  }

  verifyManualAuthReadiness(signal?: AbortSignal): Promise<ChatGptManualAuthReadiness> {
    const verification = this.verificationTail.then(() => {
      this.assertOpen();
      signal?.throwIfAborted();
      if (this.activeRuns.size > 0) {
        throw new Error("ChatGPT manual-auth readiness requires all browser turns to finish");
      }
      return this.verifyManualAuthReadinessExclusive(signal);
    });
    this.verificationTail = verification.then(() => undefined, () => undefined);
    return verification;
  }

  private assertOpen(): void {
    if (this.launcherTurnEndFailure) throw this.launcherTurnEndFailure;
    const state = this.closeState;
    if (!state) return;
    if (state.status === "failed") throw state.error;
    throw new ChatGptWebAdapterError(`ChatGPT browser worker is ${state.status}`, {
      status: 503,
      errorType: "server_error",
      code: state.status === "closed" ? "chatgpt_browser_worker_closed" : "chatgpt_browser_worker_closing",
      retryable: false,
      metadata: { phase: "browser_admission", cleanupConfirmed: state.status === "closed" },
    });
  }

  close(): Promise<void> {
    if (this.closeState) return this.closeState.promise;
    if (this.launcherTurnEndFailure) return Promise.reject(this.launcherTurnEndFailure);
    const state: NonNullable<ChatGptBrowserWorker["closeState"]> = {
      status: "closing",
      promise: Promise.resolve(),
    };
    // Publish the barrier before yielding or invoking an external close implementation.
    this.closeState = state;
    state.promise = Promise.resolve().then(async () => {
      if (this.launcherHelper) {
        const helper = this.launcherHelper;
        await helper.close();
        if (this.launcherHelper === helper) this.launcherHelper = undefined;
      }
      await Promise.allSettled([...this.activeRuns.values()]);
      await this.verificationTail;
      if (this.launcherTurnEndFailure) throw this.launcherTurnEndFailure;
      const browser = this.browser;
      // For connectOverCDP this only disconnects Playwright, not the launcher-owned process.
      // Keep the original connection and fields if that disconnect remains unconfirmed.
      if (browser) await browser.close();
      this.browser = undefined;
      this.context = undefined;
      this.page = undefined;
      this.managedBrowserReady = undefined;
    }).then(() => {
      state.status = "closed";
    }, error => {
      state.status = "failed";
      state.error = error;
      throw error;
    });
    return state.promise;
  }

  private async runStage<T>(
    traceId: string,
    stage: string,
    timeoutMs: number,
    action: (abortSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const startedAt = performance.now();
    console.info(`[chatgpt-web] browser turn ${traceId} stage=${stage} started`);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let acquisitionPromise: Promise<T> | undefined;
    try {
      const timeout = new Promise<never>((_, rejectTimeout) => {
        timer = setTimeout(() => {
          const error = new Error(`ChatGPT browser stage timed out: ${stage}`);
          // A deadline does not settle CDP acquisition. Retain the original action even if
          // it completes later; no turn/end, recovery, or new turn may overtake it.
          rejectTimeout(stage === "browser_page" && this.config.browserHost === "launcher"
            ? this.retainLauncherAcquisitionFailure(error, traceId, acquisitionPromise)
            : error);
          controller.abort();
        }, timeoutMs);
      });
      acquisitionPromise = action(controller.signal);
      const value = await Promise.race([acquisitionPromise, timeout]);
      console.info(`[chatgpt-web] browser turn ${traceId} stage=${stage} completed durationMs=${Math.round(performance.now() - startedAt)}`);
      return value;
    } catch (error) {
      console.error(`[chatgpt-web] browser turn ${traceId} stage=${stage} failed durationMs=${Math.round(performance.now() - startedAt)}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async ensurePage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    if (this.config.browserHost === "launcher") {
      const connection = await connectLauncherBrowserHost(this.config.browserHostDescriptorPath!).catch(error => {
        if (error instanceof LauncherBrowserConnectionCleanupError) {
          throw this.retainLauncherAcquisitionFailure(error);
        }
        throw error;
      });
      this.browser = connection.browser;
      this.context = connection.context;
      this.page = connection.page;
      return this.page;
    }
    if (!existsSync(this.config.storageStatePath) || !existsSync(loginVerificationMarkerPath(this.config.storageStatePath))) {
      throw new Error(`ChatGPT web login state is missing: ${this.config.storageStatePath}`);
    }
    if (!existsSync(this.config.chromeExecutablePath)) {
      throw new Error(`Configured Chrome executable does not exist: ${this.config.chromeExecutablePath}`);
    }
    this.browser = await chromium.launch({
      executablePath: this.config.chromeExecutablePath,
      headless: !this.config.headed,
    });
    this.context = await this.browser.newContext({ storageState: this.config.storageStatePath });
    this.page = await this.context.newPage();
    return this.page;
  }

  private async ensureManagedBrowser(): Promise<{ browser: Browser; context: BrowserContext }> {
    if (this.managedBrowserReady) return this.managedBrowserReady;
    const opening = (async () => {
      if (!existsSync(this.config.storageStatePath) || !existsSync(loginVerificationMarkerPath(this.config.storageStatePath))) {
        throw new Error(`ChatGPT web login state is missing: ${this.config.storageStatePath}`);
      }
      if (!existsSync(this.config.chromeExecutablePath)) {
        throw new Error(`Configured Chrome executable does not exist: ${this.config.chromeExecutablePath}`);
      }
      const browser = await chromium.launch({
        executablePath: this.config.chromeExecutablePath,
        headless: !this.config.headed,
      });
      const context = await browser.newContext({ storageState: this.config.storageStatePath });
      this.browser = browser;
      this.context = context;
      return { browser, context };
    })();
    this.managedBrowserReady = opening;
    try {
      return await opening;
    } catch (error) {
      if (this.managedBrowserReady === opening) this.managedBrowserReady = undefined;
      throw error;
    }
  }

  /**
   * A Codex turn owns one isolated Temporary Chat document. Reusing the same
   * ChatGPT SPA page can retain the previous transcript and autocomplete DOM,
   * so an @app lookup may select stale UI from the preceding turn.
   */
  private async pageForNewTurn(): Promise<Page> {
    if (this.config.browserHost === "launcher") {
      throw new Error("Launcher turns require an explicitly leased browser surface");
    }
    const { context } = await this.ensureManagedBrowser();
    return await context.newPage();
  }

  private async selectModelAndEffort(
    page: Page,
    modelId: string,
    reasoning: string | undefined,
    capabilities: ChatGptWebCapabilities,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
  ): Promise<ChatGptWebModelMode> {
    const mode = resolveChatGptWebModelMode(modelId, reasoning, capabilities);
    const selectorSupervisor = new ChatGptSemanticSelectorSupervisor({
      timeoutMs: CHATGPT_SELECTOR_READY_TIMEOUT_MS,
      onTransition: state => console.info(
        `[chatgpt-web] semantic selector state=${state} requestedModel=${mode.modelId} requestedEffort=${mode.effort}`,
      ),
    });
    selectorSupervisor.transition("WAITING_PAGE_READY");
    const locateCandidateControls = async () => {
      await throwIfChatGptSessionFailureAlert(page);
      await assertAuthenticatedChatGptWebPage(page);
      const composer = await this.activeComposer(page);
      const composerForm = composer.locator("xpath=ancestor::form[1]");
      const controls = composerForm.locator(CHATGPT_REASONING_CONTROL_SELECTOR).filter({ visible: true });
      const count = await controls.count();
      const firstSignals = count > 0
        ? await Promise.all([
          controls.first().innerText().catch(() => null),
          controls.first().getAttribute("aria-label").catch(() => null),
          controls.first().getAttribute("data-testid").catch(() => null),
        ])
        : [];
      return {
        ...(count > 0 ? { value: controls } : {}),
        progressToken: JSON.stringify({ url: page.url(), composer: true, count, firstSignals }),
      };
    };
    await selectorSupervisor.waitFor("model", locateCandidateControls, "WAITING_MODEL_CONTROL");
    await settleChatGptUi();
    await throwIfChatGptRateLimitDialog(page);
    await captureDiagnostic?.("effort-control-ready");

    // A ChatGPT account refresh can rebuild the Temporary Chat document while the diagnostic
    // snapshot is being captured. The readiness locator above is deliberately not treated as a
    // lease across that asynchronous boundary: reacquire a composer-owned control from the live
    // document, within the same bounded supervisor, before classifying or clicking anything.
    // This keeps a transient `refresh_account=true` hydration window distinct from a durable
    // provider capability gap and still fails closed if the control never returns.
    const candidateControls = await selectorSupervisor.waitFor(
      "model",
      locateCandidateControls,
      "WAITING_MODEL_CONTROL",
    );

    const readSignals = async (locator: Locator): Promise<(string | null)[]> => Promise.all([
      locator.innerText().catch(() => null),
      locator.getAttribute("aria-label").catch(() => null),
      locator.getAttribute("aria-valuetext").catch(() => null),
      locator.getAttribute("data-value").catch(() => null),
      locator.getAttribute("data-testid").catch(() => null),
    ]);
    let currentEffort: Locator | undefined;
    let currentEffortVariant: "menu" | "binary-thinking" | undefined;
    const rejectedControls: Array<{ role: string | null; signals: string[] }> = [];
    for (let index = 0; index < await candidateControls.count(); index += 1) {
      const candidate = candidateControls.nth(index);
      const signals = await readSignals(candidate);
      const binaryThinking = isChatGptBinaryThinkingToggle({
        signals,
        ariaPressed: await candidate.getAttribute("aria-pressed").catch(() => null),
        ariaHasPopup: await candidate.getAttribute("aria-haspopup").catch(() => null),
      });
      if (binaryThinking) {
        if (!chatGptBinaryThinkingToggleSupportsMode(mode)) {
          rejectedControls.push({
            role: "binary-thinking-unrepresentable",
            signals: signals.filter((value): value is string => Boolean(value)).slice(0, 5),
          });
          continue;
        }
        if (currentEffort) {
          throw new Error("ChatGPT exposed multiple semantically identified reasoning controls");
        }
        currentEffort = candidate;
        currentEffortVariant = "binary-thinking";
        continue;
      }
      const identity = classifyChatGptComposerControl({ controlSignals: signals });
      if (identity === "reasoning-effort") {
        if (currentEffort) {
          throw new Error("ChatGPT exposed multiple semantically identified reasoning controls");
        }
        currentEffort = candidate;
        currentEffortVariant = "menu";
      } else {
        rejectedControls.push({
          role: await candidate.getAttribute("role").catch(() => null),
          signals: signals.filter((value): value is string => Boolean(value)).slice(0, 5),
        });
      }
    }

    selectorSupervisor.transition("APPLYING_MODEL");
    // New ChatGPT surfaces can hide the identity until the menu is opened. Probe candidates one at
    // a time, then accept only a reasoning-labelled surface/slider or a complete semantic effort set.
    if (!currentEffort) {
      for (let index = 0; index < await candidateControls.count() && !currentEffort; index += 1) {
        const candidate = candidateControls.nth(index);
        if (isChatGptBinaryThinkingToggle({
          signals: await readSignals(candidate),
          ariaPressed: await candidate.getAttribute("aria-pressed").catch(() => null),
          ariaHasPopup: await candidate.getAttribute("aria-haspopup").catch(() => null),
        })) continue;
        if (await candidate.getAttribute("aria-expanded").catch(() => null) !== "true") await candidate.click();
        await settleChatGptUi();
        const visibleItems = page.locator(CHATGPT_EFFORT_ITEM_SELECTOR).filter({ visible: true });
        const itemLabels = await visibleItems.allInnerTexts().catch(() => [] as string[]);
        const visibleSurfaces = page.locator(
          '[data-testid="composer-intelligence-picker-content"], [role="menu"], [role="group"], [role="radiogroup"]',
        ).filter({ visible: true });
        const surfaceSignals = await visibleSurfaces.allInnerTexts().catch(() => [] as string[]);
        const identity = classifyChatGptComposerControl({
          controlSignals: await readSignals(candidate),
          surfaceSignals,
          optionLabels: itemLabels,
          hasReasoningSlider: await page.locator(CHATGPT_EFFORT_SLIDER_SELECTOR).filter({ visible: true }).count() > 0,
        });
        if (identity === "reasoning-effort") {
          currentEffort = candidate;
          currentEffortVariant = "menu";
        }
        else {
          rejectedControls[index] = {
            role: await candidate.getAttribute("role").catch(() => null),
            signals: (await readSignals(candidate)).filter((value): value is string => Boolean(value)).slice(0, 5),
          };
          await page.keyboard.press("Escape").catch(() => {});
        }
      }
    }
    await captureDiagnostic?.("effort-control-identified");

    if (!currentEffort) {
      throw new ChatGptWebAdapterError(
        `ChatGPT did not expose a semantically identified reasoning-effort control`
        + ` (requested=${mode.effort}; candidates=${await candidateControls.count()};`
        + ` rejected=${JSON.stringify(rejectedControls.slice(0, 10))}; pageUrl=${JSON.stringify(page.url())})`,
        { status: 502, errorType: "server_error", code: "chatgpt_effort_control_identity_failed", retryable: true },
      );
    }

    if (currentEffortVariant === "binary-thinking") {
      // Current Free-account ChatGPT exposes one bounded reasoning route as an exact composer
      // toggle (`思考` / `Think`) instead of a model/effort menu. This surface can represent only
      // the primary High route; every other model or effort remains fail-closed above.
      selectorSupervisor.transition("APPLYING_MODEL");
      const composer = await this.activeComposer(page);
      const composerForm = composer.locator("xpath=ancestor::form[1]");
      const visibleMenuControls = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
      const visibleModelSwitchers = page.getByTestId("model-switcher-dropdown-button").filter({ visible: true });
      const menuControlCount = await visibleMenuControls.count();
      const modelSwitcherCount = await visibleModelSwitchers.count();
      if (menuControlCount !== 0 || modelSwitcherCount !== 0) {
        throw new ChatGptWebAdapterError(
          `ChatGPT binary reasoning route was not a single-model surface`
          + ` (menuControls=${menuControlCount}; modelSwitchers=${modelSwitcherCount})`,
          { status: 502, errorType: "server_error", code: "chatgpt_binary_thinking_model_ambiguous", retryable: true },
        );
      }
      selectorSupervisor.transition("VERIFYING_MODEL");
      console.info(
        `[chatgpt-web] model verified requested=${mode.modelId} actual=${mode.modelId}`
        + ` strategy=single-model-binary-thinking`,
      );
      await captureDiagnostic?.("binary-thinking-model-verified");

      const initialPressed = await currentEffort.getAttribute("aria-pressed").catch(() => null);
      if (initialPressed !== "true" && initialPressed !== "false") {
        throw new ChatGptWebAdapterError(
          `ChatGPT binary reasoning toggle lost its semantic pressed state`
          + ` (aria-pressed=${JSON.stringify(initialPressed)})`,
          { status: 502, errorType: "server_error", code: "chatgpt_binary_thinking_state_invalid", retryable: true },
        );
      }
      selectorSupervisor.transition("APPLYING_EFFORT");
      let activationCount = 0;
      if (initialPressed === "false") {
        await throwIfChatGptRateLimitDialog(page);
        await currentEffort.click();
        activationCount = 1;
        await captureDiagnostic?.("binary-thinking-toggle-clicked");
      }

      const confirmed = await selectorSupervisor.waitFor("effort", async () => {
        await throwIfChatGptSessionFailureAlert(page);
        await assertAuthenticatedChatGptWebPage(page);
        const activeComposer = await this.activeComposer(page);
        const controls = activeComposer.locator("xpath=ancestor::form[1]")
          .locator(CHATGPT_REASONING_CONTROL_SELECTOR).filter({ visible: true });
        const matches: Array<{ pressed: string | null }> = [];
        for (let index = 0; index < await controls.count(); index += 1) {
          const candidate = controls.nth(index);
          const pressed = await candidate.getAttribute("aria-pressed").catch(() => null);
          if (isChatGptBinaryThinkingToggle({
            signals: await readSignals(candidate),
            ariaPressed: pressed,
            ariaHasPopup: await candidate.getAttribute("aria-haspopup").catch(() => null),
          })) matches.push({ pressed });
        }
        if (matches.length > 1) {
          throw new ChatGptWebAdapterError(
            `ChatGPT exposed ${matches.length} binary reasoning toggles after activation`,
            { status: 502, errorType: "server_error", code: "chatgpt_binary_thinking_control_ambiguous", retryable: true },
          );
        }
        const pressed = matches[0]?.pressed ?? null;
        return {
          ...(matches.length === 1 && pressed === "true" ? { value: true as const } : {}),
          progressToken: JSON.stringify({ matches: matches.length, pressed, activationCount }),
        };
      }, "VERIFYING_EFFORT");
      if (confirmed !== true) throw new Error("ChatGPT binary reasoning toggle verification did not complete");
      console.info(
        `[chatgpt-web] reasoning effort verified requested=${mode.effort} actual=${mode.effort}`
        + ` strategy=binary-thinking ariaPressed=true activationCount=${activationCount}`,
      );
      await captureDiagnostic?.(activationCount === 0
        ? "binary-thinking-confirmed-noop"
        : "binary-thinking-selected");
      selectorSupervisor.transition("READY_TO_SUBMIT");
      return mode;
    }

    const legacyIntelligenceMenu = page.getByTestId("composer-intelligence-picker-content")
      .filter({ visible: true }).last();
    let intelligenceMenu = legacyIntelligenceMenu;
    let ownedOrdinalMenu = false;
    // Both compact views remain laid out during/after their transition. Playwright's
    // geometry visibility alone includes radios behind the active effort slider.
    const activeModelChoiceSelector = '[role="menuitemradio"]:not([aria-hidden="true"]):not([aria-hidden="true"] *):not([data-active="false"] *), '
      + '[role="radio"]:not([aria-hidden="true"]):not([aria-hidden="true"] *):not([data-active="false"] *)';
    const activeAdvancedView = () => intelligenceMenu
      .locator('[data-testid="composer-model-picker-slider-advanced-view"][data-active="true"]')
      .filter({ visible: true }).last();
    const openIntelligenceMenu = async (): Promise<void> => {
      if (await currentEffort!.getAttribute("aria-expanded").catch(() => null) !== "true") {
        await currentEffort!.click();
        await settleChatGptUi();
      }
      intelligenceMenu = await selectorSupervisor.waitFor("model", async () => {
        if (await legacyIntelligenceMenu.isVisible().catch(() => false)) {
          ownedOrdinalMenu = false;
          return { value: legacyIntelligenceMenu, progressToken: "intelligence-menu:legacy" };
        }
        // The current compact picker has no test ID or advanced-view wrapper. Accept it only
        // after the shared ordinal reader proves one composer-owned, aria-controls-linked menu.
        // Neither a generic visible menu nor the bare "5.6" ordinal status identifies a model.
        const ordinal = await readChatGptOrdinalEffortState(currentEffort!);
        const id = await currentEffort!.getAttribute("aria-controls").catch(() => null);
        const menu = id ? page.locator(`[role="menu"][id=${JSON.stringify(id)}]`).filter({ visible: true }) : null;
        const ready = Boolean(ordinal && menu && await menu.count() === 1);
        ownedOrdinalMenu = ready;
        return { ...(ready ? { value: menu! } : {}), progressToken: `intelligence-menu:owned-ordinal:${ready}` };
      }, "WAITING_MODEL_CONTROL");
    };
    const openAdvancedView = async (): Promise<Locator> => {
      await openIntelligenceMenu();
      if (ownedOrdinalMenu) {
        const choices = intelligenceMenu.locator(activeModelChoiceSelector).filter({ visible: true });
        if (await choices.count() === 0) {
          // Use the ordinary model-view entry; never force-click an inactive radio
          // through the slider or use its hidden checked state as identity evidence.
          const entry = intelligenceMenu.locator(
            '[role="menuitem"][aria-label="选择模型"], [role="menuitem"][aria-label="Select model"]',
          ).filter({ visible: true });
          if (await entry.count() !== 1) throw new Error("ChatGPT compact model view has no unique entry");
          await entry.click();
          await settleChatGptUi();
          await selectorSupervisor.waitFor("model", async () => {
            const count = await choices.count();
            return { ...(count > 0 ? { value: true as const } : {}), progressToken: `active-model-choices:${count}` };
          }, "APPLYING_MODEL");
        }
        return intelligenceMenu;
      }
      let advanced = activeAdvancedView();
      if (await advanced.isVisible().catch(() => false)) return advanced;
      const toggleCandidates = intelligenceMenu
        .locator('[role="menuitem"][aria-expanded]')
        .filter({ visible: true });
      let toggle: Locator | undefined;
      const rejectedToggleSignals: string[][] = [];
      for (let index = 0; index < await toggleCandidates.count(); index += 1) {
        const candidate = toggleCandidates.nth(index);
        const signals = await readSignals(candidate);
        if (isChatGptAdvancedViewToggleSignals(signals)) {
          if (toggle) {
            throw new ChatGptWebAdapterError(
              "ChatGPT model selector exposed multiple semantic advanced-view toggles",
              { status: 502, errorType: "server_error", code: "chatgpt_model_advanced_view_ambiguous", retryable: true },
            );
          }
          toggle = candidate;
        } else {
          rejectedToggleSignals.push(signals.filter((value): value is string => Boolean(value)).slice(0, 5));
        }
      }
      if (!toggle) {
        throw new ChatGptWebAdapterError(
          `ChatGPT model selector did not expose one semantic advanced-view toggle`
          + ` (candidates=${await toggleCandidates.count()}; rejected=${JSON.stringify(rejectedToggleSignals.slice(0, 10))})`,
          { status: 502, errorType: "server_error", code: "chatgpt_model_advanced_view_unavailable", retryable: true },
        );
      }
      await toggle.click();
      advanced = await selectorSupervisor.waitFor("model", async () => {
        const candidate = activeAdvancedView();
        const visible = await candidate.isVisible().catch(() => false);
        return { ...(visible ? { value: candidate } : {}), progressToken: `advanced:${visible}` };
      }, "APPLYING_MODEL");
      return advanced;
    };
    const closeIntelligenceMenus = async (): Promise<void> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (await currentEffort!.getAttribute("aria-expanded").catch(() => null) !== "true") return;
        await page.keyboard.press("Escape").catch(() => {});
        await settleChatGptUi();
      }
    };

    const advancedView = await openAdvancedView();
    const directModelChoices = intelligenceMenu.locator(activeModelChoiceSelector)
      .filter({ visible: true });
    const recognizedDirectChoices: Array<{ choice: Locator; modelId: string; signals: string[] }> = [];
    for (let index = 0; index < await directModelChoices.count(); index += 1) {
      const choice = directModelChoices.nth(index);
      const signals = (await readSignals(choice)).filter((value): value is string => Boolean(value));
      const detected = detectChatGptModelFromSignals(signals);
      if (detected) recognizedDirectChoices.push({ choice, modelId: detected, signals });
    }
    const matchingDirectChoices = recognizedDirectChoices.filter(entry => entry.modelId === mode.modelId);
    if (matchingDirectChoices.length > 1) {
      throw new ChatGptWebAdapterError(
        `ChatGPT direct model picker exposed ${matchingDirectChoices.length} matches for ${mode.modelId}`,
        { status: 502, errorType: "server_error", code: "chatgpt_model_choice_ambiguous", retryable: true },
      );
    }
    if (recognizedDirectChoices.length > 0 && matchingDirectChoices.length === 0) {
      throw new ChatGptWebAdapterError(
        `ChatGPT account did not expose requested model ${mode.modelId}`,
        { status: 400, errorType: "invalid_request_error", code: "chatgpt_model_unavailable", retryable: false },
      );
    }

    const modelEntries = advancedView.locator('[role="menuitem"][aria-haspopup="menu"]')
      .filter({ visible: true });
    let modelEntry: Locator | undefined;
    let currentBackendModel: string | null = null;
    const rejectedModelEntries: string[][] = [];
    for (let index = 0; index < await modelEntries.count(); index += 1) {
      const candidate = modelEntries.nth(index);
      const signals = (await readSignals(candidate)).filter((value): value is string => Boolean(value));
      const detected = detectChatGptModelFromSignals(signals);
      if (detected) {
        if (modelEntry) {
          throw new ChatGptWebAdapterError(
            "ChatGPT exposed multiple semantically identified model submenu entries",
            { status: 502, errorType: "server_error", code: "chatgpt_model_control_ambiguous", retryable: true },
          );
        }
        modelEntry = candidate;
        currentBackendModel = detected;
      } else {
        rejectedModelEntries.push(signals.slice(0, 5));
      }
    }
    if (matchingDirectChoices.length === 0 && (!modelEntry || !currentBackendModel)) {
      throw new ChatGptWebAdapterError(
        `ChatGPT did not expose a semantic model submenu entry (rejected=${JSON.stringify(rejectedModelEntries)})`,
        { status: 502, errorType: "server_error", code: "chatgpt_model_control_identity_failed", retryable: true },
      );
    }

    if (matchingDirectChoices.length === 1) {
      const directChoice = matchingDirectChoices[0]!.choice;
      const selected = await directChoice.getAttribute("aria-checked").catch(() => null) === "true"
        || await directChoice.getAttribute("aria-selected").catch(() => null) === "true"
        || await directChoice.getAttribute("data-state").catch(() => null) === "checked";
      if (!selected) {
        await directChoice.click();
        await settleChatGptUi();
        await captureDiagnostic?.("backend-model-selected");
      }
    } else if (currentBackendModel !== mode.modelId) {
      const submenuEntry = modelEntry!;
      if (await submenuEntry.getAttribute("aria-expanded").catch(() => null) !== "true") {
        await submenuEntry.hover();
        await settleChatGptUi();
      }
      if (await submenuEntry.getAttribute("aria-expanded").catch(() => null) !== "true") {
        await submenuEntry.press("ArrowRight");
      }
      const modelChoices = await selectorSupervisor.waitFor("model", async () => {
        const choices = page.locator('[role="menu"][data-state="open"] [role="menuitemradio"]')
          .filter({ visible: true });
        const labels = await choices.allInnerTexts().catch(() => [] as string[]);
        return {
          ...(labels.some(label => chatGptModelLabelsMatch(mode.modelId, [label])) ? { value: choices } : {}),
          progressToken: JSON.stringify({ requested: mode.modelId, labels }),
        };
      }, "APPLYING_MODEL").catch(error => {
        throw new ChatGptWebAdapterError(
          `ChatGPT account did not expose requested model ${mode.modelId}: ${error instanceof Error ? error.message : String(error)}`,
          { status: 400, errorType: "invalid_request_error", code: "chatgpt_model_unavailable", retryable: false },
        );
      });
      const matchingChoices: Locator[] = [];
      for (let index = 0; index < await modelChoices.count(); index += 1) {
        const choice = modelChoices.nth(index);
        if (chatGptModelLabelsMatch(mode.modelId, await readSignals(choice))) matchingChoices.push(choice);
      }
      if (matchingChoices.length !== 1) {
        throw new ChatGptWebAdapterError(
          `ChatGPT model submenu exposed ${matchingChoices.length} matches for ${mode.modelId}`,
          { status: 502, errorType: "server_error", code: "chatgpt_model_choice_ambiguous", retryable: true },
        );
      }
      await matchingChoices[0]!.click();
      await settleChatGptUi();
      await captureDiagnostic?.("backend-model-selected");
    }
    await closeIntelligenceMenus();

    const readControlSignals = async (): Promise<(string | null)[]> => readSignals(currentEffort!);

    const effortMenu = page.locator(CHATGPT_EFFORT_MENU_SELECTOR).filter({ visible: true }).last();
    const effortChoices = page.locator(CHATGPT_EFFORT_ITEM_SELECTOR).filter({ visible: true });
    const effortSlider = page.locator(CHATGPT_EFFORT_SLIDER_SELECTOR).filter({ visible: true }).last();
    type EffortSurface = "effort" | "slider" | "ordinal";
    let menuOpenAttempt = 0;

    selectorSupervisor.transition("APPLYING_MODEL");
    const modelReadback = await selectorSupervisor.waitFor("model", async () => {
      await throwIfChatGptSessionFailureAlert(page);
      await assertAuthenticatedChatGptWebPage(page);
      if (matchingDirectChoices.length === 1) {
        await openAdvancedView();
        const choices = intelligenceMenu.locator(activeModelChoiceSelector).filter({ visible: true });
        const selectedModels: Array<string | null> = [];
        let requestedChoices = 0;
        for (let index = 0; index < await choices.count(); index += 1) {
          const choice = choices.nth(index);
          const detected = detectChatGptModelFromSignals(await readSignals(choice));
          if (detected === mode.modelId) requestedChoices += 1;
          if (await choice.getAttribute("aria-checked") === "true"
            || await choice.getAttribute("aria-selected") === "true"
            || await choice.getAttribute("data-state") === "checked") selectedModels.push(detected);
        }
        const confirmed = requestedChoices === 1 && selectedModels.length === 1 && selectedModels[0] === mode.modelId;
        return { ...(confirmed ? { value: mode.modelId } : {}),
          progressToken: JSON.stringify({ requestedChoices, selectedModels }) };
      }
      const menuVisible = await effortMenu.isVisible().catch(() => false);
      const menuExpanded = await currentEffort.getAttribute("aria-expanded").catch(() => null);
      if (!menuVisible && menuExpanded !== "true") {
        await throwIfChatGptRateLimitDialog(page);
        await currentEffort.click();
        menuOpenAttempt += 1;
        await captureDiagnostic?.(menuOpenAttempt === 1 ? "effort-menu-open-requested" : "effort-menu-open-retried");
      }
      const surfaceSignals = await page.locator(
        '[data-testid="composer-intelligence-picker-content"], [role="menu"], [role="group"], [role="radiogroup"]',
      ).filter({ visible: true }).allInnerTexts().catch(() => [] as string[]);
      const switcher = page.getByTestId("model-switcher-dropdown-button").filter({ visible: true }).last();
      const switcherSignals = await readSignals(switcher);
      const signals = [...surfaceSignals, ...switcherSignals];
      return {
        ...(chatGptModelLabelsMatch(mode.modelId, signals) ? { value: mode.modelId } : {}),
        progressToken: JSON.stringify({
          url: page.url(),
          expanded: await currentEffort.getAttribute("aria-expanded").catch(() => null),
          surfaceCount: surfaceSignals.length,
          signalChars: signals.map(signal => signal?.length ?? 0),
        }),
      };
    }, "VERIFYING_MODEL");
    console.info(`[chatgpt-web] model verified requested=${mode.modelId} actual=${modelReadback}`);
    await captureDiagnostic?.("model-readback-verified");
    await closeIntelligenceMenus();

    const ready = await selectorSupervisor.waitFor<EffortSurface>("effort", async () => {
      await throwIfChatGptSessionFailureAlert(page);
      await assertAuthenticatedChatGptWebPage(page);
      await throwIfChatGptRateLimitDialog(page);
      const menuVisible = await effortMenu.isVisible().catch(() => false);
      const menuExpanded = await currentEffort.getAttribute("aria-expanded").catch(() => null);
      if (!menuVisible && menuExpanded !== "true") {
        await currentEffort.click();
        menuOpenAttempt += 1;
        await captureDiagnostic?.("effort-menu-open-retried");
      }
      const itemLabels = await effortChoices.allInnerTexts().catch(() => [] as string[]);
      const surfaceSignals = await page.locator(
        '[data-testid="composer-intelligence-picker-content"], [role="menu"], [role="group"], [role="radiogroup"]',
      ).filter({ visible: true }).allInnerTexts().catch(() => [] as string[]);
      const sliderVisible = await effortSlider.isVisible().catch(() => false);
      const ordinal = sliderVisible ? null : await readChatGptOrdinalEffortState(currentEffort);
      const identity = classifyChatGptComposerControl({
        controlSignals: await readControlSignals(),
        surfaceSignals,
        optionLabels: itemLabels,
        hasReasoningSlider: sliderVisible,
      });
      if (identity === "model-picker") {
        throw new ChatGptWebAdapterError(
          `ChatGPT exposed a model picker where a reasoning-effort control was required`
          + ` (requested=${mode.effort}; optionCount=${itemLabels.length})`,
          { status: 502, errorType: "server_error", code: "chatgpt_effort_control_is_model_picker", retryable: true },
        );
      }
      const value = identity === "reasoning-effort"
        ? sliderVisible ? "slider" as const : ordinal ? "ordinal" as const : itemLabels.length > 0 ? "effort" as const : undefined
        : undefined;
      return {
        ...(value ? { value } : {}),
        progressToken: JSON.stringify({
          url: page.url(),
          identity,
          itemCount: itemLabels.length,
          sliderVisible,
          ordinal,
          surfaceChars: surfaceSignals.map(signal => signal.length),
        }),
      };
    }, "WAITING_EFFORT_CONTROL");

    if (ready === "ordinal") {
      selectorSupervisor.transition("APPLYING_EFFORT");
      const selection = await selectChatGptOrdinalEffortIndex(currentEffort, mode.uiEffortIndex);
      const actual = (["low", "medium", "high", "xhigh", "max"] as const)[selection.state.value - selection.state.min];
      if (actual !== mode.effort) throw new Error("ChatGPT ordinal effort verification failed");
      selectorSupervisor.transition("VERIFYING_EFFORT");
      await captureDiagnostic?.(selection.changed ? "effort-ordinal-selected" : "effort-ordinal-confirmed-noop");
      await page.keyboard.press("Escape");
      selectorSupervisor.transition("READY_TO_SUBMIT");
      return mode;
    }

    if (ready === "slider") {
      selectorSupervisor.transition("APPLYING_EFFORT");
      await captureDiagnostic?.("effort-slider-visible");
      const readSliderState = async () => parseChatGptEffortSliderState(
        await effortSlider.getAttribute("aria-valuemin").catch(() => null),
        await effortSlider.getAttribute("aria-valuemax").catch(() => null),
        await effortSlider.getAttribute("aria-valuenow").catch(() => null),
      );
      const selection = await selectChatGptEffortSliderIndex({
        targetIndex: mode.uiEffortIndex,
        readState: readSliderState,
        press: async (key) => {
          await effortSlider.focus();
          await effortSlider.press(key);
        },
        settle: settleChatGptUi,
      });
      const actualIndex = selection.state.value - selection.state.min;
      const actual = (["low", "medium", "high", "xhigh", "max"] as const)[actualIndex] ?? null;
      if (actual !== mode.effort) {
        throw new ChatGptWebAdapterError(
          `ChatGPT reasoning effort verification failed (requested=${mode.effort}; actual=${actual}; strategy=slider;`
          + ` aria-valuenow=${selection.state.value})`,
          { status: 502, errorType: "server_error", code: "reasoning_effort_verification_failed", retryable: true },
        );
      }
      selectorSupervisor.transition("VERIFYING_EFFORT");
      console.info(`[chatgpt-web] reasoning effort verified requested=${mode.effort} actual=${actual} strategy=slider ariaValueNow=${selection.state.value}`);
      await captureDiagnostic?.(selection.changed ? "effort-slider-selected" : "effort-slider-confirmed-noop");
      await page.keyboard.press("Escape");
      selectorSupervisor.transition("READY_TO_SUBMIT");
      return mode;
    }

    const effortCount = await effortChoices.count();
    const semanticMatches: number[] = [];
    for (let index = 0; index < effortCount; index += 1) {
      const choice = effortChoices.nth(index);
      const signals = await Promise.all([
        choice.innerText().catch(() => null),
        choice.getAttribute("aria-label").catch(() => null),
        choice.getAttribute("aria-valuetext").catch(() => null),
        choice.getAttribute("data-value").catch(() => null),
      ]);
      if (chatGptEffortLabelsMatch(mode.effort, signals)) semanticMatches.push(index);
    }
    if (semanticMatches.length > 1) {
      throw new Error(`ChatGPT exposed ${semanticMatches.length} semantic matches for effort ${mode.effort}`);
    }
    const effortIndex = semanticMatches[0];
    if (effortIndex === undefined) {
      throw new ChatGptWebAdapterError(
        `ChatGPT reasoning-effort options had no semantic match for ${mode.effort}`,
        { status: 502, errorType: "server_error", code: "chatgpt_effort_option_unavailable", retryable: true },
      );
    }
    if (effortIndex < 0 || effortIndex >= effortCount) {
      throw new ChatGptWebAdapterError(
        `ChatGPT reasoning-effort radio group cannot represent ${mode.effort}`
        + ` (semanticMatches=${semanticMatches.length}; radioItems=${effortCount}; fallbackIndex=${mode.uiEffortIndex})`,
        { status: 502, errorType: "server_error", code: "chatgpt_effort_option_unavailable", retryable: false },
      );
    }
    if (semanticMatches.length === 0) await captureDiagnostic?.("effort-choice-index-fallback");
    const effortChoice = effortChoices.nth(effortIndex);
    selectorSupervisor.transition("APPLYING_EFFORT");
    await captureDiagnostic?.("effort-choice-visible");
    const selected = await effortChoice.getAttribute("aria-checked");
    if (selected !== "true" && selected !== "false") {
      throw new Error(`ChatGPT effort option for ${mode.effort} has no semantic checked state`);
    }
    if (selected === "true") {
      selectorSupervisor.transition("VERIFYING_EFFORT");
      console.info(`[chatgpt-web] reasoning effort verified requested=${mode.effort} actual=${mode.effort} strategy=radio ariaChecked=true`);
      await captureDiagnostic?.("effort-radio-confirmed-noop");
      await page.keyboard.press("Escape");
      selectorSupervisor.transition("READY_TO_SUBMIT");
      return mode;
    }
    await throwIfChatGptRateLimitDialog(page);
    await effortChoice.click();
    await captureDiagnostic?.("effort-choice-clicked");

    const deadline = Date.now() + 40_000;
    let confirmed: string | null = null;
    while (Date.now() < deadline) {
      if (!await effortMenu.isVisible().catch(() => false)) {
        const expanded = await currentEffort.getAttribute("aria-expanded").catch(() => null);
        if (expanded !== "true") {
          await throwIfChatGptRateLimitDialog(page);
          await currentEffort.click();
        }
        await effortChoice.waitFor({
          state: "visible",
          timeout: Math.max(1, Math.min(5_000, deadline - Date.now())),
        });
      }
      confirmed = await effortChoice.getAttribute("aria-checked");
      if (confirmed === "true") {
        selectorSupervisor.transition("VERIFYING_EFFORT");
        console.info(`[chatgpt-web] reasoning effort verified requested=${mode.effort} actual=${mode.effort} strategy=radio ariaChecked=true`);
        await captureDiagnostic?.("effort-radio-selected");
        await page.keyboard.press("Escape");
        selectorSupervisor.transition("READY_TO_SUBMIT");
        return mode;
      }
      if (confirmed !== "false") {
        throw new Error(`ChatGPT effort option for ${mode.effort} lost its semantic checked state`);
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
    }
    throw new Error(
      `ChatGPT did not confirm reasoning effort ${mode.effort}`
      + ` (aria-checked=${JSON.stringify(confirmed)})`,
    );
  }

  private async activeComposer(page: Page, timeoutMs = 30_000, signal?: AbortSignal): Promise<Locator> {
    const composers = page.locator(CHATGPT_COMPOSER_SELECTOR).filter({ visible: true });
    const deadline = Date.now() + timeoutMs;
    let count = 0;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      count = await composers.count();
      signal?.throwIfAborted();
      if (count === 1) return composers.first();
      await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
    }
    throw new Error(`ChatGPT did not expose exactly one visible composer (visibleComposers=${count})`);
  }

  private async waitForSubmissionAccepted(
    page: Page,
    userTurns: Locator,
    responseTurns: Locator,
    responseTurn: Locator,
    initialUserTurnCount: number,
    initialResponseTurnCount: number,
    signal?: AbortSignal,
  ): Promise<ChatGptSubmissionEvidence> {
    if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    const visibleStopButtons = page.locator(CHATGPT_STOP_BUTTON_SELECTOR).filter({ visible: true });
    for (;;) {
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      await throwIfChatGptSessionFailureAlert(page);
      await throwIfChatGptTerminalErrorAlert(responseTurn);
      const [userTurnCount, assistantTurnCount, visibleStopButtonCount] = await Promise.all([
        userTurns.count(),
        responseTurns.count(),
        visibleStopButtons.count(),
      ]);
      const evidence = chatGptSubmissionEvidence({
        initialUserTurnCount,
        userTurnCount,
        initialAssistantTurnCount: initialResponseTurnCount,
        assistantTurnCount,
        generationRunning: visibleStopButtonCount > 0,
      });
      if (evidence) return evidence;
      await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
    }
  }

  private async attachedPromptText(page: Page): Promise<string> {
    const composer = await this.activeComposer(page);
    return composer.evaluate(element => {
      const clone = element.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(
        '[data-id^="plugin:"][data-keyword], [data-inline-selection-pill-cursor-target]',
      )
        .forEach(part => part.remove());
      return [...clone.childNodes]
        .map(child => child.textContent ?? "")
        .join("\n")
        .trimStart();
    }, undefined, { timeout: 20_000 });
  }

  private async assertPromptAttached(
    page: Page,
    prompt: string,
    onMismatch?: (mismatch: ChatGptPromptIntegrityMismatch) => void,
  ): Promise<void> {
    const deadline = Date.now() + 10_000;
    let observed = "";
    while (Date.now() < deadline) {
      observed = await this.attachedPromptText(page);
      if (observed === prompt) return;
      await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
    }
    const mismatch = comparePromptIntegrity(prompt, observed);
    if (!mismatch) return;
    onMismatch?.(mismatch);
    throw new ChatGptPromptIntegrityError(mismatch);
  }

  private selectedConnectorControl(composer: Locator): Locator {
    return composer
      .locator('[data-id^="plugin:"][data-keyword]')
      .filter({ hasText: this.config.appName, visible: true });
  }

  private async connectorIsSelected(composer: Locator): Promise<boolean> {
    const selected = this.selectedConnectorControl(composer);
    const keywords = await selected.evaluateAll(elements => (
      elements.map(element => element.getAttribute("data-keyword"))
    ));
    const exactMatches = keywords.filter(keyword => keyword === this.config.appName).length;
    if (exactMatches > 1) {
      throw new Error(`ChatGPT composer exposed duplicate ${JSON.stringify(this.config.appName)} connector selections`);
    }
    return exactMatches === 1;
  }

  private async connectorMentionRowTitles(menuRows: Locator): Promise<string[]> {
    const texts = await menuRows.filter({ visible: true }).allInnerTexts().catch(() => [] as string[]);
    return texts
      .map(text => (text.split("\n")[0] ?? "").replace(/\s+/g, " ").trim())
      .filter(title => title.length > 0);
  }

  private async connectorMentionFailure(menuRows: Locator, triggerAttempts: number): Promise<string> {
    const titles = await this.connectorMentionRowTitles(menuRows);
    if (titles.length === 0) {
      return `ChatGPT connector menu did not open after ${triggerAttempts} complete mention trigger attempt(s)`;
    }
    return `ChatGPT connector menu opened but exposed no row named ${JSON.stringify(this.config.appName)}`
      + ` after ${triggerAttempts} complete mention trigger attempt(s)`
      + `; visible rows: ${titles.map(title => JSON.stringify(title)).join(", ")}`;
  }

  private async selectConnector(
    page: Page,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
  ): Promise<Locator> {
    let composer = await this.activeComposer(page);
    await composer.fill("");
    if (await this.connectorIsSelected(composer)) {
      await captureDiagnostic?.("connector-already-selected");
      return composer;
    }

    const menuRows = page.locator('.__menu-item[tabindex="0"]');
    const appResult = menuRows.filter({
      has: page.getByText(this.config.appName, { exact: true }),
    });
    const menuDeadline = Date.now() + 20_000;
    let triggerAttempts = 0;
    let firstMenuCaptured = false;
    for (;;) {
      triggerAttempts += 1;
      composer = await this.activeComposer(page);
      await composer.fill("");
      await composer.focus();
      await settleChatGptUi();
      await composer.pressSequentially("@c", { delay: 25 });
      if (!firstMenuCaptured) {
        firstMenuCaptured = true;
        await captureDiagnostic?.("connector-mention-triggered");
      }
      try {
        await appResult.waitFor({
          state: "visible",
          timeout: Math.min(2_500, Math.max(1, menuDeadline - Date.now())),
        });
        await captureDiagnostic?.("connector-menu-visible");
        break;
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
        if (Date.now() >= menuDeadline) {
          await captureDiagnostic?.("connector-menu-missing");
          throw new Error(await this.connectorMentionFailure(menuRows, triggerAttempts));
        }
      }
    }
    if (await appResult.count() !== 1) {
      throw new Error(
        `ChatGPT connector menu did not expose one exact ${JSON.stringify(this.config.appName)} row`
        + `; visible rows: ${(await this.connectorMentionRowTitles(menuRows)).map(title => JSON.stringify(title)).join(", ")}`,
      );
    }
    // The composer keeps its own keyboard highlight, which is not guaranteed to follow the
    // exact connector row resolved above. Pressing Enter on the composer can therefore activate
    // "Add photos & files" and open the operating-system file picker. Dispatch the activation to
    // the resolved row itself; this also avoids viewport-coordinate differences in embedded
    // Chromium across macOS, Windows, and Linux.
    await appResult.dispatchEvent("click");
    // Selecting a connector replaces the Lexical composer subtree. Resolve the active composer
    // again instead of returning the pre-selection locator, otherwise the real turn can focus a
    // detached/hidden editor even though verification just succeeded.
    const selectedComposer = await this.activeComposer(page);
    const selectedConnector = this.selectedConnectorControl(selectedComposer);
    await selectedConnector.waitFor({ state: "visible", timeout: 10_000 });
    if (!await this.connectorIsSelected(selectedComposer)) {
      throw new Error(`ChatGPT composer did not select ${JSON.stringify(this.config.appName)} connector`);
    }
    await captureDiagnostic?.("connector-selected");
    return selectedComposer;
  }

  private async attachPrompt(
    page: Page,
    prompt: string,
    localTools: boolean,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    onMismatch?: (mismatch: ChatGptPromptIntegrityMismatch) => void,
  ): Promise<void> {
    if (!localTools) {
      const composer = await this.activeComposer(page);
      // Playwright's multiline fill maps through an input action that ChatGPT's Lexical editor can
      // collapse to the first paragraph on the launcher-owned Electron surface. Clear separately,
      // then transport the complete text in one CDP Input.insertText command.
      await composer.fill("");
      await composer.focus();
      await this.insertPromptText(page, prompt);
      await this.assertPromptAttached(page, prompt, onMismatch);
      return;
    }
    const selectedComposer = await this.selectConnector(page, captureDiagnostic);
    await selectedComposer.focus();
    await page.keyboard.press("End");
    await this.insertPromptText(page, ` ${prompt}`);
    await this.assertPromptAttached(page, prompt, onMismatch);
  }

  private async insertPromptText(page: Page, text: string): Promise<void> {
    for (let offset = 0; offset < text.length; offset += CHATGPT_PROMPT_INSERT_CHUNK_CHARS) {
      await page.keyboard.insertText(text.slice(offset, offset + CHATGPT_PROMPT_INSERT_CHUNK_CHARS));
    }
  }

  private async verifyConnectorExclusive(): Promise<string> {
    const page = await this.ensurePage();
    if (page.url() !== CHATGPT_TEMPORARY_CHAT_URL) {
      await throwIfChatGptSecurityChallenge(page);
      await page.goto(CHATGPT_TEMPORARY_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    }
    try {
      await this.activeComposer(page);
    } catch {
      throw new Error("ChatGPT web login is expired or the Temporary Chat surface is unavailable");
    }
    await assertAuthenticatedChatGptWebPage(page);
    await assertTemporaryChatPage(page);
    await this.selectConnector(page);
    return this.config.appName;
  }

  private async verifyManualAuthReadinessExclusive(signal?: AbortSignal): Promise<ChatGptManualAuthReadiness> {
    signal?.throwIfAborted();
    const page = await this.ensurePage();
    // Do not race away from an acquisition or DOM request: close still joins verificationTail.
    signal?.throwIfAborted();
    await throwIfChatGptSecurityChallenge(page);
    const url = page.url();
    if (!url.startsWith("https://chatgpt.com/")) {
      throw new Error(`ChatGPT manual-auth readiness is on an unexpected page (${url})`);
    }
    await assertNoVisibleChatGptAccountEntry(page);
    await this.activeComposer(page, 10_000, signal);
    // A restored ChatGPT page can finish CDP attachment before its composer hydrates. Wait for
    // that bounded positive readiness signal before deciding the saved session is signed out;
    // explicit login controls remain authoritative negative evidence in the assertion below.
    await assertAuthenticatedChatGptWebPage(page);
    const modelControl = page.locator(CHATGPT_REASONING_CONTROL_SELECTOR).filter({ visible: true }).first();
    const modelDeadline = Date.now() + 10_000;
    for (;;) {
      signal?.throwIfAborted();
      const visible = await modelControl.isVisible();
      signal?.throwIfAborted();
      if (visible) break;
      if (Date.now() >= modelDeadline) {
        throw new Error("ChatGPT manual-auth readiness did not expose a reasoning control");
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
    }
    const subscriptionMetadataTransient = await chatGptSessionFailureAlert(page).isVisible().catch(() => false);
    await throwIfChatGptSecurityChallenge(page);
    signal?.throwIfAborted();
    const finalUrl = page.url();
    return {
      authenticated: true,
      composerReady: true,
      modelSelectorReady: true,
      url: finalUrl,
      ...(subscriptionMetadataTransient ? { subscriptionMetadataTransient: true as const } : {}),
    };
  }

  private async attachFiles(
    page: Page,
    prompt: CompiledChatGptWebPrompt,
    transportFiles: readonly ChatGptPromptFilePayload[] = [],
    attachmentKind: "context" | "images" = "images",
  ): Promise<void> {
    const files = chatGptPromptFilePayloads(prompt, transportFiles);
    if (files.length === 0) return;
    const composer = await this.activeComposer(page);
    const composerForm = composer.locator("xpath=ancestor::form[1]");
    const input = page.locator('input[data-testid="upload-photos-input"]');
    if (await input.count() > 0) {
      await input.waitFor({ state: "attached", timeout: 20_000 });
      await input.setInputFiles(files);
    } else {
      // The locally observed modern Chinese composer creates its file input via
      // this menu. Keep the legacy route and fail closed on unrecognized UI.
      await composerForm.getByRole("button", { name: "添加文件等内容", exact: true })
        .filter({ visible: true }).click({ timeout: 20_000 });
      // Both labels were observed on real local turns; do not broaden to other file sources.
      const upload = page.getByRole("button", { name: /^添加照片和文件 从(?:电脑|计算机)上传$/, exact: true })
        .filter({ visible: true });
      const chooserPromise = page.waitForEvent("filechooser", { timeout: 20_000 });
      // Q29: Enter can close the modern menu without opening a file chooser.
      // Use the exact visible upload control's normal pointer action. The
      // transport attaches all files before inserting long composer text, so
      // neither expanded text nor a second upload menu obscures this action.
      // Join both outcomes even if activation fails, so a pending chooser cannot
      // leak into a subsequent turn. Never retry a possibly dispatched upload.
      const [chooserResult, activationResult] = await Promise.allSettled([
        chooserPromise,
        upload.click({ timeout: 20_000 }),
      ]);
      if (activationResult.status === "rejected") throw activationResult.reason;
      if (chooserResult.status === "rejected") throw chooserResult.reason;
      await chooserResult.value.setFiles(files, { timeout: 20_000 });
    }
    try {
      await Promise.all(files.map(async file => {
        const legacyTile = composerForm.getByRole("group", { name: file.name, exact: true });
        const modernTile = composerForm.getByRole("button", { name: file.name, exact: true });
        // The real modern composer exposes a filename button and a paired remove control,
        // not a named group. Keep both identities exact and scoped to this composer.
        await legacyTile.or(modernTile).filter({ visible: true })
          .waitFor({ state: "visible", timeout: 60_000 });
        if (await modernTile.isVisible()) {
          const remove = composerForm.getByRole("button", { name: `移除 ${file.name}`, exact: true });
          // Real image tiles use curly quotes; ZIP/context tiles retain the space.
          // Keep exact filenames and the active composer scope: a different tile,
          // a partial upload, or an arbitrary remove control is not acceptance.
          const acceptedRemove = file.kind === "input-image"
            ? remove.or(composerForm.getByRole("button", { name: `移除“${file.name}”`, exact: true }))
            : remove;
          await acceptedRemove.waitFor({ state: "visible", timeout: 60_000 });
        }
      }));
    } catch {
      const alerts = (await page.locator('[role="alert"]').allInnerTexts().catch(() => []))
        .map(text => text.replace(/\s+/g, " ").trim())
        .filter(Boolean);
      throw new ChatGptPromptAttachmentError(
        `ChatGPT did not accept all prompt attachments`
        + (alerts.length > 0 ? `: ${alerts.join(" | ")}` : ""),
        attachmentKind,
      );
    }
    const send = composerForm.locator(CHATGPT_SEND_BUTTON_SELECTOR).filter({ visible: true });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (await send.isEnabled().catch(() => false)) return;
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
    }
    throw new ChatGptPromptAttachmentError(
      "ChatGPT accepted the prompt attachments but did not make the message ready to send",
      attachmentKind,
    );
  }

  private async resetTransportSurface(
    page: Page,
    turn: BrowserTurn,
    diagnostics: ChatGptBrowserDiagnostics,
  ): Promise<ChatGptWebModelMode> {
    await throwIfChatGptSecurityChallenge(page);
    await page.goto(CHATGPT_TEMPORARY_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await diagnostics.capture(page, "transport-fallback-navigation-complete");
    await this.activeComposer(page);
    await throwIfChatGptSessionFailureAlert(page);
    await assertAuthenticatedChatGptWebPage(page);
    await assertTemporaryChatPage(page);
    const mode = await this.selectModelAndEffort(
      page,
      turn.modelId,
      turn.reasoning,
      turn.capabilities,
      checkpoint => diagnostics.capture(page, `transport-fallback-${checkpoint}`),
    );
    await diagnostics.capture(page, "transport-fallback-effort-selection-complete");
    return mode;
  }

  private async attachTransportPlan(
    page: Page,
    prompt: CompiledChatGptWebPrompt,
    plan: ChatGptLosslessTransportPlan,
    localTools: boolean,
    diagnostics: ChatGptBrowserDiagnostics,
  ): Promise<void> {
    // Validate the aggregate browser attachment count before mutating the composer.
    chatGptPromptFilePayloads(prompt, plan.files);
    // Upload context and page images in one chooser on the empty composer.
    // Long inline text used to expand the composer over the upload menu; the
    // keyboard workaround could close the menu without dispatching a chooser.
    // Preserve exact payload validation, tile acceptance, and bounded failures.
    await this.attachFiles(page, prompt, plan.files, plan.files.length > 0 ? "context" : "images");
    if (plan.files.length > 0) {
      await diagnostics.capture(page, `${plan.tier}-request-file-attachment-complete`);
    }
    await diagnostics.capture(page, "file-attachment-complete");
    await this.attachPrompt(
      page,
      plan.composerText,
      localTools,
      checkpoint => diagnostics.capture(page, checkpoint),
      mismatch => diagnostics.record("prompt-integrity-mismatch", promptMismatchDiagnostic(mismatch)),
    );
    await diagnostics.capture(page, "prompt-attachment-complete");
  }

  private async responsePresentationDiagnostic(responseTurn: Locator): Promise<unknown> {
    // Capture structure before the owned terminal page is released. The relay
    // parser runs later, so its failure cannot inspect that document anymore.
    // Deliberately omit text, attribute values, URLs, IDs and command contents.
    return await responseTurn.evaluate(element => {
      const root = element as HTMLElement;
      const modern = root.matches('[data-turn-key]:not([data-testid^="conversation-turn-"])');
      const selector = modern
        ? "[data-chatgpt-search-message-ids] [data-markdown-text-style]"
        : ".markdown";
      const visible = (candidate: Element): boolean => {
        const style = getComputedStyle(candidate), rect = candidate.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden"
          && style.opacity !== "0" && rect.width > 0 && rect.height > 0;
      };
      const renderers = [...root.querySelectorAll<HTMLElement>(selector)].filter(candidate => (
        !candidate.parentElement?.closest(selector)
        && !candidate.closest("[data-streaming-response-status]")
        && (!modern || (candidate.closest("[data-turn-key]") === root
          && !candidate.closest("[data-user-message-bubble]")
          && !candidate.closest("[data-chatgpt-search-message-ids]")?.querySelector("[data-user-message-bubble]")))
        && visible(candidate)
      ));
      let visited = 0;
      const structure = (node: Node, depth: number): unknown => {
        if (++visited > 120 || depth > 16) return { truncated: true };
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent ?? "";
          return { node: "text", chars: text.length, kind: !text.trim()
            ? "whitespace" : /^\s*JSON\s*$/i.test(text) ? "json-language-label" : "redacted" };
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return { node: "other" };
        const e = node as HTMLElement;
        const attrs = e.getAttributeNames();
        const whiteSpace = getComputedStyle(e).whiteSpace;
        return {
          tag: /^(?:div|span|pre|code|p|button|svg|path|a|section|table|tr|td|br)$/i.test(e.tagName)
            ? e.tagName.toLowerCase() : "other",
          attributes: attrs.slice(0, 24).map(name => /^(?:class|style|role|tabindex|dir|aria-[a-z-]+|data-[a-z-]+)$/.test(name)
            ? name.slice(0, 80) : "other"),
          attributeCount: attrs.length, visible: visible(e),
          whiteSpace: ["normal", "nowrap", "pre", "pre-wrap", "pre-line", "break-spaces"].includes(whiteSpace)
            ? whiteSpace : "other",
          childCount: e.childNodes.length,
          children: [...e.childNodes].slice(0, 24).map(child => structure(child, depth + 1)),
        };
      };
      return {
        rendererCount: renderers.length,
        renderers: renderers.slice(0, 2).map(renderer => ({
          preCount: renderer.querySelectorAll("pre").length,
          codeCount: renderer.querySelectorAll("code").length,
          preCodeCount: renderer.querySelectorAll("pre code").length,
          structure: structure(renderer, 0),
        })),
      };
    }, undefined, { timeout: 2_000 });
  }

  private async responseDomSnapshot(responseTurn: Locator): Promise<ChatGptResponseDomSnapshot> {
    const snapshot = await responseTurn.evaluate((element, completionActionSelector) => {
      const root = element as HTMLElement;
      const modern = root.matches('[data-turn-key]:not([data-testid^="conversation-turn-"])');
      // The modern keyed turn contains both speakers. Only response-owned nodes
      // may enter answer/trace streams; the footer itself is outside message units.
      const belongsToResponse = (candidate: HTMLElement): boolean => !modern || (
        candidate.closest("[data-turn-key]") === root
        && !candidate.closest("[data-user-message-bubble]")
        && !candidate.closest("[data-chatgpt-search-message-ids]")?.querySelector("[data-user-message-bubble]")
      );
      const visible = (candidate: HTMLElement): boolean => {
        const style = getComputedStyle(candidate);
        const rect = candidate.getBoundingClientRect();
        return style.display !== "none"
          && style.visibility !== "hidden"
          && style.opacity !== "0"
          && rect.width > 0
          && rect.height > 0;
      };

      // ChatGPT uses the same Markdown renderer for intermediate commentary and for the final
      // answer. The stable semantic boundary is the public streaming-status container: Markdown
      // inside it is commentary; top-level Markdown outside it is the final answer stream.
      const rendererSelector = modern
        ? "[data-chatgpt-search-message-ids] [data-markdown-text-style]"
        : ".markdown";
      const allMarkdownRoots = [...root.querySelectorAll<HTMLElement>(rendererSelector)]
        .filter(belongsToResponse)
        .filter(candidate => !candidate.parentElement?.closest(rendererSelector))
        .filter(visible);
      const commentaryRoots = allMarkdownRoots.filter(candidate => (
        candidate.closest("[data-streaming-response-status]") !== null
      ));
      const renderedRoots = allMarkdownRoots.filter(candidate => (
        candidate.closest("[data-streaming-response-status]") === null
      ));
      // Some modern public progress uses Markdown before an assistant message
      // unit exists. Observe only owned, visible, unmixed leaves as status, not
      // answer/HTML/protocol text. Keep final and tool admission unchanged.
      const unmarkedProgressRoots = modern
        ? [...root.querySelectorAll<HTMLElement>("[data-markdown-text-style]")]
          .filter(belongsToResponse)
          .filter(candidate => !candidate.closest("[data-chatgpt-search-message-ids]"))
          .filter(candidate => !candidate.parentElement?.closest("[data-markdown-text-style]"))
          .filter(candidate => !candidate.closest('button, [contenteditable="true"], textarea, input, [role="textbox"]'))
          .filter(candidate => !candidate.querySelector("[data-chatgpt-search-message-ids], [data-user-message-bubble], [data-turn-key]"))
          .filter(visible)
        : [];
      // The observed code widget uses DIV > CODE with computed white-space: pre,
      // not PRE > CODE. Normalize only its owned presentation in a detached copy:
      // Turndown otherwise collapses tabs/newlines before applying inline-code rules.
      // Machine protocol text and tool JSON admission below still use the original DOM.
      const markdownCopy = (candidate: HTMLElement): HTMLElement => {
        let copy = candidate.cloneNode(true) as HTMLElement;
        const codes = [...candidate.querySelectorAll<HTMLElement>("code")];
        const copiedCodes = [...copy.querySelectorAll<HTMLElement>("code")];
        codes.forEach((code, index) => {
          if (code.closest("pre") || !visible(code)
            || !["pre", "pre-wrap", "break-spaces"].includes(getComputedStyle(code).whiteSpace)) return;
          const widget = code.closest<HTMLElement>("[data-markdown-copy]");
          if (!widget || !candidate.contains(widget)
            || !widget.matches("div[data-theme][data-search-result-target]")
            || widget.children.length !== 2 || widget.querySelectorAll("code").length !== 1) return;
          const header = widget.children[0] as HTMLElement;
          const body = widget.children[1] as HTMLElement;
          if (!header.matches("div[data-markdown-copy]")
            || !body.matches("div[dir]") || body.children.length !== 1 || body.firstElementChild !== code
            || [...header.querySelectorAll("*")].some(node => !/^(?:DIV|SPAN|BUTTON|SVG|PATH)$/i.test(node.tagName))
            || [...code.querySelectorAll<HTMLElement>("*")].some(node => node.tagName !== "SPAN"
              || (Boolean(node.textContent) && !visible(node)))) return;
          const outsideBody = body.cloneNode(true) as HTMLElement;
          outsideBody.querySelector("code")!.remove();
          const outsideWidget = widget.cloneNode(true) as HTMLElement;
          [...outsideWidget.children].forEach(child => child.remove());
          if (outsideBody.textContent?.trim() || outsideWidget.textContent?.trim()) return;
          const copiedWidget = copiedCodes[index]?.closest<HTMLElement>("[data-markdown-copy]");
          if (!copiedWidget) return;
          const pre = document.createElement("pre");
          const literal = document.createElement("code");
          literal.textContent = code.textContent;
          pre.append(literal);
          if (copiedWidget === copy) copy = pre;
          else copiedWidget.replaceWith(pre);
        });
        return copy;
      };
      const markdownSegments = renderedRoots.flatMap((markdownRoot, rootIndex) => {
        const rootIsComplete = rootIndex < renderedRoots.length - 1;
        const hasDirectText = [...markdownRoot.childNodes].some(node => (
          node.nodeType === Node.TEXT_NODE && Boolean(node.textContent?.trim())
        ));
        const children = [...markdownRoot.children] as HTMLElement[];
        if (hasDirectText || children.length === 0) {
          return markdownRoot.innerHTML.trim() ? [{
            key: `${rootIndex}:root`,
            html: markdownCopy(markdownRoot).innerHTML,
            text: markdownRoot.innerText.trim(),
            streamable: rootIsComplete,
          }] : [];
        }

        return children.flatMap((child, childIndex) => {
          const tag = child.tagName.toLowerCase();
          const childIsComplete = rootIsComplete || childIndex < children.length - 1;
          const listItems = tag === "ol" || tag === "ul"
            ? [...child.children].filter(candidate => candidate.tagName === "LI") as HTMLElement[]
            : [];
          if (listItems.length === 0) {
            return [{
              key: `${rootIndex}:${childIndex}:${tag}`,
              html: markdownCopy(child).outerHTML,
              text: child.innerText.trim(),
              streamable: childIsComplete,
            }];
          }

          const group = `${rootIndex}:${childIndex}:${tag}`;
          const orderedStart = tag === "ol" ? Number(child.getAttribute("start") ?? "1") : undefined;
          return listItems.map((item, itemIndex) => {
            const shell = child.cloneNode(false) as HTMLElement;
            shell.removeAttribute("data-is-last-node");
            if (orderedStart !== undefined && Number.isFinite(orderedStart)) {
              shell.setAttribute("start", String(orderedStart + itemIndex));
            }
            shell.append(markdownCopy(item));
            return {
              key: `${rootIndex}:${childIndex}:${tag}:${itemIndex}`,
              html: shell.outerHTML,
              text: item.innerText.trim(),
              group,
              streamable: childIsComplete || itemIndex < listItems.length - 1,
            };
          });
        });
      });
      const rendered = renderedRoots.at(-1);
      const actionSelector = modern ? 'button[aria-label="复制"]' : completionActionSelector;
      const completionActions = rendered
        ? [...root.querySelectorAll<HTMLElement>(actionSelector)]
          .filter(visible).filter(belongsToResponse)
          .filter(candidate => !candidate.closest("pre, code")
            && !renderedRoots.some(answer => answer.contains(candidate))
            && (!modern || !candidate.closest("[data-chatgpt-search-message-ids]"))
            && Boolean(rendered.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING))
        : [];
      const busy = modern && [...root.querySelectorAll<HTMLElement>('[aria-busy="true"]')]
        .filter(belongsToResponse).some(visible);
      const completionAction = !busy && (!modern || completionActions.length === 1)
        ? completionActions[0] : undefined;
      const completionActionSet = new Set(completionAction ? [completionAction] : []);
      const candidates = new Map<HTMLElement, ChatGptVisibleTraceBlock["kind"]>();
      renderedRoots.forEach(candidate => candidates.set(candidate, "answer"));
      commentaryRoots.forEach(candidate => candidates.set(candidate, "commentary"));
      unmarkedProgressRoots.forEach(candidate => candidates.set(candidate, "status"));
      const overlapsRenderedAnswer = (candidate: HTMLElement): boolean => renderedRoots.some(rendered => (
        candidate.contains(rendered) || rendered.contains(candidate)
      ));
      const overlapsCommentary = (candidate: HTMLElement): boolean => [...commentaryRoots, ...unmarkedProgressRoots].some(commentary => (
        candidate.contains(commentary) || commentary.contains(candidate)
      ));
      const statusSemantic = (candidate: HTMLElement): HTMLElement => {
        return candidate.closest<HTMLElement>("button") ?? candidate;
      };
      const traceText = (candidate: HTMLElement): string => {
        const ariaLabel = candidate.getAttribute("aria-label")?.trim();
        if (ariaLabel) return ariaLabel;
        // Animated ChatGPT action counters visually split a phrase around the changing number, so
        // `innerText` can become `Searching websites\n3`. The button's screen-reader label already
        // carries the stable semantic phrase (`Searching 3 websites`) without enclosing unrelated
        // commentary from the surrounding streaming-status container.
        const screenReaderText = [...candidate.querySelectorAll<HTMLElement>(".sr-only")]
          .map(element => element.textContent?.replace(/\s+/g, " ").trim() ?? "")
          .find(Boolean);
        return screenReaderText || candidate.innerText.trim();
      };
      const traceKey = (candidate: HTMLElement, kind: ChatGptVisibleTraceBlock["kind"]): string | undefined => {
        const statusContainer = candidate.closest<HTMLElement>("[data-streaming-response-status]");
        const itemAnchor = candidate.closest<HTMLElement>("[data-item-anchor]");
        if (!statusContainer || !itemAnchor) return undefined;
        const anchorIndex = [...statusContainer.querySelectorAll<HTMLElement>("[data-item-anchor]")]
          .indexOf(itemAnchor);
        return anchorIndex >= 0 ? `${kind}:anchor:${anchorIndex}` : undefined;
      };
      root.querySelectorAll<HTMLElement>(
        'button, [role="status"], [aria-busy="true"], [data-testid*="cot"], [data-testid*="reason"], [data-testid*="thought"]',
      ).forEach(candidate => {
        if (!belongsToResponse(candidate)) return;
        if (completionActionSet.has(candidate)) return;
        if (overlapsRenderedAnswer(candidate) || overlapsCommentary(candidate)) return;
        const semantic = statusSemantic(candidate);
        // A renderer may wrap the final Markdown in a reason/status container. That wrapper and
        // its descendants still belong exclusively to the final-answer stream; assigning either
        // side to the trace stream duplicates or truncates the answer under Codex's `Working` UI.
        if (!overlapsRenderedAnswer(semantic)
          && !overlapsCommentary(semantic)
          && !candidates.has(semantic)) {
          candidates.set(semantic, "status");
        }
      });
      root.querySelectorAll<HTMLElement>("[data-streaming-response-status]").forEach(container => {
        if (!belongsToResponse(container)) return;
        if (!overlapsRenderedAnswer(container)
          && !overlapsCommentary(container)
          && ![...candidates.keys()].some(candidate => container.contains(candidate))) {
          candidates.set(container, "status");
        }
      });
      const traceByKey = new Map<string, ChatGptVisibleTraceBlock>();
      [...candidates]
        .filter(([candidate]) => visible(candidate))
        .sort(([left], [right]) => left === right
          ? 0
          : left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
        .map(([candidate, kind]) => ({
          kind,
          text: traceText(candidate),
          key: traceKey(candidate, kind),
          // Footer controls such as the model picker and overflow menu are siblings of the final
          // Markdown inside the assistant turn. They are UI, not model trace. Real action buttons
          // are scoped by ChatGPT's streaming-status container.
          uiControl: candidate.matches("button")
            && candidate.closest("[data-streaming-response-status]") === null,
        }))
        .filter(block => block.text.length > 0)
        .forEach((block, index) => {
          const key = block.key ?? `${block.kind}:fallback:${index}`;
          const previous = traceByKey.get(key);
          if (!previous || block.text.length > previous.text.length) traceByKey.set(key, block);
        });
      const traceBlocks = [...traceByKey.values()].map((block, index, blocks) => ({
        ...block,
        ...(block.kind === "commentary" ? { complete: index < blocks.length - 1 } : {}),
      }));
      // A tool envelope is machine text. Carry it as one JSON string in one code
      // block so Markdown cannot consume $_, backslashes, CRs or literal tabs.
      // Decode only this presentation layer; the existing nonce/schema parser
      // remains responsible for admitting the complete semantic decision.
      let protectedToolFrame: string | null = null;
      // Fixed reason codes and lengths only: never persist a JSON parse message,
      // command text, attribute values or a decoded model response here.
      const toolFramePresentation: NonNullable<ChatGptResponseDomSnapshot["toolFramePresentation"]> = {
        reason: "renderer_count", rendererCount: renderedRoots.length,
      };
      if (renderedRoots.length === 1) {
        const renderer = renderedRoots[0]!;
        // Count every CODE, including hidden/inline ones: a second candidate is
        // ambiguous. The observed JSON widget may use DIV > CODE without PRE.
        const codeBlocks = [...renderer.querySelectorAll<HTMLElement>("code")];
        toolFramePresentation.codeBlockCount = codeBlocks.length;
        toolFramePresentation.reason = "code_count_or_hidden";
        const code = codeBlocks[0];
        const widget = code?.closest<HTMLElement>("div[data-markdown-copy][data-theme]");
        const widgetBody = widget?.children[1];
        const preformattedWidget = code && !code.closest("pre")
          && ["pre", "pre-wrap", "break-spaces"].includes(getComputedStyle(code).whiteSpace)
          && widget && renderer.contains(widget) && widget.children.length === 2
          && widget.firstElementChild?.matches("div[data-markdown-copy]")
          && widgetBody?.matches("div[dir]") && widgetBody.children.length === 1
          && widgetBody.firstElementChild === code
          && [...code.querySelectorAll<HTMLElement>("*")].every(node => (
            node.tagName === "SPAN" && (!node.textContent || visible(node))
          ));
        if (codeBlocks.length === 1 && code && visible(code)
          && (code.closest("pre") || preformattedWidget)) {
          toolFramePresentation.codeTextChars = (codeBlocks[0]!.textContent ?? "").length;
          const outside = renderer.cloneNode(true) as HTMLElement;
          // The observed renderer puts its JSON / localized generic code label in a sibling header,
          // outside <pre>. Discard only that owned presentation header; arbitrary
          // prose (including a standalone "JSON") must still reject the frame.
          const outsideCode = outside.querySelector("code");
          const codePresentation = outsideCode?.closest("[data-markdown-copy]");
          const headers = codePresentation
            ? [...codePresentation.children].filter(node => (
              node.matches("[data-markdown-copy]") && !node.contains(outsideCode!)
            )) : [];
          if (headers.length === 1 && codePresentation?.firstElementChild === headers[0]
            && codePresentation.querySelectorAll("code").length === 1
            && /^\s*(?:JSON|代码)\s*$/i.test(headers[0]!.textContent ?? "")
            && [...headers[0]!.querySelectorAll("*")].every(node => (
              /^(?:div|span|button|svg|path)$/i.test(node.tagName)
              // Sprite icons add a text-free SVG USE to the owned toolbar.
              // Do not admit HTML lookalikes, non-decorative SVG or extra text.
              || (node.localName === "use"
                && node.namespaceURI === "http://www.w3.org/2000/svg"
                && node.closest('svg[aria-hidden="true"]') !== null
                && !node.textContent?.trim())
            ))) {
            headers[0]!.remove();
          }
          // Remove only the selected literal. Leave other body/widget prose in
          // place so it cannot disappear along with a valid-looking JSON block.
          (outsideCode?.closest("pre") ?? outsideCode)?.remove();
          toolFramePresentation.outsideTextChars = (outside.textContent ?? "").trim().length;
          toolFramePresentation.reason = "outside_text";
          if (!(outside.textContent ?? "").trim()) {
            toolFramePresentation.reason = "invalid_json";
            try {
              const decoded: unknown = JSON.parse(codeBlocks[0]!.textContent ?? "");
              toolFramePresentation.reason = "not_tool_frame";
              if (decoded && typeof decoded === "object" && !Array.isArray(decoded)
                && "nonce" in decoded && typeof decoded.nonce === "string"
                && /^[a-f0-9]{32}$/.test(decoded.nonce)
                && "decision" in decoded
                && (decoded.decision === "tool_call" || decoded.decision === "tool_calls")) {
                // Keep the exact source, including duplicate members, so the
                // semantic parser can reject ambiguity rather than lose it to
                // JSON.stringify. This is presentation evidence, not admission.
                protectedToolFrame = codeBlocks[0]!.textContent ?? "";
                toolFramePresentation.reason = "protected";
              } else if (typeof decoded === "string"
                && /^\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:[a-f0-9]{32}\]\]\]\s*\[\[\[DECISION_TOOL_CALLS?\]\]\]/.test(decoded)) {
                protectedToolFrame = decoded;
                toolFramePresentation.reason = "protected";
              }
            } catch (error) {
              // Invalid/extra JSON is not repaired. It reaches the strict parser
              // unchanged and cannot masquerade as a decoded envelope.
              // V8 messages can quote command contents. Retain only allowlisted
              // categories and a bounded numeric offset, never the message itself.
              const message = error instanceof SyntaxError ? error.message : "";
              const kind = /^Bad control character in string literal in JSON/.test(message) ? "control_character"
                : /^Bad escaped character in JSON/.test(message) ? "invalid_escape"
                : /^Bad Unicode escape in JSON/.test(message) ? "invalid_unicode_escape"
                : /^Unterminated string in JSON/.test(message) ? "unterminated_string"
                : /^Unexpected non-whitespace character after JSON/.test(message) ? "trailing_content"
                : "unknown";
              const codeText = codeBlocks[0]!.textContent ?? "";
              const match = message.match(/ at position (\d+)(?: \(line \d+ column \d+\))?$/);
              const offset = match ? Number(match[1]) : NaN;
              const position = Number.isSafeInteger(offset) && offset >= 0 && offset <= codeText.length
                ? offset : undefined;
              const char = position === undefined ? undefined : codeText[position];
              const character = position === undefined ? "unknown"
                : position === codeText.length ? "end_of_input"
                : char === "\n" ? "line_feed" : char === "\r" ? "carriage_return" : char === "\t" ? "tab"
                : char === '"' ? "quote" : char === "\\" ? "backslash"
                : codeText.charCodeAt(position) < 0x20 ? "other_control" : "other";
              toolFramePresentation.jsonError = { kind, character,
                ...(position !== undefined ? { position } : {}) };
            }
          }
        }
      }
      return {
        responsePresent: true,
        visibleText: renderedRoots.map(candidate => candidate.innerText.trim()).filter(Boolean).join("\n\n"),
        protocolText: protectedToolFrame ?? renderedRoots
          .map(candidate => candidate.textContent?.trim() ?? "")
          .filter(Boolean)
          .join("\n\n"),
        toolFrameProtected: protectedToolFrame !== null,
        toolFramePresentation,
        fullHtml: renderedRoots.map(candidate => markdownCopy(candidate).innerHTML).join(""),
        markdownSegments,
        completionActionVisible: completionAction !== undefined,
        traceBlocks,
      };
    }, CHATGPT_COMPLETION_ACTION_SELECTOR, { timeout: 2_000 }).catch(() => {
      if (responseTurn.page().isClosed()) {
        throw new Error("ChatGPT browser tab was closed; the Codex turn was terminated");
      }
      return absentResponseDomSnapshot();
    });
    snapshot.traceBlocks = snapshot.traceBlocks.filter(block => !isChatGptTraceControl(block));
    return snapshot;
  }

  private async stalledTurnDiagnostic(page: Page, responseTurn: Locator): Promise<string> {
    const responseState = await responseTurn.count()
      ? await responseTurn.evaluate(element => {
        const root = element as HTMLElement;
        const descriptors = [...root.querySelectorAll<HTMLElement>("[role], [data-testid], button, [aria-label]")]
          .filter(candidate => {
            const style = getComputedStyle(candidate);
            return style.visibility !== "hidden" && style.display !== "none";
          })
          .slice(-80)
          .map(candidate => ({
            tag: candidate.tagName.toLowerCase(),
            role: candidate.getAttribute("role"),
            testId: candidate.getAttribute("data-testid"),
            ariaLabelChars: candidate.getAttribute("aria-label")?.length ?? 0,
            titleChars: candidate.getAttribute("title")?.length ?? 0,
            textChars: candidate.innerText.trim().length,
          }));
        return {
          textChars: root.innerText.trim().length,
          htmlChars: root.innerHTML.length,
          descriptors,
        };
      })
      : { text: "", descriptors: [] };
    const overlays = await page.locator('[role="dialog"], [role="alert"], [role="status"]').evaluateAll(elements => (
      elements
        .filter(element => {
          const candidate = element as HTMLElement;
          const style = getComputedStyle(candidate);
          return style.visibility !== "hidden" && style.display !== "none";
        })
        .slice(-30)
        .map(element => {
          const candidate = element as HTMLElement;
          return {
            role: candidate.getAttribute("role"),
            testId: candidate.getAttribute("data-testid"),
            ariaLabelChars: candidate.getAttribute("aria-label")?.length ?? 0,
            textChars: candidate.innerText.trim().length,
          };
        })
    )).catch(() => [] as Array<Record<string, string | null>>);
    return redactChatGptUiDiagnostic(JSON.stringify({ response: responseState, overlays }));
  }

  private retainLauncherAcquisitionFailure(
    originalError: unknown,
    traceId?: string,
    acquisitionPromise?: Promise<unknown>,
  ): ChatGptWebAdapterError {
    const failure = Object.assign(new ChatGptWebAdapterError(
      "Launcher browser acquisition cleanup is unconfirmed; the original operation must not be replayed",
      {
        status: 503,
        errorType: "server_error",
        code: "chatgpt_launcher_turn_end_unconfirmed",
        retryable: false,
        metadata: { traceId, browserTurnId: traceId, phase: "browser_page", cleanupConfirmed: false,
          acquisitionPending: acquisitionPromise !== undefined, responseRetained: false },
      },
    ), { originalError, acquisitionPromise, cause: originalError });
    this.launcherTurnEndFailure ??= failure;
    return failure;
  }

  private async runExclusive(turn: BrowserTurn): Promise<string> {
    if (this.launcherTurnEndFailure) throw this.launcherTurnEndFailure;
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (this.config.browserHost !== "launcher") return this.runBrowserTurn(turn);

    const lease = await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
      phase: "start",
      traceId: turn.traceId,
      helperPid: process.pid,
    });
    const surfaceId = lease.surfaceId;
    if (!surfaceId) throw new Error("Launcher did not lease a browser tab for the ChatGPT turn");
    let terminal: "completed" | "failed" | "aborted" = "completed";
    let terminalMessage: string | undefined;
    let originalError: unknown;
    let browserFailed = false;
    let responseText: string | undefined;
    try {
      responseText = await this.runBrowserTurn(turn, surfaceId);
    } catch (error) {
      if (error instanceof LauncherBrowserConnectionCleanupError) {
        throw this.retainLauncherAcquisitionFailure(error, turn.traceId);
      }
      if (error instanceof ChatGptWebAdapterError && error.code === "chatgpt_launcher_turn_end_unconfirmed") {
        throw error;
      }
      browserFailed = true;
      originalError = error;
      terminal = error instanceof DOMException && error.name === "AbortError" ? "aborted" : "failed";
      terminalMessage = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
    }
    try {
      await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
        phase: "end",
        traceId: turn.traceId,
        helperPid: process.pid,
        status: terminal,
        ...(terminalMessage ? { message: terminalMessage } : {}),
      });
    } catch (controlError) {
      const failure = Object.assign(new ChatGptWebAdapterError(
        "Launcher turn cleanup is unconfirmed; the original result is retained and must not be replayed",
        {
          status: 503,
          errorType: "server_error",
          code: "chatgpt_launcher_turn_end_unconfirmed",
          retryable: false,
          metadata: {
            traceId: turn.traceId,
            browserTurnId: turn.traceId,
            terminalStatus: terminal,
            cleanupConfirmed: false,
            responseRetained: !browserFailed,
          },
        },
      ), { responseText, originalError, controlError, cause: browserFailed ? originalError : controlError });
      this.launcherTurnEndFailure ??= failure;
      throw failure;
    }
    if (browserFailed) throw originalError;
    return responseText!;
  }

  private async runBrowserTurn(turn: BrowserTurn, launcherSurfaceId?: string): Promise<string> {
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    const requestedMode = resolveChatGptWebModelMode(turn.modelId, turn.reasoning, turn.capabilities);
    const prepared = await turn.prepare();
    const diagnostics = new ChatGptBrowserDiagnostics(turn.traceId);
    let activeSupervisor: ProgressAwareBrowserTurnSupervisor | undefined;
    let turnConnection: Browser | undefined;
    let managedPage: Page | undefined;
    let completedResponse: string | undefined;
    let originalTurnError: unknown;
    let reportedTurnError: unknown;
    let diagnosticPage: Page | undefined;
    let outboundRequestPage: Page | undefined;
    let outboundRequestListener: ((request: Request) => void) | undefined;
    const outboundRequests: ChatGptOutboundRequestEvidence[] = [];
    const readiness = new ChatGptBrowserTurnReadiness(turn.traceId, (state, snapshot) => {
      console.info(`[chatgpt-web] browser readiness ${JSON.stringify({ traceId: turn.traceId, state, ...snapshot })}`);
      diagnostics.record(`readiness-${state}`, snapshot);
    });
    try {
      if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      const estimatedInputTokens = estimateCompiledChatGptWebInputTokens(prepared, turn.modelId);
      assertChatGptWebInputWithinContextWindow(
        estimatedInputTokens,
        requestedMode.effort,
      );
      const page = await this.runStage(turn.traceId, "browser_page", browserStageTimeouts.browserPage, async (abortSignal) => {
        if (!launcherSurfaceId) {
          const managed = await this.pageForNewTurn();
          if (abortSignal.aborted) {
            await managed.close().catch(() => {});
            throw new DOMException("ChatGPT browser page acquisition aborted", "AbortError");
          }
          return managed;
        }
        const connection = await connectLauncherBrowserHost(
          this.config.browserHostDescriptorPath!,
          browserStageTimeouts.browserPage,
          launcherSurfaceId,
          abortSignal,
        );
        if (abortSignal.aborted) {
          const error = new DOMException("ChatGPT browser page acquisition aborted", "AbortError");
          try { await connection.browser.close(); }
          catch (cleanupError) {
            throw new LauncherBrowserConnectionCleanupError(connection.browser, error, cleanupError);
          }
          throw error;
        }
        turnConnection = connection.browser;
        return connection.page;
      });
      if (!launcherSurfaceId) managedPage = page;
      if (launcherSurfaceId) await ensureChatGptOperationalViewport(page);
      diagnosticPage = page;
      readiness.transition("browser_ready");
      await diagnostics.capture(page, "browser-page-acquired");
      // Preserve human security challenges exactly as found. In particular, do not navigate the
      // dedicated page away before the operator can inspect or resolve the account warning.
      await throwIfChatGptSecurityChallenge(page);
      let transportPlan = createLosslessTransportPlan(
        prepared.text,
        turn.traceId,
        turn.forceTransportTier ? { forceTier: turn.forceTransportTier } : {},
      );
      if (
        transportPlan.tier === "attachment"
        && transportPlan.files.length + prepared.images.length > CHATGPT_MAX_INPUT_IMAGES
      ) {
        transportPlan = createLosslessTransportPlan(prepared.text, turn.traceId, { forceTier: "zip" });
      }
      const sourceIntegrity = promptIntegrity(prepared.text);
      diagnostics.record("lossless-transport-plan", {
        tier: transportPlan.tier,
        preferredDirectMaxChars: CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_CHARS,
        preferredDirectMaxUtf8Bytes: CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_UTF8_BYTES,
        sourceCharLength: sourceIntegrity.charLength,
        sourceUtf8ByteLength: sourceIntegrity.byteLength,
        sourceSha256: sourceIntegrity.sha256,
        manifestRequestId: transportPlan.manifest.request_id,
        manifestHeadSentinel: transportPlan.manifest.head_sentinel,
        manifestTailSentinel: transportPlan.manifest.tail_sentinel,
        transportFileNames: transportPlan.files.map(file => file.name),
        semanticCompactionApplied: false,
      });
      outboundRequestPage = page;
      outboundRequestListener = request => {
        const evidence = outboundRequestEvidence(request, transportPlan);
        if (evidence) outboundRequests.push(evidence);
      };
      page.on("request", outboundRequestListener);
      console.info(
        `[chatgpt-web] browser turn ${turn.traceId} opened (transport=${transportPlan.tier}, promptChars=${prepared.text.length}, promptUtf8Bytes=${sourceIntegrity.byteLength}, promptSha256=${sourceIntegrity.sha256}, contextChars=${prepared.contextTransport?.finalContextChars ?? prepared.text.length}, originalContextChars=${prepared.contextTransport?.originalContextChars ?? prepared.text.length}, compactedToolResults=${prepared.contextTransport?.compactedToolResults ?? 0}, estimatedInputTokens=${estimatedInputTokens}, images=${prepared.images.length})`,
      );
      try {
        await this.runStage(turn.traceId, "temporary_chat_navigation", browserStageTimeouts.navigation, () => (
          page.goto(CHATGPT_TEMPORARY_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 })
            .then(() => undefined)
            .catch(error => { throw classifyPreSubmitBrowserError(error, turn.traceId, "temporary_chat_navigation"); })
        ));
      } catch (error) {
        throw classifyPreSubmitBrowserError(error, turn.traceId, "temporary_chat_navigation");
      }
      await diagnostics.capture(page, "temporary-chat-navigation-complete");
      try {
        await this.runStage(turn.traceId, "composer_ready", browserStageTimeouts.composerReady, async () => {
          try {
            // Anonymous Temporary Chat can render a composer-like surface. Reject explicit
            // signed-out evidence before waiting on the editor so an expired login cannot enter
            // the browser/component recovery ladder as a retryable composer hydration failure.
            await assertNoVisibleChatGptAccountEntry(page);
            await throwIfChatGptSecurityChallenge(page);
            await this.activeComposer(page);
            await assertAuthenticatedChatGptWebPage(page);
          } catch (error) {
            throw classifyPreSubmitBrowserError(error, turn.traceId, "composer_ready");
          }
        });
      } catch (error) {
        throw classifyPreSubmitBrowserError(error, turn.traceId, "composer_ready");
      }
      await diagnostics.capture(page, "composer-ready");
      readiness.transition("page_ready");
      await this.runStage(turn.traceId, "session_verification", browserStageTimeouts.sessionVerification, async () => {
        try {
          await throwIfChatGptSessionFailureAlert(page);
          await throwIfChatGptSecurityChallenge(page);
          await assertAuthenticatedChatGptWebPage(page);
          await assertTemporaryChatPage(page);
        } catch (error) {
          throw classifyPreSubmitBrowserError(error, turn.traceId, "session_verification");
        }
      });
      await diagnostics.capture(page, "session-verified");
      readiness.transition("auth_ready");
      let mode = await this.runStage(turn.traceId, "effort_selection", browserStageTimeouts.effortSelection, () => (
        this.selectModelAndEffort(
          page,
          turn.modelId,
          turn.reasoning,
          turn.capabilities,
          checkpoint => diagnostics.capture(page, checkpoint),
        )
      ));
      await diagnostics.capture(page, "effort-selection-complete");
      readiness.transition("model_selector_ready");
      await this.runStage(
        turn.traceId,
        "lossless_transport",
        browserStageTimeouts.losslessTransport,
        async () => {
          for (;;) {
            try {
              await this.attachTransportPlan(page, prepared, transportPlan, mode.localTools, diagnostics);
              break;
            } catch (error) {
              const directIntegrityFailure = transportPlan.tier === "direct"
                && error instanceof ChatGptPromptIntegrityError;
              const plainAttachmentFailure = transportPlan.tier === "attachment"
                && error instanceof ChatGptPromptAttachmentError
                && error.attachmentKind === "context";
              if (!directIntegrityFailure && !plainAttachmentFailure) {
                throw classifyPreSubmitBrowserError(error, turn.traceId, "lossless_transport");
              }

              const nextTier = losslessTransportFallbackTier(
                transportPlan.tier,
                directIntegrityFailure ? "composer-integrity" : "context-attachment-rejected",
              );
              if (!nextTier) throw error;
              console.warn(
                `[chatgpt-web] browser turn ${turn.traceId} lossless transport fallback`
                + ` from=${transportPlan.tier} to=${nextTier}`
                + ` reason=${error instanceof Error ? error.name : "unknown"}`,
              );
              await diagnostics.capture(page, `${transportPlan.tier}-transport-fallback`, error);
              transportPlan = createLosslessTransportPlan(prepared.text, turn.traceId, { forceTier: nextTier });
              if (
                transportPlan.tier === "attachment"
                && transportPlan.files.length + prepared.images.length > CHATGPT_MAX_INPUT_IMAGES
              ) {
                transportPlan = createLosslessTransportPlan(prepared.text, turn.traceId, { forceTier: "zip" });
              }
              diagnostics.record("lossless-transport-fallback-plan", {
                tier: transportPlan.tier,
                sourceCharLength: transportPlan.manifest.charLength,
                sourceUtf8ByteLength: transportPlan.manifest.byteLength,
                sourceSha256: transportPlan.manifest.sha256,
                transportFileNames: transportPlan.files.map(file => file.name),
                semanticCompactionApplied: false,
              });
              mode = await this.resetTransportSurface(page, turn, diagnostics);
            }
          }
        },
      );
      console.info(
        `[chatgpt-web] browser turn ${turn.traceId} lossless transport ready`
        + ` tier=${transportPlan.tier} sourceSha256=${transportPlan.manifest.sha256}`,
      );
      const responseTurns = page.locator(CHATGPT_ASSISTANT_TURN_SELECTOR);
      const initialResponseTurnCount = await responseTurns.count();
      const responseTurn = responseTurns.nth(initialResponseTurnCount);
      const userTurns = page.locator(CHATGPT_USER_TURN_SELECTOR);
      const initialUserTurnCount = await userTurns.count();
      let submissionEvidence: ChatGptSubmissionEvidence | undefined;
      await this.runStage(turn.traceId, "send", browserStageTimeouts.send, async (stageSignal) => {
        const composer = await this.activeComposer(page);
        const sendButton = composer
          .locator("xpath=ancestor::form[1]")
          .locator(CHATGPT_SEND_BUTTON_SELECTOR).filter({ visible: true });
        await sendButton.waitFor({ state: "visible", timeout: browserStageTimeouts.send });
        if (!await sendButton.isEnabled()) {
          throw new Error("ChatGPT send button is disabled after the complete prompt was attached");
        }
        await settleChatGptUi();
        await diagnostics.capture(page, "send-ready");
        await throwIfChatGptSessionFailureAlert(page);
        await throwIfChatGptSecurityChallenge(page);
        readiness.transition("turn_ready");
        readiness.assertTurnReady();
        await sendButton.press("Enter");
        const evidence = await this.waitForSubmissionAccepted(
          page,
          userTurns,
          responseTurns,
          responseTurn,
          initialUserTurnCount,
          initialResponseTurnCount,
          stageSignal,
        );
        submissionEvidence = evidence;
        console.info(`[chatgpt-web] browser turn ${turn.traceId} submission accepted evidence=${evidence}`);
      });
      if (outboundRequestListener) {
        page.off("request", outboundRequestListener);
        outboundRequestListener = undefined;
      }
      diagnostics.record("outbound-request-integrity", {
        tier: transportPlan.tier,
        sourceSha256: transportPlan.manifest.sha256,
        outboundRequestCount: outboundRequests.length,
        composerTextFoundAsExactJsonValue: outboundRequests.some(request => request.composerTextExactJsonValue),
        exactTransportFilesObserved: [...new Set(outboundRequests.flatMap(request => request.exactTransportFiles))],
        requests: outboundRequests.slice(-50),
      });
      turn.onStateChange?.("SUBMITTED");
      if (submissionEvidence === "generation_running") turn.onStateChange?.("GENERATING");
      const sentAt = Date.now();
      const supervisor = new ProgressAwareBrowserTurnSupervisor(
        resolveBrowserTurnTimeoutProfile(turn.reasoning, this.config.turnTimeoutMs),
        undefined,
        transition => {
          console.info(`[chatgpt-web] browser supervisor ${JSON.stringify({
            traceId: turn.traceId,
            modelRoute: turn.modelId,
            adapterEffort: turn.reasoning ?? "high",
            state: transition.state,
            previousState: transition.previousState,
            reason: transition.reason,
            elapsedMs: transition.snapshot.elapsedMs,
            idleMs: transition.snapshot.idleMs,
            lastProgressKind: transition.snapshot.lastProgressKind,
            progressSequence: transition.snapshot.progressSequence,
          })}`);
          turn.onSupervisorTransition?.(transition);
        },
        snapshot => turn.onProgress?.(snapshot),
      );
      activeSupervisor = supervisor;
      supervisor.activate();
      await diagnostics.capture(page, "send-accepted");

      let lastHeartbeat = 0;
      let finalText = "";
      let sawRunning = submissionEvidence === "generation_running";
      let loggedCompletionWait = false;
      let capturedResponse = false;
      const visibleTrace = new ChatGptVisibleTraceTracker();
      const markdownBuffer = new ChatGptMarkdownBuffer();
      const completionTracker = new ChatGptCompletionTracker();
      const domHealthTracker = new ChatGptTurnDomHealthTracker();
      for (;;) {
        if (page.isClosed()) {
          throw new Error("ChatGPT browser tab was closed; the Codex turn was terminated");
        }
        if (turn.abortSignal?.aborted) {
          const stop = page.locator(CHATGPT_STOP_BUTTON_SELECTOR).filter({ visible: true });
          if (await stop.isVisible().catch(() => false)) await stop.press("Enter").catch(() => {});
          throw new DOMException("ChatGPT web turn aborted", "AbortError");
        }
        if (Date.now() - lastHeartbeat >= 10_000) {
          turn.onHeartbeat?.();
          lastHeartbeat = Date.now();
        }

        await throwIfChatGptSecurityChallenge(page);
        await throwIfChatGptSessionFailureAlert(page);
        await throwIfChatGptPromptTooLongAlert(responseTurn, {
          traceId: turn.traceId,
          tier: transportPlan.tier,
          sourceCharLength: sourceIntegrity.charLength,
          sourceUtf8ByteLength: sourceIntegrity.byteLength,
        });
        await throwIfChatGptTerminalErrorAlert(responseTurn);

        if (mode.localTools && await resolveChatGptToolConfirmation(
          page,
          this.config.appName,
          this.config.autoApproveToolCalls,
          turn.abortSignal,
          CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS,
          () => diagnostics.capture(page, "tool-confirmation-visible"),
        )) {
          await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
          continue;
        }

        const snapshot = await this.responseDomSnapshot(responseTurn);
        const stop = page.locator(CHATGPT_STOP_BUTTON_SELECTOR).filter({ visible: true });
        const running = await stop.isVisible().catch(() => false);
        if (running) {
          if (!sawRunning) turn.onStateChange?.("GENERATING");
          sawRunning = true;
        }
        supervisor.observe({
          visibleText: snapshot.visibleText,
          reasoningText: snapshot.traceBlocks.map(block => `${block.kind}:${block.text}`).join("\n"),
          ...(turn.responseTextMode === "visible-text"
            ? { relayText: snapshot.visibleText }
            : turn.responseTextMode === "protocol-text"
              ? { relayText: snapshot.protocolText }
              : {}),
          generationState: running
            ? "GENERATING"
            : snapshot.responsePresent
              ? "RESPONSE_PRESENT"
              : "AWAITING_RESPONSE",
          completionEvidence: snapshot.completionActionVisible ? "COMPLETION_ACTION_VISIBLE" : "",
        });
        if (snapshot.responsePresent) {
          if (!capturedResponse) {
            capturedResponse = true;
            await diagnostics.capture(page, "response-visible");
          }
          const serializeAsMarkdown = turn.responseTextMode === undefined
            || turn.responseTextMode === "markdown";
          const textDelta = serializeAsMarkdown
            ? markdownBuffer.observe(snapshot.markdownSegments)
            : "";
          for (const trace of visibleTrace.observe(snapshot.traceBlocks, snapshot.completionActionVisible)) {
            if (trace.kind === "commentary") turn.onCommentary?.(trace.text, trace.continuation === true);
            else turn.onReasoningSummary?.(trace.text, trace.continuation === true);
          }
          if (textDelta) turn.onTextDelta(textDelta);
          const domError = domHealthTracker.update({
            responsePresent: snapshot.responsePresent,
            running,
            generationWasObserved: sawRunning,
            currentText: snapshot.visibleText,
            completionActionVisible: snapshot.completionActionVisible,
          });
          if (domError) throw new Error(domError);
          if (completionTracker.update({
            responsePresent: snapshot.responsePresent,
            running,
            currentText: snapshot.visibleText,
            currentHtml: snapshot.fullHtml,
            completionActionVisible: snapshot.completionActionVisible,
          })) {
            supervisor.complete();
            if (snapshot.visibleText === "api_tool unavailable") {
              throw new Error("ChatGPT selected mode rejected the Codex Native MCP tool (api_tool unavailable)");
            }
            if (turn.responseTextMode === "visible-text") {
              finalText = snapshot.visibleText;
              break;
            }
            if (turn.responseTextMode === "protocol-text") {
              if (!snapshot.toolFrameProtected) {
                const structure = await this.responsePresentationDiagnostic(responseTurn)
                  .catch(() => ({ unavailable: true }));
                diagnostics.record("protocol-presentation-structure", {
                  structure, presentation: snapshot.toolFramePresentation,
                });
              }
              finalText = chatGptProtocolTextFromDom(
                snapshot.protocolText, snapshot.fullHtml, snapshot.toolFrameProtected,
                snapshot.toolFramePresentation,
              );
              break;
            }
            const final = markdownBuffer.finish();
            if (!final.markdown && snapshot.visibleText) {
              throw new Error("ChatGPT completed with visible text that could not be serialized as Markdown");
            }
            if (final.delta) turn.onTextDelta(final.delta);
            finalText = final.markdown;
            break;
          }
          if (!loggedCompletionWait && Date.now() - sentAt >= 30_000) {
            loggedCompletionWait = true;
            await diagnostics.capture(page, "response-stalled-30s");
            const diagnostic = await this.stalledTurnDiagnostic(page, responseTurn).catch(error => JSON.stringify({
              diagnosticError: error instanceof Error ? error.message : String(error),
            }));
            console.warn(
              `[chatgpt-web] waiting for completed-turn evidence (running=${running}, sawRunning=${sawRunning}, textChars=${snapshot.visibleText.length}, completionActionVisible=${snapshot.completionActionVisible}, ui=${diagnostic})`,
            );
          }
        } else {
          const domError = domHealthTracker.update({
            responsePresent: false,
            running,
            generationWasObserved: sawRunning,
            currentText: "",
            completionActionVisible: false,
          });
          if (domError) throw new Error(domError);
          if (!loggedCompletionWait && Date.now() - sentAt >= 30_000) {
            loggedCompletionWait = true;
            const structure = await captureFailureResponseDom(page, true)
              .catch(() => ({ unavailable: true }));
            diagnostics.record("response-unmatched-30s", { running, sawRunning, structure });
          }
        }
        const supervision = supervisor.evaluate();
        if (supervision.type === "diagnostic_probe") {
          // Passing a diagnostic marker enables the deep response DOM + accessibility capture;
          // it is not surfaced as a turn failure unless the observation window also expires.
          await diagnostics.capture(page, "stall-suspected", new Error("semantic stall diagnostic probe"));
          const diagnostic = await this.stalledTurnDiagnostic(page, responseTurn).catch(error => JSON.stringify({
            diagnosticError: error instanceof Error ? error.message : String(error),
          }));
          console.warn(`[chatgpt-web] browser stall diagnostic ${JSON.stringify({
            traceId: turn.traceId,
            elapsedMs: supervision.snapshot.elapsedMs,
            idleMs: supervision.snapshot.idleMs,
            progressSequence: supervision.snapshot.progressSequence,
            ui: diagnostic,
          })}`);
        } else if (supervision.type === "confirmed_stall") {
          const metadata = {
            traceId: turn.traceId,
            browserTurnId: turn.traceId,
            phase: "post-submit",
            modelRoute: turn.modelId,
            adapterEffort: turn.reasoning ?? "high",
            elapsedMs: supervision.snapshot.elapsedMs,
            idleMs: supervision.snapshot.idleMs,
            lastMeaningfulProgressAt: supervision.snapshot.lastMeaningfulProgressAt,
            lastProgressKind: supervision.snapshot.lastProgressKind,
            progressSequence: supervision.snapshot.progressSequence,
          };
          throw new ChatGptWebAdapterError(
            `ChatGPT browser turn confirmed stalled after semantic idle observation`
            + ` (trace=${turn.traceId}, elapsedMs=${supervision.snapshot.elapsedMs}, idleMs=${supervision.snapshot.idleMs}, progressSequence=${supervision.snapshot.progressSequence})`,
            { status: 504, errorType: "server_error", code: "chatgpt_browser_idle_timeout", retryable: true, metadata },
          );
        } else if (supervision.type === "absolute_safety_cap") {
          const metadata = {
            traceId: turn.traceId,
            browserTurnId: turn.traceId,
            phase: "post-submit",
            modelRoute: turn.modelId,
            adapterEffort: turn.reasoning ?? "high",
            elapsedMs: supervision.snapshot.elapsedMs,
            idleMs: supervision.snapshot.idleMs,
            lastMeaningfulProgressAt: supervision.snapshot.lastMeaningfulProgressAt,
            lastProgressKind: supervision.snapshot.lastProgressKind,
            progressSequence: supervision.snapshot.progressSequence,
          };
          throw new ChatGptWebAdapterError(
            `ChatGPT browser turn reached its absolute safety cap`
            + ` (trace=${turn.traceId}, elapsedMs=${supervision.snapshot.elapsedMs}, idleMs=${supervision.snapshot.idleMs}, progressSequence=${supervision.snapshot.progressSequence})`,
            { status: 504, errorType: "server_error", code: "chatgpt_browser_absolute_safety_cap", retryable: false, metadata },
          );
        }
        await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
      }

      if (this.context && this.config.browserHost === "managed-chrome") {
        const state = await this.context.storageState();
        atomicWriteFile(this.config.storageStatePath, `${JSON.stringify(state)}\n`);
      }
      await diagnostics.capture(page, "turn-completed");
      console.info(`[chatgpt-web] browser turn ${turn.traceId} completed (markdownChars=${finalText.length})`);
      completedResponse = finalText;
      return finalText;
    } catch (error) {
      originalTurnError = error;
      let reportedError = error;
      if (!activeSupervisor) {
        reportedError = classifyPreSubmitBrowserError(error, turn.traceId, "lossless_transport");
      }
      if (activeSupervisor && ["ACTIVE", "SUSPECTED_STALL"].includes(activeSupervisor.currentState())) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof DOMException && error.name === "AbortError") {
          activeSupervisor.abandon("caller aborted BrowserTurn");
        } else if (isChatGptBrowserTransportFailureMessage(message)) {
          activeSupervisor.transportError("browser transport became unavailable");
          if (!(error instanceof ChatGptWebAdapterError)) {
            const snapshot = activeSupervisor.currentSnapshot();
            reportedError = new ChatGptWebAdapterError(message, {
              status: 502,
              errorType: "server_error",
              code: "chatgpt_browser_transport_error",
              retryable: true,
              metadata: {
                traceId: turn.traceId,
                browserTurnId: turn.traceId,
                phase: "post-submit",
                modelRoute: turn.modelId,
                adapterEffort: turn.reasoning ?? "high",
                elapsedMs: snapshot.elapsedMs,
                idleMs: snapshot.idleMs,
                lastMeaningfulProgressAt: snapshot.lastMeaningfulProgressAt,
                lastProgressKind: snapshot.lastProgressKind,
                progressSequence: snapshot.progressSequence,
              },
            });
          }
        } else {
          activeSupervisor.explicitError(error instanceof ChatGptWebAdapterError ? error.code : "browser_turn_error");
          if (!(error instanceof ChatGptWebAdapterError)) {
            const snapshot = activeSupervisor.currentSnapshot();
            reportedError = new ChatGptWebAdapterError(message, {
              status: 502,
              errorType: "server_error",
              code: "chatgpt_browser_explicit_error",
              retryable: false,
              metadata: {
                traceId: turn.traceId,
                browserTurnId: turn.traceId,
                phase: "post-submit",
                modelRoute: turn.modelId,
                adapterEffort: turn.reasoning ?? "high",
                elapsedMs: snapshot.elapsedMs,
                idleMs: snapshot.idleMs,
                lastMeaningfulProgressAt: snapshot.lastMeaningfulProgressAt,
                lastProgressKind: snapshot.lastProgressKind,
                progressSequence: snapshot.progressSequence,
              },
            });
          }
        }
      }
      reportedTurnError = reportedError;
      if (diagnosticPage && !diagnosticPage.isClosed()) {
        await diagnostics.capture(diagnosticPage, "turn-failed", reportedError);
      }
      throw reportedError;
    } finally {
      if (outboundRequestPage && outboundRequestListener) {
        outboundRequestPage.off("request", outboundRequestListener);
      }
      prepared.release();
      if (turnConnection) {
        try {
          await turnConnection.close();
        } catch (cleanupError) {
          const failure = Object.assign(new ChatGptWebAdapterError(
            "Launcher browser connection cleanup is unconfirmed; the original turn must not be replayed",
            {
              status: 503,
              errorType: "server_error",
              code: "chatgpt_launcher_turn_end_unconfirmed",
              retryable: false,
              metadata: { traceId: turn.traceId, browserTurnId: turn.traceId, phase: "browser_cleanup",
                cleanupConfirmed: false, responseRetained: completedResponse !== undefined },
            },
          ), { responseText: completedResponse, originalError: originalTurnError, reportedError: reportedTurnError,
            cleanupError, turnConnection, cause: originalTurnError ?? cleanupError });
          this.launcherTurnEndFailure ??= failure;
          throw failure;
        }
      } else if (managedPage && !managedPage.isClosed()) {
        await managedPage.close().catch(error => {
          console.error(
            `[chatgpt-web] failed to close managed browser tab for ${turn.traceId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    }
  }
}

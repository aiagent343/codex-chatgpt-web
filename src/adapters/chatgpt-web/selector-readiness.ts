import { ChatGptWebAdapterError } from "./adapter-error";

export const CHATGPT_SELECTOR_READY_TIMEOUT_MS = 90_000;
export const CHATGPT_SELECTOR_READY_STALL_MS = 20_000;
export const CHATGPT_SELECTOR_READY_POLL_MS = 100;

export type ChatGptSemanticSelectorState =
  | "WAITING_PAGE_READY"
  | "WAITING_MODEL_CONTROL"
  | "APPLYING_MODEL"
  | "VERIFYING_MODEL"
  | "WAITING_EFFORT_CONTROL"
  | "APPLYING_EFFORT"
  | "VERIFYING_EFFORT"
  | "READY_TO_SUBMIT";

export type ChatGptSemanticControlKind = "model" | "effort";

export interface ChatGptSemanticControlProbe<T> {
  value?: T;
  /**
   * A bounded, non-sensitive description of observable DOM progress. A changed token refreshes the
   * idle deadline, while the absolute deadline remains fixed for the entire selector transaction.
   */
  progressToken: string;
}

export interface ChatGptSemanticSelectorSupervisorOptions {
  timeoutMs?: number;
  stallMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  onTransition?: (state: ChatGptSemanticSelectorState) => void;
}

/**
 * Progress-aware, absolutely bounded readiness gate shared by model and reasoning-effort controls.
 * The probe is invoked again on every poll; callers must resolve fresh locators rather than retain
 * an ElementHandle across SPA rerenders, Temporary Chat recreation, or browser reconnection.
 */
export class ChatGptSemanticSelectorSupervisor {
  readonly timeoutMs: number;
  readonly stallMs: number;
  readonly pollMs: number;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly onTransition?: (state: ChatGptSemanticSelectorState) => void;
  private readonly startedAt: number;
  private readonly absoluteDeadline: number;
  private lastProgressAt: number;
  private lastProgressToken: string | undefined;
  private currentState: ChatGptSemanticSelectorState | undefined;

  constructor(options: ChatGptSemanticSelectorSupervisorOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CHATGPT_SELECTOR_READY_TIMEOUT_MS;
    this.stallMs = options.stallMs ?? CHATGPT_SELECTOR_READY_STALL_MS;
    this.pollMs = options.pollMs ?? CHATGPT_SELECTOR_READY_POLL_MS;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
    this.onTransition = options.onTransition;
    this.startedAt = this.now();
    this.absoluteDeadline = this.startedAt + this.timeoutMs;
    this.lastProgressAt = this.startedAt;
  }

  get state(): ChatGptSemanticSelectorState | undefined {
    return this.currentState;
  }

  transition(state: ChatGptSemanticSelectorState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    this.onTransition?.(state);
  }

  progress(progressToken: string): void {
    if (progressToken === this.lastProgressToken) return;
    this.lastProgressToken = progressToken;
    this.lastProgressAt = this.now();
  }

  async waitFor<T>(
    kind: ChatGptSemanticControlKind,
    probe: () => Promise<ChatGptSemanticControlProbe<T>>,
    waitingState: ChatGptSemanticSelectorState,
  ): Promise<T> {
    this.transition(waitingState);
    while (true) {
      const result = await probe();
      this.progress(result.progressToken);
      if (result.value !== undefined) return result.value;

      const now = this.now();
      const absoluteTimedOut = now >= this.absoluteDeadline;
      const stalled = now - this.lastProgressAt >= this.stallMs;
      if (absoluteTimedOut || stalled) {
        const label = kind === "model" ? "MODEL_SELECTOR_TIMEOUT" : "EFFORT_SELECTOR_TIMEOUT";
        const code = kind === "model" ? "chatgpt_model_selector_timeout" : "chatgpt_effort_selector_timeout";
        throw new ChatGptWebAdapterError(
          `${label}: ChatGPT ${kind} selector did not become ready`
          + ` (state=${this.currentState}; elapsedMs=${now - this.startedAt};`
          + ` idleMs=${now - this.lastProgressAt}; timeoutMs=${this.timeoutMs}; stallMs=${this.stallMs})`,
          { status: 504, errorType: "server_error", code, retryable: true },
        );
      }
      await this.sleep(Math.min(this.pollMs, Math.max(1, this.absoluteDeadline - now)));
    }
  }
}

import { createHash } from "node:crypto";

export type BrowserTurnStallState =
  | "SUBMITTED"
  | "ACTIVE"
  | "SUSPECTED_STALL"
  | "CONFIRMED_STALL"
  | "EXPLICIT_ERROR"
  | "TRANSPORT_ERROR"
  | "RECOVERING"
  | "COMPLETED"
  | "ABANDONED";

export type BrowserProgressKind =
  | "submission"
  | "assistant_text_growth"
  | "reasoning_growth"
  | "relay_frame_growth"
  | "network_semantic_data"
  | "tool_decision"
  | "completion_evidence"
  | "generation_state_transition";

export interface MonotonicClock {
  now(): number;
  wallNow(): number;
}

export const SYSTEM_MONOTONIC_CLOCK: MonotonicClock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
};

export interface BrowserTurnTimeoutProfile {
  idleTimeoutMs: number;
  absoluteSafetyCapMs: number;
  diagnosticObservationMs: number;
}

export const CHATGPT_BROWSER_TIMEOUT_PROFILES: Readonly<Record<string, BrowserTurnTimeoutProfile>> = {
  low: { idleTimeoutMs: 90_000, absoluteSafetyCapMs: 10 * 60_000, diagnosticObservationMs: 15_000 },
  medium: { idleTimeoutMs: 120_000, absoluteSafetyCapMs: 15 * 60_000, diagnosticObservationMs: 15_000 },
  high: { idleTimeoutMs: 180_000, absoluteSafetyCapMs: 30 * 60_000, diagnosticObservationMs: 15_000 },
  xhigh: { idleTimeoutMs: 240_000, absoluteSafetyCapMs: 45 * 60_000, diagnosticObservationMs: 15_000 },
  max: { idleTimeoutMs: 240_000, absoluteSafetyCapMs: 45 * 60_000, diagnosticObservationMs: 15_000 },
};

export function resolveBrowserTurnTimeoutProfile(
  effort: string | undefined,
  absoluteSafetyCapOverrideMs?: number,
): BrowserTurnTimeoutProfile {
  const base = CHATGPT_BROWSER_TIMEOUT_PROFILES[effort ?? "high"] ?? CHATGPT_BROWSER_TIMEOUT_PROFILES.high!;
  return {
    ...base,
    ...(absoluteSafetyCapOverrideMs === undefined
      ? {}
      : { absoluteSafetyCapMs: absoluteSafetyCapOverrideMs }),
  };
}

export interface BrowserProgressSnapshot {
  submittedAt: string;
  elapsedMs: number;
  idleMs: number;
  lastMeaningfulProgressAt: string;
  lastVisibleTextHash: string;
  lastVisibleTextLength: number;
  lastReasoningHash: string;
  lastReasoningLength: number;
  lastRelayHash: string;
  lastRelayLength: number;
  lastGenerationSemanticState: string;
  lastCompletionEvidence: string;
  lastNetworkSemanticProgressAt: string | null;
  lastProgressKind: BrowserProgressKind;
  progressSequence: number;
  state: BrowserTurnStallState;
}

export interface BrowserTurnStateTransition {
  state: BrowserTurnStallState;
  previousState?: BrowserTurnStallState;
  timestamp: string;
  reason: string;
  snapshot: BrowserProgressSnapshot;
}

export interface BrowserSemanticObservation {
  visibleText: string;
  reasoningText: string;
  relayText?: string;
  generationState: string;
  completionEvidence: string;
  networkSemanticSequence?: number;
  toolDecisionSequence?: number;
}

export type BrowserTurnSupervisionDecision =
  | { type: "continue" }
  | { type: "diagnostic_probe"; snapshot: BrowserProgressSnapshot }
  | { type: "confirmed_stall"; snapshot: BrowserProgressSnapshot }
  | { type: "absolute_safety_cap"; snapshot: BrowserProgressSnapshot };

function hash(text: string): string {
  return text ? createHash("sha256").update(text).digest("hex") : "";
}

function grew(previous: string, next: string): boolean {
  return next.length > previous.length && next.startsWith(previous);
}

export class ProgressAwareBrowserTurnSupervisor {
  private state: BrowserTurnStallState = "SUBMITTED";
  private readonly submittedMono: number;
  private readonly submittedWall: number;
  private lastProgressMono: number;
  private lastProgressWall: number;
  private suspectedAtMono?: number;
  private visibleText = "";
  private reasoningText = "";
  private relayText = "";
  private generationState = "SUBMITTED";
  private completionEvidence = "";
  private networkSemanticSequence = 0;
  private toolDecisionSequence = 0;
  private networkProgressWall?: number;
  private lastProgressKind: BrowserProgressKind = "submission";
  private progressSequence = 1;

  constructor(
    readonly profile: BrowserTurnTimeoutProfile,
    private readonly clock: MonotonicClock = SYSTEM_MONOTONIC_CLOCK,
    private readonly onTransition?: (transition: BrowserTurnStateTransition) => void,
    private readonly onProgress?: (snapshot: BrowserProgressSnapshot) => void,
  ) {
    this.submittedMono = clock.now();
    this.submittedWall = clock.wallNow();
    this.lastProgressMono = this.submittedMono;
    this.lastProgressWall = this.submittedWall;
  }

  activate(reason = "submission accepted"): void {
    if (this.state === "SUBMITTED") this.transition("ACTIVE", reason);
  }

  observe(observation: BrowserSemanticObservation): BrowserProgressSnapshot {
    let progress: BrowserProgressKind | undefined;
    if (observation.relayText !== undefined && grew(this.relayText, observation.relayText)) {
      progress = "relay_frame_growth";
    } else if (grew(this.visibleText, observation.visibleText)) {
      progress = "assistant_text_growth";
    } else if (grew(this.reasoningText, observation.reasoningText)) {
      progress = "reasoning_growth";
    } else if (observation.networkSemanticSequence !== undefined
      && observation.networkSemanticSequence > this.networkSemanticSequence) {
      progress = "network_semantic_data";
      this.networkProgressWall = this.clock.wallNow();
    } else if (observation.toolDecisionSequence !== undefined
      && observation.toolDecisionSequence > this.toolDecisionSequence) {
      progress = "tool_decision";
    } else if (observation.completionEvidence !== this.completionEvidence) {
      progress = "completion_evidence";
    } else if (observation.generationState !== this.generationState) {
      progress = "generation_state_transition";
    }

    this.visibleText = observation.visibleText;
    this.reasoningText = observation.reasoningText;
    this.relayText = observation.relayText ?? this.relayText;
    this.generationState = observation.generationState;
    this.completionEvidence = observation.completionEvidence;
    this.networkSemanticSequence = Math.max(this.networkSemanticSequence, observation.networkSemanticSequence ?? 0);
    this.toolDecisionSequence = Math.max(this.toolDecisionSequence, observation.toolDecisionSequence ?? 0);

    if (progress) this.recordProgress(progress);
    return this.snapshot();
  }

  evaluate(): BrowserTurnSupervisionDecision {
    const now = this.clock.now();
    if (now - this.submittedMono >= this.profile.absoluteSafetyCapMs) {
      this.transition("ABANDONED", "absolute safety cap reached");
      return { type: "absolute_safety_cap", snapshot: this.snapshot() };
    }
    if (now - this.lastProgressMono < this.profile.idleTimeoutMs) return { type: "continue" };
    if (this.state === "ACTIVE") {
      this.suspectedAtMono = now;
      this.transition("SUSPECTED_STALL", "semantic idle threshold reached");
      return { type: "diagnostic_probe", snapshot: this.snapshot() };
    }
    if (this.state === "SUSPECTED_STALL"
      && now - (this.suspectedAtMono ?? now) >= this.profile.diagnosticObservationMs) {
      this.transition("CONFIRMED_STALL", "diagnostic observation window had no meaningful progress");
      return { type: "confirmed_stall", snapshot: this.snapshot() };
    }
    return { type: "continue" };
  }

  explicitError(reason: string): void { this.transition("EXPLICIT_ERROR", reason); }
  transportError(reason: string): void { this.transition("TRANSPORT_ERROR", reason); }
  recovering(reason: string): void { this.transition("RECOVERING", reason); }
  abandon(reason: string): void { this.transition("ABANDONED", reason); }
  complete(reason = "completion evidence accepted"): void { this.transition("COMPLETED", reason); }
  currentState(): BrowserTurnStallState { return this.state; }
  currentSnapshot(): BrowserProgressSnapshot { return this.snapshot(); }

  private recordProgress(kind: BrowserProgressKind): void {
    this.lastProgressMono = this.clock.now();
    this.lastProgressWall = this.clock.wallNow();
    this.lastProgressKind = kind;
    this.progressSequence += 1;
    if (this.state === "SUSPECTED_STALL") {
      this.suspectedAtMono = undefined;
      this.transition("ACTIVE", `meaningful progress resumed: ${kind}`);
    }
    this.onProgress?.(this.snapshot());
  }

  private transition(next: BrowserTurnStallState, reason: string): void {
    if (this.state === next) return;
    const previousState = this.state;
    this.state = next;
    const transition = {
      state: next,
      previousState,
      timestamp: new Date(this.clock.wallNow()).toISOString(),
      reason,
      snapshot: this.snapshot(),
    } satisfies BrowserTurnStateTransition;
    this.onTransition?.(transition);
  }

  private snapshot(): BrowserProgressSnapshot {
    const nowMono = this.clock.now();
    return {
      submittedAt: new Date(this.submittedWall).toISOString(),
      elapsedMs: Math.max(0, nowMono - this.submittedMono),
      idleMs: Math.max(0, nowMono - this.lastProgressMono),
      lastMeaningfulProgressAt: new Date(this.lastProgressWall).toISOString(),
      lastVisibleTextHash: hash(this.visibleText),
      lastVisibleTextLength: this.visibleText.length,
      lastReasoningHash: hash(this.reasoningText),
      lastReasoningLength: this.reasoningText.length,
      lastRelayHash: hash(this.relayText),
      lastRelayLength: this.relayText.length,
      lastGenerationSemanticState: this.generationState,
      lastCompletionEvidence: this.completionEvidence,
      lastNetworkSemanticProgressAt: this.networkProgressWall === undefined
        ? null
        : new Date(this.networkProgressWall).toISOString(),
      lastProgressKind: this.lastProgressKind,
      progressSequence: this.progressSequence,
      state: this.state,
    };
  }
}

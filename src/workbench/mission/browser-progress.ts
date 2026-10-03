import type { BrowserProgressSnapshot, BrowserTurnStateTransition } from "../../adapters/chatgpt-web/stall-supervisor";
import type { MissionRepository } from "./repository";

export const MISSION_BROWSER_PROGRESS_CHECKPOINT_INTERVAL_MS = 30_000;

export interface MissionBrowserTurnIdentity {
  missionId: string;
  stepId: string;
  attemptId: string;
  browserTurnId: string;
  traceId: string;
  fencingToken: number;
}

/**
 * Durable, throttled adapter for a BrowserTurn that is explicitly owned by a Mission Attempt.
 * High-frequency DOM sampling stays in memory; only state changes and a bounded heartbeat enter
 * SQLite/outbox. Existing non-Mission BrowserTurns never instantiate this class.
 */
export class MissionBrowserProgressRecorder {
  private lastCheckpointElapsedMs = Number.NEGATIVE_INFINITY;
  private lastCheckpointSequence = 0;

  constructor(
    private readonly repository: MissionRepository,
    readonly identity: MissionBrowserTurnIdentity,
    private readonly checkpointIntervalMs = MISSION_BROWSER_PROGRESS_CHECKPOINT_INTERVAL_MS,
  ) {}

  submitted(snapshot: BrowserProgressSnapshot): void {
    this.checkpoint("BROWSER_TURN_SUBMITTED", snapshot, "browser turn submitted");
  }

  progress(snapshot: BrowserProgressSnapshot): boolean {
    const dueByTime = snapshot.elapsedMs - this.lastCheckpointElapsedMs >= this.checkpointIntervalMs;
    const majorMilestone = snapshot.progressSequence >= this.lastCheckpointSequence + 100;
    if (!dueByTime && !majorMilestone) return false;
    this.checkpoint("BROWSER_PROGRESS_SNAPSHOT", snapshot, "coalesced semantic progress");
    return true;
  }

  transition(transition: BrowserTurnStateTransition): void {
    const event = transition.state === "SUSPECTED_STALL"
      ? "BROWSER_STALL_SUSPECTED"
      : transition.state === "CONFIRMED_STALL"
        ? "BROWSER_STALL_CONFIRMED"
        : transition.state === "RECOVERING"
          ? "BROWSER_RECOVERY_STARTED"
          : ["COMPLETED", "ABANDONED", "EXPLICIT_ERROR", "TRANSPORT_ERROR"].includes(transition.state)
            ? "BROWSER_RECOVERY_RESULT"
            : undefined;
    if (!event) return;
    this.checkpoint(event, transition.snapshot, transition.reason);
  }

  private checkpoint(
    eventType: "BROWSER_TURN_SUBMITTED" | "BROWSER_PROGRESS_SNAPSHOT" | "BROWSER_STALL_SUSPECTED"
      | "BROWSER_STALL_CONFIRMED" | "BROWSER_RECOVERY_STARTED" | "BROWSER_RECOVERY_RESULT",
    snapshot: BrowserProgressSnapshot,
    reason: string,
  ): void {
    this.repository.checkpoint({
      missionId: this.identity.missionId,
      stepId: this.identity.stepId,
      attemptId: this.identity.attemptId,
      // schema v3 deliberately keeps its original CHECK constraint. Phase 2 Browser milestones
      // are an explicit subtype of the existing durable model-continuation checkpoint.
      eventType: "MODEL_CONTINUATION",
      state: {
        browserEvent: eventType,
        traceId: this.identity.traceId,
        browserTurnId: this.identity.browserTurnId,
        reason,
        snapshot,
      },
    }, this.identity.fencingToken);
    this.lastCheckpointElapsedMs = snapshot.elapsedMs;
    this.lastCheckpointSequence = snapshot.progressSequence;
  }
}

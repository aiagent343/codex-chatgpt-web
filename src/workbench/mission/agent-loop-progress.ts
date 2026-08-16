import type { MissionAttemptRecord, MissionCheckpointRecord, MissionOperationRecord } from "./types";

export const CODEX_AGENT_LOOP_STRUCTURAL_LIVENESS_STREAK = 3;
export const CODEX_AGENT_LOOP_STRUCTURAL_LIVENESS_MIN_AGE_MS = 2 * 60_000;
export const CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL_STREAK = 8;
export const CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL_MIN_AGE_MS = 10 * 60_000;

export type AgentLoopProgressKind =
  | "NEW_TOOL_CALL"
  | "NEW_TOOL_RESULT"
  | "NEW_MODEL_ITEM"
  | "NEW_STEP"
  | "NEW_FILESYSTEM_STATE"
  | "NEW_VERIFIER_RESULT"
  | "FINAL_CANDIDATE"
  | "STATE_ADVANCEMENT";

export type AgentLoopContinuationMode =
  | "NORMAL_CONTINUATION_TURN"
  | "STRUCTURAL_LIVENESS_CONTINUATION_TURN";

export interface AgentLoopProgressEvent {
  sequence: number;
  at: string;
  kind: AgentLoopProgressKind;
  operationId: string | null;
  attemptId: string | null;
}

export interface AgentLoopProgressSnapshot {
  lastMeaningfulProgressAt: string | null;
  lastMeaningfulProgressSequence: number;
  progressAgeMs: number | null;
  previousHandoffProgressSequence: number;
  noProgressHandoffStreak: number;
  progressReset: boolean;
  totalHandoffs: number;
  mode: AgentLoopContinuationMode;
  terminalNoProgress: boolean;
  progressEventsSincePreviousHandoff: AgentLoopProgressEvent[];
}

function state(checkpoint: MissionCheckpointRecord): Record<string, unknown> {
  return checkpoint.state && typeof checkpoint.state === "object" && !Array.isArray(checkpoint.state)
    ? checkpoint.state as Record<string, unknown> : {};
}

function isHandoff(checkpoint: MissionCheckpointRecord): boolean {
  return checkpoint.eventType === "MODEL_CONTINUATION"
    && state(checkpoint).missionEvent === "CODEX_AGENT_LOOP_HANDOFF_STARTED";
}

function numeric(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Convert durable runtime events into structural progress only. */
function structuralProgressKind(checkpoint: MissionCheckpointRecord): AgentLoopProgressKind | null {
  switch (checkpoint.eventType) {
    case "TOOL_DISPATCHED": return "NEW_TOOL_CALL";
    case "TOOL_COMPLETED": return "NEW_TOOL_RESULT";
    case "FILE_CHANGED": return "NEW_FILESYSTEM_STATE";
    case "PLAN_CREATED": return "NEW_MODEL_ITEM";
    case "STEP_STARTED": return "NEW_STEP";
    case "STEP_COMPLETED":
    case "ARTIFACT_READY": return "STATE_ADVANCEMENT";
    case "VERIFY_RESULT": return "NEW_VERIFIER_RESULT";
    case "MODEL_CONTINUATION": {
      const missionEvent = state(checkpoint).missionEvent;
      if (missionEvent === "TOOL_DISPATCH_STARTED") return "NEW_TOOL_CALL";
      if (missionEvent === "MODEL_FINAL_CANDIDATE") return "FINAL_CANDIDATE";
      if (missionEvent === "VERIFY_GAP_REPAIR_STARTED") return "NEW_VERIFIER_RESULT";
      return null;
    }
    // Requests, handoffs, statuses, retries, and recovery scheduling are activity, not progress.
    default: return null;
  }
}

/**
 * Derive liveness only from durable Mission structure. Tool names, commands, paths, stdout,
 * stderr, exit codes, and model hypotheses are deliberately never inspected here.
 */
export function deriveAgentLoopProgress(checkpoints: readonly MissionCheckpointRecord[],
  _attempts: readonly MissionAttemptRecord[], at = new Date(),
  _operations: readonly MissionOperationRecord[] = []): AgentLoopProgressSnapshot {
  const seen = new Set<string>();
  const progressEvents = [...checkpoints].sort((a, b) => a.sequence - b.sequence).flatMap(checkpoint => {
    const kind = structuralProgressKind(checkpoint);
    if (!kind) return [];
    const identity = `${kind}:${checkpoint.operationId ?? checkpoint.stateHash}`;
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [{ sequence: checkpoint.sequence, at: checkpoint.createdAt, kind,
      operationId: checkpoint.operationId, attemptId: checkpoint.attemptId }];
  });
  const handoffs = checkpoints.filter(isHandoff);
  const previousHandoff = handoffs.at(-1);
  const previousState = previousHandoff ? state(previousHandoff) : {};
  const previousProgressSequence = numeric(previousState.lastMeaningfulProgressSequence);
  const previousStreak = numeric(previousState.noProgressHandoffStreak);
  const lastProgress = progressEvents.at(-1);
  const lastProgressSequence = lastProgress?.sequence ?? 0;
  const progressReset = previousHandoff ? lastProgressSequence > previousProgressSequence : lastProgressSequence > 0;
  const noProgressHandoffStreak = previousHandoff ? (progressReset ? 0 : previousStreak + 1) : 0;
  const lastProgressTime = lastProgress ? new Date(lastProgress.at).getTime() : Number.NaN;
  const progressAgeMs = Number.isFinite(lastProgressTime)
    ? Math.max(0, at.getTime() - lastProgressTime) : null;
  const mode: AgentLoopContinuationMode = noProgressHandoffStreak >= CODEX_AGENT_LOOP_STRUCTURAL_LIVENESS_STREAK
      && progressAgeMs !== null && progressAgeMs >= CODEX_AGENT_LOOP_STRUCTURAL_LIVENESS_MIN_AGE_MS
    ? "STRUCTURAL_LIVENESS_CONTINUATION_TURN" : "NORMAL_CONTINUATION_TURN";
  const terminalNoProgress = noProgressHandoffStreak >= CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL_STREAK
    && progressAgeMs !== null && progressAgeMs >= CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL_MIN_AGE_MS;
  return {
    lastMeaningfulProgressAt: lastProgress?.at ?? null,
    lastMeaningfulProgressSequence: lastProgressSequence,
    progressAgeMs,
    previousHandoffProgressSequence: previousProgressSequence,
    noProgressHandoffStreak,
    progressReset,
    totalHandoffs: handoffs.length,
    mode,
    terminalNoProgress,
    progressEventsSincePreviousHandoff: progressEvents.filter(event => event.sequence > previousProgressSequence).slice(-32),
  };
}

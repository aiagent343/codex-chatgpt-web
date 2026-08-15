import type { MissionAttemptRecord, MissionCheckpointRecord } from "./types";

export const CODEX_AGENT_LOOP_FORCE_REPLAN_STREAK = 3;
export const CODEX_AGENT_LOOP_AUTONOMOUS_CONTINUATION_STREAK = 5;
export const CODEX_AGENT_LOOP_FORCE_REPLAN_MIN_AGE_MS = 2 * 60_000;
export const CODEX_AGENT_LOOP_AUTONOMOUS_CONTINUATION_MIN_AGE_MS = 5 * 60_000;
export const CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL_STREAK = 8;
export const CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL_MIN_AGE_MS = 10 * 60_000;

export type AgentLoopProgressKind =
  | "NEW_TOOL_OPERATION_IDENTITY"
  | "NEW_TOOL_OUTPUT"
  | "NEW_FILESYSTEM_EVIDENCE"
  | "NEW_MODEL_PLAN"
  | "NEW_STEP"
  | "NEW_VERIFIER_FINDING"
  | "NEW_CODEX_TURN"
  | "STATE_ADVANCEMENT";

export type AgentLoopContinuationMode =
  | "NORMAL_CONTINUATION_TURN"
  | "FORCE_REPLAN_TURN"
  | "AUTONOMOUS_CONTINUATION_TURN";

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

function progressKind(checkpoint: MissionCheckpointRecord,
  attempts: ReadonlyMap<string, MissionAttemptRecord>): AgentLoopProgressKind | null {
  switch (checkpoint.eventType) {
    case "TOOL_DECISION": return "NEW_TOOL_OPERATION_IDENTITY";
    case "TOOL_COMPLETED": return "NEW_TOOL_OUTPUT";
    case "FILE_CHANGED": return "NEW_FILESYSTEM_EVIDENCE";
    case "PLAN_CREATED": return "NEW_MODEL_PLAN";
    case "STEP_STARTED": return "NEW_STEP";
    case "STEP_COMPLETED":
    case "ARTIFACT_READY": return "STATE_ADVANCEMENT";
    case "VERIFY_RESULT": return "NEW_VERIFIER_FINDING";
    case "MODEL_REQUEST_CREATED": {
      const component = checkpoint.attemptId ? attempts.get(checkpoint.attemptId)?.component : null;
      // A duplicate-dispatch handoff creates a mechanical request checkpoint. Counting that
      // checkpoint as progress would make a genuine identical-operation loop impossible to detect.
      return component && component !== "codex-agent-loop-handoff" ? "NEW_CODEX_TURN" : null;
    }
    case "MODEL_CONTINUATION": {
      const missionEvent = state(checkpoint).missionEvent;
      if (missionEvent === "MODEL_FINAL_CANDIDATE") return "STATE_ADVANCEMENT";
      if (missionEvent === "VERIFY_GAP_REPAIR_STARTED") return "NEW_VERIFIER_FINDING";
      return null;
    }
    default: return null;
  }
}

function isHandoff(checkpoint: MissionCheckpointRecord): boolean {
  return checkpoint.eventType === "MODEL_CONTINUATION"
    && state(checkpoint).missionEvent === "CODEX_AGENT_LOOP_HANDOFF_STARTED";
}

function numeric(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Derive the no-progress streak exclusively from the durable Mission journal. A handoff itself is
 * not progress. The next distinct operation, ToolOutput, Step, verifier finding, plan, or non-handoff
 * Codex Turn is. This makes restart/replay behavior deterministic without a second in-memory counter.
 */
export function deriveAgentLoopProgress(checkpoints: readonly MissionCheckpointRecord[],
  attempts: readonly MissionAttemptRecord[], at = new Date()): AgentLoopProgressSnapshot {
  const attemptsById = new Map(attempts.map(attempt => [attempt.id, attempt]));
  const progressEvents = checkpoints.flatMap(checkpoint => {
    const kind = progressKind(checkpoint, attemptsById);
    return kind ? [{ sequence: checkpoint.sequence, at: checkpoint.createdAt, kind,
      operationId: checkpoint.operationId, attemptId: checkpoint.attemptId }] : [];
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
  const mode: AgentLoopContinuationMode = noProgressHandoffStreak >= CODEX_AGENT_LOOP_AUTONOMOUS_CONTINUATION_STREAK
      && progressAgeMs !== null && progressAgeMs >= CODEX_AGENT_LOOP_AUTONOMOUS_CONTINUATION_MIN_AGE_MS
    ? "AUTONOMOUS_CONTINUATION_TURN"
    : noProgressHandoffStreak >= CODEX_AGENT_LOOP_FORCE_REPLAN_STREAK
        && progressAgeMs !== null && progressAgeMs >= CODEX_AGENT_LOOP_FORCE_REPLAN_MIN_AGE_MS
      ? "FORCE_REPLAN_TURN" : "NORMAL_CONTINUATION_TURN";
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

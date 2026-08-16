import { createHash } from "node:crypto";
import { win32 } from "node:path";
import type { MissionAttemptRecord, MissionCheckpointRecord, MissionOperationRecord } from "./types";

export const CODEX_AGENT_LOOP_FORCE_REPLAN_STREAK = 3;
export const CODEX_AGENT_LOOP_AUTONOMOUS_CONTINUATION_STREAK = 5;
export const CODEX_AGENT_LOOP_FORCE_REPLAN_MIN_AGE_MS = 2 * 60_000;
export const CODEX_AGENT_LOOP_AUTONOMOUS_CONTINUATION_MIN_AGE_MS = 5 * 60_000;
export const CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL_STREAK = 8;
export const CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL_MIN_AGE_MS = 10 * 60_000;

export type AgentLoopProgressKind =
  | "NEW_TOOL_EVIDENCE"
  | "NEW_REJECTED_HYPOTHESIS_EVIDENCE"
  | "NEW_FILESYSTEM_EVIDENCE"
  | "NEW_MODEL_PLAN"
  | "NEW_STEP"
  | "NEW_VERIFIER_FINDING"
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

export interface RejectedSemanticHypothesis {
  kind: "PATH_NOT_FOUND";
  subject: string;
  fingerprint: string;
  firstOperationId: string;
  latestOperationId: string;
  occurrences: number;
}

export function findRejectedHypothesisReuse(input: unknown,
  hypotheses: readonly RejectedSemanticHypothesis[], defaultCwd?: string): RejectedSemanticHypothesis | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const row = input as Record<string, unknown>;
  const command = typeof row.command === "string" ? row.command : typeof row.input === "string" ? row.input : "";
  if (!command) return null;
  const normalizedCommand = command.replaceAll("/", "\\").toLowerCase();
  for (const hypothesis of hypotheses) {
    if (normalizedCommand.includes(hypothesis.subject)) return hypothesis;
    const basename = win32.basename(hypothesis.subject);
    if (!basename || !normalizedCommand.includes(basename)) continue;
    const cwd = typeof row.workdir === "string" ? row.workdir
      : typeof row.cwd === "string" ? row.cwd : defaultCwd;
    if (cwd && normalizePath(win32.resolve(cwd, basename)) === hypothesis.subject) return hypothesis;
  }
  return null;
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
  semanticNoProgressDetected: boolean;
  reusedRejectedHypothesis: RejectedSemanticHypothesis | null;
  rejectedHypotheses: RejectedSemanticHypothesis[];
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

function text(value: unknown, seen = new Set<object>()): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined || typeof value !== "object") return "";
  if (seen.has(value)) return "";
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => text(item, seen)).filter(Boolean).join("\n");
  return Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !/^(?:callId|call_id)$/i.test(key))
    .map(([, item]) => text(item, seen)).filter(Boolean).join("\n");
}

function exitCode(value: unknown): number | null {
  if (typeof value === "string") {
    const match = /(?:Exit code:|Process exited with code)\s*(-?\d+)/i.exec(value);
    return match ? Number(match[1]) : null;
  }
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const direct = typeof row.exitCode === "number" ? row.exitCode
    : typeof row.exit_code === "number" ? row.exit_code : null;
  return direct ?? exitCode(row.output ?? row.stderr ?? row.stdout ?? null);
}

function normalizedEvidence(value: unknown): string {
  return text(value).replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

function evidenceFingerprint(value: unknown): string {
  return createHash("sha256").update(normalizedEvidence(value)).digest("hex");
}

function normalizePath(value: string): string {
  // Windows PowerShell formats long error paths across display lines. The quote-delimited
  // diagnostic still identifies one path; display wrapping is not part of that path.
  const normalized = value.trim().replace(/\n\s*/g, "").replace(/^['"“”]+|['"“”]+$/g, "").replaceAll("/", "\\")
    .replace(/\\+$/, "");
  return /^[A-Za-z]:\\/.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Extract only hypotheses that a real ToolOutput explicitly disproved. This never guesses a repair. */
export function rejectedSemanticHypothesis(operation: MissionOperationRecord): RejectedSemanticHypothesis | null {
  const output = normalizedEvidence(operation.output);
  if (!output || ((exitCode(operation.output) ?? 0) === 0
    && !/(?:PathNotFound|ItemNotFoundException|No such file or directory|because it does not exist|因为该路径不存在)/i.test(output))) {
    return null;
  }
  const patterns = [
    /Cannot find path\s+['“"]([^'”"]+)['”"]\s+because it does not exist/iu,
    /找不到路径[\s：:]*[‘'“"]([^’'”"]+)[’'”"]/u,
    /(?:Could not find file|Could not find a part of the path)\s+['“"]([^'”"]+)['”"]/iu,
    /rg:\s+(.+?):\s+IO error for operation on/iu,
    /(?:ENOENT|No such file or directory)[^\r\n]*?['“"]([^'”"\r\n]+)['”"]/iu,
  ];
  const subject = patterns.map(pattern => pattern.exec(output)?.[1]).find(Boolean);
  if (!subject) return null;
  const normalized = normalizePath(subject);
  const fingerprint = createHash("sha256").update(`PATH_NOT_FOUND\0${normalized}`).digest("hex");
  return { kind: "PATH_NOT_FOUND", subject: normalized, fingerprint,
    firstOperationId: operation.id, latestOperationId: operation.id, occurrences: 1 };
}

function staticProgressKind(checkpoint: MissionCheckpointRecord): AgentLoopProgressKind | null {
  switch (checkpoint.eventType) {
    case "FILE_CHANGED": return "NEW_FILESYSTEM_EVIDENCE";
    case "PLAN_CREATED": return "NEW_MODEL_PLAN";
    case "STEP_STARTED": return "NEW_STEP";
    case "STEP_COMPLETED":
    case "ARTIFACT_READY": return "STATE_ADVANCEMENT";
    case "VERIFY_RESULT": return "NEW_VERIFIER_FINDING";
    case "MODEL_CONTINUATION": {
      const missionEvent = state(checkpoint).missionEvent;
      if (missionEvent === "MODEL_FINAL_CANDIDATE") return "STATE_ADVANCEMENT";
      if (missionEvent === "VERIFY_GAP_REPAIR_STARTED") return "NEW_VERIFIER_FINDING";
      return null;
    }
    // A decision, request, handoff, status, or retry is activity, not business progress.
    default: return null;
  }
}

interface SemanticAnalysis {
  progressBySequence: Map<number, AgentLoopProgressKind>;
  rejectedHypotheses: RejectedSemanticHypothesis[];
  latestRepeatedHypothesis: { sequence: number; hypothesis: RejectedSemanticHypothesis } | null;
}

function analyzeToolEvidence(checkpoints: readonly MissionCheckpointRecord[],
  operations: readonly MissionOperationRecord[]): SemanticAnalysis {
  const operationsById = new Map(operations.map(operation => [operation.id, operation]));
  const processed = new Set<string>();
  const seenEvidence = new Set<string>();
  const rejected = new Map<string, RejectedSemanticHypothesis>();
  const progressBySequence = new Map<number, AgentLoopProgressKind>();
  let latestRepeatedHypothesis: SemanticAnalysis["latestRepeatedHypothesis"] = null;
  for (const checkpoint of [...checkpoints].sort((a, b) => a.sequence - b.sequence)) {
    if (checkpoint.eventType !== "TOOL_COMPLETED" || !checkpoint.operationId
      || processed.has(checkpoint.operationId)) continue;
    const operation = operationsById.get(checkpoint.operationId);
    if (!operation) continue;
    processed.add(operation.id);
    const hypothesis = rejectedSemanticHypothesis(operation);
    if (hypothesis) {
      const previous = rejected.get(hypothesis.fingerprint);
      if (!previous) {
        rejected.set(hypothesis.fingerprint, hypothesis);
        progressBySequence.set(checkpoint.sequence, "NEW_REJECTED_HYPOTHESIS_EVIDENCE");
      } else {
        const repeated = { ...previous, latestOperationId: operation.id, occurrences: previous.occurrences + 1 };
        rejected.set(hypothesis.fingerprint, repeated);
        latestRepeatedHypothesis = { sequence: checkpoint.sequence, hypothesis: repeated };
      }
      continue;
    }
    const fingerprint = evidenceFingerprint(operation.output);
    if (!fingerprint || seenEvidence.has(fingerprint)) continue;
    seenEvidence.add(fingerprint);
    progressBySequence.set(checkpoint.sequence, "NEW_TOOL_EVIDENCE");
  }
  return { progressBySequence, rejectedHypotheses: [...rejected.values()], latestRepeatedHypothesis };
}

/**
 * Derive progress exclusively from durable Mission data. Canonical identity and runtime activity are
 * deliberately separate from semantic progress: only new evidence, a new strategy/subproblem, a
 * resolved state transition, or verifier advancement resets the no-progress streak.
 */
export function deriveAgentLoopProgress(checkpoints: readonly MissionCheckpointRecord[],
  _attempts: readonly MissionAttemptRecord[], at = new Date(),
  operations: readonly MissionOperationRecord[] = []): AgentLoopProgressSnapshot {
  const semantic = analyzeToolEvidence(checkpoints, operations);
  const seenStaticState = new Set<string>();
  const progressEvents = [...checkpoints].sort((a, b) => a.sequence - b.sequence).flatMap(checkpoint => {
    let kind = semantic.progressBySequence.get(checkpoint.sequence) ?? staticProgressKind(checkpoint);
    if (kind && ["NEW_MODEL_PLAN", "NEW_VERIFIER_FINDING"].includes(kind)) {
      const identity = `${kind}:${checkpoint.stateHash}`;
      if (seenStaticState.has(identity)) kind = null;
      else seenStaticState.add(identity);
    }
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
  const semanticNoProgressDetected = Boolean(semantic.latestRepeatedHypothesis
    && semantic.latestRepeatedHypothesis.sequence > lastProgressSequence);
  const mode: AgentLoopContinuationMode = semanticNoProgressDetected
    || noProgressHandoffStreak >= CODEX_AGENT_LOOP_AUTONOMOUS_CONTINUATION_STREAK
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
    semanticNoProgressDetected,
    reusedRejectedHypothesis: semanticNoProgressDetected ? semantic.latestRepeatedHypothesis?.hypothesis ?? null : null,
    rejectedHypotheses: semantic.rejectedHypotheses,
    progressEventsSincePreviousHandoff: progressEvents.filter(event => event.sequence > previousProgressSequence).slice(-32),
  };
}

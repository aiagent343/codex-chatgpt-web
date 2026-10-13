import { createHash } from "node:crypto";
import { recoverLauncherBrowserSession } from "../launcher-browser-host";
import type { MissionContext, PostToolRecoveryCoordinator } from "./mission/post-tool-recovery";
import type { MissionOperationRecord } from "./mission/types";

export const MODEL_GENERATION_RECOVERY_EVENT = "MODEL_GENERATION_RECOVERY_APPLIED";
export const MODEL_GENERATION_RECOVERY_MAX_RETRIES = 3;

export type ModelGenerationRecoveryStrategy =
  | "SAME_TURN_RETRY"
  | "NEW_MODEL_TURN_SAME_CODEX_THREAD"
  | "REINITIALIZE_MODEL_SESSION"
  | "WAITING_USER";

export type ModelGenerationRecoveryResult =
  | "EXHAUSTED_IN_PROVIDER"
  | "RESUME_SCHEDULED"
  | "MODEL_SESSION_REINITIALIZED"
  | "MODEL_SESSION_REINITIALIZE_FAILED"
  | "WAITING_USER";

export interface ModelGenerationRecoveryLedgerEntry {
  schema_version: 1;
  mission_event: typeof MODEL_GENERATION_RECOVERY_EVENT;
  failure_type: "MODEL_GENERATION_TRANSIENT";
  attempt_count: number;
  strategy_selected: ModelGenerationRecoveryStrategy;
  result: ModelGenerationRecoveryResult;
  mission_checkpoint_seq: number;
  codex_thread_id: string | null;
  last_successful_tool_operation_id: string | null;
  last_successful_tool_output_hash: string | null;
  same_thread_required: true;
  completed_tool_reexecution_allowed: false;
  failure_hash: string;
  reason_code?: string;
}

export type ModelGenerationRecoveryDecision =
  | {
    action: "RESUME";
    retry: 2 | 3;
    strategy: "NEW_MODEL_TURN_SAME_CODEX_THREAD" | "REINITIALIZE_MODEL_SESSION";
    context: MissionContext;
    prompt: string;
    ledger: ModelGenerationRecoveryLedgerEntry;
  }
  | {
    action: "WAITING_USER";
    reasonCode: "MODEL_GENERATION_RECOVERY_EXHAUSTED" | "MODEL_SESSION_REINITIALIZE_FAILED"
      | "MODEL_GENERATION_RECOVERY_UNSAFE";
    ledger: ModelGenerationRecoveryLedgerEntry;
  };

export type ModelGenerationRecoveryWaitingReason = Extract<
  ModelGenerationRecoveryDecision,
  { action: "WAITING_USER" }
>["reasonCode"];

export interface ModelSessionReinitializeInput {
  missionId: string;
  traceId: string;
  attempt: 3;
}

export type ModelSessionReinitializer = (input: ModelSessionReinitializeInput) => Promise<void>;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Keep transport classification separate: generic disconnects are not model failures. */
export function isTransientModelGenerationFailure(error: unknown): boolean {
  const value = error as { code?: unknown; message?: unknown; metadata?: unknown };
  const code = typeof value?.code === "string" ? value.code : "";
  const message = typeof value?.message === "string" ? value.message : String(error ?? "");
  const metadata = value?.metadata && typeof value.metadata === "object"
    ? value.metadata as Record<string, unknown> : null;
  if (metadata?.failureKind === "browser_transport_failure"
    || /failureKind=browser_transport_failure|lastCode=chatgpt_browser_transport_error/i.test(message)) return false;
  if (code === "chatgpt_transient_generation_error" || code === "chatgpt_transient_generation_exhausted") return true;
  if (code === "chatgpt_browser_session_recovery_exhausted"
    && metadata?.failureKind === "model_response_failure") return true;
  return /chatgpt_transient_generation_(?:error|exhausted)|Something went wrong|failureKind=model_response_failure[^\r\n]*lastCode=chatgpt_transient_generation_error/i
    .test(message);
}

function successfulToolOutput(operation: MissionOperationRecord): boolean {
  if (operation.status !== "COMPLETED") return false;
  if (!operation.output || typeof operation.output !== "object") return true;
  const output = operation.output as Record<string, unknown>;
  if (typeof output.exitCode === "number" && output.exitCode !== 0) return false;
  if (typeof output.status === "string" && /fail|error/i.test(output.status)) return false;
  return true;
}

async function defaultModelSessionReinitializer(input: ModelSessionReinitializeInput): Promise<void> {
  const descriptorPath = process.env.CODEX_CHATGPT_WEB_BROWSER_HOST_DESCRIPTOR?.trim();
  if (!descriptorPath) throw new Error("Launcher browser host descriptor is unavailable");
  await recoverLauncherBrowserSession(descriptorPath, {
    traceId: input.traceId,
    helperPid: process.pid,
    attempt: input.attempt,
    failureKind: "model_response_failure",
  });
}

/**
 * A lifecycle-only controller above the Codex process boundary. The Provider's
 * existing Native Relay owns retry 1 inside the same model turn. This layer
 * records that exhausted tier, then performs retry 2 as a new model turn on
 * the same native Codex thread and retry 3 after resetting the model session.
 * It never interprets tool output or chooses a technical strategy.
 */
export class ModelGenerationRecoveryController {
  constructor(
    readonly recovery: PostToolRecoveryCoordinator,
    readonly reinitializeModelSession: ModelSessionReinitializer = defaultModelSessionReinitializer,
  ) {}

  list(missionId: string): ModelGenerationRecoveryLedgerEntry[] {
    return this.recovery.repository.listRecoveryEvents(missionId)
      .filter(event => event.eventType === MODEL_GENERATION_RECOVERY_EVENT)
      .map(event => event.plan)
      .filter((entry): entry is ModelGenerationRecoveryLedgerEntry => Boolean(entry && typeof entry === "object"
        && (entry as Record<string, unknown>).mission_event === MODEL_GENERATION_RECOVERY_EVENT));
  }

  async recover(missionId: string, summary: string): Promise<ModelGenerationRecoveryDecision> {
    if (!isTransientModelGenerationFailure({ message: summary })) {
      throw new Error("Model Generation Recovery received a non-generation failure");
    }
    const prior = this.list(missionId);
    if (prior.length === 0) {
      this.record(missionId, 1, "SAME_TURN_RETRY", "EXHAUSTED_IN_PROVIDER", summary);
    }
    const completedRetries = this.list(missionId).reduce((maximum, entry) => Math.max(maximum, entry.attempt_count), 0);
    const nextRetry = completedRetries + 1;

    if (nextRetry > MODEL_GENERATION_RECOVERY_MAX_RETRIES) {
      return this.waitingUser(missionId, nextRetry, summary, "MODEL_GENERATION_RECOVERY_EXHAUSTED", "WAITING_USER");
    }

    const strategy = nextRetry === 2
      ? "NEW_MODEL_TURN_SAME_CODEX_THREAD" as const
      : "REINITIALIZE_MODEL_SESSION" as const;
    if (strategy === "REINITIALIZE_MODEL_SESSION") {
      try {
        await this.reinitializeModelSession({ missionId,
          traceId: `model-generation-${missionId}-retry-${nextRetry}`, attempt: 3 });
      } catch (error) {
        return this.waitingUser(missionId, nextRetry, summary, "MODEL_SESSION_REINITIALIZE_FAILED",
          "MODEL_SESSION_REINITIALIZE_FAILED", error instanceof Error ? error.message : String(error));
      }
    }

    const resumed = this.prepareSameThreadResume(missionId, summary, strategy);
    if (!resumed) {
      return this.waitingUser(missionId, nextRetry, summary, "MODEL_GENERATION_RECOVERY_UNSAFE", "WAITING_USER");
    }
    const ledger = this.record(missionId, nextRetry, strategy,
      strategy === "REINITIALIZE_MODEL_SESSION" ? "MODEL_SESSION_REINITIALIZED" : "RESUME_SCHEDULED", summary);
    return {
      action: "RESUME",
      retry: nextRetry as 2 | 3,
      strategy,
      context: resumed.context,
      prompt: [
        resumed.prompt,
        "The preceding model generation ended in an explicit transient generation failure before an authoritative assistant completion.",
        "Continue the same native Codex thread and normal Codex agent loop from durable state.",
        "Completed Tool Results remain authoritative and must not be physically redispatched.",
      ].join("\n"),
      ledger,
    };
  }

  private prepareSameThreadResume(missionId: string, summary: string,
    strategy: "NEW_MODEL_TURN_SAME_CODEX_THREAD" | "REINITIALIZE_MODEL_SESSION") {
    const repository = this.recovery.repository;
    let mission = repository.getMission(missionId);
    if (!mission || !mission.currentStepId) return null;
    const step = repository.listSteps(missionId).find(candidate => candidate.id === mission!.currentStepId);
    if (!step) return null;
    this.recovery.markActiveAttemptFailure(missionId, "GENERATION_TRANSIENT", summary);
    this.recovery.failSafeInFlightOperations(missionId);
    mission = repository.getMission(missionId)!;
    if (step.status === "RUNNING" || step.status === "VERIFYING") {
      repository.transitionStep(step.id, "RECOVERING", mission.fencingToken);
    }
    mission = repository.getMission(missionId)!;
    if (mission.status === "RUNNING" || mission.status === "VERIFYING") {
      repository.transitionMission(missionId, "RECOVERING", mission.fencingToken);
    }
    return this.recovery.resumeAfterComponentFailure(missionId, "MODEL_GENERATION_TRANSIENT", true,
      strategy === "REINITIALIZE_MODEL_SESSION" ? "model-generation-session-recovery" : "model-generation-turn-recovery");
  }

  private waitingUser(missionId: string, attempt: number, summary: string,
    reasonCode: ModelGenerationRecoveryWaitingReason,
    result: "MODEL_SESSION_REINITIALIZE_FAILED" | "WAITING_USER", detail?: string): ModelGenerationRecoveryDecision {
    const repository = this.recovery.repository;
    let mission = repository.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    const step = mission.currentStepId
      ? repository.listSteps(missionId).find(candidate => candidate.id === mission!.currentStepId) : undefined;
    this.recovery.markActiveAttemptFailure(missionId, "GENERATION_TRANSIENT", summary);
    this.recovery.failSafeInFlightOperations(missionId);
    mission = repository.getMission(missionId)!;
    if (step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
      repository.transitionStep(step.id, "WAITING_USER", mission.fencingToken);
    }
    mission = repository.getMission(missionId)!;
    if (["PLANNING", "RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
      repository.transitionMission(missionId, "WAITING_USER", mission.fencingToken);
    }
    const ledger = this.record(missionId, attempt, "WAITING_USER", result, summary,
      detail ? `${reasonCode}:${detail}` : reasonCode);
    return { action: "WAITING_USER", reasonCode, ledger };
  }

  private record(missionId: string, attempt: number, strategy: ModelGenerationRecoveryStrategy,
    result: ModelGenerationRecoveryResult, summary: string, reasonCode?: string): ModelGenerationRecoveryLedgerEntry {
    const repository = this.recovery.repository;
    const mission = repository.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    const attempts = repository.listAttempts(missionId);
    const threadId = [...attempts].reverse().find(candidate => Boolean(candidate.codexThreadId))?.codexThreadId ?? null;
    const lastSuccessful = [...repository.listOperations(missionId)].reverse().find(successfulToolOutput) ?? null;
    const entry: ModelGenerationRecoveryLedgerEntry = {
      schema_version: 1,
      mission_event: MODEL_GENERATION_RECOVERY_EVENT,
      failure_type: "MODEL_GENERATION_TRANSIENT",
      attempt_count: attempt,
      strategy_selected: strategy,
      result,
      mission_checkpoint_seq: mission.lastCheckpointSeq,
      codex_thread_id: threadId,
      last_successful_tool_operation_id: lastSuccessful?.id ?? null,
      last_successful_tool_output_hash: lastSuccessful?.outputHash ?? null,
      same_thread_required: true,
      completed_tool_reexecution_allowed: false,
      failure_hash: sha256(summary),
      ...(reasonCode ? { reason_code: reasonCode.slice(0, 512) } : {}),
    };
    repository.recordRecoveryEvent(missionId, mission.fencingToken, MODEL_GENERATION_RECOVERY_EVENT, entry, {
      ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      ...([...attempts].reverse().find(candidate => Boolean(candidate.codexThreadId))
        ? { attemptId: [...attempts].reverse().find(candidate => Boolean(candidate.codexThreadId))!.id } : {}),
      ...(lastSuccessful ? { operationId: lastSuccessful.id } : {}),
    });
    return entry;
  }
}

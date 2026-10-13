import { createHash, randomUUID } from "node:crypto";
import { deterministicTitle, WorkbenchDatabase } from "./database";
import { redactWorkbenchText, WorkbenchLogger } from "./logging";
import type { CodexJsonEvent, CodexRunResult, CodexRunner, ConversationRecord, MessageRecord } from "./types";
import {
  CHATGPT_WEB_MODEL_ROUTES,
  codexEffortForChatGptWebModel,
  resolveChatGptWebContextLimits,
} from "../chatgpt-web-models";
import {
  ArtifactService,
  resolveDocumentFollowupGoal,
  resolveArtifactRequestType,
  exactMarkdownSourceBindingRequired,
  resolveExactMarkdownSourceBinding,
  type ExactMarkdownSourceCandidate,
  type ExactMarkdownSourceBinding,
  type PreparedArtifact,
} from "./artifacts";
import type { PostToolRecoveryCoordinator } from "./mission/post-tool-recovery";
import type { MissionRecoveryCoordinator } from "./mission/recovery";
import { classifyMissionFailure } from "./mission/phase4-recovery";
import { existingAbsoluteDirectory, explicitWorkspaceDirectory } from "./cwd";
import { MissionCompletionCoordinator, type CompletionGateOutcome } from "./mission/completion";
import { parseModelVerifierDecision, isCompletionVerifierControlText, type VerificationGap } from "./mission/acceptance";
import { missionPublicState, missionResumePhase } from "./mission/control";
import type { MissionPublicState } from "./mission/types";
import { KnownFolderResolutionError, resolveWindowsKnownFolderAsync } from "./known-folders";
import { parseCodexAgentLoopHandoff } from "./mission/agent-loop-handoff";
import { AutonomousModeController } from "./autonomous/controller";
import type { AutonomousTurnDecision } from "./autonomous/controller";
import type { AttachmentService } from "./attachments";
import { AutonomousContinuationQueueWriteError, AutonomousTurnPump, type AutonomousContinuationInput } from "./autonomous/turn-pump";
import type { AutonomousVerificationCoordinator } from "./autonomous/verification-coordinator";
import { MissionRecoveryController } from "./autonomous/recovery-controller";
import { ModelGenerationRecoveryController } from "./model-generation-recovery";
import {
  classifyMissionError, MissionFailureDiagnosticController, normalizeModelProviderFailure,
} from "./mission/failure-diagnostics";
import { classifyAdaptiveTask, ModelRouter, nextCorrectnessEscalation, routeAdaptiveMission,
  type AdaptiveModelRoutingDecision } from "./model-router";
import { DurableWorkTurnCoordinator, type DurableWorkTurnContext } from "./runtime/durable-work-turn";
import { projectStructuredFinalExactSerialization } from "./mission/structured-final-projection";
import { isStructuredDocumentArtifactType } from "../artifacts/semantic-office-document";
import { effectiveToolResultStatus } from "./mission/tool-evidence";
import { missionRequiresSuccessfulToolOperation } from "./mission/verifier";
import { preparePdfVisualReview, pdfVisualReviewPrompt, validatePdfQualityDecision, assertPdfReviewSources,
  splitPdfVisualReview, validateCompletePdfQualityReports, type PdfPageQualityReport, type PdfReviewSource } from "./pdf-visual-review";

const MODELS = new Set(CHATGPT_WEB_MODEL_ROUTES.map(route => route.slug));
const MAX_PROMPT_CHARS = 64 * 1024;
const BARE_CONTINUATION = /^(?:请\s*)?继续(?:完成|处理|生成)?[。！!\s]*$/u;
const MAX_TITLE_CHARS = 120;
const MAX_PATH_CHARS = 2_048;
const MAX_EVENT_CONTENT_CHARS = 2 * 1024 * 1024;
const MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS = 3;
const MODEL_VERIFIER_NATIVE_OVERHEAD_TOKEN_RESERVE = 16_000;
const MODEL_VERIFIER_MIN_AUTO_COMPACT_TOKEN_LIMIT = 32_000;

class ModelVerifierToolAttemptError extends Error {
  constructor() {
    super("Mission verifier attempted to execute a tool");
    this.name = "ModelVerifierToolAttemptError";
  }
}

type Subscriber = (message: MessageRecord) => void;

export type CapacityRetryScheduler = (delayMs: number, callback: () => void) => () => void;

function scheduleCapacityRetry(delayMs: number, callback: () => void): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

interface PendingCapacityRetry {
  conversationId: string;
  missionId: string;
  runId: string;
  controller: AbortController;
  cancel: () => void;
}

export class WorkbenchError extends Error {
  constructor(message: string, readonly status = 400, readonly code = "workbench_error",
    readonly details?: Record<string, unknown>) {
    super(message);
  }
}

function requireDirectory(pathname: string): string {
  const trimmed = pathname.trim();
  if (!trimmed || trimmed.length > MAX_PATH_CHARS) {
    throw new WorkbenchError("CWD must be an existing absolute directory", 400, "invalid_cwd");
  }
  const resolved = existingAbsoluteDirectory(trimmed);
  if (!resolved) {
    throw new WorkbenchError("CWD must be an existing absolute directory", 400, "invalid_cwd");
  }
  return resolved;
}

function requireModel(model: string): string {
  if (!MODELS.has(model)) throw new WorkbenchError("Unsupported Workbench model", 400, "invalid_model");
  return model;
}

function effortForModel(model: string): string {
  return codexEffortForChatGptWebModel(model);
}

/**
 * Reserve enough native Codex context for the complete verifier request before resuming a long
 * thread. UTF-8 byte length is a conservative upper bound for the request's token count. This does
 * not truncate or summarize Workbench data; it only asks Codex to run its native compaction first
 * when the preceding turn is already too close to the model's hard context boundary.
 */
export function modelVerifierAutoCompactTokenLimit(model: string, prompt: string): number {
  const route = CHATGPT_WEB_MODEL_ROUTES.find(candidate => candidate.slug === model);
  if (!route) throw new Error(`ChatGPT web model is not enabled: ${model}`);
  const { autoCompactTokenLimit } = resolveChatGptWebContextLimits(route.adapterEffort);
  const verifierRequestTokenUpperBound = Buffer.byteLength(prompt, "utf8");
  return Math.max(MODEL_VERIFIER_MIN_AUTO_COMPACT_TOKEN_LIMIT,
    autoCompactTokenLimit - verifierRequestTokenUpperBound - MODEL_VERIFIER_NATIVE_OVERHEAD_TOKEN_RESERVE);
}

function boundedContent(value: string): string {
  if (value.length <= MAX_EVENT_CONTENT_CHARS) return value;
  return `${value.slice(0, MAX_EVENT_CONTENT_CHARS)}\n[Workbench display truncated at ${MAX_EVENT_CONTENT_CHARS} characters]`;
}

function modelVerifierProtocolRetryPrompt(originalVerificationPrompt: string, attempt: number): string {
  return [
    `The preceding completion-verifier response was invalid (bounded protocol retry ${attempt}`
      + ` of ${MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS}).`,
    "Protocol validity is not task completion. Re-evaluate the full unchanged request below, not whether the previous response format was repaired.",
    "Do not infer PASS from successful tools, a valid verifier frame, or a claim that no task was supplied. Missing requested analysis or deliverables remain gaps.",
    // Browser turns and native compaction need not preserve the preceding verifier
    // role/context. Resend the immutable evidence snapshot and nonce, never a
    // format-only template or a progressively nested previous retry prompt.
    originalVerificationPrompt,
  ].join("\n");
}

function modelVerifierProtocolDiagnostics(raw: string, nonce: string): Record<string, unknown> {
  const expectedOpen = `<ZLP_VERIFY nonce="${nonce}">`;
  const expectedClose = `</ZLP_VERIFY nonce="${nonce}">`;
  return {
    rawChars: raw.length,
    rawSha256: createHash("sha256").update(raw).digest("hex"),
    expectedOpenCount: raw.split(expectedOpen).length - 1,
    expectedCloseCount: raw.split(expectedClose).length - 1 + raw.split("</ZLP_VERIFY>").length - 1,
    verifierOpenTagCount: (raw.match(/<ZLP_VERIFY(?:\s|>)/g) ?? []).length,
    verifierCloseTagCount: (raw.match(/<\/ZLP_VERIFY(?:\s|>)/g) ?? []).length,
    resultTagCount: (raw.match(/<RESULT>/g) ?? []).length,
  };
}

export function formatVerificationGap(value: VerificationGap): string {
  const target = value.target ? ` target=${value.target}` : "";
  return `- ${value.requirementId} ${value.requirementType ?? "UNKNOWN"}${target}: ${value.reason ?? value.actual}; actual=${value.actual}`;
}

interface FatalNativeRelaySafetyBoundary {
  failureCode: "native_tool_relay_unsafe_to_execute"
    | "native_tool_relay_pre_dispatch_validator_rejected"
    | "native_tool_relay_pre_dispatch_validator_unavailable";
  failureClass: "MODEL_STALL" | "NATIVE_TOOL_PREFLIGHT_FAILURE";
  reasonCode: "NATIVE_TOOL_ARGUMENTS_AMBIGUOUS"
    | "NATIVE_TOOL_PREFLIGHT_REJECTED"
    | "NATIVE_TOOL_PREFLIGHT_UNAVAILABLE";
  userMessage: string;
}

export function classifyFatalNativeRelaySafetyBoundary(
  error: unknown,
): FatalNativeRelaySafetyBoundary | null {
  const value = error as { code?: unknown; message?: unknown };
  const code = typeof value?.code === "string" ? value.code : "";
  const message = typeof value?.message === "string" ? value.message : String(error ?? "");
  const text = `${code} ${message}`;
  if (/native_tool_relay_pre_dispatch_validator_rejected/i.test(text)) return {
    failureCode: "native_tool_relay_pre_dispatch_validator_rejected",
    failureClass: "NATIVE_TOOL_PREFLIGHT_FAILURE",
    reasonCode: "NATIVE_TOOL_PREFLIGHT_REJECTED",
    userMessage: "The model command could not pass bounded pre-dispatch validation. No tool was executed; user direction is required.",
  };
  if (/native_tool_relay_pre_dispatch_validator_unavailable|PowerShell syntax validation was unavailable/i.test(text)) return {
    failureCode: "native_tool_relay_pre_dispatch_validator_unavailable",
    failureClass: "NATIVE_TOOL_PREFLIGHT_FAILURE",
    reasonCode: "NATIVE_TOOL_PREFLIGHT_UNAVAILABLE",
    userMessage: "The local command validator was unavailable. No tool was executed or replayed; user direction is required.",
  };
  if (code === "native_tool_relay_invalid_envelope"
    || code === "native_tool_relay_unsafe_to_execute"
    || /native_tool_relay_(?:invalid_envelope|unsafe_to_execute)|native tool relay remained (?:malformed|ambiguous)/i.test(message)) {
    return {
      failureCode: "native_tool_relay_unsafe_to_execute",
      failureClass: "MODEL_STALL",
      reasonCode: "NATIVE_TOOL_ARGUMENTS_AMBIGUOUS",
      userMessage: "The model tool envelope remained ambiguous after bounded recovery. No tool was executed; user direction is required.",
    };
  }
  return null;
}

export function isFatalNativeRelayEnvelopeFailure(error: unknown): boolean {
  return classifyFatalNativeRelaySafetyBoundary(error) !== null;
}

export class ConversationManager {
  private pendingSubmissionConversationId: string | null = null;
  private pendingSubmissionStopRequested = false;
  private pendingContinuation: { conversationId: string; stopRequested: boolean } | null = null;
  private active: { conversationId: string; controller: AbortController; runId: string; artifact: PreparedArtifact | null;
    missionId?: string; attemptId?: string; workTurn?: DurableWorkTurnContext } | null = null;
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly completion: MissionCompletionCoordinator | AutonomousVerificationCoordinator | null;
  private readonly missionRecoveryController: MissionRecoveryController | null;
  private readonly modelGenerationRecovery: ModelGenerationRecoveryController | null;
  private readonly failureDiagnostics: MissionFailureDiagnosticController | null;
  private readonly modelRouter: ModelRouter | null;
  private readonly missionTurnPump: AutonomousTurnPump | null;
  private readonly pendingCapacityRetries = new Map<string, PendingCapacityRetry>();
  private attachmentService: AttachmentService | null = null;

  constructor(
    readonly database: WorkbenchDatabase,
    readonly runner: CodexRunner,
    readonly logger: WorkbenchLogger,
    readonly artifacts?: ArtifactService,
    readonly missionRecovery?: PostToolRecoveryCoordinator,
    readonly processRecovery?: MissionRecoveryCoordinator,
    readonly autonomousMode?: AutonomousModeController,
    modelGenerationRecovery?: ModelGenerationRecoveryController,
    readonly capacityRetryScheduler: CapacityRetryScheduler = scheduleCapacityRetry,
    readonly durableWorkTurns?: DurableWorkTurnCoordinator,
  ) {
    this.completion = missionRecovery
      ? autonomousMode?.enabled ? autonomousMode.verification : new MissionCompletionCoordinator(missionRecovery)
      : null;
    this.missionRecoveryController = autonomousMode?.missionRecovery
      ?? (missionRecovery ? new MissionRecoveryController(missionRecovery) : null);
    this.modelGenerationRecovery = modelGenerationRecovery
      ?? (missionRecovery ? new ModelGenerationRecoveryController(missionRecovery) : null);
    this.failureDiagnostics = missionRecovery ? new MissionFailureDiagnosticController(missionRecovery) : null;
    this.modelRouter = missionRecovery && this.failureDiagnostics
      ? new ModelRouter(missionRecovery, this.failureDiagnostics) : null;
    this.missionTurnPump = autonomousMode?.turnPump
      ?? (missionRecovery ? new AutonomousTurnPump(missionRecovery) : null);
  }

  installAttachmentService(service: AttachmentService): void {
    if (service.database !== this.database) throw new Error("Attachment service must share the Workbench database");
    this.attachmentService = service;
    if (this.completion && this.artifacts) {
      const completion = this.completion instanceof MissionCompletionCoordinator
        ? this.completion : this.completion.completion;
      completion.verifier.installSourceStorageRoots({ attachments: service.root, artifacts: this.artifacts.root });
    }
  }

  activeTurnCount(): number {
    // Component recovery is active work even during the narrow handoff between a failed child
    // turn and its resumed verifier. Reporting zero in that window can make quiescence gates race
    // ahead of the durable recovery plan.
    return this.active || this.pendingSubmissionConversationId || this.pendingContinuation ? 1 : Math.max(this.pendingCapacityRetries.size,
      this.processRecovery?.activeRecoveryCount() ?? 0);
  }

  activeConversationId(): string | null {
    return this.active?.conversationId ?? this.pendingSubmissionConversationId ?? this.pendingContinuation?.conversationId
      ?? this.pendingCapacityRetries.values().next().value?.conversationId ?? null;
  }

  autonomousEngineerModeEnabled(): boolean {
    return this.autonomousMode?.enabled ?? false;
  }

  missionState(conversationId: string): MissionPublicState | null {
    this.requireConversation(conversationId);
    const mission = this.missionRecovery?.repository.latestMissionForConversation(conversationId);
    return mission && this.missionRecovery ? missionPublicState(this.missionRecovery.repository, mission) : null;
  }

  requestMissionPause(conversationId: string): {
    accepted: true;
    missionId: string;
    pauseRequested: boolean;
    currentStatus: MissionPublicState["status"];
    expectedTransition: "PAUSED" | "PAUSE_PENDING_TO_PAUSED";
    mission: MissionPublicState;
  } {
    this.requireConversation(conversationId);
    if (!this.missionRecovery) throw new WorkbenchError("Mission runtime is unavailable", 503, "mission_runtime_unavailable");
    const repository = this.missionRecovery.repository;
    const mission = repository.latestMissionForConversation(conversationId);
    if (!mission) throw new WorkbenchError("This conversation has no Mission", 409, "mission_unavailable");
    if (repository.isMissionPaused(mission.id)) {
      const state = missionPublicState(repository, mission);
      return { accepted: true, missionId: mission.id, pauseRequested: false,
        currentStatus: state.status, expectedTransition: "PAUSED", mission: state };
    }
    const owned = this.missionRecovery.ensureMissionLease(mission.id);
    if (!owned) throw new WorkbenchError("Mission lease is owned by another runtime", 409, "mission_lease_conflict");
    repository.requestPause(owned.id, owned.fencingToken, missionResumePhase(repository, owned));
    const unsafeBoundary = repository.listOperations(owned.id)
      .some(value => value.status === "DISPATCHING" || value.status === "DISPATCHED");
    const resumableBoundary = repository.listAttempts(owned.id).some(value => Boolean(value.codexThreadId));
    let expectedTransition: "PAUSED" | "PAUSE_PENDING_TO_PAUSED" = "PAUSE_PENDING_TO_PAUSED";
    if (!unsafeBoundary && resumableBoundary
      && !this.processRecovery?.hasUnsettledComponentRecovery(owned.id)) {
      repository.commitPause(owned.id, owned.fencingToken);
      expectedTransition = "PAUSED";
      if (this.active?.missionId === owned.id) this.active.controller.abort();
      this.database.updateConversation(conversationId, { status: "idle" });
      this.publishStatus(conversationId, "任务已在安全检查点暂停。", "mission_paused", { missionId: owned.id });
    } else {
      this.publishStatus(conversationId, "暂停请求已记录；获得可继续的线程检查点且当前操作安全结束后将暂停。",
        "mission_pause_pending", { missionId: owned.id });
    }
    const state = missionPublicState(repository, repository.getMission(owned.id)!);
    return { accepted: true, missionId: owned.id, pauseRequested: state.pauseRequested,
      currentStatus: state.status, expectedTransition, mission: state };
  }

  resumePausedMissionForConversation(conversationId: string): MissionPublicState {
    this.requireConversation(conversationId);
    if (this.active || this.pendingSubmissionConversationId || this.pendingContinuation) throw new WorkbenchError("Workbench currently allows one active Codex turn", 409, "another_turn_active");
    if (!this.missionRecovery) throw new WorkbenchError("Mission runtime is unavailable", 503, "mission_runtime_unavailable");
    const repository = this.missionRecovery.repository;
    const mission = repository.latestMissionForConversation(conversationId);
    const control = mission ? repository.getMissionControl(mission.id) : null;
    if (!mission || !control?.paused) throw new WorkbenchError("This conversation has no paused Mission", 409, "mission_not_paused");
    // A user resume must not change ownership or clear paused before the original recovery settles.
    if (this.processRecovery?.hasUnsettledComponentRecovery(mission.id)) {
      throw new WorkbenchError("Resolve the original recovery before resuming this Mission", 409, "recovery_unsettled");
    }
    let resumed;
    try {
      const recovery = this.missionRecovery;
      resumed = this.database.sqlite.transaction(() => {
        // Queue rejection is asynchronous; reject known unsettled work before changing pause or ownership.
        if (this.missionTurnPump?.hasUnsettledContinuation(mission.id)) {
          throw new WorkbenchError("Resolve the original continuation before resuming this Mission", 409, "continuation_unsettled");
        }
        const candidate = repository.resumePausedMission(mission.id, recovery.instanceId, recovery.leaseMs);
        const lastAttempt = repository.listAttempts(mission.id).at(-1);
        const verificationResume = this.completion && repository.latestCandidateFinal(mission.id)
          && (candidate.mission.status === "VERIFYING" || lastAttempt?.component.startsWith("mission-verifier"));
        // Reuse the actual verifier entry's read-only prerequisites before committing unpause/leases.
        // WAITING_USER reconciliation still takes precedence over any verifier continuation.
        if (candidate.mission.status !== "WAITING_USER"
          && (control.resumePhase === "VERIFYING" || (control.resumePhase === "RECOVERING" && verificationResume))
          && !this.verificationResumeContext(mission.id)) {
          throw new WorkbenchError("Mission verification cannot resume from its durable checkpoint", 409, "mission_resume_not_scheduled");
        }
        if (candidate.mission.status !== "WAITING_USER" && control.resumePhase !== "VERIFYING"
          && control.resumePhase !== "REPAIRING" && !verificationResume && this.durableWorkTurns) {
          const assessment = this.durableWorkTurns.assessAutomaticMissionRecovery(mission.id);
          if (!assessment.allowed) throw new WorkbenchError(
            `Mission resume blocked: ${assessment.reason}`, 409, "durable_work_turn_recovery_blocked");
        }
        const gapRepair = candidate.mission.status !== "WAITING_USER" && control.resumePhase === "REPAIRING"
          ? this.prepareGapRepairResume(mission.id) : null;
        if (candidate.mission.status !== "WAITING_USER" && control.resumePhase === "REPAIRING" && !gapRepair) {
          throw new WorkbenchError("Mission repair cannot resume from its durable checkpoint", 409, "mission_resume_not_scheduled");
        }
        // Commit unpausing, lease acquisition and synchronous repair preparation together.
        // No continuation is scheduled inside this rollback boundary.
        return { ...candidate, gapRepair };
      })();
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "mission_resume_failed";
      throw new WorkbenchError(error instanceof Error ? error.message : String(error), 409, code);
    }
    if (resumed.mission.status === "WAITING_USER") {
      this.publishStatus(conversationId, "检测到状态未知的非幂等操作；为防止重复副作用，需要你的确认。",
        "mission_waiting_user", { missionId: mission.id, reasonCode: "unsafe_operation_replay" });
      return missionPublicState(repository, resumed.mission);
    }
    let scheduled = false;
    try {
      if (control.resumePhase === "VERIFYING") scheduled = this.resumeVerification(mission.id);
      else if (control.resumePhase === "REPAIRING") scheduled = this.scheduleGapRepairResume(resumed.gapRepair!);
      else {
        let current = repository.getMission(mission.id)!;
        const step = current.currentStepId ? repository.listSteps(current.id).find(value => value.id === current.currentStepId) : null;
        if (step?.status === "RUNNING") repository.transitionStep(step.id, "RECOVERING", current.fencingToken);
        current = repository.getMission(current.id)!;
        if (current.status === "RUNNING") repository.transitionMission(current.id, "RECOVERING", current.fencingToken);
        scheduled = this.resumePhase4Mission(current.id, "USER_RESUME_FROM_PAUSE");
      }
    } catch (queueError) {
      // Compensate only this synchronous pre-dispatch boundary under the same resume fence.
      // Never roll back a handed-out callback, erase a queue record, or rewind the fence/history.
      if (!(queueError instanceof AutonomousContinuationQueueWriteError) || queueError.missionId !== mission.id
        || queueError.fencingToken !== resumed.mission.fencingToken) throw queueError;
      try {
        this.database.sqlite.transaction(() => {
          repository.requestPause(mission.id, resumed.mission.fencingToken, control.resumePhase!,
            "Continuation queue write failed before dispatch");
          repository.commitPause(mission.id, resumed.mission.fencingToken);
        })();
      } catch (pauseError) {
        throw Object.assign(new WorkbenchError("Continuation was not dispatched; pause state could not be confirmed. Inspect the original failure before retrying.",
          409, "mission_resume_pause_unsettled"), { cause: { queueError, pauseError } });
      }
      throw Object.assign(new WorkbenchError("Continuation queue write failed before dispatch; the Mission is paused.",
        409, "mission_resume_queue_write_failed"), { cause: { queueError } });
    }
    if (!scheduled) throw new WorkbenchError("Mission could not resume from its durable checkpoint", 409, "mission_resume_not_scheduled");
    this.publishStatus(conversationId, "正在从持久检查点继续任务。", "mission_resumed",
      { missionId: mission.id, resumePhase: control.resumePhase });
    return missionPublicState(repository, repository.getMission(mission.id)!);
  }

  private prepareGapRepairResume(missionId: string) {
    if (this.active || this.pendingSubmissionConversationId || this.pendingContinuation || !this.missionRecovery) return null;
    const repository = this.missionRecovery.repository;
    let mission = repository.getMission(missionId);
    const conversation = mission ? this.database.getConversation(mission.conversationId) : null;
    const result = mission ? repository.latestVerificationResult(mission.id) : null;
    if (!mission || !conversation || !result || result.status !== "FAIL_RECOVERABLE" || !mission.currentStepId) return null;
    const step = repository.listSteps(mission.id).find(value => value.id === mission!.currentStepId);
    if (!step) return null;
    if (step.status === "RUNNING") repository.transitionStep(step.id, "VERIFYING", mission.fencingToken);
    mission = repository.getMission(mission.id)!;
    if (mission.status === "RUNNING") mission = repository.transitionMission(mission.id, "VERIFYING", mission.fencingToken);
    const repair = this.missionRecovery.prepareVerificationGapRepair(mission.id, result);
    const threadId = repair.context.attempt.codexThreadId ?? conversation.codexThreadId;
    return { mission, conversation, repair, threadId };
  }

  private scheduleGapRepairResume(prepared: NonNullable<ReturnType<ConversationManager["prepareGapRepairResume"]>>): boolean {
    const { mission, conversation, repair, threadId } = prepared;
    return this.scheduleContinuation(conversation, { missionId: mission.id, kind: "REPAIR",
      stepId: repair.context.step.id, attemptId: repair.context.attempt.id,
      ...(threadId ? { threadId } : {}) }, () => {
      const runId = randomUUID();
      const controller = new AbortController();
      const artifact = this.artifacts?.prepareRepairForPrompt(conversation.id, runId, mission.goal) ?? null;
      this.active = { conversationId: conversation.id, controller, runId, artifact,
        missionId: mission.id, attemptId: repair.context.attempt.id };
      this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
      void this.executeTurn({ ...conversation, ...(threadId ? { codexThreadId: threadId } : {}) },
        repair.prompt, runId, controller, artifact);
    });
  }

  subscriberCount(): number {
    let count = 0;
    for (const listeners of this.subscribers.values()) count += listeners.size;
    return count;
  }

  createConversation(input: { cwd: string; model?: string; effort?: string; title?: string }): ConversationRecord {
    const cwd = requireDirectory(input.cwd);
    const model = requireModel(input.model ?? "chatgpt-web/medium");
    const effort = effortForModel(model);
    if (input.effort !== undefined && input.effort !== effort) {
      throw new WorkbenchError(
        `Reasoning effort ${input.effort} does not match ${model}; expected ${effort}`,
        400,
        "model_effort_mismatch",
      );
    }
    const title = input.title?.trim();
    if (title && title.length > MAX_TITLE_CHARS) throw new WorkbenchError("Title is too long", 400, "invalid_title");
    const conversation = this.database.createConversation({ cwd, model, effort, title: title || undefined });
    this.logger.write("info", "conversation.created", { conversationId: conversation.id, model, effort });
    return conversation;
  }

  updateConversation(
    id: string,
    fields: { title?: string; cwd?: string; model?: string; effort?: string; archived?: boolean },
  ): ConversationRecord {
    const conversation = this.requireConversation(id);
    if (this.active?.conversationId === id && (fields.cwd || fields.model || fields.effort || fields.archived)) {
      throw new WorkbenchError("This conversation cannot be reconfigured while its turn is active", 409, "turn_active");
    }
    const title = fields.title?.trim();
    if (fields.title !== undefined && (!title || title.length > MAX_TITLE_CHARS)) {
      throw new WorkbenchError("Title must contain 1 to 120 characters", 400, "invalid_title");
    }
    const model = fields.model !== undefined ? requireModel(fields.model) : conversation.model;
    const effort = effortForModel(model);
    if (fields.effort !== undefined && fields.effort !== effort) {
      throw new WorkbenchError(
        `Reasoning effort ${fields.effort} does not match ${model}; expected ${effort}`,
        400,
        "model_effort_mismatch",
      );
    }
    const updated = this.database.updateConversation(id, {
      ...(title ? { title } : {}),
      ...(fields.cwd !== undefined ? { cwd: requireDirectory(fields.cwd) } : {}),
      ...(fields.model !== undefined ? { model } : {}),
      ...((fields.model !== undefined || fields.effort !== undefined || conversation.effort !== effort) ? { effort } : {}),
      ...(fields.archived !== undefined ? { archived: fields.archived } : {}),
    });
    if (!updated) throw new WorkbenchError("Conversation not found", 404, "not_found");
    this.logger.write("info", "conversation.updated", { conversationId: id, archived: updated.archived });
    return updated;
  }

  deleteConversation(id: string): void {
    this.requireConversation(id);
    if (this.active?.conversationId === id || this.pendingSubmissionConversationId === id
      || this.pendingContinuation?.conversationId === id) {
      throw new WorkbenchError("Wait for the active turn or pending admission to settle before deleting this conversation",
        409, "turn_active");
    }
    this.database.sqlite.transaction(() => {
      // UNKNOWN may outlive local reservations. Retain its durable evidence without
      // treating historical records as an active turn or requiring a live lease.
      if (this.processRecovery?.repository.listMissionsForConversation(id)
        .some(mission => this.processRecovery!.hasUnsettledComponentRecovery(mission.id))) {
        throw new WorkbenchError("Resolve the original recovery before deleting its evidence",
          409, "recovery_unsettled");
      }
      const turnPump = this.missionTurnPump;
      if (turnPump?.recovery.repository.listMissionsForConversation(id)
        .some(mission => turnPump.hasUnsettledContinuation(mission.id))) {
        throw new WorkbenchError("Resolve the original continuation before deleting its evidence",
          409, "continuation_unsettled");
      }
      // The conversation FK cascades to attachments. Even a stored upload must
      // retain its request identity so deletion cannot license a second write.
      if (this.database.hasAttachmentUploadRecords(id)) {
        throw new WorkbenchError("该会话包含需要保留的附件上传请求记录，暂不能删除；可先归档。",
          409, "attachment_upload_retained");
      }
      this.database.deleteConversation(id);
    })();
    this.logger.write("info", "conversation.deleted", { conversationId: id });
  }

  subscribe(conversationId: string, subscriber: Subscriber): () => void {
    this.requireConversation(conversationId);
    let listeners = this.subscribers.get(conversationId);
    if (!listeners) {
      listeners = new Set();
      this.subscribers.set(conversationId, listeners);
    }
    listeners.add(subscriber);
    return () => {
      listeners!.delete(subscriber);
      if (listeners!.size === 0) this.subscribers.delete(conversationId);
    };
  }

  async submitTurn(conversationId: string, rawPrompt: string, attachmentIds: string[] = []):
    Promise<{ runId: string; userMessage: MessageRecord }> {
    const conversation = this.requireConversation(conversationId);
    if (conversation.status === "read_only" || (conversation.imported && !conversation.resumable)) {
      throw new WorkbenchError("This imported transcript cannot be resumed by Codex CLI", 409, "transcript_read_only");
    }
    if (this.active || this.pendingSubmissionConversationId || this.pendingContinuation) {
      throw new WorkbenchError("Workbench currently allows one active Codex turn", 409, "another_turn_active");
    }
    if (this.processRecovery?.repository.listMissionsForConversation(conversationId)
      .some(mission => this.processRecovery!.hasUnsettledComponentRecovery(mission.id))) {
      throw new WorkbenchError("Resolve the original recovery before submitting another turn",
        409, "recovery_unsettled");
    }
    // A cleared local slot must not admit a new input over an unpaired durable continuation.
    const turnPump = this.missionTurnPump;
    if (turnPump?.recovery.repository.listMissionsForConversation(conversationId)
      .some(mission => turnPump.hasUnsettledContinuation(mission.id))) {
      throw new WorkbenchError("Resolve the original continuation before submitting another turn",
        409, "continuation_unsettled");
    }
    // Reserve admission before any USER write or asynchronous preparation. The active turn
    // takes over on success; failure releases admission without removing the original evidence.
    this.pendingSubmissionConversationId = conversationId;
    this.pendingSubmissionStopRequested = false;
    try {
      return await this.submitAdmittedTurn(conversation, rawPrompt, attachmentIds);
    } finally {
      this.pendingSubmissionConversationId = null;
      this.pendingSubmissionStopRequested = false;
    }
  }

  /** Bind a human continuation to its goal, not a replay of an earlier tool call.
   * Mutating/uncertain histories must use the existing reconciliation/resume path.
   * Document follow-ups retain their separate, narrower artifact binding rules.
   */
  private ordinaryContinuationGoal(conversation: ConversationRecord, prompt: string,
    attachmentIds: string[]): string | null {
    const repository = this.missionRecovery?.repository;
    if (!repository || attachmentIds.length || !BARE_CONTINUATION.test(prompt)) return null;
    const history = repository.listMissionsForConversation(conversation.id).slice().reverse();
    const targetIndex = history.findIndex(mission => !BARE_CONTINUATION.test(mission.goal.trim()));
    if (targetIndex < 0) return null;
    const target = history[targetIndex]!;
    const artifactType = resolveArtifactRequestType(target.goal);
    if (artifactType === "pdf" || artifactType === "docx") return null;
    const blocked = (reason: string): never => {
      throw new WorkbenchError(`不能直接续接：${reason}。请先核对原任务状态，或明确未完成的目标。`,
        409, "continuation_target_unsettled", { sourceMissionId: target.id });
    };
    // A newer USER can have been saved before preparation failed to create a
    // Mission. Never skip that request and resurrect an older concrete target.
    const latestRequest = this.database.listMessages(conversation.id).slice().reverse()
      .find(message => message.eventType === "USER" && !BARE_CONTINUATION.test(message.content.trim()));
    if (latestRequest?.content.trim() !== target.goal.trim()) blocked("最近的用户目标尚未与原任务对应");
    for (const mission of history.slice(0, targetIndex + 1)) {
      const control = repository.getMissionControl(mission.id);
      if (!["WAITING_USER", "FAILED_TERMINAL"].includes(mission.status)
        || control?.paused || control?.pauseRequested || mission.ownerInstanceId !== null) {
        blocked("原任务尚未安全结束，或已暂停、取消、完成");
      }
      const attempts = repository.listAttempts(mission.id);
      if (!attempts.length || attempts.some(attempt => !attempt.endedAt
        || !["SUCCEEDED", "FAILED_RECOVERABLE", "FAILED_TERMINAL"].includes(attempt.status))) {
        blocked("原执行仍在运行或退出状态不明");
      }
      const threads = attempts.flatMap(attempt => attempt.codexThreadId ? [attempt.codexThreadId] : []);
      if (threads.some(thread => thread !== conversation.codexThreadId)
        || (conversation.codexThreadId && !threads.length)) blocked("原执行线程与当前会话不一致");
      const operations = repository.listOperations(mission.id);
      if (operations.some(operation => operation.safetyClass !== "READ_ONLY"
        || !["COMPLETED", "FAILED", "CANCELLED"].includes(operation.status))) {
        blocked("原操作存在写入、副作用或未结算结果，需沿原恢复流程核对");
      }
      if (operations.length && !conversation.codexThreadId) blocked("缺少原操作所属的执行线程");
      const contract = repository.getAcceptanceContract(mission.id);
      if (!contract?.contractId || contract.originalUserRequest !== mission.goal) blocked("原始目标与验收记录不一致");
      const unsettled = this.database.sqlite.query(`SELECT id FROM dispatch_attempts
        WHERE (acceptance_lineage_id=? OR thread_id=?) AND state!='SETTLED' LIMIT 1`)
        .get(contract?.contractId ?? "", conversation.codexThreadId ?? "");
      if (unsettled) blocked("原模型派发尚未结算，不能重复提交");
      const approval = this.database.sqlite.query(`SELECT id FROM approval_requests
        WHERE mission_id=? AND status!='RESOLVED' LIMIT 1`).get(mission.id);
      if (approval) blocked("原操作的审批尚未结算");
    }
    return target.goal;
  }

  private async submitAdmittedTurn(conversation: ConversationRecord, rawPrompt: string, attachmentIds: string[]):
    Promise<{ runId: string; userMessage: MessageRecord }> {
    const conversationId = conversation.id;
    const prompt = rawPrompt.trim();
    if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
      throw new WorkbenchError(`Prompt must contain 1 to ${MAX_PROMPT_CHARS} characters`, 400, "invalid_prompt");
    }
    const artifactConflict = this.artifacts?.requestConflict(prompt) ?? [];
    if (artifactConflict.length > 0) {
      throw new WorkbenchError(
        `The current request names multiple output artifact types (${artifactConflict.join(", ")}); select exactly one.`,
        409,
        "ambiguous_artifact_type",
      );
    }
    if (conversation.archived) throw new WorkbenchError("Unarchive this conversation before continuing", 409, "archived");
    if (attachmentIds.length > 0 && !this.attachmentService) {
      throw new WorkbenchError("Attachment service is unavailable", 503, "attachment_service_unavailable");
    }
    const preparedAttachments = this.attachmentService?.prepareForTurn(conversationId, attachmentIds) ?? null;
    const continuationGoal = this.ordinaryContinuationGoal(conversation, prompt, attachmentIds);
    const taskPrompt = continuationGoal ?? prompt;

    const firstUserTurn = !this.database.listMessages(conversationId).some(message => message.eventType === "USER");
    const promptWorkspace = firstUserTurn ? explicitWorkspaceDirectory(prompt) : null;
    if (promptWorkspace && promptWorkspace.toLowerCase() !== conversation.cwd.toLowerCase()) {
      const previousCwd = conversation.cwd;
      conversation = this.database.updateConversation(conversationId, { cwd: promptWorkspace })!;
      this.logger.write("info", "conversation.cwd_resolved_from_initial_goal", {
        conversationId, previousCwd, cwd: promptWorkspace,
      });
    }

    let modelRouting: AdaptiveModelRoutingDecision | undefined;
    if (this.missionRecovery) {
      const preliminary = classifyAdaptiveTask(taskPrompt);
      const history = this.missionRecovery.repository.adaptiveRoutingHistory(preliminary.taskClass);
      const priorMission = this.missionRecovery.repository.latestMissionForConversation(conversationId);
      const priorRouting = priorMission
        ? this.missionRecovery.repository.latestAdaptiveRouting(priorMission.id) : null;
      const priorFallbackSelectedCurrent = Boolean(priorMission && priorRouting
        && this.missionRecovery.repository.listRecoveryEvents(priorMission.id).some(event => {
          if (event.eventType !== "MODEL_FALLBACK_STARTED" || !event.plan
            || typeof event.plan !== "object" || Array.isArray(event.plan)) return false;
          return (event.plan as Record<string, unknown>).toModel === conversation.model;
        }));
      const requestedModel = priorRouting
        && (priorRouting.selectedModel === conversation.model || priorFallbackSelectedCurrent)
        ? priorRouting.requestedModel : conversation.model;
      modelRouting = routeAdaptiveMission({ prompt: taskPrompt, requestedModel, history });
      if (conversation.model !== modelRouting.selectedModel || conversation.effort !== modelRouting.reasoningEffort) {
        conversation = this.database.updateConversation(conversationId, {
          model: modelRouting.selectedModel,
          effort: modelRouting.reasoningEffort,
        })!;
      }
      this.logger.write("info", "mission.model_routed", {
        conversationId,
        requestedModel: modelRouting.requestedModel,
        selectedModel: modelRouting.selectedModel,
        reasoningEffort: modelRouting.reasoningEffort,
        verifierModel: modelRouting.verifierModel,
        routingReason: modelRouting.routingReason,
        taskFeatures: modelRouting.taskFeatures,
      });
    }

    const authoritativeEffort = effortForModel(conversation.model);
    if (conversation.effort !== authoritativeEffort) {
      conversation = this.database.updateConversation(conversationId, { effort: authoritativeEffort })!;
      this.logger.write("info", "conversation.model_effort_normalized", {
        conversationId,
        model: conversation.model,
        effort: authoritativeEffort,
      });
    }

    const attachmentMetadata = preparedAttachments?.records.map(record => ({
      id: record.id,
      filename: record.filename,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      documentKind: record.documentKind,
      parser: record.parser,
      parserVersion: record.parserVersion,
      preview: record.preview,
      status: record.status,
    })) ?? [];
    const userMessage = attachmentMetadata.length > 0
      ? this.database.appendMessageWithAttachments(conversationId, prompt, attachmentIds, {
        attachments: attachmentMetadata,
      })
      : this.database.appendMessage(conversationId, "USER", prompt, { role: "user" });
    this.publish(userMessage);
    if (conversation.title === "New conversation") {
      this.database.updateConversation(conversationId, { title: deterministicTitle(prompt) });
    }
    const runId = randomUUID();
    const controller = new AbortController();
    let desktop: { path: string } | undefined;
    try {
      const desktopRequested = /妗岄潰|桌面|\bdesktop\b/i.test(taskPrompt);
      const configuredKnownFolder = this.missionRecovery?.options.knownFolder;
      desktop = this.missionRecovery && desktopRequested
        ? configuredKnownFolder
          ? { path: configuredKnownFolder("Desktop") }
          : await resolveWindowsKnownFolderAsync("Desktop")
        : undefined;
    } catch (error) {
      const resolutionError = error instanceof KnownFolderResolutionError ? error : undefined;
      this.logger.write("error", "known_folder.resolution_failed", {
        conversationId, folder: resolutionError?.folder ?? "Desktop",
        attemptedSources: resolutionError?.attemptedSources ?? ["CONFIGURED_RESOLVER"],
        lastError: resolutionError?.lastError ?? (error instanceof Error ? error.message : String(error)),
      });
      throw new WorkbenchError("无法解析 Windows 桌面位置，请检查系统环境。", 503,
        "KNOWN_FOLDER_RESOLUTION_FAILED", {
          folder: resolutionError?.folder ?? "Desktop",
          attemptedSources: resolutionError?.attemptedSources ?? ["CONFIGURED_RESOLVER"],
          lastError: resolutionError?.lastError ?? (error instanceof Error ? error.message : String(error)),
        });
    }
    // A stop request does not make the resolver quiescent. Wait for its original result,
    // then prevent artifact/Mission/runner dispatch without discarding the saved USER.
    if (this.pendingSubmissionStopRequested) {
      this.publishStatus(conversationId, "Turn stopped before dispatch.", "turn_stopped", { runId });
      throw new WorkbenchError("Turn stopped before dispatch", 409, "turn_stopped_before_dispatch");
    }
    const documentHistory = this.missionRecovery?.repository.listMissionsForConversation(conversationId)
      .slice().reverse().map(mission => {
        const contract = this.missionRecovery!.repository.getAcceptanceContract(mission.id);
        return { goal: mission.goal, documentOnly: Boolean(contract
          && !missionRequiresSuccessfulToolOperation(mission.goal)
          && this.missionRecovery!.repository.listOperations(mission.id).every(operation => operation.safetyClass === "READ_ONLY")
          && contract.requirements.some(r => r.type === "ARTIFACT_READY")
          && contract.requirements.every(r => ["UNSAFE_OPERATION_GATE", "OPERATION_RESOLUTION", "ARTIFACT_READY",
            "SEMANTIC_COMPLETENESS"].includes(r.type))) };
      }) ?? [];
    // Recheck after asynchronous preparation; a continuation never opens admission
    // over a changed target or an operation that became unsettled while waiting.
    if (continuationGoal !== this.ordinaryContinuationGoal(
      this.database.getConversation(conversationId)!, prompt, attachmentIds)) {
      throw new WorkbenchError("原续接目标已变化，请核对后重试。", 409, "continuation_target_changed");
    }
    const effectiveGoal = continuationGoal
      ?? (attachmentIds.length ? prompt : resolveDocumentFollowupGoal(prompt, documentHistory));
    const artifact = this.artifacts?.prepareForPrompt(conversationId, runId, effectiveGoal, attachmentIds) ?? null;
    let missionContext;
    try {
      const missionInput = {
        conversationId: conversation.id,
        title: deterministicTitle(prompt),
        goal: effectiveGoal,
        cwd: conversation.cwd,
        ...(conversation.codexThreadId ? { threadId: conversation.codexThreadId } : {}),
        ...(desktop ? { knownFolder: () => desktop.path } : {}),
        ...(modelRouting ? { modelRouting } : {}),
      };
      missionContext = this.autonomousMode?.enabled
        ? this.autonomousMode.createMission(missionInput)
        : this.missionRecovery?.createTurnMission(missionInput);
    } catch (error) {
      throw new WorkbenchError(`Acceptance target resolution failed: ${error instanceof Error ? error.message : String(error)}`,
        503, "acceptance_target_resolution_failed");
    }
    if (artifact && missionContext && this.artifacts) {
      this.artifacts.bindMission(artifact, missionContext.mission.id);
    }
    const executionPrompt = continuationGoal
      ? `${effectiveGoal}\n\n用户本次请求：${prompt}\n这是同一目标的续接，仅完成剩余部分；保留已有结果，不重放已完成的工具调用。`
      : effectiveGoal;
    const baseInitialPrompt = missionContext && this.autonomousMode?.enabled
      ? this.autonomousMode.initialTurnPrompt(missionContext.mission.id, executionPrompt)
      : executionPrompt;
    const initialPrompt = preparedAttachments
      ? `${baseInitialPrompt}\n\n${preparedAttachments.promptContext}`
      : baseInitialPrompt;
    let workTurn: DurableWorkTurnContext | undefined;
    if (missionContext && this.durableWorkTurns && this.missionRecovery) {
      const acceptance = this.missionRecovery.repository.getAcceptanceContract(missionContext.mission.id);
      if (!acceptance?.contractId) throw new WorkbenchError("Mission acceptance lineage is unavailable", 503,
        "acceptance_lineage_unavailable");
      workTurn = this.durableWorkTurns.beginExternal({
        workflowRunId: missionContext.mission.id,
        ...(conversation.codexThreadId ? { knownThreadId: conversation.codexThreadId } : {}),
        acceptanceLineageId: acceptance.contractId,
        externalHumanSubmitId: userMessage.id,
        dispatchKey: `${missionContext.mission.id}:work-turn:1`,
        payload: initialPrompt,
      });
    }
    this.active = { conversationId, controller, runId, artifact,
      ...(missionContext ? { missionId: missionContext.mission.id, attemptId: missionContext.attempt.id } : {}),
      ...(workTurn ? { workTurn } : {}) };
    this.database.updateConversation(conversationId, { status: "running", lastTurnAt: new Date().toISOString() });
    this.logger.write("info", "turn.started", { conversationId, runId, resumed: Boolean(conversation.codexThreadId),
      ...(workTurn ? { workTurnOrdinal: workTurn.ordinal, dispatchAttemptId: workTurn.dispatchAttemptId } : {}) });
    void this.executeTurn(this.database.getConversation(conversationId)!, initialPrompt, runId, controller, artifact);
    return { runId, userMessage };
  }

  stopTurn(conversationId: string): boolean {
    const queued = this.pendingContinuation?.conversationId === conversationId ? this.pendingContinuation : null;
    // Latch before reconciliation: a failed durable stop must not let this queued callback execute.
    // Keep admission until that original callback (or its original queue failure) settles.
    if (queued) queued.stopRequested = true;
    if (this.pendingSubmissionConversationId === conversationId && this.active?.conversationId !== conversationId) {
      this.pendingSubmissionStopRequested = true;
      return true;
    }
    if (!this.active || this.active.conversationId !== conversationId) {
      const pending = [...this.pendingCapacityRetries.values()]
        .find(value => value.conversationId === conversationId);
      if (!pending) {
        const settled = this.missionRecovery?.cancelConversationMissions(conversationId);
        if (queued) {
          this.database.updateConversation(conversationId, { status: "stopping" });
          this.publishStatus(conversationId, "Stop requested for queued Mission continuation.", "mission_stop_requested", {
            cancelledMissionIds: settled?.cancelledMissionIds ?? [],
            waitingUserMissionIds: settled?.waitingUserMissionIds ?? [],
          });
          return true;
        }
        const changed = Boolean(settled
          && (settled.cancelledMissionIds.length > 0 || settled.waitingUserMissionIds.length > 0));
        if (!changed) return false;
        this.database.updateConversation(conversationId, { status: "idle" });
        this.publishStatus(conversationId, "Stopped durable Mission execution.", "mission_stopped", {
          cancelledMissionIds: settled!.cancelledMissionIds,
          waitingUserMissionIds: settled!.waitingUserMissionIds,
        });
        this.logger.write("info", "mission.stop_reconciled_without_active_turn", {
          conversationId, ...settled,
        });
        return true;
      }
      this.database.updateConversation(conversationId, { status: "stopping" });
      this.logger.write("info", "turn.model_capacity_cooldown_stop_requested", {
        conversationId, runId: pending.runId, missionId: pending.missionId,
      });
      pending.controller.abort();
      return true;
    }
    this.database.updateConversation(conversationId, { status: "stopping" });
    this.logger.write("info", "turn.stop_requested", { conversationId, runId: this.active.runId });
    this.active.controller.abort();
    return true;
  }

  resumeRecoveredMission(missionId: string): boolean {
    if (this.active || this.pendingSubmissionConversationId || this.pendingContinuation || !this.missionRecovery) return false;
    if (this.durableWorkTurns) {
      const assessment = this.durableWorkTurns.assessAutomaticMissionRecovery(missionId);
      if (!assessment.allowed) {
        this.missionRecovery.blockUnsafeAutomaticRecovery(missionId, assessment.reason);
        this.logger.write("error", "turn.post_tool_restart_recovery_blocked", {
          missionId, reason: assessment.reason, blindReplayAllowed: false,
        });
        return false;
      }
    }
    const resumed = this.missionRecovery.resumeAfterRestart(missionId);
    if (!resumed) return false;
    const conversation = this.database.getConversation(resumed.context.mission.conversationId);
    if (!conversation || !resumed.context.attempt.codexThreadId) return false;
    let workTurn: DurableWorkTurnContext | undefined;
    if (this.durableWorkTurns) {
      try {
        workTurn = this.durableWorkTurns.beginRecoveryContinuation(missionId, {
          threadId: resumed.context.attempt.codexThreadId,
          dispatchKey: `${missionId}:work-turn:2`,
          payload: resumed.prompt,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.missionRecovery.blockUnsafeAutomaticRecovery(missionId, reason);
        this.logger.write("error", "turn.post_tool_restart_recovery_prepare_blocked", {
          missionId, reason, blindReplayAllowed: false,
        });
        return false;
      }
    }
    return this.scheduleContinuation(conversation, { missionId, kind: "RECOVERY", stepId: resumed.context.step.id,
      attemptId: resumed.context.attempt.id, threadId: resumed.context.attempt.codexThreadId }, () => {
      const runId = randomUUID();
      const controller = new AbortController();
      this.active = { conversationId: conversation.id, controller, runId, artifact: null,
        missionId, attemptId: resumed.context.attempt.id, ...(workTurn ? { workTurn } : {}) };
      this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
      const message = this.database.appendMessage(conversation.id, "SYSTEM_STATUS",
        "Recovering durable post-tool continuation after restart.", {
          role: "system", metadata: { code: "post_tool_restart_recovery", runId, missionId },
        });
      this.publish(message);
      this.logger.write("info", "turn.post_tool_restart_recovery_started", { conversationId: conversation.id, runId, missionId });
      void this.executeTurn({ ...conversation, codexThreadId: resumed.context.attempt.codexThreadId },
        resumed.prompt, runId, controller, null);
    });
  }

  private handleModelCapacityFailure(conversation: ConversationRecord, runId: string,
    missionId: string, error: unknown): boolean {
    if (!this.failureDiagnostics || !this.missionRecovery) return false;
    try {
      if (this.active?.runId === runId) this.active = null;
      const normalized = normalizeModelProviderFailure(error, {
        provider: "browser_chatgpt", model: conversation.model,
        message: "Selected model is at capacity. Please try a different model.",
      });
      const fallback = this.modelRouter?.routeCapacity({
        taskId: runId,
        missionId,
        currentModel: conversation.model,
        error: normalized,
        errorMessage: normalized.message,
        provider: normalized.provider,
        lastState: this.missionRecovery.repository.getMission(missionId)?.status ?? "UNKNOWN",
      });
      if (fallback?.action === "RETRY_AFTER_COOLDOWN") {
        const pendingRunId = randomUUID();
        const pendingController = new AbortController();
        const pending: PendingCapacityRetry = {
          conversationId: conversation.id,
          missionId,
          runId: pendingRunId,
          controller: pendingController,
          cancel: () => {},
        };
        this.pendingCapacityRetries.set(missionId, pending);
        pendingController.signal.addEventListener("abort", () => {
          const current = this.pendingCapacityRetries.get(missionId);
          if (!current || current.runId !== pendingRunId) return;
          current.cancel();
          this.pendingCapacityRetries.delete(missionId);
          const repository = this.missionRecovery!.repository;
          let mission = repository.getMission(missionId);
          const step = mission?.currentStepId
            ? repository.listSteps(missionId).find(value => value.id === mission!.currentStepId) : null;
          const attempt = repository.listAttempts(missionId)
            .find(value => value.id === fallback.context.attempt.id);
          if (mission && attempt && ["CREATED", "STARTED", "ACTIVE"].includes(attempt.status)) {
            repository.markAttemptFailure(attempt.id, "FAILED_RECOVERABLE", mission.fencingToken, {
              failureClass: "EXTERNAL_MODEL_CAPACITY",
              failureCode: "model_capacity_cooldown_cancelled",
              failureSummary: "Bounded model-capacity cooldown was stopped by the user or application shutdown.",
            });
          }
          mission = repository.getMission(missionId);
          if (mission && step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
            repository.transitionStep(step.id, "WAITING_USER", mission.fencingToken);
          }
          mission = repository.getMission(missionId);
          if (mission && ["PLANNING", "RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
            repository.transitionMission(mission.id, "WAITING_USER", mission.fencingToken);
          }
          this.database.updateConversation(conversation.id, { status: "idle" });
          this.publishStatus(conversation.id, "模型容量等待已停止；任务检查点仍然保留。",
            "model_capacity_cooldown_cancelled", { missionId, runId: pendingRunId,
              retryAttempt: fallback.retryAttempt, duplicateToolExecutionAllowed: false });
        }, { once: true });
        try {
          pending.cancel = this.capacityRetryScheduler(fallback.retryAfterMs, () => {
            const current = this.pendingCapacityRetries.get(missionId);
            if (!current || current.runId !== pendingRunId || pendingController.signal.aborted) return;
            const mission = this.missionRecovery!.repository.getMission(missionId);
            if (!mission || !["PLANNING", "RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
              this.pendingCapacityRetries.delete(missionId);
              return;
            }
            this.scheduleContinuation(conversation, { missionId, kind: "MODEL_CAPACITY_RETRY",
              stepId: fallback.context.step.id, attemptId: fallback.context.attempt.id,
              ...(fallback.threadId ? { threadId: fallback.threadId } : {}) }, () => {
              const scheduled = this.pendingCapacityRetries.get(missionId);
              if (!scheduled || scheduled.runId !== pendingRunId || pendingController.signal.aborted) return;
              this.pendingCapacityRetries.delete(missionId);
              this.active = { conversationId: conversation.id, controller: pendingController, runId: pendingRunId,
                artifact: null, missionId, attemptId: fallback.context.attempt.id };
              this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
              this.publishStatus(conversation.id, "模型容量冷却结束，正在同一 Codex 线程继续任务。",
                "model_capacity_retry_started", { missionId, runId: pendingRunId,
                  model: fallback.model, backendModelId: fallback.backendModelId,
                  retryAttempt: fallback.retryAttempt, sameCodexThread: Boolean(fallback.threadId),
                  duplicateToolExecutionAllowed: false });
              this.logger.write("info", "mission.model_capacity_retry_started", {
                conversationId: conversation.id, missionId, runId: pendingRunId,
                model: fallback.model, backendModelId: fallback.backendModelId,
                retryAttempt: fallback.retryAttempt, sameCodexThread: Boolean(fallback.threadId),
                completedOperationIds: fallback.completedOperationIds,
                duplicateToolExecutionAllowed: false,
              });
              void this.executeTurn({ ...conversation,
                ...(fallback.threadId ? { codexThreadId: fallback.threadId } : {}) },
              fallback.prompt, pendingRunId, pendingController, null);
            }, () => pendingController.abort());
          });
        } catch (scheduleError) {
          pendingController.abort();
          throw scheduleError;
        }
        this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
        const waitMinutes = fallback.retryAfterMs < 60_000
          ? `${Math.ceil(fallback.retryAfterMs / 1_000)} 秒`
          : `${Math.ceil(fallback.retryAfterMs / 60_000)} 分钟`;
        this.publishStatus(conversation.id, ["模型容量不足，任务已保存。", "",
          `当前模型：${fallback.backendModelId}`, "没有把同一模型的推理强度当作备用模型。", "",
          `将在 ${waitMinutes} 后自动重试（${fallback.retryAttempt}/${fallback.maxRetryAttempts}）。`].join("\n"),
        "model_capacity_cooldown", { missionId, runId, ERROR_REPORT: fallback.diagnostic.ERROR_REPORT,
          model: fallback.model, backendModelId: fallback.backendModelId,
          retryAttempt: fallback.retryAttempt, maxRetryAttempts: fallback.maxRetryAttempts,
          retryAfterMs: fallback.retryAfterMs, retryAt: fallback.retryAt,
          checkpointSaved: true, sameCodexThread: Boolean(fallback.threadId),
          trueModelFallbackAvailable: false, duplicateToolExecutionAllowed: false });
        this.logger.write("warn", "mission.model_capacity_cooldown_started", {
          conversationId: conversation.id, runId, missionId,
          model: fallback.model, backendModelId: fallback.backendModelId,
          retryAttempt: fallback.retryAttempt, maxRetryAttempts: fallback.maxRetryAttempts,
          retryAfterMs: fallback.retryAfterMs, retryAt: fallback.retryAt,
          checkpointSaved: true, sameCodexThread: Boolean(fallback.threadId),
          trueModelFallbackAvailable: false, completedOperationIds: fallback.completedOperationIds,
          duplicateToolExecutionAllowed: false,
        });
        return true;
      }
      if (fallback?.action === "FALLBACK") {
        const updated = this.database.updateConversation(conversation.id, {
          model: fallback.toModel,
          effort: fallback.toEffort,
          status: "running",
          lastTurnAt: new Date().toISOString(),
        });
        if (!updated) throw new Error("Conversation disappeared while applying a model fallback");
        const currentLabel = CHATGPT_WEB_MODEL_ROUTES.find(route => route.slug === fallback.fromModel)?.displayName
          ?? fallback.fromModel;
        const nextLabel = CHATGPT_WEB_MODEL_ROUTES.find(route => route.slug === fallback.toModel)?.displayName
          ?? fallback.toModel;
        this.publishStatus(conversation.id, ["正在切换备用模型：", "", "当前：", currentLabel,
          "", "原因：", "模型容量不足", "", "下一步：", nextLabel].join("\n"), "model_capacity_fallback", {
          missionId,
          runId,
          ERROR_REPORT: fallback.diagnostic.ERROR_REPORT,
          currentModel: fallback.fromModel,
          nextModel: fallback.toModel,
          fallbackAttempt: fallback.fallbackAttempt,
          maxFallbackAttempts: fallback.maxFallbackAttempts,
          checkpointSaved: true,
          sameCodexThread: Boolean(fallback.threadId),
          automaticRetryScheduled: true,
          duplicateToolExecutionAllowed: false,
        });
        this.logger.write("warn", "mission.model_capacity_fallback_started", {
          conversationId: conversation.id,
          runId,
          missionId,
          currentModel: fallback.fromModel,
          nextModel: fallback.toModel,
          fallbackAttempt: fallback.fallbackAttempt,
          maxFallbackAttempts: fallback.maxFallbackAttempts,
          checkpointSaved: true,
          sameCodexThread: Boolean(fallback.threadId),
          completedOperationIds: fallback.completedOperationIds,
          duplicateToolExecutionAllowed: false,
        });
        const mission = this.missionRecovery.repository.getMission(missionId);
        const verificationFallback = mission?.status === "VERIFYING"
          || Boolean(this.missionRecovery.repository.latestCandidateFinal(missionId));
        if (verificationFallback) {
          queueMicrotask(() => this.resumeVerification(missionId));
          return true;
        }
        return this.scheduleContinuation(updated, { missionId, kind: "MODEL_FALLBACK",
          stepId: fallback.context.step.id, attemptId: fallback.context.attempt.id,
          ...(fallback.threadId ? { threadId: fallback.threadId } : {}) }, () => {
          const nextRunId = randomUUID();
          const nextController = new AbortController();
          this.active = { conversationId: updated.id, controller: nextController, runId: nextRunId,
            artifact: null, missionId, attemptId: fallback.context.attempt.id };
          void this.executeTurn({ ...updated, ...(fallback.threadId ? { codexThreadId: fallback.threadId } : {}) },
            fallback.prompt, nextRunId, nextController, null);
        });
      }
      const diagnostic = this.failureDiagnostics.handleModelCapacity({
        taskId: runId,
        missionId,
        error: normalized,
        errorMessage: normalized.message,
        provider: normalized.provider,
        model: conversation.model,
        lastState: this.missionRecovery.repository.getMission(missionId)?.status ?? "UNKNOWN",
      });
      this.database.updateConversation(conversation.id, { status: "idle" });
      this.publishStatus(conversation.id, diagnostic.userMessage, "model_capacity_waiting_user", {
        missionId,
        runId,
        ERROR_REPORT: diagnostic.ERROR_REPORT,
        detector: diagnostic.detector,
        retryLimit: 0,
        automaticRetryScheduled: false,
        checkpointSaved: true,
        alternateModels: diagnostic.alternateModels,
        duplicateToolExecutionAllowed: false,
      });
      this.logger.write("warn", "mission.model_capacity_waiting_user", {
        conversationId: conversation.id,
        runId,
        missionId,
        providerErrorCode: normalized.code,
        ERROR_REPORT: diagnostic.ERROR_REPORT,
        detector: diagnostic.detector,
        checkpointSaved: true,
        automaticRetryScheduled: false,
      });
      return true;
    } catch (diagnosticError) {
      this.logger.write("error", "mission.model_capacity_diagnostic_failed", {
        conversationId: conversation.id, runId, missionId,
        message: diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
      });
      return false;
    }
  }

  resumePhase4Mission(missionId: string, recoveryReason: string): boolean {
    if (this.active || this.pendingSubmissionConversationId || this.pendingContinuation || !this.missionRecovery) return false;
    const missionBeforeResume = this.missionRecovery.repository.getMission(missionId);
    const lastAttempt = this.missionRecovery.repository.listAttempts(missionId).at(-1);
    if (this.completion && this.missionRecovery.repository.latestCandidateFinal(missionId)
      && (missionBeforeResume?.status === "VERIFYING" || lastAttempt?.component.startsWith("mission-verifier"))) {
      return this.resumeVerification(missionId);
    }
    if (this.durableWorkTurns) {
      const assessment = this.durableWorkTurns.assessAutomaticMissionRecovery(missionId);
      if (!assessment.allowed) {
        this.missionRecovery.blockUnsafeAutomaticRecovery(missionId, assessment.reason);
        this.logger.write("error", "turn.phase4_component_recovery_blocked", {
          missionId, recoveryReason, reason: assessment.reason, blindReplayAllowed: false,
        });
        return false;
      }
    }
    if (!this.durableWorkTurns && classifyMissionError({ code: recoveryReason }) === "MODEL_CAPACITY_ERROR") {
      const conversation = missionBeforeResume ? this.database.getConversation(missionBeforeResume.conversationId) : null;
      if (!missionBeforeResume || !conversation) return false;
      return this.handleModelCapacityFailure(conversation, randomUUID(), missionId, {
        code: "external_model_capacity",
        provider: "browser_chatgpt",
        message: lastAttempt?.failureSummary ?? "Selected model is at capacity. Please try a different model.",
      });
    }
    const resumed = this.missionRecovery.resumeAfterComponentFailure(missionId, recoveryReason);
    if (!resumed) return false;
    const conversation = this.database.getConversation(resumed.context.mission.conversationId);
    if (!conversation || !resumed.context.attempt.codexThreadId) return false;
    let workTurn: DurableWorkTurnContext | undefined;
    if (this.durableWorkTurns) {
      try {
        workTurn = this.durableWorkTurns.beginRecoveryContinuation(missionId, {
          threadId: resumed.context.attempt.codexThreadId,
          dispatchKey: `${missionId}:work-turn:2`,
          payload: resumed.prompt,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.missionRecovery.blockUnsafeAutomaticRecovery(missionId, reason);
        this.logger.write("error", "turn.phase4_component_recovery_prepare_blocked", {
          missionId, recoveryReason, reason, blindReplayAllowed: false,
        });
        return false;
      }
    }
    return this.scheduleContinuation(conversation, { missionId, kind: "RECOVERY", stepId: resumed.context.step.id,
      attemptId: resumed.context.attempt.id, threadId: resumed.context.attempt.codexThreadId }, () => {
      const runId = randomUUID();
      const controller = new AbortController();
      this.active = { conversationId: conversation.id, controller, runId, artifact: null,
        missionId, attemptId: resumed.context.attempt.id, ...(workTurn ? { workTurn } : {}) };
      this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
      const message = this.database.appendMessage(conversation.id, "SYSTEM_STATUS", "Recovering Mission after a component failure.", {
        role: "system", metadata: { code: "phase4_component_recovery", runId, missionId, recoveryReason },
      });
      this.publish(message);
      this.logger.write("info", "turn.phase4_component_recovery_started", {
        conversationId: conversation.id, runId, missionId, recoveryReason,
      });
      void this.executeTurn({ ...conversation, codexThreadId: resumed.context.attempt.codexThreadId },
        resumed.prompt, runId, controller, null);
    });
  }

  /** One verifier-only readmission after a fresh launcher-owned login receipt.
   * This does not make arbitrary WAITING_USER missions recoverable. */
  resumeAuthenticationBlockedVerification(confirmedAt: string | null | undefined): boolean {
    const confirmed = confirmedAt ? Date.parse(confirmedAt) : NaN;
    if (!Number.isFinite(confirmed) || confirmed > Date.now()
      || this.active || this.pendingSubmissionConversationId || this.pendingContinuation
      || !this.missionRecovery || !this.processRecovery || !this.completion) return false;
    const recovery = this.missionRecovery, repository = recovery.repository;
    const claimed = this.database.sqlite.transaction(() => {
      // Do not revive old, superseded or archived requests merely because a user logged in.
      const latest = this.database.sqlite.query("SELECT id FROM missions ORDER BY created_at DESC, id DESC LIMIT 1")
        .get() as { id: string } | null;
      const mission = latest ? repository.getMission(latest.id) : null;
      if (!mission || mission.status !== "WAITING_USER" || !mission.currentStepId) return null;
      const control = repository.getMissionControl(mission.id);
      const conversation = this.database.getConversation(mission.conversationId);
      if (!conversation || conversation.archived || control?.paused || control?.pauseRequested
        || this.processRecovery!.hasUnsettledComponentRecovery(mission.id)
        || this.missionTurnPump?.hasUnsettledContinuation(mission.id)) return null;
      const phaseRows = this.database.sqlite.query("SELECT id,lease_expires_at FROM missions WHERE status IN ('RUNNING','RECOVERING','VERIFYING')")
        .all() as Array<{ id: string; lease_expires_at: string | null }>;
      for (const other of phaseRows) {
        // A committed pause deliberately retains its resume phase. It is not a
        // live worker, but a pause label alone cannot settle an in-flight effect.
        const paused = repository.getMissionControl(other.id);
        if (!paused?.paused || paused.pauseRequested
          || (other.lease_expires_at && Date.parse(other.lease_expires_at) > Date.now())
          || repository.listAttempts(other.id).some(a => ["CREATED", "STARTED", "ACTIVE"].includes(a.status) || !a.endedAt)
          || repository.listOperations(other.id).some(o => !["COMPLETED", "CANCELLED"].includes(o.status))
          || this.processRecovery!.hasUnsettledComponentRecovery(other.id)
          || this.missionTurnPump?.hasUnsettledContinuation(other.id)) return null;
        if (this.database.sqlite.query("SELECT thread_id FROM mission_thread_leases WHERE mission_id=? AND lease_expires_at>? LIMIT 1")
          .get(other.id, new Date().toISOString())) return null;
        if (this.database.sqlite.query(`SELECT id FROM approval_requests WHERE mission_id=?
          AND (status<>'RESOLVED' OR response_state='UNKNOWN') LIMIT 1`).get(other.id)) return null;
        if (this.database.sqlite.query(`SELECT d.id FROM dispatch_attempts d
          JOIN work_turn_sequences s ON s.acceptance_lineage_id=d.acceptance_lineage_id
          WHERE s.workflow_run_id=? AND d.state<>'SETTLED' LIMIT 1`).get(other.id)) return null;
      }
      const attempts = repository.listAttempts(mission.id), last = attempts.at(-1);
      if (!last || last.component !== "mission-verifier" || last.status !== "FAILED_RECOVERABLE"
        || !last.endedAt || !last.codexThreadId || last.failureClass !== "AUTH_SESSION_INVALID"
        || !last.failureSummary?.includes("the Temporary Chat page is signed out")
        || attempts.some(a => ["CREATED", "STARTED", "ACTIVE"].includes(a.status)
          || a.component === "mission-verifier-restart")) return null;
      const checkpoints = repository.listCheckpoints(mission.id), wait = checkpoints.at(-1);
      const state = wait?.state as Record<string, unknown> | undefined;
      if (!wait || state?.missionEvent !== "MISSION_RECOVERY_WAITING_USER"
        || state.failureDomain !== "AUTH_SESSION_INVALID" || state.interruptedAttemptId !== last.id
        || confirmed <= Date.parse(wait.createdAt) || confirmed <= Date.parse(last.endedAt)
        || checkpoints.some(c => (c.state as Record<string, unknown>)?.missionEvent === "AUTH_VERIFIER_READMISSION_CLAIMED")) return null;
      const candidate = repository.latestCandidateFinal(mission.id);
      const step = repository.listSteps(mission.id).find(s => s.id === mission.currentStepId);
      if (!candidate || !step || step.status !== "WAITING_USER"
        || repository.listOperations(mission.id).some(o => !["COMPLETED", "CANCELLED"].includes(o.status))) return null;
      if (this.database.sqlite.query(`SELECT id FROM approval_requests WHERE mission_id=?
        AND (status<>'RESOLVED' OR response_state='UNKNOWN') LIMIT 1`).get(mission.id)) return null;
      const sequence = this.database.sqlite.query(`SELECT id FROM work_turn_sequences
        WHERE workflow_run_id=? AND external_human_submit_id IS NOT NULL`).get(mission.id);
      const roundOne = this.database.sqlite.query(`SELECT d.id FROM sequenced_work_turns w
        JOIN work_turn_sequences s ON s.id=w.sequence_id JOIN dispatch_attempts d ON d.id=w.dispatch_attempt_id
        WHERE s.workflow_run_id=? AND w.ordinal=1 AND d.state='SETTLED'`).get(mission.id);
      if (!sequence || !roundOne || this.database.sqlite.query(`SELECT d.id FROM dispatch_attempts d
        JOIN work_turn_sequences s ON s.acceptance_lineage_id=d.acceptance_lineage_id
        WHERE s.workflow_run_id=? AND d.state<>'SETTLED' LIMIT 1`).get(mission.id)) return null;
      if (mission.ownerInstanceId && mission.ownerInstanceId !== recovery.instanceId
        && mission.leaseExpiresAt && Date.parse(mission.leaseExpiresAt) > Date.now()) return null;
      const threadLease = repository.getThreadLease(last.codexThreadId);
      if (threadLease?.leaseExpiresAt && Date.parse(threadLease.leaseExpiresAt) > Date.now()
        && (threadLease.ownerInstanceId !== recovery.instanceId || threadLease.missionId !== mission.id)) return null;
      // Lease, durable one-shot claim and phase change commit together. Acquisition
      // also fences the native thread; no scheduling occurs inside this transaction.
      const owned = repository.acquireMissionLease(mission.id, recovery.instanceId, recovery.leaseMs);
      repository.checkpoint({ missionId: mission.id, stepId: step.id, attemptId: last.id,
        eventType: "MODEL_CONTINUATION", state: { missionEvent: "AUTH_VERIFIER_READMISSION_CLAIMED",
          confirmedAt, candidateFinalHash: candidate.hash, interruptedAttemptId: last.id,
          workTurnReplayAllowed: false, duplicateToolExecutionAllowed: false } }, owned.fencingToken);
      repository.transitionStep(step.id, "RECOVERING", owned.fencingToken);
      repository.transitionMission(mission.id, "RECOVERING", owned.fencingToken);
      if (!this.verificationResumeContext(mission.id)) throw new Error("Authentication verifier readmission lost its checkpoint");
      return { missionId: mission.id, conversationId: conversation.id };
    })();
    if (!claimed) return false;
    const hold = (error: unknown) => recovery.blockUnsafeAutomaticRecovery(claimed.missionId,
      `AUTH_VERIFIER_READMISSION_NOT_DISPATCHED:${redactWorkbenchText(error instanceof Error ? error.message : String(error))}`);
    try {
      if (!this.resumeVerification(claimed.missionId, hold)) { hold("queue rejected"); return false; }
    } catch (error) { hold(error); throw error; }
    this.publishStatus(claimed.conversationId, "登录状态已恢复，正在从保存的结果继续验收；不会重发原任务。",
      "mission_auth_verifier_readmitted", { missionId: claimed.missionId, workTurnReplayAllowed: false });
    return true;
  }

  private verificationResumeContext(missionId: string) {
    if (this.active || this.pendingSubmissionConversationId || this.pendingContinuation || !this.missionRecovery || !this.completion) return null;
    const mission = this.missionRecovery.repository.getMission(missionId);
    // A saved candidate or delayed recovery hook does not authorize resuming an inactive Mission.
    if (!mission || !["VERIFYING", "RECOVERING"].includes(mission.status)) return null;
    const conversation = this.database.getConversation(mission.conversationId);
    if (!conversation) return null;
    const attempts = this.missionRecovery.repository.listAttempts(missionId);
    // Verification recovery is deliberately narrower than general component recovery. The durable
    // candidate may be verified once after a qualified transient provider failure, but a failed
    // restart must never create another verifier Attempt (or fall back to replaying WORK).
    if (!this.missionRecovery.repository.latestCandidateFinal(missionId)
      || attempts.some(attempt => attempt.component === "mission-verifier-restart")) return null;
    const lastAttempt = attempts.at(-1);
    return { mission, conversation, lastAttempt };
  }

  resumeVerification(missionId: string, onFailure?: (error: unknown) => void): boolean {
    const context = this.verificationResumeContext(missionId);
    if (!context) return false;
    const { mission, conversation, lastAttempt } = context;
    return this.scheduleContinuation(conversation, { missionId, kind: "RECOVERY",
      ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      ...(lastAttempt ? { attemptId: lastAttempt.id } : {}),
      ...(lastAttempt?.codexThreadId ? { threadId: lastAttempt.codexThreadId } : {}) }, () => {
      const runId = randomUUID();
      const controller = new AbortController();
      this.active = { conversationId: conversation.id, controller, runId, artifact: null, missionId };
      this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
      this.publishStatus(conversation.id, "正在恢复任务完成验证…", "verification_restart_recovery", { runId, missionId });
      void (async () => {
      try {
        await this.completion!.refreshApplicationWindowEvidence(missionId);
        if (controller.signal.aborted || this.active?.runId !== runId) return;
        const outcome = this.completion!.resume(missionId, conversation.cwd);
        const scheduled = await this.handleCompletionOutcome(conversation, runId, controller, outcome);
        if (!scheduled && this.active?.runId === runId) this.active = null;
      } catch (error) {
        await this.handleMissionVerifierFailure(conversation, runId, missionId, error, controller.signal);
      }
      })();
    }, onFailure);
  }

  /**
   * A model verifier is an independent, read-only child turn. Once the WORK turn has produced a
   * durable candidate final, a verifier/provider failure must never unwind into WORK-turn replay
   * handling. Resume only from the candidate checkpoint through the bounded component-recovery
   * ladder; CompletionCoordinator.resume creates the sole verifier-restart Attempt and never a
   * durable WORK dispatch or business Operation.
   */
  private async handleMissionVerifierFailure(conversation: ConversationRecord, runId: string,
    missionId: string, error: unknown, signal?: AbortSignal): Promise<void> {
    if ((error as { code?: unknown } | null)?.code === "autonomous_continuation_handoff_unsettled") {
      if (this.active?.runId === runId) this.active = null;
      this.publishStatus(conversation.id,
        "验证回调结果的续接记录未能确认。原结果与记录错误保留在交接错误中；请核查原执行，本次不会自动重试。",
        "autonomous_continuation_handoff_unsettled", { missionId, runId, blindReplayAllowed: false });
      return;
    }
    // Stop and a runner's unconfirmed closure are not recoverable Provider failures.
    // Keep the saved candidate unpublished; never retry against the retained authority.
    const stopUnconfirmed = signal?.aborted || (this.active?.runId === runId && this.active.controller.signal.aborted)
      || (error as { code?: unknown } | null)?.code === "mission_verifier_stop_unconfirmed";
    if (stopUnconfirmed || (error as { code?: unknown } | null)?.code === "mission_verifier_execution_unconfirmed") {
      const code = stopUnconfirmed ? "mission_verifier_stop_unconfirmed" : "mission_verifier_execution_unconfirmed";
      const reason = `${stopUnconfirmed ? "VERIFIER_STOP_UNCONFIRMED" : "VERIFIER_EXECUTION_UNCONFIRMED"}:${redactWorkbenchText(error instanceof Error ? error.message : String(error))}`;
      try {
        this.missionRecovery?.blockUnsafeAutomaticRecovery(missionId, reason);
      } catch (settlementError) {
        this.logger.write("error", stopUnconfirmed ? "mission.verifier_stop_record_failed" : "mission.verifier_closure_record_failed", { missionId, runId, reason,
          message: settlementError instanceof Error ? settlementError.message : String(settlementError) });
      }
      this.database.updateConversation(conversation.id, { status: "error" });
      this.publishStatus(conversation.id,
        stopUnconfirmed
          ? "已收到停止请求，但验证执行退出或取消记录尚未确认。已阻止自动恢复，请先核查原执行。"
          : "验证执行尚未确认关闭。已保留原结果并阻止自动重试，任务尚未完成；需先核查原执行的退出状态。",
        code, { missionId, runId, reason, blindReplayAllowed: false });
      if (this.active?.runId === runId) this.active = null;
      return;
    }
    const normalizedFailure = normalizeModelProviderFailure(error, {
      provider: "browser_chatgpt", model: conversation.model,
    });
    const content = redactWorkbenchText(normalizedFailure.message);
    const errorType = classifyMissionError(normalizedFailure);
    // Preserve the already-classified auth cause in the user handoff. This is
    // presentation only: closure guards and the bounded recovery plan still decide
    // whether anything may resume, and saved candidates remain unpublished.
    const authHandoffMessage = errorType === "MODEL_AUTH_ERROR"
      ? "ChatGPT 登录或验证尚未通过，任务验收已停止。程序会自动核验登录状态，仅当页面实际要求时才需本人输入凭据或完成安全验证。已有待验收结果已保留，任务尚未完成；认证恢复且安全检查通过后仅续接一次验收，请不要重发任务。"
      : undefined;
    const providerFailure = { code: redactWorkbenchText(normalizedFailure.code), errorType, message: content };
    this.logger.write("error", "mission.verification_restart_failed", { missionId,
      message: normalizedFailure.message });
    if (this.active?.runId === runId) this.active = null;
    if (this.missionRecovery?.repository.isMissionPaused(missionId)) return;
    if (errorType === "MODEL_CAPACITY_ERROR"
      && this.handleModelCapacityFailure(conversation, runId, missionId, normalizedFailure)) return;
    if (this.failureDiagnostics) {
      try {
        this.failureDiagnostics.capture({ taskId: runId, missionId, error: normalizedFailure,
          errorMessage: normalizedFailure.message, model: conversation.model,
          provider: normalizedFailure.provider,
          lastState: this.missionRecovery?.repository.getMission(missionId)?.status ?? "UNKNOWN" });
      } catch (diagnosticError) {
        this.logger.write("error", "mission.verifier_error_report_failed", { missionId,
          message: diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError) });
      }
    }
    const failureDomain = classifyMissionFailure(normalizedFailure);
    this.missionRecovery?.markActiveAttemptFailure(missionId, failureDomain, content);
    if (!this.missionRecovery || !this.processRecovery) {
      this.database.updateConversation(conversation.id, { status: "idle" });
      this.publishStatus(conversation.id,
        authHandoffMessage ?? "The independent verifier stopped after the work result was saved. Its candidate checkpoint is preserved for recovery.",
        "mission_verifier_recovery_deferred", { missionId, runId, failureDomain, providerFailure,
          workTurnReplayAllowed: false, duplicateToolExecutionAllowed: false });
      return;
    }
    try {
      const plan = this.processRecovery.planComponentFailure(missionId, failureDomain, content);
      const candidate = this.missionRecovery.repository.latestCandidateFinal(missionId);
      this.logger.write("warn", "mission.verifier_component_recovery_started", {
        conversationId: conversation.id, missionId, runId, failureDomain,
        candidateFinalHash: candidate?.hash ?? null,
        workTurnReplayAllowed: false, duplicateToolExecutionAllowed: false,
      });
      const result = await this.processRecovery.execute(plan, {
        recreateBrowserPage: () => this.resumeVerification(missionId),
        recreateBrowserWorker: () => this.resumeVerification(missionId),
        restartBrowserProcess: () => this.resumeVerification(missionId),
        resumeCodex: () => this.resumeVerification(missionId),
        restartProvider: () => this.resumeVerification(missionId),
        resumeWorkbench: () => this.resumeVerification(missionId),
      });
      this.logger.write(result.status === "RECOVERED" ? "info" : "warn",
        "mission.verifier_component_recovery_settled", {
          conversationId: conversation.id, missionId, runId, failureDomain,
          recoveryStatus: result.status, recoveryAttempt: result.plan.recoveryAttempt,
          candidateFinalHash: candidate?.hash ?? null,
          workTurnReplayAllowed: false, duplicateToolExecutionAllowed: false,
        });
      if (result.status === "WAITING_USER" || result.status === "TERMINAL") {
        this.database.updateConversation(conversation.id, { status: result.status === "TERMINAL" ? "error" : "idle" });
        this.publishStatus(conversation.id,
          authHandoffMessage ?? (result.status === "TERMINAL"
            ? "Independent completion verification exhausted its bounded recovery budget."
            : "Independent completion verification is waiting for user direction after bounded recovery."),
          result.status === "TERMINAL" ? "mission_verifier_recovery_terminal" : "mission_verifier_recovery_waiting_user",
          { missionId, runId, failureDomain, providerFailure, candidateFinalHash: candidate?.hash ?? null,
            workTurnReplayAllowed: false, duplicateToolExecutionAllowed: false });
      }
    } catch (recoveryError) {
      if ((recoveryError as { code?: unknown } | null)?.code === "mission_recovery_handoff_unsettled") {
        this.publishStatus(conversation.id,
          "恢复动作已经调用，但结果与当前任务归属未能安全结算。请核查原执行；本次不会自动重试。",
          "mission_recovery_handoff_unsettled", { missionId: missionId, runId, failureDomain,
            summary: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
            blindReplayAllowed: false });
        return;
      }
      this.database.updateConversation(conversation.id, { status: "idle" });
      this.logger.write("error", "mission.verifier_component_recovery_failed", { missionId,
        message: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
        workTurnReplayAllowed: false, duplicateToolExecutionAllowed: false });
      this.publishStatus(conversation.id,
        authHandoffMessage ?? "The independent verifier recovery could not be scheduled. The saved candidate remains unpublished and no work was replayed.",
        "mission_verifier_recovery_deferred", { missionId, runId, failureDomain, providerFailure,
          workTurnReplayAllowed: false, duplicateToolExecutionAllowed: false });
    }
  }

  private async executeTurn(
    conversation: ConversationRecord,
    prompt: string,
    runId: string,
    controller: AbortController,
    artifact: PreparedArtifact | null,
  ): Promise<void> {
    let candidateFinal: { text: string; itemId: string | null } | null = null;
    let terminalEventError: Error | null = null;
    let returnedRunResult: CodexRunResult | undefined;
    let nativeArtifactTransferred = false;
    const turnStartedAt = Date.now();
    const durableWorkTurn = this.active?.runId === runId ? this.active.workTurn : undefined;
    try {
      const pdfContract = artifact?.type === "pdf" && this.active?.runId === runId && this.active.missionId
        ? this.missionRecovery?.repository.getAcceptanceContract(this.active.missionId) : null;
      const pdfFilename = pdfContract?.requirements.find(r => r.required && r.type === "ARTIFACT_READY"
        && r.expected?.artifactType === "pdf")?.expected?.filename;
      const nativePdf = artifact?.type === "pdf" ? this.artifacts?.prepareNativePdf(artifact, conversation.cwd,
        typeof pdfFilename === "string" ? pdfFilename : undefined) : undefined;
      if (durableWorkTurn) this.durableWorkTurns?.markDispatching(durableWorkTurn);
      const result = returnedRunResult = await this.runner.runTurn({
        conversationId: conversation.id,
        prompt,
        cwd: conversation.cwd,
        model: conversation.model,
        effort: conversation.effort,
        ...(conversation.codexThreadId ? { threadId: conversation.codexThreadId } : {}),
        ...(artifact ? { artifactNonce: artifact.request.nonce } : {}),
        ...(artifact ? { artifactType: artifact.type } : {}),
        ...(nativePdf ? { nativePdf } : {}),
        ...(artifact ? { documentRevisionSource: this.artifacts?.documentRevisionSource(artifact) } : {}),
        ...(artifact ? { artifactContractPrompt: this.active?.runId === runId && this.active.missionId
          ? this.missionRecovery?.repository.getMission(this.active.missionId)?.goal ?? prompt
          : prompt } : {}),
        ...(this.active?.runId === runId && this.active.missionId
          ? { modelAutoCompactTokenLimit: this.autonomousMode
            ?.checkpointAutoCompactTokenLimit(this.active.missionId) }
          : {}),
        ...(this.active?.runId === runId && this.active.missionId && this.active.attemptId
          ? {
            missionId: this.active.missionId,
            attemptId: this.active.attemptId,
            stepId: this.missionRecovery?.repository.getMission(this.active.missionId)?.currentStepId ?? undefined,
          }
          : {}),
      }, async event => {
        if (durableWorkTurn) this.durableWorkTurns?.observe(durableWorkTurn, event);
        if (event.type === "thread.started" && typeof event.thread_id === "string") {
          if (this.active?.runId === runId && this.active.missionId && this.active.attemptId) {
            if (this.autonomousMode?.enabled) {
              this.autonomousMode.bindCodexThread(this.active.missionId, this.active.attemptId, event.thread_id);
            } else {
              this.missionRecovery?.bindThread(this.active.missionId, this.active.attemptId, event.thread_id);
            }
            this.pauseAtSafeBoundary(this.active.missionId, conversation.id, runId);
          }
          this.database.upsertSessionLink({
            conversationId: conversation.id,
            codexThreadId: event.thread_id,
            resumable: true,
            imported: conversation.imported,
            cliVersion: this.runner.cliVersion,
            source: "workbench",
            verifiedAt: new Date().toISOString(),
          });
          return;
        }
        if (event.type === "turn.started" && event.transport === "app_server"
          && typeof event.thread_id === "string" && typeof event.turn_id === "string"
          && this.active?.runId === runId && this.active.missionId && this.active.attemptId) {
          this.missionRecovery?.bindAppServerTurn(this.active.missionId, this.active.attemptId,
            event.thread_id, event.turn_id);
        }
        if ((event.type === "item.started" || event.type === "item.completed")
          && event.item?.type === "command_execution") {
          const rawItemId = typeof event.item.id === "string" ? event.item.id : randomUUID();
          const itemId = `${runId}:${rawItemId}`;
          const durableItemId = event.transport === "app_server" ? rawItemId : itemId;
          const command = typeof event.item.command === "string" ? event.item.command : "[command unavailable]";
          if (event.type === "item.started") {
            if (this.active?.runId === runId && this.active.missionId) {
              if (event.transport === "app_server") {
                this.missionRecovery?.bindAppServerToolItem(this.active.missionId, rawItemId, command);
              } else {
                this.missionRecovery?.markToolStarted(this.active.missionId, command, itemId);
              }
            }
            const call = this.database.startToolCall({
              conversationId: conversation.id,
              codexItemId: itemId,
              name: "shell_command",
              command,
            });
            const message = this.database.getMessage(call.messageId);
            if (message) this.publish(message);
          } else {
            const rawOutput = typeof event.item.aggregated_output === "string" ? event.item.aggregated_output : "";
            const toolStatus = typeof event.item.status === "string" ? event.item.status : "completed";
            const resultEvidence = {
              output: rawOutput,
              status: toolStatus,
              exitCode: typeof event.item.exit_code === "number" ? event.item.exit_code : null,
            };
            const effectiveStatus = effectiveToolResultStatus(toolStatus, resultEvidence);
            if (this.active?.runId === runId && this.active.missionId) {
              const completedOperation = event.transport === "app_server"
                ? this.missionRecovery?.settleAppServerToolItem(this.active.missionId, durableItemId,
                  toolStatus, resultEvidence, undefined, command,
                  typeof event.thread_id === "string" && typeof event.turn_id === "string"
                    ? { threadId: event.thread_id, turnId: event.turn_id,
                      ...(typeof event.item.cwd === "string" ? { cwd: event.item.cwd } : {}) } : undefined)
                : this.missionRecovery?.completeTool(this.active.missionId, command, resultEvidence,
                  undefined, durableItemId);
              if (completedOperation) {
                this.missionRecoveryController?.recordToolResult(this.active.missionId, completedOperation);
              }
              this.pauseAtSafeBoundary(this.active.missionId, conversation.id, runId);
            }
            if (artifact && this.artifacts) {
              const completedArtifact = this.artifacts.finishFromToolOutput(artifact, rawOutput);
              if (completedArtifact) {
                this.logger.write("info", "artifact.completed", {
                  conversationId: conversation.id,
                  runId,
                  artifactId: completedArtifact.id,
                  status: completedArtifact.status,
                  backend: completedArtifact.backend,
                  slideCount: completedArtifact.slideCount,
                });
              }
            }
            const displayOutput = rawOutput.split(/\r?\n/)
              .map(line => line.startsWith("ZHILUOPAN_ARTIFACT_RESULT:") ? "[智罗盘AI artifact registered]" : line)
              .join("\n");
            const output = redactWorkbenchText(
              boundedContent(displayOutput),
              MAX_EVENT_CONTENT_CHARS,
            );
            this.database.completeToolCall({
              conversationId: conversation.id,
              codexItemId: itemId,
              name: "shell_command",
              command,
              output,
              status: effectiveStatus,
              exitCode: typeof event.item.exit_code === "number" ? event.item.exit_code : null,
            });
            const messages = this.database.listMessages(conversation.id);
            const toolOutput = [...messages].reverse().find(message => message.eventType === "TOOL_OUTPUT" && message.itemId === itemId);
            if (toolOutput) this.publish(toolOutput);
          }
          return;
        }
        if ((event.type === "item.started" || event.type === "item.completed")
          && event.transport === "app_server" && event.item?.type === "file_change"
          && this.active?.runId === runId && this.active.missionId && typeof event.item.id === "string") {
          const rawItemId = event.item.id;
          const itemId = `${runId}:${rawItemId}`;
          const description = "Apply the requested file change";
          const output = JSON.stringify({
            status: typeof event.item.status === "string" ? event.item.status : "unknown",
            changes: event.item.changes ?? [],
          });
          if (event.type === "item.started") {
            this.missionRecovery?.bindAppServerToolItem(this.active.missionId, rawItemId);
            const call = this.database.startToolCall({
              conversationId: conversation.id,
              codexItemId: itemId,
              name: "apply_patch",
              command: description,
            });
            const message = this.database.getMessage(call.messageId);
            if (message) this.publish(message);
          } else {
            const fileStatus = typeof event.item.status === "string" ? event.item.status : "unknown";
            const completedOperation = this.missionRecovery?.settleAppServerToolItem(this.active.missionId,
              rawItemId, fileStatus, {
              status: fileStatus,
              changes: event.item.changes ?? [],
            }, { changes: event.item.changes ?? [] }, "",
            typeof event.thread_id === "string" && typeof event.turn_id === "string"
              ? { threadId: event.thread_id, turnId: event.turn_id } : undefined);
            if (completedOperation) {
              this.missionRecoveryController?.recordToolResult(this.active.missionId, completedOperation);
            }
            this.pauseAtSafeBoundary(this.active.missionId, conversation.id, runId);
            this.database.completeToolCall({
              conversationId: conversation.id,
              codexItemId: itemId,
              name: "apply_patch",
              command: description,
              output: redactWorkbenchText(boundedContent(output), MAX_EVENT_CONTENT_CHARS),
              status: fileStatus,
              // A terminal notification is not proof that the file change succeeded.
              // Keep absent/unknown outcomes unknown in the UI as well as the operation ledger.
              exitCode: fileStatus === "completed" ? 0 : fileStatus === "failed" ? 1 : null,
            });
            const toolOutput = [...this.database.listMessages(conversation.id)].reverse()
              .find(message => message.eventType === "TOOL_OUTPUT" && message.itemId === itemId);
            if (toolOutput) this.publish(toolOutput);
          }
          return;
        }
        if ((event.type === "item.started" || event.type === "item.completed")
          && event.transport === "app_server" && event.item?.type === "mcp_tool_call"
          && this.active?.runId === runId && this.active.missionId && typeof event.item.id === "string") {
          const rawItemId = event.item.id;
          const itemId = `${runId}:${rawItemId}`;
          const serverName = typeof event.item.server === "string" ? event.item.server : "";
          const toolName = typeof event.item.name === "string" ? event.item.name : "";
          const description = `MCP ${serverName}/${toolName}`;
          if (event.type === "item.started") {
            this.missionRecovery?.bindAppServerToolItem(this.active.missionId, rawItemId, undefined,
              { mcpServerName: serverName, mcpToolName: toolName });
            const call = this.database.startToolCall({ conversationId: conversation.id, codexItemId: itemId,
              name: "mcp_tool_call", command: description });
            const message = this.database.getMessage(call.messageId);
            if (message) this.publish(message);
          } else {
            const toolStatus = typeof event.item.status === "string" ? event.item.status : "completed";
            const completed = toolStatus === "completed";
            const output = { status: toolStatus, result: event.item.result ?? null, error: event.item.error ?? null };
            const completedOperation = this.missionRecovery?.settleAppServerToolItem(this.active.missionId,
              rawItemId, completed ? "completed" : "failed", output,
              { mcpServerName: serverName, mcpToolName: toolName });
            if (completedOperation) this.missionRecoveryController?.recordToolResult(this.active.missionId,
              completedOperation);
            this.pauseAtSafeBoundary(this.active.missionId, conversation.id, runId);
            this.database.completeToolCall({ conversationId: conversation.id, codexItemId: itemId,
              name: "mcp_tool_call", command: description,
              output: redactWorkbenchText(boundedContent(JSON.stringify(output)), MAX_EVENT_CONTENT_CHARS),
              status: completed ? "completed" : "failed", exitCode: completed ? 0 : 1 });
            const toolOutput = [...this.database.listMessages(conversation.id)].reverse()
              .find(message => message.eventType === "TOOL_OUTPUT" && message.itemId === itemId);
            if (toolOutput) this.publish(toolOutput);
          }
          return;
        }
        if ((event.type === "item.started" || event.type === "item.completed")
          && event.transport === "app_server" && event.item?.type === "dynamic_tool_call"
          && (event.item.name === "request_permissions" || event.item.name === "desktop_open_application")
          && this.active?.runId === runId && this.active.missionId && typeof event.item.id === "string") {
          const rawItemId = event.item.id;
          const itemId = `${runId}:${rawItemId}`;
          const desktopApplication = event.item.name === "desktop_open_application";
          const description = desktopApplication
            ? `打开桌面应用（无参数）：${String((event.item.arguments as { path?: unknown } | undefined)?.path ?? "")}`
            : "Request bounded permissions for the current turn";
          if (event.type === "item.started") {
            this.missionRecovery?.bindAppServerToolItem(this.active.missionId, rawItemId);
            const call = this.database.startToolCall({
              conversationId: conversation.id,
              codexItemId: itemId,
              name: event.item.name,
              command: description,
            });
            const message = this.database.getMessage(call.messageId);
            if (message) this.publish(message);
          } else {
            const toolStatus = typeof event.item.status === "string" ? event.item.status : "completed";
            const succeeded = event.item.success === true && toolStatus === "completed";
            const completedOperation = this.missionRecovery?.settleAppServerToolItem(this.active.missionId,
              rawItemId, succeeded ? "completed" : "failed", {
                status: toolStatus,
                success: event.item.success,
                contentItems: event.item.content_items ?? [],
                ...(desktopApplication ? { output: JSON.stringify(event.item.content_items ?? []) } : {}),
              }, desktopApplication ? { desktopResultReturned: true } : { permissionsGrantedForTurn: succeeded });
            if (completedOperation) {
              this.missionRecoveryController?.recordToolResult(this.active.missionId, completedOperation);
            }
            this.pauseAtSafeBoundary(this.active.missionId, conversation.id, runId);
            this.database.completeToolCall({
              conversationId: conversation.id,
              codexItemId: itemId,
              name: event.item.name,
              command: description,
              output: desktopApplication ? JSON.stringify(event.item.content_items ?? [], null, 2)
                : succeeded ? "Turn-scoped permission request approved." : "Permission request was not approved.",
              status: succeeded ? "completed" : "failed",
              exitCode: succeeded ? 0 : 1,
            });
            const toolOutput = [...this.database.listMessages(conversation.id)].reverse()
              .find(message => message.eventType === "TOOL_OUTPUT" && message.itemId === itemId);
            if (toolOutput) this.publish(toolOutput);
          }
          return;
        }
        if (event.type === "item.completed" && event.item?.type === "agent_message"
          && typeof event.item.text === "string") {
          let assistantText = event.item.text;
          if (artifact?.nativePdfOutputPath) {
            // Native Codex emits progress messages between tool calls. Do not
            // interpret one as a PDF serialization or freeze a still-edited file.
            candidateFinal = { text: boundedContent(assistantText),
              itemId: typeof event.item.id === "string" ? event.item.id : null };
            return;
          }
          const activeMissionId = this.active?.runId === runId ? this.active.missionId : undefined;
          const activeContract = activeMissionId && this.missionRecovery
            ? this.missionRecovery.repository.getAcceptanceContract(activeMissionId) : null;
          const preserveExactStructuredFinal = Boolean(activeContract?.requirements.some(requirement =>
            requirement.required && requirement.type === "FINAL_EXACT"));
          const framedPlan = activeMissionId ? this.autonomousMode?.isFramedPlan(activeMissionId, assistantText) : false;
          if (!framedPlan && artifact && this.artifacts && !isCompletionVerifierControlText(assistantText)) {
            let exactSourceBinding: ExactMarkdownSourceBinding | null = null;
            if (artifact.type === "markdown" && activeMissionId && this.missionRecovery) {
              const repository = this.missionRecovery.repository;
              const currentMission = repository.getMission(activeMissionId);
              if (currentMission) {
                const candidates = repository.listMissionsForConversation(conversation.id).flatMap(mission => {
                  const contract = repository.getAcceptanceContract(mission.id);
                  return contract ? [{ mission, contract, operations: repository.listOperations(mission.id) }] : [];
                }) as ExactMarkdownSourceCandidate[];
                exactSourceBinding = resolveExactMarkdownSourceBinding({
                  currentMissionId: currentMission.id,
                  currentGoal: currentMission.goal,
                  workspaceRoot: conversation.cwd,
                  candidates,
                });
                if (!exactSourceBinding && exactMarkdownSourceBindingRequired({
                  currentMissionId: currentMission.id,
                  currentGoal: currentMission.goal,
                  candidates,
                })) {
                  throw new Error("Exact Markdown source contract could not be bound to one trusted durable file operation");
                }
              }
            }
            let completion;
            try {
              completion = await this.artifacts.finishFromAssistant(artifact, assistantText, exactSourceBinding,
                isStructuredDocumentArtifactType(artifact.type) ? activeContract?.originalUserRequest ?? null : null);
            } catch (error) {
              // A closed model response with invalid document structure is an unmet
              // Artifact requirement, not an unknown Browser dispatch. Existing bounded
              // completion repair can correct it after this original run closes.
              if (!activeMissionId || !this.completion || !isStructuredDocumentArtifactType(artifact.type)
                || this.database.getArtifact(artifact.artifactId)?.status !== "failed") throw error;
              this.logger.write("warn", "artifact.semantic_generation_failed", { conversationId: conversation.id,
                runId, artifactId: artifact.artifactId, message: error instanceof Error ? error.message : String(error) });
              candidateFinal = { text: boundedContent(assistantText),
                itemId: typeof event.item.id === "string" ? event.item.id : null };
              return;
            }
            // An exact-source Markdown contract is already bound to one trusted file Operation and
            // a byte-verified managed Artifact. Browser-rendered Markdown is not byte-authoritative:
            // DOM extraction may add blank lines or drop a trailing newline. Project the final from
            // the revalidated authoritative bytes so verification, publication, and download all
            // observe the same payload. Ordinary Markdown keeps the Browser semantic output.
            if (artifact.type === "markdown" && completion.record.generator === "exact-source-copy") {
              const proposedSha256 = createHash("sha256").update(assistantText).digest("hex");
              const authoritativeBytes = Buffer.from(this.artifacts.fileBytes(completion.record));
              assistantText = authoritativeBytes.toString("utf8");
              this.logger.write("info", "artifact.exact_source_final_projected", {
                conversationId: conversation.id,
                runId,
                artifactId: completion.record.id,
                operationId: completion.record.lineage.operationId ?? null,
                proposedSha256,
                authoritativeSha256: createHash("sha256").update(authoritativeBytes).digest("hex"),
                authoritativeBytes: authoritativeBytes.byteLength,
              });
            } else if (artifact.type !== "markdown" && preserveExactStructuredFinal) {
              const projection = activeContract ? projectStructuredFinalExactSerialization({
                contract: activeContract,
                candidateFinal: assistantText,
                artifact: completion.record,
                operations: activeMissionId && this.missionRecovery
                  ? this.missionRecovery.repository.listOperations(activeMissionId) : [],
              }) : null;
              if (projection) {
                assistantText = projection.text;
                this.logger.write("info", "artifact.structured_final_exact_projected", {
                  conversationId: conversation.id,
                  runId,
                  artifactId: projection.artifactId,
                  requirementId: projection.requirementId,
                  rawCandidateSha256: projection.rawCandidateSha256,
                  expectedSha256: projection.expectedSha256,
                  semanticSourceSha256: projection.semanticSourceSha256,
                });
                if (activeMissionId && this.missionRecovery) {
                  const owned = this.missionRecovery.ensureMissionLease(activeMissionId);
                  if (!owned) throw new Error("Mission lease was lost before structured FINAL_EXACT projection");
                  this.missionRecovery.repository.checkpoint({
                    missionId: activeMissionId,
                    stepId: owned.currentStepId ?? undefined,
                    eventType: "VERIFY_RESULT",
                    state: {
                      missionEvent: "MISSION_STRUCTURED_FINAL_EXACT_SERIALIZATION_PROJECTED",
                      artifactId: projection.artifactId,
                      requirementId: projection.requirementId,
                      rawCandidateSha256: projection.rawCandidateSha256,
                      expectedSha256: projection.expectedSha256,
                      semanticSourceSha256: projection.semanticSourceSha256,
                    },
                  }, owned.fencingToken);
                }
              }
            } else if (artifact.type !== "markdown" && !preserveExactStructuredFinal) {
              assistantText = completion.displayText || `产物已生成：${completion.record.filename}`;
            }
            this.logger.write("info", "artifact.completed", {
              conversationId: conversation.id,
              runId,
              artifactId: completion.record.id,
              status: completion.record.status,
              backend: completion.record.backend,
              slideCount: completion.record.slideCount,
            });
          }
          candidateFinal = { text: boundedContent(assistantText),
            itemId: typeof event.item.id === "string" ? event.item.id : null };
          return;
        }
        if (event.type === "error") {
          terminalEventError = normalizeModelProviderFailure(event, {
            provider: "browser_chatgpt", model: conversation.model,
            message: "Codex CLI reported a Model Provider error",
          });
        }
        if (event.type === "workbench.invalid_jsonl") {
          throw new Error("Codex CLI emitted malformed JSONL");
        }
      }, controller.signal);

      const measuredMissionId = this.active?.runId === runId ? this.active.missionId : undefined;
      if (measuredMissionId && this.missionRecovery) {
        const owned = this.missionRecovery.ensureMissionLease(measuredMissionId);
        if (owned) this.missionRecovery.repository.checkpoint({ missionId: measuredMissionId,
          stepId: owned.currentStepId ?? undefined, eventType: "MODEL_REQUEST_CREATED",
          state: { missionEvent: "MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED", runId,
            selectedModel: conversation.model, reasoningEffort: conversation.effort,
            latencyMs: Date.now() - turnStartedAt, tokenUsage: null,
            exitCode: result.exitCode, cancelled: result.cancelled } }, owned.fencingToken);
      }

      if (result.threadId && !this.database.getSessionLink(conversation.id)) {
        this.database.upsertSessionLink({
          conversationId: conversation.id,
          codexThreadId: result.threadId,
          resumable: true,
          imported: conversation.imported,
          cliVersion: this.runner.cliVersion,
          source: "workbench",
          verifiedAt: new Date().toISOString(),
        });
      }
      if (result.cancelled) {
        if (artifact && this.artifacts) this.artifacts.failIfPending(artifact, "Artifact generation was stopped by the user.");
        this.database.updateConversation(conversation.id, { status: "idle" });
        const paused = this.active?.missionId && this.missionRecovery?.repository.isMissionPaused(this.active.missionId);
        const settled = this.database.sqlite.transaction(() => {
          const cancelled = paused ? undefined : this.missionRecovery?.cancelConversationMissions(conversation.id);
          if (durableWorkTurn) this.durableWorkTurns?.settleCancelled(durableWorkTurn, result);
          return cancelled;
        })();
        if (!paused) {
          const message = this.database.appendMessage(conversation.id, "SYSTEM_STATUS", "Turn stopped by user.", {
            role: "system", metadata: { code: "turn_stopped",
              cancelledMissionIds: settled?.cancelledMissionIds ?? [],
              waitingUserMissionIds: settled?.waitingUserMissionIds ?? [] },
          });
          this.publish(message);
        }
      } else if (result.exitCode !== 0 || terminalEventError) {
        throw terminalEventError ?? normalizeModelProviderFailure({
          code: "codex_model_provider_failure",
          message: redactWorkbenchText(result.stderr || `Codex CLI exited with code ${result.exitCode}`),
        }, { provider: "browser_chatgpt", model: conversation.model });
      } else if (!candidateFinal) {
        throw new Error("Codex CLI completed without a final assistant message");
      } else {
        const acceptedCandidate = candidateFinal as { text: string; itemId: string | null };
        const activeMissionId = this.active?.runId === runId ? this.active.missionId : undefined;
        if (artifact?.nativePdfOutputPath && result.executionClosed !== true) {
          throw Object.assign(new Error("Native PDF writer returned without confirmed execution closure"),
            { code: "native_pdf_execution_unconfirmed", cause: result });
        }
        const agentLoopHandoff = parseCodexAgentLoopHandoff(acceptedCandidate.text);
        if (durableWorkTurn) {
          if (durableWorkTurn.ordinal === 1 && agentLoopHandoff) {
            if (!activeMissionId || !result.threadId) {
              throw new Error("Round 1 stable completion barrier lost Mission or thread identity");
            }
            this.durableWorkTurns?.settleRoundOneAndCommitBarrier(durableWorkTurn, result, {
              missionId: activeMissionId,
              threadId: result.threadId,
              finalMessage: acceptedCandidate.text,
            });
          } else {
            this.durableWorkTurns?.settleSuccessful(durableWorkTurn, result, acceptedCandidate.text);
          }
        }
        if (activeMissionId && this.autonomousMode) {
          const decision = this.autonomousMode.onCodexTurnCompleted(activeMissionId, acceptedCandidate.text);
          if (this.autonomousMode.enabled && decision.action === "PLAN") {
            nativeArtifactTransferred = this.handleCodexPlanProjection(conversation, runId, activeMissionId, decision);
            return;
          }
          if (this.autonomousMode.enabled && decision.action === "REPAIR_WAITING_USER") {
            this.handleAutonomousRepairWaitingUser(conversation, runId, activeMissionId, decision);
            return;
          }
          if (this.autonomousMode.enabled && decision.action === "HANDOFF") {
            nativeArtifactTransferred = this.handlePreparedCodexAgentLoopHandoff(conversation, runId, activeMissionId, decision);
            return;
          }
        }
        if (agentLoopHandoff) {
          nativeArtifactTransferred = this.handleCodexAgentLoopHandoff(conversation, runId, agentLoopHandoff);
          return;
        }
        if (artifact && this.artifacts) {
          if (artifact.nativePdfOutputPath) {
            try {
              const completion = await this.artifacts.finishFromAssistant(artifact, acceptedCandidate.text);
              acceptedCandidate.text = completion.displayText;
            } catch (error) {
              if (!activeMissionId || !this.completion || this.database.getArtifact(artifact.artifactId)?.status !== "failed") throw error;
              this.logger.write("warn", "artifact.native_pdf_registration_failed", { conversationId: conversation.id,
                runId, artifactId: artifact.artifactId, message: error instanceof Error ? error.message : String(error) });
            }
          }
          this.artifacts.failIfPending(artifact, "Codex completed without producing a valid registered artifact.");
        }
        if (activeMissionId && this.completion) {
          this.publishStatus(conversation.id, "正在验证任务完成情况…", "mission_verifying", { runId, missionId: activeMissionId });
          await this.completion.refreshApplicationWindowEvidence(activeMissionId);
          if (controller.signal.aborted || this.active?.runId !== runId) return;
          const outcome = this.completion.begin(activeMissionId, acceptedCandidate.text, conversation.cwd);
          let scheduled: boolean;
          try {
            scheduled = await this.handleCompletionOutcome(conversation, runId, controller, outcome, acceptedCandidate.itemId);
          } catch (error) {
            if (outcome.action !== "MODEL_VERIFY") throw error;
            await this.handleMissionVerifierFailure(conversation, runId, activeMissionId, error, controller.signal);
            return;
          }
          if (scheduled) return;
        } else {
          this.publishAssistant(conversation.id, acceptedCandidate.text, acceptedCandidate.itemId);
          this.database.updateConversation(conversation.id, { status: "idle" });
          this.publishStatus(conversation.id, "Turn completed.", "turn_completed", { runId });
        }
      }
      this.logger.write("info", "turn.completed", {
        conversationId: conversation.id,
        runId,
        cancelled: result.cancelled,
        exitCode: result.exitCode,
      });
    } catch (error) {
      // A failed cancellation transaction must remain un-settled, not be relabelled by fail().
      if (durableWorkTurn && !returnedRunResult?.cancelled) this.durableWorkTurns?.fail(durableWorkTurn, error);
      const normalizedFailure = normalizeModelProviderFailure(error, {
        provider: "browser_chatgpt", model: conversation.model,
      });
      const content = redactWorkbenchText(normalizedFailure.message);
      const providerFailure = { provider: redactWorkbenchText(normalizedFailure.provider),
        model: redactWorkbenchText(normalizedFailure.model), code: redactWorkbenchText(normalizedFailure.code),
        message: content, errorType: classifyMissionError(normalizedFailure) };
      const failureNotice = providerFailure.errorType === "MODEL_AUTH_ERROR"
        ? "模型认证未就绪，请在模型浏览器中手动完成登录。本次任务未完成，自动重放已被禁止；登录完成后仍须核对原任务状态和未结算副作用。"
        : /\bchatgpt_browser_idle_timeout\b/.test(`${providerFailure.code} ${content}`)
          ? "网页回复等待超时：程序在规定时间内未检测到可识别的回复进展。本次任务未完成；此错误本身不表示需要重新登录。自动重放已被禁止，须先核对原任务状态和未结算副作用。"
          : "本次执行未能确认成功，本次任务未完成。自动重放已被禁止，须先核对原任务状态和未结算副作用。";
      // A prepared Artifact belongs to this attempt. Once the turn lacks an authoritative final or
      // successful Tool Result, every recovery branch must see it as failed/non-ready; otherwise a
      // durable safety return can strand a generating row with no active attempt or lease.
      if (artifact && this.artifacts) this.artifacts.failIfPending(artifact, content);
      const activeMissionId = this.active?.runId === runId ? this.active.missionId : undefined;
      if (activeMissionId && this.missionRecovery?.repository.isMissionPaused(activeMissionId)) {
        this.database.updateConversation(conversation.id, { status: "idle" });
        this.publishStatus(conversation.id, "当前操作已完成，任务已在安全检查点暂停。", "mission_paused", {
          missionId: activeMissionId, runId,
        });
        this.logger.write("info", "turn.suspended_at_mission_pause", { conversationId: conversation.id, runId, missionId: activeMissionId });
        return;
      }
      if (durableWorkTurn && activeMissionId && this.missionRecovery) {
        const reason = `WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:${normalizedFailure.code ?? "unknown"}`;
        this.missionRecovery.blockUnsafeAutomaticRecovery(activeMissionId, reason);
        // A returned runner result is different from a transport throw with unknown
        // execution lifetime. Release only the former, after checking durable effects.
        if (returnedRunResult) this.durableWorkTurns?.releaseSettledFailureLease(
          durableWorkTurn, returnedRunResult, this.missionRecovery.instanceId,
        );
        this.database.updateConversation(conversation.id, { status: "idle" });
        // The no-replay fence describes execution uncertainty, not the Provider's cause.
        // Keep both in the ordinary persisted status; login never authorizes replay.
        this.publishStatus(conversation.id,
          `${failureNotice}\n\n原因：${content}`,
          "durable_work_turn_recovery_blocked", {
            missionId: activeMissionId, runId, reason, blindReplayAllowed: false,
            dispatchAttemptId: durableWorkTurn.dispatchAttemptId, providerFailure,
          });
        this.logger.write("error", "turn.durable_work_turn_recovery_blocked", {
          conversationId: conversation.id, missionId: activeMissionId, runId, reason,
          dispatchAttemptId: durableWorkTurn.dispatchAttemptId, blindReplayAllowed: false, providerFailure,
        });
        return;
      }
      const failureDomain = classifyMissionFailure(normalizedFailure);
      if (classifyMissionError(normalizedFailure) === "MODEL_CAPACITY_ERROR" && activeMissionId
        && this.handleModelCapacityFailure(conversation, runId, activeMissionId, normalizedFailure)) {
        return;
      }
      if (activeMissionId && this.failureDiagnostics) {
        try {
          const diagnostic = this.failureDiagnostics.capture({ taskId: runId, missionId: activeMissionId,
            error: normalizedFailure, errorMessage: content, model: conversation.model,
            provider: normalizedFailure.provider,
            lastState: this.missionRecovery?.repository.getMission(activeMissionId)?.status ?? "UNKNOWN" });
          this.logger.write("warn", "mission.error_report_generated", {
            conversationId: conversation.id, runId, missionId: activeMissionId,
            ERROR_REPORT: diagnostic.ERROR_REPORT, detector: diagnostic.detector, policy: diagnostic.policy,
          });
        } catch (diagnosticError) {
          this.logger.write("error", "mission.error_report_failed", {
            conversationId: conversation.id, runId, missionId: activeMissionId,
            message: diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
          });
        }
      }
      if (failureDomain === "GENERATION_TRANSIENT" && activeMissionId && this.modelGenerationRecovery) {
        try {
          const recovery = await this.modelGenerationRecovery.recover(activeMissionId, content);
          if (recovery.action === "RESUME") {
            if (this.active?.runId === runId) this.active = null;
            const threadId = recovery.context.attempt.codexThreadId ?? conversation.codexThreadId;
            if (!threadId) throw new Error("Codex thread unavailable after Model Generation Recovery");
            const checkpointResume = this.autonomousMode
              ?.prepareCheckpointModelRecovery(activeMissionId, recovery.prompt) ?? null;
            this.scheduleContinuation(conversation, { missionId: activeMissionId, kind: "RECOVERY",
              stepId: recovery.context.step.id, attemptId: recovery.context.attempt.id, threadId }, () => {
              const nextRunId = randomUUID();
              const nextController = new AbortController();
              this.active = { conversationId: conversation.id, controller: nextController, runId: nextRunId,
                artifact: null, missionId: activeMissionId, attemptId: recovery.context.attempt.id };
              this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
              this.publishStatus(conversation.id,
                recovery.retry === 2
                  ? "Transient model generation failed; continuing in a new model turn on the same Codex thread."
                  : "Transient model generation persisted; the model session was reinitialized and the same Codex thread is continuing.",
                "model_generation_recovery", { missionId: activeMissionId, runId: nextRunId,
                  retry: recovery.retry, strategy: recovery.strategy, sameCodexThread: true,
                  lastSuccessfulToolOperationId: recovery.ledger.last_successful_tool_operation_id,
                  duplicateToolExecutionAllowed: false });
              this.logger.write("info", "turn.model_generation_recovery_started", {
                conversationId: conversation.id, missionId: activeMissionId, previousRunId: runId,
                runId: nextRunId, retry: recovery.retry, strategy: recovery.strategy,
                codexThreadId: threadId, sameCodexThread: true,
                missionCheckpointSeq: recovery.ledger.mission_checkpoint_seq,
                lastSuccessfulToolOperationId: recovery.ledger.last_successful_tool_operation_id,
                lastSuccessfulToolOutputHash: recovery.ledger.last_successful_tool_output_hash,
                duplicateToolExecutionAllowed: false,
                checkpointResume: Boolean(checkpointResume),
                checkpointPhase: checkpointResume?.checkpoint.currentPhase ?? null,
                checkpointSha256: checkpointResume?.checkpoint.checkpointSha256 ?? null,
              });
              void this.executeTurn({ ...conversation, codexThreadId: threadId }, checkpointResume?.prompt ?? recovery.prompt,
                nextRunId, nextController, null);
            });
            return;
          }
          this.database.updateConversation(conversation.id, { status: "idle" });
          this.publishStatus(conversation.id,
            "Transient model generation recovery reached its bounded safety limit. The Mission is paused for user direction.",
            "model_generation_recovery_waiting_user", { missionId: activeMissionId, runId,
              reasonCode: recovery.reasonCode, attemptCount: recovery.ledger.attempt_count,
              lastSuccessfulToolOperationId: recovery.ledger.last_successful_tool_operation_id,
              duplicateToolExecutionAllowed: false });
          this.logger.write("warn", "turn.model_generation_recovery_waiting_user", {
            conversationId: conversation.id, missionId: activeMissionId, runId,
            reasonCode: recovery.reasonCode, attemptCount: recovery.ledger.attempt_count,
            codexThreadId: recovery.ledger.codex_thread_id,
            lastSuccessfulToolOperationId: recovery.ledger.last_successful_tool_operation_id,
            lastSuccessfulToolOutputHash: recovery.ledger.last_successful_tool_output_hash,
            duplicateToolExecutionAllowed: false,
          });
          return;
        } catch (recoveryError) {
          this.logger.write("error", "turn.model_generation_recovery_failed", {
            conversationId: conversation.id, missionId: activeMissionId, runId,
            message: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
          });
        }
      }
      if (failureDomain === "CONTEXT_WINDOW_EXHAUSTED" && activeMissionId
        && this.missionRecovery && this.missionRecoveryController) {
        try {
          const recovery = this.missionRecoveryController.prepareContextOverflowRecovery(
            activeMissionId, conversation.cwd, content);
          if (recovery?.action === "RESUME") {
            if (this.active?.runId === runId) this.active = null;
            const threadId = recovery.context.attempt.codexThreadId ?? conversation.codexThreadId;
            if (!threadId) throw new Error("Codex thread unavailable after context recovery capsule creation");
            this.scheduleContinuation(conversation, { missionId: activeMissionId, kind: "RECOVERY",
              stepId: recovery.context.step.id, attemptId: recovery.context.attempt.id, threadId }, () => {
              const nextRunId = randomUUID();
              const nextController = new AbortController();
              this.active = { conversationId: conversation.id, controller: nextController, runId: nextRunId,
                artifact: null, missionId: activeMissionId, attemptId: recovery.context.attempt.id };
              this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
              this.publishStatus(conversation.id, "Codex is resuming from a bounded Mission Recovery Capsule.",
                "mission_context_recovery", { missionId: activeMissionId, runId: nextRunId,
                  attemptCount: recovery.ledger.attempt_count,
                  capsuleSha256: recovery.ledger.capsule_sha256,
                  sameCodexThread: true });
              this.logger.write("info", "autonomous.context_recovery_started", {
                conversationId: conversation.id, missionId: activeMissionId, previousRunId: runId,
                runId: nextRunId, attemptCount: recovery.ledger.attempt_count,
                capsuleSha256: recovery.ledger.capsule_sha256, sameCodexThread: true,
              });
              void this.executeTurn({ ...conversation, codexThreadId: threadId }, recovery.prompt,
                nextRunId, nextController, null);
            });
            return;
          }
          if (recovery?.action === "WAITING_USER") {
            this.database.updateConversation(conversation.id, { status: "idle" });
            this.publishStatus(conversation.id,
              "Context recovery reached a safety boundary. User direction is required before another Codex turn.",
              "mission_context_recovery_waiting_user", { missionId: activeMissionId, runId,
                reasonCode: recovery.reasonCode, attemptCount: recovery.ledger.attempt_count });
            this.logger.write("warn", "autonomous.context_recovery_waiting_user", {
              conversationId: conversation.id, missionId: activeMissionId, runId,
              reasonCode: recovery.reasonCode, attemptCount: recovery.ledger.attempt_count,
            });
            return;
          }
        } catch (recoveryError) {
          this.logger.write("error", "autonomous.context_recovery_failed", {
            conversationId: conversation.id, missionId: activeMissionId, runId,
            message: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
          });
        }
      }
      const nativeRelaySafetyBoundary = classifyFatalNativeRelaySafetyBoundary(error);
      if (nativeRelaySafetyBoundary) {
        this.logger.write("error", "turn.native_relay_safety_boundary", {
          conversationId: conversation.id,
          runId,
          ...(activeMissionId ? { missionId: activeMissionId } : {}),
          failureCode: nativeRelaySafetyBoundary.failureCode,
          reasonCode: nativeRelaySafetyBoundary.reasonCode,
          recoveryScheduled: false,
          duplicateExecutionAllowed: false,
          message: content,
        });
      }
      if (nativeRelaySafetyBoundary && activeMissionId && this.missionRecovery) {
        const repository = this.missionRecovery.repository;
        this.missionRecovery.failSafeInFlightOperations(activeMissionId);
        let mission = repository.getMission(activeMissionId);
        const step = mission?.currentStepId
          ? repository.listSteps(activeMissionId).find(candidate => candidate.id === mission!.currentStepId)
          : undefined;
        const attempt = step?.currentAttemptId
          ? repository.listAttempts(activeMissionId).find(candidate => candidate.id === step.currentAttemptId)
          : repository.listAttempts(activeMissionId).at(-1);
        if (mission && attempt && ["CREATED", "STARTED", "ACTIVE"].includes(attempt.status)) {
          repository.markAttemptFailure(attempt.id, "FAILED_RECOVERABLE", mission.fencingToken, {
            failureClass: nativeRelaySafetyBoundary.failureClass,
            failureCode: nativeRelaySafetyBoundary.failureCode,
            failureSummary: content,
          });
        }
        if (mission) {
          repository.checkpoint({ missionId: mission.id,
            ...(step ? { stepId: step.id } : {}), ...(attempt ? { attemptId: attempt.id } : {}),
            eventType: "MODEL_CONTINUATION", state: {
              schemaVersion: 1,
              missionEvent: "NATIVE_TOOL_RELAY_WAITING_USER",
              reasonCode: nativeRelaySafetyBoundary.reasonCode,
              toolDispatched: false,
              componentRecoveryScheduled: false,
            } }, mission.fencingToken);
        }
        if (mission && step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
          repository.transitionStep(step.id, "WAITING_USER", mission.fencingToken);
        }
        mission = repository.getMission(activeMissionId);
        if (mission && ["PLANNING", "RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
          repository.transitionMission(activeMissionId, "WAITING_USER", mission.fencingToken);
        }
        this.database.updateConversation(conversation.id, { status: "idle" });
        this.publishStatus(conversation.id,
          nativeRelaySafetyBoundary.userMessage,
          "native_relay_waiting_user", {
            missionId: activeMissionId, runId,
            reasonCode: nativeRelaySafetyBoundary.reasonCode,
            duplicateExecutionAllowed: false,
          });
        this.logger.write("warn", "turn.native_relay_waiting_user", {
          conversationId: conversation.id, runId, missionId: activeMissionId,
          failureCode: nativeRelaySafetyBoundary.failureCode,
          reasonCode: nativeRelaySafetyBoundary.reasonCode,
          componentRecoveryScheduled: false,
          toolDispatched: false,
        });
        return;
      }
      if (!nativeRelaySafetyBoundary && activeMissionId && this.missionRecovery && this.processRecovery) {
        try {
          if (this.active?.runId === runId) this.active = null;
          this.missionRecovery.markActiveAttemptFailure(activeMissionId, failureDomain, content);
          this.missionRecovery.failSafeInFlightOperations(activeMissionId);
          // Internal continuations (including PLAN) need durable admission even when they have
          // no local WORK context. Reject before opening a component recovery whose hook would
          // otherwise move the Mission to WAITING_USER and leave its START unsettled.
          // Keep the verifier shortcut in resumePhase4Mission and its post-backoff gate intact.
          const recoveryMission = this.missionRecovery.repository.getMission(activeMissionId);
          const recoveryAttempt = this.missionRecovery.repository.listAttempts(activeMissionId).at(-1);
          const recoveringVerification = this.completion
            && this.missionRecovery.repository.latestCandidateFinal(activeMissionId)
            && (recoveryMission?.status === "VERIFYING" || recoveryAttempt?.component.startsWith("mission-verifier"));
          if (this.durableWorkTurns && !recoveringVerification) {
            const assessment = this.durableWorkTurns.assessAutomaticMissionRecovery(activeMissionId);
            if (!assessment.allowed) {
              this.missionRecovery.blockUnsafeAutomaticRecovery(activeMissionId, assessment.reason);
              this.database.updateConversation(conversation.id, { status: "idle" });
              // The gate also covers internal gap-repair continuations without
              // a local WORK dispatch. Preserve their cause without relaxing it.
              this.publishStatus(conversation.id,
                `${failureNotice}\n\n原因：${content}`,
                "durable_work_turn_recovery_blocked", {
                  missionId: activeMissionId, runId, reason: assessment.reason, blindReplayAllowed: false, providerFailure,
                });
              this.logger.write("error", "turn.phase4_component_recovery_blocked", {
                conversationId: conversation.id, missionId: activeMissionId, runId,
                recoveryReason: failureDomain, reason: assessment.reason, blindReplayAllowed: false, providerFailure,
              });
              return;
            }
          }
          const plan = this.processRecovery.planComponentFailure(activeMissionId, failureDomain, content);
          const result = await this.processRecovery.execute(plan, {
            recreateBrowserPage: () => this.resumePhase4Mission(activeMissionId, failureDomain),
            recreateBrowserWorker: () => this.resumePhase4Mission(activeMissionId, failureDomain),
            restartBrowserProcess: () => this.resumePhase4Mission(activeMissionId, failureDomain),
            resumeCodex: () => this.resumePhase4Mission(activeMissionId, failureDomain),
            restartProvider: () => this.resumePhase4Mission(activeMissionId, failureDomain),
            resumeWorkbench: () => this.resumePhase4Mission(activeMissionId, failureDomain),
          });
          if (result.status === "RECOVERED") {
            this.logger.write("info", "turn.phase4_component_recovery_scheduled", {
              conversationId: conversation.id, runId, missionId: activeMissionId, failureDomain,
            });
            return;
          }
        } catch (recoveryError) {
          if ((recoveryError as { code?: unknown } | null)?.code === "mission_recovery_handoff_unsettled") {
            this.publishStatus(conversation.id,
              "恢复动作已经调用，但结果与当前任务归属未能安全结算。请核查原执行；本次不会自动重试。",
              "mission_recovery_handoff_unsettled", { missionId: activeMissionId, runId, failureDomain,
                summary: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
                blindReplayAllowed: false });
            return;
          }
          this.logger.write("error", "turn.phase4_component_recovery_failed", {
            conversationId: conversation.id, runId, missionId: activeMissionId, failureDomain,
            message: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
          });
        }
      }
      this.database.updateConversation(conversation.id, { status: "error" });
      const message = this.database.appendMessage(conversation.id, "ERROR", content, {
        role: "system", metadata: {
          code: nativeRelaySafetyBoundary?.failureCode ?? "codex_turn_failed", runId,
        },
      });
      this.publish(message);
      this.logger.write("error", "turn.failed", { conversationId: conversation.id, runId, message: content });
      if (this.active?.runId === runId && this.active.missionId) {
        this.missionRecovery?.completeMission(this.active.missionId, false);
      }
    } finally {
      if (artifact && this.artifacts && !nativeArtifactTransferred) this.artifacts.cleanup(artifact);
      if (this.active?.runId === runId) this.active = null;
    }
  }

  private handleCodexAgentLoopHandoff(conversation: ConversationRecord, runId: string,
    handoff: NonNullable<ReturnType<typeof parseCodexAgentLoopHandoff>>): boolean {
    const activeMissionId = this.active?.runId === runId ? this.active.missionId : undefined;
    if (!activeMissionId || !this.missionRecovery || handoff.missionId !== activeMissionId) {
      throw new Error("Codex agent-loop handoff does not match the active Mission");
    }
    const structuralDecision = this.missionTurnPump?.decideAfterHandoff(activeMissionId, handoff);
    if (structuralDecision?.action === "REPAIR_WAITING_USER") {
      this.handleAutonomousRepairWaitingUser(conversation, runId, activeMissionId, structuralDecision);
      return false;
    }
    if (structuralDecision?.action === "HANDOFF") {
      return this.handlePreparedCodexAgentLoopHandoff(conversation, runId, activeMissionId, structuralDecision);
    }
    const outcome = this.missionRecovery.prepareCodexAgentLoopTurn(
      activeMissionId, handoff.operationIds, new Date(), handoff.kind);
    return this.handlePreparedCodexAgentLoopHandoff(conversation, runId, activeMissionId,
      { action: "HANDOFF", handoff, outcome, repairEscalation: null });
  }

  private nativeArtifactForContinuation(conversationId: string, runId: string, missionId: string): PreparedArtifact | null {
    const active = this.active;
    if (!active || active.runId !== runId || active.conversationId !== conversationId || active.missionId !== missionId) {
      throw new Error("Artifact continuation lost active execution ownership");
    }
    const artifact = active.artifact;
    if (!artifact?.nativePdfOutputPath) return null;
    const record = this.artifacts!.requireOwned(conversationId, artifact.artifactId);
    if (record.status !== "generating" || record.lineage.artifactMissionId !== missionId) {
      throw new Error("Native PDF continuation requires the same pending Mission artifact");
    }
    return artifact;
  }

  private handleAutonomousRepairWaitingUser(conversation: ConversationRecord, runId: string,
    activeMissionId: string, decision: Extract<AutonomousTurnDecision, { action: "REPAIR_WAITING_USER" }>): void {
    this.database.updateConversation(conversation.id, { status: "idle" });
    this.publishStatus(conversation.id,
      "Autonomous repair exhausted its bounded structural strategies. User direction is required before any further mutation.",
      "autonomous_repair_waiting_user", { missionId: activeMissionId, runId,
        repairLevel: decision.repairEscalation.level,
        sourceOperationId: decision.repairEscalation.sourceOperationId,
        toolName: decision.repairEscalation.toolName,
        errorClass: decision.repairEscalation.errorClass,
        sameFailureCount: decision.repairEscalation.sameFailureCount,
        reasonCode: decision.repairEscalation.reasonCode,
        semanticDecisionOwner: "CODEX" });
    this.logger.write("warn", "autonomous.repair_waiting_user", {
      conversationId: conversation.id, runId, missionId: activeMissionId,
      repairLevel: decision.repairEscalation.level,
      sourceOperationId: decision.repairEscalation.sourceOperationId,
      toolName: decision.repairEscalation.toolName,
      errorClass: decision.repairEscalation.errorClass,
      sameFailureCount: decision.repairEscalation.sameFailureCount,
      reasonCode: decision.repairEscalation.reasonCode,
    });
  }

  private handleCodexPlanProjection(conversation: ConversationRecord, runId: string,
    activeMissionId: string, decision: Extract<AutonomousTurnDecision, { action: "PLAN" }>): boolean {
    const threadId = decision.context.attempt.codexThreadId ?? conversation.codexThreadId;
    if (!threadId) throw new Error("Codex thread unavailable after plan projection");
    const pendingArtifact = this.nativeArtifactForContinuation(conversation.id, runId, activeMissionId);
    const scheduled = this.scheduleContinuation(conversation, { missionId: activeMissionId, kind: "PLAN",
      stepId: decision.context.step.id, attemptId: decision.context.attempt.id, threadId }, () => {
      const nextRunId = randomUUID();
      const nextController = new AbortController();
      const artifact = pendingArtifact ?? this.artifacts?.prepareForPrompt(conversation.id, nextRunId, decision.context.mission.goal) ?? null;
      this.active = { conversationId: conversation.id, controller: nextController, runId: nextRunId, artifact,
        missionId: activeMissionId, attemptId: decision.context.attempt.id };
      this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
      this.publishStatus(conversation.id, "Codex 已生成执行计划，正在同一线程中自动执行。",
        "autonomous_codex_plan_projected", { missionId: activeMissionId, runId: nextRunId,
          planSource: "CODEX", runtimeGeneratedPlan: false, planSha256: decision.projection.sha256,
          planItems: decision.projection.items.length });
      this.logger.write("info", "autonomous.codex_plan_execution_started", {
        conversationId: conversation.id, previousRunId: runId, runId: nextRunId,
        missionId: activeMissionId, planSource: "CODEX", runtimeGeneratedPlan: false,
        planSha256: decision.projection.sha256, planItems: decision.projection.items.length,
      });
      void this.executeTurn({ ...conversation, codexThreadId: threadId },
        decision.prompt, nextRunId, nextController, artifact);
    }, error => { if (pendingArtifact) {
      this.artifacts!.failIfPending(pendingArtifact, String(error)); this.artifacts!.cleanup(pendingArtifact);
    } });
    return scheduled && pendingArtifact !== null;
  }

  private handlePreparedCodexAgentLoopHandoff(conversation: ConversationRecord, runId: string,
    activeMissionId: string, decision: Extract<AutonomousTurnDecision, { action: "HANDOFF" }>): boolean {
    const { handoff, outcome, repairEscalation } = decision;
    if (outcome.action === "NO_PROGRESS_TERMINAL") {
      this.database.updateConversation(conversation.id, { status: "error" });
      this.publishStatus(conversation.id,
        "Codex produced tool activity but no durable plan, step, filesystem, verifier, final, or state milestone after bounded structural continuations.",
        "mission_agent_loop_no_progress_terminal", { missionId: activeMissionId, runId,
          turnOrdinal: outcome.turnOrdinal, operationCount: outcome.operationIds.length,
          handoffOrdinal: outcome.progress.totalHandoffs + 1,
          noProgressHandoffStreak: outcome.progress.noProgressHandoffStreak,
          lastMeaningfulProgressAt: outcome.progress.lastMeaningfulProgressAt,
          lastMeaningfulProgressSequence: outcome.progress.lastMeaningfulProgressSequence,
          progressAgeMs: outcome.progress.progressAgeMs });
      this.logger.write("error", "turn.codex_agent_loop_no_progress_terminal", {
        conversationId: conversation.id, runId, missionId: activeMissionId,
        turnOrdinal: outcome.turnOrdinal, operationCount: outcome.operationIds.length,
        noProgressHandoffStreak: outcome.progress.noProgressHandoffStreak,
        lastMeaningfulProgressAt: outcome.progress.lastMeaningfulProgressAt,
        lastMeaningfulProgressSequence: outcome.progress.lastMeaningfulProgressSequence,
        progressAgeMs: outcome.progress.progressAgeMs,
      });
      return false;
    }
    const threadId = outcome.context.attempt.codexThreadId ?? conversation.codexThreadId;
    if (!threadId) throw new Error("Codex thread unavailable after agent-loop handoff");
    const pendingArtifact = this.nativeArtifactForContinuation(conversation.id, runId, activeMissionId);
    const previousWorkTurn = this.active?.runId === runId ? this.active.workTurn : undefined;
    const nextWorkTurn = previousWorkTurn && this.durableWorkTurns
      ? this.durableWorkTurns.beginAutomaticContinuation(previousWorkTurn, {
        threadId,
        dispatchKey: `${previousWorkTurn.workflowRunId}:work-turn:2`,
        payload: outcome.prompt,
      })
      : undefined;
    const scheduled = this.scheduleContinuation(conversation, { missionId: activeMissionId, kind: "TOOL_RESULT",
      stepId: outcome.context.step.id, attemptId: outcome.context.attempt.id, threadId }, () => {
      const nextRunId = randomUUID();
      const nextController = new AbortController();
      // This is native Codex continuation, not a fresh user document revision.
      // Preserve the immutable inputs, output path, nonce and partial layout work.
      const artifact = pendingArtifact ?? this.artifacts?.prepareForPrompt(conversation.id, nextRunId, outcome.context.mission.goal) ?? null;
      this.active = { conversationId: conversation.id, controller: nextController, runId: nextRunId, artifact,
        missionId: activeMissionId, attemptId: outcome.context.attempt.id,
        ...(nextWorkTurn ? { workTurn: nextWorkTurn } : {}) };
      this.database.updateConversation(conversation.id, { status: "running", lastTurnAt: new Date().toISOString() });
      this.publishStatus(conversation.id, "正在根据已确认完成的工具结果继续任务；这不表示任务已经完成。",
        "mission_agent_loop_handoff", { missionId: activeMissionId, runId: nextRunId,
          turnOrdinal: outcome.turnOrdinal, operationCount: handoff.operationIds.length,
          handoffOrdinal: outcome.progress.totalHandoffs + 1,
          continuationMode: outcome.progress.mode,
          noProgressHandoffStreak: outcome.progress.noProgressHandoffStreak,
          progressReset: outcome.progress.progressReset,
          lastMeaningfulProgressAt: outcome.progress.lastMeaningfulProgressAt,
          lastMeaningfulProgressSequence: outcome.progress.lastMeaningfulProgressSequence,
          progressAgeMs: outcome.progress.progressAgeMs,
          ...(repairEscalation ? { repairEscalationLevel: repairEscalation.level,
            repairErrorClass: repairEscalation.errorClass,
            repairSourceOperationId: repairEscalation.sourceOperationId } : {}) });
      this.logger.write("info", "turn.codex_agent_loop_handoff_started", {
        conversationId: conversation.id, previousRunId: runId, runId: nextRunId, missionId: activeMissionId,
        turnOrdinal: outcome.turnOrdinal, operationCount: handoff.operationIds.length, traceId: handoff.traceId,
        handoffOrdinal: outcome.progress.totalHandoffs + 1,
        continuationMode: outcome.progress.mode,
        noProgressHandoffStreak: outcome.progress.noProgressHandoffStreak,
        progressReset: outcome.progress.progressReset,
        lastMeaningfulProgressAt: outcome.progress.lastMeaningfulProgressAt,
        lastMeaningfulProgressSequence: outcome.progress.lastMeaningfulProgressSequence,
        progressAgeMs: outcome.progress.progressAgeMs,
        ...(repairEscalation ? { repairEscalationLevel: repairEscalation.level,
          repairErrorClass: repairEscalation.errorClass,
          repairSourceOperationId: repairEscalation.sourceOperationId } : {}),
      });
      void this.executeTurn({ ...conversation, codexThreadId: threadId },
        outcome.prompt, nextRunId, nextController, artifact);
    }, error => { if (pendingArtifact) {
      this.artifacts!.failIfPending(pendingArtifact, String(error)); this.artifacts!.cleanup(pendingArtifact);
    } });
    return scheduled && pendingArtifact !== null;
  }

  private async handleCompletionOutcome(conversation: ConversationRecord, runId: string, controller: AbortController,
    initial: CompletionGateOutcome, itemId: string | null = null): Promise<boolean> {
    let outcome = initial;
    if (outcome.action === "MODEL_VERIFY") {
      if (!this.completion || !this.active?.missionId) throw new Error("Model verifier lost its Mission context");
      const verification = outcome;
      const missionId = this.active.missionId;
      this.active.attemptId = verification.context.attempt.id;
      const threadId = verification.context.attempt.codexThreadId ?? conversation.codexThreadId ?? undefined;
      const routing = this.missionRecovery?.repository.latestAdaptiveRouting(missionId);
      const verifierModel = routing?.verifierModel ?? "chatgpt-web/high";
      const verifierEffort = effortForModel(verifierModel);
      // The model cannot judge layout from parsed text. Prepare the exact final
      // PDF's page pixels before dispatch, never ask the writer to regenerate a
      // document merely because the verifier's input infrastructure is missing.
      const pdfSources: PdfReviewSource[] = [];
      for (const evidence of verification.deterministic.evidence) {
        if (evidence.kind !== "ARTIFACT_DOCUMENT_CONTENT" || !evidence.sourceId) continue;
        const artifact = this.database.getArtifact(evidence.sourceId);
        if (!artifact || artifact.type !== "pdf") continue;
        if (artifact.status !== "ready" || artifact.sha256 !== evidence.sha256
          || artifact.lineage.artifactMissionId !== missionId) throw new Error("PDF visual-review source binding changed");
        if (!pdfSources.some(source => source.artifactId === artifact.id)) pdfSources.push({ artifactId: artifact.id,
          absolutePath: artifact.absolutePath, sha256: artifact.sha256!, pageCount: artifact.preview?.pageCount ?? 0 });
      }
      let pdfReview: Awaited<ReturnType<typeof preparePdfVisualReview>>;
      try { pdfReview = await preparePdfVisualReview(pdfSources); }
      catch (error) {
        return this.handleCompletionOutcome(conversation, runId, controller,
          this.completion.finishModel(missionId, verification, { status: "WAITING_USER",
            reasonCode: "pdf_visual_review_input_unavailable",
            gaps: [`PDF 已保留，但实际页面尚未送达 ChatGPT 质量检查；不能据此反复重生成文档。${error instanceof Error ? error.message : "页面准备失败"}`] }), itemId);
      }
      if (this.missionRecovery) {
        const owned = this.missionRecovery.ensureMissionLease(missionId);
        if (!owned) throw new Error("Mission verifier could not acquire the durable Mission lease");
        this.missionRecovery.repository.checkpoint({ missionId, stepId: verification.context.step.id,
          attemptId: verification.context.attempt.id, eventType: "MODEL_REQUEST_CREATED",
          state: { missionEvent: "MISSION_MODEL_VERIFIER_ROUTED", verifierModel, verifierEffort,
            executionModel: conversation.model,
            originallySelectedModel: routing?.selectedModel ?? conversation.model,
            independentVerifierTurn: true, differentModelRoute: verifierModel !== conversation.model,
            requirementIds: verification.deterministic.contract.requirements.map(value => value.requirementId),
            evidenceRefs: verification.deterministic.evidence.map(value => value.evidenceId),
            ...(pdfReview ? { pdfVisualReview: { sources: pdfReview.sources, sheets: pdfReview.sheets,
              rendererSha256: pdfReview.rendererSha256 } } : {}),
            verificationInputSha256: createHash("sha256").update(JSON.stringify({
              requirements: verification.deterministic.modelAssistedPending,
              evidence: verification.deterministic.evidence,
              candidateFinalHash: verification.candidateFinalHash,
            })).digest("hex") } }, owned.fencingToken);
      }
      const runVerifier = async (): Promise<CompletionGateOutcome
        | { action: "CANCELLED"; run: CodexRunResult }
        | { action: "EXECUTION_UNCONFIRMED"; run: CodexRunResult }> => {
        const reviews = pdfReview ? splitPdfVisualReview(pdfReview) : [null];
        const pageReports: PdfPageQualityReport[] = [];
        let finalDecision: ReturnType<typeof parseModelVerifierDecision> | undefined;
        reviewLoop: for (let batchIndex = 0; batchIndex < reviews.length; batchIndex += 1) {
        const batchReview = reviews[batchIndex];
        for (let protocolAttempt = 1; protocolAttempt <= MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS; protocolAttempt += 1) {
          if (controller.signal.aborted) throw Object.assign(new Error("Verifier stopped before dispatch; no close receipt"),
            { code: "mission_verifier_stop_unconfirmed" });
          const validateSourceBinding = (): boolean => {
            try {
              assertPdfReviewSources(pdfSources);
              return pdfSources.every(source => {
                const current = this.database.getArtifact(source.artifactId);
                return current?.status === "ready" && current.sha256 === source.sha256
                  && current.absolutePath === source.absolutePath && current.lineage.artifactMissionId === missionId;
              });
            } catch { return false; }
          };
          const changedPdf = () => this.completion!.finishModel(missionId, verification, {
            status: "WAITING_USER", reasonCode: "pdf_visual_review_source_changed",
            gaps: ["PDF 文件或版本在质量验收期间发生变化，旧页面的质量判断不能用于当前文件；保留原记录，未自动重试。"],
          });
          if (!validateSourceBinding()) return changedPdf();
          let verifierText: string | null = null;
          let verifierError: Error | null = null;
          let verifierToolRejected = false;
          const reviewPrompt = verification.prompt + (batchReview ? `\n\n${pdfVisualReviewPrompt(batchReview)}` : "");
          const prompt = protocolAttempt === 1 ? reviewPrompt
            : modelVerifierProtocolRetryPrompt(reviewPrompt, protocolAttempt);
          let verifierRun: Awaited<ReturnType<CodexRunner["runTurn"]>>;
          const verifierStartedAt = Date.now();
          try {
            verifierRun = await this.runner.runTurn({ conversationId: conversation.id, prompt,
              cwd: conversation.cwd, model: verifierModel, effort: verifierEffort,
              localEnvironmentAccess: "disabled",
              missionId, stepId: verification.context.step.id, attemptId: verification.context.attempt.id,
              ...(batchReview ? { verifierImages: batchReview.images } : {}),
              // Keep the Mission's fenced Codex thread. The Provider reserves a
              // context-file slot and retains the newest nine page images.
              ...(threadId ? { threadId,
                modelAutoCompactTokenLimit: modelVerifierAutoCompactTokenLimit(verifierModel, prompt) } : {}) }, event => {
              if (event.type === "thread.started" && typeof event.thread_id === "string"
                && this.active?.missionId && this.active.attemptId) {
                if (this.autonomousMode?.enabled) {
                  this.autonomousMode.bindCodexThread(this.active.missionId, this.active.attemptId, event.thread_id);
                } else {
                  this.missionRecovery?.bindThread(this.active.missionId, this.active.attemptId, event.thread_id);
                }
              }
              if (event.type === "turn.started" && event.transport === "app_server"
                && typeof event.thread_id === "string" && typeof event.turn_id === "string"
                && this.active?.runId === runId && this.active.missionId === missionId
                && this.active.attemptId === verification.context.attempt.id && this.missionRecovery) {
                const owned = this.missionRecovery.ensureMissionLease(missionId);
                if (!owned) throw new Error("Mission verifier lost its lease before turn binding");
                this.missionRecovery.bindAppServerTurn(missionId, verification.context.attempt.id,
                  event.thread_id, event.turn_id);
                // The verifier uses its own event callback, not executeTurn's.
                // Preserve each observed retry identity in the existing journal;
                // the Attempt row alone retains only the most recent turn.
                this.missionRecovery.repository.checkpoint({ missionId, stepId: verification.context.step.id,
                  attemptId: verification.context.attempt.id, eventType: "MODEL_REQUEST_CREATED",
                  state: { missionEvent: "MISSION_MODEL_VERIFIER_TURN_STARTED", protocolAttempt,
                    reviewBatch: batchIndex + 1, reviewBatchCount: reviews.length,
                    codexThreadId: event.thread_id, codexTurnId: event.turn_id } }, owned.fencingToken);
              }
              if ((event.type === "item.started" || event.type === "item.completed") && event.item?.type === "command_execution") {
                verifierToolRejected = true;
                throw new ModelVerifierToolAttemptError();
              }
              if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
                verifierText = event.item.text;
              }
              if (event.type === "error") verifierError = normalizeModelProviderFailure(event, {
                provider: "browser_chatgpt", model: verifierModel, message: "Verifier BrowserTurn failed",
              });
            }, controller.signal);
            if (this.missionRecovery) {
              const owned = this.missionRecovery.ensureMissionLease(missionId);
              if (owned) this.missionRecovery.repository.checkpoint({ missionId,
                stepId: verification.context.step.id, attemptId: verification.context.attempt.id,
                eventType: "MODEL_REQUEST_CREATED",
                state: { missionEvent: "MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED", verifierModel,
                  reviewBatch: batchIndex + 1, reviewBatchCount: reviews.length,
                  verifierEffort, protocolAttempt, latencyMs: Date.now() - verifierStartedAt,
                  tokenUsage: null, exitCode: verifierRun.exitCode, cancelled: verifierRun.cancelled,
                  executionClosed: verifierRun.executionClosed ?? null } }, owned.fencingToken);
            }
          } catch (error) {
            // A thrown callback error has no execution-close receipt. The native runner
            // normally catches it and returns a failed, fully settled CodexRunResult.
            // Never retry from the error's type/message alone.
            if (error instanceof ModelVerifierToolAttemptError) throw Object.assign(error,
              { code: "mission_verifier_execution_unconfirmed" });
            throw error;
          }
          // Stop and unconfirmed cleanup win over a protocol retry, even after rejecting a tool.
          if (verifierRun.cancelled || controller.signal.aborted) return { action: "CANCELLED", run: verifierRun };
          if (verifierRun.executionClosed !== true) return { action: "EXECUTION_UNCONFIRMED", run: verifierRun };
          if (verifierToolRejected) {
            this.logger.write(protocolAttempt < MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS ? "warn" : "error",
              protocolAttempt < MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS
                ? "mission.model_verifier_protocol_retry" : "mission.model_verifier_protocol_exhausted", {
                conversationId: conversation.id, missionId, protocolAttempt,
                maxProtocolAttempts: MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS,
                parseError: "Mission verifier attempted to execute a tool",
                violation: "tool_decision_not_allowed",
              });
            if (protocolAttempt === MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS) {
              return this.completion!.finishModel(missionId, verification, {
                status: "WAITING_USER",
                reasonCode: "verifier_protocol_invalid",
                gaps: [`Completion verifier attempted to use tools in ${MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS}`
                  + " bounded attempts; no tool was accepted as Mission evidence."],
              });
            }
            continue;
          }
          if (verifierRun.exitCode !== 0 || verifierError || !verifierText) {
            throw verifierError ?? normalizeModelProviderFailure({ code: "codex_model_provider_failure",
              message: verifierRun.stderr || "Verifier BrowserTurn completed without a decision" }, {
              provider: "browser_chatgpt", model: verifierModel,
            });
          }
          try {
            const decision = parseModelVerifierDecision(verifierText, verification.nonce);
            if (!validateSourceBinding()) return changedPdf();
            if (batchReview) {
              const pageReview = validatePdfQualityDecision(verifierText, decision, batchReview);
              if (this.missionRecovery) {
                const owned = this.missionRecovery.ensureMissionLease(missionId);
                if (!owned) throw new Error("Mission verifier lost its lease before page-quality evidence");
                this.missionRecovery.repository.checkpoint({ missionId, stepId: verification.context.step.id,
                  attemptId: verification.context.attempt.id, eventType: "VERIFY_RESULT",
                  state: { missionEvent: "MISSION_CHATGPT_PDF_PAGE_REVIEW", protocolAttempt,
                    reviewBatch: batchIndex + 1, reviewBatchCount: reviews.length,
                    sources: batchReview.sources, sheets: batchReview.sheets, decision: decision.status, pageReview } }, owned.fencingToken);
              }
              if (decision.status === "PASS") pageReports.push(...pageReview);
            }
            if (protocolAttempt > 1) {
              this.logger.write("info", "mission.model_verifier_protocol_recovered", {
                conversationId: conversation.id, missionId, protocolAttempt,
                maxProtocolAttempts: MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS,
                ...modelVerifierProtocolDiagnostics(verifierText, verification.nonce),
              });
            }
            if (decision.status !== "PASS") return this.completion!.finishModel(missionId, verification, decision);
            finalDecision = decision;
            continue reviewLoop;
          } catch (error) {
            const protocolError = error instanceof Error ? error : new Error(String(error));
            this.logger.write(protocolAttempt < MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS ? "warn" : "error",
              protocolAttempt < MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS
                ? "mission.model_verifier_protocol_retry" : "mission.model_verifier_protocol_exhausted", {
                conversationId: conversation.id, missionId, protocolAttempt,
                maxProtocolAttempts: MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS,
                parseError: redactWorkbenchText(protocolError.message),
                ...modelVerifierProtocolDiagnostics(verifierText, verification.nonce),
              });
            if (protocolAttempt === MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS) {
              return this.completion!.finishModel(missionId, verification, {
                status: "WAITING_USER",
                reasonCode: "verifier_protocol_invalid",
                gaps: [`Completion verifier protocol remained invalid after ${MAX_MODEL_VERIFIER_PROTOCOL_ATTEMPTS}`
                  + " bounded attempts; no completion decision was accepted."],
              });
            }
          }
        }
        throw new Error("Unreachable model verifier protocol state");
        }
        if (!finalDecision) throw new Error("Model verification produced no complete decision");
        if (pdfReview) {
          assertPdfReviewSources(pdfSources);
          const pageReview = validateCompletePdfQualityReports(pageReports,pdfReview);
          if (this.missionRecovery) {
            const owned = this.missionRecovery.ensureMissionLease(missionId);
            if (!owned) throw new Error("Mission verifier lost its lease before complete page coverage");
            this.missionRecovery.repository.checkpoint({missionId,stepId:verification.context.step.id,
              attemptId:verification.context.attempt.id,eventType:"VERIFY_RESULT",
              state:{missionEvent:"MISSION_CHATGPT_PDF_ALL_BATCHES_REVIEWED",reviewBatchCount:reviews.length,
                sources:pdfReview.sources,pageReview}},owned.fencingToken);
          }
        }
        if (finalDecision.status === "PASS") {
          await this.completion!.refreshApplicationWindowEvidence(missionId);
          if (controller.signal.aborted || this.active?.runId !== runId) throw new Error("Window verification cancelled");
        }
        return this.completion!.finishModel(missionId, verification, finalDecision);
      };
      const verifierOutcome = this.autonomousMode?.enabled
        ? (await this.autonomousMode.dispatchContinuation({ missionId, kind: "VERIFICATION",
          stepId: verification.context.step.id, attemptId: verification.context.attempt.id,
          ...(threadId ? { threadId } : {}) }, runVerifier)).value
        : await runVerifier();
      if (verifierOutcome.action === "EXECUTION_UNCONFIRMED") throw Object.assign(
        new Error(verifierOutcome.run.stderr || "Verifier returned without confirmed execution closure"),
        { code: "mission_verifier_execution_unconfirmed", cause: verifierOutcome.run });
      if (verifierOutcome.action === "CANCELLED") {
        // Finalize the existing continuation receipt BEFORE cancelling its Mission/lease.
        // Reuse WORK's old-program cancellation coordinator, but never settle WORK again:
        // its saved candidate and successful dispatch are independent of this child turn.
        if (verifierOutcome.run.executionClosed !== true) throw Object.assign(
          new Error("Verifier cancellation returned without confirmed execution closure"),
          { code: "mission_verifier_stop_unconfirmed", cause: verifierOutcome.run });
        const paused = this.missionRecovery?.repository.isMissionPaused(missionId);
        let settled: ReturnType<PostToolRecoveryCoordinator["cancelConversationMissions"]> | undefined;
        try {
          settled = this.database.sqlite.transaction(() => {
            if (paused) return undefined;
            const cancelled = this.missionRecovery?.cancelConversationMissions(conversation.id);
            if (!cancelled?.cancelledMissionIds.includes(missionId)
              && !cancelled?.waitingUserMissionIds.includes(missionId)) {
              throw new Error("Verifier Mission cancellation could not acquire or settle its current owner");
            }
            return cancelled;
          })();
        } catch (error) {
          throw Object.assign(new Error(`Verifier cancellation transaction failed: ${error instanceof Error ? error.message : String(error)}`),
            { code: "mission_verifier_stop_unconfirmed", cause: error });
        }
        this.database.updateConversation(conversation.id, { status: "idle" });
        if (!paused) this.publishStatus(conversation.id, "Turn stopped by user.", "turn_stopped", {
          missionId, runId, phase: "verification", executionClosed: true,
          cancelledMissionIds: settled?.cancelledMissionIds ?? [],
          waitingUserMissionIds: settled?.waitingUserMissionIds ?? [],
        });
        return false;
      }
      outcome = verifierOutcome;
    }
    if (outcome.action === "COMPLETE") {
      this.autonomousMode?.recordVerificationCheckpoint(outcome.result.missionId);
      this.publishStatus(conversation.id, "验证通过，任务已完成。", "mission_verification_passed", { runId,
        verificationId: outcome.result.verificationId });
      this.publishAssistant(conversation.id, outcome.candidateFinal, itemId);
      this.database.updateConversation(conversation.id, { status: "idle" });
      return false;
    }
    if (outcome.action === "WAITING_USER") {
      this.database.updateConversation(conversation.id, { status: "idle" });
      const waitingTitle = outcome.result.reasonCode === "application_window_unconfirmed"
        ? "任务尚未完成：未确认目标应用窗口已打开。已保留原启动结果，不会自动重复启动。"
        : "任务需要用户确认：";
      this.publishStatus(conversation.id, `${waitingTitle}\n${outcome.result.gaps.map(formatVerificationGap).join("\n")}`,
        "mission_waiting_user", { runId, verificationId: outcome.result.verificationId });
      return false;
    }
    if (outcome.action === "TERMINAL") {
      this.database.updateConversation(conversation.id, { status: "error" });
      if (this.database.listMessages(conversation.id).some(message =>
        message.metadata.code === "mission_verification_terminal"
        && message.metadata.verificationId === outcome.result.verificationId)) return false;
      const repository = this.missionRecovery?.repository;
      const mission = repository?.getMission(outcome.result.missionId);
      const verification = repository?.latestVerificationResult(outcome.result.missionId);
      const candidate = repository?.latestCandidateFinal(outcome.result.missionId);
      // A completed Codex turn can explain a failed Mission. Keep that explanation
      // visible, but never promote it to ASSISTANT/success or weaken the Completion Gate.
      const candidateBound = mission?.conversationId === conversation.id && mission.status === "FAILED_TERMINAL"
        && outcome.result.status === "FAIL_TERMINAL" && verification?.status === "FAIL_TERMINAL"
        && verification.verificationId === outcome.result.verificationId
        && candidate !== null && candidate !== undefined && candidate.text.trim().length > 0
        && verification.candidateFinalHash === candidate.hash && outcome.result.candidateFinalHash === candidate.hash
        && createHash("sha256").update(candidate.text).digest("hex") === candidate.hash;
      const explanation = candidateBound
        ? `\n\n模型最后说明（未通过验收，不是成功交付）：\n内容可能包含未证实的结论，请以上述验证缺口为准。\n\n${candidate.text}\n\n任务仍为失败；此说明不证明操作成功或副作用已核实。`
        : "";
      this.publishStatus(conversation.id, `任务未能通过确定性完成验证：\n${outcome.result.gaps.map(formatVerificationGap).join("\n")}${explanation}`,
        "mission_verification_terminal", { runId, verificationId: outcome.result.verificationId,
          missionId: outcome.result.missionId, reasonCode: outcome.result.reasonCode,
          candidateFinalIncluded: candidateBound, candidateFinalVerified: false, missionCompleted: false,
          ...(candidateBound ? { candidateFinalHash: candidate.hash } : {}) });
      return false;
    }
    if (outcome.action === "REPAIR") {
      const rejectedArtifactId = this.active?.runId === runId ? this.active.artifact?.artifactId : undefined;
      let repairConversation = conversation;
      const nextModel = nextCorrectnessEscalation(conversation.model);
      if (nextModel && this.missionRecovery) {
        const owned = this.missionRecovery.ensureMissionLease(outcome.context.mission.id);
        const currentRouting = this.missionRecovery.repository.latestAdaptiveRouting(outcome.context.mission.id);
        if (owned && currentRouting) {
          const escalated: AdaptiveModelRoutingDecision = { ...currentRouting, selectedModel: nextModel,
            reasoningEffort: effortForModel(nextModel) as AdaptiveModelRoutingDecision["reasoningEffort"],
            routingReason: `correctness_verifier_failed:${currentRouting.routingReason}`,
            escalationCount: currentRouting.escalationCount + 1 };
          this.missionRecovery.repository.checkpoint({ missionId: owned.id, stepId: outcome.context.step.id,
            attemptId: outcome.context.attempt.id, eventType: "MODEL_REQUEST_CREATED",
            state: { missionEvent: "MISSION_MODEL_ESCALATED", fromModel: conversation.model,
              toModel: nextModel, reason: outcome.result.reasonCode, routing: escalated,
              completedOperationIds: this.missionRecovery.repository.listOperations(owned.id)
                .filter(operation => operation.status === "COMPLETED").map(operation => operation.id),
              duplicateToolExecutionAllowed: false } }, owned.fencingToken);
          repairConversation = this.database.updateConversation(conversation.id,
            { model: nextModel, effort: effortForModel(nextModel) })!;
          this.publishStatus(conversation.id, `独立验证未通过，已将执行模型升级为 ${nextModel} 后继续修复。`,
            "mission_model_correctness_escalated", { missionId: owned.id, fromModel: conversation.model,
              toModel: nextModel, escalationCount: escalated.escalationCount,
              duplicateToolExecutionAllowed: false });
          this.logger.write("warn", "mission.model_correctness_escalated", { missionId: owned.id,
            conversationId: conversation.id, fromModel: conversation.model, toModel: nextModel,
            escalationCount: escalated.escalationCount, reasonCode: outcome.result.reasonCode });
        }
      }
      this.publishStatus(conversation.id, `发现未完成项，继续处理：\n${outcome.result.gaps.map(formatVerificationGap).join("\n")}`,
        "mission_gap_repair", { runId, verificationId: outcome.result.verificationId });
      const threadId = outcome.context.attempt.codexThreadId ?? repairConversation.codexThreadId;
      return this.scheduleContinuation(repairConversation, { missionId: outcome.context.mission.id, kind: "REPAIR",
        stepId: outcome.context.step.id, attemptId: outcome.context.attempt.id,
        ...(threadId ? { threadId } : {}) }, () => {
        const nextRunId = randomUUID();
        const nextController = new AbortController();
        const repairArtifact = this.artifacts && this.missionRecovery
          ? this.artifacts.prepareRepairForPrompt(repairConversation.id, nextRunId,
            outcome.context.mission.goal, rejectedArtifactId) : null;
        if (repairArtifact) this.artifacts!.bindMission(repairArtifact, outcome.context.mission.id);
        this.active = { conversationId: repairConversation.id, controller: nextController, runId: nextRunId,
          artifact: repairArtifact, missionId: outcome.context.mission.id, attemptId: outcome.context.attempt.id };
        void this.executeTurn({ ...repairConversation, ...(threadId ? { codexThreadId: threadId } : {}) },
          outcome.prompt, nextRunId, nextController, repairArtifact);
      });
    }
    return false;
  }

  private scheduleContinuation(conversation: ConversationRecord, input: AutonomousContinuationInput,
    schedule: () => void, onFailure?: (error: unknown) => void): boolean {
    if (this.pendingContinuation) return false;
    // Disabled mode must not bypass durable work left by a previous pump instance.
    if (!this.autonomousMode?.enabled && this.missionTurnPump?.hasUnsettledContinuation(input.missionId)) {
      this.publishStatus(conversation.id,
        "原自主续接尚未结算，当前直接续接未执行；请核查原执行，本次不会自动重试。",
        "autonomous_continuation_handoff_unsettled", { missionId: input.missionId,
          continuationKind: input.kind, blindReplayAllowed: false });
      return false;
    }
    if (!this.autonomousMode?.enabled && (input.kind !== "RECOVERY" || !this.processRecovery)) {
      schedule();
      return true;
    }
    // Reserve before an asynchronous recovery handoff or durable queue write.
    // The callback hands admission to active synchronously, or its original failure releases it.
    const reservation = { conversationId: conversation.id, stopRequested: false };
    this.pendingContinuation = reservation;
    const release = () => {
      if (this.pendingContinuation === reservation) this.pendingContinuation = null;
    };
    try {
      const dispatch = async () => {
        try {
          if (input.kind === "RECOVERY" && this.processRecovery) {
            const fencingToken = await this.processRecovery.waitForRecoverySettlement(input.missionId);
            this.processRecovery.assertRecoveryContinuationReady(input.missionId, fencingToken);
          }
          if (reservation.stopRequested) {
            throw new WorkbenchError("Queued continuation was stopped before execution.", 409,
              "continuation_stopped_before_dispatch");
          }
          schedule();
          return true;
        } finally {
          release();
        }
      };
      // Disabled mode keeps its direct route, but must still join the original recovery.
      // Do not enable autonomous queueing or create another execution authority.
      void (this.autonomousMode?.enabled
        ? this.autonomousMode.dispatchContinuation(input, dispatch)
        : dispatch()).catch(error => {
        release();
        if ((error as { code?: unknown } | null)?.code === "autonomous_continuation_handoff_unsettled") {
          this.publishStatus(conversation.id,
            "续接回调结果的记录未能确认。原结果与记录错误保留在交接错误中，原执行可能仍在运行；请核查原执行，本次不会自动重试。",
            "autonomous_continuation_handoff_unsettled", { missionId: input.missionId,
              continuationKind: input.kind, blindReplayAllowed: false });
          return;
        }
        onFailure?.(error);
        const message = error instanceof Error ? error.message : String(error);
        this.logger.write("error", "autonomous.continuation_dispatch_failed", {
          conversationId: conversation.id,
          missionId: input.missionId,
          continuationKind: input.kind,
          message: redactWorkbenchText(message),
        });
        if ((error as { code?: unknown } | null)?.code === "mission_recovery_handoff_unsettled") {
          this.publishStatus(conversation.id,
            "原恢复动作尚未安全结算，排队续接未执行；请核查原执行，本次不会自动重试。",
            "mission_recovery_handoff_unsettled", { missionId: input.missionId,
              summary: message, blindReplayAllowed: false });
          return;
        }
        if (!this.active) {
          this.database.updateConversation(conversation.id, { status: "error" });
          this.publishStatus(conversation.id, "Autonomous continuation could not be dispatched from its durable event.",
            "autonomous_continuation_dispatch_failed", { missionId: input.missionId, continuationKind: input.kind });
        }
      });
    } catch (error) {
      release();
      throw error;
    }
    return true;
  }

  private publishAssistant(conversationId: string, text: string, itemId: string | null): void {
    const message = this.database.appendMessage(conversationId, "ASSISTANT", text, { role: "assistant", itemId });
    this.publish(message);
  }

  private pauseAtSafeBoundary(missionId: string, conversationId: string, runId: string): boolean {
    if (!this.missionRecovery) return false;
    const repository = this.missionRecovery.repository;
    const mission = repository.getMission(missionId);
    const control = repository.getMissionControl(missionId);
    if (!mission || !control?.pauseRequested || control.paused) return false;
    if (repository.listOperations(missionId).some(value => value.status === "DISPATCHING" || value.status === "DISPATCHED")) return false;
    if (!repository.listAttempts(missionId).some(value => Boolean(value.codexThreadId))) return false;
    repository.commitPause(missionId, mission.fencingToken);
    this.database.updateConversation(conversationId, { status: "idle" });
    this.publishStatus(conversationId, "当前操作已完成，任务已在安全检查点暂停。", "mission_paused", { missionId, runId });
    if (this.active?.runId === runId) this.active.controller.abort();
    return true;
  }

  private publishStatus(conversationId: string, content: string, code: string, metadata: Record<string, unknown> = {}): void {
    const message = this.database.appendMessage(conversationId, "SYSTEM_STATUS", content, {
      role: "system", metadata: { code, ...metadata },
    });
    this.publish(message);
  }

  private publish(message: MessageRecord): void {
    for (const subscriber of this.subscribers.get(message.conversationId) ?? []) {
      try { subscriber(message); } catch {}
    }
  }

  private requireConversation(id: string): ConversationRecord {
    const conversation = this.database.getConversation(id);
    if (!conversation) throw new WorkbenchError("Conversation not found", 404, "not_found");
    return conversation;
  }
}

export const WORKBENCH_LIMITS = {
  maxPromptChars: MAX_PROMPT_CHARS,
  maxTitleChars: MAX_TITLE_CHARS,
  maxPathChars: MAX_PATH_CHARS,
};

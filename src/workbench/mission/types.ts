export const MISSION_STATUSES = [
  "QUEUED", "PLANNING", "RUNNING", "RECOVERING", "VERIFYING", "WAITING_USER",
  "COMPLETED", "FAILED_TERMINAL", "CANCELLED",
] as const;
export type MissionStatus = typeof MISSION_STATUSES[number];

export const MISSION_UI_STATUSES = [
  "IDLE", "RUNNING", "RECOVERING", "VERIFYING", "REPAIRING", "PAUSED",
  "WAITING_USER", "COMPLETED", "FAILED", "CANCELLED",
] as const;
export type MissionUiStatus = typeof MISSION_UI_STATUSES[number];
export type MissionResumePhase = "RUNNING" | "RECOVERING" | "VERIFYING" | "REPAIRING";

export const STEP_STATUSES = [
  "PENDING", "READY", "RUNNING", "RECOVERING", "VERIFYING", "COMPLETED",
  "WAITING_USER", "FAILED", "CANCELLED",
] as const;
export type MissionStepStatus = typeof STEP_STATUSES[number];

export const ATTEMPT_STATUSES = [
  "CREATED", "STARTED", "ACTIVE", "SUCCEEDED", "FAILED_RECOVERABLE",
  "FAILED_TERMINAL", "INTERRUPTED", "ABANDONED",
] as const;
export type MissionAttemptStatus = typeof ATTEMPT_STATUSES[number];

export const OPERATION_STATUSES = [
  "PREPARED", "DISPATCHING", "DISPATCHED", "COMPLETED", "FAILED", "UNKNOWN", "CANCELLED",
] as const;
export type MissionOperationStatus = typeof OPERATION_STATUSES[number];

/** Terminal operation states are never eligible for another physical dispatch. */
export const OPERATION_TERMINAL_STATUSES = ["COMPLETED", "CANCELLED", "SKIPPED"] as const;
export type MissionOperationTerminalStatus = typeof OPERATION_TERMINAL_STATUSES[number];
export function isOperationTerminal(status: string): status is MissionOperationTerminalStatus {
  return (OPERATION_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export const OPERATION_SAFETY_CLASSES = [
  "READ_ONLY", "IDEMPOTENT", "VERIFIABLE_SIDE_EFFECT", "NON_IDEMPOTENT_SIDE_EFFECT",
] as const;
export type OperationSafetyClass = typeof OPERATION_SAFETY_CLASSES[number];

export const MISSION_CHECKPOINT_EVENTS = [
  "PLAN_CREATED", "STEP_STARTED", "MODEL_REQUEST_CREATED", "TOOL_DECISION",
  "TOOL_DISPATCHED", "TOOL_COMPLETED", "FILE_CHANGED", "ARTIFACT_READY",
  "MODEL_CONTINUATION", "STEP_COMPLETED", "VERIFY_RESULT", "MISSION_STATE_CHANGE",
] as const;
export type MissionCheckpointEvent = typeof MISSION_CHECKPOINT_EVENTS[number];

export type RecoveryRecommendedAction =
  | "RESUME_SAFE"
  | "VERIFY_BEFORE_RESUME"
  | "WAITING_USER"
  | "TERMINAL";

export const MISSION_FAILURE_DOMAINS = [
  "BROWSER_PAGE_CRASH", "BROWSER_WORKER_CRASH", "BROWSER_PROCESS_CRASH",
  "CODEX_CHILD_CRASH", "PROVIDER_PROCESS_LOST", "WORKBENCH_PROCESS_LOST",
  "TRANSPORT_DISCONNECT", "COMPONENT_START_FAILURE", "LEASE_EXPIRED", "STALE_OWNER",
  "EXTERNAL_MODEL_CAPACITY", "MODEL_STALL",
  "BROWSER_NAVIGATION_TIMEOUT", "CHATGPT_NETWORK_UNREACHABLE", "AUTH_SESSION_INVALID",
  "COMPOSER_NOT_READY", "GENERATION_TRANSIENT", "PROMPT_INTEGRITY_FAILURE",
  "CONTEXT_WINDOW_EXHAUSTED", "NATIVE_TOOL_PREFLIGHT_FAILURE",
] as const;
export type MissionFailureDomain = typeof MISSION_FAILURE_DOMAINS[number];

export const RECOVERY_PLAN_ACTIONS = [
  "SAFE_RESUME", "RECONCILE_OPERATION", "RECREATE_BROWSER", "RESUME_CODEX",
  "WAITING_USER", "TERMINAL",
] as const;
export type RecoveryPlanAction = typeof RECOVERY_PLAN_ACTIONS[number];

export type RecoveryComponent = "browser-page" | "browser-worker" | "browser-process"
  | "codex-child" | "provider" | "workbench" | "mission-owner";

export const RECOVERY_STRATEGIES = [
  "RECREATE_BROWSER_TURN", "RESTART_BROWSER_COMPONENT", "RESTART_PROVIDER_COMPONENT",
  "SAME_THREAD_CONTINUATION_TURN", "RESUME_COMPONENT",
] as const;
export type RecoveryStrategy = typeof RECOVERY_STRATEGIES[number];

export interface MissionRecord {
  id: string;
  conversationId: string;
  title: string;
  goal: string;
  acceptanceCriteria: unknown;
  status: MissionStatus;
  currentStepId: string | null;
  ownerInstanceId: string | null;
  leaseExpiresAt: string | null;
  fencingToken: number;
  recoveryCount: number;
  lastCheckpointSeq: number;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
  version: number;
}

export interface MissionThreadLeaseRecord {
  threadId: string;
  missionId: string | null;
  ownerInstanceId: string | null;
  leaseEpoch: number;
  fenceToken: number;
  leaseExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface MissionControlRecord {
  missionId: string;
  pauseRequested: boolean;
  paused: boolean;
  resumePhase: MissionResumePhase | null;
  reason: string | null;
  requestedAt: string | null;
  pausedAt: string | null;
  resumedAt: string | null;
  updatedAt: string;
  version: number;
}

export interface MissionAcceptanceProgress {
  satisfied: number;
  total: number;
  waitingUser: number;
  requirements: Array<{
    id: string;
    label: string;
    status: string;
    polarity: string | null;
  }>;
}

export interface MissionPublicState {
  missionId: string;
  conversationId: string;
  title: string;
  request: string;
  status: MissionUiStatus;
  durableStatus: MissionStatus;
  stepStatus: MissionStepStatus | null;
  currentAction: string;
  startedAt: string | null;
  completedAt: string | null;
  lastSemanticProgressAt: string;
  recoveryCount: number;
  verificationRound: number;
  pauseRequested: boolean;
  pausedAt: string | null;
  resumePhase: MissionResumePhase | null;
  waitingReason: string | null;
  failureReasonCode: string | null;
  failureSummary: string | null;
  activity: "ACTIVE" | "STALE" | "STABLE";
  acceptance: MissionAcceptanceProgress;
  timeline: Array<{ status: MissionUiStatus; at: string; detail: string | null }>;
  currentStep: {
    id: string;
    ordinal: number;
    title: string;
    status: MissionStepStatus;
  } | null;
  currentAttempt: {
    id: string;
    attemptNo: number;
    component: string;
    status: MissionAttemptStatus;
    startedAt: string | null;
    lastProgressAt: string | null;
    endedAt: string | null;
  } | null;
  codexRuntime: {
    threadId: string | null;
    turnId: string | null;
  } | null;
  latestOperation: {
    id: string;
    toolName: string;
    safetyClass: OperationSafetyClass;
    status: MissionOperationStatus;
    trusted: boolean;
    resultSummary: string;
    outputHash: string | null;
    updatedAt: string;
  } | null;
  verifier: {
    status: string;
    reasonCode: string;
    summary: string;
    checkedAt: string;
  } | null;
  details: {
    stepId: string | null;
    attemptId: string | null;
    attemptStatus: MissionAttemptStatus | null;
    turnId: string | null;
    threadId: string | null;
    ownerInstanceId: string | null;
    leaseExpiresAt: string | null;
    threadLeaseExpiresAt: string | null;
    leaseActive: boolean;
    threadLeaseActive: boolean | null;
    checkpointSequence: number;
    checkpointEvent: MissionCheckpointEvent | null;
    operationId: string | null;
    operationTool: string | null;
    operationStatus: MissionOperationStatus | null;
    operationTrusted: boolean;
    unresolvedOperationCount: number;
    currentUnknownOperationCount: number;
    verificationStatus: string | null;
    verificationReasonCode: string | null;
    missionVersion: number;
    attemptVersion: number;
    operationVersion: number;
  };
}

export interface MissionStepRecord {
  id: string;
  missionId: string;
  ordinal: number;
  kind: string;
  title: string;
  objective: string;
  status: MissionStepStatus;
  dependencies: string[];
  input: unknown;
  acceptanceCriteria: unknown;
  retryPolicy: unknown;
  currentAttemptId: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  version: number;
}

export interface MissionAttemptRecord {
  id: string;
  missionId: string;
  stepId: string;
  attemptNo: number;
  status: MissionAttemptStatus;
  component: string;
  codexThreadId: string | null;
  codexTurnId: string | null;
  requestId: string | null;
  responseId: string | null;
  traceId: string | null;
  browserTurnId: string | null;
  startedAt: string | null;
  lastProgressAt: string | null;
  endedAt: string | null;
  failureClass: string | null;
  failureCode: string | null;
  failureSummary: string | null;
  recoveryFromAttemptId: string | null;
  version: number;
}

export interface MissionOperationRecord {
  id: string;
  missionId: string;
  stepId: string;
  attemptId: string;
  operationKey: string;
  toolName: string;
  canonicalInputHash: string;
  safetyClass: OperationSafetyClass;
  status: MissionOperationStatus;
  input: unknown;
  output: unknown;
  outputHash: string | null;
  expectedEffect: unknown;
  observedEffect: unknown;
  dispatchStartedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface MissionCheckpointRecord {
  id: string;
  sequence: number;
  missionId: string;
  stepId: string | null;
  attemptId: string | null;
  operationId: string | null;
  eventType: MissionCheckpointEvent;
  state: unknown;
  stateHash: string;
  createdAt: string;
  fencingToken: number;
}

export interface RecoveryPlan {
  missionId: string;
  /**
   * A durable, non-semantic explanation for an operator-visible recovery
   * boundary.  This is deliberately about execution safety, never about how
   * Codex should solve the user's task.
   */
  reconciliationReason?: string;
  fromStatus?: MissionStatus;
  fromCheckpointSeq: number;
  currentStepId: string | null;
  interruptedAttemptId: string | null;
  completedOperations: string[];
  retryableOperations: string[];
  verifyRequiredOperations: string[];
  unknownOperations: string[];
  recommendedAction: RecoveryRecommendedAction;
  failureDomain?: MissionFailureDomain;
  recoveryAction?: RecoveryPlanAction;
  recoveryLevel?: number;
  recoveryStrategy?: RecoveryStrategy;
  component?: RecoveryComponent;
  recoveryAttempt?: number;
  overallRecoveryAttempt?: number;
  fencingToken?: number;
}

export type { MissionAcceptanceContract, AcceptanceRequirement, VerificationResult,
  VerificationRequirementResult, VerificationEvidence, VerificationGap, VerificationStatus,
  VerificationMode } from "./acceptance";

export class MissionRuntimeError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "MissionRuntimeError";
  }
}

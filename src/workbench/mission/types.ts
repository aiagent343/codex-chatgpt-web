export const MISSION_STATUSES = [
  "QUEUED", "PLANNING", "RUNNING", "RECOVERING", "VERIFYING", "WAITING_USER",
  "COMPLETED", "FAILED_TERMINAL", "CANCELLED",
] as const;
export type MissionStatus = typeof MISSION_STATUSES[number];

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
  fromCheckpointSeq: number;
  currentStepId: string | null;
  interruptedAttemptId: string | null;
  completedOperations: string[];
  retryableOperations: string[];
  verifyRequiredOperations: string[];
  unknownOperations: string[];
  recommendedAction: RecoveryRecommendedAction;
}

export class MissionRuntimeError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "MissionRuntimeError";
  }
}

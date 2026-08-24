import type { PostToolRecoveryCoordinator } from "./post-tool-recovery";

export const MISSION_ERROR_TYPES = [
  "MODEL_CAPACITY_ERROR",
  "MODEL_AUTH_ERROR",
  "NETWORK_ERROR",
  "TIMEOUT_ERROR",
  "TOOL_EXECUTION_ERROR",
  "FILE_PERMISSION_ERROR",
  "CHECKPOINT_FAILURE",
  "UNKNOWN_ERROR",
] as const;

export type MissionErrorType = typeof MISSION_ERROR_TYPES[number];

export interface MissionErrorReport {
  timestamp: string;
  task_id: string;
  mission_id: string;
  component: string;
  error_type: MissionErrorType;
  error_message: string;
  model: string;
  retry_count: number;
  last_state: string;
}

export interface FailureDetectorAgentResult {
  root_cause: string;
  recommended_action: string;
  can_auto_fix: boolean;
  need_user_action: boolean;
}

export type FailureRecoveryAction = "WAITING_USER" | "RETRY_NETWORK" | "REBUILD_TASK_CONTEXT"
  | "RETURN_TOOL_RESULT_TO_CODEX" | "RESTORE_LATEST_CHECKPOINT";

export interface FailureRecoveryPolicy {
  action: FailureRecoveryAction;
  maxRetries: number;
  saveCheckpoint: boolean;
}

export interface MissionFailureDiagnosticCapture {
  ERROR_REPORT: MissionErrorReport;
  detector: FailureDetectorAgentResult;
  policy: FailureRecoveryPolicy;
}

export interface ModelCapacityHandlingResult extends MissionFailureDiagnosticCapture {
  checkpointSaved: true;
  alternateModels: string[];
  userMessage: string;
}

const RECOVERY_POLICIES: Record<MissionErrorType, FailureRecoveryPolicy> = {
  MODEL_CAPACITY_ERROR: { action: "WAITING_USER", maxRetries: 0, saveCheckpoint: true },
  MODEL_AUTH_ERROR: { action: "WAITING_USER", maxRetries: 0, saveCheckpoint: true },
  NETWORK_ERROR: { action: "RETRY_NETWORK", maxRetries: 3, saveCheckpoint: true },
  TIMEOUT_ERROR: { action: "REBUILD_TASK_CONTEXT", maxRetries: 1, saveCheckpoint: true },
  TOOL_EXECUTION_ERROR: { action: "RETURN_TOOL_RESULT_TO_CODEX", maxRetries: 0, saveCheckpoint: false },
  FILE_PERMISSION_ERROR: { action: "RETURN_TOOL_RESULT_TO_CODEX", maxRetries: 0, saveCheckpoint: false },
  CHECKPOINT_FAILURE: { action: "RESTORE_LATEST_CHECKPOINT", maxRetries: 1, saveCheckpoint: true },
  UNKNOWN_ERROR: { action: "WAITING_USER", maxRetries: 0, saveCheckpoint: true },
};

function errorText(error: unknown): { code: string; message: string } {
  const value = error as { code?: unknown; message?: unknown };
  return {
    code: typeof value?.code === "string" ? value.code : "",
    message: typeof value?.message === "string" ? value.message : String(error ?? ""),
  };
}

export function classifyMissionError(error: unknown): MissionErrorType {
  const { code, message } = errorText(error);
  const text = `${code} ${message}`;
  if (/selected model is at capacity|model[_ -]?at[_ -]?capacity|capacity limit/i.test(text)) {
    return "MODEL_CAPACITY_ERROR";
  }
  if (/chatgpt_auth_session_invalid|auth(?:entication)? (?:failed|expired)|login (?:is )?expired|sign in to ChatGPT|\b(?:401|unauthorized)\b/i.test(text)) {
    return "MODEL_AUTH_ERROR";
  }
  if (/access (?:is )?denied|permission denied|UnauthorizedAccessException|\bEACCES\b|\bEPERM\b|AccessDenied/i.test(text)) {
    return "FILE_PERMISSION_ERROR";
  }
  if (/checkpoint[^\r\n]*(?:failed|failure|corrupt|invalid|missing|unavailable)|(?:failed|failure)[^\r\n]*checkpoint/i.test(text)) {
    return "CHECKPOINT_FAILURE";
  }
  if (/timed? ?out|timeout|idle_timeout|BROWSER_NAVIGATION_TIMEOUT/i.test(text)) return "TIMEOUT_ERROR";
  if (/ERR_(?:CONNECTION|NETWORK|INTERNET|NAME|TUNNEL)|\bE(?:CONN|PIPE|HOST|NET|AI_)[A-Z_]+\b|stream disconnected|network (?:error|unreachable)|connection (?:closed|reset)/i.test(text)) {
    return "NETWORK_ERROR";
  }
  if (/tool[_ -]?(?:execution|call)[^\r\n]*(?:failed|error)|command (?:failed|exited)|exit(?:ed)? (?:code|with code) [1-9]|PowerShell[^\r\n]*(?:Exception|error)/i.test(text)) {
    return "TOOL_EXECUTION_ERROR";
  }
  return "UNKNOWN_ERROR";
}

export function recoveryPolicyForErrorType(errorType: MissionErrorType): FailureRecoveryPolicy {
  return { ...RECOVERY_POLICIES[errorType] };
}

export function failureDetectorAgent(report: MissionErrorReport): FailureDetectorAgentResult {
  const values: Record<MissionErrorType, FailureDetectorAgentResult> = {
    MODEL_CAPACITY_ERROR: {
      root_cause: "The selected model reported that its current serving capacity is exhausted.",
      recommended_action: "Select an available lower-capacity model or retry the same model later.",
      can_auto_fix: false,
      need_user_action: true,
    },
    MODEL_AUTH_ERROR: {
      root_cause: "The browser model session is not authenticated for model requests.",
      recommended_action: "Complete manual authentication before resuming the Mission.",
      can_auto_fix: false,
      need_user_action: true,
    },
    NETWORK_ERROR: {
      root_cause: "The model transport lost network connectivity.",
      recommended_action: "Retry the transport with the existing bounded three-attempt policy.",
      can_auto_fix: true,
      need_user_action: false,
    },
    TIMEOUT_ERROR: {
      root_cause: "The active model or browser turn exceeded its bounded liveness deadline.",
      recommended_action: "Rebuild the structural continuation from the same Mission checkpoint and Codex thread.",
      can_auto_fix: true,
      need_user_action: false,
    },
    TOOL_EXECUTION_ERROR: {
      root_cause: "A local tool returned a non-success result.",
      recommended_action: "Return the original stdout/stderr to the native Codex agent loop.",
      can_auto_fix: true,
      need_user_action: false,
    },
    FILE_PERMISSION_ERROR: {
      root_cause: "A local file operation was denied by the operating system.",
      recommended_action: "Return the permission evidence to Codex; do not classify it as a component failure.",
      can_auto_fix: true,
      need_user_action: false,
    },
    CHECKPOINT_FAILURE: {
      root_cause: "The current continuation checkpoint could not be read or validated.",
      recommended_action: "Restore the latest valid durable checkpoint without replaying completed tools.",
      can_auto_fix: true,
      need_user_action: false,
    },
    UNKNOWN_ERROR: {
      root_cause: "The failure does not match a supported deterministic classification.",
      recommended_action: "Pause the Mission and inspect the generated ERROR_REPORT.",
      can_auto_fix: false,
      need_user_action: true,
    },
  };
  return { ...values[report.error_type] };
}

function componentFor(errorType: MissionErrorType): string {
  if (errorType === "MODEL_CAPACITY_ERROR" || errorType === "MODEL_AUTH_ERROR") return "model";
  if (errorType === "NETWORK_ERROR") return "transport";
  if (errorType === "TIMEOUT_ERROR") return "browser-turn";
  if (errorType === "TOOL_EXECUTION_ERROR") return "tool";
  if (errorType === "FILE_PERMISSION_ERROR") return "filesystem";
  if (errorType === "CHECKPOINT_FAILURE") return "checkpoint";
  return "mission-runtime";
}

function alternateModels(model: string): string[] {
  const ordered = ["chatgpt-web/medium", "chatgpt-web/light"];
  return ordered.filter(candidate => candidate !== model);
}

function capacityMessage(impact: string, alternatives: string[]): string {
  const suggestion = alternatives.length > 0
    ? `可切换到 ${alternatives.join(" 或 ")}，或稍后重试当前模型。`
    : "请稍后重试当前模型。";
  return ["任务已暂停", "", "原因：", "模型容量不足", "", "影响：", impact, "", "建议：", suggestion].join("\n");
}

/**
 * Deterministic failure detector. It never asks a model to interpret errors and never chooses a
 * technical implementation strategy. It only records bounded reliability policy and state.
 */
export class MissionFailureDiagnosticController {
  constructor(readonly recovery: PostToolRecoveryCoordinator,
    readonly clock: () => string = () => new Date().toISOString()) {}

  capture(input: { taskId: string; missionId: string; error: unknown; errorMessage: string;
    model: string; lastState: string }): MissionFailureDiagnosticCapture {
    const repository = this.recovery.repository;
    const mission = this.recovery.ensureMissionLease(input.missionId);
    if (!mission) throw new Error(`Mission not found for failure report: ${input.missionId}`);
    const errorType = classifyMissionError(input.error);
    const retryCount = repository.listRecoveryEvents(input.missionId).filter(event => {
      if (event.eventType !== "ERROR_REPORT_GENERATED" || !event.plan || typeof event.plan !== "object") return false;
      const stored = (event.plan as Record<string, unknown>).ERROR_REPORT;
      return stored && typeof stored === "object"
        && (stored as Record<string, unknown>).error_type === errorType;
    }).length;
    const report: MissionErrorReport = {
      timestamp: this.clock(),
      task_id: input.taskId,
      mission_id: input.missionId,
      component: componentFor(errorType),
      error_type: errorType,
      error_message: input.errorMessage,
      model: input.model,
      retry_count: retryCount,
      last_state: input.lastState,
    };
    const capture: MissionFailureDiagnosticCapture = {
      ERROR_REPORT: report,
      detector: failureDetectorAgent(report),
      policy: recoveryPolicyForErrorType(errorType),
    };
    const currentStepId = mission.currentStepId;
    const step = currentStepId
      ? repository.listSteps(mission.id).find(candidate => candidate.id === currentStepId)
      : undefined;
    const attempt = step?.currentAttemptId
      ? repository.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)
      : repository.listAttempts(mission.id).at(-1);
    repository.recordRecoveryEvent(mission.id, mission.fencingToken, "ERROR_REPORT_GENERATED", capture, {
      ...(step ? { stepId: step.id } : {}), ...(attempt ? { attemptId: attempt.id } : {}),
    });
    return capture;
  }

  handleModelCapacity(input: { taskId: string; missionId: string; error: unknown; errorMessage: string;
    model: string; lastState: string }): ModelCapacityHandlingResult {
    const repository = this.recovery.repository;
    this.recovery.failSafeInFlightOperations(input.missionId);
    const captured = this.capture(input);
    if (captured.ERROR_REPORT.error_type !== "MODEL_CAPACITY_ERROR") {
      throw new Error("Model capacity handler received a non-capacity failure");
    }
    let mission = this.recovery.ensureMissionLease(input.missionId);
    if (!mission) throw new Error(`Mission not found for capacity handling: ${input.missionId}`);
    const currentStepId = mission.currentStepId;
    const step = currentStepId
      ? repository.listSteps(mission.id).find(candidate => candidate.id === currentStepId)
      : undefined;
    const attempt = step?.currentAttemptId
      ? repository.listAttempts(mission.id).find(candidate => candidate.id === step.currentAttemptId)
      : repository.listAttempts(mission.id).at(-1);
    if (attempt && ["STARTED", "ACTIVE"].includes(attempt.status)) {
      repository.markAttemptFailure(attempt.id, "FAILED_RECOVERABLE", mission.fencingToken, {
        failureClass: "EXTERNAL_MODEL_CAPACITY",
        failureCode: "model_capacity_error",
        failureSummary: input.errorMessage,
      });
    }
    const operations = repository.listOperations(mission.id);
    const completedOperationIds = operations.filter(operation => operation.status === "COMPLETED")
      .map(operation => operation.id);
    repository.recordRecoveryEvent(mission.id, mission.fencingToken, "MISSION_FAILURE_CHECKPOINT_SAVED", {
      ERROR_REPORT: captured.ERROR_REPORT,
      completedOperationIds,
      duplicateToolExecutionAllowed: false,
      nextState: "WAITING_USER",
    }, { ...(step ? { stepId: step.id } : {}), ...(attempt ? { attemptId: attempt.id } : {}) });
    if (step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
      repository.transitionStep(step.id, "WAITING_USER", mission.fencingToken);
    }
    mission = repository.getMission(mission.id)!;
    if (["PLANNING", "RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
      mission = repository.transitionMission(mission.id, "WAITING_USER", mission.fencingToken);
    }
    repository.recordRecoveryEvent(mission.id, mission.fencingToken, "MODEL_CAPACITY_WAITING_USER", {
      ERROR_REPORT: captured.ERROR_REPORT,
      retryLimit: 0,
      automaticRetryScheduled: false,
      alternateModels: alternateModels(input.model),
    }, { ...(step ? { stepId: step.id } : {}), ...(attempt ? { attemptId: attempt.id } : {}) });
    const impact = operations.length === 0
      ? "未派发新的工具操作；本次故障处理没有修改用户文件。"
      : "已完成操作和检查点均已保存；系统不会自动重复执行工具。";
    const alternatives = alternateModels(input.model);
    return { ...captured, checkpointSaved: true, alternateModels: alternatives,
      userMessage: capacityMessage(impact, alternatives) };
  }
}

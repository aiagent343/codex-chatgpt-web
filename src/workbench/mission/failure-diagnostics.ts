import type { PostToolRecoveryCoordinator } from "./post-tool-recovery";
import { backendModelIdForChatGptWebRoute, CHATGPT_WEB_MODEL_ROUTES } from "../../chatgpt-web-models";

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
  provider: string;
  component: string;
  error_type: MissionErrorType;
  error_message: string;
  model: string;
  retry_count: number;
  last_state: string;
}

export interface NormalizedModelProviderFailure {
  provider: string;
  model: string;
  code: string;
  message: string;
}

export class ModelProviderFailureError extends Error implements NormalizedModelProviderFailure {
  readonly provider: string;
  readonly model: string;
  readonly code: string;

  constructor(failure: NormalizedModelProviderFailure) {
    super(failure.message);
    this.name = "ModelProviderFailureError";
    this.provider = failure.provider;
    this.model = failure.model;
    this.code = failure.code;
  }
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

const MESSAGE_KEYS = ["message", "error_message", "errorMessage", "detail"] as const;
const CODE_KEYS = ["code", "error_type", "errorType", "failure_code", "failureCode", "codex_error_info", "type"] as const;
const NESTED_KEYS = ["error", "cause", "details", "failure"] as const;
// Match the explicit Browser auth boundary already used by phase4-recovery.
// Codex can wrap this rejection in a transport error with codex_error_info="other".
const BROWSER_AUTH_FAILURE = /chatgpt_auth_session_invalid|chatgpt_authentication_required|ChatGPT authentication is required|Temporary Chat page is signed out|AUTH_SESSION_INVALID/i;
const PRE_DISPATCH_FAILURE_CODE = /\bnative_tool_relay_pre_dispatch_(?:rejected|validator_rejected|validator_unavailable)\b/i;
// Older App Server streams lost the structured Provider code but retained this exact message.
const LEGACY_SYNTAX_REJECTION = /ChatGPT native tool relay repeatedly produced invalid PowerShell after \d+ completed attempts; no tool was dispatched/i;

/** Reduces heterogeneous Codex/Provider error shapes to one reliability boundary. */
export function normalizeModelProviderFailure(error: unknown, fallback: {
  provider?: string; model?: string; message?: string;
} = {}): ModelProviderFailureError {
  if (error instanceof ModelProviderFailureError) return error;
  const messages: string[] = [];
  const codes: string[] = [];
  const providers: string[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): void => {
    if (typeof value === "string") {
      if (value.trim()) {
        messages.push(value.trim());
        if (/^(?:external_model_capacity|server_overloaded|model[_ -]?capacity)$/i.test(value.trim())) {
          codes.push(value.trim());
        }
      }
      return;
    }
    if (!value || typeof value !== "object" || depth > 3 || seen.has(value)) return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of MESSAGE_KEYS) {
      if (typeof record[key] === "string" && record[key].trim()) messages.push(record[key].trim());
    }
    for (const key of CODE_KEYS) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim() && candidate.toLowerCase() !== "error") {
        codes.push(candidate.trim());
      }
    }
    for (const key of ["provider", "model_provider", "modelProvider"] as const) {
      if (typeof record[key] === "string" && record[key].trim()) providers.push(record[key].trim());
    }
    for (const key of NESTED_KEYS) visit(record[key], depth + 1);
  };
  visit(error, 0);
  const capacityMessage = messages.find(message => /selected model is at capacity/i.test(message));
  const capacityCode = codes.find(code => /external_model_capacity|model[_ -]?capacity/i.test(code));
  const overloadedCode = codes.find(code => /server_overloaded/i.test(code));
  const authMessage = messages.find(message => BROWSER_AUTH_FAILURE.test(message));
  const authCode = codes.find(code => BROWSER_AUTH_FAILURE.test(code));
  const preDispatchCode = [...codes, ...messages].map(value => value.match(PRE_DISPATCH_FAILURE_CODE)?.[0]?.toLowerCase())
    .find(Boolean) ?? (messages.some(value => LEGACY_SYNTAX_REJECTION.test(value)) ? "native_tool_relay_pre_dispatch_rejected" : undefined);
  const message = capacityMessage ?? authMessage ?? messages[0] ?? fallback.message ?? String(error ?? "Model Provider failed");
  const code = capacityCode ?? (capacityMessage && overloadedCode ? "external_model_capacity" : undefined)
    ?? authCode ?? (authMessage ? "chatgpt_authentication_required" : undefined)
    ?? preDispatchCode
    ?? codes[0] ?? (/selected model is at capacity/i.test(message) ? "external_model_capacity" : "model_provider_error");
  return new ModelProviderFailureError({
    provider: providers[0] ?? fallback.provider ?? "browser_chatgpt",
    model: fallback.model ?? "unknown",
    code,
    message,
  });
}

export function classifyMissionError(error: unknown): MissionErrorType {
  const { code, message } = normalizeModelProviderFailure(error);
  const text = `${code} ${message}`;
  if (PRE_DISPATCH_FAILURE_CODE.test(text) || /PowerShell (?:pre-dispatch validation|syntax validation).*(?:timed out|unavailable)/i.test(text)) {
    return "TOOL_EXECUTION_ERROR";
  }
  if (/selected model is at capacity|external_model_capacity|server_overloaded|model[_ -]?(?:at[_ -]?)?capacity|capacity limit/i.test(text)) {
    return "MODEL_CAPACITY_ERROR";
  }
  if (BROWSER_AUTH_FAILURE.test(text)
    || /chatgpt_browser_not_ready|manual auth(?:entication)? (?:required|not confirmed)|browser ChatGPT is not ready|auth(?:entication)? (?:failed|expired)|login (?:is )?expired|sign in to ChatGPT|\b(?:401|unauthorized)\b/i.test(text)) {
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
  let backendModelId: string;
  try { backendModelId = backendModelIdForChatGptWebRoute(model); } catch { return []; }
  return CHATGPT_WEB_MODEL_ROUTES
    .filter(candidate => candidate.slug !== model && candidate.backendModelId !== backendModelId)
    .map(candidate => candidate.slug);
}

function capacityModelName(model: string): string {
  const route = CHATGPT_WEB_MODEL_ROUTES.find(candidate => candidate.slug === model);
  if (route?.backendModelId === "gpt-5.5") return "GPT-5.5";
  const labels: Record<string, string> = {
    light: "Instant", medium: "Medium", high: "High", "extra-high": "Extra High", pro: "Pro",
  };
  const effort = labels[model.split("/").at(-1) ?? ""] ?? model;
  return `GPT-5.6 Sol ${effort}`;
}

function capacityMessage(model: string, impact: string, alternatives: string[]): string {
  const suggestion = alternatives.length > 0
    ? `可切换到 ${alternatives.join(" 或 ")}，或稍后重试当前模型。`
    : "请稍后重试当前模型。";
  return ["任务失败", "", "原因：", "当前模型容量不足", "", "模型：", capacityModelName(model), "", "影响：", impact,
    "", "建议：", suggestion].join("\n");
}

/**
 * Deterministic failure detector. It never asks a model to interpret errors and never chooses a
 * technical implementation strategy. It only records bounded reliability policy and state.
 */
export class MissionFailureDiagnosticController {
  constructor(readonly recovery: PostToolRecoveryCoordinator,
    readonly clock: () => string = () => new Date().toISOString()) {}

  capture(input: { taskId: string; missionId: string; error: unknown; errorMessage: string;
    model: string; provider?: string; lastState: string }): MissionFailureDiagnosticCapture {
    const repository = this.recovery.repository;
    const mission = this.recovery.ensureMissionLease(input.missionId);
    if (!mission) throw new Error(`Mission not found for failure report: ${input.missionId}`);
    const normalized = normalizeModelProviderFailure(input.error, {
      provider: input.provider, model: input.model, message: input.errorMessage,
    });
    const errorType = classifyMissionError(normalized);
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
      provider: normalized.provider,
      component: componentFor(errorType),
      error_type: errorType,
      error_message: normalized.message,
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
    model: string; provider?: string; lastState: string }): ModelCapacityHandlingResult {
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
        failureSummary: captured.ERROR_REPORT.error_message,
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
      ? "未修改任何文件。"
      : "已完成操作和检查点均已保存；系统不会自动重复执行工具。";
    const alternatives = alternateModels(input.model);
    return { ...captured, checkpointSaved: true, alternateModels: alternatives,
      userMessage: capacityMessage(input.model, impact, alternatives) };
  }
}

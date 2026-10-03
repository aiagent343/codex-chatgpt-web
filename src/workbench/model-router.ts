import { createHash } from "node:crypto";
import { backendModelIdForChatGptWebRoute, CHATGPT_WEB_MODEL_ROUTES,
  codexEffortForChatGptWebModel } from "../chatgpt-web-models";
import type { MissionFailureDiagnosticCapture, MissionFailureDiagnosticController } from "./mission/failure-diagnostics";
import type { MissionContext, PostToolRecoveryCoordinator } from "./mission/post-tool-recovery";

export const MODEL_FALLBACK_MAX_ATTEMPTS = 3;
export const MODEL_CAPACITY_RETRY_DELAYS_MS = [60_000, 300_000, 900_000] as const;

/** Ordered route candidates. A route is eligible only when its backendModelId identifies a
 * genuinely different Browser model; effort variants inside one capacity pool are skipped. */
export const MODEL_FALLBACK_POLICY = [
  "chatgpt-web/pro",
  "chatgpt-web/extra-high",
  "chatgpt-web/high",
  "chatgpt-web/medium",
  "chatgpt-web/light",
  "chatgpt-web/gpt-5.5",
] as const;

const ENABLED_MODELS = new Set(CHATGPT_WEB_MODEL_ROUTES.map(route => route.slug));

export type AdaptiveTaskClass = "SIMPLE_DETERMINISTIC_READ" | "ORDINARY_SAFE" | "COMPLEX_OR_HIGH_RISK";

export interface AdaptiveTaskFeatures {
  promptChars: number;
  estimatedSteps: number;
  estimatedTools: number;
  codeChange: boolean;
  longContext: boolean;
  recoveryOrCompaction: boolean;
  ambiguous: boolean;
  highImpact: boolean;
  readOnly: boolean;
  deterministicOracle: boolean;
  dependentSteps: boolean;
  taskClass: AdaptiveTaskClass;
  priorComparableMissions: number;
  priorComparableFailures: number;
  priorFalseSuccesses: number;
}

export interface AdaptiveModelRoutingDecision {
  schemaVersion: 1;
  requestedModel: string;
  selectedModel: "chatgpt-web/light" | "chatgpt-web/medium" | "chatgpt-web/high" | "chatgpt-web/gpt-5.5";
  reasoningEffort: "low" | "medium" | "high";
  verifierModel: "chatgpt-web/high";
  taskFeatures: AdaptiveTaskFeatures;
  routingReason: string;
  escalationCount: number;
}

export interface AdaptiveRoutingHistory {
  comparableMissions: number;
  comparableFailures: number;
  falseSuccesses: number;
}

function occurrences(value: string, pattern: RegExp): number {
  return [...value.matchAll(pattern)].length;
}

/**
 * Conservative, deterministic task classification.  This is a control-plane decision only:
 * Codex remains the sole semantic Agent and the Browser Provider still only transports model I/O.
 */
export function classifyAdaptiveTask(prompt: string, history: AdaptiveRoutingHistory = {
  comparableMissions: 0, comparableFailures: 0, falseSuccesses: 0,
}): AdaptiveTaskFeatures {
  const compact = prompt.replace(/\s+/g, " ").trim();
  const promptChars = prompt.length;
  const codeChange = /(?:修改|修复|重构|实现|新增|删除|编辑|写入|创建|安装|打包|构建|提交)|\b(?:deploy|implement|fix|repair|refactor|modify|patch|correct|edit|write|create|delete|install|package|build|commit)\b/i.test(compact);
  const recoveryOrCompaction = /(?:恢复|重试|检查点|压缩|长上下文|中断|崩溃|recovery|retry|checkpoint|compact|long context|crash)/i.test(compact);
  const highImpact = /(?:真实账户|生产|远程服务器|交易|资金|密钥|密码|认证|授权|安全|不可逆|部署|release|production|remote server|account|trade|fund|credential|password|auth|security|irreversible)/i.test(compact);
  const ambiguous = /(?:自行判断|看情况|尽可能|适当|大概|可能|分析并决定|自行选择|as appropriate|use judgment|maybe|possibly|analy[sz]e and decide)/i.test(compact);
  const readOnly = /(?:只读|读取|检查|查看|列出|统计|比较|汇总|read[- ]?only|inspect|read|list|count|compare|summari[sz]e)/i.test(compact)
    && !codeChange;
  const deterministicOracle = /(?:已知答案|精确答案|逐项一致|完全一致|哈希|sha-?256|marker|fixture|oracle|exact answer|expected output|ZLP_[A-Z0-9_]+)/i.test(prompt);
  const longContext = promptChars >= 8_000 || occurrences(prompt, /\r?\n/g) >= 80;
  const explicitSteps = occurrences(prompt, /(?:^|\r?\n)\s*(?:\d+[.)、]|[-*])\s+/gm);
  const sequencing = occurrences(compact, /(?:然后|随后|之后|再|依次|同时|最后|then|after|next|finally)/gi);
  const estimatedSteps = Math.max(1, Math.min(20, explicitSteps || sequencing + 1));
  const estimatedTools = Math.max(1, Math.min(20, occurrences(compact,
    /(?:读取|检查|查看|搜索|列出|统计|比较|运行|测试|构建|写入|创建|修改|read|inspect|search|list|count|compare|run|test|build|write|create|edit)/gi)));
  const dependentSteps = estimatedSteps >= 3 || sequencing >= 2;
  const historyUnsafe = history.falseSuccesses > 0 || (history.comparableMissions >= 3
    && history.comparableFailures / history.comparableMissions > 0.2);
  const taskClass: AdaptiveTaskClass = historyUnsafe || codeChange || longContext || recoveryOrCompaction
    || highImpact || ambiguous || dependentSteps || estimatedTools > 4
    ? "COMPLEX_OR_HIGH_RISK"
    : readOnly && deterministicOracle && estimatedTools <= 2 && estimatedSteps <= 2
      ? "SIMPLE_DETERMINISTIC_READ"
      : "ORDINARY_SAFE";
  return { promptChars, estimatedSteps, estimatedTools, codeChange, longContext, recoveryOrCompaction,
    ambiguous, highImpact, readOnly, deterministicOracle, dependentSteps, taskClass,
    priorComparableMissions: history.comparableMissions, priorComparableFailures: history.comparableFailures,
    priorFalseSuccesses: history.falseSuccesses };
}

export function routeAdaptiveMission(input: { prompt: string; requestedModel: string;
  history?: AdaptiveRoutingHistory }): AdaptiveModelRoutingDecision {
  const taskFeatures = classifyAdaptiveTask(input.prompt, input.history);
  const explicitlyHigh = input.requestedModel === "chatgpt-web/high"
    || input.requestedModel === "chatgpt-web/extra-high" || input.requestedModel === "chatgpt-web/pro";
  const distinctFallbackRequested = input.requestedModel === "chatgpt-web/gpt-5.5";
  const selectedModel = distinctFallbackRequested ? "chatgpt-web/gpt-5.5"
    : explicitlyHigh || taskFeatures.taskClass === "COMPLEX_OR_HIGH_RISK" ? "chatgpt-web/high"
    : taskFeatures.taskClass === "SIMPLE_DETERMINISTIC_READ" ? "chatgpt-web/light" : "chatgpt-web/medium";
  const reasoningEffort = selectedModel === "chatgpt-web/light" ? "low"
    : selectedModel === "chatgpt-web/medium" || selectedModel === "chatgpt-web/gpt-5.5" ? "medium" : "high";
  const routingReason = distinctFallbackRequested ? "explicit_distinct_capacity_route_preserved"
    : explicitlyHigh ? "explicit_high_route_preserved"
    : taskFeatures.priorFalseSuccesses > 0 ? "comparable_false_success_forces_high"
      : taskFeatures.taskClass === "SIMPLE_DETERMINISTIC_READ" ? "bounded_read_only_task_with_deterministic_oracle"
        : taskFeatures.taskClass === "ORDINARY_SAFE" ? "ordinary_safe_task_requires_medium"
          : "complex_ambiguous_or_high_impact_task_requires_high";
  return { schemaVersion: 1, requestedModel: input.requestedModel, selectedModel, reasoningEffort,
    verifierModel: "chatgpt-web/high", taskFeatures, routingReason, escalationCount: 0 };
}

export function nextCorrectnessEscalation(model: string): "chatgpt-web/medium" | "chatgpt-web/high" | null {
  if (model === "chatgpt-web/light") return "chatgpt-web/medium";
  if (model === "chatgpt-web/medium") return "chatgpt-web/high";
  return null;
}

interface ModelFallbackHistoryEntry {
  fromModel: string;
  toModel: string;
  fallbackAttempt: number;
}

interface ModelCapacityRetryHistoryEntry {
  model: string;
  retryAttempt: number;
  retryAfterMs: number;
}

export type ModelFallbackDecision =
  | { action: "FALLBACK"; context: MissionContext; diagnostic: MissionFailureDiagnosticCapture;
    fromModel: string; toModel: string; toEffort: string; fallbackAttempt: number; maxFallbackAttempts: number;
    threadId: string | null; prompt: string; completedOperationIds: string[] }
  | { action: "RETRY_AFTER_COOLDOWN"; context: MissionContext; diagnostic: MissionFailureDiagnosticCapture;
    model: string; backendModelId: string; retryAttempt: number; maxRetryAttempts: number; retryAfterMs: number;
    retryAt: string; threadId: string | null; prompt: string; completedOperationIds: string[] }
  | { action: "WAITING_USER"; reason: "FALLBACK_EXHAUSTED" | "UNSUPPORTED_MODEL" | "UNSAFE_OPERATION"
    | "MISSION_UNAVAILABLE" | "THREAD_UNAVAILABLE"; fallbackAttempt: number; attemptedModels: string[] };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fallbackHistory(recovery: PostToolRecoveryCoordinator, missionId: string): ModelFallbackHistoryEntry[] {
  return recovery.repository.listRecoveryEvents(missionId).flatMap(event => {
    if (event.eventType !== "MODEL_FALLBACK_STARTED" || !event.plan
      || typeof event.plan !== "object" || Array.isArray(event.plan)) return [];
    const plan = event.plan as Record<string, unknown>;
    if (typeof plan.fromModel !== "string" || typeof plan.toModel !== "string"
      || typeof plan.fallbackAttempt !== "number") return [];
    return [{ fromModel: plan.fromModel, toModel: plan.toModel, fallbackAttempt: plan.fallbackAttempt }];
  });
}

function capacityRetryHistory(recovery: PostToolRecoveryCoordinator, missionId: string): ModelCapacityRetryHistoryEntry[] {
  return recovery.repository.listRecoveryEvents(missionId).flatMap(event => {
    if (event.eventType !== "MODEL_CAPACITY_COOLDOWN_STARTED" || !event.plan
      || typeof event.plan !== "object" || Array.isArray(event.plan)) return [];
    const plan = event.plan as Record<string, unknown>;
    if (typeof plan.model !== "string" || typeof plan.retryAttempt !== "number"
      || typeof plan.retryAfterMs !== "number") return [];
    return [{ model: plan.model, retryAttempt: plan.retryAttempt, retryAfterMs: plan.retryAfterMs }];
  });
}

export function nextCapacityFallbackModel(currentModel: string, attemptedModels: readonly string[] = []): string | null {
  const currentIndex = MODEL_FALLBACK_POLICY.indexOf(currentModel as typeof MODEL_FALLBACK_POLICY[number]);
  if (currentIndex < 0) return null;
  const attempted = new Set(attemptedModels);
  const currentBackendModelId = backendModelIdForChatGptWebRoute(currentModel);
  for (const candidate of MODEL_FALLBACK_POLICY.slice(currentIndex + 1)) {
    if (ENABLED_MODELS.has(candidate) && !attempted.has(candidate)
      && backendModelIdForChatGptWebRoute(candidate) !== currentBackendModelId) return candidate;
  }
  return null;
}

function unsafeOperationPresent(recovery: PostToolRecoveryCoordinator, missionId: string): boolean {
  return recovery.repository.listOperations(missionId).some(operation => {
    if (operation.status === "UNKNOWN") return true;
    if (operation.status !== "DISPATCHING" && operation.status !== "DISPATCHED") return false;
    return operation.safetyClass !== "READ_ONLY" && operation.safetyClass !== "IDEMPOTENT";
  });
}

function fallbackPrompt(input: { missionGoal: string; fromModel: string; toModel: string;
  fallbackAttempt: number; completedOperationIds: string[]; threadId: string | null }): string {
  const structural = [
    "Continue the same Mission after the selected Browser ChatGPT model route reported a capacity error.",
    "The Runtime changed only the model route. The native Codex thread remains the sole semantic task context.",
    "Continue the original user task from native thread history and the authoritative durable Tool Results.",
    "Do not physically re-execute an already completed operation; the Operation Ledger remains authoritative.",
    `<model_fallback_checkpoint>${JSON.stringify({ schemaVersion: 1, fromModel: input.fromModel,
      toModel: input.toModel, fallbackAttempt: input.fallbackAttempt,
      completedOperationIds: input.completedOperationIds, duplicateToolExecutionAllowed: false })}</model_fallback_checkpoint>`,
  ];
  if (!input.threadId) {
    structural.splice(2, 1,
      "The capacity failure happened before a Codex thread was available. Start the preserved original user task below.",
      `<preserved_user_goal>${input.missionGoal}</preserved_user_goal>`);
  }
  return structural.join("\n");
}

function capacityRetryPrompt(input: { missionGoal: string; model: string; backendModelId: string;
  retryAttempt: number; completedOperationIds: string[]; threadId: string | null }): string {
  const structural = [
    "Continue the same Mission after a bounded model-capacity cooldown.",
    `The Browser model remains ${input.backendModelId}; no effort-only route was misrepresented as a different model.`,
    "The native Codex thread remains the sole semantic task context.",
    "Continue the original user task from native thread history and the authoritative durable Tool Results.",
    "Do not physically re-execute an already completed operation; the Operation Ledger remains authoritative.",
    `<model_capacity_retry_checkpoint>${JSON.stringify({ schemaVersion: 1, model: input.model,
      backendModelId: input.backendModelId, retryAttempt: input.retryAttempt,
      completedOperationIds: input.completedOperationIds,
      duplicateToolExecutionAllowed: false })}</model_capacity_retry_checkpoint>`,
  ];
  if (!input.threadId) {
    structural.splice(3, 1,
      "The capacity failure happened before a Codex thread was available. Start the preserved original user task below.",
      `<preserved_user_goal>${input.missionGoal}</preserved_user_goal>`);
  }
  return structural.join("\n");
}

/** Reliability-only model router. It never reads Tool Result semantics or generates a task plan. */
export class ModelRouter {
  constructor(readonly recovery: PostToolRecoveryCoordinator,
    readonly diagnostics: MissionFailureDiagnosticController) {}

  routeCapacity(input: { taskId: string; missionId: string; currentModel: string; error: unknown;
    errorMessage: string; provider?: string; lastState: string }): ModelFallbackDecision {
    const history = fallbackHistory(this.recovery, input.missionId);
    const retries = capacityRetryHistory(this.recovery, input.missionId);
    const fallbackAttempt = history.length + 1;
    const retryAttempt = retries.length + 1;
    const attemptedModels = [input.currentModel, ...history.flatMap(value => [value.fromModel, value.toModel])];
    if (!ENABLED_MODELS.has(input.currentModel)) {
      return { action: "WAITING_USER", reason: "UNSUPPORTED_MODEL", fallbackAttempt, attemptedModels };
    }
    let mission = this.recovery.ensureMissionLease(input.missionId);
    if (!mission || !mission.currentStepId
      || !["PLANNING", "RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
      return { action: "WAITING_USER", reason: "MISSION_UNAVAILABLE", fallbackAttempt, attemptedModels };
    }
    this.recovery.failSafeInFlightOperations(mission.id);
    if (unsafeOperationPresent(this.recovery, mission.id)) {
      return { action: "WAITING_USER", reason: "UNSAFE_OPERATION", fallbackAttempt, attemptedModels };
    }
    const toModel = history.length < MODEL_FALLBACK_MAX_ATTEMPTS
      ? nextCapacityFallbackModel(input.currentModel, attemptedModels) : null;
    if (!toModel && retryAttempt > MODEL_CAPACITY_RETRY_DELAYS_MS.length) {
      return { action: "WAITING_USER", reason: "FALLBACK_EXHAUSTED", fallbackAttempt, attemptedModels };
    }
    const repository = this.recovery.repository;
    let step = repository.listSteps(mission.id).find(candidate => candidate.id === mission!.currentStepId);
    if (!step || !["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
      return { action: "WAITING_USER", reason: "MISSION_UNAVAILABLE", fallbackAttempt, attemptedModels };
    }
    const attempts = repository.listAttempts(mission.id);
    const previousAttempt = attempts.find(candidate => candidate.id === step!.currentAttemptId) ?? attempts.at(-1);
    const threadId = [...attempts].reverse().find(candidate => Boolean(candidate.codexThreadId))?.codexThreadId ?? null;
    const operations = repository.listOperations(mission.id);
    if (!threadId && operations.length > 0) {
      return { action: "WAITING_USER", reason: "THREAD_UNAVAILABLE", fallbackAttempt, attemptedModels };
    }
    const diagnostic = this.diagnostics.capture({
      taskId: input.taskId, missionId: mission.id, error: input.error, errorMessage: input.errorMessage,
      provider: input.provider, model: input.currentModel, lastState: input.lastState,
    });
    if (previousAttempt && ["STARTED", "ACTIVE"].includes(previousAttempt.status)) {
      repository.markAttemptFailure(previousAttempt.id, "FAILED_RECOVERABLE", mission.fencingToken, {
        failureClass: "EXTERNAL_MODEL_CAPACITY", failureCode: "model_capacity_error",
        failureSummary: diagnostic.ERROR_REPORT.error_message,
      });
    }
    if (step.status === "RECOVERING") repository.transitionStep(step.id, "RUNNING", mission.fencingToken);
    mission = repository.getMission(mission.id)!;
    if (mission.status === "RECOVERING") mission = repository.transitionMission(mission.id, "RUNNING", mission.fencingToken);
    step = repository.listSteps(mission.id).find(candidate => candidate.id === step!.id)!;
    const nextAttempt = repository.createAttempt({ missionId: mission.id, stepId: step.id,
      component: toModel ? "model-fallback" : "model-capacity-cooldown",
      ...(previousAttempt ? { recoveryFromAttemptId: previousAttempt.id } : {}) }, mission.fencingToken);
    repository.transitionAttempt(nextAttempt.id, "STARTED", mission.fencingToken);
    let activeAttempt = repository.transitionAttempt(nextAttempt.id, "ACTIVE", mission.fencingToken);
    if (threadId) activeAttempt = repository.bindAttemptRuntime(activeAttempt.id, mission.fencingToken, { codexThreadId: threadId });
    const completedOperationIds = operations.filter(operation => operation.status === "COMPLETED").map(operation => operation.id);
    if (!toModel) {
      const retryAfterMs = MODEL_CAPACITY_RETRY_DELAYS_MS[retryAttempt - 1]!;
      const retryAt = new Date(Date.now() + retryAfterMs).toISOString();
      const backendModelId = backendModelIdForChatGptWebRoute(input.currentModel);
      repository.recordRecoveryEvent(mission.id, mission.fencingToken, "MODEL_CAPACITY_COOLDOWN_CHECKPOINT_SAVED", {
        ERROR_REPORT: diagnostic.ERROR_REPORT,
        missionGoalSha256: sha256(mission.goal),
        model: input.currentModel,
        backendModelId,
        retryAttempt,
        maxRetryAttempts: MODEL_CAPACITY_RETRY_DELAYS_MS.length,
        retryAfterMs,
        retryAt,
        codexThreadId: threadId,
        completedOperationIds,
        sameBackendModel: true,
        duplicateToolExecutionAllowed: false,
      }, { stepId: step.id, attemptId: activeAttempt.id });
      repository.recordRecoveryEvent(mission.id, mission.fencingToken, "MODEL_CAPACITY_COOLDOWN_STARTED", {
        model: input.currentModel,
        backendModelId,
        retryAttempt,
        maxRetryAttempts: MODEL_CAPACITY_RETRY_DELAYS_MS.length,
        retryAfterMs,
        retryAt,
        sameCodexThread: Boolean(threadId),
        automaticRetryScheduled: true,
        trueModelFallbackAvailable: false,
        duplicateToolExecutionAllowed: false,
      }, { stepId: step.id, attemptId: activeAttempt.id });
      return {
        action: "RETRY_AFTER_COOLDOWN",
        context: { mission: repository.getMission(mission.id)!, step: repository.listSteps(mission.id)
          .find(candidate => candidate.id === step!.id)!, attempt: activeAttempt },
        diagnostic,
        model: input.currentModel,
        backendModelId,
        retryAttempt,
        maxRetryAttempts: MODEL_CAPACITY_RETRY_DELAYS_MS.length,
        retryAfterMs,
        retryAt,
        threadId,
        completedOperationIds,
        prompt: capacityRetryPrompt({ missionGoal: mission.goal, model: input.currentModel, backendModelId,
          retryAttempt, completedOperationIds, threadId }),
      };
    }
    repository.recordRecoveryEvent(mission.id, mission.fencingToken, "MODEL_FALLBACK_CHECKPOINT_SAVED", {
      ERROR_REPORT: diagnostic.ERROR_REPORT,
      missionGoalSha256: sha256(mission.goal),
      fromModel: input.currentModel,
      toModel,
      fallbackAttempt,
      maxFallbackAttempts: MODEL_FALLBACK_MAX_ATTEMPTS,
      codexThreadId: threadId,
      completedOperationIds,
      duplicateToolExecutionAllowed: false,
    }, { stepId: step.id, attemptId: activeAttempt.id });
    repository.recordRecoveryEvent(mission.id, mission.fencingToken, "MODEL_FALLBACK_STARTED", {
      fromModel: input.currentModel,
      toModel,
      fallbackAttempt,
      maxFallbackAttempts: MODEL_FALLBACK_MAX_ATTEMPTS,
      sameCodexThread: Boolean(threadId),
      automaticRetryScheduled: true,
      duplicateToolExecutionAllowed: false,
    }, { stepId: step.id, attemptId: activeAttempt.id });
    return {
      action: "FALLBACK",
      context: { mission: repository.getMission(mission.id)!, step: repository.listSteps(mission.id)
        .find(candidate => candidate.id === step!.id)!, attempt: activeAttempt },
      diagnostic,
      fromModel: input.currentModel,
      toModel,
      toEffort: codexEffortForChatGptWebModel(toModel),
      fallbackAttempt,
      maxFallbackAttempts: MODEL_FALLBACK_MAX_ATTEMPTS,
      threadId,
      completedOperationIds,
      prompt: fallbackPrompt({ missionGoal: mission.goal, fromModel: input.currentModel, toModel,
        fallbackAttempt, completedOperationIds, threadId }),
    };
  }
}

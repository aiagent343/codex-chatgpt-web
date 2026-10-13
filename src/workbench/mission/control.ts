import type { MissionRepository } from "./repository";
import type {
  MissionAcceptanceProgress,
  MissionControlRecord,
  MissionPublicState,
  MissionRecord,
  MissionResumePhase,
  MissionUiStatus,
} from "./types";
import { missionOperationTrustedForVerification } from "./tool-evidence";
import { redactWorkbenchText } from "../logging";

function latest<T extends { createdAt?: string | null; lastProgressAt?: string | null }>(values: T[]): string | null {
  const timestamps = values.flatMap(value => [value.createdAt, value.lastProgressAt])
    .filter((value): value is string => typeof value === "string");
  return timestamps.sort().at(-1) ?? null;
}

function currentPhase(repository: MissionRepository, mission: MissionRecord): MissionResumePhase {
  if (mission.status === "VERIFYING") return "VERIFYING";
  if (mission.status === "RECOVERING") return "RECOVERING";
  const attempt = repository.listAttempts(mission.id).at(-1);
  return attempt?.component === "verify-gap-repair" ? "REPAIRING" : "RUNNING";
}

export function missionResumePhase(repository: MissionRepository, mission: MissionRecord): MissionResumePhase {
  return currentPhase(repository, mission);
}

export function missionUiStatus(repository: MissionRepository, mission: MissionRecord,
  control = repository.getMissionControl(mission.id)): MissionUiStatus {
  if (control?.paused) return "PAUSED";
  if (mission.status === "RECOVERING") return "RECOVERING";
  if (mission.status === "VERIFYING") return "VERIFYING";
  if (mission.status === "WAITING_USER") return "WAITING_USER";
  if (mission.status === "COMPLETED") return "COMPLETED";
  if (mission.status === "CANCELLED") return "CANCELLED";
  if (mission.status === "FAILED_TERMINAL") return "FAILED";
  if (mission.status === "RUNNING") return currentPhase(repository, mission) === "REPAIRING" ? "REPAIRING" : "RUNNING";
  return mission.status === "PLANNING" ? "RUNNING" : "IDLE";
}

function requirementLabel(type: string, polarity: string | undefined): string {
  const labels: Record<string, string> = {
    FILE_EXISTS: "文件存在", FILE_EXACT: "内容正确", READBACK_CONFIRMED: "已重新读取",
    FILE_ABSENT: "禁止位置保持为空", USER_CONFIRMATION: "等待用户确认",
    OPERATION_RESOLUTION: "操作已确认", UNSAFE_OPERATION_GATE: "无未知副作用",
  };
  return `${polarity === "NEGATIVE" ? "禁止条件：" : ""}${labels[type] ?? type.replaceAll("_", " ")}`;
}

function acceptanceProgress(repository: MissionRepository, mission: MissionRecord): MissionAcceptanceProgress {
  const contract = repository.getAcceptanceContract(mission.id);
  const verification = repository.latestVerificationResult(mission.id);
  const verifiedRequirements = verification && verification.contractVersion === contract?.contractVersion
    ? new Map(verification.requirements.map(value => [value.requirementId, value]))
    : new Map();
  const requirements = (contract?.requirements ?? []).filter(value => value.required !== false).map(value => ({
    id: value.requirementId,
    label: requirementLabel(value.type, value.polarity),
    status: verifiedRequirements.get(value.requirementId)?.status ?? value.status,
    polarity: value.polarity ?? null,
  }));
  return {
    satisfied: requirements.filter(value => value.status === "PASS").length,
    total: requirements.length,
    waitingUser: requirements.filter(value => value.status === "WAITING_USER").length,
    requirements,
  };
}

function lastSemanticProgress(repository: MissionRepository, mission: MissionRecord,
  attempts: ReturnType<MissionRepository["listAttempts"]>): string {
  let value = latest(attempts) ?? mission.startedAt ?? mission.createdAt;
  for (const checkpoint of repository.listCheckpoints(mission.id)) {
    if (checkpoint.eventType === "MODEL_CONTINUATION" && checkpoint.state && typeof checkpoint.state === "object"
      && !Array.isArray(checkpoint.state)) {
      const state = checkpoint.state as Record<string, unknown>;
      const browser = state.snapshot && typeof state.snapshot === "object" ? state.snapshot as Record<string, unknown> : null;
      const networkAt = browser && typeof browser.lastNetworkSemanticProgressAt === "string"
        ? browser.lastNetworkSemanticProgressAt : null;
      const candidate = networkAt ?? checkpoint.createdAt;
      if (candidate > value) value = candidate;
    } else if (["TOOL_DECISION", "TOOL_DISPATCHED", "TOOL_COMPLETED", "MODEL_REQUEST_CREATED", "VERIFY_RESULT"]
      .includes(checkpoint.eventType) && checkpoint.createdAt > value) value = checkpoint.createdAt;
  }
  return value;
}

function eventStatus(value: unknown): MissionUiStatus | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const state = value as Record<string, unknown>;
  const missionEvent = typeof state.missionEvent === "string" ? state.missionEvent : "";
  if (missionEvent === "MISSION_PAUSED") return "PAUSED";
  if (missionEvent === "MISSION_RESUMED") {
    const phase = state.resumePhase;
    return phase === "VERIFYING" || phase === "RECOVERING" || phase === "REPAIRING" ? phase : "RUNNING";
  }
  if (missionEvent === "VERIFY_GAP_REPAIR_STARTED") return "REPAIRING";
  if (missionEvent === "MODEL_FINAL_CANDIDATE" || missionEvent === "MISSION_VERIFICATION_RESULT") return "VERIFYING";
  if (missionEvent === "RECOVERY_PLAN_CREATED" || missionEvent === "POST_TOOL_RECOVERY_STARTED") return "RECOVERING";
  if (missionEvent === "POST_TOOL_RECOVERY_SUCCEEDED") return "RUNNING";
  const status = state.status;
  if (status === "RECOVERING" || status === "VERIFYING" || status === "WAITING_USER"
    || status === "COMPLETED" || status === "CANCELLED") return status;
  if (status === "FAILED_TERMINAL") return "FAILED";
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function operationResultSummary(operation: ReturnType<MissionRepository["listOperations"]>[number]): string {
  const output = record(operation.output);
  const trusted = missionOperationTrustedForVerification(operation);
  const parts: string[] = [];
  if (typeof output?.exitCode === "number") parts.push(`退出代码 ${output.exitCode}`);
  if (typeof output?.status === "string") parts.push(output.status);
  if (output?.ok === true || output?.success === true) parts.push("成功");
  const detail = [output?.summary, output?.message, output?.error, output?.output]
    .find(value => typeof value === "string" && value.trim()) as string | undefined;
  if (detail) parts.push(detail.replace(/\s+/g, " ").trim());
  else if (typeof operation.output === "string" && operation.output.trim()) {
    parts.push(operation.output.replace(/\s+/g, " ").trim());
  }
  const prefix = operation.status === "COMPLETED" && trusted ? "Tool Result 成功"
    : operation.status === "COMPLETED" ? "Tool Result 未通过语义校验"
    : operation.status === "FAILED" ? "Tool Result 失败"
      : operation.status === "UNKNOWN" ? "Tool Result 未知，禁止自动重派"
        : `Operation ${operation.status}`;
  return redactWorkbenchText([prefix, ...parts].join(" · "), 480);
}

function verificationSummary(result: ReturnType<MissionRepository["listVerificationResults"]>[number]): string {
  const gap = result.gaps.map(value => value.reason ?? value.actual).find(Boolean);
  return redactWorkbenchText(result.status === "PASS"
    ? `Verifier PASS · ${result.reasonCode}`
    : `Verifier ${result.status} · ${result.reasonCode}${gap ? ` · ${gap}` : ""}`, 480);
}

export function missionPublicState(repository: MissionRepository, mission: MissionRecord,
  at = new Date()): MissionPublicState {
  const control = repository.getMissionControl(mission.id);
  const steps = repository.listSteps(mission.id);
  const attempts = repository.listAttempts(mission.id);
  const checkpoints = repository.listCheckpoints(mission.id);
  const verification = repository.listVerificationResults(mission.id);
  const currentStep = steps.find(value => value.id === mission.currentStepId) ?? steps.at(-1) ?? null;
  const currentAttempt = attempts.find(value => value.id === currentStep?.currentAttemptId) ?? attempts.at(-1) ?? null;
  const latestCodexAttempt = [...attempts].reverse()
    .find(value => Boolean(value.codexThreadId || value.codexTurnId)) ?? null;
  const latestVerification = verification.at(-1);
  const latestRecovery = repository.listRecoveryEvents(mission.id).at(-1);
  const operations = repository.listOperations(mission.id);
  const currentOperations = currentAttempt ? operations.filter(value => value.attemptId === currentAttempt.id) : [];
  const currentOperation = currentOperations.at(-1) ?? operations.at(-1) ?? null;
  const currentUnresolvedOperation = [...currentOperations].reverse()
    .find(value => ["PREPARED", "DISPATCHING", "DISPATCHED"].includes(value.status)) ?? null;
  const latestCheckpoint = checkpoints.at(-1) ?? null;
  const lease = repository.missionLeaseVisibility(mission.id, at);
  const status = missionUiStatus(repository, mission, control);
  const semanticAt = [lastSemanticProgress(repository, mission, attempts), currentOperation?.updatedAt,
    latestVerification?.checkedAt].filter((value): value is string => Boolean(value)).sort().at(-1)!;
  const statusNeedsLiveEvidence = ["RUNNING", "RECOVERING", "VERIFYING", "REPAIRING"].includes(status);
  const attemptActive = currentAttempt !== null && ["STARTED", "ACTIVE"].includes(currentAttempt.status);
  const activity = statusNeedsLiveEvidence
    ? lease.leaseActive && attemptActive && lease.threadLeaseActive !== false ? "ACTIVE" : "STALE"
    : "STABLE";
  const timeline: MissionPublicState["timeline"] = [];
  for (const checkpoint of checkpoints) {
    const mapped = eventStatus(checkpoint.state);
    if (!mapped || timeline.at(-1)?.status === mapped) continue;
    const state = checkpoint.state && typeof checkpoint.state === "object" && !Array.isArray(checkpoint.state)
      ? checkpoint.state as Record<string, unknown> : {};
    timeline.push({ status: mapped, at: checkpoint.createdAt,
      detail: typeof state.reason === "string" ? state.reason : null });
  }
  if (timeline.at(-1)?.status !== status) timeline.push({ status, at: control?.updatedAt ?? mission.updatedAt, detail: null });
  const waitingReason = status === "WAITING_USER"
    ? latestVerification?.gaps.map(value => value.reason ?? value.actual).filter(Boolean).join("；")
      || currentAttempt?.failureSummary || "任务需要用户确认后才能安全继续。"
    : null;
  return {
    missionId: mission.id,
    conversationId: mission.conversationId,
    title: redactWorkbenchText(mission.title, 512),
    request: redactWorkbenchText(mission.goal, 4_096),
    status,
    durableStatus: mission.status,
    stepStatus: currentStep?.status ?? null,
    currentAction: status === "CANCELLED" ? "任务已取消"
      : activity === "STALE" ? "等待从持久检查点恢复"
      : currentUnresolvedOperation ? `正在执行 ${currentUnresolvedOperation.toolName}`
      : currentAttempt?.component === "verify-gap-repair" ? "修复未完成的验收项"
      : currentAttempt?.component?.startsWith("mission-verifier") ? "核验任务完成情况"
      : currentAttempt?.component?.includes("recovery") ? "恢复任务执行"
      : currentStep?.title ?? mission.title,
    startedAt: mission.startedAt,
    completedAt: mission.completedAt,
    lastSemanticProgressAt: semanticAt,
    recoveryCount: mission.recoveryCount,
    verificationRound: verification.length,
    pauseRequested: control?.pauseRequested ?? false,
    pausedAt: control?.pausedAt ?? null,
    resumePhase: control?.resumePhase ?? null,
    waitingReason,
    failureReasonCode: status === "FAILED" ? currentAttempt?.failureCode ?? latestVerification?.reasonCode ?? "mission_failed" : null,
    failureSummary: status === "FAILED" ? currentAttempt?.failureSummary
      ?? latestVerification?.gaps.map(value => value.reason ?? value.actual).filter(Boolean).join("；")
      ?? "任务未能完成。" : null,
    activity,
    acceptance: acceptanceProgress(repository, mission),
    timeline: timeline.slice(-12),
    currentStep: currentStep ? {
      id: currentStep.id,
      ordinal: currentStep.ordinal,
      title: redactWorkbenchText(currentStep.title, 512),
      status: currentStep.status,
    } : null,
    currentAttempt: currentAttempt ? {
      id: currentAttempt.id,
      attemptNo: currentAttempt.attemptNo,
      component: currentAttempt.component,
      status: currentAttempt.status,
      startedAt: currentAttempt.startedAt,
      lastProgressAt: currentAttempt.lastProgressAt,
      endedAt: currentAttempt.endedAt,
    } : null,
    codexRuntime: latestCodexAttempt ? {
      threadId: latestCodexAttempt.codexThreadId,
      turnId: latestCodexAttempt.codexTurnId,
    } : null,
    latestOperation: currentOperation ? {
      id: currentOperation.id,
      toolName: currentOperation.toolName,
      safetyClass: currentOperation.safetyClass,
      status: currentOperation.status,
      trusted: missionOperationTrustedForVerification(currentOperation),
      resultSummary: operationResultSummary(currentOperation),
      outputHash: currentOperation.outputHash,
      updatedAt: currentOperation.updatedAt,
    } : null,
    verifier: latestVerification ? {
      status: latestVerification.status,
      reasonCode: latestVerification.reasonCode,
      summary: verificationSummary(latestVerification),
      checkedAt: latestVerification.checkedAt,
    } : null,
    details: {
      stepId: currentStep?.id ?? null,
      attemptId: currentAttempt?.id ?? null,
      attemptStatus: currentAttempt?.status ?? null,
      turnId: currentAttempt?.codexTurnId ?? null,
      threadId: currentAttempt?.codexThreadId ?? null,
      ownerInstanceId: mission.ownerInstanceId,
      leaseExpiresAt: mission.leaseExpiresAt,
      threadLeaseExpiresAt: lease.threadLeaseExpiresAt,
      leaseActive: lease.leaseActive,
      threadLeaseActive: lease.threadLeaseActive,
      checkpointSequence: mission.lastCheckpointSeq,
      checkpointEvent: latestCheckpoint?.eventType ?? null,
      operationId: currentOperation?.id ?? null,
      operationTool: currentOperation?.toolName ?? null,
      operationStatus: currentOperation?.status ?? null,
      operationTrusted: currentOperation ? missionOperationTrustedForVerification(currentOperation) : false,
      unresolvedOperationCount: operations.filter(value => ["PREPARED", "DISPATCHING", "DISPATCHED"].includes(value.status)).length,
      currentUnknownOperationCount: currentOperations.filter(value => value.status === "UNKNOWN").length,
      verificationStatus: latestVerification?.status ?? null,
      verificationReasonCode: latestVerification?.reasonCode ?? null,
      missionVersion: mission.version,
      attemptVersion: currentAttempt?.version ?? 0,
      operationVersion: currentOperation?.version ?? 0,
    },
  };
}

export function defaultMissionControl(missionId: string, at: string): MissionControlRecord {
  return { missionId, pauseRequested: false, paused: false, resumePhase: null, reason: null,
    requestedAt: null, pausedAt: null, resumedAt: null, updatedAt: at, version: 1 };
}

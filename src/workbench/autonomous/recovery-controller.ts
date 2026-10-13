import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { MissionOperationRecord } from "../mission/types";
import type { MissionContext, PostToolRecoveryCoordinator } from "../mission/post-tool-recovery";
import { RepairEvidenceAnalyzer, classifyRepairFailure, type RepairFailureEvidence } from "./repair-evidence-analyzer";

export const AUTONOMOUS_CONTEXT_RECOVERY_MAX_ATTEMPTS = 2;

export type MissionRecoveryFailureType = "TOOL_FAILURE" | "PATCH_FAILURE" | "CONTEXT_OVERFLOW";
export type MissionRecoveryStrategy =
  | "RETURN_RAW_TOOL_RESULT_TO_CODEX"
  | "RETRY_ORIGINAL_PATCH"
  | "REREAD_FILE_THEN_REPLAN"
  | "NON_PATCH_REWRITE"
  | "RECOVERY_CAPSULE_SAME_THREAD_RESUME"
  | "WAITING_USER";
export type MissionRecoveryResult =
  | "PASSTHROUGH"
  | "RETRY_ALLOWED"
  | "REREAD_REQUIRED"
  | "REWRITE_REQUIRED"
  | "RECOVERY_CAPSULE_PREPARED"
  | "WAITING_USER";

export interface MissionRecoveryLedgerEntry {
  schema_version: 1;
  mission_event: "MISSION_RECOVERY_POLICY_APPLIED";
  failure_type: MissionRecoveryFailureType;
  attempt_count: number;
  strategy_selected: MissionRecoveryStrategy;
  result: MissionRecoveryResult;
  operation_id?: string;
  output_hash?: string | null;
  failure_signature?: string;
  capsule_sha256?: string;
  same_thread_required: true;
  semantic_decision_owner: "CODEX";
}

export interface RecoveryGitState {
  cwd: string;
  repository: boolean;
  head: string | null;
  branch: string | null;
  statusShort: string;
  captureError: string | null;
}

export interface MissionRecoveryCapsule {
  schemaVersion: 1;
  kind: "MISSION_RECOVERY_CAPSULE";
  missionGoal: string;
  currentState: {
    missionId: string;
    missionStatus: string;
    stepId: string | null;
    stepStatus: string | null;
    stepObjective: string | null;
    attemptId: string | null;
    codexThreadId: string | null;
    lastCheckpointSequence: number;
  };
  lastOperation: RecoveryOperationEvidence | null;
  failedOperation: RecoveryOperationEvidence | null;
  evidence: RecoveryOperationEvidence[];
  gitState: RecoveryGitState;
}

export interface RecoveryOperationEvidence {
  operationId: string;
  toolName: string;
  status: string;
  safetyClass: string;
  canonicalInputHash: string;
  outputHash: string | null;
  output: unknown;
}

export type ContextOverflowRecoveryDecision =
  | { action: "RESUME"; context: MissionContext; prompt: string; capsule: MissionRecoveryCapsule;
    ledger: MissionRecoveryLedgerEntry }
  | { action: "WAITING_USER"; reasonCode: "CONTEXT_RECOVERY_EXHAUSTED" | "CONTEXT_RECOVERY_UNSAFE";
    ledger: MissionRecoveryLedgerEntry };

type GitStateReader = (cwd: string) => RecoveryGitState;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  const normalize = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(normalize);
    if (!current || typeof current !== "object") return current;
    return Object.fromEntries(Object.keys(current as Record<string, unknown>).sort()
      .map(key => [key, normalize((current as Record<string, unknown>)[key])]));
  };
  return JSON.stringify(normalize(value));
}

function boundedEvidence(value: unknown, maxChars = 2_048): unknown {
  const encoded = JSON.stringify(value ?? null);
  if (encoded.length <= maxChars) return value ?? null;
  return { truncated: true, originalChars: encoded.length, sha256: sha256(encoded),
    prefix: encoded.slice(0, maxChars) };
}

function operationEvidence(operation: MissionOperationRecord | undefined): RecoveryOperationEvidence | null {
  if (!operation) return null;
  return {
    operationId: operation.id,
    toolName: operation.toolName,
    status: operation.status,
    safetyClass: operation.safetyClass,
    canonicalInputHash: operation.canonicalInputHash,
    outputHash: operation.outputHash,
    output: boundedEvidence(operation.output),
  };
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function readRecoveryGitState(cwd: string): RecoveryGitState {
  try {
    return {
      cwd,
      repository: true,
      head: runGit(cwd, ["rev-parse", "HEAD"]),
      branch: runGit(cwd, ["branch", "--show-current"]) || null,
      statusShort: runGit(cwd, ["status", "--short"]),
      captureError: null,
    };
  } catch (error) {
    return { cwd, repository: false, head: null, branch: null, statusShort: "",
      captureError: error instanceof Error ? error.message.slice(0, 512) : String(error).slice(0, 512) };
  }
}

/** Durable audit adapter over the existing Mission recovery-event table. */
export class MissionRecoveryEventLedger {
  constructor(readonly recovery: PostToolRecoveryCoordinator) {}

  list(missionId: string): MissionRecoveryLedgerEntry[] {
    return this.recovery.repository.listRecoveryEvents(missionId)
      .filter(event => event.eventType === "MISSION_RECOVERY_POLICY_APPLIED")
      .map(event => event.plan)
      .filter((entry): entry is MissionRecoveryLedgerEntry => Boolean(entry && typeof entry === "object"
        && (entry as Record<string, unknown>).mission_event === "MISSION_RECOVERY_POLICY_APPLIED"));
  }

  record(missionId: string, entry: MissionRecoveryLedgerEntry,
    refs: { attemptId?: string; operationId?: string } = {}): MissionRecoveryLedgerEntry {
    const mission = this.recovery.repository.getMission(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    this.recovery.repository.recordRecoveryEvent(missionId, mission.fencingToken,
      "MISSION_RECOVERY_POLICY_APPLIED", entry, {
        ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
        ...refs,
      });
    return entry;
  }
}

/**
 * Runtime-only recovery policy. It classifies durable evidence, records the
 * bounded lifecycle decision, and preserves the same native Codex thread.
 * It never reads code to infer a fix or creates a second semantic planner.
 */
export class MissionRecoveryController {
  readonly ledger: MissionRecoveryEventLedger;

  constructor(readonly recovery: PostToolRecoveryCoordinator,
    readonly gitStateReader: GitStateReader = readRecoveryGitState,
    readonly repairEvidence = new RepairEvidenceAnalyzer()) {
    this.ledger = new MissionRecoveryEventLedger(recovery);
  }

  recordToolResult(missionId: string, operation: MissionOperationRecord): MissionRecoveryLedgerEntry | null {
    const failure = classifyRepairFailure(operation);
    if (!failure) return null;
    const prior = this.ledger.list(missionId).find(entry => entry.operation_id === operation.id);
    if (prior) return prior;
    const operations = this.recovery.repository.listOperations(missionId);
    const analysis = this.repairEvidence.analyze(operations, failure);
    const isPatchFailure = failure.diagnosticClass === "PATCH_FORMAT_ERROR";
    const attemptCount = isPatchFailure ? Math.max(1, analysis.sameDiagnosticCount) : 1;
    const strategy = isPatchFailure
      ? attemptCount >= 3 ? "NON_PATCH_REWRITE"
        : attemptCount === 2 ? "REREAD_FILE_THEN_REPLAN" : "RETRY_ORIGINAL_PATCH"
      : "RETURN_RAW_TOOL_RESULT_TO_CODEX";
    const result = isPatchFailure
      ? attemptCount >= 3 ? "REWRITE_REQUIRED"
        : attemptCount === 2 ? "REREAD_REQUIRED" : "RETRY_ALLOWED"
      : "PASSTHROUGH";
    return this.ledger.record(missionId, {
      schema_version: 1,
      mission_event: "MISSION_RECOVERY_POLICY_APPLIED",
      failure_type: isPatchFailure ? "PATCH_FAILURE" : "TOOL_FAILURE",
      attempt_count: attemptCount,
      strategy_selected: strategy,
      result,
      operation_id: operation.id,
      output_hash: operation.outputHash,
      failure_signature: failure.signature,
      same_thread_required: true,
      semantic_decision_owner: "CODEX",
    }, { attemptId: operation.attemptId, operationId: operation.id });
  }

  prepareContextOverflowRecovery(missionId: string, cwd: string,
    summary = "Codex context window exhausted"): ContextOverflowRecoveryDecision {
    const repository = this.recovery.repository;
    let mission = repository.getMission(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    const operations = repository.listOperations(missionId);
    const attempts = repository.listAttempts(missionId);
    const step = mission.currentStepId
      ? repository.listSteps(missionId).find(value => value.id === mission!.currentStepId) ?? null : null;
    const attempt = step?.currentAttemptId
      ? attempts.find(value => value.id === step.currentAttemptId) ?? attempts.at(-1) ?? null
      : attempts.at(-1) ?? null;
    const threadAttempt = [...attempts].reverse().find(value => Boolean(value.codexThreadId));
    const failed = [...operations].reverse().map(operation => ({ operation, failure: classifyRepairFailure(operation) }))
      .find((value): value is { operation: MissionOperationRecord; failure: RepairFailureEvidence } => Boolean(value.failure));
    const capsule: MissionRecoveryCapsule = {
      schemaVersion: 1,
      kind: "MISSION_RECOVERY_CAPSULE",
      missionGoal: mission.goal,
      currentState: {
        missionId,
        missionStatus: mission.status,
        stepId: step?.id ?? null,
        stepStatus: step?.status ?? null,
        stepObjective: step?.objective ?? null,
        attemptId: attempt?.id ?? null,
        codexThreadId: threadAttempt?.codexThreadId ?? null,
        lastCheckpointSequence: mission.lastCheckpointSeq,
      },
      lastOperation: operationEvidence(operations.at(-1)),
      failedOperation: operationEvidence(failed?.operation),
      evidence: operations.slice(-12).map(operation => operationEvidence(operation)!),
      gitState: this.gitStateReader(cwd),
    };
    const capsuleJson = stableJson(capsule);
    const previousAttempts = this.ledger.list(missionId)
      .filter(entry => entry.failure_type === "CONTEXT_OVERFLOW").length;
    const attemptCount = previousAttempts + 1;
    const unsafeOperation = operations.some(operation =>
      ["PREPARED", "DISPATCHING", "DISPATCHED", "UNKNOWN"].includes(operation.status)
      && operation.safetyClass === "NON_IDEMPOTENT_SIDE_EFFECT");
    const unsafe = unsafeOperation || !step || !attempt || !threadAttempt?.codexThreadId;
    const exhausted = attemptCount > AUTONOMOUS_CONTEXT_RECOVERY_MAX_ATTEMPTS;

    if (attempt && ["CREATED", "STARTED", "ACTIVE"].includes(attempt.status)) {
      this.recovery.markActiveAttemptFailure(missionId, "CONTEXT_WINDOW_EXHAUSTED", summary);
    }
    this.recovery.failSafeInFlightOperations(missionId);
    mission = repository.getMission(missionId)!;

    if (unsafe || exhausted) {
      if (step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
        repository.transitionStep(step.id, "WAITING_USER", mission.fencingToken);
      }
      mission = repository.getMission(missionId)!;
      if (["PLANNING", "RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
        repository.transitionMission(missionId, "WAITING_USER", mission.fencingToken);
      }
      const ledger = this.ledger.record(missionId, {
        schema_version: 1,
        mission_event: "MISSION_RECOVERY_POLICY_APPLIED",
        failure_type: "CONTEXT_OVERFLOW",
        attempt_count: attemptCount,
        strategy_selected: "WAITING_USER",
        result: "WAITING_USER",
        capsule_sha256: sha256(capsuleJson),
        same_thread_required: true,
        semantic_decision_owner: "CODEX",
      }, { ...(attempt ? { attemptId: attempt.id } : {}) });
      return { action: "WAITING_USER", reasonCode: unsafe ? "CONTEXT_RECOVERY_UNSAFE" : "CONTEXT_RECOVERY_EXHAUSTED",
        ledger };
    }

    if (step.status === "RUNNING" || step.status === "VERIFYING") {
      repository.transitionStep(step.id, "RECOVERING", mission.fencingToken);
    }
    mission = repository.getMission(missionId)!;
    if (mission.status === "RUNNING" || mission.status === "VERIFYING") {
      repository.transitionMission(missionId, "RECOVERING", mission.fencingToken);
    }
    const resumed = this.recovery.resumeAfterComponentFailure(missionId, "CONTEXT_WINDOW_EXHAUSTED", true,
      "autonomous-context-recovery");
    if (!resumed) {
      mission = repository.getMission(missionId)!;
      const currentStep = mission.currentStepId
        ? repository.listSteps(missionId).find(value => value.id === mission!.currentStepId) : undefined;
      if (currentStep && ["RUNNING", "RECOVERING", "VERIFYING"].includes(currentStep.status)) {
        repository.transitionStep(currentStep.id, "WAITING_USER", mission.fencingToken);
      }
      mission = repository.getMission(missionId)!;
      if (["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
        repository.transitionMission(missionId, "WAITING_USER", mission.fencingToken);
      }
      const ledger = this.ledger.record(missionId, {
        schema_version: 1,
        mission_event: "MISSION_RECOVERY_POLICY_APPLIED",
        failure_type: "CONTEXT_OVERFLOW",
        attempt_count: attemptCount,
        strategy_selected: "WAITING_USER",
        result: "WAITING_USER",
        capsule_sha256: sha256(capsuleJson),
        same_thread_required: true,
        semantic_decision_owner: "CODEX",
      }, { ...(attempt ? { attemptId: attempt.id } : {}) });
      return { action: "WAITING_USER", reasonCode: "CONTEXT_RECOVERY_UNSAFE", ledger };
    }
    const ledger = this.ledger.record(missionId, {
      schema_version: 1,
      mission_event: "MISSION_RECOVERY_POLICY_APPLIED",
      failure_type: "CONTEXT_OVERFLOW",
      attempt_count: attemptCount,
      strategy_selected: "RECOVERY_CAPSULE_SAME_THREAD_RESUME",
      result: "RECOVERY_CAPSULE_PREPARED",
      capsule_sha256: sha256(capsuleJson),
      same_thread_required: true,
      semantic_decision_owner: "CODEX",
    }, { attemptId: resumed.context.attempt.id });
    return {
      action: "RESUME",
      context: resumed.context,
      capsule,
      ledger,
      prompt: [
        resumed.prompt,
        "Continue the same native Codex thread after a context-capacity boundary.",
        "The recovery capsule is a bounded, structural snapshot only. It does not choose a technical plan, command, path, code change, or answer.",
        "Use the native Codex history and normal agent loop as the semantic authority. Preserve authoritative Tool Results and do not redispatch terminal operation identities.",
        `<mission_recovery_capsule>${capsuleJson}</mission_recovery_capsule>`,
      ].join("\n"),
    };
  }
}

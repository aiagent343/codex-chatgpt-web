import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { CodexParsedRequest } from "../../types";
import { extractChatGptTurnEnvironment, extractChatGptTurnIdentity } from "../../adapters/chatgpt-web/environment";
import type { BrokerToolRequest } from "../../adapters/chatgpt-web/turn-broker";
import type { MissionRepository } from "./repository";
import { isOperationTerminal, MissionRuntimeError, type MissionAttemptRecord, type MissionOperationRecord, type MissionRecord,
  type MissionStepRecord, type OperationSafetyClass } from "./types";
import { createAcceptanceContract, type AcceptanceTarget, type VerificationResult } from "./acceptance";
import type { KnownFolderResolver } from "../known-folders";
import { deriveAgentLoopProgress, findRejectedHypothesisReuse, type AgentLoopProgressSnapshot,
  type RejectedSemanticHypothesis } from "./agent-loop-progress";

const MAX_RECOVERY_OUTPUT_CHARS = 2 * 1024 * 1024;
const MAX_COMPONENT_RECOVERY_OPERATIONS = 3;
const MAX_COMPONENT_RECOVERY_OUTPUT_CHARS = 4 * 1024;
const MAX_AGENT_LOOP_HANDOFF_FIELD_CHARS = 16 * 1024;
const MAX_AGENT_LOOP_SEMANTIC_EVIDENCE_FIELD_CHARS = 2 * 1024;
const MAX_AGENT_LOOP_PROGRESS_OPERATIONS = 12;
const MAX_AGENT_LOOP_UNSATISFIED_REQUIREMENTS = 12;
const MAX_AGENT_LOOP_LAST_TOOL_RESULTS = 8;
const MAX_COMPONENT_RESUME_GAPS = 12;
const DEFAULT_OVERALL_RECOVERY_BUDGET = 6;
const DEFAULT_PER_ERROR_RECOVERY_BUDGET = 2;

export type PostToolRecoveryErrorClass = "capacity" | "confirmed_stall" | "temporary_generation" | "transport_disconnect";

export interface ContinuationRecoveryEnvelopeOperation {
  operationId: string;
  toolName: string;
  canonicalInputHash: string;
  outputHash: string;
  output: unknown;
}

export interface ContinuationRecoveryEnvelope {
  schemaVersion: 1;
  missionId: string;
  stepId: string;
  attemptId: string;
  previousBrowserTurnId: string;
  newBrowserTurnId: string;
  modelRoute: string;
  effort: string;
  originalDecisionContextHash: string;
  completedOperations: ContinuationRecoveryEnvelopeOperation[];
  lastSafeCheckpointSeq: number;
  continuationNonce: string;
  recoveryAttempt: number;
  errorClass: PostToolRecoveryErrorClass;
}

export interface TerminalOperationOutcome {
  outcome: "TOOL_SUCCESS" | "TASK_LEVEL_TOOL_FAILURE" | "TERMINAL_WITHOUT_SUCCESS_EVIDENCE";
  exitCode: number | null;
}

export type OperationReconciliationResult =
  | { action: "RETURN_COMPLETED"; operation: MissionOperationRecord }
  | { action: "RETRY_SAFE"; operation: MissionOperationRecord }
  | { action: "COMPLETED_BY_VERIFICATION"; operation: MissionOperationRecord }
  | { action: "WAITING_USER"; operation: MissionOperationRecord };

export interface MissionContext {
  mission: MissionRecord;
  step: MissionStepRecord;
  attempt: MissionAttemptRecord;
}

export interface PreparedBatch {
  context: MissionContext;
  operations: MissionOperationRecord[];
  replayedCompleted: MissionOperationRecord[];
  replayedTerminal: MissionOperationRecord[];
  semanticGuard: { attemptedToolName: string; attemptedCanonicalInputHash: string;
    rejectedHypothesis: RejectedSemanticHypothesis } | null;
}

export interface PersistToolOutputsResult {
  context: MissionContext;
  pausedAtSafeCheckpoint: boolean;
  semanticHandoffOperationIds: string[];
}

export type CodexAgentLoopTurnOutcome =
  { action: "CONTINUE"; context: MissionContext; prompt: string; turnOrdinal: number;
    progress: AgentLoopProgressSnapshot }
  | { action: "NO_PROGRESS_TERMINAL"; missionId: string; turnOrdinal: number;
    operationIds: string[]; progress: AgentLoopProgressSnapshot };

function stableJson(value: unknown): string {
  const normalize = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(normalize);
    if (!current || typeof current !== "object") return current;
    return Object.fromEntries(Object.keys(current as Record<string, unknown>).sort()
      .map(key => [key, normalize((current as Record<string, unknown>)[key])]));
  };
  return JSON.stringify(normalize(value));
}

function sha256(value: unknown): string {
  return createHash("sha256").update(typeof value === "string" ? value : stableJson(value)).digest("hex");
}

function operationInput(request: BrokerToolRequest): Record<string, unknown> {
  return request.freeform ? { input: request.input ?? "" } : { ...(request.arguments ?? {}) };
}

function nestedTerminalOutput(value: unknown): { text: string; status: string; exitCode: number | null } {
  if (typeof value === "string") {
    const exit = /(?:Exit code:|Process exited with code)\s*(-?\d+)/i.exec(value);
    return { text: value, status: "", exitCode: exit ? Number(exit[1]) : null };
  }
  if (!value || typeof value !== "object") return { text: "", status: "", exitCode: null };
  const row = value as Record<string, unknown>;
  const directExit = typeof row.exitCode === "number" ? row.exitCode
    : typeof row.exit_code === "number" ? row.exit_code : null;
  const nested = nestedTerminalOutput(row.output ?? row.stderr ?? row.stdout ?? null);
  return {
    text: nested.text,
    status: typeof row.status === "string" ? row.status : nested.status,
    exitCode: directExit ?? nested.exitCode,
  };
}

/** COMPLETED is a durable protocol state, not proof that the user's command exited successfully. */
export function classifyTerminalOperationOutcome(operation: MissionOperationRecord): TerminalOperationOutcome {
  const result = nestedTerminalOutput(operation.output);
  if ((result.exitCode !== null && result.exitCode !== 0) || /^(?:failed|error)$/i.test(result.status)
    || /(?:PathNotFound|ParameterBindingException|CommandNotFoundException|ItemNotFoundException)/i.test(result.text)) {
    return { outcome: "TASK_LEVEL_TOOL_FAILURE", exitCode: result.exitCode };
  }
  if (operation.status === "COMPLETED" && (result.exitCode === 0 || /^(?:completed|success|succeeded)$/i.test(result.status))) {
    return { outcome: "TOOL_SUCCESS", exitCode: result.exitCode };
  }
  return { outcome: "TERMINAL_WITHOUT_SUCCESS_EVIDENCE", exitCode: result.exitCode };
}

function commandText(request: BrokerToolRequest): string {
  const input = operationInput(request);
  return typeof input.command === "string" ? input.command : typeof input.input === "string" ? input.input : "";
}

function pathIdentity(value: string): string {
  const normalized = value.replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function explicitPowerShellWriteTargets(command: string): string[] {
  const targets: string[] = [];
  const patterns = [
    /\bWriteAll(?:Bytes|Text)\s*\(\s*(['"])([A-Za-z]:[\\/][^'"]+)\1/gi,
    /\b(?:Set-Content|Add-Content|Out-File|New-Item)\b[^\r\n]*?-(?:LiteralPath|Path)\s+(['"])([A-Za-z]:[\\/][^'"]+)\1/gi,
  ];
  for (const pattern of patterns) for (const match of command.matchAll(pattern)) targets.push(match[2]!);
  return targets;
}

function repairTargetAllowlist(targets: AcceptanceTarget[] | undefined): Set<string> {
  return new Set((targets ?? []).map(target => pathIdentity(target.resolvedAbsolutePath)));
}

interface RepairPolicy { targets: AcceptanceTarget[]; exactTargets: Set<string>; expectedBytes: Map<string, Buffer> }

function repairWriteBytes(command: string): Buffer | null {
  const base64 = /FromBase64String\s*\(\s*(['"])([A-Za-z0-9+/=]+)\1\s*\)/i.exec(command)?.[2];
  return base64 ? Buffer.from(base64, "base64") : null;
}

function assertRepairToolTargets(policy: RepairPolicy, request: BrokerToolRequest): void {
  const { targets } = policy;
  const allowed = repairTargetAllowlist(targets);
  const command = commandText(request);
  if (/^\s*node(?:\.exe)?\b/i.test(command)) {
    throw new Error("Verification repair cannot depend on an external node command");
  }
  const knownWrite = /\b(?:WriteAllBytes|WriteAllText|Set-Content|Add-Content|Out-File|New-Item)\b/i.test(command);
  if (!knownWrite) return;
  const writes = explicitPowerShellWriteTargets(command);
  if (!allowed.size || !writes.length) {
    throw new Error("Verification repair file write lacks an explicit supported absolute canonical target");
  }
  const outside = writes.filter(path => !allowed.has(pathIdentity(path)));
  if (outside.length) throw new Error(`Verification repair write target is outside the Acceptance Contract: ${outside.join(", ")}`);
  for (const path of writes) {
    const identity = pathIdentity(path);
    if (!policy.exactTargets.has(identity)) continue;
    const authoritative = policy.expectedBytes.get(identity);
    if (!authoritative) {
      throw new MissionRuntimeError("Verification repair FILE_EXACT target has no authoritative expected bytes",
        "verification_repair_authoritative_bytes_missing");
    }
    const proposed = repairWriteBytes(command);
    if (!proposed || !proposed.equals(authoritative)) {
      throw new MissionRuntimeError("Verification repair write bytes do not equal authoritative Acceptance Contract expected bytes",
        "verification_repair_bytes_mismatch");
    }
  }
}

function currentGapRepairPolicy(repository: MissionRepository, missionId: string): RepairPolicy {
  const contract = repository.getAcceptanceContract(missionId);
  const latest = repository.latestVerificationResult(missionId);
  if (!contract || !latest) return { targets: [], exactTargets: new Set(), expectedBytes: new Map() };
  const gapRequirementIds = new Set(latest.gaps.map(gap => gap.requirementId));
  const targetIds = new Set(contract.requirements.filter(requirement => gapRequirementIds.has(requirement.requirementId)
      && (requirement.type === "FILE_EXISTS" || requirement.type === "FILE_EXACT"))
    .map(requirement => requirement.expected?.canonicalTargetId)
    .filter((value): value is string => typeof value === "string"));
  const targets = (contract.targets ?? []).filter(target => targetIds.has(target.canonicalTargetId));
  const exactTargets = new Set<string>();
  const expectedBytes = new Map<string, Buffer>();
  for (const requirement of contract.requirements) {
    if (!gapRequirementIds.has(requirement.requirementId) || requirement.type !== "FILE_EXACT") continue;
    const path = requirement.expected?.resolvedAbsolutePath;
    const encoded = requirement.expected?.expectedBytesBase64;
    if (typeof path !== "string") continue;
    const identity = pathIdentity(path); exactTargets.add(identity);
    if (typeof encoded === "string") expectedBytes.set(identity, Buffer.from(encoded, "base64"));
  }
  return { targets, exactTargets, expectedBytes };
}

export function classifyOperationSafety(request: BrokerToolRequest): OperationSafetyClass {
  const name = request.wireName.toLowerCase();
  const command = commandText(request).trim();
  if (/^(view_image|request_user_input|read_mcp_resource|list_mcp_|get_goal)$/i.test(name)) return "READ_ONLY";
  if (!/shell|exec|command|powershell|apply_patch|write/i.test(name)) return "NON_IDEMPOTENT_SIDE_EFFECT";
  if (/apply_patch|write/i.test(name)) return "VERIFIABLE_SIDE_EFFECT";
  if (/\b(set-content|out-file|add-content|new-item|copy-item|move-item|remove-item|writealltext|writeallbytes|write-text|git\s+commit|pptx|artifact)\b/i.test(command)) {
    return "VERIFIABLE_SIDE_EFFECT";
  }
  if (/^(get-|select-|where-|format-|measure-|compare-|test-|resolve-|convertfrom-|convertto-|out-string\b)/i.test(command)
    || /^(rg|git\s+(status|log|show|diff|rev-parse|branch\s+--show-current)|dir\b|ls\b|pwd\b|whoami\b|date\b)/i.test(command)) {
    return "READ_ONLY";
  }
  return "NON_IDEMPOTENT_SIDE_EFFECT";
}

/** Client-side protocol helpers do not represent durable user/business effects. */
export function isInternalProtocolTool(toolName: string): boolean {
  return toolName.trim().toLowerCase() === "tool_search";
}

function boundedOutput(output: unknown, maxChars = MAX_RECOVERY_OUTPUT_CHARS): unknown {
  const encoded = JSON.stringify(output ?? null);
  if (encoded.length <= maxChars) return output ?? null;
  return {
    storagePolicy: "bounded_recovery_envelope",
    originalChars: encoded.length,
    content: encoded.slice(0, maxChars),
    sha256: sha256(encoded),
  };
}

function rawInputItems(parsed: CodexParsedRequest): Array<Record<string, unknown>> {
  const body = parsed._rawBody;
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const input = (body as Record<string, unknown>).input;
  return Array.isArray(input)
    ? input.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    : [];
}

export class PostToolRecoveryCoordinator {
  readonly options: { sleep?: (milliseconds: number) => Promise<void>; leaseMs?: number; instanceId?: string;
    knownFolder?: KnownFolderResolver };
  readonly instanceId: string;
  readonly leaseMs: number;

  constructor(readonly repository: MissionRepository, options?: {
    sleep?: (milliseconds: number) => Promise<void>;
    leaseMs?: number;
    instanceId?: string;
    knownFolder?: KnownFolderResolver;
  }) {
    this.options = options ?? {};
    this.instanceId = this.options.instanceId ?? phase3RuntimeInstanceId;
    this.leaseMs = this.options.leaseMs ?? 60_000;
  }

  createTurnMission(input: { conversationId: string; title: string; goal: string; cwd?: string; threadId?: string;
    knownFolder?: KnownFolderResolver }): MissionContext {
    const missionId = randomUUID();
    const createdAt = new Date().toISOString();
    const acceptance = createAcceptanceContract({ missionId, originalUserRequest: input.goal,
      cwd: input.cwd ?? process.cwd(), createdAt,
      ...(input.knownFolder ?? this.options.knownFolder ? { knownFolder: input.knownFolder ?? this.options.knownFolder } : {}) });
    const mission = this.repository.createMission({
      id: missionId,
      conversationId: input.conversationId,
      title: input.title,
      goal: input.goal,
      acceptanceCriteria: acceptance,
      createdAt,
    });
    const owned = this.repository.acquireMissionLease(mission.id, this.instanceId, this.leaseMs);
    this.repository.checkpoint({ missionId: owned.id, eventType: "PLAN_CREATED",
      state: { missionEvent: "ACCEPTANCE_CONTRACT_CREATED", contractVersion: acceptance.contractVersion,
        requirementIds: acceptance.requirements.map(value => value.requirementId) } }, owned.fencingToken);
    this.repository.transitionMission(owned.id, "PLANNING", owned.fencingToken);
    const step = this.repository.addStep({
      missionId: owned.id, ordinal: 1, kind: "CODEX_TURN", title: input.title,
      objective: input.goal, retryPolicy: { postToolRecovery: true },
    }, owned.fencingToken);
    this.repository.transitionStep(step.id, "READY", owned.fencingToken);
    this.repository.transitionMission(owned.id, "RUNNING", owned.fencingToken);
    this.repository.setCurrentStep(owned.id, step.id, owned.fencingToken);
    this.repository.transitionStep(step.id, "RUNNING", owned.fencingToken);
    const attempt = this.repository.createAttempt({ missionId: owned.id, stepId: step.id, component: "codex",
    }, owned.fencingToken);
    this.repository.transitionAttempt(attempt.id, "STARTED", owned.fencingToken);
    this.repository.transitionAttempt(attempt.id, "ACTIVE", owned.fencingToken);
    const bound = input.threadId
      ? this.repository.bindAttemptRuntime(attempt.id, owned.fencingToken, { codexThreadId: input.threadId })
      : attempt;
    return { mission: this.repository.getMission(owned.id)!, step: this.repository.listSteps(owned.id)[0]!, attempt: bound };
  }

  bindThread(missionId: string, attemptId: string, threadId: string): void {
    const mission = this.ensureLease(missionId);
    if (mission) this.repository.bindAttemptRuntime(attemptId, mission.fencingToken, { codexThreadId: threadId });
  }

  markToolStarted(missionId: string, command: string): MissionOperationRecord | null {
    const mission = this.ensureLease(missionId);
    if (!mission) return null;
    const operation = this.findCommandOperation(missionId, command);
    if (!operation || isOperationTerminal(operation.status)) return operation;
    if (operation.status === "PREPARED") {
      return this.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
    }
    if (operation.status === "DISPATCHING") {
      return this.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
    }
    return operation;
  }

  completeTool(missionId: string, command: string, output: unknown, observedEffect?: unknown): MissionOperationRecord | null {
    const mission = this.ensureLease(missionId);
    if (!mission) return null;
    let operation = this.findCommandOperation(missionId, command);
    if (!operation || isOperationTerminal(operation.status)) return operation;
    if (operation.status === "PREPARED") operation = this.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
    if (operation.status === "DISPATCHING") operation = this.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
    if (operation.status !== "DISPATCHED") return operation;
    return this.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output, observedEffect });
  }

  markActiveAttemptFailure(missionId: string, failureClass: import("./types").MissionFailureDomain,
    summary: string): MissionContext | null {
    const mission = this.ensureLease(missionId);
    if (!mission || !mission.currentStepId) return null;
    const step = this.repository.listSteps(missionId).find(value => value.id === mission.currentStepId);
    if (!step) return null;
    const attempt = this.repository.listAttempts(missionId).find(value => value.id === step.currentAttemptId)
      ?? this.repository.listAttempts(missionId).at(-1);
    if (!attempt) return null;
    if (["STARTED", "ACTIVE"].includes(attempt.status)) {
      this.repository.markAttemptFailure(attempt.id, "FAILED_RECOVERABLE", mission.fencingToken, {
        failureClass, failureCode: failureClass.toLowerCase(), failureSummary: summary,
      });
    }
    return { mission: this.repository.getMission(missionId)!, step,
      attempt: this.repository.listAttempts(missionId).find(value => value.id === attempt.id)! };
  }

  failSafeInFlightOperations(missionId: string): void {
    const mission = this.ensureLease(missionId);
    if (!mission) return;
    for (const operation of this.repository.listOperations(missionId)) {
      if ((operation.status === "DISPATCHING" || operation.status === "DISPATCHED")
        && (operation.safetyClass === "READ_ONLY" || operation.safetyClass === "IDEMPOTENT")) {
        this.repository.transitionOperation(operation.id, "FAILED", mission.fencingToken, {
          output: { interrupted: true, retryable: true },
        });
      }
    }
  }

  reconcileOperation(operationId: string, options: {
    verifyEffect?: (operation: MissionOperationRecord) => { completed: boolean; output?: unknown; observedEffect?: unknown };
  } = {}): OperationReconciliationResult {
    let operation = this.repository.getOperation(operationId);
    if (!operation) throw new Error(`Mission operation not found: ${operationId}`);
    const mission = this.repository.getMission(operation.missionId)!;
    if (isOperationTerminal(operation.status)) return { action: "RETURN_COMPLETED", operation };
    if (operation.status === "PREPARED") return { action: "RETRY_SAFE", operation };
    if (operation.safetyClass === "READ_ONLY" || operation.safetyClass === "IDEMPOTENT") {
      return { action: "RETRY_SAFE", operation };
    }
    if (operation.safetyClass === "VERIFIABLE_SIDE_EFFECT") {
      const verified = options.verifyEffect?.(operation);
      if (verified?.completed) {
        if (operation.status === "DISPATCHING") operation = this.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
        operation = this.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, {
          output: verified.output ?? { reconciled: true }, observedEffect: verified.observedEffect,
        });
        return { action: "COMPLETED_BY_VERIFICATION", operation };
      }
    }
    if (operation.status === "DISPATCHING" || operation.status === "DISPATCHED") {
      operation = this.repository.transitionOperation(operation.id, "UNKNOWN", mission.fencingToken);
    }
    let currentMission = this.repository.getMission(operation.missionId)!;
    if (currentMission.status !== "WAITING_USER") {
      if (currentMission.status === "RUNNING") currentMission = this.repository.transitionMission(currentMission.id, "RECOVERING", currentMission.fencingToken);
      if (currentMission.status === "RECOVERING" || currentMission.status === "VERIFYING") {
        this.repository.transitionMission(currentMission.id, "WAITING_USER", currentMission.fencingToken);
      }
    }
    return { action: "WAITING_USER", operation };
  }

  completeMission(missionId: string, success: boolean): void {
    const mission = this.ensureLease(missionId);
    if (!mission || ["COMPLETED", "FAILED_TERMINAL", "CANCELLED"].includes(mission.status)) return;
    const steps = this.repository.listSteps(missionId);
    const attempts = this.repository.listAttempts(missionId);
    const step = steps.find(candidate => candidate.id === mission.currentStepId) ?? steps.at(-1);
    const attempt = attempts.find(candidate => candidate.id === step?.currentAttemptId) ?? attempts.at(-1);
    if (success) throw new Error("Phase 5 forbids completing a Mission without an explicit verifier PASS");
    else {
      if (attempt && ["STARTED", "ACTIVE"].includes(attempt.status)) {
        this.repository.transitionAttempt(attempt.id, "FAILED_RECOVERABLE", mission.fencingToken);
      }
      let current = this.repository.getMission(missionId)!;
      const restartRecoveryExhausted = attempt?.component === "process-restart-continuation";
      if (restartRecoveryExhausted && step?.status === "RUNNING") {
        this.repository.transitionStep(step.id, "RECOVERING", current.fencingToken);
      }
      if (current.status === "RUNNING") current = this.repository.transitionMission(missionId, "RECOVERING", current.fencingToken);
    }
  }

  beginVerification(missionId: string, candidateFinal: string): MissionContext {
    let mission = this.ensureLease(missionId);
    if (!mission || !mission.currentStepId) throw new Error(`Mission unavailable for verification: ${missionId}`);
    const step = this.repository.listSteps(missionId).find(value => value.id === mission!.currentStepId);
    if (!step) throw new Error(`Mission Step unavailable for verification: ${missionId}`);
    const attempts = this.repository.listAttempts(missionId);
    const attempt = attempts.find(value => value.id === step.currentAttemptId) ?? attempts.at(-1);
    if (!attempt) throw new Error(`Mission Attempt unavailable for verification: ${missionId}`);
    if (["STARTED", "ACTIVE"].includes(attempt.status)) {
      this.repository.transitionAttempt(attempt.id, "SUCCEEDED", mission.fencingToken);
    }
    if (["RUNNING", "RECOVERING"].includes(step.status)) {
      this.repository.transitionStep(step.id, "VERIFYING", mission.fencingToken);
    }
    mission = this.repository.getMission(missionId)!;
    if (["RUNNING", "RECOVERING"].includes(mission.status)) {
      mission = this.repository.transitionMission(missionId, "VERIFYING", mission.fencingToken);
    }
    this.repository.recordCandidateFinal(missionId, step.id, attempt.id, candidateFinal, mission.fencingToken);
    return { mission: this.repository.getMission(missionId)!,
      step: this.repository.listSteps(missionId).find(value => value.id === step.id)!,
      attempt: this.repository.listAttempts(missionId).find(value => value.id === attempt.id)! };
  }

  verificationPassed(missionId: string, result: VerificationResult): void {
    let mission = this.ensureLease(missionId);
    if (!mission || mission.status !== "VERIFYING" || !mission.currentStepId || result.status !== "PASS") {
      throw new Error(`Invalid verifier PASS transition for Mission ${missionId}`);
    }
    this.repository.recordVerificationResult(result, mission.currentStepId, mission.fencingToken);
    const step = this.repository.listSteps(missionId).find(value => value.id === mission!.currentStepId)!;
    if (step.status === "VERIFYING") this.repository.transitionStep(step.id, "COMPLETED", mission.fencingToken);
    mission = this.repository.getMission(missionId)!;
    this.repository.transitionMission(missionId, "COMPLETED", mission.fencingToken);
  }

  verificationWaitingUser(missionId: string, result: VerificationResult): void {
    let mission = this.ensureLease(missionId);
    if (!mission || !mission.currentStepId) throw new Error(`Mission unavailable for WAITING_USER: ${missionId}`);
    this.repository.recordVerificationResult(result, mission.currentStepId, mission.fencingToken);
    const step = this.repository.listSteps(missionId).find(value => value.id === mission!.currentStepId)!;
    if (["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
      this.repository.transitionStep(step.id, "WAITING_USER", mission.fencingToken);
    }
    mission = this.repository.getMission(missionId)!;
    if (["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
      this.repository.transitionMission(missionId, "WAITING_USER", mission.fencingToken);
    }
  }

  verificationFailedTerminal(missionId: string, result: VerificationResult): void {
    let mission = this.ensureLease(missionId);
    if (!mission || !mission.currentStepId) throw new Error(`Mission unavailable for terminal verification failure: ${missionId}`);
    this.repository.recordVerificationResult(result, mission.currentStepId, mission.fencingToken);
    const step = this.repository.listSteps(missionId).find(value => value.id === mission!.currentStepId)!;
    if (["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
      this.repository.transitionStep(step.id, "FAILED", mission.fencingToken);
    }
    mission = this.repository.getMission(missionId)!;
    if (["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
      this.repository.transitionMission(missionId, "FAILED_TERMINAL", mission.fencingToken);
    }
  }

  prepareVerificationGapRepair(missionId: string, result: VerificationResult): { context: MissionContext; prompt: string } {
    let mission = this.ensureLease(missionId);
    if (!mission || mission.status !== "VERIFYING" || !mission.currentStepId || result.status !== "FAIL_RECOVERABLE") {
      throw new Error(`Mission unavailable for verification gap repair: ${missionId}`);
    }
    this.repository.recordVerificationResult(result, mission.currentStepId, mission.fencingToken);
    const step = this.repository.listSteps(missionId).find(value => value.id === mission!.currentStepId)!;
    const previousAttempt = this.repository.listAttempts(missionId).at(-1);
    this.repository.transitionStep(step.id, "RUNNING", mission.fencingToken);
    mission = this.repository.transitionMission(missionId, "RUNNING", mission.fencingToken);
    const attempt = this.repository.createAttempt({ missionId, stepId: step.id, component: "verify-gap-repair",
      ...(previousAttempt ? { recoveryFromAttemptId: previousAttempt.id } : {}) }, mission.fencingToken);
    this.repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
    let activeAttempt = this.repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
    if (previousAttempt?.codexThreadId) activeAttempt = this.repository.bindAttemptRuntime(activeAttempt.id,
      mission.fencingToken, { codexThreadId: previousAttempt.codexThreadId });
    const completedEvidence = this.repository.listOperations(missionId).filter(value => value.status === "COMPLETED").map(value => ({
      operationId: value.id, toolName: value.toolName, inputHash: value.canonicalInputHash, outputHash: value.outputHash,
    }));
    const contract = this.repository.getAcceptanceContract(missionId)!;
    const gapRequirementIds = new Set(result.gaps.map(value => value.requirementId));
    const gapTargetIds = new Set(contract.requirements.filter(value => gapRequirementIds.has(value.requirementId))
      .map(value => value.expected?.canonicalTargetId).filter((value): value is string => typeof value === "string"));
    const canonicalTargets = (contract.targets ?? []).filter(target => gapTargetIds.has(target.canonicalTargetId));
    const writableTargetIds = new Set(contract.requirements.filter(value => gapRequirementIds.has(value.requirementId)
        && (value.type === "FILE_EXISTS" || value.type === "FILE_EXACT"))
      .map(value => value.expected?.canonicalTargetId).filter((value): value is string => typeof value === "string"));
    const allowedWriteTargets = (contract.targets ?? [])
      .filter(target => writableTargetIds.has(target.canonicalTargetId))
      .map(target => target.resolvedAbsolutePath);
    const authoritativeExpectedBytes = contract.requirements.filter(value => gapRequirementIds.has(value.requirementId)
        && value.type === "FILE_EXACT" && typeof value.expected?.expectedBytesBase64 === "string")
      .map(value => ({ requirementId: value.requirementId, canonicalTargetId: value.expected!.canonicalTargetId,
        resolvedAbsolutePath: value.expected!.resolvedAbsolutePath, encoding: "base64",
        bytesBase64: value.expected!.expectedBytesBase64, sha256: value.expected!.expectedBytesSha256,
        byteLength: value.expected!.expectedByteLength, source: value.expected!.expectedBytesSource }));
    const envelope = { schemaVersion: 2, missionId, attemptId: activeAttempt.id, originalGoal: mission.goal,
      contractId: contract.contractId, contractVersion: contract.contractVersion, canonicalTargets,
      allowedWriteTargets, authoritativeExpectedBytes,
      gaps: result.gaps, completedEvidence, repairAttempt: result.repairAttempt + 1 };
    this.repository.checkpoint({ missionId, stepId: step.id, attemptId: activeAttempt.id, eventType: "MODEL_CONTINUATION",
      state: { missionEvent: "VERIFY_GAP_REPAIR_STARTED", envelope } }, mission.fencingToken);
    return { context: { mission: this.repository.getMission(missionId)!,
      step: this.repository.listSteps(missionId).find(value => value.id === step.id)!, attempt: activeAttempt },
      prompt: [
        "The completion verifier found specific unmet requirements. Continue the same Mission and repair only these gaps.",
        "Canonical targets in the envelope are immutable and authoritative. Use resolvedAbsolutePath exactly; never reinterpret a Known Folder or fall back to CWD.",
        "The Workbench verifier performs existence and byte-exact checks inside its own runtime. Do not invoke node, node.exe, Convert.ToHexString, or an extra shell command to prove deterministic filesystem state.",
        "Only perform a successful readback of a canonical target when a READBACK_CONFIRMED gap explicitly requests it; use Windows PowerShell 5.1-compatible ReadAllBytes, ReadAllText, or Get-Content.",
        "Any write outside allowedWriteTargets will be rejected before dispatch.",
        "For each FILE_EXACT repair, authoritativeExpectedBytes is the only permitted byte source. Write its bytesBase64 with Convert.FromBase64String; prose and requirement labels are never file content.",
        "Do not repeat completed operations. The runtime independently blocks duplicate operation identities.",
        "After resolving the gaps, provide a complete corrected final answer.",
        `<verification_gap_repair>${JSON.stringify(envelope)}</verification_gap_repair>`,
      ].join("\n"), };
  }

  beginModelVerifierAttempt(missionId: string, component = "mission-verifier"): MissionContext {
    let mission = this.ensureLease(missionId);
    if (!mission || !mission.currentStepId || !["VERIFYING", "RECOVERING"].includes(mission.status)) {
      throw new Error(`Mission unavailable for model-assisted verification: ${missionId}`);
    }
    const step = this.repository.listSteps(missionId).find(value => value.id === mission!.currentStepId)!;
    if (step.status === "RECOVERING") this.repository.transitionStep(step.id, "VERIFYING", mission.fencingToken);
    if (mission.status === "RECOVERING") mission = this.repository.transitionMission(missionId, "VERIFYING", mission.fencingToken);
    const previousAttempt = this.repository.listAttempts(missionId).at(-1);
    const attempt = this.repository.createAttempt({ missionId, stepId: step.id, component,
      ...(previousAttempt ? { recoveryFromAttemptId: previousAttempt.id } : {}) }, mission.fencingToken);
    this.repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
    let active = this.repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
    if (previousAttempt?.codexThreadId) active = this.repository.bindAttemptRuntime(active.id, mission.fencingToken,
      { codexThreadId: previousAttempt.codexThreadId });
    return { mission: this.repository.getMission(missionId)!,
      step: this.repository.listSteps(missionId).find(value => value.id === step.id)!, attempt: active };
  }

  finishModelVerifierAttempt(missionId: string, attemptId: string): void {
    const mission = this.ensureLease(missionId);
    const attempt = this.repository.listAttempts(missionId).find(value => value.id === attemptId);
    if (mission && attempt && ["STARTED", "ACTIVE"].includes(attempt.status)) {
      this.repository.transitionAttempt(attemptId, "SUCCEEDED", mission.fencingToken);
    }
  }

  resumeAfterRestart(missionId: string): { context: MissionContext; prompt: string } | null {
    return this.resumeAfterComponentFailure(missionId, "PROCESS_RESTART_AFTER_TOOL_COMPLETED", false,
      "process-restart-continuation");
  }

  resumeAfterComponentFailure(missionId: string, recoveryReason: string,
    allowNoOperations = true, attemptComponent = "phase4-component-recovery"): { context: MissionContext; prompt: string } | null {
    let mission = this.ensureLease(missionId);
    if (!mission || mission.status !== "RECOVERING" || !mission.currentStepId) return null;
    const control = this.repository.getMissionControl(missionId);
    if (control?.pauseRequested && !control.paused
      && !this.repository.listOperations(missionId).some(operation => operation.status === "DISPATCHING" || operation.status === "DISPATCHED")) {
      this.repository.commitPause(missionId, mission.fencingToken);
      return null;
    }
    if (control?.paused || control?.pauseRequested) return null;
    const currentStepId = mission.currentStepId;
    const step = this.repository.listSteps(mission.id).find(candidate => candidate.id === currentStepId);
    if (!step || step.status !== "RECOVERING") return null;
    const operations = this.repository.listOperations(mission.id);
    const unsafeUnresolved = operations.some(operation => !isOperationTerminal(operation.status)
      && !((operation.status === "PREPARED" || operation.status === "FAILED")
        && (operation.safetyClass === "READ_ONLY" || operation.safetyClass === "IDEMPOTENT")));
    if ((!allowNoOperations && operations.length === 0) || unsafeUnresolved) return null;
    const attempts = this.repository.listAttempts(mission.id);
    const previousAttempt = attempts.at(-1);
    const threadAttempt = [...attempts].reverse().find(candidate => Boolean(candidate.codexThreadId));
    // Browser-only continuation attempts intentionally have no Codex thread
    // binding. Resolve the durable lineage before mutating Step/Attempt state.
    if (!threadAttempt?.codexThreadId) return null;
    this.repository.transitionStep(step.id, "RUNNING", mission.fencingToken);
    mission = this.repository.getMission(mission.id)!;
    if (mission.status === "RECOVERING") {
      mission = this.repository.transitionMission(mission.id, "RUNNING", mission.fencingToken);
    }
    const attempt = this.repository.createAttempt({ missionId: mission.id, stepId: step.id, component: attemptComponent,
      ...(previousAttempt ? { recoveryFromAttemptId: previousAttempt.id } : {}) }, mission.fencingToken);
    this.repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
    const activeAttempt = this.repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
    const boundAttempt = this.repository.bindAttemptRuntime(activeAttempt.id, mission.fencingToken,
      { codexThreadId: threadAttempt.codexThreadId });
    const terminalOperations = operations.filter(operation => isOperationTerminal(operation.status));
    const lastCommitted = terminalOperations.filter(operation => operation.status === "COMPLETED").at(-1);
    const latestVerification = this.repository.latestVerificationResult(mission.id);
    const envelope = {
      schemaVersion: 2,
      missionId: mission.id,
      stepId: step.id,
      attemptId: boundAttempt.id,
      codexThreadId: threadAttempt.codexThreadId,
      threadSourceAttemptId: threadAttempt.id,
      recoveryReason,
      originalGoal: mission.goal,
      missionGoal: mission.goal,
      stepObjective: step.objective,
      toolResultCommitted: Boolean(lastCommitted),
      lastCommittedToolResult: lastCommitted ? { operationId: lastCommitted.id, toolName: lastCommitted.toolName,
        canonicalInputHash: lastCommitted.canonicalInputHash, outputHash: lastCommitted.outputHash,
        output: boundedOutput(lastCommitted.output, MAX_COMPONENT_RECOVERY_OUTPUT_CHARS) } : null,
      currentProgress: { totalOperations: operations.length, terminalOperations: terminalOperations.length,
        lastSafeCheckpointSeq: this.repository.getMission(mission.id)!.lastCheckpointSeq },
      unsatisfiedRequirements: (latestVerification?.gaps ?? []).slice(0, MAX_COMPONENT_RESUME_GAPS)
        .map(gap => ({ requirementId: gap.requirementId,
          reason: boundedOutput(gap.reason ?? gap.actual, MAX_COMPONENT_RECOVERY_OUTPUT_CHARS) })),
      completedOperations: terminalOperations.slice(-MAX_COMPONENT_RECOVERY_OPERATIONS).map(operation => ({ operationId: operation.id, toolName: operation.toolName,
        canonicalInputHash: operation.canonicalInputHash, outputHash: operation.outputHash,
        output: boundedOutput(operation.output, MAX_COMPONENT_RECOVERY_OUTPUT_CHARS) })),
      retryableOperations: operations.filter(operation => operation.status === "PREPARED" || operation.status === "FAILED").map(operation => ({
        operationId: operation.id, toolName: operation.toolName, canonicalInputHash: operation.canonicalInputHash,
        safetyClass: operation.safetyClass,
      })),
      lastSafeCheckpointSeq: this.repository.getMission(mission.id)!.lastCheckpointSeq,
      continuationNonce: randomBytes(16).toString("hex"),
    };
    this.repository.checkpoint({ missionId: mission.id, stepId: step.id, attemptId: activeAttempt.id,
      eventType: "MODEL_CONTINUATION", state: { missionEvent: "POST_TOOL_RECOVERY_STARTED", envelope } }, mission.fencingToken);
    mission = this.repository.getMission(mission.id)!;
    return {
      context: { mission, step: this.repository.listSteps(mission.id).find(candidate => candidate.id === step.id)!,
        attempt: this.repository.listAttempts(mission.id).find(candidate => candidate.id === activeAttempt.id)! },
      prompt: [
        "Continue the interrupted Mission from the durable recovery checkpoint below.",
        ...(operations.some(operation => isOperationTerminal(operation.status)) ? [
          "Every listed tool operation is terminal. Do not request or execute any of them again.",
          "Use their authoritative outputs to choose the next distinct operation or produce the final answer.",
        ] : [
          "No tool operation was dispatched before the component failure. Resume the original Mission goal.",
        ]),
        ...(operations.some(operation => operation.status === "PREPARED" || operation.status === "FAILED") ? [
          "Operations listed as retryable are READ_ONLY or IDEMPOTENT and may be requested again if still needed.",
        ] : []),
        "The runtime independently blocks duplicate operation dispatch.",
        "The Browser/transport component was disposable. Continue in the same Mission and same Codex thread from the last committed Tool Result.",
        "The runtime has not selected a command, path, tool, or strategy; use the normal Codex harness and model reasoning to choose the next action.",
        `<continuation_recovery_envelope>${JSON.stringify(envelope)}</continuation_recovery_envelope>`,
      ].join("\n"),
    };
  }

  prepareToolBatch(parsed: CodexParsedRequest, requests: BrokerToolRequest[], traceId: string): PreparedBatch | null {
    let context = this.resolve(parsed, true);
    if (!context) return null;
    const control = this.repository.getMissionControl(context.mission.id);
    if (control?.pauseRequested && !control.paused) {
      const current = this.repository.getMission(context.mission.id)!;
      const unsafeBoundary = this.repository.listOperations(current.id)
        .some(value => value.status === "DISPATCHING" || value.status === "DISPATCHED");
      const resumableBoundary = this.repository.listAttempts(current.id).some(value => Boolean(value.codexThreadId));
      if (!unsafeBoundary && resumableBoundary) this.repository.commitPause(current.id, current.fencingToken);
    }
    if (this.repository.getMissionControl(context.mission.id)?.paused
      || this.repository.getMissionControl(context.mission.id)?.pauseRequested) {
      throw new MissionRuntimeError("Mission is paused before tool dispatch", "mission_paused");
    }
    const leased = this.ensureLease(context.mission.id);
    if (!leased) return null;
    context = { ...context, mission: leased };
    const identity = extractChatGptTurnIdentity(parsed);
    this.repository.bindAttemptRuntime(context.attempt.id, context.mission.fencingToken, {
      codexThreadId: identity.threadId, codexTurnId: identity.turnId, traceId, browserTurnId: traceId,
    });
    const operations: MissionOperationRecord[] = [];
    const replayedCompleted: MissionOperationRecord[] = [];
    const replayedTerminal: MissionOperationRecord[] = [];
    let semanticGuard: PreparedBatch["semanticGuard"] = null;
    const durableOperations = this.repository.listOperations(context.mission.id);
    const semanticProgress = deriveAgentLoopProgress(this.repository.listCheckpoints(context.mission.id),
      this.repository.listAttempts(context.mission.id), new Date(), durableOperations);
    const conversationCwd = this.repository.database.getConversation(context.mission.conversationId)?.cwd;
    const preparedInputs: Array<{ request: BrokerToolRequest; input: Record<string, unknown>;
      canonicalInputHash: string; operationKey: string }> = [];
    for (const request of requests) {
      // tool_search only asks Codex to load deferred tool definitions. Codex returns a
      // tool_search_output (not a function_call_output), so it must never enter the
      // durable business-operation registry or OPERATION_RESOLUTION completion gate.
      if (isInternalProtocolTool(request.wireName)) continue;
      if (context.attempt.component === "verify-gap-repair") {
        assertRepairToolTargets(currentGapRepairPolicy(this.repository, context.mission.id), request);
      }
      const input = operationInput(request);
      const canonicalInputHash = sha256(input);
      const operationKey = `${context.step.id}:${request.wireName}:${canonicalInputHash}`;
      const current = this.repository.getOperationByKey(context.mission.id, operationKey);
      if (current && isOperationTerminal(current.status)) {
        replayedTerminal.push(current);
        if (current.status === "COMPLETED") replayedCompleted.push(current);
      } else if (classifyOperationSafety(request) === "READ_ONLY") {
        const rejected = findRejectedHypothesisReuse(input,
          semanticProgress.rejectedHypotheses.filter(hypothesis => hypothesis.occurrences >= 2), conversationCwd);
        if (rejected) {
          const authoritative = this.repository.getOperation(rejected.latestOperationId);
          if (authoritative && isOperationTerminal(authoritative.status)) {
            replayedTerminal.push(authoritative);
            if (authoritative.status === "COMPLETED") replayedCompleted.push(authoritative);
            semanticGuard = { attemptedToolName: request.wireName,
              attemptedCanonicalInputHash: canonicalInputHash, rejectedHypothesis: rejected };
          }
        }
      }
      preparedInputs.push({ request, input, canonicalInputHash, operationKey });
    }
    // A mixed Browser batch is not partially prepared while an exact terminal
    // identity is being reconciled. Otherwise a distinct sibling could be left
    // as a stale PREPARED operation if the next decision is final.
    if (replayedTerminal.length > 0) {
      return { context, operations, replayedCompleted, replayedTerminal, semanticGuard };
    }
    for (const preparedInput of preparedInputs) {
      const { request, input, canonicalInputHash, operationKey } = preparedInput;
      const operation = this.repository.prepareOperation({
        missionId: context.mission.id, stepId: context.step.id, attemptId: context.attempt.id,
        operationKey, toolName: request.wireName, canonicalInputHash,
        safetyClass: classifyOperationSafety(request), operationInput: input,
        expectedEffect: { relayCallId: request.callId },
      }, context.mission.fencingToken);
      if (isOperationTerminal(operation.status)) {
        replayedTerminal.push(operation);
        if (operation.status === "COMPLETED") replayedCompleted.push(operation);
      }
      else {
        if (operations.some(candidate => candidate.id === operation.id)) {
          throw new Error(`Duplicate Mission operation in one tool batch: ${operation.id}`);
        }
        const prepared = operation.status === "FAILED"
          && (operation.safetyClass === "READ_ONLY" || operation.safetyClass === "IDEMPOTENT")
          ? this.repository.reopenSafeOperation(operation.id, context.mission.fencingToken)
          : operation;
        operations.push(prepared);
      }
    }
    return { context, operations, replayedCompleted, replayedTerminal, semanticGuard };
  }

  prepareCodexAgentLoopTurn(missionId: string, operationIds: string[], at = new Date()): CodexAgentLoopTurnOutcome {
    let mission = this.ensureLease(missionId);
    if (!mission || !mission.currentStepId) {
      throw new MissionRuntimeError("Mission unavailable for Codex agent-loop handoff", "mission_unavailable");
    }
    const control = this.repository.getMissionControl(mission.id);
    if (control?.paused || control?.pauseRequested) {
      throw new MissionRuntimeError("Mission is paused before Codex agent-loop handoff", "mission_paused");
    }
    const requestedIds = [...new Set(operationIds)];
    const operations = requestedIds.map(operationId => this.repository.getOperation(operationId));
    if (operations.some(operation => !operation || operation.missionId !== mission!.id
      || !isOperationTerminal(operation.status))) {
      throw new MissionRuntimeError(
        "Codex agent-loop handoff referenced a non-terminal or foreign operation",
        "operation_state_conflict",
      );
    }
    const terminalOperations = operations as MissionOperationRecord[];
    const step = this.repository.listSteps(mission.id).find(candidate => candidate.id === mission!.currentStepId);
    if (!step) throw new MissionRuntimeError("Mission Step unavailable for Codex agent-loop handoff", "mission_step_unavailable");
    const attempts = this.repository.listAttempts(mission.id);
    const previousAttempt = attempts.find(candidate => candidate.id === step.currentAttemptId) ?? attempts.at(-1);
    if (!previousAttempt?.codexThreadId) {
      throw new MissionRuntimeError("Codex thread unavailable for agent-loop handoff", "codex_thread_unavailable");
    }
    const allOperations = this.repository.listOperations(mission.id);
    const progress = deriveAgentLoopProgress(this.repository.listCheckpoints(mission.id), attempts, at, allOperations);
    const turnOrdinal = attempts.filter(candidate => candidate.codexTurnId
      || candidate.component === "codex" || candidate.component === "codex-agent-loop-handoff"
      || candidate.component === "verify-gap-repair").length + 1;
    if (progress.terminalNoProgress) {
      const summary = `Codex produced ${progress.noProgressHandoffStreak} consecutive completed-operation`
        + ` reconciliations without new evidence, a semantically different strategy, subproblem advancement,`
        + ` contradiction resolution, or verifier advancement.`;
      this.repository.checkpoint({ missionId: mission.id, stepId: step.id, attemptId: previousAttempt.id,
        eventType: "MODEL_CONTINUATION", state: { missionEvent: "CODEX_AGENT_LOOP_NO_PROGRESS_TERMINAL",
          turnOrdinal, operationIds: terminalOperations.map(operation => operation.id),
          noProgressHandoffStreak: progress.noProgressHandoffStreak,
          lastMeaningfulProgressAt: progress.lastMeaningfulProgressAt,
          lastMeaningfulProgressSequence: progress.lastMeaningfulProgressSequence,
          progressAgeMs: progress.progressAgeMs, reason: summary } }, mission.fencingToken);
      if (["STARTED", "ACTIVE"].includes(previousAttempt.status)) {
        this.repository.markAttemptFailure(previousAttempt.id, "FAILED_TERMINAL", mission.fencingToken, {
          failureClass: "MODEL_STALL", failureCode: "mission_agent_loop_no_progress", failureSummary: summary,
        });
      }
      if (["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
        this.repository.transitionStep(step.id, "FAILED", mission.fencingToken);
      }
      mission = this.repository.getMission(mission.id)!;
      if (["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
        this.repository.transitionMission(mission.id, "FAILED_TERMINAL", mission.fencingToken);
      }
      return { action: "NO_PROGRESS_TERMINAL", missionId: mission.id, turnOrdinal,
        operationIds: terminalOperations.map(operation => operation.id), progress };
    }
    if (["STARTED", "ACTIVE"].includes(previousAttempt.status)) {
      this.repository.transitionAttempt(previousAttempt.id, "SUCCEEDED", mission.fencingToken);
    }
    if (step.status === "RECOVERING" || step.status === "VERIFYING") {
      this.repository.transitionStep(step.id, "RUNNING", mission.fencingToken);
    }
    mission = this.repository.getMission(mission.id)!;
    if (mission.status === "RECOVERING" || mission.status === "VERIFYING") {
      mission = this.repository.transitionMission(mission.id, "RUNNING", mission.fencingToken);
    }
    const attempt = this.repository.createAttempt({ missionId: mission.id, stepId: step.id,
      component: "codex-agent-loop-handoff", recoveryFromAttemptId: previousAttempt.id }, mission.fencingToken);
    this.repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
    let activeAttempt = this.repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
    activeAttempt = this.repository.bindAttemptRuntime(activeAttempt.id, mission.fencingToken,
      { codexThreadId: previousAttempt.codexThreadId });
    const evidence = terminalOperations.map(operation => {
      const outcome = classifyTerminalOperationOutcome(operation);
      return {
        operationId: operation.id,
        toolName: operation.toolName,
        canonicalInputHash: operation.canonicalInputHash,
        status: operation.status,
        outcome: outcome.outcome,
        exitCode: outcome.exitCode,
        input: boundedOutput(operation.input, MAX_AGENT_LOOP_SEMANTIC_EVIDENCE_FIELD_CHARS),
        outputHash: operation.outputHash,
        output: boundedOutput(operation.output, MAX_AGENT_LOOP_HANDOFF_FIELD_CHARS),
      };
    });
    const latestVerification = this.repository.latestVerificationResult(mission.id);
    const evidenceRow = (operation: MissionOperationRecord) => {
      const outcome = classifyTerminalOperationOutcome(operation);
      return { operationId: operation.id, toolName: operation.toolName,
        canonicalInputHash: operation.canonicalInputHash, status: operation.status,
        outcome: outcome.outcome, exitCode: outcome.exitCode,
        input: boundedOutput(operation.input, MAX_AGENT_LOOP_HANDOFF_FIELD_CHARS),
        outputHash: operation.outputHash,
        output: boundedOutput(operation.output, MAX_AGENT_LOOP_SEMANTIC_EVIDENCE_FIELD_CHARS) };
    };
    const successfulPriorEvidence = allOperations.filter(operation =>
      classifyTerminalOperationOutcome(operation).outcome === "TOOL_SUCCESS").slice(-4).map(evidenceRow);
    const recentFailureEvidence = allOperations.filter(operation =>
      classifyTerminalOperationOutcome(operation).outcome === "TASK_LEVEL_TOOL_FAILURE").slice(-8).map(evidenceRow);
    const envelope = { schemaVersion: 2, missionId: mission.id, codexThreadId: previousAttempt.codexThreadId,
      turnOrdinal, originalGoal: mission.goal, reason: "completed_operation_dispatch_guard",
      continuationMode: progress.mode,
      unsatisfiedGoal: mission.goal,
      progress: {
        handoffOrdinal: progress.totalHandoffs + 1,
        lastMeaningfulProgressAt: progress.lastMeaningfulProgressAt,
        lastMeaningfulProgressSequence: progress.lastMeaningfulProgressSequence,
        progressAgeMs: progress.progressAgeMs,
        noProgressHandoffStreak: progress.noProgressHandoffStreak,
        progressReset: progress.progressReset,
        semanticNoProgressDetected: progress.semanticNoProgressDetected,
        reusedRejectedHypothesis: progress.reusedRejectedHypothesis,
        rejectedHypotheses: progress.rejectedHypotheses,
        progressEventsSincePreviousHandoff: progress.progressEventsSincePreviousHandoff,
        totalToolOperations: allOperations.length,
        terminalToolOperations: allOperations.filter(operation => isOperationTerminal(operation.status)).length,
        recentOperationEvidence: allOperations.slice(-MAX_AGENT_LOOP_PROGRESS_OPERATIONS).map(operation => {
          const outcome = classifyTerminalOperationOutcome(operation);
          return { operationId: operation.id, toolName: operation.toolName,
            canonicalInputHash: operation.canonicalInputHash, status: operation.status,
            outcome: outcome.outcome, exitCode: outcome.exitCode, outputHash: operation.outputHash,
            ...(progress.mode === "NORMAL_CONTINUATION_TURN" ? {} : {
              input: boundedOutput(operation.input, MAX_AGENT_LOOP_HANDOFF_FIELD_CHARS),
              output: boundedOutput(operation.output, MAX_AGENT_LOOP_HANDOFF_FIELD_CHARS),
            }) };
        }),
      },
      successfulPriorEvidence,
      recentFailureEvidence,
      unsatisfiedRequirements: (latestVerification?.gaps ?? []).slice(0, MAX_AGENT_LOOP_UNSATISFIED_REQUIREMENTS)
        .map(gap => ({ requirementId: gap.requirementId, reason: boundedOutput(gap.reason ?? gap.actual,
          MAX_AGENT_LOOP_HANDOFF_FIELD_CHARS) })),
      reconciledOperationIdentities: evidence.map(operation => ({ operationId: operation.operationId,
        toolName: operation.toolName, canonicalInputHash: operation.canonicalInputHash,
        status: operation.status, outcome: operation.outcome, exitCode: operation.exitCode,
        outputHash: operation.outputHash })),
      lastToolResults: evidence.slice(-MAX_AGENT_LOOP_LAST_TOOL_RESULTS) };
    this.repository.checkpoint({ missionId: mission.id, stepId: step.id, attemptId: activeAttempt.id,
      eventType: "MODEL_CONTINUATION", state: { missionEvent: "CODEX_AGENT_LOOP_HANDOFF_STARTED",
        turnOrdinal, previousAttemptId: previousAttempt.id, operationIds: terminalOperations.map(operation => operation.id),
        operationOutputHashes: terminalOperations.map(operation => operation.outputHash),
        continuationMode: progress.mode, noProgressHandoffStreak: progress.noProgressHandoffStreak,
        handoffOrdinal: progress.totalHandoffs + 1,
        progressReset: progress.progressReset,
        semanticNoProgressDetected: progress.semanticNoProgressDetected,
        reusedRejectedHypothesis: progress.reusedRejectedHypothesis,
        lastMeaningfulProgressAt: progress.lastMeaningfulProgressAt,
        lastMeaningfulProgressSequence: progress.lastMeaningfulProgressSequence,
        progressAgeMs: progress.progressAgeMs } }, mission.fencingToken);
    const modeInstruction = progress.semanticNoProgressDetected
      ? "Start an autonomous semantic replan Turn now. A later canonical operation reused a hypothesis that an authoritative ToolOutput had already disproved. Treat rejectedHypotheses as contradictions, not as proposed repairs. Produce a semantically different strategy that does not rely on the rejected subject; the runtime has not selected the correct path, command, tool, or answer. Then perform a genuinely different business operation or return a truthful final answer."
      : progress.mode === "AUTONOMOUS_CONTINUATION_TURN"
      ? "Start a fresh autonomous continuation Turn. Re-evaluate the original goal, the usable durable evidence, rejected hypotheses, and unsatisfied requirements. Before emitting any tool call, compare its tool name and canonical input with reconciledOperationIdentities; the next business operation must have a different identity and must not reuse a rejected semantic hypothesis. A plan/status-only action may express a new strategy once, but it must be followed by a semantically different business operation or a truthful final answer."
      : progress.mode === "FORCE_REPLAN_TURN"
        ? "Re-plan from the original goal and the usable durable evidence before choosing the next action. Do not repeat any reconciled tool identity. Choose a different command, path, tool, or a truthful final answer."
        : "Continue the normal Codex agent loop from the durable evidence.";
    return {
      action: "CONTINUE",
      context: { mission: this.repository.getMission(mission.id)!,
        step: this.repository.listSteps(mission.id).find(candidate => candidate.id === step.id)!, attempt: activeAttempt },
      turnOrdinal,
      progress,
      prompt: [
        "Continue the same Mission in this same Codex thread.",
        "The preceding Codex Turn ended at a deterministic duplicate-dispatch guard; this is not a user request and not a component failure.",
        "Each operation below already reached a terminal Tool Item state. Its recorded input and real ToolOutput are authoritative.",
        "Do not physically execute the same tool plus canonical input again. Use the normal Codex agent loop to decide the next action.",
        "A nonzero tool exit is ordinary agent input. Read its stdout/stderr and continue autonomously; do not ask the user merely because a technical attempt failed.",
        "The runtime has not selected a corrected command, path, tool, or strategy.",
        "A new canonical operation identity by itself is not Mission progress. A handoff, status message, retry, model request, or repeated completed-operation reconciliation is also not progress.",
        "Only new durable evidence, a semantically different strategy or subproblem, contradiction resolution, state advancement, or verifier advancement is meaningful progress.",
        modeInstruction,
        `<codex_agent_loop_handoff>${JSON.stringify(envelope)}</codex_agent_loop_handoff>`,
      ].join("\n"),
    };
  }

  markBatchDispatched(batch: PreparedBatch): void {
    const control = this.repository.getMissionControl(batch.context.mission.id);
    if (control?.pauseRequested && !control.paused) {
      const current = this.repository.getMission(batch.context.mission.id)!;
      const unsafeBoundary = this.repository.listOperations(current.id)
        .some(value => value.status === "DISPATCHING" || value.status === "DISPATCHED");
      if (!unsafeBoundary) this.repository.commitPause(current.id, current.fencingToken);
    }
    if (this.repository.getMissionControl(batch.context.mission.id)?.paused
      || this.repository.getMissionControl(batch.context.mission.id)?.pauseRequested) {
      throw new MissionRuntimeError("Mission is paused at the final tool dispatch gate", "mission_paused");
    }
    for (const operation of batch.operations) {
      const current = this.repository.getOperation(operation.id);
      if (current?.status === "PREPARED") {
        this.repository.transitionOperation(operation.id, "DISPATCHING", batch.context.mission.fencingToken);
      }
      const dispatching = this.repository.getOperation(operation.id);
      if (dispatching?.status === "DISPATCHING") this.repository.transitionOperation(
        operation.id, "DISPATCHED", batch.context.mission.fencingToken);
    }
  }

  persistToolOutputs(parsed: CodexParsedRequest): PersistToolOutputsResult | null {
    let context = this.resolve(parsed, true);
    if (!context) return null;
    if (this.repository.getMissionControl(context.mission.id)?.paused) {
      return { context, pausedAtSafeCheckpoint: true, semanticHandoffOperationIds: [] };
    }
    const leased = this.ensureLease(context.mission.id);
    if (!leased) return null;
    context = { ...context, mission: leased };
    const persistedOperationIds: string[] = [];
    for (const item of rawInputItems(parsed)) {
      if (item.type !== "function_call_output" && item.type !== "custom_tool_call_output") continue;
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      if (!callId) continue;
      const operation = this.repository.listOperations(context.mission.id).find(candidate =>
        candidate.expectedEffect && typeof candidate.expectedEffect === "object"
        && (candidate.expectedEffect as Record<string, unknown>).relayCallId === callId);
      if (!operation || isOperationTerminal(operation.status)) continue;
      if (operation.status === "PREPARED") this.repository.transitionOperation(operation.id, "DISPATCHING", context.mission.fencingToken);
      const dispatched = this.repository.getOperation(operation.id)!;
      if (dispatched.status === "DISPATCHING") this.repository.transitionOperation(operation.id, "DISPATCHED", context.mission.fencingToken);
      const output = { callId, type: item.type, output: item.output ?? null, status: item.status ?? null };
      this.repository.transitionOperation(operation.id, "COMPLETED", context.mission.fencingToken, { output });
      persistedOperationIds.push(operation.id);
    }
    const control = this.repository.getMissionControl(context.mission.id);
    let pausedAtSafeCheckpoint = Boolean(control?.paused);
    if (control?.pauseRequested && !control.paused
      && !this.repository.listOperations(context.mission.id)
        .some(operation => operation.status === "DISPATCHING" || operation.status === "DISPATCHED")) {
      this.repository.commitPause(context.mission.id, context.mission.fencingToken);
      pausedAtSafeCheckpoint = true;
    }
    const durableOperations = this.repository.listOperations(context.mission.id);
    const semanticProgress = deriveAgentLoopProgress(this.repository.listCheckpoints(context.mission.id),
      this.repository.listAttempts(context.mission.id), new Date(), durableOperations);
    const repeatedOperationId = semanticProgress.reusedRejectedHypothesis?.latestOperationId;
    const semanticHandoffOperationIds = semanticProgress.semanticNoProgressDetected && repeatedOperationId
      && persistedOperationIds.includes(repeatedOperationId) ? [repeatedOperationId] : [];
    return { context, pausedAtSafeCheckpoint, semanticHandoffOperationIds };
  }

  hasCompletedSideEffect(missionId: string): boolean {
    return this.repository.listOperations(missionId).some(operation => operation.status === "COMPLETED"
      && operation.safetyClass !== "READ_ONLY");
  }

  canRecover(context: MissionContext, errorClass: PostToolRecoveryErrorClass): boolean {
    const unresolved = this.repository.listOperations(context.mission.id)
      .filter(operation => !isOperationTerminal(operation.status) && operation.status !== "FAILED");
    if (unresolved.length > 0) return false;
    const state = this.recoveryCounts(context.mission.id);
    return state.overall < DEFAULT_OVERALL_RECOVERY_BUDGET
      && (state.byError.get(errorClass) ?? 0) < DEFAULT_PER_ERROR_RECOVERY_BUDGET;
  }

  markRecoveryExhausted(context: MissionContext, errorClass: PostToolRecoveryErrorClass): void {
    let mission = this.ensureLease(context.mission.id);
    if (!mission || mission.status === "WAITING_USER") return;
    const latestAttempt = this.repository.listAttempts(mission.id).at(-1);
    if (latestAttempt?.component === "browser-continuation"
      && ["STARTED", "ACTIVE"].includes(latestAttempt.status)) {
      this.repository.transitionAttempt(latestAttempt.id, "FAILED_RECOVERABLE", mission.fencingToken);
    }
    const step = this.repository.listSteps(mission.id).find(candidate => candidate.id === context.step.id);
    if (step?.status === "RUNNING") {
      this.repository.transitionStep(step.id, "RECOVERING", mission.fencingToken);
    }
    mission = this.repository.getMission(mission.id)!;
    if (mission.status === "RUNNING") mission = this.repository.transitionMission(mission.id, "RECOVERING", mission.fencingToken);
    this.repository.checkpoint({ missionId: mission.id, stepId: context.step.id,
      eventType: "MODEL_CONTINUATION", state: { missionEvent: "POST_TOOL_RECOVERY_EXHAUSTED", errorClass,
        disposition: "COMPONENT_RECOVERY_REQUIRED", userDecisionRequired: false,
        overallRecoveryAttempts: this.recoveryCounts(mission.id).overall } }, mission.fencingToken);
  }

  startRecovery(context: MissionContext, input: {
    errorClass: PostToolRecoveryErrorClass; previousBrowserTurnId: string; newBrowserTurnId: string;
    modelRoute: string; effort: string; originalDecisionContextHash: string;
  }): ContinuationRecoveryEnvelope {
    const state = this.recoveryCounts(context.mission.id);
    state.overall += 1;
    state.byError.set(input.errorClass, (state.byError.get(input.errorClass) ?? 0) + 1);
    let mission = this.repository.getMission(context.mission.id)!;
    const currentStep = this.repository.listSteps(mission.id).find(step => step.id === context.step.id) ?? context.step;
    const previousAttempt = this.repository.listAttempts(mission.id)
      .find(attempt => attempt.id === currentStep.currentAttemptId)
      ?? this.repository.listAttempts(mission.id).at(-1)
      ?? context.attempt;
    if (["STARTED", "ACTIVE"].includes(previousAttempt.status)) {
      this.repository.transitionAttempt(previousAttempt.id, "FAILED_RECOVERABLE", mission.fencingToken);
    }
    if (mission.status === "RUNNING") mission = this.repository.transitionMission(mission.id, "RECOVERING", mission.fencingToken);
    const nextAttempt = this.repository.createAttempt({ missionId: mission.id, stepId: context.step.id, component: "browser-continuation",
      recoveryFromAttemptId: previousAttempt.id }, mission.fencingToken);
    this.repository.transitionAttempt(nextAttempt.id, "STARTED", mission.fencingToken);
    this.repository.transitionAttempt(nextAttempt.id, "ACTIVE", mission.fencingToken);
    this.repository.bindAttemptRuntime(nextAttempt.id, mission.fencingToken, { browserTurnId: input.newBrowserTurnId, traceId: input.newBrowserTurnId });
    const completed = this.repository.listOperations(mission.id)
      .filter(operation => operation.status === "COMPLETED")
      .slice(-MAX_COMPONENT_RECOVERY_OPERATIONS);
    const envelope: ContinuationRecoveryEnvelope = {
      schemaVersion: 1, missionId: mission.id, stepId: context.step.id, attemptId: nextAttempt.id,
      previousBrowserTurnId: input.previousBrowserTurnId, newBrowserTurnId: input.newBrowserTurnId,
      modelRoute: input.modelRoute, effort: input.effort,
      originalDecisionContextHash: input.originalDecisionContextHash,
      completedOperations: completed.map(operation => ({
        operationId: operation.id, toolName: operation.toolName, canonicalInputHash: operation.canonicalInputHash,
        outputHash: operation.outputHash!, output: boundedOutput(operation.output, MAX_COMPONENT_RECOVERY_OUTPUT_CHARS),
      })),
      lastSafeCheckpointSeq: this.repository.getMission(mission.id)!.lastCheckpointSeq,
      continuationNonce: randomBytes(16).toString("hex"), recoveryAttempt: state.overall, errorClass: input.errorClass,
    };
    this.repository.checkpoint({ missionId: mission.id, stepId: context.step.id, attemptId: nextAttempt.id,
      eventType: "MODEL_CONTINUATION", state: { missionEvent: "POST_TOOL_RECOVERY_STARTED", envelope } }, mission.fencingToken);
    return envelope;
  }

  finishRecovery(envelope: ContinuationRecoveryEnvelope, success: boolean): void {
    const mission = this.ensureLease(envelope.missionId);
    if (!mission) return;
    const attempt = this.repository.listAttempts(mission.id).find(candidate => candidate.id === envelope.attemptId);
    if (attempt && ["STARTED", "ACTIVE"].includes(attempt.status)) {
      this.repository.transitionAttempt(attempt.id, success ? "SUCCEEDED" : "FAILED_RECOVERABLE", mission.fencingToken);
    }
    this.repository.checkpoint({ missionId: mission.id, stepId: envelope.stepId, attemptId: envelope.attemptId,
      eventType: "MODEL_CONTINUATION", state: { missionEvent: success ? "POST_TOOL_RECOVERY_SUCCEEDED" : "POST_TOOL_RECOVERY_FAILED",
        recoveryAttempt: envelope.recoveryAttempt, errorClass: envelope.errorClass } }, mission.fencingToken);
    if (success && mission.status === "RECOVERING") this.repository.transitionMission(mission.id, "RUNNING", mission.fencingToken);
  }

  private resolve(parsed: CodexParsedRequest, includePaused = false): MissionContext | null {
    const identity = extractChatGptTurnIdentity(parsed);
    let cwd: string | undefined;
    try { cwd = extractChatGptTurnEnvironment(parsed).cwd; } catch {}
    return this.repository.findActiveMissionContext({ threadId: identity.threadId, cwd }, { includePaused });
  }

  async waitBeforeRecovery(errorClass: PostToolRecoveryErrorClass, attempt: number): Promise<void> {
    await (this.options.sleep ?? Bun.sleep)(postToolRecoveryBackoffMs(errorClass, attempt));
  }

  private recoveryCounts(missionId: string): { overall: number; byError: Map<PostToolRecoveryErrorClass, number> } {
    const byError = new Map<PostToolRecoveryErrorClass, number>();
    let overall = 0;
    for (const checkpoint of this.repository.listCheckpoints(missionId)) {
      if (!checkpoint.state || typeof checkpoint.state !== "object" || Array.isArray(checkpoint.state)) continue;
      const state = checkpoint.state as Record<string, unknown>;
      if (state.missionEvent === "POST_TOOL_RECOVERY_SUCCEEDED") {
        // Per-error limits apply to one failure episode; a successful fresh
        // BrowserTurn ends that episode, while the overall Mission count stays.
        byError.clear();
        continue;
      }
      if (state.missionEvent !== "POST_TOOL_RECOVERY_STARTED") continue;
      const envelope = state.envelope;
      if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) continue;
      const errorClass = (envelope as Record<string, unknown>).errorClass;
      if (errorClass !== "capacity" && errorClass !== "confirmed_stall"
        && errorClass !== "temporary_generation" && errorClass !== "transport_disconnect") continue;
      overall += 1;
      byError.set(errorClass, (byError.get(errorClass) ?? 0) + 1);
    }
    return { overall, byError };
  }

  renewOwnedLeases(at = new Date()): number {
    let renewed = 0;
    for (const mission of this.repository.listRecoverableMissions()) {
      if (mission.ownerInstanceId !== this.instanceId) continue;
      try {
        this.repository.renewMissionLease(mission.id, this.instanceId, mission.fencingToken, this.leaseMs, at);
        renewed += 1;
      } catch {}
    }
    return renewed;
  }

  ensureMissionLease(missionId: string): MissionRecord | null {
    return this.ensureLease(missionId);
  }

  private ensureLease(missionId: string): MissionRecord | null {
    const mission = this.repository.getMission(missionId);
    if (!mission) return null;
    const at = new Date();
    if (mission.ownerInstanceId === this.instanceId && mission.leaseExpiresAt && mission.leaseExpiresAt > at.toISOString()) return mission;
    try { return this.repository.acquireMissionLease(missionId, this.instanceId, this.leaseMs, at); } catch { return null; }
  }

  private findCommandOperation(missionId: string, command: string): MissionOperationRecord | null {
    const exactHash = sha256({ command });
    return [...this.repository.listOperations(missionId)].reverse().find(operation =>
      operation.canonicalInputHash === exactHash
      || (operation.input && typeof operation.input === "object"
        && (operation.input as Record<string, unknown>).command === command)) ?? null;
  }
}

export function classifyPostToolRecoveryError(error: unknown): PostToolRecoveryErrorClass | null {
  const value = error as { code?: unknown; message?: unknown };
  const code = typeof value?.code === "string" ? value.code : "";
  const message = typeof value?.message === "string" ? value.message : String(error ?? "");
  if (/capacity/i.test(code) || /selected model is at capacity/i.test(message)) return "capacity";
  if (code === "chatgpt_browser_idle_timeout") return "confirmed_stall";
  if (code === "chatgpt_transient_generation_error" || /something went wrong/i.test(message)) return "temporary_generation";
  if (code === "chatgpt_browser_transport_error" || /transport|disconnect|page_crash/i.test(code)
    || /browser page crashed|browser disconnected|tab was closed/i.test(message)) return "transport_disconnect";
  return null;
}

export function postToolRecoveryBackoffMs(errorClass: PostToolRecoveryErrorClass, attempt: number): number {
  const base = errorClass === "capacity" ? 5_000 : errorClass === "confirmed_stall" ? 1_000 : 500;
  return Math.min(30_000, base * (2 ** Math.max(0, attempt - 1)));
}

export const phase3RuntimeInstanceId = `phase3-${process.pid}-${randomUUID()}`;
let activeCoordinator: PostToolRecoveryCoordinator | undefined;

export function installPostToolRecoveryCoordinator(coordinator: PostToolRecoveryCoordinator | undefined): void {
  activeCoordinator = coordinator;
}

export function postToolRecoveryCoordinator(): PostToolRecoveryCoordinator | undefined {
  return activeCoordinator;
}

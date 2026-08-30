import type { MissionOperationRecord } from "../mission/types";
import type { PostToolRecoveryCoordinator } from "../mission/post-tool-recovery";
import type { MissionRepository } from "../mission/repository";
import { RepairEvidenceAnalyzer, classifyRepairFailure, isSuccessfulRepairVerification,
  sameRepairDiagnostic, type RepairDiagnosticClass, type RepairFailureEvidence,
  type RepairStrategy } from "./repair-evidence-analyzer";

export const AUTONOMOUS_REPAIR_MAX_LEVEL = 3 as const;

export interface AutonomousRepairToolPolicy {
  sourceOperationId: string;
  repairLevel: number;
  prohibitedToolNames: string[];
}

function normalizedToolNames(values: readonly unknown[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string")
    .map(value => value.trim().toLowerCase()).filter(Boolean))].sort();
}

function activeRepairSequenceStates(
  repository: Pick<MissionRepository, "listCheckpoints">,
  missionId: string,
): Record<string, unknown>[] {
  const states = repository.listCheckpoints(missionId).map(checkpoint => checkpoint.state)
    .filter((state): state is Record<string, unknown> => Boolean(state
      && typeof state === "object" && !Array.isArray(state)));
  let convergenceIndex = -1;
  for (let index = states.length - 1; index >= 0; index -= 1) {
    if (states[index]!.missionEvent === "AUTONOMOUS_REPAIR_CONVERGED") {
      convergenceIndex = index;
      break;
    }
  }
  return states.slice(convergenceIndex + 1)
    .filter(state => state.missionEvent === "AUTONOMOUS_REPAIR_ESCALATED");
}

/**
 * Return the currently active durable tool boundary for one repair sequence.
 *
 * Prompts remain useful guidance for Codex, but they are not an authorization
 * boundary. Native Browser turns can be handed back to the same Codex thread,
 * so the dispatch layer must be able to recover this policy from Mission
 * checkpoints instead of relying on text from the preceding handoff.
 */
export function currentAutonomousRepairToolPolicy(
  repository: Pick<MissionRepository, "listCheckpoints">,
  missionId: string,
): AutonomousRepairToolPolicy | null {
  const states = activeRepairSequenceStates(repository, missionId);
  const prohibitedToolNames = normalizedToolNames(states.flatMap(state => (
    Array.isArray(state.prohibitedToolNames) ? state.prohibitedToolNames : []
  )));
  if (!prohibitedToolNames.length) return null;
  const source = [...states].reverse().find(state => Array.isArray(state.prohibitedToolNames)
    && normalizedToolNames(state.prohibitedToolNames).length > 0)!;
  return {
    sourceOperationId: typeof source.sourceOperationId === "string" ? source.sourceOperationId : "",
    repairLevel: Math.max(0, ...states.map(state => Number.isFinite(Number(state.repairLevel))
      ? Number(state.repairLevel) : 0)),
    prohibitedToolNames,
  };
}

/**
 * A structural tool-use policy that is present before a native Codex turn
 * starts. Browser-native tool continuations can complete several operations
 * before the controller regains a turn boundary, so the single Codex agent
 * must be able to enforce the same bounded policy from authoritative Tool
 * Results inside that turn. No code, path, or technical solution is supplied.
 */
export const AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY = [
  "Bounded patch-format repair policy for this native Codex turn:",
  "Track patch-format failures only from authoritative Tool Results; Codex remains the only semantic agent.",
  "After the first apply_patch format failure, you may generate one new patch after accounting for the error.",
  "After the second apply_patch format failure in the same repair sequence, apply_patch is prohibited for the remainder of that sequence, even with different patch text.",
  "At that point, use Get-Content to read each existing affected file in full; if a target does not exist, confirm that absence with a read-only filesystem inspection.",
  "The next mutation must use a non-patch mechanism chosen by Codex: a whole-file rewrite or a Python file-editing script.",
  "Do not make a third apply_patch call in that repair sequence. Reread the result and rerun the real tests after the non-patch mutation.",
  "For any non-patch mutation mechanism, two failures with the same authoritative diagnostic prohibit repeating that same structural mechanism; reread, retest, and let Codex choose a genuinely different mechanism.",
  "When authoritative readback shows that literal leading whitespace was collapsed, do not send another multiline literal or line list that represents indentation with literal runs of spaces.",
  "Choose a transport-safe representation whose indentation is constructed without literal leading-space runs (for example escaped character sequences, encoded bytes, or runtime repetition); Codex still chooses the content and command.",
  "An exit code of zero with zero tests executed is not successful verification.",
].join("\n");

export type AutonomousRepairEscalationDecision =
  | { action: "NONE" }
  | { action: "CONVERGED"; sourceOperationId: string; repairLevel: number;
    retrospectiveSourceOperationId?: string }
  | {
    action: "REMIND";
    level: 1 | 2 | 3;
    sourceOperationId: string;
    toolName: string;
    errorClass: string;
    diagnosticClass: RepairDiagnosticClass;
    strategy: RepairStrategy;
    targetKeys: string[];
    sameFailureCount: number;
    sameDiagnosticCount: number;
    fileStateRead: boolean;
    verificationRerun: boolean;
    patchRetryAllowed: boolean;
    prohibitedToolNames: string[];
    prompt: string;
  }
  | {
    action: "CONTINUE";
    level: 1 | 2 | 3;
    sourceOperationId: string;
    toolName: string;
    errorClass: string;
    diagnosticClass: RepairDiagnosticClass;
    strategy: RepairStrategy;
    targetKeys: string[];
    sameFailureCount: number;
    sameDiagnosticCount: number;
    fileStateRead: boolean;
    verificationRerun: boolean;
    patchRetryAllowed: boolean;
    prohibitedToolNames: string[];
    prompt: string;
  }
  | {
    action: "WAITING_USER";
    level: 4;
    sourceOperationId: string;
    toolName: string;
    errorClass: string;
    diagnosticClass: RepairDiagnosticClass;
    strategy: RepairStrategy;
    targetKeys: string[];
    sameFailureCount: number;
    sameDiagnosticCount: number;
    prohibitedToolNames: string[];
    reasonCode: "REPAIR_STRATEGY_ESCALATION_EXHAUSTED";
  };

interface DurableEscalationState {
  missionEvent: "AUTONOMOUS_REPAIR_ESCALATED";
  repairLevel: number;
  sourceOperationId: string;
  toolName: string;
  errorClass: string;
  diagnosticClass?: RepairDiagnosticClass;
  strategy?: RepairStrategy;
  targetKeys?: string[];
  sameFailureCount: number;
  sameDiagnosticCount?: number;
}

function isDurableEscalationState(state: unknown): state is DurableEscalationState {
  if (!state || typeof state !== "object") return false;
  const value = state as Record<string, unknown>;
  return value.missionEvent === "AUTONOMOUS_REPAIR_ESCALATED"
    && typeof value.repairLevel === "number" && typeof value.sourceOperationId === "string"
    && typeof value.toolName === "string" && typeof value.errorClass === "string"
    && typeof value.sameFailureCount === "number";
}

function escalationPrompt(input: RepairFailureEvidence, level: 1 | 2 | 3, evidence: {
  sameFailureCount: number;
  sameDiagnosticCount: number;
  fileStateRead: boolean;
  verificationRerun: boolean;
  prohibitedToolNames?: string[];
}): string {
  const targetScope = input.targetKeys.length ? input.targetKeys.join(", ") : "unresolved from structural evidence";
  const patchToolProhibited = input.diagnosticClass === "PATCH_FORMAT_ERROR" && evidence.sameFailureCount >= 2;
  const applyPatchProhibited = normalizedToolNames(evidence.prohibitedToolNames ?? []).includes("apply_patch");
  const header = [
    "Autonomous repair evidence signal (structural control-layer evidence only).",
    `Level: ${level}.`,
    `The authoritative Tool Result for operation ${input.operation.id} reports ${input.errorClass}.`,
    `Observed diagnostic class: ${input.diagnosticClass}.`,
    `Observed target scope: ${targetScope}.`,
    `Observed failed mechanism: ${input.strategy}.`,
    `Same target + diagnostic + mechanism failures: ${evidence.sameFailureCount}.`,
    `Same target + diagnostic failures across mechanisms: ${evidence.sameDiagnosticCount}.`,
    ...(evidence.prohibitedToolNames?.length ? [
      `Cumulative repair-sequence tool policy: ${evidence.prohibitedToolNames.join(", ")} is prohibited until an authoritative AUTONOMOUS_REPAIR_CONVERGED checkpoint is recorded.`,
      "This boundary persists across diagnostic changes inside the same unresolved repair sequence.",
    ] : []),
    "The runtime has not interpreted the code or selected a technical solution. Codex remains the only semantic agent.",
  ];
  if (level === 1) return [...header,
    ...(applyPatchProhibited ? [
      "Use one non-patch repair mechanism selected by Codex; apply_patch remains prohibited by the cumulative repair-sequence policy.",
    ] : [
      "Use a patch-level repair once, after accounting for the authoritative Tool Result; do not replay byte-identical tool input.",
    ]),
    "After the mutation, reread the affected state and run the relevant test or verification command.",
  ].join("\n");
  if (level === 2) return [...header,
    `Latest file state reacquired since the prior failed repair: ${evidence.fileStateRead}.`,
    `Latest verification rerun since the prior failed repair: ${evidence.verificationRerun}.`,
    ...(patchToolProhibited ? [
      "REPAIR TOOL POLICY: apply_patch is prohibited for the remainder of this repair sequence. Do not call apply_patch again, even with different patch text.",
      "Your next action must use read-only shell tools: use Get-Content to read every existing affected file in full; for a target that does not exist, confirm that absence with a read-only filesystem inspection.",
      "After collecting that evidence, use a non-patch mutation mechanism chosen by Codex, such as a whole-file rewrite or a Python file-editing script. The file content and technical solution remain Codex decisions.",
    ] : [
      "Before another mutation, use read-only tools to read the latest affected file state and rerun the relevant test to obtain the current authoritative error.",
      "Then analyze that current evidence and rewrite the complete affected function or equivalent smallest complete structural unit. Do not repeat the failed patch input.",
    ]),
    "Reread the result and rerun the test after the change. Codex chooses the content, command, and technical fix.",
  ].join("\n");
  return [...header,
    `Latest file state reacquired since the prior failed repair: ${evidence.fileStateRead}.`,
    `Latest verification rerun since the prior failed repair: ${evidence.verificationRerun}.`,
    "Before mutating, reread the complete affected file and rerun the relevant test so the latest diagnostic is authoritative.",
    ...(patchToolProhibited ? [
      "REPAIR TOOL POLICY: apply_patch remains prohibited for this repair sequence. Do not call apply_patch again under any spelling, framing, or changed patch payload.",
      "Use a non-patch whole-file rewrite or a Python file-editing script. Then use Get-Content to reread the complete result and rerun the relevant test.",
    ] : [
      "Do not repeat the patch or partial-function mechanism. Rewrite the complete affected file using a structurally different, whitespace-preserving mechanism, then reread it and rerun the test.",
    ]),
    ...(input.diagnosticClass === "INDENTATION_ERROR" ? [
      "The authoritative diagnostic is whitespace-sensitive. Do not reuse a multiline literal or serializer whose Tool Result readback lost required leading whitespace.",
      "If readback shows literal leading whitespace was collapsed, do not use another multiline literal or line list whose indentation is carried as literal runs of leading spaces.",
      "Choose a transport-safe whitespace-preserving serialization mechanism whose indentation is constructed without literal leading-space runs, such as escaped character sequences, encoded bytes, or runtime repetition.",
      "Codex must choose the representation, file content, command, and technical fix; the runtime does not choose code semantics.",
    ] : []),
    "Codex must choose all content, commands, paths, and the technical solution; the runtime only requires a different structural repair level.",
  ].join("\n");
}

/**
 * A thin, durable control-layer guard against an endlessly repeated repair
 * mechanism. Codex still owns every semantic choice. Mission Runtime remains
 * responsible only for persistence, fencing, and the WAITING_USER boundary.
 */
export class AutonomousRepairEscalationLayer {
  constructor(readonly recovery: PostToolRecoveryCoordinator,
    readonly evidenceAnalyzer = new RepairEvidenceAnalyzer()) {}

  private latestRepairState(missionId: string): Record<string, unknown> | undefined {
    return this.recovery.repository.listCheckpoints(missionId).reverse().map(checkpoint => checkpoint.state)
      .find((state): state is Record<string, unknown> => Boolean(state && typeof state === "object"
        && ["AUTONOMOUS_REPAIR_ESCALATED", "AUTONOMOUS_REPAIR_CONVERGED"]
          .includes(String((state as Record<string, unknown>).missionEvent))));
  }

  private successfulRepairAfter(missionId: string, sourceOperationId: string): MissionOperationRecord | null {
    const operations = this.recovery.repository.listOperations(missionId);
    const sourceIndex = operations.findIndex(operation => operation.id === sourceOperationId);
    if (sourceIndex < 0) return null;
    return operations.slice(sourceIndex + 1).find(isSuccessfulRepairVerification) ?? null;
  }

  assessCandidateFinal(missionId: string): Extract<AutonomousRepairEscalationDecision, { action: "CONVERGED" }>
    | Extract<AutonomousRepairEscalationDecision, { action: "NONE" }> {
    const latestRepairState = this.latestRepairState(missionId);
    if (!latestRepairState || latestRepairState.missionEvent !== "AUTONOMOUS_REPAIR_ESCALATED") {
      const operations = this.recovery.repository.listOperations(missionId);
      const currentFailure = [...operations].reverse().map(classifyRepairFailure)
        .find((value): value is RepairFailureEvidence => Boolean(value));
      if (!currentFailure || currentFailure.diagnosticClass !== "PATCH_FORMAT_ERROR"
        || currentFailure.strategy !== "PATCH") return { action: "NONE" };
      const evidence = this.evidenceAnalyzer.analyze(operations, currentFailure);
      if (evidence.sameFailureCount < 2) return { action: "NONE" };
      const successful = this.successfulRepairAfter(missionId, currentFailure.operation.id);
      if (!successful) return { action: "NONE" };
      return { action: "CONVERGED", sourceOperationId: successful.id,
        repairLevel: Math.min(AUTONOMOUS_REPAIR_MAX_LEVEL, evidence.sameFailureCount),
        retrospectiveSourceOperationId: currentFailure.operation.id };
    }
    const sourceOperationId = String(latestRepairState.sourceOperationId ?? "");
    const successful = this.successfulRepairAfter(missionId, sourceOperationId);
    if (!successful) return { action: "NONE" };
    return { action: "CONVERGED", sourceOperationId: successful.id,
      repairLevel: Number(latestRepairState.repairLevel ?? 0) };
  }

  assess(missionId: string, operationIds: readonly string[]): AutonomousRepairEscalationDecision {
    const repository = this.recovery.repository;
    const supplied = new Set(operationIds);
    const operations = repository.listOperations(missionId);
    const suppliedOperations = operations.filter(operation => supplied.has(operation.id));
    const latestSupplied = suppliedOperations.at(-1);
    if (!latestSupplied) return { action: "NONE" };
    const latestRepairState = this.latestRepairState(missionId);
    const prior = isDurableEscalationState(latestRepairState) ? latestRepairState : undefined;
    const inheritedProhibitedToolNames = currentAutonomousRepairToolPolicy(repository, missionId)
      ?.prohibitedToolNames ?? [];
    const currentFailure = [...suppliedOperations].reverse().map(classifyRepairFailure)
      .find((value): value is RepairFailureEvidence => Boolean(value)) ?? null;
    if (currentFailure) {
      const successfulAfterCurrentFailure = this.successfulRepairAfter(missionId, currentFailure.operation.id);
      if (successfulAfterCurrentFailure) {
        return { action: "CONVERGED", sourceOperationId: successfulAfterCurrentFailure.id,
          repairLevel: prior?.repairLevel ?? 0 };
      }
    }
    if (!currentFailure) {
      const successful = prior ? this.successfulRepairAfter(missionId, prior.sourceOperationId) : null;
      if (prior && successful) {
        return { action: "CONVERGED", sourceOperationId: successful.id, repairLevel: prior.repairLevel };
      }
      // A read-only or duplicate-operation reconciliation does not converge an
      // active repair sequence. Keep its durable structural policy in every
      // subsequent same-thread handoff until a verified repair converges it.
      // Without this reminder, the next turn sees only the duplicate guard and
      // can repeatedly request the same stale read while the patch prohibition
      // and required alternate mutation mechanism silently disappear.
      const source = prior ? operations.find(operation => operation.id === prior.sourceOperationId) : undefined;
      const sourceFailure = source ? classifyRepairFailure(source) : null;
      if (prior && sourceFailure) {
        const evidence = this.evidenceAnalyzer.analyze(operations, sourceFailure);
        const level = Math.max(1, Math.min(AUTONOMOUS_REPAIR_MAX_LEVEL, prior.repairLevel)) as 1 | 2 | 3;
        const prohibitedToolNames = normalizedToolNames([
          ...inheritedProhibitedToolNames,
          ...(sourceFailure.diagnosticClass === "PATCH_FORMAT_ERROR" && evidence.sameFailureCount >= 2
            ? ["apply_patch"] : []),
        ]);
        const patchRetryAllowed = !prohibitedToolNames.includes("apply_patch");
        return {
          action: "REMIND", level, sourceOperationId: sourceFailure.operation.id,
          toolName: sourceFailure.operation.toolName, errorClass: sourceFailure.errorClass,
          diagnosticClass: sourceFailure.diagnosticClass, strategy: sourceFailure.strategy,
          targetKeys: sourceFailure.targetKeys, sameFailureCount: evidence.sameFailureCount,
          sameDiagnosticCount: evidence.sameDiagnosticCount,
          fileStateRead: evidence.fileStateReadAfterPriorFailure,
          verificationRerun: evidence.verificationRerunAfterPriorFailure,
          patchRetryAllowed, prohibitedToolNames,
          prompt: escalationPrompt(sourceFailure, level, {
            sameFailureCount: evidence.sameFailureCount,
            sameDiagnosticCount: evidence.sameDiagnosticCount,
            fileStateRead: evidence.fileStateReadAfterPriorFailure,
            verificationRerun: evidence.verificationRerunAfterPriorFailure,
            prohibitedToolNames,
          }),
        };
      }
      return { action: "NONE" };
    }
    if (prior?.sourceOperationId === currentFailure.operation.id) return { action: "NONE" };

    const convergenceSource = latestRepairState && (latestRepairState as Record<string, unknown>).missionEvent === "AUTONOMOUS_REPAIR_CONVERGED"
      ? String((latestRepairState as Record<string, unknown>).sourceOperationId ?? "") : "";
    const convergenceIndex = convergenceSource ? operations.findIndex(operation => operation.id === convergenceSource) : -1;
    const sequence = operations.slice(convergenceIndex + 1);
    const priorFailure = prior ? operations.map(classifyRepairFailure)
      .find(value => value?.operation.id === prior.sourceOperationId) ?? null : null;
    const sameDiagnosticSequence = priorFailure ? sameRepairDiagnostic(priorFailure, currentFailure) : false;
    const effectivePrior = sameDiagnosticSequence ? prior : undefined;
    const evidence = this.evidenceAnalyzer.analyze(sequence, currentFailure, effectivePrior?.sourceOperationId);
    const priorLevel = effectivePrior?.repairLevel ?? 0;
    const evidenceCollectionFailure = currentFailure.strategy === "READ_ONLY_INSPECTION"
      || currentFailure.strategy === "TEST_EXECUTION";
    if (priorLevel >= AUTONOMOUS_REPAIR_MAX_LEVEL && !evidenceCollectionFailure) {
      const prohibitedToolNames = normalizedToolNames(inheritedProhibitedToolNames);
      return { action: "WAITING_USER", level: 4, sourceOperationId: currentFailure.operation.id,
        toolName: currentFailure.operation.toolName, errorClass: currentFailure.errorClass,
        diagnosticClass: currentFailure.diagnosticClass, strategy: currentFailure.strategy,
        targetKeys: currentFailure.targetKeys, sameFailureCount: evidence.sameFailureCount,
        sameDiagnosticCount: evidence.sameDiagnosticCount,
        prohibitedToolNames,
        reasonCode: "REPAIR_STRATEGY_ESCALATION_EXHAUSTED" };
    }
    // The failure count is durable evidence, even when several tool attempts
    // happened before the controller regained a completed-turn boundary.
    // Patch-format failure #2 disables patch for the sequence; #3 therefore
    // requires the whole-file/non-patch structural level immediately.
    const patchFailureLevel = currentFailure.diagnosticClass === "PATCH_FORMAT_ERROR"
      && currentFailure.strategy === "PATCH"
      ? evidence.sameFailureCount >= 3 ? 3 : evidence.sameFailureCount >= 2 ? 2 : 1
      : 1;
    const initialLevel = evidence.sameFailureCount >= 2 ? 2 : 1;
    const level = Math.min(AUTONOMOUS_REPAIR_MAX_LEVEL,
      Math.max(priorLevel > 0 ? priorLevel + 1 : initialLevel, patchFailureLevel)) as 1 | 2 | 3;
    const prohibitedToolNames = normalizedToolNames([
      ...inheritedProhibitedToolNames,
      ...(currentFailure.diagnosticClass === "PATCH_FORMAT_ERROR" && evidence.sameFailureCount >= 2
        ? ["apply_patch"] : []),
    ]);
    const patchRetryAllowed = !prohibitedToolNames.includes("apply_patch");
    return { action: "CONTINUE", level, sourceOperationId: currentFailure.operation.id,
      toolName: currentFailure.operation.toolName, errorClass: currentFailure.errorClass,
      diagnosticClass: currentFailure.diagnosticClass, strategy: currentFailure.strategy,
      targetKeys: currentFailure.targetKeys, sameFailureCount: evidence.sameFailureCount,
      sameDiagnosticCount: evidence.sameDiagnosticCount,
      fileStateRead: evidence.fileStateReadAfterPriorFailure,
      verificationRerun: evidence.verificationRerunAfterPriorFailure,
      patchRetryAllowed,
      prohibitedToolNames,
      prompt: escalationPrompt(currentFailure, level, {
        sameFailureCount: evidence.sameFailureCount, sameDiagnosticCount: evidence.sameDiagnosticCount,
        fileStateRead: evidence.fileStateReadAfterPriorFailure,
        verificationRerun: evidence.verificationRerunAfterPriorFailure,
        prohibitedToolNames,
      }) };
  }

  recordContinuation(missionId: string, decision: Extract<AutonomousRepairEscalationDecision, { action: "CONTINUE" }>,
    attemptId?: string): void {
    const mission = this.recovery.repository.getMission(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    this.recovery.repository.checkpoint({ missionId,
      ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      ...(attemptId ? { attemptId } : {}), operationId: decision.sourceOperationId,
      eventType: "MODEL_CONTINUATION", state: {
        schemaVersion: 1, missionEvent: "AUTONOMOUS_REPAIR_ESCALATED", repairLevel: decision.level,
        sourceOperationId: decision.sourceOperationId, toolName: decision.toolName,
        errorClass: decision.errorClass, diagnosticClass: decision.diagnosticClass,
        repairStrategy: decision.strategy, targetKeys: decision.targetKeys,
        sameFailureCount: decision.sameFailureCount, sameDiagnosticCount: decision.sameDiagnosticCount,
        fileStateRead: decision.fileStateRead, verificationRerun: decision.verificationRerun,
        patchRetryAllowed: decision.patchRetryAllowed, prohibitedToolNames: decision.prohibitedToolNames,
        sameThreadRequired: true, semanticDecisionOwner: "CODEX",
      } }, mission.fencingToken);
  }

  recordRetrospectiveEscalation(missionId: string, sourceOperationId: string, attemptId?: string): void {
    const operations = this.recovery.repository.listOperations(missionId);
    const source = operations.find(operation => operation.id === sourceOperationId);
    const failure = source ? classifyRepairFailure(source) : null;
    if (!failure || failure.diagnosticClass !== "PATCH_FORMAT_ERROR" || failure.strategy !== "PATCH") return;
    const evidence = this.evidenceAnalyzer.analyze(operations, failure);
    if (evidence.sameFailureCount < 2) return;
    const level = Math.min(AUTONOMOUS_REPAIR_MAX_LEVEL, evidence.sameFailureCount) as 2 | 3;
    this.recordContinuation(missionId, {
      action: "CONTINUE", level, sourceOperationId: failure.operation.id,
      toolName: failure.operation.toolName, errorClass: failure.errorClass,
      diagnosticClass: failure.diagnosticClass, strategy: failure.strategy,
      targetKeys: failure.targetKeys, sameFailureCount: evidence.sameFailureCount,
      sameDiagnosticCount: evidence.sameDiagnosticCount,
      fileStateRead: evidence.fileStateReadAfterPriorFailure,
      verificationRerun: evidence.verificationRerunAfterPriorFailure,
      patchRetryAllowed: false, prohibitedToolNames: ["apply_patch"],
      prompt: escalationPrompt(failure, level, {
        sameFailureCount: evidence.sameFailureCount, sameDiagnosticCount: evidence.sameDiagnosticCount,
        fileStateRead: evidence.fileStateReadAfterPriorFailure,
        verificationRerun: evidence.verificationRerunAfterPriorFailure,
      }),
    }, attemptId);
  }

  recordConvergence(missionId: string,
    decision: Extract<AutonomousRepairEscalationDecision, { action: "CONVERGED" }>, attemptId?: string): void {
    const mission = this.recovery.repository.getMission(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    this.recovery.repository.checkpoint({ missionId,
      ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      ...(attemptId ? { attemptId } : {}), operationId: decision.sourceOperationId,
      eventType: "MODEL_CONTINUATION", state: {
        schemaVersion: 1, missionEvent: "AUTONOMOUS_REPAIR_CONVERGED",
        sourceOperationId: decision.sourceOperationId, priorRepairLevel: decision.repairLevel,
        semanticDecisionOwner: "CODEX",
      } }, mission.fencingToken);
  }

  waitForUser(missionId: string,
    decision: Extract<AutonomousRepairEscalationDecision, { action: "WAITING_USER" }>): void {
    const repository = this.recovery.repository;
    let mission = repository.getMission(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    const step = mission.currentStepId ? repository.listSteps(missionId).find(value => value.id === mission!.currentStepId) : null;
    const attempt = step?.currentAttemptId
      ? repository.listAttempts(missionId).find(value => value.id === step.currentAttemptId) : null;
    repository.checkpoint({ missionId, ...(step ? { stepId: step.id } : {}),
      ...(attempt ? { attemptId: attempt.id } : {}), operationId: decision.sourceOperationId,
      eventType: "MODEL_CONTINUATION", state: {
        schemaVersion: 1, missionEvent: "AUTONOMOUS_REPAIR_ESCALATED", repairLevel: decision.level,
        sourceOperationId: decision.sourceOperationId, toolName: decision.toolName,
        errorClass: decision.errorClass, diagnosticClass: decision.diagnosticClass,
        repairStrategy: decision.strategy, targetKeys: decision.targetKeys,
        sameFailureCount: decision.sameFailureCount, sameDiagnosticCount: decision.sameDiagnosticCount,
        prohibitedToolNames: decision.prohibitedToolNames,
        reasonCode: decision.reasonCode, sameThreadRequired: true, semanticDecisionOwner: "CODEX",
      } }, mission.fencingToken);
    if (attempt && ["CREATED", "STARTED", "ACTIVE"].includes(attempt.status)) {
      repository.markAttemptFailure(attempt.id, "FAILED_RECOVERABLE", mission.fencingToken, {
        failureClass: "MODEL_STALL", failureCode: decision.reasonCode,
        failureSummary: "Bounded autonomous repair strategies were exhausted without a successful Tool Result.",
      });
    }
    if (step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
      repository.transitionStep(step.id, "WAITING_USER", mission.fencingToken);
    }
    mission = repository.getMission(missionId)!;
    if (["PLANNING", "RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
      repository.transitionMission(mission.id, "WAITING_USER", mission.fencingToken);
    }
  }
}

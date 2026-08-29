import { randomUUID } from "node:crypto";
import { parseCodexAgentLoopHandoff, type CodexAgentLoopHandoff } from "../mission/agent-loop-handoff";
import type { CodexAgentLoopTurnOutcome, PostToolRecoveryCoordinator } from "../mission/post-tool-recovery";
import { AutonomousRepairEscalationLayer, type AutonomousRepairEscalationDecision } from "./repair-escalation";

export type AutonomousTurnPumpDecision =
  | { action: "CANDIDATE_FINAL" }
  | { action: "HANDOFF"; handoff: CodexAgentLoopHandoff; outcome: CodexAgentLoopTurnOutcome;
    repairEscalation: Extract<AutonomousRepairEscalationDecision, { action: "CONTINUE" | "REMIND" }> | null }
  | { action: "REPAIR_WAITING_USER"; handoff: CodexAgentLoopHandoff;
    repairEscalation: Extract<AutonomousRepairEscalationDecision, { action: "WAITING_USER" }> };

export const AUTONOMOUS_CONTINUATION_KINDS = [
  "PLAN", "TOOL_RESULT", "VERIFICATION", "REPAIR", "RECOVERY", "MODEL_FALLBACK", "MODEL_CAPACITY_RETRY",
] as const;
export type AutonomousContinuationKind = typeof AUTONOMOUS_CONTINUATION_KINDS[number];

export interface AutonomousContinuationInput {
  missionId: string;
  kind: AutonomousContinuationKind;
  stepId?: string;
  attemptId?: string;
  threadId?: string;
}

export interface AutonomousContinuationReceipt {
  actionId: string;
  missionId: string;
  kind: AutonomousContinuationKind;
  queuedCheckpointId: string;
  queuedCheckpointSequence: number;
}

type EventDispatcher = (event: () => void) => void;

/**
 * Drives only structural Codex turn boundaries. It never interprets assistant
 * prose, Tool Results, commands, paths, or task strategy. The native Codex
 * thread remains the sole semantic task context.
 */
export class AutonomousTurnPump {
  private readonly pendingMissions = new Set<string>();
  readonly repairEscalation: AutonomousRepairEscalationLayer;

  constructor(readonly recovery: PostToolRecoveryCoordinator,
    readonly dispatchEvent: EventDispatcher = event => queueMicrotask(event),
    repairEscalation?: AutonomousRepairEscalationLayer) {
    this.repairEscalation = repairEscalation ?? new AutonomousRepairEscalationLayer(recovery);
  }

  decideAfterCompletedTurn(missionId: string, assistantText: string): AutonomousTurnPumpDecision {
    const handoff = parseCodexAgentLoopHandoff(assistantText);
    if (!handoff) {
      const convergence = this.repairEscalation.assessCandidateFinal(missionId);
      if (convergence.action === "CONVERGED") {
        const mission = this.recovery.repository.getMission(missionId);
        const step = mission?.currentStepId
          ? this.recovery.repository.listSteps(missionId).find(value => value.id === mission.currentStepId) : null;
        if (convergence.retrospectiveSourceOperationId) {
          this.repairEscalation.recordRetrospectiveEscalation(missionId,
            convergence.retrospectiveSourceOperationId, step?.currentAttemptId ?? undefined);
        }
        this.repairEscalation.recordConvergence(missionId, convergence, step?.currentAttemptId ?? undefined);
      }
      return { action: "CANDIDATE_FINAL" };
    }
    return this.decideAfterHandoff(missionId, handoff);
  }

  /**
   * Applies structural liveness and bounded repair policy to an already parsed native Codex
   * handoff. This reliability boundary is valid even when the optional Autonomous Engineer
   * feature flag is disabled: no plan or code semantics are generated here.
   */
  decideAfterHandoff(missionId: string, handoff: CodexAgentLoopHandoff): AutonomousTurnPumpDecision {
    if (handoff.missionId !== missionId) {
      throw new Error("Autonomous Codex handoff does not match the active Mission");
    }
    if (handoff.kind === "STRUCTURAL_LIVENESS_YIELD") {
      return { action: "HANDOFF", handoff, repairEscalation: null,
        outcome: this.recovery.prepareCodexAgentLoopTurn(
          missionId, handoff.operationIds, new Date(), handoff.kind) };
    }
    const repairEscalation = this.repairEscalation.assess(missionId, handoff.operationIds);
    if (repairEscalation.action === "WAITING_USER") {
      this.repairEscalation.waitForUser(missionId, repairEscalation);
      return { action: "REPAIR_WAITING_USER", handoff, repairEscalation };
    }
    const outcome = this.recovery.prepareCodexAgentLoopTurn(missionId, handoff.operationIds);
    if (repairEscalation.action === "CONVERGED" && outcome.action === "CONTINUE") {
      this.repairEscalation.recordConvergence(missionId, repairEscalation, outcome.context.attempt.id);
    }
    if (repairEscalation.action === "CONTINUE" && outcome.action === "CONTINUE") {
      this.repairEscalation.recordContinuation(missionId, repairEscalation, outcome.context.attempt.id);
      return { action: "HANDOFF", handoff, repairEscalation,
        outcome: { ...outcome, prompt: `${outcome.prompt}\n\n${repairEscalation.prompt}` } };
    }
    if (repairEscalation.action === "REMIND" && outcome.action === "CONTINUE") {
      return { action: "HANDOFF", handoff, repairEscalation,
        outcome: { ...outcome, prompt: `${outcome.prompt}\n\n${repairEscalation.prompt}` } };
    }
    return {
      action: "HANDOFF",
      handoff,
      outcome,
      repairEscalation: null,
    };
  }

  /**
   * Persists the structural continuation before dispatching it. MissionRepository.checkpoint
   * transactionally appends the same event to mission_journal_outbox, so the event is durable
   * before the in-process microtask can start another Codex turn.
   */
  dispatchContinuation<T>(input: AutonomousContinuationInput, dispatch: () => T | Promise<T>): Promise<{
    receipt: AutonomousContinuationReceipt;
    value: T;
  }> {
    if (this.pendingMissions.has(input.missionId)) {
      return Promise.reject(new Error(`Autonomous continuation is already queued for Mission ${input.missionId}`));
    }
    const mission = this.recovery.repository.getMission(input.missionId);
    if (!mission) return Promise.reject(new Error(`Autonomous Mission not found: ${input.missionId}`));
    const actionId = randomUUID();
    const queued = this.recovery.repository.checkpoint({
      missionId: mission.id,
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      eventType: "MODEL_CONTINUATION",
      state: {
        schemaVersion: 1,
        missionEvent: "AUTONOMOUS_TURN_QUEUED",
        actionId,
        continuationKind: input.kind,
        sourceCheckpointSequence: mission.lastCheckpointSeq,
        sameThreadRequired: true,
        threadBound: Boolean(input.threadId),
      },
    }, mission.fencingToken);
    const receipt: AutonomousContinuationReceipt = {
      actionId,
      missionId: mission.id,
      kind: input.kind,
      queuedCheckpointId: queued.id,
      queuedCheckpointSequence: queued.sequence,
    };
    this.pendingMissions.add(mission.id);

    return new Promise((resolve, reject) => {
      this.dispatchEvent(() => {
        try {
          const current = this.recovery.repository.getMission(mission.id);
          if (!current) throw new Error(`Autonomous Mission disappeared before dispatch: ${mission.id}`);
          this.recovery.repository.checkpoint({
            missionId: mission.id,
            ...(input.stepId ? { stepId: input.stepId } : {}),
            ...(input.attemptId ? { attemptId: input.attemptId } : {}),
            eventType: "MODEL_CONTINUATION",
            state: { schemaVersion: 1, missionEvent: "AUTONOMOUS_TURN_DISPATCHED", actionId,
              continuationKind: input.kind, sameThreadRequired: true, threadBound: Boolean(input.threadId) },
          }, current.fencingToken);
          this.pendingMissions.delete(mission.id);
          Promise.resolve(dispatch()).then(value => {
            const completed = this.recovery.repository.getMission(mission.id);
            if (completed) this.recovery.repository.checkpoint({
              missionId: mission.id,
              ...(input.stepId ? { stepId: input.stepId } : {}),
              ...(input.attemptId ? { attemptId: input.attemptId } : {}),
              eventType: "MODEL_CONTINUATION",
              state: { schemaVersion: 1, missionEvent: "AUTONOMOUS_TURN_DISPATCH_COMPLETED", actionId,
                continuationKind: input.kind },
            }, completed.fencingToken);
            resolve({ receipt, value });
          }, error => {
            this.recordDispatchFailure(input, actionId, error);
            reject(error);
          });
        } catch (error) {
          this.pendingMissions.delete(mission.id);
          this.recordDispatchFailure(input, actionId, error);
          reject(error);
        }
      });
    });
  }

  private recordDispatchFailure(input: AutonomousContinuationInput, actionId: string, error: unknown): void {
    const mission = this.recovery.repository.getMission(input.missionId);
    if (!mission) return;
    try {
      this.recovery.repository.checkpoint({
        missionId: mission.id,
        ...(input.stepId ? { stepId: input.stepId } : {}),
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        eventType: "MODEL_CONTINUATION",
        state: { schemaVersion: 1, missionEvent: "AUTONOMOUS_TURN_DISPATCH_FAILED", actionId,
          continuationKind: input.kind, errorName: error instanceof Error ? error.name : "Error" },
      }, mission.fencingToken);
    } catch {}
  }
}

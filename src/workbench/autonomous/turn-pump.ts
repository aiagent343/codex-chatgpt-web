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

/** The queue write threw before dispatchEvent was called; this does not assert that storage rolled back. */
export class AutonomousContinuationQueueWriteError extends Error {
  constructor(readonly missionId: string, readonly fencingToken: number, cause: unknown) {
    super("Continuation queue write failed before dispatch", { cause });
  }
}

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
    // A reconstructed pump has no local latch. Existing durable work must settle first.
    if (this.hasUnsettledContinuation(mission.id)) {
      return Promise.reject(Object.assign(new Error("Continuation handoff UNKNOWN: prior durable dispatch is unsettled; do not replay"), {
        code: "autonomous_continuation_handoff_unsettled",
        cause: { missionId: mission.id },
      }));
    }
    const actionId = randomUUID();
    let queued;
    try {
      queued = this.recovery.repository.checkpoint({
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
    } catch (error) {
      throw new AutonomousContinuationQueueWriteError(mission.id, mission.fencingToken, error);
    }
    const receipt: AutonomousContinuationReceipt = {
      actionId,
      missionId: mission.id,
      kind: input.kind,
      queuedCheckpointId: queued.id,
      queuedCheckpointSequence: queued.sequence,
    };
    this.pendingMissions.add(mission.id);

    return new Promise((resolve, reject) => {
      const dispatchFencingToken = mission.fencingToken;
      const rejectDispatchFailure = (dispatchError: unknown) => {
        try {
          this.recordDispatchFailure(input, actionId, dispatchError, dispatchFencingToken);
        } catch (settlementError) {
          // Preserve both errors when failure recording cannot read or write its checkpoint.
          // QUEUED or DISPATCHED remains unresolved; exclusion is local to this pump instance.
          this.pendingMissions.add(mission.id);
          reject(Object.assign(new Error("Continuation handoff UNKNOWN: failure record could not be confirmed; do not replay"), {
            code: "autonomous_continuation_handoff_unsettled",
            cause: { receipt, dispatchError, settlementError, dispatchFencingToken },
          }));
          return;
        }
        reject(dispatchError);
      };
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
          }, dispatchFencingToken);
          this.pendingMissions.delete(mission.id);
          Promise.resolve(dispatch()).then(value => {
            try {
              const completed = this.recovery.repository.getMission(mission.id);
              if (completed) this.recovery.repository.checkpoint({
                missionId: mission.id,
                ...(input.stepId ? { stepId: input.stepId } : {}),
                ...(input.attemptId ? { attemptId: input.attemptId } : {}),
                eventType: "MODEL_CONTINUATION",
                state: { schemaVersion: 1, missionEvent: "AUTONOMOUS_TURN_DISPATCH_COMPLETED", actionId,
                  continuationKind: input.kind },
              }, dispatchFencingToken);
              resolve({ receipt, value });
            } catch (settlementError) {
              // Dispatch returned: a failed checkpoint must not erase its result or invite replay.
              // The existing durable DISPATCHED record stays unresolved; this latch is instance-local.
              this.pendingMissions.add(mission.id);
              reject(Object.assign(new Error("Continuation handoff UNKNOWN: dispatch already returned; completion checkpoint failed; do not replay"), {
                code: "autonomous_continuation_handoff_unsettled",
                cause: { receipt, value, settlementError, dispatchFencingToken },
              }));
            }
          }, error => {
            rejectDispatchFailure(error);
          });
        } catch (error) {
          this.pendingMissions.delete(mission.id);
          rejectDispatchFailure(error);
        }
      });
    });
  }

  hasUnsettledContinuation(missionId: string): boolean {
    // Deletion must retain durable UNKNOWN evidence after local admission is released.
    // This is not an activity/lease check and never authorizes replay.
    const records = this.recovery.repository.listCheckpoints(missionId)
      .filter(checkpoint => checkpoint.eventType === "MODEL_CONTINUATION"
        && checkpoint.state && typeof checkpoint.state === "object" && !Array.isArray(checkpoint.state))
      .map(checkpoint => ({ checkpoint, state: checkpoint.state as Record<string, unknown> }));
    return records.filter(record => record.state.missionEvent === "AUTONOMOUS_TURN_QUEUED"
      || record.state.missionEvent === "AUTONOMOUS_TURN_DISPATCHED").some(start => {
      if (typeof start.state.actionId !== "string" || !start.state.actionId
        || !AUTONOMOUS_CONTINUATION_KINDS.includes(start.state.continuationKind as AutonomousContinuationKind)) return true;
      const terminals = records.filter(record => record.state.actionId === start.state.actionId
        && (record.state.missionEvent === "AUTONOMOUS_TURN_DISPATCH_COMPLETED"
          || record.state.missionEvent === "AUTONOMOUS_TURN_DISPATCH_FAILED"));
      if (terminals.length !== 1) return true;
      const terminal = terminals[0]!;
      return terminal.checkpoint.sequence <= start.checkpoint.sequence
        || terminal.checkpoint.fencingToken !== start.checkpoint.fencingToken
        || terminal.checkpoint.stepId !== start.checkpoint.stepId
        || terminal.checkpoint.attemptId !== start.checkpoint.attemptId
        || terminal.state.continuationKind !== start.state.continuationKind;
    });
  }

  private recordDispatchFailure(input: AutonomousContinuationInput, actionId: string, error: unknown,
    expectedFencingToken: number): void {
    const mission = this.recovery.repository.getMission(input.missionId);
    if (!mission) return;
    this.recovery.repository.checkpoint({
      missionId: mission.id,
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      eventType: "MODEL_CONTINUATION",
      state: { schemaVersion: 1, missionEvent: "AUTONOMOUS_TURN_DISPATCH_FAILED", actionId,
        continuationKind: input.kind, errorName: error instanceof Error ? error.name : "Error" },
    }, expectedFencingToken);
  }
}

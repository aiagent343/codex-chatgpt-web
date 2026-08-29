import type { KnownFolderResolver } from "../known-folders";
import type { MissionContext, PostToolRecoveryCoordinator } from "../mission/post-tool-recovery";
import { AutonomousTurnPump, type AutonomousContinuationInput, type AutonomousContinuationReceipt,
  type AutonomousTurnPumpDecision } from "./turn-pump";
import { CodexPlanProjectionCoordinator, type CodexPlanExecution } from "./plan-projection";
import { AutonomousVerificationCoordinator } from "./verification-coordinator";
import { MissionRecoveryController, type ContextOverflowRecoveryDecision,
  type MissionRecoveryLedgerEntry } from "./recovery-controller";
import type { MissionOperationRecord } from "../mission/types";
import type { AdaptiveModelRoutingDecision } from "../model-router";
import { MissionCheckpointResumeController, MISSION_CHECKPOINT_PLAN_CONTRACT,
  type MissionCheckpointResumePlan } from "./mission-checkpoint-resume";

export const AUTONOMOUS_ENGINEER_MODE_ENV = "AUTONOMOUS_ENGINEER_MODE";

export function autonomousEngineerModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[AUTONOMOUS_ENGINEER_MODE_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

export interface AutonomousMissionInput {
  conversationId: string;
  title: string;
  goal: string;
  cwd?: string;
  threadId?: string;
  knownFolder?: KnownFolderResolver;
  modelRouting?: AdaptiveModelRoutingDecision;
}

export type AutonomousTurnDecision = AutonomousTurnPumpDecision
  | ({ action: "PLAN" } & CodexPlanExecution);

/**
 * Thin control plane for Autonomous Engineer Mode. Mission durability and
 * operation safety stay in Mission Runtime; all semantic planning stays in
 * the single native Codex thread.
 */
export class AutonomousModeController {
  readonly turnPump: AutonomousTurnPump;
  readonly planProjection: CodexPlanProjectionCoordinator;
  readonly verification: AutonomousVerificationCoordinator;
  readonly missionRecovery: MissionRecoveryController;
  readonly checkpointResume: MissionCheckpointResumeController;

  constructor(readonly recovery: PostToolRecoveryCoordinator, readonly enabled = false,
    turnPump?: AutonomousTurnPump) {
    this.turnPump = turnPump ?? new AutonomousTurnPump(recovery);
    this.planProjection = new CodexPlanProjectionCoordinator(recovery);
    this.verification = new AutonomousVerificationCoordinator(recovery);
    this.missionRecovery = new MissionRecoveryController(recovery);
    this.checkpointResume = new MissionCheckpointResumeController(recovery);
  }

  createMission(input: AutonomousMissionInput): MissionContext {
    if (!this.enabled) throw new Error("Autonomous Engineer Mode is disabled");
    const context = this.recovery.createTurnMission(input);
    this.planProjection.request(context.mission.id, input.goal);
    return context;
  }

  initialTurnPrompt(missionId: string, fallback: string): string {
    if (!this.enabled) return fallback;
    const pending = this.planProjection.pending(missionId);
    if (!pending) return fallback;
    return this.planProjection.promptFor(fallback, pending.nonce);
  }

  isPlanPending(missionId: string): boolean {
    return this.enabled && Boolean(this.planProjection.pending(missionId));
  }

  isFramedPlan(missionId: string, assistantText: string): boolean {
    return this.enabled && this.planProjection.isFramedPlan(missionId, assistantText);
  }

  bindCodexThread(missionId: string, attemptId: string, threadId: string): void {
    if (!this.enabled) return;
    this.recovery.bindThread(missionId, attemptId, threadId);
  }

  onToolResult(missionId: string, operation: MissionOperationRecord): MissionRecoveryLedgerEntry | null {
    if (!this.enabled) return null;
    return this.missionRecovery.recordToolResult(missionId, operation);
  }

  recoverContextOverflow(missionId: string, cwd: string, summary: string): ContextOverflowRecoveryDecision | null {
    if (!this.enabled) return null;
    return this.missionRecovery.prepareContextOverflowRecovery(missionId, cwd, summary);
  }

  onCodexTurnCompleted(missionId: string, assistantText: string): AutonomousTurnDecision {
    this.checkpointResume.captureCodexMilestones(missionId);
    if (!this.enabled) return { action: "CANDIDATE_FINAL" };
    this.planProjection.projectNativePlan(missionId);
    if (this.planProjection.pending(missionId)) {
      const projection = this.planProjection.project(missionId, assistantText);
      if (projection) return { action: "PLAN", ...this.planProjection.prepareExecution(missionId, projection) };
    }
    const decision = this.turnPump.decideAfterCompletedTurn(missionId, assistantText);
    if (decision.action === "HANDOFF" && decision.outcome.action === "CONTINUE") {
      return { ...decision, outcome: { ...decision.outcome,
        prompt: `${decision.outcome.prompt}\n\n${MISSION_CHECKPOINT_PLAN_CONTRACT}` } };
    }
    return decision;
  }

  checkpointAutoCompactTokenLimit(missionId: string): number | undefined {
    return this.checkpointResume.autoCompactTokenLimit(missionId);
  }

  prepareCheckpointModelRecovery(missionId: string, recoveryPrompt: string): MissionCheckpointResumePlan | null {
    return this.checkpointResume.prepareModelRecovery(missionId, recoveryPrompt);
  }

  recordVerificationCheckpoint(missionId: string): void {
    this.checkpointResume.recordVerificationComplete(missionId);
  }

  checkpointContract(): string {
    return MISSION_CHECKPOINT_PLAN_CONTRACT;
  }

  dispatchContinuation<T>(input: AutonomousContinuationInput, dispatch: () => T | Promise<T>): Promise<{
    receipt: AutonomousContinuationReceipt;
    value: T;
  }> {
    if (!this.enabled) return Promise.resolve(dispatch()).then(value => ({
      receipt: { actionId: "disabled", missionId: input.missionId, kind: input.kind,
        queuedCheckpointId: "disabled", queuedCheckpointSequence: 0 },
      value,
    }));
    return this.turnPump.dispatchContinuation(input, dispatch);
  }
}

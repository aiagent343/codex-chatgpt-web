import { MissionCompletionCoordinator, type CompletionGateOutcome } from "../mission/completion";
import type { ModelVerifierDecision } from "../mission/acceptance";
import type { PostToolRecoveryCoordinator } from "../mission/post-tool-recovery";

/**
 * Structural Phase D coordinator. All verification and repair decisions remain
 * delegated to the existing Completion Gate; this layer only projects phases.
 */
export class AutonomousVerificationCoordinator {
  readonly completion: MissionCompletionCoordinator;

  constructor(readonly recovery: PostToolRecoveryCoordinator,
    completion = new MissionCompletionCoordinator(recovery)) {
    this.completion = completion;
  }

  begin(missionId: string, candidateFinal: string, cwd: string): CompletionGateOutcome {
    this.record(missionId, "VERIFYING", "IN_PROGRESS", []);
    const outcome = this.completion.begin(missionId, candidateFinal, cwd);
    this.recordOutcome(missionId, outcome);
    return outcome;
  }

  async refreshApplicationWindowEvidence(missionId: string): Promise<void> {
    await this.completion.refreshApplicationWindowEvidence(missionId);
  }

  resume(missionId: string, cwd: string): CompletionGateOutcome {
    this.record(missionId, "VERIFYING", "IN_PROGRESS", ["durable verification checkpoint"]);
    const outcome = this.completion.resume(missionId, cwd);
    this.recordOutcome(missionId, outcome);
    return outcome;
  }

  finishModel(missionId: string, input: Extract<CompletionGateOutcome, { action: "MODEL_VERIFY" }>,
    decision: ModelVerifierDecision): CompletionGateOutcome {
    const outcome = this.completion.finishModel(missionId, input, decision);
    this.recordOutcome(missionId, outcome);
    return outcome;
  }

  private recordOutcome(missionId: string, outcome: CompletionGateOutcome): void {
    if (outcome.action === "MODEL_VERIFY") {
      this.record(missionId, "MODEL_VERIFICATION", "IN_PROGRESS", outcome.deterministic.evidence.map(value => value.evidenceId));
    } else if (outcome.action === "REPAIR") {
      this.record(missionId, "REPAIR", "IN_PROGRESS", outcome.result.evidence.map(value => value.evidenceId));
    } else if (outcome.action === "COMPLETE") {
      this.record(missionId, "VERIFIED", "COMPLETED", outcome.result.evidence.map(value => value.evidenceId));
    } else {
      this.record(missionId, "VERIFICATION_STOPPED", "BLOCKED", outcome.result.evidence.map(value => value.evidenceId));
    }
  }

  private record(missionId: string, phase: string, progress: string, evidence: string[]): void {
    const mission = this.recovery.repository.getMission(missionId);
    if (!mission) return;
    this.recovery.repository.checkpoint({ missionId, ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      eventType: "MODEL_CONTINUATION", state: { schemaVersion: 1,
        missionEvent: "AUTONOMOUS_VERIFICATION_PROJECTED", phase,
        step: "Completion Gate", progress, evidence, semanticDecisionOwner: "CODEX_COMPLETION_GATE" } }, mission.fencingToken);
  }
}

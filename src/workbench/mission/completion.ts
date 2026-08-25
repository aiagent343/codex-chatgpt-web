import { createHash } from "node:crypto";
import { modelVerifierPrompt, verifierNonce, type ModelVerifierDecision, type VerificationResult } from "./acceptance";
import type { MissionContext, PostToolRecoveryCoordinator } from "./post-tool-recovery";
import { MissionVerifier, PHASE5_VERIFICATION_REPAIR_BUDGET, type DeterministicVerification } from "./verifier";

export type CompletionGateOutcome =
  | { action: "MODEL_VERIFY"; nonce: string; prompt: string; deterministic: DeterministicVerification;
      candidateFinal: string; candidateFinalHash: string; cwd: string; context: MissionContext }
  | { action: "COMPLETE"; result: VerificationResult; candidateFinal: string }
  | { action: "REPAIR"; result: VerificationResult; prompt: string; context: MissionContext }
  | { action: "WAITING_USER"; result: VerificationResult }
  | { action: "TERMINAL"; result: VerificationResult };

function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }

function verificationProgressFingerprint(result: VerificationResult): string {
  return sha256(JSON.stringify({ gaps: result.gaps.map(value => ({ requirementId: value.requirementId,
    expected: value.expected, actual: value.actual })), evidence: result.evidence.map(value => value.evidenceId).sort() }));
}

export class MissionCompletionCoordinator {
  constructor(readonly recovery: PostToolRecoveryCoordinator,
    readonly verifier = new MissionVerifier(recovery.repository),
    readonly repairBudget = PHASE5_VERIFICATION_REPAIR_BUDGET) {}

  begin(missionId: string, candidateFinal: string, cwd: string): CompletionGateOutcome {
    this.recovery.beginVerification(missionId, candidateFinal);
    const deterministic = this.verifier.verifyDeterministic(missionId, cwd);
    const candidateFinalHash = sha256(candidateFinal);
    if (!deterministic.gaps.length && deterministic.status !== "WAITING_USER"
      && deterministic.modelAssistedPending.length) {
      const nonce = verifierNonce();
      const context = this.recovery.beginModelVerifierAttempt(missionId);
      return { action: "MODEL_VERIFY", nonce, candidateFinal, candidateFinalHash, deterministic, cwd, context,
        prompt: modelVerifierPrompt({ nonce, contract: deterministic.contract, candidateFinal,
          evidence: deterministic.evidence, requirements: deterministic.modelAssistedPending }) };
    }
    return this.finish(missionId, candidateFinal, candidateFinalHash, deterministic, cwd);
  }

  resume(missionId: string, cwd: string): CompletionGateOutcome {
    const candidate = this.recovery.repository.latestCandidateFinal(missionId);
    if (!candidate) throw new Error(`Mission ${missionId} has no durable candidate final to verify`);
    const deterministic = this.verifier.verifyDeterministic(missionId, cwd);
    const mission = this.recovery.repository.getMission(missionId);
    if (mission?.status !== "VERIFYING") this.recovery.beginVerification(missionId, candidate.text);
    if (!deterministic.gaps.length && deterministic.status !== "WAITING_USER"
      && deterministic.modelAssistedPending.length) {
      const nonce = verifierNonce();
      const context = this.recovery.beginModelVerifierAttempt(missionId, "mission-verifier-restart");
      return { action: "MODEL_VERIFY", nonce, candidateFinal: candidate.text, candidateFinalHash: candidate.hash, cwd,
        deterministic, context, prompt: modelVerifierPrompt({ nonce, contract: deterministic.contract,
          candidateFinal: candidate.text, evidence: deterministic.evidence,
          requirements: deterministic.modelAssistedPending }) };
    }
    return this.finish(missionId, candidate.text, candidate.hash, deterministic, cwd);
  }

  finishModel(missionId: string, input: Extract<CompletionGateOutcome, { action: "MODEL_VERIFY" }>,
    decision: ModelVerifierDecision): CompletionGateOutcome {
    this.recovery.finishModelVerifierAttempt(missionId, input.context.attempt.id);
    return this.finish(missionId, input.candidateFinal, input.candidateFinalHash, input.deterministic, input.cwd, decision);
  }

  private finish(missionId: string, candidateFinal: string, candidateFinalHash: string,
    deterministic: DeterministicVerification, cwd: string, modelDecision?: ModelVerifierDecision): CompletionGateOutcome {
    let result = this.verifier.createResult(missionId, deterministic, candidateFinalHash, modelDecision);
    if (result.status === "PASS") {
      // A candidate final, successful ToolOutput, or completed repair is never authoritative.
      // Re-read the real filesystem immediately before the irreversible COMPLETED transition.
      deterministic = this.verifier.verifyDeterministic(missionId, cwd);
      result = this.verifier.createResult(missionId, deterministic, candidateFinalHash, modelDecision);
    }
    if (result.status === "PASS") {
      this.recovery.verificationPassed(missionId, result);
      return { action: "COMPLETE", result, candidateFinal };
    }
    if (result.status === "FAIL_RECOVERABLE" && result.repairAttempt < this.repairBudget) {
      const previous = this.recovery.repository.latestVerificationResult(missionId);
      if (previous && verificationProgressFingerprint(previous) === verificationProgressFingerprint(result)) {
        result = { ...result, status: "FAIL_TERMINAL", reasonCode: "verification_no_progress",
          recommendedNextAction: "TERMINAL" };
        this.recovery.verificationFailedTerminal(missionId, result);
        return { action: "TERMINAL", result };
      }
      const repair = this.recovery.prepareVerificationGapRepair(missionId, result);
      return { action: "REPAIR", result, prompt: repair.prompt, context: repair.context };
    }
    if (result.status === "FAIL_RECOVERABLE") {
      const modelAssistedGap = result.gaps.some(gap => gap.requirementType === "SEMANTIC_COMPLETENESS")
        || result.requirements.some(requirement => requirement.verificationMode === "MODEL_ASSISTED"
          && requirement.status !== "PASS");
      result = { ...result, status: "FAIL_TERMINAL",
        reasonCode: modelAssistedGap
          ? "model_assisted_verification_repair_budget_exhausted"
          : "deterministic_verification_repair_budget_exhausted",
        recommendedNextAction: "TERMINAL" };
      this.recovery.verificationFailedTerminal(missionId, result);
      return { action: "TERMINAL", result };
    }
    if (result.status === "FAIL_TERMINAL") {
      this.recovery.verificationFailedTerminal(missionId, result);
      return { action: "TERMINAL", result };
    }
    this.recovery.verificationWaitingUser(missionId, result);
    return { action: "WAITING_USER", result };
  }
}

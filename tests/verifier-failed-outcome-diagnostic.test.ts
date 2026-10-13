import { expect, test } from "bun:test";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator, classifyOperationSafety } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import { missionOperationTrustedForVerification } from "../src/workbench/mission/tool-evidence";
import { isOperationTerminal } from "../src/workbench/mission/types";
import { formatVerificationGap } from "../src/workbench/manager";

// In-memory ledgers only. These command strings are NEVER executed.
const diagnostic = "CODEX_SANDBOX_NETWORK_DENIED: ssh/scp was not executed because sandbox network access is disabled.";
function fixture(command = "ssh -V") {
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "failed-outcome-fixture" });
  const conversation = db.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, cwd: conversation.cwd,
    title: "recorded error", goal: "Report the one recorded command result truthfully. Do not retry or run additional tools.",
    threadId: "fixture-thread" });
  recovery.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-execution");
  recovery.bindAppServerTurn(context.mission.id, context.attempt.id, "fixture-thread", "fixture-turn");
  const request = { wireName: "shell_command", freeform: false, callId: "fixture-item", arguments: { command } };
  const prepared = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "one-call", toolName: "shell_command",
    safetyClass: classifyOperationSafety(request), operationInput: request.arguments,
    expectedEffect: { relayCallId: request.callId } }, context.mission.fencingToken);
  recovery.bindAppServerToolItem(context.mission.id, request.callId, command);
  const op = recovery.settleAppServerToolItem(context.mission.id, request.callId, "failed",
    { status: "failed", exitCode: 1, output: diagnostic }, undefined, command,
    { threadId: "fixture-thread", turnId: "fixture-turn" })!;
  expect(op.id).toBe(prepared.id);
  return { db, repository, recovery, context, op, verifier: new MissionVerifier(repository) };
}
test("native failed version query: surface recorded failure separately from unverified effects", () => {
  const f = fixture();
  try {
    const before = f.repository.getOperation(f.op.id);
    const result = f.verifier.verifyDeterministic(f.context.mission.id, process.cwd());
    const gap = result.gaps.find(g => g.requirementType === "OPERATION_RESOLUTION")!;
    expect(result.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe("FAIL");
    expect(gap.actual).toContain("exitCode=1");
    expect(gap.actual).toContain("recordedFailure=true");
    expect(gap.actual).toContain(f.op.id);
    expect(formatVerificationGap(gap)).toContain("副作用尚未核实");
    expect(gap.repairInstruction).toContain("Do not replay");
    expect(f.repository.getOperation(f.op.id)).toEqual(before);
    expect(f.op.safetyClass).toBe("NON_IDEMPOTENT_SIDE_EFFECT");
    expect(isOperationTerminal(f.op.status)).toBe(false);
    expect(missionOperationTrustedForVerification(f.op)).toBe(false);
  } finally { f.db.close(); }
});
test("real completion path carries bounded failed evidence into repair without promoting it to success", () => {
  const f = fixture();
  try {
    const before = f.repository.getOperation(f.op.id);
    const completion = new MissionCompletionCoordinator(f.recovery);
    const first = completion.begin(f.context.mission.id, "Exit code 1; version unavailable.", process.cwd());
    expect(first.action).toBe("REPAIR");
    if (first.action !== "REPAIR") throw Error("Expected bounded repair");
    const envelope = JSON.parse(/<verification_gap_repair>([\s\S]*)<\/verification_gap_repair>/.exec(first.prompt)![1]!);
    expect(envelope.completedEvidence).toHaveLength(0);
    expect(envelope.failedEvidence).toEqual([expect.objectContaining({ operationId: f.op.id,
      status: "FAILED", outputHash: f.op.outputHash, resultAvailable: true, trustedForVerification: false })]);
    expect(envelope.failedEvidence[0].summary).toContain(diagnostic);
    expect(first.prompt).toContain("not proof of zero side effects");
    expect(first.prompt).toContain("Do not repeat");
    expect(f.repository.getOperation(f.op.id)).toEqual(before);
    const next = completion.begin(f.context.mission.id, "Still failed; no retry.", process.cwd());
    expect(next.action).toBe("TERMINAL");
    expect(f.repository.getMission(f.context.mission.id)?.status).toBe("FAILED_TERMINAL");
    expect(f.repository.listOperations(f.context.mission.id)).toHaveLength(1);
    expect(f.repository.getOperation(f.op.id)).toEqual(before);
  } finally { f.db.close(); }
});
for (const command of [
  "ssh -V example.invalid", "ssh -v example.invalid",
  "Set-Content -LiteralPath changed.txt -Value changed; ssh -V",
  "ssh -V > changed.txt", "function ssh { Set-Content changed.txt changed; exit 1 }; ssh -V",
]) test("same stderr never settles side effects: " + command, () => {
  const f = fixture(command);
  try {
    const result = f.verifier.verifyDeterministic(f.context.mission.id, process.cwd());
    expect(result.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe("FAIL");
    expect(missionOperationTrustedForVerification(f.op)).toBe(false);
  } finally { f.db.close(); }
});
for (const defect of ["hash", "call", "thread", "turn", "unknown"] as const)
test("invalid result binding is not diagnosed as an authenticated recorded failure: " + defect, () => {
  const f = fixture();
  try {
    if (defect === "hash") f.db.sqlite.query("UPDATE mission_operations SET output_hash='invalid' WHERE id=?").run(f.op.id);
    else if (defect === "unknown") f.db.sqlite.query("UPDATE mission_operations SET status='UNKNOWN' WHERE id=?").run(f.op.id);
    else {
      const observed = { ...(f.op.observedEffect as Record<string, unknown>) };
      delete observed[defect === "call" ? "codexItemId" : defect === "thread" ? "codexThreadId" : "codexTurnId"];
      f.db.sqlite.query("UPDATE mission_operations SET observed_effect_json=? WHERE id=?").run(JSON.stringify(observed), f.op.id);
    }
    const result = f.verifier.verifyDeterministic(f.context.mission.id, process.cwd());
    const gap = result.gaps.find(g => g.requirementType === "OPERATION_RESOLUTION")!;
    expect(gap.actual).toContain("recordedFailure=false");
    expect(gap.actual).not.toContain("exitCode=1");
    if (defect === "hash" || defect === "unknown") {
      const outcome = new MissionCompletionCoordinator(f.recovery).begin(f.context.mission.id, "Outcome uncertain.", process.cwd());
      if (outcome.action === "REPAIR") {
        const envelope = JSON.parse(/<verification_gap_repair>([\s\S]*)<\/verification_gap_repair>/.exec(outcome.prompt)![1]!);
        expect(envelope.failedEvidence).toHaveLength(0);
      }
    }
  } finally { f.db.close(); }
});


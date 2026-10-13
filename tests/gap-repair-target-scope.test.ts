import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { CodexParsedRequest } from "../src/types";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import type { VerificationResult } from "../src/workbench/mission/acceptance";

// In-memory ledger only. Commands are inert strings; no executor or browser exists.
const databases: WorkbenchDatabase[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const cwd = "C:\\gap-repair-inert-fixture";
function fixture() {
  const database = new WorkbenchDatabase(":memory:"); databases.push(database);
  const conversation = database.createConversation({ cwd, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "scope-fixture", leaseMs: 60_000 });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "scope",
    goal: "Implement a small local calculator in the current project; do not modify external installations.",
    cwd, threadId: "thread-scope" });
  const contract = repository.getAcceptanceContract(context.mission.id)!;
  const semantic = contract.requirements.find(value => value.type === "SEMANTIC_COMPLETENESS")!;
  const result: VerificationResult = { verificationId: randomUUID(), missionId: context.mission.id,
    checkedAt: new Date().toISOString(), contractVersion: contract.contractVersion, status: "FAIL_RECOVERABLE",
    requirements: [], evidence: [], gaps: [{ gapId: "missing", requirementId: semantic.requirementId,
      requirementType: semantic.type, expected: "Implementation", actual: "Plan only", repairInstruction: "Satisfy the original request" }],
    reasonCode: "implementation_missing", recommendedNextAction: "REPAIR_GAPS", candidateFinalHash: "fixture", repairAttempt: 0 };
  return { database, repository, recovery, context, contract, semantic, result };
}
function parsed(): CodexParsedRequest {
  return { modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: { messages: [], tools: [{ type: "function", name: "shell_command", description: "shell", parameters: { type: "object" } }] },
    _rawBody: { model: "gpt-5.6-sol", client_metadata: { "x-codex-turn-metadata": JSON.stringify({
      thread_id: "thread-scope", turn_id: "turn-scope" }) }, input: [] } } as unknown as CodexParsedRequest;
}
function prepare(item: ReturnType<typeof fixture>, command = `New-Item -ItemType Directory -Path '${cwd}\\src'`) {
  return item.recovery.prepareToolBatch(parsed(), [{ callId: randomUUID(), wireName: "shell_command",
    freeform: false, arguments: { command } }], "inert-scope-trace");
}
function repair(item: ReturnType<typeof fixture>) {
  item.repository.setAcceptanceContract(item.context.mission.id, item.contract, item.context.mission.fencingToken);
  item.recovery.beginVerification(item.context.mission.id, "plan only");
  return item.recovery.prepareVerificationGapRepair(item.context.mission.id, item.result);
}
function envelope(prompt: string) {
  return JSON.parse(/<verification_gap_repair>(.*)<\/verification_gap_repair>/.exec(prompt)![1]!);
}

describe("verification repair canonical-target scope", () => {
  test("original execution already prepares the same tool without canonical-file constraints", () => {
    const item = fixture();
    expect(prepare(item)?.operations[0]).toMatchObject({ status: "PREPARED", safetyClass: "VERIFIABLE_SIDE_EFFECT" });
  });

  test("target-free semantic implementation keeps normal executor admission, not an empty file allowlist", () => {
    const item = fixture();
    expect(item.contract.targets ?? []).toEqual([]);
    const next = repair(item);
    const data = envelope(next.prompt);
    expect(data.originalGoal).toBe(item.context.mission.goal);
    expect(data.canonicalWriteScope).toBe("ORIGINAL_REQUEST");
    expect(data).not.toHaveProperty("allowedWriteTargets");
    expect(next.prompt).toContain("does not grant new authority");
    const batch = prepare(item)!;
    expect(batch.context.attempt.component).toBe("verify-gap-repair");
    expect(batch.operations).toHaveLength(1);
    expect(batch.operations[0]).toMatchObject({ status: "PREPARED", safetyClass: "VERIFIABLE_SIDE_EFFECT", dispatchStartedAt: null });
    expect(item.repository.getMission(item.context.mission.id)?.status).not.toBe("COMPLETED");
  });

  test("verifier cannot admit business tools; the subsequent execution role can prepare them", () => {
    const item = fixture();
    item.recovery.beginVerification(item.context.mission.id, "plan only");
    const verifier = item.recovery.beginModelVerifierAttempt(item.context.mission.id);
    expect(prepare(item)?.operations).toEqual([]);
    expect(item.repository.listOperations(item.context.mission.id)).toEqual([]);
    item.recovery.finishModelVerifierAttempt(item.context.mission.id, verifier.attempt.id);
    const next = item.recovery.prepareVerificationGapRepair(item.context.mission.id, item.result);
    expect(next.context.attempt.codexThreadId).toBe("thread-scope");
    expect(next.prompt).toContain("You are now the execution Agent again");
    expect(prepare(item)?.operations).toHaveLength(1);
  });

  test("read-only tool remains admissible without a canonical file target", () => {
    const item = fixture(); repair(item);
    expect(prepare(item, "Get-ChildItem -Force")?.operations[0]?.safetyClass).toBe("READ_ONLY");
  });

  test("multiple verifier observations of the sole semantic requirement retain its real identity and scope", () => {
    const item = fixture();
    const verifier = new MissionVerifier(item.repository);
    const observations = ["No implementation files", "No runtime or actual-data evidence"];
    item.result = verifier.createResult(item.context.mission.id, {
      contract: item.contract, requirements: [], evidence: [], gaps: [], candidateClaimMismatchCount: 0,
      modelAssistedPending: [item.semantic], status: "FAIL_RECOVERABLE", reasonCode: "model_assisted_pending",
    }, "fixture", { status: "FAIL_RECOVERABLE", reasonCode: "implementation_missing", gaps: observations });
    expect(item.result.gaps.map(value => value.requirementId)).toEqual([item.semantic.requirementId, item.semantic.requirementId]);
    expect(item.result.gaps.map(value => value.actual)).toEqual(observations);
    expect(new Set(item.result.gaps.map(value => value.gapId)).size).toBe(2);
    const next = repair(item);
    expect(envelope(next.prompt).canonicalWriteScope).toBe("ORIGINAL_REQUEST");
    expect(envelope(next.prompt)).not.toHaveProperty("allowedWriteTargets");
    expect(prepare(item)?.operations[0]).toMatchObject({ status: "PREPARED", dispatchStartedAt: null });
    expect(item.repository.getMission(item.context.mission.id)?.status).not.toBe("COMPLETED");
  });

  for (const count of [0, 2]) test(`${count} pending requirements do not guess an owner for overflow observations`, () => {
    const item = fixture();
    const pending = Array.from({ length: count }, (_, index) => ({ ...item.semantic, requirementId: `semantic-${index}` }));
    const result = new MissionVerifier(item.repository).createResult(item.context.mission.id, {
      contract: item.contract, requirements: [], evidence: [], gaps: [], modelAssistedPending: pending, candidateClaimMismatchCount: 0,
      status: "FAIL_RECOVERABLE", reasonCode: "model_assisted_pending",
    }, "fixture", { status: "FAIL_RECOVERABLE", reasonCode: "missing", gaps: ["gap A", "gap B", "gap C"] });
    expect(result.gaps.at(-1)?.requirementId).toBe("REQ_MODEL_ASSISTED");
    expect(result.gaps.map(value => value.actual)).toEqual(["gap A", "gap B", "gap C"]);
    item.result = result;
    expect(envelope(repair(item).prompt).allowedWriteTargets).toEqual([]);
    expect(() => prepare(item)).toThrow("canonical target");
  });

  for (const variation of ["canonical-target", "file-requirement", "unknown-gap", "mixed-gap", "empty-gap", "stale-version"] as const) {
    test(`${variation} cannot inherit target-free semantic admission`, () => {
      const item = fixture();
      if (variation === "canonical-target") item.contract.targets = [{ canonicalTargetId: "fixed",
        locationKind: "ABSOLUTE_PATH", resolvedAbsolutePath: `${cwd}\\fixed.txt` }];
      if (variation === "file-requirement") item.contract.requirements.push({ ...item.semantic,
        requirementId: "fixed", type: "FILE_EXISTS", verificationMode: "DETERMINISTIC", expected: { path: `${cwd}\\fixed.txt` } });
      if (variation === "unknown-gap") item.result.gaps[0]!.requirementId = "unknown";
      if (variation === "mixed-gap") item.result.gaps.push({ ...item.result.gaps[0]!, gapId: "safety", requirementId:
        item.contract.requirements.find(value => value.type === "OPERATION_RESOLUTION")!.requirementId });
      if (variation === "empty-gap") item.result.gaps = [];
      if (variation === "stale-version") item.result.contractVersion += 1;
      const next = repair(item);
      expect(envelope(next.prompt).allowedWriteTargets).toEqual([]);
      expect(() => prepare(item)).toThrow("canonical target");
      expect(item.repository.listOperations(item.context.mission.id)).toEqual([]);
    });
  }

  test("canonical FILE_EXISTS repair still admits only its fixed target", () => {
    const item = fixture(); const path = `${cwd}\\fixed.txt`;
    item.contract.targets = [{ canonicalTargetId: "fixed", locationKind: "ABSOLUTE_PATH", resolvedAbsolutePath: path }];
    item.semantic.type = "FILE_EXISTS"; item.semantic.verificationMode = "DETERMINISTIC";
    item.semantic.expected = { canonicalTargetId: "fixed", resolvedAbsolutePath: path };
    const next = repair(item);
    expect(envelope(next.prompt).allowedWriteTargets).toEqual([path]);
    expect(() => prepare(item)).toThrow("outside the Acceptance Contract");
    expect(prepare(item, `Set-Content -LiteralPath '${path}' -Value 'fixture'`)?.operations[0]?.status).toBe("PREPARED");
  });
});

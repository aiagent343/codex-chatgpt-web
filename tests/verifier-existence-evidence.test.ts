import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import type { AcceptanceRequirement } from "../src/workbench/mission/acceptance";

// Regression: ordinary-UI evidence called FILE_EXISTS exact=true without any
// expected bytes. These tests use isolated files and never invoke a model/tool.
const fixtures: Array<{ root: string; db: WorkbenchDatabase }> = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.db.close();
    const target = realpathSync(f.root);
    if (!target.startsWith(realpathSync(tmpdir()) + sep)
      || !target.includes("verifier-existence-evidence-")) throw Error("Unsafe fixture cleanup");
    rmSync(target, { recursive: true });
  }
});
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function fixture(type: string, actual: string, expected: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "verifier-existence-evidence-"));
  const db = new WorkbenchDatabase(":memory:");
  fixtures.push({ root, db });
  const conversation = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "existence-evidence-fixture" });
  const goal = "Create result.json with the values read from input files, then verify the contents.";
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "fixture",
    goal, cwd: root, threadId: "fixture-thread" });
  const path = join(root, "result.json");
  writeFileSync(path, actual);
  const requirement: AcceptanceRequirement = { requirementId: "REQ_FILE", description: "File evidence",
    type, required: true, verificationMode: "DETERMINISTIC", evidenceRefs: [], status: "PENDING",
    expected: { path, ...expected } };
  repository.setAcceptanceContract(context.mission.id, { schemaVersion: 1, contractVersion: 1,
    missionId: context.mission.id, originalUserRequest: goal, normalizedGoal: goal,
    requirements: [requirement], createdAt: new Date().toISOString() },
  repository.getMission(context.mission.id)!.fencingToken);
  return { root, path, repository, context, verifier: new MissionVerifier(repository),
    completion: new MissionCompletionCoordinator(recovery) };
}

test("FILE_EXISTS has no exact-match claim without an expected content comparison", () => {
  const actual = '["鏉炬煆-64b1","娓呮硥-903a","鏄熻景-f7e2"]';
  const f = fixture("FILE_EXISTS", actual);
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
  expect(result.requirements[0]?.status).toBe("PASS");
  const evidence = result.evidence.find(e => e.kind === "FILESYSTEM_EXISTS")!;
  expect(evidence.exists).toBe(true);
  expect(evidence.sha256).toBe(digest(actual));
  expect(evidence.actualLength).toBe(Buffer.byteLength(actual));
  expect(evidence).not.toHaveProperty("exact");
  expect(evidence).not.toHaveProperty("expectedSha256");
  expect(evidence.summary).toContain("contentComparison=not_requested");
  expect(evidence.summary).not.toContain("exact=true");
});

test("FILE_EXISTS with an incidental content field still proves only existence", () => {
  const f = fixture("FILE_EXISTS", "same", { content: "same" });
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
  const evidence = result.evidence.find(e => e.kind === "FILESYSTEM_EXISTS")!;
  expect(evidence).not.toHaveProperty("exact");
  expect(evidence).not.toHaveProperty("expectedLength");
  expect(evidence).not.toHaveProperty("expectedSha256");
});

test("the real completion prompt separates existence from correctness and still requires semantic verification", () => {
  const f = fixture("FILE_EXISTS", '["wrong"]');
  const outcome = f.completion.begin(f.context.mission.id, "Everything is correct.", f.root);
  expect(outcome.action).toBe("MODEL_VERIFY");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
  if (outcome.action !== "MODEL_VERIFY") throw Error("Expected model verification");
  expect(outcome.prompt).toContain("FILESYSTEM_EXISTS proves only that a file exists");
  expect(outcome.prompt).toContain("a digest of actual bytes alone does not establish expected contents");
  expect(outcome.prompt).not.toContain('"exact":true');
});

test.each([
  { name: "matching Chinese bytes", actual: "松柏", expected: { content: "松柏" }, exact: true },
  { name: "mismatched Chinese bytes", actual: "鏉炬煆", expected: { content: "松柏" }, exact: false },
  { name: "empty expected bytes", actual: "", expected: { content: "" }, exact: true },
  { name: "no expected bytes", actual: "anything", expected: {}, exact: false },
  { name: "malformed envelope cannot use matching display text", actual: "OK",
    expected: { content: "OK", expectedBytesBase64: "T0s=", expectedBytesSha256: "invalid", expectedByteLength: 2 }, exact: false },
])("FILE_EXACT keeps its byte-comparison semantics: $name", sample => {
  const f = fixture("FILE_EXACT", sample.actual, sample.expected);
  const result = f.verifier.verifyDeterministic(f.context.mission.id, f.root);
  const evidence = result.evidence.find(e => e.kind === "FILE_CONTENT_EXACT")!;
  expect(evidence.exact).toBe(sample.exact);
  expect(result.requirements[0]?.status).toBe(sample.exact ? "PASS" : "FAIL");
  if (sample.exact) expect(evidence.expectedSha256).toBe(digest(sample.actual));
  else expect(f.verifier.createResult(f.context.mission.id, result, digest("claim"),
    { status: "PASS", reasonCode: "untrusted_claim", gaps: [] }).status).not.toBe("PASS");
});

test("a later content change still blocks a model PASS at the completion boundary", () => {
  const f = fixture("FILE_EXACT", "correct", { content: "correct" });
  const pending = f.completion.begin(f.context.mission.id, "Correct.", f.root);
  if (pending.action !== "MODEL_VERIFY") throw Error("Expected model verification");
  writeFileSync(f.path, "wrong");
  const result = f.completion.finishModel(f.context.mission.id, pending,
    { status: "PASS", reasonCode: "model_claim", gaps: [] });
  expect(result.action).not.toBe("COMPLETE");
  expect(f.repository.getMission(f.context.mission.id)?.status).not.toBe("COMPLETED");
});

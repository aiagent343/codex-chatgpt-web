import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { ArtifactService } from "../src/workbench/artifacts";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import { AttachmentService } from "../src/workbench/attachments";
import { ConversationManager } from "../src/workbench/manager";
import { WorkbenchLogger } from "../src/workbench/logging";
import { AutonomousModeController } from "../src/workbench/autonomous/controller";
import type { CodexRunner } from "../src/workbench/types";

const fixtures: Array<{ root: string; db: WorkbenchDatabase }> = [];
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
afterEach(() => { for (const f of fixtures.splice(0)) { f.db.close(); rmSync(f.root, { recursive: true, force: true }); } });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zlp-retention-"));
  const db = new WorkbenchDatabase(join(root, "db.sqlite")); fixtures.push({ root, db });
  const c = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const artifacts = new ArtifactService(db, join(root, "artifacts"));
  const initial = artifacts.prepare(c.id, randomUUID(), "pdf");
  const original = (await artifacts.finishFromAssistant(initial, "# 原始文档\n\n## 摘要\n这是独立测试文档，不是用户的真实业务内容。\n\n## 边界\n源文件应保留，修订文件应另行生成并验证字节。" )).record;
  const sourceId = randomUUID(), sourcePath = join(root, "attachments", c.id, sourceId, "source.pdf");
  const sourceBytes = readFileSync(original.absolutePath);
  mkdirSync(dirname(sourcePath), { recursive: true }); writeFileSync(sourcePath, sourceBytes);
  const user = db.appendMessage(c.id, "USER", "请完善附件 PDF", { role: "user", metadata: { attachments: [{ id: sourceId }] } });
  db.createAttachment({ id: sourceId, conversationId: c.id, messageId: user.id, filename: "source.pdf", storedPath: sourcePath,
    mimeType: "application/pdf", sizeBytes: sourceBytes.length, sha256: hash(sourceBytes), documentKind: "pdf" });
  db.updateArtifact(original.id, { sourceAttachmentIds: [sourceId] }, ["ready"]);
  const goal = "请把刚才的 PDF 做得更加精美，生成新的 PDF，保留原文件。";
  db.appendMessage(c.id, "USER", goal, { role: "user" }); // Follow-up deliberately has no attachment.
  const repo = new MissionRepository(db), recovery = new PostToolRecoveryCoordinator(repo, { instanceId: "retention-fixture" });
  const context = recovery.createTurnMission({ conversationId: c.id, title: goal, goal, cwd: root, threadId: "fixture-thread" });
  const prepared = artifacts.prepareForPrompt(c.id, randomUUID(), goal)!;
  artifacts.bindMission(prepared, context.mission.id);
  const updated = (await artifacts.finishFromAssistant(prepared, "# 修订文档\n\n## 摘要\n这是独立测试生成的修订文档，不代表真实模型质量通过。\n\n## 验收\n原输入和原修订来源仍然保留，新文件具有独立身份。" )).record;
  const verifier = new MissionVerifier(repo);
  // Optional invocation keeps the pre-fix reproduction executable.
  (verifier as any).installSourceStorageRoots?.({ attachments: join(root, "attachments"), artifacts: artifacts.root });
  return { root, db, c, original, updated, sourceId, sourcePath, sourceBytes, repo, recovery, verifier,
    mission: context.mission, completion: new MissionCompletionCoordinator(recovery, verifier) };
}

test("PDF follow-up forwards fresh preservation proof for both upload and revision source", async () => {
  const f = await fixture();
  const outcome = f.completion.begin(f.mission.id, `PDF 文档已生成：${f.updated.filename}`, f.root);
  expect(outcome.action).toBe("MODEL_VERIFY");
  if (outcome.action !== "MODEL_VERIFY") throw new Error("Expected real semantic quality routing");
  const evidence = outcome.deterministic.evidence.filter(e => e.kind === "DOCUMENT_SOURCE_PRESERVED");
  expect(evidence).toHaveLength(2);
  expect(evidence.map(e => e.sourceId).sort()).toEqual([f.sourceId, f.original.id].sort());
  expect(evidence.every(e => e.exact === true && e.exists === true && e.sha256 === e.expectedSha256)).toBe(true);
  expect(outcome.prompt).toContain("DOCUMENT_SOURCE_PRESERVED");
  expect(outcome.prompt).toContain(f.sourceId);
  expect(outcome.prompt).toContain(f.original.id);
  expect(outcome.prompt).toContain("not visual quality");
  expect(f.repo.getMission(f.mission.id)?.status).toBe("VERIFYING");
  expect(hash(readFileSync(f.sourcePath))).toBe(hash(f.sourceBytes));
}, 30000);

for (const mode of ["missing", "changed", "foreign-conversation", "wrong-owner-path", "unsettled-upload", "changed-original"] as const) {
  test(`source preservation refuses ${mode} without regenerating or destroying files`, async () => {
    const f = await fixture();
    if (mode === "missing") renameSync(f.sourcePath, f.sourcePath + ".retained-test-backup");
    if (mode === "changed") writeFileSync(f.sourcePath, Buffer.concat([f.sourceBytes, Buffer.from("\nchanged")]));
    if (mode === "foreign-conversation") {
      const foreign = f.db.createConversation({ cwd: f.root, model: "chatgpt-web/high", effort: "high" });
      f.db.sqlite.query("UPDATE attachments SET conversation_id=? WHERE id=?").run(foreign.id, f.sourceId);
    }
    if (mode === "wrong-owner-path") {
      const other = join(f.root, "attachments", "other.pdf"); writeFileSync(other, f.sourceBytes);
      f.db.sqlite.query("UPDATE attachments SET stored_path=? WHERE id=?").run(other, f.sourceId);
    }
    if (mode === "unsettled-upload") f.db.sqlite.query("UPDATE attachments SET upload_request_id=?,upload_state='writing' WHERE id=?").run(randomUUID(), f.sourceId);
    if (mode === "changed-original") writeFileSync(f.original.absolutePath, Buffer.from("not the original PDF"));
    const count = f.db.listArtifacts(f.c.id).length;
    const outcome = f.completion.begin(f.mission.id, `PDF 文档已生成：${f.updated.filename}`, f.root);
    expect(outcome.action).toBe("WAITING_USER");
    expect(f.db.listArtifacts(f.c.id)).toHaveLength(count);
    expect(f.db.getArtifact(f.updated.id)?.status).toBe("ready");
    expect(f.repo.listAttempts(f.mission.id).some(a => a.component === "verify-gap-repair")).toBe(false);
  }, 30000);
}

test("source changed during model review prevents completion on final deterministic reread", async () => {
  const f = await fixture();
  const outcome = f.completion.begin(f.mission.id, `PDF 文档已生成：${f.updated.filename}`, f.root);
  expect(outcome.action).toBe("MODEL_VERIFY");
  if (outcome.action !== "MODEL_VERIFY") throw new Error("Expected verifier");
  writeFileSync(f.sourcePath, Buffer.from("changed while review was running"));
  const result = f.completion.finishModel(f.mission.id, outcome, { status: "PASS", reasonCode: "fixture-only", gaps: [] });
  expect(result.action).toBe("WAITING_USER");
  expect(f.repo.getMission(f.mission.id)?.status).not.toBe("COMPLETED");
}, 30000);

for (const autonomous of [false, true]) {
  test(`manager wires the configured source storage into ${autonomous ? "autonomous" : "normal"} completion`, async () => {
    const f = await fixture();
    const customRoot = join(f.root, "custom-input-store");
    renameSync(join(f.root, "attachments"), customRoot);
    const customPath = join(customRoot, f.c.id, f.sourceId, "source.pdf");
    f.db.sqlite.query("UPDATE attachments SET stored_path=? WHERE id=?").run(customPath, f.sourceId);
    const artifacts = new ArtifactService(f.db, join(f.root, "artifacts"));
    const runner: CodexRunner = { cliVersion: "fixture-only", async runTurn() { throw new Error("No model dispatch in wiring fixture"); } };
    const manager = new ConversationManager(f.db, runner, new WorkbenchLogger(join(f.root, "log")), artifacts,
      f.recovery, undefined, new AutonomousModeController(f.recovery, autonomous));
    manager.installAttachmentService(new AttachmentService(f.db, customRoot));
    const completion = (manager as any).completion;
    const verifier: MissionVerifier = autonomous ? completion.completion.verifier : completion.verifier;
    const evidence = verifier.verifyDeterministic(f.mission.id, f.root).evidence
      .filter(e => e.kind === "DOCUMENT_SOURCE_PRESERVED");
    expect(evidence).toHaveLength(2);
    expect(evidence.find(e => e.sourceId === f.sourceId)?.path).toBe(customPath);
  }, 30000);
}

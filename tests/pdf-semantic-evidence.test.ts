import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { ArtifactService } from "../src/workbench/artifacts";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { modelVerifierPrompt } from "../src/workbench/mission/acceptance";

test("PDF completion verifier receives byte-parsed content, not just a file hash or a candidate claim", async () => {
  const root = mkdtempSync(join(tmpdir(), "pdf-semantic-evidence-"));
  const db = new WorkbenchDatabase(":memory:");
  try {
    const repository = new MissionRepository(db);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "pdf-evidence-test" });
    const conversation = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
    const goal = "请生成一份非常详细的中文 PDF 文档，说明三份资金的规则和风险，并提供下载。";
    const context = recovery.createTurnMission({ conversationId: conversation.id, title: "fixture", goal, cwd: root, threadId: "fixture" });
    const service = new ArtifactService(db, join(root,"artifacts"));
    const prepared = service.prepare(conversation.id,"fixture","pdf");
    service.bindMission(prepared, context.mission.id);
    const completed = await service.finishFromAssistant(prepared,"# 资金规则\n\n总资金300000美元。\n\n## 风险\n\n备用资金不保证盈利。BODY_EVIDENCE_41B7");
    const verifier = new MissionVerifier(repository);
    const contract = verifier.ensureContract(context.mission.id, root);
    contract.requirements.push({ requirementId:"REQ_BODY", description:"详细解释规则与风险",
      type:"SEMANTIC_COMPLETENESS", required:true, verificationMode:"MODEL_ASSISTED", status:"PENDING", evidenceRefs:[] });
    repository.setAcceptanceContract(context.mission.id,contract,repository.getMission(context.mission.id)!.fencingToken);
    const result = verifier.verifyDeterministic(context.mission.id, root, completed.displayText);
    const evidence = result.evidence.find(e => e.kind === "ARTIFACT_DOCUMENT_CONTENT");
    expect(evidence).toBeDefined();
    expect(evidence!.sourceId).toBe(completed.record.id);
    expect(evidence!.sha256).toBe(completed.record.sha256!);
    expect(evidence!.summary).toContain("BODY_EVIDENCE_41B7");
    expect(evidence!.summary).toContain(context.mission.id);
    expect(evidence!.summary).toContain("not task success");
    expect(result.modelAssistedPending.length).toBeGreaterThan(0);
    const prompt = modelVerifierPrompt({nonce:"a".repeat(32),contract:result.contract,candidateFinal:completed.displayText,
      evidence:result.evidence,requirements:result.contract.requirements});
    expect(prompt).toContain("BODY_EVIDENCE_41B7");
    // Mutated bytes must not get a semantic evidence envelope from stale registry data.
    writeFileSync(completed.record.absolutePath,"%PDF-corrupt");
    const rejected = verifier.verifyDeterministic(context.mission.id, root, completed.displayText);
    expect(rejected.evidence.some(e=>e.kind === "ARTIFACT_DOCUMENT_CONTENT")).toBe(false);
    expect(rejected.gaps.length).toBeGreaterThan(0);
  } finally {
    db.close();
    const resolved = realpathSync(root);
    if (!resolved.startsWith(realpathSync(tmpdir())+sep) || !resolved.includes("pdf-semantic-evidence-")) throw Error("Unsafe cleanup");
    rmSync(resolved,{recursive:true});
  }
},120_000);

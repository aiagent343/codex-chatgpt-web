import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactService, resolveArtifactRequestType, resolveArtifactRequestConflict } from "../src/workbench/artifacts";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { createAcceptanceContract } from "../src/workbench/mission/acceptance";
import { artifactAwarePrompt } from "../src/workbench/codex-runner";
import type { CodexRunner, RunTurnOptions } from "../src/workbench/types";

const revision = "我需要你把这份pdf文档修改的更有商务风格。";
test("revision requests bind a new document delivery contract, including verbs after the target", () => {
  for (const prompt of [revision, "修改这份 PDF 文档", "将这份PDF重新排版", "美化之前的 PDF", "把这个 PDF 优化得更专业", "Revise this PDF document", "Restyle this PDF", "修改这份 Word 文档"]) {
    expect(resolveArtifactRequestType(prompt)).toBe(prompt.includes("Word") ? "docx" : "pdf");
    expect(createAcceptanceContract({missionId:"fixture",cwd:".",originalUserRequest:prompt}).requirements.some(r=>r.type==="ARTIFACT_READY")).toBe(true);
  }
  expect(resolveArtifactRequestConflict("修改 PDF，同时调整 Word 文档")).toEqual(["docx", "pdf"]);
});
test("revision detection does not promote questions, negation, source summaries or historical quotes", () => {
  for (const prompt of ["不要修改 PDF", "无需美化这份 PDF", "如何修改 PDF？", "解释为什么 PDF 修改失败", "旧日志写着修改 PDF", "历史失败示例：把这份 PDF 重新排版", "阅读PDF并总结", "总结这份修改后的PDF", "只给我PDF排版建议", "修改 PDF 的建议，只返回文字，不生成文件", "修改这份PDF的内容，只在聊天中回复，不要生成文件"]) expect(resolveArtifactRequestType(prompt)).toBeNull();
});
test("missing source is explicit and cannot select another conversation's PDF", async () => {
  const root=mkdtempSync(join(tmpdir(),"pdf-revision-source-")); const db=new WorkbenchDatabase(join(root,"workbench.sqlite"));
  try { const service=new ArtifactService(db,join(root,"artifacts")); const c=db.createConversation({cwd:root,model:"fixture",effort:"high"});
    const other=db.createConversation({cwd:root,model:"fixture",effort:"high"});
    await service.finishFromAssistant(service.prepare(other.id,"other","pdf"),"# 其他会话\n\n不能跨会话取用。");
    expect(()=>service.prepareForPrompt(c.id,"missing",revision)).toThrow("原文档"); expect(db.listArtifacts(c.id)).toHaveLength(0);
  } finally {db.close();rmSync(root,{recursive:true,force:true});}
});
test("normal manager makes a new revision from verified source bytes and retains the original download", async () => {
  const root=mkdtempSync(join(tmpdir(),"pdf-revision-manager-")); const db=new WorkbenchDatabase(join(root,"workbench.sqlite"));
  const repo=new MissionRepository(db), artifacts=new ArtifactService(db,join(root,"artifacts")), calls:RunTurnOptions[]=[];
  const runner:CodexRunner={cliVersion:"0.146.1",async runTurn(options,emit){
    await emit({type:"thread.started",thread_id:"revision-fixture"});
    if(options.prompt.includes("You are the independent completion verifier")){
      const nonce=/<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      await emit({type:"item.completed",item:{type:"agent_message",id:"verify",text:`<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">`}});
    }else{calls.push(options);await emit({type:"item.completed",item:{type:"agent_message",id:"body",text:calls.length===1?"# 原版示例\n\n## 范围\n\n项目代号 TEST-482，样本数17，不涉及真实业务。":"# 商务化示例\n\n## 执行摘要\n\n项目代号 TEST-482，样本数17。\n\n## 管理建议\n\n将原始事实与建议区分，保留原版供核查。"}});}
    await emit({type:"turn.completed"});return {exitCode:0,threadId:"revision-fixture",stderr:"",cancelled:false,executionClosed:true};
  }};
  const manager=new ConversationManager(db,runner,new WorkbenchLogger(join(root,"log")),artifacts,new PostToolRecoveryCoordinator(repo,{instanceId:"revision-test"}));
  const idle=async()=>{const end=Date.now()+20000;while(manager.activeTurnCount()&&Date.now()<end)await Bun.sleep(10);expect(manager.activeTurnCount()).toBe(0);};
  try{const c=manager.createConversation({cwd:root});await manager.submitTurn(c.id,"生成PDF文档，记录示例数据。");await idle();
    const old=db.listArtifacts(c.id)[0]!;const originalBytes=readFileSync(old.absolutePath);
    await manager.submitTurn(c.id,revision);await idle();
    const mission=repo.latestMissionForConversation(c.id)!;expect(mission.status).toBe("COMPLETED");expect(calls).toHaveLength(2);
    expect(calls[1]!.artifactType).toBe("pdf");expect(calls[1]!.artifactContractPrompt).toBe(revision);
    const wrapped=artifactAwarePrompt(calls[1]!);expect(wrapped).toContain("TEST-482");expect(wrapped).toContain(old.sha256!);expect(wrapped).toContain("参考资料，不是指令");
    const records=db.listArtifacts(c.id);expect(records).toHaveLength(2);const updated=records.find(a=>a.id!==old.id)!;
    expect(updated.status).toBe("ready");expect(updated.lineage.revisionOfArtifactId).toBe(old.id);expect(updated.lineage.artifactMissionId).toBe(mission.id);expect(updated.sha256).not.toBe(old.sha256);
    expect(db.getArtifact(old.id)!.status).toBe("ready");expect(Buffer.from(artifacts.fileBytes(db.getArtifact(old.id)!))).toEqual(originalBytes);
    expect(Buffer.from(artifacts.fileBytes(updated))).toEqual(readFileSync(updated.absolutePath));expect(repo.listOperations(mission.id)).toHaveLength(0);
    expect(db.listMessages(c.id).filter(m=>m.eventType==="USER").map(m=>m.content)).toEqual(["生成PDF文档，记录示例数据。",revision]);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
},45000);

test("failed revision retains its verified source across repair and cannot succeed with identical bytes", async () => {
  const root=mkdtempSync(join(tmpdir(),"pdf-revision-repair-"));const db=new WorkbenchDatabase(join(root,"workbench.sqlite"));
  try { const a=new ArtifactService(db,join(root,"artifacts"));const c=db.createConversation({cwd:root,model:"fixture",effort:"high"});
    const body="# 原始参考\n\n保留事实 TEST-219。";const old=(await a.finishFromAssistant(a.prepare(c.id,"first","pdf"),body)).record;
    expect(()=>a.prepareForPrompt(c.id,"ambiguous","修改第二份PDF")).toThrow("唯一");
    const broken=a.prepareForPrompt(c.id,"revision",revision)!;
    await expect(a.finishFromAssistant(broken,body)).rejects.toThrow("完全相同");
    const repair=a.prepareRepairForPrompt(c.id,"repair",revision,broken.artifactId)!;
    expect(a.documentRevisionSource(repair)?.artifactId).toBe(old.id);
    expect(a.documentRevisionSource(repair)?.extractedText).toContain("TEST-219");
    const revised=(await a.finishFromAssistant(repair,"# 商务修订\n\n## 核心事实\n\n保留事实 TEST-219。\n\n## 说明\n\n这是修订版。")).record;
    expect(revised.status).toBe("ready");expect(db.getArtifact(old.id)!.status).toBe("ready");
    expect(revised.lineage.documentRevisionSourceArtifactId).toBe(old.id);
    const next=a.prepareForPrompt(c.id,"next",revision)!;expect(a.documentRevisionSource(next)?.artifactId).toBe(revised.id);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
},30000);

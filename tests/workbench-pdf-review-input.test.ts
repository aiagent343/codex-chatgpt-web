import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import {generateStructuredDocumentBytes,parseStructuredDocument} from "../src/artifacts/semantic-office-document";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ArtifactService } from "../src/workbench/artifacts";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner } from "../src/workbench/types";
import { createHash } from "node:crypto";

for(const mode of ["missing-renderer","complete-review","text-only-review"] as const) {
const runTest=mode!=="missing-renderer"&&!process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH?test.skip:test;
runTest("PDF page input lifecycle: "+mode,async()=>{
  const root=mkdtempSync(join(tmpdir(),"pdf-review-input-")),db=new WorkbenchDatabase(join(root,"db.sqlite"));
  const repository=new MissionRepository(db), recovery=new PostToolRecoveryCoordinator(repository,{instanceId:"qa-input-fixture"});
  const artifacts=new ArtifactService(db,join(root,"artifacts"));
  let calls=0;
  const runner:CodexRunner={cliVersion:"0.146.1",async runTurn(options,emit){
    calls++;
    if(calls>1){
      expect(mode).not.toBe("missing-renderer");
      expect(options.threadId).toBe("source-thread");
      expect(options.prompt).toContain("ACTUAL_PDF_PAGE_REVIEW");
      expect(options.verifierImages?.length).toBeGreaterThan(0);
      for(const image of options.verifierImages!){
        const bytes=Buffer.from(image.url.split(",")[1]!,"base64");
        expect(bytes.readUInt32BE(0)).toBe(0x89504e47);
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(image.sha256);
      }
      const map=JSON.parse(options.prompt.split("PAGE_IMAGE_MAP:")[1]!.split("\n")[0]!);
      const reports=map.sources.map((s:any)=>({sha256:s.sha256,pages:Array.from({length:s.pageCount},(_,i)=>({page:i+1,verdict:"PASS",notes:"Scripted fixture observation only; not a real model quality verdict."}))}));
      const nonce=/<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      const pageReview=mode==="complete-review"?`<PAGE_REVIEW>${JSON.stringify(reports)}</PAGE_REVIEW>`:"";
      await emit({type:"thread.started",thread_id:"source-thread"});
      await emit({type:"item.completed",item:{id:"review",type:"agent_message",text:`<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture_only</REASON_CODE><GAPS>NONE</GAPS>${pageReview}</ZLP_VERIFY nonce="${nonce}">`}});
      return {threadId:"source-thread",exitCode:0,executionClosed:true,stderr:"",cancelled:false};
    }
    await emit({type:"thread.started",thread_id:"source-thread"});
    writeFileSync(options.nativePdf!.outputPath,await generateStructuredDocumentBytes(parseStructuredDocument("# 商务报告\n\n## 执行摘要\n这是隔离质量链路测试报告。用于验证真实文档输出与页面证据之间的关系，不能充当用户任务交付。\n\n## 工作范围\n程序负责文件和页面真实性，模型负责内容和版面质量。缺少实际页面时必须保留原产物并如实报告。\n\n## 验收边界\n禁止把文件存在、哈希正确或模型的一句完成当作完整质量结论。必须检查全部成品页面。"),"pdf"));
    await emit({type:"item.completed",item:{id:"source",type:"agent_message",text:"Fixture actual native PDF file written."}});
    return {threadId:"source-thread",exitCode:0,executionClosed:true,stderr:"",cancelled:false};
  }};
  const old=process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH;if(mode==="missing-renderer")delete process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH;
  try{
    const manager=new ConversationManager(db,runner,new WorkbenchLogger(join(root,"log")),artifacts,recovery);
    const c=manager.createConversation({cwd:root,model:"chatgpt-web/high"});
    await manager.submitTurn(c.id,"生成一份精美商务风格的 PDF 报告并提供下载，内容说明文件质量检查的范围与边界。");
    for(let i=0;i<1000&&manager.activeTurnCount();i++)await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0);expect(calls).toBe(mode==="missing-renderer"?1:mode==="complete-review"?2:4);
    const m=repository.latestMissionForConversation(c.id)!;
    if(m.status!==(mode==="complete-review"?"COMPLETED":"WAITING_USER"))console.error(readFileSync(join(root,"log"),"utf8").split("\n").slice(-8).join("\n"));
    expect(m.status).toBe(mode==="complete-review"?"COMPLETED":"WAITING_USER");
    expect(repository.latestVerificationResult(m.id)?.reasonCode).toBe(mode==="missing-renderer"?"pdf_visual_review_input_unavailable":mode==="complete-review"?"fixture_only":"verifier_protocol_invalid");
    expect(repository.listCheckpoints(m.id).some(c=>(c.state as Record<string,unknown>).missionEvent==="MISSION_CHATGPT_PDF_PAGE_REVIEW")).toBe(mode==="complete-review");
    expect(db.listArtifacts(c.id).filter(a=>a.status==="ready")).toHaveLength(1);
    expect(repository.listAttempts(m.id).some(a=>a.component==="verify-gap-repair")).toBe(false);
  }finally{
    if(old===undefined)delete process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH;else process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH=old;
    db.close();if(dirname(resolve(root))!==resolve(tmpdir())||!root.includes("pdf-review-input-"))throw Error("Unsafe fixture cleanup");rmSync(root,{recursive:true,force:true});
  }
},20000);
}

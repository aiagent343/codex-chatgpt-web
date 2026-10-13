import {expect,test} from "bun:test";
import {mkdtempSync,rmSync,appendFileSync,writeFileSync} from "node:fs";
import {generateStructuredDocumentBytes,parseStructuredDocument} from "../src/artifacts/semantic-office-document";
import {join,dirname,resolve} from "node:path";
import {tmpdir} from "node:os";
import {WorkbenchDatabase} from "../src/workbench/database";
import {WorkbenchLogger} from "../src/workbench/logging";
import {ArtifactService} from "../src/workbench/artifacts";
import {ConversationManager} from "../src/workbench/manager";
import {MissionRepository} from "../src/workbench/mission/repository";
import {PostToolRecoveryCoordinator} from "../src/workbench/mission/post-tool-recovery";
import {MissionRecoveryCoordinator} from "../src/workbench/mission/recovery";
import {MissionJournalFlusher} from "../src/workbench/mission/journal";
import {DurableWorkTurnCoordinator} from "../src/workbench/runtime/durable-work-turn";
import {AutonomousModeController} from "../src/workbench/autonomous/controller";
import type {CodexRunner} from "../src/workbench/types";

// Real PDF bytes/rendering and manager/SQLite; scripted model decisions are NOT
// live model qualification. No user input, installed data, or browser is touched.
for(const pump of [false,true])for(const mode of ["pass","unclosed-second","changed-source","invalid-second","fail-second"] as const){
if(pump&&mode!=="pass"&&mode!=="unclosed-second")continue;
const runTest=process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH?test:test.skip;
runTest(`long PDF quality batches ${pump?"pump":"ordinary"}: ${mode}`,async()=>{
 const root=mkdtempSync(join(tmpdir(),"pdf-review-batches-")),db=new WorkbenchDatabase(join(root,"db.sqlite"));
 const repo=new MissionRepository(db),recovery=new PostToolRecoveryCoordinator(repo,{instanceId:"batch-fixture"});
 const processRecovery=new MissionRecoveryCoordinator(repo,new MissionJournalFlusher(db,join(root,"journal.jsonl")),{instanceId:"batch-fixture",sleep:async()=>{}});
 const durable=new DurableWorkTurnCoordinator(db.sqlite,repo),autonomous=pump?new AutonomousModeController(recovery,true):undefined;
 const artifacts=new ArtifactService(db,join(root,"artifacts"));let calls=0;const maps:any[]=[];
 const runner:CodexRunner={cliVersion:"0.146.1",async runTurn(options,emit){
  calls++;await emit({type:"thread.started",thread_id:"batch-thread"});
  if(calls===1){
   const text=Array.from({length:20},(_,i)=>`# 隔离验证第${i+1}页\n\n这是受控测试内容，不是业务报告或质量合格证据。用于验证全部页图分批送检和完成约束。`).join("\n\n<!-- pagebreak -->\n\n");
   writeFileSync(options.nativePdf!.outputPath,await generateStructuredDocumentBytes(parseStructuredDocument(text),"pdf"));
   await emit({type:"item.completed",item:{id:"source",type:"agent_message",text:"Fixture actual native PDF file written."}});
  }else{
   const m=repo.latestMissionForConversation(options.conversationId)!;expect(m.status).not.toBe("COMPLETED");
   const map=JSON.parse(options.prompt.split("PAGE_IMAGE_MAP:")[1]!.split("\n")[0]!);maps.push(map);
   expect(options.verifierImages!.length).toBeLessThanOrEqual(9);expect(options.threadId).toBe("batch-thread");
   const numbers=map.sheets.flatMap((s:any)=>s.pagesLeftToRight);
   expect(numbers[0]).toBe(calls===2?1:19);
   if(calls>2&&mode==="unclosed-second")return {threadId:"batch-thread",exitCode:0,executionClosed:false,cancelled:false,stderr:"fixture missing closure"};
   const nonce=/<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
   const fail=calls>2&&mode==="fail-second";
   const reports=map.sources.map((s:any)=>({sha256:s.sha256,pages:map.sheets.filter((sh:any)=>sh.artifactSha256===s.sha256).flatMap((sh:any)=>sh.pagesLeftToRight)
    .map((page:number)=>({page,verdict:fail?"FAIL":"PASS",notes:fail?"Fixture last-batch quality defect":"Fixture only; not real ChatGPT quality evidence"}))}));
   const text=calls>2&&mode==="invalid-second"?"invalid fixture response":`<ZLP_VERIFY nonce="${nonce}"><RESULT>${fail?"FAIL_TERMINAL":"PASS"}</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>${fail?"Last pages have a fixture defect":"NONE"}</GAPS><PAGE_REVIEW>${JSON.stringify(reports)}</PAGE_REVIEW></ZLP_VERIFY nonce="${nonce}">`;
   await emit({type:"item.completed",item:{id:`review-${calls}`,type:"agent_message",text}});
   if(calls===2&&mode==="changed-source")appendFileSync(db.listArtifacts(options.conversationId).find(a=>a.status==="ready")!.absolutePath,"\nfixture changed");
  }
  return {threadId:"batch-thread",exitCode:0,executionClosed:true,cancelled:false,stderr:""};
 }};
 try{
  const manager=new ConversationManager(db,runner,new WorkbenchLogger(join(root,"log")),artifacts,recovery,processRecovery,autonomous,undefined,undefined,durable);
  const c=manager.createConversation({cwd:root,model:"chatgpt-web/high"});await manager.submitTurn(c.id,"生成一份精美商务风格的 PDF 测试报告并提供下载。");
  const deadline=Date.now()+45000;while(manager.activeTurnCount()&&Date.now()<deadline)await Bun.sleep(20);
  expect(manager.activeTurnCount()).toBe(0);
  const m=repo.latestMissionForConversation(c.id)!;
  expect(calls).toBe(mode==="changed-source"?2:mode==="invalid-second"?5:3);
  expect(m.status).toBe(mode==="pass"?"COMPLETED":mode==="fail-second"?"FAILED_TERMINAL":"WAITING_USER");
  expect(db.listArtifacts(c.id).filter(a=>a.status==="ready")).toHaveLength(1);
  expect(repo.listAttempts(m.id).filter(a=>a.component==="verify-gap-repair")).toHaveLength(0);
  expect(db.listMessages(c.id).filter(m=>m.eventType==="USER")).toHaveLength(1);
  if(mode==="pass")expect(maps.flatMap(map=>map.sheets.flatMap((s:any)=>s.pagesLeftToRight))).toEqual(Array.from({length:20},(_,i)=>i+1));
  if(pump)expect(autonomous!.turnPump.hasUnsettledContinuation(m.id)).toBe(false);
 }finally{
  db.close();if(dirname(resolve(root))!==resolve(tmpdir())||!root.includes("pdf-review-batches-"))throw Error("Unsafe fixture cleanup");rmSync(root,{recursive:true,force:true});
 }
},60000);
}

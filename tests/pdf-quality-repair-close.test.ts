import {expect,test} from "bun:test";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {generateStructuredDocumentBytes,parseStructuredDocument} from "../src/artifacts/semantic-office-document";
import {join,dirname,resolve} from "node:path";
import {tmpdir} from "node:os";
import {WorkbenchDatabase} from "../src/workbench/database";
import {WorkbenchLogger} from "../src/workbench/logging";
import {ArtifactService} from "../src/workbench/artifacts";
import {ConversationManager} from "../src/workbench/manager";
import {MissionRepository} from "../src/workbench/mission/repository";
import {PostToolRecoveryCoordinator} from "../src/workbench/mission/post-tool-recovery";
import type {CodexRunner} from "../src/workbench/types";

// Actual manager, managed artifacts, SQLite and renderer; synthetic model only.
// Proves quality FAIL reaches the existing revision flow, never model quality.
const runTest=process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH?test:test.skip;
runTest("standard-close page quality failure drives one revision and hash-bound re-review",async()=>{
 const root=mkdtempSync(join(tmpdir(),"pdf-quality-repair-close-")),db=new WorkbenchDatabase(join(root,"db.sqlite"));
 const repo=new MissionRepository(db),recovery=new PostToolRecoveryCoordinator(repo,{instanceId:"quality-repair-fixture"});
 const artifacts=new ArtifactService(db,join(root,"artifacts"));let calls=0;const reviewed:string[]=[];
 const runner:CodexRunner={cliVersion:"0.146.1",async runTurn(options,emit){
  calls++;await emit({type:"thread.started",thread_id:"quality-repair-thread"});
  let text:string;
  if(calls===1||calls===3){
   await emit({type:"item.completed",item:{id:"progress-"+calls,type:"agent_message",text:"正在通过原生工具制作文件，还没有完成。"}});
   expect(db.listArtifacts(options.conversationId).at(-1)?.status).toBe("generating");
   if(calls===3){expect(options.prompt).toContain("Page 1");expect(options.prompt).toContain("hierarchy");expect(options.prompt).toContain("spacing");}
   text="# 商务质量隔离报告\n\n## 执行摘要\n这是受控的真实文档生成和修订链路测试，不是用户报告，不可当作模型能力证明。\n\n## 内容与边界\n质量结论来自模型，程序仅校验产物真实性、原文件保护和逐页覆盖。\n\n## "+(calls===3?"修订后的结构":"初稿结构")+"\n不同版本必须重新渲染并重新检查，不能复用旧文件的质量结论。";
  }else{
   expect(calls===2||calls===4).toBe(true);expect(options.verifierImages!.length).toBeGreaterThan(0);
   const map=JSON.parse(options.prompt.split("PAGE_IMAGE_MAP:")[1]!.split("\n")[0]!);
   const hash=map.sources[0].sha256;reviewed.push(hash);
   const fail=calls===2,nonce=/<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
   const reports=map.sources.map((s:any)=>({sha256:s.sha256,pages:map.sheets.filter((sh:any)=>sh.artifactSha256===s.sha256).flatMap((sh:any)=>sh.pagesLeftToRight).map((page:number)=>({page,verdict:fail?"FAIL":"PASS",notes:fail?"Page 1: improve hierarchy.":"Synthetic revised-page observation, not real quality evidence."}))}));
   text='<ZLP_VERIFY nonce="'+nonce+'"><RESULT>'+(fail?"FAIL_RECOVERABLE":"PASS")+'</RESULT><REASON_CODE>fixture_quality</REASON_CODE><GAPS>'+(fail?"Page 1: improve hierarchy.</GAPS><GAPS>Page 1: improve spacing.":"NONE")+'</GAPS><PAGE_REVIEW>'+JSON.stringify(reports)+'</PAGE_REVIEW></ZLP_VERIFY>';
  }
  if(calls===1||calls===3){
   expect(options.nativePdf?.outputPath).toBeTruthy();
   writeFileSync(options.nativePdf!.outputPath,await generateStructuredDocumentBytes(parseStructuredDocument(text),"pdf"));
   text="Fixture wrote an actual workspace PDF; not a real model quality result.";
  }
  await emit({type:"item.completed",item:{id:"result-"+calls,type:"agent_message",text}});
  return {threadId:"quality-repair-thread",exitCode:0,executionClosed:true,cancelled:false,stderr:""};
 }};
 try{
  const manager=new ConversationManager(db,runner,new WorkbenchLogger(join(root,"log")),artifacts,recovery);
  const c=manager.createConversation({cwd:root,model:"chatgpt-web/high"});
  await manager.submitTurn(c.id,"生成一份精美商务风格的 PDF 报告并提供下载，说明文档质量检查的范围和边界。");
  const deadline=Date.now()+20000;while(manager.activeTurnCount()&&Date.now()<deadline)await Bun.sleep(20);
  expect(manager.activeTurnCount()).toBe(0);expect(calls).toBe(4);
  const m=repo.latestMissionForConversation(c.id)!;expect(m.status).toBe("COMPLETED");
  expect(reviewed).toHaveLength(2);expect(reviewed[0]).not.toBe(reviewed[1]);
  const reports=repo.listCheckpoints(m.id).filter(c=>(c.state as any).missionEvent==="MISSION_CHATGPT_PDF_PAGE_REVIEW");
  expect(reports.map(c=>(c.state as any).decision)).toEqual(["FAIL_RECOVERABLE","PASS"]);
  expect(repo.listOperations(m.id)).toHaveLength(0);
  expect(repo.listAttempts(m.id).filter(a=>a.component==="verify-gap-repair")).toHaveLength(1);
  expect(db.listMessages(c.id).filter(m=>m.eventType==="USER")).toHaveLength(1);
 }finally{
  db.close();if(dirname(resolve(root))!==resolve(tmpdir())||!root.includes("pdf-quality-repair-close-"))throw Error("Unsafe fixture cleanup");
  rmSync(root,{recursive:true,force:true});
 }
},30000);

test("unconfirmed native writer closure never publishes its otherwise valid PDF",async()=>{
 const root=mkdtempSync(join(tmpdir(),"pdf-quality-repair-close-")),db=new WorkbenchDatabase(join(root,"db.sqlite"));
 const artifacts=new ArtifactService(db,join(root,"artifacts"));let calls=0;
 const runner:CodexRunner={cliVersion:"0.146.1",async runTurn(options,emit){
  calls++;
  writeFileSync(options.nativePdf!.outputPath,await generateStructuredDocumentBytes(parseStructuredDocument("# Closure fixture\n\nValid PDF bytes cannot substitute for confirmed execution closure."),"pdf"));
  await emit({type:"item.completed",item:{id:"final",type:"agent_message",text:"PDF generated"}});
  return {threadId:"unclosed-native",exitCode:0,executionClosed:false,cancelled:false,stderr:""};
 }};
 try{
  const manager=new ConversationManager(db,runner,new WorkbenchLogger(join(root,"log")),artifacts);
  const c=manager.createConversation({cwd:root,model:"chatgpt-web/high"});
  await manager.submitTurn(c.id,"生成一份 PDF 报告并提供下载。");
  const deadline=Date.now()+10000;while(manager.activeTurnCount()&&Date.now()<deadline)await Bun.sleep(20);
  expect(manager.activeTurnCount()).toBe(0);expect(calls).toBe(1);
  expect(db.listArtifacts(c.id).filter(a=>a.status==="ready")).toHaveLength(0);
  expect(db.listMessages(c.id).some(m=>m.content.includes("Native PDF writer returned without confirmed execution closure"))).toBe(true);
 }finally{
  db.close();if(dirname(resolve(root))!==resolve(tmpdir())||!root.includes("pdf-quality-repair-close-"))throw Error("Unsafe fixture cleanup");
  rmSync(root,{recursive:true,force:true});
 }
},15000);

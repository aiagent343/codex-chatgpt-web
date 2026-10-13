import {expect,test} from "bun:test";
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from "node:fs";
import {createHash} from "node:crypto";
import {join,dirname,resolve} from "node:path";
import {tmpdir} from "node:os";
import {generateStructuredDocumentBytes,parseStructuredDocument} from "../src/artifacts/semantic-office-document";
import {WorkbenchDatabase} from "../src/workbench/database";
import {WorkbenchLogger} from "../src/workbench/logging";
import {ArtifactService} from "../src/workbench/artifacts";
import {AttachmentService} from "../src/workbench/attachments";
import {ConversationManager} from "../src/workbench/manager";
import {MissionRepository} from "../src/workbench/mission/repository";
import {PostToolRecoveryCoordinator} from "../src/workbench/mission/post-tool-recovery";
import {encodeCodexAgentLoopHandoff} from "../src/workbench/mission/agent-loop-handoff";
import {AutonomousModeController} from "../src/workbench/autonomous/controller";
import {encodeCodexPlanProjection} from "../src/workbench/autonomous/plan-projection";
import type {CodexRunner} from "../src/workbench/types";

const runTest=process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH?test:test.skip;
// Real manager, upload reservations, artifact registry and renderer. Synthetic
// model/operations prove control flow only, never actual model layout quality.
for (const autonomousEnabled of [false, true]) runTest(`uploaded PDF survives two stable tool handoffs then actual byte registration and page review (queued=${autonomousEnabled})`,async()=>{
 const root=mkdtempSync(join(tmpdir(),"native-pdf-continuation-")),db=new WorkbenchDatabase(join(root,"db.sqlite"));
 const repo=new MissionRepository(db),recovery=new PostToolRecoveryCoordinator(repo,{instanceId:"native-continuation"});
 const artifacts=new ArtifactService(db,join(root,"artifacts")),attachments=new AttachmentService(db,join(root,"attachments"));
 let calls=0,planCalls=0,planOutput="",output="",artifactId="",nonce="",requestPath="";
 const runner:CodexRunner={cliVersion:"0.146.1",async runTurn(options,emit){
  await emit({type:"thread.started",thread_id:"native-continuation-thread"});
  if(autonomousEnabled && planCalls===0){
   planCalls++;planOutput=options.nativePdf!.outputPath;
   const planNonce=/<ZLP_CODEX_PLAN nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
   await emit({type:"item.completed",item:{id:"plan",type:"agent_message",text:encodeCodexPlanProjection(planNonce,
    [{phase:"Document",step:"Revise the PDF and review every page",progress:"PENDING",evidence:["New PDF and page images"]}])}});
   return{threadId:"native-continuation-thread",exitCode:0,executionClosed:true,cancelled:false,stderr:""};
  }
  calls++;
  const mission=repo.latestMissionForConversation(options.conversationId)!;let text:string;
  if(calls<=3){
   const rows=db.listArtifacts(options.conversationId);expect(rows).toHaveLength(1);
   const record=rows[0]!;expect(record.status).toBe("generating");expect(record.sourceAttachmentIds).toEqual([input.id]);
   expect(record.lineage.artifactMissionId).toBe(mission.id);
   if(calls===1){
    output=options.nativePdf!.outputPath;artifactId=record.id;nonce=options.artifactNonce!;
    if(autonomousEnabled)expect(output).toBe(planOutput);
    requestPath=join(artifacts.requestRoot,record.turnId+".json");
    if(!autonomousEnabled)expect(options.prompt).toContain(JSON.stringify(input.storedPath));
    writeFileSync(join(dirname(output),"layout.cjs"),"// partial script must survive continuation");
   }else{
    expect(options.threadId).toBe("native-continuation-thread");expect(record.id).toBe(artifactId);
    expect(options.artifactNonce).toBe(nonce);expect(options.nativePdf!.outputPath).toBe(output);
    expect(existsSync(requestPath)).toBe(true);
    expect(readFileSync(join(dirname(output),"layout.cjs"),"utf8")).toContain("partial script");
   }
   if(calls<3){
    const step=repo.listSteps(mission.id).find(s=>s.id===mission.currentStepId)!;
    let op=repo.prepareOperation({missionId:mission.id,stepId:step.id,attemptId:step.currentAttemptId!,
      operationKey:"read-"+calls,toolName:"shell_command",safetyClass:"READ_ONLY",operationInput:{command:"Get-ChildItem -Name"+calls}},mission.fencingToken);
    op=repo.transitionOperation(op.id,"DISPATCHING",mission.fencingToken);
    op=repo.transitionOperation(op.id,"DISPATCHED",mission.fencingToken);
    op=repo.transitionOperation(op.id,"COMPLETED",mission.fencingToken,{output:{exitCode:0,output:"fixture listing"}});
    text=encodeCodexAgentLoopHandoff({schemaVersion:1,kind:"COMPLETED_OPERATION_RECONCILIATION",missionId:mission.id,operationIds:[op.id],traceId:"native-test-"+calls});
   }else{
    writeFileSync(output,await generateStructuredDocumentBytes(parseStructuredDocument("# Revised fixture report\n\n## Executive summary\nThis revised document retains the original facts and improves layout.\n\n## Evidence\nSynthetic continuation test only, not user business content."),"pdf"));
    text="The actual revised PDF is ready for page review.";
   }
  }else{
   expect(calls).toBe(4);expect(options.verifierImages!.length).toBeGreaterThan(0);
   const map=JSON.parse(options.prompt.split("PAGE_IMAGE_MAP:")[1]!.split("\n")[0]!);
   const reports=map.sources.map((s:any)=>({sha256:s.sha256,pages:map.sheets.filter((sh:any)=>sh.artifactSha256===s.sha256).flatMap((sh:any)=>sh.pagesLeftToRight).map((page:number)=>({page,verdict:"PASS",notes:"Synthetic review fixture, not model quality evidence."}))}));
   const n=/<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
   text=`<ZLP_VERIFY nonce="${n}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS><PAGE_REVIEW>${JSON.stringify(reports)}</PAGE_REVIEW></ZLP_VERIFY>`;
  }
  await emit({type:"item.completed",item:{id:"result-"+calls,type:"agent_message",text}});
  return{threadId:"native-continuation-thread",exitCode:0,executionClosed:true,cancelled:false,stderr:""};
 }};
 const manager=new ConversationManager(db,runner,new WorkbenchLogger(join(root,"log")),artifacts,recovery,undefined,
  autonomousEnabled ? new AutonomousModeController(recovery,true) : undefined);
 manager.installAttachmentService(attachments);
 const c=manager.createConversation({cwd:root,model:"chatgpt-web/high"});
 const bytes=await generateStructuredDocumentBytes(parseStructuredDocument("# Original fixture report\n\nOriginal facts are retained. Synthetic source, not a business report."),"pdf");
 const upload={conversationId:c.id,uploadRequestId:crypto.randomUUID(),filename:"source.pdf",mimeType:"application/pdf"};
 attachments.reserve({...upload,sizeBytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")});
 const input=attachments.store({...upload,bytes});
 try{
  await manager.submitTurn(c.id,"请把这份PDF做得更加精美、商务风格，生成新的PDF并提供下载，保留原文件。",[input.id]);
  const end=Date.now()+25000;while(manager.activeTurnCount()&&Date.now()<end)await Bun.sleep(20);
  expect(manager.activeTurnCount()).toBe(0);expect(calls).toBe(4);
  expect(repo.latestMissionForConversation(c.id)!.status).toBe("COMPLETED");
  expect(db.listArtifacts(c.id)).toHaveLength(1);expect(db.getArtifact(artifactId)!.status).toBe("ready");
  expect(repo.listOperations(repo.latestMissionForConversation(c.id)!.id)).toHaveLength(2);
  expect(readFileSync(input.storedPath).equals(Buffer.from(bytes))).toBe(true);
  expect(db.listMessages(c.id).filter(m=>m.eventType==="USER")).toHaveLength(1);
  expect(existsSync(requestPath)).toBe(false);
 }finally{db.close();if(dirname(resolve(root))!==resolve(tmpdir())||!root.includes("native-pdf-continuation-"))throw Error("Unsafe cleanup");rmSync(root,{recursive:true,force:true});}
},35000);

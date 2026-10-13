import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService, AppServerApprovalBridge } from "../src/workbench/mission/approval";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { DESKTOP_APPLICATION_POLICY_ENV, DESKTOP_APPLICATION_TOOL } from "../src/workbench/desktop-application";

for (const complete of [true,false]) test(`stdio dynamic turn ${complete?"completes":"fails closed"} with ${complete?"present":"missing"} item completion`,async()=>{
  const root=mkdtempSync(join(tmpdir(),"desktop-stdio-")),db=new WorkbenchDatabase(":memory:");
  const path="E:\\XM\\terminal64.exe",conversation=db.createConversation({cwd:root,model:"chatgpt-web/high",effort:"high"});
  const repository=new MissionRepository(db),post=new PostToolRecoveryCoordinator(repository,{instanceId:"desktop-stdio",leaseMs:60_000});
  const context=post.createTurnMission({conversationId:conversation.id,title:"desktop",goal:path+"，打开这个程序",cwd:root});
  const operation=repository.prepareOperation({missionId:context.mission.id,stepId:context.step.id,attemptId:context.attempt.id,
    operationKey:"desktop-once",toolName:DESKTOP_APPLICATION_TOOL,operationInput:{path},safetyClass:"NON_IDEMPOTENT_SIDE_EFFECT",
    expectedEffect:{relayCallId:"call-dynamic-1"}},context.mission.fencingToken);
  const approvals=new ApprovalLifecycleService(db,repository);let launches=0;
  const policy={targets:[{path,sha256:"a".repeat(64),guards:[]}],userEnvironment:{USERPROFILE:"C:\\Users\\Test",APPDATA:"C:\\Users\\Test\\AppData\\Roaming",
    LOCALAPPDATA:"C:\\Users\\Test\\AppData\\Local",TEMP:"C:\\Users\\Test\\AppData\\Local\\Temp",TMP:"C:\\Users\\Test\\AppData\\Local\\Temp"}};
  const runner=new ProcessAppServerCodexRunner({executable:process.execPath,executableArgsPrefix:[join(import.meta.dir,"fixtures/dynamic-desktop-app-server.ts")],
    expectedExecutableSha256:null,codexHome:root,repository,postToolRecovery:post,receiveTimeoutMs:2000,
    env:{...process.env,CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY:"on-request",CODEX_WEB_GPT_WORKBENCH_SANDBOX:"workspace-write",[DESKTOP_APPLICATION_POLICY_ENV]:JSON.stringify(policy)},
    desktopApplicationOpener:async()=>{launches++;return {success:true,launched:true,windowConfirmed:true,path,reason:"offline_fixture",processId:123};}});
  const bridge=new AppServerApprovalBridge(approvals,{send:m=>runner.sendApprovalResponse(m)},r=>runner.resolveApprovalLineage(r));runner.installApprovalBridge(bridge);
  const decisions:Promise<unknown>[]=[];
  const unsubscribe=approvals.subscribe(conversation.id,a=>{if(a.status!=="REQUESTED") return;
    const pending=Promise.resolve().then(async()=>{approvals.recordDecision({approvalId:a.id,conversationId:conversation.id,decision:"accept",expectedVersion:a.version});await bridge.sendPending(a.id,conversation.id);});
    void pending.catch(()=>{});decisions.push(pending);});
  try {
    const result=await runner.runTurn({conversationId:conversation.id,prompt:complete?"fixture-complete":"fixture-omit-completion",cwd:root,
      model:"chatgpt-web/high",effort:"high",missionId:context.mission.id,stepId:context.step.id,attemptId:context.attempt.id},async event=>{
      if(event.type==="thread.started"&&event.thread_id) post.bindThread(context.mission.id,context.attempt.id,event.thread_id);
      if(event.type==="turn.started"&&event.thread_id&&event.turn_id) post.bindAppServerTurn(context.mission.id,context.attempt.id,event.thread_id,event.turn_id);
      if(event.type==="item.completed"&&event.item?.id) post.settleAppServerToolItem(context.mission.id,event.item.id,
        event.item.success?"completed":"failed",{success:event.item.success,contentItems:event.item.content_items});
    },new AbortController().signal);
    await Promise.all(decisions);
    expect(result.exitCode).toBe(complete?0:1);expect(launches).toBe(1);
    if(complete) {
      expect(result.stderr).not.toContain("unresolved reverse request");
      expect(repository.getOperation(operation.id)?.status).toBe("COMPLETED");
      expect(approvals.listPublic(conversation.id)[0]).toMatchObject({status:"RESOLVED",responseState:"SENT",decision:"APPROVED"});
    } else expect(result.stderr).toContain("unresolved reverse request");
  } finally {unsubscribe();db.close();rmSync(root,{recursive:true});}
},10_000);

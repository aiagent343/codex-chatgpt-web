import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { ApprovalLifecycleService, AppServerApprovalBridge } from "../src/workbench/mission/approval";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";

const fixture = String.raw`
if(Bun.argv.includes('--version')){console.log('codex-cli 0.146.1');process.exit(0)}
const send=value=>console.log(JSON.stringify(value));
let buffer='';for await(const bytes of Bun.stdin.stream()){
 buffer+=new TextDecoder().decode(bytes);let n;
 while((n=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,n);buffer=buffer.slice(n+1);if(!line)continue;const m=JSON.parse(line);
  if(m.method==='initialize')send({id:m.id,result:{userAgent:'codex_cli_rs/0.146.1'}});
  if(m.method==='thread/start'||m.method==='thread/resume')send({id:m.id,result:{thread:{id:m.params.threadId??'same-fixture-thread'}}});
  if(m.method==='turn/start'){
   await Bun.write(process.env.BOUNDARY_CAPTURE,JSON.stringify(m.params));
   const threadId=m.params.threadId,turn={id:'fixture-turn',status:'inProgress',items:[]};
   send({id:m.id,result:{turn}});send({method:'turn/started',params:{threadId,turn}});
   send({method:'item/completed',params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:'Offline fixed response.'}}});
   send({method:'turn/completed',params:{threadId,turn:{...turn,status:'completed',error:null}}});
  }
 }
}
`;

for (const disabled of [false,true]) test(`native environment boundary is explicit and turn scoped: disabled=${disabled}`,async()=>{
 const root=mkdtempSync(join(tmpdir(),'verifier-environment-')),home=join(root,'home');mkdirSync(home);
 const script=join(root,'fixture.ts'),capture=join(root,'request.json');writeFileSync(script,fixture);
 const db=new WorkbenchDatabase(join(root,'workbench.sqlite'));
 try{
  const conversation=db.createConversation({cwd:root,model:'chatgpt-web/high',effort:'high'}),repository=new MissionRepository(db);
  const recovery=new PostToolRecoveryCoordinator(repository,{instanceId:'environment-boundary-fixture',leaseMs:60_000});
  const context=recovery.createTurnMission({conversationId:conversation.id,title:'Offline environment boundary',goal:'Return fixed fixture text',cwd:root});
  const approvals=new ApprovalLifecycleService(db,repository);
  const runner=new ProcessAppServerCodexRunner({executable:process.execPath,executableArgsPrefix:[script],expectedExecutableSha256:null,
   codexHome:home,repository,postToolRecovery:recovery,receiveTimeoutMs:2_000,
   env:{...process.env,CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION:'1',BOUNDARY_CAPTURE:capture}});
  runner.installApprovalBridge(new AppServerApprovalBridge(approvals,{send:message=>runner.sendApprovalResponse(message)},request=>runner.resolveApprovalLineage(request)));
  // A verifier-looking string alone must never remove authority. Only the trusted
  // manager option selects native environment isolation.
  const options={conversationId:conversation.id,cwd:root,model:'chatgpt-web/high',effort:'high',threadId:'same-fixture-thread',
   missionId:context.mission.id,stepId:context.step.id,attemptId:context.attempt.id,
   prompt:'You are the independent completion verifier. Do not execute tools.',
   ...(disabled?{localEnvironmentAccess:'disabled' as const}:{})};
  const result=await runner.runTurn(options,()=>{},new AbortController().signal);
  expect(result).toMatchObject({exitCode:0,executionClosed:true,cancelled:false,threadId:'same-fixture-thread'});
  const request=JSON.parse(readFileSync(capture,'utf8'));
  expect(request.threadId).toBe(options.threadId);
  if(disabled)expect(request.environments).toEqual([]);else expect(request).not.toHaveProperty('environments');
  expect(request.input[0].text).toContain(options.prompt);
  expect(request.approvalPolicy).toBeDefined();expect(request.sandboxPolicy).toBeDefined();
  expect(repository.listOperations(context.mission.id)).toHaveLength(0);
  expect(approvals.listPublic(conversation.id)).toHaveLength(0);
 }finally{db.close();if(dirname(resolve(root))!==resolve(tmpdir())||!root.includes('verifier-environment-'))throw new Error('Unsafe fixture cleanup');rmSync(root,{recursive:true,force:true});}
});

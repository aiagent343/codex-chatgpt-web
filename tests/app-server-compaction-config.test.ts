import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService, AppServerApprovalBridge } from "../src/workbench/mission/approval";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const fixture = String.raw`
if (Bun.argv.includes('--version')) { console.log('codex-cli 0.146.1'); process.exit(0); }
const send=x=>console.log(JSON.stringify(x)); let buffer='';
for await(const chunk of Bun.stdin.stream()) { buffer+=new TextDecoder().decode(chunk); for(;;) {
 const i=buffer.indexOf('\n'); if(i<0) break; const q=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);
 if(q.method==='initialize')send({id:q.id,result:{userAgent:'codex_cli_rs/0.146.1'}});
 else if(q.method==='thread/start'||q.method==='thread/resume')send({id:q.id,result:{thread:{id:'test-thread'}}});
 else if(q.method==='turn/start') {
  send({id:q.id,result:{turn:{id:'test-turn',status:'inProgress',items:[]}}});
  send({method:'turn/started',params:{threadId:'test-thread',turn:{id:'test-turn',status:'inProgress',items:[]}}});
  send({method:'item/completed',params:{threadId:'test-thread',turnId:'test-turn',item:{id:'msg',type:'agentMessage',text:JSON.stringify(Bun.argv)}}});
  send({method:'turn/completed',params:{threadId:'test-thread',turn:{id:'test-turn',status:'completed',items:[],error:null}}});
 }
}}
`;
for (const limit of [undefined, 32000]) test(`App Server child receives only its requested compact threshold: ${limit}`, async () => {
 const root=mkdtempSync(join(tmpdir(),'cww-compact-args-'));roots.push(root);mkdirSync(join(root,'home'));
 const script=join(root,'fixture.ts');writeFileSync(script,fixture);
 const db=new WorkbenchDatabase(join(root,'state.sqlite'));
 try {
  const conversation=db.createConversation({cwd:root,model:'chatgpt-web/high',effort:'high'});
  const repo=new MissionRepository(db),post=new PostToolRecoveryCoordinator(repo,{instanceId:'compact-fixture',leaseMs:60000,codexResumeAfterToolOutput:true});
  const context=post.createTurnMission({conversationId:conversation.id,title:'Protocol fixture',goal:'No tools',cwd:root});
  const runner=new ProcessAppServerCodexRunner({executable:process.execPath,executableArgsPrefix:[script],expectedExecutableSha256:null,codexHome:join(root,'home'),repository:repo,postToolRecovery:post});
  const approval=new ApprovalLifecycleService(db,repo);
  runner.installApprovalBridge(new AppServerApprovalBridge(approval,{send:m=>runner.sendApprovalResponse(m)},r=>runner.resolveApprovalLineage(r)));
  let args:string[]=[];
  const base={conversationId:conversation.id,cwd:root,prompt:'Protocol fixture only',model:'chatgpt-web/high',effort:'high',missionId:context.mission.id,stepId:context.step.id,attemptId:context.attempt.id};
  for (const invalid of [0,-1,NaN,1.5,Infinity]) await expect(runner.runTurn({...base,modelAutoCompactTokenLimit:invalid},()=>{},new AbortController().signal)).rejects.toThrow('positive integer');
  const result=await runner.runTurn({...base,modelAutoCompactTokenLimit:limit},event=>{
   if(event.type==='thread.started'&&event.thread_id)post.bindThread(context.mission.id,context.attempt.id,event.thread_id);
   if(event.type==='turn.started'&&event.thread_id&&event.turn_id)post.bindAppServerTurn(context.mission.id,context.attempt.id,event.thread_id,event.turn_id);
   if(event.type==='item.completed'&&event.item?.type==='agent_message')args=JSON.parse(event.item.text!);
  },new AbortController().signal);
  expect(result).toMatchObject({exitCode:0,executionClosed:true,cancelled:false});
  expect(args.filter(a=>a.startsWith('model_auto_compact_token_limit='))).toEqual(limit===undefined?[]:[`model_auto_compact_token_limit=${limit}`]);
 } finally {db.close();}
},15000);

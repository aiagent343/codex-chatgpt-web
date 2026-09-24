"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {DatabaseSync}=require("node:sqlite"),ts=require("../node_modules/typescript/lib/typescript.js");
const root=path.resolve(__dirname,".."),capture=p=>p.then(value=>({value}),error=>({error}));
const handoffCode="mission_recovery_handoff_unsettled";
function modules(){
 const cache=new Map(),unused=new Set(["./database","./artifacts","./cwd","./mission/completion","./mission/acceptance","./mission/control",
 "./known-folders","./mission/agent-loop-handoff","./autonomous/controller","./autonomous/turn-pump",
 "./autonomous/recovery-controller","./model-generation-recovery","./model-router","./runtime/durable-work-turn",
 "./mission/structured-final-projection","../artifacts/semantic-office-document","./mission/tool-evidence"]);
 function load(file){
  if(cache.has(file))return cache.get(file);
  const filename=path.join(root,"src/workbench",file),source=fs.readFileSync(filename,"utf8");
  const compiled=ts.transpileModule(source,{fileName:filename,reportDiagnostics:true,
   compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  assert.equal(compiled.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error).length,0);
  const module={exports:{}};cache.set(file,module.exports);
  vm.runInNewContext(compiled.outputText,{module,exports:module.exports,Error,Date,AbortController,Buffer,queueMicrotask,process:{pid:process.pid},
   require(name){
    if(name==="node:crypto")return require(name);
    if(file.startsWith("runtime/")&&["./dispatch-attempt","./sequenced-work-turns","./stable-completion-barrier"].includes(name))return load("runtime/"+name.slice(2)+".ts");
    if(file==="mission/post-tool-recovery.ts"&&["../../adapters/chatgpt-web/environment","./agent-loop-progress","../autonomous/repair-escalation"].includes(name))return {};
    if(name==="./mission-checkpoint-resume")return load("autonomous/mission-checkpoint-resume.ts");
    if(name==="./repair-escalation")return load("autonomous/repair-escalation.ts");
    if(name==="./repair-evidence-analyzer")return {};
    if(file==="autonomous/controller.ts"){
     if(name==="./turn-pump")return load("autonomous/turn-pump.ts");
     if(["./plan-projection","./verification-coordinator","./recovery-controller","./mission-checkpoint-resume"].includes(name))return {};
    }
    if(file==="database.ts"){
     if(name==="bun:sqlite")return {Database:class{constructor(){throw new Error("No Bun or real database constructor");}}};
     if(name==="node:fs")return {existsSync(){throw new Error("No filesystem access");}};
     if(name==="./mission/schema")return load("mission/schema.ts");
     if(["./paths","./checkpoint-initialization","./sqlite-close"].includes(name))return {};
    }
    if(name==="../mission/agent-loop-handoff")return {parseCodexAgentLoopHandoff(){throw new Error("Unexpected handoff parse");}};
    if(name==="./repair-escalation")return {AutonomousRepairEscalationLayer:class{constructor(){throw new Error("Unexpected repair construction");}}};
    if(file.startsWith("mission/")&&["./types","./phase4-recovery","./approval-gate"].includes(name))return load("mission/"+name.slice(2)+".ts");
    if(name==="./acceptance")return {acceptanceTargetIdentitySnapshot(){throw new Error("Unexpected acceptance port");}};
    if(name==="./mission/phase4-recovery")return load("mission/phase4-recovery.ts");
    if(name==="./mission/control")return load("mission/control.ts");
    if(file==="mission/control.ts"&&name==="./tool-evidence")return {missionOperationTrustedForVerification(){throw new Error("No Operation fixture");}};
    if(name==="./logging"||name==="../logging")return {redactWorkbenchText:x=>x};
    if(name==="../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[{slug:"offline-model"}]};
    if(name==="./mission/failure-diagnostics")return load("mission/failure-diagnostics.ts");
    if(name==="../../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[{slug:"offline-model"}]};
    if(unused.has(name))return {}; // Unexpected calls fail; no real I/O is exposed.
    throw new Error("Unexpected dependency "+name);
   }},{filename});
  return module.exports;
 }
 return {Plan:load("autonomous/plan-projection.ts").CodexPlanProjectionCoordinator,Checkpoint:load("autonomous/mission-checkpoint-resume.ts").MissionCheckpointResumeController,Durable:load("runtime/durable-work-turn.ts").DurableWorkTurnCoordinator,PostTool:load("mission/post-tool-recovery.ts").PostToolRecoveryCoordinator,Coordinator:load("mission/recovery.ts").MissionRecoveryCoordinator,Repository:load("mission/repository.ts").MissionRepository,
  Controller:load("autonomous/controller.ts").AutonomousModeController,Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Database:load("database.ts").WorkbenchDatabase,Manager:()=>load("manager.ts").ConversationManager};
}




const {randomUUID}=require("node:crypto");
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function scenario(failBlockCheckpoint){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0,hookCalls=0,runnerCalls=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const owner="offline-plan-"+randomUUID(),cid=randomUUID(),mid=randomUUID(),thread=randomUUID(),runId=randomUUID();
 const logs=[],messages=[],releaseRunner=deferred();let conversation;
 const database={getSessionLink:()=>null,getConversation:()=>conversation,
  updateConversation:(id,fields)=>Object.assign(conversation,fields),
  appendMessage:(id,type,content,options)=>({conversationId:id,type,content,...options}),
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const value=fn();db.exec("RELEASE "+name);return value;}
   catch(error){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}finally{depth--;}
  }}};
 const repository=new m.Repository(database),recovery=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const post=Object.assign(Object.create(m.PostTool.prototype),{repository,instanceId:owner,leaseMs:600000});
 const pump=new m.Pump(post,undefined,{});
 const autonomous=Object.assign(Object.create(m.Controller.prototype),{enabled:true,turnPump:pump,checkpointResume:new m.Checkpoint(post)});
 const manager=Object.assign(Object.create(m.Manager().prototype),{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,
  database,processRecovery:recovery,missionRecovery:post,autonomousMode:autonomous,missionTurnPump:pump,
  durableWorkTurns:new m.Durable(database.sqlite,repository),logger:{write:(...args)=>logs.push(args)},
  publish:message=>messages.push(message),publishStatus:(...args)=>messages.push({status:args}),
  runner:{runTurn:async args=>{runnerCalls++;assert.equal(args.threadId,thread);await releaseRunner.promise;throw new Error("offline page crashed");}}});
 const now=new Date().toISOString();
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
 conversation={id:cid,title:"offline plan continuation",cwd:"C:/offline",model:"offline-model",status:"idle",archived:false,codexThreadId:thread};
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(mid,cid,"offline plan","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),419,now,now);
 const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},419);
 repository.setCurrentStep(mid,step.id,419);repository.transitionStep(step.id,"READY",419);repository.transitionStep(step.id,"RUNNING",419);
 const first=repository.createAttempt({missionId:mid,stepId:step.id,component:"offline-plan-initial"},419);
 repository.bindAttemptRuntime(first.id,419,{codexThreadId:thread});
 repository.transitionAttempt(first.id,"STARTED",419);repository.transitionAttempt(first.id,"ACTIVE",419);
 const work=manager.durableWorkTurns.beginExternal({workflowRunId:mid,knownThreadId:thread,
  acceptanceLineageId:"offline-"+randomUUID(),externalHumanSubmitId:randomUUID(),dispatchKey:randomUUID(),payload:"offline planning-only fixture"});
 manager.durableWorkTurns.markDispatching(work);
 manager.durableWorkTurns.settleSuccessful(work,{exitCode:0,cancelled:false,threadId:thread},"offline planning-only final");
 const assessment=manager.durableWorkTurns.assessAutomaticMissionRecovery(mid);
 assert.equal(assessment.allowed,false);assert.match(assessment.reason,/^ROUND_ONE_STABLE_BARRIER_UNAVAILABLE:/);
 const projection={schemaVersion:1,source:"CODEX",missionId:mid,nonce:"offline",sha256:"offline-no-oracle",items:[]};
 const prepared=new m.Plan(post).prepareExecution(mid,projection);
 let completion,dispatch,originalOutcome=null,atRunnerBoundary;
 const originalExecute=manager.executeTurn,originalDispatch=pump.dispatchContinuation,originalResume=manager.resumePhase4Mission;
 manager.executeTurn=function(...args){atRunnerBoundary={hasWorkTurn:Boolean(this.active?.workTurn),component:repository.listAttempts(mid).at(-1).component};
  return completion=capture(originalExecute.apply(this,args));};
 pump.dispatchContinuation=function(...args){return dispatch=originalDispatch.apply(this,args);};
 manager.resumePhase4Mission=function(...args){hookCalls++;try{const value=originalResume.apply(this,args);originalOutcome={kind:"returned",value};return value;}
  catch(error){originalOutcome={kind:"threw",message:error.message};throw error;}};
 try{
  manager.handleCodexPlanProjection(conversation,runId,mid,{action:"PLAN",...prepared});
  assert(dispatch);const dispatched=await dispatch;
  assert.equal(dispatched.value,true);assert(completion);
  assert.equal(pump.hasUnsettledContinuation(mid),false);
  const beforeRecords=JSON.stringify(db.prepare("SELECT * FROM dispatch_attempts ORDER BY id").all());
  const beforeOwner=repository.getMission(mid);
  if(failBlockCheckpoint)db.exec("CREATE TRIGGER fail_block_checkpoint BEFORE INSERT ON mission_checkpoints WHEN json_extract(NEW.state_json,'$.missionEvent')='DURABLE_WORK_TURN_RECOVERY_BLOCKED' BEGIN SELECT RAISE(ABORT,'offline block checkpoint write failure'); END");
  releaseRunner.resolve();
  const end=await completion;await new Promise(setImmediate);
  const checkpoints=repository.listCheckpoints(mid),events=repository.listRecoveryEvents(mid),mission=repository.getMission(mid);
  const blocked=checkpoints.filter(c=>c.state?.missionEvent==="DURABLE_WORK_TURN_RECOVERY_BLOCKED");
  const observation={failBlockCheckpoint,assessment,atRunnerBoundary,runnerCalls,hookCalls,originalOutcome,
   executeError:end.error?.message??null,conversationStatus:conversation.status,missionStatus:mission.status,
   startCount:checkpoints.filter(c=>c.state?.missionEvent==="COMPONENT_RESTART_STARTED").length,
   blockedCount:blocked.length,blockedReason:blocked[0]?.state.reason??null,
   unsettled:recovery.hasUnsettledComponentRecovery(mid),activeRecoveries:recovery.activeRecoveryCount(),
   continuationUnsettled:pump.hasUnsettledContinuation(mid),active:manager.active!==null,pending:manager.pendingContinuation!==null,
   dispatchRecordsUnchanged:beforeRecords===JSON.stringify(db.prepare("SELECT * FROM dispatch_attempts ORDER BY id").all()),
   ownerUnchanged:mission.ownerInstanceId===beforeOwner.ownerInstanceId&&mission.fencingToken===beforeOwner.fencingToken,
   attempts:repository.listAttempts(mid).map(a=>({component:a.component,status:a.status,failureClass:a.failureClass,failureSummary:a.failureSummary})),
   successCount:events.filter(e=>/SUCCEEDED/.test(e.eventType)).length,
   logs,messages};
  console.log("PLAN_RECOVERY "+JSON.stringify(observation));
  let failure=null;
  try{
   assert.equal(runnerCalls,1);assert.equal(atRunnerBoundary.hasWorkTurn,false);
   assert.equal(atRunnerBoundary.component,"autonomous-plan-execution");
   assert.equal(end.error,undefined);assert.equal(hookCalls,0);assert.equal(observation.startCount,0);
   assert.equal(observation.unsettled,false);assert.equal(observation.activeRecoveries,0);
   assert.equal(observation.continuationUnsettled,false);assert.equal(observation.active,false);assert.equal(observation.pending,false);
   assert.equal(observation.dispatchRecordsUnchanged,true);assert.equal(observation.ownerUnchanged,true);
   assert.equal(mission.status,"WAITING_USER");assert.equal(observation.successCount,0);
   assert.equal(observation.attempts.length,2);assert.equal(observation.attempts[1].status,"FAILED_RECOVERABLE");
   assert.equal(observation.attempts[1].failureClass,"BROWSER_PAGE_CRASH");
   assert.match(observation.attempts[1].failureSummary,/offline page crashed/);
   if(failBlockCheckpoint){assert.equal(blocked.length,0);assert.equal(conversation.status,"error");
    assert(logs.some(x=>x[1]==="turn.phase4_component_recovery_failed"&&/offline block checkpoint write failure/.test(x[2]?.message)));
    assert(messages.some(x=>x.type==="ERROR"&&/offline page crashed/.test(x.content)));
   }else{assert.equal(blocked.length,1);assert.equal(blocked[0].state.reason,assessment.reason);assert.equal(conversation.status,"idle");
    assert(messages.some(x=>x.status?.[2]==="durable_work_turn_recovery_blocked"));
   }
  }catch(error){failure=error.message;}
  return {failBlockCheckpoint,failure};
 }finally{releaseRunner.resolve();if(completion)await completion;db.close();}
}
(async()=>{const results=[];for(const fault of [false,true])results.push(await scenario(fault));
 const failed=results.filter(r=>r.failure).length;
 console.log("PLAN_RECOVERY_SUMMARY "+JSON.stringify({cases:results.length,passed:results.length-failed,failed,results}));
 if(failed)process.exitCode=1;
})().catch(error=>{console.error(error);process.exitCode=1;});

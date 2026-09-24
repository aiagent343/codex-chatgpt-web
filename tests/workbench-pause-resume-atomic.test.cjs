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
function scenario(failResumeCheckpoint){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0,scheduled=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const owner="offline-pause-atomic-"+randomUUID(),cid=randomUUID(),mid=randomUUID(),thread=randomUUID(),logs=[],messages=[];
 const conversation={id:cid,title:"offline paused WORK",cwd:"C:/offline-unused",model:"offline-model",status:"idle",archived:false,codexThreadId:thread};
 const database={getSessionLink:()=>null,getConversation:id=>id===cid?conversation:null,
  updateConversation:(id,fields)=>Object.assign(conversation,fields),appendMessage:(id,type,content,options)=>({conversationId:id,type,content,...options}),
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const value=fn();db.exec("RELEASE "+name);return value;}
   catch(error){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}finally{depth--;}
  }}};
 const repository=new m.Repository(database),recovery=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const post=Object.assign(Object.create(m.PostTool.prototype),{repository,instanceId:owner,leaseMs:600000});
 const manager=Object.assign(Object.create(m.Manager().prototype),{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,
  database,processRecovery:recovery,missionRecovery:post,durableWorkTurns:new m.Durable(database.sqlite,repository),
  logger:{write:(...args)=>logs.push(args)},publish:msg=>messages.push(msg),publishStatus:(...args)=>messages.push(args),
  scheduleContinuation(){scheduled++;throw new Error("No execution port: refusal must precede scheduling");}});
 const now=new Date().toISOString();
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(mid,cid,"offline paused WORK","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),431,now,now);
 const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},431);
 repository.setCurrentStep(mid,step.id,431);repository.transitionStep(step.id,"READY",431);repository.transitionStep(step.id,"RUNNING",431);
 const attempt=repository.createAttempt({missionId:mid,stepId:step.id,component:"offline-paused-work"},431);
 repository.transitionAttempt(attempt.id,"STARTED",431);repository.transitionAttempt(attempt.id,"ACTIVE",431);
 post.bindThread(mid,attempt.id,thread);
 const work=manager.durableWorkTurns.beginExternal({workflowRunId:mid,knownThreadId:thread,
  acceptanceLineageId:"offline-"+randomUUID(),externalHumanSubmitId:randomUUID(),dispatchKey:randomUUID(),payload:"offline paused-state fixture"});
 manager.durableWorkTurns.markDispatching(work);
 manager.durableWorkTurns.observe(work,{type:"thread.started",thread_id:thread});
 // Explicit metadata fixture, no subprocess/model/ordinary user submission. The original WORK is NOT marked successful.
 const paused=manager.requestMissionPause(cid);assert.equal(paused.expectedTransition,"PAUSED");
 assert.equal(repository.isMissionPaused(mid),true);assert.equal(recovery.hasUnsettledComponentRecovery(mid),false);
 if(failResumeCheckpoint)db.exec("CREATE TRIGGER fail_resume_checkpoint BEFORE INSERT ON mission_checkpoints WHEN json_extract(NEW.state_json,'$.missionEvent')='MISSION_RESUMED' BEGIN SELECT RAISE(ABORT,'offline resume checkpoint write failed'); END");
 const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(x=>x.name);
 const snapshot=()=>JSON.stringify(tables.map(name=>({name,rows:db.prepare('SELECT * FROM "'+name+'" ORDER BY rowid').all()})));
 const before=snapshot(),beforeMission=repository.getMission(mid),beforeThread=repository.getThreadLease(thread),messagesBefore=messages.length;
 let returned=null,error=null;
 try{
  try{returned=manager.resumePausedMissionForConversation(cid);}catch(e){error=e;}
  const after=snapshot(),current=repository.getMission(mid),checkpoints=repository.listCheckpoints(mid);
  const observation={failResumeCheckpoint,errorCode:error?.code??null,errorMessage:error?.message??null,httpStatus:error?.status??null,
   returned,recordsUnchanged:before===after,ownerBefore:beforeMission.ownerInstanceId,ownerAfter:current.ownerInstanceId,
   fenceBefore:beforeMission.fencingToken,fenceAfter:current.fencingToken,threadUnchanged:JSON.stringify(beforeThread)===JSON.stringify(repository.getThreadLease(thread)),
   pausedAfter:repository.isMissionPaused(mid),missionStatus:current.status,stepStatus:repository.listSteps(mid)[0].status,
   attemptStatus:repository.listAttempts(mid)[0].status,dispatchStates:db.prepare("SELECT state FROM dispatch_attempts").all(),
   resumedCheckpoints:checkpoints.filter(c=>c.state?.missionEvent==="MISSION_RESUMED").length,
   blockedCheckpoints:checkpoints.filter(c=>c.state?.missionEvent==="DURABLE_WORK_TURN_RECOVERY_BLOCKED").length,
   scheduled,active:manager.active!==null,pending:manager.pendingContinuation!==null,messagesAdded:messages.length-messagesBefore,logs};
  console.log("PAUSE_RESUME_ATOMIC "+JSON.stringify(observation));
  let failure=null;
  try{
   assert.equal(returned,null);assert.equal(observation.httpStatus,409);
   if(failResumeCheckpoint){assert.equal(observation.errorCode,"ERR_SQLITE_ERROR");assert.match(observation.errorMessage,/offline resume checkpoint write failed/);}
   else{assert.equal(observation.errorCode,"durable_work_turn_recovery_blocked");assert.match(observation.errorMessage,/ROUND_ONE_DISPATCH_NOT_SETTLED:ACKNOWLEDGED/);}
   assert.equal(observation.recordsUnchanged,true);assert.equal(observation.threadUnchanged,true);assert.equal(observation.ownerAfter,null);
   assert.equal(observation.fenceAfter,observation.fenceBefore);assert.equal(observation.pausedAfter,true);
   assert.equal(observation.missionStatus,"RUNNING");assert.equal(observation.stepStatus,"RUNNING");assert.equal(observation.attemptStatus,"INTERRUPTED");
   assert.equal(JSON.stringify(observation.dispatchStates),'[{"state":"ACKNOWLEDGED"}]');assert.equal(observation.resumedCheckpoints,0);assert.equal(observation.blockedCheckpoints,0);
   assert.equal(scheduled,0);assert.equal(observation.active,false);assert.equal(observation.pending,false);assert.equal(observation.messagesAdded,0);
  }catch(e){failure=e.message;}
  return {failResumeCheckpoint,failure};
 }finally{db.close();}
}
try{const results=[scenario(false),scenario(true)],failed=results.filter(r=>r.failure).length;
 console.log("PAUSE_RESUME_ATOMIC_SUMMARY "+JSON.stringify({cases:2,passed:2-failed,failed,results}));if(failed)process.exitCode=1;
}catch(error){console.error(error);process.exitCode=1;}

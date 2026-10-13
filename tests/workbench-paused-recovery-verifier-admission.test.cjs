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
    if(name==="./autonomous/turn-pump")return load("autonomous/turn-pump.ts");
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
async function scenario(kind){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0,completionCalls=0,queueCalls=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const owner="offline-recovery-verifier-admission-"+randomUUID(),cid=randomUUID(),mid=randomUUID(),thread=randomUUID(),messages=[],logs=[],writeErrors=[];
 const conversation={id:cid,title:"offline paused verification",cwd:"C:/offline-unused",model:"offline-model",status:"idle",archived:false,codexThreadId:thread};
 const database={getSessionLink:()=>null,getConversation:id=>id===cid?conversation:null,
  updateConversation:(id,fields)=>Object.assign(conversation,fields),appendMessage:(id,type,content,options)=>({conversationId:id,type,content,...options}),
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const value=fn();db.exec("RELEASE "+name);return value;}
   catch(error){writeErrors.push(error);db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}finally{depth--;}
  }}};
 const repository=new m.Repository(database),recovery=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const post=Object.assign(Object.create(m.PostTool.prototype),{repository,instanceId:owner,leaseMs:600000});
 const queue=[],pump=new m.Pump(post,event=>{queueCalls++;queue.push(event);},{});
 const autonomousMode=Object.assign(Object.create(m.Controller.prototype),{enabled:true,recovery:post,turnPump:pump});
 const manager=Object.assign(Object.create(m.Manager().prototype),{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,
  database,processRecovery:recovery,missionRecovery:post,durableWorkTurns:new m.Durable(database.sqlite,repository),
  missionTurnPump:pump,autonomousMode,completion:{resume(){completionCalls++;throw new Error("No verifier execution allowed");}},
  logger:{write:(...args)=>logs.push(args)},publish:msg=>messages.push(msg),publishStatus:(...args)=>messages.push(args)});
 try{
  const now=new Date().toISOString();
  db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
  db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
   .run(mid,cid,"offline paused verification","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),701,now,now);
  const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},701);
  repository.setCurrentStep(mid,step.id,701);repository.transitionStep(step.id,"READY",701);repository.transitionStep(step.id,"RUNNING",701);
  const attempt=repository.createAttempt({missionId:mid,stepId:step.id,component:"mission-verifier"},701);
  repository.transitionAttempt(attempt.id,"STARTED",701);repository.transitionAttempt(attempt.id,"ACTIVE",701);post.bindThread(mid,attempt.id,thread);

  // Explicit restart fixture metadata only, not WORK success, Stable Barrier, verifier PASS, or business output.
  repository.transitionMission(mid,"VERIFYING",701);
  {
   repository.recordCandidateFinal(mid,step.id,attempt.id,"offline candidate awaiting verification",701);
   post.beginModelVerifierAttempt(mid,"mission-verifier-restart"); // actual structural attempt preparation; no verifier runs
  }
  // Real repository lease-expiry recovery is the source of this RECOVERING state.
  // Only the pure at argument advances; no clock setting, process restart or lifecycle proof.
  const expiryAt=new Date(new Date(repository.getMission(mid).leaseExpiresAt).getTime()+1);
  const expiryPlan=repository.recoverExpiredMission(mid,owner,600000,expiryAt);
  assert.equal(expiryPlan.fromStatus,"VERIFYING");assert.equal(expiryPlan.recommendedAction,"RESUME_SAFE");
  assert.equal(repository.getMission(mid).status,"RECOVERING");
  assert.equal(repository.listAttempts(mid).at(-1).component,"mission-verifier-restart");
  assert.equal(manager.requestMissionPause(cid).expectedTransition,"PAUSED");
  assert.equal(repository.getMissionControl(mid).resumePhase,"RECOVERING");
  assert(!pump.hasUnsettledContinuation(mid));
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(x=>x.name);
  const snapshot=()=>JSON.stringify(tables.map(name=>({name,rows:db.prepare('SELECT * FROM "'+name+'" ORDER BY rowid').all()})));
  const before=snapshot(),beforeMission=repository.getMission(mid),messagesBefore=messages.length,beforeLease=JSON.stringify(repository.getThreadLease(thread));
  const originalAttempts=JSON.stringify(repository.listAttempts(mid)),originalCandidate=JSON.stringify(repository.latestCandidateFinal(mid));
  // Demonstrate the real downstream refusal without constructing a replacement scheduler or verifier.
  const downstream=manager.resumePhase4Mission(mid,"USER_RESUME_FROM_PAUSE");assert.equal(downstream,false);assert.equal(snapshot(),before);
  let response=null,error=null;
  try{response=manager.resumePausedMissionForConversation(cid);}catch(e){error=e;}
  await new Promise(resolve=>setImmediate(resolve));
  const current=repository.getMission(mid),control=repository.getMissionControl(mid),events=repository.listCheckpoints(mid);
  const observation={case:kind,expiryFromStatus:expiryPlan.fromStatus,expiryPlanAction:expiryPlan.recommendedAction,pausedResumePhase:control.resumePhase,durableStatus:current.status,downstreamScheduled:downstream,code:error?.code??null,httpStatus:error?.status??null,
   returnedState:response?.status??null,recordsUnchanged:snapshot()===before,pausedAfter:control.paused,pauseRequested:control.pauseRequested,
   ownerBefore:beforeMission.ownerInstanceId,ownerAfter:current.ownerInstanceId,fenceBefore:beforeMission.fencingToken,fenceAfter:current.fencingToken,
   threadUnchanged:JSON.stringify(repository.getThreadLease(thread))===beforeLease,
   attemptsUnchanged:JSON.stringify(repository.listAttempts(mid))===originalAttempts,candidateUnchanged:JSON.stringify(repository.latestCandidateFinal(mid))===originalCandidate,
   pendingAfter:manager.pendingContinuation!==null,pumpPending:pump.pendingMissions.size,active:manager.active!==null,
   queueCalls,completionCalls,queueRemaining:queue.length,workDispatches:db.prepare("SELECT COUNT(*) AS n FROM dispatch_attempts").get().n,
   resumedMessages:messages.slice(messagesBefore).filter(x=>x[2]==="mission_resumed").length,
   resumedCheckpoints:events.filter(c=>c.state?.missionEvent==="MISSION_RESUMED").length,
   messagesAdded:messages.length-messagesBefore,restartAttempts:repository.listAttempts(mid).filter(a=>a.component==="mission-verifier-restart").length,
   candidatePresent:repository.latestCandidateFinal(mid)!==null};
  console.log("PAUSED_RECOVERY_VERIFIER_ADMISSION "+JSON.stringify(observation));
  let failure=null;
  try{
   assert.equal(response,null);assert(error);assert.equal(observation.httpStatus,409);assert.equal(observation.code,"mission_resume_not_scheduled");
   for(const key of ["recordsUnchanged","pausedAfter","threadUnchanged","attemptsUnchanged","candidateUnchanged"])assert.equal(observation[key],true,key);
   for(const key of ["queueCalls","completionCalls","queueRemaining","workDispatches","resumedMessages","resumedCheckpoints","pumpPending","messagesAdded"])assert.equal(observation[key],0,key);
   assert(!observation.pendingAfter&&!observation.active&&!observation.pauseRequested);assert.equal(observation.ownerBefore,null);assert.equal(observation.ownerAfter,null);
   assert.equal(observation.fenceAfter,observation.fenceBefore);assert.equal(observation.restartAttempts,1);
   assert.equal(observation.candidatePresent,true);assert.equal(observation.pausedResumePhase,"RECOVERING");assert.equal(observation.durableStatus,"RECOVERING");
  }catch(e){failure=e.message;}
  return {case:kind,failure};
 }finally{db.close();}
}
(async()=>{
 const results=[];for(const kind of ["expired-restart-recovery"])results.push(await scenario(kind));
 const failed=results.filter(r=>r.failure).length;
 console.log("PAUSED_RECOVERY_VERIFIER_ADMISSION_SUMMARY "+JSON.stringify({cases:results.length,passed:results.length-failed,failed,results}));
 if(failed)process.exitCode=1;
})().catch(error=>{console.error(error);process.exitCode=1;});

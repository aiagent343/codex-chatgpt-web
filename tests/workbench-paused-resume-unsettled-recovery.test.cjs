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
  vm.runInNewContext(compiled.outputText,{module,exports:module.exports,Error,Date,AbortController,Buffer,queueMicrotask,
   require(name){
    if(name==="node:crypto")return require(name);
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
    if(name==="./autonomous/turn-pump")return load("autonomous/turn-pump.ts");
    if(file==="mission/control.ts"&&name==="./tool-evidence")return {missionOperationTrustedForVerification(){throw new Error("No Operation fixture");}};
    if(name==="./logging"||name==="../logging")return {redactWorkbenchText:x=>x};
    if(name==="../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[{slug:"offline-model"}]};
    if(name==="./mission/failure-diagnostics")return {normalizeModelProviderFailure:e=>({message:e.message,provider:"browser_chatgpt"}),classifyMissionError:()=>"UNKNOWN_ERROR"};
    if(unused.has(name))return {}; // Unexpected calls fail; no real I/O is exposed.
    throw new Error("Unexpected dependency "+name);
   }},{filename});
  return module.exports;
 }
 return {Coordinator:load("mission/recovery.ts").MissionRecoveryCoordinator,Repository:load("mission/repository.ts").MissionRepository,
  Controller:load("autonomous/controller.ts").AutonomousModeController,Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Database:load("database.ts").WorkbenchDatabase,Manager:()=>load("manager.ts").ConversationManager};
}


const {randomUUID}=require("node:crypto");
(async()=>{
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const owner="offline-pause-resume-"+randomUUID(),transactionErrors=[],messages=[],writes=[],handoffs=[];
 const sentinel=new Error("offline resume handoff boundary");
 const database={getSessionLink:()=>null,getConversation:id=>db.prepare("SELECT id FROM conversations WHERE id=?").get(id)
  ?{id,title:"offline paused resume",cwd:"C:/offline",model:"offline-model",status:"idle",archived:false}:null,
  updateConversation:(...args)=>{writes.push(args);return database.getConversation(args[0]);},
  appendMessage(){throw new Error("No message persistence port");},
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const value=fn();db.exec("RELEASE "+name);return value;}
   catch(e){transactionErrors.push(e);db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw e;}finally{depth--;}
  }}};
 const repository=new m.Repository(database),coordinator=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const manager=Object.create(m.Manager().prototype);
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,database,
  processRecovery:coordinator,missionRecovery:{repository,instanceId:owner,leaseMs:600000,
   ensureMissionLease:id=>repository.acquireMissionLease(id,owner,600000)},
  publishStatus:(...args)=>messages.push(args),logger:{write(){throw new Error("Unexpected logger");}},
  resumePhase4Mission:(...args)=>{handoffs.push(args);throw sentinel;}});
 const make=()=>{
  const cid=randomUUID(),mid=randomUUID(),thread=randomUUID(),now=new Date().toISOString();
  db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
  db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
   .run(mid,cid,"offline paused resume","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),311,now,now);
  const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},311);
  repository.setCurrentStep(mid,step.id,311);
  const attempt=repository.createAttempt({missionId:mid,stepId:step.id,component:"offline-codex"},311);
  repository.bindAttemptRuntime(attempt.id,311,{codexThreadId:thread});
  return {cid,mid,thread};
 };
 const snapshot=target=>JSON.stringify({mission:repository.getMission(target.mid),control:repository.getMissionControl(target.mid),
  thread:repository.getThreadLease(target.thread),attempts:repository.listAttempts(target.mid),
  events:repository.listRecoveryEvents(target.mid),checkpoints:repository.listCheckpoints(target.mid)});
 const syncCapture=fn=>{try{return {value:fn()};}catch(error){return {error};}};
 try{
  const target=make(),healthy=make();let hooks=0,healthyHooks=0;
  db.exec("CREATE TRIGGER reject_paused_resume_settlement BEFORE INSERT ON mission_recovery_events WHEN NEW.mission_id='"+target.mid+
   "' AND NEW.event_type='MISSION_RECOVERY_SUCCEEDED' BEGIN SELECT RAISE(ABORT,'offline pause-resume original settlement failure'); END");
  const plan=coordinator.planComponentFailure(target.mid,"BROWSER_PAGE_CRASH","offline paused resume ownership admission");
  const result=await capture(coordinator.execute(plan,{recreateBrowserPage:()=>{hooks++;return true;}}));
  assert.equal(result.error?.code,handoffCode);
  const originalError=result.error,originalOutcome=result.error.cause.outcome,originalWriteError=result.error.cause.settlementError;
  const paused=manager.requestMissionPause(target.cid);
  // Current pause admission must retain the pending request while recovery settlement is UNKNOWN.
  assert.equal(paused.expectedTransition,"PAUSE_PENDING_TO_PAUSED");
  assert.equal(paused.mission.status,"RECOVERING");assert.equal(paused.pauseRequested,true);
  assert.equal(repository.getMissionControl(target.mid).paused,false);
  assert.equal(repository.getMission(target.mid).ownerInstanceId,owner);
  const pendingBefore=snapshot(target),pendingMessages=messages.length,pendingWrites=writes.length;
  const pendingResponse=syncCapture(()=>manager.resumePausedMissionForConversation(target.cid));
  assert.equal(pendingResponse.error?.code,"mission_not_paused");assert.equal(pendingResponse.error?.status,409);
  assert.equal(snapshot(target),pendingBefore);assert.equal(handoffs.length,0);
  assert.equal(messages.length,pendingMessages);assert.equal(writes.length,pendingWrites);
  // Construct an already-paused legacy row ONLY in this synthetic in-memory database.
  // This is not a workaround in the current manager: keep the original resume guard coverage
  // for historical persisted states as well as the current pending-pause boundary above.
  repository.commitPause(target.mid,repository.getMission(target.mid).fencingToken);
  assert.equal(repository.getMissionControl(target.mid).paused,true);
  const before=snapshot(target),fenceBefore=repository.getMission(target.mid).fencingToken;
  const targetEventBytes=JSON.stringify(repository.listRecoveryEvents(target.mid)),messagesBefore=messages.length,writesBefore=writes.length;
  const response=syncCapture(()=>manager.resumePausedMissionForConversation(target.cid));
  const after=snapshot(target),current=repository.getMission(target.mid);
  const targetResult={pausedInitially:true,localEmpty:manager.active===null&&manager.pendingContinuation===null,
   activeRecoveries:coordinator.activeRecoveryCount(),unsettled:coordinator.hasUnsettledComponentRecovery(target.mid),
   code:response.error?.code??null,status:response.error?.status??null,handoffCalls:handoffs.length,
   reachedHandoff:response.error===sentinel,recordsUnchanged:before===after,fenceBefore,fenceAfter:current.fencingToken,
   ownerBefore:null,ownerAfter:current.ownerInstanceId,pausedAfter:repository.getMissionControl(target.mid).paused,
   targetEventsUnchanged:JSON.stringify(repository.listRecoveryEvents(target.mid))===targetEventBytes,
   messagesAdded:messages.length-messagesBefore,writesAdded:writes.length-writesBefore,
   originalErrorSame:result.error===originalError,originalOutcomePreserved:originalOutcome.kind==="returned"&&originalOutcome.value===true,
   originalWriteErrorPreserved:transactionErrors.includes(originalWriteError),hooks};
  const healthyPlan=coordinator.planComponentFailure(healthy.mid,"BROWSER_PAGE_CRASH","offline independent paired history");
  const paired=await coordinator.execute(healthyPlan,{recreateBrowserPage:()=>{healthyHooks++;return true;}});
  const healthyPause=manager.requestMissionPause(healthy.cid);
  assert.equal(healthyPause.expectedTransition,"PAUSED");
  const healthyResponse=syncCapture(()=>manager.resumePausedMissionForConversation(healthy.cid));
  const observation={...targetResult,pendingPauseRetained:true,pendingResumeCode:pendingResponse.error.code,
   legacyPausedStateSynthetic:true,pairedStatus:paired.status,healthyHooks,
   pairedHistory:!coordinator.hasUnsettledComponentRecovery(healthy.mid),
   healthyReachedHandoff:healthyResponse.error===sentinel&&handoffs.at(-1)[0]===healthy.mid,
   healthyResumed:!repository.getMissionControl(healthy.mid).paused,
   originalRecordsPreservedAfterOtherConversation:snapshot(target)===after,
   originalStillUnsettled:coordinator.hasUnsettledComponentRecovery(target.mid),
   distinctWriteErrors:new Set(transactionErrors).size};
  console.log("PAUSED_RESUME_UNSETTLED_RECOVERY "+JSON.stringify(observation));
  let failure=null;
  try{
   for(const key of ["pausedInitially","localEmpty","unsettled","recordsUnchanged","pausedAfter","targetEventsUnchanged",
    "originalErrorSame","originalOutcomePreserved","originalWriteErrorPreserved","pairedHistory","healthyReachedHandoff",
    "healthyResumed","originalRecordsPreservedAfterOtherConversation","originalStillUnsettled"])assert.equal(observation[key],true,key);
   assert.equal(observation.code,"recovery_unsettled");assert.equal(observation.status,409);
   assert.equal(observation.handoffCalls,0);assert.equal(observation.reachedHandoff,false);
   assert.equal(observation.fenceAfter,observation.fenceBefore);assert.equal(observation.ownerAfter,null);
   assert.equal(observation.messagesAdded,0);assert.equal(observation.writesAdded,0);
   assert.equal(observation.hooks,1);assert.equal(observation.healthyHooks,1);assert.equal(observation.activeRecoveries,0);
   assert.equal(observation.pairedStatus,"RECOVERED");assert.equal(observation.distinctWriteErrors,1);
  }catch(error){failure=error.message;}
  console.log("PAUSED_RESUME_UNSETTLED_RECOVERY_SUMMARY "+JSON.stringify({cases:1,passed:failure?0:1,failed:failure?1:0,failure}));
  if(failure)process.exitCode=1;
 }finally{db.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

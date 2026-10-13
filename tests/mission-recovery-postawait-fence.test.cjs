"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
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
    if(name==="../mission/agent-loop-handoff")return {parseCodexAgentLoopHandoff(){throw new Error("Unexpected handoff parse");}};
    if(name==="./repair-escalation")return {AutonomousRepairEscalationLayer:class{constructor(){throw new Error("Unexpected repair construction");}}};
    if(file.startsWith("mission/")&&["./types","./phase4-recovery","./approval-gate"].includes(name))return load("mission/"+name.slice(2)+".ts");
    if(name==="./acceptance")return {acceptanceTargetIdentitySnapshot(){throw new Error("Unexpected acceptance port");}};
    if(name==="./mission/phase4-recovery")return load("mission/phase4-recovery.ts");
    if(name==="./logging")return {redactWorkbenchText:x=>x};
    if(name==="../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[{slug:"offline-model"}]};
    if(name==="./mission/failure-diagnostics")return {normalizeModelProviderFailure:e=>({message:e.message,provider:"browser_chatgpt"}),classifyMissionError:()=>"UNKNOWN_ERROR"};
    if(unused.has(name))return {}; // Unexpected calls fail; no real I/O is exposed.
    throw new Error("Unexpected dependency "+name);
   }},{filename});
  return module.exports;
 }
 return {Coordinator:load("mission/recovery.ts").MissionRecoveryCoordinator,Repository:load("mission/repository.ts").MissionRepository,
  Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Manager:()=>load("manager.ts").ConversationManager};
}
function fixture(kind, fault=false){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 db.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run("offline-conversation");
 // Fault occurs after the recovery event INSERT inside the actual repository transaction.
 // The transaction must roll back both projections, not invent a successful terminal.
 if(fault) db.exec("CREATE TRIGGER offline_mission_success_write_fault BEFORE INSERT ON mission_checkpoints WHEN json_extract(NEW.state_json,'$.missionEvent')='MISSION_RECOVERY_SUCCEEDED' BEGIN SELECT RAISE(ABORT,'offline mission success checkpoint write refused'); END");
 const transactionErrors=[],database={sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
  const name="t"+(++depth);db.exec("SAVEPOINT "+name);
  try{const value=fn();db.exec("RELEASE "+name);return value;}
  catch(error){transactionErrors.push(error);db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}
  finally{depth--;}
 }},getSessionLink:()=>null,integrityCheck:()=>db.prepare("PRAGMA integrity_check").get().integrity_check};
 const repository=new m.Repository(database),id="offline-postawait-fence-"+kind,now=new Date().toISOString();
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(id,"offline-conversation","offline","no business","RECOVERING","offline-owner",new Date(Date.now()+600000).toISOString(),127,now,now);
 const plan={missionId:id,fromCheckpointSeq:0,currentStepId:null,interruptedAttemptId:null,completedOperations:[],retryableOperations:[],
  verifyRequiredOperations:[],unknownOperations:[],recommendedAction:"RESUME_SAFE",failureDomain:"CODEX_CHILD_CRASH",
  recoveryAction:"RESUME_CODEX",component:"codex-child",recoveryStrategy:"RESUME_COMPONENT",recoveryAttempt:1,overallRecoveryAttempt:1,fencingToken:127};
 repository.recordRecoveryEvent(id,127,"RECOVERY_PLAN_CREATED",plan);
 const counts={hook:0,flush:0};
 function coordinator(){return new m.Coordinator(repository,{flush(){counts.flush++;return {validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0};}},
  {instanceId:"offline-owner",sleep:()=>Promise.resolve()});}
 return {m,db,repository,id,plan,counts,transactionErrors,coordinator,close:()=>db.close()};
}


const drain=()=>new Promise(resolve=>setImmediate(resolve));
function integrated(kind){
 const f=fixture(kind,kind==="write-fault"),c=f.coordinator(),Manager=f.m.Manager(),manager=Object.create(Manager.prototype);
 const step=f.repository.addStep({missionId:f.id,ordinal:1,kind:"WORK",title:"offline",objective:"no business"},127);
 const attempt=f.repository.createAttempt({missionId:f.id,stepId:step.id,component:"codex-child"},127);
 const trace=[],calls=[],logs=[],updates=[];
 const record=f.repository.recordRecoveryEvent.bind(f.repository);
 f.repository.recordRecoveryEvent=(...args)=>{
  try{const value=record(...args);trace.push(args[2]);return value;}
  catch(error){trace.push("SETTLEMENT_WRITE_FAILED");throw error;}
 };
 const conversation={id:"offline-conversation",model:"offline-model",cwd:"offline-cwd",effort:"medium",status:"idle"};
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,subscribers:new Map(),
  completion:null,durableWorkTurns:null,processRecovery:c,
  database:{getConversation:()=>conversation,updateConversation:(_id,patch)=>{updates.push(patch);return {...conversation,...patch};},
   appendMessage:(id,type,content,options)=>({id:"offline-message",conversationId:id,type,content,...options})},
  logger:{write:(level,event,data)=>logs.push({level,event,data})},
  missionRecovery:{repository:f.repository,resumeAfterComponentFailure:()=>({context:{mission:f.repository.getMission(f.id),step,
    attempt:{...attempt,codexThreadId:"offline-thread"}},prompt:"offline boundary only"})},
  // Only the final execution boundary is a port: actual resume and scheduling methods run.
  executeTurn:async()=>{trace.push("EXECUTION_BOUNDARY");calls.push({events:f.repository.listRecoveryEvents(f.id).map(x=>x.eventType),
   unresolved:c.hasUnsettledComponentRecovery(f.id),mission:f.repository.getMission(f.id)});manager.active=null;}
 });
 manager.pendingCapacityRetries=new Map();
 manager.missionRecovery.cancelConversationMissions=()=>({cancelledMissionIds:[],waitingUserMissionIds:[]});
 manager.autonomousMode={enabled:false,dispatchContinuation(){throw new Error("Disabled mode must not dispatch autonomous queue");}};
 return {...f,c,manager,trace,calls,logs,updates};
}
for(const kind of ["owner-changed","fence-changed","lease-expired","terminal","unchanged"])test("post-await recovery identity must still be current: "+kind,async()=>{
 const f=integrated(kind);let waitCalls=0,observerCalls=0,observedReady=null,mutatedMission=null;
 const originalWait=f.c.waitForRecoverySettlement.bind(f.c);
 // Observe the actual promise, registering before the caller's await continuation.
 // Only this in-memory SQLite scheduling adversary is injected; the original promise is returned.
 f.c.waitForRecoverySettlement=(...args)=>{
  waitCalls++;
  const promise=originalWait(...args);
  promise.then(()=>{
   observerCalls++;f.trace.push("WAIT_RESOLVED_OBSERVER");
   observedReady=f.repository.getMission(f.id);
   if(kind==="owner-changed")f.db.prepare("UPDATE missions SET owner_instance_id=? WHERE id=?").run("offline-successor",f.id);
   if(kind==="fence-changed")f.db.prepare("UPDATE missions SET fencing_token=fencing_token+1 WHERE id=?").run(f.id);
   if(kind==="lease-expired")f.db.prepare("UPDATE missions SET lease_expires_at=? WHERE id=?").run("2000-01-01T00:00:00.000Z",f.id);
   if(kind==="terminal")f.db.prepare("UPDATE missions SET status=? WHERE id=?").run("CANCELLED",f.id);
   mutatedMission=f.repository.getMission(f.id);
  },()=>{});
  return promise;
 };
 try{
  const result=await capture(f.c.execute(f.plan,{resumeCodex:()=>{
   f.counts.hook++;f.trace.push("HOOK_ENTER");
   return f.manager.resumePhase4Mission(f.id,"CODEX_CHILD_CRASH");
  }}));
  await drain();
  const current=f.repository.getMission(f.id),records=f.repository.listCheckpoints(f.id).map(x=>x.state?.missionEvent);
  const observation={kind,modeEnabled:f.manager.autonomousEngineerModeEnabled(),hookCalls:f.counts.hook,
   waitCalls,observerCalls,observedReady,mutatedMission,current,
   result:result.value?.status??null,errorCode:result.error?.code??null,trace:f.trace,calls:f.calls,records,
   reservedAfter:f.manager.pendingContinuation!==null,activeRecoveries:f.c.activeRecoveryCount(),
   dispatchFailure:f.logs.filter(x=>x.event==="autonomous.continuation_dispatch_failed").map(x=>x.data.message)};
  console.log("RECOVERY_POSTAWAIT_FENCE "+JSON.stringify(observation));
  assert.equal(observation.modeEnabled,false);assert.equal(observation.hookCalls,1);
  assert.equal(waitCalls,1);assert.equal(observerCalls,1);
  assert.equal(observedReady.ownerInstanceId,"offline-owner");assert.equal(observedReady.fencingToken,127);
  assert.equal(observedReady.status,"RECOVERING");
  assert.equal(observation.result,"RECOVERED","preserve the original successful recovery result");
  assert.equal(observation.activeRecoveries,0);assert.equal(observation.reservedAfter,false);
  assert.deepEqual(current,mutatedMission,"continuation must not overwrite the post-settlement authoritative change");
  assert(!records.some(x=>x?.startsWith("AUTONOMOUS_TURN_")));
  if(kind==="unchanged"){
   assert.equal(observation.calls.length,1);assert.equal(observation.calls[0].unresolved,false);
   assert.equal(observation.dispatchFailure.length,0);
   assert(observation.trace.indexOf("WAIT_RESOLVED_OBSERVER")<observation.trace.indexOf("EXECUTION_BOUNDARY"));
  }else{
   assert.equal(observation.calls.length,0,"stale identity must not enter actual execution boundary");
   assert.equal(observation.dispatchFailure.length,1);
   assert(observation.dispatchFailure[0].includes("Recovery handoff UNKNOWN"));
  }
 }finally{f.close();}
});

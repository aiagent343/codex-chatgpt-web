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
    if(name==="node:crypto"||name==="node:util")return require(name);
    if(file.startsWith("runtime/")&&["./dispatch-attempt","./sequenced-work-turns","./stable-completion-barrier"].includes(name))return load("runtime/"+name.slice(2)+".ts");
    if(file==="mission/post-tool-recovery.ts"&&["../../adapters/chatgpt-web/environment","./agent-loop-progress","../autonomous/repair-escalation"].includes(name))return {};
    if(file==="mission/post-tool-recovery.ts"&&name==="./script-revision")return {
     directScriptRevision(){throw new Error("Inactive recovery must not inspect a script");},
     resolveScriptOperationIdentity(){throw new Error("Inactive recovery must not prepare an operation");}
    };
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

const test=require("node:test");
const m=modules(),json=x=>JSON.parse(JSON.stringify(x));
function fixture(status, paused=false) {
 const db=new DatabaseSync(":memory:");let depth=0,scheduled=0,executed=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");
 db.exec(m.schema);
 const owner="offline-new-owner",cid="offline-conversation",mid="offline-unknown-mission",thread="offline-thread";
 const transaction=fn=>{const run=()=>{const sp="s"+(++depth);db.exec("SAVEPOINT "+sp);
  try{const v=fn();db.exec("RELEASE "+sp);return v;}
  catch(e){db.exec("ROLLBACK TO "+sp);db.exec("RELEASE "+sp);throw e;}finally{depth--;}};run.immediate=run;return run;};
 const database={getSessionLink:()=>null,getConversation:id=>id===cid?{id:cid,status:"error",cwd:"C:/offline",model:"offline-model"}:null,
  integrityCheck:()=>db.prepare("PRAGMA integrity_check").get().integrity_check,sqlite:{query:sql=>db.prepare(sql),transaction}};
 const repository=new m.Repository(database),post=Object.assign(Object.create(m.PostTool.prototype),{repository,instanceId:owner,leaseMs:600000});
 const durable=new m.Durable(database.sqlite,repository),Manager=m.Manager();
 const manager=Object.assign(Object.create(Manager.prototype),{database,missionRecovery:post,durableWorkTurns:durable,
  active:null,pendingSubmissionConversationId:null,pendingContinuation:null,completion:null,logger:{write(){}},
  scheduleContinuation(){scheduled++;throw Error("Forbidden scheduling");},executeTurn(){executed++;throw Error("Forbidden runner");}});
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
 const at="2026-09-28T00:00:00.000Z";
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(mid,cid,"offline","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),923,at,at);
 const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},923);
 repository.setCurrentStep(mid,step.id,923);repository.transitionStep(step.id,"READY",923);repository.transitionStep(step.id,"RUNNING",923);
 const attempt=repository.createAttempt({missionId:mid,stepId:step.id,component:"offline-original"},923);
 repository.transitionAttempt(attempt.id,"STARTED",923);repository.transitionAttempt(attempt.id,"ACTIVE",923);post.bindThread(mid,attempt.id,thread);
 repository.transitionAttempt(attempt.id,"FAILED_RECOVERABLE",923);
 for(const safety of ["READ_ONLY","NON_IDEMPOTENT_SIDE_EFFECT"]) {
  const id="offline-"+safety;
  db.prepare("INSERT INTO mission_operations(id,mission_id,step_id,attempt_id,operation_key,tool_name,safety_class,status,canonical_input_hash,input_json,expected_effect_json,observed_effect_json,output_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
   .run(id,mid,step.id,attempt.id,id,"shell_command",safety,"PREPARED","a".repeat(64),"{}","{}",
    JSON.stringify({codexItemId:"offline-call-"+safety}),"null",at,at);
 }
 db.prepare("UPDATE missions SET status=?,owner_instance_id='offline-old-owner',lease_expires_at=?,updated_at=? WHERE id=?").run(status,at,at,mid);
 db.prepare("UPDATE mission_steps SET status=? WHERE id=?").run(status==="RECOVERING"?"RECOVERING":"WAITING_USER",step.id);
 db.prepare("UPDATE mission_thread_leases SET owner_instance_id='offline-old-owner',lease_expires_at=? WHERE thread_id=?").run(at,thread);
 if(paused)db.prepare("INSERT INTO mission_controls(mission_id,pause_requested,paused,resume_phase,updated_at) VALUES(?,0,1,'RECOVERING',?)").run(mid,at);
 const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(x=>x.name);
 const snapshot=()=>JSON.stringify(tables.map(name=>[name,db.prepare('SELECT * FROM "'+name+'" ORDER BY rowid').all()]));
 const counts=()=>({scheduled,executed});
 return {db,repository,post,durable,manager,database,mid,cid,snapshot,counts};
}
for(const status of ["WAITING_USER","FAILED_TERMINAL","COMPLETED","CANCELLED"]) {
 for(const entry of ["component","restart","blocked","manager"]) {
  test(entry+" rejects inactive "+status+" before lease acquisition with PREPARED effects",()=>{
   const f=fixture(status);
   try{
    const before=f.snapshot(),prior=f.repository.getMission(f.mid);
    const result=entry==="component"?f.post.resumeAfterComponentFailure(f.mid,"offline"):
     entry==="restart"?f.post.resumeAfterRestart(f.mid):
     entry==="blocked"?f.post.blockUnsafeAutomaticRecovery(f.mid,"offline"):f.manager.resumePhase4Mission(f.mid,"offline");
    const after=f.repository.getMission(f.mid);
    console.log("INACTIVE_ADMISSION "+JSON.stringify({entry,status,ownerBefore:prior.ownerInstanceId,ownerAfter:after.ownerInstanceId,
     fenceBefore:prior.fencingToken,fenceAfter:after.fencingToken,rowsUnchanged:f.snapshot()===before,...f.counts()}));
    assert.equal(result,entry==="blocked"?undefined:entry==="manager"?false:null);
    assert.deepEqual(f.counts(),{scheduled:0,executed:0});
    assert.equal(f.snapshot(),before,"rejected inactive recovery must preserve every persisted row");
   }finally{f.db.close();}
  });
 }
 test("scan heartbeat and explicit UI resume preserve inactive "+status+" PREPARED history",()=>{
  const f=fixture(status);
  try{
   const coordinator=new m.Coordinator(f.repository,{flush:()=>({validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0})},
    {instanceId:"offline-new-owner",sleep:()=>{throw Error("No hooks");}});
   const before=f.snapshot();
   assert.equal(coordinator.scan().plans.length,0);assert.equal(coordinator.renewHeartbeat(),0);
   assert.throws(()=>f.manager.resumePausedMissionForConversation(f.cid),e=>e.code==="mission_not_paused");
   assert.equal(f.manager.resumeVerification(f.mid),false);
   assert.equal(f.snapshot(),before);assert.deepEqual(f.counts(),{scheduled:0,executed:0});
  }finally{f.db.close();}
 });
}
for(const entry of ["component","blocked","manager"])test(entry+" preserves paused RECOVERING before lease acquisition",()=>{
 const f=fixture("RECOVERING",true);
 try{
  const before=f.snapshot();
  if(entry==="component")assert.equal(f.post.resumeAfterComponentFailure(f.mid,"offline"),null);
  if(entry==="blocked")f.post.blockUnsafeAutomaticRecovery(f.mid,"offline");
  if(entry==="manager")assert.equal(f.manager.resumePhase4Mission(f.mid,"offline"),false);
  assert.equal(f.snapshot(),before);assert.deepEqual(f.counts(),{scheduled:0,executed:0});
 }finally{f.db.close();}
});
test("active rejection still records WAITING_USER without settling PREPARED effects",()=>{
 const f=fixture("RECOVERING");
 try{
  const operations=JSON.stringify(f.repository.listOperations(f.mid));
  f.post.blockUnsafeAutomaticRecovery(f.mid,"offline-active-proof-missing");
  assert.equal(f.repository.getMission(f.mid).status,"WAITING_USER");
  assert.equal(JSON.stringify(f.repository.listOperations(f.mid)),operations);
  assert.equal(f.repository.listCheckpoints(f.mid).at(-1).state.missionEvent,"DURABLE_WORK_TURN_RECOVERY_BLOCKED");
 }finally{f.db.close();}
});

for(const entry of ["component","restart","blocked","manager","scan"])test("failed native process history remains excluded from "+entry,()=>{
 const f=fixture("FAILED_TERMINAL");
 try{
  f.db.exec("UPDATE mission_steps SET status='FAILED'; UPDATE mission_operations SET status='FAILED',safety_class='VERIFIABLE_SIDE_EFFECT',version=3,output_json='{\"status\":\"failed\",\"exitCode\":1,\"output\":\"sharing violation\"}'");
  const before=f.snapshot();
  if(entry==="component")assert.equal(f.post.resumeAfterComponentFailure(f.mid,"offline"),null);
  if(entry==="restart")assert.equal(f.post.resumeAfterRestart(f.mid),null);
  if(entry==="blocked")assert.equal(f.post.blockUnsafeAutomaticRecovery(f.mid,"offline"),undefined);
  if(entry==="manager")assert.equal(f.manager.resumePhase4Mission(f.mid,"offline"),false);
  if(entry==="scan"){
   const c=new m.Coordinator(f.repository,{flush:()=>({validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0})},{instanceId:"offline-new-owner",sleep:()=>{throw Error("No hooks");}});
   assert.equal(c.scan().plans.length,0);assert.equal(c.renewHeartbeat(),0);
  }
  assert.equal(f.snapshot(),before);assert.deepEqual(f.counts(),{scheduled:0,executed:0});
 }finally{f.db.close();}
});


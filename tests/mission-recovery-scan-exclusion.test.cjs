"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const ts=require("../node_modules/typescript/lib/typescript.js");
const root=path.resolve(__dirname,"..");
function loadMissionModule(entry){
 const cache=new Map();
 function load(file){
  if(cache.has(file))return cache.get(file);
  const filename=path.join(root,"src/workbench/mission",file);
  const source=fs.readFileSync(filename,"utf8");
  const output=ts.transpileModule(source,{fileName:filename,reportDiagnostics:true,
   compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  assert.deepEqual(output.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error),[]);
  const module={exports:{}};cache.set(file,module.exports);
  vm.runInNewContext(output.outputText,{module,exports:module.exports,Error,Date,
   require(name){
    if(name==="node:crypto")return require(name);
    if(name==="./phase4-recovery")return load("phase4-recovery.ts");
    if(name==="./types")return load("types.ts");
    if(name==="./approval-gate")return load("approval-gate.ts");
    if(name==="./acceptance")return {acceptanceTargetIdentitySnapshot(){throw new Error("Unexpected acceptance work during recovery scan");}};
    throw new Error("Unexpected dependency "+name);
   }
  },{filename});
  return module.exports;
 }
 return load(entry);
}
function loadCoordinator(){return loadMissionModule("recovery.ts").MissionRecoveryCoordinator;}
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
function fixture(kind){
 const lease=new Date(Date.now()+600000).toISOString(),at=new Date();
 const mission={id:"offline-scan-"+kind,status:"RECOVERING",ownerInstanceId:"offline-owner",leaseExpiresAt:lease,
  fencingToken:71,currentStepId:null,lastCheckpointSeq:0};
 const peer={...mission,id:mission.id+"-peer"};
 const planFor=id=>({missionId:id,fromCheckpointSeq:0,currentStepId:null,interruptedAttemptId:null,
  completedOperations:[],retryableOperations:[],verifyRequiredOperations:[],unknownOperations:[],recommendedAction:"RESUME_SAFE",
  failureDomain:"CODEX_CHILD_CRASH",recoveryAction:"RESUME_CODEX",component:"codex-child",recoveryStrategy:"RESUME_COMPONENT",
  recoveryAttempt:1,overallRecoveryAttempt:1,fencingToken:71});
 const events=[],calls={hook:0,flush:0,pause:0,takeover:0,planReads:[]};
 const repository={
  database:{integrityCheck:()=>"ok",sqlite:{transaction:fn=>()=>fn()}},commitPendingSafePauses(){calls.pause++;},
  listRecoverableMissions:()=>[{...mission},{...peer}],getMission:id=>id===mission.id?{...mission}:{...peer},
  latestRecoveryPlan:id=>{calls.planReads.push(id);return planFor(id);},listOperations:()=>[],
  getMissionControl:()=>null,
  listCheckpoints:id=>events.filter(event=>event.id===id).map(event=>event.checkpoint),
  recoverExpiredMission(id){
   calls.takeover++;
   // Explicit repository boundary port: exposure is measured without actual lease or database mutation.
   return {...planFor(id),fromStatus:"RECOVERING",fencingToken:72};
  },
  recordRecoveryEvent(id,fence,eventType,payload){
   const checkpoint={id:"checkpoint-"+(events.length+1),sequence:events.length+1,fencingToken:fence,
    eventType:"MISSION_STATE_CHANGE",state:{missionEvent:eventType,...payload}};
   events.push({id,fence,eventType,payload,checkpoint});return checkpoint;
  }
 };
 const Coordinator=loadCoordinator(),coordinator=new Coordinator(repository,
  {flush(){calls.flush++;return {validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0};}},
  {instanceId:"offline-owner",leaseMs:60000,componentBudget:2,overallBudget:3,sleep:()=>Promise.resolve()});
 return {mission,peer,plan:planFor(mission.id),coordinator,events,calls,at};
}
async function concurrentScan(kind){
 const f=fixture(kind),gate=deferred(),entered=deferred();
 if(kind==="backoff")f.coordinator.sleep=()=>{entered.resolve();return gate.promise;};
 const pending=f.coordinator.execute(f.plan,{resumeCodex:async()=>{
  f.calls.hook++;
  if(kind==="handler-expired"){f.mission.leaseExpiresAt="2000-01-01T00:00:00.000Z";entered.resolve();await gate.promise;}
  return true;
 }}).then(result=>({result}),error=>({error}));
 await Promise.race([entered.promise,pending.then(outcome=>{throw outcome.error??new Error("Recovery ended before entering the test gate");})]);
 const inFlightBefore=f.coordinator.activeRecoveryCount();
 const scan=f.coordinator.scan();
 const observation={kind,inFlightBefore,plans:Array.from(scan.plans,x=>x.missionId),peer:f.peer.id,
  pendingMission:f.mission.id,hookCallsDuringScan:f.calls.hook,planReads:f.calls.planReads.slice(),takeovers:f.calls.takeover,
  eventsDuringScan:f.events.map(x=>x.eventType),pauseCalls:f.calls.pause};
 gate.resolve();const outcome=await pending;
 observation.hookCallsAfter=f.calls.hook;observation.activeAfter=f.coordinator.activeRecoveryCount();
 observation.outcome=outcome.error?.code??outcome.result?.status;
 console.log("SCAN_EXCLUSION "+JSON.stringify(observation));
 assert.equal(inFlightBefore,1);assert.equal(observation.hookCallsAfter,1);assert.equal(observation.activeAfter,0);
 assert.equal(observation.pauseCalls,1);
 assert.equal(observation.outcome,kind==="backoff"?"RECOVERED":"mission_recovery_handoff_unsettled");
 assert.deepEqual(observation.plans,[f.peer.id]);
 assert.deepEqual(observation.planReads,[f.peer.id]);
 assert.equal(observation.takeovers,0);
 assert.deepEqual(observation.eventsDuringScan,["COMPONENT_RESTART_STARTED"]);
}
test("actual scan excludes recovery waiting in backoff, not another Mission",()=>concurrentScan("backoff"));
test("actual scan excludes pending hook despite expired lease, not another Mission",()=>concurrentScan("handler-expired"));
test("actual scan with no local recovery retains idle Mission plan selection",()=>{
 const f=fixture("idle"),scan=f.coordinator.scan();
 const observation={kind:"idle",plans:Array.from(scan.plans,x=>x.missionId),hookCalls:f.calls.hook,takeovers:f.calls.takeover,
  active:f.coordinator.activeRecoveryCount(),pauseCalls:f.calls.pause};
 console.log("SCAN_EXCLUSION "+JSON.stringify(observation));
 assert.deepEqual(observation.plans,[f.mission.id,f.peer.id]);assert.equal(observation.hookCalls,0);
 assert.equal(observation.takeovers,0);assert.equal(observation.active,0);assert.equal(observation.pauseCalls,1);
});
test("existing recovery retains failed dormant CLI-linked missions without scheduling replay",()=>{
 const {DatabaseSync}=require("node:sqlite"),db=new DatabaseSync(":memory:");
 try{
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");
  db.exec(loadMissionModule("schema.ts").MISSION_SCHEMA);
  const at="2026-09-29T00:00:00.000Z";
  for(const terminal of ["task_complete","turn_aborted"]){
   const id="dormant-"+terminal,conversation=id+"-conversation",step=id+"-step";
   db.prepare("INSERT INTO conversations(id) VALUES(?)").run(conversation);
   db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(id,conversation,"offline","no business","WAITING_USER","old-owner",at,3,at,at);
   db.prepare("INSERT INTO mission_steps(id,mission_id,ordinal,kind,title,objective,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(step,id,1,"WORK","offline","no business","WAITING_USER",at);
   db.prepare("INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,codex_turn_id,ended_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(id+"-attempt",id,step,1,"FAILED_RECOVERABLE","codex-child",id+"-thread",id+"-turn",at);
   db.prepare("INSERT INTO mission_thread_leases(thread_id,mission_id,owner_instance_id,lease_epoch,fence_token,lease_expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(id+"-thread",id,"old-owner",1,3,at,at,at);
  }
  const database={sqlite:{query:sql=>db.prepare(sql)},integrityCheck:()=>db.prepare("PRAGMA integrity_check").get().integrity_check};
  const Repository=loadMissionModule("repository.ts").MissionRepository,repository=new Repository(database);
  // Positive control: the real repository still selects genuinely active work.
  db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
   .run("active-control","dormant-task_complete-conversation","offline","no business","RUNNING",at,at);
  assert.deepEqual(Array.from(repository.listRecoverableMissions(),m=>m.id),["active-control"]);
  db.prepare("DELETE FROM missions WHERE id=?").run("active-control");
  const rows=()=>JSON.stringify(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
   .map(({name})=>[name,db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
  const before=rows(),Coordinator=loadCoordinator();let flushes=0;
  const coordinator=new Coordinator(repository,{flush(){flushes++;return {validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0};}},
   {instanceId:"new-owner",sleep:()=>{throw new Error("No recovery hook should run");}});
  const result=coordinator.scan(new Date("2026-09-30T00:00:00.000Z"));
  assert.equal(result.plans.length,0);
  assert.equal(coordinator.renewHeartbeat(new Date("2026-09-30T00:00:00.000Z")),0);
  assert.equal(coordinator.activeRecoveryCount(),0);
  assert.equal(flushes,2);assert.equal(rows(),before);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM missions WHERE status='WAITING_USER'").get().n,2);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length,0);
  console.log("DORMANT_HISTORY_NO_REPLAY "+JSON.stringify({retainedMissions:2,plans:0,renewedLeases:0,rowsUnchanged:true}));
 }finally{db.close();}
});

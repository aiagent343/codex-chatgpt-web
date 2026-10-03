"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {DatabaseSync}=require("node:sqlite"),ts=require("../node_modules/typescript/lib/typescript.js");
const root=path.resolve(__dirname,".."),cache=new Map();
function load(file){
 if(cache.has(file))return cache.get(file);
 const filename=path.join(root,"src/workbench/mission",file),source=fs.readFileSync(filename,"utf8");
 const compiled=ts.transpileModule(source,{fileName:filename,reportDiagnostics:true,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
 assert.equal(compiled.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error).length,0);
 const module={exports:{}};cache.set(file,module.exports);
 vm.runInNewContext(compiled.outputText,{module,exports:module.exports,Error,Date,require(name){
  if(name==="node:crypto")return require(name);
  if(["./types","./phase4-recovery","./approval-gate"].includes(name))return load(name.slice(2)+".ts");
  if(name==="./acceptance")return {acceptanceTargetIdentitySnapshot(){throw new Error("Acceptance outside offline test scope");}};
  throw new Error("Unexpected dependency "+name);
 }},{filename});
 return module.exports;
}
const Coordinator=load("recovery.ts").MissionRecoveryCoordinator,Repository=load("repository.ts").MissionRepository;
const json=x=>JSON.parse(JSON.stringify(x));
function fixture(kind){
 const db=new DatabaseSync(":memory:");let depth=0;
 db.exec("CREATE TABLE conversations (id TEXT PRIMARY KEY);");
 db.exec(load("schema.ts").MISSION_SCHEMA);
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run("offline-conversation");
 const database={sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{const name="t"+(++depth);db.exec("SAVEPOINT "+name);try{const out=fn();db.exec("RELEASE "+name);return out;}catch(e){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw e;}finally{depth--;}}},
  getSessionLink:()=>null,integrityCheck:()=>db.prepare("PRAGMA integrity_check").get().integrity_check};
 const repository=new Repository(database),id="offline-checkpoint-"+kind;
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(id,"offline-conversation","offline","no business","RECOVERING","owner-a",new Date(Date.now()+600000).toISOString(),91,new Date().toISOString(),new Date().toISOString());
 const plan={missionId:id,fromCheckpointSeq:0,currentStepId:null,interruptedAttemptId:null,completedOperations:[],retryableOperations:[],verifyRequiredOperations:[],unknownOperations:[],
  recommendedAction:"RESUME_SAFE",failureDomain:"CODEX_CHILD_CRASH",recoveryAction:"RESUME_CODEX",component:"codex-child",recoveryStrategy:"RESUME_COMPONENT",recoveryAttempt:1,overallRecoveryAttempt:1,fencingToken:91};
 repository.recordRecoveryEvent(id,91,"RECOVERY_PLAN_CREATED",plan);
 function coordinator(owner="owner-a"){
  const c=Object.create(Coordinator.prototype);
  Object.assign(c,{repository,instanceId:owner,leaseMs:60000,componentBudget:2,overallBudget:1,recoveryInFlight:new Set(),sleep:()=>Promise.resolve(),
   journal:{flush:()=>({validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0})}});
  return c;
 }
 const metadata={component:plan.component,failureDomain:plan.failureDomain,recoveryStrategy:plan.recoveryStrategy,recoveryAttempt:plan.recoveryAttempt};
 return {db,repository,id,plan,coordinator,metadata,close:()=>db.close()};
}
function pair(f,terminalType){
 const checkpoints=f.repository.listCheckpoints(f.id);
 const start=checkpoints.find(c=>c.state.missionEvent==="COMPONENT_RESTART_STARTED");
 const end=checkpoints.find(c=>c.state.missionEvent===terminalType);
 const event=f.repository.listRecoveryEvents(f.id).find(c=>c.eventType===terminalType);
 const expected={checkpointId:start.id,sequence:start.sequence};
 const observed={kind:terminalType,start:expected,reference:end?.state.recoveryStart??null,eventReference:event?.plan.recoveryStart??null,
  checkpointCount:checkpoints.length,sameFence:end?.fencingToken===start.fencingToken};
 console.log("CHECKPOINT_CORRELATION "+JSON.stringify(observed));
 assert.deepEqual(json(end.state.recoveryStart??null),expected);
 assert.deepEqual(json(event.plan.recoveryStart??null),expected);
 assert.equal(end.fencingToken,start.fencingToken);
 assert(end.sequence>start.sequence);
}
test("actual successful execute persists exact start checkpoint reference in both SQLite projections",async()=>{
 const f=fixture("success");
 try{
  let calls=0;const r=await f.coordinator().execute(f.plan,{resumeCodex:async()=>{calls++;return true;}});
  assert.equal(r.status,"RECOVERED");assert.equal(calls,1);
  pair(f,"COMPONENT_RESTART_SUCCEEDED");
  const scan=f.coordinator().scan();
  assert.deepEqual(Array.from(scan.plans,p=>p.missionId),[f.id]);
  assert.deepEqual(Array.from(scan.skippedUnsettledRecoveries),[]);
 }finally{f.close();}
});
test("unsettled original hook blocks a fresh coordinator scan and direct execute after owner change",async()=>{
 const f=fixture("unsettled");
 try{
  const originalError=new Error("offline original failure");let calls=0,error;
  try{await f.coordinator().execute(f.plan,{resumeCodex:async()=>{
   calls++;f.db.prepare("UPDATE missions SET owner_instance_id=?,fencing_token=? WHERE id=?").run("owner-b",92,f.id);
   throw originalError;
  }});}catch(e){error=e;}
  assert.equal(error?.code,"mission_recovery_handoff_unsettled");assert.equal(error.cause.outcome.error,originalError);
  const before=f.repository.listCheckpoints(f.id),c=f.coordinator("owner-b"),scan=c.scan();
  const retry=await c.execute({...f.plan,fencingToken:92},{resumeCodex:()=>{calls++;return true;}});
  const after=f.repository.listCheckpoints(f.id);
  console.log("CHECKPOINT_CORRELATION "+JSON.stringify({kind:"unsettled",plans:Array.from(scan.plans,p=>p.missionId),skipped:scan.skippedUnsettledRecoveries??null,retry:retry.status,calls,before:before.length,after:after.length}));
  assert.equal(calls,1);assert.equal(retry.status,"WAITING_USER");
  assert.deepEqual(Array.from(scan.plans),[]);assert.deepEqual(Array.from(scan.skippedUnsettledRecoveries),[f.id]);
  assert.deepEqual(json(after),json(before));
 }finally{f.close();}
});
test("an exact later terminal cannot settle an earlier same-attempt start or a legacy start",()=>{
 const f=fixture("two-starts");
 try{
  const first=f.repository.recordRecoveryEvent(f.id,91,"COMPONENT_RESTART_STARTED",f.metadata);
  const second=f.repository.recordRecoveryEvent(f.id,91,"COMPONENT_RESTART_STARTED",f.metadata);
  f.repository.recordRecoveryEvent(f.id,91,"COMPONENT_RESTART_SUCCEEDED",{...f.metadata,recoveryStart:{checkpointId:second.id,sequence:second.sequence}});
  const before=json(f.repository.listRecoveryEvents(f.id)),scan=f.coordinator().scan();
  console.log("CHECKPOINT_CORRELATION "+JSON.stringify({kind:"two-starts",first:first.id,second:second.id,plans:Array.from(scan.plans,p=>p.missionId),skipped:scan.skippedUnsettledRecoveries??null}));
  assert.deepEqual(Array.from(scan.plans),[]);
  assert.deepEqual(Array.from(scan.skippedUnsettledRecoveries),[f.id]);
  assert.deepEqual(json(f.repository.listRecoveryEvents(f.id)),before);
 }finally{f.close();}
});
for(const kind of ["false","throw"])test("actual "+kind+" outcome links FAILED to its start before bounded exhaustion",async()=>{
 const f=fixture("failed-"+kind);
 try{
  let calls=0;
  const result=await f.coordinator().execute(f.plan,{resumeCodex:()=>{calls++;if(kind==="throw")throw new Error("offline hook throw");return false;}});
  assert.equal(calls,1);assert.equal(result.status,"TERMINAL");
  pair(f,"COMPONENT_RESTART_FAILED");
  assert.equal(f.repository.getMission(f.id).status,"FAILED_TERMINAL");
  assert.deepEqual(Array.from(f.coordinator().scan().plans),[]);
 }finally{f.close();}
});

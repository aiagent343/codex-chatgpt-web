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
  vm.runInNewContext(compiled.outputText,{module,exports:module.exports,Error,Date,AbortController,Buffer,
   require(name){
    if(name==="node:crypto")return require(name);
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
  schema:load("mission/schema.ts").MISSION_SCHEMA,Manager:()=>load("manager.ts").ConversationManager};
}
function fixture(kind, fault=true){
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
 const repository=new m.Repository(database),id="offline-atomic-success-"+kind,now=new Date().toISOString();
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(id,"offline-conversation","offline","no business","RECOVERING","offline-owner",new Date(Date.now()+600000).toISOString(),117,now,now);
 const plan={missionId:id,fromCheckpointSeq:0,currentStepId:null,interruptedAttemptId:null,completedOperations:[],retryableOperations:[],
  verifyRequiredOperations:[],unknownOperations:[],recommendedAction:"RESUME_SAFE",failureDomain:"CODEX_CHILD_CRASH",
  recoveryAction:"RESUME_CODEX",component:"codex-child",recoveryStrategy:"RESUME_COMPONENT",recoveryAttempt:1,overallRecoveryAttempt:1,fencingToken:117};
 repository.recordRecoveryEvent(id,117,"RECOVERY_PLAN_CREATED",plan);
 const counts={hook:0,flush:0};
 function coordinator(){return new m.Coordinator(repository,{flush(){counts.flush++;return {validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0};}},
  {instanceId:"offline-owner",sleep:()=>Promise.resolve()});}
 return {m,db,repository,id,plan,counts,transactionErrors,coordinator,close:()=>db.close()};
}

function projection(f){
 return {
  events:f.repository.listRecoveryEvents(f.id).map(x=>x.eventType),
  checkpoints:f.repository.listCheckpoints(f.id).map(x=>({id:x.id,sequence:x.sequence,state:x.state})),
  outbox:f.db.prepare("SELECT * FROM mission_journal_outbox ORDER BY sequence").all(),
  mission:f.db.prepare("SELECT * FROM missions WHERE id=?").get(f.id)
 };
}
for(const kind of ["true","void"])test("Mission success second-write fault atomically retains original "+kind,async()=>{
 const f=fixture(kind),c=f.coordinator(),originalValue=kind==="true"?true:undefined;let beforeSettlement;
 try{
  const result=await capture(c.execute(f.plan,{resumeCodex:()=>{f.counts.hook++;beforeSettlement=projection(f);return originalValue;}}));
  const afterSettlement=projection(f),outcome=result.error?.cause?.outcome;
  const unresolved=c.hasUnsettledComponentRecovery(f.id);
  const freshScan=f.coordinator().scan();
  const observation={kind,code:result.error?.code??null,message:result.error?.message??null,
   originalOutcomeRetained:outcome?.kind==="returned"&&Object.hasOwn(outcome,"value")&&outcome.value===originalValue,
   settlementErrorRetained:result.error?.cause?.settlementError===f.transactionErrors[0],
   allProjectionsRolledBack:JSON.stringify(afterSettlement)===JSON.stringify(beforeSettlement),
   hookCalls:f.counts.hook,events:afterSettlement.events,outboxCount:afterSettlement.outbox.length,
   checkpointCount:afterSettlement.checkpoints.length,unresolved,freshPlans:freshScan.plans.length,
   startRetained:result.error?.cause?.recoveryStart?.checkpointId===beforeSettlement.checkpoints.at(-1).id,
   activeRecoveries:c.activeRecoveryCount(),integrity:f.db.prepare("PRAGMA integrity_check").get().integrity_check};
  console.log("ATOMIC_RECOVERY_SUCCESS "+JSON.stringify(observation));
  assert.equal(observation.code,handoffCode);assert(observation.originalOutcomeRetained&&observation.settlementErrorRetained&&observation.startRetained);
  assert.match(observation.message,/UNKNOWN/);assert.match(observation.message,/offline mission success checkpoint write refused/);
  assert(observation.allProjectionsRolledBack);assert.equal(observation.hookCalls,1);
  assert.deepEqual(observation.events,["RECOVERY_PLAN_CREATED","COMPONENT_RESTART_STARTED"]);
  assert.equal(observation.outboxCount,2);assert.equal(observation.checkpointCount,2);
  assert(observation.unresolved);assert.equal(observation.freshPlans,0);assert.equal(observation.activeRecoveries,0);assert.equal(observation.integrity,"ok");
 }finally{f.close();}
});
test("non-fault success commits both real repository projections once",async()=>{
 const f=fixture("control",false),c=f.coordinator();
 try{
  const result=await c.execute(f.plan,{resumeCodex:()=>{f.counts.hook++;return true;}});
  const p=projection(f),observation={kind:"control",status:result.status,hookCalls:f.counts.hook,
   events:p.events,checkpointCount:p.checkpoints.length,outboxCount:p.outbox.length,
   sequences:p.checkpoints.map(x=>x.sequence),unresolved:c.hasUnsettledComponentRecovery(f.id),
   transactionErrors:f.transactionErrors.length,activeRecoveries:c.activeRecoveryCount()};
  console.log("ATOMIC_RECOVERY_SUCCESS "+JSON.stringify(observation));
  assert.equal(observation.status,"RECOVERED");assert.equal(observation.hookCalls,1);
  assert.deepEqual(observation.events,["RECOVERY_PLAN_CREATED","COMPONENT_RESTART_STARTED","COMPONENT_RESTART_SUCCEEDED","MISSION_RECOVERY_SUCCEEDED"]);
  assert.equal(observation.checkpointCount,4);assert.equal(observation.outboxCount,4);
  assert.deepEqual(observation.sequences,[1,2,3,4]);assert(!observation.unresolved);
  assert.equal(observation.transactionErrors,0);assert.equal(observation.activeRecoveries,0);
 }finally{f.close();}
});


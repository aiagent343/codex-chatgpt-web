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
function fixture(kind){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 db.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run("offline-conversation");
 // Fault occurs after the recovery event INSERT inside the actual repository transaction.
 // The transaction must roll back both projections, not invent a successful terminal.
 db.exec("CREATE TRIGGER offline_terminal_write_fault BEFORE INSERT ON mission_checkpoints WHEN json_extract(NEW.state_json,'$.missionEvent') IN ('COMPONENT_RESTART_SUCCEEDED','COMPONENT_RESTART_FAILED') BEGIN SELECT RAISE(ABORT,'offline terminal checkpoint write refused'); END");
 const transactionErrors=[],rollbackDepths=[],database={sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
  const name="t"+(++depth);db.exec("SAVEPOINT "+name);
  try{const value=fn();db.exec("RELEASE "+name);return value;}
  catch(error){transactionErrors.push(error);rollbackDepths.push(depth);db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}
  finally{depth--;}
 }},getSessionLink:()=>null,integrityCheck:()=>db.prepare("PRAGMA integrity_check").get().integrity_check};
 const repository=new m.Repository(database),id="offline-terminal-write-"+kind,now=new Date().toISOString();
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(id,"offline-conversation","offline","no business","RECOVERING","offline-owner",new Date(Date.now()+600000).toISOString(),113,now,now);
 const plan={missionId:id,fromCheckpointSeq:0,currentStepId:null,interruptedAttemptId:null,completedOperations:[],retryableOperations:[],
  verifyRequiredOperations:[],unknownOperations:[],recommendedAction:"RESUME_SAFE",failureDomain:"CODEX_CHILD_CRASH",
  recoveryAction:"RESUME_CODEX",component:"codex-child",recoveryStrategy:"RESUME_COMPONENT",recoveryAttempt:1,overallRecoveryAttempt:1,fencingToken:113};
 repository.recordRecoveryEvent(id,113,"RECOVERY_PLAN_CREATED",plan);
 const counts={hook:0,flush:0};
 function coordinator(){return new m.Coordinator(repository,{flush(){counts.flush++;return {validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0};}},
  {instanceId:"offline-owner",sleep:()=>Promise.resolve()});}
 return {m,db,repository,id,plan,counts,transactionErrors,rollbackDepths,coordinator,close:()=>db.close()};
}
for(const kind of ["true","false","void","throw"])test("actual SQLite terminal-write fault retains hook "+kind,async()=>{
 const f=fixture(kind),originalError=new Error("original offline hook throw");
 const originalValue=kind==="true"?true:kind==="false"?false:undefined,c=f.coordinator();
 try{
  const result=await capture(c.execute(f.plan,{resumeCodex:()=>{f.counts.hook++;if(kind==="throw")throw originalError;return originalValue;}}));
  const records=f.repository.listCheckpoints(f.id),events=f.repository.listRecoveryEvents(f.id).map(x=>x.eventType);
  const freshScan=f.coordinator().scan();
  const outcome=result.error?.cause?.outcome;
  const observation={kind,code:result.error?.code??null,message:result.error?.message??null,
   originalOutcomeRetained:kind==="throw"?outcome?.kind==="threw"&&outcome.error===originalError
    :outcome?.kind==="returned"&&Object.hasOwn(outcome,"value")&&outcome.value===originalValue,
   settlementErrorRetained:result.error?.cause?.settlementError===f.transactionErrors[0],
   hookCalls:f.counts.hook,transactionErrors:f.transactionErrors.length,distinctWriteErrors:new Set(f.transactionErrors).size,rollbackDepths:f.rollbackDepths,events,
   unresolved:c.hasUnsettledComponentRecovery(f.id),freshPlans:freshScan.plans.length,activeRecoveries:c.activeRecoveryCount()};
  console.log("TERMINAL_WRITE_HANDOFF "+JSON.stringify(observation));
  assert.equal(observation.code,handoffCode);assert(observation.originalOutcomeRetained);assert(observation.settlementErrorRetained);
  assert.match(observation.message,/UNKNOWN/);assert.match(observation.message,/offline terminal checkpoint write refused/);
  // One trigger fault unwinds recordRecoveryEvent's inner transaction and
  // execute's outer atomic settlement. Two catches are not two hook attempts.
  assert.equal(observation.hookCalls,1);assert.equal(observation.transactionErrors,2);
  assert.equal(observation.distinctWriteErrors,1);assert.deepEqual(observation.rollbackDepths,[2,1]);
  assert.deepEqual(events,["RECOVERY_PLAN_CREATED","COMPONENT_RESTART_STARTED"]);
  assert.equal(records.length,2);assert(observation.unresolved);assert.equal(observation.freshPlans,0);assert.equal(observation.activeRecoveries,0);
 }finally{f.close();}
});
for(const kind of ["work","verifier"])test("actual manager "+kind+" caller does not erase a successful hook after terminal-write failure",async()=>{
 const f=fixture("caller-"+kind),Manager=f.m.Manager(),manager=Object.create(Manager.prototype);
 const updates=[],messages=[],logs=[],conversation={id:"offline-conversation",model:"offline-model",cwd:"offline-cwd",effort:"medium",status:"running"};
 const nextActive={runId:"offline-next-run",conversationId:conversation.id,missionId:f.id};
 const coordinator=f.coordinator();
 Object.assign(manager,{active:{runId:"offline-old-run",conversationId:conversation.id,missionId:f.id},subscribers:new Map(),
  logger:{write(...args){logs.push(args);}},
  database:{updateConversation(id,value){updates.push(value);},appendMessage(id,type,content,options){const value={id:"offline-message-"+messages.length,conversationId:id,type,content,...options};messages.push(value);return value;}},
  missionRecovery:{repository:f.repository,markActiveAttemptFailure(){},failSafeInFlightOperations(){},completeMission(){throw new Error("Unexpected Mission completion");}},
  processRecovery:{planComponentFailure:()=>f.plan,execute:(plan,hooks)=>coordinator.execute(plan,hooks)},
  runner:{runTurn:async()=>{throw new Error("offline runner boundary failure");}}
 });
 const hook=()=>{f.counts.hook++;manager.active=nextActive;return true;};
 manager.resumePhase4Mission=hook;manager.resumeVerification=hook;
 try{
  if(kind==="verifier")await manager.handleMissionVerifierFailure(conversation,"offline-old-run",f.id,new Error("offline verifier boundary failure"));
  else await manager.executeTurn(conversation,"offline-prompt","offline-old-run",new AbortController(),null);
  const status=messages.find(x=>x.metadata?.code===handoffCode);
  const observation={kind:"caller-"+kind,code:status?.metadata?.code??null,summary:status?.metadata?.summary??null,
   hookCalls:f.counts.hook,transactionErrors:f.transactionErrors.length,distinctWriteErrors:new Set(f.transactionErrors).size,rollbackDepths:f.rollbackDepths,updates:updates.length,activePreserved:manager.active===nextActive,
   errorMessages:messages.filter(x=>x.type==="ERROR").length,
   falselyNotScheduled:messages.some(x=>/could not be scheduled|no work was replayed/.test(x.content))};
  console.log("TERMINAL_WRITE_HANDOFF "+JSON.stringify(observation));
  assert.equal(observation.code,handoffCode);assert.equal(observation.hookCalls,1);assert.equal(observation.transactionErrors,2);
  assert.equal(observation.distinctWriteErrors,1);assert.deepEqual(observation.rollbackDepths,[2,1]);
  assert.equal(observation.updates,0);assert(observation.activePreserved);assert.equal(observation.errorMessages,0);assert(!observation.falselyNotScheduled);
  assert.match(observation.summary,/returned true/);assert.match(observation.summary,/UNKNOWN/);
 }finally{f.close();}
});

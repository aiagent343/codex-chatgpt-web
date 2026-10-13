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
    if(name==="./logging")return {redactWorkbenchText:x=>x};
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
const drain=()=>new Promise(resolve=>setImmediate(resolve));
async function scenario(kind){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const database={getSessionLink:()=>null,updateConversation(){throw new Error("Unexpected conversation mutation");},
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const result=fn();db.exec("RELEASE "+name);return result;}
   catch(error){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}
   finally{depth--;}
 }}};
 const repository=new m.Repository(database),missionId=randomUUID(),cid=randomUUID(),owner="offline-disabled-"+randomUUID(),now=new Date().toISOString();
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(missionId,cid,"offline disabled guard","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),263,now,now);
 const recovery={repository},queued=[],originalPump=new m.Pump(recovery,event=>queued.push(event),{});
 const originalController=Object.create(m.Controller.prototype);
 Object.assign(originalController,{enabled:true,recovery,turnPump:originalPump});
 const disabledPump=new m.Pump(recovery,event=>queueMicrotask(event),{});
 const disabledController=Object.create(m.Controller.prototype);
 Object.assign(disabledController,{enabled:false,recovery,turnPump:disabledPump});
 const coordinator=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const statuses=[],logs=[],manager=Object.create(m.Manager().prototype);
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,autonomousMode:disabledController,
  missionTurnPump:disabledPump,missionRecovery:recovery,processRecovery:coordinator,database,
  logger:{write:(...args)=>logs.push(args)},publishStatus:(...args)=>statuses.push(args)});
 const conversation={id:cid,status:"idle"},input={missionId,kind};
 let originalCalls=0,directCalls=0,nextCalls=0,failureCalls=0;const originalValue={nonce:randomUUID()};
 try{
  const originalPromise=capture(originalController.dispatchContinuation(input,()=>{originalCalls++;return originalValue;}));
  const before=JSON.stringify(repository.listCheckpoints(missionId));
  assert.equal(queued.length,1);assert.equal(repository.listCheckpoints(missionId)[0].state.missionEvent,"AUTONOMOUS_TURN_QUEUED");
  const disabledInitiallyEmpty=disabledPump.pendingMissions.size===0;
  const admission=manager.scheduleContinuation(conversation,input,()=>{directCalls++;},()=>{failureCalls++;});
  await drain();
  const recordsUnchanged=JSON.stringify(repository.listCheckpoints(missionId))===before;
  const priorPendingReleased=manager.pendingContinuation===null;
  const blockedStatuses=statuses.map(x=>({code:x[2],blindReplayAllowed:x[3]?.blindReplayAllowed}));
  queued.shift()();const originalResult=await originalPromise;
  assert(!originalResult.error);
  const settled=JSON.stringify(repository.listCheckpoints(missionId));
  const nextAdmission=manager.scheduleContinuation(conversation,input,()=>{nextCalls++;},()=>{failureCalls++;});await drain();
  const records=repository.listCheckpoints(missionId);
  const observation={kind,disabledInitiallyEmpty,admission,directCalls,recordsUnchanged,priorPendingReleased,
   blockedStatuses,originalCalls,originalValuePreserved:originalResult.value.value===originalValue,
   originalEvents:records.map(x=>x.state.missionEvent),originalReceiptCorrelated:records.every(x=>x.state.actionId===originalResult.value.receipt.actionId),
   nextAdmission,nextCalls,nextDidNotCreateAutonomousQueue:JSON.stringify(records)===settled,
   finalPendingReleased:manager.pendingContinuation===null,modeStillDisabled:disabledController.enabled===false,
   failureCalls,logs:logs.length,originalQueueDrained:queued.length===0,noUnsettled:!disabledPump.hasUnsettledContinuation(missionId)};
  console.log("DISABLED_CONTINUATION_GUARD "+JSON.stringify(observation));
  let failure=null;
  try{
   assert(disabledInitiallyEmpty&&recordsUnchanged&&priorPendingReleased);
   assert.equal(admission,false);assert.equal(directCalls,0);
   assert.deepEqual(blockedStatuses,[{code:"autonomous_continuation_handoff_unsettled",blindReplayAllowed:false}]);
   assert.equal(originalCalls,1);assert(observation.originalValuePreserved&&observation.originalReceiptCorrelated&&observation.originalQueueDrained);
   assert.deepEqual(observation.originalEvents,["AUTONOMOUS_TURN_QUEUED","AUTONOMOUS_TURN_DISPATCHED","AUTONOMOUS_TURN_DISPATCH_COMPLETED"]);
   assert(nextAdmission);assert.equal(nextCalls,1);assert(observation.nextDidNotCreateAutonomousQueue&&observation.finalPendingReleased&&observation.modeStillDisabled&&observation.noUnsettled);
   assert.equal(failureCalls,0);assert.equal(logs.length,0);
  }catch(error){failure=error.message;}
  return {kind,pass:!failure,failure};
 }finally{db.close();}
}
(async()=>{
 const results=[];
 for(const kind of ["TOOL_RESULT","RECOVERY"])results.push(await scenario(kind));
 const passed=results.filter(x=>x.pass).length;
 console.log("DISABLED_CONTINUATION_GUARD_SUMMARY "+JSON.stringify({cases:results.length,passed,failed:results.length-passed,results}));
 if(passed!==results.length)process.exitCode=1;
})().catch(error=>{console.error(error);process.exitCode=1;});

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
(async()=>{
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const database={getSessionLink:()=>null,sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
  const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
  try{const result=fn();db.exec("RELEASE "+name);return result;}
  catch(error){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}
  finally{depth--;}
 }}};
 const repository=new m.Repository(database),missionId=randomUUID(),now=new Date().toISOString(),cid=randomUUID();
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(missionId,cid,"offline queued reentry","no business","RUNNING","offline-owner",new Date(Date.now()+600000).toISOString(),251,now,now);
 const newController=dispatcher=>{
  const pump=new m.Pump({repository},dispatcher,{});
  const controller=Object.create(m.Controller.prototype);Object.assign(controller,{enabled:true,recovery:{repository},turnPump:pump});
  return {pump,controller};
 };
 const queued=[],original=newController(event=>queued.push(event)),rebuilt=newController(event=>queueMicrotask(event));
 const input={missionId,kind:"PLAN"};let originalCalls=0,reentryCalls=0,nextCalls=0;
 const originalValue={nonce:randomUUID()};
 try{
  const originalPromise=capture(original.controller.dispatchContinuation(input,()=>{originalCalls++;return originalValue;}));
  const starts=repository.listCheckpoints(missionId);assert.equal(queued.length,1);
  assert.equal(starts.length,1);assert.equal(starts[0].state.missionEvent,"AUTONOMOUS_TURN_QUEUED");
  const snapshot=JSON.stringify({mission:repository.getMission(missionId),checkpoints:starts});
  const rebuiltInitiallyEmpty=rebuilt.pump.pendingMissions.size===0;
  const reentry=await capture(Promise.resolve().then(()=>rebuilt.controller.dispatchContinuation(input,()=>{reentryCalls++;return "unexpected";})));
  const beforeOriginal=repository.listCheckpoints(missionId);
  const recordsUnchanged=snapshot===JSON.stringify({mission:repository.getMission(missionId),checkpoints:beforeOriginal});
  // Continue only the original queued event once; never resubmit its action.
  queued.shift()();const originalResult=await originalPromise;
  assert(!originalResult.error);const originalReceipt=originalResult.value.receipt;
  const normal=newController(event=>queueMicrotask(event));
  const next=await capture(normal.controller.dispatchContinuation(input,()=>{nextCalls++;return "next";}));
  const records=repository.listCheckpoints(missionId),originalRecords=records.filter(x=>x.state.actionId===originalReceipt.actionId);
  const observation={rebuiltInitiallyEmpty,reentryCalls,recordsUnchanged,
   beforeOriginalEvents:beforeOriginal.map(x=>x.state.missionEvent),
   beforeOriginalDistinctActionIds:new Set(beforeOriginal.map(x=>x.state.actionId)).size,
   reentryErrorCode:reentry.error?.code??null,originalCalls,originalValuePreserved:originalResult.value.value===originalValue,
   originalReceiptMatchesQueued:originalReceipt.queuedCheckpointId===starts[0].id&&originalReceipt.actionId===starts[0].state.actionId,
   originalEvents:originalRecords.map(x=>x.state.missionEvent),originalQueueDrained:queued.length===0,
   nextCalls,nextError:next.error?.message??null,nextDistinctAction:next.value?.receipt.actionId!==originalReceipt.actionId,
   noUnsettledAfterOriginalAndNext:!normal.pump.hasUnsettledContinuation(missionId),recordCount:records.length};
  console.log("CONTINUATION_REENTRY "+JSON.stringify(observation));
  let failure=null;
  try{
   assert(rebuiltInitiallyEmpty&&recordsUnchanged);assert.equal(reentryCalls,0);assert.equal(observation.beforeOriginalDistinctActionIds,1);
   assert.equal(reentry.error?.code,"autonomous_continuation_handoff_unsettled");
   assert.equal(originalCalls,1);assert(observation.originalValuePreserved&&observation.originalReceiptMatchesQueued&&observation.originalQueueDrained);
   assert.deepEqual(observation.originalEvents,["AUTONOMOUS_TURN_QUEUED","AUTONOMOUS_TURN_DISPATCHED","AUTONOMOUS_TURN_DISPATCH_COMPLETED"]);
   assert.equal(nextCalls,1);assert.equal(observation.nextError,null);assert(observation.nextDistinctAction&&observation.noUnsettledAfterOriginalAndNext);
   assert.equal(records.length,6);
  }catch(error){failure=error.message;}
  console.log("CONTINUATION_REENTRY_SUMMARY "+JSON.stringify({cases:1,passed:failure?0:1,failed:failure?1:0,failure}));
  if(failure)process.exitCode=1;
 }finally{db.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

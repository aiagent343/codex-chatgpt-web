"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {DatabaseSync}=require("node:sqlite"),ts=require("../node_modules/typescript/lib/typescript.js");
const root=path.resolve(__dirname,".."),capture=p=>p.then(value=>({value}),error=>({error}));
const handoffCode="mission_recovery_handoff_unsettled";
function modules(){
 const cache=new Map(),unused=new Set(["./database","./artifacts","./cwd","./mission/completion","./mission/acceptance","./mission/control",
 "./known-folders","./mission/agent-loop-handoff","./autonomous/controller","./autonomous/turn-pump",
 "./autonomous/recovery-controller","./model-generation-recovery","./model-router","./runtime/durable-work-turn",
 "./mission/structured-final-projection","../artifacts/semantic-office-document","./mission/tool-evidence","./mission/verifier","./pdf-visual-review"]);
 function load(file){
  if(cache.has(file))return cache.get(file);
  const filename=path.join(root,"src/workbench",file),source=fs.readFileSync(filename,"utf8");
  const compiled=ts.transpileModule(source,{fileName:filename,reportDiagnostics:true,
   compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  assert.equal(compiled.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error).length,0);
  const module={exports:{}};cache.set(file,module.exports);
  vm.runInNewContext(compiled.outputText,{module,exports:module.exports,Error,Date,AbortController,Buffer,queueMicrotask,
   require(name){
    if(name==="node:crypto"||name==="node:util")return require(name);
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
 const cid=randomUUID(),otherCid=randomUUID(),missionId=randomUUID(),settledId=randomUUID(),owner="offline-submit-"+randomUUID();
 const writes=[],preparations=[],logs=[],sentinel=new Error("offline preparation boundary reached");
 const database={getSessionLink:()=>null,
  getConversation:id=>db.prepare("SELECT id FROM conversations WHERE id=?").get(id)
   ? {id,title:"offline submit",cwd:"C:/offline",model:"offline-model",status:"idle",archived:false}:null,
  updateConversation(...args){writes.push(args);throw new Error("Unexpected downstream mutation");},
  appendMessage(...args){writes.push(args);throw new Error("Unexpected USER write");},
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const value=fn();db.exec("RELEASE "+name);return value;}
   catch(e){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw e;}finally{depth--;}
  }}};
 const repository=new m.Repository(database);
 for(const id of [cid,otherCid])db.prepare("INSERT INTO conversations(id) VALUES(?)").run(id);
 const now=Date.now();
 for(const [id,offset] of [[missionId,-2000],[settledId,-1000]]){
  const at=new Date(now+offset).toISOString();
  db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
   .run(id,cid,"offline submit guard","no business","RUNNING",owner,new Date(now+600000).toISOString(),271,at,at);
 }
 const recovery={repository},queue=[],originalPump=new m.Pump(recovery,event=>queue.push(event),{});
 const controller=Object.create(m.Controller.prototype);Object.assign(controller,{enabled:true,recovery,turnPump:originalPump});
 const freshPump=new m.Pump(recovery,event=>{throw new Error("No new dispatch allowed");},{});
 const manager=Object.create(m.Manager().prototype);
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,pendingSubmissionStopRequested:false,
  missionTurnPump:freshPump,database,logger:{write:(...args)=>logs.push(args)},
  attachmentService:{prepareForTurn:(id,ids)=>{preparations.push({id,ids});throw sentinel;}}});
 const snapshot=()=>JSON.stringify([missionId,settledId].map(id=>({mission:repository.getMission(id),records:repository.listCheckpoints(id)})));
 let originalCalls=0,historyCalls=0;const originalValue={nonce:randomUUID()};
 try{
  const original=capture(controller.dispatchContinuation({missionId,kind:"PLAN"},()=>{originalCalls++;return originalValue;}));
  const history=capture(controller.dispatchContinuation({missionId:settledId,kind:"VERIFICATION"},()=>{historyCalls++;return "settled-history";}));
  assert.equal(queue.length,2);
  queue.splice(1,1)[0]();const historyResult=await history;assert(!historyResult.error);
  repository.transitionMission(settledId,"FAILED_TERMINAL",271);
  const latestIsSettled=repository.latestMissionForConversation(cid).id===settledId&&!freshPump.hasUnsettledContinuation(settledId);
  const initial=snapshot(),originalRecord=repository.listCheckpoints(missionId)[0];
  assert.equal(originalRecord.state.missionEvent,"AUTONOMOUS_TURN_QUEUED");
  const localEmpty=manager.active===null&&manager.pendingContinuation===null&&manager.pendingSubmissionConversationId===null&&freshPump.pendingMissions.size===0;
  const target=await capture(manager.submitTurn(cid,"offline contender new input",["offline-attachment"]));
  const blockedPreparationCalls=preparations.length;
  const blockedRecordsUnchanged=snapshot()===initial;
  const blockedLocalReleased=manager.pendingSubmissionConversationId===null&&manager.active===null;
  // Another conversation is not poisoned by the original conversation's durable evidence.
  const unrelated=await capture(manager.submitTurn(otherCid,"offline unrelated new input",["unrelated-attachment"]));
  const unrelatedReachedPreparation=unrelated.error===sentinel&&preparations.at(-1)?.id===otherCid;
  queue.shift()();const originalResult=await original;assert(!originalResult.error);
  const settled=snapshot();
  // Distinct input after original settlement, not replay of the rejected contender.
  const following=await capture(manager.submitTurn(cid,"offline post-settlement distinct input",["new-attachment"]));
  const records=repository.listCheckpoints(missionId);
  const observation={localEmpty,latestIsSettled,blockedPreparationCalls,blockedCode:target.error?.code??null,blockedStatus:target.error?.status??null,
   targetReachedPreparation:target.error===sentinel,blockedRecordsUnchanged,blockedLocalReleased,unrelatedReachedPreparation,
   originalCalls,historyCalls,originalValuePreserved:originalResult.value.value===originalValue,
   originalReceiptCorrelated:records.every(x=>x.state.actionId===originalResult.value.receipt.actionId),
   originalEvents:records.map(x=>x.state.missionEvent),
   followingReachedPreparation:following.error===sentinel&&preparations.at(-1)?.id===cid,
   noQueueReplay:queue.length===0,noUnsettled:!freshPump.hasUnsettledContinuation(missionId),
   settledRecordsUnchanged:snapshot()===settled,finalLocalReleased:manager.pendingSubmissionConversationId===null&&manager.active===null,
   downstreamWrites:writes.length,logs:logs.length,preparationCalls:preparations.length};
  console.log("SUBMIT_UNSETTLED_CONTINUATION "+JSON.stringify(observation));
  let failure=null;
  try{
   assert(localEmpty&&latestIsSettled&&blockedRecordsUnchanged&&blockedLocalReleased);
   assert.equal(blockedPreparationCalls,0);assert.equal(observation.blockedCode,"continuation_unsettled");assert.equal(observation.blockedStatus,409);
   assert(!observation.targetReachedPreparation&&unrelatedReachedPreparation);
   assert.equal(originalCalls,1);assert.equal(historyCalls,1);assert(observation.originalValuePreserved&&observation.originalReceiptCorrelated);
   assert.deepEqual(observation.originalEvents,["AUTONOMOUS_TURN_QUEUED","AUTONOMOUS_TURN_DISPATCHED","AUTONOMOUS_TURN_DISPATCH_COMPLETED"]);
   assert(observation.followingReachedPreparation&&observation.noQueueReplay&&observation.noUnsettled&&observation.settledRecordsUnchanged&&observation.finalLocalReleased);
   assert.equal(observation.downstreamWrites,0);assert.equal(observation.logs,0);assert.equal(observation.preparationCalls,2);
  }catch(e){failure=e.message;}
  console.log("SUBMIT_UNSETTLED_CONTINUATION_SUMMARY "+JSON.stringify({cases:1,passed:failure?0:1,failed:failure?1:0,failure}));
  if(failure)process.exitCode=1;
 }finally{db.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});

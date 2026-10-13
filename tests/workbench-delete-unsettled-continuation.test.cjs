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
(async()=>{
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const conversationId="continuation-delete-"+randomUUID(),otherId="settled-continuation-history-"+randomUUID();
 const missionId="unknown-action-"+randomUUID(),otherMissionId="settled-action-"+randomUUID();
 const deletes=[],statuses=[],logs=[],transactionErrors=[],settlements=[];
 const database=Object.create(m.Database.prototype);
 database.sqlite={query:sql=>{
  const statement=db.prepare(sql);
  if(sql==="DELETE FROM conversations WHERE id = ?")return {run:id=>{deletes.push(id);return statement.run(id);}};
  return statement;
 },transaction:fn=>()=>{
  const name="savepoint_"+(++depth);db.exec("SAVEPOINT "+name);
  try{const result=fn();db.exec("RELEASE "+name);return result;}
  catch(error){transactionErrors.push(error);db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}
  finally{depth--;}
 }};
 database.getConversation=id=>db.prepare("SELECT id FROM conversations WHERE id=?").get(id)
  ? {id,title:"offline",cwd:"C:/offline",model:"offline-model",status:"idle",archived:false}:null;
 database.getSessionLink=()=>null;
 const repository=new m.Repository(database),now=new Date(),owner="offline-continuation-retention";
 for(const [cid,mid] of [[conversationId,missionId],[otherId,otherMissionId]]){
  db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
  db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
   .run(mid,cid,"offline","no business","RUNNING",owner,new Date(now.getTime()+600000).toISOString(),239,now.toISOString(),now.toISOString());
 }
 const recovery={repository},pump=new m.Pump(recovery,event=>queueMicrotask(event),{});
 const coordinator=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const controller=Object.create(m.Controller.prototype);Object.assign(controller,{recovery,enabled:true,turnPump:pump});
 // Observe the original controller promise without changing its result or dispatch semantics.
 const originalDispatch=m.Controller.prototype.dispatchContinuation;
 controller.dispatchContinuation=function(input,dispatch){
  const promise=originalDispatch.call(this,input,dispatch);
  settlements.push({missionId:input.missionId,promise:capture(promise)});return promise;
 };
 const manager=Object.create(m.Manager().prototype);
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,autonomousMode:controller,
  missionTurnPump:pump,missionRecovery:recovery,database,processRecovery:coordinator,
  logger:{write:(...args)=>logs.push(args)},publishStatus:(...args)=>statuses.push(args)});
 db.exec("CREATE TRIGGER reject_original_dispatch_completion BEFORE INSERT ON mission_checkpoints WHEN NEW.mission_id='"+missionId+
  "' AND json_extract(NEW.state_json,'$.missionEvent')='AUTONOMOUS_TURN_DISPATCH_COMPLETED' BEGIN SELECT RAISE(ABORT,'offline dispatch completion refused'); END");
 const unhandled=[];const listener=e=>unhandled.push(e);process.on("unhandledRejection",listener);
 let callbackCalls=0,settledCallbackCalls=0;
 try{
  assert(manager.scheduleContinuation(database.getConversation(conversationId),{missionId,kind:"PLAN"},()=>{callbackCalls++;}));
  const original=await settlements[0].promise;await drain();
  assert.equal(original.error?.code,"autonomous_continuation_handoff_unsettled");
  assert.equal(manager.pendingContinuation,null);assert.equal(manager.active,null);assert.equal(callbackCalls,1);
  const starts=repository.listCheckpoints(missionId),events=starts.map(x=>x.state.missionEvent);
  assert.deepEqual(events,["AUTONOMOUS_TURN_QUEUED","AUTONOMOUS_TURN_DISPATCHED"]);
  const actionId=starts[0].state.actionId;
  const receiptCorrelated=original.error.cause.receipt.actionId===actionId&&starts[1].state.actionId===actionId;
  const originalReturnPreserved=original.error.cause.value===true;
  const originalWriteErrorPreserved=transactionErrors.includes(original.error.cause.settlementError);
  const noComponentRecovery=repository.listRecoveryEvents(missionId).length===0;
  const before=JSON.stringify({mission:repository.getMission(missionId),checkpoints:starts});
  let deletionError=null;try{manager.deleteConversation(conversationId);}catch(error){deletionError=error;}
  const targetRetained=!!database.getConversation(conversationId);
  const recordsUnchanged=JSON.stringify({mission:repository.getMission(missionId),checkpoints:repository.listCheckpoints(missionId)})===before;
  // Fresh terminal history traverses the same real manager/controller/pump, with no settlement fault.
  assert(manager.scheduleContinuation(database.getConversation(otherId),{missionId:otherMissionId,kind:"VERIFICATION"},()=>{settledCallbackCalls++;}));
  const completed=await settlements[1].promise;await drain();assert(!completed.error);
  repository.transitionMission(otherMissionId,"FAILED_TERMINAL",239);
  const settledRecords=repository.listCheckpoints(otherMissionId).filter(x=>x.eventType==="MODEL_CONTINUATION");
  const settledEvents=settledRecords.map(x=>x.state.missionEvent);
  const settledActionId=completed.value.receipt.actionId;
  const settledHistoryPaired=settledRecords.length===3&&settledRecords.every(x=>x.state.actionId===settledActionId)
   &&settledEvents[2]==="AUTONOMOUS_TURN_DISPATCH_COMPLETED";
  manager.deleteConversation(otherId);
  const observation={localAdmissionReleased:manager.active===null&&manager.pendingContinuation===null,
   noComponentRecovery,events,receiptCorrelated,originalReturnPreserved,originalWriteErrorPreserved,
   targetRetained,recordsUnchanged,targetDeleteCalls:deletes.filter(x=>x===conversationId).length,
   deletionCode:deletionError?.code??null,deletionStatus:deletionError?.status??null,
   callbackCalls,originalLatchPreserved:pump.pendingMissions.has(missionId),
   settledCallbackCalls,settledHistoryPaired,settledEvents,settledDeleted:!database.getConversation(otherId)&&repository.getMission(otherMissionId)===null,
   settledDeleteCalls:deletes.filter(x=>x===otherId).length,settledLatchReleased:!pump.pendingMissions.has(otherMissionId),
   unhandled:unhandled.map(x=>x.message),statusCodes:statuses.map(x=>x[2]),
   transactionErrors:transactionErrors.map(x=>({message:x.message,code:x.code??null})),
   deletionLogCount:logs.filter(x=>x[1]==="conversation.deleted").length};
  console.log("DELETE_UNSETTLED_CONTINUATION "+JSON.stringify(observation));
  let failure=null;
  try{
   assert(observation.localAdmissionReleased&&noComponentRecovery&&targetRetained&&recordsUnchanged);
   assert(receiptCorrelated&&originalReturnPreserved&&originalWriteErrorPreserved&&observation.originalLatchPreserved);
   assert.equal(observation.targetDeleteCalls,0);assert.equal(observation.deletionCode,"continuation_unsettled");assert.equal(observation.deletionStatus,409);
   assert.equal(callbackCalls,1);assert.equal(settledCallbackCalls,1);
   assert(settledHistoryPaired&&observation.settledDeleted&&observation.settledLatchReleased);assert.equal(observation.settledDeleteCalls,1);
   assert.equal(unhandled.length,0);assert.deepEqual(observation.statusCodes,["autonomous_continuation_handoff_unsettled"]);assert.equal(observation.deletionLogCount,1);
  }catch(error){failure=error.message;}
  console.log("DELETE_UNSETTLED_CONTINUATION_SUMMARY "+JSON.stringify({cases:1,passed:failure?0:1,failed:failure?1:0,failure}));
  if(failure)process.exitCode=1;
 }finally{process.removeListener("unhandledRejection",listener);db.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});


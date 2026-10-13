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
  Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Database:load("database.ts").WorkbenchDatabase,Manager:()=>load("manager.ts").ConversationManager};
}


const {randomUUID}=require("node:crypto");
const drain=()=>new Promise(resolve=>setImmediate(resolve));
(async()=>{
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const conversationId="unknown-delete-"+randomUUID(),otherId="settled-history-"+randomUUID();
 const missionId="unsettled-"+randomUUID(),otherMissionId="settled-"+randomUUID();
 const deletes=[],statuses=[],logs=[],transactionErrors=[];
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
 const repository=new m.Repository(database),now=new Date(),owner="offline-retention-owner";
 for(const [cid,mid] of [[conversationId,missionId],[otherId,otherMissionId]]){
  db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
  db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
   .run(mid,cid,"offline","no business","RUNNING",owner,new Date(now.getTime()+600000).toISOString(),223,now.toISOString(),now.toISOString());
 }
 const coordinator=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 let releaseHook;const hookResult=new Promise(resolve=>{releaseHook=resolve;});let hookCalls=0,callbackCalls=0,settledHookCalls=0;
 const plan=coordinator.planComponentFailure(missionId,"BROWSER_PAGE_CRASH","offline UNKNOWN retention after local release");
 const manager=Object.create(m.Manager().prototype);
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,autonomousMode:null,
  database,processRecovery:coordinator,logger:{write:(...args)=>logs.push(args)},publishStatus:(...args)=>statuses.push(args)});
 // Fault only the original recovery's durable settlement; it cannot affect the independent settled history.
 db.exec("CREATE TRIGGER reject_original_settlement BEFORE INSERT ON mission_recovery_events WHEN NEW.mission_id='"+missionId+
  "' AND NEW.event_type='MISSION_RECOVERY_SUCCEEDED' BEGIN SELECT RAISE(ABORT,'offline settlement write failure'); END");
 const result=capture(coordinator.execute(plan,{recreateBrowserPage:()=>{hookCalls++;return hookResult;}}));
 const unhandled=[];const listener=e=>unhandled.push(e);process.on("unhandledRejection",listener);
 try{
  await drain();assert.equal(hookCalls,1);
  assert(manager.scheduleContinuation(database.getConversation(conversationId),{missionId,kind:"RECOVERY"},()=>{callbackCalls++;}));
  await drain();assert.equal(manager.pendingContinuation?.conversationId,conversationId);
  releaseHook(true);const recovery=await result;await drain();await drain();
  assert.equal(recovery.error?.code,handoffCode);assert.equal(manager.pendingContinuation,null);
  assert.equal(manager.active,null);assert.equal(coordinator.activeRecoveryCount(),0);
  const originalOutcomePreserved=recovery.error.cause.outcome.kind==="returned"&&recovery.error.cause.outcome.value===true;
  const originalSettlementErrorPreserved=transactionErrors.includes(recovery.error.cause.settlementError);
  const unsettledBeforeDelete=coordinator.hasUnsettledComponentRecovery(missionId);
  const snapshot=()=>JSON.stringify({mission:repository.getMission(missionId),checkpoints:repository.listCheckpoints(missionId),
   events:repository.listRecoveryEvents(missionId)});
  const before=snapshot();const originalError=recovery.error;
  let deletionError=null;try{manager.deleteConversation(conversationId);}catch(error){deletionError=error;}
  const targetRetained=!!database.getConversation(conversationId),recordsUnchanged=snapshot()===before;
  // A different fresh conversation has a genuinely paired, terminal recovery history.
  const settledPlan=coordinator.planComponentFailure(otherMissionId,"BROWSER_PAGE_CRASH","offline settled history control");
  const settled=await coordinator.execute(settledPlan,{recreateBrowserPage:()=>{settledHookCalls++;return true;}});
  repository.transitionMission(otherMissionId,"FAILED_TERMINAL",223);
  const settledHistoryPaired=!coordinator.hasUnsettledComponentRecovery(otherMissionId);
  const settledHistoryTerminal=repository.getMission(otherMissionId).status==="FAILED_TERMINAL";
  manager.deleteConversation(otherId);
  const observation={localAdmissionReleased:manager.active===null&&manager.pendingContinuation===null,
   unsettledBeforeDelete,targetRetained,recordsUnchanged,targetDeleteCalls:deletes.filter(x=>x===conversationId).length,
   deletionCode:deletionError?.code??null,deletionStatus:deletionError?.status??null,
   originalOutcomePreserved,originalSettlementErrorPreserved,originalErrorSame:recovery.error===originalError,
   recoveryError:recovery.error.code,hookCalls,callbackCalls,activeRecoveries:coordinator.activeRecoveryCount(),
   settledStatus:settled.status,settledHookCalls,settledHistoryPaired,settledHistoryTerminal,
   settledDeleted:!database.getConversation(otherId)&&repository.getMission(otherMissionId)===null,
   settledDeleteCalls:deletes.filter(x=>x===otherId).length,
   unhandled:unhandled.map(x=>x.message),statusCodes:statuses.map(x=>x[2]),
   transactionErrors:transactionErrors.map(x=>({message:x.message,code:x.code??null})),
   deletionLogCount:logs.filter(x=>x[1]==="conversation.deleted").length};
  console.log("DELETE_UNSETTLED_RECOVERY "+JSON.stringify(observation));
  let failure=null;
  try{
   assert(observation.localAdmissionReleased&&unsettledBeforeDelete&&targetRetained&&recordsUnchanged);
   assert.equal(observation.targetDeleteCalls,0);assert.equal(observation.deletionCode,"recovery_unsettled");
   assert.equal(observation.deletionStatus,409);assert(originalOutcomePreserved&&originalSettlementErrorPreserved&&observation.originalErrorSame);
   assert.equal(hookCalls,1);assert.equal(callbackCalls,0);assert.equal(observation.activeRecoveries,0);
   assert.equal(settled.status,"RECOVERED");assert.equal(settledHookCalls,1);
   assert(settledHistoryPaired&&settledHistoryTerminal&&observation.settledDeleted);assert.equal(observation.settledDeleteCalls,1);
   assert.equal(unhandled.length,0);assert.deepEqual(observation.statusCodes,[handoffCode]);assert.equal(observation.deletionLogCount,1);
  }catch(error){failure=error.message;}
  console.log("DELETE_UNSETTLED_RECOVERY_SUMMARY "+JSON.stringify({cases:1,passed:failure?0:1,failed:failure?1:0,failure}));
  if(failure)process.exitCode=1;
 }finally{process.removeListener("unhandledRejection",listener);db.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});


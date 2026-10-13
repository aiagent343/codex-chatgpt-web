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
 const cid=randomUUID(),settledCid=randomUUID(),missionId=randomUUID(),settledId=randomUUID(),owner="offline-submit-recovery-"+randomUUID();
 const writes=[],preparations=[],logs=[],transactionErrors=[],sentinel=new Error("offline preparation boundary reached");
 const database={getSessionLink:()=>null,
  getConversation:id=>db.prepare("SELECT id FROM conversations WHERE id=?").get(id)
   ? {id,title:"offline recovery submit",cwd:"C:/offline",model:"offline-model",status:"idle",archived:false}:null,
  updateConversation(...args){writes.push(args);throw new Error("Unexpected downstream mutation");},
  appendMessage(...args){writes.push(args);throw new Error("Unexpected USER write");},
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const value=fn();db.exec("RELEASE "+name);return value;}
   catch(e){transactionErrors.push(e);db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw e;}finally{depth--;}
  }}};
 const repository=new m.Repository(database),now=new Date();
 for(const [id,mid] of [[cid,missionId],[settledCid,settledId]]){
  db.prepare("INSERT INTO conversations(id) VALUES(?)").run(id);
  db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
   .run(mid,id,"offline recovery admission","no business","RUNNING",owner,new Date(now.getTime()+600000).toISOString(),277,now.toISOString(),now.toISOString());
 }
 const originalCoordinator=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const freshCoordinator=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const pump=new m.Pump({repository},()=>{throw new Error("No autonomous dispatch");},{});
 const manager=Object.create(m.Manager().prototype);
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,pendingSubmissionStopRequested:false,
  processRecovery:freshCoordinator,missionTurnPump:pump,database,logger:{write:(...args)=>logs.push(args)},
  attachmentService:{prepareForTurn:(id,ids)=>{preparations.push({id,ids});throw sentinel;}}});
 db.exec("CREATE TRIGGER reject_submit_recovery_settlement BEFORE INSERT ON mission_recovery_events WHEN NEW.mission_id='"+missionId+
  "' AND NEW.event_type='MISSION_RECOVERY_SUCCEEDED' BEGIN SELECT RAISE(ABORT,'offline original settlement failure'); END");
 let hookCalls=0,settledHookCalls=0;
 const snapshot=()=>JSON.stringify({mission:repository.getMission(missionId),checkpoints:repository.listCheckpoints(missionId),events:repository.listRecoveryEvents(missionId)});
 try{
  const originalPlan=originalCoordinator.planComponentFailure(missionId,"BROWSER_PAGE_CRASH","offline original outcome retention at new input entry");
  const result=await capture(originalCoordinator.execute(originalPlan,{recreateBrowserPage:()=>{hookCalls++;return true;}}));
  assert.equal(result.error?.code,"mission_recovery_handoff_unsettled");
  const originalError=result.error,originalOutcomePreserved=originalError.cause.outcome.kind==="returned"&&originalError.cause.outcome.value===true;
  const originalSettlementErrorPreserved=transactionErrors.includes(originalError.cause.settlementError);
  const before=snapshot(),unsettled=freshCoordinator.hasUnsettledComponentRecovery(missionId);
  const noAutonomousUnsettled=!pump.hasUnsettledContinuation(missionId);
  const localEmpty=manager.active===null&&manager.pendingContinuation===null&&manager.pendingSubmissionConversationId===null
   &&originalCoordinator.activeRecoveryCount()===0&&freshCoordinator.activeRecoveryCount()===0;
  const contender=await capture(manager.submitTurn(cid,"offline new input over recovery handoff",["offline-attachment"]));
  const blockedPreparationCalls=preparations.length,recordsUnchanged=snapshot()===before;
  const localReleased=manager.pendingSubmissionConversationId===null&&manager.active===null;
  // Independent settled recovery history must remain usable despite terminal Mission failure.
  const settledPlan=originalCoordinator.planComponentFailure(settledId,"BROWSER_PAGE_CRASH","offline paired terminal-history admission");
  const settled=await originalCoordinator.execute(settledPlan,{recreateBrowserPage:()=>{settledHookCalls++;return true;}});
  repository.transitionMission(settledId,"FAILED_TERMINAL",277);
  const historyBefore=JSON.stringify(repository.listCheckpoints(settledId));
  const healthy=await capture(manager.submitTurn(settledCid,"offline distinct input with paired history",["settled-attachment"]));
  const observation={localEmpty,unsettled,noAutonomousUnsettled,blockedPreparationCalls,blockedCode:contender.error?.code??null,
   blockedStatus:contender.error?.status??null,targetReachedPreparation:contender.error===sentinel,recordsUnchanged,localReleased,
   originalOutcomePreserved,originalSettlementErrorPreserved,originalErrorSame:result.error===originalError,
   recoveryError:originalError.code,hookCalls,activeRecoveries:originalCoordinator.activeRecoveryCount(),
   settledHookCalls,settledStatus:settled.status,settledHistoryPaired:!freshCoordinator.hasUnsettledComponentRecovery(settledId),
   settledMissionTerminal:repository.getMission(settledId).status==="FAILED_TERMINAL",
   settledReachedPreparation:healthy.error===sentinel&&preparations.at(-1)?.id===settledCid,
   settledRecordsUnchanged:JSON.stringify(repository.listCheckpoints(settledId))===historyBefore,
   originalStillUnsettled:freshCoordinator.hasUnsettledComponentRecovery(missionId),originalStillUnchanged:snapshot()===before,
   finalLocalReleased:manager.pendingSubmissionConversationId===null&&manager.active===null,
   downstreamWrites:writes.length,logs:logs.length,preparationCalls:preparations.length,settlementErrors:new Set(transactionErrors).size};
  console.log("SUBMIT_UNSETTLED_RECOVERY "+JSON.stringify(observation));
  let failure=null;
  try{
   assert(localEmpty&&unsettled&&noAutonomousUnsettled&&recordsUnchanged&&localReleased);
   assert.equal(blockedPreparationCalls,0);assert.equal(observation.blockedCode,"recovery_unsettled");assert.equal(observation.blockedStatus,409);
   assert(!observation.targetReachedPreparation&&observation.originalErrorSame&&originalOutcomePreserved&&originalSettlementErrorPreserved);
   assert.equal(hookCalls,1);assert.equal(observation.activeRecoveries,0);assert.equal(settledHookCalls,1);assert.equal(settled.status,"RECOVERED");
   for(const k of ["settledHistoryPaired","settledMissionTerminal","settledReachedPreparation","settledRecordsUnchanged","originalStillUnsettled","originalStillUnchanged","finalLocalReleased"])assert(observation[k],k);
   assert.equal(writes.length,0);assert.equal(logs.length,0);assert.equal(preparations.length,1);assert.equal(new Set(transactionErrors).size,1);
  }catch(e){failure=e.message;}
  console.log("SUBMIT_UNSETTLED_RECOVERY_SUMMARY "+JSON.stringify({cases:1,passed:failure?0:1,failed:failure?1:0,failure}));
  if(failure)process.exitCode=1;
 }finally{db.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});

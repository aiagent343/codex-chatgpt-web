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
  vm.runInNewContext(compiled.outputText,{module,exports:module.exports,Error,Date,AbortController,Buffer,queueMicrotask,process:{pid:process.pid},
   require(name){
    if(name==="node:crypto")return require(name);
    if(file==="mission/post-tool-recovery.ts"&&["../../adapters/chatgpt-web/environment","./agent-loop-progress","../autonomous/repair-escalation"].includes(name))return {};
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
    if(name==="./mission/control")return load("mission/control.ts");
    if(file==="mission/control.ts"&&name==="./tool-evidence")return {missionOperationTrustedForVerification(){throw new Error("No Operation fixture");}};
    if(name==="./logging"||name==="../logging")return {redactWorkbenchText:x=>x};
    if(name==="../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[{slug:"offline-model"}]};
    if(name==="./mission/failure-diagnostics")return {normalizeModelProviderFailure:e=>({message:e.message,provider:"browser_chatgpt"}),classifyMissionError:()=>"UNKNOWN_ERROR"};
    if(unused.has(name))return {}; // Unexpected calls fail; no real I/O is exposed.
    throw new Error("Unexpected dependency "+name);
   }},{filename});
  return module.exports;
 }
 return {PostTool:load("mission/post-tool-recovery.ts").PostToolRecoveryCoordinator,Coordinator:load("mission/recovery.ts").MissionRecoveryCoordinator,Repository:load("mission/repository.ts").MissionRepository,
  Controller:load("autonomous/controller.ts").AutonomousModeController,Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Database:load("database.ts").WorkbenchDatabase,Manager:()=>load("manager.ts").ConversationManager};
}



const {randomUUID}=require("node:crypto");
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function scenario(route){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0,hooks=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const owner="offline-pause-inflight-"+randomUUID(),cid=randomUUID(),mid=randomUUID(),thread=randomUUID();
 const messages=[],writes=[],entered=deferred(),finish=deferred();
 const database={integrityCheck:()=>"ok",getSessionLink:()=>null,
  getConversation:id=>db.prepare("SELECT id FROM conversations WHERE id=?").get(id)
   ?{id,title:"offline pause inflight",cwd:"C:/offline",model:"offline-model",status:"idle",archived:false}:null,
  updateConversation:(...args)=>{writes.push(args);return database.getConversation(args[0]);},
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const value=fn();db.exec("RELEASE "+name);return value;}
   catch(error){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}finally{depth--;}
  }}};
 const repository=new m.Repository(database),coordinator=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const missionRecovery=Object.assign(Object.create(m.PostTool.prototype),{repository,instanceId:owner,leaseMs:600000});
 const manager=Object.create(m.Manager().prototype);
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,database,
  processRecovery:coordinator,missionRecovery,
  publishStatus:(...args)=>messages.push(args)});
 const now=new Date().toISOString();
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(mid,cid,"offline inflight pause","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),411,now,now);
 const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},411);
 repository.setCurrentStep(mid,step.id,411);
 const attempt=repository.createAttempt({missionId:mid,stepId:step.id,component:"offline-codex"},411);
 repository.bindAttemptRuntime(attempt.id,411,{codexThreadId:thread});
 const ownership=()=>{
  const mission=repository.getMission(mid);
  return JSON.stringify({owner:mission.ownerInstanceId,fence:mission.fencingToken,lease:mission.leaseExpiresAt,
   thread:repository.getThreadLease(thread),attempts:repository.listAttempts(mid)});
 };
 let running;
 try{
  const plan=coordinator.planComponentFailure(mid,"BROWSER_PAGE_CRASH","offline in-flight pause boundary");
  running=capture(coordinator.execute(plan,{recreateBrowserPage:async()=>{hooks++;entered.resolve();await finish.promise;return true;}}));
  await entered.promise;
  const original=ownership(),events=JSON.stringify(repository.listRecoveryEvents(mid));
  let response;
  if(route==="manager") response=manager.requestMissionPause(cid);
  else repository.requestPause(mid,411,"RECOVERING");
  const immediate={paused:repository.getMissionControl(mid).paused,pending:repository.getMissionControl(mid).pauseRequested,
   ownershipSame:ownership()===original};
  const scan=coordinator.scan();
  const during={paused:repository.getMissionControl(mid).paused,pending:repository.getMissionControl(mid).pauseRequested,
   ownershipSame:ownership()===original,recoveryEventsSame:JSON.stringify(repository.listRecoveryEvents(mid))===events,
   plans:scan.plans.length,active:coordinator.activeRecoveryCount(),unsettled:coordinator.hasUnsettledComponentRecovery(mid),
   expectedTransition:response?.expectedTransition??null,writes:writes.length};
  finish.resolve();
  const result=await running;
  const settled={status:result.value?.status??null,code:result.error?.code??null,
   originalReturnPreserved:result.error?result.error.cause?.outcome?.kind==="returned"&&result.error.cause?.outcome?.value===true:true,
   active:coordinator.activeRecoveryCount(),unsettled:coordinator.hasUnsettledComponentRecovery(mid)};
  coordinator.scan();
  const finalControl=repository.getMissionControl(mid),finalMission=repository.getMission(mid);
  const observation={route,immediate,during,settled,hooks,finalPaused:finalControl.paused,finalPending:finalControl.pauseRequested,
   finalOwnerReleased:finalMission.ownerInstanceId===null,finalThreadReleased:repository.getThreadLease(thread).missionId===null,
   pauseEvents:repository.listCheckpoints(mid).filter(c=>c.state?.missionEvent==="MISSION_PAUSED").length,
   successfulRecoveries:repository.listRecoveryEvents(mid).filter(e=>e.eventType==="MISSION_RECOVERY_SUCCEEDED").length};
  console.log("PAUSE_INFLIGHT_RECOVERY "+JSON.stringify(observation));
  let failure=null;
  try{
   assert.equal(immediate.paused,false);assert.equal(immediate.pending,true);assert.equal(immediate.ownershipSame,true);
   assert.equal(during.paused,false);assert.equal(during.pending,true);assert.equal(during.ownershipSame,true);
   assert.equal(during.recoveryEventsSame,true);assert.equal(during.plans,0);assert.equal(during.active,1);
   assert.equal(during.unsettled,true);assert.equal(during.writes,0);
   if(route==="manager")assert.equal(during.expectedTransition,"PAUSE_PENDING_TO_PAUSED");
   assert.equal(settled.status,"RECOVERED");assert.equal(settled.code,null);assert.equal(settled.unsettled,false);
   assert.equal(settled.active,0);assert.equal(settled.originalReturnPreserved,true);
   assert.equal(hooks,1);assert.equal(observation.finalPaused,true);assert.equal(observation.finalPending,false);
   assert.equal(observation.finalOwnerReleased,true);assert.equal(observation.finalThreadReleased,true);
   assert.equal(observation.pauseEvents,1);assert.equal(observation.successfulRecoveries,1);
  }catch(error){failure=error.message;}
  return {route,failure};
 }finally{finish.resolve();if(running)await running;db.close();}
}
(async()=>{
 const results=[];for(const route of (process.argv[2]==="manager-only"?["manager"]:["manager","scan"]))results.push(await scenario(route));
 const failed=results.filter(r=>r.failure).length;
 console.log("PAUSE_INFLIGHT_RECOVERY_SUMMARY "+JSON.stringify({cases:results.length,passed:results.length-failed,failed,results}));
 if(failed)process.exitCode=1;
})().catch(error=>{console.error(error);process.exitCode=1;});

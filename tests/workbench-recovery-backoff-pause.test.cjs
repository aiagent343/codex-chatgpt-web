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
    if(file.startsWith("runtime/")&&["./dispatch-attempt","./sequenced-work-turns","./stable-completion-barrier"].includes(name))return load("runtime/"+name.slice(2)+".ts");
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
 return {Durable:load("runtime/durable-work-turn.ts").DurableWorkTurnCoordinator,PostTool:load("mission/post-tool-recovery.ts").PostToolRecoveryCoordinator,Coordinator:load("mission/recovery.ts").MissionRecoveryCoordinator,Repository:load("mission/repository.ts").MissionRepository,
  Controller:load("autonomous/controller.ts").AutonomousModeController,Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Database:load("database.ts").WorkbenchDatabase,Manager:()=>load("manager.ts").ConversationManager};
}



const {randomUUID}=require("node:crypto");
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function scenario(injectWriteFailure){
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
 const repository=new m.Repository(database),coordinator=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{entered.resolve();await finish.promise;}});
 const missionRecovery=Object.assign(Object.create(m.PostTool.prototype),{repository,instanceId:owner,leaseMs:600000});
 const manager=Object.create(m.Manager().prototype);
 Object.assign(manager,{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,database,
  processRecovery:coordinator,missionRecovery,logger:{write:(...args)=>messages.push(args)},
  durableWorkTurns:new m.Durable(database.sqlite,repository),
  publishStatus:(...args)=>messages.push(args)});
 const now=new Date().toISOString();
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(mid,cid,"offline inflight pause","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),411,now,now);
 const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},411);
 repository.setCurrentStep(mid,step.id,411);
 const attempt=repository.createAttempt({missionId:mid,stepId:step.id,component:"offline-codex"},411);
 repository.bindAttemptRuntime(attempt.id,411,{codexThreadId:thread});

 repository.transitionStep(step.id,"READY",411);
 repository.transitionStep(step.id,"RUNNING",411);
 repository.transitionAttempt(attempt.id,"STARTED",411);
 repository.transitionAttempt(attempt.id,"ACTIVE",411);
 const work=manager.durableWorkTurns.beginExternal({workflowRunId:mid,knownThreadId:thread,
  acceptanceLineageId:"offline-"+randomUUID(),externalHumanSubmitId:randomUUID(),dispatchKey:randomUUID(),payload:"offline no business"});
 manager.durableWorkTurns.markDispatching(work);
 const ownership=()=>{const mission=repository.getMission(mid);return JSON.stringify({
  owner:mission.ownerInstanceId,lease:mission.leaseExpiresAt,fence:mission.fencingToken,
  attempts:repository.listAttempts(mid),thread:repository.getThreadLease(thread)});};
 let running;
 try{
  const plan=coordinator.planComponentFailure(mid,"BROWSER_PAGE_CRASH","offline recovery backoff pause");
  const hook=()=>{hooks++;return manager.resumePhase4Mission(mid,"BROWSER_PAGE_CRASH");};
  running=capture(coordinator.execute(plan,{recreateBrowserPage:hook,recreateBrowserWorker:hook,
   restartBrowserProcess:hook,resumeCodex:hook,restartProvider:hook,resumeWorkbench:hook}));
  await entered.promise;
  const initial=ownership();
  const response=manager.requestMissionPause(cid);
  const assessment=manager.durableWorkTurns.assessAutomaticMissionRecovery(mid);
  const pending={expectedTransition:response.expectedTransition,paused:repository.isMissionPaused(mid),
   requested:repository.getMissionControl(mid).pauseRequested,ownershipSame:initial===ownership(),
   assessmentReason:assessment.reason,active:coordinator.activeRecoveryCount()};
  if(injectWriteFailure)db.exec(`CREATE TRIGGER fail_pause_terminal BEFORE INSERT ON mission_recovery_events
   WHEN NEW.event_type='COMPONENT_RESTART_FAILED' BEGIN SELECT RAISE(ABORT,'offline pause terminal write failure'); END`);
  finish.resolve();
  const result=await running;
  const beforeScan={missionStatus:repository.getMission(mid).status,ownershipSame:initial===ownership(),
   paused:repository.isMissionPaused(mid),requested:repository.getMissionControl(mid).pauseRequested,
   unsettled:coordinator.hasUnsettledComponentRecovery(mid)};
  const plans=coordinator.scan().plans.length;
  const events=repository.listRecoveryEvents(mid),checkpoints=repository.listCheckpoints(mid);
  const starts=checkpoints.filter(c=>c.state?.missionEvent==="COMPONENT_RESTART_STARTED");
  const terminals=checkpoints.filter(c=>c.state?.missionEvent==="COMPONENT_RESTART_FAILED");
  const observation={injectWriteFailure,pending,beforeScan,hooks,result:result.value?.status??null,
   error:result.error?{code:result.error.code??null,message:result.error.message,
    outcome:result.error.cause?.outcome??null,settlementError:result.error.cause?.settlementError?.message??null}:null,
   active:coordinator.activeRecoveryCount(),plans,unsettled:coordinator.hasUnsettledComponentRecovery(mid),
   paused:repository.isMissionPaused(mid),requested:repository.getMissionControl(mid).pauseRequested,
   missionStatus:repository.getMission(mid).status,owner:repository.getMission(mid).ownerInstanceId===null?"released":"retained",
   pauseCount:checkpoints.filter(c=>c.state?.missionEvent==="MISSION_PAUSED").length,
   startCount:starts.length,terminalCount:terminals.length,
   terminal:terminals[0]?.state??null,
   correlated:terminals.length===1&&terminals[0].state.recoveryStart?.checkpointId===starts[0]?.id
    &&terminals[0].state.recoveryStart?.sequence===starts[0]?.sequence
    &&terminals[0].fencingToken===starts[0].fencingToken&&terminals[0].sequence>starts[0].sequence,
   successCount:events.filter(e=>e.eventType==="MISSION_RECOVERY_SUCCEEDED"||e.eventType==="COMPONENT_RESTART_SUCCEEDED").length};
  console.log("BACKOFF_PAUSE "+JSON.stringify(observation));
  let failure=null;
  try{
   assert.equal(pending.expectedTransition,"PAUSE_PENDING_TO_PAUSED");assert.equal(pending.paused,false);
   assert.equal(pending.requested,true);assert.equal(pending.ownershipSame,true);assert.equal(pending.active,1);
   assert.equal(pending.assessmentReason,"MISSION_PAUSE_REQUIRES_EXPLICIT_RESUME");
   assert.equal(hooks,0);assert.equal(beforeScan.missionStatus,"RECOVERING");assert.equal(beforeScan.ownershipSame,true);
   assert.equal(beforeScan.paused,false);assert.equal(beforeScan.requested,true);
   assert.equal(observation.active,0);assert.equal(plans,0);assert.equal(observation.startCount,1);
   assert.equal(observation.successCount,0);
   if(injectWriteFailure){
    assert.equal(observation.error.code,handoffCode);assert.equal(observation.error.outcome.kind,"not_invoked");
    assert.match(observation.error.settlementError,/offline pause terminal write failure/);
    assert.equal(observation.terminalCount,0);assert.equal(observation.unsettled,true);
    assert.equal(observation.paused,false);assert.equal(observation.requested,true);assert.equal(observation.owner,"retained");
    assert.equal(observation.pauseCount,0);
   }else{
    assert.equal(observation.result,"SKIPPED");assert.equal(observation.error,null);assert.equal(observation.terminalCount,1);
    assert.equal(observation.terminal.hookInvoked,false);assert.equal(observation.correlated,true);
    assert.equal(observation.unsettled,false);assert.equal(observation.paused,true);assert.equal(observation.requested,false);
    assert.equal(observation.pauseCount,1);assert.equal(observation.owner,"released");
   }
  }catch(e){failure=e.message;}
  return {injectWriteFailure,failure};
 }finally{finish.resolve();if(running)await running;db.close();}
}
(async()=>{
 const results=[];
 for(const fault of [false,true])results.push(await scenario(fault));
 const failed=results.filter(r=>r.failure).length;
 console.log("BACKOFF_PAUSE_SUMMARY "+JSON.stringify({cases:results.length,passed:results.length-failed,failed,results}));
 if(failed)process.exitCode=1;
})().catch(error=>{console.error(error);process.exitCode=1;});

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
    if(name==="./mission-checkpoint-resume")return load("autonomous/mission-checkpoint-resume.ts");
    if(name==="./repair-escalation")return load("autonomous/repair-escalation.ts");
    if(name==="./repair-evidence-analyzer")return {};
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
    if(name==="./autonomous/turn-pump")return load("autonomous/turn-pump.ts");
    if(name==="./mission/phase4-recovery")return load("mission/phase4-recovery.ts");
    if(name==="./mission/control")return load("mission/control.ts");
    if(file==="mission/control.ts"&&name==="./tool-evidence")return {missionOperationTrustedForVerification(){throw new Error("No Operation fixture");}};
    if(name==="./logging"||name==="../logging")return {redactWorkbenchText:x=>x};
    if(name==="../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[{slug:"offline-model"}]};
    if(name==="./mission/failure-diagnostics")return load("mission/failure-diagnostics.ts");
    if(name==="../../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[{slug:"offline-model"}]};
    if(unused.has(name))return {}; // Unexpected calls fail; no real I/O is exposed.
    throw new Error("Unexpected dependency "+name);
   }},{filename});
  return module.exports;
 }
 return {Plan:load("autonomous/plan-projection.ts").CodexPlanProjectionCoordinator,Checkpoint:load("autonomous/mission-checkpoint-resume.ts").MissionCheckpointResumeController,Durable:load("runtime/durable-work-turn.ts").DurableWorkTurnCoordinator,PostTool:load("mission/post-tool-recovery.ts").PostToolRecoveryCoordinator,Coordinator:load("mission/recovery.ts").MissionRecoveryCoordinator,Repository:load("mission/repository.ts").MissionRepository,
  Controller:load("autonomous/controller.ts").AutonomousModeController,Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Database:load("database.ts").WorkbenchDatabase,Manager:()=>load("manager.ts").ConversationManager};
}






const {randomUUID}=require("node:crypto");
function scenario(){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0,scheduled=0,executed=0;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const owner="offline-recovery-rejection-"+randomUUID(),cid=randomUUID(),mid=randomUUID(),thread=randomUUID();
 const database={getSessionLink:()=>null,sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
  const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
  try{const value=fn();db.exec("RELEASE "+name);return value;}
  catch(error){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}finally{depth--;}
 }}};
 const repository=new m.Repository(database),post=Object.assign(Object.create(m.PostTool.prototype),{repository,instanceId:owner,leaseMs:600000});
 const durable=new m.Durable(database.sqlite,repository),Manager=m.Manager();
 const manager=Object.assign(Object.create(Manager.prototype),{database,missionRecovery:post,durableWorkTurns:durable,
  active:null,pendingSubmissionConversationId:null,pendingContinuation:null,completion:null,logger:{write(){}},
  scheduleContinuation(){scheduled++;throw new Error("Forbidden continuation scheduling");},
  executeTurn(){executed++;throw new Error("Forbidden execution");}});
 try{
  const now=new Date().toISOString();
  db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
  db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
   .run(mid,cid,"offline recovery rejection","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),923,now,now);
  const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},923);
  repository.setCurrentStep(mid,step.id,923);repository.transitionStep(step.id,"READY",923);repository.transitionStep(step.id,"RUNNING",923);
  const attempt=repository.createAttempt({missionId:mid,stepId:step.id,component:"offline-orphan-original"},923);
  repository.transitionAttempt(attempt.id,"STARTED",923);repository.transitionAttempt(attempt.id,"ACTIVE",923);post.bindThread(mid,attempt.id,thread);
  repository.transitionStep(step.id,"RECOVERING",923);repository.transitionMission(mid,"RECOVERING",923);
  // An isolated structural orphan only: no real process, WORK sequence, success, stable barrier
  // or verifier result. Actual DurableWorkTurnCoordinator must reject its missing evidence.
  const assessment=durable.assessAutomaticMissionRecovery(mid);
  assert.equal(assessment.allowed,false);assert.equal(assessment.reason,"DURABLE_WORK_TURN_SEQUENCE_MISSING");
  db.exec("CREATE TRIGGER fail_recovery_rejection_checkpoint BEFORE INSERT ON mission_checkpoints WHEN json_extract(NEW.state_json,'$.missionEvent')='DURABLE_WORK_TURN_RECOVERY_BLOCKED' BEGIN SELECT RAISE(ABORT,'recovery-rejection-final-checkpoint-write'); END");
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(x=>x.name);
  const snapshot=()=>JSON.stringify(tables.map(name=>({name,rows:db.prepare('SELECT * FROM "'+name+'" ORDER BY rowid').all()})));
  const before=snapshot(),beforeMission=repository.getMission(mid),beforeThread=JSON.stringify(repository.getThreadLease(thread)),beforeAttempts=JSON.stringify(repository.listAttempts(mid));
  let returned=false,error=null;
  try{manager.resumePhase4Mission(mid,"OFFLINE_REJECTION_CHECKPOINT");returned=true;}catch(e){error=e;}
  const current=repository.getMission(mid),steps=repository.listSteps(mid),attempts=repository.listAttempts(mid);
  const observation={case:"actual-entry-rejection-checkpoint-failure",assessmentAllowed:assessment.allowed,assessmentReason:assessment.reason,
   code:error?.code??null,errorMessage:error?.message??null,returned,scheduled,executed,
   recordsUnchanged:snapshot()===before,missionStatus:current.status,stepStatus:steps[0].status,
   ownerUnchanged:current.ownerInstanceId===beforeMission.ownerInstanceId,fenceBefore:beforeMission.fencingToken,fenceAfter:current.fencingToken,
   threadUnchanged:JSON.stringify(repository.getThreadLease(thread))===beforeThread,attemptsUnchanged:JSON.stringify(attempts)===beforeAttempts,
   originalAttemptStatus:attempts.find(a=>a.id===attempt.id).status,extraAttempts:attempts.length-1,
   rejectionCheckpoints:repository.listCheckpoints(mid).filter(c=>c.state?.missionEvent==="DURABLE_WORK_TURN_RECOVERY_BLOCKED").length,
   workSequences:db.prepare("SELECT COUNT(*) AS n FROM work_turn_sequences").get().n,workDispatches:db.prepare("SELECT COUNT(*) AS n FROM dispatch_attempts").get().n,
   stableBarriers:db.prepare("SELECT COUNT(*) AS n FROM turn_barrier_snapshots").get().n,
   operations:repository.listOperations(mid).length,verificationResults:repository.listVerificationResults(mid).length};
  console.log("RECOVERY_REJECTION "+JSON.stringify(observation));
  let failure=null;
  try{
   assert.equal(observation.code,"ERR_SQLITE_ERROR");assert.equal(observation.errorMessage,"recovery-rejection-final-checkpoint-write");
   for(const key of ["recordsUnchanged","ownerUnchanged","threadUnchanged","attemptsUnchanged"])assert.equal(observation[key],true,key);
   assert.equal(observation.returned,false);assert.equal(observation.missionStatus,"RECOVERING");assert.equal(observation.stepStatus,"RECOVERING");
   assert.equal(observation.fenceAfter,observation.fenceBefore);assert.equal(observation.originalAttemptStatus,"ACTIVE");
   for(const key of ["scheduled","executed","extraAttempts","rejectionCheckpoints","workSequences","workDispatches","stableBarriers","operations","verificationResults"])assert.equal(observation[key],0,key);
  }catch(e){failure=e.message;}
  return {case:observation.case,failure};
 }finally{db.close();}
}
try{const results=[scenario()],failed=results.filter(r=>r.failure).length;
 console.log("RECOVERY_REJECTION_SUMMARY "+JSON.stringify({cases:1,passed:1-failed,failed,results}));if(failed)process.exitCode=1;
}catch(error){console.error(error);process.exitCode=1;}


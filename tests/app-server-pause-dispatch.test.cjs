"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {DatabaseSync}=require("node:sqlite"),ts=require("../node_modules/typescript/lib/typescript.js");
const root=path.resolve(__dirname,".."),capture=p=>p.then(value=>({value}),error=>({error}));
const handoffCode="mission_recovery_handoff_unsettled";
function modules(Transport){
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
    if(name==="node:crypto"||name==="node:path")return require(name);
    if(file==="app-server-execution.ts"&&name==="./app-server-stdio")return {AppServerStdioTransport:Transport};
    if(name==="./codex-runner")return load("codex-runner.ts");
    if(file==="codex-runner.ts"&&name==="node:fs")return new Proxy({}, {get:()=>()=>{throw new Error("No host filesystem calls");}});
    if(file==="codex-runner.ts"&&["./paths","./mission/verifier"].includes(name))return {};
    if(name==="../chatgpt-web-models"||name==="../../chatgpt-web-models")return load("../chatgpt-web-models.ts");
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
 return {Runner:load("app-server-execution.ts").ProcessAppServerCodexRunner,version:load("codex-runner.ts").SUPPORTED_CODEX_VERSION,Plan:load("autonomous/plan-projection.ts").CodexPlanProjectionCoordinator,Checkpoint:load("autonomous/mission-checkpoint-resume.ts").MissionCheckpointResumeController,Durable:load("runtime/durable-work-turn.ts").DurableWorkTurnCoordinator,PostTool:load("mission/post-tool-recovery.ts").PostToolRecoveryCoordinator,Coordinator:load("mission/recovery.ts").MissionRecoveryCoordinator,Repository:load("mission/repository.ts").MissionRepository,
  Controller:load("autonomous/controller.ts").AutonomousModeController,Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Database:load("database.ts").WorkbenchDatabase,Manager:()=>load("manager.ts").ConversationManager};
}





const {randomUUID}=require("node:crypto");
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function scenario(){
 const threadRequested=deferred(),releaseThread=deferred(),stopping=deferred(),releaseStop=deferred();
 const sent=[],stops=[];let transport,receiveIndex=0,stopCompleted=false,completed=false,runResult=null;
 const cid=randomUUID(),mid=randomUUID(),thread=randomUUID(),runId=randomUUID(),owner="offline-"+randomUUID();
 class OfflineTransport {
  constructor(){transport=this;this.running=false;this.boundedStderr="";} // No subprocess or native transport.
  start(){this.running=true;}
  async send(message){sent.push({method:message.method,id:message.id??null,afterStopRequested:stops.length>0});
   if(message.method==="thread/start")threadRequested.resolve();}
  async receive(){
   switch(++receiveIndex){
    case 1:return {id:1,result:{userAgent:"offline/0.146.1"}}; // Protocol fixture, not a live version proof.
    case 2:await releaseThread.promise;return {id:2,result:{thread:{id:thread}}};
    case 3:return {id:3,result:{turn:{id:"offline-turn"}}}; // Only reached by pre-fix send attempt.
    default:throw new Error("Unexpected offline receive");
   }
  }
  async stop(){stops.push("requested");stopping.resolve();await releaseStop.promise;stopCompleted=true;this.running=false;}
 }
 const m=modules(OfflineTransport),db=new DatabaseSync(":memory:");let depth=0,sessionLink=null,conversation;
 db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 const logs=[],messages=[];
 const database={getSessionLink:()=>sessionLink,upsertSessionLink:value=>{sessionLink=value;},
  getConversation:()=>conversation,updateConversation:(id,fields)=>Object.assign(conversation,fields),
  appendMessage:(id,type,content,options)=>({conversationId:id,type,content,...options}),
  sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
   const name="sp_"+(++depth);db.exec("SAVEPOINT "+name);
   try{const value=fn();db.exec("RELEASE "+name);return value;}
   catch(error){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}finally{depth--;}
  }}};
 const repository=new m.Repository(database),recovery=new m.Coordinator(repository,{flush:()=>({})},{instanceId:owner,sleep:async()=>{}});
 const post=Object.assign(Object.create(m.PostTool.prototype),{repository,instanceId:owner,leaseMs:600000});
 const autonomous=Object.assign(Object.create(m.Controller.prototype),{enabled:true,recovery:post,checkpointResume:new m.Checkpoint(post)});
 const runner=new m.Runner({executable:"offline-not-executed",codexHome:"C:/offline-unused",repository,postToolRecovery:post,
  env:{CODEX_CHATGPT_WEB_SANDBOX_MODE:"read-only"},expectedExecutableSha256:null});
 runner.verifyVersion=async()=>{runner.cliVersion=m.version;return m.version;}; // Explicit offline I/O port; no executable admission.
 runner.installApprovalBridge(new Proxy({}, {get:()=>()=>{throw new Error("No approvals in this fixture");}}));
 const actualRun=runner.runTurn;runner.runTurn=async function(...args){const result=await actualRun.apply(this,args);runResult=result;return result;};
 const manager=Object.assign(Object.create(m.Manager().prototype),{active:null,pendingContinuation:null,pendingSubmissionConversationId:null,
  database,processRecovery:recovery,missionRecovery:post,autonomousMode:autonomous,
  durableWorkTurns:new m.Durable(database.sqlite,repository),logger:{write:(...args)=>logs.push(args)},
  publish:message=>messages.push(message),publishStatus:(...args)=>messages.push({status:args}),runner});
 const now=new Date().toISOString();
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run(cid);
 conversation={id:cid,title:"offline pause before turn",cwd:"C:/offline-unused",model:"offline-model",status:"running",archived:false,codexThreadId:null};
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(mid,cid,"offline pause","no business","RUNNING",owner,new Date(Date.now()+600000).toISOString(),419,now,now);
 const step=repository.addStep({missionId:mid,ordinal:1,kind:"work",title:"offline",objective:"no business"},419);
 repository.setCurrentStep(mid,step.id,419);repository.transitionStep(step.id,"READY",419);repository.transitionStep(step.id,"RUNNING",419);
 const attempt=repository.createAttempt({missionId:mid,stepId:step.id,component:"offline-initial-work"},419);
 repository.transitionAttempt(attempt.id,"STARTED",419);repository.transitionAttempt(attempt.id,"ACTIVE",419);
 const work=manager.durableWorkTurns.beginExternal({workflowRunId:mid,knownThreadId:null,
  acceptanceLineageId:"offline-"+randomUUID(),externalHumanSubmitId:randomUUID(),dispatchKey:randomUUID(),payload:"offline pause boundary"});
 const controller=new AbortController();
 manager.active={conversationId:cid,controller,runId,artifact:null,missionId:mid,attemptId:attempt.id,workTurn:work};
 let completion;
 try{
  completion=capture(manager.executeTurn(conversation,"offline pause boundary",runId,controller,null)).then(r=>{completed=true;return r;});
  await threadRequested.promise;
  const pending=manager.requestMissionPause(cid);
  assert.equal(pending.expectedTransition,"PAUSE_PENDING_TO_PAUSED");assert.equal(controller.signal.aborted,false);
  releaseThread.resolve();await stopping.promise;await new Promise(setImmediate);
  const during={paused:repository.isMissionPaused(mid),cancelled:controller.signal.aborted,
   managerActive:manager.active!==null,runnerActive:runner.active!==null,completed,stopCompleted,
   pendingPauseWasReal:pending.expectedTransition,turnStartAttempts:sent.filter(x=>x.method==="turn/start").length};
  assert(during.paused&&during.cancelled&&during.managerActive&&during.runnerActive&&!during.completed&&!during.stopCompleted);
  releaseStop.resolve();const end=await completion;
  const observation={during,executeError:end.error?.message??null,runResult,sent,stopCalls:stops.length,stopCompleted,
   managerActive:manager.active!==null,runnerActive:runner.active!==null,
   conversationStatus:conversation.status,paused:repository.isMissionPaused(mid),
   attempts:repository.listAttempts(mid).map(a=>({status:a.status,codexThreadId:a.codexThreadId})),
   operations:repository.listOperations(mid).length,checkpoints:repository.listCheckpoints(mid).map(c=>c.state?.missionEvent).filter(Boolean),
   dispatchRecords:db.prepare("SELECT state FROM dispatch_attempts").all(),logs,messages};
  console.log("PAUSE_DISPATCH "+JSON.stringify(observation));
  let failure=null;
  try{
   assert.equal(end.error,undefined);assert.equal(runResult.cancelled,true);assert.equal(runResult.exitCode,0);assert.equal(runResult.stderr,"");
   assert.equal(observation.managerActive,false);assert.equal(observation.runnerActive,false);assert.equal(stopCompleted,true);
   assert.equal(observation.paused,true);assert.equal(conversation.status,"idle");assert.equal(sessionLink.codexThreadId,thread);
   assert.equal(observation.operations,0);assert.equal(observation.attempts[0].status,"INTERRUPTED");
   assert.equal(observation.checkpoints.filter(x=>x==="MISSION_PAUSED").length,1);
   assert.equal(sent.filter(x=>x.method==="turn/start").length,0,"Cancelled thread callback must not attempt turn/start");
  }catch(error){failure=error.message;}
  return {failure};
 }finally{releaseThread.resolve();releaseStop.resolve();if(completion)await completion;db.close();}
}
scenario().then(result=>{console.log("PAUSE_DISPATCH_SUMMARY "+JSON.stringify({cases:1,passed:result.failure?0:1,failed:result.failure?1:0,result}));
 if(result.failure)process.exitCode=1;}).catch(error=>{console.error(error);process.exitCode=1;});

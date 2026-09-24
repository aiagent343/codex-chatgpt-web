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
  Pump:load("autonomous/turn-pump.ts").AutonomousTurnPump,schema:load("mission/schema.ts").MISSION_SCHEMA,Manager:()=>load("manager.ts").ConversationManager};
}

const {randomUUID}=require("node:crypto");
const drain=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(kind){
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 db.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run("offline-conversation");
 const errors=[],database={getSessionLink:()=>null,sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
  const name="checkpoint_"+(++depth);db.exec("SAVEPOINT "+name);
  try{const value=fn();db.exec("RELEASE "+name);return value;}
  catch(error){errors.push(error);db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}
  finally{depth--;}
 }}};
 const repository=new m.Repository(database),id="offline-result-handoff-"+kind+"-"+randomUUID(),now=new Date().toISOString();
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(id,"offline-conversation","offline","no business","RUNNING","offline-owner",new Date(Date.now()+600000).toISOString(),139,now,now);
 if(kind!=="control")db.exec("CREATE TRIGGER offline_completion_write_fault BEFORE INSERT ON mission_checkpoints WHEN json_extract(NEW.state_json,'$.missionEvent')='AUTONOMOUS_TURN_DISPATCH_COMPLETED' BEGIN SELECT RAISE(ABORT,'offline continuation completion write refused'); END");
 const pump=new m.Pump({repository},event=>queueMicrotask(event),{}),unhandled=[];
 const listener=error=>unhandled.push(error);process.on("unhandledRejection",listener);
 const statuses=[],updates=[],logs=[],manager=Object.create(m.Manager().prototype),conversation={id:"offline-conversation",model:"offline-model",status:"idle"};
 Object.assign(manager,{active:null,pendingContinuation:null,autonomousMode:{enabled:true,dispatchContinuation:(input,dispatch)=>pump.dispatchContinuation(input,dispatch)},
  database:{updateConversation:(...args)=>updates.push(args)},logger:{write:(...args)=>logs.push(args)},
  publishStatus:(...args)=>statuses.push(args),
  missionRecovery:{repository,markActiveAttemptFailure(){throw Error("Unexpected verifier failure mutation");}},
  processRecovery:{planComponentFailure(){throw Error("Unexpected recovery after returned dispatch");}}
 });
 return {db,repository,id,pump,errors,unhandled,statuses,updates,logs,manager,conversation,close(){process.removeListener("unhandledRejection",listener);db.close();}};
}
(async()=>{
 const observations=[],failures=[];
 for(const kind of ["result-write-fault","control","manager-write-fault"]){
  const f=fixture(kind),original={tag:"original-dispatch-object",kind};let dispatchCalls=0,outcome={state:"PENDING"},error=null;
  try{
   if(kind==="manager-write-fault"){
    f.manager.scheduleContinuation(f.conversation,{missionId:f.id,kind:"PLAN"},()=>{
     dispatchCalls++;f.manager.active={conversationId:f.conversation.id,runId:"already-started-port"};
    });
   }else{
    // Real pump result; no stubbed success receipt and no retry of the original dispatch.
    f.pump.dispatchContinuation({missionId:f.id,kind:"VERIFICATION"},()=>{dispatchCalls++;return original;})
     .then(value=>{outcome={state:"RESOLVED",value};},reason=>{error=reason;outcome={state:"REJECTED"};});
   }
   await drain();await drain();
   let verifierHandled=false,verifierError=null;
   if(kind==="result-write-fault"&&error){
    f.manager.active={conversationId:f.conversation.id,runId:"offline-verifier"};
    try{await f.manager.handleMissionVerifierFailure(f.conversation,"offline-verifier",f.id,error);verifierHandled=true;}
    catch(e){verifierError=e.message;}
   }
   const checkpoints=f.repository.listCheckpoints(f.id).map(x=>x.state),events=checkpoints.map(x=>x.missionEvent);
   const observation={kind,dispatchCalls,outcome:outcome.state,unhandled:f.unhandled.map(x=>x.message),
    transactionErrors:f.errors.map(x=>x.message),events,
    retainedInProcess:f.pump.pendingMissions.has(f.id),errorCode:error?.code??null,
    originalValuePreserved:error?error.cause?.value===original:outcome.value?.value===original,
    originalErrorPreserved:error?.cause?.settlementError===f.errors[0],
    originalReceiptCorrelated:error?error.cause?.receipt?.actionId===checkpoints[0]?.actionId:null,
    verifierHandled,verifierError,statusCodes:f.statuses.map(x=>x[2]),statuses:f.statuses.map(x=>x[1]),
    ordinaryUpdates:f.updates.length,activeRun:f.manager.active?.runId??null,reserved:f.manager.pendingContinuation!==null};
   observations.push(observation);console.log("CONTINUATION_RESULT_HANDOFF "+JSON.stringify(observation));
   assert.equal(dispatchCalls,1);assert.equal(observation.unhandled.length,0,"must settle original promise, not emit unhandled rejection");
   if(kind==="control"){
    assert.equal(observation.outcome,"RESOLVED");assert(observation.originalValuePreserved);
    assert.equal(observation.retainedInProcess,false);assert(events.includes("AUTONOMOUS_TURN_DISPATCH_COMPLETED"));
   }else{
    assert(observation.retainedInProcess,"UNKNOWN retains same-instance replay exclusion");
    assert.deepEqual(events,["AUTONOMOUS_TURN_QUEUED","AUTONOMOUS_TURN_DISPATCHED"]);
    assert(!observation.statusCodes.includes("autonomous_continuation_dispatch_failed"));
    assert(observation.statusCodes.includes("autonomous_continuation_handoff_unsettled"));
    assert.equal(observation.ordinaryUpdates,0);
    if(kind==="result-write-fault"){
     assert.equal(observation.outcome,"REJECTED");assert.equal(observation.errorCode,"autonomous_continuation_handoff_unsettled");
     assert(observation.originalValuePreserved&&observation.originalErrorPreserved&&observation.originalReceiptCorrelated);
     assert(observation.verifierHandled);assert.equal(observation.verifierError,null);assert.equal(observation.activeRun,null);
    }else{
     assert.equal(observation.activeRun,"already-started-port");assert.equal(observation.reserved,false);
    }
   }
  }catch(error){failures.push({kind,message:error.message});}finally{f.close();}
 }
 console.log("CONTINUATION_RESULT_SUMMARY "+JSON.stringify({cases:3,observedCases:observations.length,passed:3-failures.length,failed:failures.length,failures}));
 if(failures.length)process.exitCode=1;
})().catch(error=>{console.error(error);process.exitCode=1;});

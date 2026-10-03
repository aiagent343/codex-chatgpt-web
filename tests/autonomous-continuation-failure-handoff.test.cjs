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
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0,armed=false,lookupFaults=0;
 const lookupError=new Error("offline failure-record mission lookup refused");
 db.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run("offline-conversation");
 const database={getSessionLink:()=>null,sqlite:{query:sql=>{
  if(armed&&sql==="SELECT * FROM missions WHERE id = ?"){armed=false;lookupFaults++;throw lookupError;}
  return db.prepare(sql);
 },transaction:fn=>()=>{
  const name="checkpoint_"+(++depth);db.exec("SAVEPOINT "+name);
  try{const value=fn();db.exec("RELEASE "+name);return value;}
  catch(error){db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}
  finally{depth--;}
 }}};
 const repository=new m.Repository(database),id="offline-failure-handoff-"+kind+"-"+randomUUID(),now=new Date().toISOString();
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(id,"offline-conversation","offline","no business","RUNNING","offline-owner",new Date(Date.now()+600000).toISOString(),151,now,now);
 const pump=new m.Pump({repository},event=>queueMicrotask(event),{}),unhandled=[];
 const listener=error=>unhandled.push(error);process.on("unhandledRejection",listener);
 const statuses=[],updates=[],manager=Object.create(m.Manager().prototype),conversation={id:"offline-conversation",model:"offline-model",status:"idle"};
 Object.assign(manager,{active:null,database:{updateConversation:(...args)=>updates.push(args)},logger:{write(){throw Error("Unexpected generic failure logging");}},
  publishStatus:(...args)=>statuses.push(args),
  missionRecovery:{repository,markActiveAttemptFailure(){throw Error("Unexpected verifier failure mutation");}},
  processRecovery:{planComponentFailure(){throw Error("Unexpected recovery after unsettled original failure");}}
 });
 return {db,repository,id,pump,lookupError,unhandled,statuses,updates,manager,conversation,
  arm(){armed=kind==="lookup-fault";},lookupFaults:()=>lookupFaults,
  close(){process.removeListener("unhandledRejection",listener);db.close();}};
}
(async()=>{
 const observations=[],failures=[];
 for(const kind of ["lookup-fault","control"]){
  const f=fixture(kind),dispatchError=new Error("original offline dispatch rejected");let dispatchCalls=0,outcome="PENDING",error=null;
  try{
   f.pump.dispatchContinuation({missionId:f.id,kind:"VERIFICATION"},()=>{
    dispatchCalls++;f.arm();return Promise.reject(dispatchError);
   }).then(()=>{outcome="RESOLVED";},reason=>{error=reason;outcome="REJECTED";});
   await drain();await drain();
   let verifierHandled=false,verifierError=null;
   if(kind==="lookup-fault"&&error){
    f.manager.active={conversationId:f.conversation.id,runId:"offline-rejected-verifier"};
    try{await f.manager.handleMissionVerifierFailure(f.conversation,"offline-rejected-verifier",f.id,error);verifierHandled=true;}
    catch(e){verifierError=e.message;}
   }
   const checkpoints=f.repository.listCheckpoints(f.id).map(x=>x.state),events=checkpoints.map(x=>x.missionEvent);
   const observation={kind,dispatchCalls,outcome,lookupFaults:f.lookupFaults(),
    unhandled:f.unhandled.map(x=>({message:x.message,originalLookupError:x===f.lookupError})),events,
    retainedInProcess:f.pump.pendingMissions.has(f.id),errorCode:error?.code??null,
    originalDispatchErrorPreserved:kind==="control"?error===dispatchError:error?.cause?.dispatchError===dispatchError,
    originalLookupErrorPreserved:error?.cause?.settlementError===f.lookupError,
    originalReceiptCorrelated:!!error?.cause?.receipt&&error.cause.receipt.actionId===checkpoints[0]?.actionId,
    verifierHandled,verifierError,statusCodes:f.statuses.map(x=>x[2]),statuses:f.statuses.map(x=>x[1]),
    ordinaryUpdates:f.updates.length,activeRun:f.manager.active?.runId??null};
   observations.push(observation);console.log("CONTINUATION_FAILURE_HANDOFF "+JSON.stringify(observation));
   assert.equal(dispatchCalls,1);assert.equal(observation.unhandled.length,0,"lookup failure must settle original Promise, not become unhandled");
   assert.equal(outcome,"REJECTED");assert(observation.originalDispatchErrorPreserved);
   if(kind==="control"){
    assert.equal(observation.lookupFaults,0);assert.equal(observation.retainedInProcess,false);
    assert.deepEqual(events,["AUTONOMOUS_TURN_QUEUED","AUTONOMOUS_TURN_DISPATCHED","AUTONOMOUS_TURN_DISPATCH_FAILED"]);
   }else{
    assert.equal(observation.lookupFaults,1);assert(observation.retainedInProcess);
    assert.deepEqual(events,["AUTONOMOUS_TURN_QUEUED","AUTONOMOUS_TURN_DISPATCHED"]);
    assert.equal(observation.errorCode,"autonomous_continuation_handoff_unsettled");
    assert(observation.originalLookupErrorPreserved&&observation.originalReceiptCorrelated);
    assert(observation.verifierHandled);assert.equal(observation.verifierError,null);
    assert.deepEqual(observation.statusCodes,["autonomous_continuation_handoff_unsettled"]);
    assert.equal(observation.ordinaryUpdates,0);assert.equal(observation.activeRun,null);
   }
  }catch(error){failures.push({kind,message:error.message});}finally{f.close();}
 }
 console.log("CONTINUATION_FAILURE_SUMMARY "+JSON.stringify({cases:2,observedCases:observations.length,passed:2-failures.length,failed:failures.length,failures}));
 if(failures.length)process.exitCode=1;
})().catch(error=>{console.error(error);process.exitCode=1;});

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
(async()=>{
 const m=modules(),db=new DatabaseSync(":memory:");let depth=0;
 const transactionErrors=[];
 db.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY)");db.exec(m.schema);
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run("offline-conversation");
 const database={getSessionLink:()=>null,sqlite:{query:sql=>db.prepare(sql),transaction:fn=>()=>{
  const name="checkpoint_"+(++depth);db.exec("SAVEPOINT "+name);
  try{const value=fn();db.exec("RELEASE "+name);return value;}
  catch(error){transactionErrors.push(error);db.exec("ROLLBACK TO "+name);db.exec("RELEASE "+name);throw error;}
  finally{depth--;}
 }}};
 const repository=new m.Repository(database),id="offline-failure-fence-"+randomUUID(),now=new Date();
 const expiry=new Date(now.getTime()+600000);
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(id,"offline-conversation","offline","no business","RUNNING","offline-original-owner",expiry.toISOString(),187,now.toISOString(),now.toISOString());
 const pump=new m.Pump({repository},event=>queueMicrotask(event),{}),unhandled=[];
 const listener=error=>unhandled.push(error);process.on("unhandledRejection",listener);
 const statuses=[],updates=[],logs=[],failureMarks=[],recoveryPlans=[],recoveryRequests=[];
 const manager=Object.create(m.Manager().prototype),conversation={id:"offline-conversation",model:"offline-model",status:"idle"};
 Object.assign(manager,{active:{conversationId:conversation.id,runId:"offline-stale-rejection"},
  database:{updateConversation:(...args)=>updates.push(args)},logger:{write:(...args)=>logs.push(args)},
  publishStatus:(...args)=>statuses.push(args),
  missionRecovery:{repository,markActiveAttemptFailure:(...args)=>failureMarks.push(args)},
  processRecovery:{
   planComponentFailure:(...args)=>{recoveryPlans.push(args);return {recoveryAttempt:1};},
   execute:async(plan,hooks)=>{recoveryRequests.push({plan,hookNames:Object.keys(hooks)});return {status:"WAITING_USER",plan};}
  }
 });
 const dispatchError=new Error("offline-original-rejection-"+randomUUID());
 let finish;const deferred=new Promise((resolve,reject)=>{finish=reject;});
 let dispatchCalls=0,outcome="PENDING",error=null,consumerError=null;
 try{
  pump.dispatchContinuation({missionId:id,kind:"VERIFICATION"},()=>{dispatchCalls++;return deferred;})
   .then(()=>{outcome="RESOLVED";},reason=>{error=reason;outcome="REJECTED";});
  await drain();
  assert.equal(dispatchCalls,1);assert.equal(outcome,"PENDING");
  const dispatchOwner=repository.getMission(id);
  // Clock is explicitly advanced only through the real repository's isolated lease API.
  const successor=repository.takeoverExpiredMission(id,"offline-successor-owner",600000,new Date(expiry.getTime()+1));
  assert.equal(successor.fencingToken,dispatchOwner.fencingToken+1);
  finish(dispatchError);
  await drain();await drain();
  if(error)try{await manager.handleMissionVerifierFailure(conversation,"offline-stale-rejection",id,error);}catch(e){consumerError=e.message;}
  const records=repository.listCheckpoints(id),checkpoints=records.map(x=>x.state),events=checkpoints.map(x=>x.missionEvent);
  const finalMission=repository.getMission(id);
  const observation={dispatchCalls,outcome,unhandled:unhandled.map(x=>x.message),
   transactionErrors:transactionErrors.map(x=>({code:x.code,message:x.message})),events,
   checkpointFences:records.map(x=>x.fencingToken),
   originalFence:dispatchOwner.fencingToken,successorFence:successor.fencingToken,
   successorOwner:successor.ownerInstanceId,successorRowUnchanged:JSON.stringify(finalMission)===JSON.stringify(successor),
   retainedInProcess:pump.pendingMissions.has(id),errorCode:error?.code??null,
   originalDispatchErrorPreserved:error?.cause?.dispatchError===dispatchError,
   originalFencePreserved:error?.cause?.dispatchFencingToken===dispatchOwner.fencingToken,
   originalFenceErrorPreserved:transactionErrors.length===1&&error?.cause?.settlementError===transactionErrors[0],
   originalReceiptCorrelated:!!error?.cause?.receipt&&error.cause.receipt.actionId===checkpoints[0]?.actionId&&error.cause.receipt.queuedCheckpointId===records[0]?.id,
   originalErrorEscapedWithoutFence:error===dispatchError,
   ordinaryFailureMarks:failureMarks.length,recoveryPlans:recoveryPlans.length,recoveryRequests:recoveryRequests.length,ordinaryUpdates:updates.length,
   consumerError,statusCodes:statuses.map(x=>x[2]),activeRun:manager.active?.runId??null};
  console.log("CONTINUATION_FAILURE_FENCE "+JSON.stringify(observation));
  let failure=null;
  try{
   assert.equal(outcome,"REJECTED");assert.equal(unhandled.length,0);assert.equal(consumerError,null);
   assert.equal(observation.errorCode,"autonomous_continuation_handoff_unsettled");
   assert(observation.originalDispatchErrorPreserved&&observation.originalFencePreserved&&observation.originalFenceErrorPreserved&&observation.originalReceiptCorrelated);
   assert.equal(transactionErrors.length,1);assert.equal(transactionErrors[0].code,"fencing_conflict");
   assert(observation.retainedInProcess&&observation.successorRowUnchanged);
   assert.equal(observation.ordinaryFailureMarks,0);assert.equal(observation.recoveryPlans,0);
   assert.equal(observation.recoveryRequests,0);assert.equal(observation.ordinaryUpdates,0);
   assert.deepEqual(observation.statusCodes,["autonomous_continuation_handoff_unsettled"]);assert.equal(observation.activeRun,null);
   assert.deepEqual(events,["AUTONOMOUS_TURN_QUEUED","AUTONOMOUS_TURN_DISPATCHED"]);
   assert.deepEqual(observation.checkpointFences,[187,187]);
  }catch(e){failure=e.message;}
  console.log("CONTINUATION_FAILURE_FENCE_SUMMARY "+JSON.stringify({cases:1,passed:failure?0:1,failed:failure?1:0,failure}));
  if(failure)process.exitCode=1;
 }finally{process.removeListener("unhandledRejection",listener);db.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

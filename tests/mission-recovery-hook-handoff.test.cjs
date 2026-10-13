"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const ts=require("../node_modules/typescript/lib/typescript.js");
const repoRoot=path.resolve(__dirname,".."), capture=p=>p.then(value=>({value}),error=>({error}));
const code="mission_recovery_handoff_unsettled";
function loadActual() {
 const cache=new Map();
 const emptyPorts=new Set(["./database","./artifacts","./cwd","./mission/completion","./mission/acceptance","./mission/control",
 "./known-folders","./mission/agent-loop-handoff","./autonomous/controller","./autonomous/turn-pump",
 "./autonomous/recovery-controller","./model-generation-recovery","./model-router","./runtime/durable-work-turn",
 "./mission/structured-final-projection","../artifacts/semantic-office-document","./mission/tool-evidence"]);
 function load(file) {
  if(cache.has(file))return cache.get(file);
  const filename=path.join(repoRoot,"src/workbench",file),source=fs.readFileSync(filename,"utf8");
  const compiled=ts.transpileModule(source,{fileName:filename,reportDiagnostics:true,
   compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  assert.deepEqual(compiled.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error),[]);
  const module={exports:{}};cache.set(file,module.exports);
  vm.runInNewContext(compiled.outputText,{module,exports:module.exports,Error,Date,AbortController,Buffer,
   require(specifier){
    if(specifier==="node:crypto")return require(specifier);
    if(file.startsWith("mission/")&&specifier==="./types")return load("mission/types.ts");
    if(specifier==="./phase4-recovery"||specifier==="./mission/phase4-recovery")return load("mission/phase4-recovery.ts");
    if(specifier==="./logging")return {redactWorkbenchText:x=>x};
    if(specifier==="../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[{slug:"offline-model"}]};
    if(specifier==="./mission/failure-diagnostics")return {
     normalizeModelProviderFailure:e=>({message:e.message,provider:"browser_chatgpt"}),
     classifyMissionError:()=>"UNKNOWN_ERROR"};
    if(emptyPorts.has(specifier))return {}; // Any unexpected call fails, never performs IO.
    throw new Error("Unexpected dependency "+specifier);
   }
  },{filename});
  return module.exports;
 }
 return {Coordinator:load("mission/recovery.ts").MissionRecoveryCoordinator,Manager:()=>load("manager.ts").ConversationManager};
}
function fixture(kind){
 const modules=loadActual(),mission={id:"offline-handoff-"+kind,status:"RECOVERING",ownerInstanceId:"offline-owner",
  leaseExpiresAt:new Date(Date.now()+600000).toISOString(),fencingToken:31,currentStepId:null,lastCheckpointSeq:0};
 const events=[],checkpoints=[],calls={hook:0,flush:0},originalError=new Error("offline-original-hook-error-"+kind);
 const repository={database:{sqlite:{transaction:fn=>()=>{
  const e=events.length,c=checkpoints.length;try{return fn();}catch(error){events.length=e;checkpoints.length=c;throw error;}
 }}},getMission:()=>({...mission}),getMissionControl:()=>({paused:false,pauseRequested:false}),listCheckpoints:()=>checkpoints.slice(),
 recordRecoveryEvent(id,fence,eventType,plan){
  assert.equal(id,mission.id);assert.equal(fence,mission.fencingToken);events.push({eventType,plan:{...plan},fence});
  const cp={id:'checkpoint-'+(checkpoints.length+1),sequence:checkpoints.length+1,eventType:'MISSION_STATE_CHANGE',fencingToken:fence,state:{missionEvent:eventType,...plan}};
  checkpoints.push(cp);return cp;},
  listOperations:()=>[],listAttempts:()=>[],listSteps:()=>[],listRecoveryEvents:()=>events.slice(),
  countRecoveryEvents:(id,type)=>events.filter(x=>x.eventType===type).length,
  transitionMission(id,status,fence){assert.equal(fence,mission.fencingToken);mission.status=status;return {...mission};}
 };
 // Exercise actual constructor-owned settlement state. Only repository/wait
 // ports are offline; incomplete prototype state must not mask hook outcomes.
 const coordinator=new modules.Coordinator(repository,{flush(){calls.flush++;}},{instanceId:"offline-owner",
  leaseMs:60000,heartbeatMs:20000,componentBudget:1,overallBudget:1,sleep:()=>Promise.resolve()});
 const plan={missionId:mission.id,fromCheckpointSeq:0,currentStepId:null,interruptedAttemptId:null,
  completedOperations:[],retryableOperations:[],verifyRequiredOperations:[],unknownOperations:[],recommendedAction:"RESUME_SAFE",
  failureDomain:"CODEX_CHILD_CRASH",recoveryAction:"RESUME_CODEX",recoveryLevel:4,recoveryStrategy:"RESUME_COMPONENT",
  component:"codex-child",recoveryAttempt:1,overallRecoveryAttempt:1,fencingToken:31};
 return {modules,mission,events,calls,originalError,repository,coordinator,plan};
}
async function outcomeCase(kind){
 const f=fixture(kind);
 const outcome=await capture(f.coordinator.execute(f.plan,{resumeCodex(){
  f.calls.hook++;
  if(kind==="true-cancel")f.mission.status="CANCELLED";
  if(kind==="true-fence"||kind==="false-fence")f.mission.fencingToken++;
  if(kind==="error-lease")f.mission.leaseExpiresAt="2000-01-01T00:00:00.000Z";
  if(kind.startsWith("error-"))throw f.originalError;
  return kind!=="false-fence";
 }}));
 const o={kind,result:outcome.value?.status??null,error:outcome.error?.message??null,
  code:outcome.error?.code??null,originalThrowRetained:outcome.error?.cause?.outcome?.error===f.originalError,
  originalReturn:outcome.error?.cause?.outcome?.kind==="returned"?outcome.error.cause.outcome.value:null,
  events:f.events.map(e=>e.eventType),status:f.mission.status,hookCalls:f.calls.hook,
  activeRecoveries:f.coordinator.activeRecoveryCount(),flush:f.calls.flush};
 console.log("HOOK_HANDOFF "+JSON.stringify(o));
 assert.equal(o.hookCalls,1);assert.equal(o.activeRecoveries,0);assert.equal(o.flush,1);
 assert.equal(f.coordinator.recoverySettlements.size,0);
 assert.equal(f.coordinator.hasUnsettledComponentRecovery(f.mission.id),!kind.endsWith('-unchanged'));
 if(kind==="true-unchanged"){assert.equal(o.result,"RECOVERED");assert.deepEqual(o.events,["COMPONENT_RESTART_STARTED","COMPONENT_RESTART_SUCCEEDED","MISSION_RECOVERY_SUCCEEDED"]);return;}
 if(kind==="error-unchanged"){assert.equal(o.result,"TERMINAL");assert.equal(f.events.find(e=>e.eventType==="COMPONENT_RESTART_FAILED").plan.message,f.originalError.message);return;}
 assert.equal(o.code,code);assert.deepEqual(o.events,["COMPONENT_RESTART_STARTED"]);
 assert.match(o.error,/UNKNOWN/);
 if(kind==="error-lease"){assert(o.originalThrowRetained);assert(o.error.includes(f.originalError.message));assert.match(outcome.error.cause.admissionError.message,/lease expired/);}
 else {assert.equal(o.originalReturn,kind!=="false-fence");assert.equal(outcome.error.cause.outcome.kind,"returned");}
}
for(const kind of ["true-cancel","true-fence","false-fence","error-lease","true-unchanged","error-unchanged"])
 test("actual hook outcome handoff: "+kind,()=>outcomeCase(kind));
async function callerCase(kind){
 const f=fixture("caller-"+kind),Manager=f.modules.Manager();
 assert.equal(typeof Manager,"function");
 const manager=Object.create(Manager.prototype),messages=[],updates=[],logs=[];
 const conversation={id:"offline-conversation",model:"offline-model",cwd:"offline-cwd",effort:"medium",status:"running"};
 const nextActive={runId:"offline-next-run",conversationId:conversation.id,missionId:f.mission.id};
 Object.assign(manager,{active:{runId:"offline-old-run",conversationId:conversation.id,missionId:f.mission.id},
  subscribers:new Map(),logger:{write(...args){logs.push(args);}},
  database:{updateConversation(id,value){updates.push(value);},appendMessage(id,type,content,options){
   const message={id:"offline-message-"+messages.length,conversationId:id,type,content,...options};messages.push(message);return message;}},
  missionRecovery:{repository:{...f.repository,isMissionPaused:()=>false,latestCandidateFinal:()=>({hash:"offline-candidate"})},
   markActiveAttemptFailure(){},failSafeInFlightOperations(){},completeMission(){throw new Error("Unexpected completeMission");}},
  processRecovery:{planComponentFailure:()=>f.plan,execute:(plan,hooks)=>f.coordinator.execute(plan,hooks)},
  runner:{runTurn:async()=>{throw new Error("offline-runner-failure");}}
 });
 const hook=()=>{f.calls.hook++;manager.active=nextActive;f.mission.status="CANCELLED";return true;};
 manager.resumeVerification=hook;manager.resumePhase4Mission=hook;
 if(kind==="verifier")await manager.handleMissionVerifierFailure(conversation,"offline-old-run",f.mission.id,new Error("offline-verifier-failure"));
 else await manager.executeTurn(conversation,"offline-prompt","offline-old-run",new AbortController(),null);
 const status=messages.find(x=>x.metadata?.code===code);
 const o={kind:"caller-"+kind,hookCalls:f.calls.hook,updates:updates.length,activePreserved:manager.active===nextActive,
  code:status?.metadata?.code??null,statusText:status?.content??null,summary:status?.metadata?.summary??null,
  messages:messages.map(x=>({type:x.type,content:x.content,code:x.metadata?.code??null})),events:f.events.map(x=>x.eventType)};
 console.log("HOOK_HANDOFF "+JSON.stringify(o));
 assert.equal(o.hookCalls,1);assert.equal(o.updates,0);assert(o.activePreserved);
 assert.equal(o.code,code);assert.match(o.summary,/returned true/);assert.match(o.summary,/UNKNOWN/);
 assert(!messages.some(x=>/could not be scheduled|no work was replayed/.test(x.content)));
 assert.deepEqual(o.events,["COMPONENT_RESTART_STARTED"]);
}
for(const kind of ["verifier","work"])test("actual manager preserves uncertain handoff: "+kind,()=>callerCase(kind));

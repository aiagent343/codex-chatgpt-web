"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const ts=require("../node_modules/typescript/lib/typescript.js");
const root=path.resolve(__dirname,"..");
function loadCoordinator(){
 const cache=new Map();
 function load(file){
  if(cache.has(file))return cache.get(file);
  const filename=path.join(root,"src/workbench/mission",file);
  const source=fs.readFileSync(filename,"utf8");
  const output=ts.transpileModule(source,{fileName:filename,reportDiagnostics:true,
   compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  assert.deepEqual(output.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error),[]);
  const module={exports:{}};cache.set(file,module.exports);
  vm.runInNewContext(output.outputText,{module,exports:module.exports,Error,Date,
   require(name){
    if(name==="node:crypto")return require(name);
    if(name==="./phase4-recovery")return load("phase4-recovery.ts");
    if(name==="./types")return load("types.ts");
    throw new Error("Unexpected dependency "+name);
   }
  },{filename});
  return module.exports;
 }
 return load("recovery.ts").MissionRecoveryCoordinator;
}
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
function fixture(kind){
 const lease=new Date(Date.now()+600000).toISOString(),at=new Date();
 const mission={id:"offline-scan-"+kind,status:"RECOVERING",ownerInstanceId:"offline-owner",leaseExpiresAt:lease,
  fencingToken:71,currentStepId:null,lastCheckpointSeq:0};
 const peer={...mission,id:mission.id+"-peer"};
 const planFor=id=>({missionId:id,fromCheckpointSeq:0,currentStepId:null,interruptedAttemptId:null,
  completedOperations:[],retryableOperations:[],verifyRequiredOperations:[],unknownOperations:[],recommendedAction:"RESUME_SAFE",
  failureDomain:"CODEX_CHILD_CRASH",recoveryAction:"RESUME_CODEX",component:"codex-child",recoveryStrategy:"RESUME_COMPONENT",
  recoveryAttempt:1,overallRecoveryAttempt:1,fencingToken:71});
 const events=[],calls={hook:0,flush:0,pause:0,takeover:0,planReads:[]};
 const repository={
  database:{integrityCheck:()=>"ok"},commitPendingSafePauses(){calls.pause++;},
  listRecoverableMissions:()=>[{...mission},{...peer}],getMission:id=>id===mission.id?{...mission}:{...peer},
  latestRecoveryPlan:id=>{calls.planReads.push(id);return planFor(id);},listOperations:()=>[],
  recoverExpiredMission(id){
   calls.takeover++;
   // Explicit repository boundary port: exposure is measured without actual lease or database mutation.
   return {...planFor(id),fromStatus:"RECOVERING",fencingToken:72};
  },
  recordRecoveryEvent(id,fence,eventType,payload){events.push({id,fence,eventType,payload});}
 };
 const Coordinator=loadCoordinator(),coordinator=Object.create(Coordinator.prototype);
 Object.assign(coordinator,{repository,journal:{flush(){calls.flush++;return {validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0};}},
  instanceId:"offline-owner",leaseMs:60000,componentBudget:2,overallBudget:3,recoveryInFlight:new Set(),sleep:()=>Promise.resolve()});
 return {mission,peer,plan:planFor(mission.id),coordinator,events,calls,at};
}
async function concurrentScan(kind){
 const f=fixture(kind),gate=deferred(),entered=deferred();
 if(kind==="backoff")f.coordinator.sleep=()=>{entered.resolve();return gate.promise;};
 const pending=f.coordinator.execute(f.plan,{resumeCodex:async()=>{
  f.calls.hook++;
  if(kind==="handler-expired"){f.mission.leaseExpiresAt="2000-01-01T00:00:00.000Z";entered.resolve();await gate.promise;}
  return true;
 }}).then(result=>({result}),error=>({error}));
 await entered.promise;
 const inFlightBefore=f.coordinator.activeRecoveryCount();
 const scan=f.coordinator.scan();
 const observation={kind,inFlightBefore,plans:Array.from(scan.plans,x=>x.missionId),peer:f.peer.id,
  pendingMission:f.mission.id,hookCallsDuringScan:f.calls.hook,planReads:f.calls.planReads.slice(),takeovers:f.calls.takeover,
  eventsDuringScan:f.events.map(x=>x.eventType),pauseCalls:f.calls.pause};
 gate.resolve();const outcome=await pending;
 observation.hookCallsAfter=f.calls.hook;observation.activeAfter=f.coordinator.activeRecoveryCount();
 observation.outcome=outcome.error?.code??outcome.result?.status;
 console.log("SCAN_EXCLUSION "+JSON.stringify(observation));
 assert.equal(inFlightBefore,1);assert.equal(observation.hookCallsAfter,1);assert.equal(observation.activeAfter,0);
 assert.equal(observation.pauseCalls,1);
 assert.equal(observation.outcome,kind==="backoff"?"RECOVERED":"mission_recovery_handoff_unsettled");
 assert.deepEqual(observation.plans,[f.peer.id]);
 assert.deepEqual(observation.planReads,[f.peer.id]);
 assert.equal(observation.takeovers,0);
 assert.deepEqual(observation.eventsDuringScan,["COMPONENT_RESTART_STARTED"]);
}
test("actual scan excludes recovery waiting in backoff, not another Mission",()=>concurrentScan("backoff"));
test("actual scan excludes pending hook despite expired lease, not another Mission",()=>concurrentScan("handler-expired"));
test("actual scan with no local recovery retains idle Mission plan selection",()=>{
 const f=fixture("idle"),scan=f.coordinator.scan();
 const observation={kind:"idle",plans:Array.from(scan.plans,x=>x.missionId),hookCalls:f.calls.hook,takeovers:f.calls.takeover,
  active:f.coordinator.activeRecoveryCount(),pauseCalls:f.calls.pause};
 console.log("SCAN_EXCLUSION "+JSON.stringify(observation));
 assert.deepEqual(observation.plans,[f.mission.id,f.peer.id]);assert.equal(observation.hookCalls,0);
 assert.equal(observation.takeovers,0);assert.equal(observation.active,0);assert.equal(observation.pauseCalls,1);
});

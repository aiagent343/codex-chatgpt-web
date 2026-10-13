"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");
const ts = require("../node_modules/typescript/lib/typescript.js");
const root = path.resolve(__dirname, ".."), cache = new Map(), json = x => JSON.parse(JSON.stringify(x));
function compile(file, module) {
 const source = fs.readFileSync(file, "utf8");
 const result = ts.transpileModule(source, {fileName:file, reportDiagnostics:true,
  compilerOptions:{target:ts.ScriptTarget.ES2022, module}});
 assert.equal(result.diagnostics.filter(x => x.category === ts.DiagnosticCategory.Error).length, 0);
 return result.outputText;
}
function load(file) {
 if (cache.has(file)) return cache.get(file);
 const filename = path.join(root, "src/workbench/mission", file), module = {exports:{}};
 cache.set(file, module.exports);
 vm.runInNewContext(compile(filename, ts.ModuleKind.CommonJS), {module, exports:module.exports, Error, Date,
  require(name) {
   if (name === "node:crypto" || name === "node:util") return require(name);
   if (["./types","./phase4-recovery","./approval-gate"].includes(name)) return load(name.slice(2)+".ts");
   if (name === "./acceptance") return {acceptanceTargetIdentitySnapshot:forbidden};
   throw new Error("Unexpected mission dependency: "+name);
  }}, {filename});
 return module.exports;
}
function forbidden() { throw new Error("Outside offline startup-dispatch scope"); }
const Coordinator = load("recovery.ts").MissionRecoveryCoordinator;
const Repository = load("repository.ts").MissionRepository;
// Full production server module, real coordinator/repository/schema and isolated SQLite.
// Boundary ports below NEVER bind a listener, start a runner, execute hooks or use native resources.
async function fixture(branch, settled, withAuth = false) {
 const db = new DatabaseSync(":memory:"); let depth = 0, busy = true, sleepCalls = 0, serveCalls = 0;
 const calls = [], logs = [], intervals = [], authenticationCalls = [];
 let authenticationReceipt = null, authenticationReads = 0;
 let releaseWait, enteredWait;
 const entered = new Promise(resolve => {enteredWait = resolve;});
 const waiting = new Promise(resolve => {releaseWait = resolve;});
 db.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY)");
 db.exec(load("schema.ts").MISSION_SCHEMA);
 db.prepare("INSERT INTO conversations(id) VALUES(?)").run("offline-conversation");
 const database = {recoveryDependency:false, sqlite:{
  query:sql => db.prepare(sql),
  transaction:fn => () => {
   const name = "t"+(++depth); db.exec("SAVEPOINT "+name);
   try {const result = fn(); db.exec("RELEASE "+name); return result;}
   catch(error) {db.exec("ROLLBACK TO "+name); db.exec("RELEASE "+name); throw error;}
   finally {depth--;}
  }},
  getSessionLink:() => null, integrityCheck:() => db.prepare("PRAGMA integrity_check").get().integrity_check,
  counts:() => ({conversations:1,messages:0}), getMeta:() => null, close:() => db.close()
 };
 const id = "offline-startup-"+branch+"-"+settled, now = new Date().toISOString();
 db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,owner_instance_id,lease_expires_at,fencing_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(id, "offline-conversation", "offline", "no business", "RECOVERING", "offline-owner", new Date(Date.now()+600000).toISOString(), 101, now, now);
 const repository = new Repository(database), plan = {
  missionId:id, fromStatus:branch, fromCheckpointSeq:0, currentStepId:null, interruptedAttemptId:null,
  completedOperations:[], retryableOperations:[], verifyRequiredOperations:[], unknownOperations:[],
  recommendedAction:"RESUME_SAFE", failureDomain:"CODEX_CHILD_CRASH", recoveryAction:"RESUME_CODEX",
  component:"codex-child", recoveryStrategy:"RESUME_COMPONENT", recoveryAttempt:1, overallRecoveryAttempt:1, fencingToken:101
 };
 repository.recordRecoveryEvent(id,101,"RECOVERY_PLAN_CREATED",plan);
 const ports = {
  "node:crypto":require("node:crypto"), "node:path":{join:path.join},
  "node:fs":{existsSync:forbidden,readFileSync:forbidden}, "node:os":{homedir:forbidden},
  "./database":{MaintenanceProgressTransitionError:class extends Error {},WorkbenchDatabase:forbidden},
  "./importer":{importCodexHistory:forbidden}, "./codex-runner":{ProcessCodexRunner:class {}},
  "./app-server-execution":{ProcessAppServerCodexRunner:forbidden,AppServerCatalogAuthenticationError:class extends Error {}},
  "./logging":{redactWorkbenchText:x=>x,WorkbenchLogger:forbidden},
  "./manager":{ConversationManager:forbidden,WORKBENCH_LIMITS:{},WorkbenchError:class extends Error {}},
  "./paths":{isolatedCodexHome:forbidden,WORKBENCH_HOST:"127.0.0.1",WORKBENCH_PORT:17842,workbenchDataDir:forbidden},
  "./types":{MAINTENANCE_RUN_STATUSES:["BLOCKED"]}, "../version":{VERSION:"offline"},
  "../chatgpt-web-models":{CHATGPT_WEB_MODEL_ROUTES:[]}, "./artifacts":{ArtifactService:forbidden},
  "./mission/journal":{MissionJournalFlusher:class {flush(){return {validRecords:0,truncatedBytes:0,appendedRecords:0,pendingRecords:0};}}},
  "./mission/recovery":{MissionRecoveryCoordinator:class extends Coordinator {
   constructor(repository,journal,options){super(repository,journal,{...options,sleep:forbidden});}
  }},
  "./runtime/codex-runtime-port":{createAppServerPrimaryRuntimePort:forbidden,createExecPrimaryRuntimePort:({execRunner})=>execRunner},
  "./runtime/durable-work-turn":{DurableWorkTurnCoordinator:class {
   recoverOnStartup(){return {hardBlocked:[]};}
   assessAutomaticMissionRecovery(){return {allowed:true};}
  }},
  "./mission/repository":{MissionRepository:Repository},
  "./mission/post-tool-recovery":{installPostToolRecoveryCoordinator:()=>{},phase3RuntimeInstanceId:"offline-owner",
   PostToolRecoveryCoordinator:class {leaseMs=60000; blockUnsafeAutomaticRecovery=forbidden;}},
  "./cwd":{existingAbsoluteDirectory:forbidden,resolveNewConversationCwd:forbidden},
  "./known-folders":{resolveWindowsKnownFolderAsync:async()=>({name:"Desktop",source:"offline",resolvedAt:now})},
  "./autonomous/controller":{AutonomousModeController:class {},autonomousEngineerModeEnabled:forbidden},
  "./attachments":{AttachmentError:class extends Error {},AttachmentService:forbidden,MAX_ATTACHMENT_BYTES:1},
  "./mission/approval":{ApprovalLifecycleError:class extends Error {},AppServerApprovalBridge:forbidden,
   ApprovalLifecycleService:class {health(){return {pendingApprovals:0};}}}
 };
 const context = vm.createContext({Error,Date,Buffer,AbortController,process:{pid:0},
  setInterval:(fn,ms)=>{intervals.push({fn,ms});return {unref(){}};},clearInterval:()=>{},
  Bun:{
   serve:() => {serveCalls++;return {port:0,stop:forbidden};},
   sleep:ms => {assert.equal(ms,100);assert.equal(++sleepCalls,1);enteredWait();return waiting;}
  }});
 const filename = path.join(root,"src/workbench/server.ts");
 const module = new vm.SourceTextModule(compile(filename,ts.ModuleKind.ESNext),{context,identifier:filename});
 await module.link(name => {
  assert(Object.hasOwn(ports,name),"Unexpected server dependency: "+name);
  const values=ports[name];
  return new vm.SyntheticModule(Object.keys(values),function(){for(const [key,value] of Object.entries(values))this.setExport(key,value);},{context});
 });
 await module.evaluate();
 const manager = {
  installAttachmentService(){},activeTurnCount:()=>busy?1:0,
  resumeVerification:missionId=>{calls.push({missionId,branch:"VERIFYING"});return true;},
  resumePhase4Mission:missionId=>{calls.push({missionId,branch:"WORK"});return true;},
  resumeAuthenticationBlockedVerification:receipt=>{authenticationCalls.push(receipt);return false;}
 };
 try {
  module.namespace.launchWorkbench({database,manager,logger:{write:(level,event,data)=>logs.push({level,event,data})},
   runner:{capabilities:()=>({executionAuthority:"offline",appServerMode:"offline"})},
   artifactService:{},attachmentService:{},autonomousEngineerMode:false,
   ...(withAuth ? {authenticationConfirmedAt:()=>{authenticationReads++;return authenticationReceipt;}} : {}),
   dataDir:"C:/offline-fixture",databasePath:"C:/offline-fixture/memory-only",
   assetDir:"C:/offline-fixture/assets",defaultCwd:"C:/offline-fixture",homeDirectory:"C:/offline-fixture"});
  await entered;
  assert.equal(logs.find(x=>x.event==="mission.recovery_scan_completed").data.plans,1);
  assert.equal(calls.length,0);
  const metadata={component:plan.component,failureDomain:plan.failureDomain,recoveryStrategy:plan.recoveryStrategy,recoveryAttempt:1};
  const start=repository.recordRecoveryEvent(id,101,"COMPONENT_RESTART_STARTED",metadata);
  if(settled)repository.recordRecoveryEvent(id,101,"COMPONENT_RESTART_SUCCEEDED",
   {...metadata,recoveryStart:{checkpointId:start.id,sequence:start.sequence}});
  const before=json(repository.listCheckpoints(id)),eventsBefore=json(repository.listRecoveryEvents(id));
  busy=false;releaseWait();await new Promise(resolve=>setImmediate(resolve));
  const after=json(repository.listCheckpoints(id));
  console.log("STARTUP_READMISSION "+JSON.stringify({branch,settled,calls:calls.length,sleepCalls,
   checkpointsBefore:before.length,checkpointsAfter:after.length,scanPlans:1,serveBoundaryCalls:serveCalls}));
  assert.deepEqual(after,before);assert.deepEqual(json(repository.listRecoveryEvents(id)),eventsBefore);
  assert.equal(serveCalls,1);assert.equal(intervals.length,3);
  assert.equal(calls.length,settled?1:0,"unsettled recovery must block the saved startup plan after waiting");
  if(settled)assert.deepEqual(calls,[{missionId:id,branch:branch==="VERIFYING"?"VERIFYING":"WORK"}]);
  if(withAuth) {
   repository.transitionMission(id,"WAITING_USER",101);
   const tick=intervals.find(timer=>timer.ms===20000).fn;
   busy=true;tick();assert.equal(authenticationReads,0);assert.deepEqual(authenticationCalls,[]);
   busy=false;tick();assert.deepEqual(authenticationCalls,[null]);
   authenticationReceipt=new Date().toISOString();tick();
   assert.deepEqual(authenticationCalls,[null,authenticationReceipt]);
   assert.equal(authenticationReads,2);assert.equal(intervals.length,3,"reuse the existing timer; no new polling loop");
  }
 } finally {busy=false;releaseWait();db.close();}
}
for(const branch of ["RUNNING","VERIFYING"])for(const settled of [false,true])
 test("full server delayed "+branch+" dispatch, late recovery "+(settled?"precisely settled":"unsettled"),()=>fixture(branch,settled));
test("existing periodic scan passively reads auth receipt only when idle",()=>fixture("VERIFYING",true,true));

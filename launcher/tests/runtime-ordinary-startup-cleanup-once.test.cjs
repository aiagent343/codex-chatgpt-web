"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
function fixture(mode="unknown") {
 const source=fs.readFileSync(path.join(__dirname,"../electron/runtime-supervisor.cjs"),"utf8");
 const calls=[],states=[],operations=[];
 const deny=()=>{throw Error("UNADMITTED_REAL_SIDE_EFFECT");};
 const dependency=new Proxy(Object.create(null),{get:()=>deny});
 const imports=new Set(["node:fs","node:net","node:path","node:child_process","./atomic-file.cjs","./logging.cjs","./process-tree.cjs","./runtime-command.cjs","./system-proxy.cjs","./codex-binary-authority.cjs"]);
 const context=vm.createContext({module:{exports:{}},Error,AggregateError,process:Object.freeze({platform:"win32"}),
  require(name){assert(imports.has(name),name);if(name==="./process-tree.cjs")return {
   DETACH_OWNED_CHILD:false,processRunning(pid){assert.equal(pid,17);calls.push("synthetic-alive");return true;},
   terminateOwnedProcessTree(child){assert.equal(child.fixtureOnly,true);calls.push("termination-refused");throw Error("candidate termination disabled; fixture only");}
  };return dependency;},setTimeout:deny,clearTimeout:deny});
 new vm.Script(source,{filename:"runtime-supervisor.cjs"}).runInContext(context);
 const host=Object.create(context.module.exports.RuntimeSupervisor.prototype);
 const config=Object.freeze({releaseVersion:"fixture-version",mode:"browser-only",port:28741});
 const child=Object.freeze({pid:17,exitCode:mode==="exited"?0:null,signalCode:null,fixtureOnly:true});
 const readiness=Error("fixture ordinary startup never became healthy");
 Object.assign(host,{recoveryDependency:false,expectedExits:new WeakSet(),restartableChildren:new WeakSet(),restartHistory:{daemon:[],tunnel:[]},
  app:{getVersion:()=>config.releaseVersion},logger:{warn:deny,error:deny},
  readConfig(){calls.push("read-config");return config;},readState(){calls.push("read-state");return null;},
  async proxyHealth(){calls.push("health-false");return false;},
  async startTunnel(c){assert.equal(c,config);calls.push("no-tunnel");},
  runtimeCommand(args){assert.deepEqual(Array.from(args),["serve"]);calls.push("ordinary-serve");return {args};},
  spawnChild(name){assert.equal(name,"daemon");calls.push("fixture-child");this.daemon=child;return child;},
  async waitForProxy(c){assert.equal(c,config);calls.push("readiness");if(mode!=="healthy")throw readiness;},
  writeState(status,message){states.push({status,message});},
  tryWriteState(status,message){states.push({status,message});return true;},
  publishOperation(value){operations.push(value);}
 });
 return {host,config,child,readiness,calls,states,operations};
}
test("ordinary startup retains UNKNOWN cleanup and refuses all later startup/cleanup delegates",async()=>{
 const f=fixture();let failure;
 try {await f.host.startIfConfigured();}catch(e){failure=e;}
 assert(failure instanceof AggregateError);
 assert.equal(failure.cause,f.readiness);assert.equal(failure.errors[0],f.readiness);
 assert.match(failure.errors[1].message,/candidate termination disabled/);
 assert.equal(f.calls.filter(x=>x==="termination-refused").length,1);
 assert.equal(f.host.daemon,f.child);assert.equal(f.host.startPromise,null);
 assert.equal(f.host.expectedExits.has(f.child),false);
 assert.equal(f.states.at(-1).status,"failed");
 const before=[...f.calls];
 for(const action of [
  ()=>f.host.startIfConfigured(),()=>f.host.startConfigured(),()=>f.host.startDaemon(f.config),
  ()=>f.host.cleanupFailedStart(f.config),()=>f.host.recover("daemon"),()=>f.host.stopChild("daemon")
 ]) await assert.rejects(action,error=>error===failure);
 assert.deepEqual(f.calls,before);
});
test("ordinary healthy startup is unchanged and never requests termination",async()=>{
 const f=fixture("healthy"),result=await f.host.startIfConfigured();
 assert.equal(result.status,"ready");assert.equal(result.daemonPid,17);
 assert.equal(f.host.daemon,f.child);assert.equal(f.host.restartableChildren.has(f.child),true);
 assert.equal(f.calls.filter(x=>x==="termination-refused").length,0);
 assert.equal(f.states.at(-1).status,"ready");assert.equal(f.host.startPromise,null);
});
test("confirmed exited child is settled without termination or UNKNOWN quarantine",async()=>{
 const f=fixture("exited");
 await assert.rejects(()=>f.host.startIfConfigured(),/fixture ordinary startup never became healthy/);
 assert.equal(f.host.daemon,null);assert.equal(f.host.startPromise,null);
 assert.equal(f.calls.filter(x=>x==="termination-refused").length,0);
 const previousSpawns=f.calls.filter(x=>x==="fixture-child").length;
 await assert.rejects(()=>f.host.startIfConfigured(),/fixture ordinary startup never became healthy/);
 assert.equal(f.calls.filter(x=>x==="fixture-child").length,previousSpawns+1);
 assert.equal(f.host.daemon,null);
});

"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path"), vm=require("node:vm");
const denied=()=>{throw new Error("UNADMITTED_REAL_SIDE_EFFECT");};
function fixture(rollbackFails) {
  const ports=new Proxy({}, {get:()=>denied});
  const context=vm.createContext({
    module:{exports:{}}, Error, AggregateError, Buffer, structuredClone,
    process:{platform:"win32",env:{}},setTimeout:denied,clearTimeout:denied,
    require(name) {
      assert(["node:path","node:fs","node:os","node:crypto","node:child_process",
        "./atomic-file.cjs","./runtime-command.cjs","./logging.cjs","./process-tree.cjs",
        "./codex-binary-authority.cjs","./codex-cli-launcher.cjs"].includes(name),name);
      return ports;
    },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname,"../electron/runtime.cjs"),"utf8"),
    {filename:"actual-runtime.cjs"}).runInContext(context);
  const host=Object.create(context.module.exports.RuntimeHost.prototype);
  const calls=[], reports=[];
  const primary=Object.freeze(new Error("readmission fixture first command failed"));
  const rollback=Object.freeze(new Error("readmission fixture rollback stop unproved"));
  const snapshot=Object.freeze({configured:false,owner:"launcher",mode:"browser-only",serialized:null});
  const checkpoint=Object.freeze({fixtureOnly:true});
  const finalResult=Object.freeze({stdout:"new admitted setup result"});
  let commands=0;
  Object.assign(host,{
    active:null,activeChild:null,lifecycleOperation:null,browserDescriptorPath:"synthetic-descriptor",
    runtimeConfigSnapshot(){calls.push("snapshot");return snapshot;},
    captureSetupCheckpoint(value){assert.equal(value,snapshot);calls.push("capture");return checkpoint;},
    setupCheckpointChanged(value){assert.equal(value,checkpoint);calls.push("changed");return true;},
    restoreSetupCheckpoint(value){assert.equal(value,checkpoint);calls.push("restore");},
    // Explicit command delegate. No native command success/settlement is inferred.
    async run(name,args){
      assert.equal(name,"core-setup");assert.equal(args[0],"setup");
      calls.push("command");commands++;
      if(commands===1)throw primary;
      return finalResult;
    },
    publishOperation(value){calls.push("report");reports.push(value);},
    supervisor:{
      async stopForSetup(reason) {
        calls.push(reason);
        if(reason==="rollback-first-setup"&&rollbackFails)throw rollback;
      },
      clearState(){calls.push("clear");},
      async startIfConfigured(){calls.push("start");return {status:commands===1?"not-configured":"ready"};},
    },
  });
  return {host,calls,reports,primary,rollback,finalResult};
}
const emit=(name,v)=>console.log(name+" "+Buffer.from(JSON.stringify(v)).toString("base64"));
test("actual failed rollback blocks a second setupCore before any new operation",async()=>{
  const f=fixture(true);
  const first=await f.host.setupCore().then(()=>assert.fail("first setup must fail"),e=>e);
  assert(first instanceof AggregateError);
  assert.equal(first.cause,f.primary);assert.deepEqual(first.errors,[f.primary,f.rollback]);
  assert.equal(f.host.lifecycleOperation,null);
  const gate=f.host.currentOperation(),boundary=f.calls.length;
  const second=await f.host.setupCore().then(value=>({value}),error=>({error}));
  const laterCalls=f.calls.slice(boundary);
  let retained;
  try { f.host.cleanupEphemeralSecrets(); } catch(error) {retained=error;}
  const observation={
    gate,newCalls:laterCalls,secondRejected:Boolean(second.error),originalPairPreserved:first.errors[0]===f.primary&&first.errors[1]===f.rollback,
    retainedFailureIsOriginalAggregate:retained===first,lifecycleCleared:f.host.lifecycleOperation===null,
  };
  emit("ROLLBACK_READMISSION",observation);
  assert.equal(laterCalls.length,0,"failed rollback must block the next setup before snapshot/capture/stop/command/start");
  assert(second.error);assert.match(second.error.message,/settlement unproved/);
  assert.equal(gate,"previous runtime operation settlement unproved");
  assert.equal(retained,first,"existing private exclusion must keep the exact aggregate, not replace either original error");
});
test("actual settled compensation leaves the ordinary setupCore admission available",async()=>{
  const f=fixture(false);
  const first=await f.host.setupCore().then(()=>assert.fail("known first failure remains failure"),e=>e);
  assert.match(first.message,/readmission fixture first command failed; incomplete first-time setup was rolled back/);
  assert.equal(f.host.currentOperation(),null);
  const boundary=f.calls.length,result=await f.host.setupCore();
  assert.deepEqual(f.calls.slice(boundary),["snapshot","snapshot","capture","setup:core-setup","command","start"]);
  assert.equal(result.stdout,f.finalResult.stdout);assert.equal(result.mode,"browser-only");
  assert.equal(f.host.currentOperation(),null);
  emit("ROLLBACK_READMISSION_SETTLED",{newCommandCalls:1,newStarts:1,gate:null,firstStillRejected:true});
});

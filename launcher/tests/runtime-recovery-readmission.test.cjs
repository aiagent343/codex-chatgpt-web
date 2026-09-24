"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path"), vm=require("node:vm");
function fixture(outcome) {
  const denied=()=>{throw new Error("UNADMITTED_REAL_SIDE_EFFECT");};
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
  const primary=Object.freeze(new Error("compensation admission: known setup command failure"));
  const recovery=Object.freeze(new Error("compensation admission: previous startup settlement unproved"));
  const previous=Object.freeze({browserHost:"launcher",mode:"browser-only",revision:"previous"});
  const changed=Object.freeze({browserHost:"launcher",mode:"browser-only",revision:"changed"});
  const checkpoint=Object.freeze({fixtureOnly:true}), result=Object.freeze({stdout:"next setup"});
  let config=previous, commands=0, starts=0;
  Object.assign(host,{
    active:null,activeChild:null,lifecycleOperation:null,browserDescriptorPath:"fixture-descriptor",
    captureSetupCheckpoint(snapshot){assert.equal(snapshot.serialized,JSON.stringify(previous));calls.push("capture");return checkpoint;},
    setupCheckpointChanged(value){assert.equal(value,checkpoint);calls.push("changed");return true;},
    restoreSetupCheckpoint(value){assert.equal(value,checkpoint);calls.push("restore");config=previous;},
    async run(name,args){
      assert.equal(name,"core-setup");assert.equal(args[0],"setup");
      calls.push("command");commands++;
      if(commands===1){config=changed;throw primary;}
      return result;
    },
    publishOperation(value){calls.push("report");reports.push(value);},
    supervisor:{
      readSetupConfig(){calls.push("read-setup");return config;},
      readConfig(){calls.push("read-config");return config;},
      async stopForSetup(reason){assert.equal(reason,"setup:core-setup");calls.push("stop");},
      async startIfConfigured(){
        calls.push("start");starts++;assert.equal(config,previous);
        if(starts===1 && outcome==="throw")throw recovery;
        return {status:starts===1&&outcome==="external"?"external":"ready",detail:"fixture-only"};
      },
      clearState:denied,
    },
  });
  return {host,calls,reports,primary,recovery,result};
}
const emit=(name,value)=>console.log(name+" "+Buffer.from(JSON.stringify(value)).toString("base64"));
async function checkFailed(outcome) {
  const f=fixture(outcome);
  const first=await f.host.setupCore().then(()=>assert.fail("first setup must reject"),e=>e);
  assert.deepEqual(f.calls,["read-setup","read-config","read-setup","read-config","capture","stop","command","changed","restore","read-setup","read-config","start","report"]);
  const lifecycleCleared=f.host.lifecycleOperation===null, gate=f.host.currentOperation(), boundary=f.calls.length;
  const second=await f.host.setupCore().then(value=>({value}),error=>({error}));
  const newCalls=f.calls.slice(boundary);
  let retained;try{f.host.cleanupEphemeralSecrets();}catch(error){retained=error;}
  const observation={outcome,gate,newCalls,lifecycleCleared,secondRejected:Boolean(second.error),
    primaryRetained:first.cause===f.primary&&first.errors?.[0]===f.primary,
    recoveryRetained:outcome==="throw"?first.errors?.[1]===f.recovery:/Previous runtime recovery returned external; expected ready/.test(first.errors?.[1]?.message||""),
    exactFailureRetained:retained===first};
  emit("RECOVERY_READMISSION_"+outcome.toUpperCase(),observation);
  assert.equal(newCalls.length,0,"failed compensating recovery must block all new setup delegates");
  assert(second.error);assert.match(second.error.message,/settlement unproved/);
  assert.equal(gate,"previous runtime operation settlement unproved");
  assert(first instanceof AggregateError);assert(observation.primaryRetained&&observation.recoveryRetained&&observation.exactFailureRetained&&lifecycleCleared);
}
test("actual thrown compensating recovery blocks later setupCore",()=>checkFailed("throw"));
test("actual non-ready compensating recovery blocks later setupCore",()=>checkFailed("external"));
test("actual ready compensating recovery leaves subsequent setup available",async()=>{
  const f=fixture("ready");
  const first=await f.host.setupCore().then(()=>assert.fail("known command failure remains failure"),e=>e);
  assert.match(first.message,/known setup command failure/);assert.equal(f.host.currentOperation(),null);
  const boundary=f.calls.length,result=await f.host.setupCore();
  assert.deepEqual(f.calls.slice(boundary),["read-setup","read-config","read-setup","read-config","capture","stop","command","start"]);
  assert.equal(result.stdout,f.result.stdout);assert.equal(result.mode,"browser-only");assert.equal(f.host.currentOperation(),null);
  emit("RECOVERY_READMISSION_READY",{newCommands:1,newStarts:1,gate:null,firstStillRejected:true});
});

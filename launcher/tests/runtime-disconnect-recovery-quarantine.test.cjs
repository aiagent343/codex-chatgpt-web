"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
async function checkRecovery(outcome){
  const denied=()=>{throw new Error("UNADMITTED_REAL_SIDE_EFFECT");},ports=new Proxy({},{get:()=>denied});
  const context=vm.createContext({
    module:{exports:{}},Error,AggregateError,Buffer,
    process:{platform:"win32",env:{}},setTimeout:denied,clearTimeout:denied,
    require(name){
      assert(["node:path","node:fs","node:os","node:crypto","node:child_process",
        "./atomic-file.cjs","./runtime-command.cjs","./logging.cjs","./process-tree.cjs",
        "./codex-binary-authority.cjs","./codex-cli-launcher.cjs"].includes(name),name);
      return ports;
    },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname,"../electron/runtime.cjs"),"utf8"),
    {filename:"actual-runtime.cjs"}).runInContext(context);
  const host=Object.create(context.module.exports.RuntimeHost.prototype),calls=[];
  const primary=Object.freeze(new Error("known terminal disconnect failure"));
  const recovery=Object.freeze(new Error("compensating startup settlement unproved"));
  let disconnects=0;
  Object.assign(host,{
    active:null,activeChild:null,lifecycleOperation:null,
    async run(name,args){
      assert.equal(name,"bridge-disconnect");assert.equal(args[0],"route");
      assert(["status","disconnect"].includes(args[1]));calls.push("route:"+args[1]);
      if(args[1]==="disconnect" && ++disconnects===1)throw primary;
      return {stdout:JSON.stringify({installed:true,active:args[1]==="status",catalogActive:args[1]==="status"})};
    },
    supervisor:{
      async stopForSetup(reason){assert.equal(reason,"bridge-disconnect");calls.push("stop");},
      async startIfConfigured(){
        calls.push("recovery-start");
        if(outcome==="throw")throw recovery;
        return {status:"external",detail:"fixture recovery not ready"};
      },
    },
  });
  const first=await host.setBridgeEnabled(false).then(()=>assert.fail("first disconnect must fail"),e=>e);
  assert.deepEqual(calls,["route:status","stop","route:disconnect","recovery-start"]);
  const gate=host.currentOperation(),lifecycleCleared=host.lifecycleOperation===null,boundary=calls.length;
  const second=await host.setBridgeEnabled(false).then(value=>({value}),error=>({error}));
  let retained;try{host.cleanupEphemeralSecrets();}catch(error){retained=error;}
  const result={outcome,gate,lifecycleCleared,newCalls:calls.slice(boundary),secondRejected:Boolean(second.error),
    primaryRetained:first.cause===primary && first.errors?.[0]===primary,
    recoveryRetained:outcome==="throw"?first.errors?.[1]===recovery:
      first.errors?.[1] instanceof Error && first.errors[1].message==="runtime recovery returned external: fixture recovery not ready",
    aggregate:first instanceof AggregateError,privateFailureIsFirst:retained===first,
    recoveryStarts:calls.filter(x=>x==="recovery-start").length};
  console.log("DISCONNECT_RECOVERY_"+outcome.toUpperCase()+" "+Buffer.from(JSON.stringify(result)).toString("base64"));
  assert.equal(result.newCalls.length,0,"failed compensating startup must not permit another query/stop/disconnect");
  assert(result.secondRejected && result.lifecycleCleared && result.privateFailureIsFirst);
  assert(result.aggregate && result.primaryRetained && result.recoveryRetained);
  assert.equal(result.recoveryStarts,1);
  assert.equal(result.gate,"previous runtime operation settlement unproved");
  assert.match(second.error.message,/settlement unproved/);
  assert.match(first.message,/known terminal disconnect failure; restoring the previous runtime also failed:/);
}
test("actual disconnect recovery throw blocks readmission",()=>checkRecovery("throw"));
test("actual disconnect recovery nonready blocks readmission",()=>checkRecovery("nonready"));

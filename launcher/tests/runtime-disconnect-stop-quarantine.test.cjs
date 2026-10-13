"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");

test("actual disconnect prerequisite stop failure blocks readmission", async()=>{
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
  // Substitute rejection corresponding to a failed stop with failed compensation.
  // This does not exercise or claim settlement of the real supervisor/native lifecycle.
  const primary=Object.freeze(new Error("daemon shutdown unproved; daemon resume compensation failed"));
  let stops=0;
  Object.assign(host,{
    active:null,activeChild:null,lifecycleOperation:null,
    async run(name,args){
      assert.equal(name,"bridge-disconnect");assert.equal(args[0],"route");
      assert(["status","disconnect"].includes(args[1]));calls.push("route:"+args[1]);
      return {stdout:JSON.stringify({installed:true,active:args[1]==="status",catalogActive:args[1]==="status"})};
    },
    supervisor:{
      async stopForSetup(reason){
        assert.equal(reason,"bridge-disconnect");calls.push("stop");
        if(++stops===1)throw primary;
      },
      async startIfConfigured(){calls.push("recovery-start");assert.fail("no disconnect was sent to compensate");},
    },
  });
  const first=await host.setBridgeEnabled(false).then(()=>assert.fail("first stop must fail"),e=>e);
  assert.deepEqual(calls,["route:status","stop"]);
  const gate=host.currentOperation(),lifecycleCleared=host.lifecycleOperation===null,boundary=calls.length;
  const second=await host.setBridgeEnabled(false).then(value=>({value}),error=>({error}));
  let retained;try{host.cleanupEphemeralSecrets();}catch(error){retained=error;}
  const result={gate,lifecycleCleared,newCalls:calls.slice(boundary),secondRejected:Boolean(second.error),
    primaryRetained:first===primary,privateFailureIsOriginal:retained===primary,
    recoveryStarts:calls.filter(x=>x==="recovery-start").length,initialDisconnects:calls.slice(0,boundary).filter(x=>x==="route:disconnect").length};
  console.log("DISCONNECT_STOP "+Buffer.from(JSON.stringify(result)).toString("base64"));
  assert.equal(result.newCalls.length,0,"failed prerequisite stop must not permit another query/stop/disconnect");
  assert(result.secondRejected&&result.primaryRetained&&result.privateFailureIsOriginal&&result.lifecycleCleared);
  assert.equal(result.gate,"previous runtime operation settlement unproved");
  assert.equal(result.recoveryStarts,0);assert.equal(result.initialDisconnects,0);
  assert.match(second.error.message,/settlement unproved/);
});

"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
test("actual connect cleanup failure retains both errors and blocks later connection",async()=>{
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
  const primary=Object.freeze(new Error("known terminal connect failure"));
  const cleanup=Object.freeze(new Error("compensating stop settlement unproved"));
  let connects=0;
  Object.assign(host,{
    active:null,activeChild:null,lifecycleOperation:null,
    async run(name,args){
      assert.equal(name,"bridge-connect");assert.equal(args[0],"route");
      assert(["status","connect"].includes(args[1]));calls.push("route:"+args[1]);
      if(args[1]==="connect" && ++connects===1)throw primary;
      return {stdout:JSON.stringify({installed:true,active:args[1]==="connect",catalogActive:args[1]==="connect"})};
    },
    supervisor:{
      async startIfConfigured(){calls.push("start");return {status:"ready"};},
      async stopForSetup(reason){
        assert.equal(reason,"bridge-connect-failure-cleanup");calls.push("cleanup-stop");throw cleanup;
      },
    },
  });
  const first=await host.setBridgeEnabled(true).then(()=>assert.fail("first connect must fail"),e=>e);
  assert.deepEqual(calls,["route:status","start","route:connect","cleanup-stop"]);
  const gate=host.currentOperation(),lifecycleCleared=host.lifecycleOperation===null,boundary=calls.length;
  const second=await host.setBridgeEnabled(true).then(value=>({value}),error=>({error}));
  let retained;try{host.cleanupEphemeralSecrets();}catch(error){retained=error;}
  const result={gate,lifecycleCleared,newCalls:calls.slice(boundary),secondRejected:Boolean(second.error),
    primaryRetained:first.cause===primary && first.errors?.[0]===primary,
    cleanupRetained:first.errors?.[1]===cleanup,aggregate:first instanceof AggregateError,
    privateFailureIsFirst:retained===first,cleanupStops:calls.filter(x=>x==="cleanup-stop").length};
  console.log("BRIDGE_CLEANUP_FAILURE "+Buffer.from(JSON.stringify(result)).toString("base64"));
  assert.equal(result.newCalls.length,0,"failed compensating stop must not permit another query/start/connect");
  assert(result.secondRejected && result.lifecycleCleared && result.privateFailureIsFirst);
  assert(result.aggregate && result.primaryRetained && result.cleanupRetained);
  assert.equal(result.cleanupStops,1);
  assert.equal(result.gate,"previous runtime operation settlement unproved");
  assert.match(second.error.message,/settlement unproved/);
  assert.match(first.message,/known terminal connect failure; stopping the unused runtime also failed: compensating stop settlement unproved/);
});

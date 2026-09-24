"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
function fixture(outcome) {
  const denied=()=>{throw new Error("UNADMITTED_REAL_SIDE_EFFECT");},ports=new Proxy({},{get:()=>denied});
  const context=vm.createContext({
    module:{exports:{}},Error,AggregateError,Buffer,structuredClone,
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
  const original=Object.freeze(new Error("bridge prerequisite startup settlement unproved"));
  let starts=0;
  Object.assign(host,{
    active:null,activeChild:null,lifecycleOperation:null,
    async run(name,args) {
      assert.equal(name,"bridge-connect");assert.equal(args[0],"route");
      assert(["status","connect"].includes(args[1]));
      calls.push("route:"+args[1]);
      return {stdout:JSON.stringify({installed:true,active:args[1]==="connect",catalogActive:args[1]==="connect",fixtureMarker:"actual-parser-result"})};
    },
    supervisor:{
      async startIfConfigured(){
        calls.push("start");starts++;
        if(starts===1 && outcome==="throw")throw original;
        return {status:starts===1&&outcome==="external"?"external":"ready",detail:"fixture-only"};
      },
      stopForSetup:denied,
    },
  });
  return {host,calls,original};
}
const emit=(name,value)=>console.log(name+" "+Buffer.from(JSON.stringify(value)).toString("base64"));
async function checkFailure(outcome) {
  const f=fixture(outcome);
  const first=await f.host.setBridgeEnabled(true).then(()=>assert.fail("first connect must fail before route write"),e=>e);
  assert.deepEqual(f.calls,["route:status","start"]);
  if(outcome==="throw")assert.equal(first,f.original);else assert.match(first.message,/Local runtime is external: fixture-only/);
  const gate=f.host.currentOperation(),cleared=f.host.lifecycleOperation===null,boundary=f.calls.length;
  const second=await f.host.setBridgeEnabled(true).then(value=>({value}),error=>({error}));
  const newCalls=f.calls.slice(boundary);
  let retained;try{f.host.cleanupEphemeralSecrets();}catch(error){retained=error;}
  const result={outcome,gate,newCalls,secondRejected:Boolean(second.error),lifecycleCleared:cleared,
    firstErrorRetained:outcome==="throw"?first===f.original:true,privateFailureIsFirst:retained===first};
  emit("BRIDGE_START_"+outcome.toUpperCase(),result);
  assert.equal(newCalls.length,0,"failed prerequisite start must not authorize another route query/start/connect");
  assert(second.error);assert.match(second.error.message,/settlement unproved/);
  assert.equal(gate,"previous runtime operation settlement unproved");assert(cleared&&retained===first);
}
test("actual thrown bridge prerequisite start blocks later connection",()=>checkFailure("throw"));
test("actual non-ready bridge prerequisite start blocks later connection",()=>checkFailure("external"));
test("actual ready bridge prerequisite permits one validated connection",async()=>{
  const f=fixture("ready"),result=await f.host.setBridgeEnabled(true);
  assert.deepEqual(f.calls,["route:status","start","route:connect"]);
  assert.equal(result.active,true);assert.equal(result.catalogActive,true);assert.equal(result.fixtureMarker,"actual-parser-result");
  assert.equal(f.host.currentOperation(),null);
  emit("BRIDGE_START_READY",{starts:1,connects:1,resultValidated:true,gate:null});
});

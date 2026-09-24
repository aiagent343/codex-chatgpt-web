"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
async function checkFailure(outcome){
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
  const primary=Object.freeze(new Error("startup failed; runtime startup cleanup failed"));
  Object.assign(host,{
    active:null,activeChild:null,lifecycleOperation:null,
    async run(name,args){
      assert(["codex-cli-launch","bridge-disconnect"].includes(name));
      assert.equal(args[0],"route");assert(["status","disconnect"].includes(args[1]));
      calls.push(name+":"+args[1]);
      return {stdout:JSON.stringify({installed:true,active:args[1]==="status",catalogActive:args[1]==="status"})};
    },
    supervisor:{
      async startIfConfigured(){
        calls.push("start");
        if(outcome==="throw")throw primary;
        return {status:"external",detail:"existing runtime ownership could not be safely recovered"};
      },
      async stopForSetup(reason){assert.equal(reason,"bridge-disconnect");calls.push("stop");},
    },
    codexAuthorityVerifier(){calls.push("authority");return denied();},
    launchCodexCliProcess(){calls.push("launch");return denied();},
  });
  const first=await host.launchCodexCli().then(()=>assert.fail("must reject startup"),error=>error);
  assert.deepEqual(calls,["codex-cli-launch:status","start"]);
  const gate=host.currentOperation(),boundary=calls.length;
  const second=await host.setBridgeEnabled(false).then(value=>({value}),error=>({error}));
  let retained;try{host.cleanupEphemeralSecrets();}catch(error){retained=error;}
  const result={outcome,gate,newCalls:calls.slice(boundary),secondRejected:Boolean(second.error),
    primaryRetained:outcome==="throw"?first===primary:
      first instanceof Error && first.message==="Local runtime is external: existing runtime ownership could not be safely recovered",
    privateFailureIsFirst:retained===first,lifecycleCleared:host.lifecycleOperation===null,
    starts:calls.filter(x=>x==="start").length,authorityCalls:calls.filter(x=>x==="authority").length,
    launches:calls.filter(x=>x==="launch").length};
  console.log("CLI_START_"+outcome.toUpperCase()+" "+Buffer.from(JSON.stringify(result)).toString("base64"));
  assert.equal(result.newCalls.length,0,"failed CLI prerequisite startup must not permit another query/stop/disconnect");
  assert(result.secondRejected&&result.primaryRetained&&result.privateFailureIsFirst&&result.lifecycleCleared);
  assert.equal(result.gate,"previous runtime operation settlement unproved");
  assert.equal(result.starts,1);assert.equal(result.authorityCalls,0);assert.equal(result.launches,0);
  assert.match(second.error.message,/settlement unproved/);
}
test("actual CLI startup throw blocks readmission",()=>checkFailure("throw"));
test("actual CLI startup external status blocks readmission",()=>checkFailure("external"));

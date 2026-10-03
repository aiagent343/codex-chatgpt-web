"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const drain=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
function fixture(){
  const calls=[],denied=()=>{throw new Error("UNADMITTED_REAL_SIDE_EFFECT");},ports=new Proxy({},{get:()=>denied});
  const context=vm.createContext({
    module:{exports:{}},Error,AggregateError,Buffer,
    process:{platform:"win32",env:{}},setTimeout:denied,clearTimeout:denied,
    require(name){
      if(name==="node:os")return {homedir:()=>"X:/fixture-home"};
      assert(["node:path","node:fs","node:crypto","node:child_process",
        "./atomic-file.cjs","./runtime-command.cjs","./logging.cjs","./process-tree.cjs",
        "./codex-binary-authority.cjs","./codex-cli-launcher.cjs"].includes(name),name);
      return ports;
    },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname,"../electron/runtime.cjs"),"utf8"),
    {filename:"actual-runtime.cjs"}).runInContext(context);
  const host=Object.create(context.module.exports.RuntimeHost.prototype);
  let resolveStart;
  const startup=new Promise(resolve=>{resolveStart=resolve;});
  const output=Object.freeze({fixtureOnly:true});
  Object.assign(host,{
    active:null,activeChild:null,lifecycleOperation:null,
    codexExecutablePath:"X:/fixture-managed/codex.exe",codexHome:"X:/fixture-home",platform:"win32",
    async run(name,args){
      assert(["codex-cli-launch","bridge-disconnect"].includes(name));
      assert.equal(args[0],"route");assert(["status","disconnect"].includes(args[1]));
      calls.push(name+":"+args[1]);
      return {stdout:JSON.stringify({installed:true,active:args[1]==="status",catalogActive:args[1]==="status"})};
    },
    supervisor:{
      async startIfConfigured(){calls.push("start");return startup;},
      async stopForSetup(reason){assert.equal(reason,"bridge-disconnect");calls.push("stop");},
    },
    codexAuthorityVerifier(executable){assert.equal(executable,host.codexExecutablePath);calls.push("authority");return {executable};},
    launchCodexCliProcess(options){
      assert.equal(options.codexExe,host.codexExecutablePath);
      assert.equal(options.codexHome,host.codexHome);assert.equal(options.cwd,"X:/fixture-home");
      calls.push("launch-delegate");return output;
    },
  });
  return {host,calls,resolveStart,output};
}
test("actual CLI prerequisite startup excludes competing bridge operation",async()=>{
  const f=fixture();
  const first=f.host.launchCodexCli();
  await drain();assert.deepEqual(f.calls,["codex-cli-launch:status","start"]);
  const gate=f.host.currentOperation(),boundary=f.calls.length;
  const second=await f.host.setBridgeEnabled(false).then(value=>({value}),error=>({error}));
  const newCalls=f.calls.slice(boundary);
  f.resolveStart({status:"ready"});
  const value=await first;
  const result={gate,newCalls,secondRejected:Boolean(second.error),firstOutputRetained:value===f.output,
    lifecycleCleared:f.host.lifecycleOperation===null,gateAfter:f.host.currentOperation(),
    launchDelegates:f.calls.filter(x=>x==="launch-delegate").length};
  console.log("CLI_START_EXCLUSION "+Buffer.from(JSON.stringify(result)).toString("base64"));
  assert.equal(newCalls.length,0,"pending CLI prerequisite startup must not admit competing query/stop/disconnect");
  assert(result.secondRejected&&result.firstOutputRetained&&result.lifecycleCleared);
  assert.equal(result.gate,"codex-cli-launch");assert.equal(result.gateAfter,null);assert.equal(result.launchDelegates,1);
  assert.match(second.error.message,/codex-cli-launch/);
});
test("actual CLI authority rejection releases only settled operation lock",async()=>{
  const f=fixture(),original=Object.freeze(new Error("authority rejected before any launch"));
  f.host.codexAuthorityVerifier=()=>{f.calls.push("authority-rejected");throw original;};
  f.resolveStart({status:"ready"});
  const failure=await f.host.launchCodexCli().then(()=>assert.fail("must reject"),error=>error);
  const result={primaryRetained:failure===original,gateAfter:f.host.currentOperation(),
    lifecycleCleared:f.host.lifecycleOperation===null,launchDelegates:f.calls.filter(x=>x==="launch-delegate").length};
  console.log("CLI_AUTHORITY_RELEASE "+Buffer.from(JSON.stringify(result)).toString("base64"));
  assert(result.primaryRetained&&result.lifecycleCleared);assert.equal(result.gateAfter,null);assert.equal(result.launchDelegates,0);
});

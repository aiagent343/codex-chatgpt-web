"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {EventEmitter}=require("node:events");
const {PassThrough,Writable}=require("node:stream");
const policy="CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION";
function fixture(policyValue="1",cooperative=false,lateCleanup=false){
 const calls={spawns:0,shutdowns:0,kills:0};const children=[];
 const env=policyValue===undefined?{}:{[policy]:policyValue};
 const readiness={authenticated:true,composerReady:true,modelSelectorReady:true,url:"https://chatgpt.com/?temporary-chat=true"};
 const close=child=>{child.exitCode=0;child.emit("exit",0,null);child.stdout.end();child.stderr.end();child.emit("close",0,null);};
 const spawn=()=>{
  calls.spawns++;const child=Object.assign(new EventEmitter(),{exitCode:null,signalCode:null});
  child.stdout=new PassThrough();child.stderr=new PassThrough();
  child.stdin=new Writable({write(bytes,_enc,done){const msg=JSON.parse(String(bytes));
   if(msg.type==="shutdown"){calls.shutdowns++;if(cooperative)queueMicrotask(()=>close(child));}
   else queueMicrotask(()=>child.stdout.write(JSON.stringify({type:"result",id:msg.id,readiness})+"\n"));done();}});
  child.kill=()=>{calls.kills++;return false;};children.push(child);
  queueMicrotask(()=>child.stdout.write('{"type":"ready"}\n'));return child;
 };
 const deny=()=>{throw Error("REAL_IO_FORBIDDEN");};
 const denied=new Proxy({},{get:()=>deny});
 function load(name,ports){
  const filename=path.join(__dirname,"../electron",name),module={exports:{}};
  vm.runInNewContext(fs.readFileSync(filename,"utf8"),{module,exports:module.exports,process:{env},Buffer,AbortController,URL,Error,AggregateError,
   setTimeout:(fn,ms)=>setTimeout(fn,ms===500?(lateCleanup?30:1):lateCleanup&&ms===8000?1:ms),clearTimeout,
   require(name){if(Object.hasOwn(ports,name))return ports[name];
    if(["node:crypto","node:path","node:readline"].includes(name))return require(name);throw Error("Unexpected port "+name);}
  },{filename});return module.exports;
 }
 const verifier=load("browser-helper-verifier.cjs",{"node:child_process":{spawn}});
 const {BrowserHost}=load("browser-host.cjs",{"node:fs":denied,electron:denied,"./atomic-file.cjs":denied,
  "./browser-helper-verifier.cjs":verifier,"./process-tree.cjs":denied,"./cdp-input.cjs":denied,"./browser-state.cjs":denied});
 const host=Object.create(BrowserHost.prototype);
 Object.assign(host,{manualAuthSafeMode:true,state:{authenticated:false,authState:"MANUAL_AUTH_IN_PROGRESS"},
  turnTabs:new Map(),manualOperation:null,manualOperationFailure:null,authReadinessAbortController:null,postAuthAttachCount:0,
  helper:{executable:"memory-only",script:"memory-only"},descriptorPath:"memory-only",
  view:{webContents:{getURL:()=>readiness.url,getTitle:()=>"fixture",isLoading:()=>false}},
  logger:{info(){},warn(){}},setState(patch){this.state={...this.state,...patch};return this.snapshot();},
  snapshot(){return {...this.state};},async markOwnedSurface(){},writeDescriptor(){return true;},removeDescriptor(){},
  verifyManualAuthReadinessWithBrowserHelper:verifier.verifyManualAuthReadinessWithBrowserHelper});
 return {calls,children,host,close:()=>children.forEach(close),verify:()=>verifier.verifyManualAuthReadinessWithBrowserHelper({helper:host.helper,descriptorPath:host.descriptorPath,appName:"fixture"})};
}
test("helper verification enforces explicit termination refusal and retains UNKNOWN child/result",async()=>{
 for(const policyValue of ["1"," 1 ","invalid"]){
  const f=fixture(policyValue);try{
   const error=await f.verify().catch(e=>e);
   console.log(JSON.stringify({policy:policyValue,calls:f.calls,code:error.code,causes:error.errors?.map(e=>e.code||e.message)}));
   assert.equal(error.code,"BROWSER_HELPER_CLEANUP_UNCONFIRMED");assert.equal(f.calls.kills,0);
   assert.equal(error.helperProcess,f.children[0]);assert.equal(error.verificationResult.authenticated,true);
   assert.equal(error.errors[0].code,"process_tree_termination_policy_denied");assert.equal(f.children[0].exitCode,null);
  }finally{f.close();}
 }
});
test("cooperative helper close still succeeds with termination disabled",async()=>{
 const f=fixture("1",true);try{assert.equal((await f.verify()).authenticated,true);
 assert.deepEqual(f.calls,{spawns:1,shutdowns:1,kills:0});}finally{f.close();}
});
test("zero policy preserves existing direct-child termination fallback without real signalling",async()=>{
 const f=fixture("0");try{const e=await f.verify().catch(e=>e);assert.equal(e.code,"BROWSER_HELPER_CLEANUP_UNCONFIRMED");
 assert.equal(f.calls.kills,1);}finally{f.close();}
});
test("embedded cooperative confirmation reaches AUTH_READY and releases only its completed operation",async()=>{
 const f=fixture("1",true);try{
  const result=await f.host.confirmManualAuthentication("fixture");
  assert.equal(result.authState,"AUTH_READY");assert.equal(result.authenticated,true);
  assert.equal(f.host.manualOperation,null);assert.equal(f.host.authReadinessAbortController,null);
  assert.equal(f.host.manualOperationFailure,null);assert.deepEqual(f.calls,{spawns:1,shutdowns:1,kills:0});
  await f.host.confirmManualAuthentication("fixture");assert.equal(f.calls.spawns,1);
 }finally{f.close();}
});
test("embedded manual confirmation retains cleanup failure and refuses replay even after late close",async()=>{
 const f=fixture("1");try{
  const first=await f.host.confirmManualAuthentication("fixture").catch(e=>e);
  const next=await f.host.confirmManualAuthentication("fixture").catch(e=>e);
  f.close();const late=await f.host.confirmManualAuthentication("fixture").catch(e=>e);
  console.log(JSON.stringify({same:first===next&&first===late,calls:f.calls,busy:!!f.host.manualOperation,code:first.code}));
  assert.equal(first.code,"BROWSER_HELPER_CLEANUP_UNCONFIRMED");assert.equal(next,first);assert.equal(late,first);
  assert.equal(f.host.manualOperationFailure,first);assert(f.host.manualOperation);assert.equal(f.host.state.authenticated,false);
  assert.deepEqual(f.calls,{spawns:1,shutdowns:1,kills:0});
 }finally{f.close();}
});
test("outer login deadline does not release the host before helper cleanup settles",async()=>{
 const f=fixture("1",false,true);let settled=false;
 const operation=f.host.confirmManualAuthentication("fixture").then(v=>{settled=true;return v;},e=>{settled=true;return e;});
 try{
  await new Promise(resolve=>setTimeout(resolve,8));
  const before={settled,busy:!!f.host.manualOperation};
  const failure=await operation;
  await new Promise(resolve=>setTimeout(resolve,40));
  console.log(JSON.stringify({before,code:failure.code??null,calls:f.calls}));
  assert.deepEqual(before,{settled:false,busy:true});
  assert.equal(failure.code,"BROWSER_HELPER_CLEANUP_UNCONFIRMED");
  assert.equal(f.calls.kills,0);assert.equal(f.host.manualOperationFailure,failure);
 }finally{f.close();}
});

"use strict";
// Actual semantic runner and transport, offline stream/process ports only.
// Native timing evidence: catalog-auth-boundary-20260929T0401Z/drain-observation/result.json.
// No model, subprocess, product storage, forced close, or source timer rewrite.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../node_modules/typescript/lib/typescript.js");
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
const capture = p => p.then(value => ({value}), error => ({error}));
const tick = () => new Promise(setImmediate);
function load(name, ports, globals) {
  const file = path.join(__dirname, "../src/workbench", name + ".ts");
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), {fileName:file,
    compilerOptions:{target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS}});
  const module = {exports:{}};
  vm.runInNewContext(compiled.outputText, {module, exports:module.exports, Error, AggregateError,
    Buffer, Date, AbortController, TextDecoder, process:{env:{}}, clearTimeout,
    require(spec) { if(spec.startsWith("node:")) return require(spec);
      assert(Object.hasOwn(ports,spec), "Unexpected import " + spec); return ports[spec]; }, ...globals},
    {filename:file});
  return module.exports;
}
function fixture({scaled=false, exitCode=0, stdinFailure=false, stderrFailure=false, invalidTail=false}={}) {
  const exited=deferred(), eofStarted=deferred(), events=[], messages=[], delays=[]; let out, err, outClosed=false, errClosed=false;
  const encode = x => new TextEncoder().encode(x);
  const emit = msg => out.enqueue(encode(JSON.stringify(msg)+"\n"));
  const timer=(fn,ms,...args)=>{delays.push(ms);return setTimeout(fn, scaled && (ms===2000 || ms===30000) ? 15 : ms,...args);};
  const child = {
    exited:exited.promise,
    stdout:new ReadableStream({start(c){out=c;}}),
    stderr:new ReadableStream({start(c){err=c;}}),
    stdin:{
      write(line) {
        const msg=JSON.parse(line);events.push(msg.method);messages.push(msg);
        if(msg.method==="initialize") emit({id:msg.id,result:{userAgent:"codex-cli/0.146.1"}});
        if(msg.method==="thread/start") emit({id:msg.id,result:{thread:{id:"offline-thread"}}});
        if(msg.method==="turn/start") {
          emit({id:msg.id,result:{turn:{id:"offline-turn"}}});
          emit({method:"turn/started",params:{threadId:"offline-thread",turn:{id:"offline-turn"}}});
          emit({method:"turn/completed",params:{threadId:"offline-thread",turn:{id:"offline-turn",status:"completed"}}});
        }
      },
      async flush(){},
      end(){events.push("stdin.end");eofStarted.resolve();exited.resolve(exitCode);
        if(stdinFailure) throw new Error("offline stdin close failed");}
    },
    kill(){events.push("kill");throw new Error("force forbidden");}
  };
  const {AppServerStdioTransport}=load("app-server-stdio",{"./app-server-shadow":{}},
    {Bun:{spawn(){events.push("spawn");return child;}},setTimeout:timer});
  const {ProcessAppServerCodexRunner}=load("app-server-execution",{
    "./app-server-stdio":{AppServerStdioTransport},
    "./codex-runner":{isolatedCodexChildEnvironment:e=>e,artifactAwarePrompt:()=>"offline",withWindowsFileEncodingContext:p=>p,SUPPORTED_CODEX_VERSION:"0.146.1"},
    "../chatgpt-web-models":{isChatGptWebModelSlug:()=>false}
  },{setTimeout:timer});
  const runner = new ProcessAppServerCodexRunner({executable:"offline-never-spawned",codexHome:"C:/offline",
    repository:{},postToolRecovery:{markAppServerExecution(){}},expectedExecutableSha256:null,
    env:{CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION:"1"}});
  runner.verifyVersion=async()=>"0.146.1";runner.installApprovalBridge({});
  const run=(verifierImages=[])=>runner.runTurn({missionId:"m",stepId:"s",attemptId:"a",cwd:"C:/offline",model:"offline",verifierImages},()=>{},new AbortController().signal);
  function drain(which="both") {
    if(which!=="stderr" && !outClosed){outClosed=true;if(invalidTail)out.enqueue(encode("not-json\n"));out.close();}
    if(which!=="stdout" && !errClosed){errClosed=true;if(stderrFailure)err.error(new Error("offline stderr failed"));else err.close();}
  }
  return {runner,run,events,messages,delays,eofStarted,drain,exited};
}
for (const valid of [true, false]) test("actual App Server image dispatch hash contract: "+valid,async()=>{
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1cAAAAASUVORK5CYII=","base64");
  const image={url:"data:image/png;base64,"+png.toString("base64"),sha256:valid?require("node:crypto").createHash("sha256").update(png).digest("hex"):"0".repeat(64)};
  const f=fixture(),pending=f.run([image]);await f.eofStarted.promise;f.drain();
  const result=await pending,turns=f.messages.filter(m=>m.method==="turn/start");
  assert.equal(result.executionClosed,true);assert.equal(result.exitCode,valid?0:1);
  assert.equal(turns.length,valid?1:0);
  if(valid){assert.equal(turns[0].params.input[0].type,"text");assert.deepEqual(turns[0].params.input[1],{type:"image",url:image.url,detail:"original"});}
  else assert.match(result.stderr,/byte\/hash contract/);
  assert.equal(f.events.includes("kill"),false);
});
test("semantic close waits beyond old 2s deadline for both real stream EOFs",async()=>{
  const f=fixture(), pending=f.run();await f.eofStarted.promise;
  try{
    await new Promise(r=>setTimeout(r,2100));
    f.drain();const result=await pending;
    assert.equal(result.exitCode,0);assert.equal(result.executionClosed,true);
    assert(f.delays.includes(30000),"semantic path must use the measured bounded drain window");
    assert.equal(f.events.filter(x=>x==="stdin.end").length,1);
    assert.equal(f.events.includes("kill"),false);
    await f.runner.waitForExecutionSettlement();
  }finally{f.drain();await pending;}
});
test("late original drain permits shutdown only, not turn replay or rewriting failure",async()=>{
  const f=fixture({scaled:true}),pending=f.run();await f.eofStarted.promise;
  const result=await pending;assert.equal(result.exitCode,1);assert.equal(result.executionClosed,false);
  const original=f.runner.executionCloseError, transport=f.runner.active.transport, active=f.runner.active;
  assert(original);
  try{
    await assert.rejects(f.run(),/active|unconfirmed/);
    f.drain();await tick();await f.runner.waitForExecutionSettlement();
    await f.runner.waitForExecutionSettlement();
    assert.strictEqual(f.runner.active,active,"failed execution stays quarantined");
    assert.strictEqual(f.runner.executionCloseError,original,"failure is never rewritten");
    assert.strictEqual((await capture(transport.stop())).error,original,"failed stop remains failed");
    assert.equal(result.executionClosed,false);
    await assert.rejects(f.run(),/active|unconfirmed/);
    assert.equal(f.events.filter(x=>x==="spawn").length,1);
    assert.equal(f.events.filter(x=>x==="turn/start").length,1);
    assert.equal(f.events.filter(x=>x==="stdin.end").length,1);
    assert.equal(f.events.includes("kill"),false);
  }finally{f.drain();}
});
for(const partial of ["stdout","stderr"]) test("exit and "+partial+" EOF alone cannot settle semantic shutdown",async()=>{
  const f=fixture({scaled:true}),pending=f.run();await f.eofStarted.promise;
  const result=await pending,original=f.runner.executionCloseError;
  try{
    f.drain(partial);assert.strictEqual((await capture(f.runner.waitForExecutionSettlement())).error,original);
    await assert.rejects(f.run(),/active|unconfirmed/);assert.equal(result.executionClosed,false);
    assert.equal(f.events.filter(x=>x==="stdin.end").length,1);
  }finally{f.drain();}
});
for(const options of [{exitCode:7},{stdinFailure:true},{stderrFailure:true},{invalidTail:true}]) {
  test("drain cannot hide close/protocol failure "+JSON.stringify(options),async()=>{
    const f=fixture({...options,scaled:true}),pending=f.run();await f.eofStarted.promise;f.drain();
    const result=await pending,original=f.runner.executionCloseError;
    assert.equal(result.exitCode,1);assert.equal(result.executionClosed,false);assert(original);
    assert.strictEqual((await capture(f.runner.waitForExecutionSettlement())).error,original);
    await assert.rejects(f.run(),/active|unconfirmed/);
    assert.equal(f.events.filter(x=>x==="stdin.end").length,1);assert.equal(f.events.includes("kill"),false);
  });
}

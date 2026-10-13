"use strict";
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const ts=require('../node_modules/typescript/lib/typescript.js');
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
function fixture(mode='drain'){
 const release=deferred(), stopped=deferred(), calls=[],sent=[],controller=new AbortController();let pending,step=0;
 class Transport{
  running=false;boundedStderr='';start(){this.running=true;} async send(m){sent.push(m);if(mode==='unknown-identity'&&m.method==='turn/start')controller.abort();}
  async receive(){switch(++step){case 1:return{id:1,result:{userAgent:'offline/0.146.1'}};case 2:return{id:2,result:{thread:{id:'t'}}};case 3:if(mode==='unknown-identity')throw new Error('offline EOF before turn identity');return{method:'turn/started',params:{threadId:'t',turn:{id:'u'}}};case 4:return{id:3,result:{}};default:return new Promise((_,reject)=>pending=reject);}}
  async stop(){this.running=false;pending?.(new Error('offline EOF'));stopped.resolve();}
  async closeInputAndWaitForExit(){this.running=false;}
 }
 const ports={'node:crypto':require('node:crypto'),'node:path':path,'./app-server-stdio':{AppServerStdioTransport:Transport},
  './codex-runner':{artifactAwarePrompt:o=>o.prompt,isolatedCodexChildEnvironment:e=>e,resolveCodexExecutable:()=>'',PINNED_CODEX_SHA256:'offline',SUPPORTED_CODEX_VERSION:'0.146.1'},
  '../chatgpt-web-models':{codexModelIdForChatGptWebRoute:x=>x,isChatGptWebCodexModelAlias:()=>false,isChatGptWebModelSlug:()=>false}};
 const filename=path.resolve(__dirname,'../src/workbench/app-server-execution.ts'),module={exports:{}};
 const code=ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 vm.runInNewContext(code,{module,exports:module.exports,process:{env:{}},Buffer,Error,Promise,AbortController,Date,setTimeout,clearTimeout,
  require:n=>{assert(Object.hasOwn(ports,n),'unexpected dependency '+n);return ports[n];}},{filename});
 const runner=new module.exports.ProcessAppServerCodexRunner({executable:'offline',codexHome:'offline',expectedExecutableSha256:null,repository:{},postToolRecovery:{markAppServerExecution(){}},env:{},browserStopTimeoutMs:mode==='timeout'?5:2000,
  browserProvider:{appServerArguments:()=>[],cancelTurnAndWait(thread,turn){calls.push({thread,turn});return mode==='reject'?Promise.reject(new Error('offline cleanup failed')):release.promise;}}});
 runner.verifyVersion=async()=> '0.146.1';runner.installApprovalBridge({});
 return{runner,release,stopped,calls,sent,options:{conversationId:'c',missionId:'m',stepId:'s',attemptId:'a',cwd:'offline',prompt:'offline'},controller};
}
test('ordinary controller Stop waits for matching browser drain, not only CLI EOF',async()=>{
 const f=fixture();let complete=false;
 const run=f.runner.runTurn(f.options,e=>{if(e.type==='turn.started')f.controller.abort();},f.controller.signal).then(r=>{complete=true;return r;});
 try{await f.stopped.promise;await new Promise(setImmediate);assert.deepEqual(f.calls,[{thread:'t',turn:'u'}]);assert.equal(complete,false);assert(f.runner.active);
  await assert.rejects(f.runner.runTurn(f.options,()=>{},new AbortController().signal),/active or unconfirmed/);
  f.release.resolve();const r=await run;assert.equal(r.cancelled,true);assert.equal(r.executionClosed,true);assert.equal(r.exitCode,0);assert.equal(f.runner.active,null);
  assert.equal(f.sent.filter(m=>m.method==='turn/interrupt').length,1);
 }finally{f.release.resolve();await run;}
});
test('Stop before turn/start does not guess or cancel another browser turn',async()=>{
 const f=fixture();const r=await f.runner.runTurn(f.options,e=>{if(e.type==='thread.started')f.controller.abort();},f.controller.signal);
 assert.equal(r.cancelled,true);assert.equal(r.executionClosed,true);assert.equal(f.calls.length,0);
 assert.equal(f.sent.filter(m=>m.method==='turn/start').length,0);
});
test('Stop after turn/start with unknown identity retains failure instead of guessing a browser turn',async()=>{
 const f=fixture('unknown-identity');const r=await f.runner.runTurn(f.options,()=>{},f.controller.signal);
 assert.equal(r.cancelled,true);assert.equal(r.executionClosed,false);assert.equal(r.exitCode,1);assert.equal(f.calls.length,0);
 assert.equal(f.sent.filter(m=>m.method==='turn/start').length,1);assert(f.runner.active);
 await assert.rejects(f.runner.waitForExecutionSettlement(),e=>e===f.runner.executionCloseError);
 await assert.rejects(f.runner.runTurn(f.options,()=>{},new AbortController().signal),/active or unconfirmed/);
});
for(const mode of ['reject','timeout'])test('browser '+mode+' retains execution authority and rejects replay',async()=>{
 const f=fixture(mode);try{const r=await f.runner.runTurn(f.options,e=>{if(e.type==='turn.started')f.controller.abort();},f.controller.signal);
  assert.equal(f.calls.length,1);assert.equal(r.exitCode,1);assert.equal(r.executionClosed,false);assert(f.runner.active);
  await assert.rejects(f.runner.runTurn(f.options,()=>{},new AbortController().signal),/active or unconfirmed/);
  if(mode==='reject')await assert.rejects(f.runner.waitForExecutionSettlement(),e=>e===f.runner.executionCloseError);
  else {f.release.resolve();await f.runner.waitForExecutionSettlement();assert(f.runner.active,'late drain permits shutdown, not replay');}
 }finally{f.release.resolve();}
});

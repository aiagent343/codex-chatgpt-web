"use strict";
// In-memory child/timer ports only: no real subprocess, registry or termination.
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm"),{EventEmitter}=require("node:events");
const ts=require("../node_modules/typescript/lib/typescript.js");
const source=path.resolve(__dirname,"../src/workbench/known-folders.ts");
async function fixture(policy,platform="win32"){
 const spawned=[],kills=[];let timer;
 const command=new EventEmitter();Object.assign(command,{pid:444,exitCode:null,signalCode:null,stdout:new EventEmitter(),stderr:new EventEmitter(),kill(signal){kills.push(signal);return true;}});
 const spawn=(name,args)=>{
  spawned.push({name,args});
  if(spawned.length===1)return command;
  const helper=new EventEmitter();queueMicrotask(()=>helper.emit("exit",0));return helper;
 };
 const context=vm.createContext({Buffer,TextDecoder,Date,Error,Map,Promise,process:{platform,env:policy===undefined?{}:{CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION:policy}},
  setTimeout(callback){timer=callback;return {unref(){}};},clearTimeout(){}});
 const compiled=ts.transpileModule(fs.readFileSync(source,"utf8"),{fileName:source,reportDiagnostics:true,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}});
 assert.equal(compiled.diagnostics.filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
 const module=new vm.SourceTextModule(compiled.outputText,{context,identifier:source});
 await module.link(spec=>{
  const values=spec==="node:child_process"?{spawn}:spec==="node:path"?{win32:path.win32}:null;
  assert(values,"Unexpected import "+spec);
  return new vm.SyntheticModule(Object.keys(values),function(){for(const [k,v]of Object.entries(values))this.setExport(k,v);},{context});
 });
 await module.evaluate();
 let settled=false;
 const operation=module.namespace.runBoundedWindowsCommand("reg.exe",["query","fixture"],1);
 operation.then(()=>settled=true,()=>settled=true);
 return {module,command,spawned,kills,operation,settled:()=>settled,timeout:async()=>{timer();for(let i=0;i<8;i++)await Promise.resolve();},
  close:async()=>{command.exitCode=0;command.emit("close",0,null);return await operation;}};
}
for(const platform of ["win32","linux"])for(const policy of ["1","invalid"])test("timeout preserves original close and refuses kill for "+platform+" policy "+policy,async()=>{
 const f=await fixture(policy,platform);
 try{
  f.command.stdout.emit("data",Buffer.from("partial"));
  await f.timeout();
  assert.equal(f.settled(),false,"Timeout cannot invent a close result");
  assert.equal(f.spawned.length,1,"No taskkill helper");
  assert.equal(f.kills.length,0,"No direct signal fallback");
  f.command.emit("exit",0,null);await Promise.resolve();
  assert.equal(f.settled(),false,"exit without drain is not close");
  f.command.stdout.emit("data",Buffer.from("-tail"));
 }finally{await f.close();}
 const result=await f.operation;
 assert.equal(result.timedOut,true);assert.equal(result.status,0);assert.equal(result.signal,null);assert.equal(result.stdout,"partial-tail");
});
test("explicit zero retains legacy termination route only in memory",async()=>{
 const f=await fixture("0");
 try{await f.timeout();assert.equal(f.spawned[1]?.name,"taskkill.exe");assert.equal(f.kills.length,1);assert.equal(f.settled(),false);}
 finally{await f.close();}
});
test("normal exit under disabled policy keeps output and does not time out",async()=>{
 const f=await fixture("1");f.command.stdout.emit("data",Buffer.from("complete"));const result=await f.close();
 assert.equal(result.stdout,"complete");assert.equal(result.timedOut,false);assert.equal(f.spawned.length,1);assert.equal(f.kills.length,0);
});
test("timeout diagnostics do not claim a terminated process",async()=>{
 const f=await fixture("1");await f.close();
 const resolver=new f.module.namespace.WindowsKnownFolderResolver({platform:"win32",env:{},runCommand:async()=>({stdout:"",stderr:"",status:0,signal:null,timedOut:true})});
 let failure;try{await resolver.resolve("Desktop");}catch(error){failure=error;}
 assert(failure);assert.match(failure.lastError,/timed out/);assert.doesNotMatch(failure.lastError,/was terminated/);
});

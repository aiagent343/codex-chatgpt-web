"use strict";
// Actual installer and integrity modules; tiny inert payloads in an explicit test root.
// Fault injection is confined to the old-backup cleanup boundary. No app/service launch.
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const parent=process.env.CODEX_RUNTIME_CLEANUP_FIXTURE_ROOT;
assert(parent&&path.isAbsolute(parent),"an explicit isolated fixture directory is required");
fs.mkdirSync(parent,{recursive:true});
const actualRename=require("../electron/atomic-file.cjs").renameAtomicFile;
function fixture(kind) {
 const root=fs.mkdtempSync(path.join(parent,"case-"));
 const source=path.join(root,"resources","runtime"),coreHome=path.join(root,"core");
 const inside=p=>{p=path.resolve(p);assert(p.startsWith(path.resolve(root)+path.sep));return p;};
 const put=(p,s)=>{inside(p);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,s);};
 const manifest={schemaVersion:1,appVersion:"2.0.3",platform:process.platform,arch:process.arch,buildId:"1".repeat(64),bundleId:"2".repeat(64)};
 for(const [name,content] of Object.entries({"manifest.json":JSON.stringify(manifest),
  ["runtime/"+(process.platform==="win32"?"bun.exe":"bun")]:"inert-executable","app/cli.js":"old-cli","app/browser-helper.cjs":"inert-helper",
  "app/workbench/index.html":"index","app/workbench/app.js":"page","app/workbench/styles.css":"style","app/workbench/tool-view.js":"tool",
  "app/workbench/mission-state.js":"mission","app/workbench/approval-state.js":"approval","THIRD_PARTY_NOTICES.txt":"inert-license"}))put(path.join(source,name),content);
 if(process.platform!=="win32")fs.chmodSync(path.join(source,"runtime/bun"),0o755);
 const warnings=[],cleanupCalls=[];let previous,armed=false;
 const io=new Proxy(fs,{get(target,key){
  if(key==="rmSync")return (p,options)=>{
   inside(p);
   if(armed&&p.includes(".previous-")){
    previous=p;cleanupCalls.push({p,options});
    if(kind==="tamper-on-cleanup")put(path.join(coreHome,"versions",`2.0.3-${process.platform}-${process.arch}`,"app/cli.js"),"bad-cli");
    if(kind==="retry-recovers"){
     if(options.maxRetries===3&&options.retryDelay===100)return fs.rmSync(p,options);
    } else if(kind==="success")return fs.rmSync(p,options);
    const code=kind==="unexpected-error"?"EIO":kind==="permission-error"?"EACCES":kind==="eperm"?"EPERM":"ENOTEMPTY";
    throw Object.assign(new Error("injected "+code+" after cutover"),{code});
   }
   return fs.rmSync(p,options);
  };
  return target[key];
 }});
 const module={exports:{}},filename=path.join(__dirname,"../electron/runtime-install.cjs");
 const localRequire=request=>{
  if(request==="node:fs")return io;
  if(request==="./atomic-file.cjs")return {renameAtomicFile(from,to){
   inside(from);inside(to);actualRename(from,to);
   if(armed&&kind==="tamper-after-cutover"&&from.includes(".tmp-"))put(path.join(to,"app/cli.js"),"bad-cli");
  }};
  if(request.startsWith("./"))return require("../electron/"+request.slice(2));
  return require(request);
 };
 vm.runInThisContext("(function(require,module,exports){"+fs.readFileSync(filename,"utf8")+"\n})",{filename})(localRequire,module,module.exports);
 const input={app:{isPackaged:true,getVersion:()=> "2.0.3"},coreHome,resourcesPath:path.dirname(source),onCleanupWarning:d=>warnings.push(d)};
 const installed=module.exports.ensurePackagedRuntime(input);
 put(path.join(source,"manifest.json"),JSON.stringify({...manifest,buildId:"3".repeat(64)}));put(path.join(source,"app/cli.js"),"new-cli");
 armed=true;
 return {root,input,installed,warnings,cleanupCalls,previous:()=>previous,invoke:()=>module.exports.ensurePackagedRuntime(input),
  passive:()=>module.exports.ensurePackagedRuntime({...input,allowMaterialization:false}),cli:()=>fs.readFileSync(path.join(installed,"app/cli.js"),"utf8")};
}
for(const kind of ["success","retry-recovers","enotempty","eperm"])test("committed runtime cleanup: "+kind,t=>{
 const f=fixture(kind);t.diagnostic(JSON.stringify({kind,fixtureRoot:f.root}));
 assert.equal(f.invoke(),f.installed);assert.equal(f.cli(),"new-cli");assert.equal(f.cleanupCalls.length,1);
 assert.equal(f.cleanupCalls[0].options.maxRetries,3);assert.equal(f.cleanupCalls[0].options.retryDelay,100);
 const deferred=["enotempty","eperm"].includes(kind);
 assert.equal(f.warnings.length,deferred?1:0);
 if(deferred){assert.equal(f.warnings[0].code,"runtime_backup_cleanup_deferred");assert.equal(f.warnings[0].path,f.previous());assert(fs.existsSync(f.previous()));}
 else assert(!fs.existsSync(f.previous()));
 const before=f.cleanupCalls.length;assert.equal(f.passive(),f.installed);assert.equal(f.cleanupCalls.length,before,"passive admission never retries backup cleanup");
});
for(const kind of ["unexpected-error","permission-error"])test("unknown cleanup failure remains explicit: "+kind,()=>{
 const f=fixture(kind);assert.throws(()=>f.invoke(),e=>e.code===(kind==="unexpected-error"?"EIO":"EACCES"));
 assert.equal(f.warnings.length,0);assert.equal(f.cli(),"new-cli");assert(fs.existsSync(f.previous()));
});
test("post-cutover payload divergence restores old runtime before backup cleanup",()=>{
 const f=fixture("tamper-after-cutover");assert.throws(()=>f.invoke(),e=>e.code==="installed_payload_mismatch");
 assert.equal(f.cli(),"old-cli");assert.equal(f.cleanupCalls.length,0);assert.equal(f.warnings.length,0);
});
test("cleanup failure cannot hide a concurrently diverged live payload",()=>{
 const f=fixture("tamper-on-cleanup");assert.throws(()=>f.invoke(),e=>e.code==="installed_payload_mismatch");
 assert.equal(f.warnings.length,0);assert(fs.existsSync(f.previous()));
});


"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {reconcileUnusedRuntime}=require("../electron/abandoned-runtime.cjs");
const {RuntimeSupervisor}=require("../electron/runtime-supervisor.cjs");

// Tests selection of the existing ordinary branch, not proof of real process exit.
// Never use absence of a descriptor alone to conclude that a real runtime is safe.
function fixture(active) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"ordinary-clean-exit-history-"));
  const coreHome=path.join(root,"core"),userData=path.join(root,"launcher"),workbenchRoot=path.join(root,"workbench");
  const codexHome=path.join(coreHome,"codex-cli"),runtime=path.join(coreHome,"runtime");
  for(const dir of [runtime,userData,workbenchRoot,codexHome])fs.mkdirSync(dir,{recursive:true});
  const records={
    "launcher-supervisor.json":{version:1,ownerPid:10000001,daemonPid:10000002,tunnelPid:null,status:"ready",updatedAt:"2026-10-03T00:00:00Z"},
    "launcher-browser.json":{version:1,kind:"codex-web-gpt-launcher",pid:10000001,browserMode:"ELECTRON_EMBEDDED",surfaceId:"fixture",createdAt:"2026-10-03T00:00:00Z",endpoint:"http://127.0.0.1:28743"},
  };
  // Retained historical evidence is intentionally not an active ownership file.
  for(const [name,value]of Object.entries(records))fs.writeFileSync(path.join(runtime,name+".unconfirmed-fixture"),JSON.stringify(value));
  if(active)fs.writeFileSync(path.join(runtime,active),active==="invalid"?"{":JSON.stringify(records[active]));
  const calls=[],options={
    app:{hasSingleInstanceLock:()=>true,getPath:()=>path.join(root,"package","fixture.exe")},
    coreHome,userData,workbenchRoot,codexHome,browserMode:"ELECTRON_EMBEDDED",workbenchPort:28742,
    config:{mode:"browser-only",host:"127.0.0.1",port:28741},platform:"win32",
    env:{CODEX_CHATGPT_WEB_HOME:coreHome,CODEX_WEB_GPT_LAUNCHER_DATA_DIR:userData,
      CODEX_WEB_GPT_WORKBENCH_HOME:workbenchRoot,CODEX_WEB_GPT_CODEX_HOME:codexHome},
    scan:async()=>{calls.push("scan");},reserve:async()=>{calls.push("reserve");return async()=>{calls.push("release");};},
    storage:()=>{calls.push("storage");throw new Error("original-storage-refusal-preserved");},
  };
  fs.writeFileSync(path.join(coreHome,"config.json"),JSON.stringify(options.config));
  const snapshot=()=>Object.fromEntries(fs.readdirSync(runtime).sort().map(n=>[n,fs.readFileSync(path.join(runtime,n),"utf8")]));
  const before=snapshot();
  return {root,runtime,options,calls,snapshot,before,close(){
    const resolved=path.resolve(root);
    assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));
    assert(path.basename(resolved).startsWith("ordinary-clean-exit-history-"));
    fs.rmSync(resolved,{recursive:true});
  }};
}

test("ordinary post-clean-exit branch leaves historical unknown evidence untouched and does not invoke abandoned recovery",async()=>{
  const f=fixture();try{
    assert.deepEqual(await reconcileUnusedRuntime(f.options),{recovered:false});
    assert.deepEqual(f.calls,[]);assert.deepEqual(f.snapshot(),f.before);
    const supervisor={statePath:path.join(f.runtime,"launcher-supervisor.json"),
      readState:RuntimeSupervisor.prototype.readState,proxyHealthPayload:()=>{throw new Error("No stale owner means no stale-runtime control");}};
    assert.equal(supervisor.readState(),null);
    assert.equal(await RuntimeSupervisor.prototype.stopStaleOwnedRuntime.call(supervisor,f.options.config),false);
    assert.deepEqual(f.snapshot(),f.before);
  }finally{f.close();}
});

for(const active of ["launcher-supervisor.json","launcher-browser.json"])
test("active "+active+" still invokes original storage refusal and preserves all evidence",async()=>{
  const f=fixture(active);try{
    await assert.rejects(reconcileUnusedRuntime(f.options),/original-storage-refusal-preserved/);
    assert.deepEqual(f.calls,["scan","reserve","storage","release"]);
    assert.deepEqual(f.snapshot(),f.before);
  }finally{f.close();}
});

test("invalid active ownership cannot be confused with retained historical evidence",async()=>{
  const f=fixture();try{
    const active=path.join(f.runtime,"launcher-supervisor.json");fs.writeFileSync(active,"{");
    const before=f.snapshot();
    await assert.rejects(reconcileUnusedRuntime(f.options),SyntaxError);
    assert.deepEqual(f.calls,[]);assert.deepEqual(f.snapshot(),before);
  }finally{f.close();}
});

"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {app,BrowserWindow,session,webContents}=require("electron");
const repo=path.resolve(__dirname,"../.."),outDir=process.argv[2];
assert(outDir&&path.isAbsolute(outDir),"Explicit isolated output required");
const save=(n,v)=>fs.writeFileSync(path.join(outDir,n),JSON.stringify(v,null,2)+"\n",{flag:"wx"});
const hash=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").toUpperCase();
const result={startedAt:new Date().toISOString(),scope:"Local synthetic DOM of observed turn markers; actual Launcher count/submission methods and Provider shared selector; no full Worker/model/UI",cases:[],errors:[],networkRequests:0};
let win,finished=false;
for(const n of ["userData","sessionData","crashDumps","temp"]){const dir=path.join(outDir,"data",n);fs.mkdirSync(dir,{recursive:true});app.setPath(n,dir);}
app.commandLine.appendSwitch("disable-background-networking");
function guard(s){s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const allow=d.url==="about:blank";if(!allow)result.networkRequests++;cb({cancel:!allow});});}
app.on("session-created",guard);
app.on("window-all-closed",()=>{});
app.on("quit",(_e,code)=>save("native-quit.json",{at:new Date().toISOString(),exitCode:code}));
async function finish(error){
 if(finished)return;finished=true;clearTimeout(watchdog);
 if(error)result.errors.push(String(error.stack||error));
 try{if(win&&!win.isDestroyed()){const closed=new Promise(r=>win.once("closed",r));win.close();await closed;}
 result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingWebContents=webContents.getAllWebContents().length;
 assert.equal(result.remainingWindows,0);assert.equal(result.remainingWebContents,0);}catch(e){result.errors.push(e.message);}
 result.completedAt=new Date().toISOString();result.passed=result.cases.filter(c=>c.passed).length;
 result.status=result.errors.length||result.cases.some(c=>!c.passed)?"FAIL":"PASS";save("native-result.json",result);app.quit();
}
const watchdog=setTimeout(()=>void finish(new Error("LOCAL_FIXTURE_25_SECOND_BOUND")),25000);
process.on("uncaughtException",e=>void finish(e));process.on("unhandledRejection",e=>void finish(e));
app.whenReady().then(async()=>{
 assert.equal(process.versions.electron,"41.7.1");guard(session.defaultSession);
 const hostFile=path.join(repo,"launcher/electron/browser-host.cjs"),sessionFile=path.join(repo,"src/chatgpt-session.ts"),workerFile=path.join(repo,"src/adapters/chatgpt-web/browser-worker.ts");
 result.sourceSha256={host:hash(hostFile),session:hash(sessionFile),worker:hash(workerFile)};
 const {BrowserHost}=require(hostFile),ts=require(path.join(repo,"node_modules/typescript/lib/typescript.js"));
 const transpiled=ts.transpileModule(fs.readFileSync(sessionFile,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 assert.equal(/require\s*\(/.test(transpiled),false);const ex={};new Function("exports",transpiled)(ex);
 const selector=ex.CHATGPT_USER_TURN_SELECTOR;
 assert.equal(typeof selector,"string");
 result.providerSelectorConsumers=(fs.readFileSync(workerFile,"utf8").match(/page\.locator\(CHATGPT_USER_TURN_SELECTOR\)/g)||[]).length;
 win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:"local-user-turn-regression",sandbox:true,contextIsolation:true,nodeIntegration:false}});
 win.webContents.setWindowOpenHandler(()=>({action:"deny"}));win.webContents.on("will-navigate",e=>e.preventDefault());await win.loadURL("about:blank");
 const host={view:{webContents:win.webContents},evaluateBrowserPage:expression=>win.webContents.executeJavaScript(expression)};
 const bubble='<div data-user-message-bubble><div dir="auto">synthetic user</div></div>';
 const unit='<div data-chatgpt-search-message-ids>'+bubble+'</div>';
 const group='<div data-turn-key><div data-content-search-turn-key>'+unit+'</div></div>';
 const conversation=html=>'<main><div data-chatgpt-conversation-selection-target>'+html+'</div></main>';
 const legacy='<article data-testid="conversation-turn-0" data-turn="user">synthetic user</article>';
 const cases=[
  ["legacy-direct",legacy,1,0,true],
  ["legacy-nested",'<article data-testid="conversation-turn-0"><div data-message-author-role="user">synthetic user</div></article>',1,0,true],
  ["observed-modern-group",conversation(group),1,0,true],
  ["modern-assistant-only",conversation('<div data-turn-key><div data-chatgpt-search-message-ids><div data-chatgpt-selection-message-id><div data-markdown-text-style>synthetic assistant</div></div></div></div>'),0,0,false],
  ["bubble-outside-conversation",'<main>'+group+'</main>',0,0,false],
  ["bubble-without-turn-owner",conversation(unit),0,0,false],
  ["bubble-without-message-unit",conversation('<div data-turn-key>'+bubble+'</div>'),0,0,false],
  ["two-modern-turns",conversation(group+group),2,1,true],
  ["dual-generation-markers-one-turn",conversation('<div data-turn-key data-testid="conversation-turn-0" data-turn="user">'+unit+'</div>'),1,0,true],
  ["legacy-ancestor-no-double-count",'<main><article data-testid="conversation-turn-0" data-turn="user"><div data-chatgpt-conversation-selection-target>'+group+'</div></article></main>',1,0,true],
  ["preexisting-modern-not-new",conversation(group),1,1,false],
  ["legacy-plus-new-modern",legacy+conversation(group),2,1,true],
  ["text-only-no-message-marker",conversation('<div data-turn-key>synthetic user</div>'),0,0,false],
 ];
 for(const [name,html,expectedCount,beforeCount,expectedAccepted]of cases){
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(html));
  const launcherCount=await BrowserHost.prototype.userTurnCount.call(host);
  const submission=await BrowserHost.prototype.readSmokeSubmissionState.call(host,beforeCount);
  const providerCount=await win.webContents.executeJavaScript("document.querySelectorAll("+JSON.stringify(selector)+").length");
  result.cases.push({name,expectedCount,beforeCount,expectedAccepted,launcherCount,submission,providerCount,
    passed:launcherCount===expectedCount&&submission.userTurnCount===expectedCount&&submission.accepted===expectedAccepted&&providerCount===expectedCount});
 }
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);

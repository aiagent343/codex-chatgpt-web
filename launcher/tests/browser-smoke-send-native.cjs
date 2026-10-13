"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {app,BrowserWindow,session,webContents}=require("electron");
const repo=path.resolve(__dirname,"../.."),outDir=process.argv[2];
assert(outDir&&path.isAbsolute(outDir),"Explicit isolated output required");
const save=(n,v)=>fs.writeFileSync(path.join(outDir,n),JSON.stringify(v,null,2)+"\n",{flag:"wx"});
const hash=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").toUpperCase();
const result={startedAt:new Date().toISOString(),scope:"Local synthetic DOM, actual Launcher methods and Provider selector only; no live Worker/model/UI",cases:[],errors:[],networkRequests:0};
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
 const selector=ex.CHATGPT_SEND_BUTTON_SELECTOR||'[data-testid="send-button"]';
 result.providerSelectorWiringCount=(fs.readFileSync(workerFile,"utf8").match(/\.locator\(CHATGPT_SEND_BUTTON_SELECTOR\)\.filter\(\{ visible: true \}\)/g)||[]).length;
 win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:"local-send-button-regression",sandbox:true,contextIsolation:true,nodeIntegration:false}});
 win.webContents.setWindowOpenHandler(()=>({action:"deny"}));win.webContents.on("will-navigate",e=>e.preventDefault());await win.loadURL("about:blank");
 const host={evaluateBrowserPage:expression=>win.webContents.executeJavaScript(expression)};
 const composer='<textarea id="prompt-textarea">synthetic only</textarea>';
 const cases=[
  ["chinese-accessible-name",'<button aria-label="发送">↑</button>',true],
  ["legacy-testid",'<button data-testid="send-button">↑</button>',true],
  ["english-send-prompt",'<button aria-label="Send prompt">↑</button>',true],
  ["disabled",'<button aria-label="发送" disabled>↑</button>',false],
  ["aria-disabled",'<button aria-label="发送" aria-disabled="true">↑</button>',false],
  ["hidden-only",'<button aria-label="发送" style="display:none">↑</button>',false],
  ["hidden-plus-visible",'<button data-testid="send-button" style="display:none">x</button><button aria-label="发送">↑</button>',true],
  ["ambiguous",'<button data-testid="send-button">1</button><button aria-label="发送">2</button>',false],
  ["unrelated-label",'<button aria-label="发送反馈">反馈</button>',false],
  ["outside-form",'<button aria-label="Stop">stop</button>',false,'<button data-testid="send-button" aria-label="发送">outside</button>'],
  ["dual-markers-one-node",'<button data-testid="send-button" aria-label="发送">↑</button>',true],
 ];
 for(const [name,buttons,expected,extra=""]of cases){
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify('<form>'+composer+buttons+'</form>'+extra));
  const ready=await BrowserHost.prototype.readSmokeSendButton.call(host);
  const focused=await BrowserHost.prototype.focusSmokeSendButton.call(host);
  const provider=await win.webContents.executeJavaScript("(()=>{const f=document.querySelector('textarea').closest('form');const v=[...f.querySelectorAll("+JSON.stringify(selector)+")].filter(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'});return v.length===1&&!v[0].disabled&&v[0].getAttribute('aria-disabled')!=='true'})()");
  result.cases.push({name,expected,ready,focused,provider,passed:ready.ready===expected&&focused===expected&&provider===expected});
 }
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);


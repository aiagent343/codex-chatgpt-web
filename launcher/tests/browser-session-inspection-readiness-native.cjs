"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {app,BrowserWindow,session,webContents}=require("electron");
const repo=path.resolve(__dirname,"../.."),outDir=process.argv[2];
assert(outDir&&path.isAbsolute(outDir));
const caseFilter=process.argv[4];
const save=(n,v)=>fs.writeFileSync(path.join(outDir,n),JSON.stringify(v,null,2)+"\n",{flag:"wx"});
const result={startedAt:new Date().toISOString(),scope:"Actual Chromium DOM + actual BrowserHost.runSessionInspection/probeAuthentication. Virtual URL/load wrapper over local about:blank fixtures, no live ChatGPT/auth/Provider.",cases:[],errors:[],networkRequests:0};
let win,finished=false;
for(const n of ["userData","sessionData","crashDumps","temp"]){const p=path.join(outDir,"data",n);fs.mkdirSync(p,{recursive:true});app.setPath(n,p);}
app.commandLine.appendSwitch("disable-background-networking");
function guard(s){s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const allow=d.url==="about:blank";if(!allow)result.networkRequests++;cb({cancel:!allow});});}
app.on("session-created",guard);app.on("window-all-closed",()=>{});
app.on("quit",(_e,code)=>save("native-quit.json",{at:new Date().toISOString(),exitCode:code}));
async function finish(error){if(finished)return;finished=true;clearTimeout(watchdog);if(error)result.errors.push(String(error.stack||error));
try{if(win&&!win.isDestroyed()){const closed=new Promise(r=>win.once("closed",r));win.close();await closed;}result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingWebContents=webContents.getAllWebContents().length;assert.equal(result.remainingWindows,0);assert.equal(result.remainingWebContents,0);}catch(e){result.errors.push(e.message);}
result.completedAt=new Date().toISOString();result.passed=result.cases.filter(c=>c.passed).length;result.status=result.errors.length||result.cases.some(c=>!c.passed)?"FAIL":"PASS";save("native-result.json",result);app.quit();}
const watchdog=setTimeout(()=>void finish(new Error("LOCAL_FIXTURE_45_SECOND_BOUND")),45000);
process.on("uncaughtException",e=>void finish(e));process.on("unhandledRejection",e=>void finish(e));
app.whenReady().then(async()=>{
assert.equal(process.versions.electron,"41.7.1");guard(session.defaultSession);
const hostFile=process.argv[3]||path.join(repo,"launcher/electron/browser-host.cjs");assert(path.isAbsolute(hostFile));result.hostSha256=crypto.createHash("sha256").update(fs.readFileSync(hostFile)).digest("hex").toUpperCase();
const {BrowserHost}=require(hostFile);win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:"local-session-inspection-regression",sandbox:true,contextIsolation:true,nodeIntegration:false}});
win.webContents.setWindowOpenHandler(()=>({action:"deny"}));win.webContents.on("will-navigate",e=>e.preventDefault());await win.loadURL("about:blank");
const composer='<form data-chatgpt-composer><div data-composer-markdown contenteditable="true" role="textbox" style="width:400px;height:60px">LOCAL FIXTURE</div></form>';
const temporary="https://chatgpt.com/?temporary-chat=true";
for(const spec of [
{name:"hydrated-existing-page",html:composer,expect:"success",nav:0},
{name:"document-complete-before-composer-after-navigation",html:"<main>Loading fixture</main>",delay:700,initial:"https://chatgpt.com/",expect:"success",nav:1},
{name:"late-composer-same-document",html:"<main>Loading fixture</main>",delay:300,expect:"success",nav:0},
{name:"explicit-signed-out-entry",html:'<button data-testid="login-button">Log in</button>',expect:"signed-out",nav:0},
{name:"legacy-signed-out-entry",html:'<button data-testid="login-button">Log in</button>',expect:"signed-out",manualAuthSafeMode:false,nav:0},
{name:"empty-complete-page-is-not-signout-or-ready",html:"<main>Loading fixture</main>",expect:"timeout",nav:0},
{name:"hydrated-page-probe-settles-after-deadline",html:composer,probeDelay:8100,expect:"timeout",nav:0},
{name:"confirmation-revoked-while-hydrating",html:"<main>Loading fixture</main>",delay:700,revoke:true,expect:"revoked",nav:0},
{name:"destroyed-host-while-hydrating",html:"<main>Loading fixture</main>",delay:700,destroy:true,expect:"destroyed",nav:0},
]){
if(caseFilter&&!spec.name.includes(caseFilter))continue;
await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(spec.html));
let url=spec.initial||temporary,navs=0,probes=0,revocation;
const fixture=Object.assign(Object.create(BrowserHost.prototype),{turnTabs:new Map(),destroyed:false,manualAuthSafeMode:spec.manualAuthSafeMode!==false,state:{authState:"AUTH_READY",authenticated:true},manualOperation:"session inspection",authView:null,logger:{info(){}},setState(p){Object.assign(this.state,p);},snapshot(){return {...this.state};}});
const schedule=async()=>{if(spec.delay)await win.webContents.executeJavaScript("globalThis.fixtureTimer=setTimeout(()=>{document.body.innerHTML="+JSON.stringify(composer)+"},"+spec.delay+"); void 0");};
fixture.view={webContents:{getURL:()=>url,isDestroyed:()=>false,loadURL:async next=>{navs++;url=next;await schedule();},executeJavaScript:async(expr,...rest)=>{probes++;if(spec.probeDelay)await new Promise(resolve=>setTimeout(resolve,spec.probeDelay));return win.webContents.executeJavaScript(expr,...rest);}}};
if(!spec.initial)await schedule();
if(spec.revoke||spec.destroy)revocation=setTimeout(()=>{if(spec.revoke)fixture.state.authState="MANUAL_AUTH_REQUIRED";else fixture.destroyed=true;},100);
const start=Date.now();let value,error=null;try{value=await fixture.runSessionInspection(false);}catch(e){error=e.message;}finally{clearTimeout(revocation);}
const elapsedMs=Date.now()-start;
const signedOutRejected=fixture.state.status==="signed-out"&&fixture.state.authenticated===false&&(fixture.manualAuthSafeMode?fixture.state.authState==="MANUAL_AUTH_REQUIRED"&&/authentication must be confirmed/.test(error||""):/not authenticated/.test(error||""));
const checks={expectedOutcome:spec.expect==="success"?value?.authenticated===true:spec.expect==="signed-out"?signedOutRejected:spec.expect==="timeout"?/not ready.*8 seconds/.test(error||""):spec.expect==="revoked"?/authentication must be confirmed/.test(error||""):/not available/.test(error||""),navigationCount:navs===spec.nav,delayedProbe:spec.expect==="success"&&spec.delay?probes>=2:true,timeoutBound:spec.expect==="timeout"?elapsedMs>=7900&&elapsedMs<11000:true,failClosed:spec.expect==="success"||!value,loadingNotSignout:spec.expect!=="timeout"||Boolean(spec.probeDelay)||fixture.state.status==="loading",lateReadyNotAdmitted:!spec.probeDelay||(fixture.state.authenticated===true&&!value),explicitLoginFast:spec.expect!=="signed-out"||elapsedMs<1000};
result.cases.push({name:spec.name,checks,passed:Object.values(checks).every(Boolean),probes,navs,elapsedMs,error,state:{authenticated:fixture.state.authenticated,status:fixture.state.status,authState:fixture.state.authState}});
await win.webContents.executeJavaScript("clearTimeout(globalThis.fixtureTimer);document.body.innerHTML='';");
}
assert(result.cases.length>0,"case filter must select a fixture");assert.equal(result.networkRequests,0);await finish();
}).catch(finish);

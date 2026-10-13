"use strict";
// Actual recovery/inspection/probe methods + Chromium DOM + normal native close.
// Navigation's URL is a wrapper over local about:blank, never a live ChatGPT page.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {EventEmitter}=require("node:events");
const {app,BrowserWindow,session,webContents}=require("electron");
const out=process.argv[2];assert(out&&path.isAbsolute(out));
const save=(n,v)=>fs.writeFileSync(path.join(out,n),JSON.stringify(v,null,2)+"\n",{flag:"wx"});
const hostFile=process.argv[3]||path.resolve(__dirname,"../electron/browser-host.cjs");assert(path.isAbsolute(hostFile));
const result={startedAt:new Date().toISOString(),scope:"Actual BrowserHost recoverBrowserSession/runSessionInspection/probeAuthentication and Chromium DOM. Virtual URL/navigation wrappers over local about:blank, normal BrowserWindow closure. Not live recovery or business qualification.",cases:[],errors:[],networkAttempts:0,hostSha256:crypto.createHash("sha256").update(fs.readFileSync(hostFile)).digest("hex")};
for(const name of ["userData","sessionData","crashDumps","temp"]){const dir=path.join(out,"data",name);fs.mkdirSync(dir,{recursive:true});app.setPath(name,dir);}
app.commandLine.appendSwitch("disable-background-networking");
function guard(s){s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const allowed=d.url==="about:blank";if(!allowed)result.networkAttempts++;cb({cancel:!allowed});});}
app.on("session-created",guard);app.on("window-all-closed",()=>{});
app.on("quit",(_e,code)=>save("native-quit.json",{at:new Date().toISOString(),exitCode:code}));
let finished=false;
async function closeWindow(win){if(win.isDestroyed())return;await new Promise(resolve=>{win.once("closed",resolve);win.close();});}
async function finish(error){if(finished)return;finished=true;clearTimeout(watchdog);if(error)result.errors.push(String(error.stack||error));
try{for(const win of BrowserWindow.getAllWindows())await closeWindow(win);result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingWebContents=webContents.getAllWebContents().length;assert.equal(result.remainingWindows,0);assert.equal(result.remainingWebContents,0);}catch(e){result.errors.push(e.message);}
result.completedAt=new Date().toISOString();result.status=result.errors.length||result.cases.some(c=>!c.passed)?"FAIL":"PASS";save("native-result.json",result);app.quit();}
const watchdog=setTimeout(()=>void finish(new Error("LOCAL_PHASE_FIXTURE_45_SECOND_BOUND")),45000);
process.on("uncaughtException",e=>void finish(e));process.on("unhandledRejection",e=>void finish(e));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const composer='<form data-chatgpt-composer><div id="prompt-textarea" data-composer-markdown contenteditable="true" role="textbox" style="width:400px;height:60px"></div></form>';
app.whenReady().then(async()=>{
assert.equal(process.versions.electron,"41.7.1");guard(session.defaultSession);
const {BrowserHost}=require(hostFile);
for(const spec of [
 {name:"slow-navigation-ready-composer",navMs:900,expect:"ready"},
 {name:"fast-navigation-delayed-composer",navMs:0,hydrationMs:700,expect:"ready"},
 {name:"loaded-but-no-composer",navMs:0,unready:true,expect:"timeout"},
 {name:"manual-confirmation-revoked-after-navigation",navMs:0,unready:true,revoke:true,expect:"revoked"},
]){
 const events=[],windows=[],effects={creates:0,navigations:0,nativeCloses:0};let host,revokeTimer;
 const makeView=async()=>{
  const win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:"local-session-phase-regression",sandbox:true,contextIsolation:true,nodeIntegration:false}});windows.push(win);
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));win.webContents.on("will-navigate",e=>e.preventDefault());await win.loadURL("about:blank");
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(composer));
  const real=win.webContents,contents=new EventEmitter();
  Object.assign(contents,{id:real.id,session:{},isDestroyed:()=>real.isDestroyed(),getURL:()=>"https://chatgpt.com/?temporary-chat=true",
   executeJavaScript:(...args)=>real.executeJavaScript(...args),
   close(){effects.nativeCloses++;win.close();},
   async loadURL(){effects.navigations++;await sleep(spec.navMs);
    const html=spec.hydrationMs||spec.unready?"<main>Local loading fixture</main>":composer;
    await real.executeJavaScript("document.body.innerHTML="+JSON.stringify(html));
    if(spec.hydrationMs)await real.executeJavaScript("setTimeout(()=>{document.body.innerHTML="+JSON.stringify(composer)+"},"+spec.hydrationMs+");void 0");
    if(spec.revoke)revokeTimer=setTimeout(()=>{host.state.authState="MANUAL_AUTH_REQUIRED";},100);
   }});
  real.once("destroyed",()=>contents.emit("destroyed"));return {webContents:contents};
 };
 const previous=await makeView(),replacement=await makeView();
 host=Object.assign(Object.create(BrowserHost.prototype),{view:previous,turnTabs:new Map(),manualOperation:null,destroyed:false,manualAuthSafeMode:true,state:{authenticated:true,authState:"AUTH_READY"},sessionRecoveryNavigationDelaysMs:[0],
  window:{contentView:{removeChildView(){}}},activateHomeSurface(){},createHomeBrowserInstance(){effects.creates++;this.view=replacement;return replacement;},
  setState(p){Object.assign(this.state,p);},snapshot(){return {...this.state};},syncViewVisibility(){},publishState(){},writeDescriptor(){},
  logger:{info(event,detail){events.push({event,detail});},warn(){},error(){}}});
 const start=Date.now();let value,error;
 try{value=await host.recoverBrowserSession("native-phase-fixture",1,1,"model_response_failure");}catch(e){error=e.message;}finally{clearTimeout(revokeTimer);}
 const elapsedMs=Date.now()-start,timings=events.filter(e=>e.event==="browser.session_recovery_probe_timing"),navs=events.filter(e=>e.event==="browser.session_recovery_navigation_completed"),t=timings[0]?.detail;
 const checks={oneProbe:timings.length===1&&navs.length===1&&effects.creates===1&&effects.navigations===1,phase:t?.stage===(spec.expect==="ready"?"validated":"inspection"),expectedOutcome:spec.expect==="ready"?value?.instance_reset===true:spec.expect==="timeout"?/not ready after 8 seconds/.test(error||""):/authentication must be confirmed/.test(error||""),
  readyOrRollback:spec.expect==="ready"?host.view===replacement&&previous.webContents.isDestroyed():host.view===previous&&replacement.webContents.isDestroyed()&&host.turnAdmissionReadyAt===0,
  navigationSeparated:!spec.navMs||(t?.navigationElapsedMs>=850&&t?.inspectionElapsedMs<1500),hydrationSeparated:!spec.hydrationMs||(t?.inspectionElapsedMs>=600&&t?.inspectionElapsedMs<4500),
  timeoutObserved:spec.expect!=="timeout"||(t?.inspectionElapsedMs>=7900&&t?.inspectionElapsedMs<11000&&t?.pageLoading===true&&t?.authenticated===false),
  revocationObserved:!spec.revoke||(t?.manualAuthConfirmed===false&&t?.outcome==="failed"),noExtraClose:effects.nativeCloses===1};
 result.cases.push({name:spec.name,passed:Object.values(checks).every(Boolean),checks,elapsedMs,error:error??null,timing:t,effects});
 for(const win of windows)await closeWindow(win);
}
assert.equal(result.networkAttempts,0);await finish();
}).catch(finish);

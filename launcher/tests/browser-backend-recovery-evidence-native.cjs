'use strict';
// Real Electron webRequest metadata and production recovery logic, entirely loopback.
// Virtual URL mapping and a stub readiness helper are fixtures, NOT proof of ChatGPT login.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {app,BrowserWindow,session,webContents}=require('electron'),{EventEmitter}=require('node:events');
const out=process.argv[2];assert(out&&path.isAbsolute(out));
const save=(n,v)=>fs.writeFileSync(path.join(out,n),JSON.stringify(v,null,2)+'\n',{flag:'wx'});
for(const n of ['userData','sessionData','crashDumps','temp']){const p=path.join(out,'data',n);fs.mkdirSync(p,{recursive:true});app.setPath(n,p);}
app.commandLine.appendSwitch('disable-background-networking');
let win,server,origin,host,finished=false,healthy=false;
const result={at:new Date().toISOString(),scope:'loopback-only native event fixture; stub helper; not live authentication',requests:[],events:[],helpers:0,externalRequests:0};
app.on('window-all-closed',()=>{});app.on('quit',(_e,code)=>save('native-quit.json',{at:new Date().toISOString(),code}));
async function finish(error){
 if(finished)return;finished=true;clearTimeout(watchdog);if(host)host.destroyed=true;
 if(error)result.error=String(error.stack||error);
 if(host){result.state={...host.state};const r=host.authBackendRecovery;result.recovery=r?{eligible:r.eligible,attempted:r.attempted,generation:r.generation,pending:[...r.pending],requests:[...r.requests]}:null;}
 try{if(win&&!win.isDestroyed()){const p=new Promise(r=>win.once('closed',r));win.close();await p;}if(server)await new Promise(r=>server.close(r));
 result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingContents=webContents.getAllWebContents().length;
 assert.equal(result.remainingWindows,0);assert.equal(result.remainingContents,0);}catch(e){result.cleanupError=e.message;}
 result.status=result.error||result.cleanupError?'FAIL':'PASS';save('native-result.json',result);app.quit();
}
const watchdog=setTimeout(()=>void finish(Error('LOCAL_FIXTURE_25_SECOND_BOUND')),25000);
process.on('uncaughtException',e=>void finish(e));process.on('unhandledRejection',e=>void finish(e));
app.whenReady().then(async()=>{
 assert.equal(process.versions.electron,'41.7.1');
 server=http.createServer((req,res)=>{result.requests.push(req.url);res.setHeader('Cache-Control','no-store');
  if(req.url==='/'){res.setHeader('Content-Type','text/html');res.end('<form data-chatgpt-composer><div data-composer-markdown contenteditable="true" role="textbox" style="width:300px;height:50px"></div></form>');return;}
  res.setHeader('Content-Type','application/json');if(!healthy){res.statusCode=403;res.setHeader('cf-mitigated','challenge');}res.end('{}');
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;
 const s=session.fromPartition('local-backend-recovery-fixture');s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);
 const guard=(d,cb)=>{const allowed=d.url==='about:blank'||d.url.startsWith(origin+'/');if(!allowed)result.externalRequests++;cb({cancel:!allowed});};s.webRequest.onBeforeRequest(guard);
 win=new BrowserWindow({show:false,webPreferences:{session:s,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));await win.loadURL(origin+'/');
 const hostFile=path.resolve(__dirname,'../electron/browser-host.cjs');result.sourceSha256=crypto.createHash('sha256').update(fs.readFileSync(hostFile)).digest('hex');
 const {BrowserHost,TEMPORARY_CHAT_URL}=require(hostFile);
 const mapped=d=>({...d,url:d.url.replace(origin,'https://chatgpt.com')});
 const contents=Object.assign(new EventEmitter(),{id:win.webContents.id,isDestroyed:()=>win.webContents.isDestroyed(),getURL:()=>TEMPORARY_CHAT_URL,getTitle:()=> 'fixture',isLoading:()=>false,setWindowOpenHandler(){},
  executeJavaScript:(...args)=>win.webContents.executeJavaScript(...args),session:{webRequest:{
   onBeforeRequest:(_filter,listener)=>s.webRequest.onBeforeRequest((d,cb)=>{if(!d.url.startsWith(origin+'/backend-api/'))return guard(d,cb);listener(mapped(d),r=>{assert.deepEqual(r,{});cb(r);});}),
   onCompleted:(_filter,listener)=>s.webRequest.onCompleted({urls:[origin+'/backend-api/*']},d=>{result.events.push({id:d.id,method:d.method,statusCode:d.statusCode,fromCache:d.fromCache,error:d.error,responseHeaders:d.responseHeaders,owned:d.webContentsId===contents.id});listener(mapped(d));}),
  }}});
 host=Object.assign(Object.create(BrowserHost.prototype),{manualAuthSafeMode:true,view:{webContents:contents},turnTabs:new Map(),primaryNavigationRevision:1,postAuthAttachCount:0,
  state:{authenticated:false,authState:'AUTH_READINESS_CHECK'},authReadinessAbortController:new AbortController(),
  logger:{info(){},warn(){},error(){}},setState(p){Object.assign(this.state,p);},snapshot(){return {...this.state};},markOwnedSurface:async()=>{},writeDescriptor(){},removeDescriptor(){},
  verifyManualAuthReadinessWithBrowserHelper:async()=>{result.helpers++;return {url:TEMPORARY_CHAT_URL,composerReady:true,modelSelectorReady:true};}});
 host.bindChatGptBackendRecovery();
 const fetchPage=async p=>{await win.webContents.executeJavaScript('fetch('+JSON.stringify(p)+').then(r=>r.text())');await new Promise(r=>setTimeout(r,100));};
 await fetchPage('/backend-api/gizmos/test');await fetchPage('/backend-api/spaces/v2');assert.equal(host.state.authState,'AUTH_CHALLENGE_REQUIRED');
 healthy=true;await fetchPage('/backend-api/other');assert.equal(result.helpers,0);
 await fetchPage('/backend-api/gizmos/test');assert.equal(result.helpers,0);
 await fetchPage('/backend-api/spaces/v2');assert.equal(result.helpers,1);assert.equal(host.state.authState,'AUTH_READY');
 await fetchPage('/backend-api/spaces/v2');assert.equal(result.helpers,1);assert.equal(result.externalRequests,0);
 assert(result.events.every(e=>e.owned&&e.method==='GET'&&e.fromCache===false));result.state=host.state;await finish();
}).catch(finish);

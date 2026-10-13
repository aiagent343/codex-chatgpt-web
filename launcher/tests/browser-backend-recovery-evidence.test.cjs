'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {BrowserHost,TEMPORARY_CHAT_URL}=require('../electron/browser-host.cjs');
const settle=()=>new Promise(setImmediate),URL_A='https://chatgpt.com/backend-api/gizmos/test/conversations?limit=5',URL_B='https://chatgpt.com/backend-api/spaces/v2';
function fixture(t){
 t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
 const calls={reads:0,helpers:0,loads:0,callbacks:0,descriptor:0},events=[],listeners={};
 let page={composer:true,accountEntry:false,challenge:false},url=TEMPORARY_CHAT_URL;
 const contents=Object.assign(new EventEmitter(),{id:42,isDestroyed:()=>false,getURL:()=>url,getTitle:()=> 'ChatGPT',isLoading:()=>false,
  setWindowOpenHandler(){},executeJavaScript:async()=>{calls.reads++;return typeof page==='function'?page():page;},loadURL:async()=>{calls.loads++;},
  session:{webRequest:{onBeforeRequest:(_f,fn)=>listeners.before=fn,onCompleted:(_f,fn)=>listeners.completed=fn}}});
 const host=Object.assign(Object.create(BrowserHost.prototype),{manualAuthSafeMode:true,destroyed:false,view:{webContents:contents},turnTabs:new Map(),
  primaryNavigationRevision:1,postAuthAttachCount:0,state:{authState:'AUTH_READINESS_CHECK',authenticated:false},
  authReadinessAbortController:new AbortController(),removeDescriptor(){},markOwnedSurface:async()=>{},writeDescriptor(){calls.descriptor++;},
  logger:{info:(event,detail)=>events.push({event,detail}),warn:(event,detail)=>events.push({event,detail}),error(){}},
  setState(p){Object.assign(this.state,p);},snapshot(){return {...this.state};},syncViewVisibility(){},
  verifyManualAuthReadinessWithBrowserHelper:async()=>{calls.helpers++;return {url:TEMPORARY_CHAT_URL,composerReady:true,modelSelectorReady:true};},
 });
 host.bindWebContents();host.bindChatGptBackendRecovery();
 const response=(url=URL_A,extra={})=>({id:7,url,method:'GET',resourceType:'xhr',webContentsId:42,statusCode:200,fromCache:false,error:'',responseHeaders:{'content-type':['application/json; charset=utf-8']},...extra});
 const challenge=(url=URL_A,extra={})=>listeners.completed(response(url,{statusCode:403,responseHeaders:{'cf-mitigated':['challenge']},...extra}));
 const success=(url=URL_A,extra={})=>{const d=response(url,extra);listeners.before?.(d,()=>calls.callbacks++);listeners.completed(d);};
 t.after(()=>{host.destroyed=true;t.mock.timers.reset();});
 return {host,contents,calls,events,listeners,response,challenge,success,setPage:p=>page=p,setUrl:u=>url=u};
}
test('a new natural success for every challenged GET allows one bounded check on the same document',async t=>{
 const f=fixture(t);f.challenge();f.challenge(URL_B);f.success();await settle();assert.equal(f.calls.helpers,0);
 f.success(URL_B);await settle();assert.equal(f.calls.helpers,1);assert.equal(f.host.state.authState,'AUTH_READY');
 assert.equal(f.calls.loads,0);assert.equal(f.calls.callbacks,2);assert.equal(f.host.postAuthAttachCount,1);
 f.success();f.success(URL_B);await settle();assert.equal(f.calls.helpers,1);
 assert(f.events.some(x=>x.event==='browser.backend_challenge_recovery_observed'));
});
for(const [name,extra] of [
 ['different URL',{url:URL_B}],['different owner',{webContentsId:13}],['cached response',{fromCache:true}],['cache status',{statusCode:304}],
 ['redirect',{statusCode:302}],['POST',{method:'POST'}],['HTML response',{responseHeaders:{'content-type':['text/html']}}],
 ['mitigated success',{responseHeaders:{'content-type':['application/json'],'cf-mitigated':['challenge']}}],['network error',{error:'net::ERR_FAILED'}],
 ['missing cache evidence',{fromCache:undefined}],['missing network result',{error:undefined}],
])test('cannot resume from '+name,async t=>{
 const f=fixture(t);f.challenge();f.success(URL_A,extra);await settle();assert.equal(f.calls.helpers,0);assert.equal(f.host.state.authState,'AUTH_CHALLENGE_REQUIRED');assert.equal(f.calls.loads,0);
});
test('completion of a request begun before the challenge is not fresh evidence',async t=>{
 const f=fixture(t),d=f.response();f.listeners.before?.(d,()=>{});f.challenge();f.listeners.completed(d);await settle();assert.equal(f.calls.helpers,0);
});
test('Electron net::OK is transport success, not an error',async t=>{
 const f=fixture(t);f.challenge();f.success(URL_A,{error:'net::OK'});await settle();assert.equal(f.calls.helpers,1);assert.equal(f.host.state.authState,'AUTH_READY');
});
test('a second challenge invalidates in-flight success and prevents a late helper blessing',async t=>{
 const f=fixture(t);let release;f.host.verifyManualAuthReadinessWithBrowserHelper=async()=>{f.calls.helpers++;await new Promise(r=>release=r);return {url:TEMPORARY_CHAT_URL,composerReady:true,modelSelectorReady:true};};
 f.challenge();f.success();await settle();assert.equal(f.calls.helpers,1);f.challenge(URL_B);release();await settle();
 assert.equal(f.host.state.authState,'AUTH_CHALLENGE_REQUIRED');assert.equal(f.host.state.authenticated,false);
 f.success();f.success(URL_B);await settle();assert.equal(f.calls.helpers,1,'No repeated check/challenge cycle in this document');
});
test('a new challenge during readback invalidates its late result',async t=>{
 const f=fixture(t);let release;f.setPage(()=>new Promise(r=>release=r));f.challenge();f.success();await settle();assert.equal(f.calls.reads,1);
 f.challenge(URL_B);release({composer:true});await settle();assert.equal(f.calls.helpers,0);assert.equal(f.host.state.authenticated,false);
});
for(const [name,page] of [['sign-out',{composer:true,accountEntry:true}],['visible challenge',{challenge:true,composer:false}],['empty page',{composer:false}]]){
 test(name+' cannot become ready from a backend success',async t=>{
  const f=fixture(t);f.setPage(page);f.challenge();f.success();await settle();if(name==='empty page'){t.mock.timers.tick(120001);await settle();}
  assert.equal(f.calls.helpers,0);assert.equal(f.host.state.authenticated,false);assert.equal(f.calls.loads,0);
 });
}
for(const block of ['active','cleanup','manual','startup','auth-window'])test('evidence does not interrupt '+block,async t=>{
 const f=fixture(t);f.challenge();if(block==='active')f.host.turnTabs.set('busy',{traceId:'busy',status:'running'});
 if(block==='cleanup')f.host.manualOperationFailure=new Error('unknown');if(block==='manual')f.host.manualOperation='busy';
 if(block==='startup')f.host.startupAuthOperation=Promise.resolve();if(block==='auth-window')f.host.authView={};
 f.success();await settle();assert.equal(f.calls.helpers,0);assert.equal(f.calls.reads,0);assert.equal(f.host.state.authState,'AUTH_CHALLENGE_REQUIRED');
});
test('a failed helper is not retried by later success events',async t=>{
 const f=fixture(t);f.host.verifyManualAuthReadinessWithBrowserHelper=async()=>{f.calls.helpers++;throw Error('fixture');};
 f.challenge();f.success();await settle();assert.equal(f.calls.helpers,1);assert.equal(f.host.state.authState,'AUTH_CHECK_FAILED');
 f.success();f.contents.emit('did-finish-load');await settle();assert.equal(f.calls.helpers,1);
});
test('page/readiness/unknown challenges never use backend success as recovery proof',async t=>{
 const f=fixture(t);for(const trigger of ['saved-session-page-check','bounded-readiness-attach','unknown']){
  f.host.enterAuthChallengeRequired({url:URL_A},trigger);f.success();await settle();assert.equal(f.calls.helpers,0);
 }
});
test('a POST challenge is not recovered by a GET',async t=>{
 const f=fixture(t);f.challenge(URL_A,{method:'POST'});f.success();await settle();assert.equal(f.calls.helpers,0);
});
test('navigation invalidates observed requests and recovery evidence',async t=>{
 const f=fixture(t);f.challenge();const d=f.response();f.listeners.before?.(d,()=>{});
 f.contents.emit('did-start-navigation',{},TEMPORARY_CHAT_URL,false,true);f.listeners.completed(d);await settle();assert.equal(f.calls.helpers,0);
});
test('duplicate successes are single flight even while DOM readback is pending',async t=>{
 const f=fixture(t);let release;f.setPage(()=>new Promise(r=>release=r));f.challenge();f.success();f.success();await settle();
 assert.equal(f.calls.reads,1);release({composer:true});await settle();assert.equal(f.calls.helpers,1);
});
test('fresh response evidence waits for actual readiness cleanup then checks only once',async t=>{
 const f=fixture(t);f.host.authReadinessAbortController=null;let release;
 f.host.verifyManualAuthReadinessWithBrowserHelper=async()=>{
  f.calls.helpers++;
  if(f.calls.helpers===1){f.challenge();f.success();await new Promise(r=>release=r);}
  return {url:TEMPORARY_CHAT_URL,composerReady:true,modelSelectorReady:true};
 };
 const old=f.host.confirmManualAuthentication('fixture');await settle();assert.equal(f.calls.helpers,1);
 release();await assert.rejects(old,/AUTOMATION_TRIGGERED_SECURITY_CHALLENGE/);await settle();
 assert.equal(f.calls.helpers,2);assert.equal(f.host.state.authState,'AUTH_READY');assert.equal(f.calls.loads,0);
});
test('unconfirmed cleanup never consumes recovered evidence',async t=>{
 const f=fixture(t);f.host.authReadinessAbortController=null;
 f.host.verifyManualAuthReadinessWithBrowserHelper=async()=>{f.calls.helpers++;f.challenge();f.success();throw Object.assign(Error('cleanup unknown'),{code:'BROWSER_HELPER_CLEANUP_UNCONFIRMED'});};
 await assert.rejects(f.host.confirmManualAuthentication('fixture'),/cleanup unknown/);await settle();
 assert.equal(f.calls.helpers,1);assert(f.host.manualOperationFailure);assert.equal(f.host.state.authenticated,false);
});
for(const url of ['https://chatgpt.com/c/existing','https://auth.openai.com/','https://chatgpt.com.evil.invalid/'])test('no recovery on a conversation, login or foreign page: '+url,async t=>{
 const f=fixture(t);f.setUrl(url);f.challenge();f.success();await settle();assert.equal(f.calls.reads,0);assert.equal(f.calls.helpers,0);
});
test('bounded evidence overflow remains blocked and request callbacks are unmodified',async t=>{
 const f=fixture(t);f.challenge();
 for(let id=1;id<=33;id++)f.listeners.before(f.response(URL_A,{id}),r=>assert.deepEqual(r,{}));
 f.listeners.completed(f.response(URL_A,{id:33}));await settle();assert.equal(f.calls.helpers,0);assert.equal(f.host.state.authState,'AUTH_CHALLENGE_REQUIRED');
});

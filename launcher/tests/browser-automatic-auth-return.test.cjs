const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BrowserHost, TEMPORARY_CHAT_URL } = require('../electron/browser-host.cjs');
const settle=()=>new Promise(setImmediate);
function fixture(t, page={composer:true,accountEntry:false,challenge:false}) {
 t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
 let url=TEMPORARY_CHAT_URL;
 const calls={reads:0,helpers:0,loads:0,clicks:0,clears:0},events=[];
 const contents=new EventEmitter();
 Object.assign(contents,{isDestroyed:()=>false,getURL:()=>url,setWindowOpenHandler(){},
  loadURL:async()=>{calls.loads++;},executeJavaScript:async()=>{calls.reads++;return typeof page==='function'?page():page;}});
 const host=Object.assign(Object.create(BrowserHost.prototype),{
  manualAuthSafeMode:true,destroyed:false,view:{webContents:contents},turnTabs:new Map(),authView:null,
  primaryNavigationRevision:1,manualOperation:null,state:{authState:'MANUAL_AUTH_REQUIRED',authenticated:false},
  logger:{info:(event,detail)=>events.push({event,detail}),warn(){},error(){}},
  setState(p){Object.assign(this.state,p);},snapshot(){return {...this.state};},
  syncViewVisibility(){},applyViewportCss:async()=>{},removeDescriptor(){},markOwnedSurface:async()=>{},
  async confirmManualAuthentication(_name,{isCurrent}={}){
   calls.helpers++;assert(isCurrent());this.setState({authenticated:true,authState:'AUTH_READY'});return this.snapshot();
  },
 });
 host.bindWebContents();
 t.after(()=>{host.destroyed=true;t.mock.timers.reset();});
 return {host,contents,calls,events,setPage:p=>page=p,setUrl:u=>url=u};
}
test('loaded saved login auto-verifies without a completion click',async t=>{
 const f=fixture(t);f.contents.emit('did-finish-load');await settle();
 assert.equal(f.calls.helpers,1);assert.equal(f.host.state.authenticated,true);
 assert.equal(f.calls.loads,0);assert.equal(f.calls.clicks,0);
});
test('duplicate callbacks are single flight and one verification per document',async t=>{
 let release;const f=fixture(t,()=>new Promise(r=>release=r));
 const a=f.host.observeAuthenticationReturnAfterLoad(f.contents),b=f.host.observeAuthenticationReturnAfterLoad(f.contents);
 assert.equal(a,b);await settle();release({composer:true,accountEntry:false});await a;
 await f.host.observeAuthenticationReturnAfterLoad(f.contents);assert.equal(f.calls.reads,1);assert.equal(f.calls.helpers,1);
});
test('late hydration auto-verifies within the same document',async t=>{
 const f=fixture(t,{composer:false,accountEntry:false});const pending=f.host.observeAuthenticationReturnAfterLoad(f.contents);
 await settle();f.setPage({composer:true,accountEntry:false});t.mock.timers.tick(750);await pending;assert.equal(f.calls.helpers,1);
});
for(const [name,page] of [['signed-out',{composer:true,accountEntry:true}],['human-challenge',{composer:false,challenge:true}]]){
 test(name+' is not cleared, clicked or treated as ready',async t=>{
  const f=fixture(t,page);f.host.enterAuthChallengeRequired=()=>f.host.setState({authState:'AUTH_CHALLENGE_REQUIRED',authenticated:false});
  await f.host.observeAuthenticationReturnAfterLoad(f.contents);assert.equal(f.calls.helpers,0);assert.equal(f.calls.loads,0);
  assert.equal(f.host.state.authenticated,false);assert.equal(f.calls.reads,1);
 });
}
for(const url of ['https://accounts.google.com/','https://auth.openai.com/','https://chatgpt.com/c/existing','https://chatgpt.com.evil.invalid/']){
 test('does not inspect credentials/conversation/unowned page: '+url,async t=>{
  const f=fixture(t);f.setUrl(url);await f.host.observeAuthenticationReturnAfterLoad(f.contents);
  assert.equal(f.calls.reads,0);assert.equal(f.calls.helpers,0);
 });
}
for(const block of ['active-turn','cleanup-failed','manual-operation','startup-check']){
 test('busy boundary: '+block,async t=>{
  const f=fixture(t);if(block==='active-turn')f.host.turnTabs.set('busy',{traceId:'busy',status:'running'});
  if(block==='cleanup-failed')f.host.manualOperationFailure=new Error('unknown cleanup');
  if(block==='manual-operation')f.host.manualOperation='busy';
  if(block==='startup-check')f.host.startupAuthOperation=Promise.resolve();
  await f.host.observeAuthenticationReturnAfterLoad(f.contents);assert.equal(f.calls.reads,0);
 });
}
test('navigation invalidates an outstanding DOM read',async t=>{
 let release;const f=fixture(t,()=>new Promise(r=>release=r));const pending=f.host.observeAuthenticationReturnAfterLoad(f.contents);
 await settle();f.contents.emit('did-start-navigation',{},'https://chatgpt.com/',false,true);
 release({composer:true,accountEntry:false});await pending;assert.equal(f.calls.helpers,0);assert.equal(f.host.state.authenticated,false);
});
test('a failed helper is not automatically retried on duplicate notifications',async t=>{
 const f=fixture(t);f.host.confirmManualAuthentication=async()=>{f.calls.helpers++;throw new Error('fixture failure');};
 await f.host.observeAuthenticationReturnAfterLoad(f.contents);await f.host.observeAuthenticationReturnAfterLoad(f.contents);
 assert.equal(f.calls.helpers,1);assert.equal(f.host.state.authenticated,false);
});
test('stale challenge is observed only after a new document navigation',async t=>{
 const f=fixture(t);f.host.state.authState='AUTH_CHALLENGE_REQUIRED';f.host.authChallengeNavigationRevision=1;
 await f.host.observeAuthenticationReturnAfterLoad(f.contents);assert.equal(f.calls.reads,0);
 f.host.primaryNavigationRevision=2;
 await f.host.observeAuthenticationReturnAfterLoad(f.contents);assert.equal(f.calls.helpers,1);
});
test('empty page observation is bounded and never reloads',async t=>{
 const f=fixture(t,{composer:false,accountEntry:false});const p=f.host.observeAuthenticationReturnAfterLoad(f.contents);
 await settle();t.mock.timers.tick(120001);await p;const reads=f.calls.reads;
 await f.host.observeAuthenticationReturnAfterLoad(f.contents);assert.equal(f.calls.reads,reads);assert.equal(f.calls.loads,0);
});
test('a hung renderer read expires and its late result cannot attach a helper',async t=>{
 let release;const f=fixture(t,()=>new Promise(r=>release=r));const p=f.host.observeAuthenticationReturnAfterLoad(f.contents);
 await settle();t.mock.timers.tick(120001);await p;
 release({composer:true,accountEntry:false});await settle();assert.equal(f.calls.helpers,0);
 assert.equal(f.events.at(-1).detail.timedOut,true);
});
test('a challenge arriving during DOM inspection cannot be cleared by its late result',async t=>{
 let release;const f=fixture(t,()=>new Promise(r=>release=r));const p=f.host.observeAuthenticationReturnAfterLoad(f.contents);
 await settle();f.host.enterAuthChallengeRequired({},'fixture');
 release({composer:true,accountEntry:false});await p;
 assert.equal(f.calls.helpers,0);assert.equal(f.host.state.authState,'AUTH_CHALLENGE_REQUIRED');
 assert.equal(f.host.authChallengeNavigationRevision,1);
});
for(const stage of ['mark','helper']){
 test('actual confirmation does not publish a stale result after navigation during '+stage,async t=>{
  const f=fixture(t);let release;const gate=new Promise(r=>release=r);let helperCalls=0;
  Object.assign(f.contents,{getTitle:()=> 'ChatGPT',isLoading:()=>false});
  Object.assign(f.host,{confirmManualAuthentication:BrowserHost.prototype.confirmManualAuthentication,
   markOwnedSurface:()=>stage==='mark'?gate:Promise.resolve(),postAuthAttachCount:0,writeDescriptor(){},
   verifyManualAuthReadinessWithBrowserHelper:async()=>{helperCalls++;if(stage==='helper')await gate;return {url:TEMPORARY_CHAT_URL,composerReady:true,modelSelectorReady:true};},
  });
  const p=f.host.observeAuthenticationReturnAfterLoad(f.contents);await settle();
  f.contents.emit('did-start-navigation',{},TEMPORARY_CHAT_URL,false,true);release();await p;
  assert.equal(f.host.state.authenticated,false);assert.equal(f.host.state.authState,'AUTH_CHECK_FAILED');
  assert.equal(f.host.manualOperation,null);assert.equal(helperCalls,stage==='mark'?0:1);
 });
}

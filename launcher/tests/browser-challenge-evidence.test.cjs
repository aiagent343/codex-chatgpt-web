'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {BrowserHost,TEMPORARY_CHAT_URL}=require('../electron/browser-host.cjs');
function fixture(){
 const calls=[],host=Object.assign(Object.create(BrowserHost.prototype),{
  manualAuthSafeMode:true,state:{authenticated:false,authState:'AUTH_READINESS_CHECK'},
  turnTabs:new Map(),postAuthAttachCount:0,primaryNavigationRevision:3,
  turnAdmissionReadyAt:123,turnAdmissionReadiness:{ready:true},
  view:{webContents:{id:42,isDestroyed:()=>false,getURL:()=>TEMPORARY_CHAT_URL,getTitle:()=> 'ChatGPT',isLoading:()=>false}},
  authReadinessAbortController:{abort:()=>calls.push('abort')},
  removeDescriptor(force){calls.push(['removeDescriptor',force]);},
  logger:{warn:(event,detail)=>calls.push({event,detail}),info(){}},
  setState(patch){Object.assign(this.state,patch);},snapshot(){return {...this.state};},
  writeDescriptor(){calls.push('descriptor');},markOwnedSurface:async()=>{},
 });return {host,calls};
}
for(const [trigger,expected] of [
 ['chatgpt-backend-response','backend_response'],
 ['automatic-login-readback','page_readback'],
 ['saved-session-page-check','page_readback'],
 ['bounded-readiness-attach','readiness_helper'],
 ['unknown-future-trigger','unknown'],
])test(trigger+' retains blocking gate and describes only the observed evidence',async()=>{
 const {host,calls}=fixture();host.enterAuthChallengeRequired({url:TEMPORARY_CHAT_URL},trigger);
 assert.equal(host.state.challengeSource,expected);
 assert.equal(host.state.authState,'AUTH_CHALLENGE_REQUIRED');assert.equal(host.state.authenticated,false);
 assert.equal(host.turnAdmissionReadyAt,0);assert.equal(host.turnAdmissionReadiness,null);
 assert.equal(host.authChallengeNavigationRevision,3);assert.equal(host.authReadinessAbortController,null);
 assert.deepEqual(calls.filter(c=>Array.isArray(c)),[['removeDescriptor',true]]);
 assert.equal(calls.filter(c=>c==='abort').length,1);
 const event=calls.find(c=>c.event==='browser.manual_auth_challenge_required');
 assert.equal(event.detail.challengeSource,expected);assert.equal(event.detail.retryCount,0);
 const count=calls.length;await host.refreshAuthentication();assert.equal(calls.length,count,'No automatic retry or probe on latched challenge');
});
test('readiness catch preserves the original owned backend signal instead of relabelling it as a helper challenge',async()=>{
 const {host,calls}=fixture();host.authReadinessAbortController=null;
 host.verifyManualAuthReadinessWithBrowserHelper=async()=>{
  host.handleChatGptBackendResponse({statusCode:403,webContentsId:42,
   url:'https://chatgpt.com/backend-api/gizmos/example/conversations',responseHeaders:{'cf-mitigated':['challenge']}});
  return {url:TEMPORARY_CHAT_URL,composerReady:true,modelSelectorReady:true};
 };
 await assert.rejects(host.confirmManualAuthentication('test'),/AUTOMATION_TRIGGERED_SECURITY_CHALLENGE/);
 assert.equal(host.state.authState,'AUTH_CHALLENGE_REQUIRED');assert.equal(host.state.authenticated,false);
 assert.equal(host.state.challengeSource,'backend_response');
 assert.equal(host.state.challengeUrl,'https://chatgpt.com/backend-api/gizmos/example/conversations');
 assert.equal(calls.filter(c=>c.event==='browser.manual_auth_challenge_required').length,1);
 assert.equal(host.manualOperation,null);assert.equal(host.postAuthAttachCount,1);
});

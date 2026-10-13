const test=require("node:test"),assert=require("node:assert/strict"),{EventEmitter}=require("node:events");
const {BrowserHost}=require("../electron/browser-host.cjs");
function fixture(){const c=new EventEmitter();Object.assign(c,{isDestroyed:()=>false,getURL:()=>"https://chatgpt.com/?temporary-chat=true",reloadIgnoringCache(){},stop(){},navigationHistory:{}});const states=[];const h=Object.assign(Object.create(BrowserHost.prototype,{activeTraceId:{value:null,writable:true}}),{view:{webContents:c},activeView(){return this.view},activeTraceId:null,manualOperation:null,snapshot:()=>({ready:false}),setState:p=>states.push(p)});return {c,h,states};}
test("refresh ignores old stop, iframe and same-document completion; cleans its listeners",async()=>{const {c,h}=fixture();let resolved=false;c.reloadIgnoringCache=()=>queueMicrotask(()=>{c.emit("did-stop-loading");c.emit("did-start-navigation",{isMainFrame:false,isSameDocument:false});c.emit("did-finish-load");c.emit("did-start-navigation",{isMainFrame:true,isSameDocument:true});c.emit("did-finish-load");});const promise=h.hardRefreshHome(1000).then(()=>resolved=true);await new Promise(r=>setImmediate(r));assert.equal(resolved,false);c.emit("did-start-navigation",{isMainFrame:true,isSameDocument:false});c.emit("did-stop-loading");await promise;assert.equal(resolved,true);for(const e of c.eventNames())assert.equal(c.listenerCount(e),0);});
test("toolbar refresh is once-only while pending and cannot claim authentication",async()=>{const {c,h}=fixture();let calls=0;c.reloadIgnoringCache=()=>calls++;const pending=h.navigate("reload");assert.equal(h.manualOperation,"ChatGPT page refresh");assert.throws(()=>h.navigate("reload"),/locked/);assert.equal(calls,1);c.emit("did-start-navigation",{isMainFrame:true,isSameDocument:false});c.emit("did-finish-load");assert.deepEqual(await pending,{ready:false});assert.equal(h.manualOperation,null);assert.equal(h.state,undefined);});
test("failed refresh rejects without retaining response URL or description",async()=>{const {c,h,states}=fixture();const pending=h.navigate("reload");c.emit("did-fail-load",{},-2,"PRIVATE_RESPONSE","https://invalid.example/private?token=secret",true);await assert.rejects(pending,/network code -2/);assert.equal(JSON.stringify(states).includes("PRIVATE_RESPONSE"),false);assert.equal(JSON.stringify(states).includes("token="),false);assert.equal(h.manualOperation,null);});
test("timeout stays failed even when stop synchronously emits did-stop-loading",async()=>{const {c,h}=fixture();c.stop=()=>c.emit("did-stop-loading");const keepAlive=setTimeout(()=>{},100);try{await assert.rejects(h.hardRefreshHome(5),/did not finish/);}finally{clearTimeout(keepAlive);}});
test("closed view rejects refresh and releases navigation guard",async()=>{const {c,h}=fixture();const p=h.navigate("reload");c.emit("destroyed");await assert.rejects(p,/closed/);assert.equal(h.manualOperation,null);});
test("active turn, existing operation and auth popup never use primary fresh-document refresh",()=>{const {c,h}=fixture();h.activeTraceId="live";assert.throws(()=>h.navigate("reload"),/locked/);h.activeTraceId=null;h.manualOperation="login";assert.throws(()=>h.navigate("reload"),/locked/);h.manualOperation=null;let reload=0;c.reloadIgnoringCache=()=>{throw Error("must not call")};const auth={webContents:{navigationHistory:{},reload:()=>reload++}};h.activeView=()=>auth;h.navigate("reload");assert.equal(reload,1);});

test('network-error reload rechecks the recovered page after releasing the navigation guard',async()=>{
 const {c,h}=fixture();h.manualAuthSafeMode=true;h.state={authState:'AUTH_CHECK_FAILED',authenticated:false};
 c.getURL=()=> 'chrome-error://chromewebdata/';let checks=0;
 h.refreshAuthentication=async(_name,options)=>{checks++;assert.equal(h.manualOperation,null);assert.deepEqual(options,{retryFailed:true});return {authenticated:true,authState:'AUTH_READY'};};
 const pending=h.navigate('reload');assert.equal(checks,0);
 c.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false});c.emit('did-finish-load');
 assert.equal((await pending).authState,'AUTH_READY');assert.equal(checks,1);
});

test('reload cannot auto-confirm a challenge arriving while navigation is pending',async()=>{
 const {c,h}=fixture();h.manualAuthSafeMode=true;h.state={authState:'AUTH_CHECK_FAILED',authenticated:false};
 h.refreshAuthentication=()=>{throw Error('challenge must not be retried');};
 const pending=h.navigate('reload');h.state.authState='AUTH_CHALLENGE_REQUIRED';
 c.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false});c.emit('did-finish-load');
 await pending;assert.equal(h.state.authState,'AUTH_CHALLENGE_REQUIRED');
});


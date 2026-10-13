"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {EventEmitter}=require("node:events");
const SIGNED_OUT="ChatGPT authentication is required: the Temporary Chat page is signed out";
function fixture({closeError, publishError, delayedClose=false, manual=true}={}) {
 const calls={close:0,remove:0,publish:0,write:0,throttle:0};
 const files=new Map(),module={exports:{}};
 const denied=new Proxy({},{get:()=>()=>{throw Error("REAL_SIDE_EFFECT_FORBIDDEN");}});
 const ports={"node:fs":{readFileSync(file){if(!files.has(file))throw Object.assign(Error("missing"),{code:"ENOENT"});return files.get(file);},
  rmSync(file){calls.remove++;files.delete(file);}},
  electron:denied,"./atomic-file.cjs":{writePrivateFileAtomic(file,content){calls.write++;files.set(file,content);}},
  "./browser-helper-verifier.cjs":denied,"./process-tree.cjs":denied,"./cdp-input.cjs":denied,
  "./browser-state.cjs":require("../electron/browser-state.cjs")};
 vm.runInNewContext(fs.readFileSync(process.env.AUTH_REVOCATION_MODULE||path.join(__dirname,"../electron/browser-host.cjs"),"utf8"),{
  module,process:{pid:43125,env:{}},Buffer,URL,Error,AggregateError,Date,setTimeout,clearTimeout,
  require(name){if(Object.hasOwn(ports,name))return ports[name];if(["node:path","node:crypto"].includes(name))return require(name);throw Error("Unknown port "+name);}
 });
 class Contents extends EventEmitter{
  destroyed=false;
  isDestroyed(){return this.destroyed;}
  setBackgroundThrottling(){calls.throttle++;}
  close(){calls.close++;if(closeError)throw closeError;if(!delayedClose)this.finish();}
  finish(){this.destroyed=true;this.emit("destroyed");}
 }
 const host=Object.create(module.exports.BrowserHost.prototype),contents=new Contents();
 const tab={id:"owned-tab",traceId:"signed-out-turn",helperPid:41,status:"running",view:{webContents:contents}};
 Object.assign(host,{manualAuthSafeMode:manual,turnAdmissionReadyAt:Date.now(),turnAdmissionReadiness:null,
  state:{authenticated:true,authState:manual?"AUTH_READY":"LEGACY_AUTH",status:"ready"},
  turnTabs:new Map([[tab.id,tab]]),closedTurnOwners:new Map(),selectedTabId:tab.id,
  surfaceId:"owned-home-surface",descriptorPath:"memory-descriptor",cdpPort:9222,
  logger:{info(){},warn(){},error(){}},window:{contentView:{removeChildView(){}}},
  syncViewVisibility(){},hide(){},snapshot(){return {...this.state};},
  publishState(){calls.publish++;if(publishError)throw publishError;}});
 files.set(host.descriptorPath,JSON.stringify({pid:43125,surfaceId:host.surfaceId}));
 return {host,tab,contents,calls,files,end:(status="failed",message=SIGNED_OUT,pid=41)=>host.endTurn(tab.traceId,pid,status,false,message)};
}
function assertRevoked(f){
 assert.equal(f.host.state.authenticated,false);
 assert.equal(f.host.state.authState,"MANUAL_AUTH_REQUIRED");
 assert.equal(f.host.turnAdmissionReadyAt,0);
 assert.equal(f.files.has(f.host.descriptorPath),false);
}
test("owned signed-out turn revokes shared AUTH_READY, descriptor and next admission",async()=>{
 const f=fixture();await f.end();assertRevoked(f);
 assert.equal(f.host.turnTabs.size,0);assert.equal(f.calls.close,1);
 await assert.rejects(f.host.ensureTurnAdmissionReady(),/must be confirmed/);
 assert.throws(()=>f.host.beginTurn("another",false,42),/must be confirmed/);
 assert.equal(f.host.writeDescriptor(),false);assert.equal(f.files.has(f.host.descriptorPath),false);
});
test("auth is revoked before close settles, repeated end cannot overwrite original evidence",async()=>{
 const f=fixture({delayedClose:true});let settled=false;
 const first=f.end().finally(()=>{settled=true;});await new Promise(setImmediate);
 const second=f.end("completed","late success");
 try{assertRevoked(f);assert.equal(settled,false);assert.equal(f.calls.close,1);assert.equal(f.tab.message,SIGNED_OUT);}
 finally{f.contents.finish();await first;await second;}
 assert.equal(f.host.turnTabs.size,0);assert.equal(f.calls.remove,1);
});
test("close failure retains original tab/error without retaining ready authority",async()=>{
 const error=Error("close unconfirmed"),f=fixture({closeError:error});
 assert.equal(await f.end().catch(e=>e),error);assertRevoked(f);
 assert.equal(await f.end("completed").catch(e=>e),error);
 assert.equal(f.host.turnTabs.get(f.tab.id),f.tab);assert.equal(f.calls.close,1);
});
test("publication failure still revokes descriptor and retains first terminal failure",async()=>{
 const error=Error("publication failed"),f=fixture({publishError:error});
 assert.equal(await f.end().catch(e=>e),error);assertRevoked(f);
 assert.equal(await f.end().catch(e=>e),error);assert.equal(f.host.turnTabs.get(f.tab.id),f.tab);
 assert.equal(f.calls.close,0);assert.equal(f.calls.remove,1);
});
test("unowned or already-closed terminal calls cannot revoke current authentication",async()=>{
 const f=fixture();await assert.rejects(f.end("failed",SIGNED_OUT,42),/ownership mismatch/);
 assert.equal(f.host.state.authenticated,true);assert.equal(f.calls.remove,0);
 f.host.turnTabs.clear();f.host.closedTurnOwners.set(f.tab.traceId,41);await f.end();
 assert.equal(f.host.state.authenticated,true);assert.equal(f.calls.remove,0);
});
test("timeouts, task text mentioning login, aborted and completed turns are not auth failures",async()=>{
 for(const [status,message] of [["failed","ChatGPT response timed out"],["failed","tool failed: sign in to broker"],
  ["failed","ChatGPT authentication could not be verified: no visible composer is present"],
  ["failed","tool output: "+SIGNED_OUT],["completed",SIGNED_OUT],["aborted",SIGNED_OUT]]){
  const f=fixture();await f.end(status,message);assert.equal(f.host.state.authenticated,true,message);
  assert.equal(f.host.state.authState,"AUTH_READY");assert.equal(f.calls.remove,0);assert.equal(f.calls.close,1);
 }
});
test("existing challenge status is not downgraded by a signed-out terminal error",async()=>{
 const f=fixture();f.host.state.authenticated=false;f.host.state.authState="AUTH_CHALLENGE_REQUIRED";
 f.host.state.challengeAt="retained-challenge";await f.end();
 assert.equal(f.host.state.authState,"AUTH_CHALLENGE_REQUIRED");assert.equal(f.host.state.challengeAt,"retained-challenge");
 assert.equal(f.host.turnAdmissionReadyAt,0);assert.equal(f.files.has(f.host.descriptorPath),false);
});
test("another turn is not closed and its later success cannot restore revoked shared auth",async()=>{
 const f=fixture(),other={id:"other",traceId:"other-turn",helperPid:43,status:"running",view:{webContents:new EventEmitter()}};
 Object.assign(other.view.webContents,{isDestroyed:()=>false,setBackgroundThrottling(){},close(){this.isDestroyed=()=>true;this.emit("destroyed");}});
 f.host.turnTabs.set(other.id,other);await f.end();assertRevoked(f);
 assert.equal(f.host.turnTabs.get(other.id),other);assert.equal(other.status,"running");
 await f.host.endTurn(other.traceId,43,"completed",false);assertRevoked(f);
});
test("legacy mode also removes stale authentication without inventing manual mode",async()=>{
 const f=fixture({manual:false});await f.end();
 assert.equal(f.host.state.authenticated,false);assert.equal(f.host.state.authState,"LEGACY_AUTH");
 assert.equal(f.host.turnAdmissionReadyAt,0);
});

"use strict";
// Production page modules -> actual ordinary server upload routes -> actual
// memory SQLite. DOM/XHR/lifecycle/filesystem are explicit offline test ports.
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm"),crypto=require("node:crypto");
const {routeFixture}=require("./attachment-upload-routes.test.cjs");
const webRoot=path.resolve(__dirname,"../src/workbench/web");
class Element{
  constructor(id=""){this.id=id;this.value="";this.textContent="";this.dataset={};this.disabled=false;this.children=[];this.events=new Map();this.style={setProperty(){}};this.scrollHeight=24;
    const classes=new Set();this.classList={add:(...n)=>n.forEach(x=>classes.add(x)),remove:(...n)=>n.forEach(x=>classes.delete(x)),contains:x=>classes.has(x),
      toggle(x,force){const next=force??!classes.has(x);if(next)classes.add(x);else classes.delete(x);return next;}};}
  addEventListener(name,fn){if(!this.events.has(name))this.events.set(name,[]);this.events.get(name).push(fn);}
  fire(name,detail={}){for(const fn of this.events.get(name)||[])fn({preventDefault(){},target:this,...detail});}
  append(...nodes){this.children.push(...nodes);}replaceChildren(...nodes){this.children=nodes;}
  cloneNode(){return new Element(this.id);}closest(){return this;}setAttribute(k,v){this[k]=v;}focus(){}
}
const tick=()=>new Promise(r=>setTimeout(r,5));
async function until(fn,label){for(let i=0;i<200;i++){if(fn())return;await tick();}assert.fail("Did not reach "+label);}
const text=node=>[node.textContent,...node.children.map(text)].join(" ");
async function pageFixture(f,options={}){
  const elements=new Map(),el=id=>{if(!elements.has(id))elements.set(id,new Element(id));return elements.get(id);};
  const requests=[],uploads=[],reservations=[],streams=[],pending=[];
  let releaseReservation,releaseDigest;
  const held=new Promise(r=>{releaseReservation=r;});
  const digestHeld=new Promise(r=>{releaseDigest=r;});
  let digestStarted=false;
  const conversationId=options.conversationId||f.input.conversationId;
  class XHR{
    constructor(){this.events=new Map();this.headers={};this.upload=new Element();}
    open(method,url){this.method=method;this.url=url;}
    setRequestHeader(k,v){this.headers[k]=v;}addEventListener(k,v){this.events.set(k,v);}
    send(form){
      uploads.push(this);this.sent=true;
      const operation=f.request(this.url,{method:this.method,body:form,headers:this.headers}).then(async response=>{
        this.status=response.status;this.responseText=await response.text();
        if(!this.done){this.done=true;this.events.get("load")();}
      }).catch(error=>{if(!this.done){this.done=true;this.events.get("error")();}});
      pending.push(operation);
    }
    abort(){if(!this.done){this.done=true;this.events.get("abort")();}}
  }
  const payload=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"content-type":"application/json"}});
  const fetchPort=async(url,options={})=>{
    const method=options.method||"GET";
    requests.push({url,method,body:options.body});
    if(url==="/api/bootstrap"){
      const response=await f.request(url);
      if(optionsFixture.mode!=="malformed-count")return response;
      const value=await response.json();value.unsettledAttachmentUploadCount="0";return payload(value);
    }
    if(url.startsWith("/api/conversations?"))return payload({conversations:[f.db.getConversation(conversationId)]});
    if(url==="/api/conversations/"+conversationId && method==="GET")return payload({
      conversation:f.db.getConversation(conversationId),messages:[],artifacts:[],approvals:[],attachments:f.service.listPublic(conversationId)});
    if(url.endsWith("/attachment-uploads")&&method==="POST"){
      const declaration=JSON.parse(options.body);reservations.push(declaration);
      const response=await f.request(url,{method,body:options.body,headers:Object.fromEntries(options.headers)});
      if(optionsFixture.mode==="hold")await held;
      if(optionsFixture.mode==="lost")throw new Error("offline reservation response lost after commit");
      if(optionsFixture.mode==="mismatch"){
        const value=await response.json();value.attachment.uploadRequestId=crypto.randomUUID();return payload(value,201);
      }
      return response;
    }
    throw new Error("Unexpected page request "+method+" "+url);
  };
  const optionsFixture=options;
  const context=vm.createContext({document:{getElementById:el,querySelector:s=>{
      assert.equal(s,'meta[name="workbench-csrf"]');return {content:f.csrf};},
      querySelectorAll:s=>{assert.equal(s,".suggestion");return [];},createElement:tag=>new Element(tag)},
    window:{addEventListener(){}},Headers,URLSearchParams,Uint8Array,File,FormData,
    crypto:{randomUUID:()=>crypto.randomUUID(),subtle:{async digest(...args){
      digestStarted=true;if(optionsFixture.mode==="hold-digest")await digestHeld;
      return crypto.webcrypto.subtle.digest(...args);
    }}},XMLHttpRequest:XHR,fetch:fetchPort,
    Option:class extends Element{constructor(t,v){super();this.textContent=t;this.value=v;}},
    setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,
    EventSource:class{constructor(url){this.url=url;this.events=new Map();streams.push(this);}addEventListener(k,v){this.events.set(k,v);}close(){this.closed=true;}}
  });
  const modules=new Map();
  async function load(file){
    if(modules.has(file))return modules.get(file);
    const mod=new vm.SourceTextModule(fs.readFileSync(file,"utf8"),{context,identifier:file});modules.set(file,mod);
    await mod.link(name=>{assert(["./tool-view.js","./mission-state.js","./approval-state.js"].includes(name));return load(path.resolve(webRoot,name));});
    return mod;
  }
  const mod=await load(path.join(webRoot,"app.js"));await mod.evaluate();
  await until(()=>optionsFixture.mode==="malformed-count"?el("health-label").textContent.includes("不可用"):streams.length===1,"page bootstrap");
  return {el,requests,uploads,reservations,releaseReservation,releaseDigest,get digestStarted(){return digestStarted;},
    select(){el("attachment-input").files=[new File([f.input.bytes],f.input.filename,{type:f.input.mimeType})];el("attachment-input").fire("change");},
    async drain(){releaseReservation();releaseDigest();await Promise.all(pending);await tick();}};
}
test("page waits for matching reservation receipt before actual byte route",async()=>{
  const f=await routeFixture();let page;
  try{
    page=await pageFixture(f,{mode:"hold"});page.select();
    await until(()=>page.reservations.length||page.uploads.length,"reservation or premature bytes");
    console.log(JSON.stringify({case:"page-ack-order",reservations:page.reservations.length,bytesBeforeReceipt:page.uploads.length}));
    assert.equal(page.reservations.length,1);assert.equal(page.uploads.length,0);
    assert.equal(f.db.listAttachments(f.input.conversationId)[0].uploadState,"reserved");assert.equal(f.files.size,0);
    page.releaseReservation();
    await until(()=>page.uploads.length===1&&text(page.el("composer-attachments")).includes("就绪"),"stored UI receipt");
    const row=f.db.listAttachments(f.input.conversationId)[0];
    assert.equal(row.uploadState,"stored");assert.equal(row.uploadRequestId,page.reservations[0].uploadRequestId);
    assert.equal(page.uploads[0].headers["x-workbench-upload-request"],row.uploadRequestId);
    assert.equal(f.events.filter(x=>x[0]==="write").length,1);assert.equal(page.el("send-turn").disabled,false);
  }finally{await page?.drain();f.close();}
});
for(const mode of ["lost","mismatch"]){
  test("page retains reservation uncertainty without bytes or retry: "+mode,async()=>{
    const f=await routeFixture();let page;
    try{
      page=await pageFixture(f,{mode});page.select();
      await until(()=>page.el("submission-notice").textContent.includes("未知"),"uncertainty fence");
      assert.equal(page.reservations.length,1);assert.equal(page.uploads.length,0);
      assert.equal(f.db.listAttachments(f.input.conversationId)[0].uploadState,"reserved");
      page.select();page.el("prompt").value="must remain unsent";page.el("composer").fire("submit");await tick();
      assert.equal(page.reservations.length,1);assert.equal(page.uploads.length,0);
      assert(!page.requests.some(x=>x.url.endsWith("/turns")));assert.equal(page.el("send-turn").disabled,true);
      assert.equal(page.el("add-attachment").disabled,true);assert.equal(f.events.length,0);
      console.log(JSON.stringify({case:"page-reservation-"+mode,bytes:0,reservationRows:1,replay:false}));
    }finally{await page?.drain();f.close();}
  });
}
test("page refresh does not promote reserved or writing records to ready",async()=>{
  const f=await routeFixture();let page;
  try{
    const first=f.service.reserve(f.declaration);
    const second=f.service.reserve({...f.declaration,uploadRequestId:crypto.randomUUID()});
    assert(f.db.claimAttachmentUpload(second.id,second.conversationId,second.uploadRequestId,second.uploadFingerprint));
    page=await pageFixture(f);
    const rendered=text(page.el("composer-attachments"));
    console.log(JSON.stringify({case:"page-refresh-unsettled",rendered,sendDisabled:page.el("send-turn").disabled}));
    assert(!rendered.includes("就绪"));assert(rendered.includes("待核对"));
    assert.equal(page.el("send-turn").disabled,true);assert.equal(page.el("add-attachment").disabled,true);
    page.el("prompt").value="must remain unsent";page.el("composer").fire("submit");await tick();
    assert(!page.requests.some(x=>x.url.endsWith("/turns")));assert.equal(f.files.size,0);
    assert.equal(f.db.getAttachment(first.id).uploadState,"reserved");
    assert.equal(f.db.getAttachment(second.id).uploadState,"writing");
  }finally{await page?.drain();f.close();}
});
test("page bootstrap fences unresolved upload in another conversation",async()=>{
  const f=await routeFixture();let page;
  try{
    f.service.reserve(f.declaration);
    const other=f.db.createConversation({cwd:"offline",model:"offline",effort:"offline"});
    page=await pageFixture(f,{conversationId:other.id});
    assert.equal(page.el("composer-attachments").children.length,0);
    assert.equal(page.el("send-turn").disabled,true);assert.equal(page.el("add-attachment").disabled,true);
    page.select();page.el("prompt").value="must remain unsent";page.el("composer").fire("submit");await tick();
    assert.equal(page.reservations.length,0);assert.equal(page.uploads.length,0);
    assert(!page.requests.some(x=>x.url.endsWith("/turns")));assert.equal(f.files.size,0);
    console.log(JSON.stringify({case:"page-bootstrap-other-conversation",globalFence:true,bytes:0,turns:0}));
  }finally{await page?.drain();f.close();}
});

test("resume review: malformed bootstrap count visibly fences controls",async()=>{
  const f=await routeFixture();let page;
  try{
    page=await pageFixture(f,{mode:"malformed-count"});
    console.log(JSON.stringify({case:"malformed-bootstrap-count",addDisabled:page.el("add-attachment").disabled,sendDisabled:page.el("send-turn").disabled}));
    assert.equal(page.el("add-attachment").disabled,true);assert.equal(page.el("send-turn").disabled,true);
    assert(page.el("submission-notice").textContent.includes("未知"));
    page.select();page.el("prompt").value="must remain unsent";page.el("composer").fire("submit");await tick();
    assert.equal(page.reservations.length,0);assert.equal(page.uploads.length,0);
    assert(!page.requests.some(x=>x.url.endsWith("/turns")));assert.equal(f.files.size,0);
  }finally{await page?.drain();f.close();}
});
for(const mode of ["hold-digest","hold"]){
  test("resume review: cancellation retains original phase: "+mode,async()=>{
    const f=await routeFixture();let page;
    try{
      page=await pageFixture(f,{mode});page.select();
      await until(()=>mode==="hold-digest"?page.digestStarted:page.reservations.length===1,"cancellable boundary");
      const card=page.el("composer-attachments").children[0];assert.equal(card.children[1].textContent,"取消");card.children[1].fire("click");
      page.releaseDigest();page.releaseReservation();
      await until(()=>!text(page.el("composer-attachments")).includes("上传 0%"),"cancel settlement projection");
      assert.equal(page.uploads.length,0);assert.equal(f.files.size,0);
      if(mode==="hold-digest"){
        assert.equal(page.reservations.length,0);assert.equal(f.db.listAttachments(f.input.conversationId).length,0);
        assert(text(page.el("composer-attachments")).includes("重试"));
      }else{
        assert.equal(page.reservations.length,1);assert.equal(f.db.listAttachments(f.input.conversationId)[0].uploadState,"reserved");
        assert(page.el("submission-notice").textContent.includes("未知"));assert.equal(page.el("add-attachment").disabled,true);
      }
      console.log(JSON.stringify({case:"cancel-"+mode,reservations:page.reservations.length,bytes:0}));
    }finally{await page?.drain();f.close();}
  });
}

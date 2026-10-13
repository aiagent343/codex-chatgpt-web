"use strict";
// Full production ES modules; all DOM/HTTP/SSE ports below are offline delegates.
// This is a code regression test, not browser acceptance or backend execution proof.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const webRoot = path.resolve(__dirname, "../src/workbench/web");

class Element {
  constructor(id = "") {
    this.id = id; this.value = ""; this.textContent = ""; this.dataset = {};
    this.disabled = false; this.children = []; this.events = new Map();
    this.style = { setProperty() {} }; this.scrollHeight = 24;
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: n => classes.has(n),
      toggle(n, force) {
        const next = force ?? !classes.has(n);
        if (next) classes.add(n); else classes.delete(n);
        return next;
      },
    };
  }
  addEventListener(name, callback) {
    if (!this.events.has(name)) this.events.set(name, []);
    this.events.get(name).push(callback);
  }
  fire(name, detail = {}) {
    for (const callback of this.events.get(name) || []) {
      callback({ preventDefault() {}, target: this, ...detail });
    }
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  cloneNode() { return new Element(this.id); }
  closest() { return this; }
  setAttribute(name, value) { this[name] = value; }
  focus() {}
  scrollIntoView() { this.scrolledIntoView = true; }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate, description) {
  for (let i = 0; i < 80; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail("Offline fixture did not reach " + description);
}


async function loadPage(initialApprovals = [], missionOverride = {}) {
  const elements = new Map(), requests = [], streams = [], windowEvents = new Map(), intervals = [];
  const el = id => { if (!elements.has(id)) elements.set(id, new Element(id)); return elements.get(id); };
  el("mission-details").classList.add("hidden");
  el("mission-control").classList.add("mission-collapsed");
  const mission = { missionId: "current-mission", status: "RUNNING", activity: "ACTIVE",
    currentAction: "正在执行 shell_command", recoveryCount: 0, verificationRound: 0,
    startedAt: "2026-10-01T08:00:00.000Z", details: {checkpointSequence: 1}, acceptance: {requirements: []},
    ...missionOverride };
  const conversation = { id:"current-conversation", title:"Approval visibility fixture", status:"running",
    cwd:"offline", model:"chatgpt-web/medium", updatedAt:"2026-10-01T08:00:00.000Z", mission };
  // The approval list legitimately changes on SSE; the durable Mission/conversation do not.
  const before = JSON.stringify({mission,conversation});
  const response = payload => ({status:200,ok:true,json:async()=>payload});
  const context=vm.createContext({
    document:{getElementById:el,querySelector:selector=>{
      if(selector === ".conversation-menu") return el("conversation-menu");
      assert.equal(selector,'meta[name="workbench-csrf"]');return {content:"offline"};
    },querySelectorAll:()=>[],createElement:tag=>new Element(tag)},
    window:{addEventListener(name, callback){windowEvents.set(name, callback);}},Headers,URLSearchParams,
    Option:class extends Element {},
    setTimeout:()=>1,clearTimeout(){},setInterval:fn=>{intervals.push(fn);return intervals.length;},
    EventSource:class {
      constructor(url){this.url=url;this.events=new Map();streams.push(this);}
      addEventListener(name,callback){this.events.set(name,callback);}
      close(){}
    },
    fetch:async(url,options)=>{
      requests.push({url,method:options.method||"GET"});
      assert.equal(options.method||"GET","GET","view rendering never sends decisions or tasks");
      if(url==="/api/bootstrap")return response({models:[],defaultCwd:"offline",health:{status:"ok"},
        activeConversationId:conversation.id,unsettledAttachmentUploadCount:0});
      if(url.startsWith("/api/conversations?"))return response({conversations:[conversation]});
      if(url==="/api/conversations/"+conversation.id)return response({
        conversation,mission,approvals:initialApprovals,messages:[],artifacts:[],attachments:[]
      });
      throw Error("Unexpected fixture route "+url);
    }
  });
  const modules=new Map();
  async function load(file){
    if(modules.has(file))return modules.get(file);
    const m=new vm.SourceTextModule(fs.readFileSync(file,"utf8"),{context,identifier:file});modules.set(file,m);
    await m.link(specifier=>{assert(["./tool-view.js","./mission-state.js","./approval-state.js"].includes(specifier));return load(path.resolve(webRoot,specifier));});
    return m;
  }
  await(await load(path.join(webRoot,"app.js"))).evaluate();
  await until(()=>streams.length===1,"initial rendering");
  const emit=(name,data)=>streams[0].events.get(name)({data:JSON.stringify(data)});
  return {el,requests,emit,mission,conversation,windowEvents,intervals,unchanged:()=>assert.equal(JSON.stringify({mission,conversation}),before)};
}
const approval=(extra={})=>({id:"approval-current",version:1,conversationId:"current-conversation",missionId:"current-mission",
  status:"REQUESTED",kind:"COMMAND",phase:"TOOL_EXECUTION",command:"synthetic read-only command",responseState:"NONE",...extra});

test("persistent approval attention navigates without granting; ticking preserves controls and draft",async()=>{
  const a=approval({expiresAt:new Date(Date.now()+80_000).toISOString()});
  const p=await loadPage([a]);
  assert.equal(p.el("approval-attention").classList.contains("hidden"),false);
  assert.match(p.el("approval-attention-countdown").textContent,/剩余 1分/);
  const card=p.el("approval-list").children[0];
  p.el("prompt").value="unsent draft";
  p.intervals[0]();
  assert.equal(p.el("approval-list").children[0],card,"timer must not replace focused approval controls");
  p.el("view-approvals").fire("click");
  assert.equal(p.el("approval-panel").scrolledIntoView,true);
  assert.equal(p.el("prompt").value,"unsent draft");
  p.emit("approval",{...a,version:2,status:"RESOLVED",decision:"TIMED_OUT",responseState:"SENT"});
  assert.equal(p.el("approval-attention").classList.contains("hidden"),true);
  assert.match(p.el("approval-list").children[0].children[2].textContent,/不是手动拒绝/);
  assert(p.requests.every(r=>r.method==="GET"));p.unchanged();
});

test("terminal approval SSE corrects the exact historical tool card without output or replay",async()=>{
  const p=await loadPage();
  p.emit("message",{id:"historical-call",seq:1,conversationId:p.conversation.id,eventType:"TOOL_CALL",
    itemId:"old-run:item",content:"synthetic command",metadata:{name:"shell_command",status:"in_progress"},createdAt:new Date().toISOString()});
  p.emit("approval",approval({toolCallMessageId:"historical-call",status:"RESOLVED",decision:"CANCELLED",responseState:"ABANDONED"}));
  const flatten=n=>[n,...n.children.flatMap(flatten)];
  assert.match(flatten(p.el("timeline")).map(n=>n.innerHTML||"").join("\n"),/已停止（审批已取消）/);
  assert(p.requests.every(r=>r.method==="GET"));p.unchanged();
});

for (const live of [false, true]) test(`cancelled ${live ? "SSE" : "initial"} view labels cancellation without failure or resume`,async()=>{
  const cancelled={status:"CANCELLED",activity:"STABLE",currentAction:"任务已取消",
    timeline:[{status:"VERIFYING"},{status:"CANCELLED"}],details:{checkpointSequence:2}};
  const p=await loadPage([],live?{}:cancelled);
  if(live)p.emit("mission",{...p.mission,...cancelled});
  assert.equal(p.el("mission-status").textContent,"已取消");
  assert.equal(p.el("mission-action").textContent,"任务已取消");
  assert.equal(p.el("mission-timeline").textContent,"正在验证 → 已取消");
  assert.equal(p.el("mission-reason").classList.contains("hidden"),true);
  assert.equal(p.el("resume-mission").classList.contains("hidden"),true);
  assert.equal(p.el("pause-mission").classList.contains("hidden"),true);
  assert(p.el("conversation-list").children[0].children.some(c=>c.textContent==="已取消"));
  assert(p.requests.every(r=>r.method==="GET"));p.unchanged();
});

test("cancelled legacy stop notice is translated only for the exact status event",async()=>{
  const p=await loadPage();
  const m={id:"stop-notice",seq:1,conversationId:p.conversation.id,eventType:"SYSTEM_STATUS",
    content:"Turn stopped by user.",metadata:{code:"turn_stopped"},createdAt:"2026-10-05T07:24:46Z"};
  const before=JSON.stringify(m);
  p.emit("message",m);
  const bodies=()=>p.el("timeline").children.flatMap(n=>n.children).map(n=>n.innerHTML||"").join("\n");
  assert.match(bodies(),/本次执行已按你的请求停止。/);
  assert.doesNotMatch(bodies(),/Turn stopped by user/);
  assert.equal(JSON.stringify(m),before,"do not rewrite historical messages");
  p.emit("message",{...m,id:"unrelated",seq:2,metadata:{code:"different"}});
  assert.match(bodies(),/Turn stopped by user/,"unrelated diagnostic text must be preserved");
  assert(p.requests.every(r=>r.method==="GET"));p.unchanged();
});

test("approval panel is outside the collapsible mission details",()=>{
  const html=fs.readFileSync(path.join(webRoot,"index.html"),"utf8"),stack=[];
  for(const token of html.matchAll(/<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi)){
    const tag=token[1].toLowerCase(),text=token[0];
    if(text.startsWith("</")){if(stack.at(-1)?.tag===tag)stack.pop();continue;}
    if(/\bid="approval-panel"/.test(text)){
      assert(!stack.some(x=>x.id==="mission-details"),"pending approval must not be hidden by details");
      assert(stack.some(x=>x.id==="mission-control"));return;
    }
    if(!["meta","link","input","br","hr","img"].includes(tag)&&!text.endsWith("/>"))
      stack.push({tag,id:/\bid="([^"]+)"/.exec(text)?.[1]});
  }
  assert.fail("approval panel missing");
});
test("live declined tool output renders not executed without mutating or retrying the operation",async()=>{
  const p=await loadPage();
  const call={id:"expiry-call",seq:1,conversationId:p.conversation.id,eventType:"TOOL_CALL",itemId:"run:call_web",
    content:"Set-Content './approval-expiry-probe.txt' 'probe'",metadata:{name:"shell_command",status:"in_progress"},createdAt:"2026-10-05T12:22:15.141Z"};
  const output={...call,id:"expiry-output",seq:2,eventType:"TOOL_OUTPUT",content:"",
    metadata:{status:"declined",exitCode:null},createdAt:"2026-10-05T12:37:15.401Z"};
  const before=JSON.stringify([call,output]);
  p.emit("message",call);p.emit("message",output);
  const descendants=node=>[node,...node.children.flatMap(descendants)];
  const nodes=descendants(p.el("timeline"));
  const headers=nodes.filter(n=>n.className==="tool-header").map(n=>n.innerHTML).join("\n");
  assert.match(headers,/未执行（审批未通过）/);assert.doesNotMatch(headers,/已完成/);
  assert(nodes.some(n=>n.className==="tool-card failed"));
  assert(nodes.some(n=>n.textContent==="审批结果"));
  assert.equal(JSON.stringify([call,output]),before,"display never rewrites the persisted result");
  assert(p.requests.every(r=>r.method==="GET"));p.unchanged();
});
test("initial pending approval projects waiting labels without hiding or granting",async()=>{
  const p=await loadPage([approval()]);
  assert.equal(p.el("mission-status").textContent,"等待你的确认");
  assert.match(p.el("mission-action").textContent,/等待.*审批/);
  assert.equal(p.el("conversation-status").textContent,"等待你的确认");
  assert(p.el("conversation-list").children[0].children.some(c=>c.textContent==="等待你的确认"));
  assert.equal(p.el("approval-panel").classList.contains("hidden"),false);
  assert.equal(p.el("mission-details").classList.contains("hidden"),true);
  assert.equal(p.el("send-turn").disabled,true,"waiting does not reopen submission");
  assert.equal(p.el("stop-turn").classList.contains("hidden"),false);
  p.unchanged();
});
test("approval card precedes diagnostic facts and keeps long commands scrollable",()=>{
  const html=fs.readFileSync(path.join(webRoot,"index.html"),"utf8");
  const css=fs.readFileSync(path.join(webRoot,"styles.css"),"utf8");
  assert(html.indexOf('id="approval-panel"')<html.indexOf('id="mission-visible-state"'));
  assert.match(css,/\.approval-panel\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
  assert.match(css,/\.approval-detail\s*\{[^}]*max-height:[^}]*overflow:\s*auto/);
  assert.match(css,/\.mission-primary\s*>\s*div\s*\{[^}]*min-width:\s*0/);
});
test("live approval SSE and resolution update waiting labels without task/input mutations",async()=>{
  const p=await loadPage();assert.equal(p.el("conversation-status").textContent,"运行中");
  p.el("cwd").value="unsaved directory";p.el("prompt").value="unsent draft";
  p.emit("approval",approval());
  assert.equal(p.el("mission-status").textContent,"等待你的确认");
  assert.equal(p.el("conversation-status").textContent,"等待你的确认");
  p.emit("approval",approval({version:2,status:"RESOLVED",decision:"TIMED_OUT",responseState:"SENT"}));
  assert.equal(p.el("mission-status").textContent,"正在运行");
  assert.equal(p.el("conversation-status").textContent,"运行中");
  p.emit("approval",approval()); // stale version must not restore waiting
  assert.equal(p.el("mission-status").textContent,"正在运行");
  assert.equal(p.el("cwd").value,"unsaved directory");assert.equal(p.el("prompt").value,"unsent draft");
  p.unchanged();
});
test("an approval from an older mission cannot label the current mission waiting",async()=>{
  const p=await loadPage([approval({missionId:"historical-mission"})]);
  assert.equal(p.el("mission-status").textContent,"正在运行");
  assert.equal(p.el("conversation-status").textContent,"运行中");
  p.unchanged();
});
test("stale lease keeps recovery warning ahead of a pending approval",async()=>{
  const p=await loadPage([approval()]);
  p.emit("mission",{...p.mission,activity:"STALE",details:{checkpointSequence:2}});
  assert.equal(p.el("mission-status").textContent,"等待恢复");
  assert.equal(p.el("conversation-status").textContent,"已中断");
});

test("console HTML has balanced structure, unique IDs and separate scroll/composer ownership",()=>{
  const html=fs.readFileSync(path.join(webRoot,"index.html"),"utf8"), stack=[], ids=new Set();
  const voids=new Set(["meta","link","input","br","hr","img"]);
  for(const token of html.matchAll(/<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi)){
    const tag=token[1].toLowerCase(),text=token[0];
    if(text.startsWith("</")){assert.equal(stack.pop()?.tag,tag,"balanced closing tag "+tag);continue;}
    const id=/\bid="([^"]+)"/.exec(text)?.[1];
    if(id){assert(!ids.has(id),"duplicate ID "+id);ids.add(id);}
    if(id==="timeline"||id==="mission-control"||id==="maintenance-progress")
      assert(stack.some(x=>x.id==="workspace-scroll"));
    if(id==="composer") assert(!stack.some(x=>x.id==="workspace-scroll"),"input must not overlap the scrolling transcript");
    if(!voids.has(tag)&&!text.endsWith("/>"))stack.push({tag,id});
  }
  assert.equal(stack.length,0);
  for(const id of ["session-settings","workspace-scroll","composer","sidebar-backdrop"])assert(ids.has(id));
});

test("optional panels use normal flow and composer owns its own flex space",()=>{
  const css=fs.readFileSync(path.join(webRoot,"styles.css"),"utf8");
  assert.match(css,/\.workspace\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/);
  assert.match(css,/\.workspace-scroll\s*\{[^}]*flex:\s*1 1 0;[^}]*min-height:\s*0;[^}]*overflow:\s*auto/);
  assert.match(css,/\.composer-wrap\s*\{[^}]*position:\s*relative;[^}]*flex:\s*0 0 auto/);
  assert.doesNotMatch(css,/\.composer-wrap\s*\{[^}]*position:\s*absolute/);
  assert.match(css,/@media \(prefers-reduced-motion: reduce\)/);
});

test("details disclosure preserves approval visibility and unsent input",async()=>{
  const p=await loadPage([approval()]);p.el("prompt").value="private unsent draft";
  p.el("mission-details-toggle").fire("click");
  assert.equal(p.el("mission-details-toggle")["aria-expanded"],"true");
  assert.equal(p.el("mission-details").classList.contains("hidden"),false);
  assert.equal(p.el("mission-control").classList.contains("mission-collapsed"),false);
  assert.equal(p.el("mission-details-toggle").textContent,"收起");
  p.emit("mission",{...p.mission,details:{checkpointSequence:2}});
  assert.equal(p.el("mission-details").classList.contains("hidden"),false,"live updates keep the chosen expanded state");
  p.el("mission-details-toggle").fire("click");
  assert.equal(p.el("mission-details-toggle")["aria-expanded"],"false");
  assert.equal(p.el("mission-details-toggle").textContent,"展开");
  assert.equal(p.el("mission-control").classList.contains("mission-collapsed"),true);
  assert.equal(p.el("mission-details-toggle")["aria-label"],"展开任务详情");
  p.emit("mission",{...p.mission,details:{checkpointSequence:3}});
  assert.equal(p.el("mission-details").classList.contains("hidden"),true,"live updates must not reopen details");
  assert.equal(p.el("approval-panel").classList.contains("hidden"),false);
  assert.equal(p.el("prompt").value,"private unsent draft");
  assert(p.requests.every(r=>r.method==="GET"));p.unchanged();
});

test("sidebar backdrop and Escape close navigation without mutating tasks",async()=>{
  const p=await loadPage();p.el("prompt").value="unsent";
  p.el("open-sidebar").fire("click");
  assert.equal(p.el("open-sidebar")["aria-expanded"],"true");
  p.el("sidebar-backdrop").fire("click");
  assert.equal(p.el("open-sidebar")["aria-expanded"],"false");
  p.el("open-sidebar").fire("click");p.el("conversation-menu").open=true;
  p.windowEvents.get("keydown")({key:"Escape"});
  assert.equal(p.el("open-sidebar")["aria-expanded"],"false");
  assert.equal(p.el("conversation-menu").open,false);
  assert.equal(p.el("prompt").value,"unsent");p.unchanged();
});

test("compact task strip keeps all diagnostic fields in bounded details",()=>{
  const html=fs.readFileSync(path.join(webRoot,"index.html"),"utf8"), stack=[], nested=new Set();
  for(const token of html.matchAll(/<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi)){
    const tag=token[1].toLowerCase(),text=token[0];
    if(text.startsWith("</")){stack.pop();continue;}
    const id=/\bid="([^"]+)"/.exec(text)?.[1];
    if(id&&stack.includes("mission-details"))nested.add(id);
    if(!["meta","link","input","br","hr","img"].includes(tag)&&!text.endsWith("/>"))stack.push(id||tag);
  }
  for(const id of ["mission-reason","mission-elapsed","mission-progress","mission-recoveries","mission-verifications","mission-tool-summary","mission-request","mission-visible-state"])
    assert(nested.has(id),id+" must not consume compact strip space");
  for(const id of ["mission-status","mission-action","mission-details-toggle","pause-mission","resume-mission","approval-panel"])
    assert(!nested.has(id),id+" must remain accessible outside details");
  assert.match(html,/id="mission-control" class="mission-control mission-collapsed hidden"/);
  assert.match(html,/id="mission-details"[^>]*tabindex="0"/);
  const css=fs.readFileSync(path.join(webRoot,"styles.css"),"utf8");
  assert.match(css,/\.mission-details\s*\{[^}]*max-height:\s*min\(40vh, 360px\);[^}]*overflow:\s*auto/);
});

test("new transcript events preserve reading position but follow the visible tail",async()=>{
  const p=await loadPage(), scroller=p.el("workspace-scroll");
  scroller.scrollHeight=1000;scroller.clientHeight=300;scroller.scrollTop=50;
  const message=(id,seq)=>({id,seq,conversationId:p.conversation.id,eventType:"SYSTEM",content:"offline event",createdAt:"2026-10-02T00:00:00.000Z"});
  p.emit("message",message("first",1));
  assert.equal(scroller.scrollTop,50,"incoming events must not pull a reader away");
  scroller.scrollTop=700;
  p.emit("message",message("second",2));
  assert.equal(scroller.scrollTop,1000,"at the bottom, new events remain visible");
  assert(p.requests.every(r=>r.method==="GET"));p.unchanged();
});

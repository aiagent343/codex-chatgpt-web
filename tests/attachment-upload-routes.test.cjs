"use strict";
// Executes the unmodified ordinary server fetch handler, actual attachment service
// and actual WorkbenchDatabase schema/SQL. Bun.serve, lifecycle and filesystem
// boundaries are explicit offline ports: no socket, child, model or real upload.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");
const { fixture: backendFixture } = require("./attachment-upload-reservation.test.cjs");
const root = path.resolve(__dirname, "../src/workbench");
const forbidden = () => { throw new Error("Unadmitted HTTP fixture port"); };
async function routeFixture(options = {}) {
  const f = await backendFixture();
  let handler, listenerCalls = 0;
  const logs = [];
  class Empty {}
  class FixtureWorkbenchError extends Error {
    constructor(message,status,code,details) { super(message); Object.assign(this,{status,code,details}); }
  }
  const managerBinding = options.managerFactory?.(f, logs);
  const WorkbenchError = managerBinding?.WorkbenchError || FixtureWorkbenchError;
  const manager = managerBinding?.manager || { installAttachmentService(service) { assert.equal(service,f.service); },
    activeTurnCount: () => 0, activeConversationId: () => null, autonomousEngineerModeEnabled: () => false };
  const ports = {
    "node:crypto":require("node:crypto"),"node:path":path,"node:os":{homedir:()=>"offline"},
    "node:fs":{existsSync:forbidden,readFileSync(file,encoding) {
      assert.equal(file,path.join(root,"web/index.html"));
      return fs.readFileSync(file,encoding);
    }},
    "./database":{WorkbenchDatabase:f.DatabaseClass,MaintenanceProgressTransitionError:class extends Error {}},
    "./importer":{importCodexHistory:forbidden},
    "./codex-runner":{ProcessCodexRunner:Empty},
    "./app-server-execution":{ProcessAppServerCodexRunner:class {constructor(){forbidden();}},AppServerCatalogAuthenticationError:class extends Error {}},
    "./logging":{redactWorkbenchText:text=>text,WorkbenchLogger:Empty},
    "./manager":{ConversationManager:Empty,WorkbenchError,WORKBENCH_LIMITS:{}},
    "./paths":{isolatedCodexHome:forbidden,WORKBENCH_HOST:"127.0.0.1",WORKBENCH_PORT:17842,workbenchDataDir:forbidden},
    "./types":{MAINTENANCE_RUN_STATUSES:[]},"../version":{VERSION:"offline"},
    "../chatgpt-web-models":{CHATGPT_WEB_MODEL_ROUTES:[]},
    "./artifacts":{ArtifactService:Empty},
    "./mission/journal":{MissionJournalFlusher:Empty},
    "./mission/recovery":{MissionRecoveryCoordinator:class {
      scan(){return {plans:[],skippedLiveLeases:[],journal:{}};}
      activeRecoveryCount(){return 0;}
    }},
    "./runtime/codex-runtime-port":{createAppServerPrimaryRuntimePort:forbidden,
      createExecPrimaryRuntimePort:()=>({capabilities:()=>({executionAuthority:"offline",appServerMode:"offline"})})},
    "./runtime/durable-work-turn":{DurableWorkTurnCoordinator:class {recoverOnStartup(){return {hardBlocked:[]};}}},
    "./mission/repository":{MissionRepository:class {recoveryHealth(){return {};}}},
    "./mission/post-tool-recovery":{installPostToolRecoveryCoordinator(){},phase3RuntimeInstanceId:"offline",PostToolRecoveryCoordinator:Empty},
    "./cwd":{existingAbsoluteDirectory:forbidden,resolveNewConversationCwd:()=>({cwd:"offline"})},
    "./known-folders":{resolveWindowsKnownFolderAsync:async()=>({name:"Desktop",source:"offline"})},
    "./autonomous/controller":{AutonomousModeController:Empty,autonomousEngineerModeEnabled:()=>false},
    "./attachments":{AttachmentError:f.AttachmentError,AttachmentService:f.service.constructor,MAX_ATTACHMENT_BYTES:8*1024*1024},
    "./mission/approval":{ApprovalLifecycleError:class extends Error {},
      ApprovalLifecycleService:class {health(){return {};}},AppServerApprovalBridge:Empty},
  };
  const context = vm.createContext({Error,AggregateError,Date,Buffer,Uint8Array,TextDecoder,AbortController,
    Request,Response,Headers,URL,File,FormData,
    setInterval:()=>({unref(){}}),clearInterval:forbidden,
    process:{env:{},pid:0},Bun:{serve(config){
      listenerCalls++; handler=config.fetch;
      return {port:17842,stop:forbidden}; // Capture only. NO network listener.
    },sleep:forbidden,spawn:forbidden}});
  const file=path.join(root,"server.ts");
  const mod=new vm.SourceTextModule(stripTypeScriptTypes(fs.readFileSync(file,"utf8"),{mode:"transform",sourceUrl:file}),{context,identifier:file});
  await mod.link(async name=>{
    assert(Object.hasOwn(ports,name),"unexpected route import "+name);
    const values=ports[name];
    return new vm.SyntheticModule(Object.keys(values),function(){
      for(const [key,value] of Object.entries(values))this.setExport(key,value);
    },{context});
  });
  await mod.evaluate();
  mod.namespace.launchWorkbench({database:f.db,manager,dataDir:"offline",databasePath:":memory:",
    assetDir:path.join(root,"web"),homeDirectory:"offline",defaultCwd:"offline",
    runner:{},artifactService:{},attachmentService:f.service,logger:{write(...entry){logs.push(entry);}}});
  assert.equal(listenerCalls,1);
  const origin="http://127.0.0.1:17842";
  const page=await handler(new Request(origin,{headers:{host:"127.0.0.1:17842"}}));
  assert.equal(page.status,200);
  const html=await page.text(),csrf=/<meta name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1];
  assert(csrf);
  const cookie=page.headers.get("set-cookie").split(";")[0];
  const request=(pathname,{method="GET",body,headers={}}={})=>handler(new Request(origin+pathname,{
    method,body,...(body instanceof ReadableStream ? {duplex:"half"} : {}),
    headers:{host:"127.0.0.1:17842",origin,cookie,"x-workbench-csrf":csrf,...headers}}));
  const base="/api/conversations/"+f.input.conversationId;
  const reserve=(body=f.declaration,pathname=base)=>request(pathname+"/attachment-uploads",{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  const bytes=(pathname=base,id=f.input.uploadRequestId)=>{
    const form=new FormData(); form.append("file",new File([f.input.bytes],f.input.filename,{type:f.input.mimeType}));
    return request(pathname+"/attachments",{method:"POST",body:form,
      headers:id===null?{}:{"x-workbench-upload-request":id}});
  };
  return {...f,request,reserve,bytes,base,logs,csrf};
}
async function errorCode(response,status,code) {
  assert.equal(response.status,status);
  const value=await response.json();assert.equal(value.error.code,code);return value;
}
function noByteEffects(f) { assert.equal(f.events.length,0);assert.equal(f.files.size,0); }
module.exports = { routeFixture };
if (require.main === module) {
test("ordinary upload reservation route enforces Host session Origin CSRF and JSON before registry effects",async()=>{
  const f=await routeFixture();
  try{
    const suffix=f.base+"/attachment-uploads",body=JSON.stringify(f.declaration);
    assert.equal((await f.request(suffix,{method:"POST",body,headers:{host:"wrong.invalid"}})).status,400);
    await errorCode(await f.request(suffix,{method:"POST",body,headers:{cookie:""}}),401,"local_session_required");
    await errorCode(await f.request(suffix,{method:"POST",body,headers:{origin:"http://other.invalid"}}),403,"invalid_origin");
    await errorCode(await f.request(suffix,{method:"POST",body,headers:{"x-workbench-csrf":""}}),403,"invalid_csrf");
    await errorCode(await f.request(suffix,{method:"POST",body:"{"}),400,"invalid_json");
    assert.equal(f.db.listAttachments(f.input.conversationId).length,0);noByteEffects(f);
    console.log(JSON.stringify({case:"route-security",statuses:[400,401,403,403,400],rows:0,fileEffects:0,sockets:0}));
  }finally{f.close();}
});
test("ordinary exact request lookup and byte route preserve conversation and declaration binding",async()=>{
  const f=await routeFixture();
  try{
    const first=await f.reserve();assert.equal(first.status,201);
    const {attachment}=await first.json();
    assert.equal(attachment.uploadState,"reserved");assert.equal(attachment.status,"failed");
    for(const hidden of ["storedPath","extractedText","uploadFingerprint"])assert(!Object.hasOwn(attachment,hidden));
    const exact=await f.request(f.base+"/attachment-uploads?uploadRequestId="+f.input.uploadRequestId.toUpperCase());
    assert.equal(exact.status,200);assert.deepEqual((await exact.json()).attachment,attachment);
    const other=f.db.createConversation({cwd:"offline",model:"offline",effort:"offline"});
    const otherBase="/api/conversations/"+other.id;
    await errorCode(await f.request(otherBase+"/attachment-uploads?uploadRequestId="+f.input.uploadRequestId),404,"attachment_upload_not_found");
    await errorCode(await f.request(f.base+"/attachment-uploads?filename="+f.input.filename),400,"invalid_attachment_reservation");
    await errorCode(await f.reserve({...f.declaration,filename:"changed.txt"}),409,"attachment_request_mismatch");
    await errorCode(await f.bytes(otherBase),409,"attachment_request_mismatch");
    await errorCode(await f.bytes(f.base,null),409,"attachment_reservation_required");
    assert.equal(f.db.listAttachments(f.input.conversationId).length,1);
    assert.equal(f.db.listAttachments(other.id).length,0);
    assert.equal(f.db.getAttachment(attachment.id).uploadState,"reserved");noByteEffects(f);
    console.log(JSON.stringify({case:"route-binding",state:"reserved",rows:1,fileEffects:0,hiddenFieldsAbsent:true}));
  }finally{f.close();}
});
test("ordinary byte POST returns original stored identity and exact GET recovers an unread receipt without replay",async()=>{
  const f=await routeFixture();
  try{
    const reservation=await f.reserve();assert.equal(reservation.status,201);
    const id=(await reservation.json()).attachment.id;
    const unreadReceipt=await f.bytes();assert.equal(unreadReceipt.status,201);
    // Deliberately do not consume the first response body: consult exact GET.
    const found=await f.request(f.base+"/attachment-uploads?uploadRequestId="+f.input.uploadRequestId);
    assert.equal(found.status,200);const {attachment}=await found.json();
    assert.equal(attachment.id,id);assert.equal(attachment.uploadState,"stored");assert.equal(attachment.status,"ready");
    assert.equal(attachment.uploadRequestId,f.input.uploadRequestId);
    assert.equal(f.events.filter(e=>e[0]==="write").length,1);
    assert.equal(f.db.listAttachments(f.input.conversationId).length,1);
    // A fresh adversarial fixture request verifies the backend refuses replay.
    await errorCode(await f.bytes(),409,"attachment_upload_not_reserved");
    assert.equal(f.events.filter(e=>e[0]==="write").length,1);
    assert.equal(f.db.listAttachments(f.input.conversationId).length,1);
    for(const hidden of ["storedPath","extractedText","uploadFingerprint"])assert(!Object.hasOwn(attachment,hidden));
    console.log(JSON.stringify({case:"route-stored-receipt",state:"stored",writes:1,rows:1,replayRefused:true,sockets:0,realFileIO:0}));
  }finally{f.close();}
});
}

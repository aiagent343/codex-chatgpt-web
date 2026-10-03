"use strict";
// Actual ordinary DELETE -> full manager module -> full database/schema/memory SQLite.
// File and lifecycle ports are offline only. No real user data or service is changed.
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const ts=require("../node_modules/typescript/lib/typescript.js");
const {routeFixture}=require("./attachment-upload-routes.test.cjs");
function managerFactory(f,logs){
  const unused=new Set(["./artifacts","./mission/phase4-recovery","./cwd","./mission/completion",
    "./mission/acceptance","./mission/control","./known-folders","./mission/agent-loop-handoff",
    "./autonomous/controller","./autonomous/turn-pump","./autonomous/recovery-controller",
    "./model-generation-recovery","./mission/failure-diagnostics","./model-router",
    "./runtime/durable-work-turn","./mission/structured-final-projection",
    "../artifacts/semantic-office-document","./mission/tool-evidence"]);
  const filename=path.resolve(__dirname,"../src/workbench/manager.ts");
  const compiled=ts.transpileModule(fs.readFileSync(filename,"utf8"),{fileName:filename,reportDiagnostics:true,
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  assert.equal(compiled.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error).length,0);
  const module={exports:{}};
  vm.runInNewContext(compiled.outputText,{module,exports:module.exports,Error,Date,Buffer,AbortController,
    require(name){
      if(name==="node:crypto")return require(name);
      if(name==="./database")return {WorkbenchDatabase:f.DatabaseClass};
      if(name==="./logging")return {redactWorkbenchText:x=>x};
      if(name==="../chatgpt-web-models")return {CHATGPT_WEB_MODEL_ROUTES:[]};
      assert(unused.has(name),"unexpected manager import "+name);return {};
    }},{filename});
  const manager=Object.create(module.exports.ConversationManager.prototype);
  Object.assign(manager,{database:f.db,active:null,pendingSubmissionConversationId:null,pendingContinuation:null,
    missionTurnPump:null,processRecovery:null,autonomousMode:null,pendingCapacityRetries:new Map(),logger:{write:(...args)=>logs.push(args)}});
  return {manager,WorkbenchError:module.exports.WorkbenchError};
}
const snapshot=f=>JSON.stringify({conversation:f.db.getConversation(f.input.conversationId),
  attachments:f.db.listAttachments(f.input.conversationId),messages:f.db.listMessages(f.input.conversationId)});
const deleteRoute=f=>f.request(f.base,{method:"DELETE",body:"{}"});
async function seed(f,phase){
  const row=f.service.reserve(f.declaration);
  if(phase==="writing")assert(f.db.claimAttachmentUpload(row.id,row.conversationId,row.uploadRequestId,row.uploadFingerprint));
  if(phase==="stored")f.service.store(f.input);
  return row.id;
}
for(const phase of ["writing","reserved","stored"]){
  test("conversation delete preserves upload identity: "+phase,async()=>{
    const f=await routeFixture({managerFactory});
    try{
      const attachmentId=await seed(f,phase),before=snapshot(f),effects=f.events.length,files=f.files.size;
      const response=await deleteRoute(f),body=await response.text();
      console.log(JSON.stringify({case:"delete-"+phase,status:response.status,
        conversationRetained:!!f.db.getConversation(f.input.conversationId),
        uploadRetained:!!f.db.getAttachment(attachmentId),recordsUnchanged:snapshot(f)===before,
        newFileEffects:f.events.length-effects}));
      assert.equal(response.status,409);
      assert.equal(JSON.parse(body).error.code,"attachment_upload_retained");
      assert.equal(snapshot(f),before);assert.equal(f.events.length,effects);assert.equal(f.files.size,files);
      assert.equal(f.db.getAttachmentByUploadRequest(f.input.uploadRequestId).id,attachmentId);
      assert.equal(f.logs.filter(x=>x[1]==="conversation.deleted").length,0);
    }finally{f.close();}
  });
}
test("conversation delete still admits unrelated legacy no-request data",async()=>{
  const f=await routeFixture({managerFactory});
  try{
    const reserved=f.service.reserve(f.declaration);
    const other=f.db.createConversation({cwd:"offline",model:"offline",effort:"offline"});
    const legacy=f.db.createAttachment({...reserved,id:require("node:crypto").randomUUID(),
      conversationId:other.id,uploadRequestId:null,uploadFingerprint:null,uploadState:null});
    const response=await f.request("/api/conversations/"+other.id,{method:"DELETE",body:"{}"});
    assert.equal(response.status,204);assert.equal(f.db.getConversation(other.id),null);assert.equal(f.db.getAttachment(legacy.id),null);
    assert.equal(f.db.getAttachment(reserved.id).uploadState,"reserved");
    assert.equal(f.db.getUnsettledAttachmentUploadCount(),1);assert.equal(f.events.length,0);
    assert.equal(f.logs.filter(x=>x[1]==="conversation.deleted").length,1);
    console.log(JSON.stringify({case:"delete-unrelated-legacy",status:204,targetOnly:true,reservedRetained:true}));
  }finally{f.close();}
});

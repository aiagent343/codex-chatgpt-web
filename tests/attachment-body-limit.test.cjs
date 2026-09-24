"use strict";
// Real ordinary fetch route + attachment service/schema with explicit offline
// lifecycle/filesystem ports; real Web Request/FormData streams, no sockets.
const test = require("node:test"), assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { routeFixture } = require("./attachment-upload-routes.test.cjs");
const envelopeLimit = 8 * 1024 * 1024 + 256 * 1024;

async function prepared(label) {
  const f = await routeFixture();
  f.input.filename = "body-limit-" + label + ".txt";
  f.input.bytes = new Uint8Array(Buffer.from("fresh envelope boundary " + label));
  Object.assign(f.declaration, {filename:f.input.filename, sizeBytes:f.input.bytes.length,
    sha256:crypto.createHash("sha256").update(f.input.bytes).digest("hex")});
  const reservation = await f.reserve(); assert.equal(reservation.status,201);
  f.reserved = (await reservation.json()).attachment;
  return f;
}
function form(f,padding) {
  const body = new FormData();
  body.append("file",new File([f.input.bytes],f.input.filename,{type:f.input.mimeType}));
  if(padding) body.append("unused", "x".repeat(padding));
  return body;
}
async function assertRejected(f,response,label) {
  const payload=await response.json();
  const row=f.db.getAttachment(f.reserved.id);
  console.log(JSON.stringify({case:label,status:response.status,uploadState:row.uploadState,
    fileEffects:f.events.length,realFileIO:0,sockets:0}));
  assert.equal(response.status,413);
  assert.equal(payload.error.code,"attachment_too_large");
  assert.equal(row.uploadState,"reserved");assert.equal(row.id,f.reserved.id);
  assert.equal(f.events.length,0);assert.equal(f.files.size,0);
}

test("oversized unknown-length multipart envelope rejected before store",async()=>{
  const f=await prepared("missing-length");
  try {
    await assertRejected(f,await f.request(f.base+"/attachments",{method:"POST",
      body:form(f,envelopeLimit+1),headers:{"x-workbench-upload-request":f.input.uploadRequestId}}),"missing-length");
  } finally {f.close();}
});
test("underdeclared multipart envelope uses observed bytes",async()=>{
  const f=await prepared("underdeclared");
  try {
    await assertRejected(f,await f.request(f.base+"/attachments",{method:"POST",
      body:form(f,envelopeLimit+21),headers:{"content-length":"1","x-workbench-upload-request":f.input.uploadRequestId}}),"underdeclared");
  } finally {f.close();}
});
test("stream overflow cancels further consumption before parsing",async()=>{
  const f=await prepared("stream-cutoff");let pulls=0,cancelled=false;
  const body=new ReadableStream({pull(controller){pulls++;controller.enqueue(new Uint8Array(1024*1024));
    if(pulls===25)controller.close();},cancel(){cancelled=true;}});
  try {
    await assertRejected(f,await f.request(f.base+"/attachments",{method:"POST",body,
      headers:{"content-type":"multipart/form-data; boundary=unused-boundary","x-workbench-upload-request":f.input.uploadRequestId}}),"stream-cutoff");
    assert(cancelled);assert(pulls<=10);console.log(JSON.stringify({case:"stream-cutoff",pulls,cancelled}));
  } finally {f.close();}
});
test("bounded multipart envelope preserves normal stored receipt",async()=>{
  const f=await prepared("bounded");
  try {
    const r=await f.request(f.base+"/attachments",{method:"POST",body:form(f,301),
      headers:{"x-workbench-upload-request":f.input.uploadRequestId}});
    assert.equal(r.status,201);const {attachment}=await r.json();
    assert.equal(attachment.id,f.reserved.id);assert.equal(attachment.uploadState,"stored");
    const row=f.db.getAttachment(attachment.id);assert.deepEqual(f.files.get(row.storedPath),Buffer.from(f.input.bytes));
    console.log(JSON.stringify({case:"bounded",status:r.status,state:attachment.uploadState,realFileIO:0,sockets:0}));
  } finally {f.close();}
});

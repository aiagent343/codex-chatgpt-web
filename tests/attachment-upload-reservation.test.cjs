"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { stripTypeScriptTypes } = require("node:module");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), crypto = require("node:crypto");
assert.equal(process.version, "v24.19.0");
// Real in-memory SQLite executes the production schema and queries. This adapter
// is test-only and is not evidence of Bun, on-disk durability or recovery ownership.
const LEGACY_ATTACHMENT_SCHEMA = "CREATE TABLE IF NOT EXISTS attachments (\n  id TEXT PRIMARY KEY,\n  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,\n  message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,\n  filename TEXT NOT NULL,\n  stored_path TEXT NOT NULL,\n  mime_type TEXT NOT NULL,\n  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),\n  sha256 TEXT NOT NULL,\n  document_kind TEXT NOT NULL DEFAULT 'text' CHECK (document_kind IN ('text','docx','pdf')),\n  parser TEXT,\n  parser_version TEXT,\n  extracted_text TEXT,\n  preview_json TEXT NOT NULL DEFAULT 'null',\n  status TEXT NOT NULL CHECK (status IN ('ready','failed')),\n  error TEXT,\n  created_at TEXT NOT NULL,\n  updated_at TEXT NOT NULL,\n  UNIQUE(conversation_id, id)\n);";
async function fixture(options = {}) {
  const files = new Map(), events = [], databases = [];
  let throwAfterClaimCommit = false, depth = 0;
  const injected = new Error("claim-commit-receipt-lost");
  const unexpected = () => { throw new Error("Unadmitted port"); };
  class Database {
    constructor(name) { assert.equal(name, ":memory:"); this.db = new DatabaseSync(name); databases.push(this); }
    exec(sql) {
      const seed = options.legacy && !this.seeded && sql.includes("CREATE TABLE IF NOT EXISTS attachments");
      if (seed) { this.seeded = true; this.db.exec(LEGACY_ATTACHMENT_SCHEMA); }
      const result = this.db.exec(sql);
      if (seed) {
        this.db.prepare("INSERT INTO conversations(id,title,cwd,model,effort,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
          .run("legacy-conversation","legacy","offline","offline","offline","idle","2020-01-01T00:00:00Z","2020-01-01T00:00:00Z");
        this.db.prepare("INSERT INTO attachments(id,conversation_id,filename,stored_path,mime_type,size_bytes,sha256,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
          .run("legacy-attachment","legacy-conversation","legacy.txt","memory-port-only/legacy","text/plain",7,"legacy-hash","ready","2020-01-01T00:00:00Z","2020-01-01T00:00:00Z");
        this.legacyBefore = this.db.prepare("SELECT * FROM attachments WHERE id='legacy-attachment'").get();
      }
      return result;
    }
    query(sql) {
      const statement = this.db.prepare(sql);
      // Node manages statement lifetime; this does not prove Bun finalization.
      return { run: (...args) => statement.run(...args), get: (...args) => statement.get(...args),
        all: (...args) => statement.all(...args), finalize() {} };
    }
    transaction(fn) { return (...args) => {
      const tag = "tx" + (++depth);
      this.db.exec("SAVEPOINT " + tag);
      let result;
      try { result = fn(...args); this.db.exec("RELEASE " + tag); }
      catch (e) { this.db.exec("ROLLBACK TO " + tag); this.db.exec("RELEASE " + tag); throw e; }
      finally { depth--; }
      if (throwAfterClaimCommit && this.db.prepare("SELECT count(*) n FROM attachments WHERE upload_state='writing'").get().n) {
        throwAfterClaimCommit = false;
        throw injected;
      }
      return result;
    }; }
    close() { this.db.close(); }
  }
  const context = vm.createContext({ Buffer, Uint8Array, TextDecoder, console });
  const ports = {
    "bun:sqlite": { Database },
    "node:crypto": { createHash: crypto.createHash, randomUUID: crypto.randomUUID },
    "node:path": Object.fromEntries(["basename","dirname","extname","isAbsolute","join","relative","resolve"].map(k=>[k,path[k]])),
    "node:fs": {
      existsSync: p => files.has(p), lstatSync: unexpected, realpathSync: unexpected,
      mkdirSync: p => events.push(["mkdir",p]),
      writeFileSync: (p,b,o) => { assert.equal(o.flag,"wx"); assert(!files.has(p)); files.set(p,Buffer.from(b)); events.push(["write",p]); },
      readFileSync: p => { assert(files.has(p)); return Buffer.from(files.get(p)); },
      renameSync: (a,b) => { assert(files.has(a)); assert(!files.has(b)); files.set(b,files.get(a)); files.delete(a); events.push(["rename",a,b]); },
      rmSync: unexpected,
      // Optional offline filesystem ports for a new boundary-specific integration.
      ...options.filePorts?.({ files, events }),
    },
    "./paths": { ensureParentDirectory: unexpected },
    "./checkpoint-initialization": { openCheckpointInitialization: unexpected },
    "./sqlite-close": { closeSqliteWithBusyRetry: db => db.close(), DATABASE_CLOSE_BUSY_RETRY_LIMIT: 0 },
    "../documents/safe-document": { documentKindForFilename: () => null, analyzeSafeDocument: unexpected, SafeDocumentError: class extends Error {} },
  };
  const cache=new Map();
  async function load(file) {
    if(cache.has(file))return cache.get(file);
    const mod=new vm.SourceTextModule(stripTypeScriptTypes(fs.readFileSync(file,"utf8"),{mode:"transform",sourceUrl:file}),{context,identifier:file});
    cache.set(file,mod);
    await mod.link(async name=>{
      if(name==="./mission/schema")return load(path.join(__dirname,"../src/workbench/mission/schema.ts"));
      assert(Object.hasOwn(ports,name),"unexpected import "+name);
      if(!cache.has(name)){const values=ports[name];cache.set(name,new vm.SyntheticModule(Object.keys(values),function(){for(const [k,v] of Object.entries(values))this.setExport(k,v);},{context}));}
      return cache.get(name);
    });
    await mod.evaluate(); return mod;
  }
  const d=await load(path.join(__dirname,"../src/workbench/database.ts"));
  const a=await load(path.join(__dirname,"../src/workbench/attachments.ts"));
  const db=new d.namespace.WorkbenchDatabase(":memory:");
  const conv=db.createConversation({cwd:"offline",model:"offline",effort:"offline"});
  const service=new a.namespace.AttachmentService(db,path.resolve("memory-port-only"));
  events.length=0;
  const bytes=new Uint8Array(Buffer.from("reservation proof, not business data\n"));
  const input={conversationId:conv.id,uploadRequestId:crypto.randomUUID(),filename:"reservation.txt",mimeType:"text/plain",bytes};
  const declaration={conversationId:input.conversationId,uploadRequestId:input.uploadRequestId,filename:input.filename,mimeType:input.mimeType,
    sizeBytes:bytes.byteLength,sha256:crypto.createHash("sha256").update(bytes).digest("hex")};
  return {AttachmentError:a.namespace.AttachmentError,db,service,input,declaration,files,events,injected,DatabaseClass:d.namespace.WorkbenchDatabase,legacyBefore:databases[0].legacyBefore,injectClaimCommitLoss(){throwAfterClaimCommit=true;},
    close(){for(const db of databases)db.close();}};
}
module.exports = { fixture };
if (require.main === module) {
test("unreserved request identity must not write attachment bytes",async()=>{
  const f=await fixture();
  try{
    const errors=[];for(let n=0;n<2;n++){try{f.service.store(f.input);}catch(e){errors.push(e.code);}}
    const rows=f.db.listAttachments(f.input.conversationId);
    console.log(JSON.stringify({case:"unreserved",writes:f.events.filter(x=>x[0]==="write").length,rows:rows.length,errors}));
    assert.equal(f.files.size,0,"request id alone is not a persisted reservation");
    assert.equal(rows.length,0);assert.equal(errors.length,2);
    assert(errors.every(x=>x==="attachment_reservation_required"));
  }finally{f.close();}
});
test("reservation receipt precedes bytes and the same identity writes only once",async()=>{
  const f=await fixture();
  try{
    const reservation=f.service.reserve(f.declaration);
    assert.equal(reservation.uploadState,"reserved");assert.equal(reservation.status,"failed");
    assert.equal(f.files.size,0);assert.equal(f.events.length,0);
    assert.equal(f.service.reserve(f.declaration).id,reservation.id);
    assert.throws(()=>f.service.reserve({...f.declaration,filename:"different.txt"}),e=>e.code==="attachment_request_mismatch");
    const result=f.service.store(f.input);
    assert.equal(result.id,reservation.id);assert.equal(result.uploadRequestId,f.input.uploadRequestId);
    assert.equal(result.uploadState,"stored");assert.equal(result.status,"ready");
    assert.throws(()=>f.service.store(f.input),e=>e.code==="attachment_upload_not_reserved");
    assert.equal(f.events.filter(x=>x[0]==="write").length,1);
    assert.equal(f.db.listAttachments(f.input.conversationId).length,1);
    assert.deepEqual(f.files.get(result.storedPath),Buffer.from(f.input.bytes));
    console.log(JSON.stringify({case:"reserved-once",rows:1,writes:1,state:result.uploadState,realFileIO:0}));
  }finally{f.close();}
});
test("lost SQL claim receipt never licenses a second byte-write admission",async()=>{
  const f=await fixture();
  try{
    const reservation=f.service.reserve(f.declaration);f.injectClaimCommitLoss();
    assert.throws(()=>f.service.store(f.input),e=>e===f.injected);
    assert.equal(f.db.getAttachment(reservation.id).uploadState,"writing");
    assert.equal(f.files.size,0);
    assert.throws(()=>f.service.store(f.input),e=>e.code==="attachment_upload_not_reserved");
    assert.equal(f.events.length,0);
    console.log(JSON.stringify({case:"claim-receipt-loss",state:"writing",writes:0,retryAdmitted:false}));
  }finally{f.close();}
});


test("legacy migration keeps attachment bytes metadata and adds null request identity",async()=>{
  const f=await fixture({legacy:true});
  try{
    const row=f.db.sqlite.query("SELECT * FROM attachments WHERE id='legacy-attachment'").get();
    for(const [key,value] of Object.entries(f.legacyBefore))assert.equal(row[key],value);
    assert.equal(row.upload_request_id,null);assert.equal(row.upload_fingerprint,null);assert.equal(row.upload_state,null);
    assert.equal(f.db.getMeta("attachment_upload_schema_version"),"1");
    assert.equal(f.db.getAttachment("legacy-attachment").status,"ready");
    assert.equal(f.files.size,0);
    console.log(JSON.stringify({case:"legacy-migration",oldFieldsUnchanged:true,newIdentity:null,version:"1",realFileIO:0}));
  }finally{f.close();}
});
test("passive upload schema rejects a legacy attachment table before any schema write",async()=>{
  const f=await fixture(), legacy=new DatabaseSync(":memory:");
  try{
    legacy.exec(LEGACY_ATTACHMENT_SCHEMA);let writes=0;
    const passive=Object.create(f.DatabaseClass.prototype);
    passive.recoveryDependency=true;
    passive.sqlite={query:sql=>legacy.prepare(sql),exec(){writes++;throw new Error("write forbidden");},
      transaction(){writes++;throw new Error("transaction forbidden");}};
    assert.throws(()=>passive.upgradeAttachmentUploads(),/requires prepared attachment upload schema/);
    assert.equal(writes,0);
    console.log(JSON.stringify({case:"passive-legacy-refusal",schemaWrites:0,scope:"actual migration method only; not native/passive constructor admission"}));
  }finally{legacy.close();f.close();}
});
}

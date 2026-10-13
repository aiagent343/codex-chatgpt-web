"use strict";
// Full production store/database/schema. Node's actual Uint8Array writeFileSync
// executes with low-level synchronous file ports, not real handles or disk IO.
// This checks fsync admission/order/failure retention, NOT crash durability or Bun.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), crypto = require("node:crypto");
const { fixture } = require("./attachment-upload-reservation.test.cjs");
const nodeWriteFileSync = fs.writeFileSync;
assert.equal(process.version, "v24.19.0");

async function stagedFixture(fault) {
  const injected = new Error("fresh-staging-" + fault);
  const f = await fixture({ filePorts: ({files, events}) => ({
    writeFileSync(p, bytes, options) {
      const originals = Object.fromEntries(["openSync","writeSync","fsyncSync","closeSync"].map(k=>[k,fs[k]]));
      const portFd = 6173; // Synthetic test port only; never passed to native IO.
      let open = false;
      Object.assign(fs, {
        openSync(name, flag, mode) {
          assert.equal(name,p); assert.equal(flag,"wx"); assert.equal(mode,0o600);
          assert(!files.has(p)); files.set(p,Buffer.alloc(0)); open=true;
          events.push(["open",p]); return portFd;
        },
        writeSync(fd, data, offset, length) {
          assert.equal(fd,portFd); assert(open);
          files.set(p,Buffer.concat([files.get(p),Buffer.from(data.subarray(offset,offset+length))]));
          events.push(["write",p]); return length;
        },
        fsyncSync(fd) {
          assert.equal(fd,portFd); assert(open); events.push(["fsync",p]);
          if(fault==="fsync") throw injected;
        },
        closeSync(fd) { assert.equal(fd,portFd); assert(open); open=false; events.push(["close",p]); }
      });
      try { return nodeWriteFileSync(p, bytes, options); }
      finally { Object.assign(fs,originals); }
    },
    readFileSync(p) {
      assert(files.has(p)); events.push(["verify",p]); return Buffer.from(files.get(p));
    },
    renameSync(a,b) {
      assert(files.has(a)); assert(!files.has(b)); events.push(["rename",a,b]);
      if(fault==="rename") throw injected;
      files.set(b,files.get(a)); files.delete(a);
    }
  }) });
  f.input.filename = "flush-" + fault + ".txt";
  f.input.bytes = new Uint8Array(Buffer.from("fresh file flush boundary: " + fault + "\n"));
  Object.assign(f.declaration, { filename:f.input.filename,sizeBytes:f.input.bytes.byteLength,
    sha256:crypto.createHash("sha256").update(f.input.bytes).digest("hex") });
  const complete = f.db.completeAttachmentUpload.bind(f.db);
  f.db.completeAttachmentUpload = (...args) => {f.events.push(["registry"]); return complete(...args);};
  if(fault==="registry") f.db.sqlite.exec(`CREATE TRIGGER fresh_registry_abort BEFORE UPDATE OF upload_state ON attachments
    WHEN NEW.upload_state = 'stored' BEGIN SELECT RAISE(ABORT, 'fresh-registry-abort'); END;`);
  const reservation = f.service.reserve(f.declaration);
  return {...f,reservation,injected};
}

test("staging Uint8Array flush precedes registry", async()=>{
  const f=await stagedFixture("order");
  try {
    const result=f.service.store(f.input), order=f.events.map(x=>x[0]);
    console.log(JSON.stringify({case:"flush-order",order,state:result.uploadState,realFileIO:0}));
    assert.deepEqual(order,["mkdir","open","write","fsync","close","verify","rename","verify","registry"]);
    assert.equal(result.uploadState,"stored");
    assert.deepEqual(f.files.get(result.storedPath),Buffer.from(f.input.bytes));
  } finally {f.close();}
});

for(const fault of ["fsync","rename","registry"]) {
  test("staging failure retains original identity: "+fault,async()=>{
    const f=await stagedFixture(fault);
    try {
      let observed;
      try {f.service.store(f.input);} catch(e) {observed=e;}
      assert(observed);
      if(fault==="registry") assert.match(observed.message,/fresh-registry-abort/);
      else assert.equal(observed,f.injected);
      const row=f.db.getAttachmentByUploadRequest(f.input.uploadRequestId);
      assert.equal(row.id,f.reservation.id);assert.equal(row.uploadState,"writing");assert.equal(row.status,"failed");
      assert.equal(f.db.getUnsettledAttachmentUploadCount(),1);
      const retainedPath=fault==="registry"?row.storedPath:row.storedPath+".uploading";
      assert.equal(f.files.size,1);assert.deepEqual(f.files.get(retainedPath),Buffer.from(f.input.bytes));
      const order=f.events.map(x=>x[0]);
      assert(order.includes("fsync"));assert(order.includes("close"));
      if(fault==="fsync"){assert(!order.includes("rename"));assert(!order.includes("registry"));}
      if(fault==="rename")assert(!order.includes("registry"));
      const before=JSON.stringify(f.events);
      assert.throws(()=>f.service.store(f.input),e=>e.code==="attachment_upload_not_reserved");
      assert.equal(JSON.stringify(f.events),before);
      console.log(JSON.stringify({case:"failure-"+fault,order,state:row.uploadState,retained:"original-bytes",
        originalError:true,replayAdmitted:false,realFileIO:0}));
    } finally {f.close();}
  });
}


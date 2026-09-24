"use strict";
// Full production TS modules, transformed only by fixed Node 24.19.0.
// Filesystem and SQLite ports are explicit in-memory delegates: no attachment IO.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");
assert.equal(process.version, "v24.19.0");
const root = path.resolve(__dirname, "../src/workbench");

async function scenario(mode) {
  const files = new Map(), calls = [];
  const original = new Error("original-" + mode);
  const cleanupFailure = new Error("cleanup-secondary");
  let inserted = null;
  const unexpected = () => { throw new Error("Unadmitted offline port"); };
  const filePorts = {
    existsSync: key => files.has(key),
    lstatSync: unexpected, realpathSync: unexpected,
    mkdirSync: (key, options) => { calls.push(["mkdir", key, options.mode]); },
    writeFileSync: (key, bytes, options) => {
      assert.equal(options.flag, "wx");
      assert(!files.has(key));
      files.set(key, Buffer.from(bytes));
      calls.push(["write", key]);
      if (mode === "cleanup-fails") throw original;
    },
    readFileSync: key => { assert(files.has(key)); return Buffer.from(files.get(key)); },
    renameSync: (from, to) => {
      assert(files.has(from)); assert(!files.has(to));
      files.set(to, files.get(from)); files.delete(from);
      calls.push(["rename", from, to]);
    },
    rmSync: (directory, options) => {
      calls.push(["remove", directory]);
      assert.equal(options.recursive, true);
      if (mode === "cleanup-fails") throw cleanupFailure;
      for (const key of files.keys()) if (key.startsWith(directory + path.sep)) files.delete(key);
    },
  };
  const context = vm.createContext({ Buffer, TextDecoder, Uint8Array, console });
  const stubs = {
    "node:crypto": { createHash: crypto.createHash, randomUUID: crypto.randomUUID },
    "node:fs": filePorts,
    "node:path": Object.fromEntries(["basename", "dirname", "extname", "isAbsolute", "join", "relative", "resolve"].map(key => [key, path[key]])),
    "../documents/safe-document": {
      documentKindForFilename: filename => { assert.equal(filename, "proof.txt"); return null; },
      analyzeSafeDocument: unexpected, SafeDocumentError: class extends Error {},
    },
    "bun:sqlite": { Database: class { constructor() { unexpected(); } } },
    "./paths": { ensureParentDirectory: unexpected },
    "./mission/schema": { MISSION_SCHEMA: "", MISSION_SCHEMA_VERSION: 0 },
    "./checkpoint-initialization": { openCheckpointInitialization: unexpected },
    "./sqlite-close": { closeSqliteWithBusyRetry: unexpected, DATABASE_CLOSE_BUSY_RETRY_LIMIT: 0 },
  };
  const modules = new Map();
  async function load(file) {
    if (modules.has(file)) return modules.get(file);
    const source = stripTypeScriptTypes(fs.readFileSync(file, "utf8"), { mode: "transform", sourceUrl: file });
    const mod = new vm.SourceTextModule(source, { context, identifier: file });
    modules.set(file, mod);
    await mod.link(async specifier => {
      assert(Object.hasOwn(stubs, specifier), "Unexpected dependency: " + specifier);
      const key = "port:" + specifier;
      if (!modules.has(key)) {
        const exports = stubs[specifier];
        modules.set(key, new vm.SyntheticModule(Object.keys(exports), function () {
          for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        }, { context, identifier: key }));
      }
      return modules.get(key);
    });
    await mod.evaluate();
    return mod;
  }
  const attachmentModule = await load(path.join(root, "attachments.ts"));
  const databaseModule = await load(path.join(root, "database.ts"));
  const database = Object.create(databaseModule.namespace.WorkbenchDatabase.prototype);
  // Construction/recovery schema is not under test and is never run.
  database.getConversation = id => ({ id });
  database.sqlite = {
    query(sql) {
      if (/INSERT INTO attachments/.test(sql)) return {
        run(...values) {
          assert.equal(inserted, null, "one insert only");
          const names = ["id", "conversation_id", "message_id", "filename", "stored_path",
            "mime_type", "size_bytes", "sha256", "document_kind", "parser", "parser_version",
            "extracted_text", "preview_json", "status", "error", "created_at", "updated_at"];
          inserted = Object.fromEntries(names.map((key, i) => [key, values[i]]));
          calls.push(["insert", inserted.id]);
        },
      };
      if (sql === "SELECT * FROM attachments WHERE id = ?") return {
        get(id) {
          calls.push(["read-receipt", id]);
          if (mode === "committed-readback-error") throw original;
          assert.equal(id, inserted?.id);
          return { ...inserted };
        },
      };
      throw new Error("Unexpected SQL: " + sql);
    },
  };
  const service = new attachmentModule.namespace.AttachmentService(database, path.resolve("offline-memory-attachments"));
  const input = { conversationId: "offline-conversation", filename: "proof.txt",
    bytes: new Uint8Array(Buffer.from("untrusted offline attachment\n", "utf8")) };
  let result = null, caught = null;
  try { result = service.store(input); } catch (error) { caught = error; }
  return { files, calls, inserted, original, cleanupFailure, result, caught, input };
}

for (const mode of ["committed-readback-error", "cleanup-fails", "normal"]) {
  test("actual attachment store preserves commit boundary and errors: " + mode, async () => {
    const s = await scenario(mode);
    const removes = s.calls.filter(x => x[0] === "remove");
    const observation = {
      mode, insertCount: s.calls.filter(x => x[0] === "insert").length,
      receiptReads: s.calls.filter(x => x[0] === "read-receipt").length,
      removes: removes.length, retainedFiles: s.files.size,
      originalIdentity: s.caught === s.original, causeIdentity: s.caught?.cause === s.original,
      retainedErrors: s.caught?.errors?.map(error => error.message),
      returnedId: s.result?.id || null, realAttachmentFileIO: 0, realSqlite: 0, bunRuntime: 0,
    };
    console.log(JSON.stringify(observation));
    if (mode === "committed-readback-error") {
      assert.equal(observation.insertCount, 1);
      assert.equal(observation.receiptReads, 1);
      assert.equal(removes.length, 0, "unknown registry outcome must not delete potentially registered bytes");
      assert.equal(s.caught, s.original, "retain exact original readback failure");
      assert(s.files.has(s.inserted.stored_path));
      assert.deepEqual(s.files.get(s.inserted.stored_path), Buffer.from(s.input.bytes));
    } else if (mode === "cleanup-fails") {
      assert.equal(s.inserted, null);
      assert.equal(removes.length, 1);
      assert.equal(s.caught?.cause, s.original, "cleanup must not replace the original failure");
      assert.equal(s.caught?.errors?.[0], s.original);
      assert.equal(s.caught?.errors?.[1], s.cleanupFailure);
      assert.equal(s.files.size, 1, "unsuccessful cleanup is not claimed complete");
    } else {
      assert.equal(s.caught, null);
      assert.equal(observation.insertCount, 1);
      assert.equal(observation.receiptReads, 1);
      assert.equal(removes.length, 0);
      assert.equal(s.result.id, s.inserted.id);
      assert.equal(s.result.status, "ready");
      assert.equal(s.result.sha256, crypto.createHash("sha256").update(s.input.bytes).digest("hex"));
      assert.deepEqual(s.files.get(s.result.storedPath), Buffer.from(s.input.bytes));
    }
  });
}

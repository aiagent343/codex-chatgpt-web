"use strict";
// Full production entrypoint, read-only memory payload. No install or native execution.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

test("first materialization rejects a source missing the Workbench entry module before mutations", t => {
  const root = path.resolve("source-workbench-admission-memory-only");
  const resourcesPath = path.join(root, "resources");
  const source = path.join(resourcesPath, "runtime");
  const coreHome = path.join(root, "core");
  const files = new Map(), writes = [];
  const manifest = { schemaVersion: 1, appVersion: "2.0.3",
    platform: process.platform, arch: process.arch, buildId: "3".repeat(64), bundleId: "4".repeat(64) };
  for (const [name, bytes] of Object.entries({
    "manifest.json": JSON.stringify(manifest),
    [`runtime/${process.platform === "win32" ? "bun.exe" : "bun"}`]: "inert-runtime",
    "app/cli.js": "inert-cli", "app/browser-helper.cjs": "inert-helper",
    "app/workbench/index.html": "inert-index",
    "app/workbench/styles.css": "inert-style",
    "app/workbench/tool-view.js": "inert-tool-view",
    "app/workbench/mission-state.js": "inert-mission-state",
    "app/workbench/approval-state.js": "inert-approval-state",
    // The real page entry module app/workbench/app.js is absent.
  })) files.set(path.join(source, name), Buffer.from(bytes));
  const original = JSON.stringify([...files]);
  const io = new Proxy({
    existsSync: file => files.has(path.resolve(file)),
    statSync(file) {
      const bytes = files.get(path.resolve(file));
      if (!bytes) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { isFile: () => true, isDirectory: () => false, size: bytes.length, mode: 0o755 };
    },
    readFileSync(file, encoding) {
      const bytes = files.get(path.resolve(file));
      if (!bytes) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
    },
  }, { get(target, key) {
    if (Object.hasOwn(target, key)) return target[key];
    return () => { writes.push(String(key)); throw new Error(`Forbidden payload operation: ${String(key)}`); };
  } });
  const cache = new Map();
  function load(name) {
    if (cache.has(name)) return cache.get(name).exports;
    assert.ok(["runtime-install.cjs", "runtime-command.cjs", "install-integrity.cjs"].includes(name));
    const filename = path.join(__dirname, "..", "electron", name), module = { exports: {} };
    cache.set(name, module);
    const localRequire = request => {
      if (request === "node:fs") return io;
      if (request === "node:path") return path;
      if (request === "node:crypto") return crypto;
      if (request === "./atomic-file.cjs") return { renameAtomicFile() {
        writes.push("renameAtomicFile"); throw new Error("Payload rename forbidden");
      } };
      if (request.startsWith("./")) return load(request.slice(2));
      throw new Error(`Forbidden module: ${request}`);
    };
    vm.runInThisContext(`(function(require,module,exports){${fs.readFileSync(filename, "utf8")}\n})`,
      { filename })(localRequire, module, module.exports);
    return module.exports;
  }
  let result, failure;
  try {
    result = load("runtime-install.cjs").ensurePackagedRuntime({
      app: { isPackaged: true, getVersion: () => "2.0.3" }, resourcesPath, coreHome,
    });
  } catch (error) { failure = error; }
  t.diagnostic(JSON.stringify({ mutationsAttempted: writes, failure: failure?.message }));
  assert.equal(result, undefined);
  assert.deepEqual(writes, [], "missing UI source must be rejected before any materialization");
  assert.equal(JSON.stringify([...files]), original);
  assert.match(failure?.message ?? "", /Runtime Workbench file is missing: .*app\.js$/);
});

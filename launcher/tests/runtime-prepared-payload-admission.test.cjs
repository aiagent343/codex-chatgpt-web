"use strict";
// Actual caller + integrity modules; all payload IO is read-only memory.
// No installation, materialization, process creation or native handle authority.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

function preparedRuntime(mutation) {
  const root = path.resolve("prepared-upload-admission-memory-only");
  const resourcesPath = path.join(root, "resources");
  const coreHome = path.join(root, "core");
  const source = path.join(resourcesPath, "runtime");
  const destination = path.join(coreHome, "versions", `2.0.3-${process.platform}-${process.arch}`);
  const files = new Map(), directories = new Set(), descriptors = new Map();
  const writes = [], reads = [];
  let descriptorSequence = 61000;
  function add(file, bytes) {
    files.set(path.resolve(file), Buffer.from(bytes));
    for (let dir = path.dirname(file); !directories.has(dir); dir = path.dirname(dir)) {
      directories.add(dir);
      if (path.dirname(dir) === dir) break;
    }
  }
  const manifest = JSON.stringify({ schemaVersion: 1, appVersion: "2.0.3",
    platform: process.platform, arch: process.arch, buildId: "1".repeat(64), bundleId: "2".repeat(64) });
  for (const folder of [source, destination]) {
    for (const [name, content] of Object.entries({
      "manifest.json": manifest,
      [`runtime/${process.platform === "win32" ? "bun.exe" : "bun"}`]: "inert-runtime",
      "app/cli.js": "inert-cli",
      "app/browser-helper.cjs": "inert-helper",
      "app/workbench/index.html": "inert-index",
      "app/workbench/app.js": "reservation-before-bytes-125902",
    })) add(path.join(folder, name), content);
  }
  const affected = path.join(destination, "app", "workbench", "app.js");
  if (mutation === "missing") files.delete(affected);
  else files.set(affected, Buffer.from("bytes-before-reservation-125902"));
  const before = JSON.stringify([...files].map(([key, bytes]) => [key, bytes.toString("hex")]));
  const stat = file => {
    const key = path.resolve(file), isFile = files.has(key), isDirectory = directories.has(key);
    if (!isFile && !isDirectory) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return { isFile: () => isFile, isDirectory: () => isDirectory, isSymbolicLink: () => false,
      size: files.get(key)?.length ?? 0, mode: 0o755 };
  };
  const readFileSync = (file, encoding) => {
    const key = path.resolve(file); reads.push(key);
    if (!files.has(key)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const value = Buffer.from(files.get(key));
    return encoding ? value.toString(encoding) : value;
  };
  const io = new Proxy({
    existsSync: file => files.has(path.resolve(file)) || directories.has(path.resolve(file)),
    statSync: stat,
    readFileSync,
    readdirSync(directory) {
      const names = new Set([...directories, ...files.keys()]
        .filter(entry => entry !== directory && path.dirname(entry) === directory).map(entry => path.basename(entry)));
      return [...names].map(name => ({ name, ...stat(path.join(directory, name)) }));
    },
    openSync(file, flags) {
      assert.equal(flags, "r");
      const handle = ++descriptorSequence;
      descriptors.set(handle, { bytes: readFileSync(file), offset: 0 });
      return handle; // Memory-only token; never passed to the OS.
    },
    readSync(handle, target, offset, length, position) {
      assert.equal(position, null);
      const row = descriptors.get(handle); assert.ok(row);
      const count = Math.min(length, row.bytes.length - row.offset);
      row.bytes.copy(target, offset, row.offset, row.offset + count); row.offset += count;
      return count;
    },
    closeSync(handle) { assert.equal(descriptors.delete(handle), true); },
  }, { get(target, key) {
    if (Object.hasOwn(target, key)) return target[key];
    return () => { writes.push(String(key)); throw new Error(`Forbidden payload operation: ${String(key)}`); };
  } });
  const cache = new Map();
  function load(name) {
    if (cache.has(name)) return cache.get(name).exports;
    assert.ok(["runtime-install.cjs", "runtime-command.cjs", "install-integrity.cjs"].includes(name));
    const filename = path.join(__dirname, "..", "electron", name);
    const module = { exports: {} }; cache.set(name, module);
    const localRequire = request => {
      if (request === "node:fs") return io;
      if (request === "node:path") return path;
      if (request === "node:crypto") return crypto;
      if (request === "./atomic-file.cjs") return { renameAtomicFile() {
        writes.push("renameAtomicFile"); throw new Error("Materialization forbidden");
      } };
      if (request.startsWith("./")) return load(request.slice(2));
      throw new Error(`Forbidden module: ${request}`);
    };
    const wrapper = vm.runInThisContext(`(function(require,module,exports){${fs.readFileSync(filename, "utf8")}\n})`, { filename });
    wrapper(localRequire, module, module.exports);
    return module.exports;
  }
  return { source, destination, reads, writes, descriptors,
    unchanged: () => before === JSON.stringify([...files].map(([key, bytes]) => [key, bytes.toString("hex")])),
    invoke: () => load("runtime-install.cjs").ensurePackagedRuntime({
      app: { isPackaged: true, getVersion: () => "2.0.3" }, coreHome, resourcesPath, allowMaterialization: false,
    }),
  };
}

for (const mutation of ["missing", "different"]) {
  test(`prepared runtime rejects ${mutation} upload frontend despite identical manifests`, () => {
    const fixture = preparedRuntime(mutation);
    let result, failure;
    try { result = fixture.invoke(); } catch (error) { failure = error; }
    assert.deepEqual(fixture.writes, []);
    assert.equal(fixture.unchanged(), true);
    assert.equal(fixture.descriptors.size, 0);
    assert.equal(result, undefined, "candidate reuse must not admit the mismatched frontend");
    assert.equal(failure?.code, "installed_payload_mismatch");
    const rows = mutation === "missing" ? failure.details.missing : failure.details.mismatched.map(row => row.relativePath);
    assert.ok(rows.includes("app/workbench/app.js"));
  });
}

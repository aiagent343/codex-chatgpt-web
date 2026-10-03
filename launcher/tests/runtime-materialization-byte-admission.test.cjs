"use strict";
// Actual production modules; payload operations use an explicit memory-only port.
// Neither case permits a rename, native copy, executable launch, or installation.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

for (const cleanupFails of [false, true]) {
  test(`materialization rejects copied byte divergence before cutover; cleanupFails=${cleanupFails}`, t => {
    const root = path.resolve("materialization-byte-memory-only");
    const resourcesPath = path.join(root, "resources"), source = path.join(resourcesPath, "runtime");
    const coreHome = path.join(root, "core"), versionsRoot = path.join(coreHome, "versions");
    const destination = path.join(versionsRoot, `2.0.3-${process.platform}-${process.arch}`);
    const files = new Map(), directories = new Set(), descriptors = new Map(), events = [];
    let descriptorSequence = 0, temporary;
    const cleanupError = new Error("injected memory-only temporary cleanup failure");
    const norm = file => path.resolve(file);
    const under = (file, directory) => file === directory || file.startsWith(directory + path.sep);
    function add(file, bytes) {
      files.set(norm(file), Buffer.from(bytes));
      for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
        directories.add(directory);
        if (directory === path.dirname(directory)) break;
      }
    }
    const manifest = { schemaVersion: 1, appVersion: "2.0.3", platform: process.platform,
      arch: process.arch, buildId: "5".repeat(64), bundleId: "6".repeat(64) };
    for (const [name, bytes] of Object.entries({
      "manifest.json": JSON.stringify(manifest),
      [`runtime/${process.platform === "win32" ? "bun.exe" : "bun"}`]: "inert-runtime",
      "app/cli.js": "inert-cli", "app/browser-helper.cjs": "inert-helper",
      "app/workbench/index.html": "inert-index", "app/workbench/app.js": "inert-page",
      "app/workbench/styles.css": "inert-style", "app/workbench/tool-view.js": "inert-tools",
      "app/workbench/mission-state.js": "inert-mission", "app/workbench/approval-state.js": "inert-approval",
    })) add(path.join(source, name), bytes);
    const sourceSnapshot = () => JSON.stringify([...files].filter(([file]) => under(file, source)));
    const original = sourceSnapshot();
    function stat(file) {
      file = norm(file);
      if (!files.has(file) && !directories.has(file)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { isFile: () => files.has(file), isDirectory: () => directories.has(file),
        isSymbolicLink: () => false, size: files.get(file)?.length ?? 0, mode: 0o755 };
    }
    const io = new Proxy({
      existsSync: file => files.has(norm(file)) || directories.has(norm(file)),
      statSync: stat,
      readFileSync(file, encoding) {
        assert.ok(files.has(norm(file)), `memory file absent: ${file}`);
        const bytes = files.get(norm(file));
        return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
      },
      readdirSync(directory, options) {
        assert.equal(options.withFileTypes, true);
        return [...new Set([...directories, ...files.keys()])]
          .filter(file => file !== norm(directory) && path.dirname(file) === norm(directory))
          .map(file => ({ name: path.basename(file), ...stat(file) }));
      },
      openSync(file, flags) {
        assert.equal(flags, "r");
        assert.ok(files.has(norm(file)));
        const id = ++descriptorSequence;
        descriptors.set(id, { bytes: files.get(norm(file)), offset: 0 });
        return id;
      },
      readSync(id, buffer, offset, length, position) {
        assert.equal(position, null);
        const descriptor = descriptors.get(id);
        assert.ok(descriptor);
        const size = Math.min(length, descriptor.bytes.length - descriptor.offset);
        descriptor.bytes.copy(buffer, offset, descriptor.offset, descriptor.offset + size);
        descriptor.offset += size;
        return size;
      },
      closeSync(id) { assert.ok(descriptors.delete(id)); },
      mkdirSync(directory) {
        assert.equal(norm(directory), versionsRoot);
        events.push("memory-mkdir"); directories.add(versionsRoot);
      },
      cpSync(from, to, options) {
        assert.equal(from, source);
        assert.ok(to.startsWith(destination + ".tmp-"));
        assert.deepEqual(options, { recursive: true, errorOnExist: true, force: false });
        assert.equal(temporary, undefined);
        temporary = to; events.push("memory-copy-and-corrupt");
        for (const [file, bytes] of [...files]) {
          if (under(file, source)) add(path.join(to, path.relative(source, file)), bytes);
        }
        // Same size, same manifest/core files, different page byte.
        files.get(path.join(to, "app/workbench/app.js"))[0] ^= 1;
      },
      rmSync(directory, options) {
        assert.deepEqual(options, { recursive: true, force: true });
        assert.ok(directory === temporary || directory === destination);
        events.push(directory === temporary ? "memory-cleanup-temporary" : "memory-cleanup-destination");
        if (directory === temporary && cleanupFails) throw cleanupError;
        for (const file of files.keys()) if (under(file, directory)) files.delete(file);
        for (const child of directories) if (under(child, directory)) directories.delete(child);
      },
    }, { get(target, key) {
      if (Object.hasOwn(target, key)) return target[key];
      return () => { events.push(`denied-${String(key)}`); throw new Error(`Forbidden payload operation: ${String(key)}`); };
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
          events.push("denied-rename"); throw new Error("Cutover forbidden by memory port");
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
        app: { isPackaged: true, getVersion: () => "2.0.3" }, coreHome, resourcesPath,
      });
    } catch (error) { failure = error; }
    t.diagnostic(JSON.stringify({ events, memoryDescriptorsOpened: descriptorSequence,
      failure: failure?.message, code: failure?.code, cause: failure?.cause?.code,
      errors: failure?.errors?.map(error => error.message) }));
    assert.equal(result, undefined);
    assert.equal(descriptors.size, 0);
    assert.equal(sourceSnapshot(), original);
    assert.equal(io.existsSync(destination), false);
    assert.deepEqual(events, ["memory-mkdir", "memory-copy-and-corrupt", "memory-cleanup-temporary"]);
    assert.ok(descriptorSequence > 0, "actual integrity module must hash the memory payload");
    const primary = cleanupFails ? failure?.cause : failure;
    assert.equal(primary?.code, "installed_payload_mismatch");
    assert.deepEqual(primary.details.mismatched.map(record => record.relativePath), ["app/workbench/app.js"]);
    assert.equal(primary.details.mismatched[0].payload.bytes, primary.details.mismatched[0].installed.bytes);
    if (cleanupFails) {
      assert.ok(failure instanceof AggregateError);
      assert.deepEqual(failure.errors, [primary, cleanupError]);
      assert.ok(io.existsSync(temporary), "failed cleanup retains the memory evidence");
    } else {
      assert.equal(io.existsSync(temporary), false);
    }
  });
}

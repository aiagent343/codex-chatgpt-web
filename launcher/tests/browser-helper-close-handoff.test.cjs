const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const test = require("node:test");

const flush = () => new Promise(resolve => setImmediate(resolve));

// Complete production modules with explicit process/IO ports. No real helper/browser.
function fixture(exitBeforeCleanup) {
  const calls = { spawns: 0, shutdowns: 0, kills: 0 };
  const children = [], logs = [], timers = new Map(), files = new Map();
  let nextTimer = 0;
  const deny = () => { throw new Error("Real native/network port forbidden"); };
  const exit = child => { child.exitCode = 0; child.emit("exit", 0, null); };
  const readiness = { authenticated: true, composerReady: true, modelSelectorReady: true,
    url: "https://chatgpt.com/?temporary-chat=true" };
  const fakeSpawn = () => {
    calls.spawns++;
    const child = new EventEmitter();
    child.exitCode = null; child.signalCode = null;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin = new Writable({ write(bytes, _encoding, done) {
      const message = JSON.parse(String(bytes));
      if (message.type === "shutdown") {
        calls.shutdowns++;
        queueMicrotask(() => exit(child));
      } else queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ type: "result", id: message.id, readiness }) + "\n");
        if (exitBeforeCleanup) exit(child);
      });
      done();
    } });
    child.kill = () => { calls.kills++; throw new Error("Unexpected termination of exited fixture"); };
    children.push(child);
    queueMicrotask(() => child.stdout.write('{"type":"ready"}\n'));
    return child;
  };
  const load = (name, ports) => {
    const filename = path.join(__dirname, "../electron", name), module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module, exports: module.exports, process, Buffer, AbortController, URL, console,
      setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
      clearTimeout: id => timers.delete(id),
      require: name => {
        if (Object.hasOwn(ports, name)) return ports[name];
        if (["node:crypto", "node:path", "node:readline"].includes(name)) return require(name);
        throw new Error(`Unexpected module port: ${name}`);
      },
    }, { filename });
    return module.exports;
  };
  const verification = load("browser-helper-verifier.cjs", { "node:child_process": { spawn: fakeSpawn } });
  const { SystemBrowserHost } = load("system-browser.cjs", {
    "node:fs": { readFileSync: key => { if (!files.has(key)) throw new Error("ENOENT"); return files.get(key); },
      rmSync: key => files.delete(key) },
    "node:http": {}, "node:net": {}, "node:child_process": { spawn: deny, spawnSync: deny },
    "./atomic-file.cjs": { writePrivateFileAtomic: (key, value) => files.set(key, value) },
    "./system-browser-ownership.cjs": { readSystemBrowserOwnership: deny, inspectSystemBrowserSession: deny },
    "./browser-helper-verifier.cjs": verification,
  });
  const host = new SystemBrowserHost({ descriptorPath: "/fixture/descriptor", control: {},
    helper: { executable: "/fixture/node", script: "/fixture/helper" },
    logger: { info: (event, detail) => logs.push({ event, detail }), warn() {}, error() {} },
    browserProcess: { debugPort: 12345, profilePath: "/fixture/profile", browser: { executable: "/fixture/chrome" },
      snapshot: () => ({ executable: "/fixture/chrome", profilePath: "/fixture/profile", launched: true }),
      assertLiveOwnedSession: async () => {} },
  });
  const close = () => { for (const child of children) { child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); } };
  const expireCleanup = async () => {
    const pending = [...timers.entries()].find(([, timer]) => timer.ms === 500);
    if (pending) { timers.delete(pending[0]); pending[1].fn(); await flush(); }
    return Boolean(pending);
  };
  return { host, calls, children, logs, readiness, close, expireCleanup, timers };
}

test("actual auth host waits through already-exited helper tail output until close", async () => {
  const f = fixture(true);
  let settled = false;
  const operation = f.host.confirmManualAuthentication("fixture app").then(value => {
    settled = true; return value;
  }, error => { settled = true; return error; });
  try {
    await flush();
    const before = { settled, authenticated: f.host.state.authenticated,
      busy: f.host.manualOperation !== null, spawns: f.calls.spawns, kills: f.calls.kills };
    f.children[0].stderr.write("tail-before-close\n");
    f.close();
    const result = await operation;
    const observed = { before, tailRead: f.logs.some(row => row.detail?.message === "tail-before-close"),
      authenticatedAfterClose: result.authenticated, busyAfterClose: f.host.manualOperation !== null };
    console.log(JSON.stringify(observed));
    assert.deepEqual(observed, { before: { settled: false, authenticated: false, busy: true, spawns: 1, kills: 0 },
      tailRead: true, authenticatedAfterClose: true, busyAfterClose: false });
    assert.equal(f.timers.size, 0);
  } finally { f.close(); }
});

test("exit during cleanup without close preserves result and host quarantine after wait expires", async () => {
  const f = fixture(false);
  const operation = f.host.confirmManualAuthentication("fixture app").catch(error => error);
  try {
    await flush();
    const waitedForClose = await f.expireCleanup();
    const first = await operation;
    f.close();
    const repeated = await f.host.confirmManualAuthentication("fixture app").catch(error => error);
    const observed = { waitedForClose, code: first.code ?? null, sameFailure: first === repeated,
      spawns: f.calls.spawns, kills: f.calls.kills, authenticated: f.host.state.authenticated,
      busy: f.host.manualOperation !== null, resultRetained: first.verificationResult?.authenticated === true };
    console.log(JSON.stringify(observed));
    assert.deepEqual(observed, { waitedForClose: true, code: "BROWSER_HELPER_CLEANUP_UNCONFIRMED",
      sameFailure: true, spawns: 1, kills: 0, authenticated: false, busy: true, resultRetained: true });
    assert.equal(first.helperProcess, f.children[0]);
    assert.match(first.errors[0].message, /stdio.*close/);
    assert.equal(f.timers.size, 0);
  } finally { f.close(); }
});

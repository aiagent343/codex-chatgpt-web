const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const test = require("node:test");
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(closeVerification) {
  const calls = { auth: 0, verify: 0, kills: 0 };
  const children = [], files = new Map(), timers = new Map();
  let timerId = 0;
  const deny = () => { throw new Error("Native/network port forbidden"); };
  const close = child => {
    if (child.fixtureClosed) return;
    child.fixtureClosed = true;
    child.exitCode = 0; child.emit("exit", 0, null);
    child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
  };
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.exitCode = null; child.signalCode = null;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin = new Writable({ write(bytes, _encoding, done) {
      const message = JSON.parse(String(bytes));
      if (message.type === "shutdown") queueMicrotask(() => close(child));
      else {
        child.mode = message.type;
        if (message.type === "verify") calls.verify++; else calls.auth++;
        queueMicrotask(() => {
          const result = message.type === "verify" ? { text: message.config.appName } : {
            readiness: { authenticated: true, composerReady: true, modelSelectorReady: true, url: "https://chatgpt.com/" },
          };
          child.stdout.write(JSON.stringify({ type: "result", id: message.id, ...result }) + "\n");
          if (message.type === "verify" && !closeVerification) {
            child.exitCode = 0; child.emit("exit", 0, null);
          }
        });
      }
      done();
    } });
    child.kill = () => { calls.kills++; throw new Error("Native termination forbidden"); };
    children.push(child);
    queueMicrotask(() => child.stdout.write('{"type":"ready"}\n'));
    return child;
  };
  const load = (name, ports) => {
    const filename = path.join(__dirname, "../electron", name), module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module, exports: module.exports, process, Buffer, URL, AbortController,
      setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
      clearTimeout: id => timers.delete(id),
      require: name => {
        if (Object.hasOwn(ports, name)) return ports[name];
        if (["node:path", "node:crypto", "node:readline"].includes(name)) return require(name);
        throw new Error(`Unexpected module port: ${name}`);
      },
    }, { filename });
    return module.exports;
  };
  const verifier = load("browser-helper-verifier.cjs", { "node:child_process": { spawn: fakeSpawn } });
  const { SystemBrowserHost } = load("system-browser.cjs", {
    "node:fs": { readFileSync: key => { if (!files.has(key)) throw new Error("ENOENT"); return files.get(key); }, rmSync: key => files.delete(key) },
    "node:http": {}, "node:net": {}, "node:child_process": { spawn: deny, spawnSync: deny },
    "./atomic-file.cjs": { writePrivateFileAtomic: (key, value) => files.set(key, value) },
    "./system-browser-ownership.cjs": { readSystemBrowserOwnership: deny, inspectSystemBrowserSession: deny },
    "./browser-helper-verifier.cjs": verifier,
  });
  const host = new SystemBrowserHost({ descriptorPath: "/fixture/descriptor", control: {},
    helper: { executable: "/fixture/node", script: "/fixture/helper" },
    logger: { info() {}, warn() {}, error() {} },
    browserProcess: { debugPort: 12345, profilePath: "/fixture/profile", browser: { executable: "/fixture/chrome" },
      snapshot: () => ({ executable: "/fixture/chrome", profilePath: "/fixture/profile", launched: true }),
      assertLiveOwnedSession: async () => {} },
  });
  host.setState({ authenticated: true, authState: "AUTH_READY" });
  const expireCleanup = async () => {
    await flush();
    for (const [id, timer] of [...timers]) if (timer.ms === 5000) { timers.delete(id); timer.fn(); }
    await flush();
  };
  return { host, calls, children, closeAll: () => children.forEach(close), expireCleanup, timers };
}

test("ordinary connector verification retains one original operation through unconfirmed cleanup", async () => {
  const f = fixture(false);
  const invoke = name => f.host.verifyConnector(name).catch(error => error);
  try {
    const firstOperation = invoke("fixture connector");
    await flush();
    const secondOperation = invoke("fixture connector");
    let turnAdmitted = false;
    try { f.host.beginTurn("fixture-turn", false, 1); turnAdmitted = true; }
    catch {}
    if (turnAdmitted) await f.host.endTurn("fixture-turn", 1, "completed", false);
    await f.expireCleanup();
    const first = await firstOperation, second = await secondOperation;
    f.closeAll();
    const repeatedOperation = invoke("fixture connector");
    await f.expireCleanup();
    const repeated = await repeatedOperation;
    const authAfter = await f.host.confirmManualAuthentication("fixture app").catch(error => error);
    const observed = { turnAdmitted, sameConcurrent: first === second, sameAfterClose: first === repeated,
      code: first.code ?? null, auth: f.calls.auth, verify: f.calls.verify, kills: f.calls.kills,
      authReadmitted: authAfter.authenticated === true, busy: f.host.manualOperation !== null,
      resultRetained: first.verificationResult?.appName === "fixture connector" };
    console.log(JSON.stringify(observed));
    assert.deepEqual(observed, { turnAdmitted: false, sameConcurrent: true, sameAfterClose: true,
      code: "BROWSER_HELPER_CLEANUP_UNCONFIRMED", auth: 1, verify: 1, kills: 0,
      authReadmitted: false, busy: true, resultRetained: true });
    assert.equal(first.helperProcess, f.children.find(child => child.mode === "verify"));
    const different = await invoke("different connector");
    assert.match(different.message, /busy|another connector/i);
  } finally { f.closeAll(); }
});

test("normally closed connector verification releases host for a later distinct request", async () => {
  const f = fixture(true);
  try {
    const first = await f.host.verifyConnector("first connector");
    const second = await f.host.verifyConnector("second connector");
    assert.equal(first.appName, "first connector");
    assert.equal(second.appName, "second connector");
    assert.equal(f.host.manualOperation, null);
    assert.equal(f.host.connectorVerificationOperation ?? null, null);
    assert.deepEqual(f.calls, { auth: 2, verify: 2, kills: 0 });
    assert.equal(f.timers.size, 0);
  } finally { f.closeAll(); }
});

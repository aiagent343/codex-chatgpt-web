const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const test = require("node:test");

// Full production modules, no real child, browser, CDP, native ownership or descriptor IO.
function fixture() {
  const calls = { spawns: 0, shutdowns: 0, refusedKills: 0, retries: 0, opens: 0 };
  const children = [];
  const failures = [];
  const files = new Map();
  const deny = () => { throw new Error("Real native/network port forbidden"); };
  function fakeSpawn() {
    calls.spawns++;
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write(bytes, _encoding, done) {
      const message = JSON.parse(String(bytes));
      if (message.type === "shutdown") calls.shutdowns++;
      else queueMicrotask(() => child.stdout.write(JSON.stringify({
        type: "error", id: message.id, message: "ChatGPT manual-auth readiness timed out",
      }) + "\n"));
      done();
    } });
    child.kill = () => { calls.refusedKills++; return false; };
    children.push(child);
    queueMicrotask(() => child.stdout.write('{"type":"ready"}\n'));
    return child;
  }
  const load = (name, ports) => {
    const filename = path.join(__dirname, "../electron", name);
    const module = { exports: {} };
    const context = vm.createContext({
      module, exports: module.exports, process, Buffer, AbortController, console,
      // Only the cooperative cleanup interval is shortened; no hard watchdog claim.
      setTimeout: (fn, ms) => setTimeout(fn, ms === 500 ? 1 : ms), clearTimeout,
      require: name => {
        if (Object.hasOwn(ports, name)) return ports[name];
        if (["node:crypto", "node:path", "node:readline"].includes(name)) return require(name);
        throw new Error(`Unexpected module port: ${name}`);
      },
    });
    vm.runInContext(fs.readFileSync(filename, "utf8"), context, { filename });
    return module.exports;
  };
  const verification = load("browser-helper-verifier.cjs", {
    "node:child_process": { spawn: fakeSpawn },
  });
  const { SystemBrowserHost } = load("system-browser.cjs", {
    "node:fs": {
      readFileSync: key => { if (!files.has(key)) throw new Error("ENOENT"); return files.get(key); },
      rmSync: key => files.delete(key),
    },
    "node:http": {}, "node:net": {},
    "node:child_process": { spawn: deny, spawnSync: deny },
    "./atomic-file.cjs": { writePrivateFileAtomic: (key, value) => files.set(key, value) },
    "./system-browser-ownership.cjs": { readSystemBrowserOwnership: deny, inspectSystemBrowserSession: deny },
    "./browser-helper-verifier.cjs": verification,
  });
  const host = new SystemBrowserHost({
    descriptorPath: "/fixture/descriptor.json", control: {},
    helper: { executable: "/fixture/node", script: "/fixture/helper.cjs" },
    logger: { info() {}, warn() {}, error() {} },
    wait: async () => { calls.retries++; },
    browserProcess: {
      debugPort: 12345, profilePath: "/fixture/profile", browser: { executable: "/fixture/chrome" },
      snapshot: () => ({ executable: "/fixture/chrome", profilePath: "/fixture/profile", launched: true }),
      open: async () => { calls.opens++; return { remoteDebugAddress: "fixture-only", initialNavigationCount: 0 }; },
      assertLiveOwnedSession: async () => {},
    },
  });
  const verify = host.verifyManualAuthReadinessWithBrowserHelper;
  host.verifyManualAuthReadinessWithBrowserHelper = options => verify(options).catch(error => {
    failures.push(error);
    throw error;
  });
  const closeLate = () => {
    for (const child of children) {
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.stdout.end(); child.stderr.end();
      child.emit("close", 0, null);
    }
  };
  return { host, calls, children, failures, closeLate };
}

test("actual auth refresh quarantines unconfirmed helper cleanup across retry and late close", async () => {
  const f = fixture();
  try {
    const state = await f.host.refreshAuthentication("fixture app");
    const first = f.failures[0];
    const beforeLate = await f.host.confirmManualAuthentication("fixture app").catch(error => error);
    f.closeLate();
    const afterLate = await f.host.confirmManualAuthentication("fixture app").catch(error => error);
    const observed = {
      spawns: f.calls.spawns, shutdowns: f.calls.shutdowns, refusedKills: f.calls.refusedKills,
      retries: f.calls.retries, authenticated: state.authenticated,
      retainedOperation: f.host.authConfirmationOperation !== null,
      retainedManualOperation: f.host.manualOperation !== null,
      sameFailureBeforeLate: beforeLate === first, sameFailureAfterLate: afterLate === first,
      failureCode: first?.code ?? null,
    };
    console.log(JSON.stringify(observed));
    assert.deepEqual(observed, {
      spawns: 1, shutdowns: 1, refusedKills: 1, retries: 0, authenticated: false,
      retainedOperation: true, retainedManualOperation: true,
      sameFailureBeforeLate: true, sameFailureAfterLate: true,
      failureCode: "BROWSER_HELPER_CLEANUP_UNCONFIRMED",
    });
    assert.equal(first.helperProcess, f.children[0]);
    assert.match(first.errors[0].message, /readiness timed out/);
    assert.match(first.errors[1].message, /refused termination/);
  } finally { f.closeLate(); }
});

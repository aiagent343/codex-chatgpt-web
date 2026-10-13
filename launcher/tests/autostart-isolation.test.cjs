"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const directory = path.join(__dirname, "../electron");
const main = fs.readFileSync(path.join(directory, "main.cjs"), "utf8");
const autostartSource = fs.readFileSync(path.join(directory, "autostart.cjs"), "utf8");
const stateSource = fs.readFileSync(path.join(directory, "state.cjs"), "utf8");

// Real modules/call sites with memory-only OS and storage boundaries. No Electron,
// registry, login item, process, socket, external page, or real user state is used.
function fixture(env = {}, { platform = "win32", saved = null, osEnabled = false, deferred = false } = {}) {
  const osCalls = [], stateWrites = [], memory = new Map();
  if (saved) memory.set("candidate-state", JSON.stringify({ version: 1, ...saved }));
  let enabled = osEnabled, setterWorks = true;
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const denied = new Proxy({}, { get: () => deny });
  const app = { isPackaged: true,
    getLoginItemSettings(options) { osCalls.push({ kind: "read", options }); return { openAtLogin: enabled }; },
    setLoginItemSettings(options) { osCalls.push({ kind: "write", options }); if (setterWorks) enabled = options.openAtLogin; },
  };
  const autostartContext = vm.createContext({ module: { exports: {} }, Error,
    process: { platform, env },
    require(name) {
      if (name === "node:fs" || name === "node:os") return denied;
      if (name === "node:path") return path;
      if (name === "./atomic-file.cjs") return { writePrivateFileAtomic: deny };
      throw new Error("unexpected dependency " + name);
    } });
  vm.runInContext(autostartSource, autostartContext);
  const api = autostartContext.module.exports;
  const stateContext = vm.createContext({ module: { exports: {} }, structuredClone, Error,
    require(name) {
      if (name === "node:fs") return { readFileSync(file) {
        assert.equal(file, "candidate-state");
        if (!memory.has(file)) throw new Error("synthetic missing state");
        return memory.get(file);
      } };
      assert.equal(name, "./atomic-file.cjs");
      return { writePrivateFileAtomic(file, text) {
        assert.equal(file, "candidate-state"); stateWrites.push(JSON.parse(text)); memory.set(file, text);
      } };
    } });
  vm.runInContext(stateSource, stateContext);
  const stateStore = stateContext.module.exports.createStateStore("candidate-state");
  const handlers = new Map();
  const context = vm.createContext({ ...api, app, stateStore, Error,
    startupPolicy: { deferred }, logger: { info() {} },
    handle: (channel, callback) => handlers.set(channel, callback),
  });
  function runSlice(begin, end) {
    const start = main.indexOf(begin), stop = main.indexOf(end, start);
    assert(start >= 0 && stop > start); vm.runInContext(main.slice(start, stop), context);
  }
  runSlice("function validateLanguage(", "function validateBounds(");
  runSlice('  handle("launcher:complete-onboarding",', '  handle("launcher:open-external",');
  runSlice('  handle("launcher:autostart",', '  handle("launcher:set-preference",');
  return { api, app, osCalls, stateWrites, stateStore,
    osEnabled: () => enabled, failSetter: () => { setterWorks = false; },
    startup() { runSlice("  const autostart = getAutostart(app);", "  const logger = createLogger({"); },
    complete(language = "zh-CN") { return handlers.get("launcher:complete-onboarding")(null, language); },
    toggle(value) { return handlers.get("launcher:autostart")(null, value); },
  };
}

test("explicit autostart disable never reads or changes the OS and refuses enable", () => {
  const f = fixture({ CODEX_WEB_GPT_DISABLE_AUTOSTART: "1" }, { osEnabled: true });
  const status = f.api.getAutostart(f.app);
  assert.equal(status.supported, false); assert.equal(status.enabled, false);
  assert.equal(f.api.setAutostart(f.app, false).enabled, false);
  assert.throws(() => f.api.setAutostart(f.app, true), /CODEX_WEB_GPT_DISABLE_AUTOSTART/);
  assert.equal(f.osCalls.length, 0); assert.equal(f.osEnabled(), true, "must not disable a pre-existing OS login item");
});

test("ordinary first startup, onboarding and settings cannot enable autostart under the opt-out", () => {
  const f = fixture({ CODEX_WEB_GPT_DISABLE_AUTOSTART: "1" });
  assert.equal(f.stateStore.read().autoStart, true, "normal persisted default is unchanged");
  f.startup();
  assert.equal(f.stateStore.read().autoStart, false, "the existing UI state must not claim enabled");
  assert.throws(() => f.complete(), /Open the GitHub and X pages/);
  // Flags represent existing UI preconditions in memory; no links are opened.
  f.stateStore.update({ githubOpened: true, xOpened: true });
  assert.equal(f.complete().onboardingComplete, true);
  const before = f.stateWrites.length;
  assert.throws(() => f.toggle(true), /CODEX_WEB_GPT_DISABLE_AUTOSTART/);
  assert.equal(f.stateWrites.length, before, "failed enable must not persist a successful preference");
  const off = f.toggle(false);
  assert.equal(off.state.autoStart, false); assert.equal(off.supported, false); assert.equal(off.enabled, false);
  assert.equal(f.osCalls.length, 0);
});

test("ordinary relaunch corrects only candidate state, never an existing OS login item", () => {
  const f = fixture({ CODEX_WEB_GPT_DISABLE_AUTOSTART: " 1 " }, {
    saved: { onboardingComplete: true, autoStart: true, language: "zh-CN" }, osEnabled: true,
  });
  f.startup();
  assert.equal(f.stateStore.read().autoStart, false); assert.equal(f.stateStore.read().language, "zh-CN");
  assert.equal(f.stateWrites.length, 1); assert.equal(f.osCalls.length, 0); assert.equal(f.osEnabled(), true);
});

test("invalid opt-out values fail closed before any OS call or state change", () => {
  for (const value of ["yes", "false", "2"]) {
    const f = fixture({ CODEX_WEB_GPT_DISABLE_AUTOSTART: value });
    assert.throws(() => f.startup(), /CODEX_WEB_GPT_DISABLE_AUTOSTART/);
    assert.throws(() => f.api.setAutostart(f.app, false), /CODEX_WEB_GPT_DISABLE_AUTOSTART/);
    assert.equal(f.osCalls.length + f.stateWrites.length, 0);
  }
});

test("deferred startup remains non-mutating under the explicit opt-out", () => {
  const f = fixture({ CODEX_WEB_GPT_DISABLE_AUTOSTART: "1" }, { deferred: true });
  f.startup();
  assert.equal(f.stateWrites.length + f.osCalls.length, 0);
  assert.equal(f.stateStore.read().autoStart, true, "deferred state must remain untouched");
});

test("opt-out prevents filesystem autostart access on other supported platforms too", () => {
  for (const platform of ["linux", "darwin"]) {
    const f = fixture({ CODEX_WEB_GPT_DISABLE_AUTOSTART: "1" }, { platform });
    assert.equal(f.api.getAutostart(f.app).supported, false);
    assert.equal(f.api.setAutostart(f.app, false).enabled, false);
    assert.throws(() => f.api.setAutostart(f.app, true), /CODEX_WEB_GPT_DISABLE_AUTOSTART/);
    assert.equal(f.osCalls.length, 0);
  }
});

test("unset, blank or zero preserves normal Windows behavior and failed OS verification", () => {
  for (const env of [{}, { CODEX_WEB_GPT_DISABLE_AUTOSTART: " " }, { CODEX_WEB_GPT_DISABLE_AUTOSTART: "0" }]) {
    const f = fixture(env);
    f.startup(); assert.equal(f.stateStore.read().autoStart, true);
    f.stateStore.update({ githubOpened: true, xOpened: true });
    f.complete(); assert.equal(f.osEnabled(), true);
    assert.equal(f.toggle(false).state.autoStart, false); assert.equal(f.osEnabled(), false);
    f.failSetter();
    assert.throws(() => f.toggle(true), /operating system did not enable/);
    assert.equal(f.stateStore.read().autoStart, false);
    assert.equal(f.osCalls.filter(call => call.kind === "write").length, 3);
  }
});

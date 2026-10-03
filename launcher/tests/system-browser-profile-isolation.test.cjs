"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

const systemSource = fs.readFileSync(path.join(__dirname, "../electron/system-browser.cjs"), "utf8");
const mainSource = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");
const localRoot = "Z:\\synthetic-only\\existing-user\\AppData\\Local";
const candidateRoot = "Z:\\synthetic-only\\candidate";
const candidateProfile = path.win32.join(candidateRoot, "专用浏览器");
const descriptor = path.win32.join(candidateRoot, "core", "runtime", "launcher-browser.json");
const browserExe = "Z:\\synthetic-only\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

// Evaluate the complete production module. No native process, network, actual
// profile, real Electron instance or authentication operation can be reached.
function fixture(extraEnv = {}, claimPresent = false) {
  const calls = [], forbidden = [];
  const deny = (...args) => { forbidden.push(args); throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const unavailable = new Proxy({}, { get: () => deny });
  const env = { LOCALAPPDATA: localRoot, PROGRAMFILES: "Z:\\synthetic-only\\Program Files",
    CODEX_CHATGPT_WEB_HOME: path.win32.join(candidateRoot, "core"),
    CODEX_WEB_GPT_LAUNCHER_DATA_DIR: path.win32.join(candidateRoot, "ui"), ...extraEnv };
  const io = new Proxy({
    existsSync(filename) {
      calls.push({ operation: "exists", filename });
      return filename === browserExe || (claimPresent && filename === path.win32.join(candidateProfile, ".zhiluopan-browser-launch-claim.json"));
    },
    readFileSync(filename) {
      calls.push({ operation: "read", filename });
      throw Object.assign(new Error("synthetic absent file"), { code: "ENOENT" });
    },
  }, { get: (target, key) => target[key] || deny });
  const context = vm.createContext({ module: { exports: {} }, Error, Buffer,
    process: { env, platform: "win32", pid: 1, execPath: "synthetic-electron.exe" },
    setTimeout: deny, clearTimeout: deny,
    require(name) {
      if (name === "node:path") return path.win32;
      if (name === "node:crypto") return crypto;
      if (name === "node:fs") return io;
      assert(["node:http", "node:net", "node:child_process", "./atomic-file.cjs",
        "./system-browser-ownership.cjs", "./browser-helper-verifier.cjs"].includes(name));
      return unavailable;
    },
  });
  new vm.Script(systemSource, { filename: "actual-system-browser.cjs" }).runInContext(context);
  const exports = context.module.exports;
  function hostFromOrdinaryFactory() {
    const start = mainSource.indexOf("function createConfiguredBrowserHost(mode, logger) {");
    const end = mainSource.indexOf("function registerIpc(", start);
    assert(start >= 0 && end > start);
    Object.assign(context, exports, {
      BROWSER_DESCRIPTOR_PATH: descriptor, BROWSER_HELPER_PATH: "synthetic-helper.cjs",
      browserControl: { descriptor: () => ({ endpoint: "synthetic-only", token: "not-a-real-token" }) },
      lifecycle: null, MANUAL_AUTH_SAFE_MODE: true, send: deny,
      BrowserHost: deny,
    });
    return new vm.Script(mainSource.slice(start, end) + "\ncreateConfiguredBrowserHost(SYSTEM_CHROME_MODE, null);")
      .runInContext(context);
  }
  return { exports, env, calls, forbidden, hostFromOrdinaryFactory };
}

test("without a profile override the existing default remains unchanged", () => {
  const f = fixture();
  const legacy = path.win32.join(localRoot, "ZhiluopanAI", "ModelBrowserProfile");
  for (const extra of [{}, { CODEX_WEB_GPT_MODEL_BROWSER_PROFILE: "  " },
    { CODEX_CHATGPT_WEB_HOME: "Z:\\different-core", CODEX_WEB_GPT_LAUNCHER_DATA_DIR: "Z:\\different-ui" }]) {
    assert.equal(f.exports.systemBrowserProfilePath({ ...f.env, ...extra }), legacy);
  }
  assert.equal(f.forbidden.length, 0);
});

test("an explicit absolute profile override is independent of LOCALAPPDATA", () => {
  const f = fixture();
  for (const root of [localRoot, "Z:\\other-user", undefined]) {
    assert.equal(f.exports.systemBrowserProfilePath({ LOCALAPPDATA: root,
      CODEX_WEB_GPT_MODEL_BROWSER_PROFILE: "  " + candidateProfile + "  " }), candidateProfile);
  }
  assert.equal(f.forbidden.length, 0);
});

test("relative profile overrides fail closed instead of silently using the shared profile", () => {
  const f = fixture();
  for (const value of ["relative-profile", "..\\profile", "Z:relative-profile"]) {
    assert.throws(() => f.exports.systemBrowserProfilePath({ ...f.env,
      CODEX_WEB_GPT_MODEL_BROWSER_PROFILE: value }), /absolute/i);
  }
  assert.equal(f.forbidden.length, 0);
});

test("ordinary main factory propagates the profile to session paths and browser arguments", () => {
  const f = fixture({ CODEX_WEB_GPT_MODEL_BROWSER_PROFILE: candidateProfile });
  const host = f.hostFromOrdinaryFactory();
  const browser = host.browserProcess;
  assert.equal(browser.profilePath, candidateProfile);
  assert.equal(browser.browser.executable, browserExe);
  assert.equal(browser.env.LOCALAPPDATA, localRoot);
  assert.equal(browser.sessionPath, path.win32.join(candidateProfile, ".zhiluopan-system-browser.json"));
  assert.equal(browser.launchClaimPath, path.win32.join(candidateProfile, ".zhiluopan-browser-launch-claim.json"));
  assert.equal(browser.readPersistedSession(), null);
  const args = f.exports.systemBrowserArguments({ debugPort: 12345, profilePath: browser.profilePath, initialNavigation: false });
  assert(args.includes("--user-data-dir=" + candidateProfile));
  assert.equal(host.snapshot().browserProfilePath, candidateProfile);
  assert.deepEqual(f.calls.filter(call => call.operation === "read").map(call => call.filename), [descriptor, browser.sessionPath]);
  assert.equal(f.forbidden.length, 0);
});

test("profile isolation preserves the UNKNOWN launch claim refusal before ownership or launch", async () => {
  const f = fixture({ CODEX_WEB_GPT_MODEL_BROWSER_PROFILE: candidateProfile }, true);
  const host = f.hostFromOrdinaryFactory();
  assert.equal(host.browserProcess.profilePath, candidateProfile);
  await assert.rejects(host.browserProcess.restorePersistedSession(), /UNKNOWN.*replay/i);
  assert.equal(f.calls.filter(call => call.operation === "read").length, 1);
  assert.equal(f.forbidden.length, 0);
});

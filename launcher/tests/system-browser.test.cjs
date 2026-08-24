const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  ELECTRON_EMBEDDED_MODE,
  SYSTEM_CHROME_MODE,
  SystemBrowserHost,
  SystemBrowserProcess,
  findSystemBrowser,
  reserveLoopbackPort,
  systemBrowserArguments,
  systemBrowserProfilePath,
} = require("../electron/system-browser.cjs");

test("system browser discovery prefers Chrome Stable and explicitly falls back to Edge", () => {
  const candidates = [
    { family: "chrome", executable: "C:\\Chrome\\chrome.exe" },
    { family: "edge", executable: "C:\\Edge\\msedge.exe" },
  ];
  assert.deepEqual(findSystemBrowser({ candidates, existsSync: value => value.includes("Chrome") }), candidates[0]);
  assert.deepEqual(findSystemBrowser({ candidates, existsSync: value => value.includes("Edge") }), candidates[1]);
  assert.equal(findSystemBrowser({ candidates, existsSync: () => false }), null);
});

test("system browser uses a dedicated profile outside the user's default Chrome profile", () => {
  const profile = systemBrowserProfilePath({ LOCALAPPDATA: "C:\\Users\\PC\\AppData\\Local" });
  assert.equal(profile, "C:\\Users\\PC\\AppData\\Local\\ZhiluopanAI\\ModelBrowserProfile");
  assert.doesNotMatch(profile, /Google\\Chrome\\User Data/i);
});

test("system browser arguments are visible, loopback-only, persistent, and navigation-bounded", () => {
  const base = { debugPort: 43123, profilePath: "C:\\Private\\ModelBrowserProfile" };
  const initial = systemBrowserArguments({ ...base, initialNavigation: true });
  assert.ok(initial.includes("--remote-debugging-address=127.0.0.1"));
  assert.ok(initial.includes("--remote-debugging-port=43123"));
  assert.ok(initial.includes("--user-data-dir=C:\\Private\\ModelBrowserProfile"));
  assert.ok(initial.includes("--new-window"));
  assert.ok(initial.includes("https://chatgpt.com/"));
  assert.equal(initial.some(value => /headless|incognito/i.test(value)), false);
  const focus = systemBrowserArguments({ ...base, initialNavigation: false });
  assert.equal(focus.some(value => /^https?:/i.test(value)), false);
  assert.equal(focus.includes("--new-window"), false);
});

test("system browser obtains a dynamic port bound only to loopback", async () => {
  const port = await reserveLoopbackPort();
  assert.ok(Number.isInteger(port) && port > 0);
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zlp-system-browser-"));
  const descriptorPath = path.join(root, "launcher-browser.json");
  const processState = {
    browser: { family: "chrome", executable: "C:\\Chrome\\chrome.exe" },
    profilePath: "C:\\Private\\ModelBrowserProfile",
    debugPort: 43123,
    snapshot() {
      return {
        mode: SYSTEM_CHROME_MODE,
        executable: this.browser.executable,
        family: this.browser.family,
        profilePath: this.profilePath,
        remoteDebugAddress: `127.0.0.1:${this.debugPort}`,
        initialNavigationCount: 1,
        focusRequestCount: 0,
        launched: true,
      };
    },
    async open() { return this.snapshot(); },
    focus() { return this.snapshot(); },
  };
  const host = new SystemBrowserHost({
    descriptorPath,
    control: { endpoint: "http://127.0.0.1:43124", token: "a".repeat(48) },
    helper: { executable: process.execPath, script: __filename },
    logger: { info() {}, warn() {}, error() {} },
    browserProcess: processState,
  });
  return { root, descriptorPath, host };
}

test("manual-auth safe mode starts with zero worker, CDP, probe, navigation, reload, and retry", () => {
  const item = fixture();
  try {
    const state = item.host.snapshot();
    assert.equal(state.browserMode, SYSTEM_CHROME_MODE);
    assert.equal(state.browserWorkerStarts, 0);
    assert.equal(state.cdpAttaches, 0);
    assert.equal(state.backendReadinessProbes, 0);
    assert.equal(state.automaticNavigationCount, 0);
    assert.equal(state.automaticReloadCount, 0);
    assert.equal(state.automaticRetryCount, 0);
    assert.equal(fs.existsSync(item.descriptorPath), false);
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("one auth confirmation performs one readiness attach and accepts subscription metadata failure", async () => {
  const item = fixture();
  try {
    let calls = 0;
    item.host.verifyManualAuthReadinessWithBrowserHelper = async () => {
      calls += 1;
      return {
        authenticated: true,
        composerReady: true,
        modelSelectorReady: true,
        subscriptionMetadataTransient: true,
        url: "https://chatgpt.com/",
      };
    };
    const state = await item.host.confirmManualAuthentication("智罗盘AI");
    assert.equal(calls, 1);
    assert.equal(state.authState, "AUTH_READY");
    assert.equal(state.authenticated, true);
    assert.equal(state.postAuthAttachCount, 1);
    assert.equal(state.cdpAttaches, 1);
    assert.equal(state.automaticNavigationCount, 0);
    assert.equal(JSON.parse(fs.readFileSync(item.descriptorPath, "utf8")).browserMode, SYSTEM_CHROME_MODE);
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("a security challenge disconnects without navigation, reload, or retry", async () => {
  const item = fixture();
  try {
    item.host.verifyManualAuthReadinessWithBrowserHelper = async () => {
      throw new Error("AUTOMATION_TRIGGERED_SECURITY_CHALLENGE");
    };
    await assert.rejects(item.host.confirmManualAuthentication("智罗盘AI"), /SECURITY_CHALLENGE/);
    const state = item.host.snapshot();
    assert.equal(state.authState, "MANUAL_AUTH_REQUIRED");
    assert.equal(state.automaticNavigationCount, 0);
    assert.equal(state.automaticReloadCount, 0);
    assert.equal(state.automaticRetryCount, 0);
    assert.equal(fs.existsSync(item.descriptorPath), false);
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("system Chrome is default while embedded Electron remains an explicit rollback mode", () => {
  assert.equal(SYSTEM_CHROME_MODE, "SYSTEM_CHROME");
  assert.equal(ELECTRON_EMBEDDED_MODE, "ELECTRON_EMBEDDED");
});

test("a user open launches visible Chrome once and a focus request performs no navigation", async () => {
  const calls = [];
  const child = { once() {} };
  const processHost = new SystemBrowserProcess({
    env: { LOCALAPPDATA: "C:\\Private" },
    findBrowser: () => ({ family: "chrome", executable: "C:\\Chrome\\chrome.exe" }),
    spawnProcess: (executable, args, options) => {
      calls.push({ executable, args, options });
      return child;
    },
  });
  await processHost.open();
  processHost.focus();
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes("https://chatgpt.com/"));
  assert.equal(calls[1].args.some(value => /^https?:/i.test(value)), false);
  assert.equal(calls[1].args.includes("--new-window"), false);
  assert.equal(calls[0].options.windowsHide, false);
  assert.equal(processHost.snapshot().initialNavigationCount, 1);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { BrowserHost } = require("../electron/browser-host.cjs");

function fixture(result, url = "https://chatgpt.com/?temporary-chat=true") {
  const calls = { probes: 0, revocations: 0 };
  const host = {
    manualAuthSafeMode: true, activeTraceId: null, manualOperation: null, authView: null,
    state: { authenticated: true, authState: "AUTH_READY" }, turnAdmissionReadyAt: Date.now(),
    view: { webContents: { isDestroyed: () => false, getURL: () => url,
      executeJavaScript: async () => { calls.probes++; return typeof result === "function" ? await result() : result; } } },
    logger: { info() {} },
    removeDescriptor() { calls.revocations++; },
    setState(patch) { this.state = { ...this.state, ...patch }; },
    snapshot() { return this.state; },
  };
  return { host, calls };
}

test("visible account entry revokes prior manual readiness and cached turn admission", async () => {
  const { host, calls } = fixture({ composer: true, accountEntry: true, readyState: "complete" });
  const state = await BrowserHost.prototype.probeAuthentication.call(host);
  assert.equal(state.authenticated, false);
  assert.equal(state.status, "signed-out");
  assert.equal(state.authState, "MANUAL_AUTH_REQUIRED");
  assert.equal(host.turnAdmissionReadyAt, 0);
  assert.equal(calls.revocations, 1);
  await assert.rejects(BrowserHost.prototype.ensureTurnAdmissionReady.call(host), /must be confirmed/);
  assert.throws(() => BrowserHost.prototype.beginTurn.call(host, "fresh", false, 1), /must be confirmed/);
  await BrowserHost.prototype.probeAuthentication.call(host);
  assert.equal(calls.probes, 1, "a new probe cannot silently re-confirm manual authentication");
});

test("leaving ChatGPT for an authentication origin also removes stale ready authority", async () => {
  const { host, calls } = fixture(null, "https://auth.openai.com/log-in");
  const state = await BrowserHost.prototype.probeAuthentication.call(host);
  assert.equal(state.authenticated, false);
  assert.equal(state.authState, "MANUAL_AUTH_REQUIRED");
  assert.equal(host.turnAdmissionReadyAt, 0);
  assert.equal(calls.revocations, 1);
  assert.equal(calls.probes, 0);
});

test("hydration without account entry is not converted to a login requirement", async () => {
  const { host, calls } = fixture({ composer: false, accountEntry: false, readyState: "complete" });
  const state = await BrowserHost.prototype.probeAuthentication.call(host);
  assert.equal(state.authenticated, false);
  assert.equal(state.status, "loading");
  assert.equal(state.authState, "AUTH_READY");
  assert.equal(calls.revocations, 0);
});

test("an in-flight old authenticated probe cannot undo a manual-auth revocation", async () => {
  let resolve;
  const { host, calls } = fixture(() => new Promise(r => { resolve = r; }));
  const pending = BrowserHost.prototype.probeAuthentication.call(host);
  host.state = { authenticated: false, authState: "AUTH_CHALLENGE_REQUIRED", status: "error" };
  resolve({ composer: true, accountEntry: false, readyState: "complete" });
  const state = await pending;
  assert.equal(state.authenticated, false);
  assert.equal(state.authState, "AUTH_CHALLENGE_REQUIRED");
  assert.equal(calls.revocations, 0);
});

test("legacy signed-out classification remains unchanged", async () => {
  const { host, calls } = fixture({ composer: true, accountEntry: true, readyState: "complete" });
  host.manualAuthSafeMode = false; host.state.authState = "LEGACY_AUTH";
  const state = await BrowserHost.prototype.probeAuthentication.call(host);
  assert.equal(state.status, "signed-out");
  assert.equal(state.authenticated, false);
  assert.equal(state.authState, "LEGACY_AUTH");
  assert.equal(calls.revocations, 0);
});

test("revocation during auth-popup inspection cannot close the popup or navigate home", async () => {
  const { host } = fixture({ composer: false, accountEntry: true, readyState: "complete" });
  let resolvePopup;
  const effects = [];
  host.authView = { webContents: {
    isDestroyed: () => false,
    executeJavaScript: () => new Promise(resolve => { resolvePopup = resolve; }),
  } };
  host.closeAuthView = () => { effects.push("close"); host.authView = null; };
  host.view.webContents.loadURL = async () => { effects.push("navigate"); };
  const pending = BrowserHost.prototype.probeAuthentication.call(host);
  await new Promise(setImmediate);
  assert.equal(typeof resolvePopup, "function");
  host.state = { authenticated: false, authState: "AUTH_CHALLENGE_REQUIRED", status: "error" };
  resolvePopup({ composer: true, accountEntry: false, readyState: "complete" });
  const result = await pending;
  assert.deepEqual(effects, [], "a late DOM result is not permission to continue authentication navigation");
  assert.equal(result.authState, "AUTH_CHALLENGE_REQUIRED");
  assert.equal(result.authenticated, false);
});

test("an old auth-popup result cannot close a replacement popup", async () => {
  const { host } = fixture({ composer: false, accountEntry: true, readyState: "complete" });
  let resolvePopup;
  const effects = [];
  host.authView = { webContents: {
    isDestroyed: () => false,
    executeJavaScript: () => new Promise(resolve => { resolvePopup = resolve; }),
  } };
  host.closeAuthView = () => { effects.push("close"); host.authView = null; };
  host.view.webContents.loadURL = async () => { effects.push("navigate"); };
  const pending = BrowserHost.prototype.probeAuthentication.call(host);
  await new Promise(setImmediate);
  assert.equal(typeof resolvePopup, "function");
  const replacement = { webContents: { isDestroyed: () => false } };
  host.authView = replacement;
  resolvePopup({ composer: true, accountEntry: false, readyState: "complete" });
  await pending;
  assert.deepEqual(effects, []);
  assert.equal(host.authView, replacement);
});

test("browser banner ready styling and disabled confirmation require current authentication too", () => {
  const source = fs.readFileSync(require.resolve("../src/App.tsx"), "utf8");
  const section = source.slice(source.indexOf("function BrowserSurface("), source.indexOf("function BrowserSurface(") + 9500);
  assert.match(section, /const authReady = browser\?\.authState === "AUTH_READY" && browser\?\.authenticated === true;/);
  const banner = section.slice(section.indexOf('<div className={`manual-auth-banner'), section.indexOf('<div className="browser-viewport"'));
  assert.match(banner, /authReady \? " is-ready"/);
  assert.match(banner, /disabled=\{authConfirming \|\| authReady\}/);
  assert.match(banner, /authReady \? copy\.authConfirmed/);
  assert.doesNotMatch(banner, /authState === "AUTH_READY"/);
});

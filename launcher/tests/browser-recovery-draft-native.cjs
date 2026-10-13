"use strict";
// Isolated local DOM regression, not live ChatGPT or a task qualification.
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict"), crypto = require("node:crypto");
const { app, BrowserWindow, session, webContents } = require("electron");
const out = process.argv[2];
assert(out && path.isAbsolute(out) && !fs.existsSync(out));
fs.mkdirSync(out, { recursive: true });
const save = (name, value) => fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
const hostFile = path.resolve(__dirname, "../electron/browser-host.cjs");
const result = { startedAt: new Date().toISOString(), scope: "Actual isolated Electron DOM and BrowserHost draft admission; no real ChatGPT, auth, Provider or tasks", cases: [], errors: [], networkAttempts: 0,
  hostSha256: crypto.createHash("sha256").update(fs.readFileSync(hostFile)).digest("hex") };
save("started.json", { at: result.startedAt, pid: process.pid, hostSha256: result.hostSha256, starts: 1 });
for (const name of ["userData", "sessionData", "crashDumps", "temp"]) {
  const dir = path.join(out, "data", name); fs.mkdirSync(dir, { recursive: true }); app.setPath(name, dir);
}
app.commandLine.appendSwitch("disable-background-networking");
function guard(s) {
  s.setPermissionRequestHandler((_w, _p, cb) => cb(false)); s.setPermissionCheckHandler(() => false);
  s.webRequest.onBeforeRequest((d, cb) => { const allowed = d.url === "about:blank";
    if (!allowed) result.networkAttempts++; cb({ cancel: !allowed }); });
}
app.on("session-created", guard); app.on("window-all-closed", () => {});
app.on("quit", (_e, code) => save("native-quit.json", { at: new Date().toISOString(), exitCode: code }));
let win, finished = false;
async function finish(error) {
  if (finished) return; finished = true; clearTimeout(watchdog);
  if (error) result.errors.push(String(error.stack || error));
  try {
    if (win && !win.isDestroyed()) { const closed = new Promise(resolve => win.once("closed", resolve)); win.close(); await closed; }
    result.remainingWindows = BrowserWindow.getAllWindows().length;
    result.remainingWebContents = webContents.getAllWebContents().length;
    assert.equal(result.remainingWindows, 0); assert.equal(result.remainingWebContents, 0);
  } catch (e) { result.errors.push(e.message); }
  result.completedAt = new Date().toISOString(); result.status = result.errors.length ? "FAIL" : "PASS";
  save("native-result.json", result); app.quit();
}
const watchdog = setTimeout(() => void finish(new Error("LOCAL_DRAFT_FIXTURE_30_SECOND_BOUND")), 30_000);
process.on("uncaughtException", error => void finish(error)); process.on("unhandledRejection", error => void finish(error));
app.whenReady().then(async () => {
  assert.equal(process.versions.electron, "41.7.1"); guard(session.defaultSession);
  const { BrowserHost } = require(hostFile);
  win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { partition: "local-recovery-draft-regression", sandbox: true, contextIsolation: true, nodeIntegration: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", event => event.preventDefault()); await win.loadURL("about:blank");
  const fixture = () => {
    const effects = { closeConnections: 0, navigate: 0, create: 0, close: 0 };
    const contents = { isDestroyed: () => win.webContents.isDestroyed(),
      setBackgroundThrottling: value => win.webContents.setBackgroundThrottling(value),
      executeJavaScript: (...args) => win.webContents.executeJavaScript(...args),
      session: { closeAllConnections() { effects.closeConnections++; throw new Error("UNEXPECTED_CONNECTION_MUTATION"); } },
      loadURL() { effects.navigate++; throw new Error("UNEXPECTED_NAVIGATION"); }, close() { effects.close++; throw new Error("UNEXPECTED_CLOSE"); } };
    const host = Object.assign(Object.create(BrowserHost.prototype), { turnTabs: new Map(), manualOperation: null,
      view: { webContents: contents }, state: { authenticated: true, authState: "AUTH_READY" }, manualAuthSafeMode: true,
      activateHomeSurface() {}, syncViewVisibility() {}, snapshot() { return {}; }, publishState() {}, writeDescriptor() {},
      createHomeBrowserInstance() { effects.create++; throw new Error("UNEXPECTED_REPLACEMENT"); },
      setState(patch) { Object.assign(this.state, patch); }, logger: { info() {}, warn() {}, error() {} } });
    return { host, effects };
  };
  for (const spec of [
    { name: "contenteditable draft", html: '<div id="prompt-textarea" contenteditable="true" style="width:400px;height:60px">本地测试草稿</div>', code: "BROWSER_HOME_DRAFT_PRESENT" },
    { name: "textarea draft", html: '<textarea id="prompt-textarea">本地测试草稿</textarea>', code: "BROWSER_HOME_DRAFT_PRESENT" },
    { name: "visible empty composer", html: '<div id="prompt-textarea" contenteditable="true" style="width:400px;height:60px"></div>', code: null },
    { name: "missing composer", html: '<main>Loading local fixture</main>', code: "BROWSER_HOME_DRAFT_UNKNOWN" },
    { name: "hidden draft is not proven empty", html: '<textarea id="prompt-textarea" style="display:none">本地测试草稿</textarea>', code: "BROWSER_HOME_DRAFT_UNKNOWN" },
    { name: "whitespace textarea", html: '<textarea id="prompt-textarea"> \r\n </textarea>', code: null },
  ]) {
    await win.webContents.executeJavaScript("document.body.innerHTML=" + JSON.stringify(spec.html));
    const before = await win.webContents.executeJavaScript("document.body.innerHTML");
    const { host, effects } = fixture();
    if (spec.code) {
      await assert.rejects(host.recoverBrowserNode("local-draft", 1, 1, "browser_unavailable", 0, 1), error => error.code === spec.code);
      await assert.rejects(host.recoverBrowserSession("local-draft", 1, 1, "browser_transport_failure"), error => error.code === spec.code);
    } else { await host.assertRecoveryHomeDraftEmpty(); }
    assert.equal(host.manualOperation, null); assert.equal(host.manualOperationFailure, undefined);
    assert(Object.values(effects).every(value => value === 0));
    assert.equal(await win.webContents.executeJavaScript("document.body.innerHTML"), before);
    result.cases.push({ name: spec.name, passed: true, expectedCode: spec.code, destructiveEffects: effects, domPreserved: true });
  }
  // Real timer and late Chromium read, with only the promise-return port delayed.
  const { host, effects } = fixture(); let release;
  const heldRead = new Promise(resolve => { release = resolve; });
  const actualRead = host.view.webContents.executeJavaScript;
  host.view.webContents.executeJavaScript = async (...args) => { await heldRead; return actualRead(...args); };
  const start = Date.now();
  await assert.rejects(host.recoverBrowserNode("local-timeout", 1, 1, "browser_unavailable", 0, 1), error => error.code === "BROWSER_HOME_DRAFT_UNKNOWN");
  const elapsedMs = Date.now() - start; assert(elapsedMs >= 4900 && elapsedMs < 7500);
  release(); await new Promise(resolve => setTimeout(resolve, 100));
  assert(Object.values(effects).every(value => value === 0)); assert.equal(host.manualOperation, null);
  result.cases.push({ name: "real-clock timeout and harmless late read", passed: true, elapsedMs, destructiveEffects: effects });
  assert.equal(result.networkAttempts, 0); await finish();
}).catch(finish);

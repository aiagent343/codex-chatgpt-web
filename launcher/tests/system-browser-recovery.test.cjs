const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { recoveryFixture } = require("./fixtures/system-browser-recovery.cjs");
const { readSystemBrowserOwnership, inspectSystemBrowserSession, windowsArguments } = require("../electron/system-browser-ownership.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zlp-recovery-offline-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return recoveryFixture(root);
}
function ready(host) { host.state.authenticated = true; host.state.authState = "AUTH_READY"; }
function unchangedProfile(f) { assert.equal(fs.readFileSync(path.join(f.profilePath, "login-marker"), "utf8"), "do-not-change"); }

for (const focusExisting of [false, true]) test(`frozen stale nonzero port: open focus=${focusExisting} replaces once, then reuses`, async t => {
  const f = fixture(t);
  await f.browser.open({ focusExisting });
  await f.browser.open({ focusExisting });
  assert.equal(f.calls.launches, 1);
  assert.equal(f.browser.debugPort, 50419);
  assert.equal(f.browser.sessionIdentity.pid, 16156);
  assert.equal(f.calls.helpers, 0);
  assert.equal(fs.existsSync(f.browser.launchClaimPath), false);
  unchangedProfile(f);
});

for (const kind of ["node", "session"]) for (const staleAuth of [false, true]) {
  test(`frozen recovery ${kind} staleAuth=${staleAuth}: one replacement and fresh auth evidence`, async t => {
    const f = fixture(t);
    if (staleAuth) ready(f.host);
    const run = () => kind === "node" ? f.host.recoverBrowserNode("fixture_trace", 123, 1, "transport_failure")
      : f.host.recoverBrowserSession("fixture_trace", 123, 1, "browser_transport_failure");
    const result = await run();
    assert.equal(result.browser_ready, true); assert.equal(result.auth_ready, true);
    if (kind === "session") assert.equal(result.instance_reset, true);
    assert.equal(f.calls.launches, 1); assert.equal(f.calls.helpers, 1);
    assert.equal(f.calls.activations, 0); assert.equal(f.host.state.authenticated, true);
    await assert.rejects(run, /EEXIST/);
    assert.equal(f.calls.launches, 1); assert.equal(f.calls.helpers, 1);
    unchangedProfile(f);
  });
}

test("healthy node is revalidated, never falsely claimed as a reset", async t => {
  const f = fixture(t); f.fake.alive = true; ready(f.host);
  await f.host.recoverBrowserNode("healthy_trace", 123, 1, "transport_failure");
  assert.equal(f.calls.launches, 0); assert.equal(f.calls.helpers, 1);
  await assert.rejects(f.host.recoverBrowserSession("healthy_trace", 123, 1, "browser_transport_failure"), /cannot be claimed as a reset/);
  assert.equal(f.calls.launches, 0); assert.equal(f.calls.helpers, 1);
  assert.equal(f.host.state.authenticated, false);
});

test("stale AUTH_READY admission fails before helper or Browser dispatch", async t => {
  const f = fixture(t); ready(f.host);
  await assert.rejects(f.host.ensureTurnAdmissionReady(), /owned process is unavailable/);
  assert.equal(f.calls.launches, 0); assert.equal(f.calls.helpers, 0); assert.equal(f.calls.targets, 0);
  assert.equal(f.host.state.browserWorkerStarts, 0);
  assert.equal(f.host.state.authenticated, false); assert.equal(fs.existsSync(f.descriptorPath), false);
});

test("healthy admission observes page and auth instead of cached booleans", async t => {
  const f = fixture(t); f.fake.alive = true; ready(f.host);
  assert.equal((await f.host.ensureTurnAdmissionReady()).auth_ready, true);
  assert.equal(f.calls.helpers, 1); assert.equal(f.calls.launches, 0);
  f.fake.authError = "ChatGPT authentication is required";
  await assert.rejects(f.host.ensureTurnAdmissionReady(), /authentication is required/);
  assert.equal(f.host.state.authenticated, false);
});

for (const failure of ["AUTOMATION_TRIGGERED_SECURITY_CHALLENGE", "ChatGPT authentication is required", "helper transport failure"]) {
  test(`recovery failure ${failure} never succeeds or repeats its identity`, async t => {
    const f = fixture(t); ready(f.host); f.fake.authError = failure;
    await assert.rejects(f.host.recoverBrowserNode("failure_trace", 123, 1, "transport_failure"));
    await assert.rejects(f.host.recoverBrowserNode("failure_trace", 123, 1, "transport_failure"));
    assert.equal(f.calls.launches, 1); assert.equal(f.calls.helpers, 1);
    assert.equal(f.host.state.authenticated, false); assert.equal(f.host.state.automaticRetryCount, 0);
    assert.equal(fs.existsSync(f.descriptorPath), false);
    if (failure !== "helper transport failure") {
      await assert.rejects(f.host.recoverBrowserNode("another_trace", 123, 1, "transport_failure"), /Manual ChatGPT/);
      assert.equal(f.calls.helpers, 1);
    }
    unchangedProfile(f);
  });
}

for (const conflict of ["active", "manual", "startup"]) test(`recovery refuses ${conflict} conflict before mutation`, async t => {
  const f = fixture(t);
  if (conflict === "active") f.host.activeTurn = { traceId: "other_trace", helperPid: 44 };
  if (conflict === "manual") f.host.manualOperation = "readiness";
  if (conflict === "startup") f.host.startupAuthOperation = Promise.resolve();
  await assert.rejects(f.host.recoverBrowserNode("conflict_trace", 123, 1, "transport_failure"), /active work/);
  assert.deepEqual(f.calls, { inspections: 0, launches: 0, targets: 0, activations: 0, navigations: 0, helpers: 0 });
});

test("concurrent same recovery shares one launch/probe; different recovery is refused", async t => {
  const f = fixture(t);
  const a = f.host.recoverBrowserNode("parallel_trace", 123, 1, "transport_failure");
  const b = f.host.recoverBrowserNode("parallel_trace", 123, 1, "transport_failure");
  await assert.rejects(f.host.recoverBrowserNode("different_trace", 123, 1, "transport_failure"), /active work/);
  assert.deepEqual(await a, await b);
  assert.equal(f.calls.launches, 1); assert.equal(f.calls.helpers, 1);
});

test("concurrent opens share one lifecycle operation", async t => {
  const f = fixture(t);
  await Promise.all([f.browser.open({ focusExisting: false }), f.browser.open({ focusExisting: false })]);
  assert.equal(f.calls.launches, 1);
});

test("manual login holds lifecycle ownership against recovery, admission and logout", async t => {
  const f = fixture(t); ready(f.host);
  const login = f.host.openLogin();
  await assert.rejects(f.host.recoverBrowserNode("login_race_trace", 123, 1, "transport_failure"), /active work/);
  await assert.rejects(f.host.openLogin(), /busy/);
  await assert.rejects(f.host.confirmManualAuthentication("fixture"), /busy/);
  await assert.rejects(f.host.ensureTurnAdmissionReady(), /busy/);
  await assert.rejects(f.host.logout(), /busy/);
  assert.throws(() => f.host.beginTurn("other_trace", false, 456), /busy/);
  await login;
  assert.equal(f.calls.launches, 1); assert.equal(f.calls.helpers, 1);
  assert.equal(f.host.state.authenticated, true); assert.equal(f.host.loginOperation, null);
});

test("manual auth or logout cannot interleave with recovery before its readiness probe", async t => {
  const f = fixture(t);
  const recovery = f.host.recoverBrowserNode("auth_race_trace", 123, 1, "transport_failure");
  await assert.rejects(f.host.confirmManualAuthentication("fixture"), /busy/);
  await assert.rejects(f.host.openLogin(), /busy/);
  await assert.rejects(f.host.logout(), /busy/);
  await recovery;
  assert.equal(f.calls.launches, 1); assert.equal(f.calls.helpers, 1);
});

test("failed manual opening cannot retain cached authenticated readiness", async t => {
  const f = fixture(t); ready(f.host); f.host.writeDescriptor(); f.fake.failLaunch = true;
  await assert.rejects(f.host.openLogin(), /UNKNOWN/);
  assert.equal(f.host.state.authenticated, false); assert.equal(f.host.loginOperation, null);
  assert.equal(fs.existsSync(f.descriptorPath), false); assert.equal(f.calls.helpers, 0);
});

test("identity changing on page selection list prevents activation and navigation", async t => {
  const f = fixture(t); f.fake.alive = true;
  const original = f.browser.listTargets;
  f.browser.listTargets = async (...args) => {
    const result = await original(...args);
    if (f.calls.targets === 2) f.fake.createdAtMs++;
    return result;
  };
  await assert.rejects(f.browser.ensureChatGptPage({ activate: true }), /reused|changed/);
  assert.equal(f.calls.activations, 0); assert.equal(f.calls.navigations, 0); assert.equal(f.calls.launches, 0);
});

for (const phase of ["launch", "cdp"]) test(`unknown ${phase} leaves durable no-replay claim`, async t => {
  const f = fixture(t); f.fake.failLaunch = phase === "launch"; f.fake.ready = phase !== "cdp";
  await assert.rejects(f.browser.open({ focusExisting: false }));
  assert.equal(f.calls.launches, 1); assert.equal(fs.existsSync(f.browser.launchClaimPath), true);
  f.fake.failLaunch = false; f.fake.ready = true;
  await assert.rejects(f.browser.open({ focusExisting: false }), /UNKNOWN/);
  // Recreate the host without touching the claim or the frozen profile files.
  const { SystemBrowserProcess } = require("../electron/system-browser.cjs");
  const restarted = new SystemBrowserProcess({ env: { LOCALAPPDATA: f.root },
    findBrowser: () => ({ family: "chrome", executable: f.executable }),
    readOwnership: () => { throw new Error("must not inspect past unknown claim"); } });
  await assert.rejects(restarted.open({ focusExisting: false }), /UNKNOWN/);
  assert.equal(f.calls.launches, 1); unchangedProfile(f);
});

test("recovery identity remains consumed after host recreation", async t => {
  const f = fixture(t);
  await f.host.recoverBrowserNode("durable_trace", 123, 1, "transport_failure");
  const { SystemBrowserHost } = require("../electron/system-browser.cjs");
  const restarted = new SystemBrowserHost({ descriptorPath: f.descriptorPath, browserProcess: f.browser });
  await assert.rejects(restarted.recoverBrowserNode("durable_trace", 123, 1, "transport_failure"), /EEXIST/);
  assert.equal(f.calls.launches, 1); assert.equal(f.calls.helpers, 1);
});

const badEvidence = {
  hidden_browser_identity: e => { e.processes[0].name = "chrome.exe"; e.processes[0].executable = ""; return e; },
  pid_reuse: e => { e.processes[0].createdAtMs++; return e; },
  wrong_profile: e => { e.processes[0].commandLine = e.processes[0].commandLine.replace("ModelBrowserProfile", "User Data"); return e; },
  wrong_executable: e => { e.processes[0].executable = "C:\\Other\\chrome.exe"; return e; },
  missing_creation: e => { e.processes[0].createdAtMs = 0; return e; },
  wrong_listener: e => { e.listeners[0].pid++; return e; },
  public_listener: e => { e.listeners[0].address = "0.0.0.0"; return e; },
  alive_without_listener: e => { e.listeners = []; return e; },
  incomplete: e => { e.complete = false; return e; },
  duplicate_option: e => { e.processes[0].commandLine += " --remote-debugging-port=50418"; return e; },
};
for (const [name, change] of Object.entries(badEvidence)) test(`ownership ${name} rejects before any CDP access or launch`, async t => {
  const f = fixture(t); f.fake.alive = true; f.fake.evidenceOverride = change;
  await assert.rejects(f.browser.open({ focusExisting: false }));
  assert.equal(f.calls.launches, 0); assert.equal(f.calls.targets, 0); assert.equal(f.calls.activations, 0);
  unchangedProfile(f);
});

test("dead saved PID with occupied unrelated port cannot be reused", async t => {
  const f = fixture(t);
  f.fake.evidenceOverride = e => ({ ...e, listeners: [{ pid: 999, port: 50418, address: "127.0.0.1" }] });
  await assert.rejects(f.browser.open({ focusExisting: false }), /another process/);
  assert.equal(f.calls.launches, 0); assert.equal(f.calls.targets, 0);
});

test("process appearing after initial absence is caught under the exclusive launch claim", async t => {
  const f = fixture(t);
  f.fake.evidenceOverride = e => {
    if (f.calls.inspections >= 3) {
      f.fake.alive = true; f.fake.port = 50419; f.fake.pid = 333; f.fake.createdAtMs = 3000;
      return f.evidence();
    }
    return e;
  };
  await assert.rejects(f.browser.open({ focusExisting: false }), /appeared while claiming/);
  assert.equal(f.calls.launches, 0); assert.equal(f.calls.targets, 0);
  assert.equal(fs.existsSync(f.browser.launchClaimPath), true);
});

test("two independent process wrappers cannot both acquire a launch claim", async t => {
  const f = fixture(t);
  const { SystemBrowserProcess } = require("../electron/system-browser.cjs");
  let launches = 0;
  const args = { env: { LOCALAPPDATA: f.root }, platform: "win32",
    findBrowser: () => ({ family: "chrome", executable: f.executable }),
    readOwnership: async () => ({ complete: true, processes: [], listeners: [] }),
    reservePort: async () => 50419,
    launchWindowsProcess: () => { launches++; throw new Error("UNKNOWN dispatch result"); } };
  const a = new SystemBrowserProcess(args), b = new SystemBrowserProcess(args);
  const results = await Promise.allSettled([a.open({ focusExisting: false }), b.open({ focusExisting: false })]);
  assert.ok(results.every(r => r.status === "rejected"));
  assert.equal(launches, 1);
});

test("ownership failure during authentication revokes readiness even after helper success", async t => {
  const f = fixture(t); f.fake.alive = true; ready(f.host);
  f.host.verifyManualAuthReadinessWithBrowserHelper = async () => {
    f.calls.helpers++; f.fake.createdAtMs++;
    return { authenticated: true, composerReady: true, modelSelectorReady: true, url: "https://chatgpt.com/" };
  };
  await assert.rejects(f.host.ensureTurnAdmissionReady(), /reused|changed/);
  assert.equal(f.host.state.authenticated, false); assert.equal(fs.existsSync(f.descriptorPath), false);
});

test("malformed helper readiness cannot become successful recovery", async t => {
  const f = fixture(t);
  f.host.verifyManualAuthReadinessWithBrowserHelper = async () => ({ authenticated: true, composerReady: false,
    modelSelectorReady: true, url: "https://chatgpt.com/" });
  await assert.rejects(f.host.recoverBrowserNode("bad_helper_trace", 123, 1, "transport_failure"), /did not prove/);
  assert.equal(f.host.state.authenticated, false); assert.equal(fs.existsSync(f.descriptorPath), false);
});

test("cold page hydration is separate from a proven launch; auth probe must finish before ready", async t => {
  const f = fixture(t); f.fake.pageReady = false;
  const probe = f.host.verifyManualAuthReadinessWithBrowserHelper;
  f.host.verifyManualAuthReadinessWithBrowserHelper = async () => {
    assert.equal(f.host.state.authenticated, false);
    assert.equal(fs.existsSync(f.browser.launchClaimPath), false);
    f.fake.pageReady = true;
    return await probe();
  };
  assert.equal((await f.host.recoverBrowserNode("cold_page_trace", 123, 1, "transport_failure")).auth_ready, true);
  assert.equal(f.calls.launches, 1); assert.equal(f.calls.helpers, 1);
});

test("identity changing while CDP is read cannot be ready", async t => {
  const f = fixture(t); f.fake.alive = true; ready(f.host);
  const original = f.browser.listTargets;
  f.browser.listTargets = async (...args) => { const result = await original(...args); f.fake.createdAtMs++; return result; };
  await assert.rejects(f.host.ensureTurnAdmissionReady(), /reused|changed/);
  assert.equal(f.host.state.authenticated, false); assert.equal(f.calls.helpers, 0);
});

test("malformed and mismatched persisted identity are preserved and refused", async t => {
  const f = fixture(t); f.browser.sessionIdentity = null;
  fs.writeFileSync(f.browser.sessionPath, "{broken");
  await assert.rejects(f.browser.open({ focusExisting: false }));
  assert.equal(fs.readFileSync(f.browser.sessionPath, "utf8"), "{broken");
  assert.equal(f.calls.launches, 0);
});

test("profile junction is rejected without touching its target", async t => {
  const f = fixture(t);
  const separate = path.join(f.root, "separate-profile"); fs.mkdirSync(separate);
  f.browser.profilePath = path.join(f.root, "profile-link");
  fs.symlinkSync(separate, f.browser.profilePath, "junction");
  await assert.rejects(f.browser.open({ focusExisting: false }), /contains a link/);
  assert.equal(f.calls.launches, 0); assert.deepEqual(fs.readdirSync(separate), []);
});

test("collector is hidden/read-only and fails closed without leaking raw stderr", () => {
  let calls = 0;
  assert.throws(() => readSystemBrowserOwnership({ platform: "win32", spawnSyncProcess: (exe, args, options) => {
    calls++; assert.equal(exe, "powershell.exe"); assert.equal(options.windowsHide, true);
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
    assert.match(script, /Get-CimInstance Win32_Process/); assert.match(script, /Get-NetTCPConnection/);
    assert.doesNotMatch(script, /Stop-Process|Start-Process|Invoke-CimMethod|Remove-Item|Set-Item/);
    return { status: 1, stderr: "PRIVATE_SENTINEL" };
  } }), error => /ownership inspection failed/.test(error.message) && !error.message.includes("PRIVATE_SENTINEL"));
  assert.equal(calls, 1);
  assert.throws(() => readSystemBrowserOwnership({ platform: "linux" }), /not implemented/);
});

test("Windows quoted arguments keep exact profile spelling and reject ambiguous quoting", () => {
  assert.deepEqual(windowsArguments('"C:\\Program Files\\chrome.exe" "--user-data-dir=C:\\Private Profile" --remote-debugging-port=50418'),
    ["C:\\Program Files\\chrome.exe", "--user-data-dir=C:\\Private Profile", "--remote-debugging-port=50418"]);
  assert.throws(() => windowsArguments('"unclosed'), /unbalanced/);
  assert.throws(() => inspectSystemBrowserSession({ complete: false }, {}), /incomplete/);
});

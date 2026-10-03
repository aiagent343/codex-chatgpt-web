const fs = require("node:fs");
const path = require("node:path");
const { SystemBrowserHost, SystemBrowserProcess, systemBrowserProfilePath } = require("../../electron/system-browser.cjs");

function recoveryFixture(root) {
  const executable = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const profilePath = systemBrowserProfilePath({ LOCALAPPDATA: root });
  fs.mkdirSync(profilePath, { recursive: true });
  const session = { version: 2, pid: 15156, createdAtMs: 1000, debugPort: 50418, executable, profilePath };
  fs.writeFileSync(path.join(profilePath, ".zhiluopan-system-browser.json"), JSON.stringify(session));
  fs.writeFileSync(path.join(profilePath, "login-marker"), "do-not-change");
  const calls = { inspections: 0, launches: 0, targets: 0, activations: 0, navigations: 0, helpers: 0 };
  const fake = { alive: false, port: 50418, pid: 15156, createdAtMs: 1000, failLaunch: false, ready: true, pageReady: true, evidenceOverride: null, authError: null };
  const evidence = () => ({ complete: true, processes: fake.alive ? [{ pid: fake.pid, createdAtMs: fake.createdAtMs, executable,
    commandLine: `"${executable}" --user-data-dir="${profilePath}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${fake.port}` }] : [],
  listeners: fake.alive ? [{ pid: fake.pid, port: fake.port, address: "127.0.0.1" }] : [] });
  const browser = new SystemBrowserProcess({ env: { LOCALAPPDATA: root }, platform: "win32",
    findBrowser: () => ({ family: "chrome", executable }),
    reservePort: async () => 50419,
    readOwnership: async () => { calls.inspections++; return fake.evidenceOverride ? fake.evidenceOverride(evidence()) : evidence(); },
    launchWindowsProcess: () => {
      calls.launches++;
      if (fake.failLaunch) throw new Error("UNKNOWN launch timeout");
      fake.alive = true; fake.pid = 16156; fake.createdAtMs = 2000; fake.port = 50419;
      return { pid: fake.pid, once() {}, unref() {} };
    },
    spawnProcess: () => { throw new Error("Real process launch forbidden"); },
    spawnSyncProcess: () => { throw new Error("Real process inspection forbidden in fixture"); },
    waitForReady: async () => { if (!fake.ready) throw new Error("CDP readiness timeout"); },
    listTargets: async () => { calls.targets++; if (!fake.alive) throw new Error("ECONNREFUSED"); return fake.pageReady ? [{ id: "fixture_page", type: "page", url: "https://chatgpt.com/" }] : []; },
    activateTarget: async () => { calls.activations++; },
    openTarget: async () => { calls.navigations++; },
  });
  browser.debugPort = session.debugPort;
  browser.sessionIdentity = session;
  const descriptorPath = path.join(root, "launcher-browser.json");
  const host = new SystemBrowserHost({ descriptorPath, browserProcess: browser, control: {}, helper: {},
    logger: { info() {}, warn() {}, error() {} }, wait: async () => {} });
  host.verifyManualAuthReadinessWithBrowserHelper = async () => {
    calls.helpers++;
    if (fake.authError) throw new Error(fake.authError);
    return { authenticated: true, composerReady: true, modelSelectorReady: true, url: "https://chatgpt.com/" };
  };
  return { browser, host, fake, calls, session, descriptorPath, evidence, root, profilePath, executable };
}
module.exports = { recoveryFixture };

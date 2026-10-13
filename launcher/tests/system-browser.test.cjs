const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawn, spawnSync } = require("node:child_process");
const {
  ELECTRON_EMBEDDED_MODE,
  SYSTEM_CHROME_MODE,
  SystemBrowserHost,
  SystemBrowserProcess,
  launchWindowsProcessOutsideJob,
  isChatGptPageTarget,
  findSystemBrowser,
  reserveLoopbackPort,
  systemBrowserArguments,
  systemBrowserProfilePath,
  waitForLoopbackCdp,
} = require("../electron/system-browser.cjs");

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function removeTransientBrowserProfile(directory, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  do {
    try {
      await fs.promises.rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      if (!["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error?.code)) throw error;
      await sleep(250);
    }
  } while (Date.now() < deadline);
  throw lastError;
}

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

test("WMI-launched dedicated Chrome is outside the caller job and survives its Electron creator exit on Windows", {
  skip: process.platform !== "win32",
  timeout: 60_000,
}, async context => {
  const browser = findSystemBrowser();
  const electron = path.join(__dirname, "..", "node_modules", "electron", "dist", "electron.exe");
  if (!browser || !fs.existsSync(electron)) context.skip("Windows Chrome and Electron are required");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zlp-chrome-lifecycle-"));
  const port = await reserveLoopbackPort();
  let browserPid = null;
  try {
    const parentScript = [
      "const [modulePath, executable, profile, port] = process.argv.slice(-4);",
      'const { launchWindowsProcessOutsideJob } = require(modulePath);',
      "const child = launchWindowsProcessOutsideJob(executable, [",
      '  "--headless=new", "--no-first-run", "--disable-background-mode",',
      '  "--disable-background-networking", "--disable-component-update", "--disable-sync",',
      '  "--disable-breakpad", "--disable-crash-reporter", "--disable-extensions",',
      '  "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`,',
      '  `--user-data-dir=${profile}`, "about:blank",',
      "]);",
      "process.stdout.write(String(child.pid));",
    ].join("\n");
    const creator = spawn(electron, ["-e", parentScript, require.resolve("../electron/system-browser.cjs"),
      browser.executable, profile, String(port)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    creator.stdout.on("data", chunk => stdout.push(chunk));
    creator.stderr.on("data", chunk => stderr.push(chunk));
    const creatorExit = await new Promise((resolve, reject) => {
      creator.once("error", reject);
      creator.once("exit", code => resolve(code));
    });
    assert.equal(creatorExit, 0, Buffer.concat(stderr).toString("utf8"));
    browserPid = Number(Buffer.concat(stdout).toString("utf8"));
    assert.ok(Number.isInteger(browserPid) && browserPid > 0);
    assert.equal(await waitForLoopbackCdp(port, 12_000), true);
    assert.doesNotThrow(() => process.kill(browserPid, 0));
    const probeScript = [
      'Add-Type -TypeDefinition @"',
      "using System;",
      "using System.Runtime.InteropServices;",
      "public static class JobProbe {",
      '  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
      '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);',
      '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);',
      "  public static bool Probe(uint pid) { var handle=OpenProcess(0x1000,false,pid); try { bool result; if(!IsProcessInJob(handle,IntPtr.Zero,out result)) throw new Exception(); return result; } finally { CloseHandle(handle); } }",
      "}",
      '"@',
      `[Console]::Out.Write([JobProbe]::Probe(${browserPid}))`,
    ].join("\n");
    const encodedProbe = Buffer.from(probeScript, "utf16le").toString("base64");
    const probe = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
      "-EncodedCommand", encodedProbe], { encoding: "utf8", windowsHide: true });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), "False");
  } finally {
    if (browserPid) spawnSync("taskkill.exe", ["/PID", String(browserPid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true,
    });
    // taskkill can return before Chrome's profile handles have fully drained on Windows.
    // Keep cleanup bounded, but give the process tree enough time to release those handles
    // so a transient EBUSY cannot corrupt the surrounding serial test run.
    await removeTransientBrowserProfile(profile);
  }
});

test("only real ChatGPT page targets are reused", () => {
  assert.equal(isChatGptPageTarget({ type: "page", url: "https://chatgpt.com/" }), true);
  assert.equal(isChatGptPageTarget({ type: "page", url: "https://chatgpt.com/?temporary-chat=true" }), true);
  assert.equal(isChatGptPageTarget({ type: "page", url: "chrome://newtab/" }), false);
  assert.equal(isChatGptPageTarget({ type: "iframe", url: "https://chatgpt.com/" }), false);
  assert.equal(isChatGptPageTarget({ type: "page", url: "https://chatgpt.com.example.test/" }), false);
});

test("system browser obtains a dynamic port bound only to loopback", async () => {
  const port = await reserveLoopbackPort();
  assert.ok(Number.isInteger(port) && port > 0);
});

test("system browser accepts CDP that became ready while the Electron main thread was occupied", async () => {
  let clock = 0;
  let probes = 0;
  const result = await waitForLoopbackCdp(43123, 100, {
    now: () => clock,
    wait: async () => { clock = 1_000; },
    probe: async () => {
      probes += 1;
      return probes === 2;
    },
  });

  assert.equal(result, true);
  assert.equal(probes, 2);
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
    async assertLiveOwnedSession() { return { pid: 43123, createdAtMs: 12345 }; },
    focus() { return this.snapshot(); },
  };
  const host = new SystemBrowserHost({
    descriptorPath,
    control: { endpoint: "http://127.0.0.1:43124", token: "a".repeat(48) },
    helper: { executable: process.execPath, script: __filename },
    logger: { info() {}, warn() {}, error() {} },
    browserProcess: processState,
  });
  host.verifyManualAuthReadinessWithBrowserHelper = async () => ({ authenticated: true,
    composerReady: true, modelSelectorReady: true, url: "https://chatgpt.com/" });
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

test("startup opens the persistent model browser and reuses a valid saved ChatGPT session", async () => {
  const item = fixture();
  try {
    let opens = 0;
    let attaches = 0;
    item.host.browserProcess.open = async options => {
      opens += 1;
      assert.deepEqual(options, { focusExisting: false });
      return item.host.browserProcess.snapshot();
    };
    item.host.verifyManualAuthReadinessWithBrowserHelper = async () => {
      attaches += 1;
      return {
        authenticated: true,
        composerReady: true,
        modelSelectorReady: true,
        url: "https://chatgpt.com/",
      };
    };

    const state = await item.host.refreshAuthentication("智罗盘AI");

    assert.equal(opens, 1);
    assert.equal(attaches, 1);
    assert.equal(state.authState, "AUTH_READY");
    assert.equal(state.authenticated, true);
    assert.equal(state.automaticRetryCount, 0);
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("startup retries one bounded readiness timeout after saved-session hydration", async () => {
  const item = fixture();
  try {
    let attaches = 0;
    const waits = [];
    item.host.wait = async delayMs => { waits.push(delayMs); };
    item.host.verifyManualAuthReadinessWithBrowserHelper = async () => {
      attaches += 1;
      if (attaches === 1) throw new Error("Browser helper manual-auth readiness timed out");
      return {
        authenticated: true,
        composerReady: true,
        modelSelectorReady: true,
        url: "https://chatgpt.com/",
      };
    };

    const state = await item.host.refreshAuthentication("智罗盘AI");

    assert.equal(attaches, 2);
    assert.deepEqual(waits, [30_000]);
    assert.equal(state.authState, "AUTH_READY");
    assert.equal(state.authenticated, true);
    assert.equal(state.postAuthAttachCount, 2);
    assert.equal(state.automaticRetryCount, 1);
    assert.equal(state.automaticNavigationCount, 1);
    assert.equal(state.automaticReloadCount, 0);
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("startup stops after one repeated transient readiness failure", async () => {
  const item = fixture();
  try {
    let attaches = 0;
    item.host.wait = async () => {};
    item.host.verifyManualAuthReadinessWithBrowserHelper = async () => {
      attaches += 1;
      throw new Error("ChatGPT manual-auth readiness did not expose a model selector");
    };

    const state = await item.host.refreshAuthentication("智罗盘AI");

    assert.equal(attaches, 2);
    assert.equal(state.authState, "MANUAL_AUTH_IN_PROGRESS");
    assert.equal(state.authenticated, false);
    assert.equal(state.automaticRetryCount, 1);
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("opening an already authenticated model browser preserves AUTH_READY", async () => {
  const item = fixture();
  try {
    item.host.state = {
      ...item.host.state,
      status: "ready",
      authenticated: true,
      authState: "AUTH_READY",
    };

    const state = await item.host.openLogin();

    assert.equal(state.authState, "AUTH_READY");
    assert.equal(state.authenticated, true);
    assert.equal(state.status, "ready");
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("startup detects an expired saved session and requires manual login without retry", async () => {
  const item = fixture();
  try {
    item.host.verifyManualAuthReadinessWithBrowserHelper = async () => {
      throw new Error("ChatGPT authentication is required: the Temporary Chat page is signed out");
    };

    const state = await item.host.refreshAuthentication("智罗盘AI");

    assert.equal(state.authState, "MANUAL_AUTH_REQUIRED");
    assert.equal(state.authenticated, false);
    assert.equal(state.postAuthAttachCount, 1);
    assert.equal(state.automaticRetryCount, 0);
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("a signed-out browser turn revokes stale AUTH_READY admission immediately", async () => {
  const item = fixture();
  try {
    item.host.state = {
      ...item.host.state,
      status: "ready",
      authenticated: true,
      authState: "AUTH_READY",
    };
    assert.equal(item.host.writeDescriptor(), true);
    item.host.beginTurn("trace_signed_out", false, 43125);

    await item.host.endTurn(
      "trace_signed_out",
      43125,
      "failed",
      false,
      "ChatGPT authentication is required: the Temporary Chat page is signed out",
    );

    const state = item.host.snapshot();
    assert.equal(state.authState, "MANUAL_AUTH_REQUIRED");
    assert.equal(state.authenticated, false);
    assert.equal(state.activeTraceId, null);
    assert.equal(state.automaticRetryCount, 0);
    assert.equal(fs.existsSync(item.descriptorPath), false);
    await assert.rejects(item.host.recoverBrowserNode("trace_signed_out", 43125, 1, "transport_failure"), /authentication must be confirmed/i);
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
    assert.equal(state.authState, "AUTH_CHALLENGE_REQUIRED");
    assert.equal(state.automaticNavigationCount, 0);
    assert.equal(state.automaticReloadCount, 0);
    assert.equal(state.automaticRetryCount, 0);
    assert.equal(fs.existsSync(item.descriptorPath), false);
  } finally {
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test("system Chrome remains an explicit supported mode beside embedded Electron", () => {
  assert.equal(SYSTEM_CHROME_MODE, "SYSTEM_CHROME");
  assert.equal(ELECTRON_EMBEDDED_MODE, "ELECTRON_EMBEDDED");
});

test("a user focus activates the existing ChatGPT page without spawning a blank tab", async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zlp-system-browser-focus-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const activations = [];
  let unrefCount = 0;
  const child = { pid: 43123, once() {}, unref() { unrefCount += 1; } };
  const processHost = new SystemBrowserProcess({
    env: { LOCALAPPDATA: root },
    findBrowser: () => ({ family: "chrome", executable: "C:\\Chrome\\chrome.exe" }),
    waitForReady: async () => true,
    platform: "win32",
    launchWindowsProcess: (executable, args, options) => {
      calls.push({ executable, args, options });
      return child;
    },
    listTargets: async () => [{ id: "chatgpt-tab", type: "page", url: "https://chatgpt.com/" }],
    activateTarget: async (port, id) => activations.push({ port, id }),
    readOwnership: async () => calls.length ? ownedEvidence("C:\\Chrome\\chrome.exe", systemBrowserProfilePath({ LOCALAPPDATA: root }), processHost.debugPort, child.pid) : { complete: true, processes: [], listeners: [] },
  });
  await processHost.open();
  await processHost.focus();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes("https://chatgpt.com/"));
  assert.equal(calls[0].options.env.LOCALAPPDATA, root);
  assert.equal(unrefCount, 1);
  assert.deepEqual(activations, [{ port: processHost.debugPort, id: "chatgpt-tab" }]);
  assert.equal(processHost.snapshot().initialNavigationCount, 1);
  assert.equal(processHost.snapshot().processIsolation, "WMI_OUTSIDE_LAUNCHER_JOB");
});

test("Windows durable process launcher uses hidden WMI creation and preserves quoted arguments", () => {
  const calls = [];
  const child = launchWindowsProcessOutsideJob("C:\\Program Files\\Chrome\\chrome.exe", [
    "--user-data-dir=C:\\Private Profile", '--marker=quote"inside',
  ], {
    env: { SYSTEMROOT: "C:\\Windows" },
    spawnSyncProcess: (executable, args, options) => {
      calls.push({ executable, args, options });
      return { status: 0, stdout: "43123", stderr: "" };
    },
  });
  assert.equal(child.pid, 43123);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executable, "powershell.exe");
  assert.ok(calls[0].args.includes("-WindowStyle"));
  assert.ok(calls[0].args.includes("Hidden"));
  assert.equal(calls[0].options.windowsHide, true);
  const encoded = calls[0].args.at(-1);
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.match(script, /Invoke-CimMethod -ClassName Win32_Process/);
  const commandMatch = /FromBase64String\('([^']+)'\)/.exec(script);
  assert.ok(commandMatch);
  const commandLine = Buffer.from(commandMatch[1], "base64").toString("utf16le");
  assert.match(commandLine, /^"C:\\Program Files\\Chrome\\chrome\.exe"/);
  assert.match(commandLine, /"--user-data-dir=C:\\Private Profile"/);
  assert.match(commandLine, /"--marker=quote\\"inside"/);
});

test("reattaching a browser with only a blank tab opens ChatGPT exactly once", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zlp-system-browser-blank-session-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = "C:\\Chrome\\chrome.exe";
  const profilePath = systemBrowserProfilePath({ LOCALAPPDATA: root });
  fs.mkdirSync(profilePath, { recursive: true });
  fs.writeFileSync(path.join(profilePath, ".zhiluopan-system-browser.json"), JSON.stringify({
    version: 1,
    pid: process.pid,
    debugPort: 43123,
    executable,
    profilePath,
  }));
  const opened = [];
  const processHost = new SystemBrowserProcess({
    env: { LOCALAPPDATA: root },
    findBrowser: () => ({ family: "chrome", executable }),
    waitForReady: async () => true,
    listTargets: async () => [{ id: "blank-tab", type: "page", url: "chrome://newtab/" }],
    openTarget: async (port, url) => opened.push({ port, url }),
    readOwnership: async () => ownedEvidence(executable, profilePath, 43123, process.pid),
  });

  const state = await processHost.open({ focusExisting: false });

  assert.deepEqual(opened, [{ port: 43123, url: "https://chatgpt.com/" }]);
  assert.equal(state.initialNavigationCount, 1);
});

test("launcher restart reattaches the persisted dedicated Chrome session without navigation", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zlp-system-browser-session-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = "C:\\Chrome\\chrome.exe";
  const profilePath = systemBrowserProfilePath({ LOCALAPPDATA: root });
  fs.mkdirSync(profilePath, { recursive: true });
  fs.writeFileSync(path.join(profilePath, ".zhiluopan-system-browser.json"), JSON.stringify({
    version: 1,
    pid: process.pid,
    debugPort: 43123,
    executable,
    profilePath,
  }));
  let spawned = false;
  const readyPorts = [];
  const processHost = new SystemBrowserProcess({
    env: { LOCALAPPDATA: root },
    findBrowser: () => ({ family: "chrome", executable }),
    spawnProcess: () => {
      spawned = true;
      throw new Error("persisted browser must be reused");
    },
    waitForReady: async port => { readyPorts.push(port); },
    listTargets: async () => [{ id: "chatgpt-tab", type: "page", url: "https://chatgpt.com/" }],
    readOwnership: async () => ownedEvidence(executable, profilePath, 43123, process.pid),
  });

  const state = await processHost.open({ focusExisting: false });

  assert.equal(spawned, false);
  assert.deepEqual(readyPorts, []); // TCP openness alone is no longer ownership evidence.
  assert.equal(state.remoteDebugAddress, "127.0.0.1:43123");
  assert.equal(state.initialNavigationCount, 0);
});

test("launcher restart requires proven real CDP owner when Chrome's legacy bootstrap pid has exited", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zlp-system-browser-bootstrap-pid-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = "C:\\Chrome\\chrome.exe";
  const profilePath = systemBrowserProfilePath({ LOCALAPPDATA: root });
  fs.mkdirSync(profilePath, { recursive: true });
  fs.writeFileSync(path.join(profilePath, ".zhiluopan-system-browser.json"), JSON.stringify({
    version: 1,
    pid: 2_147_483_000,
    debugPort: 43123,
    executable,
    profilePath,
  }));
  let spawned = false;
  const processHost = new SystemBrowserProcess({
    env: { LOCALAPPDATA: root },
    findBrowser: () => ({ family: "chrome", executable }),
    spawnProcess: () => {
      spawned = true;
      throw new Error("live persisted CDP must be reused");
    },
    waitForReady: async port => assert.equal(port, 43123),
    listTargets: async () => [{ id: "chatgpt-tab", type: "page", url: "https://chatgpt.com/" }],
    readOwnership: async () => ownedEvidence(executable, profilePath, 43123, 43200),
  });

  const state = await processHost.open({ focusExisting: false });

  assert.equal(spawned, false);
  assert.equal(state.remoteDebugAddress, "127.0.0.1:43123");
  assert.equal(state.initialNavigationCount, 0);
});

function ownedEvidence(executable, profilePath, port, pid) {
  return { complete: true, processes: [{ pid, createdAtMs: 12345, executable,
    commandLine: `"${executable}" --user-data-dir="${profilePath}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` }],
  listeners: [{ pid, port, address: "127.0.0.1" }] };
}

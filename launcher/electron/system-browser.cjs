const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { randomBytes, createHash } = require("node:crypto");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");
const { readSystemBrowserOwnership, inspectSystemBrowserSession } = require("./system-browser-ownership.cjs");
const {
  BROWSER_HELPER_CLEANUP_UNCONFIRMED,
  verifyConnectorWithBrowserHelper,
  verifyManualAuthReadinessWithBrowserHelper,
} = require("./browser-helper-verifier.cjs");

const SYSTEM_CHROME_MODE = "SYSTEM_CHROME";
const ELECTRON_EMBEDDED_MODE = "ELECTRON_EMBEDDED";
const SYSTEM_BROWSER_PARTITION = "system:zhiluopan-ai-model-browser";
const CHATGPT_URL = "https://chatgpt.com/";
// The browser worker can spend up to 10 seconds waiting for the restored composer and
// another 10 seconds waiting for the model control after CDP attachment. Keep the host
// deadline above that bounded work so a healthy cold session is not forced into manual auth.
const MANUAL_AUTH_READINESS_TIMEOUT_MS = 30_000;
// A cold ChatGPT page can expose the CDP target well before its React composer hydrates.
// Keep the single automatic retry genuinely delayed so a valid saved session is not left
// behind the manual confirmation gate just because both probes ran during the same startup
// hydration window.
const SAVED_SESSION_READINESS_RETRY_DELAY_MS = 30_000;
const SYSTEM_BROWSER_READY_TIMEOUT_MS = 12_000;
const SYSTEM_BROWSER_SESSION_FILE = ".zhiluopan-system-browser.json";
const OWNED_AUTH_LIFECYCLE = Symbol("owned system browser lifecycle");
const AUTH_CHALLENGE_PATTERN = /AUTOMATION_TRIGGERED_SECURITY_CHALLENGE|verify you are human|security check|cloudflare/i;
const AUTH_SESSION_EXPIRED_PATTERN = /authentication is required|signed out|sign in|login (?:is )?expired|login-button|signup-button|chatgpt_auth_session_invalid|chatgpt_authentication_required/i;
const AUTH_READINESS_TRANSIENT_PATTERN = /(?:browser helper|chatgpt) manual-auth readiness timed out|manual-auth readiness did not expose a model selector|did not expose exactly one visible composer/i;

function loopbackPortAccepting(port, createConnection = net.createConnection) {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitForLoopbackCdp(port, timeoutMs = SYSTEM_BROWSER_READY_TIMEOUT_MS, options = {}) {
  const probe = options.probe || loopbackPortAccepting;
  const now = options.now || Date.now;
  const wait = options.wait || (delayMs => new Promise(resolve => setTimeout(resolve, delayMs)));
  const deadline = now() + timeoutMs;
  while (true) {
    // The Electron main thread can be occupied by a bounded synchronous startup check while
    // Chrome finishes opening. Always probe once after the timer resumes, even if that resume
    // happened beyond the nominal deadline, so an already-ready CDP endpoint is not rejected.
    if (await probe(port)) return true;
    const remainingMs = deadline - now();
    if (remainingMs <= 0) break;
    await wait(Math.min(100, remainingMs));
  }
  throw new Error(`System Chrome CDP endpoint did not become ready within ${timeoutMs}ms`);
}

function candidateSystemBrowsers(platform = process.platform, env = process.env) {
  if (platform === "win32") {
    return [
      { family: "chrome", executable: path.join(env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe") },
      { family: "chrome", executable: path.join(env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe") },
      { family: "chrome", executable: path.join(env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe") },
      { family: "edge", executable: path.join(env["PROGRAMFILES(X86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe") },
      { family: "edge", executable: path.join(env.PROGRAMFILES || "", "Microsoft", "Edge", "Application", "msedge.exe") },
      { family: "edge", executable: path.join(env.LOCALAPPDATA || "", "Microsoft", "Edge", "Application", "msedge.exe") },
    ];
  }
  if (platform === "darwin") {
    return [
      { family: "chrome", executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      { family: "edge", executable: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
    ];
  }
  return [
    { family: "chrome", executable: "/usr/bin/google-chrome-stable" },
    { family: "chrome", executable: "/usr/bin/google-chrome" },
    { family: "edge", executable: "/usr/bin/microsoft-edge-stable" },
  ];
}

function findSystemBrowser(options = {}) {
  const exists = options.existsSync || fs.existsSync;
  const candidates = options.candidates || candidateSystemBrowsers(options.platform, options.env);
  return candidates.find(candidate => candidate.executable && exists(candidate.executable)) || null;
}

function systemBrowserProfilePath(env = process.env, homeDirectory = null) {
  // Candidate instances must be able to keep browser storage independent without
  // replacing LOCALAPPDATA (which is also used to discover the browser binary).
  const configuredProfile = env.CODEX_WEB_GPT_MODEL_BROWSER_PROFILE?.trim();
  if (configuredProfile) {
    if (!path.isAbsolute(configuredProfile)) {
      throw new Error("CODEX_WEB_GPT_MODEL_BROWSER_PROFILE must be an absolute path");
    }
    return path.resolve(configuredProfile);
  }
  const localRoot = env.LOCALAPPDATA || (homeDirectory ? path.join(homeDirectory, "AppData", "Local") : "");
  if (!localRoot) throw new Error("LOCALAPPDATA is required for the dedicated system-browser profile");
  return path.join(localRoot, "ZhiluopanAI", "ModelBrowserProfile");
}

async function reserveLoopbackPort(createServer = net.createServer) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (!Number.isInteger(port) || port < 1) throw new Error("Could not reserve a loopback browser debugging port");
  return port;
}

function systemBrowserArguments({ debugPort, profilePath, initialNavigation }) {
  const args = [
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-mode",
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profilePath}`,
  ];
  if (initialNavigation) args.push("--new-window", CHATGPT_URL);
  return args;
}

function quoteWindowsCommandArgument(value) {
  const argument = String(value);
  if (!/[\s"]/u.test(argument)) return argument;
  let result = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      result += `${"\\".repeat((backslashes * 2) + 1)}"`;
      backslashes = 0;
      continue;
    }
    result += `${"\\".repeat(backslashes)}${character}`;
    backslashes = 0;
  }
  return `${result}${"\\".repeat(backslashes * 2)}"`;
}

function launchWindowsProcessOutsideJob(executable, args, options = {}) {
  const spawnSyncProcess = options.spawnSyncProcess || spawnSync;
  const commandLine = [executable, ...args].map(quoteWindowsCommandArgument).join(" ");
  const commandLineBase64 = Buffer.from(commandLine, "utf16le").toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$commandLine=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${commandLineBase64}'))`,
    "$result=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$commandLine} -ErrorAction Stop",
    "if($null -eq $result -or [int]$result.ReturnValue -ne 0 -or [int]$result.ProcessId -lt 1){throw 'Win32_Process.Create failed'}",
    "[Console]::Out.Write([string][int]$result.ProcessId)",
  ].join("\n");
  const encodedScript = Buffer.from(script, "utf16le").toString("base64");
  const launched = spawnSyncProcess("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
    "-EncodedCommand", encodedScript,
  ], {
    env: options.env || process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  if (launched.error || launched.status !== 0) {
    const detail = String(launched.stderr || launched.error?.message || "unknown error").trim().slice(0, 500);
    throw new Error(`Could not launch durable system browser outside the Launcher job: ${detail}`);
  }
  const pid = Number(String(launched.stdout || "").trim());
  if (!Number.isInteger(pid) || pid < 1) {
    throw new Error("Durable system-browser launcher returned an invalid process id");
  }
  return {
    pid,
    once() { return this; },
    unref() {},
  };
}

function requestLoopbackCdp(port, pathname, { method = "GET", expectJson = true } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: pathname,
      method,
    }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.once("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`System Chrome CDP request failed (${response.statusCode || "unknown"}): ${body.slice(0, 200)}`));
          return;
        }
        if (!expectJson) {
          resolve(body);
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error("System Chrome CDP returned invalid JSON"));
        }
      });
    });
    request.setTimeout(2_000, () => request.destroy(new Error("System Chrome CDP request timed out")));
    request.once("error", reject);
    request.end();
  });
}

async function listSystemBrowserTargets(port) {
  const targets = await requestLoopbackCdp(port, "/json/list");
  if (!Array.isArray(targets)) throw new Error("System Chrome CDP target list is invalid");
  return targets;
}

async function activateSystemBrowserTarget(port, targetId) {
  await requestLoopbackCdp(port, `/json/activate/${encodeURIComponent(targetId)}`, {
    method: "PUT",
    expectJson: false,
  });
}

async function openSystemBrowserTarget(port, url) {
  return await requestLoopbackCdp(port, `/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
}

function isChatGptPageTarget(target) {
  if (target?.type !== "page" || typeof target.url !== "string") return false;
  try {
    const parsed = new URL(target.url);
    return parsed.protocol === "https:"
      && (parsed.hostname === "chatgpt.com" || parsed.hostname.endsWith(".chatgpt.com"));
  } catch {
    return false;
  }
}

class SystemBrowserProcess {
  constructor({
    logger,
    env = process.env,
    spawnProcess = spawn,
    spawnSyncProcess = spawnSync,
    platform = process.platform,
    launchWindowsProcess = launchWindowsProcessOutsideJob,
    findBrowser = findSystemBrowser,
    waitForReady = waitForLoopbackCdp,
    listTargets = listSystemBrowserTargets,
    activateTarget = activateSystemBrowserTarget,
    openTarget = openSystemBrowserTarget,
    readOwnership = readSystemBrowserOwnership,
    reservePort = reserveLoopbackPort,
  } = {}) {
    this.logger = logger;
    this.env = env;
    this.spawnProcess = spawnProcess;
    this.spawnSyncProcess = spawnSyncProcess;
    this.platform = platform;
    this.launchWindowsProcess = launchWindowsProcess;
    this.browser = findBrowser({ env });
    this.profilePath = systemBrowserProfilePath(env);
    this.sessionPath = path.join(this.profilePath, SYSTEM_BROWSER_SESSION_FILE);
    this.waitForReady = waitForReady;
    this.listTargets = listTargets;
    this.activateTarget = activateTarget;
    this.openTarget = openTarget;
    this.readOwnership = readOwnership;
    this.reservePort = reservePort;
    this.sessionIdentity = null;
    this.openOperation = null;
    this.launchClaimPath = path.join(this.profilePath, ".zhiluopan-browser-launch-claim.json");
    this.debugPort = 0;
    this.child = null;
    this.initialNavigationCount = 0;
    this.focusRequestCount = 0;
  }

  snapshot() {
    return {
      mode: SYSTEM_CHROME_MODE,
      executable: this.browser?.executable || null,
      family: this.browser?.family || null,
      profilePath: this.profilePath,
      remoteDebugAddress: this.debugPort ? `127.0.0.1:${this.debugPort}` : null,
      initialNavigationCount: this.initialNavigationCount,
      focusRequestCount: this.focusRequestCount,
      processIsolation: this.platform === "win32" ? "WMI_OUTSIDE_LAUNCHER_JOB" : "DETACHED_PROCESS_GROUP",
      launched: Boolean(this.debugPort),
    };
  }

  readPersistedSession() {
    try {
      const value = JSON.parse(fs.readFileSync(this.sessionPath, "utf8"));
      if (![1, 2].includes(value?.version)
        || !Number.isInteger(value.pid)
        || value.pid < 1
        || !Number.isInteger(value.debugPort)
        || value.debugPort < 1 || value.debugPort > 65535
        || (value.version === 2 && (!Number.isFinite(value.createdAtMs) || value.createdAtMs <= 0))
        || value.profilePath !== this.profilePath
        || value.executable !== this.browser?.executable) throw new Error("Saved system browser ownership does not match");
      return value;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  persistSession(identity) {
    writePrivateFileAtomic(this.sessionPath, `${JSON.stringify({
      version: 2,
      ...identity,
      recordedAt: new Date().toISOString(),
    }, null, 2)}\n`);
  }

  async restorePersistedSession() {
    this.assertProfilePath();
    if (fs.existsSync(this.launchClaimPath)) throw new Error("System browser launch outcome is UNKNOWN; automatic replay is forbidden");
    const saved = this.sessionIdentity || this.readPersistedSession();
    const inspected = await this.inspectOwnership(saved, this.debugPort || saved?.debugPort || 0);
    if (inspected.status === "absent") {
      // No profile process and no old listener: only now discard stale in-memory references.
      this.debugPort = 0;
      this.child = null;
      this.sessionIdentity = null;
      return false;
    }
    this.sessionIdentity = inspected.identity;
    this.debugPort = inspected.identity.debugPort;
    await this.assertLiveOwnedSession({ requirePage: false });
    this.persistSession(inspected.identity);
    this.logger?.info("system_browser.session_reattached", {
      pid: inspected.identity.pid,
      createdAtMs: inspected.identity.createdAtMs,
      profilePath: this.profilePath,
      remoteDebugAddress: `127.0.0.1:${this.debugPort}`,
      automaticNavigationCount: 0,
    });
    return true;
  }

  assertProfilePath() {
    // Do not traverse a junction/symlink into an ordinary browser profile.
    let current = this.profilePath;
    while (true) {
      if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error("System browser profile path contains a link");
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  async inspectOwnership(saved = this.sessionIdentity, port = this.debugPort) {
    this.assertProfilePath();
    return inspectSystemBrowserSession(await this.readOwnership({ platform: this.platform, spawnSyncProcess: this.spawnSyncProcess }), {
      executable: this.browser?.executable, profilePath: this.profilePath, saved, port,
    });
  }

  async assertLiveOwnedSession({ requirePage = true } = {}) {
    const before = await this.inspectOwnership();
    if (before.status !== "owned" || !this.sessionIdentity) throw new Error("System browser owned process is unavailable");
    const targets = await this.listTargets(this.debugPort);
    if (!Array.isArray(targets) || (requirePage && !targets.some(isChatGptPageTarget))) throw new Error("System browser ChatGPT page is unavailable");
    const after = await this.inspectOwnership();
    if (after.status !== "owned" || JSON.stringify(before.identity) !== JSON.stringify(after.identity)) throw new Error("System browser ownership changed during CDP inspection");
    return after.identity;
  }

  async ensureChatGptPage({ activate = false } = {}) {
    if (!this.debugPort) throw new Error("Open the model browser before selecting ChatGPT");
    const identity = await this.assertLiveOwnedSession({ requirePage: false });
    const targets = await this.listTargets(this.debugPort);
    const latest = await this.inspectOwnership();
    if (latest.status !== "owned" || JSON.stringify(latest.identity) !== JSON.stringify(identity)) throw new Error("System browser ownership changed before page action");
    const existing = targets.find(isChatGptPageTarget);
    if (existing?.id) {
      if (activate) await this.activateTarget(this.debugPort, existing.id);
      this.logger?.info("system_browser.chatgpt_page_reused", {
        targetId: existing.id,
        url: existing.url,
        activated: activate,
        navigationCount: 0,
      });
      return false;
    }
    await this.openTarget(this.debugPort, CHATGPT_URL);
    this.initialNavigationCount += 1;
    this.logger?.info("system_browser.chatgpt_page_opened", {
      url: CHATGPT_URL,
      reason: "missing_chatgpt_page",
      navigationCount: 1,
    });
    return true;
  }

  async open({ focusExisting = true } = {}) {
    if (this.openOperation) return await this.openOperation;
    const operation = this.openOwnedSession({ focusExisting });
    this.openOperation = operation;
    try { return await operation; }
    finally { if (this.openOperation === operation) this.openOperation = null; }
  }

  async openOwnedSession({ focusExisting }) {
    if (!this.browser) throw new Error("Google Chrome Stable and Microsoft Edge were not found");
    await this.restorePersistedSession();
    if (this.debugPort) {
      if (focusExisting) return await this.focus();
      await this.ensureChatGptPage();
      return this.snapshot();
    }
    fs.mkdirSync(this.profilePath, { recursive: true, mode: 0o700 });
    this.debugPort = await this.reservePort();
    const launchEvidence = await this.inspectOwnership(null, this.debugPort);
    if (launchEvidence.status !== "absent") throw new Error("System browser appeared before launch; do not launch a duplicate");
    const claim = JSON.stringify({ version: 1, identity: randomBytes(24).toString("hex"), debugPort: this.debugPort,
      executable: this.browser.executable, profilePath: this.profilePath, state: "LAUNCH_OUTCOME_UNKNOWN" });
    // Exclusive durable claim survives a crash/timeout; no caller may blindly launch twice.
    const claimFd = fs.openSync(this.launchClaimPath, "wx", 0o600);
    try { fs.writeFileSync(claimFd, claim); fs.fsyncSync(claimFd); } finally { fs.closeSync(claimFd); }
    // Recheck under the cross-process claim: another opener may have completed since our first snapshot.
    if ((await this.inspectOwnership(null, this.debugPort)).status !== "absent") throw new Error("System browser appeared while claiming launch; refusing duplicate");
    const args = systemBrowserArguments({
      debugPort: this.debugPort,
      profilePath: this.profilePath,
      initialNavigation: true,
    });
    // Node's `detached` option creates a process group but does not break a Windows Job.
    // The desktop host places Launcher children in a kill-on-close Job, so Windows must ask
    // the WMI service to create durable Chrome outside that Job. Other platforms retain the
    // detached process-group launch.
    this.child = this.platform === "win32"
      ? this.launchWindowsProcess(this.browser.executable, args, {
        env: this.env,
        spawnSyncProcess: this.spawnSyncProcess,
      })
      : this.spawnProcess(this.browser.executable, args, {
        detached: true,
        env: this.env,
        stdio: "ignore",
        windowsHide: false,
      });
    this.child.unref?.();
    this.child.once("error", error => {
      this.logger?.error("system_browser.launch_failed", { message: error instanceof Error ? error.message : String(error) });
    });
    await this.waitForReady(this.debugPort, SYSTEM_BROWSER_READY_TIMEOUT_MS);
    const launched = await this.inspectOwnership(null, this.debugPort);
    if (launched.status !== "owned") throw new Error("Launched system browser ownership was not proven");
    this.sessionIdentity = launched.identity;
    // CDP ownership is enough to settle launch; page/auth readiness is a separate bounded probe.
    await this.assertLiveOwnedSession({ requirePage: false });
    this.persistSession(launched.identity);
    if (fs.readFileSync(this.launchClaimPath, "utf8") !== claim) throw new Error("System browser launch claim changed");
    fs.unlinkSync(this.launchClaimPath);
    this.initialNavigationCount += 1;
    this.logger?.info("system_browser.opened_by_user", {
      family: this.browser.family,
      executable: this.browser.executable,
      profilePath: this.profilePath,
      remoteDebugAddress: `127.0.0.1:${this.debugPort}`,
      initialNavigationCount: this.initialNavigationCount,
      processIsolation: this.platform === "win32" ? "WMI_OUTSIDE_LAUNCHER_JOB" : "DETACHED_PROCESS_GROUP",
    });
    return this.snapshot();
  }

  async focus() {
    if (!this.browser || !this.debugPort) throw new Error("Open the model browser before focusing it");
    const navigated = await this.ensureChatGptPage({ activate: true });
    this.focusRequestCount += 1;
    this.logger?.info("system_browser.focus_requested_by_user", {
      focusRequestCount: this.focusRequestCount,
      navigationCount: navigated ? 1 : 0,
    });
    return this.snapshot();
  }
}

class SystemBrowserHost {
  constructor({
    descriptorPath,
    control,
    helper,
    logger,
    lifecycle,
    publishState,
    manualAuthSafeMode = true,
    browserProcess,
    wait,
  }) {
    this.descriptorPath = descriptorPath;
    this.control = control;
    this.helper = helper;
    this.logger = logger;
    this.lifecycle = lifecycle || null;
    this.publishState = publishState;
    this.manualAuthSafeMode = manualAuthSafeMode === true;
    this.browserProcess = browserProcess || new SystemBrowserProcess({ logger });
    this.wait = wait || (delayMs => new Promise(resolve => setTimeout(resolve, delayMs)));
    this.verifyConnectorWithBrowserHelper = verifyConnectorWithBrowserHelper;
    this.verifyManualAuthReadinessWithBrowserHelper = verifyManualAuthReadinessWithBrowserHelper;
    this.surfaceId = randomBytes(24).toString("base64url");
    this.activeTurn = null;
    this.manualOperation = null;
    this.authReadinessAbortController = null;
    this.authConfirmationOperation = null;
    this.connectorVerificationOperation = null;
    this.startupAuthOperation = null;
    this.loginOperation = null;
    this.recoveryOperation = null;
    this.recoveryKey = null;
    this.manualAuthBlocked = false;
    this.postAuthAttachCount = 0;
    this.state = {
      status: "signed-out",
      message: "Open the model browser and sign in manually",
      url: CHATGPT_URL,
      title: "System Chrome · ChatGPT",
      authenticated: false,
      authState: "MANUAL_AUTH_REQUIRED",
      manualAuthSafeMode: true,
      postAuthAttachCount: 0,
      browserMode: SYSTEM_CHROME_MODE,
      browserExecutable: this.browserProcess.browser?.executable || null,
      browserProfilePath: this.browserProcess.profilePath,
      remoteDebugAddress: null,
      browserWorkerStarts: 0,
      cdpAttaches: 0,
      backendReadinessProbes: 0,
      automaticNavigationCount: 0,
      automaticReloadCount: 0,
      automaticRetryCount: 0,
      visible: false,
      surfaceActive: false,
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };
    this.removeDescriptor(true);
    this.logger?.info("browser.manual_auth_safe_mode_initialized", {
      browserMode: SYSTEM_CHROME_MODE,
      browserWorkerStarts: 0,
      cdpAttaches: 0,
      backendReadinessProbes: 0,
      automaticNavigations: 0,
      automaticReloads: 0,
      automaticRetries: 0,
    });
  }

  get activeTraceId() {
    return this.activeTurn?.traceId || null;
  }

  snapshot() {
    const processState = this.browserProcess.snapshot();
    return {
      ...this.state,
      browserExecutable: processState.executable,
      browserProfilePath: processState.profilePath,
      remoteDebugAddress: processState.remoteDebugAddress,
      visible: processState.launched,
      activeTraceId: this.activeTraceId,
      tabs: [{
        id: "home",
        traceId: this.activeTraceId,
        title: "System Chrome · ChatGPT",
        status: this.activeTraceId ? "running" : this.state.authenticated ? "ready" : "signed-out",
        loading: false,
        active: true,
        closable: false,
      }],
      activeTabId: "home",
      maxTabs: 1,
    };
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    const snapshot = this.snapshot();
    this.publishState?.(snapshot);
    return snapshot;
  }

  setBounds() {}
  setSurfaceActive() { return this.snapshot(); }
  hide() { return this.snapshot(); }
  selectTab() { return this.snapshot(); }
  closeTab() { return this.snapshot(); }
  navigate() { throw new Error("Automatic navigation is disabled for the system model browser"); }

  async openLogin() {
    if (this.activeTraceId || this.manualOperation || this.recoveryOperation || this.startupAuthOperation || this.loginOperation) throw new Error("System browser lifecycle operation is busy");
    const operation = this.openLoginOwned();
    this.loginOperation = operation;
    try { return await operation; }
    catch (error) {
      this.removeDescriptor(true);
      if (!this.manualAuthBlocked) this.setState({ status: "error", authenticated: false, authState: "MANUAL_AUTH_IN_PROGRESS",
        message: "Model browser opening did not prove a live owned session" });
      throw error;
    }
    finally { if (this.loginOperation === operation) this.loginOperation = null; }
  }

  async openLoginOwned() {
    const opened = await this.browserProcess.open();
    if (this.state.authState === "AUTH_READY" && this.state.authenticated) {
      return await this.confirmManualAuthentication("智罗盘AI", OWNED_AUTH_LIFECYCLE);
    }
    return this.setState({
      status: "signed-out",
      message: "Complete sign-in and security checks in the model browser, then confirm login",
      authenticated: false,
      authState: "MANUAL_AUTH_IN_PROGRESS",
      url: CHATGPT_URL,
      visible: true,
      remoteDebugAddress: opened.remoteDebugAddress,
      automaticNavigationCount: 0,
    });
  }

  async reveal() {
    await this.browserProcess.focus();
    return this.snapshot();
  }

  show() {
    return this.reveal();
  }

  async confirmManualAuthentication(appName, authority) {
    if (authority !== OWNED_AUTH_LIFECYCLE && (this.loginOperation || this.recoveryOperation || this.startupAuthOperation)) throw new Error("System browser lifecycle operation is busy");
    if (this.authConfirmationOperation) return await this.authConfirmationOperation;
    const operation = this.runAuthenticationReadiness(appName);
    let cleanupUnconfirmed = false;
    const tracked = operation.catch(error => {
      cleanupUnconfirmed = error?.code === BROWSER_HELPER_CLEANUP_UNCONFIRMED;
      throw error;
    }).finally(() => {
      if (!cleanupUnconfirmed && this.authConfirmationOperation === tracked) this.authConfirmationOperation = null;
    });
    this.authConfirmationOperation = tracked;
    return await tracked;
  }

  async runAuthenticationReadiness(appName) {
    if (!this.browserProcess.debugPort) throw new Error("Open the model browser before confirming login");
    if (this.activeTraceId) throw new Error(`Cannot confirm login while turn ${this.activeTraceId} is active`);
    if (this.authReadinessAbortController) throw new Error("System-browser login confirmation is already running");
    if (this.manualOperation) throw new Error("System browser lifecycle operation is busy");
    if (typeof appName !== "string" || !appName.trim() || appName.length > 80) {
      throw new Error("Manual-auth readiness connector name is invalid");
    }
    const controller = new AbortController();
    this.authReadinessAbortController = controller;
    this.manualOperation = "manual authentication readiness";
    let attachCount = this.postAuthAttachCount;
    let cleanupUnconfirmed = false;
    this.setState({
      status: "testing",
      message: "Checking login status…",
      authenticated: false,
      authState: "AUTH_CONFIRMING",
    });
    try {
      await this.browserProcess.assertLiveOwnedSession({ requirePage: false });
      if (!this.writeDescriptor({ allowManualAuthProbe: true })) throw new Error("System Chrome browser descriptor is unavailable");
      attachCount = ++this.postAuthAttachCount;
      this.setState({ postAuthAttachCount: attachCount, browserWorkerStarts: attachCount,
        cdpAttaches: attachCount, backendReadinessProbes: attachCount });
      this.logger?.info("browser.manual_auth_readiness_attach_started", {
        browserMode: SYSTEM_CHROME_MODE, attachCount, timeoutMs: MANUAL_AUTH_READINESS_TIMEOUT_MS,
        messageSubmitted: false, automaticNavigationCount: 0,
      });
      const readiness = await this.verifyManualAuthReadinessWithBrowserHelper({
        helper: this.helper,
        descriptorPath: this.descriptorPath,
        appName: appName.trim(),
        logger: this.logger,
        timeoutMs: MANUAL_AUTH_READINESS_TIMEOUT_MS,
        signal: controller.signal,
      });
      if (readiness?.authenticated !== true || readiness.composerReady !== true || readiness.modelSelectorReady !== true
        || !isChatGptPageTarget({ type: "page", url: readiness.url })) throw new Error("System browser readiness did not prove authentication and page controls");
      await this.browserProcess.assertLiveOwnedSession();
      this.manualAuthBlocked = false;
      if (readiness.subscriptionMetadataTransient === true) {
        this.logger?.warn("browser.subscription_metadata_transient", {
          classification: "SUBSCRIPTION_METADATA_TRANSIENT",
          nonFatal: true,
          browserMode: SYSTEM_CHROME_MODE,
        });
      }
      const snapshot = this.setState({
        status: "ready",
        message: "ChatGPT is signed in and the model connection is ready",
        authenticated: true,
        authState: "AUTH_READY",
        url: readiness.url,
      });
      this.writeDescriptor();
      this.logger?.info("browser.manual_auth_readiness_attach_completed", {
        browserMode: SYSTEM_CHROME_MODE,
        attachCount,
        composerReady: readiness.composerReady,
        modelSelectorReady: readiness.modelSelectorReady,
        messageSubmitted: false,
        conversationCreated: false,
      });
      return snapshot;
    } catch (error) {
      cleanupUnconfirmed = error?.code === BROWSER_HELPER_CLEANUP_UNCONFIRMED;
      const message = error instanceof Error ? error.message : String(error);
      this.removeDescriptor(true);
      if (AUTH_CHALLENGE_PATTERN.test(message)) {
        this.manualAuthBlocked = true;
        this.setState({
          status: "signed-out",
          message: "Complete the security check manually; no automatic retry will run",
          authenticated: false,
          authState: "AUTH_CHALLENGE_REQUIRED",
          challengeAt: new Date().toISOString(),
          automaticNavigationCount: 0,
          automaticReloadCount: 0,
          automaticRetryCount: 0,
        });
        this.logger?.warn("browser.manual_auth_challenge_detected", {
          classification: "AUTOMATION_TRIGGERED_SECURITY_CHALLENGE",
          browserMode: SYSTEM_CHROME_MODE,
          attachCount,
          retryCount: 0,
          reloadCount: 0,
          navigationCount: 0,
        });
      } else if (AUTH_SESSION_EXPIRED_PATTERN.test(message)) {
        this.manualAuthBlocked = true;
        this.setState({
          status: "signed-out",
          message: "The saved ChatGPT login has expired; sign in manually, then confirm login",
          authenticated: false,
          authState: "MANUAL_AUTH_REQUIRED",
          automaticRetryCount: 0,
        });
        this.logger?.info("browser.saved_session_expired", {
          classification: "AUTH_SESSION_EXPIRED",
          browserMode: SYSTEM_CHROME_MODE,
          attachCount,
          retryCount: 0,
        });
      } else {
        this.setState({
          status: "error",
          message: `Automatic saved-session check did not complete: ${message}`,
          authenticated: false,
          authState: "MANUAL_AUTH_IN_PROGRESS",
        });
      }
      throw error;
    } finally {
      // Retain the failed operation and lifecycle exclusion even if exit/close arrives later.
      // This is in-process quarantine, not a native or cross-process settlement proof.
      if (!cleanupUnconfirmed) {
        this.authReadinessAbortController = null;
        this.manualOperation = null;
      }
    }
  }

  async refreshAuthentication(appName = "智罗盘AI") {
    if (this.startupAuthOperation) return await this.startupAuthOperation;
    if (this.activeTraceId || this.manualOperation || this.recoveryOperation || this.loginOperation || this.manualAuthBlocked) throw new Error("System browser refresh is blocked by active work or manual authentication");
    const operation = (async () => {
      this.removeDescriptor(true);
      try {
        const opened = await this.browserProcess.open({ focusExisting: false });
        this.setState({
          status: "testing",
          message: "Checking the saved ChatGPT login…",
          authenticated: false,
          authState: "AUTH_CONFIRMING",
          remoteDebugAddress: opened.remoteDebugAddress,
          visible: true,
          automaticNavigationCount: opened.initialNavigationCount,
          automaticReloadCount: 0,
          automaticRetryCount: 0,
        });
        this.logger?.info("browser.saved_session_check_started", {
          browserMode: SYSTEM_CHROME_MODE,
          profilePath: this.browserProcess.profilePath,
          remoteDebugAddress: opened.remoteDebugAddress,
          automaticNavigationCount: opened.initialNavigationCount,
          retryCount: 0,
        });
        let retryCount = 0;
        for (;;) {
          try {
            const state = await this.confirmManualAuthentication(appName, OWNED_AUTH_LIFECYCLE);
            this.logger?.info("browser.saved_session_reused", {
              browserMode: SYSTEM_CHROME_MODE,
              authState: state.authState,
              attachCount: this.postAuthAttachCount,
              retryCount,
            });
            return state;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const transientReadinessFailure = AUTH_READINESS_TRANSIENT_PATTERN.test(message)
              && error?.code !== BROWSER_HELPER_CLEANUP_UNCONFIRMED
              && this.state.authState !== "AUTH_CHALLENGE_REQUIRED"
              && this.state.authState !== "MANUAL_AUTH_REQUIRED";
            if (retryCount === 0 && transientReadinessFailure) {
              retryCount = 1;
              this.setState({
                status: "testing",
                message: "The saved ChatGPT page is still loading; checking once more…",
                authenticated: false,
                authState: "AUTH_CONFIRMING",
                automaticRetryCount: retryCount,
              });
              this.logger?.warn("browser.saved_session_readiness_retry_scheduled", {
                browserMode: SYSTEM_CHROME_MODE,
                classification: "SAVED_SESSION_HYDRATION_TRANSIENT",
                message,
                retryCount,
                retryDelayMs: SAVED_SESSION_READINESS_RETRY_DELAY_MS,
                navigationCount: 0,
                reloadCount: 0,
              });
              await this.wait(SAVED_SESSION_READINESS_RETRY_DELAY_MS);
              continue;
            }
            this.logger?.warn("browser.saved_session_check_stopped", {
              browserMode: SYSTEM_CHROME_MODE,
              authState: this.state.authState,
              message,
              retryCount,
            });
            return this.snapshot();
          }
        }
      } catch (error) {
        this.removeDescriptor(true);
        this.setState({ status: "error", authenticated: false, authState: "MANUAL_AUTH_IN_PROGRESS",
          message: "Saved system browser session is not ready; inspect ownership before recovery" });
        this.logger?.warn("browser.saved_session_check_stopped", {
          browserMode: SYSTEM_CHROME_MODE,
          authState: this.state.authState,
          message: error instanceof Error ? error.message : String(error),
          retryCount: this.state.automaticRetryCount,
        });
        return this.snapshot();
      }
    })();
    const tracked = operation.finally(() => {
      if (this.startupAuthOperation === tracked) this.startupAuthOperation = null;
    });
    this.startupAuthOperation = tracked;
    return await tracked;
  }

  probeAuthentication() {
    return Promise.resolve(this.snapshot());
  }

  logout() {
    if (this.activeTraceId || this.manualOperation || this.loginOperation || this.recoveryOperation || this.startupAuthOperation) return Promise.reject(new Error("System browser lifecycle operation is busy"));
    this.manualAuthBlocked = true;
    this.removeDescriptor(true);
    return Promise.resolve(this.setState({
      status: "signed-out",
      message: "Sign out manually in the dedicated model browser if required",
      authenticated: false,
      authState: "MANUAL_AUTH_REQUIRED",
    }));
  }

  async ensureTurnAdmissionReady() {
    if (this.state.authState !== "AUTH_READY" || !this.state.authenticated) {
      throw new Error("Manual ChatGPT authentication must be confirmed before starting a browser turn");
    }
    if (this.recoveryOperation || this.startupAuthOperation || this.loginOperation) throw new Error("System browser lifecycle operation is busy");
    // A persisted auth flag is not an observation of the current owned process/page.
    await this.confirmManualAuthentication("智罗盘AI");
    if (!this.writeDescriptor()) throw new Error("System Chrome browser descriptor is unavailable");
    return { browser_ready: true, page_ready: true, auth_ready: true };
  }

  beginTurn(traceId, _reveal, helperPid) {
    if (this.recoveryOperation || this.manualOperation || this.startupAuthOperation || this.loginOperation) throw new Error("System browser lifecycle operation is busy");
    if (this.activeTurn) {
      if (this.activeTurn.traceId === traceId && this.activeTurn.helperPid === helperPid) {
        return { surfaceId: this.surfaceId, tabId: "home" };
      }
      throw new Error(`System Chrome already has active turn ${this.activeTurn.traceId}`);
    }
    this.activeTurn = { traceId, helperPid };
    this.setState({ status: "running", message: "ChatGPT is processing a Codex turn" });
    return { surfaceId: this.surfaceId, tabId: "home" };
  }

  async endTurn(traceId, helperPid, status, _hideAfterTurn, message) {
    if (!this.activeTurn || this.activeTurn.traceId !== traceId || this.activeTurn.helperPid !== helperPid) {
      throw new Error("System Chrome turn ownership does not match the active helper");
    }
    this.activeTurn = null;
    const failureMessage = message || `Browser turn ${status}`;
    if (status !== "completed" && AUTH_CHALLENGE_PATTERN.test(failureMessage)) {
      this.manualAuthBlocked = true;
      this.removeDescriptor(true);
      this.setState({
        status: "signed-out",
        message: "Complete the security check manually; no automatic retry will run",
        authenticated: false,
        authState: "AUTH_CHALLENGE_REQUIRED",
        challengeAt: new Date().toISOString(),
        automaticRetryCount: 0,
      });
      this.logger?.warn("browser.turn_auth_challenge_detected", {
        classification: "AUTOMATION_TRIGGERED_SECURITY_CHALLENGE",
        traceId,
        retryCount: 0,
      });
      return;
    }
    if (status !== "completed" && AUTH_SESSION_EXPIRED_PATTERN.test(failureMessage)) {
      this.manualAuthBlocked = true;
      this.removeDescriptor(true);
      this.setState({
        status: "signed-out",
        message: "The saved ChatGPT login has expired; sign in manually, then confirm login",
        authenticated: false,
        authState: "MANUAL_AUTH_REQUIRED",
        automaticRetryCount: 0,
      });
      this.logger?.info("browser.turn_auth_session_expired", {
        classification: "AUTH_SESSION_EXPIRED",
        traceId,
        retryCount: 0,
      });
      return;
    }
    this.setState({
      status: status === "completed" ? "ready" : "error",
      message: status === "completed" ? "No active task" : failureMessage,
    });
  }

  async recoverBrowserNode(traceId, helperPid, attempt, reasonCode) {
    if (typeof reasonCode !== "string" || !/^[a-z0-9_]{3,80}$/.test(reasonCode)) throw new Error("System browser recovery reason is invalid");
    return await this.recoverOwnedBrowser(traceId, helperPid, attempt, "node", reasonCode);
  }

  async recoverBrowserSession(traceId, helperPid, attempt, failureKind) {
    if (!["browser_transport_failure", "model_response_failure"].includes(failureKind)) throw new Error("System browser recovery failure kind is invalid");
    return await this.recoverOwnedBrowser(traceId, helperPid, attempt, "session", failureKind);
  }

  async recoverOwnedBrowser(traceId, helperPid, attempt, kind, reason) {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(traceId || "") || !Number.isInteger(helperPid) || helperPid < 1
      || !Number.isInteger(attempt) || attempt < 1 || attempt > 5) throw new Error("System browser recovery identity is invalid");
    const key = createHash("sha256").update(JSON.stringify([traceId, helperPid, attempt, kind, reason])).digest("hex");
    if (this.recoveryOperation && this.recoveryKey === key) return await this.recoveryOperation;
    if (this.activeTraceId || this.manualOperation || this.startupAuthOperation || this.recoveryOperation || this.loginOperation) throw new Error("Cannot recover system browser during active work");
    if (this.manualAuthBlocked || this.state.authState === "AUTH_CHALLENGE_REQUIRED") throw new Error("Manual ChatGPT authentication must be confirmed before recovery");
    // A receipt consumes this request even if the caller disconnects or the Launcher crashes.
    const receipt = `${this.descriptorPath}.recovery-${key}.json`;
    const fd = fs.openSync(receipt, "wx", 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ version: 1, key, state: "CONSUMED_NO_AUTOMATIC_REPLAY" })); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    this.recoveryKey = key;
    const operation = (async () => {
      this.removeDescriptor(true);
      this.setState({ status: "testing", authenticated: false, authState: "AUTH_CONFIRMING", automaticRetryCount: 0 });
      const previous = this.browserProcess.sessionIdentity || this.browserProcess.readPersistedSession();
      const present = await this.browserProcess.restorePersistedSession();
      if (kind === "session" && present) throw new Error("Healthy owned system browser cannot be claimed as a reset; automatic destructive reset is forbidden");
      await this.browserProcess.open({ focusExisting: false });
      const current = await this.browserProcess.assertLiveOwnedSession({ requirePage: false });
      const reset = !present && (!previous || previous.pid !== current.pid || previous.createdAtMs !== current.createdAtMs);
      if (kind === "session" && !reset) throw new Error("System browser instance replacement was not proven");
      await this.confirmManualAuthentication("智罗盘AI", OWNED_AUTH_LIFECYCLE);
      return { browser_ready: true, page_ready: true, auth_ready: true,
        ...(kind === "session" ? { instance_reset: reset, session_healthy: true, failure_kind: reason } : {}) };
    })();
    this.recoveryOperation = operation;
    try { return await operation; }
    catch (error) {
      this.removeDescriptor(true);
      if (!this.manualAuthBlocked) this.setState({ status: "error", authenticated: false, authState: "MANUAL_AUTH_IN_PROGRESS",
        message: "System browser recovery did not prove readiness; do not replay this request" });
      throw error;
    } finally {
      if (this.recoveryOperation === operation) { this.recoveryOperation = null; this.recoveryKey = null; }
    }
  }

  returnToIdle() { return Promise.resolve(this.snapshot()); }
  waitForAuthenticated() {
    return this.state.authenticated
      ? Promise.resolve(this.snapshot())
      : Promise.reject(new Error("System Chrome authentication has not been confirmed"));
  }
  smokeTest() { return Promise.reject(new Error("Run a real isolated Codex turn to verify the system model browser")); }

  async verifyConnector(appName) {
    if (this.connectorVerificationOperation) {
      if (this.connectorVerificationOperation.appName !== appName) {
        throw new Error("System browser verification is busy with another connector");
      }
      return await this.connectorVerificationOperation.promise;
    }
    const operation = { appName, promise: null };
    this.connectorVerificationOperation = operation;
    let ownsManualOperation = false;
    let cleanupUnconfirmed = false;
    operation.promise = (async () => {
      try {
        await this.ensureTurnAdmissionReady();
        // Authentication has settled; acquire the connector check's own exclusion.
        if (this.activeTraceId || this.manualOperation || this.recoveryOperation
          || this.startupAuthOperation || this.loginOperation) {
          throw new Error("System browser lifecycle operation is busy");
        }
        this.manualOperation = "connector verification";
        ownsManualOperation = true;
        return await this.verifyConnectorWithBrowserHelper({
          helper: this.helper,
          descriptorPath: this.descriptorPath,
          appName,
          logger: this.logger,
        });
      } catch (error) {
        cleanupUnconfirmed = error?.code === BROWSER_HELPER_CLEANUP_UNCONFIRMED;
        throw error;
      } finally {
        // Retain the original rejected operation and exclusion if helper cleanup is unknown.
        if (!cleanupUnconfirmed && this.connectorVerificationOperation === operation) {
          this.connectorVerificationOperation = null;
          if (ownsManualOperation) this.manualOperation = null;
        }
      }
    })();
    return await operation.promise;
  }

  inspectSession(detectPro = false) {
    if (!this.state.authenticated) throw new Error("System Chrome authentication has not been confirmed");
    return Promise.resolve({
      authenticated: true,
      temporary: true,
      url: this.state.url,
      ...(detectPro ? { proAvailable: false } : {}),
    });
  }

  removeDescriptor(force = false) {
    try {
      const current = JSON.parse(fs.readFileSync(this.descriptorPath, "utf8"));
      if (force || current.pid === process.pid) fs.rmSync(this.descriptorPath, { force: true });
    } catch {}
  }

  writeDescriptor({ allowManualAuthProbe = false } = {}) {
    if (!this.browserProcess.debugPort) return false;
    if (this.state.authState !== "AUTH_READY" && allowManualAuthProbe !== true) {
      this.removeDescriptor(true);
      return false;
    }
    const descriptor = {
      version: 1,
      kind: "codex-web-gpt-launcher",
      pid: process.pid,
      endpoint: `http://127.0.0.1:${this.browserProcess.debugPort}`,
      control: this.control,
      helper: this.helper,
      partition: SYSTEM_BROWSER_PARTITION,
      idleUrl: CHATGPT_URL,
      surfaceId: this.surfaceId,
      createdAt: new Date().toISOString(),
      manualAuthSafeMode: true,
      authState: this.state.authState,
      readinessProbeOnly: allowManualAuthProbe === true,
      browserMode: SYSTEM_CHROME_MODE,
      browserExecutable: this.browserProcess.browser?.executable || null,
      browserProfilePath: this.browserProcess.profilePath,
    };
    writePrivateFileAtomic(this.descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
    return true;
  }

  destroy() {
    this.authReadinessAbortController?.abort();
    this.removeDescriptor(true);
  }
}

module.exports = {
  CHATGPT_URL,
  ELECTRON_EMBEDDED_MODE,
  SYSTEM_BROWSER_PARTITION,
  SYSTEM_CHROME_MODE,
  SystemBrowserHost,
  SystemBrowserProcess,
  launchWindowsProcessOutsideJob,
  quoteWindowsCommandArgument,
  candidateSystemBrowsers,
  findSystemBrowser,
  waitForLoopbackCdp,
  reserveLoopbackPort,
  activateSystemBrowserTarget,
  isChatGptPageTarget,
  listSystemBrowserTargets,
  openSystemBrowserTarget,
  systemBrowserArguments,
  systemBrowserProfilePath,
  waitForLoopbackCdp,
};

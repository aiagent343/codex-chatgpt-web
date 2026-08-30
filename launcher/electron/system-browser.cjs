const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");
const { processRunning } = require("./process-tree.cjs");
const {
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
      if (value?.version !== 1
        || !Number.isInteger(value.pid)
        || value.pid < 1
        || !Number.isInteger(value.debugPort)
        || value.debugPort < 1
        || value.profilePath !== this.profilePath
        || value.executable !== this.browser?.executable) return null;
      return value;
    } catch {
      return null;
    }
  }

  persistSession(pid) {
    if (!Number.isInteger(pid) || pid < 1) return;
    writePrivateFileAtomic(this.sessionPath, `${JSON.stringify({
      version: 1,
      pid,
      debugPort: this.debugPort,
      executable: this.browser?.executable || null,
      profilePath: this.profilePath,
      recordedAt: new Date().toISOString(),
    }, null, 2)}\n`);
  }

  async restorePersistedSession() {
    const saved = this.readPersistedSession();
    if (!saved) return false;
    const recordedPidRunning = processRunning(saved.pid);
    try {
      await this.waitForReady(saved.debugPort, 1_500);
    } catch {
      return false;
    }
    this.debugPort = saved.debugPort;
    this.logger?.info("system_browser.session_reattached", {
      pid: saved.pid,
      recordedPidRunning,
      profilePath: this.profilePath,
      remoteDebugAddress: `127.0.0.1:${this.debugPort}`,
      automaticNavigationCount: 0,
    });
    return true;
  }

  async ensureChatGptPage({ activate = false } = {}) {
    if (!this.debugPort) throw new Error("Open the model browser before selecting ChatGPT");
    const targets = await this.listTargets(this.debugPort);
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
    if (!this.browser) throw new Error("Google Chrome Stable and Microsoft Edge were not found");
    if (!this.debugPort) await this.restorePersistedSession();
    if (this.debugPort) {
      if (focusExisting) return await this.focus();
      await this.ensureChatGptPage();
      return this.snapshot();
    }
    fs.mkdirSync(this.profilePath, { recursive: true, mode: 0o700 });
    this.debugPort = await reserveLoopbackPort();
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
    this.persistSession(this.child.pid);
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
    this.startupAuthOperation = null;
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
    const opened = await this.browserProcess.open();
    if (this.state.authState === "AUTH_READY" && this.state.authenticated) {
      return this.setState({
        status: "ready",
        message: "ChatGPT is signed in and the model connection is ready",
        url: CHATGPT_URL,
        visible: true,
        remoteDebugAddress: opened.remoteDebugAddress,
      });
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

  async confirmManualAuthentication(appName) {
    if (this.state.authState === "AUTH_READY" && this.state.authenticated) return this.snapshot();
    if (this.authConfirmationOperation) return await this.authConfirmationOperation;
    const operation = this.runAuthenticationReadiness(appName);
    const tracked = operation.finally(() => {
      if (this.authConfirmationOperation === tracked) this.authConfirmationOperation = null;
    });
    this.authConfirmationOperation = tracked;
    return await tracked;
  }

  async runAuthenticationReadiness(appName) {
    if (!this.browserProcess.debugPort) throw new Error("Open the model browser before confirming login");
    if (this.activeTraceId) throw new Error(`Cannot confirm login while turn ${this.activeTraceId} is active`);
    if (this.authReadinessAbortController) throw new Error("System-browser login confirmation is already running");
    if (typeof appName !== "string" || !appName.trim() || appName.length > 80) {
      throw new Error("Manual-auth readiness connector name is invalid");
    }
    const controller = new AbortController();
    this.authReadinessAbortController = controller;
    this.manualOperation = "manual authentication readiness";
    this.postAuthAttachCount += 1;
    const attachCount = this.postAuthAttachCount;
    this.setState({
      status: "testing",
      message: "Checking login status…",
      authenticated: false,
      authState: "AUTH_CONFIRMING",
      postAuthAttachCount: attachCount,
      browserWorkerStarts: attachCount,
      cdpAttaches: attachCount,
      backendReadinessProbes: attachCount,
    });
    this.writeDescriptor({ allowManualAuthProbe: true });
    this.logger?.info("browser.manual_auth_readiness_attach_started", {
      browserMode: SYSTEM_CHROME_MODE,
      attachCount,
      timeoutMs: MANUAL_AUTH_READINESS_TIMEOUT_MS,
      messageSubmitted: false,
      automaticNavigationCount: 0,
    });
    try {
      const readiness = await this.verifyManualAuthReadinessWithBrowserHelper({
        helper: this.helper,
        descriptorPath: this.descriptorPath,
        appName: appName.trim(),
        logger: this.logger,
        timeoutMs: MANUAL_AUTH_READINESS_TIMEOUT_MS,
        signal: controller.signal,
      });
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
      const message = error instanceof Error ? error.message : String(error);
      this.removeDescriptor(true);
      if (AUTH_CHALLENGE_PATTERN.test(message)) {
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
      this.authReadinessAbortController = null;
      this.manualOperation = null;
    }
  }

  async refreshAuthentication(appName = "智罗盘AI") {
    if (this.state.authState === "AUTH_READY" && this.state.authenticated) return this.snapshot();
    if (this.startupAuthOperation) return await this.startupAuthOperation;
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
            const state = await this.confirmManualAuthentication(appName);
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
    if (!this.writeDescriptor()) throw new Error("System Chrome browser descriptor is unavailable");
    return { browser_ready: true, page_ready: true, auth_ready: true };
  }

  beginTurn(traceId, _reveal, helperPid) {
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

  async recoverBrowserNode() {
    await this.ensureTurnAdmissionReady();
    return { browser_ready: true, page_ready: true, auth_ready: true };
  }

  async recoverBrowserSession(_traceId, _helperPid, _attempt, failureKind) {
    await this.ensureTurnAdmissionReady();
    return {
      browser_ready: true,
      page_ready: true,
      auth_ready: true,
      instance_reset: true,
      session_healthy: true,
      failure_kind: failureKind,
    };
  }

  returnToIdle() { return Promise.resolve(this.snapshot()); }
  waitForAuthenticated() {
    return this.state.authenticated
      ? Promise.resolve(this.snapshot())
      : Promise.reject(new Error("System Chrome authentication has not been confirmed"));
  }
  smokeTest() { return Promise.reject(new Error("Run a real isolated Codex turn to verify the system model browser")); }

  async verifyConnector(appName) {
    await this.ensureTurnAdmissionReady();
    return await this.verifyConnectorWithBrowserHelper({
      helper: this.helper,
      descriptorPath: this.descriptorPath,
      appName,
      logger: this.logger,
    });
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

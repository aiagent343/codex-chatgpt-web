const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  Tray,
} = require("electron");
const { BrowserHost } = require("./browser-host.cjs");
const {
  ELECTRON_EMBEDDED_MODE,
  SYSTEM_CHROME_MODE,
  SystemBrowserHost,
} = require("./system-browser.cjs");
const { BrowserControlServer } = require("./control-server.cjs");
const { bindModelBrowserOpenCommand } = require("./model-browser-open-command.cjs");
const { assertModelBrowserOpenIdle } = require("./model-browser-open-admission.cjs");
const { isolatedCodexPaths } = require("./codex-cli-launcher.cjs");
const { managedCodexExecutablePath } = require("./codex-binary-authority.cjs");
const { getAutostart, setAutostart } = require("./autostart.cjs");
const {
  createLifecycleLogger,
  createLogger,
  installProcessDiagnosticGuards,
  registerLoggedIpc,
} = require("./logging.cjs");
const { RuntimeHost } = require("./runtime.cjs");
const { configuredWorkbenchPort, openTrustedWorkbench } = require("./local-launch-targets.cjs");
const { ensurePackagedRuntime } = require("./runtime-install.cjs");
const { RuntimeSupervisor } = require("./runtime-supervisor.cjs");
const { reconcileUnusedRuntime } = require("./abandoned-runtime.cjs");
const { launcherStartupPolicy, runRecoveryDependencyStartup, loadLauncherCheckpointPreparation } = require("./recovery-startup-policy.cjs");
let startupPolicy = { deferred: process.argv.some(arg => arg.startsWith("--recovery-dependency")) };
const {
  bridgeRouteStartupPlan,
  createStateStore,
  nextSessionRefreshReminderAt,
  shouldRepairRouteAfterFailedStartup,
  validateSidebarState,
} = require("./state.cjs");
const {
  MIN_WINDOW_BOUNDS,
  readWindowState,
  trackWindowState,
} = require("./window-state.cjs");

const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
const SOURCE_ROOT = path.resolve(__dirname, "../..");
function resolveUserPath(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.resolve(os.homedir(), value.slice(2));
  }
  return path.resolve(value);
}
const CORE_HOME = process.env.CODEX_CHATGPT_WEB_HOME?.trim()
  ? resolveUserPath(process.env.CODEX_CHATGPT_WEB_HOME.trim())
  : path.join(os.homedir(), ".codex-chatgpt-web");
// Independent launcher validation must not inherit the real Desktop config target.
// This path override is not permission to migrate or operate on that target.
const configuredDesktopCodexHome = process.env.CODEX_WEB_GPT_DESKTOP_CODEX_HOME?.trim();
if (configuredDesktopCodexHome && !path.isAbsolute(configuredDesktopCodexHome)) {
  throw new Error("CODEX_WEB_GPT_DESKTOP_CODEX_HOME must be an absolute path");
}
const DESKTOP_CODEX_HOME = configuredDesktopCodexHome
  ? path.resolve(configuredDesktopCodexHome)
  : path.join(os.homedir(), ".codex");
const ISOLATED_CODEX = isolatedCodexPaths(CORE_HOME);
const MANAGED_CODEX_EXECUTABLE = managedCodexExecutablePath(CORE_HOME);
const BROWSER_DESCRIPTOR_PATH = path.join(CORE_HOME, "runtime", "launcher-browser.json");
const BROWSER_HELPER_PATH = app.isPackaged
  ? path.join(process.resourcesPath, "runtime", "app", "browser-helper.cjs")
  : path.join(SOURCE_ROOT, ".launcher-runtime", "browser-helper.cjs");
const GITHUB_URL = "https://github.com/miuuyy/codex-chatgpt-web";
const X_URL = "https://x.com/miu21590";
const CONNECTORS_URL = "https://chatgpt.com/#settings/Connectors";
const TUNNELS_URL = "https://platform.openai.com/settings/organization/tunnels";
const KEYS_URL = "https://platform.openai.com/settings/organization/api-keys";
const ALLOWED_EXTERNAL_URLS = new Set([GITHUB_URL, X_URL, CONNECTORS_URL, TUNNELS_URL, KEYS_URL]);
const PACKAGED_RENDERER_URL = pathToFileURL(path.join(__dirname, "..", "dist", "index.html")).href;
const APP_ICON_PATH = path.join(__dirname, "..", "assets", "icon.png");
const PRODUCT_DISPLAY_NAME = "智罗盘AI";
// Electron includes app.name in its default User-Agent. Keep the protocol-facing
// product token ASCII, as upstream does, without hiding Electron or its version.
const BROWSER_APPLICATION_NAME = "ZhiLuoPanAI";
const LEGACY_USER_DATA_NAME = "Codex Web GPT";
const MANUAL_AUTH_SAFE_MODE = true;

app.setName(BROWSER_APPLICATION_NAME);
if (process.platform === "win32") app.setAppUserModelId("dev.codexwebgpt.launcher");
const configuredUserData = process.env.CODEX_WEB_GPT_LAUNCHER_DATA_DIR?.trim();
const launcherUserData = configuredUserData
  ? resolveUserPath(configuredUserData)
  : path.join(app.getPath("appData"), LEGACY_USER_DATA_NAME);
fs.mkdirSync(launcherUserData, { recursive: true, mode: 0o700 });
if (process.platform !== "win32") fs.chmodSync(launcherUserData, 0o700);
app.setPath("userData", launcherUserData);
installProcessDiagnosticGuards({
  filePath: path.join(launcherUserData, "logs", "process-stream-errors.log"),
});
const lifecycle = createLifecycleLogger({
  filePath: path.join(launcherUserData, "logs", "lifecycle.jsonl"),
});

let mainWindow = null;
let browserHost = null;
let browserModeOperation = null;
let runtimeHost = null;
let browserControl = null;
let runtimeSupervisor = null;
let tray = null;
let quitting = false;
let shutdownInProgress = false;
let exitCommitted = false;
let cdpPort = 0;
let lastOperation = null;
let catalogVerificationTimer = null;
let catalogVerificationInFlight = false;
let modelBrowserCommandReady = false;
let startupRecoveryError = null;

function openModelBrowser() {
  return browserHost.openLogin();
}

function errorDetail(error) {
  return error instanceof Error ? error.stack || error.message : String(error);
}

function commitAppQuit(reason) {
  lifecycle.info("app.quit_called", { reason, exitCommitted, quitting });
  app.quit();
}

function commitAppExit(code, reason) {
  lifecycle.error("app.exit_called", { code, reason, exitCommitted, quitting });
  app.exit(code);
}

lifecycle.info("process.started", {
  platform: process.platform,
  packaged: app.isPackaged,
  hidden: process.argv.includes("--hidden"),
  smokeTest: process.argv.includes("--launcher-smoke-test"),
});
process.once("exit", (code) => {
  lifecycle.info("process.exit", { code, exitCommitted, quitting });
});
process.on("uncaughtExceptionMonitor", (error, origin) => {
  lifecycle.error("process.uncaught_exception", { origin, message: errorDetail(error) });
});
process.on("unhandledRejection", (reason) => {
  lifecycle.error("process.unhandled_rejection", { message: errorDetail(reason) });
  throw reason instanceof Error ? reason : new Error(String(reason));
});
app.on("will-quit", () => {
  lifecycle.info("app.will_quit", { exitCommitted, quitting });
});
app.on("quit", (_event, code) => {
  lifecycle.info("app.quit", { code, exitCommitted, quitting });
});
// Registering this handler disables Electron's implicit non-macOS quit path. Every normal exit
// must pass through requestQuit(), where owned runtime children are drained and stopped.
app.on("window-all-closed", () => {
  lifecycle.warn("app.window_all_closed", { exitCommitted, quitting, trayAvailable: Boolean(tray) });
});

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function send(channel, value) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, value);
  }
}

function publishOperation(operation) {
  lastOperation = operation;
  send("launcher:operation", operation);
}

function stopCatalogVerificationMonitor() {
  if (catalogVerificationTimer) clearInterval(catalogVerificationTimer);
  catalogVerificationTimer = null;
}

function startCatalogVerificationMonitor({ logger, stateStore }) {
  stopCatalogVerificationMonitor();
  const check = async () => {
    const current = stateStore.read();
    if (current.coreSetupComplete !== true || current.codexCatalogVerified === true) {
      stopCatalogVerificationMonitor();
      return;
    }
    if (catalogVerificationInFlight || !runtimeSupervisor) return;
    catalogVerificationInFlight = true;
    try {
      const config = runtimeSupervisor.readConfig();
      const health = await runtimeSupervisor.proxyHealthPayload(config);
      if (!Number.isInteger(health?.successful_model_catalog_requests)
        || health.successful_model_catalog_requests < 1) return;
      const state = stateStore.update({
        codexCatalogVerified: true,
        codexRestartRequired: false,
      });
      logger.info("codex.model_catalog_verified", {
        requests: health.successful_model_catalog_requests,
        at: health.last_successful_model_catalog_request_at,
      });
      send("launcher:state-changed", state);
      stopCatalogVerificationMonitor();
    } catch (error) {
      logger.debug("codex.model_catalog_verification_pending", {
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      catalogVerificationInFlight = false;
    }
  };
  catalogVerificationTimer = setInterval(() => { void check(); }, 2_000);
  catalogVerificationTimer.unref?.();
  void check();
}

async function restoreCodexRouteAfterRuntimeFailure({ logger, stateStore }) {
  try {
    const route = await runtimeHost.restoreBridgeRoute("runtime-start-fail-safe");
    if (!route.installed || route.active) return { restored: false };
    const state = stateStore.update({
      bridgeEnabled: false,
      codexCatalogVerified: false,
      codexRestartRequired: true,
    });
    send("launcher:state-changed", state);
    stopCatalogVerificationMonitor();
    logger.warn("bridge.route_restored_after_runtime_failure", {
      changed: route.changed === true,
    });
    return { restored: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("bridge.route_restore_after_runtime_failure_failed", { message });
    return { restored: false, error: message };
  }
}

function trayImage() {
  if (process.platform !== "darwin") {
    return nativeImage.createFromPath(APP_ICON_PATH).resize({ width: 18, height: 18 });
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><path d="M4.1 3.4h6.4l3.4 3.4v7.8H7.5l-3.4-3.4V3.4Z" fill="none" stroke="white" stroke-width="1.5" stroke-linejoin="round"/><path d="m7 7 2-2 2 2M7 11l2 2 2-2" fill="none" stroke="white" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const image = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
  image.setTemplateImage(true);
  return image;
}

function createTray(logger) {
  try {
    tray = new Tray(trayImage());
    tray.setToolTip(PRODUCT_DISPLAY_NAME);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `Open ${PRODUCT_DISPLAY_NAME}`, click: () => showMainWindow() },
      { type: "separator" },
      { label: "Quit", click: () => { void requestQuit("tray-quit"); } },
    ]));
    tray.on("click", () => showMainWindow());
    return true;
  } catch (error) {
    tray = null;
    logger.warn("launcher.tray_unavailable", { message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

function showMainWindow() {
  if (startupPolicy.deferred) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function openWebUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Refusing to open a non-web URL: ${parsed.protocol}`);
  }
  await shell.openExternal(parsed.toString());
}

function rendererNavigationAllowed(value) {
  let target;
  try {
    target = new URL(value);
  } catch {
    return false;
  }
  if (isDev) {
    try {
      return target.origin === new URL(process.env.VITE_DEV_SERVER_URL).origin;
    } catch {
      return false;
    }
  }
  target.hash = "";
  target.search = "";
  return target.href === PACKAGED_RENDERER_URL;
}

function windowStateSnapshot(window) {
  return {
    fullScreen: Boolean(window && !window.isDestroyed() && window.isFullScreen()),
    maximized: Boolean(window && !window.isDestroyed() && window.isMaximized()),
  };
}

function createWindow({ logger, stateStore, windowStatePath, startHidden }) {
  const isMac = process.platform === "darwin";
  const state = stateStore.read();
  const windowState = readWindowState(windowStatePath, screen.getAllDisplays());
  const window = new BrowserWindow({
    width: windowState.bounds.width,
    height: windowState.bounds.height,
    ...(Number.isFinite(windowState.bounds.x) && Number.isFinite(windowState.bounds.y)
      ? { x: windowState.bounds.x, y: windowState.bounds.y }
      : {}),
    minWidth: MIN_WINDOW_BOUNDS.width,
    minHeight: MIN_WINDOW_BOUNDS.height,
    title: PRODUCT_DISPLAY_NAME,
    icon: APP_ICON_PATH,
    show: false,
    backgroundColor: isMac ? "#00000000" : "#181818",
    titleBarStyle: isMac ? "hiddenInset" : "hidden",
    transparent: isMac,
    ...(isMac ? {
      trafficLightPosition: { x: 16, y: 17 },
      vibrancy: "under-window",
      visualEffectState: "active",
    } : {
      titleBarOverlay: {
        color: "#181818",
        symbolColor: "#a8a8a8",
        height: 46,
      },
    }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      v8CacheOptions: "bypassHeatCheckAndEagerCompile",
    },
  });
  window.setMenuBarVisibility(false);
  const guardRendererNavigation = (event, url) => {
    if (rendererNavigationAllowed(url)) return;
    event.preventDefault();
    let destination = "invalid URL";
    try { destination = new URL(url).origin; } catch {}
    logger.warn("launcher.renderer_navigation_blocked", { destination });
  };
  window.webContents.on("will-navigate", guardRendererNavigation);
  window.webContents.on("will-redirect", guardRendererNavigation);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (startupPolicy.deferred || startupRecoveryError) return { action: "deny" };
    void openWebUrl(url).catch((error) => {
      logger.warn("launcher.external_url_rejected", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
    return { action: "deny" };
  });
  window.on("close", (event) => {
    lifecycle.info("window.close", {
      quitting,
      keepRunningOnClose: stateStore.read().keepRunningOnClose === true,
      trayAvailable: Boolean(tray),
    });
    if (quitting) return;
    event.preventDefault();
    if (stateStore.read().keepRunningOnClose && tray) {
      lifecycle.info("window.hidden_on_close");
      window.hide();
    } else void requestQuit("window-close");
  });
  window.on("closed", () => {
    lifecycle.info("window.closed", { quitting, exitCommitted });
    if (mainWindow === window) mainWindow = null;
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    lifecycle.error("window.renderer_gone", { reason: details.reason, exitCode: details.exitCode });
  });
  for (const event of ["enter-full-screen", "leave-full-screen", "maximize", "unmaximize"]) {
    window.on(event, () => send("launcher:window-state-changed", windowStateSnapshot(window)));
  }
  window.once("ready-to-show", () => {
    if (startupPolicy.deferred) return;
    if (!state.onboardingComplete && !Number.isFinite(windowState.bounds.x)) window.center();
    if (windowState.maximized) window.maximize();
    if (windowState.fullscreen) window.setFullScreen(true);
    if (!startHidden) window.show();
  });
  trackWindowState(window, windowStatePath, (error) => {
    logger.warn("launcher.window_state_write_failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  });
  logger.info("launcher.window_created", { platform: process.platform, cdpPort });
  return window;
}

async function loadRenderer(window) {
  if (isDev) {
    await window.loadURL(process.env.VITE_DEV_SERVER_URL);
    return;
  }
  await window.loadFile(path.join(__dirname, "..", "dist", "index.html"));
}

function validateLanguage(value) {
  if (value !== "en" && value !== "zh-CN") throw new Error("Language must be en or zh-CN");
  return value;
}

function validateBounds(value) {
  if (!value || typeof value !== "object") throw new Error("Browser bounds are required");
  for (const key of ["x", "y", "width", "height"]) {
    if (!Number.isFinite(value[key])) throw new Error(`Browser bounds ${key} must be finite`);
  }
  return value;
}

function smokePassedForCurrentVersion(state) {
  return state.browserSmokePassed === true && state.browserSmokeVersion === app.getVersion();
}

function runtimeBuildIdentity(runtimeRootProvider) {
  try {
    const root = runtimeRootProvider();
    const manifest = root ? JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")) : null;
    return {
      sourceCommit: typeof manifest?.sourceCommit === "string" ? manifest.sourceCommit : null,
      buildId: typeof manifest?.buildId === "string" ? manifest.buildId : null,
      bundleId: typeof manifest?.bundleId === "string" ? manifest.bundleId : null,
    };
  } catch {
    return { sourceCommit: null, buildId: null, bundleId: null };
  }
}

function createConfiguredBrowserHost(mode, logger) {
  const shared = {
    descriptorPath: BROWSER_DESCRIPTOR_PATH,
    control: browserControl.descriptor(),
    helper: { executable: process.execPath, script: BROWSER_HELPER_PATH },
    logger,
    lifecycle,
    publishState: (state) => send("launcher:browser-state", state),
    manualAuthSafeMode: MANUAL_AUTH_SAFE_MODE,
  };
  if (mode === SYSTEM_CHROME_MODE) return new SystemBrowserHost(shared);
  if (mode !== ELECTRON_EMBEDDED_MODE) throw new Error(`Unknown browser mode: ${mode}`);
  return new BrowserHost({
    ...shared,
    window: mainWindow,
    cdpPort,
  });
}

function registerIpc({ logger, stateStore, runtimeRootProvider }) {
  const handle = (channel, handler) => registerLoggedIpc(ipcMain, logger, channel, (...args) => {
    if (startupRecoveryError && !["launcher:snapshot", "launcher:logs", "launcher:window-state"].includes(channel)) {
      throw startupRecoveryError;
    }
    if (startupPolicy.deferred && !["launcher:snapshot", "launcher:logs", "launcher:window-state"].includes(channel)) {
      throw new Error("Recovery dependency startup defers interactive actions until separate live recovery");
    }
    return handler(...args);
  });
  handle("launcher:snapshot", async () => ({
    state: stateStore.read(),
    browser: browserHost?.snapshot() ?? null,
    mcpCredentialsConfigured: runtimeHost?.mcpCredentialsConfigured() ?? false,
    logs: logger.recent(),
    urls: { github: GITHUB_URL, x: X_URL, connectors: CONNECTORS_URL, tunnels: TUNNELS_URL, keys: KEYS_URL },
    platform: process.platform,
    packaged: app.isPackaged,
    version: app.getVersion(),
    smokePassed: smokePassedForCurrentVersion(stateStore.read()),
    operation: lastOperation,
    buildIdentity: runtimeBuildIdentity(runtimeRootProvider),
  }));

  handle("launcher:set-language", (_event, language) => stateStore.update({ language: validateLanguage(language) }));
  handle("launcher:open-social", async (_event, target) => {
    const url = target === "github" ? GITHUB_URL : target === "x" ? X_URL : null;
    if (!url) throw new Error("Unknown social target");
    await openWebUrl(url);
    const patch = target === "github" ? { githubOpened: true } : { xOpened: true };
    return stateStore.update(patch);
  });
  handle("launcher:complete-onboarding", (_event, language) => {
    const current = stateStore.read();
    if (!current.githubOpened || !current.xOpened) throw new Error("Open the GitHub and X pages before continuing");
    if (current.autoStart) setAutostart(app, true);
    const next = stateStore.update({ language: validateLanguage(language), onboardingComplete: true });
    logger.info("launcher.onboarding_completed", { language: next.language });
    return next;
  });

  handle("launcher:open-external", async (_event, url) => {
    if (!ALLOWED_EXTERNAL_URLS.has(url)) throw new Error("External URL is not allowlisted");
    await openWebUrl(url);
    return true;
  });

  handle("launcher:open-workbench", async () => {
    const activeOperation = runtimeHost.currentOperation();
    if (activeOperation) throw new Error(`Another launcher operation is active: ${activeOperation}`);
    const port = configuredWorkbenchPort();
    const runtime = await runtimeSupervisor.startIfConfigured();
    if (runtime.status !== "ready") {
      throw new Error(`Local runtime is ${runtime.status}${runtime.detail ? `: ${runtime.detail}` : ""}`);
    }
    const result = await openTrustedWorkbench({ port, openExternal: (url) => shell.openExternal(url) });
    logger.info("workbench.opened_by_user", { url: result.url });
    return result;
  });

  handle("launcher:browser-bounds", (_event, bounds) => {
    browserHost?.setBounds(validateBounds(bounds));
    return true;
  });
  handle("launcher:browser-surface-active", (_event, active) => browserHost.setSurfaceActive(active === true));
  handle("launcher:browser-show", () => browserHost.reveal());
  handle("launcher:browser-hide", () => { browserHost?.hide(); return browserHost?.snapshot(); });
  handle("launcher:browser-navigate", (_event, action) => browserHost.navigate(action));
  handle("launcher:browser-tab-select", (_event, tabId) => browserHost.selectTab(tabId));
  handle("launcher:browser-tab-close", (_event, tabId) => browserHost.closeTab(tabId));
  handle("launcher:browser-login", async () => {
    const browser = await browserHost.openLogin();
    if (browser.authenticated) {
      const state = stateStore.update({ sessionRefreshReminderAt: nextSessionRefreshReminderAt() });
      send("launcher:state-changed", state);
    }
    return browser;
  });
  handle("launcher:browser-open-model", openModelBrowser);
  handle("launcher:browser-focus-model", () => browserHost.reveal());
  handle("launcher:browser-mode", async (_event, mode) => {
    if (mode !== SYSTEM_CHROME_MODE && mode !== ELECTRON_EMBEDDED_MODE) {
      throw new Error("Unknown browser mode");
    }
    if (browserModeOperation) {
      if (browserModeOperation.mode !== mode) {
        throw new Error("Previous browser mode change is unsettled; cannot change to another mode");
      }
      return await browserModeOperation.promise;
    }
    if (browserHost?.activeTraceId) throw new Error("Browser mode cannot change during an active turn");
    // Keep the original host (including retained cleanup failures) until its own
    // lifecycle work settles. Replacing it would bypass its operation exclusion.
    if (browserHost && (browserHost.manualOperation || browserHost.authReadinessAbortController
      || browserHost.authConfirmationOperation || browserHost.connectorVerificationOperation
      || browserHost.startupAuthOperation || browserHost.loginOperation
      || browserHost.recoveryOperation || browserHost.turnAdmissionReadiness)) {
      throw new Error("Browser mode cannot change while browser lifecycle work is unsettled");
    }
    if (stateStore.read().browserMode === mode && stateStore.read().browserModePreferenceConfirmed === true) {
      return stateStore.read();
    }
    const operation = { mode, previousHost: browserHost, promise: null };
    browserModeOperation = operation;
    operation.promise = (async () => {
      operation.previousHost?.destroy();
      const state = stateStore.update({
        browserMode: mode,
        browserModePreferenceConfirmed: true,
        browserSmokePassed: false,
        browserSmokeVersion: null,
        sessionRefreshReminderAt: nextSessionRefreshReminderAt(),
      });
      const nextHost = createConfiguredBrowserHost(mode, logger);
      browserHost = nextHost;
      await nextHost.refreshAuthentication(PRODUCT_DISPLAY_NAME);
      send("launcher:browser-state", nextHost.snapshot());
      send("launcher:state-changed", state);
      logger.info("browser.mode_changed", { mode, userInitiated: true });
      return state;
    })().then(state => {
      // Only a fully returned transition releases the original host and operation.
      // Failure keeps its original rejected promise; persisted mode is not success.
      if (browserModeOperation === operation) browserModeOperation = null;
      return state;
    });
    return await operation.promise;
  });
  handle("launcher:browser-auth-complete", async () => {
    logger.info("AUTH_COMPLETE_REQUEST_RECEIVED", {
      transport: "electron-ipc",
      channel: "launcher:browser-auth-complete",
    });
    const browser = browserHost.snapshot().authState === "AUTH_CHECK_FAILED"
      ? await browserHost.refreshAuthentication(PRODUCT_DISPLAY_NAME, { retryFailed: true })
      : await browserHost.confirmManualAuthentication(PRODUCT_DISPLAY_NAME);
    send("launcher:browser-state", browser);
    if (browser.authenticated) {
      const state = stateStore.update({ sessionRefreshReminderAt: nextSessionRefreshReminderAt() });
      send("launcher:state-changed", state);
    }
    return browser;
  });
  handle("launcher:browser-logout", async () => {
    const browser = await browserHost.logout();
    const state = stateStore.update({ sessionRefreshReminderAt: nextSessionRefreshReminderAt() });
    send("launcher:state-changed", state);
    return { browser, state };
  });
  handle("launcher:session-reminder-dismiss", () => {
    const state = stateStore.update({ sessionRefreshReminderAt: nextSessionRefreshReminderAt() });
    send("launcher:state-changed", state);
    return state;
  });
  handle("launcher:browser-smoke", async () => {
    const result = await browserHost.smokeTest();
    stateStore.update({ browserSmokePassed: true, browserSmokeVersion: app.getVersion() });
    return result;
  });
  handle("launcher:mcp-verify", async () => {
    const operationName = "mcp-verification";
    publishOperation({ name: operationName, status: "running", message: "Checking local runtime" });
    const report = await runtimeHost.doctor();
    if (!report.ok) {
      const message = report.checks
        .filter((check) => check.status === "error")
        .map((check) => check.message)
        .filter(Boolean)
        .join("; ") || "The local MCP runtime is not healthy";
      publishOperation({ name: operationName, status: "failed", message });
      return report;
    }
    try {
      publishOperation({ name: operationName, status: "running", message: "Checking ChatGPT connector" });
      await browserHost.verifyConnector(runtimeHost.mcpConnectorName());
      const state = stateStore.update({ mcpSetupComplete: true });
      send("launcher:state-changed", state);
      publishOperation({ name: operationName, status: "completed", message: "Runtime and connector verified" });
      return report;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      publishOperation({ name: operationName, status: "failed", message });
      throw error;
    }
  });

  handle("launcher:doctor", () => runtimeHost.doctor());
  handle("launcher:cancel-turns", () => runtimeHost.cancelBrowserTurns());
  handle("launcher:launch-codex-cli", () => runtimeHost.launchCodexCli());
  handle("launcher:bridge-enabled", async (_event, enabled) => {
    const result = await runtimeHost.setBridgeEnabled(enabled === true);
    const state = stateStore.update({
      bridgeEnabled: result.active,
      codexCatalogVerified: result.active && result.catalogActive !== false,
      codexRestartRequired: false,
    });
    send("launcher:state-changed", state);
    if (result.active) startCatalogVerificationMonitor({ logger, stateStore });
    else stopCatalogVerificationMonitor();
    return state;
  });
  handle("launcher:uninstall-integration", async () => {
    const language = stateStore.read().language;
    const chinese = language === "zh-CN";
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      buttons: chinese ? ["取消", "移除"] : ["Cancel", "Remove"],
      defaultId: 0,
      cancelId: 0,
      title: chinese ? `移除 ${PRODUCT_DISPLAY_NAME}` : `Remove ${PRODUCT_DISPLAY_NAME}`,
      message: chinese
        ? "从 Codex 中移除 ChatGPT Web 模型并恢复此前的模型路由？"
        : "Remove the ChatGPT Web models from Codex and restore the previous model route?",
      detail: chinese
        ? "启动器中的 ChatGPT 登录 profile 会保留。Codex 需要重启一次。"
        : "The launcher's ChatGPT login profile will be preserved. Codex must be restarted once.",
      noLink: true,
    });
    if (confirmation.response !== 1) return { cancelled: true };
    try {
      await runtimeHost.uninstallIntegration();
    } finally {
      browserHost.writeDescriptor();
    }
    const state = stateStore.update({
      coreSetupComplete: false,
      bridgeEnabled: false,
      codexCatalogVerified: false,
      mcpSetupComplete: false,
      mcpRuntimeInstalled: false,
      mcpGuideStep: 0,
      codexRestartRequired: false,
    });
    send("launcher:state-changed", state);
    stopCatalogVerificationMonitor();
    return { cancelled: false, state };
  });
  handle("launcher:setup-core", async () => {
    const browser = await browserHost.probeAuthentication();
    if (!browser.authenticated) throw new Error("Sign in to ChatGPT before installing the Codex integration");
    if (!smokePassedForCurrentVersion(stateStore.read())) {
      throw new Error("Run the browser smoke test before installing the Codex integration");
    }
    const result = await runtimeHost.setupCore();
    stateStore.update({
      bridgeEnabled: true,
      coreSetupComplete: true,
      codexCatalogVerified: true,
      codexRestartRequired: false,
      ...(result.mode === "browser-only" ? {
        mcpSetupComplete: false,
        mcpRuntimeInstalled: false,
        mcpGuideStep: 0,
      } : {}),
    });
    await browserHost.returnToIdle().catch((error) => {
      logger.warn("browser.idle_cleanup_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
    return { ok: true, stdout: result.stdout, restartRequired: false };
  });
  handle("launcher:setup-mcp", async (_event, input) => {
    await browserHost.reveal();
    const result = await runtimeHost.setupMcp({
      tunnelId: typeof input?.tunnelId === "string" ? input.tunnelId.trim() : "",
      runtimeKey: typeof input?.runtimeKey === "string" ? input.runtimeKey : "",
      replace: input?.replace === true,
    });
    stateStore.update({ mcpRuntimeInstalled: true, mcpGuideStep: 2, codexRestartRequired: true });
    return { ok: true, stdout: result.stdout };
  });
  handle("launcher:set-mcp-step", (_event, step) => {
    if (!Number.isInteger(step) || step < 0 || step > 2) throw new Error("Invalid MCP guide step");
    return stateStore.update({ mcpGuideStep: step });
  });

  handle("launcher:autostart", (_event, enabled) => {
    const desired = enabled === true;
    const autostart = setAutostart(app, desired);
    return {
      state: stateStore.update({ autoStart: desired }),
      ...autostart,
    };
  });
  handle("launcher:set-preference", (_event, key, value) => {
    if (key !== "keepRunningOnClose" && key !== "showBrowserDuringTurns") {
      throw new Error("Unknown preference");
    }
    return stateStore.update({ [key]: value === true });
  });
  handle("launcher:sidebar-state", (_event, value) => stateStore.update(validateSidebarState(value)));
  handle("launcher:logs", (_event, limit) => logger.recent(limit));
  handle("launcher:open-logs", async () => {
    const error = await shell.openPath(path.dirname(logger.filePath));
    if (error) throw new Error(`Could not open the launcher log directory: ${error}`);
    return logger.filePath;
  });
  handle("launcher:window-state", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return windowStateSnapshot(window);
  });
  ipcMain.on("launcher:window-control", (event, action) => {
    if (startupPolicy.deferred) return;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return;
    if (action === "close") window.close();
    else if (action === "minimize") window.minimize();
    else if (action === "zoom") window.isMaximized() ? window.unmaximize() : window.maximize();
  });
}

async function requestQuit(reason = "unspecified") {
  lifecycle.info("launcher.quit_requested", { reason, shutdownInProgress, exitCommitted });
  if (shutdownInProgress || exitCommitted) {
    lifecycle.warn("launcher.quit_request_ignored", { reason, shutdownInProgress, exitCommitted });
    return { ok: false, message: "Launcher shutdown is already in progress" };
  }
  shutdownInProgress = true;
  try {
    // Electron drains Promise continuations before returning a prevented close
    // event to native code. Let its close-cancel notification finish before a
    // fast shutdown requests application exit, or that notification can cancel it.
    await new Promise((resolve) => setImmediate(resolve));
    const activeOperation = runtimeHost?.currentOperation();
    if (activeOperation) {
      throw new Error(`Wait for ${activeOperation} to finish before quitting ${PRODUCT_DISPLAY_NAME}`);
    }
    await runtimeSupervisor?.shutdown(`launcher:${reason}`);
    stopCatalogVerificationMonitor();
    quitting = true;
    browserHost?.destroy();
    await browserControl?.close();
    exitCommitted = true;
    lifecycle.info("launcher.quit_committed", { reason });
    commitAppQuit(reason);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lifecycle.error("launcher.quit_failed", { reason, message });
    quitting = false;
    showMainWindow();
    publishOperation({ name: "launcher-quit", status: "failed", message });
    return { ok: false, message };
  } finally {
    shutdownInProgress = false;
  }
}

function registerLifecycleHooks() {
  app.on("activate", () => {
    lifecycle.info("app.activate");
    showMainWindow();
  });
  app.on("before-quit", (event) => {
    lifecycle.info("app.before_quit", { exitCommitted, quitting });
    if (exitCommitted) return;
    event.preventDefault();
    void requestQuit("electron-before-quit");
  });
  process.once("SIGINT", () => { void requestQuit("signal:SIGINT"); });
  process.once("SIGTERM", () => { void requestQuit("signal:SIGTERM"); });
}

async function start() {
  startupPolicy = launcherStartupPolicy(process.argv, { packaged: app.isPackaged });
  cdpPort = await findFreePort();
  if (process.platform === "linux") app.commandLine.appendSwitch("class", "codex-web-gpt");
  app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
  app.commandLine.appendSwitch("remote-debugging-port", String(cdpPort));

  const instance = bindModelBrowserOpenCommand({
    app, argv: process.argv, userData: app.getPath("userData"),
    isAvailable: () => modelBrowserCommandReady && !startupPolicy.deferred
      && !shutdownInProgress && !quitting && !exitCommitted
      && !runtimeHost?.currentOperation() && browserHost instanceof SystemBrowserHost
      && !browserHost.activeTraceId,
    assertBusinessIdle: () => assertModelBrowserOpenIdle({
      getRuntime: () => runtimeSupervisor?.daemon,
      providerPort: runtimeSupervisor?.readConfig()?.port ?? null,
      workbenchPort: configuredWorkbenchPort(),
    }),
    openModelBrowser, showMainWindow,
    report: (event, detail) => lifecycle.info(event, detail),
  });
  if (instance.commandOnly) {
    // A forwarding exit code is not an opening receipt. The caller must read
    // the matching owner's result and independently check actual readiness.
    commitAppExit(instance.forwarded ? 0 : 2, instance.forwarded
      ? "model-browser-command-forwarded" : "model-browser-command-no-running-owner");
    return;
  }
  if (!instance.gotLock) {
    commitAppQuit("single-instance-lock-denied");
    return;
  }
  await app.whenReady();
  if (startupPolicy.deferred) {
    fs.writeFileSync(path.join(app.getPath("userData"),
      `recovery-dependency-claim-${startupPolicy.operationIdentity}.json`),
    `${JSON.stringify({ operationIdentity: startupPolicy.operationIdentity, launcherPid: process.pid, status: "STARTING" })}\n`,
    { flag: "wx" });
  }
  let installedRuntimeRoot = null;
  let runtimeRootResolved = false;
  let runtimeRootFailed = false;
  let runtimeRootFailure;
  const runtimeRootProvider = () => {
    // A failed preparation may have unsettled filesystem effects;
    // no consumer may implicitly replay it.
    if (runtimeRootFailed) throw runtimeRootFailure;
    const packagedRuntimeWasRemoved = app.isPackaged
      && (!installedRuntimeRoot || !fs.existsSync(installedRuntimeRoot));
    if (!runtimeRootResolved || packagedRuntimeWasRemoved) {
      try {
        installedRuntimeRoot = ensurePackagedRuntime({
          app,
          coreHome: CORE_HOME,
          resourcesPath: process.resourcesPath,
          allowMaterialization: !startupPolicy.deferred,
          onCleanupWarning: detail => logger.warn("runtime.backup_cleanup_deferred", detail),
        });
      } catch (error) {
        runtimeRootFailed = true;
        runtimeRootFailure = error;
        throw error;
      }
      runtimeRootResolved = true;
    }
    return installedRuntimeRoot;
  };

  const recoveryPreparation = startupPolicy.deferred ? loadLauncherCheckpointPreparation({
    policy: startupPolicy, userData: app.getPath("userData"), runtimeRoot: runtimeRootProvider(),
    configPath: path.join(CORE_HOME, "config.json"),
  }) : null;
  const stateStore = createStateStore(path.join(app.getPath("userData"), "launcher-state.json"));
  const persistedState = stateStore.read();
  if (!startupPolicy.deferred && persistedState.coreSetupComplete === true && persistedState.codexCatalogVerified === undefined) {
    stateStore.update({
      coreSetupComplete: false,
      codexCatalogVerified: false,
      codexRestartRequired: false,
    });
  }
  const autostart = getAutostart(app);
  if (!startupPolicy.deferred && autostart.disabledByEnvironment && stateStore.read().autoStart) {
    stateStore.update({ autoStart: false });
  }
  if (!startupPolicy.deferred && stateStore.read().onboardingComplete && autostart.supported && stateStore.read().autoStart !== autostart.enabled) {
    setAutostart(app, stateStore.read().autoStart);
  }
  const logger = createLogger({
    filePath: path.join(app.getPath("logs"), "launcher.jsonl"),
    publish: (record) => send("launcher:log", record),
  });
  const startHidden = startupPolicy.deferred || (process.argv.includes("--hidden") && stateStore.read().onboardingComplete);
  runtimeSupervisor = new RuntimeSupervisor({
    recoveryDependency: startupPolicy.deferred,
    ...recoveryPreparation,
    app, logger, lifecycle, sourceRoot: SOURCE_ROOT, installedRuntimeRoot, runtimeRootProvider,
    coreHome: CORE_HOME, codexHome: ISOLATED_CODEX.codexHome,
    codexExecutablePath: MANAGED_CODEX_EXECUTABLE, codexJournalPath: ISOLATED_CODEX.journalPath,
    browserDescriptorPath: BROWSER_DESCRIPTOR_PATH, publishOperation,
  });
  if (!startupPolicy.deferred && configuredUserData && process.env.CODEX_WEB_GPT_WORKBENCH_HOME?.trim()
    && stateStore.read().browserMode === ELECTRON_EMBEDDED_MODE) {
    try {
      const reconciled = await reconcileUnusedRuntime({
        app, coreHome: CORE_HOME, userData: app.getPath("userData"),
        workbenchRoot: path.resolve(process.env.CODEX_WEB_GPT_WORKBENCH_HOME.trim()),
        codexHome: ISOLATED_CODEX.codexHome, browserMode: stateStore.read().browserMode,
        workbenchPort: configuredWorkbenchPort(), config: runtimeSupervisor.readConfig(),
      });
      if (reconciled.recovered) lifecycle.warn("runtime.abandoned_unused_reconciled", reconciled);
    } catch (error) {
      if (error?.code !== "abandoned_runtime_unconfirmed") throw error;
      // Keep the ordinary UI available for diagnosis, never the refused runtime.
      // In particular, closing this window must not stop an unconfirmed owner.
      runtimeSupervisor = null;
      startupRecoveryError = new Error(
        `启动恢复检查未通过，当前仅可查看主窗口；模型调用和任务执行未启动。原因：${error.message}`,
        { cause: error },
      );
      logger.error("runtime.startup_recovery_blocked", { code: error.code, message: error.message });
    }
  }
  nativeTheme.themeSource = "system";
  mainWindow = createWindow({
    logger,
    stateStore,
    windowStatePath: path.join(app.getPath("userData"), "window-state.json"),
    startHidden: startupRecoveryError ? false : startHidden,
  });
  if (startupRecoveryError) {
    registerIpc({ logger, stateStore, runtimeRootProvider: () => null });
    registerLifecycleHooks();
    publishOperation({ name: "runtime-start", status: "failed", message: startupRecoveryError.message });
    await loadRenderer(mainWindow);
    return;
  }
  browserControl = await new BrowserControlServer({
    logger,
    getBrowserHost: () => startupPolicy.deferred || browserModeOperation ? null : browserHost,
    getPreferences: () => stateStore.read(),
  }).start();
  if (startupPolicy.deferred && stateStore.read().browserMode !== SYSTEM_CHROME_MODE) {
    throw new Error("Recovery dependency startup requires the dedicated system browser configuration");
  }
  browserHost = createConfiguredBrowserHost(stateStore.read().browserMode, logger);
  runtimeHost = new RuntimeHost({
    app,
    logger,
    sourceRoot: SOURCE_ROOT,
    installedRuntimeRoot,
    runtimeRootProvider,
    browserDescriptorPath: BROWSER_DESCRIPTOR_PATH,
    codexHome: ISOLATED_CODEX.codexHome,
    codexExecutablePath: MANAGED_CODEX_EXECUTABLE,
    codexJournalPath: ISOLATED_CODEX.journalPath,
    desktopCodexHome: DESKTOP_CODEX_HOME,
    publishOperation,
    supervisor: runtimeSupervisor,
  });
  registerIpc({
    logger,
    stateStore,
    // Reading snapshot metadata must not prepare or repair the runtime.
    runtimeRootProvider: () => runtimeRootResolved && !runtimeRootFailed ? installedRuntimeRoot : null,
  });
  const trayAvailable = createTray(logger);
  if (startHidden && !trayAvailable && !startupPolicy.deferred) mainWindow.once("ready-to-show", () => showMainWindow());
  const launcherSmokeTest = process.argv.includes("--launcher-smoke-test");
  if (!launcherSmokeTest && !startupPolicy.deferred) {
    void browserHost.refreshAuthentication(PRODUCT_DISPLAY_NAME).catch((error) => {
      logger.warn("browser.session_refresh_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }
  await loadRenderer(mainWindow);
  modelBrowserCommandReady = !launcherSmokeTest && !startupPolicy.deferred;
  if (launcherSmokeTest) {
    const smokeRuntimeRoot = runtimeRootProvider();
    if (app.isPackaged && !smokeRuntimeRoot) {
      throw new Error("Packaged launcher smoke test could not install its durable runtime");
    }
    const versionInvocation = runtimeSupervisor.runtimeCommand(["--version"]);
    const versionResult = spawnSync(versionInvocation.executable, versionInvocation.args, {
      cwd: versionInvocation.cwd,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    if (versionResult.error) throw versionResult.error;
    if (versionResult.status !== 0 || versionResult.stdout.trim() !== app.getVersion()) {
      throw new Error(
        `Installed launcher runtime is not executable`
        + ` (status=${versionResult.status ?? "unknown"}, stdout=${JSON.stringify(versionResult.stdout.trim())},`
        + ` stderr=${JSON.stringify(versionResult.stderr.trim())})`,
      );
    }
    const markerPath = process.env.CODEX_WEB_GPT_SMOKE_FILE?.trim();
    if (!markerPath || !path.isAbsolute(markerPath)) {
      throw new Error("Packaged launcher smoke test requires an absolute CODEX_WEB_GPT_SMOKE_FILE");
    }
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, `${JSON.stringify({
      ok: true,
      version: app.getVersion(),
      platform: process.platform,
      packaged: app.isPackaged,
      runtimeVerified: true,
    })}\n`);
    browserHost.destroy();
    await browserControl.close();
    mainWindow.destroy();
    commitAppQuit("launcher-smoke-test-complete");
    return;
  }
  if (startupPolicy.deferred) {
    // Deliberately bypass normal setup, Desktop migration, route repair and catalog monitor.
    // The receipt does not claim model readiness; the release adapter samples actual health.
    const receipt = await runRecoveryDependencyStartup({ policy: startupPolicy, runtimeSupervisor });
    fs.writeFileSync(path.join(app.getPath("userData"),
      `recovery-dependency-startup-${startupPolicy.operationIdentity}.json`), `${JSON.stringify(receipt)}\n`, { flag: "wx" });
    logger.info("runtime.recovery_dependency_deferred", receipt);
  } else void (async () => {
    const desktopMigration = await runtimeHost.ensureDesktopRouteIsOfficial();
    if (desktopMigration.changed) {
      logger.info("codex.desktop_route_restored_for_cli_isolation", {
        isolatedCodexHome: ISOLATED_CODEX.codexHome,
      });
    }
    const upgrade = await runtimeHost.upgradeManagedRuntime();
    if (upgrade.updated) {
      const state = stateStore.update({
        bridgeEnabled: upgrade.bridgeEnabled,
        coreSetupComplete: true,
        codexCatalogVerified: upgrade.bridgeEnabled,
        codexRestartRequired: false,
        ...(upgrade.mode === "browser-only" ? {
          mcpRuntimeInstalled: false,
          mcpSetupComplete: false,
          mcpGuideStep: 0,
        } : {}),
      });
      send("launcher:state-changed", state);
      logger.info("runtime.release_upgraded", {
        fromVersion: upgrade.fromVersion,
        toVersion: upgrade.toVersion,
        mode: upgrade.mode,
        bridgeEnabled: upgrade.bridgeEnabled,
      });
    }
    try {
      let route = await runtimeHost.bridgeStatus();
      if (shouldRepairRouteAfterFailedStartup(stateStore.read(), route)) {
        const repaired = await runtimeHost.setBridgeEnabled(true);
        route = { ...route, ...repaired, installed: true, catalogActive: true };
        logger.warn("bridge.route_repaired_after_failed_startup", {
          isolatedCodexHome: ISOLATED_CODEX.codexHome,
        });
      }
      if (route.installed && route.active && route.catalogActive === false) {
        const connected = await runtimeHost.setBridgeEnabled(true);
        route = { ...route, ...connected, installed: true, catalogActive: true };
        const current = stateStore.read();
        const repairPatch = {
          codexCatalogVerified: false,
          codexRestartRequired: true,
        };
        if (Object.entries(repairPatch).some(([key, value]) => current[key] !== value)) {
          const state = stateStore.update(repairPatch);
          send("launcher:state-changed", state);
        }
        logger.info("bridge.combined_catalog_repaired", {
          modelSelectionPreserved: true,
          restartRequired: true,
        });
      }
      const plan = bridgeRouteStartupPlan(stateStore.read(), route);
      if (plan.patch) {
        const state = stateStore.update(plan.patch);
        send("launcher:state-changed", state);
        logger.info("bridge.route_state_reconciled", {
          installed: route.installed,
          active: route.active,
          resetSetup: !route.installed,
        });
      }
      if (!plan.shouldStartRuntime) return { status: "bridge-disabled" };
    } catch (error) {
      // A route failure with unproved settlement cannot authorize runtime startup.
      if (runtimeHost.currentOperation()) throw error;
      logger.warn("bridge.route_status_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return runtimeSupervisor.startIfConfigured();
  })().then(async (runtime) => {
    if (runtime.status === "bridge-disabled") {
      stopCatalogVerificationMonitor();
      return;
    }
    if (runtime.status === "ready") {
      const config = runtimeSupervisor.readConfig();
      const current = stateStore.read();
      const patch = {
        mcpRuntimeInstalled: config.mode === "full",
        ...(config.mode === "browser-only" ? {
          mcpSetupComplete: false,
          mcpGuideStep: 0,
        } : {}),
      };
      if (Object.entries(patch).some(([key, value]) => current[key] !== value)) {
        const state = stateStore.update(patch);
        send("launcher:state-changed", state);
      }
      startCatalogVerificationMonitor({ logger, stateStore });
      return;
    }
    if (runtime.status === "not-configured") {
      const routeRecovery = await restoreCodexRouteAfterRuntimeFailure({ logger, stateStore });
      const current = stateStore.read();
      if (current.coreSetupComplete || current.mcpRuntimeInstalled || current.mcpSetupComplete) {
        const state = stateStore.update({
          coreSetupComplete: false,
          codexCatalogVerified: false,
          mcpRuntimeInstalled: false,
          mcpSetupComplete: false,
          mcpGuideStep: 0,
        });
        send("launcher:state-changed", state);
      }
      if (routeRecovery.error) {
        publishOperation({
          name: "runtime-start",
          status: "failed",
          message: `Local runtime is not configured; restoring the previous Codex route also failed: ${routeRecovery.error}`,
        });
      }
      return;
    }
    const routeRecovery = await restoreCodexRouteAfterRuntimeFailure({ logger, stateStore });
    const state = stateStore.update({ coreSetupComplete: false, codexCatalogVerified: false });
    send("launcher:state-changed", state);
    if (runtime.status === "external" || runtime.status === "needs-setup") {
      const detail = runtime.detail || (
        runtime.status === "external"
          ? `Another process owns the configured ${PRODUCT_DISPLAY_NAME} runtime`
          : "The installed runtime configuration must be repaired from Setup"
      );
      publishOperation({
        name: "runtime-start",
        status: "failed",
        message: routeRecovery.error
          ? `${detail}; restoring the previous Codex route also failed: ${routeRecovery.error}`
          : routeRecovery.restored
            ? `${detail}; the previous Codex route was restored, restart Codex once`
            : detail,
      });
    }
  }).catch(async (error) => {
    const primary = error instanceof Error ? error.message : String(error);
    // An explicit no-upgrade refusal must not cause a different automatic mutation.
    const routeRecovery = error?.code === "runtime_upgrade_policy_denied"
      ? { restored: false }
      : await restoreCodexRouteAfterRuntimeFailure({ logger, stateStore });
    const message = routeRecovery.error
      ? `${primary}; restoring the previous Codex route also failed: ${routeRecovery.error}`
      : routeRecovery.restored
        ? `${primary}; the previous Codex route was restored, restart Codex once`
        : primary;
    logger.error("runtime.startup_failed", { message });
    const state = stateStore.update({ coreSetupComplete: false, codexCatalogVerified: false });
    send("launcher:state-changed", state);
    publishOperation({ name: "runtime-start", status: "failed", message });
  });

  registerLifecycleHooks();
}

void start().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  try {
    fs.appendFileSync(path.join(app.getPath("logs"), "launcher-fatal.log"), `${new Date().toISOString()} ${error?.stack || error}\n`);
  } catch {}
  try {
    if (!startupPolicy.deferred) dialog.showErrorBox(`${PRODUCT_DISPLAY_NAME} could not start`, message);
  } catch {}
  commitAppExit(1, "startup-fatal");
});

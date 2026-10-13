const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { WebContentsView, shell } = require("electron");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");
const {
  BROWSER_HELPER_CLEANUP_UNCONFIRMED,
  verifyConnectorWithBrowserHelper,
  verifyManualAuthReadinessWithBrowserHelper,
} = require("./browser-helper-verifier.cjs");
const { processRunning } = require("./process-tree.cjs");
const {
  dispatchTrustedClick,
  dispatchTrustedKey,
  evaluatePage,
} = require("./cdp-input.cjs");
const {
  browserViewVisible,
  constrainBrowserBounds,
  navigateBrowser,
  readBrowserNavigationState,
} = require("./browser-state.cjs");

const TEMPORARY_CHAT_URL = "https://chatgpt.com/?temporary-chat=true";
const CHATGPT_ORIGIN = "https://chatgpt.com";
const IDLE_BROWSER_URL = "about:blank#codex-web-gpt-browser-host";
const SMOKE_TEXT = "Reply with exactly: CODEX WEB GPT READY";
const SMOKE_EXPECTED = "CODEX WEB GPT READY";
const SMOKE_SUBMISSION_TIMEOUT_MS = 15_000;
const SMOKE_RESPONSE_TIMEOUT_MS = 120_000;
const SMOKE_COMPLETION_SETTLE_MS = 1_500;
const MAX_BROWSER_VIEW_DIMENSION = 16_384;
const MAX_BROWSER_TABS = 5;
const TURN_ADMISSION_READY_TTL_MS = 120_000;
const BROWSER_NODE_RECOVERY_DELAYS_MS = [2_000, 10_000, 20_000, 30_000, 45_000, 60_000];
const BROWSER_SESSION_RECOVERY_NAVIGATION_DELAYS_MS = [0, 2_000, 5_000];
const CHATGPT_PARTITION = "persist:codex-web-gpt-chatgpt";
const CHATGPT_BACKEND_REQUEST_FILTER = { urls: [`${CHATGPT_ORIGIN}/backend-api/*`] };
const CLOUDFLARE_CHALLENGE_RECOVERY_DELAY_MS = 500;
const CLOUDFLARE_CHALLENGE_RECOVERY_SETTLE_MS = 1_000;
const MANUAL_AUTH_READINESS_TIMEOUT_MS = 8_000;
// Read-only post-load hydration observation, not a login or navigation retry.
const PRIMARY_LOAD_READINESS_TIMEOUT_MS = 120_000;
// Retry only a failed initial GET, never a submitted turn, authentication
// challenge, helper attachment or unknown cleanup. Keep the same total deadline.
const SAVED_SESSION_NETWORK_CODES = new Set([
  "ERR_TIMED_OUT", "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_REFUSED", "ERR_NAME_NOT_RESOLVED", "ERR_INTERNET_DISCONNECTED",
  "ERR_PROXY_CONNECTION_FAILED", "ERR_NETWORK_CHANGED",
]);
const MANUAL_AUTH_REQUIRED_MESSAGE = "Login status is checked automatically. Only enter credentials or complete a security challenge if the ChatGPT page requests it.";
const MANUAL_AUTH_CONFIRMING_MESSAGE = "Checking ChatGPT login status";
const MANUAL_AUTH_READY_MESSAGE = "ChatGPT is signed in and the model connection is ready";
const COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  "#prompt-textarea",
  '[contenteditable="true"][data-lexical-editor="true"]',
  'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]',
].join(", ");
const EFFORT_MENU_SELECTOR = [
  '[data-testid="composer-intelligence-picker-content"]:has([role="menuitemradio"])',
  '[data-testid="composer-intelligence-picker-content"]:has([role="radio"])',
  '[role="menu"]:has([role="menuitemradio"])',
  '[role="radiogroup"]:has([role="radio"])',
  '[role="group"]:has([role="menuitemradio"])',
  '[role="group"]:has([role="radio"])',
].join(", ");
const EFFORT_SLIDER_ROOT_SELECTOR = [
  '[data-testid="composer-intelligence-picker-content"]:has([data-model-reasoning-effort-slider])',
  '[role="menu"]:has([data-model-reasoning-effort-slider])',
  '[role="group"]:has([data-model-reasoning-effort-slider])',
].join(", ");
const EFFORT_SLIDER_SELECTOR = '[data-model-reasoning-effort-slider] [role="slider"]';
const EFFORT_SLIDER_MAX_OPTIONS = 5;
// Some intelligence pickers expose a live ordinal status plus a keyboard-owned
// menuitem, not role=slider. Require a composer-owned menu, explicit intensity
// instructions, one control, and a label consistent with its bounded ordinal.
// This function is serialized into the page; it must not depend on Node state.
function findOrdinalEffortControl(composerSelector, diagnostics = {}) {
  const reject = reason => { diagnostics.reason = reason; return null; };
  const normalize = value => String(value || "").replace(/\s+/g, " ").trim();
  const visible = element => {
    const style = getComputedStyle(element), rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };
  const composer = Array.from(document.querySelectorAll(composerSelector)).find(visible);
  if (!composer) return reject("composer_missing");
  const triggers = Array.from(composer?.closest("form")?.querySelectorAll('button[aria-haspopup="menu"]') || [])
    .filter(visible).filter(element => {
      const text = normalize(element.innerText || element.textContent);
      const label = normalize(element.getAttribute("aria-label"));
      return /reasoning (?:effort|level)|thinking (?:effort|level)|思考强度|推理强度/i.test(text + " " + label)
        || /^(?:instant|fast|medium|high|extra high|xhigh|pro|极速|快速|中|高|超高|专业)$/i.test(text);
    });
  if (triggers.length !== 1) return reject(triggers.length ? "trigger_ambiguous" : "trigger_missing");
  if (triggers[0].getAttribute("aria-expanded") !== "true") return reject("trigger_not_expanded");
  const menuId = triggers[0].getAttribute("aria-controls");
  const menu = menuId ? document.getElementById(menuId) : null;
  if (!menu) return reject("owned_menu_missing");
  if (menu.getAttribute("role") !== "menu" || !visible(menu)) return reject("owned_menu_not_visible");
  if (!/使用左右方向键调整强度/.test(normalize(menu.innerText || menu.textContent))) return reject("instructions_missing");
  // readEffortMenu already returns from the legacy marked-slider branch,
  // including its malformed-range refusal. An unmarked visual slider must not
  // suppress this independently bounded, composer-owned ordinal control.
  const controls = Array.from(menu.querySelectorAll('[role="menuitem"]')).filter(visible)
    .filter(element => normalize(element.getAttribute("aria-label") || element.innerText || element.textContent) === "强度"
      && element.getAttribute("aria-disabled") !== "true");
  const statuses = Array.from(menu.querySelectorAll('[role="status"]')).filter(visible);
  if (controls.length !== 1) return reject(controls.length ? "control_ambiguous" : "control_missing");
  if (statuses.length !== 1) return reject(statuses.length ? "status_ambiguous" : "status_missing");
  const match = normalize(statuses[0].innerText || statuses[0].textContent)
    .match(/^(.+?)[，,]\s*第\s*(\d+)\s*项[，,]\s*共\s*(\d+)\s*项[。.]?$/);
  if (!match) return reject("status_format");
  const ordinal = Number(match[2]), count = Number(match[3]);
  const label = match[1].match(/(?:^|\s)(extra high|instant|fast|medium|high|xhigh|pro|极速|快速|中|超高|极高|高|专业)$/i)?.[1].toLowerCase();
  const labels = [["instant", "fast", "极速", "快速"], ["medium", "中"],
    ["high", "高"], ["extra high", "xhigh", "超高", "极高"], ["pro", "专业"]];
  if (!Number.isSafeInteger(ordinal) || !Number.isSafeInteger(count) || count < 1 || count > 5
    || ordinal < 1 || ordinal > count) return reject("ordinal_range");
  if (!labels[ordinal - 1].includes(label)) return reject("ordinal_label");
  diagnostics.reason = "accepted";
  return { control: controls[0], state: { min: 0, max: count - 1, value: ordinal - 1 } };
}
const COMPLETION_ACTION_SELECTOR = 'button[data-testid="copy-turn-action-button"]';
const ASSISTANT_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="assistant"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="assistant"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"])',
  // Modern turns group both speakers and keep the response footer outside its message unit.
  // Snapshot readers must exclude the user branch; never read the whole keyed turn as text.
  // Public intermediate Markdown can precede final message units. Locating it
  // is not final-answer admission; readers keep their stricter message boundary.
  'main [data-chatgpt-conversation-selection-target] [data-turn-key]:not([data-testid^="conversation-turn-"]):not([data-testid^="conversation-turn-"] *):not(:has([data-testid^="conversation-turn-"])):not(:has([data-turn-key])):has([data-markdown-text-style]:not([data-user-message-bubble] *))',
].join(", ");
const USER_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="user"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="user"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="user"])',
  // New Chat UI groups both speakers in one keyed turn. Count only its user
  // bubble inside a message unit; legacy-marked turns must not count twice.
  'main [data-chatgpt-conversation-selection-target] [data-turn-key]:not([data-testid^="conversation-turn-"]):not([data-testid^="conversation-turn-"] *):not(:has([data-testid^="conversation-turn-"])) [data-chatgpt-search-message-ids] [data-user-message-bubble]',
].join(", ");
const CHATGPT_VIEWPORT_CSS = `
  html,
  body {
    width: 100% !important;
    max-width: 100% !important;
    overflow-x: hidden !important;
    overscroll-behavior-x: none !important;
  }

  #__next {
    width: 100% !important;
    max-width: 100% !important;
    min-width: 0 !important;
    overflow-x: hidden !important;
  }
`;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function visibleElementScript(selector) {
  return `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find((element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  })`;
}

function smokeSendButtonScript() {
  return `(() => {
    const visible = element => {
      const style = getComputedStyle(element), rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const composers = Array.from(document.querySelectorAll(${JSON.stringify(COMPOSER_SELECTOR)})).filter(visible);
    if (composers.length !== 1) return null;
    const form = composers[0].closest('form');
    if (!form) return null;
    // Some localized composer buttons no longer carry the legacy test id.
    // Exact names are admitted only inside the active composer, never by icon.
    const buttons = Array.from(form.querySelectorAll(
      '[data-testid="send-button"], button[aria-label="发送"], button[aria-label="Send prompt"]'
    )).filter(visible);
    return buttons.length === 1 ? buttons[0] : null;
  })()`;
}

function normalizeBounds(bounds) {
  const read = (value) => Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  return {
    x: Math.min(MAX_BROWSER_VIEW_DIMENSION, read(bounds?.x)),
    y: Math.min(MAX_BROWSER_VIEW_DIMENSION, read(bounds?.y)),
    width: Math.min(MAX_BROWSER_VIEW_DIMENSION, Math.max(1, read(bounds?.width))),
    height: Math.min(MAX_BROWSER_VIEW_DIMENSION, Math.max(1, read(bounds?.height))),
  };
}

function allowedAuthUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && (
    parsed.hostname === "chatgpt.com"
    || parsed.hostname.endsWith(".openai.com")
    || parsed.hostname === "accounts.google.com"
    || parsed.hostname === "login.microsoftonline.com"
    || parsed.hostname.endsWith(".apple.com")
  );
}

function isTemporaryChatUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.origin === CHATGPT_ORIGIN
    && parsed.pathname === "/"
    && parsed.searchParams.get("temporary-chat") === "true";
}

function initializationNavigationWasSuperseded(error, expectedUrl, currentUrl) {
  const code = error && typeof error === "object" ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return (code === "ERR_ABORTED" || /\bERR_ABORTED\s*\(-3\)/.test(message))
    && currentUrl !== expectedUrl
    && isTemporaryChatUrl(currentUrl);
}

function isChatGptBackendUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.origin === CHATGPT_ORIGIN && parsed.pathname.startsWith("/backend-api/");
}

function responseHeaderIncludes(responseHeaders, name, expectedValue) {
  const expected = expectedValue.toLowerCase();
  return Object.entries(responseHeaders || {}).some(([headerName, rawValues]) => {
    if (headerName.toLowerCase() !== name.toLowerCase()) return false;
    const values = Array.isArray(rawValues) ? rawValues : [rawValues];
    return values.some(value => String(value)
      .split(",")
      .some(candidate => candidate.trim().toLowerCase() === expected));
  });
}

function isChatGptCloudflareChallengeResponse(details) {
  return details?.statusCode === 403
    && isChatGptBackendUrl(details.url)
    && responseHeaderIncludes(details.responseHeaders, "cf-mitigated", "challenge");
}

function isChatGptSubscriptionMetadataUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.origin !== CHATGPT_ORIGIN) return false;
  return /^(?:\/backend-api\/subscriptions(?:\/|$)|\/backend-api\/checkout_pricing_config(?:\/|$)|\/backend-api\/accounts\/check(?:\/|$))/i
    .test(parsed.pathname);
}

async function closeAndConfirmDestroyed(contents, close = () => contents.close()) {
  if (contents.isDestroyed()) return;
  let timer;
  let onDestroyed;
  const closeErrors = [];
  try {
    await new Promise((resolve, reject) => {
      let closeReturned = false;
      let destroyedObserved = false;
      onDestroyed = () => {
        destroyedObserved = true;
        if (closeReturned) resolve();
      };
      contents.once("destroyed", onDestroyed);
      // Cooperative wait only: no forced destruction or native watchdog.
      timer = setTimeout(() => reject(new Error(
        "Browser session WebContents destruction is unconfirmed after close"
      )), 5_000);
      close();
      closeReturned = true;
      if (destroyedObserved || contents.isDestroyed()) resolve();
    });
    if (!contents.isDestroyed()) {
      throw new Error("Browser session WebContents destruction event is unconfirmed");
    }
  } catch (closeError) {
    closeErrors.push(closeError);
  }
  clearTimeout(timer);
  try {
    if (onDestroyed) contents.removeListener("destroyed", onDestroyed);
  } catch (listenerError) {
    closeErrors.push(listenerError);
  }
  if (closeErrors.length > 1) {
    throw new AggregateError(closeErrors, "Browser session close observation failed",
      { cause: closeErrors[0] });
  }
  if (closeErrors.length) throw closeErrors[0];
}

class BrowserHost {
  constructor({
    window,
    descriptorPath,
    cdpPort,
    control,
    helper,
    logger,
    lifecycle,
    publishState,
    manualAuthSafeMode = false,
  }) {
    this.window = window;
    this.descriptorPath = descriptorPath;
    this.cdpPort = cdpPort;
    this.control = control;
    this.helper = helper;
    this.logger = logger;
    this.lifecycle = lifecycle || null;
    this.publishState = publishState;
    this.dispatchTrustedClick = dispatchTrustedClick;
    this.dispatchTrustedKey = dispatchTrustedKey;
    this.evaluatePage = evaluatePage;
    this.verifyConnectorWithBrowserHelper = verifyConnectorWithBrowserHelper;
    this.verifyManualAuthReadinessWithBrowserHelper = verifyManualAuthReadinessWithBrowserHelper;
    this.manualAuthSafeMode = manualAuthSafeMode === true;
    this.authReadinessAbortController = null;
    this.postAuthAttachCount = 0;
    this.surfaceId = randomBytes(24).toString("base64url");
    // A new launcher must not erase an older host's unresolved evidence before
    // the runtime supervisor gets a chance to refuse startup.
    this.assertDescriptorOwnership();
    this.visible = false;
    this.surfaceActive = true;
    this.turnTabs = new Map();
    this.closedTurnOwners = new Map();
    this.selectedTabId = "home";
    this.manualOperation = null;
    this.loginOperation = null;
    this.manualOperationFailure = null;
    this.destroyed = false;
    this.turnAdmissionReadiness = null;
    this.turnAdmissionReadyAt = 0;
    this.sessionRecoveryNavigationDelaysMs = BROWSER_SESSION_RECOVERY_NAVIGATION_DELAYS_MS;
    this.cloudflareChallengeRecovery = null;
    this.cloudflareChallengeRecoveryArmed = true;
    this.cloudflareChallengeRecoveryDelayMs = CLOUDFLARE_CHALLENGE_RECOVERY_DELAY_MS;
    this.cloudflareChallengeRecoverySettleMs = CLOUDFLARE_CHALLENGE_RECOVERY_SETTLE_MS;
    this.viewportCssKey = null;
    this.primaryRendererReady = false;
    this.primaryNavigationRevision = 0;
    this.primaryAuthenticationObservation = null;
    this.primaryDeviceEmulationViewport = null;
    this.primaryDeviceEmulationDirty = true;
    this.authView = null;
    this.boundsReady = false;
    this.bounds = { x: 0, y: 0, width: 1, height: 1 };
    this.state = {
      status: "idle",
      message: "No active task",
      url: "about:blank",
      title: "ChatGPT",
      authenticated: false,
      authState: this.manualAuthSafeMode ? "MANUAL_AUTH_REQUIRED" : "LEGACY_AUTH",
      manualAuthSafeMode: this.manualAuthSafeMode,
      postAuthAttachCount: 0,
      browserMode: "ELECTRON_EMBEDDED",
      visible: false,
      surfaceActive: true,
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };
    this.view = this.createHomeBrowserInstance();
    this.windowVisibilityListener = () => this.syncViewVisibility();
    for (const event of ["show", "hide", "minimize", "restore"]) {
      this.window.on(event, this.windowVisibilityListener);
    }
    this.bindChatGptBackendRecovery();
    const initializationContents = this.view.webContents;
    this.initializationOperation = initializationContents.loadURL(IDLE_BROWSER_URL).then(
      () => true,
      (error) => this.handleInitializationNavigationFailure(error, initializationContents) === "superseded",
    );
    this.writeDescriptor();
  }

  handleInitializationNavigationFailure(error, initializationContents) {
    if (this.destroyed || !initializationContents || initializationContents.isDestroyed()) {
      return "cancelled";
    }
    let currentUrl;
    try {
      currentUrl = initializationContents.getURL();
    } catch (readError) {
      if (this.destroyed || initializationContents.isDestroyed()) return "cancelled";
      this.logger.error("browser.initialization_state_failed", {
        message: readError instanceof Error ? readError.message : String(readError),
      });
      this.setState({ status: "error", message: "Embedded browser failed to initialize" });
      return "failed";
    }
    if (initializationNavigationWasSuperseded(error, IDLE_BROWSER_URL, currentUrl)) {
      this.logger.info("browser.initialization_superseded", { url: currentUrl });
      return "superseded";
    }
    this.logger.error("browser.initialization_failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    this.setState({ status: "error", message: "Embedded browser failed to initialize" });
    return "failed";
  }

  createHomeBrowserInstance() {
    this.primaryRendererReady = false;
    this.primaryDeviceEmulationViewport = null;
    this.primaryDeviceEmulationDirty = true;
    const view = new WebContentsView({
      webPreferences: {
        partition: CHATGPT_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        backgroundThrottling: true,
      },
    });
    // Retain the allocated view before any fallible attachment/initialization.
    // Session recovery has already captured the previous view for its handoff.
    this.view = view;
    this.window.contentView.addChildView(view);
    this.presentPrimaryView(false);
    this.bindWebContents();
    return view;
  }

  get activeTraceId() {
    return [...this.turnTabs.values()].find((tab) => tab.status === "running"
      || tab.removal?.state === "closing" || tab.removal?.state === "failed")?.traceId || null;
  }

  tabSnapshot(tab) {
    return {
      id: tab.id,
      traceId: tab.traceId,
      title: tab.label,
      status: tab.status,
      loading: tab.loading === true,
      active: this.selectedTabId === tab.id,
      closable: true,
    };
  }

  selectedTurnTab() {
    return this.turnTabs.get(this.selectedTabId) || null;
  }

  createTurnTab(traceId, helperPid) {
    if (this.turnTabs.size >= MAX_BROWSER_TABS) {
      throw new Error(
        `ChatGPT Web already has ${MAX_BROWSER_TABS} browser tabs; close one before starting another turn to avoid excessive parallel traffic on the ChatGPT account`,
      );
    }
    const id = randomBytes(12).toString("base64url");
    const surfaceId = randomBytes(24).toString("base64url");
    const ordinal = Array.from({ length: MAX_BROWSER_TABS }, (_unused, index) => index + 1)
      .find(candidate => ![...this.turnTabs.values()].some(tab => tab.ordinal === candidate));
    if (!ordinal) throw new Error("ChatGPT Web browser tab allocation is inconsistent");
    const view = new WebContentsView({
      webPreferences: {
        partition: CHATGPT_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        backgroundThrottling: false,
      },
    });
    const tab = {
      id,
      surfaceId,
      traceId,
      helperPid,
      view,
      status: "running",
      ordinal,
      label: `ChatGPT ${ordinal}`,
      pageTitle: "ChatGPT",
      url: IDLE_BROWSER_URL,
      loading: true,
      message: "ChatGPT is working",
      initializationState: "initializing",
      initializationError: null,
    };
    this.turnTabs.set(id, tab);
    try {
      this.window.contentView.addChildView(view);
      view.setBounds(this.bounds);
      view.setVisible(false);
      this.bindTurnContents(tab);
      void view.webContents.loadURL(IDLE_BROWSER_URL).catch((error) => {
        tab.status = "error";
        tab.loading = false;
        tab.message = error instanceof Error ? error.message : String(error);
        this.publishState?.(this.snapshot());
      });
      tab.initializationState = "ready";
    } catch (error) {
      // Keep the original allocated view and failure on its existing record.
      // Neither a partial attachment nor partial event binding is a usable turn.
      tab.initializationState = "failed";
      tab.initializationError = error;
      tab.status = "error";
      tab.loading = false;
      tab.message = error instanceof Error ? error.message : String(error);
      throw error;
    }
    return tab;
  }

  bindTurnContents(tab) {
    const contents = tab.view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      let parsed;
      try { parsed = new URL(url); } catch { return { action: "deny" }; }
      if (parsed.protocol === "https:" || parsed.protocol === "http:") void shell.openExternal(parsed.toString());
      return { action: "deny" };
    });
    contents.on("did-start-loading", () => {
      tab.loading = true;
      this.publishState?.(this.snapshot());
    });
    contents.on("did-stop-loading", () => {
      tab.loading = false;
      tab.url = contents.getURL();
      this.publishState?.(this.snapshot());
    });
    contents.on("did-finish-load", () => {
      tab.url = contents.getURL();
      tab.loading = false;
      void contents.insertCSS(CHATGPT_VIEWPORT_CSS).catch(() => {});
      const encoded = JSON.stringify(tab.surfaceId);
      void contents.executeJavaScript(`(() => {
        Object.defineProperty(globalThis, "__CODEX_WEB_GPT_SURFACE_ID__", {
          value: ${encoded}, configurable: true, enumerable: false, writable: false,
        });
        document.documentElement.dataset.codexWebGptSurface = ${encoded};
      })()`, true).then(
        () => this.publishState?.(this.snapshot()),
        (error) => {
          tab.status = "error";
          tab.message = `Browser ownership failed: ${error instanceof Error ? error.message : String(error)}`;
          this.publishState?.(this.snapshot());
        },
      );
    });
    contents.on("page-title-updated", (_event, title) => {
      if (typeof title === "string" && title.trim()) tab.pageTitle = title.trim();
      this.publishState?.(this.snapshot());
    });
    contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
      if (mainFrame) tab.url = url;
      this.publishState?.(this.snapshot());
    });
    contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
      if (!mainFrame || errorCode === -3 || this.view.webContents !== contents) return;
      tab.status = "error";
      tab.loading = false;
      tab.url = url;
      tab.message = errorDescription;
      this.logger.error("browser.tab_navigation_failed", {
        tabId: tab.id,
        traceId: tab.traceId,
        errorCode,
        errorDescription,
        url,
      });
      this.publishState?.(this.snapshot());
    });
    contents.on("render-process-gone", (_event, details) => {
      if (this.view.webContents !== contents) return;
      this.lifecycle?.error("browser.turn_renderer_gone", {
        reason: details.reason,
        exitCode: details.exitCode,
        traceId: tab.traceId,
      });
      tab.status = "error";
      tab.loading = false;
      tab.message = `Browser renderer stopped: ${details.reason}`;
      this.publishState?.(this.snapshot());
    });
  }

  bindWebContents() {
    const contents = this.view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      if (allowedAuthUrl(url)) {
        return {
          action: "allow",
          createWindow: (options) => this.createAuthView(options),
        };
      }
      let parsed;
      try { parsed = new URL(url); } catch { return { action: "deny" }; }
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        void shell.openExternal(parsed.toString());
      } else {
        this.logger.warn("browser.external_url_rejected", { protocol: parsed.protocol });
      }
      return { action: "deny" };
    });
    contents.on("did-start-navigation", (_event, url, inPlace, mainFrame) => {
      if (!mainFrame || this.view.webContents !== contents) return;
      if (!inPlace) {
        this.primaryNavigationRevision = (this.primaryNavigationRevision || 0) + 1;
        this.authBackendRecovery = null;
        this.turnAdmissionReadyAt = 0;
        this.primaryRendererReady = false;
        this.primaryDeviceEmulationDirty = true;
        this.setState({ authenticated: false });
      }
      this.setState(this.activeTraceId || this.manualOperation
        ? { url, loading: true }
        : { status: "loading", message: "Opening ChatGPT", url, loading: true });
    });
    contents.on("did-finish-load", () => {
      if (this.view.webContents !== contents) return;
      this.primaryRendererReady = true;
      this.syncViewVisibility();
      this.setState({ url: contents.getURL(), loading: false });
      if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") {
        if (this.startupAuthOperation) {
          // Preserve this document's load event while startup owns the browser.
          // Only a clean page-wait deadline may hand it to the existing observer.
          this.pendingStartupAuthLoad = { contents, revision: this.primaryNavigationRevision || 0 };
          return;
        }
        void this.observeAuthenticationReturnAfterLoad(contents);
        return;
      }
      void this.applyViewportCss();
      void this.observePrimaryAuthenticationAfterLoad(contents);
    });
    contents.on("did-start-loading", () => this.setState({ loading: true }));
    contents.on("did-stop-loading", () => this.setState({ loading: false }));
    contents.on("page-title-updated", (_event, title) => {
      this.setState({ title: typeof title === "string" && title.trim() ? title.trim() : "ChatGPT" });
    });
    contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
      if (mainFrame) this.setState({ url });
    });
    contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
      if (!mainFrame || errorCode === -3) return;
      this.primaryNavigationRevision = (this.primaryNavigationRevision || 0) + 1;
      this.logger.error("browser.navigation_failed", { errorCode, errorDescription, url });
      this.setState({ status: "error", message: errorDescription, url });
    });
    contents.on("render-process-gone", (_event, details) => {
      this.primaryNavigationRevision = (this.primaryNavigationRevision || 0) + 1;
      this.logger.error("browser.renderer_gone", { reason: details.reason, exitCode: details.exitCode });
      this.lifecycle?.error("browser.renderer_gone", { reason: details.reason, exitCode: details.exitCode });
      this.setState({ status: "error", message: `Browser renderer stopped: ${details.reason}` });
    });
  }

  observeAuthenticationReturnAfterLoad(contents, backendRecovery = null) {
    const revision = this.primaryNavigationRevision || 0;
    const previous = this.authReturnObservation;
    // Naturally recovered requests permit one new observation, never readiness by themselves.
    if (previous?.contents === contents && previous.revision === revision
      && (!backendRecovery || previous.backendRecovery === backendRecovery)) return previous.promise;
    const recoveryGeneration = backendRecovery?.generation;
    const recoveryCurrent = () => backendRecovery && this.authBackendRecovery === backendRecovery
      && backendRecovery.contents === contents && backendRecovery.revision === revision
      && backendRecovery.eligible && backendRecovery.pending.size === 0
      && backendRecovery.generation === recoveryGeneration;
    // This observes the existing owned ChatGPT document, never credentials,
    // login-provider choices, a security challenge, a conversation or a draft.
    const eligiblePage = () => contents.getURL() === `${CHATGPT_ORIGIN}/` || isTemporaryChatUrl(contents.getURL());
    if (!this.manualAuthSafeMode || this.destroyed || this.view?.webContents !== contents
      || contents.isDestroyed() || !eligiblePage() || this.authView
      || this.manualOperationFailure || this.activeTraceId || this.manualOperation
      || this.startupAuthOperation || this.authReadinessAbortController
      || !["MANUAL_AUTH_REQUIRED", "MANUAL_AUTH_IN_PROGRESS", "AUTH_CHECK_FAILED", "AUTH_CHALLENGE_REQUIRED"].includes(this.state.authState)
      || (this.state.authState === "AUTH_CHALLENGE_REQUIRED"
        && revision <= (this.authChallengeNavigationRevision ?? revision) && !recoveryCurrent())) return Promise.resolve(this.snapshot());
    const observation = { contents, revision, backendRecovery, promise: null };
    this.authReturnObservation = observation;
    const deadline = Date.now() + PRIMARY_LOAD_READINESS_TIMEOUT_MS;
    const current = () => !this.destroyed && this.view?.webContents === contents && !contents.isDestroyed()
      && this.authReturnObservation === observation && (this.primaryNavigationRevision || 0) === revision
      && (!backendRecovery || recoveryCurrent())
      && eligiblePage() && !this.authView && Date.now() < deadline
      && !(this.state.authState === "AUTH_CHALLENGE_REQUIRED"
        && revision <= (this.authChallengeNavigationRevision ?? revision) && !recoveryCurrent());
    observation.promise = (async () => {
      let outcome = "not_ready";
      try {
        while (current()) {
          if (this.activeTraceId || this.manualOperation || this.startupAuthOperation || this.manualOperationFailure) return this.snapshot();
          let readTimer;
          let page;
          try {
            page = await Promise.race([
              this.readAuthenticationPage(contents),
              new Promise((_, reject) => {
                readTimer = setTimeout(() => reject(new Error("Automatic login observation timed out")), Math.max(1, deadline - Date.now()));
              }),
            ]);
          } finally { if (readTimer !== undefined) clearTimeout(readTimer); }
          if (!current()) return this.snapshot();
          if (page.challenge) { outcome = "challenge_required"; this.enterAuthChallengeRequired({}, "automatic-login-readback"); return this.snapshot(); }
          if (page.accountEntry) { outcome = "login_required"; return this.snapshot(); }
          if (page.composer) {
            if (this.activeTraceId || this.manualOperation || this.startupAuthOperation || this.manualOperationFailure) return this.snapshot();
            // DOM/cookies alone never publish model readiness. Reuse the same
            // owned, bounded helper and cleanup checks as the explicit button.
            const state = await this.confirmManualAuthentication("智罗盘AI", { isCurrent: current });
            outcome = state.authenticated === true && state.authState === "AUTH_READY" ? "ready" : "not_ready";
            return state;
          }
          await sleep(750);
        }
        return this.snapshot();
      } catch { outcome = "check_failed"; return this.snapshot(); }
      finally {
        // Retain the settled observation: repeated load notifications on this
        // document must not become repeated helper attachments after a failure.
        try { this.logger?.info?.("browser.automatic_login_readback_settled", {
          revision, outcome, timedOut: Date.now() >= deadline,
          messageSubmitted: false, conversationCreated: false,
        }); } catch {}
      }
    })();
    return observation.promise;
  }

  observePrimaryAuthenticationAfterLoad(contents) {
    const revision = this.primaryNavigationRevision || 0;
    const previous = this.primaryAuthenticationObservation;
    if (previous?.contents === contents && previous.revision === revision) return previous.promise;
    const observation = { contents, revision, promise: null };
    this.primaryAuthenticationObservation = observation;
    const deadline = Date.now() + PRIMARY_LOAD_READINESS_TIMEOUT_MS;
    const isCurrent = () => !this.destroyed && this.view?.webContents === contents
      && !contents.isDestroyed() && (this.primaryNavigationRevision || 0) === revision
      && this.primaryAuthenticationObservation === observation && Date.now() < deadline
      && (!this.manualAuthSafeMode || this.state.authState === "AUTH_READY");
    observation.promise = (async () => {
      let started = false;
      let failed = false;
      try {
        if (!isCurrent()) return;
        started = true;
        // Diagnostic only: never log page content, URLs or authentication data.
        try { this.logger?.info?.("browser.primary_readiness_started", { revision }); } catch {}
        await this.markOwnedSurface();
        while (isCurrent()) {
          // did-finish-load can precede the web app's composer hydration.
          // Keep reading this document only; never follow or close auth popups.
          const state = await this.probeAuthentication({ isCurrent, primaryOnly: true });
          if (!isCurrent() || state.authenticated || state.status === "signed-out") return;
          await sleep(750);
        }
      } catch (error) {
        failed = true;
        if (!isCurrent()) return;
        this.logger.error("browser.surface_mark_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
        this.setState({ status: "error", message: "Embedded browser ownership could not be established" });
      } finally {
        if (started) {
          const current = isCurrent();
          try {
            this.logger?.info?.("browser.primary_readiness_settled", {
              revision,
              current,
              authenticated: current && Boolean(this.state.authenticated),
              timedOut: Date.now() >= deadline,
              failed,
            });
          } catch {}
        }
        if (this.primaryAuthenticationObservation === observation) this.primaryAuthenticationObservation = null;
      }
    })();
    return observation.promise;
  }

  bindChatGptBackendRecovery() {
    this.view.webContents.session.webRequest.onBeforeRequest(CHATGPT_BACKEND_REQUEST_FILTER, (details, callback) => {
      // Observe only requests the owned page already makes. No request/header/body
      // is changed, repeated or created. A completion alone could predate the block.
      try { this.recordBackendRecoveryRequest(details); }
      finally { callback({}); }
    });
    this.view.webContents.session.webRequest.onCompleted(
      CHATGPT_BACKEND_REQUEST_FILTER,
      details => this.handleChatGptBackendResponse(details),
    );
  }

  recordBackendRecoveryRequest(details) {
    const recovery = this.authBackendRecovery;
    if (!this.manualAuthSafeMode || !recovery?.eligible || recovery.attempted
      || recovery.contents !== this.view?.webContents || recovery.contents.isDestroyed()
      || recovery.revision !== (this.primaryNavigationRevision || 0)
      || details.webContentsId !== recovery.contents.id || details.method !== "GET"
      || !recovery.pending.has(details.url)) return;
    // Bounded evidence, not a request cache. Overflow fails closed.
    if (recovery.requests.size >= 32) { recovery.eligible = false; recovery.requests.clear(); return; }
    recovery.requests.set(details.id, details.url);
  }

  recordBackendChallenge(details) {
    const contents = this.view?.webContents, revision = this.primaryNavigationRevision || 0;
    let recovery = this.authBackendRecovery;
    if (!recovery || recovery.contents !== contents || recovery.revision !== revision) {
      recovery = this.authBackendRecovery = { contents, revision, pending: new Set(), requests: new Map(),
        generation: 0, eligible: true, attempted: false };
    }
    recovery.generation += 1;
    recovery.requests.clear();
    if (details.method !== "GET" || !isChatGptBackendUrl(details.url) || recovery.pending.size >= 16) {
      recovery.eligible = false;
      return;
    }
    recovery.pending.add(details.url);
  }

  observeRecoveredBackend() {
    const recovery = this.authBackendRecovery, contents = this.view?.webContents;
    if (!this.manualAuthSafeMode || this.destroyed || !recovery?.eligible || recovery.attempted
      || recovery.pending.size || !contents || contents.isDestroyed() || recovery.contents !== contents
      || recovery.revision !== (this.primaryNavigationRevision || 0)
      || this.state.authState !== "AUTH_CHALLENGE_REQUIRED" || this.state.challengeSource !== "backend_response"
      || this.authView || this.activeTraceId || this.manualOperation || this.startupAuthOperation
      || this.authReadinessAbortController || this.manualOperationFailure
      || !(contents.getURL() === `${CHATGPT_ORIGIN}/` || isTemporaryChatUrl(contents.getURL()))) return;
    recovery.attempted = true;
    this.logger.info("browser.backend_challenge_recovery_observed", {
      revision: recovery.revision, readinessConfirmed: false, messageSubmitted: false, conversationCreated: false,
    });
    void this.observeAuthenticationReturnAfterLoad(contents, recovery);
  }

  handleChatGptBackendResponse(details) {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed() || details?.webContentsId !== contents.id) return false;
    if (!isChatGptBackendUrl(details.url)) return false;

    const backendRecovery = this.authBackendRecovery;
    const freshRequest = backendRecovery?.requests.get(details.id) === details.url;
    backendRecovery?.requests.delete(details.id);
    if (this.manualAuthSafeMode && freshRequest && backendRecovery.eligible && !backendRecovery.attempted
      && backendRecovery.contents === contents && backendRecovery.revision === (this.primaryNavigationRevision || 0)
      && details.method === "GET" && details.statusCode === 200 && details.fromCache === false
      && (details.error === "" || details.error === "net::OK")
      && !responseHeaderIncludes(details.responseHeaders, "cf-mitigated", "challenge")
      && Object.entries(details.responseHeaders || {}).some(([key, values]) => key.toLowerCase() === "content-type"
        && (Array.isArray(values) ? values : [values]).some(value => String(value).split(";")[0].trim().toLowerCase() === "application/json"))) {
      backendRecovery.pending.delete(details.url);
      this.observeRecoveredBackend();
    }
    if (details.statusCode >= 200 && details.statusCode < 400) {
      this.cloudflareChallengeRecoveryArmed = true;
      return false;
    }
    if (!isChatGptCloudflareChallengeResponse(details)) return false;
    if (this.manualAuthSafeMode) {
      if (isChatGptSubscriptionMetadataUrl(details.url)) {
        this.logger.warn("browser.subscription_metadata_transient", {
          classification: "SUBSCRIPTION_METADATA_TRANSIENT",
          url: details.url,
          statusCode: details.statusCode,
          nonFatal: true,
        });
        return true;
      }
      if (!this.authReadinessAbortController) {
        // Retain later challenged endpoints while the original helper settles.
        if (this.state.authState === "AUTH_CHALLENGE_REQUIRED" && this.state.challengeSource === "backend_response") {
          this.recordBackendChallenge(details);
        }
        this.logger.warn("browser.manual_auth_challenge_signal_deferred", {
          classification: "SECURITY_CHALLENGE_SIGNAL",
          url: details.url,
          statusCode: details.statusCode,
          reason: "explicit-readiness-attach-not-active",
          retryCount: 0,
        });
        return true;
      }
      this.enterAuthChallengeRequired(details, "chatgpt-backend-response");
      return true;
    }
    if (this.cloudflareChallengeRecovery) {
      this.cloudflareChallengeRecoveryArmed = false;
      return true;
    }
    if (this.activeTraceId || this.manualOperation) {
      this.logger.warn("browser.cloudflare_challenge_not_reloaded", {
        reason: this.activeTraceId ? "turn-active" : "manual-operation-active",
        url: details.url,
      });
      return true;
    }
    if (!this.cloudflareChallengeRecoveryArmed) {
      this.logger.warn("browser.cloudflare_challenge_persisted", { url: details.url });
      return true;
    }
    this.cloudflareChallengeRecoveryArmed = false;
    this.logger.warn("browser.cloudflare_challenge_detected", { url: details.url });
    const recovery = this.reloadHomeAfterCloudflareChallenge();
    const tracked = recovery
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error("browser.cloudflare_challenge_recovery_failed", { message });
        this.setState({ status: "error", message, loading: false });
      })
      .finally(() => {
        if (this.cloudflareChallengeRecovery === tracked) this.cloudflareChallengeRecovery = null;
      });
    this.cloudflareChallengeRecovery = tracked;
    return true;
  }

  async reloadHomeAfterCloudflareChallenge() {
    const contents = this.view.webContents;
    this.setState({
      status: "loading",
      message: "Refreshing ChatGPT security check",
      loading: true,
    });
    await sleep(this.cloudflareChallengeRecoveryDelayMs);
    if (contents.isDestroyed()) throw new Error("ChatGPT browser closed during security-check recovery");
    const url = contents.getURL();
    if (!url.startsWith(CHATGPT_ORIGIN)) {
      throw new Error("ChatGPT security-check recovery lost its owned browser page");
    }

    // Only responses from this new document may prove that the challenge cleared.
    this.cloudflareChallengeRecoveryArmed = false;
    await contents.loadURL(url);
    await sleep(this.cloudflareChallengeRecoverySettleMs);
    if (!this.cloudflareChallengeRecoveryArmed) {
      throw new Error("ChatGPT security check is still blocking backend requests. Reload ChatGPT and retry.");
    }
    await this.probeAuthentication();
    this.logger.info("browser.cloudflare_challenge_recovered", { url });
  }

  enterAuthChallengeRequired(details, trigger) {
    const challengeAt = new Date().toISOString();
    // A challenged backend response is not proof of a visible, actionable CAPTCHA.
    // This describes evidence only; every source retains the same blocking gate.
    const challengeSource = trigger === "chatgpt-backend-response" ? "backend_response"
      : ["automatic-login-readback", "saved-session-page-check"].includes(trigger) ? "page_readback"
        : trigger === "bounded-readiness-attach" ? "readiness_helper" : "unknown";
    if (challengeSource === "backend_response") this.recordBackendChallenge(details);
    else if (this.authBackendRecovery) this.authBackendRecovery.eligible = false;
    this.authChallengeNavigationRevision = this.primaryNavigationRevision || 0;
    const contents = this.view?.webContents;
    const pageUrl = contents && !contents.isDestroyed() ? contents.getURL() : this.state.url;
    this.turnAdmissionReadyAt = 0;
    this.turnAdmissionReadiness = null;
    this.cloudflareChallengeRecoveryArmed = false;
    this.authReadinessAbortController?.abort();
    this.authReadinessAbortController = null;
    this.removeDescriptor(true);
    this.logger.warn("browser.manual_auth_challenge_required", {
      classification: "AUTOMATION_TRIGGERED_SECURITY_CHALLENGE",
      trigger,
      challengeSource,
      challengeAt,
      challengeUrl: details?.url || pageUrl,
      pageUrl,
      postAuthAttachCount: this.postAuthAttachCount,
      retryCount: 0,
    });
    this.setState({
      status: "error",
      message: "ChatGPT readiness is blocked by a security-check signal. This does not establish sign-out or a required manual action; inspect the ChatGPT page for specific instructions.",
      authenticated: false,
      authState: "AUTH_CHALLENGE_REQUIRED",
      challengeAt,
      challengeSource,
      challengeUrl: details?.url || pageUrl,
      loading: false,
    });
  }

  snapshot() {
    const contents = this.activeView()?.webContents;
    const selected = this.selectedTurnTab();
    const homeTab = {
      id: "home",
      traceId: null,
      title: this.state.title || "ChatGPT",
      status: this.state.status,
      loading: this.state.loading === true,
      active: this.selectedTabId === "home",
      closable: false,
    };
    const state = selected
      ? {
          ...this.state,
          status: selected.status,
          message: selected.message,
          url: selected.url,
          title: selected.pageTitle,
          loading: selected.loading,
        }
      : this.state;
    return {
      ...readBrowserNavigationState(contents, {
      ...state,
      visible: this.visible,
      surfaceActive: this.surfaceActive,
      }),
      activeTabId: this.selectedTabId,
      tabs: this.turnTabs.size > 0
        ? [
            ...(this.selectedTabId === "home" ? [homeTab] : []),
            ...[...this.turnTabs.values()].map((tab) => this.tabSnapshot(tab)),
          ]
        : [homeTab],
      maxTabs: MAX_BROWSER_TABS,
    };
  }

  setState(patch) {
    this.state = {
      ...this.state,
      ...patch,
      visible: this.visible,
      surfaceActive: this.surfaceActive,
    };
    this.publishState?.(this.snapshot());
  }

  setBounds(bounds) {
    const [width, height] = this.window.getContentSize();
    this.bounds = constrainBrowserBounds(normalizeBounds(bounds), { width, height });
    this.boundsReady = true;
    this.view.setBounds(this.bounds);
    for (const tab of this.turnTabs.values()) tab.view.setBounds(this.bounds);
    this.authView?.setBounds(this.bounds);
    this.syncViewVisibility();
    void this.view.webContents.executeJavaScript("window.dispatchEvent(new Event('resize'))", true).catch(() => {});
    if (this.authView && !this.authView.webContents.isDestroyed()) {
      void this.authView.webContents.executeJavaScript("window.dispatchEvent(new Event('resize'))", true).catch(() => {});
    }
  }

  activeView() {
    return this.authView || this.selectedTurnTab()?.view || this.view;
  }

  activateHomeSurface() {
    this.selectedTabId = "home";
    this.syncViewVisibility();
    if (this.visible && this.surfaceActive) this.activeView().webContents.focus();
    this.publishState?.(this.snapshot());
    this.writeDescriptor();
  }

  syncViewVisibility() {
    const windowVisible = this.window.isVisible() && !this.window.isMinimized();
    const visible = windowVisible && browserViewVisible(this.visible, this.surfaceActive, this.boundsReady);
    const selected = this.selectedTurnTab();
    this.presentPrimaryView(visible && !this.authView && !selected);
    for (const tab of this.turnTabs.values()) {
      tab.view.setVisible(visible && !this.authView && selected?.id === tab.id);
    }
    this.authView?.setVisible(visible);
  }

  // Adapted from miuuyy/codex-chatgpt-web v6.1.1 (MIT); see UPSTREAM-BROWSER-NOTICE.txt.
  hiddenTurnBounds() {
    const [contentWidth, contentHeight] = this.window.getContentSize();
    const width = Math.max(800, Math.round(contentWidth || 0));
    const height = Math.max(600, Math.round(contentHeight || 0));
    return { x: Math.max(width, Math.round(contentWidth || 0)) + 1,
      y: Math.max(height, Math.round(contentHeight || 0)) + 1, width, height };
  }

  enableHiddenTurnViewport(contents, { width, height }) {
    contents.enableDeviceEmulation({
      screenPosition: "desktop", screenSize: { width, height },
      viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0,
      viewSize: { width, height }, scale: 1,
    });
  }

  presentPrimaryView(visible) {
    // Keep the same attached WebContents; only its placement follows shell visibility.
    // No authentication, navigation, user-agent or security settings are changed here.
    const bounds = visible ? this.bounds : this.hiddenTurnBounds();
    if (visible) {
      this.view.setBounds(bounds);
      if (this.primaryRendererReady && this.primaryDeviceEmulationViewport) {
        this.view.webContents.disableDeviceEmulation();
        this.primaryDeviceEmulationViewport = null;
      }
      if (this.primaryRendererReady) this.primaryDeviceEmulationDirty = false;
    } else {
      if (this.primaryRendererReady
        && (this.primaryDeviceEmulationDirty
          || this.primaryDeviceEmulationViewport?.width !== bounds.width
          || this.primaryDeviceEmulationViewport?.height !== bounds.height)) {
        this.enableHiddenTurnViewport(this.view.webContents, bounds);
        this.primaryDeviceEmulationViewport = { width: bounds.width, height: bounds.height };
        this.primaryDeviceEmulationDirty = false;
      }
      this.view.setBounds(bounds);
    }
    this.view.setVisible(true);
  }

  selectTab(tabId) {
    if (tabId !== "home" && !this.turnTabs.has(tabId)) throw new Error("Browser tab does not exist");
    if (this.authView) this.closeAuthView(this.authView, true);
    this.selectedTabId = tabId;
    this.syncViewVisibility();
    if (this.visible && this.surfaceActive) this.activeView().webContents.focus();
    this.publishState?.(this.snapshot());
    this.writeDescriptor();
    return this.snapshot();
  }

  async removeTurnTab(tab, abortRunning, prepareClose) {
    if (tab.removal) return await tab.removal.promise;
    // Keep this operation with the original tab until destruction is confirmed.
    const removal = { state: "closing", error: null, promise: null };
    tab.removal = removal;
    removal.promise = Promise.resolve().then(async () => {
      try {
        // Terminal preparation belongs to this same once-only removal attempt.
        prepareClose?.();
        const contents = tab.view?.webContents;
        if (!contents) throw new Error("Browser turn WebContents destruction is unconfirmed");
        this.window.contentView.removeChildView(tab.view);
        await closeAndConfirmDestroyed(contents);
      } catch (error) {
        removal.state = "failed";
        removal.error = error;
        throw error;
      }
      // Only confirmed destruction releases the slot or creates a closed-owner receipt.
      removal.state = "closed";
      this.turnTabs.delete(tab.id);
      if (abortRunning && tab.status === "running") {
        this.closedTurnOwners.set(tab.traceId, tab.helperPid);
        tab.status = "aborted";
      }
      if (this.selectedTabId === tab.id) {
        this.selectedTabId = [...this.turnTabs.keys()].at(-1) || "home";
      }
      this.syncViewVisibility();
      this.publishState?.(this.snapshot());
      this.writeDescriptor();
    });
    return await removal.promise;
  }

  async closeTab(tabId) {
    const tab = this.turnTabs.get(tabId);
    if (!tab) throw new Error("Browser tab does not exist");
    await this.removeTurnTab(tab, true);
    this.logger.info("browser.tab_closed", { tabId, traceId: tab.traceId, status: tab.status });
    return this.snapshot();
  }

  createAuthView(options = {}) {
    this.closeAuthView(this.authView, true);
    const authView = new WebContentsView({
      // Electron's window-open callback must return the original guest contents.
      webContents: options.webContents,
      webPreferences: {
        ...(options.webPreferences || {}),
        partition: CHATGPT_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.authView = authView;
    this.window.contentView.addChildView(authView);
    authView.setBounds(this.bounds);
    authView.setVisible(false);
    const contents = authView.webContents;
    contents.on("did-start-loading", () => this.setState({ loading: true }));
    contents.on("did-stop-loading", () => this.setState({ loading: false }));
    contents.on("did-finish-load", () => {
      this.setState({ url: contents.getURL(), loading: false });
      if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") return;
      void this.probeAuthentication();
    });
    contents.on("page-title-updated", (_event, title) => {
      this.setState({ title: typeof title === "string" && title.trim() ? title.trim() : "ChatGPT" });
    });
    contents.on("close", () => this.closeAuthView(authView, true));
    contents.on("destroyed", () => this.closeAuthView(authView, false));
    contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
      if (!mainFrame || errorCode === -3) return;
      this.logger.error("browser.auth_navigation_failed", { errorCode, errorDescription, url });
      this.setState({ status: "error", message: errorDescription, url });
    });
    contents.on("render-process-gone", (_event, details) => {
      this.logger.error("browser.auth_renderer_gone", { reason: details.reason, exitCode: details.exitCode });
      this.lifecycle?.error("browser.auth_renderer_gone", { reason: details.reason, exitCode: details.exitCode });
      this.closeAuthView(authView, false);
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (allowedAuthUrl(url)) {
        void contents.loadURL(url);
      } else {
        let parsed;
        try { parsed = new URL(url); } catch { return { action: "deny" }; }
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          void shell.openExternal(parsed.toString());
        }
      }
      return { action: "deny" };
    });
    this.syncViewVisibility();
    this.logger.info("browser.auth_surface_opened");
    return contents;
  }

  closeAuthView(authView, closeContents, refreshMain = true) {
    if (!authView || this.authView !== authView) return;
    this.authView = null;
    try { this.window.contentView.removeChildView(authView); } catch {}
    if (closeContents && !authView.webContents.isDestroyed()) {
      authView.webContents.close();
    }
    this.syncViewVisibility();
    this.logger.info("browser.auth_surface_closed");
    const homeContents = this.view?.webContents;
    if (refreshMain && !this.destroyed && this.manualOperation === "ChatGPT login"
      && homeContents && !homeContents.isDestroyed()) {
      void homeContents.loadURL(TEMPORARY_CHAT_URL).catch((error) => {
        this.logger.error("browser.auth_refresh_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  async applyViewportCss() {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (this.viewportCssKey) {
      await contents.removeInsertedCSS(this.viewportCssKey).catch(() => {});
      this.viewportCssKey = null;
    }
    this.viewportCssKey = await contents.insertCSS(CHATGPT_VIEWPORT_CSS).catch(() => null);
  }

  async markOwnedSurface() {
    const surfaceId = JSON.stringify(this.surfaceId);
    await this.view.webContents.executeJavaScript(`(() => {
      Object.defineProperty(globalThis, "__CODEX_WEB_GPT_SURFACE_ID__", {
        value: ${surfaceId},
        configurable: true,
        enumerable: false,
        writable: false,
      });
      document.documentElement.dataset.codexWebGptSurface = ${surfaceId};
    })()`, true);
  }

  show() {
    this.visible = true;
    this.syncViewVisibility();
    this.setState({ visible: true });
    if (this.surfaceActive && this.boundsReady) this.activeView().webContents.focus();
  }

  async reveal() {
    this.show();
    if (!this.selectedTurnTab() && this.view.webContents.getURL() === IDLE_BROWSER_URL) {
      await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
      await this.probeAuthentication();
    }
    return this.snapshot();
  }

  hide() {
    this.visible = false;
    this.syncViewVisibility();
    this.setState({ visible: false });
  }

  setSurfaceActive(active) {
    this.surfaceActive = active === true;
    this.syncViewVisibility();
    this.setState({ surfaceActive: this.surfaceActive });
    return this.snapshot();
  }

  async waitForSurfaceReady(timeoutMs = 15_000, pollMs = 50) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.surfaceActive && this.boundsReady) return;
      await sleep(pollMs);
    }
    throw new Error(
      "Embedded browser surface did not receive measured bounds before the operation",
    );
  }

  navigate(action) {
    if (this.activeTraceId) {
      throw new Error("Browser navigation is locked while ChatGPT is running a Codex turn");
    }
    if (this.manualOperation) {
      throw new Error(`Browser navigation is locked during ${this.manualOperation}`);
    }
    const contents = this.activeView().webContents;
    // Use the v6.1.2 fresh-document primitive only on the primary Temporary Chat.
    // Never reload an active turn or authentication popup through this path.
    if (action === "reload" && contents === this.view?.webContents
      && (isTemporaryChatUrl(contents.getURL())
        || (this.manualAuthSafeMode && this.state.authState === "AUTH_CHECK_FAILED"
          && contents.getURL() === "chrome-error://chromewebdata/"))) {
      this.manualOperation = "ChatGPT page refresh";
      return this.hardRefreshHome()
        .then(() => this.snapshot(), (error) => {
          this.setState({ status: "error", message: error.message, loading: false });
          throw error;
        })
        .finally(() => { this.manualOperation = null; })
        .then(() => this.manualAuthSafeMode && this.state.authState === "AUTH_CHECK_FAILED"
          ? this.refreshAuthentication(undefined, { retryFailed: true }) : this.snapshot());
    }
    navigateBrowser(contents, action);
    return this.snapshot();
  }

  // Adapted from v6.1.2 BrowserHost.hardRefreshHome (MIT); source notice below.
  async hardRefreshHome(timeoutMs = 60_000) {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      throw new Error("The managed ChatGPT page is not available for page refresh");
    }
    this.setState({
      status: "loading",
      message: "Refreshing the ChatGPT page without cached resources",
      loading: true,
    });
    await new Promise((resolve, reject) => {
      let settled = false;
      let mainNavigationStarted = false;
      const requestedRevision = this.primaryNavigationRevision || 0;
      const cleanup = () => {
        clearTimeout(timeout);
        contents.off("did-start-navigation", onStarted);
        contents.off("did-stop-loading", onStopped);
        contents.off("did-finish-load", onFinished);
        contents.off("did-fail-load", onFailed);
        contents.off("render-process-gone", onRendererGone);
        contents.off("destroyed", onDestroyed);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        // Load completion is not composer readiness or task success.
        try {
          this.logger?.info?.("browser.primary_refresh_settled", {
            requestedRevision,
            revision: this.primaryNavigationRevision || 0,
            navigationStarted: mainNavigationStarted,
            succeeded: !error,
            authenticated: Boolean(this.state?.authenticated),
          });
        } catch {}
        if (error) reject(error);
        else resolve();
      };
      const onStarted = (details) => {
        if (!mainNavigationStarted && details.isMainFrame && !details.isSameDocument) {
          mainNavigationStarted = true;
          try {
            this.logger?.info?.("browser.primary_refresh_navigation_started", {
              requestedRevision, revision: this.primaryNavigationRevision || 0,
            });
          } catch {}
        }
      };
      const onStopped = () => { if (mainNavigationStarted) finish(); };
      const onFinished = () => { if (mainNavigationStarted) finish(); };
      const onFailed = (_event, errorCode, _errorDescription, _url, mainFrame) => {
        if (!mainFrame || errorCode === -3) return;
        finish(new Error(`ChatGPT page refresh failed (network code ${errorCode})`));
      };
      const onRendererGone = (_event, details) => {
        finish(new Error(`ChatGPT renderer stopped during hard refresh: ${details.reason}`));
      };
      const onDestroyed = () => finish(new Error("ChatGPT closed during hard refresh"));
      const timeout = setTimeout(() => {
        finish(new Error("ChatGPT hard refresh did not finish within 60 seconds"));
        if (!contents.isDestroyed()) contents.stop();
      }, timeoutMs);
      timeout.unref?.();
      contents.on("did-start-navigation", onStarted);
      contents.on("did-stop-loading", onStopped);
      contents.on("did-finish-load", onFinished);
      contents.on("did-fail-load", onFailed);
      contents.on("render-process-gone", onRendererGone);
      contents.on("destroyed", onDestroyed);
      try {
        try { this.logger?.info?.("browser.primary_refresh_requested", { revision: requestedRevision }); } catch {}
        contents.reloadIgnoringCache();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  beginTurn(traceId, reveal, helperPid) {
    if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") {
      throw new Error("Manual ChatGPT authentication must be confirmed before starting a browser turn");
    }
    if (this.manualOperation) {
      throw new Error(`ChatGPT browser is busy with ${this.manualOperation}`);
    }
    const existing = [...this.turnTabs.values()].find((tab) => tab.traceId === traceId);
    if (existing) {
      if (existing.removal?.state === "failed") throw existing.removal.error;
      if (existing.removal) throw new Error(`ChatGPT browser turn ${traceId} is closing`);
      if (existing.initializationState === "failed") throw existing.initializationError;
      if (existing.initializationState === "initializing") {
        throw new Error(`ChatGPT browser turn ${traceId} is still initializing`);
      }
      if (existing.status === "running" && existing.helperPid !== helperPid) {
        if (processRunning(existing.helperPid)) {
          throw new Error(`ChatGPT browser turn ${traceId} is owned by another helper process`);
        }
        this.logger.warn("browser.stale_turn_owner_replaced", {
          tabId: existing.id,
          traceId,
          previousHelperPid: existing.helperPid,
          helperPid,
          evidence: "previous helper exited",
        });
      }
      existing.helperPid = helperPid;
      existing.status = "running";
      existing.loading = true;
      existing.message = "ChatGPT is working";
      if (!existing.view.webContents.isDestroyed()) {
        existing.view.webContents.setBackgroundThrottling(false);
      }
      this.selectedTabId = existing.id;
      if (reveal) this.show();
      else this.syncViewVisibility();
      this.publishState?.(this.snapshot());
      this.writeDescriptor();
      this.logger.info("browser.tab_reused", { tabId: existing.id, traceId });
      return { surfaceId: existing.surfaceId, tabId: existing.id };
    }
    const tab = this.createTurnTab(traceId, helperPid);
    this.selectedTabId = tab.id;
    if (reveal) this.show();
    else this.syncViewVisibility();
    this.publishState?.(this.snapshot());
    this.logger.info("browser.tab_created", { tabId: tab.id, traceId, tabCount: this.turnTabs.size });
    return { surfaceId: tab.surfaceId, tabId: tab.id };
  }

  async ensureTurnAdmissionReady(force = false) {
    if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") {
      throw new Error("Manual ChatGPT authentication must be confirmed before starting a browser turn");
    }
    // Each Codex BrowserTurn owns an isolated WebContents. When another turn is already using its
    // own tab, do not activate or inspect the shared home surface: withManualOperation would reject
    // the healthy concurrent turn and turn admission into a false transport failure. The new tab
    // performs its own page/auth/composer readiness checks before it can submit anything.
    if (this.activeTraceId && this.state.authenticated === true
      && (!this.manualAuthSafeMode || this.state.authState === "AUTH_READY")) {
      const readiness = { browser_ready: true, page_ready: true, auth_ready: true };
      this.logger.info("browser.turn_admission_ready_from_authenticated_shared_session", {
        ...readiness,
        activeTraceId: this.activeTraceId,
      });
      return readiness;
    }
    if (!force
      && this.turnAdmissionReadyAt > 0
      && Date.now() - this.turnAdmissionReadyAt < TURN_ADMISSION_READY_TTL_MS
      && this.state.authenticated === true) {
      return { browser_ready: true, page_ready: true, auth_ready: true };
    }
    if (this.turnAdmissionReadiness) return await this.turnAdmissionReadiness;
    const operation = (async () => {
      if (!this.view || this.view.webContents.isDestroyed()) {
        throw new Error("ChatGPT browser surface is not available");
      }
      const result = await this.withManualOperation(
        "turn admission readiness",
        () => this.runSessionInspection(false),
      );
      if (!result || result.authenticated !== true || result.temporary !== true) {
        throw new Error("ChatGPT turn admission did not prove an authenticated Temporary Chat page");
      }
      this.turnAdmissionReadyAt = Date.now();
      const readiness = { browser_ready: true, page_ready: true, auth_ready: true };
      this.logger.info("browser.turn_admission_ready", readiness);
      return readiness;
    })();
    this.turnAdmissionReadiness = operation;
    try {
      return await operation;
    } catch (error) {
      this.turnAdmissionReadyAt = 0;
      this.logger.warn("browser.turn_admission_not_ready", {
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      if (this.turnAdmissionReadiness === operation) this.turnAdmissionReadiness = null;
    }
  }

  async recoverBrowserNode(traceId, helperPid, attempt, reasonCode, recoveryDelayMs, recoveryProbeLimit) {
    if (this.activeTraceId) {
      throw new Error(`Cannot recover the shared ChatGPT browser node while turn ${this.activeTraceId} is active`);
    }
    return await this.withManualOperation("browser node recovery", async () => {
      this.turnAdmissionReadyAt = 0;
      await this.assertRecoveryHomeDraftEmpty();
      const browserSession = this.view.webContents.session;
      const probeLimit = Number.isInteger(recoveryProbeLimit) && recoveryProbeLimit >= 1
        ? Math.min(recoveryProbeLimit, BROWSER_NODE_RECOVERY_DELAYS_MS.length)
        : BROWSER_NODE_RECOVERY_DELAYS_MS.length;
      const delays = Number.isFinite(recoveryDelayMs) && recoveryDelayMs >= 0
        ? Array.from({ length: probeLimit }, () => recoveryDelayMs)
        : BROWSER_NODE_RECOVERY_DELAYS_MS.slice(0, probeLimit);
      let lastError;
      for (let probe = 0; probe < delays.length; probe += 1) {
        const delayMs = delays[probe];
        if (typeof browserSession.closeAllConnections === "function") {
          await browserSession.closeAllConnections();
        }
        if (typeof browserSession.clearHostResolverCache === "function") {
          await browserSession.clearHostResolverCache();
        }
        this.logger.info("browser.node_recovery_started", {
          traceId, helperPid, attempt, reasonCode, probe: probe + 1, probeLimit, delayMs,
        });
        await sleep(delayMs);
        // Backoff must not turn newly entered user text into a disposable page.
        // Keep this outside the probe catch: a draft is not a network retry.
        await this.assertRecoveryHomeDraftEmpty();
        try {
          // A cached authenticated DOM does not prove that a new BrowserTurn can reach ChatGPT.
          // Force a real navigation before claiming that the replacement node is ready.
          await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
          this.turnAdmissionReadyAt = 0;
          // This recovery already owns the manual-operation exclusion. Inspect
          // directly instead of reacquiring it through turn admission.
          if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") {
            throw new Error("Manual ChatGPT authentication must be confirmed before starting a browser turn");
          }
          if (!this.view || this.view.webContents.isDestroyed()) {
            throw new Error("ChatGPT browser surface is not available");
          }
          const result = await this.runSessionInspection(false);
          if (!result || result.authenticated !== true || result.temporary !== true) {
            throw new Error("ChatGPT turn admission did not prove an authenticated Temporary Chat page");
          }
          this.turnAdmissionReadyAt = Date.now();
          const readiness = { browser_ready: true, page_ready: true, auth_ready: true };
          this.logger.info("browser.node_recovery_ready", {
            traceId, helperPid, attempt, reasonCode, probe: probe + 1, probeLimit, delayMs, ...readiness,
          });
          return readiness;
        } catch (error) {
          lastError = error;
          this.turnAdmissionReadyAt = 0;
          this.logger.warn("browser.node_recovery_probe_failed", {
            traceId,
            helperPid,
            attempt,
            reasonCode,
            probe: probe + 1,
            probeLimit,
            delayMs,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      throw lastError instanceof Error ? lastError : new Error("ChatGPT browser node recovery did not regain network readiness");
    });
  }

  async recoverBrowserSession(traceId, helperPid, attempt, failureKind) {
    if (this.manualOperationFailure) throw this.manualOperationFailure;
    if (this.activeTraceId) {
      throw new Error(`Cannot reset the shared ChatGPT browser session while turn ${this.activeTraceId} is active`);
    }
    if (this.manualOperation) {
      throw new Error(`Cannot reset the shared ChatGPT browser session during ${this.manualOperation}`);
    }
    if (failureKind !== "browser_transport_failure" && failureKind !== "model_response_failure") {
      throw new Error("ChatGPT browser session recovery failure kind is invalid");
    }

    this.manualOperation = "browser session recovery";
    let previousView;
    let replacement;
    let recoveryAuthView;
    let operationResult;
    let releaseAllowed = false;
    const errors = [];

    try {
      this.turnAdmissionReadyAt = 0;
      this.turnAdmissionReadiness = null;
      previousView = this.view;
      // No recovery resource has been acquired yet. A known draft refusal can
      // release this exclusion normally; it is not an unknown close outcome.
      releaseAllowed = true;
      await this.assertRecoveryHomeDraftEmpty(previousView.webContents);
      releaseAllowed = false;
      this.activateHomeSurface();
      const previousState = { ...this.state };
      const previousViewport = {
        primaryRendererReady: this.primaryRendererReady,
        primaryDeviceEmulationViewport: this.primaryDeviceEmulationViewport,
        primaryDeviceEmulationDirty: this.primaryDeviceEmulationDirty,
      };
      const browserSession = previousView.webContents.session;
      // Capture diagnostics before close invalidates WebContents properties.
      const previousWebContentsId = previousView.webContents.id;
      this.logger.warn("browser.session_recovery_started", {
        traceId, helperPid, attempt, failureKind, previousWebContentsId,
      });
      replacement = this.createHomeBrowserInstance();
      const replacementWebContentsId = replacement.webContents.id;
      const delays = Array.isArray(this.sessionRecoveryNavigationDelaysMs)
        && this.sessionRecoveryNavigationDelaysMs.length > 0
        ? this.sessionRecoveryNavigationDelaysMs : BROWSER_SESSION_RECOVERY_NAVIGATION_DELAYS_MS;
      let lastError;
      try {
        for (let probe = 0; probe < delays.length; probe += 1) {
          const delayMs = Number.isFinite(delays[probe]) && delays[probe] >= 0 ? delays[probe] : 0;
          if (typeof browserSession.closeAllConnections === "function") {
            await browserSession.closeAllConnections();
          }
          if (typeof browserSession.clearHostResolverCache === "function") {
            await browserSession.clearHostResolverCache();
          }
          await sleep(delayMs);
          const probeStartedAt = Date.now();
          let diagnosticStage = "navigation";
          let navigationElapsedMs = null;
          let inspectionStartedAt = null;
          let probeAccepted = false;
          try {
            this.logger.info("browser.session_recovery_probe_started", {
              traceId, helperPid, attempt, failureKind, probe: probe + 1, probeLimit: delays.length, delayMs,
            });
            await replacement.webContents.loadURL(TEMPORARY_CHAT_URL);
            navigationElapsedMs = Math.max(0, Date.now() - probeStartedAt);
            inspectionStartedAt = Date.now();
            diagnosticStage = "inspection";
            // Diagnostic-only: never let added timing reporting change recovery.
            try {
              this.logger.info("browser.session_recovery_navigation_completed", {
                traceId, probe: probe + 1, navigationElapsedMs,
              });
            } catch {}
            this.turnAdmissionReadyAt = 0;
            const sessionEvidence = await this.runSessionInspection(false);
            if (!sessionEvidence || sessionEvidence.authenticated !== true || sessionEvidence.temporary !== true) {
              throw new Error("ChatGPT browser session reset did not prove an authenticated Temporary Chat page");
            }
            diagnosticStage = "validated";
            probeAccepted = true;
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            this.turnAdmissionReadyAt = 0;
            this.logger.warn("browser.session_recovery_probe_failed", {
              traceId, helperPid, attempt, failureKind, probe: probe + 1, probeLimit: delays.length, delayMs,
              message: error instanceof Error ? error.message : String(error),
            });
          } finally {
            // One fixed-shape record per existing probe; no DOM, URL, error body,
            // account detail or new retry. A ready probe is not recovery commit.
            try {
              this.logger.info("browser.session_recovery_probe_timing", {
                traceId, probe: probe + 1, stage: diagnosticStage,
                outcome: probeAccepted ? "ready" : "failed",
                elapsedMs: Math.max(0, Date.now() - probeStartedAt),
                navigationElapsedMs,
                inspectionElapsedMs: inspectionStartedAt === null ? null : Math.max(0, Date.now() - inspectionStartedAt),
                authenticated: this.state.authenticated === true,
                manualAuthConfirmed: this.state.authState === "AUTH_READY",
                pageLoading: this.state.status === "loading",
                signedOut: this.state.status === "signed-out",
                replacementCurrent: this.view === replacement,
                hostDestroyed: this.destroyed === true,
              });
            } catch {}
          }
        }
        if (lastError) throw lastError;
        // Inspection awaited the replacement page; recheck the original page,
        // not this.view (which now points at the replacement), before commit.
        await this.assertRecoveryHomeDraftEmpty(previousView.webContents);
      } catch (error) {
        errors.push(error);
        try {
          this.window.contentView.removeChildView(replacement);
          await closeAndConfirmDestroyed(replacement.webContents);
          this.view = previousView;
          Object.assign(this, previousViewport);
          this.state = {
            ...previousState,
            message: "Browser session recovery failed; the previous authenticated session was preserved",
          };
          this.logger.warn("browser.session_recovery_rolled_back", {
            traceId, helperPid, attempt, failureKind, previousWebContentsId,
            failedReplacementWebContentsId: replacementWebContentsId,
            authenticated: previousState.authenticated === true,
            authState: previousState.authState,
          });
          releaseAllowed = true;
        } catch (rollbackError) {
          errors.push(rollbackError);
        }
        throw error;
      }

      recoveryAuthView = this.authView;
      if (recoveryAuthView) {
        const authContents = recoveryAuthView.webContents;
        if (authContents.isDestroyed()) {
          this.closeAuthView(recoveryAuthView, false);
        } else {
          await closeAndConfirmDestroyed(authContents,
            () => this.closeAuthView(recoveryAuthView, true));
        }
      }
      await this.assertRecoveryHomeDraftEmpty(previousView.webContents);
      this.window.contentView.removeChildView(previousView);
      await closeAndConfirmDestroyed(previousView.webContents);
      if (this.authView) {
        throw new Error("Authentication surface changed during browser session recovery");
      }
      this.turnAdmissionReadyAt = Date.now();
      const readiness = { browser_ready: true, page_ready: true, auth_ready: true };
      const evidence = {
        ...readiness,
        instance_reset: true,
        session_healthy: true,
        failure_kind: failureKind,
      };
      operationResult = evidence;
      this.logger.info("browser.session_recovery_ready", {
        traceId, helperPid, attempt, failureKind,
        previousWebContentsId,
        replacementWebContentsId,
        ...evidence,
      });
      releaseAllowed = true;
    } catch (error) {
      if (errors.length === 0) errors.push(error);
      this.turnAdmissionReadyAt = 0;
      try {
        this.logger.error("browser.session_recovery_failed", {
          traceId, helperPid, attempt, failureKind,
          message: error instanceof Error ? error.message : String(error),
        });
      } catch (reportError) {
        errors.push(reportError);
        releaseAllowed = false;
      }
    }
    try {
      this.syncViewVisibility();
      this.publishState?.(this.snapshot());
      this.writeDescriptor();
    } catch (finalizationError) {
      errors.push(finalizationError);
      releaseAllowed = false;
    }
    if (!releaseAllowed) {
      this.turnAdmissionReadyAt = 0;
      const failure = new AggregateError(errors, "Browser session recovery handoff is unconfirmed",
        { cause: errors[0] });
      // Keep both original references and the original outcome on this host.
      // This is not proof of native destruction or a cross-process settlement.
      failure.recoveryViews = { previousView, replacement: replacement || this.view, authView: recoveryAuthView };
      if (operationResult !== undefined) failure.operationResult = operationResult;
      this.manualOperationFailure = failure;
      throw failure;
    }
    this.manualOperation = null;
    if (errors.length) throw errors[0];
    return operationResult;
  }

  async endTurn(traceId, helperPid, status, hideAfterTurn, message) {
    const tab = [...this.turnTabs.values()].find((candidate) => candidate.traceId === traceId);
    if (!tab) {
      const closedOwner = this.closedTurnOwners.get(traceId);
      if (closedOwner === helperPid) {
        this.closedTurnOwners.delete(traceId);
        return;
      }
      throw new Error(`Browser turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    if (tab.helperPid !== helperPid) {
      throw new Error(
        `Browser helper ownership mismatch: expected ${tab.helperPid}, received ${helperPid}`,
      );
    }
    if (tab.removal) return await this.removeTurnTab(tab, false);
    // A browser tab represents an active Codex turn, not durable task history. Retaining terminal
    // tabs leaked one slot per response/compaction until the five-tab safety limit made later
    // turns fail. The result already lives in Codex; release the browser document on every
    // terminal path while leaving other concurrently running tabs untouched.
    await this.removeTurnTab(tab, false, () => {
      tab.status = status === "completed" ? "ready" : status === "aborted" ? "aborted" : "error";
      tab.message = status === "completed" ? "Task completed" : message || `ChatGPT turn ${status}`;
      tab.loading = false;
      // The worker checks its own task page, not the retained home document.
      // Mirror the existing system-browser terminal revocation for this exact
      // account-entry assertion; generic timeouts/tool text are not sign-out proof.
      if (status === "failed"
        && message === "ChatGPT authentication is required: the Temporary Chat page is signed out") {
        this.turnAdmissionReadyAt = 0;
        try {
          this.setState({
            authenticated: false,
            status: "signed-out",
            message: MANUAL_AUTH_REQUIRED_MESSAGE,
            ...(this.manualAuthSafeMode && this.state.authState !== "AUTH_CHALLENGE_REQUIRED"
              ? { authState: "MANUAL_AUTH_REQUIRED" } : {}),
          });
        } finally {
          // Even a failed renderer publication must not retain ready admission.
          this.removeDescriptor(true);
        }
        this.logger.info("browser.turn_authentication_revoked", {
          traceId, classification: "TASK_PAGE_SIGNED_OUT", retryCount: 0,
        });
      }
      const contents = tab.view?.webContents;
      if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
      if (status === "completed") {
        this.logger.info("browser.tab_completed", { tabId: tab.id, traceId });
      }
    });
    if (hideAfterTurn && !this.activeTraceId) this.hide();
    this.logger.info("browser.tab_released", { tabId: tab.id, traceId, status: tab.status });
  }

  async returnToIdle() {
    this.hide();
    this.view.webContents.setBackgroundThrottling(true);
    if (this.view.webContents.getURL() !== IDLE_BROWSER_URL) {
      await this.view.webContents.loadURL(IDLE_BROWSER_URL);
    }
    this.setState({
      status: this.state.authenticated ? "ready" : "signed-out",
      message: this.state.authenticated ? "No active task" : "Sign in to ChatGPT",
    });
  }

  openLogin() {
    if (this.manualAuthSafeMode) return this.openManualAuthWindow();
    if (this.state.authenticated) {
      this.activateHomeSurface();
      this.show();
      return Promise.resolve(this.snapshot());
    }
    if (this.loginOperation) {
      this.activateHomeSurface();
      this.show();
      return this.loginOperation;
    }
    const operation = this.withManualOperation("ChatGPT login", async () => {
      this.show();
      this.logger.info("browser.login_opened");
      const current = this.view.webContents.getURL();
      if (!current.startsWith(CHATGPT_ORIGIN)) {
        await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
      }
      await this.probeAuthentication();
      return await this.waitForAuthenticated();
    });
    const tracked = operation.finally(() => {
      if (this.loginOperation === tracked) this.loginOperation = null;
    });
    this.loginOperation = tracked;
    return tracked;
  }

  async openManualAuthWindow() {
    if (this.manualOperationFailure) throw this.manualOperationFailure;
    if (this.activeTraceId || this.manualOperation || this.startupAuthOperation) {
      throw new Error("ChatGPT browser is busy; opening login cannot interrupt active work");
    }
    this.activateHomeSurface();
    this.show();
    // Opening the browser is not a request to revoke a working saved login.
    if (this.state.authState === "AUTH_READY" && this.state.authenticated) return this.snapshot();
    const contents = this.view.webContents;
    const current = contents.getURL();
    this.logger.info("browser.manual_auth_window_opened", {
      url: current,
      descriptorPublished: fs.existsSync(this.descriptorPath),
    });
    if (current === IDLE_BROWSER_URL || !allowedAuthUrl(current)) {
      await contents.loadURL(TEMPORARY_CHAT_URL);
    }
    this.setState({
      status: "signed-out",
      message: MANUAL_AUTH_REQUIRED_MESSAGE,
      authenticated: false,
      authState: "MANUAL_AUTH_IN_PROGRESS",
      url: contents.getURL(),
    });
    this.removeDescriptor(true);
    // The page can already have recovered through its saved session. Showing
    // it must not require a second user click just to confirm that fact.
    void this.observeAuthenticationReturnAfterLoad(contents);
    return this.snapshot();
  }

  async confirmManualAuthentication(appName, { isCurrent = () => true } = {}) {
    if (!isCurrent()) return this.snapshot();
    if (this.manualOperationFailure) throw this.manualOperationFailure;
    if (!this.manualAuthSafeMode) return await this.refreshAuthentication();
    if (this.state.authState === "AUTH_READY" && this.state.authenticated === true) return this.snapshot();
    if (this.activeTraceId) {
      throw new Error(`Cannot verify manual authentication while turn ${this.activeTraceId} is active`);
    }
    if (this.manualOperation) {
      throw new Error(`ChatGPT browser is already busy with ${this.manualOperation}`);
    }
    if (this.authReadinessAbortController) {
      throw new Error("ChatGPT manual-auth readiness is already running");
    }
    if (typeof appName !== "string" || !appName.trim() || appName.length > 80) {
      throw new Error("Manual-auth readiness connector name is invalid");
    }
    const contents = this.view.webContents;
    const stateBefore = this.state.authState;
    const preAttach = {
      url: contents.getURL(),
      title: contents.getTitle(),
      loading: contents.isLoading(),
      authState: stateBefore,
      at: new Date().toISOString(),
    };
    const controller = new AbortController();
    this.authReadinessAbortController = controller;
    this.manualOperation = "manual authentication readiness";
    this.setState({
      status: "testing",
      message: MANUAL_AUTH_CONFIRMING_MESSAGE,
      authenticated: false,
      authState: "AUTH_CONFIRMING",
    });
    this.logger.info("browser.manual_auth_confirmation_started", {
      stateBefore,
      stateAfter: "AUTH_CONFIRMING",
      timeoutMs: MANUAL_AUTH_READINESS_TIMEOUT_MS,
    });
    let deadline;
    let readinessOperation;
    try {
      const readiness = await Promise.race([
        readinessOperation = (async () => {
          await this.markOwnedSurface();
          if (!isCurrent()) throw new Error("Authentication observation is no longer current");
          if (controller.signal.aborted || this.state.authState === "AUTH_CHALLENGE_REQUIRED") {
            throw new Error("AUTOMATION_TRIGGERED_SECURITY_CHALLENGE");
          }
          this.postAuthAttachCount += 1;
          const attachCount = this.postAuthAttachCount;
          this.setState({
            status: "testing",
            message: MANUAL_AUTH_CONFIRMING_MESSAGE,
            authenticated: false,
            authState: "AUTH_READINESS_CHECK",
            postAuthAttachCount: attachCount,
          });
          this.writeDescriptor({ allowManualAuthProbe: true });
          this.logger.info("browser.manual_auth_readiness_attach_started", {
            attachCount,
            timeoutMs: MANUAL_AUTH_READINESS_TIMEOUT_MS,
            preAttach,
          });
          return await this.verifyManualAuthReadinessWithBrowserHelper({
            helper: this.helper,
            descriptorPath: this.descriptorPath,
            appName: appName.trim(),
            logger: this.logger,
            timeoutMs: MANUAL_AUTH_READINESS_TIMEOUT_MS,
            signal: controller.signal,
          });
        })(),
        new Promise((_, reject) => {
          deadline = setTimeout(() => {
            const error = Object.assign(new Error("ChatGPT manual-auth readiness timed out"), {
              code: "BROWSER_HELPER_READINESS_TIMEOUT",
            });
            controller.abort(error);
            reject(error);
          }, MANUAL_AUTH_READINESS_TIMEOUT_MS);
        }),
      ]);
      if (!isCurrent()) { this.invalidateStaleAuthenticationConfirmation(); return this.snapshot(); }
      if (this.state.authState === "AUTH_CHALLENGE_REQUIRED") {
        throw new Error("AUTOMATION_TRIGGERED_SECURITY_CHALLENGE");
      }
      const attachCount = this.postAuthAttachCount;
      const postAttach = {
        url: readiness.url,
        composerReady: readiness.composerReady,
        modelSelectorReady: readiness.modelSelectorReady,
        at: new Date().toISOString(),
      };
      if (readiness.subscriptionMetadataTransient === true) {
        this.logger.warn("browser.subscription_metadata_transient", {
          classification: "SUBSCRIPTION_METADATA_TRANSIENT",
          nonFatal: true,
          attachCount,
        });
      }
      this.setState({
        status: "ready",
        message: MANUAL_AUTH_READY_MESSAGE,
        authenticated: true,
        authState: "AUTH_READY",
        url: readiness.url,
        loading: false,
      });
      this.writeDescriptor();
      this.logger.info("browser.manual_auth_readiness_attach_completed", {
        attachCount,
        preAttach,
        postAttach,
        messageSubmitted: false,
        conversationCreated: false,
      });
      return this.snapshot();
    } catch (error) {
      // The outer deadline aborts verification, not its cleanup. Keep ownership until
      // that same operation settles; an UNKNOWN helper must not become a fresh retry.
      try {
        await readinessOperation;
      } catch (readinessError) {
        if (readinessError?.code === BROWSER_HELPER_CLEANUP_UNCONFIRMED) {
          if (readinessError !== error && readinessError.cause === undefined) readinessError.cause = error;
          error = readinessError;
        }
      }
      if (error?.code === BROWSER_HELPER_CLEANUP_UNCONFIRMED) this.manualOperationFailure = error;
      if (!isCurrent() && !this.manualOperationFailure) { this.invalidateStaleAuthenticationConfirmation(); return this.snapshot(); }
      const message = error instanceof Error ? error.message : String(error);
      if (/AUTOMATION_TRIGGERED_SECURITY_CHALLENGE|verify you are human|security check/i.test(message)) {
        // The abort can be a consequence of an already-recorded backend/page signal.
        // Keep its original evidence, URL and time instead of relabelling the echo.
        if (this.state.authState !== "AUTH_CHALLENGE_REQUIRED") {
          this.enterAuthChallengeRequired({ url: contents.getURL() }, "bounded-readiness-attach");
        }
      } else if (this.state.authState !== "AUTH_CHALLENGE_REQUIRED") {
        this.removeDescriptor(true);
        this.setState({
          status: "error",
          message,
          authenticated: false,
          // A timeout or unexpected/error page is not evidence that login expired.
          authState: /authentication is required|signed out|login is expired/i.test(message)
            ? "MANUAL_AUTH_REQUIRED" : "AUTH_CHECK_FAILED",
          loading: false,
        });
        this.logger.warn("browser.manual_auth_readiness_attach_failed", {
          attachCount: this.postAuthAttachCount,
          message,
          retryCount: 0,
          postAttachUrl: contents.getURL(),
        });
      }
      throw error;
    } finally {
      if (deadline) clearTimeout(deadline);
      if (!this.manualOperationFailure) {
        if (this.authReadinessAbortController === controller) this.authReadinessAbortController = null;
        this.manualOperation = null;
        this.observeRecoveredBackend();
      }
    }
  }

  invalidateStaleAuthenticationConfirmation() {
    this.removeDescriptor(true);
    // Never let an old helper bless a different document or leave its own
    // checking spinner stuck. Preserve newer challenge/revocation decisions.
    if (["AUTH_CONFIRMING", "AUTH_READINESS_CHECK"].includes(this.state.authState)) {
      this.setState({ authenticated: false, authState: "AUTH_CHECK_FAILED", status: "error",
        loading: false, message: "ChatGPT page changed while login was being checked" });
    }
  }

  async logout() {
    return await this.withManualOperation("ChatGPT logout", async () => {
      if (this.authView) this.closeAuthView(this.authView, true, false);
      const contents = this.view.webContents;
      await contents.session.clearStorageData();
      this.setState({
        authenticated: false,
        loading: true,
        message: "Signing out of ChatGPT",
        status: "loading",
      });
      await contents.loadURL(TEMPORARY_CHAT_URL);
      const browser = await this.probeAuthentication();
      if (browser.authenticated) {
        throw new Error("ChatGPT session remained authenticated after local session data was cleared");
      }
      this.activateHomeSurface();
      this.show();
      this.logger.info("browser.logout_completed");
      return this.snapshot();
    });
  }

  async refreshAuthentication(appName = "智罗盘AI", { retryFailed = false } = {}) {
    if (this.manualAuthSafeMode) {
      if (this.manualOperationFailure) throw this.manualOperationFailure;
      if (this.startupAuthOperation) return await this.startupAuthOperation;
      if (this.activeTraceId || this.manualOperation) throw new Error("ChatGPT browser is busy with active work");
      // One startup observation, not repeated login attempts. A challenge or an
      // explicit signed-out result still requires the user's normal login flow.
      const retryFailedCheck = retryFailed && this.state.authState === "AUTH_CHECK_FAILED";
      if ((this.savedSessionCheckAttempted && !retryFailedCheck) || this.state.authState === "AUTH_CHALLENGE_REQUIRED"
        || (this.state.authState === "AUTH_READY" && this.state.authenticated)) return this.snapshot();
      this.savedSessionCheckAttempted = true;
      let pageWaitDeadline = false;
      const operation = (async () => {
        const startedAt = Date.now();
        // Keep only fixed stages, counters and DOM booleans. Raw errors can
        // contain private URLs, page text or tokens and must not enter this receipt.
        const diagnostic = { stage: "admission", reason: null, networkCode: null,
          navigationAttempts: 0, pageReads: 0, lastPage: null };
        try {
          const ready = await this.withManualOperation("saved session readiness", () => this.checkSavedSessionPage(diagnostic, { retryFailed: retryFailedCheck }));
          if (!ready || this.destroyed || this.state.authState !== "AUTH_READINESS_CHECK") return this.snapshot();
          // Reuse the existing bounded, owned helper verification. DOM presence,
          // a stored flag, and cookie existence alone do not authorize model use.
          diagnostic.stage = "helper_verification";
          return await this.confirmManualAuthentication(appName);
        } catch (error) {
          const failureStage = diagnostic.failure || diagnostic;
          pageWaitDeadline = failureStage.stage === "page_wait" && failureStage.reason === "deadline_exceeded";
          this.removeDescriptor(true);
          if (!this.destroyed && !["AUTH_CHALLENGE_REQUIRED", "MANUAL_AUTH_REQUIRED"].includes(this.state.authState)) {
            this.setState({ status: "error", authenticated: false, authState: "AUTH_CHECK_FAILED", loading: false,
              message: "Saved ChatGPT session could not be checked. Login data was kept; check the network/page and retry the check." });
          }
          try {
            const { failure, ...latestDiagnostic } = diagnostic;
            const detail = failure || latestDiagnostic;
            this.logger.warn("browser.saved_session_check_failed", { retryCount: 0,
              cleanupUnconfirmed: Boolean(this.manualOperationFailure), ...detail,
              reason: detail.reason || (detail.stage === "helper_verification"
                ? "helper_verification_failed" : "check_failed"),
              elapsedMs: Math.max(0, Date.now() - startedAt) });
          } catch { /* A failed diagnostic sink must not replace the check or cleanup result. */ }
          if (this.manualOperationFailure) throw this.manualOperationFailure;
          return this.snapshot();
        } finally {
          // Record the app-owned check, including sign-out's early return. Only
          // fixed classifications leave this boundary: never page or login data.
          const outcome = this.destroyed ? "cancelled"
            : this.manualOperationFailure ? "cleanup_unconfirmed"
            : this.state.authState === "AUTH_READY" && this.state.authenticated ? "ready"
            : this.state.authState === "AUTH_CHALLENGE_REQUIRED" ? "challenge_required"
            : this.state.authState === "MANUAL_AUTH_REQUIRED" ? "login_required" : "check_failed";
          try {
            this.logger?.info?.("browser.saved_session_check_settled", {
              outcome, retryRequested: retryFailedCheck, readinessConfirmed: outcome === "ready",
              messageSubmitted: false, conversationCreated: false,
            });
          } catch { /* Diagnostic delivery must not change readiness or repeat the check. */ }
        }
      })();
      const tracked = operation.finally(() => {
        if (this.startupAuthOperation === tracked) this.startupAuthOperation = null;
        this.observeRecoveredBackend();
        const pending = this.pendingStartupAuthLoad;
        this.pendingStartupAuthLoad = null;
        if (pageWaitDeadline && pending && !this.destroyed && !this.manualOperationFailure
          && this.state.authState === "AUTH_CHECK_FAILED" && this.view?.webContents === pending.contents
          && (this.primaryNavigationRevision || 0) === pending.revision) {
          // This is the missed load notification, not a retry of startup or of
          // helper verification. Its existing per-document bound, single-flight,
          // ownership, challenge and cleanup gates remain authoritative.
          try { this.logger?.info?.("browser.startup_load_handoff", {
            revision: pending.revision, messageSubmitted: false, conversationCreated: false,
          }); } catch {}
          void this.observeAuthenticationReturnAfterLoad(pending.contents);
        }
      });
      this.startupAuthOperation = tracked;
      return await tracked;
    }
    return await this.withManualOperation("session refresh", async () => {
      this.setState({ status: "loading", message: "Checking saved ChatGPT session" });
      if (!isTemporaryChatUrl(this.view.webContents.getURL())) {
        await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
      }
      return await this.probeAuthentication();
    });
  }

  async checkSavedSessionPage(diagnostic = {}, { retryFailed = false } = {}) {
    const contents = this.view.webContents;
    let cancelled = false, navigationPending = false, timer;
    const current = () => !cancelled && !this.destroyed && this.view?.webContents === contents
      && !contents.isDestroyed() && this.state.authState === "AUTH_READINESS_CHECK";
    this.removeDescriptor(true);
    this.setState({ status: "testing", authenticated: false, authState: "AUTH_READINESS_CHECK",
      message: "Checking saved ChatGPT session", loading: true });
    try {
      return await Promise.race([
        (async () => {
          // Serialise the actual constructor navigation. Starting loadURL while
          // Electron is still committing about:blank can cancel both navigations
          // and incorrectly classify an intact saved session as signed out.
          diagnostic.stage = "initialization";
          const initialized = await this.initializationOperation;
          if (!current()) return false;
          if (initialized === false) {
            diagnostic.reason = "initialization_failed";
            throw new Error("Embedded browser initialization did not complete");
          }
          const navigateSavedSession = async () => {
            for (let attempt = 0; attempt < 2 && current(); attempt++) {
              navigationPending = true;
              diagnostic.stage = "navigation";
              diagnostic.navigationAttempts = (diagnostic.navigationAttempts || 0) + 1;
              try { await contents.loadURL(TEMPORARY_CHAT_URL); diagnostic.networkCode = null; break; }
              catch (error) {
                diagnostic.networkCode = SAVED_SESSION_NETWORK_CODES.has(error?.code)
                  || ["ERR_CERT_AUTHORITY_INVALID", "ERR_CERT_DATE_INVALID", "ERR_CERT_COMMON_NAME_INVALID"].includes(error?.code)
                  ? error.code : null;
                if (attempt !== 0 || !current() || !SAVED_SESSION_NETWORK_CODES.has(error?.code)) {
                  diagnostic.reason = "navigation_failed";
                  throw error;
                }
                this.logger.info("browser.saved_session_network_retry", { attempt: 1, networkCode: error.code });
                await sleep(2_000);
              } finally { navigationPending = false; }
            }
          };
          // Electron can report an empty URL until the constructor's initial
          // about:blank navigation commits. It is still the owned idle surface.
          if (["", IDLE_BROWSER_URL, "chrome-error://chromewebdata/"].includes(contents.getURL())) {
            await navigateSavedSession();
          }
          while (current()) {
            diagnostic.stage = "page_location";
            // Login can return to the plain home URL. Inspect that owned page
            // in place; the same account/challenge and helper checks still apply.
            // Do not navigate away from a possible draft or admit conversation URLs.
            if (!isTemporaryChatUrl(contents.getURL()) && contents.getURL() !== `${CHATGPT_ORIGIN}/`) {
              const url = contents.getURL();
              // Known authentication navigation can request login. An error
              // document or unrelated URL must remain a failed usability check.
              if (!allowedAuthUrl(url) || (new URL(url).hostname === "chatgpt.com"
                && !new URL(url).pathname.startsWith("/auth/"))) {
                diagnostic.reason = "unexpected_page";
                throw new Error("Saved ChatGPT session is on an unexpected or network-error page");
              }
              this.setState({ status: "signed-out", authenticated: false, authState: "MANUAL_AUTH_REQUIRED",
                message: MANUAL_AUTH_REQUIRED_MESSAGE, loading: false });
              return false;
            }
            const revision = this.primaryNavigationRevision || 0;
            const pageUrl = contents.getURL();
            diagnostic.stage = "page_read";
            diagnostic.pageReads = (diagnostic.pageReads || 0) + 1;
            const page = await this.readAuthenticationPage(contents);
            if (!current()) return false;
            if (revision !== (this.primaryNavigationRevision || 0) || pageUrl !== contents.getURL()) continue;
            diagnostic.lastPage = { composer: page.composer === true, accountEntry: page.accountEntry === true,
              challenge: page.challenge === true,
              readyState: ["loading", "interactive", "complete"].includes(page.readyState) ? page.readyState : "unknown" };
            if (page.challenge) {
              this.enterAuthChallengeRequired({}, "saved-session-page-check");
              return false;
            }
            if (page.accountEntry) {
              this.setState({ status: "signed-out", authenticated: false, authState: "MANUAL_AUTH_REQUIRED",
                message: MANUAL_AUTH_REQUIRED_MESSAGE, loading: false });
              return false;
            }
            if (page.networkError === true) {
              // Chromium retains the failed target in getURL(), while the actual
              // document is chrome-error://chromewebdata/. Only explicit recheck
              // may reload that proven error document, using the existing GET
              // budget once. Never navigate a draft, challenge or unknown page.
              if (retryFailed && !diagnostic.navigationAttempts) {
                await navigateSavedSession();
                continue;
              }
              diagnostic.reason = "network_error_document";
              throw new Error("Saved ChatGPT session is on a network-error document");
            }
            if (page.composer) return true;
            diagnostic.stage = "page_wait";
            await sleep(750);
          }
          return false;
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            // Freeze the stage at the deadline; already queued DOM/sleep
            // continuations must not relabel the failed observation afterwards.
            diagnostic.failure = { ...diagnostic, reason: "deadline_exceeded" };
            reject(new Error("Saved ChatGPT page readiness timed out"));
          }, PRIMARY_LOAD_READINESS_TIMEOUT_MS);
        }),
      ]);
    } finally {
      // Late DOM reads cannot restore readiness after timeout, close or challenge.
      cancelled = true;
      clearTimeout(timer);
      if (navigationPending && !this.destroyed && this.view?.webContents === contents && !contents.isDestroyed()) {
        try { contents.stop(); }
        catch (error) { this.manualOperationFailure = error; throw error; }
      }
    }
  }

  readAuthenticationPage(contents) {
    return contents.executeJavaScript(`(() => {
      const composer = ${visibleElementScript(COMPOSER_SELECTOR)};
      const visible = (element) => {
        if (!element) return false;
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const accountEntrySelector = [
        '[data-testid="login-button"]', '[data-testid="signup-button"]',
        'a[href^="/auth/login"]', 'a[href^="/auth/signup"]',
      ].join(', ');
      const accountEntryLabel = /^(?:Log in|Sign up|登录|免费注册)$/i;
      const accountEntry = Array.from(document.querySelectorAll(accountEntrySelector)).some(visible)
        || Array.from(document.querySelectorAll('a, button')).some(element => (
          visible(element) && accountEntryLabel.test((element.textContent || '').replace(/\\s+/g, ' ').trim())
        ));
      // "Just a moment" / "请稍候" can be a transient, self-resolving load page.
      // Observe it within the existing deadline without clicking or retrying;
      // only an explicit visible human-verification request latches a challenge.
      const challenge = !composer && Array.from(document.querySelectorAll('h1, h2, label'))
        .some(element => visible(element)
          && /verify you are human|验证您是真人|验证你是真人/i.test(element.textContent || ''));
      return { composer: Boolean(composer), accountEntry, challenge, readyState: document.readyState,
        networkError: location.href === 'chrome-error://chromewebdata/' };
    })()`, true).catch(() => ({ composer: false, accountEntry: false, challenge: false, readyState: "unknown" }));
  }

  async probeAuthentication({ isCurrent = () => true, primaryOnly = false } = {}) {
    if (this.destroyed || !this.view || this.view.webContents.isDestroyed() || !isCurrent()) return this.snapshot();
    if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") return this.snapshot();
    let url = this.view.webContents.getURL();
    if (url === IDLE_BROWSER_URL) {
      this.setState({
        status: this.state.authenticated ? "ready" : "signed-out",
        message: this.state.authenticated ? "No active task" : "Sign in to ChatGPT",
        url,
      });
      return this.snapshot();
    }
    if (!url.startsWith(CHATGPT_ORIGIN)) {
      if (this.manualAuthSafeMode) {
        this.turnAdmissionReadyAt = 0;
        this.removeDescriptor(true);
      }
      this.setState({
        status: "signed-out", message: "Sign in to ChatGPT", authenticated: false, url,
        ...(this.manualAuthSafeMode ? { authState: "MANUAL_AUTH_REQUIRED" } : {}),
      });
      return this.snapshot();
    }
    const probe = contents => BrowserHost.prototype.readAuthenticationPage.call(this, contents);
    let result = await probe(this.view.webContents);
    if (!isCurrent()) return this.snapshot();
    if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") return this.snapshot();
    if (!primaryOnly && (!result.composer || result.accountEntry) && this.authView && !this.authView.webContents.isDestroyed()) {
      const completedAuthView = this.authView;
      const authResult = await probe(completedAuthView.webContents);
      // A late popup read cannot authorize navigation after manual revocation,
      // or close a different popup that has since replaced the inspected one.
      if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") return this.snapshot();
      if (this.authView !== completedAuthView || completedAuthView.webContents.isDestroyed()) return this.snapshot();
      if (authResult.composer && !authResult.accountEntry) {
        this.closeAuthView(completedAuthView, true, false);
        await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
        url = this.view.webContents.getURL();
        result = await probe(this.view.webContents);
      }
    }
    // A probe started before revocation must not silently restore manual readiness.
    if (!isCurrent()) return this.snapshot();
    if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") return this.snapshot();
    if (result.composer && !result.accountEntry) {
      if (!primaryOnly && this.authView && !this.authView.webContents.isDestroyed()) {
        this.closeAuthView(this.authView, true, false);
      }
      const wasAuthenticated = this.state.authenticated;
      const availability = this.activeTraceId
        ? { status: "running", message: "ChatGPT is working" }
        : this.manualOperation
          ? {}
          : { status: "ready", message: "ChatGPT is ready" };
      this.setState({ ...availability, authenticated: true, url });
      if (!wasAuthenticated) this.logger.info("browser.authenticated", { url });
    } else {
      // document.readyState does not include the app's asynchronous hydration.
      // Only a visible account entry is evidence of a signed-out ChatGPT page.
      const signedOut = result.accountEntry;
      if (this.manualAuthSafeMode && signedOut) {
        this.turnAdmissionReadyAt = 0;
        this.removeDescriptor(true);
      }
      this.setState({
        status: signedOut ? "signed-out" : "loading",
        message: signedOut ? "Sign in to ChatGPT" : "Waiting for ChatGPT",
        authenticated: false,
        url,
        ...(this.manualAuthSafeMode && signedOut ? { authState: "MANUAL_AUTH_REQUIRED" } : {}),
      });
    }
    return this.snapshot();
  }

  async waitForAuthenticated(timeoutMs = 180_000) {
    if (this.manualAuthSafeMode) {
      if (this.state.authState === "AUTH_READY" && this.state.authenticated) return this.snapshot();
      throw new Error("Complete manual ChatGPT authentication before continuing");
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.probeAuthentication();
      if (state.authenticated) return state;
      await sleep(750);
    }
    throw new Error("ChatGPT login was not completed before the timeout");
  }

  async smokeTest() {
    return await this.withManualOperation("browser smoke test", () => this.runSmokeTest());
  }

  async runSmokeTest() {
    this.show();
    await this.waitForSurfaceReady();
    this.setState({ status: "testing", message: "Running browser smoke test" });
    this.logger.info("smoke.started");
    if (!isTemporaryChatUrl(this.view.webContents.getURL())) {
      await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
    }
    await this.waitForAuthenticated(60_000);

    const effortResult = await this.selectHighEffort();
    this.logger.info("smoke.effort_selected", effortResult);
    const beforeAssistantCount = await this.assistantTurnCount();
    const beforeUserCount = await this.userTurnCount();
    if (!await this.focusComposer()) {
      throw new Error("ChatGPT composer was not available for the smoke test");
    }
    await this.clearFocusedComposer();
    this.view.webContents.focus();
    this.view.webContents.insertText(SMOKE_TEXT);
    await this.waitForComposerText(SMOKE_TEXT);
    await this.waitForSmokeSendButton();
    if (!await this.focusSmokeSendButton()) {
      throw new Error("ChatGPT send button could not receive focus for the smoke test");
    }
    await this.pressTrustedBrowserKey("Enter");
    const submitted = await this.waitForSmokeSubmissionAccepted(beforeUserCount);
    this.logger.info("smoke.submitted", submitted);

    const deadline = Date.now() + SMOKE_RESPONSE_TIMEOUT_MS;
    let completionCandidate = null;
    while (Date.now() < deadline) {
      const outcome = await this.view.webContents.executeJavaScript(`(() => {
        const turns = Array.from(document.querySelectorAll(${JSON.stringify(ASSISTANT_TURN_SELECTOR)}));
        const latest = turns.at(-1);
        const modern = latest?.matches('[data-turn-key]:not([data-testid^="conversation-turn-"])');
        const visible = (candidate) => {
          const style = getComputedStyle(candidate), rect = candidate.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden'
            && style.opacity !== '0' && rect.width > 0 && rect.height > 0;
        };
        const belongsToResponse = (candidate) => !modern || (
          candidate.closest('[data-turn-key]') === latest
          && !candidate.closest('[data-user-message-bubble]')
          && !candidate.closest('[data-chatgpt-search-message-ids]')?.querySelector('[data-user-message-bubble]')
        );
        const rendererSelector = modern
          ? '[data-chatgpt-search-message-ids] [data-markdown-text-style]'
          : '.markdown';
        const renderedRoots = latest ? Array.from(latest.querySelectorAll(rendererSelector))
          .filter(belongsToResponse)
          .filter(candidate => !candidate.parentElement?.closest(rendererSelector))
          .filter(candidate => !candidate.closest('[data-streaming-response-status]'))
          .filter(visible) : [];
        const rendered = renderedRoots.at(-1);
        const text = renderedRoots.map(candidate => (candidate.innerText || candidate.textContent || '').trim())
          .filter(Boolean).join('\\n\\n');
        const actionSelector = modern ? 'button[aria-label="复制"]' : ${JSON.stringify(COMPLETION_ACTION_SELECTOR)};
        const actions = rendered ? Array.from(latest.querySelectorAll(actionSelector))
          .filter(visible).filter(belongsToResponse)
          .filter(candidate => !candidate.closest('pre, code')
            && !renderedRoots.some(answer => answer.contains(candidate))
            && (!modern || !candidate.closest('[data-chatgpt-search-message-ids]'))
            && Boolean(rendered.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING)) : [];
        const busy = modern && Array.from(latest.querySelectorAll('[aria-busy="true"]'))
          .filter(belongsToResponse).some(visible);
        const completionActionVisible = !busy && (modern ? actions.length === 1 : actions.length > 0);
        const stopVisible = Array.from(document.querySelectorAll('[data-testid="stop-button"]')).some((button) => {
          const style = getComputedStyle(button);
          const rect = button.getBoundingClientRect();
          return style.opacity !== '0' && style.display !== 'none'
            && style.visibility !== 'hidden'
            && rect.width > 0
            && rect.height > 0;
        });
        return { count: turns.length, text, stopVisible, completionActionVisible };
      })()`, true);
      const complete = outcome.count > beforeAssistantCount
        && outcome.text === SMOKE_EXPECTED
        && !outcome.stopVisible
        && outcome.completionActionVisible;
      if (!complete) {
        completionCandidate = null;
      } else if (completionCandidate?.text !== outcome.text) {
        completionCandidate = { text: outcome.text, since: Date.now() };
      } else if (Date.now() - completionCandidate.since >= SMOKE_COMPLETION_SETTLE_MS) {
        this.logger.info("smoke.completed", { responseChars: outcome.text.length });
        this.setState({ status: "ready", message: "Smoke test passed", authenticated: true });
        return { ok: true, effort: effortResult.effort, response: SMOKE_EXPECTED };
      }
      await sleep(500);
    }
    this.logger.error("smoke.timed_out");
    this.setState({ status: "error", message: "Smoke test timed out" });
    throw new Error("ChatGPT smoke test timed out before the expected answer appeared");
  }

  async pressTrustedBrowserKey(key) {
    try {
      await this.dispatchTrustedKey({
        debuggerClient: this.view.webContents.debugger,
        key,
      });
    } catch (error) {
      throw new Error(
        `ChatGPT trusted browser key failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async clickTrustedBrowserPoint(point) {
    try {
      await this.dispatchTrustedClick({
        debuggerClient: this.view.webContents.debugger,
        point,
      });
    } catch (error) {
      throw new Error(
        `ChatGPT trusted browser click failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async evaluateBrowserPage(expression) {
    const contents = this.view.webContents;
    try {
      return await this.evaluatePage({
        debuggerClient: contents.debugger,
        expression,
      });
    } catch (error) {
      throw new Error(
        `ChatGPT page inspection failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  pressBrowserKey(keyCode) {
    const contents = this.view.webContents;
    contents.sendInputEvent({ type: "keyDown", keyCode });
    contents.sendInputEvent({ type: "keyUp", keyCode });
  }

  pressBrowserShortcut(keyCode, modifiers) {
    const contents = this.view.webContents;
    contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  }

  async focusComposer() {
    return await this.view.webContents.executeJavaScript(`(() => {
      const composer = ${visibleElementScript(COMPOSER_SELECTOR)};
      if (!composer) return false;
      composer.focus({ preventScroll: true });
      return document.activeElement === composer || composer.contains(document.activeElement);
    })()`, true);
  }

  async assertRecoveryHomeDraftEmpty(contents = this.view?.webContents) {
    let text;
    let timer;
    try {
      // A renderer failure must not hold lifecycle exclusion indefinitely.
      // A late read is read-only and cannot resume the refused recovery.
      text = await Promise.race([
        this.readComposerText(contents),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Home draft inspection timed out")), 5_000);
        }),
      ]);
    } catch (cause) {
      const error = new Error("无法确认首页未发送内容，自动恢复已暂停，原页面保留", { cause });
      error.code = "BROWSER_HOME_DRAFT_UNKNOWN";
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (text === "") return;
    const present = typeof text === "string";
    const error = new Error(present
      ? "首页有未发送内容，自动恢复已暂停，请先处理草稿"
      : "无法确认首页未发送内容，自动恢复已暂停，原页面保留");
    error.code = present ? "BROWSER_HOME_DRAFT_PRESENT" : "BROWSER_HOME_DRAFT_UNKNOWN";
    throw error;
  }

  async readComposerText(contents = this.view.webContents) {
    return await contents.executeJavaScript(`(() => {
      const composer = ${visibleElementScript(COMPOSER_SELECTOR)};
      if (!composer) return null;
      const text = String('value' in composer ? composer.value : composer.innerText || composer.textContent || '')
        .replace(/\\r\\n/g, '\\n');
      return /^\\s*$/.test(text) ? '' : text;
    })()`, true);
  }

  async waitForComposerText(expected, timeoutMs = 10_000, pollMs = 50) {
    const deadline = Date.now() + timeoutMs;
    let actual = null;
    do {
      actual = await this.readComposerText();
      if (actual === expected) return;
      await sleep(pollMs);
    } while (Date.now() < deadline);
    throw new Error(
      `ChatGPT composer did not preserve the expected text`
      + ` (expectedChars=${expected.length}; actualChars=${typeof actual === "string" ? actual.length : "missing"})`,
    );
  }

  async clearFocusedComposer() {
    this.view.webContents.focus();
    this.pressBrowserShortcut("A", [process.platform === "darwin" ? "meta" : "control"]);
    this.pressBrowserKey("Backspace");
    await this.waitForComposerText("");
  }

  async readSmokeSendButton() {
    return await this.evaluateBrowserPage(`(() => {
      /* smoke-send-button-read */
      const button = ${smokeSendButtonScript()};
      if (!button) return { ready: false, reason: 'missing' };
      if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
        return { ready: false, reason: 'disabled' };
      }
      return { ready: true };
    })()`);
  }

  async waitForSmokeSendButton(timeoutMs = 10_000, pollMs = 100) {
    const deadline = Date.now() + timeoutMs;
    let state;
    do {
      state = await this.readSmokeSendButton();
      if (state.ready) return state;
      await sleep(pollMs);
    } while (Date.now() < deadline);
    throw new Error(
      `ChatGPT send button did not become available for the smoke test`
      + ` (state=${state?.reason || "unknown"})`,
    );
  }

  async focusSmokeSendButton() {
    return await this.evaluateBrowserPage(`(() => {
      /* smoke-send-button-focus */
      const button = ${smokeSendButtonScript()};
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
      button.focus({ preventScroll: true });
      return document.activeElement === button;
    })()`);
  }

  async readSmokeSubmissionState(beforeUserCount) {
    return await this.evaluateBrowserPage(`(() => {
      /* smoke-submission-read */
      const beforeUserCount = ${beforeUserCount};
      const userTurnCount = document.querySelectorAll(${JSON.stringify(USER_TURN_SELECTOR)}).length;
      const stopVisible = Array.from(document.querySelectorAll('[data-testid="stop-button"]')).some((button) => {
        const rect = button.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      return {
        accepted: userTurnCount > beforeUserCount,
        userTurnCount,
        stopVisible,
      };
    })()`);
  }

  async waitForSmokeSubmissionAccepted(
    beforeUserCount,
    timeoutMs = SMOKE_SUBMISSION_TIMEOUT_MS,
    pollMs = 100,
  ) {
    const deadline = Date.now() + timeoutMs;
    let state;
    do {
      state = await this.readSmokeSubmissionState(beforeUserCount);
      if (state.accepted) return state;
      await sleep(pollMs);
    } while (Date.now() < deadline);
    throw new Error(
      `ChatGPT did not accept the smoke-test message after activating the send button`
      + ` (userTurnsBefore=${beforeUserCount}; userTurnsNow=${state?.userTurnCount ?? "unknown"};`
      + ` stopVisible=${state?.stopVisible === true})`,
    );
  }

  async readEffortControl() {
    return this.evaluateBrowserPage(`(() => {
      /* effort-control-read */
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const visible = (element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const composer = ${visibleElementScript(COMPOSER_SELECTOR)};
      const form = composer?.closest('form');
      const controls = Array.from(form?.querySelectorAll(
        'button[aria-haspopup="menu"]'
      ) || []).filter(visible);
      const effortLabels = /^(?:instant|fast|medium|high|extra high|xhigh|pro|极速|快速|中|高|超高|专业)$/i;
      const reasoningIdentity = /reasoning (?:effort|level)|thinking (?:effort|level)|思考强度|推理强度/i;
      const evidence = controls.map(element => ({
        element,
        label: normalize(element.innerText || element.textContent),
        ariaLabel: normalize(element.getAttribute('aria-label')),
        ariaValueText: normalize(element.getAttribute('aria-valuetext')),
      }));
      const matched = evidence.filter(candidate => (
        effortLabels.test(candidate.label)
        || reasoningIdentity.test([candidate.label, candidate.ariaLabel, candidate.ariaValueText].join(' '))
      ));
      const control = matched.length === 1 ? matched[0].element : null;
      if (!control) {
        return {
          found: false,
          candidateCount: evidence.length,
          candidates: evidence.slice(0, 10).map(candidate => ({
            label: candidate.label,
            ariaLabel: candidate.ariaLabel,
          })),
          composer: Boolean(composer),
          form: Boolean(form),
          readyState: document.readyState,
          url: location.href,
        };
      }
      const rect = control.getBoundingClientRect();
      return {
        found: true,
        label: normalize(control.innerText || control.textContent),
        expanded: control.getAttribute('aria-expanded'),
        point: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
        composer: Boolean(composer),
        form: true,
        readyState: document.readyState,
        url: location.href,
      };
    })()`);
  }

  async waitForEffortControl(timeoutMs, pollMs) {
    const deadline = Date.now() + timeoutMs;
    let control;
    do {
      control = await this.readEffortControl();
      if (control.found) return control;
      await sleep(pollMs);
    } while (Date.now() < deadline);
    throw new Error(
      `ChatGPT effort control did not become ready`
      + ` (url=${control?.url || this.view.webContents.getURL()};`
      + ` document=${control?.readyState || "unknown"}; composer=${control?.composer ? "ready" : "missing"};`
      + ` composerForm=${control?.form ? "ready" : "missing"})`,
    );
  }

  async readEffortMenu(targetIndex) {
    return await this.evaluateBrowserPage(`(() => {
        /* effort-menu-read */
        const targetIndex = ${targetIndex};
        const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const visible = (element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const composer = ${visibleElementScript(COMPOSER_SELECTOR)};
        const effortLabels = /^(?:instant|fast|medium|high|extra high|xhigh|pro|极速|快速|中|高|超高|专业)$/i;
        const reasoningIdentity = /reasoning (?:effort|level)|thinking (?:effort|level)|思考强度|推理强度/i;
        const controls = Array.from(composer?.closest('form')?.querySelectorAll('button[aria-haspopup="menu"]') || [])
          .filter(visible);
        const matchedControls = controls.filter(element => {
          const signals = [
            normalize(element.innerText || element.textContent),
            normalize(element.getAttribute('aria-label')),
            normalize(element.getAttribute('aria-valuetext')),
          ];
          return effortLabels.test(signals[0]) || reasoningIdentity.test(signals.join(' '));
        });
        const control = matchedControls.length === 1 ? matchedControls[0] : null;
        const controlledId = control?.getAttribute('aria-controls');
        const controlled = controlledId ? document.getElementById(controlledId) : null;
        const roots = [
          ...(controlled ? [controlled] : []),
          ...Array.from(document.querySelectorAll(${JSON.stringify(EFFORT_MENU_SELECTOR)})),
          ...Array.from(document.querySelectorAll(${JSON.stringify(EFFORT_SLIDER_ROOT_SELECTOR)})),
        ];
        const candidates = [...new Set(roots)].filter(visible).map((menu) => ({
          menu,
          items: Array.from(menu.querySelectorAll('[role="menuitemradio"], [role="radio"]')).filter(visible),
        })).filter(candidate => {
          if (candidate.menu.querySelector('[data-model-reasoning-effort-slider]')) return true;
          if (reasoningIdentity.test(normalize(candidate.menu.innerText || candidate.menu.textContent))) return true;
          const labels = candidate.items.map(item => normalize(item.innerText || item.textContent));
          return labels.length > 0 && labels.every(label => effortLabels.test(label));
        }).filter(candidate => candidate.items.length > 0)
          .sort((left, right) => right.items.length - left.items.length);
        const candidate = candidates[0];
        const target = candidate?.items[targetIndex];
        const slider = [...new Set(roots.flatMap(root => (
          root.matches(${JSON.stringify(EFFORT_SLIDER_SELECTOR)})
            ? [root]
            : Array.from(root.querySelectorAll(${JSON.stringify(EFFORT_SLIDER_SELECTOR)}))
        )))].filter(visible).at(-1);
        const sliderControl = slider?.closest('[role="menuitem"]');
        // A visible slider owns selection even when it also renders radio markers.
        // Clicking those markers need not move the slider or update checked state.
        if (slider && sliderControl && visible(sliderControl)) {
          const parseIntegerAttribute = (raw) => {
            if (raw === null || !/^-?\\d+$/.test(raw)) return null;
            const parsed = Number(raw);
            return Number.isSafeInteger(parsed) ? parsed : null;
          };
          const min = parseIntegerAttribute(slider.getAttribute('aria-valuemin'));
          const max = parseIntegerAttribute(slider.getAttribute('aria-valuemax'));
          const value = parseIntegerAttribute(slider.getAttribute('aria-valuenow'));
          const optionCount = min === null || max === null ? 0 : max - min + 1;
          const sliderState = min !== null
            && max !== null
            && value !== null
            && Number.isSafeInteger(optionCount)
            && optionCount >= 1
            && optionCount <= ${EFFORT_SLIDER_MAX_OPTIONS}
            && value >= min
            && value <= max
            ? { min, max, value }
            : null;
          return {
            open: true,
            count: sliderState ? optionCount : 0,
            target: null,
            slider: sliderState,
          };
        }
        const ordinalDiagnostics = {};
        const ordinal = (${findOrdinalEffortControl.toString()})(${JSON.stringify(COMPOSER_SELECTOR)}, ordinalDiagnostics);
        if (ordinal) {
          return { open: true, count: ordinal.state.max + 1, target: null, slider: ordinal.state };
        }
        if (!candidate || !target) {
          return { open: Boolean(candidate), count: candidate?.items.length || 0, target: null, slider: null,
            ordinalReason: ordinalDiagnostics.reason };
        }
        const rect = target.getBoundingClientRect();
        return {
          open: true,
          count: candidate.items.length,
          target: {
            label: normalize(target.innerText || target.textContent),
            checked: target.getAttribute('aria-checked'),
            point: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
          },
          slider: null,
        };
      })()`);
  }

  async openEffortMenu(targetIndex, timeoutMs, pollMs, knownControl) {
    let control = knownControl?.found ? knownControl : await this.readEffortControl();
    if (!control.found) {
      throw new Error("ChatGPT effort control disappeared before its menu could open");
    }
    if (control.expanded !== "true") {
      // Re-resolve immediately before activation so the click is derived from the current
      // composer-owned semantic control, never from a stale or hard-coded viewport coordinate.
      control = await this.readEffortControl();
      if (!control.found || !control.point) {
        throw new Error("ChatGPT effort control disappeared before activation");
      }
      await this.clickTrustedBrowserPoint(control.point);
    }
    return await this.waitForEffortMenu(targetIndex, timeoutMs, pollMs);
  }

  async chooseEffortMenuItem(targetIndex, knownMenu) {
    const menu = knownMenu?.target ? knownMenu : await this.readEffortMenu(targetIndex);
    if (!menu.target?.point) {
      throw new Error(`ChatGPT effort item index ${targetIndex} disappeared before activation`);
    }
    await this.clickTrustedBrowserPoint(menu.target.point);
  }

  async focusEffortSlider() {
    return await this.evaluateBrowserPage(`(() => {
      /* effort-slider-focus */
      const visible = (element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const sliders = Array.from(document.querySelectorAll(${JSON.stringify(EFFORT_SLIDER_SELECTOR)}))
        .filter(visible);
      const control = sliders.at(-1)?.closest('[role="menuitem"]')
        || (${findOrdinalEffortControl.toString()})(${JSON.stringify(COMPOSER_SELECTOR)})?.control;
      if (!control || !visible(control)) return false;
      control.focus({ preventScroll: true });
      return document.activeElement === control;
    })()`);
  }

  async chooseEffortSlider(targetIndex, knownMenu, {
    timeoutMs = 12_000,
    pollMs = 100,
    maxKeyPresses = 8,
  } = {}) {
    const menu = knownMenu?.slider ? knownMenu : await this.readEffortMenu(targetIndex);
    const slider = menu.slider;
    const optionCount = slider ? slider.max - slider.min + 1 : 0;
    if (!slider
      || ![slider.min, slider.max, slider.value, optionCount].every(Number.isSafeInteger)
      || optionCount < 1
      || optionCount > EFFORT_SLIDER_MAX_OPTIONS
      || slider.value < slider.min
      || slider.value > slider.max) {
      throw new Error("ChatGPT effort slider did not expose a safe integer range and current value");
    }
    const targetValue = slider.min + targetIndex;
    if (targetIndex < 0 || targetValue > slider.max) {
      throw new Error(
        `ChatGPT effort slider does not expose item index ${targetIndex}`
        + ` (min=${slider.min}; max=${slider.max})`,
      );
    }
    if (slider.value === targetValue) return false;
    const deadline = Date.now() + timeoutMs;
    const observed = [slider.value];
    let current = menu;
    let keyPresses = 0;
    while (Date.now() < deadline && keyPresses < maxKeyPresses) {
      if (!current.slider) break;
      if (!await this.focusEffortSlider()) {
        throw new Error("ChatGPT effort slider could not receive focus");
      }
      const before = current.slider.value;
      const key = targetValue > before ? "ArrowRight" : "ArrowLeft";
      await this.pressTrustedBrowserKey(key);
      keyPresses += 1;
      const changeDeadline = Math.min(deadline, Date.now() + 2_000);
      do {
        current = await this.readEffortMenu(targetIndex);
        if (current.slider?.value !== before) break;
        await sleep(pollMs);
      } while (Date.now() < changeDeadline);
      if (!current.slider) break;
      observed.push(current.slider.value);
      if (current.slider.value === targetValue) return true;
    }
    throw new Error(
      `ChatGPT effort slider did not converge to requested index ${targetIndex}`
      + ` (target=${targetValue}; observed=${observed.join(" -> ")}; keyPresses=${keyPresses})`,
    );
  }

  async waitForEffortMenu(targetIndex, timeoutMs, pollMs) {
    const deadline = Date.now() + timeoutMs;
    let menu;
    do {
      menu = await this.readEffortMenu(targetIndex);
      if (menu.target || menu.slider) return menu;
      await sleep(pollMs);
    } while (Date.now() < deadline);
    throw new Error(
      `ChatGPT reasoning-effort selector did not expose the requested option ${targetIndex}`
        + ` (open=${menu?.open === true}; radioItems=${menu?.count || 0}; accessibleSlider=${Boolean(menu?.slider)}; ordinalReason=${menu?.ordinalReason || "not_evaluated"})`,
    );
  }

  async selectHighEffort({
    readyTimeoutMs = 70_000,
    optionTimeoutMs = 70_000,
    confirmTimeoutMs = 40_000,
    pollMs = 200,
  } = {}) {
    const targetIndex = 2;
    const control = await this.waitForEffortControl(readyTimeoutMs, pollMs);
    let menu = await this.readEffortMenu(targetIndex);
    if (!menu.target) {
      menu = menu.open || control.expanded === "true"
        ? await this.waitForEffortMenu(targetIndex, optionTimeoutMs, pollMs)
        : await this.openEffortMenu(targetIndex, optionTimeoutMs, pollMs, control);
    }
    if (menu.slider) {
      const changed = await this.chooseEffortSlider(targetIndex, menu);
      const deadline = Date.now() + confirmTimeoutMs;
      let confirmed = menu;
      do {
        confirmed = await this.readEffortMenu(targetIndex);
        if (confirmed.slider && confirmed.slider.value === confirmed.slider.min + targetIndex) {
          this.pressBrowserKey("Escape");
          return { effort: "High", changed };
        }
        await sleep(pollMs);
      } while (Date.now() < deadline);
      throw new Error(
        `ChatGPT did not confirm effort slider index ${targetIndex}`
        + ` (aria-valuenow=${JSON.stringify(confirmed?.slider?.value ?? null)})`,
      );
    }
    if (menu.target.checked !== "true" && menu.target.checked !== "false") {
      throw new Error(`ChatGPT effort item index ${targetIndex} has no semantic checked state`);
    }
    if (menu.target.checked === "true") {
      this.pressBrowserKey("Escape");
      return { effort: "High", changed: false };
    }
    await this.chooseEffortMenuItem(targetIndex, menu);

    const deadline = Date.now() + confirmTimeoutMs;
    let confirmed = menu;
    do {
      confirmed = await this.readEffortMenu(targetIndex);
      if (!confirmed.target) {
        const current = await this.readEffortControl();
        if (current.found) {
          confirmed = await this.openEffortMenu(
            targetIndex,
            Math.max(1, Math.min(5_000, deadline - Date.now())),
            pollMs,
            current,
          );
        }
      }
      if (confirmed.target?.checked === "true") {
        this.pressBrowserKey("Escape");
        return { effort: "High", changed: true };
      }
      if (confirmed.target && confirmed.target.checked !== "false") {
        throw new Error(`ChatGPT effort item index ${targetIndex} lost its semantic checked state`);
      }
      await sleep(pollMs);
    } while (Date.now() < deadline);
    throw new Error(
      `ChatGPT did not confirm effort item index ${targetIndex}`
      + ` (aria-checked=${JSON.stringify(confirmed?.target?.checked ?? null)})`,
    );
  }

  async assistantTurnCount() {
    return this.view.webContents.executeJavaScript(
      `document.querySelectorAll(${JSON.stringify(ASSISTANT_TURN_SELECTOR)}).length`,
      true,
    );
  }

  async userTurnCount() {
    return this.view.webContents.executeJavaScript(
      `document.querySelectorAll(${JSON.stringify(USER_TURN_SELECTOR)}).length`,
      true,
    );
  }

  async verifyConnector(appName) {
    return await this.withManualOperation("connector verification", () => this.runConnectorVerification(appName));
  }

  async runConnectorVerification(appName) {
    if (typeof appName !== "string" || !appName.trim() || appName.length > 80) {
      throw new Error("Connector name is invalid");
    }
    const connectorName = appName.trim();
    this.setState({ status: "testing", message: "Checking ChatGPT connector" });
    if (!isTemporaryChatUrl(this.view.webContents.getURL())) {
      await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
    }
    await this.waitForAuthenticated(60_000);
    const result = await this.verifyConnectorWithBrowserHelper({
      helper: this.helper,
      descriptorPath: this.descriptorPath,
      appName: connectorName,
      logger: this.logger,
    });
    this.logger.info("connector.verified", { appName: connectorName });
    this.setState({ status: "ready", message: "ChatGPT connector is available", authenticated: true });
    return result;
  }

  async inspectSession(detectPro = false) {
    return await this.withManualOperation("session inspection", () => detectPro
      ? this.withInteractiveHomeView(() => this.runSessionInspection(true))
      : this.runSessionInspection(false));
  }

  async withInteractiveHomeView(action) {
    if (browserViewVisible(this.visible, this.surfaceActive, this.boundsReady)) {
      return await action();
    }
    const originalBounds = { ...this.bounds };
    const [contentWidth, contentHeight] = this.boundsReady
      ? [originalBounds.width, originalBounds.height]
      : this.window.getContentSize();
    const interactiveBounds = this.boundsReady
      ? originalBounds
      : { x: 0, y: 0, width: contentWidth, height: contentHeight };
    const resize = () => this.view.webContents
      .executeJavaScript("window.dispatchEvent(new Event('resize'))", true)
      .catch(() => {});
    this.view.setBounds(interactiveBounds);
    this.view.setVisible(true);
    try {
      await resize();
      await sleep(50);
      return await action();
    } finally {
      this.view.setVisible(false);
      this.view.setBounds(originalBounds);
      this.syncViewVisibility();
      await resize();
    }
  }

  async runSessionInspection(detectPro = false) {
    if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") {
      throw new Error("Manual ChatGPT authentication must be confirmed before session inspection");
    }
    const initialUrl = this.view.webContents.getURL();
    const startedIdle = initialUrl === IDLE_BROWSER_URL;
    if (!isTemporaryChatUrl(initialUrl)) await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
    const contents = this.view.webContents;
    const readinessDeadline = Date.now() + 8_000;
    for (;;) {
      if (this.destroyed || this.view?.webContents !== contents || contents.isDestroyed?.()) {
        throw new Error("The embedded ChatGPT session is not available");
      }
      if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") {
        throw new Error("Manual ChatGPT authentication must be confirmed before session inspection");
      }
      const state = await this.probeAuthentication();
      // A settled probe must not outlive its view or manual-auth confirmation.
      if (this.destroyed || this.view?.webContents !== contents || contents.isDestroyed?.()) {
        throw new Error("The embedded ChatGPT session is not available");
      }
      if (this.manualAuthSafeMode && this.state.authState !== "AUTH_READY") {
        throw new Error("Manual ChatGPT authentication must be confirmed before session inspection");
      }
      if (state.status === "signed-out") {
        throw new Error("The embedded ChatGPT session is not authenticated");
      }
      // An awaited probe may settle after its readiness budget. Do not turn
      // late authentication evidence into successful recovery admission.
      if (Date.now() >= readinessDeadline) {
        throw new Error("The embedded ChatGPT session is not ready after 8 seconds");
      }
      if (state.authenticated) break;
      await sleep(200);
    }
    const url = this.view.webContents.getURL();
    const parsed = new URL(url);
    if (parsed.origin !== CHATGPT_ORIGIN || parsed.searchParams.get("temporary-chat") !== "true") {
      throw new Error(`The embedded browser is not on Temporary Chat (${url})`);
    }
    let proAvailable;
    if (detectPro) {
      const control = await this.waitForEffortControl(30_000, 200);
      let menu = await this.readEffortMenu(0);
      if (!menu.target && !menu.slider) {
        if (menu.open) {
          menu = await this.waitForEffortMenu(0, 70_000, 200);
        } else {
          let activationControl = control;
          if (control.expanded === "true") {
            this.pressBrowserKey("Escape");
            await sleep(200);
            activationControl = { ...control, expanded: "false" };
          }
          menu = await this.openEffortMenu(0, 70_000, 200, activationControl);
        }
      }
      proAvailable = menu.count >= 5;
      this.pressBrowserKey("Escape");
    }
    if (startedIdle) await this.returnToIdle();
    return { authenticated: true, temporary: true, url, ...(detectPro ? { proAvailable } : {}) };
  }

  async withManualOperation(name, action) {
    if (this.manualOperationFailure) throw this.manualOperationFailure;
    if (this.activeTraceId) {
      throw new Error(`ChatGPT browser is running Codex turn ${this.activeTraceId}`);
    }
    if (this.manualOperation) {
      throw new Error(`ChatGPT browser is already busy with ${this.manualOperation}`);
    }
    this.activateHomeSurface();
    this.manualOperation = name;
    let contents;
    try {
      contents = this.view?.webContents;
      if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(false);
    } catch (setupError) {
      this.manualOperationFailure = setupError;
      throw setupError;
    }
    let operationResult;
    let operationFailed = false;
    const errors = [];
    try {
      operationResult = await action();
    } catch (error) {
      operationFailed = true;
      errors.push(error);
      try {
        const message = error instanceof Error ? error.message : String(error);
        this.setState({ status: "error", message });
      } catch (reportError) {
        errors.push(reportError);
      }
    }
    let cleanupConfirmed = false;
    try {
      if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
      cleanupConfirmed = true;
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    if (cleanupConfirmed) this.manualOperation = null;
    if (errors.length > (operationFailed ? 1 : 0)) {
      const failure = new AggregateError(errors,
        cleanupConfirmed ? "Browser manual operation failure reporting failed" : "Browser manual operation cleanup is unconfirmed",
        { cause: errors[0] });
      failure.cleanupConfirmed = cleanupConfirmed;
      if (!operationFailed) failure.operationResult = operationResult;
      // Keep the original return/failures with the original host while its
      // cleanup is unconfirmed. A later call cannot replay the action.
      if (!cleanupConfirmed) this.manualOperationFailure = failure;
      throw failure;
    }
    if (operationFailed) throw errors[0];
    return operationResult;
  }

  assertDescriptorOwnership() {
    let current;
    try {
      current = JSON.parse(fs.readFileSync(this.descriptorPath, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (!current || current.pid !== process.pid
      || typeof this.surfaceId !== "string" || current.surfaceId !== this.surfaceId) {
      throw new Error("Existing browser descriptor ownership is unconfirmed; preserving the original record");
    }
  }

  removeDescriptor() {
    try {
      const current = JSON.parse(fs.readFileSync(this.descriptorPath, "utf8"));
      // Legacy callers pass true to revoke authentication, not to take ownership
      // of a different process/surface (including a reused process ID).
      if (current?.pid === process.pid && typeof this.surfaceId === "string"
        && current.surfaceId === this.surfaceId) fs.rmSync(this.descriptorPath, { force: true });
    } catch {}
  }

  writeDescriptor({ allowManualAuthProbe = false } = {}) {
    this.assertDescriptorOwnership();
    if (this.manualAuthSafeMode
      && this.state.authState !== "AUTH_READY"
      && allowManualAuthProbe !== true) {
      this.removeDescriptor(true);
      return false;
    }
    const descriptor = {
      version: 1,
      kind: "codex-web-gpt-launcher",
      pid: process.pid,
      endpoint: `http://127.0.0.1:${this.cdpPort}`,
      control: this.control,
      helper: this.helper,
      partition: "persist:codex-web-gpt-chatgpt",
      idleUrl: IDLE_BROWSER_URL,
      surfaceId: this.surfaceId,
      createdAt: new Date().toISOString(),
      manualAuthSafeMode: this.manualAuthSafeMode,
      authState: this.state.authState,
      readinessProbeOnly: allowManualAuthProbe === true,
      browserMode: "ELECTRON_EMBEDDED",
    };
    writePrivateFileAtomic(this.descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
    return true;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.windowVisibilityListener) {
      for (const event of ["show", "hide", "minimize", "restore"]) {
        this.window.removeListener(event, this.windowVisibilityListener);
      }
      this.windowVisibilityListener = null;
    }
    this.authReadinessAbortController?.abort();
    this.removeDescriptor();
    this.closeAuthView(this.authView, true);
    for (const tab of this.turnTabs.values()) {
      try { this.window.contentView.removeChildView(tab.view); } catch {}
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    }
    this.turnTabs.clear();
    const homeContents = this.view?.webContents;
    if (homeContents && !homeContents.isDestroyed()) homeContents.close();
  }
}

module.exports = {
  allowedAuthUrl,
  BrowserHost,
  CHATGPT_VIEWPORT_CSS,
  IDLE_BROWSER_URL,
  initializationNavigationWasSuperseded,
  isChatGptCloudflareChallengeResponse,
  isChatGptSubscriptionMetadataUrl,
  isTemporaryChatUrl,
  TEMPORARY_CHAT_URL,
};

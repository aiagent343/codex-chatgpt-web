const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  browserViewVisible,
  constrainBrowserBounds,
  navigateBrowser,
  readBrowserNavigationState,
} = require("../electron/browser-state.cjs");
const {
  allowedAuthUrl,
  BrowserHost,
  CHATGPT_VIEWPORT_CSS,
  isChatGptCloudflareChallengeResponse,
  isChatGptSubscriptionMetadataUrl,
  isTemporaryChatUrl,
  initializationNavigationWasSuperseded,
} = require("../electron/browser-host.cjs");

test("only a proven replacement navigation suppresses initial ERR_ABORTED noise", () => {
  const aborted = Object.assign(new Error("ERR_ABORTED (-3) loading 'about:blank'"), { code: "ERR_ABORTED" });
  assert.equal(initializationNavigationWasSuperseded(
    aborted,
    "about:blank#codex-web-gpt-browser-host",
    "https://chatgpt.com/?temporary-chat=true",
  ), true);
  assert.equal(initializationNavigationWasSuperseded(
    aborted,
    "about:blank#codex-web-gpt-browser-host",
    "about:blank#codex-web-gpt-browser-host",
  ), false);
  assert.equal(initializationNavigationWasSuperseded(
    aborted,
    "about:blank#codex-web-gpt-browser-host",
    "about:blank",
  ), false);
  assert.equal(initializationNavigationWasSuperseded(
    new Error("net::ERR_FAILED"),
    "about:blank#codex-web-gpt-browser-host",
    "https://chatgpt.com/?temporary-chat=true",
  ), false);
});

test("initial navigation rejection is cancelled after host destruction without touching the closed view", () => {
  let getUrlCalls = 0;
  let errors = 0;
  let stateChanges = 0;
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    destroyed: true,
    logger: { info() {}, error() { errors += 1; } },
    setState() { stateChanges += 1; },
  });
  const result = BrowserHost.prototype.handleInitializationNavigationFailure.call(
    fixture,
    new Error("ERR_ABORTED"),
    { isDestroyed: () => true, getURL: () => { getUrlCalls += 1; throw new Error("must not read"); } },
  );
  assert.equal(result, "cancelled");
  assert.equal(getUrlCalls, 0);
  assert.equal(errors, 0);
  assert.equal(stateChanges, 0);
});

test("initial navigation uses its captured contents when the home view is replaced", () => {
  let replacementReads = 0;
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    destroyed: false,
    view: { webContents: { getURL: () => { replacementReads += 1; return "https://wrong.example"; } } },
    logger: { info() {}, error() { assert.fail("destroyed captured navigation must not be an error"); } },
    setState() { assert.fail("destroyed captured navigation must not change state"); },
  });
  const captured = { isDestroyed: () => true, getURL: () => assert.fail("destroyed contents must not be read") };
  assert.equal(BrowserHost.prototype.handleInitializationNavigationFailure.call(fixture, new Error("ERR_ABORTED"), captured), "cancelled");
  assert.equal(replacementReads, 0);
});

test("initial navigation preserves superseded and genuine failure semantics", () => {
  const infos = [];
  const errors = [];
  const states = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    destroyed: false,
    logger: { info: (...args) => infos.push(args), error: (...args) => errors.push(args) },
    setState: value => states.push(value),
  });
  const aborted = Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED" });
  assert.equal(BrowserHost.prototype.handleInitializationNavigationFailure.call(fixture, aborted, {
    isDestroyed: () => false,
    getURL: () => "https://chatgpt.com/?temporary-chat=true",
  }), "superseded");
  assert.equal(infos.length, 1);
  assert.equal(errors.length, 0);
  assert.equal(states.length, 0);

  assert.equal(BrowserHost.prototype.handleInitializationNavigationFailure.call(fixture, new Error("net::ERR_FAILED"), {
    isDestroyed: () => false,
    getURL: () => "about:blank#codex-web-gpt-browser-host",
  }), "failed");
  assert.equal(errors.length, 1);
  assert.deepEqual(states, [{ status: "error", message: "Embedded browser failed to initialize" }]);
});

test("initial navigation read race cancels only when destruction becomes observable", () => {
  let destroyed = false;
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    destroyed: false,
    logger: { info() {}, error() { assert.fail("destruction race must not be logged as initialization failure"); } },
    setState() { assert.fail("destruction race must not change state"); },
  });
  const contents = {
    isDestroyed: () => destroyed,
    getURL: () => { destroyed = true; throw new Error("Object has been destroyed"); },
  };
  assert.equal(BrowserHost.prototype.handleInitializationNavigationFailure.call(fixture, new Error("ERR_ABORTED"), contents), "cancelled");
});

test("a pending initial navigation rejection settles after destroy without escaping its catch", async () => {
  let rejectNavigation;
  let destroyed = false;
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    destroyed: false,
    authReadinessAbortController: null,
    authView: null,
    turnTabs: new Map(),
    removeDescriptor() {},
    closeAuthView() {},
    logger: { info() {}, error() { assert.fail("destroyed initialization must not be logged as an error"); } },
    setState() { assert.fail("destroyed initialization must not change state"); },
    view: { webContents: {
      isDestroyed: () => destroyed,
      close: () => { destroyed = true; },
      getURL: () => assert.fail("destroyed initialization must not read URL"),
    } },
  });
  const navigation = new Promise((_resolve, reject) => { rejectNavigation = reject; });
  const caught = navigation.catch(error => BrowserHost.prototype.handleInitializationNavigationFailure.call(
    fixture,
    error,
    fixture.view.webContents,
  ));
  BrowserHost.prototype.destroy.call(fixture);
  rejectNavigation(new Error("Object has been destroyed"));
  assert.equal(await caught, "cancelled");
});

test("browser host destruction is idempotent and closes the home contents once", () => {
  let aborts = 0;
  let closes = 0;
  let descriptorRemovals = 0;
  let destroyed = false;
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    destroyed: false,
    authReadinessAbortController: { abort() { aborts += 1; } },
    authView: null,
    turnTabs: new Map(),
    removeDescriptor() { descriptorRemovals += 1; },
    closeAuthView() {},
    view: { webContents: {
      isDestroyed: () => destroyed,
      close: () => { closes += 1; destroyed = true; },
    } },
  });
  BrowserHost.prototype.destroy.call(fixture);
  BrowserHost.prototype.destroy.call(fixture);
  assert.equal(fixture.destroyed, true);
  assert.equal(aborts, 1);
  assert.equal(descriptorRemovals, 1);
  assert.equal(closes, 1);
});

test("only an explicit Cloudflare challenge on a ChatGPT backend response triggers recovery", () => {
  assert.equal(isChatGptCloudflareChallengeResponse({
    statusCode: 403,
    url: "https://chatgpt.com/backend-api/subscriptions",
    responseHeaders: {
      "Cf-Mitigated": ["challenge"],
      "Content-Type": ["text/html; charset=UTF-8"],
    },
  }), true);
  assert.equal(isChatGptCloudflareChallengeResponse({
    statusCode: 403,
    url: "https://chatgpt.com/backend-api/subscriptions",
    responseHeaders: { "Content-Type": ["application/json"] },
  }), false);
  assert.equal(isChatGptCloudflareChallengeResponse({
    statusCode: 403,
    url: "https://example.com/backend-api/subscriptions",
    responseHeaders: { "cf-mitigated": ["challenge"] },
  }), false);
});

test("subscription metadata failures are classified as non-fatal during manual auth", () => {
  assert.equal(isChatGptSubscriptionMetadataUrl("https://chatgpt.com/backend-api/subscriptions"), true);
  assert.equal(isChatGptSubscriptionMetadataUrl("https://chatgpt.com/backend-api/checkout_pricing_config"), true);
  assert.equal(isChatGptSubscriptionMetadataUrl("https://chatgpt.com/backend-api/accounts/check"), true);
  assert.equal(isChatGptSubscriptionMetadataUrl("https://chatgpt.com/backend-api/conversation"), false);

  const calls = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true,
    authReadinessAbortController: null,
    view: {
      webContents: {
        id: 42,
        isDestroyed: () => false,
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
      },
    },
    logger: { warn: (event, detail) => calls.push([event, detail]) },
  });

  assert.equal(BrowserHost.prototype.handleChatGptBackendResponse.call(fixture, {
    statusCode: 403,
    url: "https://chatgpt.com/backend-api/subscriptions",
    webContentsId: 42,
    responseHeaders: { "cf-mitigated": ["challenge"] },
  }), true);
  assert.deepEqual(calls, [["browser.subscription_metadata_transient", {
    classification: "SUBSCRIPTION_METADATA_TRANSIENT",
    url: "https://chatgpt.com/backend-api/subscriptions",
    statusCode: 403,
    nonFatal: true,
  }]]);
});

test("manual-auth backend challenge signals are deferred until the explicit readiness attach", () => {
  const calls = [];
  let state = { authState: "MANUAL_AUTH_REQUIRED", authenticated: false };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true,
    authReadinessAbortController: null,
    state,
    view: {
      webContents: {
        id: 42,
        isDestroyed: () => false,
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
      },
    },
    logger: { warn: (event, detail) => calls.push([event, detail]) },
    setState(patch) {
      state = { ...state, ...patch };
      this.state = state;
    },
  });

  assert.equal(BrowserHost.prototype.handleChatGptBackendResponse.call(fixture, {
    statusCode: 403,
    url: "https://chatgpt.com/backend-api/settings/is_adult",
    webContentsId: 42,
    responseHeaders: { "cf-mitigated": ["challenge"] },
  }), true);
  assert.equal(state.authState, "MANUAL_AUTH_REQUIRED");
  assert.equal(calls[0][0], "browser.manual_auth_challenge_signal_deferred");
  assert.equal(calls[0][1].retryCount, 0);
});

test("the idle home browser performs one bounded reload for a Cloudflare challenge burst", async () => {
  const calls = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map(),
    manualOperation: null,
    cloudflareChallengeRecovery: null,
    cloudflareChallengeRecoveryArmed: true,
    cloudflareChallengeRecoveryDelayMs: 0,
    cloudflareChallengeRecoverySettleMs: 0,
    view: {
      webContents: {
        id: 42,
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        isDestroyed: () => false,
        loadURL: async (url) => calls.push(["loadURL", url]),
      },
    },
    logger: {
      info: (event, detail) => calls.push(["info", event, detail]),
      warn: (event, detail) => calls.push(["warn", event, detail]),
      error: (event, detail) => calls.push(["error", event, detail]),
    },
    setState: (patch) => calls.push(["setState", patch]),
    probeAuthentication: async () => calls.push(["probeAuthentication"]),
  });
  const challenge = {
    statusCode: 403,
    url: "https://chatgpt.com/backend-api/subscriptions",
    webContentsId: 42,
    responseHeaders: { "cf-mitigated": ["challenge"] },
  };

  assert.equal(BrowserHost.prototype.handleChatGptBackendResponse.call(fixture, challenge), true);
  assert.equal(BrowserHost.prototype.handleChatGptBackendResponse.call(fixture, challenge), true);
  await fixture.cloudflareChallengeRecovery;

  assert.deepEqual(calls.filter(([name]) => name === "loadURL"), [
    ["loadURL", "https://chatgpt.com/?temporary-chat=true"],
  ]);
  assert.equal(fixture.cloudflareChallengeRecoveryArmed, false);

  BrowserHost.prototype.handleChatGptBackendResponse.call(fixture, {
    statusCode: 200,
    url: "https://chatgpt.com/backend-api/subscriptions",
    webContentsId: 42,
    responseHeaders: { "content-type": ["application/json"] },
  });
  assert.equal(fixture.cloudflareChallengeRecoveryArmed, true);
});

test("manual-auth safe mode records a challenge without reloading or retrying", () => {
  const calls = [];
  let state = { authState: "MANUAL_AUTH_IN_PROGRESS", authenticated: false };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true,
    state,
    turnTabs: new Map(),
    manualOperation: null,
    postAuthAttachCount: 0,
    turnAdmissionReadyAt: 1,
    turnAdmissionReadiness: null,
    cloudflareChallengeRecoveryArmed: true,
    authReadinessAbortController: { abort: () => calls.push(["abort"]) },
    descriptorPath: path.join(process.cwd(), "missing-manual-auth-descriptor.json"),
    view: {
      webContents: {
        id: 42,
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        isDestroyed: () => false,
        loadURL: async (url) => calls.push(["loadURL", url]),
      },
    },
    logger: { warn: (event, detail) => calls.push(["warn", event, detail]) },
    setState(patch) {
      state = { ...state, ...patch };
      this.state = state;
      calls.push(["setState", patch]);
    },
  });

  assert.equal(BrowserHost.prototype.handleChatGptBackendResponse.call(fixture, {
    statusCode: 403,
    url: "https://chatgpt.com/backend-api/settings/is_adult",
    webContentsId: 42,
    responseHeaders: { "cf-mitigated": ["challenge"] },
  }), true);

  assert.equal(calls.some(([name]) => name === "loadURL"), false);
  assert.equal(state.authState, "AUTH_CHALLENGE_REQUIRED");
  assert.equal(state.authenticated, false);
  assert.equal(calls.filter(([name]) => name === "abort").length, 1);
  const diagnostic = calls.find(([, event]) => event === "browser.manual_auth_challenge_required");
  assert.equal(diagnostic[2].classification, "AUTOMATION_TRIGGERED_SECURITY_CHALLENGE");
  assert.equal(diagnostic[2].retryCount, 0);
});

test("a detected manual-auth challenge prevents automatic startup probes or navigation", async () => {
  const calls = [];
  let state = { authenticated: false, authState: "AUTH_CHALLENGE_REQUIRED" };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true,
    turnTabs: new Map(),
    state,
    snapshot: () => state,
    logger: { info: (event, detail) => calls.push([event, detail]) },
    setState(patch) {
      state = { ...state, ...patch };
      this.state = state;
    },
    view: { webContents: { loadURL: () => calls.push(["loadURL"]), executeJavaScript: () => calls.push(["domProbe"]) } },
    verifyManualAuthReadinessWithBrowserHelper: () => calls.push(["worker"]),
  });

  const result = await BrowserHost.prototype.refreshAuthentication.call(fixture);

  assert.equal(calls.some(([name]) => ["loadURL", "domProbe", "worker"].includes(name)), false);
  assert.equal(result.authState, "AUTH_CHALLENGE_REQUIRED");
  assert.equal(calls.length, 0);
});

test("manual-auth confirmation performs one bounded readiness attach and never submits a message", async () => {
  const calls = [];
  let state = { authenticated: false, authState: "MANUAL_AUTH_IN_PROGRESS" };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true,
    state,
    turnTabs: new Map(),
    manualOperation: null,
    authReadinessAbortController: null,
    postAuthAttachCount: 0,
    helper: { executable: "/runtime/electron", script: "/runtime/browser-helper.cjs" },
    descriptorPath: "/runtime/launcher-browser.json",
    logger: {
      info: (event, detail) => calls.push(["info", event, detail]),
      warn: (event, detail) => calls.push(["warn", event, detail]),
    },
    view: {
      webContents: {
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        getTitle: () => "ChatGPT",
        isLoading: () => false,
      },
    },
    markOwnedSurface: async () => calls.push(["mark"]),
    writeDescriptor: (options) => calls.push(["descriptor", options]),
    removeDescriptor: () => calls.push(["descriptor-removed"]),
    verifyManualAuthReadinessWithBrowserHelper: async (options) => {
      calls.push(["attach", options.timeoutMs]);
      return {
        authenticated: true,
        composerReady: true,
        modelSelectorReady: true,
        url: "https://chatgpt.com/?temporary-chat=true",
      };
    },
    setState(patch) {
      state = { ...state, ...patch };
      this.state = state;
      calls.push(["setState", patch]);
    },
    snapshot: () => state,
  });

  const result = await BrowserHost.prototype.confirmManualAuthentication.call(fixture, "Codex Native");
  const second = await BrowserHost.prototype.confirmManualAuthentication.call(fixture, "Codex Native");

  assert.equal(result.authState, "AUTH_READY");
  assert.equal(second.authState, "AUTH_READY");
  assert.deepEqual(calls.filter(([name]) => name === "attach"), [["attach", 8_000]]);
  assert.deepEqual(calls.filter(([name]) => name === "setState").map(([, patch]) => patch.authState), [
    "AUTH_CONFIRMING",
    "AUTH_READINESS_CHECK",
    "AUTH_READY",
  ]);
  assert.equal(calls.some(([name]) => /submit|message|mission/i.test(name)), false);
  const completed = calls.find(([, event]) => event === "browser.manual_auth_readiness_attach_completed");
  assert.equal(completed[2].messageSubmitted, false);
  assert.equal(completed[2].conversationCreated, false);
});

test("subscription metadata failure remains non-fatal after the bounded readiness attach", async () => {
  const calls = [];
  let state = { authenticated: false, authState: "MANUAL_AUTH_REQUIRED" };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true,
    state,
    turnTabs: new Map(),
    manualOperation: null,
    authReadinessAbortController: null,
    postAuthAttachCount: 0,
    helper: { executable: "/runtime/electron", script: "/runtime/browser-helper.cjs" },
    descriptorPath: "/runtime/launcher-browser.json",
    logger: {
      info: (event, detail) => calls.push(["info", event, detail]),
      warn: (event, detail) => calls.push(["warn", event, detail]),
    },
    view: {
      webContents: {
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        getTitle: () => "ChatGPT",
        isLoading: () => false,
      },
    },
    markOwnedSurface: async () => {},
    writeDescriptor: () => {},
    removeDescriptor: () => {},
    verifyManualAuthReadinessWithBrowserHelper: async () => ({
      authenticated: true,
      composerReady: true,
      modelSelectorReady: true,
      subscriptionMetadataTransient: true,
      url: "https://chatgpt.com/?temporary-chat=true",
    }),
    setState(patch) {
      state = { ...state, ...patch };
      this.state = state;
    },
    snapshot: () => state,
  });

  const result = await BrowserHost.prototype.confirmManualAuthentication.call(fixture, "智罗盘AI");

  assert.equal(result.authState, "AUTH_READY");
  assert.equal(result.authenticated, true);
  const diagnostic = calls.find(([, event]) => event === "browser.subscription_metadata_transient");
  assert.equal(diagnostic[2].classification, "SUBSCRIPTION_METADATA_TRANSIENT");
  assert.equal(diagnostic[2].nonFatal, true);
  assert.equal(fixture.postAuthAttachCount, 1);
});

function createContents() {
  const calls = [];
  const history = {
    canGoBack: () => true,
    canGoForward: () => false,
    goBack: () => calls.push("back"),
    goForward: () => calls.push("forward"),
  };
  const webContents = {
    navigationHistory: history,
    getURL: () => "https://chatgpt.com/?temporary-chat=true",
    getTitle: () => "ChatGPT",
    isDestroyed: () => false,
    isLoading: () => false,
    focus: () => calls.push("focus"),
    reload: () => calls.push("reload"),
  };
  return { calls, webContents };
}

test("browser surface visibility requires both requested and active state", () => {
  assert.equal(browserViewVisible(false, false, false), false);
  assert.equal(browserViewVisible(true, false, true), false);
  assert.equal(browserViewVisible(false, true, true), false);
  assert.equal(browserViewVisible(true, true, false), false);
  assert.equal(browserViewVisible(true, true, true), true);
});

test("smoke preserves an already-hydrated Temporary Chat page", () => {
  assert.equal(isTemporaryChatUrl("https://chatgpt.com/?temporary-chat=true"), true);
  assert.equal(isTemporaryChatUrl("https://chatgpt.com/?temporary-chat=false"), false);
  assert.equal(isTemporaryChatUrl("https://chatgpt.com/c/abc?temporary-chat=true"), false);
  assert.equal(isTemporaryChatUrl("not a url"), false);
});

test("session inspection navigates an authenticated ordinary chat surface to Temporary Chat", async () => {
  let currentUrl = "https://chatgpt.com/";
  const navigations = [];
  const fixture = {
    view: {
      webContents: {
        getURL: () => currentUrl,
        loadURL: async (url) => {
          navigations.push(url);
          currentUrl = url;
        },
      },
    },
    probeAuthentication: async () => ({ authenticated: true }),
  };

  const inspected = await BrowserHost.prototype.runSessionInspection.call(fixture, false);

  assert.deepEqual(navigations, ["https://chatgpt.com/?temporary-chat=true"]);
  assert.deepEqual(inspected, {
    authenticated: true,
    temporary: true,
    url: "https://chatgpt.com/?temporary-chat=true",
  });
});

test("browser surface reactivation preserves its last measured bounds", () => {
  const visibility = [];
  const fixture = {
    surfaceActive: true,
    boundsReady: true,
    syncViewVisibility() {
      visibility.push({ active: this.surfaceActive, boundsReady: this.boundsReady });
    },
    setState() {},
    snapshot() {
      return { surfaceActive: this.surfaceActive, boundsReady: this.boundsReady };
    },
  };

  BrowserHost.prototype.setSurfaceActive.call(fixture, false);
  BrowserHost.prototype.setSurfaceActive.call(fixture, true);

  assert.deepEqual(visibility, [
    { active: false, boundsReady: true },
    { active: true, boundsReady: true },
  ]);
  assert.equal(fixture.boundsReady, true);
});

test("manual browser operations wait for the first measured surface", async () => {
  let readinessReads = 0;
  const fixture = {
    surfaceActive: true,
    get boundsReady() {
      readinessReads += 1;
      return readinessReads >= 3;
    },
  };

  await BrowserHost.prototype.waitForSurfaceReady.call(fixture, 100, 1);

  assert.equal(readinessReads, 3);
});

test("manual browser operations fail closed without measured surface bounds", async () => {
  await assert.rejects(
    BrowserHost.prototype.waitForSurfaceReady.call(
      { surfaceActive: true, boundsReady: false },
      2,
      1,
    ),
    /did not receive measured bounds/,
  );
});

test("browser bounds are clipped to the launcher content area", () => {
  assert.deepEqual(
    constrainBrowserBounds({ x: 260, y: 78, width: 1000, height: 900 }, { width: 1200, height: 800 }),
    { x: 260, y: 78, width: 940, height: 722 },
  );
  assert.deepEqual(
    constrainBrowserBounds({ x: -20, y: -10, width: 0, height: 0 }, { width: 1200, height: 800 }),
    { x: 0, y: 0, width: 1, height: 1 },
  );
});

test("authentication windows stay in the owned browser surface", () => {
  assert.equal(allowedAuthUrl("https://accounts.google.com/o/oauth2/v2/auth"), true);
  assert.equal(allowedAuthUrl("https://chatgpt.com/auth/login"), true);
  assert.equal(allowedAuthUrl("https://example.com/login"), false);
  const source = require("node:fs").readFileSync(require.resolve("../electron/browser-host.cjs"), "utf8");
  assert.match(source, /createWindow:\s*\(options\)\s*=>\s*this\.createAuthView\(options\)/);
  assert.doesNotMatch(source, /overrideBrowserWindowOptions/);
});

test("concurrent login requests share one authentication operation", async () => {
  let resolveLogin;
  let waits = 0;
  const fixture = {
    state: { authenticated: false },
    loginOperation: null,
    show() {},
    snapshot() { return { authenticated: false }; },
    logger: { info() {} },
    view: { webContents: { getURL: () => "https://chatgpt.com/", loadURL: async () => {} } },
    probeAuthentication: async () => {},
    waitForAuthenticated: async () => {
      waits += 1;
      return await new Promise((resolve) => { resolveLogin = resolve; });
    },
    activateHomeSurface() {},
    withManualOperation: async (_name, action) => await action(),
  };
  const first = BrowserHost.prototype.openLogin.call(fixture);
  const second = BrowserHost.prototype.openLogin.call(fixture);
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(waits, 1);
  resolveLogin({ authenticated: true });
  assert.deepEqual(await first, { authenticated: true });
});

test("logout clears only the owned ChatGPT session and returns to the sign-in surface", async () => {
  const calls = [];
  let currentUrl = "https://chatgpt.com/?temporary-chat=true";
  const authView = { webContents: { isDestroyed: () => false } };
  const fixture = {
    authView,
    state: { authenticated: true, status: "ready" },
    view: {
      webContents: {
        getURL: () => currentUrl,
        loadURL: async (url) => {
          calls.push(["loadURL", url]);
          currentUrl = url;
        },
        session: {
          clearStorageData: async () => calls.push(["clearStorageData"]),
        },
      },
    },
    closeAuthView(view, closeContents, refreshMain) {
      calls.push(["closeAuthView", view, closeContents, refreshMain]);
      this.authView = null;
    },
    setState(patch) {
      this.state = { ...this.state, ...patch };
      calls.push(["setState", patch]);
    },
    probeAuthentication: async function () {
      this.state = { ...this.state, authenticated: false, status: "signed-out" };
      calls.push(["probeAuthentication"]);
      return this.snapshot();
    },
    activateHomeSurface() { calls.push(["activateHomeSurface"]); },
    show() { calls.push(["show"]); },
    snapshot() { return { ...this.state, url: currentUrl }; },
    logger: { info(event) { calls.push(["log", event]); } },
    withManualOperation: async (name, action) => {
      calls.push(["manualOperation", name]);
      return await action();
    },
  };

  const result = await BrowserHost.prototype.logout.call(fixture);

  assert.equal(result.authenticated, false);
  assert.equal(result.status, "signed-out");
  assert.deepEqual(calls[0], ["manualOperation", "ChatGPT logout"]);
  assert.deepEqual(calls[1], ["closeAuthView", authView, true, false]);
  assert.deepEqual(calls[2], ["clearStorageData"]);
  assert.deepEqual(calls[4], ["loadURL", "https://chatgpt.com/?temporary-chat=true"]);
  assert.ok(calls.some(([name]) => name === "activateHomeSurface"));
  assert.ok(calls.some(([name]) => name === "show"));
});

test("OAuth completion is confirmed on the primary Temporary Chat surface before login succeeds", async () => {
  let primaryReady = false;
  const stateUpdates = [];
  const completedAuthView = {
    webContents: {
      isDestroyed: () => false,
      executeJavaScript: async () => ({ composer: true, readyState: "complete" }),
    },
  };
  const fixture = {
    activeTraceId: null,
    manualOperation: "ChatGPT login",
    authView: completedAuthView,
    state: { authenticated: false },
    logger: { info() {} },
    view: {
      webContents: {
        getURL: () => primaryReady
          ? "https://chatgpt.com/?temporary-chat=true"
          : "https://chatgpt.com/auth/login",
        isDestroyed: () => false,
        executeJavaScript: async () => ({
          composer: primaryReady,
          readyState: "complete",
        }),
        loadURL: async (url) => {
          assert.equal(url, "https://chatgpt.com/?temporary-chat=true");
          primaryReady = true;
        },
      },
    },
    closeAuthView(view, closeContents, refreshMain) {
      assert.equal(view, completedAuthView);
      assert.equal(closeContents, true);
      assert.equal(refreshMain, false);
      this.authView = null;
    },
    setState(patch) {
      this.state = { ...this.state, ...patch };
      stateUpdates.push(patch);
    },
    snapshot() {
      return this.state;
    },
  };

  const result = await BrowserHost.prototype.probeAuthentication.call(fixture);

  assert.equal(result.authenticated, true);
  assert.equal(fixture.authView, null);
  assert.equal(stateUpdates.at(-1).url, "https://chatgpt.com/?temporary-chat=true");
});

test("an authenticated primary surface closes a stale auth popup before browser automation", async () => {
  const staleAuthView = {
    webContents: {
      isDestroyed: () => false,
      executeJavaScript: async () => ({ composer: false, readyState: "complete" }),
    },
  };
  const closed = [];
  const fixture = {
    activeTraceId: null,
    manualOperation: "connector verification",
    authView: staleAuthView,
    state: { authenticated: true },
    logger: { info() {} },
    view: {
      webContents: {
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        isDestroyed: () => false,
        executeJavaScript: async () => ({ composer: true, readyState: "complete" }),
      },
    },
    closeAuthView(view, closeContents, refreshMain) {
      closed.push([view, closeContents, refreshMain]);
      this.authView = null;
    },
    setState(patch) { this.state = { ...this.state, ...patch }; },
    snapshot() { return this.state; },
  };

  const result = await BrowserHost.prototype.probeAuthentication.call(fixture);

  assert.equal(result.authenticated, true);
  assert.equal(fixture.authView, null);
  assert.deepEqual(closed, [[staleAuthView, true, false]]);
});

test("an anonymous Temporary Chat composer with account-entry controls remains signed out", async () => {
  const fixture = {
    activeTraceId: null,
    manualOperation: null,
    authView: null,
    state: { authenticated: true },
    logger: { info() {} },
    view: {
      webContents: {
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        isDestroyed: () => false,
        executeJavaScript: async () => ({
          composer: true,
          accountEntry: true,
          readyState: "complete",
        }),
      },
    },
    setState(patch) { this.state = { ...this.state, ...patch }; },
    snapshot() { return this.state; },
  };

  const result = await BrowserHost.prototype.probeAuthentication.call(fixture);

  assert.equal(result.authenticated, false);
  assert.equal(result.status, "signed-out");
  assert.equal(result.message, "Sign in to ChatGPT");
});

test("browser chrome navigation delegates to WebContents navigation history", () => {
  const { calls, webContents } = createContents();
  navigateBrowser(webContents, "back");
  navigateBrowser(webContents, "forward");
  navigateBrowser(webContents, "reload");

  assert.deepEqual(calls, ["back", "reload"]);
  assert.throws(() => navigateBrowser(webContents, "unknown"), /Unknown browser navigation action/);
});

test("browser chrome state is read from the owned WebContents", () => {
  const { webContents } = createContents();
  const state = readBrowserNavigationState(webContents, {
    title: "Fallback",
    url: "about:blank",
    loading: true,
    canGoBack: false,
    canGoForward: true,
  });
  assert.deepEqual(state, {
    title: "ChatGPT",
    url: "https://chatgpt.com/?temporary-chat=true",
    loading: false,
    canGoBack: true,
    canGoForward: false,
  });
});

test("embedded ChatGPT is constrained to the owned horizontal viewport", () => {
  assert.match(CHATGPT_VIEWPORT_CSS, /max-width:\s*100% !important/);
  assert.match(CHATGPT_VIEWPORT_CSS, /overflow-x:\s*hidden !important/);
  assert.match(CHATGPT_VIEWPORT_CSS, /overscroll-behavior-x:\s*none !important/);
});

test("smoke effort selection uses trusted input and semantic checked state", async () => {
  const source = require("node:fs").readFileSync(require.resolve("../electron/browser-host.cjs"), "utf8");
  const cdpSource = require("node:fs").readFileSync(require.resolve("../electron/cdp-input.cjs"), "utf8");
  assert.match(source, /aria-controls/);
  assert.match(source, /\[role="menu"\]:has\(\[role="menuitemradio"\]\)/);
  assert.match(source, /\[role="group"\]:has\(\[role="menuitemradio"\]\)/);
  assert.match(source, /\[role="menuitemradio"\]/);
  assert.match(cdpSource, /Input\.dispatchKeyEvent/);
  assert.match(cdpSource, /Input\.dispatchMouseEvent/);
  assert.match(cdpSource, /debuggerClient/);
  assert.doesNotMatch(source, /:popover-open/);
  assert.doesNotMatch(source, /data-radix-collection-item/);

  let controlReads = 0;
  let menuReads = 0;
  const trustedClicks = [];
  const trustedKeys = [];
  const inputEvents = [];
  const fixture = {
    pressBrowserKey: BrowserHost.prototype.pressBrowserKey,
    pressTrustedBrowserKey: BrowserHost.prototype.pressTrustedBrowserKey,
    clickTrustedBrowserPoint: BrowserHost.prototype.clickTrustedBrowserPoint,
    readEffortControl: BrowserHost.prototype.readEffortControl,
    readEffortMenu: BrowserHost.prototype.readEffortMenu,
    waitForEffortControl: BrowserHost.prototype.waitForEffortControl,
    waitForEffortMenu: BrowserHost.prototype.waitForEffortMenu,
    openEffortMenu: BrowserHost.prototype.openEffortMenu,
    chooseEffortMenuItem: BrowserHost.prototype.chooseEffortMenuItem,
    dispatchTrustedClick: async (input) => trustedClicks.push(input),
    dispatchTrustedKey: async (input) => trustedKeys.push(input),
    evaluatePage: async ({ expression }) => {
      if (expression.includes("effort-control-read")) {
        controlReads += 1;
        if (controlReads === 1) {
          return {
            found: false,
            composer: true,
            readyState: "complete",
            url: "https://chatgpt.com/?temporary-chat=true",
          };
        }
        return {
          found: true,
          label: "Instant",
          point: { x: 120, y: 80 },
          composer: true,
          readyState: "complete",
          url: "https://chatgpt.com/?temporary-chat=true",
        };
      }
      if (expression.includes("effort-menu-read")) {
        menuReads += 1;
        if ([1, 3].includes(menuReads)) {
          return { open: false, count: 0, target: null };
        }
        return {
          open: true,
          count: 5,
          target: {
            label: "Instant 5.5",
            checked: menuReads >= 4 ? "true" : "false",
            point: { x: 160, y: 140 },
          },
        };
      }
      throw new Error("Unexpected browser script");
    },
    evaluateBrowserPage: BrowserHost.prototype.evaluateBrowserPage,
    view: {
      webContents: {
        debugger: {},
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        sendInputEvent: (event) => inputEvents.push(event),
      },
    },
  };

  const result = await BrowserHost.prototype.selectHighEffort.call(fixture, {
    readyTimeoutMs: 100,
    optionTimeoutMs: 100,
    confirmTimeoutMs: 100,
    pollMs: 1,
  });

  assert.deepEqual(result, { effort: "High", changed: true });
  assert.equal(controlReads, 5);
  assert.equal(menuReads, 4);
  assert.deepEqual(trustedClicks, [
    { debuggerClient: {}, point: { x: 120, y: 80 } },
    { debuggerClient: {}, point: { x: 160, y: 140 } },
    { debuggerClient: {}, point: { x: 120, y: 80 } },
  ]);
  assert.deepEqual(trustedKeys, []);
  assert.deepEqual(inputEvents, [
    { type: "keyDown", keyCode: "Escape" },
    { type: "keyUp", keyCode: "Escape" },
  ]);
});

test("effort selection waits for an already-open menu to hydrate instead of closing it", async () => {
  let activations = 0;
  let menuReads = 0;
  const inputEvents = [];
  const fixture = {
    pressBrowserKey: BrowserHost.prototype.pressBrowserKey,
    waitForEffortControl: async () => ({ found: true, expanded: "true" }),
    readEffortMenu: async () => {
      menuReads += 1;
      return menuReads === 1
        ? { open: false, count: 0, target: null }
        : {
            open: true,
            count: 5,
            target: { label: "Высокий", checked: "true" },
          };
    },
    waitForEffortMenu: BrowserHost.prototype.waitForEffortMenu,
    openEffortMenu: async () => {
      activations += 1;
      throw new Error("must not toggle an already-open menu");
    },
    view: {
      webContents: {
        sendInputEvent: event => inputEvents.push(event),
      },
    },
  };

  const result = await BrowserHost.prototype.selectHighEffort.call(fixture, {
    readyTimeoutMs: 100,
    optionTimeoutMs: 100,
    confirmTimeoutMs: 100,
    pollMs: 1,
  });

  assert.deepEqual(result, { effort: "High", changed: false });
  assert.equal(activations, 0);
  assert.equal(menuReads, 2);
  assert.deepEqual(inputEvents, [
    { type: "keyDown", keyCode: "Escape" },
    { type: "keyUp", keyCode: "Escape" },
  ]);
});

test("smoke submission focuses the send button before trusted Enter and waits for an accepted user turn", async () => {
  const keys = [];
  let sendReads = 0;
  let submissionReads = 0;
  const fixture = {
    readSmokeSendButton: BrowserHost.prototype.readSmokeSendButton,
    readSmokeSubmissionState: BrowserHost.prototype.readSmokeSubmissionState,
    evaluateBrowserPage: BrowserHost.prototype.evaluateBrowserPage,
    evaluatePage: async ({ expression }) => {
      if (expression.includes("smoke-send-button-read")) {
        sendReads += 1;
        return sendReads < 3
          ? { ready: false, reason: "disabled" }
          : { ready: true, point: { x: 300, y: 220 } };
      }
      if (expression.includes("smoke-send-button-focus")) return true;
      assert.match(expression, /smoke-submission-read/);
      submissionReads += 1;
      return {
        accepted: submissionReads >= 2,
        userTurnCount: submissionReads >= 2 ? 1 : 0,
        stopVisible: false,
      };
    },
    view: { webContents: { debugger: {} } },
  };

  await BrowserHost.prototype.waitForSmokeSendButton.call(fixture, 100, 1);
  assert.equal(await BrowserHost.prototype.focusSmokeSendButton.call(fixture), true);
  await BrowserHost.prototype.pressTrustedBrowserKey.call({
    view: fixture.view,
    dispatchTrustedKey: async input => keys.push(input),
  }, "Enter");
  const submitted = await BrowserHost.prototype.waitForSmokeSubmissionAccepted.call(
    fixture,
    0,
    100,
    1,
  );

  assert.equal(sendReads, 3);
  assert.equal(submissionReads, 2);
  assert.deepEqual(keys, [{
    debuggerClient: {},
    key: "Enter",
  }]);
  assert.deepEqual(submitted, {
    accepted: true,
    userTurnCount: 1,
    stopVisible: false,
  });
});

test("smoke observes current ChatGPT turn metadata without assuming an HTML section", () => {
  const source = require("node:fs").readFileSync(require.resolve("../electron/browser-host.cjs"), "utf8");
  assert.match(source, /\[data-testid\^="conversation-turn-"\]\[data-turn="assistant"\]/);
  assert.match(source, /\[data-testid\^="conversation-turn-"\]\[data-message-author-role="assistant"\]/);
  assert.match(source, /\[data-testid\^="conversation-turn-"\]\[data-turn="user"\]/);
  assert.doesNotMatch(source, /section\[data-testid\^="conversation-turn-"/);
});

test("smoke submission fails quickly when ChatGPT never creates a user turn", async () => {
  const fixture = {
    readSmokeSubmissionState: async () => ({
      accepted: false,
      userTurnCount: 0,
      stopVisible: false,
    }),
  };
  await assert.rejects(
    BrowserHost.prototype.waitForSmokeSubmissionAccepted.call(fixture, 0, 2, 1),
    /did not accept .*userTurnsBefore=0; userTurnsNow=0/,
  );
});

test("launcher clears the ChatGPT composer through trusted editing input", async () => {
  const inputEvents = [];
  const waited = [];
  const fixture = {
    pressBrowserKey: BrowserHost.prototype.pressBrowserKey,
    pressBrowserShortcut: BrowserHost.prototype.pressBrowserShortcut,
    waitForComposerText: async expected => { waited.push(expected); },
    view: {
      webContents: {
        focus() {},
        sendInputEvent: event => inputEvents.push(event),
      },
    },
  };

  await BrowserHost.prototype.clearFocusedComposer.call(fixture);

  const modifier = process.platform === "darwin" ? "meta" : "control";
  assert.deepEqual(inputEvents, [
    { type: "keyDown", keyCode: "A", modifiers: [modifier] },
    { type: "keyUp", keyCode: "A", modifiers: [modifier] },
    { type: "keyDown", keyCode: "Backspace" },
    { type: "keyUp", keyCode: "Backspace" },
  ]);
  assert.deepEqual(waited, [""]);
});

test("smoke effort selection is idempotent without comparing localized labels", async () => {
  const inputEvents = [];
  const fixture = {
    pressBrowserKey: BrowserHost.prototype.pressBrowserKey,
    readEffortMenu: async () => ({
      open: true,
      count: 5,
      target: { label: "Instant 5.5", checked: "true", point: { x: 140, y: 130 } },
    }),
    waitForEffortControl: async () => ({
      found: true,
      label: "高",
      point: { x: 90, y: 70 },
    }),
    waitForEffortMenu: async () => ({
      open: true,
      count: 5,
      target: { label: "Instant 5.5", checked: "true", point: { x: 140, y: 130 } },
    }),
    view: {
      webContents: {
        sendInputEvent: (event) => inputEvents.push(event),
      },
    },
  };

  const result = await BrowserHost.prototype.selectHighEffort.call(fixture);

  assert.deepEqual(result, { effort: "High", changed: false });
  assert.deepEqual(inputEvents, [
    { type: "keyDown", keyCode: "Escape" },
    { type: "keyUp", keyCode: "Escape" },
  ]);
});

test("launcher effort slider re-reads DOM state and corrects an overshoot", async () => {
  let value = 0;
  const keys = [];
  const fixture = {
    readEffortMenu: async () => ({
      open: true,
      count: 3,
      target: null,
      slider: { min: 0, max: 2, value },
    }),
    focusEffortSlider: async () => true,
    pressTrustedBrowserKey: async key => {
      keys.push(key);
      value = key === "ArrowRight" ? 2 : 1;
    },
  };

  const changed = await BrowserHost.prototype.chooseEffortSlider.call(
    fixture,
    1,
    { open: true, count: 3, target: null, slider: { min: 0, max: 2, value: 0 } },
    { timeoutMs: 100, pollMs: 1 },
  );

  assert.equal(changed, true);
  assert.equal(value, 1);
  assert.deepEqual(keys, ["ArrowRight", "ArrowLeft"]);
});

test("smoke effort selection fails closed with rendering diagnostics", async () => {
  const fixture = {
    pressBrowserKey: BrowserHost.prototype.pressBrowserKey,
    readEffortControl: BrowserHost.prototype.readEffortControl,
    readEffortMenu: BrowserHost.prototype.readEffortMenu,
    waitForEffortControl: BrowserHost.prototype.waitForEffortControl,
    waitForEffortMenu: BrowserHost.prototype.waitForEffortMenu,
    evaluateBrowserPage: BrowserHost.prototype.evaluateBrowserPage,
    evaluatePage: async () => ({
      found: false,
      composer: true,
      readyState: "complete",
      url: "https://chatgpt.com/?temporary-chat=true",
    }),
    view: {
      webContents: {
        debugger: {},
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        sendInputEvent() {},
      },
    },
  };

  await assert.rejects(
    BrowserHost.prototype.selectHighEffort.call(fixture, {
      readyTimeoutMs: 2,
      optionTimeoutMs: 2,
      confirmTimeoutMs: 2,
      pollMs: 1,
    }),
    /effort control did not become ready .*composer=ready/,
  );
});

test("connector verification is effort-independent and works while the browser surface is hidden", async () => {
  const calls = [];
  const fixture = {
    helper: { executable: "/runtime/electron", script: "/runtime/browser-helper.cjs" },
    descriptorPath: "/runtime/launcher-browser.json",
    logger: { info: (event, detail) => calls.push(["log", event, detail]) },
    setState: (patch) => calls.push(["state", patch]),
    show: () => calls.push(["show"]),
    waitForAuthenticated: async () => calls.push(["authenticated"]),
    selectHighEffort: async () => {
      throw new Error("connector verification must not select an effort");
    },
    verifyConnectorWithBrowserHelper: async (options) => {
      calls.push(["helper", options]);
      return { ok: true, appName: options.appName };
    },
    view: {
      webContents: {
        getURL: () => "about:blank",
        loadURL: async (url) => calls.push(["load", url]),
      },
    },
  };

  const result = await BrowserHost.prototype.runConnectorVerification.call(fixture, "Codex Native");

  assert.deepEqual(result, { ok: true, appName: "Codex Native" });
  assert.equal(calls.some(([type]) => type === "show"), false);
  assert.deepEqual(
    calls.filter(([type]) => ["load", "helper"].includes(type)),
    [
      ["load", "https://chatgpt.com/?temporary-chat=true"],
      ["helper", {
        helper: fixture.helper,
        descriptorPath: fixture.descriptorPath,
        appName: "Codex Native",
        logger: fixture.logger,
      }],
    ],
  );
});

test("connector verification has no independent CDP typing or coordinate-click path", () => {
  const source = fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8");
  const start = source.indexOf("async runConnectorVerification");
  const end = source.indexOf("async inspectSession", start);
  const verificationSource = source.slice(start, end);
  assert.match(source, /verifyConnectorWithBrowserHelper/);
  assert.doesNotMatch(verificationSource, /typeTrustedBrowserText|clickTrustedBrowserPoint|connectorMenuOpen|waitForConnectorSuggestion/);
});

test("a live helper retains exclusive ownership of its running turn", () => {
  const tab = {
    id: "tab-live-owner",
    traceId: "trace_live_owner",
    helperPid: process.pid,
    status: "running",
  };
  assert.throws(
    () => BrowserHost.prototype.beginTurn.call({
      manualOperation: null,
      turnTabs: new Map([[tab.id, tab]]),
    }, tab.traceId, false, process.pid + 1),
    /owned by another helper process/,
  );
});

test("turn admission requires an authenticated Temporary Chat page and caches fresh readiness", async () => {
  const logs = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    state: { authenticated: false },
    turnTabs: new Map(),
    turnAdmissionReadiness: null,
    turnAdmissionReadyAt: 0,
    view: { webContents: { isDestroyed: () => false } },
    withManualOperation: async (_name, action) => await action(),
    runSessionInspection: async () => {
      fixture.state.authenticated = true;
      return { authenticated: true, temporary: true, url: "https://chatgpt.com/?temporary-chat=true" };
    },
    logger: {
      info: (event, detail) => logs.push([event, detail]),
      warn: (event, detail) => logs.push([event, detail]),
    },
  });

  const first = await BrowserHost.prototype.ensureTurnAdmissionReady.call(fixture);
  const second = await BrowserHost.prototype.ensureTurnAdmissionReady.call(fixture);
  assert.deepEqual(first, { browser_ready: true, page_ready: true, auth_ready: true });
  assert.deepEqual(second, first);
  assert.equal(logs.filter(([event]) => event === "browser.turn_admission_ready").length, 1);
});

test("turn admission does not inspect the shared home surface while another isolated turn is active", async () => {
  const logs = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    state: { authenticated: true, authState: "AUTH_READY" },
    manualAuthSafeMode: true,
    turnTabs: new Map([["tab-active", { traceId: "trace_active", status: "running" }]]),
    turnAdmissionReadiness: null,
    turnAdmissionReadyAt: 0,
    runSessionInspection: async () => { throw new Error("shared home inspection must not run"); },
    logger: { info: (event, detail) => logs.push([event, detail]) },
  });

  const result = await BrowserHost.prototype.ensureTurnAdmissionReady.call(fixture);

  assert.deepEqual(result, { browser_ready: true, page_ready: true, auth_ready: true });
  assert.equal(logs[0][0], "browser.turn_admission_ready_from_authenticated_shared_session");
  assert.equal(logs[0][1].activeTraceId, "trace_active");
});

test("browser node recovery resets shared network connections before proving readiness", async () => {
  const order = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map(),
    turnAdmissionReadyAt: Date.now(),
    manualOperation: null,
    // The real recovery now holds the manual-operation lock and checks drafts.
    // Model only the UI ports; keep both production safety methods active.
    activateHomeSurface: () => order.push("home-selected"),
    readComposerText: async () => { order.push("draft-empty"); return ""; },
    view: { webContents: {
      isDestroyed: () => false,
      setBackgroundThrottling: (value) => order.push(`throttling:${value}`),
      loadURL: async () => order.push("network-probed"),
      session: {
        closeAllConnections: async () => order.push("connections-closed"),
        clearHostResolverCache: async () => order.push("dns-cleared"),
      },
    } },
    ensureTurnAdmissionReady: async () => assert.fail("recovery must not reacquire its own admission lock"),
    runSessionInspection: async (force) => {
      assert.equal(fixture.manualOperation, "browser node recovery");
      order.push(`inspection:${force}`);
      return { authenticated: true, temporary: true };
    },
    logger: { info: (event) => order.push(event) },
  });

  const result = await BrowserHost.prototype.recoverBrowserNode.call(
    fixture,
    "trace_node_recovery",
    process.pid,
    1,
    "chatgpt_browser_navigation_timeout",
    0,
  );
  assert.deepEqual(result, { browser_ready: true, page_ready: true, auth_ready: true });
  assert.deepEqual(order, [
    "home-selected",
    "throttling:false",
    "draft-empty",
    "connections-closed",
    "dns-cleared",
    "browser.node_recovery_started",
    "draft-empty",
    "network-probed",
    "inspection:false",
    "browser.node_recovery_ready",
    "throttling:true",
  ]);
  assert.equal(fixture.manualOperation, null);
  assert.ok(fixture.turnAdmissionReadyAt > 0);
});

test("browser node recovery never trusts a stale authenticated DOM as network readiness", async () => {
  const logs = [];
  let probes = 0;
  let inspections = 0;
  let draftReads = 0;
  const throttling = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map(),
    turnAdmissionReadyAt: Date.now(),
    manualOperation: null,
    activateHomeSurface() {},
    readComposerText: async () => { draftReads += 1; return ""; },
    view: { webContents: {
      isDestroyed: () => false,
      setBackgroundThrottling: (value) => throttling.push(value),
      loadURL: async () => {
        probes += 1;
        if (probes < 3) throw new Error("ERR_CONNECTION_CLOSED");
      },
      session: {
        closeAllConnections: async () => {},
        clearHostResolverCache: async () => {},
      },
    } },
    ensureTurnAdmissionReady: async () => assert.fail("stale admission cache must not be reused"),
    runSessionInspection: async () => {
      assert.equal(probes, 3, "readiness must follow successful network navigation");
      assert.equal(fixture.manualOperation, "browser node recovery");
      inspections += 1;
      return { authenticated: true, temporary: true };
    },
    logger: {
      info: (event, detail) => logs.push([event, detail]),
      warn: (event, detail) => logs.push([event, detail]),
    },
  });

  const result = await BrowserHost.prototype.recoverBrowserNode.call(
    fixture,
    "trace_node_recovery_ladder",
    process.pid,
    1,
    "chatgpt_browser_navigation_timeout",
    0,
    3,
  );
  assert.deepEqual(result, { browser_ready: true, page_ready: true, auth_ready: true });
  assert.equal(probes, 3);
  assert.equal(inspections, 1);
  assert.equal(draftReads, 4, "check once before cleanup and again before each navigation");
  assert.deepEqual(throttling, [false, true]);
  assert.equal(fixture.manualOperation, null);
  assert.equal(logs.filter(([event]) => event === "browser.node_recovery_probe_failed").length, 2);
  assert.equal(logs.filter(([event]) => event === "browser.node_recovery_ready").length, 1);
});

test("browser session recovery replaces the browser instance and proves authentication before reuse", async () => {
  const order = [];
  const logDetails = [];
  const oldContents = {
    id: 41,
    session: {
      closeAllConnections: async () => order.push("connections-closed"),
      clearHostResolverCache: async () => order.push("dns-cleared"),
    },
    isDestroyed: () => false,
    close() {
      order.push("old-instance-closed");
      delete this.id;
    },
  };
  const replacement = {
    webContents: {
      id: 42,
      loadURL: async (url) => order.push(["replacement-navigation", url]),
      isDestroyed: () => false,
      close: () => order.push("replacement-closed"),
    },
  };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map(),
    manualOperation: null,
    turnAdmissionReadyAt: Date.now(),
    turnAdmissionReadiness: null,
    sessionRecoveryNavigationDelaysMs: [0],
    state: { status: "ready", authenticated: true, authState: "AUTH_READY" },
    authView: null,
    view: { webContents: oldContents },
    window: { contentView: { removeChildView: () => order.push("old-instance-removed") } },
    activateHomeSurface: () => order.push("home-activated"),
    closeAuthView: () => order.push("auth-view-closed"),
    createHomeBrowserInstance() {
      this.view = replacement;
      order.push("replacement-created");
      return replacement;
    },
    runSessionInspection: async () => {
      order.push("session-inspected");
      return { authenticated: true, temporary: true, url: "https://chatgpt.com/?temporary-chat=true" };
    },
    syncViewVisibility: () => {},
    snapshot: () => ({}),
    publishState: () => {},
    writeDescriptor: () => {},
    logger: {
      warn: (event, detail) => { order.push(event); logDetails.push([event, detail]); },
      info: (event, detail) => { order.push(event); logDetails.push([event, detail]); },
      error: (event, detail) => { order.push(event); logDetails.push([event, detail]); },
    },
  });

  const result = await BrowserHost.prototype.recoverBrowserSession.call(
    fixture,
    "trace_session_recovery",
    process.pid,
    1,
    "model_response_failure",
  );

  assert.deepEqual(result, {
    browser_ready: true,
    page_ready: true,
    auth_ready: true,
    instance_reset: true,
    session_healthy: true,
    failure_kind: "model_response_failure",
  });
  assert.deepEqual(order.slice(0, 10), [
    "home-activated",
    "browser.session_recovery_started",
    "replacement-created",
    "connections-closed",
    "dns-cleared",
    "browser.session_recovery_probe_started",
    ["replacement-navigation", "https://chatgpt.com/?temporary-chat=true"],
    "session-inspected",
    "auth-view-closed",
    "old-instance-removed",
  ]);
  assert.equal(order.indexOf("old-instance-closed") > order.indexOf("session-inspected"), true);
  assert.equal(order.includes("browser.session_recovery_ready"), true);
  assert.deepEqual(logDetails.find(([event]) => event === "browser.session_recovery_ready")[1], {
    traceId: "trace_session_recovery",
    helperPid: process.pid,
    attempt: 1,
    failureKind: "model_response_failure",
    previousWebContentsId: 41,
    replacementWebContentsId: 42,
    browser_ready: true,
    page_ready: true,
    auth_ready: true,
    instance_reset: true,
    session_healthy: true,
    failure_kind: "model_response_failure",
  });
  assert.equal(fixture.manualOperation, null);
});

test("browser session recovery rolls back to the authenticated instance after bounded navigation failure", async () => {
  const logs = [];
  let probes = 0;
  let replacementClosed = 0;
  const oldView = { webContents: {
    id: 51,
    session: { closeAllConnections: async () => {}, clearHostResolverCache: async () => {} },
    isDestroyed: () => false,
    close: () => { throw new Error("authenticated instance must not close on rollback"); },
  } };
  const replacement = { webContents: {
    id: 52,
    loadURL: async () => { probes += 1; throw new Error("ERR_CONNECTION_CLOSED"); },
    isDestroyed: () => false,
    close: () => { replacementClosed += 1; },
  } };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map(), manualOperation: null, turnAdmissionReadyAt: Date.now(), turnAdmissionReadiness: null,
    sessionRecoveryNavigationDelaysMs: [0, 0, 0], authView: null, view: oldView,
    state: { status: "ready", message: "Authenticated", authenticated: true, authState: "AUTH_READY" },
    window: { contentView: { removeChildView: () => {} } }, activateHomeSurface: () => {}, closeAuthView: () => {},
    createHomeBrowserInstance() { this.view = replacement; return replacement; },
    runSessionInspection: async () => { throw new Error("must not inspect a failed navigation"); },
    syncViewVisibility: () => {}, snapshot: () => ({}), publishState: () => {}, writeDescriptor: () => {},
    logger: { info: (event, detail) => logs.push([event, detail]), warn: (event, detail) => logs.push([event, detail]),
      error: (event, detail) => logs.push([event, detail]) },
  });

  await assert.rejects(() => BrowserHost.prototype.recoverBrowserSession.call(
    fixture, "trace_session_rollback", process.pid, 1, "browser_transport_failure"), /ERR_CONNECTION_CLOSED/);
  assert.equal(probes, 3);
  assert.equal(replacementClosed, 1);
  assert.equal(fixture.view, oldView);
  assert.equal(fixture.state.authenticated, true);
  assert.equal(fixture.state.authState, "AUTH_READY");
  assert.equal(logs.filter(([event]) => event === "browser.session_recovery_probe_failed").length, 3);
  assert.equal(logs.filter(([event]) => event === "browser.session_recovery_rolled_back").length, 1);
  assert.equal(fixture.manualOperation, null);
});

test("browser session recovery tolerates one transient navigation failure before commit", async () => {
  let probes = 0;
  let oldClosed = 0;
  const oldView = { webContents: { id: 61,
    session: { closeAllConnections: async () => {}, clearHostResolverCache: async () => {} },
    isDestroyed: () => false, close: () => { oldClosed += 1; } } };
  const replacement = { webContents: { id: 62,
    loadURL: async () => { probes += 1; if (probes === 1) throw new Error("ERR_CONNECTION_CLOSED"); },
    isDestroyed: () => false, close: () => {} } };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map(), manualOperation: null, turnAdmissionReadyAt: 0, turnAdmissionReadiness: null,
    sessionRecoveryNavigationDelaysMs: [0, 0], authView: null, view: oldView,
    state: { status: "ready", authenticated: true, authState: "AUTH_READY" },
    window: { contentView: { removeChildView: () => {} } }, activateHomeSurface: () => {}, closeAuthView: () => {},
    createHomeBrowserInstance() { this.view = replacement; return replacement; },
    runSessionInspection: async () => ({ authenticated: true, temporary: true }),
    syncViewVisibility: () => {}, snapshot: () => ({}), publishState: () => {}, writeDescriptor: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const result = await BrowserHost.prototype.recoverBrowserSession.call(
    fixture, "trace_session_transient", process.pid, 1, "model_response_failure");
  assert.equal(probes, 2);
  assert.equal(oldClosed, 1);
  assert.equal(fixture.view, replacement);
  assert.equal(result.session_healthy, true);
});

test("a replacement helper takes over only after the previous owner exited", () => {
  const deadPid = 2_147_483_647;
  const tab = {
    id: "tab-dead-owner",
    surfaceId: "surface-dead-owner",
    traceId: "trace_dead_owner",
    helperPid: deadPid,
    status: "running",
    loading: true,
    message: "ChatGPT is working",
    view: {
      webContents: {
        isDestroyed: () => false,
        setBackgroundThrottling() {},
      },
    },
  };
  const warnings = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    manualOperation: null,
    turnTabs: new Map([[tab.id, tab]]),
    selectedTabId: "home",
    syncViewVisibility() {},
    snapshot: () => ({ tabs: [] }),
    publishState() {},
    writeDescriptor() {},
    logger: { info() {}, warn: (event, detail) => warnings.push([event, detail]) },
  });

  const lease = BrowserHost.prototype.beginTurn.call(fixture, tab.traceId, false, process.pid);

  assert.deepEqual(lease, { surfaceId: tab.surfaceId, tabId: tab.id });
  assert.equal(tab.helperPid, process.pid);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], "browser.stale_turn_owner_replaced");
  assert.equal(warnings[0][1].previousHelperPid, deadPid);
});

test("a failed browser turn releases its lease after the owned WebContents was destroyed", async () => {
  const traceId = "trace_destroyed_navigation";
  const tab = {
    id: "tab-destroyed-navigation",
    traceId,
    helperPid: process.pid,
    status: "running",
    loading: true,
    message: "ChatGPT is working",
    view: {},
  };
  const released = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map([[tab.id, tab]]),
    closedTurnOwners: new Map(),
    selectedTabId: tab.id,
    visible: false,
    surfaceActive: false,
    boundsReady: true,
    authView: null,
    view: { setVisible() {} },
    window: { contentView: { removeChildView: (view) => released.push(view) } },
    syncViewVisibility() {},
    snapshot: () => ({ tabs: [] }),
    publishState() {},
    writeDescriptor() {},
    hide() {},
    logger: { info() {} },
  });

  await BrowserHost.prototype.endTurn.call(
    fixture,
    traceId,
    process.pid,
    "failed",
    false,
    "navigation target closed",
  );

  assert.equal(fixture.turnTabs.size, 0);
  assert.equal(fixture.selectedTabId, "home");
  assert.deepEqual(released, [tab.view]);
  assert.equal(tab.status, "error");
});

test("connector verification preserves an already hydrated Temporary Chat page", async () => {
  let loaded = false;
  const fixture = {
    logger: { info() {} },
    setState() {},
    waitForAuthenticated: async () => {},
    helper: { executable: "/runtime/electron", script: "/runtime/browser-helper.cjs" },
    descriptorPath: "/runtime/launcher-browser.json",
    verifyConnectorWithBrowserHelper: async ({ appName }) => ({ ok: true, appName }),
    view: {
      webContents: {
        getURL: () => "https://chatgpt.com/?temporary-chat=true",
        loadURL: async () => { loaded = true; },
      },
    },
  };

  await BrowserHost.prototype.runConnectorVerification.call(fixture, "Codex Native");

  assert.equal(loaded, false);
});

test("launcher session refresh resolves persisted authentication before setup actions", async () => {
  const calls = [];
  const fixture = {
    state: { authenticated: false },
    snapshot: () => ({ authenticated: true }),
    setState: (patch) => calls.push(["state", patch]),
    probeAuthentication: async () => {
      calls.push(["probe"]);
      return { authenticated: true };
    },
    withManualOperation: async (name, action) => {
      calls.push(["operation", name]);
      return await action();
    },
    view: {
      webContents: {
        getURL: () => "about:blank#codex-web-gpt-browser-host",
        loadURL: async (url) => calls.push(["load", url]),
      },
    },
  };

  const state = await BrowserHost.prototype.refreshAuthentication.call(fixture);

  assert.deepEqual(state, { authenticated: true });
  assert.deepEqual(calls, [
    ["operation", "session refresh"],
    ["state", { status: "loading", message: "Checking saved ChatGPT session" }],
    ["load", "https://chatgpt.com/?temporary-chat=true"],
    ["probe"],
  ]);
});

test("manual browser operations disable background throttling until completion", async () => {
  const throttling = [];
  const surfaces = [];
  const fixture = {
    activeTraceId: null,
    manualOperation: null,
    activateHomeSurface: () => surfaces.push("home"),
    setState() {},
    view: {
      webContents: {
        isDestroyed: () => false,
        setBackgroundThrottling: (enabled) => throttling.push(enabled),
      },
    },
  };

  const result = await BrowserHost.prototype.withManualOperation.call(fixture, "hidden check", async () => "ok");

  assert.equal(result, "ok");
  assert.deepEqual(surfaces, ["home"]);
  assert.deepEqual(throttling, [false, true]);
  assert.equal(fixture.manualOperation, null);
});

test("manual operations show the home surface without discarding retained task tabs", () => {
  const events = [];
  const taskTab = { id: "tab-ready", status: "ready" };
  const fixture = {
    selectedTabId: taskTab.id,
    turnTabs: new Map([[taskTab.id, taskTab]]),
    visible: true,
    surfaceActive: true,
    activeView: () => ({ webContents: { focus: () => events.push("focus") } }),
    syncViewVisibility: () => events.push("visibility"),
    snapshot: () => ({ activeTabId: "home" }),
    publishState: () => events.push("publish"),
    writeDescriptor: () => events.push("descriptor"),
  };

  BrowserHost.prototype.activateHomeSurface.call(fixture);

  assert.equal(fixture.selectedTabId, "home");
  assert.equal(fixture.turnTabs.size, 1);
  assert.deepEqual(events, ["visibility", "focus", "publish", "descriptor"]);
});

test("selected home surface remains represented while task tabs are retained", () => {
  const { webContents } = createContents();
  const taskTab = { id: "tab-ready", traceId: "trace_ready" };
  const fixture = {
    selectedTabId: "home",
    turnTabs: new Map([[taskTab.id, taskTab]]),
    state: {
      title: "ChatGPT",
      status: "signed-out",
      loading: false,
      visible: true,
      surfaceActive: true,
    },
    visible: true,
    surfaceActive: true,
    activeView: () => ({ webContents }),
    selectedTurnTab: () => null,
    tabSnapshot: (tab) => ({ id: tab.id, traceId: tab.traceId, active: false }),
  };

  const snapshot = BrowserHost.prototype.snapshot.call(fixture);

  assert.equal(snapshot.activeTabId, "home");
  assert.deepEqual(snapshot.tabs.map((tab) => tab.id), ["home", "tab-ready"]);
  assert.equal(snapshot.tabs[0].active, true);
});

test("selecting a task tab shows and focuses its owned Playwright surface", () => {
  const visibility = [];
  const focused = [];
  const makeView = (id) => ({
    setVisible: (visible) => visibility.push([id, visible]),
    webContents: { focus: () => focused.push(id) },
  });
  const first = { id: "tab-first", view: makeView("first") };
  const second = { id: "tab-second", view: makeView("second") };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    view: makeView("home"),
    authView: null,
    turnTabs: new Map([[first.id, first], [second.id, second]]),
    selectedTabId: first.id,
    visible: true,
    surfaceActive: true,
    boundsReady: true,
    snapshot: () => ({ activeTabId: fixture.selectedTabId }),
    publishState() {},
    writeDescriptor() {},
  });

  const state = BrowserHost.prototype.selectTab.call(fixture, second.id);

  assert.equal(fixture.selectedTabId, second.id);
  assert.deepEqual(visibility, [
    ["home", false],
    ["first", false],
    ["second", true],
  ]);
  assert.deepEqual(focused, ["second"]);
  assert.equal(state.activeTabId, second.id);
});

test("a stale helper cannot end a replacement turn with the same trace id", async () => {
  const turnTabs = new Map([["tab-1", {
    id: "tab-1",
    traceId: "trace_same_retry",
    helperPid: 222,
  }]]);
  await assert.rejects(
    BrowserHost.prototype.endTurn.call(
      { turnTabs, closedTurnOwners: new Map() },
      "trace_same_retry",
      111,
      "failed",
      false,
      "stale helper exited",
    ),
    /Browser helper ownership mismatch: expected 222, received 111/,
  );
});

test("closing a running browser tab preserves ownership until its helper reports termination", () => {
  const closed = [];
  const tab = {
    id: "tab-running",
    traceId: "trace_running",
    helperPid: 333,
    status: "running",
    view: {
      webContents: { isDestroyed: () => false, close: () => closed.push("contents") },
    },
  };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map([[tab.id, tab]]),
    closedTurnOwners: new Map(),
    selectedTabId: tab.id,
    window: { contentView: { removeChildView: () => closed.push("view") } },
    syncViewVisibility() {},
    snapshot: () => ({ tabs: [] }),
    publishState() {},
    writeDescriptor() {},
    logger: { info() {} },
  });

  BrowserHost.prototype.closeTab.call(fixture, tab.id);

  assert.deepEqual(closed, ["view", "contents"]);
  assert.equal(fixture.closedTurnOwners.get("trace_running"), 333);
  assert.equal(fixture.selectedTabId, "home");
});

test("a later provider round reuses its task tab and restores active ownership", () => {
  const throttling = [];
  const tab = {
    id: "tab-reused",
    surfaceId: "surface-reused",
    traceId: "trace_reused",
    helperPid: 111,
    status: "ready",
    loading: false,
    message: "Task completed",
    view: {
      webContents: {
        isDestroyed: () => false,
        setBackgroundThrottling: (enabled) => throttling.push(enabled),
      },
    },
  };
  const events = [];
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    manualOperation: null,
    turnTabs: new Map([[tab.id, tab]]),
    selectedTabId: "home",
    syncViewVisibility: () => events.push("visible"),
    snapshot: () => ({ tabs: [] }),
    publishState: () => events.push("published"),
    writeDescriptor: () => events.push("descriptor"),
    logger: { info: (event) => events.push(event) },
  });

  const lease = BrowserHost.prototype.beginTurn.call(fixture, "trace_reused", false, 222);

  assert.deepEqual(lease, { surfaceId: "surface-reused", tabId: "tab-reused" });
  assert.equal(tab.helperPid, 222);
  assert.equal(tab.status, "running");
  assert.equal(tab.loading, true);
  assert.equal(tab.message, "ChatGPT is working");
  assert.equal(fixture.selectedTabId, tab.id);
  assert.deepEqual(throttling, [false]);
  assert.deepEqual(events, ["visible", "published", "descriptor", "browser.tab_reused"]);
});

test("five browser tabs are a hard account-safety limit", () => {
  const turnTabs = new Map(Array.from({ length: 5 }, (_unused, index) => [
    `tab-${index + 1}`,
    { ordinal: index + 1 },
  ]));

  assert.throws(
    () => BrowserHost.prototype.createTurnTab.call({ turnTabs }, "trace_six", 444),
    /already has 5 browser tabs.*avoid excessive parallel traffic/,
  );
});

test("ending one browser turn does not stop another running tab", async () => {
  let closedViews = 0;
  let removedViews = 0;
  const ended = {
    id: "tab-ended",
    traceId: "trace_ended",
    helperPid: 555,
    status: "running",
    loading: true,
    view: { webContents: { isDestroyed: () => false, setBackgroundThrottling() {}, close: () => { closedViews += 1; } } },
  };
  const active = {
    id: "tab-active",
    traceId: "trace_active",
    helperPid: 666,
    status: "running",
    loading: true,
    view: { webContents: { isDestroyed: () => false, setBackgroundThrottling() {} } },
  };
  const fixture = Object.assign(Object.create(BrowserHost.prototype), {
    turnTabs: new Map([[ended.id, ended], [active.id, active]]),
    closedTurnOwners: new Map(),
    selectedTabId: ended.id,
    window: { contentView: { removeChildView: (view) => {
      assert.equal(view, ended.view);
      removedViews += 1;
    } } },
    syncViewVisibility() {},
    writeDescriptor() {},
    publishState() {},
    snapshot: () => ({ tabs: [] }),
    hide: () => assert.fail("a second running tab must keep the browser host active"),
    logger: { info() {} },
  });

  await BrowserHost.prototype.endTurn.call(
    fixture,
    ended.traceId,
    ended.helperPid,
    "completed",
    true,
  );

  assert.equal(ended.status, "ready");
  assert.equal(fixture.turnTabs.has(ended.id), false);
  assert.equal(fixture.turnTabs.has(active.id), true);
  assert.equal(fixture.selectedTabId, active.id);
  assert.equal(closedViews, 1);
  assert.equal(removedViews, 1);
  assert.equal(active.status, "running");
  assert.equal(fixture.activeTraceId, active.traceId);
});

test("failed and aborted browser turns release their tab slots", async () => {
  for (const status of ["failed", "aborted"]) {
    let closed = false;
    const tab = {
      id: `tab-${status}`,
      traceId: `trace_${status}`,
      helperPid: 777,
      status: "running",
      loading: true,
      view: { webContents: {
        isDestroyed: () => false,
        setBackgroundThrottling() {},
        close: () => { closed = true; },
      } },
    };
    const fixture = Object.assign(Object.create(BrowserHost.prototype), {
      turnTabs: new Map([[tab.id, tab]]),
      closedTurnOwners: new Map(),
      selectedTabId: tab.id,
      window: { contentView: { removeChildView() {} } },
      syncViewVisibility() {},
      writeDescriptor() {},
      publishState() {},
      snapshot: () => ({ tabs: [] }),
      hide() {},
      logger: { info() {} },
    });

    await BrowserHost.prototype.endTurn.call(
      fixture,
      tab.traceId,
      tab.helperPid,
      status,
      true,
      `turn ${status}`,
    );

    assert.equal(fixture.turnTabs.size, 0);
    assert.equal(fixture.selectedTabId, "home");
    assert.equal(tab.status, status === "aborted" ? "aborted" : "error");
    assert.equal(closed, true);
  }
});

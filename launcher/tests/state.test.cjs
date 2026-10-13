const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  bridgeRouteStartupPlan,
  createStateStore,
  nextSessionRefreshReminderAt,
  shouldRepairRouteAfterFailedStartup,
  validateSidebarState,
} = require("../electron/state.cjs");

test("launcher state persists onboarding, language, and autostart atomically", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-launcher-state-"));
  const file = path.join(root, "state.json");
  try {
    const store = createStateStore(file);
    assert.deepEqual(store.read(), {
      version: 1,
      language: null,
      onboardingComplete: false,
      githubOpened: false,
      xOpened: false,
      autoStart: true,
      bridgeEnabled: true,
      keepRunningOnClose: true,
      showBrowserDuringTurns: true,
      browserMode: "ELECTRON_EMBEDDED",
      browserModePreferenceConfirmed: false,
      browserSmokePassed: false,
      browserSmokeVersion: null,
      sidebarOpen: true,
      sidebarWidth: 252,
      mcpGuideStep: 0,
      sessionRefreshReminderAt: null,
    });
    store.update({
      language: "zh-CN",
      onboardingComplete: true,
      keepRunningOnClose: false,
      browserSmokePassed: true,
      browserSmokeVersion: "0.2.0",
    });
    assert.deepEqual(createStateStore(file).read(), {
      version: 1,
      language: "zh-CN",
      onboardingComplete: true,
      githubOpened: false,
      xOpened: false,
      autoStart: true,
      bridgeEnabled: true,
      keepRunningOnClose: false,
      showBrowserDuringTurns: true,
      browserMode: "ELECTRON_EMBEDDED",
      browserModePreferenceConfirmed: false,
      browserSmokePassed: true,
      browserSmokeVersion: "0.2.0",
      sidebarOpen: true,
      sidebarWidth: 252,
      mcpGuideStep: 0,
      sessionRefreshReminderAt: null,
    });
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.equal(fs.readdirSync(root).some(name => name.includes(".tmp-")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("legacy implicit system Chrome state migrates to embedded while an explicit selection persists", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-browser-mode-state-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 1, browserMode: "SYSTEM_CHROME" }));
    assert.equal(createStateStore(file).read().browserMode, "ELECTRON_EMBEDDED");

    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      browserMode: "SYSTEM_CHROME",
      browserModePreferenceConfirmed: true,
    }));
    const explicit = createStateStore(file).read();
    assert.equal(explicit.browserMode, "SYSTEM_CHROME");
    assert.equal(explicit.browserModePreferenceConfirmed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sidebar state accepts only bounded native shell dimensions", () => {
  assert.deepEqual(validateSidebarState({ open: false, width: 300.4 }), {
    sidebarOpen: false,
    sidebarWidth: 300,
  });
  assert.throws(() => validateSidebarState({ open: "yes", width: 300 }), /invalid/);
  assert.throws(() => validateSidebarState({ open: true, width: 100 }), /between 240 and 420/);
  assert.throws(() => validateSidebarState({ open: true, width: 900 }), /between 240 and 420/);
});

test("persisted sidebar corruption is repaired without changing the rest of launcher state", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-sidebar-state-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      language: "zh-CN",
      onboardingComplete: "yes",
      autoStart: "yes",
      browserSmokePassed: "yes",
      browserSmokeVersion: { invalid: true },
      sidebarOpen: "yes",
      sidebarWidth: 900,
      mcpGuideStep: 99,
      sessionRefreshReminderAt: "not-a-date",
      coreSetupComplete: "yes",
    }));
    assert.deepEqual(createStateStore(file).read(), {
      version: 1,
      language: "zh-CN",
      onboardingComplete: false,
      githubOpened: false,
      xOpened: false,
      autoStart: true,
      bridgeEnabled: true,
      keepRunningOnClose: true,
      showBrowserDuringTurns: true,
      browserMode: "ELECTRON_EMBEDDED",
      browserModePreferenceConfirmed: false,
      browserSmokePassed: false,
      browserSmokeVersion: null,
      sidebarOpen: true,
      sidebarWidth: 252,
      mcpGuideStep: 0,
      sessionRefreshReminderAt: null,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session age does not schedule logout or another login", () => {
  const now = Date.UTC(2026, 7, 5, 12, 0, 0);
  assert.equal(nextSessionRefreshReminderAt(now), null);
  assert.throws(() => nextSessionRefreshReminderAt(Number.NaN), /must be finite/);
});

test("legacy overdue reminders are retired without changing user choices", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-login-age-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 1, language: "zh-CN", sessionRefreshReminderAt: "2020-01-01T00:00:00Z" }));
    const state = createStateStore(file).read();
    assert.equal(state.sessionRefreshReminderAt, null);
    assert.equal(state.language, "zh-CN");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("startup clears stale setup state when the Codex route is no longer installed", () => {
  const current = {
    bridgeEnabled: true,
    coreSetupComplete: true,
    codexCatalogVerified: false,
    codexRestartRequired: true,
  };
  const plan = bridgeRouteStartupPlan(current, {
    installed: false,
    active: false,
  });

  assert.deepEqual({ ...current, ...plan.patch }, {
    bridgeEnabled: false,
    coreSetupComplete: false,
    codexCatalogVerified: false,
    codexRestartRequired: false,
  });
  assert.equal(plan.shouldStartRuntime, false);
});

test("startup follows an installed route and starts the runtime only while it is active", () => {
  assert.deepEqual(bridgeRouteStartupPlan({
    bridgeEnabled: true,
    coreSetupComplete: false,
  }, {
    installed: true,
    active: false,
  }), {
    patch: {
      bridgeEnabled: false,
      coreSetupComplete: true,
      codexCatalogVerified: false,
      codexRestartRequired: false,
    },
    shouldStartRuntime: false,
  });

  assert.deepEqual(bridgeRouteStartupPlan({
    bridgeEnabled: true,
    coreSetupComplete: true,
  }, {
    installed: true,
    active: true,
    catalogActive: true,
  }), {
    patch: {
      codexCatalogVerified: true,
      codexRestartRequired: false,
    },
    shouldStartRuntime: true,
  });
});

test("startup repairs only the disconnected route left by a recorded startup failure", () => {
  const disconnected = { installed: true, active: false };
  assert.equal(shouldRepairRouteAfterFailedStartup({
    bridgeEnabled: false,
    coreSetupComplete: false,
    codexRestartRequired: true,
  }, disconnected), true);
  assert.equal(shouldRepairRouteAfterFailedStartup({
    bridgeEnabled: false,
    coreSetupComplete: true,
    codexRestartRequired: false,
  }, disconnected), false);
  assert.equal(shouldRepairRouteAfterFailedStartup({
    bridgeEnabled: true,
    coreSetupComplete: false,
    codexRestartRequired: true,
  }, disconnected), false);
  assert.equal(shouldRepairRouteAfterFailedStartup({
    bridgeEnabled: false,
    coreSetupComplete: false,
    codexRestartRequired: true,
  }, { installed: true, active: true }), false);
});

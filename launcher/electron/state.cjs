const fs = require("node:fs");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 420;
const SESSION_REFRESH_REMINDER_INTERVAL_MS = 48 * 60 * 60 * 1000;

const DEFAULT_STATE = Object.freeze({
  version: 1,
  language: null,
  onboardingComplete: false,
  githubOpened: false,
  xOpened: false,
  autoStart: true,
  bridgeEnabled: true,
  keepRunningOnClose: true,
  showBrowserDuringTurns: true,
  // The embedded host owns its complete authentication + descriptor lifecycle. System Chrome
  // remains available as an explicit opt-in, but must not silently become the model transport.
  browserMode: "ELECTRON_EMBEDDED",
  browserModePreferenceConfirmed: false,
  browserSmokePassed: false,
  browserSmokeVersion: null,
  sidebarOpen: true,
  sidebarWidth: 252,
  mcpGuideStep: 0,
  sessionRefreshReminderAt: null,
});

function nextSessionRefreshReminderAt(now = Date.now()) {
  if (!Number.isFinite(now)) throw new Error("Session refresh reminder time must be finite");
  return new Date(now + SESSION_REFRESH_REMINDER_INTERVAL_MS).toISOString();
}

function readState(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || parsed.version !== 1) return { ...DEFAULT_STATE };
    const state = { ...DEFAULT_STATE, ...parsed };
    if (state.language !== null && state.language !== "en" && state.language !== "zh-CN") {
      state.language = DEFAULT_STATE.language;
    }
    for (const key of [
      "onboardingComplete",
      "githubOpened",
      "xOpened",
      "autoStart",
      "bridgeEnabled",
      "keepRunningOnClose",
      "showBrowserDuringTurns",
      "browserSmokePassed",
      "sidebarOpen",
    ]) {
      if (typeof state[key] !== "boolean") state[key] = DEFAULT_STATE[key];
    }
    if (state.browserSmokeVersion !== null
      && (typeof state.browserSmokeVersion !== "string" || state.browserSmokeVersion.length > 128)) {
      state.browserSmokeVersion = DEFAULT_STATE.browserSmokeVersion;
    }
    if (state.browserMode !== "SYSTEM_CHROME" && state.browserMode !== "ELECTRON_EMBEDDED") {
      state.browserMode = DEFAULT_STATE.browserMode;
    }
    if (state.browserModePreferenceConfirmed !== true) {
      // Migrate installs that inherited SYSTEM_CHROME only because it used to be the default.
      // A later explicit UI selection is preserved by browserModePreferenceConfirmed=true.
      state.browserMode = DEFAULT_STATE.browserMode;
      state.browserModePreferenceConfirmed = false;
    }
    if (!Number.isFinite(state.sidebarWidth)
      || state.sidebarWidth < SIDEBAR_MIN_WIDTH
      || state.sidebarWidth > SIDEBAR_MAX_WIDTH) {
      state.sidebarWidth = DEFAULT_STATE.sidebarWidth;
    }
    if (!Number.isInteger(state.mcpGuideStep) || state.mcpGuideStep < 0 || state.mcpGuideStep > 2) {
      state.mcpGuideStep = DEFAULT_STATE.mcpGuideStep;
    }
    if (state.sessionRefreshReminderAt !== null
      && (typeof state.sessionRefreshReminderAt !== "string"
        || !Number.isFinite(Date.parse(state.sessionRefreshReminderAt)))) {
      state.sessionRefreshReminderAt = DEFAULT_STATE.sessionRefreshReminderAt;
    }
    for (const key of [
      "coreSetupComplete",
      "codexCatalogVerified",
      "mcpSetupComplete",
      "mcpRuntimeInstalled",
      "codexRestartRequired",
    ]) {
      if (state[key] !== undefined && typeof state[key] !== "boolean") delete state[key];
    }
    return state;
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function writeState(filePath, state) {
  writePrivateFileAtomic(filePath, `${JSON.stringify(state, null, 2)}\n`);
}

function validateSidebarState(value) {
  if (!value || typeof value !== "object" || typeof value.open !== "boolean") {
    throw new Error("Sidebar state is invalid");
  }
  if (!Number.isFinite(value.width) || value.width < SIDEBAR_MIN_WIDTH || value.width > SIDEBAR_MAX_WIDTH) {
    throw new Error(`Sidebar width must be between ${SIDEBAR_MIN_WIDTH} and ${SIDEBAR_MAX_WIDTH}`);
  }
  return { sidebarOpen: value.open, sidebarWidth: Math.round(value.width) };
}

function bridgeRouteStartupPlan(current, route) {
  if (!current || typeof current !== "object") throw new Error("Launcher state is invalid");
  if (!route || typeof route.installed !== "boolean" || typeof route.active !== "boolean") {
    throw new Error("Codex bridge route state is invalid");
  }
  if (!route.installed && route.active) {
    throw new Error("Codex bridge route cannot be active when the integration is not installed");
  }

  const expected = route.installed
    ? {
        bridgeEnabled: route.active,
        coreSetupComplete: true,
        codexCatalogVerified: route.active && route.catalogActive !== false,
        codexRestartRequired: false,
      }
    : {
        bridgeEnabled: false,
        coreSetupComplete: false,
        codexCatalogVerified: false,
        codexRestartRequired: false,
      };
  const patch = Object.fromEntries(
    Object.entries(expected).filter(([key, value]) => current[key] !== value),
  );
  return {
    patch: Object.keys(patch).length > 0 ? patch : null,
    shouldStartRuntime: route.installed && route.active,
  };
}

function shouldRepairRouteAfterFailedStartup(current, route) {
  return Boolean(
    current
    && route?.installed === true
    && route.active === false
    && current.bridgeEnabled === false
    && current.coreSetupComplete === false
    && current.codexRestartRequired === true,
  );
}

function createStateStore(filePath) {
  let state = readState(filePath);
  return {
    read() {
      return structuredClone(state);
    },
    update(patch) {
      const next = { ...state, ...patch, version: 1 };
      writeState(filePath, next);
      state = next;
      return structuredClone(next);
    },
  };
}

module.exports = {
  SESSION_REFRESH_REMINDER_INTERVAL_MS,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  bridgeRouteStartupPlan,
  createStateStore,
  nextSessionRefreshReminderAt,
  shouldRepairRouteAfterFailedStartup,
  validateSidebarState,
};

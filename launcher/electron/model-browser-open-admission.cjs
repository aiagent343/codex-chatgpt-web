const { workbenchUrlFromHealth } = require("./local-launch-targets.cjs");

// Read-only preflight for the command entry, not a cross-process quiescence lease.
// Keep BrowserHost's synchronous lifecycle/turn exclusion as the final authority.
async function assertModelBrowserOpenIdle({ getRuntime, fetchImpl = globalThis.fetch, timeoutMs = 2_000 }) {
  const child = getRuntime();
  const live = () => child && getRuntime() === child && Number.isSafeInteger(child.pid) && child.pid > 0
    && child.exitCode === null && child.signalCode === null;
  if (!live()) throw new Error("Model-browser opening requires the current supervised runtime");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_000) throw new Error("Invalid opening preflight timeout");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const read = async port => {
      const url = `http://127.0.0.1:${port}/healthz`;
      const response = await fetchImpl(url, { method: "GET", redirect: "error", signal: controller.signal,
        headers: { accept: "application/json" } });
      if (!response?.ok || response.url !== url
        || !response.headers?.get("content-type")?.toLowerCase().startsWith("application/json")) {
        throw new Error("Model-browser opening health transport is unverified");
      }
      return response.json();
    };
    const [provider, workbench] = await Promise.all([read(17841), read(17842)]);
    if (!live()) throw new Error("Supervised runtime changed during opening preflight");
    workbenchUrlFromHealth(workbench);
    if (provider?.service !== "codex-chatgpt-web" || provider.status !== "ok" || provider.port !== 17841
      || provider.startup_mode !== "normal" || workbench.startupMode !== "normal"
      || provider.pid !== child.pid || workbench.pid !== child.pid) {
      throw new Error("Model-browser opening health generation is unverified");
    }
    for (const [health, fields] of [[provider, ["active_http_turns", "active_browser_turns", "active_native_relay_turns"]],
      [workbench, ["activeTurns", "activeMissions", "activeRecoveries", "staleLeases", "orphanAttempts"]]]) {
      for (const field of fields) {
        if (health[field] !== 0) throw new Error(`Model-browser opening blocked by active or unknown ${field}`);
      }
    }
  } finally {
    controller.abort();
    clearTimeout(timer);
  }
}

module.exports = { assertModelBrowserOpenIdle };

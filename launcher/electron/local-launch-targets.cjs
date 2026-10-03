const TRUSTED_WORKBENCH_HOST = "127.0.0.1";
const TRUSTED_WORKBENCH_PORT = 17_842;
const TRUSTED_WORKBENCH_PATH = "/";
const WORKBENCH_HEALTH_PATH = "/healthz";

function configuredWorkbenchPort(env = process.env) {
  const raw = env.CODEX_WEB_GPT_WORKBENCH_PORT?.trim();
  if (!raw) return TRUSTED_WORKBENCH_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("CODEX_WEB_GPT_WORKBENCH_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function trustedWorkbenchUrl(port = TRUSTED_WORKBENCH_PORT) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Trusted Workbench port is invalid");
  }
  return `http://${TRUSTED_WORKBENCH_HOST}:${port}${TRUSTED_WORKBENCH_PATH}`;
}

function assertExactTrustedWorkbenchUrl(value, port = TRUSTED_WORKBENCH_PORT) {
  const expected = trustedWorkbenchUrl(port);
  if (value !== expected) throw new Error("Workbench URL is not the exact trusted loopback target");
  return expected;
}

function workbenchUrlFromHealth(health, port = TRUSTED_WORKBENCH_PORT) {
  if (!health || typeof health !== "object"
    || health.status !== "ok"
    || health.service !== "codex-web-workbench"
    || health.port !== port) {
    throw new Error("The trusted local Workbench health identity is unavailable");
  }
  return assertExactTrustedWorkbenchUrl(trustedWorkbenchUrl(health.port), port);
}

async function resolveTrustedWorkbenchUrl({
  fetchImpl = globalThis.fetch,
  port = TRUSTED_WORKBENCH_PORT,
  timeoutMs = 2_000,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("Workbench health transport is unavailable");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000) {
    throw new Error("Workbench health timeout is invalid");
  }
  const baseUrl = trustedWorkbenchUrl(port);
  const healthUrl = new URL(WORKBENCH_HEALTH_PATH, baseUrl).toString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImpl(healthUrl, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response?.ok || response.url && response.url !== healthUrl) {
      throw new Error("The trusted local Workbench health request failed");
    }
    const contentType = response.headers?.get?.("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      throw new Error("The trusted local Workbench health response is not JSON");
    }
    return workbenchUrlFromHealth(await response.json(), port);
  } finally {
    clearTimeout(timeout);
  }
}

async function openTrustedWorkbench({ openExternal, ...options } = {}) {
  if (typeof openExternal !== "function") throw new Error("Workbench opener is unavailable");
  const url = await resolveTrustedWorkbenchUrl(options);
  await openExternal(url);
  return { url };
}

module.exports = {
  TRUSTED_WORKBENCH_HOST,
  TRUSTED_WORKBENCH_PATH,
  TRUSTED_WORKBENCH_PORT,
  assertExactTrustedWorkbenchUrl,
  configuredWorkbenchPort,
  openTrustedWorkbench,
  resolveTrustedWorkbenchUrl,
  trustedWorkbenchUrl,
  workbenchUrlFromHealth,
};

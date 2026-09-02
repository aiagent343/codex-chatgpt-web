const DEFAULT_BASE_URL = "http://127.0.0.1:17841";
const MODEL_ENDPOINT = "/v1/models?client_version=0.146.1";
const HEALTH_ENDPOINT = "/healthz";
const DEFAULT_READINESS_POLL_INTERVAL_MS = 100;

class ModelCatalogWarmupError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "ModelCatalogWarmupError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new ModelCatalogWarmupError(code, message, details);
}

function boundedTimeout(value) {
  if (!Number.isInteger(value) || value < 1 || value > 120_000) {
    fail("invalid_model_catalog_warmup_contract", "timeoutMs must be between 1 and 120000");
  }
  return value;
}

function boundedPollInterval(value, timeoutMs) {
  if (!Number.isInteger(value) || value < 1 || value > 5_000 || value > timeoutMs) {
    fail("invalid_model_catalog_warmup_contract",
      "readinessPollIntervalMs must be between 1 and 5000 and at most timeoutMs");
  }
  return value;
}

function localBaseUrl(value) {
  let url;
  try {
    url = new URL(value ?? DEFAULT_BASE_URL);
  } catch {
    fail("invalid_model_catalog_warmup_contract", "baseUrl must be a valid URL");
  }
  if (url.origin !== DEFAULT_BASE_URL || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) {
    fail("invalid_model_catalog_warmup_contract", "baseUrl must be the fixed 127.0.0.1:17841 origin");
  }
  return url.origin;
}

async function warmLocalModelCatalog({
  authorization,
  baseUrl = DEFAULT_BASE_URL,
  timeoutMs = 30_000,
  readinessPollIntervalMs,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof authorization !== "string" || !/^Bearer\s+\S+/i.test(authorization.trim())) {
    fail("model_catalog_credentials_missing", "Trusted Codex authorization is unavailable");
  }
  if (typeof fetchImpl !== "function") {
    fail("model_catalog_transport_unavailable", "Local model catalog transport is unavailable");
  }
  const origin = localBaseUrl(baseUrl);
  const timeout = boundedTimeout(timeoutMs);
  const pollInterval = boundedPollInterval(
    readinessPollIntervalMs ?? Math.min(DEFAULT_READINESS_POLL_INTERVAL_MS, timeout), timeout);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let modelStatus = null;
  let readinessPolls = 0;
  let modelRequestCount = 0;
  const waitForNextReadinessPoll = async () => await new Promise((resolve, reject) => {
    if (controller.signal.aborted) {
      const error = new Error("Model catalog start readiness timed out");
      error.name = "AbortError";
      reject(error);
      return;
    }
    const waitTimer = setTimeout(() => {
      controller.signal.removeEventListener("abort", abort);
      resolve();
    }, pollInterval);
    const abort = () => {
      clearTimeout(waitTimer);
      const error = new Error("Model catalog start readiness timed out");
      error.name = "AbortError";
      reject(error);
    };
    controller.signal.addEventListener("abort", abort, { once: true });
  });
  try {
    while (true) {
      readinessPolls += 1;
      let health;
      try {
        health = await fetchImpl(`${origin}${HEALTH_ENDPOINT}`, {
          method: "GET",
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted || error?.name === "AbortError") throw error;
        await waitForNextReadinessPoll();
        continue;
      }
      if (health?.status !== 200) {
        await waitForNextReadinessPoll();
        continue;
      }
      let healthBody;
      try {
        healthBody = await health.json();
      } catch {
        fail("model_catalog_health_invalid", "Local model catalog health response is not valid JSON", {
          phase: "start-readiness",
        });
      }
      if (healthBody?.status === "ok" && healthBody?.provider_ready === true
        && healthBody?.browser_ready === true && healthBody?.account_ready === true) break;
      await waitForNextReadinessPoll();
    }

    modelRequestCount += 1;
    const models = await fetchImpl(`${origin}${MODEL_ENDPOINT}`, {
      method: "GET",
      headers: { authorization: authorization.trim() },
      signal: controller.signal,
    });
    modelStatus = Number.isInteger(models?.status) ? models.status : null;
    if (modelStatus !== 200) {
      fail("model_catalog_http_failed", "Local model catalog warm-up returned a non-200 status", {
        httpStatus: modelStatus,
      });
    }
    const health = await fetchImpl(`${origin}${HEALTH_ENDPOINT}`, {
      method: "GET",
      signal: controller.signal,
    });
    if (health?.status !== 200) {
      fail("model_catalog_health_failed", "Local model catalog health read returned a non-200 status", {
        httpStatus: Number.isInteger(health?.status) ? health.status : null,
      });
    }
    let healthBody;
    try {
      healthBody = await health.json();
    } catch {
      fail("model_catalog_health_invalid", "Local model catalog health response is not valid JSON");
    }
    if (healthBody?.catalog_ready !== true) {
      fail("model_catalog_not_ready", "Local model catalog did not become ready", {
        catalogReady: false,
      });
    }
    return Object.freeze({
      ok: true,
      method: "GET",
      endpoint: MODEL_ENDPOINT,
      httpStatus: 200,
      catalogReady: true,
      readOnly: true,
      requestCount: modelRequestCount,
      readinessPolls,
    });
  } catch (error) {
    if (error instanceof ModelCatalogWarmupError) throw error;
    const timedOut = controller.signal.aborted || error?.name === "AbortError";
    fail(timedOut ? "model_catalog_warmup_timeout" : "model_catalog_transport_failed",
      timedOut ? "Local model catalog warm-up timed out" : "Local model catalog warm-up transport failed",
      { httpStatus: modelStatus });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_READINESS_POLL_INTERVAL_MS,
  DEFAULT_BASE_URL,
  HEALTH_ENDPOINT,
  MODEL_ENDPOINT,
  ModelCatalogWarmupError,
  warmLocalModelCatalog,
};

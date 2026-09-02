const DEFAULT_BASE_URL = "http://127.0.0.1:17841";
const MODEL_ENDPOINT = "/v1/models?client_version=0.146.1";
const HEALTH_ENDPOINT = "/healthz";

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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let modelStatus = null;
  try {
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
      requestCount: 1,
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
  DEFAULT_BASE_URL,
  HEALTH_ENDPOINT,
  MODEL_ENDPOINT,
  ModelCatalogWarmupError,
  warmLocalModelCatalog,
};

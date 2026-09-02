const assert = require("node:assert/strict");
const test = require("node:test");

const {
  HEALTH_ENDPOINT,
  MODEL_ENDPOINT,
  ModelCatalogWarmupError,
  warmLocalModelCatalog,
} = require("../electron/model-catalog-warmup.cjs");

const SECRET = "Bearer codex-secret-never-record";

function response(status, body = null) {
  return {
    status,
    json: async () => body,
  };
}

function readyHealth(overrides = {}) {
  return {
    status: "ok",
    provider_ready: true,
    browser_ready: true,
    account_ready: true,
    catalog_ready: true,
    ...overrides,
  };
}

test("model catalog warm-up performs one authenticated read and verifies catalog health", async () => {
  const calls = [];
  const result = await warmLocalModelCatalog({
    authorization: SECRET,
    timeoutMs: 1_000,
    fetchImpl: async (url, options) => {
      calls.push({ url, method: options.method, authorization: options.headers?.authorization ?? null });
      if (url.endsWith(MODEL_ENDPOINT)) return response(200);
      return response(200, readyHealth());
    },
  });
  assert.deepEqual(result, {
    ok: true,
    method: "GET",
    endpoint: MODEL_ENDPOINT,
    httpStatus: 200,
    catalogReady: true,
    readOnly: true,
    requestCount: 1,
    readinessPolls: 1,
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(call => call.method), ["GET", "GET", "GET"]);
  assert.equal(calls[0].authorization, null);
  assert.equal(calls[1].authorization, SECRET);
  assert.equal(calls[2].authorization, null);
  assert.equal(JSON.stringify(result).includes("codex-secret"), false);
});

test("model catalog warm-up rejects missing credentials before transport", async () => {
  let calls = 0;
  await assert.rejects(warmLocalModelCatalog({
    authorization: "",
    fetchImpl: async () => { calls += 1; },
  }), error => {
    assert.ok(error instanceof ModelCatalogWarmupError);
    assert.equal(error.code, "model_catalog_credentials_missing");
    assert.equal(String(error).includes("secret"), false);
    return true;
  });
  assert.equal(calls, 0);
});

for (const status of [401, 403, 503]) {
  test(`model catalog warm-up fails closed for HTTP ${status}`, async () => {
    let calls = 0;
    await assert.rejects(warmLocalModelCatalog({
      authorization: SECRET,
      fetchImpl: async url => {
        calls += 1;
        return url.endsWith(MODEL_ENDPOINT) ? response(status) : response(200, readyHealth());
      },
    }), error => {
      assert.ok(error instanceof ModelCatalogWarmupError);
      assert.equal(error.code, "model_catalog_http_failed");
      assert.deepEqual(error.details, { httpStatus: status });
      assert.equal(JSON.stringify(error).includes("codex-secret"), false);
      return true;
    });
    assert.equal(calls, 2);
  });
}

test("model catalog warm-up fails closed when health remains catalog false", async () => {
  let calls = 0;
  await assert.rejects(warmLocalModelCatalog({
    authorization: SECRET,
    fetchImpl: async url => {
      calls += 1;
      if (url.endsWith(MODEL_ENDPOINT)) return response(200);
      return calls === 1 ? response(200, readyHealth()) : response(200, readyHealth({ catalog_ready: false }));
    },
  }), error => {
    assert.ok(error instanceof ModelCatalogWarmupError);
    assert.equal(error.code, "model_catalog_not_ready");
    assert.deepEqual(error.details, { catalogReady: false });
    return true;
  });
  assert.equal(calls, 3);
});

test("model catalog warm-up timeout is bounded and redacts credentials", async () => {
  await assert.rejects(warmLocalModelCatalog({
    authorization: SECRET,
    timeoutMs: 10,
    fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        const error = new Error(`Abort ${SECRET}`);
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }),
  }), error => {
    assert.ok(error instanceof ModelCatalogWarmupError);
    assert.equal(error.code, "model_catalog_warmup_timeout");
    assert.equal(JSON.stringify(error).includes("codex-secret"), false);
    assert.equal(String(error).includes("codex-secret"), false);
    return true;
  });
});

test("model catalog warm-up waits through connection refusal and sends one model request", async () => {
  const calls = [];
  let refused = 2;
  const result = await warmLocalModelCatalog({
    authorization: SECRET,
    timeoutMs: 1_000,
    readinessPollIntervalMs: 1,
    fetchImpl: async (url, options) => {
      calls.push({ url, authorization: options.headers?.authorization ?? null });
      if (url.endsWith(HEALTH_ENDPOINT) && refused > 0) {
        refused -= 1;
        throw new TypeError("connect ECONNREFUSED 127.0.0.1:17841");
      }
      if (url.endsWith(MODEL_ENDPOINT)) return response(200);
      return response(200, readyHealth());
    },
  });
  assert.equal(result.readinessPolls, 3);
  assert.equal(result.requestCount, 1);
  assert.equal(calls.filter(call => call.url.endsWith(MODEL_ENDPOINT)).length, 1);
  assert.equal(calls.filter(call => call.authorization === SECRET).length, 1);
});

test("model catalog warm-up waits for delayed provider readiness before one model request", async () => {
  const calls = [];
  let healthPolls = 0;
  const result = await warmLocalModelCatalog({
    authorization: SECRET,
    timeoutMs: 1_000,
    readinessPollIntervalMs: 1,
    fetchImpl: async (url, options) => {
      calls.push({ url, authorization: options.headers?.authorization ?? null });
      if (url.endsWith(MODEL_ENDPOINT)) return response(200);
      healthPolls += 1;
      return response(200, readyHealth({ provider_ready: healthPolls >= 3 }));
    },
  });
  assert.equal(result.readinessPolls, 3);
  assert.equal(result.requestCount, 1);
  assert.equal(calls.filter(call => call.url.endsWith(MODEL_ENDPOINT)).length, 1);
});

for (const [label, health] of [
  ["provider", { provider_ready: false }],
  ["browser", { browser_ready: false }],
  ["account", { account_ready: false }],
]) {
  test(`model catalog start readiness fails closed while ${label} remains false`, async () => {
    let modelCalls = 0;
    await assert.rejects(warmLocalModelCatalog({
      authorization: SECRET,
      timeoutMs: 20,
      readinessPollIntervalMs: 1,
      fetchImpl: async url => {
        if (url.endsWith(MODEL_ENDPOINT)) modelCalls += 1;
        return response(200, readyHealth(health));
      },
    }), error => error instanceof ModelCatalogWarmupError
      && error.code === "model_catalog_warmup_timeout"
      && !JSON.stringify(error).includes("codex-secret"));
    assert.equal(modelCalls, 0);
  });
}

test("model catalog start readiness fails closed on persistent non-200 health", async () => {
  let modelCalls = 0;
  await assert.rejects(warmLocalModelCatalog({
    authorization: SECRET,
    timeoutMs: 20,
    readinessPollIntervalMs: 1,
    fetchImpl: async url => {
      if (url.endsWith(MODEL_ENDPOINT)) modelCalls += 1;
      return response(503);
    },
  }), error => error instanceof ModelCatalogWarmupError
    && error.code === "model_catalog_warmup_timeout");
  assert.equal(modelCalls, 0);
});

test("model catalog start readiness rejects invalid health JSON without a model request", async () => {
  let modelCalls = 0;
  await assert.rejects(warmLocalModelCatalog({
    authorization: SECRET,
    timeoutMs: 1_000,
    readinessPollIntervalMs: 1,
    fetchImpl: async url => {
      if (url.endsWith(MODEL_ENDPOINT)) modelCalls += 1;
      return { status: 200, json: async () => { throw new SyntaxError("invalid JSON"); } };
    },
  }), error => {
    assert.ok(error instanceof ModelCatalogWarmupError);
    assert.equal(error.code, "model_catalog_health_invalid");
    assert.deepEqual(error.details, { phase: "start-readiness" });
    return true;
  });
  assert.equal(modelCalls, 0);
});

test("model catalog start readiness rejects an invalid poll interval", async () => {
  await assert.rejects(warmLocalModelCatalog({
    authorization: SECRET,
    timeoutMs: 100,
    readinessPollIntervalMs: 101,
    fetchImpl: async () => response(200, readyHealth()),
  }), error => error instanceof ModelCatalogWarmupError
    && error.code === "invalid_model_catalog_warmup_contract");
});

test("model catalog warm-up rejects non-local origins", async () => {
  await assert.rejects(warmLocalModelCatalog({
    authorization: SECRET,
    baseUrl: "https://example.com",
    fetchImpl: async () => response(200),
  }), error => error instanceof ModelCatalogWarmupError
    && error.code === "invalid_model_catalog_warmup_contract");
});

test("model catalog warm-up rejects a different loopback port", async () => {
  await assert.rejects(warmLocalModelCatalog({
    authorization: SECRET,
    baseUrl: "http://127.0.0.1:17842",
    fetchImpl: async () => response(200),
  }), error => error instanceof ModelCatalogWarmupError
    && error.code === "invalid_model_catalog_warmup_contract");
});

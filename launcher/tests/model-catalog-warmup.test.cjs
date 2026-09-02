const assert = require("node:assert/strict");
const test = require("node:test");

const {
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

test("model catalog warm-up performs one authenticated read and verifies catalog health", async () => {
  const calls = [];
  const result = await warmLocalModelCatalog({
    authorization: SECRET,
    timeoutMs: 1_000,
    fetchImpl: async (url, options) => {
      calls.push({ url, method: options.method, authorization: options.headers?.authorization ?? null });
      if (url.endsWith(MODEL_ENDPOINT)) return response(200);
      return response(200, { status: "ok", catalog_ready: true });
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
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.method), ["GET", "GET"]);
  assert.equal(calls[0].authorization, SECRET);
  assert.equal(calls[1].authorization, null);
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
      fetchImpl: async () => { calls += 1; return response(status); },
    }), error => {
      assert.ok(error instanceof ModelCatalogWarmupError);
      assert.equal(error.code, "model_catalog_http_failed");
      assert.deepEqual(error.details, { httpStatus: status });
      assert.equal(JSON.stringify(error).includes("codex-secret"), false);
      return true;
    });
    assert.equal(calls, 1);
  });
}

test("model catalog warm-up fails closed when health remains catalog false", async () => {
  let calls = 0;
  await assert.rejects(warmLocalModelCatalog({
    authorization: SECRET,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? response(200) : response(200, { catalog_ready: false });
    },
  }), error => {
    assert.ok(error instanceof ModelCatalogWarmupError);
    assert.equal(error.code, "model_catalog_not_ready");
    assert.deepEqual(error.details, { catalogReady: false });
    return true;
  });
  assert.equal(calls, 2);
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

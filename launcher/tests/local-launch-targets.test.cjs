const test = require("node:test");
const assert = require("node:assert/strict");
const {
  TRUSTED_WORKBENCH_PORT,
  assertExactTrustedWorkbenchUrl,
  openTrustedWorkbench,
  resolveTrustedWorkbenchUrl,
  workbenchUrlFromHealth,
} = require("../electron/local-launch-targets.cjs");

function validResponse() {
  return {
    ok: true,
    url: "http://127.0.0.1:17842/healthz",
    headers: { get: () => "application/json; charset=utf-8" },
    async json() {
      return { status: "ok", service: "codex-web-workbench", port: TRUSTED_WORKBENCH_PORT };
    },
  };
}

test("AI Workbench opens only after its exact loopback health identity is verified", async () => {
  const fetches = [];
  const opens = [];
  const result = await openTrustedWorkbench({
    fetchImpl: async (url, options) => {
      fetches.push({ url, options });
      return validResponse();
    },
    openExternal: async url => { opens.push(url); },
  });
  assert.deepEqual(result, { url: "http://127.0.0.1:17842/" });
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, "http://127.0.0.1:17842/healthz");
  assert.equal(fetches[0].options.redirect, "error");
  assert.deepEqual(opens, ["http://127.0.0.1:17842/"]);
});

test("arbitrary URLs, ports, credentials, files, scripts, data and paths remain rejected", () => {
  for (const value of [
    "https://example.com/",
    "http://localhost:17842/",
    "http://127.0.0.1:17841/",
    "http://127.0.0.1:9999/",
    "http://user:pass@127.0.0.1:17842/",
    "file:///C:/Windows/System32/cmd.exe",
    "javascript:alert(1)",
    "data:text/html,hello",
    "http://127.0.0.1:17842/admin",
    "http://127.0.0.1:17842/%2e%2e/admin",
  ]) {
    assert.throws(() => assertExactTrustedWorkbenchUrl(value), /exact trusted loopback target/);
  }
});

test("Workbench health cannot redirect or select another local port", async () => {
  assert.throws(() => workbenchUrlFromHealth({
    status: "ok", service: "codex-web-workbench", port: 17_841,
  }), /health identity/);
  await assert.rejects(() => resolveTrustedWorkbenchUrl({
    fetchImpl: async () => ({ ...validResponse(), url: "http://127.0.0.1:9999/healthz" }),
  }), /health request failed/);
});

"use strict";
// In-memory execution of the actual BrowserHost method; no Electron, browser,
// credentials, model requests, process creation, or product storage writes.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const sourcePath = path.join(__dirname, "../electron/browser-host.cjs");
const source = fs.readFileSync(sourcePath, "utf8");
function fixture({ probeMs = 0, ready = true, afterProbe } = {}) {
  let now = 1000;
  const module = { exports: {} };
  const denied = new Proxy({}, { get() { return () => { throw Error("UNADMITTED_SIDE_EFFECT"); }; } });
  class ClockDate extends Date { static now() { return now; } }
  vm.runInNewContext(source, {
    module, Error, AggregateError, URL, Buffer, Date: ClockDate,
    setTimeout(fn, ms) { now += ms; queueMicrotask(fn); return 1; },
    clearTimeout() {},
    require(name) {
      assert(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
        "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs",
        "./browser-state.cjs"].includes(name), name);
      return denied;
    },
  }, { filename: sourcePath });
  const contents = { isDestroyed: () => false, getURL: () => "https://chatgpt.com/?temporary-chat=true" };
  const host = Object.assign(Object.create(module.exports.BrowserHost.prototype), {
    manualAuthSafeMode: true, state: { authState: "AUTH_READY" },
    view: { webContents: contents }, destroyed: false,
    async probeAuthentication() {
      now += probeMs;
      await Promise.resolve();
      afterProbe?.(host);
      return { authenticated: ready, status: ready ? "ready" : "loading" };
    },
  });
  return { host, elapsed: () => now - 1000 };
}
test("a successful probe strictly before the 8-second deadline is accepted", async () => {
  const f = fixture({ probeMs: 7999 });
  const result = await f.host.runSessionInspection(false);
  assert.equal(result.authenticated, true);
  assert.equal(result.temporary, true);
  assert.equal(f.elapsed(), 7999);
});
for (const probeMs of [8000, 8001, 15000]) {
  test("late authenticated probe cannot be accepted at " + probeMs + "ms", async () => {
    const f = fixture({ probeMs });
    await assert.rejects(f.host.runSessionInspection(false), /not ready after 8 seconds/);
    assert.equal(f.elapsed(), probeMs);
  });
}
test("an unready page retains the existing finite polling limit", async () => {
  const f = fixture({ ready: false });
  await assert.rejects(f.host.runSessionInspection(false), /not ready after 8 seconds/);
  assert.equal(f.elapsed(), 8000);
});
test("auth revocation during a probe is not replaced by timeout or success", async () => {
  const f = fixture({ probeMs: 9000, afterProbe(host) { host.state.authState = "MANUAL_AUTH_REQUIRED"; } });
  await assert.rejects(f.host.runSessionInspection(false), /Manual ChatGPT authentication/);
});
test("a replaced view during a probe is not replaced by timeout or success", async () => {
  const f = fixture({ probeMs: 9000, afterProbe(host) { host.view = { webContents: {} }; } });
  await assert.rejects(f.host.runSessionInspection(false), /session is not available/);
});


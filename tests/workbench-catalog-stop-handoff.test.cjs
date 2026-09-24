"use strict";
// New shutdown-boundary cases. Importing the previous fixture registers no old tests.
// Production handler/runner/transport execute; all OS/model/storage ports stay offline.
const test = require("node:test"), assert = require("node:assert/strict");
const { fixture } = require("./workbench-model-catalog-initialization.test.cjs");
const tick = () => new Promise(setImmediate);
const capture = promise => promise.then(() => ({ ok: true }), error => ({ ok: false, error }));
async function reached(f, name, collection = f.events) {
  for (let i = 0; i < 40 && !collection.includes(name); i++) await tick();
  assert(collection.includes(name), "did not reach " + name);
}
const count = (f, name) => f.lifecycle.filter(x => x === name).length;

test("stop retains one pending operation until catalog exit and drain, then closes once", async () => {
  const f = await fixture("concurrent"), request = f.submit();
  await reached(f, "model/list");
  const first = f.handle.stop(), again = f.handle.stop();
  let done = false; const observed = capture(first).then(value => { done = true; return value; });
  try {
    await tick();
    console.log("PENDING_STOP", JSON.stringify({ done, lifecycle: f.lifecycle, events: f.events }));
    assert.equal(done, false, "stop must not resolve while metadata is pending");
    assert.equal(count(f, "database.close"), 0);
    assert.equal(count(f, "workbench.stopped"), 0);
    assert.strictEqual(first, again, "reentry must retain the original close promise");
  } finally {
    f.releaseCatalog.resolve(); await observed; await again; await request;
  }
  assert.equal((await request).status, 409);
  assert.equal(f.events.includes("submitTurn"), false);
  assert.equal(count(f, "database.close"), 1);
  assert.equal(count(f, "workbench.stopped"), 1);
});

test("unconfirmed catalog close survives repeated stop and late exit without false completion", async () => {
  const f = await fixture("close-unknown");
  assert.equal((await f.submit()).status, 409);
  const original = await capture(f.runner.prepareModelCatalog());
  const first = f.handle.stop(), a = await capture(first), second = f.handle.stop(), b = await capture(second);
  console.log("UNKNOWN_STOP", JSON.stringify({ originalError: original.error?.message, a: a.ok, b: b.ok, lifecycle: f.lifecycle }));
  assert.equal(a.ok, false); assert.equal(b.ok, false);
  assert.strictEqual(first, second);
  assert.strictEqual(a.error, original.error); assert.strictEqual(b.error, original.error);
  assert.equal(count(f, "database.close"), 0); assert.equal(count(f, "workbench.stopped"), 0);
  f.exit.resolve(0); await tick();
  assert.strictEqual((await capture(f.handle.stop())).error, original.error);
  assert.equal(f.events.filter(x => x === "stdin.end").length, 1);
  assert.equal(f.events.filter(x => x === "spawn").length, 1);
});

test("settled catalog request error does not prevent a normal single shutdown", async () => {
  const f = await fixture("rpc-error");
  assert.equal((await f.submit()).status, 409);
  await f.handle.stop(); await f.handle.stop();
  assert.equal(count(f, "database.close"), 1); assert.equal(count(f, "workbench.stopped"), 1);
  assert.equal(f.events.includes("submitTurn"), false);
});

test("admission health recheck resumed after stop cannot enter manager submission", async () => {
  const f = await fixture("ready", { holdHealthAt: 2 }), request = f.submit();
  await reached(f, "health.wait", f.lifecycle);
  await f.handle.stop(); f.releaseHealth.resolve();
  const result = await request;
  console.log("STOPPED_ADMISSION", JSON.stringify({ status: result.status, events: f.events }));
  assert.equal(result.status, 409); assert.equal(f.events.includes("submitTurn"), false);
});

test("listener-close rejection stays the same failure on repeated stop", async () => {
  const error = new Error("offline listener close unconfirmed"), f = await fixture("ready", { stopError: error });
  const first = f.handle.stop(), a = await capture(first), second = f.handle.stop(), b = await capture(second);
  assert.equal(a.ok, false); assert.equal(b.ok, false);
  assert.strictEqual(first, second); assert.strictEqual(a.error, error); assert.strictEqual(b.error, error);
  assert.equal(count(f, "server.stop"), 1); assert.equal(count(f, "database.close"), 0);
  assert.equal(f.events.includes("spawn"), false);
});

test("idle shutdown never initializes a catalog merely to stop", async () => {
  const f = await fixture();
  const first = f.handle.stop(), second = f.handle.stop();
  await first; await second;
  assert.equal(f.events.includes("spawn"), false);
  assert.equal(count(f, "database.close"), 1);
});

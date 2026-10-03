"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { fixture } = require("./workbench-model-catalog-initialization.test.cjs");
const tick = () => new Promise(setImmediate);
test("Workbench waits for semantic cleanup before closing storage", async () => {
  const f = await fixture(); let release;
  const pending = new Promise(r => { release = r; });
  f.runner.waitForExecutionSettlement = () => pending;
  let done = false; const stop = f.handle.stop().then(() => { done = true; });
  await tick();
  try { assert.equal(done, false); assert.equal(f.lifecycle.includes("database.close"), false); }
  finally { release(); await stop; }
  assert.equal(f.lifecycle.filter(x => x === "database.close").length, 1);
  assert.equal(f.events.includes("spawn"), false);
});
test("unconfirmed semantic cleanup blocks storage close and retains original shutdown failure", async () => {
  const f = await fixture(), error = new Error("offline semantic close unconfirmed");
  f.runner.waitForExecutionSettlement = async () => { throw error; };
  const first = f.handle.stop(), second = f.handle.stop();
  assert.strictEqual(first, second); await assert.rejects(first, e => e === error);
  await assert.rejects(f.handle.stop(), e => e === error);
  assert.equal(f.lifecycle.includes("database.close"), false);
  assert.equal(f.lifecycle.includes("workbench.stopped"), false);
});

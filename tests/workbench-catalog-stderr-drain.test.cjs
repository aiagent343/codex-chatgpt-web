"use strict";
// Actual handler -> runner -> transport. Only stream/process/storage ports are offline.
const test = require('node:test'), assert = require('node:assert/strict');
const { fixture } = require('./workbench-model-catalog-initialization.test.cjs');
const capture = p => p.then(value => ({ value }), error => ({ error }));
test('stderr reader rejection is not successful EOF or catalog-close proof', async () => {
  const original = new Error('offline stderr read rejected');
  const f = await fixture('ready', { stderrReadError: original });
  const response = await f.submit();
  const preparation = await capture(f.runner.prepareModelCatalog());
  const stop = await capture(f.handle.stop());
  assert.equal(response.status, 409, 'must not submit after stderr failed to drain');
  assert.equal(f.events.includes('submitTurn'), false);
  assert(preparation.error instanceof AggregateError);
  const cause = preparation.error.errors[0];
  assert.equal(cause.message, 'App Server stderr stream did not reach EOF');
  assert.strictEqual(cause.cause, original);
  assert.strictEqual(stop.error, preparation.error);
  assert.strictEqual((await capture(f.handle.stop())).error, preparation.error);
  assert.equal((await f.submit()).status, 503, 'stopped listener must still refuse a new submission');
  assert.equal(f.events.filter(x => x === 'spawn').length, 1);
  assert.equal(f.events.filter(x => x === 'stdin.end').length, 1);
  assert.equal(f.lifecycle.includes('database.close'), false);
  await assert.rejects(f.runner.runTurn({}, () => {}, new AbortController().signal), /catalog|initializ|active/i);
});
test('stderr normal EOF still permits catalog admission and one shutdown', async () => {
  const f = await fixture();
  assert.equal((await f.submit()).status, 202);
  await f.handle.stop(); await f.handle.stop();
  assert.equal(f.events.filter(x => x === 'submitTurn').length, 1);
  assert.equal(f.events.filter(x => x === 'stdin.end').length, 1);
  assert.equal(f.lifecycle.filter(x => x === 'database.close').length, 1);
});

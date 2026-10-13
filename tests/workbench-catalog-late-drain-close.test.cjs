"use strict";
// Original catalog rejection is permanent for admission. Shutdown may only observe
// the same successful EOF/exit/drain after a deadline, never replay the request.
const test=require('node:test'),assert=require('node:assert/strict');
const {fixture}=require('./workbench-model-catalog-initialization.test.cjs');
const capture=p=>p.then(value=>({value}),error=>({error}));
test('late successful pipe drain permits shutdown but preserves failed catalog admission',async()=>{
  const f=await fixture('drain-pending',{closeTimerScaleMs:15});
  const first=await f.submit();
  assert.equal(first.status,409,'initial close deadline must still fail closed');
  const original=await capture(f.runner.prepareModelCatalog());
  assert(original.error instanceof AggregateError);
  assert.match(original.error.errors[0].message,/normal close is unconfirmed/);
  assert.match(original.error.errors[0].message,/stdinEnd=settled exit=0 stdoutRead=pending stderrRead=pending terminalError=false/,
    'timeout must distinguish actual process exit from pending output readers without protocol contents');
  assert.equal(f.runner.catalogPending,true);
  f.finishDrain();await new Promise(setImmediate);
  const second=await f.submit();assert.equal(second.status,409,'late cleanup cannot replay user admission');
  assert.strictEqual((await capture(f.runner.prepareModelCatalog())).error,original.error);
  const stopped=await capture(f.handle.stop());
  assert.equal(stopped.error,undefined,'complete original EOF/exit/drain must permit shutdown');
  await f.handle.stop();
  assert.equal(f.runner.catalogPending,true,'original failed admission remains quarantined');
  assert.strictEqual((await capture(f.runner.prepareModelCatalog())).error,original.error);
  await assert.rejects(f.runner.runTurn({},()=>{},new AbortController().signal),/catalog|initializ|active/i);
  assert.equal(f.events.filter(x=>x==='spawn').length,1);
  assert.equal(f.events.filter(x=>x==='model/list').length,1);
  assert.equal(f.events.filter(x=>x==='stdin.end').length,1,'settlement observation must not send EOF again');
  assert.equal(f.events.includes('submitTurn'),false);
  assert.equal(f.lifecycle.filter(x=>x==='database.close').length,1);
  assert.equal(f.lifecycle.filter(x=>x==='workbench.stopped').length,1);
});

test('exit alone cannot finish shutdown; a failed shutdown remains the original failure',async()=>{
  const f=await fixture('drain-pending',{closeTimerScaleMs:15});
  assert.equal((await f.submit()).status,409);
  const original=await capture(f.runner.prepareModelCatalog());
  const first=f.handle.stop();
  assert.strictEqual((await capture(first)).error,original.error);
  assert(f.events.includes('process.exit'));
  assert.equal(f.lifecycle.includes('database.close'),false);
  assert.equal(f.lifecycle.includes('workbench.stopped'),false);
  f.finishDrain();await new Promise(setImmediate);
  assert.strictEqual(f.handle.stop(),first,'an already failed shutdown must not silently become a new operation');
  assert.strictEqual((await capture(first)).error,original.error);
  assert.equal(f.runner.catalogPending,true);
  assert.equal(f.events.filter(x=>x==='stdin.end').length,1);
  assert.equal(f.events.filter(x=>x==='spawn').length,1);
  assert.equal(f.events.includes('submitTurn'),false);
});

test('complete drain with nonzero process exit cannot finish shutdown',async()=>{
  const f=await fixture('ready',{exitCode:1});
  assert.equal((await f.submit()).status,409);
  const original=await capture(f.runner.prepareModelCatalog());
  assert.match(original.error.errors[0].message,/did not exit successfully/);
  assert.strictEqual((await capture(f.handle.stop())).error,original.error);
  assert.equal(f.lifecycle.includes('database.close'),false);
  assert.equal(f.lifecycle.includes('workbench.stopped'),false);
  assert.equal(f.events.filter(x=>x==='stdin.end').length,1);
  assert.equal(f.events.filter(x=>x==='model/list').length,1);
  assert.equal(f.events.includes('submitTurn'),false);
});

"use strict";
const test=require('node:test'),assert=require('node:assert/strict');
const {fixture}=require('./workbench-model-catalog-initialization.test.cjs');
const missing={account:null,requiresOpenaiAuth:true};
test('early auth refusal waits past the old 2-second cutoff for actual output EOF, without another operation',async()=>{
  const f=await fixture('drain-pending',{accountResponse:missing});let drained=false;
  try{
    const first=f.submit();
    for(let i=0;i<40&&!f.events.includes('process.exit');i++)await new Promise(setImmediate);
    assert(f.events.includes('process.exit'));
    assert.throws(()=>f.runner.assertCatalogInitializationSettled(),/active|unconfirmed/);
    await assert.rejects(f.runner.runTurn({},()=>{},new AbortController().signal),/active|unconfirmed/);
    await new Promise(resolve=>setTimeout(resolve,2_100));
    f.finishDrain();drained=true;
    const response=await first;assert.equal(response.status,409);
    assert.equal((await response.json()).error.code,'codex_cli_authentication_required');
    f.runner.assertCatalogInitializationSettled();
    assert(f.timeoutDelays.includes(30_000));
    assert.equal(f.events.filter(x=>x==='spawn').length,1);
    assert.equal(f.events.filter(x=>x==='stdin.end').length,1);
    assert.equal(f.events.filter(x=>x==='account/read').length,1);
    assert(!f.events.includes('model/list'));assert(!f.events.includes('submitTurn'));
  }finally{if(!drained)f.finishDrain();await f.handle.stop();}
});
test('metadata close remains bounded and retains quarantine if output EOF misses the new window',async()=>{
  const f=await fixture('drain-pending',{accountResponse:missing,closeTimerScaleMs:15});let drained=false;
  try{
    const response=await f.submit();assert.equal(response.status,409);
    assert.equal((await response.json()).error.code,'codex_model_catalog_initialization_failed');
    assert(f.timeoutDelays.includes(30_000),'product must request the measured bounded metadata drain window');
    assert.throws(()=>f.runner.assertCatalogInitializationSettled(),/active|unconfirmed/);
    await assert.rejects(f.runner.runTurn({},()=>{},new AbortController().signal),/active|unconfirmed/);
    assert.equal((await f.submit()).status,409);
    assert.equal(f.events.filter(x=>x==='spawn').length,1);
    assert.equal(f.events.filter(x=>x==='stdin.end').length,1);
    f.finishDrain();drained=true;
    await f.runner.waitForCatalogInitializationSettlement();
    // Late cleanup permits shutdown only, never retrospectively clears admission.
    assert.throws(()=>f.runner.assertCatalogInitializationSettled(),/active|unconfirmed/);
    assert(!f.events.includes('submitTurn'));
  }finally{if(!drained)f.finishDrain();await f.handle.stop();}
});

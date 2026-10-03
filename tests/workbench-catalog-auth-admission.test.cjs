"use strict";
const test = require('node:test'), assert = require('node:assert/strict');
const {fixture} = require('./workbench-model-catalog-initialization.test.cjs');
const missing = {account:null,requiresOpenaiAuth:true};
test('missing required CLI account is explicit after confirmed cleanup, without metadata or turn replay', async()=>{
  const f=await fixture('ready',{accountResponse:missing});
  try {
    const a=await f.submit(), body=await a.json();
    assert.equal(a.status,409);
    assert.equal(body.error.code,'codex_cli_authentication_required');
    assert.match(body.error.message,/候选专用 Codex CLI/);
    assert.equal(f.events.includes('model/list'),false);
    assert.equal(f.events.includes('submitTurn'),false);
    f.runner.assertCatalogInitializationSettled();
    assert.equal((await f.submit()).status,409);
    assert.equal(f.events.filter(x=>x==='account/read').length,1);
    assert.equal(f.events.filter(x=>x==='spawn').length,1);
    assert.equal(f.events.filter(x=>x==='stdin.end').length,1);
  } finally { await f.handle.stop(); }
});
test('a provider that does not require OpenAI auth still needs the existing metadata and health checks',async()=>{
  const f=await fixture('health-stays-cold',{accountResponse:{account:null,requiresOpenaiAuth:false}});
  try {
    const a=await f.submit(); assert.equal(a.status,409);
    assert.equal((await a.json()).error.code,'codex_model_catalog_not_ready');
    assert(f.events.includes('model/list')); assert(!f.events.includes('submitTurn'));
  }finally{await f.handle.stop();}
});
test('malformed account response fails closed without guessing login status',async()=>{
  const f=await fixture('ready',{accountResponse:{}});
  try{
    const a=await f.submit();assert.equal(a.status,409);
    assert.equal((await a.json()).error.code,'codex_model_catalog_initialization_failed');
    assert(!f.events.includes('model/list'));assert(!f.events.includes('submitTurn'));
  }finally{await f.handle.stop();}
});
test('unconfirmed close stays a cleanup failure, not an actionable login-only failure',async()=>{
  const f=await fixture('close-unknown',{accountResponse:missing});
  try{
    const a=await f.submit();assert.equal(a.status,409);
    assert.equal((await a.json()).error.code,'codex_model_catalog_initialization_failed');
    assert.throws(()=>f.runner.assertCatalogInitializationSettled(),/unconfirmed|active/);
    assert(!f.events.includes('model/list'));assert(!f.events.includes('submitTurn'));
  }finally{await assert.rejects(f.handle.stop(),/unconfirmed/);}
});

"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const ts=require('../node_modules/typescript/lib/typescript.js');
const {fixture}=require('./workbench-model-catalog-initialization.test.cjs');
const source=fs.readFileSync(path.resolve(__dirname,'../src/workbench/logging.ts'),'utf8');
const exportsPort={};
vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,{
  exports:exportsPort,require:()=>({appendFileSync(){throw Error('No log filesystem writes');},ensureParentDirectory(){throw Error('No logger construction');}})
});
for(const mode of ['close-unknown','rpc-close-error'])test('catalog diagnostics retain bounded redacted causes without replay: '+mode,async()=>{
 const f=await fixture(mode,{redact:exportsPort.redactWorkbenchText,closeError:'stdin close token=DIAGNOSTIC_SECRET Bearer PRIVATE_VALUE '+ 'x'.repeat(2000)});
 try{
  assert.equal((await f.submit()).status,409);
  const entry=f.logs.find(x=>x.name==='codex.model_catalog_initialization_failed');
  assert(entry);assert.match(entry.fields.message,/shutdown is unconfirmed/);
  const causes=entry.fields.causes;
  assert(Array.isArray(causes),'Inner failure causes must survive the HTTP logger');
  assert.equal(causes.length,mode==='rpc-close-error'?2:1);
  if(mode==='rpc-close-error')assert.equal(causes[0],'App Server model catalog request failed');
  const close=causes.at(-1);assert.match(close,/stdin close/);assert.match(close,/REDACTED/);assert(close.length<=1020);
  assert(!JSON.stringify(entry).includes('DIAGNOSTIC_SECRET'));assert(!JSON.stringify(entry).includes('PRIVATE_VALUE'));
  assert.equal(entry.fields.blindReplayAllowed,false);
  assert.equal((await f.submit()).status,409);
  assert.equal(f.events.filter(x=>x==='spawn').length,1);assert(!f.events.includes('submitTurn'));
  f.exit.resolve(0);await Promise.resolve();
  await assert.rejects(f.runner.runTurn({},()=>{},new AbortController().signal),/catalog|initializ|active/i);
 }finally{await assert.rejects(f.handle.stop(),/unconfirmed/);}
});

'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {config}=require('./portable.cjs');
test('default data lives next to this program, not in LOCALAPPDATA',()=>{
 const c=config({LOCALAPPDATA:'C:\\Users\\example\\AppData\\Local'});
 assert.equal(c.data,path.resolve(__dirname,'data'));
 assert.equal(c.env.TEMP,path.join(c.data,'temp'));
 assert.equal(c.env.TMP,c.env.TEMP);
 assert(c.env.BUN_INSTALL_CACHE_DIR.startsWith(c.data+path.sep));
 assert(c.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH.startsWith(c.data+path.sep));
});
test('explicit absolute data override is retained',()=>{
 const c=config({ZLP_PORTABLE_DATA_DIR:'E:\\Test\\PrivateData',LOCALAPPDATA:'C:\\Users\\example'});
 assert.equal(c.data,path.resolve('E:\\Test\\PrivateData'));
 assert.equal(c.env.CODEX_WEB_GPT_WORKBENCH_HOME,path.join(c.data,'workbench'));
});
test('relative data overrides fail rather than silently using another drive',()=>{
 assert.throws(()=>config({ZLP_PORTABLE_DATA_DIR:'relative-folder'}),/absolute/);
});
test('inherited model and desktop overrides do not leak into portable mode',()=>{
 const c=config({CODEX_HOME:'C:\\Old',CODEX_WEB_GPT_MODEL_BROWSER_PROFILE:'C:\\OtherProfile',ELECTRON_RUN_AS_NODE:'1',NODE_OPTIONS:'--inspect'});
 assert.equal(c.env.CODEX_WEB_GPT_MODEL_BROWSER_PROFILE,undefined);
 assert.equal(c.env.ELECTRON_RUN_AS_NODE,undefined);
 assert.equal(c.env.NODE_OPTIONS,undefined);
 assert(c.env.CODEX_HOME.startsWith(c.data+path.sep));
});

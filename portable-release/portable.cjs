'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const ROOT=__dirname;
function hash(file){return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
function config(parent=process.env){
  const base=parent.ZLP_PORTABLE_DATA_DIR || path.join(ROOT, 'data');
  if(!path.isAbsolute(base)) throw Error('ZLP_PORTABLE_DATA_DIR must be absolute');
  const data=path.resolve(base),core=path.join(data,'core');
  const env={...parent};
  for(const key of Object.keys(env)) if(/^(CODEX_|CODEX_CHATGPT_WEB_|CODEX_WEB_GPT_)/.test(key))delete env[key];
  delete env.ELECTRON_RUN_AS_NODE;delete env.VITE_DEV_SERVER_URL;delete env.NODE_OPTIONS;
  Object.assign(env,{
    CODEX_CHATGPT_WEB_HOME:core,CODEX_HOME:path.join(core,'codex-cli'),
    CODEX_WEB_GPT_LAUNCHER_DATA_DIR:path.join(data,'launcher'),
    CODEX_WEB_GPT_WORKBENCH_HOME:path.join(data,'workbench'),
    CODEX_WEB_GPT_DESKTOP_CODEX_HOME:path.join(data,'desktop-isolated'),
    CODEX_WEB_GPT_CODEX_BIN:path.join(core,'codex-cli','.sandbox-bin','codex.exe'),
    CODEX_CHATGPT_WEB_BUN:path.join(ROOT,'app','resources','runtime','runtime','bun.exe'),
    CODEX_WEB_GPT_PROVIDER_PORT:'28841',CODEX_WEB_GPT_WORKBENCH_PORT:'28842',
    CODEX_WEB_GPT_DISABLE_AUTOSTART:'1',CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE:'1',
    TEMP:path.join(data,'temp'),TMP:path.join(data,'temp'),
    BUN_INSTALL_CACHE_DIR:path.join(data,'cache','bun-install'),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH:path.join(data,'cache','bun-transpiler'),
  });
  return {data,core,env,executable:path.join(ROOT,'app','Codex Web GPT.exe')};
}
function verify(){
  const manifest=JSON.parse(fs.readFileSync(path.join(ROOT,'PACKAGE-MANIFEST.json'),'utf8'));
  for(const item of manifest.files){
    const file=path.resolve(ROOT,item.file);
    if(!file.startsWith(ROOT+path.sep)||!fs.statSync(file).isFile()||hash(file)!==item.sha256)throw Error('Package bytes changed or missing: '+item.file);
  }
  return manifest;
}
function prepare(c,manifest){
  const marker=path.join(c.data,'portable-owner.json');
  if(fs.existsSync(c.data)&&!fs.existsSync(marker))throw Error('Existing data folder is not owned by this portable launcher; choose another ZLP_PORTABLE_DATA_DIR.');
  fs.mkdirSync(c.data,{recursive:true});
  if(!fs.existsSync(marker))fs.writeFileSync(marker,JSON.stringify({application:'ZhiLuoPanAI-Portable',schemaVersion:1})+'\n',{flag:'wx'});
  const owner=JSON.parse(fs.readFileSync(marker,'utf8'));
  if(owner.application!=='ZhiLuoPanAI-Portable'||owner.schemaVersion!==1)throw Error('Portable data ownership mismatch');
  for(const dir of [c.env.TEMP,c.env.BUN_INSTALL_CACHE_DIR,c.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH])fs.mkdirSync(dir,{recursive:true});
  const from=path.join(ROOT,'tools','codex.exe'),to=c.env.CODEX_WEB_GPT_CODEX_BIN;
  fs.mkdirSync(path.dirname(to),{recursive:true});
  if(!fs.existsSync(to))fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL);
  if(hash(to)!==manifest.codexSha256)throw Error('Existing managed Codex differs; data preserved without overwrite');
  const launcher=path.join(c.data,'launcher');fs.mkdirSync(launcher,{recursive:true});
  const state=path.join(launcher,'launcher-state.json');
  if(!fs.existsSync(state))fs.writeFileSync(state,JSON.stringify({version:1,language:'zh-CN',autoStart:false,keepRunningOnClose:false,browserMode:'ELECTRON_EMBEDDED',browserModePreferenceConfirmed:true})+'\n',{flag:'wx'});
}
async function main(args=process.argv.slice(2)){
  if(args.length>1||args.some(x=>!['--check','--smoke-test'].includes(x)))throw Error('Supported options: --check, --smoke-test');
  const manifest=verify(),c=config();
  if(args[0]==='--check'){console.log(JSON.stringify({verified:true,files:manifest.files.length,coreBuild:manifest.coreBuild,appAsarSha256:manifest.appAsarSha256,dataDirectory:c.data,launched:false}));return;}
  prepare(c,manifest);
  const smoke=args[0]==='--smoke-test';
  if(smoke)c.env.CODEX_WEB_GPT_SMOKE_FILE=path.join(c.data,'packaged-smoke.json');
  const logdir=path.join(c.data,'portable-logs');fs.mkdirSync(logdir,{recursive:true});
  const fd=fs.openSync(path.join(logdir,Date.now()+'.log'),'wx');
  const child=spawn(c.executable,smoke?['--launcher-smoke-test']:[],{cwd:ROOT,env:c.env,windowsHide:smoke,stdio:['ignore',fd,fd]});
  await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>{fs.closeSync(fd);code===0&&!signal?resolve():reject(Error('Launcher exited with code '+code+' signal '+signal));});});
  if(smoke){const receipt=JSON.parse(fs.readFileSync(c.env.CODEX_WEB_GPT_SMOKE_FILE,'utf8'));if(!receipt.ok||!receipt.runtimeVerified)throw Error('Smoke result incomplete');console.log(JSON.stringify(receipt));}
}
module.exports={config,verify,prepare};
if(require.main===module)main().catch(e=>{console.error(e.stack||e);process.exitCode=1;});

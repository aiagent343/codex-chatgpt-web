'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {META}=require('../electron/recovery-checkpoint.cjs');
const {inspectUnusedStorage,reconcileUnusedRuntime}=require('../electron/abandoned-runtime.cjs');
function fixture(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'dormant-documents-test-')),coreHome=root+'/core',workbenchRoot=root+'/workbench',userData=root+'/launcher',codexHome=coreHome+'/codex-cli';
 for(const dir of [userData,coreHome+'/runtime',workbenchRoot+'/artifacts/conversation/document',workbenchRoot+'/attachments',codexHome])fs.mkdirSync(dir,{recursive:true});
 const file=workbenchRoot+'/artifacts/conversation/document/report.pdf',content=Buffer.from('%PDF-1.7\nfixture only; not PDF quality evidence\n');fs.writeFileSync(file,content);
 const dbPath=workbenchRoot+'/workbench.sqlite',db=new DatabaseSync(dbPath);
 for(const [name,symbol]of [['database.ts','SCHEMA'],['mission/schema.ts','MISSION_SCHEMA']]){
  const source=fs.readFileSync(path.join(__dirname,'../../src/workbench',name),'utf8');db.exec(source.split('const '+symbol+' = `')[1].split('`;')[0]);
 }
 for(const [k,v]of Object.entries({...META,attachment_upload_schema_version:'1',new_conversation_cwd:root}))db.prepare('INSERT INTO workbench_meta VALUES (?,?)').run(k,v);
 db.prepare("INSERT INTO conversations(id,title,cwd,model,effort,status,created_at,updated_at) VALUES('conversation','fixture',?,'fixture','high','idle','2026-10-11T00:00:00Z','2026-10-11T00:00:00Z')").run(root);
 db.prepare("INSERT INTO artifacts(id,conversation_id,turn_id,type,filename,absolute_path,mime_type,size_bytes,sha256,status,managed_storage_id,verification_status,created_at,updated_at) VALUES('document','conversation','turn','pdf','report.pdf',?,'application/pdf',?,?,'ready','document','passed','2026-10-11T00:00:00Z','2026-10-11T00:00:00Z')").run(file,content.length,crypto.createHash('sha256').update(content).digest('hex'));db.close();
 for(const [name,tables]of Object.entries({'state_5.sqlite':['_sqlx_migrations','backfill_state','external_agent_config_imports','remote_control_enrollments','thread_dynamic_tools','thread_spawn_edges','threads'],'goals_1.sqlite':['_sqlx_migrations','thread_goal_continuation_deferrals','thread_goals'],'memories_1.sqlite':['_sqlx_migrations','jobs','stage1_outputs']})){
  const cli=new DatabaseSync(codexHome+'/'+name);for(const t of tables)cli.exec('CREATE TABLE '+t+'(id TEXT)');cli.close();
 }
 const marker=coreHome+'/runtime/launcher-supervisor.json';fs.writeFileSync(marker,JSON.stringify({version:1,ownerPid:10000001,daemonPid:10000002,tunnelPid:null,status:'ready',updatedAt:'2026-10-10T00:00:00Z'}));
 const config={mode:'browser-only',host:'127.0.0.1',port:28741};fs.writeFileSync(coreHome+'/config.json',JSON.stringify(config));
 const options={coreHome,userData,workbenchRoot,codexHome,config,browserMode:'ELECTRON_EMBEDDED',workbenchPort:28742,platform:'win32',app:{hasSingleInstanceLock:()=>true,getPath:()=>root+'/package/app.exe'},env:{CODEX_CHATGPT_WEB_HOME:coreHome,CODEX_WEB_GPT_LAUNCHER_DATA_DIR:userData,CODEX_WEB_GPT_WORKBENCH_HOME:workbenchRoot,CODEX_WEB_GPT_CODEX_HOME:codexHome},scan:async()=>{},reserve:async()=>async()=>{}};
 const edit=sql=>{const d=new DatabaseSync(dbPath);try{d.exec(sql);}finally{d.close();}};
 return {root,options,file,marker,dbPath,edit};
}
test('populated dormant document workspace preserves bytes and historical owner evidence',async()=>{
 const f=fixture(),before=fs.readFileSync(f.dbPath),file=fs.readFileSync(f.file),marker=fs.readFileSync(f.marker);
 const result=await reconcileUnusedRuntime(f.options);
 assert(result.recovered);assert.equal(result.businessOperationsReplayed,0);assert.equal(result.retained[0].historicalExitCode,null);
 assert(fs.readFileSync(result.retained[0].path).equals(marker));assert(fs.readFileSync(f.dbPath).equals(before));assert(fs.readFileSync(f.file).equals(file));
});
for(const [name,mutate]of [
 ['running conversation',f=>f.edit("UPDATE conversations SET status='running'")],
 ['stopping conversation',f=>f.edit("UPDATE conversations SET status='stopping'")],
 ['generating artifact',f=>f.edit("UPDATE artifacts SET status='generating'")],
 ['verifying artifact',f=>f.edit("UPDATE artifacts SET status='verifying'")],
 ['unverified ready artifact',f=>f.edit("UPDATE artifacts SET verification_status='pending'")],
 ['hash mismatch',f=>f.edit("UPDATE artifacts SET sha256='"+'0'.repeat(64)+"'")],
 ['wrong size',f=>f.edit('UPDATE artifacts SET size_bytes=size_bytes+1')],
 ['managed path escape',f=>f.edit("UPDATE artifacts SET absolute_path='C:/unbound/report.pdf'")],
 ['missing ready file',f=>fs.renameSync(f.file,f.file+'.held')],
 ['unregistered file',f=>fs.writeFileSync(f.options.workbenchRoot+'/artifacts/unknown.bin','x')],
 ['active CLI goal',f=>{const d=new DatabaseSync(f.options.codexHome+'/goals_1.sqlite');d.exec("INSERT INTO thread_goals VALUES('active')");d.close();}],
 ['unexpected CLI authentication',f=>fs.writeFileSync(f.options.codexHome+'/auth.json','{}')],
 ['pending attachment upload',f=>f.edit("INSERT INTO attachments(id,conversation_id,filename,stored_path,mime_type,size_bytes,sha256,status,upload_state,created_at,updated_at) VALUES('upload','conversation','a.pdf','x','application/pdf',0,'x','failed','writing','2026-10-11','2026-10-11')")],
])test('document restart refuses '+name+' without altering original ownership',()=>{
 const f=fixture();mutate(f);const marker=fs.readFileSync(f.marker),db=fs.readFileSync(f.dbPath);
 assert.throws(()=>inspectUnusedStorage(f.options));assert(fs.readFileSync(f.marker).equals(marker));assert(fs.readFileSync(f.dbPath).equals(db));
});
test('populated workspace still rejects live scoped execution before any storage recovery',async()=>{
 const f=fixture(),before=fs.readFileSync(f.marker);f.options.scan=async()=>{throw Error('live scoped process');};
 await assert.rejects(reconcileUnusedRuntime(f.options),/live scoped process/);assert(fs.readFileSync(f.marker).equals(before));
});
test('document mutation between the two observations cannot retire old ownership',async()=>{
 const f=fixture(),before=fs.readFileSync(f.marker);let calls=0;f.options.storage=opts=>{const r=inspectUnusedStorage(opts);if(++calls===1)f.edit("UPDATE conversations SET title='changed'");return r;};
 await assert.rejects(reconcileUnusedRuntime(f.options),/persistent state changed/);assert(fs.readFileSync(f.marker).equals(before));
});

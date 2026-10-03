"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { TABLES, META } = require("../electron/recovery-checkpoint.cjs");
const { reconcileUnusedRuntime, inspectUnusedStorage, assertProcessInventory } = require("../electron/abandoned-runtime.cjs");

function fixture(realSchema = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "abandoned-runtime-test-"));
  const coreHome = path.join(root, "core"), userData = path.join(root, "launcher"), workbenchRoot = path.join(root, "workbench");
  const codexHome = path.join(coreHome, "codex-cli"), runtime = path.join(coreHome, "runtime");
  for (const dir of [runtime, userData, codexHome, workbenchRoot, path.join(workbenchRoot, "artifacts"), path.join(workbenchRoot, "attachments")]) fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(workbenchRoot, "workbench.sqlite"), db = new DatabaseSync(dbPath);
  if (realSchema) {
    for (const [file, name] of [["database.ts", "SCHEMA"], ["mission/schema.ts", "MISSION_SCHEMA"]]) {
      const source = fs.readFileSync(path.join(__dirname, "../../src/workbench", file), "utf8");
      const sql = source.split(`const ${name} = \``)[1]?.split("`;")[0];
      assert(sql && !sql.includes("${")); db.exec(sql);
    }
  } else for (const table of TABLES) db.exec(`CREATE TABLE ${table} (${table === "workbench_meta" ? "key TEXT PRIMARY KEY,value TEXT" : table === "conversations" ? "id TEXT,status TEXT" : "id TEXT"})`);
  for (const [k, v] of Object.entries({ ...META, attachment_upload_schema_version: "1", new_conversation_cwd: root })) db.prepare("INSERT INTO workbench_meta VALUES (?,?)").run(k, v);
  if (!realSchema) db.exec("INSERT INTO conversations VALUES ('empty-conversation','idle')"); db.close();
  const cliSchemas = {
    "state_5.sqlite": ["_sqlx_migrations", "backfill_state", "external_agent_config_imports", "remote_control_enrollments", "thread_dynamic_tools", "thread_spawn_edges", "threads"],
    "goals_1.sqlite": ["_sqlx_migrations", "thread_goal_continuation_deferrals", "thread_goals"],
    "memories_1.sqlite": ["_sqlx_migrations", "jobs", "stage1_outputs"],
  };
  for (const [name, tables] of Object.entries(cliSchemas)) {
    const cli = new DatabaseSync(path.join(codexHome, name));
    for (const table of tables) cli.exec(`CREATE TABLE ${table}(id TEXT${realSchema && table === "threads" ? ",rollout_path TEXT" : ""})`); cli.close();
  }
  const markers = [path.join(runtime, "launcher-supervisor.json"), path.join(runtime, "launcher-browser.json")];
  fs.writeFileSync(markers[0], JSON.stringify({ version: 1, ownerPid: 10000001, daemonPid: 10000002, tunnelPid: null, status: "ready", updatedAt: "2026-09-28T00:00:00Z" }));
  fs.writeFileSync(markers[1], JSON.stringify({ version: 1, kind: "codex-web-gpt-launcher", pid: 10000001,
    browserMode: "ELECTRON_EMBEDDED", surfaceId: "old-surface", createdAt: "2026-09-28T00:00:00Z", endpoint: "http://127.0.0.1:54625", control: { endpoint: "http://127.0.0.1:54626", token: "private-fixture" } }));
  const before = markers.map(f => fs.readFileSync(f));
  const calls = [];
  const options = { app: { hasSingleInstanceLock: () => true, getPath: () => path.join(root, "package", "Codex Web GPT.exe") },
    coreHome, userData, workbenchRoot, codexHome, browserMode: "ELECTRON_EMBEDDED", workbenchPort: 28742,
    config: { mode: "browser-only", host: "127.0.0.1", port: 28741 }, platform: "win32",
    env: { CODEX_CHATGPT_WEB_HOME: coreHome, CODEX_WEB_GPT_LAUNCHER_DATA_DIR: userData,
      CODEX_WEB_GPT_WORKBENCH_HOME: workbenchRoot, CODEX_WEB_GPT_CODEX_HOME: codexHome },
    scan: async () => { calls.push("scan"); }, reserve: async ports => { calls.push(["reserve", ...ports]); return async () => { calls.push("release"); }; } };
  fs.writeFileSync(path.join(coreHome, "config.json"), JSON.stringify(options.config));
  const update = (file, sql) => { const edit = new DatabaseSync(file); try { edit.exec(sql); } finally { edit.close(); } };
  return { root, options, markers, before, calls, update, dbPath,
    retained: () => fs.readdirSync(runtime).filter(n => n.includes(".unconfirmed-")),
    unchanged() { markers.forEach((f, i) => assert(fs.readFileSync(f).equals(before[i]))); assert.equal(this.retained().length, 0); } };
}

function dormantFixture() {
  const f = fixture(true), db = new DatabaseSync(f.dbPath), at = "2026-09-29T00:00:00.000Z";
  const hash = value => require("node:crypto").createHash("sha256").update(value).digest("hex");
  const journal = []; let previous = null;
  db.exec("PRAGMA foreign_keys=ON");
  f.rollouts = [];
  for (const [i, terminal] of ["task_complete", "turn_aborted"].entries()) {
    const id = `history-${i}`, thread = `${id}-thread`, turn = `${id}-turn`, step = `${id}-step`;
    db.prepare("INSERT INTO conversations(id,title,cwd,model,effort,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(id,"offline",f.root,"offline","low","error",at,at);
    db.prepare("INSERT INTO missions(id,conversation_id,title,goal,status,lease_expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(id,id,"offline","no business","WAITING_USER",at,at,at);
    db.prepare("INSERT INTO mission_steps(id,mission_id,ordinal,kind,title,objective,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(step,id,1,"WORK","offline","no business","WAITING_USER",at);
    db.prepare("INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,codex_turn_id,ended_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id+"-attempt",id,step,1,"FAILED_RECOVERABLE","codex",thread,turn,at);
    db.prepare("INSERT INTO dispatch_attempts(id,thread_id,acceptance_lineage_id,work_turn_ordinal,dispatch_key,transport,payload_digest,state,transition_history_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(id+"-dispatch",thread,id,1,id,"exec_json",hash(id),"SETTLED","[]",at,at);
    db.prepare("INSERT INTO work_turn_sequences(id,workflow_run_id,thread_id,acceptance_lineage_id,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run(id+"-sequence",id,thread,id,at,at);
    db.prepare("INSERT INTO sequenced_work_turns(id,sequence_id,ordinal,origin,dispatch_attempt_id,created_at) VALUES(?,?,?,?,?,?)")
      .run(id+"-work-turn",id+"-sequence",1,"EXTERNAL_HUMAN",id+"-dispatch",at);
    const rollout = path.join(f.options.codexHome,"sessions","2026","09","29",`${thread}.jsonl`);
    fs.mkdirSync(path.dirname(rollout),{recursive:true});
    fs.writeFileSync(rollout,[
      {type:"session_meta",payload:{id:thread,cli_version:"0.146.1"}},
      {type:"event_msg",payload:{type:"task_started",turn_id:turn}},
      {type:"response_item",payload:{type:"message",role:"user",content:[]}},
      {type:"world_state",payload:{}},
      {type:"turn_context",payload:{turn_id:turn}},
      {type:"event_msg",payload:{type:"token_count"}},
      {type:"event_msg",payload:{type:terminal,turn_id:turn}},
    ].map(row=>JSON.stringify({...row,timestamp:at})).join("\n")+"\n");
    f.rollouts.push(rollout);
    const cli = new DatabaseSync(path.join(f.options.codexHome,"state_5.sqlite"));
    cli.prepare("INSERT INTO threads(id,rollout_path) VALUES(?,?)").run(thread,rollout); cli.close();
    db.prepare("INSERT INTO session_links(conversation_id,codex_thread_id,rollout_path,resumable,imported,cli_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(id,thread,i===0?null:rollout,1,0,"0.146.1",at,at);
    db.prepare("INSERT INTO messages(id,conversation_id,seq,event_type,content,created_at) VALUES(?,?,?,?,?,?)")
      .run(id+"-message",id,1,"ERROR","offline terminal failure",at);
    const raw=JSON.stringify({schemaVersion:1,sequence:i+1,previousRecordHash:previous});
    db.prepare("INSERT INTO mission_checkpoints(id,sequence,mission_id,attempt_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id+"-checkpoint",i+1,id,id+"-attempt","MISSION_STATE_CHANGE","{}",hash("{}"),at,0);
    db.prepare("INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)")
      .run(i+1,id+"-checkpoint",raw,hash(raw),previous,at,at);
    journal.push(raw); previous=hash(raw);
  }
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length,0); db.close();
  f.journal=path.join(f.options.workbenchRoot,"mission-recovery.jsonl");
  fs.writeFileSync(f.journal,journal.join("\n")+"\n");
  return f;
}

function settledToolFixture() {
  const f=dormantFixture(),db=new DatabaseSync(f.dbPath),at="2026-09-29T00:00:00.000Z";
  const hash=v=>require("node:crypto").createHash("sha256").update(v).digest("hex");
  db.exec("PRAGMA foreign_keys=ON");
  f.toolIds=[];
  for(let i=0;i<2;i++){
    const id=`history-${i}`,op=id+"-operation",call=id+"-call",item="fixture-run:"+call;
    const input=JSON.stringify({command:"Get-Content -LiteralPath .\\fixture.txt -Raw"});
    const output=i===0?"read-only receipt\r\n":"head\ncontent omitted in CLI only\ntail\r\n";
    const result=JSON.stringify({output,status:"completed",exitCode:0}),ih=hash(input);
    db.prepare(`INSERT INTO mission_operations(id,mission_id,step_id,attempt_id,operation_key,tool_name,
      canonical_input_hash,safety_class,status,input_json,output_json,output_hash,expected_effect_json,
      observed_effect_json,dispatch_started_at,completed_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(op,id,id+"-step",id+"-attempt",id+"-step:shell_command:"+ih,"shell_command",ih,"READ_ONLY","COMPLETED",
        input,result,hash(result),JSON.stringify({relayCallId:call}),JSON.stringify({codexItemId:call,codexExecutionCommand:"pwsh fixture"}),at,at,at,at);
    for(const [n,type] of ["TOOL_CALL","TOOL_OUTPUT"].entries())db.prepare(`INSERT INTO messages
      (id,conversation_id,seq,event_type,item_id,role,content,created_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(id+"-tool-message-"+n,id,n+2,type,item,"tool","offline fixture",at);
    db.prepare(`INSERT INTO tool_calls(id,conversation_id,message_id,codex_item_id,name,command,status,exit_code,started_at,completed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id+"-tool",id,id+"-tool-message-0",item,"shell_command","pwsh fixture","completed",0,at,at);
    db.prepare("INSERT INTO tool_outputs(id,tool_call_id,conversation_id,content,exit_code,created_at) VALUES(?,?,?,?,?,?)")
      .run(id+"-output",id+"-tool",id,output.replace(/\r\n/g,"\n"),0,at);
    const rows=fs.readFileSync(f.rollouts[i],"utf8").trim().split("\n").map(JSON.parse);
    rows.splice(5,0,
      {timestamp:at,type:"response_item",payload:{type:"function_call",name:"shell_command",call_id:call,arguments:input}},
      {timestamp:at,type:"response_item",payload:{type:"function_call_output",call_id:call,
        output:"Exit code: 0\nWall time: 0.1 seconds\nOutput:\n"+(i===0?output:"head\n…8 tokens truncated…\ntail\r\n")}});
    if(i===0){
      db.exec("UPDATE missions SET status='COMPLETED' WHERE id='history-0'; UPDATE mission_steps SET status='COMPLETED' WHERE mission_id='history-0'; UPDATE mission_attempts SET status='SUCCEEDED' WHERE mission_id='history-0'");
      db.prepare(`INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,
        codex_turn_id,ended_at,recovery_from_attempt_id) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(id+"-verifier",id,id+"-step",2,"SUCCEEDED","mission-verifier",id+"-thread",null,at,id+"-attempt");
      db.prepare(`INSERT INTO mission_verification_results(id,mission_id,step_id,status,criteria_json,evidence_json,created_at,fencing_token)
        VALUES(?,?,?,?,?,?,?,?)`).run(id+"-verification",id,id+"-step","PASS","{}","[]",at,0);
      rows.push(...[
        {type:"event_msg",payload:{type:"thread_settings_applied",thread_settings:{}}},
        {type:"event_msg",payload:{type:"task_started",turn_id:"legacy-verifier-turn"}},
        {type:"turn_context",payload:{turn_id:"legacy-verifier-turn"}},
        {type:"response_item",payload:{type:"message",role:"assistant",content:[]}},
        {type:"event_msg",payload:{type:"task_complete",turn_id:"legacy-verifier-turn"}},
      ].map(r=>({...r,timestamp:at})));
    }
    fs.writeFileSync(f.rollouts[i],rows.map(JSON.stringify).join("\n")+"\n");f.toolIds.push(call);
  }
  db.prepare(`INSERT INTO missions(id,conversation_id,title,goal,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`)
    .run("queued-unused","history-1","offline","never dispatched","QUEUED",at,at);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length,0);db.close();
  f.editRollout=(index,edit)=>{
    const rows=fs.readFileSync(f.rollouts[index],"utf8").trim().split("\n").map(JSON.parse);
    edit(rows);fs.writeFileSync(f.rollouts[index],rows.map(JSON.stringify).join("\n")+"\n");
  };
  return f;
}

function nativePatchHistoryFixture() {
  const f=dormantFixture(),db=new DatabaseSync(f.dbPath),id='history-0',op=id+'-patch',call=id+'-patch-call';
  const at=n=>`2026-09-29T00:00:00.${String(n).padStart(3,'0')}Z`;
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const patch='*** Begin Patch\n*** Add File: created.txt\n+原生历史结果\n+value=101\n*** End Patch';
  const content='原生历史结果\nvalue=101\n',input=JSON.stringify({input:patch}),ih=hash(input),item='fixture-run:'+call;
  f.patchFile=path.join(f.root,'created.txt');fs.writeFileSync(f.patchFile,content,{flag:'wx'});
  db.prepare('UPDATE mission_attempts SET started_at=?,ended_at=?,request_id=?,failure_class=?,failure_code=?,failure_summary=? WHERE id=?')
    .run(at(0),at(12),'app-server-approval:fixture','WORKBENCH_PROCESS_LOST','durable_work_turn_recovery_blocked',
      'WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:codex_model_provider_failure',id+'-attempt');
  db.prepare(`INSERT INTO mission_operations(id,mission_id,step_id,attempt_id,operation_key,tool_name,canonical_input_hash,
    safety_class,status,input_json,output_json,expected_effect_json,observed_effect_json,created_at,updated_at,version)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(op,id,id+'-step',id+'-attempt',id+'-step:apply_patch:'+ih,'apply_patch',ih,
      'VERIFIABLE_SIDE_EFFECT','PREPARED',input,'null',JSON.stringify({relayCallId:call}),JSON.stringify({codexItemId:call}),at(2),at(5),2);
  db.prepare(`INSERT INTO messages(id,conversation_id,seq,event_type,item_id,role,content,metadata_json,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(id+'-patch-message',id,2,'TOOL_CALL',item,'tool','Apply the requested file change',
      JSON.stringify({name:'apply_patch',status:'in_progress'}),at(6));
  db.prepare(`INSERT INTO tool_calls(id,conversation_id,message_id,codex_item_id,name,command,status,started_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(id+'-patch-tool',id,id+'-patch-message',item,'apply_patch','Apply the requested file change','in_progress',at(6));
  const history=[
    {from:null,to:'PREPARED',at:at(0),evidence:null},
    {from:'PREPARED',to:'DISPATCHING',at:at(0),evidence:{sendAuthorized:true,transport:'exec_json',workflowRunId:id,physicalSendBoundary:true}},
    {from:'DISPATCHING',to:'ACKNOWLEDGED',at:at(0),evidence:{threadStarted:true,observedThreadId:id+'-thread'}},
    {from:'ACKNOWLEDGED',to:'TERMINAL',at:at(10),evidence:{reason:'App Server side-effect operation requires an exact Approval',failed:true}},
    {from:'TERMINAL',to:'SETTLED',at:at(11),evidence:{failed:true,blindReplayAllowed:false}},
  ];
  db.prepare('UPDATE dispatch_attempts SET evidence_json=?,transition_history_json=?,updated_at=?,version=6 WHERE id=?')
    .run(JSON.stringify(history[4].evidence),JSON.stringify(history),at(11),id+'-dispatch');
  const cps=[['TOOL_DECISION',at(2),{operationId:op,operationKey:id+'-step:apply_patch:'+ih,missionEvent:'TOOL_PREPARED',toolName:'apply_patch',safetyClass:'VERIFIABLE_SIDE_EFFECT',canonicalInputHash:ih}],
    ['MISSION_STATE_CHANGE',at(5),{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}]];
  const journal=fs.readFileSync(f.journal,'utf8').trim().split('\n');
  for(const [event,time,state] of cps){
    const seq=journal.length+1,cid=op+'-cp-'+seq,rawState=JSON.stringify(state),prev=hash(journal.at(-1));
    const raw=JSON.stringify({schemaVersion:1,sequence:seq,previousRecordHash:prev});
    db.prepare(`INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,operation_id,event_type,state_json,state_hash,created_at,fencing_token)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(cid,seq,id,id+'-step',id+'-attempt',op,event,rawState,hash(rawState),time,0);
    db.prepare(`INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at)
      VALUES(?,?,?,?,?,?,?)`).run(seq,cid,raw,hash(raw),prev,time,time);journal.push(raw);
  }
  db.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editPatchRollout=edit=>{const rs=fs.readFileSync(f.rollouts[0],'utf8').trim().split('\n').map(JSON.parse);edit(rs);fs.writeFileSync(f.rollouts[0],rs.map(JSON.stringify).join('\n')+'\n');};
  f.editPatchRollout(rs=>{
    rs[0].payload.cwd=f.root;const meta={turn_id:id+'-turn'};
    rs.splice(-1,0,{timestamp:at(4),type:'response_item',payload:{type:'custom_tool_call',name:'apply_patch',status:'completed',call_id:call,input:patch,internal_chat_message_metadata_passthrough:meta}},
      {timestamp:at(7),type:'event_msg',payload:{type:'patch_apply_end',call_id:call,turn_id:id+'-turn',success:true,status:'completed',stdout:'Success. Updated the following files:\nA created.txt\n',stderr:'',changes:{[f.patchFile]:{type:'add',content}}}},
      {timestamp:at(8),type:'response_item',payload:{type:'custom_tool_call_output',call_id:call,output:'Exit code: 0\nWall time: 0.2 seconds\nOutput:\nSuccess. Updated the following files:\nA created.txt\n',internal_chat_message_metadata_passthrough:meta}});
    rs.at(-1).timestamp=at(9);rs.at(-1).payload={type:'turn_aborted',turn_id:id+'-turn',reason:'interrupted'};
  });
  f.editPatchCheckpoint=edit=>{
    const db=new DatabaseSync(f.dbPath);
    for(const c of db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=?').all(op)){
      const s=JSON.parse(c.state_json);edit(s);const raw=JSON.stringify(s);
      db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
    }db.close();
  };
  return f;
}
test('native patch history retains PREPARED/UI in_progress and exact effect without replay',async()=>{
  const f=nativePatchHistoryFixture(),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.deepEqual({...db.prepare('SELECT status,output_json,dispatch_started_at,completed_at FROM mission_operations').get()},
    {status:'PREPARED',output_json:'null',dispatch_started_at:null,completed_at:null});
  assert.equal(db.prepare('SELECT status FROM tool_calls').get().status,'in_progress');db.close();
});
for(const [name,mutate] of [
  ['unknown ledger',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ['wrong safety',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT'")],
  ['fabricated ledger result',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}'")],
  ['invented dispatch time',f=>f.update(f.dbPath,'UPDATE mission_operations SET dispatch_started_at=created_at')],
  ['wrong version',f=>f.update(f.dbPath,'UPDATE mission_operations SET version=3')],
  ['active mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RECOVERING' WHERE id='history-0'")],
  ['unsettled dispatch',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE id='history-0-dispatch'")],
  ['dispatch error not bound',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET transition_history_json='[]' WHERE id='history-0-dispatch'")],
  ['foreign attempt failure',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='other' WHERE id='history-0-attempt'")],
  ['non App Server attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id='other' WHERE id='history-0-attempt'")],
  ['unbound checkpoint',f=>f.update(f.dbPath,'UPDATE mission_checkpoints SET operation_id=NULL WHERE operation_id IS NOT NULL')],
  ['wrong checkpoint correlation',f=>f.editPatchCheckpoint(s=>{if(s.missionEvent==='TOOL_EXECUTION_CORRELATED')s.codexItemId='foreign';})],
  ['contradictory UI complete',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0")],
  ['wrong UI message',f=>f.update(f.dbPath,"UPDATE messages SET content='other' WHERE event_type='TOOL_CALL'")],
  ['different current file',f=>fs.writeFileSync(f.patchFile,'changed')],
  ['missing current file',f=>fs.renameSync(f.patchFile,f.patchFile+'.retained')],
  ['different session cwd',f=>f.editPatchRollout(rs=>rs[0].payload.cwd=path.dirname(f.root))],
  ['missing native event',f=>f.editPatchRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='patch_apply_end'),1))],
  ['duplicate native event',f=>f.editPatchRollout(rs=>{const i=rs.findIndex(r=>r.payload.type==='patch_apply_end');rs.splice(i,0,rs[i]);})],
  ['wrong native call',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.call_id='foreign')],
  ['wrong native turn',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.turn_id='foreign')],
  ['native failed',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.success=false)],
  ['native unknown',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.status='unknown')],
  ['native stderr',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.stderr='error')],
  ['wrong native content',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.changes[f.patchFile].content='other')],
  ['extra native effect',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.changes[f.patchFile+'.other']={type:'add',content:'other'})],
  ['native update not add',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.changes[f.patchFile].type='update')],
  ['wrong patch input',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').payload.input+='other')],
  ['foreign tool namespace',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').payload.namespace='foreign')],
  ['foreign result turn',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call_output').payload.internal_chat_message_metadata_passthrough.turn_id='foreign')],
  ['missing native output',f=>f.editPatchRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),1))],
  ['duplicate native output',f=>f.editPatchRollout(rs=>{const i=rs.findIndex(r=>r.payload.type==='custom_tool_call_output');rs.splice(i,0,rs[i]);})],
  ['nonzero native output',f=>f.editPatchRollout(rs=>{const p=rs.find(r=>r.payload.type==='custom_tool_call_output').payload;p.output=p.output.replace('Exit code: 0','Exit code: 1');})],
  ['altered native output',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call_output').payload.output+='other')],
  ['claimed success terminal',f=>f.editPatchRollout(rs=>rs.at(-1).payload.type='task_complete')],
  ['unexplained terminal',f=>f.editPatchRollout(rs=>rs.at(-1).payload.reason='other')],
  ['missing terminal',f=>f.editPatchRollout(rs=>rs.pop())],
])test('native patch history refuses '+name,async()=>{
  const f=nativePatchHistoryFixture();mutate(f);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});

function completedNativePatchFixture() {
  const f=nativePatchHistoryFixture(),db=new DatabaseSync(f.dbPath),id='history-0',op=id+'-patch',call=id+'-patch-call';
  const at=n=>`2026-09-29T00:00:00.${String(n).padStart(3,'0')}Z`,hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const changes=[{path:f.patchFile,kind:{type:'add'},diff:fs.readFileSync(f.patchFile,'utf8')}],output=JSON.stringify({status:'completed',changes});
  const error={message:'stream disconnected before completion: fixture provider failure',codex_error_info:'other'};
  const reason='App Server turn did not complete safely (failed): '+JSON.stringify({message:error.message,codexErrorInfo:'other',additionalDetails:null});
  db.prepare('UPDATE mission_operations SET status=?,version=3,output_json=?,output_hash=?,observed_effect_json=?,completed_at=?,updated_at=? WHERE id=?')
    .run('COMPLETED',output,hash(output),JSON.stringify({codexItemId:call,changes,appServerStatus:'completed',nativeFileResultObserved:true,approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:id+'-turn'}),at(9),at(9),op);
  db.prepare('UPDATE mission_attempts SET ended_at=?,failure_summary=? WHERE id=?').run(at(14),'WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error',id+'-attempt');
  const d=db.prepare('SELECT * FROM dispatch_attempts WHERE id=?').get(id+'-dispatch'),h=JSON.parse(d.transition_history_json);
  h[3].at=at(12);h[3].evidence={reason,failed:true};h[4].at=at(13);
  db.prepare('UPDATE dispatch_attempts SET transition_history_json=?,updated_at=? WHERE id=?').run(JSON.stringify(h),at(13),d.id);
  db.prepare('UPDATE tool_calls SET status=?,exit_code=0,completed_at=? WHERE id=?').run('completed',at(10),id+'-patch-tool');
  db.prepare('INSERT INTO tool_outputs(id,tool_call_id,conversation_id,content,exit_code,created_at) VALUES(?,?,?,?,?,?)').run(id+'-patch-output',id+'-patch-tool',id,output,0,at(10));
  db.prepare('INSERT INTO messages(id,conversation_id,seq,event_type,item_id,role,content,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id+'-patch-output-message',id,3,'TOOL_OUTPUT','fixture-run:'+call,'tool',output,JSON.stringify({status:'completed',exitCode:0}),at(10));
  const cps=[['TOOL_DISPATCHED',{missionEvent:'NATIVE_FILE_RESULT_OBSERVED',operationId:op,codexItemId:call,status:'COMPLETED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
    ['TOOL_COMPLETED',{missionEvent:'NATIVE_FILE_RESULT_COMMITTED',operationId:op,status:'COMPLETED',outputHash:hash(output),toolResultCommitted:true,authoritative:true}]];
  const journal=fs.readFileSync(f.journal,'utf8').trim().split('\n');
  for(const [event,state] of cps){const seq=journal.length+1,cid=op+'-cp-'+seq,rawState=JSON.stringify(state),prev=hash(journal.at(-1)),raw=JSON.stringify({schemaVersion:1,sequence:seq,previousRecordHash:prev});
    db.prepare('INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,operation_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(cid,seq,id,id+'-step',id+'-attempt',op,event,rawState,hash(rawState),at(9),0);
    db.prepare('INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)')
      .run(seq,cid,raw,hash(raw),prev,at(9),at(9));journal.push(raw);}
  db.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editPatchRollout(rs=>{rs.at(-1).timestamp=at(11);rs.at(-1).payload={type:'task_complete',turn_id:id+'-turn',error};});
  f.editLedger=edit=>{const db=new DatabaseSync(f.dbPath),row=db.prepare('SELECT * FROM mission_operations WHERE id=?').get(op);edit(row);
    db.prepare('UPDATE mission_operations SET output_json=?,output_hash=?,observed_effect_json=? WHERE id=?').run(row.output_json,hash(row.output_json),row.observed_effect_json,op);db.close();};
  return f;
}
test('completed native patch history preserves committed result and exact effect without replay',async()=>{
  const f=completedNativePatchFixture(),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate] of [
  ['unknown status',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ['invented dispatch timestamp',f=>f.update(f.dbPath,'UPDATE mission_operations SET dispatch_started_at=created_at')],
  ['missing completed timestamp',f=>f.update(f.dbPath,'UPDATE mission_operations SET completed_at=NULL')],
  ['wrong version',f=>f.update(f.dbPath,'UPDATE mission_operations SET version=4')],
  ['wrong safety',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='READ_ONLY'")],
  ['unsettled dispatch',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE id='history-0-dispatch'")],
  ['foreign result thread',f=>f.editLedger(r=>{const v=JSON.parse(r.observed_effect_json);v.codexThreadId='foreign';r.observed_effect_json=JSON.stringify(v);})],
  ['approval claimed',f=>f.editLedger(r=>{const v=JSON.parse(r.observed_effect_json);v.approvalRequestObserved=true;r.observed_effect_json=JSON.stringify(v);})],
  ['missing native observation',f=>f.editLedger(r=>{const v=JSON.parse(r.observed_effect_json);delete v.nativeFileResultObserved;r.observed_effect_json=JSON.stringify(v);})],
  ['different ledger content',f=>f.editLedger(r=>{const v=JSON.parse(r.output_json);v.changes[0].diff='other';r.output_json=JSON.stringify(v);})],
  ['invented dispatch authority',f=>f.editPatchCheckpoint(s=>{if(s.missionEvent==='NATIVE_FILE_RESULT_OBSERVED')s.dispatchAuthorizationGranted=true;})],
  ['wrong committed hash',f=>f.editPatchCheckpoint(s=>{if(s.missionEvent==='NATIVE_FILE_RESULT_COMMITTED')s.outputHash='other';})],
  ['UI still in progress',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='in_progress'")],
  ['UI output missing',f=>f.update(f.dbPath,'DELETE FROM tool_outputs')],
  ['UI output changed',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='other'")],
  ['UI message changed',f=>f.update(f.dbPath,"UPDATE messages SET content='other' WHERE event_type='TOOL_OUTPUT'")],
  ['current effect changed',f=>fs.writeFileSync(f.patchFile,'other')],
  ['current effect absent',f=>fs.renameSync(f.patchFile,f.patchFile+'.retained')],
  ['native end missing',f=>f.editPatchRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='patch_apply_end'),1))],
  ['native end failed',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.success=false)],
  ['extra native effect',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.changes[f.patchFile+'.other']={type:'add',content:'other'})],
  ['native output missing',f=>f.editPatchRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),1))],
  ['foreign namespace',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').payload.namespace='foreign')],
  ['different terminal error',f=>f.editPatchRollout(rs=>rs.at(-1).payload.error.message='different')],
  ['aborted terminal',f=>f.editPatchRollout(rs=>rs.at(-1).payload={type:'turn_aborted',turn_id:'history-0-turn',reason:'interrupted'})],
  ['success terminal',f=>f.editPatchRollout(rs=>delete rs.at(-1).payload.error)],
])test('completed native patch history refuses '+name,async()=>{const f=completedNativePatchFixture();mutate(f);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();});

function failedReadOnlyFixture() {
  const f=settledToolFixture(),db=new DatabaseSync(f.dbPath),id="history-1",op=id+"-operation",call=id+"-call";
  const hash=v=>require("node:crypto").createHash("sha256").update(v).digest("hex");
  const at=n=>new Date(Date.parse("2026-09-29T00:00:00.000Z")+n).toISOString();
  const input=db.prepare("SELECT * FROM mission_operations WHERE id=?").get(op);
  const raw="fixture failure\r\n",output=JSON.stringify({output:raw,status:"failed",exitCode:1});
  db.prepare("UPDATE mission_operations SET status='FAILED',version=5,output_json=?,output_hash=?,observed_effect_json=?,created_at=?,dispatch_started_at=?,completed_at=NULL,updated_at=? WHERE id=?")
    .run(output,hash(output),JSON.stringify({codexItemId:call,codexExecutionCommand:"pwsh fixture",appServerStatus:"failed"}),at(1),at(3),at(6),op);
  db.prepare("UPDATE mission_attempts SET started_at=?,ended_at=?,failure_class=?,failure_code=?,failure_summary=? WHERE id=?")
    .run(at(0),at(10),"WORKBENCH_PROCESS_LOST","durable_work_turn_recovery_blocked",
      "WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error",id+"-attempt");
  db.prepare("UPDATE tool_calls SET status='failed',exit_code=1,started_at=?,completed_at=? WHERE id=?").run(at(2),at(8),id+"-tool");
  db.prepare("UPDATE tool_outputs SET content=?,exit_code=1,created_at=? WHERE id=?").run(raw.replace(/\r\n/g,"\n"),at(8),id+"-output");
  db.prepare("UPDATE messages SET content=?,metadata_json=?,created_at=? WHERE id=?")
    .run("pwsh fixture",JSON.stringify({name:"shell_command",status:"in_progress"}),at(2),id+"-tool-message-0");
  db.prepare("UPDATE messages SET content=?,metadata_json=?,created_at=? WHERE id=?")
    .run(raw.replace(/\r\n/g,"\n"),JSON.stringify({status:"failed",exitCode:1}),at(8),id+"-tool-message-1");
  const checkpoints=[
    ["TOOL_DECISION",{operationId:op,operationKey:input.operation_key,missionEvent:"TOOL_PREPARED",
      toolName:"shell_command",safetyClass:"READ_ONLY",canonicalInputHash:input.canonical_input_hash},1],
    ["MISSION_STATE_CHANGE",{missionEvent:"TOOL_EXECUTION_CORRELATED",operationId:op,codexItemId:call},2],
    ["MODEL_CONTINUATION",{operationId:op,status:"DISPATCHING",missionEvent:"TOOL_DISPATCH_STARTED",outputHash:null},3],
    ["TOOL_DISPATCHED",{operationId:op,status:"DISPATCHED",missionEvent:"TOOL_DISPATCHED",outputHash:null},4],
    ["MISSION_STATE_CHANGE",{missionEvent:"MISSION_RECOVERY_POLICY_APPLIED",schema_version:1,
      mission_event:"MISSION_RECOVERY_POLICY_APPLIED",failure_type:"TOOL_FAILURE",attempt_count:1,
      strategy_selected:"RETURN_RAW_TOOL_RESULT_TO_CODEX",result:"PASSTHROUGH",operation_id:op,output_hash:hash(output),
      failure_signature:"fixture.txt:TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION",same_thread_required:true,semantic_decision_owner:"CODEX"},7],
  ];
  const journal=fs.readFileSync(f.journal,"utf8").trim().split("\n");
  for(const [event,state,ms] of checkpoints){
    const seq=journal.length+1,cid=op+"-checkpoint-"+seq,text=JSON.stringify(state),prev=hash(journal.at(-1));
    const record=JSON.stringify({schemaVersion:1,sequence:seq,previousRecordHash:prev});
    db.prepare("INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,operation_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(cid,seq,id,id+"-step",id+"-attempt",op,event,text,hash(text),at(ms),0);
    db.prepare("INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)")
      .run(seq,cid,record,hash(record),prev,at(ms),at(ms));journal.push(record);
  }
  db.close();fs.writeFileSync(f.journal,journal.join("\n")+"\n");
  f.editRollout(1,rs=>{
    let after=false;
    for(const r of rs){
      if(r.payload.type==="function_call"){after=true;r.timestamp=at(2);r.payload.internal_chat_message_metadata_passthrough={turn_id:id+"-turn"};}
      else if(r.payload.type==="function_call_output"){
        r.timestamp=at(5);r.payload.internal_chat_message_metadata_passthrough={turn_id:id+"-turn"};
        r.payload.output="Exit code: 1\nWall time: 0.1 seconds\nOutput:\n"+raw;
      } else if(after)r.timestamp=at(9);
    }
    rs.at(-1).payload={type:"task_complete",turn_id:id+"-turn",
      error:{message:"stream disconnected before completion: Invalid operation transition: FAILED -> COMPLETED",codex_error_info:"other"}};
  });
  f.changeFailedCheckpoint=edit=>{
    const db=new DatabaseSync(f.dbPath);
    for(const c of db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence").all(op)){
      const s=JSON.parse(c.state_json);edit(s,c);const text=JSON.stringify(s);
      db.prepare("UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?").run(text,hash(text),c.id);
    }db.close();
  };
  f.failedAt=at;return f;
}
test("failed read-only history binds exact nonzero result without success rewrite or replay",async()=>{
  const f=failedReadOnlyFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true}),op=db.prepare("SELECT status,completed_at FROM mission_operations WHERE id='history-1-operation'").get();
  assert.equal(op.status,"FAILED");assert.equal(op.completed_at,null);db.close();
});
for(const [name,mutate] of [
  ["unknown status",f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-1-operation'")],
  ["side effect",f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id='history-1-operation'")],
  ["fabricated completion",f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE id='history-1-operation'")],
  ["unsettled dispatch",f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE thread_id='history-1-thread'")],
  ["wrong ledger version",f=>f.update(f.dbPath,"UPDATE mission_operations SET version=4 WHERE id='history-1-operation'")],
  ["extra expected effect",f=>f.update(f.dbPath,'UPDATE mission_operations SET expected_effect_json=\'{"relayCallId":"history-1-call","replay":true}\' WHERE id=\'history-1-operation\'')],
  ["wrong observed result",f=>f.update(f.dbPath,'UPDATE mission_operations SET observed_effect_json=\'{"codexItemId":"history-1-call","codexExecutionCommand":"pwsh fixture","appServerStatus":"completed"}\' WHERE id=\'history-1-operation\'')],
  ["stale output hash",f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash='wrong' WHERE id='history-1-operation'")],
  ["foreign attempt failure",f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='unknown' WHERE id='history-1-attempt'")],
  ["UI success",f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0 WHERE id='history-1-tool'")],
  ["UI output wrong exit",f=>f.update(f.dbPath,"UPDATE tool_outputs SET exit_code=2 WHERE id='history-1-output'")],
  ["UI output missing",f=>f.update(f.dbPath,"DELETE FROM tool_outputs WHERE id='history-1-output'")],
  ["UI output changed",f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='other' WHERE id='history-1-output'")],
  ["UI message claims success",f=>f.update(f.dbPath,'UPDATE messages SET metadata_json=\'{"status":"completed","exitCode":0}\' WHERE id=\'history-1-tool-message-1\'')],
  ["UI message changed",f=>f.update(f.dbPath,"UPDATE messages SET content='other' WHERE id='history-1-tool-message-1'")],
  ["UI result before settlement",f=>f.update(f.dbPath,"UPDATE tool_calls SET completed_at=started_at WHERE id='history-1-tool'")],
  ["unbound checkpoint",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET operation_id=NULL WHERE sequence=4")],
  ["wrong dispatch checkpoint",f=>f.changeFailedCheckpoint(s=>{if(s.missionEvent==="TOOL_DISPATCHED")s.status="COMPLETED";})],
  ["wrong policy hash",f=>f.changeFailedCheckpoint(s=>{if(s.missionEvent==="MISSION_RECOVERY_POLICY_APPLIED")s.output_hash="wrong";})],
  ["policy requests retry",f=>f.changeFailedCheckpoint(s=>{if(s.missionEvent==="MISSION_RECOVERY_POLICY_APPLIED")s.strategy_selected="RETRY_ORIGINAL_PATCH";})],
  ["wrong correlated call",f=>f.changeFailedCheckpoint(s=>{if(s.missionEvent==="TOOL_EXECUTION_CORRELATED")s.codexItemId="foreign";})],
  ["missing CLI result",f=>f.editRollout(1,rs=>rs.splice(rs.findIndex(r=>r.payload.type==="function_call_output"),1))],
  ["duplicate CLI result",f=>f.editRollout(1,rs=>{const i=rs.findIndex(r=>r.payload.type==="function_call_output");rs.splice(i,0,rs[i]);})],
  ["CLI exit zero",f=>f.editRollout(1,rs=>{const p=rs.find(r=>r.payload.type==="function_call_output").payload;p.output=p.output.replace("Exit code: 1","Exit code: 0");})],
  ["CLI exit mismatch",f=>f.editRollout(1,rs=>{const p=rs.find(r=>r.payload.type==="function_call_output").payload;p.output=p.output.replace("Exit code: 1","Exit code: 2");})],
  ["CLI raw output changed",f=>f.editRollout(1,rs=>rs.find(r=>r.payload.type==="function_call_output").payload.output+="other")],
  ["CLI foreign namespace",f=>f.editRollout(1,rs=>rs.find(r=>r.payload.type==="function_call").payload.namespace="foreign")],
  ["CLI foreign turn",f=>f.editRollout(1,rs=>rs.find(r=>r.payload.type==="function_call_output").payload.internal_chat_message_metadata_passthrough.turn_id="foreign")],
  ["CLI result after terminal",f=>f.editRollout(1,rs=>{const i=rs.findIndex(r=>r.payload.type==="function_call_output");rs.push(rs.splice(i,1)[0]);})],
  ["CLI success terminal",f=>f.editRollout(1,rs=>delete rs.at(-1).payload.error)],
  ["CLI foreign error",f=>f.editRollout(1,rs=>rs.at(-1).payload.error.message="another failure")],
  ["CLI abort instead of error",f=>f.editRollout(1,rs=>rs.at(-1).payload.type="turn_aborted")],
])test("failed read-only history refuses "+name,async()=>{
  const f=failedReadOnlyFixture();mutate(f);
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});

function displayProjectionFixture(raw, display) {
  const f=settledToolFixture(),db=new DatabaseSync(f.dbPath),hash=v=>require("node:crypto").createHash("sha256").update(v).digest("hex");
  const output=JSON.stringify({output:raw,status:"completed",exitCode:0});
  db.prepare("UPDATE mission_operations SET output_json=?,output_hash=? WHERE id='history-1-operation'").run(output,hash(output));
  db.prepare("UPDATE tool_outputs SET content=? WHERE id='history-1-output'").run(display);
  db.prepare("UPDATE messages SET content=? WHERE id='history-1-tool-message-1'").run(display);db.close();
  f.editRollout(1,rs=>rs.find(r=>r.payload.type==="function_call_output").payload.output="Exit code: 0\nWall time: 0.1 seconds\nOutput:\n"+raw);
  return f;
}
const displayCases=[
  ["redacted assignments","head\r\ntoken=FIXTURE_PRIVATE_VALUE cookie: FIXTURE_COOKIE, api-key=FIXTURE_KEY; secret=FIXTURE_SECRET\r\ntail","head\ntoken=[REDACTED] cookie=[REDACTED], api-key=[REDACTED]; secret=[REDACTED]\ntail"],
  ["bearer and authorization","Authorization: Bearer FIXTURE_BEARER\r\nplain","Authorization=[REDACTED] [REDACTED]\nplain"],
  ["artifact line presentation","before\r\nZHILUOPAN_ARTIFACT_RESULT:fixture-not-an-artifact\r\nafter","before\n[智罗盘AI artifact registered]\nafter"],
  ["display limit","x".repeat(2*1024*1024+1),"x".repeat(2*1024*1024)+"…[truncated]"],
];
for(const [name,raw,display] of displayCases)test("shell display projection binds "+name+" while retaining raw evidence",async()=>{
  const f=displayProjectionFixture(raw,display),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,raw,display,mutate] of [
  ["unredacted UI",displayCases[0][1],displayCases[0][1].replace(/\r\n/g,"\n"),()=>{}],
  ["overredacted UI","non-secret fixture","[REDACTED]",()=>{}],
  ["damaged public suffix",displayCases[0][1],displayCases[0][2]+"wrong",()=>{}],
  ["wrong redaction marker",displayCases[0][1],displayCases[0][2].replace("[REDACTED]","[HIDDEN]"),()=>{}],
  ["changed raw with stale hash",displayCases[0][1],displayCases[0][2],f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}' WHERE id='history-1-operation'")],
  ["changed raw with new hash but old CLI",displayCases[0][1],displayCases[0][2],f=>{
    const db=new DatabaseSync(f.dbPath),raw=JSON.stringify({output:displayCases[0][1].replace("FIXTURE_PRIVATE_VALUE","FORGED_PRIVATE_VALUE"),status:"completed",exitCode:0});
    db.prepare("UPDATE mission_operations SET output_json=?,output_hash=? WHERE id='history-1-operation'").run(raw,require("node:crypto").createHash("sha256").update(raw).digest("hex"));db.close();
  }],
  ["CLI is redacted not raw",displayCases[0][1],displayCases[0][2],f=>f.editRollout(1,rs=>rs.find(r=>r.payload.type==="function_call_output").payload.output="Exit code: 0\nWall time: 0.1 seconds\nOutput:\n"+displayCases[0][2])],
  ["forged truncation",displayCases[3][1],displayCases[3][2].slice(0,-1),()=>{}],
])test("shell display projection refuses "+name,async()=>{
  const f=displayProjectionFixture(raw,display);mutate(f);
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});

test("shell display projection matches the actual manager and logging pure functions",()=>{
  const vm=require("node:vm"),{stripTypeScriptTypes,createRequire}=require("node:module");
  const logging=fs.readFileSync(path.join(__dirname,"../../src/workbench/logging.ts"),"utf8");
  const manager=fs.readFileSync(path.join(__dirname,"../../src/workbench/manager.ts"),"utf8");
  const a=logging.slice(logging.indexOf("const SECRET_PATTERN"),logging.indexOf("export class WorkbenchLogger")).replace("export function","function");
  const bi=manager.indexOf("function boundedContent("),bounded=manager.slice(bi,manager.indexOf("\n}",bi)+2);
  const pi=manager.indexOf("            const displayOutput = rawOutput.split"),pipeline=manager.slice(pi,manager.indexOf("            this.database.completeToolCall(",pi));
  assert(pi>0&&bi>0&&a.startsWith("const SECRET_PATTERN"));
  const context={MAX_EVENT_CONTENT_CHARS:2*1024*1024};
  vm.runInNewContext(stripTypeScriptTypes(a+"\n"+bounded+"\nfunction expected(rawOutput){"+pipeline+"return output;}"),context);
  const file=path.join(__dirname,"../electron/abandoned-runtime.cjs"),module={exports:{}};
  vm.runInNewContext(fs.readFileSync(file,"utf8")+"\nmodule.exports.testProjection=shellDisplayOutput;",
    {module,exports:module.exports,require:createRequire(file),process,Buffer,console,setTimeout,clearTimeout});
  for(const raw of [...displayCases.map(v=>v[1]),"","中文🙂\r\nA\rB","token=x","TOKEN: value;SESSION_KEY:abc",
    "prefixZHILUOPAN_ARTIFACT_RESULT:unchanged",("x".repeat(2*1024*1024-10)+"token=x").repeat(2)])
    assert.equal(module.exports.testProjection(raw),context.expected(raw));
});

function nativePlanFixture(legacy) {
  const f=dormantFixture(),db=new DatabaseSync(f.dbPath),at="2026-09-29T00:00:00.000Z",id="history-0",op=id+"-plan",call=id+"-plan-call";
  const hash=v=>require("node:crypto").createHash("sha256").update(v).digest("hex");
  const normalized=v=>Array.isArray(v)?v.map(normalized):v&&typeof v==="object"
    ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,normalized(v[k])])):v;
  const canonical=v=>JSON.stringify(normalized(v));
  const input=canonical({explanation:"fixture only",plan:[{step:"Read fixture",status:"in_progress"}]});
  const ih=hash(input),safety=legacy?"NON_IDEMPOTENT_SIDE_EFFECT":"READ_ONLY";
  const output=legacy?"null":JSON.stringify({callId:call,type:"function_call_output",output:"Plan updated",status:null});
  db.prepare("UPDATE mission_attempts SET started_at=?,failure_class=?,failure_code=?,failure_summary=? WHERE id=?")
    .run(at,"WORKBENCH_PROCESS_LOST","durable_work_turn_recovery_blocked","WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error",id+"-attempt");
  db.prepare("INSERT INTO mission_operations(id,mission_id,step_id,attempt_id,operation_key,tool_name,canonical_input_hash,safety_class,status,input_json,output_json,output_hash,expected_effect_json,observed_effect_json,dispatch_started_at,completed_at,created_at,updated_at,version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(op,id,id+"-step",id+"-attempt",id+"-step:update_plan:"+ih,"update_plan",ih,safety,legacy?"PREPARED":"COMPLETED",input,output,legacy?null:hash(output),JSON.stringify({relayCallId:call}),"null",legacy?null:at,legacy?null:at,at,at,legacy?1:4);
  const checkpoints=[["TOOL_DECISION",{operationId:op,operationKey:id+"-step:update_plan:"+ih,missionEvent:"TOOL_PREPARED",toolName:"update_plan",safetyClass:safety,canonicalInputHash:ih}]];
  if(!legacy)checkpoints.push(
    ["MODEL_CONTINUATION",{operationId:op,status:"DISPATCHING",missionEvent:"TOOL_DISPATCH_STARTED",outputHash:null}],
    ["TOOL_DISPATCHED",{operationId:op,status:"DISPATCHED",missionEvent:"TOOL_DISPATCHED",outputHash:null}],
    ["TOOL_COMPLETED",{operationId:op,status:"COMPLETED",missionEvent:"TOOL_COMPLETED",outputHash:hash(output),toolResultCommitted:true,authoritative:true}]);
  const journal=fs.readFileSync(f.journal,"utf8").trim().split("\n");
  for(const [event,state] of checkpoints){
    const seq=journal.length+1,cid=op+"-checkpoint-"+seq,rawState=JSON.stringify(state),prev=hash(journal.at(-1));
    const raw=JSON.stringify({schemaVersion:1,sequence:seq,previousRecordHash:prev});
    db.prepare("INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,operation_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(cid,seq,id,id+"-step",id+"-attempt",op,event,rawState,hash(rawState),at,0);
    db.prepare("INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)")
      .run(seq,cid,raw,hash(raw),prev,at,at);journal.push(raw);
  }
  db.close();fs.writeFileSync(f.journal,journal.join("\n")+"\n");
  f.editRollout=(edit)=>{const rs=fs.readFileSync(f.rollouts[0],"utf8").trim().split("\n").map(JSON.parse);edit(rs);fs.writeFileSync(f.rollouts[0],rs.map(JSON.stringify).join("\n")+"\n");};
  f.editRollout(rs=>{
    const metadata={turn_id:id+"-turn"};
    rs.splice(5,0,{timestamp:at,type:"response_item",payload:{type:"function_call",name:"update_plan",call_id:call,arguments:input,internal_chat_message_metadata_passthrough:metadata}},
      {timestamp:at,type:"response_item",payload:{type:"function_call_output",call_id:call,output:"Plan updated",internal_chat_message_metadata_passthrough:metadata}});
    rs.at(-1).payload.error={message:"stream disconnected before completion: "+(legacy?"App Server side-effect operation requires an exact Approval":"Invalid operation transition: FAILED -> COMPLETED"),codex_error_info:"other"};
  });
  f.changeInput=value=>{
    const db=new DatabaseSync(f.dbPath),raw=canonical(value),h=hash(raw);
    db.prepare("UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=? WHERE id=?").run(raw,h,id+"-step:update_plan:"+h,op);
    const cp=db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? AND event_type='TOOL_DECISION'").get(op);
    const state=JSON.parse(cp.state_json);state.canonicalInputHash=h;state.operationKey=id+"-step:update_plan:"+h;
    const text=JSON.stringify(state);db.prepare("UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?").run(text,hash(text),cp.id);
    db.close();f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.arguments=raw);
  };
  f.changeCheckpoint=edit=>{
    const db=new DatabaseSync(f.dbPath);
    for(const c of db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=?").all(op)){
      const state=JSON.parse(c.state_json);edit(state,c);const raw=JSON.stringify(state);
      db.prepare("UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?").run(raw,hash(raw),c.id);
    }db.close();
  };
  return f;
}
for(const legacy of [true,false])
test("native plan "+(legacy?"legacy PREPARED":"completed READ_ONLY")+" history binds without UI card or ledger rewrite",async()=>{
  const f=nativePlanFixture(legacy),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(db.prepare("SELECT status FROM mission_operations").get().status,legacy?"PREPARED":"COMPLETED");
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls").get().n,0);db.close();
});

for(const legacy of [true,false])for(const [name,mutate] of [
  ["foreign observed effect",f=>f.update(f.dbPath,`UPDATE mission_operations SET observed_effect_json='{"codexItemId":"history-0-plan-call"}'`)],
  ["extra expected effect",f=>f.update(f.dbPath,`UPDATE mission_operations SET expected_effect_json='{"relayCallId":"history-0-plan-call","executed":true}'`)],
  ["foreign tool name",f=>f.update(f.dbPath,"UPDATE mission_operations SET tool_name='functions.update_plan'")],
  ["unknown operation status",f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ["active attempt",f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt'")],
  ["unknown failure",f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='unknown' WHERE id='history-0-attempt'")],
  ["unsettled dispatch",f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE thread_id='history-0-thread'")],
  ["missing checkpoint binding",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET operation_id=NULL WHERE operation_id='history-0-plan'")],
  ["wrong checkpoint lineage",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET attempt_id='history-1-attempt' WHERE operation_id='history-0-plan'")],
  ["wrong checkpoint hash",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_hash='wrong' WHERE operation_id='history-0-plan'")],
  ["wrong checkpoint payload",f=>f.changeCheckpoint(s=>s.operationId='other')],
  ["empty plan",f=>f.changeInput({plan:[]})],
  ["foreign arguments",f=>f.changeInput({plan:[{step:"x",status:"pending"}],command:"write something"})],
  ["foreign step field",f=>f.changeInput({plan:[{step:"x",status:"pending",command:"write"}]})],
  ["invalid step status",f=>f.changeInput({plan:[{step:"x",status:"unknown"}]})],
  ["missing raw call",f=>f.editRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==="function_call"),1))],
  ["missing raw result",f=>f.editRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==="function_call_output"),1))],
  ["duplicate raw result",f=>f.editRollout(rs=>rs.splice(-1,0,rs.find(r=>r.payload.type==="function_call_output")))],
  ["wrong raw call identity",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.call_id="other")],
  ["namespaced raw call",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.namespace="other")],
  ["custom raw call",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.type="custom_tool_call")],
  ["mismatched raw arguments",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.arguments="{}")],
  ["wrong raw result",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call_output").payload.output="Plan updated\n")],
  ["missing raw metadata",f=>f.editRollout(rs=>delete rs.find(r=>r.payload.type==="function_call_output").payload.internal_chat_message_metadata_passthrough)],
  ["wrong raw metadata turn",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.internal_chat_message_metadata_passthrough.turn_id="other")],
  ["missing raw terminal",f=>f.editRollout(rs=>rs.pop())],
  ["different terminal error",f=>f.editRollout(rs=>rs.at(-1).payload.error.message="different")],
  ["aborted terminal",f=>f.editRollout(rs=>rs.at(-1).payload.type="turn_aborted")],
])test("native plan refuses "+(legacy?"legacy ":"completed ")+name,async()=>{
  const f=nativePlanFixture(legacy);mutate(f);
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});
for(const [name,legacy,sql] of [
  ["legacy dispatch",true,"UPDATE mission_operations SET dispatch_started_at=created_at"],
  ["legacy result",true,"UPDATE mission_operations SET output_json='{}'"],
  ["legacy version",true,"UPDATE mission_operations SET version=2"],
  ["legacy safety reclassification",true,"UPDATE mission_operations SET safety_class='READ_ONLY'"],
  ["completed missing dispatch",false,"UPDATE mission_operations SET dispatch_started_at=NULL"],
  ["completed result hash",false,"UPDATE mission_operations SET output_hash='wrong'"],
  ["completed output shape",false,`UPDATE mission_operations SET output_json='{"output":"Plan updated"}'`],
  ["completed checkpoint missing",false,"UPDATE mission_checkpoints SET operation_id=NULL WHERE event_type='TOOL_COMPLETED'"],
])test("native plan refuses "+name,async()=>{
  const f=nativePlanFixture(legacy);f.update(f.dbPath,sql);
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});

function failedMultiturnFixture(kind = "verdict") {
  const f=settledToolFixture(),db=new DatabaseSync(f.dbPath),id="history-0";
  const hash=v=>require("node:crypto").createHash("sha256").update(v).digest("hex");
  const at=n=>new Date(Date.parse("2026-09-29T00:00:00Z")+n*1000).toISOString();
  const shape=kind==="verdict" ? ["codex","mission-verifier","verify-gap-repair","mission-verifier"]
    : kind==="transport-after-repair" ? ["codex","mission-verifier","verify-gap-repair","mission-verifier","mission-verifier-restart"]
    : ["codex","mission-verifier","mission-verifier-restart"];
  db.exec("DELETE FROM mission_attempts WHERE id='history-0-verifier'; DELETE FROM mission_verification_results WHERE mission_id='history-0'");
  const end=at(shape.length*3);
  db.prepare("UPDATE missions SET status='FAILED_TERMINAL',completed_at=? WHERE id=?").run(end,id);
  db.exec("UPDATE mission_steps SET status='FAILED' WHERE mission_id='history-0'");
  db.prepare("UPDATE mission_attempts SET started_at=?,ended_at=? WHERE id=?").run(at(0),at(2),id+"-attempt");
  const records=fs.readFileSync(f.rollouts[0],"utf8").trim().split("\n").map(JSON.parse);
  records.splice(records.findIndex(r=>r.payload.type==="thread_settings_applied"));
  records.at(-1).timestamp=at(1);
  const checkpoints=[];let previous=id+"-attempt";
  for(let i=1;i<shape.length;i++) {
    const attempt=id+"-attempt-"+i,turn=id+"-turn-"+i,start=at(i*3),finished=at(i*3+2);
    const failed=kind!=="verdict" && i>=shape.length-2;
    const error={message:"stream disconnected before completion: offline fixture",codex_error_info:"other"};
    db.prepare(`INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,
      codex_turn_id,started_at,ended_at,recovery_from_attempt_id,failure_class,failure_code,failure_summary)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(attempt,id,id+"-step",i+1,failed?"FAILED_RECOVERABLE":"SUCCEEDED",
      shape[i],id+"-thread",turn,start,finished,previous,failed?"TRANSPORT_DISCONNECT":null,
      failed?"transport_disconnect":null,failed?"App Server turn did not complete safely (failed): "+JSON.stringify({message:error.message,codexErrorInfo:"other",additionalDetails:null}):null);
    records.push({timestamp:start,type:"event_msg",payload:{type:"thread_settings_applied"}},
      {timestamp:start,type:"event_msg",payload:{type:"task_started",turn_id:turn}},
      {timestamp:start,type:"turn_context",payload:{turn_id:turn}},
      {timestamp:at(i*3+1),type:"event_msg",payload:{type:"task_complete",turn_id:turn,...(failed?{error}:{})}});
    if(shape[i]==="mission-verifier" && !failed) {
      const verificationId=id+"-verdict-"+i,status=i===shape.length-1?"FAIL_TERMINAL":"FAIL_RECOVERABLE";
      const result={verificationId,missionId:id,status,checkedAt:finished};
      db.prepare(`INSERT INTO mission_verification_results(id,mission_id,step_id,status,criteria_json,evidence_json,created_at,fencing_token)
        VALUES(?,?,?,?,?,?,?,?)`).run(verificationId,id,id+"-step",status,JSON.stringify(result),"[]",finished,0);
      checkpoints.push({at:finished,event:"VERIFY_RESULT",state:{missionEvent:"MISSION_VERIFICATION_RESULT",verificationId,status}});
    }
    previous=attempt;
  }
  if(kind!=="verdict")checkpoints.push({at:end,event:"MISSION_STATE_CHANGE",state:{missionEvent:"MISSION_RECOVERY_EXHAUSTED",
    missionId:id,currentStepId:id+"-step",interruptedAttemptId:previous,recommendedAction:"TERMINAL",recoveryAction:"TERMINAL",
    failureDomain:"TRANSPORT_DISCONNECT",completedOperations:[],retryableOperations:[],verifyRequiredOperations:[],unknownOperations:[]}});
  if(kind==="verdict")checkpoints.push({at:end,event:"VERIFY_RESULT",state:{missionEvent:"MISSION_MODEL_ROUTE_OUTCOME",finalCorrect:false,published:false}});
  checkpoints.push({at:end,event:"MISSION_STATE_CHANGE",state:{from:"VERIFYING",to:"FAILED_TERMINAL"}});
  const journal=fs.readFileSync(f.journal,"utf8").trim().split("\n");
  for(const cp of checkpoints) {
    const seq=journal.length+1,cid=id+"-checkpoint-"+seq,rawState=JSON.stringify(cp.state);
    const prev=hash(journal.at(-1)),raw=JSON.stringify({schemaVersion:1,sequence:seq,previousRecordHash:prev});
    db.prepare(`INSERT INTO mission_checkpoints(id,sequence,mission_id,event_type,state_json,state_hash,created_at,fencing_token)
      VALUES(?,?,?,?,?,?,?,?)`).run(cid,seq,id,cp.event,rawState,hash(rawState),cp.at,0);
    db.prepare(`INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at)
      VALUES(?,?,?,?,?,?,?)`).run(seq,cid,raw,hash(raw),prev,cp.at,cp.at);journal.push(raw);
  }
  db.close();fs.writeFileSync(f.journal,journal.join("\n")+"\n");
  f.editCheckpoint=(event,edit)=>{
    const db=new DatabaseSync(f.dbPath);
    try{for(const c of db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id='history-0'").all()){
      const value=JSON.parse(c.state_json);if(value.missionEvent!==event)continue;
      edit(value);const raw=JSON.stringify(value);db.prepare("UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?").run(raw,hash(raw),c.id);
    }}finally{db.close();}
  };
  fs.writeFileSync(f.rollouts[0],records.map(JSON.stringify).join("\n")+"\n");return f;
}

for(const kind of ["verdict","transport","transport-after-repair"])
test(`terminal multi-turn ${kind} history is retained, not retried or passed`,async()=>{
  const f=failedMultiturnFixture(kind),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,"FAILED_TERMINAL");db.close();
});

for(const [name,kind,mutate] of [
  ["active last attempt","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-3'")],
  ["broken ancestry","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt' WHERE id='history-0-attempt-3'")],
  ["duplicate turn identity","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='history-0-turn' WHERE id='history-0-attempt-3'")],
  ["missing turn identity","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id=NULL WHERE id='history-0-attempt-3'")],
  ["wrong thread","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_thread_id='wrong' WHERE id='history-0-attempt-3'")],
  ["nonsequential attempt","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET attempt_no=9 WHERE id='history-0-attempt-3'")],
  ["unknown continuation","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET component='unknown' WHERE id='history-0-attempt-3'")],
  ["overlapping attempts","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET started_at='2026-09-29T00:00:01Z' WHERE id='history-0-attempt-3'")],
  ["no attempt end","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET ended_at=NULL WHERE id='history-0-attempt-3'")],
  ["premature mission completion","verdict",f=>f.update(f.dbPath,"UPDATE missions SET completed_at='2026-09-29T00:00:01Z' WHERE id='history-0'")],
  ["wrong step state","verdict",f=>f.update(f.dbPath,"UPDATE mission_steps SET status='COMPLETED' WHERE mission_id='history-0'")],
  ["missing verdict","verdict",f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-verdict-3'")],
  ["unearned PASS","verdict",f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='PASS' WHERE id='history-0-verdict-3'")],
  ["verdict identity mismatch","verdict",f=>f.update(f.dbPath,"UPDATE mission_verification_results SET criteria_json='{}' WHERE id='history-0-verdict-3'")],
  ["verdict before attempt end","verdict",f=>f.update(f.dbPath,"UPDATE mission_verification_results SET created_at='2026-09-29T00:00:00Z' WHERE id='history-0-verdict-3'")],
  ["missing terminal checkpoint","verdict",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET event_type='TOOL_DECISION' WHERE mission_id='history-0' AND state_json LIKE '%FAILED_TERMINAL%'")],
  ["wrong error classification","transport",f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_class='UNKNOWN' WHERE id='history-0-attempt-2'")],
  ["missing failure summary","transport",f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary=NULL WHERE id='history-0-attempt-2'")],
  ["success with error metadata","verdict",f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='failed' WHERE id='history-0-attempt-3'")],
  ["missing exhaustion checkpoint","transport",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_json='{}' WHERE state_json LIKE '%MISSION_RECOVERY_EXHAUSTED%'")],
  ["continuation tool ledger","verdict",f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE mission_id='history-0'")],
  ["missing final CLI terminal","verdict",f=>f.editRollout(0,rs=>rs.pop())],
  ["repair missing CLI terminal","verdict",f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='task_complete'&&r.payload.turn_id==='history-0-turn-2'),1))],
  ["wrong terminal turn","verdict",f=>f.editRollout(0,rs=>rs.at(-1).payload.turn_id='wrong')],
  ["extra CLI turn","verdict",f=>f.editRollout(0,rs=>rs.push({...rs.at(-1),payload:{type:'task_started',turn_id:'extra'}}))],
  ["aborted verifier","verdict",f=>f.editRollout(0,rs=>rs.at(-1).payload.type='turn_aborted')],
  ["missing CLI error","transport",f=>f.editRollout(0,rs=>delete rs.at(-1).payload.error)],
  ["different CLI error","transport",f=>f.editRollout(0,rs=>rs.at(-1).payload.error.message+='wrong')],
  ["unexpected CLI error","verdict",f=>f.editRollout(0,rs=>rs.at(-1).payload.error={message:'failed'})],
  ["CLI after durable end","verdict",f=>f.editRollout(0,rs=>rs.at(-1).timestamp='2026-09-29T00:00:20Z')],
  ["continuation CLI tool","verdict",f=>f.editRollout(0,rs=>rs.splice(-1,0,{timestamp:rs.at(-1).timestamp,type:'response_item',payload:{type:'function_call',name:'shell_command',call_id:'new',arguments:'{}'}}))],
  ["duplicate settings","verdict",f=>f.editRollout(0,rs=>{const n=rs.findIndex(r=>r.payload.type==='thread_settings_applied');rs.splice(n,0,rs[n]);})],
  ["rehash published failed route","verdict",f=>f.editCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',v=>v.published=true)],
  ["rehash correct failed route","verdict",f=>f.editCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',v=>v.finalCorrect=true)],
  ["rehash unknown verifier event","verdict",f=>f.editCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',v=>v.missionEvent='UNKNOWN')],
  ["rehash unknown recovery operation","transport",f=>f.editCheckpoint('MISSION_RECOVERY_EXHAUSTED',v=>v.unknownOperations=['unknown'])],
  ["rehash retryable recovery operation","transport",f=>f.editCheckpoint('MISSION_RECOVERY_EXHAUSTED',v=>v.retryableOperations=['retry'])],
  ["rehash exhaustion wrong attempt","transport",f=>f.editCheckpoint('MISSION_RECOVERY_EXHAUSTED',v=>v.interruptedAttemptId='wrong')],
  ["rehash wrong verdict checkpoint","verdict",f=>f.editCheckpoint('MISSION_VERIFICATION_RESULT',v=>v.status='PASS')],
  ["non-null App Server error details","transport",f=>f.update(f.dbPath,`UPDATE mission_attempts SET failure_summary=replace(failure_summary,'"additionalDetails":null','"additionalDetails":"unknown"') WHERE id='history-0-attempt-2'`)],
])test(`terminal multi-turn refuses ${name}`,async()=>{
  const f=failedMultiturnFixture(kind);mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

// Reproduce the real deterministic-gap path: there is no model-verifier
// attempt before the repair. The repair's read belongs to its own CLI turn.
function completedRepairFixture(nativePatch=false,rawFailure=false) {
  const f=nativePatch?completedNativePatchFixture():settledToolFixture(),db=new DatabaseSync(f.dbPath),id="history-0";
  const hash=v=>require("node:crypto").createHash("sha256").update(v).digest("hex");
  const at=n=>new Date(Date.parse("2026-09-29T00:00:00Z")+n*1000).toISOString();
  db.exec("DELETE FROM mission_attempts WHERE id='history-0-verifier'; DELETE FROM mission_verification_results WHERE mission_id='history-0'");
  db.prepare("UPDATE missions SET completed_at=? WHERE id=?").run(at(9),id);
  db.prepare("UPDATE mission_attempts SET started_at=?,ended_at=? WHERE id=?").run(at(0),at(2),id+"-attempt");
  if(nativePatch) {
    db.prepare("UPDATE missions SET status='COMPLETED' WHERE id=?").run(id);
    db.prepare("UPDATE mission_steps SET status='COMPLETED' WHERE id=?").run(id+'-step');
    db.prepare("UPDATE mission_attempts SET status='SUCCEEDED',failure_class=NULL,failure_code=NULL,failure_summary=NULL WHERE id=?").run(id+'-attempt');
    const d=db.prepare("SELECT * FROM dispatch_attempts WHERE id=?").get(id+'-dispatch'),h=JSON.parse(d.transition_history_json);
    h[3]={...h[3],at:at(1.1),evidence:{exitCode:0,streamDrained:true,finalMessageSha256:hash('fixture successful patch')}};
    h[4]={...h[4],at:at(1.2),evidence:{sqliteCommitted:true,streamDrained:true}};
    db.prepare("UPDATE dispatch_attempts SET transition_history_json=?,evidence_json=?,updated_at=? WHERE id=?")
      .run(JSON.stringify(h),JSON.stringify(h[4].evidence),h[4].at,d.id);
  }
  for(const [i,component] of ["verify-gap-repair","mission-verifier"].entries())
    db.prepare(`INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,
      codex_turn_id,started_at,ended_at,recovery_from_attempt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id+"-attempt-"+(i+1),id,id+"-step",i+2,"SUCCEEDED",component,id+"-thread",id+"-turn-"+(i+1),
        at(3+i*3),at(5+i*3),i?id+"-attempt-1":id+"-attempt");
  if(!nativePatch) {
  db.prepare("UPDATE mission_operations SET attempt_id=?,created_at=?,updated_at=?,dispatch_started_at=?,completed_at=? WHERE mission_id=?")
    .run(id+"-attempt-1",at(4),at(4),at(4),at(4),id);
  db.prepare("UPDATE tool_calls SET started_at=?,completed_at=? WHERE conversation_id=?").run(at(4),at(4),id);
  db.prepare("UPDATE tool_outputs SET created_at=? WHERE conversation_id=?").run(at(4),id);
  }
  const checkpoints=[];
  if(rawFailure) {
    assert.equal(nativePatch,false);
    const op=db.prepare("SELECT * FROM mission_operations WHERE mission_id=?").get(id),call=id+'-call';
    const raw='fixture missing input\r\n',output=JSON.stringify({output:raw,status:'failed',exitCode:1});
    db.prepare("UPDATE mission_operations SET status='CANCELLED',version=3,dispatch_started_at=NULL,completed_at=NULL,updated_at=?,output_json=?,output_hash=?,observed_effect_json=? WHERE id=?")
      .run(at(4.4),output,hash(output),JSON.stringify({codexItemId:call,codexExecutionCommand:'pwsh fixture',appServerStatus:'failed'}),op.id);
    db.prepare("UPDATE tool_calls SET status='failed',exit_code=1,command='pwsh fixture',started_at=?,completed_at=? WHERE conversation_id=?").run(at(4.1),at(4.6),id);
    db.prepare("UPDATE tool_outputs SET exit_code=1,content=?,created_at=? WHERE conversation_id=?").run(raw.replace(/\r\n/g,'\n'),at(4.6),id);
    for(const [i,type] of ['TOOL_CALL','TOOL_OUTPUT'].entries())db.prepare("UPDATE messages SET content=?,metadata_json=?,created_at=? WHERE conversation_id=? AND event_type=?")
      .run(i?raw.replace(/\r\n/g,'\n'):'pwsh fixture',JSON.stringify(i?{status:'failed',exitCode:1}:{name:'shell_command',status:'in_progress'}),at(i?4.6:4.1),id,type);
    for(const [type,time,state] of [
      ['TOOL_DECISION',4,{operationId:op.id,operationKey:op.operation_key,missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:'READ_ONLY',canonicalInputHash:op.canonical_input_hash}],
      ['MISSION_STATE_CHANGE',4.05,{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op.id,codexItemId:call}],
      ['MISSION_STATE_CHANGE',4.5,{missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,
        strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:op.id,output_hash:hash(output),failure_signature:'input:TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION',same_thread_required:true,semantic_decision_owner:'CODEX'}],
    ])checkpoints.push({type,time:at(time),state,attempt:id+'-attempt-1',operation:op.id});
    f.rawFailureOutput=raw;
  }
  for(const [i,status] of ["FAIL_RECOVERABLE","PASS"].entries()) {
    const time=at(i?8.5:2.5),verificationId=id+"-verdict-"+i,detail={verificationId,missionId:id,status,checkedAt:time,repairAttempt:i};
    db.prepare(`INSERT INTO mission_verification_results(id,mission_id,step_id,status,criteria_json,evidence_json,created_at,fencing_token)
      VALUES(?,?,?,?,?,?,?,?)`).run(verificationId,id,id+"-step",status,JSON.stringify(detail),"[]",time,0);
    checkpoints.push({time,type:"VERIFY_RESULT",state:{missionEvent:"MISSION_VERIFICATION_RESULT",verificationId,status,repairAttempt:i}});
    if(!i)checkpoints.push({time:at(3),type:"MODEL_CONTINUATION",attempt:id+"-attempt-1",
      state:{missionEvent:"VERIFY_GAP_REPAIR_STARTED",envelope:{missionId:id,attemptId:id+"-attempt-1",repairAttempt:1}}});
  }
  checkpoints.push({time:at(8.6),type:"VERIFY_RESULT",state:{missionEvent:"MISSION_MODEL_ROUTE_OUTCOME",finalCorrect:true,published:true}});
  checkpoints.push({time:at(9),type:"MISSION_STATE_CHANGE",state:{from:"VERIFYING",to:"COMPLETED"}});
  const op=db.prepare("SELECT * FROM mission_operations WHERE mission_id=?").get(id),keys=[op.operation_key];
  const summary={schemaVersion:1,missionEvent:"MISSION_STAGE_CHECKPOINT_RECORDED",source:"MISSION_COMPLETION_GATE",
    sourceOperationId:null,missionGoal:"no business",currentPhase:"VERIFICATION_COMPLETE",nextAction:"MISSION_COMPLETE",
    codexThreadId:id+"-thread",terminalOperationKeyCount:1,terminalOperationKeys:keys,terminalOperationKeysSha256:hash(JSON.stringify(keys)),
    lastSuccessfulToolOperationId:rawFailure?null:op.id,lastSuccessfulToolOutputHash:rawFailure?null:op.output_hash,lastSuccessfulToolOutput:rawFailure?null:JSON.parse(op.output_json)};
  checkpoints.push({time:at(9.1),type:"MODEL_CONTINUATION",state:{...summary,checkpointSha256:hash(JSON.stringify(summary))}});
  const journal=fs.readFileSync(f.journal,"utf8").trim().split("\n");
  for(const cp of checkpoints.sort((a,b)=>Date.parse(a.time)-Date.parse(b.time))) {
    const seq=journal.length+1,cid=id+"-checkpoint-"+seq,state=JSON.stringify(cp.state),prev=hash(journal.at(-1));
    const raw=JSON.stringify({schemaVersion:1,sequence:seq,previousRecordHash:prev});
    db.prepare(`INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,operation_id,event_type,state_json,state_hash,created_at,fencing_token)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(cid,seq,id,id+"-step",cp.attempt??null,cp.operation??null,cp.type,state,hash(state),cp.time,0);
    db.prepare(`INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at)
      VALUES(?,?,?,?,?,?,?)`).run(seq,cid,raw,hash(raw),prev,cp.time,cp.time);journal.push(raw);
  }
  db.close();fs.writeFileSync(f.journal,journal.join("\n")+"\n");
  const editRollout=edit=>nativePatch?f.editPatchRollout(edit):f.editRollout(0,edit);
  editRollout(rs=>{
    const settingsIndex=rs.findIndex(r=>r.payload.type==="thread_settings_applied");
    if(settingsIndex>=0)rs.splice(settingsIndex);
    const calls=rs.filter(r=>["function_call","function_call_output"].includes(r.payload.type));
    for(let i=rs.length-1;i>=0;i--)if(calls.includes(rs[i]))rs.splice(i,1);
    rs.at(-1).timestamp=at(1);
    if(nativePatch)rs.at(-1).payload={type:'task_complete',turn_id:id+'-turn',last_agent_message:'fixture successful patch'};
    for(let i=1;i<=2;i++) {
      rs.push({timestamp:at(i*3),type:"event_msg",payload:{type:"thread_settings_applied"}},
        {timestamp:at(i*3),type:"event_msg",payload:{type:"task_started",turn_id:id+"-turn-"+i}},
        {timestamp:at(i*3),type:"turn_context",payload:{turn_id:id+"-turn-"+i}});
      if(i===1)rs.push(...calls.map(r=>({...r,timestamp:at(rawFailure?(r.payload.type==='function_call'?4.025:4.3):4),
        payload:{...r.payload,...(rawFailure&&r.payload.type==='function_call_output'?{output:'Exit code: 1\nWall time: 0.2 seconds\nOutput:\n'+f.rawFailureOutput}:{}),internal_chat_message_metadata_passthrough:{turn_id:id+"-turn-1"}}})));
      rs.push({timestamp:at(i*3+1.5),type:"event_msg",payload:{type:"task_complete",turn_id:id+"-turn-"+i}});
    }
  });
  f.editCompletionSummary=edit=>{
    const db=new DatabaseSync(f.dbPath);
    try {const c=db.prepare("SELECT * FROM mission_checkpoints WHERE state_json LIKE '%MISSION_STAGE_CHECKPOINT_RECORDED%'").get();
      const {checkpointSha256,...s}=JSON.parse(c.state_json);edit(s);
      const raw=JSON.stringify({...s,checkpointSha256:hash(JSON.stringify(s))});
      db.prepare("UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?").run(raw,hash(raw),c.id);
    }finally{db.close();}
  };
  f.editSuccessfulDispatch=edit=>{const db=new DatabaseSync(f.dbPath);
    try {const d=db.prepare("SELECT * FROM dispatch_attempts WHERE id=?").get(id+'-dispatch'),h=JSON.parse(d.transition_history_json);edit(h);
      db.prepare("UPDATE dispatch_attempts SET transition_history_json=?,evidence_json=? WHERE id=?").run(JSON.stringify(h),JSON.stringify(h.at(-1).evidence),d.id);
    }finally{db.close();}
  };
  f.editRawPolicy=edit=>{const db=new DatabaseSync(f.dbPath);
    try {const c=db.prepare("SELECT * FROM mission_checkpoints WHERE state_json LIKE '%RETURN_RAW_TOOL_RESULT%' ").get(),s=JSON.parse(c.state_json);edit(s);
      const raw=JSON.stringify(s);db.prepare("UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?").run(raw,hash(raw),c.id);
    }finally{db.close();}
  };return f;
}

// An ended failed repair does not turn the successful initial attempt into a
// failure. Reproduce the legacy WAITING_USER chain without editing live data.
function waitingRepairFixture(kind='read') {
  const f=completedRepairFixture(kind==='patch',kind==='raw-failure'),db=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const error={message:'stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out',codexErrorInfo:'other',additionalDetails:null};
  db.prepare("UPDATE missions SET status='WAITING_USER',completed_at=NULL,updated_at=? WHERE id=?").run(at(8.2),id);
  db.exec("UPDATE mission_steps SET status='WAITING_USER' WHERE mission_id='history-0'");
  db.prepare("UPDATE mission_attempts SET component='verify-gap-repair',status='FAILED_RECOVERABLE',failure_class='TRANSPORT_DISCONNECT',failure_code='transport_disconnect',failure_summary=? WHERE id=?")
    .run('App Server turn did not complete safely (failed): '+JSON.stringify(error),id+'-attempt-2');
  const final=kind==='patch'?'fixture successful patch':'fixture base result';
  const h=[
    {from:null,to:'PREPARED',at:at(0),evidence:null},
    {from:'PREPARED',to:'DISPATCHING',at:at(0),evidence:{sendAuthorized:true,transport:'exec_json',workflowRunId:id,physicalSendBoundary:true}},
    {from:'DISPATCHING',to:'ACKNOWLEDGED',at:at(0),evidence:{threadStarted:true,observedThreadId:id+'-thread'}},
    {from:'ACKNOWLEDGED',to:'TERMINAL',at:at(1.1),evidence:{exitCode:0,streamDrained:true,finalMessageSha256:hash(final)}},
    {from:'TERMINAL',to:'SETTLED',at:at(1.2),evidence:{sqliteCommitted:true,streamDrained:true}},
  ];
  db.prepare('UPDATE dispatch_attempts SET transition_history_json=?,evidence_json=?,updated_at=?,version=6 WHERE id=?')
    .run(JSON.stringify(h),JSON.stringify(h.at(-1).evidence),at(1.2),id+'-dispatch');
  db.exec("DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints WHERE mission_id='history-0' AND operation_id IS NULL");
  const add=(event,time,state,attempt=null)=>{
    const raw=JSON.stringify(state),seq=db.prepare('SELECT coalesce(max(sequence),0)+1 n FROM mission_checkpoints').get().n;
    db.prepare('INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id+'-waiting-cp-'+seq,seq,id,id+'-step',attempt,event,raw,hash(raw),at(time),0);
  };
  for(let i=0;i<2;i++) {
    const verificationId=id+'-verdict-'+i,time=at(i?5.5:2.5),detail={verificationId,missionId:id,status:'FAIL_RECOVERABLE',checkedAt:time,repairAttempt:i};
    db.prepare('UPDATE mission_verification_results SET status=?,criteria_json=?,created_at=? WHERE id=?').run('FAIL_RECOVERABLE',JSON.stringify(detail),time,verificationId);
    add('VERIFY_RESULT',i?5.5:2.5,{missionEvent:'MISSION_VERIFICATION_RESULT',verificationId,status:'FAIL_RECOVERABLE',repairAttempt:i});
    add('MODEL_CONTINUATION',i?6:3,{missionEvent:'VERIFY_GAP_REPAIR_STARTED',envelope:{missionId:id,attemptId:id+'-attempt-'+(i+1),repairAttempt:i+1}},id+'-attempt-'+(i+1));
  }
  add('MISSION_STATE_CHANGE',8.1,{from:'RUNNING',to:'WAITING_USER'});
  add('MODEL_CONTINUATION',8.2,{missionEvent:'DURABLE_WORK_TURN_RECOVERY_BLOCKED',reason:'ROUND_ONE_STABLE_BARRIER_UNAVAILABLE:Round 2 requires a committed stable completion barrier',blindReplayAllowed:false,userDecisionRequired:true},id+'-attempt-2');
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY created_at,sequence').all(),journal=[];let previous=null;
  db.exec('UPDATE mission_checkpoints SET sequence=-sequence');
  cps.forEach((c,i)=>{
    const sequence=i+1,raw=JSON.stringify({schemaVersion:1,sequence,previousRecordHash:previous});
    db.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(sequence,c.id);
    db.prepare('INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)')
      .run(sequence,c.id,raw,hash(raw),previous,c.created_at,c.created_at);journal.push(raw);previous=hash(raw);
  });
  db.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  const edit=fn=>kind==='patch'?f.editPatchRollout(fn):f.editRollout(0,fn);
  edit(rs=>{rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message=final;
    rs.at(-1).payload.error={message:error.message,codex_error_info:'other'};rs.at(-1).payload.last_agent_message=null;});
  f.editWaitingRollout=edit;
  f.editWaitingCheckpoint=(event,mutate)=>{
    const d=new DatabaseSync(f.dbPath);try{for(const c of d.prepare("SELECT * FROM mission_checkpoints WHERE mission_id='history-0'").all()){
      const s=JSON.parse(c.state_json);if(s.missionEvent===event){mutate(s);const raw=JSON.stringify(s);d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);}
    }}finally{d.close();}
  };return f;
}

for(const kind of ['read','patch','raw-failure'])test('waiting repair retains ended '+kind+' chain without replay',()=>{
  const f=waitingRepairFixture(kind),pins=[f.dbPath,f.journal,...f.rollouts,...(f.patchFile?[f.patchFile]:[])],before=pins.map(p=>fs.readFileSync(p));
  const result=inspectUnusedStorage(f.options);assert.match(result.sha256,/^[a-f0-9]{64}$/);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
  const db=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');db.close();
});

for(const [name,kind,mutate] of [
  ['active repair','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-2'")],
  ['wrong parent','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt' WHERE id='history-0-attempt-2'")],
  ['duplicate turn','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='history-0-turn' WHERE id='history-0-attempt-2'")],
  ['missing end','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET ended_at=NULL WHERE id='history-0-attempt-2'")],
  ['overlapping repair','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET started_at='2026-09-29T00:00:04Z' WHERE id='history-0-attempt-2'")],
  ['invented mission completion','read',f=>f.update(f.dbPath,"UPDATE missions SET completed_at=updated_at WHERE id='history-0'")],
  ['unearned pass','read',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='PASS' WHERE id='history-0-verdict-1'")],
  ['missing gap','read',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-verdict-1'")],
  ['wrong gap identity','read',f=>f.editWaitingCheckpoint('MISSION_VERIFICATION_RESULT',s=>s.verificationId='other')],
  ['wrong repair identity','read',f=>f.editWaitingCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.attemptId='other')],
  ['replay authority','read',f=>f.editWaitingCheckpoint('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.blindReplayAllowed=true)],
  ['absent recovery block','read',f=>f.editWaitingCheckpoint('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.missionEvent='other')],
  ['generic disconnect','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary=replace(failure_summary,'ChatGPT authentication is required: the Temporary Chat page is signed out','network lost') WHERE id='history-0-attempt-2'")],
  ['unknown failure','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_class='UNKNOWN' WHERE id='history-0-attempt-2'")],
  ['unknown operation','read',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE mission_id='history-0'")],
  ['non-readonly repair','read',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='VERIFIABLE_SIDE_EFFECT' WHERE mission_id='history-0'")],
  ['unsettled dispatch','read',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE id='history-0-dispatch'")],
  ['undrained dispatch','read',f=>f.editSuccessfulDispatch(h=>h[3].evidence.streamDrained=false)],
  ['uncommitted dispatch','read',f=>f.editSuccessfulDispatch(h=>h[4].evidence.sqliteCommitted=false)],
  ['first final mismatch','read',f=>f.editWaitingRollout(rs=>rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message='different')],
  ['missing final terminal','read',f=>f.editWaitingRollout(rs=>rs.pop())],
  ['wrong terminal error','read',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.error.message+='different')],
  ['success after error','read',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.last_agent_message='done')],
  ['tool in wrong turn','read',f=>f.editWaitingRollout(rs=>rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='wrong')],
  ['extra turn','read',f=>f.editWaitingRollout(rs=>rs.push({...rs.at(-1),payload:{type:'task_started',turn_id:'unbound'}}))],
  ['missing raw failure','raw-failure',f=>f.editWaitingRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['raw failure zero exit','raw-failure',f=>f.editWaitingRollout(rs=>{const p=rs.find(r=>r.payload.type==='function_call_output').payload;p.output=p.output.replace('Exit code: 1','Exit code: 0');})],
  ['raw replay policy','raw-failure',f=>f.editRawPolicy(s=>s.strategy_selected='REPLAY')],
  ['patch bytes changed','patch',f=>fs.writeFileSync(f.patchFile,'different')],
  ['patch result absent','patch',f=>f.editWaitingRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),1))],
  ['patch authorizes dispatch','patch',f=>f.editPatchCheckpoint(s=>{if(s.missionEvent==='NATIVE_FILE_RESULT_OBSERVED')s.dispatchAuthorizationGranted=true;})],
])test('waiting repair refuses '+name,()=>{
  const f=waitingRepairFixture(kind);mutate(f);const before=fs.readFileSync(f.dbPath);
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

test('completed raw failure preserves CANCELLED ledger and failed output without replay',async()=>{
  const f=completedRepairFixture(false,true),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.deepEqual({...db.prepare("SELECT status,dispatch_started_at,completed_at FROM mission_operations WHERE mission_id='history-0'").get()},
    {status:'CANCELLED',dispatch_started_at:null,completed_at:null});db.close();
});
for(const [name,mutate] of [
  ['unknown status',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE mission_id='history-0'")],
  ['write safety',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='VERIFIABLE_SIDE_EFFECT' WHERE mission_id='history-0'")],
  ['invented dispatch',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE mission_id='history-0'")],
  ['invented completion',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE mission_id='history-0'")],
  ['wrong version',f=>f.update(f.dbPath,"UPDATE mission_operations SET version=4 WHERE mission_id='history-0'")],
  ['missing policy',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET operation_id=NULL WHERE state_json LIKE '%RETURN_RAW_TOOL_RESULT%' ")],
  ['policy retries',f=>f.editRawPolicy(s=>s.strategy_selected='RETRY_ORIGINAL_PATCH')],
  ['policy grants retry',f=>f.editRawPolicy(s=>s.result='RETRY_ALLOWED')],
  ['policy different result',f=>f.editRawPolicy(s=>s.output_hash='different')],
  ['policy wrong attempt count',f=>f.editRawPolicy(s=>s.attempt_count=2)],
  ['policy wrong operation',f=>f.editRawPolicy(s=>s.operation_id='foreign')],
  ['policy new thread',f=>f.editRawPolicy(s=>s.same_thread_required=false)],
  ['policy different owner',f=>f.editRawPolicy(s=>s.semantic_decision_owner='SUPERVISOR')],
  ['UI claims success',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0 WHERE conversation_id='history-0'")],
  ['UI output missing',f=>f.update(f.dbPath,"DELETE FROM tool_outputs WHERE conversation_id='history-0'")],
  ['UI output changed',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='different' WHERE conversation_id='history-0'")],
  ['UI before policy',f=>f.update(f.dbPath,"UPDATE tool_calls SET completed_at=started_at WHERE conversation_id='history-0'")],
  ['raw zero exit',f=>f.editRollout(0,rs=>{const r=rs.find(r=>r.payload.type==='function_call_output');r.payload.output=r.payload.output.replace('Exit code: 1','Exit code: 0');})],
  ['raw result missing',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['raw result changed',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call_output').payload.output+='different')],
  ['raw result duplicated',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.payload.type==='function_call_output');rs.splice(i,0,rs[i]);})],
  ['raw foreign namespace',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call').payload.namespace='foreign')],
  ['raw wrong turn',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn')],
  ['raw result too late',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call_output').timestamp='2026-09-29T00:00:04.450Z')],
  ['raw call too late',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call').timestamp='2026-09-29T00:00:04.060Z')],
  ['terminal failure',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='task_complete'&&r.payload.turn_id==='history-0-turn-1').payload.error={message:'failed'})],
])test('completed raw failure refuses '+name,async()=>{
  const f=completedRepairFixture(false,true);mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

test("successful native patch binds ended repair chain and exact file without replay",async()=>{
  const f=completedRepairFixture(true),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const [name,mutate] of [
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ['invented dispatch timestamp',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at")],
  ['missing completion',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=NULL")],
  ['PREPARED operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED'")],
  ['failed attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='failed' WHERE id='history-0-attempt'")],
  ['wrong request route',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id='other' WHERE id='history-0-attempt'")],
  ['dispatch nonzero exit',f=>f.editSuccessfulDispatch(h=>h[3].evidence.exitCode=1)],
  ['dispatch stream not drained',f=>f.editSuccessfulDispatch(h=>h[3].evidence.streamDrained=false)],
  ['dispatch final hash absent',f=>f.editSuccessfulDispatch(h=>delete h[3].evidence.finalMessageSha256)],
  ['dispatch final hash mismatch',f=>f.editSuccessfulDispatch(h=>h[3].evidence.finalMessageSha256='0'.repeat(64))],
  ['dispatch not committed',f=>f.editSuccessfulDispatch(h=>h[4].evidence.sqliteCommitted=false)],
  ['dispatch wrong thread',f=>f.editSuccessfulDispatch(h=>h[2].evidence.observedThreadId='foreign')],
  ['dispatch wrong transport',f=>f.editSuccessfulDispatch(h=>h[1].evidence.transport='other')],
  ['dispatch after ended attempt',f=>f.editSuccessfulDispatch(h=>h[3].at='2026-09-29T00:00:03.000Z')],
  ['approval claimed',f=>f.editLedger(r=>{const v=JSON.parse(r.observed_effect_json);v.approvalRequestObserved=true;r.observed_effect_json=JSON.stringify(v);})],
  ['wrong effect turn',f=>f.editLedger(r=>{const v=JSON.parse(r.observed_effect_json);v.codexTurnId='history-0-turn-1';r.observed_effect_json=JSON.stringify(v);})],
  ['wrong committed hash',f=>f.editPatchCheckpoint(s=>{if(s.missionEvent==='NATIVE_FILE_RESULT_COMMITTED')s.outputHash='wrong';})],
  ['fabricated authority',f=>f.editPatchCheckpoint(s=>{if(s.missionEvent==='NATIVE_FILE_RESULT_OBSERVED')s.dispatchAuthorizationGranted=true;})],
  ['missing UI result',f=>f.update(f.dbPath,'DELETE FROM tool_outputs')],
  ['wrong UI result',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong'")],
  ['wrong current bytes',f=>fs.writeFileSync(f.patchFile,'different')],
  ['missing current file',f=>fs.renameSync(f.patchFile,f.patchFile+'.retained')],
  ['missing patch end',f=>f.editPatchRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='patch_apply_end'),1))],
  ['failed patch end',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.success=false)],
  ['additional effect',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.changes[f.patchFile+'.other']={type:'add',content:'other'})],
  ['wrong raw result',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call_output').payload.output+='wrong')],
  ['missing raw result',f=>f.editPatchRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),1))],
  ['foreign namespace',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').payload.namespace='foreign')],
  ['wrong tool turn',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn-1')],
  ['base terminal error',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='task_complete').payload.error={message:'failed'})],
  ['base terminal aborted',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='task_complete').payload.type='turn_aborted')],
  ['base final hash mismatch',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message='different')],
  ['base final absent',f=>f.editPatchRollout(rs=>delete rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message)],
])test('successful native patch refuses '+name,async()=>{
  const f=completedRepairFixture(true);mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

test("completed deterministic repair binds the repair tool to its own terminal turn without replay",async()=>{
  const f=completedRepairFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const [name,mutate] of [
  ["wrong ancestry",f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt' WHERE id='history-0-attempt-2'")],
  ["missing turn",f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id=NULL WHERE id='history-0-attempt-1'")],
  ["overlap",f=>f.update(f.dbPath,"UPDATE mission_attempts SET started_at='2026-09-29T00:00:01Z' WHERE id='history-0-attempt-1'")],
  ["active repair",f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-1'")],
  ["failed verifier",f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='failed' WHERE id='history-0-attempt-2'")],
  ["missing gap result",f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-verdict-0'")],
  ["missing PASS",f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-verdict-1'")],
  ["missing terminal checkpoint",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_json='{}' WHERE state_json LIKE '%COMPLETED%'")],
  ["missing repair checkpoint",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_json='{}' WHERE state_json LIKE '%VERIFY_GAP_REPAIR_STARTED%'")],
  ["summary claiming resume",f=>f.editCompletionSummary(s=>s.nextAction="RESUME")],
  ["summary output mismatch",f=>f.editCompletionSummary(s=>s.lastSuccessfulToolOutput={output:"wrong"})],
  ["summary operation mismatch",f=>f.editCompletionSummary(s=>s.terminalOperationKeys=[])],
  ["operation in wrong attempt",f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt' WHERE mission_id='history-0'")],
  ["verifier operation",f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE mission_id='history-0'")],
  ["operation before repair",f=>f.update(f.dbPath,"UPDATE mission_operations SET created_at='2026-09-29T00:00:00Z' WHERE mission_id='history-0'")],
  ["repair write",f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='VERIFIABLE_SIDE_EFFECT' WHERE mission_id='history-0'")],
  ["wrong CLI metadata",f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn')],
  ["wrong namespace",f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call').payload.namespace='foreign')],
  ["missing result",f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ["duplicate result",f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.payload.type==='function_call_output');rs.splice(i,0,rs[i]);})],
  ["repair aborted",f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='task_complete'&&r.payload.turn_id==='history-0-turn-1').payload.type='turn_aborted')],
  ["terminal error",f=>f.editRollout(0,rs=>rs.at(-1).payload.error={message:'failed'})],
  ["extra turn",f=>f.editRollout(0,rs=>rs.push({...rs.at(-1),payload:{type:'task_started',turn_id:'extra'}}))],
])test(`completed deterministic repair refuses ${name}`,async()=>{
  const f=completedRepairFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

test("settled read-only tools and a terminal legacy verifier preserve history without replay",async()=>{
  const f=settledToolFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(db.prepare("SELECT codex_turn_id FROM mission_attempts WHERE id='history-0-verifier'").get().codex_turn_id,null);
  db.close();
});

test("Windows CLI extended-length spelling binds the same ordinary rollout",{skip:process.platform!=="win32"},async()=>{
  const f=settledToolFixture(),db=new DatabaseSync(path.join(f.options.codexHome,"state_5.sqlite"));
  db.prepare("UPDATE threads SET rollout_path=? WHERE id='history-0-thread'").run(path.toNamespacedPath(f.rollouts[0]));db.close();
  assert.equal((await reconcileUnusedRuntime(f.options)).recovered,true);
});
for(const [name,target] of [
  ["duplicate",f=>f.rollouts[0]],
  ["outside",f=>path.join(f.root,"outside.jsonl")],
])test(`Windows namespaced rollout still refuses ${name}`,{skip:process.platform!=="win32"},async()=>{
  const f=settledToolFixture(),db=new DatabaseSync(path.join(f.options.codexHome,"state_5.sqlite"));
  db.prepare("UPDATE threads SET rollout_path=? WHERE id='history-1-thread'").run(path.toNamespacedPath(target(f)));db.close();
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});

for(const [name,mutate] of [
  ["unknown operation",f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ["side-effect operation",f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='VERIFIABLE_SIDE_EFFECT'")],
  ["input hash mismatch",f=>f.update(f.dbPath,"UPDATE mission_operations SET canonical_input_hash='wrong'")],
  ["result hash mismatch",f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash='wrong'")],
  ["UI result mismatch",f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong'")],
  ["UI call still running",f=>f.update(f.dbPath,"UPDATE tool_calls SET status='running'")],
  ["call identity mismatch",f=>f.update(f.dbPath,"UPDATE tool_calls SET codex_item_id='different'")],
  ["orphan output",f=>f.update(f.dbPath,"PRAGMA foreign_keys=OFF; UPDATE tool_outputs SET tool_call_id='missing' WHERE id='history-0-output'")],
  ["missing CLI result",f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ["duplicate CLI call",f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.payload.type==='function_call');rs.splice(i,0,rs[i]);})],
  ["duplicate CLI result",f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.payload.type==='function_call_output');rs.splice(i,0,rs[i]);})],
  ["CLI arguments mismatch",f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call').payload.arguments='{}';})],
  ["CLI output mismatch",f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output+='wrong';})],
  ["forged truncation suffix",f=>f.editRollout(1,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output+='wrong';})],
  ["verifier tool call",f=>f.editRollout(0,rs=>{rs.splice(-1,0,{timestamp:'2026-09-29T00:00:00Z',type:'response_item',payload:{type:'function_call',name:'shell_command',call_id:'extra',arguments:'{}'}});})],
  ["verifier missing terminal",f=>f.editRollout(0,rs=>rs.pop())],
  ["third CLI turn",f=>f.editRollout(0,rs=>rs.push({timestamp:'2026-09-29T00:00:00Z',type:'event_msg',payload:{type:'task_started',turn_id:'extra'}}))],
  ["known verifier ID mismatch",f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='different' WHERE component='mission-verifier'")],
  ["verifier still active",f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE component='mission-verifier'")],
  ["verification not passed",f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='FAIL'")],
  ["queued owner",f=>f.update(f.dbPath,"UPDATE missions SET owner_instance_id='old-owner' WHERE id='queued-unused'")],
  ["queued attempt",f=>f.update(f.dbPath,"UPDATE mission_attempts SET mission_id='queued-unused' WHERE id='history-1-attempt'")],
])test(`settled tool history refuses ${name}`,async()=>{
  const f=settledToolFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

test("settled failed no-tool history can retain ownership without replay or history mutation", async () => {
  const f=dormantFixture();
  const pins=[f.dbPath,f.journal,...f.rollouts,path.join(f.options.codexHome,"state_5.sqlite")];
  const before=pins.map(file=>fs.readFileSync(file));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true); assert.equal(result.businessOperationsReplayed,0);
  result.retained.forEach((r,i)=>{assert.equal(r.historicalExitCode,null);assert(fs.readFileSync(r.path).equals(f.before[i]));});
  pins.forEach((file,i)=>assert(fs.readFileSync(file).equals(before[i])));
  console.log("DORMANT_STARTUP_HISTORY "+JSON.stringify({retainedMarkers:result.retained.length,historyUnchanged:true,replayed:0}));
});

for (const [name, mutate] of [
  ["unsettled dispatch", f => f.update(f.dbPath,"UPDATE dispatch_attempts SET state='AMBIGUOUS'")],
  ["recoverable mission", f => f.update(f.dbPath,"UPDATE missions SET status='RECOVERING'")],
  ["active attempt", f => f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE'")],
  ["future ISO lease", f => f.update(f.dbPath,"UPDATE missions SET lease_expires_at='2999-01-01T00:00:00.000Z'")],
  ["malformed lease", f => f.update(f.dbPath,"UPDATE missions SET lease_expires_at='unknown'")],
  ["unbound sequence", f => f.update(f.dbPath,"UPDATE work_turn_sequences SET thread_id='other'")],
  ["pending journal", f => f.update(f.dbPath,"UPDATE mission_journal_outbox SET flushed_at=NULL")],
  ["journal partial tail", f => fs.appendFileSync(f.journal,"{")],
  ["journal mismatch", f => fs.writeFileSync(f.journal,fs.readFileSync(f.journal,"utf8").replace('"schemaVersion":1','"schemaVersion":2'))],
  ["CLI missing terminal", f => fs.writeFileSync(f.rollouts[0],fs.readFileSync(f.rollouts[0],"utf8").split("\n").slice(0,-2).join("\n")+"\n")],
  ["CLI new active turn", f => fs.appendFileSync(f.rollouts[0],JSON.stringify({timestamp:"2026-09-29T00:00:00Z",type:"event_msg",payload:{type:"task_started",turn_id:"new"}})+"\n")],
  ["CLI tool call", f => fs.writeFileSync(f.rollouts[0],fs.readFileSync(f.rollouts[0],"utf8").replace('"type":"message"','"type":"function_call"'))],
  ["CLI mismatched turn", f => fs.writeFileSync(f.rollouts[0],fs.readFileSync(f.rollouts[0],"utf8").replace('"type":"task_complete","turn_id":"history-0-turn"','"type":"task_complete","turn_id":"other"'))],
  ["CLI mismatched context", f => fs.writeFileSync(f.rollouts[0],fs.readFileSync(f.rollouts[0],"utf8").replace('"type":"turn_context","payload":{"turn_id":"history-0-turn"}','"type":"turn_context","payload":{"turn_id":"other"}'))],
  ["CLI orphan rollout", f => fs.writeFileSync(path.join(path.dirname(f.rollouts[0]),"orphan.jsonl"),"{}\n")],
  ["CLI missing rollout", f => f.update(path.join(f.options.codexHome,"state_5.sqlite"),"UPDATE threads SET rollout_path=rollout_path||'.missing'")],
  ["historical side effect even if UNKNOWN", f => f.update(f.dbPath,`INSERT INTO mission_operations
    (id,mission_id,step_id,attempt_id,operation_key,tool_name,canonical_input_hash,safety_class,status,input_json,created_at,updated_at)
    VALUES('unknown','history-0','history-0-step','history-0-attempt','unknown','shell','hash','NON_IDEMPOTENT_SIDE_EFFECT','UNKNOWN','{}','2000-01-01','2000-01-01')`)],
]) test(`dormant history refuses ${name} without touching old ownership`,async()=>{
  const f=dormantFixture(); mutate(f);
  const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options)); f.unchanged();
  assert(fs.readFileSync(f.dbPath).equals(before));
});

for (const [label,createFixture] of [["settled histories",dormantFixture],["native patch PREPARED history",nativePatchHistoryFixture]])
test("existing durable startup excludes "+label+" without rewriting them",()=>{
  const f=createFixture(),db=new DatabaseSync(f.dbPath),vm=require("node:vm");
  const ts=require("../../node_modules/typescript/lib/typescript.js"),cache=new Map();
  const load=file=>{
    if(cache.has(file))return cache.get(file);
    const module={exports:{}};cache.set(file,module.exports);
    const result=ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
    vm.runInNewContext(result.outputText,{module,exports:module.exports,require:name=>{
      if(name==="node:crypto")return require(name);
      assert(name.startsWith("."));return load(path.resolve(path.dirname(file),name+".ts"));
    }},{filename:file});return module.exports;
  };
  try{
    const {DurableWorkTurnCoordinator}=load(path.join(__dirname,"../../src/workbench/runtime/durable-work-turn.ts"));
    const before=fs.readFileSync(f.dbPath);
    const sqlite={query:sql=>db.prepare(sql),transaction(){throw new Error("Settled no-authority history must not enter a write transaction");}};
    const report=new DurableWorkTurnCoordinator(sqlite,{}).recoverOnStartup();
    assert(Object.values(report).every(rows=>rows.length===0));
    assert(fs.readFileSync(f.dbPath).equals(before));
    // Execute the real repository scan/pause methods, not a hand-written query
    // purporting to represent them. Extract only their AST nodes to avoid loading
    // Bun or invoking Workbench in this offline, no-process test.
    const source=fs.readFileSync(path.join(__dirname,"../../src/workbench/mission/repository.ts"),"utf8");
    const ast=ts.createSourceFile('repository.ts',source,ts.ScriptTarget.Latest,true);
    const cls=ast.statements.find(s=>ts.isClassDeclaration(s)&&s.name.text==='MissionRepository');
    const names=['listRecoverableMissions','commitPendingSafePauses'];
    const methods=names.map(n=>cls.members.find(m=>m.name?.getText(ast)===n).getText(ast));
    const statuses=source.match(/const ACTIVE_MISSION_STATUSES = ([^;]+);/)[0];
    const code=ts.transpileModule(statuses+'\nclass ScanOnly {\n'+methods.join('\n')+'\n}\nmodule.exports=ScanOnly;',
      {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const module={exports:{}};vm.runInNewContext(code,{module,missionFromRow:r=>r});
    const scanner=new module.exports();scanner.database={sqlite};
    scanner.commitPause=()=>{throw Error('Dormant history must not enter pause writes');};
    assert.equal(scanner.listRecoverableMissions().length,0);assert.equal(scanner.commitPendingSafePauses().length,0);
    assert(fs.readFileSync(f.dbPath).equals(before));
    console.log("DORMANT_DURABLE_STARTUP "+JSON.stringify({dispatches:2,writeTransactions:0,reportEntries:0}));
  }finally{db.close();}
});

test("unused abandoned launch retains exact historical bytes without declaring clean exit", async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.options.workbenchRoot, "artifacts", "empty-conversation"));
  const result = await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered, true); assert.equal(result.businessOperationsReplayed, 0);
  assert.equal(result.disposition, "CURRENTLY_UNUSED_PREVIOUS_EXIT_UNKNOWN");
  assert.equal(f.retained().length, 2);
  result.retained.forEach((r, i) => { assert.equal(r.historicalExitCode, null); assert(fs.readFileSync(r.path).equals(f.before[i])); assert(!fs.existsSync(f.markers[i])); });
  assert.deepEqual(f.calls, ["scan", ["reserve", 28741, 28742, 54625, 54626], "scan", "release"]);
  // No semantic work occurs; ordinary startup will acquire fresh ownership itself.
});

for (const [name, mutate] of [
  ["missing single-instance lock", f => { f.options.app.hasSingleInstanceLock = () => false; }],
  ["non-isolated defaults", f => { delete f.options.env.CODEX_WEB_GPT_CODEX_HOME; }],
  ["full runtime", f => { f.options.config.mode = "full"; }],
  ["system browser", f => { f.options.browserMode = "SYSTEM_CHROME"; }],
  ["live/unknown process", f => { f.options.scan = async () => { throw new Error("live owner"); }; }],
  ["occupied endpoint", f => { f.options.reserve = async () => { throw new Error("occupied"); }; }],
  ["dispatch history even if nominally settled", f => f.update(f.dbPath, "INSERT INTO dispatch_attempts VALUES ('existing')")],
  ["message history", f => f.update(f.dbPath, "INSERT INTO messages VALUES ('existing')")],
  ["active conversation", f => f.update(f.dbPath, "UPDATE conversations SET status='running'")],
  ["unknown workbench metadata", f => f.update(f.dbPath, "INSERT INTO workbench_meta VALUES ('unknown','1')")],
  ["unsupported schema", f => f.update(f.dbPath, "CREATE TABLE future_operations(id TEXT)")],
  ["CLI thread despite empty Workbench", f => f.update(path.join(f.options.codexHome, "state_5.sqlite"), "INSERT INTO threads VALUES ('thread')")],
  ["CLI background job", f => f.update(path.join(f.options.codexHome, "memories_1.sqlite"), "INSERT INTO jobs VALUES ('job')")],
  ["managed orphan file", f => fs.writeFileSync(path.join(f.options.workbenchRoot, "artifacts", "orphan"), "keep")],
  ["journal history", f => fs.writeFileSync(path.join(f.options.workbenchRoot, "mission-recovery.jsonl"), "{\"history\":true}\n")],
  ["CLI session file", f => { fs.mkdirSync(path.join(f.options.codexHome, "sessions")); fs.writeFileSync(path.join(f.options.codexHome, "sessions", "old.jsonl"), "keep"); }],
  ["CLI credentials", f => fs.writeFileSync(path.join(f.options.codexHome, "auth.json"), "{}")],
]) {
  test(`refuse ${name}, preserve every old marker`, async () => {
    const f = fixture(); mutate(f); await assert.rejects(reconcileUnusedRuntime(f.options)); f.unchanged();
  });
}
test("second inventory failure still releases reserved ports and retains evidence", async () => {
  const f = fixture(); let calls = 0;
  f.options.scan = async () => { if (++calls === 2) throw new Error("observation incomplete"); };
  await assert.rejects(reconcileUnusedRuntime(f.options)); f.unchanged(); assert.equal(f.calls.at(-1), "release");
});
test("SQLite/WAL drift between observations refuses retention", async () => {
  const f = fixture(); let calls = 0;
  f.options.storage = args => { const snapshot = inspectUnusedStorage(args); if (++calls === 1) f.update(f.dbPath, "INSERT INTO conversations VALUES ('new','idle')"); return snapshot; };
  await assert.rejects(reconcileUnusedRuntime(f.options), /persistent state changed/); f.unchanged();
});
test("read-only recovery inspection leaves a closed WAL-mode source without new sidecars", () => {
  const f = fixture();
  const file = path.join(f.options.codexHome, "goals_1.sqlite");
  f.update(file, "PRAGMA journal_mode=WAL");
  const before = fs.readFileSync(file);
  assert(!fs.existsSync(`${file}-wal`));
  assert(!fs.existsSync(`${file}-shm`));
  const snapshot = inspectUnusedStorage(f.options);
  assert.match(snapshot.sha256, /^[a-f0-9]{64}$/);
  assert(fs.readFileSync(file).equals(before));
  assert(!fs.existsSync(`${file}-wal`));
  assert(!fs.existsSync(`${file}-shm`));
  f.unchanged();
});
test("recovery inspection includes committed WAL content instead of reading only the main database", () => {
  const f = fixture();
  const writer = new DatabaseSync(f.dbPath);
  try {
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    writer.exec("UPDATE conversations SET status='running'");
    const before = [f.dbPath, `${f.dbPath}-wal`].map(file => fs.readFileSync(file));
    assert(before[1].length > 0);
    assert.throws(() => inspectUnusedStorage(f.options), /conversation is not idle/);
    [f.dbPath, `${f.dbPath}-wal`].forEach((file, i) => assert(fs.readFileSync(file).equals(before[i])));
    f.unchanged();
  } finally { writer.close(); }
});
test("source drift while querying a disposable snapshot refuses and removes only the snapshot", (t) => {
  const f = fixture(), write = fs.writeFileSync;
  let snapshotRoot = null;
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    const result = write(file, ...args);
    if (snapshotRoot === null && path.basename(String(file)) === "source.sqlite") {
      snapshotRoot = path.dirname(String(file));
      f.update(f.dbPath, "INSERT INTO conversations VALUES ('concurrent','idle')");
    }
    return result;
  });
  assert.throws(() => inspectUnusedStorage(f.options), /database\/WAL changed/);
  assert(snapshotRoot !== null);
  assert(!fs.existsSync(snapshotRoot));
  assert(fs.existsSync(f.dbPath));
  f.unchanged();
});
test("changed ownership is never retired using an old inspection", async () => {
  const f = fixture(); let calls = 0;
  f.options.storage = args => { const snapshot = inspectUnusedStorage(args); if (++calls === 2) fs.appendFileSync(f.markers[0], " "); return snapshot; };
  await assert.rejects(reconcileUnusedRuntime(f.options), /ownership record changed/);
  assert.equal(f.retained().length, 0); assert(fs.readFileSync(f.markers[1]).equals(f.before[1]));
});
test("lost single-instance lock before retention refuses", async () => {
  const f = fixture(); let held = true;
  f.options.app.hasSingleInstanceLock = () => held;
  f.options.storage = args => { const snapshot = inspectUnusedStorage(args); held = false; return snapshot; };
  await assert.rejects(reconcileUnusedRuntime(f.options), /ownership lost/); f.unchanged();
});
test("ordinary startup invokes recovery before creating windows/control/browser", () => {
  const source = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");
  const start = source.slice(source.indexOf("async function start()"));
  const call = start.indexOf("await reconcileUnusedRuntime(");
  assert(call > 0 && call < start.indexOf("mainWindow = createWindow("));
  assert(call < start.indexOf("new BrowserControlServer("));
  assert(call < start.indexOf("browserHost = createConfiguredBrowserHost("));
  assert.equal(start.match(/runtimeSupervisor = new RuntimeSupervisor\(/g).length, 1);
  assert(start.slice(call - 270, call).includes("!startupPolicy.deferred"));
});

test("configuration drift does not retire either owner", async () => {
  const f = fixture(); let calls = 0;
  f.options.storage = args => { const snapshot = inspectUnusedStorage(args); if (++calls === 2) fs.appendFileSync(path.join(f.options.coreHome, "config.json"), " "); return snapshot; };
  await assert.rejects(reconcileUnusedRuntime(f.options), /runtime configuration changed/); f.unchanged();
});
test("partial retention failure preserves originals and a subsequent attempt rechecks everything", async (t) => {
  const f = fixture(), rename = fs.renameSync; let moves = 0;
  const mocked = t.mock.method(fs, "renameSync", (...args) => {
    if (++moves === 2) throw new Error("synthetic IO failure"); return rename(...args);
  });
  await assert.rejects(reconcileUnusedRuntime(f.options), /synthetic IO failure/);
  mocked.mock.restore();
  assert.equal(f.retained().length, 1); assert(!fs.existsSync(f.markers[0]));
  assert(fs.readFileSync(f.markers[1]).equals(f.before[1]));
  assert(fs.readFileSync(path.join(f.options.coreHome, "runtime", f.retained()[0])).equals(f.before[0]));
  f.calls.length = 0;
  const completed = await reconcileUnusedRuntime(f.options);
  assert.equal(completed.retained.length, 1); assert.equal(f.retained().length, 2);
  assert.equal(f.calls.filter(c => c === "scan").length, 2);
});
function dormantLeaseFixture({ released = true, thread = "history-0-thread", mission = "history-0", owner = "expired-owner", expiry = "2026-09-29T00:00:00.000Z" } = {}) {
  const f = dormantFixture(), db = new DatabaseSync(f.dbPath);
  try {
    db.prepare(`INSERT INTO mission_thread_leases
      (thread_id,mission_id,owner_instance_id,lease_epoch,fence_token,lease_expires_at,created_at,updated_at)
      VALUES(?,?,?,1,1,?,'2026-09-29T00:00:00Z','2026-09-29T00:00:00Z')`)
      .run(thread, released ? null : mission, released ? null : owner, released ? null : expiry);
  } finally { db.close(); }
  return f;
}

for (const released of [true, false]) test(`correlated dormant ${released ? "released" : "expired bound"} thread lease preserves history`, async () => {
  const f = dormantLeaseFixture({ released });
  const pins = [f.dbPath, f.journal, ...f.rollouts];
  const before = pins.map(file => fs.readFileSync(file));
  const result = await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered, true);
  assert.equal(result.businessOperationsReplayed, 0);
  result.retained.forEach((r, i) => {
    assert.equal(r.historicalExitCode, null);
    assert(fs.readFileSync(r.path).equals(f.before[i]));
  });
  pins.forEach((file, i) => assert(fs.readFileSync(file).equals(before[i])));
});

for (const [name, mutate] of [
  ["unbound released thread", f => f.update(f.dbPath, "UPDATE mission_thread_leases SET thread_id='orphan'")],
  ["partially released owner", f => f.update(f.dbPath, "UPDATE mission_thread_leases SET owner_instance_id='old-owner'")],
  ["partially released expired expiry", f => f.update(f.dbPath, "UPDATE mission_thread_leases SET lease_expires_at='2026-09-29T00:00:00Z'")],
  ["partially released future expiry", f => f.update(f.dbPath, "UPDATE mission_thread_leases SET lease_expires_at='2999-01-01T00:00:00Z'")],
  ["mismatched bound mission", f => f.update(f.dbPath, "UPDATE mission_thread_leases SET mission_id='history-1',owner_instance_id='old-owner',lease_expires_at='2026-09-29T00:00:00Z'")],
]) test(`dormant thread lease rejects ${name}`, async () => {
  const f = dormantLeaseFixture(); mutate(f);
  const before = fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));
  f.unchanged(); assert(fs.readFileSync(f.dbPath).equals(before));
});

// Two non-executed approval histories observed with fixed Codex 0.146.1:
// command declined/SENT, and a never-decided patch cancelled/ABANDONED.
// The latter deliberately retains an in_progress UI row, not a fake success.
function deniedHistoryFixture() {
  const f = dormantFixture(), db = new DatabaseSync(f.dbPath), at = "2026-09-29T00:00:00.000Z";
  const canonical = value => {
    const sort = v => Array.isArray(v) ? v.map(sort) : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
    return JSON.stringify(sort(value));
  };
  const hash = v => require("node:crypto").createHash("sha256").update(v).digest("hex");
  const put = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => "?").join()})`).run(...Object.values(row));
  const id = "history-1", thread = id + "-thread", turn = id + "-turn", step = id + "-step", attempt = id + "-attempt";
  db.exec("PRAGMA foreign_keys=ON");
  db.prepare("UPDATE missions SET status='CANCELLED',completed_at=? WHERE id=?").run(at, id);
  db.prepare("UPDATE mission_steps SET status='CANCELLED' WHERE mission_id=?").run(id);
  db.prepare("UPDATE mission_attempts SET status='INTERRUPTED' WHERE mission_id=?").run(id);
  const evidence = {threadStarted:true, observedThreadId:thread};
  const history = [{from:null,to:"PREPARED",at,evidence:null},
    {from:"PREPARED",to:"DISPATCHING",at,evidence:{sendAuthorized:true,transport:"exec_json",workflowRunId:id,physicalSendBoundary:true}},
    {from:"DISPATCHING",to:"ACKNOWLEDGED",at,evidence}];
  db.prepare("UPDATE dispatch_attempts SET state='ACKNOWLEDGED',version=4,evidence_json=?,transition_history_json=? WHERE id=?")
    .run(JSON.stringify(evidence), JSON.stringify(history), id + "-dispatch");
  const records = fs.readFileSync(f.rollouts[1], "utf8").trim().split("\n").map(JSON.parse);
  const cli = [];
  for (const [i, name] of ["shell_command", "apply_patch"].entries()) {
    const patch = name === "apply_patch", op = `denied-op-${i}`, call = `denied-call-${i}`, item = "fixture-run:" + call;
    const input = patch ? {input:"*** Begin Patch\n*** Add File: not-executed.txt\n+fixture\n*** End Patch"} : {command:"Set-Content -LiteralPath not-executed.txt -Value fixture"};
    const command = patch ? "Apply the requested file change" : "pwsh fixture denied command";
    const output = patch ? {cancelled:true,reason:"USER_STOP_REQUESTED"} : {approvalDecision:"DECLINED",approvalPhase:"TOOL_EXECUTION",executed:false};
    const inputJson = canonical(input), outputJson = JSON.stringify(output);
    put("mission_operations", {id:op,mission_id:id,step_id:step,attempt_id:attempt,operation_key:`${step}:${name}:${hash(inputJson)}`,
      tool_name:name,canonical_input_hash:hash(inputJson),safety_class:"VERIFIABLE_SIDE_EFFECT",status:"CANCELLED",
      input_json:inputJson,output_json:outputJson,output_hash:hash(outputJson),expected_effect_json:JSON.stringify({relayCallId:call}),
      observed_effect_json:JSON.stringify({codexItemId:call,...(patch?{}:{codexExecutionCommand:command})}),created_at:at,updated_at:at,version:3});
    const method = patch ? "item/fileChange/requestApproval" : "item/commandExecution/requestApproval";
    const params = {threadId:thread,turnId:turn,itemId:call,...(patch?{grantRoot:null}:{command,cwd:f.root})};
    const request = canonical({id:i,method,params}), response = canonical({decision:patch?"cancel":"decline"});
    const identity = hash(canonical({id:i,method,threadId:thread,attemptId:attempt,operationId:op,serverName:null,phase:"TOOL_EXECUTION"}));
    const aid = "approval-" + identity.slice(0,32);
    const approval = {id:aid,conversation_id:id,mission_id:id,step_id:step,attempt_id:attempt,operation_id:op,
      operation_sequence:1,predecessor_approval_id:null,request_identity_key:identity,server_request_id_json:JSON.stringify(i),method,
      kind:patch?"FILE_CHANGE":"COMMAND",phase:"TOOL_EXECUTION",status:"RESOLVED",decision:patch?"CANCELLED":"DECLINED",
      response_state:patch?"ABANDONED":"SENT",app_server_thread_id:thread,app_server_turn_id:turn,app_server_item_id:call,
      request_json:request,request_hash:hash(request),operation_input_hash:hash(inputJson),
      scope_json:canonical({type:"EXACT_REQUEST",command:params.command??null,cwd:params.cwd??null,grantRoot:null,permissions:null,
        approvalPhase:"TOOL_EXECUTION",mcpServerName:null,mcpToolDescription:null,elicitationMode:null,elicitationId:null,requestedSchemaHash:null}),
      policy_json:canonical({sessionCaching:false,sandboxExpansion:false,amendmentsApplied:false}),response_json:response,response_hash:hash(response),
      decision_reason:patch?"app_server_session_terminated:TURN_INTERRUPTED:delivery_started=false":null,
      requested_at:at,expires_at:"2026-09-29T00:15:00.000Z",decided_at:at,response_sent_at:patch?null:at,resolved_at:at,updated_at:at,version:patch?2:4};
    put("approval_requests", approval);
    const snapshot = {approvalId:aid,conversationId:id,missionId:id,stepId:step,attemptId:attempt,operationId:op,
      requestIdentityKey:identity,operationSequence:1,predecessorApprovalId:null,kind:approval.kind,phase:approval.phase,method,
      requestHash:hash(request),responseHash:hash(response),status:"RESOLVED",decision:approval.decision,responseState:approval.response_state,version:approval.version};
    const stages = [
      ["REQUESTED", {...snapshot,responseHash:null,status:"REQUESTED",decision:"PENDING",responseState:"NONE",version:1}],
      ["DECISION_RECORDED", patch?snapshot:{...snapshot,status:"DECIDED",responseState:"PENDING",version:2}],
      [patch?"RESPONSE_ABANDONED":"RESPONSE_SENT",patch?snapshot:{...snapshot,status:"DECIDED",version:3}],
      ["RESOLVED",snapshot],
    ];
    stages.forEach(([event_type, value], n) => {
      const raw = canonical(value);
      put("approval_events",{id:aid+":"+(n+1),approval_id:aid,conversation_id:id,sequence:n+1,event_type,snapshot_json:raw,snapshot_hash:hash(raw),created_at:at});
    });
    put("messages",{id:op+"-call-message",conversation_id:id,seq:i*2+2,event_type:"TOOL_CALL",item_id:item,role:"tool",content:command,
      metadata_json:JSON.stringify({name,status:"in_progress"}),created_at:at});
    put("tool_calls",{id:op+"-ui",conversation_id:id,message_id:op+"-call-message",codex_item_id:item,name,command,
      status:patch?"in_progress":"failed",exit_code:patch?null:-1,started_at:at,completed_at:patch?null:at});
    if (!patch) {
      put("messages",{id:op+"-output-message",conversation_id:id,seq:3,event_type:"TOOL_OUTPUT",item_id:item,role:"tool",content:"",
        metadata_json:JSON.stringify({status:"declined",exitCode:null}),created_at:at});
      put("tool_outputs",{id:op+"-output",tool_call_id:op+"-ui",conversation_id:id,content:"exec command rejected by user",exit_code:-1,created_at:at});
    }
    cli.push({type:"response_item",payload:patch?{type:"custom_tool_call",name,call_id:call,input:input.input}
      :{type:"function_call",name,call_id:call,arguments:inputJson}},
      {type:"response_item",payload:{type:patch?"custom_tool_call_output":"function_call_output",call_id:call,
        output:patch?"aborted by user after 68.8s":"exec command rejected by user"}});
  }
  records.splice(5,0,...cli.map(r=>({...r,timestamp:at})));
  fs.writeFileSync(f.rollouts[1],records.map(JSON.stringify).join("\n")+"\n");
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length,0);db.close();
  f.editRollout=edit=>{const rs=fs.readFileSync(f.rollouts[1],"utf8").trim().split("\n").map(JSON.parse);edit(rs);fs.writeFileSync(f.rollouts[1],rs.map(JSON.stringify).join("\n")+"\n");};
  f.editEvent=edit=>{
    const fixtureDb=new DatabaseSync(f.dbPath);
    try {
      const e=fixtureDb.prepare("SELECT * FROM approval_events WHERE sequence=2 ORDER BY approval_id LIMIT 1").get();
      const value=JSON.parse(e.snapshot_json);edit(value);e.snapshot_json=canonical(value);e.snapshot_hash=hash(e.snapshot_json);
      fixtureDb.prepare("DELETE FROM approval_events WHERE id=?").run(e.id);
      fixtureDb.prepare(`INSERT INTO approval_events (${Object.keys(e).join()}) VALUES (${Object.keys(e).map(()=>"?").join()})`).run(...Object.values(e));
    } finally {fixtureDb.close();}
  };
  return f;
}

test("denied never-dispatched tools retain cancelled history and old ACKNOWLEDGED without replay", async () => {
  const f=deniedHistoryFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  result.retained.forEach((r,i)=>{assert.equal(r.historicalExitCode,null);assert(fs.readFileSync(r.path).equals(f.before[i]));});
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(db.prepare("SELECT state FROM dispatch_attempts WHERE id='history-1-dispatch'").get().state,"ACKNOWLEDGED");
  assert.equal(db.prepare("SELECT status FROM tool_calls WHERE name='apply_patch'").get().status,"in_progress");db.close();
});

for(const [name,mutate] of [
  ["dispatched operation",f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at")],
  ["completed operation",f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=created_at")],
  ["unknown operation",f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ["recoverable cancelled owner",f=>f.update(f.dbPath,"UPDATE missions SET status='RECOVERING' WHERE id='history-1'")],
  ["active attempt",f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE mission_id='history-1'")],
  ["live lease",f=>f.update(f.dbPath,"UPDATE missions SET lease_expires_at='2999-01-01T00:00:00Z'")],
  ["ambiguous dispatch",f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='AMBIGUOUS' WHERE id='history-1-dispatch'")],
  ["missing dispatch acknowledgement",f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET transition_history_json='[]' WHERE id='history-1-dispatch'")],
  ["pending approval",f=>f.update(f.dbPath,"UPDATE approval_requests SET status='DECIDED',resolved_at=NULL,response_state='PENDING',response_sent_at=NULL")],
  ["unknown approval response",f=>f.update(f.dbPath,"UPDATE approval_requests SET response_state='UNKNOWN',response_sent_at=NULL")],
  ["approved request",f=>f.update(f.dbPath,"UPDATE approval_requests SET decision='APPROVED'")],
  ["request hash mismatch",f=>f.update(f.dbPath,"UPDATE approval_requests SET request_hash='wrong'")],
  ["response hash mismatch",f=>f.update(f.dbPath,"UPDATE approval_requests SET response_hash='wrong'")],
  ["input hash mismatch",f=>f.update(f.dbPath,"UPDATE approval_requests SET operation_input_hash='wrong'")],
  ["call identity mismatch",f=>f.update(f.dbPath,"UPDATE approval_requests SET app_server_item_id='other'")],
  ["missing event",f=>f.update(f.dbPath,"DELETE FROM approval_events WHERE sequence=2")],
  ["rehash forged approved audit",f=>f.editEvent(e=>{e.decision="APPROVED";})],
  ["rehash forged audit lineage",f=>f.editEvent(e=>{e.attemptId="other";})],
  ["rehash forged audit version",f=>f.editEvent(e=>{e.version=99;})],
  ["audit sequence gap",f=>f.update(f.dbPath,"DELETE FROM approval_events WHERE sequence=1")],
  ["sandbox expansion",f=>f.update(f.dbPath,`UPDATE approval_requests SET policy_json='{"amendmentsApplied":false,"sandboxExpansion":true,"sessionCaching":false}'`)],
  ["extra observed effect",f=>f.update(f.dbPath,`UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.filesWritten',1)`)],
  ["extra expected effect",f=>f.update(f.dbPath,`UPDATE mission_operations SET expected_effect_json=json_set(expected_effect_json,'$.sideEffect',true)`)],
  ["wrong approval scope",f=>f.update(f.dbPath,`UPDATE approval_requests SET scope_json=json_set(scope_json,'$.type','SESSION')`)],
  ["late approval resolution",f=>f.update(f.dbPath,"UPDATE approval_requests SET resolved_at='2999-01-01T00:00:00Z',updated_at='2999-01-01T00:00:00Z'")],
  ["missing approval",f=>f.update(f.dbPath,"DELETE FROM approval_events; DELETE FROM approval_requests")],
  ["delivery had started",f=>f.update(f.dbPath,"UPDATE approval_requests SET decision_reason='app_server_session_terminated:TURN_INTERRUPTED:delivery_started=true' WHERE kind='FILE_CHANGE'")],
  ["UI patch claims success",f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0,completed_at=started_at WHERE name='apply_patch'")],
  ["UI rejection missing",f=>f.update(f.dbPath,"DELETE FROM tool_outputs")],
  ["UI wrong rejection",f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='executed successfully'")],
  ["CLI missing patch receipt",f=>f.editRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),1))],
  ["CLI patch input mismatch",f=>f.editRollout(rs=>{rs.find(r=>r.payload.type==='custom_tool_call').payload.input+='different';})],
  ["CLI patch success",f=>f.editRollout(rs=>{rs.find(r=>r.payload.type==='custom_tool_call_output').payload.output='Success. Updated files';})],
  ["CLI shell success",f=>f.editRollout(rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output='Exit code: 0\nWall time: 0.1 seconds\nOutput:\n';})],
  ["CLI completed instead of aborted",f=>f.editRollout(rs=>{rs.at(-1).payload.type='task_complete';})],
  ["CLI duplicate patch call",f=>f.editRollout(rs=>{const n=rs.findIndex(r=>r.payload.type==='custom_tool_call');rs.splice(n,0,rs[n]);})],
]) test(`denied history refuses ${name}`,async()=>{
  const f=deniedHistoryFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

function timeoutHistoryFixture() {
  const f=deniedHistoryFixture(),db=new DatabaseSync(f.dbPath);
  const canonical=v=>JSON.stringify((function sort(x){return Array.isArray(x)?x.map(sort):x&&typeof x==="object"?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;})(v));
  const hash=v=>require("node:crypto").createHash("sha256").update(v).digest("hex");
  const at="2026-09-29T00:00:00.000Z", time=n=>"2026-09-29T00:15:00."+String(n).padStart(3,"0")+"Z";
  const op="denied-op-0",call="denied-call-0",id="history-1",step=id+"-step",attempt=id+"-attempt";
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("DELETE FROM approval_events WHERE approval_id IN (SELECT id FROM approval_requests WHERE operation_id='denied-op-1'); DELETE FROM approval_requests WHERE operation_id='denied-op-1'; DELETE FROM tool_calls WHERE id='denied-op-1-ui'; DELETE FROM messages WHERE id='denied-op-1-call-message'; DELETE FROM mission_operations WHERE id='denied-op-1'");
  db.exec("UPDATE missions SET status='WAITING_USER',completed_at=NULL WHERE id='history-1'; UPDATE mission_steps SET status='WAITING_USER' WHERE mission_id='history-1'; UPDATE dispatch_attempts SET state='SETTLED' WHERE id='history-1-dispatch'");
  db.prepare("UPDATE mission_attempts SET status='FAILED_RECOVERABLE',started_at=?,ended_at=?,failure_class='WORKBENCH_PROCESS_LOST',failure_code='durable_work_turn_recovery_blocked',failure_summary='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error' WHERE id=?").run(at,time(7),attempt);
  const output=canonical({approvalDecision:"TIMED_OUT",approvalPhase:"TOOL_EXECUTION",executed:false});
  db.prepare("UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT',output_json=?,output_hash=?,updated_at=? WHERE id=?").run(output,hash(output),time(3),op);
  const a=db.prepare("SELECT * FROM approval_requests").get(),response=canonical({decision:"cancel"});
  db.prepare("UPDATE approval_requests SET decision='TIMED_OUT',response_json=?,response_hash=?,decided_at=?,response_sent_at=?,resolved_at=?,updated_at=? WHERE id=?").run(response,hash(response),time(1),time(2),time(4),time(4),a.id);
  const es=db.prepare("SELECT * FROM approval_events ORDER BY sequence").all();db.exec("DELETE FROM approval_events");
  const put=(table,row)=>db.prepare("INSERT INTO "+table+" ("+Object.keys(row).join()+") VALUES ("+Object.keys(row).map(()=>"?").join()+")").run(...Object.values(row));
  for(const e of es){
    const snap=JSON.parse(e.snapshot_json);
    if(e.sequence>1){snap.decision="TIMED_OUT";snap.responseHash=hash(response);e.created_at=time(e.sequence===2?1:e.sequence===3?2:4);}
    if(e.sequence===2)e.event_type="TIMED_OUT";
    e.snapshot_json=canonical(snap);e.snapshot_hash=hash(e.snapshot_json);put("approval_events",e);
  }
  db.prepare("UPDATE tool_calls SET status='declined',exit_code=NULL,completed_at=? WHERE id=?").run(time(5),op+"-ui");
  db.prepare("UPDATE tool_outputs SET content='',exit_code=NULL,created_at=? WHERE tool_call_id=?").run(time(5),op+"-ui");
  db.prepare("UPDATE messages SET created_at=? WHERE id=?").run(time(5),op+"-output-message");
  const operation=db.prepare("SELECT * FROM mission_operations WHERE id=?").get(op);
  const states=[["TOOL_DECISION",{operationId:op,operationKey:operation.operation_key,missionEvent:"TOOL_PREPARED",toolName:"shell_command",safetyClass:"NON_IDEMPOTENT_SIDE_EFFECT",canonicalInputHash:operation.canonical_input_hash}],
    ["MISSION_STATE_CHANGE",{missionEvent:"TOOL_EXECUTION_CORRELATED",operationId:op,codexItemId:call}]];
  const journal=fs.readFileSync(f.journal,"utf8").trim().split("\n");let previous=hash(journal.at(-1));
  for(const [event,state] of states){
    const seq=journal.length+1,cid=op+"-checkpoint-"+seq,raw=canonical(state),payload=canonical({schemaVersion:1,sequence:seq,previousRecordHash:previous});
    put("mission_checkpoints",{id:cid,sequence:seq,mission_id:id,step_id:step,attempt_id:attempt,operation_id:op,event_type:event,state_json:raw,state_hash:hash(raw),created_at:at,fencing_token:0});
    put("mission_journal_outbox",{sequence:seq,checkpoint_id:cid,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:at,flushed_at:at});
    journal.push(payload);previous=hash(payload);
  }
  fs.writeFileSync(f.journal,journal.join("\n")+"\n");db.close();
  f.editRollout(rs=>{
    for(let i=rs.length-1;i>=0;i--)if(rs[i].payload.call_id==="denied-call-1"||rs[i].payload.type==="function_call_output")rs.splice(i,1);
    rs.find(r=>r.payload.type==="function_call").payload.internal_chat_message_metadata_passthrough={turn_id:id+"-turn"};
    rs.at(-1).timestamp=time(6);
  });
  f.editTimeoutEvent=(edit,type)=>{
    const d=new DatabaseSync(f.dbPath),e=d.prepare("SELECT * FROM approval_events WHERE sequence=2").get(),value=JSON.parse(e.snapshot_json);edit(value);
    if(type)e.event_type=type;e.snapshot_json=canonical(value);e.snapshot_hash=hash(e.snapshot_json);d.prepare("DELETE FROM approval_events WHERE id=?").run(e.id);const keys=Object.keys(e);
    d.prepare("INSERT INTO approval_events ("+keys.join()+") VALUES ("+keys.map(()=>"?").join()+")").run(...Object.values(e));d.close();
  };
  f.editTimeoutCheckpoint=edit=>{
    const d=new DatabaseSync(f.dbPath),e=d.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence DESC").get(op),v=JSON.parse(e.state_json);edit(v);
    const raw=canonical(v);d.prepare("UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?").run(raw,hash(raw),e.id);d.close();
  };
  return f;
}

test("timeout cancellation binds audit and blank declined UI to aborted final CLI call without inventing a result",async()=>{
  const f=timeoutHistoryFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-1'").get().status,"WAITING_USER");
  assert.equal(db.prepare("SELECT decision FROM approval_requests").get().decision,"TIMED_OUT");db.close();
});

for(const [name,mutate] of [
  ["dispatch started",f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at")],
  ["completion time",f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at")],
  ["unknown operation",f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ["wrong safety class",f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='READ_ONLY'")],
  ["wrong mission state",f=>f.update(f.dbPath,"UPDATE missions SET status='CANCELLED' WHERE id='history-1'")],
  ["unsettled dispatch",f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE id='history-1-dispatch'")],
  ["wrong attempt error",f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='other' WHERE id='history-1-attempt'")],
  ["premature timeout",f=>f.update(f.dbPath,"UPDATE approval_requests SET expires_at='2999-01-01T00:00:00Z'")],
  ["missing sent evidence",f=>f.update(f.dbPath,"UPDATE approval_requests SET response_state='PENDING',response_sent_at=NULL")],
  ["unknown delivery",f=>f.update(f.dbPath,"UPDATE approval_requests SET response_state='UNKNOWN',response_sent_at=NULL")],
  ["wrong cancel response",f=>f.update(f.dbPath,"UPDATE approval_requests SET response_json='{\"decision\":\"accept\"}'")],
  ["missing timeout event",f=>f.update(f.dbPath,"DELETE FROM approval_events WHERE sequence=2")],
  ["decision event instead of timeout",f=>f.editTimeoutEvent(()=>{},"DECISION_RECORDED")],
  ["rehash wrong timeout decision",f=>f.editTimeoutEvent(v=>v.decision="APPROVED")],
  ["rehash wrong timeout lineage",f=>f.editTimeoutEvent(v=>v.operationId="other")],
  ["missing correlation checkpoint",f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET operation_id=NULL WHERE event_type='MISSION_STATE_CHANGE'")],
  ["rehash contradictory checkpoint",f=>f.editTimeoutCheckpoint(v=>v.codexItemId="other")],
  ["extra observed effect",f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.filesWritten',1)")],
  ["UI nonblank output",f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='executed'")],
  ["UI exit code",f=>f.update(f.dbPath,"UPDATE tool_calls SET exit_code=0")],
  ["UI output exit code",f=>f.update(f.dbPath,"UPDATE tool_outputs SET exit_code=0")],
  ["UI success",f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed'")],
  ["UI before sent",f=>f.update(f.dbPath,"UPDATE tool_calls SET completed_at=started_at")],
  ["CLI no call",f=>f.editRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==="function_call"),1))],
  ["CLI duplicate call",f=>f.editRollout(rs=>{const n=rs.findIndex(r=>r.payload.type==="function_call");rs.splice(n,0,rs[n]);})],
  ["CLI different arguments",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.arguments='{"command":"different"}')],
  ["CLI wrong turn metadata",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.internal_chat_message_metadata_passthrough.turn_id="other")],
  ["CLI wrong namespace",f=>f.editRollout(rs=>rs.find(r=>r.payload.type==="function_call").payload.namespace="other")],
  ["CLI late call",f=>f.editRollout(rs=>{const n=rs.findIndex(r=>r.payload.type==="function_call");rs[n].timestamp="2026-09-29T00:14:00Z";rs[n+1].timestamp=rs[n].timestamp;})],
  ["CLI fabricated result",f=>f.editRollout(rs=>rs.splice(-1,0,{timestamp:rs.at(-1).timestamp,type:"response_item",payload:{type:"function_call_output",call_id:"denied-call-0",output:"exec command rejected by user"}}))],
  ["CLI completed not aborted",f=>f.editRollout(rs=>rs.at(-1).payload.type="task_complete")],
  ["CLI terminal error",f=>f.editRollout(rs=>rs.at(-1).payload.error={message:"unknown"})],
  ["CLI premature abort",f=>f.editRollout(rs=>rs.at(-1).timestamp="2026-09-29T00:14:00Z")],
  ["CLI missing terminal",f=>f.editRollout(rs=>rs.pop())],
  ["CLI extra turn",f=>f.editRollout(rs=>rs.push({...rs.at(-1),payload:{type:"task_started",turn_id:"new"}}))]
])test("timeout history refuses "+name,async()=>{
  const f=timeoutHistoryFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

function inventory(extra = []) {
  const row = (pid, parentPid, name, scoped = false, inspectable = true) => ({ pid, parentPid, name, scoped, inspectable });
  const records = [row(2, 1, "powershell.exe", true), row(3, 2, "Codex Web GPT.exe", true), row(4, 3, "Codex Web GPT.exe", true), ...extra];
  return { value: { completed: true, count: records.length, records }, row, options: { currentPid: 3, oldPids: [100, 101] } };
}
test("inventory excludes only actual current launcher ancestry and descendants", () => {
  const f = inventory(); assert.equal(assertProcessInventory(f.value, f.options).matching, 0);
});
for (const [name, record] of [
  ["old owner", { pid: 100, parentPid: 1, name: "Codex Web GPT.exe", scoped: false, inspectable: true }],
  ["old descendant", { pid: 9, parentPid: 101, name: "helper.exe", scoped: false, inspectable: true }],
  ["orphan controller in previous package", { pid: 9, parentPid: 1, name: "powershell.exe", scoped: true, inspectable: true }],
  ["unknown relevant executable", { pid: 9, parentPid: 1, name: "bun.exe", scoped: false, inspectable: false }],
  ["uninspectable launcher", { pid: 9, parentPid: 1, name: "Codex Web GPT.exe", scoped: false, inspectable: false }],
]) test(`inventory refuses ${name}`, () => { const f = inventory([record]); assert.throws(() => assertProcessInventory(f.value, f.options)); });
test("a fully inspected different installation is not a candidate conflict by basename alone", () => {
  const f = inventory([{ pid: 9, parentPid: 1, name: "Codex Web GPT.exe", scoped: false, inspectable: true }]);
  assert.equal(assertProcessInventory(f.value, f.options).matching, 0);
});

test("common workspace scope matches descendant resources, not a supervisor cwd or prefix sibling", async () => {
  const f = fixture();
  let scans = 0;
  f.options.scan = async ({ roots }) => {
    scans++;
    assert.equal(roots.at(-1), f.root + path.sep);
    const matches = value => roots.some(root => value.toLowerCase().includes(root.toLowerCase()));
    assert.equal(matches(`node kernel.js --working-dir "${f.root}"`), false);
    assert.equal(matches(`node "${f.root}-unrelated${path.sep}run.cjs"`), false);
    assert.equal(matches(`node "${path.join(f.root, "previous-package", "run.cjs")}"`), true);
    assert.equal(matches(`bun --home "${f.options.coreHome}"`), true);
    assert.equal(matches(path.join(f.root, "old-package", "Codex Web GPT.exe")), true);
  };
  await reconcileUnusedRuntime(f.options);
  assert.equal(scans, 2);
});

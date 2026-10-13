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

// Actual current writers; only CLI transport records are synthetic. The producer
// cannot access production state: it accepts only this test's fresh temp root.
function stoppedScriptWriterFixture(closed=true,revision=false,unstarted=false,declined=false) {
  const f=fixture(true),cp=require('node:child_process');
  const bun=process.env.ZLP_TEST_BUN;
  assert(bun && path.isAbsolute(bun),'Explicit pinned test Bun is required');
  const result=cp.spawnSync(bun,[path.join(__dirname,'../../tests/fixtures/stopped-script-history.ts'),f.root,closed?'closed':'open',revision?'revision':'single',declined?'declined':unstarted?'unstarted':'started'],
    {cwd:path.join(__dirname,'../..'),windowsHide:true,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);assert.equal(result.signal,null);
  const ids=JSON.parse(result.stdout.trim());Object.assign(f,ids);
  f.rollouts=[ids.rollout];f.journal=path.join(f.options.workbenchRoot,'mission-recovery.jsonl');
  const cli=new DatabaseSync(path.join(f.options.codexHome,'state_5.sqlite'));
  cli.prepare('INSERT INTO threads(id,rollout_path) VALUES(?,?)').run('stopped-script-thread',ids.rollout);cli.close();
  f.writer=JSON.parse(fs.readFileSync(path.join(f.root,'writer-shape.json'),'utf8'));
  f.editStopCheckpoint=(event,edit)=>{
    const db=new DatabaseSync(f.dbPath),hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
    const c=db.prepare('SELECT * FROM mission_checkpoints').all().find(c=>JSON.parse(c.state_json).missionEvent===event);
    assert(c);const state=JSON.parse(c.state_json);edit(state);const raw=JSON.stringify(state);
    db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
    const lines=[];let previous=null;
    for(const o of db.prepare('SELECT * FROM mission_journal_outbox ORDER BY sequence').all()) {
      const p=JSON.parse(o.payload);p.previousRecordHash=previous;if(o.checkpoint_id===c.id)p.payloadHash=hash(raw);
      const payload=JSON.stringify(p);db.prepare('UPDATE mission_journal_outbox SET payload=?,payload_hash=?,previous_record_hash=? WHERE sequence=?')
        .run(payload,hash(payload),previous,o.sequence);lines.push(payload);previous=hash(payload);
    }
    db.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  };
  f.editStopDispatch=edit=>{
    const db=new DatabaseSync(f.dbPath),d=db.prepare('SELECT * FROM dispatch_attempts').get();
    const h=JSON.parse(d.transition_history_json),e=JSON.parse(d.evidence_json);edit(h,e);
    db.prepare('UPDATE dispatch_attempts SET transition_history_json=?,evidence_json=?').run(JSON.stringify(h),JSON.stringify(e));db.close();
  };
  f.editStopWire=edit=>{const rs=fs.readFileSync(ids.rollout,'utf8').trim().split('\n').map(JSON.parse);edit(rs);
    fs.writeFileSync(ids.rollout,rs.map(r=>JSON.stringify(r)).join('\n')+'\n');};
  f.editStopOperation=(callId,edit)=>{
    const db=new DatabaseSync(f.dbPath),o=db.prepare('SELECT * FROM mission_operations').all()
      .find(o=>JSON.parse(o.expected_effect_json)?.relayCallId===callId);assert(o);edit(o);
    const fields=['operation_key','status','version','expected_effect_json','observed_effect_json','output_json','output_hash'];
    db.prepare('UPDATE mission_operations SET '+fields.map(k=>k+'=?').join(',')+' WHERE id=?').run(...fields.map(k=>o[k]),o.id);db.close();
  };
  f.editDeclineApproval=edit=>{
    const db=new DatabaseSync(f.dbPath),a=db.prepare('SELECT * FROM approval_requests').get();assert(a);edit(a);
    const keys=Object.keys(a).filter(k=>k!=='id');
    db.prepare('UPDATE approval_requests SET '+keys.map(k=>k+'=?').join(',')+' WHERE id=?').run(...keys.map(k=>a[k]),a.id);db.close();
  };
  return f;
}

test('actual declined revision writer retains refusal and committed prefix without replay',async()=>{
  const f=stoppedScriptWriterFixture(true,true,false,true),pins=[f.dbPath,f.journal,...f.rollouts,path.join(f.root,'check.ps1')],before=pins.map(p=>fs.readFileSync(p));
  console.log(JSON.stringify({declinedRevisionWriterEvidence:path.join(f.root,'writer-shape.json')}));
  assert.deepEqual(f.writer.operations.map(o=>o.status),['COMPLETED','COMPLETED','COMPLETED','CANCELLED']);
  assert.equal(f.writer.operation.version,3);
  assert.equal(f.writer.operation.dispatchStartedAt,null);
  assert.equal(f.writer.operation.completedAt,null);
  assert.deepEqual(f.writer.approvalEvents.map(e=>e.event_type),['REQUESTED','DECISION_RECORDED','RESPONSE_SENT','RESOLVED']);
  const s=inspectUnusedStorage(f.options);assert.equal(s.retainedUnknownOperations.length,0);
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

test('actual unstarted revision writer retains cancellation and committed prefix without replay',async()=>{
  const f=stoppedScriptWriterFixture(true,true,true),pins=[f.dbPath,f.journal,...f.rollouts,path.join(f.root,'check.ps1')],before=pins.map(p=>fs.readFileSync(p));
  console.log(JSON.stringify({unstartedRevisionWriterEvidence:path.join(f.root,'writer-shape.json')}));
  assert.deepEqual(f.writer.operations.map(o=>o.status),['COMPLETED','COMPLETED','COMPLETED','CANCELLED']);
  assert.equal(f.writer.operation.observedEffect,null);
  assert.equal(f.writer.operation.dispatchStartedAt,null);
  assert.equal(f.writer.operation.completedAt,null);
  const s=inspectUnusedStorage(f.options);assert.equal(s.retainedUnknownOperations.length,0);
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const [name,edit]of[
  ['open transport',null],
  ['closure absent',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.executionClosed=false;})],
  ['replay allowed',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.blindReplayAllowed=true;})],
  ['approval missing',f=>f.update(f.dbPath,'DELETE FROM approval_events;DELETE FROM approval_requests')],
  ['approval unknown delivery',f=>f.editDeclineApproval(a=>{a.response_state='UNKNOWN';a.response_sent_at=null;})],
  ['approval unresolved',f=>f.editDeclineApproval(a=>{a.status='DECIDED';a.resolved_at=null;})],
  ['approval accepted',f=>f.editDeclineApproval(a=>a.decision='APPROVED')],
  ['approval wrong phase',f=>f.editDeclineApproval(a=>{a.phase='MCP_TOOL_PERMISSION';a.kind='MCP_TOOL_CALL';})],
  ['approval wrong turn',f=>f.editDeclineApproval(a=>a.app_server_turn_id='foreign')],
  ['approval wrong input',f=>f.editDeclineApproval(a=>a.operation_input_hash='0'.repeat(64))],
  ['approval response hash-valid accept',f=>f.editDeclineApproval(a=>{a.response_json='{"decision":"accept"}';a.response_hash=require('node:crypto').createHash('sha256').update(a.response_json).digest('hex');})],
  ['approval different cwd hash-valid',f=>f.editDeclineApproval(a=>{const r=JSON.parse(a.request_json);r.params.cwd=path.dirname(f.root);a.request_json=JSON.stringify(r);a.request_hash=require('node:crypto').createHash('sha256').update(a.request_json).digest('hex');const s=JSON.parse(a.scope_json);s.cwd=r.params.cwd;a.scope_json=JSON.stringify(s);})],
  ['approval late decision',f=>f.editDeclineApproval(a=>a.expires_at=a.decided_at)],
  ['approval audit missing',f=>f.update(f.dbPath,"DELETE FROM approval_events WHERE event_type='RESPONSE_SENT'")],
  ['approval audit altered',f=>{
    const db=new DatabaseSync(f.dbPath),e=db.prepare("SELECT * FROM approval_events WHERE event_type='RESPONSE_SENT'").get();
    // Replace only this disposable fixture row; keep the immutable-update guard.
    db.prepare('DELETE FROM approval_events WHERE id=?').run(e.id);
    const s=JSON.parse(e.snapshot_json);s.decision='APPROVED';e.snapshot_json=JSON.stringify(s);
    e.snapshot_hash=require('node:crypto').createHash('sha256').update(e.snapshot_json).digest('hex');
    const keys=Object.keys(e);db.prepare('INSERT INTO approval_events('+keys.join(',')+') VALUES('+keys.map(()=>'?').join(',')+')').run(...keys.map(k=>e[k]));db.close();
  }],
  ['dispatch invented',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='"+f.operationId+"'")],
  ['completion invented',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE id='"+f.operationId+"'")],
  ['native result invented',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.observed_effect_json);e.nativeCommandResultObserved=true;o.observed_effect_json=JSON.stringify(e);})],
  ['lineage missing',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);delete e.scriptRevisionLineage;o.expected_effect_json=JSON.stringify(e);})],
  ['wrong patch',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.patchOperationId=f.writer.operations[0].id;o.expected_effect_json=JSON.stringify(e);})],
  ['prior cwd missing',f=>f.editStopOperation('stopped-script-original',o=>{const e=JSON.parse(o.observed_effect_json);delete e.codexExecutionCwd;o.observed_effect_json=JSON.stringify(e);})],
  ['prior result missing',f=>f.editStopOperation('stopped-script-original',o=>{o.output_json='null';o.output_hash=null;})],
  ['turn cwd missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.type==='turn_context'),1))],
  ['turn cwd different',f=>f.editStopWire(rs=>rs.find(r=>r.type==='turn_context').payload.cwd=path.dirname(f.root))],
  ['prior CLI result missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['patch CLI result missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'&&r.payload.call_id==='stopped-script-update'),1))],
  ['tail CLI namespace',f=>f.editStopWire(rs=>rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id==='stopped-script-call').payload.namespace='foreign')],
  ['tail result missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='stopped-script-call'),1))],
  ['tail result false success',f=>f.editStopWire(rs=>rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='stopped-script-call').payload.output='Exit code: 0\nWall time: 0.01 seconds\nOutput:\n')],
  ['successful CLI terminal',f=>f.editStopWire(rs=>rs.at(-1).payload.type='task_complete')],
  ['unsafe stop',f=>f.editStopCheckpoint('MISSION_STOP_RECONCILIATION_STARTED',s=>s.unsafeOperationIds=[f.operationId])],
  ['wrong stopped UI',f=>f.update(f.dbPath,"UPDATE messages SET metadata_json=json_set(metadata_json,'$.cancelledMissionIds',json('[]')) WHERE event_type='SYSTEM_STATUS'")],
  ['live lease',f=>f.update(f.dbPath,"UPDATE missions SET lease_expires_at='2999-01-01T00:00:00Z'")],
  ['current file changed',f=>fs.writeFileSync(path.join(f.root,'check.ps1'),'return 123\n')],
])test('actual declined revision refuses '+name,()=>{
  const f=stoppedScriptWriterFixture(name!=='open transport',true,false,true);if(edit)edit(f);
  const pins=[f.dbPath,f.journal,...f.rollouts,path.join(f.root,'check.ps1')],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options),{code:'abandoned_runtime_unconfirmed'});
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
});

test('actual stopped revision writer retains committed prefix and unresolved tail without replay',async()=>{
  const f=stoppedScriptWriterFixture(true,true),pins=[f.dbPath,f.journal,...f.rollouts,path.join(f.root,'check.ps1')],before=pins.map(p=>fs.readFileSync(p));
  assert.deepEqual(f.writer.operations.map(o=>o.status),['COMPLETED','COMPLETED','COMPLETED','PREPARED']);
  assert.equal(f.writer.operation.observedEffect.codexExecutionCwd,undefined);
  const s=inspectUnusedStorage(f.options);assert.equal(s.retainedUnknownOperations.length,1);
  assert.equal(s.retainedUnknownOperations[0].disposition,'UNRESOLVED_NOT_REPLAYABLE');
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  console.log(JSON.stringify({stoppedRevisionWriterEvidence:path.join(f.root,'writer-shape.json')}));
});

for(const [name,edit] of [
  ['open transport',null],
  ['closure absent',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.executionClosed=false;})],
  ['false success',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.successful=true;})],
  ['replay permission',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.blindReplayAllowed=true;})],
  ['invented native item',f=>f.editStopOperation('stopped-script-call',o=>o.observed_effect_json=JSON.stringify({codexItemId:'stopped-script-call'}))],
  ['invented dispatch',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE status='CANCELLED'")],
  ['invented completion',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE status='CANCELLED'")],
  ['wrong version',f=>f.editStopOperation('stopped-script-call',o=>o.version=3)],
  ['wrong cancel result',f=>f.editStopOperation('stopped-script-call',o=>{o.output_json='{}';o.output_hash=require('node:crypto').createHash('sha256').update(o.output_json).digest('hex');})],
  ['lineage missing',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);delete e.scriptRevisionLineage;o.expected_effect_json=JSON.stringify(e);})],
  ['wrong prior',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.previousOperationId=f.writer.operations[0].id;o.expected_effect_json=JSON.stringify(e);})],
  ['prior cwd missing',f=>f.editStopOperation('stopped-script-original',o=>{const e=JSON.parse(o.observed_effect_json);delete e.codexExecutionCwd;o.observed_effect_json=JSON.stringify(e);})],
  ['prior result forged',f=>f.editStopOperation('stopped-script-original',o=>o.output_json='{}')],
  ['wrong snapshot',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);e.directScriptRevision.bytes++;o.expected_effect_json=JSON.stringify(e);})],
  ['unsafe stop',f=>f.editStopCheckpoint('MISSION_STOP_RECONCILIATION_STARTED',s=>s.unsafeOperationIds=[f.operationId])],
  ['unsettled stop',f=>f.editStopCheckpoint('MISSION_STOP_RECONCILIATION_STARTED',s=>s.unsettledPreparedOperationIds=[f.operationId])],
  ['wrong stopped UI',f=>f.update(f.dbPath,"UPDATE messages SET metadata_json=json_set(metadata_json,'$.cancelledMissionIds',json('[]')) WHERE event_type='SYSTEM_STATUS'")],
  ['live lease',f=>f.update(f.dbPath,"UPDATE missions SET lease_expires_at='2999-01-01T00:00:00Z'")],
  ['turn cwd missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.type==='turn_context'),1))],
  ['turn cwd different',f=>f.editStopWire(rs=>rs.find(r=>r.type==='turn_context').payload.cwd=path.dirname(f.root))],
  ['session cwd different',f=>f.editStopWire(rs=>rs.find(r=>r.type==='session_meta').payload.cwd=path.dirname(f.root))],
  ['prior CLI result missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['patch CLI result missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'&&r.payload.call_id==='stopped-script-update'),1))],
  ['unexpected tail call',f=>f.editStopWire(rs=>rs.splice(rs.length-1,0,{...rs.at(-1),type:'response_item',payload:{type:'function_call',name:'shell_command',call_id:'stopped-script-call',arguments:JSON.stringify(f.writer.operation.input)}}))],
  ['unexpected tail result',f=>f.editStopWire(rs=>rs.splice(rs.length-1,0,{...rs.at(-1),type:'response_item',payload:{type:'function_call_output',call_id:'stopped-script-call',output:'aborted by user'}}))],
  ['successful CLI terminal',f=>f.editStopWire(rs=>rs.at(-1).payload.type='task_complete')],
  ['patch bytes changed',f=>fs.writeFileSync(path.join(f.root,'check.ps1'),'return 123\n')],
])test('actual unstarted revision refuses '+name,()=>{
  const f=stoppedScriptWriterFixture(name!=='open transport',true,true);if(edit)edit(f);
  const pins=[f.dbPath,f.journal,...f.rollouts,path.join(f.root,'check.ps1')],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
});

for(const [name,edit]of[
  ['open transport',null],
  ['closure absent',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.executionClosed=false;})],
  ['prior result removed',f=>f.editStopOperation('stopped-script-original',o=>{o.output_json='null';o.output_hash=null;})],
  ['prior result forged',f=>f.editStopOperation('stopped-script-original',o=>o.output_json='{}')],
  ['prior cwd missing',f=>f.editStopOperation('stopped-script-original',o=>{const e=JSON.parse(o.observed_effect_json);delete e.codexExecutionCwd;o.observed_effect_json=JSON.stringify(e);})],
  ['prior cwd changed',f=>f.editStopOperation('stopped-script-original',o=>{const e=JSON.parse(o.observed_effect_json);e.codexExecutionCwd=path.dirname(f.root);o.observed_effect_json=JSON.stringify(e);})],
  ['tail cwd invented',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.observed_effect_json);e.codexExecutionCwd=f.root;o.observed_effect_json=JSON.stringify(e);})],
  ['lineage removed',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);delete e.scriptRevisionLineage;o.expected_effect_json=JSON.stringify(e);})],
  ['wrong predecessor',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.previousOperationId=f.writer.operations[0].id;o.expected_effect_json=JSON.stringify(e);})],
  ['wrong patch',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.patchOperationId=f.writer.operations[0].id;o.expected_effect_json=JSON.stringify(e);})],
  ['snapshot changed',f=>f.editStopOperation('stopped-script-call',o=>{const e=JSON.parse(o.expected_effect_json);e.directScriptRevision.sha256='0'.repeat(64);o.expected_effect_json=JSON.stringify(e);o.operation_key=o.operation_key.replace(/:script:[a-f0-9]{64}$/,':script:'+'0'.repeat(64));})],
  ['patch result forged',f=>f.editStopOperation('stopped-script-update',o=>{const p=JSON.parse(o.output_json);p.changes[0].diff='@@ -1 +1 @@\n-return $false\n+return 123\n';o.output_json=JSON.stringify(p);})],
  ['current file changed',f=>fs.writeFileSync(path.join(f.root,'check.ps1'),'return 123\n')],
  ['turn cwd missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.type==='turn_context'),1))],
  ['turn cwd different',f=>f.editStopWire(rs=>rs.find(r=>r.type==='turn_context').payload.cwd=path.dirname(f.root))],
  ['session cwd different',f=>f.editStopWire(rs=>rs.find(r=>r.type==='session_meta').payload.cwd=path.dirname(f.root))],
  ['prior CLI result missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='stopped-script-original'),1))],
  ['patch CLI result missing',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'&&r.payload.call_id==='stopped-script-update'),1))],
  ['patch CLI end wrong',f=>f.editStopWire(rs=>rs.find(r=>r.payload.type==='patch_apply_end'&&r.payload.call_id==='stopped-script-update').payload.success=false)],
  ['tail CLI false success',f=>f.editStopWire(rs=>rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='stopped-script-call').payload.output='Exit code: 0\nWall time: 0.01 seconds\nOutput:\n')],
  ['tail CLI namespace',f=>f.editStopWire(rs=>rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id==='stopped-script-call').payload.namespace='foreign')],
  ['stop omits unresolved tail',f=>f.editStopCheckpoint('MISSION_STOP_RECONCILIATION_STARTED',s=>s.unsettledPreparedOperationIds=[])],
])test('actual stopped revision refuses '+name,()=>{
  const f=stoppedScriptWriterFixture(name!=='open transport',true);if(edit)edit(f);
  const pins=[f.dbPath,f.journal,...f.rollouts,path.join(f.root,'check.ps1')],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
});

test('actual stopped script writer history retains uncertainty without replay',async()=>{
  const f=stoppedScriptWriterFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const s=inspectUnusedStorage(f.options);
  assert.equal(s.retainedUnknownOperations.length,1);
  assert.equal(s.retainedUnknownOperations[0].disposition,'UNRESOLVED_NOT_REPLAYABLE');
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

test('actual stopped script refuses open transport without changing its acknowledged state',()=>{
  const f=stoppedScriptWriterFixture(false),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.equal(f.writer.dispatches[0].state,'ACKNOWLEDGED');
  assert.throws(()=>inspectUnusedStorage(f.options),/stopped command attempt\/effect shape/);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
});
for(const [name,edit]of[
  ['closure not proven',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.executionClosed=false;})],
  ['success substituted',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.successful=true;})],
  ['replay enabled',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.blindReplayAllowed=true;})],
  ['wrong transport thread',f=>f.editStopDispatch((h,e)=>{for(const v of [h[3].evidence,h[4].evidence,e])v.observedThreadId='other';})],
  ['ack missing',f=>f.editStopDispatch(h=>h[2].evidence.threadStarted=false)],
  ['wrong dispatch version',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET version=5")],
  ['wrong interrupted attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_code='invented'")],
  ['foreign stop operation',f=>f.editStopCheckpoint('MISSION_STOP_RECONCILIATION_STARTED',s=>s.unsafeOperationIds=['foreign'])],
  ['missing unsettled binding',f=>f.editStopCheckpoint('MISSION_STOP_RECONCILIATION_STARTED',s=>delete s.unsettledPreparedOperationIds)],
  ['different stop reason',f=>f.editStopCheckpoint('MISSION_STOP_RECONCILIATION_STARTED',s=>s.reason='UNKNOWN')],
  ['noncancelled adapter',f=>f.editStopCheckpoint('MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',s=>s.cancelled=false)],
  ['adapter exit mismatch',f=>f.editStopCheckpoint('MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',s=>s.exitCode=0)],
  ['unknown relabel',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ['invented result',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}'")],
  ['invented dispatch',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at")],
  ['live lease',f=>f.update(f.dbPath,"UPDATE missions SET lease_expires_at='2999-01-01T00:00:00Z'")],
  ['missing stop UI',f=>f.update(f.dbPath,"DELETE FROM messages WHERE event_type='SYSTEM_STATUS'")],
  ['wrong stop UI mission',f=>f.update(f.dbPath,"UPDATE messages SET metadata_json=json_set(metadata_json,'$.waitingUserMissionIds',json('[\"foreign\"]')) WHERE event_type='SYSTEM_STATUS'")],
  ['successful CLI terminal',f=>f.editStopWire(rs=>{rs.at(-1).payload={type:'task_complete',turn_id:'stopped-script-turn'};})],
  ['missing CLI observation',f=>f.editStopWire(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['CLI false success',f=>f.editStopWire(rs=>rs.find(r=>r.payload.type==='function_call_output').payload.output='Exit code: 0\nWall time: 0.01 seconds\nOutput:\n')],
  ['CLI namespace drift',f=>f.editStopWire(rs=>rs.find(r=>r.payload.type==='function_call').payload.namespace='foreign')],
  ['CLI arguments drift',f=>f.editStopWire(rs=>rs.find(r=>r.payload.type==='function_call').payload.arguments='{}')],
])test('actual stopped script refuses '+name,()=>{
  const f=stoppedScriptWriterFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
});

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

// Same completion writer as the old program: a closed verifier can return
// WAITING_USER without failing its Attempt. This is not a successful Mission.
function waitingVerifierFixture(resume=true) {
  const f=dormantFixture(),db=new DatabaseSync(f.dbPath),id='history-0',a=id+'-attempt',v=id+'-verifier';
  const hash=x=>require('node:crypto').createHash('sha256').update(x).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const nonce='0123456789abcdef0123456789abcdef',final='Please identify the next task.',reason='missing_target',gap='No concrete target.';
  db.prepare('UPDATE missions SET current_step_id=?,updated_at=? WHERE id=?').run(id+'-step',at(4.2),id);
  db.prepare("UPDATE mission_attempts SET status='SUCCEEDED',request_id='app-server-approval:work',started_at=?,ended_at=? WHERE id=?").run(at(0),at(2),a);
  db.prepare('INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,codex_turn_id,request_id,started_at,ended_at,recovery_from_attempt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(v,id,id+'-step',2,'SUCCEEDED','mission-verifier',id+'-thread',id+'-verifier-turn','app-server-approval:verifier',at(2.2),at(4),a);
  db.prepare('UPDATE mission_steps SET current_attempt_id=? WHERE id=?').run(v,id+'-step');
  const transport=resume?'exec_resume':'exec_json';
  const h=[{from:null,to:'PREPARED',at:at(.1),evidence:null},
    {from:'PREPARED',to:'DISPATCHING',at:at(.2),evidence:{sendAuthorized:true,transport,workflowRunId:id,physicalSendBoundary:true}},
    {from:'DISPATCHING',to:'ACKNOWLEDGED',at:at(.3),evidence:{threadStarted:true,observedThreadId:id+'-thread'}},
    {from:'ACKNOWLEDGED',to:'TERMINAL',at:at(1.8),evidence:{exitCode:0,streamDrained:true,finalMessageSha256:hash(final)}},
    {from:'TERMINAL',to:'SETTLED',at:at(1.9),evidence:{sqliteCommitted:true,streamDrained:true}}];
  db.prepare('UPDATE dispatch_attempts SET transport=?,version=?,transition_history_json=?,evidence_json=?,created_at=?,updated_at=? WHERE id=?')
    .run(transport,resume?5:6,JSON.stringify(h),JSON.stringify(h[4].evidence),h[0].at,h[4].at,id+'-dispatch');
  const verdict={verificationId:id+'-verdict',missionId:id,status:'WAITING_USER',checkedAt:at(4.1),repairAttempt:0,
    candidateFinalHash:hash(final),reasonCode:reason,recommendedNextAction:'ASK_USER',evidence:[],gaps:[{gapId:'gap-1',actual:gap}]};
  db.prepare('INSERT INTO mission_verification_results(id,mission_id,step_id,status,criteria_json,evidence_json,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?)')
    .run(verdict.verificationId,id,id+'-step','WAITING_USER',JSON.stringify(verdict),'[]',verdict.checkedAt,0);
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id!=? ORDER BY sequence').all(id);
  const add=(name,type,n,state,attempt=null,step=id+'-step')=>{const raw=JSON.stringify(state);cps.push({id:id+'-'+name,mission_id:id,step_id:step,attempt_id:attempt,operation_id:null,event_type:type,state_json:raw,state_hash:hash(raw),created_at:at(n),fencing_token:0});};
  add('candidate','MODEL_CONTINUATION',2.1,{missionEvent:'MODEL_FINAL_CANDIDATE',text:final,hash:hash(final)},a);
  add('vstart','MODEL_REQUEST_CREATED',2.4,{missionEvent:'MISSION_MODEL_VERIFIER_TURN_STARTED',protocolAttempt:1,codexThreadId:id+'-thread',codexTurnId:id+'-verifier-turn'},v);
  add('vend','MODEL_REQUEST_CREATED',3.9,{missionEvent:'MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED',protocolAttempt:1,exitCode:0,cancelled:false,executionClosed:true},v);
  // Result.checkedAt is sampled before the route checkpoint; sequence is the
  // durable order. Do not require all checkpoint timestamps to increase.
  add('route','VERIFY_RESULT',4.11,{missionEvent:'MISSION_MODEL_ROUTE_OUTCOME',finalCorrect:false,published:false,reasonCode:reason});
  add('verdict-cp','VERIFY_RESULT',4.1,{missionEvent:'MISSION_VERIFICATION_RESULT',verificationId:verdict.verificationId,status:verdict.status,reasonCode:reason,gapIds:['gap-1'],repairAttempt:0});
  add('wait','MISSION_STATE_CHANGE',4.2,{from:'VERIFYING',to:'WAITING_USER'},null,null);
  db.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let prev=null;const lines=[];
  const put=(table,r)=>db.prepare(`INSERT INTO ${table} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  for(const [i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:i+1,previousRecordHash:prev});
    put('mission_journal_outbox',{sequence:i+1,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:prev,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);prev=hash(payload);}
  db.prepare('UPDATE missions SET last_checkpoint_seq=? WHERE id=?').run(cps.length,id);
  db.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  const frame=`<ZLP_VERIFY nonce="${nonce}"><RESULT>WAITING_USER</RESULT><REASON_CODE>${reason}</REASON_CODE><GAPS>${gap}</GAPS></ZLP_VERIFY nonce="${nonce}">`;
  const records=[{timestamp:at(0),type:'session_meta',payload:{id:id+'-thread',cli_version:'0.146.1'}},
    {timestamp:at(.4),type:'event_msg',payload:{type:'task_started',turn_id:id+'-turn'}},
    {timestamp:at(1.7),type:'event_msg',payload:{type:'task_complete',turn_id:id+'-turn',last_agent_message:final}},
    {timestamp:at(2.3),type:'event_msg',payload:{type:'thread_settings_applied'}},
    {timestamp:at(2.4),type:'event_msg',payload:{type:'task_started',turn_id:id+'-verifier-turn'}},
    {timestamp:at(2.5),type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:`<ZLP_VERIFY nonce="${nonce}">\n</ZLP_VERIFY nonce="${nonce}">`}]}},
    {timestamp:at(3.8),type:'event_msg',payload:{type:'task_complete',turn_id:id+'-verifier-turn',last_agent_message:frame}}];
  fs.writeFileSync(f.rollouts[0],records.map(JSON.stringify).join('\n')+'\n');
  f.editWaitingRollout=edit=>{const rs=fs.readFileSync(f.rollouts[0],'utf8').trim().split('\n').map(JSON.parse);edit(rs);fs.writeFileSync(f.rollouts[0],rs.map(JSON.stringify).join('\n')+'\n');};
  f.editWaitingCheckpoint=(name,edit)=>{const d=new DatabaseSync(f.dbPath),c=d.prepare('SELECT * FROM mission_checkpoints WHERE id=?').get(id+'-'+name),s=JSON.parse(c.state_json);edit(s);const raw=JSON.stringify(s);d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);d.close();};
  return f;
}

for(const resume of [true,false])test('waiting verifier history retains inactive '+(resume?'resumed':'new')+' request without success or replay',()=>{
  const f=waitingVerifierFixture(resume),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');db.close();
});

for(const [name,mutate] of [
  ['active verifier',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-verifier'")],
  ['failure residue',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_code='failed' WHERE id='history-0-verifier'")],
  ['missing turn',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id=NULL WHERE id='history-0-verifier'")],
  ['foreign predecessor',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-1-attempt' WHERE id='history-0-verifier'")],
  ['wrong current attempt',f=>f.update(f.dbPath,"UPDATE mission_steps SET current_attempt_id='history-0-attempt' WHERE id='history-0-step'")],
  ['missing lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-verifier'")],
  ['overlapping attempts',f=>f.update(f.dbPath,"UPDATE mission_attempts SET started_at='2026-09-29T00:00:01Z' WHERE id='history-0-verifier'")],
  ['invented mission completion',f=>f.update(f.dbPath,"UPDATE missions SET completed_at=updated_at WHERE id='history-0'")],
  ['wrong terminal sequence',f=>f.update(f.dbPath,"UPDATE missions SET last_checkpoint_seq=0 WHERE id='history-0'")],
  ['wrong terminal fence',f=>f.update(f.dbPath,"UPDATE missions SET fencing_token=1 WHERE id='history-0'")],
  ['wrong terminal timestamp',f=>f.update(f.dbPath,"UPDATE missions SET updated_at='2026-09-29T00:00:05Z' WHERE id='history-0'")],
  ['false PASS',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='PASS' WHERE mission_id='history-0'")],
  ['verdict candidate mismatch',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET criteria_json=json_set(criteria_json,'$.candidateFinalHash','wrong') WHERE mission_id='history-0'")],
  ['false published route',f=>f.editWaitingCheckpoint('route',s=>s.published=true)],
  ['unclosed verifier',f=>f.editWaitingCheckpoint('vend',s=>s.executionClosed=false)],
  ['wrong receipt turn',f=>f.editWaitingCheckpoint('vstart',s=>s.codexTurnId='foreign')],
  ['wrong checkpoint verdict',f=>f.editWaitingCheckpoint('verdict-cp',s=>s.status='PASS')],
  ['false wait origin',f=>f.editWaitingCheckpoint('wait',s=>s.from='RUNNING')],
  ['missing CLI terminal',f=>f.editWaitingRollout(rs=>rs.pop())],
  ['aborted verifier',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.type='turn_aborted')],
  ['CLI initial final mismatch',f=>f.editWaitingRollout(rs=>rs[2].payload.last_agent_message='wrong')],
  ['CLI false PASS',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.last_agent_message=rs.at(-1).payload.last_agent_message.replace('WAITING_USER','PASS'))],
  ['CLI wrong nonce',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.last_agent_message=rs.at(-1).payload.last_agent_message.replaceAll('0123456789abcdef0123456789abcdef','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'))],
  ['CLI missing request frame',f=>f.editWaitingRollout(rs=>rs.splice(5,1))],
  ['CLI changed gap',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.last_agent_message=rs.at(-1).payload.last_agent_message.replace('No concrete target.','Different gap.'))],
  ['CLI tool execution',f=>f.editWaitingRollout(rs=>rs.splice(6,0,{timestamp:'2026-09-29T00:00:03Z',type:'response_item',payload:{type:'function_call',call_id:'unexpected',name:'shell_command',arguments:'{}'}}))],
])test('waiting verifier history refuses '+name,()=>{const f=waitingVerifierFixture();mutate(f);assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();});

// Crash between a committed SQLite checkpoint and its append-only projection.
function sequentialMissionFixture() {
  const f=dormantFixture(),d=new DatabaseSync(f.dbPath),at='2026-09-29T00:00:10.000Z';
  d.exec("UPDATE mission_attempts SET started_at=ended_at; DELETE FROM session_links WHERE conversation_id='history-1'; UPDATE missions SET conversation_id='history-0' WHERE id='history-1'; UPDATE messages SET conversation_id='history-0',seq=2 WHERE conversation_id='history-1'; DELETE FROM conversations WHERE id='history-1';");
  for(const table of ['mission_attempts','dispatch_attempts','work_turn_sequences'])
    d.exec(`UPDATE ${table} SET ${table==='mission_attempts'?'codex_thread_id':'thread_id'}='history-0-thread' WHERE ${table==='mission_attempts'?'mission_id':table==='work_turn_sequences'?'workflow_run_id':'acceptance_lineage_id'}='history-1'`);
  d.prepare("UPDATE mission_attempts SET started_at=?,ended_at=?,status='INTERRUPTED' WHERE mission_id='history-1'").run(at,at);
  d.prepare("UPDATE missions SET status='CANCELLED',completed_at=? WHERE id='history-1'").run(at);
  d.exec("UPDATE mission_steps SET status='CANCELLED' WHERE mission_id='history-1';");
  d.prepare("UPDATE dispatch_attempts SET transport='exec_resume',created_at=?,updated_at=? WHERE acceptance_lineage_id='history-1'").run(at,at);
  d.prepare("UPDATE mission_checkpoints SET created_at=? WHERE mission_id='history-1'").run(at);
  d.exec("INSERT INTO mission_thread_leases(thread_id,mission_id,owner_instance_id,lease_epoch,fence_token,lease_expires_at,created_at,updated_at) VALUES('history-0-thread','history-1','expired-owner',1,1,'2026-09-29T00:00:11Z','2026-09-29T00:00:00Z','2026-09-29T00:00:10Z')");
  d.close();
  f.update(path.join(f.options.codexHome,'state_5.sqlite'),"DELETE FROM threads WHERE id='history-1-thread'");
  const tail=fs.readFileSync(f.rollouts[1],'utf8').trimEnd().split('\n').slice(1).map(l=>JSON.stringify({...JSON.parse(l),timestamp:at}));
  fs.appendFileSync(f.rollouts[0],JSON.stringify({timestamp:at,type:'event_msg',payload:{type:'thread_settings_applied'}})+'\n'+tail.join('\n')+'\n');
  fs.unlinkSync(f.rollouts[1]);f.rollouts=f.rollouts.slice(0,1);return f;
}
test('sequential Missions share one dormant CLI thread without replay or storage edits',async()=>{
  const f=sequentialMissionFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate]of[
  ['overlapping attempts',f=>f.update(f.dbPath,"UPDATE mission_attempts SET ended_at='2026-09-29T00:00:11Z' WHERE mission_id='history-0'")],
  ['missing start',f=>f.update(f.dbPath,"UPDATE mission_attempts SET started_at=NULL WHERE mission_id='history-1'")],
  ['duplicate turn',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='history-0-turn' WHERE mission_id='history-1'")],
  ['unbound lease',f=>f.update(f.dbPath,"UPDATE mission_thread_leases SET thread_id='orphan'")],
  ['active lease',f=>f.update(f.dbPath,"UPDATE mission_thread_leases SET lease_expires_at='2999-01-01T00:00:00Z'")],
  ['extra session link',f=>f.update(f.dbPath,"INSERT INTO conversations(id,title,cwd,model,effort,status,created_at,updated_at) SELECT 'extra',title,cwd,model,effort,status,created_at,updated_at FROM conversations; INSERT INTO session_links(conversation_id,codex_thread_id,rollout_path,resumable,imported,cli_version,created_at,updated_at) SELECT 'extra','extra-thread',rollout_path,resumable,imported,cli_version,created_at,updated_at FROM session_links")],
  ['missing first terminal',f=>fs.writeFileSync(f.rollouts[0],fs.readFileSync(f.rollouts[0],'utf8').split('\n').filter(l=>!l.includes('task_complete')).join('\n'))],
  ['missing second terminal',f=>fs.writeFileSync(f.rollouts[0],fs.readFileSync(f.rollouts[0],'utf8').split('\n').filter(l=>!l.includes('turn_aborted')).join('\n'))],
  ['missing resume boundary',f=>fs.writeFileSync(f.rollouts[0],fs.readFileSync(f.rollouts[0],'utf8').split('\n').filter(l=>!l.includes('thread_settings_applied')).join('\n'))],
  ['duplicate metadata',f=>fs.appendFileSync(f.rollouts[0],fs.readFileSync(f.rollouts[0],'utf8').split('\n')[0]+'\n')],
  ['extra unknown turn',f=>fs.appendFileSync(f.rollouts[0],JSON.stringify({timestamp:'2026-09-29T00:00:10Z',type:'event_msg',payload:{type:'task_started',turn_id:'unknown'}})+'\n')],
])test('sequential Missions refuse '+name,async()=>{
  const f=sequentialMissionFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

function pendingJournalFixture() {
  const f=dormantFixture(),d=new DatabaseSync(f.dbPath),hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const c=d.prepare('SELECT * FROM mission_checkpoints WHERE sequence=2').get();
  const previous=d.prepare('SELECT payload_hash FROM mission_journal_outbox WHERE sequence=1').get().payload_hash;
  const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,timestamp:c.created_at,missionId:c.mission_id,
    stepId:c.step_id,attemptId:c.attempt_id,operationId:c.operation_id,eventType:c.event_type,payloadHash:c.state_hash,
    previousRecordHash:previous,redactedMetadata:{fencingToken:c.fencing_token}});
  d.prepare('UPDATE mission_journal_outbox SET payload=?,payload_hash=?,flushed_at=NULL WHERE sequence=2').run(payload,hash(payload));
  d.close();fs.writeFileSync(f.journal,fs.readFileSync(f.journal,'utf8').split('\n')[0]+'\n');return f;
}
test('pending projection: exact committed suffix is retained read-only without flushing or replay',async()=>{
  const f=pendingJournalFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=inspectUnusedStorage(f.options);assert.equal(result.pendingJournalRecords,1);f.unchanged();
  const recovery=await reconcileUnusedRuntime(f.options);assert.equal(recovery.recovered,true);assert.equal(recovery.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [label,mutate]of[
  ['checkpoint state corrupt',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_json='false' WHERE sequence=2")],
  ['checkpoint binding corrupt',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET mission_id='history-0' WHERE sequence=2")],
  ['checkpoint timestamp corrupt',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET created_at='2026-09-30T00:00:00Z' WHERE sequence=2")],
  ['payload hash corrupt',f=>f.update(f.dbPath,"UPDATE mission_journal_outbox SET payload_hash='bad' WHERE sequence=2")],
  ['chain corrupt',f=>f.update(f.dbPath,"UPDATE mission_journal_outbox SET previous_record_hash='bad' WHERE sequence=2")],
  ['missing record claimed flushed',f=>f.update(f.dbPath,"UPDATE mission_journal_outbox SET flushed_at='2026-09-30T00:00:00Z' WHERE sequence=2")],
  ['flushed prefix missing',f=>fs.writeFileSync(f.journal,'')],
  ['partial projection tail',f=>fs.appendFileSync(f.journal,'{')],
  ['unconfirmed flush in prefix',f=>f.update(f.dbPath,'UPDATE mission_journal_outbox SET flushed_at=NULL WHERE sequence=1')],
  ['active mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-1'")],
  ['active CLI turn',f=>fs.appendFileSync(f.rollouts[1],JSON.stringify({timestamp:'2026-09-29T00:00:00Z',type:'event_msg',payload:{type:'task_started',turn_id:'new'}})+'\n')],
])test('pending projection: refuses '+label+' without changing ownership',async()=>{
  const f=pendingJournalFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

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

// A committed barrier is history, not permission to resume its inactive Mission.
// Generate its digest with the unchanged MIT writer's exact field order, so the
// CJS reader is checked against the source format rather than a second fixture formula.
function dormantBarrierFixture(handoffKind='COMPLETED_OPERATION_RECONCILIATION') {
  const f=settledToolFixture(),db=new DatabaseSync(f.dbPath),id='history-0';
  const at='2026-09-29T00:00:00.000Z',hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const source=fs.readFileSync(path.join(__dirname,'../../src/workbench/runtime/stable-completion-barrier.ts'),'utf8');
  const body=source.split('function authorityDigest(row: AuthorityRow): string {')[1].split('\n}\n')[0];
  f.digest=row=>Function('row','createHash',body)(row,require('node:crypto').createHash);
  const put=(table,row)=>db.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  const final='<zhiluopan_codex_agent_loop_handoff>'+JSON.stringify({schemaVersion:1,kind:handoffKind,
    missionId:id,operationIds:[id+'-operation'],traceId:'fixture-trace'})+'</zhiluopan_codex_agent_loop_handoff>';
  const finalHash=hash(final),history=[
    {from:null,to:'PREPARED',at,evidence:null},
    {from:'PREPARED',to:'DISPATCHING',at,evidence:{sendAuthorized:true,transport:'exec_json',workflowRunId:id,physicalSendBoundary:true}},
    {from:'DISPATCHING',to:'ACKNOWLEDGED',at,evidence:{threadStarted:true,observedThreadId:id+'-thread'}},
    {from:'ACKNOWLEDGED',to:'TERMINAL',at,evidence:{exitCode:0,streamDrained:true,finalMessageSha256:finalHash}},
    {from:'TERMINAL',to:'SETTLED',at,evidence:{sqliteCommitted:true,streamDrained:true}}];
  db.prepare('UPDATE mission_attempts SET started_at=? WHERE id=?').run(at,id+'-attempt');
  db.prepare('UPDATE work_turn_sequences SET external_human_submit_id=? WHERE id=?').run('external-submit',id+'-sequence');
  db.prepare('UPDATE dispatch_attempts SET version=6,evidence_json=?,transition_history_json=? WHERE id=?')
    .run(JSON.stringify(history.at(-1).evidence),JSON.stringify(history),id+'-dispatch');
  f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message=final;});
  const state={schemaVersion:1,missionEvent:'WORK_TURN_FINAL_DURABLE',sequenceId:id+'-sequence',
    dispatchAttemptId:id+'-dispatch',ordinal:1,finalMessageSha256:finalHash,operationIds:[id+'-operation']};
  const rawState=JSON.stringify(state),lines=fs.readFileSync(f.journal,'utf8').trim().split('\n'),sequence=lines.length+1,previous=hash(lines.at(-1));
  const cp={id:'barrier-checkpoint',sequence,mission_id:id,step_id:id+'-step',attempt_id:null,operation_id:null,
    event_type:'MODEL_CONTINUATION',state_json:rawState,state_hash:hash(rawState),created_at:at,fencing_token:0};
  put('mission_checkpoints',cp);
  const payload=JSON.stringify({schemaVersion:1,sequence,timestamp:at,missionId:id,stepId:cp.step_id,attemptId:null,operationId:null,
    eventType:cp.event_type,payloadHash:cp.state_hash,previousRecordHash:previous,redactedMetadata:{fencingToken:0}});
  put('mission_journal_outbox',{sequence,checkpoint_id:cp.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:at,flushed_at:at});
  fs.writeFileSync(f.journal,[...lines,payload].join('\n')+'\n');
  const a={id:'barrier-authority',sequence_id:id+'-sequence',round_one_dispatch_attempt_id:id+'-dispatch',source:'CANONICAL_RUNTIME_AGGREGATE',
    expected_thread_id:id+'-thread',observed_thread_id:id+'-thread',acceptance_lineage_id:id,
    harness_terminal:1,work_turn_terminal:1,final_agent_message_durable:1,items_terminal:1,operations_terminal:1,
    unknown_operation_count:0,pending_approval_count:0,pending_user_input_count:0,stream_drained:1,provider_in_flight_count:0,
    sqlite_committed:1,checkpoint_committed:1,outbox_committed:1,deterministic_oracle_status:'PASS',
    barrier_snapshot_id:'barrier-snapshot',barrier_committed_at:at,recorded_at:at};
  put('round_one_completion_authority',a);
  const {source:ignoredSource,barrier_snapshot_id:ignoredId,barrier_committed_at:ignoredTime,recorded_at:ignoredRecord,...s}=a;
  put('turn_barrier_snapshots',{...s,id:a.barrier_snapshot_id,authority_evidence_id:a.id,evidence_digest:f.digest(a),committed_at:at});db.close();
  f.editBarrier=(target,changes,refreshDigest=false)=>{
    const d=new DatabaseSync(f.dbPath);
    // Corrupt only this disposable fixture; production constraints stay enabled.
    try{d.exec('PRAGMA ignore_check_constraints=ON; DROP TRIGGER trg_round_one_completion_authority_immutable; DROP TRIGGER trg_turn_barrier_snapshots_immutable');
      const values=Object.entries(changes);d.prepare(`UPDATE ${target} SET ${values.map(([k])=>k+'=?').join()}`).run(...values.map(([,v])=>v));
      if(refreshDigest)d.prepare('UPDATE turn_barrier_snapshots SET evidence_digest=?')
        .run(f.digest(d.prepare('SELECT * FROM round_one_completion_authority').get()));
    }finally{d.close();}
  };
  return f;
}

test('dormant committed barrier is checked through ordinary recovery without replay or ledger writes',async()=>{
  const f=dormantBarrierFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// beginExternal(knownThreadId) uses exec_resume even for ordinal 1. The
// pre-bound thread skips bindObservedThread's extra version increment.
function resumedInitialBarrierFixture(handoff=false) {
  const f=handoff?failedHandoffFixture():dormantBarrierFixture(),db=new DatabaseSync(f.dbPath);
  try {
    const row=db.prepare("SELECT transition_history_json FROM dispatch_attempts WHERE id='history-0-dispatch'").get();
    const history=JSON.parse(row.transition_history_json);history[1].evidence.transport='exec_resume';
    db.prepare("UPDATE dispatch_attempts SET transport='exec_resume',version=5,transition_history_json=? WHERE id='history-0-dispatch'")
      .run(JSON.stringify(history));
  } finally {db.close();}
  return f;
}
for(const handoff of [false,true])test('resumed initial barrier accepts exact '+(handoff?'failed handoff':'completed')+' history read-only',()=>{
  const f=resumedInitialBarrierFixture(handoff),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate]of[
  ['new-thread version',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET version=6 WHERE id='history-0-dispatch'")],
  ['unsupported version',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET version=4 WHERE id='history-0-dispatch'")],
  ['send evidence transport drift',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET transition_history_json=replace(transition_history_json,'exec_resume','exec_json') WHERE id='history-0-dispatch'")],
  ['new transport with resumed version',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET transport='exec_json' WHERE id='history-0-dispatch'")],
  ['thread drift',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET thread_id='other' WHERE id='history-0-dispatch'")],
  ['unsettled state',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE id='history-0-dispatch'")],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['CLI final drift',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message+=' ';})],
])test('resumed initial barrier refuses '+name+' without modifying history',()=>{
  const f=resumedInitialBarrierFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const [name,mutate]of [
  ['digest drift',f=>f.editBarrier('turn_barrier_snapshots',{evidence_digest:'0'.repeat(64)})],
  ['snapshot thread drift',f=>f.editBarrier('turn_barrier_snapshots',{observed_thread_id:'other-thread'})],
  ['authority not canonical',f=>f.editBarrier('round_one_completion_authority',{source:'CALLER_ASSERTION'},true)],
  ...['harness_terminal','work_turn_terminal','final_agent_message_durable','items_terminal','operations_terminal','stream_drained',
    'sqlite_committed','checkpoint_committed','outbox_committed'].map(field=>['authority '+field,f=>f.editBarrier('round_one_completion_authority',{[field]:0},true)]),
  ...['unknown_operation_count','pending_approval_count','pending_user_input_count','provider_in_flight_count']
    .map(field=>['authority '+field,f=>f.editBarrier('round_one_completion_authority',{[field]:1},true)]),
  ['oracle failed',f=>f.editBarrier('round_one_completion_authority',{deterministic_oracle_status:'FAIL'},true)],
  ['authority missing snapshot',f=>f.update(f.dbPath,'DELETE FROM turn_barrier_snapshots')],
  ['snapshot orphan',f=>f.update(f.dbPath,'PRAGMA foreign_keys=OFF; DELETE FROM round_one_completion_authority')],
  ['authority recorded after commit',f=>f.editBarrier('round_one_completion_authority',{recorded_at:'2099-01-01T00:00:00Z'},true)],
  ['active mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
  ['external submit missing',f=>f.update(f.dbPath,"UPDATE work_turn_sequences SET external_human_submit_id=NULL WHERE workflow_run_id='history-0'")],
  ['dispatch not settled',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='TERMINAL' WHERE id='history-0-dispatch'")],
  ['dispatch terminal forged',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET transition_history_json='[]' WHERE id='history-0-dispatch'")],
  ['barrier checkpoint missing',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='barrier-checkpoint'")],
  ['checkpoint hash drift',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_hash='wrong' WHERE id='barrier-checkpoint'")],
  ['checkpoint from another step',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET step_id='history-1-step' WHERE id='barrier-checkpoint'")],
  ['outbox mismatched payload',f=>f.update(f.dbPath,"UPDATE mission_journal_outbox SET payload='{}' WHERE checkpoint_id='barrier-checkpoint'")],
  ['unflushed outbox',f=>f.update(f.dbPath,"UPDATE mission_journal_outbox SET flushed_at=NULL WHERE checkpoint_id='barrier-checkpoint'")],
  ['first operation remains unknown',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['first operation occurs after barrier',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at='2099-01-01T00:00:00Z' WHERE id='history-0-operation'")],
  ['CLI final message drift',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message+=' ';})],
  ['CLI first turn failed',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='task_complete').payload.error={message:'failed'};})],
])test(`dormant committed barrier refuses ${name}`,async()=>{
  const f=dormantBarrierFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Disconnected second turn with no unresolved effects; distinct from the real
// historical failure, whose PREPARED tools must continue to block admission.
function failedHandoffFixture(providerCode='codex_model_provider_failure',triggerKind='COMPLETED_OPERATION_RECONCILIATION',finalKind=triggerKind) {
  const f=dormantBarrierFixture(finalKind),db=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00.000Z')+n).toISOString();
  const put=(table,row)=>db.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  db.exec("DELETE FROM mission_verification_results WHERE mission_id='history-0'; DELETE FROM mission_attempts WHERE id='history-0-verifier'");
  db.prepare("UPDATE missions SET status='WAITING_USER',current_step_id=? WHERE id=?").run(id+'-step',id);
  db.prepare('UPDATE mission_attempts SET request_id=? WHERE id=?').run('app-server-approval:first',id+'-attempt');
  const reason='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:'+providerCode;
  put('mission_attempts',{id:id+'-handoff',mission_id:id,step_id:id+'-step',attempt_no:2,status:'FAILED_RECOVERABLE',
    component:'codex-agent-loop-handoff',codex_thread_id:id+'-thread',codex_turn_id:id+'-turn-2',
    request_id:'app-server-approval:second',started_at:at(100),ended_at:at(900),failure_class:'WORKBENCH_PROCESS_LOST',
    failure_code:'durable_work_turn_recovery_blocked',failure_summary:reason,recovery_from_attempt_id:id+'-attempt'});
  db.prepare("UPDATE mission_steps SET status='WAITING_USER',current_attempt_id=? WHERE id=?").run(id+'-handoff',id+'-step');
  const history=[
    {from:null,to:'PREPARED',at:at(200),evidence:null},
    {from:'PREPARED',to:'DISPATCHING',at:at(300),evidence:{sendAuthorized:true,transport:'exec_resume',workflowRunId:id,physicalSendBoundary:true}},
    {from:'DISPATCHING',to:'ACKNOWLEDGED',at:at(400),evidence:{threadStarted:true,observedThreadId:id+'-thread'}},
    {from:'ACKNOWLEDGED',to:'TERMINAL',at:at(800),evidence:{reason:'fixture provider disconnected',failed:true}},
    {from:'TERMINAL',to:'SETTLED',at:at(850),evidence:{failed:true,blindReplayAllowed:false}}];
  put('dispatch_attempts',{id:id+'-dispatch-2',thread_id:id+'-thread',acceptance_lineage_id:id,work_turn_ordinal:2,
    dispatch_key:id+':work-turn:2',transport:'exec_resume',payload_digest:hash('offline synthetic continuation'),state:'SETTLED',
    evidence_json:JSON.stringify(history.at(-1).evidence),transition_history_json:JSON.stringify(history),
    created_at:at(200).replace('.200Z','.2Z'),updated_at:at(850),version:5});
  put('sequenced_work_turns',{id:id+'-work-turn-2',sequence_id:id+'-sequence',ordinal:2,origin:'AUTOMATIC_CONTINUATION',
    dispatch_attempt_id:id+'-dispatch-2',created_at:at(300)});
  const lines=fs.readFileSync(f.journal,'utf8').trim().split('\n');
  function checkpoint(eventType,ms,state,attempt=null,step=id+'-step') {
    const sequence=lines.length+1,createdAt=at(ms),stateText=JSON.stringify(state),previous=hash(lines.at(-1));
    const cp={id:'handoff-cp-'+sequence,sequence,mission_id:id,step_id:step,attempt_id:attempt,operation_id:null,
      event_type:eventType,state_json:stateText,state_hash:hash(stateText),created_at:createdAt,fencing_token:0};put('mission_checkpoints',cp);
    const payload=JSON.stringify({schemaVersion:1,sequence,timestamp:createdAt,missionId:id,stepId:step,attemptId:attempt,operationId:null,
      eventType,payloadHash:cp.state_hash,previousRecordHash:previous,redactedMetadata:{fencingToken:0}});
    put('mission_journal_outbox',{sequence,checkpoint_id:cp.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:createdAt,flushed_at:createdAt});
    lines.push(payload);
  }
  checkpoint('MODEL_CONTINUATION',150,{missionEvent:'CODEX_AGENT_LOOP_HANDOFF_STARTED',turnOrdinal:2,previousAttemptId:id+'-attempt',
    operationIds:[id+'-operation'],triggerKind,
    operationOutputHashes:[db.prepare('SELECT output_hash FROM mission_operations WHERE id=?').get(id+'-operation').output_hash],
    continuationMode:'NORMAL_CONTINUATION_TURN',noProgressHandoffStreak:0,handoffOrdinal:1,progressReset:true,
    lastMeaningfulProgressAt:at(0),lastMeaningfulProgressSequence:1,progressAgeMs:150},id+'-handoff');
  checkpoint('MODEL_REQUEST_CREATED',700,{missionEvent:'MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',runId:'fixture-run-2',
    selectedModel:'offline',reasoningEffort:'low',latencyMs:400,tokenUsage:null,exitCode:1,cancelled:false});
  checkpoint('MISSION_STATE_CHANGE',950,{from:'RUNNING',to:'WAITING_USER'},null,null);
  checkpoint('MODEL_CONTINUATION',960,{missionEvent:'DURABLE_WORK_TURN_RECOVERY_BLOCKED',reason,blindReplayAllowed:false,
    userDecisionRequired:true},id+'-handoff');
  fs.writeFileSync(f.journal,lines.join('\n')+'\n');db.close();
  f.editRollout(0,rs=>{
    rs.splice(rs.findIndex(r=>r.payload.type==='thread_settings_applied'));
    for(const r of rs)if(['function_call','function_call_output'].includes(r.payload.type))
      r.payload.internal_chat_message_metadata_passthrough={turn_id:id+'-turn'};
    rs.push({timestamp:at(100),type:'event_msg',payload:{type:'thread_settings_applied',thread_settings:{}}},
      {timestamp:at(400),type:'event_msg',payload:{type:'task_started',turn_id:id+'-turn-2'}},
      {timestamp:at(400),type:'turn_context',payload:{turn_id:id+'-turn-2'}},
      {timestamp:at(600),type:'event_msg',payload:{type:'turn_aborted',turn_id:id+'-turn-2',reason:'interrupted'}});
  });
  f.editHandoffState=(event,edit)=>{
    const d=new DatabaseSync(f.dbPath);try{
      const cp=d.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id).find(c=>JSON.parse(c.state_json).missionEvent===event);
      const s=JSON.parse(cp.state_json);edit(s);const raw=JSON.stringify(s);
      d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),cp.id);
    }finally{d.close();}
  };
  f.editHandoffDispatch=edit=>{
    const d=new DatabaseSync(f.dbPath);try{const h=JSON.parse(d.prepare('SELECT transition_history_json FROM dispatch_attempts WHERE id=?').get(id+'-dispatch-2').transition_history_json);
      edit(h);d.prepare('UPDATE dispatch_attempts SET transition_history_json=? WHERE id=?').run(JSON.stringify(h),id+'-dispatch-2');
    }finally{d.close();}
  };
  return f;
}

// Synthetic shell descriptions are never executed. Unlike a settled tool, these
// histories retain missing durable results even when CLI text reports an outcome.
// Two successful transport turns, then a bookkeeping attempt rejected by the
// unchanged two-round guard before request/turn/operation/dispatch creation.
// Descriptions in this disposable fixture are never executed.
function unstartedHandoffFixture() {
  const f=failedHandoffFixture('model_provider_error'),db=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n).toISOString();
  const put=(table,row)=>db.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  const last=id+'-unstarted',op=id+'-second-plan',call=op+'-call';
  const input=JSON.stringify({plan:[{status:'completed',step:'Offline fixture'}]}),ih=hash(input);
  const output=JSON.stringify({callId:call,type:'function_call_output',output:'Plan updated',status:null});
  const final='<zhiluopan_codex_agent_loop_handoff>'+JSON.stringify({schemaVersion:1,kind:'COMPLETED_OPERATION_RECONCILIATION',missionId:id,operationIds:[op],traceId:'fixture-second'})+'</zhiluopan_codex_agent_loop_handoff>';
  db.prepare("UPDATE mission_attempts SET status='SUCCEEDED',failure_class=NULL,failure_code=NULL,failure_summary=NULL WHERE id=?").run(id+'-handoff');
  const reason='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error';
  put('mission_attempts',{id:last,mission_id:id,step_id:id+'-step',attempt_no:3,status:'FAILED_RECOVERABLE',component:'codex-agent-loop-handoff',
    codex_thread_id:id+'-thread',started_at:at(910),ended_at:at(940),failure_class:'WORKBENCH_PROCESS_LOST',failure_code:'durable_work_turn_recovery_blocked',
    failure_summary:reason,recovery_from_attempt_id:id+'-handoff'});
  db.prepare('UPDATE mission_steps SET current_attempt_id=? WHERE id=?').run(last,id+'-step');
  const h=JSON.parse(db.prepare('SELECT transition_history_json FROM dispatch_attempts WHERE id=?').get(id+'-dispatch-2').transition_history_json);
  h[3].evidence={exitCode:0,streamDrained:true,finalMessageSha256:hash(final)};h[4].evidence={sqliteCommitted:true,streamDrained:true};
  db.prepare('UPDATE dispatch_attempts SET transition_history_json=?,evidence_json=? WHERE id=?').run(JSON.stringify(h),JSON.stringify(h[4].evidence),id+'-dispatch-2');
  put('mission_operations',{id:op,mission_id:id,step_id:id+'-step',attempt_id:id+'-handoff',operation_key:id+'-step:update_plan:'+ih,
    tool_name:'update_plan',canonical_input_hash:ih,safety_class:'READ_ONLY',status:'COMPLETED',input_json:input,output_json:output,output_hash:hash(output),
    expected_effect_json:JSON.stringify({relayCallId:call}),observed_effect_json:'null',dispatch_started_at:at(510),completed_at:at(530),created_at:at(500),updated_at:at(530),version:4});
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  const add=(ms,event_type,state,attempt_id=null,operation_id=null)=>{const raw=JSON.stringify(state);cps.push({id:'unstarted-cp-'+cps.length,sequence:0,mission_id:id,step_id:id+'-step',attempt_id,operation_id,event_type,state_json:raw,state_hash:hash(raw),created_at:at(ms),fencing_token:0});};
  const states=[['TOOL_DECISION',{operationId:op,operationKey:id+'-step:update_plan:'+ih,missionEvent:'TOOL_PREPARED',toolName:'update_plan',safetyClass:'READ_ONLY',canonicalInputHash:ih}],
    ['MODEL_CONTINUATION',{operationId:op,status:'DISPATCHING',missionEvent:'TOOL_DISPATCH_STARTED',outputHash:null}],
    ['TOOL_DISPATCHED',{operationId:op,status:'DISPATCHED',missionEvent:'TOOL_DISPATCHED',outputHash:null}],
    ['TOOL_COMPLETED',{operationId:op,status:'COMPLETED',missionEvent:'TOOL_COMPLETED',outputHash:hash(output),toolResultCommitted:true,authoritative:true}]];
  states.forEach(([event,s],i)=>add(500+i*10,event,s,id+'-handoff',op));
  const end=cps.find(c=>JSON.parse(c.state_json).missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED');
  const e=JSON.parse(end.state_json);e.exitCode=0;end.state_json=JSON.stringify(e);end.state_hash=hash(end.state_json);
  add(0,'MODEL_REQUEST_CREATED',{...e,runId:'fixture-run-1',latencyMs:0});
  add(910,'MODEL_REQUEST_CREATED',{attemptId:last},last);
  const start=JSON.parse(cps.find(c=>JSON.parse(c.state_json).missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED').state_json);
  add(920,'MODEL_CONTINUATION',{...start,turnOrdinal:3,handoffOrdinal:2,previousAttemptId:id+'-handoff',operationIds:[op],operationOutputHashes:[hash(output)],
    noProgressHandoffStreak:1,progressReset:false,progressAgeMs:920},last);
  cps.find(c=>JSON.parse(c.state_json).missionEvent==='DURABLE_WORK_TURN_RECOVERY_BLOCKED').attempt_id=last;
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  const remap=new Map(cps.filter(c=>c.sequence).map(c=>[c.sequence,cps.indexOf(c)+1]));
  db.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');const lines=[];let previous=null;
  for(const [i,c]of cps.entries()) {
    c.sequence=i+1;const s=JSON.parse(c.state_json);if(s.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED')s.lastMeaningfulProgressSequence=remap.get(s.lastMeaningfulProgressSequence);
    c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);put('mission_checkpoints',c);
    const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,timestamp:c.created_at,missionId:c.mission_id,stepId:c.step_id,attemptId:c.attempt_id,
      operationId:c.operation_id,eventType:c.event_type,payloadHash:c.state_hash,previousRecordHash:previous,redactedMetadata:{fencingToken:0}});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});
    lines.push(payload);previous=hash(payload);
  }
  db.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{rs.pop();rs.push(
    {timestamp:at(500),type:'response_item',payload:{type:'function_call',name:'update_plan',arguments:input,call_id:call,internal_chat_message_metadata_passthrough:{turn_id:id+'-turn-2'}}},
    {timestamp:at(520),type:'response_item',payload:{type:'function_call_output',output:'Plan updated',call_id:call,internal_chat_message_metadata_passthrough:{turn_id:id+'-turn-2'}}},
    {timestamp:at(650),type:'event_msg',payload:{type:'task_complete',turn_id:id+'-turn-2',last_agent_message:final}});});
  f.editUnstartedState=(predicate,edit)=>{const d=new DatabaseSync(f.dbPath);try{
    const c=d.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id).find(c=>predicate(c,JSON.parse(c.state_json)));
    assert(c);const s=JSON.parse(c.state_json);edit(s);const raw=JSON.stringify(s);
    d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
  }finally{d.close();}};
  return f;
}

test('unstarted handoff retains failure and both settled turns without replay',()=>{
  const f=unstartedHandoffFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try {
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
    assert.equal(db.prepare("SELECT status FROM mission_attempts WHERE id='history-0-unstarted'").get().status,'FAILED_RECOVERABLE');
    assert.equal(db.prepare("SELECT count(*) n FROM dispatch_attempts WHERE acceptance_lineage_id='history-0'").get().n,2);
  }finally{db.close();}
});
for(const [name,edit]of[
  ...['request_id','response_id','trace_id','browser_turn_id','codex_turn_id'].map(k=>[k,f=>f.update(f.dbPath,`UPDATE mission_attempts SET ${k}='unexpected' WHERE id='history-0-unstarted'`)]),
  ['wrong predecessor',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt' WHERE id='history-0-unstarted'")],
  ['wrong status',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='SUCCEEDED' WHERE id='history-0-unstarted'")],
  ['second pending operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-second-plan'")],
  ['third operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-unstarted' WHERE id='history-0-second-plan'")],
  ['extra dispatch',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET work_turn_ordinal=3 WHERE id='history-0-dispatch-2'")],
  ['missing second sequenced turn',f=>f.update(f.dbPath,"DELETE FROM sequenced_work_turns WHERE id='history-0-work-turn-2'")],
  ['allocation extra request',f=>f.editUnstartedState((c,s)=>c.attempt_id==='history-0-unstarted'&&c.event_type==='MODEL_REQUEST_CREATED',s=>s.requestId='sent')],
  ['wrong handoff output hash',f=>f.editUnstartedState((c,s)=>s.turnOrdinal===3,s=>s.operationOutputHashes=['0'.repeat(64)])],
  ['wrong handoff operation',f=>f.editUnstartedState((c,s)=>s.turnOrdinal===3,s=>s.operationIds=['history-0-operation'])],
  ['duplicate handoff operation',f=>f.editUnstartedState((c,s)=>s.turnOrdinal===3,s=>{s.operationIds.push(s.operationIds[0]);s.operationOutputHashes.push(s.operationOutputHashes[0]);})],
  ['wrong progress sequence',f=>f.editUnstartedState((c,s)=>s.turnOrdinal===3,s=>s.lastMeaningfulProgressSequence=999)],
  ['third execution completion',f=>f.editUnstartedState((c,s)=>c.attempt_id==='history-0-unstarted'&&c.event_type==='MODEL_REQUEST_CREATED',s=>s.missionEvent='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED')],
  ['second execution error',f=>f.editUnstartedState((c,s)=>s.runId==='fixture-run-2',s=>s.exitCode=1)],
  ['second dispatch failure',f=>f.editHandoffDispatch(h=>h[3].evidence={failed:true,reason:'uncertain'})],
  ['missing CLI result',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-second-plan-call'&&r.payload.type==='function_call_output'),1))],
  ['wrong CLI result',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id==='history-0-second-plan-call'&&r.payload.type==='function_call_output').payload.output='done';})],
  ['CLI second final drift',f=>f.editRollout(0,rs=>{rs.at(-1).payload.last_agent_message+=' ';})],
  ['CLI third turn',f=>f.editRollout(0,rs=>rs.push({timestamp:'2026-09-29T00:00:00.930Z',type:'event_msg',payload:{type:'task_started',turn_id:'third'}}))],
  ['replay enabled',f=>f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.blindReplayAllowed=true)],
])test('unstarted handoff refuses '+name,()=>{
  const f=unstartedHandoffFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Synthetic persistence/UI/CLI records only; no described command is executed.
// Both transport turns succeeded, but a native read returned a committed error.
function unstartedHandoffReadFailureFixture(turnIndex=0) {
  const f=unstartedHandoffFixture(),d=new DatabaseSync(f.dbPath),id='history-0',op=id+'-failed-read',call=op+'-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n).toISOString();
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  const attempt=id+(turnIndex?'-handoff':'-attempt'),turn=id+(turnIndex?'-turn-2':'-turn');
  const start=turnIndex?420:0,correlated=turnIndex?430:0,end=turnIndex?440:0;
  const input=JSON.stringify({command:'offline read-only failure description'}),ih=hash(input),command='pwsh fixture read';
  const output=JSON.stringify({output:'',status:'failed',exitCode:1}),oh=hash(output),key=id+'-step:shell_command:'+ih;
  put('mission_operations',{id:op,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_key:key,tool_name:'shell_command',
    canonical_input_hash:ih,safety_class:'READ_ONLY',status:'FAILED',input_json:input,output_json:output,output_hash:oh,
    expected_effect_json:JSON.stringify({relayCallId:call}),observed_effect_json:JSON.stringify({codexItemId:call,codexExecutionCommand:command,
      nativeCommandResultObserved:true,codexExecutionCwd:f.root,appServerStatus:'failed',approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:turn}),
    dispatch_started_at:null,completed_at:null,created_at:at(start),updated_at:at(end),version:3});
  for(const [n,type]of ['TOOL_CALL','TOOL_OUTPUT'].entries())put('messages',{id:op+'-msg-'+n,conversation_id:id,seq:40+n,event_type:type,
    item_id:'native-run:'+call,role:'tool',content:n?'':command,created_at:at(n?end:correlated),
    metadata_json:JSON.stringify(n?{status:'failed',exitCode:1}:{name:'shell_command',status:'in_progress'})});
  put('tool_calls',{id:op+'-ui',conversation_id:id,message_id:op+'-msg-0',codex_item_id:'native-run:'+call,name:'shell_command',command,
    status:'failed',exit_code:1,started_at:at(correlated),completed_at:at(end)});
  put('tool_outputs',{id:op+'-output',tool_call_id:op+'-ui',conversation_id:id,content:'',exit_code:1,created_at:at(end)});
  const states=[['TOOL_DECISION',start,{operationId:op,operationKey:key,missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:'READ_ONLY',canonicalInputHash:ih}],
    ['MISSION_STATE_CHANGE',correlated,{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}],
    ['TOOL_DISPATCHED',end,{missionEvent:'NATIVE_COMMAND_RESULT_OBSERVED',operationId:op,codexItemId:call,status:'FAILED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
    ['MISSION_STATE_CHANGE',end,{missionEvent:'NATIVE_COMMAND_RESULT_COMMITTED',operationId:op,status:'FAILED',outputHash:oh,toolResultCommitted:true,authoritative:true}],
    ['MISSION_STATE_CHANGE',end,{missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,
      strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:op,output_hash:oh,failure_signature:'fixture:TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION',same_thread_required:true,semantic_decision_owner:'CODEX'}]];
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  states.forEach(([event_type,ms,state],i)=>{const raw=JSON.stringify(state);cps.push({id:op+'-cp-'+i,sequence:0,mission_id:id,step_id:id+'-step',attempt_id:attempt,
    operation_id:op,event_type,state_json:raw,state_hash:hash(raw),created_at:at(ms),fencing_token:0});});
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  const remap=new Map(cps.filter(c=>c.sequence).map(c=>[c.sequence,cps.indexOf(c)+1]));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');const lines=[];let previous=null;
  for(const [i,c]of cps.entries()) {
    c.sequence=i+1;const s=JSON.parse(c.state_json);if(s.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED')s.lastMeaningfulProgressSequence=remap.get(s.lastMeaningfulProgressSequence);
    c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);put('mission_checkpoints',c);
    const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,timestamp:c.created_at,missionId:c.mission_id,stepId:c.step_id,attemptId:c.attempt_id,
      operationId:c.operation_id,eventType:c.event_type,payloadHash:c.state_hash,previousRecordHash:previous,redactedMetadata:{fencingToken:0}});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});
    lines.push(payload);previous=hash(payload);
  }
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>turnIndex?r.payload.type==='function_call'&&r.payload.call_id===id+'-second-plan-call':r.payload.type==='task_complete'&&r.payload.turn_id===turn),0,
    {timestamp:at(start),type:'response_item',payload:{type:'function_call',name:'shell_command',arguments:input,call_id:call,internal_chat_message_metadata_passthrough:{turn_id:turn}}},
    {timestamp:at(end),type:'response_item',payload:{type:'function_call_output',call_id:call,output:'Exit code: 1\nWall time: 0.1 seconds\nOutput:\n',internal_chat_message_metadata_passthrough:{turn_id:turn}}}));
  f.failedReadId=op;f.editFailedReadCli=edit=>f.editRollout(0,rs=>edit(rs,rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id===call),rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id===call)));
  f.editFailedReadOutput=edit=>{const db=new DatabaseSync(f.dbPath);try{const s=JSON.parse(db.prepare('SELECT output_json FROM mission_operations WHERE id=?').get(op).output_json);edit(s);const raw=JSON.stringify(s);
    db.prepare('UPDATE mission_operations SET output_json=?,output_hash=? WHERE id=?').run(raw,hash(raw),op);}finally{db.close();}};
  return f;
}
for(const turnIndex of [0,1])test('unstarted handoff committed read failure retains turn '+(turnIndex+1),()=>{
  const f=unstartedHandoffReadFailureFixture(turnIndex),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try {
    const o=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(f.failedReadId);
    assert.equal(o.status,'FAILED');assert.equal(JSON.parse(o.output_json).exitCode,1);assert.equal(o.completed_at,null);assert.equal(o.dispatch_started_at,null);
    assert.equal(d.prepare("SELECT count(*) n FROM dispatch_attempts WHERE acceptance_lineage_id='history-0'").get().n,2);
    assert.equal(d.prepare("SELECT status FROM mission_attempts WHERE id='history-0-unstarted'").get().status,'FAILED_RECOVERABLE');
  }finally{d.close();}
});
function unstartedHandoffRetainedOperationFixture() {
  const f=unstartedHandoffReadFailureFixture(),d=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const operation=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id+'-operation');
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  const c=cps.find(c=>JSON.parse(c.state_json).turnOrdinal===3),s=JSON.parse(c.state_json);
  s.operationIds=[operation.id];s.operationOutputHashes=[operation.output_hash];c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);
  d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(c.state_json,c.state_hash,c.id);
  const final='<zhiluopan_codex_agent_loop_handoff>'+JSON.stringify({schemaVersion:1,kind:'COMPLETED_OPERATION_RECONCILIATION',missionId:id,operationIds:[operation.id],traceId:'fixture-retained'})+'</zhiluopan_codex_agent_loop_handoff>';
  const h=JSON.parse(d.prepare('SELECT transition_history_json FROM dispatch_attempts WHERE id=?').get(id+'-dispatch-2').transition_history_json);
  h[3].evidence.finalMessageSha256=hash(final);
  d.prepare('UPDATE dispatch_attempts SET transition_history_json=? WHERE id=?').run(JSON.stringify(h),id+'-dispatch-2');
  const lines=[];let previous=null;
  for(const row of d.prepare('SELECT * FROM mission_journal_outbox ORDER BY sequence').all()) {
    const payload=JSON.parse(row.payload);payload.previousRecordHash=previous;payload.payloadHash=cps.find(c=>c.id===row.checkpoint_id).state_hash;
    const raw=JSON.stringify(payload);d.prepare('UPDATE mission_journal_outbox SET payload=?,payload_hash=?,previous_record_hash=? WHERE sequence=?')
      .run(raw,hash(raw),previous,row.sequence);lines.push(raw);previous=hash(raw);
  }
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');f.editRollout(0,rs=>rs.at(-1).payload.last_agent_message=final);
  return f;
}
test('unstarted handoff retains an earlier completed operation without repeating it',()=>{
  const f=unstartedHandoffRetainedOperationFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const calls=fs.readFileSync(f.rollouts[0],'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.payload.type==='function_call'&&r.payload.call_id==='history-0-call');
  assert.equal(calls.length,1);
});
for(const [name,edit]of[
  ['foreign operation',f=>f.editUnstartedState((c,s)=>s.turnOrdinal===3,s=>s.operationIds=['history-1-operation'])],
  ['wrong hash',f=>f.editUnstartedState((c,s)=>s.turnOrdinal===3,s=>s.operationOutputHashes=['0'.repeat(64)])],
  ['future attempt reference',f=>f.editUnstartedState((c,s)=>s.turnOrdinal===2,s=>s.operationIds=['history-0-second-plan'])],
  ['earlier operation unsettled',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['earlier operation ended late',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at='2026-09-29T00:00:00.800Z' WHERE id='history-0-operation'")],
  ['CLI references different operation',f=>f.editRollout(0,rs=>rs.at(-1).payload.last_agent_message=rs.at(-1).payload.last_agent_message.replace('history-0-operation','history-0-second-plan'))],
])test('unstarted handoff retained operation refuses '+name,()=>{
  const f=unstartedHandoffRetainedOperationFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const [name,edit]of[
  ...['UNKNOWN','PREPARED','CANCELLED'].map(s=>[s,f=>f.update(f.dbPath,`UPDATE mission_operations SET status='${s}' WHERE id='history-0-failed-read'`)]),
  ['side effect',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id='history-0-failed-read'")],
  ['version drift',f=>f.update(f.dbPath,"UPDATE mission_operations SET version=4 WHERE id='history-0-failed-read'")],
  ['invented completion',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE id='history-0-failed-read'")],
  ['invented dispatch',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-failed-read'")],
  ['third attempt operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-unstarted' WHERE id='history-0-failed-read'")],
  ['hash drift',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash='wrong' WHERE id='history-0-failed-read'")],
  ['zero exit',f=>f.editFailedReadOutput(s=>s.exitCode=0)],
  ['success output',f=>f.editFailedReadOutput(s=>s.status='completed')],
  ['missing observation',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.nativeCommandResultObserved',0) WHERE id='history-0-failed-read'")],
  ['foreign turn',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexTurnId','foreign') WHERE id='history-0-failed-read'")],
  ['relative cwd',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexExecutionCwd','relative') WHERE id='history-0-failed-read'")],
  ['missing commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-failed-read-cp-3'")],
  ['missing policy',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-failed-read-cp-4'")],
  ['replay policy',f=>f.editUnstartedState(c=>c.id==='history-0-failed-read-cp-4',s=>s.strategy_selected='REPLAY')],
  ['unauthoritative commit',f=>f.editUnstartedState(c=>c.id==='history-0-failed-read-cp-3',s=>s.authoritative=false)],
  ['failed operation handoff',f=>f.editUnstartedState((c,s)=>s.turnOrdinal===2,s=>{s.operationIds=['history-0-failed-read'];s.operationOutputHashes=[require('node:crypto').createHash('sha256').update(JSON.stringify({output:'',status:'failed',exitCode:1})).digest('hex')];})],
  ['UI success',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed' WHERE id='history-0-failed-read-ui'")],
  ['UI wrong exit',f=>f.update(f.dbPath,"UPDATE tool_outputs SET exit_code=0 WHERE id='history-0-failed-read-output'")],
  ['CLI missing output',f=>f.editFailedReadCli((rs,c,r)=>rs.splice(rs.indexOf(r),1))],
  ['CLI wrong exit',f=>f.editFailedReadCli((rs,c,r)=>r.payload.output=r.payload.output.replace('Exit code: 1','Exit code: 0'))],
  ['CLI namespace',f=>f.editFailedReadCli((rs,c)=>c.payload.namespace='foreign')],
  ['CLI result after terminal',f=>f.editFailedReadCli((rs,c,r)=>r.timestamp='2026-09-29T00:00:00.099Z')],
])test('unstarted handoff committed read failure refuses '+name,()=>{
  const f=unstartedHandoffReadFailureFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function retainedUnknownHandoffFixture(repairTurns=0,observedExit=0,providerCode='codex_model_provider_failure') {
  const f=repairTurns?interruptedRepairFixture(repairTurns):failedHandoffFixture(providerCode),db=new DatabaseSync(f.dbPath),id='history-0';
  const attempt=repairTurns?f.lastInterruptedAttempt:id+'-handoff',turn=repairTurns?id+'-turn-'+(repairTurns-1):id+'-turn-2';
  const base=repairTurns?(repairTurns===2?4000:7000):0;
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00.000Z')+n).toISOString();
  const put=(table,row)=>db.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  const extra=[],cli=[];f.unknownIds=[];
  for(const [i,safety] of ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].entries()) {
    const op=id+'-unknown-'+i,call=op+'-call',time=base+450+i*20,input=JSON.stringify({command:'offline '+safety+' description'}),ih=hash(input);
    f.unknownIds.push(op);
    put('mission_operations',{id:op,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_key:id+'-step:shell_command:'+ih,
      tool_name:'shell_command',canonical_input_hash:ih,safety_class:safety,status:'PREPARED',input_json:input,output_json:'null',output_hash:null,
      expected_effect_json:JSON.stringify({relayCallId:call}),observed_effect_json:JSON.stringify({codexItemId:call,codexExecutionCommand:JSON.parse(input).command}),
      dispatch_started_at:null,completed_at:null,created_at:at(time),updated_at:at(time+10),version:2});
    for(const [j,event,state] of [[0,'TOOL_DECISION',{operationId:op,operationKey:id+'-step:shell_command:'+ih,missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:safety,canonicalInputHash:ih}],
      [1,'MISSION_STATE_CHANGE',{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}]]) {
      const raw=JSON.stringify(state);extra.push({id:op+'-cp-'+j,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_id:op,
        event_type:event,state_json:raw,state_hash:hash(raw),created_at:at(time+j*10),fencing_token:0});
    }
    const item='offline-second-run:'+call,msg=op+'-message';
    put('messages',{id:msg,conversation_id:id,seq:20+i,event_type:'TOOL_CALL',role:'tool',content:JSON.parse(input).command,item_id:item,
      created_at:at(time+11),metadata_json:JSON.stringify({name:'shell_command',status:'in_progress'})});
    put('tool_calls',{id:op+'-ui',conversation_id:id,message_id:msg,codex_item_id:item,name:'shell_command',command:JSON.parse(input).command,
      status:'in_progress',exit_code:null,started_at:at(time+11),completed_at:null});
    cli.push({timestamp:at(time+5),type:'response_item',payload:{type:'function_call',name:'shell_command',arguments:input,call_id:call,
      internal_chat_message_metadata_passthrough:{turn_id:turn}}});
  }
  for(const [i,op] of f.unknownIds.entries())cli.push({timestamp:at(base+550),type:'response_item',payload:{type:'function_call_output',call_id:op+'-call',
    output:i?(repairTurns?'Exit code: '+observedExit+'\nWall time: 0.3 seconds\nOutput:\nuncommitted fixture observation':'Exit code: 1\nWall time: 0.3 seconds\nOutput:\n'):'Wall time: 0.3 seconds\naborted by user',
    internal_chat_message_metadata_passthrough:{turn_id:turn}}});
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  const index=cps.findIndex(c=>c.mission_id===id&&JSON.parse(c.state_json).missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED');
  assert(index>=0);cps.splice(index,0,...extra);
  db.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');
  const lines=[];let previous=null;
  for(const [i,cp] of cps.entries()) {
    cp.sequence=i+1;put('mission_checkpoints',cp);
    const payload=JSON.stringify({schemaVersion:1,sequence:cp.sequence,timestamp:cp.created_at,missionId:cp.mission_id,
      stepId:cp.step_id,attemptId:cp.attempt_id,operationId:cp.operation_id,eventType:cp.event_type,payloadHash:cp.state_hash,
      previousRecordHash:previous,redactedMetadata:{fencingToken:cp.fencing_token}});
    put('mission_journal_outbox',{sequence:cp.sequence,checkpoint_id:cp.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:cp.created_at,flushed_at:cp.created_at});
    lines.push(payload);previous=hash(payload);
  }
  fs.writeFileSync(f.journal,lines.join('\n')+'\n');db.close();
  if(repairTurns)f.editWaitingRollout(rs=>{
    rs.at(-1).timestamp=at(base+600);rs.splice(rs.length-1,0,...cli);
  });else f.editRollout(0,rs=>rs.splice(rs.length-1,0,...cli));
  return f;
}

// Descriptive script bytes on an existing uncommitted native command. The raw
// error/abort is retained as an observation, never promoted to a durable result.
function retainedScriptSnapshotFixture() {
  const f=retainedUnknownHandoffFixture(),d=new DatabaseSync(f.dbPath),id='history-0-unknown-1',call=id+'-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  f.scriptFile=path.join(f.root,'check.ps1');fs.writeFileSync(f.scriptFile,'return $false\n');
  const input=JSON.stringify({command:'.\\check.ps1',workdir:f.root}),ih=hash(input),op=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id);
  const operationKey=op.step_id+':shell_command:'+ih;
  const snapshot={schemaVersion:1,path:f.scriptFile,sha256:hash(fs.readFileSync(f.scriptFile)),bytes:fs.statSync(f.scriptFile).size};
  d.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=?,expected_effect_json=?,observed_effect_json=? WHERE id=?')
    .run(input,ih,operationKey,JSON.stringify({relayCallId:call,directScriptRevision:snapshot}),
      JSON.stringify({codexItemId:call,codexExecutionCommand:'.\\check.ps1'}),id);
  const c=d.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? AND event_type='TOOL_DECISION'").get(id);
  const state=JSON.parse(c.state_json);Object.assign(state,{operationKey,canonicalInputHash:ih});const raw=JSON.stringify(state);
  d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
  d.prepare('UPDATE tool_calls SET command=? WHERE id=?').run('.\\check.ps1',id+'-ui');
  d.prepare('UPDATE messages SET content=? WHERE id=?').run('.\\check.ps1',id+'-message');
  const outbox=d.prepare('SELECT * FROM mission_journal_outbox ORDER BY sequence').all(),lines=[];let previous=null;
  for(const o of outbox){const p=JSON.parse(o.payload);p.previousRecordHash=previous;if(o.checkpoint_id===c.id)p.payloadHash=hash(raw);
    const payload=JSON.stringify(p);d.prepare('UPDATE mission_journal_outbox SET payload=?,payload_hash=?,previous_record_hash=? WHERE sequence=?')
      .run(payload,hash(payload),previous,o.sequence);lines.push(payload);previous=hash(payload);}
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id===call).payload.arguments=input;});
  f.editScriptSnapshot=edit=>{const db=new DatabaseSync(f.dbPath);try{const e=JSON.parse(db.prepare('SELECT expected_effect_json FROM mission_operations WHERE id=?').get(id).expected_effect_json);
    edit(e);db.prepare('UPDATE mission_operations SET expected_effect_json=? WHERE id=?').run(JSON.stringify(e),id);}finally{db.close();}};
  return f;
}
test('retained script snapshot preserves unknown execution and never claims settlement',async()=>{
  const f=retainedScriptSnapshotFixture(),pins=[f.dbPath,f.journal,...f.rollouts,f.scriptFile],before=pins.map(p=>fs.readFileSync(p));
  const s=inspectUnusedStorage(f.options);
  assert.equal(s.retainedUnknownOperations.length,2);
  assert(s.retainedUnknownOperations.every(o=>o.disposition==='UNRESOLVED_NOT_REPLAYABLE'));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try{const op=d.prepare("SELECT * FROM mission_operations WHERE id='history-0-unknown-1'").get();
    assert.equal(op.status,'PREPARED');assert.equal(op.version,2);assert.equal(op.output_json,'null');
    for(const k of ['output_hash','dispatch_started_at','completed_at'])assert.equal(op[k],null);
  }finally{d.close();}
});

for(const [name,edit]of[
  ['version',f=>f.editScriptSnapshot(e=>e.directScriptRevision.schemaVersion=2)],
  ['hash',f=>f.editScriptSnapshot(e=>e.directScriptRevision.sha256='unknown')],
  ['length',f=>f.editScriptSnapshot(e=>e.directScriptRevision.bytes=0)],
  ['unbounded size',f=>f.editScriptSnapshot(e=>e.directScriptRevision.bytes=262145)],
  ['relative path',f=>f.editScriptSnapshot(e=>e.directScriptRevision.path='check.ps1')],
  ['foreign path',f=>f.editScriptSnapshot(e=>e.directScriptRevision.path=path.join(path.dirname(f.root),'check.ps1'))],
  ['invented authority',f=>f.editScriptSnapshot(e=>e.directScriptRevision.approved=true)],
  ['extra effect',f=>f.editScriptSnapshot(e=>e.replayAllowed=true)],
  ['unproven revision',f=>f.editScriptSnapshot(e=>e.scriptRevisionLineage={previousOperationId:'history-0-operation',patchOperationId:'missing'})],
  ['native success invented',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.nativeCommandResultObserved',json('true')) WHERE id='history-0-unknown-1'")],
  ['invented executor cwd',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexExecutionCwd','F:/fake') WHERE id='history-0-unknown-1'")],
  ['ledger success',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='COMPLETED' WHERE id='history-0-unknown-1'")],
  ['ledger unknown relabel',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-unknown-1'")],
  ['invented output',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}' WHERE id='history-0-unknown-1'")],
  ['invented dispatch',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-unknown-1'")],
  ['invented completion',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE id='history-0-unknown-1'")],
  ['missing correlation',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-unknown-1-cp-1'")],
  ['success UI',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed' WHERE id='history-0-unknown-1-ui'")],
  ['missing raw observation',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-unknown-1-call'),1))],
  ['success raw observation',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-unknown-1-call').payload.output='Exit code: 0\nWall time: 0.3 seconds\nOutput:\n';})],
  ['CLI command drift',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id==='history-0-unknown-1-call').payload.arguments='{}';})],
  ['CLI namespace drift',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id==='history-0-unknown-1-call').payload.namespace='foreign';})],
  ['active Mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
  ['retry enabled',f=>f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.blindReplayAllowed=true)],
])test('retained script snapshot refuses '+name,()=>{
  const f=retainedScriptSnapshotFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.scriptFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const turns of [2,3])for(const exitCode of [0,1])test('retained repair unknown keeps '+turns+' turns and uncommitted exit '+exitCode,async()=>{
  const f=retainedUnknownHandoffFixture(turns,exitCode),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const s=inspectUnusedStorage(f.options);
  assert.deepEqual(s.retainedUnknownOperations.map(o=>o.operationId).sort(),f.unknownIds.slice().sort());
  assert(s.retainedUnknownOperations.every(o=>o.disposition==='UNRESOLVED_NOT_REPLAYABLE'));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try{for(const id of f.unknownIds){const o=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id);
    assert.equal(o.status,'PREPARED');assert.equal(o.output_json,'null');assert.equal(o.output_hash,null);assert.equal(o.completed_at,null);}}
  finally{d.close();}
});
for(const [name,edit]of [
  ['wrong attempt',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt' WHERE id='history-0-unknown-1'")],
  ['dispatch observed',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-unknown-1'")],
  ['partial durable output',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}' WHERE id='history-0-unknown-1'")],
  ['unknown state',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-unknown-1'")],
  ['wrong safety class',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='VERIFIABLE_SIDE_EFFECT' WHERE id='history-0-unknown-1'")],
  ['UI completed',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed' WHERE id='history-0-unknown-1-ui'")],
  ['missing error report',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%ERROR_REPORT_GENERATED%'")],
  ['replay enabled',f=>f.editWaitingCheckpoint('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.blindReplayAllowed=true)],
  ['nonterminal CLI',f=>f.editWaitingRollout(rs=>rs.pop())],
  ['CLI incorrect turn',f=>f.editWaitingRollout(rs=>rs.find(r=>r.payload.call_id==='history-0-unknown-1-call').payload.internal_chat_message_metadata_passthrough.turn_id='wrong')],
  ['CLI namespace',f=>f.editWaitingRollout(rs=>rs.find(r=>r.payload.call_id==='history-0-unknown-1-call').payload.namespace='wrong')],
  ['CLI output missing',f=>f.editWaitingRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-unknown-1-call'),1))],
  ['CLI malformed observation',f=>f.editWaitingRollout(rs=>rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-unknown-1-call').payload.output='successful')],
  ['CLI output after terminal',f=>f.editWaitingRollout(rs=>rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-unknown-1-call').timestamp='2026-09-29T00:00:06Z')],
])test('retained repair unknown refuses '+name,async()=>{
  const f=retainedUnknownHandoffFixture(2);edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

test('retained unknown failed handoff preserves both PREPARED operations and never claims settlement',async()=>{
  const f=retainedUnknownHandoffFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const storage=inspectUnusedStorage(f.options);
  assert.deepEqual(storage.retainedUnknownOperations.map(x=>x.operationId).sort(),f.unknownIds.slice().sort());
  assert(storage.retainedUnknownOperations.every(x=>x.disposition==='UNRESOLVED_NOT_REPLAYABLE'));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  assert.equal(result.retainedUnknownOperations.length,2);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try{for(const id of f.unknownIds){const op=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id);
    assert.equal(op.status,'PREPARED');assert.equal(op.output_json,'null');assert.equal(op.output_hash,null);assert.equal(op.dispatch_started_at,null);assert.equal(op.completed_at,null);}}
  finally{d.close();}
});

for(const [name,mutate] of [
  ['active mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
  ['nonfailed attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='SUCCEEDED' WHERE id='history-0-handoff'")],
  ['unknown state not correlated PREPARED',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-unknown-1'")],
  ['dispatch start',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-unknown-1'")],
  ['partial result',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}' WHERE id='history-0-unknown-1'")],
  ['completed time',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE id='history-0-unknown-1'")],
  ['wrong version',f=>f.update(f.dbPath,"UPDATE mission_operations SET version=3 WHERE id='history-0-unknown-1'")],
  ['wrong attempt',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt' WHERE id='history-0-unknown-1'")],
  ['missing correlation checkpoint',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-unknown-1-cp-1'")],
  ['false UI completion',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed' WHERE id='history-0-unknown-1-ui'")],
  ['UI command drift',f=>f.update(f.dbPath,"UPDATE tool_calls SET command='different' WHERE id='history-0-unknown-1-ui'")],
  ['missing CLI output',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-unknown-1-call'),1))],
  ['CLI false success',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-unknown-1-call').payload.output='Exit code: 0\nWall time: 0.3 seconds\nOutput:\n';})],
  ['CLI namespace drift',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id==='history-0-unknown-1-call').payload.namespace='foreign';})],
  ['CLI arguments drift',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id==='history-0-unknown-1-call').payload.arguments='{}';})],
  ['blind replay enabled',f=>f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.blindReplayAllowed=true)],
])test('retained unknown refuses '+name+' and preserves evidence',async()=>{
  const f=retainedUnknownHandoffFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Same raw provider error envelope as initialProviderFailureFixture. A terminal
// auth failure is retained history, not a successful turn or permission to replay.
function authFailedHandoffFixture(retainUnknown=false,triggerKind='COMPLETED_OPERATION_RECONCILIATION') {
  const code='chatgpt_authentication_required';
  const f=retainUnknown?retainedUnknownHandoffFixture(0,0,code):failedHandoffFixture(code,triggerKind);
  const error={message:'stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out',
    codexErrorInfo:'other',additionalDetails:null};
  f.editHandoffDispatch(h=>{h[3].evidence.reason='App Server turn did not complete safely (failed): '+JSON.stringify(error);});
  f.editRollout(0,rs=>{rs.at(-1).payload={type:'task_complete',turn_id:'history-0-turn-2',last_agent_message:null,
    error:{message:error.message,codex_error_info:'other'}};});
  return f;
}

for(const retainUnknown of [false,true])
test('auth failed handoff retains exact bound terminal with unknown='+retainUnknown,async()=>{
  const f=authFailedHandoffFixture(retainUnknown),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const storage=inspectUnusedStorage(f.options);f.unchanged();
  assert.equal(storage.retainedUnknownOperations.length,retainUnknown?2:0);
  assert(storage.retainedUnknownOperations.every(o=>o.disposition==='UNRESOLVED_NOT_REPLAYABLE'));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  assert.equal(result.retainedUnknownOperations.length,retainUnknown?2:0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
    assert.equal(db.prepare("SELECT status FROM mission_attempts WHERE id='history-0-handoff'").get().status,'FAILED_RECOVERABLE');
    for(const id of f.unknownIds??[]){const op=db.prepare('SELECT * FROM mission_operations WHERE id=?').get(id);
      assert.equal(op.status,'PREPARED');assert.equal(op.output_json,'null');
      assert.equal(op.output_hash,null);assert.equal(op.dispatch_started_at,null);assert.equal(op.completed_at,null);}
  }finally{db.close();}
});

for(const [name,edit]of[
  ['code only without raw auth error',f=>f.editHandoffDispatch(h=>{h[3].evidence.reason='fixture provider disconnected';})],
  ['different bound raw cause',f=>{f.editHandoffDispatch(h=>{const e=JSON.parse(h[3].evidence.reason.split('(failed): ')[1]);e.message='stream disconnected before completion: fixture disconnected';h[3].evidence.reason='App Server turn did not complete safely (failed): '+JSON.stringify(e);});f.editRollout(0,rs=>{rs.at(-1).payload.error.message='stream disconnected before completion: fixture disconnected';});}],
  ['raw error has extra fields',f=>f.editHandoffDispatch(h=>{const e=JSON.parse(h[3].evidence.reason.split('(failed): ')[1]);e.unbound=true;h[3].evidence.reason='App Server turn did not complete safely (failed): '+JSON.stringify(e);})],
  ['raw error wrong category',f=>f.editHandoffDispatch(h=>{h[3].evidence.reason=h[3].evidence.reason.replace('"other"','"unknown"');})],
  ['raw error malformed',f=>f.editHandoffDispatch(h=>{h[3].evidence.reason='App Server turn did not complete safely (failed): {';})],
  ['CLI error mismatch',f=>f.editRollout(0,rs=>{rs.at(-1).payload.error.message='stream disconnected before completion: fixture disconnected';})],
  ['CLI error omitted',f=>f.editRollout(0,rs=>{delete rs.at(-1).payload.error;})],
  ['CLI claims success',f=>f.editRollout(0,rs=>{rs.at(-1).payload.error=null;rs.at(-1).payload.last_agent_message='done';})],
  ['CLI abort instead of provider terminal',f=>f.editRollout(0,rs=>{rs.at(-1).payload={type:'turn_aborted',turn_id:'history-0-turn-2',reason:'interrupted'};})],
  ['CLI terminal after adapter receipt',f=>f.editRollout(0,rs=>{rs.at(-1).timestamp='2026-09-29T00:00:00.750Z';})],
  ['CLI wrong turn',f=>f.editRollout(0,rs=>{rs.at(-1).payload.turn_id='foreign-turn';})],
  ['CLI terminal missing',f=>f.editRollout(0,rs=>rs.pop())],
  ['blocked reason mismatch',f=>f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.reason='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error')],
  ['replay enabled',f=>f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.blindReplayAllowed=true)],
  ['decision requirement removed',f=>f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.userDecisionRequired=false)],
  ['auth code suffix',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary=failure_summary||':extra' WHERE id='history-0-handoff'")],
  ['unknown given uncommitted output',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}' WHERE id='history-0-unknown-1'")],
  ['unknown given completed timestamp',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE id='history-0-unknown-1'")],
])test('auth failed handoff refuses '+name,async()=>{
  const f=authFailedHandoffFixture(true);edit(f);
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const auth of [false,true])test('structural failed handoff retains matched raw kind auth='+auth,async()=>{
  const f=auth?authFailedHandoffFixture(false,'STRUCTURAL_LIVENESS_YIELD')
    :failedHandoffFixture('model_provider_error','STRUCTURAL_LIVENESS_YIELD');
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [checkpointKind,rawKind]of[
  ['STRUCTURAL_LIVENESS_YIELD','COMPLETED_OPERATION_RECONCILIATION'],
  ['COMPLETED_OPERATION_RECONCILIATION','STRUCTURAL_LIVENESS_YIELD'],
  ['UNKNOWN_YIELD','UNKNOWN_YIELD'],
  ['STRUCTURAL_LIVENESS_YIELD:extra','STRUCTURAL_LIVENESS_YIELD:extra'],
])test('structural failed handoff refuses kind mismatch or unknown '+checkpointKind+'/'+rawKind,async()=>{
  const f=failedHandoffFixture('model_provider_error',checkpointKind,rawKind);
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const code of ['codex_model_provider_failure','model_provider_error'])
test('failed handoff provider-code compatibility preserves '+code,async()=>{
  const f=failedHandoffFixture(code),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const code of ['unknown','model_provider_error:extra','external_model_capacity'])
test('failed handoff provider-code compatibility refuses unsupported '+code,async()=>{
  const f=failedHandoffFixture(code),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options),/failed handoff attempt terminal/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
test('failed handoff provider-code compatibility still binds the exact blocked reason',async()=>{
  const f=failedHandoffFixture('model_provider_error');
  f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.reason='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:codex_model_provider_failure');
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options),/retained recovery block/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

test('failed handoff with complete correlated history is read-only and never replayed',async()=>{
  const f=failedHandoffFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const [name,mutate,reason]of [
  ['missing barrier',f=>f.update(f.dbPath,'DELETE FROM turn_barrier_snapshots; DELETE FROM round_one_completion_authority'),/inactive state\/barrier/],
  ['wrong predecessor',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-1-attempt' WHERE id='history-0-handoff'"),/attempt binding/],
  ['reused turn',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='history-0-turn' WHERE id='history-0-handoff'"),/attempt binding/],
  ['wrong thread',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_thread_id='other' WHERE id='history-0-handoff'"),/attempt binding/],
  ['missing terminal time',f=>f.update(f.dbPath,"UPDATE mission_attempts SET ended_at=NULL WHERE id='history-0-handoff'"),/mission_attempts/],
  ['wrong current attempt',f=>f.update(f.dbPath,"UPDATE mission_steps SET current_attempt_id='history-0-attempt' WHERE id='history-0-step'"),/current attempt/],
  ['unbound second dispatch',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET thread_id='history-1-thread' WHERE id='history-0-dispatch-2'"),/dispatch coverage/],
  ['success instead of failed settlement',f=>f.editHandoffDispatch(h=>h[4].evidence={sqliteCommitted:true,streamDrained:true}),/settled dispatch/],
  ['wrong acknowledgement',f=>f.editHandoffDispatch(h=>h[2].evidence.observedThreadId='foreign'),/settled dispatch/],
  ['premature terminal',f=>f.editHandoffDispatch(h=>h[3].at='2026-09-28T00:00:00Z'),/settled dispatch/],
  ['handoff operation hash drift',f=>f.editHandoffState('CODEX_AGENT_LOOP_HANDOFF_STARTED',s=>s.operationOutputHashes=['wrong']),/start\/checkpoint/],
  ['handoff ordinal drift',f=>f.editHandoffState('CODEX_AGENT_LOOP_HANDOFF_STARTED',s=>s.turnOrdinal=3),/start\/checkpoint/],
  ['actor falsely marked cancelled',f=>f.editHandoffState('MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',s=>s.cancelled=true),/adapter terminal/],
  ['blind replay enabled',f=>f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.blindReplayAllowed=true),/retained recovery block/],
  ['unsettled second command',f=>{
    const d=new DatabaseSync(f.dbPath);try{d.exec(`INSERT INTO mission_operations(id,mission_id,step_id,attempt_id,operation_key,tool_name,canonical_input_hash,safety_class,status,input_json,created_at,updated_at)
      VALUES('unresolved-second','history-0','history-0-step','history-0-handoff','unresolved','shell_command','unknown','NON_IDEMPOTENT_SIDE_EFFECT','PREPARED','{}','2026-09-29T00:00:00.500Z','2026-09-29T00:00:00.500Z')`);}finally{d.close();}},/retains unresolved operations/],
  ['CLI terminal missing',f=>f.editRollout(0,rs=>rs.pop()),/CLI/],
  ['CLI second falsely successful',f=>f.editRollout(0,rs=>rs.at(-1).payload.type='task_complete'),/CLI failed chain terminal/],
])test(`failed handoff refuses ${name} without modifying history`,async()=>{
  const f=failedHandoffFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options),reason);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Retrospective native completion is not a new dispatch permission. Both ended
// turns and the two later unresolved operations remain bound and unchanged.
function nativeCommandHistoryFixture(policy=false, cwd=false, abbreviated=false) {
  const f=retainedUnknownHandoffFixture(),d=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00.000Z')+n).toISOString();
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  const extra=[],cli=[];f.nativeIds=[id+'-operation',id+'-native'];
  for(const [i,op] of f.nativeIds.entries()) {
    const attempt=id+(i?'-handoff':'-attempt'),turn=id+(i?'-turn-2':'-turn'),call=i?op+'-call':id+'-call';
    const start=i?420:0,correlated=i?430:0,end=i?440:0,uiEnd=end+(i?2:0),safety=i?'NON_IDEMPOTENT_SIDE_EFFECT':'READ_ONLY';
    const input=i?JSON.stringify({command:'offline native side-effect description'}):d.prepare('SELECT input_json FROM mission_operations WHERE id=?').get(op).input_json;
    const raw=i?'head\nhidden native result content\ntail\r\n':'read-only receipt\r\n',output=JSON.stringify({output:raw,status:'completed',exitCode:0}),command='pwsh fixture',ih=hash(input);
    const observed=JSON.stringify({codexItemId:call,codexExecutionCommand:command,nativeCommandResultObserved:true,appServerStatus:'completed',
      approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:turn,...(cwd?{codexExecutionCwd:f.root}:{})});
    if(i) {
      put('mission_operations',{id:op,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_key:id+'-step:shell_command:'+ih,
        tool_name:'shell_command',canonical_input_hash:ih,safety_class:safety,status:'COMPLETED',input_json:input,output_json:output,output_hash:hash(output),
        expected_effect_json:JSON.stringify({relayCallId:call}),observed_effect_json:observed,dispatch_started_at:null,completed_at:at(end),created_at:at(start),updated_at:at(end),version:3});
      const item='native-run:'+call;
      for(const [n,type] of ['TOOL_CALL','TOOL_OUTPUT'].entries())put('messages',{id:op+'-msg-'+n,conversation_id:id,seq:30+n,event_type:type,item_id:item,role:'tool',
        content:n?raw.replace(/\r\n/g,'\n'):command,created_at:at(n?uiEnd:correlated+1),metadata_json:JSON.stringify(n?{status:'completed',exitCode:0}:{name:'shell_command',status:'in_progress'})});
      put('tool_calls',{id:op+'-ui',conversation_id:id,message_id:op+'-msg-0',codex_item_id:item,name:'shell_command',command,status:'completed',exit_code:0,started_at:at(correlated+1),completed_at:at(uiEnd)});
      put('tool_outputs',{id:op+'-output',tool_call_id:op+'-ui',conversation_id:id,content:raw.replace(/\r\n/g,'\n'),exit_code:0,created_at:at(uiEnd)});
      cli.push({timestamp:at(start-1),type:'response_item',payload:{type:'function_call',name:'shell_command',arguments:input,call_id:call,internal_chat_message_metadata_passthrough:{turn_id:turn}}},
        {timestamp:at(end-1),type:'response_item',payload:{type:'function_call_output',call_id:call,output:'Exit code: 0\nWall time: 0.1 seconds\nOutput:\n'+(abbreviated?'head\n…8 tokens truncated…\ntail\r\n':raw),internal_chat_message_metadata_passthrough:{turn_id:turn}}});
    } else {
      d.prepare('UPDATE mission_operations SET observed_effect_json=?,dispatch_started_at=NULL,version=3 WHERE id=?').run(observed,op);
      for(const n of [0,1])d.prepare('UPDATE messages SET content=?,metadata_json=? WHERE id=?')
        .run(n?raw.replace(/\r\n/g,'\n'):command,JSON.stringify(n?{status:'completed',exitCode:0}:{name:'shell_command',status:'in_progress'}),id+'-tool-message-'+n);
    }
    const states=[['TOOL_DECISION',start,{operationId:op,operationKey:id+'-step:shell_command:'+ih,missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:safety,canonicalInputHash:ih}],
      ['MISSION_STATE_CHANGE',correlated,{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}],
      ['TOOL_DISPATCHED',end,{missionEvent:'NATIVE_COMMAND_RESULT_OBSERVED',operationId:op,codexItemId:call,status:'COMPLETED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
      ['TOOL_COMPLETED',end,{missionEvent:'NATIVE_COMMAND_RESULT_COMMITTED',operationId:op,status:'COMPLETED',outputHash:hash(output),toolResultCommitted:true,authoritative:true}]];
    if(policy&&i) states.push(['MISSION_STATE_CHANGE',end+1,{missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,
      strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:op,output_hash:hash(output),failure_signature:'fixture:TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION',same_thread_required:true,semantic_decision_owner:'CODEX'}]);
    for(const [n,[event,time,state]] of states.entries()){const text=JSON.stringify(state);extra.push({id:op+'-native-cp-'+n,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_id:op,event_type:event,state_json:text,state_hash:hash(text),created_at:at(time),fencing_token:0});}
  }
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  cps.splice(cps.findIndex(c=>c.id==='barrier-checkpoint'),0,...extra.filter(c=>c.attempt_id===id+'-attempt'));
  cps.splice(cps.findIndex(c=>c.id===id+'-unknown-0-cp-0'),0,...extra.filter(c=>c.attempt_id===id+'-handoff'));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');const lines=[];let previous=null;
  for(const [i,c] of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);
    const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,timestamp:c.created_at,missionId:c.mission_id,stepId:c.step_id,attemptId:c.attempt_id,operationId:c.operation_id,
      eventType:c.event_type,payloadHash:c.state_hash,previousRecordHash:previous,redactedMetadata:{fencingToken:c.fencing_token}});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  fs.writeFileSync(f.journal,lines.join('\n')+'\n');d.close();
  f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.call_id===id+'-unknown-0-call'),0,...cli));
  f.editNativeCheckpoint=(n,mutate)=>{const db=new DatabaseSync(f.dbPath),key=id+'-native-native-cp-'+n,c=db.prepare('SELECT state_json FROM mission_checkpoints WHERE id=?').get(key);
    const s=JSON.parse(c.state_json);mutate(s);const text=JSON.stringify(s);db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(text,hash(text),key);db.close();};
  f.editNativeCli=mutate=>f.editRollout(0,rs=>mutate(rs,rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id===id+'-native-call'),rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id===id+'-native-call')));
  return f;
}
// A bounded fingerprint is descriptive metadata, never completion/approval evidence.
// Keep the actual inactive ledger/UI/CLI checks, including later unresolved tools.
function scriptSnapshotHistoryFixture() {
  const f=nativeCommandHistoryFixture(false,true),d=new DatabaseSync(f.dbPath),id='history-0-operation';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const old=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id);
  const input=JSON.stringify({command:'.\\check.ps1',workdir:f.root}),ih=hash(input),operationKey=old.step_id+':shell_command:'+ih;
  const revision={schemaVersion:1,path:path.join(f.root,'check.ps1'),sha256:hash('return $false\n'),bytes:14};
  d.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=?,safety_class=?,expected_effect_json=? WHERE id=?')
    .run(input,ih,operationKey,'NON_IDEMPOTENT_SIDE_EFFECT',JSON.stringify({relayCallId:'history-0-call',directScriptRevision:revision}),id);
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  for(const c of cps) {
    const text=c.state_json.split(old.operation_key).join(operationKey).split(old.canonical_input_hash).join(ih);
    const state=JSON.parse(text);
    if(state.operationId===id && state.missionEvent==='TOOL_PREPARED')state.safetyClass='NON_IDEMPOTENT_SIDE_EFFECT';
    if(state.missionEvent==='MISSION_STAGE_CHECKPOINT_RECORDED') {
      state.terminalOperationKeysSha256=hash(JSON.stringify(state.terminalOperationKeys));
      const {checkpointSha256,...body}=state;state.checkpointSha256=hash(JSON.stringify(body));
    }
    c.state_json=JSON.stringify(state);c.state_hash=hash(c.state_json);
    d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(c.state_json,c.state_hash,c.id);
  }
  // Preserve journal/checkpoint hash binding after changing this isolated fixture.
  const rows=d.prepare('SELECT * FROM mission_journal_outbox ORDER BY sequence').all(),journal=[];let previous=null;
  for(const r of rows){const payload=JSON.parse(r.payload),cp=cps.find(c=>c.id===r.checkpoint_id);
    payload.previousRecordHash=previous;if(Object.hasOwn(payload,'payloadHash'))payload.payloadHash=cp.state_hash;
    const raw=JSON.stringify(payload),digest=hash(raw);
    d.prepare('UPDATE mission_journal_outbox SET payload=?,payload_hash=?,previous_record_hash=? WHERE sequence=?').run(raw,digest,previous,r.sequence);
    journal.push(raw);previous=digest;
  }
  d.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id==='history-0-call').payload.arguments=input;});
  f.editScriptSnapshot=edit=>{const db=new DatabaseSync(f.dbPath);try{const op=db.prepare('SELECT * FROM mission_operations WHERE id=?').get(id),effect=JSON.parse(op.expected_effect_json);edit(effect,op);
    db.prepare('UPDATE mission_operations SET expected_effect_json=?,operation_key=? WHERE id=?').run(JSON.stringify(effect),op.operation_key,id);}finally{db.close();}};
  return f;
}
test('script snapshot history retains metadata without inventing execution authority',async()=>{
  const f=scriptSnapshotHistoryFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,edit]of [
  ['invalid version',e=>{e.directScriptRevision.schemaVersion=2;}],
  ['invalid hash',e=>{e.directScriptRevision.sha256='invented';}],
  ['zero size',e=>{e.directScriptRevision.bytes=0;}],
  ['unbounded size',e=>{e.directScriptRevision.bytes=262145;}],
  ['fractional size',e=>{e.directScriptRevision.bytes=1.5;}],
  ['foreign path',e=>{e.directScriptRevision.path=path.join(os.tmpdir(),'other.ps1');}],
  ['relative path',e=>{e.directScriptRevision.path='check.ps1';}],
  ['extra metadata',e=>{e.directScriptRevision.approved=true;}],
  ['extra effect',e=>{e.approved=true;}],
  ['unproven revision key',(e,o)=>{o.operation_key+=':script:'+e.directScriptRevision.sha256;}],
])test('script snapshot history refuses '+name,async()=>{
  const f=scriptSnapshotHistoryFixture();f.editScriptSnapshot(edit);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
function nativeFailedDisplayFixture() {
  const f=nativeCommandHistoryFixture(true),d=new DatabaseSync(f.dbPath);
  d.exec("UPDATE tool_calls SET status='failed' WHERE id='history-0-native-ui'; UPDATE messages SET metadata_json=json_set(metadata_json,'$.status','failed') WHERE id='history-0-native-msg-1'");
  d.close();return f;
}
for(const ms of [441,443])test('native result ordering accepts after durable commit '+ms,async()=>{
  const f=nativeCommandHistoryFixture(true);
  f.editNativeCli((rs,c,r)=>r.timestamp=`2026-09-29T00:00:00.${ms}Z`);
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
function nativeFailedHandoffResultFixture(safety='READ_ONLY') {
  const f=nativeCommandHistoryFixture(true),d=new DatabaseSync(f.dbPath),id='history-0-native';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const o=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id),out=JSON.parse(o.output_json),obs=JSON.parse(o.observed_effect_json);
  out.status='failed';out.exitCode=1;obs.appServerStatus='failed';obs.codexExecutionCwd=f.root;
  const raw=JSON.stringify(out),oh=hash(raw);
  d.prepare("UPDATE mission_operations SET status='FAILED',completed_at=NULL,safety_class=?,output_json=?,output_hash=?,observed_effect_json=? WHERE id=?")
    .run(safety,raw,oh,JSON.stringify(obs),id);
  d.prepare("UPDATE tool_calls SET status='failed',exit_code=1 WHERE id=?").run(id+'-ui');
  d.prepare('UPDATE tool_outputs SET exit_code=1 WHERE id=?').run(id+'-output');
  d.prepare("UPDATE messages SET metadata_json=? WHERE id=?").run(JSON.stringify({status:'failed',exitCode:1}),id+'-msg-1');
  d.prepare("UPDATE mission_checkpoints SET event_type='MISSION_STATE_CHANGE' WHERE id=?").run(id+'-native-cp-3');d.close();
  f.editNativeCheckpoint(0,s=>s.safetyClass=safety);
  f.editNativeCheckpoint(2,s=>s.status='FAILED');
  f.editNativeCheckpoint(3,s=>{s.status='FAILED';s.outputHash=oh;});
  f.editNativeCheckpoint(4,s=>s.output_hash=oh);
  f.editNativeCli((rs,call,result)=>{call.timestamp='2026-09-29T00:00:00.420Z';result.payload.output=result.payload.output.replace('Exit code: 0','Exit code: 1');});
  return f;
}
function failedHandoffDiagnosticFixture(explicitCwd=true) {
  const f=nativeFailedHandoffResultFixture('NON_IDEMPOTENT_SIDE_EFFECT'),id='history-0-native';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  f.editFailedInput=edit=>{
    const db=new DatabaseSync(f.dbPath),o=db.prepare('SELECT * FROM mission_operations WHERE id=?').get(id),input=JSON.parse(o.input_json);
    edit(input);const raw=JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a],[b])=>a.localeCompare(b)))),ih=hash(raw),operationKey=o.step_id+':shell_command:'+ih;
    db.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=? WHERE id=?').run(raw,ih,operationKey,id);db.close();
    f.editNativeCheckpoint(0,s=>{s.canonicalInputHash=ih;s.operationKey=operationKey;});
    f.editNativeCli((rs,c)=>c.payload.arguments=raw);
  };
  f.editFailedObserved=edit=>{
    const db=new DatabaseSync(f.dbPath),o=db.prepare('SELECT observed_effect_json FROM mission_operations WHERE id=?').get(id),value=JSON.parse(o.observed_effect_json);
    edit(value);db.prepare('UPDATE mission_operations SET observed_effect_json=? WHERE id=?').run(JSON.stringify(value),id);db.close();
  };
  f.editFailedInput(input=>{input.command="@'\nprint('offline diagnostic fixture, never executed')\n'@ | python -";input.timeout_ms=45000;if(explicitCwd)input.workdir=f.root;});
  f.editNativeCheckpoint(4,s=>s.failure_signature='fixture.py:TOOL_EXECUTION_ERROR:WHOLE_FILE_REWRITE');
  f.editNativeCli(rs=>{
    rs.find(r=>r.type==='session_meta').payload.cwd=f.root;
    rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn-2').payload.cwd=f.root;
  });
  return f;
}
for(const explicitCwd of [true,false])test('failed handoff diagnostic preserves outcome with '+(explicitCwd?'explicit':'inherited')+' cwd',async()=>{
  const f=failedHandoffDiagnosticFixture(explicitCwd),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true}),o=db.prepare("SELECT status,safety_class FROM mission_operations WHERE id='history-0-native'").get();
  assert.equal(o.status,'FAILED');assert.equal(o.safety_class,'NON_IDEMPOTENT_SIDE_EFFECT');db.close();
});
for(const [name,edit]of [
  ['empty signature',f=>f.editNativeCheckpoint(4,s=>s.failure_signature=' ')],
  ['oversized signature',f=>f.editNativeCheckpoint(4,s=>s.failure_signature='x'.repeat(8193))],
  ['control signature',f=>f.editNativeCheckpoint(4,s=>s.failure_signature='x\n:TOOL_EXECUTION_ERROR:WHOLE_FILE_REWRITE')],
  ['nonstring signature',f=>f.editNativeCheckpoint(4,s=>s.failure_signature=7)],
  ['foreign observed cwd',f=>f.editFailedObserved(s=>s.codexExecutionCwd=path.join(f.root,'other'))],
  ['missing observed cwd',f=>f.editFailedObserved(s=>delete s.codexExecutionCwd)],
  ['foreign explicit cwd',f=>f.editFailedInput(s=>s.workdir=path.join(f.root,'other'))],
  ['relative explicit cwd',f=>f.editFailedInput(s=>s.workdir='other')],
  ['null explicit cwd',f=>f.editFailedInput(s=>s.workdir=null)],
  ['blank command',f=>f.editFailedInput(s=>s.command=' ')],
  ['oversized command',f=>f.editFailedInput(s=>s.command='x'.repeat(65537))],
  ['extra argument',f=>f.editFailedInput(s=>s.bypassApproval=true)],
  ['negative timeout',f=>f.editFailedInput(s=>s.timeout_ms=-1)],
  ['fractional timeout',f=>f.editFailedInput(s=>s.timeout_ms=1.5)],
  ['unsafe timeout',f=>f.editFailedInput(s=>s.timeout_ms=Number.MAX_SAFE_INTEGER+1)],
  ['foreign session cwd',f=>f.editNativeCli(rs=>rs.find(r=>r.type==='session_meta').payload.cwd=path.join(f.root,'other'))],
  ['foreign turn cwd',f=>f.editNativeCli(rs=>rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn-2').payload.cwd=path.join(f.root,'other'))],
  ['missing turn context',f=>f.editNativeCli(rs=>rs.splice(rs.findIndex(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn-2'),1))],
  ['late turn context',f=>f.editNativeCli(rs=>rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn-2').timestamp='2026-09-29T00:00:00.425Z')],
  ['duplicate turn context',f=>f.editNativeCli(rs=>{const c=rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn-2');rs.splice(rs.indexOf(c),0,JSON.parse(JSON.stringify(c)));})],
  ['different CLI arguments',f=>f.editNativeCli((rs,c)=>c.payload.arguments=JSON.stringify({command:'other'}))],
  ['different CLI output',f=>f.editNativeCli((rs,c,r)=>r.payload.output+='invented')],
  ['foreign CLI namespace',f=>f.editNativeCli((rs,c)=>c.payload.namespace='foreign')],
  ['missing CLI result',f=>f.editNativeCli((rs,c,r)=>rs.splice(rs.indexOf(r),1))],
  ['active attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-handoff'")],
  ['unknown result',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-native'")],
  ['uncommitted result',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash=NULL WHERE id='history-0-native'")],
  ['approval claimed',f=>f.editFailedObserved(s=>s.approvalRequestObserved=true)],
  ['dispatch authority claimed',f=>f.editNativeCheckpoint(2,s=>s.dispatchAuthorizationGranted=true)],
  ['wrong operation binding',f=>f.editNativeCheckpoint(4,s=>s.operation_id='other')],
  ['wrong fence',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=1 WHERE id='history-0-native-native-cp-4'")],
  ['late checkpoint',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET created_at='2026-09-29T00:00:01.000Z' WHERE id='history-0-native-native-cp-4'")],
])test('failed handoff diagnostic refuses '+name,async()=>{
  const f=failedHandoffDiagnosticFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

test('native failed ordering accepts result after durable settlement',async()=>{
  const f=nativeFailedHandoffResultFixture();f.editNativeCli((rs,c,r)=>r.timestamp='2026-09-29T00:00:00.443Z');
  const before=fs.readFileSync(f.dbPath),r=await reconcileUnusedRuntime(f.options);
  assert.equal(r.businessOperationsReplayed,0);assert(fs.readFileSync(f.dbPath).equals(before));
});
test('native failed ordering accepts call before retrospective prepare',async()=>{
  const f=nativeFailedHandoffResultFixture();f.editNativeCli((rs,c)=>c.timestamp='2026-09-29T00:00:00.419Z');
  const before=fs.readFileSync(f.dbPath),r=await reconcileUnusedRuntime(f.options);
  assert.equal(r.businessOperationsReplayed,0);assert(fs.readFileSync(f.dbPath).equals(before));
});
test('native failed ordering refuses call before attempt starts',async()=>{
  const f=nativeFailedHandoffResultFixture();f.editNativeCli((rs,c)=>c.timestamp='2026-09-28T23:59:59.999Z');
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});
test('native failed ordering refuses result after ended attempt',async()=>{
  const f=nativeFailedHandoffResultFixture();f.editNativeCli((rs,c,r)=>r.timestamp='2026-09-29T00:00:01.001Z');
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});
for(const safety of ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'])test('native failed handoff retains committed '+safety+' outcome without replay',async()=>{
  const f=nativeFailedHandoffResultFixture(safety),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,edit]of [
  ['active attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-handoff'")],
  ['unknown result',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-native'")],
  ['missing committed hash',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash=NULL WHERE id='history-0-native'")],
  ['missing CLI output',f=>f.editNativeCli((rs,call,result)=>rs.splice(rs.indexOf(result),1))],
  ['different CLI exit',f=>f.editNativeCli((rs,call,result)=>result.payload.output=result.payload.output.replace('Exit code: 1','Exit code: 2'))],
])test('native failed handoff refuses '+name,async()=>{
  const f=nativeFailedHandoffResultFixture('NON_IDEMPOTENT_SIDE_EFFECT');edit(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});
test('native failed display preserves zero raw exit and failed UI',async()=>{
  const f=nativeFailedDisplayFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,edit]of [
  ['mismatched UI message',f=>f.update(f.dbPath,"UPDATE messages SET metadata_json=json_set(metadata_json,'$.status','completed') WHERE id='history-0-native-msg-1'")],
  ['nonzero UI exit',f=>f.update(f.dbPath,"UPDATE tool_calls SET exit_code=2 WHERE id='history-0-native-ui'")],
  ['absent policy',f=>f.editNativeCheckpoint(4,s=>s.missionEvent='OTHER')],
])test('native failed display refuses '+name,async()=>{
  const f=nativeFailedDisplayFixture();edit(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});
for(const suffix of ['TEST_ASSERTION_FAILURE:READ_ONLY_INSPECTION','SYNTAX_ERROR:READ_ONLY_INSPECTION','TOOL_EXECUTION_ERROR:TEST_EXECUTION'])
test('native passthrough signature retains '+suffix,async()=>{
  const f=nativeCommandHistoryFixture(true);f.editNativeCheckpoint(4,s=>s.failure_signature='fixture:'+suffix);
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const suffix of ['UNKNOWN:READ_ONLY_INSPECTION','TOOL_EXECUTION_ERROR:OTHER_MUTATION','SYNTAX_ERROR:READ_ONLY_INSPECTION:extra'])
test('native passthrough signature refuses '+suffix,async()=>{
  const f=nativeCommandHistoryFixture(true);f.editNativeCheckpoint(4,s=>s.failure_signature='fixture:'+suffix);
  await assert.rejects(reconcileUnusedRuntime(f.options),/native command passthrough signature/);f.unchanged();
});
for(const [name,policy,cwd,abbreviated] of [['historical',false,false,false],['raw passthrough policy',true,false,false],['recorded executor cwd',false,true,false],['CLI abbreviation with full durable result',true,false,true]])test('native command history preserves '+name+' and unresolved later tools',async()=>{
  const f=nativeCommandHistoryFixture(policy,cwd,abbreviated),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);assert.equal(result.retainedUnknownOperations.length,2);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate] of [
  ['dispatch invented',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-native'")],
  ['missing completed time',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=NULL WHERE id='history-0-native'")],
  ['version drift',f=>f.update(f.dbPath,"UPDATE mission_operations SET version=4 WHERE id='history-0-native'")],
  ['output hash drift',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash='wrong' WHERE id='history-0-native'")],
  ['foreign observed turn',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexTurnId','foreign') WHERE id='history-0-native'")],
  ['approval claimed',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.approvalRequestObserved',1) WHERE id='history-0-native'")],
  ['unknown observed extension',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.filesWritten',0) WHERE id='history-0-native'")],
  ['missing native checkpoint',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-native-native-cp-2'")],
  ['checkpoint authorizes dispatch',f=>f.editNativeCheckpoint(2,s=>s.dispatchAuthorizationGranted=true)],
  ['checkpoint wrong hash',f=>f.editNativeCheckpoint(3,s=>s.outputHash='other')],
  ['policy replays',f=>f.editNativeCheckpoint(4,s=>s.strategy_selected='REPLAY')],
  ['policy wrong result',f=>f.editNativeCheckpoint(4,s=>s.output_hash='wrong')],
  ['checkpoint fence drift',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=2 WHERE id='history-0-native-native-cp-3'")],
  ['late commit checkpoint',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET created_at='2026-09-29T00:00:00.441Z' WHERE id='history-0-native-native-cp-3'")],
  ['UI failed',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='failed' WHERE id='history-0-native-ui'")],
  ['UI command drift',f=>f.update(f.dbPath,"UPDATE tool_calls SET command='wrong' WHERE id='history-0-native-ui'")],
  ['UI output drift',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong' WHERE id='history-0-native-output'")],
  ['UI completion before commit',f=>f.update(f.dbPath,"UPDATE tool_calls SET completed_at=started_at WHERE id='history-0-native-ui'")],
  ['UI metadata drift',f=>f.update(f.dbPath,"UPDATE messages SET metadata_json='{}' WHERE id='history-0-native-msg-1'")],
  ['CLI wrong arguments',f=>f.editNativeCli((rs,c)=>c.payload.arguments='{}')],
  ['CLI wrong namespace',f=>f.editNativeCli((rs,c)=>c.payload.namespace='foreign')],
  ['CLI wrong turn',f=>f.editNativeCli((rs,c)=>c.payload.internal_chat_message_metadata_passthrough.turn_id='foreign')],
  ['CLI wrong output',f=>f.editNativeCli((rs,c,r)=>r.payload.output+='wrong')],
  ['CLI nonzero result',f=>f.editNativeCli((rs,c,r)=>r.payload.output=r.payload.output.replace('Exit code: 0','Exit code: 1'))],
  ['CLI result after attempt',f=>f.editNativeCli((rs,c,r)=>r.timestamp='2026-09-29T00:00:01.001Z')],
  ['CLI call after correlation',f=>f.editNativeCli((rs,c)=>c.timestamp='2026-09-29T00:00:00.432Z')],
  ['CLI missing result',f=>f.editNativeCli((rs,c,r)=>rs.splice(rs.indexOf(r),1))],
  ['CLI duplicate result',f=>f.editNativeCli((rs,c,r)=>rs.splice(rs.indexOf(r),0,r))],
  ['CLI abbreviation wrong prefix',f=>f.editNativeCli((rs,c,r)=>r.payload.output='Exit code: 0\nWall time: 0.1 seconds\nOutput:\nwrong\n…8 tokens truncated…\ntail\r\n')],
  ['CLI abbreviation wrong suffix',f=>f.editNativeCli((rs,c,r)=>r.payload.output='Exit code: 0\nWall time: 0.1 seconds\nOutput:\nhead\n…8 tokens truncated…\nwrong\r\n')],
  ['CLI abbreviation only',f=>f.editNativeCli((rs,c,r)=>r.payload.output='Exit code: 0\nWall time: 0.1 seconds\nOutput:\n…8 tokens truncated…')],
])test('native command history refuses '+name,async()=>{
  const f=nativeCommandHistoryFixture(true);mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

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
for(const ms of [0,1])test('native patch retrospective call precedes local prepare '+ms,()=>{
  const f=completedNativePatchFixture();f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').timestamp=`2026-09-29T00:00:00.00${ms}Z`);
  const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,edit,uncommitted]of[
  ['call before attempt',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').timestamp='2026-09-28T23:59:59.999Z')],
  ['call after correlation',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').timestamp='2026-09-29T00:00:00.006Z')],
  ['result before prepare',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call_output').timestamp='2026-09-29T00:00:00.001Z')],
  ['result after terminal',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call_output').timestamp='2026-09-29T00:00:00.015Z')],
  ['uncommitted before prepare',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').timestamp='2026-09-29T00:00:00.001Z'),true],
])test('native patch retrospective refuses '+name,()=>{
  const f=uncommitted?nativePatchHistoryFixture():completedNativePatchFixture();edit(f);
  const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
// Persist a real native Add -> Update receipt chain, never execute its content.
function changedNativePatchFixture() {
  const f=completedNativePatchFixture(),d=new DatabaseSync(f.dbPath),id='history-0',op=id+'-update-patch',call=id+'-update-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n).toISOString();
  const put=(table,row)=>d.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  const patch='*** Begin Patch\n*** Update File: created.txt\n@@\n 原生历史结果\n-value=101\n+value=102\n*** End Patch';
  const diff='@@ -1,2 +1,2 @@\n 原生历史结果\n-value=101\n+value=102\n';
  const input=JSON.stringify({input:patch}),ih=hash(input),changes=[{path:f.patchFile,kind:{type:'update',move_path:null},diff}],output=JSON.stringify({status:'completed',changes});
  const old=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id+'-patch'),item='fixture-run:'+call;
  put('mission_operations',{...old,id:op,operation_key:id+'-step:apply_patch:'+ih,canonical_input_hash:ih,input_json:input,output_json:output,output_hash:hash(output),
    expected_effect_json:JSON.stringify({relayCallId:call}),observed_effect_json:JSON.stringify({codexItemId:call,changes,appServerStatus:'completed',nativeFileResultObserved:true,approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:id+'-turn'}),
    created_at:at(20),updated_at:at(24),completed_at:at(24)});
  for(const i of [0,1])put('messages',{id:op+'-message-'+i,conversation_id:id,seq:4+i,event_type:i?'TOOL_OUTPUT':'TOOL_CALL',item_id:item,role:'tool',content:i?output:'Apply the requested file change',metadata_json:JSON.stringify(i?{status:'completed',exitCode:0}:{name:'apply_patch',status:'in_progress'}),created_at:at(i?25:22)});
  put('tool_calls',{id:op+'-tool',conversation_id:id,message_id:op+'-message-0',codex_item_id:item,name:'apply_patch',command:'Apply the requested file change',status:'completed',exit_code:0,started_at:at(22),completed_at:at(25)});
  put('tool_outputs',{id:op+'-output',tool_call_id:op+'-tool',conversation_id:id,content:output,exit_code:0,created_at:at(25)});
  const cps=d.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(old.id),journal=fs.readFileSync(f.journal,'utf8').trim().split('\n');
  for(const [i,c]of cps.entries()) {
    const state=JSON.parse(c.state_json);state.operationId=op;if(state.operationKey)state.operationKey=id+'-step:apply_patch:'+ih;
    if(state.canonicalInputHash)state.canonicalInputHash=ih;if(state.codexItemId)state.codexItemId=call;if(state.outputHash)state.outputHash=hash(output);
    const raw=JSON.stringify(state),seq=journal.length+1,time=at([20,21,24,24][i]),prev=hash(journal.at(-1)),payload=JSON.stringify({schemaVersion:1,sequence:seq,previousRecordHash:prev});
    put('mission_checkpoints',{...c,id:op+'-cp-'+i,sequence:seq,operation_id:op,state_json:raw,state_hash:hash(raw),created_at:time});
    put('mission_journal_outbox',{sequence:seq,checkpoint_id:op+'-cp-'+i,payload,payload_hash:hash(payload),previous_record_hash:prev,created_at:time,flushed_at:time});journal.push(payload);
  }
  const dispatch=d.prepare('SELECT * FROM dispatch_attempts WHERE id=?').get(id+'-dispatch'),h=JSON.parse(dispatch.transition_history_json);h[3].at=at(30);h[4].at=at(31);
  d.prepare('UPDATE dispatch_attempts SET transition_history_json=?,updated_at=? WHERE id=?').run(JSON.stringify(h),at(31),dispatch.id);
  d.prepare('UPDATE mission_attempts SET ended_at=? WHERE id=?').run(at(32),id+'-attempt');d.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  fs.writeFileSync(f.patchFile,'原生历史结果\nvalue=102\n');
  f.editPatchRollout(rs=>{const meta={turn_id:id+'-turn'},stdout='Success. Updated the following files:\nM created.txt\n';rs.at(-1).timestamp=at(29);rs.splice(-1,0,
    {timestamp:at(20),type:'response_item',payload:{type:'custom_tool_call',name:'apply_patch',status:'completed',call_id:call,input:patch,internal_chat_message_metadata_passthrough:meta}},
    {timestamp:at(23),type:'event_msg',payload:{type:'patch_apply_end',call_id:call,turn_id:id+'-turn',success:true,status:'completed',stdout,stderr:'',changes:{[f.patchFile]:{type:'update',unified_diff:diff,move_path:null}}}},
    {timestamp:at(25),type:'response_item',payload:{type:'custom_tool_call_output',call_id:call,output:'Exit code: 0\nWall time: 0.2 seconds\nOutput:\n'+stdout,internal_chat_message_metadata_passthrough:meta}});});
  f.updateCall=call;f.updateOperation=op;
  f.editUpdate=edit=>{
    const d=new DatabaseSync(f.dbPath),o=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(op);
    const v={input:JSON.parse(o.input_json),output:JSON.parse(o.output_json)};edit(v);
    const input=JSON.stringify(v.input),ih=hash(input),output=JSON.stringify(v.output),oh=hash(output),operationKey=id+'-step:apply_patch:'+ih;
    const observed={...JSON.parse(o.observed_effect_json),changes:v.output.changes};
    d.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=?,output_json=?,output_hash=?,observed_effect_json=? WHERE id=?').run(input,ih,operationKey,output,oh,JSON.stringify(observed),op);
    d.prepare('UPDATE tool_outputs SET content=? WHERE id=?').run(output,op+'-output');d.prepare('UPDATE messages SET content=? WHERE id=?').run(output,op+'-message-1');
    for(const c of d.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=?').all(op)){const state=JSON.parse(c.state_json);
      if(state.operationKey)state.operationKey=operationKey;if(state.canonicalInputHash)state.canonicalInputHash=ih;if(state.outputHash)state.outputHash=oh;
      const raw=JSON.stringify(state);d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);}
    d.close();f.editPatchRollout(rs=>{rs.find(r=>r.payload.call_id===call&&r.payload.type==='custom_tool_call').payload.input=v.input.input;
      rs.find(r=>r.payload.call_id===call&&r.payload.type==='patch_apply_end').payload.changes=Object.fromEntries(v.output.changes.map(c=>[c.path,{type:c.kind.type,unified_diff:c.diff,move_path:c.kind.move_path}]));});
  };return f;
}
test('changed native patch history binds prior content and current effect without replay',()=>{
  const f=changedNativePatchFixture(),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
test('changed native patch retrospective update follows acknowledged predecessor',()=>{
  const f=changedNativePatchFixture();f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call'&&r.payload.call_id===f.updateCall).timestamp='2026-09-29T00:00:00.019Z');
  const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
test('changed native patch retrospective refuses update before predecessor result',()=>{
  const f=changedNativePatchFixture();f.editPatchRollout(rs=>{
    const i=rs.findIndex(r=>r.payload.type==='custom_tool_call'&&r.payload.call_id===f.updateCall),call=rs.splice(i,1)[0];
    call.timestamp='2026-09-29T00:00:00.007Z';rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),0,call);
  });
  const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options),/CLI native patch call binding/);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,edit]of [
  ['missing prior match',f=>f.editUpdate(v=>v.input.input=v.input.input.replace('-value=101','-value=100'))],
  ['different requested after',f=>f.editUpdate(v=>v.input.input=v.input.input.replace('+value=102','+value=103'))],
  ['different receipt after',f=>f.editUpdate(v=>v.output.changes[0].diff=v.output.changes[0].diff.replace('+value=102','+value=103'))],
  ['wrong unified old range',f=>f.editUpdate(v=>v.output.changes[0].diff=v.output.changes[0].diff.replace('-1,2','-2,2'))],
  ['wrong unified new range',f=>f.editUpdate(v=>v.output.changes[0].diff=v.output.changes[0].diff.replace('+1,2','+2,2'))],
  ['wrong unified counts',f=>f.editUpdate(v=>v.output.changes[0].diff=v.output.changes[0].diff.replace('+1,2','+1,3'))],
  ['wrong unified before',f=>f.editUpdate(v=>v.output.changes[0].diff=v.output.changes[0].diff.replace('-value=101','-value=100'))],
  ['extra unified payload',f=>f.editUpdate(v=>v.output.changes[0].diff+='payload\n')],
  ['unsupported named context',f=>f.editUpdate(v=>v.input.input=v.input.input.replace('@@\n','@@ function\n'))],
  ['unsupported second input hunk',f=>f.editUpdate(v=>v.input.input=v.input.input.replace('*** End Patch','@@\n-value=102\n+value=103\n*** End Patch'))],
  ['move input',f=>f.editUpdate(v=>v.input.input=v.input.input.replace('@@\n','*** Move to: other.txt\n@@\n'))],
  ['move result',f=>f.editUpdate(v=>v.output.changes[0].kind.move_path='other.txt')],
  ['other file',f=>f.editUpdate(v=>v.input.input=v.input.input.replace('created.txt','other.txt'))],
  ['uncommitted predecessor',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-patch'")],
  ['missing native predecessor end',f=>f.editPatchRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-patch-call'&&r.payload.type==='patch_apply_end'),1))],
  ['wrong current bytes',f=>fs.writeFileSync(f.patchFile,'原生历史结果\nvalue=101\n')],
  ['duplicate native end',f=>f.editPatchRollout(rs=>{const i=rs.findIndex(r=>r.payload.call_id===f.updateCall&&r.payload.type==='patch_apply_end');rs.splice(i,0,rs[i]);})],
])test('changed native patch history refuses '+name,()=>{
  const f=changedNativePatchFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function scriptRevisionHistoryFixture(createBase=()=>initialProviderFailureFixture('model_provider_error')) {
  const f=createBase(),source=changedNativePatchFixture();
  const d=new DatabaseSync(f.dbPath),s=new DatabaseSync(source.dbPath,{readOnly:true}),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const put=(table,row)=>d.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  f.patchFile=path.join(f.root,'check.ps1');fs.writeFileSync(f.patchFile,fs.readFileSync(source.patchFile));
  const convert=(v,offset)=>Array.isArray(v)?v.map(x=>convert(x,offset)):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k.split(source.root).join(f.root).replace('created.txt','check.ps1'),convert(x,offset)])):
    typeof v==='string'?/^\d{4}-\d{2}-\d{2}T.*Z$/.test(v)?new Date(Date.parse(v)+offset).toISOString():v.split(source.root).join(f.root).replaceAll('created.txt','check.ps1'):v;
  let cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  const events=[];
  for(const [opId,call,offset]of [[id+'-patch',id+'-patch-call',300],[id+'-update-patch',id+'-update-call',600]]) {
    const original=s.prepare('SELECT * FROM mission_operations WHERE id=?').get(opId),op=convert(original,offset);
    for(const field of ['input_json','output_json','observed_effect_json'])op[field]=JSON.stringify(convert(JSON.parse(original[field]),offset));
    op.canonical_input_hash=hash(op.input_json);op.operation_key=op.step_id+':apply_patch:'+op.canonical_input_hash;op.output_hash=hash(op.output_json);put('mission_operations',op);
    const calls=s.prepare('SELECT * FROM tool_calls WHERE codex_item_id=?').all('fixture-run:'+call);
    for(const table of ['messages','tool_calls','tool_outputs']) {
      const records=table==='messages'?s.prepare('SELECT * FROM messages WHERE item_id=?').all('fixture-run:'+call):table==='tool_calls'?calls:s.prepare('SELECT * FROM tool_outputs WHERE tool_call_id=?').all(calls[0].id);
      for(const original of records){const r=convert(original,offset);if(table==='messages')r.seq=d.prepare('SELECT MAX(seq) n FROM messages WHERE conversation_id=?').get(id).n+1;
        if(table==='tool_outputs'||table==='messages'&&r.event_type==='TOOL_OUTPUT')r.content=op.output_json;put(table,r);}
    }
    for(const original of s.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(opId)){
      const c=convert(original,offset),state=JSON.parse(c.state_json);if(state.operationKey)state.operationKey=op.operation_key;if(state.canonicalInputHash)state.canonicalInputHash=op.canonical_input_hash;if(state.outputHash)state.outputHash=op.output_hash;
      c.state_json=JSON.stringify(state);c.state_hash=hash(c.state_json);delete c.sequence;cps.push(c);
    }
    events.push(...fs.readFileSync(source.rollouts[0],'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.payload.call_id===call).map(r=>convert(r,offset)));
  }
  s.close();
  const original=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id+'-operation');
  const input=JSON.stringify({command:'.\\check.ps1',workdir:f.root}),ih=hash(input),base=id+'-step:shell_command:'+ih;
  for(const [i,content]of ['原生历史结果\nvalue=101\n','原生历史结果\nvalue=102\n'].entries()){
    const opId=i?id+'-revision-command':original.id,call=i?id+'-revision-call':id+'-call',time=new Date(Date.parse('2026-09-29T00:00:00Z')+(i?800:400)).toISOString();
    const snapshot={schemaVersion:1,path:f.patchFile,sha256:hash(content),bytes:Buffer.byteLength(content)};
    const effect={relayCallId:call,directScriptRevision:snapshot,...(i?{scriptRevisionLineage:{previousOperationId:original.id,patchOperationId:id+'-update-patch'}}:{})};
    const observed={...JSON.parse(original.observed_effect_json),codexItemId:call,codexExecutionCwd:f.root};
    const op={...original,id:opId,input_json:input,canonical_input_hash:ih,operation_key:base+(i?':script:'+snapshot.sha256:''),safety_class:'NON_IDEMPOTENT_SIDE_EFFECT',expected_effect_json:JSON.stringify(effect),observed_effect_json:JSON.stringify(observed),created_at:time,updated_at:time,completed_at:time};
    if(i)put('mission_operations',op);else d.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=?,safety_class=?,expected_effect_json=?,observed_effect_json=? WHERE id=?').run(input,ih,op.operation_key,op.safety_class,op.expected_effect_json,op.observed_effect_json,op.id);
    const origCps=cps.filter(c=>c.operation_id===original.id);
    for(const old of origCps){const c=i?{...old,id:opId+'-'+old.event_type,operation_id:opId,created_at:time}:old,state=JSON.parse(c.state_json);
      state.operationId=opId;if(state.codexItemId)state.codexItemId=call;if(state.operationKey)state.operationKey=op.operation_key;if(state.canonicalInputHash)state.canonicalInputHash=ih;if(state.safetyClass)state.safetyClass=op.safety_class;
      c.state_json=JSON.stringify(state);c.state_hash=hash(c.state_json);if(i){delete c.sequence;cps.push(c);}}
    if(i){
      const tc=d.prepare('SELECT * FROM tool_calls WHERE codex_item_id=?').get('fixture-run:'+id+'-call');
      for(const m of d.prepare('SELECT * FROM messages WHERE item_id=?').all(tc.codex_item_id))put('messages',{...m,id:opId+'-'+m.event_type,seq:d.prepare('SELECT MAX(seq) n FROM messages WHERE conversation_id=?').get(id).n+1,item_id:'fixture-run:'+call,created_at:time});
      put('tool_calls',{...tc,id:opId+'-tool',message_id:opId+'-TOOL_CALL',codex_item_id:'fixture-run:'+call,started_at:time,completed_at:time});
      const out=d.prepare('SELECT * FROM tool_outputs WHERE tool_call_id=?').get(tc.id);put('tool_outputs',{...out,id:opId+'-output',tool_call_id:opId+'-tool',created_at:time});
    }
  }
  for(const c of cps){const value=JSON.parse(c.state_json);if(value.missionEvent!=='MISSION_STAGE_CHECKPOINT_RECORDED')continue;
    const {checkpointSha256,...s}=value,ops=d.prepare('SELECT * FROM mission_operations WHERE mission_id=? ORDER BY rowid').all(id);
    const keys=ops.filter(o=>['COMPLETED','FAILED','CANCELLED','UNKNOWN'].includes(o.status)).map(o=>o.operation_key),last=ops.filter(o=>o.status==='COMPLETED').at(-1);
    Object.assign(s,{terminalOperationKeyCount:keys.length,terminalOperationKeys:keys,terminalOperationKeysSha256:hash(JSON.stringify(keys)),lastSuccessfulToolOperationId:last.id,lastSuccessfulToolOutputHash:last.output_hash,lastSuccessfulToolOutput:JSON.parse(last.output_json)});
    c.state_json=JSON.stringify({...s,checkpointSha256:hash(JSON.stringify(s))});c.state_hash=hash(c.state_json);
  }
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const journal=[];
  for(const[i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});journal.push(payload);previous=hash(payload);}
  d.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editRollout(0,rs=>{
    const native=rs.filter(r=>r.payload.call_id===id+'-call');native.find(r=>r.payload.type==='function_call').payload.arguments=input;
    rs.push(...events,...native.map(r=>({...r,timestamp:'2026-09-29T00:00:00.800Z',payload:{...r.payload,call_id:id+'-revision-call'}})));
    rs.find(r=>r.type==='session_meta').payload.cwd=f.root;
    rs.find(r=>r.type==='turn_context').payload.cwd=f.root;rs.sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));
  });
  f.editRevision=edit=>{const d=new DatabaseSync(f.dbPath),o=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id+'-revision-command');edit(o);d.prepare('UPDATE mission_operations SET expected_effect_json=?,operation_key=?,observed_effect_json=? WHERE id=?').run(o.expected_effect_json,o.operation_key,o.observed_effect_json,o.id);d.close();};
  return f;
}
test('script revision history binds command update command chain without replay',()=>{
  const f=scriptRevisionHistoryFixture(),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
test('ordinary script revision history binds two-turn completion without replay',()=>{
  const f=scriptRevisionHistoryFixture(()=>ordinaryNativeCompletionFixture()),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,edit]of [
  ['missing lineage',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);delete e.scriptRevisionLineage;o.expected_effect_json=JSON.stringify(e);})],
  ['foreign predecessor',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.previousOperationId='history-1-operation';o.expected_effect_json=JSON.stringify(e);})],
  ['wrong patch identity',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.patchOperationId='history-0-patch';o.expected_effect_json=JSON.stringify(e);})],
  ['invented field',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.approved=true;o.expected_effect_json=JSON.stringify(e);})],
  ['drift after patch',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.directScriptRevision.sha256='f'.repeat(64);o.operation_key=o.operation_key.replace(/:script:.+$/,':script:'+e.directScriptRevision.sha256);o.expected_effect_json=JSON.stringify(e);})],
  ['wrong byte length',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.directScriptRevision.bytes++;o.expected_effect_json=JSON.stringify(e);})],
  ['missing original snapshot',f=>f.update(f.dbPath,"UPDATE mission_operations SET expected_effect_json=json_remove(expected_effect_json,'$.directScriptRevision') WHERE id='history-0-operation'")],
  ['wrong original snapshot',f=>f.update(f.dbPath,"UPDATE mission_operations SET expected_effect_json=json_set(expected_effect_json,'$.directScriptRevision.sha256','wrong') WHERE id='history-0-operation'")],
  ['missing original commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE operation_id='history-0-operation' AND event_type='TOOL_COMPLETED'")],
  ['foreign native cwd',f=>f.editRevision(o=>{const e=JSON.parse(o.observed_effect_json);e.codexExecutionCwd=path.dirname(f.root);o.observed_effect_json=JSON.stringify(e);})],
  ['unresolved new operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-revision-command'")],
  ['failed new operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='FAILED' WHERE id='history-0-revision-command'")],
  ['missing original CLI output',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-call'&&r.payload.type==='function_call_output'),1))],
  ['new call before patch acknowledgement',f=>f.editRollout(0,rs=>{const r=rs.find(r=>r.payload.call_id==='history-0-revision-call'&&r.payload.type==='function_call');rs.splice(rs.indexOf(r),1);r.timestamp='2026-09-29T00:00:00.500Z';rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-update-call'),0,r);})],
  ['new native result nonzero',f=>f.editRollout(0,rs=>{const r=rs.find(r=>r.payload.call_id==='history-0-revision-call'&&r.payload.type==='function_call_output');r.payload.output=r.payload.output.replace('Exit code: 0','Exit code: 1');})],
  ['missing updated native effect',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-update-call'&&r.payload.type==='patch_apply_end'),1))],
])for(const ordinary of [false,true])test((ordinary?'ordinary ':'')+'script revision history refuses '+name,()=>{
  const f=scriptRevisionHistoryFixture(ordinary?()=>ordinaryNativeCompletionFixture():undefined);edit(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,edit,reason]of [
  ['original snapshot not matching committed add',f=>f.update(f.dbPath,"UPDATE mission_operations SET expected_effect_json=json_set(expected_effect_json,'$.directScriptRevision.sha256','ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff') WHERE id='history-0-operation'"),/ordinary script prior bytes/],
  ['original snapshot length not matching committed add',f=>f.update(f.dbPath,"UPDATE mission_operations SET expected_effect_json=json_set(expected_effect_json,'$.directScriptRevision.bytes',999) WHERE id='history-0-operation'"),/ordinary script prior bytes/],
  ['original executor cwd absent',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_remove(observed_effect_json,'$.codexExecutionCwd') WHERE id='history-0-operation'"),/ordinary script prior bytes/],
  ['original executor cwd foreign',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexExecutionCwd','F:/elsewhere') WHERE id='history-0-operation'"),/ordinary script prior bytes/],
  ['original approval observed',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.approvalRequestObserved',json('true')) WHERE id='history-0-operation'"),/native command completed history/],
  ['original status unknown',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['original native commit missing',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE operation_id='history-0-operation' AND event_type='TOOL_COMPLETED'")],
  ['original output absent',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-call'&&r.payload.type==='function_call_output'),1))],
  ['original call before add acknowledgement',f=>f.editRollout(0,rs=>{const r=rs.find(r=>r.payload.call_id==='history-0-call'&&r.payload.type==='function_call');rs.splice(rs.indexOf(r),1);r.timestamp='2026-09-29T00:00:00.308Z';rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-patch-call'&&r.payload.type==='custom_tool_call_output'),0,r);})],
  ['add CLI result absent',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-patch-call'&&r.payload.type==='custom_tool_call_output'),1))],
  ['updated current file differs',f=>fs.writeFileSync(f.patchFile,'unacknowledged bytes')],
  ['verifier missing',f=>f.update(f.dbPath,"DELETE FROM mission_attempts WHERE id='history-0-attempt-2'")],
  ['verdict missing',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE mission_id='history-0'")],
  ['candidate mismatch',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET criteria_json=json_set(criteria_json,'$.candidateFinalHash','wrong') WHERE mission_id='history-0'")],
  ['summary output mismatch',f=>f.editCompletionSummary(s=>{s.lastSuccessfulToolOutputHash='wrong';})],
  ['undrained initial dispatch',f=>f.editSuccessfulDispatch(h=>{h[3].evidence.streamDrained=false;})],
  ['verifier CLI missing',f=>f.editRollout(0,rs=>rs.pop())],
  ['verifier CLI aborted',f=>f.editRollout(0,rs=>{rs.at(-1).payload.type='turn_aborted';})],
])test('ordinary script completion refuses '+name,()=>{
  const f=scriptRevisionHistoryFixture(()=>ordinaryNativeCompletionFixture());edit(f);
  const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options),reason);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Exact native nonzero result shape exercised through the writer in
// native-script-revision.test.ts: FAILED/v3, four checkpoints, no completion
// timestamp, unchanged revision metadata. The later Provider failure remains.
function failedScriptRevisionHistoryFixture() {
  const f=scriptRevisionHistoryFixture(),d=new DatabaseSync(f.dbPath),id='history-0-revision-command',call='history-0-revision-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const op=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id),output=JSON.parse(op.output_json),observed=JSON.parse(op.observed_effect_json);
  output.status='failed';output.exitCode=1;observed.appServerStatus='failed';
  const raw=JSON.stringify(output),oh=hash(raw);
  d.prepare("UPDATE mission_operations SET status='FAILED',completed_at=NULL,output_json=?,output_hash=?,observed_effect_json=? WHERE id=?").run(raw,oh,JSON.stringify(observed),id);
  d.prepare("UPDATE tool_calls SET status='failed',exit_code=1 WHERE id=?").run(id+'-tool');
  d.prepare('UPDATE tool_outputs SET exit_code=1 WHERE id=?').run(id+'-output');
  d.prepare("UPDATE messages SET metadata_json=? WHERE id=?").run(JSON.stringify({status:'failed',exitCode:1}),id+'-TOOL_OUTPUT');
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  for(const c of cps.filter(c=>c.operation_id===id)){
    const s=JSON.parse(c.state_json);if(s.missionEvent==='NATIVE_COMMAND_RESULT_OBSERVED')s.status='FAILED';
    if(s.missionEvent==='NATIVE_COMMAND_RESULT_COMMITTED'){s.status='FAILED';s.outputHash=oh;c.event_type='MISSION_STATE_CHANGE';}
    c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);
    d.prepare('UPDATE mission_checkpoints SET event_type=?,state_json=?,state_hash=? WHERE id=?').run(c.event_type,c.state_json,c.state_hash,c.id);
  }
  // The fixture journal has no checkpoint payload hash, only its own hash chain.
  // No journal bytes or historical production state need rewriting here.
  d.close();
  f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id===call&&r.payload.type==='function_call_output').payload.output=rs.find(r=>r.payload.call_id===call&&r.payload.type==='function_call_output').payload.output.replace('Exit code: 0','Exit code: 1');});
  return f;
}
test('failed script revision history retains native failure without replay or promotion',()=>{
  const f=failedScriptRevisionHistoryFixture(),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(d.prepare("SELECT status FROM mission_operations WHERE id='history-0-revision-command'").get().status,'FAILED');
    assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
  }finally{d.close();}
});
for(const [name,edit]of [
  ['missing lineage',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);delete e.scriptRevisionLineage;o.expected_effect_json=JSON.stringify(e);})],
  ['missing snapshot',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);delete e.directScriptRevision;o.expected_effect_json=JSON.stringify(e);})],
  ['foreign predecessor',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.previousOperationId='history-1-operation';o.expected_effect_json=JSON.stringify(e);})],
  ['wrong native patch',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.patchOperationId='history-0-patch';o.expected_effect_json=JSON.stringify(e);})],
  ['extra metadata authority',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.directScriptRevision.approved=true;o.expected_effect_json=JSON.stringify(e);})],
  ['wrong snapshot bytes',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.directScriptRevision.bytes++;o.expected_effect_json=JSON.stringify(e);})],
  ['post-patch byte drift',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.directScriptRevision.sha256='f'.repeat(64);o.operation_key=o.operation_key.replace(/:script:.+$/,':script:'+e.directScriptRevision.sha256);o.expected_effect_json=JSON.stringify(e);})],
  ['extra lineage authority',f=>f.editRevision(o=>{const e=JSON.parse(o.expected_effect_json);e.scriptRevisionLineage.approved=true;o.expected_effect_json=JSON.stringify(e);})],
  ['original snapshot missing',f=>f.update(f.dbPath,"UPDATE mission_operations SET expected_effect_json=json_remove(expected_effect_json,'$.directScriptRevision') WHERE id='history-0-operation'")],
  ['original completion missing',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE operation_id='history-0-operation' AND event_type='TOOL_COMPLETED'")],
  ['native result unobserved',f=>f.editRevision(o=>{const e=JSON.parse(o.observed_effect_json);e.nativeCommandResultObserved=false;o.observed_effect_json=JSON.stringify(e);})],
  ['foreign native cwd',f=>f.editRevision(o=>{const e=JSON.parse(o.observed_effect_json);e.codexExecutionCwd=path.dirname(f.root);o.observed_effect_json=JSON.stringify(e);})],
  ['approval claimed',f=>f.editRevision(o=>{const e=JSON.parse(o.observed_effect_json);e.approvalRequestObserved=true;o.observed_effect_json=JSON.stringify(e);})],
  ['failure labelled completed',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='COMPLETED',completed_at=updated_at WHERE id='history-0-revision-command'")],
  ['failure labelled unknown',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-revision-command'")],
  ['invented dispatch time',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-revision-command'")],
  ['native failure commit missing',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE operation_id='history-0-revision-command' AND state_json LIKE '%NATIVE_COMMAND_RESULT_COMMITTED%'")],
  ['native commit changed fence',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=fencing_token+1 WHERE operation_id='history-0-revision-command' AND state_json LIKE '%NATIVE_COMMAND_RESULT_COMMITTED%'")],
  ['native result changed',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id==='history-0-revision-call'&&r.payload.type==='function_call_output').payload.output+='different';})],
  ['native zero exit',f=>f.editRollout(0,rs=>{const r=rs.find(r=>r.payload.call_id==='history-0-revision-call'&&r.payload.type==='function_call_output');r.payload.output=r.payload.output.replace('Exit code: 1','Exit code: 0');})],
  ['new call before patch acknowledgement',f=>f.editRollout(0,rs=>{const r=rs.find(r=>r.payload.call_id==='history-0-revision-call'&&r.payload.type==='function_call');rs.splice(rs.indexOf(r),1);r.timestamp='2026-09-29T00:00:00.500Z';rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-update-call'),0,r);})],
  ['original CLI result missing',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-call'&&r.payload.type==='function_call_output'),1))],
  ['patch result missing',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-update-call'&&r.payload.type==='custom_tool_call_output'),1))],
  ['Provider failure changed to success',f=>f.editRollout(0,rs=>delete rs.at(-1).payload.error)],
  ['unsettled dispatch',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE id='history-0-dispatch'")],
])test('failed script revision history refuses '+name,()=>{
  const f=failedScriptRevisionHistoryFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function completedPatchPolicyFixture() {
  const f=completedNativePatchFixture(),db=new DatabaseSync(f.dbPath),op='history-0-patch';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const lines=fs.readFileSync(f.journal,'utf8').trim().split('\n'),sequence=lines.length+1,previous=hash(lines.at(-1));
  const c=db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence DESC LIMIT 1').get(op);
  const outputHash=db.prepare('SELECT output_hash FROM mission_operations WHERE id=?').get(op).output_hash;
  const state={missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,
    strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:op,output_hash:outputHash,
    failure_signature:'fixture.txt:TOOL_EXECUTION_ERROR:PATCH',same_thread_required:true,semantic_decision_owner:'CODEX'};
  const raw=JSON.stringify(state),id=op+'-policy',createdAt='2026-09-29T00:00:00.010Z';
  db.prepare('INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,operation_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(id,sequence,c.mission_id,c.step_id,c.attempt_id,op,'MISSION_STATE_CHANGE',raw,hash(raw),createdAt,c.fencing_token);
  const payload=JSON.stringify({schemaVersion:1,sequence,previousRecordHash:previous});
  db.prepare('INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)')
    .run(sequence,id,payload,hash(payload),previous,createdAt,createdAt);lines.push(payload);db.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');return f;
}
test('completed patch policy retains exact passthrough annotation and committed effect',()=>{
  const f=completedPatchPolicyFixture(),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
test('completed patch result after ledger commit remains bound to its ended turn',()=>{
  const f=completedPatchPolicyFixture();f.editPatchRollout(rs=>{rs.find(r=>r.payload.type==='custom_tool_call_output').timestamp='2026-09-29T00:00:00.010Z';});
  const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
test('completed patch result after terminal still refuses',()=>{
  const f=completedPatchPolicyFixture();f.editPatchRollout(rs=>{rs.find(r=>r.payload.type==='custom_tool_call_output').timestamp='2026-09-29T00:00:00.015Z';});
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();
});
for(const [name,edit]of[
  ['wrong hash',s=>s.output_hash='wrong'],['replay strategy',s=>s.strategy_selected='RETRY_ORIGINAL_PATCH'],
  ['foreign operation',s=>s.operation_id='foreign'],['wrong signature',s=>s.failure_signature='fixture.txt:TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION'],
  ['wrong semantic owner',s=>s.semantic_decision_owner='SUPERVISOR'],['second attempt',s=>s.attempt_count=2],
])test('completed patch policy refuses '+name,()=>{
  const f=completedPatchPolicyFixture();f.editPatchCheckpoint(s=>{if(s.missionEvent==='MISSION_RECOVERY_POLICY_APPLIED')edit(s);});
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();
});
test('completed patch policy refuses post-terminal annotation',()=>{
  const f=completedPatchPolicyFixture();f.update(f.dbPath,"UPDATE mission_checkpoints SET created_at='2026-09-29T00:00:00.015Z' WHERE id='history-0-patch-policy'");
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();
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
  ["embedded NUL and Unicode","前缀\u0000后缀🙂\r\n尾行","前缀\u0000后缀🙂\n尾行"],
  ["leading and repeated NUL","\u0000a\u0000\u0000b\u0000","\u0000a\u0000\u0000b\u0000"],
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
  ["NUL-hidden output suffix","safe","safe",f=>{
    const db=new DatabaseSync(f.dbPath);db.prepare("UPDATE tool_outputs SET content=? WHERE id='history-1-output'").run("safe\u0000forged");db.close();
  }],
  ["invalid UTF-8 output","\ufffd","\ufffd",f=>f.update(f.dbPath,"UPDATE tool_outputs SET content=CAST(X'ff' AS TEXT) WHERE id='history-1-output'")],
  ["invalid UTF-8 message","\ufffd","\ufffd",f=>f.update(f.dbPath,"UPDATE messages SET content=CAST(X'ff' AS TEXT) WHERE id='history-1-tool-message-1'")],
  ["non-TEXT output","safe","safe",f=>f.update(f.dbPath,"UPDATE tool_outputs SET content=X'73616665' WHERE id='history-1-output'")],
  ["non-TEXT message","safe","safe",f=>f.update(f.dbPath,"UPDATE messages SET content=X'73616665' WHERE id='history-1-tool-message-1'")],
])test("shell display projection refuses "+name,async()=>{
  const f=displayProjectionFixture(raw,display);mutate(f);
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});

test("shell display projection refuses NUL-hidden native message suffix",async()=>{
  const f=nativeCommandHistoryFixture(),db=new DatabaseSync(f.dbPath);
  const id='history-0-native-msg-1',original=db.prepare('SELECT content FROM messages WHERE id=?').get(id).content;
  db.prepare('UPDATE messages SET content=? WHERE id=?').run(original+'\u0000forged',id);db.close();
  await assert.rejects(reconcileUnusedRuntime(f.options),/native command UI message binding/);f.unchanged();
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

// The first turn really completed its builtin plan; a later failed handoff must
// not change that plan's result or require the historical failed-plan error.
function successfulNativePlanFixture(checkpointLag=false) {
  const f=retainedUnknownHandoffFixture(),db=new DatabaseSync(f.dbPath),id='history-0',at='2026-09-29T00:00:00.000Z';
  const op=id+'-success-plan',call=op+'-call',hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const input=JSON.stringify({plan:[{status:'in_progress',step:'Offline fixture'}]}),ih=hash(input);
  const output=JSON.stringify({callId:call,type:'function_call_output',output:'Plan updated',status:null});
  const time=delta=>new Date(Date.parse(at)+delta).toISOString();
  const created=checkpointLag?time(-4):at,dispatched=checkpointLag?time(-3):at,completed=checkpointLag?time(-1):at;
  if(checkpointLag){
    db.prepare('UPDATE mission_attempts SET started_at=? WHERE id=?').run(created,id+'-attempt');
    db.prepare('UPDATE mission_checkpoints SET created_at=? WHERE id=?').run(created,id+'-checkpoint');
    const c=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id).find(c=>JSON.parse(c.state_json).missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED');
    const s=JSON.parse(c.state_json);s.lastMeaningfulProgressAt=created;s.progressAgeMs+=4;
    const raw=JSON.stringify(s);db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
  }
  const put=(table,row)=>db.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  put('mission_operations',{id:op,mission_id:id,step_id:id+'-step',attempt_id:id+'-attempt',operation_key:id+'-step:update_plan:'+ih,
    tool_name:'update_plan',canonical_input_hash:ih,safety_class:'READ_ONLY',status:'COMPLETED',input_json:input,output_json:output,
    output_hash:hash(output),expected_effect_json:JSON.stringify({relayCallId:call}),observed_effect_json:'null',
    dispatch_started_at:dispatched,completed_at:completed,created_at:created,updated_at:completed,version:4});
  const states=[['TOOL_DECISION',{operationId:op,operationKey:id+'-step:update_plan:'+ih,missionEvent:'TOOL_PREPARED',toolName:'update_plan',safetyClass:'READ_ONLY',canonicalInputHash:ih}],
    ['MODEL_CONTINUATION',{operationId:op,status:'DISPATCHING',missionEvent:'TOOL_DISPATCH_STARTED',outputHash:null}],
    ['TOOL_DISPATCHED',{operationId:op,status:'DISPATCHED',missionEvent:'TOOL_DISPATCHED',outputHash:null}],
    ['TOOL_COMPLETED',{operationId:op,status:'COMPLETED',missionEvent:'TOOL_COMPLETED',outputHash:hash(output),toolResultCommitted:true,authoritative:true}]];
  const extra=states.map(([event_type,state],i)=>({id:op+'-cp-'+i,mission_id:id,step_id:id+'-step',attempt_id:id+'-attempt',operation_id:op,
    event_type,state_json:JSON.stringify(state),state_hash:hash(JSON.stringify(state)),created_at:checkpointLag?time([-4,-2,-1,0][i]):at,fencing_token:0}));
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all(),index=cps.findIndex(c=>c.id==='barrier-checkpoint');
  assert(index>0);cps.splice(index,0,...extra);db.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');
  const lines=[];let previous=null;
  for(const [i,cp]of cps.entries()){
    cp.sequence=i+1;put('mission_checkpoints',cp);
    const payload=JSON.stringify({schemaVersion:1,sequence:cp.sequence,timestamp:cp.created_at,missionId:cp.mission_id,stepId:cp.step_id,
      attemptId:cp.attempt_id,operationId:cp.operation_id,eventType:cp.event_type,payloadHash:cp.state_hash,
      previousRecordHash:previous,redactedMetadata:{fencingToken:cp.fencing_token}});
    put('mission_journal_outbox',{sequence:cp.sequence,checkpoint_id:cp.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:cp.created_at,flushed_at:cp.created_at});
    lines.push(payload);previous=hash(payload);
  }
  db.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{
    const firstCall=rs.findIndex(r=>r.payload.type==='function_call');
    if(checkpointLag)for(const r of rs.slice(0,firstCall))r.timestamp=created;
    rs.splice(firstCall,0,
      {timestamp:created,type:'response_item',payload:{type:'function_call',name:'update_plan',arguments:input,call_id:call,internal_chat_message_metadata_passthrough:{turn_id:id+'-turn'}}},
      {timestamp:completed,type:'response_item',payload:{type:'function_call_output',output:'Plan updated',call_id:call,internal_chat_message_metadata_passthrough:{turn_id:id+'-turn'}}});
  });
  f.planId=op;f.planCall=call;return f;
}

// Same Responses writer/checkpoints as update_plan, but a get_goal query has
// no plan side effect or App Server UI item. Mutate only disposable fixtures.
function nativeGoalFixture(lag=false) {
  const f=successfulNativePlanFixture(lag),db=new DatabaseSync(f.dbPath);
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const input='{}',ih=hash(input),key='history-0-step:get_goal:'+ih;
  const output=JSON.stringify({callId:f.planCall,type:'function_call_output',
    output:JSON.stringify({goal:null,remainingTokens:null,completionBudgetReport:null}),status:null});
  db.prepare('UPDATE mission_operations SET tool_name=?,operation_key=?,canonical_input_hash=?,input_json=?,output_json=?,output_hash=? WHERE id=?')
    .run('get_goal',key,ih,input,output,hash(output),f.planId);
  for(const cp of db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=?').all(f.planId)) {
    const state=JSON.parse(cp.state_json);
    if(state.missionEvent==='TOOL_PREPARED')Object.assign(state,{toolName:'get_goal',operationKey:key,canonicalInputHash:ih});
    if(state.missionEvent==='TOOL_COMPLETED')state.outputHash=hash(output);
    const raw=JSON.stringify(state);db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),cp.id);
  }
  const lines=[];let previous=null;
  for(const cp of db.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all()) {
    const outbox=db.prepare('SELECT * FROM mission_journal_outbox WHERE sequence=?').get(cp.sequence);
    const payload=JSON.parse(outbox.payload);Object.assign(payload,{payloadHash:cp.state_hash,previousRecordHash:previous});
    const raw=JSON.stringify(payload);db.prepare('UPDATE mission_journal_outbox SET payload=?,payload_hash=?,previous_record_hash=? WHERE sequence=?')
      .run(raw,hash(raw),previous,cp.sequence);lines.push(raw);previous=hash(raw);
  }
  db.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{for(const r of rs.filter(r=>r.payload.call_id===f.planCall)) {
    if(r.payload.type==='function_call')Object.assign(r.payload,{name:'get_goal',arguments:input});
    else r.payload.output=JSON.parse(output).output;
  }});return f;
}
for(const lag of [false,true])test('native goal query preserves exact ended history '+(lag?'with checkpoint lag':'without UI card'),async()=>{
  const f=nativeGoalFixture(lag),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);
  assert.equal(result.businessOperationsReplayed,0);assert.equal(result.retainedUnknownOperations.length,2);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,sql]of[
  ['prepared status',"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-success-plan'"],
  ['unknown status',"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-success-plan'"],
  ['wrong version',"UPDATE mission_operations SET version=5 WHERE id='history-0-success-plan'"],
  ['side effect classification',"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id='history-0-success-plan'"],
  ['observed effect',"UPDATE mission_operations SET observed_effect_json='{}' WHERE id='history-0-success-plan'"],
  ['input drift',"UPDATE mission_operations SET input_json='{\"status\":\"complete\"}' WHERE id='history-0-success-plan'"],
  ['missing result',"UPDATE mission_operations SET output_json='null',output_hash=NULL WHERE id='history-0-success-plan'"],
  ['missing completion',"UPDATE mission_operations SET completed_at=NULL WHERE id='history-0-success-plan'"],
  ['checkpoint fence',"UPDATE mission_checkpoints SET fencing_token=4 WHERE id='history-0-success-plan-cp-3'"],
  ['checkpoint result hash',"UPDATE mission_checkpoints SET state_hash='incorrect' WHERE id='history-0-success-plan-cp-3'"],
  ['goal mutation tool',"UPDATE mission_operations SET tool_name='update_goal' WHERE id='history-0-success-plan'"],
  ['nonempty goal store',""],
])test('native goal query refuses '+name,async()=>{
  const f=nativeGoalFixture(true);
  if(sql)f.update(f.dbPath,sql);else f.update(path.join(f.options.codexHome,'goals_1.sqlite'),"INSERT INTO thread_goals VALUES ('not-empty')");
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});
for(const [name,edit]of[
  ['missing CLI output',rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-success-plan-call'),1)],
  ['duplicate CLI call',rs=>{const i=rs.findIndex(r=>r.payload.call_id==='history-0-success-plan-call');rs.splice(i,0,structuredClone(rs[i]));}],
  ['different CLI result',rs=>{rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-success-plan-call').payload.output='{}';}],
  ['wrong CLI namespace',rs=>{rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id==='history-0-success-plan-call').payload.namespace='external';}],
  ['wrong CLI result namespace',rs=>{rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-success-plan-call').payload.namespace='external';}],
  ['wrong CLI turn',rs=>{rs.find(r=>r.payload.call_id==='history-0-success-plan-call').payload.internal_chat_message_metadata_passthrough.turn_id='other';}],
])test('native goal query refuses '+name,async()=>{
  const f=nativeGoalFixture(true);f.editRollout(0,edit);
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});

test('successful native plan followed by unknown failed handoff preserves both kinds of history',async()=>{
  const f=successfulNativePlanFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);assert.equal(result.retainedUnknownOperations.length,2);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    const op=db.prepare('SELECT * FROM mission_operations WHERE id=?').get(f.planId);assert.equal(op.status,'COMPLETED');assert.equal(op.safety_class,'READ_ONLY');
    assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE name='update_plan'").get().n,0);
    assert.equal(db.prepare("SELECT count(*) n FROM mission_operations WHERE status='PREPARED'").get().n,2);
  }finally{db.close();}
});

function delayedNativePlanIngestionFixture() {
  const f=successfulNativePlanFixture();
  f.update(f.dbPath,"UPDATE mission_attempts SET started_at='2026-09-28T23:59:59.997Z' WHERE id='history-0-attempt'");
  f.editRollout(0,rs=>{
    const start=rs.findIndex(r=>r.payload.call_id===f.planCall);
    for(const r of rs.slice(0,start))r.timestamp='2026-09-28T23:59:59.997Z';
    rs[start].timestamp='2026-09-28T23:59:59.998Z';rs[start+1].timestamp='2026-09-28T23:59:59.999Z';
  });return f;
}
test('successful native plan accepts CLI production before ledger ingestion without rewriting either',async()=>{
  const f=delayedNativePlanIngestionFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,edit]of [
  ['CLI production before attempt',rs=>{for(const r of rs.slice(0,7))r.timestamp='2026-09-28T23:59:59.996Z';}],
  ['CLI production after durable completion',rs=>{rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id==='history-0-success-plan-call').timestamp='2026-09-29T00:00:00.001Z';}],
])test('successful native plan rejects '+name,async()=>{
  const f=delayedNativePlanIngestionFixture();f.editRollout(0,edit);
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});

test('successful native plan accepts separately clocked completion checkpoint without changing history',async()=>{
  const f=successfulNativePlanFixture(true),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,sql]of [
  ['completion checkpoint before result',"UPDATE mission_checkpoints SET created_at='2026-09-28T23:59:59.998Z' WHERE id='history-0-success-plan-cp-3'"],
  ['completion checkpoint after turn terminal',"UPDATE mission_checkpoints SET created_at='2026-09-29T00:00:00.001Z' WHERE id='history-0-success-plan-cp-3'"],
  ['dispatched checkpoint after completion',"UPDATE mission_checkpoints SET created_at='2026-09-29T00:00:00.000Z' WHERE id='history-0-success-plan-cp-2'"],
  ['checkpoint fence drift',"UPDATE mission_checkpoints SET fencing_token=3 WHERE id='history-0-success-plan-cp-3'"],
])test('successful native plan rejects '+name,async()=>{
  const f=successfulNativePlanFixture(true);f.update(f.dbPath,sql);
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
});

for(const [name,mutate]of [
  ['active Mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
  ['failed first attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='FAILED_RECOVERABLE' WHERE id='history-0-attempt'")],
  ['missing barrier',f=>f.update(f.dbPath,'DELETE FROM turn_barrier_snapshots')],
  ['legacy prepared plan',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED',version=1,safety_class='NON_IDEMPOTENT_SIDE_EFFECT',output_json='null',output_hash=NULL,dispatch_started_at=NULL,completed_at=NULL WHERE id='history-0-success-plan'")],
  ['external effect',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json='{}' WHERE id='history-0-success-plan'")],
  ['side effect safety',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id='history-0-success-plan'")],
  ['wrong version',f=>f.update(f.dbPath,"UPDATE mission_operations SET version=3 WHERE id='history-0-success-plan'")],
  ['missing output',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='null' WHERE id='history-0-success-plan'")],
  ['missing checkpoint',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-success-plan-cp-3'")],
  ['wrong checkpoint attempt',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET attempt_id='history-0-handoff' WHERE operation_id='history-0-success-plan'")],
  ['missing CLI result',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'&&r.payload.call_id===f.planCall),1))],
  ['wrong CLI output',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id===f.planCall).payload.output='Plan updated\n';})],
  ['wrong CLI turn',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id===f.planCall).payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn-2';})],
  ['wrong CLI namespace',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id===f.planCall).payload.namespace='other';})],
  ['wrong CLI arguments',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id===f.planCall).payload.arguments='{}';})],
  ['first terminal error',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='task_complete').payload.error={message:'failed'};})],
  ['second terminal false success',f=>f.editRollout(0,rs=>{rs.at(-1).payload.type='task_complete';})],
])test('successful native plan refuses '+name,async()=>{
  const f=successfulNativePlanFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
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

function failedMultiturnFixture(kind = "verdict", nativePatch = false) {
  const f=nativePatch?completedNativePatchFixture():settledToolFixture(),db=new DatabaseSync(f.dbPath),id="history-0";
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
  if(nativePatch) {
    db.prepare("UPDATE mission_attempts SET status='SUCCEEDED',failure_class=NULL,failure_code=NULL,failure_summary=NULL WHERE id=?").run(id+'-attempt');
    const d=db.prepare("SELECT * FROM dispatch_attempts WHERE id=?").get(id+'-dispatch'),h=JSON.parse(d.transition_history_json);
    h[3]={...h[3],at:at(1.1),evidence:{exitCode:0,streamDrained:true,finalMessageSha256:hash('fixture terminal')}};
    h[4]={...h[4],at:at(1.2),evidence:{sqliteCommitted:true,streamDrained:true}};
    db.prepare("UPDATE dispatch_attempts SET transition_history_json=?,evidence_json=?,updated_at=? WHERE id=?")
      .run(JSON.stringify(h),JSON.stringify(h[4].evidence),h[4].at,d.id);
  }
  const records=fs.readFileSync(f.rollouts[0],"utf8").trim().split("\n").map(JSON.parse);
  const settingsIndex=records.findIndex(r=>r.payload.type==="thread_settings_applied");
  if(settingsIndex>=0)records.splice(settingsIndex);
  if(nativePatch)delete records.at(-1).payload.error;
  records.at(-1).timestamp=at(1);
  const checkpoints=[];let previous=id+"-attempt";
  const closeFailure=kind==='close';
  const closeSummary='App Server shutdown unconfirmed: App Server normal close is unconfirmed: stdinEnd=settled exit=0 stdoutRead=pending stderrRead=pending terminalError=false';
  const refusedSummary='App Server execution authority has an active or unconfirmed operation';
  if(closeFailure)checkpoints.push({at:at(2),event:'MODEL_CONTINUATION',attempt:id+'-attempt',
    state:{missionEvent:'MODEL_FINAL_CANDIDATE',text:'fixture terminal',hash:hash('fixture terminal')}});
  for(let i=1;i<shape.length;i++) {
    const attempt=id+"-attempt-"+i,turn=id+"-turn-"+i,start=at(i*3),finished=at(i*3+2);
    const failed=kind!=="verdict" && i>=shape.length-2;
    const error={message:"stream disconnected before completion: offline fixture",codex_error_info:"other"};
    db.prepare(`INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,
      codex_turn_id,started_at,ended_at,recovery_from_attempt_id,failure_class,failure_code,failure_summary)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(attempt,id,id+"-step",i+1,failed?"FAILED_RECOVERABLE":"SUCCEEDED",
      shape[i],id+"-thread",turn,start,finished,previous,failed?"TRANSPORT_DISCONNECT":null,
      failed?"transport_disconnect":null,failed?"App Server turn did not complete safely (failed): "+JSON.stringify({message:error.message,codexErrorInfo:"other",additionalDetails:null}):null);
    if(closeFailure) {
      db.prepare("UPDATE mission_attempts SET failure_class='CODEX_CHILD_CRASH',failure_code='codex_child_crash',failure_summary=?,codex_turn_id=?,request_id=? WHERE id=?")
        .run(i===1?closeSummary:refusedSummary,i===1?turn:null,i===1?'app-server-approval:verifier':null,attempt);
      if(i===1)checkpoints.push(
        {at:start,event:'MODEL_REQUEST_CREATED',attempt,state:{missionEvent:'MISSION_MODEL_VERIFIER_TURN_STARTED',protocolAttempt:1,codexThreadId:id+'-thread',codexTurnId:turn}},
        {at:at(i*3+1.5),event:'MODEL_REQUEST_CREATED',attempt,state:{missionEvent:'MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED',protocolAttempt:1,exitCode:1,cancelled:false}});
      checkpoints.push({at:at(i*3+1.8),event:'MISSION_STATE_CHANGE',attempt,state:{missionEvent:'ERROR_REPORT_GENERATED',ERROR_REPORT:{mission_id:id,
        last_state:'VERIFYING',retry_count:i-1,error_message:i===1?closeSummary:refusedSummary}}});
    }
    if(!closeFailure || i===1)records.push({timestamp:start,type:"event_msg",payload:{type:"thread_settings_applied"}},
      {timestamp:start,type:"event_msg",payload:{type:"task_started",turn_id:turn}},
      {timestamp:start,type:"turn_context",payload:{turn_id:turn}},
      {timestamp:at(i*3+1),type:"event_msg",payload:{type:"task_complete",turn_id:turn,...(failed&&!closeFailure?{error}:{})}});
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
    failureDomain:closeFailure?'CODEX_CHILD_CRASH':"TRANSPORT_DISCONNECT",completedOperations:closeFailure?db.prepare("SELECT id FROM mission_operations WHERE mission_id=? AND status='COMPLETED'").all(id).map(o=>o.id):[],retryableOperations:[],verifyRequiredOperations:[],unknownOperations:[]}});
  if(kind==="verdict")checkpoints.push({at:end,event:"VERIFY_RESULT",state:{missionEvent:"MISSION_MODEL_ROUTE_OUTCOME",finalCorrect:false,published:false}});
  checkpoints.push({at:end,event:"MISSION_STATE_CHANGE",state:{from:"VERIFYING",to:"FAILED_TERMINAL"}});
  const journal=fs.readFileSync(f.journal,"utf8").trim().split("\n");
  for(const cp of checkpoints) {
    const seq=journal.length+1,cid=id+"-checkpoint-"+seq,rawState=JSON.stringify(cp.state);
    const prev=hash(journal.at(-1)),raw=JSON.stringify({schemaVersion:1,sequence:seq,previousRecordHash:prev});
    db.prepare(`INSERT INTO mission_checkpoints(id,sequence,mission_id,event_type,state_json,state_hash,created_at,fencing_token,step_id,attempt_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(cid,seq,id,cp.event,rawState,hash(rawState),cp.at,0,cp.attempt?id+'-step':null,cp.attempt??null);
    db.prepare(`INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at)
      VALUES(?,?,?,?,?,?,?)`).run(seq,cid,raw,hash(raw),prev,cp.at,cp.at);journal.push(raw);
  }
  db.close();fs.writeFileSync(f.journal,journal.join("\n")+"\n");
  if(closeFailure) {
    f.update(f.dbPath,"UPDATE mission_attempts SET request_id='app-server-approval:initial' WHERE id='history-0-attempt'; UPDATE mission_steps SET current_attempt_id='history-0-attempt-2' WHERE id='history-0-step'");
    // Match insertCheckpoint: its timestamp/sequence also update the Mission.
    f.update(f.dbPath,"UPDATE missions SET updated_at=(SELECT created_at FROM mission_checkpoints WHERE mission_id='history-0' ORDER BY sequence DESC LIMIT 1),last_checkpoint_seq=(SELECT max(sequence) FROM mission_checkpoints WHERE mission_id='history-0') WHERE id='history-0'");
    records.find(r=>r.payload.type==='task_complete').payload.last_agent_message='fixture terminal';
    for(const r of records)if(r.type==='response_item' && ['function_call','function_call_output'].includes(r.payload.type))
      r.payload.internal_chat_message_metadata_passthrough={turn_id:id+'-turn'};
  }
  f.editCheckpoint=(event,edit)=>{
    const db=new DatabaseSync(f.dbPath);
    try{for(const c of db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id='history-0'").all()){
      const value=JSON.parse(c.state_json);if(value.missionEvent!==event)continue;
      edit(value);const raw=JSON.stringify(value);db.prepare("UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?").run(raw,hash(raw),c.id);
    }}finally{db.close();}
  };
  fs.writeFileSync(f.rollouts[0],records.map(JSON.stringify).join("\n")+"\n");return f;
}

function verifierTerminalTimestampFixture(delayMs=0) {
  const f=failedMultiturnFixture('close'),db=new DatabaseSync(f.dbPath);
  try {
    const cp=db.prepare("SELECT sequence,created_at FROM mission_checkpoints WHERE mission_id='history-0' ORDER BY sequence DESC LIMIT 1").get();
    const at=new Date(Date.parse(cp.created_at)+delayMs).toISOString();
    db.prepare('UPDATE mission_checkpoints SET created_at=? WHERE sequence=?').run(at,cp.sequence);
    db.prepare('UPDATE mission_journal_outbox SET created_at=?,flushed_at=? WHERE sequence=?').run(at,at,cp.sequence);
    db.prepare("UPDATE missions SET updated_at=? WHERE id='history-0'").run(at);
  } finally {db.close();}
  return f;
}
for(const delayMs of [0,1])test('verifier terminal timestamp binds atomic checkpoint with '+delayMs+'ms delay',()=>{
  const f=verifierTerminalTimestampFixture(delayMs),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=inspectUnusedStorage(f.options);assert.match(result.sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [label,sql]of [
  ['mission timestamp mismatch',"UPDATE missions SET updated_at='2026-09-29T00:00:10.000Z' WHERE id='history-0'"],
  ['mission sequence mismatch',"UPDATE missions SET last_checkpoint_seq=last_checkpoint_seq-1 WHERE id='history-0'"],
  ['checkpoint fence mismatch',"UPDATE mission_checkpoints SET fencing_token=1 WHERE mission_id='history-0' AND state_json LIKE '%FAILED_TERMINAL%'"],
  ['checkpoint attempt present',"UPDATE mission_checkpoints SET attempt_id='history-0-attempt' WHERE mission_id='history-0' AND state_json LIKE '%FAILED_TERMINAL%'"],
  ['checkpoint operation present',"UPDATE mission_checkpoints SET operation_id='history-0-operation' WHERE mission_id='history-0' AND state_json LIKE '%FAILED_TERMINAL%'"],
  ['completed after checkpoint',"UPDATE missions SET completed_at='2026-09-29T00:00:10.000Z' WHERE id='history-0'"],
])test('verifier terminal timestamp refuses '+label,()=>{
  const f=verifierTerminalTimestampFixture();f.update(f.dbPath,sql);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options),/failed mission terminal checkpoint/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

test('closed verifier refusal retains failed mission and only two CLI turns',async()=>{
  const f=failedMultiturnFixture('close'),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);
  assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
  assert.equal(db.prepare("SELECT codex_turn_id FROM mission_attempts WHERE id='history-0-attempt-2'").get().codex_turn_id,null);db.close();
});

test('closed verifier native patch retains completed effect without promoting failed mission',()=>{
  const f=failedMultiturnFixture('close',true),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  const result=inspectUnusedStorage(f.options);assert.match(result.sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
    assert.equal(db.prepare("SELECT count(*) n FROM mission_verification_results WHERE mission_id='history-0'").get().n,0);
  }finally{db.close();}
});
for(const [label,mutate]of [
  ['changed effect',f=>fs.writeFileSync(f.patchFile,'changed')],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ['verifier-owned patch',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-1'")],
  ['missing result hash',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash=NULL")],
  ['missing native result',f=>f.editPatchRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),1))],
  ['wrong tool namespace',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').payload.namespace='foreign')],
  ['wrong patch turn',f=>f.editPatchRollout(rs=>rs.find(r=>r.payload.type==='custom_tool_call').payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn-1')],
  ['restart dispatched',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='sent' WHERE id='history-0-attempt-2'")],
  ['unconfirmed first dispatch',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE id='history-0-dispatch'")],
])test('closed verifier native patch rejects '+label,()=>{
  const f=failedMultiturnFixture('close',true);mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options),/Abandoned runtime recovery refused/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function closedVerifierNativeFixture(partial=false) {
  const base=()=>{const f=completedNativeCommandFixture(true,()=>failedMultiturnFixture('close'));
    f.editFailedRollout=edit=>f.editRollout(0,edit);return f;};
  return partial?nativePartialEffectFixture('retained.txt','generic retained value',7,true,base):base();
}
function closedVerifierBarePathFixture(operand='.\\retained.txt',file='retained.txt') {
  const base=()=>{const f=completedNativeCommandFixture(true,()=>failedMultiturnFixture('close'));
    f.editFailedRollout=edit=>f.editRollout(0,edit);return f;};
  const f=nativePartialEffectFixture(file,'generic retained value',7,false,base);
  f.editSideOperation(f.failedSideId,s=>s.input.command=s.input.command.replace("'"+file+"'",operand));
  f.editSideOperation('history-0-operation',s=>s.input.command=s.input.command.replace("'"+file+"'",operand));
  return f;
}
for(const [operand,file]of [['.\\retained.txt','retained.txt'],['./retained.txt','retained.txt'],['中文.txt','中文.txt']])
test('retained bare partial path binds '+operand,async()=>{
  const f=closedVerifierBarePathFixture(operand,file),pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const operand of ['$env:TEMP','../retained.txt','retained.txt:stream','retained*.txt','retained.txt,other.txt','retained` .txt'])
test('retained bare partial path refuses '+operand,async()=>{
  const f=closedVerifierBarePathFixture(operand);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});
for(const partial of [false,true])test('closed verifier refusal retains native '+(partial?'failed write and readback':'command result'),async()=>{
  const f=closedVerifierNativeFixture(partial),pins=[f.dbPath,f.journal,...f.rollouts,...(partial?[f.partialFile]:[])],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate]of [
  ['changed partial file',f=>fs.writeFileSync(f.partialFile,'different')],
  ['missing raw result',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash=NULL WHERE id='history-0-partial-failure'")],
  ['unresolved native command',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-operation'")],
])test('closed verifier refusal rejects '+name,async()=>{
  const f=closedVerifierNativeFixture(true);mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

for(const [name,mutate] of [
  ['restart turn',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='sent' WHERE id='history-0-attempt-2'")],
  ['restart request',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id='sent' WHERE id='history-0-attempt-2'")],
  ['restart response',f=>f.update(f.dbPath,"UPDATE mission_attempts SET response_id='sent' WHERE id='history-0-attempt-2'")],
  ['restart trace',f=>f.update(f.dbPath,"UPDATE mission_attempts SET trace_id='sent' WHERE id='history-0-attempt-2'")],
  ['restart browser turn',f=>f.update(f.dbPath,"UPDATE mission_attempts SET browser_turn_id='sent' WHERE id='history-0-attempt-2'")],
  ['different close',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary=replace(failure_summary,'exit=0','exit=pending') WHERE id='history-0-attempt-1'")],
  ['different refusal',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='unknown' WHERE id='history-0-attempt-2'")],
  ['wrong verifier error code',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_code='unknown' WHERE id='history-0-attempt-1'")],
  ['missing request binding',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt-1'")],
  ['wrong current attempt',f=>f.update(f.dbPath,"UPDATE mission_steps SET current_attempt_id='history-0-attempt' WHERE id='history-0-step'")],
  ['mismatched report',f=>f.editCheckpoint('ERROR_REPORT_GENERATED',v=>v.ERROR_REPORT.error_message='wrong')],
  ['mismatched started turn',f=>f.editCheckpoint('MISSION_MODEL_VERIFIER_TURN_STARTED',v=>v.codexTurnId='wrong')],
  ['successful verifier receipt',f=>f.editCheckpoint('MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED',v=>v.exitCode=0)],
  ['cancelled verifier receipt',f=>f.editCheckpoint('MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED',v=>v.cancelled=true)],
  ['different completed set',f=>f.editCheckpoint('MISSION_RECOVERY_EXHAUSTED',v=>v.completedOperations=['unknown'])],
  ['unknown operation',f=>f.editCheckpoint('MISSION_RECOVERY_EXHAUSTED',v=>v.unknownOperations=['unknown'])],
  ['first final mismatch',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message='wrong')],
  ['missing verifier terminal',f=>f.editRollout(0,rs=>rs.pop())],
  ['verifier error',f=>f.editRollout(0,rs=>rs.at(-1).payload.error={message:'unknown'})],
  ['third CLI turn',f=>f.editRollout(0,rs=>rs.push({timestamp:rs.at(-1).timestamp,type:'event_msg',payload:{type:'task_started',turn_id:'sent'}}))],
  ['verifier tool',f=>f.editRollout(0,rs=>rs.splice(-1,0,{timestamp:rs.at(-1).timestamp,type:'response_item',payload:{type:'function_call',name:'shell_command',call_id:'new',arguments:'{}'}}))],
  ['verifier operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-1' WHERE mission_id='history-0'")],
])test(`closed verifier refusal rejects ${name}`,async()=>{
  const f=failedMultiturnFixture('close');mutate(f);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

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
  db.prepare("UPDATE missions SET completed_at=?,updated_at=? WHERE id=?").run(at(9),at(9.1),id);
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

// A completed repair chain can contain native command results in both work
// attempts. Keep the verifier tool-free and preserve all ledger/UI/CLI proofs.
function completedNativeCommandFixture(initial=false,base=()=>completedRepairFixture()) {
  const f=base(),d=new DatabaseSync(f.dbPath),id='history-0',op=id+'-operation',call=id+'-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const attempt=id+(initial?'-attempt':'-attempt-1'),turn=id+(initial?'-turn':'-turn-1'),time=initial?0.4:4;
  d.prepare('UPDATE mission_attempts SET request_id=? WHERE id=?').run('app-server-approval:native-fixture',attempt);
  const old=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(op),command='pwsh fixture',raw=JSON.parse(old.output_json).output;
  const observed={codexItemId:call,codexExecutionCommand:command,nativeCommandResultObserved:true,appServerStatus:'completed',approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:turn};
  d.prepare('UPDATE mission_operations SET attempt_id=?,created_at=?,updated_at=?,completed_at=?,dispatch_started_at=NULL,version=3,observed_effect_json=? WHERE id=?')
    .run(attempt,at(time),at(time),at(time),JSON.stringify(observed),op);
  d.prepare('UPDATE tool_calls SET started_at=?,completed_at=? WHERE conversation_id=?').run(at(time),at(time),id);
  d.prepare('UPDATE tool_outputs SET created_at=? WHERE conversation_id=?').run(at(time),id);
  for(const [i,type] of ['TOOL_CALL','TOOL_OUTPUT'].entries())d.prepare('UPDATE messages SET content=?,metadata_json=?,created_at=? WHERE conversation_id=? AND event_type=?')
    .run(i?raw.replace(/\r\n/g,'\n'):command,JSON.stringify(i?{status:'completed',exitCode:0}:{name:'shell_command',status:'in_progress'}),at(time),id,type);
  const states=[['TOOL_DECISION',{operationId:op,operationKey:old.operation_key,missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:'READ_ONLY',canonicalInputHash:old.canonical_input_hash}],
    ['MISSION_STATE_CHANGE',{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}],
    ['TOOL_DISPATCHED',{missionEvent:'NATIVE_COMMAND_RESULT_OBSERVED',operationId:op,codexItemId:call,status:'COMPLETED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
    ['TOOL_COMPLETED',{missionEvent:'NATIVE_COMMAND_RESULT_COMMITTED',operationId:op,status:'COMPLETED',outputHash:old.output_hash,toolResultCommitted:true,authoritative:true}]];
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  const extra=states.map(([event,state],i)=>{const text=JSON.stringify(state);return {id:op+'-native-cp-'+i,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_id:op,event_type:event,state_json:text,state_hash:hash(text),created_at:at(time),fencing_token:0};});
  cps.splice(cps.findIndex(c=>Date.parse(c.created_at)>Date.parse(at(time))),0,...extra);
  const remap=new Map(cps.filter(c=>c.sequence!==undefined).map(c=>[c.sequence,cps.indexOf(c)+1]));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  for(const [i,c]of cps.entries()){
    const s=JSON.parse(c.state_json);if(s.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED'){
      s.lastMeaningfulProgressSequence=remap.get(s.lastMeaningfulProgressSequence);c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);
    }
    c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  d.prepare("UPDATE missions SET last_checkpoint_seq=(SELECT MAX(sequence) FROM mission_checkpoints WHERE mission_id=?) WHERE id=? AND status='FAILED_TERMINAL'").run(id,id);
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{const items=rs.filter(r=>r.payload.call_id===call);for(const r of items){rs.splice(rs.indexOf(r),1);r.timestamp=at(time);r.payload.internal_chat_message_metadata_passthrough={turn_id:turn};}
    rs.splice(rs.findIndex(r=>r.payload.type==='task_complete'&&r.payload.turn_id===turn),0,...items);});
  return f;
}

// Native commands can finish before the initial App Server transport fails.
// A failed attempt is not a failed command, but neither permits replay.
function initialFailedNativeFixture(providerCode='codex_model_provider_failure',startCheckpointDelay=0) {
  const f=completedNativeCommandFixture(true,settledToolFixture),d=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const reason='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:'+providerCode;
  d.prepare('DELETE FROM mission_verification_results WHERE mission_id=?').run(id);
  d.prepare("DELETE FROM mission_attempts WHERE mission_id=? AND component='mission-verifier'").run(id);
  d.prepare("UPDATE missions SET status='WAITING_USER',current_step_id=?,completed_at=NULL WHERE id=?").run(id+'-step',id);
  d.prepare("UPDATE mission_steps SET status='WAITING_USER',current_attempt_id=? WHERE id=?").run(id+'-attempt',id+'-step');
  d.prepare("UPDATE mission_attempts SET status='FAILED_RECOVERABLE',started_at=?,ended_at=?,failure_class='WORKBENCH_PROCESS_LOST',failure_code='durable_work_turn_recovery_blocked',failure_summary=? WHERE id=?")
    .run(at(0),at(1.3),reason,id+'-attempt');
  const h=[
    {from:null,to:'PREPARED',at:at(.1),evidence:null},
    {from:'PREPARED',to:'DISPATCHING',at:at(.2),evidence:{sendAuthorized:true,transport:'exec_json',workflowRunId:id,physicalSendBoundary:true}},
    {from:'DISPATCHING',to:'ACKNOWLEDGED',at:at(.3),evidence:{threadStarted:true,observedThreadId:id+'-thread'}},
    {from:'ACKNOWLEDGED',to:'TERMINAL',at:at(1.1),evidence:{reason:'fixture transport failed',failed:true}},
    {from:'TERMINAL',to:'SETTLED',at:at(1.2),evidence:{failed:true,blindReplayAllowed:false}},
  ];
  d.prepare('UPDATE dispatch_attempts SET dispatch_key=?,version=6,transition_history_json=?,evidence_json=?,created_at=?,updated_at=? WHERE id=?')
    .run(id+':work-turn:1',JSON.stringify(h),JSON.stringify(h[4].evidence),h[0].at,h[4].at,id+'-dispatch');
  d.prepare('UPDATE sequenced_work_turns SET created_at=? WHERE id=?').run(at(.25),id+'-work-turn');
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all().filter(c=>c.id!==id+'-checkpoint');
  const entries=[
    ['start','MODEL_REQUEST_CREATED',id+'-step',id+'-attempt',startCheckpointDelay,{attemptId:id+'-attempt'}],
    ['end','MODEL_REQUEST_CREATED',id+'-step',null,1,{missionEvent:'MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',runId:'fixture-run',selectedModel:'offline',reasoningEffort:'low',latencyMs:800,tokenUsage:null,exitCode:1,cancelled:false}],
    ['wait','MISSION_STATE_CHANGE',null,null,1.4,{from:'RUNNING',to:'WAITING_USER'}],
    ['block','MODEL_CONTINUATION',id+'-step',id+'-attempt',1.5,{missionEvent:'DURABLE_WORK_TURN_RECOVERY_BLOCKED',reason,blindReplayAllowed:false,userDecisionRequired:true}],
  ];
  for(const [name,event,step,attempt,time,state] of entries){const text=JSON.stringify(state);cps.push({id:id+'-'+name,mission_id:id,step_id:step,attempt_id:attempt,operation_id:null,event_type:event,state_json:text,state_hash:hash(text),created_at:at(time),fencing_token:0});}
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  for(const [i,c] of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{rs.splice(rs.findIndex(r=>r.payload.type==='thread_settings_applied'));
    const t=rs.find(r=>r.payload.type==='task_complete');t.timestamp=at(.9);t.payload={type:'turn_aborted',turn_id:id+'-turn',reason:'interrupted'};});
  f.editInitialDispatch=edit=>{const db=new DatabaseSync(f.dbPath);try{const h=JSON.parse(db.prepare('SELECT transition_history_json FROM dispatch_attempts WHERE id=?').get(id+'-dispatch').transition_history_json);edit(h);
    db.prepare('UPDATE dispatch_attempts SET transition_history_json=?,evidence_json=? WHERE id=?').run(JSON.stringify(h),JSON.stringify(h.at(-1).evidence),id+'-dispatch');}finally{db.close();}};
  return f;
}
function initialProviderFailureFixture(providerCode='codex_model_provider_failure',message='fixture browser session unavailable',startCheckpointDelay=0){
  const f=initialFailedNativeFixture(providerCode,startCheckpointDelay),error={message:'stream disconnected before completion: '+message,codexErrorInfo:'other',additionalDetails:null};
  f.editInitialDispatch(h=>{h[3].evidence.reason='App Server turn did not complete safely (failed): '+JSON.stringify(error);});
  f.editRollout(0,rs=>{rs.at(-1).payload={type:'task_complete',turn_id:'history-0-turn',last_agent_message:null,error:{message:error.message,codex_error_info:'other'}};});
  return f;
}

function initialImportFailureFixture() {
  const f=approvedCommandHistoryFixture(),d=new DatabaseSync(f.dbPath),id='history-0',opId=id+'-operation';
  const editApproved=f.editRollout;f.editRollout=(_index,edit)=>editApproved(edit);
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const input=JSON.stringify({command:'python -c "import fixture_missing_module"'}),inputHash=hash(input);
  const raw="Traceback (most recent call last):\r\n  File \"<string>\", line 1, in <module>\r\nModuleNotFoundError: No module named 'fixture_missing_module'\r\n";
  const output=JSON.stringify({output:raw,status:'failed',exitCode:1}),outputHash=hash(output);
  const op=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(opId),obs=JSON.parse(op.observed_effect_json);
  obs.appServerStatus='failed';
  d.prepare("UPDATE mission_operations SET status='FAILED',completed_at=NULL,safety_class='NON_IDEMPOTENT_SIDE_EFFECT',input_json=?,canonical_input_hash=?,operation_key=?,output_json=?,output_hash=?,observed_effect_json=? WHERE id=?")
    .run(input,inputHash,op.step_id+':shell_command:'+inputHash,output,outputHash,JSON.stringify(obs),opId);
  d.prepare("UPDATE tool_calls SET status='failed',exit_code=1 WHERE codex_item_id LIKE ?").run('%:'+id+'-call');
  d.prepare('UPDATE tool_outputs SET content=?,exit_code=1 WHERE tool_call_id=(SELECT id FROM tool_calls WHERE codex_item_id LIKE ?)').run(raw.replace(/\r\n/g,'\n'),'%:'+id+'-call');
  d.prepare("UPDATE messages SET content=?,metadata_json=? WHERE item_id LIKE ? AND event_type='TOOL_OUTPUT'").run(raw.replace(/\r\n/g,'\n'),'{"status":"failed","exitCode":1}','%:'+id+'-call');
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  for(const c of cps.filter(c=>c.operation_id===opId)) {
    const s=JSON.parse(c.state_json);
    if(s.missionEvent==='TOOL_PREPARED'){s.operationKey=op.step_id+':shell_command:'+inputHash;s.canonicalInputHash=inputHash;s.safetyClass='NON_IDEMPOTENT_SIDE_EFFECT';}
    if(s.missionEvent==='NATIVE_COMMAND_RESULT_OBSERVED')s.status='FAILED';
    if(s.missionEvent==='NATIVE_COMMAND_RESULT_COMMITTED'){s.status='FAILED';s.outputHash=outputHash;c.event_type='MISSION_STATE_CHANGE';}
    c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);
  }
  const policy={missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:opId,output_hash:outputHash,failure_signature:'<unresolved-target>:TEST_IMPORT_ERROR:OTHER_MUTATION',same_thread_required:true,semantic_decision_owner:'CODEX'};
  cps.push({id:opId+'-import-policy',mission_id:id,step_id:op.step_id,attempt_id:op.attempt_id,operation_id:opId,event_type:'MISSION_STATE_CHANGE',state_json:JSON.stringify(policy),state_hash:hash(JSON.stringify(policy)),created_at:op.updated_at,fencing_token:0});
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  for(const[i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{for(const r of rs.filter(r=>r.payload.call_id===id+'-call')){if(r.payload.type==='function_call')r.payload.arguments=input;else r.payload.output='Exit code: 1\nWall time: 0.1 seconds\nOutput:\n'+raw;}});
  f.editImportPolicy=edit=>{const db=new DatabaseSync(f.dbPath);try{const c=db.prepare('SELECT * FROM mission_checkpoints WHERE id=?').get(opId+'-import-policy'),s=JSON.parse(c.state_json);edit(s);const text=JSON.stringify(s);db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(text,hash(text),c.id);}finally{db.close();}};
  return f;
}
test('initial import failure retains exact nonzero output and failed Mission',()=>{
  const f=initialImportFailureFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert(inspectUnusedStorage(f.options));pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
});
for(const[name,edit]of[
  ['wrong diagnostic',f=>f.editImportPolicy(s=>s.failure_signature='fixture:UNKNOWN:OTHER_MUTATION')],
  ['extra signature suffix',f=>f.editImportPolicy(s=>s.failure_signature+=':extra')],
  ['wrong strategy',f=>f.editImportPolicy(s=>s.failure_signature='fixture:TEST_IMPORT_ERROR:WHOLE_FILE_REWRITE')],
  ['missing commit',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET operation_id=NULL WHERE state_json LIKE '%NATIVE_COMMAND_RESULT_COMMITTED%'")],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['successful UI substituted',f=>f.update(f.dbPath,"UPDATE tool_calls SET exit_code=0 WHERE conversation_id='history-0'")],
  ['wrong raw output',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output='Exit code: 0\nWall time: 0.1 seconds\nOutput:\n';})],
  ['missing raw output',f=>f.editRollout(0,rs=>{rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1);})],
])test('initial import failure refuses '+name,()=>{const f=initialImportFailureFixture();edit(f);assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();});

function initialAuthFailureFixture(startCheckpointDelay=0){
  return initialProviderFailureFixture('chatgpt_authentication_required',
    'ChatGPT authentication is required: the Temporary Chat page is signed out',startCheckpointDelay);
}
function initialAuthPlanFixture(onlyPlan=false) {
  const f=initialAuthFailureFixture(),source=nativePlanFixture(false),d=new DatabaseSync(f.dbPath),s=new DatabaseSync(source.dbPath,{readOnly:true});
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const put=(table,row)=>d.prepare('INSERT INTO '+table+' ('+Object.keys(row).join()+') VALUES ('+Object.keys(row).map(()=>'?').join()+')').run(...Object.values(row));
  const plan=s.prepare("SELECT * FROM mission_operations WHERE id='history-0-plan'").get();
  plan.created_at=at(.5);plan.dispatch_started_at=at(.51);plan.updated_at=plan.completed_at=at(.6);put('mission_operations',plan);
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  const planCps=s.prepare("SELECT * FROM mission_checkpoints WHERE operation_id='history-0-plan' ORDER BY sequence").all();
  planCps.forEach((c,i)=>{c.created_at=at([.5,.51,.52,.6][i]);cps.push(c);});s.close();
  if(onlyPlan){
    d.exec("DELETE FROM tool_outputs WHERE conversation_id='history-0'; DELETE FROM tool_calls WHERE conversation_id='history-0'; DELETE FROM messages WHERE conversation_id='history-0' AND event_type IN ('TOOL_CALL','TOOL_OUTPUT'); DELETE FROM mission_operations WHERE id='history-0-operation'");
    for(let i=cps.length-1;i>=0;i--)if(cps[i].operation_id==='history-0-operation')cps.splice(i,1);
  }
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  for(const[i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  assert.equal(d.prepare('PRAGMA foreign_key_check').all().length,0);d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{
    if(onlyPlan)for(let i=rs.length-1;i>=0;i--)if(rs[i].payload.call_id==='history-0-call')rs.splice(i,1);
    const meta={turn_id:'history-0-turn'};
    rs.splice(-1,0,{timestamp:at(.53),type:'response_item',payload:{type:'function_call',name:'update_plan',call_id:'history-0-plan-call',arguments:plan.input_json,internal_chat_message_metadata_passthrough:meta}},
      {timestamp:at(.55),type:'response_item',payload:{type:'function_call_output',call_id:'history-0-plan-call',output:'Plan updated',internal_chat_message_metadata_passthrough:meta}});
    rs.sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));
  });
  f.editAuthPlan=edit=>f.editRollout(0,rs=>edit(rs,rs.find(r=>r.payload.call_id==='history-0-plan-call'&&r.payload.type==='function_call'),rs.find(r=>r.payload.call_id==='history-0-plan-call'&&r.payload.type==='function_call_output')));
  return f;
}
for(const onlyPlan of [false,true])test('initial auth plan retains completed plan '+(onlyPlan?'without command':'with command'),()=>{
  const f=initialAuthPlanFixture(onlyPlan),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert(inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
  assert.equal(d.prepare("SELECT status FROM mission_operations WHERE id='history-0-plan'").get().status,'COMPLETED');d.close();
});
for(const[name,edit]of[
  ['unbound dispatch terminal',f=>f.editInitialDispatch(h=>h[3].evidence.reason='fixture unrelated failure')],
  ['missing recovery block',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_json='{}' WHERE id='history-0-block'")],
  ['unknown attempt failure',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:unknown' WHERE id='history-0-attempt'")],
  ['legacy plan status',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED',version=1 WHERE id='history-0-plan'")],
  ['unknown plan effect',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-plan'")],
  ['result hash corruption',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash='wrong' WHERE id='history-0-plan'")],
  ['wrong raw terminal',f=>f.editAuthPlan(rs=>{rs.at(-1).payload.error.message='stream disconnected before completion: unrelated';})],
  ['success substituted',f=>f.editAuthPlan(rs=>{delete rs.at(-1).payload.error;})],
  ['missing terminal',f=>f.editAuthPlan(rs=>rs.pop())],
  ['missing plan result',f=>f.editAuthPlan((rs,c,r)=>rs.splice(rs.indexOf(r),1))],
  ['wrong plan result',f=>f.editAuthPlan((rs,c,r)=>r.payload.output='Plan updated incorrectly')],
  ['duplicate plan result',f=>f.editAuthPlan((rs,c,r)=>rs.splice(rs.indexOf(r),0,structuredClone(r)))],
  ['foreign plan call',f=>f.editAuthPlan((rs,c)=>c.payload.call_id='other')],
  ['foreign plan turn',f=>f.editAuthPlan((rs,c)=>c.payload.internal_chat_message_metadata_passthrough.turn_id='other')],
  ['plan after attempt end',f=>f.update(f.dbPath,"UPDATE mission_operations SET updated_at='2026-09-29T00:00:02.000Z' WHERE id='history-0-plan'")],
])test('initial auth plan refuses '+name,()=>{
  const f=initialAuthPlanFixture(true);edit(f);assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();
});
function initialAuthPatchFixture(withPlan=true) {
  const f=initialAuthPlanFixture(true),source=completedNativePatchFixture(),d=new DatabaseSync(f.dbPath),s=new DatabaseSync(source.dbPath,{readOnly:true});
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex'),opId='history-0-patch';
  f.patchFile=path.join(f.root,'created.txt');fs.writeFileSync(f.patchFile,fs.readFileSync(source.patchFile),{flag:'wx'});
  const convert=v=>Array.isArray(v)?v.map(convert):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k.split(source.root).join(f.root),convert(x)])):typeof v==='string'?/^\d{4}-\d{2}-\d{2}T.*Z$/.test(v)?new Date(Date.parse(v)+400).toISOString():v.split(source.root).join(f.root):v;
  const put=(table,row)=>d.prepare('INSERT INTO '+table+' ('+Object.keys(row).join()+') VALUES ('+Object.keys(row).map(()=>'?').join()+')').run(...Object.values(row));
  const op=convert(s.prepare('SELECT * FROM mission_operations WHERE id=?').get(opId));
  for(const key of ['output_json','observed_effect_json'])op[key]=JSON.stringify(convert(JSON.parse(s.prepare('SELECT * FROM mission_operations WHERE id=?').get(opId)[key])));
  op.output_hash=hash(op.output_json);put('mission_operations',op);
  for(const [table,where] of [['messages',"id IN ('history-0-patch-message','history-0-patch-output-message')"],['tool_calls',"id='history-0-patch-tool'"],['tool_outputs',"id='history-0-patch-output'"]]){
    for(const original of s.prepare('SELECT * FROM '+table+' WHERE '+where).all()){
      const r=convert(original);
      if(r.content===original.content && original.content===s.prepare('SELECT output_json FROM mission_operations WHERE id=?').get(opId).output_json)r.content=op.output_json;
      // Serialized JSON escapes Windows paths, so bind UI content to the new fixture output.
      if(table==='tool_outputs'||(table==='messages'&&r.event_type==='TOOL_OUTPUT'))r.content=op.output_json;
      put(table,r);
    }
  }
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  for(const original of s.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(opId)){
    const c=convert(original),state=JSON.parse(c.state_json);if(state.outputHash)state.outputHash=op.output_hash;
    c.state_json=JSON.stringify(state);c.state_hash=hash(c.state_json);cps.push(c);
  }s.close();
  if(!withPlan){d.exec("DELETE FROM mission_operations WHERE id='history-0-plan'");for(let i=cps.length-1;i>=0;i--)if(cps[i].operation_id==='history-0-plan')cps.splice(i,1);}
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  for(const[i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  assert.equal(d.prepare('PRAGMA foreign_key_check').all().length,0);d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  const events=fs.readFileSync(source.rollouts[0],'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.payload.call_id==='history-0-patch-call').map(convert);
  f.editRollout(0,rs=>{rs[0].payload.cwd=f.root;if(!withPlan)for(let i=rs.length-1;i>=0;i--)if(rs[i].payload.call_id==='history-0-plan-call')rs.splice(i,1);rs.push(...events);rs.sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));});
  f.editAuthPatch=edit=>f.editRollout(0,rs=>edit(rs,rs.find(r=>r.payload.type==='patch_apply_end'),rs.find(r=>r.payload.type==='custom_tool_call_output')));
  return f;
}
for(const withPlan of [true,false])test('initial auth patch retains completed exact effect '+(withPlan?'with plan':'without plan'),()=>{
  const f=initialAuthPatchFixture(withPlan),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  assert(inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
  assert.equal(d.prepare("SELECT status FROM mission_operations WHERE id='history-0-patch'").get().status,'COMPLETED');d.close();
});
for(const[name,edit]of[
  ['different file',f=>fs.writeFileSync(f.patchFile,'changed')],
  ['missing file',f=>fs.renameSync(f.patchFile,f.patchFile+'.retained')],
  ['unbound dispatch',f=>f.editInitialDispatch(h=>h[3].evidence.reason='unrelated')],
  ['missing recovery block',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_json='{}' WHERE id='history-0-block'")],
  ['unknown patch effect',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-patch'")],
  ['legacy patch status',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED',version=2 WHERE id='history-0-patch'")],
  ['wrong output hash',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash='wrong' WHERE id='history-0-patch'")],
  ['wrong raw terminal',f=>f.editAuthPatch(rs=>rs.at(-1).payload.error.message='unrelated')],
  ['success substituted',f=>f.editAuthPatch(rs=>delete rs.at(-1).payload.error)],
  ['missing native event',f=>f.editAuthPatch((rs,e)=>rs.splice(rs.indexOf(e),1))],
  ['wrong native call',f=>f.editAuthPatch((rs,e)=>e.payload.call_id='foreign')],
  ['wrong native turn',f=>f.editAuthPatch((rs,e)=>e.payload.turn_id='foreign')],
  ['native failed',f=>f.editAuthPatch((rs,e)=>e.payload.success=false)],
  ['wrong native effect',f=>f.editAuthPatch((rs,e)=>e.payload.changes[f.patchFile].content='other')],
  ['missing result',f=>f.editAuthPatch((rs,e,r)=>rs.splice(rs.indexOf(r),1))],
  ['duplicate result',f=>f.editAuthPatch((rs,e,r)=>rs.splice(rs.indexOf(r),0,structuredClone(r)))],
])test('initial auth patch refuses '+name,()=>{const f=initialAuthPatchFixture();edit(f);assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();});
function resumedProviderFailureFixture() {
  const f=initialProviderFailureFixture();
  f.update(f.dbPath,"UPDATE dispatch_attempts SET transport='exec_resume',version=5 WHERE id='history-0-dispatch'");
  f.editInitialDispatch(h=>h[1].evidence.transport='exec_resume');return f;
}

// Recorded deserialization failure, never an executable test command. The
// historical writer left PREPARED/v1 before any UI item or approval existed.
function preApprovalArgumentHistoryFixture() {
  const f=initialProviderFailureFixture('model_provider_error','App Server side-effect operation requires an exact Approval');
  const d=new DatabaseSync(f.dbPath),id='history-0',op=id+'-operation',call=id+'-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const input={command:'inert fixture; never execute',timeout_ms:'120000',sandbox_permissions:'require_escalated'};
  const canonical=JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a],[b])=>a.localeCompare(b))));
  const inputHash=hash(canonical),operationKey=id+'-step:shell_command:'+inputHash;
  d.prepare("UPDATE mission_operations SET status='PREPARED',version=1,safety_class='NON_IDEMPOTENT_SIDE_EFFECT',input_json=?,canonical_input_hash=?,operation_key=?,output_json='null',output_hash=NULL,observed_effect_json='null',dispatch_started_at=NULL,completed_at=NULL,updated_at=created_at WHERE id=?")
    .run(JSON.stringify(input),inputHash,operationKey,op);
  d.exec("DELETE FROM tool_outputs WHERE conversation_id='history-0'; DELETE FROM tool_calls WHERE conversation_id='history-0'; DELETE FROM messages WHERE conversation_id='history-0' AND event_type IN ('TOOL_CALL','TOOL_OUTPUT')");
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all().filter(c=>c.operation_id!==op || c.event_type==='TOOL_DECISION');
  const prepared=cps.find(c=>c.operation_id===op);
  prepared.state_json=JSON.stringify({operationId:op,operationKey,missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:'NON_IDEMPOTENT_SIDE_EFFECT',canonicalInputHash:inputHash});
  prepared.state_hash=hash(prepared.state_json);
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  for(const[i,c]of cps.entries()){
    c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);
  }
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.update(f.dbPath,"UPDATE dispatch_attempts SET transport='exec_resume',version=5 WHERE id='history-0-dispatch'");
  f.editInitialDispatch(h=>h[1].evidence.transport='exec_resume');
  f.editRollout(0,rs=>{for(const r of rs.filter(r=>r.payload.call_id===call)){
    r.timestamp='2026-09-29T00:00:00.450Z';
    if(r.payload.type==='function_call')r.payload.arguments=JSON.stringify(input);
    else r.payload.output='failed to parse function arguments: invalid type: string "120000", expected u64 at line 1 column 67';
  }});
  return f;
}
test('pre-approval argument history retains PREPARED without fabricating UI or results',()=>{
  const f=preApprovalArgumentHistoryFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=inspectUnusedStorage(f.options);
  assert.deepEqual(r.retainedPreApprovalFailures.map(v=>[v.operationId,v.ledgerStatus,v.replayAllowed]),[['history-0-operation','PREPARED',false]]);
  f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));assert.deepEqual(f.calls,[]);
});
test('pre-approval argument history binds old writer fence after lease generation advances',()=>{
  const f=preApprovalArgumentHistoryFixture();f.update(f.dbPath,"UPDATE missions SET fencing_token=1 WHERE id='history-0'");
  const before=fs.readFileSync(f.dbPath),r=inspectUnusedStorage(f.options);
  assert.equal(r.retainedPreApprovalFailures.length,1);assert(fs.readFileSync(f.dbPath).equals(before));f.unchanged();
});
for(const[name,mutate]of[
  ['advanced version',f=>f.update(f.dbPath,"UPDATE mission_operations SET version=2 WHERE id='history-0-operation'")],
  ['dispatch timestamp',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-operation'")],
  ['completion timestamp',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=created_at WHERE id='history-0-operation'")],
  ['observed execution',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json='{}' WHERE id='history-0-operation'")],
  ['stored result',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}' WHERE id='history-0-operation'")],
  ['updated preparation',f=>f.update(f.dbPath,"UPDATE mission_operations SET updated_at='2026-09-29T00:00:00.401Z' WHERE id='history-0-operation'")],
  ['missing preparation checkpoint',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET operation_id=NULL WHERE operation_id='history-0-operation'")],
  ['wrong preparation fence',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=99 WHERE operation_id='history-0-operation'")],
  ['changed start fence',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=1 WHERE id='history-0-start'")],
  ['changed terminal fence',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=1 WHERE id='history-0-end'")],
  ['unexpected UI call',f=>f.update(f.dbPath,"INSERT INTO tool_calls (id,conversation_id,message_id,codex_item_id,name,command,status,started_at) VALUES ('extra-call','history-0','history-0-message','turn:history-0-call','shell_command','inert','in_progress','2026-09-29T00:00:00.450Z')")],
  ['wrong preparation attempt',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET attempt_id='history-1-attempt' WHERE operation_id='history-0-operation'")],
  ['wrong terminal cause',f=>f.editInitialDispatch(h=>h[3].evidence.reason='unproven failure')],
  ['replay permission',f=>f.editInitialDispatch(h=>h[4].evidence.blindReplayAllowed=true)],
  ['active mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
  ['different arguments',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call').payload.arguments='{}')],
  ['different name',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call').payload.name='exec_command')],
  ['namespace',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call').payload.namespace='functions')],
  ['missing turn binding',f=>f.editRollout(0,rs=>delete rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough)],
  ['missing raw result',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['different raw timeout',f=>f.editRollout(0,rs=>{const p=rs.find(r=>r.payload.type==='function_call_output').payload;p.output=p.output.replace('120000','120001');})],
  ['different parser type',f=>f.editRollout(0,rs=>{const p=rs.find(r=>r.payload.type==='function_call_output').payload;p.output=p.output.replace('u64','u32');})],
  ['result forged as success',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call_output').payload.output='Process exited with code 0')],
  ['extra raw result',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.payload.type==='function_call_output');rs.splice(i,0,structuredClone(rs[i]));})],
  ['wrong result call id',f=>f.editRollout(0,rs=>rs.find(r=>r.payload.type==='function_call_output').payload.call_id='different')],
  ['command execution event',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.payload.type==='function_call_output');rs.splice(i,0,{timestamp:rs[i].timestamp,type:'event_msg',payload:{type:'exec_command_begin',call_id:'history-0-call'}});})],
  ['unclosed CLI',f=>f.editRollout(0,rs=>rs.pop())],
])test('pre-approval argument history refuses '+name,()=>{const f=preApprovalArgumentHistoryFixture();mutate(f);assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();});
test('resumed provider failure retains closed CLI and failed non-replayable Mission',()=>{
  const f=resumedProviderFailureFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  inspectUnusedStorage(f.options);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const[name,mutate]of[
  ['wrong version',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET version=6 WHERE id='history-0-dispatch'")],
  ['wrong transport proof',f=>f.editInitialDispatch(h=>h[1].evidence.transport='exec_json')],
  ['unknown transport proof',f=>f.editInitialDispatch(h=>h[1].evidence.transport='other')],
  ['missing physical boundary',f=>f.editInitialDispatch(h=>h[1].evidence.physicalSendBoundary=false)],
  ['replay permission',f=>f.editInitialDispatch(h=>h[4].evidence.blindReplayAllowed=true)],
  ['changed raw error',f=>f.editRollout(0,rs=>rs.at(-1).payload.error.message='different')],
])test('resumed provider failure refuses '+name,()=>{const f=resumedProviderFailureFixture();mutate(f);assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();});
for(const delay of [.001,.1])test('initial auth failure accepts ordered start checkpoint delay '+delay,async()=>{
 const f=initialAuthFailureFixture(delay),before=fs.readFileSync(f.dbPath);
 const r=await reconcileUnusedRuntime(f.options);assert.equal(r.businessOperationsReplayed,0);assert(fs.readFileSync(f.dbPath).equals(before));
});
for(const delay of [-.001,.101])test('initial auth failure refuses out-of-order start checkpoint '+delay,async()=>{
 const f=initialAuthFailureFixture(delay);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});
test('initial auth failure retains ended commands and WAITING_USER without replay',async()=>{
  const f=initialAuthFailureFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
  assert.equal(db.prepare("SELECT status FROM mission_operations WHERE id='history-0-operation'").get().status,'COMPLETED');db.close();
});
for(const[name,mutate]of[
 ['raw auth cause absent',f=>f.editInitialDispatch(h=>{h[3].evidence.reason='fixture transport failed';})],
 ['raw auth cause differs',f=>f.editInitialDispatch(h=>{h[3].evidence.reason=h[3].evidence.reason.replace('page is signed out','page timed out');})],
 ['CLI terminal absent',f=>f.editRollout(0,rs=>rs.pop())],
 ['CLI error absent',f=>f.editRollout(0,rs=>{rs.at(-1).payload.error=null;})],
 ['CLI error differs',f=>f.editRollout(0,rs=>{rs.at(-1).payload.error.message='different';})],
 ['replay allowed',f=>f.editInitialDispatch(h=>{h.at(-1).evidence.blindReplayAllowed=true;})],
 ['active mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
 ['pending command',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED',version=2,output_json='null',output_hash=NULL,completed_at=NULL WHERE id='history-0-operation'")],
])test('initial auth failure refuses '+name,async()=>{
 const f=initialAuthFailureFixture();mutate(f);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});
test('retained provider failure correlates task_complete error without claiming success',async()=>{
  const f=initialProviderFailureFixture(),before=fs.readFileSync(f.dbPath);const r=await reconcileUnusedRuntime(f.options);
  assert.equal(r.businessOperationsReplayed,0);assert(fs.readFileSync(f.dbPath).equals(before));
});
for(const[name,mutate]of [
 ['error missing',rs=>{rs.at(-1).payload.error=null;}],
 ['error differs',rs=>{rs.at(-1).payload.error.message='different';}],
 ['abort substituted',rs=>{rs.at(-1).payload={type:'turn_aborted',turn_id:'history-0-turn',reason:'interrupted'};}],
 ['success message fabricated',rs=>{rs.at(-1).payload.last_agent_message='success';}],
])test('retained provider failure refuses '+name,async()=>{const f=initialProviderFailureFixture();f.editRollout(0,mutate);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();});

test('initial failed native history retains a completed result without replay or ledger edits',async()=>{
  const f=initialFailedNativeFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate] of [
  ['missing request lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt'")],
  ['wrong failure class',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_class='TOOL_FAILURE' WHERE id='history-0-attempt'")],
  ['wrong current attempt',f=>f.update(f.dbPath,"UPDATE mission_steps SET current_attempt_id='history-1-attempt' WHERE id='history-0-step'")],
  ['wrong dispatch version',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET version=5 WHERE id='history-0-dispatch'")],
  ['replay permitted',f=>f.editInitialDispatch(h=>{h[4].evidence.blindReplayAllowed=true;})],
  ['missing physical boundary',f=>f.editInitialDispatch(h=>{h[1].evidence.physicalSendBoundary=false;})],
  ['foreign acknowledged thread',f=>f.editInitialDispatch(h=>{h[2].evidence.observedThreadId='other';})],
  ['missing adapter end',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_json='{}' WHERE id='history-0-end'")],
  ['missing recovery block',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_json='{}' WHERE id='history-0-block'")],
  ['completion after ended attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET ended_at='2026-09-29T00:00:00.300Z' WHERE id='history-0-attempt'")],
  ['CLI terminal absent',f=>f.editRollout(0,rs=>rs.pop())],
  ['CLI success substituted',f=>f.editRollout(0,rs=>{rs.at(-1).payload={type:'task_complete',turn_id:'history-0-turn'};})],
  ['CLI result corrupted',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output='Exit code: 0\nWall time: 0.1 seconds\nOutput:\nwrong';})],
  ['CLI foreign turn',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='other';})],
  ['CLI repeated call',f=>f.editRollout(0,rs=>{const n=rs.findIndex(r=>r.payload.type==='function_call');rs.splice(n,0,structuredClone(rs[n]));})],
  ['unresolved tool still refused',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED',version=2,output_json='null',output_hash=NULL,completed_at=NULL WHERE id='history-0-operation'")],
  ['active mission still refused',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
]) test('initial failed native history refuses '+name,async()=>{
  const f=initialFailedNativeFixture();mutate(f);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});

function abandonedInitialApprovalFixture() {
  const f=initialFailedNativeFixture(),d=new DatabaseSync(f.dbPath),id='history-0',op=id+'-pending',call=id+'-pending-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const canonical=v=>{const sort=x=>Array.isArray(x)?x.map(sort):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;return JSON.stringify(sort(v));};
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  const input=canonical({command:'fixture awaiting approval'}),command='fixture native pending command',step=id+'-step',attempt=id+'-attempt',thread=id+'-thread',turn=id+'-turn';
  put('mission_operations',{id:op,mission_id:id,step_id:step,attempt_id:attempt,operation_key:step+':shell_command:'+hash(input),tool_name:'shell_command',canonical_input_hash:hash(input),safety_class:'NON_IDEMPOTENT_SIDE_EFFECT',status:'PREPARED',input_json:input,output_json:'null',output_hash:null,
    expected_effect_json:JSON.stringify({relayCallId:call}),observed_effect_json:JSON.stringify({codexItemId:call,codexExecutionCommand:command}),created_at:at(.5),updated_at:at(.6),version:2});
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  const states=[['TOOL_DECISION',.5,{operationId:op,operationKey:step+':shell_command:'+hash(input),missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:'NON_IDEMPOTENT_SIDE_EFFECT',canonicalInputHash:hash(input)}],
    ['MISSION_STATE_CHANGE',.6,{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}]];
  for(const [i,[event,time,state]] of states.entries()){const text=JSON.stringify(state);cps.push({id:op+'-cp-'+i,mission_id:id,step_id:step,attempt_id:attempt,operation_id:op,event_type:event,state_json:text,state_hash:hash(text),created_at:at(time),fencing_token:0});}
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  for(const [i,c] of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  const method='item/commandExecution/requestApproval',params={threadId:thread,turnId:turn,itemId:call,command,cwd:f.root};
  const request=canonical({id:0,method,params}),response='{"decision":"cancel"}';
  const identity=hash(canonical({id:0,method,threadId:thread,attemptId:attempt,operationId:op,serverName:null,phase:'TOOL_EXECUTION'})),aid='approval-'+identity.slice(0,32);
  put('approval_requests',{id:aid,conversation_id:id,mission_id:id,step_id:step,attempt_id:attempt,operation_id:op,operation_sequence:1,predecessor_approval_id:null,request_identity_key:identity,server_request_id_json:'0',method,kind:'COMMAND',phase:'TOOL_EXECUTION',status:'RESOLVED',decision:'CANCELLED',response_state:'ABANDONED',app_server_thread_id:thread,app_server_turn_id:turn,app_server_item_id:call,request_json:request,request_hash:hash(request),operation_input_hash:hash(input),
    scope_json:canonical({type:'EXACT_REQUEST',command,cwd:f.root,grantRoot:null,permissions:null,approvalPhase:'TOOL_EXECUTION',mcpServerName:null,mcpToolDescription:null,elicitationMode:null,elicitationId:null,requestedSchemaHash:null}),policy_json:canonical({amendmentsApplied:false,sandboxExpansion:false,sessionCaching:false}),response_json:response,response_hash:hash(response),decision_reason:'app_server_session_terminated:TURN_FAILED:delivery_started=false',requested_at:at(.7),expires_at:at(900),decided_at:at(.95),response_sent_at:null,resolved_at:at(.95),updated_at:at(.95),version:2});
  const snapshot={approvalId:aid,conversationId:id,missionId:id,stepId:step,attemptId:attempt,operationId:op,requestIdentityKey:identity,operationSequence:1,predecessorApprovalId:null,kind:'COMMAND',phase:'TOOL_EXECUTION',method,requestHash:hash(request),responseHash:hash(response),status:'RESOLVED',decision:'CANCELLED',responseState:'ABANDONED',version:2};
  ['REQUESTED','DECISION_RECORDED','RESPONSE_ABANDONED','RESOLVED'].forEach((event_type,i)=>{const raw=canonical(i?snapshot:{...snapshot,responseHash:null,status:'REQUESTED',decision:'PENDING',responseState:'NONE',version:1});put('approval_events',{id:aid+':'+(i+1),approval_id:aid,conversation_id:id,sequence:i+1,event_type,snapshot_json:raw,snapshot_hash:hash(raw),created_at:at(i?.95:.7)});});
  put('messages',{id:op+'-message',conversation_id:id,seq:4,event_type:'TOOL_CALL',item_id:'fixture-run:'+call,role:'tool',content:command,metadata_json:'{"name":"shell_command","status":"in_progress"}',created_at:at(.65)});
  put('tool_calls',{id:op+'-ui',conversation_id:id,message_id:op+'-message',codex_item_id:'fixture-run:'+call,name:'shell_command',command,status:'in_progress',started_at:at(.65)});
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{rs.pop();rs.push({timestamp:at(.55),type:'response_item',payload:{type:'function_call',name:'shell_command',arguments:input,call_id:call,internal_chat_message_metadata_passthrough:{turn_id:turn}}});});
  f.pendingId=op;f.approvalId=aid;
  f.editAbandonedApproval=changes=>{const db=new DatabaseSync(f.dbPath);try{const entries=Object.entries(changes);db.prepare('UPDATE approval_requests SET '+entries.map(([k])=>k+'=?').join()+' WHERE id=?').run(...entries.map(([,v])=>v),aid);}finally{db.close();}};
  f.editAbandonedAudit=changes=>{const db=new DatabaseSync(f.dbPath);try{const event=db.prepare("SELECT * FROM approval_events WHERE approval_id=? AND event_type='RESOLVED'").get(aid);Object.assign(event,changes);
    db.prepare('DELETE FROM approval_events WHERE id=?').run(event.id);db.prepare('INSERT INTO approval_events ('+Object.keys(event).join()+') VALUES ('+Object.keys(event).map(()=>'?').join()+')').run(...Object.values(event));}finally{db.close();}};
  return f;
}
test('abandoned initial approval retains missing CLI terminal and PREPARED without manufacturing settlement',async()=>{
  const f=abandonedInitialApprovalFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  assert.equal(r.retainedUnknownOperations.length,1);assert.equal(r.retainedUnknownOperations[0].operationId,f.pendingId);
  assert.equal(r.retainedUnknownOperations[0].historicalCliTerminal,'MISSING');assert.equal(r.retainedUnknownOperations[0].noEffectsProven,false);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate] of [
  ['unresolved approval',f=>f.editAbandonedApproval({status:'REQUESTED',decision:'PENDING',response_state:'NONE',response_json:null,response_hash:null,decided_at:null,resolved_at:null,version:1})],
  ['response sent',f=>f.editAbandonedApproval({response_state:'SENT',response_sent_at:'2026-09-29T00:00:00.900Z'})],
  ['delivery uncertain',f=>f.editAbandonedApproval({decision_reason:'app_server_session_terminated:TURN_FAILED:delivery_started=true'})],
  ['user decision preserved',f=>f.editAbandonedApproval({decision:'APPROVED'})],
  ['wrong termination reason',f=>f.editAbandonedApproval({decision_reason:'app_server_session_terminated:TURN_INTERRUPTED:delivery_started=false'})],
  ['request hash mismatch',f=>f.editAbandonedApproval({request_hash:'wrong'})],
  ['response hash mismatch',f=>f.editAbandonedApproval({response_hash:'wrong'})],
  ['foreign attempt',f=>f.editAbandonedApproval({attempt_id:'history-1-attempt'})],
  ['foreign item',f=>f.editAbandonedApproval({app_server_item_id:'foreign'})],
  ['operation input mismatch',f=>f.editAbandonedApproval({operation_input_hash:'wrong'})],
  ['cached session permission',f=>f.editAbandonedApproval({policy_json:'{"amendmentsApplied":false,"sandboxExpansion":false,"sessionCaching":true}'})],
  ['partial audit',f=>f.update(f.dbPath,"DELETE FROM approval_events WHERE event_type='RESPONSE_ABANDONED'")],
  ['audit hash mismatch',f=>f.editAbandonedAudit({snapshot_hash:'wrong'})],
  ['orphan audit event',f=>f.editAbandonedAudit({conversation_id:'history-1'})],
  ['operation checkpoint changed',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_hash='wrong' WHERE id='history-0-pending-cp-1'")],
  ['operation result invented',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='{}' WHERE id='history-0-pending'")],
  ['UI completed invented',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0 WHERE id='history-0-pending-ui'")],
  ['missing CLI call',f=>f.editRollout(0,rs=>rs.pop())],
  ['CLI call wrong turn',f=>f.editRollout(0,rs=>{rs.at(-1).payload.internal_chat_message_metadata_passthrough.turn_id='foreign';})],
  ['CLI call wrong arguments',f=>f.editRollout(0,rs=>{rs.at(-1).payload.arguments='{}';})],
  ['later CLI response',f=>f.editRollout(0,rs=>rs.push({timestamp:'2026-09-29T00:00:00.800Z',type:'response_item',payload:{type:'function_call_output',call_id:'history-0-pending-call',output:'Exit code: 0\nWall time: 0.1 seconds\nOutput:\n'}}))],
  ['later CLI message',f=>f.editRollout(0,rs=>rs.push({timestamp:'2026-09-29T00:00:00.800Z',type:'response_item',payload:{type:'message',role:'assistant',content:[]}}))],
  ['forged CLI terminal',f=>f.editRollout(0,rs=>rs.push({timestamp:'2026-09-29T00:00:00.900Z',type:'event_msg',payload:{type:'turn_aborted',turn_id:'history-0-turn',reason:'interrupted'}}))],
  ['active mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
])test('abandoned initial approval refuses '+name,async()=>{const f=abandonedInitialApprovalFixture();mutate(f);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();});

// Ordinary App Server completion has one work turn and one tool-free verifier,
// not a manufactured repair turn. Both native ingress shapes use the same proof.
function ordinaryNativeCompletionFixture(patch=false) {
  const f=patch?completedRepairFixture(true):completedNativeCommandFixture(true),d=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const final='fixture successful patch';
  d.prepare('UPDATE mission_attempts SET recovery_from_attempt_id=? WHERE id=?').run(id+'-attempt',id+'-attempt-2');
  d.prepare('UPDATE mission_attempts SET request_id=? WHERE mission_id=?').run('app-server-approval:fixture',id);
  d.prepare('DELETE FROM mission_verification_results WHERE id=?').run(id+'-verdict-0');
  d.prepare("UPDATE mission_verification_results SET criteria_json=json_set(criteria_json,'$.repairAttempt',0,'$.candidateFinalHash',?) WHERE mission_id=?").run(hash(final),id);
  const h=[
    {from:null,to:'PREPARED',at:at(0),evidence:null},
    {from:'PREPARED',to:'DISPATCHING',at:at(.001),evidence:{sendAuthorized:true,transport:'exec_json',workflowRunId:id,physicalSendBoundary:true}},
    {from:'DISPATCHING',to:'ACKNOWLEDGED',at:at(.002),evidence:{threadStarted:true,observedThreadId:id+'-thread'}},
    {from:'ACKNOWLEDGED',to:'TERMINAL',at:at(1.1),evidence:{exitCode:0,streamDrained:true,finalMessageSha256:hash(final)}},
    {from:'TERMINAL',to:'SETTLED',at:at(1.2),evidence:{sqliteCommitted:true,streamDrained:true}},
  ];
  d.prepare('UPDATE dispatch_attempts SET transition_history_json=?,evidence_json=?,transport=?,version=6,created_at=?,updated_at=? WHERE id=?')
    .run(JSON.stringify(h),JSON.stringify(h[4].evidence),'exec_json',h[0].at,h[4].at,id+'-dispatch');
  let cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all().filter(c=>{
    const s=JSON.parse(c.state_json);return c.mission_id!==id || !['VERIFY_GAP_REPAIR_STARTED'].includes(s.missionEvent) && s.verificationId!==id+'-verdict-0';
  });
  for(const c of cps){const s=JSON.parse(c.state_json);if(s.verificationId===id+'-verdict-1'){s.repairAttempt=0;c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);}}
  const state=JSON.stringify({missionEvent:'MODEL_FINAL_CANDIDATE',text:final,hash:hash(final)});
  cps.push({id:id+'-candidate',mission_id:id,step_id:id+'-step',attempt_id:id+'-attempt',operation_id:null,event_type:'MODEL_CONTINUATION',state_json:state,state_hash:hash(state),created_at:at(2.1),fencing_token:0});
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  d.prepare('DELETE FROM mission_attempts WHERE id=?').run(id+'-attempt-1');
  d.prepare('UPDATE mission_attempts SET attempt_no=2 WHERE id=?').run(id+'-attempt-2');
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  for(const [i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editOrdinaryRollout=edit=>patch?f.editPatchRollout(edit):f.editRollout(0,edit);
  f.editOrdinaryRollout(rs=>{const start=rs.findIndex(r=>r.payload.type==='thread_settings_applied'),end=rs.findIndex((r,i)=>i>start&&r.payload.type==='thread_settings_applied');
    rs.splice(start,end-start);rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message=final;});
  f.ordinaryPatch=patch;return f;
}
// A completed plan is progress metadata, not the Mission verifier's verdict.
// Exercise the ordinary two-turn completion reader without executing a tool.
function ordinaryCompletedPlanFixture(allCompleted=false) {
  const f=ordinaryNativeCompletionFixture(),d=new DatabaseSync(f.dbPath),id='history-0',op=id+'-ordinary-plan',call=op+'-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const input=JSON.stringify({explanation:null,plan:[{status:allCompleted?'completed':'in_progress',step:'Inspect fixture'},{status:allCompleted?'completed':'pending',step:'Verify fixture'}]});
  const ih=hash(input),output=JSON.stringify({callId:call,type:'function_call_output',output:'Plan updated',status:null});
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  put('mission_operations',{id:op,mission_id:id,step_id:id+'-step',attempt_id:id+'-attempt',operation_key:id+'-step:update_plan:'+ih,
    tool_name:'update_plan',canonical_input_hash:ih,safety_class:'READ_ONLY',status:'COMPLETED',input_json:input,output_json:output,output_hash:hash(output),
    expected_effect_json:JSON.stringify({relayCallId:call}),observed_effect_json:'null',dispatch_started_at:at(.03),completed_at:at(.04),created_at:at(.02),updated_at:at(.04),version:4});
  const states=[['TOOL_DECISION',.02,{operationId:op,operationKey:id+'-step:update_plan:'+ih,missionEvent:'TOOL_PREPARED',toolName:'update_plan',safetyClass:'READ_ONLY',canonicalInputHash:ih}],
    ['MODEL_CONTINUATION',.03,{operationId:op,status:'DISPATCHING',missionEvent:'TOOL_DISPATCH_STARTED',outputHash:null}],
    ['TOOL_DISPATCHED',.035,{operationId:op,status:'DISPATCHED',missionEvent:'TOOL_DISPATCHED',outputHash:null}],
    ['TOOL_COMPLETED',.041,{operationId:op,status:'COMPLETED',missionEvent:'TOOL_COMPLETED',outputHash:hash(output),toolResultCommitted:true,authoritative:true}]];
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  states.forEach(([event_type,n,state],i)=>{const state_json=JSON.stringify(state);cps.push({id:op+'-cp-'+i,mission_id:id,step_id:id+'-step',attempt_id:id+'-attempt',operation_id:op,event_type,state_json,state_hash:hash(state_json),created_at:at(n),fencing_token:0});});
  const keys=d.prepare('SELECT operation_key FROM mission_operations WHERE mission_id=? ORDER BY rowid').all(id).map(o=>o.operation_key);
  for(const c of cps){const s=JSON.parse(c.state_json);if(s.missionEvent==='MISSION_STAGE_CHECKPOINT_RECORDED'){
    const {checkpointSha256,...summary}=s;Object.assign(summary,{terminalOperationKeyCount:keys.length,terminalOperationKeys:keys,terminalOperationKeysSha256:hash(JSON.stringify(keys))});
    c.state_json=JSON.stringify({...summary,checkpointSha256:hash(JSON.stringify(summary))});c.state_hash=hash(c.state_json);}}
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  for(const [i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editOrdinaryRollout(rs=>{const i=rs.findIndex(r=>r.payload.type==='function_call');assert(i>0);
    rs.splice(i,0,{timestamp:at(.01),type:'response_item',payload:{type:'function_call',name:'update_plan',arguments:input,call_id:call,internal_chat_message_metadata_passthrough:{turn_id:id+'-turn'}}},
      {timestamp:at(.015),type:'response_item',payload:{type:'function_call_output',output:'Plan updated',call_id:call,internal_chat_message_metadata_passthrough:{turn_id:id+'-turn'}}});});
  f.planId=op;f.planCall=call;
  f.editPlanCli=edit=>f.editOrdinaryRollout(rs=>edit(rs.find(r=>r.payload.type==='function_call'&&r.payload.call_id===call),rs.find(r=>r.payload.type==='function_call_output'&&r.payload.call_id===call),rs));
  f.editPlanInput=edit=>{const db=new DatabaseSync(f.dbPath),o=db.prepare('SELECT * FROM mission_operations WHERE id=?').get(op),v=JSON.parse(o.input_json);edit(v);
    const normalized=v=>Array.isArray(v)?v.map(normalized):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,normalized(v[k])])):v;
    const raw=JSON.stringify(normalized(v)),ih=hash(raw),key=id+'-step:update_plan:'+ih;
    db.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=? WHERE id=?').run(raw,ih,key,op);
    const c=db.prepare('SELECT * FROM mission_checkpoints WHERE id=?').get(op+'-cp-0'),s=JSON.parse(c.state_json);s.canonicalInputHash=ih;s.operationKey=key;
    const state=JSON.stringify(s);db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(state,hash(state),c.id);db.close();
    f.editCompletionSummary(s=>{s.terminalOperationKeys=s.terminalOperationKeys.map(k=>k===o.operation_key?key:k);s.terminalOperationKeysSha256=hash(JSON.stringify(s.terminalOperationKeys));});
    f.editPlanCli(c=>c.payload.arguments=raw);};
  return f;
}
for(const completed of [false,true])test('ordinary completed plan binds '+(completed?'completed':'in-progress')+' checklist without task promotion',async()=>{
  const f=ordinaryCompletedPlanFixture(completed),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try{assert.equal(d.prepare("SELECT count(*) n FROM tool_calls WHERE name='update_plan'").get().n,0);
    assert.equal(d.prepare('SELECT status FROM mission_operations WHERE id=?').get(f.planId).status,'COMPLETED');}finally{d.close();}
});
for(const [name,edit]of [
  ['no verifier verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE mission_id='history-0'")],
  ['no candidate proof',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-candidate'")],
  ['failed verifier',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='FAILED_TERMINAL' WHERE id='history-0-attempt-2'")],
  ['active Mission',f=>f.update(f.dbPath,"UPDATE missions SET status='RUNNING' WHERE id='history-0'")],
  ['unsettled dispatch',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='TERMINAL' WHERE id='history-0-dispatch'")],
  ['foreign verifier attribution',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE id='history-0-ordinary-plan'")],
  ['unexpected approval',f=>f.update(f.dbPath,`INSERT INTO approval_requests
    (id,conversation_id,mission_id,step_id,attempt_id,operation_id,operation_sequence,request_identity_key,server_request_id_json,method,kind,phase,status,decision,response_state,
      app_server_thread_id,app_server_turn_id,app_server_item_id,request_json,request_hash,operation_input_hash,scope_json,policy_json,requested_at,expires_at,updated_at)
    VALUES('plan-approval','history-0','history-0','history-0-step','history-0-attempt','history-0-ordinary-plan',1,'plan-approval','0','item/commandExecution/requestApproval','COMMAND','TOOL_EXECUTION','REQUESTED','PENDING','NONE',
      'history-0-thread','history-0-turn','history-0-ordinary-plan-call','{}','fixture','fixture','{}','{}','2026-09-29T00:00:00.020Z','2026-09-29T00:00:01Z','2026-09-29T00:00:00.020Z')`)],
  ['external effect',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json='{}' WHERE id='history-0-ordinary-plan'")],
  ['legacy prepared plan',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED',version=1,safety_class='NON_IDEMPOTENT_SIDE_EFFECT',output_json='null',output_hash=NULL,completed_at=NULL,dispatch_started_at=NULL WHERE id='history-0-ordinary-plan'")],
  ['side effect classification',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='VERIFIABLE_SIDE_EFFECT' WHERE id='history-0-ordinary-plan'")],
  ['missing completion checkpoint',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-ordinary-plan-cp-3'")],
  ['checkpoint fence drift',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=2 WHERE id='history-0-ordinary-plan-cp-3'")],
  ['checkpoint wrong attempt',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET attempt_id='history-0-attempt-2' WHERE id='history-0-ordinary-plan-cp-3'")],
  ['checkpoint before result',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET created_at='2026-09-29T00:00:00.039Z' WHERE id='history-0-ordinary-plan-cp-3'")],
  ['checkpoint after dispatch terminal',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET created_at='2026-09-29T00:00:01.101Z' WHERE id='history-0-ordinary-plan-cp-3'")],
  ['extra plan parameter',f=>f.editPlanInput(v=>v.command='write fixture')],
  ['extra step parameter',f=>f.editPlanInput(v=>v.plan[0].command='write fixture')],
  ['empty steps',f=>f.editPlanInput(v=>v.plan=[])],
  ['invalid status',f=>f.editPlanInput(v=>v.plan[0].status='success')],
  ['two active steps',f=>f.editPlanInput(v=>v.plan.forEach(p=>p.status='in_progress'))],
  ['wrong CLI namespace',f=>f.editPlanCli(c=>c.payload.namespace='other')],
  ['wrong CLI turn',f=>f.editPlanCli(c=>c.payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn-2')],
  ['wrong CLI arguments',f=>f.editPlanCli(c=>c.payload.arguments='{}')],
  ['wrong CLI call ID',f=>f.editPlanCli((c,r)=>r.payload.call_id='foreign')],
  ['wrong CLI output',f=>f.editPlanCli((c,r)=>r.payload.output='Plan updated\n')],
  ['missing CLI result',f=>f.editPlanCli((c,r,rs)=>rs.splice(rs.indexOf(r),1))],
  ['duplicate CLI result',f=>f.editPlanCli((c,r,rs)=>rs.splice(rs.indexOf(r),0,structuredClone(r)))],
  ['result after ledger completion',f=>f.editPlanCli((c,r)=>r.timestamp='2026-09-29T00:00:00.042Z')],
  ['initial terminal error',f=>f.editOrdinaryRollout(rs=>rs.find(r=>r.payload.type==='task_complete').payload.error={message:'failed'})],
  ['missing verifier terminal',f=>f.editOrdinaryRollout(rs=>rs.pop())],
])test('ordinary completed plan refuses '+name,async()=>{
  const f=ordinaryCompletedPlanFixture(true);edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options),/Abandoned runtime recovery refused/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const patch of [false,true])test('ordinary native completion binds '+(patch?'file creation':'read result')+' to two actual turns',async()=>{
  const f=ordinaryNativeCompletionFixture(patch),pins=[f.dbPath,f.journal,...f.rollouts,...(patch?[f.patchFile]:[])],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,patch,mutate]of [
  ['missing initial lineage',false,f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt'")],
  ['missing verifier lineage',false,f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt-2'")],
  ['NULL verifier turn',true,f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id=NULL WHERE id='history-0-attempt-2'")],
  ['same verifier turn',false,f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='history-0-turn' WHERE id='history-0-attempt-2'")],
  ['foreign predecessor',true,f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-1-attempt' WHERE id='history-0-attempt-2'")],
  ['overlapping attempts',false,f=>f.update(f.dbPath,"UPDATE mission_attempts SET started_at='2026-09-29T00:00:01Z' WHERE id='history-0-attempt-2'")],
  ['verifier failure residue',true,f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_code='failure' WHERE id='history-0-attempt-2'")],
  ['verifier tool attribution',false,f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE id='history-0-operation'")],
  ['side effect command',false,f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id='history-0-operation'")],
  ['missing verdict',true,f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE mission_id='history-0'")],
  ['verdict before verifier',false,f=>f.update(f.dbPath,"UPDATE mission_verification_results SET created_at='2026-09-29T00:00:07Z' WHERE mission_id='history-0'")],
  ['candidate checkpoint missing',false,f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-candidate'")],
  ['candidate hash mismatch',true,f=>f.update(f.dbPath,"UPDATE mission_verification_results SET criteria_json=json_set(criteria_json,'$.candidateFinalHash','wrong') WHERE mission_id='history-0'")],
  ['dispatch not drained',false,f=>f.editSuccessfulDispatch(h=>{h[3].evidence.streamDrained=false;})],
  ['dispatch not committed',true,f=>f.editSuccessfulDispatch(h=>{h[4].evidence.sqliteCommitted=false;})],
  ['terminal checkpoint missing',false,f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%\"to\":\"COMPLETED\"%'")],
  ['summary output mismatch',true,f=>f.editCompletionSummary(s=>{s.lastSuccessfulToolOutputHash='wrong';})],
  ['native commit missing',false,f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['native observed wrong turn',false,f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexTurnId','foreign') WHERE id='history-0-operation'")],
  ['UI result changed',false,f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong' WHERE id='history-0-output'")],
  ['CLI initial final changed',false,f=>f.editOrdinaryRollout(rs=>{rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message='wrong';})],
  ['CLI verifier missing',true,f=>f.editOrdinaryRollout(rs=>rs.pop())],
  ['CLI verifier aborted',false,f=>f.editOrdinaryRollout(rs=>{rs.at(-1).payload.type='turn_aborted';})],
  ['CLI foreign call metadata',true,f=>f.editOrdinaryRollout(rs=>{rs.find(r=>r.payload.type==='custom_tool_call').payload.internal_chat_message_metadata_passthrough.turn_id='foreign';})],
  ['CLI shell result changed',false,f=>f.editOrdinaryRollout(rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output+='wrong';})],
  ['CLI file result missing',true,f=>f.editOrdinaryRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),1))],
  ['current file differs',true,f=>fs.writeFileSync(f.patchFile,'wrong')],
])test('ordinary native completion refuses '+name,async()=>{
  const f=ordinaryNativeCompletionFixture(patch);mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts,...(patch?[f.patchFile]:[])],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const initial of [true,false])test('completed native command binds '+(initial?'initial':'repair')+' attempt without replay',async()=>{
  const f=completedNativeCommandFixture(initial),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate]of [
  ['missing lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt-1'")],
  ['foreign predecessor',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-1-attempt' WHERE id='history-0-attempt-1'")],
  ['verifier tool attribution',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE id='history-0-operation'")],
  ['repair side effect',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id='history-0-operation'")],
  ['uncommitted result',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED',output_json='null',output_hash=NULL,completed_at=NULL WHERE id='history-0-operation'")],
  ['missing verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-verdict-1'")],
  ['wrong terminal step',f=>f.update(f.dbPath,"UPDATE mission_steps SET status='WAITING_USER' WHERE id='history-0-step'")],
  ['foreign observed turn',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexTurnId','foreign') WHERE id='history-0-operation'")],
  ['missing native commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['output changed',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong' WHERE id='history-0-output'")],
  ['CLI wrong turn',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn';})],
  ['CLI nonzero',f=>f.editRollout(0,rs=>{const r=rs.find(r=>r.payload.type==='function_call_output');r.payload.output=r.payload.output.replace('Exit code: 0','Exit code: 1');})],
  ['CLI result missing',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['CLI final missing',f=>f.editRollout(0,rs=>rs.pop())],
])test('completed native command refuses '+name,async()=>{
  const f=completedNativeCommandFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

for(const [name,initial,base]of [
  ['deterministic initial',true,()=>failedDeterministicRepairFixture()],
  ['deterministic repair',false,()=>failedDeterministicRepairFixture()],
  ['handoff repair',false,()=>failedRepairHandoffFixture()],
  ['repair-only',false,()=>repairOnlyFixture()],
])test('failed native command retains '+name+' result without promoting Mission',async()=>{
  const f=completedNativeCommandFixture(initial,base),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try{assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');}finally{d.close();}
});
for(const [name,mutate]of [
  ['active attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-1'")],
  ['missing lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt-1'")],
  ['false success verdict',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='PASS' WHERE id='history-0-verdict-2'")],
  ['wrong attempt',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE id='history-0-operation'")],
  ['unknown result',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['side effect result',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE id='history-0-operation'")],
  ['result missing',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='null',output_hash=NULL WHERE id='history-0-operation'")],
  ['foreign execution',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexTurnId','foreign') WHERE id='history-0-operation'")],
  ['commit missing',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['UI result differs',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong' WHERE id='history-0-output'")],
  ['CLI result differs',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output+='wrong';})],
  ['CLI wrong turn',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='foreign';})],
  ['CLI terminal missing',f=>f.editRollout(0,rs=>rs.pop())],
  ['missing mission terminal',f=>f.update(f.dbPath,"UPDATE missions SET completed_at=NULL WHERE id='history-0'")],
])test('failed native command refuses '+name,async()=>{
  const f=completedNativeCommandFixture(false,()=>failedDeterministicRepairFixture());mutate(f);
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Conservative classification is not a missing completed native result. Keep
// the class, failed Mission, approval boundary, and exact historical proof.
function conservativeRepairResultFixture(base=()=>repairOnlyFixture(),initial=false,alreadyNative=false) {
  const f=alreadyNative?base():completedNativeCommandFixture(initial,base),id='history-0',op=id+'-operation',call=id+'-call';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  f.editConservativeResult=edit=>{
    const d=new DatabaseSync(f.dbPath),o=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(op);
    const v={input:JSON.parse(o.input_json),observed:JSON.parse(o.observed_effect_json),output:JSON.parse(o.output_json),safety:o.safety_class};edit(v);
    const input=JSON.stringify(Object.fromEntries(Object.keys(v.input).sort().map(k=>[k,v.input[k]]))),ih=hash(input),output=JSON.stringify(v.output),oh=hash(output),key=id+'-step:shell_command:'+ih;
    d.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=?,observed_effect_json=?,output_json=?,output_hash=?,safety_class=? WHERE id=?')
      .run(input,ih,key,JSON.stringify(v.observed),output,oh,v.safety,op);
    for(const c of d.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id)){
      const s=JSON.parse(c.state_json);
      if(c.operation_id===op&&s.missionEvent==='TOOL_PREPARED'){s.operationKey=key;s.canonicalInputHash=ih;s.safetyClass=v.safety;}
      if(c.operation_id===op&&s.missionEvent==='NATIVE_COMMAND_RESULT_COMMITTED')s.outputHash=oh;
      if(s.envelope?.completedEvidence){
        // Moving the fixture command to the initial turn makes it available
        // to the first repair as well; retain exact writer-shaped evidence.
        if(initial && Date.parse(o.completed_at)<=Date.parse(c.created_at) && !s.envelope.completedEvidence.some(e=>e.operationId===op))
          s.envelope.completedEvidence.push({operationId:op,toolName:o.tool_name,inputHash:ih,outputHash:oh,trustedForVerification:true});
        for(const e of s.envelope.completedEvidence)if(e.operationId===op){e.inputHash=ih;e.outputHash=oh;}
      }
      const raw=JSON.stringify(s);d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
    }
    d.close();
    if(alreadyNative)f.editCompletionSummary(s=>{
      s.terminalOperationKeys=s.terminalOperationKeys.map(k=>k===o.operation_key?key:k);
      s.terminalOperationKeysSha256=hash(JSON.stringify(s.terminalOperationKeys));
      if(s.lastSuccessfulToolOperationId===op){s.lastSuccessfulToolOutput=v.output;s.lastSuccessfulToolOutputHash=oh;}
    });
    f.editRollout(0,rs=>{rs.find(r=>r.payload.call_id===call&&r.payload.type==='function_call').payload.arguments=input;});
  };
  f.editConservativeResult(v=>{v.safety='NON_IDEMPOTENT_SIDE_EFFECT';v.input={command:"$text = 'fixture'; if ($text -ne 'fixture') { Write-Error 'mismatch'; exit 2 }; Write-Output $text",workdir:f.root};v.observed.codexExecutionCwd=f.root;});
  return f;
}
for(const [name,base]of [['repair-only',()=>repairOnlyFixture()],['deterministic repair',()=>failedDeterministicRepairFixture()]])test('conservative native repair result retains '+name+' without reclassification',async()=>{
  const f=conservativeRepairResultFixture(base),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
  assert.deepEqual({...d.prepare("SELECT status,safety_class,dispatch_started_at FROM mission_operations WHERE id='history-0-operation'").get()},
    {status:'COMPLETED',safety_class:'NON_IDEMPOTENT_SIDE_EFFECT',dispatch_started_at:null});d.close();
});
for(const [name,base]of [['deterministic',()=>failedDeterministicRepairFixture()],['mixed six-turn',()=>mixedDeterministicRepairFixture()]])test('conservative native initial result retains '+name+' without reclassification',()=>{
  const f=conservativeRepairResultFixture(base,true),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);
  f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
  assert.deepEqual({...d.prepare("SELECT attempt_id,status,safety_class,dispatch_started_at FROM mission_operations WHERE id='history-0-operation'").get()},
    {attempt_id:'history-0-attempt',status:'COMPLETED',safety_class:'NON_IDEMPOTENT_SIDE_EFFECT',dispatch_started_at:null});d.close();
});
for(const initial of [false,true])for(const [name,mutate]of [
  ['missing explicit cwd',f=>f.editConservativeResult(v=>{delete v.input.workdir;})],
  ['relative cwd',f=>f.editConservativeResult(v=>v.input.workdir='.')],
  ['wrong cwd',f=>f.editConservativeResult(v=>v.input.workdir=path.dirname(f.root))],
  ['missing observed cwd',f=>f.editConservativeResult(v=>{delete v.observed.codexExecutionCwd;})],
  ['wrong observed cwd',f=>f.editConservativeResult(v=>v.observed.codexExecutionCwd=path.dirname(f.root))],
  ['foreign environment',f=>f.editConservativeResult(v=>v.input.environment_id='foreign')],
  ['active attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt"+(initial?"":"-1")+"'")],
  ['missing lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt"+(initial?"":"-1")+"'")],
  ['wrong observed turn',f=>f.editConservativeResult(v=>v.observed.codexTurnId='foreign')],
  ['approval observed',f=>f.editConservativeResult(v=>v.observed.approvalRequestObserved=true)],
  ['unknown result',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['prepared result',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-operation'")],
  ['failed result',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='FAILED',completed_at=NULL WHERE id='history-0-operation'")],
  ['nonzero result',f=>f.editConservativeResult(v=>v.output.exitCode=1)],
  ['missing output',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='null',output_hash=NULL WHERE id='history-0-operation'")],
  ['dispatch timestamp added',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-operation'")],
  ['uncommitted result',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['changed UI result',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong' WHERE id='history-0-output'")],
  ['missing CLI result',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['changed CLI result',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output+='wrong';})],
  ['wrong CLI turn',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='foreign';})],
  ['missing terminal',f=>f.editRollout(0,rs=>rs.pop())],
])test('conservative native '+(initial?'initial':'repair')+' result refuses '+name,async()=>{
  const f=conservativeRepairResultFixture(initial?()=>mixedDeterministicRepairFixture():()=>repairOnlyFixture(),initial);mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Ordinary completion retains conservative output, not verified side effects.
// Never run the command text: every byte below belongs to an offline fixture.
function ordinaryConservativeResultFixture(omitCwd=false) {
  const f=conservativeRepairResultFixture(()=>ordinaryNativeCompletionFixture(),true,true);
  f.editConservativeResult(v=>{v.input.command='python --version';if(omitCwd)delete v.input.workdir;});
  f.editRollout(0,rs=>{
    rs.find(r=>r.type==='session_meta').payload.cwd=f.root;
    rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn').payload.cwd=f.root;
  });
  return f;
}
for(const omitCwd of [false,true])test('ordinary conservative result retains initial output omittedCwd='+omitCwd,()=>{
  const f=ordinaryConservativeResultFixture(omitCwd),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.deepEqual({...d.prepare("SELECT status,safety_class,dispatch_started_at FROM mission_operations WHERE id='history-0-operation'").get()},
    {status:'COMPLETED',safety_class:'NON_IDEMPOTENT_SIDE_EFFECT',dispatch_started_at:null});d.close();
});
for(const [name,mutate]of [
  ['missing session cwd',f=>f.editRollout(0,rs=>{delete rs.find(r=>r.type==='session_meta').payload.cwd;})],
  ['foreign session cwd',f=>f.editRollout(0,rs=>{rs.find(r=>r.type==='session_meta').payload.cwd=path.dirname(f.root);})],
  ['missing context cwd',f=>f.editRollout(0,rs=>{delete rs.find(r=>r.type==='turn_context').payload.cwd;})],
  ['foreign context cwd',f=>f.editRollout(0,rs=>{rs.find(r=>r.type==='turn_context').payload.cwd=path.dirname(f.root);})],
  ['missing context',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.type==='turn_context'),1))],
  ['duplicate context',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.type==='turn_context');rs.splice(i+1,0,structuredClone(rs[i]));})],
  ['late context',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.type==='turn_context'),r=rs.splice(i,1)[0],call=rs.findIndex(r=>r.payload.type==='function_call');r.timestamp=rs[call].timestamp;rs.splice(call+1,0,r);})],
  ['relative workdir',f=>f.editConservativeResult(v=>v.input.workdir='.')],
  ['foreign workdir',f=>f.editConservativeResult(v=>v.input.workdir=path.dirname(f.root))],
  ['null workdir',f=>f.editConservativeResult(v=>v.input.workdir=null)],
  ['missing observed cwd',f=>f.editConservativeResult(v=>{delete v.observed.codexExecutionCwd;})],
  ['foreign observed cwd',f=>f.editConservativeResult(v=>v.observed.codexExecutionCwd=path.dirname(f.root))],
  ['foreign environment',f=>f.editConservativeResult(v=>v.input.environment_id='foreign')],
  ['blank command',f=>f.editConservativeResult(v=>v.input.command=' ')],
  ['oversized command',f=>f.editConservativeResult(v=>v.input.command='a'.repeat(65537))],
  ['unsafe timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms=Number.MAX_SAFE_INTEGER+1)],
  ['null timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms=null)],
  ['nonzero result',f=>f.editConservativeResult(v=>v.output.exitCode=1)],
  ['approval observed',f=>f.editConservativeResult(v=>v.observed.approvalRequestObserved=true)],
  ['foreign observed turn',f=>f.editConservativeResult(v=>v.observed.codexTurnId='foreign')],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['prepared operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-operation'")],
  ['failed operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='FAILED' WHERE id='history-0-operation'")],
  ['verifiable class without effect',f=>f.editConservativeResult(v=>v.safety='VERIFIABLE_SIDE_EFFECT')],
  ['missing native commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['dispatch timestamp',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-operation'")],
  ['missing verifier',f=>f.update(f.dbPath,"DELETE FROM mission_attempts WHERE id='history-0-attempt-2'")],
  ['active initial attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt'")],
  ['tool attributed to verifier',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE id='history-0-operation'")],
  ['missing verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE mission_id='history-0'")],
  ['drain not confirmed',f=>f.editSuccessfulDispatch(h=>h[3].evidence.streamDrained=false)],
  ['changed UI result',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong' WHERE id='history-0-output'")],
  ['missing CLI result',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['changed CLI result',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output+='wrong';})],
  ['wrong CLI turn',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='foreign';})],
  ['missing CLI terminal',f=>f.editRollout(0,rs=>rs.pop())],
])test('ordinary conservative result refuses '+name,()=>{
  const f=ordinaryConservativeResultFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// The native writer also records the initial turn before a completed repair
// chain. Its result remains non-replayable; fixture commands are never executed.
function completedRepairInitialConservativeFixture(omitCwd=false) {
  const f=conservativeRepairResultFixture(()=>completedNativeCommandFixture(true),true,true);
  f.editConservativeResult(v=>{v.input.command='python --version';if(omitCwd)delete v.input.workdir;});
  f.editRollout(0,rs=>{
    rs.find(r=>r.type==='session_meta').payload.cwd=f.root;
    rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn').payload.cwd=f.root;
  });
  return f;
}
for(const omitCwd of [false,true])test('completed repair initial conservative result retains output omittedCwd='+omitCwd,()=>{
  const f=completedRepairInitialConservativeFixture(omitCwd),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'COMPLETED');
  assert.deepEqual({...d.prepare("SELECT attempt_id,status,safety_class,dispatch_started_at FROM mission_operations WHERE id='history-0-operation'").get()},
    {attempt_id:'history-0-attempt',status:'COMPLETED',safety_class:'NON_IDEMPOTENT_SIDE_EFFECT',dispatch_started_at:null});d.close();
});
for(const [name,mutate]of [
  ['missing repair attempt',f=>f.update(f.dbPath,"PRAGMA foreign_keys=OFF; DELETE FROM mission_attempts WHERE id='history-0-attempt-1'")],
  ['missing repair checkpoint',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%VERIFY_GAP_REPAIR_STARTED%'")],
  ['failed repair attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='FAILED_RECOVERABLE' WHERE id='history-0-attempt-1'")],
  ['unrelated repair lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt-2' WHERE id='history-0-attempt-1'")],
  ['missing completion checkpoint',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%\"to\":\"COMPLETED\"%'")],
  ['mismatched terminal summary',f=>f.editCompletionSummary(s=>s.lastSuccessfulToolOutputHash='f'.repeat(64))],
  ['missing session cwd',f=>f.editRollout(0,rs=>{delete rs.find(r=>r.type==='session_meta').payload.cwd;})],
  ['foreign session cwd',f=>f.editRollout(0,rs=>{rs.find(r=>r.type==='session_meta').payload.cwd=path.dirname(f.root);})],
  ['missing context cwd',f=>f.editRollout(0,rs=>{delete rs.find(r=>r.type==='turn_context').payload.cwd;})],
  ['foreign context cwd',f=>f.editRollout(0,rs=>{rs.find(r=>r.type==='turn_context').payload.cwd=path.dirname(f.root);})],
  ['missing context',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.type==='turn_context'),1))],
  ['duplicate context',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.type==='turn_context');rs.splice(i+1,0,structuredClone(rs[i]));})],
  ['late context',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.type==='turn_context'),r=rs.splice(i,1)[0],call=rs.findIndex(r=>r.payload.type==='function_call');r.timestamp=rs[call].timestamp;rs.splice(call+1,0,r);})],
  ['relative workdir',f=>f.editConservativeResult(v=>v.input.workdir='.')],
  ['foreign workdir',f=>f.editConservativeResult(v=>v.input.workdir=path.dirname(f.root))],
  ['null workdir',f=>f.editConservativeResult(v=>v.input.workdir=null)],
  ['missing observed cwd',f=>f.editConservativeResult(v=>{delete v.observed.codexExecutionCwd;})],
  ['foreign observed cwd',f=>f.editConservativeResult(v=>v.observed.codexExecutionCwd=path.dirname(f.root))],
  ['foreign environment',f=>f.editConservativeResult(v=>v.input.environment_id='foreign')],
  ['blank command',f=>f.editConservativeResult(v=>v.input.command=' ')],
  ['oversized command',f=>f.editConservativeResult(v=>v.input.command='a'.repeat(65537))],
  ['unsafe timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms=Number.MAX_SAFE_INTEGER+1)],
  ['null timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms=null)],
  ['nonzero result',f=>f.editConservativeResult(v=>v.output.exitCode=1)],
  ['approval observed',f=>f.editConservativeResult(v=>v.observed.approvalRequestObserved=true)],
  ['foreign observed turn',f=>f.editConservativeResult(v=>v.observed.codexTurnId='foreign')],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['prepared operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-operation'")],
  ['failed operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='FAILED' WHERE id='history-0-operation'")],
  ['verifiable class without effect',f=>f.editConservativeResult(v=>v.safety='VERIFIABLE_SIDE_EFFECT')],
  ['missing native commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['dispatch timestamp',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-operation'")],
  ['missing verifier',f=>f.update(f.dbPath,"DELETE FROM mission_attempts WHERE id='history-0-attempt-2'")],
  ['active initial attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt'")],
  ['tool attributed to verifier',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE id='history-0-operation'")],
  ['missing verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE mission_id='history-0'")],
  ['unsettled dispatch',f=>f.update(f.dbPath,"UPDATE dispatch_attempts SET state='ACKNOWLEDGED' WHERE id='history-0-dispatch'")],
  ['changed UI result',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong' WHERE id='history-0-output'")],
  ['missing CLI result',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['changed CLI result',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output+='wrong';})],
  ['wrong CLI turn',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='foreign';})],
  ['missing CLI terminal',f=>f.editRollout(0,rs=>rs.pop())],
])test('completed repair initial conservative result refuses '+name,()=>{
  const f=completedRepairInitialConservativeFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});


// Retain one completed UTF-8 literal file write from the checked repair chain.
// Commands are fixture data only; only disposable fixture files are generated.
function completedLiteralUtf8Fixture(file='unicode-result.txt',value='中文◉😀',omitCwd=false) {
  const f=completedRepairInitialConservativeFixture(omitCwd);
  f.literalTarget=path.join(f.root,file);fs.mkdirSync(path.dirname(f.literalTarget),{recursive:true});
  fs.writeFileSync(f.literalTarget,value,'utf8');
  f.editConservativeResult(v=>{
    v.safety='VERIFIABLE_SIDE_EFFECT';
    v.input.command="[System.IO.File]::WriteAllText((Join-Path (Get-Location) '"+file+"'), '"+value+"', (New-Object System.Text.UTF8Encoding($false)))";
    v.output.output='';
  });
  f.update(f.dbPath,"UPDATE tool_outputs SET content='' WHERE id='history-0-output'; UPDATE messages SET content='' WHERE conversation_id='history-0' AND event_type='TOOL_OUTPUT'");
  f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output='Exit code: 0\nWall time: 0.2 seconds\nOutput:\n';});
  return f;
}
for(const [file,value,omitCwd]of [['plain.txt','another value',false],['另一个.txt','中文◉😀',false],['nested/value.txt',' $name; harmless \x60 literal ',false],['omitted.txt','generic',true]])
test('completed literal UTF8 result retains '+file,()=>{
  const f=completedLiteralUtf8Fixture(file,value,omitCwd),pins=[f.dbPath,f.journal,...f.rollouts,f.literalTarget],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.deepEqual({...d.prepare("SELECT status,safety_class,dispatch_started_at FROM mission_operations WHERE id='history-0-operation'").get()},
    {status:'COMPLETED',safety_class:'VERIFIABLE_SIDE_EFFECT',dispatch_started_at:null});d.close();
});
for(const [name,mutate]of [
  ['compound command',f=>f.editConservativeResult(v=>v.input.command+='; Write-Output done')],
  ['nonliteral content',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace("'中文◉😀'","$value"))],
  ['double quoted content',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace("'中文◉😀'",'"中文◉😀"'))],
  ['embedded quote',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace("'中文◉😀'","'a''b'"))],
  ['embedded control character',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace('中文◉😀','one\ntwo'))],
  ['malformed Unicode',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace('中文◉😀','\ud800'))],
  ['BOM requested',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace('$false','$true'))],
  ['other encoding',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace('UTF8Encoding','UnicodeEncoding'))],
  ['path traversal',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace('unicode-result.txt','../outside.txt'))],
  ['absolute target',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace('unicode-result.txt',f.literalTarget))],
  ['device target',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace('unicode-result.txt','NUL.txt'))],
  ['alternate stream',f=>f.editConservativeResult(v=>v.input.command=v.input.command.replace('unicode-result.txt','normal.txt:stream'))],
  ['wrong current bytes',f=>fs.writeFileSync(f.literalTarget,'wrong')],
  ['current BOM',f=>fs.writeFileSync(f.literalTarget,Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from('中文◉😀')]))],
  ['current hard link',f=>fs.linkSync(f.literalTarget,path.join(f.root,'extra-link.txt'))],
  ['nonempty output',f=>f.editConservativeResult(v=>v.output.output='unexplained')],
  ['nonzero exit',f=>f.editConservativeResult(v=>v.output.exitCode=1)],
  ['extra arguments',f=>f.editConservativeResult(v=>v.input.environment_id='foreign')],
  ['foreign input cwd',f=>f.editConservativeResult(v=>v.input.workdir=path.dirname(f.root))],
  ['missing native cwd',f=>f.editConservativeResult(v=>{delete v.observed.codexExecutionCwd;})],
  ['foreign native cwd',f=>f.editConservativeResult(v=>v.observed.codexExecutionCwd=path.dirname(f.root))],
  ['approval observed',f=>f.editConservativeResult(v=>v.observed.approvalRequestObserved=true)],
  ['unknown status',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['invented dispatch',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='history-0-operation'")],
  ['missing committed checkpoint',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['missing repair evidence',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%VERIFY_GAP_REPAIR_STARTED%'")],
  ['missing verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE mission_id='history-0'")],
  ['missing session cwd',f=>f.editRollout(0,rs=>{delete rs.find(r=>r.type==='session_meta').payload.cwd;})],
  ['missing turn cwd',f=>f.editRollout(0,rs=>{delete rs.find(r=>r.type==='turn_context').payload.cwd;})],
  ['late turn context',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.type==='turn_context'),r=rs.splice(i,1)[0],j=rs.findIndex(r=>r.payload.type==='function_call');r.timestamp=rs[j].timestamp;rs.splice(j+1,0,r);})],
  ['changed UI output',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='wrong' WHERE id='history-0-output'")],
  ['missing CLI call',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call'),1))],
  ['changed CLI arguments',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call').payload.arguments='{}';})],
  ['changed CLI output',f=>f.editRollout(0,rs=>{rs.find(r=>r.payload.type==='function_call_output').payload.output+='wrong';})],
  ['missing CLI terminal',f=>f.editRollout(0,rs=>rs.pop())],
])test('completed literal UTF8 result refuses '+name,()=>{
  const f=completedLiteralUtf8Fixture();mutate(f);
  const pins=[f.dbPath,f.journal,...f.rollouts,f.literalTarget],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function conservativeNativeContextFixture(initial=true,timeout=false,omitCwd=false) {
  const f=conservativeRepairResultFixture(()=>mixedDeterministicRepairFixture(),initial);
  f.editConservativeResult(v=>{if(timeout)v.input.timeout_ms=20000;if(omitCwd)delete v.input.workdir;});
  const turn='history-0-turn'+(initial?'':'-1');
  if(omitCwd)f.editRollout(0,rs=>{
    rs.find(r=>r.type==='session_meta').payload.cwd=f.root;
    rs.find(r=>r.type==='turn_context'&&r.payload.turn_id===turn).payload.cwd=f.root;
  });
  f.contextTurn=turn;return f;
}
for(const initial of [true,false])for(const [name,timeout,omitCwd]of [['timeout',true,false],['omitted cwd',false,true],['both',true,true]])
test('conservative native context retains '+name+' initial='+initial,()=>{
  const f=conservativeNativeContextFixture(initial,timeout,omitCwd),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const initial of [true,false])for(const [name,edit]of [
  ['missing session cwd',f=>f.editRollout(0,rs=>{delete rs.find(r=>r.type==='session_meta').payload.cwd;})],
  ['foreign session cwd',f=>f.editRollout(0,rs=>{rs.find(r=>r.type==='session_meta').payload.cwd=path.dirname(f.root);})],
  ['missing turn context',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.type==='turn_context'&&r.payload.turn_id===f.contextTurn),1))],
  ['missing context cwd',f=>f.editRollout(0,rs=>{delete rs.find(r=>r.type==='turn_context'&&r.payload.turn_id===f.contextTurn).payload.cwd;})],
  ['foreign context cwd',f=>f.editRollout(0,rs=>{rs.find(r=>r.type==='turn_context'&&r.payload.turn_id===f.contextTurn).payload.cwd=path.dirname(f.root);})],
  ['duplicate context',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.type==='turn_context'&&r.payload.turn_id===f.contextTurn);rs.splice(i+1,0,structuredClone(rs[i]));})],
  ['late context',f=>f.editRollout(0,rs=>{const i=rs.findIndex(r=>r.type==='turn_context'&&r.payload.turn_id===f.contextTurn),r=rs.splice(i,1)[0],call=rs.findIndex(r=>r.payload.type==='function_call');r.timestamp=rs[call].timestamp;rs.splice(call+1,0,r);})],
  ['null workdir',f=>f.editConservativeResult(v=>v.input.workdir=null)],
  ['null timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms=null)],
  ['string timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms='20000')],
  ['negative timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms=-1)],
  ['fractional timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms=1.5)],
  ['unsafe timeout',f=>f.editConservativeResult(v=>v.input.timeout_ms=Number.MAX_SAFE_INTEGER+1)],
])test('conservative native context refuses '+name+' initial='+initial,()=>{
  const f=conservativeNativeContextFixture(initial,true,true);edit(f);
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Deterministic gaps can skip the first model verifier and end after two repairs.
// Start with the already-covered successful repair/native patch/raw-failure fixtures.
function failedDeterministicRepairFixture(nativePatch=false, rawFailure=false) {
  const f=completedRepairFixture(nativePatch,rawFailure),db=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  db.prepare("UPDATE missions SET status='FAILED_TERMINAL',completed_at=? WHERE id=?").run(at(15),id);
  db.prepare("UPDATE mission_steps SET status='FAILED' WHERE mission_id=?").run(id);
  for(const [i,component] of [[3,'verify-gap-repair'],[4,'mission-verifier']])
    db.prepare(`INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,
      codex_turn_id,started_at,ended_at,recovery_from_attempt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id+'-attempt-'+i,id,id+'-step',i+1,'SUCCEEDED',component,id+'-thread',id+'-turn-'+i,
        at(i*3),at(i*3+2),id+'-attempt-'+(i-1));
  const prior=db.prepare('SELECT * FROM mission_verification_results WHERE id=?').get(id+'-verdict-1');
  const detail={...JSON.parse(prior.criteria_json),status:'FAIL_RECOVERABLE'};
  db.prepare('UPDATE mission_verification_results SET status=?,criteria_json=? WHERE id=?')
    .run(detail.status,JSON.stringify(detail),prior.id);
  const final={verificationId:id+'-verdict-2',missionId:id,status:'FAIL_TERMINAL',checkedAt:at(14.5),repairAttempt:2};
  db.prepare(`INSERT INTO mission_verification_results(id,mission_id,step_id,status,criteria_json,evidence_json,created_at,fencing_token)
    VALUES(?,?,?,?,?,?,?,?)`).run(final.verificationId,id,id+'-step',final.status,JSON.stringify(final),'[]',final.checkedAt,0);
  db.exec('DELETE FROM mission_journal_outbox');
  for(const cp of db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id)) {
    const s=JSON.parse(cp.state_json);
    if(['MISSION_MODEL_ROUTE_OUTCOME','MISSION_STAGE_CHECKPOINT_RECORDED'].includes(s.missionEvent)||s.to==='COMPLETED') {
      db.prepare('DELETE FROM mission_checkpoints WHERE id=?').run(cp.id);continue;
    }
    if(s.verificationId===prior.id){s.status='FAIL_RECOVERABLE';const raw=JSON.stringify(s);
      db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),cp.id);}
  }
  let seq=db.prepare('SELECT MAX(sequence) n FROM mission_checkpoints').get().n;
  for(const [n,type,time,state,attempt] of [
    [1,'MODEL_CONTINUATION',9,{missionEvent:'VERIFY_GAP_REPAIR_STARTED',envelope:{missionId:id,attemptId:id+'-attempt-3',repairAttempt:2}},id+'-attempt-3'],
    [2,'VERIFY_RESULT',14.5,{missionEvent:'MISSION_VERIFICATION_RESULT',verificationId:final.verificationId,status:final.status,repairAttempt:2},null],
    [3,'VERIFY_RESULT',14.6,{missionEvent:'MISSION_MODEL_ROUTE_OUTCOME',finalCorrect:false,published:false},null],
    [4,'MISSION_STATE_CHANGE',15,{from:'VERIFYING',to:'FAILED_TERMINAL'},null],
  ]){const raw=JSON.stringify(state);db.prepare(`INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,event_type,state_json,state_hash,created_at,fencing_token)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id+'-failed-cp-'+n,++seq,id,id+'-step',attempt,type,raw,hash(raw),at(time),0);}
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all(),journal=[];let previous=null;
  for(const c of cps)db.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(-c.sequence,c.id);
  for(const [i,c] of cps.entries()) {const sequence=i+1,raw=JSON.stringify({schemaVersion:1,sequence,previousRecordHash:previous});
    db.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(sequence,c.id);
    db.prepare(`INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at)
      VALUES(?,?,?,?,?,?,?)`).run(sequence,c.id,raw,hash(raw),previous,c.created_at,c.created_at);journal.push(raw);previous=hash(raw);}
  db.prepare('UPDATE missions SET updated_at=?,last_checkpoint_seq=(SELECT MAX(sequence) FROM mission_checkpoints WHERE mission_id=?) WHERE id=?').run(at(15),id,id);
  db.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editFailedRollout=fn=>nativePatch?f.editPatchRollout(fn):f.editRollout(0,fn);
  f.editFailedRollout(rs=>{for(let i=3;i<=4;i++)rs.push(
    {timestamp:at(i*3),type:'event_msg',payload:{type:'thread_settings_applied'}},
    {timestamp:at(i*3),type:'event_msg',payload:{type:'task_started',turn_id:id+'-turn-'+i}},
    {timestamp:at(i*3),type:'turn_context',payload:{turn_id:id+'-turn-'+i}},
    {timestamp:at(i*3+1.5),type:'event_msg',payload:{type:'task_complete',turn_id:id+'-turn-'+i}});});
  f.editFailureCheckpoint=(event,edit)=>{const db=new DatabaseSync(f.dbPath);try{
    for(const c of db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id)){
      const s=JSON.parse(c.state_json);if(s.missionEvent!==event)continue;edit(s);const raw=JSON.stringify(s);
      db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
    }}finally{db.close();}};
  return f;
}
for(const kind of ['read','patch','raw-failure'])test('failed deterministic repair history retains '+kind+' without replay',async()=>{
  const f=failedDeterministicRepairFixture(kind==='patch',kind==='raw-failure');
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
  }finally{db.close();}
});

for(const [name,kind,mutate] of [
  ['active repair','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-3'")],
  ['missing end','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET ended_at=NULL WHERE id='history-0-attempt-4'")],
  ['broken ancestry','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt' WHERE id='history-0-attempt-3'")],
  ['overlapping repair','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET started_at='2026-09-29T00:00:07Z' WHERE id='history-0-attempt-3'")],
  ['duplicate turn','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='history-0-turn' WHERE id='history-0-attempt-4'")],
  ['success with failure','read',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_summary='unknown' WHERE id='history-0-attempt-3'")],
  ['missing deterministic verdict','read',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-verdict-0'")],
  ['unearned pass','read',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='PASS' WHERE id='history-0-verdict-2'")],
  ['wrong repair ordinal','read',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.repairAttempt=1)],
  ['wrong repair checkpoint attempt','read',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.attemptId='other')],
  ['wrong verdict ordinal','read',f=>f.editFailureCheckpoint('MISSION_VERIFICATION_RESULT',s=>s.repairAttempt=4)],
  ['duplicate verdict checkpoint','read',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>{s.missionEvent='MISSION_VERIFICATION_RESULT';s.verificationId='history-0-verdict-2';})],
  ['published failed route','read',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>s.published=true)],
  ['incorrect terminal hash','read',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET state_hash='other' WHERE state_json LIKE '%FAILED_TERMINAL%'")],
  ['stale terminal sequence','read',f=>f.update(f.dbPath,"UPDATE missions SET last_checkpoint_seq=0 WHERE id='history-0'")],
  ['unbound terminal time','read',f=>f.update(f.dbPath,"UPDATE missions SET updated_at='2026-09-29T00:00:16Z' WHERE id='history-0'")],
  ['different terminal fence','read',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=1 WHERE state_json LIKE '%FAILED_TERMINAL%'")],
  ['premature completed time','read',f=>f.update(f.dbPath,"UPDATE missions SET completed_at='2026-09-29T00:00:14Z' WHERE id='history-0'")],
  ['tool attached to verifier','read',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE mission_id='history-0'")],
  ['side-effect repair','read',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT' WHERE mission_id='history-0'")],
  ['unknown operation','read',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE mission_id='history-0'")],
  ['tool wrong turn','read',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='other')],
  ['tool wrong namespace','read',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.type==='function_call').payload.namespace='other')],
  ['missing result','read',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['missing terminal','read',f=>f.editFailedRollout(rs=>rs.pop())],
  ['extra CLI turn','read',f=>f.editFailedRollout(rs=>rs.push({...rs.at(-1),payload:{type:'task_started',turn_id:'unbound'}}))],
  ['raw failure output hash','raw-failure',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_hash='other' WHERE mission_id='history-0'")],
  ['raw failure zero exit','raw-failure',f=>f.editFailedRollout(rs=>{const p=rs.find(r=>r.payload.type==='function_call_output').payload;p.output=p.output.replace('Exit code: 1','Exit code: 0');})],
  ['raw replay policy','raw-failure',f=>f.editRawPolicy(s=>s.strategy_selected='REPLAY')],
  ['patch current effect differs','patch',f=>fs.writeFileSync(f.patchFile,'different')],
  ['patch result missing','patch',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='custom_tool_call_output'),1))],
  ['patch approval invented','patch',f=>f.editPatchCheckpoint(s=>{if(s.missionEvent==='NATIVE_FILE_RESULT_OBSERVED')s.dispatchAuthorizationGranted=true;})],
])test('failed deterministic repair history refuses '+name,()=>{
  const f=failedDeterministicRepairFixture(kind==='patch',kind==='raw-failure');mutate(f);
  const pins=[f.dbPath,f.journal,...f.rollouts,...(f.patchFile?[f.patchFile]:[])],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

test('failed deterministic repair history binds separately stamped final checkpoint',()=>{
  const f=failedDeterministicRepairFixture();
  f.update(f.dbPath,"UPDATE missions SET completed_at='2026-09-29T00:00:14.999Z' WHERE id='history-0'");
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
});

// Observed completion.ts path: two deterministic gaps, then two model verdicts.
// This is still a failed Mission; successful Attempts cannot authorize replay.
function mixedDeterministicRepairFixture() {
  const f=failedDeterministicRepairFixture(),db=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const aid=i=>id+'-attempt'+(i?'-'+i:'');
  const turn=i=>id+'-turn'+(i?'-'+i:'');
  const finals=[0,1,2,4],verifiers=[0,1,3,5],times=[2.5,5.5,11.5,17.5];
  db.prepare("UPDATE mission_attempts SET component='verify-gap-repair' WHERE id IN (?,?)").run(aid(2),aid(4));
  db.prepare("UPDATE mission_attempts SET component='mission-verifier' WHERE id=?").run(aid(3));
  db.prepare(`INSERT INTO mission_attempts(id,mission_id,step_id,attempt_no,status,component,codex_thread_id,
    codex_turn_id,started_at,ended_at,recovery_from_attempt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(aid(5),id,id+'-step',6,'SUCCEEDED','mission-verifier',id+'-thread',turn(5),at(15),at(17),aid(4));
  db.prepare('UPDATE missions SET current_step_id=?,completed_at=?,updated_at=? WHERE id=?').run(id+'-step',at(18),at(18),id);
  db.prepare('UPDATE mission_steps SET current_attempt_id=? WHERE id=?').run(aid(5),id+'-step');
  db.prepare('DELETE FROM mission_verification_results WHERE mission_id=?').run(id);
  db.exec('DELETE FROM mission_journal_outbox');
  for(const c of db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id)) {
    const s=JSON.parse(c.state_json);
    if(['MISSION_VERIFICATION_RESULT','MISSION_MODEL_ROUTE_OUTCOME','VERIFY_GAP_REPAIR_STARTED'].includes(s.missionEvent)||s.to==='FAILED_TERMINAL')
      db.prepare('DELETE FROM mission_checkpoints WHERE id=?').run(c.id);
  }
  const additions=[],terminalReason='model_assisted_verification_repair_budget_exhausted';
  const add=(time,type,state,attempt=null)=>additions.push({time,type,state,attempt});
  for(let i=0;i<4;i++) {
    const status=i===3?'FAIL_TERMINAL':'FAIL_RECOVERABLE',text='retained mixed final '+i;
    const detail={verificationId:id+'-verdict-'+i,missionId:id,status,checkedAt:at(times[i]),repairAttempt:i,
      candidateFinalHash:hash(text),reasonCode:i<2?'deterministic_gaps':i===3?terminalReason:'INSUFFICIENT_DURABLE_EVIDENCE',
      recommendedNextAction:i===3?'TERMINAL':'REPAIR_GAPS',gaps:[]};
    db.prepare(`INSERT INTO mission_verification_results(id,mission_id,step_id,status,criteria_json,evidence_json,created_at,fencing_token)
      VALUES(?,?,?,?,?,?,?,?)`).run(detail.verificationId,id,id+'-step',status,JSON.stringify(detail),'[]',detail.checkedAt,0);
    add(finals[i]*3+2.1,'MODEL_CONTINUATION',{missionEvent:'MODEL_FINAL_CANDIDATE',text,hash:hash(text)},aid(finals[i]));
    if(i<2)add(finals[i]*3+2.2,'VERIFY_RESULT',{missionEvent:'MISSION_FALSE_SUCCESS_PREVENTED',candidateFinalHash:hash(text),
      mismatchType:'MISSING_VERIFICATION_COMMAND',mismatchCount:1,failedVerificationCommands:[],published:false});
    add(times[i],'VERIFY_RESULT',{missionEvent:'MISSION_VERIFICATION_RESULT',verificationId:detail.verificationId,status,repairAttempt:i,
      reasonCode:detail.reasonCode,gapIds:[]});
  }
  const ops=db.prepare('SELECT * FROM mission_operations WHERE mission_id=?').all(id);
  for(const [i,a]of [1,2,4].entries())add(a*3,'MODEL_CONTINUATION',{missionEvent:'VERIFY_GAP_REPAIR_STARTED',envelope:{schemaVersion:2,
    missionId:id,attemptId:aid(a),repairAttempt:i+1,completedEvidence:ops.filter(o=>Date.parse(o.completed_at)<=Date.parse(at(a*3))).map(o=>({
      operationId:o.id,toolName:o.tool_name,inputHash:o.canonical_input_hash,outputHash:o.output_hash,trustedForVerification:true}))}},aid(a));
  for(let i=0;i<6;i++) {
    if(finals.includes(i))add(i*3+1.9,'MODEL_REQUEST_CREATED',{missionEvent:'MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',runId:'mixed-run-'+i,exitCode:0,cancelled:false,latencyMs:1900});
    else {
      add(i*3+0.1,'MODEL_REQUEST_CREATED',{missionEvent:'MISSION_MODEL_VERIFIER_TURN_STARTED',protocolAttempt:1,codexThreadId:id+'-thread',codexTurnId:turn(i)},aid(i));
      add(i*3+1.9,'MODEL_REQUEST_CREATED',{missionEvent:'MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED',protocolAttempt:1,exitCode:0,cancelled:false,executionClosed:true},aid(i));
    }
  }
  add(17.6,'VERIFY_RESULT',{missionEvent:'MISSION_MODEL_ROUTE_OUTCOME',finalCorrect:false,published:false,reasonCode:terminalReason,falseSuccessCount:2});
  add(18,'MISSION_STATE_CHANGE',{from:'VERIFYING',to:'FAILED_TERMINAL'});
  let seq=db.prepare('SELECT MAX(sequence) n FROM mission_checkpoints').get().n;
  for(const [i,c]of additions.sort((a,b)=>a.time-b.time).entries()) {
    const raw=JSON.stringify(c.state);
    db.prepare(`INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,event_type,state_json,state_hash,created_at,fencing_token)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run('mixed-cp-'+i,++seq,id,id+'-step',c.attempt,c.type,raw,hash(raw),at(c.time),0);
  }
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all(),lines=[];let previous=null;
  for(const c of cps)db.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(-c.sequence,c.id);
  for(const [i,c]of cps.entries()) {
    const raw=JSON.stringify({schemaVersion:1,sequence:i+1,previousRecordHash:previous});
    db.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(i+1,c.id);
    db.prepare(`INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at)
      VALUES(?,?,?,?,?,?,?)`).run(i+1,c.id,raw,hash(raw),previous,c.created_at,c.created_at);lines.push(raw);previous=hash(raw);
  }
  db.prepare('UPDATE missions SET last_checkpoint_seq=(SELECT MAX(sequence) FROM mission_checkpoints WHERE mission_id=?) WHERE id=?').run(id,id);
  db.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(0,rs=>{
    for(const [i,a]of finals.entries())rs.find(r=>r.payload.type==='task_complete'&&r.payload.turn_id===turn(a)).payload.last_agent_message='retained mixed final '+i;
    rs.push({timestamp:at(15),type:'event_msg',payload:{type:'thread_settings_applied'}},
      {timestamp:at(15),type:'event_msg',payload:{type:'task_started',turn_id:turn(5)}},
      {timestamp:at(15),type:'turn_context',payload:{turn_id:turn(5)}},
      {timestamp:at(16.5),type:'event_msg',payload:{type:'task_complete',turn_id:turn(5)}});
  });
  return f;
}
test('mixed deterministic repair history retains six ended turns without replay',()=>{
  const f=mixedDeterministicRepairFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);
  f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');db.close();
});
for(const [name,mutate]of [
  ['active repair',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-2'")],
  ['wrong predecessor',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt' WHERE id='history-0-attempt-4'")],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE mission_id='history-0'")],
  ['missing intermediate verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-verdict-1'")],
  ['invented pass',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='PASS' WHERE id='history-0-verdict-3'")],
  ['wrong repair ordinal',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.repairAttempt=1)],
  ['missing retained evidence',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.completedEvidence=[])],
  ['wrong final hash',f=>f.editFailureCheckpoint('MODEL_FINAL_CANDIDATE',s=>s.hash='bad')],
  ['wrong verifier turn',f=>f.editFailureCheckpoint('MISSION_MODEL_VERIFIER_TURN_STARTED',s=>s.codexTurnId='foreign')],
  ['unclosed verifier',f=>f.editFailureCheckpoint('MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED',s=>s.executionClosed=false)],
  ['published prevented success',f=>f.editFailureCheckpoint('MISSION_FALSE_SUCCESS_PREVENTED',s=>s.published=true)],
  ['unbound prevented success',f=>f.editFailureCheckpoint('MISSION_FALSE_SUCCESS_PREVENTED',s=>s.candidateFinalHash='foreign')],
  ['invented mismatch count',f=>f.editFailureCheckpoint('MISSION_FALSE_SUCCESS_PREVENTED',s=>s.mismatchCount=2)],
  ['wrong false success total',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>s.falseSuccessCount=1)],
  ['published failure',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>s.published=true)],
  ['missing CLI result',f=>f.editRollout(0,rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['missing CLI terminal',f=>f.editRollout(0,rs=>rs.pop())],
])test('mixed deterministic repair history refuses '+name,()=>{
  const f=mixedDeterministicRepairFixture();mutate(f);
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// completion.begin may consume three repair rounds with a same-thread handoff
// between repairs. The terminal verifier result, not successful turns, is final.
function failedRepairHandoffFixture(nativePatch=false,noProgress=false,repairOnly=false) {
  const f=failedDeterministicRepairFixture(nativePatch),db=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const aids=[id+'-attempt',...Array.from({length:4},(_,i)=>id+'-attempt-'+(i+1))];
  for(const [i,component]of [[2,'verify-gap-repair'],[3,'codex-agent-loop-handoff'],[4,'verify-gap-repair']])
    db.prepare('UPDATE mission_attempts SET component=? WHERE id=?').run(component,aids[i]);
  if(repairOnly)db.prepare("UPDATE mission_attempts SET component='verify-gap-repair' WHERE id=?").run(aids[3]);
  db.prepare('UPDATE missions SET current_step_id=? WHERE id=?').run(id+'-step',id);
  db.prepare('UPDATE mission_steps SET current_attempt_id=? WHERE id=?').run(aids[noProgress||repairOnly?3:4],id+'-step');
  if(noProgress||repairOnly) {
    db.prepare('DELETE FROM mission_checkpoints WHERE attempt_id=?').run(aids[4]);
    db.prepare('DELETE FROM mission_attempts WHERE id=?').run(aids[4]);
    db.prepare('UPDATE missions SET completed_at=?,updated_at=? WHERE id=?').run(at(12),at(12),id);
  }
  db.exec('DELETE FROM mission_journal_outbox');
  db.prepare('DELETE FROM mission_verification_results WHERE mission_id=?').run(id);
  for(const c of db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id)) {
    const s=JSON.parse(c.state_json);
    if(['MISSION_VERIFICATION_RESULT','MISSION_MODEL_ROUTE_OUTCOME','VERIFY_GAP_REPAIR_STARTED'].includes(s.missionEvent)||s.to==='FAILED_TERMINAL')
      db.prepare('DELETE FROM mission_checkpoints WHERE id=?').run(c.id);
  }
  let sequence=db.prepare('SELECT MAX(sequence) n FROM mission_checkpoints').get().n;
  const add=(type,time,state,attempt=null)=>{const raw=JSON.stringify(state);db.prepare(`INSERT INTO mission_checkpoints
    (id,sequence,mission_id,step_id,attempt_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run('mixed-'+(++sequence),sequence,id,id+'-step',attempt,type,raw,hash(raw),at(time),0);};
  const ops=db.prepare('SELECT * FROM mission_operations WHERE mission_id=?').all(id);
  const finals=new Map();
  const verifierIndices=repairOnly?[0,1,2,3]:noProgress?[0,1,3]:[0,1,3,4],terminalReason=noProgress?'verification_no_progress':'deterministic_verification_repair_budget_exhausted';
  for(const [i,a]of verifierIndices.entries()) {
    const last=i===verifierIndices.length-1,time=a*3+2.5,text=a===0&&nativePatch?'fixture successful patch':'candidate '+a,status=last?'FAIL_TERMINAL':'FAIL_RECOVERABLE';
    const result={verificationId:id+'-mixed-verdict-'+i,missionId:id,status,checkedAt:at(time),repairAttempt:i,
      reasonCode:last?terminalReason:'deterministic_gaps',
      recommendedNextAction:last?'TERMINAL':'REPAIR_GAPS',candidateFinalHash:hash(text),gaps:[{gapId:'gap-'+i}]};
    if(noProgress) {
      result.requirements=[{requirementId:'req-read',type:'READBACK_CONFIRMED',verificationMode:'DETERMINISTIC',status:'FAIL'}];
      result.gaps=[{gapId:'gap-'+i,requirementId:'req-read',requirementType:'READBACK_CONFIRMED',expected:'matching readback',actual:'missing'}];
      result.evidence=[{evidenceId:'workspace:fixture',kind:'WORKSPACE_CONTEXT'},
        ...(i?[{evidenceId:'operation:'+ops[0].id,kind:'TOOL_OPERATION',sourceId:ops[0].id,trusted:true}]:[])];
    }
    db.prepare(`INSERT INTO mission_verification_results(id,mission_id,step_id,status,criteria_json,evidence_json,created_at,fencing_token)
      VALUES(?,?,?,?,?,?,?,?)`).run(result.verificationId,id,id+'-step',status,JSON.stringify(result),JSON.stringify(result.evidence||[]),result.checkedAt,0);
    add('MODEL_CONTINUATION',time-.2,{missionEvent:'MODEL_FINAL_CANDIDATE',text,hash:hash(text)},aids[a]);
    if(!noProgress&&!repairOnly)add('VERIFY_RESULT',time-.1,{missionEvent:'MISSION_FALSE_SUCCESS_PREVENTED',candidateFinalHash:hash(text),
      mismatchType:'FAILED_REQUIRED_TOOL_OPERATION',mismatchCount:1,matchingOperationIds:[],published:false});
    add('VERIFY_RESULT',time,{missionEvent:'MISSION_VERIFICATION_RESULT',verificationId:result.verificationId,
      status,reasonCode:result.reasonCode,repairAttempt:i,gapIds:['gap-'+i]});finals.set(a,text);
  }
  for(const [i,a]of (repairOnly?[1,2,3]:noProgress?[1,2]:[1,2,4]).entries())add('MODEL_CONTINUATION',a*3,{missionEvent:'VERIFY_GAP_REPAIR_STARTED',
    envelope:{schemaVersion:2,missionId:id,attemptId:aids[a],repairAttempt:i+1,completedEvidence:ops.filter(o=>Date.parse(o.completed_at)<=Date.parse(at(a*3)))
      .map(o=>({operationId:o.id,toolName:o.tool_name,inputHash:o.canonical_input_hash,outputHash:o.output_hash,trustedForVerification:true}))}},aids[a]);
  const progress=db.prepare("SELECT * FROM mission_checkpoints WHERE state_json LIKE '%VERIFY_GAP_REPAIR_STARTED%' ORDER BY created_at").all()[1];
  if(!repairOnly)add('MODEL_CONTINUATION',9,{missionEvent:'CODEX_AGENT_LOOP_HANDOFF_STARTED',turnOrdinal:4,previousAttemptId:aids[2],
    operationIds:[ops[0].id],operationOutputHashes:[ops[0].output_hash],triggerKind:'COMPLETED_OPERATION_RECONCILIATION',
    continuationMode:'NORMAL_CONTINUATION_TURN',noProgressHandoffStreak:0,handoffOrdinal:1,progressReset:true,
    lastMeaningfulProgressAt:progress.created_at,lastMeaningfulProgressSequence:progress.sequence,progressAgeMs:3000},aids[3]);
  for(let i=0;i<(noProgress||repairOnly?4:5);i++)add('MODEL_REQUEST_CREATED',i*3+1.9,{missionEvent:'MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',
    runId:'mixed-run-'+i,exitCode:0,cancelled:false,latencyMs:1900});
  add('VERIFY_RESULT',noProgress||repairOnly?11.6:14.6,{missionEvent:'MISSION_MODEL_ROUTE_OUTCOME',reasonCode:terminalReason,
    falseSuccessCount:noProgress||repairOnly?0:4,finalCorrect:false,published:false});
  add('MISSION_STATE_CHANGE',noProgress||repairOnly?12:15,{from:'VERIFYING',to:'FAILED_TERMINAL'});
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY created_at,sequence').all(),journal=[],remap=new Map(cps.map((c,i)=>[c.sequence,i+1]));
  for(const c of cps)db.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(-c.sequence,c.id);
  let previous=null;
  for(const [i,c]of cps.entries()) {const s=JSON.parse(c.state_json);if(s.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED')s.lastMeaningfulProgressSequence=remap.get(s.lastMeaningfulProgressSequence);
    const state=JSON.stringify(s),raw=JSON.stringify({schemaVersion:1,sequence:i+1,previousRecordHash:previous});
    db.prepare('UPDATE mission_checkpoints SET sequence=?,state_json=?,state_hash=? WHERE id=?').run(i+1,state,hash(state),c.id);
    db.prepare(`INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at)
      VALUES(?,?,?,?,?,?,?)`).run(i+1,c.id,raw,hash(raw),previous,c.created_at,c.created_at);journal.push(raw);previous=hash(raw);
  }
  db.prepare('UPDATE missions SET last_checkpoint_seq=(SELECT MAX(sequence) FROM mission_checkpoints WHERE mission_id=?) WHERE id=?').run(id,id);
  db.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editFailedRollout(rs=>{let turn=-1;
    if(noProgress||repairOnly) {const end=rs.findIndex(r=>r.payload.type==='task_complete'&&r.payload.turn_id===id+'-turn-3');assert(end>0);rs.splice(end+1);}
    for(const r of rs){if(r.payload.type==='task_started')turn++;
    if(r.payload.type==='task_complete')r.payload.last_agent_message=turn===2&&!repairOnly?'<zhiluopan_codex_agent_loop_handoff>'+JSON.stringify({schemaVersion:1,
      kind:'COMPLETED_OPERATION_RECONCILIATION',missionId:id,operationIds:[ops[0].id],traceId:'fixture-handoff'})+'</zhiluopan_codex_agent_loop_handoff>':finals.get(turn);}});
  return f;
}
function repairOnlyFixture(nativePatch=false) {return failedRepairHandoffFixture(nativePatch,false,true);}

// Client search loads definitions; no tool is executed and no business row is
// synthesized. Exercise the real startup reader using terminal history fixtures.
function clientDiscoveryHistoryFixture(kind='namespace',failed=false) {
  const f=failed?repairOnlyFixture():ordinaryNativeCompletionFixture();
  f.editDiscoveryRollout=failed?f.editFailedRollout:f.editOrdinaryRollout;
  f.editDiscoveryRollout(rs=>{
    const i=rs.findIndex(r=>r.payload.type==='task_started'),turn=rs[i].payload.turn_id;
    const tool={type:'function',name:'inspect_entry',description:'Read a catalog entry',strict:false,defer_loading:true,
      parameters:{type:'object',properties:{target:{type:'string'}},required:['target'],additionalProperties:false}};
    const tools=kind==='empty'?[]:kind==='function'?[tool]:[{type:'namespace',name:'local_catalog',description:'Catalog definitions',tools:[tool]}];
    const shared={status:'completed',execution:'client',call_id:'fixture-discovery-call',internal_chat_message_metadata_passthrough:{turn_id:turn}};
    rs.splice(i+1,0,
      {timestamp:rs[i].timestamp,type:'response_item',payload:{...shared,type:'tool_search_call',id:'tsc_fixture',arguments:{query:'inspect catalog entries',limit:8}}},
      {timestamp:rs[i].timestamp,type:'response_item',payload:{...structuredClone(shared),type:'tool_search_output',id:'tso_fixture',tools}});
  });return f;
}
for(const [kind,failed]of [['namespace',false],['function',false],['empty',false],['namespace',true]])
test('client discovery history accepts paired '+kind+(failed?' in failed chain':''),async()=>{
  const f=clientDiscoveryHistoryFixture(kind,failed),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate]of [
  ['missing output',(c,o,rs)=>rs.splice(rs.indexOf(o),1)],
  ['orphan output',(c,o,rs)=>rs.splice(rs.indexOf(c),1)],
  ['duplicate call',(c,o,rs)=>rs.splice(rs.indexOf(c),0,structuredClone(c))],
  ['duplicate output',(c,o,rs)=>rs.splice(rs.indexOf(o),0,structuredClone(o))],
  ['output before call',(c,o,rs)=>{const i=rs.indexOf(c);rs.splice(i,2,o,c);}],
  ['wrong call ID',(c,o)=>o.payload.call_id='foreign'],
  ['business call ID',(c,o,rs)=>{c.payload.call_id=o.payload.call_id=rs.find(r=>r.payload.type==='function_call').payload.call_id;}],
  ['duplicate item ID',(c,o)=>o.payload.id=c.payload.id],
  ['blank item ID',c=>c.payload.id=''],
  ['server execution',c=>c.payload.execution='server'],
  ['output server execution',(c,o)=>o.payload.execution='server'],
  ['in progress call',c=>c.payload.status='in_progress'],
  ['failed output',(c,o)=>o.payload.status='failed'],
  ['call namespace',c=>c.payload.namespace='local_catalog'],
  ['call metadata missing',c=>delete c.payload.internal_chat_message_metadata_passthrough],
  ['cross turn output',(c,o)=>o.payload.internal_chat_message_metadata_passthrough.turn_id='foreign'],
  ['string arguments',c=>c.payload.arguments=JSON.stringify(c.payload.arguments)],
  ['blank query',c=>c.payload.arguments.query='  '],
  ['extra arguments',c=>c.payload.arguments.command='Write-Output wrong'],
  ['zero limit',c=>c.payload.arguments.limit=0],
  ['fraction limit',c=>c.payload.arguments.limit=1.5],
  ['over bound limit',c=>c.payload.arguments.limit=65],
  ['string tools',(c,o)=>o.payload.tools='not definitions'],
  ['unsupported tool type',(c,o)=>o.payload.tools[0].tools[0].type='custom'],
  ['nested namespace',(c,o)=>o.payload.tools[0].tools=[structuredClone(o.payload.tools[0])]],
  ['duplicate definitions',(c,o)=>o.payload.tools.push(structuredClone(o.payload.tools[0]))],
  ['no function name',(c,o)=>delete o.payload.tools[0].tools[0].name],
  ['string strict',(c,o)=>o.payload.tools[0].tools[0].strict='false'],
  ['invalid schema',(c,o)=>o.payload.tools[0].tools[0].parameters='{}'],
  ['execution field inside definition',(c,o)=>o.payload.tools[0].tools[0].arguments='{}'],
  ['extra output field',(c,o)=>o.payload.output='completed business work'],
  ['definition authorizes invocation',(c,o,rs)=>rs.splice(rs.indexOf(o)+1,0,{timestamp:o.timestamp,type:'response_item',payload:{type:'function_call',name:'inspect_entry',namespace:'local_catalog',call_id:'unbound-execution',arguments:'{}',internal_chat_message_metadata_passthrough:structuredClone(o.payload.internal_chat_message_metadata_passthrough)}})],
  ['after terminal',(c,o,rs)=>{rs.splice(rs.indexOf(c),2);const i=rs.findIndex(r=>r.payload.type==='task_complete');c.timestamp=o.timestamp=rs[i].timestamp;rs.splice(i+1,0,c,o);}],
  ['in verifier',(c,o,rs)=>{rs.splice(rs.indexOf(c),2);const i=rs.findLastIndex(r=>r.payload.type==='task_started');c.timestamp=o.timestamp=rs[i].timestamp;c.payload.internal_chat_message_metadata_passthrough.turn_id=o.payload.internal_chat_message_metadata_passthrough.turn_id=rs[i].payload.turn_id;rs.splice(i+1,0,c,o);}],
  ['pending across turns',(c,o,rs)=>{rs.splice(rs.indexOf(o),1);const i=rs.findLastIndex(r=>r.payload.type==='task_started');o.timestamp=rs[i].timestamp;rs.splice(i+1,0,o);}],
])test('client discovery history refuses '+name,async()=>{
  const f=clientDiscoveryHistoryFixture();f.editDiscoveryRollout(rs=>mutate(rs.find(r=>r.payload.type==='tool_search_call'),rs.find(r=>r.payload.type==='tool_search_output'),rs));
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// No shell execution: synthesize a partial literal write followed by an ended
// native read/write in the initial turn of the existing failed four-turn chain.
function nativePartialEffectFixture(file='retained.txt',value='generic retained value',exitCode=7,noNewline=true,base=()=>completedNativeCommandFixture(true,()=>repairOnlyFixture())) {
  const f=base(),d=new DatabaseSync(f.dbPath),id='history-0';
  f.editFailedRollout ??= f.editOrdinaryRollout;
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex'),at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const cwd=f.root,failed=id+'-partial-failure',call=failed+'-call',attempt=id+'-attempt',turn=id+'-turn';
  f.partialFile=path.join(cwd,file);fs.writeFileSync(f.partialFile,value+(noNewline?'':process.platform==='win32'?'\r\n':'\n'));
  d.prepare('UPDATE conversations SET cwd=? WHERE id=?').run(cwd,id);
  const original=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id+'-operation');
  const input={command:`Set-Content -LiteralPath '${file}' -Value '${value}'${noNewline?' -NoNewline':''}; Write-Output 'partial effect'; exit ${exitCode}`,workdir:cwd};
  const result={output:'partial effect\r\n',status:'failed',exitCode};
  const failedOp={...original,id:failed,input_json:JSON.stringify(input),canonical_input_hash:hash(JSON.stringify({command:input.command,workdir:cwd})),
    expected_effect_json:JSON.stringify({relayCallId:call}),output_json:JSON.stringify(result),output_hash:hash(JSON.stringify(result)),
    observed_effect_json:JSON.stringify({codexItemId:call,codexExecutionCommand:'pwsh partial fixture',nativeCommandResultObserved:true,appServerStatus:'failed',approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:turn}),
    status:'FAILED',safety_class:'VERIFIABLE_SIDE_EFFECT',created_at:at(.1),updated_at:at(.3),completed_at:null};
  failedOp.operation_key=id+'-step:shell_command:'+failedOp.canonical_input_hash;
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  put('mission_operations',failedOp);
  const tc=d.prepare('SELECT * FROM tool_calls WHERE id=?').get(id+'-tool');
  const out=d.prepare('SELECT * FROM tool_outputs WHERE id=?').get(id+'-output');
  const template=d.prepare("SELECT * FROM messages WHERE conversation_id=? AND event_type='TOOL_CALL'").get(id);
  let seq=d.prepare('SELECT max(seq) n FROM messages WHERE conversation_id=?').get(id).n;
  for(const [i,type]of ['TOOL_CALL','TOOL_OUTPUT'].entries())put('messages',{...template,id:failed+'-message-'+i,seq:++seq,event_type:type,item_id:'fixture-run:'+call,
    content:i?'partial effect\n':'pwsh partial fixture',metadata_json:JSON.stringify(i?{status:'failed',exitCode}:{name:'shell_command',status:'in_progress'}),created_at:at(i?.32:.21)});
  put('tool_calls',{...tc,id:failed+'-tool',message_id:failed+'-message-0',codex_item_id:'fixture-run:'+call,status:'failed',exit_code:exitCode,command:'pwsh partial fixture',started_at:at(.21),completed_at:at(.32)});
  put('tool_outputs',{...out,id:failed+'-output',tool_call_id:failed+'-tool',content:'partial effect\n',exit_code:exitCode,created_at:at(.32)});
  const states=[
    ['TOOL_DECISION',.1,{operationId:failed,operationKey:failedOp.operation_key,missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:'VERIFIABLE_SIDE_EFFECT',canonicalInputHash:failedOp.canonical_input_hash}],
    ['MISSION_STATE_CHANGE',.2,{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:failed,codexItemId:call}],
    ['TOOL_DISPATCHED',.3,{missionEvent:'NATIVE_COMMAND_RESULT_OBSERVED',operationId:failed,codexItemId:call,status:'FAILED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
    ['MISSION_STATE_CHANGE',.3,{missionEvent:'NATIVE_COMMAND_RESULT_COMMITTED',operationId:failed,status:'FAILED',outputHash:failedOp.output_hash,toolResultCommitted:true,authoritative:true}],
    ['MISSION_STATE_CHANGE',.31,{missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:failed,output_hash:failedOp.output_hash,failure_signature:file+':TOOL_EXECUTION_ERROR:WHOLE_FILE_REWRITE',same_thread_required:true,semantic_decision_owner:'CODEX'}],
  ];
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  for(const [i,[event,time,state]]of states.entries()){const raw=JSON.stringify(state);cps.push({id:failed+'-cp-'+i,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_id:failed,event_type:event,state_json:raw,state_hash:hash(raw),created_at:at(time),fencing_token:0});}
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||(a.sequence??Infinity)-(b.sequence??Infinity));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  for(const [i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const raw=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload:raw,payload_hash:hash(raw),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(raw);previous=hash(raw);}
  d.prepare('UPDATE missions SET last_checkpoint_seq=(SELECT MAX(sequence) FROM mission_checkpoints WHERE mission_id=?) WHERE id=?').run(id,id);
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call'),0,
    {timestamp:at(.15),type:'response_item',payload:{type:'function_call',name:'shell_command',call_id:call,arguments:JSON.stringify(input),internal_chat_message_metadata_passthrough:{turn_id:turn}}},
    {timestamp:at(.25),type:'response_item',payload:{type:'function_call_output',call_id:call,output:`Exit code: ${exitCode}\nWall time: 0.1 seconds\nOutput:\npartial effect\r\n`,internal_chat_message_metadata_passthrough:{turn_id:turn}}}));
  f.editSideOperation=(operationId,edit)=>{const d=new DatabaseSync(f.dbPath),o=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(operationId);
    const data={input:JSON.parse(o.input_json),observed:JSON.parse(o.observed_effect_json),output:JSON.parse(o.output_json),safety:o.safety_class};edit(data);
    const input=JSON.stringify(Object.fromEntries(Object.entries(data.input).sort(([a],[b])=>a.localeCompare(b)))),ih=hash(input),output=JSON.stringify(data.output),oh=hash(output),key=o.step_id+':'+o.tool_name+':'+ih;
    d.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=?,observed_effect_json=?,output_json=?,output_hash=?,safety_class=? WHERE id=?')
      .run(input,ih,key,JSON.stringify(data.observed),output,oh,data.safety,operationId);
    for(const c of d.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id)){const s=JSON.parse(c.state_json);
      if(c.operation_id===operationId){if(s.missionEvent==='TOOL_PREPARED'){s.operationKey=key;s.canonicalInputHash=ih;s.safetyClass=data.safety;}
        if(s.outputHash)s.outputHash=oh;if(s.output_hash)s.output_hash=oh;}
      if(s.envelope?.completedEvidence)for(const e of s.envelope.completedEvidence)if(e.operationId===operationId){e.inputHash=ih;e.outputHash=oh;}
      const raw=JSON.stringify(s);d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);}
    d.close();f.editFailedRollout(rs=>{const relay=JSON.parse(o.expected_effect_json).relayCallId;rs.find(r=>r.payload.call_id===relay&&r.payload.type==='function_call').payload.arguments=JSON.stringify(data.input);});
  };
  f.editSideCheckpoint=(index,edit)=>{const d=new DatabaseSync(f.dbPath),c=d.prepare('SELECT * FROM mission_checkpoints WHERE id=?').get(failed+'-cp-'+index),s=JSON.parse(c.state_json);edit(s);const raw=JSON.stringify(s);d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);d.close();};
  f.failedSideId=failed;f.failedSideCall=call;
  f.editSideOperation(id+'-operation',s=>{s.safety='VERIFIABLE_SIDE_EFFECT';s.input={command:`$value = Get-Content -LiteralPath '${file}' -Raw; Write-Output $value`,workdir:cwd};});
  // Moving the original command into the initial turn changes which completed
  // results existed at each repair. Rebuild the synthetic envelope projection.
  const finalDb=new DatabaseSync(f.dbPath);
  for(const c of finalDb.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id)) {
    const s=JSON.parse(c.state_json);if(s.missionEvent!=='VERIFY_GAP_REPAIR_STARTED')continue;
    s.envelope.completedEvidence=finalDb.prepare("SELECT * FROM mission_operations WHERE mission_id=? AND status='COMPLETED' AND completed_at<=?").all(id,c.created_at)
      .map(o=>({operationId:o.id,toolName:o.tool_name,inputHash:o.canonical_input_hash,outputHash:o.output_hash,trustedForVerification:true}));
    const raw=JSON.stringify(s);finalDb.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
  }
  finalDb.close();
  return f;
}
for(const [file,value,code,nl]of [['retained.txt','generic retained value',7,true],['另一个.txt','不同内容 ',19,true],['newline.txt','newline content',3,false]])
test('native partial effect retains failed outcome and exact file '+file,async()=>{
  const f=nativePartialEffectFixture(file,value,code,nl),pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
  assert.deepEqual({...d.prepare('SELECT status,dispatch_started_at,completed_at FROM mission_operations WHERE id=?').get(f.failedSideId)},{status:'FAILED',dispatch_started_at:null,completed_at:null});d.close();
});
for(const [name,mutate]of [
  ['unknown',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-partial-failure'")],
  ['legacy cancellation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='CANCELLED' WHERE id='history-0-partial-failure'")],
  ['non-idempotent',f=>f.editSideOperation(f.failedSideId,s=>s.safety='NON_IDEMPOTENT_SIDE_EFFECT')],
  ['extra write',f=>f.editSideOperation(f.failedSideId,s=>s.input.command+='; Remove-Item other.txt')],
  ['nonliteral value',f=>f.editSideOperation(f.failedSideId,s=>s.input.command=s.input.command.replace("'generic retained value'",'$value'))],
  ['path escape',f=>f.editSideOperation(f.failedSideId,s=>s.input.command=s.input.command.replace("'retained.txt'","'../retained.txt'"))],
  ['device path',f=>f.editSideOperation(f.failedSideId,s=>s.input.command=s.input.command.replace("'retained.txt'","'NUL.txt'"))],
  ['wrong exit',f=>f.editSideOperation(f.failedSideId,s=>s.input.command=s.input.command.replace('exit 7','exit 8'))],
  ['wrong cwd',f=>f.editSideOperation(f.failedSideId,s=>s.input.workdir=path.dirname(f.root))],
  ['foreign native turn',f=>f.editSideOperation(f.failedSideId,s=>s.observed.codexTurnId='other')],
  ['missing lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt'")],
  ['missing native commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-partial-failure-cp-3'")],
  ['invented approval',f=>f.editSideCheckpoint(2,s=>s.approvalRequestObserved=true)],
  ['non-authoritative commit',f=>f.editSideCheckpoint(3,s=>s.authoritative=false)],
  ['policy retries',f=>f.editSideCheckpoint(4,s=>s.result='RETRY_ALLOWED')],
  ['readonly policy mismatch',f=>f.editSideCheckpoint(4,s=>s.failure_signature='retained.txt:TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION')],
  ['missing read anchor',f=>f.editSideOperation('history-0-operation',s=>s.input.command='Write-Output not_a_read')],
  ['conditional read',f=>f.editSideOperation('history-0-operation',s=>s.input.command='if($false){'+s.input.command+'}')],
  ['read after mutation',f=>f.editSideOperation('history-0-operation',s=>s.input.command='Set-Content other.txt other; '+s.input.command)],
  ['read wrong cwd',f=>f.editSideOperation('history-0-operation',s=>s.input.workdir=path.dirname(f.root))],
  ['read wrong file',f=>f.editSideOperation('history-0-operation',s=>s.input.command=s.input.command.replace('retained.txt','other.txt'))],
  ['current bytes changed',f=>fs.writeFileSync(f.partialFile,'different')],
  ['CLI failure exit altered',f=>f.editFailedRollout(rs=>{const p=rs.find(r=>r.payload.call_id===f.failedSideCall&&r.payload.type==='function_call_output').payload;p.output=p.output.replace('Exit code: 7','Exit code: 0');})],
  ['CLI failure output missing',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id===f.failedSideCall&&r.payload.type==='function_call_output'),1))],
  ['UI claims success',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0 WHERE id='history-0-partial-failure-tool'")],
])test('native partial effect refuses '+name,async()=>{
  const f=nativePartialEffectFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Old native ingress did not carry item cwd. Only a strictly bound historical
// turn_context may supply an omitted workdir; the mutable conversation is not
// evidence on its own. No retained commands are executed by these fixtures.
// A failed process command may have effects even if its failure annotation was
// READ_ONLY_INSPECTION. These are retained bytes, never executed fixture text.
function initialProviderSideFailureFixture(omitted=true,followup=false) {
  const base=()=>{const f=initialProviderFailureFixture();f.editFailedRollout=edit=>f.editRollout(0,edit);return f;};
  const f=nativePartialEffectFixture('provider-partial.txt','unverified partial bytes',7,true,base);
  f.editSideOperation(f.failedSideId,s=>{
    s.input={command:"Get-Content input.txt; Set-Content partial.txt 'partial'; throw 'failed after write'",...(omitted?{}:{workdir:f.root})};
    s.observed.codexExecutionCwd=f.root;
  });
  f.editSideOperation('history-0-operation',s=>{
    s.safety=followup?'VERIFIABLE_SIDE_EFFECT':'READ_ONLY';
    s.input={command:followup?"Set-Content partial.txt 'changed after failure'":'Get-Content partial.txt',...(omitted?{}:{workdir:f.root})};
    s.observed.codexExecutionCwd=f.root;
  });
  f.editFailedRollout(rs=>{
    rs.find(r=>r.type==='session_meta').payload.cwd=f.root;
    rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn').payload.cwd=f.root;
  });
  return f;
}
for(const omitted of [false,true])for(const followup of [false,true])
test(`provider-failed side-effect retains results only omitted=${omitted} followup=${followup}`,()=>{
  const f=initialProviderSideFailureFixture(omitted,followup),pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
    assert.deepEqual({...db.prepare('SELECT status,safety_class,dispatch_started_at,completed_at FROM mission_operations WHERE id=?').get(f.failedSideId)},
      {status:'FAILED',safety_class:'VERIFIABLE_SIDE_EFFECT',dispatch_started_at:null,completed_at:null});
    assert.equal(db.prepare('SELECT count(*) n FROM approval_requests').get().n,0);
  }finally{db.close();}
});
for(const [name,edit]of [
  ['unknown failure',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-partial-failure'")],
  ['active attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt'")],
  ['missing failed cwd',f=>f.editSideOperation(f.failedSideId,s=>{delete s.observed.codexExecutionCwd;})],
  ['foreign failed cwd',f=>f.editSideOperation(f.failedSideId,s=>s.input.workdir=path.dirname(f.root))],
  ['extra failed argument',f=>f.editSideOperation(f.failedSideId,s=>s.input.environment_id='other')],
  ['foreign failed turn',f=>f.editSideOperation(f.failedSideId,s=>s.observed.codexTurnId='other')],
  ['approval granted',f=>f.editSideCheckpoint(2,s=>s.dispatchAuthorizationGranted=true)],
  ['missing commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-partial-failure-cp-3'")],
  ['policy retries',f=>f.editSideCheckpoint(4,s=>s.result='RETRY_ALLOWED')],
  ['empty annotation',f=>f.editSideCheckpoint(4,s=>s.failure_signature='')],
  ['checkpoint foreign fence',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=9 WHERE id='history-0-partial-failure-cp-3'")],
  ['missing session cwd',f=>f.editFailedRollout(rs=>{delete rs[0].payload.cwd;})],
  ['missing turn cwd',f=>f.editFailedRollout(rs=>{delete rs.find(r=>r.type==='turn_context').payload.cwd;})],
  ['missing raw result',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id===f.failedSideCall&&r.payload.type==='function_call_output'),1))],
  ['CLI wrong namespace',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.call_id===f.failedSideCall).payload.namespace='foreign')],
  ['CLI zero exit',f=>f.editFailedRollout(rs=>{const p=rs.find(r=>r.payload.call_id===f.failedSideCall&&r.payload.type==='function_call_output').payload;p.output=p.output.replace('Exit code: 7','Exit code: 0');})],
  ['UI success substituted',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0 WHERE id='history-0-partial-failure-tool'")],
  ['missing terminal',f=>f.editFailedRollout(rs=>rs.pop())],
  ['successful terminal',f=>f.editFailedRollout(rs=>{rs.at(-1).payload.error=null;rs.at(-1).payload.last_agent_message='done';})],
  ['different terminal',f=>f.editFailedRollout(rs=>rs.at(-1).payload.error.message+=' different')],
  ['aborted terminal',f=>f.editFailedRollout(rs=>{rs.at(-1).payload={type:'turn_aborted',turn_id:'history-0-turn',reason:'interrupted'};})],
  ['missing successor cwd',f=>f.editSideOperation('history-0-operation',s=>{delete s.observed.codexExecutionCwd;})],
  ['foreign successor cwd',f=>f.editSideOperation('history-0-operation',s=>s.input.workdir=path.dirname(f.root))],
  ['extra successor argument',f=>f.editSideOperation('history-0-operation',s=>s.input.environment_id='other')],
  ['unknown successor',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
])test('provider-failed side-effect refuses '+name,()=>{
  const f=initialProviderSideFailureFixture(true,true);edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options),/Abandoned runtime recovery refused/);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function closedFailedProcessResultFixture(omitCwd=false,chain='closed') {
  const f=chain==='repair'?nativePartialEffectFixture():closedVerifierNativeFixture(true);
  f.editSideOperation(f.failedSideId,s=>{
    s.input={command:"$p = Start-Process python -PassThru; [IO.File]::ReadAllText('service.log'); [IO.File]::WriteAllText('result.json', $text)",timeout_ms:20000,...(omitCwd?{}:{workdir:f.root})};
    s.observed.codexExecutionCwd=f.root;
  });
  f.editSideCheckpoint(4,s=>s.failure_signature='service.log:TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION');
  // Later reads do not settle the earlier process outcome.
  f.editSideOperation('history-0-operation',s=>{s.safety='READ_ONLY';});
  f.editFailedRollout(rs=>{
    rs.find(r=>r.type==='session_meta').payload.cwd=f.root;
    rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn').payload.cwd=f.root;
  });
  return f;
}
for(const chain of ['closed','repair'])for(const omitted of [false,true])test(chain+' failed process result is retained without effect verification omitted='+omitted,()=>{
  const f=closedFailedProcessResultFixture(omitted,chain),pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
    assert.deepEqual({...db.prepare('SELECT status,safety_class,dispatch_started_at,completed_at FROM mission_operations WHERE id=?').get(f.failedSideId)},
      {status:'FAILED',safety_class:'VERIFIABLE_SIDE_EFFECT',dispatch_started_at:null,completed_at:null});
    assert.equal(db.prepare('SELECT count(*) n FROM approval_requests').get().n,0);
  }finally{db.close();}
});
for(const chain of ['closed','repair'])for(const [name,edit]of [
  ['result unknown',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-partial-failure'")],
  ['missing observed cwd',f=>f.editSideOperation(f.failedSideId,s=>{delete s.observed.codexExecutionCwd;})],
  ['foreign cwd',f=>f.editSideOperation(f.failedSideId,s=>s.input.workdir=path.dirname(f.root))],
  ['extra argument',f=>f.editSideOperation(f.failedSideId,s=>s.input.environment_id='foreign')],
  ['invalid timeout',f=>f.editSideOperation(f.failedSideId,s=>s.input.timeout_ms='20000')],
  ['approval granted',f=>f.editSideCheckpoint(2,s=>s.dispatchAuthorizationGranted=true)],
  ['missing commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-partial-failure-cp-3'")],
  ['non-authoritative commit',f=>f.editSideCheckpoint(3,s=>s.authoritative=false)],
  ['policy retries',f=>f.editSideCheckpoint(4,s=>s.result='RETRY_ALLOWED')],
  ['empty annotation',f=>f.editSideCheckpoint(4,s=>s.failure_signature='')],
  ['checkpoint foreign fence',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=9 WHERE id='history-0-partial-failure-cp-3'")],
  ['wrong call id',f=>f.editSideOperation(f.failedSideId,s=>s.observed.codexItemId='other')],
  ['wrong turn',f=>f.editSideOperation(f.failedSideId,s=>s.observed.codexTurnId='other')],
  ['wrong CLI namespace',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.call_id===f.failedSideCall).payload.namespace='foreign')],
  ['CLI output missing',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id===f.failedSideCall&&r.payload.type==='function_call_output'),1))],
  ['CLI exit zero',f=>f.editFailedRollout(rs=>{const r=rs.find(r=>r.payload.call_id===f.failedSideCall&&r.payload.type==='function_call_output');r.payload.output=r.payload.output.replace('Exit code: 7','Exit code: 0');})],
  ['UI claims success',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed' WHERE id='history-0-partial-failure-tool'")],
  ['restart dispatched',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='sent' WHERE id='history-0-attempt-2'")],
  ['active initial turn',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt'")],
  ['missing raw terminal',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='task_complete'),1))],
  ['missing session cwd',f=>f.editFailedRollout(rs=>{delete rs.find(r=>r.type==='session_meta').payload.cwd;})],
  ['missing turn context cwd',f=>f.editFailedRollout(rs=>{delete rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn').payload.cwd;})],
])test(chain+' failed process result refuses '+name,()=>{
  const f=closedFailedProcessResultFixture(true,chain);edit(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options),/Abandoned runtime recovery refused/);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function failedProcessSuccessorFixture(omitted=false) {
  const f=closedFailedProcessResultFixture(false,'repair');
  f.editSideOperation('history-0-operation',s=>{
    s.safety='VERIFIABLE_SIDE_EFFECT';
    s.input={command:"$p = Start-Process python -PassThru; $p.WaitForExit(); [IO.File]::WriteAllText('result.json', 'recorded')",timeout_ms:20000,...(omitted?{}:{workdir:f.root})};
    s.observed.codexExecutionCwd=f.root;
  });return f;
}
for(const omitted of [false,true])test('failed process successor retains ended result only omitted='+omitted,()=>{
  const f=failedProcessSuccessorFixture(omitted),pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
    assert.equal(db.prepare('SELECT status FROM mission_operations WHERE id=?').get(f.failedSideId).status,'FAILED');
    assert.equal(db.prepare("SELECT safety_class FROM mission_operations WHERE id='history-0-operation'").get().safety_class,'VERIFIABLE_SIDE_EFFECT');
  }finally{db.close();}
});
for(const [name,edit]of [
  ['no retained failed outcome',f=>f.editSideOperation(f.failedSideId,s=>s.safety='READ_ONLY')],
  ['missing cwd',f=>f.editSideOperation('history-0-operation',s=>{delete s.observed.codexExecutionCwd;})],
  ['foreign cwd',f=>f.editSideOperation('history-0-operation',s=>s.input.workdir=path.dirname(f.root))],
  ['extra argument',f=>f.editSideOperation('history-0-operation',s=>s.input.environment_id='foreign')],
  ['invalid timeout',f=>f.editSideOperation('history-0-operation',s=>s.input.timeout_ms=-1)],
  ['unknown result',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-operation'")],
  ['different call id',f=>f.editSideOperation('history-0-operation',s=>s.observed.codexItemId='foreign')],
  ['different turn',f=>f.editSideOperation('history-0-operation',s=>s.observed.codexTurnId='foreign')],
  ['invented approval',f=>f.editSideOperation('history-0-operation',s=>s.observed.approvalRequestObserved=true)],
  ['CLI missing result',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-call'&&r.payload.type==='function_call_output'),1))],
  ['CLI wrong namespace',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.call_id==='history-0-call').payload.namespace='foreign')],
  ['CLI wrong result',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.call_id==='history-0-call'&&r.payload.type==='function_call_output').payload.output='Exit code: 0\nWall time: 0.1 seconds\nOutput:\nother')],
])test('failed process successor refuses '+name,()=>{
  const f=failedProcessSuccessorFixture(true);edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options),/Abandoned runtime recovery refused/);f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function nativeHistoryCwdFixture(omit='both') {
  const f=nativePartialEffectFixture();
  if(omit!=='read')f.editSideOperation(f.failedSideId,s=>{delete s.input.workdir;});
  if(omit!=='failed')f.editSideOperation('history-0-operation',s=>{delete s.input.workdir;});
  f.editFailedRollout(rs=>{
    rs.find(r=>r.type==='session_meta').payload.cwd=f.root;
    const context=rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn');
    assert(context);context.payload.cwd=f.root;
  });
  f.editCwdContext=edit=>f.editFailedRollout(rs=>edit(rs,rs.find(r=>r.type==='turn_context')));
  return f;
}
for(const omit of ['both','failed','read'])test('native history cwd binds omitted '+omit,async()=>{
  const f=nativeHistoryCwdFixture(omit),pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
  for(const id of [f.failedSideId,'history-0-operation']){
    const o=d.prepare('SELECT input_json,dispatch_started_at,status FROM mission_operations WHERE id=?').get(id);
    assert.equal(o.dispatch_started_at,null);if(omit==='both'||(omit==='failed')===(id===f.failedSideId))assert(!Object.hasOwn(JSON.parse(o.input_json),'workdir'));
    if(id===f.failedSideId)assert.equal(o.status,'FAILED');
  }d.close();
});
for(const [name,mutate]of [
  ['context missing',f=>f.editCwdContext((rs,r)=>rs.splice(rs.indexOf(r),1))],
  ['session cwd missing',f=>f.editFailedRollout(rs=>{delete rs.find(r=>r.type==='session_meta').payload.cwd;})],
  ['session cwd relative',f=>f.editFailedRollout(rs=>rs.find(r=>r.type==='session_meta').payload.cwd='relative')],
  ['session cwd conflict',f=>f.editFailedRollout(rs=>rs.find(r=>r.type==='session_meta').payload.cwd=path.dirname(f.root))],
  ['context cwd missing',f=>f.editCwdContext((rs,r)=>{delete r.payload.cwd;})],
  ['context cwd relative',f=>f.editCwdContext((rs,r)=>r.payload.cwd='relative')],
  ['context cwd conflict',f=>f.editCwdContext((rs,r)=>r.payload.cwd=path.dirname(f.root))],
  ['context foreign turn',f=>f.editCwdContext((rs,r)=>r.payload.turn_id='foreign')],
  ['context duplicate',f=>f.editCwdContext((rs,r)=>rs.splice(rs.indexOf(r)+1,0,structuredClone(r)))],
  ['context after first call',f=>f.editCwdContext((rs,r)=>{rs.splice(rs.indexOf(r),1);const i=rs.findIndex(v=>v.payload.type==='function_call');r.timestamp=rs[i].timestamp;rs.splice(i+1,0,r);})],
  ['context in later turn',f=>f.editCwdContext((rs,r)=>{rs.splice(rs.indexOf(r),1);const i=rs.findIndex(v=>v.payload.type==='task_started'&&v.payload.turn_id==='history-0-turn-1');r.timestamp=rs[i].timestamp;r.payload.turn_id='history-0-turn-1';rs.splice(i+1,0,r);})],
  ['conversation cwd changed',f=>{const d=new DatabaseSync(f.dbPath);d.prepare("UPDATE conversations SET cwd=? WHERE id='history-0'").run(path.dirname(f.root));d.close();}],
  ['observed cwd conflict',f=>f.editSideOperation(f.failedSideId,s=>s.observed.codexExecutionCwd=path.dirname(f.root))],
  ['read observed cwd conflict',f=>f.editSideOperation('history-0-operation',s=>s.observed.codexExecutionCwd=path.dirname(f.root))],
  ['explicit empty workdir',f=>f.editSideOperation(f.failedSideId,s=>s.input.workdir='')],
  ['explicit null workdir',f=>f.editSideOperation(f.failedSideId,s=>s.input.workdir=null)],
  ['explicit relative workdir',f=>f.editSideOperation(f.failedSideId,s=>s.input.workdir='.')],
  ['foreign environment argument',f=>f.editSideOperation(f.failedSideId,s=>s.input.environment_id='foreign')],
  ['CLI arguments mutated',f=>f.editFailedRollout(rs=>{const p=rs.find(r=>r.payload.call_id===f.failedSideCall&&r.payload.type==='function_call').payload;p.arguments=JSON.stringify({...JSON.parse(p.arguments),workdir:f.root});})],
  ['current effect changed',f=>fs.writeFileSync(f.partialFile,'wrong')],
])test('native history cwd refuses '+name,async()=>{
  const f=nativeHistoryCwdFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// A separate native read can resolve the bounded failed file outcome before
// another already-ended command. Do not execute or evaluate either command.
function nativeSplitEffectFixture(omitted=false,file='retained.txt',value='generic retained value',followupTime=.6,base=()=>nativePartialEffectFixture(file,value)) {
  const f=base(),d=new DatabaseSync(f.dbPath),id='history-0';
  f.editSideOperation('history-0-operation',s=>s.safety='READ_ONLY');
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex'),at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const op=id+'-followup',call=op+'-call',native='pwsh separate result fixture';
  const source=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id+'-operation');
  const input={command:"$value = 4 + 9; Set-Content -LiteralPath 'separate.txt' -Value $value -NoNewline; Get-Content -LiteralPath 'separate.txt' -Raw",workdir:f.root};
  const ih=hash(JSON.stringify(input)),output={output:'13\r\n',status:'completed',exitCode:0},oh=hash(JSON.stringify(output));
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  put('mission_operations',{...source,id:op,operation_key:id+'-step:shell_command:'+ih,canonical_input_hash:ih,input_json:JSON.stringify(input),
    expected_effect_json:JSON.stringify({relayCallId:call}),safety_class:'VERIFIABLE_SIDE_EFFECT',output_json:JSON.stringify(output),output_hash:oh,
    observed_effect_json:JSON.stringify({codexItemId:call,codexExecutionCommand:native,nativeCommandResultObserved:true,appServerStatus:'completed',approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:id+'-turn'}),
    created_at:at(followupTime),updated_at:at(followupTime),completed_at:at(followupTime)});
  const tc=d.prepare("SELECT * FROM tool_calls WHERE id='history-0-tool'").get(),to=d.prepare("SELECT * FROM tool_outputs WHERE id='history-0-output'").get();
  const msg=d.prepare("SELECT * FROM messages WHERE conversation_id=? AND event_type='TOOL_CALL'").get(id);let seq=d.prepare('SELECT max(seq) n FROM messages WHERE conversation_id=?').get(id).n;
  for(const [i,event]of ['TOOL_CALL','TOOL_OUTPUT'].entries())put('messages',{...msg,id:op+'-message-'+i,seq:++seq,event_type:event,item_id:'fixture-run:'+call,role:'tool',
    content:i?'13\n':native,metadata_json:JSON.stringify(i?{status:'completed',exitCode:0}:{name:'shell_command',status:'in_progress'}),created_at:at(followupTime)});
  put('tool_calls',{...tc,id:op+'-tool',message_id:op+'-message-0',codex_item_id:'fixture-run:'+call,command:native,status:'completed',exit_code:0,started_at:at(followupTime),completed_at:at(followupTime)});
  put('tool_outputs',{...to,id:op+'-output',tool_call_id:op+'-tool',content:'13\n',exit_code:0,created_at:at(followupTime)});
  const states=[['TOOL_DECISION',{operationId:op,operationKey:id+'-step:shell_command:'+ih,missionEvent:'TOOL_PREPARED',toolName:'shell_command',safetyClass:'VERIFIABLE_SIDE_EFFECT',canonicalInputHash:ih}],
    ['MISSION_STATE_CHANGE',{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}],
    ['TOOL_DISPATCHED',{missionEvent:'NATIVE_COMMAND_RESULT_OBSERVED',operationId:op,codexItemId:call,status:'COMPLETED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
    ['TOOL_COMPLETED',{missionEvent:'NATIVE_COMMAND_RESULT_COMMITTED',operationId:op,status:'COMPLETED',outputHash:oh,toolResultCommitted:true,authoritative:true}]];
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  for(const [i,[event,state]]of states.entries()){const raw=JSON.stringify(state);cps.push({id:op+'-cp-'+i,mission_id:id,step_id:id+'-step',attempt_id:id+'-attempt',operation_id:op,event_type:event,state_json:raw,state_hash:hash(raw),created_at:at(followupTime),fencing_token:0});}
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||(a.sequence??Infinity)-(b.sequence??Infinity));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const journal=[];
  for(const [i,c]of cps.entries()){
    const s=JSON.parse(c.state_json);if(s.missionEvent==='VERIFY_GAP_REPAIR_STARTED')s.envelope.completedEvidence=d.prepare("SELECT * FROM mission_operations WHERE mission_id=? AND status='COMPLETED' AND completed_at<=?").all(id,c.created_at)
      .map(o=>({operationId:o.id,toolName:o.tool_name,inputHash:o.canonical_input_hash,outputHash:o.output_hash,trustedForVerification:true}));
    c.sequence=i+1;c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);put('mission_checkpoints',c);
    const raw=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload:raw,payload_hash:hash(raw),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});journal.push(raw);previous=hash(raw);
  }
  d.prepare('UPDATE missions SET last_checkpoint_seq=(SELECT MAX(sequence) FROM mission_checkpoints WHERE mission_id=?) WHERE id=?').run(id,id);d.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='task_complete'),0,
    {timestamp:at(followupTime),type:'response_item',payload:{type:'function_call',name:'shell_command',call_id:call,arguments:JSON.stringify(input),internal_chat_message_metadata_passthrough:{turn_id:id+'-turn'}}},
    {timestamp:at(followupTime),type:'response_item',payload:{type:'function_call_output',call_id:call,output:'Exit code: 0\nWall time: 0.1 seconds\nOutput:\n13\r\n',internal_chat_message_metadata_passthrough:{turn_id:id+'-turn'}}}));
  f.followupId=op;f.followupCall=call;
  if(omitted){for(const o of [f.failedSideId,'history-0-operation',op])f.editSideOperation(o,s=>{delete s.input.workdir;});
    f.editFailedRollout(rs=>{rs.find(r=>r.type==='session_meta').payload.cwd=f.root;rs.find(r=>r.type==='turn_context').payload.cwd=f.root;});}
  return f;
}
for(const [omitted,file,value]of [[false,'retained.txt','generic retained value'],[true,'另一个.txt','另一内容']])test('native split effect retains separate read and result '+file,async()=>{
  const f=nativeSplitEffectFixture(omitted,file,value),pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
  assert.equal(d.prepare('SELECT status FROM mission_operations WHERE id=?').get(f.failedSideId).status,'FAILED');
  assert.deepEqual({...d.prepare('SELECT status,safety_class,dispatch_started_at FROM mission_operations WHERE id=?').get(f.followupId)},{status:'COMPLETED',safety_class:'VERIFIABLE_SIDE_EFFECT',dispatch_started_at:null});d.close();
});
test('native split effect refuses read not completed before followup',async()=>{
  const f=nativeSplitEffectFixture(false,'retained.txt','generic retained value',.4);
  const pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options),/native partial effect preceding completed read/);
  f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,mutate]of [
  ['missing read',f=>f.editSideOperation('history-0-operation',s=>s.input.command='Write-Output no_read')],
  ['conditional read',f=>f.editSideOperation('history-0-operation',s=>s.input.command='if ($false) {'+s.input.command+'}')],
  ['read wrong file',f=>f.editSideOperation('history-0-operation',s=>s.input.command=s.input.command.replace('retained.txt','elsewhere.txt'))],
  ['read cwd mismatch',f=>f.editSideOperation('history-0-operation',s=>s.input.workdir=path.dirname(f.root))],
  ['followup cwd mismatch',f=>f.editSideOperation(f.followupId,s=>s.input.workdir=path.dirname(f.root))],
  ['followup native cwd mismatch',f=>f.editSideOperation(f.followupId,s=>s.observed.codexExecutionCwd=path.dirname(f.root))],
  ['read nonzero',f=>f.editSideOperation('history-0-operation',s=>s.output.exitCode=1)],
  ['followup nonzero',f=>f.editSideOperation(f.followupId,s=>s.output.exitCode=1)],
  ['uncommitted read',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['uncommitted followup',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-followup-cp-3'")],
  ['followup foreign native turn',f=>f.editSideOperation(f.followupId,s=>s.observed.codexTurnId='foreign')],
  ['non-idempotent followup',f=>f.editSideOperation(f.followupId,s=>s.safety='NON_IDEMPOTENT_SIDE_EFFECT')],
  ['unknown followup',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-followup'")],
  ['prepared followup',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-followup'")],
  ['repair turn attribution',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-1' WHERE id='history-0-followup'")],
  ['read missing CLI output',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-call'&&r.payload.type==='function_call_output'),1))],
  ['followup missing CLI output',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id===f.followupCall&&r.payload.type==='function_call_output'),1))],
  ['followup altered CLI result',f=>f.editFailedRollout(rs=>{rs.find(r=>r.payload.call_id===f.followupCall&&r.payload.type==='function_call_output').payload.output+='wrong';})],
  ['failed current bytes changed',f=>fs.writeFileSync(f.partialFile,'wrong')],
])test('native split effect refuses '+name,async()=>{
  const f=nativeSplitEffectFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

// Ordinary completion retains a failed write, a separate read and an ended
// followup, without manufacturing a repair attempt or changing FAILED to success.
function ordinaryPartialEffectFixture(file='retained.txt',value='generic retained value',noNewline=false,omitted=false,followupTime=.6) {
  const f=nativeSplitEffectFixture(omitted,file,value,followupTime,
    ()=>nativePartialEffectFixture(file,value,7,noNewline,()=>ordinaryNativeCompletionFixture()));
  f.refreshOrdinarySummary=()=>{
    const d=new DatabaseSync(f.dbPath),ops=d.prepare("SELECT * FROM mission_operations WHERE mission_id='history-0' ORDER BY rowid").all();d.close();
    const keys=ops.map(o=>o.operation_key),last=ops.filter(o=>o.status==='COMPLETED').at(-1);
    f.editCompletionSummary(s=>Object.assign(s,{terminalOperationKeyCount:keys.length,terminalOperationKeys:keys,
      terminalOperationKeysSha256:require('node:crypto').createHash('sha256').update(JSON.stringify(keys)).digest('hex'),
      lastSuccessfulToolOperationId:last.id,lastSuccessfulToolOutputHash:last.output_hash,lastSuccessfulToolOutput:JSON.parse(last.output_json)}));
  };
  const edit=f.editSideOperation;f.editSideOperation=(id,mutate)=>{edit(id,mutate);f.refreshOrdinarySummary();};
  for(const id of [f.failedSideId,'history-0-operation',f.followupId])f.editSideOperation(id,s=>s.observed.codexExecutionCwd=f.root);
  return f;
}
for(const [file,value,nl,omitted]of [['retained.txt','generic retained value',false,false],['另一文件.txt','另一结果 ',true,true]])
test('ordinary partial effect retains failed outcome with two actual turns '+file,async()=>{
  const f=ordinaryPartialEffectFixture(file,value,nl,omitted),pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'COMPLETED');
  assert.equal(d.prepare("SELECT count(*) n FROM mission_attempts WHERE mission_id='history-0'").get().n,2);
  assert.deepEqual({...d.prepare('SELECT status,dispatch_started_at,completed_at FROM mission_operations WHERE id=?').get(f.failedSideId)},
    {status:'FAILED',dispatch_started_at:null,completed_at:null});d.close();
});
for(const [name,mutate]of [
  ['missing verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE mission_id='history-0'")],
  ['verifier failed',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='FAILED_RECOVERABLE' WHERE id='history-0-attempt-2'")],
  ['verifier tool attribution',f=>f.update(f.dbPath,"UPDATE mission_operations SET attempt_id='history-0-attempt-2' WHERE id='history-0-followup'")],
  ['missing candidate',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-candidate'")],
  ['summary forged',f=>f.editCompletionSummary(s=>s.lastSuccessfulToolOutputHash='wrong')],
  ['dispatch not drained',f=>f.editSuccessfulDispatch(h=>h[3].evidence.streamDrained=false)],
  ['unknown failed write',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-partial-failure'")],
  ['failed write changed to success',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='COMPLETED' WHERE id='history-0-partial-failure'")],
  ['failed exit mismatch',f=>f.editSideOperation(f.failedSideId,s=>s.output.exitCode=8)],
  ['extra write',f=>f.editSideOperation(f.failedSideId,s=>s.input.command+='; Remove-Item another.txt')],
  ['failed cwd mismatch',f=>f.editSideOperation(f.failedSideId,s=>s.observed.codexExecutionCwd=path.dirname(f.root))],
  ['failed commit missing',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-partial-failure-cp-3'")],
  ['invented approval',f=>f.editSideCheckpoint(2,s=>s.approvalRequestObserved=true)],
  ['wrong failure policy',f=>f.editSideCheckpoint(4,s=>s.failure_signature='file:TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION')],
  ['missing read',f=>f.editSideOperation('history-0-operation',s=>s.input.command='Write-Output no_read')],
  ['conditional read',f=>f.editSideOperation('history-0-operation',s=>s.input.command='if ($false) {'+s.input.command+'}')],
  ['read wrong file',f=>f.editSideOperation('history-0-operation',s=>s.input.command=s.input.command.replace('retained.txt','different.txt'))],
  ['read failed',f=>f.editSideOperation('history-0-operation',s=>s.output.exitCode=1)],
  ['uncommitted read',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-operation-native-cp-3'")],
  ['followup wrong cwd',f=>f.editSideOperation(f.followupId,s=>s.input.workdir=path.dirname(f.root))],
  ['followup non-idempotent',f=>f.editSideOperation(f.followupId,s=>s.safety='NON_IDEMPOTENT_SIDE_EFFECT')],
  ['followup unknown',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-followup'")],
  ['followup commit missing',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-followup-cp-3'")],
  ['CLI failed result changed',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.call_id===f.failedSideCall&&r.payload.type==='function_call_output').payload.output+='wrong')],
  ['CLI read result missing',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id==='history-0-call'&&r.payload.type==='function_call_output'),1))],
  ['CLI followup result missing',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id===f.followupCall&&r.payload.type==='function_call_output'),1))],
  ['UI claims failure success',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0 WHERE id='history-0-partial-failure-tool'")],
  ['current newline missing',f=>fs.writeFileSync(f.partialFile,'generic retained value')],
  ['current bytes changed',f=>fs.writeFileSync(f.partialFile,'different')],
])test('ordinary partial effect refuses '+name,async()=>{
  const f=ordinaryPartialEffectFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.partialFile],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
test('ordinary partial effect refuses unordered independent read',async()=>{
  const f=ordinaryPartialEffectFixture('retained.txt','generic retained value',false,false,.4);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
});

// A recorded repair may reapply identical full-file contents and produce no
// diff. It is still a write result, not a read or a successful business task.
function noopRepairPatchFixture(kind='handoff') {
  const f=kind==='deterministic'?failedDeterministicRepairFixture(true):kind==='repair-only'?repairOnlyFixture(true):failedRepairHandoffFixture(true);
  const d=new DatabaseSync(f.dbPath),id='history-0',op=id+'-noop-patch',call=id+'-noop-call',index=kind==='deterministic'?1:2;
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString(),time=index*3+1;
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const put=(table,row)=>d.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  const content=fs.readFileSync(f.patchFile,'utf8'),lines=content.slice(0,-1).split('\n');
  const patch='*** Begin Patch\n*** Update File: created.txt\n@@\n'+lines.map(l=>'-'+l).join('\n')+'\n'+lines.map(l=>'+'+l).join('\n')+'\n*** End Patch';
  const input=JSON.stringify({input:patch}),ih=hash(input),attempt=id+'-attempt-'+index,turn=id+'-turn-'+index,item='fixture-run:'+call;
  const changes=[{path:f.patchFile,kind:{type:'update',move_path:null},diff:''}],output=JSON.stringify({status:'completed',changes});
  const old=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(id+'-patch');
  put('mission_operations',{...old,id:op,attempt_id:attempt,operation_key:id+'-step:apply_patch:'+ih,canonical_input_hash:ih,
    input_json:input,output_json:output,output_hash:hash(output),expected_effect_json:JSON.stringify({relayCallId:call}),
    observed_effect_json:JSON.stringify({codexItemId:call,changes,nativeFileResultObserved:true,appServerStatus:'completed',approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:turn}),
    created_at:at(time),updated_at:at(time+.4),completed_at:at(time+.4)});
  d.prepare('UPDATE mission_attempts SET request_id=? WHERE id=?').run('app-server-approval:noop-fixture',attempt);
  const seq=d.prepare('SELECT MAX(seq) n FROM messages WHERE conversation_id=?').get(id).n;
  for(const [i,event]of ['TOOL_CALL','TOOL_OUTPUT'].entries())put('messages',{id:op+'-message-'+i,conversation_id:id,seq:seq+i+1,event_type:event,item_id:item,role:'tool',
    content:i?output:'Apply the requested file change',metadata_json:JSON.stringify(i?{status:'completed',exitCode:0}:{name:'apply_patch',status:'in_progress'}),created_at:at(time+(i?.45:.1))});
  put('tool_calls',{id:op+'-tool',conversation_id:id,message_id:op+'-message-0',codex_item_id:item,name:'apply_patch',command:'Apply the requested file change',status:'completed',exit_code:0,started_at:at(time+.1),completed_at:at(time+.45)});
  put('tool_outputs',{id:op+'-output',tool_call_id:op+'-tool',conversation_id:id,content:output,exit_code:0,created_at:at(time+.45)});
  const states=[['TOOL_DECISION',0,{operationId:op,operationKey:id+'-step:apply_patch:'+ih,missionEvent:'TOOL_PREPARED',toolName:'apply_patch',safetyClass:'VERIFIABLE_SIDE_EFFECT',canonicalInputHash:ih}],
    ['MISSION_STATE_CHANGE',.05,{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}],
    ['TOOL_DISPATCHED',.4,{missionEvent:'NATIVE_FILE_RESULT_OBSERVED',operationId:op,codexItemId:call,status:'COMPLETED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
    ['TOOL_COMPLETED',.4,{missionEvent:'NATIVE_FILE_RESULT_COMMITTED',operationId:op,status:'COMPLETED',outputHash:hash(output),toolResultCommitted:true,authoritative:true}]];
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  for(const [i,[event,offset,state]]of states.entries()){const text=JSON.stringify(state);cps.push({id:op+'-cp-'+i,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_id:op,event_type:event,state_json:text,state_hash:hash(text),created_at:at(time+offset),fencing_token:0});}
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||(a.sequence??Infinity)-(b.sequence??Infinity));
  const remap=new Map(cps.filter(c=>c.sequence!==undefined).map(c=>[c.sequence,cps.indexOf(c)+1]));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const journal=[];
  for(const [i,c]of cps.entries()) {
    const s=JSON.parse(c.state_json);
    if(s.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED')s.lastMeaningfulProgressSequence=remap.get(s.lastMeaningfulProgressSequence);
    if(s.missionEvent==='VERIFY_GAP_REPAIR_STARTED'&&s.envelope.schemaVersion===2)
      s.envelope.completedEvidence=d.prepare("SELECT * FROM mission_operations WHERE mission_id=? AND status='COMPLETED' AND completed_at<=?").all(id,c.created_at)
        .map(o=>({operationId:o.id,toolName:o.tool_name,inputHash:o.canonical_input_hash,outputHash:o.output_hash,trustedForVerification:true}));
    c.sequence=i+1;c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);put('mission_checkpoints',c);
    const payload=JSON.stringify({schemaVersion:1,sequence:i+1,previousRecordHash:previous});
    put('mission_journal_outbox',{sequence:i+1,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});journal.push(payload);previous=hash(payload);
  }
  d.prepare('UPDATE missions SET last_checkpoint_seq=(SELECT MAX(sequence) FROM mission_checkpoints WHERE mission_id=?) WHERE id=?').run(id,id);
  d.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editFailedRollout(rs=>{const meta={turn_id:turn},stdout='Success. Updated the following files:\nM created.txt\n';
    rs.splice(rs.findIndex(r=>r.payload.type==='task_complete'&&r.payload.turn_id===turn),0,
      {timestamp:at(time+.02),type:'response_item',payload:{type:'custom_tool_call',name:'apply_patch',status:'completed',call_id:call,input:patch,internal_chat_message_metadata_passthrough:meta}},
      {timestamp:at(time+.2),type:'event_msg',payload:{type:'patch_apply_end',call_id:call,turn_id:turn,success:true,status:'completed',stdout,stderr:'',changes:{[f.patchFile]:{type:'update',unified_diff:'',move_path:null}}}},
      {timestamp:at(time+.3),type:'response_item',payload:{type:'custom_tool_call_output',call_id:call,output:'Exit code: 0\nWall time: 0.2 seconds\nOutput:\n'+stdout,internal_chat_message_metadata_passthrough:meta}});
  });
  f.noopCall=call;f.noopOperation=op;f.noopAttempt=attempt;
  f.editNoop=(edit)=>{
    const d=new DatabaseSync(f.dbPath),o=d.prepare('SELECT * FROM mission_operations WHERE id=?').get(op);
    const v={input:JSON.parse(o.input_json),output:JSON.parse(o.output_json),observed:JSON.parse(o.observed_effect_json)};edit(v);
    const input=JSON.stringify(v.input),ih=hash(input),output=JSON.stringify(v.output),oh=hash(output),key=id+'-step:apply_patch:'+ih;
    d.prepare('UPDATE mission_operations SET input_json=?,canonical_input_hash=?,operation_key=?,output_json=?,output_hash=?,observed_effect_json=? WHERE id=?')
      .run(input,ih,key,output,oh,JSON.stringify(v.observed),op);
    d.prepare('UPDATE tool_outputs SET content=? WHERE id=?').run(output,op+'-output');
    d.prepare('UPDATE messages SET content=? WHERE id=?').run(output,op+'-message-1');
    for(const c of d.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=?').all(id)){
      const s=JSON.parse(c.state_json);
      if(c.operation_id===op&&s.missionEvent==='TOOL_PREPARED'){s.operationKey=key;s.canonicalInputHash=ih;}
      if(c.operation_id===op&&s.missionEvent==='NATIVE_FILE_RESULT_COMMITTED')s.outputHash=oh;
      if(s.envelope?.completedEvidence)for(const e of s.envelope.completedEvidence)if(e.operationId===op){e.inputHash=ih;e.outputHash=oh;}
      const raw=JSON.stringify(s);d.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=? WHERE id=?').run(raw,hash(raw),c.id);
    }
    d.close();f.editFailedRollout(rs=>{rs.find(r=>r.payload.call_id===call&&r.payload.type==='custom_tool_call').payload.input=v.input.input;});
  };
  return f;
}
for(const kind of ['handoff','repair-only','deterministic'])test('no-op repair patch binds full-file unchanged history '+kind,async()=>{
  const f=noopRepairPatchFixture(kind),pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try{assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');}finally{d.close();}
});
for(const [name,mutate]of [
  ['changed contents',f=>f.editNoop(v=>v.input.input=v.input.input.replace('+value=101','+value=102'))],
  ['partial hunk',f=>f.editNoop(v=>v.input.input=v.input.input.replace('-原生历史结果\n','').replace('+原生历史结果\n',''))],
  ['context hunk',f=>f.editNoop(v=>v.input.input=v.input.input.replace('@@\n','@@ context\n'))],
  ['second hunk',f=>f.editNoop(v=>v.input.input=v.input.input.replace('*** End Patch','@@\n-value=101\n+value=101\n*** End Patch'))],
  ['move header',f=>f.editNoop(v=>v.input.input=v.input.input.replace('@@\n','*** Move to: other.txt\n@@\n'))],
  ['parent path',f=>f.editNoop(v=>v.input.input=v.input.input.replace('created.txt','../created.txt'))],
  ['different file',f=>f.editNoop(v=>v.input.input=v.input.input.replace('created.txt','other.txt'))],
  ['nonempty diff',f=>f.editNoop(v=>{v.output.changes[0].diff='changed';v.observed.changes[0].diff='changed';})],
  ['move result',f=>f.editNoop(v=>{v.output.changes[0].kind.move_path='other';v.observed.changes[0].kind.move_path='other';})],
  ['extra result',f=>f.editNoop(v=>{v.output.changes.push(v.output.changes[0]);v.observed.changes.push(v.observed.changes[0]);})],
  ['wrong result turn',f=>f.editNoop(v=>v.observed.codexTurnId='foreign')],
  ['uncommitted write',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE id='history-0-noop-patch'")],
  ['active attempt',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-2'")],
  ['missing request lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt-2'")],
  ['missing commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE id='history-0-noop-patch-cp-3'")],
  ['foreign checkpoint fence',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET fencing_token=1 WHERE id='history-0-noop-patch-cp-3'")],
  ['UI mismatch',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='other' WHERE id='history-0-noop-patch-output'")],
  ['current bytes changed',f=>fs.writeFileSync(f.patchFile,'different')],
  ['missing initial effect',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='patch_apply_end'),1))],
  ['wrong patch end turn',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.call_id===f.noopCall&&r.payload.type==='patch_apply_end').payload.turn_id='history-0-turn')],
  ['nonempty CLI diff',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.call_id===f.noopCall&&r.payload.type==='patch_apply_end').payload.changes[f.patchFile].unified_diff='other')],
  ['duplicate patch end',f=>f.editFailedRollout(rs=>{const i=rs.findIndex(r=>r.payload.call_id===f.noopCall&&r.payload.type==='patch_apply_end');rs.splice(i,0,rs[i]);})],
  ['wrong call turn',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.call_id===f.noopCall&&r.payload.type==='custom_tool_call').payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn')],
  ['result missing',f=>f.editFailedRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.call_id===f.noopCall&&r.payload.type==='custom_tool_call_output'),1))],
  ['terminal missing',f=>f.editFailedRollout(rs=>rs.pop())],
])test('no-op repair patch refuses '+name,async()=>{
  const f=noopRepairPatchFixture();mutate(f);const pins=[f.dbPath,f.journal,...f.rollouts,f.patchFile],before=pins.map(p=>fs.readFileSync(p));
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const kind of ['read','patch'])test('repair-only budget history retains '+kind+' failure without replay',async()=>{
  const f=repairOnlyFixture(kind==='patch'),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
    assert.equal(db.prepare("SELECT count(*) n FROM mission_attempts WHERE mission_id='history-0'").get().n,4);
  }finally{db.close();}
});
for(const [name,edit]of [
  ['wrong ancestry',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt' WHERE id='history-0-attempt-3'")],
  ['active repair',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-3'")],
  ['missing end',f=>f.update(f.dbPath,"UPDATE mission_attempts SET ended_at=NULL WHERE id='history-0-attempt-3'")],
  ['duplicate turn',f=>f.update(f.dbPath,"UPDATE mission_attempts SET codex_turn_id='history-0-turn' WHERE id='history-0-attempt-3'")],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE mission_id='history-0'")],
  ['unsettled failed operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='FAILED',completed_at=NULL,updated_at='invalid' WHERE mission_id='history-0'")],
  ['missing verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-mixed-verdict-2'")],
  ['false pass',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='PASS' WHERE id='history-0-mixed-verdict-3'")],
  ['wrong reason',f=>editNoProgressVerdict(f,3,v=>v.reasonCode='verification_no_progress')],
  ['wrong budget',f=>editNoProgressVerdict(f,3,v=>v.repairAttempt=2)],
  ['invented final hash',f=>editNoProgressVerdict(f,2,v=>v.candidateFinalHash='wrong')],
  ['missing final',f=>f.editFailureCheckpoint('MODEL_FINAL_CANDIDATE',s=>s.missionEvent='OTHER')],
  ['repair evidence',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.completedEvidence.push({operationId:'foreign'}))],
  ['repair counter',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.repairAttempt=9)],
  ['hidden handoff',f=>f.editFailureCheckpoint('MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',s=>s.missionEvent='CODEX_AGENT_LOOP_HANDOFF_STARTED')],
  ['cancelled model',f=>f.editFailureCheckpoint('MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',s=>s.cancelled=true)],
  ['published failure',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>s.published=true)],
  ['invented false-success count',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>s.falseSuccessCount=1)],
  ['current attempt',f=>f.update(f.dbPath,"UPDATE mission_steps SET current_attempt_id='history-0-attempt-2' WHERE id='history-0-step'")],
  ['terminal sequence',f=>f.update(f.dbPath,"UPDATE missions SET last_checkpoint_seq=0 WHERE id='history-0'")],
  ['CLI final',f=>f.editFailedRollout(rs=>rs.at(-1).payload.last_agent_message='wrong')],
  ['CLI incomplete',f=>f.editFailedRollout(rs=>rs.pop())],
])test('repair-only budget history refuses '+name,()=>{
  const f=repairOnlyFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
function noProgressRepairHandoffFixture(nativePatch=false) {return failedRepairHandoffFixture(nativePatch,true);}
function editNoProgressVerdict(f,index,edit,syncEvidence=true) {
  const db=new DatabaseSync(f.dbPath),id='history-0-mixed-verdict-'+index;
  const row=db.prepare('SELECT * FROM mission_verification_results WHERE id=?').get(id),value=JSON.parse(row.criteria_json);
  edit(value);
  db.prepare('UPDATE mission_verification_results SET criteria_json=?,evidence_json=? WHERE id=?')
    .run(JSON.stringify(value),syncEvidence?JSON.stringify(value.evidence??null):row.evidence_json,id);db.close();
}
for(const kind of ['read','patch'])test('no-progress repair handoff history retains '+kind+' failure without replay',async()=>{
  const f=noProgressRepairHandoffFixture(kind==='patch'),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');db.close();
});
for(const [name,edit]of [
  ['changed deterministic actual',f=>editNoProgressVerdict(f,2,v=>v.gaps[0].actual='new filesystem state')],
  ['changed expected',f=>editNoProgressVerdict(f,2,v=>v.gaps[0].expected='other output')],
  ['new trusted evidence',f=>editNoProgressVerdict(f,2,v=>v.evidence.push({evidenceId:'new-proof',trusted:true}))],
  ['omitted prior evidence',f=>editNoProgressVerdict(f,2,v=>v.evidence.pop())],
  ['early identical fingerprint',f=>editNoProgressVerdict(f,0,v=>v.evidence.push({evidenceId:'operation:history-0-operation',kind:'TOOL_OPERATION',sourceId:'history-0-operation',trusted:true}))],
  ['missing requirements',f=>editNoProgressVerdict(f,2,v=>delete v.requirements)],
  ['missing gaps',f=>editNoProgressVerdict(f,2,v=>v.gaps=[])],
  ['missing evidence',f=>editNoProgressVerdict(f,2,v=>delete v.evidence)],
  ['evidence-column disagreement',f=>editNoProgressVerdict(f,2,v=>v.evidence[0].summary='changed',false)],
  ['orphan requirement',f=>editNoProgressVerdict(f,2,v=>v.gaps[0].requirementId='foreign')],
  ['wrong terminal reason',f=>editNoProgressVerdict(f,2,v=>v.reasonCode='deterministic_verification_repair_budget_exhausted')],
  ['wrong repair counter',f=>editNoProgressVerdict(f,2,v=>v.repairAttempt=3)],
  ['extra repair checkpoint',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.repairAttempt=3)],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE mission_id='history-0'")],
  ['unbound handoff',f=>f.editFailureCheckpoint('CODEX_AGENT_LOOP_HANDOFF_STARTED',s=>s.operationIds=['foreign'])],
  ['wrong current attempt',f=>f.update(f.dbPath,"UPDATE mission_steps SET current_attempt_id='history-0-attempt-2' WHERE id='history-0-step'")],
  ['published terminal',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>s.published=true)],
  ['unbound CLI final',f=>f.editFailedRollout(rs=>rs.at(-1).payload.last_agent_message='unbound')],
])test('no-progress repair handoff refuses '+name,()=>{
  const f=noProgressRepairHandoffFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
test('no-progress repair handoff ignores reordered or untrusted evidence but not new trusted proof',()=>{
  const f=noProgressRepairHandoffFixture();editNoProgressVerdict(f,2,v=>{v.evidence.reverse();v.evidence.push({evidenceId:'failed-new-command',trusted:false});});
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
});
for(const mode of ['MODEL_ASSISTED','SEMANTIC_COMPLETENESS'])test('no-progress repair handoff mirrors ignored prose for '+mode,()=>{
  const f=noProgressRepairHandoffFixture();
  for(let i=0;i<3;i++)editNoProgressVerdict(f,i,v=>{
    if(mode==='MODEL_ASSISTED')v.requirements[0].verificationMode=mode;
    else {v.requirements[0].type=mode;v.gaps[0].requirementType=mode;}
    v.gaps[0].actual='different model wording '+i;
  });
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
});
for(const kind of ['read','patch'])test('terminal repair handoff history retains '+kind+' failure without replay',async()=>{
  const f=failedRepairHandoffFixture(kind==='patch'),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');d.close();
});
for(const [name,edit]of [
  ['ancestry',f=>f.update(f.dbPath,"UPDATE mission_attempts SET recovery_from_attempt_id='history-0-attempt' WHERE id='history-0-attempt-3'")],
  ['active repair',f=>f.update(f.dbPath,"UPDATE mission_attempts SET status='ACTIVE' WHERE id='history-0-attempt-4'")],
  ['missing end',f=>f.update(f.dbPath,"UPDATE mission_attempts SET ended_at=NULL WHERE id='history-0-attempt-4'")],
  ['current attempt',f=>f.update(f.dbPath,"UPDATE mission_steps SET current_attempt_id='history-0-attempt' WHERE id='history-0-step'")],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE mission_id='history-0'")],
  ['missing verdict',f=>f.update(f.dbPath,"DELETE FROM mission_verification_results WHERE id='history-0-mixed-verdict-3'")],
  ['false pass',f=>f.update(f.dbPath,"UPDATE mission_verification_results SET status='PASS' WHERE id='history-0-mixed-verdict-3'")],
  ['repair ordinal',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.repairAttempt=9)],
  ['repair evidence',f=>f.editFailureCheckpoint('VERIFY_GAP_REPAIR_STARTED',s=>s.envelope.completedEvidence.push({operationId:'foreign'}))],
  ['handoff hash',f=>f.editFailureCheckpoint('CODEX_AGENT_LOOP_HANDOFF_STARTED',s=>s.operationOutputHashes=['wrong'])],
  ['handoff predecessor',f=>f.editFailureCheckpoint('CODEX_AGENT_LOOP_HANDOFF_STARTED',s=>s.previousAttemptId='foreign')],
  ['handoff ordinal',f=>f.editFailureCheckpoint('CODEX_AGENT_LOOP_HANDOFF_STARTED',s=>s.turnOrdinal=9)],
  ['handoff progress',f=>f.editFailureCheckpoint('CODEX_AGENT_LOOP_HANDOFF_STARTED',s=>s.lastMeaningfulProgressSequence=0)],
  ['cancelled adapter',f=>f.editFailureCheckpoint('MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',s=>s.cancelled=true)],
  ['invented final',f=>f.editFailureCheckpoint('MODEL_FINAL_CANDIDATE',s=>s.text='unbound')],
  ['false-success published',f=>f.editFailureCheckpoint('MISSION_FALSE_SUCCESS_PREVENTED',s=>s.published=true)],
  ['false-success candidate',f=>f.editFailureCheckpoint('MISSION_FALSE_SUCCESS_PREVENTED',s=>s.candidateFinalHash='wrong')],
  ['route published',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>s.published=true)],
  ['route false-success count',f=>f.editFailureCheckpoint('MISSION_MODEL_ROUTE_OUTCOME',s=>s.falseSuccessCount=0)],
  ['terminal fence',f=>f.update(f.dbPath,"UPDATE missions SET fencing_token=9 WHERE id='history-0'")],
  ['terminal sequence',f=>f.update(f.dbPath,"UPDATE missions SET last_checkpoint_seq=0 WHERE id='history-0'")],
  ['CLI final text',f=>f.editFailedRollout(rs=>rs.at(-1).payload.last_agent_message='wrong')],
  ['CLI handoff binding',f=>f.editFailedRollout(rs=>{const r=rs.find(r=>r.payload.last_agent_message?.includes('zhiluopan_codex_agent_loop_handoff'));r.payload.last_agent_message=r.payload.last_agent_message.replace('history-0-operation','foreign');})],
  ['CLI absent terminal',f=>f.editFailedRollout(rs=>rs.pop())],
])test('terminal repair handoff refuses '+name,()=>{
  const f=failedRepairHandoffFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

function failedSemanticDisplayFixture() {
  const f=failedDeterministicRepairFixture(),db=new DatabaseSync(f.dbPath),id='history-0';
  const output='ItemNotFoundException: missing input\n',raw=JSON.stringify({output,status:'completed',exitCode:0});
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex'),at='2026-09-29T00:00:04.000Z';
  db.prepare('UPDATE mission_operations SET output_json=?,output_hash=? WHERE mission_id=?').run(raw,hash(raw),id);
  db.prepare("UPDATE tool_calls SET status='failed' WHERE conversation_id=?").run(id);
  db.prepare('UPDATE tool_outputs SET content=? WHERE conversation_id=?').run(output,id);
  for(const type of ['TOOL_CALL','TOOL_OUTPUT'])db.prepare('UPDATE messages SET content=?,metadata_json=?,created_at=? WHERE conversation_id=? AND event_type=?')
    .run(type==='TOOL_CALL'?'pwsh fixture':output,JSON.stringify(type==='TOOL_CALL'?{name:'shell_command',status:'in_progress'}:{status:'failed',exitCode:0}),at,id,type);
  db.close();f.editFailedRollout(rs=>rs.find(r=>r.payload.type==='function_call_output').payload.output='Exit code: 0\nWall time: 0.1 seconds\nOutput:\n'+output);
  return f;
}
test('failed semantic display retains process completion without claiming success',()=>{
  const f=failedSemanticDisplayFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);f.unchanged();
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'FAILED_TERMINAL');
    assert.equal(db.prepare("SELECT status FROM tool_calls WHERE conversation_id='history-0'").get().status,'failed');
  }finally{db.close();}
});

for(const [name,mutate] of [
  ['nonzero UI exit',f=>f.update(f.dbPath,"UPDATE tool_calls SET exit_code=1 WHERE conversation_id='history-0'")],
  ['nonzero raw exit',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json=replace(output_json,'\"exitCode\":0','\"exitCode\":1') WHERE mission_id='history-0'")],
  ['unresolved operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED' WHERE mission_id='history-0'")],
  ['outside attempt',f=>f.update(f.dbPath,"UPDATE tool_calls SET completed_at='2026-09-29T00:00:06Z' WHERE conversation_id='history-0'")],
  ['before observation',f=>f.update(f.dbPath,"UPDATE tool_calls SET started_at='2026-09-29T00:00:03Z' WHERE conversation_id='history-0'")],
  ['UI output mismatch',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='different' WHERE conversation_id='history-0'")],
  ['message implies success',f=>f.update(f.dbPath,"UPDATE messages SET metadata_json='{\"status\":\"completed\",\"exitCode\":0}' WHERE conversation_id='history-0' AND event_type='TOOL_OUTPUT'")],
  ['message content mismatch',f=>f.update(f.dbPath,"UPDATE messages SET content='different' WHERE conversation_id='history-0' AND event_type='TOOL_OUTPUT'")],
  ['output time mismatch',f=>f.update(f.dbPath,"UPDATE tool_outputs SET created_at='2026-09-29T00:00:04.500Z' WHERE conversation_id='history-0'")],
  ['CLI output mismatch',f=>f.editFailedRollout(rs=>rs.find(r=>r.payload.type==='function_call_output').payload.output='Exit code: 0\nOutput:\ndifferent')],
  ['CLI missing terminal',f=>f.editFailedRollout(rs=>rs.pop())],
])test('failed semantic display refuses '+name,()=>{
  const f=failedSemanticDisplayFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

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

// Model-adapter failure and CLI interruption are separate facts. The retained
// error/report cannot convert a tool with no durable result into a settled one.
function interruptedRepairFixture(turns=2) {
  const f=waitingRepairFixture(),db=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const index=turns-1,last=id+'-attempt-'+index,end=turns===2?5:8;
  const failure='App Server side-effect operation requires an exact Approval\nfixture retained diagnostic';
  db.exec('DELETE FROM mission_journal_outbox');
  if(turns===2) {
    db.exec("DELETE FROM mission_attempts WHERE id='history-0-attempt-2'; DELETE FROM mission_verification_results WHERE id='history-0-verdict-1'");
    for(const c of db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id=?").all(id)) {
      const s=JSON.parse(c.state_json);
      if(s.verificationId===id+'-verdict-1'||s.missionEvent==='VERIFY_GAP_REPAIR_STARTED'&&s.envelope.repairAttempt===2)
        db.prepare('DELETE FROM mission_checkpoints WHERE id=?').run(c.id);
      if(s.missionEvent==='DURABLE_WORK_TURN_RECOVERY_BLOCKED')db.prepare('UPDATE mission_checkpoints SET attempt_id=? WHERE id=?').run(last,c.id);
    }
  }
  db.prepare("UPDATE mission_attempts SET status='FAILED_RECOVERABLE',failure_class='CODEX_CHILD_CRASH',failure_code='codex_child_crash',failure_summary=?,request_id='app-server-approval:fixture' WHERE id=?").run(failure,last);
  const runId=id+'-failed-run';
  for(const [event,time,state,attempt] of [
    ['MODEL_REQUEST_CREATED',end-0.2,{missionEvent:'MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',runId,selectedModel:'chatgpt-web/high',reasoningEffort:'high',latencyMs:1800,tokenUsage:null,exitCode:1,cancelled:false},null],
    ['MISSION_STATE_CHANGE',end-0.1,{missionEvent:'ERROR_REPORT_GENERATED',ERROR_REPORT:{timestamp:at(end-0.1),task_id:runId,mission_id:id,provider:'browser_chatgpt',component:'mission-runtime',error_type:'UNKNOWN_ERROR',error_message:failure,model:'chatgpt-web/high',retry_count:0,last_state:'RUNNING'},policy:{action:'WAITING_USER',maxRetries:0,saveCheckpoint:true}},last],
  ]) {
    const raw=JSON.stringify(state),seq=db.prepare('SELECT max(sequence)+1 n FROM mission_checkpoints').get().n;
    db.prepare('INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id+'-interrupt-'+seq,seq,id,id+'-step',attempt,event,raw,hash(raw),at(time),0);
  }
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY created_at,sequence').all(),journal=[];let previous=null;
  db.exec('UPDATE mission_checkpoints SET sequence=-sequence');
  cps.forEach((c,i)=>{const sequence=i+1,raw=JSON.stringify({schemaVersion:1,sequence,previousRecordHash:previous});
    db.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(sequence,c.id);
    db.prepare('INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)')
      .run(sequence,c.id,raw,hash(raw),previous,c.created_at,c.created_at);journal.push(raw);previous=hash(raw);
  });db.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editWaitingRollout(rs=>{
    if(turns===2)rs.splice(rs.findIndex(r=>r.payload.type==='task_started'&&r.payload.turn_id===id+'-turn-2')-1);
    rs.at(-1).payload={type:'turn_aborted',turn_id:id+'-turn-'+index,reason:'interrupted'};
  });f.lastInterruptedAttempt=last;return f;
}

for(const turns of [2,3])test('waiting interrupted repair retains '+turns+' ended turns without success or replay',()=>{
  const f=interruptedRepairFixture(turns),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(db.prepare('SELECT status FROM mission_attempts WHERE id=?').get(f.lastInterruptedAttempt).status,'FAILED_RECOVERABLE');
  assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');db.close();
});

for(const [name,mutate] of [
  ['missing report',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%ERROR_REPORT_GENERATED%'")],
  ['missing execution end',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED%'")],
  ['wrong run',f=>f.editWaitingCheckpoint('ERROR_REPORT_GENERATED',s=>s.ERROR_REPORT.task_id='other')],
  ['wrong report mission',f=>f.editWaitingCheckpoint('ERROR_REPORT_GENERATED',s=>s.ERROR_REPORT.mission_id='other')],
  ['wrong report attempt',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET attempt_id='history-0-attempt' WHERE state_json LIKE '%ERROR_REPORT_GENERATED%'")],
  ['wrong report error',f=>f.editWaitingCheckpoint('ERROR_REPORT_GENERATED',s=>s.ERROR_REPORT.error_message='other')],
  ['wrong report time',f=>f.editWaitingCheckpoint('ERROR_REPORT_GENERATED',s=>s.ERROR_REPORT.timestamp='2026-09-29T00:01:00Z')],
  ['different provider',f=>f.editWaitingCheckpoint('ERROR_REPORT_GENERATED',s=>s.ERROR_REPORT.provider='other')],
  ['different model',f=>f.editWaitingCheckpoint('ERROR_REPORT_GENERATED',s=>s.ERROR_REPORT.model='other')],
  ['successful adapter exit',f=>f.editWaitingCheckpoint('MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',s=>s.exitCode=0)],
  ['claimed user cancellation',f=>f.editWaitingCheckpoint('MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED',s=>s.cancelled=true)],
  ['automatic retry policy',f=>f.editWaitingCheckpoint('ERROR_REPORT_GENERATED',s=>s.policy.maxRetries=1)],
  ['different failure class',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_class='TRANSPORT_DISCONNECT' WHERE id='history-0-attempt-1'")],
  ['different failure code',f=>f.update(f.dbPath,"UPDATE mission_attempts SET failure_code='other' WHERE id='history-0-attempt-1'")],
  ['missing adapter lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt-1'")],
  ['completed CLI tail',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.type='task_complete')],
  ['different abort reason',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.reason='other')],
  ['invented final answer',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.last_agent_message='done')],
  ['unexpected CLI error',f=>f.editWaitingRollout(rs=>rs.at(-1).payload.error={message:'other'})],
  ['CLI after adapter end',f=>f.editWaitingRollout(rs=>rs.at(-1).timestamp='2026-09-29T00:00:04.900Z')],
  ['PREPARED operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='PREPARED'")],
  ['UNKNOWN operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN'")],
  ['missing output',f=>f.update(f.dbPath,"UPDATE mission_operations SET output_json='null',output_hash=NULL")],
  ['side effect operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT'")],
  ['missing CLI tool result',f=>f.editWaitingRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['aborted output without exit',f=>f.editWaitingRollout(rs=>rs.find(r=>r.payload.type==='function_call_output').payload.output='Wall time: 0.7 seconds\naborted by user')],
])test('waiting interrupted repair refuses '+name,()=>{
  const f=interruptedRepairFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

function committedFailedReadFixture() {
  const f=waitingRepairFixture('raw-failure'),db=new DatabaseSync(f.dbPath);
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const op=db.prepare("SELECT * FROM mission_operations WHERE mission_id='history-0'").get(),observed=JSON.parse(op.observed_effect_json);
  db.prepare("UPDATE mission_operations SET status='FAILED',observed_effect_json=? WHERE id=?").run(JSON.stringify({...observed,nativeCommandResultObserved:true,
    approvalRequestObserved:false,codexThreadId:'history-0-thread',codexTurnId:'history-0-turn-1'}),op.id);
  db.prepare("UPDATE mission_attempts SET request_id='app-server-approval:fixture' WHERE id=?").run(op.attempt_id);
  db.exec('DELETE FROM mission_journal_outbox');
  for(const [type,state] of [
    ['TOOL_DISPATCHED',{missionEvent:'NATIVE_COMMAND_RESULT_OBSERVED',operationId:op.id,codexItemId:observed.codexItemId,status:'FAILED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
    ['MISSION_STATE_CHANGE',{missionEvent:'NATIVE_COMMAND_RESULT_COMMITTED',operationId:op.id,status:'FAILED',outputHash:op.output_hash,toolResultCommitted:true,authoritative:true}],
  ]) {
    const raw=JSON.stringify(state),seq=db.prepare('SELECT max(sequence)+1 n FROM mission_checkpoints').get().n;
    db.prepare('INSERT INTO mission_checkpoints(id,sequence,mission_id,step_id,attempt_id,operation_id,event_type,state_json,state_hash,created_at,fencing_token) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(op.id+'-native-'+seq,seq,op.mission_id,op.step_id,op.attempt_id,op.id,type,raw,hash(raw),op.updated_at,0);
  }
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY created_at,sequence').all(),journal=[];let previous=null;
  db.exec('UPDATE mission_checkpoints SET sequence=-sequence');
  cps.forEach((c,i)=>{const sequence=i+1,raw=JSON.stringify({schemaVersion:1,sequence,previousRecordHash:previous});
    db.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(sequence,c.id);
    db.prepare('INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)')
      .run(sequence,c.id,raw,hash(raw),previous,c.created_at,c.created_at);journal.push(raw);previous=hash(raw);
  });db.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');return f;
}

test('committed failed read retains FAILED and null dispatch timestamps',()=>{
  const f=committedFailedReadFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.deepEqual({...db.prepare("SELECT status,dispatch_started_at,completed_at FROM mission_operations WHERE mission_id='history-0'").get()},
    {status:'FAILED',dispatch_started_at:null,completed_at:null});db.close();
});

// Compose the already-verified native failure with the real first-turn barrier.
// All edits below are confined to the disposable test database and journal.
function committedFailedBarrierFixture() {
  const f=committedFailedReadFixture(),d=new DatabaseSync(f.dbPath),id='history-0';
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const a0=d.prepare("SELECT * FROM mission_attempts WHERE mission_id=? AND component='codex'").get(id);
  const dispatch=d.prepare('SELECT * FROM dispatch_attempts WHERE id=?').get(id+'-dispatch');
  const at=dispatch.updated_at;
  const op=d.prepare('SELECT * FROM mission_operations WHERE mission_id=?').get(id);
  const final='<zhiluopan_codex_agent_loop_handoff>'+JSON.stringify({schemaVersion:1,kind:'COMPLETED_OPERATION_RECONCILIATION',
    missionId:id,operationIds:[op.id],traceId:'fixture-trace'})+'</zhiluopan_codex_agent_loop_handoff>';
  const finalHash=hash(final),history=JSON.parse(dispatch.transition_history_json);
  history[3].evidence.finalMessageSha256=finalHash;
  d.prepare('UPDATE dispatch_attempts SET transition_history_json=? WHERE id=?').run(JSON.stringify(history),dispatch.id);
  const observed=JSON.parse(op.observed_effect_json);
  const earlier=t=>new Date(Date.parse(t)-3800).toISOString();
  d.prepare('UPDATE mission_operations SET attempt_id=?,created_at=?,updated_at=?,observed_effect_json=? WHERE id=?')
    .run(a0.id,earlier(op.created_at),earlier(op.updated_at),JSON.stringify({...observed,codexTurnId:a0.codex_turn_id,codexExecutionCwd:f.root}),op.id);
  d.prepare("UPDATE mission_attempts SET request_id='app-server-approval:fixture' WHERE id=?").run(a0.id);
  for(const c of d.prepare('SELECT id,created_at FROM mission_checkpoints WHERE operation_id=?').all(op.id))
    d.prepare('UPDATE mission_checkpoints SET attempt_id=?,created_at=? WHERE id=?').run(a0.id,earlier(c.created_at),c.id);
  for(const c of d.prepare('SELECT id,started_at,completed_at FROM tool_calls WHERE conversation_id=?').all(id))
    d.prepare('UPDATE tool_calls SET started_at=?,completed_at=? WHERE id=?').run(earlier(c.started_at),earlier(c.completed_at),c.id);
  for(const table of ['tool_outputs','messages'])for(const c of d.prepare(`SELECT id,created_at FROM ${table} WHERE conversation_id=?${table==='messages'?" AND event_type IN ('TOOL_CALL','TOOL_OUTPUT')":''}`).all(id))
    d.prepare(`UPDATE ${table} SET created_at=? WHERE id=?`).run(earlier(c.created_at),c.id);
  f.editWaitingRollout(rs=>{const calls=rs.filter(r=>['function_call','function_call_output'].includes(r.payload.type));
    for(let i=rs.length-1;i>=0;i--)if(calls.includes(rs[i]))rs.splice(i,1);
    rs.splice(rs.findIndex(r=>r.payload.type==='task_complete'),0,...calls.map(r=>({...r,timestamp:earlier(r.timestamp),
      payload:{...r.payload,internal_chat_message_metadata_passthrough:{turn_id:a0.codex_turn_id}}})));
    rs.find(r=>r.payload.type==='task_complete').payload.last_agent_message=final;
  });
  d.prepare('UPDATE work_turn_sequences SET external_human_submit_id=? WHERE id=?').run('external-submit',id+'-sequence');
  const put=(table,row)=>d.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  const state={schemaVersion:1,missionEvent:'WORK_TURN_FINAL_DURABLE',sequenceId:id+'-sequence',dispatchAttemptId:dispatch.id,
    ordinal:1,finalMessageSha256:finalHash,operationIds:[op.id]};
  const raw=JSON.stringify(state),seq=d.prepare('SELECT max(sequence)+1 n FROM mission_checkpoints').get().n;
  put('mission_checkpoints',{id:'failed-barrier-checkpoint',sequence:seq,mission_id:id,step_id:a0.step_id,attempt_id:null,operation_id:null,
    event_type:'MODEL_CONTINUATION',state_json:raw,state_hash:hash(raw),created_at:at,fencing_token:0});
  const authority={id:'failed-barrier-authority',sequence_id:id+'-sequence',round_one_dispatch_attempt_id:dispatch.id,source:'CANONICAL_RUNTIME_AGGREGATE',
    expected_thread_id:a0.codex_thread_id,observed_thread_id:a0.codex_thread_id,acceptance_lineage_id:id,harness_terminal:1,work_turn_terminal:1,
    final_agent_message_durable:1,items_terminal:1,operations_terminal:1,unknown_operation_count:0,pending_approval_count:0,pending_user_input_count:0,
    stream_drained:1,provider_in_flight_count:0,sqlite_committed:1,checkpoint_committed:1,outbox_committed:1,deterministic_oracle_status:'PASS',
    barrier_snapshot_id:'failed-barrier-snapshot',barrier_committed_at:at,recorded_at:at};
  const source=fs.readFileSync(path.join(__dirname,'../../src/workbench/runtime/stable-completion-barrier.ts'),'utf8');
  const body=source.split('function authorityDigest(row: AuthorityRow): string {')[1].split('\n}\n')[0];
  const digest=Function('row','createHash',body)(authority,require('node:crypto').createHash);
  put('round_one_completion_authority',authority);
  const {source:ignoredSource,barrier_snapshot_id:ignoredId,barrier_committed_at:ignoredTime,recorded_at:ignoredRecord,...snapshot}=authority;
  put('turn_barrier_snapshots',{...snapshot,id:authority.barrier_snapshot_id,authority_evidence_id:authority.id,evidence_digest:digest,committed_at:at});
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY created_at,sequence').all(),journal=[];let previous=null;
  d.exec('DELETE FROM mission_journal_outbox; UPDATE mission_checkpoints SET sequence=-sequence');
  cps.forEach((c,i)=>{const sequence=i+1,payload=JSON.stringify({schemaVersion:1,sequence,timestamp:c.created_at,missionId:c.mission_id,
    stepId:c.step_id,attemptId:c.attempt_id,operationId:c.operation_id,eventType:c.event_type,payloadHash:c.state_hash,
    previousRecordHash:previous,redactedMetadata:{fencingToken:c.fencing_token}});
    d.prepare('UPDATE mission_checkpoints SET sequence=? WHERE id=?').run(sequence,c.id);
    put('mission_journal_outbox',{sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});
    journal.push(payload);previous=hash(payload);
  });d.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');return f;
}
test('committed failed read with cwd and dormant barrier preserves failure without inventing timestamps',()=>{
  const f=committedFailedBarrierFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
});
function committedFailedTestSignatureFixture(){
  const f=committedFailedBarrierFixture();
  f.editWaitingCheckpoint('MISSION_RECOVERY_POLICY_APPLIED',s=>s.failure_signature='fixture:TOOL_EXECUTION_ERROR:TEST_EXECUTION');
  return f;
}
test('committed test signature retains nonzero read outcome and barrier',()=>{
  const f=committedFailedTestSignatureFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.match(inspectUnusedStorage(f.options).sha256,/^[a-f0-9]{64}$/);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
});
for(const [name,edit]of [
  ['missing raw result',f=>f.editWaitingRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
  ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE status='FAILED'")],
  ['missing commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%NATIVE_COMMAND_RESULT_COMMITTED%'")],
  ['unknown diagnostic',f=>f.editWaitingCheckpoint('MISSION_RECOVERY_POLICY_APPLIED',s=>s.failure_signature='fixture:UNKNOWN:TEST_EXECUTION')],
  ['suffix extension',f=>f.editWaitingCheckpoint('MISSION_RECOVERY_POLICY_APPLIED',s=>s.failure_signature+=':extra')],
])test('committed test signature refuses '+name,()=>{
  const f=committedFailedTestSignatureFixture();edit(f);const before=fs.readFileSync(f.dbPath);
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});
for(const [name,mutate] of [
  ['UNKNOWN status',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE status='FAILED'")],
  ['missing commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%NATIVE_COMMAND_RESULT_COMMITTED%'")],
  ['commit after barrier',f=>f.update(f.dbPath,"UPDATE mission_checkpoints SET created_at='2099-01-01T00:00:00Z' WHERE state_json LIKE '%NATIVE_COMMAND_RESULT_COMMITTED%'")],
  ['wrong native turn',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexTurnId','other') WHERE status='FAILED'")],
  ['relative cwd',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=json_set(observed_effect_json,'$.codexExecutionCwd','relative') WHERE status='FAILED'")],
  ['missing CLI result',f=>f.editWaitingRollout(rs=>rs.splice(rs.findIndex(r=>r.payload.type==='function_call_output'),1))],
])test('committed failed barrier refuses '+name,()=>{
  const f=committedFailedBarrierFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});
for(const [name,mutate] of [
  ['missing observation',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%NATIVE_COMMAND_RESULT_OBSERVED%'")],
  ['missing commit',f=>f.update(f.dbPath,"DELETE FROM mission_checkpoints WHERE state_json LIKE '%NATIVE_COMMAND_RESULT_COMMITTED%'")],
  ['granted dispatch',f=>f.editWaitingCheckpoint('NATIVE_COMMAND_RESULT_OBSERVED',s=>s.dispatchAuthorizationGranted=true)],
  ['invented approval',f=>f.editWaitingCheckpoint('NATIVE_COMMAND_RESULT_OBSERVED',s=>s.approvalRequestObserved=true)],
  ['wrong commit hash',f=>f.editWaitingCheckpoint('NATIVE_COMMAND_RESULT_COMMITTED',s=>s.outputHash='wrong')],
  ['wrong commit status',f=>f.editWaitingCheckpoint('NATIVE_COMMAND_RESULT_COMMITTED',s=>s.status='COMPLETED')],
  ['wrong commit identity',f=>f.editWaitingCheckpoint('NATIVE_COMMAND_RESULT_COMMITTED',s=>s.operationId='other')],
  ['non-authoritative commit',f=>f.editWaitingCheckpoint('NATIVE_COMMAND_RESULT_COMMITTED',s=>s.authoritative=false)],
  ['unknown dispatch time',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at")],
  ['invented completion time',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at")],
  ['side effect',f=>f.update(f.dbPath,"UPDATE mission_operations SET safety_class='VERIFIABLE_SIDE_EFFECT'")],
  ['missing App Server lineage',f=>f.update(f.dbPath,"UPDATE mission_attempts SET request_id=NULL WHERE id='history-0-attempt-1'")],
  ['wrong native turn',f=>f.update(f.dbPath,"UPDATE mission_operations SET observed_effect_json=replace(observed_effect_json,'history-0-turn-1','other')")],
  ['aborted result',f=>f.editWaitingRollout(rs=>rs.find(r=>r.payload.type==='function_call_output').payload.output='Wall time: 0.7 seconds\naborted by user')],
])test('committed failed read refuses '+name,()=>{
  const f=committedFailedReadFixture();mutate(f);const before=fs.readFileSync(f.dbPath);
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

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

for(const [delta,passes]of [[1,true],[10,true],[-1,false],[101,false]])
test(`completed repair clock ordering ${delta}ms ${passes?'preserves valid history':'refuses contradiction'}`,async()=>{
  const f=completedRepairFixture(),d=new DatabaseSync(f.dbPath);
  const at=new Date(Date.parse('2026-09-29T00:00:09.000Z')+delta).toISOString();
  d.prepare("UPDATE mission_checkpoints SET created_at=? WHERE mission_id='history-0' AND state_json=?")
    .run(at,JSON.stringify({from:'VERIFYING',to:'COMPLETED'}));d.close();
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  if(passes){const result=await reconcileUnusedRuntime(f.options);assert.equal(result.recovered,true);assert.equal(result.businessOperationsReplayed,0);}
  else{await assert.rejects(reconcileUnusedRuntime(f.options),/completed repair terminal checkpoint/);f.unchanged();}
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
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

for (const [label,createFixture] of [["settled histories",dormantFixture],["native patch PREPARED history",nativePatchHistoryFixture],
  ["committed inactive barrier",dormantBarrierFixture],["failed inactive handoff",failedHandoffFixture],
  ["terminal repair handoff",failedRepairHandoffFixture],["no-progress repair handoff",noProgressRepairHandoffFixture]])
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
    const hasBarrier=label==='committed inactive barrier'||label==='failed inactive handoff';let readTransactions=0;
    const sqlite={query:sql=>{assert.match(sql.trim(),/^SELECT\b/i,'startup must not prepare a write');return db.prepare(sql);},
      transaction(fn){assert(hasBarrier,'Settled no-authority history must not enter a transaction');
        const run=()=>{readTransactions++;return fn();};run.immediate=run;return run;}};
    const repository={getMission:id=>db.prepare('SELECT status FROM missions WHERE id=?').get(id),
      getMissionControl(){throw Error('Inactive Mission must be excluded before any control/continuation work');}};
    const coordinator=new DurableWorkTurnCoordinator(sqlite,repository),report=coordinator.recoverOnStartup();
    if(hasBarrier){
      assert.equal(report.preservedInactiveMissionIdentities.length,1);
      assert.equal(report.preservedInactiveMissionIdentities[0].reason,'MISSION_NOT_AUTOMATICALLY_RECOVERABLE:'
        +(label==='failed inactive handoff'?'WAITING_USER':'COMPLETED'));
      assert.equal(coordinator.assessAutomaticMissionRecovery('history-0').allowed,false);
      assert.equal(readTransactions,1);
      assert(Object.entries(report).filter(([k])=>k!=='preservedInactiveMissionIdentities').every(([,rows])=>rows.length===0));
    } else assert(Object.values(report).every(rows=>rows.length===0));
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
    console.log("DORMANT_DURABLE_STARTUP "+JSON.stringify({dispatches:2,writeTransactions:0,readTransactions,
      preservedBarrier:hasBarrier,reportEntries:hasBarrier?1:0}));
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
function deniedHistoryFixture(abandonedCommand = false, context = null) {
  const f = context?.fixture ?? dormantFixture(), db = new DatabaseSync(f.dbPath), at = context?.requestedAt ?? "2026-09-29T00:00:00.000Z";
  const canonical = value => {
    const sort = v => Array.isArray(v) ? v.map(sort) : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
    return JSON.stringify(sort(value));
  };
  const hash = v => require("node:crypto").createHash("sha256").update(v).digest("hex");
  const put = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => "?").join()})`).run(...Object.values(row));
  const id = context?.id ?? "history-1", thread = id + "-thread", turn = context?.turn ?? id + "-turn", step = id + "-step", attempt = context?.attempt ?? id + "-attempt";
  db.exec("PRAGMA foreign_keys=ON");
  if (!context) {
  db.prepare("UPDATE missions SET status='CANCELLED',completed_at=? WHERE id=?").run(at, id);
  db.prepare("UPDATE mission_steps SET status='CANCELLED' WHERE mission_id=?").run(id);
  db.prepare("UPDATE mission_attempts SET status='INTERRUPTED' WHERE mission_id=?").run(id);
  const evidence = {threadStarted:true, observedThreadId:thread};
  const history = [{from:null,to:"PREPARED",at,evidence:null},
    {from:"PREPARED",to:"DISPATCHING",at,evidence:{sendAuthorized:true,transport:"exec_json",workflowRunId:id,physicalSendBoundary:true}},
    {from:"DISPATCHING",to:"ACKNOWLEDGED",at,evidence}];
  db.prepare("UPDATE dispatch_attempts SET state='ACKNOWLEDGED',version=4,evidence_json=?,transition_history_json=? WHERE id=?")
    .run(JSON.stringify(evidence), JSON.stringify(history), id + "-dispatch");
  }
  const rollout = f.rollouts[context ? 0 : 1];
  const records = fs.readFileSync(rollout, "utf8").trim().split("\n").map(JSON.parse);
  const cli = [];
  for (const [i, name] of (abandonedCommand||context?["shell_command"]:["shell_command", "apply_patch"]).entries()) {
    const patch = name === "apply_patch", op = `denied-op-${i}`, call = `denied-call-${i}`, item = "fixture-run:" + call;
    const abandoned=patch||abandonedCommand;
    const input = patch ? {input:"*** Begin Patch\n*** Add File: not-executed.txt\n+fixture\n*** End Patch"} : {command:"Set-Content -LiteralPath not-executed.txt -Value fixture"};
    const command = patch ? "Apply the requested file change" : "pwsh fixture denied command";
    const output = abandoned ? {cancelled:true,reason:"USER_STOP_REQUESTED"} : {approvalDecision:"DECLINED",approvalPhase:"TOOL_EXECUTION",executed:false};
    const inputJson = canonical(input), outputJson = JSON.stringify(output);
    put("mission_operations", {id:op,mission_id:id,step_id:step,attempt_id:attempt,operation_key:`${step}:${name}:${hash(inputJson)}`,
      tool_name:name,canonical_input_hash:hash(inputJson),safety_class:abandonedCommand?"NON_IDEMPOTENT_SIDE_EFFECT":"VERIFIABLE_SIDE_EFFECT",status:"CANCELLED",
      input_json:inputJson,output_json:outputJson,output_hash:hash(outputJson),expected_effect_json:JSON.stringify({relayCallId:call}),
      observed_effect_json:JSON.stringify({codexItemId:call,...(patch?{}:{codexExecutionCommand:command})}),created_at:at,updated_at:at,version:3});
    const method = patch ? "item/fileChange/requestApproval" : "item/commandExecution/requestApproval";
    const params = {threadId:thread,turnId:turn,itemId:call,...(patch?{grantRoot:null}:{command,cwd:f.root})};
    const request = canonical({id:i,method,params}), response = canonical({decision:abandoned?"cancel":"decline"});
    const identity = hash(canonical({id:i,method,threadId:thread,attemptId:attempt,operationId:op,serverName:null,phase:"TOOL_EXECUTION"}));
    const aid = "approval-" + identity.slice(0,32);
    const approval = {id:aid,conversation_id:id,mission_id:id,step_id:step,attempt_id:attempt,operation_id:op,
      operation_sequence:1,predecessor_approval_id:null,request_identity_key:identity,server_request_id_json:JSON.stringify(i),method,
      kind:patch?"FILE_CHANGE":"COMMAND",phase:"TOOL_EXECUTION",status:"RESOLVED",decision:abandoned?"CANCELLED":"DECLINED",
      response_state:abandoned?"ABANDONED":"SENT",app_server_thread_id:thread,app_server_turn_id:turn,app_server_item_id:call,
      request_json:request,request_hash:hash(request),operation_input_hash:hash(inputJson),
      scope_json:canonical({type:"EXACT_REQUEST",command:params.command??null,cwd:params.cwd??null,grantRoot:null,permissions:null,
        approvalPhase:"TOOL_EXECUTION",mcpServerName:null,mcpToolDescription:null,elicitationMode:null,elicitationId:null,requestedSchemaHash:null}),
      policy_json:canonical({sessionCaching:false,sandboxExpansion:false,amendmentsApplied:false}),response_json:response,response_hash:hash(response),
      decision_reason:abandoned?"app_server_session_terminated:TURN_INTERRUPTED:delivery_started=false":null,
      requested_at:at,expires_at:context?.time(0) ?? "2026-09-29T00:15:00.000Z",decided_at:at,response_sent_at:abandoned?null:at,resolved_at:at,updated_at:at,version:abandoned?2:4};
    put("approval_requests", approval);
    const snapshot = {approvalId:aid,conversationId:id,missionId:id,stepId:step,attemptId:attempt,operationId:op,
      requestIdentityKey:identity,operationSequence:1,predecessorApprovalId:null,kind:approval.kind,phase:approval.phase,method,
      requestHash:hash(request),responseHash:hash(response),status:"RESOLVED",decision:approval.decision,responseState:approval.response_state,version:approval.version};
    const stages = [
      ["REQUESTED", {...snapshot,responseHash:null,status:"REQUESTED",decision:"PENDING",responseState:"NONE",version:1}],
      ["DECISION_RECORDED", abandoned?snapshot:{...snapshot,status:"DECIDED",responseState:"PENDING",version:2}],
      [abandoned?"RESPONSE_ABANDONED":"RESPONSE_SENT",abandoned?snapshot:{...snapshot,status:"DECIDED",version:3}],
      ["RESOLVED",snapshot],
    ];
    stages.forEach(([event_type, value], n) => {
      const raw = canonical(value);
      put("approval_events",{id:aid+":"+(n+1),approval_id:aid,conversation_id:id,sequence:n+1,event_type,snapshot_json:raw,snapshot_hash:hash(raw),created_at:at});
    });
    put("messages",{id:op+"-call-message",conversation_id:id,seq:context?100+i*2:i*2+2,event_type:"TOOL_CALL",item_id:item,role:"tool",content:command,
      metadata_json:JSON.stringify({name,status:"in_progress"}),created_at:at});
    put("tool_calls",{id:op+"-ui",conversation_id:id,message_id:op+"-call-message",codex_item_id:item,name,command,
      status:abandoned?"in_progress":"failed",exit_code:abandoned?null:-1,started_at:at,completed_at:abandoned?null:at});
    if (!abandoned) {
      put("messages",{id:op+"-output-message",conversation_id:id,seq:context?101:3,event_type:"TOOL_OUTPUT",item_id:item,role:"tool",content:"",
        metadata_json:JSON.stringify({status:"declined",exitCode:null}),created_at:at});
      put("tool_outputs",{id:op+"-output",tool_call_id:op+"-ui",conversation_id:id,content:"exec command rejected by user",exit_code:-1,created_at:at});
    }
    cli.push({type:"response_item",payload:patch?{type:"custom_tool_call",name,call_id:call,input:input.input}
      :{type:"function_call",name,call_id:call,arguments:inputJson}},
      {type:"response_item",payload:{type:patch?"custom_tool_call_output":"function_call_output",call_id:call,
        output:patch?"aborted by user after 68.8s":"exec command rejected by user"}});
  }
  records.splice(context?records.length-1:5,0,...cli.map(r=>({...r,timestamp:at})));
  if(abandonedCommand){
    records.splice(records.findIndex(r=>r.payload.type==='function_call_output'),1);
    records.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough={turn_id:turn};
    records.at(-1).payload.reason='interrupted';
  }
  fs.writeFileSync(rollout,records.map(JSON.stringify).join("\n")+"\n");
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length,0);db.close();
  f.editRollout=edit=>{const rs=fs.readFileSync(rollout,"utf8").trim().split("\n").map(JSON.parse);edit(rs);fs.writeFileSync(rollout,rs.map(JSON.stringify).join("\n")+"\n");};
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

// Historical data only: the command below is never spawned. Exercise the
// approval writer's pre-send DISPATCHING and post-send/result checkpoint order.
function approvedCommandHistoryFixture(failedHandoff=false) {
  const id='history-0', at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const turn=id+(failedHandoff?'-turn-2':'-turn');
  const f=deniedHistoryFixture(false,{fixture:failedHandoff?authFailedHandoffFixture():resumedProviderFailureFixture(),id,
    attempt:id+(failedHandoff?'-handoff':'-attempt'),turn,requestedAt:at(.55),time:()=>at(900)});
  const d=new DatabaseSync(f.dbPath), hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const put=(t,r)=>d.prepare(`INSERT INTO ${t} (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(()=>'?').join()})`).run(...Object.values(r));
  const op=d.prepare("SELECT * FROM mission_operations WHERE id='denied-op-0'").get(), call='denied-call-0';
  const output={output:'fixture approved command result\r\n',status:'completed',exitCode:0}, raw=JSON.stringify(output);
  d.prepare("UPDATE mission_operations SET safety_class='NON_IDEMPOTENT_SIDE_EFFECT',status='COMPLETED',version=5,created_at=?,dispatch_started_at=?,completed_at=?,updated_at=?,output_json=?,output_hash=? WHERE id=?")
    .run(at(.5),at(.61),at(.7),at(.7),raw,hash(raw),op.id);
  const a=d.prepare('SELECT * FROM approval_requests').get(), response='{"decision":"accept"}';
  d.prepare("UPDATE approval_requests SET decision='APPROVED',response_json=?,response_hash=?,decided_at=?,response_sent_at=?,resolved_at=?,updated_at=? WHERE id=?")
    .run(response,hash(response),at(.6),at(.62),at(.64),at(.64),a.id);
  const events=d.prepare('SELECT * FROM approval_events ORDER BY sequence').all();d.exec('DELETE FROM approval_events');
  events.forEach((e,i)=>{const s=JSON.parse(e.snapshot_json);if(i){s.decision='APPROVED';s.responseHash=hash(response);}
    e.snapshot_json=JSON.stringify(s);e.snapshot_hash=hash(e.snapshot_json);e.created_at=at([.55,.6,.62,.64][i]);put('approval_events',e);});
  d.prepare("UPDATE tool_calls SET status='completed',exit_code=0,started_at=?,completed_at=? WHERE id=?").run(at(.545),at(.71),op.id+'-ui');
  d.prepare('UPDATE tool_outputs SET content=?,exit_code=0,created_at=? WHERE tool_call_id=?').run(output.output.replace(/\r\n/g,'\n'),at(.71),op.id+'-ui');
  d.prepare('UPDATE messages SET created_at=? WHERE id=?').run(at(.545),op.id+'-call-message');
  d.prepare('UPDATE messages SET content=?,metadata_json=?,created_at=? WHERE id=?').run(output.output.replace(/\r\n/g,'\n'),'{"status":"completed","exitCode":0}',at(.71),op.id+'-output-message');
  const states=[
    ['TOOL_DECISION',.5,{operationId:op.id,operationKey:op.operation_key,missionEvent:'TOOL_PREPARED',toolName:op.tool_name,safetyClass:'NON_IDEMPOTENT_SIDE_EFFECT',canonicalInputHash:op.canonical_input_hash}],
    ['MISSION_STATE_CHANGE',.54,{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op.id,codexItemId:call}],
    ['MODEL_CONTINUATION',.61,{operationId:op.id,status:'DISPATCHING',missionEvent:'TOOL_DISPATCH_STARTED',outputHash:null}],
    ['TOOL_DISPATCHED',.63,{operationId:op.id,status:'DISPATCHED',missionEvent:'TOOL_DISPATCHED',outputHash:null}],
    ['TOOL_COMPLETED',.701,{operationId:op.id,status:'COMPLETED',missionEvent:'TOOL_COMPLETED',outputHash:hash(raw),toolResultCommitted:true,authoritative:true}],
  ];
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  states.forEach(([event,time,state],i)=>{const text=JSON.stringify(state);cps.push({id:op.id+'-approved-cp-'+i,mission_id:id,step_id:op.step_id,attempt_id:op.attempt_id,operation_id:op.id,event_type:event,state_json:text,state_hash:hash(text),created_at:at(time),fencing_token:0});});
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');let previous=null;const lines=[];
  for(const [i,c]of cps.entries()){c.sequence=i+1;put('mission_checkpoints',c);const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,previousRecordHash:previous});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});lines.push(payload);previous=hash(payload);}
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(rs=>{for(const r of rs.filter(r=>r.payload.call_id===call)){r.payload.internal_chat_message_metadata_passthrough={turn_id:turn};
    r.timestamp=at(r.payload.type==='function_call'?.52:.69);if(r.payload.type==='function_call_output')r.payload.output='Exit code: 0\nWall time: 0.05 seconds\nOutput:\n'+output.output;}});
  return f;
}

// Existing approval/settlement writers retain FAILED v5 with completed_at NULL.
// Synthetic historical command text is data only and is never executed.
function approvedFailedHandoffFixture() {
  const f=approvedCommandHistoryFixture(true),d=new DatabaseSync(f.dbPath);
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const canonical=v=>JSON.stringify(Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))));
  const at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n*1000).toISOString();
  const op=d.prepare("SELECT * FROM mission_operations WHERE id='denied-op-0'").get();
  const input={command:JSON.parse(op.input_json).command,workdir:f.root,timeout_ms:120000,
    sandbox_permissions:'require_escalated',justification:'Historical fixture approval only'};
  const inputRaw=canonical(input),ih=hash(inputRaw),operationKey=op.step_id+':shell_command:'+ih;
  const output={output:"UnicodeEncodeError: 'gbk' codec cannot encode fixture\r\n",status:'failed',exitCode:1};
  const outputRaw=JSON.stringify(output),oh=hash(outputRaw),observed={...JSON.parse(op.observed_effect_json),appServerStatus:'failed'};
  d.prepare("UPDATE mission_operations SET status='FAILED',completed_at=NULL,input_json=?,canonical_input_hash=?,operation_key=?,output_json=?,output_hash=?,observed_effect_json=? WHERE id=?")
    .run(inputRaw,ih,operationKey,outputRaw,oh,JSON.stringify(observed),op.id);
  const a=d.prepare('SELECT * FROM approval_requests').get(),request=JSON.parse(a.request_json);request.params.reason=input.justification;
  const requestRaw=JSON.stringify(request),rh=hash(requestRaw);
  d.prepare('UPDATE approval_requests SET operation_input_hash=?,request_json=?,request_hash=? WHERE id=?').run(ih,requestRaw,rh,a.id);
  const events=d.prepare('SELECT * FROM approval_events').all();d.exec('DELETE FROM approval_events');
  for(const e of events){const s=JSON.parse(e.snapshot_json);s.requestHash=rh;e.snapshot_json=JSON.stringify(s);e.snapshot_hash=hash(e.snapshot_json);
    d.prepare(`INSERT INTO approval_events (${Object.keys(e).join()}) VALUES (${Object.keys(e).map(()=>'?').join()})`).run(...Object.values(e));}
  d.exec("UPDATE tool_calls SET status='failed',exit_code=1 WHERE id='denied-op-0-ui'");
  d.prepare('UPDATE tool_outputs SET content=?,exit_code=1 WHERE tool_call_id=?').run(output.output.replace(/\r\n/g,'\n'),op.id+'-ui');
  d.prepare('UPDATE messages SET content=?,metadata_json=? WHERE id=?').run(output.output.replace(/\r\n/g,'\n'),'{"status":"failed","exitCode":1}',op.id+'-output-message');
  const cps=d.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all();
  for(const c of cps){let s=JSON.parse(c.state_json);
    if(c.operation_id===op.id&&s.missionEvent==='TOOL_PREPARED'){s.operationKey=operationKey;s.canonicalInputHash=ih;}
    if(c.operation_id===op.id&&s.missionEvent==='TOOL_COMPLETED'){
      c.event_type='MISSION_STATE_CHANGE';s={missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,
        mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,
        strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:op.id,output_hash:oh,
        failure_signature:'fixture:TOOL_EXECUTION_ERROR:WHOLE_FILE_REWRITE',same_thread_required:true,semantic_decision_owner:'CODEX'};}
    if(s.missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED')c.created_at=at(.78);
    c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);
  }
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  d.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');const lines=[];let previous=null;
  for(const [i,c]of cps.entries()){c.sequence=i+1;
    d.prepare(`INSERT INTO mission_checkpoints (${Object.keys(c).join()}) VALUES (${Object.keys(c).map(()=>'?').join()})`).run(...Object.values(c));
    const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,timestamp:c.created_at,missionId:c.mission_id,
      stepId:c.step_id,attemptId:c.attempt_id,operationId:c.operation_id,eventType:c.event_type,payloadHash:c.state_hash,
      previousRecordHash:previous,redactedMetadata:{fencingToken:c.fencing_token}});
    d.prepare('INSERT INTO mission_journal_outbox(sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at,flushed_at) VALUES(?,?,?,?,?,?,?)')
      .run(c.sequence,c.id,payload,hash(payload),previous,c.created_at,c.created_at);lines.push(payload);previous=hash(payload);}
  d.close();fs.writeFileSync(f.journal,lines.join('\n')+'\n');
  f.editRollout(rs=>{for(const r of rs){if(r.type==='session_meta'||r.type==='turn_context')r.payload.cwd=f.root;
    if(r.payload.call_id==='denied-call-0'){
      if(r.payload.type==='function_call')r.payload.arguments=inputRaw;
      else r.payload.output='Exit code: 1\nWall time: 0.05 seconds\nOutput:\n'+output.output;}}
    rs.at(-1).timestamp=at(.77);});
  f.editApprovedCheckpoint=(index,edit)=>{const db=new DatabaseSync(f.dbPath),c=db.prepare('SELECT * FROM mission_checkpoints WHERE id=?').get(op.id+'-approved-cp-'+index);
    const s=JSON.parse(c.state_json);edit(s,c);c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);
    db.prepare('UPDATE mission_checkpoints SET state_json=?,state_hash=?,fencing_token=?,created_at=?,attempt_id=?,event_type=? WHERE id=?')
      .run(c.state_json,c.state_hash,c.fencing_token,c.created_at,c.attempt_id,c.event_type,c.id);db.close();};
  return f;
}

test('approved failed handoff history retains failed outcome without replay or success',()=>{
  const f=approvedFailedHandoffFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert(inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const d=new DatabaseSync(f.dbPath,{readOnly:true});try{
    assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
    const o=d.prepare("SELECT * FROM mission_operations WHERE id='denied-op-0'").get();
    assert.equal(o.status,'FAILED');assert.equal(o.completed_at,null);assert.equal(o.safety_class,'NON_IDEMPOTENT_SIDE_EFFECT');
    assert.equal(d.prepare("SELECT count(*) n FROM mission_verification_results WHERE mission_id='history-0'").get().n,0);
  }finally{d.close();}
  assert.equal(fs.existsSync(path.join(f.root,'not-executed.txt')),false);
});

for(const[name,edit]of[
  ['missing approval',f=>f.update(f.dbPath,'DELETE FROM approval_events; DELETE FROM approval_requests')],
  ['unknown approval response',f=>f.update(f.dbPath,"UPDATE approval_requests SET response_state='UNKNOWN',response_sent_at=NULL")],
  ['unresolved approval',f=>f.update(f.dbPath,"UPDATE approval_requests SET status='DECIDED',resolved_at=NULL")],
  ['declined approval',f=>f.update(f.dbPath,"UPDATE approval_requests SET decision='DECLINED'")],
  ['wrong approval hash',f=>f.update(f.dbPath,"UPDATE approval_requests SET response_hash='wrong'")],
  ['foreign approval turn',f=>f.update(f.dbPath,"UPDATE approval_requests SET app_server_turn_id='history-0-turn'")],
  ['approval audit decision',f=>f.editEvent(s=>s.decision='DECLINED')],
  ['expired decision',f=>f.update(f.dbPath,'UPDATE approval_requests SET expires_at=decided_at')],
  ['completed timestamp',f=>f.update(f.dbPath,"UPDATE mission_operations SET completed_at=updated_at WHERE id='denied-op-0'")],
  ['wrong operation version',f=>f.update(f.dbPath,"UPDATE mission_operations SET version=4 WHERE id='denied-op-0'")],
  ['UI false success',f=>f.update(f.dbPath,"UPDATE tool_calls SET status='completed',exit_code=0 WHERE id='denied-op-0-ui'")],
  ['UI wrong result',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='different' WHERE id='denied-op-0-output'")],
  ['UI starts after request',f=>f.update(f.dbPath,"UPDATE tool_calls SET started_at=completed_at WHERE id='denied-op-0-ui'")],
  ['foreign checkpoint fence',f=>f.editApprovedCheckpoint(3,(s,c)=>c.fencing_token=5)],
  ['foreign checkpoint attempt',f=>f.editApprovedCheckpoint(3,(s,c)=>c.attempt_id='history-0-attempt')],
  ['policy after terminal',f=>f.editApprovedCheckpoint(4,(s,c)=>c.created_at='2026-09-29T00:00:00.790Z')],
  ['policy replay',f=>f.editApprovedCheckpoint(4,s=>s.strategy_selected='REPLAY')],
  ['policy wrong hash',f=>f.editApprovedCheckpoint(4,s=>s.output_hash='wrong')],
  ['policy authority escalation',f=>f.editApprovedCheckpoint(4,s=>s.dispatchAuthorizationGranted=true)],
  ['empty signature',f=>f.editApprovedCheckpoint(4,s=>s.failure_signature=' ')],
  ['oversized signature',f=>f.editApprovedCheckpoint(4,s=>s.failure_signature='x'.repeat(8193))],
  ['control signature',f=>f.editApprovedCheckpoint(4,s=>s.failure_signature='x\ninvalid')],
  ['foreign conversation cwd',f=>f.update(f.dbPath,"UPDATE conversations SET cwd='C:/foreign' WHERE id='history-0'")],
  ['missing CLI session cwd',f=>f.editRollout(rs=>{delete rs.find(r=>r.type==='session_meta').payload.cwd;})],
  ['foreign CLI session cwd',f=>f.editRollout(rs=>{rs.find(r=>r.type==='session_meta').payload.cwd='C:/foreign';})],
  ['missing CLI turn cwd',f=>f.editRollout(rs=>{delete rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn-2').payload.cwd;})],
  ['foreign CLI turn cwd',f=>f.editRollout(rs=>{rs.find(r=>r.type==='turn_context'&&r.payload.turn_id==='history-0-turn-2').payload.cwd='C:/foreign';})],
  ['CLI foreign turn',f=>f.editRollout(rs=>{rs.find(r=>r.payload.call_id==='denied-call-0').payload.internal_chat_message_metadata_passthrough.turn_id='history-0-turn';})],
  ['CLI namespace',f=>f.editRollout(rs=>{rs.find(r=>r.payload.call_id==='denied-call-0').payload.namespace='foreign';})],
  ['CLI false zero exit',f=>f.editRollout(rs=>{const r=rs.find(r=>r.payload.call_id==='denied-call-0'&&r.payload.type==='function_call_output');r.payload.output=r.payload.output.replace('Exit code: 1','Exit code: 0');})],
  ['CLI missing output',f=>f.editRollout(rs=>{rs.splice(rs.findIndex(r=>r.payload.call_id==='denied-call-0'&&r.payload.type==='function_call_output'),1);})],
  ['CLI wrong arguments',f=>f.editRollout(rs=>{rs.find(r=>r.payload.call_id==='denied-call-0').payload.arguments='{}';})],
  ['CLI successful terminal',f=>f.editRollout(rs=>{delete rs.at(-1).payload.error;rs.at(-1).payload.last_agent_message='success';})],
])test('approved failed handoff history refuses '+name,()=>{
  const f=approvedFailedHandoffFixture();edit(f);const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});

test('approved committed command history is read-only and keeps failed Mission',()=>{
  const f=approvedCommandHistoryFixture(),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=inspectUnusedStorage(f.options);assert(r);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));f.unchanged();
  const d=new DatabaseSync(f.dbPath,{readOnly:true});
  assert.equal(d.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
  assert.equal(d.prepare("SELECT status FROM mission_operations WHERE id='denied-op-0'").get().status,'COMPLETED');d.close();
  assert.equal(fs.existsSync(path.join(f.root,'not-executed.txt')),false);
});

for(const[name,edit]of[
  ['missing approval',f=>f.update(f.dbPath,'DELETE FROM approval_events; DELETE FROM approval_requests')],
  ['unknown response',f=>f.update(f.dbPath,"UPDATE approval_requests SET response_state='UNKNOWN',response_sent_at=NULL")],
  ['unresolved response',f=>f.update(f.dbPath,"UPDATE approval_requests SET status='DECIDED',resolved_at=NULL")],
  ['declined decision',f=>f.update(f.dbPath,"UPDATE approval_requests SET decision='DECLINED'")],
  ['wrong response hash',f=>f.update(f.dbPath,"UPDATE approval_requests SET response_hash='wrong'")],
  ['approval audit decision',f=>f.editEvent(s=>s.decision='DECLINED')],
  ['approval audit version',f=>f.editEvent(s=>s.version=9)],
  ['decision expired',f=>f.update(f.dbPath,"UPDATE approval_requests SET expires_at=decided_at")],
  ['dispatch before decision',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='denied-op-0'")],
  ['scope expansion',f=>f.update(f.dbPath,"UPDATE approval_requests SET policy_json='{\"amendmentsApplied\":true,\"sandboxExpansion\":false,\"sessionCaching\":false}'")],
  ['foreign approval item',f=>f.update(f.dbPath,"UPDATE approval_requests SET app_server_item_id='foreign'")],
  ['foreign input hash',f=>f.update(f.dbPath,"UPDATE approval_requests SET operation_input_hash='foreign'")],
  ['wrong operation version',f=>f.update(f.dbPath,"UPDATE mission_operations SET version=4 WHERE id='denied-op-0'")],
  ['UI starts after approval',f=>f.update(f.dbPath,"UPDATE tool_calls SET started_at=completed_at WHERE id='denied-op-0-ui'")],
  ['UI result mismatch',f=>f.update(f.dbPath,"UPDATE tool_outputs SET content='different' WHERE id='denied-op-0-output'")],
  ['UI message mismatch',f=>f.update(f.dbPath,"UPDATE messages SET content='different' WHERE id='denied-op-0-output-message'")],
  ['UI result time mismatch',f=>f.update(f.dbPath,"UPDATE tool_outputs SET created_at='2026-09-29T00:00:00.800Z' WHERE id='denied-op-0-output'")],
  ['CLI foreign turn',f=>f.editRollout(rs=>{rs.find(r=>r.payload.call_id==='denied-call-0').payload.internal_chat_message_metadata_passthrough.turn_id='foreign';})],
  ['CLI foreign namespace',f=>f.editRollout(rs=>{rs.find(r=>r.payload.call_id==='denied-call-0').payload.namespace='foreign';})],
  ['CLI wrong argument',f=>f.editRollout(rs=>{rs.find(r=>r.payload.call_id==='denied-call-0').payload.arguments='{"command":"different"}';})],
  ['CLI result before send',f=>f.editRollout(rs=>{rs.find(r=>r.payload.call_id==='denied-call-0'&&r.payload.type==='function_call_output').timestamp='2026-09-29T00:00:00.610Z';})],
  ['CLI wrong result',f=>f.editRollout(rs=>{rs.find(r=>r.payload.call_id==='denied-call-0'&&r.payload.type==='function_call_output').payload.output='Exit code: 0\nWall time: 0.05 seconds\nOutput:\nwrong';})],
  ['CLI result missing',f=>f.editRollout(rs=>{rs.splice(rs.findIndex(r=>r.payload.call_id==='denied-call-0'&&r.payload.type==='function_call_output'),1);})],
  ['CLI result duplicated',f=>f.editRollout(rs=>{rs.splice(-1,0,rs.find(r=>r.payload.call_id==='denied-call-0'&&r.payload.type==='function_call_output'));})],
  ['CLI successful task substituted',f=>f.editRollout(rs=>{delete rs.at(-1).payload.error;rs.at(-1).payload.last_agent_message='success';})],
])test('approved committed command history refuses '+name,()=>{
  const f=approvedCommandHistoryFixture();edit(f);assert.throws(()=>inspectUnusedStorage(f.options));f.unchanged();
});

test('abandoned command approval with no CLI output requires correlated user abort',async()=>{
  const f=deniedHistoryFixture(true);const before=fs.readFileSync(f.dbPath);
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.businessOperationsReplayed,0);assert(fs.readFileSync(f.dbPath).equals(before));
});
for(const[name,edit]of [
 ['approval absent',f=>f.update(f.dbPath,'DELETE FROM approval_requests')],
 ['delivery started',f=>f.update(f.dbPath,"UPDATE approval_requests SET decision_reason='app_server_session_terminated:TURN_INTERRUPTED:delivery_started=true'")],
 ['terminal missing',f=>f.editRollout(rs=>rs.pop())],
 ['success terminal',f=>f.editRollout(rs=>{rs.at(-1).payload.type='task_complete';})],
 ['foreign call turn',f=>f.editRollout(rs=>{rs.find(r=>r.payload.type==='function_call').payload.internal_chat_message_metadata_passthrough.turn_id='foreign';})],
 ['fake execution result',f=>f.editRollout(rs=>{rs.splice(-1,0,{timestamp:rs.at(-1).timestamp,type:'response_item',payload:{type:'function_call_output',call_id:'denied-call-0',output:'Exit code: 0\nOutput:\ndone'}});})],
])test('abandoned command approval refuses '+name,async()=>{const f=deniedHistoryFixture(true);edit(f);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();});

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

function timeoutHistoryFixture(context = null) {
  const f=deniedHistoryFixture(false,context),db=new DatabaseSync(f.dbPath);
  const canonical=v=>JSON.stringify((function sort(x){return Array.isArray(x)?x.map(sort):x&&typeof x==="object"?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;})(v));
  const hash=v=>require("node:crypto").createHash("sha256").update(v).digest("hex");
  const at=context?.requestedAt ?? "2026-09-29T00:00:00.000Z", time=context?.time ?? (n=>"2026-09-29T00:15:00."+String(n).padStart(3,"0")+"Z");
  const op="denied-op-0",call="denied-call-0",id=context?.id ?? "history-1",step=id+"-step",attempt=context?.attempt ?? id+"-attempt";
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("DELETE FROM approval_events WHERE approval_id IN (SELECT id FROM approval_requests WHERE operation_id='denied-op-1'); DELETE FROM approval_requests WHERE operation_id='denied-op-1'; DELETE FROM tool_calls WHERE id='denied-op-1-ui'; DELETE FROM messages WHERE id='denied-op-1-call-message'; DELETE FROM mission_operations WHERE id='denied-op-1'");
  if (!context) {
  db.exec("UPDATE missions SET status='WAITING_USER',completed_at=NULL WHERE id='history-1'; UPDATE mission_steps SET status='WAITING_USER' WHERE mission_id='history-1'; UPDATE dispatch_attempts SET state='SETTLED' WHERE id='history-1-dispatch'");
  db.prepare("UPDATE mission_attempts SET status='FAILED_RECOVERABLE',started_at=?,ended_at=?,failure_class='WORKBENCH_PROCESS_LOST',failure_code='durable_work_turn_recovery_blocked',failure_summary='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error' WHERE id=?").run(at,time(7),attempt);
  }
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
  if(context) {
    const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all().sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||a.sequence-b.sequence);
    const remap=new Map(cps.map((c,i)=>[c.sequence,i+1]));
    db.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');journal.length=0;previous=null;
    for(const [i,c]of cps.entries()){
      const s=JSON.parse(c.state_json);if(s.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED')s.lastMeaningfulProgressSequence=remap.get(s.lastMeaningfulProgressSequence);
      c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);c.sequence=i+1;put('mission_checkpoints',c);
      const payload=canonical({schemaVersion:1,sequence:c.sequence,timestamp:c.created_at,missionId:c.mission_id,
        stepId:c.step_id,attemptId:c.attempt_id,operationId:c.operation_id,eventType:c.event_type,payloadHash:c.state_hash,
        previousRecordHash:previous,redactedMetadata:{fencingToken:c.fencing_token}});
      put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});journal.push(payload);previous=hash(payload);
    }
  }
  fs.writeFileSync(f.journal,journal.join("\n")+"\n");db.close();
  f.editRollout(rs=>{
    for(let i=rs.length-1;i>=0;i--)if(rs[i].payload.call_id==="denied-call-1"||rs[i].payload.type==="function_call_output"&&(!context||rs[i].payload.call_id===call))rs.splice(i,1);
    rs.find(r=>r.payload.type==="function_call"&&r.payload.call_id===call).payload.internal_chat_message_metadata_passthrough={turn_id:context?.turn ?? id+"-turn"};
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

function expiredNativeHistoryFixture(handoff = false) {
  const code='app_server_approval_expired',reason='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:'+code;
  const f=handoff?nativeCommandHistoryFixture():initialFailedNativeFixture(code);
  const id='history-0',attempt=id+(handoff?'-handoff':'-attempt'),turn=id+(handoff?'-turn-2':'-turn');
  if(handoff){
    f.update(f.dbPath,`UPDATE mission_attempts SET failure_summary='${reason}' WHERE id='${attempt}'`);
    f.editHandoffState('DURABLE_WORK_TURN_RECOVERY_BLOCKED',s=>s.reason=reason);
  }
  const stamp=ms=>new Date(Date.parse('2026-09-29T00:00:00Z')+ms).toISOString();
  return timeoutHistoryFixture({fixture:f,id,attempt,turn,requestedAt:stamp(handoff?550:700),time:n=>stamp((handoff?560:800)+n)});
}
function expiredMultiAddFixture(patchOverride=null) {
  const f=expiredNativeHistoryFixture(true),db=new DatabaseSync(f.dbPath),id='history-0',op=id+'-patch',call=op+'-call';
  const attempt=id+'-handoff',turn=id+'-turn-2',at=n=>new Date(Date.parse('2026-09-29T00:00:00Z')+n).toISOString();
  const hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
  const put=(table,r)=>db.prepare('INSERT INTO '+table+' ('+Object.keys(r).join()+') VALUES ('+Object.keys(r).map(()=>'?').join()+')').run(...Object.values(r));
  const files=[['zebra.txt','独立夹具甲\n'],['alpha.txt','独立夹具乙\n']];
  f.patchFiles=files.map(([relative,content])=>{const file=path.join(f.root,relative);fs.writeFileSync(file,content,{flag:'wx'});return file;});
  const patch=patchOverride??('*** Begin Patch\n'+files.map(([relative,content])=>'*** Add File: '+relative+'\n'+content.trimEnd().split('\n').map(l=>'+'+l).join('\n')).join('\n')+'\n*** End Patch');
  const input=JSON.stringify({input:patch}),ih=hash(input),changes=files.map(([,diff],i)=>({path:f.patchFiles[i],kind:{type:'add'},diff})).reverse();
  const output=JSON.stringify({status:'completed',changes}),item='fixture-run:'+call,stdout='Success. Updated the following files:\nA zebra.txt\nA alpha.txt\n';
  put('mission_operations',{id:op,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_key:id+'-step:apply_patch:'+ih,tool_name:'apply_patch',canonical_input_hash:ih,
    safety_class:'VERIFIABLE_SIDE_EFFECT',status:'COMPLETED',input_json:input,output_json:output,output_hash:hash(output),expected_effect_json:JSON.stringify({relayCallId:call}),
    observed_effect_json:JSON.stringify({codexItemId:call,changes,appServerStatus:'completed',nativeFileResultObserved:true,approvalRequestObserved:false,codexThreadId:id+'-thread',codexTurnId:turn}),
    created_at:at(490),updated_at:at(520),completed_at:at(520),version:3});
  const seq=db.prepare('SELECT max(seq) n FROM messages WHERE conversation_id=?').get(id).n;
  put('messages',{id:op+'-message',conversation_id:id,seq:seq+1,event_type:'TOOL_CALL',item_id:item,role:'tool',content:'Apply the requested file change',metadata_json:JSON.stringify({name:'apply_patch',status:'in_progress'}),created_at:at(501)});
  put('tool_calls',{id:op+'-ui',conversation_id:id,message_id:op+'-message',codex_item_id:item,name:'apply_patch',command:'Apply the requested file change',status:'completed',exit_code:0,started_at:at(501),completed_at:at(521)});
  put('messages',{id:op+'-output-message',conversation_id:id,seq:seq+2,event_type:'TOOL_OUTPUT',item_id:item,role:'tool',content:output,metadata_json:JSON.stringify({status:'completed',exitCode:0}),created_at:at(521)});
  put('tool_outputs',{id:op+'-output',tool_call_id:op+'-ui',conversation_id:id,content:output,exit_code:0,created_at:at(521)});
  const added=[['TOOL_DECISION',490,{operationId:op,operationKey:id+'-step:apply_patch:'+ih,missionEvent:'TOOL_PREPARED',toolName:'apply_patch',safetyClass:'VERIFIABLE_SIDE_EFFECT',canonicalInputHash:ih}],
    ['MISSION_STATE_CHANGE',500,{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op,codexItemId:call}],
    ['TOOL_DISPATCHED',520,{missionEvent:'NATIVE_FILE_RESULT_OBSERVED',operationId:op,codexItemId:call,status:'COMPLETED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false}],
    ['TOOL_COMPLETED',520,{missionEvent:'NATIVE_FILE_RESULT_COMMITTED',operationId:op,status:'COMPLETED',outputHash:hash(output),toolResultCommitted:true,authoritative:true}]];
  const cps=db.prepare('SELECT * FROM mission_checkpoints ORDER BY sequence').all(),last=cps.at(-1).sequence;
  for(const [i,[event,time,state]]of added.entries())cps.push({id:op+'-cp-'+i,sequence:last+i+1,mission_id:id,step_id:id+'-step',attempt_id:attempt,operation_id:op,event_type:event,state_json:JSON.stringify(state),state_hash:hash(JSON.stringify(state)),created_at:at(time),fencing_token:0});
  cps.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||a.sequence-b.sequence);
  const remap=new Map(cps.map((c,i)=>[c.sequence,i+1])),journal=[];let previous=null;
  db.exec('DELETE FROM mission_journal_outbox; DELETE FROM mission_checkpoints');
  for(const [i,c]of cps.entries()){
    const s=JSON.parse(c.state_json);if(s.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED')s.lastMeaningfulProgressSequence=remap.get(s.lastMeaningfulProgressSequence);
    c.state_json=JSON.stringify(s);c.state_hash=hash(c.state_json);c.sequence=i+1;put('mission_checkpoints',c);
    const payload=JSON.stringify({schemaVersion:1,sequence:c.sequence,timestamp:c.created_at,missionId:c.mission_id,stepId:c.step_id,attemptId:c.attempt_id,operationId:c.operation_id,eventType:c.event_type,payloadHash:c.state_hash,previousRecordHash:previous,redactedMetadata:{fencingToken:c.fencing_token}});
    put('mission_journal_outbox',{sequence:c.sequence,checkpoint_id:c.id,payload,payload_hash:hash(payload),previous_record_hash:previous,created_at:c.created_at,flushed_at:c.created_at});journal.push(payload);previous=hash(payload);
  }
  db.close();fs.writeFileSync(f.journal,journal.join('\n')+'\n');
  f.editRollout(rs=>{
    rs[0].payload.cwd=f.root;const meta={turn_id:turn},index=rs.findIndex(r=>Date.parse(r.timestamp)>Date.parse(at(499)));
    rs.splice(index,0,{timestamp:at(499),type:'response_item',payload:{type:'custom_tool_call',name:'apply_patch',status:'completed',call_id:call,input:patch,internal_chat_message_metadata_passthrough:meta}},
      {timestamp:at(510),type:'event_msg',payload:{type:'patch_apply_end',call_id:call,turn_id:turn,success:true,status:'completed',stdout,stderr:'',changes:Object.fromEntries(files.map(([,content],i)=>[f.patchFiles[i],{type:'add',content}]))}},
      {timestamp:at(515),type:'response_item',payload:{type:'custom_tool_call_output',call_id:call,output:'Exit code: 0\nWall time: 0.2 seconds\nOutput:\n'+stdout,internal_chat_message_metadata_passthrough:meta}});
  });
  return f;
}
test('expiry multi-add preserves two committed files, failed handoff and UNKNOWN without replay',async()=>{
  const f=expiredMultiAddFixture(),pins=[f.dbPath,f.journal,...f.rollouts,...f.patchFiles],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});assert.equal(db.prepare("SELECT status FROM missions WHERE id='history-0'").get().status,'WAITING_USER');
  assert.equal(db.prepare("SELECT status FROM mission_operations WHERE id='history-0-patch'").get().status,'COMPLETED');
  assert.equal(db.prepare("SELECT count(*) n FROM mission_operations WHERE status='PREPARED'").get().n,2);db.close();
});
for(const [name,mutate]of [
  ['second file mismatch',f=>fs.writeFileSync(f.patchFiles[1],'different')],
  ['second file missing',f=>fs.renameSync(f.patchFiles[1],f.patchFiles[1]+'.retained')],
  ['missing sent approval',f=>f.update(f.dbPath,"UPDATE approval_requests SET response_state='UNKNOWN',response_sent_at=NULL")],
  ['unknown patch status',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='history-0-patch'")],
  ['foreign native turn',f=>f.editRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.turn_id='foreign')],
  ['missing second effect',f=>f.editRollout(rs=>delete rs.find(r=>r.payload.type==='patch_apply_end').payload.changes[f.patchFiles[1]])],
  ['failed native patch',f=>f.editRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.success=false)],
  ['wrong stdout order',f=>f.editRollout(rs=>rs.find(r=>r.payload.type==='patch_apply_end').payload.stdout='Success. Updated the following files:\nA alpha.txt\nA zebra.txt\n')],
  ['success terminal',f=>f.editRollout(rs=>rs.at(-1).payload.type='task_complete')],
  ['terminal error',f=>f.editRollout(rs=>rs.at(-1).payload.error={message:'different'})],
])test('expiry multi-add refuses '+name,async()=>{const f=expiredMultiAddFixture();mutate(f);await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();});

for(const [name,body,reason]of [
  ['duplicate path','*** Add File: same.txt\n+x\n*** Add File: same.txt\n+y',/duplicate\/aliased paths/],
  ['case alias','*** Add File: SAME.txt\n+x\n*** Add File: same.txt\n+y',/duplicate\/aliased paths/],
  ['separator alias','*** Add File: sub/same.txt\n+x\n*** Add File: sub\\same.txt\n+y',/duplicate\/aliased paths/],
  ['traversal','*** Add File: ../outside.txt\n+x',/relative path/],
  ['reserved device','*** Add File: NUL.txt\n+x',/relative path/],
  ['mixed delete','*** Add File: first.txt\n+x\n*** Delete File: second.txt',/add-only lines/],
  ['empty second add','*** Add File: first.txt\n+x\n*** Add File: second.txt',/nonempty add/],
  ['count bound',Array.from({length:65},(_,i)=>'*** Add File: file'+i+'.txt\n+x').join('\n'),/add count/],
])test('expiry multi-add parser refuses '+name,async()=>{
  const f=expiredMultiAddFixture('*** Begin Patch\n'+body+'\n*** End Patch');
  await assert.rejects(reconcileUnusedRuntime(f.options),reason);f.unchanged();
});

for(const [fraction,earlyByMs]of [['562',1],['822',261],['999',438]])
test('legacy early expiry retains cancelled history and precise defect '+earlyByMs,async()=>{
  const f=expiredNativeHistoryFixture(true),expires='2026-09-29T00:00:00.'+fraction+'Z';
  f.update(f.dbPath,"UPDATE approval_requests SET expires_at='"+expires+"'");
  const pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
  const r=await reconcileUnusedRuntime(f.options);assert.equal(r.businessOperationsReplayed,0);
  assert.deepEqual(r.historicalApprovalAnomalies,[{missionId:'history-0',approvalId:r.historicalApprovalAnomalies[0].approvalId,
    kind:'LEGACY_COARSE_TIMEOUT_CANCELLED_NOT_EXECUTED',decidedAt:'2026-09-29T00:00:00.561Z',expiresAt:expires,earlyByMs}]);
  pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
});
for(const [name,sql]of [
  ['adjacent second',"UPDATE approval_requests SET expires_at='2026-09-29T00:00:01.000Z'"],
  ['distant deadline',"UPDATE approval_requests SET expires_at='2026-09-30T00:00:00.822Z'"],
  ['missing delivery',"UPDATE approval_requests SET expires_at='2026-09-29T00:00:00.822Z',response_state='UNKNOWN',response_sent_at=NULL"],
  ['unauthorized operation',"UPDATE approval_requests SET expires_at='2026-09-29T00:00:00.822Z'; UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='denied-op-0'"],
])test('legacy early expiry refuses '+name,async()=>{
  const f=expiredNativeHistoryFixture(true);f.update(f.dbPath,sql);const before=fs.readFileSync(f.dbPath);
  await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
});

for(const handoff of [false,true]) {
  const label=handoff?'handoff':'initial';
  test(`expiry native ${label} binds completed prefix and timeout without replay`,async()=>{
    const f=expiredNativeHistoryFixture(handoff),pins=[f.dbPath,f.journal,...f.rollouts],before=pins.map(p=>fs.readFileSync(p));
    const r=await reconcileUnusedRuntime(f.options);assert.equal(r.recovered,true);assert.equal(r.businessOperationsReplayed,0);
    pins.forEach((p,i)=>assert(fs.readFileSync(p).equals(before[i])));
    r.retained.forEach((x,i)=>{assert.equal(x.historicalExitCode,null);assert(fs.readFileSync(x.path).equals(f.before[i]));});
  });
  for(const [name,mutate]of [
    ['missing approval',f=>f.update(f.dbPath,'DELETE FROM approval_events; DELETE FROM approval_requests')],
    ['missing sent',f=>f.update(f.dbPath,"UPDATE approval_requests SET response_state='PENDING',response_sent_at=NULL")],
    ['unknown delivery',f=>f.update(f.dbPath,"UPDATE approval_requests SET response_state='UNKNOWN',response_sent_at=NULL")],
    ['dispatch occurred',f=>f.update(f.dbPath,"UPDATE mission_operations SET dispatch_started_at=created_at WHERE id='denied-op-0'")],
    ['foreign call',f=>f.update(f.dbPath,"UPDATE approval_requests SET app_server_item_id='foreign'")],
    ['missing abort',f=>f.editRollout(rs=>rs.pop())],
    ['success terminal',f=>f.editRollout(rs=>rs.at(-1).payload.type='task_complete')],
    ['unknown operation',f=>f.update(f.dbPath,"UPDATE mission_operations SET status='UNKNOWN' WHERE id='denied-op-0'")],
  ])test(`expiry native ${label} refuses ${name}`,async()=>{
    const f=expiredNativeHistoryFixture(handoff);mutate(f);const before=fs.readFileSync(f.dbPath);
    await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();assert(fs.readFileSync(f.dbPath).equals(before));
  });
  test(`expiry native ${label} refuses bare failure code without timeout`,async()=>{
    const f=handoff?failedHandoffFixture('app_server_approval_expired'):initialFailedNativeFixture('app_server_approval_expired');
    await assert.rejects(reconcileUnusedRuntime(f.options));f.unchanged();
  });
}

test('handoff timeout routes to approval audit, never raw command failure',async()=>{
  const f=nativeCommandHistoryFixture();
  f.update(f.dbPath,`UPDATE mission_operations SET status='CANCELLED',safety_class='NON_IDEMPOTENT_SIDE_EFFECT',completed_at=NULL,
    output_json='{"approvalDecision":"TIMED_OUT","approvalPhase":"TOOL_EXECUTION","executed":false}' WHERE id='history-0-native'`);
  const d=new DatabaseSync(f.dbPath),o=d.prepare("SELECT output_json FROM mission_operations WHERE id='history-0-native'").get();
  d.prepare("UPDATE mission_operations SET output_hash=? WHERE id='history-0-native'")
    .run(require('node:crypto').createHash('sha256').update(o.output_json).digest('hex'));d.close();
  await assert.rejects(reconcileUnusedRuntime(f.options),/denied approval coverage/);f.unchanged();
});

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

"use strict";
// Ordinary isolated-launch recovery, not installation recovery or a task executor.
// Historical ownership is retained byte-for-byte. No exit code is inferred, no
// operation is replayed. Only unused storage or correlated terminal history
// excluded by the existing startup recovery paths is eligible.
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const os = require("node:os");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const key = value => path.resolve(value).toLowerCase();
function need(ok, reason) {
  if (!ok) throw Object.assign(new Error(`Abandoned runtime recovery refused: ${reason}`),
    { code: "abandoned_runtime_unconfirmed" });
}
function ordinary(file, directory = false) {
  const s = fs.lstatSync(file, { bigint: true });
  need(!s.isSymbolicLink() && (directory ? s.isDirectory() : s.isFile())
    && key(fs.realpathSync(file)) === key(file) && (directory || s.nlink === 1n), "non-ordinary path");
  return s;
}
function bytes(file) {
  const a = ordinary(file), value = fs.readFileSync(file), b = ordinary(file);
  need(["ino", "dev", "size", "mtimeNs", "ctimeNs"].every(k => a[k] === b[k]), "file changed during read");
  return value;
}
function optional(file) {
  try { return bytes(file); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
function emptyDirectory(dir, inspectFile) {
  const entries = [];
  const walk = target => {
    const before = ordinary(target, true);
    entries.push({ path: key(target), ino: String(before.ino), mtimeNs: String(before.mtimeNs), ctimeNs: String(before.ctimeNs) });
    for (const name of fs.readdirSync(target).sort()) {
      const next = path.join(target, name);
      // Empty per-conversation directories are normal even before any dispatch.
      // Files, symlinks/reparse paths and concurrent directory changes still deny.
      if (inspectFile && fs.lstatSync(next).isFile()) {
        const value = bytes(next); inspectFile(next, value);
        entries.push({ path: key(next), sha256: hash(value) });
      } else { ordinary(next, true); walk(next); }
    }
    const after = ordinary(target, true);
    need(["ino", "dev", "mtimeNs", "ctimeNs"].every(k => before[k] === after[k]), "directory changed");
  };
  try { ordinary(dir, true); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  walk(dir); return hash(JSON.stringify(entries));
}

// Deliberately narrow: only explicitly correlated terminal histories; no active
// tools, unresolved effects, artifacts, continuations or unbound sessions. Reuse the recovery
// predicates rather than treating SETTLED (or process absence) as permission.
const DORMANT_TABLES = ["conversations", "workbench_meta", "messages", "session_links",
  "missions", "mission_steps", "mission_attempts", "mission_thread_leases", "mission_controls",
  "mission_checkpoints", "mission_journal_outbox", "mission_recovery_events",
  "dispatch_attempts", "work_turn_sequences", "sequenced_work_turns", "round_one_completion_authority", "turn_barrier_snapshots",
  "mission_operations", "tool_calls", "tool_outputs", "mission_verification_results", "approval_requests", "approval_events",
  "maintenance_runs", "maintenance_events"];

// Same canonicalization as mission/post-tool-recovery.ts:stableJson (this
// project's MIT implementation). Output hashes bind the original JSON bytes.
function stableJson(value) {
  const normalize = v => Array.isArray(v) ? v.map(normalize) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, normalize(v[k])])) : v;
  return JSON.stringify(normalize(value));
}
const dated = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const lf = value => value.replace(/\r\n/g, "\n");

// Match the existing MIT Workbench manager/logging display projection exactly.
// Only the UI comparison uses this: the ledger hash and CLI result still bind
// the original unredacted output. Redaction is not permission to lose raw proof.
function shellDisplayOutput(rawOutput) {
  const limit = 2 * 1024 * 1024;
  const display = rawOutput.split(/\r?\n/)
    .map(line => line.startsWith("ZHILUOPAN_ARTIFACT_RESULT:") ? "[智罗盘AI artifact registered]" : line).join("\n");
  const bounded = display.length <= limit ? display
    : `${display.slice(0, limit)}\n[Workbench display truncated at ${limit} characters]`;
  const text = bounded.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/(authorization|cookie|token|secret|api[_-]?key|session[_-]?key)\s*[:=]\s*([^\s,;]+)/gi,
      (_match, name) => `${name}=[REDACTED]`);
  return text.length > limit ? `${text.slice(0, limit)}…[truncated]` : text;
}

// Retained-history recognition only. Derived from this project's MIT
// approval.ts register/insertEvent/markResponseSent/settleSessionTerminated and
// actual fixed 0.146.1 receipts. ABANDONED or CANCELLED alone is not no-effects proof.
function inspectDeniedApproval(db, row, op, input, output, callId, observed, retained = false) {
  const timeout = output?.approvalDecision === "TIMED_OUT";
  const abandoned = !retained && output?.cancelled === true && output?.reason === 'USER_STOP_REQUESTED';
  const revision = row.retainedDeclinedRevision===op.id;
  need((retained ? row.initialFailedTurns?.length===1 && row.initialFailedTurns[0].id===op.attempt_id
      && row.missionStatus==='WAITING_USER' && row.stepStatus==='WAITING_USER' && row.attemptStatus==='FAILED_RECOVERABLE'
      && row.dispatchState==='SETTLED' && op.tool_name==='shell_command' && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT'
    : timeout ? row.missionStatus === "WAITING_USER" && ['NON_IDEMPOTENT_SIDE_EFFECT','VERIFIABLE_SIDE_EFFECT'].includes(op.safety_class)
    && op.tool_name === "shell_command" && row.attemptStatus === "FAILED_RECOVERABLE" && row.dispatchState === "SETTLED"
    : row.missionStatus === "CANCELLED" && (op.safety_class === "VERIFIABLE_SIDE_EFFECT"
      || (abandoned || revision) && op.tool_name === 'shell_command' && op.safety_class === 'NON_IDEMPOTENT_SIDE_EFFECT'))
    && op.status === (retained?"PREPARED":"CANCELLED") && op.dispatch_started_at === null && op.completed_at === null
    && op.version === (retained?2:3) && dated(op.created_at) && dated(op.updated_at), "denied operation was not pre-dispatch: "+op.id);
  const matches = db.prepare("SELECT * FROM approval_requests WHERE operation_id=?").all(op.id);
  need(matches.length === 1, "denied approval coverage");
  const a = matches[0], patch = op.tool_name === "apply_patch";
  const script=revision ? inspectNativeScriptMetadata(db,row,op,input,observed) : null;
  need(stableJson(observed) === stableJson({codexItemId:callId,
    ...(patch?{}:{codexExecutionCommand:observed.codexExecutionCommand})})
    && stableJson(JSON.parse(op.expected_effect_json)) === stableJson({relayCallId:callId,...(script?.snapshotEffect??{})}), "denied operation effect contradiction");
  need((patch || op.tool_name === "shell_command") && a.conversation_id === row.conversationId
    && a.mission_id === row.missionId && a.step_id === row.stepId && a.attempt_id === row.attemptId
    && a.operation_input_hash === op.canonical_input_hash && a.operation_sequence === 1
    && a.predecessor_approval_id === null && a.phase === "TOOL_EXECUTION"
    && a.kind === (patch ? "FILE_CHANGE" : "COMMAND")
    && a.method === (patch ? "item/fileChange/requestApproval" : "item/commandExecution/requestApproval")
    && a.app_server_thread_id === row.threadId && a.app_server_turn_id === row.turnId
    && a.app_server_item_id === callId && a.status === "RESOLVED", "denied approval lineage");
  const request = JSON.parse(a.request_json), params = request.params, serverId = JSON.parse(a.server_request_id_json);
  const identity = hash(stableJson({id:serverId,method:a.method,threadId:row.threadId,
    attemptId:row.attemptId,operationId:op.id,serverName:null,phase:a.phase}));
  need(((typeof serverId === "string" && serverId.length > 0) || Number.isSafeInteger(serverId))
    && request.id === serverId && request.method === a.method && params?.threadId === row.threadId
    && params.turnId === row.turnId && params.itemId === callId && hash(a.request_json) === a.request_hash
    && a.request_identity_key === identity && a.id === "approval-" + identity.slice(0,32)
    && hash(a.response_json) === a.response_hash, "denied approval request/response binding");
  need(stableJson(JSON.parse(a.policy_json)) === stableJson({amendmentsApplied:false,sandboxExpansion:false,sessionCaching:false})
    && stableJson(JSON.parse(a.scope_json)) === stableJson({type:"EXACT_REQUEST",command:params.command??null,
      cwd:params.cwd??null,grantRoot:params.grantRoot??null,permissions:null,approvalPhase:"TOOL_EXECUTION",
      mcpServerName:null,mcpToolDescription:null,elicitationMode:null,elicitationId:null,requestedSchemaHash:null}), "denied approval scope");
  need([a.requested_at,a.expires_at,a.decided_at,a.resolved_at,a.updated_at].every(dated)
    && Date.parse(op.created_at) <= Date.parse(a.requested_at) && Date.parse(a.requested_at) <= Date.parse(a.decided_at)
    && Date.parse(a.expires_at) > Date.parse(a.requested_at) && Date.parse(a.decided_at) <= Date.parse(a.resolved_at)
    && a.updated_at === a.resolved_at && Date.parse(a.resolved_at) <= Date.parse(row.endedAt)
    && (retained ? Date.parse(op.updated_at)<=Date.parse(a.requested_at)
      && Date.parse(a.resolved_at)<=Date.parse(row.initialFailedTurns[0].terminalInterruptedAt)
      && Date.parse(a.decided_at)<Date.parse(a.expires_at)
      : Date.parse(op.updated_at) >= Date.parse(a.decided_at))
    && Date.parse(op.updated_at) <= Date.parse(row.endedAt), "denied approval chronology");
  const expectedOutput = retained ? null : abandoned ? {cancelled:true,reason:"USER_STOP_REQUESTED"}
    : {approvalDecision:timeout?"TIMED_OUT":"DECLINED",approvalPhase:"TOOL_EXECUTION",executed:false};
  need(stableJson(output) === stableJson(expectedOutput), "denied operation result");
  if (abandoned || retained) {
    need((patch ? typeof input.input === "string" : typeof input.command==='string'
        && params.command===observed.codexExecutionCommand && (!retained || op.output_hash===null))
      && a.decision === "CANCELLED" && a.response_state === "ABANDONED"
      && a.response_sent_at === null && a.decided_at === a.resolved_at && a.version === 2
      && a.decision_reason === `app_server_session_terminated:${retained?'TURN_FAILED':'TURN_INTERRUPTED'}:delivery_started=false`
      && a.response_json === '{"decision":"cancel"}', "patch approval was not abandoned before delivery");
  } else {
    need(typeof input.command === "string" && params.command === observed.codexExecutionCommand
      && a.decision === (timeout?"TIMED_OUT":"DECLINED") && a.response_state === "SENT" && a.version === 4
      && a.response_json === (timeout?'{"decision":"cancel"}':'{"decision":"decline"}') && dated(a.response_sent_at)
      && Date.parse(a.response_sent_at) >= Date.parse(a.decided_at)
      && Date.parse(a.response_sent_at) <= Date.parse(a.resolved_at), "command approval was not declined");
  }
  const snapshot = {approvalId:a.id,conversationId:a.conversation_id,missionId:a.mission_id,stepId:a.step_id,
    attemptId:a.attempt_id,operationId:op.id,requestIdentityKey:identity,operationSequence:1,predecessorApprovalId:null,
    kind:a.kind,phase:a.phase,method:a.method,requestHash:a.request_hash,responseHash:a.response_hash,
    status:a.status,decision:a.decision,responseState:a.response_state,version:a.version};
  const stages = [
    ["REQUESTED",a.requested_at,{...snapshot,responseHash:null,status:"REQUESTED",decision:"PENDING",responseState:"NONE",version:1}],
    [timeout?"TIMED_OUT":"DECISION_RECORDED",a.decided_at,abandoned||retained?snapshot:{...snapshot,status:"DECIDED",responseState:"PENDING",version:2}],
    [abandoned||retained?"RESPONSE_ABANDONED":"RESPONSE_SENT",abandoned||retained?a.resolved_at:a.response_sent_at,abandoned||retained?snapshot:{...snapshot,status:"DECIDED",version:3}],
    ["RESOLVED",a.resolved_at,snapshot],
  ];
  const events = db.prepare("SELECT * FROM approval_events WHERE approval_id=? ORDER BY sequence").all(a.id);
  need(events.length === stages.length, "denied approval event coverage");
  events.forEach((e,i) => {
    const [type,at,value] = stages[i];
    need(e.id === a.id + ":" + (i+1) && e.sequence === i+1 && e.conversation_id === row.conversationId
      && e.event_type === type && e.created_at === at && hash(e.snapshot_json) === e.snapshot_hash
      && stableJson(JSON.parse(e.snapshot_json)) === stableJson(value), "denied approval audit mismatch");
  });
  let historicalDeadlineDefect=null;
  if(revision) {
    need(script?.snapshot && script.revisionPredecessorCalls?.length===2 && !timeout && !abandoned && !retained
      && params.command===input.command && typeof params.cwd==='string' && path.isAbsolute(params.cwd)
      && key(params.cwd)===key(path.dirname(script.snapshot.path)) && a.decision_reason===null
      && Number.isSafeInteger(params.startedAtMs) && params.startedAtMs>=Date.parse(op.created_at)
      && params.startedAtMs<=Date.parse(a.requested_at) && Date.parse(a.decided_at)<Date.parse(a.expires_at)
      && Date.parse(op.updated_at)>=Date.parse(a.response_sent_at) && Date.parse(op.updated_at)<=Date.parse(a.resolved_at),
      'declined revision exact request/cwd/chronology');
    const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(op.id);
    const states=[['TOOL_DECISION',{operationId:op.id,operationKey:op.operation_key,missionEvent:'TOOL_PREPARED',
      toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash}],
      ['MISSION_STATE_CHANGE',{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op.id,codexItemId:callId}]];
    need(cps.length===2 && cps.every((c,i)=>c.mission_id===row.missionId && c.step_id===row.stepId && c.attempt_id===op.attempt_id
      && c.event_type===states[i][0] && hash(c.state_json)===c.state_hash && stableJson(JSON.parse(c.state_json))===stableJson(states[i][1])
      && dated(c.created_at) && (i===0 ? c.created_at===op.created_at : c.sequence>cps[0].sequence
        && Date.parse(c.created_at)>=Date.parse(op.created_at) && Date.parse(c.created_at)<=Date.parse(a.requested_at))),
      'declined revision preparation/correlation');
  }
  if (timeout) {
    const attempt = db.prepare("SELECT * FROM mission_attempts WHERE id=?").get(row.attemptId);
    const decided=Date.parse(a.decided_at),expires=Date.parse(a.expires_at);
    // The old/current pre-fix expireDue writer used SQLite datetime(), which
    // truncated milliseconds. Retain its fully audited CANCEL, not a claim
    // that the exact deadline was met. This can never authorize/replay a tool.
    const coarseEarly=decided<expires && Math.floor(decided/1000)===Math.floor(expires/1000)
      && attempt?.failure_summary==='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:app_server_approval_expired';
    need(a.decision_reason === null && (decided>=expires || coarseEarly)
      && Date.parse(op.updated_at) >= Date.parse(a.response_sent_at) && Date.parse(op.updated_at) <= Date.parse(a.resolved_at)
      && attempt?.failure_class === "WORKBENCH_PROCESS_LOST" && attempt.failure_code === "durable_work_turn_recovery_blocked"
      && ['model_provider_error','app_server_approval_expired'].some(code=>attempt.failure_summary==='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:'+code)
      && dated(attempt.started_at) && Date.parse(attempt.started_at) <= Date.parse(op.created_at), "timeout attempt/deadline binding");
    if(coarseEarly)historicalDeadlineDefect={kind:'LEGACY_COARSE_TIMEOUT_CANCELLED_NOT_EXECUTED',
      decidedAt:a.decided_at,expiresAt:a.expires_at,earlyByMs:expires-decided};
    const states = [["TOOL_DECISION",{operationId:op.id,operationKey:op.operation_key,missionEvent:"TOOL_PREPARED",
      toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash}],
      ["MISSION_STATE_CHANGE",{missionEvent:"TOOL_EXECUTION_CORRELATED",operationId:op.id,codexItemId:callId}]];
    const checkpoints = db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence").all(op.id);
    need(checkpoints.length === states.length, "timeout checkpoint coverage");
    checkpoints.forEach((c,i)=>need(c.mission_id === row.missionId && c.step_id === row.stepId && c.attempt_id === row.attemptId
      && c.event_type === states[i][0] && hash(c.state_json) === c.state_hash
      && stableJson(JSON.parse(c.state_json)) === stableJson(states[i][1]) && dated(c.created_at)
      && (i === 0 ? c.created_at === op.created_at : Date.parse(c.created_at) >= Date.parse(op.created_at)
        && Date.parse(c.created_at) <= Date.parse(a.requested_at)), "timeout checkpoint binding"));
  }
  return {approvalId:a.id,patch,timeout,abandoned,revision,historicalDeadlineDefect,createdAt:op.created_at,requestedAt:a.requested_at,
    ...(script?{revisionPredecessorCalls:script.revisionPredecessorCalls,scriptContext:{cwd:path.dirname(script.snapshot.path),requiresTurnContext:true}}:{}),
    startedAt:db.prepare('SELECT started_at FROM mission_attempts WHERE id=?').get(row.attemptId)?.started_at,
    responseSentAt:a.response_sent_at,resolvedAt:a.resolved_at,turnId:row.turnId,endedAt:row.endedAt};
}

// Read-only recognition of the existing MIT approval.ts sendPending ->
// repository transitionOperation -> post-tool-recovery completeTool writer.
// A committed approved command can precede a failed Provider turn. Neither
// this audit nor the command's exit zero authorizes replay or Mission success.
function inspectApprovedCommandHistory(db,row,op,input,output,callId,observed) {
  // The existing writer leaves failed approved commands at v5 with no completed
  // timestamp. Reuse the same approval audit, never convert failure to success.
  const failed=op.status==='FAILED';
  const attempt=failed?row.waitingTurns?.find(a=>a.id===op.attempt_id):row.initialFailedTurns?.[0];
  need((failed?row.barrier && attempt?.component==='codex-agent-loop-handoff'
      && attempt.status==='FAILED_RECOVERABLE' && dated(attempt.terminalInterruptedAt):row.initialFailedTurns?.length===1)
    && attempt.id===op.attempt_id && attempt.terminalError
    && row.missionStatus==='WAITING_USER' && row.stepStatus==='WAITING_USER'
    && row.attemptStatus==='FAILED_RECOVERABLE' && row.dispatchState==='SETTLED'
    && op.tool_name==='shell_command' && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT'
    && (failed?op.completed_at===null:op.status==='COMPLETED') && op.version===5 && typeof input.command==='string'
    && (input.timeout_ms===undefined || Number.isSafeInteger(input.timeout_ms) && input.timeout_ms>=0)
    && typeof observed.codexExecutionCommand==='string' && observed.codexExecutionCommand.length>0
    && stableJson(observed)===stableJson({codexItemId:callId,codexExecutionCommand:observed.codexExecutionCommand,...(failed?{appServerStatus:'failed'}:{})})
    && stableJson(JSON.parse(op.expected_effect_json))===stableJson({relayCallId:callId})
    && typeof output?.output==='string' && (failed?Number.isSafeInteger(output.exitCode)&&output.exitCode!==0:output.exitCode===0)
    && stableJson(output)===stableJson({output:output.output,status:failed?'failed':'completed',exitCode:output.exitCode}),
  'approved command terminal history binding');
  const approvals=db.prepare('SELECT * FROM approval_requests WHERE operation_id=?').all(op.id),a=approvals[0];
  need(approvals.length===1 && a.conversation_id===row.conversationId && a.mission_id===row.missionId
    && a.step_id===row.stepId && a.attempt_id===op.attempt_id && a.operation_input_hash===op.canonical_input_hash
    && a.operation_sequence===1 && a.predecessor_approval_id===null && a.phase==='TOOL_EXECUTION'
    && a.kind==='COMMAND' && a.method==='item/commandExecution/requestApproval'
    && a.app_server_thread_id===row.threadId && a.app_server_turn_id===row.turnId && a.app_server_item_id===callId
    && a.status==='RESOLVED' && a.decision==='APPROVED' && a.response_state==='SENT' && a.version===4
    && a.decision_reason===null && a.response_json==='{"decision":"accept"}', 'approved command exact approval');
  const request=JSON.parse(a.request_json),params=request.params,serverId=JSON.parse(a.server_request_id_json);
  const identity=hash(stableJson({id:serverId,method:a.method,threadId:row.threadId,attemptId:op.attempt_id,
    operationId:op.id,serverName:null,phase:a.phase}));
  need(((typeof serverId==='string' && serverId.length>0)||Number.isSafeInteger(serverId))
    && request.id===serverId && request.method===a.method && params?.threadId===row.threadId
    && params.turnId===row.turnId && params.itemId===callId && params.command===observed.codexExecutionCommand
    && typeof params.cwd==='string' && params.cwd.length>0 && hash(a.request_json)===a.request_hash
    && hash(a.response_json)===a.response_hash && a.request_identity_key===identity
    && a.id==='approval-'+identity.slice(0,32), 'approved command request/response binding');
  need(stableJson(JSON.parse(a.policy_json))===stableJson({amendmentsApplied:false,sandboxExpansion:false,sessionCaching:false})
    && stableJson(JSON.parse(a.scope_json))===stableJson({type:'EXACT_REQUEST',command:params.command,cwd:params.cwd,
      grantRoot:null,permissions:null,approvalPhase:'TOOL_EXECUTION',mcpServerName:null,mcpToolDescription:null,
      elicitationMode:null,elicitationId:null,requestedSchemaHash:null}), 'approved command exact scope');
  let retainedCommandContext;
  if(failed) {
    const cwd=db.prepare('SELECT cwd FROM conversations WHERE id=?').get(row.conversationId)?.cwd;
    need(input.command.trim().length>0 && input.command.length<=65536
      && Object.keys(input).every(k=>['command','workdir','timeout_ms','sandbox_permissions','justification'].includes(k))
      && input.sandbox_permissions==='require_escalated' && typeof input.justification==='string'
      && input.justification.trim().length>0 && params.reason===input.justification
      && typeof cwd==='string' && path.isAbsolute(cwd) && path.isAbsolute(params.cwd) && key(params.cwd)===key(cwd)
      && typeof input.workdir==='string' && path.isAbsolute(input.workdir) && key(input.workdir)===key(cwd),
    'approved failed command retained request context');
    // Historical permission text is bound evidence, not permission to dispatch.
    retainedCommandContext={cwd,requiresTurnContext:true};
  }
  const settledAt=failed?op.updated_at:op.completed_at;
  const times=[op.created_at,a.requested_at,a.decided_at,op.dispatch_started_at,a.response_sent_at,a.resolved_at,settledAt,op.updated_at,row.endedAt];
  need(times.every(dated) && times.every((t,i)=>!i||Date.parse(t)>=Date.parse(times[i-1]))
    && dated(a.expires_at) && Date.parse(a.decided_at)<Date.parse(a.expires_at)
    && a.updated_at===a.resolved_at && (failed||op.completed_at===op.updated_at)
    && Date.parse(op.created_at)>=Date.parse(attempt.started_at), 'approved command chronology');
  const snapshot={approvalId:a.id,conversationId:a.conversation_id,missionId:a.mission_id,stepId:a.step_id,
    attemptId:a.attempt_id,operationId:op.id,requestIdentityKey:identity,operationSequence:1,predecessorApprovalId:null,
    kind:a.kind,phase:a.phase,method:a.method,requestHash:a.request_hash,responseHash:a.response_hash,
    status:a.status,decision:a.decision,responseState:a.response_state,version:a.version};
  const stages=[
    ['REQUESTED',a.requested_at,{...snapshot,responseHash:null,status:'REQUESTED',decision:'PENDING',responseState:'NONE',version:1}],
    ['DECISION_RECORDED',a.decided_at,{...snapshot,status:'DECIDED',responseState:'PENDING',version:2}],
    ['RESPONSE_SENT',a.response_sent_at,{...snapshot,status:'DECIDED',version:3}],
    ['RESOLVED',a.resolved_at,snapshot],
  ];
  const events=db.prepare('SELECT * FROM approval_events WHERE approval_id=? ORDER BY sequence').all(a.id);
  need(events.length===4,'approved command audit coverage');
  events.forEach((e,i)=>need(e.id===a.id+':'+(i+1) && e.sequence===i+1 && e.conversation_id===row.conversationId
    && e.event_type===stages[i][0] && e.created_at===stages[i][1] && hash(e.snapshot_json)===e.snapshot_hash
    && stableJson(JSON.parse(e.snapshot_json))===stableJson(stages[i][2]),'approved command audit binding'));
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(op.id);
  need(cps.length===5,'approved command checkpoint coverage');
  const policy=failed?JSON.parse(cps[4].state_json):null;
  if(failed)need(typeof policy.failure_signature==='string' && policy.failure_signature.trim().length>0
    && policy.failure_signature.length<=8192 && !/[\x00-\x1f\x7f]/.test(policy.failure_signature),
  'approved failed command policy signature');
  const states=[
    ['TOOL_DECISION',{operationId:op.id,operationKey:op.operation_key,missionEvent:'TOOL_PREPARED',toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash}],
    ['MISSION_STATE_CHANGE',{missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op.id,codexItemId:callId}],
    ['MODEL_CONTINUATION',{operationId:op.id,status:'DISPATCHING',missionEvent:'TOOL_DISPATCH_STARTED',outputHash:null}],
    ['TOOL_DISPATCHED',{operationId:op.id,status:'DISPATCHED',missionEvent:'TOOL_DISPATCHED',outputHash:null}],
    failed?['MISSION_STATE_CHANGE',{missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,
      mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,
      strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:op.id,
      output_hash:op.output_hash,failure_signature:policy.failure_signature,same_thread_required:true,semantic_decision_owner:'CODEX'}]
      :['TOOL_COMPLETED',{operationId:op.id,status:'COMPLETED',missionEvent:'TOOL_COMPLETED',outputHash:op.output_hash,toolResultCommitted:true,authoritative:true}],
  ];
  const starts=failed?db.prepare("SELECT * FROM mission_checkpoints WHERE attempt_id=? AND event_type='MODEL_CONTINUATION' AND operation_id IS NULL").all(op.attempt_id)
    .filter(c=>JSON.parse(c.state_json).missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED')
    :db.prepare("SELECT * FROM mission_checkpoints WHERE attempt_id=? AND event_type='MODEL_REQUEST_CREATED' AND operation_id IS NULL").all(op.attempt_id);
  need(cps.length===5 && starts.length===1,'approved command checkpoint coverage');
  cps.forEach((c,i)=>need(c.mission_id===row.missionId && c.step_id===row.stepId && c.attempt_id===op.attempt_id
    && c.fencing_token===starts[0].fencing_token && c.sequence>(i?cps[i-1].sequence:starts[0].sequence)
    && c.event_type===states[i][0] && hash(c.state_json)===c.state_hash
    && stableJson(JSON.parse(c.state_json))===stableJson(states[i][1]) && dated(c.created_at)
    && Date.parse(c.created_at)>=Date.parse(i?cps[i-1].created_at:op.created_at)
    && Date.parse(c.created_at)<=Date.parse(failed?attempt.terminalInterruptedAt:row.endedAt),'approved command checkpoint binding'));
  // markResponseSent samples its timestamp before the DISPATCHED checkpoint.
  // Native CLI output and DB completion are independent receipt streams.
  need(cps[0].created_at===op.created_at && Date.parse(cps[1].created_at)<=Date.parse(a.requested_at)
    && Date.parse(cps[2].created_at)>=Date.parse(op.dispatch_started_at) && Date.parse(cps[2].created_at)<=Date.parse(a.response_sent_at)
    && Date.parse(cps[3].created_at)>=Date.parse(a.response_sent_at) && Date.parse(cps[3].created_at)<=Date.parse(a.resolved_at)
    && Date.parse(cps[4].created_at)>=Date.parse(settledAt), 'approved command checkpoint chronology');
  return {approvalId:a.id,operationId:op.id,createdAt:op.created_at,correlatedAt:cps[1].created_at,
    requestedAt:a.requested_at,responseSentAt:a.response_sent_at,committedAt:cps[4].created_at,endedAt:row.endedAt,
    ...(failed?{exitCode:output.exitCode,dispatchStartedAt:op.dispatch_started_at,settledAt,policyAt:cps[4].created_at,
      retainedCommandContext,disposition:'FAILED_OUTCOME_ONLY_NOT_REPLAYABLE',businessEffectVerified:false}:{})};
}

// Builtin update_plan has no command/file UI item in the existing App Server
// mapper. Fixed Codex 0.146.1 plan.rs emits PlanUpdate and "Plan updated".
// Recognize only fully correlated terminal histories; keep the old misclassified
// PREPARED ledger untouched. This is not a general PREPARED/no-effects exception.
function inspectNativeBuiltin(db, row, op, input, output, callId, observed) {
  const noGoal = op.tool_name === "get_goal";
  const legacy = op.status === "PREPARED";
  // A verified first-turn barrier and ended handoff chain also contain genuine
  // completed plans. Keep that success local to its turn; the Mission and any
  // unresolved later commands remain failed/blocked and cannot be replayed.
  const first = row.waitingTurns?.[0];
  const endedHandoff = !noGoal && row.unstartedHandoff && row.succeededHandoffDispatch?.attemptId === row.attemptId
    && row.waitingTurns?.[1]?.status === 'SUCCEEDED' && row.waitingTurns[1].codex_turn_id === row.turnId;
  // Reuse inspectCompletedRepairHistory's ordinary initial-turn/verifier proof,
  // including the final hash, drained dispatch and independent PASS verdict.
  // A completed checklist alone must never establish a completed Mission.
  const ordinaryFirst = row.ordinaryCompletedTurns?.[0];
  const ordinarySucceeded = !noGoal && !legacy && row.missionStatus === 'COMPLETED' && row.stepStatus === 'COMPLETED'
    && row.ordinaryCompletedTurns?.length === 2 && row.ordinaryCompletedTurns[1].component === 'mission-verifier'
    && ordinaryFirst.id === row.attemptId && ordinaryFirst.component === 'codex'
    && ordinaryFirst.status === 'SUCCEEDED' && row.attemptStatus === 'SUCCEEDED' && ordinaryFirst.codex_turn_id === row.turnId;
  const succeeded = ordinarySucceeded || !legacy && row.barrier && row.initialFinalHash === row.barrier.finalHash
    && row.attemptStatus === "SUCCEEDED" && (endedHandoff || first?.id === row.attemptId
    && first.component === "codex" && first.status === "SUCCEEDED" && first.codex_turn_id === row.turnId);
  const successfulTerminalAt = ordinarySucceeded ? JSON.parse(row.dispatchHistory)[3].at : endedHandoff
    ? JSON.parse(row.succeededHandoffDispatch.dispatchHistory)[3].at : row.barrier?.terminalAt;
  need((ordinarySucceeded || row.missionStatus === "WAITING_USER" && (row.attemptStatus === "FAILED_RECOVERABLE" || succeeded))
    && row.dispatchState === "SETTLED" && observed === null
    && stableJson(JSON.parse(op.expected_effect_json)) === stableJson({relayCallId:callId})
    && db.prepare("SELECT count(*) n FROM approval_requests WHERE operation_id=?").get(op.id).n === 0, "native plan history/effect binding");
  // Fixed Codex 0.146.1 ext/goal/src/tool.rs handle_get/GoalToolResponse and
  // the existing persistToolOutputs writer: a query returning no goal has no
  // UI item or state mutation. Admit only the locally observed ended-barrier
  // case; active goals, mutations and unknown queries are not covered here.
  if (noGoal) need(!legacy && succeeded && stableJson(input) === "{}"
    && typeof output?.output === "string"
    && stableJson(JSON.parse(output.output)) === stableJson({goal:null,remainingTokens:null,completionBudgetReport:null}),
    "native goal query contract");
  else need(op.tool_name === "update_plan" && !Array.isArray(input) && Object.keys(input).every(k=>["explanation","plan"].includes(k))
    && (input.explanation == null || typeof input.explanation === "string")
    && Array.isArray(input.plan) && input.plan.length > 0 && input.plan.length <= 32
    && input.plan.every(p=>p && Object.keys(p).sort().join() === "status,step"
      && typeof p.step === "string" && p.step.length > 0 && p.step.length <= 2000
      && ["pending","in_progress","completed"].includes(p.status))
    && input.plan.filter(p=>p.status === "in_progress").length <= 1, "native plan arguments");
  const a = db.prepare("SELECT * FROM mission_attempts WHERE id=?").get(row.attemptId);
  // Reuse the fully checked initial failure chain, including its exact Provider
  // terminal. Authentication failure alone is not evidence of a settled plan.
  const authAttempt = !legacy && !noGoal && row.initialFailedTurns?.find(failed =>
    failed.id === a?.id && failed.failure_summary === "WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:chatgpt_authentication_required"
    && failed.providerFailureCompletedAt && failed.terminalError);
  need(a && (succeeded ? a.status === "SUCCEEDED" && [a.failure_class,a.failure_code,a.failure_summary].every(v=>v===null)
    : a.failure_class === "WORKBENCH_PROCESS_LOST" && a.failure_code === "durable_work_turn_recovery_blocked"
      && (a.failure_summary === "WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error" || authAttempt))
    && [a.started_at,op.created_at,op.updated_at,row.endedAt].every(dated)
    && Date.parse(a.started_at) <= Date.parse(op.created_at) && Date.parse(op.created_at) <= Date.parse(op.updated_at)
    && Date.parse(op.updated_at) <= Date.parse(row.endedAt), "native plan attempt/chronology");
  if (legacy) {
    need(op.safety_class === "NON_IDEMPOTENT_SIDE_EFFECT" && op.version === 1
      && op.dispatch_started_at === null && op.completed_at === null && op.created_at === op.updated_at
      && output === null && op.output_hash === null, "legacy native plan ledger contradiction");
  } else {
    need(op.status === "COMPLETED" && op.safety_class === "READ_ONLY" && op.version === 4
      && dated(op.dispatch_started_at) && dated(op.completed_at)
      && Date.parse(op.created_at) <= Date.parse(op.dispatch_started_at)
      && Date.parse(op.dispatch_started_at) <= Date.parse(op.completed_at) && op.updated_at === op.completed_at
      && hash(op.output_json) === op.output_hash
      && stableJson(output) === stableJson({callId,type:"function_call_output",output:noGoal?output.output:"Plan updated",status:null}), "completed native plan ledger contradiction");
  }
  const states = [["TOOL_DECISION",{operationId:op.id,operationKey:op.operation_key,missionEvent:"TOOL_PREPARED",
    toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash}]];
  if (!legacy) states.push(
    ["MODEL_CONTINUATION",{operationId:op.id,status:"DISPATCHING",missionEvent:"TOOL_DISPATCH_STARTED",outputHash:null}],
    ["TOOL_DISPATCHED",{operationId:op.id,status:"DISPATCHED",missionEvent:"TOOL_DISPATCHED",outputHash:null}],
    ["TOOL_COMPLETED",{operationId:op.id,status:"COMPLETED",missionEvent:"TOOL_COMPLETED",outputHash:op.output_hash,toolResultCommitted:true,authoritative:true}]);
  const checkpoints = db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence").all(op.id);
  need(checkpoints.length === states.length, "native plan checkpoint coverage");
  checkpoints.forEach((c,i)=>{
    need(c.mission_id === row.missionId && c.step_id === row.stepId && c.attempt_id === row.attemptId
      && c.operation_id === op.id && c.event_type === states[i][0] && hash(c.state_json) === c.state_hash
      && stableJson(JSON.parse(c.state_json)) === stableJson(states[i][1]) && dated(c.created_at)
      && c.fencing_token === checkpoints[0].fencing_token && (!i || c.sequence > checkpoints[i-1].sequence)
      && (i === 0 ? c.created_at === op.created_at : Date.parse(c.created_at) >= Date.parse(op.dispatch_started_at)
        && Date.parse(c.created_at) >= Date.parse(checkpoints[i-1].created_at)
        // transitionOperation timestamps the result before mutateWithCheckpoint
        // takes its own clock reading. Bind order and the ended turn, not clock equality.
        && (i === 3 ? Date.parse(c.created_at) >= Date.parse(op.completed_at)
          && Date.parse(c.created_at) <= Date.parse(succeeded ? successfulTerminalAt : row.endedAt)
          : Date.parse(c.created_at) <= Date.parse(op.completed_at))), "native plan checkpoint binding");
  });
  return {legacy,succeeded:Boolean(succeeded),turnId:row.turnId,startedAt:a.started_at,endedAt:row.endedAt,createdAt:op.created_at,completedAt:op.completed_at,
    ...(authAttempt ? {authTerminalError:authAttempt.terminalError} : {})};
}

// Recognize only the observed, fully ended READ_ONLY failure chain. A FAILED
// row or nonzero exit alone is not recovery evidence; no operation is replayed
// or changed to COMPLETED, and its historical completed_at stays NULL.
function inspectFailedReadOnly(db, row, op, output, callId, observed) {
  need(row.missionStatus === "WAITING_USER" && row.attemptStatus === "FAILED_RECOVERABLE"
    && row.dispatchState === "SETTLED" && op.tool_name === "shell_command" && op.safety_class === "READ_ONLY"
    && op.status === "FAILED" && op.version === 5 && op.completed_at === null
    && stableJson(JSON.parse(op.expected_effect_json)) === stableJson({relayCallId:callId})
    && typeof observed.codexExecutionCommand === "string"
    && stableJson(observed) === stableJson({codexItemId:callId,codexExecutionCommand:observed.codexExecutionCommand,appServerStatus:"failed"})
    && db.prepare("SELECT count(*) n FROM approval_requests WHERE operation_id=?").get(op.id).n === 0, "failed read-only ledger binding: "+op.id);
  need(typeof output.output === "string" && Number.isSafeInteger(output.exitCode) && output.exitCode !== 0
    && stableJson(output) === stableJson({output:output.output,status:"failed",exitCode:output.exitCode}), "failed read-only result binding");
  const a = db.prepare("SELECT * FROM mission_attempts WHERE id=?").get(row.attemptId);
  need(a && a.failure_class === "WORKBENCH_PROCESS_LOST" && a.failure_code === "durable_work_turn_recovery_blocked"
    && a.failure_summary === "WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error"
    && [a.started_at,op.created_at,op.dispatch_started_at,op.updated_at,row.endedAt].every(dated)
    && Date.parse(a.started_at) <= Date.parse(op.created_at)
    && Date.parse(op.created_at) <= Date.parse(op.dispatch_started_at)
    && Date.parse(op.dispatch_started_at) <= Date.parse(op.updated_at)
    && Date.parse(op.updated_at) <= Date.parse(row.endedAt), "failed read-only attempt/chronology");
  const cps = db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence").all(op.id);
  need(cps.length === 5, "failed read-only checkpoint coverage");
  const policy = JSON.parse(cps[4].state_json);
  // Diagnostic text is opaque audit data, not an authorization or success claim.
  need(typeof policy.failure_signature === "string" && policy.failure_signature.length > 0, "failed read-only policy signature");
  const states = [
    ["TOOL_DECISION",{operationId:op.id,operationKey:op.operation_key,missionEvent:"TOOL_PREPARED",
      toolName:op.tool_name,safetyClass:"READ_ONLY",canonicalInputHash:op.canonical_input_hash}],
    ["MISSION_STATE_CHANGE",{missionEvent:"TOOL_EXECUTION_CORRELATED",operationId:op.id,codexItemId:callId}],
    ["MODEL_CONTINUATION",{operationId:op.id,status:"DISPATCHING",missionEvent:"TOOL_DISPATCH_STARTED",outputHash:null}],
    ["TOOL_DISPATCHED",{operationId:op.id,status:"DISPATCHED",missionEvent:"TOOL_DISPATCHED",outputHash:null}],
    ["MISSION_STATE_CHANGE",{missionEvent:"MISSION_RECOVERY_POLICY_APPLIED",schema_version:1,
      mission_event:"MISSION_RECOVERY_POLICY_APPLIED",failure_type:"TOOL_FAILURE",attempt_count:1,
      strategy_selected:"RETURN_RAW_TOOL_RESULT_TO_CODEX",result:"PASSTHROUGH",operation_id:op.id,
      output_hash:op.output_hash,failure_signature:policy.failure_signature,same_thread_required:true,semantic_decision_owner:"CODEX"}],
  ];
  cps.forEach((c,i)=>need(c.mission_id === row.missionId && c.step_id === row.stepId && c.attempt_id === row.attemptId
    && c.event_type === states[i][0] && hash(c.state_json) === c.state_hash
    && stableJson(JSON.parse(c.state_json)) === stableJson(states[i][1]) && dated(c.created_at)
    && Date.parse(c.created_at) >= Date.parse(i ? cps[i-1].created_at : op.created_at)
    && Date.parse(c.created_at) <= Date.parse(row.endedAt)
    && (i !== 0 || c.created_at === op.created_at)
    && (i !== 2 || c.created_at === op.dispatch_started_at)
    && (i !== 3 || Date.parse(c.created_at) <= Date.parse(op.updated_at))
    && (i !== 4 || Date.parse(c.created_at) >= Date.parse(op.updated_at)), "failed read-only checkpoint binding"));
  return {exitCode:output.exitCode,createdAt:op.created_at,dispatchStartedAt:op.dispatch_started_at,
    dispatchedAt:cps[3].created_at,settledAt:op.updated_at,policyAt:cps[4].created_at};
}

// settleAppServerToolItem retains CANCELLED when a PREPARED command returns a
// failed result without an approval callback. It does not prove non-execution.
// Bind the raw nonzero read-only result and its passthrough policy in an ended
// successful chain; do not rewrite status, invent dispatch time or replay it.
// Reuse the bounded literal-write/read grammar from this project's MIT
// mission/verifier.ts:verifiedFailedLiteralWrite. Never execute retained text.
// A verified file outcome is not command success, approval, or replay authority.
function nativeLiteralFile(db,row,input,observed,relative) {
  const cwd=db.prepare('SELECT cwd FROM conversations WHERE id=?').get(row.conversationId)?.cwd;
  // Codex 0.146.1 shell_command resolves an omitted workdir from its turn
  // environment (handlers/mod.rs:resolve_workdir_base_path, Apache-2.0,
  // 79b4f03d35962b005b007a015113b38930711665). This only prepares an expected
  // path. The conversation cwd is NOT proof: inspectTerminalRollout must bind
  // the pending path to session_meta + a prior same-turn context before any
  // file inspection/admission. No command arguments or ledger are rewritten.
  const requiresTurnContext=!Object.hasOwn(input,'workdir');
  need(typeof cwd==='string' && path.isAbsolute(cwd)
    && (requiresTurnContext ? Object.keys(input).every(k=>k==='command')
      : typeof input.workdir==='string' && path.isAbsolute(input.workdir) && key(input.workdir)===key(cwd))
    && (observed.codexExecutionCwd==null || typeof observed.codexExecutionCwd==='string'
      && path.isAbsolute(observed.codexExecutionCwd) && key(observed.codexExecutionCwd)===key(cwd)),
  'native partial effect cwd evidence shape');
  need(typeof relative==='string' && relative.length>0 && !path.isAbsolute(relative)
    && !/[\x00-\x1f<>:"|?*\[\]]/.test(relative), 'native partial effect literal path');
  const segments=relative.replace(/^\.\//,'').replace(/^\.\\/,'').split(/[\\/]/);
  need(segments.every(s=>s && s!=='.' && s!=='..' && !/[. ]$/.test(s)
    && !/^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(s)),
  'native partial effect relative path');
  return {cwd,file:path.resolve(cwd,...segments),segments,...(requiresTurnContext?{requiresTurnContext:true}:{})};
}

function inspectCompletedRawFailure(db,row,op,input,output,callId,observed) {
  const committed=op.status === "FAILED";
  const {effect,snapshot,snapshotEffect,revisionPredecessorCalls}=inspectNativeScriptMetadata(db,row,op,input,observed);
  const initialFailed=row.initialFailedTurns?.[0];
  // A proven revision can end with a nonzero native result before the Provider
  // fails. Keep both failures unchanged; an error is not replay authorization.
  const initialFailureTerminal=initialFailed?.terminalInterruptedAt
    ?? (committed && revisionPredecessorCalls ? initialFailed?.providerFailureCompletedAt : null);
  // The native writer can commit a failed mixed read/write before the initial
  // Provider turn fails. Reuse the exact failed-turn/CLI terminal and retained
  // command-context proofs; this is not literal-file verification or replay.
  const retainedProviderEffect=committed && !snapshot && op.safety_class==='VERIFIABLE_SIDE_EFFECT'
    && initialFailed?.id===row.attemptId && initialFailed.component==='codex'
    && dated(initialFailed.providerFailureCompletedAt) && initialFailed.terminalError;
  const retainedInitialFailure=committed&&row.missionStatus==='WAITING_USER'&&row.stepStatus==='WAITING_USER'
    &&initialFailed?.id===row.attemptId&&initialFailed.status==='FAILED_RECOVERABLE'
    &&dated(initialFailureTerminal)&&Date.parse(op.updated_at)<=Date.parse(initialFailureTerminal)
    &&(retainedProviderEffect || ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].includes(op.safety_class));
  const handoff=row.waitingTurns?.find(a=>a.id===row.attemptId);
  const retainedHandoffFailure=committed && row.barrier && row.missionStatus==='WAITING_USER'
    && row.stepStatus==='WAITING_USER' && handoff?.component==='codex-agent-loop-handoff'
    && handoff.status==='FAILED_RECOVERABLE' && dated(handoff.terminalInterruptedAt)
    && Date.parse(op.updated_at)<=Date.parse(handoff.terminalInterruptedAt)
    && ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].includes(op.safety_class);
  const initial=(row.ordinaryCompletedTurns ?? row.failedRepairTurns ?? row.retainedCodexTurns)?.[0];
  const retainedClosedFailure=committed && !snapshot && row.missionStatus==='FAILED_TERMINAL' && row.stepStatus==='FAILED'
    && (row.retainedCodexTurns?.length===1 || row.failedRepairTurns?.length>=2 && row.failedRepairTurns.length<=4
      && row.failedRepairTurns.every((a,i)=>a.component===(i?'verify-gap-repair':'codex')))
    && initial?.id===row.attemptId
    && initial.component==='codex' && initial.status==='SUCCEEDED' && op.safety_class==='VERIFIABLE_SIDE_EFFECT'
    && typeof input.command==='string' && !/^\s*Set-Content\b/i.test(input.command);
  const partial=!retainedClosedFailure && committed && op.safety_class==='VERIFIABLE_SIDE_EFFECT'
    && (row.missionStatus==='FAILED_TERMINAL' && row.stepStatus==='FAILED'
      || row.missionStatus==='COMPLETED' && row.stepStatus==='COMPLETED' && row.ordinaryCompletedTurns)
    && initial?.id===row.attemptId && initial.component==='codex' && initial.status==='SUCCEEDED';
  const retainedTerminalFailure=committed && row.missionStatus==='FAILED_TERMINAL' && row.stepStatus==='FAILED'
    && row.earlyNoProgress===true && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT';
  const retainedCancelledFailure=committed&&row.missionStatus==='CANCELLED'&&row.stepStatus==='CANCELLED'
    &&row.retainedCodexTurns?.length===1&&row.retainedCodexTurns[0].id===row.attemptId
    &&row.retainedCodexTurns[0].status==='INTERRUPTED'&&op.safety_class==='READ_ONLY';
  need((row.missionStatus === "COMPLETED" || row.waitingTurns || row.failedRepairTurns || row.retainedCodexTurns || retainedInitialFailure)
    && (retainedHandoffFailure || retainedInitialFailure || retainedCancelledFailure || (row.ordinaryCompletedTurns ?? row.completedTurns ?? row.waitingTurns ?? row.failedRepairTurns ?? row.retainedCodexTurns)?.some(a=>a.id===row.attemptId && a.status==="SUCCEEDED"))
    && (committed || op.status === "CANCELLED") && op.version === 3 && (partial || retainedClosedFailure || retainedHandoffFailure || retainedInitialFailure || retainedTerminalFailure || op.safety_class === "READ_ONLY")
    && op.tool_name === "shell_command" && typeof input.command === "string"
    && op.dispatch_started_at === null && op.completed_at === null
    && [op.created_at,op.updated_at,row.endedAt].every(dated)
    && Date.parse(op.created_at)<=Date.parse(op.updated_at) && Date.parse(op.updated_at)<=Date.parse(row.endedAt)
    && Number.isInteger(output.exitCode) && output.exitCode!==0 && typeof output.output === "string"
    && stableJson(output)===stableJson({output:output.output,status:"failed",exitCode:output.exitCode})
    && stableJson(effect)===stableJson({relayCallId:callId,...snapshotEffect})
    && typeof observed.codexExecutionCommand === "string" && observed.codexExecutionCommand.length>0
    && stableJson(observed)===stableJson({codexItemId:callId,codexExecutionCommand:observed.codexExecutionCommand,appServerStatus:"failed",
      ...(committed?{nativeCommandResultObserved:true,approvalRequestObserved:false,codexThreadId:row.threadId,codexTurnId:row.turnId}:{}),
      ...(committed && Object.hasOwn(observed,'codexExecutionCwd')?{codexExecutionCwd:observed.codexExecutionCwd}:{})}),
  "completed raw failure retained shape: " + op.id);
  // The native result writer also records cwd for read-only failures. It is
  // descriptive metadata here, not proof of file effects or dispatch permission.
  if(committed)need(!Object.hasOwn(observed,'codexExecutionCwd') || observed.codexExecutionCwd===null
    || typeof observed.codexExecutionCwd==='string' && path.isAbsolute(observed.codexExecutionCwd),
  'committed raw failure cwd shape');
  need(db.prepare("SELECT count(*) n FROM approval_requests WHERE operation_id=?").get(op.id).n===0,
    "completed raw failure unexpected approval");
  const cps=db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence").all(op.id);
  const hasPolicy=cps.length===(committed?5:3);
  // The native writer commits four checkpoints before any optional passthrough
  // annotation. Only bounded snapshot-bearing native failures use this shape.
  need(hasPolicy || committed && snapshot && cps.length===4,"completed raw failure checkpoint coverage");
  const policy=cps.at(-1),signature=hasPolicy?JSON.parse(policy.state_json).failure_signature:null;
  // The MIT historical analyzer also labels PowerShell here-strings as whole
  // file rewrites. In an ended handoff, that diagnostic is descriptive only:
  // retain a committed conservative failure without claiming its effects are
  // settled. New diagnostic shapes additionally require exact CLI cwd context.
  const retainedHandoffDiagnostic=retainedHandoffFailure && !snapshot && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT'
    && !(typeof signature==='string' && signature.endsWith(':TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION'));
  const retainedFailureContext=retainedClosedFailure || retainedHandoffDiagnostic
    || retainedInitialFailure && retainedProviderEffect;
  // The unchanged MIT RepairEvidenceAnalyzer tests TEST_EXECUTION before the
  // READ_ONLY safety class. Preserve that annotation on a committed failed
  // read only; all nonzero result, checkpoint, UI and CLI bindings still apply.
  // A validated close-refused or repair-only terminal chain retains a failed
  // outcome. Its historical diagnostic is not evidence that the command was
  // read-only or that any child/file effect settled. Keep the literal-write
  // proof separate, including its rejection of unsupported Set-Content forms.
  if(hasPolicy)need(typeof signature === "string" && (retainedFailureContext
    ? signature.trim().length>0 && signature.length<=8192 && !/[\x00-\x1f]/.test(signature)
    : (signature.endsWith(partial?":TOOL_EXECUTION_ERROR:WHOLE_FILE_REWRITE":":TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION")
    || committed && op.safety_class==='READ_ONLY' && signature.endsWith(':TOOL_EXECUTION_ERROR:TEST_EXECUTION')
    ||(retainedInitialFailure||retainedTerminalFailure)&&signature.endsWith(':TOOL_EXECUTION_ERROR:OTHER_MUTATION')
    // Existing MIT RepairEvidenceAnalyzer.classifyRepairDiagnostic emits
    // TEST_IMPORT_ERROR for Python's ModuleNotFoundError. Recognize only the
    // observed complete one-frame traceback in an already committed, ended
    // initial failure. No module is imported and no side effect is retried.
    ||retainedInitialFailure && signature.endsWith(':TEST_IMPORT_ERROR:OTHER_MUTATION')
      && /^Traceback \(most recent call last\):\r?\n  File "<string>", line [1-9]\d*, in <module>\r?\nModuleNotFoundError: No module named '[A-Za-z0-9_.-]+'\r?\n?$/.test(output.output))),
    "completed raw failure policy signature: "+op.id);
  const expected=[
    {operationId:op.id,operationKey:op.operation_key,missionEvent:"TOOL_PREPARED",toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash},
    {missionEvent:"TOOL_EXECUTION_CORRELATED",operationId:op.id,codexItemId:callId},
    ...(committed?[
      {missionEvent:"NATIVE_COMMAND_RESULT_OBSERVED",operationId:op.id,codexItemId:callId,status:"FAILED",retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false},
      {missionEvent:"NATIVE_COMMAND_RESULT_COMMITTED",operationId:op.id,status:"FAILED",outputHash:op.output_hash,toolResultCommitted:true,authoritative:true},
    ]:[]),
    ...(hasPolicy?[{missionEvent:"MISSION_RECOVERY_POLICY_APPLIED",schema_version:1,mission_event:"MISSION_RECOVERY_POLICY_APPLIED",failure_type:"TOOL_FAILURE",attempt_count:1,
      strategy_selected:"RETURN_RAW_TOOL_RESULT_TO_CODEX",result:"PASSTHROUGH",operation_id:op.id,output_hash:op.output_hash,failure_signature:signature,same_thread_required:true,semantic_decision_owner:"CODEX"}]:[]),
  ];
  need(cps.every((c,i)=>c.mission_id===row.missionId && c.step_id===row.stepId && c.attempt_id===row.attemptId
    && c.event_type===(i===0?"TOOL_DECISION":committed&&i===2?"TOOL_DISPATCHED":"MISSION_STATE_CHANGE") && hash(c.state_json)===c.state_hash
    && stableJson(JSON.parse(c.state_json))===stableJson(expected[i]) && dated(c.created_at)
    && (i===0 ? c.created_at===op.created_at : Date.parse(c.created_at)>=Date.parse(cps[i-1].created_at))
    && Date.parse(c.created_at)<=Date.parse(row.endedAt))
    && Date.parse(cps[1].created_at)<=Date.parse(op.updated_at) && Date.parse(policy.created_at)>=Date.parse(op.updated_at),
  "completed raw failure checkpoint binding");
  if(committed) need(cps[2].created_at===op.updated_at && cps[3].created_at===op.updated_at
    && db.prepare("SELECT request_id FROM mission_attempts WHERE id=?").get(row.attemptId)?.request_id?.startsWith("app-server-approval:"),
  "committed raw failure observation binding");
  if(snapshot)need(cps.every((c,i)=>c.fencing_token===cps[0].fencing_token && (!i || c.sequence>cps[i-1].sequence)),
    'failed script checkpoint fence/order');
  if(retainedHandoffFailure)need((!Object.hasOwn(observed,'codexExecutionCwd') || observed.codexExecutionCwd===null
      || typeof observed.codexExecutionCwd==='string' && path.isAbsolute(observed.codexExecutionCwd))
    && Date.parse(op.created_at)>=Date.parse(handoff.started_at)
    && cps.every(c=>Date.parse(c.created_at)<=Date.parse(handoff.terminalInterruptedAt)),
  'failed handoff native result chronology');
  let retainedCommandContext;
  if(retainedFailureContext) {
    const cwd=db.prepare('SELECT cwd FROM conversations WHERE id=?').get(row.conversationId)?.cwd;
    need(hasPolicy && input.command.trim().length>0 && input.command.length<=65536
      && Object.keys(input).every(k=>['command','workdir','timeout_ms'].includes(k))
      && (!Object.hasOwn(input,'timeout_ms') || Number.isSafeInteger(input.timeout_ms) && input.timeout_ms>=0)
      && typeof cwd==='string' && path.isAbsolute(cwd)
      && (!Object.hasOwn(input,'workdir') || typeof input.workdir==='string' && path.isAbsolute(input.workdir) && key(input.workdir)===key(cwd))
      && typeof observed.codexExecutionCwd==='string' && path.isAbsolute(observed.codexExecutionCwd)
      && key(observed.codexExecutionCwd)===key(cwd)
      && Date.parse(op.created_at)>=Date.parse((retainedHandoffDiagnostic?handoff:retainedProviderEffect?initialFailed:initial).started_at)
      && cps.every((c,i)=>c.fencing_token===cps[0].fencing_token && (!i || c.sequence>cps[i-1].sequence)),
    'retained failed command context/checkpoint binding: '+op.id);
    retainedCommandContext={cwd:observed.codexExecutionCwd,requiresTurnContext:true};
  }
  let nativeFileEffect=null;
  if(partial) {
    need(input.command.length<=65536 && Date.parse(op.created_at)>=Date.parse(initial.started_at)
      && cps.every((c,i)=>c.fencing_token===cps[0].fencing_token && (!i || c.sequence>cps[i-1].sequence)),
    'native partial effect attempt/checkpoint binding');
    const match=/^\s*Set-Content[ \t]+-LiteralPath[ \t]+(?:'(?<quotedPath>[^'\r\n]+)'|(?<barePath>[.\p{L}\p{N}_][\p{L}\p{N}_.\/\\-]*))[ \t]+-Value[ \t]+'(?<value>[^'\x00-\x1f]*)'(?:[ \t]+(?<noNewline>-NoNewline))?[ \t]*(?:;|\r?\n)\s*(?:Write-Output[ \t]+'[^'\x00-\x1f]*'[ \t]*(?:;|\r?\n)\s*)?exit[ \t]+(?<exitCode>[1-9][0-9]*)[ \t]*;?\s*$/iu.exec(input.command);
    need(match && Number(match.groups.exitCode)===output.exitCode, 'native partial effect bounded failed write');
    nativeFileEffect={...nativeLiteralFile(db,row,input,observed,match.groups.quotedPath ?? match.groups.barePath),operationId:op.id,
      content:match.groups.value+(match.groups.noNewline?'':process.platform==='win32'?'\r\n':'\n'),settledAt:op.updated_at,
      disposition:'FAILED_WRITE_OUTCOME_ONLY_NOT_REPLAYABLE',commandSucceeded:false};
  }
  const attempt=db.prepare('SELECT started_at,ended_at FROM mission_attempts WHERE id=?').get(row.attemptId);
  const startedAt=attempt?.started_at,terminalAt=handoff?.terminalInterruptedAt ?? attempt?.ended_at;
  need(dated(startedAt) && dated(terminalAt) && Date.parse(startedAt)<=Date.parse(op.created_at)
    && Date.parse(op.updated_at)<=Date.parse(terminalAt),'raw result ended attempt binding');
  return {rawPassthrough:true,nativeCommitted:committed,startedAt,terminalAt,exitCode:output.exitCode,createdAt:op.created_at,dispatchStartedAt:cps[1].created_at,
    ...(revisionPredecessorCalls?{revisionPredecessorCalls}:{}),
    dispatchedAt:cps[1].created_at,settledAt:op.updated_at,policyAt:policy.created_at,...(nativeFileEffect?{nativeFileEffect}:{}),
    ...(retainedHandoffFailure||retainedClosedFailure||retainedProviderEffect?{disposition:'FAILED_OUTCOME_ONLY_NOT_REPLAYABLE',businessEffectVerified:false}:{}),
    ...(retainedFailureContext?{attemptId:row.attemptId,retainedSafetyClass:op.safety_class,retainedCommandContext}:{})};
}

// Fixed 0.146.1 may complete a sandboxed native file change without requesting
// approval. The old result ingress then threw on a retroactive DISPATCHING
// transition. Recognize only the observed single-add shape, never rewrite its
// PREPARED ledger/UI, grant an approval, resume the failed turn or replay it.
// Also bind the committed shape emitted by settleUnpromptedAppServerFileChange:
// completion observation is not a historical dispatch-authorization timestamp.
// A later succeeded repair may repeat the exact full contents of its verified
// initial add with an empty diff. Other updates/deletes/moves remain unrecognized.
function inspectNativePatchHistory(db, row, op, input, output, callId, observed) {
  const completed = op.status === "COMPLETED";
  const stopped=completed && row.retainedStoppedRevision && row.retainedStoppedAttempt===op.attempt_id;
  const stoppedTurn=stopped && row.retainedCodexTurns?.find(a=>a.id===op.attempt_id);
  const handoff=row.succeededHandoffDispatch?.attemptId===row.attemptId;
  const failedHandoff=row.failedHandoffDispatch?.attemptId===row.attemptId;
  if(handoff)row={...row,...row.succeededHandoffDispatch};
  if(failedHandoff)row={...row,...row.failedHandoffDispatch};
  const failedTurn=row.waitingTurns?.find(a=>a.id===row.attemptId);
  // The handoff chain and timeout audit are independently bound before/after
  // this operation. A committed patch is not undone by a later interrupted turn.
  const interrupted=stopped || completed && failedHandoff && failedTurn?.terminalInterruptedAt
    && failedTurn.failure_summary==='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:app_server_approval_expired';
  const resume=handoff||failedHandoff;
  const repairAttempt = row.failedRepairTurns?.find(a=>a.id===row.attemptId);
  const repair = row.missionStatus==="FAILED_TERMINAL" && row.stepStatus==="FAILED"
    && repairAttempt?.component==="verify-gap-repair" && repairAttempt.status==="SUCCEEDED";
  // As for native command results, a validated close-refusal chain retains
  // its succeeded initial turn. This never promotes the failed Mission.
  const retainedInitial = row.missionStatus === "FAILED_TERMINAL" && row.stepStatus === "FAILED"
    && row.retainedCodexTurns?.length === 1 && row.retainedCodexTurns[0].id === row.attemptId
    && row.retainedCodexTurns[0].component === "codex" && row.retainedCodexTurns[0].status === "SUCCEEDED";
  const succeeded = (row.missionStatus === "COMPLETED" || row.waitingTurns || row.failedRepairTurns || retainedInitial) && row.attemptStatus === "SUCCEEDED"
    && (repair || handoff || retainedInitial || (row.ordinaryCompletedTurns ?? row.completedTurns ?? row.waitingTurns ?? row.failedRepairTurns)?.[0]?.id === row.attemptId);
  need((stopped || (succeeded ? completed : row.missionStatus === "WAITING_USER" && row.attemptStatus === "FAILED_RECOVERABLE"))
    && row.dispatchState === "SETTLED" && (completed || op.status === "PREPARED") && op.version === (completed ? 3 : 2)
    && op.safety_class === "VERIFIABLE_SIDE_EFFECT" && op.dispatch_started_at === null
    && (completed ? dated(op.completed_at) && op.updated_at === op.completed_at && hash(op.output_json) === op.output_hash
      : output === null && op.output_hash === null && op.completed_at === null)
    && stableJson(JSON.parse(op.expected_effect_json)) === stableJson({relayCallId:callId})
    && (completed || stableJson(observed) === stableJson({codexItemId:callId}))
    && [op.created_at,op.updated_at,row.endedAt].every(dated)
    && Date.parse(op.created_at) <= Date.parse(op.updated_at) && Date.parse(op.updated_at) <= Date.parse(row.endedAt),
    "native patch retained ledger shape: "+op.id);
  need(db.prepare("SELECT count(*) n FROM approval_requests WHERE operation_id=?").get(op.id).n === 0,
    "native patch has approval history");
  const attempt = db.prepare("SELECT * FROM mission_attempts WHERE id=?").get(row.attemptId);
  // Authentication can fail after an already committed file change. Accept
  // only the independently checked initial failure chain; its exact error is
  // still matched to the dispatch and raw CLI terminal below. Never replay it.
  const authAttempt = completed && !succeeded && row.initialFailedTurns?.find(a=>
    a.id===attempt?.id && a.failure_summary==='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:chatgpt_authentication_required'
    && a.providerFailureCompletedAt && a.terminalError);
  need(attempt.request_id?.startsWith("app-server-approval:") && dated(attempt.started_at)
    && Date.parse(attempt.started_at) <= Date.parse(op.created_at)
    && (stopped ? attempt.id===stoppedTurn?.id && attempt.component==='codex' && attempt.status==='INTERRUPTED'
      && [attempt.failure_class,attempt.failure_code,attempt.failure_summary].every(v=>v===null)
      : succeeded ? attempt.component === (repair ? "verify-gap-repair" : handoff?'codex-agent-loop-handoff':"codex") && attempt.status === "SUCCEEDED"
      && [attempt.failure_class,attempt.failure_code,attempt.failure_summary].every(v=>v===null)
      : attempt.failure_class === "WORKBENCH_PROCESS_LOST" && attempt.failure_code === "durable_work_turn_recovery_blocked"
        && attempt.component === (failedHandoff?'codex-agent-loop-handoff':'codex')
        && (authAttempt || attempt.failure_summary === "WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:" + (interrupted ? 'app_server_approval_expired' : completed ? "model_provider_error" : "codex_model_provider_failure"))),
  "native patch terminal attempt binding");
  const h = JSON.parse(row.dispatchHistory), evidence = JSON.parse(row.dispatchEvidence);
  let terminalError = null, reason = "App Server side-effect operation requires an exact Approval";
  if(stopped) reason=null;
  else if(interrupted) reason=h?.[3]?.evidence?.reason;
  else if (completed && !succeeded) {
    const prefix = "App Server turn did not complete safely (failed): ";
    reason = h?.[3]?.evidence?.reason;
    need(typeof reason === "string" && reason.startsWith(prefix), "native patch failed dispatch reason");
    const detail = JSON.parse(reason.slice(prefix.length));
    need(Object.keys(detail).sort().join() === "additionalDetails,codexErrorInfo,message"
      && typeof detail.message === "string" && detail.message.startsWith("stream disconnected before completion: ")
      && detail.codexErrorInfo === "other" && detail.additionalDetails === null, "native patch provider error shape");
    terminalError = {message:detail.message,codex_error_info:detail.codexErrorInfo};
    if(authAttempt)need(stableJson(terminalError)===stableJson(authAttempt.terminalError),
      'native patch authenticated-failure terminal binding');
  }
  const states = [null,"PREPARED","DISPATCHING","ACKNOWLEDGED","TERMINAL","SETTLED"];
  const finalMessageSha256 = succeeded ? h?.[3]?.evidence?.finalMessageSha256 : null;
  if(succeeded)need(typeof finalMessageSha256 === "string" && /^[a-f0-9]{64}$/.test(finalMessageSha256),
    "native patch successful dispatch final hash");
  const proofs = [null,{sendAuthorized:true,transport:resume?'exec_resume':"exec_json",workflowRunId:row.missionId,physicalSendBoundary:true},
    {threadStarted:true,observedThreadId:row.threadId},
    succeeded ? {exitCode:0,streamDrained:true,finalMessageSha256} : {reason,failed:true},
    succeeded ? {sqliteCommitted:true,streamDrained:true} : {failed:true,blindReplayAllowed:false}];
  // inspectStoppedCommandHistory already checked the exact five closed-cancel
  // transitions; don't substitute a successful/provider-error terminal here.
  if(stopped) need(dated(stoppedTurn.terminalInterruptedAt)
    && Date.parse(h[2].at)<=Date.parse(op.created_at)
    && Date.parse(op.completed_at)<=Date.parse(stoppedTurn.terminalInterruptedAt)
    && Date.parse(stoppedTurn.terminalInterruptedAt)<=Date.parse(h[3].at),'native patch stopped chronology');
  else need(row.dispatchTransport === (resume?'exec_resume':"exec_json") && row.dispatchVersion === (resume?5:6) && Array.isArray(h) && h.length === 5
    && h.every((v,i)=>v.from === states[i] && v.to === states[i+1] && dated(v.at)
      && stableJson(v.evidence) === stableJson(proofs[i]) && (!i || Date.parse(h[i-1].at) <= Date.parse(v.at)))
    && Date.parse(h[0].at) === Date.parse(row.dispatchCreatedAt) && h[4].at === row.dispatchUpdatedAt
    && stableJson(evidence) === stableJson(proofs[4])
    && (repair
      ? Date.parse(h[4].at)<=Date.parse(row.failedRepairTurns[0].ended_at)
        && Date.parse(h[4].at)<=Date.parse(attempt.started_at)
      : Date.parse(h[2].at) <= Date.parse(op.created_at) && Date.parse(op.updated_at) <= Date.parse(h[3].at)
        && Date.parse(h[4].at) <= Date.parse(row.endedAt)), "native patch terminal dispatch binding");
  const cps = db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence").all(op.id);
  const expected = [
    {operationId:op.id,operationKey:op.operation_key,missionEvent:"TOOL_PREPARED",toolName:op.tool_name,
      safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash},
    {missionEvent:"TOOL_EXECUTION_CORRELATED",operationId:op.id,codexItemId:callId},
  ];
  if (completed) expected.push(
    {missionEvent:"NATIVE_FILE_RESULT_OBSERVED",operationId:op.id,codexItemId:callId,status:"COMPLETED",
      retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false},
    {missionEvent:"NATIVE_FILE_RESULT_COMMITTED",operationId:op.id,status:"COMPLETED",outputHash:op.output_hash,
      toolResultCommitted:true,authoritative:true});
  // The existing MissionRecoveryController may annotate completed file-change
  // output whose diff contains failure-like text. As with native commands,
  // retain the exact passthrough decision; it grants no replay or task verdict.
  if(completed && cps.length===5) {
    const signature=JSON.parse(cps[4].state_json).failure_signature;
    need(typeof signature==='string' && signature.length<=16384 && signature.endsWith(':TOOL_EXECUTION_ERROR:PATCH'),
      'native patch passthrough signature');
    expected.push({missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,mission_event:'MISSION_RECOVERY_POLICY_APPLIED',
      failure_type:'TOOL_FAILURE',attempt_count:1,strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',
      operation_id:op.id,output_hash:op.output_hash,failure_signature:signature,same_thread_required:true,semantic_decision_owner:'CODEX'});
  }
  need(cps.length === expected.length && cps.every((c,i)=>c.mission_id === row.missionId && c.step_id === row.stepId
    && c.attempt_id === row.attemptId && c.event_type === ["TOOL_DECISION","MISSION_STATE_CHANGE","TOOL_DISPATCHED","TOOL_COMPLETED","MISSION_STATE_CHANGE"][i]
    && hash(c.state_json) === c.state_hash && stableJson(JSON.parse(c.state_json)) === stableJson(expected[i])
    && c.fencing_token===cps[0].fencing_token && (!i || c.sequence>cps[i-1].sequence)
    && dated(c.created_at) && (i === 4 ? Date.parse(c.created_at)>=Date.parse(op.completed_at)
      && Date.parse(c.created_at)<=Date.parse(stopped?stoppedTurn.terminalInterruptedAt:interrupted?failedTurn.terminalInterruptedAt:repair?attempt.ended_at:h[3].at)
      : i === 0 ? c.created_at === op.created_at : completed
      ? Date.parse(c.created_at) >= Date.parse(cps[i-1].created_at) && Date.parse(c.created_at) <= Date.parse(op.completed_at)
        && (i === 1 || Date.parse(c.created_at) === Date.parse(op.completed_at))
      : c.created_at === op.updated_at)), "native patch checkpoint binding");
  need(Object.keys(input).join() === "input" && typeof input.input === "string" && input.input.length <= 2*1024*1024,
    "native patch input shape");
  const lines = input.input.split("\n");
  if (lines.at(-1) === "") lines.pop();
  need(lines.shift() === "*** Begin Patch" && lines.pop() === "*** End Patch", "native patch boundaries");
  const header = lines.shift();
  const update=!repair && completed && header?.startsWith('*** Update File: ');
  const prefix=repair || update ? "*** Update File: " : "*** Add File: ";
  need(header?.startsWith(prefix), "native patch add or bounded update only");
  let content;
  if(repair) {
    need(lines.shift()==="@@", "native patch no-op full-file hunk");
    const firstPlus=lines.findIndex(l=>l.startsWith("+"));
    need(firstPlus>0 && lines.slice(0,firstPlus).every(l=>l.startsWith("-"))
      && lines.slice(firstPlus).every(l=>l.startsWith("+")), "native patch no-op replacement shape");
    const before=lines.slice(0,firstPlus).map(l=>l.slice(1)).join("\n")+"\n";
    content=lines.slice(firstPlus).map(l=>l.slice(1)).join("\n")+"\n";
    need(content===before, "native patch no-op changed contents");
  }
  const cwd = db.prepare("SELECT cwd FROM conversations WHERE id=?").get(row.conversationId).cwd;
  need(typeof cwd === "string" && path.isAbsolute(cwd), "native patch cwd");
  const entries=[];
  if(repair || update)entries.push({relative:header.slice(prefix.length),content});
  else {
    let current={relative:header.slice(prefix.length),lines:[]};
    const finish=()=>{need(current.lines.length>0,'native patch nonempty add');entries.push({relative:current.relative,content:current.lines.join('\n')+'\n'});};
    for(const line of lines){
      if(line.startsWith('*** Add File: ')){finish();current={relative:line.slice('*** Add File: '.length),lines:[]};}
      else {need(line.startsWith('+'),'native patch add-only lines');current.lines.push(line.slice(1));}
    }
    finish();need(entries.length<=64,'native patch add count');
  }
  const files=entries.map(e=>{
    const segments=e.relative.split(/[\\/]/);
    need(e.relative.length>0 && !path.isAbsolute(e.relative) && !/[:\x00-\x1f]/.test(e.relative)
      && segments.every(s=>s && s!=='.' && s!=='..' && s.trim()===s && !s.endsWith('.')
        && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)), 'native patch relative path');
    return {...e,segments,file:path.resolve(cwd,...segments)};
  });
  need(new Set(files.map(f=>key(f.file))).size===files.length,'native patch duplicate/aliased paths');
  const {relative,segments,file}=files[0];content=files[0].content;
  let anchorCallId=null;
  if(update) {
    // Read-only, exact subset of Codex's V4A update and unified-diff receipts.
    // No fuzzy matching, move, unknown predecessor, or filesystem patching.
    // The observed native end event is independently checked in the CLI reader.
    const anchors=[...row.tools].flatMap(([id,t])=>(t.nativePatch?.files??[])
      .filter(f=>key(f.file)===key(file)).map(f=>({id,n:t.nativePatch,f})));
    const anchor=anchors.at(-1);
    need(anchor && anchors.every(a=>a.n.completed && a.n.attemptId===row.attemptId)
      && Date.parse(anchor.n.completedAt)<Date.parse(op.created_at)
      && Date.parse(anchor.n.uiCompletedAt)<=Date.parse(op.created_at), 'native update committed predecessor');
    const before=anchor.f.content;
    need(typeof before==='string' && before.endsWith('\n') && !/[\r\0]/.test(before)
      && Buffer.byteLength(before)<=256*1024 && Buffer.byteLength(input.input)<=256*1024
      && lines.shift()==='@@' && lines.length>0 && lines.length<=8192
      && lines.every(l=>/^[ +\-]/.test(l) && !/[\r\0]/.test(l)), 'native update exact single context hunk');
    const oldText=lines.filter(l=>l[0]!=='+').map(l=>l.slice(1)).join('\n')+'\n';
    const newText=lines.filter(l=>l[0]!=='-').map(l=>l.slice(1)).join('\n')+'\n';
    need(lines.some(l=>l[0]==='-') && lines.some(l=>l[0]==='+') && oldText!==newText,
      'native update nonempty replacement');
    const matches=[];let start=before.indexOf(oldText);
    while(start>=0 && matches.length<2){if(start===0 || before[start-1]==='\n')matches.push(start);start=before.indexOf(oldText,start+1);}
    need(matches.length===1, 'native update unique exact prior content');
    content=before.slice(0,matches[0])+newText+before.slice(matches[0]+oldText.length);
    need(Buffer.byteLength(content)<=256*1024 && content!==before, 'native update bounded changed content');
    const diff=output?.changes?.[0]?.diff;
    need(typeof diff==='string' && diff.length>0 && Buffer.byteLength(diff)<=256*1024 && diff.endsWith('\n')
      && !/[\r\0]/.test(diff), 'native update unified diff shape');
    const original=before.slice(0,-1).split('\n'),rendered=[],diffLines=diff.slice(0,-1).split('\n');
    let cursor=0,index=0,hunks=0;
    while(index<diffLines.length){
      const h=/^@@ -(0|[1-9]\d*)(?:,(0|[1-9]\d*))? \+(0|[1-9]\d*)(?:,(0|[1-9]\d*))? @@$/.exec(diffLines[index++]);
      need(h && ++hunks<=64, 'native update unified hunk header');
      const oldCount=Number(h[2]??1),newCount=Number(h[4]??1),oldStart=Number(h[1])-(oldCount?1:0),newStart=Number(h[3])-(newCount?1:0);
      need([oldCount,newCount,oldStart,newStart].every(Number.isSafeInteger)
        && oldStart>=cursor && oldStart<=original.length && oldStart+oldCount<=original.length,
        'native update unified hunk range');
      rendered.push(...original.slice(cursor,oldStart));cursor=oldStart;
      need(newStart===rendered.length, 'native update unified new offset');
      let oldSeen=0,newSeen=0;
      while(index<diffLines.length && !diffLines[index].startsWith('@@')){
        const line=diffLines[index++],kind=line[0];need([' ','-','+'].includes(kind),'native update unified line');
        if(kind!=='+'){need(original[cursor]===line.slice(1),'native update unified prior line');cursor++;oldSeen++;}
        if(kind!=='-'){rendered.push(line.slice(1));newSeen++;}
      }
      need(oldSeen===oldCount && newSeen===newCount, 'native update unified line counts');
    }
    rendered.push(...original.slice(cursor));
    need(rendered.join('\n')+'\n'===content, 'native update input/result content disagreement');
    Object.assign(files[0],{content,beforeContent:before,diff});anchorCallId=anchor.id;
  } else if(repair) {
    const anchors=[...row.tools].filter(([,t])=>t.nativePatch?.kind==="add" && t.nativePatch.files.length===1 && key(t.nativePatch.file)===key(file));
    need(anchors.length===1, "native patch no-op initial add coverage");
    const [anchorId,{nativePatch:n}]=anchors[0];
    need(n.completed && n.attemptId===row.failedRepairTurns[0].id && n.content===content
      && Date.parse(n.completedAt)<Date.parse(op.created_at), "native patch no-op initial content/order");
    anchorCallId=anchorId;
  }
  if (completed) {
    const expectedChanges=files.map(f=>({path:f.file,kind:repair||update?{type:"update",move_path:null}:{type:"add"},diff:update?f.diff:repair?"":f.content}));
    // App Server's change array may enumerate the native map in another order;
    // compare its exact members, while binding the untouched receipt/UI bytes.
    const changes=output?.changes;
    need(Array.isArray(changes) && changes.length===files.length
      && new Set(changes.map(c=>c.path)).size===files.length
      && changes.every(c=>expectedChanges.some(e=>stableJson(c)===stableJson(e)))
      && stableJson(output) === stableJson({status:"completed",changes})
      && stableJson(observed) === stableJson({codexItemId:callId,changes,appServerStatus:"completed",
        nativeFileResultObserved:true,approvalRequestObserved:false,codexThreadId:row.threadId,codexTurnId:row.turnId}),
    "native patch committed result/effect binding");
  }
  return {completed,interrupted:!!interrupted,terminalError,finalMessageSha256:repair?(repairAttempt.candidateFinalHash??null):finalMessageSha256,
    kind:update?'update':repair?"noop-update":"add",anchorCallId,operationId:op.id,attemptId:row.attemptId,turnId:row.turnId,
    startedAt:attempt.started_at,completedAt:op.completed_at,createdAt:op.created_at,correlatedAt:cps[1].created_at,
    terminalAt:stopped?stoppedTurn.terminalInterruptedAt:interrupted?failedTurn.terminalInterruptedAt:repair?attempt.ended_at:h[3].at,cwd,file,segments,content,files,
    stdout:'Success. Updated the following files:\n'+files.map(f=>`${repair||update?'M':'A'} ${f.relative}\n`).join('')};
}

// An interrupted failed continuation may leave a correlated PREPARED command
// without a durable result. Recognize only its retained history, not its effect:
// ordinary recovery excludes this WAITING_USER Mission before acquiring a lease.
// No status, result, approval, dispatch or barrier is written here.
function inspectRetainedUnknownCommand(db,row,op,input,output,callId,observed) {
  const {effect,snapshot,snapshotEffect,revisionPredecessorCalls}=inspectNativeScriptMetadata(db,row,op,input,observed);
  need(row.retainedUnknownAttempt===op.attempt_id && row.missionStatus==='WAITING_USER'
    && row.stepStatus==='WAITING_USER' && (row.attemptStatus==='FAILED_RECOVERABLE'
      || row.retainedStoppedAttempt===op.attempt_id && row.attemptStatus==='INTERRUPTED')
    && op.tool_name==='shell_command' && op.status==='PREPARED' && op.version===2
    && ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].includes(op.safety_class)
    && typeof input.command==='string' && typeof observed.codexExecutionCommand==='string'
    && [output,op.output_hash,op.dispatch_started_at,op.completed_at].every(v=>v===null)
    && stableJson(effect)===stableJson({relayCallId:callId,...snapshotEffect})
    && stableJson(observed)===stableJson({codexItemId:callId,codexExecutionCommand:observed.codexExecutionCommand}),
  'retained unknown command shape');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(op.id);
  const [prepared,correlated]=cps;
  need(cps.length===2 && cps.every(c=>c.mission_id===row.missionId && c.step_id===row.stepId
    && c.attempt_id===op.attempt_id && hash(c.state_json)===c.state_hash && dated(c.created_at))
    && prepared.event_type==='TOOL_DECISION' && prepared.created_at===op.created_at
    && correlated.event_type==='MISSION_STATE_CHANGE' && correlated.created_at===op.updated_at
    && correlated.sequence>prepared.sequence && correlated.fencing_token===prepared.fencing_token
    && Date.parse(correlated.created_at)>=Date.parse(prepared.created_at)
    && stableJson(JSON.parse(prepared.state_json))===stableJson({operationId:op.id,operationKey:op.operation_key,
      missionEvent:'TOOL_PREPARED',toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash})
    && stableJson(JSON.parse(correlated.state_json))===stableJson({missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op.id,codexItemId:callId}),
  'retained unknown checkpoint binding');
  const abandoned=row.initialFailedTurns?.[0]?.id===op.attempt_id;
  const approval=abandoned?inspectDeniedApproval(db,row,op,input,output,callId,observed,true):null;
  if(!abandoned)need(db.prepare('SELECT count(*) n FROM approval_requests WHERE operation_id=?').get(op.id).n===0,
    'retained unknown approval history requires separate recognition');
  const attempt=(row.waitingTurns ?? row.initialFailedTurns ?? row.retainedCodexTurns).find(a=>a.id===op.attempt_id);
  need(dated(attempt.terminalInterruptedAt) && Date.parse(op.updated_at)<=Date.parse(attempt.terminalInterruptedAt),
    'retained unknown interrupted attempt binding');
  return {operationId:op.id,safetyClass:op.safety_class,disposition:'UNRESOLVED_NOT_REPLAYABLE',
    createdAt:op.created_at,correlatedAt:correlated.created_at,terminalAt:attempt.terminalInterruptedAt,
    ...(revisionPredecessorCalls?{revisionPredecessorCalls,
      scriptContext:{requiresTurnContext:true,cwd:path.dirname(snapshot.path)}}:{}),
    ...(approval?{origin:'ABANDONED_APPROVAL_INITIAL_FAILURE',approvalId:approval.approvalId,
      approvalRequestedAt:approval.requestedAt,approvalResolvedAt:approval.resolvedAt,noEffectsProven:false}:{}),
    ...(attempt.component==='verify-gap-repair'?{origin:'INTERRUPTED_REPAIR',businessEffectVerified:false}:{})};
}

// The native result writer commits an already-ended command without inventing
// dispatch_started_at. Recognize its exact historical ledger/UI/CLI evidence in
// a retained inactive chain, not permission to retry or proof of business effect.
function inspectNativeScriptMetadata(db,row,op,input,observed) {
  // prepareToolBatch may record a bounded direct-script snapshot before execution.
  // It is descriptive, not native completion/approval evidence; all original
  // ledger/UI/CLI/terminal checks below still apply. A revision key additionally
  // binds already inspected predecessor and patch records, never replay rights.
  const effect=JSON.parse(op.expected_effect_json),snapshot=effect?.directScriptRevision;
  let snapshotEffect={},revisionPredecessorCalls=null;
  if(Object.hasOwn(effect ?? {},'directScriptRevision')) {
    const name=typeof input.command==='string' && /^\.[\\/]([A-Za-z0-9_-][A-Za-z0-9_.-]*\.ps1)$/.exec(input.command)?.[1];
    const cwd=db.prepare('SELECT cwd FROM conversations WHERE id=?').get(row.conversationId)?.cwd;
    need(name && snapshot && snapshot.schemaVersion===1 && typeof cwd==='string' && path.isAbsolute(cwd)
      && typeof snapshot.path==='string' && path.isAbsolute(snapshot.path) && key(snapshot.path)===key(path.join(cwd,name))
      && (input.workdir===undefined || typeof input.workdir==='string' && path.isAbsolute(input.workdir) && key(input.workdir)===key(cwd))
      && typeof snapshot.sha256==='string' && /^[a-f0-9]{64}$/.test(snapshot.sha256)
      && Number.isSafeInteger(snapshot.bytes) && snapshot.bytes>0 && snapshot.bytes<=256*1024
      && stableJson(snapshot)===stableJson({schemaVersion:1,path:snapshot.path,sha256:snapshot.sha256,bytes:snapshot.bytes}),
    'native direct-script snapshot shape/cwd');
    snapshotEffect={directScriptRevision:snapshot};
  }
  if(Object.hasOwn(effect ?? {},'scriptRevisionLineage')) {
    const lineage=effect.scriptRevisionLineage;
    need(snapshot && lineage && typeof lineage.previousOperationId==='string' && typeof lineage.patchOperationId==='string'
      && stableJson(lineage)===stableJson({previousOperationId:lineage.previousOperationId,patchOperationId:lineage.patchOperationId})
      && op.operation_key===`${op.step_id}:${op.tool_name}:${op.canonical_input_hash}:script:${snapshot.sha256}`,
      'native script revision key/lineage shape');
    const previous=[...row.tools.values()].find(t=>t.nativeCommand?.operationId===lineage.previousOperationId)?.nativeCommand;
    const patch=[...row.tools.values()].find(t=>t.nativePatch?.operationId===lineage.patchOperationId)?.nativePatch;
    const prior=db.prepare('SELECT * FROM mission_operations WHERE id=?').get(lineage.previousOperationId);
    const unsettled=row.retainedStoppedRevision===op.id && row.retainedStoppedAttempt===op.attempt_id
      && ((op.status==='PREPARED' || row.retainedCancelledRevision===op.id && op.status==='CANCELLED') && op.version===2
        || row.retainedDeclinedRevision===op.id && op.status==='CANCELLED' && op.version===3);
    // A started-but-unsettled command has no native result/cwd. Require the
    // predecessor's actual result cwd and the later raw CLI turn context, not
    // invented executor evidence on this operation. All bytes remain unchanged.
    const revisionCwd=unsettled ? JSON.parse(prior?.observed_effect_json??'null')?.codexExecutionCwd : observed.codexExecutionCwd;
    const before=previous?.directScriptRevision,changed=patch?.files?.find(f=>key(f.file)===key(snapshot.path));
    need(previous && patch?.completed && patch.kind==='update' && prior?.attempt_id===op.attempt_id
      && prior.mission_id===op.mission_id && prior.step_id===op.step_id && prior.canonical_input_hash===op.canonical_input_hash
      && prior.tool_name===op.tool_name && prior.status==='COMPLETED' && prior.safety_class===op.safety_class
      && previous.turnId===row.turnId && patch.attemptId===row.attemptId && patch.turnId===row.turnId
      && before && key(before.path)===key(snapshot.path) && before.sha256!==snapshot.sha256 && changed
      && hash(changed.beforeContent)===before.sha256 && Buffer.byteLength(changed.beforeContent)===before.bytes
      && hash(changed.content)===snapshot.sha256 && Buffer.byteLength(changed.content)===snapshot.bytes
      && Date.parse(prior.completed_at)<Date.parse(patch.createdAt) && Date.parse(previous.uiCompletedAt)<=Date.parse(patch.createdAt)
      && Date.parse(patch.completedAt)<Date.parse(op.created_at) && Date.parse(patch.uiCompletedAt)<=Date.parse(op.created_at)
      && typeof revisionCwd==='string' && path.isAbsolute(revisionCwd) && key(revisionCwd)===key(path.dirname(snapshot.path)),
      'native script revision predecessor/patch proof');
    const beforeSequence=db.prepare("SELECT sequence FROM mission_checkpoints WHERE operation_id=? AND event_type='TOOL_COMPLETED'").get(prior.id)?.sequence;
    const patchSequence=db.prepare("SELECT sequence FROM mission_checkpoints WHERE operation_id=? AND event_type='TOOL_COMPLETED'").get(patch.operationId)?.sequence;
    const preparedSequence=db.prepare("SELECT sequence FROM mission_checkpoints WHERE operation_id=? AND event_type='TOOL_DECISION'").get(op.id)?.sequence;
    need(Number.isSafeInteger(beforeSequence) && beforeSequence<patchSequence && patchSequence<preparedSequence,
      'native script revision checkpoint order');
    snapshotEffect.scriptRevisionLineage=lineage;
    revisionPredecessorCalls=[...row.tools].filter(([,t])=>t.nativeCommand===previous || t.nativePatch===patch).map(([id])=>id);
    need(revisionPredecessorCalls.length===2,'native script revision predecessor calls');
  }
  return {effect,snapshot,snapshotEffect,revisionPredecessorCalls};
}

function inspectNativeCommandCompletion(db,row,op,input,output,callId,observed) {
  let {effect,snapshot,snapshotEffect,revisionPredecessorCalls}=inspectNativeScriptMetadata(db,row,op,input,observed);
  const a=(row.ordinaryCompletedTurns ?? row.completedTurns ?? row.waitingTurns ?? row.failedRepairTurns ?? row.retainedCodexTurns ?? row.initialFailedTurns)?.find(v=>v.id===row.attemptId);
  const providerFailedInitial=row.missionStatus==='WAITING_USER' && row.stepStatus==='WAITING_USER'
    && row.initialFailedTurns?.length===1 && a?.component==='codex' && a.status==='FAILED_RECOVERABLE'
    && dated(a.providerFailureCompletedAt) && a.terminalError;
  // The ordinary two-turn/verdict chain is checked before this property exists.
  // A completed Mission may retain a FAILED write; do not rewrite that result.
  const initialPartial=(row.missionStatus==='FAILED_TERMINAL' && row.stepStatus==='FAILED'
      || row.missionStatus==='COMPLETED' && row.stepStatus==='COMPLETED' && row.ordinaryCompletedTurns)
    && (row.ordinaryCompletedTurns ?? row.failedRepairTurns ?? row.retainedCodexTurns)?.[0]?.id===row.attemptId
    && a?.component==='codex' && a.status==='SUCCEEDED';
  // A subsequent committed native result in the same failed initial turn is
  // also only historical output. It must not be forced through literal-file
  // effect verification or treated as settling the preceding process failure.
  const retainedOutcomeFollowup=(initialPartial && row.missionStatus==='FAILED_TERMINAL' || providerFailedInitial) && !snapshot
    && op.safety_class==='VERIFIABLE_SIDE_EFFECT'
    && [...row.tools.values()].filter(t=>t.failed?.disposition==='FAILED_OUTCOME_ONLY_NOT_REPLAYABLE'
      && t.failed.attemptId===row.attemptId && t.failed.retainedCommandContext
      && Date.parse(t.failed.settledAt)<Date.parse(op.created_at)).length===1
    && ![...row.tools.values()].some(t=>t.failed?.nativeFileEffect);
  const partialRead=initialPartial && op.safety_class==='VERIFIABLE_SIDE_EFFECT' && !retainedOutcomeFollowup;
  const ordinaryScript=initialPartial && row.ordinaryCompletedTurns && snapshot
    && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT';
  if(ordinaryScript) {
    // Retain an already completed direct script only when the independently
    // inspected native patch proves the bytes observed before this command.
    // A snapshot or COMPLETED label alone is never a side-effect permission.
    const anchors=[...row.tools].filter(([,t])=>t.nativePatch?.completed
      && t.nativePatch.attemptId===op.attempt_id && t.nativePatch.turnId===row.turnId
      && Date.parse(t.nativePatch.completedAt)<Date.parse(op.created_at)
      && Date.parse(t.nativePatch.uiCompletedAt)<=Date.parse(op.created_at)
      && t.nativePatch.files.some(f=>key(f.file)===key(snapshot.path)));
    const anchor=anchors.at(-1),file=anchor?.[1].nativePatch.files.find(f=>key(f.file)===key(snapshot.path));
    need(file && hash(file.content)===snapshot.sha256 && Buffer.byteLength(file.content)===snapshot.bytes
      && Object.keys(input).every(k=>['command','workdir'].includes(k))
      && typeof input.workdir==='string' && path.isAbsolute(input.workdir)
      && typeof observed.codexExecutionCwd==='string' && path.isAbsolute(observed.codexExecutionCwd)
      && key(input.workdir)===key(path.dirname(snapshot.path)) && key(observed.codexExecutionCwd)===key(input.workdir),
      'native ordinary script prior bytes/cwd binding');
    revisionPredecessorCalls=[...new Set([...(revisionPredecessorCalls??[]),anchor[0]])];
  }
  const retainedRepair=(row.missionStatus==='FAILED_TERMINAL' && row.stepStatus==='FAILED' && row.failedRepairTurns
    ||row.missionStatus==='COMPLETED'&&row.stepStatus==='COMPLETED'&&row.completedTurns)
    && a?.component==='verify-gap-repair' && a.status==='SUCCEEDED' && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT';
  // The native writer records results without reclassifying conservative
  // commands, including those in the initial turn of a verified failed chain.
  // Reuse the retained-repair proof below, not an execution or success grant.
  // Script snapshots retain their separate prior-bytes/lineage requirements.
  const retainedInitial=initialPartial && row.missionStatus==='FAILED_TERMINAL'
    && !snapshot && (op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT' || retainedOutcomeFollowup);
  // Both the ordinary completion and bounded completed-repair chains are
  // verified before these properties exist. Retain the initial native result
  // with its conservative class and exact raw session/turn cwd, even when
  // workdir is explicit. This grants neither replay nor side-effect proof.
  const completedInitialTurns=row.ordinaryCompletedTurns
    ?? (row.completedTurns?.some(t=>t.component==='verify-gap-repair') ? row.completedTurns : undefined);
  const completedInitial=row.missionStatus==='COMPLETED' && row.stepStatus==='COMPLETED'
    && completedInitialTurns?.[0]?.id===row.attemptId && a?.component==='codex' && a.status==='SUCCEEDED';
  const completedConservative=completedInitial && !snapshot && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT';
  let completedLiteralWrite;
  if(completedInitial && row.completedTurns?.some(t=>t.component==='verify-gap-repair')
    && !snapshot && op.safety_class==='VERIFIABLE_SIDE_EFFECT') {
    // The same native writer retains this bounded, single UTF-8 file effect.
    // Reuse literalWorkspaceFile/nativeLiteralFile's path rules and exact-byte
    // verification, not an evaluator or a generic permission for shell writes.
    need(typeof input.command==='string' && input.command.length<=65536
      && Object.keys(input).every(k=>['command','workdir'].includes(k)) && output.output===''
      && typeof observed.codexExecutionCwd==='string' && path.isAbsolute(observed.codexExecutionCwd),
    'native completed literal write arguments/cwd');
    const literal=/^\s*\[System\.IO\.File\]::WriteAllText\(\(Join-Path[ \t]+\(Get-Location\)[ \t]+'(?<file>[^'\x00-\x1f]+)'\),[ \t]*'(?<content>[^'\x00-\x1f]*)',[ \t]*\(New-Object[ \t]+System\.Text\.UTF8Encoding\(\$false\)\)\)\s*$/iu.exec(input.command);
    need(literal && literal.groups.content.isWellFormed(), 'native completed literal UTF8 write grammar');
    completedLiteralWrite={...nativeLiteralFile(db,row,input,observed,literal.groups.file),
      content:literal.groups.content,operationId:op.id,requiresTurnContext:true};
  }
  // completedTurns is set only after the bounded repair/verifier, verdict and
  // terminal-summary checks. A COMPLETED label alone is not sufficient.
  const completed=row.missionStatus==='COMPLETED' && row.stepStatus==='COMPLETED' && (row.ordinaryCompletedTurns ?? row.completedTurns)
    && a?.status==='SUCCEEDED' && ['codex','verify-gap-repair','codex-agent-loop-handoff'].includes(a.component) && (partialRead || retainedRepair || ordinaryScript || completedConservative || completedLiteralWrite || op.safety_class==='READ_ONLY');
  const waiting=row.missionStatus==='WAITING_USER' && row.stepStatus==='WAITING_USER' && row.waitingTurns
    && (['codex','codex-agent-loop-handoff'].includes(a?.component)||row.postHandoffRepair&&a?.component==='verify-gap-repair')
    && ['SUCCEEDED','FAILED_RECOVERABLE'].includes(a?.status);
  // A fully checked failed repair chain can retain successful read commands.
  // This records their result only; the terminal failure/verdict stays intact.
  const failed=row.missionStatus==='FAILED_TERMINAL' && row.stepStatus==='FAILED' && (row.failedRepairTurns ?? row.retainedCodexTurns)
    && a?.status==='SUCCEEDED' && ['codex','verify-gap-repair'].includes(a.component) && (partialRead || retainedRepair || retainedInitial || op.safety_class==='READ_ONLY');
  const initialFailed=row.missionStatus==='WAITING_USER' && row.stepStatus==='WAITING_USER'
    && row.initialFailedTurns?.length===1 && a?.component==='codex' && a.status==='FAILED_RECOVERABLE';
  const cancelled=row.missionStatus==='CANCELLED'&&row.stepStatus==='CANCELLED'&&row.retainedCodexTurns?.length===1
    &&a?.component==='codex'&&a.status==='INTERRUPTED'&&['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].includes(op.safety_class);
  const stopped=row.retainedStoppedRevision && row.retainedStoppedAttempt===op.attempt_id && a?.status==='INTERRUPTED';
  need(a && (completed || waiting || failed || initialFailed || cancelled || stopped)
    && a.request_id?.startsWith('app-server-approval:') && op.status==='COMPLETED' && op.version===3
    && (partialRead || retainedOutcomeFollowup || completedLiteralWrite || ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].includes(op.safety_class))
    && op.tool_name==='shell_command' && typeof input.command==='string' && op.dispatch_started_at===null
    && [op.created_at,op.updated_at,op.completed_at].every(dated) && op.updated_at===op.completed_at
    && Date.parse(op.created_at)>=Date.parse(a.started_at) && Date.parse(op.completed_at)>=Date.parse(op.created_at)
    && Date.parse(op.completed_at)<=Date.parse(a.terminalInterruptedAt ?? a.ended_at)
    && stableJson(output)===stableJson({output:output.output,status:'completed',exitCode:0}) && typeof output.output==='string'
    && stableJson(effect)===stableJson({relayCallId:callId,...snapshotEffect})
    && typeof observed.codexExecutionCommand==='string' && observed.codexExecutionCommand.length>0
    && (!Object.hasOwn(observed,'codexExecutionCwd') || observed.codexExecutionCwd===null || typeof observed.codexExecutionCwd==='string')
    && stableJson(observed)===stableJson({codexItemId:callId,codexExecutionCommand:observed.codexExecutionCommand,
      nativeCommandResultObserved:true,appServerStatus:'completed',approvalRequestObserved:false,codexThreadId:row.threadId,codexTurnId:row.turnId,
      ...(Object.hasOwn(observed,'codexExecutionCwd')?{codexExecutionCwd:observed.codexExecutionCwd}:{})}),
  'native command completed history binding: '+op.id);
  need(db.prepare('SELECT count(*) n FROM approval_requests WHERE operation_id=?').get(op.id).n===0,
    'native command unexpected approval');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(op.id);
  need(cps.length===4 || cps.length===5,'native command checkpoint coverage');
  let retainedCommandContext;
  if(retainedRepair || retainedInitial || retainedOutcomeFollowup || completedConservative || completedLiteralWrite) {
    // Conservative safety classification remains unchanged. Native completion
    // records an already-ended result, not dispatch authority or replay safety.
    // Omitted model workdir needs the existing raw session/turn cwd proof,
    // not a guessed default from the mutable conversation alone.
    const cwd=db.prepare('SELECT cwd FROM conversations WHERE id=?').get(row.conversationId)?.cwd;
    const omittedCwd=!Object.hasOwn(input,'workdir');
    need(cps.length===4 && Object.keys(input).every(k=>['command','workdir','timeout_ms'].includes(k))
      && (!(retainedOutcomeFollowup||completedConservative) || input.command.trim().length>0 && input.command.length<=65536)
      && (!Object.hasOwn(input,'timeout_ms') || Number.isSafeInteger(input.timeout_ms) && input.timeout_ms>=0)
      && typeof cwd==='string' && path.isAbsolute(cwd)
      && (omittedCwd || typeof input.workdir==='string' && path.isAbsolute(input.workdir) && key(input.workdir)===key(cwd))
      && typeof observed.codexExecutionCwd==='string' && path.isAbsolute(observed.codexExecutionCwd)
      && key(observed.codexExecutionCwd)===key(cwd),
    'native conservative command cwd/arguments binding: '+op.id);
    if(omittedCwd||retainedOutcomeFollowup||completedConservative||completedLiteralWrite)retainedCommandContext={cwd:observed.codexExecutionCwd,requiresTurnContext:true};
  }
  const expected=[
    {operationId:op.id,operationKey:op.operation_key,missionEvent:'TOOL_PREPARED',toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash},
    {missionEvent:'TOOL_EXECUTION_CORRELATED',operationId:op.id,codexItemId:callId},
    {missionEvent:'NATIVE_COMMAND_RESULT_OBSERVED',operationId:op.id,codexItemId:callId,status:'COMPLETED',retrospective:true,dispatchAuthorizationGranted:false,approvalRequestObserved:false},
    {missionEvent:'NATIVE_COMMAND_RESULT_COMMITTED',operationId:op.id,status:'COMPLETED',outputHash:op.output_hash,toolResultCommitted:true,authoritative:true},
  ];
  if(cps.length===5){
    const signature=JSON.parse(cps[4].state_json).failure_signature;
    // The unchanged old/current RepairEvidenceAnalyzer also classifies text
    // found in completed reads, and checks TEST_EXECUTION before READ_ONLY.
    // Retain these observed policy annotations, not a successful task verdict.
    const retainedSignatures=['TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION','TEST_ASSERTION_FAILURE:READ_ONLY_INSPECTION',
      'SYNTAX_ERROR:READ_ONLY_INSPECTION','TOOL_EXECUTION_ERROR:TEST_EXECUTION'];
    need(typeof signature==='string' && retainedSignatures.some(s=>signature.endsWith(':'+s)),'native command passthrough signature');
    expected.push({missionEvent:'MISSION_RECOVERY_POLICY_APPLIED',schema_version:1,mission_event:'MISSION_RECOVERY_POLICY_APPLIED',failure_type:'TOOL_FAILURE',attempt_count:1,
      strategy_selected:'RETURN_RAW_TOOL_RESULT_TO_CODEX',result:'PASSTHROUGH',operation_id:op.id,output_hash:op.output_hash,
      failure_signature:signature,same_thread_required:true,semantic_decision_owner:'CODEX'});
  }
  need(cps.every((c,i)=>c.mission_id===row.missionId && c.step_id===row.stepId && c.attempt_id===row.attemptId
    && c.event_type===['TOOL_DECISION','MISSION_STATE_CHANGE','TOOL_DISPATCHED','TOOL_COMPLETED','MISSION_STATE_CHANGE'][i]
    && c.fencing_token===cps[0].fencing_token && (i===0 || c.sequence>cps[i-1].sequence)
    && hash(c.state_json)===c.state_hash && stableJson(JSON.parse(c.state_json))===stableJson(expected[i])
    && dated(c.created_at) && Date.parse(c.created_at)>=Date.parse(i?cps[i-1].created_at:op.created_at)
    && Date.parse(c.created_at)<=Date.parse(a.terminalInterruptedAt ?? a.ended_at)
    && (i!==0 || c.created_at===op.created_at) && (i<2 || i>3 || c.created_at===op.completed_at)),
  'native command checkpoint binding');
  let partialEffectReadOf=null,partialEffectRead=null,partialEffectContinuation=null,precededByPartialEffectRead=null;
  const failedEffects=[...row.tools.values()].map(t=>t.failed?.nativeFileEffect).filter(n=>n
    && Date.parse(n.settledAt)<Date.parse(op.created_at));
  const initialRead=initialPartial && op.safety_class==='READ_ONLY' && failedEffects.length>0;
  if(partialRead || initialRead) {
    need(input.command.length<=65536, 'native partial effect read command size');
    const match=/^\s*(?:\$[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*)?Get-Content[ \t]+-LiteralPath[ \t]+(?:'(?<quotedPath>[^'\r\n]+)'|(?<barePath>[.\p{L}\p{N}_][\p{L}\p{N}_.\/\\-]*))(?:[ \t]+-Raw)?[ \t]*(?=;|\r?\n|$)/iu.exec(input.command);
    if(match) {
      const target=nativeLiteralFile(db,row,input,observed,match.groups.quotedPath ?? match.groups.barePath);
      const anchors=failedEffects.filter(n=>key(n.file)===key(target.file) && key(n.cwd)===key(target.cwd));
      if(partialRead) need(anchors.length===1,'native partial effect failed write anchor');
      if(anchors.length===1) { partialEffectReadOf=anchors[0].operationId;partialEffectRead=target; }
    } else if(partialRead) {
      // The verifier can read a failed write in its own native command. Retain
      // a later completed result only after that separately committed read;
      // neither completion nor this relationship grants replay or task success.
      const reads=[...row.tools.values()].map(t=>t.nativeCommand).filter(n=>n?.partialEffectReadOf
        && n.turnId===row.turnId && Date.parse(n.completedAt)<Date.parse(op.created_at));
      need(reads.length===1,'native partial effect preceding completed read');
      const read=reads[0],target=nativeLiteralFile(db,row,input,observed,read.partialEffectRead.segments.join('/'));
      need(key(target.cwd)===key(read.partialEffectRead.cwd) && key(target.file)===key(read.partialEffectRead.file),
        'native partial effect continuation cwd');
      partialEffectContinuation=target;precededByPartialEffectRead=read.operationId;
    }
  }
  return {operationId:op.id,startedAt:a.started_at,correlatedAt:cps[1].created_at,completedAt:op.completed_at,
    ...(snapshot?{directScriptRevision:snapshot}:{}),
    ...(revisionPredecessorCalls?{revisionPredecessorCalls}:{}),
    policyAt:cps.at(-1).created_at,endedAt:a.terminalInterruptedAt ?? a.ended_at,turnId:row.turnId,
    disposition:'RESULT_RECORDED_NOT_REPLAYABLE',businessEffectVerified:false,passthroughPolicy:cps.length===5,...(partialEffectReadOf?{partialEffectReadOf,partialEffectRead}:{}),
    ...(precededByPartialEffectRead?{precededByPartialEffectRead,partialEffectContinuation}:{}),
    ...(retainedRepair||retainedInitial||retainedOutcomeFollowup||ordinaryScript||completedConservative||completedLiteralWrite?{retainedSafetyClass:op.safety_class}:{}),
    ...(completedLiteralWrite?{completedLiteralWrite}:{}),
    ...(retainedCommandContext?{retainedCommandContext}:{})};
}

function losslessToolContent(row) {
  // Electron 41's Node 24.15 truncates SQLite TEXT at embedded NUL. BLOB reads
  // retain the bytes; require TEXT storage and exact UTF-8 before comparing it
  // with the unchanged ledger/CLI evidence. Never trust a truncated prefix.
  const { content_bytes, content_type, ...value } = row;
  need(content_type === "text" && content_bytes instanceof Uint8Array, "tool content TEXT storage");
  const bytes = Buffer.from(content_bytes), content = bytes.toString("utf8");
  need(Buffer.from(content, "utf8").equals(bytes), "tool content UTF-8 encoding");
  return { ...value, content };
}

// Read-only counterpart of repository.ts:settlePreApprovalShellArgumentFailure.
// Fixed Codex 0.146.1 ShellCommandHandler parses timeout_ms before run_exec_like
// (79b4f03d, Apache-2.0); the exact call/error is checked again in the raw rollout.
// Retain the old PREPARED bytes. This does not settle, approve, or replay them.
function inspectPreApprovalArgumentHistory(db,row,op,attempt,{start,end,block}) {
  const input=JSON.parse(op.input_json),expected=JSON.parse(op.expected_effect_json);
  need(op.mission_id===row.missionId && op.step_id===row.stepId && op.attempt_id===attempt.id
    && op.tool_name==='shell_command' && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT'
    && op.status==='PREPARED' && op.version===1 && op.output_json==='null' && op.observed_effect_json==='null'
    && [op.output_hash,op.dispatch_started_at,op.completed_at].every(v=>v===null)
    && dated(op.created_at) && op.created_at===op.updated_at
    && Date.parse(op.created_at)>=Date.parse(attempt.started_at)
    && Date.parse(op.created_at)<=Date.parse(attempt.providerFailureCompletedAt)
    && stableJson(attempt.terminalError)===stableJson({message:'stream disconnected before completion: App Server side-effect operation requires an exact Approval',codex_error_info:'other'})
    && input && !Array.isArray(input) && typeof input.command==='string' && input.command.trim().length>0
    && typeof input.timeout_ms==='string' && /^[0-9]{1,20}$/.test(input.timeout_ms)
    && hash(stableJson(input))===op.canonical_input_hash
    && op.operation_key===`${op.step_id}:${op.tool_name}:${op.canonical_input_hash}`
    && typeof expected?.relayCallId==='string' && expected.relayCallId.length>0
    && stableJson(expected)===stableJson({relayCallId:expected.relayCallId}), 'pre-approval argument preparation boundary');
  need(db.prepare('SELECT count(*) n FROM approval_requests WHERE operation_id=?').get(op.id).n===0,
    'pre-approval argument has approval history');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(op.id),c=cps[0];
  const mission=db.prepare('SELECT fencing_token FROM missions WHERE id=?').get(row.missionId);
  need(cps.length===1 && c.mission_id===row.missionId && c.step_id===row.stepId && c.attempt_id===attempt.id
    && c.event_type==='TOOL_DECISION' && c.created_at===op.created_at
    // A later lease acquisition can advance the current Mission fence without
    // changing this failed attempt. Bind the immutable writer chain instead.
    && Number.isSafeInteger(c.fencing_token) && c.fencing_token>=0 && c.fencing_token<=mission.fencing_token
    && [start,end,block].every(anchor=>anchor.fencing_token===c.fencing_token)
    && start.sequence<c.sequence && c.sequence<end.sequence
    && hash(c.state_json)===c.state_hash
    && stableJson(JSON.parse(c.state_json))===stableJson({operationId:op.id,operationKey:op.operation_key,
      missionEvent:'TOOL_PREPARED',toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash}),
    'pre-approval argument checkpoint binding');
  return {operationId:op.id,ledgerStatus:'PREPARED',replayAllowed:false,turnId:attempt.codex_turn_id,
    timeout:input.timeout_ms,createdAt:op.created_at,terminalAt:attempt.providerFailureCompletedAt};
}

function inspectSettledTools(db, counts, rows) {
  const calls = db.prepare("SELECT * FROM tool_calls").all();
  need(db.prepare("PRAGMA encoding").get().encoding === "UTF-8", "tool content database encoding");
  const outputs = db.prepare("SELECT *, CAST(content AS BLOB) AS content_bytes, typeof(content) AS content_type FROM tool_outputs").all().map(losslessToolContent);
  const messages = db.prepare("SELECT *, CAST(content AS BLOB) AS content_bytes, typeof(content) AS content_type FROM messages WHERE event_type IN ('TOOL_CALL','TOOL_OUTPUT')").all().map(losslessToolContent);
  const usedCalls = new Set(), usedMessages = new Set(), usedOutputs = new Set(), usedApprovals = new Set();
  const operations = db.prepare("SELECT * FROM mission_operations").all()
    .sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||a.id.localeCompare(b.id));
  const preUiOperations=new Set(rows.flatMap(r=>[r.preApprovalArgumentFailure?.operationId,r.retainedCancelledRevision].filter(Boolean)));
  need(operations.length === counts.mission_operations
    && calls.length === operations.filter(o=>!["update_plan","get_goal"].includes(o.tool_name) && !preUiOperations.has(o.id)).length, "tool history coverage");
  for (const row of rows) row.tools = new Map();
  for (const op of operations) {
    const history = rows.find(r => r.missionId === op.mission_id && r.stepId === op.step_id
      && (r.attemptId === op.attempt_id || (r.ordinaryCompletedTurns ?? r.completedTurns ?? r.waitingTurns ?? r.failedRepairTurns)?.some(a=>a.id === op.attempt_id)));
    const attempt = (history?.ordinaryCompletedTurns ?? history?.completedTurns ?? history?.waitingTurns ?? history?.failedRepairTurns ?? history?.retainedCodexTurns ?? history?.initialFailedTurns)?.find(a=>a.id === op.attempt_id);
    const row = attempt ? {...history,attemptId:attempt.id,attemptStatus:attempt.status,turnId:attempt.codex_turn_id,endedAt:attempt.ended_at} : history;
    need(row, "unbound operation history");
    if (attempt) need(attempt.component !== "mission-verifier"
      && (attempt.component !== "verify-gap-repair" || op.safety_class === "READ_ONLY"
        || row.failedRepairTurns && op.tool_name==="apply_patch" && op.status==="COMPLETED"
          && op.safety_class==="VERIFIABLE_SIDE_EFFECT" && op.dispatch_started_at===null
        || (row.failedRepairTurns||row.completedTurns) && op.tool_name==='shell_command' && op.status==='COMPLETED'
          && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT' && op.dispatch_started_at===null
        || row.retainedUnknownAttempt===op.attempt_id && op.status==='PREPARED')
      && [op.created_at,op.updated_at].every(dated)
      && Date.parse(op.created_at) >= Date.parse(attempt.started_at)
      && Date.parse(op.updated_at) >= Date.parse(op.created_at)
      && Date.parse(op.updated_at) <= Date.parse(attempt.ended_at), "completed repair operation binding: "+op.id);
    const input = JSON.parse(op.input_json), output = JSON.parse(op.output_json);
    const expected = JSON.parse(op.expected_effect_json), observed = JSON.parse(op.observed_effect_json);
    const baseKey=`${op.step_id}:${op.tool_name}:${op.canonical_input_hash}`;
    const revisionKey=op.tool_name==='shell_command'
      && (['COMPLETED','FAILED'].includes(op.status) && observed?.nativeCommandResultObserved===true
        || row.retainedStoppedRevision===op.id && (op.version===2
          && (op.status==='PREPARED' || row.retainedCancelledRevision===op.id && op.status==='CANCELLED')
          || row.retainedDeclinedRevision===op.id && op.status==='CANCELLED' && op.version===3))
      && expected?.scriptRevisionLineage && /^[a-f0-9]{64}$/.test(expected?.directScriptRevision?.sha256)
      && op.operation_key===`${baseKey}:script:${expected.directScriptRevision.sha256}`;
    need(input && hash(stableJson(input)) === op.canonical_input_hash
      && (op.operation_key === baseKey || revisionKey), "operation input binding");
    const callId = expected?.relayCallId;
    need(typeof callId === "string" && callId.length > 0 && !row.tools.has(callId), "operation call identity");
    if(row.retainedCancelledRevision===op.id) {
      // Actual cancel writer: no native correlation, result, UI card or approval.
      // Keep this projection distinct from the started-but-unsettled case.
      const {effect,snapshot,snapshotEffect,revisionPredecessorCalls}=inspectNativeScriptMetadata(db,row,op,input,observed);
      const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence').all(op.id),c=cps[0];
      need(observed===null && revisionPredecessorCalls?.length===2
        && stableJson(effect)===stableJson({relayCallId:callId,...snapshotEffect})
        && db.prepare('SELECT count(*) n FROM approval_requests WHERE operation_id=?').get(op.id).n===0
        && !calls.some(c=>c.conversation_id===row.conversationId && (c.codex_item_id===callId || c.codex_item_id.endsWith(`:${callId}`)))
        && !messages.some(m=>m.conversation_id===row.conversationId && (m.item_id===callId || m.item_id?.endsWith(`:${callId}`)))
        && cps.length===1 && c.mission_id===row.missionId && c.step_id===row.stepId && c.attempt_id===op.attempt_id
        && c.event_type==='TOOL_DECISION' && c.created_at===op.created_at && hash(c.state_json)===c.state_hash
        && stableJson(JSON.parse(c.state_json))===stableJson({operationId:op.id,operationKey:op.operation_key,
          missionEvent:'TOOL_PREPARED',toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash}),
      'unstarted revision preparation binding');
      history.unstartedRevision={callId,turnId:row.turnId,cwd:path.dirname(snapshot.path),createdAt:op.created_at,revisionPredecessorCalls};
      continue;
    }
    if(row.preApprovalArgumentFailure?.operationId===op.id) {
      need(!calls.some(c=>c.codex_item_id===callId || c.codex_item_id.endsWith(`:${callId}`))
        && !messages.some(m=>m.item_id===callId || m.item_id?.endsWith(`:${callId}`)),
        'pre-approval argument unexpected UI item');
      row.tools.set(callId,{name:op.tool_name,input:stableJson(input),preApprovalArgumentFailure:row.preApprovalArgumentFailure});continue;
    }
    if (op.tool_name === "update_plan" || op.tool_name === "get_goal") {
      const nativeBuiltin = inspectNativeBuiltin(db,row,op,input,output,callId,observed);
      need(!calls.some(c=>c.conversation_id === row.conversationId && c.codex_item_id.endsWith(`:${callId}`))
        && !messages.some(m=>m.conversation_id === row.conversationId && m.item_id?.endsWith(`:${callId}`)), "native plan unexpected UI item");
      row.tools.set(callId,{name:op.tool_name,input:stableJson(input),turnId:nativeBuiltin.turnId,...(op.tool_name === "get_goal"
        ? {nativeGoal:nativeBuiltin,output:output.output} : {nativePlan:nativeBuiltin})});continue;
    }
    need(observed?.codexItemId === callId, "operation call identity");
    const matches = calls.filter(c => c.conversation_id === row.conversationId && c.codex_item_id.endsWith(`:${callId}`));
    need(matches.length === 1, "UI call identity");
    const call = matches[0], result = outputs.filter(o => o.tool_call_id === call.id);
    if(op.status==='PREPARED' && row.retainedUnknownAttempt===op.attempt_id) {
      const retainedUnknown=inspectRetainedUnknownCommand(db,row,op,input,output,callId,observed);
      if(retainedUnknown.approvalId){need(!usedApprovals.has(retainedUnknown.approvalId),'duplicate retained approval');usedApprovals.add(retainedUnknown.approvalId);}
      need(!usedCalls.has(call.id) && call.name===op.tool_name && call.command===observed.codexExecutionCommand
        && call.status==='in_progress' && call.exit_code===null && call.completed_at===null && result.length===0
        && dated(call.started_at) && Date.parse(call.started_at)>=Date.parse(retainedUnknown.correlatedAt)
        && Date.parse(call.started_at)<=Date.parse(retainedUnknown.approvalRequestedAt ?? retainedUnknown.terminalAt),'retained unknown UI call binding');
      const ms=messages.filter(m=>m.conversation_id===row.conversationId && m.item_id===call.codex_item_id);
      need(ms.length===1 && !usedMessages.has(ms[0].id) && ms[0].id===call.message_id
        && ms[0].role==='tool' && ms[0].event_type==='TOOL_CALL' && ms[0].content===call.command
        && ms[0].created_at===call.started_at && stableJson(JSON.parse(ms[0].metadata_json))===stableJson({name:op.tool_name,status:'in_progress'}),
      'retained unknown UI message binding');
      retainedUnknown.uiStartedAt=call.started_at;
      usedCalls.add(call.id);usedMessages.add(ms[0].id);
      row.tools.set(callId,{name:op.tool_name,input:stableJson(input),retainedUnknown});continue;
    }
    if (op.tool_name === "apply_patch" && ["PREPARED","COMPLETED"].includes(op.status)) {
      const nativePatch = inspectNativePatchHistory(db,row,op,input,output,callId,observed);
      if (nativePatch.completed) {
        const display = shellDisplayOutput(op.output_json);
        need(!usedCalls.has(call.id) && call.name === "apply_patch" && call.command === "Apply the requested file change"
          && call.status === "completed" && call.exit_code === 0 && [call.started_at,call.completed_at].every(dated)
          && Date.parse(call.started_at) >= Date.parse(nativePatch.correlatedAt)
          && Date.parse(call.started_at) <= Date.parse(op.completed_at) && Date.parse(call.completed_at) >= Date.parse(op.completed_at)
          && Date.parse(call.completed_at) <= Date.parse(nativePatch.terminalAt)
          && result.length === 1 && result[0].conversation_id === row.conversationId && result[0].exit_code === 0
          && result[0].content === display && result[0].created_at === call.completed_at, "native patch committed UI binding");
        const ms = messages.filter(m=>m.conversation_id === row.conversationId && m.item_id === call.codex_item_id);
        need(ms.length === 2,"native patch committed UI message coverage");
        for (const type of ["TOOL_CALL","TOOL_OUTPUT"]) {
          const values = ms.filter(m=>m.event_type === type && m.role === "tool");need(values.length === 1,"native patch committed UI message identity");
          const m=values[0],start=type === "TOOL_CALL";
          need(!usedMessages.has(m.id) && (!start || m.id === call.message_id)
            && m.created_at === (start?call.started_at:call.completed_at) && m.content === (start?call.command:display)
            && stableJson(JSON.parse(m.metadata_json)) === stableJson(start?{name:"apply_patch",status:"in_progress"}:{status:"completed",exitCode:0}),
          "native patch committed UI message binding");usedMessages.add(m.id);
        }
        nativePatch.uiStartedAt=call.started_at;nativePatch.uiCompletedAt=call.completed_at;
        usedCalls.add(call.id);usedOutputs.add(result[0].id);
        row.tools.set(callId,{name:op.tool_name,input:input.input,nativePatch});continue;
      }
      need(!usedCalls.has(call.id) && call.name === "apply_patch" && call.command === "Apply the requested file change"
        && call.status === "in_progress" && call.exit_code === null && call.completed_at === null && result.length === 0
        && dated(call.started_at) && Date.parse(call.started_at) >= Date.parse(nativePatch.correlatedAt)
        && Date.parse(call.started_at) <= Date.parse(row.endedAt), "native patch retained UI binding");
      const ms = messages.filter(m=>m.conversation_id === row.conversationId && m.item_id === call.codex_item_id);
      need(ms.length === 1 && !usedMessages.has(ms[0].id) && ms[0].id === call.message_id
        && ms[0].role === "tool" && ms[0].event_type === "TOOL_CALL" && ms[0].content === call.command
        && ms[0].created_at === call.started_at
        && stableJson(JSON.parse(ms[0].metadata_json)) === stableJson({name:"apply_patch",status:"in_progress"}),
      "native patch retained UI message");
      nativePatch.uiStartedAt = call.started_at;
      usedCalls.add(call.id);usedMessages.add(ms[0].id);
      row.tools.set(callId,{name:op.tool_name,input:input.input,nativePatch});continue;
    }
    need(output && hash(op.output_json) === op.output_hash, "operation result binding");
    if(op.status==='COMPLETED' && observed.nativeCommandResultObserved===true) {
      const n=inspectNativeCommandCompletion(db,row,op,input,output,callId,observed),display=shellDisplayOutput(output.output);
      // manager.effectiveToolResultStatus can display semantic failure despite
      // raw exit 0. Preserve both observations, only with the bound policy and
      // already-ended failed/waiting history; never turn it into a task PASS.
      const retainedFailedDisplay=n.passthroughPolicy && (row.failedRepairTurns || row.waitingTurns)
        && call.status==='failed';
      need(!usedCalls.has(call.id) && call.name===op.tool_name && call.command===observed.codexExecutionCommand
        && (call.status==='completed' || retainedFailedDisplay) && call.exit_code===0 && [call.started_at,call.completed_at].every(dated)
        && Date.parse(call.started_at)>=Date.parse(n.correlatedAt) && Date.parse(call.started_at)<=Date.parse(n.completedAt)
        && Date.parse(call.completed_at)>=Date.parse(n.policyAt) && Date.parse(call.completed_at)<=Date.parse(n.endedAt),
      'native command UI chronology/result');
      need(result.length===1 && result[0].conversation_id===row.conversationId && result[0].exit_code===0
        && result[0].created_at===call.completed_at && result[0].content===display,'native command UI output');
      for(const type of ['TOOL_CALL','TOOL_OUTPUT']) {
        const ms=messages.filter(m=>m.conversation_id===row.conversationId && m.item_id===call.codex_item_id && m.event_type===type && m.role==='tool');
        need(ms.length===1 && !usedMessages.has(ms[0].id),'native command UI message coverage');
        const m=ms[0],start=type==='TOOL_CALL';
        need((!start || m.id===call.message_id) && m.created_at===(start?call.started_at:call.completed_at)
          && m.content===(start?call.command:display) && stableJson(JSON.parse(m.metadata_json))===stableJson(start
            ?{name:op.tool_name,status:'in_progress'}:{status:retainedFailedDisplay?'failed':'completed',exitCode:0}),'native command UI message binding');usedMessages.add(m.id);
      }
      usedCalls.add(call.id);usedOutputs.add(result[0].id);n.uiStartedAt=call.started_at;n.uiCompletedAt=call.completed_at;
      row.tools.set(callId,{name:op.tool_name,input:stableJson(input),output:output.output,nativeCommand:n});continue;
    }
    const rawFailure=(op.status === "CANCELLED" && !output?.approvalDecision && output?.cancelled !== true
      || op.status === "FAILED" && op.version===3 && observed.nativeCommandResultObserved===true)
      && (row.ordinaryCompletedTurns ?? row.completedTurns ?? row.waitingTurns ?? row.failedRepairTurns ?? row.retainedCodexTurns ?? row.initialFailedTurns)
      ? inspectCompletedRawFailure(db,row,op,input,output,callId,observed) : null;
    if (op.status === "CANCELLED" && !rawFailure) {
      const denied = inspectDeniedApproval(db,row,op,input,output,callId,observed);
      need(!usedApprovals.has(denied.approvalId), "duplicate denied approval");usedApprovals.add(denied.approvalId);
      need(!usedCalls.has(call.id) && call.name === op.tool_name && dated(call.started_at)
        && Date.parse(call.started_at) >= Date.parse(op.created_at) && Date.parse(call.started_at) <= Date.parse(denied.requestedAt), "denied UI call binding");
      if (denied.abandoned) {
        need(call.command === (denied.patch ? "Apply the requested file change" : observed.codexExecutionCommand) && call.status === "in_progress"
          && call.exit_code === null && call.completed_at === null && result.length === 0, "abandoned patch UI contradiction");
      } else if (denied.timeout || denied.revision) {
        // Fixed App Server emits Declined with no output/exit code before Abort.
        // This is not an executed command result, nor a missing-result wildcard.
        need(call.command === observed.codexExecutionCommand && call.status === "declined" && call.exit_code === null
          && dated(call.completed_at) && Date.parse(call.completed_at) >= Date.parse(denied.resolvedAt)
          && Date.parse(call.completed_at) <= Date.parse(row.endedAt) && result.length === 1
          && result[0].conversation_id === row.conversationId && result[0].exit_code === null
          && result[0].content === "" && result[0].created_at === call.completed_at, "timeout UI cancellation contradiction");
        denied.uiCompletedAt = call.completed_at;usedOutputs.add(result[0].id);
      } else {
        need(call.command === observed.codexExecutionCommand && call.status === "failed" && call.exit_code === -1
          && dated(call.completed_at) && Date.parse(call.completed_at) >= Date.parse(denied.responseSentAt)
          && Date.parse(call.completed_at) <= Date.parse(row.endedAt) && result.length === 1
          && result[0].conversation_id === row.conversationId && result[0].exit_code === -1
          && result[0].content === "exec command rejected by user" && result[0].created_at === call.completed_at, "declined command UI contradiction");
        usedOutputs.add(result[0].id);
      }
      const ms = messages.filter(m => m.conversation_id === row.conversationId && m.item_id === call.codex_item_id);
      need(ms.length === (denied.abandoned?1:2), "denied UI message coverage");
      for (const type of denied.abandoned ? ["TOOL_CALL"] : ["TOOL_CALL","TOOL_OUTPUT"]) {
        const values = ms.filter(m=>m.event_type===type && m.role==="tool");need(values.length===1,"denied UI message binding");
        const m=values[0];need(!usedMessages.has(m.id),"duplicate denied UI message");
        need(type === "TOOL_CALL" ? m.id === call.message_id && m.content === call.command
          && stableJson(JSON.parse(m.metadata_json)) === stableJson({name:op.tool_name,status:"in_progress"})
          : m.content === "" && stableJson(JSON.parse(m.metadata_json)) === stableJson({status:"declined",exitCode:null}), "denied UI message contradiction");
        usedMessages.add(m.id);
      }
      usedCalls.add(call.id);row.tools.set(callId,{name:op.tool_name,input:denied.patch?input.input:stableJson(input),denied,
        ...(denied.revision?{turnId:row.turnId}:{})});
      continue;
    }
    const approvedFailure=op.status==='FAILED' && op.version===5 && op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT'
      ? inspectApprovedCommandHistory(db,row,op,input,output,callId,observed):null;
    if(approvedFailure){need(!usedApprovals.has(approvedFailure.approvalId),'duplicate approved command');usedApprovals.add(approvedFailure.approvalId);}
    const failed = rawFailure ?? approvedFailure ?? (op.status === "FAILED" ? inspectFailedReadOnly(db,row,op,output,callId,observed) : null);
    if (failed) {
      if(approvedFailure)need(Date.parse(call.started_at)>=Date.parse(approvedFailure.correlatedAt)
        && Date.parse(call.started_at)<=Date.parse(approvedFailure.requestedAt), 'approved failed command UI start chronology');
      need(typeof input.command === "string" && call.status === "failed" && call.exit_code === failed.exitCode
        && call.name === op.tool_name && call.command === observed.codexExecutionCommand && !usedCalls.has(call.id)
        && [call.started_at,call.completed_at].every(dated)
        && (failed.rawPassthrough ? Date.parse(call.started_at)>=Date.parse(failed.dispatchStartedAt)
          && Date.parse(call.started_at)<=Date.parse(failed.settledAt)
          : Date.parse(call.started_at)>=Date.parse(failed.createdAt) && Date.parse(call.started_at)<=Date.parse(failed.dispatchStartedAt))
        && Date.parse(call.completed_at) >= Date.parse(failed.policyAt)
        && Date.parse(call.completed_at) <= Date.parse(row.endedAt), "failed read-only UI chronology/result");
      const display = shellDisplayOutput(output.output);
      need(result.length === 1 && result[0].conversation_id === row.conversationId
        && result[0].exit_code === failed.exitCode && result[0].created_at === call.completed_at
        && result[0].content === display, "failed read-only UI output");
      for (const type of ["TOOL_CALL","TOOL_OUTPUT"]) {
        const ms = messages.filter(m=>m.conversation_id === row.conversationId && m.item_id === call.codex_item_id
          && m.event_type === type && m.role === "tool");
        need(ms.length === 1 && !usedMessages.has(ms[0].id), "failed read-only UI message coverage");
        const m = ms[0], start = type === "TOOL_CALL";
        need((!start || m.id === call.message_id) && m.created_at === (start ? call.started_at : call.completed_at)
          && m.content === (start ? call.command : display) && stableJson(JSON.parse(m.metadata_json)) === stableJson(start
            ? {name:op.tool_name,status:"in_progress"} : {status:"failed",exitCode:failed.exitCode}), "failed read-only UI message binding");
        usedMessages.add(m.id);
      }
      if(row.barrier?.initialAttemptId===op.attempt_id)need(failed.nativeCommitted===true
        && [failed.settledAt,failed.policyAt,call.completed_at].every(t=>dated(t) && Date.parse(t)<=Date.parse(row.barrier.checkpointAt)),
      'dormant barrier failed result chronology');
      usedCalls.add(call.id);usedOutputs.add(result[0].id);failed.uiStartedAt=call.started_at;failed.uiCompletedAt = call.completed_at;
      row.tools.set(callId,{name:op.tool_name,input:stableJson(input),output:output.output,
        ...(approvedFailure?{approvedCommand:approvedFailure}:{failed})});continue;
    }
    const approvedCommand=op.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT' && op.status==='COMPLETED'
      ? inspectApprovedCommandHistory(db,row,op,input,output,callId,observed) : null;
    if(approvedCommand){need(!usedApprovals.has(approvedCommand.approvalId),'duplicate approved command');usedApprovals.add(approvedCommand.approvalId);}
    need((op.safety_class === "READ_ONLY" || approvedCommand) && op.tool_name === "shell_command" && op.status === "COMPLETED"
      && typeof input.command === "string" && dated(op.dispatch_started_at) && dated(op.completed_at)
      && Date.parse(op.completed_at) >= Date.parse(op.dispatch_started_at), "unsupported terminal operation");
    need(output.status === "completed" && output.exitCode === 0 && typeof output.output === "string"
      && typeof observed.codexExecutionCommand === "string", "operation result binding");
    // manager.effectiveToolResultStatus deliberately retains semantic failure
    // despite process exit zero. A failed Mission may keep that failed display;
    // bind every raw/UI/CLI result, never promote it to successful verification.
    const retainedFailedDisplay = !!row.failedRepairTurns && call.status === "failed";
    need(!usedCalls.has(call.id) && call.name === op.tool_name && call.command === observed.codexExecutionCommand
      && (call.status === "completed" || retainedFailedDisplay) && call.exit_code === 0 && dated(call.started_at) && dated(call.completed_at)
      && Date.parse(call.completed_at) >= Date.parse(call.started_at), "UI call is not settled");
    need(result.length === 1 && result[0].conversation_id === row.conversationId && result[0].exit_code === 0
      && dated(result[0].created_at) && result[0].content === shellDisplayOutput(output.output), "UI result mismatch");
    if(approvedCommand) need(Date.parse(call.started_at)>=Date.parse(approvedCommand.correlatedAt)
      && Date.parse(call.started_at)<=Date.parse(approvedCommand.requestedAt)
      && Date.parse(call.completed_at)>=Date.parse(approvedCommand.committedAt)
      && Date.parse(call.completed_at)<=Date.parse(approvedCommand.endedAt)
      && result[0].created_at===call.completed_at, 'approved command UI chronology');
    if (retainedFailedDisplay) need(Date.parse(call.started_at) >= Date.parse(op.created_at)
      && Date.parse(call.started_at) <= Date.parse(op.completed_at)
      && Date.parse(call.completed_at) >= Date.parse(op.completed_at)
      && Date.parse(call.completed_at) <= Date.parse(row.endedAt)
      && result[0].created_at === call.completed_at, "failed display completion binding");
    for (const type of ["TOOL_CALL", "TOOL_OUTPUT"]) {
      const matches = messages.filter(m => m.conversation_id === row.conversationId
        && m.item_id === call.codex_item_id && m.event_type === type && m.role === "tool");
      need(matches.length === 1 && !usedMessages.has(matches[0].id)
        && (type !== "TOOL_CALL" || matches[0].id === call.message_id), "tool message binding");
      if (retainedFailedDisplay || approvedCommand) {
        const m=matches[0],start=type === "TOOL_CALL";
        need(m.created_at === (start?call.started_at:call.completed_at)
          && m.content === (start?call.command:result[0].content)
          && stableJson(JSON.parse(m.metadata_json)) === stableJson(start
            ? {name:op.tool_name,status:"in_progress"} : {status:retainedFailedDisplay?"failed":"completed",exitCode:0}), "failed display message binding");
      }
      usedMessages.add(matches[0].id);
    }
    usedCalls.add(call.id);usedOutputs.add(result[0].id);
    row.tools.set(callId, { name: op.tool_name, input: stableJson(input), output: output.output, ...(approvedCommand?{approvedCommand}:{}) });
  }
  for (const row of rows) if (row.ordinaryCompletedTurns ?? row.completedTurns ?? row.waitingTurns ?? row.failedRepairTurns ?? row.retainedCodexTurns ?? row.initialFailedTurns) for (const op of operations.filter(o=>o.mission_id === row.missionId)) {
    const a=(row.ordinaryCompletedTurns ?? row.completedTurns ?? row.waitingTurns ?? row.failedRepairTurns ?? row.retainedCodexTurns ?? row.initialFailedTurns).find(v=>v.id === op.attempt_id),t=row.tools.get(JSON.parse(op.expected_effect_json).relayCallId);
    if(row.retainedCancelledRevision===op.id) {
      need(a && !t && row.unstartedRevision?.turnId===a.codex_turn_id,'unstarted revision attempt coverage');continue;
    }
    need(a && t, "completed repair tool coverage"); t.turnId=a.codex_turn_id;
  }
  need(usedCalls.size === calls.length && usedMessages.size === messages.length && usedOutputs.size === outputs.length, "unbound tool history");
  need(usedApprovals.size === counts.approval_requests && counts.approval_events === usedApprovals.size * 4, "unbound approval history");
  // The adapter's specific expiry code is not a generic provider failure.
  // Require the existing exact approval/operation/UI audit above, and the raw
  // interrupted terminal below; the code alone never proves non-execution.
  for (const row of rows) for (const a of row.waitingTurns ?? row.initialFailedTurns ?? []) {
    if(a.failure_summary!=='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:app_server_approval_expired')continue;
    need(a.terminalInterruptedAt && !a.terminalError
      && [...row.tools.values()].filter(t=>t.denied?.timeout && t.denied.turnId===a.codex_turn_id).length===1,
    'approval expiry lacks exact timeout/abort binding');
  }
  for (const row of rows) if (row.dispatchState === "ACKNOWLEDGED")
    need(row.tools.size > 0 && [...row.tools.values()].every(t=>t.denied), "unsettled dispatch lacks non-execution proof");
}

// Read-only recognition of the bounded failed verifier chains observed in the
// existing coordinator. Never turn FAILED_TERMINAL into PASS or replay a turn.
function inspectFailedHistory(db, row) {
  need(row.missionStatus === "FAILED_TERMINAL" && row.stepStatus === "FAILED"
    && row.attemptStatus === "SUCCEEDED" && row.dispatchState === "SETTLED" && dated(row.missionEndedAt), "terminal failure mismatch");
  const attempts = db.prepare("SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no").all(row.missionId);
  const shape = attempts.map(a=>a.component).join(",");
  const restartedVerifier=shape==='codex,mission-verifier,mission-verifier-restart,verify-gap-repair,mission-verifier';
  // AppServerExecutionRunner.runTurn rejects re-entry before creating an
  // operation. A completed verifier turn can therefore have a failed close,
  // followed by an unstarted restart Attempt. This is retained failure, not
  // normal-close/EOF proof, a successful verdict, or permission to replay.
  const closeRefusal=shape==='codex,mission-verifier,mission-verifier-restart'
    && attempts[1].failure_class==='CODEX_CHILD_CRASH';
  const closeSummary='App Server shutdown unconfirmed: App Server normal close is unconfirmed: stdinEnd=settled exit=0 stdoutRead=pending stderrRead=pending terminalError=false';
  const refusedSummary='App Server execution authority has an active or unconfirmed operation';
  // completion.begin can record a deterministic gap before any model verifier.
  // Recognize the bounded, fully ended history; failure stays failure and no
  // continuation or dispatch is authorized by this read-only inspection.
  const deterministicRepair = shape === "codex,verify-gap-repair,mission-verifier,verify-gap-repair,mission-verifier";
  // completion.begin may skip the model verifier on both initial deterministic
  // gaps. The third repair still exhausts the same budget (completion.ts), not
  // a new recovery or authorization. Bind the observed mixed chain below.
  const mixedRepair = shape === "codex,verify-gap-repair,verify-gap-repair,mission-verifier,verify-gap-repair,mission-verifier";
  const repairHandoff = shape === "codex,verify-gap-repair,verify-gap-repair,codex-agent-loop-handoff,verify-gap-repair"
    || shape === "codex,verify-gap-repair,verify-gap-repair,codex-agent-loop-handoff";
  const repairOnly = /^codex(?:,verify-gap-repair){1,3}$/.test(shape);
  const boundedRepair = deterministicRepair || mixedRepair || repairHandoff || repairOnly;
  const semantic = boundedRepair || restartedVerifier || shape === "codex,mission-verifier,verify-gap-repair,mission-verifier";
  need(semantic || shape === "codex,mission-verifier,mission-verifier-restart"
    || shape === "codex,mission-verifier,verify-gap-repair,mission-verifier,mission-verifier-restart", "unsupported failed attempt chain: "+row.missionId+":"+shape);
  const turns = new Set();
  for (const [i,a] of attempts.entries()) {
    const failed = restartedVerifier?i===1:!semantic && i >= attempts.length-2;
    need(a.mission_id === row.missionId && a.step_id === row.stepId && a.codex_thread_id === row.threadId
      && a.attempt_no === i+1 && a.recovery_from_attempt_id === (i ? attempts[i-1].id : null)
      && (i !== 0 || a.id === row.attemptId && a.codex_turn_id === row.turnId)
      && (closeRefusal && i===2
        ? [a.codex_turn_id,a.request_id,a.response_id,a.trace_id,a.browser_turn_id].every(v=>v===null)
        : typeof a.codex_turn_id === "string" && a.codex_turn_id.length > 0 && !turns.has(a.codex_turn_id))
      && (!closeRefusal || i===2 || a.request_id?.startsWith('app-server-approval:'))
      && dated(a.started_at) && dated(a.ended_at) && Date.parse(a.started_at) <= Date.parse(a.ended_at)
      && (!i || Date.parse(attempts[i-1].ended_at) <= Date.parse(a.started_at))
      && Date.parse(a.ended_at) <= Date.parse(row.missionEndedAt)
      && a.status === (failed ? "FAILED_RECOVERABLE" : "SUCCEEDED"), "failed attempt binding/order");
    turns.add(a.codex_turn_id);
    a.terminalError = null;
    if(failed&&restartedVerifier) {
      need(a.failure_class==='CODEX_CHILD_CRASH'&&a.failure_code==='codex_child_crash'
        &&a.failure_summary==='Verifier BrowserTurn completed without a decision','restarted verifier missing decision');
    } else if (failed && closeRefusal) {
      need(a.failure_class==='CODEX_CHILD_CRASH' && a.failure_code==='codex_child_crash'
        && a.failure_summary===(i===1?closeSummary:refusedSummary),'failed verifier close/refusal evidence');
    } else if (failed) {
      const prefix = "App Server turn did not complete safely (failed): ";
      need(a.failure_class === "TRANSPORT_DISCONNECT" && a.failure_code === "transport_disconnect"
        && typeof a.failure_summary === "string" && a.failure_summary.startsWith(prefix), "failed attempt error evidence");
      const e = JSON.parse(a.failure_summary.slice(prefix.length));
      need(e && typeof e.message === "string" && e.message.startsWith("stream disconnected before completion:")
        && stableJson(e) === stableJson({message:e.message,codexErrorInfo:"other",additionalDetails:null}), "unsupported failed attempt error");
      // Fixed App Server stores camelCase TurnError; the CLI rollout stores
      // snake_case ErrorEvent. Bind the complete observed error, not just status.
      a.terminalError = {message:e.message,codex_error_info:"other"};
    } else need(a.failure_class === null && a.failure_code === null && a.failure_summary === null, "successful attempt has failure");
  }
  const checkpoints = db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence").all(row.missionId);
  const cps = checkpoints.map(c=>{
    need(hash(c.state_json) === c.state_hash && dated(c.created_at), "failed checkpoint integrity");
    return {...c,state:JSON.parse(c.state_json)};
  });
  if(closeRefusal) {
    const step=db.prepare('SELECT current_attempt_id FROM mission_steps WHERE id=?').get(row.stepId);
    need(step?.current_attempt_id===attempts[2].id,'failed verifier current attempt');
    const operations=db.prepare('SELECT * FROM mission_operations WHERE mission_id=?').all(row.missionId);
    need(operations.every(o=>o.step_id===row.stepId && o.attempt_id===attempts[0].id
      && ['COMPLETED','FAILED'].includes(o.status)), 'failed verifier noninitial or unresolved operation');
    for(const [i,a] of attempts.entries()) {
      if(!i)continue;
      const reports=cps.filter(c=>c.attempt_id===a.id && c.state.missionEvent==='ERROR_REPORT_GENERATED');
      need(reports.length===1 && reports.every(c=>c.event_type==='MISSION_STATE_CHANGE' && c.step_id===row.stepId
        && c.state.ERROR_REPORT?.mission_id===row.missionId && c.state.ERROR_REPORT.last_state==='VERIFYING'
        && c.state.ERROR_REPORT.retry_count===i-1 && c.state.ERROR_REPORT.error_message===a.failure_summary
        && Date.parse(c.created_at)>=Date.parse(a.started_at) && Date.parse(c.created_at)<=Date.parse(a.ended_at)),
      'failed verifier error report binding');
    }
    const starts=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_VERIFIER_TURN_STARTED');
    const ends=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED');
    const a=attempts[1];
    need(starts.length===1 && ends.length===1 && [starts[0],ends[0]].every(c=>
      c.event_type==='MODEL_REQUEST_CREATED' && c.step_id===row.stepId && c.attempt_id===a.id
      && c.state.protocolAttempt===1 && Date.parse(c.created_at)>=Date.parse(a.started_at)
      && Date.parse(c.created_at)<=Date.parse(a.ended_at))
      && starts[0].state.codexThreadId===row.threadId && starts[0].state.codexTurnId===a.codex_turn_id
      && starts[0].sequence<ends[0].sequence && Date.parse(starts[0].created_at)<=Date.parse(ends[0].created_at)
      && ends[0].state.exitCode===1 && ends[0].state.cancelled===false, 'failed verifier turn receipt binding');
    const finals=cps.filter(c=>c.state.missionEvent==='MODEL_FINAL_CANDIDATE');
    need(finals.length===1 && finals[0].event_type==='MODEL_CONTINUATION'
      && finals[0].step_id===row.stepId && finals[0].attempt_id===attempts[0].id
      && typeof finals[0].state.text==='string' && hash(finals[0].state.text)===finals[0].state.hash
      && Date.parse(finals[0].created_at)>=Date.parse(attempts[0].ended_at)
      && Date.parse(finals[0].created_at)<=Date.parse(a.started_at), 'failed verifier initial final binding');
    attempts[0].candidateFinalHash=finals[0].state.hash;
    const exhausted=cps.filter(c=>c.state.missionEvent==='MISSION_RECOVERY_EXHAUSTED');
    const completed=operations.filter(o=>o.status==='COMPLETED').map(o=>o.id).sort();
    need(exhausted.length===1 && Array.isArray(exhausted[0].state.completedOperations)
      && stableJson([...exhausted[0].state.completedOperations].sort())===stableJson(completed),
    'failed verifier completed operation coverage');
  }
  const terminal = cps.filter(c=>c.event_type === "MISSION_STATE_CHANGE" && c.state.to === "FAILED_TERMINAL");
  // Close-refused verifiers use the same transitionMission/insertCheckpoint
  // transaction. Bind its authoritative checkpoint, not equality of two now() calls.
  const atomicTerminal = boundedRepair || restartedVerifier || closeRefusal;
  const mission = atomicTerminal ? db.prepare("SELECT updated_at,last_checkpoint_seq,fencing_token FROM missions WHERE id=?").get(row.missionId) : null;
  need(terminal.length === 1 && terminal[0].state.from === "VERIFYING"
    && terminal[0] === cps.at(-1) && (atomicTerminal
      // transitionMission stamps completed_at before mutateWithCheckpoint;
      // insertCheckpoint atomically writes its own time/sequence to missions.
      ? terminal[0].created_at === mission.updated_at && terminal[0].sequence === mission.last_checkpoint_seq
        && terminal[0].fencing_token === mission.fencing_token && terminal[0].attempt_id === null
        && terminal[0].operation_id === null && Date.parse(terminal[0].created_at) >= Date.parse(row.missionEndedAt)
      : terminal[0].created_at === row.missionEndedAt), "failed mission terminal checkpoint");
  const verdicts = db.prepare("SELECT * FROM mission_verification_results WHERE mission_id=? ORDER BY created_at,id").all(row.missionId);
  const verifiers = repairOnly ? attempts : repairHandoff ? attempts.filter((a,i)=>i!==2)
    : attempts.filter(a=>(a.component === "mission-verifier"||restartedVerifier&&a.component==='mission-verifier-restart') && a.status === "SUCCEEDED");
  if (deterministicRepair) verifiers.unshift(attempts[0]);
  if (mixedRepair) verifiers.unshift(attempts[0],attempts[1]);
  need(verdicts.length === verifiers.length, "failed verifier result coverage");
  for (const [i,v] of verdicts.entries()) {
    const a = verifiers[i], next = attempts[a.attempt_no], expected = semantic && i===verdicts.length-1 ? "FAIL_TERMINAL" : "FAIL_RECOVERABLE";
    const detail = JSON.parse(v.criteria_json);
    need(v.step_id === row.stepId && v.status === expected && detail.verificationId === v.id
      && detail.missionId === row.missionId && detail.status === v.status && detail.checkedAt === v.created_at
      && (!boundedRepair || detail.repairAttempt === i)
      && dated(v.created_at) && Date.parse(v.created_at) >= Date.parse(a.ended_at)
      && Date.parse(v.created_at) <= Date.parse(next ? next.started_at : row.missionEndedAt), "failed verifier result binding");
    const cp = cps.filter(c=>c.event_type === "VERIFY_RESULT" && c.state.verificationId === v.id);
    need(cp.length === 1 && cp[0].created_at === v.created_at && cp[0].state.status === v.status
      && cp[0].state.missionEvent === "MISSION_VERIFICATION_RESULT"
      && (!boundedRepair || cp[0].state.repairAttempt === i), "failed verifier checkpoint binding");
  }
  if (deterministicRepair || mixedRepair) {
    need(cps.filter(c=>c.event_type === "VERIFY_RESULT" && c.state.missionEvent === "MISSION_VERIFICATION_RESULT").length === verdicts.length,
      "failed deterministic verdict checkpoint coverage");
    const repairs=cps.filter(c=>c.state.missionEvent === "VERIFY_GAP_REPAIR_STARTED");
    need(repairs.length === (mixedRepair?3:2) && repairs.every((c,i)=>{
      const a=attempts[mixedRepair?[1,2,4][i]:i*2+1];
      return c.event_type === "MODEL_CONTINUATION" && c.step_id === row.stepId && c.attempt_id === a.id
        && c.state.envelope?.missionId === row.missionId && c.state.envelope.attemptId === a.id
        && c.state.envelope.repairAttempt === i+1 && Date.parse(c.created_at) >= Date.parse(a.started_at)
        && Date.parse(c.created_at) <= Date.parse(a.ended_at);
    }), "failed deterministic repair continuation binding");
  }
  if (mixedRepair) {
    const mission=db.prepare('SELECT current_step_id FROM missions WHERE id=?').get(row.missionId);
    const step=db.prepare('SELECT current_attempt_id FROM mission_steps WHERE id=?').get(row.stepId);
    need(mission.current_step_id===row.stepId && step.current_attempt_id===attempts.at(-1).id,'mixed repair current attempt');
    const workers=[0,1,2,4].map(i=>attempts[i]),modelVerifiers=[attempts[3],attempts[5]];
    const operations=db.prepare('SELECT * FROM mission_operations WHERE mission_id=?').all(row.missionId);
    need(operations.every(o=>o.step_id===row.stepId && o.status==='COMPLETED'
      && dated(o.created_at) && dated(o.completed_at) && Date.parse(o.created_at)<=Date.parse(o.completed_at)
      && workers.some(a=>a.id===o.attempt_id && Date.parse(o.created_at)>=Date.parse(a.started_at)
        && Date.parse(o.completed_at)<=Date.parse(a.ended_at))), 'mixed repair unresolved/verifier operation');
    for(const c of cps.filter(c=>c.state.missionEvent==='VERIFY_GAP_REPAIR_STARTED')) {
      const e=c.state.envelope,completed=operations.filter(o=>Date.parse(o.completed_at)<=Date.parse(c.created_at));
      need(c.operation_id===null && e.schemaVersion===2 && Array.isArray(e.completedEvidence)
        && e.completedEvidence.length===completed.length && new Set(e.completedEvidence.map(v=>v.operationId)).size===completed.length
        && e.completedEvidence.every(v=>typeof v.trustedForVerification==='boolean' && completed.some(o=>
          o.id===v.operationId && o.tool_name===v.toolName && o.canonical_input_hash===v.inputHash && o.output_hash===v.outputHash)),
        'mixed repair completed evidence');
    }
    const finals=cps.filter(c=>c.state.missionEvent==='MODEL_FINAL_CANDIDATE');
    const terminalReason='model_assisted_verification_repair_budget_exhausted';
    need(finals.length===4,'mixed repair final coverage');
    for(const [i,a]of workers.entries()) {
      const c=finals[i],v=verdicts[i],d=JSON.parse(v.criteria_json),next=attempts[a.attempt_no];
      need(c.event_type==='MODEL_CONTINUATION' && c.step_id===row.stepId && c.attempt_id===a.id && c.operation_id===null
        && typeof c.state.text==='string' && hash(c.state.text)===c.state.hash && d.candidateFinalHash===c.state.hash
        && Date.parse(c.created_at)>=Date.parse(a.ended_at) && Date.parse(c.created_at)<=Date.parse(v.created_at)
        && Date.parse(c.created_at)<=Date.parse(next.started_at)
        && (i<2?d.reasonCode==='deterministic_gaps':i===3?d.reasonCode===terminalReason:typeof d.reasonCode==='string' && d.reasonCode.length>0)
        && d.recommendedNextAction===(i===3?'TERMINAL':'REPAIR_GAPS'), 'mixed repair candidate/verdict binding');
      const cp=cps.find(c=>c.state.verificationId===v.id);
      need(Array.isArray(d.gaps) && cp.state.reasonCode===d.reasonCode && stableJson(cp.state.gapIds)===stableJson(d.gaps.map(g=>g.gapId)),
        'mixed repair verdict gaps');
      a.candidateFinalHash=c.state.hash;
    }
    const receipts=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED');
    need(receipts.length===workers.length && new Set(receipts.map(c=>c.state.runId)).size===workers.length && receipts.every((c,i)=>
      c.event_type==='MODEL_REQUEST_CREATED' && c.attempt_id===null && c.operation_id===null
      && typeof c.state.runId==='string' && c.state.runId.length>0 && c.state.exitCode===0 && c.state.cancelled===false
      && Number.isSafeInteger(c.state.latencyMs) && c.state.latencyMs>=0
      && Date.parse(c.created_at)>=Date.parse(workers[i].started_at) && Date.parse(c.created_at)<=Date.parse(workers[i].ended_at)),
      'mixed repair worker terminal coverage');
    const starts=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_VERIFIER_TURN_STARTED');
    const ends=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED');
    need(starts.length===2 && ends.length===2,'mixed repair verifier receipt coverage');
    for(const [i,a]of modelVerifiers.entries()) {
      const s=starts[i],e=ends[i];
      need([s,e].every(c=>c.event_type==='MODEL_REQUEST_CREATED' && c.step_id===row.stepId && c.attempt_id===a.id
        && c.operation_id===null && c.state.protocolAttempt===1 && Date.parse(c.created_at)>=Date.parse(a.started_at)
        && Date.parse(c.created_at)<=Date.parse(a.ended_at)) && s.state.codexThreadId===row.threadId && s.state.codexTurnId===a.codex_turn_id
        && s.sequence<e.sequence && Date.parse(s.created_at)<=Date.parse(e.created_at)
        && e.state.exitCode===0 && e.state.cancelled===false && e.state.executionClosed===true,'mixed repair verifier closed receipt');
    }
    // verifier.ts records a missing deterministic command without publishing a
    // success. Preserve and bind those two rejections, rather than ignoring them.
    const prevented=cps.filter(c=>c.state.missionEvent==='MISSION_FALSE_SUCCESS_PREVENTED');
    need(prevented.length===2 && prevented.every((c,i)=>c.event_type==='VERIFY_RESULT' && c.step_id===row.stepId
      && c.attempt_id===null && c.operation_id===null && c.state.published===false
      && c.state.mismatchType==='MISSING_VERIFICATION_COMMAND' && c.state.mismatchCount===1
      && Array.isArray(c.state.failedVerificationCommands) && c.state.failedVerificationCommands.length===0
      && c.state.candidateFinalHash===finals[i].state.hash && Date.parse(c.created_at)>=Date.parse(finals[i].created_at)
      && Date.parse(c.created_at)<=Date.parse(verdicts[i].created_at)), 'mixed repair prevented success binding');
    const route=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_ROUTE_OUTCOME');
    need(route.length===1 && route[0].state.reasonCode===terminalReason
      && route[0].state.falseSuccessCount===new Set(prevented.map(c=>c.state.candidateFinalHash)).size,'mixed repair terminal route');
  }
  if (repairHandoff || repairOnly) inspectRepairHandoffCheckpoints(db,row,attempts,cps,verdicts,repairOnly);
  if(restartedVerifier) {
    // Existing manager verifier retry can finish a CLI turn without a decision,
    // restart once, then end with an unsuccessful verdict. No tool-bearing
    // variant is admitted here, and every CLI turn is still bound below.
    need(db.prepare('SELECT count(*) n FROM mission_operations WHERE mission_id=?').get(row.missionId).n===0,
      'restarted verifier unexpected tools');
    const a=attempts[1],report=cps.filter(c=>c.attempt_id===a.id&&c.state.missionEvent==='ERROR_REPORT_GENERATED');
    need(report.length===1&&report[0].state.ERROR_REPORT?.mission_id===row.missionId
      &&report[0].state.ERROR_REPORT.error_message===a.failure_summary
      &&Date.parse(report[0].created_at)>=Date.parse(a.started_at)&&Date.parse(report[0].created_at)<=Date.parse(a.ended_at),
      'restarted verifier error report');
    for(const v of attempts.filter(t=>t.component.startsWith('mission-verifier'))) {
      const starts=cps.filter(c=>c.attempt_id===v.id&&c.state.missionEvent==='MISSION_MODEL_VERIFIER_TURN_STARTED');
      const ends=cps.filter(c=>c.attempt_id===v.id&&c.state.missionEvent==='MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED');
      need(starts.length===1&&ends.length===1&&starts[0].state.codexThreadId===row.threadId
        &&starts[0].state.codexTurnId===v.codex_turn_id&&ends[0].state.cancelled===(v.status==='FAILED_RECOVERABLE')&&ends[0].state.exitCode===0
        &&starts[0].sequence<ends[0].sequence&&Date.parse(starts[0].created_at)>=Date.parse(v.started_at)
        &&Date.parse(ends[0].created_at)<=Date.parse(v.ended_at),'restarted verifier turn receipts');
      if(v.status==='FAILED_RECOVERABLE')v.terminalInterruptedAt=ends[0].created_at;
    }
    const repaired=cps.filter(c=>c.state.missionEvent==='VERIFY_GAP_REPAIR_STARTED');
    need(repaired.length===1&&repaired[0].attempt_id===attempts[3].id
      &&repaired[0].state.envelope?.attemptId===attempts[3].id&&repaired[0].state.envelope.missionId===row.missionId
      &&repaired[0].state.envelope.repairAttempt===1,'restarted verifier repair binding');
    need(verdicts.length===2&&JSON.parse(verdicts[1].criteria_json).reasonCode==='verification_no_progress',
      'restarted verifier terminal verdict');
    inspectNoProgressVerification(verdicts);
  }
  const extra = cps.filter(c=>c.event_type === "VERIFY_RESULT" && c.state.missionEvent !== "MISSION_VERIFICATION_RESULT"
    && !((repairHandoff || repairOnly || mixedRepair) && c.state.missionEvent === 'MISSION_FALSE_SUCCESS_PREVENTED'));
  need(extra.length <= 1 && extra.every(c=>semantic && c.state.missionEvent === "MISSION_MODEL_ROUTE_OUTCOME"
    && c.state.finalCorrect === false && c.state.published === false
    && Date.parse(c.created_at) >= Date.parse(attempts.at(-1).ended_at)
    && Date.parse(c.created_at) <= Date.parse(row.missionEndedAt)), "unbound failed verifier checkpoint");
  if (!semantic) {
    const exhausted = cps.filter(c=>c.state.missionEvent === "MISSION_RECOVERY_EXHAUSTED");
    need(exhausted.length === 1, "failed verifier exhaustion missing");
    const c = exhausted[0], e = c.state;
    need(e.missionId === row.missionId && e.currentStepId === row.stepId && e.interruptedAttemptId === attempts.at(-1).id
      && e.recommendedAction === "TERMINAL" && e.recoveryAction === "TERMINAL"
      && e.failureDomain === (closeRefusal?'CODEX_CHILD_CRASH':"TRANSPORT_DISCONNECT")
      && [e.retryableOperations,e.verifyRequiredOperations,e.unknownOperations].every(v=>Array.isArray(v)&&v.length===0)
      && Date.parse(c.created_at) >= Date.parse(attempts.at(-1).ended_at)
      && Date.parse(c.created_at) <= Date.parse(row.missionEndedAt), "failed verifier exhaustion binding");
  }
  row.failedTurns = closeRefusal ? attempts.slice(0,2) : attempts;
  // Only the succeeded first turn may own tools. The verifier must have no
  // tools and the refused restart must have no CLI turn at all; the rollout
  // inspector checks that separately. Keep all three durable Attempts intact.
  if(closeRefusal)row.retainedCodexTurns=attempts.slice(0,1);
  if (boundedRepair) row.failedRepairTurns = attempts;
  if(repairOnly&&attempts.length<4)row.earlyNoProgress=true;
  return { continuations: attempts.length-1, verdicts: verdicts.length };
}

// Existing completion.ts stops either at three repairs or earlier with identical
// verification progress, including a pure deterministic repair chain without a
// model verifier/handoff. Successful turns are not a successful task.
// Bind its durable milestones; tool/CLI/journal checks still run afterward.
function inspectRepairHandoffCheckpoints(db,row,attempts,cps,verdicts,repairOnly=false) {
  const noProgress=repairOnly?attempts.length<4:attempts.length===4,repairAttempts=attempts.filter(a=>a.component==='verify-gap-repair');
  const finalAttempts=repairOnly?attempts:attempts.filter((a,i)=>i!==2);
  const terminalReason=noProgress?'verification_no_progress':'deterministic_verification_repair_budget_exhausted';
  const mission=db.prepare('SELECT current_step_id FROM missions WHERE id=?').get(row.missionId);
  const step=db.prepare('SELECT current_attempt_id FROM mission_steps WHERE id=?').get(row.stepId);
  need(mission.current_step_id===row.stepId && step.current_attempt_id===attempts.at(-1).id,'repair handoff current attempt');
  const operations=db.prepare('SELECT * FROM mission_operations WHERE mission_id=?').all(row.missionId);
  // FAILED records are not completed evidence or resolved business effects.
  // Only bind them to an ended attempt here; exact tool/UI/CLI validation must
  // still pass independently. PREPARED/DISPATCHED/UNKNOWN remain rejected.
  need(operations.length>0 && operations.every(o=>{
    const end=o.status==='COMPLETED'?o.completed_at:repairOnly && o.status==='FAILED' && o.completed_at===null?o.updated_at:null;
    return o.step_id===row.stepId && dated(end) && attempts.some(a=>a.id===o.attempt_id
      && Date.parse(end)<=Date.parse(a.ended_at) && (!repairOnly || dated(o.created_at)
        && Date.parse(o.created_at)>=Date.parse(a.started_at) && Date.parse(end)>=Date.parse(o.created_at)));
  }),
    'repair handoff unresolved operations');
  const repairCps=cps.filter(c=>c.state.missionEvent==='VERIFY_GAP_REPAIR_STARTED');
  need(repairCps.length===repairAttempts.length && repairCps.length===(repairOnly?attempts.length-1:noProgress?2:3),'repair handoff repair budget');
  for(const [i,a]of repairAttempts.entries()) {
    const c=repairCps[i],e=c.state.envelope,completed=operations.filter(o=>o.status==='COMPLETED' && Date.parse(o.completed_at)<=Date.parse(c.created_at));
    need(c.event_type==='MODEL_CONTINUATION' && c.step_id===row.stepId && c.attempt_id===a.id && c.operation_id===null
      && Date.parse(c.created_at)>=Date.parse(a.started_at) && Date.parse(c.created_at)<=Date.parse(a.ended_at)
      && e?.schemaVersion===2 && e.missionId===row.missionId && e.attemptId===a.id && e.repairAttempt===i+1
      && Array.isArray(e.completedEvidence) && e.completedEvidence.length===completed.length
      && new Set(e.completedEvidence.map(v=>v.operationId)).size===completed.length
      && e.completedEvidence.every(v=>completed.some(o=>o.id===v.operationId && o.tool_name===v.toolName
        && o.canonical_input_hash===v.inputHash && o.output_hash===v.outputHash) && typeof v.trustedForVerification==='boolean'),
      'repair handoff repair checkpoint/evidence');
  }
  const handoffs=cps.filter(c=>c.state.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED'),h=handoffs[0],s=h?.state;
  if(repairOnly)need(handoffs.length===0,'repair-only unexpected handoff');
  else {
  const progress=cps.find(c=>c.sequence===s?.lastMeaningfulProgressSequence);
  need(handoffs.length===1 && h.event_type==='MODEL_CONTINUATION' && h.step_id===row.stepId
    && h.attempt_id===attempts[3].id && h.operation_id===null && s.previousAttemptId===attempts[2].id
    && s.turnOrdinal===4 && s.handoffOrdinal===1 && s.triggerKind==='COMPLETED_OPERATION_RECONCILIATION'
    && s.continuationMode==='NORMAL_CONTINUATION_TURN' && s.noProgressHandoffStreak===0 && s.progressReset===true
    && progress===repairCps[1] && s.lastMeaningfulProgressAt===progress.created_at
    && Number.isSafeInteger(s.progressAgeMs) && s.progressAgeMs>=0
    && s.progressAgeMs<=Date.parse(h.created_at)-Date.parse(progress.created_at)
    && Date.parse(h.created_at)>=Date.parse(attempts[3].started_at) && Date.parse(h.created_at)<=Date.parse(attempts[3].ended_at)
    && Array.isArray(s.operationIds) && s.operationIds.length>0 && s.operationIds.length<=64
    && new Set(s.operationIds).size===s.operationIds.length && Array.isArray(s.operationOutputHashes)
    && s.operationOutputHashes.length===s.operationIds.length && s.operationIds.every((id,i)=>operations.some(o=>o.id===id
      && o.output_hash===s.operationOutputHashes[i] && Date.parse(o.completed_at)<=Date.parse(attempts[2].ended_at))),
    'repair handoff checkpoint binding');
  attempts[2].retainedHandoff={operationIds:s.operationIds,kind:s.triggerKind};
  }
  const finals=cps.filter(c=>c.state.missionEvent==='MODEL_FINAL_CANDIDATE');
  need(finals.length===finalAttempts.length && cps.filter(c=>c.state.missionEvent==='MISSION_VERIFICATION_RESULT').length===finalAttempts.length,'repair handoff final/verdict coverage');
  for(const [i,a]of finalAttempts.entries()) {
    const c=finals[i],v=verdicts[i],d=JSON.parse(v.criteria_json);
    need(c.event_type==='MODEL_CONTINUATION' && c.step_id===row.stepId && c.attempt_id===a.id && c.operation_id===null
      && typeof c.state.text==='string' && hash(c.state.text)===c.state.hash && d.candidateFinalHash===c.state.hash
      && Date.parse(c.created_at)>=Date.parse(a.ended_at) && Date.parse(c.created_at)<=Date.parse(v.created_at)
      && d.reasonCode===(i===finalAttempts.length-1?terminalReason:'deterministic_gaps')
      && d.recommendedNextAction===(i===finalAttempts.length-1?'TERMINAL':'REPAIR_GAPS'), 'repair handoff candidate verdict binding');
    const cp=cps.find(c=>c.state.verificationId===v.id);
    need(cp.state.reasonCode===d.reasonCode && stableJson(cp.state.gapIds)===stableJson(d.gaps.map(g=>g.gapId)), 'repair handoff verdict gaps');
    a.candidateFinalHash=c.state.hash;
  }
  if(noProgress) inspectNoProgressVerification(verdicts);
  const receipts=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED');
  need(receipts.length===attempts.length && new Set(receipts.map(c=>c.state.runId)).size===attempts.length && receipts.every((c,i)=>
    c.event_type==='MODEL_REQUEST_CREATED' && c.attempt_id===null && c.operation_id===null
    && typeof c.state.runId==='string' && c.state.runId.length>0 && c.state.exitCode===0 && c.state.cancelled===false
    && Number.isSafeInteger(c.state.latencyMs) && c.state.latencyMs>=0
    && Date.parse(c.created_at)>=Date.parse(attempts[i].started_at) && Date.parse(c.created_at)<=Date.parse(attempts[i].ended_at)),
    'repair handoff model terminal coverage');
  const prevented=cps.filter(c=>c.state.missionEvent==='MISSION_FALSE_SUCCESS_PREVENTED');
  need(prevented.every(c=>c.event_type==='VERIFY_RESULT' && c.state.published===false
    && c.state.mismatchType==='FAILED_REQUIRED_TOOL_OPERATION' && Number.isSafeInteger(c.state.mismatchCount) && c.state.mismatchCount>0
    && Array.isArray(c.state.matchingOperationIds) && c.state.matchingOperationIds.every(id=>operations.some(o=>o.id===id))
    && finals.some(f=>f.state.hash===c.state.candidateFinalHash && Date.parse(c.created_at)>=Date.parse(f.created_at)
      && verdicts.some(v=>JSON.parse(v.criteria_json).candidateFinalHash===f.state.hash && Date.parse(c.created_at)<=Date.parse(v.created_at)))),
    'repair handoff false-success evidence');
  const route=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_ROUTE_OUTCOME');
  need(route.length===1 && route[0].state.reasonCode===terminalReason
    && route[0].state.falseSuccessCount===new Set(prevented.map(c=>c.state.candidateFinalHash)).size,
    'repair handoff terminal route');
}

// Mirror this repository's MIT-licensed completion.ts:verificationProgressFingerprint.
// Candidate wording, gap IDs and failed new commands are not trusted progress.
// This only verifies retained evidence; it does not reevaluate or publish a task.
function inspectNoProgressVerification(verdicts) {
  const fingerprints=verdicts.map(v=>{
    const d=JSON.parse(v.criteria_json);
    need(Array.isArray(d.requirements) && d.requirements.length>0 && Array.isArray(d.gaps) && d.gaps.length>0
      && Array.isArray(d.evidence) && stableJson(d.evidence)===stableJson(JSON.parse(v.evidence_json)),
      'no-progress verification evidence coverage');
    const ids=new Set(d.requirements.map(r=>r?.requirementId));
    need(ids.size===d.requirements.length && d.requirements.every(r=>typeof r.requirementId==='string' && r.requirementId.length>0
      && ['DETERMINISTIC','TOOL_EVIDENCE','MODEL_ASSISTED'].includes(r.verificationMode))
      && d.gaps.every(g=>g && ids.has(g.requirementId) && typeof g.requirementType==='string' && Object.hasOwn(g,'expected'))
      && d.evidence.every(e=>e && typeof e.evidenceId==='string' && e.evidenceId.length>0
        && (e.trusted===undefined || typeof e.trusted==='boolean'))
      && new Set(d.evidence.map(e=>e.evidenceId)).size===d.evidence.length, 'no-progress verification evidence identity');
    const modelIds=new Set(d.requirements.filter(r=>r.verificationMode==='MODEL_ASSISTED').map(r=>r.requirementId));
    return hash(JSON.stringify({gaps:d.gaps.map(g=>({requirementId:g.requirementId,expected:g.expected,
      ...(!modelIds.has(g.requirementId) && g.requirementType!=='SEMANTIC_COMPLETENESS'?{actual:g.actual}:{})})),
      evidence:d.evidence.filter(e=>e.trusted!==false).map(e=>e.evidenceId).sort()}));
  });
  need([2,3].includes(fingerprints.length)
    && fingerprints.at(-2)===fingerprints.at(-1)
    && (fingerprints.length===2||fingerprints[0]!==fingerprints[1]),
    'no-progress terminal fingerprint mismatch');
}

// This project's existing completion.begin -> prepareVerificationGapRepair ->
// verificationPassed path can skip a model verifier when deterministic gaps
// exist. Bind the observed bounded chain, not a COMPLETED status alone.
// Ordinary native ingress and one-repair completion share terminal evidence,
// but retain their distinct observed attempt lists. This never invents a repair
// attempt, settles an operation, or grants task continuation.
function inspectSucceededHandoff(db,row,attempts,unstartedAttemptId=null) {
  const first=attempts[0],a=attempts[1];
  need(row.barrier&&first.component==='codex'&&a.component==='codex-agent-loop-handoff'
    &&first.status==='SUCCEEDED'&&a.status==='SUCCEEDED','succeeded handoff prefix');
  const qs=db.prepare('SELECT * FROM work_turn_sequences WHERE workflow_run_id=?').all(row.missionId),q=qs[0];
  need(qs.length===1&&q.thread_id===row.threadId,'succeeded handoff sequence');
  const ws=db.prepare('SELECT * FROM sequenced_work_turns WHERE sequence_id=? ORDER BY ordinal').all(q.id);
  const ds=db.prepare('SELECT * FROM dispatch_attempts WHERE acceptance_lineage_id=? ORDER BY work_turn_ordinal').all(q.acceptance_lineage_id);
  need(ws.length===2&&ds.length===2&&ws.every((w,i)=>w.ordinal===i+1&&w.dispatch_attempt_id===ds[i].id
    &&w.origin===(i?'AUTOMATIC_CONTINUATION':'EXTERNAL_HUMAN')&&ds[i].thread_id===row.threadId&&ds[i].work_turn_ordinal===i+1),
    'succeeded handoff dispatch coverage');
  const d=ds[1],h=JSON.parse(d.transition_history_json),finalHash=h?.[3]?.evidence?.finalMessageSha256;
  const states=[null,'PREPARED','DISPATCHING','ACKNOWLEDGED','TERMINAL','SETTLED'];
  const proofs=[null,{sendAuthorized:true,transport:'exec_resume',workflowRunId:row.missionId,physicalSendBoundary:true},
    {threadStarted:true,observedThreadId:row.threadId},{exitCode:0,streamDrained:true,finalMessageSha256:finalHash},{sqliteCommitted:true,streamDrained:true}];
  need(d.dispatch_key===row.missionId+':work-turn:2'&&d.state==='SETTLED'&&d.transport==='exec_resume'&&d.version===5
    &&/^[a-f0-9]{64}$/.test(finalHash)&&Array.isArray(h)&&h.length===5
    &&h.every((v,i)=>v.from===states[i]&&v.to===states[i+1]&&dated(v.at)&&stableJson(v.evidence)===stableJson(proofs[i])
      &&Date.parse(v.at)>=Date.parse(i?h[i-1].at:a.started_at)&&Date.parse(v.at)<=Date.parse(a.ended_at))
    &&Date.parse(h[0].at)===Date.parse(d.created_at)&&h[4].at===d.updated_at&&stableJson(JSON.parse(d.evidence_json))===stableJson(proofs[4]),
    'succeeded handoff terminal dispatch');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence').all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash&&dated(c.created_at),'succeeded handoff checkpoint');return {...c,state:JSON.parse(c.state_json)};
  });
  const starts=cps.filter(c=>c.state.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED'),c=starts[0],s=c?.state;
  const ops=db.prepare('SELECT * FROM mission_operations WHERE mission_id=? AND attempt_id=?').all(row.missionId,first.id);
  need(starts.length===(unstartedAttemptId?2:1)&&(!unstartedAttemptId||starts[1].attempt_id===unstartedAttemptId)
    &&c.attempt_id===a.id&&c.step_id===row.stepId&&c.event_type==='MODEL_CONTINUATION'
    &&s.previousAttemptId===first.id&&s.turnOrdinal===2&&s.handoffOrdinal===1&&s.triggerKind==='COMPLETED_OPERATION_RECONCILIATION'
    &&s.continuationMode==='NORMAL_CONTINUATION_TURN'&&s.noProgressHandoffStreak===0&&s.progressReset===true
    &&stableJson(s.operationIds)===stableJson(row.barrier.operationIds)&&Array.isArray(s.operationOutputHashes)
    &&s.operationOutputHashes.length===s.operationIds.length&&s.operationIds.every((id,i)=>ops.some(o=>o.id===id&&o.output_hash===s.operationOutputHashes[i]))
    &&Date.parse(c.created_at)>=Date.parse(a.started_at)&&Date.parse(c.created_at)<=Date.parse(h[0].at),
    'succeeded handoff start binding');
  a.candidateFinalHash=finalHash;
  row.succeededHandoffDispatch={attemptId:a.id,dispatchState:d.state,dispatchTransport:d.transport,dispatchVersion:d.version,
    dispatchHistory:d.transition_history_json,dispatchEvidence:d.evidence_json,dispatchCreatedAt:d.created_at,dispatchUpdatedAt:d.updated_at};
}

function inspectCompletedRepairHistory(db, row, ordinary = false) {
  need(row.dispatchState === "SETTLED" && dated(row.missionEndedAt), "completed repair dispatch/terminal");
  const attempts=db.prepare("SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no").all(row.missionId);
  const shape=attempts.map(a=>a.component).join();
  const handoff=shape==='codex,codex-agent-loop-handoff,mission-verifier';
  need(handoff||(ordinary?shape==='codex,mission-verifier':/^codex(?:,verify-gap-repair){1,3},mission-verifier$/.test(shape)),
    "unsupported completed repair chain: "+row.missionId+':'+shape);
  const turns=new Set();
  for(const [i,a] of attempts.entries()) {
    need(a.step_id === row.stepId && a.codex_thread_id === row.threadId && a.attempt_no === i+1
      && a.recovery_from_attempt_id === (i?attempts[i-1].id:null)
      && (i!==0 || a.id === row.attemptId && a.codex_turn_id === row.turnId)
      && typeof a.codex_turn_id === "string" && a.codex_turn_id.length>0 && !turns.has(a.codex_turn_id)
      && a.status === "SUCCEEDED" && a.failure_class === null && a.failure_code === null && a.failure_summary === null
      && (!ordinary || a.request_id?.startsWith("app-server-approval:"))
      && [a.started_at,a.ended_at].every(dated) && Date.parse(a.started_at)<=Date.parse(a.ended_at)
      && (!i || Date.parse(attempts[i-1].ended_at)<=Date.parse(a.started_at))
      && Date.parse(a.ended_at)<=Date.parse(row.missionEndedAt), "completed repair attempt binding/order");
    turns.add(a.codex_turn_id);a.terminalError=null;
  }
  const cps=db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence").all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash && dated(c.created_at), "completed repair checkpoint integrity");
    return {...c,state:JSON.parse(c.state_json)};
  });
  if(handoff)inspectSucceededHandoff(db,row,attempts);
  const terminal=cps.filter(c=>c.event_type === "MISSION_STATE_CHANGE" && c.state.to === "COMPLETED");
  // transitionMission samples completed_at before mutateWithCheckpoint samples
  // the checkpoint's time. The two clocks need ordered durable evidence, not
  // byte equality (an observed real history differs by 1 ms).
  const missionUpdatedAt=db.prepare('SELECT updated_at FROM missions WHERE id=?').get(row.missionId).updated_at;
  need(terminal.length===1 && terminal[0].state.from === "VERIFYING"
    && dated(missionUpdatedAt) && Date.parse(terminal[0].created_at)>=Date.parse(row.missionEndedAt)
    && Date.parse(terminal[0].created_at)<=Date.parse(missionUpdatedAt), "completed repair terminal checkpoint");
  // recordVerificationComplete persists one summary AFTER the terminal state.
  // It cannot authorize continuation: bind its hashes and exact retained effects.
  const tail=cps.slice(cps.indexOf(terminal[0])+1);
  need(tail.length<=1, "completed repair post-terminal coverage");
  for(const c of tail) {
    const {checkpointSha256,...summary}=c.state;
    const ops=db.prepare("SELECT * FROM mission_operations WHERE mission_id=? ORDER BY rowid").all(row.missionId);
    const keys=ops.filter(o=>["COMPLETED","FAILED","CANCELLED","UNKNOWN"].includes(o.status)).map(o=>o.operation_key);
    const last=ops.filter(o=>o.status === "COMPLETED" && !["update_plan","tool_search"].includes(o.tool_name) && o.output_json!=="null").at(-1);
    need(c.event_type === "MODEL_CONTINUATION" && c.operation_id === null && c.attempt_id === null
      && Date.parse(c.created_at)>=Date.parse(terminal[0].created_at) && hash(JSON.stringify(summary))===checkpointSha256
      && summary.schemaVersion===1 && summary.missionEvent === "MISSION_STAGE_CHECKPOINT_RECORDED"
      && summary.source === "MISSION_COMPLETION_GATE" && summary.sourceOperationId===null
      && summary.missionGoal===db.prepare("SELECT goal FROM missions WHERE id=?").get(row.missionId).goal
      && summary.currentPhase === "VERIFICATION_COMPLETE" && summary.nextAction === "MISSION_COMPLETE"
      && summary.codexThreadId===row.threadId && summary.terminalOperationKeyCount===keys.length
      && summary.terminalOperationKeysSha256===hash(JSON.stringify(keys))
      && stableJson(summary.terminalOperationKeys)===stableJson(keys.slice(-256))
      && summary.lastSuccessfulToolOperationId===(last?.id??null)
      && summary.lastSuccessfulToolOutputHash===(last?.output_hash??null)
      && stableJson(summary.lastSuccessfulToolOutput)===stableJson(last?JSON.parse(last.output_json):null),
    "completed repair post-terminal summary binding");
  }
  const repair=cps.filter(c=>c.state.missionEvent === "VERIFY_GAP_REPAIR_STARTED");
  need(repair.length===(ordinary||handoff?0:attempts.length-2)&&repair.every((c,i)=>
    c.event_type==='MODEL_CONTINUATION'&&c.attempt_id===attempts[i+1].id
    &&c.state.envelope?.missionId===row.missionId&&c.state.envelope.attemptId===attempts[i+1].id
    &&c.state.envelope.repairAttempt===i+1&&Date.parse(c.created_at)>=Date.parse(attempts[i+1].started_at)
    &&Date.parse(c.created_at)<=Date.parse(attempts[i+1].ended_at)), "completed repair continuation checkpoint");
  const verdicts=db.prepare("SELECT * FROM mission_verification_results WHERE mission_id=? ORDER BY created_at,id").all(row.missionId);
  need(verdicts.length===(handoff?1:attempts.length-1), "completed repair verdict coverage");
  for(const [i,v] of verdicts.entries()) {
    const d=JSON.parse(v.criteria_json),last=i===verdicts.length-1,status=last?"PASS":"FAIL_RECOVERABLE";
    need(v.step_id===row.stepId && v.status===status && d.verificationId===v.id && d.missionId===row.missionId
      && d.status===status && d.checkedAt===v.created_at && d.repairAttempt===i && dated(v.created_at)
      && Date.parse(v.created_at)>=Date.parse((last?attempts.at(-1):attempts[i]).ended_at)
      && Date.parse(v.created_at)<=Date.parse(last?row.missionEndedAt:attempts[i+1].started_at), "completed repair verdict binding");
    const matches=cps.filter(c=>c.event_type === "VERIFY_RESULT" && c.state.verificationId===v.id);
    need(matches.length===1 && matches[0].created_at===v.created_at && matches[0].state.status===status
      && matches[0].state.repairAttempt===i && matches[0].state.missionEvent === "MISSION_VERIFICATION_RESULT", "completed repair verdict checkpoint");
  }
  const prevented=cps.filter(c=>c.state.missionEvent==='MISSION_FALSE_SUCCESS_PREVENTED');
  need(prevented.length<=repair.length&&prevented.every(c=>c.event_type==='VERIFY_RESULT'&&c.state.published===false
    &&c.state.mismatchType==='MISSING_VERIFICATION_COMMAND'&&c.state.mismatchCount===1
    &&stableJson(c.state.failedVerificationCommands)==='[]'
    &&verdicts.some(v=>v.status==='FAIL_RECOVERABLE'&&JSON.parse(v.criteria_json).candidateFinalHash===c.state.candidateFinalHash
      &&Date.parse(c.created_at)<=Date.parse(v.created_at))
    &&cps.some(f=>f.state.missionEvent==='MODEL_FINAL_CANDIDATE'&&f.state.hash===c.state.candidateFinalHash
      &&typeof f.state.text==='string'&&hash(f.state.text)===f.state.hash&&Date.parse(f.created_at)<=Date.parse(c.created_at))),
    'completed repair retained false-success check');
  const extras=cps.filter(c=>c.event_type === "VERIFY_RESULT" && !['MISSION_VERIFICATION_RESULT','MISSION_FALSE_SUCCESS_PREVENTED'].includes(c.state.missionEvent));
  need(cps.filter(c=>c.event_type === "VERIFY_RESULT").length===verdicts.length+extras.length+prevented.length && extras.length<=1
    && extras.every(c=>c.state.missionEvent === "MISSION_MODEL_ROUTE_OUTCOME" && c.state.finalCorrect===true
      && c.state.published===true && Date.parse(c.created_at)>=Date.parse(attempts.at(-1).ended_at)
      && Date.parse(c.created_at)<=Date.parse(row.missionEndedAt)), "unbound completed repair verdict");
  if(ordinary&&!handoff) {
    const candidates=cps.filter(c=>c.state.missionEvent==='MODEL_FINAL_CANDIDATE'),c=candidates[0];
    const finalHash=JSON.parse(verdicts[0].criteria_json).candidateFinalHash;
    need(candidates.length===1 && c.event_type==='MODEL_CONTINUATION' && c.operation_id===null
      && c.attempt_id===attempts[0].id && c.step_id===row.stepId && typeof c.state.text==='string'
      && hash(c.state.text)===finalHash && c.state.hash===finalHash
      && Date.parse(c.created_at)>=Date.parse(attempts[0].ended_at)
      && Date.parse(c.created_at)<=Date.parse(attempts[1].started_at), 'ordinary completion candidate binding');
    const h=JSON.parse(row.dispatchHistory),states=[null,'PREPARED','DISPATCHING','ACKNOWLEDGED','TERMINAL','SETTLED'];
    const proofs=[null,{sendAuthorized:true,transport:'exec_json',workflowRunId:row.missionId,physicalSendBoundary:true},
      {threadStarted:true,observedThreadId:row.threadId},{exitCode:0,streamDrained:true,finalMessageSha256:finalHash},
      {sqliteCommitted:true,streamDrained:true}];
    need(row.dispatchTransport==='exec_json' && row.dispatchVersion===6 && Array.isArray(h) && h.length===5
      && h.every((v,i)=>v.from===states[i] && v.to===states[i+1] && dated(v.at)
        && stableJson(v.evidence)===stableJson(proofs[i]) && (!i||Date.parse(h[i-1].at)<=Date.parse(v.at)))
      && h[0].at===row.dispatchCreatedAt && h[4].at===row.dispatchUpdatedAt
      && stableJson(JSON.parse(row.dispatchEvidence))===stableJson(proofs[4])
      && Date.parse(h[2].at)>=Date.parse(attempts[0].started_at)
      && Date.parse(h[4].at)<=Date.parse(attempts[0].ended_at), 'ordinary completion dispatch binding');
    attempts[0].candidateFinalHash=finalHash;
    row.ordinaryCompletedTurns=attempts;
  } else row.completedTurns=attempts;
  return {continuations:attempts.length-1,verdicts:verdicts.length,extraDispatches:handoff?1:0};
}

// MIT old-program completion.ts:finishModel/finish and post-tool-recovery.ts:
// verificationWaitingUser finish the verifier Attempt successfully even when
// its verdict asks for input. Recognize that tool-free inactive history, not a
// failed repair and never a completed Mission. The original ledger stays intact.
function inspectWaitingVerifierHistory(db,row) {
  const mission=db.prepare('SELECT * FROM missions WHERE id=?').get(row.missionId);
  const step=db.prepare('SELECT * FROM mission_steps WHERE id=?').get(row.stepId);
  const attempts=db.prepare('SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no').all(row.missionId);
  need(row.missionStatus==='WAITING_USER' && row.stepStatus==='WAITING_USER' && row.attemptStatus==='SUCCEEDED'
    && row.missionEndedAt===null && row.dispatchState==='SETTLED' && !row.barrier
    && attempts.map(a=>a.component).join()==='codex,mission-verifier'
    && mission.current_step_id===row.stepId && step.current_attempt_id===attempts[1].id && step.completed_at===null,
    'waiting verifier state/chain');
  for(const table of ['mission_operations','approval_requests'])need(db.prepare(`SELECT count(*) n FROM ${table} WHERE mission_id=?`).get(row.missionId).n===0,
    'waiting verifier unexpected operation/approval');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence').all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash && dated(c.created_at),'waiting verifier checkpoint integrity');return {...c,state:JSON.parse(c.state_json)};
  });
  const waits=cps.filter(c=>c.event_type==='MISSION_STATE_CHANGE' && c.state.to==='WAITING_USER'),wait=waits[0];
  need(waits.length===1 && wait===cps.at(-1) && wait.state.from==='VERIFYING'
    && wait.step_id===null && wait.attempt_id===null && wait.operation_id===null
    && wait.sequence===mission.last_checkpoint_seq && wait.fencing_token===mission.fencing_token
    && dated(mission.updated_at) && wait.created_at===mission.updated_at, 'waiting verifier inactive checkpoint');
  for(const [i,a]of attempts.entries()) {
    need(a.step_id===row.stepId && a.codex_thread_id===row.threadId && a.attempt_no===i+1
      && a.recovery_from_attempt_id===(i?attempts[0].id:null)
      && (i || a.id===row.attemptId && a.codex_turn_id===row.turnId)
      && typeof a.codex_turn_id==='string' && a.codex_turn_id.length>0 && (!i || a.codex_turn_id!==row.turnId)
      && a.status==='SUCCEEDED' && [a.failure_class,a.failure_code,a.failure_summary].every(v=>v===null)
      && a.request_id?.startsWith('app-server-approval:') && [a.started_at,a.ended_at].every(dated)
      && Date.parse(a.started_at)<=Date.parse(a.ended_at) && Date.parse(a.ended_at)<=Date.parse(wait.created_at)
      && (!i || Date.parse(attempts[0].ended_at)<=Date.parse(a.started_at)), 'waiting verifier attempt binding');
    a.terminalError=null;
  }
  const verifier=attempts[1],starts=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_VERIFIER_TURN_STARTED');
  const ends=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED');
  need(starts.length===1 && ends.length===1 && starts[0].sequence<ends[0].sequence
    && [...starts,...ends].every(c=>c.event_type==='MODEL_REQUEST_CREATED' && c.attempt_id===verifier.id
      && c.step_id===row.stepId && c.operation_id===null && c.state.protocolAttempt===1
      && Date.parse(c.created_at)>=Date.parse(verifier.started_at) && Date.parse(c.created_at)<=Date.parse(verifier.ended_at))
    && starts[0].state.codexThreadId===row.threadId && starts[0].state.codexTurnId===verifier.codex_turn_id
    && ends[0].state.exitCode===0 && ends[0].state.cancelled===false && ends[0].state.executionClosed===true,
    'waiting verifier closed turn receipts');
  const verdicts=db.prepare('SELECT * FROM mission_verification_results WHERE mission_id=?').all(row.missionId);
  need(verdicts.length===1,'waiting verifier verdict coverage');const v=verdicts[0],d=JSON.parse(v.criteria_json);
  need(v.step_id===row.stepId && v.status==='WAITING_USER' && d.status===v.status && d.verificationId===v.id
    && d.missionId===row.missionId && d.checkedAt===v.created_at && dated(v.created_at) && d.repairAttempt===0
    && d.recommendedNextAction==='ASK_USER' && /^[a-f0-9]{64}$/.test(d.candidateFinalHash)
    && /^[A-Za-z0-9_.-]{1,120}$/.test(d.reasonCode) && Array.isArray(d.gaps) && d.gaps.length>0 && d.gaps.length<=64
    && d.gaps.every(g=>typeof g.gapId==='string' && typeof g.actual==='string' && g.actual.trim()===g.actual && g.actual.length>0)
    && stableJson(d.evidence)===stableJson(JSON.parse(v.evidence_json))
    && Date.parse(v.created_at)>=Date.parse(verifier.ended_at) && Date.parse(v.created_at)<=Date.parse(wait.created_at),
    'waiting verifier verdict binding');
  const vcs=cps.filter(c=>c.event_type==='VERIFY_RESULT'),route=vcs.find(c=>c.state.missionEvent==='MISSION_MODEL_ROUTE_OUTCOME');
  const decision=vcs.find(c=>c.state.missionEvent==='MISSION_VERIFICATION_RESULT');
  need(vcs.length===2 && route && decision && route.sequence<decision.sequence && decision.sequence<wait.sequence
    && vcs.every(c=>c.step_id===row.stepId && c.attempt_id===null && c.operation_id===null)
    && route.state.finalCorrect===false && route.state.published===false && route.state.reasonCode===d.reasonCode
    && Date.parse(route.created_at)>=Date.parse(v.created_at) && Date.parse(route.created_at)<=Date.parse(wait.created_at)
    && decision.created_at===v.created_at && stableJson(decision.state)===stableJson({missionEvent:'MISSION_VERIFICATION_RESULT',
      verificationId:v.id,status:v.status,reasonCode:d.reasonCode,gapIds:d.gaps.map(g=>g.gapId),repairAttempt:0}),
    'waiting verifier unpublished verdict checkpoints');
  const candidates=cps.filter(c=>c.state.missionEvent==='MODEL_FINAL_CANDIDATE'),candidate=candidates[0];
  need(candidates.length===1 && candidate.event_type==='MODEL_CONTINUATION' && candidate.step_id===row.stepId
    && candidate.attempt_id===row.attemptId && candidate.operation_id===null && typeof candidate.state.text==='string'
    && hash(candidate.state.text)===d.candidateFinalHash && candidate.state.hash===d.candidateFinalHash
    && Date.parse(candidate.created_at)>=Date.parse(attempts[0].ended_at)
    && Date.parse(candidate.created_at)<=Date.parse(verifier.started_at), 'waiting verifier candidate binding');
  const h=JSON.parse(row.dispatchHistory),states=[null,'PREPARED','DISPATCHING','ACKNOWLEDGED','TERMINAL','SETTLED'];
  const proofs=[null,{sendAuthorized:true,transport:row.dispatchTransport,workflowRunId:row.missionId,physicalSendBoundary:true},
    {threadStarted:true,observedThreadId:row.threadId},{exitCode:0,streamDrained:true,finalMessageSha256:d.candidateFinalHash},
    {sqliteCommitted:true,streamDrained:true}];
  need((row.dispatchTransport==='exec_resume' && row.dispatchVersion===5 || row.dispatchTransport==='exec_json' && row.dispatchVersion===6)
    && Array.isArray(h) && h.length===5 && h.every((v,i)=>v.from===states[i] && v.to===states[i+1] && dated(v.at)
      && stableJson(v.evidence)===stableJson(proofs[i]) && Date.parse(v.at)>=Date.parse(i?h[i-1].at:attempts[0].started_at)
      && Date.parse(v.at)<=Date.parse(attempts[0].ended_at)) && h[0].at===row.dispatchCreatedAt && h[4].at===row.dispatchUpdatedAt
    && stableJson(JSON.parse(row.dispatchEvidence))===stableJson(proofs[4]), 'waiting verifier settled dispatch');
  row.waitingTurns=attempts;row.initialFinalHash=d.candidateFinalHash;
  row.waitingVerification={reasonCode:d.reasonCode,gaps:d.gaps.map(g=>g.actual),closedAt:ends[0].created_at};
  return {continuations:1,verdicts:1};
}

// The existing gap-repair coordinator can end a later attempt while the first
// dispatch succeeded. Inspect the entire bounded chain, not a synthetic failed
// first attempt. WAITING_USER stays inactive; this grants no task continuation,
// authentication or stable-completion barrier and changes no durable evidence.
function inspectWaitingRepairHistory(db,row) {
  need(row.missionStatus === "WAITING_USER" && row.stepStatus === "WAITING_USER"
    && row.attemptStatus === "SUCCEEDED" && row.missionEndedAt === null
    && row.dispatchState === "SETTLED", "waiting repair state");
  const attempts=db.prepare("SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no").all(row.missionId);
  need(attempts.length>=2 && attempts.length<=3 && attempts[0].id===row.attemptId
    && attempts.map(a=>a.component).join() === ["codex",...attempts.slice(1).map(()=>"verify-gap-repair")].join(),
  "waiting repair bounded chain");
  const last=attempts.at(-1),seen=new Set();
  for(const [i,a] of attempts.entries()) {
    need(a.step_id===row.stepId && a.codex_thread_id===row.threadId && a.attempt_no===i+1
      && a.recovery_from_attempt_id===(i?attempts[i-1].id:null)
      && typeof a.codex_turn_id === "string" && a.codex_turn_id.length>0 && !seen.has(a.codex_turn_id)
      && [a.started_at,a.ended_at].every(dated) && Date.parse(a.started_at)<=Date.parse(a.ended_at)
      && (!i || Date.parse(a.started_at)>=Date.parse(attempts[i-1].ended_at)), "waiting repair attempt binding");
    seen.add(a.codex_turn_id);a.terminalError=null;
    if(a!==last)need(a.status === "SUCCEEDED" && [a.failure_class,a.failure_code,a.failure_summary].every(v=>v===null),
      "waiting repair successful prefix");
  }
  const prefix="App Server turn did not complete safely (failed): ";
  // The adapter may fail result ingress, then interrupt Codex. Fixed 0.146.1
  // handle_turn_interrupted reports Interrupted with no error/final message;
  // its terminal is not task_complete and never proves individual tool success.
  // Bind the retained adapter end and exact error report separately. The tool
  // ledger/result/CLI gates below remain mandatory, including for PREPARED.
  const interrupted=last.failure_class === "CODEX_CHILD_CRASH" && last.failure_code === "codex_child_crash"
    && last.failure_summary?.split("\n")[0] === "App Server side-effect operation requires an exact Approval";
  need(last.status === "FAILED_RECOVERABLE" && (interrupted || last.failure_class === "TRANSPORT_DISCONNECT"
    && last.failure_code === "transport_disconnect" && last.failure_summary?.startsWith(prefix)), "waiting repair legacy failure");
  if(!interrupted) {
  const error=JSON.parse(last.failure_summary.slice(prefix.length));
  const authPrefix="stream disconnected before completion: ChatGPT authentication is required: ";
  need(Object.keys(error).sort().join() === "additionalDetails,codexErrorInfo,message"
    && error.codexErrorInfo === "other" && error.additionalDetails === null
    && typeof error.message === "string" && error.message.startsWith(authPrefix)
    && error.message.length>authPrefix.length, "waiting repair explicit authentication error");
  last.terminalError={message:error.message,codex_error_info:error.codexErrorInfo};
  }
  const cps=db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence").all(row.missionId)
    .map(c=>{need(hash(c.state_json)===c.state_hash && dated(c.created_at),"waiting repair checkpoint bytes");return {...c,state:JSON.parse(c.state_json)};});
  if(interrupted) {
    const reports=cps.filter(c=>c.state.missionEvent === "ERROR_REPORT_GENERATED" && c.attempt_id===last.id);
    need(reports.length===1 && last.request_id?.startsWith("app-server-approval:"), "waiting interrupted repair report coverage");
    const c=reports[0],report=c.state.ERROR_REPORT;
    const ends=cps.filter(c=>c.state.missionEvent === "MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED"
      && c.state.runId===report?.task_id);
    need(ends.length===1,"waiting interrupted repair execution coverage");
    const e=ends[0],execution=e.state;
    need(c.event_type === "MISSION_STATE_CHANGE" && c.step_id===row.stepId && c.operation_id===null
      && report?.mission_id===row.missionId && report.timestamp===c.created_at
      && report.provider === "browser_chatgpt" && report.component === "mission-runtime"
      && report.error_type === "UNKNOWN_ERROR" && report.error_message===last.failure_summary
      && report.last_state === "RUNNING" && report.retry_count===0
      && stableJson(c.state.policy)===stableJson({action:"WAITING_USER",maxRetries:0,saveCheckpoint:true})
      && e.event_type === "MODEL_REQUEST_CREATED" && e.step_id===row.stepId && e.attempt_id===null && e.operation_id===null
      && typeof execution.runId === "string" && execution.runId.length>0
      && typeof execution.selectedModel === "string" && execution.selectedModel.length>0 && execution.selectedModel===report.model
      && execution.exitCode===1 && execution.cancelled===false
      && Number.isSafeInteger(execution.latencyMs) && execution.latencyMs>=0
      && e.sequence<c.sequence && Date.parse(e.created_at)>=Date.parse(last.started_at)
      && Date.parse(c.created_at)>=Date.parse(e.created_at) && Date.parse(c.created_at)<=Date.parse(last.ended_at),
    "waiting interrupted repair adapter/report binding");
    last.terminalInterruptedAt=e.created_at;
  }
  const waits=cps.filter(c=>c.event_type === "MISSION_STATE_CHANGE" && c.state.to === "WAITING_USER");
  const blocks=cps.filter(c=>c.state.missionEvent === "DURABLE_WORK_TURN_RECOVERY_BLOCKED");
  need(waits.length===1 && waits[0].state.from === "RUNNING" && Date.parse(waits[0].created_at)>=Date.parse(last.ended_at)
    && blocks.length===1 && blocks[0]===cps.at(-1) && blocks[0].event_type === "MODEL_CONTINUATION"
    && blocks[0].attempt_id===last.id && blocks[0].step_id===row.stepId && blocks[0].sequence>waits[0].sequence
    && Date.parse(blocks[0].created_at)>=Date.parse(waits[0].created_at)
    && stableJson(blocks[0].state)===stableJson({missionEvent:"DURABLE_WORK_TURN_RECOVERY_BLOCKED",
      reason:"ROUND_ONE_STABLE_BARRIER_UNAVAILABLE:Round 2 requires a committed stable completion barrier",
      blindReplayAllowed:false,userDecisionRequired:true}), "waiting repair retained recovery block");
  need(cps.every((c,i)=>!i || Date.parse(c.created_at)>=Date.parse(cps[i-1].created_at)), "waiting repair checkpoint order");
  const verdicts=db.prepare("SELECT * FROM mission_verification_results WHERE mission_id=? ORDER BY created_at,id").all(row.missionId);
  const vcps=cps.filter(c=>c.state.missionEvent === "MISSION_VERIFICATION_RESULT"),repairs=cps.filter(c=>c.state.missionEvent === "VERIFY_GAP_REPAIR_STARTED");
  need(verdicts.length===attempts.length-1 && vcps.length===verdicts.length && repairs.length===verdicts.length,
    "waiting repair gap coverage");
  verdicts.forEach((v,i)=>{
    const d=JSON.parse(v.criteria_json),c=vcps[i],r=repairs[i],next=attempts[i+1];
    need(v.step_id===row.stepId && v.status === "FAIL_RECOVERABLE" && dated(v.created_at)
      && d.verificationId===v.id && d.missionId===row.missionId && d.status===v.status && d.checkedAt===v.created_at && d.repairAttempt===i
      && Date.parse(v.created_at)>=Date.parse(attempts[i].ended_at) && Date.parse(v.created_at)<=Date.parse(next.started_at)
      && c.event_type === "VERIFY_RESULT" && c.state.verificationId===v.id && c.state.status===v.status && c.state.repairAttempt===i
      && Date.parse(c.created_at)>=Date.parse(v.created_at) && Date.parse(c.created_at)<=Date.parse(next.started_at)
      && r.event_type === "MODEL_CONTINUATION" && r.attempt_id===next.id && r.step_id===row.stepId
      && r.state.envelope?.missionId===row.missionId && r.state.envelope.attemptId===next.id && r.state.envelope.repairAttempt===i+1
      && r.sequence>c.sequence && Date.parse(r.created_at)>=Date.parse(next.started_at) && Date.parse(r.created_at)<=Date.parse(next.ended_at),
    "waiting repair verdict/continuation binding");
  });
  const h=JSON.parse(row.dispatchHistory),finalHash=h?.[3]?.evidence?.finalMessageSha256;
  const states=[null,"PREPARED","DISPATCHING","ACKNOWLEDGED","TERMINAL","SETTLED"];
  const proofs=[null,{sendAuthorized:true,transport:"exec_json",workflowRunId:row.missionId,physicalSendBoundary:true},
    {threadStarted:true,observedThreadId:row.threadId},{exitCode:0,streamDrained:true,finalMessageSha256:finalHash},
    {sqliteCommitted:true,streamDrained:true}];
  need(row.dispatchTransport === "exec_json" && row.dispatchVersion===6 && /^[a-f0-9]{64}$/.test(finalHash)
    && Array.isArray(h) && h.length===5 && h.every((v,i)=>v.from===states[i] && v.to===states[i+1]
      && dated(v.at) && stableJson(v.evidence)===stableJson(proofs[i])
      && Date.parse(v.at)>=Date.parse(i?h[i-1].at:attempts[0].started_at) && Date.parse(v.at)<=Date.parse(attempts[0].ended_at))
    && h[0].at===row.dispatchCreatedAt && h[4].at===row.dispatchUpdatedAt
    && stableJson(JSON.parse(row.dispatchEvidence))===stableJson(proofs[4]), "waiting repair settled initial dispatch");
  if(interrupted) {
    // Same retained-unknown contract as an interrupted handoff. This scope is
    // reached only after binding the exact adapter/report and durable retry block.
    // Per-operation checkpoints, UI and CLI remain independently mandatory.
    const unresolved=db.prepare("SELECT * FROM mission_operations WHERE mission_id=? AND status NOT IN ('COMPLETED','FAILED','CANCELLED')").all(row.missionId);
    need(unresolved.length<=64 && unresolved.every(o=>o.attempt_id===last.id && o.status==='PREPARED'
      && o.tool_name==='shell_command' && o.version===2 && ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].includes(o.safety_class)
      && o.output_json==='null' && [o.output_hash,o.dispatch_started_at,o.completed_at].every(v=>v===null)),
    'waiting interrupted repair retains unresolved operations');
    if(unresolved.length)row.retainedUnknownAttempt=last.id;
  }
  row.waitingTurns=attempts;row.initialFinalHash=finalHash;
  return {continuations:attempts.length-1,verdicts:verdicts.length};
}

// Reuse this project's MIT StableCompletionBarrierStore authority/snapshot
// format (unchanged in the user's tp00, supported-restore and program-backup
// trees). This only validates retained history. It cannot commit a barrier,
// settle a dispatch, or authorize automatic continuation of an inactive Mission.
function inspectDormantBarriers(db) {
  const authorities=db.prepare('SELECT * FROM round_one_completion_authority').all();
  const snapshots=db.prepare('SELECT * FROM turn_barrier_snapshots').all(), bound=new Map();
  need(authorities.length===snapshots.length,'dormant barrier coverage');
  for(const a of authorities) {
    const yes=['harness_terminal','work_turn_terminal','final_agent_message_durable','items_terminal','operations_terminal',
      'stream_drained','sqlite_committed','checkpoint_committed','outbox_committed'];
    const zero=['unknown_operation_count','pending_approval_count','pending_user_input_count','provider_in_flight_count'];
    need(a.source==='CANONICAL_RUNTIME_AGGREGATE' && yes.every(k=>a[k]===1) && zero.every(k=>a[k]===0)
      && a.deterministic_oracle_status==='PASS' && a.expected_thread_id===a.observed_thread_id
      && [a.id,a.sequence_id,a.round_one_dispatch_attempt_id,a.expected_thread_id,a.acceptance_lineage_id,a.barrier_snapshot_id]
        .every(v=>typeof v==='string' && v.trim().length>0)
      && [a.recorded_at,a.barrier_committed_at].every(dated)
      && Date.parse(a.recorded_at)<=Date.parse(a.barrier_committed_at),'dormant barrier authority');
    // Deliberately JSON.stringify in the writer's order, NOT stableJson.
    const digest=hash(JSON.stringify({id:a.id,sequenceId:a.sequence_id,roundOneDispatchAttemptId:a.round_one_dispatch_attempt_id,
      source:a.source,expectedThreadId:a.expected_thread_id,observedThreadId:a.observed_thread_id,acceptanceLineageId:a.acceptance_lineage_id,
      harnessTerminal:a.harness_terminal,workTurnTerminal:a.work_turn_terminal,finalAgentMessageDurable:a.final_agent_message_durable,
      itemsTerminal:a.items_terminal,operationsTerminal:a.operations_terminal,unknownOperationCount:a.unknown_operation_count,
      pendingApprovalCount:a.pending_approval_count,pendingUserInputCount:a.pending_user_input_count,streamDrained:a.stream_drained,
      providerInFlightCount:a.provider_in_flight_count,sqliteCommitted:a.sqlite_committed,checkpointCommitted:a.checkpoint_committed,
      outboxCommitted:a.outbox_committed,deterministicOracleStatus:a.deterministic_oracle_status,barrierSnapshotId:a.barrier_snapshot_id,
      barrierCommittedAt:a.barrier_committed_at,recordedAt:a.recorded_at}));
    const ss=snapshots.filter(s=>s.sequence_id===a.sequence_id),s=ss[0];
    need(ss.length===1 && s.id===a.barrier_snapshot_id && s.authority_evidence_id===a.id
      && s.committed_at===a.barrier_committed_at && s.evidence_digest===digest
      && ['round_one_dispatch_attempt_id','expected_thread_id','observed_thread_id','acceptance_lineage_id',
        ...yes,...zero,'deterministic_oracle_status'].every(k=>s[k]===a[k]),'dormant barrier snapshot/digest');
    const q=db.prepare('SELECT * FROM work_turn_sequences WHERE id=?').get(a.sequence_id);
    const m=q && db.prepare('SELECT * FROM missions WHERE id=?').get(q.workflow_run_id);
    const w=db.prepare('SELECT * FROM sequenced_work_turns WHERE sequence_id=? AND ordinal=1').get(a.sequence_id);
    const d=db.prepare('SELECT * FROM dispatch_attempts WHERE id=?').get(a.round_one_dispatch_attempt_id);
    need(q && m && !bound.has(m.id) && ['WAITING_USER','COMPLETED','CANCELLED','FAILED_TERMINAL'].includes(m.status)
      && typeof q.external_human_submit_id==='string' && q.external_human_submit_id.trim().length>0
      && q.thread_id===a.expected_thread_id && q.acceptance_lineage_id===a.acceptance_lineage_id
      && w?.origin==='EXTERNAL_HUMAN' && w.dispatch_attempt_id===a.round_one_dispatch_attempt_id
      && d?.work_turn_ordinal===1 && d.state==='SETTLED' && d.thread_id===q.thread_id
      && d.acceptance_lineage_id===q.acceptance_lineage_id,'dormant barrier identity/inactive Mission');
    const attempts=db.prepare("SELECT * FROM mission_attempts WHERE mission_id=? AND component='codex'").all(m.id),first=attempts[0];
    need(attempts.length===1 && first.status==='SUCCEEDED' && first.attempt_no===1 && first.recovery_from_attempt_id===null
      && first.codex_thread_id===q.thread_id && typeof first.codex_turn_id==='string' && first.codex_turn_id.length>0
      && [first.failure_class,first.failure_code,first.failure_summary].every(v=>v===null)
      && [first.started_at,first.ended_at].every(dated),'dormant barrier initial attempt');
    const h=JSON.parse(d.transition_history_json),finalHash=h?.[3]?.evidence?.finalMessageSha256;
    const states=[null,'PREPARED','DISPATCHING','ACKNOWLEDGED','TERMINAL','SETTLED'];
    // Existing MIT DurableWorkTurnCoordinator.beginExternal(knownThreadId)
    // uses exec_resume for ordinal 1; bindAndAcknowledge skips the extra
    // provisional-thread binding increment. Keep each transport's exact
    // version and send evidence, plus every independent barrier/CLI check.
    const resumed=d.transport==='exec_resume';
    const proofs=[null,{sendAuthorized:true,transport:d.transport,workflowRunId:m.id,physicalSendBoundary:true},
      {threadStarted:true,observedThreadId:q.thread_id},{exitCode:0,streamDrained:true,finalMessageSha256:finalHash},
      {sqliteCommitted:true,streamDrained:true}];
    need((resumed || d.transport==='exec_json') && d.version===(resumed?5:6) && /^[a-f0-9]{64}$/.test(finalHash)
      && Array.isArray(h) && h.length===5 && h.every((v,i)=>v.from===states[i] && v.to===states[i+1] && dated(v.at)
        && stableJson(v.evidence)===stableJson(proofs[i]) && Date.parse(v.at)>=Date.parse(i?h[i-1].at:first.started_at)
        && Date.parse(v.at)<=Date.parse(first.ended_at)) && h[0].at===d.created_at && h[4].at===d.updated_at
      && stableJson(JSON.parse(d.evidence_json))===stableJson(proofs[4])
      && Date.parse(d.updated_at)<=Date.parse(a.recorded_at) && Date.parse(a.barrier_committed_at)<=Date.parse(first.ended_at),
    'dormant barrier settled dispatch');
    const cps=db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id=? AND event_type='MODEL_CONTINUATION'").all(m.id)
      .filter(c=>JSON.parse(c.state_json)?.missionEvent==='WORK_TURN_FINAL_DURABLE');
    need(cps.length===1,'dormant barrier final checkpoint coverage');
    const c=cps[0],state=JSON.parse(c.state_json),ids=state.operationIds;
    need(c.step_id===first.step_id && c.attempt_id===null && c.operation_id===null && hash(c.state_json)===c.state_hash
      && dated(c.created_at) && Date.parse(c.created_at)>=Date.parse(d.updated_at) && Date.parse(c.created_at)<=Date.parse(a.recorded_at)
      && Array.isArray(ids) && ids.length>0 && ids.length<=64 && new Set(ids).size===ids.length
      && ids.every(v=>typeof v==='string' && v.trim().length>0)
      && stableJson(state)===stableJson({schemaVersion:1,missionEvent:'WORK_TURN_FINAL_DURABLE',sequenceId:q.id,
        dispatchAttemptId:d.id,ordinal:1,finalMessageSha256:finalHash,operationIds:ids}),'dormant barrier final checkpoint');
    const ops=db.prepare('SELECT * FROM mission_operations WHERE mission_id=? AND attempt_id=?').all(m.id,first.id);
    need(ids.every(id=>ops.some(o=>o.id===id)) && ops.every(o=>{
      let ended=o.completed_at;
      if(o.status==='FAILED' && o.completed_at===null && o.dispatch_started_at===null
        && o.version===3 && o.tool_name==='shell_command' && o.safety_class==='READ_ONLY') {
        // Match the native writer's failed-result commit, not an invented
        // completed_at. Full checkpoint/UI/CLI validation remains mandatory in
        // inspectSettledTools and inspectTerminalRollout before recovery returns.
        const commits=db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? AND event_type='MISSION_STATE_CHANGE'").all(o.id)
          .filter(cp=>JSON.parse(cp.state_json)?.missionEvent==='NATIVE_COMMAND_RESULT_COMMITTED');
        const commit=commits[0];
        need(commits.length===1 && commit.mission_id===m.id && commit.step_id===first.step_id && commit.attempt_id===first.id
          && commit.created_at===o.updated_at && dated(commit.created_at) && hash(commit.state_json)===commit.state_hash
          && hash(o.output_json)===o.output_hash
          && stableJson(JSON.parse(commit.state_json))===stableJson({missionEvent:'NATIVE_COMMAND_RESULT_COMMITTED',
            operationId:o.id,status:'FAILED',outputHash:o.output_hash,toolResultCommitted:true,authoritative:true}),
        'dormant barrier failed result commit');
        ended=commit.created_at;
      }
      return o.step_id===first.step_id && ['COMPLETED','FAILED','CANCELLED'].includes(o.status)
        && dated(ended) && Date.parse(ended)<=Date.parse(c.created_at);
    }),'dormant barrier operation coverage');
    const out=db.prepare('SELECT * FROM mission_journal_outbox WHERE checkpoint_id=?').all(c.id),o=out[0];
    need(out.length===1 && o.sequence===c.sequence && o.created_at===c.created_at && dated(o.flushed_at)
      && Date.parse(o.flushed_at)>=Date.parse(o.created_at) && hash(o.payload)===o.payload_hash
      && stableJson(JSON.parse(o.payload))===stableJson({schemaVersion:1,sequence:c.sequence,timestamp:c.created_at,
        missionId:m.id,stepId:c.step_id,attemptId:null,operationId:null,eventType:c.event_type,payloadHash:c.state_hash,
        previousRecordHash:o.previous_record_hash,redactedMetadata:{fencingToken:c.fencing_token}}),'dormant barrier outbox binding');
    bound.set(m.id,{finalHash,terminalAt:h[3].at,operationIds:ids,initialAttemptId:first.id,checkpointAt:c.created_at});
  }
  return bound;
}

// Bind the existing prepareCodexAgentLoopTurn -> beginAutomaticContinuation ->
// fail path (this project's MIT implementation). An ended transport is NOT
// settlement of its tools. In particular PREPARED/UNKNOWN tools still deny
// admission; this reader neither fabricates their results nor resumes them.
function inspectFailedHandoffHistory(db,row) {
  need(row.barrier && row.missionStatus==='WAITING_USER' && row.stepStatus==='WAITING_USER'
    && row.attemptStatus==='SUCCEEDED' && row.missionEndedAt===null && row.dispatchState==='SETTLED',
  'failed handoff inactive state/barrier');
  const attempts=db.prepare('SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no').all(row.missionId);
  if(attempts.map(a=>a.component).join()==='codex,codex-agent-loop-handoff,mission-verifier,verify-gap-repair')
    return inspectPostHandoffRepair(db,row,attempts);
  if(attempts.map(a=>a.component).join()==='codex,codex-agent-loop-handoff,codex-agent-loop-handoff')
    return inspectUnstartedHandoffHistory(db,row,attempts);
  need(attempts.length===2 && attempts.map(a=>a.component).join()==='codex,codex-agent-loop-handoff'
    && attempts[0].id===row.attemptId && attempts[0].codex_turn_id===row.turnId,'failed handoff bounded chain');
  const [first,last]=attempts;
  for(const [i,a] of attempts.entries()) {
    need(a.step_id===row.stepId && a.codex_thread_id===row.threadId && a.attempt_no===i+1
      && a.recovery_from_attempt_id===(i?first.id:null) && a.request_id?.startsWith('app-server-approval:')
      && typeof a.codex_turn_id==='string' && a.codex_turn_id.length>0
      && [a.started_at,a.ended_at].every(dated) && Date.parse(a.started_at)<=Date.parse(a.ended_at)
      && (!i || a.codex_turn_id!==first.codex_turn_id && Date.parse(a.started_at)>=Date.parse(first.ended_at)),
    'failed handoff attempt binding');
  }
  // manager's normalized provider failure can use its explicit code or the
  // failure-diagnostics fallback. Keep exact checkpoint/attempt binding below;
  // neither spelling establishes settlement or permits replay.
  const reason=last.failure_summary;
  const authFailure=reason==='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:chatgpt_authentication_required';
  const providerFailureReasons=['codex_model_provider_failure','model_provider_error','app_server_approval_expired']
    .map(code=>'WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:'+code);
  need(first.status==='SUCCEEDED' && [first.failure_class,first.failure_code,first.failure_summary].every(v=>v===null)
    && last.status==='FAILED_RECOVERABLE' && last.failure_class==='WORKBENCH_PROCESS_LOST'
    && last.failure_code==='durable_work_turn_recovery_blocked' && (authFailure || providerFailureReasons.includes(reason)),
  'failed handoff attempt terminal');
  const m=db.prepare('SELECT * FROM missions WHERE id=?').get(row.missionId);
  const step=db.prepare('SELECT * FROM mission_steps WHERE id=?').get(row.stepId);
  need(m.current_step_id===step.id && step.current_attempt_id===last.id,'failed handoff current attempt');
  const sequences=db.prepare('SELECT * FROM work_turn_sequences WHERE workflow_run_id=?').all(row.missionId),q=sequences[0];
  need(sequences.length===1 && q.thread_id===row.threadId,'failed handoff sequence binding');
  const turns=db.prepare('SELECT * FROM sequenced_work_turns WHERE sequence_id=? ORDER BY ordinal').all(q.id);
  const dispatches=db.prepare('SELECT * FROM dispatch_attempts WHERE acceptance_lineage_id=? ORDER BY work_turn_ordinal').all(q.acceptance_lineage_id);
  need(turns.length===2 && dispatches.length===2 && turns.every((w,i)=>w.ordinal===i+1
    && w.origin===(i?'AUTOMATIC_CONTINUATION':'EXTERNAL_HUMAN') && w.dispatch_attempt_id===dispatches[i].id
    && dispatches[i].work_turn_ordinal===w.ordinal && dispatches[i].thread_id===row.threadId),
  'failed handoff dispatch coverage');
  const d=dispatches[1],h=JSON.parse(d.transition_history_json),error=h?.[3]?.evidence?.reason;
  const states=[null,'PREPARED','DISPATCHING','ACKNOWLEDGED','TERMINAL','SETTLED'];
  const proofs=[null,{sendAuthorized:true,transport:'exec_resume',workflowRunId:row.missionId,physicalSendBoundary:true},
    {threadStarted:true,observedThreadId:row.threadId},{reason:error,failed:true},{failed:true,blindReplayAllowed:false}];
  need(d.dispatch_key===row.missionId+':work-turn:2' && d.transport==='exec_resume' && d.state==='SETTLED'
    && d.version===5 && /^[a-f0-9]{64}$/.test(d.payload_digest) && typeof error==='string' && error.trim().length>0
    && Array.isArray(h) && h.length===5 && h.every((v,i)=>v.from===states[i] && v.to===states[i+1]
      && dated(v.at) && stableJson(v.evidence)===stableJson(proofs[i])
      && Date.parse(v.at)>=Date.parse(i?h[i-1].at:last.started_at) && Date.parse(v.at)<=Date.parse(last.ended_at))
    // SQLite and JS may encode the same millisecond as .59Z and .590Z.
    && Date.parse(h[0].at)===Date.parse(d.created_at) && h[4].at===d.updated_at
    && stableJson(JSON.parse(d.evidence_json))===stableJson(proofs[4])
    && dated(turns[1].created_at) && Date.parse(turns[1].created_at)>=Date.parse(h[1].at)
    && Date.parse(turns[1].created_at)<=Date.parse(h[2].at),'failed handoff settled dispatch');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence').all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash && dated(c.created_at),'failed handoff checkpoint integrity');
    return {...c,state:JSON.parse(c.state_json)};
  });
  need(cps.every((c,i)=>!i || Date.parse(c.created_at)>=Date.parse(cps[i-1].created_at)), 'failed handoff checkpoint order');
  const starts=cps.filter(c=>c.state.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED'),start=starts[0],s=start?.state;
  const operationIds=row.barrier.operationIds;
  const firstOps=db.prepare('SELECT * FROM mission_operations WHERE mission_id=? AND attempt_id=?').all(row.missionId,first.id);
  const hashes=operationIds.map(id=>firstOps.find(o=>o.id===id)?.output_hash);
  const progress=cps.find(c=>c.sequence===s?.lastMeaningfulProgressSequence);
  need(starts.length===1 && start.event_type==='MODEL_CONTINUATION' && start.step_id===row.stepId
    && start.attempt_id===last.id && start.operation_id===null && s.turnOrdinal===2 && s.handoffOrdinal===1
    && s.previousAttemptId===first.id && ['COMPLETED_OPERATION_RECONCILIATION','STRUCTURAL_LIVENESS_YIELD'].includes(s.triggerKind)
    && s.continuationMode==='NORMAL_CONTINUATION_TURN' && s.noProgressHandoffStreak===0 && s.progressReset===true
    && stableJson(s.operationIds)===stableJson(operationIds) && hashes.every(v=>/^[a-f0-9]{64}$/.test(v))
    && stableJson(s.operationOutputHashes)===stableJson(hashes)
    && progress && progress.sequence<start.sequence && progress.created_at===s.lastMeaningfulProgressAt
    && Number.isSafeInteger(s.progressAgeMs) && s.progressAgeMs>=0
    && s.progressAgeMs<=Date.parse(start.created_at)-Date.parse(progress.created_at)
    && Date.parse(start.created_at)>=Date.parse(last.started_at) && Date.parse(start.created_at)<=Date.parse(h[0].at),
  'failed handoff start/checkpoint binding');
  const ends=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED'
    && Date.parse(c.created_at)>=Date.parse(last.started_at));
  const end=ends[0],e=end?.state;
  need(ends.length===1 && end.event_type==='MODEL_REQUEST_CREATED' && end.step_id===row.stepId
    && end.attempt_id===null && end.operation_id===null && typeof e.runId==='string' && e.runId.length>0
    && typeof e.selectedModel==='string' && e.selectedModel.length>0 && e.exitCode===1 && e.cancelled===false
    && Number.isSafeInteger(e.latencyMs) && e.latencyMs>=0 && start.sequence<end.sequence
    && Date.parse(end.created_at)>=Date.parse(h[2].at) && Date.parse(end.created_at)<=Date.parse(h[3].at),
  'failed handoff adapter terminal');
  const waits=cps.filter(c=>c.event_type==='MISSION_STATE_CHANGE' && c.state.to==='WAITING_USER');
  const blocks=cps.filter(c=>c.state.missionEvent==='DURABLE_WORK_TURN_RECOVERY_BLOCKED'),block=blocks[0];
  need(waits.length===1 && waits[0].state.from==='RUNNING' && waits[0].sequence>end.sequence
    && Date.parse(waits[0].created_at)>=Date.parse(last.ended_at) && blocks.length===1 && block===cps.at(-1)
    && block.event_type==='MODEL_CONTINUATION' && block.step_id===row.stepId && block.attempt_id===last.id
    && block.operation_id===null && block.sequence>waits[0].sequence
    && stableJson(block.state)===stableJson({missionEvent:'DURABLE_WORK_TURN_RECOVERY_BLOCKED',reason,
      blindReplayAllowed:false,userDecisionRequired:true}), 'failed handoff retained recovery block');
  need(db.prepare('SELECT count(*) n FROM mission_verification_results WHERE mission_id=?').get(row.missionId).n===0,
    'failed handoff unexpected verification');
  // Keep the unresolved-operation refusal except for the exact dormant shape
  // validated by inspectRetainedUnknownCommand, UI bindings and CLI correlation.
  // A CLI failure/abort is NOT promoted into an Operation result or no-effect proof.
  const unresolved=db.prepare("SELECT * FROM mission_operations WHERE mission_id=? AND status NOT IN ('COMPLETED','FAILED','CANCELLED')").all(row.missionId);
  need(unresolved.length<=64 && unresolved.every(o=>o.attempt_id===last.id && o.status==='PREPARED'
    && o.tool_name==='shell_command' && o.version===2 && ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].includes(o.safety_class)
    && o.output_json==='null' && [o.output_hash,o.dispatch_started_at,o.completed_at].every(v=>v===null)),
  'failed handoff retains unresolved operations');
  if(unresolved.length)row.retainedUnknownAttempt=last.id;
  first.terminalError=null;bindRetainedProviderTerminal(last,error,end.created_at);
  // Match the initial-failure reader: the normalized auth code alone is not
  // evidence. Bind the raw dispatch cause here and the CLI task_complete error
  // below in inspectTerminalRollout; WAITING_USER and unresolved effects remain.
  if(authFailure)need(last.terminalError?.message==='stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out',
    'failed handoff native auth terminal binding');
  // prepareCodexAgentLoopTurn supports both kinds. The original CLI envelope
  // must match this checkpoint; accepting the enum alone is insufficient.
  row.failedHandoffTriggerKind=s.triggerKind;
  row.failedHandoffDispatch={attemptId:last.id,dispatchState:d.state,dispatchTransport:d.transport,dispatchVersion:d.version,
    dispatchHistory:d.transition_history_json,dispatchEvidence:d.evidence_json,dispatchCreatedAt:d.created_at,dispatchUpdatedAt:d.updated_at};
  row.waitingTurns=attempts;row.initialFinalHash=row.barrier.finalHash;
  return {continuations:1,verdicts:0,extraDispatches:1};
}

// Existing MIT prepareCodexAgentLoopTurn records the next Attempt before
// DurableWorkTurnCoordinator.beginAutomaticContinuation checks ordinal === 1.
// Recognize only the observed two-settled-turn prefix plus an unstarted third
// bookkeeping failure. This is not a third WORK Turn or permission to replay.
function inspectUnstartedHandoffHistory(db,row,attempts) {
  const [first,second,last]=attempts,reason='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error';
  need(first.id===row.attemptId && first.codex_turn_id===row.turnId,'unstarted handoff initial identity');
  for(const [i,a]of attempts.entries())need(a.step_id===row.stepId && a.codex_thread_id===row.threadId && a.attempt_no===i+1
    && a.recovery_from_attempt_id===(i?attempts[i-1].id:null)
    && [a.started_at,a.ended_at].every(dated) && Date.parse(a.started_at)<=Date.parse(a.ended_at)
    && (!i||Date.parse(attempts[i-1].ended_at)<=Date.parse(a.started_at)), 'unstarted handoff attempt binding/order');
  need([first,second].every(a=>a.status==='SUCCEEDED' && a.request_id?.startsWith('app-server-approval:')
    && typeof a.codex_turn_id==='string' && a.codex_turn_id.length>0
    && [a.failure_class,a.failure_code,a.failure_summary].every(v=>v===null)) && first.codex_turn_id!==second.codex_turn_id
    && last.status==='FAILED_RECOVERABLE' && last.failure_class==='WORKBENCH_PROCESS_LOST'
    && last.failure_code==='durable_work_turn_recovery_blocked' && last.failure_summary===reason
    && [last.codex_turn_id,last.request_id,last.response_id,last.trace_id,last.browser_turn_id].every(v=>v===null),
    'unstarted handoff terminal identity');
  const m=db.prepare('SELECT * FROM missions WHERE id=?').get(row.missionId),step=db.prepare('SELECT * FROM mission_steps WHERE id=?').get(row.stepId);
  need(m.current_step_id===step.id && step.current_attempt_id===last.id,'unstarted handoff current attempt');
  const ops=db.prepare('SELECT * FROM mission_operations WHERE mission_id=?').all(row.missionId);
  // Transport success does not turn a committed native read error into success.
  // inspectSettledTools still binds every failure to its five checkpoints,
  // nonzero raw result, exact UI/CLI outcome and ended attempt; never replay it.
  need(ops.length>0 && ops.every(o=>[first.id,second.id].includes(o.attempt_id) && hash(o.output_json)===o.output_hash
    && (o.status==='COMPLETED' && dated(o.completed_at)
      || o.status==='FAILED' && o.version===3 && o.tool_name==='shell_command' && o.safety_class==='READ_ONLY'
        && o.completed_at===null && o.dispatch_started_at===null)), 'unstarted handoff operation coverage');
  need(db.prepare('SELECT count(*) n FROM mission_verification_results WHERE mission_id=?').get(row.missionId).n===0,
    'unstarted handoff unexpected verification');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence').all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash && dated(c.created_at),'unstarted handoff checkpoint integrity');return {...c,state:JSON.parse(c.state_json)};
  });
  need(cps.every((c,i)=>!i||Date.parse(c.created_at)>=Date.parse(cps[i-1].created_at)), 'unstarted handoff checkpoint order');
  const starts=cps.filter(c=>c.state.missionEvent==='CODEX_AGENT_LOOP_HANDOFF_STARTED');
  need(starts.length===2,'unstarted handoff start coverage');
  for(const [i,c]of starts.entries()) {
    const s=c.state,a=attempts[i+1],progress=cps.find(p=>p.sequence===s.lastMeaningfulProgressSequence);
    need(c.event_type==='MODEL_CONTINUATION' && c.step_id===row.stepId && c.attempt_id===a.id && c.operation_id===null
      && s.turnOrdinal===i+2 && s.handoffOrdinal===i+1 && s.previousAttemptId===attempts[i].id
      && s.triggerKind==='COMPLETED_OPERATION_RECONCILIATION' && s.continuationMode==='NORMAL_CONTINUATION_TURN'
      && s.noProgressHandoffStreak===i && s.progressReset===(i===0)
      && Array.isArray(s.operationIds) && s.operationIds.length>0 && s.operationIds.length<=64
      && new Set(s.operationIds).size===s.operationIds.length && Array.isArray(s.operationOutputHashes)
      && s.operationOutputHashes.length===s.operationIds.length
      // The old coordinator reconciles an already terminal operation by id;
      // it need not have been produced again in the immediately prior turn.
      && s.operationIds.every((id,j)=>ops.some(o=>o.id===id && o.status==='COMPLETED'
        && o.output_hash===s.operationOutputHashes[j] && attempts.slice(0,i+1).some(previous=>previous.id===o.attempt_id
          && Date.parse(o.completed_at)<=Date.parse(previous.ended_at))))
      && progress && progress.sequence<c.sequence && progress.created_at===s.lastMeaningfulProgressAt
      && Number.isSafeInteger(s.progressAgeMs) && s.progressAgeMs>=0
      && s.progressAgeMs<=Date.parse(c.created_at)-Date.parse(progress.created_at)
      && Date.parse(c.created_at)>=Date.parse(a.started_at) && Date.parse(c.created_at)<=Date.parse(a.ended_at)
      && (!i||s.lastMeaningfulProgressSequence===starts[0].state.lastMeaningfulProgressSequence
        && s.lastMeaningfulProgressAt===starts[0].state.lastMeaningfulProgressAt), 'unstarted handoff start binding');
  }
  // Reuse exact two-dispatch/terminal validation; the additional checkpoint
  // above is not ignored and cannot contribute any dispatch to this prefix.
  inspectSucceededHandoff(db,row,attempts,last.id);
  const histories=[JSON.parse(row.dispatchHistory),JSON.parse(row.succeededHandoffDispatch.dispatchHistory)];
  const ends=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED');
  need(ends.length===2 && new Set(ends.map(c=>c.state.runId)).size===2, 'unstarted handoff execution coverage');
  for(const [i,c]of ends.entries()) {
    const e=c.state,h=histories[i];
    need(c.event_type==='MODEL_REQUEST_CREATED' && c.step_id===row.stepId && c.attempt_id===null && c.operation_id===null
      && typeof e.runId==='string' && e.runId.length>0 && typeof e.selectedModel==='string' && e.selectedModel.length>0
      && e.exitCode===0 && e.cancelled===false && Number.isSafeInteger(e.latencyMs) && e.latencyMs>=0
      && Date.parse(c.created_at)>=Date.parse(h[2].at) && Date.parse(c.created_at)<=Date.parse(h[3].at)
      && c.sequence<starts[i].sequence && (!i||c.sequence>starts[0].sequence), 'unstarted handoff execution terminal');
  }
  const waits=cps.filter(c=>c.event_type==='MISSION_STATE_CHANGE' && c.state.to==='WAITING_USER');
  const blocks=cps.filter(c=>c.state.missionEvent==='DURABLE_WORK_TURN_RECOVERY_BLOCKED'),block=blocks[0];
  const allocated=cps.filter(c=>c.attempt_id===last.id && c.event_type==='MODEL_REQUEST_CREATED'),allocation=allocated[0];
  need(allocated.length===1 && allocation.step_id===row.stepId && allocation.operation_id===null
    && stableJson(allocation.state)===stableJson({attemptId:last.id})
    && allocation.created_at===last.started_at && allocation.sequence<starts[1].sequence,
    'unstarted handoff allocation checkpoint');
  need(waits.length===1 && waits[0].state.from==='RUNNING' && waits[0].sequence>starts[1].sequence
    && Date.parse(waits[0].created_at)>=Date.parse(last.ended_at) && blocks.length===1 && block===cps.at(-1)
    && block.event_type==='MODEL_CONTINUATION' && block.step_id===row.stepId && block.attempt_id===last.id && block.operation_id===null
    && block.sequence>waits[0].sequence && stableJson(block.state)===stableJson({missionEvent:'DURABLE_WORK_TURN_RECOVERY_BLOCKED',
      reason,blindReplayAllowed:false,userDecisionRequired:true})
    && cps.filter(c=>c.attempt_id===last.id).every(c=>c===allocation||c===starts[1]||c===block), 'unstarted handoff retained block');
  first.terminalError=null;second.terminalError=null;
  second.retainedHandoff={kind:'COMPLETED_OPERATION_RECONCILIATION',operationIds:starts[1].state.operationIds};
  row.waitingTurns=[first,second];row.initialFinalHash=row.barrier.finalHash;row.unstartedHandoff=last.id;
  // Count the failed bookkeeping Attempt, but not a nonexistent CLI/WORK Turn.
  return {continuations:2,verdicts:0,extraDispatches:1};
}

function bindRetainedProviderTerminal(attempt, reason, at) {
  attempt.terminalError=null;
  attempt.terminalInterruptedAt=at;
  const prefix='App Server turn did not complete safely (failed): ';
  if(!reason.startsWith(prefix))return;
  const e=JSON.parse(reason.slice(prefix.length));
  need(typeof e.message==='string'&&e.message.startsWith('stream disconnected before completion:')
    &&stableJson(e)===stableJson({message:e.message,codexErrorInfo:'other',additionalDetails:null}),
    'retained provider terminal error shape');
  attempt.terminalError={message:e.message,codex_error_info:'other'};
  attempt.providerFailureCompletedAt=at;
}

function inspectPostHandoffRepair(db,row,attempts) {
  const seen=new Set(),last=attempts[3];
  for(const [i,a]of attempts.entries()) {
    need(a.step_id===row.stepId&&a.codex_thread_id===row.threadId&&a.attempt_no===i+1
      &&a.recovery_from_attempt_id===(i?attempts[i-1].id:null)&&a.status===(i===3?'FAILED_RECOVERABLE':'SUCCEEDED')
      &&a.request_id?.startsWith('app-server-approval:')&&typeof a.codex_turn_id==='string'&&a.codex_turn_id.length>0&&!seen.has(a.codex_turn_id)
      &&[a.started_at,a.ended_at].every(dated)&&Date.parse(a.started_at)<=Date.parse(a.ended_at)
      &&(!i||Date.parse(a.started_at)>=Date.parse(attempts[i-1].ended_at)),'post-handoff repair attempt');
    if(i!==3)need([a.failure_class,a.failure_code,a.failure_summary].every(v=>v===null),'post-handoff successful prefix');
    seen.add(a.codex_turn_id);a.terminalError=null;
  }
  inspectSucceededHandoff(db,row,attempts);
  const prefix='App Server turn did not complete safely (failed): ';
  need(last.failure_class==='MODEL_STALL'&&last.failure_code==='model_stall'&&last.failure_summary?.startsWith(prefix),
    'post-handoff repair failure');
  const e=JSON.parse(last.failure_summary.slice(prefix.length));
  need(typeof e.message==='string'&&e.message.startsWith('stream disconnected before completion: ')
    &&stableJson(e)===stableJson({message:e.message,codexErrorInfo:'other',additionalDetails:null}),
    'post-handoff repair terminal error');
  last.terminalError={message:e.message,codex_error_info:'other'};
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence').all(row.missionId).map(c=>({ ...c,state:JSON.parse(c.state_json)}));
  const reports=cps.filter(c=>c.attempt_id===last.id&&c.state.missionEvent==='ERROR_REPORT_GENERATED');
  const waits=cps.filter(c=>c.state.to==='WAITING_USER'),block=cps.at(-1);
  need(reports.length===1&&reports[0].state.ERROR_REPORT?.mission_id===row.missionId
    &&reports[0].state.ERROR_REPORT.error_message===last.failure_summary
    &&Date.parse(reports[0].created_at)>=Date.parse(last.started_at)&&Date.parse(reports[0].created_at)<=Date.parse(last.ended_at)
    &&waits.length===1&&waits[0].state.from==='RUNNING'&&Date.parse(waits[0].created_at)>=Date.parse(last.ended_at)
    &&block.attempt_id===last.id&&block.step_id===row.stepId&&block.sequence>waits[0].sequence
    &&stableJson(block.state)===stableJson({missionEvent:'DURABLE_WORK_TURN_RECOVERY_BLOCKED',reason:'ROUND_TWO_REPLAY_FORBIDDEN:SETTLED',blindReplayAllowed:false,userDecisionRequired:true}),
    'post-handoff repair retained block');
  const vs=db.prepare('SELECT * FROM mission_verification_results WHERE mission_id=?').all(row.missionId),v=vs[0],detail=v&&JSON.parse(v.criteria_json);
  const vcs=cps.filter(c=>c.state.missionEvent==='MISSION_VERIFICATION_RESULT');
  const repairs=cps.filter(c=>c.state.missionEvent==='VERIFY_GAP_REPAIR_STARTED');
  need(vs.length===1&&v.status==='FAIL_RECOVERABLE'&&detail.verificationId===v.id&&detail.missionId===row.missionId
    &&detail.status===v.status&&detail.checkedAt===v.created_at&&detail.repairAttempt===0
    &&Date.parse(v.created_at)>=Date.parse(attempts[2].ended_at)&&Date.parse(v.created_at)<=Date.parse(last.started_at)
    &&vcs.length===1&&vcs[0].state.verificationId===v.id&&vcs[0].state.status===v.status&&vcs[0].created_at===v.created_at
    &&repairs.length===1&&repairs[0].attempt_id===last.id&&repairs[0].state.envelope?.missionId===row.missionId
    &&repairs[0].state.envelope.attemptId===last.id&&repairs[0].state.envelope.repairAttempt===1,
    'post-handoff repair verdict');
  const step=db.prepare('SELECT current_attempt_id FROM mission_steps WHERE id=?').get(row.stepId);
  need(step?.current_attempt_id===last.id,'post-handoff current attempt');
  row.waitingTurns=attempts;row.initialFinalHash=row.barrier.finalHash;row.postHandoffRepair=true;
  return {continuations:3,verdicts:1,extraDispatches:1};
}

// Same existing durable-work-turn.fail -> blockUnsafeAutomaticRecovery path as
// the failed handoff above, before any continuation has started. The writer is
// shared with the user's MIT backup; keep its failure and no-replay evidence.
// The only pending shape recognized below is one exact abandoned Approval with
// a raw CLI tail still awaiting its result. It remains UNKNOWN, never terminal.
function inspectInitialFailedHistory(db,row) {
  const attempts=db.prepare('SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no').all(row.missionId),a=attempts[0];
  // The existing writer now preserves this specific Provider auth cause. It is
  // still a failed, non-replayable turn; bind its raw terminal below as well.
  const authFailure=a?.failure_summary==='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:chatgpt_authentication_required';
  need(!row.barrier && row.missionStatus==='WAITING_USER' && row.stepStatus==='WAITING_USER'
    && row.missionEndedAt===null && row.dispatchState==='SETTLED' && attempts.length===1
    && a.id===row.attemptId && a.step_id===row.stepId && a.attempt_no===1 && a.component==='codex'
    && a.codex_thread_id===row.threadId && a.codex_turn_id===row.turnId && a.recovery_from_attempt_id===null
    && a.status==='FAILED_RECOVERABLE' && a.failure_class==='WORKBENCH_PROCESS_LOST'
    && a.failure_code==='durable_work_turn_recovery_blocked' && a.request_id?.startsWith('app-server-approval:')
    && (authFailure || ['codex_model_provider_failure','model_provider_error','app_server_approval_expired'].some(c=>a.failure_summary==='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:'+c))
    && [a.started_at,a.ended_at].every(dated) && Date.parse(a.started_at)<=Date.parse(a.ended_at),
  'initial failed native attempt binding');
  const m=db.prepare('SELECT * FROM missions WHERE id=?').get(row.missionId);
  const step=db.prepare('SELECT * FROM mission_steps WHERE id=?').get(row.stepId);
  need(m.current_step_id===row.stepId && step.current_attempt_id===a.id
    && db.prepare('SELECT count(*) n FROM mission_verification_results WHERE mission_id=?').get(row.missionId).n===0,
  'initial failed native current attempt/verdict');
  const qs=db.prepare('SELECT * FROM work_turn_sequences WHERE workflow_run_id=?').all(row.missionId),q=qs[0];
  need(qs.length===1 && q.thread_id===row.threadId,'initial failed native sequence');
  const ws=db.prepare('SELECT * FROM sequenced_work_turns WHERE sequence_id=?').all(q.id),w=ws[0];
  const ds=db.prepare('SELECT * FROM dispatch_attempts WHERE acceptance_lineage_id=?').all(q.acceptance_lineage_id),d=ds[0];
  need(ws.length===1 && ds.length===1 && w.ordinal===1 && w.origin==='EXTERNAL_HUMAN'
    && w.dispatch_attempt_id===d.id && d.thread_id===row.threadId && d.work_turn_ordinal===1
    && d.dispatch_key===row.missionId+':work-turn:1' && d.state==='SETTLED'
    // beginExternal uses exec_resume for an already bound thread. Unlike a
    // new exec_json thread it does not increment version in bindObservedThread.
    && (d.transport==='exec_json' && d.version===6 || d.transport==='exec_resume' && d.version===5)
    && /^[a-f0-9]{64}$/.test(d.payload_digest),'initial failed native dispatch coverage');
  const h=JSON.parse(d.transition_history_json),error=h?.[3]?.evidence?.reason;
  const states=[null,'PREPARED','DISPATCHING','ACKNOWLEDGED','TERMINAL','SETTLED'];
  const proofs=[null,{sendAuthorized:true,transport:d.transport,workflowRunId:row.missionId,physicalSendBoundary:true},
    {threadStarted:true,observedThreadId:row.threadId},{reason:error,failed:true},{failed:true,blindReplayAllowed:false}];
  need(typeof error==='string' && error.trim().length>0 && Array.isArray(h) && h.length===5
    && h.every((v,i)=>v.from===states[i] && v.to===states[i+1] && dated(v.at)
      && stableJson(v.evidence)===stableJson(proofs[i])
      && Date.parse(v.at)>=Date.parse(i?h[i-1].at:a.started_at) && Date.parse(v.at)<=Date.parse(a.ended_at))
    && Date.parse(h[0].at)===Date.parse(d.created_at) && h[4].at===d.updated_at
    && stableJson(JSON.parse(d.evidence_json))===stableJson(proofs[4]) && dated(w.created_at)
    && Date.parse(w.created_at)>=Date.parse(h[1].at) && Date.parse(w.created_at)<=Date.parse(h[2].at),
  'initial failed native dispatch history');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence').all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash && dated(c.created_at),'initial failed native checkpoint integrity');
    return {...c,state:JSON.parse(c.state_json)};
  });
  need(cps.every((c,i)=>!i || Date.parse(c.created_at)>=Date.parse(cps[i-1].created_at)),'initial failed native checkpoint order');
  const starts=cps.filter(c=>c.event_type==='MODEL_REQUEST_CREATED' && c.attempt_id===a.id && c.operation_id===null),start=starts[0];
  // transitionAttempt and mutateWithCheckpoint take separate clock samples.
  // Require writer order before dispatch preparation, not millisecond equality.
  need(starts.length===1 && start.step_id===row.stepId
    && Date.parse(start.created_at)>=Date.parse(a.started_at) && Date.parse(start.created_at)<=Date.parse(h[0].at)
    && stableJson(start.state)===stableJson({attemptId:a.id}),'initial failed native start checkpoint');
  const ends=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED'),end=ends[0],e=end?.state;
  need(ends.length===1 && end.event_type==='MODEL_REQUEST_CREATED' && end.step_id===row.stepId
    && end.attempt_id===null && end.operation_id===null && typeof e.runId==='string' && e.runId.length>0
    && typeof e.selectedModel==='string' && e.selectedModel.length>0 && e.exitCode===1 && e.cancelled===false
    && Number.isSafeInteger(e.latencyMs) && e.latencyMs>=0 && start.sequence<end.sequence
    && Date.parse(end.created_at)>=Date.parse(h[2].at) && Date.parse(end.created_at)<=Date.parse(h[3].at),
  'initial failed native adapter terminal');
  const waits=cps.filter(c=>c.event_type==='MISSION_STATE_CHANGE' && c.state.to==='WAITING_USER'),wait=waits[0];
  const blocks=cps.filter(c=>c.state.missionEvent==='DURABLE_WORK_TURN_RECOVERY_BLOCKED'),block=blocks[0];
  need(waits.length===1 && wait.step_id===null && wait.attempt_id===null && wait.operation_id===null
    && stableJson(wait.state)===stableJson({from:'RUNNING',to:'WAITING_USER'}) && wait.sequence>end.sequence
    && Date.parse(wait.created_at)>=Date.parse(a.ended_at) && blocks.length===1 && block===cps.at(-1)
    && block.event_type==='MODEL_CONTINUATION' && block.step_id===row.stepId && block.attempt_id===a.id
    && block.operation_id===null && block.sequence>wait.sequence
    && stableJson(block.state)===stableJson({missionEvent:'DURABLE_WORK_TURN_RECOVERY_BLOCKED',reason:a.failure_summary,
      blindReplayAllowed:false,userDecisionRequired:true}),'initial failed native retained recovery block');
  bindRetainedProviderTerminal(a,error,end.created_at);
  if(authFailure)need(a.terminalError?.message==='stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out',
    'initial failed native auth terminal binding');
  row.initialFailedTurns=attempts;
  const operations=db.prepare('SELECT * FROM mission_operations WHERE mission_id=?').all(row.missionId);
  const unresolved=operations.filter(o=>!['COMPLETED','FAILED','CANCELLED'].includes(o.status));
  if(unresolved.length===1 && unresolved[0].version===1) {
    const op=unresolved[0];
    need(operations.every(other=>other.id===op.id || Date.parse(other.updated_at)<=Date.parse(op.created_at)),
      'pre-approval argument must be final operation');
    row.preApprovalArgumentFailure=inspectPreApprovalArgumentHistory(db,row,op,a,{start,end,block});return;
  }
  need(unresolved.length<=1 && unresolved.every(o=>o.attempt_id===a.id && o.status==='PREPARED'
    && o.tool_name==='shell_command' && o.safety_class==='NON_IDEMPOTENT_SIDE_EFFECT' && o.version===2
    && o.output_json==='null' && [o.output_hash,o.dispatch_started_at,o.completed_at].every(v=>v===null)
    && operations.every(other=>other.id===o.id || Date.parse(other.updated_at)<=Date.parse(o.created_at))),
  'initial failed native unresolved tail');
  if(unresolved.length)row.retainedUnknownAttempt=a.id;
}

// Current manager.cancel + DurableWorkTurnCoordinator.settleCancelled (the
// existing old-program MIT adaptation): transport closure is not tool success.
// Recognize only one correlated, result-less native command after a closed
// cancellation. One exact audited decline can terminate the bounded revision
// chain; other approvals, open transports, repairs and mixed effects stay out.
function inspectStoppedCommandHistory(db,row,unstarted=false,declined=false) {
  const cancelled=unstarted || declined;
  const attempts=db.prepare('SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no').all(row.missionId),a=attempts[0];
  const m=db.prepare('SELECT * FROM missions WHERE id=?').get(row.missionId);
  const step=db.prepare('SELECT * FROM mission_steps WHERE id=?').get(row.stepId);
  const operations=db.prepare('SELECT * FROM mission_operations WHERE mission_id=? ORDER BY rowid').all(row.missionId),op=operations.at(-1);
  // Bounded add -> ended script -> committed update -> unknown script chain.
  // Each prefix result, exact patch bytes and CLI order are independently
  // inspected below. This is historical retention, never permission to retry.
  const revision=operations.length===4 && operations.map(o=>o.tool_name+':'+o.status).join(',')===
    'apply_patch:COMPLETED,shell_command:COMPLETED,apply_patch:COMPLETED,shell_command:'+(cancelled?'CANCELLED':'PREPARED')
    && operations.every(o=>o.attempt_id===a?.id && o.step_id===row.stepId)
    && stableJson(JSON.parse(op.expected_effect_json)?.scriptRevisionLineage)===stableJson({
      previousOperationId:operations[1].id,patchOperationId:operations[2].id});
  const terminalStatus=cancelled?'CANCELLED':'WAITING_USER';
  need(!row.barrier && row.dispatchState==='SETTLED' && row.missionStatus===terminalStatus
    && row.stepStatus===terminalStatus && (cancelled ? revision && dated(m.completed_at) && dated(step.completed_at)
      && Date.parse(a.ended_at)<=Date.parse(step.completed_at) && Date.parse(step.completed_at)<=Date.parse(m.completed_at)
      : m.completed_at===null && step.completed_at===null)
    && m.current_step_id===row.stepId && step.current_attempt_id===a?.id && attempts.length===1
    && a.id===row.attemptId && a.step_id===row.stepId && a.attempt_no===1 && a.component==='codex'
    && a.status==='INTERRUPTED' && a.codex_thread_id===row.threadId && a.codex_turn_id===row.turnId
    && a.request_id?.startsWith('app-server-approval:') && a.recovery_from_attempt_id===null
    && [a.failure_class,a.failure_code,a.failure_summary].every(v=>v===null)
    && [a.started_at,a.ended_at].every(dated) && Date.parse(a.started_at)<=Date.parse(a.ended_at)
    && (operations.length===1 || revision) && op.attempt_id===a.id && op.status===(cancelled?'CANCELLED':'PREPARED') && op.version===(declined?3:2)
    && op.tool_name==='shell_command' && ['READ_ONLY','NON_IDEMPOTENT_SIDE_EFFECT'].includes(op.safety_class)
    && (declined ? hash(op.output_json)===op.output_hash && stableJson(JSON.parse(op.output_json))===stableJson({
        approvalDecision:'DECLINED',approvalPhase:'TOOL_EXECUTION',executed:false})
      : unstarted ? op.observed_effect_json==='null' && hash(op.output_json)===op.output_hash
      && stableJson(JSON.parse(op.output_json))===stableJson({cancelled:true,reason:'USER_STOP_REQUESTED'})
      : op.output_json==='null' && op.output_hash===null)
    && [op.dispatch_started_at,op.completed_at].every(v=>v===null)
    && db.prepare('SELECT count(*) n FROM mission_verification_results WHERE mission_id=?').get(row.missionId).n===0,
  'stopped command attempt/effect shape');
  const qs=db.prepare('SELECT * FROM work_turn_sequences WHERE workflow_run_id=?').all(row.missionId),q=qs[0];
  need(qs.length===1 && q.thread_id===row.threadId && typeof q.external_human_submit_id==='string'
    && q.external_human_submit_id.length>0,'stopped command sequence');
  const ws=db.prepare('SELECT * FROM sequenced_work_turns WHERE sequence_id=?').all(q.id),w=ws[0];
  const ds=db.prepare('SELECT * FROM dispatch_attempts WHERE acceptance_lineage_id=?').all(q.acceptance_lineage_id),d=ds[0];
  need(ws.length===1 && ds.length===1 && w.ordinal===1 && w.origin==='EXTERNAL_HUMAN'
    && w.dispatch_attempt_id===d.id && d.thread_id===row.threadId && d.work_turn_ordinal===1
    && d.dispatch_key===row.missionId+':work-turn:1' && d.state==='SETTLED'
    && (d.transport==='exec_json' && d.version===6 || d.transport==='exec_resume' && d.version===5)
    && /^[a-f0-9]{64}$/.test(d.payload_digest),'stopped command dispatch coverage');
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence').all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash && dated(c.created_at) && c.fencing_token===m.fencing_token,
      'stopped command checkpoint integrity');return {...c,state:JSON.parse(c.state_json)};
  });
  need(cps.every((c,i)=>!i || Date.parse(c.created_at)>=Date.parse(cps[i-1].created_at)), 'stopped command checkpoint order');
  const starts=cps.filter(c=>c.event_type==='MODEL_REQUEST_CREATED' && c.attempt_id===a.id && c.operation_id===null),start=starts[0];
  const ends=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED'),end=ends[0];
  const stops=cps.filter(c=>c.state.missionEvent==='MISSION_STOP_RECONCILIATION_STARTED'),stop=stops[0];
  const waits=cps.filter(c=>c.state.to===terminalStatus),wait=waits[0];
  need(starts.length===1 && start.step_id===row.stepId && stableJson(start.state)===stableJson({attemptId:a.id})
    && Date.parse(start.created_at)>=Date.parse(a.started_at) && ends.length===1
    && end.event_type==='MODEL_REQUEST_CREATED' && end.step_id===row.stepId && end.attempt_id===null && end.operation_id===null
    && typeof end.state.runId==='string' && end.state.runId.length>0 && end.state.cancelled===true
    && Number.isSafeInteger(end.state.exitCode) && [0,1].includes(end.state.exitCode)
    && Number.isSafeInteger(end.state.latencyMs) && end.state.latencyMs>=0
    && typeof end.state.selectedModel==='string' && end.state.selectedModel.length>0
    && stops.length===1 && stop.event_type==='MISSION_STATE_CHANGE' && stop.step_id===row.stepId
    && stop.attempt_id===null && stop.operation_id===null
    && stableJson(stop.state)===stableJson({missionEvent:'MISSION_STOP_RECONCILIATION_STARTED',reason:'USER_STOP_REQUESTED',
      unsafeOperationIds:cancelled?[]:[op.id],...(cancelled?{}:{unsettledPreparedOperationIds:[op.id]})})
    && waits.length===1 && wait===cps.at(-1) && wait.step_id===null && wait.attempt_id===null && wait.operation_id===null
    && wait.event_type==='MISSION_STATE_CHANGE' && stableJson(wait.state)===stableJson({from:'RUNNING',to:terminalStatus})
    && start.sequence<end.sequence && end.sequence<stop.sequence && stop.sequence<wait.sequence
    && (unstarted ? Date.parse(op.created_at)<=Date.parse(end.created_at)
      && Date.parse(op.updated_at)>=Date.parse(stop.created_at) && Date.parse(op.updated_at)<=Date.parse(a.ended_at)
      && Date.parse(m.completed_at)<=Date.parse(wait.created_at)
      : Date.parse(op.updated_at)<=Date.parse(end.created_at)) && (!cancelled || Date.parse(m.completed_at)<=Date.parse(wait.created_at))
    && Date.parse(stop.created_at)<=Date.parse(a.ended_at)
    && Date.parse(wait.created_at)>=Date.parse(a.ended_at) && wait.sequence===m.last_checkpoint_seq
    && wait.created_at===m.updated_at,'stopped command cancellation receipts');
  const h=JSON.parse(d.transition_history_json),states=[null,'PREPARED','DISPATCHING','ACKNOWLEDGED','TERMINAL','SETTLED'];
  const closed={cancelled:true,successful:false,executionClosed:true,exitCode:end.state.exitCode,observedThreadId:row.threadId,blindReplayAllowed:false};
  const proofs=[null,{sendAuthorized:true,transport:d.transport,workflowRunId:row.missionId,physicalSendBoundary:true},
    {threadStarted:true,observedThreadId:row.threadId},closed,closed];
  need(Array.isArray(h) && h.length===5 && h.every((v,i)=>v.from===states[i] && v.to===states[i+1]
    && dated(v.at) && stableJson(v.evidence)===stableJson(proofs[i])
    && Date.parse(v.at)>=Date.parse(i?h[i-1].at:start.created_at))
    && h[0].at===d.created_at && h[4].at===d.updated_at && stableJson(JSON.parse(d.evidence_json))===stableJson(closed)
    && Date.parse(h[2].at)<=Date.parse(op.created_at) && Date.parse(h[3].at)>=Date.parse(wait.created_at)
    && dated(w.created_at) && Date.parse(w.created_at)>=Date.parse(h[1].at) && Date.parse(w.created_at)<=Date.parse(h[2].at),
  'stopped command closed transport binding');
  const messages=db.prepare("SELECT * FROM messages WHERE conversation_id=? AND event_type='SYSTEM_STATUS'").all(row.conversationId);
  const stopped=messages.filter(v=>JSON.parse(v.metadata_json).code==='turn_stopped');
  need(stopped.length===1 && stopped[0].role==='system' && stopped[0].item_id===null
    && stableJson(JSON.parse(stopped[0].metadata_json))===stableJson({code:'turn_stopped',
      cancelledMissionIds:cancelled?[row.missionId]:[],waitingUserMissionIds:cancelled?[]:[row.missionId]})
    && dated(stopped[0].created_at) && Date.parse(stopped[0].created_at)>=Date.parse(h[4].at),
  'stopped command UI cancellation binding');
  a.terminalInterruptedAt=end.created_at;row.retainedCodexTurns=[a];row.failedTurns=[a];
  if(!cancelled)row.retainedUnknownAttempt=a.id;
  row.retainedStoppedAttempt=a.id;
  if(revision)row.retainedStoppedRevision=op.id;
  if(unstarted)row.retainedCancelledRevision=op.id;
  if(declined)row.retainedDeclinedRevision=op.id;
}

function inspectCancelledRepairHistory(db,row) {
  const attempts=db.prepare('SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no').all(row.missionId);
  need(row.dispatchState==='SETTLED'&&row.stepStatus==='CANCELLED'&&dated(row.missionEndedAt)
    &&['codex,mission-verifier','codex,mission-verifier,verify-gap-repair'].includes(attempts.map(a=>a.component).join())
    &&attempts[0].id===row.attemptId&&attempts[0].codex_turn_id===row.turnId,'cancelled repair chain: '+row.missionId+':'+attempts.map(a=>a.component).join());
  need(db.prepare('SELECT count(*) n FROM mission_operations WHERE mission_id=?').get(row.missionId).n===0,
    'cancelled repair unexpected tools');
  const seen=new Set();
  attempts.forEach((a,i)=>{
    need(a.step_id===row.stepId&&a.codex_thread_id===row.threadId&&a.attempt_no===i+1
      &&a.recovery_from_attempt_id===(i?attempts[i-1].id:null)&&a.status===(i===attempts.length-1?'INTERRUPTED':'SUCCEEDED')
      &&typeof a.codex_turn_id==='string'&&a.codex_turn_id.length>0&&!seen.has(a.codex_turn_id)
      &&[a.failure_class,a.failure_code,a.failure_summary].every(v=>v===null)
      &&[a.started_at,a.ended_at].every(dated)&&Date.parse(a.started_at)<=Date.parse(a.ended_at)
      &&(!i||Date.parse(a.started_at)>=Date.parse(attempts[i-1].ended_at))
      &&Date.parse(a.ended_at)<=Date.parse(row.missionEndedAt),'cancelled repair attempt');
    seen.add(a.codex_turn_id);a.terminalError=null;
  });
  const cps=db.prepare('SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence').all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash&&dated(c.created_at),'cancelled repair checkpoint');return {...c,state:JSON.parse(c.state_json)};
  });
  const stop=cps.filter(c=>c.state.missionEvent==='MISSION_STOP_RECONCILIATION_STARTED'),end=cps.at(-1);
  const mission=db.prepare('SELECT * FROM missions WHERE id=?').get(row.missionId);
  const step=db.prepare('SELECT * FROM mission_steps WHERE id=?').get(row.stepId);
  need(stop.length===1&&stop[0].state.reason==='USER_STOP_REQUESTED'&&stableJson(stop[0].state.unsafeOperationIds)==='[]'
    &&Date.parse(stop[0].created_at)>=Date.parse(attempts.at(-1).started_at)&&Date.parse(stop[0].created_at)<=Date.parse(attempts.at(-1).ended_at)
    &&end.state.from===(attempts.length===2?'VERIFYING':'RUNNING')&&end.state.to==='CANCELLED'
    &&end.created_at===mission.updated_at&&end.sequence===mission.last_checkpoint_seq&&end.fencing_token===mission.fencing_token
    &&Date.parse(end.created_at)>=Date.parse(row.missionEndedAt)&&mission.current_step_id===step.id&&step.current_attempt_id===attempts.at(-1).id,
    'cancelled repair stop receipt');
  const receipts=cps.filter(c=>c.state.missionEvent==='MISSION_MODEL_EXECUTION_ATTEMPT_COMPLETED'
    ||attempts.length===2&&c.state.missionEvent==='MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED');
  need(receipts.length===2&&receipts.every((c,i)=>c.state.cancelled===(i===1)&&c.state.exitCode===0
    &&Date.parse(c.created_at)>=Date.parse(attempts[i?attempts.length-1:0].started_at)&&Date.parse(c.created_at)<=Date.parse(attempts[i?attempts.length-1:0].ended_at)),
    'cancelled repair model receipt');
  const vs=db.prepare('SELECT * FROM mission_verification_results WHERE mission_id=?').all(row.missionId),v=vs[0],detail=v&&JSON.parse(v.criteria_json);
  const vc=cps.filter(c=>c.state.missionEvent==='MISSION_VERIFICATION_RESULT'),repair=cps.filter(c=>c.state.missionEvent==='VERIFY_GAP_REPAIR_STARTED');
  if(attempts.length===2)need(vs.length===0&&vc.length===0&&repair.length===0,'cancelled verifier unexpected verdict');
  else need(vs.length===1&&v.status==='FAIL_RECOVERABLE'&&detail.verificationId===v.id&&detail.missionId===row.missionId
    &&detail.status===v.status&&detail.checkedAt===v.created_at&&detail.repairAttempt===0&&v.step_id===row.stepId
    &&Date.parse(v.created_at)>=Date.parse(attempts[1].ended_at)&&Date.parse(v.created_at)<=Date.parse(attempts[2].started_at)
    &&vc.length===1&&vc[0].state.verificationId===v.id&&vc[0].state.status===v.status&&vc[0].created_at===v.created_at
    &&repair.length===1&&repair[0].attempt_id===attempts[2].id&&repair[0].state.envelope?.attemptId===attempts[2].id
    &&repair[0].state.envelope.missionId===row.missionId&&repair[0].state.envelope.repairAttempt===1,
    'cancelled repair verdict binding');
  attempts.at(-1).terminalInterruptedAt=receipts[1].created_at;row.failedTurns=attempts;
  return {continuations:attempts.length-1,verdicts:vs.length};
}

function inspectDormantHistory(db, counts, journal) {
  const barriers=inspectDormantBarriers(db);
  const pendingJournalRecords=inspectDormantJournal(db,counts,journal);
  const { QUERIES } = require("./recovery-checkpoint-reader.cjs");
  // The one supported non-SETTLED case is validated against cancelled attempt,
  // approval audit, non-executed operations and CLI terminal below. Never settle
  // or replay that historical ACKNOWLEDGED row during launcher inspection.
  for (const [name, sql] of Object.entries(QUERIES))
    if (name !== "dispatchUnsettled" && name !== "outboxPending") need(db.prepare(sql).get().n === 0, `pending recovery: ${name}`);
  for (const [table, condition] of [
    ["missions", "status NOT IN ('WAITING_USER','COMPLETED','QUEUED','CANCELLED','FAILED_TERMINAL') OR status IS NULL"],
    ["mission_steps", "status NOT IN ('WAITING_USER','FAILED','COMPLETED','CANCELLED') OR status IS NULL"],
    ["mission_attempts", "status NOT IN ('FAILED_RECOVERABLE','SUCCEEDED','INTERRUPTED') OR component NOT IN ('codex','mission-verifier','verify-gap-repair','mission-verifier-restart','codex-agent-loop-handoff') OR codex_thread_id IS NULL OR ended_at IS NULL OR datetime(ended_at) IS NULL"],
    ["mission_controls", "pause_requested != 0 OR paused != 0 OR resume_phase IS NOT NULL"],
    ["messages", "event_type NOT IN ('USER','ASSISTANT','ERROR','SYSTEM_STATUS','TOOL_CALL','TOOL_OUTPUT') OR event_type IS NULL"],
    ["session_links", "imported IS NOT 0 OR cli_version IS NOT '0.146.1'"],
    ["dispatch_attempts", "state NOT IN ('SETTLED','ACKNOWLEDGED') OR state IS NULL"],
    ["missions", "lease_expires_at IS NOT NULL AND datetime(lease_expires_at) IS NULL"],
    ["mission_thread_leases", "lease_expires_at IS NOT NULL AND datetime(lease_expires_at) IS NULL"],
  ]) need(db.prepare(`SELECT count(*) n FROM ${table} WHERE ${condition}`).get().n === 0, `unsupported dormant ${table}`);
  const queued = db.prepare("SELECT * FROM missions WHERE status='QUEUED'").all();
  for (const m of queued) {
    need([m.current_step_id, m.owner_instance_id, m.lease_expires_at, m.started_at, m.completed_at].every(v => v === null)
      && m.fencing_token === 0 && m.last_checkpoint_seq === 0 && m.recovery_count === 0, "queued mission has execution history");
    for (const table of ["mission_steps", "mission_attempts", "mission_operations", "mission_controls", "mission_checkpoints", "mission_thread_leases"])
      need(db.prepare(`SELECT count(*) n FROM ${table} WHERE mission_id=?`).get(m.id).n === 0, "queued mission has children");
    need(db.prepare("SELECT count(*) n FROM work_turn_sequences WHERE workflow_run_id=?").get(m.id).n === 0, "queued mission has sequence");
  }
  const rows = db.prepare(`SELECT a.codex_thread_id threadId, a.codex_turn_id turnId,
    a.id attemptId, a.status attemptStatus, a.mission_id missionId, a.step_id stepId,
    m.conversation_id conversationId, m.status missionStatus, s.status stepStatus,
    a.ended_at endedAt, m.completed_at missionEndedAt, d.state dispatchState,
    d.evidence_json dispatchEvidence, d.transition_history_json dispatchHistory, d.version dispatchVersion,
    d.transport dispatchTransport, d.created_at dispatchCreatedAt, d.updated_at dispatchUpdatedAt,
    l.rollout_path rolloutPath FROM mission_attempts a
    JOIN missions m ON m.id=a.mission_id
    JOIN mission_steps s ON s.id=a.step_id AND s.mission_id=m.id
    JOIN session_links l ON l.conversation_id=m.conversation_id AND l.codex_thread_id=a.codex_thread_id
    JOIN work_turn_sequences q ON q.workflow_run_id=m.id AND q.thread_id=a.codex_thread_id
    JOIN sequenced_work_turns w ON w.sequence_id=q.id AND w.ordinal=1 AND w.origin='EXTERNAL_HUMAN'
    JOIN dispatch_attempts d ON d.id=w.dispatch_attempt_id AND d.thread_id=q.thread_id
      AND d.acceptance_lineage_id=q.acceptance_lineage_id AND d.work_turn_ordinal=1
    WHERE a.component='codex'`).all();
  need(rows.length > 0 && new Set(rows.map(r => r.missionId)).size === rows.length, "dormant mission identity");
  const threadHistories=Map.groupBy(rows,r=>r.threadId);
  need(new Set(rows.map(r=>r.conversationId)).size===threadHistories.size,'dormant conversation/thread identity');
  for(const histories of threadHistories.values()) {
    need(histories.every(r=>r.conversationId===histories[0].conversationId),'cross-conversation thread history');
    if(histories.length===1)continue;
    need(histories.length<=64,'dormant thread history bound');
    // manager.executeTurn reuses its SessionLink via thread/resume. A
    // thread is not a Mission: require distinct, non-overlapping ended chains,
    // then validate every Mission and every byte of its shared rollout below.
    for(const row of histories) {
      const chain=db.prepare('SELECT started_at,ended_at,codex_turn_id FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no').all(row.missionId);
      need(chain.length>0 && chain.every(a=>dated(a.started_at)&&dated(a.ended_at)
        && Date.parse(a.started_at)<=Date.parse(a.ended_at)),'sequential history attempt dates');
      row.historyStartedAt=chain[0].started_at;
      row.historyEndedAt=chain.reduce((end,a)=>Date.parse(a.ended_at)>Date.parse(end)?a.ended_at:end,chain[0].ended_at);
      row.historyTurnIds=chain.map(a=>a.codex_turn_id);
      const last=db.prepare('SELECT created_at FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence DESC LIMIT 1').get(row.missionId);
      need(last&&dated(last.created_at)&&dated(row.dispatchUpdatedAt),'sequential history durable dates');
      row.historySettledAt=Math.max(Date.parse(row.historyEndedAt),Date.parse(last.created_at),Date.parse(row.dispatchUpdatedAt));
    }
    histories.sort((a,b)=>Date.parse(a.historyStartedAt)-Date.parse(b.historyStartedAt));
    const ids=histories.flatMap(r=>r.historyTurnIds);
    need(ids.every(id=>typeof id==='string'&&id.length>0)&&new Set(ids).size===ids.length,'sequential history turn identity');
    need(histories.every((r,i)=>!i||histories[i-1].historySettledAt<=Date.parse(r.historyStartedAt)),
      'overlapping sequential history');
  }
  const verifiers = db.prepare("SELECT * FROM mission_attempts WHERE component!='codex'").all();
  const verdicts = db.prepare("SELECT * FROM mission_verification_results").all();
  let verified = 0, boundVerdicts = 0, extraDispatches = 0;
  for (const row of rows) {
    row.barrier=barriers.get(row.missionId);
    need(typeof row.turnId === "string" && row.turnId.length > 0, "work turn identity missing");
    if (row.missionStatus === "WAITING_USER") {
      if(row.attemptStatus === "SUCCEEDED") {
        const handoff=verifiers.some(v=>v.mission_id===row.missionId && v.component==='codex-agent-loop-handoff');
        const simpleVerifier=verifiers.filter(v=>v.mission_id===row.missionId).length===1
          && verifiers.some(v=>v.mission_id===row.missionId && v.component==='mission-verifier');
        const bound=handoff?inspectFailedHandoffHistory(db,row):simpleVerifier?inspectWaitingVerifierHistory(db,row):inspectWaitingRepairHistory(db,row);
        verified+=bound.continuations;boundVerdicts+=bound.verdicts;extraDispatches+=bound.extraDispatches??0;
      } else if(row.attemptStatus==='INTERRUPTED') {
        inspectStoppedCommandHistory(db,row);
      } else {
        need(row.attemptStatus === "FAILED_RECOVERABLE" && ["WAITING_USER", "FAILED"].includes(row.stepStatus), "failed history mismatch");
        const authCompletedTool = db.prepare("SELECT count(*) n FROM mission_operations o JOIN mission_attempts a ON a.id=o.attempt_id WHERE o.mission_id=? AND a.id=? AND o.status='COMPLETED' AND ((o.tool_name='update_plan' AND o.safety_class='READ_ONLY') OR (o.tool_name='apply_patch' AND o.safety_class='VERIFIABLE_SIDE_EFFECT')) AND a.failure_summary='WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:chatgpt_authentication_required'").get(row.missionId,row.attemptId).n;
        if(authCompletedTool || db.prepare("SELECT count(*) n FROM mission_operations WHERE mission_id=? AND tool_name='shell_command' AND ((status='COMPLETED' AND (dispatch_started_at IS NULL OR safety_class='NON_IDEMPOTENT_SIDE_EFFECT')) OR (status='PREPARED' AND version=1))").get(row.missionId).n)
          inspectInitialFailedHistory(db,row);
      }
    } else if (row.missionStatus === "CANCELLED") {
      if(row.attemptStatus==='SUCCEEDED') {
        const bound=inspectCancelledRepairHistory(db,row);verified+=bound.continuations;boundVerdicts+=bound.verdicts;
      } else {
      need(row.attemptStatus === "INTERRUPTED" && row.stepStatus === "CANCELLED" && dated(row.missionEndedAt)
        && Date.parse(row.missionEndedAt) >= Date.parse(row.endedAt), "cancelled history mismatch: "+row.missionId);
      if(db.prepare("SELECT count(*) n FROM mission_operations WHERE mission_id=? AND status='CANCELLED' AND version=2 AND observed_effect_json='null' AND tool_name='shell_command'").get(row.missionId).n) {
        inspectStoppedCommandHistory(db,row,true);
      } else if(db.prepare("SELECT count(*) n FROM mission_operations WHERE mission_id=? AND status='CANCELLED' AND version=3 AND tool_name='shell_command' AND json_type(expected_effect_json,'$.scriptRevisionLineage')='object'").get(row.missionId).n) {
        inspectStoppedCommandHistory(db,row,false,true);
      } else if(db.prepare("SELECT count(*) n FROM mission_operations WHERE mission_id=? AND status='COMPLETED' AND dispatch_started_at IS NULL AND tool_name='shell_command'").get(row.missionId).n) {
        const a=db.prepare('SELECT * FROM mission_attempts WHERE id=?').get(row.attemptId);
        need(dated(a.started_at)&&Date.parse(a.started_at)<=Date.parse(a.ended_at),'cancelled native attempt dates');
        row.retainedCodexTurns=[a];
      }
      }
    } else if (row.missionStatus === "FAILED_TERMINAL") {
      const bound = inspectFailedHistory(db,row); verified += bound.continuations; boundVerdicts += bound.verdicts;
    } else {
      need(row.missionStatus === "COMPLETED" && row.attemptStatus === "SUCCEEDED" && row.stepStatus === "COMPLETED", "completed history mismatch");
      if (verifiers.some(v=>v.mission_id === row.missionId && v.component === "verify-gap-repair")) {
        const bound=inspectCompletedRepairHistory(db,row);verified+=bound.continuations;boundVerdicts+=bound.verdicts;extraDispatches+=bound.extraDispatches??0;
      } else if(db.prepare("SELECT count(*) n FROM mission_operations WHERE mission_id=? AND status='COMPLETED' AND dispatch_started_at IS NULL AND tool_name IN ('apply_patch','shell_command')").get(row.missionId).n) {
        const bound=inspectCompletedRepairHistory(db,row,true);verified+=bound.continuations;boundVerdicts+=bound.verdicts;extraDispatches+=bound.extraDispatches??0;
      } else {
      const vs = verifiers.filter(v => v.component === "mission-verifier" && v.mission_id === row.missionId && v.step_id === row.stepId
        && v.codex_thread_id === row.threadId && v.recovery_from_attempt_id === row.attemptId && v.status === "SUCCEEDED");
      const rs = verdicts.filter(v => v.mission_id === row.missionId && v.step_id === row.stepId && v.status === "PASS");
      need(vs.length === 1 && rs.length === 1, "terminal verifier binding");
      row.verifier = { turnId: vs[0].codex_turn_id }; verified++; boundVerdicts++;
      }
    }
    if (row.dispatchState !== "SETTLED") {
      const h = JSON.parse(row.dispatchHistory), e = JSON.parse(row.dispatchEvidence);
      need(row.missionStatus === "CANCELLED" && row.dispatchState === "ACKNOWLEDGED"
        && row.dispatchTransport === "exec_json" && row.dispatchVersion === 4
        && stableJson(e) === stableJson({threadStarted:true,observedThreadId:row.threadId}) && Array.isArray(h) && h.length === 3
        && h[0].from === null && h[0].to === "PREPARED" && h[0].evidence === null
        && h[1].from === "PREPARED" && h[1].to === "DISPATCHING"
        && stableJson(h[1].evidence) === stableJson({sendAuthorized:true,transport:"exec_json",workflowRunId:row.missionId,physicalSendBoundary:true})
        && h[2].from === "DISPATCHING" && h[2].to === "ACKNOWLEDGED" && stableJson(h[2].evidence) === stableJson(e)
        && h.every(v=>dated(v.at)) && h[0].at === row.dispatchCreatedAt && h[2].at === row.dispatchUpdatedAt
        && Date.parse(h[0].at) <= Date.parse(h[1].at) && Date.parse(h[1].at) <= Date.parse(h[2].at)
        && Date.parse(h[2].at) <= Date.parse(row.endedAt), "unsupported inactive dispatch history");
    }
  }
  need(rows.filter(r=>r.barrier).length===barriers.size,'unbound dormant barrier');
  need(verifiers.length === verified && verdicts.length === boundVerdicts, "unbound verifier history");
  need(counts.missions === rows.length + queued.length && counts.mission_attempts === rows.length + verified, "unbound mission/attempt history");
  need(counts.session_links===threadHistories.size,'unbound dormant session_links');
  for (const table of ["mission_steps",
    "dispatch_attempts", "work_turn_sequences", "sequenced_work_turns"]) {
    need(counts[table] === rows.length + (['dispatch_attempts','sequenced_work_turns'].includes(table)?extraDispatches:0), `unbound dormant ${table}`);
  }
  inspectSettledTools(db, counts, rows);
  // releaseMissionLease clears all three ownership fields, but keeps thread_id.
  // Correlate that retained row with the already validated terminal attempt;
  // neither an orphan thread nor a partially cleared lease is a released lease.
  need(db.prepare(`SELECT count(*) n FROM mission_thread_leases l
    WHERE NOT EXISTS(SELECT 1 FROM mission_attempts a WHERE a.codex_thread_id=l.thread_id
      AND (l.mission_id IS NULL OR l.mission_id=a.mission_id))
      OR (l.mission_id IS NULL AND (l.owner_instance_id IS NOT NULL OR l.lease_expires_at IS NOT NULL))`)
    .get().n === 0, "unbound thread lease");
  need(db.prepare(`SELECT count(*) n FROM conversations c WHERE c.status IS NOT 'idle'
    AND (c.status IS NOT 'error' OR NOT EXISTS(SELECT 1 FROM missions m WHERE m.conversation_id=c.id))`).get().n === 0,
  "conversation is not dormant");
  rows.pendingJournalRecords=pendingJournalRecords;
  return rows;
}

function inspectDormantJournal(db,counts,journal) {
  // Existing MIT MissionJournalFlusher.flush/reconcileJournal treats SQLite as
  // authority and JSONL as a fsynced projection. A crash may leave an exact
  // committed suffix unprojected. Recognize it read-only; ordinary Workbench
  // startup owns projection repair. No truncation, SQL update or replay here.
  // This is narrower than the flusher: partial tails and uncertain prefix flushes
  // still refuse, and all independent dormant/approval/tool/CLI checks still run.
  need(journal !== null, "dormant journal missing");
  const text = journal.toString("utf8"), lines = text.split("\n");
  need(Buffer.from(text).equals(journal) && lines.pop() === "", "incomplete dormant journal");
  const outbox = db.prepare("SELECT * FROM mission_journal_outbox ORDER BY sequence").all();
  need(lines.length > 0 && lines.length <= outbox.length && outbox.length === counts.mission_checkpoints
    && outbox.length-lines.length<=64, "dormant journal coverage");
  need(db.prepare(`SELECT count(*) n FROM mission_journal_outbox o LEFT JOIN mission_checkpoints c
    ON c.id=o.checkpoint_id AND c.sequence=o.sequence WHERE c.id IS NULL`).get().n === 0, "unbound journal checkpoint");
  let previous = null;
  for (const [i, row] of outbox.entries()) {
    const raw=row.payload,record=JSON.parse(raw),sha256=hash(raw);
    need(row.sequence === i + 1 && row.payload_hash === sha256
      && row.previous_record_hash === previous && record.schemaVersion === 1 && record.sequence === i + 1
      && record.previousRecordHash === previous, "dormant journal mismatch");
    if(i<lines.length)need(lines[i].replace(/\r$/, "")===raw && row.flushed_at!==null,"dormant journal prefix mismatch");
    else {
      const c=db.prepare('SELECT * FROM mission_checkpoints WHERE id=? AND sequence=?').get(row.checkpoint_id,row.sequence);
      need(row.flushed_at===null && c && dated(c.created_at) && row.created_at===c.created_at
        && hash(c.state_json)===c.state_hash && stableJson(record)===stableJson({schemaVersion:1,sequence:c.sequence,
          timestamp:c.created_at,missionId:c.mission_id,stepId:c.step_id,attemptId:c.attempt_id,operationId:c.operation_id,
          eventType:c.event_type,payloadHash:c.state_hash,previousRecordHash:previous,redactedMetadata:{fencingToken:c.fencing_token}}),
      'unbound pending journal checkpoint');
    }
    previous = sha256;
  }
  return outbox.length-lines.length;
}

function cliOutputMatches(value, full, exitCode = 0, allowAbbreviation = true) {
  if (typeof value !== "string") return false;
  const match = /^Exit code: (-?\d+)\r?\nWall time: \d+(?:\.\d+)? seconds\r?\n(?:Total output lines: \d+\r?\n)?Output:\r?\n/.exec(value);
  if (!match || Number(match[1]) !== exitCode) return false;
  const body = lf(value.slice(match[0].length)), output = lf(full);
  if (body === output) return true;
  if (!allowAbbreviation) return false;
  // Codex may abbreviate only the model-facing output. The durable tool/UI
  // result is already checked in full. Require both retained edges, not merely
  // a truncation label (which is not a hash of the omitted bytes).
  const markers = [...body.matchAll(/…[1-9]\d* tokens truncated…/g)];
  if (markers.length !== 1) return false;
  const marker = markers[0], prefix = body.slice(0, marker.index), suffix = body.slice(marker.index + marker[0].length);
  return prefix.length > 0 && suffix.length > 0 && output.length > prefix.length + suffix.length
    && output.startsWith(prefix) && output.endsWith(suffix);
}

// Fixed Codex 0.146.1 tools/context.rs:ToolSearchOutput and
// tools/src/responses_api.rs:LoadableToolSpec (Apache-2.0); existing MIT
// post-tool-recovery.ts:prepareToolBatch likewise excludes internal search.
// Validate bounded definition data only. This neither executes nor authorizes
// any discovered name, adds no ledger row, and settles no business operation.
function inspectClientSearchDefinitions(tools) {
  const object=v=>v!==null && typeof v==='object' && !Array.isArray(v);
  const keys=(v,allowed)=>object(v) && Object.keys(v).every(k=>allowed.includes(k));
  const name=v=>typeof v==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
  const description=v=>typeof v==='string' && v.length<=16384;
  need(Array.isArray(tools) && tools.length<=64 && Buffer.byteLength(JSON.stringify(tools),'utf8')<=131072,
    'CLI client search definition bounds');
  const top=new Set(),functions=new Set();let count=0;
  const inspect=(t,namespace)=>{
    need(keys(t,['type','name','description','strict','defer_loading','parameters']) && t.type==='function'
      && name(t.name) && description(t.description) && typeof t.strict==='boolean'
      && (!Object.hasOwn(t,'defer_loading') || typeof t.defer_loading==='boolean')
      && object(t.parameters) && t.parameters.type==='object' && object(t.parameters.properties),
      'CLI client search function definition');
    const id=JSON.stringify([namespace,t.name]);
    need(!functions.has(id) && ++count<=64,'CLI client search duplicate/oversize functions');functions.add(id);
  };
  for(const t of tools) {
    need(object(t) && name(t.name) && !top.has(t.name),'CLI client search duplicate/invalid namespace');top.add(t.name);
    if(t.type==='function')inspect(t,null);
    else {
      need(keys(t,['type','name','description','tools']) && t.type==='namespace' && description(t.description)
        && Array.isArray(t.tools) && t.tools.length>0 && t.tools.length<=64,'CLI client search namespace definition');
      for(const f of t.tools)inspect(f,t.name);
    }
  }
}

function inspectThreadRollout(value, histories) {
  if(histories.length===1)return inspectTerminalRollout(value,histories[0]);
  histories=[...histories].sort((a,b)=>Date.parse(a.historyStartedAt)-Date.parse(b.historyStartedAt));
  const text=value.toString('utf8'),lines=text.split('\n');
  need(Buffer.from(text).equals(value)&&lines.pop()==='','incomplete CLI rollout');
  const records=lines.map(JSON.parse),meta=records[0];
  need(meta?.type==='session_meta','sequential CLI metadata absent');
  let previous=-Infinity,index=-1,pendingSettings=null;
  const segments=histories.map(()=>[]),calls=new Set();
  for(let i=0;i<records.length;i++) {
    const r=records[i],p=r.payload,at=Date.parse(r.timestamp);
    need(p&&Number.isFinite(at)&&at>=previous,'sequential CLI event order');previous=at;
    if(i===0)continue;
    need(r.type!=='session_meta','sequential CLI duplicate metadata');
    if(r.type==='event_msg'&&p.type==='thread_settings_applied'
      && records[i+1]?.type==='event_msg'&&records[i+1]?.payload.type==='task_started'
      && records[i+1].payload.turn_id===histories[index+1]?.turnId) {
      need(index>=0&&pendingSettings===null,'sequential CLI settings boundary');
      pendingSettings=at;continue;
    }
    if(r.type==='event_msg'&&p.type==='task_started'&&p.turn_id===histories[index+1]?.turnId) {
      index++;
      need(at>=Date.parse(histories[index].historyStartedAt)
        && at<=Date.parse(histories[index].historyEndedAt)
        && (!index||pendingSettings!==null&&pendingSettings>=Date.parse(histories[index].historyStartedAt)),
        'sequential CLI mission boundary');
      pendingSettings=null;
    }
    need(index>=0&&pendingSettings===null&&at<=histories[index].historySettledAt,'sequential CLI unbound record');
    if(r.type==='response_item'&&['function_call','custom_tool_call','tool_search_call'].includes(p.type)) {
      need(typeof p.call_id==='string'&&!calls.has(p.call_id),'sequential CLI duplicate call');calls.add(p.call_id);
    }
    segments[index].push(lines[i]);
  }
  need(index===histories.length-1&&pendingSettings===null,'sequential CLI missing mission');
  // The original session metadata is shared only as a read-only validation
  // view. No record is edited, omitted (except the checked resume boundary),
  // written back, or replayed. Existing per-Mission checks cover every segment.
  return histories.flatMap((h,i)=>inspectTerminalRollout(Buffer.from([lines[0],...segments[i],''].join('\n')),h));
}

function inspectTerminalRollout(value, expected) {
  const text = value.toString("utf8"), lines = text.split("\n");
  need(Buffer.from(text).equals(value) && lines.pop() === "", "incomplete CLI rollout");
  let meta = false, turn = null, terminal = false, turns = 0, settings = false, lastAt = -Infinity;
  let abandonedTail = null;
  let waitingVerifierNonce = null;
  const unstarted=expected.unstartedRevision;
  let unstartedContext=false;
  const calls = new Set(), results = new Set(), timeoutCalls = new Set(), abandonedCommands=new Set();
  const searchCalls=new Map(),searchResults=new Set(),searchItemIds=new Set();
  const patchEnds = new Map(), effects = [];
  const patches = [...expected.tools.values()].filter(t=>t.nativePatch);
  const pendingCwds=new Map([...expected.tools].map(([id,t])=>[id,t.failed?.nativeFileEffect ?? t.failed?.retainedCommandContext ?? t.approvedCommand?.retainedCommandContext ?? t.nativeCommand?.partialEffectRead ?? t.nativeCommand?.partialEffectContinuation ?? t.nativeCommand?.retainedCommandContext ?? t.retainedUnknown?.scriptContext ?? t.denied?.scriptContext])
    .filter(([,n])=>n?.requiresTurnContext));
  const contextCwds=new Map();
  const terminalTurns=expected.failedTurns ?? expected.ordinaryCompletedTurns ?? expected.completedTurns ?? expected.waitingTurns ?? expected.initialFailedTurns;
  for (const line of lines) {
    need(!abandonedTail,'CLI record after abandoned approval tail');
    const record = JSON.parse(line), p = record.payload;
    need(p && Number.isFinite(Date.parse(record.timestamp)), "invalid CLI event");
    const at = Date.parse(record.timestamp); need(at >= lastAt, "CLI event order"); lastAt = at;
    if(abandonedCommands.size&&record.type==='response_item'&&p.call_id)
      need(abandonedCommands.has(p.call_id)&&p.type==='function_call_output','CLI tool after abandoned approval');
    if (record.type === "session_meta") {
      need(!meta && !turns && p.id === expected.threadId && p.cli_version === "0.146.1", "CLI session identity/version");
      if (patches.length) need(typeof p.cwd === "string" && path.isAbsolute(p.cwd)
        && patches.every(t=>key(t.nativePatch.cwd) === key(p.cwd)), "CLI native patch cwd binding");
      if(pendingCwds.size)need(typeof p.cwd==='string' && path.isAbsolute(p.cwd)
        && [...pendingCwds.values()].every(n=>key(n.cwd)===key(p.cwd)), 'CLI native history session cwd binding');
      if(unstarted)need(typeof p.cwd==='string' && path.isAbsolute(p.cwd) && key(p.cwd)===key(unstarted.cwd),
        'CLI unstarted revision session cwd');
      meta = true;
    } else {
      need(meta, "CLI metadata absent");
      if (record.type === "event_msg") {
        if (p.type === "task_started") {
          if (terminalTurns) {
            const a = terminalTurns[turns];
            need(a && (turns === 0 || terminal) && p.turn_id === a.codex_turn_id
              && at >= Date.parse(a.started_at) && at <= Date.parse(a.ended_at), "CLI failed chain start");
          } else if (turns === 0) need(p.turn_id === expected.turnId, "CLI turn identity/start");
          else {
            need(turns === 1 && terminal && expected.verifier && typeof p.turn_id === "string" && p.turn_id.length > 0
              && p.turn_id !== expected.turnId && (expected.verifier.turnId === null || p.turn_id === expected.verifier.turnId), "CLI verifier identity/start");
            // Legacy NULL remains NULL in SQLite. This is a bounded no-tool
            // terminal-history check, not a fabricated historical ID binding.
          }
          turns++; turn = p.turn_id; terminal = false; settings = false;
        } else if (["task_complete", "turn_aborted"].includes(p.type)) {
          if(unstarted)need(unstartedContext && turn===unstarted.turnId && p.type==='turn_aborted'
            && at>=Date.parse(unstarted.createdAt) && unstarted.revisionPredecessorCalls.every(id=>results.has(id)),
            'CLI unstarted revision prefix/terminal');
          need(turn && !terminal && p.turn_id === turn && calls.size === results.size + timeoutCalls.size + abandonedCommands.size
            && searchCalls.size===searchResults.size, "CLI terminal identity/order: "+expected.missionId+':'+turn+':calls='+calls.size+':results='+results.size+':timeouts='+timeoutCalls.size);
          if(turns===1 && expected.barrier) {
            const b=expected.barrier;
            need(p.type==='task_complete' && p.error==null && typeof p.last_agent_message==='string'
              && hash(p.last_agent_message)===b.finalHash && at<=Date.parse(b.terminalAt),'CLI barrier terminal/final hash');
            // Same envelope as mission/agent-loop-handoff.ts; no inferred answer.
            const match=/^<zhiluopan_codex_agent_loop_handoff>([\s\S]*)<\/zhiluopan_codex_agent_loop_handoff>$/.exec(p.last_agent_message.trim());
            const handoff=match && JSON.parse(match[1]);
            need(handoff?.schemaVersion===1 && ['COMPLETED_OPERATION_RECONCILIATION','STRUCTURAL_LIVENESS_YIELD'].includes(handoff.kind)
              && (!expected.failedHandoffTriggerKind || handoff.kind===expected.failedHandoffTriggerKind)
              && handoff.missionId===expected.missionId && typeof handoff.traceId==='string' && handoff.traceId.trim().length>0
              && Array.isArray(handoff.operationIds) && handoff.operationIds.length<=64
              && stableJson([...new Set(handoff.operationIds)])===stableJson(b.operationIds),'CLI barrier handoff binding');
          }
          if (timeoutCalls.size) {
            const t = expected.tools.get([...timeoutCalls][0]).denied;
            need(timeoutCalls.size === 1 && p.type === "turn_aborted" && p.error == null
              && turn===t.turnId && at >= Date.parse(t.uiCompletedAt) && at <= Date.parse(t.endedAt), "CLI timeout cancellation terminal");
          }
          if(abandonedCommands.size) {
            const d=expected.tools.get([...abandonedCommands][0]).denied;
            need(abandonedCommands.size===1&&expected.missionStatus==='CANCELLED'&&p.type==='turn_aborted'
              &&p.reason==='interrupted'&&p.error==null&&p.last_agent_message==null&&turn===d.turnId
              &&at>=Date.parse(d.requestedAt)&&at<=Date.parse(d.resolvedAt),'CLI abandoned approval terminal');
          }
          if (terminalTurns) {
            const a = terminalTurns[turns-1];
            need(a.providerFailureCompletedAt ? p.type==='task_complete' && p.last_agent_message==null
              && at<=Date.parse(a.providerFailureCompletedAt) && stableJson(p.error)===stableJson(a.terminalError)
              : a.terminalInterruptedAt ? p.type === "turn_aborted" && p.reason === "interrupted"
              && p.error == null && p.last_agent_message == null && at <= Date.parse(a.terminalInterruptedAt)
              : p.type === "task_complete" && at <= Date.parse(a.ended_at)
                && stableJson(p.error ?? null) === stableJson(a.terminalError), "CLI failed chain terminal/error: "+expected.missionId+':'+a.id);
            if(expected.waitingTurns)need(turns===1 ? typeof p.last_agent_message === "string" && hash(p.last_agent_message)===expected.initialFinalHash
              : a.status !== "FAILED_RECOVERABLE" || p.last_agent_message==null, "CLI waiting repair final binding");
            if(a.candidateFinalHash)need(typeof p.last_agent_message==='string' && hash(p.last_agent_message)===a.candidateFinalHash,
              'CLI repair handoff candidate binding');
            if(expected.waitingVerification && turns===2) {
              // Same MIT acceptance.ts nonce/status/reason/gap protocol, scoped
              // to a single closed, tool-free verifier. Never infer a PASS.
              const m=typeof p.last_agent_message==='string' && /^\s*<ZLP_VERIFY nonce="([a-f0-9]{32})">\s*<RESULT>WAITING_USER<\/RESULT>\s*<REASON_CODE>([A-Za-z0-9_.-]{1,120})<\/REASON_CODE>\s*<GAPS>([\s\S]*?)<\/GAPS>\s*<\/ZLP_VERIFY nonce="\1">\s*$/.exec(p.last_agent_message);
              need(m && m[1]===waitingVerifierNonce && m[2]===expected.waitingVerification.reasonCode
                && stableJson(m[3].trim().split(/\r?\n/).map(v=>v.trim()).filter(Boolean))===stableJson(expected.waitingVerification.gaps)
                && at<=Date.parse(expected.waitingVerification.closedAt), 'CLI waiting verifier decision binding');
            }
            if(a.retainedHandoff) {
              const match=typeof p.last_agent_message==='string' && /^<zhiluopan_codex_agent_loop_handoff>([\s\S]*)<\/zhiluopan_codex_agent_loop_handoff>$/.exec(p.last_agent_message.trim());
              const h=match && JSON.parse(match[1]);
              need(h?.schemaVersion===1 && h.kind===a.retainedHandoff.kind && h.missionId===expected.missionId
                && typeof h.traceId==='string' && h.traceId.trim().length>0 && Array.isArray(h.operationIds)
                && h.operationIds.length<=64 && stableJson([...new Set(h.operationIds)])===stableJson(a.retainedHandoff.operationIds),
                'CLI repair handoff envelope binding');
            }
          }
          if ((!terminalTurns && turns === 2) || expected.missionStatus === "COMPLETED") need(p.type === "task_complete", "CLI completed history aborted");
          if (expected.missionStatus === "CANCELLED"&&!terminalTurns)
            need(p.type === "turn_aborted" && at <= Date.parse(expected.endedAt), "CLI cancelled history not aborted");
          const plans = [...expected.tools.values()].filter(t=>t.nativePlan && (!terminalTurns || t.turnId===turn));
          if (plans.length) {
            if (plans.every(t=>t.nativePlan.succeeded)) {
              need(p.type === "task_complete" && p.error == null
                && plans.every(t=>at<=Date.parse(t.nativePlan.endedAt)), "CLI successful native plan terminal");
            } else if (plans.every(t=>t.nativePlan.authTerminalError)) {
              need(p.type === "task_complete" && p.last_agent_message == null
                && plans.every(t=>!t.nativePlan.legacy && !t.nativePlan.succeeded
                  && at<=Date.parse(t.nativePlan.endedAt) && stableJson(p.error)===stableJson(t.nativePlan.authTerminalError)),
                "CLI authenticated-failure native plan terminal");
            } else {
              const legacy = plans.some(t=>t.nativePlan.legacy);
              need(plans.every(t=>!t.nativePlan.succeeded) && p.type === "task_complete" && at <= Date.parse(expected.endedAt)
                && stableJson(p.error) === stableJson({message:"stream disconnected before completion: "
                  + (legacy ? "App Server side-effect operation requires an exact Approval" : "Invalid operation transition: FAILED -> COMPLETED"),
                  codex_error_info:"other"}), "CLI native plan terminal/error");
            }
          }
          const failures = [...expected.tools.values()].filter(t=>t.failed && !t.failed.rawPassthrough);
          if (failures.length) need(failures.length === 1 && p.type === "task_complete"
            && at >= Date.parse(failures[0].failed.uiCompletedAt) && at <= Date.parse(expected.endedAt)
            && stableJson(p.error) === stableJson({message:"stream disconnected before completion: Invalid operation transition: FAILED -> COMPLETED",
              codex_error_info:"other"}), "CLI failed read-only terminal/error");
          const turnPatches=(expected.ordinaryCompletedTurns ?? expected.completedTurns ?? expected.waitingTurns ?? expected.failedRepairTurns ?? expected.retainedCodexTurns)?patches.filter(t=>t.turnId===turn):patches;
          if (turnPatches.length) need(turnPatches.every(t=>[...expected.tools].some(([id,v])=>v===t&&patchEnds.has(id)))
            && turnPatches.every(({nativePatch:n})=>
            at <= Date.parse(n.terminalAt) && (n.completed
              ? (n.interrupted ? p.type==='turn_aborted' && p.reason==='interrupted' : p.type === "task_complete")
                && at >= Date.parse(n.uiCompletedAt) && stableJson(p.error ?? null) === stableJson(n.terminalError)
                && (n.finalMessageSha256 === null || typeof p.last_agent_message === "string" && hash(p.last_agent_message) === n.finalMessageSha256)
              : p.type === "turn_aborted" && p.reason === "interrupted" && p.error == null)), "CLI native patch terminal binding");
          terminal = true;
        } else if (p.type === "patch_apply_end") {
          const n = expected.tools.get(p.call_id)?.nativePatch;
          need(turn && !terminal && n && n.turnId===turn && p.turn_id === turn && calls.has(p.call_id)
            && !patchEnds.has(p.call_id) && !results.has(p.call_id)
            && at >= Date.parse(n.uiStartedAt) && at <= Date.parse(n.completed ? n.completedAt : n.terminalAt)
            && p.success === true && p.status === "completed" && p.stderr === "" && p.stdout === n.stdout
            && (n.anchorCallId===null || patchEnds.has(n.anchorCallId) && results.has(n.anchorCallId))
            && stableJson(p.changes) === stableJson(Object.fromEntries(n.files.map(f=>[f.file,n.kind!=="add"
              ?{type:"update",unified_diff:n.kind==='update'?f.diff:"",move_path:null}:{type:"add",content:f.content}]))), "CLI native patch effect binding");
          patchEnds.set(p.call_id,at);
        } else if (p.type === "thread_settings_applied") {
          need(terminal && !settings && (terminalTurns ? turns < terminalTurns.length
            : turns === 1 && expected.verifier), "unexpected CLI settings change"); settings = true;
        } else need(turn && !terminal && ["user_message", "agent_message", "token_count"].includes(p.type), "unsupported CLI event");
      } else if (record.type === "response_item") {
        need(turn && !terminal, "CLI response outside turn");
        if(['tool_search_call','tool_search_output'].includes(p.type)) {
          const a=terminalTurns?.[turns-1],isCall=p.type==='tool_search_call';
          const allowed=['type','id','call_id','status','execution','internal_chat_message_metadata_passthrough',isCall?'arguments':'tools'];
          need(a && ['codex','verify-gap-repair','codex-agent-loop-handoff'].includes(a.component)
            && a.codex_turn_id===turn && at>=Date.parse(a.started_at) && at<=Date.parse(a.ended_at)
            && stableJson(p.internal_chat_message_metadata_passthrough)===stableJson({turn_id:turn})
            && p.status==='completed' && p.execution==='client' && Object.keys(p).every(k=>allowed.includes(k))
            && typeof p.call_id==='string' && /^[A-Za-z0-9_-]{1,256}$/.test(p.call_id)
            && !expected.tools.has(p.call_id) && timeoutCalls.size===0
            && typeof p.id==='string' && /^[A-Za-z0-9_-]{1,256}$/.test(p.id) && !searchItemIds.has(p.id),
            'CLI client search identity/turn binding');
          searchItemIds.add(p.id);
          if(isCall) {
            const args=p.arguments;
            need(!searchCalls.has(p.call_id) && searchCalls.size<64 && args && typeof args==='object' && !Array.isArray(args)
              && Object.keys(args).every(k=>['query','limit'].includes(k)) && typeof args.query==='string'
              && args.query.trim().length>0 && Buffer.byteLength(args.query,'utf8')<=8192
              && (!Object.hasOwn(args,'limit') || Number.isSafeInteger(args.limit) && args.limit>0 && args.limit<=64),
              'CLI client search call arguments/duplicate');
            searchCalls.set(p.call_id,turn);
          } else {
            need(searchCalls.get(p.call_id)===turn && !searchResults.has(p.call_id),'CLI client search output pair');
            inspectClientSearchDefinitions(p.tools);searchResults.add(p.call_id);
          }
          continue;
        }
        if(expected.waitingVerification && turns===2 && p.type==='message' && p.role==='user') {
          const body=(p.content??[]).filter(c=>c.type==='input_text').map(c=>c.text).join('\n');
          const frames=[...body.matchAll(/<ZLP_VERIFY nonce="([a-f0-9]{32})">/g)];
          if(frames.length) {
            need(frames.length===1 && waitingVerifierNonce===null && body.includes(`</ZLP_VERIFY nonce="${frames[0][1]}">`),
              'CLI waiting verifier request nonce');waitingVerifierNonce=frames[0][1];
          }
        }
        if (p.type !== "message") {
          const tool = expected.tools.get(p.call_id);
          need(tool && ((expected.ordinaryCompletedTurns ?? expected.completedTurns ?? expected.waitingTurns ?? expected.failedRepairTurns ?? expected.retainedCodexTurns ?? expected.initialFailedTurns) ? tool.turnId===turn
            && p.internal_chat_message_metadata_passthrough?.turn_id===turn && p.namespace==null
            : turns === 1), "CLI tool or unsupported response");
          if(pendingCwds.has(p.call_id)) {
            const context=contextCwds.get(turn),n=pendingCwds.get(p.call_id);
            need(context && context.at<=at && key(context.cwd)===key(n.cwd), 'CLI native history prior context missing');
          }
          if (tool.preApprovalArgumentFailure) {
            const f=tool.preApprovalArgumentFailure;
            need(timeoutCalls.size===0 && at>=Date.parse(f.createdAt) && at<=Date.parse(f.terminalAt)
              && p.status==null,'CLI pre-approval argument chronology/status');
            if(p.type==='function_call') {
              need(!calls.has(p.call_id) && p.name===tool.name && typeof p.arguments==='string'
                && stableJson(JSON.parse(p.arguments))===tool.input,'CLI pre-approval argument call binding');calls.add(p.call_id);
            } else {
              const m=typeof p.output==='string' && /^failed to parse function arguments: invalid type: string "([0-9]{1,20})", expected u64 at line [1-9][0-9]* column [1-9][0-9]*$/.exec(p.output);
              need(p.type==='function_call_output' && calls.has(p.call_id) && !results.has(p.call_id)
                && m && m[1]===f.timeout,'CLI pre-approval argument rejection binding');
              results.add(p.call_id);f.rawResultSha256=hash(p.output);
            }
          } else if (tool.retainedUnknown) {
            const u=tool.retainedUnknown;
            need(timeoutCalls.size===0 && p.namespace==null
              && p.internal_chat_message_metadata_passthrough?.turn_id===tool.turnId
              && at>=Date.parse(u.createdAt) && at<=Date.parse(u.terminalAt),'CLI retained unknown turn/chronology');
            if(u.origin==='ABANDONED_APPROVAL_INITIAL_FAILURE') {
              // Do not manufacture a result or terminal event. The immutable
              // captured tail is accepted only as an unresolved historical call
              // after its exact durable Approval was abandoned, not sent.
              need(expected.initialFailedTurns?.length===1 && turns===1 && calls.size===results.size
                && p.type==='function_call' && !calls.has(p.call_id) && p.name===tool.name
                && typeof p.arguments==='string' && stableJson(JSON.parse(p.arguments))===tool.input
                && at<=Date.parse(u.correlatedAt) && at<=Date.parse(u.approvalRequestedAt),
              'CLI abandoned approval tail binding');
              calls.add(p.call_id);abandonedTail=u;
            } else if(p.type==='function_call') {
              need(!calls.has(p.call_id) && p.name===tool.name && typeof p.arguments==='string'
                && (!u.revisionPredecessorCalls || u.revisionPredecessorCalls.every(id=>results.has(id)))
                && stableJson(JSON.parse(p.arguments))===tool.input && at<=Date.parse(u.correlatedAt),
              'CLI retained unknown call binding');calls.add(p.call_id);
            } else {
              // These are uncommitted observations only. Neither error text nor
              // exit code settles side effects or establishes the interrupt actor.
              const observation=typeof p.output==='string' && /^Exit code: (-?(?:0|[1-9]\d*))\r?\nWall time: \d+(?:\.\d+)? seconds\r?\nOutput:\r?\n[\s\S]*$/.exec(p.output);
              const retainedRepairResult=u.origin==='INTERRUPTED_REPAIR' && observation && Number.isSafeInteger(Number(observation[1]));
              need(p.type==='function_call_output' && calls.has(p.call_id) && !results.has(p.call_id)
                && at>=Date.parse(u.uiStartedAt) && typeof p.output==='string'
                && (/^Wall time: \d+(?:\.\d+)? seconds\r?\naborted by user$/.test(p.output)
                  || retainedRepairResult
                  || /^Exit code: (?:-[1-9]\d*|[1-9]\d*)\r?\nWall time: \d+(?:\.\d+)? seconds\r?\nOutput:\r?\n$/.test(p.output)),
              'CLI retained unknown observation binding');results.add(p.call_id);
              // A successful CLI observation whose ingress failed is still not a
              // committed Operation result. Keep its provenance, never synthesize
              // output_json, COMPLETED, no-effect proof, or replay permission.
              if(retainedRepairResult)u.cliObservation={sha256:hash(p.output),reportedExitCode:Number(observation[1]),committed:false};
            }
          } else if (tool.nativePatch) {
            const n = tool.nativePatch;
            // Native CLI calls can precede the local retrospective prepare by
            // milliseconds. Only a fully committed patch may use the bound
            // attempt start; result/end-event and uncommitted checks stay exact.
            const earliest = n.completed && p.type === 'custom_tool_call' ? n.startedAt : n.createdAt;
            need(timeoutCalls.size === 0 && p.namespace == null
              && p.internal_chat_message_metadata_passthrough?.turn_id === n.turnId
              && at >= Date.parse(earliest) && at <= Date.parse(n.terminalAt), "CLI native patch turn/chronology");
            if (p.type === "custom_tool_call") {
              need(!calls.has(p.call_id) && p.name === "apply_patch" && p.status === "completed" && p.input === tool.input
                && (n.anchorCallId===null || results.has(n.anchorCallId))
                && at <= Date.parse(n.correlatedAt), "CLI native patch call binding");calls.add(p.call_id);
            } else {
              need(p.type === "custom_tool_call_output" && calls.has(p.call_id) && !results.has(p.call_id)
                && patchEnds.has(p.call_id) && at >= patchEnds.get(p.call_id)
                // App Server commits the end event independently of CLI JSONL
                // recording (observed result arrives 1 ms after that commit).
                // The exact output/end event and ended turn above still bind it.
                && cliOutputMatches(p.output,n.stdout,0,false), "CLI native patch result binding");results.add(p.call_id);
            }
          } else if (tool.denied?.timeout) {
            const d = tool.denied;
            need(p.type === "function_call" && p.name === "shell_command" && p.namespace == null
              && turn===d.turnId && p.internal_chat_message_metadata_passthrough?.turn_id === d.turnId
              && typeof p.arguments === "string" && stableJson(JSON.parse(p.arguments)) === tool.input
              && !calls.has(p.call_id) && timeoutCalls.size === 0 && calls.size === results.size
              && dated(d.startedAt) && at >= Date.parse(d.startedAt) && at <= Date.parse(d.requestedAt), "CLI timeout call/result contradiction");
            calls.add(p.call_id);timeoutCalls.add(p.call_id);
          } else if (tool.failed) {
            const f = tool.failed;
            need(timeoutCalls.size === 0 && p.namespace == null
              && p.internal_chat_message_metadata_passthrough?.turn_id === (f.rawPassthrough?tool.turnId:expected.turnId), "CLI failed read-only turn/namespace");
            if (p.type === "function_call") {
              need(!calls.has(p.call_id) && p.name === tool.name && typeof p.arguments === "string"
                && (!f.revisionPredecessorCalls || f.revisionPredecessorCalls.every(id=>results.has(id)))
                && stableJson(JSON.parse(p.arguments)) === tool.input && at >= Date.parse(f.nativeCommitted?f.startedAt:f.createdAt)
                && at <= Date.parse(f.dispatchStartedAt), "CLI failed read-only call: "+p.call_id);calls.add(p.call_id);
            } else {
              need(p.type === "function_call_output" && calls.has(p.call_id) && !results.has(p.call_id)
                && at >= Date.parse(f.dispatchedAt) && at <= Date.parse(f.nativeCommitted?f.terminalAt:f.settledAt)
                && (!f.rawPassthrough || at>=Date.parse(f.uiStartedAt))
                && cliOutputMatches(p.output,tool.output,f.exitCode,false), "CLI failed read-only result: "+p.call_id);results.add(p.call_id);
            }
          } else if (tool.nativeCommand) {
            const n=tool.nativeCommand;
            need(timeoutCalls.size===0 && p.namespace==null && p.internal_chat_message_metadata_passthrough?.turn_id===n.turnId
              // Native end-event ingestion and CLI result recording are distinct
              // streams. Bind both to the verified ended turn, not the database
              // commit instant; preserve call/result identity and exact output.
              && at>=Date.parse(n.startedAt) && at<=Date.parse(n.endedAt),'CLI native command turn/chronology: '+n.operationId+':'+p.type);
            if(p.type==='function_call') {
              need(!calls.has(p.call_id) && (!n.revisionPredecessorCalls || n.revisionPredecessorCalls.every(id=>results.has(id)))
                && p.name===tool.name && typeof p.arguments==='string'
                && stableJson(JSON.parse(p.arguments))===tool.input && at<=Date.parse(n.correlatedAt),'CLI native command call');calls.add(p.call_id);
            } else {
              need(p.type==='function_call_output' && calls.has(p.call_id) && !results.has(p.call_id)
                // Reuse the existing bounded Codex display-abbreviation check;
                // the full durable result hash, checkpoints and UI were checked above.
                && at>=Date.parse(n.uiStartedAt) && cliOutputMatches(p.output,tool.output,0,true),'CLI native command result');results.add(p.call_id);
            }
          } else if (tool.approvedCommand) {
            const a=tool.approvedCommand;
            need(timeoutCalls.size===0 && p.status==null && at>=Date.parse(a.createdAt) && at<=Date.parse(a.endedAt),
              'CLI approved command chronology');
            if(p.type==='function_call') {
              need(!calls.has(p.call_id) && p.name===tool.name && typeof p.arguments==='string'
                && stableJson(JSON.parse(p.arguments))===tool.input && at<=Date.parse(a.correlatedAt),
              'CLI approved command call');calls.add(p.call_id);
            } else {
              need(p.type==='function_call_output' && calls.has(p.call_id) && !results.has(p.call_id)
                && at>=Date.parse(a.responseSentAt) && cliOutputMatches(p.output,tool.output,a.exitCode??0,false),
              'CLI approved command result');results.add(p.call_id);
            }
          } else if (tool.nativePlan || tool.nativeGoal) {
            need(timeoutCalls.size === 0, "CLI tool after timeout cancellation");
            const n = tool.nativePlan ?? tool.nativeGoal;
            if(tool.nativeGoal) need(turn === n.turnId && p.namespace == null, "CLI native goal turn/namespace");
            need(p.internal_chat_message_metadata_passthrough?.turn_id === n.turnId
              // Native CLI production precedes persistToolOutputs ingestion.
              // The verified successful turn bounds that observation; the exact
              // call ID, arguments, result and durable checkpoint remain required.
              && at >= Date.parse(n.succeeded ? n.startedAt : n.createdAt) && at <= Date.parse(n.endedAt)
              && (n.completedAt === null || at <= Date.parse(n.completedAt)), "CLI native plan turn/chronology");
            if (p.type === "function_call") {
              need(!calls.has(p.call_id) && p.name === tool.name && p.namespace == null
                && typeof p.arguments === "string" && stableJson(JSON.parse(p.arguments)) === tool.input, "CLI native plan call");
              calls.add(p.call_id);
            } else {
              need(p.type === "function_call_output" && calls.has(p.call_id) && !results.has(p.call_id)
                && p.output === (tool.nativeGoal ? tool.output : "Plan updated"), "CLI native plan result");results.add(p.call_id);
            }
          } else if (tool.denied) {
            need(timeoutCalls.size === 0, "CLI tool after timeout cancellation");
            const d = tool.denied, callType = d.patch ? "custom_tool_call" : "function_call";
            if (p.type === callType) {
              need(!calls.has(p.call_id) && p.name === tool.name
                && (!d.revision || at>=Date.parse(d.createdAt) && d.revisionPredecessorCalls.every(id=>results.has(id)))
                && (d.patch ? p.input === tool.input : typeof p.arguments === "string" && stableJson(JSON.parse(p.arguments)) === tool.input)
                && at <= Date.parse(d.requestedAt), "CLI denied call mismatch/duplicate");
              calls.add(p.call_id);
              if(d.abandoned&&!d.patch) {
                need(p.namespace==null&&p.internal_chat_message_metadata_passthrough?.turn_id===d.turnId
                  &&turn===d.turnId&&calls.size===results.size+1,'CLI abandoned command lineage');
                abandonedCommands.add(p.call_id);
              }
            } else {
              need(p.type === (d.patch ? "custom_tool_call_output" : "function_call_output")
                && calls.has(p.call_id) && !results.has(p.call_id) && typeof p.output === "string"
                && (d.abandoned ? /^aborted by user after \d+(?:\.\d+)?s$/.test(p.output)
                  : p.output === "exec command rejected by user" && at >= Date.parse(d.responseSentAt))
                && at >= Date.parse(d.requestedAt) && at <= Date.parse(expected.endedAt), "CLI denied result mismatch/duplicate");
              results.add(p.call_id);
              abandonedCommands.delete(p.call_id);
            }
          } else if (p.type === "function_call") {
            need(timeoutCalls.size === 0, "CLI tool after timeout cancellation");
            need(!calls.has(p.call_id) && p.name === tool.name && typeof p.arguments === "string"
              && stableJson(JSON.parse(p.arguments)) === tool.input, "CLI call mismatch/duplicate");
            calls.add(p.call_id);
          } else {
            need(p.type === "function_call_output" && calls.has(p.call_id) && !results.has(p.call_id)
              && cliOutputMatches(p.output, tool.output), "CLI result mismatch/duplicate"); results.add(p.call_id);
          }
        }
      } else {
        need(turn && !terminal && ["world_state", "turn_context"].includes(record.type), "unsupported CLI record");
        if (record.type === "turn_context") {
          need(p.turn_id === turn, "CLI context turn mismatch");
          if(unstarted) {
            need(!unstartedContext && turn===unstarted.turnId && typeof p.cwd==='string' && path.isAbsolute(p.cwd)
              && key(p.cwd)===key(unstarted.cwd) && at<=Date.parse(unstarted.createdAt), 'CLI unstarted revision turn cwd');
            unstartedContext=true;
          }
          const wanted=[...pendingCwds].filter(([id])=>expected.tools.get(id).turnId===turn);
          if(wanted.length) {
            need(!contextCwds.has(turn) && typeof p.cwd==='string' && path.isAbsolute(p.cwd)
              && wanted.every(([id,n])=>!calls.has(id) && key(n.cwd)===key(p.cwd)), 'CLI native history turn cwd binding');
            contextCwds.set(turn,{cwd:p.cwd,at});
          }
        }
      }
    }
  }
  const missingTerminal=abandonedTail && !terminal && turns===1 && expected.initialFailedTurns?.length===1
    && expected.missionStatus==='WAITING_USER' && expected.attemptStatus==='FAILED_RECOVERABLE'
    && timeoutCalls.size===0;
  need(meta && (terminal || missingTerminal) && turns === (terminalTurns ? terminalTurns.length : expected.verifier ? 2 : 1)
    && calls.size === expected.tools.size && results.size + timeoutCalls.size + abandonedCommands.size + (missingTerminal?1:0) === expected.tools.size
    && searchCalls.size===searchResults.size, "CLI terminal/tool coverage missing");
  if(missingTerminal)abandonedTail.historicalCliTerminal='MISSING';
  const currentPatchFiles=new Map();
  for (const [callId,{nativePatch:n}] of [...expected.tools].filter(([,t])=>t.nativePatch)) {
    for(const f of n.files){
      const prior=currentPatchFiles.get(key(f.file));
      if(n.kind==='update')need(prior && n.anchorCallId===prior.callId && f.beforeContent===prior.f.content,
        'native update final predecessor chain');
      else if(prior)need(n.kind==='noop-update' && prior.f.content===f.content,'native patch unproven overwrite');
      currentPatchFiles.set(key(f.file),{callId,n,f});
    }
  }
  for (const {n,f} of currentPatchFiles.values()) {
    let parent = n.cwd;ordinary(parent,true);
    for (const part of f.segments.slice(0,-1)) { parent=path.join(parent,part);ordinary(parent,true); }
    need(ordinary(f.file).size <= 2n*1024n*1024n, "native patch current file too large");
    const current = bytes(f.file);
    need(current.equals(Buffer.from(f.content,"utf8")), "native patch current effect differs");
    effects.push({path:key(f.file),sha256:hash(current)});
  }
  for(const t of expected.tools.values()) {
    const n=t.failed?.nativeFileEffect;if(!n)continue;
    need([...expected.tools.values()].some(v=>v.nativeCommand?.partialEffectReadOf===n.operationId),
      'native partial effect completed read missing');
    let parent=n.cwd;ordinary(parent,true);
    for(const part of n.segments.slice(0,-1)){parent=path.join(parent,part);ordinary(parent,true);}
    need(ordinary(n.file).size<=2n*1024n*1024n,'native partial effect current file too large');
    const current=bytes(n.file);
    need(current.equals(Buffer.from(n.content,'utf8')),'native partial effect current bytes differ');
    effects.push({path:key(n.file),sha256:hash(current)});
  }
  const literalWrites=[...expected.tools.values()].map(t=>t.nativeCommand?.completedLiteralWrite).filter(Boolean);
  for(const n of literalWrites) {
    // All native/UI/CLI/terminal/context checks have passed before observing
    // files. Multiple known writers need a separate predecessor proof.
    need(literalWrites.filter(v=>key(v.file)===key(n.file)).length===1
      && !currentPatchFiles.has(key(n.file))
      && ![...expected.tools.values()].some(t=>t.failed?.nativeFileEffect && key(t.failed.nativeFileEffect.file)===key(n.file)),
    'native completed literal write conflicting effect');
    let parent=n.cwd;ordinary(parent,true);
    for(const part of n.segments.slice(0,-1)){parent=path.join(parent,part);ordinary(parent,true);}
    need(ordinary(n.file).size<=2n*1024n*1024n,'native completed literal write file too large');
    const current=bytes(n.file);
    need(current.equals(Buffer.from(n.content,'utf8')),'native completed literal write bytes differ');
    effects.push({path:key(n.file),sha256:hash(current)});
  }
  return effects;
}

// Real SQLite read-only transactions; never construct Workbench or Codex here.
// SQLite can create WAL/SHM sidecars even for a read-only connection. Query a
// private disposable copy of the observed database AND WAL, not the originals.
// Source bytes must still match after inspection; the copy is not an authority.
// SHM is rebuilt for the copy, never read or changed in the source directory.
// A populated document workspace is not an unused workspace. Admit only a
// snapshot that the ordinary Workbench startup will leave dormant. This checks
// current recovery eligibility, not whether historical tasks were successful.
// The existing process/port/single-instance and double-snapshot gates still run.
function inspectDormantDocuments(db, counts, workbenchRoot, fingerprints) {
  const { QUERIES } = require("./recovery-checkpoint-reader.cjs");
  for (const [name, sql] of Object.entries(QUERIES)) {
    if (name !== "dispatchUnsettled") need(db.prepare(sql).get().n === 0, `document recovery pending: ${name}`);
  }
  const zero = (sql, reason) => need(db.prepare(sql).get().n === 0, reason);
  zero("SELECT count(*) n FROM conversations WHERE status NOT IN ('idle','error') OR status IS NULL", "document conversation active");
  zero(`SELECT count(*) n FROM missions m LEFT JOIN mission_controls c ON c.mission_id=m.id
    WHERE m.status NOT IN ('COMPLETED','FAILED_TERMINAL','CANCELLED','WAITING_USER','QUEUED')
    AND NOT (m.status IN ('RUNNING','RECOVERING','VERIFYING') AND c.paused=1 AND c.pause_requested=0)`, "document mission active");
  zero("SELECT count(*) n FROM mission_controls WHERE pause_requested!=0 OR paused!=1 OR resume_phase NOT IN ('RUNNING','RECOVERING','VERIFYING') OR resume_phase IS NULL", "document pause incomplete");
  zero(`SELECT count(*) n FROM mission_attempts WHERE status NOT IN ('SUCCEEDED','FAILED_RECOVERABLE','INTERRUPTED')
    OR ended_at IS NULL OR datetime(ended_at) IS NULL OR datetime(started_at) IS NULL OR datetime(ended_at)<datetime(started_at)`, "document attempt not ended");
  zero(`SELECT count(*) n FROM mission_operations o LEFT JOIN mission_attempts a ON a.id=o.attempt_id
    LEFT JOIN missions m ON m.id=o.mission_id WHERE a.id IS NULL OR m.id IS NULL OR a.mission_id!=m.id
    OR o.status NOT IN ('PREPARED','COMPLETED','FAILED','CANCELLED','UNKNOWN')`, "document operation live or unbound");
  zero(`SELECT count(*) n FROM mission_steps s LEFT JOIN missions m ON m.id=s.mission_id
    LEFT JOIN mission_controls c ON c.mission_id=m.id WHERE m.id IS NULL
    OR (s.status NOT IN ('COMPLETED','FAILED','CANCELLED','WAITING_USER') AND COALESCE(c.paused,0)!=1)`, "document step active");
  for (const table of ["mission_attempts","mission_operations","mission_steps","mission_controls"])
    zero(`SELECT count(*) n FROM ${table} x JOIN missions m ON m.id=x.mission_id WHERE m.status='QUEUED'`, "queued document mission has execution history");
  for (const table of ["missions","mission_thread_leases"])
    zero(`SELECT count(*) n FROM ${table} WHERE lease_expires_at IS NOT NULL AND datetime(lease_expires_at) IS NULL`, "invalid document lease date");
  // Same inactive-owner selection as DurableWorkTurnCoordinator.recoverOnStartup.
  // Do not settle an old ACKNOWLEDGED/UNKNOWN row just to make startup succeed.
  const retainedDispatches=[];
  for (const d of db.prepare("SELECT * FROM dispatch_attempts WHERE state!='SETTLED'").all()) {
    const owners=db.prepare(`SELECT m.id,m.status,c.paused FROM work_turn_sequences q
      JOIN missions m ON m.id=q.workflow_run_id LEFT JOIN mission_controls c ON c.mission_id=m.id
      WHERE q.thread_id=? AND q.acceptance_lineage_id=?`).all(d.thread_id,d.acceptance_lineage_id);
    need(owners.length===1 && (['COMPLETED','FAILED_TERMINAL','CANCELLED','WAITING_USER'].includes(owners[0].status)
      || owners[0].paused===1), "unsettled document dispatch owner is not inactive");
    need(['PREPARED','DISPATCHING','ACKNOWLEDGED','AMBIGUOUS','TERMINAL'].includes(d.state), "unknown document dispatch state");
    retainedDispatches.push({dispatchId:d.id,missionId:owners[0].id,state:d.state,replayAllowed:false});
  }
  zero(`SELECT count(*) n FROM round_one_completion_authority a LEFT JOIN work_turn_sequences q ON q.id=a.sequence_id
    LEFT JOIN missions m ON m.id=q.workflow_run_id LEFT JOIN mission_controls c ON c.mission_id=m.id
    WHERE m.id IS NULL OR (m.status NOT IN ('COMPLETED','FAILED_TERMINAL','CANCELLED','WAITING_USER') AND COALESCE(c.paused,0)!=1)`, "document startup barrier owner active");
  const retainedUnknownOperations=db.prepare(`SELECT o.id operationId,o.mission_id missionId,o.status,o.safety_class safetyClass
    FROM mission_operations o WHERE o.status IN ('PREPARED','UNKNOWN') ORDER BY o.id`).all()
    .map(r=>({...r,disposition:'UNRESOLVED_NOT_REPLAYABLE',noEffectsProven:false}));
  const links=db.prepare("SELECT conversation_id,codex_thread_id,rollout_path,cli_version,imported FROM session_links").all();
  need(new Set(links.map(r=>r.codex_thread_id)).size===links.length, "duplicate document CLI thread");
  for(const l of links)need(l.cli_version==='0.146.1' && l.imported===0 && l.codex_thread_id
    && db.prepare('SELECT count(*) n FROM mission_attempts a JOIN missions m ON m.id=a.mission_id WHERE a.codex_thread_id=? AND m.conversation_id=?').get(l.codex_thread_id,l.conversation_id).n>0,
  "unbound document session");
  zero(`SELECT count(*) n FROM mission_attempts a JOIN missions m ON m.id=a.mission_id
    LEFT JOIN session_links l ON l.conversation_id=m.conversation_id AND l.codex_thread_id=a.codex_thread_id
    WHERE l.conversation_id IS NULL`, "unbound document attempt thread");
  const expected=new Map(),required=new Set();
  for(const [table,dir,column]of [['artifacts','artifacts','absolute_path'],['attachments','attachments','stored_path']]) {
    const base=path.join(workbenchRoot,dir);
    for(const r of db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()) {
      need((table==='artifacts'?['ready','failed','removed']:['ready','failed']).includes(r.status), "document file is not terminal");
      if(table==='attachments')need(r.upload_state===null||r.upload_state==='stored', "document upload not settled");
      const target=r[column],owner=path.join(base,r.conversation_id,r.id);
      need(typeof target==='string'&&path.isAbsolute(target)&&path.basename(r.conversation_id)===r.conversation_id
        && path.basename(r.id)===r.id&&key(path.dirname(target))===key(owner)&&path.basename(target)===r.filename,
      "document managed path is not bound");
      need(!expected.has(key(target)),"duplicate document managed path");expected.set(key(target),r);
      if(r.status==='ready') {
        need(Number.isSafeInteger(r.size_bytes)&&r.size_bytes>0&&/^[a-f0-9]{64}$/.test(r.sha256),"document ready metadata missing");
        if(table==='artifacts')need(r.verification_status==='passed',"document ready artifact not verified");
        required.add(key(target));
      }
    }
    fingerprints.push(emptyDirectory(base,(file,value)=>{
      const row=expected.get(key(file));
      // Ordinary ArtifactService removes non-ready sidecars on startup. Reject
      // them here so this restart path cannot silently discard retained files.
      need(row && row.status==='ready',"unregistered or non-ready document storage file");
      if(row?.status==='ready') {
        need(value.length===row.size_bytes&&hash(value)===row.sha256,"document ready bytes changed");
        required.delete(key(file));
      }
    }));
  }
  need(required.size===0,"document ready file missing");
  return {links,retainedDispatches,retainedUnknownOperations};
}

function inspectUnusedStorage({ workbenchRoot, codexHome }) {
  const { DatabaseSync } = require("node:sqlite");
  const { TABLES, META } = require("./recovery-checkpoint.cjs");
  const summaries = [], fingerprints = [];
  let dormant = [], journal, documents=null;
  const read = (file, expected, permitted, inspect) => {
    ordinary(path.dirname(file), true);
    const before = [bytes(file), optional(`${file}-wal`)];
    const snapshotRoot = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-readonly-"));
    const snapshotFile = path.join(snapshotRoot, "source.sqlite");
    let db;
    try {
      ordinary(snapshotRoot, true);
      fs.writeFileSync(snapshotFile, before[0], { flag: "wx" });
      if (before[1] !== null) fs.writeFileSync(`${snapshotFile}-wal`, before[1], { flag: "wx" });
      db = new DatabaseSync(snapshotFile, { readOnly: true });
      db.exec("PRAGMA query_only=ON; BEGIN");
      need(db.prepare("PRAGMA query_only").get().query_only === 1, "database is not query-only");
      const integrity = db.prepare("PRAGMA integrity_check").all();
      need(integrity.length === 1 && integrity[0].integrity_check === "ok"
        && db.prepare("PRAGMA foreign_key_check").all().length === 0, "database integrity");
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
      need(tables.join() === [...expected].sort().join(), "unsupported database schema");
      const counts = {};
      for (const table of tables) {
        need(/^[a-z_0-9]+$/.test(table), "invalid table name");
        counts[table] = db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
        if (!permitted.includes(table) && !(path.basename(file)==='workbench.sqlite' && ['artifacts','attachments'].includes(table)))
          need(counts[table] === 0, `non-empty ${table}`);
      }
      inspect?.(db, counts);
      summaries.push({ database: path.basename(file), counts });
      db.exec("COMMIT");
    } finally {
      try { db?.close(); } finally {
        // Only these files can be created by this observation; no recursive
        // deletion and no cleanup of any source or historical evidence path.
        for (const target of [`${snapshotFile}-shm`, `${snapshotFile}-wal`, snapshotFile]) {
          try { ordinary(target); fs.unlinkSync(target); } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        fs.rmdirSync(snapshotRoot);
      }
    }
    const after = [bytes(file), optional(`${file}-wal`)];
    need(before.every((v, i) => v === null ? after[i] === null : after[i]?.equals(v)), "database/WAL changed");
    fingerprints.push(...after.map(v => v === null ? null : hash(v)));
  };
  read(path.join(workbenchRoot, "workbench.sqlite"), TABLES, DORMANT_TABLES, (db, counts) => {
    const metadata = Object.fromEntries(db.prepare("SELECT key,value FROM workbench_meta").all().map(r => [r.key, r.value]));
    const versions = { ...META, attachment_upload_schema_version: "1" };
    need(Object.keys(metadata).sort().join() === [...Object.keys(versions), "new_conversation_cwd"].sort().join()
      && Object.entries(versions).every(([k, v]) => metadata[k] === v), "unsupported metadata");
    journal = optional(path.join(workbenchRoot, "mission-recovery.jsonl"));
    if (counts.artifacts>0 || counts.attachments>0) {
      documents=inspectDormantDocuments(db,counts,workbenchRoot,fingerprints);
      if(counts.mission_checkpoints>0)need(inspectDormantJournal(db,counts,journal)===0,"document journal not fully projected");
      else need(journal===null||journal.length===0,"unexpected document journal");
      dormant=documents.links.map(l=>({threadId:l.codex_thread_id,rolloutPath:l.rollout_path}));
    } else if (counts.dispatch_attempts > 0) dormant = inspectDormantHistory(db, counts, journal);
    else {
      for (const table of DORMANT_TABLES.filter(t => !["conversations", "workbench_meta"].includes(t))) {
        need(counts[table] === 0, `non-empty ${table}`);
      }
      need(db.prepare("SELECT count(*) n FROM conversations WHERE status != 'idle' OR status IS NULL").get().n === 0,
        "conversation is not idle");
      need(journal === null || journal.length === 0, "journal has history");
    }
  });
  if(!documents)for (const name of ["artifacts", "attachments"]) fingerprints.push(emptyDirectory(path.join(workbenchRoot, name)));
  fingerprints.push(journal === null ? null : hash(journal));
  const schemas = {
    "state_5.sqlite": ["_sqlx_migrations", "backfill_state", "external_agent_config_imports", "remote_control_enrollments", "thread_dynamic_tools", "thread_spawn_edges", "threads"],
    "goals_1.sqlite": ["_sqlx_migrations", "thread_goal_continuation_deferrals", "thread_goals"],
    "memories_1.sqlite": ["_sqlx_migrations", "jobs", "stage1_outputs"],
  };
  const expectedRollouts = new Map();
  // Fixed Codex can store a Windows extended-length path for the same local
  // session. Normalize BOTH sides for containment/identity; actual files still
  // pass ordinary() while walking only the configured sessions directory.
  const rolloutKey = file => key(path.toNamespacedPath(path.resolve(file)));
  for (const [name, schema] of Object.entries(schemas)) read(path.join(codexHome, name), schema,
    ["_sqlx_migrations", "backfill_state", ...(name === "state_5.sqlite" && dormant.length ? ["threads"] : [])],
    name === "state_5.sqlite" && dormant.length ? db => {
      const threads = db.prepare("SELECT id,rollout_path FROM threads").all();
      need(threads.length === new Set(dormant.map(r=>r.threadId)).size, "unbound CLI thread");
      for (const thread of threads) {
        const expected = dormant.filter(r => r.threadId === thread.id);
        need(expected.length>0 && typeof thread.rollout_path === "string" && path.isAbsolute(thread.rollout_path), "CLI rollout binding");
        const relative = path.relative(path.toNamespacedPath(path.join(codexHome, "sessions")), path.toNamespacedPath(thread.rollout_path));
        need(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
          && !expectedRollouts.has(rolloutKey(thread.rollout_path)), "CLI rollout scope");
        need(expected.every(r=>r.rolloutPath === null || rolloutKey(r.rolloutPath) === rolloutKey(thread.rollout_path)), "CLI rollout path mismatch");
        expectedRollouts.set(rolloutKey(thread.rollout_path), expected);
      }
    } : undefined);
  const observed = new Set();
  fingerprints.push(emptyDirectory(path.join(codexHome, "sessions"), dormant.length ? (file, value) => {
    const expected = expectedRollouts.get(rolloutKey(file)); need(expected, "unbound CLI rollout");
    if(!documents)fingerprints.push(hash(JSON.stringify(inspectThreadRollout(value, expected))));
    else {
      const first=JSON.parse(value.toString('utf8').split(/\r?\n/,1)[0]);
      need(first.type==='session_meta'&&first.payload?.id===expected[0].threadId,"document CLI session identity mismatch");
    }
    observed.add(rolloutKey(file));
  } : undefined));
  need(observed.size === expectedRollouts.size, "CLI rollout missing");
  for (const name of ["archived_sessions", "shell_snapshots"]) fingerprints.push(emptyDirectory(path.join(codexHome, name)));
  need(optional(path.join(codexHome, "auth.json")) === null, "CLI authentication is present");
  const retainedUnknownOperations=documents?documents.retainedUnknownOperations:dormant.flatMap(row=>[...row.tools.values()]
    .filter(t=>t.retainedUnknown).map(t=>({missionId:row.missionId,operationId:t.retainedUnknown.operationId,
      safetyClass:t.retainedUnknown.safetyClass,disposition:t.retainedUnknown.disposition,
      ...(t.retainedUnknown.origin==='ABANDONED_APPROVAL_INITIAL_FAILURE'?{
        origin:t.retainedUnknown.origin,historicalCliTerminal:t.retainedUnknown.historicalCliTerminal,
        noEffectsProven:false,approvalId:t.retainedUnknown.approvalId}:{} )})));
  const historicalApprovalAnomalies=documents?[]:dormant.flatMap(row=>[...row.tools.values()]
    .filter(t=>t.denied?.historicalDeadlineDefect).map(t=>({missionId:row.missionId,approvalId:t.denied.approvalId,...t.denied.historicalDeadlineDefect})));
  const retainedPreApprovalFailures=documents?[]:dormant.flatMap(row=>[...row.tools.values()]
    .filter(t=>t.preApprovalArgumentFailure).map(({preApprovalArgumentFailure:f})=>({missionId:row.missionId,
      operationId:f.operationId,ledgerStatus:f.ledgerStatus,replayAllowed:f.replayAllowed,rawResultSha256:f.rawResultSha256})));
  return { sha256: hash(JSON.stringify({ summaries, fingerprints })), summaries, retainedUnknownOperations,historicalApprovalAnomalies,retainedPreApprovalFailures,
    retainedInactiveDispatches:documents?.retainedDispatches??[],
    pendingJournalRecords:dormant.pendingJournalRecords??0 };
}

// CIM observations only. No process handles, signals, termination, modules, or
// raw command lines leave this function. A failed/incomplete inventory refuses.
async function inspectProcesses({ roots, oldPids, currentPid }) {
  const { spawn } = require("node:child_process");
  const script = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$scope=ConvertFrom-Json $env:CODEX_ABANDONED_INSPECTION_SCOPE
$rows=@(Get-CimInstance Win32_Process -OperationTimeoutSec 15 -Property ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine)
$records=@(foreach($row in $rows){
  $match=$false
  foreach($root in $scope.roots){
    $normalized=([string]$root).Replace('/','\').ToLowerInvariant()
    foreach($value in @($row.ExecutablePath,$row.CommandLine)){
      if($value -and ([string]$value).Replace('/','\').ToLowerInvariant().Contains($normalized)){$match=$true}
    }
  }
  [pscustomobject]@{pid=[int]$row.ProcessId;parentPid=[int]$row.ParentProcessId;name=[string]$row.Name;scoped=$match;inspectable=([bool]$row.ExecutablePath -and [bool]$row.CommandLine)}
})
[pscustomobject]@{completed=$true;count=$records.Count;records=$records}|ConvertTo-Json -Compress -Depth 4
`;
  const result = await new Promise((resolve, reject) => {
    const child = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CODEX_ABANDONED_INSPECTION_SCOPE: JSON.stringify({ roots }) } });
    let stdout = "", outputBytes = 0, overflow = false, error = null;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes <= 4 * 1024 * 1024) stdout += chunk; else overflow = true;
    });
    child.stderr.on("data", () => {}); // Drain, never expose arbitrary command output.
    child.stdout.on("error", e => { error = e; });
    child.stderr.on("error", e => { error = e; });
    child.on("error", e => { error = e; });
    // No timeout kill: an unknown child lifetime cannot be turned into a retry.
    child.once("close", (status, signal) => resolve({ stdout, status, signal, error: error || overflow }));
  });
  need(!result.error && result.status === 0 && !result.signal, "process inventory failed");
  const value = JSON.parse(result.stdout);
  return assertProcessInventory(value, { oldPids, currentPid });
}

function assertProcessInventory(value, { oldPids, currentPid }) {
  need(value.completed === true && Array.isArray(value.records) && value.count === value.records.length, "incomplete inventory");
  const current = new Set([currentPid]), old = new Set(oldPids), seen = new Set();
  for (const r of value.records) {
    need(Number.isInteger(r.pid) && r.pid >= 0 && Number.isInteger(r.parentPid) && r.parentPid >= 0
      && typeof r.name === "string" && typeof r.scoped === "boolean" && typeof r.inspectable === "boolean"
      && !seen.has(r.pid), "invalid inventory row");
    seen.add(r.pid);
  }
  need(seen.has(currentPid), "current launcher absent from inventory");
  // A currently supervising launch controller may reference the private package
  // directory too. Only this launcher's actual ancestry is excluded; a sibling
  // old controller is still a conflicting scoped process.
  const ancestors = new Set();
  let parent = value.records.find(r => r.pid === currentPid).parentPid;
  while (parent > 0 && !ancestors.has(parent)) {
    ancestors.add(parent);
    parent = value.records.find(r => r.pid === parent)?.parentPid ?? 0;
  }
  for (let i = 0; i < value.records.length; i++) {
    let changed = false;
    for (const r of value.records) {
      if (current.has(r.parentPid) && !current.has(r.pid)) { current.add(r.pid); changed = true; }
      if (old.has(r.parentPid) && !old.has(r.pid)) { old.add(r.pid); changed = true; }
    }
    if (!changed) break;
  }
  for (const r of value.records) {
    need(!old.has(r.pid), "previous process or descendant still exists");
    if (current.has(r.pid) || ancestors.has(r.pid)) continue;
    need(!r.scoped,
      `candidate-scoped process still exists (pid=${r.pid}, parent=${r.parentPid}, name=${r.name})`);
    need(!/^(bun|codex|node|electron|Codex Web GPT)\.exe$/i.test(r.name) || r.inspectable,
      "relevant process identity unavailable");
  }
  return { inspected: value.records.length, matching: 0 };
}

async function reservePorts(ports) {
  const servers = [];
  const release = async () => { await Promise.all(servers.map(s => new Promise((resolve, reject) =>
    s.close(e => e ? reject(e) : resolve())))); };
  try {
    for (const port of ports) {
      const server = net.createServer(socket => {
        // This is an exclusive reservation, NOT a temporary application server.
        // Old UI health/SSE requests can arrive during inspection. Do not read or
        // answer them, and do not let an unconsumed socket keep close() pending.
        socket.on("error", () => {});
        socket.destroy();
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port, exclusive: true }, resolve);
      });
      servers.push(server);
    }
    return release;
  } catch (error) { await release(); throw error; }
}

async function reconcileUnusedRuntime({ app, coreHome, userData, workbenchRoot, codexHome,
  browserMode, workbenchPort, config, env = process.env, platform = process.platform,
  scan = inspectProcesses, storage = inspectUnusedStorage, reserve = reservePorts }) {
  const runtime = path.join(coreHome, "runtime");
  const startedAt = Date.now();
  const records = ["launcher-supervisor.json", "launcher-browser.json"].flatMap(name => {
    const file = path.join(runtime, name), value = optional(file);
    return value === null ? [] : [{ file, value, record: JSON.parse(value) }];
  });
  if (!records.length) return { recovered: false };
  // Only explicitly isolated ordinary embedded launches are admitted. Defaults,
  // external installations, full mode and special recovery entrypoints are not.
  need(platform === "win32" && browserMode === "ELECTRON_EMBEDDED" && app.hasSingleInstanceLock(), "launch ownership/mode");
  const configured = { CODEX_CHATGPT_WEB_HOME: coreHome, CODEX_WEB_GPT_LAUNCHER_DATA_DIR: userData,
    CODEX_WEB_GPT_WORKBENCH_HOME: workbenchRoot, CODEX_WEB_GPT_CODEX_HOME: codexHome };
  for (const [name, target] of Object.entries(configured)) {
    need(typeof env[name] === "string" && path.isAbsolute(env[name]) && key(env[name]) === key(target), "explicit isolation required");
    ordinary(target, true);
  }
  ordinary(runtime, true);
  need(key(codexHome) === key(path.join(coreHome, "codex-cli"))
    && key(path.dirname(workbenchRoot)) === key(path.dirname(coreHome))
    && key(path.dirname(userData)) === key(path.dirname(coreHome)), "private directory boundaries");
  need(config?.mode === "browser-only" && config.host === "127.0.0.1", "runtime configuration");
  const configPath = path.join(coreHome, "config.json"), configBytes = bytes(configPath);
  const actualConfig = JSON.parse(configBytes);
  need(["mode", "host", "port"].every(k => actualConfig[k] === config[k]), "configuration changed before inspection");
  const oldPids = [], ports = [config.port, workbenchPort];
  const pid = p => { need(Number.isInteger(p) && p > 0 && p !== process.pid, "unconfirmed owner PID"); oldPids.push(p); };
  for (const item of records) {
    const r = item.record;
    need(r?.version === 1, "ownership record version");
    if (path.basename(item.file) === "launcher-supervisor.json") {
      pid(r.ownerPid); if (r.daemonPid !== null) pid(r.daemonPid);
      need(r.tunnelPid === null && typeof r.status === "string" && Number.isFinite(Date.parse(r.updatedAt)), "runtime ownership record");
    } else {
      pid(r.pid);
      need(r.kind === "codex-web-gpt-launcher" && r.browserMode === "ELECTRON_EMBEDDED"
        && typeof r.surfaceId === "string" && r.surfaceId.length > 0 && Number.isFinite(Date.parse(r.createdAt)), "browser ownership record");
      for (const endpoint of [r.endpoint, r.control?.endpoint, r.helper?.endpoint].filter(v => v !== undefined)) {
        const u = new URL(endpoint);
        need(u.protocol === "http:" && u.hostname === "127.0.0.1" && !u.username && !u.password && u.port, "recorded endpoint");
        ports.push(Number(u.port));
      }
    }
  }
  need(ports.every(p => Number.isInteger(p) && p > 0 && p <= 65535), "port scope");
  const roots = [coreHome, userData, workbenchRoot, path.dirname(app.getPath("exe"))];
  let common = path.resolve(coreHome);
  const within = (root, target) => { const rel = path.relative(root, target); return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`); };
  while (!roots.every(target => within(common, target))) {
    need(path.dirname(common) !== common, "no bounded common candidate scope"); common = path.dirname(common);
  }
  need(path.dirname(common) !== common, "candidate scope is a drive/filesystem root");
  ordinary(common, true);
  // Cover files INSIDE the common workspace, including previous packages and
  // orphan controllers. The directory itself can be a supervisor's working-dir
  // argument; that alone is not a reference to any candidate resource. Preserve
  // the separator in CIM matching (and the exact dedicated roots above).
  const request = { roots: [...roots, common + path.sep], oldPids, currentPid: process.pid };
  await scan(request);
  const release = await reserve([...new Set(ports)]);
  try {
    const before = storage({ workbenchRoot, codexHome });
    await scan(request);
    const after = storage({ workbenchRoot, codexHome });
    need(before.sha256 === after.sha256 && /^[a-f0-9]{64}$/.test(before.sha256), "persistent state changed");
    need(app.hasSingleInstanceLock(), "single-instance ownership lost");
    need(bytes(configPath).equals(configBytes), "runtime configuration changed");
    need(Date.now() >= startedAt && Date.now() - startedAt <= 30000, "inspection is stale");
    for (const item of records) need(bytes(item.file).equals(item.value), "ownership record changed");
    // All evidence checks precede the first rename. Each original is retained in
    // the SAME directory, never overwritten or deleted. Partial IO failure leaves
    // remaining markers fail-closed; a later attempt must repeat all live checks.
    const retained = [];
    for (const item of records) {
      need(app.hasSingleInstanceLock() && bytes(item.file).equals(item.value), "ownership changed before retention");
      const target = `${item.file}.unconfirmed-${hash(item.value)}-${crypto.randomUUID()}`;
      need(!fs.existsSync(target) && key(path.dirname(target)) === key(runtime), "retention target");
      fs.renameSync(item.file, target);
      need(bytes(target).equals(item.value), "retained evidence mismatch");
      retained.push({ path: target, sha256: hash(item.value), historicalExitCode: null });
    }
    return { recovered: true, disposition: "CURRENTLY_UNUSED_PREVIOUS_EXIT_UNKNOWN", retained,
      storageSha256: before.sha256, retainedUnknownOperations:before.retainedUnknownOperations??[],
      historicalApprovalAnomalies:before.historicalApprovalAnomalies??[],businessOperationsReplayed: 0 };
  } finally { await release(); }
}

module.exports = { reconcileUnusedRuntime, inspectUnusedStorage, inspectProcesses, assertProcessInventory };

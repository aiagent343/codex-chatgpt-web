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
  "dispatch_attempts", "work_turn_sequences", "sequenced_work_turns",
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
function inspectDeniedApproval(db, row, op, input, output, callId, observed) {
  const timeout = output?.approvalDecision === "TIMED_OUT";
  need((timeout ? row.missionStatus === "WAITING_USER" && op.safety_class === "NON_IDEMPOTENT_SIDE_EFFECT"
    && op.tool_name === "shell_command" && row.attemptStatus === "FAILED_RECOVERABLE" && row.dispatchState === "SETTLED"
    : row.missionStatus === "CANCELLED" && op.safety_class === "VERIFIABLE_SIDE_EFFECT")
    && op.status === "CANCELLED" && op.dispatch_started_at === null && op.completed_at === null
    && op.version === 3 && dated(op.created_at) && dated(op.updated_at), "denied operation was not pre-dispatch");
  const matches = db.prepare("SELECT * FROM approval_requests WHERE operation_id=?").all(op.id);
  need(matches.length === 1, "denied approval coverage");
  const a = matches[0], patch = op.tool_name === "apply_patch";
  need(stableJson(observed) === stableJson({codexItemId:callId,
    ...(patch?{}:{codexExecutionCommand:observed.codexExecutionCommand})})
    && stableJson(JSON.parse(op.expected_effect_json)) === stableJson({relayCallId:callId}), "denied operation effect contradiction");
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
    && Date.parse(op.updated_at) >= Date.parse(a.decided_at) && Date.parse(op.updated_at) <= Date.parse(row.endedAt), "denied approval chronology");
  const expectedOutput = patch ? {cancelled:true,reason:"USER_STOP_REQUESTED"}
    : {approvalDecision:timeout?"TIMED_OUT":"DECLINED",approvalPhase:"TOOL_EXECUTION",executed:false};
  need(stableJson(output) === stableJson(expectedOutput), "denied operation result");
  if (patch) {
    need(typeof input.input === "string" && a.decision === "CANCELLED" && a.response_state === "ABANDONED"
      && a.response_sent_at === null && a.decided_at === a.resolved_at && a.version === 2
      && a.decision_reason === "app_server_session_terminated:TURN_INTERRUPTED:delivery_started=false"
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
    [timeout?"TIMED_OUT":"DECISION_RECORDED",a.decided_at,patch?snapshot:{...snapshot,status:"DECIDED",responseState:"PENDING",version:2}],
    [patch?"RESPONSE_ABANDONED":"RESPONSE_SENT",patch?a.resolved_at:a.response_sent_at,patch?snapshot:{...snapshot,status:"DECIDED",version:3}],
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
  if (timeout) {
    const attempt = db.prepare("SELECT * FROM mission_attempts WHERE id=?").get(row.attemptId);
    need(a.decision_reason === null && Date.parse(a.decided_at) >= Date.parse(a.expires_at)
      && Date.parse(op.updated_at) >= Date.parse(a.response_sent_at) && Date.parse(op.updated_at) <= Date.parse(a.resolved_at)
      && attempt?.failure_class === "WORKBENCH_PROCESS_LOST" && attempt.failure_code === "durable_work_turn_recovery_blocked"
      && attempt.failure_summary === "WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error"
      && dated(attempt.started_at) && Date.parse(attempt.started_at) <= Date.parse(op.created_at), "timeout attempt/deadline binding");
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
  return {approvalId:a.id,patch,timeout,createdAt:op.created_at,requestedAt:a.requested_at,
    responseSentAt:a.response_sent_at,resolvedAt:a.resolved_at};
}

// Builtin update_plan has no command/file UI item in the existing App Server
// mapper. Fixed Codex 0.146.1 plan.rs emits PlanUpdate and "Plan updated".
// Recognize only fully correlated terminal histories; keep the old misclassified
// PREPARED ledger untouched. This is not a general PREPARED/no-effects exception.
function inspectNativePlan(db, row, op, input, output, callId, observed) {
  const legacy = op.status === "PREPARED";
  need(row.missionStatus === "WAITING_USER" && row.attemptStatus === "FAILED_RECOVERABLE"
    && row.dispatchState === "SETTLED" && observed === null
    && stableJson(JSON.parse(op.expected_effect_json)) === stableJson({relayCallId:callId})
    && db.prepare("SELECT count(*) n FROM approval_requests WHERE operation_id=?").get(op.id).n === 0, "native plan history/effect binding");
  need(!Array.isArray(input) && Object.keys(input).every(k=>["explanation","plan"].includes(k))
    && (input.explanation == null || typeof input.explanation === "string")
    && Array.isArray(input.plan) && input.plan.length > 0 && input.plan.length <= 32
    && input.plan.every(p=>p && Object.keys(p).sort().join() === "status,step"
      && typeof p.step === "string" && p.step.length > 0 && p.step.length <= 2000
      && ["pending","in_progress","completed"].includes(p.status))
    && input.plan.filter(p=>p.status === "in_progress").length <= 1, "native plan arguments");
  const a = db.prepare("SELECT * FROM mission_attempts WHERE id=?").get(row.attemptId);
  need(a && a.failure_class === "WORKBENCH_PROCESS_LOST" && a.failure_code === "durable_work_turn_recovery_blocked"
    && a.failure_summary === "WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:model_provider_error"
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
      && stableJson(output) === stableJson({callId,type:"function_call_output",output:"Plan updated",status:null}), "completed native plan ledger contradiction");
  }
  const states = [["TOOL_DECISION",{operationId:op.id,operationKey:op.operation_key,missionEvent:"TOOL_PREPARED",
    toolName:"update_plan",safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash}]];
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
      && (i === 0 ? c.created_at === op.created_at : Date.parse(c.created_at) >= Date.parse(op.dispatch_started_at)
        && Date.parse(c.created_at) >= Date.parse(checkpoints[i-1].created_at) && Date.parse(c.created_at) <= Date.parse(op.completed_at))
      && (i !== 3 || c.created_at === op.completed_at), "native plan checkpoint binding");
  });
  return {legacy,createdAt:op.created_at,completedAt:op.completed_at};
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
    && db.prepare("SELECT count(*) n FROM approval_requests WHERE operation_id=?").get(op.id).n === 0, "failed read-only ledger binding");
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
function inspectCompletedRawFailure(db,row,op,input,output,callId,observed) {
  need((row.missionStatus === "COMPLETED" || row.waitingTurns) && (row.completedTurns ?? row.waitingTurns)?.some(a=>a.id===row.attemptId && a.status==="SUCCEEDED")
    && op.status === "CANCELLED" && op.version === 3 && op.safety_class === "READ_ONLY"
    && op.tool_name === "shell_command" && typeof input.command === "string"
    && op.dispatch_started_at === null && op.completed_at === null
    && [op.created_at,op.updated_at,row.endedAt].every(dated)
    && Date.parse(op.created_at)<=Date.parse(op.updated_at) && Date.parse(op.updated_at)<=Date.parse(row.endedAt)
    && Number.isInteger(output.exitCode) && output.exitCode!==0 && typeof output.output === "string"
    && stableJson(output)===stableJson({output:output.output,status:"failed",exitCode:output.exitCode})
    && stableJson(JSON.parse(op.expected_effect_json))===stableJson({relayCallId:callId})
    && typeof observed.codexExecutionCommand === "string" && observed.codexExecutionCommand.length>0
    && stableJson(observed)===stableJson({codexItemId:callId,codexExecutionCommand:observed.codexExecutionCommand,appServerStatus:"failed"}),
  "completed raw failure retained shape");
  need(db.prepare("SELECT count(*) n FROM approval_requests WHERE operation_id=?").get(op.id).n===0,
    "completed raw failure unexpected approval");
  const cps=db.prepare("SELECT * FROM mission_checkpoints WHERE operation_id=? ORDER BY sequence").all(op.id);
  need(cps.length===3,"completed raw failure checkpoint coverage");
  const signature=JSON.parse(cps[2].state_json).failure_signature;
  need(typeof signature === "string" && signature.endsWith(":TOOL_EXECUTION_ERROR:READ_ONLY_INSPECTION"),
    "completed raw failure policy signature");
  const expected=[
    {operationId:op.id,operationKey:op.operation_key,missionEvent:"TOOL_PREPARED",toolName:op.tool_name,safetyClass:op.safety_class,canonicalInputHash:op.canonical_input_hash},
    {missionEvent:"TOOL_EXECUTION_CORRELATED",operationId:op.id,codexItemId:callId},
    {missionEvent:"MISSION_RECOVERY_POLICY_APPLIED",schema_version:1,mission_event:"MISSION_RECOVERY_POLICY_APPLIED",failure_type:"TOOL_FAILURE",attempt_count:1,
      strategy_selected:"RETURN_RAW_TOOL_RESULT_TO_CODEX",result:"PASSTHROUGH",operation_id:op.id,output_hash:op.output_hash,failure_signature:signature,same_thread_required:true,semantic_decision_owner:"CODEX"},
  ];
  need(cps.every((c,i)=>c.mission_id===row.missionId && c.step_id===row.stepId && c.attempt_id===row.attemptId
    && c.event_type===(i?"MISSION_STATE_CHANGE":"TOOL_DECISION") && hash(c.state_json)===c.state_hash
    && stableJson(JSON.parse(c.state_json))===stableJson(expected[i]) && dated(c.created_at)
    && (i===0 ? c.created_at===op.created_at : Date.parse(c.created_at)>=Date.parse(cps[i-1].created_at))
    && Date.parse(c.created_at)<=Date.parse(row.endedAt))
    && Date.parse(cps[1].created_at)<=Date.parse(op.updated_at) && Date.parse(cps[2].created_at)>=Date.parse(op.updated_at),
  "completed raw failure checkpoint binding");
  return {rawPassthrough:true,exitCode:output.exitCode,createdAt:op.created_at,dispatchStartedAt:cps[1].created_at,
    dispatchedAt:cps[1].created_at,settledAt:op.updated_at,policyAt:cps[2].created_at};
}

// Fixed 0.146.1 may complete a sandboxed native file change without requesting
// approval. The old result ingress then threw on a retroactive DISPATCHING
// transition. Recognize only the observed single-add shape, never rewrite its
// PREPARED ledger/UI, grant an approval, resume the failed turn or replay it.
// Also bind the committed shape emitted by settleUnpromptedAppServerFileChange:
// completion observation is not a historical dispatch-authorization timestamp.
// Update/delete/multi-file histories still require separate effect evidence.
function inspectNativePatchHistory(db, row, op, input, output, callId, observed) {
  const completed = op.status === "COMPLETED";
  const succeeded = (row.missionStatus === "COMPLETED" || row.waitingTurns) && row.attemptStatus === "SUCCEEDED"
    && (row.completedTurns ?? row.waitingTurns)?.[0]?.id === row.attemptId;
  need((succeeded ? completed : row.missionStatus === "WAITING_USER" && row.attemptStatus === "FAILED_RECOVERABLE")
    && row.dispatchState === "SETTLED" && (completed || op.status === "PREPARED") && op.version === (completed ? 3 : 2)
    && op.safety_class === "VERIFIABLE_SIDE_EFFECT" && op.dispatch_started_at === null
    && (completed ? dated(op.completed_at) && op.updated_at === op.completed_at && hash(op.output_json) === op.output_hash
      : output === null && op.output_hash === null && op.completed_at === null)
    && stableJson(JSON.parse(op.expected_effect_json)) === stableJson({relayCallId:callId})
    && (completed || stableJson(observed) === stableJson({codexItemId:callId}))
    && [op.created_at,op.updated_at,row.endedAt].every(dated)
    && Date.parse(op.created_at) <= Date.parse(op.updated_at) && Date.parse(op.updated_at) <= Date.parse(row.endedAt),
  "native patch retained ledger shape");
  need(db.prepare("SELECT count(*) n FROM approval_requests WHERE operation_id=?").get(op.id).n === 0,
    "native patch has approval history");
  const attempt = db.prepare("SELECT * FROM mission_attempts WHERE id=?").get(row.attemptId);
  need(attempt.request_id?.startsWith("app-server-approval:") && dated(attempt.started_at)
    && Date.parse(attempt.started_at) <= Date.parse(op.created_at)
    && (succeeded ? attempt.component === "codex" && attempt.status === "SUCCEEDED"
      && [attempt.failure_class,attempt.failure_code,attempt.failure_summary].every(v=>v===null)
      : attempt.failure_class === "WORKBENCH_PROCESS_LOST" && attempt.failure_code === "durable_work_turn_recovery_blocked"
        && attempt.failure_summary === "WORK_TURN_FAILED_AFTER_PHYSICAL_SEND_BOUNDARY:" + (completed ? "model_provider_error" : "codex_model_provider_failure")),
  "native patch terminal attempt binding");
  const h = JSON.parse(row.dispatchHistory), evidence = JSON.parse(row.dispatchEvidence);
  let terminalError = null, reason = "App Server side-effect operation requires an exact Approval";
  if (completed && !succeeded) {
    const prefix = "App Server turn did not complete safely (failed): ";
    reason = h?.[3]?.evidence?.reason;
    need(typeof reason === "string" && reason.startsWith(prefix), "native patch failed dispatch reason");
    const detail = JSON.parse(reason.slice(prefix.length));
    need(Object.keys(detail).sort().join() === "additionalDetails,codexErrorInfo,message"
      && typeof detail.message === "string" && detail.message.startsWith("stream disconnected before completion: ")
      && detail.codexErrorInfo === "other" && detail.additionalDetails === null, "native patch provider error shape");
    terminalError = {message:detail.message,codex_error_info:detail.codexErrorInfo};
  }
  const states = [null,"PREPARED","DISPATCHING","ACKNOWLEDGED","TERMINAL","SETTLED"];
  const finalMessageSha256 = succeeded ? h?.[3]?.evidence?.finalMessageSha256 : null;
  if(succeeded)need(typeof finalMessageSha256 === "string" && /^[a-f0-9]{64}$/.test(finalMessageSha256),
    "native patch successful dispatch final hash");
  const proofs = [null,{sendAuthorized:true,transport:"exec_json",workflowRunId:row.missionId,physicalSendBoundary:true},
    {threadStarted:true,observedThreadId:row.threadId},
    succeeded ? {exitCode:0,streamDrained:true,finalMessageSha256} : {reason,failed:true},
    succeeded ? {sqliteCommitted:true,streamDrained:true} : {failed:true,blindReplayAllowed:false}];
  need(row.dispatchTransport === "exec_json" && row.dispatchVersion === 6 && Array.isArray(h) && h.length === 5
    && h.every((v,i)=>v.from === states[i] && v.to === states[i+1] && dated(v.at)
      && stableJson(v.evidence) === stableJson(proofs[i]) && (!i || Date.parse(h[i-1].at) <= Date.parse(v.at)))
    && h[0].at === row.dispatchCreatedAt && h[4].at === row.dispatchUpdatedAt
    && stableJson(evidence) === stableJson(proofs[4])
    && Date.parse(h[2].at) <= Date.parse(op.created_at) && Date.parse(op.updated_at) <= Date.parse(h[3].at)
    && Date.parse(h[4].at) <= Date.parse(row.endedAt), "native patch terminal dispatch binding");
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
  need(cps.length === expected.length && cps.every((c,i)=>c.mission_id === row.missionId && c.step_id === row.stepId
    && c.attempt_id === row.attemptId && c.event_type === ["TOOL_DECISION","MISSION_STATE_CHANGE","TOOL_DISPATCHED","TOOL_COMPLETED"][i]
    && hash(c.state_json) === c.state_hash && stableJson(JSON.parse(c.state_json)) === stableJson(expected[i])
    && dated(c.created_at) && (i === 0 ? c.created_at === op.created_at : completed
      ? Date.parse(c.created_at) >= Date.parse(cps[i-1].created_at) && Date.parse(c.created_at) <= Date.parse(op.completed_at)
        && (i === 1 || Date.parse(c.created_at) === Date.parse(op.completed_at))
      : c.created_at === op.updated_at)), "native patch checkpoint binding");
  need(Object.keys(input).join() === "input" && typeof input.input === "string" && input.input.length <= 2*1024*1024,
    "native patch input shape");
  const lines = input.input.split("\n");
  if (lines.at(-1) === "") lines.pop();
  need(lines.shift() === "*** Begin Patch" && lines.pop() === "*** End Patch", "native patch boundaries");
  const header = lines.shift();
  need(header?.startsWith("*** Add File: ") && lines.length > 0 && lines.every(l=>l.startsWith("+")), "native patch single add only");
  const relative = header.slice("*** Add File: ".length), segments = relative.split(/[\\/]/);
  need(relative.length > 0 && !path.isAbsolute(relative) && !/[:\x00-\x1f]/.test(relative)
    && segments.every(s=>s && s !== "." && s !== ".." && s.trim() === s && !s.endsWith(".")), "native patch relative path");
  const cwd = db.prepare("SELECT cwd FROM conversations WHERE id=?").get(row.conversationId).cwd;
  need(typeof cwd === "string" && path.isAbsolute(cwd), "native patch cwd");
  const file = path.resolve(cwd,...segments), content = lines.map(l=>l.slice(1)).join("\n")+"\n";
  if (completed) {
    const changes = [{path:file,kind:{type:"add"},diff:content}];
    need(stableJson(output) === stableJson({status:"completed",changes})
      && stableJson(observed) === stableJson({codexItemId:callId,changes,appServerStatus:"completed",
        nativeFileResultObserved:true,approvalRequestObserved:false,codexThreadId:row.threadId,codexTurnId:row.turnId}),
    "native patch committed result/effect binding");
  }
  return {completed,terminalError,finalMessageSha256,completedAt:op.completed_at,createdAt:op.created_at,correlatedAt:cps[1].created_at,dispatchTerminalAt:h[3].at,cwd,file,segments,content,
    stdout:`Success. Updated the following files:\nA ${relative}\n`};
}

function inspectSettledTools(db, counts, rows) {
  const calls = db.prepare("SELECT * FROM tool_calls").all();
  const outputs = db.prepare("SELECT * FROM tool_outputs").all();
  const messages = db.prepare("SELECT * FROM messages WHERE event_type IN ('TOOL_CALL','TOOL_OUTPUT')").all();
  const usedCalls = new Set(), usedMessages = new Set(), usedOutputs = new Set(), usedApprovals = new Set();
  const operations = db.prepare("SELECT * FROM mission_operations").all();
  need(operations.length === counts.mission_operations
    && calls.length === operations.filter(o=>o.tool_name !== "update_plan").length, "tool history coverage");
  for (const row of rows) row.tools = new Map();
  for (const op of operations) {
    const history = rows.find(r => r.missionId === op.mission_id && r.stepId === op.step_id
      && (r.attemptId === op.attempt_id || (r.completedTurns ?? r.waitingTurns)?.some(a=>a.id === op.attempt_id)));
    const attempt = (history?.completedTurns ?? history?.waitingTurns)?.find(a=>a.id === op.attempt_id);
    const row = attempt ? {...history,attemptId:attempt.id,attemptStatus:attempt.status,turnId:attempt.codex_turn_id,endedAt:attempt.ended_at} : history;
    need(row, "unbound operation history");
    if (attempt) need(attempt.component !== "mission-verifier"
      && (attempt.component !== "verify-gap-repair" || op.safety_class === "READ_ONLY")
      && [op.created_at,op.updated_at].every(dated)
      && Date.parse(op.created_at) >= Date.parse(attempt.started_at)
      && Date.parse(op.updated_at) >= Date.parse(op.created_at)
      && Date.parse(op.updated_at) <= Date.parse(attempt.ended_at), "completed repair operation binding");
    const input = JSON.parse(op.input_json), output = JSON.parse(op.output_json);
    const expected = JSON.parse(op.expected_effect_json), observed = JSON.parse(op.observed_effect_json);
    need(input && hash(stableJson(input)) === op.canonical_input_hash
      && op.operation_key === `${op.step_id}:${op.tool_name}:${op.canonical_input_hash}`, "operation input binding");
    const callId = expected?.relayCallId;
    need(typeof callId === "string" && callId.length > 0 && !row.tools.has(callId), "operation call identity");
    if (op.tool_name === "update_plan") {
      const nativePlan = inspectNativePlan(db,row,op,input,output,callId,observed);
      need(!calls.some(c=>c.conversation_id === row.conversationId && c.codex_item_id.endsWith(`:${callId}`))
        && !messages.some(m=>m.conversation_id === row.conversationId && m.item_id?.endsWith(`:${callId}`)), "native plan unexpected UI item");
      row.tools.set(callId,{name:op.tool_name,input:stableJson(input),nativePlan});continue;
    }
    need(observed?.codexItemId === callId, "operation call identity");
    const matches = calls.filter(c => c.conversation_id === row.conversationId && c.codex_item_id.endsWith(`:${callId}`));
    need(matches.length === 1, "UI call identity");
    const call = matches[0], result = outputs.filter(o => o.tool_call_id === call.id);
    if (op.tool_name === "apply_patch" && ["PREPARED","COMPLETED"].includes(op.status)) {
      const nativePatch = inspectNativePatchHistory(db,row,op,input,output,callId,observed);
      if (nativePatch.completed) {
        const display = shellDisplayOutput(op.output_json);
        need(!usedCalls.has(call.id) && call.name === "apply_patch" && call.command === "Apply the requested file change"
          && call.status === "completed" && call.exit_code === 0 && [call.started_at,call.completed_at].every(dated)
          && Date.parse(call.started_at) >= Date.parse(nativePatch.correlatedAt)
          && Date.parse(call.started_at) <= Date.parse(op.completed_at) && Date.parse(call.completed_at) >= Date.parse(op.completed_at)
          && Date.parse(call.completed_at) <= Date.parse(nativePatch.dispatchTerminalAt)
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
    const rawFailure=op.status === "CANCELLED" && (row.completedTurns ?? row.waitingTurns)
      ? inspectCompletedRawFailure(db,row,op,input,output,callId,observed) : null;
    if (op.status === "CANCELLED" && !rawFailure) {
      const denied = inspectDeniedApproval(db,row,op,input,output,callId,observed);
      need(!usedApprovals.has(denied.approvalId), "duplicate denied approval");usedApprovals.add(denied.approvalId);
      need(!usedCalls.has(call.id) && call.name === op.tool_name && dated(call.started_at)
        && Date.parse(call.started_at) >= Date.parse(op.created_at) && Date.parse(call.started_at) <= Date.parse(denied.requestedAt), "denied UI call binding");
      if (denied.patch) {
        need(call.command === "Apply the requested file change" && call.status === "in_progress"
          && call.exit_code === null && call.completed_at === null && result.length === 0, "abandoned patch UI contradiction");
      } else if (denied.timeout) {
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
      need(ms.length === (denied.patch?1:2), "denied UI message coverage");
      for (const type of denied.patch ? ["TOOL_CALL"] : ["TOOL_CALL","TOOL_OUTPUT"]) {
        const values = ms.filter(m=>m.event_type===type && m.role==="tool");need(values.length===1,"denied UI message binding");
        const m=values[0];need(!usedMessages.has(m.id),"duplicate denied UI message");
        need(type === "TOOL_CALL" ? m.id === call.message_id && m.content === call.command
          && stableJson(JSON.parse(m.metadata_json)) === stableJson({name:op.tool_name,status:"in_progress"})
          : m.content === "" && stableJson(JSON.parse(m.metadata_json)) === stableJson({status:"declined",exitCode:null}), "denied UI message contradiction");
        usedMessages.add(m.id);
      }
      usedCalls.add(call.id);row.tools.set(callId,{name:op.tool_name,input:denied.patch?input.input:stableJson(input),denied});
      continue;
    }
    const failed = rawFailure ?? (op.status === "FAILED" ? inspectFailedReadOnly(db,row,op,output,callId,observed) : null);
    if (failed) {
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
      usedCalls.add(call.id);usedOutputs.add(result[0].id);failed.uiStartedAt=call.started_at;failed.uiCompletedAt = call.completed_at;
      row.tools.set(callId,{name:op.tool_name,input:stableJson(input),output:output.output,failed});continue;
    }
    need(op.safety_class === "READ_ONLY" && op.tool_name === "shell_command" && op.status === "COMPLETED"
      && typeof input.command === "string" && dated(op.dispatch_started_at) && dated(op.completed_at)
      && Date.parse(op.completed_at) >= Date.parse(op.dispatch_started_at), "unsupported terminal operation");
    need(output.status === "completed" && output.exitCode === 0 && typeof output.output === "string"
      && typeof observed.codexExecutionCommand === "string", "operation result binding");
    need(!usedCalls.has(call.id) && call.name === op.tool_name && call.command === observed.codexExecutionCommand
      && call.status === "completed" && call.exit_code === 0 && dated(call.started_at) && dated(call.completed_at)
      && Date.parse(call.completed_at) >= Date.parse(call.started_at), "UI call is not settled");
    need(result.length === 1 && result[0].conversation_id === row.conversationId && result[0].exit_code === 0
      && dated(result[0].created_at) && result[0].content === shellDisplayOutput(output.output), "UI result mismatch");
    for (const type of ["TOOL_CALL", "TOOL_OUTPUT"]) {
      const matches = messages.filter(m => m.conversation_id === row.conversationId
        && m.item_id === call.codex_item_id && m.event_type === type && m.role === "tool");
      need(matches.length === 1 && !usedMessages.has(matches[0].id)
        && (type !== "TOOL_CALL" || matches[0].id === call.message_id), "tool message binding");
      usedMessages.add(matches[0].id);
    }
    usedCalls.add(call.id);usedOutputs.add(result[0].id);
    row.tools.set(callId, { name: op.tool_name, input: stableJson(input), output: output.output });
  }
  for (const row of rows) if (row.completedTurns ?? row.waitingTurns) for (const op of operations.filter(o=>o.mission_id === row.missionId)) {
    const a=(row.completedTurns ?? row.waitingTurns).find(v=>v.id === op.attempt_id),t=row.tools.get(JSON.parse(op.expected_effect_json).relayCallId);
    need(a && t, "completed repair tool coverage"); t.turnId=a.codex_turn_id;
  }
  need(usedCalls.size === calls.length && usedMessages.size === messages.length && usedOutputs.size === outputs.length, "unbound tool history");
  need(usedApprovals.size === counts.approval_requests && counts.approval_events === usedApprovals.size * 4, "unbound approval history");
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
  const semantic = shape === "codex,mission-verifier,verify-gap-repair,mission-verifier";
  need(semantic || shape === "codex,mission-verifier,mission-verifier-restart"
    || shape === "codex,mission-verifier,verify-gap-repair,mission-verifier,mission-verifier-restart", "unsupported failed attempt chain");
  const turns = new Set();
  for (const [i,a] of attempts.entries()) {
    const failed = !semantic && i >= attempts.length-2;
    need(a.mission_id === row.missionId && a.step_id === row.stepId && a.codex_thread_id === row.threadId
      && a.attempt_no === i+1 && a.recovery_from_attempt_id === (i ? attempts[i-1].id : null)
      && (i !== 0 || a.id === row.attemptId && a.codex_turn_id === row.turnId)
      && typeof a.codex_turn_id === "string" && a.codex_turn_id.length > 0 && !turns.has(a.codex_turn_id)
      && dated(a.started_at) && dated(a.ended_at) && Date.parse(a.started_at) <= Date.parse(a.ended_at)
      && (!i || Date.parse(attempts[i-1].ended_at) <= Date.parse(a.started_at))
      && Date.parse(a.ended_at) <= Date.parse(row.missionEndedAt)
      && a.status === (failed ? "FAILED_RECOVERABLE" : "SUCCEEDED"), "failed attempt binding/order");
    turns.add(a.codex_turn_id);
    a.terminalError = null;
    if (failed) {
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
  const terminal = cps.filter(c=>c.event_type === "MISSION_STATE_CHANGE" && c.state.to === "FAILED_TERMINAL");
  need(terminal.length === 1 && terminal[0].state.from === "VERIFYING"
    && terminal[0].created_at === row.missionEndedAt && terminal[0] === cps.at(-1), "failed mission terminal checkpoint");
  const verdicts = db.prepare("SELECT * FROM mission_verification_results WHERE mission_id=? ORDER BY created_at,id").all(row.missionId);
  const verifiers = attempts.filter(a=>a.component === "mission-verifier" && a.status === "SUCCEEDED");
  need(verdicts.length === verifiers.length, "failed verifier result coverage");
  for (const [i,v] of verdicts.entries()) {
    const a = verifiers[i], next = attempts[a.attempt_no], expected = semantic && i===verdicts.length-1 ? "FAIL_TERMINAL" : "FAIL_RECOVERABLE";
    const detail = JSON.parse(v.criteria_json);
    need(v.step_id === row.stepId && v.status === expected && detail.verificationId === v.id
      && detail.missionId === row.missionId && detail.status === v.status && detail.checkedAt === v.created_at
      && dated(v.created_at) && Date.parse(v.created_at) >= Date.parse(a.ended_at)
      && Date.parse(v.created_at) <= Date.parse(next ? next.started_at : row.missionEndedAt), "failed verifier result binding");
    const cp = cps.filter(c=>c.event_type === "VERIFY_RESULT" && c.state.verificationId === v.id);
    need(cp.length === 1 && cp[0].created_at === v.created_at && cp[0].state.status === v.status
      && cp[0].state.missionEvent === "MISSION_VERIFICATION_RESULT", "failed verifier checkpoint binding");
  }
  const extra = cps.filter(c=>c.event_type === "VERIFY_RESULT" && c.state.missionEvent !== "MISSION_VERIFICATION_RESULT");
  need(extra.length <= 1 && extra.every(c=>semantic && c.state.missionEvent === "MISSION_MODEL_ROUTE_OUTCOME"
    && c.state.finalCorrect === false && c.state.published === false
    && Date.parse(c.created_at) >= Date.parse(attempts.at(-1).ended_at)
    && Date.parse(c.created_at) <= Date.parse(row.missionEndedAt)), "unbound failed verifier checkpoint");
  if (!semantic) {
    const exhausted = cps.filter(c=>c.state.missionEvent === "MISSION_RECOVERY_EXHAUSTED");
    need(exhausted.length === 1, "failed verifier exhaustion missing");
    const c = exhausted[0], e = c.state;
    need(e.missionId === row.missionId && e.currentStepId === row.stepId && e.interruptedAttemptId === attempts.at(-1).id
      && e.recommendedAction === "TERMINAL" && e.recoveryAction === "TERMINAL" && e.failureDomain === "TRANSPORT_DISCONNECT"
      && [e.retryableOperations,e.verifyRequiredOperations,e.unknownOperations].every(v=>Array.isArray(v)&&v.length===0)
      && Date.parse(c.created_at) >= Date.parse(attempts.at(-1).ended_at)
      && Date.parse(c.created_at) <= Date.parse(row.missionEndedAt), "failed verifier exhaustion binding");
  }
  row.failedTurns = attempts;
  return { continuations: attempts.length-1, verdicts: verdicts.length };
}

// This project's existing completion.begin -> prepareVerificationGapRepair ->
// verificationPassed path can skip a model verifier when deterministic gaps
// exist. Bind the observed bounded chain, not a COMPLETED status alone.
function inspectCompletedRepairHistory(db, row) {
  need(row.dispatchState === "SETTLED" && dated(row.missionEndedAt), "completed repair dispatch/terminal");
  const attempts=db.prepare("SELECT * FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no").all(row.missionId);
  need(attempts.map(a=>a.component).join() === "codex,verify-gap-repair,mission-verifier", "unsupported completed repair chain");
  const turns=new Set();
  for(const [i,a] of attempts.entries()) {
    need(a.step_id === row.stepId && a.codex_thread_id === row.threadId && a.attempt_no === i+1
      && a.recovery_from_attempt_id === (i?attempts[i-1].id:null)
      && (i!==0 || a.id === row.attemptId && a.codex_turn_id === row.turnId)
      && typeof a.codex_turn_id === "string" && a.codex_turn_id.length>0 && !turns.has(a.codex_turn_id)
      && a.status === "SUCCEEDED" && a.failure_class === null && a.failure_code === null && a.failure_summary === null
      && [a.started_at,a.ended_at].every(dated) && Date.parse(a.started_at)<=Date.parse(a.ended_at)
      && (!i || Date.parse(attempts[i-1].ended_at)<=Date.parse(a.started_at))
      && Date.parse(a.ended_at)<=Date.parse(row.missionEndedAt), "completed repair attempt binding/order");
    turns.add(a.codex_turn_id);a.terminalError=null;
  }
  const cps=db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence").all(row.missionId).map(c=>{
    need(hash(c.state_json)===c.state_hash && dated(c.created_at), "completed repair checkpoint integrity");
    return {...c,state:JSON.parse(c.state_json)};
  });
  const terminal=cps.filter(c=>c.event_type === "MISSION_STATE_CHANGE" && c.state.to === "COMPLETED");
  need(terminal.length===1 && terminal[0].state.from === "VERIFYING"
    && terminal[0].created_at===row.missionEndedAt, "completed repair terminal checkpoint");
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
      && Date.parse(c.created_at)>=Date.parse(row.missionEndedAt) && hash(JSON.stringify(summary))===checkpointSha256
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
  need(repair.length===1 && repair[0].event_type === "MODEL_CONTINUATION" && repair[0].attempt_id===attempts[1].id
    && repair[0].state.envelope?.missionId===row.missionId && repair[0].state.envelope.attemptId===attempts[1].id
    && repair[0].state.envelope.repairAttempt===1 && Date.parse(repair[0].created_at)>=Date.parse(attempts[1].started_at)
    && Date.parse(repair[0].created_at)<=Date.parse(attempts[1].ended_at), "completed repair continuation checkpoint");
  const verdicts=db.prepare("SELECT * FROM mission_verification_results WHERE mission_id=? ORDER BY created_at,id").all(row.missionId);
  need(verdicts.length===2, "completed repair verdict coverage");
  for(const [i,v] of verdicts.entries()) {
    const d=JSON.parse(v.criteria_json),status=i?"PASS":"FAIL_RECOVERABLE";
    need(v.step_id===row.stepId && v.status===status && d.verificationId===v.id && d.missionId===row.missionId
      && d.status===status && d.checkedAt===v.created_at && d.repairAttempt===i && dated(v.created_at)
      && Date.parse(v.created_at)>=Date.parse(attempts[i?2:0].ended_at)
      && Date.parse(v.created_at)<=Date.parse(i?row.missionEndedAt:attempts[1].started_at), "completed repair verdict binding");
    const matches=cps.filter(c=>c.event_type === "VERIFY_RESULT" && c.state.verificationId===v.id);
    need(matches.length===1 && matches[0].created_at===v.created_at && matches[0].state.status===status
      && matches[0].state.repairAttempt===i && matches[0].state.missionEvent === "MISSION_VERIFICATION_RESULT", "completed repair verdict checkpoint");
  }
  const extras=cps.filter(c=>c.event_type === "VERIFY_RESULT" && c.state.missionEvent !== "MISSION_VERIFICATION_RESULT");
  need(cps.filter(c=>c.event_type === "VERIFY_RESULT").length===2+extras.length && extras.length<=1
    && extras.every(c=>c.state.missionEvent === "MISSION_MODEL_ROUTE_OUTCOME" && c.state.finalCorrect===true
      && c.state.published===true && Date.parse(c.created_at)>=Date.parse(attempts[2].ended_at)
      && Date.parse(c.created_at)<=Date.parse(row.missionEndedAt)), "unbound completed repair verdict");
  row.completedTurns=attempts;
  return {continuations:2,verdicts:2};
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
  need(last.status === "FAILED_RECOVERABLE" && last.failure_class === "TRANSPORT_DISCONNECT"
    && last.failure_code === "transport_disconnect" && last.failure_summary?.startsWith(prefix), "waiting repair legacy failure");
  const error=JSON.parse(last.failure_summary.slice(prefix.length));
  const authPrefix="stream disconnected before completion: ChatGPT authentication is required: ";
  need(Object.keys(error).sort().join() === "additionalDetails,codexErrorInfo,message"
    && error.codexErrorInfo === "other" && error.additionalDetails === null
    && typeof error.message === "string" && error.message.startsWith(authPrefix)
    && error.message.length>authPrefix.length, "waiting repair explicit authentication error");
  last.terminalError={message:error.message,codex_error_info:error.codexErrorInfo};
  const cps=db.prepare("SELECT * FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence").all(row.missionId)
    .map(c=>{need(hash(c.state_json)===c.state_hash && dated(c.created_at),"waiting repair checkpoint bytes");return {...c,state:JSON.parse(c.state_json)};});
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
  row.waitingTurns=attempts;row.initialFinalHash=finalHash;
  return {continuations:attempts.length-1,verdicts:verdicts.length};
}

function inspectDormantHistory(db, counts, journal) {
  const { QUERIES } = require("./recovery-checkpoint-reader.cjs");
  // The one supported non-SETTLED case is validated against cancelled attempt,
  // approval audit, non-executed operations and CLI terminal below. Never settle
  // or replay that historical ACKNOWLEDGED row during launcher inspection.
  for (const [name, sql] of Object.entries(QUERIES))
    if (name !== "dispatchUnsettled") need(db.prepare(sql).get().n === 0, `pending recovery: ${name}`);
  for (const [table, condition] of [
    ["missions", "status NOT IN ('WAITING_USER','COMPLETED','QUEUED','CANCELLED','FAILED_TERMINAL') OR status IS NULL"],
    ["mission_steps", "status NOT IN ('WAITING_USER','FAILED','COMPLETED','CANCELLED') OR status IS NULL"],
    ["mission_attempts", "status NOT IN ('FAILED_RECOVERABLE','SUCCEEDED','INTERRUPTED') OR component NOT IN ('codex','mission-verifier','verify-gap-repair','mission-verifier-restart') OR codex_thread_id IS NULL OR ended_at IS NULL OR datetime(ended_at) IS NULL"],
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
  need(rows.length > 0 && new Set(rows.map(r => r.threadId)).size === rows.length, "dormant thread identity");
  const verifiers = db.prepare("SELECT * FROM mission_attempts WHERE component!='codex'").all();
  const verdicts = db.prepare("SELECT * FROM mission_verification_results").all();
  let verified = 0, boundVerdicts = 0;
  for (const row of rows) {
    need(typeof row.turnId === "string" && row.turnId.length > 0, "work turn identity missing");
    if (row.missionStatus === "WAITING_USER") {
      if(row.attemptStatus === "SUCCEEDED") {
        const bound=inspectWaitingRepairHistory(db,row);verified+=bound.continuations;boundVerdicts+=bound.verdicts;
      } else need(row.attemptStatus === "FAILED_RECOVERABLE" && ["WAITING_USER", "FAILED"].includes(row.stepStatus), "failed history mismatch");
    } else if (row.missionStatus === "CANCELLED") {
      need(row.attemptStatus === "INTERRUPTED" && row.stepStatus === "CANCELLED" && dated(row.missionEndedAt)
        && Date.parse(row.missionEndedAt) >= Date.parse(row.endedAt), "cancelled history mismatch");
    } else if (row.missionStatus === "FAILED_TERMINAL") {
      const bound = inspectFailedHistory(db,row); verified += bound.continuations; boundVerdicts += bound.verdicts;
    } else {
      need(row.missionStatus === "COMPLETED" && row.attemptStatus === "SUCCEEDED" && row.stepStatus === "COMPLETED", "completed history mismatch");
      if (verifiers.some(v=>v.mission_id === row.missionId && v.component === "verify-gap-repair")) {
        const bound=inspectCompletedRepairHistory(db,row);verified+=bound.continuations;boundVerdicts+=bound.verdicts;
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
  need(verifiers.length === verified && verdicts.length === boundVerdicts, "unbound verifier history");
  need(counts.missions === rows.length + queued.length && counts.mission_attempts === rows.length + verified, "unbound mission/attempt history");
  for (const table of ["mission_steps", "session_links",
    "dispatch_attempts", "work_turn_sequences", "sequenced_work_turns"]) {
    need(counts[table] === rows.length, `unbound dormant ${table}`);
  }
  inspectSettledTools(db, counts, rows);
  // releaseMissionLease clears all three ownership fields, but keeps thread_id.
  // Correlate that retained row with the already validated terminal attempt;
  // neither an orphan thread nor a partially cleared lease is a released lease.
  need(db.prepare(`SELECT count(*) n FROM mission_thread_leases l LEFT JOIN mission_attempts a
    ON a.codex_thread_id=l.thread_id WHERE a.id IS NULL
      OR (l.mission_id IS NOT NULL AND l.mission_id IS NOT a.mission_id)
      OR (l.mission_id IS NULL AND (l.owner_instance_id IS NOT NULL OR l.lease_expires_at IS NOT NULL))`)
    .get().n === 0, "unbound thread lease");
  need(db.prepare(`SELECT count(*) n FROM conversations c WHERE c.status IS NOT 'idle'
    AND (c.status IS NOT 'error' OR NOT EXISTS(SELECT 1 FROM missions m WHERE m.conversation_id=c.id))`).get().n === 0,
  "conversation is not dormant");
  // Same complete hash-chain/outbox comparison used by the existing checkpoint
  // reader. Do not run the journal flusher here: it may repair/truncate evidence.
  need(journal !== null, "dormant journal missing");
  const text = journal.toString("utf8"), lines = text.split("\n");
  need(Buffer.from(text).equals(journal) && lines.pop() === "", "incomplete dormant journal");
  const outbox = db.prepare("SELECT sequence,payload,payload_hash,previous_record_hash,flushed_at FROM mission_journal_outbox ORDER BY sequence").all();
  need(lines.length === outbox.length && outbox.length === counts.mission_checkpoints, "dormant journal coverage");
  need(db.prepare(`SELECT count(*) n FROM mission_journal_outbox o LEFT JOIN mission_checkpoints c
    ON c.id=o.checkpoint_id AND c.sequence=o.sequence WHERE c.id IS NULL`).get().n === 0, "unbound journal checkpoint");
  let previous = null;
  for (const [i, line] of lines.entries()) {
    const raw = line.replace(/\r$/, ""), row = outbox[i], record = JSON.parse(raw), sha256 = hash(raw);
    need(row.sequence === i + 1 && row.payload === raw && row.payload_hash === sha256 && row.flushed_at !== null
      && row.previous_record_hash === previous && record.schemaVersion === 1 && record.sequence === i + 1
      && record.previousRecordHash === previous, "dormant journal mismatch");
    previous = sha256;
  }
  return rows;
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

function inspectTerminalRollout(value, expected) {
  const text = value.toString("utf8"), lines = text.split("\n");
  need(Buffer.from(text).equals(value) && lines.pop() === "", "incomplete CLI rollout");
  let meta = false, turn = null, terminal = false, turns = 0, settings = false, lastAt = -Infinity;
  const calls = new Set(), results = new Set(), timeoutCalls = new Set();
  const patchEnds = new Map(), effects = [];
  const patches = [...expected.tools.values()].filter(t=>t.nativePatch);
  const terminalTurns=expected.failedTurns ?? expected.completedTurns ?? expected.waitingTurns;
  for (const line of lines) {
    const record = JSON.parse(line), p = record.payload;
    need(p && Number.isFinite(Date.parse(record.timestamp)), "invalid CLI event");
    const at = Date.parse(record.timestamp); need(at >= lastAt, "CLI event order"); lastAt = at;
    if (record.type === "session_meta") {
      need(!meta && !turns && p.id === expected.threadId && p.cli_version === "0.146.1", "CLI session identity/version");
      if (patches.length) need(typeof p.cwd === "string" && path.isAbsolute(p.cwd)
        && patches.every(t=>key(t.nativePatch.cwd) === key(p.cwd)), "CLI native patch cwd binding");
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
          need(turn && !terminal && p.turn_id === turn && calls.size === results.size + timeoutCalls.size, "CLI terminal identity/order");
          if (timeoutCalls.size) {
            const t = expected.tools.get([...timeoutCalls][0]).denied;
            need(timeoutCalls.size === 1 && p.type === "turn_aborted" && p.error == null
              && at >= Date.parse(t.uiCompletedAt) && at <= Date.parse(expected.endedAt), "CLI timeout cancellation terminal");
          }
          if (terminalTurns) {
            const a = terminalTurns[turns-1];
            need(p.type === "task_complete" && at <= Date.parse(a.ended_at)
              && stableJson(p.error ?? null) === stableJson(a.terminalError), "CLI failed chain terminal/error");
            if(expected.waitingTurns)need(turns===1 ? typeof p.last_agent_message === "string" && hash(p.last_agent_message)===expected.initialFinalHash
              : a.status !== "FAILED_RECOVERABLE" || p.last_agent_message==null, "CLI waiting repair final binding");
          }
          if (turns === 2 || expected.missionStatus === "COMPLETED") need(p.type === "task_complete", "CLI completed history aborted");
          if (expected.missionStatus === "CANCELLED")
            need(p.type === "turn_aborted" && at <= Date.parse(expected.endedAt), "CLI cancelled history not aborted");
          const plans = [...expected.tools.values()].filter(t=>t.nativePlan);
          if (plans.length) {
            const legacy = plans.some(t=>t.nativePlan.legacy);
            need(p.type === "task_complete" && at <= Date.parse(expected.endedAt)
              && stableJson(p.error) === stableJson({message:"stream disconnected before completion: "
                + (legacy ? "App Server side-effect operation requires an exact Approval" : "Invalid operation transition: FAILED -> COMPLETED"),
                codex_error_info:"other"}), "CLI native plan terminal/error");
          }
          const failures = [...expected.tools.values()].filter(t=>t.failed && !t.failed.rawPassthrough);
          if (failures.length) need(failures.length === 1 && p.type === "task_complete"
            && at >= Date.parse(failures[0].failed.uiCompletedAt) && at <= Date.parse(expected.endedAt)
            && stableJson(p.error) === stableJson({message:"stream disconnected before completion: Invalid operation transition: FAILED -> COMPLETED",
              codex_error_info:"other"}), "CLI failed read-only terminal/error");
          const turnPatches=(expected.completedTurns ?? expected.waitingTurns)?patches.filter(t=>t.turnId===turn):patches;
          if (turnPatches.length) need(turnPatches.every(t=>[...expected.tools].some(([id,v])=>v===t&&patchEnds.has(id)))
            && turnPatches.every(({nativePatch:n})=>
            at <= Date.parse(n.dispatchTerminalAt) && (n.completed
              ? p.type === "task_complete" && at >= Date.parse(n.uiCompletedAt) && stableJson(p.error ?? null) === stableJson(n.terminalError)
                && (n.finalMessageSha256 === null || typeof p.last_agent_message === "string" && hash(p.last_agent_message) === n.finalMessageSha256)
              : p.type === "turn_aborted" && p.reason === "interrupted" && p.error == null)), "CLI native patch terminal binding");
          terminal = true;
        } else if (p.type === "patch_apply_end") {
          const n = expected.tools.get(p.call_id)?.nativePatch;
          need(turn && !terminal && turns === 1 && n && p.turn_id === turn && calls.has(p.call_id)
            && !patchEnds.has(p.call_id) && !results.has(p.call_id)
            && at >= Date.parse(n.uiStartedAt) && at <= Date.parse(n.completed ? n.completedAt : n.dispatchTerminalAt)
            && p.success === true && p.status === "completed" && p.stderr === "" && p.stdout === n.stdout
            && stableJson(p.changes) === stableJson({[n.file]:{type:"add",content:n.content}}), "CLI native patch effect binding");
          patchEnds.set(p.call_id,at);
        } else if (p.type === "thread_settings_applied") {
          need(terminal && !settings && (terminalTurns ? turns < terminalTurns.length
            : turns === 1 && expected.verifier), "unexpected CLI settings change"); settings = true;
        } else need(turn && !terminal && ["user_message", "agent_message", "token_count"].includes(p.type), "unsupported CLI event");
      } else if (record.type === "response_item") {
        need(turn && !terminal, "CLI response outside turn");
        if (p.type !== "message") {
          const tool = expected.tools.get(p.call_id);
          need(tool && ((expected.completedTurns ?? expected.waitingTurns) ? tool.turnId===turn
            && p.internal_chat_message_metadata_passthrough?.turn_id===turn && p.namespace==null
            : turns === 1), "CLI tool or unsupported response");
          if (tool.nativePatch) {
            const n = tool.nativePatch;
            need(timeoutCalls.size === 0 && p.namespace == null
              && p.internal_chat_message_metadata_passthrough?.turn_id === expected.turnId
              && at >= Date.parse(n.createdAt) && at <= Date.parse(n.dispatchTerminalAt), "CLI native patch turn/chronology");
            if (p.type === "custom_tool_call") {
              need(!calls.has(p.call_id) && p.name === "apply_patch" && p.status === "completed" && p.input === tool.input
                && at <= Date.parse(n.correlatedAt), "CLI native patch call binding");calls.add(p.call_id);
            } else {
              need(p.type === "custom_tool_call_output" && calls.has(p.call_id) && !results.has(p.call_id)
                && patchEnds.has(p.call_id) && at >= patchEnds.get(p.call_id)
                && (!n.completed || at <= Date.parse(n.completedAt))
                && cliOutputMatches(p.output,n.stdout,0,false), "CLI native patch result binding");results.add(p.call_id);
            }
          } else if (tool.denied?.timeout) {
            const d = tool.denied;
            need(p.type === "function_call" && p.name === "shell_command" && p.namespace == null
              && p.internal_chat_message_metadata_passthrough?.turn_id === expected.turnId
              && typeof p.arguments === "string" && stableJson(JSON.parse(p.arguments)) === tool.input
              && !calls.has(p.call_id) && timeoutCalls.size === 0 && calls.size === results.size
              && at >= Date.parse(d.createdAt) && at <= Date.parse(d.requestedAt), "CLI timeout call/result contradiction");
            calls.add(p.call_id);timeoutCalls.add(p.call_id);
          } else if (tool.failed) {
            const f = tool.failed;
            need(timeoutCalls.size === 0 && p.namespace == null
              && p.internal_chat_message_metadata_passthrough?.turn_id === (f.rawPassthrough?tool.turnId:expected.turnId), "CLI failed read-only turn/namespace");
            if (p.type === "function_call") {
              need(!calls.has(p.call_id) && p.name === tool.name && typeof p.arguments === "string"
                && stableJson(JSON.parse(p.arguments)) === tool.input && at >= Date.parse(f.createdAt)
                && at <= Date.parse(f.dispatchStartedAt), "CLI failed read-only call");calls.add(p.call_id);
            } else {
              need(p.type === "function_call_output" && calls.has(p.call_id) && !results.has(p.call_id)
                && at >= Date.parse(f.dispatchedAt) && at <= Date.parse(f.settledAt)
                && (!f.rawPassthrough || at>=Date.parse(f.uiStartedAt))
                && cliOutputMatches(p.output,tool.output,f.exitCode,false), "CLI failed read-only result");results.add(p.call_id);
            }
          } else if (tool.nativePlan) {
            need(timeoutCalls.size === 0, "CLI tool after timeout cancellation");
            const n = tool.nativePlan;
            need(p.internal_chat_message_metadata_passthrough?.turn_id === expected.turnId
              && at >= Date.parse(n.createdAt) && at <= Date.parse(expected.endedAt)
              && (n.completedAt === null || at <= Date.parse(n.completedAt)), "CLI native plan turn/chronology");
            if (p.type === "function_call") {
              need(!calls.has(p.call_id) && p.name === "update_plan" && p.namespace == null
                && typeof p.arguments === "string" && stableJson(JSON.parse(p.arguments)) === tool.input, "CLI native plan call");
              calls.add(p.call_id);
            } else {
              need(p.type === "function_call_output" && calls.has(p.call_id) && !results.has(p.call_id)
                && p.output === "Plan updated", "CLI native plan result");results.add(p.call_id);
            }
          } else if (tool.denied) {
            need(timeoutCalls.size === 0, "CLI tool after timeout cancellation");
            const d = tool.denied, callType = d.patch ? "custom_tool_call" : "function_call";
            if (p.type === callType) {
              need(!calls.has(p.call_id) && p.name === tool.name
                && (d.patch ? p.input === tool.input : typeof p.arguments === "string" && stableJson(JSON.parse(p.arguments)) === tool.input)
                && at <= Date.parse(d.requestedAt), "CLI denied call mismatch/duplicate");
              calls.add(p.call_id);
            } else {
              need(p.type === (d.patch ? "custom_tool_call_output" : "function_call_output")
                && calls.has(p.call_id) && !results.has(p.call_id) && typeof p.output === "string"
                && (d.patch ? /^aborted by user after \d+(?:\.\d+)?s$/.test(p.output)
                  : p.output === "exec command rejected by user" && at >= Date.parse(d.responseSentAt))
                && at >= Date.parse(d.requestedAt) && at <= Date.parse(expected.endedAt), "CLI denied result mismatch/duplicate");
              results.add(p.call_id);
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
        if (record.type === "turn_context") need(p.turn_id === turn, "CLI context turn mismatch");
      }
    }
  }
  need(meta && terminal && turns === (terminalTurns ? terminalTurns.length : expected.verifier ? 2 : 1)
    && calls.size === expected.tools.size && results.size + timeoutCalls.size === expected.tools.size, "CLI terminal/tool coverage missing");
  for (const {nativePatch:n} of patches) {
    let parent = n.cwd;ordinary(parent,true);
    for (const part of n.segments.slice(0,-1)) { parent=path.join(parent,part);ordinary(parent,true); }
    need(ordinary(n.file).size <= 2n*1024n*1024n, "native patch current file too large");
    const current = bytes(n.file);
    need(current.equals(Buffer.from(n.content,"utf8")), "native patch current effect differs");
    effects.push({path:key(n.file),sha256:hash(current)});
  }
  return effects;
}

// Real SQLite read-only transactions; never construct Workbench or Codex here.
// SQLite can create WAL/SHM sidecars even for a read-only connection. Query a
// private disposable copy of the observed database AND WAL, not the originals.
// Source bytes must still match after inspection; the copy is not an authority.
// SHM is rebuilt for the copy, never read or changed in the source directory.
function inspectUnusedStorage({ workbenchRoot, codexHome }) {
  const { DatabaseSync } = require("node:sqlite");
  const { TABLES, META } = require("./recovery-checkpoint.cjs");
  const summaries = [], fingerprints = [];
  let dormant = [], journal;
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
        if (!permitted.includes(table)) need(counts[table] === 0, `non-empty ${table}`);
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
    if (counts.dispatch_attempts > 0) dormant = inspectDormantHistory(db, counts, journal);
    else {
      for (const table of DORMANT_TABLES.filter(t => !["conversations", "workbench_meta"].includes(t))) {
        need(counts[table] === 0, `non-empty ${table}`);
      }
      need(db.prepare("SELECT count(*) n FROM conversations WHERE status != 'idle' OR status IS NULL").get().n === 0,
        "conversation is not idle");
      need(journal === null || journal.length === 0, "journal has history");
    }
  });
  for (const name of ["artifacts", "attachments"]) fingerprints.push(emptyDirectory(path.join(workbenchRoot, name)));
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
      need(threads.length === dormant.length, "unbound CLI thread");
      for (const thread of threads) {
        const expected = dormant.find(r => r.threadId === thread.id);
        need(expected && typeof thread.rollout_path === "string" && path.isAbsolute(thread.rollout_path), "CLI rollout binding");
        const relative = path.relative(path.toNamespacedPath(path.join(codexHome, "sessions")), path.toNamespacedPath(thread.rollout_path));
        need(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
          && !expectedRollouts.has(rolloutKey(thread.rollout_path)), "CLI rollout scope");
        need(expected.rolloutPath === null || rolloutKey(expected.rolloutPath) === rolloutKey(thread.rollout_path), "CLI rollout path mismatch");
        expectedRollouts.set(rolloutKey(thread.rollout_path), expected);
      }
    } : undefined);
  const observed = new Set();
  fingerprints.push(emptyDirectory(path.join(codexHome, "sessions"), dormant.length ? (file, value) => {
    const expected = expectedRollouts.get(rolloutKey(file)); need(expected, "unbound CLI rollout");
    fingerprints.push(hash(JSON.stringify(inspectTerminalRollout(value, expected)))); observed.add(rolloutKey(file));
  } : undefined));
  need(observed.size === expectedRollouts.size, "CLI rollout missing");
  for (const name of ["archived_sessions", "shell_snapshots"]) fingerprints.push(emptyDirectory(path.join(codexHome, name)));
  need(optional(path.join(codexHome, "auth.json")) === null, "CLI authentication is present");
  return { sha256: hash(JSON.stringify({ summaries, fingerprints })), summaries };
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
      storageSha256: before.sha256, businessOperationsReplayed: 0 };
  } finally { await release(); }
}

module.exports = { reconcileUnusedRuntime, inspectUnusedStorage, inspectProcesses, assertProcessInventory };

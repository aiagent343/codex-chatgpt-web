import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { CodexParsedRequest } from "../../types";
import { extractChatGptTurnEnvironment, extractChatGptTurnIdentity } from "../../adapters/chatgpt-web/environment";
import type { MissionOperationRecord } from "./types";
import type { MissionRepository } from "./repository";

export interface DirectScriptRevision { schemaVersion: 1; path: string; sha256: string; bytes: number }
export interface ScriptRevisionLineage { previousOperationId: string; patchOperationId: string }
export interface ScriptOperationIdentity { operationKey: string; revisionLineage?: ScriptRevisionLineage }
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const pathKey = (v: string) => process.platform === "win32" ? resolve(v).toLowerCase() : resolve(v);
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex");

export function directPowerShellScriptName(toolName: string, input: Record<string, unknown>): string | null {
  return toolName === "shell_command" && typeof input.command === "string"
    ? /^\.[\\/]([A-Za-z0-9_-][A-Za-z0-9_.-]*\.ps1)$/.exec(input.command)?.[1] ?? null : null;
}

/** Bounded observation, not execution authority. Complex commands/dependencies remain unsupported. */
export function directScriptRevision(parsed: CodexParsedRequest, toolName: string,
  input: Record<string, unknown>): DirectScriptRevision | null {
  try {
    const environment = extractChatGptTurnEnvironment(parsed);
    if (environment.sandboxPolicy.type !== "workspaceWrite") return null;
    return readDirectPowerShellScript(environment.cwd, toolName, input)?.revision ?? null;
  } catch { return null; }
}

/** Caller must supply a trusted native-task cwd, never a model-selected workdir.
 * Bytes are for read-only preflight only; a snapshot is NOT proof of executed bytes or zero effects. */
export function readDirectPowerShellScript(cwd: string, toolName: string,
  input: Record<string, unknown>): { revision: DirectScriptRevision; bytes: Buffer } | null {
  const name = directPowerShellScriptName(toolName, input);
  if (!name) return null;
  let fd: number | undefined;
  try {
    if (!isAbsolute(cwd)) return null;
    if (input.workdir !== undefined && (typeof input.workdir !== "string" || !isAbsolute(input.workdir)
      || pathKey(input.workdir) !== pathKey(cwd))) return null;
    const path = join(cwd, name);
    // Refuse aliases, symlinks and non-files; observe at most 256 KiB, never an arbitrary command path.
    if (pathKey(realpathSync(cwd)) !== pathKey(cwd) || pathKey(realpathSync(path)) !== pathKey(path)
      || lstatSync(path).isSymbolicLink()) return null;
    fd = openSync(path, "r");
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size === 0 || before.size > 256 * 1024) return null;
    const buffer = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = readSync(fd, buffer, count, buffer.length - count, null);
      if (n === 0) break;
      count += n;
    }
    const bytes = buffer.subarray(0, count), after = fstatSync(fd);
    if (bytes.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs || after.ino !== before.ino || after.dev !== before.dev) return null;
    return { revision: { schemaVersion: 1, path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length }, bytes };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function acknowledged(parsed: CodexParsedRequest, operation: MissionOperationRecord): boolean {
  const callId = record(operation.expectedEffect).relayCallId;
  const items = record(parsed._rawBody).input;
  if (typeof callId !== "string" || !Array.isArray(items)) return false;
  const calls = items.filter(v => record(v).call_id === callId && ["function_call", "custom_tool_call"].includes(record(v).type as string));
  const outputs = items.filter(v => record(v).call_id === callId && ["function_call_output", "custom_tool_call_output"].includes(record(v).type as string));
  if (calls.length !== 1 || outputs.length !== 1 || items.indexOf(calls[0]) >= items.indexOf(outputs[0])) return false;
  const call = record(calls[0]), output = record(outputs[0]);
  if (call.name !== operation.toolName || call.namespace != null || typeof output.output !== "string" || !output.output.trim()) return false;
  const input = record(operation.input);
  if (operation.toolName === "apply_patch") return call.type === "custom_tool_call" && call.input === input.input;
  try {
    const args = record(JSON.parse(call.arguments as string));
    const keys = Object.keys(input).sort();
    return call.type === "function_call" && JSON.stringify(Object.keys(args).sort()) === JSON.stringify(keys)
      && keys.every(key => JSON.stringify(args[key]) === JSON.stringify(input[key]));
  } catch { return false; }
}

/** Only a new, acknowledged native decision after a settled same-turn patch can acquire a revision key.
 * Old call IDs, historical rows, unknown/active effects and unchanged bytes retain their existing identity.
 * This never grants approval, changes safety classification or reopens a completed operation.
 */
export function resolveScriptOperationIdentity(repository: MissionRepository, parsed: CodexParsedRequest,
  input: { missionId: string; stepId: string; attemptId: string; toolName: string; canonicalInputHash: string;
    baseKey: string; callId: string; revision: DirectScriptRevision | null }): ScriptOperationIdentity {
  const retained = (operationKey: string): ScriptOperationIdentity => ({ operationKey });
  const all = repository.listOperations(input.missionId);
  const family = all.filter(op => op.stepId === input.stepId && op.toolName === input.toolName
    && op.canonicalInputHash === input.canonicalInputHash);
  // Non-script calls and legacy records retain their original keying behavior.
  if (!input.revision && !family.some(op => record(op.expectedEffect).directScriptRevision)) return retained(input.baseKey);
  const sameCall = family.find(op => record(op.expectedEffect).relayCallId === input.callId);
  if (sameCall) return retained(sameCall.operationKey);
  const current = family.at(-1);
  if (!current) return retained(input.baseKey);
  const unchanged = current.operationKey;
  const revision = input.revision, previous = record(record(current.expectedEffect).directScriptRevision);
  const identity = extractChatGptTurnIdentity(parsed);
  const nativeSettled = (op: MissionOperationRecord, proof: string) => {
    const observed = record(op.observedEffect), expected = record(op.expectedEffect), output = record(op.output);
    return op.status === "COMPLETED" && op.attemptId === input.attemptId && op.outputHash === digest(op.output)
      && op.completedAt !== null && observed[proof] === true && observed.appServerStatus === "completed"
      && observed.codexItemId === expected.relayCallId && typeof expected.relayCallId === "string"
      && !!identity.threadId && !!identity.turnId && observed.codexThreadId === identity.threadId
      && observed.codexTurnId === identity.turnId && output.status === "completed";
  };
  if (!revision || previous.schemaVersion !== 1 || typeof previous.path !== "string"
    || pathKey(previous.path) !== pathKey(revision.path) || typeof previous.sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(previous.sha256) || previous.sha256 === revision.sha256
    || !nativeSettled(current, "nativeCommandResultObserved") || record(current.output).exitCode !== 0
    || typeof record(current.observedEffect).codexExecutionCwd !== "string"
    || pathKey(record(current.observedEffect).codexExecutionCwd as string) !== pathKey(dirname(revision.path))
    || !acknowledged(parsed, current)) return retained(unchanged);
  if (all.some(op => ["UNKNOWN", "PREPARED", "DISPATCHING", "DISPATCHED"].includes(op.status)
    || (op.status === "FAILED" && !["READ_ONLY", "IDEMPOTENT"].includes(op.safetyClass)))) return retained(unchanged);
  const approvals = repository.database.sqlite.query(`SELECT COUNT(*) AS n FROM approval_requests
    WHERE mission_id=? AND response_state IN ('PENDING','UNKNOWN')`).get(input.missionId) as { n: number };
  if (approvals.n !== 0) return retained(unchanged);
  // Returning to bytes already evaluated is still reconciliation, not a new operation.
  const priorRevision = family.find(op => record(record(op.expectedEffect).directScriptRevision).sha256 === revision.sha256);
  if (priorRevision) return retained(priorRevision.operationKey);
  const checkpoints = repository.listCheckpoints(input.missionId);
  const completionSequence = (id: string) => {
    const operation = all.find(op => op.id === id);
    const completed = checkpoints.filter(c => c.operationId === id && c.eventType === "TOOL_COMPLETED");
    if (!operation || completed.length !== 1) return -1;
    const c = completed[0]!, state = record(c.state);
    return c.missionId === input.missionId && c.stepId === input.stepId && c.attemptId === input.attemptId
      && c.stateHash === digest(c.state) && state.operationId === id && state.status === "COMPLETED"
      && state.outputHash === operation.outputHash && state.authoritative === true && state.toolResultCommitted === true
      ? c.sequence : -1;
  };
  const originalSequence = completionSequence(current.id);
  if (originalSequence < 0) return retained(unchanged);
  const patch = all.find(op => op.toolName === "apply_patch" && op.stepId === input.stepId
    && nativeSettled(op, "nativeFileResultObserved") && completionSequence(op.id) > originalSequence
    && acknowledged(parsed, op) && Array.isArray(record(op.output).changes)
    && (record(op.output).changes as unknown[]).some(value => {
      const change = record(value), kind = record(change.kind);
      return typeof change.path === "string" && isAbsolute(change.path) && pathKey(change.path) === pathKey(revision.path)
        && kind.type === "update" && kind.move_path == null && kind.movePath == null
        && typeof change.diff === "string" && change.diff.trim().length > 0;
    }));
  // Persist these existing operation references with the prepared operation.
  // Recovery must verify their original native results/checkpoints, not guess
  // a predecessor from the newest file or from array order after a restart.
  return patch ? { operationKey: `${input.baseKey}:script:${revision.sha256}`,
    revisionLineage: { previousOperationId: current.id, patchOperationId: patch.id } } : retained(unchanged);
}

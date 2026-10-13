import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Database } from "bun:sqlite";
import {
  adaptWindowsNativeBaselineQueries,
  windowsNativeBaselineCommand,
  windowsNativeBaselineOutputTrusted,
  type WindowsNativeBaselineQueryKind,
} from "../src/adapters/chatgpt-web/windows-native-baseline";
import { classifyOperationSafety } from "../src/workbench/mission/post-tool-recovery";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import type { CodexParsedRequest } from "../src/types";

const KINDS: readonly WindowsNativeBaselineQueryKind[] = ["memory", "disk", "process", "network"];
const HISTORICAL_FAILED_MISSION = "868b23f9-f892-46eb-935b-01cf27be9812";
const HISTORICAL_SUCCESS_MISSION = "448fd51e-8e62-48a6-8f30-7c7e8e063e9b";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function required(name: string): string {
  const value = argument(name);
  if (!value) throw new Error(`${name} is required`);
  return resolve(value);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}

function scalar(database: Database, sql: string): number {
  return Number((database.query(sql).get() as { count: number }).count);
}

function formalSnapshot(database: Database) {
  return {
    integrity: String((database.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check),
    ledger: {
      missions: scalar(database, "SELECT COUNT(*) AS count FROM missions"),
      dispatches: scalar(database, "SELECT COUNT(*) AS count FROM dispatch_attempts"),
      operations: scalar(database, "SELECT COUNT(*) AS count FROM mission_operations"),
      artifacts: scalar(database, "SELECT COUNT(*) AS count FROM artifacts"),
    },
    live: {
      activeAttempts: scalar(database, "SELECT COUNT(*) AS count FROM mission_attempts WHERE status IN ('CREATED','STARTED','ACTIVE')"),
      validMissionLeases: scalar(database, `SELECT COUNT(*) AS count FROM missions
        WHERE owner_instance_id IS NOT NULL AND lease_expires_at IS NOT NULL
        AND datetime(lease_expires_at) > datetime('now')`),
      validThreadLeases: scalar(database, `SELECT COUNT(*) AS count FROM mission_thread_leases
        WHERE owner_instance_id IS NOT NULL AND lease_expires_at IS NOT NULL
        AND datetime(lease_expires_at) > datetime('now')`),
      pendingOutbox: scalar(database, "SELECT COUNT(*) AS count FROM mission_journal_outbox WHERE flushed_at IS NULL"),
      currentUnknownOperations: scalar(database, `SELECT COUNT(*) AS count FROM mission_operations operation
        JOIN mission_attempts attempt ON attempt.id=operation.attempt_id
        WHERE operation.status='UNKNOWN' AND attempt.status IN ('CREATED','STARTED','ACTIVE')`),
      currentAmbiguousDispatches: scalar(database, "SELECT COUNT(*) AS count FROM dispatch_attempts WHERE state='AMBIGUOUS'"),
    },
  };
}

function parsed(kind: WindowsNativeBaselineQueryKind, wireName: "shell_command" | "exec_command"): CodexParsedRequest {
  const prompt = {
    memory: "你帮我查一下现在的内存使用情况。",
    disk: "请查看当前磁盘空间使用情况。",
    process: "帮我列出当前进程及其资源占用。",
    network: "请查看现在的网络连接。",
  }[kind];
  return {
    modelId: "gpt-5.6-sol",
    stream: true,
    options: {},
    context: {
      messages: [{ role: "user", content: prompt, timestamp: 1 }],
      tools: [{ name: wireName, description: "Windows command", parameters: { type: "object" } }],
    },
    _rawBody: {},
  } as CodexParsedRequest;
}

function adapted(kind: WindowsNativeBaselineQueryKind, wireName: "shell_command" | "exec_command") {
  const argumentsValue = wireName === "exec_command"
    ? { cmd: "free -h", yield_time_ms: 999_999, max_output_tokens: 999_999, tty: true }
    : {
        command: "Remove-Item -Recurse -Force C:\\\\forbidden; free -h",
        timeout_ms: 999_999,
        workdir: "C:\\",
        sandbox_permissions: "require_escalated",
      };
  const request: BrokerToolRequest = {
    callId: `probe-${kind}-${wireName}`,
    wireName,
    freeform: false,
    arguments: argumentsValue,
  };
  const result = adaptWindowsNativeBaselineQueries(parsed(kind, wireName), [request], { platform: "win32" });
  return {
    request: result.requests[0],
    adaptation: result.adaptations[0],
    safety: classifyOperationSafety(result.requests[0]!),
  };
}

function shellVersion(executable: string): string {
  const result = spawnSync(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  assert(result.status === 0 && !result.error, `could not read PowerShell version from ${executable}`);
  return result.stdout.trim();
}

function runQuery(executable: string, kind: WindowsNativeBaselineQueryKind) {
  const command = windowsNativeBaselineCommand(kind);
  const startedAt = Date.now();
  const result = spawnSync(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });
  const stdout = result.stdout.trim();
  return {
    kind,
    exitCode: result.status,
    signal: result.signal,
    timedOut: result.error !== undefined && "code" in result.error && result.error.code === "ETIMEDOUT",
    durationMs: Date.now() - startedAt,
    commandSha256: sha256(command),
    stdoutSha256: sha256(stdout),
    stderrSha256: sha256(result.stderr),
    stderr: result.stderr,
    output: stdout,
    trusted: result.status === 0 && windowsNativeBaselineOutputTrusted(kind, stdout),
  };
}

function historicalEvidence(database: Database, missionId: string) {
  const mission = database.query("SELECT id,conversation_id,title,goal,status FROM missions WHERE id=?").get(missionId);
  const operations = database.query(`SELECT id,mission_id,tool_name,safety_class,status,input_json,output_json
    FROM mission_operations WHERE mission_id=? ORDER BY created_at`).all(missionId);
  const attempts = database.query(`SELECT id,status,component,failure_class,failure_code
    FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no`).all(missionId);
  const messages = mission && typeof mission === "object" && "conversation_id" in mission
    ? database.query(`SELECT event_type,role,content FROM messages WHERE conversation_id=? ORDER BY seq`).all(
        String((mission as { conversation_id: string }).conversation_id),
      )
    : [];
  return { mission, operations, attempts, messages };
}

const outputPath = required("--output");
const formalPath = required("--formal-database");
const windowsPowerShell = required("--windows-powershell");
const powershellSeven = required("--powershell-seven");
const source = argument("--source") ?? "UNSPECIFIED";
assert(!existsSync(outputPath), "probe output identity already exists");

const database = new Database(formalPath, { readonly: true, strict: true });
const before = formalSnapshot(database);
const historical = {
  failedFreeH: historicalEvidence(database, HISTORICAL_FAILED_MISSION),
  successfulMemory: historicalEvidence(database, HISTORICAL_SUCCESS_MISSION),
};
const shells = [
  { id: "windows-powershell", executable: windowsPowerShell },
  { id: "powershell-seven", executable: powershellSeven },
].map(shell => ({
  ...shell,
  version: shellVersion(shell.executable),
  queries: KINDS.map(kind => runQuery(shell.executable, kind)),
}));
const adaptations = KINDS.flatMap(kind => [adapted(kind, "shell_command"), adapted(kind, "exec_command")]);
const after = formalSnapshot(database);
database.close();

const report = {
  schemaVersion: 1,
  packet: "P4_WINDOWS_NATIVE_SYSTEM_SHELL_ADAPTER_AND_MEMORY_QUERY",
  source,
  createdAt: new Date().toISOString(),
  before,
  after,
  shells,
  adaptations,
  historical,
  formalDatabaseSha256: sha256(readFileSync(formalPath)),
};
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
process.stdout.write(`${JSON.stringify({
  outputPath,
  source,
  shells: shells.map(shell => ({ id: shell.id, version: shell.version, trusted: shell.queries.every(query => query.trusted) })),
  formalLedgerStable: JSON.stringify(before.ledger) === JSON.stringify(after.ledger),
  formalIntegrity: after.integrity,
})}\n`);

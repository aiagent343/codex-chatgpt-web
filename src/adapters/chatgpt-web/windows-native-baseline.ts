import { createHash } from "node:crypto";
import { namespacedToolName, toolAllowedByChoice, type CodexContentPart, type CodexParsedRequest } from "../../types";
import { ChatGptWebAdapterError } from "./adapter-error";
import type { BrokerToolRequest } from "./turn-broker";

export type WindowsNativeBaselineQueryKind = "memory" | "disk" | "process" | "network";

export interface WindowsNativeBaselineAdaptation {
  kind: WindowsNativeBaselineQueryKind;
  toolName: string;
  boundedWaitMs: number;
  originalCommandSha256: string;
  adaptedCommandSha256: string;
}

export interface WindowsNativeBaselineAdaptationResult {
  requests: BrokerToolRequest[];
  adaptations: WindowsNativeBaselineAdaptation[];
}

export interface WindowsNativeBaselineOptions {
  platform?: NodeJS.Platform;
}

const WINDOWS_NATIVE_BASELINE_COMMANDS: Readonly<Record<WindowsNativeBaselineQueryKind, string>> = Object.freeze({
  memory: "$os=Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop; $totalBytes=[uint64]$os.TotalVisibleMemorySize*1KB; $availableBytes=[uint64]$os.FreePhysicalMemory*1KB; $usedBytes=$totalBytes-$availableBytes; $usagePercent=if($totalBytes -gt 0){[math]::Round(($usedBytes*100.0)/$totalBytes,2)}else{$null}; [pscustomobject]@{kind='memory';totalBytes=$totalBytes;usedBytes=$usedBytes;availableBytes=$availableBytes;usagePercent=$usagePercent}|ConvertTo-Json -Compress",
  disk: "$volumes=@(Get-CimInstance -ClassName Win32_LogicalDisk -Filter \"DriveType=3\" -ErrorAction Stop|ForEach-Object{$totalBytes=[uint64]$_.Size;$freeBytes=[uint64]$_.FreeSpace;$usedBytes=$totalBytes-$freeBytes;$usagePercent=if($totalBytes -gt 0){[math]::Round(($usedBytes*100.0)/$totalBytes,2)}else{$null};[pscustomobject]@{drive=$_.DeviceID;totalBytes=$totalBytes;usedBytes=$usedBytes;freeBytes=$freeBytes;usagePercent=$usagePercent}}); [pscustomobject]@{kind='disk';volumes=$volumes}|ConvertTo-Json -Compress -Depth 4",
  process: "$processes=@(Get-Process -ErrorAction Stop|Sort-Object WorkingSet64 -Descending|Select-Object -First 20|ForEach-Object{[pscustomobject]@{id=$_.Id;name=$_.ProcessName;workingSetBytes=[uint64]$_.WorkingSet64;cpuSeconds=if($_.CPU -ne $null){[math]::Round([double]$_.CPU,2)}else{$null}}}); [pscustomobject]@{kind='process';processes=$processes}|ConvertTo-Json -Compress -Depth 4",
  network: "$connections=@(Get-NetTCPConnection -State Established -ErrorAction Stop|Sort-Object LocalAddress,LocalPort,RemoteAddress,RemotePort|Select-Object -First 50|ForEach-Object{[pscustomobject]@{localAddress=$_.LocalAddress;localPort=$_.LocalPort;remoteAddress=$_.RemoteAddress;remotePort=$_.RemotePort;state=[string]$_.State;owningProcess=$_.OwningProcess}}); [pscustomobject]@{kind='network';connections=$connections}|ConvertTo-Json -Compress -Depth 4",
});

const WINDOWS_NATIVE_BASELINE_BOUNDED_WAIT_MS = 30_000;
const WINDOWS_NATIVE_BASELINE_MAX_OUTPUT_TOKENS = 16_384;

const DIRECT_QUERY_ACTION = /(?:请|帮我|替我|给我)?\s*(?:查(?:询|看)?|查看|显示|获取|列出|报告|检查|看看|告诉我)|(?:check|show|display|list|get|report)\b/i;
const EXPLANATION_OR_IMPLEMENTATION = /(?:为什么|原因|复盘|回顾|历史|之前|曾经|过去|修复|实现|代码|测试|适配|回归|文档|设计|how\s+to|why|fix|implement|code|test|adapter|historical|previous)/i;
const NEGATED_QUERY = /(?:不要|禁止|不得|别|无需|无须|不需要|do\s+not|don't|never|without)\s*.{0,24}(?:查(?:询|看)?|查看|显示|获取|列出|报告|检查|内存|磁盘|进程|网络|memory|disk|process|network)/i;

function messageText(content: string | CodexContentPart[]): string {
  return typeof content === "string"
    ? content
    : content.filter(part => part.type === "text").map(part => part.text).join("\n");
}

export function currentWindowsNativeBaselineIntent(parsed: CodexParsedRequest): WindowsNativeBaselineQueryKind | null {
  const current = [...parsed.context.messages].reverse().find(message => message.role === "user");
  if (!current) return null;
  return windowsNativeBaselineIntentFromText(messageText(current.content));
}

export function windowsNativeBaselineIntentFromText(textInput: string): WindowsNativeBaselineQueryKind | null {
  const text = textInput.trim();
  if (!text || !DIRECT_QUERY_ACTION.test(text) || NEGATED_QUERY.test(text) || EXPLANATION_OR_IMPLEMENTATION.test(text)) {
    return null;
  }
  const candidates = new Set<WindowsNativeBaselineQueryKind>();
  if (/(?:内存|物理内存|RAM|memory)(?:\s*(?:使用|占用|情况|状态|usage|utili[sz]ation))?/i.test(text)) candidates.add("memory");
  if (/(?:磁盘|硬盘|卷|存储空间|disk|volume)(?:\s*(?:使用|占用|空间|情况|状态|usage))?/i.test(text)) candidates.add("disk");
  if (/(?:进程|process(?:es)?)(?:\s*(?:列表|情况|状态|占用|list|usage))?/i.test(text)) candidates.add("process");
  if (/(?:网络连接|TCP\s*连接|端口连接|network\s+connections?|tcp\s+connections?)/i.test(text)) candidates.add("network");
  return candidates.size === 1 ? [...candidates][0]! : null;
}

function activeCommandToolNames(parsed: CodexParsedRequest): Set<string> {
  const choice = parsed.options.toolChoice;
  if (choice === "none") return new Set();
  return new Set((parsed.context.tools ?? [])
    .filter(tool => !tool.namespace && /^(?:shell_command|exec_command)$/i.test(tool.name))
    .filter(tool => {
      if (!choice || choice === "auto" || choice === "required") return true;
      if ("name" in choice) return namespacedToolName(tool.namespace, tool.name) === choice.name;
      return toolAllowedByChoice(tool, new Set(choice.allowedTools));
    })
    .map(tool => namespacedToolName(tool.namespace, tool.name)));
}

function requestCommand(request: BrokerToolRequest): string | null {
  const key = request.wireName.toLowerCase() === "exec_command" ? "cmd" : "command";
  const value = request.arguments?.[key];
  return typeof value === "string" ? value : null;
}

function canonicalRequest(request: BrokerToolRequest, command: string): BrokerToolRequest {
  const execCommand = request.wireName.toLowerCase() === "exec_command";
  return {
    callId: request.callId,
    wireName: request.wireName,
    freeform: false,
    arguments: execCommand
      ? {
          cmd: command,
          yield_time_ms: WINDOWS_NATIVE_BASELINE_BOUNDED_WAIT_MS,
          max_output_tokens: WINDOWS_NATIVE_BASELINE_MAX_OUTPUT_TOKENS,
        }
      : { command, timeout_ms: WINDOWS_NATIVE_BASELINE_BOUNDED_WAIT_MS },
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class WindowsNativeBaselineAdapterError extends ChatGptWebAdapterError {
  constructor(reason: "ambiguous_command_batch" | "invalid_command_contract", kind: WindowsNativeBaselineQueryKind) {
    super("Windows native baseline query could not be adapted safely before dispatch", {
      status: 422,
      errorType: "invalid_request_error",
      code: "windows_native_baseline_adapter_rejected",
      retryable: false,
      metadata: { reason, kind, toolDispatched: false },
    });
    this.name = "WindowsNativeBaselineAdapterError";
  }
}

/**
 * Resolve direct read-only Windows baseline queries at the Harness boundary. The Browser still
 * decides whether to call a Codex command tool; once it does, this platform adapter replaces only
 * the command payload with a bounded Windows-native query before durable preparation or dispatch.
 */
export function adaptWindowsNativeBaselineQueries(
  parsed: CodexParsedRequest,
  requests: readonly BrokerToolRequest[],
  options: WindowsNativeBaselineOptions = {},
): WindowsNativeBaselineAdaptationResult {
  if ((options.platform ?? process.platform) !== "win32") return { requests: [...requests], adaptations: [] };
  const kind = currentWindowsNativeBaselineIntent(parsed);
  if (!kind) return { requests: [...requests], adaptations: [] };
  const active = activeCommandToolNames(parsed);
  const eligible = requests.filter(request => active.has(request.wireName));
  if (eligible.length !== 1 || requests.length !== 1) {
    throw new WindowsNativeBaselineAdapterError("ambiguous_command_batch", kind);
  }
  const original = requestCommand(eligible[0]!);
  if (original === null || eligible[0]!.freeform) {
    throw new WindowsNativeBaselineAdapterError("invalid_command_contract", kind);
  }
  const command = WINDOWS_NATIVE_BASELINE_COMMANDS[kind];
  const adapted = canonicalRequest(eligible[0]!, command);
  return {
    requests: [adapted],
    adaptations: [{
      kind,
      toolName: adapted.wireName,
      boundedWaitMs: WINDOWS_NATIVE_BASELINE_BOUNDED_WAIT_MS,
      originalCommandSha256: sha256(original),
      adaptedCommandSha256: sha256(command),
    }],
  };
}

export function windowsNativeBaselineCommand(kind: WindowsNativeBaselineQueryKind): string {
  return WINDOWS_NATIVE_BASELINE_COMMANDS[kind];
}

export function windowsNativeBaselineKindForOperation(
  toolName: string,
  input: unknown,
): WindowsNativeBaselineQueryKind | null {
  if (!/^(?:shell_command|exec_command)$/i.test(toolName) || !input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const command = typeof record.command === "string" ? record.command : typeof record.cmd === "string" ? record.cmd : null;
  if (!command) return null;
  for (const kind of Object.keys(WINDOWS_NATIVE_BASELINE_COMMANDS) as WindowsNativeBaselineQueryKind[]) {
    if (command === WINDOWS_NATIVE_BASELINE_COMMANDS[kind]) return kind;
  }
  return null;
}

function finiteNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).sort().join("\0") === [...keys].sort().join("\0");
}

function byteCount(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function byteTupleValid(record: Record<string, unknown>, availableKey: "availableBytes" | "freeBytes"): boolean {
  const total = byteCount(record, "totalBytes");
  const used = byteCount(record, "usedBytes");
  const available = byteCount(record, availableKey);
  const percent = finiteNumber(record, "usagePercent");
  return total !== null && total > 0 && used !== null && used >= 0 && available !== null && available >= 0
    && total - used - available === 0 && percent !== null && percent >= 0 && percent <= 100
    && Math.abs(percent - (used * 100 / total)) <= 0.02;
}

/** Validate the exact JSON contract emitted by the canonical read-only query. */
export function windowsNativeBaselineOutputTrusted(kind: WindowsNativeBaselineQueryKind, output: string): boolean {
  let value: unknown;
  try { value = JSON.parse(output.trim()); } catch { return false; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.kind !== kind) return false;
  if (kind === "memory") {
    return exactKeys(record, ["kind", "totalBytes", "usedBytes", "availableBytes", "usagePercent"])
      && byteTupleValid(record, "availableBytes");
  }
  if (kind === "disk") {
    return exactKeys(record, ["kind", "volumes"])
      && Array.isArray(record.volumes) && record.volumes.length > 0 && record.volumes.every(item => (
      item !== null && typeof item === "object" && !Array.isArray(item)
      && exactKeys(item as Record<string, unknown>, ["drive", "totalBytes", "usedBytes", "freeBytes", "usagePercent"])
      && /^[A-Za-z]:$/.test(String((item as Record<string, unknown>).drive))
      && byteTupleValid(item as Record<string, unknown>, "freeBytes")
    ));
  }
  if (kind === "process") {
    return exactKeys(record, ["kind", "processes"])
      && Array.isArray(record.processes) && record.processes.length > 0 && record.processes.length <= 20
      && record.processes.every(item => item !== null && typeof item === "object" && !Array.isArray(item)
        && exactKeys(item as Record<string, unknown>, ["id", "name", "workingSetBytes", "cpuSeconds"])
        && Number.isSafeInteger((item as Record<string, unknown>).id)
        && ((item as Record<string, unknown>).id as number) >= 0
        && typeof (item as Record<string, unknown>).name === "string"
        && ((item as Record<string, unknown>).name as string).length > 0
        && byteCount(item as Record<string, unknown>, "workingSetBytes") !== null
        && ((item as Record<string, unknown>).cpuSeconds === null
          || finiteNumber(item as Record<string, unknown>, "cpuSeconds") !== null));
  }
  return exactKeys(record, ["kind", "connections"])
    && Array.isArray(record.connections) && record.connections.length <= 50
    && record.connections.every(item => item !== null && typeof item === "object" && !Array.isArray(item)
      && exactKeys(item as Record<string, unknown>, [
        "localAddress", "localPort", "remoteAddress", "remotePort", "state", "owningProcess",
      ])
      && typeof (item as Record<string, unknown>).localAddress === "string"
      && typeof (item as Record<string, unknown>).remoteAddress === "string"
      && typeof (item as Record<string, unknown>).state === "string"
      && Number.isInteger((item as Record<string, unknown>).localPort)
      && ((item as Record<string, unknown>).localPort as number) >= 0
      && ((item as Record<string, unknown>).localPort as number) <= 65_535
      && Number.isInteger((item as Record<string, unknown>).remotePort)
      && ((item as Record<string, unknown>).remotePort as number) >= 0
      && ((item as Record<string, unknown>).remotePort as number) <= 65_535
      && Number.isSafeInteger((item as Record<string, unknown>).owningProcess)
      && ((item as Record<string, unknown>).owningProcess as number) >= 0);
}

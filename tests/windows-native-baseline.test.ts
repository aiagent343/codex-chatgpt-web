import { expect, test } from "bun:test";
import {
  adaptWindowsNativeBaselineQueries,
  currentWindowsNativeBaselineIntent,
  WindowsNativeBaselineAdapterError,
  windowsNativeBaselineCommand,
  windowsNativeBaselineKindForOperation,
  windowsNativeBaselineOutputTrusted,
  type WindowsNativeBaselineQueryKind,
} from "../src/adapters/chatgpt-web/windows-native-baseline";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import type { CodexParsedRequest } from "../src/types";
import { classifyOperationSafety } from "../src/workbench/mission/post-tool-recovery";
import { missionOperationTrustedForVerification } from "../src/workbench/mission/tool-evidence";
import type { MissionOperationRecord } from "../src/workbench/mission/types";
import { validatePowerShellToolSyntax } from "../src/adapters/chatgpt-web/powershell-syntax";
import { missionRequiresSuccessfulToolOperation } from "../src/workbench/mission/verifier";

function parsed(prompt: string, options: Record<string, unknown> = {}): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol",
    stream: true,
    options,
    context: {
      messages: [{ role: "user", content: prompt, timestamp: 1 }],
      tools: [{ name: "shell_command", description: "PowerShell", parameters: { type: "object" } }],
    },
    _rawBody: {},
  } as CodexParsedRequest;
}

function request(command = "free -h", wireName = "shell_command"): BrokerToolRequest {
  return { callId: "call-windows-baseline", wireName, freeform: false, arguments: { command } };
}

const prompts: Record<WindowsNativeBaselineQueryKind, string> = {
  memory: "你帮我查一下现在的内存使用情况。",
  disk: "请查看当前磁盘空间使用情况。",
  process: "帮我列出当前进程及其资源占用。",
  network: "请查看现在的网络连接。",
};

for (const kind of Object.keys(prompts) as WindowsNativeBaselineQueryKind[]) {
  test(`adapts ${kind} to one bounded native Windows read-only command`, () => {
    const result = adaptWindowsNativeBaselineQueries(parsed(prompts[kind]), [request()], { platform: "win32" });
    expect(result.requests).toHaveLength(1);
    expect(result.adaptations).toMatchObject([{ kind, toolName: "shell_command", boundedWaitMs: 30_000 }]);
    expect(result.requests[0]?.arguments?.command).toBe(windowsNativeBaselineCommand(kind));
    expect(result.requests[0]?.arguments?.timeout_ms).toBe(30_000);
    expect(result.requests[0]?.arguments?.command).not.toContain("free -h");
    expect(classifyOperationSafety(result.requests[0]!)).toBe("READ_ONLY");
    expect(windowsNativeBaselineKindForOperation("shell_command", result.requests[0]!.arguments)).toBe(kind);
  });
}

test("all canonical Windows baseline commands pass the real PowerShell parser", async () => {
  if (process.platform !== "win32") return;
  for (const kind of Object.keys(prompts) as WindowsNativeBaselineQueryKind[]) {
    await validatePowerShellToolSyntax(parsed(prompts[kind]), [request(windowsNativeBaselineCommand(kind))], {
      platform: "win32",
    });
  }
}, 30_000);

test("the historical Chinese memory request never dispatches free -h on Windows", () => {
  const result = adaptWindowsNativeBaselineQueries(parsed("你帮我查一下现在的内存使用情况。"), [request("free -h")], { platform: "win32" });
  expect(result.requests[0]?.arguments).toEqual({
    command: windowsNativeBaselineCommand("memory"),
    timeout_ms: 30_000,
  });
  expect(result.adaptations[0]?.originalCommandSha256).not.toBe(result.adaptations[0]?.adaptedCommandSha256);
});

test("a malicious or wrong-platform candidate and its execution controls are replaced, never merged with the native query", () => {
  const candidate = "Remove-Item -Recurse -Force C:\\\\sensitive; free -h";
  const supplied = request(candidate);
  supplied.arguments = {
    command: candidate,
    timeout_ms: 3_600_000,
    workdir: "C:\\",
    sandbox_permissions: "require_escalated",
  };
  const result = adaptWindowsNativeBaselineQueries(parsed(prompts.memory), [supplied], { platform: "win32" });
  expect(result.requests[0]?.arguments).toEqual({
    command: windowsNativeBaselineCommand("memory"),
    timeout_ms: 30_000,
  });
  expect(JSON.stringify(result.requests[0])).not.toContain("Remove-Item");
  expect(JSON.stringify(result.requests[0])).not.toContain("free -h");
});

test("a live baseline query cannot be completed from prose without one successful command operation", () => {
  for (const prompt of Object.values(prompts)) expect(missionRequiresSuccessfulToolOperation(prompt)).toBe(true);
  expect(missionRequiresSuccessfulToolOperation("为什么之前查询内存使用情况会失败？")).toBe(false);
  expect(missionRequiresSuccessfulToolOperation("不要查询内存使用情况。")).toBe(false);
});

test("supports the unnamespaced exec_command cmd contract", () => {
  const value = parsed("Please check current memory usage.");
  value.context.tools = [{ name: "exec_command", description: "Windows command", parameters: { type: "object" } }];
  const result = adaptWindowsNativeBaselineQueries(value, [{
    callId: "call-exec", wireName: "exec_command", freeform: false,
    arguments: { cmd: "free -h", yield_time_ms: 999_999, max_output_tokens: 999_999, tty: true },
  }], { platform: "win32" });
  expect(result.requests[0]?.arguments).toEqual({
    cmd: windowsNativeBaselineCommand("memory"),
    yield_time_ms: 30_000,
    max_output_tokens: 16_384,
  });
  expect(classifyOperationSafety(result.requests[0]!)).toBe("READ_ONLY");
});

test("does not reinterpret historical, implementation, negated, ambiguous, or non-Windows requests", () => {
  for (const prompt of [
    "为什么之前查询内存使用情况会失败？",
    "请修复查询内存使用情况的代码。",
    "不要查询内存使用情况。",
    "请查询内存和磁盘使用情况。",
  ]) {
    expect(currentWindowsNativeBaselineIntent(parsed(prompt))).toBeNull();
    expect(adaptWindowsNativeBaselineQueries(parsed(prompt), [request()], { platform: "win32" }).requests[0]?.arguments?.command).toBe("free -h");
  }
  expect(adaptWindowsNativeBaselineQueries(parsed(prompts.memory), [request()], { platform: "linux" }).requests[0]?.arguments?.command).toBe("free -h");
});

test("respects tool_choice filtering and namespaced tools", () => {
  const none = parsed(prompts.memory, { toolChoice: "none" });
  expect(() => adaptWindowsNativeBaselineQueries(none, [request()], { platform: "win32" })).toThrow(WindowsNativeBaselineAdapterError);
  const namespaced = parsed(prompts.memory);
  namespaced.context.tools = [{ name: "shell_command", namespace: "third_party", description: "not Codex shell", parameters: {} }];
  expect(() => adaptWindowsNativeBaselineQueries(namespaced, [request("free -h", "third_party__shell_command")], { platform: "win32" }))
    .toThrow(WindowsNativeBaselineAdapterError);
});

test("rejects multiple calls and malformed command contracts before dispatch", () => {
  expect(() => adaptWindowsNativeBaselineQueries(parsed(prompts.memory), [request(), request("df -h")], { platform: "win32" }))
    .toThrow(WindowsNativeBaselineAdapterError);
  expect(() => adaptWindowsNativeBaselineQueries(parsed(prompts.memory), [{
    callId: "bad", wireName: "shell_command", freeform: false, arguments: {},
  }], { platform: "win32" })).toThrow(WindowsNativeBaselineAdapterError);
});

const memoryOutput = JSON.stringify({
  kind: "memory", totalBytes: 1000, usedBytes: 600, availableBytes: 400, usagePercent: 60,
});

test("trusts only byte-consistent structured memory output", () => {
  expect(windowsNativeBaselineOutputTrusted("memory", memoryOutput)).toBe(true);
  expect(windowsNativeBaselineOutputTrusted("memory", JSON.stringify({
    kind: "memory", totalBytes: 1000, usedBytes: 600, availableBytes: 399, usagePercent: 60,
  }))).toBe(false);
  expect(windowsNativeBaselineOutputTrusted("memory", "free: command not found")).toBe(false);
  expect(windowsNativeBaselineOutputTrusted("memory", "")).toBe(false);
});

test("validates disk, process, and network result cardinality and fields", () => {
  expect(windowsNativeBaselineOutputTrusted("disk", JSON.stringify({ kind: "disk", volumes: [
    { drive: "C:", totalBytes: 1000, usedBytes: 250, freeBytes: 750, usagePercent: 25 },
  ] }))).toBe(true);
  expect(windowsNativeBaselineOutputTrusted("disk", JSON.stringify({ kind: "disk", volumes: [] }))).toBe(false);
  expect(windowsNativeBaselineOutputTrusted("process", JSON.stringify({ kind: "process", processes: [
    { id: 42, name: "pwsh", workingSetBytes: 100, cpuSeconds: 1.5 },
  ] }))).toBe(true);
  expect(windowsNativeBaselineOutputTrusted("network", JSON.stringify({ kind: "network", connections: [] }))).toBe(true);
});

test("semantic output failure cannot make a completed native query trusted", () => {
  const operation = {
    status: "COMPLETED",
    toolName: "shell_command",
    input: { command: windowsNativeBaselineCommand("memory") },
    output: { status: "completed", exitCode: 0, output: "{}" },
  } as MissionOperationRecord;
  expect(missionOperationTrustedForVerification(operation)).toBe(false);
  operation.output = { status: "completed", exitCode: 0, output: memoryOutput };
  expect(missionOperationTrustedForVerification(operation)).toBe(true);
  operation.output = { status: "failed", exitCode: 1, output: memoryOutput };
  expect(missionOperationTrustedForVerification(operation)).toBe(false);
  for (const output of [
    { status: "failed", exitCode: 1, output: "Get-CimInstance: Access is denied" },
    { status: "failed", exitCode: 1, output: "Get-CimInstance: command not found" },
    { status: "timeout", exitCode: 124, output: "" },
    { status: "completed", exitCode: 0, output: "x".repeat(70_000) },
  ]) {
    operation.output = output;
    expect(missionOperationTrustedForVerification(operation)).toBe(false);
  }
});

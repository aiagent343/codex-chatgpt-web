import { expect, test } from "bun:test";
import {
  durableToolFailureSignal,
  effectiveToolResultStatus,
  missionOperationTrustedForVerification,
  operationOutputText,
  operationReportsFailure,
} from "../src/workbench/mission/tool-evidence";
import type { MissionOperationRecord } from "../src/workbench/mission/types";

function operation(toolName: string, output: unknown, status: MissionOperationRecord["status"] = "COMPLETED") {
  return { status, toolName, input: {}, output } as MissionOperationRecord;
}

const r6Output = {
  status: "completed",
  result: {
    content: [{ type: "text", text: JSON.stringify({ action: "accept", content: {
      confirmed: true, releaseNote: "formal-isolated-accepted-r6-a3942a88",
    } }) }],
    structuredContent: { action: "accept", content: {
      confirmed: true, releaseNote: "formal-isolated-accepted-r6-a3942a88",
    } },
    _meta: null,
  },
  error: null,
};

test("R6 completed MCP content and structuredContent become non-empty required-tool evidence", () => {
  const text = operationOutputText(r6Output);
  expect(Buffer.byteLength(text)).toBeGreaterThan(0);
  expect(text).toContain("formal-isolated-accepted-r6-a3942a88");
  expect(operationReportsFailure(r6Output)).toBe(false);
  expect(missionOperationTrustedForVerification(
    operation("mcp__zlp_r6_a3942a88__request_release_note", r6Output),
  )).toBe(true);
});

test("MCP semantic output supports content-only, structuredContent-only, both, and Unicode deterministically", () => {
  const contentOnly = { status: "completed", result: { content: [{ type: "text", text: "验收通过 ✓" }] }, error: null };
  const structuredA = { status: "completed", result: { structuredContent: { z: "末", a: { okValue: true } } }, error: null };
  const structuredB = { status: "completed", result: { structuredContent: { a: { okValue: true }, z: "末" } }, error: null };
  expect(operationOutputText(contentOnly)).toBe("验收通过 ✓");
  expect(operationOutputText(structuredA)).toBe(operationOutputText(structuredB));
  expect(operationOutputText(structuredA)).toBe('{"a":{"okValue":true},"z":"末"}');
  expect(operationOutputText(r6Output).split("\n")).toHaveLength(2);
});

test.each([
  null,
  "malformed MCP envelope",
  { status: "completed", result: {}, error: null },
  { status: "completed", result: { content: [] }, error: null },
  { status: "completed", result: { content: [{ type: "text", text: "   " }] }, error: null },
  { status: "completed", result: { structuredContent: {} }, error: null },
  { status: "completed", result: { structuredContent: { status: "completed" } }, error: null },
  { status: "completed", result: { structuredContent: { _meta: { trace: "not evidence" } } }, error: null },
])("empty, malformed, or wrapper-only MCP output is not trusted: %p", output => {
  expect(missionOperationTrustedForVerification(operation("mcp__zlp__tool", output))).toBe(false);
});

test.each([
  { status: "failed", result: { content: [{ type: "text", text: "value" }] }, error: null },
  { status: "cancelled", result: { content: [{ type: "text", text: "value" }] }, error: null },
  { status: "timeout", result: { content: [{ type: "text", text: "value" }] }, error: null },
  { status: "completed", result: { content: [{ type: "text", text: "value" }] }, error: "server error" },
  { status: "completed", result: { content: [{ type: "text", text: "value" }], isError: true }, error: null },
  { status: "completed", result: { content: [{ type: "text", text: "value" }], error: { code: "failed" } }, error: null },
  { status: "completed", result: { content: [{ type: "text", text: "value" }] }, error: null, isError: true },
])("MCP failure semantics override non-empty content: %p", output => {
  expect(operationReportsFailure(output)).toBe(true);
  expect(missionOperationTrustedForVerification(operation("mcp__zlp__tool", output))).toBe(false);
});

test("a strong durable failure marker cannot become trusted MCP success without isError metadata", () => {
  const output = { status: "completed", result: { content: [{ type: "text", text: "FAILED" }] }, error: null };
  expect(operationReportsFailure(output)).toBe(false);
  expect(missionOperationTrustedForVerification(operation("mcp__zlp__tool", output))).toBe(false);
});

test("non-completed or UNKNOWN MCP operations are never trusted", () => {
  expect(missionOperationTrustedForVerification(operation("mcp__zlp__tool", r6Output, "FAILED"))).toBe(false);
  expect(missionOperationTrustedForVerification(operation("mcp__zlp__tool", r6Output, "UNKNOWN"))).toBe(false);
});

test("shell, nested output, and non-MCP file tool evidence retain existing semantics", () => {
  expect(operationOutputText({ output: { output: "shell output" } })).toBe("shell output");
  expect(missionOperationTrustedForVerification(operation("shell_command", { status: "completed", exitCode: 0, output: "ok" }))).toBe(true);
  expect(missionOperationTrustedForVerification(operation("shell_command", { status: "completed", exitCode: 1, output: "ok" }))).toBe(false);
  expect(missionOperationTrustedForVerification(operation("shell_command", { status: "completed", exitCode: 0, output: "FAILED" }))).toBe(false);
  expect(missionOperationTrustedForVerification(operation("apply_patch", { status: "completed", changes: ["result.md"] }))).toBe(true);
});

test("PowerShell non-terminating errors override nominal completed and exit zero only in visible Tool Result status", () => {
  const output = { status: "completed", exitCode: 0, output: [
    "$.Name: The term '$.Name' is not recognized as a name of a cmdlet.",
    "CategoryInfo : ObjectNotFound: ($.Name:String) [], CommandNotFoundException",
    "FileNotFoundError: [Errno 2] No such file or directory: ''",
  ].join("\r\n") };
  expect(operationReportsFailure(output)).toBe(true);
  expect(effectiveToolResultStatus("completed", output)).toBe("failed");
  expect(missionOperationTrustedForVerification(operation("shell_command", output))).toBe(false);
  expect(effectiveToolResultStatus("completed", { status: "completed", exitCode: 0, output: "9 files" }))
    .toBe("completed");
});

test.each([
  'history.log:42: Traceback (most recent call last):',
  String.raw`F:\source files\历史.log:42: Traceback (most recent call last):`,
  '/workspace/fixture.ts:12: const sample = "ParserError";',
  'fixture.ts:42: const sample = "CommandNotFoundException";',
  'fixture.ts:43: const sample = "CategoryInfo : ObjectNotFound";',
  'docs.md:9: npm ERR! example diagnostic',
  'docs.md:10: error TS1000: example diagnostic',
  'test.log:3: 2 failed, 1 passed',
  'history.log:9: invalid patch example',
  'const marker = "Traceback (most recent call last):";',
  '{"sample":"ParserError: illustrative output"}',
  'The documentation mentions tests failed and ELIFECYCLE.',
  'FAILED_SAMPLE = "historical diagnostic";',
  '    errors = []',
  '        errors.append(f"service failed: {exc}")',
  '    errors += ["missing result"]',
  'errors[0] = "diagnostic data"',
  'error = None',
])("successful inspection content is not a current failure diagnostic: %s", text => {
  const output = { status: "completed", exitCode: 0, output: text };
  const before = JSON.stringify(output);
  expect(durableToolFailureSignal(text)).toBeNull();
  expect(operationReportsFailure(output)).toBe(false);
  expect(effectiveToolResultStatus("completed", output)).toBe("completed");
  expect(missionOperationTrustedForVerification(operation("shell_command", output))).toBe(true);
  expect(operationOutputText(output)).toBe(text);
  expect(JSON.stringify(output)).toBe(before);
});

test.each([
  'Traceback (most recent call last):\n  File "script.py", line 1\nRuntimeError: failed',
  '  SyntaxError: invalid syntax',
  'ParserError: Unexpected token',
  'CategoryInfo : ObjectNotFound: (missing:String) [], CommandNotFoundException',
  '    + FullyQualifiedErrorId : CommandNotFoundException',
  'At line:1 char:3',
  'ItemNotFoundException',
  'InvalidOperation: invalid member access',
  'npm ERR! missing script: test',
  'ELIFECYCLE Command failed',
  'error TS1000: invalid syntax',
  'src/example.ts(2,4): error TS1000: invalid syntax',
  'FAILED (failures=1)',
  'ERROR collecting tests/test_example.py',
  'ERROR: test_example (tests.TestExample)',
  'ERRORS',
  '================== 2 failed, 1 passed in 0.04s ==================',
  'Tests: 1 failed, 3 passed, 4 total',
  'Test Suites: 1 failed, 2 passed',
  'tests failed',
  'Invalid patch: missing end marker',
  'apply_patch verification failed: expected lines missing',
])("actual diagnostic lines still fail even with a nominal exit zero: %s", text => {
  const output = { status: "completed", exitCode: 0, output: text };
  expect(durableToolFailureSignal(text)).not.toBeNull();
  expect(operationReportsFailure(output)).toBe(true);
  expect(effectiveToolResultStatus("completed", output)).toBe("failed");
  expect(missionOperationTrustedForVerification(operation("shell_command", output))).toBe(false);
});

test("inspection text cannot hide an additional actual diagnostic or explicit failure", () => {
  const text = 'history.log:42: Traceback (most recent call last):';
  for (const extra of [{ exitCode: 7 }, { status: "failed" }, { success: false }, { isError: true },
    { error: "command rejected" }, { timedOut: true }]) {
    expect(operationReportsFailure({ status: "completed", exitCode: 0, output: text, ...extra })).toBe(true);
  }
  expect(operationReportsFailure({ status: "completed", exitCode: 0,
    output: text + '\r\nCategoryInfo : ObjectNotFound' })).toBe(true);
  // A filename/line prefix is not blanket-stripped: compiler diagnostics remain diagnostics.
  expect(operationReportsFailure({ status: "completed", exitCode: 0,
    output: 'src/example.ts:2:4 - error TS1000: invalid syntax' })).toBe(true);
});

test("source error variables do not suppress later real diagnostics or explicit failures", () => {
  const text = '    errors = []\n    errors.append("stored diagnostic")';
  for (const extra of [{ exitCode: 1 }, { status: "failed" }, { success: false }, { isError: true },
    { error: "command rejected" }, { timedOut: true }]) {
    expect(operationReportsFailure({ status: "completed", exitCode: 0, output: text, ...extra })).toBe(true);
  }
  for (const diagnostic of ['ERROR: real diagnostic', 'ERROR collecting tests/test_example.py',
    'CategoryInfo : ObjectNotFound', 'FAILED (errors=1)', 'Traceback (most recent call last):']) {
    expect(operationReportsFailure({ status: "completed", exitCode: 0,
      output: text + '\r\n' + diagnostic })).toBe(true);
  }
  expect(missionOperationTrustedForVerification(operation("shell_command",
    { status: "completed", exitCode: 0, output: text }, "UNKNOWN"))).toBe(false);
});

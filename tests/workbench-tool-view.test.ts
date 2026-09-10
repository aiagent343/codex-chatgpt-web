import { describe, expect, test } from "bun:test";
// @ts-expect-error The Workbench browser module is intentionally plain ESM JavaScript.
import { commandForDisplay, pairToolMessages, previewToolOutput, toolView } from "../src/workbench/web/tool-view.js";

function message(id: string, eventType: string, itemId: string, content: string, metadata = {}) {
  return { id, eventType, itemId, content, metadata };
}

describe("Workbench tool output projection", () => {
  test("pairs each call with its exact namespaced run item and preserves legacy ordering", () => {
    const messages = [
      message("call-a", "TOOL_CALL", "run-a:item_0", "Get-Date"),
      message("call-b", "TOOL_CALL", "run-b:item_0", "Get-Process"),
      message("out-b", "TOOL_OUTPUT", "run-b:item_0", "processes"),
      message("out-a", "TOOL_OUTPUT", "run-a:item_0", "date"),
      message("old-call-1", "TOOL_CALL", "item_0", "one"),
      message("old-out-1", "TOOL_OUTPUT", "item_0", "one output"),
      message("old-call-2", "TOOL_CALL", "item_0", "two"),
      message("old-out-2", "TOOL_OUTPUT", "item_0", "two output"),
    ];
    const pairs = pairToolMessages(messages);
    expect(pairs.get("call-a").content).toBe("date");
    expect(pairs.get("call-b").content).toBe("processes");
    expect(pairs.get("old-call-1").content).toBe("one output");
    expect(pairs.get("old-call-2").content).toBe("two output");
  });

  test("projects stdout and stderr without altering their persisted text", () => {
    const call = message("call", "TOOL_CALL", "run:item_0", '"C:\\Windows\\powershell.exe" -Command Get-Date', { name: "shell_command", status: "in_progress" });
    const success = message("out", "TOOL_OUTPUT", "run:item_0", "line 1\r\n中文 $() {}\r\n", { status: "completed", exitCode: 0 });
    const failed = message("err", "TOOL_OUTPUT", "run:item_0", "ParameterBindingException\r\nstack trace", { status: "failed", exitCode: 1 });
    const semanticFailure = message("semantic", "TOOL_OUTPUT", "run:item_0", "CommandNotFoundException", { status: "failed", exitCode: 0 });
    expect(commandForDisplay(call.content)).toBe("Get-Date");
    expect(toolView(call, success)).toMatchObject({ status: "已完成", outputLabel: "输出（stdout）", full: success.content, exitCode: 0 });
    expect(toolView(call, failed)).toMatchObject({ status: "失败", outputLabel: "错误输出（stderr）", full: failed.content, exitCode: 1 });
    expect(toolView(call, semanticFailure)).toMatchObject({ status: "失败", outputLabel: "错误输出（stderr）",
      full: semanticFailure.content, exitCode: 0 });
  });

  test("previews long output while retaining the complete value for expand and copy", () => {
    const full = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\r\n");
    const result = previewToolOutput(full, 5, 10_000);
    expect(result.truncated).toBeTrue();
    expect(result.preview).not.toContain("line 10");
    expect(result.full).toBe(full);
  });
});

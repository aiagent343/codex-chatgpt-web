import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  artifactAwarePrompt,
  buildCodexArguments,
  isolatedCodexChildEnvironment,
} from "../src/workbench/codex-runner";

const base = {
  conversationId: "conversation",
  prompt: "prompt with \"quotes\", CRLF\r\n中文, $, { }, and `",
  cwd: process.cwd(),
  model: "chatgpt-web/medium",
  effort: "high",
};

describe("Workbench Codex runner contract", () => {
  test("keeps every native Codex subprocess window hidden on Windows", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "workbench", "codex-runner.ts"), "utf8");
    expect(source.match(/windowsHide:\s*true/g)).toHaveLength(2);
  });

  test("places global sandbox options before exec and reads the prompt from stdin", () => {
    const args = buildCodexArguments(base);
    expect(args.slice(0, 6)).toEqual(["-m", "chatgpt-web/medium", "-a", "never", "-s", "danger-full-access"]);
    expect(args).toContain("exec");
    expect(args.at(-1)).toBe("-");
    expect(args).not.toContain(base.prompt);
    expect(args).not.toContain("resume");
  });

  test("applies the bounded Windows sandbox backend override before exec when requested", () => {
    const args = buildCodexArguments(base, "workspace-write", "elevated");
    const overrideIndex = args.indexOf('windows.sandbox="elevated"');
    expect(overrideIndex).toBeGreaterThan(args.indexOf("-C"));
    expect(overrideIndex).toBeLessThan(args.indexOf("exec"));
    expect(args.filter(value => value === 'windows.sandbox="elevated"')).toHaveLength(1);
  });

  test("does not inherit outer Codex Desktop host-control identity into a nested CLI", () => {
    const source = {
      PATH: "C:\\runtime",
      CODEX_APP_TOOLS_PIPE_PATH: "outer-pipe",
      CODEX_CI: "1",
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex_app",
      CODEX_SESSION_ID: "outer-session",
      CODEX_THREAD_ID: "outer-thread",
      CODEX_MCP_NODE_PATH: "C:\\runtime\\node.exe",
      CODEX_WEB_GPT_WORKBENCH_SANDBOX: "workspace-write",
    };
    const isolated = isolatedCodexChildEnvironment(source);

    expect(isolated).toEqual({
      PATH: "C:\\runtime",
      CODEX_MCP_NODE_PATH: "C:\\runtime\\node.exe",
      CODEX_WEB_GPT_WORKBENCH_SANDBOX: "workspace-write",
    });
    expect(source.CODEX_APP_TOOLS_PIPE_PATH).toBe("outer-pipe");
  });

  test("uses codex exec resume with the exact persisted thread id", () => {
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const args = buildCodexArguments({ ...base, threadId });
    expect(args.slice(args.indexOf("exec"))).toEqual([
      "exec", "resume", "--json", "--skip-git-repo-check", threadId, "-",
    ]);
  });

  test("applies a per-run native auto-compaction limit when a bounded continuity caller requests it", () => {
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const normal = buildCodexArguments({ ...base, threadId });
    const checkpoint = buildCodexArguments({ ...base, threadId, modelAutoCompactTokenLimit: 32_000 });
    expect(normal).not.toContain("model_auto_compact_token_limit=32000");
    expect(checkpoint).toContain("model_auto_compact_token_limit=32000");
    expect(checkpoint.slice(checkpoint.indexOf("exec"))).toEqual([
      "exec", "resume", "--json", "--skip-git-repo-check", threadId, "-",
    ]);
    expect(() => buildCodexArguments({ ...base, threadId, modelAutoCompactTokenLimit: 0 }))
      .toThrow("positive integer");
  });

  test("rejects malformed thread ids, efforts, and sandbox modes", () => {
    expect(() => buildCodexArguments({ ...base, threadId: "--last" })).toThrow("invalid Codex thread id");
    expect(() => buildCodexArguments({ ...base, effort: "infinite" })).toThrow("Unsupported reasoning effort");
    expect(() => buildCodexArguments(base, "unsafe-everything")).toThrow("Unsupported Workbench sandbox mode");
  });

  test("requests final semantic Markdown without asking the model to generate PPTX in shell", () => {
    const nonce = "a".repeat(43);
    const prompt = artifactAwarePrompt({ ...base, artifactNonce: nonce });
    expect(prompt).not.toContain(nonce);
    expect(prompt).toContain("必须恰好提供 11 个内容页");
    expect(prompt).toContain("不要使用 #、Markdown 标题、项目符号");
    expect(prompt).toContain("每一轮最多调用一个 shell_command");
    expect(prompt).toContain("不要用 shell 写演示文稿语义稿");
    expect(prompt).not.toContain("ZHILUOPAN_ARTIFACT_RUNTIME");
    expect(prompt).not.toContain("Set-Content");
  });

  test("requests a Harness-owned architecture document artifact without shell file writes", () => {
    const prompt = artifactAwarePrompt({ ...base, artifactNonce: "a".repeat(43), artifactType: "markdown" });
    expect(prompt).toContain("架构文档文件请求");
    expect(prompt).toContain("Codex Harness 负责工具授权");
    expect(prompt).toContain("最终回答只返回完整 Markdown 文档");
    expect(prompt).toContain("目标/范围、组件/模块、数据流/接口、安全/权限、可靠性/恢复、测试/验收");
    expect(prompt).toContain("不要用 shell 写文件");
  });
});

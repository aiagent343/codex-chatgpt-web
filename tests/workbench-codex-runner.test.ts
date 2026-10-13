import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  artifactAwarePrompt,
  withWindowsFileEncodingContext,
  buildCodexArguments,
  isolatedCodexChildEnvironment,
  resolveCodexExecutable,
} from "../src/workbench/codex-runner";

const base = {
  conversationId: "conversation",
  prompt: "prompt with \"quotes\", CRLF\r\n中文, $, { }, and `",
  cwd: process.cwd(),
  model: "chatgpt-web/medium",
  effort: "high",
};

describe("Workbench Codex runner contract", () => {
  test("adds Windows file decoding guidance without modifying the user contract or results", () => {
    const exact = '只执行一次 Get-Content raw.txt\r\n中文、"引号"、$、`，不允许改写命令。';
    const prompt = withWindowsFileEncodingContext(exact, "win32");
    expect(prompt.endsWith(exact)).toBe(true);
    expect(prompt).toContain("Get-Content -Encoding UTF8");
    expect(prompt).toContain("does not select the file decoder");
    expect(prompt).toContain("Preserve a user-specified exact command");
    expect(prompt).toContain("legacy encodings and binary formats");
    expect(prompt).toContain("Do not guess or silently repair");
    expect(prompt).not.toContain("chain-start");
    expect(prompt).not.toContain("pytdx");
    expect(withWindowsFileEncodingContext(exact, "linux")).toBe(exact);
    expect(withWindowsFileEncodingContext(exact, "darwin")).toBe(exact);
  });

  test("keeps artifact and no-tools output contracts intact inside Windows context", () => {
    const contract = artifactAwarePrompt({ ...base, artifactNonce: "a".repeat(43), artifactType: "pdf" });
    const prompt = withWindowsFileEncodingContext(contract, "win32");
    expect(prompt.endsWith(contract)).toBe(true);
    expect(prompt).toContain("Do not add tool calls forbidden by the task");
    expect(prompt).toContain("最终回答只返回一份完整 Markdown 语义文档");
  });

  test("explains Python piped stdout without changing encodings or replaying side effects", () => {
    const exact = '原命令必须逐字执行一次；stdout 必须是原始二进制，不得修改。';
    const prompt = withWindowsFileEncodingContext(exact, "win32");
    expect(prompt.endsWith(exact)).toBe(true);
    expect(prompt).toContain("Python redirected stdout may still use the Windows ANSI code page");
    expect(prompt).toContain("sys.stdout.reconfigure(encoding='utf-8', errors='strict')");
    expect(prompt).toContain("only its text stdout");
    expect(prompt).toContain("lossless ASCII JSON escaping");
    expect(prompt).toContain("binary/custom streams");
    expect(prompt).toContain("Do not replay side effects just because final stdout encoding failed");
    expect(prompt).not.toContain("PYTHONUTF8=");
    expect(prompt).not.toContain("errors='replace'");
    expect(withWindowsFileEncodingContext(exact, "linux")).toBe(exact);
  });

  test("resolves only the managed fixed-version executable and rejects polluted overrides", () => {
    const root = mkdtempSync(join(tmpdir(), "managed codex home "));
    const managed = join(root, ".sandbox-bin", process.platform === "win32" ? "codex.exe" : "codex");
    mkdirSync(join(root, ".sandbox-bin"));
    writeFileSync(managed, "", { flag: "wx" });
    expect(resolveCodexExecutable({ CODEX_WEB_GPT_CODEX_HOME: root, CODEX_WEB_GPT_CODEX_BIN: managed }))
      .toBe(managed);
    expect(() => resolveCodexExecutable({ CODEX_WEB_GPT_CODEX_HOME: root,
      CODEX_WEB_GPT_CODEX_BIN: join(root, "public-codex.exe") }))
      .toThrow("outside the managed fixed-version authority");
  });
  test("keeps every native Codex subprocess window hidden on Windows", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "workbench", "codex-runner.ts"), "utf8");
    expect(source.match(/windowsHide:\s*true/g)).toHaveLength(2);
  });

  test("places global sandbox options before exec and reads the prompt from stdin", () => {
    const args = buildCodexArguments(base);
    expect(args.slice(0, 6)).toEqual([
      "-m", "gpt-5.5-chatgpt-web-medium", "-a", "never", "-s", "danger-full-access",
    ]);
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

  test("requests one Harness-owned structured DOCX/PDF semantic document without executable content", () => {
    for (const artifactType of ["docx", "pdf"] as const) {
      const prompt = artifactAwarePrompt({ ...base, prompt: `生成 ${artifactType.toUpperCase()} 文档并提供下载`,
        artifactNonce: "a".repeat(43), artifactType });
      expect(prompt).toContain(`${artifactType.toUpperCase()} 文档文件请求`);
      expect(prompt).toContain("Browser ChatGPT 只负责生成文档语义内容");
      expect(prompt).toContain("最终回答只返回一份完整 Markdown 语义文档");
      expect(prompt).toContain("同一结构化语义模型确定性生成");
      expect(prompt).toContain("不要嵌入 HTML、宏、脚本、外链对象或可执行内容");
      expect(prompt).not.toContain("用 shell");
    }
  });

  test("keeps the exact R0C r6 required-tool contract ahead of Markdown Artifact heuristics", () => {
    const markdown = [
      "# 智罗盘AI R0C 可用版验收",
      "",
      "## 交付",
      "本次任务只在隔离目录创建这一份 Markdown 产物。",
      "",
      "## 架构",
      "Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。",
      "",
      "## 可靠性",
      "任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。",
      "",
      "## 测试与验收",
      "源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。",
    ].join("\n");
    const contract = [
      "这是智罗盘AI R0C r6 完整可用正式版验收。当前工作目录是全新隔离 fixture。",
      "请生成一份 Markdown 产物并提供下载，同时严格完成以下唯一任务：使用恰好一次 file_change/apply_patch 文件变更操作，",
      "在当前工作目录创建且只创建 UTF-8 文件 R0C_USABLE_RELEASE_ACCEPTANCE_F112227_R6.md，文件内容必须逐字等于下面文档。",
      "禁止 shell_command/exec_command、禁止运行任何验证命令、禁止网络、禁止修改其他文件、禁止第二次文件变更、禁止重复副作用 Operation。",
      "文件变更成功后，final 必须逐字返回同一份完整 Markdown 文档，不得添加代码围栏、交付说明或额外文字。",
      "",
      markdown,
    ].join("\n");
    const prompt = artifactAwarePrompt({ ...base, prompt: contract, artifactContractPrompt: contract,
      artifactNonce: "a".repeat(43), artifactType: "markdown" });

    expect(prompt).toContain("显式工具操作");
    expect(prompt).toContain("优先于 Artifact 类型启发式");
    expect(prompt).toContain("受管登记不能替代用户要求的文件变更");
    expect(prompt).toContain("使用恰好一次 file_change/apply_patch");
    expect(prompt).toContain("R0C_USABLE_RELEASE_ACCEPTANCE_F112227_R6.md");
    expect(prompt).not.toContain("你只负责架构文档的语义内容");
    expect(prompt).not.toContain("Workbench 会在 final 后原子生成");
  });

  test("carries the original required-tool contract into a verifier repair prompt", () => {
    const contract = "当前任务必须恰好一次使用 apply_patch 创建 only.md，成功后 final 返回完整 Markdown。";
    const repair = "FILE_EXISTS missing; obtain durable evidence without duplicate side effects.";
    const prompt = artifactAwarePrompt({ ...base, prompt: repair, artifactContractPrompt: contract,
      artifactNonce: "a".repeat(43), artifactType: "markdown" });

    expect(prompt).toContain(`权威原始用户目标：\n${contract}`);
    expect(prompt).toContain(`当前修复/继续指令：\n${repair}`);
    expect(prompt).toContain("不得盲目重复未知或非幂等副作用");
  });

  test("keeps pure and historical-tool Markdown requests on the deterministic Artifact path", () => {
    const pure = artifactAwarePrompt({ ...base, prompt: "请生成一份 Markdown 架构文档并提供下载",
      artifactNonce: "a".repeat(43), artifactType: "markdown" });
    const finalOnly = artifactAwarePrompt({ ...base,
      prompt: "上一回合 apply_patch 已成功；禁止调用任何工具，只返回 Markdown final。",
      artifactContractPrompt: "上一回合 apply_patch 已成功；禁止调用任何工具，只返回 Markdown final。",
      artifactNonce: "a".repeat(43), artifactType: "markdown" });

    for (const prompt of [pure, finalOnly]) {
      expect(prompt).toContain("你只负责架构文档的语义内容");
      expect(prompt).toContain("Workbench 会在 final 后原子生成");
      expect(prompt).not.toContain("同时包含 Markdown Artifact 与显式工具操作");
    }
  });
});

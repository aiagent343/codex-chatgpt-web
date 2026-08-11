import { describe, expect, test } from "bun:test";
import { buildCodexArguments } from "../src/workbench/codex-runner";

const base = {
  conversationId: "conversation",
  prompt: "prompt with \"quotes\", CRLF\r\n中文, $, { }, and `",
  cwd: process.cwd(),
  model: "chatgpt-web/medium",
  effort: "high",
};

describe("Workbench Codex runner contract", () => {
  test("places global sandbox options before exec and reads the prompt from stdin", () => {
    const args = buildCodexArguments(base);
    expect(args.slice(0, 6)).toEqual(["-m", "chatgpt-web/medium", "-a", "never", "-s", "danger-full-access"]);
    expect(args).toContain("exec");
    expect(args.at(-1)).toBe("-");
    expect(args).not.toContain(base.prompt);
    expect(args).not.toContain("resume");
  });

  test("uses codex exec resume with the exact persisted thread id", () => {
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const args = buildCodexArguments({ ...base, threadId });
    expect(args.slice(args.indexOf("exec"))).toEqual([
      "exec", "resume", "--json", "--skip-git-repo-check", threadId, "-",
    ]);
  });

  test("rejects malformed thread ids, efforts, and sandbox modes", () => {
    expect(() => buildCodexArguments({ ...base, threadId: "--last" })).toThrow("invalid Codex thread id");
    expect(() => buildCodexArguments({ ...base, effort: "infinite" })).toThrow("Unsupported reasoning effort");
    expect(() => buildCodexArguments(base, "unsafe-everything")).toThrow("Unsupported Workbench sandbox mode");
  });
});

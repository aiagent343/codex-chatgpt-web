import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CodexJsonEvent, CodexRunResult, CodexRunner, RunTurnOptions } from "./types";
import { isolatedCodexHome } from "./paths";

const MAX_STDERR_CHARS = 128 * 1024;
const SUPPORTED_CODEX_VERSION = "0.146.1";
const THREAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "ultra"]);

function executableCandidates(env: NodeJS.ProcessEnv): string[] {
  const configured = env.CODEX_WEB_GPT_CODEX_BIN?.trim();
  const candidates = [
    ...(configured ? [configured] : []),
    ...(process.platform === "win32" && env.LOCALAPPDATA
      ? [join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex.exe")]
      : []),
  ];
  const fromPath = Bun.which(process.platform === "win32" ? "codex.exe" : "codex");
  if (fromPath) candidates.push(fromPath);
  return [...new Set(candidates)];
}

export function resolveCodexExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const executable = executableCandidates(env).find(candidate => existsSync(candidate));
  if (!executable) {
    throw new Error("Codex CLI executable was not found. Install Codex Desktop or set CODEX_WEB_GPT_CODEX_BIN.");
  }
  return executable;
}

export function buildCodexArguments(options: RunTurnOptions, sandbox = "danger-full-access"): string[] {
  if (options.threadId && !THREAD_ID_PATTERN.test(options.threadId)) {
    throw new Error("Workbench refused an invalid Codex thread id");
  }
  if (!EFFORTS.has(options.effort)) throw new Error(`Unsupported reasoning effort: ${options.effort}`);
  if (!["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) {
    throw new Error(`Unsupported Workbench sandbox mode: ${sandbox}`);
  }
  return [
    "-m", options.model,
    "-a", "never",
    "-s", sandbox,
    "-C", options.cwd,
    "-c", `model_reasoning_effort=\"${options.effort}\"`,
    "exec",
    ...(options.threadId ? ["resume"] : []),
    "--json",
    "--skip-git-repo-check",
    ...(options.threadId ? [options.threadId] : []),
    "-",
  ];
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void | Promise<void>,
): Promise<void> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffered = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      for (;;) {
        const newline = buffered.indexOf("\n");
        if (newline < 0) break;
        const line = buffered.slice(0, newline).trimEnd();
        buffered = buffered.slice(newline + 1);
        if (line) await onLine(line);
      }
    }
    buffered += decoder.decode();
    if (buffered.trim()) await onLine(buffered.trim());
  } finally {
    reader.releaseLock();
  }
}

export class ProcessCodexRunner implements CodexRunner {
  readonly executable: string;
  readonly codexHome: string;
  cliVersion: string | null = null;
  private versionPromise: Promise<string> | null = null;

  constructor(options: { executable?: string; codexHome?: string; env?: NodeJS.ProcessEnv } = {}) {
    const env = options.env ?? process.env;
    this.executable = options.executable ?? resolveCodexExecutable(env);
    this.codexHome = options.codexHome ?? isolatedCodexHome(env);
  }

  async verifyVersion(): Promise<string> {
    if (this.versionPromise) return this.versionPromise;
    this.versionPromise = (async () => {
      const child = Bun.spawn([this.executable, "--version"], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) throw new Error(stderr.trim() || "Codex CLI version check failed");
      const match = /codex-cli\s+(\d+\.\d+\.\d+)/i.exec(stdout.trim());
      if (!match) throw new Error(`Codex CLI returned an unrecognized version string: ${stdout.trim()}`);
      this.cliVersion = match[1]!;
      if (this.cliVersion !== SUPPORTED_CODEX_VERSION) {
        throw new Error(`Workbench requires Codex CLI ${SUPPORTED_CODEX_VERSION}; found ${this.cliVersion}`);
      }
      return this.cliVersion;
    })();
    return this.versionPromise;
  }

  async runTurn(
    options: RunTurnOptions,
    onEvent: (event: CodexJsonEvent) => void | Promise<void>,
    signal: AbortSignal,
  ): Promise<CodexRunResult> {
    await this.verifyVersion();
    const sandbox = process.env.CODEX_WEB_GPT_WORKBENCH_SANDBOX?.trim() || "danger-full-access";
    const args = buildCodexArguments(options, sandbox);
    const journalPath = join(this.codexHome, "integration-journal.json");
    const child = Bun.spawn([this.executable, ...args], {
      cwd: options.cwd,
      env: {
        ...process.env,
        CODEX_HOME: this.codexHome,
        CODEX_CHATGPT_WEB_CODEX_JOURNAL: journalPath,
      },
      stdin: new Blob([options.prompt]),
      stdout: "pipe",
      stderr: "pipe",
    });

    let cancelled = false;
    let threadId = options.threadId ?? null;
    const abort = () => {
      cancelled = true;
      try { child.kill(); } catch {}
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });

    let stderr = "";
    const stdoutPromise = readStream(child.stdout, async line => {
      let event: CodexJsonEvent;
      try {
        event = JSON.parse(line) as CodexJsonEvent;
      } catch {
        event = { type: "workbench.invalid_jsonl", message: line.slice(0, 2_000) };
      }
      if (event.type === "thread.started" && typeof event.thread_id === "string") threadId = event.thread_id;
      await onEvent(event);
    });
    const stderrPromise = readStream(child.stderr, line => {
      if (stderr.length < MAX_STDERR_CHARS) {
        stderr += `${line}\n`;
        if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(-MAX_STDERR_CHARS);
      }
    });
    const exitCode = await child.exited;
    await Promise.allSettled([stdoutPromise, stderrPromise]);
    signal.removeEventListener("abort", abort);
    return { exitCode, threadId, stderr: stderr.trim(), cancelled };
  }
}

export { SUPPORTED_CODEX_VERSION };

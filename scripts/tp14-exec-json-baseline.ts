import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { auditTp14ReadOnlyExecBaseline } from "../src/workbench/app-server-shadow-fixture";
import { ProcessCodexRunner } from "../src/workbench/codex-runner";
import type { CodexJsonEvent } from "../src/workbench/types";

const PINNED_CODEX_VERSION = "codex-cli 0.146.1";
const PINNED_CODEX_SHA256 = "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA";
const EXPECTED_FINAL_TEXT = "TP14_EXEC_JSON_BASELINE_OK:DE9962B-R2";
// Medium Browser turns use a 15-minute absolute safety cap. The fixture stays bounded while
// allowing the Provider's idle diagnostic and recovery windows to settle authoritatively.
const TURN_TIMEOUT_MS = 16 * 60_000;

const codexExe = requiredArgument("--codex-exe");
const codexHome = requiredArgument("--codex-home");
const outputDir = requiredArgument("--output-dir");
const executableBytes = await readFile(codexExe);
const executableSha256 = createHash("sha256").update(executableBytes).digest("hex").toUpperCase();
if (executableSha256 !== PINNED_CODEX_SHA256) {
  throw new Error(`Codex executable SHA-256 mismatch: ${executableSha256}`);
}

const versionProcess = Bun.spawn([codexExe, "--version"], {
  stdout: "pipe",
  stderr: "pipe",
  windowsHide: true,
});
const [version, versionError, versionExitCode] = await Promise.all([
  new Response(versionProcess.stdout).text(),
  new Response(versionProcess.stderr).text(),
  versionProcess.exited,
]);
if (versionExitCode !== 0 || version.trim() !== PINNED_CODEX_VERSION) {
  throw new Error(versionError.trim() || `Codex version mismatch: ${JSON.stringify(version.trim())}`);
}

await mkdir(outputDir, { recursive: false });
const workspace = join(outputDir, "workspace");
await mkdir(workspace, { recursive: false });
const events: CodexJsonEvent[] = [];
process.env.CODEX_WEB_GPT_WORKBENCH_SANDBOX = "read-only";
const runner = new ProcessCodexRunner({ executable: codexExe, codexHome });
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), TURN_TIMEOUT_MS);
let result;
try {
  result = await runner.runTurn({
    conversationId: randomUUID(),
    prompt: `TP-14 isolated read-only transport baseline. Do not call any tool, do not inspect or modify files, and do not provide explanation. Return exactly this single line:\n${EXPECTED_FINAL_TEXT}`,
    cwd: workspace,
    model: "chatgpt-web/medium",
    effort: "medium",
  }, event => {
    events.push(event);
  }, controller.signal);
} finally {
  clearTimeout(timer);
}

const execBytes = Buffer.from(`${events.map(event => JSON.stringify(event)).join("\n")}\n`, "utf8");
const execJsonlPath = join(outputDir, "exec.jsonl");
await writeFile(execJsonlPath, execBytes, { flag: "wx" });
if (result.cancelled || result.exitCode !== 0) {
  throw new Error(`TP-14 exec baseline did not settle successfully: exit=${result.exitCode} cancelled=${result.cancelled}`);
}
const audit = auditTp14ReadOnlyExecBaseline(events, EXPECTED_FINAL_TEXT);
if (result.threadId !== audit.threadId) throw new Error("TP-14 exec baseline runner/thread identity mismatch");

const report = Object.freeze({
  fixture: "TP14_READ_ONLY_EXEC_JSON_BASELINE" as const,
  status: "PASS" as const,
  codexVersion: version.trim(),
  codexSha256: executableSha256,
  model: "chatgpt-web/medium",
  effort: "medium",
  sandbox: "read-only",
  timeoutMs: TURN_TIMEOUT_MS,
  execJsonlPath,
  execSha256: createHash("sha256").update(execBytes).digest("hex").toUpperCase(),
  ...audit,
  formalMissionCreated: false as const,
  appServerTurnStarted: false as const,
});
await writeFile(join(outputDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
console.log(JSON.stringify(report));

function requiredArgument(name: string): string {
  const index = Bun.argv.indexOf(name);
  const value = index >= 0 ? Bun.argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

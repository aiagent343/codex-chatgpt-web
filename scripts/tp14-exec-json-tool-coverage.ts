import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { auditTp14ToolDiffPlanExec } from "../src/workbench/app-server-shadow-fixture";
import { isolatedCodexChildEnvironment, ProcessCodexRunner } from "../src/workbench/codex-runner";
import type { CodexJsonEvent } from "../src/workbench/types";

const PINNED_CODEX_VERSION = "codex-cli 0.146.1";
const PINNED_CODEX_SHA256 = "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA";
const PINNED_MODEL_CACHE_SHA256 = "DDF78745119256601A6A90D1F4720895F00450932B24E9D34E2E3F1AB0840D69";
const EXPECTED_FINAL_TEXT = "TP14_TOOL_DIFF_PLAN_OK:34122BA-R4D";
const EXPECTED_FILE_NAME = "TP14_SHADOW_FIXTURE.txt";
const EXPECTED_FILE_BYTES = Buffer.from(
  "TP14_TOOL_DIFF_PLAN_FIXTURE\nSOURCE=34122BA\nSCOPE=ISOLATED_WORKSPACE\n",
  "utf8",
);
const TURN_TIMEOUT_MS = 16 * 60_000;

const codexExe = requiredArgument("--codex-exe");
const sourceCodexHome = requiredArgument("--codex-home");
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
const fixtureCodexHome = join(outputDir, "codex-home");
await mkdir(fixtureCodexHome, { recursive: false });
const modelCacheBytes = await readFile(join(sourceCodexHome, "models_cache.json"));
const modelCacheSha256 = createHash("sha256").update(modelCacheBytes).digest("hex").toUpperCase();
if (modelCacheSha256 !== PINNED_MODEL_CACHE_SHA256) {
  throw new Error(`TP-14 model metadata cache SHA-256 mismatch: ${modelCacheSha256}`);
}
const modelCache = JSON.parse(modelCacheBytes.toString("utf8")) as {
  client_version?: unknown;
  models?: unknown[];
};
const modelMetadata = modelCache.models?.find((value): value is Record<string, unknown> => (
  typeof value === "object" && value !== null && (value as Record<string, unknown>).slug === "chatgpt-web/medium"
));
if (modelCache.client_version !== "0.146.1" || modelMetadata?.apply_patch_tool_type !== "freeform") {
  throw new Error("TP-14 fixture requires pinned chatgpt-web/medium freeform apply_patch metadata");
}
await writeFile(join(fixtureCodexHome, "models_cache.json"), modelCacheBytes, { flag: "wx" });
const sourceConfig = Bun.TOML.parse(
  await readFile(join(sourceCodexHome, "config.toml"), "utf8"),
) as Record<string, unknown>;
if (sourceConfig.model_provider !== "openai"
  || sourceConfig.openai_base_url !== "http://127.0.0.1:17841/v1") {
  throw new Error("TP-14 fixture requires the pinned loopback Browser ChatGPT provider");
}
const trustedWorkspaceKey = workspace.toLowerCase();
if (trustedWorkspaceKey.includes("'")) {
  throw new Error("TP-14 fixture workspace cannot be represented as a TOML literal key");
}
await writeFile(join(fixtureCodexHome, "config.toml"), [
  'model_provider = "openai"',
  'openai_base_url = "http://127.0.0.1:17841/v1"',
  '[windows]',
  'sandbox = "elevated"',
  `[projects.'${trustedWorkspaceKey}']`,
  'trust_level = "trusted"',
  "",
].join("\n"), { flag: "wx" });

const preflight = Bun.spawn([
  codexExe,
  "-m", "chatgpt-web/medium",
  "-a", "never",
  "-s", "workspace-write",
  "-C", workspace,
  "-c", 'model_reasoning_effort="medium"',
  "debug", "prompt-input", "TP14_PERMISSION_PREFLIGHT",
], {
  cwd: workspace,
  env: { ...isolatedCodexChildEnvironment(process.env), CODEX_HOME: fixtureCodexHome },
  stdout: "pipe",
  stderr: "pipe",
  windowsHide: true,
});
const [preflightOutput, preflightError, preflightExitCode] = await Promise.all([
  new Response(preflight.stdout).text(),
  new Response(preflight.stderr).text(),
  preflight.exited,
]);
if (preflightExitCode !== 0 || !/workspace-write/i.test(preflightOutput) || /read-only/i.test(preflightOutput)) {
  throw new Error(preflightError.trim() || "TP-14 fixture permission preflight did not render workspace-write");
}
const permissionPreflightSha256 = createHash("sha256").update(preflightOutput).digest("hex").toUpperCase();
const events: CodexJsonEvent[] = [];
process.env.CODEX_WEB_GPT_WORKBENCH_SANDBOX = "workspace-write";
const runner = new ProcessCodexRunner({ executable: codexExe, codexHome: fixtureCodexHome });
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), TURN_TIMEOUT_MS);
let result;
try {
  result = await runner.runTurn({
    conversationId: randomUUID(),
    prompt: `TP-14 isolated transport coverage fixture r4d. Work only inside the current isolated workspace. The active sandbox is workspace-write, not read-only.
1. Use update_plan to create a short two-step plan whose first step is file creation and second step is a read-only command.
2. Before running any shell command, use apply_patch to create exactly one file named ${EXPECTED_FILE_NAME} with these exact UTF-8 bytes:
TP14_TOOL_DIFF_PLAN_FIXTURE
SOURCE=34122BA
SCOPE=ISOLATED_WORKSPACE
3. Only after apply_patch succeeds, run exactly one read-only shell command: git --version. Do not run PowerShell, do not calculate a hash in the shell, do not modify any other file, do not browse, and do not access anything outside the current workspace. The fixture harness will verify the file bytes and SHA-256 independently.
4. Mark both plan steps complete. If and only if apply_patch and git --version both succeed, return exactly this single line and no explanation:
${EXPECTED_FINAL_TEXT}`,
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
  throw new Error(`TP-14 tool/diff/plan exec fixture did not settle successfully: exit=${result.exitCode} cancelled=${result.cancelled}`);
}
const audit = auditTp14ToolDiffPlanExec(events, EXPECTED_FINAL_TEXT);
if (result.threadId !== audit.threadId) throw new Error("TP-14 tool/diff/plan runner/thread identity mismatch");
const artifactPath = join(workspace, EXPECTED_FILE_NAME);
const artifactBytes = await readFile(artifactPath);
if (!artifactBytes.equals(EXPECTED_FILE_BYTES)) throw new Error("TP-14 isolated fixture file bytes mismatch");
const artifactSha256 = createHash("sha256").update(artifactBytes).digest("hex").toUpperCase();

const report = Object.freeze({
  fixture: "TP14_TOOL_DIFF_PLAN_EXEC_JSON" as const,
  status: "PASS" as const,
  codexVersion: version.trim(),
  codexSha256: executableSha256,
  model: "chatgpt-web/medium",
  effort: "medium",
  sandbox: "workspace-write",
  timeoutMs: TURN_TIMEOUT_MS,
  workspace,
  fixtureCodexHome,
  modelCacheSha256,
  applyPatchToolType: modelMetadata.apply_patch_tool_type,
  permissionPreflight: "workspace-write" as const,
  permissionPreflightSha256,
  artifactPath,
  artifactBytes: artifactBytes.byteLength,
  artifactSha256,
  execJsonlPath,
  execSha256: createHash("sha256").update(execBytes).digest("hex").toUpperCase(),
  ...audit,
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

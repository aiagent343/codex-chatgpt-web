import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config";
import { augmentNativeModelCatalog } from "../src/model-catalog";

type JsonObject = Record<string, unknown>;

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as JsonObject;
}

function modelsWithToolMode(cachePath: string, toolMode: string | null, useResponsesLite?: boolean,
  templateSlug?: string, routeSlug = "chatgpt-web/high"): JsonObject {
  const source = object(JSON.parse(readFileSync(cachePath, "utf8")), "models cache");
  const models = Array.isArray(source.models) ? structuredClone(source.models) as JsonObject[] : [];
  let target = models.find(model => model.slug === "chatgpt-web/high");
  if (!target) throw new Error("models cache has no chatgpt-web/high route");
  if (templateSlug) {
    const template = models.find(model => model.slug === templateSlug);
    if (!template) throw new Error(`models cache has no ${templateSlug} template`);
    const preserved = {
      slug: target.slug,
      display_name: target.display_name,
      description: target.description,
      priority: target.priority,
      default_reasoning_level: target.default_reasoning_level,
      supported_reasoning_levels: target.supported_reasoning_levels,
      context_window: target.context_window,
      max_context_window: target.max_context_window,
      auto_compact_token_limit: target.auto_compact_token_limit,
      multi_agent_version: target.multi_agent_version,
    };
    target = { ...structuredClone(template), ...preserved };
    const index = models.findIndex(model => model.slug === "chatgpt-web/high");
    models[index] = target;
  }
  target.tool_mode = toolMode;
  target.apply_patch_tool_type = "freeform";
  if (useResponsesLite !== undefined) target.use_responses_lite = useResponsesLite;
  target.slug = routeSlug;
  return { ...structuredClone(source), models };
}

async function main(): Promise<void> {
  const codex = process.argv[2];
  const cachePath = process.argv[3];
  const modeArg = process.argv[4] ?? "null";
  const enabledFeatures = (process.argv[5] ?? "").split(",").map(value => value.trim()).filter(Boolean);
  const model = process.argv[6] ?? "chatgpt-web/high";
  const liteArg = process.argv[7];
  const useResponsesLite = liteArg === undefined || liteArg === "inherit" ? undefined : liteArg === "true";
  const templateSlug = process.argv[8];
  const routeSlug = process.argv[9] ?? "chatgpt-web/high";
  const summaryOnly = process.argv[10] === "summary";
  if (!codex || !cachePath || !["null", "code_mode_only"].includes(modeArg)) {
    throw new Error("usage: bun scripts/tp14-codex-active-tool-probe.ts <codex> <models-cache> <null|code_mode_only>");
  }
  const toolMode = modeArg === "null" ? null : modeArg;
  const catalog = routeSlug === "augment-current"
    ? augmentNativeModelCatalog(
      object(JSON.parse(readFileSync(cachePath, "utf8")), "models cache"),
      defaultConfig("browser-only"),
    )
    : modelsWithToolMode(cachePath, toolMode, useResponsesLite, templateSlug, routeSlug);
  const temporaryRoot = mkdtempSync(join(tmpdir(), "zhiluopan-codex-tool-probe-"));
  const codexHome = join(temporaryRoot, "codex-home");
  const workspace = join(temporaryRoot, "workspace");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  let captured: JsonObject | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) return Response.json(catalog);
      if (request.method === "POST" && url.pathname.endsWith("/responses")) {
        const body = object(await request.json(), "Responses request");
        captured = body;
        return Response.json({ error: { message: "probe complete", type: "invalid_request_error", code: "probe_complete" } }, { status: 422 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}/v1`;
  writeFileSync(join(codexHome, "config.toml"), [
    'model_provider = "openai"',
    `openai_base_url = ${JSON.stringify(baseUrl)}`,
    '[features]',
    'remote_compaction_v2 = true',
    'multi_agent = true',
    'multi_agent_v2 = false',
    ...enabledFeatures.map(feature => `${feature} = true`),
    '',
  ].join("\n"));

  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      OPENAI_API_KEY: createHash("sha256").update(`loopback-probe:${server.port}`).digest("hex"),
    };
    delete env.CODEX_APP_TOOLS_PIPE_PATH;
    delete env.CODEX_CI;
    delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
    delete env.CODEX_SESSION_ID;
    delete env.CODEX_THREAD_ID;
    const child = Bun.spawn([
      codex,
      "-m", model,
      "-a", "never",
      "-s", "danger-full-access",
      "-C", workspace,
      "-c", 'model_reasoning_effort="high"',
      "exec", "--json", "--skip-git-repo-check", "-",
    ], {
      cwd: workspace,
      env,
      stdin: new Blob(["Use apply_patch exactly once to create PROBE.md containing probe.\n"]),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const timeout = setTimeout(() => { try { child.kill(); } catch {} }, 30_000);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(timeout);
    const capturedBody = captured as JsonObject | null;
    const tools = capturedBody && Array.isArray(capturedBody.tools) ? capturedBody.tools as JsonObject[] : [];
    const projectedTools = tools.map(tool => ({ type: tool.type, name: tool.name }));
    const names = projectedTools.filter(tool => tool.name === "apply_patch" || tool.name === "file_change");
    process.stdout.write(`${JSON.stringify({
      toolMode,
      model,
      useResponsesLite: useResponsesLite ?? "inherit",
      templateSlug: templateSlug ?? "current-web",
      routeSlug,
      enabledFeatures,
      exitCode,
      captured: Boolean(capturedBody),
      toolCount: tools.length,
      projectedTools,
      matchingTools: names,
      toolChoice: capturedBody?.tool_choice ?? null,
      ...(!summaryOnly ? {
        shellCommandTool: tools.find(tool => tool.name === "shell_command") ?? null,
        stdoutTail: stdout.slice(-500),
        stderrTail: stderr.slice(-500),
      } : {}),
    }, null, 2)}\n`);
    if (!captured) process.exitCode = 2;
  } finally {
    server.stop(true);
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

await main();

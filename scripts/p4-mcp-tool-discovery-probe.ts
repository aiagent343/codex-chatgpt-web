import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveCodexExecutable } from "../src/workbench/codex-runner";

type JsonObject = Record<string, unknown>;
type RpcId = string | number;

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as JsonObject;
}

function tomlString(value: string): string {
  return JSON.stringify(value.replaceAll("\\", "/"));
}

function projectedToolSearchOutput(item: JsonObject): JsonObject {
  const tools = Array.isArray(item.tools) ? item.tools as JsonObject[] : [];
  return {
    type: item.type,
    status: item.status,
    execution: item.execution,
    tools: tools.map(tool => ({
      type: tool.type,
      name: tool.name,
      description: tool.description,
      tools: Array.isArray(tool.tools) ? (tool.tools as JsonObject[]).map(inner => ({
        type: inner.type,
        name: inner.name,
        description: inner.description,
        strict: inner.strict,
        defer_loading: inner.defer_loading,
        parameters: inner.parameters,
      })) : [],
    })),
  };
}

async function probe(serverName: string, query: string, codex: string, modelsCachePath: string): Promise<JsonObject> {
  const root = mkdtempSync(join(tmpdir(), "zhiluopan-mcp-discovery-probe-"));
  const codexHome = join(root, "codex-home");
  const workspace = join(root, "workspace");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const catalog = object(JSON.parse(readFileSync(modelsCachePath, "utf8")), "models cache");
  const fixtureServer = resolve(import.meta.dir, "fixtures", "p4-mcp-elicitation-server.mjs");
  const captures: JsonObject[] = [];
  const captureServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) return Response.json(catalog);
      if (request.method === "POST" && url.pathname.endsWith("/responses")) {
        const body = object(await request.json(), "Responses request");
        captures.push(body);
        if (captures.length === 1) {
          const call = {
            type: "tool_search_call", id: "tsc_probe", call_id: "call_probe",
            execution: "client", arguments: { query }, status: "completed",
          };
          const response = {
            id: "resp_probe", object: "response", created_at: Math.floor(Date.now() / 1_000),
            status: "completed", model: body.model, output: [call], parallel_tool_calls: true,
            previous_response_id: null,
          };
          const events = [
            { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
            { type: "response.output_item.added", output_index: 0, item: { ...call, status: "in_progress", arguments: {} } },
            { type: "response.output_item.done", output_index: 0, item: call },
            { type: "response.completed", response },
          ];
          const payload = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
          return new Response(payload, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ error: { message: "probe complete", type: "invalid_request_error", code: "probe_complete" } }, { status: 422 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const config = [
    'model_provider = "openai"',
    `openai_base_url = ${tomlString(`http://127.0.0.1:${captureServer.port}/v1`)}`,
    `[mcp_servers.${serverName}]`,
    `command = ${tomlString(process.execPath)}`,
    `args = [${tomlString(fixtureServer)}]`,
    "startup_timeout_sec = 10",
    "tool_timeout_sec = 30",
    "[features]",
    "remote_compaction_v2 = true",
    "multi_agent = true",
    "multi_agent_v2 = false",
    "",
  ].join("\n");
  writeFileSync(join(codexHome, "config.toml"), config, "utf8");
  const child = Bun.spawn([codex, "app-server"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      OPENAI_API_KEY: createHash("sha256").update(`mcp-discovery-probe:${captureServer.port}`).digest("hex"),
      NO_PROXY: "127.0.0.1,localhost",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      ALL_PROXY: "http://127.0.0.1:9",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.proxy",
      GIT_CONFIG_VALUE_0: "http://127.0.0.1:9",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
  });
  const pending = new Map<string, (value: JsonObject) => void>();
  const messages: JsonObject[] = [];
  const key = (id: RpcId) => `${typeof id}:${String(id)}`;
  const send = async (message: JsonObject) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
    await child.stdin.flush();
  };
  let nextId = 1;
  const request = async (method: string, params: JsonObject) => {
    const id = nextId++;
    const response = new Promise<JsonObject>(resolveResponse => pending.set(key(id), resolveResponse));
    await send({ id, method, params });
    return await response;
  };
  const reader = child.stdout.getReader();
  const readTask = (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { value, done } = await reader.read();
      buffered += decoder.decode(value, { stream: !done });
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const message = object(JSON.parse(line), "App Server message");
        messages.push(message);
        const id = message.id;
        if ((typeof id === "string" || typeof id === "number")
          && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
          pending.get(key(id))?.(message);
          pending.delete(key(id));
        }
      }
      if (done) break;
    }
  })();
  try {
    await request("initialize", {
      clientInfo: { name: "zhiluopan-mcp-discovery-probe", title: "MCP discovery probe", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    await send({ method: "initialized", params: {} });
    const threadResponse = await request("thread/start", {
      cwd: workspace,
      model: "gpt-5.5-chatgpt-web-high",
      approvalPolicy: { granular: {
        sandbox_approval: true, rules: true, skill_approval: false,
        request_permissions: true, mcp_elicitations: true,
      } },
      sandbox: "workspace-write",
      ephemeral: true,
    });
    const threadId = (threadResponse.result as { thread?: { id?: string } } | undefined)?.thread?.id;
    if (!threadId) throw new Error(`thread/start failed: ${JSON.stringify(threadResponse)}`);
    await request("turn/start", {
      threadId,
      cwd: workspace,
      model: "gpt-5.5-chatgpt-web-high",
      effort: "high",
      approvalPolicy: { granular: {
        sandbox_approval: true, rules: true, skill_approval: false,
        request_permissions: true, mcp_elicitations: true,
      } },
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false,
        excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      input: [{ type: "text", text: `Invoke mcp__${serverName}__request_release_note exactly once.`, text_elements: [] }],
    });
    const deadline = Date.now() + 30_000;
    while (captures.length < 2 && Date.now() < deadline) await Bun.sleep(25);
    const requestBody = captures[0] ?? null;
    const continuationBody = captures[1] ?? null;
    const tools = requestBody && Array.isArray(requestBody.tools) ? requestBody.tools as JsonObject[] : [];
    const namespaces = tools.filter(tool => tool.type === "namespace").map(tool => ({
      type: tool.type,
      name: tool.name,
      tools: Array.isArray(tool.tools) ? (tool.tools as JsonObject[]).map(value => ({ type: value.type, name: value.name })) : [],
    }));
    return {
      serverName,
      query,
      expectedWireName: `mcp__${serverName}__request_release_note`,
      expectedWireNameChars: `mcp__${serverName}__request_release_note`.length,
      captured: Boolean(requestBody),
      continuationCaptured: Boolean(continuationBody),
      toolCount: tools.length,
      toolSearch: tools.filter(tool => tool.type === "tool_search"),
      namespaces,
      directMatches: tools.filter(tool => tool.name === `mcp__${serverName}__request_release_note`
        || tool.name === serverName || tool.name === `mcp__${serverName}`),
      toolSearchOutputs: Array.isArray(continuationBody?.input)
        ? (continuationBody.input as JsonObject[]).filter(item => item.type === "tool_search_output")
          .map(projectedToolSearchOutput) : [],
      continuationAdditionalTools: Array.isArray(continuationBody?.input)
        ? (continuationBody.input as JsonObject[]).filter(item => item.type === "additional_tools") : [],
      appServerEvents: {
        threadStarted: messages.some(message => message.method === "thread/started"),
        turnStarted: messages.some(message => message.method === "turn/started"),
        mcpStartupObserved: messages.some(message => message.method === "mcpServer/startupStatus/updated"),
      },
    };
  } finally {
    child.stdin.end();
    if (process.platform === "win32") {
      Bun.spawnSync(["taskkill", "/PID", String(child.pid), "/T", "/F"], {
        stdout: "ignore", stderr: "ignore", windowsHide: true,
      });
    } else child.kill();
    await child.exited;
    await reader.cancel().catch(() => {});
    await readTask;
    captureServer.stop(true);
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

const codex = process.argv[2] ?? resolveCodexExecutable();
const modelsCache = process.argv[3];
if (!modelsCache) throw new Error("usage: bun scripts/p4-mcp-tool-discovery-probe.ts [codex] <models-cache>");
const results = await Promise.all([
  probe("zlp_r2", "mcp__zlp_r2__request_release_note", codex, modelsCache),
  probe("zlp_r2", "request_release_note", codex, modelsCache),
  probe("zhiluopan_formal_elicitation_r2_1c78f4c15cf9",
    "mcp__zhiluopan_formal_elicitation_r2_1c78f4c15cf9__request_release_note", codex, modelsCache),
  probe("zhiluopan_formal_elicitation_r2_1c78f4c15cf9", "request_release_note", codex, modelsCache),
]);
process.stdout.write(`${JSON.stringify({ results }, null, 2)}\n`);

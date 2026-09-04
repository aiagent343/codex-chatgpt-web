import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveCodexExecutable } from "../src/workbench/codex-runner";

type RpcId = string | number;
type RpcMessage = Record<string, unknown>;

const root = mkdtempSync(join(tmpdir(), "zhiluopan-mcp-elicitation-probe-"));
const reportArgumentIndex = process.argv.indexOf("--report");
const reportPath = reportArgumentIndex >= 0 && process.argv[reportArgumentIndex + 1]
  ? resolve(process.argv[reportArgumentIndex + 1]!) : null;
const actionArgument = process.argv.find(value => value.startsWith("--action="))?.slice("--action=".length) ?? "accept";
if (!("accept decline cancel".split(" ").includes(actionArgument))) throw new Error("Unsupported probe action");
const action = actionArgument as "accept" | "decline" | "cancel";
const codexHome = join(root, "codex-home");
const workspace = join(root, "workspace");
mkdirSync(codexHome, { recursive: true });
mkdirSync(workspace, { recursive: true });
const serverScript = resolve(import.meta.dir, "fixtures", "p4-mcp-elicitation-server.mjs");
const runtime = process.execPath;
const tomlString = (value: string) => JSON.stringify(value.replaceAll("\\", "/"));
writeFileSync(join(codexHome, "config.toml"), [
  "[mcp_servers.zhiluopan_elicitation_probe]",
  `command = ${tomlString(runtime)}`,
  `args = [${tomlString(serverScript)}]`,
  "startup_timeout_sec = 10",
  "tool_timeout_sec = 30",
  "",
].join("\n"));

const executable = resolveCodexExecutable();
const digest = createHash("sha256").update(Buffer.from(await Bun.file(executable).arrayBuffer()))
  .digest("hex").toUpperCase();
if (digest !== "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA") {
  throw new Error(`Pinned Codex digest mismatch: ${digest}`);
}

const child = Bun.spawn([executable, "app-server"], {
  cwd: workspace,
  env: { ...process.env, CODEX_HOME: codexHome },
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
  windowsHide: true,
});
const input = child.stdin;
let nextId = 1;
const pending = new Map<string, (value: RpcMessage) => void>();
const messages: RpcMessage[] = [];
const key = (id: RpcId) => `${typeof id}:${String(id)}`;
const send = async (message: RpcMessage) => {
  input.write(`${JSON.stringify(message)}\n`);
  await input.flush();
};
const request = async (method: string, params: RpcMessage) => {
  const id = nextId++;
  const response = new Promise<RpcMessage>(resolveResponse => pending.set(key(id), resolveResponse));
  await send({ id, method, params });
  return await response;
};

const readTask = (async () => {
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const processLine = async (line: string) => {
    if (!line.trim()) return;
    const message = JSON.parse(line) as RpcMessage;
    messages.push(message);
    const id = message.id;
    if ((typeof id === "string" || typeof id === "number")
      && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      const resolveResponse = pending.get(key(id));
      if (resolveResponse) {
        pending.delete(key(id));
        resolveResponse(message);
        return;
      }
    }
    if (message.method === "mcpServer/elicitation/request") {
      await send({ id, result: action === "accept" ? {
        action, content: { releaseNote: "isolated-probe-accepted", confirmed: true },
      } : { action } });
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    buffered += decoder.decode(value, { stream: !done });
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? "";
    for (const line of lines) await processLine(line);
    if (done) break;
  }
  if (buffered.trim()) await processLine(buffered);
})();

try {
  const initialized = await request("initialize", {
    clientInfo: { name: "zhiluopan-mcp-elicitation-probe", title: "智罗盘 MCP Elicitation Probe", version: "1.0.0" },
    capabilities: { experimentalApi: true },
  });
  await send({ method: "initialized", params: {} });
  const policy = { granular: {
    sandbox_approval: true,
    rules: true,
    skill_approval: false,
    request_permissions: true,
    mcp_elicitations: true,
  } };
  const threadResponse = await request("thread/start", {
    cwd: workspace,
    model: "gpt-5.5",
    approvalPolicy: policy,
    sandbox: "workspace-write",
    ephemeral: true,
  });
  const threadId = (threadResponse.result as { thread?: { id?: string } } | undefined)?.thread?.id;
  if (!threadId) throw new Error(`thread/start failed: ${JSON.stringify(threadResponse)}`);
  const result = await request("mcpServer/tool/call", {
    server: "zhiluopan_elicitation_probe",
    threadId,
    tool: "request_release_note",
    arguments: {},
  });
  const elicitation = messages.find(message => message.method === "mcpServer/elicitation/request");
  const resolved = messages.find(message => message.method === "serverRequest/resolved");
  const report = { action, executable, digest, initialized, threadId, elicitation, resolved, result,
    sequence: messages.map(message => ({ id: message.id ?? null, method: message.method ?? null,
      hasResult: Object.hasOwn(message, "result"), hasError: Object.hasOwn(message, "error") })) };
  const output = `${JSON.stringify(report, null, 2)}\n`;
  if (reportPath) {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
  }
  process.stdout.write(output);
  if (!elicitation || !(result.result as { structuredContent?: { action?: string } } | undefined)
    ?.structuredContent || (result.result as { structuredContent: { action?: string } }).structuredContent.action !== action) {
    throw new Error("Pinned Codex MCP elicitation probe did not complete authoritatively");
  }
} finally {
  input.end();
  child.kill();
  await child.exited;
  await readTask;
  const stderr = await new Response(child.stderr).text();
  if (stderr.trim()) process.stderr.write(stderr);
  rmSync(root, { recursive: true, force: true });
}

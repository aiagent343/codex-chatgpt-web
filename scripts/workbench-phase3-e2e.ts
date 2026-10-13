export {};

const urlIndex = process.argv.indexOf("--url");
const baseUrl = urlIndex >= 0 ? process.argv[urlIndex + 1]! : "http://127.0.0.1:17842";
const cwdIndex = process.argv.indexOf("--cwd");
const cwd = cwdIndex >= 0 ? process.argv[cwdIndex + 1]! : process.cwd();
const modeIndex = process.argv.indexOf("--mode");
const mode = modeIndex >= 0 ? process.argv[modeIndex + 1]! : "phase3";

const root = await fetch(baseUrl);
if (!root.ok) throw new Error(`Workbench root failed: HTTP ${root.status}`);
const html = await root.text();
const cookie = root.headers.get("set-cookie")?.split(";", 1)[0];
const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1];
if (!cookie || !csrf) throw new Error("Workbench did not establish its local request session");
const sessionCookie: string = cookie;
const mutation = { cookie: sessionCookie, origin: baseUrl, "x-workbench-csrf": csrf, "content-type": "application/json" };

async function api(path: string, options: RequestInit = {}): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers: { cookie: sessionCookie, ...(options.headers ?? {}) } });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${path} failed: ${JSON.stringify(payload)}`);
  return payload;
}

const created = await api("/api/conversations", {
  method: "POST", headers: mutation,
  body: JSON.stringify({ cwd, model: "chatgpt-web/high", effort: "high" }),
});
const conversationId = created.conversation.id as string;
const prompt = mode === "regression"
  ? `只读分析目录 ${cwd}。必须且最多使用 3 次 shell_command：读取顶层结构、README_使用说明.md、requirements.txt。不要修改任何文件，不要继续深挖其他文件；第三次工具输出后立即给出架构、主要模块和风险的简短 final。`
  : `这是 Phase 3 临时项目验收。必须严格依次完成：1) 用 shell_command 读取 seed.txt；2) 只执行一次写入操作，将精确文本 PHASE3_WRITE_ONCE 写入 phase3-idempotency-test.txt；3) 用新的只读 shell_command 计算该文件 SHA-256 并读取内容；4) 根据结果给出简短 final。不得省略工具，不得重复写入。`;

await api(`/api/conversations/${conversationId}/turns`, {
  method: "POST", headers: mutation, body: JSON.stringify({ prompt }),
});
const deadline = Date.now() + (mode === "regression" ? 50 : 30) * 60_000;
let state: any;
for (;;) {
  state = await api(`/api/conversations/${conversationId}`);
  if (state.conversation.status === "error") {
    throw new Error(`Phase 3 real E2E failed: ${JSON.stringify(state.messages.slice(-5))}`);
  }
  const final = state.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").at(-1);
  if (state.conversation.status === "idle" && final) break;
  if (Date.now() > deadline) throw new Error("Phase 3 real E2E timed out");
  await Bun.sleep(1_000);
}

const events = state.messages as Array<{ eventType: string; content: string; metadata: Record<string, unknown> }>;
const toolCalls = events.filter(event => event.eventType === "TOOL_CALL");
const toolOutputs = events.filter(event => event.eventType === "TOOL_OUTPUT");
if (toolCalls.length === 0 || toolOutputs.length === 0) throw new Error("Real E2E did not execute tools");
const writeCalls = toolCalls.filter(event => /phase3-idempotency-test\.txt/i.test(event.content)
  && /set-content|out-file|writealltext|write.*file/i.test(event.content));
if (mode !== "regression" && writeCalls.length !== 1) {
  throw new Error(`Expected exactly one write dispatch, observed ${writeCalls.length}: ${JSON.stringify(toolCalls)}`);
}
process.stdout.write(`${JSON.stringify({
  status: mode === "regression" ? "PHASE3_HIGH_REGRESSION_OK" : "PHASE3_REAL_E2E_OK",
  conversationId, codexThreadId: state.conversation.codexThreadId,
  requestedEffort: created.conversation.effort, model: created.conversation.model,
  toolCalls: toolCalls.length, toolOutputs: toolOutputs.length, writeDispatches: writeCalls.length,
  finalReceived: true, final: events.filter(event => event.eventType === "ASSISTANT").at(-1)?.content,
})}\n`);

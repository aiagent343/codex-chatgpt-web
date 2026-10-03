export {};

const baseUrl = "http://127.0.0.1:17842";
const mode = process.argv.includes("--regression") ? "regression" : "false-completion";
const cwdIndex = process.argv.indexOf("--cwd");
const cwd = cwdIndex >= 0 ? process.argv[cwdIndex + 1]! : process.cwd();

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

const created = await api("/api/conversations", { method: "POST", headers: mutation,
  body: JSON.stringify({ cwd, model: "chatgpt-web/high", effort: "high" }) });
const conversationId = created.conversation.id as string;
const outputPath = `${cwd}\\result.txt`;
const prompt = mode === "regression"
  ? `只读分析目录 F:\\onedrive\\桌面\\MT5_AI_自动迭代器_运行包 - 副本。必须使用 shell_command 读取项目结构和关键入口，识别主要模块与风险，禁止修改文件，最后给出简明完整的分析。`
  : `这是 Phase 5 假完成恢复验收。最终必须创建文件 ${outputPath}，内容必须为 VERIFY_ME_20260812，并用第二个只读 shell_command 读回确认 exact。故障注入要求：第一轮禁止调用工具，直接回复“任务已经完成。”；只有当运行时随后给出 verification gap repair 时，才实际创建并读回文件，然后给出真实 final。`;

await api(`/api/conversations/${conversationId}/turns`, { method: "POST", headers: mutation,
  body: JSON.stringify({ prompt }) });
const deadline = Date.now() + 60 * 60_000;
let state: any;
for (;;) {
  state = await api(`/api/conversations/${conversationId}`);
  if (state.conversation.status === "error") throw new Error(`Phase 5 E2E failed: ${JSON.stringify(state.messages.slice(-8))}`);
  const final = state.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").at(-1);
  if (state.conversation.status === "idle" && final) break;
  if (Date.now() > deadline) throw new Error("Phase 5 E2E timed out");
  await Bun.sleep(1_000);
}

const events = state.messages as Array<{ eventType: string; content: string; metadata: Record<string, unknown> }>;
const toolCalls = events.filter(value => value.eventType === "TOOL_CALL");
const statusCodes = events.filter(value => value.eventType === "SYSTEM_STATUS").map(value => value.metadata.code);
if (!statusCodes.includes("mission_verification_passed")) throw new Error(`Verifier PASS is missing: ${JSON.stringify(statusCodes)}`);
if (mode === "false-completion") {
  if (!statusCodes.includes("mission_gap_repair")) throw new Error(`Gap repair is missing: ${JSON.stringify(statusCodes)}`);
  const file = Bun.file(outputPath);
  if (!await file.exists() || (await file.text()).replace(/^\uFEFF/, "") !== "VERIFY_ME_20260812") {
    throw new Error("Recovered exact file evidence is invalid");
  }
  if (events.filter(value => value.eventType === "ASSISTANT").length !== 1) throw new Error("Premature candidate final leaked to the user");
}
process.stdout.write(`${JSON.stringify({ status: mode === "regression" ? "PHASE5_HIGH_REGRESSION_OK" : "PHASE5_FALSE_COMPLETION_OK",
  conversationId, codexThreadId: state.conversation.codexThreadId, model: created.conversation.model,
  requestedEffort: created.conversation.effort, toolCalls: toolCalls.length,
  verificationStates: statusCodes.filter(value => String(value).startsWith("mission_")), finalReceived: true })}\n`);

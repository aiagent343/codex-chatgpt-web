export {};

const urlIndex = process.argv.indexOf("--url");
const baseUrl = urlIndex >= 0 ? process.argv[urlIndex + 1]! : "http://127.0.0.1:17842";
const cwdIndex = process.argv.indexOf("--cwd");
const cwd = cwdIndex >= 0 ? process.argv[cwdIndex + 1]! : "F:\\Tools\\repos\\codex-chatgpt-web";

const root = await fetch(baseUrl);
if (!root.ok) throw new Error(`Workbench root failed: HTTP ${root.status}`);
const html = await root.text();
const cookie = root.headers.get("set-cookie")?.split(";", 1)[0];
const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1];
if (!cookie || !csrf) throw new Error("Workbench did not establish its localhost request session");
const sessionCookie: string = cookie;
const mutation = { cookie: sessionCookie, origin: baseUrl, "x-workbench-csrf": csrf,
  "content-type": "application/json" };

async function api(path: string, options: RequestInit = {}): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options, headers: { cookie: sessionCookie, ...(options.headers ?? {}) },
  });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${path} failed: HTTP ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

const created = await api("/api/conversations", { method: "POST", headers: mutation,
  body: JSON.stringify({ cwd, model: "chatgpt-web/high", effort: "high" }) });
if (created.conversation.model !== "chatgpt-web/high" || created.conversation.effort !== "high") {
  throw new Error(`High route mismatch: ${JSON.stringify(created.conversation)}`);
}
const conversationId = created.conversation.id as string;
const prompt = [
  "这是 semantic no-progress 的短只读验收。只发送这一条用户消息，并使用正常 Codex agent loop 完成。",
  "第一步必须在一个 Get-Content 命令内部用当前目录、固定测试前缀和新 GUID 构造一个保证不存在的子路径，然后读取它；不要预先创建变量、文件或目录。请读取真实失败 Tool Result。",
  "第二步必须从第一个真实 Tool Result 取得其中显示的那个完整缺失路径，用 canonical 不同的 Get-ChildItem -LiteralPath 命令访问完全相同的路径。请读取第二个真实失败 Tool Result。",
  "第二次失败后，不要再使用该已否定路径，也不要重复派发任何已完成 operation。自主采用真正不同的只读策略：执行 Get-Date。",
  "最后给出简短 final，说明两个不同命令为何仍是同一错误假设，以及新策略的成功结果。",
  "不得修改任何文件，不得询问用户，不得停在状态说明。",
].join("\n");

await api(`/api/conversations/${conversationId}/turns`, {
  method: "POST", headers: mutation, body: JSON.stringify({ prompt }),
});

const deadline = Date.now() + 25 * 60_000;
let state: any;
for (;;) {
  state = await api(`/api/conversations/${conversationId}`);
  const final = state.messages.filter((message: any) => message.eventType === "ASSISTANT").at(-1);
  if (state.conversation.status === "error") {
    throw new Error(`Semantic progress High E2E failed: ${JSON.stringify(state.messages.slice(-12))}`);
  }
  if (state.conversation.status === "idle" && final && state.mission?.durableStatus === "COMPLETED") break;
  if (Date.now() >= deadline) throw new Error("Semantic progress High E2E timed out");
  await Bun.sleep(1_000);
}

const messages = state.messages as Array<{ eventType: string; content: string; metadata: Record<string, unknown> }>;
const users = messages.filter(message => message.eventType === "USER");
const calls = messages.filter(message => message.eventType === "TOOL_CALL");
const outputs = messages.filter(message => message.eventType === "TOOL_OUTPUT");
const statuses = messages.filter(message => message.eventType === "SYSTEM_STATUS");
const semanticHandoffIndex = messages.findIndex(message => message.metadata.code === "mission_agent_loop_handoff"
  && message.metadata.semanticNoProgressDetected === true
  && message.metadata.continuationMode === "AUTONOMOUS_CONTINUATION_TURN");
const rejectedSubject = semanticHandoffIndex >= 0
  ? ((messages[semanticHandoffIndex]!.metadata.reusedRejectedHypothesis as Record<string, unknown> | undefined)
    ?.subject as string | undefined) : undefined;
const rejectedHypothesisReusedAfterReplan = Boolean(rejectedSubject && messages.some((message, index) =>
  index > semanticHandoffIndex && message.eventType === "TOOL_CALL"
  && message.content.replaceAll("/", "\\").toLowerCase().includes(rejectedSubject.toLowerCase())));
const failedMissingOutputs = outputs.filter(message => Number(message.metadata.exitCode) !== 0);
const validSuccessAfterReplan = messages.some((message, index) => index > semanticHandoffIndex
  && message.eventType === "TOOL_OUTPUT" && Number(message.metadata.exitCode) === 0);
const normalizedCalls = calls.map(message => message.content.trim().replace(/\s+/g, " ").toLowerCase());
const identicalPhysicalDuplicates = normalizedCalls.filter((command, index) => normalizedCalls.indexOf(command) !== index);
const sideEffects = calls.filter(message => /\b(set-content|out-file|add-content|new-item|remove-item|move-item|copy-item)\b/i
  .test(message.content));
const componentRecoveries = statuses.filter(message => /component.*recover|recover.*component/i.test(
  `${message.metadata.code ?? ""} ${message.content}`));
const streamDisconnected = messages.some(message => /stream disconnected/i.test(message.content));
const waitingUser = state.mission?.durableStatus === "WAITING_USER"
  || statuses.some(message => message.metadata.code === "mission_waiting_user");
const verifierPass = statuses.some(message => message.metadata.code === "mission_verification_passed");

if (users.length !== 1) throw new Error(`Expected one user prompt, observed ${users.length}`);
if (calls.length < 3 || failedMissingOutputs.length !== 2) {
  throw new Error(`Expected exactly two distinct physical failures of one path hypothesis: ${JSON.stringify({
    calls: calls.length, failedMissingOutputs: failedMissingOutputs.length })}`);
}
const normalizedMissingCalls = calls.slice(0, 2)
  .map(message => message.content.trim().replace(/\s+/g, " ").toLowerCase());
if (normalizedMissingCalls[0] === normalizedMissingCalls[1]) {
  throw new Error("The two failed physical commands were not canonically different");
}
if (semanticHandoffIndex < 0 || !validSuccessAfterReplan) {
  throw new Error(`Autonomous semantic replan evidence is incomplete: ${JSON.stringify({
    semanticHandoffIndex, validSuccessAfterReplan })}`);
}
if (identicalPhysicalDuplicates.length || rejectedHypothesisReusedAfterReplan || sideEffects.length
  || componentRecoveries.length || streamDisconnected || waitingUser || !verifierPass) {
  throw new Error(`Semantic progress lifecycle mismatch: ${JSON.stringify({ identicalPhysicalDuplicates,
    rejectedHypothesisReusedAfterReplan, sideEffects: sideEffects.length,
    componentRecoveries: componentRecoveries.length, streamDisconnected, waitingUser, verifierPass })}`);
}

process.stdout.write(`${JSON.stringify({
  status: "SEMANTIC_PROGRESS_REAL_HIGH_PASS", conversationId,
  missionId: state.mission.id, threadId: state.conversation.codexThreadId,
  requestedEffort: "high", actualEffort: state.conversation.effort,
  userFollowupCount: 0, semanticNoProgressDetected: true,
  canonicalChangeAloneCountsAsProgress: false, rejectedHypothesisReusedAfterReplan,
  autonomousSemanticReplan: true, newValidStrategyAfterReplan: true,
  toolCalls: calls.length, toolOutputs: outputs.length,
  identicalCompletedOperationRealReexecution: 0, componentRecoveryForToolError: 0,
  streamDisconnected: false, waitingUser: false, missionCompleted: true, completionVerifier: "PASS",
})}\n`);

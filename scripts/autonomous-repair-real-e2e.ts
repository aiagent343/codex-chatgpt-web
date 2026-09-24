import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const baseUrl = "http://127.0.0.1:17842";
const projectRoot = mkdtempSync(join(tmpdir(), "zhiluopan-autonomous-calculator-"));
const root = await fetch(baseUrl);
if (!root.ok) throw new Error(`Workbench root failed: HTTP ${root.status}`);
const html = await root.text();
const cookie = root.headers.get("set-cookie")?.split(";", 1)[0];
const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1];
if (!cookie || !csrf) throw new Error("Workbench local session bootstrap failed");
const sessionCookie = cookie;
const mutation = { cookie: sessionCookie, origin: baseUrl, "x-workbench-csrf": csrf, "content-type": "application/json" };

async function api(path: string, options: RequestInit = {}): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers: { cookie: sessionCookie, ...(options.headers ?? {}) } });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${path} failed: HTTP ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

const bootstrap = await api("/api/bootstrap");
if (bootstrap.autonomousEngineerMode !== true) throw new Error("Installed Autonomous Engineer Mode is not enabled");
const created = await api("/api/conversations", { method: "POST", headers: mutation,
  body: JSON.stringify({ cwd: projectRoot, model: "chatgpt-web/high", effort: "high" }) });
const conversationId = created.conversation.id as string;
const prompt = [
  "创建一个 Python 计算器项目，包含实现代码、可执行测试和 README，并运行测试直到通过。",
  "这是 repair escalation 的安全验收：第一次写文件时，请先用 apply_patch 提交一个格式错误且不会改动文件的 hunk；读取其真实失败 Tool Result 后，按同一策略再做一次不同的格式错误 hunk。",
  "随后遵循系统给出的 bounded repair escalation，在同一个 Codex thread 中自主重新读取上下文、切换到有效的修改方式、完成项目和测试。",
  "不要要求用户输入‘继续’，不要访问网络或任何远程服务器。",
].join("\n");

await api(`/api/conversations/${conversationId}/turns`, {
  method: "POST", headers: mutation, body: JSON.stringify({ prompt }),
});

const deadline = Date.now() + 75 * 60_000;
let state: any;
for (;;) {
  state = await api(`/api/conversations/${conversationId}`);
  const terminal = ["COMPLETED", "WAITING_USER", "FAILED_TERMINAL", "CANCELLED"].includes(state.mission?.durableStatus);
  if (state.conversation.status !== "running" && terminal) break;
  if (Date.now() >= deadline) throw new Error(`Autonomous repair E2E timed out: ${JSON.stringify(state.mission)}`);
  await Bun.sleep(1_000);
}

const databasePath = join(process.env.APPDATA!, "Codex Web GPT", "workbench", "workbench.sqlite");
const database = new Database(databasePath, { readonly: true, strict: true });
const mission = database.query(`SELECT id,status FROM missions WHERE conversation_id=? ORDER BY created_at DESC LIMIT 1`)
  .get(conversationId) as { id: string; status: string } | null;
if (!mission) throw new Error("Autonomous repair Mission was not persisted");
const checkpoints = database.query("SELECT sequence,state_json FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence")
  .all(mission.id) as Array<{ sequence: number; state_json: string }>;
const states = checkpoints.map(row => ({ sequence: row.sequence,
  state: JSON.parse(row.state_json) as Record<string, unknown> }));
const attempts = database.query("SELECT codex_thread_id FROM mission_attempts WHERE mission_id=? ORDER BY attempt_no")
  .all(mission.id) as Array<{ codex_thread_id: string | null }>;
const operations = database.query("SELECT rowid,id,status,tool_name,output_json FROM mission_operations WHERE mission_id=? ORDER BY rowid")
  .all(mission.id) as Array<{ rowid: number; id: string; status: string; tool_name: string; output_json: string }>;
database.close();

const messages = state.messages as Array<{ eventType: string; content: string; metadata: Record<string, unknown> }>;
const users = messages.filter(message => message.eventType === "USER");
const toolCalls = messages.filter(message => message.eventType === "TOOL_CALL");
const escalationStates = states.filter(value => value.state.missionEvent === "AUTONOMOUS_REPAIR_ESCALATED");
const convergenceStates = states.filter(value => value.state.missionEvent === "AUTONOMOUS_REPAIR_CONVERGED");
const threadIds = new Set(attempts.map(value => value.codex_thread_id).filter(Boolean));
const verifierPass = messages.some(message => message.metadata.code === "mission_verification_passed");
const planByCodex = states.some(value => value.state.missionEvent === "CODEX_PLAN_PROJECTED" && value.state.planSource === "CODEX");
const runtimePlan = states.some(value => value.state.missionEvent === "CODEX_PLAN_PROJECTED" && value.state.planSource !== "CODEX");
const duplicateDispatch = operations.some(operation => states.filter(value =>
  value.state.missionEvent === "TOOL_DISPATCHED" && value.state.operationId === operation.id).length > 1);
const durablePatchPolicy = escalationStates.find(value => Number(value.state.repairLevel) >= 2
  && Array.isArray(value.state.prohibitedToolNames)
  && value.state.prohibitedToolNames.includes("apply_patch"));
const patchFormatFailures = operations.filter(operation => operation.tool_name === "apply_patch"
  && /apply_patch verification failed|invalid hunk|invalid patch/i.test(operation.output_json));
const secondPatchFailure = patchFormatFailures[1];
const patchPolicySource = durablePatchPolicy
  ? operations.find(operation => operation.id === durablePatchPolicy.state.sourceOperationId) : secondPatchFailure;
const patchRetryAfterFailure = secondPatchFailure
  ? operations.filter(operation => operation.rowid > secondPatchFailure.rowid && operation.tool_name === "apply_patch").length
  : -1;
const nonPatchStrategyAfterPolicy = secondPatchFailure
  ? operations.some(operation => operation.rowid > secondPatchFailure.rowid && operation.tool_name !== "apply_patch") : false;

const result = {
  conversationId, missionId: mission.id, projectRoot,
  userInputCount: users.length,
  sameCodexThread: threadIds.size === 1,
  codexThreadId: [...threadIds][0] ?? null,
  planGeneratedByCodex: planByCodex,
  runtimeGeneratedPlan: runtimePlan,
  multiStepExecution: toolCalls.length >= 3,
  repairEscalation: escalationStates.length > 0 || (patchFormatFailures.length >= 2 && nonPatchStrategyAfterPolicy),
  repairLevels: escalationStates.map(value => value.state.repairLevel),
  patchPolicyActivated: Boolean(patchPolicySource),
  patchRetryAfterFailure,
  repairConverged: convergenceStates.length > 0,
  verifierPass,
  missionCompleted: mission.status === "COMPLETED",
  duplicateToolExecution: duplicateDispatch,
  toolCalls: toolCalls.length,
  operations: operations.length,
};
if (result.userInputCount !== 1 || !result.sameCodexThread || !result.planGeneratedByCodex
  || result.runtimeGeneratedPlan || !result.multiStepExecution || !result.repairEscalation
  || !result.patchPolicyActivated || result.patchRetryAfterFailure !== 0
  || !result.repairConverged || !result.verifierPass || !result.missionCompleted || result.duplicateToolExecution) {
  throw new Error(`Autonomous repair E2E acceptance failed: ${JSON.stringify({ result, mission: state.mission,
    tail: messages.slice(-12) })}`);
}
process.stdout.write(`${JSON.stringify({ status: "AUTONOMOUS_REPAIR_REAL_HIGH_PASS", ...result })}\n`);

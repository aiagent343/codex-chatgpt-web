export {};

const baseUrl = process.env.ZHILUOPAN_WORKBENCH_URL ?? "http://127.0.0.1:17842";
const projectRoot = process.env.ZHILUOPAN_PROJECT_ROOT ?? "F:\\Tools\\repos\\codex-chatgpt-web";

const root = await fetch(baseUrl);
if (!root.ok) throw new Error(`Workbench root failed: HTTP ${root.status}`);
const html = await root.text();
const cookie = root.headers.get("set-cookie")?.split(";", 1)[0];
const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1];
if (!cookie || !csrf) throw new Error("Workbench did not establish its localhost request session");
const mutationHeaders = {
  cookie,
  origin: baseUrl,
  "x-workbench-csrf": csrf,
  "content-type": "application/json",
};

async function api(path: string, options: RequestInit = {}): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { cookie: cookie!, ...(options.headers ?? {}) },
  });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${path} failed: HTTP ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

const bootstrap = await api("/api/bootstrap");
if (bootstrap.health?.activeTurns !== 0 || bootstrap.health?.activeMissions !== 0) {
  throw new Error(`Workbench is not idle: ${JSON.stringify({
    activeTurns: bootstrap.health?.activeTurns,
    activeMissions: bootstrap.health?.activeMissions,
  })}`);
}

const created = await api("/api/conversations", {
  method: "POST",
  headers: mutationHeaders,
  body: JSON.stringify({
    cwd: projectRoot,
    model: "chatgpt-web/high",
    effort: "high",
    title: "Independent baseline contract review",
  }),
});
const conversationId = created.conversation.id as string;
const prompt = [
  "Independently and adversarially review the following four repository files as a read-only baseline contract:",
  "docs/ZHILUOPAN_TARGET_ARCHITECTURE.md",
  "docs/ZHILUOPAN_CONSTRUCTION_PLAN.md",
  "docs/CODEX_OPENAI_ALIGNMENT_MATRIX.md",
  "docs/ZHILUOPAN_ARCHITECTURE_CONTRACT.json",
  "Use real read-only shell tools. Do not create, modify, delete, open in a GUI, or download any file. Do not use the network.",
  "Check that the single semantic-agent boundary, Browser ChatGPT provider boundary, durable lifecycle, no duplicate operation rule, fail-closed completion, input/output file chains, App Server migration order, phase dependencies, current-versus-target claims, percentage method, and time ranges are internally consistent.",
  "Also parse the JSON contract. Its documents member is an object whose values are repository-relative paths, not an array of objects with a path property.",
  "Execute an explicit filesystem existence check for every Object.values(contract.documents) entry and report each path with a true/false result. A directory listing or raw JSON dump alone is not sufficient proof.",
  "Use at least four distinct tool calls with paired results and do not repeat an identical command.",
  "If every check passes, end the final answer with the exact token ARCHITECTURE_BASELINE_VERIFIED. Otherwise list every contradiction and end with ARCHITECTURE_BASELINE_REJECTED.",
].join("\n");

await api(`/api/conversations/${conversationId}/turns`, {
  method: "POST",
  headers: mutationHeaders,
  body: JSON.stringify({ prompt }),
});

const deadline = Date.now() + 60 * 60_000;
let state: any;
for (;;) {
  state = await api(`/api/conversations/${conversationId}`);
  const terminal = ["COMPLETED", "WAITING_USER", "FAILED_TERMINAL", "CANCELLED"]
    .includes(state.mission?.durableStatus);
  if (state.conversation.status !== "running" && terminal) break;
  if (Date.now() >= deadline) throw new Error(`Architecture baseline verifier timed out: ${JSON.stringify(state.mission)}`);
  await Bun.sleep(1_000);
}

const messages = state.messages as Array<{
  eventType: string;
  content: string;
  metadata: Record<string, unknown>;
}>;
const users = messages.filter(message => message.eventType === "USER");
const calls = messages.filter(message => message.eventType === "TOOL_CALL");
const outputs = messages.filter(message => message.eventType === "TOOL_OUTPUT");
const final = messages.filter(message => message.eventType === "ASSISTANT").at(-1)?.content ?? "";
const verifierPass = messages.some(message => message.metadata.code === "mission_verification_passed");
const normalizedCalls = calls.map(message => message.content.trim().replace(/\s+/g, " ").toLowerCase());
const duplicateCalls = normalizedCalls.filter((command, index) => normalizedCalls.indexOf(command) !== index);
const mutatingCalls = calls.filter(message => /\b(set-content|out-file|add-content|remove-item|move-item|copy-item|new-item|apply_patch|git\s+(add|commit|checkout|reset|clean))\b/i
  .test(message.content));

const failures = [
  ...(users.length === 1 ? [] : [`USER_INPUT_COUNT=${users.length}`]),
  ...(calls.length >= 4 ? [] : [`TOOL_CALL_COUNT=${calls.length}`]),
  ...(outputs.length === calls.length ? [] : [`TOOL_PAIR_MISMATCH=${calls.length}/${outputs.length}`]),
  ...(duplicateCalls.length === 0 ? [] : [`DUPLICATE_CALLS=${JSON.stringify(duplicateCalls)}`]),
  ...(mutatingCalls.length === 0 ? [] : [`MUTATING_CALLS=${mutatingCalls.length}`]),
  ...(final.includes("ARCHITECTURE_BASELINE_VERIFIED") ? [] : ["FINAL_TOKEN_MISSING"]),
  ...(verifierPass ? [] : ["INDEPENDENT_VERIFIER_MISSING"]),
  ...(state.mission?.durableStatus === "COMPLETED" ? [] : [`MISSION=${state.mission?.durableStatus}`]),
];
if (failures.length) {
  throw new Error(`Architecture baseline rejected: ${JSON.stringify({ conversationId, failures, mission: state.mission })}`);
}

process.stdout.write(`${JSON.stringify({
  status: "ARCHITECTURE_BASELINE_REAL_HIGH_PASS",
  conversationId,
  missionId: state.mission.id,
  threadId: state.conversation.codexThreadId,
  provider: "browser_chatgpt",
  requestedEffort: "high",
  actualEffort: state.conversation.effort,
  userInputCount: users.length,
  toolCalls: calls.length,
  toolOutputs: outputs.length,
  duplicateOperations: 0,
  mutations: 0,
  completionVerifier: "PASS",
  falseSuccess: 0,
})}\n`);

import { formalJourneyTerminalState } from "../src/workbench/mission/journey-observer";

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
const mutation = { cookie: sessionCookie, origin: baseUrl, "x-workbench-csrf": csrf, "content-type": "application/json" };

async function api(path: string, options: RequestInit = {}): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers: { cookie: sessionCookie, ...(options.headers ?? {}) } });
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
  `Analyze the repository at ${cwd} and produce a concise architecture and reliability assessment. Do not modify any file.`,
  "Use the normal Codex agent loop and real shell tools. First safely attempt to read the guaranteed-missing file __ZLP_PARITY_MISSING_20260815__.txt.",
  "Read that nonzero Tool Result as ordinary evidence, then autonomously switch to a valid discovery approach without asking me to continue or correct the path.",
  "Use at least ten real, distinct read-only shell calls total. Cover root structure, README, package.json, src, Workbench, ChatGPT-Web adapter, Mission runtime, tests, git status, and relevant symbol search.",
  "After all evidence is collected, give one final answer. Do not stop after the expected failure and do not repeat an identical command.",
].join("\n");

await api(`/api/conversations/${conversationId}/turns`, {
  method: "POST", headers: mutation, body: JSON.stringify({ prompt }),
});

const deadline = Date.now() + 90 * 60_000;
let state: any;
for (;;) {
  state = await api(`/api/conversations/${conversationId}`);
  const assistant = state.messages.filter((message: any) => message.eventType === "ASSISTANT").at(-1);
  const terminal = formalJourneyTerminalState(state);
  if (terminal === "FAILED" || terminal === "CANCELLED") {
    throw new Error(`Harness parity E2E failed: ${JSON.stringify(state.messages.slice(-10))}`);
  }
  if (terminal === "WAITING_USER") {
    throw new Error(`Harness parity E2E requires user input: ${JSON.stringify(state.messages.slice(-10))}`);
  }
  if (terminal === "COMPLETED" && assistant) break;
  if (Date.now() >= deadline) throw new Error("Harness parity E2E timed out");
  await Bun.sleep(1_000);
}

const messages = state.messages as Array<{ eventType: string; content: string; metadata: Record<string, unknown> }>;
const users = messages.filter(message => message.eventType === "USER");
const calls = messages.filter(message => message.eventType === "TOOL_CALL");
const outputs = messages.filter(message => message.eventType === "TOOL_OUTPUT");
const assistants = messages.filter(message => message.eventType === "ASSISTANT");
const failureIndex = messages.findIndex(message => message.eventType === "TOOL_OUTPUT"
  && typeof message.metadata.exitCode === "number" && message.metadata.exitCode !== 0);
const correctedIndex = messages.findIndex((message, index) => index > failureIndex && message.eventType === "TOOL_OUTPUT"
  && message.metadata.exitCode === 0);
const normalizedCalls = calls.map(message => message.content.trim().replace(/\s+/g, " ").toLowerCase());
const duplicateCalls = normalizedCalls.filter((command, index) => normalizedCalls.indexOf(command) !== index);
const sideEffects = calls.filter(message => /\b(set-content|out-file|add-content|remove-item|move-item|copy-item|git\s+commit)\b/i
  .test(message.content));
const streamDisconnected = messages.some(message => /stream disconnected/i.test(message.content));
const waitingUser = state.mission?.durableStatus === "WAITING_USER"
  || messages.some(message => message.metadata.code === "mission_waiting_user");
const verifierPass = messages.some(message => message.metadata.code === "mission_verification_passed");

if (users.length !== 1) throw new Error(`Expected one user prompt, observed ${users.length}`);
if (calls.length < 10 || outputs.length < 10) throw new Error(`Expected 10+ Tool Items: calls=${calls.length}, outputs=${outputs.length}`);
if (failureIndex < 0 || correctedIndex < 0) throw new Error("Ordinary failed Tool Result did not lead to a later successful Tool Result");
if (duplicateCalls.length) throw new Error(`Identical physical tool dispatch observed: ${JSON.stringify(duplicateCalls)}`);
if (sideEffects.length) throw new Error(`Read-only acceptance dispatched a side effect: ${JSON.stringify(sideEffects)}`);
if (streamDisconnected || waitingUser || assistants.length !== 1 || !verifierPass) {
  throw new Error(`Final lifecycle mismatch: ${JSON.stringify({ streamDisconnected, waitingUser,
    assistants: assistants.length, verifierPass, mission: state.mission })}`);
}

process.stdout.write(`${JSON.stringify({
  status: "CODEX_HARNESS_PARITY_REAL_HIGH_PASS", conversationId,
  threadId: state.conversation.codexThreadId, requestedEffort: "high", actualEffort: state.conversation.effort,
  userFollowupCount: 0, toolCalls: calls.length, toolOutputs: outputs.length,
  ordinaryFailureAutoContinued: true, planSwitchObserved: true, duplicateToolDispatch: false,
  streamDisconnected: false, waitingUser: false, missionCompleted: true, completionVerifier: "PASS",
})}\n`);

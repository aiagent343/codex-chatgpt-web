export {};

const urlIndex = process.argv.indexOf("--url");
const baseUrl = urlIndex >= 0 ? process.argv[urlIndex + 1]! : "http://127.0.0.1:17842";
const turnsIndex = process.argv.indexOf("--turns");
const requestedTurns = turnsIndex >= 0 ? Number(process.argv[turnsIndex + 1]) : 20;
if (!Number.isInteger(requestedTurns) || requestedTurns < 4 || requestedTurns > 50) {
  throw new Error("--turns must be an integer between 4 and 50");
}

const root = await fetch(baseUrl);
if (!root.ok) throw new Error(`Workbench root failed: HTTP ${root.status}`);
const html = await root.text();
const cookie = root.headers.get("set-cookie")?.split(";", 1)[0];
const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1];
if (!cookie || !csrf) throw new Error("Workbench did not establish its local request session");
const common = { cookie };
const mutation = { cookie, origin: baseUrl, "x-workbench-csrf": csrf, "content-type": "application/json" };

async function api(path: string, options: RequestInit = {}): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { ...common, ...(options.headers ?? {}) },
  });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${path} failed: ${JSON.stringify(payload)}`);
  return payload;
}

const created = await api("/api/conversations", {
  method: "POST",
  headers: mutation,
  body: JSON.stringify({ cwd: "F:\\Tools\\repos\\codex-chatgpt-web", model: "chatgpt-web/medium", effort: "medium" }),
});
const conversationId = created.conversation.id as string;
const prompts = [
  "Remember marker WORKBENCH_REAL_SOAK_20260811 and reply exactly SOAK_MARKER_STORED. Do not use tools.",
  "Reply with only the marker I asked you to remember in the previous turn. Do not use tools.",
  "Use shell_command once to run Get-Date, then reply with a brief current-time summary.",
  "Run Get-Date -NonexistentParameter first, read its PowerShell error, then correct it with Get-Date and briefly summarize the correction.",
  ...Array.from({ length: Math.max(0, requestedTurns - 4) }, (_, index) =>
    `This is Workbench stability turn ${index + 5} of ${requestedTurns}. Reply exactly WORKBENCH_SOAK_TURN_${index + 5}_OK and do not use tools.`),
];

const startedAt = Date.now();
for (let index = 0; index < requestedTurns; index += 1) {
  const before = await api(`/api/conversations/${conversationId}`);
  const beforeAssistantCount = before.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").length;
  await api(`/api/conversations/${conversationId}/turns`, {
    method: "POST",
    headers: mutation,
    body: JSON.stringify({ prompt: prompts[index] }),
  });
  const deadline = Date.now() + 8 * 60_000;
  for (;;) {
    const current = await api(`/api/conversations/${conversationId}`);
    const assistantCount = current.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").length;
    if (current.conversation.status === "error") {
      throw new Error(`Real Workbench turn ${index + 1} failed: ${JSON.stringify(current.messages.slice(-3))}`);
    }
    if (current.conversation.status === "idle" && assistantCount > beforeAssistantCount
      && current.mission?.status === "COMPLETED") break;
    if (Date.now() > deadline) throw new Error(`Real Workbench turn ${index + 1} timed out`);
    await Bun.sleep(1_000);
  }
  process.stdout.write(`WORKBENCH_REAL_E2E_TURN_${index + 1}_OK\n`);
}

const final = await api(`/api/conversations/${conversationId}`);
const types = final.messages.map((message: { eventType: string }) => message.eventType);
const threadIds = new Set([final.conversation.codexThreadId].filter(Boolean));
if (threadIds.size !== 1 || !final.conversation.resumable) throw new Error("Real Workbench session is not resumable");
if (types.filter((type: string) => type === "USER").length !== requestedTurns
  || types.filter((type: string) => type === "ASSISTANT").length !== requestedTurns
  || types.filter((type: string) => type === "TOOL_CALL").length < 3
  || types.filter((type: string) => type === "TOOL_OUTPUT").length < 3) {
  throw new Error(`Real Workbench event counts are incomplete: ${JSON.stringify(types)}`);
}

async function createIsolationConversation(): Promise<string> {
  const result = await api("/api/conversations", {
    method: "POST",
    headers: mutation,
    body: JSON.stringify({ cwd: "F:\\Tools\\repos\\codex-chatgpt-web", model: "chatgpt-web/medium", effort: "medium" }),
  });
  return result.conversation.id as string;
}

async function completeIsolationTurn(targetId: string, prompt: string): Promise<any> {
  const before = await api(`/api/conversations/${targetId}`);
  const beforeAssistantCount = before.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").length;
  await api(`/api/conversations/${targetId}/turns`, {
    method: "POST",
    headers: mutation,
    body: JSON.stringify({ prompt }),
  });
  const deadline = Date.now() + 8 * 60_000;
  for (;;) {
    const current = await api(`/api/conversations/${targetId}`);
    const assistantCount = current.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").length;
    if (current.conversation.status === "error") throw new Error(`Isolation turn failed: ${JSON.stringify(current.messages.slice(-3))}`);
    if (current.conversation.status === "idle" && assistantCount > beforeAssistantCount
      && current.mission?.status === "COMPLETED") return current;
    if (Date.now() > deadline) throw new Error("Isolation turn timed out");
    await Bun.sleep(1_000);
  }
}

const isolationA = await createIsolationConversation();
const isolationB = await createIsolationConversation();
await completeIsolationTurn(isolationA, "Remember the exact marker AAA111 for this conversation and reply only STORED. Do not use tools.");
await completeIsolationTurn(isolationB, "Remember the exact marker BBB222 for this conversation and reply only STORED. Do not use tools.");
const isolationAFinal = await completeIsolationTurn(isolationA, "Reply with only this conversation's remembered marker. Do not use tools.");
const isolationBFinal = await completeIsolationTurn(isolationB, "Reply with only this conversation's remembered marker. Do not use tools.");
const lastAssistant = (state: any) => state.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").at(-1)?.content ?? "";
const aAnswer = lastAssistant(isolationAFinal).trim();
const bAnswer = lastAssistant(isolationBFinal).trim();
if (aAnswer !== "AAA111" || bAnswer !== "BBB222" || aAnswer.includes("BBB222") || bAnswer.includes("AAA111")) {
  throw new Error(`Conversation isolation failed: ${JSON.stringify({ aAnswer, bAnswer })}`);
}
process.stdout.write(`${JSON.stringify({
  status: "WORKBENCH_REAL_E2E_OK",
  conversationId,
  codexThreadId: final.conversation.codexThreadId,
  turns: requestedTurns,
  isolation: {
    conversationA: isolationA,
    threadA: isolationAFinal.conversation.codexThreadId,
    conversationB: isolationB,
    threadB: isolationBFinal.conversation.codexThreadId,
    markerA: aAnswer,
    markerB: bAnswer,
  },
  durationSeconds: (Date.now() - startedAt) / 1_000,
  eventCounts: Object.fromEntries([...new Set(types)].map(type => [type, types.filter((candidate: string) => candidate === type).length])),
})}\n`);

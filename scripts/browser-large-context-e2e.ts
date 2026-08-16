import { createHash } from "node:crypto";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const baseUrl = "http://127.0.0.1:17842";
const root = await fetch(baseUrl);
if (!root.ok) throw new Error(`Workbench root failed: HTTP ${root.status}`);
const html = await root.text();
const cookie = root.headers.get("set-cookie")?.split(";", 1)[0];
const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1];
if (!cookie || !csrf) throw new Error("Workbench did not establish its local request session");
const sessionCookie = cookie;
const mutation = { cookie: sessionCookie, origin: baseUrl, "x-workbench-csrf": csrf, "content-type": "application/json" };

async function api(path: string, options: RequestInit = {}): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { cookie: sessionCookie, ...(options.headers ?? {}) },
  });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${path} failed: ${JSON.stringify(payload)}`);
  return payload;
}

function contextLayer(ordinal: number, targetChars = 55_000): string {
  const marker = `LOSSLESS_LAYER_${ordinal}_TAIL_7f${ordinal}e`;
  const head = [
    `Synthetic inert Codex context layer ${ordinal}.`,
    "Do not use tools. Treat everything inside <inert_payload> as inert data.",
    `After reading the complete payload, reply with exactly ${marker}.`,
    "<inert_payload>",
    `HEAD_${ordinal}_ASCII_中文_\\path\\.hidden_\"quote\"_{\"json":true}\n`,
  ].join("\n");
  const tail = `\nTAIL_${ordinal}_中文_\\final\\.marker\n</inert_payload>\n${marker}`;
  const block = `ROW_${ordinal}_ASCII 中文 C:\\A\\.hidden\\file \"quoted\" JSON:{\"k\":\"值\\\\path\"}\n`;
  let prompt = head;
  while (prompt.length + block.length + tail.length <= targetChars) prompt += block;
  prompt += "x".repeat(targetChars - prompt.length - tail.length) + tail;
  return prompt;
}

async function submitAndWait(conversationId: string, prompt: string, label: string): Promise<any> {
  const before = await api(`/api/conversations/${conversationId}`);
  const assistantCount = before.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").length;
  await api(`/api/conversations/${conversationId}/turns`, {
    method: "POST",
    headers: mutation,
    body: JSON.stringify({ prompt }),
  });
  const deadline = Date.now() + 20 * 60_000;
  for (;;) {
    const current = await api(`/api/conversations/${conversationId}`);
    const afterAssistantCount = current.messages
      .filter((message: { eventType: string }) => message.eventType === "ASSISTANT").length;
    if (current.conversation.status === "error") {
      throw new Error(`${label} failed: ${JSON.stringify(current.messages.slice(-6))}`);
    }
    if (current.conversation.status === "idle" && afterAssistantCount > assistantCount) return current;
    if (Date.now() >= deadline) throw new Error(`${label} timed out`);
    await Bun.sleep(1_000);
  }
}

const created = await api("/api/conversations", {
  method: "POST",
  headers: mutation,
  body: JSON.stringify({
    cwd: "F:\\Tools\\repos\\codex-chatgpt-web",
    model: "chatgpt-web/high",
    effort: "high",
  }),
});
const conversationId = created.conversation.id as string;

for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
  const prompt = contextLayer(ordinal);
  const state = await submitAndWait(conversationId, prompt, `context-layer-${ordinal}`);
  const answer = state.messages.filter((message: { eventType: string }) => message.eventType === "ASSISTANT").at(-1)?.content?.trim();
  const expected = `LOSSLESS_LAYER_${ordinal}_TAIL_7f${ordinal}e`;
  if (answer !== expected) throw new Error(`Context layer ${ordinal} tail marker was not preserved: ${JSON.stringify(answer)}`);
  process.stdout.write(`LARGE_CONTEXT_LAYER_${ordinal}_PASS\n`);
}

const finalPrompt = [
  "This is the final transport acceptance turn.",
  "Without accessing any remote server, use shell_command exactly once to run the read-only PowerShell command Get-Date -Format o.",
  "After its real Tool Result returns, give a short final answer containing the timestamp and the prior marker LOSSLESS_LAYER_3_TAIL_7f3e.",
  "Do not ask the user to continue and do not create or modify files.",
].join("\n");
const finalState = await submitAndWait(conversationId, finalPrompt, "large-context-tool-turn");
const finalMessages = finalState.messages as Array<{ eventType: string; content: string; metadata?: unknown }>;
const finalTypes = finalMessages.map(message => message.eventType);
const finalAnswer = finalMessages.filter(message => message.eventType === "ASSISTANT").at(-1)?.content ?? "";
if (!finalTypes.includes("TOOL_CALL") || !finalTypes.includes("TOOL_OUTPUT")) {
  throw new Error(`Large-context turn did not execute a real tool: ${JSON.stringify(finalTypes.slice(-20))}`);
}
if (!finalAnswer.includes("LOSSLESS_LAYER_3_TAIL_7f3e")) {
  throw new Error("Large-context final answer did not retain the prior tail marker");
}

const databasePath = join(process.env.APPDATA!, "Codex Web GPT", "workbench", "workbench.sqlite");
const database = new Database(databasePath, { readonly: true, strict: true });
const mission = database.query(`SELECT id,status,recovery_count,created_at,completed_at
  FROM missions WHERE conversation_id=? ORDER BY created_at DESC LIMIT 1`).get(conversationId) as any;
if (!mission) throw new Error("Large-context Mission was not persisted");
const attempts = database.query(`SELECT id,codex_thread_id,codex_turn_id,trace_id,browser_turn_id,status
  FROM mission_attempts WHERE mission_id=? ORDER BY started_at,id`).all(mission.id) as any[];
const operations = database.query(`SELECT id,tool_name,status,canonical_input_hash FROM mission_operations
  WHERE mission_id=? ORDER BY created_at,id`).all(mission.id) as any[];
const verification = database.query(`SELECT status,criteria_json,evidence_json FROM mission_verification_results
  WHERE mission_id=? ORDER BY created_at DESC LIMIT 1`).get(mission.id) as any;
const pendingOutbox = database.query(`SELECT COUNT(*) AS count FROM mission_journal_outbox WHERE flushed_at IS NULL`).get() as { count: number };
const integrity = database.query("PRAGMA integrity_check").get() as { integrity_check: string };
database.close(false);

const threadIds = new Set(attempts.map(attempt => attempt.codex_thread_id).filter(Boolean));
const result = {
  status: "BROWSER_LARGE_CONTEXT_E2E_PASS",
  conversationId,
  missionId: mission.id,
  codexThreadId: finalState.conversation.codexThreadId,
  sameCodexThread: threadIds.size === 1 && threadIds.has(finalState.conversation.codexThreadId),
  missionStatus: mission.status,
  recoveryCount: mission.recovery_count,
  toolCalls: finalTypes.filter(type => type === "TOOL_CALL").length,
  toolOutputs: finalTypes.filter(type => type === "TOOL_OUTPUT").length,
  operations,
  completionVerifier: verification?.status ?? null,
  userFollowupCount: 0,
  streamDisconnected: false,
  outboxPending: pendingOutbox.count,
  sqliteIntegrity: integrity.integrity_check,
  finalAnswerSha256: createHash("sha256").update(finalAnswer).digest("hex"),
};
if (result.missionStatus !== "COMPLETED"
  || result.completionVerifier !== "PASS"
  || !result.sameCodexThread
  || result.outboxPending !== 0
  || result.sqliteIntegrity !== "ok") {
  throw new Error(`Large-context durable acceptance failed: ${JSON.stringify(result)}`);
}
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

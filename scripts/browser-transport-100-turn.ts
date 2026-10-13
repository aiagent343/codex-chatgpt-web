type JsonObject = Record<string, unknown>;

export {};

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
}

const baseUrl = option("--url", "http://127.0.0.1:17841").replace(/\/$/, "");
const turns = Number.parseInt(option("--turns", "100"), 10);
const delayMs = Number.parseInt(option("--delay-ms", "1000"), 10);
const timeoutMs = Number.parseInt(option("--timeout-ms", "600000"), 10);
if (!Number.isInteger(turns) || turns < 1 || turns > 1_000) throw new Error("--turns must be 1..1000");
if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 60_000) throw new Error("--delay-ms is invalid");
if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 3_600_000) {
  throw new Error("--timeout-ms is invalid");
}

function outputText(payload: JsonObject): string {
  const output = Array.isArray(payload.output) ? payload.output : [];
  return output.flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const content = Array.isArray((item as JsonObject).content) ? (item as JsonObject).content as unknown[] : [];
    return content.flatMap(part => {
      if (!part || typeof part !== "object" || Array.isArray(part)) return [];
      const value = part as JsonObject;
      return value.type === "output_text" && typeof value.text === "string" ? [value.text] : [];
    });
  }).join("");
}

const results: Array<{
  turn: number;
  ok: boolean;
  status: number;
  durationMs: number;
  error?: string;
}> = [];
let duplicateModelResponses = 0;
let modelSelectorTimeouts = 0;
let connectionClosedErrors = 0;
let httpErrors = 0;
const threadId = `thread_browser_transport_${Date.now().toString(36)}`;

for (let turn = 1; turn <= turns; turn += 1) {
  const marker = `ZLP_BROWSER_TURN_${String(turn).padStart(3, "0")}_OK`;
  const turnId = `turn_browser_transport_${String(turn).padStart(3, "0")}`;
  const startedAt = Date.now();
  let status = 0;
  try {
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chatgpt-web/medium",
        stream: false,
        store: false,
        prompt_cache_key: threadId,
        client_metadata: {
          "x-codex-turn-metadata": JSON.stringify({
            thread_id: threadId,
            turn_id: turnId,
            request_kind: "turn",
            sandbox: "none",
          }),
        },
        reasoning: { effort: "medium", summary: "auto" },
        input: [{
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `Return exactly ${marker} and no other text.` }],
          internal_chat_message_metadata_passthrough: { turn_id: turnId },
        }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    const raw = await response.text();
    let payload: JsonObject = {};
    try { payload = JSON.parse(raw) as JsonObject; } catch {}
    const text = outputText(payload);
    const normalizedText = text.replace(/\\_/g, "_");
    const occurrences = normalizedText.split(marker).length - 1;
    const ok = response.ok && payload.status === "completed" && occurrences === 1;
    if (!response.ok) httpErrors += 1;
    if (occurrences > 1) duplicateModelResponses += 1;
    const diagnostic = response.ok ? (text || raw) : raw;
    if (/MODEL_SELECTOR_TIMEOUT/i.test(diagnostic)) modelSelectorTimeouts += 1;
    if (/ERR_CONNECTION_CLOSED/i.test(diagnostic)) connectionClosedErrors += 1;
    results.push({
      turn,
      ok,
      status,
      durationMs: Date.now() - startedAt,
      ...(ok ? {} : { error: diagnostic.replace(/\s+/g, " ").trim().slice(0, 500) || "response mismatch" }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/MODEL_SELECTOR_TIMEOUT/i.test(message)) modelSelectorTimeouts += 1;
    if (/ERR_CONNECTION_CLOSED/i.test(message)) connectionClosedErrors += 1;
    httpErrors += 1;
    results.push({ turn, ok: false, status, durationMs: Date.now() - startedAt, error: message.slice(0, 500) });
  }
  const latest = results.at(-1)!;
  process.stdout.write(`BROWSER_TURN ${turn}/${turns} ok=${latest.ok} status=${latest.status} durationMs=${latest.durationMs}\n`);
  if (turn < turns && delayMs > 0) await Bun.sleep(delayMs);
}

const successCount = results.filter(result => result.ok).length;
const successRate = successCount / turns;
process.stdout.write(`${JSON.stringify({
  turns,
  successCount,
  successRate,
  httpErrorCount: httpErrors,
  modelSelectorTimeouts,
  connectionClosedErrors,
  duplicateModelResponses,
  passed: successRate > 0.99
    && httpErrors === 0
    && modelSelectorTimeouts === 0
    && connectionClosedErrors === 0
    && duplicateModelResponses === 0,
  failures: results.filter(result => !result.ok),
})}\n`);

if (successRate <= 0.99
  || httpErrors !== 0
  || modelSelectorTimeouts !== 0
  || connectionClosedErrors !== 0
  || duplicateModelResponses !== 0) {
  process.exitCode = 1;
}

import { Database as BunDatabase } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WorkbenchDatabase, deterministicTitle } from "./database";
import { normalizeExtendedWindowsPath } from "./paths";
import { redactWorkbenchText } from "./logging";

interface CodexThreadRow {
  id: string;
  rollout_path: string;
  created_at: number;
  updated_at: number;
  source: string;
  cwd: string;
  title: string;
  archived: number;
  cli_version: string;
  model: string | null;
  reasoning_effort: string | null;
}

function isoFromEpoch(value: number): string {
  const milliseconds = value > 10_000_000_000 ? value : value * 1_000;
  return new Date(milliseconds).toISOString();
}

function walkJsonl(root: string): string[] {
  if (!existsSync(root)) return [];
  const result: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const pathname = join(root, entry.name);
    if (entry.isDirectory()) result.push(...walkJsonl(pathname));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) result.push(pathname);
  }
  return result;
}

function parseArguments(value: unknown): { command: string; name: string } {
  if (typeof value !== "string") return { command: "[arguments unavailable]", name: "shell_command" };
  try {
    const parsed = JSON.parse(value) as { command?: unknown };
    return {
      command: typeof parsed.command === "string" ? parsed.command : value,
      name: "shell_command",
    };
  } catch {
    return { command: value, name: "shell_command" };
  }
}

function importRolloutMessages(database: WorkbenchDatabase, conversationId: string, rolloutPath: string): number {
  const path = normalizeExtendedWindowsPath(rolloutPath);
  if (!existsSync(path)) return 0;
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  const toolCalls = new Map<string, { command: string; name: string }>();
  let imported = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
    try { row = JSON.parse(line) as typeof row; } catch { continue; }
    const payload = row.payload ?? {};
    const createdAt = typeof row.timestamp === "string" ? row.timestamp : undefined;
    if (row.type === "event_msg" && payload.type === "user_message" && typeof payload.message === "string") {
      database.appendMessage(conversationId, "USER", payload.message, { role: "user", createdAt });
      imported += 1;
    } else if (row.type === "event_msg" && payload.type === "agent_message" && typeof payload.message === "string") {
      database.appendMessage(conversationId, "ASSISTANT", payload.message, { role: "assistant", createdAt });
      imported += 1;
    } else if (row.type === "response_item" && payload.type === "function_call") {
      const callId = typeof payload.call_id === "string" ? payload.call_id : typeof payload.id === "string" ? payload.id : null;
      if (!callId) continue;
      const parsed = parseArguments(payload.arguments);
      const name = typeof payload.name === "string" ? payload.name : parsed.name;
      toolCalls.set(callId, { command: parsed.command, name });
      database.startToolCall({ conversationId, codexItemId: callId, command: parsed.command, name, createdAt });
      imported += 1;
    } else if (row.type === "response_item" && payload.type === "function_call_output") {
      const callId = typeof payload.call_id === "string" ? payload.call_id : null;
      if (!callId) continue;
      const call = toolCalls.get(callId) ?? { command: "[imported command]", name: "shell_command" };
      const output = typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output ?? "");
      database.completeToolCall({
        conversationId,
        codexItemId: callId,
        command: call.command,
        name: call.name,
        output: redactWorkbenchText(output, 2 * 1024 * 1024),
        status: "completed",
        exitCode: null,
        completedAt: createdAt,
      });
      imported += 1;
    }
  }
  return imported;
}

function sessionMetadata(rolloutPath: string): {
  id: string; cwd: string; createdAt: string; source: string; cliVersion: string | null;
} | null {
  const lines = readFileSync(rolloutPath, "utf8").split(/\r?\n/).slice(0, 30);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { timestamp?: string; type?: string; payload?: Record<string, unknown> };
      if (row.type !== "session_meta") continue;
      const id = typeof row.payload?.id === "string"
        ? row.payload.id
        : typeof row.payload?.session_id === "string"
          ? row.payload.session_id
          : null;
      const cwd = typeof row.payload?.cwd === "string" ? row.payload.cwd : null;
      if (!id || !cwd) return null;
      return {
        id,
        cwd: normalizeExtendedWindowsPath(cwd),
        createdAt: typeof row.timestamp === "string" ? row.timestamp : new Date().toISOString(),
        source: typeof row.payload?.source === "string" ? row.payload.source : "rollout",
        cliVersion: typeof row.payload?.cli_version === "string" ? row.payload.cli_version : null,
      };
    } catch {}
  }
  return null;
}

export function importCodexHistory(
  database: WorkbenchDatabase,
  codexHome: string,
): { conversations: number; messages: number; resumable: number; transcriptOnly: number } {
  let conversations = 0;
  let messages = 0;
  let resumable = 0;
  let transcriptOnly = 0;
  const knownRollouts = new Set<string>();
  const statePath = join(codexHome, "state_5.sqlite");
  if (existsSync(statePath)) {
    const source = new BunDatabase(statePath, { readonly: true, strict: true });
    try {
      const rows = source.query(`
        SELECT id, rollout_path, created_at, updated_at, source, cwd, title, archived, cli_version, model, reasoning_effort
        FROM threads ORDER BY updated_at ASC
      `).all() as CodexThreadRow[];
      for (const row of rows) {
        const rolloutPath = normalizeExtendedWindowsPath(row.rollout_path);
        knownRollouts.add(rolloutPath.toLowerCase());
        if (database.getConversationIdForThread(row.id)) continue;
        const conversation = database.createConversation({
          title: deterministicTitle(row.title || "Imported Codex conversation", 120),
          cwd: normalizeExtendedWindowsPath(row.cwd),
          model: row.model || "chatgpt-web/medium",
          effort: row.reasoning_effort || "high",
          status: "idle",
          imported: true,
          createdAt: isoFromEpoch(row.created_at),
          updatedAt: isoFromEpoch(row.updated_at),
        });
        database.upsertSessionLink({
          conversationId: conversation.id,
          codexThreadId: row.id,
          rolloutPath,
          resumable: existsSync(rolloutPath),
          imported: true,
          cliVersion: row.cli_version,
          source: row.source,
          verifiedAt: new Date().toISOString(),
        });
        messages += importRolloutMessages(database, conversation.id, rolloutPath);
        conversations += 1;
        if (existsSync(rolloutPath)) resumable += 1;
      }
    } finally {
      source.close(false);
    }
  }

  for (const rolloutPath of walkJsonl(join(codexHome, "sessions"))) {
    if (knownRollouts.has(rolloutPath.toLowerCase())) continue;
    const metadata = sessionMetadata(rolloutPath);
    if (!metadata || database.getConversationIdForThread(metadata.id)) continue;
    const conversation = database.createConversation({
      title: "Imported transcript",
      cwd: metadata.cwd,
      model: "chatgpt-web/medium",
      effort: "high",
      status: "read_only",
      imported: true,
      createdAt: metadata.createdAt,
      updatedAt: metadata.createdAt,
    });
    database.upsertSessionLink({
      conversationId: conversation.id,
      codexThreadId: metadata.id,
      rolloutPath,
      resumable: false,
      imported: true,
      cliVersion: metadata.cliVersion,
      source: metadata.source,
    });
    messages += importRolloutMessages(database, conversation.id, rolloutPath);
    conversations += 1;
    transcriptOnly += 1;
  }
  return { conversations, messages, resumable, transcriptOnly };
}

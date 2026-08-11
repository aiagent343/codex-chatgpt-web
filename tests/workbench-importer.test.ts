import { afterEach, expect, test } from "bun:test";
import { Database as BunDatabase } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { importCodexHistory } from "../src/workbench/importer";

const paths: string[] = [];
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }); });

test("imports resumable indexed sessions and marks orphan rollouts transcript-only", () => {
  const root = mkdtempSync(join(tmpdir(), "cww-import-"));
  paths.push(root);
  const sessions = join(root, "sessions", "2026", "08", "11");
  mkdirSync(sessions, { recursive: true });
  const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
  const rollout = join(sessions, `rollout-${threadId}.jsonl`);
  writeFileSync(rollout, [
    { timestamp: "2026-08-11T01:00:00.000Z", type: "session_meta", payload: { id: threadId, cwd: process.cwd(), source: "cli", cli_version: "0.146.1" } },
    { timestamp: "2026-08-11T01:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "inspect" } },
    { timestamp: "2026-08-11T01:00:02.000Z", type: "response_item", payload: { type: "function_call", call_id: "call-1", name: "shell_command", arguments: JSON.stringify({ command: "Get-Date" }) } },
    { timestamp: "2026-08-11T01:00:03.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "call-1", output: "Tuesday" } },
    { timestamp: "2026-08-11T01:00:04.000Z", type: "event_msg", payload: { type: "agent_message", message: "done" } },
  ].map(row => JSON.stringify(row)).join("\n"));

  const state = new BunDatabase(join(root, "state_5.sqlite"), { create: true });
  state.exec(`CREATE TABLE threads (
    id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT,
    title TEXT, archived INTEGER, cli_version TEXT, model TEXT, reasoning_effort TEXT
  )`);
  state.query("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    threadId, rollout, 1_786_413_600, 1_786_413_604, "cli", process.cwd(), "Inspect project", 0,
    "0.146.1", "chatgpt-web/medium", "high",
  );
  state.close();

  const orphanId = "019ff0ab-30ef-7220-af3d-2d5c0b09082f";
  const orphan = join(sessions, `rollout-${orphanId}.jsonl`);
  writeFileSync(orphan, [
    { timestamp: "2026-08-11T02:00:00.000Z", type: "session_meta", payload: { id: orphanId, cwd: process.cwd(), source: "cli", cli_version: "0.146.1" } },
    { timestamp: "2026-08-11T02:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "orphan" } },
  ].map(row => JSON.stringify(row)).join("\n"));

  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const result = importCodexHistory(database, root);
  expect(result).toEqual({ conversations: 2, messages: 5, resumable: 1, transcriptOnly: 1 });
  const resumable = database.getConversation(database.getConversationIdForThread(threadId)!);
  const transcript = database.getConversation(database.getConversationIdForThread(orphanId)!);
  expect(resumable?.resumable).toBe(true);
  expect(database.listMessages(resumable!.id).map(message => message.eventType)).toEqual([
    "USER", "TOOL_CALL", "TOOL_OUTPUT", "ASSISTANT",
  ]);
  expect(transcript?.status).toBe("read_only");
  expect(transcript?.resumable).toBe(false);
  expect(importCodexHistory(database, root).conversations).toBe(0);
  database.close();
});

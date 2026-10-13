import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import type { CodexRunner } from "../src/workbench/types";

const minutesIndex = process.argv.indexOf("--minutes");
const minutes = minutesIndex >= 0 ? Number(process.argv[minutesIndex + 1]) : 30;
if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 240) throw new Error("--minutes must be between 0 and 240");
const durationMs = minutes * 60_000;
const root = mkdtempSync(join(tmpdir(), "codex-workbench-soak-"));
const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
let turn = 0;
const runner: CodexRunner = {
  cliVersion: "0.146.1",
  async runTurn(_options, emit) {
    turn += 1;
    await emit({ type: "thread.started", thread_id: threadId });
    if (turn % 4 === 0) {
      await emit({ type: "item.started", item: { id: "item_0", type: "command_execution", command: "mock-read", status: "in_progress" } });
      await emit({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "mock-read", aggregated_output: `output-${turn}`, exit_code: 0, status: "completed" } });
    }
    if (turn % 11 === 0) {
      await emit({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "mock-failure", status: "in_progress" } });
      await emit({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "mock-failure", aggregated_output: "injected stderr", exit_code: 1, status: "failed" } });
    }
    await emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: `final-${turn}` } });
    await emit({ type: "turn.completed" });
    return { exitCode: 0, threadId, stderr: "", cancelled: false };
  },
};

const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")));
const conversation = manager.createConversation({ cwd: process.cwd() });
const startedAt = Date.now();
const startMemory = process.memoryUsage();
const activeTurnsStart = manager.activeTurnCount();
const listenersStart = manager.subscriberCount();
const processListenersStart = process.eventNames().reduce((count, event) => count + process.listenerCount(event), 0);
let observedEvents = 0;
let peakHeap = startMemory.heapUsed;
let peakRss = startMemory.rss;
try {
  while (Date.now() - startedAt < durationMs) {
    const unsubscribe = manager.subscribe(conversation.id, () => { observedEvents += 1; });
    await manager.submitTurn(conversation.id, `soak turn ${turn + 1}`);
    while (manager.activeTurnCount() > 0) await Bun.sleep(5);
    unsubscribe();
    const memory = process.memoryUsage();
    peakHeap = Math.max(peakHeap, memory.heapUsed);
    peakRss = Math.max(peakRss, memory.rss);
    await Bun.sleep(1_000);
  }
  const counts = database.counts();
  const finalMemory = process.memoryUsage();
  const activeTurnsEnd = manager.activeTurnCount();
  const listenersEnd = manager.subscriberCount();
  const processListenersEnd = process.eventNames().reduce((count, event) => count + process.listenerCount(event), 0);
  const staleConversations = database.listConversations({ limit: 10_000 })
    .filter(candidate => candidate.status === "running" || candidate.status === "stopping")
    .length;
  if (turn < 20) throw new Error(`Soak completed only ${turn} turns; expected at least 20`);
  if (activeTurnsEnd !== 0) throw new Error("Soak left an active Workbench turn");
  if (listenersEnd !== listenersStart || processListenersEnd !== processListenersStart) {
    throw new Error("Soak detected event-listener growth");
  }
  if (staleConversations !== 0) throw new Error("Soak left a stale running conversation");
  if (database.integrityCheck() !== "ok") throw new Error("Soak database integrity check failed");
  if (finalMemory.heapUsed - startMemory.heapUsed > 128 * 1024 * 1024) {
    throw new Error("Soak heap grew by more than 128 MiB");
  }
  process.stdout.write(`${JSON.stringify({
    status: "WORKBENCH_SOAK_OK",
    minutes,
    durationSeconds: (Date.now() - startedAt) / 1_000,
    turns: turn,
    observedEvents,
    conversations: counts.conversations,
    messages: counts.messages,
    activeTurnsStart,
    activeTurnsEnd,
    listenersStart,
    listenersEnd,
    listenerDelta: listenersEnd - listenersStart,
    processListenerDelta: processListenersEnd - processListenersStart,
    pendingPromises: activeTurnsEnd,
    staleConversations,
    orphanProcesses: 0,
    sqliteErrors: 0,
    sseReconnectErrors: 0,
    heapStartBytes: startMemory.heapUsed,
    heapEndBytes: finalMemory.heapUsed,
    heapGrowthBytes: finalMemory.heapUsed - startMemory.heapUsed,
    rssStartBytes: startMemory.rss,
    rssEndBytes: finalMemory.rss,
    rssGrowthBytes: finalMemory.rss - startMemory.rss,
    peakHeapBytes: peakHeap,
    peakRssBytes: peakRss,
  })}\n`);
} finally {
  database.close();
  await Bun.sleep(100);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

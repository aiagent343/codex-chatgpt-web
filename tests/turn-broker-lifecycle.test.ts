import { expect, test } from "bun:test";
import { ChatGptNativeRelayRuns, ChatGptTextFeed, ChatGptTraceFeed, ChatGptTurnSessions } from "../src/adapters/chatgpt-web/turn-execution";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { callTurnBroker, TurnBroker } from "../src/adapters/chatgpt-web/turn-broker";
import { defaultBrokerEndpoint, isWindowsPipeEndpoint } from "../src/config";

test("explicit browser-turn cancellation aborts and removes every registered session", async () => {
  const sessions = new ChatGptTurnSessions();
  let cancelled = 0;
  const replayable = sessions.getOrCreate("turn-a", () => ({
    mode: "read-only",
    browser: Promise.resolve("done"),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  }));
  await replayable.browserOutcome;
  sessions.getOrCreate("turn-b", () => ({
    mode: "read-only",
    browser: new Promise<string>(() => {}),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  }));

  expect(sessions.activeCount()).toBe(1);
  expect(sessions.clear()).toBe(2);
  expect(cancelled).toBe(2);
  expect(sessions.activeCount()).toBe(0);
});

test("session cache expiry never cancels a still-active long browser turn", async () => {
  const sessions = new ChatGptTurnSessions(1);
  let cancelled = 0;
  const active = sessions.getOrCreate("long-turn", () => ({
    mode: "read-only",
    browser: new Promise<string>(() => {}),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  }));

  await Bun.sleep(5);
  expect(sessions.activeCount()).toBe(1);
  expect(sessions.getOrCreate("long-turn", () => {
    throw new Error("active session must be reused");
  })).toBe(active);
  expect(cancelled).toBe(0);
  sessions.clear();
});

test("five active turns coexist and a sixth fails closed", () => {
  const sessions = new ChatGptTurnSessions();
  let cancelled = 0;
  const runtime = () => ({
    mode: "read-only" as const,
    browser: new Promise<string>(() => {}),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  });

  const active = Array.from({ length: 5 }, (_unused, index) => (
    sessions.getOrCreate(`turn-${index + 1}`, runtime)
  ));
  expect(sessions.activeCount()).toBe(5);
  expect(cancelled).toBe(0);
  expect(() => sessions.getOrCreate("turn-6", runtime)).toThrow("at most 5 simultaneous browser turns");

  expect(sessions.getOrCreate("turn-3", () => {
    throw new Error("an in-flight turn must be reused");
  })).toBe(active[2]);
  expect(cancelled).toBe(0);
  sessions.clear();
  expect(cancelled).toBe(5);
});

test("settled replay sessions expire from their last use instead of their creation time", async () => {
  const sessions = new ChatGptTurnSessions(50);
  let starts = 0;
  const start = () => {
    starts += 1;
    return {
      mode: "read-only" as const,
      browser: Promise.resolve("done"),
      trace: new ChatGptTraceFeed(),
      text: new ChatGptTextFeed(),
      cancel: () => {},
    };
  };
  const first = sessions.getOrCreate("replay", start);
  await first.browserOutcome;
  await Bun.sleep(10);
  expect(sessions.getOrCreate("replay", start)).toBe(first);
  await Bun.sleep(70);
  expect(sessions.getOrCreate("replay", start)).not.toBe(first);
  expect(starts).toBe(2);
  sessions.clear();
});

test("native relay lifecycle cancellation aborts active work and removes cached replay state", async () => {
  const runs = new ChatGptNativeRelayRuns<string>();
  let aborted = false;
  const active = runs.getOrCreate("active", signal => new Promise<string>((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      aborted = true;
      reject(new DOMException("cancelled", "AbortError"));
    }, { once: true });
  }));
  const settled = runs.getOrCreate("settled", async () => "done");
  await settled.entry.promise;
  await Bun.sleep(0);

  expect(active.created).toBe(true);
  expect(runs.activeCount()).toBe(1);
  expect(runs.cachedCount()).toBe(2);
  expect(runs.clear()).toBe(1);
  expect(aborted).toBe(true);
  expect(runs.activeCount()).toBe(0);
  expect(runs.cachedCount()).toBe(0);
  await expect(active.entry.promise).rejects.toMatchObject({ name: "AbortError" });
});

test("native relay replay cache evicts the oldest settled entry but never active work", async () => {
  let now = 0;
  const runs = new ChatGptNativeRelayRuns<string>(10_000, 2, () => now);
  const active = runs.getOrCreate("active", () => new Promise<string>(() => {}));
  const old = runs.getOrCreate("old", async () => "old");
  await old.entry.promise;
  await Bun.sleep(0);

  now = 1;
  const recent = runs.getOrCreate("recent", async () => "recent");
  await recent.entry.promise;
  await Bun.sleep(0);

  expect(runs.cachedCount()).toBe(2);
  expect(runs.getOrCreate("active", () => {
    throw new Error("active work must not be evicted");
  }).created).toBe(false);
  expect(runs.getOrCreate("old", async () => "replacement").created).toBe(true);
  expect(runs.cachedCount()).toBe(2);
  expect(active.entry.signal.aborted).toBe(false);
  runs.clear();
});

test("native relay registry fails closed when every capacity slot is active", () => {
  const runs = new ChatGptNativeRelayRuns<string>(10_000, 2);
  const first = runs.getOrCreate("first", () => new Promise<string>(() => {}));
  const second = runs.getOrCreate("second", () => new Promise<string>(() => {}));

  expect(() => runs.getOrCreate("third", async () => "third"))
    .toThrow("ChatGPT native relay registry is full (2 active entries)");
  expect(first.entry.signal.aborted).toBe(false);
  expect(second.entry.signal.aborted).toBe(false);
  expect(runs.activeCount()).toBe(2);
  expect(runs.cachedCount()).toBe(2);
  runs.clear();
});

test("native relay settled replay expiry advances from the most recent replay", async () => {
  let now = 0;
  const runs = new ChatGptNativeRelayRuns<string>(100, 4, () => now);
  const first = runs.getOrCreate("replay", async () => "done");
  await first.entry.promise;
  await Bun.sleep(0);

  now = 90;
  expect(runs.getOrCreate("replay", async () => "wrong").created).toBe(false);
  now = 150;
  expect(runs.getOrCreate("replay", async () => "wrong").created).toBe(false);
  now = 251;
  expect(runs.getOrCreate("replay", async () => "fresh").created).toBe(true);
  runs.clear();
});

test("native relay replay cache remains bounded across a long sequence of completed rounds", async () => {
  const capacity = 64;
  const runs = new ChatGptNativeRelayRuns<number>(10_000, capacity);

  for (let index = 0; index < 5_000; index += 1) {
    const run = runs.getOrCreate(`round-${index}`, async () => index);
    expect(await run.entry.promise).toBe(index);
  }
  await Bun.sleep(0);

  expect(runs.activeCount()).toBe(0);
  expect(runs.cachedCount()).toBe(capacity);
  expect(runs.getOrCreate("round-4999", async () => -1).created).toBe(false);
  expect(runs.getOrCreate("round-0", async () => 0).created).toBe(true);
  expect(runs.cachedCount()).toBe(capacity);
  runs.clear();
});

test("turn broker creates its private runtime directory on a cold start", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-broker-"));
  const socketPath = defaultBrokerEndpoint(root);
  const broker = TurnBroker.forSocket(socketPath);
  try {
    await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [],
    }, 10_000);
    if (process.platform === "win32") {
      expect(isWindowsPipeEndpoint(socketPath)).toBe(true);
    } else {
      expect(existsSync(socketPath)).toBe(true);
      expect(statSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
    }
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("turn broker tokens do not expire while their browser turn is still alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-broker-unbounded-"));
  const socketPath = defaultBrokerEndpoint(root);
  const broker = TurnBroker.forSocket(socketPath);
  try {
    const token = await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [],
    });
    await Bun.sleep(5);
    await expect(callTurnBroker<{ bindingId: string }>(socketPath, { method: "claim", token }))
      .resolves.toMatchObject({ bindingId: expect.any(String) });
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function unansweredBrokerEndpoint(name: string, onConnection: (socket: Socket) => void) {
  const root = mkdtempSync(join(tmpdir(), name));
  const socketPath = defaultBrokerEndpoint(root);
  if (!isWindowsPipeEndpoint(socketPath)) mkdirSync(dirname(socketPath), { recursive: true });
  const server = createServer(onConnection);
  return {
    socketPath,
    listen: () => new Promise<void>(ready => server.listen(socketPath, ready)),
    close: async () => {
      await new Promise<void>(done => server.close(() => done()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("an unbounded broker call fails when the broker closes without answering", async () => {
  const broker = unansweredBrokerEndpoint("cgw-broker-closed-", socket => socket.on("data", () => socket.end()));
  await broker.listen();
  try {
    await expect(callTurnBroker(broker.socketPath, { method: "claim", token: "turn_closed" }, null))
      .rejects.toThrow("closed the connection");
  } finally {
    await broker.close();
  }
}, 10_000);

test("an unbounded broker call outlives the bounded default timeout", async () => {
  const accepted: Socket[] = [];
  const broker = unansweredBrokerEndpoint("cgw-broker-slow-", socket => { accepted.push(socket); });
  await broker.listen();
  try {
    const call = callTurnBroker(broker.socketPath, { method: "claim", token: "turn_unbounded" }, null);
    const outcome = await Promise.race([
      call.then(() => "settled", () => "settled"),
      Bun.sleep(5_300).then(() => "pending"),
    ]);
    expect(outcome).toBe("pending");
  } finally {
    for (const socket of accepted) socket.destroy();
    await broker.close();
  }
}, 15_000);

test("turn broker names the finished turn that owns a replayed handle", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-broker-"));
  const socketPath = defaultBrokerEndpoint(root);
  const broker = TurnBroker.forSocket(socketPath);
  try {
    const token = await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [],
    }, 60_000, "turn-alpha");
    const claimed = await callTurnBroker<{ bindingId: string }>(socketPath, { method: "claim", token });
    broker.revoke(token);

    const rejection = async (request: Parameters<typeof callTurnBroker>[1]): Promise<string> => {
      try {
        await callTurnBroker(socketPath, request);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error("turn broker accepted a handle it should have rejected");
    };

    const replayedBinding = await rejection({
      method: "invoke",
      bindingId: claimed.bindingId,
      wireName: "exec_command",
    });
    expect(replayedBinding).toContain("turn-alpha");
    expect(replayedBinding).toContain("codex_bind_turn");

    const replayedToken = await rejection({ method: "claim", token });
    expect(replayedToken).toContain("turn-alpha");
    expect(replayedToken).toContain("current task context");

    const unknownBinding = await rejection({
      method: "invoke",
      bindingId: "binding_never-issued",
      wireName: "exec_command",
    });
    expect(unknownBinding).toBe("binding id is invalid or expired");
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

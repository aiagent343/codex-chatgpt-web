import { describe, expect, test } from "bun:test";
import { createAppServerPrimaryRuntimePort, createExecPrimaryRuntimePort } from "../src/workbench/runtime/codex-runtime-port";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";

const baseTurn: RunTurnOptions = {
  conversationId: "conversation-1",
  prompt: "continue safely",
  cwd: process.cwd(),
  model: "gpt-5.6",
  effort: "high",
};

describe("TP-04 thin CodexRuntimePort", () => {
  test("exposes App Server as the single execution and resume authority", async () => {
    const calls: RunTurnOptions[] = [];
    const appServer: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options) {
        calls.push({ ...options });
        return { exitCode: 0, threadId: options.threadId ?? "app-server-thread", stderr: "", cancelled: false };
      },
    };
    const port = createAppServerPrimaryRuntimePort(appServer);
    expect(port.capabilities()).toEqual({
      executionAuthority: "app_server",
      primaryTransport: "app_server",
      resumeTransport: "app_server",
      appServerMode: "execution_authority",
      allowsDualExecution: false,
    });
    await port.runTurn(baseTurn, () => {}, new AbortController().signal);
    expect(calls).toEqual([baseTurn]);
  });

  test("keeps exec JSON as the sole execution authority and preserves exec resume identity", async () => {
    const calls: RunTurnOptions[] = [];
    const primary: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options, emit) {
        calls.push({ ...options });
        await emit({ type: "thread.started", thread_id: options.threadId ?? "thread-created" });
        await emit({ type: "turn.started" });
        return { exitCode: 0, threadId: options.threadId ?? "thread-created", stderr: "", cancelled: false };
      },
    };
    const observed: CodexJsonEvent[] = [];
    const port = createExecPrimaryRuntimePort({
      execRunner: primary,
      appServerShadow: {
        mode: "read_only_shadow",
        observePrimaryEvent(event) { observed.push(event); },
      },
    });

    expect(port.capabilities()).toEqual({
      executionAuthority: "exec_json",
      primaryTransport: "exec_json",
      resumeTransport: "exec_resume",
      appServerMode: "read_only_shadow",
      allowsDualExecution: false,
    });

    await port.runTurn(baseTurn, () => {}, new AbortController().signal);
    await port.runTurn({ ...baseTurn, threadId: "thread-created" }, () => {}, new AbortController().signal);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.threadId).toBeUndefined();
    expect(calls[1]?.threadId).toBe("thread-created");
    expect(observed.map(event => event.type)).toEqual([
      "thread.started", "turn.started", "thread.started", "turn.started",
    ]);
  });

  test("rejects an App Server shadow object that exposes an execution method", () => {
    const primary: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn() {
        return { exitCode: 0, threadId: null, stderr: "", cancelled: false };
      },
    };

    expect(() => createExecPrimaryRuntimePort({
      execRunner: primary,
      appServerShadow: {
        mode: "read_only_shadow",
        observePrimaryEvent() {},
        runTurn() {},
      },
    } as never)).toThrow(/read-only shadow/i);
  });
});

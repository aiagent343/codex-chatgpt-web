import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditTp14ReadOnlyExecBaseline,
  verifyAppServerShadowCoverageFixture,
} from "../src/workbench/app-server-shadow-fixture";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("App Server exec JSON/shadow coverage fixture", () => {
  test("accepts exactly one settled read-only exec baseline without tools", () => {
    expect(auditTp14ReadOnlyExecBaseline([
      { type: "thread.started", thread_id: "019fee52-5ff3-75a2-be85-44821b9c1c62" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "message-1", type: "agent_message", text: "TP14_EXEC_JSON_BASELINE_OK:62F00BE" } },
      { type: "turn.completed" },
    ], "TP14_EXEC_JSON_BASELINE_OK:62F00BE")).toEqual({
      threadId: "019fee52-5ff3-75a2-be85-44821b9c1c62",
      eventCount: 4,
      threadStarted: 1,
      turnStarted: 1,
      turnCompleted: 1,
      agentMessages: 1,
      warningEvents: 0,
      toolEvents: 0,
      diffEvents: 0,
      planEvents: 0,
      finalText: "TP14_EXEC_JSON_BASELINE_OK:62F00BE",
      settled: true,
      sideEffectsObserved: false,
    });

    expect(auditTp14ReadOnlyExecBaseline([
      { type: "thread.started", thread_id: "019fee52-5ff3-75a2-be85-44821b9c1c62" },
      { type: "item.completed", item: { id: "warning-1", type: "error", message: "Model metadata for `chatgpt-web/medium` not found. Defaulting to fallback metadata; this can degrade performance and cause issues." } },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "message-1", type: "agent_message", text: "TP14_EXEC_JSON_BASELINE_OK:R2" } },
      { type: "turn.completed" },
    ], "TP14_EXEC_JSON_BASELINE_OK:R2")).toMatchObject({ warningEvents: 1, settled: true });

    expect(() => auditTp14ReadOnlyExecBaseline([
      { type: "thread.started", thread_id: "019fee52-5ff3-75a2-be85-44821b9c1c62" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "tool-1", type: "command_execution" } },
      { type: "turn.completed" },
    ], "TP14_EXEC_JSON_BASELINE_OK:62F00BE")).toThrow("side-effect-capable exec event");

    expect(() => auditTp14ReadOnlyExecBaseline([
      { type: "thread.started", thread_id: "019fee52-5ff3-75a2-be85-44821b9c1c62" },
      { type: "item.completed", item: { id: "error-1", type: "error", message: "unexpected" } },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "message-1", type: "agent_message", text: "TP14_EXEC_JSON_BASELINE_OK:R2" } },
      { type: "turn.completed" },
    ], "TP14_EXEC_JSON_BASELINE_OK:R2")).toThrow("unexpected error item");
  });

  test("accepts complete inert thread/turn/item/tool/diff/plan coverage", async () => {
    const paths = await fixturePaths([
      { type: "thread.started", thread_id: "thread-1" },
      { type: "turn.started" },
      { type: "item.started", item: { id: "tool-1", type: "command_execution" } },
      { type: "item.completed", item: { id: "patch-1", type: "file_change" } },
      { type: "item.completed", item: { id: "plan-1", type: "todo_list" } },
      { type: "turn.completed" },
    ], [
      shadow("thread/started"),
      shadow("turn/started"),
      shadow("item/started"),
      shadow("item/commandExecution/outputDelta"),
      shadow("turn/diff/updated"),
      shadow("turn/plan/updated"),
      shadow("item/completed"),
      shadow("turn/completed"),
    ]);

    expect(await verifyAppServerShadowCoverageFixture(paths)).toMatchObject({
      fixture: "TP14_APP_SERVER_EXEC_SHADOW_COVERAGE",
      status: "PASS",
      execEventCount: 6,
      shadowEventCount: 8,
      coverage: {
        exec: { thread: 1, turn: 2, item: 3, tool: 1, diff: 1, plan: 1 },
        shadow: { thread: 1, turn: 2, item: 3, tool: 1, diff: 1, plan: 1 },
        missing: [],
        unexpected: [],
        complete: true,
      },
      sideEffectsAllowed: false,
      mayCompleteMission: false,
    });

    const cli = Bun.spawn([
      process.execPath,
      "run",
      join(import.meta.dir, "..", "scripts", "tp14-app-server-coverage.ts"),
      "--exec-jsonl", paths.execJsonlPath,
      "--shadow-jsonl", paths.shadowJsonlPath,
    ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe", windowsHide: true });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(cli.stdout).text(),
      new Response(cli.stderr).text(),
      cli.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toMatchObject({
      fixture: "TP14_APP_SERVER_EXEC_SHADOW_COVERAGE",
      status: "PASS",
      sideEffectsAllowed: false,
    });
  });

  test("fails closed on incomplete or side-effect-capable shadow evidence", async () => {
    const incomplete = await fixturePaths([
      { type: "thread.started" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "patch-1", type: "file_change" } },
      { type: "item.completed", item: { id: "plan-1", type: "todo_list" } },
    ], [
      shadow("thread/started"),
      shadow("turn/started"),
      shadow("item/completed"),
    ]);
    await expect(verifyAppServerShadowCoverageFixture(incomplete))
      .rejects.toThrow("coverage mismatch: missing=diff,plan");

    const unsafe = await fixturePaths([
      { type: "thread.started" },
    ], [{ ...shadow("thread/started"), mayDriveSideEffects: true }]);
    await expect(verifyAppServerShadowCoverageFixture(unsafe))
      .rejects.toThrow("must be inert");
  });
});

function shadow(method: string) {
  return {
    method,
    shadowOnly: true,
    mayDriveSideEffects: false,
    mayCompleteMission: false,
  } as const;
}

async function fixturePaths(execEvents: unknown[], shadowEvents: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), "zhiluopan-tp14-coverage-"));
  roots.push(root);
  const execJsonlPath = join(root, "exec.jsonl");
  const shadowJsonlPath = join(root, "shadow.jsonl");
  await Promise.all([
    writeFile(execJsonlPath, `${execEvents.map(event => JSON.stringify(event)).join("\n")}\n`),
    writeFile(shadowJsonlPath, `${shadowEvents.map(event => JSON.stringify(event)).join("\n")}\n`),
  ]);
  return { execJsonlPath, shadowJsonlPath };
}

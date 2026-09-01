import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditTp14ReadOnlyExecBaseline,
  auditTp14ThreadReadCoverageBinding,
  auditTp14ThreadReadIdentityBinding,
  auditTp14ToolDiffPlanExec,
  buildTp14ThreadReadShadowEvidence,
  verifyAppServerShadowCoverageFixture,
} from "../src/workbench/app-server-shadow-fixture";
import { compareAppServerShadowCoverage } from "../src/workbench/app-server-shadow";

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

  test("binds the exec baseline to one inert App Server thread/read projection", () => {
    const execEvents = [
      { type: "thread.started", thread_id: "019fee52-5ff3-75a2-be85-44821b9c1c62" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "message-1", type: "agent_message", text: "TP14_EXEC_JSON_BASELINE_OK:R2" } },
      { type: "turn.completed" },
    ];
    const thread = {
      id: "019fee52-5ff3-75a2-be85-44821b9c1c62",
      sessionId: "019fee52-5ff3-75a2-be85-44821b9c1c62",
      cwd: "C:\\fixtures",
      cliVersion: "0.146.1",
      modelProvider: "chatgpt_web_http",
      preview: "TP-14 isolated read-only transport baseline",
      source: "exec",
      status: "idle" as const,
      ephemeral: false,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_001,
      turnCount: 1,
      turns: [{
        id: "turn-1",
        status: "completed" as const,
        itemCount: 2,
        items: [
          { id: "user-1", type: "userMessage", text: null },
          { id: "message-1", type: "agentMessage", text: "TP14_EXEC_JSON_BASELINE_OK:R2" },
        ],
        toolItems: 0,
        diffItems: 0,
        planItems: 0,
      }],
    } as const;

    expect(auditTp14ThreadReadIdentityBinding(
      execEvents,
      thread,
      "TP14_EXEC_JSON_BASELINE_OK:R2",
    )).toMatchObject({
      threadId: "019fee52-5ff3-75a2-be85-44821b9c1c62",
      sessionId: "019fee52-5ff3-75a2-be85-44821b9c1c62",
      source: "exec",
      threadStatus: "idle",
      turnCount: 1,
      completedTurns: 1,
      itemCount: 2,
      agentMessages: 1,
      toolItems: 0,
      diffItems: 0,
      planItems: 0,
      identityBound: true,
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
    expect(buildTp14ThreadReadShadowEvidence(thread)).toEqual([
      expect.objectContaining({ method: "thread/started", observedNotification: false }),
      expect.objectContaining({ method: "turn/started", turnId: "turn-1", observedNotification: false }),
      expect.objectContaining({ method: "item/started", itemId: "user-1", observedNotification: false }),
      expect.objectContaining({ method: "item/completed", itemId: "user-1", observedNotification: false }),
      expect.objectContaining({ method: "item/started", itemId: "message-1", observedNotification: false }),
      expect.objectContaining({ method: "item/completed", itemId: "message-1", observedNotification: false }),
      expect.objectContaining({ method: "turn/completed", turnId: "turn-1", observedNotification: false }),
    ]);

    expect(() => auditTp14ThreadReadIdentityBinding(
      execEvents,
      { ...thread, id: "019fee52-5ff3-75a2-be85-44821b9c1c63" },
      "TP14_EXEC_JSON_BASELINE_OK:R2",
    )).toThrow("thread identity mismatch");
    expect(auditTp14ThreadReadIdentityBinding(
      execEvents,
      { ...thread, status: "notLoaded" },
      "TP14_EXEC_JSON_BASELINE_OK:R2",
    )).toMatchObject({ threadStatus: "notLoaded", identityBound: true });
    expect(() => auditTp14ThreadReadIdentityBinding(
      execEvents,
      { ...thread, turns: [{ ...thread.turns[0]!, toolItems: 1 }] },
      "TP14_EXEC_JSON_BASELINE_OK:R2",
    )).toThrow("side-effect-capable item");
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

  test("derives inert tool, diff, and plan coverage from thread/read items", () => {
    const thread = {
      id: "019fee52-5ff3-75a2-be85-44821b9c1c62",
      sessionId: "019fee52-5ff3-75a2-be85-44821b9c1c62",
      cwd: "C:\\fixtures",
      cliVersion: "0.146.1",
      modelProvider: "chatgpt_web_http",
      preview: "TP-14 isolated tool/diff/plan transport fixture",
      source: "exec",
      status: "notLoaded" as const,
      ephemeral: false,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_001,
      turnCount: 1,
      turns: [{
        id: "turn-coverage",
        status: "completed" as const,
        itemCount: 4,
        items: [
          { id: "plan-1", type: "plan", text: null },
          { id: "command-1", type: "commandExecution", text: null },
          { id: "change-1", type: "fileChange", text: null },
          { id: "message-1", type: "agentMessage", text: "TP14_TOOL_DIFF_PLAN_OK" },
        ],
        toolItems: 1,
        diffItems: 1,
        planItems: 1,
      }],
    } as const;
    const evidence = buildTp14ThreadReadShadowEvidence(thread);
    const execEvents = [
      { type: "thread.started", thread_id: thread.id },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "plan-1", type: "todo_list" } },
      { type: "item.completed", item: { id: "command-1", type: "command_execution", exit_code: 0 } },
      { type: "item.completed", item: { id: "change-1", type: "file_change" } },
      { type: "item.completed", item: { id: "message-1", type: "agent_message", text: "TP14_TOOL_DIFF_PLAN_OK" } },
      { type: "turn.completed" },
    ];

    expect(evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        method: "turn/plan/updated",
        itemId: "plan-1",
        evidenceKind: "thread_read_projection",
        observedNotification: false,
      }),
      expect.objectContaining({
        method: "item/commandExecution/outputDelta",
        itemId: "command-1",
        evidenceKind: "thread_read_projection",
        observedNotification: false,
      }),
      expect.objectContaining({
        method: "turn/diff/updated",
        itemId: "change-1",
        evidenceKind: "thread_read_projection",
        observedNotification: false,
      }),
    ]));
    expect(auditTp14ToolDiffPlanExec(execEvents, "TP14_TOOL_DIFF_PLAN_OK")).toMatchObject({
      threadId: thread.id,
      toolEvents: 1,
      diffEvents: 1,
      planEvents: 1,
      sideEffectScope: "isolated_workspace",
      formalMissionCreated: false,
    });
    expect(auditTp14ThreadReadCoverageBinding(execEvents, thread, "TP14_TOOL_DIFF_PLAN_OK")).toMatchObject({
      threadId: thread.id,
      toolItems: 1,
      diffItems: 1,
      planItems: 1,
      identityBound: true,
      mayDriveSideEffects: false,
    });
    expect(compareAppServerShadowCoverage(execEvents, evidence)).toMatchObject({
      exec: { thread: 1, turn: 2, item: 4, tool: 1, diff: 1, plan: 1 },
      shadow: { tool: 1, diff: 1, plan: 1 },
      missing: [],
      unexpected: [],
      complete: true,
    });
    expect(() => auditTp14ToolDiffPlanExec(
      execEvents.filter(event => event.item?.type !== "todo_list"),
      "TP14_TOOL_DIFF_PLAN_OK",
    )).toThrow("coverage incomplete");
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

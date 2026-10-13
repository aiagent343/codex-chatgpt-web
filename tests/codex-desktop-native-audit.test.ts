import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditTp14CodexDesktopNativeTurn,
  readCodexDesktopRolloutTail,
  type CodexDesktopRolloutRecord,
} from "../src/workbench/codex-desktop-native-audit";

const roots: string[] = [];
const threadId = "019fee52-5ff3-75a2-be85-44821b9c1c62";
const turnId = "01a05f82-1acd-7a90-a14b-802c6c481d8b";
const sourceCommit = "69d7706650a24a98efb9d7fe7052eb7d8ab8e878";

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("TP-14 Codex Desktop native rollout audit", () => {
  test("accepts one settled Desktop turn with tool, plan, and patch evidence", () => {
    const records = fixtureRecords([
      event("2026-09-02T00:25:57.225Z", "event_msg", { type: "task_started", turn_id: turnId }),
      event("2026-09-02T00:26:00.000Z", "response_item", {
        type: "custom_tool_call", name: "exec", status: "completed", call_id: "call-plan",
        input: "const r = await tools.update_plan({plan: []});",
      }),
      event("2026-09-02T00:26:01.000Z", "response_item", {
        type: "custom_tool_call_output", call_id: "call-plan", output: "{}",
      }),
      event("2026-09-02T00:26:02.000Z", "response_item", {
        type: "custom_tool_call", name: "exec", status: "completed", call_id: "call-patch",
        input: "const r = await tools.apply_patch(\"*** Begin Patch\");",
      }),
      event("2026-09-02T00:26:03.000Z", "response_item", {
        type: "custom_tool_call_output", call_id: "call-patch", output: "Done!",
      }),
      event("2026-09-02T00:26:03.500Z", "event_msg", {
        type: "patch_apply_end", status: "completed",
      }),
      event("2026-09-02T00:26:04.000Z", "event_msg", { type: "task_complete", turn_id: turnId }),
    ]);

    expect(auditTp14CodexDesktopNativeTurn(records, {
      threadId, turnId, sourceCommit, notBefore: "2026-09-02T00:25:00.000Z",
    })).toMatchObject({
      fixture: "TP14_CODEX_DESKTOP_NATIVE_PARITY",
      status: "PASS",
      executionSurface: "codex_desktop_native",
      threadId,
      turnId,
      toolCalls: 2,
      toolOutputs: 2,
      planUpdates: 1,
      diffApplications: 1,
      coverage: { thread: true, turn: true, item: true, tool: true, diff: true, plan: true },
      auditorLaunchesExternalCodex: false,
      auditorRequiresSandboxSetup: false,
      auditorRequiresUac: false,
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
  });

  test("fails closed for active, incomplete, or unmatched Desktop turns", () => {
    const active = fixtureRecords([
      event("2026-09-02T00:25:57.225Z", "event_msg", { type: "task_started", turn_id: turnId }),
      event("2026-09-02T00:26:00.000Z", "response_item", {
        type: "custom_tool_call", status: "completed", call_id: "call-plan",
        input: "const r = await tools.update_plan({plan: []});",
      }),
    ]);
    expect(() => auditTp14CodexDesktopNativeTurn(active, { threadId, turnId, sourceCommit }))
      .toThrow("turn is not settled");

    const noDiff = fixtureRecords([
      event("2026-09-02T00:25:57.225Z", "event_msg", { type: "task_started", turn_id: turnId }),
      event("2026-09-02T00:26:00.000Z", "response_item", {
        type: "custom_tool_call", status: "completed", call_id: "call-plan",
        input: "const r = await tools.update_plan({plan: []});",
      }),
      event("2026-09-02T00:26:01.000Z", "response_item", {
        type: "custom_tool_call_output", call_id: "call-plan",
      }),
      event("2026-09-02T00:26:04.000Z", "event_msg", { type: "task_complete", turn_id: turnId }),
    ]);
    expect(() => auditTp14CodexDesktopNativeTurn(noDiff, { threadId, turnId, sourceCommit }))
      .toThrow("no complete parity turn");
  });

  test("reads only a bounded, complete JSONL tail", async () => {
    const root = await mkdtemp(join(tmpdir(), "zhiluopan-desktop-tail-"));
    roots.push(root);
    const pathname = join(root, "rollout.jsonl");
    const lines = [
      event("2026-09-02T00:25:57.225Z", "event_msg", { type: "task_started", turn_id: turnId }),
      event("2026-09-02T00:26:04.000Z", "event_msg", { type: "task_complete", turn_id: turnId }),
    ].map(value => JSON.stringify(value));
    await writeFile(pathname, `${"x".repeat(128)}\n${lines.join("\n")}\n`);
    const tail = await readCodexDesktopRolloutTail(pathname, lines.join("\n").length + 4);
    expect(tail.truncatedPrefix).toBe(true);
    expect(tail.records.map(record => (record.value as { payload: { type: string } }).payload.type))
      .toEqual(["task_started", "task_complete"]);
  });
});

function event(timestamp: string, type: string, payload: Record<string, unknown>) {
  return { timestamp, type, payload };
}

function fixtureRecords(values: unknown[]): CodexDesktopRolloutRecord[] {
  return values.map(value => ({ raw: JSON.stringify(value), value }));
}

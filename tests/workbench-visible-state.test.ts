import { describe, expect, test } from "bun:test";
import { missionActivityAt, missionSnapshotIsNewer, missionVisibleFacts } from "../src/workbench/web/mission-state.js";
import type { BrowserMissionSnapshot } from "../src/workbench/web/mission-state.js";

function mission(overrides: Record<string, unknown> = {}): BrowserMissionSnapshot & Record<string, unknown> {
  return {
    missionId: "mission-visible",
    activity: "ACTIVE",
    status: "RUNNING",
    title: "检查系统",
    request: "查询当前 Windows 主机的内存使用情况",
    currentStep: { id: "step-visible", ordinal: 1, title: "读取内存", status: "RUNNING" },
    currentAttempt: { id: "attempt-visible", attemptNo: 1, component: "codex-work-turn", status: "ACTIVE" },
    codexRuntime: { threadId: "thread-visible", turnId: "turn-visible" },
    latestOperation: {
      id: "operation-visible", toolName: "shell_command", safetyClass: "READ_ONLY",
      status: "DISPATCHED", resultSummary: "Operation DISPATCHED",
    },
    verifier: null,
    verificationRound: 0,
    details: { checkpointSequence: 9, checkpointEvent: "TOOL_DISPATCHED", missionVersion: 4,
      attemptVersion: 3, operationVersion: 2 },
    ...overrides,
  } as BrowserMissionSnapshot & Record<string, unknown>;
}

describe("Workbench durable visible Mission state", () => {
  test("shows the current request, Step/Attempt, tool safety, Operation, checkpoint, and durable results", () => {
    const visible = missionVisibleFacts(mission({
      latestOperation: {
        id: "operation-visible", toolName: "shell_command", safetyClass: "READ_ONLY", status: "COMPLETED",
        resultSummary: "Tool Result 成功 · 退出代码 0 · memory 74.22%",
      },
      verifier: { summary: "Verifier PASS · verified" },
    }));
    expect(visible).toEqual({
      scope: "CURRENT",
      request: "查询当前 Windows 主机的内存使用情况",
      step: "1. 读取内存 · RUNNING",
      attempt: "codex-work-turn #1 · ACTIVE",
      codex: "thread-visible / turn-visible",
      tool: "shell_command · READ_ONLY",
      operation: "COMPLETED",
      approval: "NONE",
      checkpoint: "9 · TOOL_DISPATCHED",
      toolResult: "Tool Result 成功 · 退出代码 0 · memory 74.22%",
      verifier: "Verifier PASS · verified",
    });
  });

  test("keeps every durable Operation boundary visible without inventing completion", () => {
    for (const status of ["PREPARED", "DISPATCHING", "DISPATCHED", "COMPLETED", "FAILED", "UNKNOWN"]) {
      const visible = missionVisibleFacts(mission({ latestOperation: {
        id: "operation-visible", toolName: "apply_patch", safetyClass: "VERIFIABLE_SIDE_EFFECT",
        status, resultSummary: status === "UNKNOWN" ? "Tool Result 未知，禁止自动重派" : `Operation ${status}`,
      } }));
      expect(visible?.operation).toBe(status);
      expect(visible?.tool).toBe("apply_patch · VERIFIABLE_SIDE_EFFECT");
      if (status === "UNKNOWN") expect(visible?.toolResult).toContain("禁止自动重派");
    }
  });

  test("projects pending, delivering, resolved, and unknown Approval states", () => {
    expect(missionVisibleFacts(mission(), [{ status: "REQUESTED", responseState: "NONE" }])?.approval).toBe("PENDING · 1");
    expect(missionVisibleFacts(mission(), [{ status: "DECIDED", responseState: "PENDING" }])?.approval).toBe("DELIVERING · 1");
    expect(missionVisibleFacts(mission(), [{ status: "RESOLVED", responseState: "SENT" }])?.approval).toBe("RESOLVED · 1");
    expect(missionVisibleFacts(mission(), [{ status: "RESOLVED", responseState: "UNKNOWN" }])?.approval).toBe("UNKNOWN · 1");
  });

  test("labels completed, failed, paused, waiting, and verifying state as recent unless live evidence is ACTIVE", () => {
    for (const status of ["COMPLETED", "FAILED", "PAUSED", "WAITING_USER"]) {
      expect(missionVisibleFacts(mission({ status, activity: "STABLE" }))?.scope).toBe("RECENT");
    }
    expect(missionVisibleFacts(mission({ status: "VERIFYING", activity: "ACTIVE" }))?.scope).toBe("CURRENT");
  });

  test("projects an expired durable lease as stale without waiting for a backend or SSE event", () => {
    const now = Date.parse("2026-09-10T03:13:00.000Z");
    const stale = mission({ details: { checkpointSequence: 9, missionVersion: 4, attemptVersion: 3,
      operationVersion: 2, leaseExpiresAt: "2026-09-10T02:53:21.429Z",
      threadLeaseExpiresAt: "2026-09-10T02:53:21.429Z" } });
    expect(missionActivityAt(stale, now)).toBe("STALE");
    expect(missionVisibleFacts(stale, [], now)?.scope).toBe("RECENT");
    expect(missionActivityAt(stale, Date.parse("2026-09-10T02:52:00.000Z"))).toBe("ACTIVE");
  });

  test("refresh and reconnect reject duplicate or out-of-order snapshots", () => {
    const current = mission();
    expect(missionSnapshotIsNewer(structuredClone(current), current)).toBe(false);
    expect(missionSnapshotIsNewer(mission({ details: { ...current.details, checkpointSequence: 8 } }), current)).toBe(false);
    expect(missionSnapshotIsNewer(mission({ details: { ...current.details, checkpointSequence: 10 } }), current)).toBe(true);
  });
});

import { describe, expect, test } from "bun:test";
import { encodeCodexAgentLoopHandoff, parseCodexAgentLoopHandoff }
  from "../src/workbench/mission/agent-loop-handoff";

describe("Codex harness parity contracts", () => {
  test("runtime handoff is strict, whole-message framed, and nonce-trace bound", () => {
    const value = { schemaVersion: 1 as const, kind: "COMPLETED_OPERATION_RECONCILIATION" as const,
      missionId: "mission-a", operationIds: ["operation-a", "operation-a", "operation-b"], traceId: "trace-a" };
    const encoded = encodeCodexAgentLoopHandoff(value);
    expect(parseCodexAgentLoopHandoff(encoded)).toEqual({ ...value, operationIds: ["operation-a", "operation-b"] });
    expect(parseCodexAgentLoopHandoff(`prefix${encoded}`)).toBeNull();
    expect(parseCodexAgentLoopHandoff(`${encoded}suffix`)).toBeNull();
    expect(parseCodexAgentLoopHandoff("<zhiluopan_codex_agent_loop_handoff>{bad}</zhiluopan_codex_agent_loop_handoff>"))
      .toBeNull();
  });

  test("handoff rejects empty or unbounded operation identity sets", () => {
    expect(() => encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
      missionId: "mission", operationIds: [], traceId: "trace" })).toThrow("Invalid Codex agent-loop handoff");
    expect(() => encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
      missionId: "mission", operationIds: Array.from({ length: 65 }, (_, index) => `operation-${index}`), traceId: "trace" }))
      .toThrow("Invalid Codex agent-loop handoff");
  });
});

import { describe, expect, test } from "bun:test";
import { formalJourneyTerminalState } from "../src/workbench/mission/journey-observer";

describe("formal user-journey observer", () => {
  test("recognizes the public FAILED plus durable FAILED_TERMINAL projection immediately", () => {
    expect(formalJourneyTerminalState({ conversation: { status: "error" },
      mission: { status: "FAILED", durableStatus: "FAILED_TERMINAL" }, messages: [] })).toBe("FAILED");
    expect(formalJourneyTerminalState({ conversation: { status: "running" },
      mission: { status: "RUNNING", durableStatus: "FAILED_TERMINAL" }, messages: [] })).toBe("FAILED");
  });

  test("does not call active work terminal and requires final evidence for durable completion", () => {
    expect(formalJourneyTerminalState({ conversation: { status: "running" },
      mission: { status: "RUNNING", durableStatus: "VERIFYING" }, messages: [] })).toBeNull();
    expect(formalJourneyTerminalState({ conversation: { status: "idle" },
      mission: { status: "COMPLETED", durableStatus: "COMPLETED" },
      messages: [{ eventType: "ASSISTANT" }] })).toBe("COMPLETED");
  });
});

import { describe, expect, test } from "bun:test";
import {
  ProgressAwareBrowserTurnSupervisor,
  resolveBrowserTurnTimeoutProfile,
  type MonotonicClock,
} from "../src/adapters/chatgpt-web/stall-supervisor";

class FakeClock implements MonotonicClock {
  mono = 0;
  wall = Date.parse("2026-08-12T00:00:00.000Z");
  now(): number { return this.mono; }
  wallNow(): number { return this.wall; }
  advance(ms: number): void { this.mono += ms; this.wall += ms; }
}

const observation = (overrides: Record<string, unknown> = {}) => ({
  visibleText: "",
  reasoningText: "",
  relayText: "",
  generationState: "GENERATING",
  completionEvidence: "",
  ...overrides,
});

describe("ProgressAwareBrowserTurnSupervisor", () => {
  test("299 seconds of real progress stays ACTIVE and crosses the old 300 second cap", () => {
    const clock = new FakeClock();
    const supervisor = new ProgressAwareBrowserTurnSupervisor({
      idleTimeoutMs: 90_000,
      absoluteSafetyCapMs: 600_000,
      diagnosticObservationMs: 10_000,
    }, clock);
    supervisor.activate();
    let text = "";
    for (let elapsed = 0; elapsed < 360_000; elapsed += 59_000) {
      clock.advance(59_000);
      text += "x";
      supervisor.observe(observation({ visibleText: text }));
      expect(supervisor.evaluate().type).toBe("continue");
      expect(supervisor.currentState()).toBe("ACTIVE");
    }
    expect(supervisor.currentSnapshot().elapsedMs).toBeGreaterThan(300_000);
  });

  test("spinner, running state, and identical DOM-like observations never refresh idle", () => {
    const clock = new FakeClock();
    const transitions: string[] = [];
    const supervisor = new ProgressAwareBrowserTurnSupervisor({
      idleTimeoutMs: 60_000,
      absoluteSafetyCapMs: 900_000,
      diagnosticObservationMs: 15_000,
    }, clock, transition => transitions.push(transition.state));
    supervisor.activate();
    for (let elapsed = 0; elapsed < 600_000; elapsed += 10_000) {
      clock.advance(10_000);
      supervisor.observe(observation());
      const decision = supervisor.evaluate();
      if (decision.type === "confirmed_stall") break;
    }
    expect(transitions).toContain("SUSPECTED_STALL");
    expect(transitions).toContain("CONFIRMED_STALL");
    expect(supervisor.currentSnapshot().progressSequence).toBe(2);
  });

  test("assistant, reasoning, and nonce relay prefix growth independently refresh idle", () => {
    const clock = new FakeClock();
    const supervisor = new ProgressAwareBrowserTurnSupervisor({
      idleTimeoutMs: 100,
      absoluteSafetyCapMs: 1_000,
      diagnosticObservationMs: 20,
    }, clock);
    supervisor.activate();
    clock.advance(90);
    supervisor.observe(observation({ visibleText: "a" }));
    expect(supervisor.currentSnapshot().lastProgressKind).toBe("assistant_text_growth");
    clock.advance(90);
    supervisor.observe(observation({ visibleText: "a", reasoningText: "r" }));
    expect(supervisor.currentSnapshot().lastProgressKind).toBe("reasoning_growth");
    clock.advance(90);
    supervisor.observe(observation({ visibleText: "a", reasoningText: "r", relayText: "<JDCLOUD" }));
    expect(supervisor.currentSnapshot().lastProgressKind).toBe("relay_frame_growth");
    expect(supervisor.evaluate().type).toBe("continue");
  });

  test("a progress signal during diagnostic observation returns SUSPECTED_STALL to ACTIVE", () => {
    const clock = new FakeClock();
    const supervisor = new ProgressAwareBrowserTurnSupervisor({
      idleTimeoutMs: 100,
      absoluteSafetyCapMs: 1_000,
      diagnosticObservationMs: 50,
    }, clock);
    supervisor.activate();
    clock.advance(100);
    expect(supervisor.evaluate().type).toBe("diagnostic_probe");
    clock.advance(25);
    supervisor.observe(observation({ reasoningText: "new semantic reasoning" }));
    expect(supervisor.currentState()).toBe("ACTIVE");
    clock.advance(49);
    expect(supervisor.evaluate().type).toBe("continue");
  });

  test("absolute safety cap terminates even continuous semantic growth", () => {
    const clock = new FakeClock();
    const supervisor = new ProgressAwareBrowserTurnSupervisor({
      idleTimeoutMs: 100,
      absoluteSafetyCapMs: 300,
      diagnosticObservationMs: 20,
    }, clock);
    supervisor.activate();
    let text = "";
    for (let index = 0; index < 3; index += 1) {
      clock.advance(100);
      text += "x";
      supervisor.observe(observation({ visibleText: text }));
    }
    expect(supervisor.evaluate().type).toBe("absolute_safety_cap");
    expect(supervisor.currentState()).toBe("ABANDONED");
  });

  test("explicit and transport failures are classified without waiting for idle", () => {
    const explicit = new ProgressAwareBrowserTurnSupervisor(resolveBrowserTurnTimeoutProfile("high"), new FakeClock());
    explicit.activate();
    explicit.explicitError("Something went wrong");
    expect(explicit.currentState()).toBe("EXPLICIT_ERROR");
    const transport = new ProgressAwareBrowserTurnSupervisor(resolveBrowserTurnTimeoutProfile("high"), new FakeClock());
    transport.activate();
    transport.transportError("browser disconnected");
    expect(transport.currentState()).toBe("TRANSPORT_ERROR");
  });

  test("route profiles keep High and Extra High finite and well above 300 seconds", () => {
    expect(resolveBrowserTurnTimeoutProfile("high").absoluteSafetyCapMs).toBe(1_800_000);
    expect(resolveBrowserTurnTimeoutProfile("xhigh").absoluteSafetyCapMs).toBe(2_700_000);
    expect(resolveBrowserTurnTimeoutProfile("max").absoluteSafetyCapMs).toBe(2_700_000);
  });
});

import { expect, test } from "bun:test";
import {
  countNativeToolOutputs,
  NativeRelayStateMachine,
  type NativeRelayStateEvent,
} from "../src/adapters/chatgpt-web/native-relay-state";

test("pre-tool transient state cycles through a new BrowserTurn without inventing tool completion", () => {
  const events: NativeRelayStateEvent[] = [];
  const state = new NativeRelayStateMachine({
    traceId: "nr_state_pre_tool",
    requestId: "req_state",
    responseId: "resp_state",
    continuation: false,
    completedToolOutputs: 0,
  }, event => events.push(event));
  state.begin("nr_state_pre_tool", 1, 1);
  state.browser("SUBMITTED");
  state.browser("GENERATING");
  state.transient("chatgpt_transient_generation_error");
  state.begin("nr_state_pre_tool-transient-r1", 1, 2);
  state.browser("SUBMITTED");
  state.decision("tool_calls");
  state.dispatched();

  expect(events.map(event => event.state)).toEqual([
    "CREATED",
    "SUBMITTED",
    "GENERATING",
    "TRANSIENT_ERROR",
    "CREATED",
    "SUBMITTED",
    "TOOL_DECISION",
    "TOOL_DISPATCHED",
  ]);
  expect(events.some(event => event.state === "TOOL_COMPLETED")).toBe(false);
});

test("continuation state records completed tool output before retrying only its BrowserTurn", () => {
  const events: NativeRelayStateEvent[] = [];
  const state = new NativeRelayStateMachine({
    traceId: "nr_state_continuation",
    continuation: true,
    completedToolOutputs: 1,
  }, event => events.push(event));
  state.begin("nr_state_continuation", 1, 1);
  state.transient("chatgpt_transient_generation_error");
  state.begin("nr_state_continuation-transient-r1", 1, 2);
  state.decision("final");

  expect(events.map(event => event.state)).toEqual([
    "TOOL_COMPLETED",
    "CONTINUING",
    "CREATED",
    "TRANSIENT_ERROR",
    "CREATED",
    "FINAL",
  ]);
  expect(events.at(-1)).toMatchObject({
    browserTurnId: "nr_state_continuation-transient-r1",
    completedToolOutputs: 1,
    transientAttempt: 2,
  });
});

test("tool output detection is structural and ignores matching prose", () => {
  expect(countNativeToolOutputs({
    input: [
      { type: "message", content: "function_call_output is only prose" },
      { type: "function_call_output", output: "ok" },
      { nested: [{ type: "custom_tool_call_output", output: "also ok" }] },
    ],
  })).toBe(2);
});

test("historical tool output before the current turn user message is not continuation state", () => {
  expect(countNativeToolOutputs({
    input: [
      { type: "message", role: "user", internal_chat_message_metadata_passthrough: { turn_id: "old" } },
      { type: "function_call_output", output: "historical" },
      { type: "message", role: "user", internal_chat_message_metadata_passthrough: { turn_id: "current" } },
    ],
  }, "current")).toBe(0);
  expect(countNativeToolOutputs({
    input: [
      { type: "message", role: "user", internal_chat_message_metadata_passthrough: { turn_id: "current" } },
      { type: "function_call_output", output: "current output" },
    ],
  }, "current")).toBe(1);
});

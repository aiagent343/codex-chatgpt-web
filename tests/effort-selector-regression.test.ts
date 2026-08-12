import { expect, test } from "bun:test";
import {
  selectChatGptEffortSliderIndex,
  type ChatGptEffortSliderKey,
  type ChatGptEffortSliderState,
} from "../src/chatgpt-session";
import {
  chatGptEffortLabelsMatch,
  classifyChatGptComposerControl,
  detectChatGptEffortFromSignals,
} from "../src/adapters/chatgpt-web/model";

test("reasoning-effort control uses exact semantic labels for pre-menu no-op", () => {
  expect(chatGptEffortLabelsMatch("medium", ["Medium"])).toBe(true);
  expect(chatGptEffortLabelsMatch("medium", ["思考强度 中"])).toBe(true);
  expect(chatGptEffortLabelsMatch("low", ["极速"])).toBe(true);
  expect(chatGptEffortLabelsMatch("high", ["高"])).toBe(true);
  expect(chatGptEffortLabelsMatch("high", ["Extra High"])).toBe(false);
  expect(chatGptEffortLabelsMatch("xhigh", ["High"])).toBe(false);
});

test("real 5.3 model-version menu is rejected as an effort control", () => {
  expect(classifyChatGptComposerControl({
    controlSignals: ["5.3", null, null],
    surfaceSignals: ["Latest • 5.3 5.2 5.1 5"],
    optionLabels: ["Latest • 5.3", "5.2", "5.1", "5"],
  })).toBe("model-picker");
  expect(detectChatGptEffortFromSignals(["5.3"])).toBeNull();
});

test("real intelligence picker and legacy radio group retain reasoning identity", () => {
  expect(classifyChatGptComposerControl({
    controlSignals: ["极速"],
    surfaceSignals: ["模型 GPT-5.6 Sol 思考强度 极速"],
    hasReasoningSlider: true,
  })).toBe("reasoning-effort");
  expect(classifyChatGptComposerControl({
    controlSignals: [null],
    optionLabels: ["Instant", "Medium", "High", "Extra High", "Pro"],
  })).toBe("reasoning-effort");
});

test("already-correct slider effort is a no-op", async () => {
  const keys: ChatGptEffortSliderKey[] = [];
  const result = await selectChatGptEffortSliderIndex({
    targetIndex: 1,
    readState: async () => ({ min: 0, max: 2, value: 1 }),
    press: async key => { keys.push(key); },
    pollMs: 1,
  });

  expect(result).toEqual({
    changed: false,
    state: { min: 0, max: 2, value: 1 },
    observedValues: [1],
  });
  expect(keys).toEqual([]);
});

test("zero radio items use the accessible slider and correct a transient overshoot", async () => {
  let state: ChatGptEffortSliderState = { min: 0, max: 2, value: 0 };
  const keys: ChatGptEffortSliderKey[] = [];
  const result = await selectChatGptEffortSliderIndex({
    targetIndex: 1,
    readState: async () => state,
    press: async key => {
      keys.push(key);
      // Real 2026-08-11 DOM evidence showed the first ArrowRight transiently jumping from
      // Instant (item 1) to High (item 3). Re-reading must reverse it instead of waiting 40s.
      state = key === "ArrowRight"
        ? { ...state, value: 2 }
        : { ...state, value: 1 };
    },
    settle: async () => {},
    pollMs: 1,
  });

  expect(keys).toEqual(["ArrowRight", "ArrowLeft"]);
  expect(result).toEqual({
    changed: true,
    state: { min: 0, max: 2, value: 1 },
    observedValues: [0, 2, 1],
  });
});

test("temporarily unhydrated effort slider is retried within a bound", async () => {
  let reads = 0;
  let state: ChatGptEffortSliderState = { min: 0, max: 2, value: 0 };
  const result = await selectChatGptEffortSliderIndex({
    targetIndex: 1,
    readState: async () => {
      reads += 1;
      return reads < 3 ? null : state;
    },
    press: async () => { state = { ...state, value: 1 }; },
    settle: async () => {},
    pollMs: 1,
    timeoutMs: 100,
  });

  expect(reads).toBeGreaterThanOrEqual(4);
  expect(result.state.value).toBe(1);
});

test("non-converging slider reports requested target and observed values", async () => {
  let state: ChatGptEffortSliderState = { min: 0, max: 2, value: 0 };
  await expect(selectChatGptEffortSliderIndex({
    targetIndex: 1,
    readState: async () => state,
    press: async key => {
      state = { ...state, value: key === "ArrowRight" ? 2 : 0 };
    },
    settle: async () => {},
    pollMs: 1,
    timeoutMs: 100,
    maxKeyPresses: 4,
  })).rejects.toThrow(
    "ChatGPT effort slider did not converge to requested index 1 (target=1; observed=0 -> 2 -> 0 -> 2 -> 0; keyPresses=4)",
  );
});

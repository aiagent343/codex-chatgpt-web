import { expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { assertAuthenticatedChatGptPage } from "../src/chatgpt-session";
import { assertAuthenticatedChatGptWebPage } from "../src/adapters/chatgpt-web/browser-worker";
import {
  ChatGptSemanticSelectorSupervisor,
  type ChatGptSemanticSelectorState,
} from "../src/adapters/chatgpt-web/selector-readiness";
import {
  CHATGPT_WEB_FALLBACK_MODEL_ID,
  CHATGPT_WEB_MODEL_ID,
  chatGptEffortLabelsMatch,
  chatGptModelLabelsMatch,
  detectChatGptModelFromSignals,
  detectChatGptEffortFromSignals,
} from "../src/adapters/chatgpt-web/model";

function fakeClockSupervisor(options: {
  timeoutMs?: number;
  stallMs?: number;
  transitions?: ChatGptSemanticSelectorState[];
} = {}) {
  let now = 0;
  return {
    supervisor: new ChatGptSemanticSelectorSupervisor({
      timeoutMs: options.timeoutMs ?? 100,
      stallMs: options.stallMs ?? 40,
      pollMs: 5,
      now: () => now,
      sleep: async milliseconds => { now += milliseconds; },
      onTransition: state => options.transitions?.push(state),
    }),
    now: () => now,
  };
}

test("input-ready page waits for a delayed model selector instead of failing immediately", async () => {
  const { supervisor } = fakeClockSupervisor();
  let reads = 0;
  const control = await supervisor.waitFor("model", async () => {
    reads += 1;
    return {
      ...(reads === 4 ? { value: "model-control" } : {}),
      progressToken: `input-ready:model-hydration-${reads}`,
    };
  }, "WAITING_MODEL_CONTROL");
  expect(control).toBe("model-control");
  expect(reads).toBe(4);
});

test("model-ready page independently waits for a delayed effort selector", async () => {
  const { supervisor } = fakeClockSupervisor();
  expect(await supervisor.waitFor("model", async () => ({ value: "model", progressToken: "model-ready" }), "WAITING_MODEL_CONTROL"))
    .toBe("model");
  let effortReads = 0;
  expect(await supervisor.waitFor("effort", async () => {
    effortReads += 1;
    return {
      ...(effortReads === 3 ? { value: "effort" } : {}),
      progressToken: `effort-hydration-${effortReads}`,
    };
  }, "WAITING_EFFORT_CONTROL")).toBe("effort");
  expect(effortReads).toBe(3);
});

test("model and effort controls may become ready at different times and preserve the submit gate", async () => {
  const transitions: ChatGptSemanticSelectorState[] = [];
  const { supervisor } = fakeClockSupervisor({ transitions });
  let toolOperations = 0;
  let modelReads = 0;
  await supervisor.waitFor("model", async () => ({
    ...(++modelReads === 2 ? { value: true } : {}),
    progressToken: `model-${modelReads}`,
  }), "WAITING_MODEL_CONTROL");
  supervisor.transition("APPLYING_MODEL");
  supervisor.transition("VERIFYING_MODEL");
  let effortReads = 0;
  await supervisor.waitFor("effort", async () => ({
    ...(++effortReads === 4 ? { value: true } : {}),
    progressToken: `effort-${effortReads}`,
  }), "WAITING_EFFORT_CONTROL");
  expect(toolOperations).toBe(0);
  supervisor.transition("APPLYING_EFFORT");
  supervisor.transition("VERIFYING_EFFORT");
  supervisor.transition("READY_TO_SUBMIT");
  toolOperations += 1;
  expect(toolOperations).toBe(1);
  expect(transitions).toEqual([
    "WAITING_MODEL_CONTROL",
    "APPLYING_MODEL",
    "VERIFYING_MODEL",
    "WAITING_EFFORT_CONTROL",
    "APPLYING_EFFORT",
    "VERIFYING_EFFORT",
    "READY_TO_SUBMIT",
  ]);
});

for (const scenario of ["DOM rerender", "conversation switch", "browser reconnect"] as const) {
  test(`${scenario} reacquires semantic controls instead of retaining a stale handle`, async () => {
    const { supervisor } = fakeClockSupervisor();
    const stale = { connected: false, generation: 1 };
    const fresh = { connected: true, generation: 2 };
    let reads = 0;
    const acquired = await supervisor.waitFor("model", async () => {
      reads += 1;
      const current = reads === 1 ? stale : fresh;
      return {
        ...(current.connected ? { value: current } : {}),
        progressToken: `${scenario}:${current.generation}`,
      };
    }, "WAITING_MODEL_CONTROL");
    expect(acquired).toBe(fresh);
    expect(reads).toBe(2);
  });
}

test("temporary selector unavailability is retried within the bounded supervisor", async () => {
  const { supervisor, now } = fakeClockSupervisor();
  let reads = 0;
  const result = await supervisor.waitFor("effort", async () => ({
    ...(++reads === 3 ? { value: "high" } : {}),
    progressToken: reads === 1 ? "composer" : `hydrating-${reads}`,
  }), "WAITING_EFFORT_CONTROL");
  expect(result).toBe("high");
  expect(now()).toBeGreaterThan(0);
});

test("R3 Temporary Chat account refresh is re-probed after a prior ready generation", async () => {
  const { supervisor, now } = fakeClockSupervisor({ timeoutMs: 120, stallMs: 50 });
  const generations = [
    { value: "pre-refresh-control", token: "temporary-chat:ready:control=1" },
    { value: undefined, token: "temporary-chat?refresh_account=true:loading:control=0" },
    { value: undefined, token: "temporary-chat?refresh_account=true:composer:control=0" },
    { value: "post-refresh-control", token: "temporary-chat?refresh_account=true:ready:control=1" },
  ];
  expect(await supervisor.waitFor("model", async () => ({
    value: generations[0]!.value,
    progressToken: generations[0]!.token,
  }), "WAITING_MODEL_CONTROL")).toBe("pre-refresh-control");

  let reads = 1;
  const reacquired = await supervisor.waitFor("model", async () => {
    const generation = generations[Math.min(reads++, generations.length - 1)]!;
    return {
      ...(generation.value ? { value: generation.value } : {}),
      progressToken: generation.token,
    };
  }, "WAITING_MODEL_CONTROL");
  expect(reacquired).toBe("post-refresh-control");
  expect(reads).toBe(4);
  expect(now()).toBeGreaterThan(0);
});

test("permanently unavailable model selector fails with a bounded structured timeout", async () => {
  const { supervisor } = fakeClockSupervisor({ timeoutMs: 100, stallMs: 15 });
  await expect(supervisor.waitFor("model", async () => ({ progressToken: "stable-composer" }), "WAITING_MODEL_CONTROL"))
    .rejects.toMatchObject({
      name: "ChatGptWebAdapterError",
      status: 504,
      code: "chatgpt_model_selector_timeout",
      retryable: true,
    });
});

test("permanently unavailable effort selector fails with its own explicit code", async () => {
  const { supervisor } = fakeClockSupervisor({ timeoutMs: 100, stallMs: 15 });
  await expect(supervisor.waitFor("effort", async () => ({ progressToken: "stable-model" }), "WAITING_EFFORT_CONTROL"))
    .rejects.toMatchObject({ code: "chatgpt_effort_selector_timeout" });
});

test("continuous DOM progress refreshes the stall deadline but cannot exceed the absolute bound", async () => {
  const { supervisor } = fakeClockSupervisor({ timeoutMs: 20, stallMs: 6 });
  let revision = 0;
  await expect(supervisor.waitFor("model", async () => ({
    progressToken: `revision-${revision++}`,
  }), "WAITING_MODEL_CONTROL")).rejects.toThrow("timeoutMs=20");
});

test("GPT-5.6 Sol semantic model readback is exact and never silently changes model", () => {
  expect(chatGptModelLabelsMatch(CHATGPT_WEB_MODEL_ID, ["模型 GPT-5.6 Sol 思考强度 High"])).toBeTrue();
  expect(chatGptModelLabelsMatch(CHATGPT_WEB_MODEL_ID, ["GPT 5.6 Sol"])).toBeTrue();
  expect(chatGptModelLabelsMatch(CHATGPT_WEB_MODEL_ID, ["GPT-5.5 Sol"])).toBeFalse();
  expect(chatGptModelLabelsMatch("gpt-5.5-sol", ["GPT-5.6 Sol"])).toBeFalse();
});

test("GPT-5.5 semantic model readback is exact and distinguishable from GPT-5.6 Sol", () => {
  expect(chatGptModelLabelsMatch(CHATGPT_WEB_FALLBACK_MODEL_ID, ["GPT-5.5"])).toBeTrue();
  expect(chatGptModelLabelsMatch(CHATGPT_WEB_FALLBACK_MODEL_ID, ["GPT-5.6 Sol"])).toBeFalse();
  expect(detectChatGptModelFromSignals(["模型 GPT-5.5"])).toBe(CHATGPT_WEB_FALLBACK_MODEL_ID);
  expect(detectChatGptModelFromSignals(["模型 GPT-5.6 Sol"])).toBe(CHATGPT_WEB_MODEL_ID);
  expect(detectChatGptModelFromSignals(["GPT-5.5", "GPT-5.6 Sol"])).toBeNull();
});

test("High semantic effort readback is exact and never silently downgrades", () => {
  expect(chatGptEffortLabelsMatch("high", ["High"])).toBeTrue();
  expect(detectChatGptEffortFromSignals(["High"])).toBe("high");
  expect(chatGptEffortLabelsMatch("high", ["Medium"])).toBeFalse();
  expect(chatGptEffortLabelsMatch("high", ["Instant"])).toBeFalse();
});

function authenticationPage(options: { accountEntryVisible: boolean; composerVisible: boolean }): Page {
  const locator = (visible: boolean): Locator => ({
    count: async () => 1,
    nth: () => locator(visible),
    isVisible: async () => visible,
  }) as unknown as Locator;
  return {
    locator: (selector: string) => locator(
      selector.includes("login-button") || selector.includes("signup-button")
        ? options.accountEntryVisible
        : options.composerVisible,
    ),
  } as unknown as Page;
}

test("anonymous Temporary Chat composer is rejected before selector readiness", async () => {
  await expect(assertAuthenticatedChatGptPage(authenticationPage({
    accountEntryVisible: true,
    composerVisible: true,
  }))).rejects.toThrow("ChatGPT authentication is required");
});

test("localized account-entry controls are authoritative signed-out evidence", async () => {
  const locator = (visible: boolean): Locator => ({
    count: async () => 1,
    nth: () => locator(visible),
    isVisible: async () => visible,
  }) as unknown as Locator;
  const page = {
    locator: (selector: string) => locator(selector.includes('button:text-is("登录")')),
  } as unknown as Page;

  await expect(assertAuthenticatedChatGptPage(page)).rejects.toThrow(
    "ChatGPT authentication is required",
  );
});

test("anonymous Temporary Chat becomes a non-retryable structured authentication failure", async () => {
  await expect(assertAuthenticatedChatGptWebPage(authenticationPage({
    accountEntryVisible: true,
    composerVisible: true,
  }))).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 401,
    code: "chatgpt_authentication_required",
    retryable: false,
  });
});

test("missing composer without account-entry evidence is not mislabeled as authentication", async () => {
  try {
    await assertAuthenticatedChatGptWebPage(authenticationPage({
      accountEntryVisible: false,
      composerVisible: false,
    }));
    throw new Error("expected readiness failure");
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("no visible composer");
    expect((error as { code?: string }).code).toBeUndefined();
  }
});

test("authenticated composer remains accepted when account-entry controls are absent", async () => {
  await expect(assertAuthenticatedChatGptPage(authenticationPage({
    accountEntryVisible: false,
    composerVisible: true,
  }))).resolves.toBeUndefined();
});

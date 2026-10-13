import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Page } from "playwright-core";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { CHATGPT_BROWSER_NODE_FAILOVER_LIMIT, CHATGPT_BROWSER_SESSION_RECOVERY_LIMIT, CHATGPT_EMPTY_RESPONSE_ERROR, CHATGPT_PROMPT_INSERT_CHUNK_CHARS, ChatGptBrowserTurnReadiness, ChatGptBrowserWorker, ChatGptTurnActivityTracker, ChatGptTurnDomHealthTracker, ChatGptVisibleTraceTracker, MAX_CHATGPT_BROWSER_TABS, assertChatGptWebInputWithinContextWindow, browserDiagnosticCheckpoint, chatGptSubmissionEvidence, classifyChatGptBrowserSessionFailure, isChatGptAdvancedViewToggleSignals, isChatGptBrowserTransportFailureMessage, isRetryableChatGptBrowserNodeAvailabilityError, isRetryableChatGptEmptyResponse, isChatGptTraceControl, redactChatGptUiDiagnostic, resolveBrowserConfig, resolveChatGptToolConfirmation, runChatGptBrowserTurnWithEmptyResponseRetry, runChatGptBrowserTurnWithLosslessTransportFallback, runChatGptBrowserTurnWithNodeFailoverRetry, runChatGptBrowserTurnWithSessionRecovery, selectChatGptBrowserRecoveryStrategy, throwIfChatGptPromptTooLongAlert, throwIfChatGptRateLimitDialog, throwIfChatGptSecurityChallenge, throwIfChatGptSessionFailureAlert, throwIfChatGptTerminalErrorAlert } from "../src/adapters/chatgpt-web/browser-worker";
import { defaultChromeExecutable } from "../src/config";

test("Codex context uses the owned CDP composer transport, never the operating-system clipboard", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain('composer.fill("")');
  expect(workerSource).toContain("this.insertPromptText(page, prompt)");
  expect(workerSource).toContain("this.insertPromptText(page, ` ${prompt}`)");
  expect(workerSource).not.toMatch(/\bclipboard\b|pbcopy|pbpaste/i);
});

test("saved-session readiness waits for delayed model-selector hydration within one bounded attach", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toMatch(
    /verifyManualAuthReadinessExclusive[\s\S]*await assertNoVisibleChatGptAccountEntry\(page\);[\s\S]*await this\.activeComposer\(page, 10_000\);[\s\S]*await assertAuthenticatedChatGptWebPage\(page\)/,
  );
  expect(workerSource).toContain('modelControl.waitFor({ state: "visible", timeout: 10_000 })');
  expect(workerSource).toContain("ChatGPT manual-auth readiness did not expose a reasoning control");
});

test("real turns reject signed-out evidence, wait for composer hydration, then verify the session", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const turnComposerStage = workerSource.slice(
    workerSource.indexOf('this.runStage(turn.traceId, "composer_ready"'),
    workerSource.indexOf('diagnostics.capture(page, "composer-ready")'),
  );
  expect(turnComposerStage).toContain("await assertNoVisibleChatGptAccountEntry(page)");
  expect(turnComposerStage).toContain("await assertAuthenticatedChatGptWebPage(page)");
  expect(turnComposerStage).toContain("await this.activeComposer(page)");
  expect(turnComposerStage.indexOf("assertNoVisibleChatGptAccountEntry(page)")).toBeLessThan(
    turnComposerStage.indexOf("this.activeComposer(page)"),
  );
  expect(turnComposerStage.indexOf("this.activeComposer(page)")).toBeLessThan(
    turnComposerStage.indexOf("assertAuthenticatedChatGptWebPage(page)"),
  );
  expect(workerSource).not.toMatch(/authentication is required\|signed out\|no visible composer/);
});

test("interactive security challenges fail closed while advisory account warnings remain usable", async () => {
  type VisibilityNode = { visible: boolean; containsComposer?: boolean; ownsModernComposer?: boolean };
  const locator = (nodes: VisibilityNode[]) => ({
    count: async () => nodes.length,
    nth: (index: number) => {
      const node = nodes[index] ?? { visible: false };
      return {
        isVisible: async () => node.visible,
        locator: (selector: string) => locator(
          (selector.includes("prompt-textarea") && node.containsComposer)
            || (selector.startsWith(':scope[data-chatgpt-composer]') && node.ownsModernComposer)
            ? [{ visible: true }]
            : [],
        ),
      };
    },
    filter: () => locator(nodes),
  });
  const page = (url: string, text: string, options: {
    composerNodes?: VisibilityNode[];
    challengeSurfaceNodes?: VisibilityNode[];
    challengeFrameNodes?: VisibilityNode[];
  } = {}) => ({
    url: () => url,
    locator: (selector: string) => {
      if (selector === "body") return { innerText: async () => text };
      if (selector === 'aside[role="alert"]') return locator([]);
      const nodes = selector.includes("prompt-textarea")
        ? options.composerNodes ?? [{ visible: true }]
        : selector.startsWith("iframe")
          ? options.challengeFrameNodes ?? []
          : options.challengeSurfaceNodes ?? [];
      return locator(nodes);
    },
  }) as unknown as Page;

  for (const challenged of [
    page("https://challenges.cloudflare.com/turnstile", "Just a moment"),
    page("https://chatgpt.com/?temporary-chat=true", "请验证您是真人后继续", { composerNodes: [] }),
    page("https://chatgpt.com/?temporary-chat=true", "Enter your MFA verification code", {
      challengeSurfaceNodes: [{ visible: true }, { visible: false }],
    }),
    page("https://chatgpt.com/?temporary-chat=true", "Use your security key", {
      challengeSurfaceNodes: [{ visible: true }],
    }),
    page("https://chatgpt.com/?temporary-chat=true", "", {
      challengeFrameNodes: [{ visible: true }, { visible: false }],
    }),
  ]) {
    await expect(throwIfChatGptSecurityChallenge(challenged)).rejects.toMatchObject({
      name: "ChatGptWebAdapterError",
      status: 403,
      code: "chatgpt_security_challenge",
      retryable: false,
    });
  }
  await expect(throwIfChatGptSecurityChallenge(
    page("https://chatgpt.com/?temporary-chat=true", "正常的临时聊天页面"),
  )).resolves.toBeUndefined();
  await expect(throwIfChatGptSecurityChallenge(
    page("https://chatgpt.com/?temporary-chat=true", "用户消息中只是讨论 suspicious activity"),
  )).resolves.toBeUndefined();
  await expect(throwIfChatGptSecurityChallenge(
    page("https://chatgpt.com/?temporary-chat=true", "检测到可疑活动\n其他人似乎正在使用你的 ChatGPT 账户"),
  )).resolves.toBeUndefined();
  await expect(throwIfChatGptSecurityChallenge(
    page("https://chatgpt.com/?temporary-chat=true", "用户消息中讨论 CAPTCHA、MFA、security key 和 verification code", {
      challengeSurfaceNodes: [{ visible: true, containsComposer: true }],
    }),
  )).resolves.toBeUndefined();
  await expect(throwIfChatGptSecurityChallenge(
    page("https://chatgpt.com/?temporary-chat=true", "文件名：手机验证码.png", {
      challengeSurfaceNodes: [{ visible: true, ownsModernComposer: true }],
    }),
  )).resolves.toBeUndefined();
  await expect(throwIfChatGptSecurityChallenge(
    page("https://chatgpt.com/?temporary-chat=true", "文件名：手机验证码.png。Enter verification code", {
      challengeSurfaceNodes: [{ visible: true, ownsModernComposer: true }, { visible: true }],
    }),
  )).rejects.toMatchObject({ code: "chatgpt_security_challenge", retryable: false });

  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const acquired = workerSource.indexOf('diagnostics.capture(page, "browser-page-acquired")');
  const challenge = workerSource.indexOf("await throwIfChatGptSecurityChallenge(page);", acquired);
  const navigation = workerSource.indexOf('page.goto(CHATGPT_TEMPORARY_CHAT_URL', acquired);
  expect(acquired).toBeGreaterThan(-1);
  expect(challenge).toBeGreaterThan(acquired);
  expect(challenge).toBeLessThan(navigation);

  const connector = workerSource.slice(
    workerSource.indexOf("private async verifyConnectorExclusive"),
    workerSource.indexOf("private async verifyManualAuthReadinessExclusive"),
  );
  expect(connector.indexOf("throwIfChatGptSecurityChallenge(page)")).toBeLessThan(connector.indexOf("page.goto("));
  const fallback = workerSource.slice(
    workerSource.indexOf("private async resetTransportSurface"),
    workerSource.indexOf("private async attachTransportPlan"),
  );
  expect(fallback.indexOf("throwIfChatGptSecurityChallenge(page)")).toBeLessThan(fallback.indexOf("page.goto("));
  const sendStage = workerSource.slice(
    workerSource.indexOf('this.runStage(turn.traceId, "send"'),
    workerSource.indexOf("this.waitForSubmissionAccepted", workerSource.indexOf('this.runStage(turn.traceId, "send"')),
  );
  expect(sendStage.indexOf("throwIfChatGptSecurityChallenge(page)")).toBeLessThan(sendStage.indexOf('sendButton.press("Enter")'));
});

test("inline Cloudflare alerts fail closed without treating quoted content as a challenge", async () => {
  type Alert = { text: string; visible?: boolean; owner?: string };
  const page = (alerts: Alert[]) => {
    const locator = (nodes: Alert[]): unknown => ({
      count: async () => nodes.length,
      filter: ({ hasText }: { hasText: RegExp }) => locator(nodes.filter(node => hasText.test(node.text))),
      nth: (index: number) => ({
        isVisible: async () => nodes[index]?.visible !== false,
        evaluate: async (callback: (element: Element) => unknown) => callback({
          closest: (selector: string) => nodes[index]?.owner && selector.split(",").map(s => s.trim()).includes(nodes[index].owner!)
            ? {} : null,
        } as unknown as Element),
        locator: () => locator([]),
      }),
    });
    return {
      url: () => "https://chatgpt.com/?temporary-chat=true",
      locator: (selector: string) => {
        if (selector === "body") return { innerText: async () => alerts.map(node => node.text).join("\n") };
        if (selector === 'aside[role="alert"]') return locator(alerts);
        return locator(selector.includes("prompt-textarea") ? [{ text: "" }] : []);
      },
    } as unknown as Page;
  };
  for (const text of ["cloudflare_challenge 重试", "cloudflare_challenge Retry", "cloudflare_challenge"]) {
    await expect(throwIfChatGptSecurityChallenge(page([{ text }]))).rejects.toMatchObject({
      code: "chatgpt_security_challenge", status: 403, retryable: false,
    });
  }
  for (const alert of [
    { text: "cloudflare_challenge 重试", visible: false },
    { text: "说明 cloudflare_challenge 重试 的含义" },
    { text: "cloudflare_challenge 重试", owner: "[data-message-author-role]" },
    { text: "cloudflare_challenge 重试", owner: '[contenteditable="true"]' },
    { text: "cloudflare_challenge 重试", owner: "[data-chatgpt-composer]" },
  ]) {
    await expect(throwIfChatGptSecurityChallenge(page([alert]))).resolves.toBeUndefined();
  }
  await expect(throwIfChatGptSecurityChallenge(page([
    { text: "cloudflare_challenge 重试", visible: false },
    { text: "cloudflare_challenge 重试" },
  ]))).rejects.toMatchObject({ code: "chatgpt_security_challenge", retryable: false });
  let attempts = 0;
  let retries = 0;
  const onRetry = () => { retries += 1; };
  const turn = { traceId: "inline-challenge-no-replay" };
  await expect(runChatGptBrowserTurnWithEmptyResponseRetry(turn, emptyTurn =>
    runChatGptBrowserTurnWithLosslessTransportFallback(emptyTurn, transportTurn =>
      runChatGptBrowserTurnWithNodeFailoverRetry(transportTurn, nodeTurn =>
        runChatGptBrowserTurnWithSessionRecovery(nodeTurn, async () => {
          attempts += 1;
          await throwIfChatGptSecurityChallenge(page([{ text: "cloudflare_challenge 重试" }]));
          return "unreachable";
        }, onRetry), onRetry), onRetry), onRetry),
  ).rejects.toMatchObject({ code: "chatgpt_security_challenge", retryable: false });
  expect(attempts).toBe(1);
  expect(retries).toBe(0);
});

test("post-submit challenge detection precedes response observation and terminal retries", () => {
  const source = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const loop = source.slice(source.indexOf("const domHealthTracker = new ChatGptTurnDomHealthTracker();"));
  const guard = loop.indexOf("await throwIfChatGptSecurityChallenge(page);");
  expect(guard).toBeGreaterThan(-1);
  expect(guard).toBeLessThan(loop.indexOf("await throwIfChatGptTerminalErrorAlert(responseTurn)"));
  expect(guard).toBeLessThan(loop.indexOf("await this.responseDomSnapshot(responseTurn)"));
});

test("completed prompts activate the scoped semantic send control", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain('.getByTestId("send-button")');
  expect(workerSource).toContain('await sendButton.press("Enter")');
  expect(workerSource).not.toContain('getByTestId("send-button").dispatchEvent("click")');
});

test("browser turns run concurrently up to the five-tab limit", async () => {
  expect(MAX_CHATGPT_BROWSER_TABS).toBe(5);
  const releases = new Map<string, () => void>();
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: { browserHost: "managed-chrome" },
    activeRuns: new Map(),
    runExclusive: (turn: { traceId: string }) => new Promise<string>(resolve => {
      releases.set(turn.traceId, () => resolve(turn.traceId));
    }),
  }) as ChatGptBrowserWorker;
  const browserTurn = (traceId: string) => ({
    traceId,
    modelId: "chatgpt-web/high",
    capabilities: { localToolsEnabled: false, proAvailable: true },
    prepare: async () => ({ text: traceId, images: [], release() {} }),
    onTextDelta() {},
  });

  const active = Array.from({ length: 5 }, (_unused, index) => worker.run(browserTurn(`trace_${index + 1}`)));
  await Promise.resolve();
  expect(releases.size).toBe(5);
  await expect(worker.run(browserTurn("trace_6"))).rejects.toThrow("at most 5 simultaneous browser turns");

  releases.get("trace_1")?.();
  await active[0];
  const sixth = worker.run(browserTurn("trace_6"));
  await Promise.resolve();
  expect(releases.has("trace_6")).toBeTrue();
  for (const traceId of ["trace_2", "trace_3", "trace_4", "trace_5", "trace_6"]) {
    releases.get(traceId)?.();
  }
  await Promise.all([...active.slice(1), sixth]);
});

test("browser turns have no absolute deadline unless one is explicitly configured", () => {
  const provider = { adapter: "chatgpt-web" as const, baseUrl: "browser://chatgpt" };
  expect(resolveBrowserConfig(provider).turnTimeoutMs).toBeUndefined();
  expect(resolveBrowserConfig({
    ...provider,
    chatgptWeb: { turnTimeoutMs: 123_000 },
  }).turnTimeoutMs).toBe(123_000);
  expect(() => resolveBrowserConfig({
    ...provider,
    chatgptWeb: { turnTimeoutMs: 0 },
  })).toThrow("turnTimeoutMs must be a positive finite number");
});

test("managed Chrome defaults follow the host platform", () => {
  expect(defaultChromeExecutable("darwin")).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  expect(defaultChromeExecutable("linux")).toBe("/usr/bin/google-chrome");
  expect(defaultChromeExecutable("win32", "D:\\Program Files")).toBe(
    "D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  );
  const provider = { adapter: "chatgpt-web" as const, baseUrl: "browser://chatgpt" };
  expect(resolveBrowserConfig(provider).chromeExecutablePath).toBe(defaultChromeExecutable());
});

test("browser stage timeout aborts late page acquisition", async () => {
  let acquisitionAborted = false;
  const runStage = (ChatGptBrowserWorker.prototype as unknown as {
    runStage<T>(
      traceId: string,
      stage: string,
      timeoutMs: number,
      action: (signal: AbortSignal) => Promise<T>,
    ): Promise<T>;
  }).runStage;

  const result = runStage.call(
    {},
    "trace_timeout",
    "browser_page",
    10,
    async (signal) => await new Promise<string>((resolve) => {
      signal.addEventListener("abort", () => {
        acquisitionAborted = true;
        resolve("late page");
      }, { once: true });
    }),
  );

  await expect(result).rejects.toThrow("ChatGPT browser stage timed out: browser_page");
  expect(acquisitionAborted).toBeTrue();
});

test("closing the launcher page is an immediate terminal turn error", async () => {
  const responseDomSnapshot = (ChatGptBrowserWorker.prototype as unknown as {
    responseDomSnapshot(responseTurn: unknown): Promise<unknown>;
  }).responseDomSnapshot;
  const responseTurn = {
    evaluate: async () => { throw new Error("Target page has been closed"); },
    page: () => ({ isClosed: () => true }),
  };

  await expect(responseDomSnapshot.call({}, responseTurn)).rejects.toThrow(
    "ChatGPT browser tab was closed; the Codex turn was terminated",
  );
});

test("connector verification and real tool turns share one Playwright selector", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource.match(/this\.selectConnector\(page(?:, captureDiagnostic)?\)/g)?.length).toBe(2);
  expect(workerSource).toContain('composer.pressSequentially("@c", { delay: 25 })');
  expect(workerSource).toContain('page.locator(\'.__menu-item[tabindex="0"]\')');
  expect(workerSource).toContain('appResult.dispatchEvent("click")');
  expect(workerSource).not.toContain('composer.press("Enter")');
  expect(workerSource).toContain("this.selectedConnectorControl(selectedComposer)");
  expect(workerSource).toContain("'[data-id^=\"plugin:\"][data-keyword]'");
  expect(workerSource).toContain("const selectedComposer = await this.activeComposer(page)");
});

test("active composer resolution waits for exactly one visible editor", async () => {
  const composer = { id: "active" };
  const counts = [2, 1];
  const visibleComposers = {
    count: async () => counts.shift() ?? 1,
    first: () => composer,
  };
  const page = {
    locator: () => ({
      filter: (options: { visible: boolean }) => {
        expect(options).toEqual({ visible: true });
        return visibleComposers;
      },
    }),
  };
  const activeComposer = (ChatGptBrowserWorker.prototype as unknown as {
    activeComposer(page: unknown, timeoutMs?: number): Promise<unknown>;
  }).activeComposer;

  expect(await activeComposer.call({}, page, 500)).toBe(composer);
});

test("large read-only context is inserted in bounded edits before exact verification", async () => {
  const prompt = `Act as the model backend for the Codex task encoded below.\n${"x".repeat(819_343)}`;
  const calls: Array<[string, string?]> = [];
  let asserted = "";
  const composer = {
    fill: async (value: string) => { calls.push(["fill", value]); },
    focus: async () => { calls.push(["focus"]); },
  };
  const page = {
    keyboard: {
      insertText: async (value: string) => { calls.push(["insertText", value]); },
    },
  };
  const attachPrompt = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt(page: unknown, prompt: string, localTools: boolean): Promise<void>;
  }).attachPrompt;
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await attachPrompt.call({
    activeComposer: async () => composer,
    insertPromptText,
    assertPromptAttached: async (_page: unknown, value: string) => { asserted = value; },
  }, page, prompt, false);

  const inserted = calls.filter(call => call[0] === "insertText").map(call => call[1] ?? "");
  expect(calls.slice(0, 2)).toEqual([["fill", ""], ["focus"]]);
  expect(inserted.every(chunk => chunk.length <= CHATGPT_PROMPT_INSERT_CHUNK_CHARS)).toBeTrue();
  expect(inserted.length).toBe(5);
  expect(inserted.join("")).toBe(prompt);
  expect(asserted).toBe(prompt);
});

test("connector selection re-resolves the active composer after ChatGPT replaces it", async () => {
  const calls: Array<[string, string?]> = [];
  let connectorSelected = false;
  const appResult = {
    waitFor: async () => { calls.push(["waitForResult"]); },
    count: async () => 1,
    dispatchEvent: async (event: string) => {
      expect(event).toBe("click");
      connectorSelected = true;
      calls.push(["dispatchResult", event]);
    },
  };
  const selectedConnector = {
    waitFor: async () => {
      expect(connectorSelected).toBeTrue();
      calls.push(["waitForSelectedConnector"]);
    },
    count: async () => 1,
  };
  const selectedComposer = {
    locator: (selector: string) => {
      expect(selector).toBe('[data-id^="plugin:"][data-keyword]');
      return {
        filter: (options: { hasText: string; visible: boolean }) => {
          expect(options).toEqual({ hasText: "Codex Native", visible: true });
          return selectedConnector;
        },
      };
    },
  };
  const initialComposer = {
    fill: async (value: string) => { calls.push(["fill", value]); },
    focus: async () => { calls.push(["focus"]); },
    pressSequentially: async (value: string, options: { delay: number }) => {
      expect(options).toEqual({ delay: 25 });
      calls.push(["pressSequentially", value]);
    },
  };
  const page = {
    getByText: (text: string, options: { exact: boolean }) => {
      expect(text).toBe("Codex Native");
      expect(options).toEqual({ exact: true });
      return { exactConnectorLabel: true };
    },
    locator: (selector: string) => {
      if (selector.includes("__menu-item")) {
        return {
          filter: (options: { has: unknown }) => {
            expect(options).toEqual({ has: { exactConnectorLabel: true } });
            return appResult;
          },
        };
      }
      throw new Error(`Unexpected locator: ${selector}`);
    },
  };
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;

  let activeComposerCalls = 0;
  const resolved = await selectConnector.call({
    config: { appName: "Codex Native" },
    connectorIsSelected: async () => connectorSelected,
    selectedConnectorControl: () => selectedConnector,
    activeComposer: async () => {
      activeComposerCalls += 1;
      return connectorSelected ? selectedComposer : initialComposer;
    },
  }, page);

  expect(resolved).toBe(selectedComposer);
  expect(activeComposerCalls).toBe(3);
  expect(calls).toEqual([
    ["fill", ""],
    ["fill", ""],
    ["focus"],
    ["pressSequentially", "@c"],
    ["waitForResult"],
    ["dispatchResult", "click"],
    ["waitForSelectedConnector"],
  ]);
});

test("connector selection retriggers the complete mention after a fresh-page hydration miss", async () => {
  const calls: string[] = [];
  let menuAttempt = 0;
  let selected = false;
  const timeout = new Error("menu not hydrated");
  timeout.name = "TimeoutError";
  const selectedConnector = {
    waitFor: async () => {
      expect(selected).toBeTrue();
      calls.push("selected");
    },
    count: async () => 1,
  };
  const appResult = {
    waitFor: async () => {
      menuAttempt += 1;
      calls.push(`menu:${menuAttempt}`);
      if (menuAttempt === 1) throw timeout;
    },
    count: async () => 1,
    dispatchEvent: async () => {
      selected = true;
      calls.push("activate");
    },
  };
  const selectedComposer = {
    locator: () => ({ filter: () => selectedConnector }),
  };
  const initialComposer = {
    fill: async () => { calls.push("clear"); },
    focus: async () => { calls.push("focus"); },
    pressSequentially: async (value: string) => {
      expect(value).toBe("@c");
      calls.push("type");
    },
  };
  const page = {
    getByText: () => ({ exactConnectorLabel: true }),
    locator: (selector: string) => selector.includes("__menu-item")
      ? { filter: () => appResult }
      : (() => { throw new Error(`Unexpected locator: ${selector}`); })(),
  };
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;

  let activeComposerCalls = 0;
  await selectConnector.call({
    config: { appName: "Codex Native" },
    connectorIsSelected: async () => selected,
    selectedConnectorControl: () => selectedConnector,
    activeComposer: async () => {
      activeComposerCalls += 1;
      return selected ? selectedComposer : initialComposer;
    },
  }, page);

  expect(calls).toEqual([
    "clear",
    "clear", "focus", "type", "menu:1",
    "clear", "focus", "type", "menu:2",
    "activate", "selected",
  ]);
});

test("tool-capable prompts use the shared Playwright connector selection before inserting context", async () => {
  const calls: Array<[string, string?]> = [];
  let selected = false;
  const selectedConnector = {
    waitFor: async () => {
      expect(selected).toBeTrue();
      calls.push(["selectedConnector"]);
    },
    count: async () => 1,
  };
  const appResult = {
    waitFor: async () => { calls.push(["connectorMenu"]); },
    count: async () => 1,
    dispatchEvent: async () => {
      selected = true;
      calls.push(["selectConnector"]);
    },
  };
  const selectedComposer = {
    focus: async () => { calls.push(["selectedFocus"]); },
    locator: () => ({ filter: () => selectedConnector }),
  };
  const initialComposer = {
    fill: async (value: string) => { calls.push(["fill", value]); },
    focus: async () => { calls.push(["focus"]); },
    pressSequentially: async (value: string) => { calls.push(["type", value]); },
  };
  const page = {
    getByText: () => ({ exactConnectorLabel: true }),
    locator: (selector: string) => selector.includes("__menu-item")
      ? { filter: () => appResult }
      : (() => { throw new Error(`Unexpected locator: ${selector}`); })(),
    keyboard: {
      insertText: async (value: string) => { calls.push(["insertText", value]); },
      press: async (value: string) => { calls.push(["press", value]); },
    },
  };
  const attachPrompt = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt(page: unknown, prompt: string, localTools: boolean): Promise<void>;
  }).attachPrompt;
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  let activeComposerCalls = 0;
  await attachPrompt.call({
    config: { appName: "Codex Native" },
    selectConnector,
    insertPromptText,
    connectorIsSelected: async () => selected,
    selectedConnectorControl: () => selectedConnector,
    activeComposer: async () => {
      activeComposerCalls += 1;
      return selected ? selectedComposer : initialComposer;
    },
    assertPromptAttached: async () => { calls.push(["assertPrompt"]); },
  }, page, "context", true);

  expect(calls).toEqual([
    ["fill", ""],
    ["fill", ""],
    ["focus"],
    ["type", "@c"],
    ["connectorMenu"],
    ["selectConnector"],
    ["selectedConnector"],
    ["selectedFocus"],
    ["press", "End"],
    ["insertText", " context"],
    ["assertPrompt"],
  ]);
});

test("image attachment readiness uses exact file tiles and not localized remove-button text", async () => {
  const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const calls: Array<[string, string?]> = [];
  const send = {
    isEnabled: async () => {
      calls.push(["sendEnabled"]);
      return true;
    },
  };
  const composerForm = {
    getByRole: (role: string, options: { name: string; exact: boolean }) => {
      expect(role).toBe("group");
      expect(options).toEqual({ name: "codex-input-image-1.png", exact: true });
      return {
        waitFor: async (state: { state: string; timeout: number }) => {
          expect(state).toEqual({ state: "visible", timeout: 60_000 });
          calls.push(["fileTile", options.name]);
        },
      };
    },
    locator: (selector: string) => {
      expect(selector).toContain('data-testid="send-button"');
      return { filter: (options: { visible: boolean }) => {
        expect(options).toEqual({ visible: true });
        return send;
      } };
    },
  };
  const composer = {
    locator: (selector: string) => {
      expect(selector).toBe("xpath=ancestor::form[1]");
      return composerForm;
    },
  };
  const input = {
    count: async () => 1,
    waitFor: async (state: { state: string; timeout: number }) => {
      expect(state).toEqual({ state: "attached", timeout: 20_000 });
      calls.push(["inputReady"]);
    },
    setInputFiles: async (files: Array<{ name: string }>) => {
      calls.push(["setFiles", files.map(file => file.name).join(",")]);
    },
  };
  const page = {
    locator: (selector: string) => {
      if (selector === 'input[data-testid="upload-photos-input"]') return input;
      if (selector === '[role="alert"]') {
        return { allInnerTexts: async () => [] };
      }
      return { last: () => composer };
    },
  };
  const attachFiles = (ChatGptBrowserWorker.prototype as unknown as {
    attachFiles(page: unknown, prompt: unknown): Promise<void>;
  }).attachFiles;

  await attachFiles.call({ activeComposer: async () => composer }, page, {
    images: [{ ref: "codex-input-image-1", imageUrl }],
  });

  expect(calls).toEqual([
    ["inputReady"],
    ["setFiles", "codex-input-image-1.png"],
    ["fileTile", "codex-input-image-1.png"],
    ["sendEnabled"],
  ]);
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).not.toContain('aria-label^="Remove file "');
});

test("effort selection verifies semantic identity and adaptively confirms slider state", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const sessionSource = readFileSync(new URL("../src/chatgpt-session.ts", import.meta.url), "utf8");
  const modelSource = readFileSync(new URL("../src/adapters/chatgpt-web/model.ts", import.meta.url), "utf8");
  expect(workerSource).toContain("mode.uiEffortIndex");
  expect(workerSource).toContain("chatGptEffortLabelsMatch");
  expect(workerSource).toContain("classifyChatGptComposerControl");
  expect(workerSource).toContain("chatgpt_effort_control_is_model_picker");
  expect(workerSource).toContain("reasoning_effort_verification_failed");
  expect(workerSource).toContain("reasoning effort verified requested=");
  expect(workerSource).toContain("selectChatGptEffortSliderIndex");
  expect(workerSource).toContain('getAttribute("aria-label")');
  expect(workerSource).toContain('getAttribute("data-value")');
  expect(workerSource).toContain("CHATGPT_EFFORT_MENU_SELECTOR");
  expect(workerSource).toContain("CHATGPT_EFFORT_ITEM_SELECTOR");
  expect(workerSource).toContain("ChatGptSemanticSelectorSupervisor");
  expect(workerSource).toContain('"WAITING_MODEL_CONTROL"');
  expect(workerSource).toContain('"VERIFYING_MODEL"');
  expect(workerSource).toContain('"WAITING_EFFORT_CONTROL"');
  expect(workerSource).toContain('"READY_TO_SUBMIT"');
  expect(workerSource).toContain("chatGptModelLabelsMatch");
  expect(sessionSource).toContain('[role="menu"]:has([role="menuitemradio"])');
  expect(sessionSource).toContain('[role="group"]:has([role="menuitemradio"])');
  expect(sessionSource).toContain('[role="menuitemradio"]');
  expect(sessionSource).toContain('[role="radiogroup"]:has([role="radio"])');
  expect(sessionSource).toContain('[role="menuitemradio"], [role="radio"]');
  expect(sessionSource).not.toContain(":popover-open");
  expect(sessionSource).not.toContain("data-radix-collection-item");
  expect(workerSource).toContain('getAttribute("aria-checked")');
  expect(workerSource).toContain('getAttribute("aria-expanded")');
  expect(workerSource).toContain("await effortSlider.focus()");
  expect(sessionSource).toContain("observedValues");
  expect(sessionSource).toContain('before.value < target ? "ArrowRight" : "ArrowLeft"');
  expect(modelSource).toContain('medium: ["medium", "中"]');
  expect(workerSource).not.toContain("item count:");
  expect(workerSource).not.toContain("current +=");
  expect(workerSource).not.toContain("ancestor::*[@role=\"menuitem\"]");
  expect(workerSource).not.toMatch(/getByRole\("button", \{\s*name: "(?:Instant|Medium|High|Extra High|Pro)"/);
});

test("frozen T0 binary thinking surface is verified before any Browser submission", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const selectionStart = workerSource.indexOf("private async selectModelAndEffort");
  const selectionEnd = workerSource.indexOf("private async activeComposer", selectionStart);
  const selectionSource = workerSource.slice(selectionStart, selectionEnd);
  const binaryBranch = selectionSource.indexOf('currentEffortVariant === "binary-thinking"');
  const binaryActivation = selectionSource.indexOf("await currentEffort.click()", binaryBranch);
  const binaryVerification = selectionSource.indexOf('}, "VERIFYING_EFFORT")', binaryActivation);
  const ready = selectionSource.indexOf('selectorSupervisor.transition("READY_TO_SUBMIT")', binaryVerification);
  const legacyMenu = selectionSource.indexOf('const legacyIntelligenceMenu = page.getByTestId("composer-intelligence-picker-content")');
  const physicalSubmit = workerSource.indexOf("waitForSubmissionAccepted", selectionEnd);

  expect(binaryBranch).toBeGreaterThan(-1);
  expect(selectionSource).toContain("chatGptBinaryThinkingToggleSupportsMode(mode)");
  expect(selectionSource).toContain("CHATGPT_REASONING_CONTROL_SELECTOR");
  expect(selectionSource).toContain("chatgpt_binary_thinking_model_ambiguous");
  expect(selectionSource).toContain("chatgpt_binary_thinking_control_ambiguous");
  expect(selectionSource).toContain("activationCount = 1");
  expect(binaryActivation).toBeGreaterThan(binaryBranch);
  expect(binaryVerification).toBeGreaterThan(binaryActivation);
  expect(ready).toBeGreaterThan(binaryVerification);
  expect(legacyMenu).toBeGreaterThan(ready);
  expect(physicalSubmit).toBeGreaterThan(selectionEnd);
  expect(selectionSource.slice(binaryActivation, binaryVerification).match(/currentEffort\.click\(\)/g)?.length).toBe(1);
});

test("R3 account-refresh hydration reacquires the effort control after diagnostic capture", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const locate = workerSource.indexOf("const locateCandidateControls = async () =>");
  const initialReadiness = workerSource.indexOf(
    'await selectorSupervisor.waitFor("model", locateCandidateControls, "WAITING_MODEL_CONTROL")',
    locate,
  );
  const diagnostic = workerSource.indexOf('captureDiagnostic?.("effort-control-ready")', initialReadiness);
  const reacquire = workerSource.indexOf("const candidateControls = await selectorSupervisor.waitFor(", diagnostic);
  const classify = workerSource.indexOf("for (let index = 0; index < await candidateControls.count(); index += 1)", reacquire);

  expect(locate).toBeGreaterThan(-1);
  expect(initialReadiness).toBeGreaterThan(locate);
  expect(diagnostic).toBeGreaterThan(initialReadiness);
  expect(reacquire).toBeGreaterThan(diagnostic);
  expect(classify).toBeGreaterThan(reacquire);
  expect(workerSource.slice(diagnostic, classify)).toContain("refresh_account=true");
  expect(workerSource.slice(diagnostic, classify)).toContain('"WAITING_MODEL_CONTROL"');
});

test("advanced model view follows the current semantic sibling menu item without fixed DOM nesting", () => {
  expect(isChatGptAdvancedViewToggleSignals(["高级", "显示高级选项"])).toBeTrue();
  expect(isChatGptAdvancedViewToggleSignals(["Advanced", "Show advanced options"])).toBeTrue();
  expect(isChatGptAdvancedViewToggleSignals(["中", "Select model"])).toBeTrue();
  expect(isChatGptAdvancedViewToggleSignals(["高", "选择模型"])).toBeTrue();
  expect(isChatGptAdvancedViewToggleSignals(["GPT-5.6 Sol", null])).toBeFalse();
  expect(isChatGptAdvancedViewToggleSignals(["推理强度 高", null])).toBeFalse();

  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain("isChatGptAdvancedViewToggleSignals(signals)");
  expect(workerSource).toContain("toggleCandidates = intelligenceMenu");
  expect(workerSource).not.toContain("simple.locator('[role=\"menuitem\"][aria-expanded]')");
});

test("advanced model view accepts exact semantic direct radio choices without requiring a submenu", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");

  expect(workerSource).toContain("const directModelChoices = intelligenceMenu.locator");
  expect(workerSource).toContain("detectChatGptModelFromSignals(signals)");
  expect(workerSource).toContain("recognizedDirectChoices.length > 0 && matchingDirectChoices.length === 0");
  expect(workerSource).toContain('directChoice.getAttribute("aria-checked")');
  expect(workerSource).toContain('directChoice.getAttribute("data-state")');
  expect(workerSource).toContain("matchingDirectChoices.length === 0 && (!modelEntry || !currentBackendModel)");
});

test("effort selection handles the known ChatGPT rate-limit dialog before trusted pointer activation", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const selectionStart = workerSource.indexOf("private async selectModelAndEffort");
  const selectionEnd = workerSource.indexOf("private async activeComposer", selectionStart);
  const selectionSource = workerSource.slice(selectionStart, selectionEnd);
  const guard = selectionSource.indexOf("throwIfChatGptRateLimitDialog(page)");
  const activation = selectionSource.indexOf("currentEffort.click()");

  expect(workerSource).toContain("Too many requests");
  expect(workerSource).toContain("making requests too quickly");
  expect(guard).toBeGreaterThan(-1);
  expect(activation).toBeGreaterThan(guard);
  expect(selectionSource).not.toContain('currentEffort.press("Enter")');
  expect(selectionSource).toContain("effortChoice.click()");
  expect(selectionSource).not.toContain('effortChoice.press("Enter")');
  expect(selectionSource).not.toContain("is unavailable");
});

function dialogPage(text: string): { page: Page; pressed: string[] } {
  let matches = true;
  const pressed: string[] = [];
  const button = {
    last: () => button,
    isVisible: async () => matches,
    press: async (key: string) => { pressed.push(key); },
  };
  const dialog = {
    filter: ({ hasText }: { hasText: string | RegExp }) => {
      matches &&= typeof hasText === "string" ? text.includes(hasText) : hasText.test(text);
      return dialog;
    },
    last: () => dialog,
    isVisible: async () => matches,
    getByRole: () => button,
  };
  return {
    page: {
      locator: () => dialog,
      getByText: (hasText: string | RegExp) => dialog.filter({ hasText }),
    } as unknown as Page,
    pressed,
  };
}

test("the known ChatGPT rate-limit dialog is acknowledged and returns a structured 429", async () => {
  const fixture = dialogPage("Too many requests. You're making requests too quickly.");

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: true,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("unrelated ChatGPT dialogs are left untouched", async () => {
  const fixture = dialogPage("Confirm another action");

  await throwIfChatGptRateLimitDialog(fixture.page);
  expect(fixture.pressed).toEqual([]);
});

test("the known terminal ChatGPT error alert returns a structured retryable failure", async () => {
  const fixture = dialogPage(
    "Something went wrong. If this issue persists please contact us through our help center at help.openai.com.",
  );

  await expect(throwIfChatGptTerminalErrorAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 502,
    errorType: "server_error",
    code: "chatgpt_transient_generation_error",
    retryable: true,
  });
  expect(fixture.pressed).toEqual([]);
});

test("ChatGPT's response-scoped message-too-long rejection selects bounded attachment fallback", async () => {
  const fixture = dialogPage("你提交的消息过长，请编辑后重新发送。");
  await expect(throwIfChatGptPromptTooLongAlert(fixture.page, {
    traceId: "trace-too-long",
    tier: "direct",
    sourceCharLength: 147_115,
    sourceUtf8ByteLength: 155_735,
  })).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 413,
    code: "chatgpt_direct_transport_capacity",
    retryable: true,
    metadata: { transportTier: "direct", sourceCharLength: 147_115 },
  });

  const turn: { traceId: string; forceTransportTier?: "direct" | "attachment" | "zip" } = {
    traceId: "trace-too-long",
  };
  const attempts: Array<{ traceId: string; forceTransportTier?: string }> = [];
  const result = await runChatGptBrowserTurnWithLosslessTransportFallback(
    turn,
    async attempt => {
      attempts.push({ traceId: attempt.traceId, forceTransportTier: attempt.forceTransportTier });
      if (!attempt.forceTransportTier) {
        throw new ChatGptWebAdapterError("direct rejected", {
          status: 413,
          errorType: "invalid_request_error",
          code: "chatgpt_direct_transport_capacity",
          retryable: true,
        });
      }
      return "ATTACHMENT_OK";
    },
  );
  expect(result).toBe("ATTACHMENT_OK");
  expect(attempts).toEqual([
    { traceId: "trace-too-long", forceTransportTier: undefined },
    { traceId: "trace-too-long-att-r1", forceTransportTier: "attachment" },
  ]);
});

test("lossless transport capacity fallback is bounded to one retry", async () => {
  const turn: { traceId: string; forceTransportTier?: "direct" | "attachment" | "zip" } = {
    traceId: "trace-too-long-bounded",
  };
  let attempts = 0;
  await expect(runChatGptBrowserTurnWithLosslessTransportFallback(
    turn,
    async attempt => {
      attempts += 1;
      throw new ChatGptWebAdapterError("still too long", {
        status: 413,
        errorType: "invalid_request_error",
        code: attempt.forceTransportTier
          ? "chatgpt_lossless_transport_capacity_exhausted"
          : "chatgpt_direct_transport_capacity",
        retryable: !attempt.forceTransportTier,
      });
    },
  )).rejects.toMatchObject({
    code: "chatgpt_lossless_transport_capacity_exhausted",
    retryable: false,
  });
  expect(attempts).toBe(2);
});

test("a failed subscription fetch is retryable and does not falsely invalidate ChatGPT login", async () => {
  const fixture = dialogPage(
    "Failed to load subscription: Something went wrong. If this issue persists please contact us through our help center at help.openai.com.",
  );

  await expect(throwIfChatGptSessionFailureAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 503,
    errorType: "server_error",
    code: "chatgpt_subscription_unavailable",
    retryable: true,
  });
});

test("a localized failed subscription fetch is detected before effort selection", async () => {
  const fixture = dialogPage(
    "无法加载订阅：Something went wrong. If this issue persists please contact us through our help center at help.openai.com.",
  );

  await expect(throwIfChatGptSessionFailureAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 503,
    code: "chatgpt_subscription_unavailable",
    retryable: true,
  });
});

test("terminal model errors are scoped to the new assistant turn instead of global page alerts", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain("throwIfChatGptTerminalErrorAlert(responseTurn)");
  expect(workerSource).not.toContain("throwIfChatGptTerminalErrorAlert(page)");
});

test("submission acceptance stops when its stage is aborted", async () => {
  const waitForSubmissionAccepted = (ChatGptBrowserWorker.prototype as unknown as {
    waitForSubmissionAccepted(
      page: Page,
      userTurns: unknown,
      responseTurns: unknown,
      responseTurn: unknown,
      initialUserTurnCount: number,
      initialResponseTurnCount: number,
      signal: AbortSignal,
    ): Promise<unknown>;
  }).waitForSubmissionAccepted;
  const controller = new AbortController();
  controller.abort();

  await expect(waitForSubmissionAccepted.call(
    {},
    {} as Page,
    {},
    {},
    {},
    0,
    0,
    controller.signal,
  )).rejects.toMatchObject({ name: "AbortError" });
});

test("unrelated ChatGPT alerts are not terminal", async () => {
  const fixture = dialogPage("Your file was uploaded successfully");

  await throwIfChatGptTerminalErrorAlert(fixture.page);
  expect(fixture.pressed).toEqual([]);
});

function toolConfirmationPage(options: { disappearAfterReads?: number } = {}): {
  page: Page;
  pressed: string[];
} {
  let reads = 0;
  let visible = true;
  const pressed: string[] = [];
  const button = (name: string) => ({
    last: () => button(name),
    waitFor: async () => {},
    press: async (key: string) => {
      pressed.push(`${name}:${key}`);
      visible = false;
    },
  });
  const dialog = {
    filter: ({ hasText }: { hasText: string }) => {
      expect(hasText).toBe("Allow ChatGPT to use Codex Native?");
      return dialog;
    },
    last: () => dialog,
    isVisible: async () => {
      reads += 1;
      if (options.disappearAfterReads !== undefined && reads >= options.disappearAfterReads) visible = false;
      return visible;
    },
    getByRole: (_role: string, input: { name: string }) => button(input.name),
    waitFor: async ({ state }: { state: string }) => {
      expect(state).toBe("hidden");
      expect(visible).toBeFalse();
    },
  };
  return {
    page: { locator: () => dialog } as unknown as Page,
    pressed,
  };
}

test("manual ChatGPT connector approval pauses and resumes the same browser turn", async () => {
  const fixture = toolConfirmationPage({ disappearAfterReads: 3 });

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", false, undefined, 100)).toBeTrue();
  expect(fixture.pressed).toEqual([]);
});

test("an unanswered ChatGPT connector approval is denied instead of aborting the turn", async () => {
  const fixture = toolConfirmationPage();

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", false, undefined, 2)).toBeTrue();
  expect(fixture.pressed).toEqual(["Deny:Enter"]);
});

test("explicit connector auto-approval still selects Allow once", async () => {
  const fixture = toolConfirmationPage();

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", true)).toBeTrue();
  expect(fixture.pressed).toEqual(["Allow once:Enter"]);
});

test("browser preflight fails closed with Codex's native context-window error contract", () => {
  expect(() => assertChatGptWebInputWithinContextWindow(150_000, "medium")).toThrow(
    "150,000-token context window",
  );
  try {
    assertChatGptWebInputWithinContextWindow(150_000, "medium");
    throw new Error("expected context-window preflight to fail");
  } catch (error) {
    expect(error).toMatchObject({
      name: "ChatGptWebAdapterError",
      status: 400,
      errorType: "invalid_request_error",
      code: "context_length_exceeded",
      retryable: false,
    });
    expect(String(error)).toContain("/compact");
  }

  expect(() => assertChatGptWebInputWithinContextWindow(149_999, "medium")).not.toThrow();
  expect(() => assertChatGptWebInputWithinContextWindow(184_999, "high")).not.toThrow();
  expect(() => assertChatGptWebInputWithinContextWindow(185_000, "high")).toThrow(
    "185,000-token context window",
  );
  expect(() => assertChatGptWebInputWithinContextWindow(255_999, "xhigh")).not.toThrow();
  expect(() => assertChatGptWebInputWithinContextWindow(255_999, "max")).not.toThrow();
});

test("browser diagnostics redact context envelopes and capability values", () => {
  const diagnostic = redactChatGptUiDiagnostic(
    "<codex_context_json>private context</codex_context_json> turn_12345678901234567890 binding_12345678901234567890",
  );
  expect(diagnostic).not.toContain("private context");
  expect(diagnostic).not.toContain("12345678901234567890");
  expect(diagnostic).toContain("<codex_context_json>[redacted]</codex_context_json>");
});

test("browser stage diagnostics use safe bounded artifact names", () => {
  expect(browserDiagnosticCheckpoint("effort menu / before click")).toBe("effort-menu-before-click");
  expect(browserDiagnosticCheckpoint("../turn_token secret")).toBe("turn_token-secret");
  expect(browserDiagnosticCheckpoint("x".repeat(200))).toHaveLength(80);
});

test("browser stage diagnostics preserve every critical local checkpoint", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  for (const checkpoint of [
    "browser-page-acquired",
    "temporary-chat-navigation-complete",
    "composer-ready",
    "session-verified",
    "effort-control-identified",
    "effort-menu-open-requested",
    "effort-control-ready",
    "effort-menu-open-retried",
    "effort-slider-selected",
    "effort-radio-selected",
    "connector-mention-triggered",
    "connector-menu-visible",
    "connector-menu-missing",
    "connector-selected",
    "prompt-attachment-complete",
    "file-attachment-complete",
    "send-ready",
    "send-accepted",
    "tool-confirmation-visible",
    "response-visible",
    "response-stalled-30s",
    "turn-completed",
    "turn-failed",
  ]) {
    expect(workerSource).toContain(`"${checkpoint}"`);
  }
  expect(workerSource).toContain('join(getConfigDir(), "diagnostics", "browser-turns")');
  expect(workerSource).toContain('page.screenshot({ animations: "disabled", caret: "hide"');
  expect(workerSource).toContain("screenshotResult.error");
  expect(workerSource).toContain("atomicWriteFile(join(this.directory, `${stem}.png`), screenshotResult.bytes)");
  expect(workerSource).toContain("CHATGPT_BROWSER_DIAGNOSTIC_TRACE_LIMIT = 10");
});

test("failed browser diagnostics persist response DOM and accessibility evidence", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain("captureFailureResponseDom(page)");
  expect(workerSource).toContain('Accessibility.getFullAXTree');
  expect(workerSource).toContain("{ responseDom, accessibilityTree }");
  expect(workerSource).toContain("...(failure !== undefined ? { failure } : {})");
});

test("visible DOM trace interleaves statuses and explicit intermediate commentary", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  const initialBlocks = [
    { kind: "status", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
    { kind: "answer", text: "Final answer still streaming" },
  ] as const;
  expect(tracker.observe([...initialBlocks], false, 1_000)).toEqual([]);
  expect(tracker.observe([...initialBlocks], false, 1_100)).toEqual([
    { kind: "reasoning", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
  ]);
  const commentaryBlocks = [
    { kind: "status", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
    { kind: "status", text: "Inspecting runtime evidence" },
    { kind: "commentary", text: "The browser DOM confirms the boundary." },
    { kind: "answer", text: "Final answer still streaming" },
  ] as const;
  expect(tracker.observe([...commentaryBlocks], false, 1_200)).toEqual([]);
  expect(tracker.observe([...commentaryBlocks], false, 1_300)).toEqual([
    { kind: "reasoning", text: "Inspecting runtime evidence" },
    { kind: "commentary", text: "The browser DOM confirms the boundary." },
  ]);
  expect(tracker.observe([
    { kind: "answer", text: "Final answer complete" },
  ], true)).toEqual([]);
});

test("visible DOM trace does not duplicate a phase after a transient DOM disappearance", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  expect(tracker.observe([{ kind: "status", text: "Thinking" }], false, 1_000)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "Thinking" }], false, 1_100)).toEqual([
    { kind: "reasoning", text: "Thinking" },
  ]);
  expect(tracker.observe([], false, 1_150)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "Thinking" }], false, 1_300)).toEqual([]);
});

test("streaming commentary resumes by delta after a transient DOM disappearance", () => {
  const tracker = new ChatGptVisibleTraceTracker(0);
  expect(tracker.observe([{ kind: "commentary", text: "Checking sources" }], false, 1_000)).toEqual([
    { kind: "commentary", text: "Checking sources" },
  ]);
  expect(tracker.observe([], false, 1_010)).toEqual([]);
  expect(tracker.observe([
    { kind: "commentary", text: "Checking sources and dates" },
  ], false, 1_020)).toEqual([
    { kind: "commentary", text: " and dates", continuation: true },
  ]);
});

test("visible DOM trace emits a short-lived reasoning label on its first observation", () => {
  const tracker = new ChatGptVisibleTraceTracker(0);
  expect(tracker.observe([
    { kind: "status", text: "Binding Codex turn context" },
  ], false, 1_000)).toEqual([
    { kind: "reasoning", text: "Binding Codex turn context" },
  ]);
});

test("completed-turn evidence flushes a short-lived reasoning label immediately", () => {
  const tracker = new ChatGptVisibleTraceTracker(10_000);
  expect(tracker.observe([
    { kind: "status", text: "Reviewing ChatGPT Web Prompt and State Handling" },
  ], true, 1_000)).toEqual([
    { kind: "reasoning", text: "Reviewing ChatGPT Web Prompt and State Handling" },
  ]);
});

test("visible DOM trace emits one complete commentary paragraph before the next action", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  const initial = [
    { kind: "commentary", text: "I’m reading", complete: false },
  ] as const;
  expect(tracker.observe([...initial], false, 1_000)).toEqual([]);
  const expanded = [
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture", complete: false },
  ] as const;
  expect(tracker.observe([...expanded], false, 1_150)).toEqual([]);
  const completed = [
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture", complete: true },
    { kind: "status", text: "Read context file contents" },
  ] as const;
  expect(tracker.observe([...completed], false, 1_250)).toEqual([
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture" },
  ]);
  expect(tracker.observe([...completed], false, 1_350)).toEqual([
    { kind: "reasoning", text: "Read context file contents" },
  ]);
  expect(tracker.observe([...completed], false, 1_450)).toEqual([]);
});

test("response DOM separates streaming commentary from the final Markdown answer", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain('const allMarkdownRoots = [...root.querySelectorAll<HTMLElement>(rendererSelector)]');
  expect(workerSource).toContain(': ".markdown"');
  expect(workerSource).toContain('[data-chatgpt-search-message-ids] [data-markdown-text-style]');
  expect(workerSource).toContain('.filter(belongsToResponse)');
  expect(workerSource).toContain("const commentaryRoots = allMarkdownRoots.filter");
  expect(workerSource).toContain('candidate.closest("[data-streaming-response-status]") !== null');
  expect(workerSource).toContain("const renderedRoots = allMarkdownRoots.filter");
  expect(workerSource.includes('fullHtml: renderedRoots.map(candidate => markdownCopy(candidate).innerHTML).join("")')).toBe(true);
  expect(workerSource.includes('let copy = candidate.cloneNode(true) as HTMLElement;')).toBe(true);
  expect(workerSource).toContain("const markdownSegments = renderedRoots.flatMap");
  expect(workerSource).toContain('key: `${rootIndex}:${childIndex}:${tag}:${itemIndex}`');
  expect(workerSource).toContain("streamable: childIsComplete || itemIndex < listItems.length - 1");
  expect(workerSource).toContain("markdownBuffer.observe(snapshot.markdownSegments)");
  expect(workerSource).not.toContain("stableHtml:");
  expect(workerSource).not.toContain("observeStableHtml");
  expect(workerSource).toContain("const overlapsRenderedAnswer = (candidate: HTMLElement)");
  expect(workerSource).toContain("const statusSemantic = (candidate: HTMLElement)");
  expect(workerSource).toContain('candidate.closest<HTMLElement>("button") ?? candidate');
  expect(workerSource).toContain('candidate.querySelectorAll<HTMLElement>(".sr-only")');
  expect(workerSource).not.toContain("const adjacentCommentary");
  expect(workerSource).toContain('candidate.closest<HTMLElement>("[data-item-anchor]")');
  expect(workerSource).toContain("const traceByKey = new Map<string, ChatGptVisibleTraceBlock>()");
  expect(workerSource).toContain('block.kind === "commentary" ? { complete: index < blocks.length - 1 }');
  expect(workerSource).toContain('uiControl: candidate.matches("button")');
  expect(workerSource).toContain("!overlapsRenderedAnswer(semantic)");
  expect(workerSource).toContain("!overlapsRenderedAnswer(container)");
  expect(workerSource).not.toContain('fullHtml: rendered?.innerHTML ?? ""');
});

test("visible DOM trace keeps a complete action phrase instead of a nested count", () => {
  expect(new ChatGptVisibleTraceTracker(0).observe([
    { kind: "status", text: "Searched\n5\nsites" },
  ], false)).toEqual([
    { kind: "reasoning", text: "Searched 5 sites" },
  ]);
});

test("visible DOM trace waits out animated Pro fragments and appends genuine growth", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  expect(tracker.observe([{ kind: "status", text: "I" }], false, 1_000)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "I’m" }], false, 1_025)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "’m seeking" }], false, 1_050)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "a concrete stack" }], false, 1_075)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity" },
  ], false, 1_100)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity" },
  ], false, 1_200)).toEqual([{
    kind: "reasoning",
    text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity",
  }]);

  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity, including validation" },
  ], false, 1_250)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity, including validation" },
  ], false, 1_350)).toEqual([{
    kind: "reasoning",
    text: ", including validation",
    continuation: true,
  }]);
});

test("trace parsing excludes the Answer now UI control", () => {
  expect(isChatGptTraceControl({ kind: "status", text: "Answer now" })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Thinking" })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Switch model", uiControl: true })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "More actions", uiControl: true })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Inspecting models", uiControl: false })).toBe(false);
  expect(isChatGptTraceControl({ kind: "status", text: "Reviewing repository invariants" })).toBe(false);
  expect(isChatGptTraceControl({ kind: "answer", text: "Answer now" })).toBe(false);
});

test("browser DOM health fails closed on a vanished or empty ChatGPT response", () => {
  const missing = new ChatGptTurnDomHealthTracker(1_000, 500);
  const absent = {
    responsePresent: false,
    running: false,
    currentText: "",
    completionActionVisible: false,
  };
  expect(missing.update(absent, 1_000)).toBeUndefined();
  expect(missing.update(absent, 2_000)).toContain("did not create a response DOM");

  const empty = new ChatGptTurnDomHealthTracker(1_000, 500);
  const terminal = {
    ...absent,
    responsePresent: true,
    running: false,
    completionActionVisible: true,
  };
  expect(empty.update(terminal, 1_000)).toBeUndefined();
  expect(empty.update(terminal, 1_500)).toBe(CHATGPT_EMPTY_RESPONSE_ERROR);

  const emptyWithoutCompletionAction = new ChatGptTurnDomHealthTracker(1_000, 500);
  const stoppedAfterGenerating = {
    ...terminal,
    completionActionVisible: false,
    generationWasObserved: true,
  };
  expect(emptyWithoutCompletionAction.update(stoppedAfterGenerating, 1_000)).toBeUndefined();
  expect(emptyWithoutCompletionAction.update(stoppedAfterGenerating, 1_500)).toBe(CHATGPT_EMPTY_RESPONSE_ERROR);

  const missingCompletionAction = new ChatGptTurnDomHealthTracker(1_000, 500, 750);
  const completedWithoutMarker = {
    ...terminal,
    currentText: "complete answer",
    completionActionVisible: false,
  };
  expect(missingCompletionAction.update(completedWithoutMarker, 1_000)).toBeUndefined();
  expect(missingCompletionAction.update(completedWithoutMarker, 1_749)).toBeUndefined();
  expect(missingCompletionAction.update(completedWithoutMarker, 1_750)).toContain("DOM may have changed");
});

test("browser response idle timeout refreshes only for explicit activity", () => {
  const activity = new ChatGptTurnActivityTracker(1_000, 100);
  activity.observe({
    running: true,
    responsePresent: true,
    currentText: "",
    currentHtml: "",
    completionActionVisible: false,
    traceText: "Thinking",
  }, 1_050);
  expect(activity.timedOut(1_149)).toBe(false);
  expect(activity.timedOut(1_150)).toBe(true);

  activity.observe({
    running: true,
    responsePresent: true,
    currentText: "",
    currentHtml: "<div class='rerendered'>same spinner</div>",
    completionActionVisible: false,
    traceText: "Thinking",
  }, 1_155);
  expect(activity.timedOut(1_155)).toBe(true);

  activity.observe({
    running: false,
    responsePresent: true,
    currentText: "answer",
    currentHtml: "<p>answer</p>",
    completionActionVisible: false,
    traceText: "",
  }, 1_160);
  expect(activity.timedOut(1_259)).toBe(false);
  expect(activity.timedOut(1_260)).toBe(true);
});

test("empty-response retries are exact and bounded", async () => {
  expect(isRetryableChatGptEmptyResponse(new Error(CHATGPT_EMPTY_RESPONSE_ERROR))).toBe(true);
  expect(isRetryableChatGptEmptyResponse(new Error("ChatGPT web turn exceeded the hard timeout"))).toBe(false);

  const attempts: string[] = [];
  const retries: number[] = [];
  const answer = await runChatGptBrowserTurnWithEmptyResponseRetry(
    { traceId: "nr-empty" },
    async turn => {
      attempts.push(turn.traceId);
      if (attempts.length === 1) throw new Error(CHATGPT_EMPTY_RESPONSE_ERROR);
      return "recovered";
    },
    attempt => retries.push(attempt),
  );
  expect(answer).toBe("recovered");
  expect(attempts).toEqual(["nr-empty", "nr-empty-empty-retry-1"]);
  expect(retries).toEqual([1]);

  let terminalAttempts = 0;
  await expect(runChatGptBrowserTurnWithEmptyResponseRetry(
    { traceId: "nr-still-empty" },
    async () => {
      terminalAttempts += 1;
      throw new Error(CHATGPT_EMPTY_RESPONSE_ERROR);
    },
  )).rejects.toThrow(CHATGPT_EMPTY_RESPONSE_ERROR);
  expect(terminalAttempts).toBe(2);
});

test("browser node availability failover is exact, bounded, and diagnostic", async () => {
  expect(CHATGPT_BROWSER_NODE_FAILOVER_LIMIT).toBe(2);
  const navigationTimeout = new ChatGptWebAdapterError("page.goto: net::ERR_CONNECTION_TIMED_OUT at https://chatgpt.com/?temporary-chat=true", {
    errorType: "server_error",
    code: "chatgpt_browser_navigation_timeout",
    status: 504,
    retryable: true,
    metadata: { traceId: "nr-node", browserNodeId: "browser-node-1" },
  });
  expect(isRetryableChatGptBrowserNodeAvailabilityError(navigationTimeout)).toBe(true);
  expect(isRetryableChatGptBrowserNodeAvailabilityError(new ChatGptWebAdapterError("selector", {
    errorType: "server_error",
    code: "chatgpt_model_selector_timeout",
    status: 504,
    retryable: true,
  }))).toBe(true);
  expect(isRetryableChatGptBrowserNodeAvailabilityError(new ChatGptWebAdapterError("auth", {
    errorType: "authentication_error",
    code: "chatgpt_auth_session_invalid",
    status: 401,
    retryable: false,
  }))).toBe(false);

  const attempts: string[] = [];
  const retries: Array<{ attempt: number; code: string }> = [];
  const ordering: string[] = [];
  const answer = await runChatGptBrowserTurnWithNodeFailoverRetry(
    { traceId: "nr-node" },
    async turn => {
      ordering.push(`run:${turn.traceId}`);
      attempts.push(turn.traceId);
      if (attempts.length < 3) throw navigationTimeout;
      return "recovered";
    },
    async (attempt, error) => {
      retries.push({ attempt, code: error.code });
      ordering.push(`recover:${attempt}:started`);
      await Promise.resolve();
      ordering.push(`recover:${attempt}:ready`);
    },
  );
  expect(answer).toBe("recovered");
  expect(attempts).toEqual(["nr-node", "nr-node-node-r1", "nr-node-node-r2"]);
  expect(retries).toEqual([
    { attempt: 1, code: "chatgpt_browser_navigation_timeout" },
    { attempt: 2, code: "chatgpt_browser_navigation_timeout" },
  ]);
  expect(ordering).toEqual([
    "run:nr-node",
    "recover:1:started",
    "recover:1:ready",
    "run:nr-node-node-r1",
    "recover:2:started",
    "recover:2:ready",
    "run:nr-node-node-r2",
  ]);

  let terminalAttempts = 0;
  await expect(runChatGptBrowserTurnWithNodeFailoverRetry(
    { traceId: "nr-node-terminal" },
    async () => {
      terminalAttempts += 1;
      throw navigationTimeout;
    },
  )).rejects.toThrow("page.goto");
  expect(terminalAttempts).toBe(3);
});

test("browser transport readiness is ordered and submission is fail-closed", () => {
  const transitions: string[] = [];
  const readiness = new ChatGptBrowserTurnReadiness("trace-readiness", (state, snapshot) => {
    transitions.push(state);
    expect(snapshot[state]).toBe(true);
  });
  expect(() => readiness.assertTurnReady()).toThrow("cannot submit before transport readiness");
  readiness.transition("browser_ready");
  readiness.transition("page_ready");
  readiness.transition("auth_ready");
  readiness.transition("model_selector_ready");
  readiness.transition("turn_ready");
  expect(() => readiness.assertTurnReady()).not.toThrow();
  expect(transitions).toEqual([
    "browser_ready",
    "page_ready",
    "auth_ready",
    "model_selector_ready",
    "turn_ready",
  ]);
  expect(readiness.snapshot()).toEqual({
    browser_ready: true,
    page_ready: true,
    auth_ready: true,
    model_selector_ready: true,
    turn_ready: true,
  });

  const invalid = new ChatGptBrowserTurnReadiness("trace-invalid");
  expect(() => invalid.transition("auth_ready")).toThrow("out of order");
});

test("browser node failover never retries semantic or authentication failures", async () => {
  const semanticError = new ChatGptWebAdapterError("native tool relay invalid envelope", {
    errorType: "server_error",
    code: "native_tool_relay_invalid_envelope",
    status: 502,
    retryable: true,
  });
  let attempts = 0;
  await expect(runChatGptBrowserTurnWithNodeFailoverRetry(
    { traceId: "nr-semantic" },
    async () => {
      attempts += 1;
      throw semanticError;
    },
  )).rejects.toThrow("native tool relay invalid envelope");
  expect(attempts).toBe(1);
});

test("browser session recovery distinguishes transport, model response, and tool failures", () => {
  const transport = new ChatGptWebAdapterError("browser disconnected", {
    status: 502,
    errorType: "server_error",
    code: "chatgpt_browser_transport_error",
    retryable: true,
  });
  const modelResponse = new ChatGptWebAdapterError("Something went wrong", {
    status: 502,
    errorType: "server_error",
    code: "chatgpt_transient_generation_error",
    retryable: true,
  });
  const toolFailure = new ChatGptWebAdapterError("PowerShell exited with code 1", {
    status: 400,
    errorType: "invalid_request_error",
    code: "tool_execution_failed",
    retryable: false,
  });

  expect(classifyChatGptBrowserSessionFailure(transport)).toBe("browser_transport_failure");
  expect(classifyChatGptBrowserSessionFailure(modelResponse)).toBe("model_response_failure");
  expect(classifyChatGptBrowserSessionFailure(toolFailure)).toBeNull();
});

test("closed Playwright targets are browser transport failures before or after submission", () => {
  for (const message of [
    "locator.count: Target page, context or browser has been closed",
    "page.evaluate: Target page has been closed",
    "Browser disconnected while reading the response",
    "The browser helper exited unexpectedly",
  ]) {
    expect(isChatGptBrowserTransportFailureMessage(message)).toBe(true);
  }
  expect(isChatGptBrowserTransportFailureMessage("PowerShell exited with code 1")).toBe(false);
  expect(isChatGptBrowserTransportFailureMessage("ChatGPT returned Something went wrong")).toBe(false);
});

test("browser session recovery resets once and resumes the same logical BrowserTurn", async () => {
  const physicalTurns: string[] = [];
  const recoveries: Array<{ attempt: number; failureKind: string; code: string }> = [];
  const turn = { traceId: "trace-session-v2" };
  const result = await runChatGptBrowserTurnWithSessionRecovery(
    turn,
    async attemptTurn => {
      physicalTurns.push(attemptTurn.traceId);
      if (physicalTurns.length === 1) {
        throw new ChatGptWebAdapterError("Something went wrong", {
          status: 502,
          errorType: "server_error",
          code: "chatgpt_transient_generation_error",
          retryable: true,
        });
      }
      return "RECOVERED";
    },
    async (attempt, failureKind, error) => {
      recoveries.push({ attempt, failureKind, code: error.code });
    },
  );

  expect(result).toBe("RECOVERED");
  expect(physicalTurns).toEqual(["trace-session-v2", "trace-session-v2-session-r1"]);
  expect(recoveries).toEqual([{
    attempt: 1,
    failureKind: "model_response_failure",
    code: "chatgpt_transient_generation_error",
  }]);
});

test("browser recovery isolates model failures and concurrent transport failures", () => {
  expect(selectChatGptBrowserRecoveryStrategy("model_response_failure", 0))
    .toBe("shared_session_reset");
  expect(selectChatGptBrowserRecoveryStrategy("model_response_failure", 2))
    .toBe("isolated_browser_turn");
  expect(selectChatGptBrowserRecoveryStrategy("browser_transport_failure", 1))
    .toBe("isolated_browser_turn");
  expect(selectChatGptBrowserRecoveryStrategy("browser_transport_failure", 0))
    .toBe("shared_session_reset");
});

test("a failed turn never resets the shared browser while an unrelated turn is active", async () => {
  const pending = new Promise<string>(() => {});
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: { browserHost: "launcher", browserHostDescriptorPath: "must-not-be-used" },
    activeRuns: new Map([
      ["trace_failed", pending],
      ["trace_unrelated", pending],
    ]),
  }) as ChatGptBrowserWorker;
  const recoveryWorker = worker as unknown as {
    recoverSession(input: {
      traceId: string;
      attempt: number;
      failureKind: "model_response_failure" | "browser_transport_failure";
    }): Promise<void>;
    recoverNode(input: {
      ownerTraceId: string;
      traceId: string;
      attempt: number;
      reasonCode: string;
    }): Promise<void>;
  };

  await expect(recoveryWorker.recoverSession({
    traceId: "trace_failed",
    attempt: 1,
    failureKind: "model_response_failure",
  })).resolves.toBeUndefined();
  await expect(recoveryWorker.recoverNode({
    ownerTraceId: "trace_failed",
    traceId: "trace_failed-node-r1",
    attempt: 1,
    reasonCode: "chatgpt_browser_navigation_timeout",
  })).resolves.toBeUndefined();
});

test("browser session recovery is bounded and emits a distinct exhaustion failure", async () => {
  let physicalTurns = 0;
  let resets = 0;
  await expect(runChatGptBrowserTurnWithSessionRecovery(
    { traceId: "trace-session-exhausted" },
    async () => {
      physicalTurns += 1;
      throw new ChatGptWebAdapterError("browser disconnected", {
        status: 502,
        errorType: "server_error",
        code: "chatgpt_browser_transport_error",
        retryable: true,
      });
    },
    async () => { resets += 1; },
  )).rejects.toMatchObject({
    code: "chatgpt_browser_session_recovery_exhausted",
    retryable: false,
    metadata: {
      failureKind: "browser_transport_failure",
      completedBrowserTurns: CHATGPT_BROWSER_SESSION_RECOVERY_LIMIT + 1,
    },
  });
  expect(physicalTurns).toBe(CHATGPT_BROWSER_SESSION_RECOVERY_LIMIT + 1);
  expect(resets).toBe(CHATGPT_BROWSER_SESSION_RECOVERY_LIMIT);
});

test("launcher-hosted empty-response retry is owned only by the browser helper", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const helperSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-helper-main.ts", import.meta.url), "utf8");
  expect(workerSource).toContain('process.env.CODEX_CHATGPT_WEB_BROWSER_HELPER_PROCESS === "1"');
  expect(workerSource).toContain("if (useHelper) return this.launcherHelper!.run(attemptTurn)");
  expect(workerSource).toContain("if (isLauncherBrowserHelper) {");
  expect(helperSource).toContain("ChatGptBrowserWorker.forProvider(provider).run(turn)");
});

test("absolute response timeout starts only after ChatGPT accepts submission", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const submissionIndex = workerSource.indexOf("submissionEvidence = evidence");
  const sentAtIndex = workerSource.indexOf("const sentAt = Date.now()", submissionIndex);
  const deadlineIndex = workerSource.indexOf("resolveBrowserTurnTimeoutProfile(turn.reasoning, this.config.turnTimeoutMs)", sentAtIndex);
  expect(submissionIndex).toBeGreaterThan(-1);
  expect(sentAtIndex).toBeGreaterThan(submissionIndex);
  expect(deadlineIndex).toBeGreaterThan(sentAtIndex);
  expect(workerSource).not.toContain("sentAt + this.config.turnTimeoutMs");
});

test("stalled-turn diagnostics record DOM metrics without response or overlay content", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const start = workerSource.indexOf("private async stalledTurnDiagnostic");
  const end = workerSource.indexOf("private async runExclusive", start);
  const diagnosticSource = workerSource.slice(start, end);
  expect(diagnosticSource).toContain("textChars:");
  expect(diagnosticSource).toContain("htmlChars:");
  expect(diagnosticSource).not.toMatch(/\btext:\s*(?:root|candidate)\.innerText/);
  expect(diagnosticSource).not.toMatch(/\bariaLabel:\s*candidate\.getAttribute/);
});

test("browser completion requires ChatGPT's response-scoped copy action", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const sessionSource = readFileSync(new URL("../src/chatgpt-session.ts", import.meta.url), "utf8");
  expect(sessionSource).toContain('button[data-testid="copy-turn-action-button"]');
  expect(workerSource).toContain("CHATGPT_COMPLETION_ACTION_SELECTOR");
  expect(workerSource).not.toContain('root.querySelectorAll<HTMLElement>("button")');
});

test("browser send accepts only conclusive ChatGPT submission evidence", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const idle = {
    initialUserTurnCount: 1,
    userTurnCount: 1,
    initialAssistantTurnCount: 2,
    assistantTurnCount: 2,
    generationRunning: false,
  };
  expect(chatGptSubmissionEvidence(idle)).toBeUndefined();
  expect(chatGptSubmissionEvidence({ ...idle, userTurnCount: 2 })).toBe("user_turn");
  expect(chatGptSubmissionEvidence({ ...idle, assistantTurnCount: 3 })).toBe("assistant_turn");
  expect(chatGptSubmissionEvidence({ ...idle, generationRunning: true })).toBe("generation_running");
  expect(workerSource).toContain("waitForSubmissionAccepted");
  expect(workerSource).not.toContain("userTurns.nth(initialUserTurnCount).waitFor");
});

test("visible reasoning keeps the browser turn healthy before final assistant markdown exists", () => {
  const health = new ChatGptTurnDomHealthTracker(1_000, 500);
  const reasoning = {
    responsePresent: true,
    running: false,
    currentText: "",
    completionActionVisible: false,
  };
  expect(health.update(reasoning, 1_000)).toBeUndefined();
  expect(health.update(reasoning, 10_000)).toBeUndefined();
});

test("active generation before the first response does not consume the missing-DOM grace", () => {
  const health = new ChatGptTurnDomHealthTracker(1_000, 500);
  const generating = { responsePresent: false, running: true, currentText: "", completionActionVisible: false };
  expect(health.update(generating, 0)).toBeUndefined();
  expect(health.update(generating, 60_000)).toBeUndefined();
  expect(health.update(generating, 120_000)).toBeUndefined();
  // Stopping without any answer starts a fresh, bounded missing-DOM grace.
  expect(health.update({ ...generating, running: false }, 120_001)).toBeUndefined();
  expect(health.update({ ...generating, running: false }, 121_000)).toBeUndefined();
  expect(health.update({ ...generating, running: false }, 121_001)).toContain("did not create a response DOM");
});

test("generation does not conceal the disappearance of a previously observed response", () => {
  const health = new ChatGptTurnDomHealthTracker(1_000, 500);
  const state = { responsePresent: true, running: true, currentText: "partial", completionActionVisible: false };
  expect(health.update(state, 0)).toBeUndefined();
  expect(health.update({ ...state, responsePresent: false, currentText: "" }, 100)).toBeUndefined();
  expect(health.update({ ...state, responsePresent: false, currentText: "" }, 1_100)).toContain("DOM disappeared");
});

test("observing first-response generation resets an already started missing-DOM grace", () => {
  const health = new ChatGptTurnDomHealthTracker(1_000, 500);
  const waiting = { responsePresent: false, running: false, currentText: "", completionActionVisible: false };
  expect(health.update(waiting, 0)).toBeUndefined();
  expect(health.update({ ...waiting, running: true }, 900)).toBeUndefined();
  expect(health.update({ ...waiting, running: true }, 5_000)).toBeUndefined();
  expect(health.update(waiting, 5_100)).toBeUndefined();
  expect(health.update(waiting, 6_100)).toContain("did not create a response DOM");
});

test("BrowserTurn failures have distinct structured stall, cap, explicit, and transport codes", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  for (const code of [
    "chatgpt_browser_idle_timeout",
    "chatgpt_browser_absolute_safety_cap",
    "chatgpt_browser_explicit_error",
    "chatgpt_browser_transport_error",
  ]) {
    expect(workerSource).toContain(`code: "${code}"`);
  }
  expect(workerSource).toContain('phase: "post-submit"');
  expect(workerSource).toContain("lastMeaningfulProgressAt:");
  expect(workerSource).toContain("progressSequence:");
});

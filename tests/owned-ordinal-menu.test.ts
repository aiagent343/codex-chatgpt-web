import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as model from "../src/adapters/chatgpt-web/model";
import * as session from "../src/chatgpt-session";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { ChatGptSemanticSelectorSupervisor } from "../src/adapters/chatgpt-web/selector-readiness";

// Execute the actual selector method, not a reimplementation. Locator ports are synthetic;
// browser auth/network guards are inert here. The ordinal DOM reader has its own VM tests.
function fixture(options: { selected?: string; noApply?: boolean; duplicate?: boolean; unowned?: boolean;
  legacy?: boolean; hiddenTarget?: boolean; missingTarget?: boolean; detachOnSelection?: boolean;
  stopAfterModel?: boolean; multipleChecked?: boolean; layered?: boolean;
  missingLayerToggle?: boolean; stalledLayerToggle?: boolean } = {}) {
  let expanded = false, selected = options.selected ?? "最新", effort = 2, owned = !options.unowned;
  let modelLayer = false;
  const calls: string[] = [];
  type Node = { kind: string; text?: string; attrs?: Record<string, string>; visible?: boolean };
  const trigger: Node = { kind: "trigger", text: "思考强度", attrs: { "aria-label": "选择 ChatGPT 模型", "aria-haspopup": "menu", "aria-controls": "owned-menu" } };
  const menu: Node = { kind: "menu" }, advanced: Node = { kind: "advanced" };
  const choices: Node[] = [ { kind: "choice", text: "最新" },
    ...options.missingTarget ? [] : [{ kind: "choice", text: "GPT-5.6 Sol", visible: !options.hiddenTarget }],
    { kind: "choice", text: "GPT-5.5 将于 10月14日下线" } ];
  if (options.duplicate) choices.push({ kind: "choice", text: "GPT-5.6 Sol" });
  const visible = (n: Node) => n.visible !== false && (!["menu", "advanced", "choice"].includes(n.kind) || expanded);
  const attr = (n: Node, key: string) => n.kind === "trigger" && key === "aria-expanded" ? String(expanded)
    : n.kind === "choice" && key === "aria-checked" ? String(selected === n.text || options.multipleChecked && n.text === "最新") : n.attrs?.[key] ?? null;
  const locate = (selector: string, parent?: Node): any => {
    if (selector.includes('ancestor::form')) return wrap([{ kind: "form" }]);
    if (parent?.kind === "form") return wrap([trigger]);
    if (selector.includes('composer-model-picker-slider-advanced-view')) return wrap(options.legacy ? [advanced] : []);
    if (selector.includes('[role="menuitemradio"]') && selector.includes(':not(')) {
      return wrap(() => parent && (!options.layered || modelLayer) ? choices : []);
    }
    if (selector === '[role="menuitemradio"], [role="radio"]') return wrap(parent ? choices : []);
    if (selector.includes('[aria-label="选择模型"]')) return wrap(options.layered && !modelLayer && !options.missingLayerToggle ? [{kind:"model-layer"}] : []);
    if (selector.includes('[role="menuitem"][aria-haspopup') || selector.includes('[aria-expanded]')) return wrap([]);
    if (selector.includes('[id="owned-menu"]')) return wrap(owned ? [menu] : []);
    if (selector === session.CHATGPT_EFFORT_ITEM_SELECTOR) return wrap(choices);
    if (selector === session.CHATGPT_EFFORT_SLIDER_SELECTOR) return wrap([]);
    if (selector.includes('[role="menu"]') || selector === session.CHATGPT_EFFORT_MENU_SELECTOR) return wrap([menu]);
    return wrap([]);
  };
  const wrap = (input: Node[] | (() => Node[])): any => {
    const nodes = () => typeof input === "function" ? input() : input;
    return {
    filter: () => wrap(() => nodes().filter(visible)), last: () => wrap(() => nodes().slice(-1)), first: () => wrap(() => nodes().slice(0, 1)),
    nth: (i: number) => wrap(() => nodes().slice(i, i + 1)), count: async () => nodes().length,
    isVisible: async () => nodes().length === 1 && visible(nodes()[0]!),
    innerText: async () => nodes()[0]?.text ?? "高 使用左右方向键调整强度 GPT-5.6 Sol GPT-5.5",
    allInnerTexts: async () => nodes().map(n => n.text ?? "高 使用左右方向键调整强度 GPT-5.6 Sol GPT-5.5"),
    getAttribute: async (key: string) => nodes()[0] ? attr(nodes()[0]!, key) : null,
    locator: (selector: string) => locate(selector, nodes()[0]),
    waitFor: async () => { if (nodes().length !== 1 || !visible(nodes()[0]!)) throw new Error("old fixed intelligence menu missing"); },
    click: async () => {
      if (nodes().length !== 1 || !visible(nodes()[0]!)) throw new Error("non-unique or hidden activation");
      const n = nodes()[0]!; calls.push(n.kind === "trigger" ? "open" : `choose:${n.text}`);
      if (n.kind === "trigger") { expanded = true; modelLayer = false; }
      else if (n.kind === "model-layer") { if (!options.stalledLayerToggle) modelLayer = true; }
      else if (n.kind === "choice") {
        if (options.layered && !modelLayer) throw new Error("inactive model view intercepted by active effort slider");
        if (!options.noApply) selected = n.text!;
        if (options.detachOnSelection) owned = false;
        expanded = false;
      } else throw new Error("unexpected activation");
    },
  }; };
  const page: any = { url: () => "https://chatgpt.com/?temporary-chat=true", locator: locate,
    getByTestId: (id: string) => wrap(options.legacy && id === "composer-intelligence-picker-content" ? [menu] : []),
    keyboard: { press: async (key: string) => { expect(key).toBe("Escape"); calls.push(key); expanded = false; } } };
  const source = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const start = source.indexOf("  private async selectModelAndEffort(");
  const method = source.slice(start, source.indexOf("  private async activeComposer(", start))
    .replace("private async selectModelAndEffort", "async function");
  const js = ts.transpileModule(`const select = ${method}; select;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const select = vm.runInNewContext(js, { ...session, ...model, ChatGptWebAdapterError, console: { info() {} },
    CHATGPT_SELECTOR_READY_TIMEOUT_MS: 50,
    ChatGptSemanticSelectorSupervisor: class extends ChatGptSemanticSelectorSupervisor {
      constructor(options: any) { super({ ...options, timeoutMs: 50, stallMs: 20, pollMs: 1 }); }
    },
    settleChatGptUi: async () => {}, throwIfChatGptSessionFailureAlert: async () => {},
    assertAuthenticatedChatGptWebPage: async () => {}, throwIfChatGptRateLimitDialog: async () => {},
    readChatGptOrdinalEffortState: async () => expanded && owned && !options.legacy && !modelLayer ? { min: 0, max: 4, value: effort } : null,
    selectChatGptOrdinalEffortIndex: async (_trigger: any, index: number) => {
      if (!expanded || !owned) throw new Error("ordinal ownership lost");
      const changed = effort !== index; effort = index; calls.push(`effort:${index}`);
      return { changed, state: { min: 0, max: 4, value: effort }, observedValues: [effort] };
    },
  });
  const checkpoints: string[] = [];
  return { calls, checkpoints, selected: () => selected,
    run: () => select.call({ activeComposer: async () => wrap([{ kind: "composer" }]) }, page,
      "gpt-5.6-sol", "high", { proAvailable: true, localToolsEnabled: true }, async (name: string) => {
        checkpoints.push(name);
        if (options.stopAfterModel && name === "model-readback-verified") throw new Error("TEST_STOP_AFTER_VERIFIED_MODEL");
      }) };
}

test("actual selector reaches the observed test-id-free owned ordinal menu and selects exact Sol, not Latest", async () => {
  const f = fixture();
  expect((await f.run()).modelId).toBe("gpt-5.6-sol");
  expect(f.selected()).toBe("GPT-5.6 Sol");
  expect(f.calls.filter(c => c.startsWith("choose:"))).toEqual(["choose:GPT-5.6 Sol"]);
  expect(f.checkpoints.indexOf("model-readback-verified")).toBeLessThan(f.checkpoints.indexOf("effort-ordinal-confirmed-noop"));
});

test("exact selected model needs no model activation; unselected labels cannot confirm selection", async () => {
  const selected = fixture({ selected: "GPT-5.6 Sol" });
  await selected.run();
  expect(selected.calls.filter(c => c.startsWith("choose:"))).toEqual([]);
  const failed = fixture({ noApply: true });
  await expect(failed.run()).rejects.toThrow();
  expect(failed.checkpoints).not.toContain("model-readback-verified");
  expect(failed.calls).not.toContain("effort:2");
});

test("owned ordinal variant refuses ambiguous, hidden, missing and unowned model surfaces", async () => {
  for (const options of [{ duplicate: true }, { hiddenTarget: true }, { missingTarget: true }, { unowned: true }]) {
    const f = fixture(options);
    await expect(f.run()).rejects.toThrow();
    expect(f.calls.filter(c => c.startsWith("choose:"))).toEqual([]);
    expect(f.calls).not.toContain("effort:2");
  }
});

test("model readback reacquires the owned menu after selection and rejects lost ownership", async () => {
  const f = fixture({ detachOnSelection: true });
  await expect(f.run()).rejects.toThrow();
  expect(f.checkpoints).not.toContain("model-readback-verified");
  expect(f.calls.filter(c => c.startsWith("choose:"))).toEqual(["choose:GPT-5.6 Sol"]);
});

test("direct model readback rejects multiple checked choices, including an unknown Latest choice", async () => {
  const f = fixture({ selected: "GPT-5.6 Sol", multipleChecked: true });
  await expect(f.run()).rejects.toThrow();
  expect(f.checkpoints).not.toContain("model-readback-verified");
  expect(f.calls).not.toContain("effort:2");
});

test("legacy marked advanced view retains exact direct-model selection and checked readback", async () => {
  const f = fixture({ legacy: true, stopAfterModel: true });
  await expect(f.run()).rejects.toThrow("TEST_STOP_AFTER_VERIFIED_MODEL");
  expect(f.calls.filter(c => c.startsWith("choose:"))).toEqual(["choose:GPT-5.6 Sol"]);
  expect(f.checkpoints).toContain("model-readback-verified");
});

test("compact layered menu opens model view before clicking radios occluded by effort slider", async () => {
  const f = fixture({layered:true});
  expect((await f.run()).modelId).toBe("gpt-5.6-sol");
  expect(f.selected()).toBe("GPT-5.6 Sol");
  expect(f.calls.filter(c=>c.startsWith("choose:GPT"))).toEqual(["choose:GPT-5.6 Sol"]);
  expect(f.checkpoints).toContain("model-readback-verified");
  expect(f.checkpoints).toContain("effort-ordinal-confirmed-noop");
});

test("compact layer navigation never activates a hidden model when toggle is missing or stalled", async () => {
  for (const option of [{missingLayerToggle:true},{stalledLayerToggle:true}]) {
    const f = fixture({layered:true,...option});
    await expect(f.run()).rejects.toThrow();
    expect(f.selected()).toBe("最新");
    expect(f.checkpoints).not.toContain("model-readback-verified");
  }
});

test("compact layered menu verifies already-selected exact model without reselecting", async () => {
  const f=fixture({layered:true,selected:"GPT-5.6 Sol"});
  await f.run();
  expect(f.calls.filter(c=>c.startsWith("choose:GPT"))).toEqual([]);
  expect(f.checkpoints).toContain("model-readback-verified");
});

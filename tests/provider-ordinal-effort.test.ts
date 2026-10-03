import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as session from "../src/chatgpt-session";

// Synthetic DOM/Playwright ports, not a live ChatGPT acceptance test.
function fixture(options: Record<string, unknown> = {}) {
  let value = Number(options.value ?? 1);
  const calls: string[] = [];
  let disposed = 0;
  const doc: any = { activeElement: null };
  const node = (attrs: Record<string, string> = {}, text = "") => ({
    innerText: text, textContent: text, isConnected: true,
    getAttribute: (key: string) => attrs[key] ?? null,
    getBoundingClientRect: () => ({ width: 100, height: 30 }),
    focus() { doc.activeElement = this; },
  });
  const trigger: any = node({ "aria-haspopup": "menu", "aria-label": "思考强度",
    "aria-controls": options.unowned ? "unowned" : "effort-menu",
    "aria-expanded": options.closed ? "false" : "true" });
  const control = node({ "aria-label": "强度", "aria-disabled": options.disabled ? "true" : "false" });
  const status = node();
  Object.defineProperty(status, "innerText", { get: () => options.status
    ?? `5.6 ${["极速", "中", "高", "极高", "专业"][value]}，第 ${value + 1} 项，共 5 项。` });
  const menu: any = node({ id: "effort-menu", role: "menu" }, options.noInstructions ? "" : "使用左右方向键调整强度");
  menu.querySelectorAll = (selector: string) => selector === '[role="menuitem"]'
    ? options.duplicateControl ? [control, control] : [control]
    : selector === '[role="status"]' ? options.duplicateStatus ? [status, status] : [status] : [];
  const composer = node();
  const form: any = { querySelectorAll: (selector: string) => selector.includes("#prompt-textarea")
    ? [composer] : options.duplicateTrigger ? [trigger, trigger] : [trigger] };
  trigger.closest = () => form;
  doc.querySelectorAll = (selector: string) => selector === "[id]" ? options.duplicateId ? [menu, menu] : [menu]
    : selector.includes("data-model-reasoning-effort-slider") ? options.markedSlider ? [node()] : [] : [];
  doc.getElementById = (id: string) => id === "effort-menu" ? menu : null;
  const context = { document: doc, getComputedStyle: (el: unknown) => ({
    display: options.hiddenControl && el === control ? "none" : "block", visibility: "visible" }), trigger };
  const execute = (fn: Function, arg: unknown) => vm.runInNewContext(`(${fn.toString()})(trigger, args)`, { ...context, args: arg });
  const handle = (result: any): any => ({
    evaluate: async (fn: Function, arg: any) => vm.runInNewContext(`(${fn.toString()})(result, arg)`,
      { ...context, result, arg: arg?.raw ?? arg }),
    getProperty: async (key: string) => handle(result?.[key]),
    raw: result,
    asElement() { return result === control ? this : null; },
    async focus() {
      calls.push("focus"); control.focus();
      if(options.loseFocus) doc.activeElement = null;
      if(options.replaceOnFocus) options.duplicateTrigger = true;
    },
    async press(key: string) {
      expect(doc.activeElement).toBe(control);
      calls.push(key);
      if (!options.stuck) value += key === "ArrowRight" ? 1 : -1;
    },
    async dispose() { disposed++; },
  });
  const locator: any = { evaluateHandle: async (fn: Function, args: unknown) => handle(execute(fn, args)) };
  return { locator, calls, value: () => value, disposed: () => disposed };
}

test("Provider exports and wires ordinal effort only after exact model readback", () => {
  expect(typeof session.readChatGptOrdinalEffortState).toBe("function");
  expect(typeof session.selectChatGptOrdinalEffortIndex).toBe("function");
  const source = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const verified = source.indexOf('captureDiagnostic?.("model-readback-verified")');
  const branch = source.indexOf('if (ready === "ordinal")', verified);
  expect(branch).toBeGreaterThan(verified);
  expect(source.slice(branch)).toContain("selectChatGptOrdinalEffortIndex(currentEffort, mode.uiEffortIndex)");
  expect(source.slice(verified, branch)).toContain('sliderVisible ? "slider"');
});

test("Provider ordinal readback accepts bounded owned menu without a marked slider", async () => {
  const f = fixture();
  expect(await session.readChatGptOrdinalEffortState(f.locator)).toEqual({ min: 0, max: 4, value: 1 });
  expect(f.calls).toEqual([]);
  expect(f.disposed()).toBeGreaterThan(0);
});

test("Provider ordinal uses focused arrows, reads 极高 and reaches High without submission", async () => {
  const f = fixture({ value: 4 });
  const result = await session.selectChatGptOrdinalEffortIndex(f.locator, 2);
  expect(result.observedValues).toEqual([4, 3, 2]);
  expect(f.calls).toEqual(["focus", "ArrowLeft", "focus", "ArrowLeft"]);
  expect(f.value()).toBe(2);
});

test("Provider ordinal already-High does not input", async () => {
  const f = fixture({ value: 2 });
  expect((await session.selectChatGptOrdinalEffortIndex(f.locator, 2)).changed).toBe(false);
  expect(f.calls).toEqual([]);
});

test("Provider ordinal rejects malformed, unowned or ambiguous surfaces without input", async () => {
  for (const options of [
    { unowned: true }, { closed: true }, { disabled: true }, { hiddenControl: true },
    { noInstructions: true }, { duplicateControl: true }, { duplicateStatus: true },
    { duplicateTrigger: true }, { duplicateId: true }, { markedSlider: true },
    { status: "5.6 高，第 2 项，共 5 项。" }, { status: "5.6 极高，第 3 项，共 5 项。" },
    { status: "5.6 中，第 2 项，共 6 项。" }, { status: "5.6 中，第 0 项，共 5 项。" },
    { status: "5.6 中，第 2 项，共 1 项。" }, { status: "private sentinel" },
  ]) {
    const f = fixture(options);
    expect(await session.readChatGptOrdinalEffortState(f.locator)).toBeNull();
    expect(f.calls).toEqual([]);
  }
});

test("Provider ordinal focus loss fails before arrow dispatch", async () => {
  const f = fixture({ loseFocus: true });
  await expect(session.selectChatGptOrdinalEffortIndex(f.locator, 2)).rejects.toThrow("focus");
  expect(f.calls).toEqual(["focus"]);
});

test("Provider ordinal revalidates ownership after focus and refuses an out-of-range target", async () => {
  const replaced = fixture({ replaceOnFocus: true });
  await expect(session.selectChatGptOrdinalEffortIndex(replaced.locator, 2)).rejects.toThrow("changed before input");
  expect(replaced.calls).toEqual(["focus"]);
  const invalid = fixture();
  await expect(session.selectChatGptOrdinalEffortIndex(invalid.locator, 5)).rejects.toThrow("cannot represent");
  expect(invalid.calls).toEqual([]);
});

test("capability reader uses the same ordinal bound and retains malformed marked-slider priority", async () => {
  for (const [options, expected] of [
    [{}, true], [{ status: "5.6 高，第 3 项，共 3 项。" }, false], [{ markedSlider: true }, false],
  ] as const) {
    const f = fixture({ ...options });
    const keys: string[] = [];
    const button = { ...f.locator, waitFor: async () => {}, getAttribute: async () => "true" };
    const missing: any = { waitFor: () => new Promise(() => {}), isVisible: async () => false };
    const efforts = { first: () => missing };
    const menu = { isVisible: async () => false, locator: () => efforts };
    const slider: any = { isVisible: async () => "markedSlider" in options, getAttribute: async () => "invalid" };
    slider.filter = () => slider; slider.last = () => slider;
    const controls = { first: () => button, count: async () => 1 };
    const composer = { locator: () => ({ locator: () => ({ filter: () => controls }) }) };
    const page: any = {
      locator: (selector: string) => selector === session.CHATGPT_COMPOSER_SELECTOR ? { last: () => composer }
        : selector === session.CHATGPT_EFFORT_MENU_SELECTOR ? { last: () => menu } : slider,
      keyboard: { press: async (key: string) => { keys.push(key); } },
    };
    expect(await session.detectChatGptProCapability(page)).toBe(expected);
    expect(f.calls).toEqual([]);
    expect(keys).toEqual(["Escape"]);
  }
});

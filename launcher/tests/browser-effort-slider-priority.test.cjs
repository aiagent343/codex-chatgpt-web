"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { BrowserHost } = require("../electron/browser-host.cjs");
const { dispatchTrustedKey, dispatchTrustedClick, evaluatePage } = require("../electron/cdp-input.cjs");

// Memory-only DOM/CDP ports. Run the complete production page expressions and
// selection methods; do not inspect or drive a live browser. The hybrid layout
// is a regression fixture, not a captured ChatGPT DOM or a live-test pass.
function fixture({ value = 4, invalidSlider = false, ordinal = false, ordinalText,
  ambiguousControl = false, unrelatedMenu = false, unmarkedSlider = false,
  labelOnlyControl = false, ordinalLabels } = {}) {
  const calls = [], document = { activeElement: null, readyState: "complete" };
  const rect = { x: 10, y: 10, width: 100, height: 30 };
  const node = (attrs = {}, text = "") => ({
    innerText: text, textContent: text,
    getAttribute: name => Object.hasOwn(attrs, name) ? String(attrs[name]) : null,
    getBoundingClientRect: () => rect,
    focus() { document.activeElement = this; },
  });
  const control = node({ "aria-label": "思考强度", "aria-expanded": "true", "aria-controls": "effort-menu" });
  const form = { querySelectorAll: () => [control] };
  const composer = node();
  composer.closest = () => form;
  const sliderControl = labelOnlyControl ? node({ "aria-label": "强度" }) : node({}, "强度");
  const slider = node();
  slider.getAttribute = name => ({ "aria-valuemin": "0", "aria-valuemax": "4",
    "aria-valuenow": invalidSlider ? "invalid" : String(value) })[name] ?? null;
  slider.closest = () => sliderControl;
  const radios = ["Instant", "Fast", "High", "Extra High", "Pro"].map((label, index) => {
    const radio = node({}, label);
    radio.getAttribute = name => name === "aria-checked" ? String(value === index) : null;
    return radio;
  });
  const ordinalStatus = node();
  Object.defineProperty(ordinalStatus, "innerText", { get: () => ordinalText
    ?? `5.6 ${(ordinalLabels ?? ["极速", "中", "高", "超高", "专业"])[value]}，第 ${value + 1} 项，共 5 项。` });
  const menu = node({ role: "menu" }, "使用左右方向键调整强度");
  menu.matches = () => false;
  menu.querySelector = () => ordinal ? null : slider;
  menu.querySelectorAll = selector => {
    if (!ordinal) return selector.includes('[role="slider"]') ? [slider] : radios;
    if (selector === '[role="slider"]') return unmarkedSlider ? [slider] : [];
    if (selector === '[role="status"]') return [ordinalStatus];
    if (selector === '[role="menuitem"]') return ambiguousControl ? [sliderControl, sliderControl] : [sliderControl];
    return [];
  };
  document.getElementById = id => id === "effort-menu" && !unrelatedMenu ? menu : null;
  document.querySelectorAll = selector => selector.includes("#prompt-textarea") ? [composer]
    : selector === '[data-model-reasoning-effort-slider] [role="slider"]' ? (ordinal ? [] : [slider]) : [menu];
  const context = { document, location: { href: "https://chatgpt.com/?temporary-chat=true" },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }) };
  let attached = false;
  const debuggerClient = {
    isAttached: () => attached,
    attach() { attached = true; }, detach() { attached = false; },
    async sendCommand(method, params) {
      if (method === "Runtime.evaluate") {
        return { result: { value: vm.runInNewContext(params.expression, context) } };
      }
      calls.push({ method, ...params });
      if (method === "Input.dispatchKeyEvent" && params.type === "keyDown") {
        assert.equal(document.activeElement, sliderControl, "arrow input needs the owned slider focus");
        if (params.key === "ArrowLeft") value--;
        else if (params.key === "ArrowRight") value++;
        else assert.fail("Unexpected selection key: " + params.key);
      } else if (method !== "Input.dispatchMouseEvent" && method !== "Input.dispatchKeyEvent") {
        assert.fail("Unexpected side-effect port: " + method);
      }
    },
  };
  const host = Object.create(BrowserHost.prototype);
  Object.assign(host, { dispatchTrustedKey, dispatchTrustedClick, evaluatePage,
    view: { webContents: { debugger: debuggerClient,
      getURL: () => context.location.href,
      sendInputEvent(event) { calls.push({ method: "sendInputEvent", ...event }); },
    } } });
  return { host, calls, value: () => value, attached: () => attached };
}

test("visible effort slider takes precedence over colocated radio markers", async () => {
  const f = fixture();
  const menu = await f.host.readEffortMenu(2);
  assert.equal(menu.target, null);
  assert.deepEqual(JSON.parse(JSON.stringify(menu.slider)), { min: 0, max: 4, value: 4 });
  assert.equal(f.calls.length, 0);
});

test("hybrid effort layout reaches and confirms index 2 through bounded arrow input", async () => {
  const f = fixture();
  const result = await f.host.selectHighEffort({ readyTimeoutMs: 100, optionTimeoutMs: 100,
    confirmTimeoutMs: 20, pollMs: 1 });
  assert.deepEqual(result, { effort: "High", changed: true });
  assert.equal(f.value(), 2);
  assert.deepEqual(f.calls.filter(c => c.method === "Input.dispatchKeyEvent").map(c => [c.type, c.key]),
    [["keyDown", "ArrowLeft"], ["keyUp", "ArrowLeft"], ["keyDown", "ArrowLeft"], ["keyUp", "ArrowLeft"]]);
  assert.equal(f.calls.filter(c => c.method === "Input.dispatchMouseEvent").length, 0);
  assert.equal(f.attached(), false);
});

test("already selected hybrid slider does not dispatch another selection", async () => {
  const f = fixture({ value: 2 });
  const result = await f.host.selectHighEffort({ readyTimeoutMs: 100, optionTimeoutMs: 100,
    confirmTimeoutMs: 20, pollMs: 1 });
  assert.deepEqual(result, { effort: "High", changed: false });
  assert.equal(f.calls.filter(c => c.method.startsWith("Input.")).length, 0);
});

test("malformed visible slider cannot fall back to colocated radio markers", async () => {
  const f = fixture({ invalidSlider: true });
  await assert.rejects(f.host.selectHighEffort({ readyTimeoutMs: 5, optionTimeoutMs: 5,
    confirmTimeoutMs: 5, pollMs: 1 }), /selector did not expose/);
  assert.equal(f.calls.filter(c => c.method.startsWith("Input.")).length, 0);
});

test("trusted key adapter supports only Enter and the two required slider arrows", async () => {
  for (const [key, code] of [["Enter", 13], ["ArrowLeft", 37], ["ArrowRight", 39]]) {
    let attached = false;
    const sent = [], client = { isAttached: () => attached, attach() { attached = true; },
      detach() { attached = false; }, async sendCommand(method, params) { sent.push({ method, ...params }); } };
    await dispatchTrustedKey({ debuggerClient: client, key });
    assert.deepEqual(sent.map(e => [e.type, e.key, e.windowsVirtualKeyCode, e.nativeVirtualKeyCode]),
      [["keyDown", key, code, code], ["keyUp", key, code, code]]);
    assert.equal(sent[0].text, key === "Enter" ? "\r" : undefined);
    assert.equal(attached, false);
  }
  let invoked = false;
  await assert.rejects(dispatchTrustedKey({ debuggerClient: { isAttached() { invoked = true; } }, key: "Delete" }), /Unsupported CDP key/);
  assert.equal(invoked, false);
});

// The 2026-09-27 ordinary setup failure exposed this accessibility structure:
// an owned menu, status "5.6 中，第 2 项，共 5 项。", instructions, and menuitem
// "强度", with no accessible slider. This is a semantic fixture, not captured HTML.
test("owned ordinal effort status reaches High without a slider role", async () => {
  const f = fixture({ ordinal: true, value: 1 });
  const result = await f.host.selectHighEffort({ readyTimeoutMs: 100, optionTimeoutMs: 5,
    confirmTimeoutMs: 20, pollMs: 1 });
  assert.deepEqual(result, { effort: "High", changed: true });
  assert.equal(f.value(), 2);
  assert.deepEqual(f.calls.filter(c => c.method === "Input.dispatchKeyEvent").map(c => [c.type, c.key]),
    [["keyDown", "ArrowRight"], ["keyUp", "ArrowRight"]]);
});

test("owned already-High ordinal status is a no-op", async () => {
  const f = fixture({ ordinal: true, value: 2 });
  const result = await f.host.selectHighEffort({ readyTimeoutMs: 100, optionTimeoutMs: 5,
    confirmTimeoutMs: 20, pollMs: 1 });
  assert.deepEqual(result, { effort: "High", changed: false });
  assert.equal(f.calls.filter(c => c.method.startsWith("Input.")).length, 0);
});

test("owned ordinal menu tolerates an unmarked slider and uses the named intensity control", async () => {
  const f = fixture({ ordinal: true, value: 1, unmarkedSlider: true, labelOnlyControl: true });
  const result = await f.host.selectHighEffort({ readyTimeoutMs: 100, optionTimeoutMs: 5,
    confirmTimeoutMs: 20, pollMs: 1 });
  assert.deepEqual(result, { effort: "High", changed: true });
  assert.equal(f.value(), 2);
  assert.deepEqual(f.calls.filter(c => c.method === "Input.dispatchKeyEvent").map(c => [c.type, c.key]),
    [["keyDown", "ArrowRight"], ["keyUp", "ArrowRight"]]);
});

// The real 2026-09-28 ordinary smoke reached "5.6 极高，第 4 项，共 5 项。"
// after one ArrowLeft from Pro and stopped before submission. Preserve the
// bounded ordinal/label match; only this observed fourth-position alias is new.
test("observed 极高 fourth ordinal is recognized without dispatching input", async () => {
  const f = fixture({ ordinal: true, value: 3, ordinalText: "5.6 极高，第 4 项，共 5 项。",
    unmarkedSlider: true, labelOnlyControl: true });
  const menu = await f.host.readEffortMenu(2);
  assert.deepEqual(JSON.parse(JSON.stringify(menu.slider)), { min: 0, max: 4, value: 3 });
  assert.equal(f.calls.length, 0);
});

test("ordinal Pro traverses observed 极高 to High with two bounded arrows", async () => {
  const f = fixture({ ordinal: true, value: 4,
    ordinalLabels: ["极速", "中", "高", "极高", "专业"],
    unmarkedSlider: true, labelOnlyControl: true });
  const result = await f.host.selectHighEffort({ readyTimeoutMs: 100, optionTimeoutMs: 5,
    confirmTimeoutMs: 20, pollMs: 1 });
  assert.deepEqual(result, { effort: "High", changed: true });
  assert.equal(f.value(), 2);
  assert.deepEqual(f.calls.filter(c => c.method === "Input.dispatchKeyEvent").map(c => [c.type, c.key]),
    [["keyDown", "ArrowLeft"], ["keyUp", "ArrowLeft"], ["keyDown", "ArrowLeft"], ["keyUp", "ArrowLeft"]]);
  assert.equal(f.calls.filter(c => c.method === "Input.dispatchMouseEvent").length, 0);
  assert.equal(f.attached(), false);
});

test("ordinal selector rejection reports only a bounded reason code", async () => {
  for (const [options, reason] of [
    [{ unrelatedMenu: true }, "owned_menu_missing"],
    [{ ambiguousControl: true }, "control_ambiguous"],
    [{ ordinalText: "private diagnostic sentinel" }, "status_format"],
  ]) {
    const f = fixture({ ordinal: true, value: 1, ...options });
    const menu = await f.host.readEffortMenu(2);
    assert.equal(menu.ordinalReason, reason);
    await assert.rejects(f.host.waitForEffortMenu(2, 5, 1), error => {
      assert.match(error.message, new RegExp("ordinalReason=" + reason));
      assert.doesNotMatch(error.message, /private diagnostic sentinel/);
      return true;
    });
    assert.equal(f.calls.filter(c => c.method.startsWith("Input.")).length, 0);
  }
});

test("ordinal fallback rejects inconsistent labels, invalid ranges, ambiguous or unrelated controls", async () => {
  for (const options of [
    { ordinalText: "5.6 高，第 2 项，共 5 项。" },
    { ordinalText: "5.6 Extra High，第 3 项，共 5 项。" },
    { ordinalText: "5.6 极高，第 3 项，共 5 项。" },
    { ordinalText: "5.6 中，第 2 项，共 6 项。" },
    { ordinalText: "5.6 中，第 0 项，共 5 项。" },
    { ordinalText: "5.6 中，第 2 项，共 1 项。" },
    { ordinalText: "5.6 未知，第 2 项，共 5 项。" },
    { ambiguousControl: true },
    { unrelatedMenu: true },
  ]) {
    const f = fixture({ ordinal: true, value: 1, ...options });
    await assert.rejects(f.host.selectHighEffort({ readyTimeoutMs: 5, optionTimeoutMs: 5,
      confirmTimeoutMs: 5, pollMs: 1 }), /selector did not expose/);
    assert.equal(f.calls.filter(c => c.method.startsWith("Input.")).length, 0);
  }
});

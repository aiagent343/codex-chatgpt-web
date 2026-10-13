"use strict";
// Full production ES modules; all DOM/HTTP/SSE ports below are offline delegates.
// This is a code regression test, not browser acceptance or backend execution proof.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const webRoot = path.resolve(__dirname, "../src/workbench/web");

class Element {
  constructor(id = "") {
    this.id = id; this.value = ""; this.textContent = ""; this.dataset = {};
    this.disabled = false; this.children = []; this.events = new Map();
    this.style = { setProperty() {} }; this.scrollHeight = 24;
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: n => classes.has(n),
      toggle(n, force) {
        const next = force ?? !classes.has(n);
        if (next) classes.add(n); else classes.delete(n);
        return next;
      },
    };
  }
  addEventListener(name, callback) {
    if (!this.events.has(name)) this.events.set(name, []);
    this.events.get(name).push(callback);
  }
  fire(name, detail = {}) {
    for (const callback of this.events.get(name) || []) {
      callback({ preventDefault() {}, target: this, ...detail });
    }
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  cloneNode() { return new Element(this.id); }
  closest() { return this; }
  setAttribute(name, value) { this[name] = value; }
  focus() {}
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate, description) {
  for (let i = 0; i < 80; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail("Offline fixture did not reach " + description);
}

async function loadPage(mode) {
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) elements.set(id, new Element(id));
    return elements.get(id);
  };
  const suggestion = new Element("suggestion");
  suggestion.dataset.prompt = "offline submission fixture";
  const requests = [], pending = [], streams = [];
  const current = {
    id: "offline-conversation", title: "Offline fixture", status: "idle",
    cwd: "offline-directory", model: "chatgpt-web/medium", resumable: true,
    updatedAt: "2026-09-21T00:00:00.000Z",
  };
  const detail = () => ({
    conversation: { ...current }, messages: [], attachments: [], artifacts: [], approvals: [],
  });
  const response = (payload, status = 200) => ({
    status, ok: status >= 200 && status < 300, json: async () => payload,
  });
  let created = mode !== "create";
  const context = vm.createContext({
    document: {
      getElementById: el,
      querySelector: selector => {
        assert.equal(selector, 'meta[name="workbench-csrf"]');
        return { content: "offline-csrf" };
      },
      querySelectorAll: selector => {
        assert.equal(selector, ".suggestion"); return [suggestion];
      },
      createElement: tag => new Element(tag),
    },
    window: { addEventListener() {} },
    Headers, URLSearchParams,
    Option: class extends Element { constructor(text, value) { super(); this.textContent = text; this.value = value; } },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1,
    EventSource: class {
      constructor(url) { this.url = url; this.events = new Map(); streams.push(this); }
      addEventListener(name, cb) { this.events.set(name, cb); }
      close() { this.closed = true; }
    },
    fetch: async (url, options) => {
      const method = options.method || "GET";
      const record = { url, method, body: options.body ? JSON.parse(options.body) : null };
      requests.push(record);
      if (method !== "GET") assert.equal(options.headers.get("x-workbench-csrf"), "offline-csrf");
      if (url === "/api/bootstrap" && method === "GET") return response({
        models: [], defaultCwd: current.cwd, health: { status: "ok" },
        port: 0, version: "offline", activeConversationId: created ? current.id : null,
      });
      if (url.startsWith("/api/conversations?") && method === "GET")
        return response({ conversations: created ? [{ ...current }] : [] });
      if (url === "/api/conversations" && method === "POST" && mode === "create")
        return new Promise(resolve => pending.push(() => {
          created = true; resolve(response({ conversation: { ...current } }));
        }));
      if (url === "/api/conversations/" + current.id && method === "GET") return response(detail());
      if (url === "/api/conversations/" + current.id && method === "PATCH" && mode === "cwd")
        return new Promise(resolve => pending.push(() => resolve(response({ conversation: { ...current, cwd: record.body.cwd } }))));
      if (url === "/api/conversations/" + current.id + "/turns" && method === "POST") {
        return response({ userMessage: {
          id: "offline-message-" + requests.filter(r => r.url.endsWith("/turns")).length,
          seq: 1, eventType: "USER", content: record.body.prompt,
          createdAt: "2026-09-21T00:00:00.000Z",
        } }, 202);
      }
      throw new Error("Unexpected offline route: " + method + " " + url);
    },
  });
  const modules = new Map();
  async function load(file) {
    if (modules.has(file)) return modules.get(file);
    const source = fs.readFileSync(file, "utf8");
    const module = new vm.SourceTextModule(source, { context, identifier: file });
    modules.set(file, module);
    await module.link(specifier => {
      assert(["./tool-view.js", "./mission-state.js", "./approval-state.js"].includes(specifier));
      return load(path.resolve(webRoot, specifier));
    });
    return module;
  }
  const module = await load(path.join(webRoot, "app.js"));
  await module.evaluate();
  await until(() => mode === "create"
    ? el("prompt").disabled
    : streams.length === 1, "initial production init completion");
  return { el, suggestion, requests, pending };
}

for (const mode of ["create", "cwd"]) {
  test("one pending submission across real event handlers: " + mode, async () => {
    const page = await loadPage(mode);
    const { el, suggestion, requests, pending } = page;
    const prompt = "offline submission fixture";
    if (mode === "cwd") {
      el("cwd").value = "offline-changed-directory";
      el("cwd").fire("input");
      el("prompt").value = prompt;
      el("composer").fire("submit");
    } else {
      // Empty-state suggestion is the existing enabled entry when no conversation exists.
      suggestion.fire("click");
    }
    await until(() => pending.length >= 1, "first pre-turn HTTP wait");
    if (mode === "cwd") el("prompt").fire("keydown", { key: "Enter", shiftKey: false, isComposing: false });
    else suggestion.fire("click");
    await tick(); await tick();
    const preWrites = pending.length;
    const disabledDuringWait = el("send-turn").disabled;
    for (const resolve of pending) resolve();
    await until(() => requests.filter(r => r.method === "POST" && r.url.endsWith("/turns")).length >= 1,
      "turn request after gate release");
    for (let i = 0; i < 12; i++) await tick();
    const turns = requests.filter(r => r.method === "POST" && r.url.endsWith("/turns"));
    // Preserve all observed counts before asserting so pre-fix failures remain informative.
    console.log(JSON.stringify({ mode, preWrites, turnPosts: turns.length,
      disabledDuringWait, bodies: turns.map(r => r.body), realHttp: 0, backendOperations: "NOT_OBSERVED" }));
    assert.equal(preWrites, 1, "pending submit must not repeat its pre-turn write");
    assert.equal(turns.length, 1, "pending submit must produce one turn request");
    assert.equal(disabledDuringWait, true, "rendering must preserve the submit lock");
    assert.deepEqual(turns[0].body, { prompt, attachmentIds: [] });
    assert.equal(el("prompt").value, "");
  });
}

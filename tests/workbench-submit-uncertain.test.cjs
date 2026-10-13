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
  const requests = [], pending = [], streams = [];
  const conversation = {
    id: "offline-uncertain-conversation", title: "Uncertain transport fixture", status: "idle",
    cwd: "offline-directory", model: "chatgpt-web/medium", resumable: true,
    updatedAt: "2026-09-21T00:00:00.000Z",
  };
  const response = (payload, status = 200) => ({
    status, ok: status >= 200 && status < 300, json: async () => payload,
  });
  let acknowledged = false;
  const context = vm.createContext({
    document: {
      getElementById: el,
      querySelector: selector => {
        assert.equal(selector, 'meta[name="workbench-csrf"]');
        return { content: "offline-csrf" };
      },
      querySelectorAll: selector => { assert.equal(selector, ".suggestion"); return []; },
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
        models: [], defaultCwd: conversation.cwd, health: { status: "ok" },
        port: 0, version: "offline", activeConversationId: conversation.id, unsettledAttachmentUploadCount: 0,
      });
      if (url.startsWith("/api/conversations?") && method === "GET") {
        if (acknowledged) return new Promise(resolve => pending.push(() =>
          resolve(response({ error: { message: "offline list refresh unavailable" } }, 503))));
        return response({ conversations: [{ ...conversation }] });
      }
      if (url === "/api/conversations/" + conversation.id && method === "GET")
        return response({ conversation: { ...conversation }, messages: [], attachments: [], artifacts: [], approvals: [] });
      if (url === "/api/conversations/" + conversation.id + "/turns" && method === "POST") {
        if (mode === "invalid-prompt") return response({ error: { code: "invalid_prompt", message: "offline invalid prompt" } }, 400);
        if (mode === "oversize") return response({ error: { code: "body_too_large", message: "Request body is too large" } }, 413);
        if (mode === "untyped-413") return response({ error: { message: "Request body is too large" } }, 413);
        if (mode === "wrong-status-size") return response({ error: { code: "body_too_large", message: "unexpected downstream failure" } }, 500);
        if (mode === "lost-response") throw new TypeError("offline response lost after possible acceptance");
        if (mode === "malformed-ack") return response({}, 202);
        if (mode === "server-error") return response({ error: { code: "internal_error", message: "offline server outcome unknown" } }, 500);
        acknowledged = true;
        return response({ userMessage: {
          id: "offline-confirmed-user-message", seq: 1, eventType: "USER",
          content: record.body.prompt, createdAt: "2026-09-21T00:00:00.000Z",
        } }, 202);
      }
      throw new Error("Unexpected offline route: " + method + " " + url);
    },
  });
  const modules = new Map();
  async function load(file) {
    if (modules.has(file)) return modules.get(file);
    const module = new vm.SourceTextModule(fs.readFileSync(file, "utf8"), { context, identifier: file });
    modules.set(file, module);
    await module.link(specifier => {
      assert(["./tool-view.js", "./mission-state.js", "./approval-state.js"].includes(specifier));
      return load(path.resolve(webRoot, specifier));
    });
    return module;
  }
  const module = await load(path.join(webRoot, "app.js"));
  await module.evaluate();
  await until(() => streams.length === 1, "initial production init completion");
  return { el, requests, pending };
}


for (const mode of ["lost-response", "malformed-ack", "server-error", "invalid-prompt", "oversize", "untyped-413", "wrong-status-size"]) {
  test("uncertain submission cannot be replayed through production handlers: " + mode, async () => {
    const { el, requests } = await loadPage(mode);
    const prompt = "new offline transport uncertainty regression";
    el("prompt").value = prompt;
    el("composer").fire("submit");
    await until(() => el("toast").textContent !== "", "submission outcome notice");
    for (let i = 0; i < 8; i++) await tick();
    const disabledAfterResult = el("send-turn").disabled;
    const inputAfterResult = el("prompt").value;
    const notice = el("submission-notice").textContent;
    if (!["invalid-prompt", "oversize"].includes(mode)) {
      // Deliberate manual replay, not a second real request. All fetches are delegates.
      el("prompt").value = prompt;
      el("prompt").fire("keydown", { key: "Enter", shiftKey: false, isComposing: false });
      el("composer").fire("submit");
      for (let i = 0; i < 12; i++) await tick();
    }
    const posts = requests.filter(r => r.method === "POST" && r.url.endsWith("/turns"));
    console.log(JSON.stringify({ mode, turnPosts: posts.length, disabledAfterResult,
      inputAfterResult, notice, realHttp: 0, realModel: 0, backendOutcome: "NOT_OBSERVED" }));
    assert.equal(posts.length, 1, "unknown result must not enable manual replay");
    assert.deepEqual(posts[0].body, { prompt, attachmentIds: [] });
    if (["invalid-prompt", "oversize"].includes(mode)) {
      assert.equal(disabledAfterResult, false, "proven pre-USER validation refusal releases page admission");
      assert.equal(inputAfterResult, prompt);
      assert.equal(notice, "");
    } else {
      assert.equal(disabledAfterResult, true);
      assert.equal(inputAfterResult, "", "unknown original is not restored as a retryable draft");
      assert.match(notice, /提交结果未知/);
      assert.match(notice, /不要.*重发/);
      assert.equal(el("send-turn").disabled, true, "later handlers do not clear uncertainty");
    }
  });
}

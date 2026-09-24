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
    id: "offline-ack-conversation", title: "Acknowledgement fixture", status: "idle",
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
        port: 0, version: "offline", activeConversationId: conversation.id,
      });
      if (url.startsWith("/api/conversations?") && method === "GET") {
        if (acknowledged) return new Promise(resolve => pending.push(() =>
          resolve(response({ error: { message: "offline list refresh unavailable" } }, 503))));
        return response({ conversations: [{ ...conversation }] });
      }
      if (url === "/api/conversations/" + conversation.id && method === "GET")
        return response({ conversation: { ...conversation }, messages: [], attachments: [], artifacts: [], approvals: [] });
      if (url === "/api/conversations/" + conversation.id + "/turns" && method === "POST") {
        if (mode === "refused") return response({ error: { message: "offline admission refused" } }, 409);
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

for (const mode of ["ack-empty", "ack-new-draft", "refused"]) {
  test("submission acknowledgement is not erased by list failure: " + mode, async () => {
    const { el, requests, pending } = await loadPage(mode);
    const prompt = "offline acknowledgement fixture";
    const nextDraft = mode === "ack-new-draft" ? "new unsent draft after acknowledgement" : "";
    el("prompt").value = prompt;
    el("composer").fire("submit");
    if (mode !== "refused") {
      await until(() => pending.length === 1, "post-acknowledgement list refresh");
      assert.equal(el("prompt").value, "", "submission cleared before acknowledgement refresh");
      if (nextDraft) { el("prompt").value = nextDraft; el("prompt").fire("input"); }
      pending[0]();
    }
    await until(() => el("toast").textContent !== "", "error indication");
    for (let i = 0; i < 8; i++) await tick();
    const timeline = el("timeline").children;
    const confirmed = timeline.filter(item => item.dataset.seq === "1");
    const observation = {
      mode, turnPosts: requests.filter(r => r.method === "POST" && r.url.endsWith("/turns")).length,
      listGets: requests.filter(r => r.method === "GET" && r.url.startsWith("/api/conversations?")).length,
      input: el("prompt").value, toast: el("toast").textContent,
      conversationStatus: el("conversation-status").textContent,
      confirmedMessageCount: confirmed.length,
      confirmedMessageBody: confirmed[0]?.children[1]?.innerHTML || null,
      sendDisabled: el("send-turn").disabled, realHttp: 0,
    };
    console.log("ACK_HANDOFF " + JSON.stringify(observation));
    assert.equal(observation.turnPosts, 1, "no automatic resubmission");
    if (mode === "refused") {
      assert.equal(observation.listGets, 1, "rejected submit never reaches post-ack refresh");
      assert.equal(observation.input, prompt);
      assert.equal(observation.confirmedMessageCount, 0);
      assert.equal(observation.toast, "offline admission refused");
      assert.equal(observation.conversationStatus, "空闲");
      assert.equal(observation.sendDisabled, false, "submit lock released after explicit refusal");
    } else {
      assert.equal(observation.listGets, 2);
      assert.equal(observation.input, nextDraft, "confirmed original must not be restored over current draft");
      assert.equal(observation.confirmedMessageCount, 1);
      assert.equal(observation.confirmedMessageBody, "<p>" + prompt + "</p>");
      assert.equal(observation.conversationStatus, "运行中");
      assert.equal(observation.sendDisabled, true);
      assert.equal(observation.toast, "消息已发送，但对话列表刷新失败：offline list refresh unavailable");
    }
  });
}

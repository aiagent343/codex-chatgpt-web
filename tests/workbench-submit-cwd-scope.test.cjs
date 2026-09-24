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
    id: "offline-cwd-conversation", title: "Directory preparation fixture", status: "idle",
    cwd: "offline-directory", model: "chatgpt-web/medium", resumable: true,
    updatedAt: "2026-09-21T00:00:00.000Z",
  };
  const response = (payload, status = 200) => ({
    status, ok: status >= 200 && status < 300, json: async () => payload,
  });
  const other = { ...conversation, id: "offline-other-conversation", title: "Other draft conversation" };
  const attachment = id => ({ id: "attachment-" + id, conversationId: id, filename: id + ".txt", sizeBytes: 7, status: "ready" });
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
      if (url.startsWith("/api/conversations?") && method === "GET")
        return response({ conversations: [{ ...conversation }, { ...other }] });
      const selected = [conversation, other].find(item => url === "/api/conversations/" + item.id);
      if (selected && method === "GET") return response({
        conversation: { ...selected }, messages: [], artifacts: [], approvals: [],
        attachments: [attachment(selected.id)],
      });
      if (url === "/api/conversations/" + conversation.id && method === "PATCH") {
        return new Promise(resolve => pending.push(() => {
          if (mode === "rejected") return resolve(response({
            error: { code: "invalid_cwd", message: "offline cwd rejected" },
          }, 400));
          conversation.cwd = record.body.cwd;
          resolve(response({ conversation: { ...conversation } }));
        }));
      }
      if (url === "/api/conversations/" + conversation.id + "/turns" && method === "POST") {
        conversation.status = "running";
        return response({ runId: "offline-cwd-run-A", userMessage: {
          id: "offline-cwd-message-A", conversationId: conversation.id, seq: 1,
          eventType: "USER", content: record.body.prompt, createdAt: "2026-09-23T00:00:00.000Z",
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


for (const mode of ["persisted", "rejected", "unchanged-view"]) {
  test("cwd preparation cannot dispatch across a changed conversation: " + mode, async () => {
    const { el, requests, pending } = await loadPage(mode);
    el("prompt").value = "offline original conversation A input";
    el("cwd").value = "A-selected-directory";
    el("cwd").fire("input");
    el("composer").fire("submit");
    await until(() => pending.length === 1, "original cwd PATCH waiting");
    const switching = mode !== "unchanged-view";
    if (switching) {
      el("conversation-list").children.find(item => item.dataset.id === "offline-other-conversation").fire("click");
      await until(() => el("conversation-title").textContent === "Other draft conversation", "B selected during cwd preparation");
      el("prompt").value = "unsent draft belonging to B";
      el("cwd").value = "B-unsaved-directory";
      el("cwd").fire("input");
      el("attachment-input").value = "B-current-selection";
    }
    const attachmentProjection = JSON.stringify(el("composer-attachments").children);
    pending[0]();
    for (let i = 0; i < 20; i++) await tick();
    const observation = {
      mode, title: el("conversation-title").textContent,
      status: el("conversation-status").textContent,
      draft: el("prompt").value, cwd: el("cwd").value,
      selectedFile: el("attachment-input").value,
      attachmentsPreserved: JSON.stringify(el("composer-attachments").children) === attachmentProjection,
      patches: requests.filter(r => r.method === "PATCH"),
      posts: requests.filter(r => r.url.endsWith("/turns") && r.method === "POST"),
      realHttp: 0, backendOperations: "NOT_OBSERVED",
    };
    console.log(JSON.stringify(observation));
    assert.equal(observation.patches.length, 1);
    assert.equal(observation.patches[0].url, "/api/conversations/offline-cwd-conversation");
    assert.deepEqual(observation.patches[0].body, { cwd: "A-selected-directory", rememberCwd: true });
    if (switching) {
      assert.equal(observation.posts.length, 0, "view changed before turn POST: do not submit a mixed-context request");
      assert.equal(observation.title, "Other draft conversation");
      assert.equal(observation.status, "空闲");
      assert.equal(observation.draft, "unsent draft belonging to B", "cwd failure must not replace another draft");
      assert.equal(observation.cwd, "B-unsaved-directory");
      assert.equal(observation.selectedFile, "B-current-selection");
      assert.equal(observation.attachmentsPreserved, true);
    } else {
      assert.equal(observation.posts.length, 1, "unchanged view still submits normally");
      assert.deepEqual(observation.posts[0].body, {
        prompt: "offline original conversation A input", attachmentIds: ["attachment-offline-cwd-conversation"],
      });
      assert.equal(observation.title, "Directory preparation fixture");
      assert.equal(observation.status, "运行中");
      assert.equal(observation.draft, "");
      assert.equal(observation.cwd, "A-selected-directory");
    }
  });
}

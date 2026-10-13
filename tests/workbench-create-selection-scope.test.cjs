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
    id: "offline-initial-conversation", title: "Initial conversation", status: "idle",
    cwd: "offline-directory", model: "chatgpt-web/medium", resumable: true,
    updatedAt: "2026-09-21T00:00:00.000Z",
  };
  const response = (payload, status = 200) => ({
    status, ok: status >= 200 && status < 300, json: async () => payload,
  });
  const other = { ...conversation, id: "offline-other-conversation", title: "Other draft conversation" };
  const attachment = id => ({ id: "attachment-" + id, conversationId: id, filename: id + ".txt", sizeBytes: 7, status: "ready" });
  const created = { ...conversation, id: "offline-created-conversation", title: "Created conversation", cwd: "created-directory" };
  let createdOnServer = false;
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
        unsettledAttachmentUploadCount: 0,
      });
      if (url.startsWith("/api/conversations?") && method === "GET")
        return response({ conversations: [{ ...conversation }, { ...other }, ...(createdOnServer ? [{ ...created }] : [])] });
      if (url === "/api/conversations" && method === "POST") {
        const complete = () => { createdOnServer = true; return response({ conversation: { ...created } }, 201); };
        if (mode === "create-read") return complete();
        return new Promise(resolve => pending.push(() => resolve(complete())));
      }
      const selected = [conversation, other, created].find(item => url === "/api/conversations/" + item.id);
      if (selected && method === "GET") {
        const complete = () => response({
          conversation: { ...selected }, messages: [], artifacts: [], approvals: [],
          attachments: [attachment(selected.id)],
        });
        if (selected === created && mode === "create-read")
          return new Promise(resolve => pending.push(() => resolve(complete())));
        return complete();
      }
      if (url === "/api/conversations/" + created.id + "/turns" && method === "POST") {
        created.status = "running";
        return response({ runId: "offline-created-run", userMessage: {
          id: "offline-created-message", conversationId: created.id, seq: 1,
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
  return { el, requests, pending, streams };
}


for (const mode of ["create-post", "create-read", "normal-create"]) {
  test("late create/select chain honors a later conversation selection: " + mode, async () => {
    const { el, requests, pending, streams } = await loadPage(mode);
    el("new-conversation").fire("click");
    await until(() => pending.length === 1, "new conversation request boundary");
    const switching = mode !== "normal-create";
    if (switching) {
      el("conversation-list").children.find(item => item.dataset.id === "offline-other-conversation").fire("click");
      await until(() => el("conversation-title").textContent === "Other draft conversation", "later B selection");
      el("prompt").value = "B draft after selecting B";
      el("cwd").value = "B-local-directory-edit";
      el("cwd").fire("input");
      el("attachment-input").value = "B-file-selection";
    }
    const attachmentProjection = JSON.stringify(el("composer-attachments").children);
    pending[0]();
    for (let i = 0; i < 20; i++) await tick();
    if (!switching) {
      assert.equal(el("conversation-title").textContent, "Created conversation");
      el("prompt").value = "first input for created conversation";
      el("composer").fire("submit");
      for (let i = 0; i < 20; i++) await tick();
    }
    const observation = {
      mode, title: el("conversation-title").textContent, status: el("conversation-status").textContent,
      draft: el("prompt").value, cwd: el("cwd").value, selectedFile: el("attachment-input").value,
      attachmentsPreserved: JSON.stringify(el("composer-attachments").children) === attachmentProjection,
      creations: requests.filter(r => r.url === "/api/conversations" && r.method === "POST"),
      posts: requests.filter(r => r.url.endsWith("/turns") && r.method === "POST"),
      activeStreams: streams.filter(s => !s.closed).map(s => s.url),
      realHttp: 0, backendOperations: "NOT_OBSERVED",
    };
    console.log(JSON.stringify(observation));
    assert.equal(observation.creations.length, 1, "creation is never retried");
    assert.equal(observation.activeStreams.length, 1, "stale result must not add an orphan stream");
    if (switching) {
      assert.equal(observation.title, "Other draft conversation", "late create/read must not undo B selection");
      assert.equal(observation.posts.length, 0);
      assert.equal(observation.draft, "B draft after selecting B");
      assert.equal(observation.cwd, "B-local-directory-edit");
      assert.equal(observation.selectedFile, "B-file-selection");
      assert.equal(observation.attachmentsPreserved, true);
      assert.equal(observation.activeStreams[0], "/api/conversations/offline-other-conversation/events?after=0");
    } else {
      assert.equal(observation.title, "Created conversation");
      assert.equal(observation.posts.length, 1);
      assert.equal(observation.posts[0].url, "/api/conversations/offline-created-conversation/turns");
      assert.deepEqual(observation.posts[0].body, {
        prompt: "first input for created conversation", attachmentIds: ["attachment-offline-created-conversation"],
      });
      assert.equal(observation.status, "运行中");
    }
  });
}

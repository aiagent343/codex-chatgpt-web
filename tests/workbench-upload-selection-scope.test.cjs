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
  const requests = [], pending = [], streams = [], uploads = [];
  const conversation = {
    id: "offline-upload-A", title: "Upload A", status: "idle",
    cwd: "offline-directory", model: "chatgpt-web/medium", resumable: true,
    updatedAt: "2026-09-21T00:00:00.000Z",
  };
  const other = { ...conversation, id: "offline-upload-B", title: "Upload B" };
  const durable = { id: "B-existing-attachment", conversationId: other.id,
    filename: "B-existing.txt", sizeBytes: 7 };
  const response = (payload, status = 200) => ({
    status, ok: status >= 200 && status < 300, json: async () => payload,
  });
  // Explicit offline XHR delegate: abort dispatches synchronously; no load after abort.
  class OfflineXHR {
    constructor() { this.events = new Map(); this.headers = {}; this.upload = new Element(); }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(key, value) { this.headers[key] = value; }
    addEventListener(name, cb) { this.events.set(name, cb); }
    send(form) { this.form = form; this.sent = true; uploads.push(this); }
    abort() {
      assert(this.sent && !this.done);
      this.done = true; this.aborted = true;
      this.events.get("abort")();
    }
    succeed(id) {
      assert(this.sent && !this.done);
      this.done = true; this.status = 201;
      this.responseText = JSON.stringify({ attachment: {
        id, conversationId: this.url.split("/")[3],
        filename: this.form.entry.filename, sizeBytes: this.form.entry.file.size,
      } });
      this.events.get("load")();
    }
  }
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
    XMLHttpRequest: OfflineXHR,
    FormData: class { set(key, file, filename) { assert.equal(key, "file"); this.entry = { file, filename }; } },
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
      if (selected && method === "GET") {
        const complete = () => response({
          conversation: { ...selected }, messages: [], artifacts: [], approvals: [],
          attachments: selected === other ? [{ ...durable }] : [],
        });
        if (selected === other && mode === "switch")
          return new Promise(resolve => pending.push(() => resolve(complete())));
        return complete();
      }
      const submitted = [conversation, other].find(item => url === "/api/conversations/" + item.id + "/turns");
      if (submitted && method === "POST") {
        submitted.status = "running";
        return response({ runId: "offline-upload-run", userMessage: {
          id: "offline-upload-message", conversationId: submitted.id, seq: 1,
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
  return { el, requests, pending, streams, uploads };
}

for (const mode of ["switch", "normal"]) {
  test("ordinary attachment batch remains scoped across selection: " + mode, async () => {
    const { el, requests, pending, uploads } = await loadPage(mode);
    el("attachment-input").files = [{ name: "A-first.txt", size: 5 }, { name: "A-second.txt", size: 9 }];
    el("attachment-input").value = "A-selected";
    el("attachment-input").fire("change");
    await until(() => uploads.length === 1, "first upload");
    let uploadsBeforeBReady = null;
    if (mode === "switch") {
      el("conversation-list").children.find(item => item.dataset.id === "offline-upload-B").fire("click");
      await until(() => pending.length === 1, "B read pending");
      for (let i = 0; i < 10; i++) await tick();
      uploadsBeforeBReady = uploads.length;
      pending[0]();
      await until(() => el("conversation-title").textContent === "Upload B", "B selected");
      el("attachment-input").value = "B-new-file-selection";
      const originalBProjection = JSON.stringify(el("composer-attachments").children);
      // On old code the second A upload was started after the abort sweep.
      if (uploads[1]) uploads[1].succeed("A-second-uploaded");
      for (let i = 0; i < 10; i++) await tick();
      const beforeSubmit = {
        uploadsBeforeBReady, input: el("attachment-input").value,
        attachmentProjectionPreserved: originalBProjection === JSON.stringify(el("composer-attachments").children),
      };
      el("prompt").value = "B submission";
      el("composer").fire("submit");
      for (let i = 0; i < 10; i++) await tick();
      const posts = requests.filter(r => r.url.endsWith("/turns") && r.method === "POST");
      console.log(JSON.stringify({ mode, beforeSubmit, uploads: uploads.map(x => ({
        url: x.url, filename: x.form.entry.filename, aborted: !!x.aborted, done: !!x.done,
      })), posts, realNetwork: 0, realUserFiles: 0 }));
      assert.equal(uploads[0].aborted, true);
      assert.equal(uploadsBeforeBReady, 1, "navigation abort must not dispatch the next old batch item");
      assert.equal(beforeSubmit.input, "B-new-file-selection", "old batch must not clear another selection");
      assert.equal(beforeSubmit.attachmentProjectionPreserved, true);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].url, "/api/conversations/offline-upload-B/turns");
      assert.deepEqual(posts[0].body, { prompt: "B submission", attachmentIds: ["B-existing-attachment"] });
    } else {
      uploads[0].succeed("A-first-uploaded");
      await until(() => uploads.length === 2, "second sequential upload");
      uploads[1].succeed("A-second-uploaded");
      for (let i = 0; i < 10; i++) await tick();
      el("prompt").value = "A submission";
      el("composer").fire("submit");
      for (let i = 0; i < 10; i++) await tick();
      const posts = requests.filter(r => r.url.endsWith("/turns") && r.method === "POST");
      console.log(JSON.stringify({ mode, uploads: uploads.map(x => ({ url: x.url, filename: x.form.entry.filename })), posts, realNetwork: 0, realUserFiles: 0 }));
      assert.equal(uploads.length, 2);
      for (const upload of uploads) {
        assert.equal(upload.url, "/api/conversations/offline-upload-A/attachments");
        assert.equal(upload.headers["x-workbench-csrf"], "offline-csrf");
        assert.equal(upload.withCredentials, true);
      }
      assert.equal(posts.length, 1);
      assert.deepEqual(posts[0].body, { prompt: "A submission", attachmentIds: ["A-first-uploaded", "A-second-uploaded"] });
    }
  });
}

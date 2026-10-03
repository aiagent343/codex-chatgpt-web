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
  const requests = [], pending = [], streams = [], uploads = [], committed = [];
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
    commitWithoutReceipt() {
      committed.push({ id: "offline-committed-original", conversationId: "offline-upload-A", filename: this.form.entry.filename, sizeBytes: this.form.entry.file.size, status: "ready" });
    }
    networkError() {
      assert(this.sent && !this.done);
      this.done = true;
      this.events.get("error")();
    }
    rejectBeforeStore() {
      assert(this.sent && !this.done);
      this.done = true; this.status = 413;
      this.responseText = JSON.stringify({ error: { code: "attachment_too_large", message: "offline rejection before store" } });
      this.events.get("load")();
    }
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
        filename: this.form.entry.filename, sizeBytes: this.form.entry.file.size, status: "ready",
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
          attachments: selected === other ? [{ ...durable }] : committed.map(item => ({ ...item })),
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
  return { el, requests, pending, streams, uploads, committed };
}


for (const mode of ["error", "abort", "prewrite-rejection"]) {
  test("upload replay admission follows receipt certainty: " + mode, async () => {
    const { el, requests, uploads, committed } = await loadPage(mode);
    el("attachment-input").files = [{ name: "uncertain-upload.txt", size: 12 }];
    el("attachment-input").value = "selected";
    el("attachment-input").fire("change");
    await until(() => uploads.length === 1, "original upload");
    if (mode === "prewrite-rejection") {
      uploads[0].rejectBeforeStore();
    } else {
      // Possible server history, not a claim to execute actual storage in this fixture.
      uploads[0].commitWithoutReceipt();
      if (mode === "error") uploads[0].networkError();
      else el("composer-attachments").children[0].children.find(x => x.textContent === "取消").fire("click");
    }
    for (let i = 0; i < 10; i++) await tick();
    const findRetry = () => el("composer-attachments").children.flatMap(x => x.children).find(x => x.textContent === "重试");
    const retry = findRetry();
    const retryOffered = !!retry;
    if (retry) {
      retry.fire("click");
      await until(() => uploads.length === 2, "offered retry");
      uploads[1].succeed("offline-retry-receipt");
    }
    for (let i = 0; i < 10; i++) await tick();
    if (mode === "prewrite-rejection") {
      el("prompt").value = "submit acknowledged attachment";
      el("composer").fire("submit");
      for (let i = 0; i < 10; i++) await tick();
      const posts = requests.filter(r => r.url.endsWith("/turns") && r.method === "POST");
      console.log(JSON.stringify({ mode, retryOffered, uploads: uploads.length, committedFixtureCount: committed.length, posts, realNetwork: 0, realUserFiles: 0 }));
      assert.equal(retryOffered, true);
      assert.equal(uploads.length, 2);
      assert.equal(committed.length, 0, "known rejection fixture has no original commit");
      assert.equal(posts.length, 1);
      assert.deepEqual(posts[0].body, { prompt: "submit acknowledged attachment", attachmentIds: ["offline-retry-receipt"] });
      return;
    }
    // Read durable snapshot, then navigate. Neither action settles an uncorrelated upload.
    el("conversation-list").children.find(x => x.dataset.id === "offline-upload-A").fire("click");
    for (let i = 0; i < 10; i++) await tick();
    el("conversation-list").children.find(x => x.dataset.id === "offline-upload-B").fire("click");
    await until(() => el("conversation-title").textContent === "Upload B", "B selection");
    // A native change handler can still be queued; the handler itself must reject.
    el("attachment-input").files = [{ name: "another-selection.txt", size: 4 }];
    el("attachment-input").fire("change");
    for (let i = 0; i < 10; i++) await tick();
    for (const upload of uploads) if (!upload.done) upload.succeed("offline-later-receipt");
    for (let i = 0; i < 10; i++) await tick();
    el("prompt").value = "must remain draft while upload uncertain";
    el("composer").fire("submit");
    for (let i = 0; i < 10; i++) await tick();
    const posts = requests.filter(r => r.url.endsWith("/turns") && r.method === "POST");
    const observation = {
      mode, retryOffered, uploads: uploads.length, committedFixtureCount: committed.length,
      notice: el("submission-notice").textContent, addDisabled: el("add-attachment").disabled,
      sendDisabled: el("send-turn").disabled, draft: el("prompt").value, posts,
      realNetwork: 0, realUserFiles: 0, realStorage: 0,
    };
    console.log(JSON.stringify(observation));
    assert.equal(retryOffered, false, "unknown result must not offer blind retry");
    assert.equal(uploads.length, 1, "UNKNOWN cannot be cleared by snapshot/navigation or a new selection");
    assert.equal(posts.length, 0);
    assert.match(observation.notice, /上传结果未知/);
    assert.equal(observation.addDisabled, true);
    assert.equal(observation.sendDisabled, true);
    assert.equal(observation.draft, "must remain draft while upload uncertain");
  });
}

test("parallel upload cancellation remains available after another upload becomes unknown", async () => {
  const { el, uploads } = await loadPage("parallel-cancel");
  for (const name of ["first-parallel.txt", "second-parallel.txt"]) {
    el("attachment-input").files = [{ name, size: 6 }];
    el("attachment-input").fire("change");
    await until(() => uploads.length === (name.startsWith("first") ? 1 : 2), name + " dispatched");
  }
  uploads[0].networkError();
  for (let i = 0; i < 10; i++) await tick();
  const cancel = el("composer-attachments").children.flatMap(x => x.children).find(x => x.textContent === "取消");
  const cancelWasEnabled = !!cancel && !cancel.disabled;
  if (cancelWasEnabled) cancel.fire("click");
  for (let i = 0; i < 10; i++) await tick();
  console.log(JSON.stringify({ case: "parallel-cancel", cancelWasEnabled, secondAborted: !!uploads[1].aborted,
    uploads: uploads.length, notice: el("submission-notice").textContent, realNetwork: 0, realUserFiles: 0 }));
  assert.equal(cancelWasEnabled, true, "unknown fence must retain stop access for an existing upload");
  assert.equal(uploads[1].aborted, true);
  assert.equal(uploads.length, 2, "no upload is replayed");
  assert.match(el("submission-notice").textContent, /上传结果未知/);
});

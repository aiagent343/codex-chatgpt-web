const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { bindModelBrowserOpenCommand, parseOpenRequest } = require("../electron/model-browser-open-command.cjs");

const id = "10234567-89ab-4cde-8fab-0123456789ab";
const argv = requestId => ["launcher.exe", "--open-model-browser", `--model-browser-request-id=${requestId}`];
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}) {
  const files = options.files || new Map();
  const log = [], calls = [];
  let listener, available = true;
  const app = {
    requestSingleInstanceLock(data) { calls.push(["lock", data]); return options.lock !== false; },
    on(event, fn) { assert.equal(event, "second-instance"); listener = fn; },
  };
  const io = {
    mkdirSync() {},
    writeFileSync(filename, data, flags) {
      assert.equal(flags.flag, "wx");
      if (files.has(filename)) throw Object.assign(new Error("already consumed"), { code: "EEXIST" });
      if (options.failResult && filename.endsWith(".result.json")) throw new Error("result sink failed");
      files.set(filename, data);
    },
  };
  const result = bindModelBrowserOpenCommand({ app, argv: options.argv || ["launcher.exe"],
    userData: path.resolve("unit-memory-only"), io,
    isAvailable: () => available,
    assertBusinessIdle: options.preflight || (async () => {}),
    openModelBrowser: async () => { calls.push(["open"]); return options.open ? options.open() : { authenticated: false, authState: "MANUAL_AUTH_IN_PROGRESS" }; },
    showMainWindow: () => calls.push(["show"]), report: (event, detail) => log.push({ event, detail }),
    now: () => "2026-09-20T00:00:00.000Z" });
  return { files, log, calls, result, available: value => { available = value; },
    async deliver(args = argv(id), data = parseOpenRequest(args)) {
      listener({}, args, "ignored-cwd", data); await tick();
    },
    read(suffix) { const entry = [...files].find(([name]) => name.endsWith(suffix)); return entry && JSON.parse(entry[1]); },
  };
}

test("strict opt-in with a fresh UUID; unrelated normal invocations stay normal", () => {
  assert.equal(parseOpenRequest(["launcher.exe", "--hidden"]), null);
  assert.equal(parseOpenRequest(argv(id)).requestId, id);
  for (const args of [["--open-model-browser"], [`--model-browser-request-id=${id}`],
    [...argv(id), "--open-model-browser"], argv("../../escape"), [...argv(id), "--launcher-smoke-test"],
    [...argv(id), "--recovery-dependency=test-identity"], ["--open-model-browser=true", argv(id)[2]]]) {
    assert.throws(() => parseOpenRequest(args), /Invalid/);
  }
});

test("command-only forwards metadata but never initializes a receiver or opens locally", () => {
  for (const lock of [false, true]) {
    const f = fixture({ argv: argv(id), lock });
    assert.deepEqual(f.result, { commandOnly: true, gotLock: lock, forwarded: !lock });
    assert.deepEqual(f.calls, [["lock", parseOpenRequest(argv(id))]]);
    assert.equal(f.files.size, 0);
  }
});

test("normal second invocation still only shows the existing window", async () => {
  const f = fixture(); await f.deliver(["launcher.exe"], {});
  assert.deepEqual(f.calls.map(c => c[0]), ["lock", "show"]);
});

test("receiver rejects mismatched metadata, unavailable owner and duplicate delivery before opening", async () => {
  const f = fixture();
  await f.deliver(argv(id), { protocol: "model-browser-open-v1", requestId: id, extra: true });
  await f.deliver(["launcher.exe"], parseOpenRequest(argv(id)));
  f.available(false); await f.deliver();
  assert.equal(f.files.size, 0);
  assert.equal(f.calls.length, 1);
  f.available(true); await f.deliver(); await f.deliver();
  assert.equal(f.calls.filter(c => c[0] === "open").length, 1);
  assert.equal(f.read(".claim.json").status, "UNKNOWN");
  const receipt = f.read(".result.json");
  assert.equal(receipt.status, "OPEN_CALL_RETURNED");
  assert.equal(receipt.browser.authenticated, false);
  assert.equal(receipt.businessInputs, 0);
});

test("a pending open blocks another request without cancelling or retrying it", async () => {
  let resolve;
  const f = fixture({ open: () => new Promise(r => { resolve = r; }) });
  await f.deliver();
  await f.deliver(argv("20234567-89ab-4cde-8fab-0123456789ab"));
  assert.equal(f.calls.filter(c => c[0] === "open").length, 1);
  assert.equal(f.files.size, 1);
  resolve({ authenticated: false }); await tick();
  assert.equal(f.files.size, 2);
});

test("business preflight rejection never calls the opener and retains the original error", async () => {
  const f = fixture({ preflight: async () => { throw Object.assign(new Error("active mission"), { code: "BUSY" }); } });
  await f.deliver(); await f.deliver();
  assert.equal(f.calls.filter(c => c[0] === "open").length, 0);
  assert.equal(f.read(".result.json").status, "REJECTED_BEFORE_OPEN");
  assert.equal(f.read(".result.json").openAttempted, false);
  assert.deepEqual(f.read(".result.json").error, { name: "Error", message: "active mission", code: "BUSY" });
});

test("pending preflight excludes a second command and rechecks local state before opening", async () => {
  let finish;
  const f = fixture({ preflight: () => new Promise(resolve => { finish = resolve; }) });
  await f.deliver();
  await f.deliver(argv("20234567-89ab-4cde-8fab-0123456789ab"));
  assert.equal(f.files.size, 1);
  f.available(false); finish(); await tick();
  assert.equal(f.calls.filter(c => c[0] === "open").length, 0);
  assert.equal(f.read(".result.json").status, "REJECTED_BEFORE_OPEN");
});

test("failed opening retains original error and consumed claim after receiver recreation", async () => {
  const f = fixture({ open() { throw Object.assign(new Error("launch UNKNOWN"), { code: "EIO" }); } });
  await f.deliver();
  assert.deepEqual(f.read(".result.json").error, { name: "Error", message: "launch UNKNOWN", code: "EIO" });
  assert.equal(f.read(".result.json").status, "FAILED_OR_UNKNOWN");
  const restarted = fixture({ files: f.files }); await restarted.deliver();
  assert.equal(restarted.calls.length, 1);
});

test("missing result after an open is not success and cannot replay the consumed request", async () => {
  const f = fixture({ failResult: true }); await f.deliver();
  assert.equal(f.read(".result.json"), undefined);
  assert.equal(f.read(".claim.json").status, "UNKNOWN");
  const restarted = fixture({ files: f.files }); await restarted.deliver();
  assert.equal(restarted.calls.length, 1);
});

test("actual main startup prefix exits command-only before app ready or runtime construction", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");
  const start = source.indexOf("async function start() {");
  const boundary = source.indexOf("  await app.whenReady();", start);
  assert.ok(start > 0 && boundary > start);
  const prefix = source.slice(start, boundary) + "  reachedReady();\n}";
  for (const gotLock of [false, true]) {
    const exits = [];
    const context = vm.createContext({
      process: { argv: argv(id), platform: "win32" },
      app: { isPackaged: true, commandLine: { appendSwitch() {} }, getPath: () => "unit-memory-only",
        requestSingleInstanceLock: () => gotLock, on() { throw new Error("command should not register receiver"); } },
      launcherStartupPolicy: () => ({ deferred: false }), findFreePort: async () => 0,
      bindModelBrowserOpenCommand, lifecycle: { info() {} },
      commitAppExit: (code, reason) => exits.push({ code, reason }),
      commitAppQuit() { throw new Error("must use command-only exit"); },
      showMainWindow() { throw new Error("no UI"); }, openModelBrowser() { throw new Error("no browser"); },
      reachedReady() { throw new Error("must not initialize services"); },
    });
    await vm.runInContext(prefix + "\nstart()", context);
    assert.equal(exits.length, 1); assert.equal(exits[0].code, gotLock ? 2 : 0);
  }
  assert.match(source, /handle\("launcher:browser-open-model", openModelBrowser\)/);
  assert.match(source, /function openModelBrowser\(\) \{\s+return browserHost\.openLogin\(\);\s+\}/);
});

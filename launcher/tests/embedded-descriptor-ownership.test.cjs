"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const sourcePath = path.join(__dirname, "../electron/browser-host.cjs");
const ownerPid = 700, surfaceId = "new-surface";
const owned = () => ({ pid: ownerPid, surfaceId, authState: "AUTH_READY" });
const foreign = () => ({ pid: 600, surfaceId: "old-surface", authState: "AUTH_READY" });
function fixture(initial, readError) {
  let bytes = initial === undefined ? undefined : typeof initial === "string" ? initial : JSON.stringify(initial);
  const calls = { allocations: 0, navigations: 0, removes: 0, writes: 0 };
  const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
  const memoryFs = {
    readFileSync(target) {
      assert.equal(target, "/inert/launcher-browser.json");
      if (readError) throw readError;
      if (bytes === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return bytes;
    },
    rmSync(target) { assert.equal(target, "/inert/launcher-browser.json"); calls.removes++; bytes = undefined; },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(sourcePath, "utf8"), {
    module, Error, AggregateError, Buffer, URL, process: { pid: ownerPid },
    require(name) {
      if (name === "node:fs") return memoryFs;
      if (name === "node:crypto") return { randomBytes: () => ({ toString: () => surfaceId }) };
      if (name === "./atomic-file.cjs") return { writePrivateFileAtomic(target, value) {
        assert.equal(target, "/inert/launcher-browser.json"); calls.writes++; bytes = value;
      } };
      assert(["electron", "node:path", "./browser-helper-verifier.cjs", "./process-tree.cjs",
        "./cdp-input.cjs", "./browser-state.cjs"].includes(name), name);
      return denied;
    },
  }, { filename: "actual-browser-host.cjs" });
  const Host = module.exports.BrowserHost;
  Host.prototype.createHomeBrowserInstance = function () {
    calls.allocations++;
    return { webContents: { loadURL: async () => { calls.navigations++; } } };
  };
  Host.prototype.bindChatGptBackendRecovery = () => {};
  const create = () => new Host({ window: { on() {} }, descriptorPath: "/inert/launcher-browser.json",
    cdpPort: 1, control: {}, helper: {}, logger: {}, publishState() {}, manualAuthSafeMode: true });
  const bare = (authState = "AUTH_READY") => Object.assign(Object.create(Host.prototype), {
    descriptorPath: "/inert/launcher-browser.json", surfaceId, cdpPort: 1,
    state: { authState }, manualAuthSafeMode: true, control: {}, helper: {},
  });
  return { create, bare, calls, bytes: () => bytes };
}

for (const [label, descriptor] of [
  ["foreign process", foreign()], ["same PID different surface", { ...foreign(), pid: ownerPid }],
  ["malformed record", "{invalid"], ["null record", "null"],
]) {
  test(`constructor preserves ${label} evidence before allocating a browser view`, () => {
    const f = fixture(descriptor), before = f.bytes();
    assert.throws(f.create);
    assert.equal(f.bytes(), before);
    assert.deepEqual(f.calls, { allocations: 0, navigations: 0, removes: 0, writes: 0 });
  });
}
test("unreadable old descriptor is not treated as absent", () => {
  const failure = Object.assign(new Error("read denied"), { code: "EACCES" }), f = fixture(foreign(), failure);
  assert.throws(f.create, error => error === failure);
  assert.equal(f.calls.allocations, 0); assert.equal(f.calls.removes, 0); assert.equal(f.calls.writes, 0);
});
test("fresh manual-auth constructor remains descriptor-free", () => {
  const f = fixture(); const host = f.create();
  assert.equal(host.state.authState, "MANUAL_AUTH_REQUIRED"); assert.equal(f.bytes(), undefined);
  assert.deepEqual(f.calls, { allocations: 1, navigations: 1, removes: 0, writes: 0 });
});
for (const descriptor of [foreign(), { ...foreign(), pid: ownerPid }]) {
  test(`force removal cannot delete another descriptor surface (PID ${descriptor.pid})`, () => {
    const f = fixture(descriptor), before = f.bytes(); f.bare().removeDescriptor(true);
    assert.equal(f.bytes(), before); assert.equal(f.calls.removes, 0);
  });
}
for (const probe of [false, true]) {
  test(`publishing cannot overwrite another descriptor owner (probe ${probe})`, () => {
    const f = fixture(foreign()), before = f.bytes();
    assert.throws(() => f.bare().writeDescriptor({ allowManualAuthProbe: probe }));
    assert.equal(f.bytes(), before); assert.equal(f.calls.writes, 0);
  });
}
test("matching owner can update and revoke its own descriptor", () => {
  const f = fixture(owned()), host = f.bare();
  assert.equal(host.writeDescriptor(), true); assert.equal(JSON.parse(f.bytes()).surfaceId, surfaceId);
  host.state.authState = "MANUAL_AUTH_REQUIRED";
  assert.equal(host.writeDescriptor(), false); assert.equal(f.bytes(), undefined);
  assert.equal(f.calls.writes, 1); assert.equal(f.calls.removes, 1);
});
test("fresh authenticated host can publish a descriptor", () => {
  const f = fixture(); assert.equal(f.bare().writeDescriptor(), true);
  assert.equal(JSON.parse(f.bytes()).pid, ownerPid); assert.equal(f.calls.writes, 1);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { RuntimeSupervisor } = require("../electron/runtime-supervisor.cjs");

// Unit-level state/race tests. Actual bundled CLI + OS + HTTP evidence is separate.
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-exit-settlement-"));
  const supervisor = new RuntimeSupervisor({ app: {}, coreHome: root,
    logger: { info() {}, warn() {}, error() {} }, recoveryDependency: true,
    recoveryDatabaseCheckpoint: "a".repeat(64), recoveryStorageCheckpoint: "b".repeat(64),
    verifyRecoveryPreparation() {}, recoveryOwnerOperationIdentity: "unit-recovery-exit",
    recoveryOwnerDirectory: root });
  supervisor.recoveryOwnerStartClaimed = true;
  const child = { pid: 12345, exitCode: 1, signalCode: null };
  supervisor.recoveryOwnerChild = child;
  supervisor.writeState("stopping");
  return { supervisor, child, close() { fs.rmSync(root, { recursive: true, force: true }); } };
}

test("owned exit settles stopping to stopped without deleting the ownership record", async () => {
  const f = fixture();
  try {
    await f.supervisor.abortRecoveryStartup("unit-recovery-exit", { pid: f.child.pid });
    assert.equal(f.supervisor.readState().status, "stopped");
    assert.equal(f.supervisor.readState().recoveryOperationIdentity, "unit-recovery-exit");
    const before = fs.readFileSync(f.supervisor.statePath);
    await f.supervisor.abortRecoveryStartup("unit-recovery-exit", { pid: f.child.pid });
    assert.deepEqual(fs.readFileSync(f.supervisor.statePath), before);
  } finally { f.close(); }
});

test("settlement waits for startup's final failure write before publishing stopped", async () => {
  const f = fixture();
  try {
    let release;
    f.supervisor.startPromise = new Promise(resolve => { release = resolve; });
    const pending = f.supervisor.settleRecoveryOwnerExit(f.child);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.supervisor.readState().status, "stopping");
    f.supervisor.writeState("failed", "late startup cleanup");
    f.supervisor.startPromise = null;
    release();
    await pending;
    assert.equal(f.supervisor.readState().status, "stopped");
  } finally { f.close(); }
});

for (const [name, alter] of [
  ["foreign process owner", f => { const s=f.supervisor.readState(); s.ownerPid=process.pid+1; fs.writeFileSync(f.supervisor.statePath, JSON.stringify(s)); }],
  ["other phase", f => { const s=f.supervisor.readState(); s.recoveryOperationIdentity="another-phase"; fs.writeFileSync(f.supervisor.statePath, JSON.stringify(s)); }],
  ["live captured child", f => { f.child.exitCode=null; }],
  ["different captured child", f => { f.supervisor.recoveryOwnerChild={...f.child}; }],
  ["new daemon", f => { f.supervisor.daemon={pid:6789}; }],
  ["tunnel", f => { f.supervisor.tunnel={pid:6789}; }],
  ["persisted daemon", f => { const s=f.supervisor.readState(); s.daemonPid=6789; fs.writeFileSync(f.supervisor.statePath, JSON.stringify(s)); }],
  ["unproven ready state", f => { f.supervisor.writeState("ready"); }],
]) test("settlement refuses " + name + " and preserves bytes", async () => {
  const f=fixture();
  try {
    alter(f);
    const before=fs.readFileSync(f.supervisor.statePath);
    await assert.rejects(f.supervisor.settleRecoveryOwnerExit(f.child), /safely settled/);
    assert.deepEqual(fs.readFileSync(f.supervisor.statePath), before);
  } finally { f.close(); }
});

test("abort rejects a missing captured owner or wrong operation before stopping anything", async () => {
  const f=fixture();
  try {
    await assert.rejects(f.supervisor.abortRecoveryStartup("wrong-operation", {pid:f.child.pid}), /owner mismatch/);
    f.supervisor.recoveryOwnerChild=null;
    await assert.rejects(f.supervisor.abortRecoveryStartup("unit-recovery-exit", {pid:f.child.pid}), /owner mismatch/);
    assert.equal(f.supervisor.readState().status, "stopping");
  } finally { f.close(); }
});

test("settlement persistence failure is not reported as cleanup success", async () => {
  const f=fixture();
  try {
    const before=fs.readFileSync(f.supervisor.statePath);
    f.supervisor.writeState=()=>{throw Error("synthetic disk failure");};
    await assert.rejects(f.supervisor.settleRecoveryOwnerExit(f.child), /disk failure/);
    assert.deepEqual(fs.readFileSync(f.supervisor.statePath), before);
  } finally { f.close(); }
});

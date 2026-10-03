const a = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { runTrackedWindowsInstaller, safeInstallerLifecycleError } = require('../electron/windows-installer-lifecycle.cjs');
const EXE = 'C:\\fixture\\node.exe';
const row = (pid, parentPid, createdAtMs, executablePath = 'C:\\fixture\\helper.exe') => ({ pid, parentPid, createdAtMs, executablePath });
const root = row(40, 4, 100, EXE), parent = row(41, 40, 110);
async function run(samples, { closeAt = null, timeout = 40 } = {}) {
  const child = new EventEmitter(); child.pid = 40;
  let clock = 0, count = 0, killed = null, spawns = 0, result = null, error = null;
  try {
    result = await runTrackedWindowsInstaller({ installerPath: EXE, args: [], timeoutMs: timeout, terminationTimeoutMs: 30, pollMs: 10, now: () => clock, sleep: async ms => { clock += ms; }, spawnImpl: () => { spawns++; return child; }, captureRootIdentity: async () => ({ queryCompleted: true, auditScope: 'installer-root-identity-only', requestedPid: 40, present: true, process: root }), auditProcesses: async () => {
      const index = count++; if (index === closeAt) child.emit('close', 0, null);
      return { queryCompleted: true, processes: killed ? [] : samples[Math.min(index, samples.length - 1)] };
    }, terminateIdentities: async ids => { killed = ids; child.emit('close', 1, null); return { terminated: true }; } });
  } catch (e) { error = e; }
  a.equal(spawns, 1); return { result, error, killed, count };
}
test('parent PID reuse does not enroll the unrelated new child in termination', async () => {
  const reused = row(41, 900, 200, 'C:\\elsewhere\\git.exe'), foreign = row(42, 41, 210);
  const r = await run([[root, parent], [root, reused, foreign, row(43, 42, 220)]]);
  a.equal(r.error.code, 'installer_exit_timeout');
  a.deepEqual(r.killed.map(x => x.pid), [40]);
  a.deepEqual(r.error.details.trackedIdentities.map(x => x.pid), [40, 41]);
});
test('co-observed valid descendants remain tracked after their parent exits', async () => {
  const r = await run([[root, parent, row(42, 41, 120)], [row(42, 41, 120), row(43, 42, 130)], [], []], { closeAt: 1 });
  a.equal(r.result.treeSettled, true); a.equal(r.killed, null);
  a.deepEqual(r.result.trackedIdentities.map(x => x.pid), [40, 41, 42, 43]);
});
test('multi-level current ancestry is independent of snapshot row ordering', async () => {
  const r = await run([[row(43, 42, 130), row(42, 41, 120), parent, root], [], []], { closeAt: 1 });
  a.equal(r.result.treeSettled, true); a.deepEqual(r.result.trackedIdentities.map(x => x.pid), [40, 41, 42, 43]);
});
for (const [name, sample] of [
  ['missing parent', [root, row(42, 41, 120)]],
  ['child predates reused parent', [root, row(41, 900, 200), row(42, 41, 120)]],
  ['unproved parent propagates to new child', [root, row(42, 41, 120), row(43, 42, 130)]],
  ['known identity changed parent', [root, row(41, 999, 110)]],
  ['known identity changed executable', [root, row(41, 40, 110, 'C:\\elsewhere\\other.exe')]],
]) test('quarantine without any termination: ' + name, async () => {
  const r = await run([[root, parent], sample, [], []], { closeAt: 2 });
  a.equal(r.error.code, 'installer_tree_lineage_unproved'); a.equal(r.result, null); a.equal(r.killed, null);
  a.equal(r.error.details.terminationCompleted, false); a.equal(r.error.details.lineageUnproved, true);
  a.ok(r.error.details.unprovedIdentities.length > 0); a.equal(r.count, 2);
  const safe = safeInstallerLifecycleError(r.error); a.equal(safe.code, r.error.code); a.equal(safe.details.lineageUnproved, true);
  a.equal(JSON.stringify(safe).includes('elsewhere'), false);
});
test('a child predating every tracked parent is outside this dispatch', async () => {
  const r = await run([[root, parent], [row(42, 41, 90)], [], []], { closeAt: 1 });
  a.equal(r.result.treeSettled, true); a.equal(r.killed, null);
  a.deepEqual(r.result.trackedIdentities.map(x => x.pid), [40, 41]);
});
test('a reused child PID may be enrolled only by its new proved parent instance', async () => {
  const r = await run([[root, parent], [root, row(41, 40, 200), row(42, 41, 210)], [], []], { closeAt: 2 });
  a.equal(r.result.treeSettled, true); a.deepEqual(r.result.trackedIdentities.map(x => [x.pid, x.createdAtMs]), [[40,100],[41,110],[41,200],[42,210]]);
});
test('root PID reuse does not lend ownership to its new children', async () => {
  const r = await run([[root], [row(40, 999, 200, EXE), row(42, 40, 210)], [row(40, 999, 200, EXE), row(42, 40, 210)]], { closeAt: 1 });
  a.equal(r.result.treeSettled, true); a.deepEqual(r.result.trackedIdentities.map(x => x.pid), [40]); a.equal(r.killed, null);
});
test('frozen 2026-09-19 old-parent/new-parent/child values cannot select foreign 58948', async () => {
  const old = row(58472, 40, 1789833042004, 'C:\\fixture\\pwsh.exe');
  const newer = row(58472, 31560, 1789833124151, 'C:\\elsewhere\\git.exe');
  const r = await run([[root, old], [root, newer, row(58948, 58472, 1789833124234, 'C:\\elsewhere\\git.exe')]]);
  a.equal(r.error.code, 'installer_exit_timeout'); a.deepEqual(r.killed.map(x=>x.pid), [40]);
});

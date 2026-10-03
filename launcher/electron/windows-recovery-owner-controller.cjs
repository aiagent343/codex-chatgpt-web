const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { runBoundedCommand } = require("./windows-process-audit.cjs");
// Keep recovery's argv parser self-contained: supported restore intentionally
// excludes the Browser ownership module. Same bounded Windows quoting rules.
function windowsArguments(command) {
  if (typeof command !== "string" || !command) throw new Error("Recovery owner command line is unavailable");
  const args = [];
  let i = 0;
  while (i < command.length) {
    while (/\s/.test(command[i] || "") && i < command.length) i++;
    if (i === command.length) break;
    let arg = "", quoted = false;
    while (i < command.length && (quoted || !/\s/.test(command[i]))) {
      let slashes = 0;
      while (command[i] === "\\") { slashes++; i++; }
      if (command[i] === '"') {
        arg += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2) arg += '"'; else quoted = !quoted;
        i++;
      } else {
        arg += "\\".repeat(slashes);
        if (i < command.length && (quoted || !/\s/.test(command[i]))) arg += command[i++];
      }
    }
    if (quoted) throw new Error("Recovery owner command line has unbalanced quotes");
    args.push(arg);
  }
  return args;
}
const { digest } = require("./recovery-checkpoint.cjs");
const { WINDOWS_BOOT_SAMPLE_SCRIPT, validateWindowsBootSample } = require("./windows-recovery-boot-identity.cjs");
const { loadLauncherCheckpointPreparation } = require("./recovery-startup-policy.cjs");
const { collectAndPublishOwnerConfirmation } = require("./recovery-owner-confirmation.cjs");
const { ownerNeed, atOwnerStage, ownerFailureDiagnostic, ownerCommandEvidence } = require("./recovery-owner-diagnostics.cjs");
const need = value => { if (!value) throw new Error("Windows recovery owner identity failed closed"); };
const key = value => typeof value === "string" && path.win32.isAbsolute(value)
  ? path.win32.normalize(value).toLowerCase() : "";
function ordinary(filename) {
  const a = fs.lstatSync(filename, { bigint: true });
  need(a.isFile() && !a.isSymbolicLink() && a.nlink === 1n && key(fs.realpathSync(filename)) === key(filename));
  const bytes = fs.readFileSync(filename), b = fs.lstatSync(filename, { bigint: true });
  need(["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(k => a[k] === b[k]));
  return bytes;
}
function validateWindowsOwnerSample(value, owner, request) {
  ownerNeed(value?.complete === true, "SAMPLE_INCOMPLETE");
  let boot;
  try { boot = validateWindowsBootSample(value.boot); } catch { ownerNeed(false, "BOOT_INVALID"); }
  const row = value.process;
  ownerNeed(row, "PROCESS_ABSENT");
  ownerNeed(boot.bootAtMs <= row.createdAtMs, "BOOT_AFTER_PROCESS");
  ownerNeed(row.pid === owner.pid, "PID_MISMATCH");
  ownerNeed(row.parentPid === owner.parentPid, "PARENT_MISMATCH");
  ownerNeed(Number.isSafeInteger(row.createdAtMs), "CREATION_INVALID");
  ownerNeed(row.createdAtMs >= owner.spawnedAfterMs, "CREATION_BEFORE_SPAWN");
  ownerNeed(row.createdAtMs <= request.startedAtMs, "CREATION_AFTER_REQUEST");
  ownerNeed(row.liveCreatedAtMs === row.createdAtMs, "LIVE_CREATION_MISMATCH");
  ownerNeed(row.mainWindowHandle === 0, "VISIBLE_WINDOW");
  ownerNeed(key(row.executable) === key(owner.executable), "EXECUTABLE_MISMATCH");
  let argv;
  try { argv = windowsArguments(row.commandLine); } catch { ownerNeed(false, "ARGV_PARSE"); }
  ownerNeed(key(argv[0]) === key(owner.executable) && digest(argv.slice(1)) === digest(owner.args), "ARGV_MISMATCH");
  ownerNeed(request.servicePid === row.pid, "REQUEST_PID_MISMATCH");
  return Object.freeze({ servicePid: row.pid, serviceCreatedAtMs: row.createdAtMs,
    bootIdentitySha256: boot.bootIdentitySha256, generationSha256: request.generationSha256 });
}
// Existing lifecycle controller adapter. It does not spawn/stop a Runtime, touch
// Browser, or grant install authority. OS samples cannot be replaced by a callback.
async function confirmWindowsRecoveryOwner(options) {
  need(process.platform === "win32" && options.readRuntimeIdentity === undefined && !options.signal?.aborted);
  const { userData, operationIdentity, owner } = options;
  need(path.isAbsolute(userData) && key(fs.realpathSync(userData)) === key(userData)
    && /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(operationIdentity));
  need(owner && Number.isSafeInteger(owner.pid) && owner.pid > 0
    && Number.isSafeInteger(owner.parentPid) && owner.parentPid > 0
    && Number.isSafeInteger(owner.spawnedAfterMs) && owner.spawnedAfterMs > 0
    && Date.now() - owner.spawnedAfterMs <= 30_000 && owner.spawnedAfterMs <= Date.now()
    && key(owner.executable) && Array.isArray(owner.args) && owner.args.every(s => typeof s === "string"));
  const immutableOwner = structuredClone(owner);
  const prepared = loadLauncherCheckpointPreparation({ policy: { deferred: true, operationIdentity },
    userData, runtimeRoot: options.runtimeRoot, configPath: options.configPath });
  const required = ["--recovery-dependency", "--recovery-owner-operation", "--recovery-owner-directory",
    "--recovery-database-checkpoint", "--recovery-storage-checkpoint"];
  for (const flag of required) need(owner.args.filter(a => a === flag || a.startsWith(flag + "=")).length === 1 && owner.args.includes(flag));
  const argument = flag => owner.args[owner.args.indexOf(flag) + 1];
  need(argument("--recovery-owner-operation") === operationIdentity && key(argument("--recovery-owner-directory")) === key(userData)
    && argument("--recovery-database-checkpoint") === prepared.recoveryDatabaseCheckpoint
    && argument("--recovery-storage-checkpoint") === prepared.recoveryStorageCheckpoint);
  const pins = structuredClone(options.launchPins);
  need(Array.isArray(pins) && pins.length > 0 && pins.some(p => key(p.path) === key(owner.executable)));
  const verifyPins = () => { for (const p of pins) need(key(p.path) && /^[a-f0-9]{64}$/.test(p.sha256)
    && createHash("sha256").update(ordinary(p.path)).digest("hex") === p.sha256); };
  // An interpreted entrypoint is pinned as well; no -e/--eval shell or dynamic script.
  need(key(owner.args[0]) && pins.some(p => key(p.path) === key(owner.args[0])));
  verifyPins();
  const prefix = path.join(userData, `recovery-dependency-owner-${operationIdentity}`);
  fs.writeFileSync(prefix + "-controller-claim.json", JSON.stringify({ operationIdentity,
    servicePid: owner.pid, controllerPid: process.pid, automaticReplayAllowed: false }) + "\n", { flag: "wx" });
  const deadline = owner.spawnedAfterMs + 30_000;
  const diagnosticStarted = performance.now();
  let stage = "REQUEST_WAIT", first = null, samples = 0, command = null;
  const live = () => {
    ownerNeed(!options.signal?.aborted, "CANCELLED");
    ownerNeed(Date.now() < deadline, "DEADLINE_EXPIRED");
  };
  try {
    while (!fs.existsSync(prefix + "-request.json")) {
      live();
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    stage = "REQUEST_READ";
    const request = JSON.parse(ordinary(prefix + "-request.json").toString("utf8"));
    need(request.operationIdentity === operationIdentity && request.servicePid === owner.pid
      && request.startedAtMs >= owner.spawnedAfterMs && request.expiresAtMs === request.startedAtMs + 30_000);
    stage = "BASELINE_READ";
    const baseline = JSON.parse(ordinary(path.join(userData, `recovery-dependency-prepared-${operationIdentity}.json`)).toString("utf8"));
    const script = WINDOWS_BOOT_SAMPLE_SCRIPT + String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ownerStage='PROCESS_QUERY'
try {
$ownerPid=[int][Environment]::GetEnvironmentVariable('ZHILUOPAN_RECOVERY_OWNER_PID')
if($ownerPid-lt 1){throw 'Invalid owner identity'}
$rows=@(Get-CimInstance Win32_Process -Filter "ProcessId = $ownerPid")
if($rows.Count-ne 1){throw 'Owner process is absent or ambiguous'}
$row=$rows[0];$ownerStage='PROCESS_LIVE';$live=Get-Process -Id $ownerPid -ErrorAction Stop
$ownerStage='BOOT_QUERY'
$boot=Read-ZhiluopanBootEvidence
$ownerStage='SERIALIZE'
[pscustomobject]@{complete=$true;boot=$boot;process=[pscustomobject]@{
pid=[int]$row.ProcessId;parentPid=[int]$row.ParentProcessId;createdAtMs=([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds();liveCreatedAtMs=([DateTimeOffset]$live.StartTime).ToUnixTimeMilliseconds();executable=[string]$row.ExecutablePath;commandLine=[string]$row.CommandLine;mainWindowHandle=[int64]$live.MainWindowHandle}}|ConvertTo-Json -Depth 6 -Compress
} catch {
  # Fixed labels only. Never print exception text, argv, paths or environment.
  [pscustomobject]@{ownerDiagnosticVersion=1;stage=$ownerStage;failed=$true}|ConvertTo-Json -Compress
  exit 1
}
`;
    const powershell = options.powershellExecutable || path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    need(key(powershell));
    stage = "CONFIRMATION_COLLECTION";
    const receipt = await atOwnerStage(stage, () => collectAndPublishOwnerConfirmation({ ...options, readRuntimeIdentity: async () => {
      live(); ownerNeed(!fs.existsSync(prefix + "-rejected.json"), "CHILD_REJECTED");
      atOwnerStage("LAUNCH_PINS", verifyPins);
      command = null;
      const output = await atOwnerStage("OS_COMMAND", () => runBoundedCommand(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64")], { timeoutMs: Math.max(1000, Math.min(6000, deadline - Date.now())),
        maxOutputBytes: 1024 * 1024, env: { ...process.env, ZHILUOPAN_RECOVERY_OWNER_PID: String(immutableOwner.pid) } }));
      command = ownerCommandEvidence(output);
      atOwnerStage("OS_COMMAND_RESULT", () => {
        ownerNeed(!options.signal?.aborted, "CANCELLED");
        ownerNeed(!output.timedOut, "COMMAND_TIMEOUT");
        ownerNeed(!output.outputExceeded, "COMMAND_OUTPUT_LIMIT");
        ownerNeed(output.status === 0, "COMMAND_EXIT");
        ownerNeed(Date.now() < deadline, "DEADLINE_EXPIRED");
      });
      const parsed = atOwnerStage("OS_SAMPLE_PARSE", () => JSON.parse(output.stdout));
      const observed = atOwnerStage("OS_SAMPLE_VALIDATE", () => validateWindowsOwnerSample(parsed, immutableOwner, request));
      const runtime = { ...observed, identity: baseline.targetIdentity };
      if (first) atOwnerStage("OS_SAMPLE_STABILITY", () => ownerNeed(digest(runtime) === digest(first), "SAMPLE_CHANGED")); else first = runtime;
      samples++; atOwnerStage("PREPARATION_RECHECK", () => prepared.verifyRecoveryPreparation()); atOwnerStage("LAUNCH_PINS", verifyPins);
      return runtime;
    } }));
    stage = "SAMPLE_COUNT"; ownerNeed(samples === 2, "SAMPLE_COUNT");
    return Object.freeze({ ...receipt, osSamples: samples, serviceCreatedAtMs: first.serviceCreatedAtMs,
      bootIdentitySha256: first.bootIdentitySha256 });
  } catch (error) {
    fs.writeFileSync(prefix + "-controller-failed.json", JSON.stringify({ operationIdentity,
      code: "OWNER_CONFIRMATION_FAILED_CLOSED", automaticReplayAllowed: false,
      diagnosticVersion: 1, ...ownerFailureDiagnostic(error, stage), completedOsSamples: samples,
      elapsedMs: Math.min(120000, Math.max(0, Math.floor(performance.now() - diagnosticStarted))), command }) + "\n", { flag: "wx" });
    // Never expose command lines, environment or parser data in failure output.
    throw new Error("Windows recovery owner confirmation failed closed");
  }
}
function validatePreviousRuntimeExitSample(sample, previous) {
  need(sample?.complete === true
    && validateWindowsBootSample(sample.boot).bootIdentitySha256 === previous.bootIdentitySha256
    && sample.queriedPid === previous.servicePid && Array.isArray(sample.processes) && sample.processes.length === 0);
}
async function confirmWindowsPreviousRuntimeExited(previous, powershellExecutable) {
  need(process.platform === "win32" && Number.isSafeInteger(previous?.servicePid) && previous.servicePid > 0
    && Number.isSafeInteger(previous.serviceCreatedAtMs) && previous.serviceCreatedAtMs > 0);
  const powershell = powershellExecutable || path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  need(key(powershell));
  const script = WINDOWS_BOOT_SAMPLE_SCRIPT + String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$previousPid=[int][Environment]::GetEnvironmentVariable('ZHILUOPAN_RECOVERY_PREVIOUS_PID')
if($previousPid-lt 1){throw 'Invalid prior identity'}
$rows=@(Get-CimInstance Win32_Process -Filter "ProcessId = $previousPid" -ErrorAction Stop)
$boot=Read-ZhiluopanBootEvidence
[pscustomobject]@{complete=$true;queriedPid=$previousPid;boot=$boot;processes=@($rows|ForEach-Object {[int]$_.ProcessId})}|ConvertTo-Json -Depth 6 -Compress
`;
  const output = await runBoundedCommand(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], { timeoutMs: 6000, maxOutputBytes: 1024 * 1024,
    env: { ...process.env, ZHILUOPAN_RECOVERY_PREVIOUS_PID: String(previous.servicePid) } });
  need(!output.timedOut && !output.outputExceeded && output.status === 0);
  // A reused PID is conservatively rejected too; no process is stopped here.
  validatePreviousRuntimeExitSample(JSON.parse(output.stdout), previous);
}
module.exports = { confirmWindowsRecoveryOwner, validateWindowsOwnerSample,
  confirmWindowsPreviousRuntimeExited, validatePreviousRuntimeExitSample };

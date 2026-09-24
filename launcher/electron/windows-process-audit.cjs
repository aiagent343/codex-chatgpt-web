const { spawn } = require("node:child_process");
const path = require("node:path");

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_IDENTITY_AUDIT_TIMEOUT_MS = 15_000;
const DEFAULT_ROOT_IDENTITY_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_PROCESS_ROWS = 16_384;
const MAX_MODULES_PER_PROCESS = 512;
const MAX_WINDOWS_PATH_LENGTH = 32_767;
const MAX_COMMAND_LINE_LENGTH = 131_072;

class WindowsProcessAuditError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "WindowsProcessAuditError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new WindowsProcessAuditError(code, message, details);
}

function boundedInteger(value, fallback, { minimum, maximum, label }) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    fail("invalid_process_audit_contract", `${label} must be an integer from ${minimum} through ${maximum}`);
  }
  return resolved;
}

function stringArray(value, label) {
  if (!Array.isArray(value) || value.length === 0
    || value.some(entry => typeof entry !== "string" || !entry.trim())) {
    fail("invalid_process_audit_contract", `${label} must contain non-empty strings`);
  }
  return Object.freeze(value.map(entry => entry.trim()));
}

function childExitObserved(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child, timeoutMs) {
  if (childExitObserved(child)) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.removeListener?.("exit", onExit);
      child.removeListener?.("close", onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    child.once("exit", onExit);
    child.once("close", onExit);
    timer = setTimeout(() => finish(childExitObserved(child)), timeoutMs);
    timer.unref?.();
  });
}

async function terminateProcessTree(child, spawnImpl = spawn, taskkillTimeoutMs = 5_000) {
  const started = Date.now();
  if (childExitObserved(child)) {
    return Object.freeze({
      attempted: false,
      completed: true,
      taskkillStatus: null,
      childExitObserved: true,
      elapsedMs: 0,
    });
  }
  if (process.platform !== "win32") {
    child.kill("SIGKILL");
    const exited = await waitForChildExit(child, taskkillTimeoutMs);
    return Object.freeze({
      attempted: true,
      completed: exited,
      taskkillStatus: null,
      childExitObserved: exited,
      elapsedMs: Date.now() - started,
    });
  }
  const taskkillStatus = await new Promise(resolve => {
    let settled = false;
    let timer = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    let killer;
    try {
      killer = spawnImpl("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      finish(null);
      return;
    }
    killer.once("error", () => finish(null));
    killer.once("close", status => finish(Number.isInteger(status) ? status : null));
    timer = setTimeout(() => {
      try { killer.kill(); } catch {}
      finish(null);
    }, taskkillTimeoutMs);
    timer.unref?.();
  });
  if (!childExitObserved(child)) {
    try { child.kill(); } catch {}
  }
  const exited = await waitForChildExit(child, taskkillTimeoutMs);
  const taskkillAccepted = taskkillStatus === 0 || taskkillStatus === 128;
  return Object.freeze({
    attempted: true,
    completed: taskkillAccepted && exited,
    taskkillStatus,
    childExitObserved: exited,
    elapsedMs: Date.now() - started,
  });
}

function runBoundedCommand(command, args, options = {}) {
  if (typeof command !== "string" || !command.trim() || !Array.isArray(args)) {
    fail("invalid_process_audit_contract", "command and args are required");
  }
  const timeoutMs = boundedInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, {
    minimum: 1_000, maximum: 60_000, label: "timeoutMs",
  });
  const maxOutputBytes = boundedInteger(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, {
    minimum: 1_024, maximum: 32 * 1024 * 1024, label: "maxOutputBytes",
  });
  const spawnImpl = options.spawnImpl ?? spawn;
  const terminateImpl = options.terminateProcessTree ?? terminateProcessTree;
  if (typeof terminateImpl !== "function") {
    fail("invalid_process_audit_contract", "terminateProcessTree must be a function");
  }
  return new Promise((resolve, reject) => {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    let child;
    try {
      child = spawnImpl(command, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: options.env ?? process.env,
      });
    } catch (error) {
      reject(error);
      return;
    }
    const processId = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;
    let forcedStop = null;
    let closeStatus = null;
    let closeSignal = null;
    let terminationAttempted = false;
    let terminationCompleted = false;
    let terminationElapsedMs = null;
    let childExitWasObserved = false;
    let deadlineElapsedMs = null;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(Object.freeze({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        stdoutBytes,
        stderrBytes,
        status: closeStatus,
        signal: closeSignal,
        timedOut,
        outputExceeded,
        processId,
        processStartedAt: processId === null ? null : startedAt,
        elapsedMs: Date.now() - started,
        deadlineElapsedMs,
        terminationAttempted,
        terminationCompleted,
        terminationElapsedMs,
        childExitObserved: childExitWasObserved,
      }));
    };
    const forceStop = async reason => {
      if (forcedStop) return;
      forcedStop = reason;
      terminationAttempted = true;
      deadlineElapsedMs = Date.now() - started;
      let termination;
      try {
        termination = await terminateImpl(child, spawnImpl);
      } catch {
        termination = null;
      }
      terminationCompleted = termination?.completed === true;
      terminationElapsedMs = Number.isFinite(termination?.elapsedMs) ? termination.elapsedMs : null;
      childExitWasObserved = termination?.childExitObserved === true || childExitObserved(child);
      if (closeStatus === null && Number.isInteger(child.exitCode)) closeStatus = child.exitCode;
      if (closeSignal === null && typeof child.signalCode === "string") closeSignal = child.signalCode;
      finish();
    };
    const append = (target, chunk, kind) => {
      const buffer = Buffer.from(chunk);
      if (kind === "stdout") stdoutBytes += buffer.length;
      else stderrBytes += buffer.length;
      if (stdoutBytes + stderrBytes > maxOutputBytes) {
        if (!outputExceeded) {
          outputExceeded = true;
          void forceStop("output-limit");
        }
        return;
      }
      target.push(buffer);
    };
    child.stdout?.on("data", chunk => append(stdout, chunk, "stdout"));
    child.stderr?.on("data", chunk => append(stderr, chunk, "stderr"));
    child.once("error", error => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once("close", (status, signal) => {
      if (settled) return;
      closeStatus = Number.isInteger(status) ? status : null;
      closeSignal = typeof signal === "string" ? signal : null;
      childExitWasObserved = true;
      if (!forcedStop) {
        finish();
      }
    });
    timer = setTimeout(() => {
      timedOut = true;
      void forceStop("timeout");
    }, timeoutMs);
    timer.unref?.();
  });
}

function processAuditPowerShellScript() {
  return String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$contractJson=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Environment]::GetEnvironmentVariable('ZHILUOPAN_PROCESS_AUDIT_CONTRACT_B64')))
$contract=ConvertFrom-Json -InputObject $contractJson
$rootKeys=@($contract.ownedExecutableRoots|ForEach-Object{[IO.Path]::GetFullPath([string]$_).TrimEnd('\').ToLowerInvariant()})
$markers=@($contract.preservedCommandMarkers|ForEach-Object{[string]$_})
$requiredKeys=@{}
foreach($requiredPath in @($contract.requiredModulePaths)){$requiredKeys[[IO.Path]::GetFullPath([string]$requiredPath).ToLowerInvariant()]=[string]$requiredPath}
$total=[Diagnostics.Stopwatch]::StartNew()
$stage=[Diagnostics.Stopwatch]::StartNew()
$rows=@(Get-CimInstance Win32_Process)
$stage.Stop();$cimMs=$stage.ElapsedMilliseconds
$owned=@{}
foreach($row in $rows){
  $executable=if($row.ExecutablePath){[string]$row.ExecutablePath}else{''}
  $command=if($row.CommandLine){[string]$row.CommandLine}else{''}
  $exeKey=$executable.ToLowerInvariant()
  $matchesRoot=$false
  foreach($rootKey in $rootKeys){if($exeKey.StartsWith($rootKey,[StringComparison]::OrdinalIgnoreCase)){$matchesRoot=$true;break}}
  $matchesMarker=$false
  foreach($marker in $markers){if($command.IndexOf($marker,[StringComparison]::OrdinalIgnoreCase)-ge 0){$matchesMarker=$true;break}}
  if($matchesRoot-or$matchesMarker){$owned[[int]$row.ProcessId]=$true}
}

$stage.Restart()
$liveByPid=@{}
$inspectionFailures=@()
foreach($pidValue in @($owned.Keys)){
  try{$liveByPid[[int]$pidValue]=Get-Process -Id ([int]$pidValue) -ErrorAction Stop}catch{$inspectionFailures+="process:$pidValue"}
}
$stage.Stop();$windowMs=$stage.ElapsedMilliseconds
$stage.Restart()
$modulesByPid=@{}
foreach($pidValue in @($owned.Keys)){
  $matches=@()
  $live=$liveByPid[[int]$pidValue]
  if($null-ne$live){
    try{foreach($module in $live.Modules){$moduleFile=[string]$module.FileName;if(-not$moduleFile){continue};$key=[IO.Path]::GetFullPath($moduleFile).ToLowerInvariant();if($requiredKeys.ContainsKey($key)){$matches+=$moduleFile}}}catch{$inspectionFailures+="modules:$pidValue"}
  }
  $modulesByPid[[int]$pidValue]=@($matches)
}
$inspectionFailures=@($inspectionFailures|Sort-Object -Unique)
if($inspectionFailures.Count-gt 0){throw 'Owned process inspection was incomplete'}
$stage.Stop();$moduleMs=$stage.ElapsedMilliseconds
$stage.Restart()
$records=@(foreach($row in $rows){
  if([int]$row.ProcessId-lt 1){continue}
  $pidValue=[int]$row.ProcessId
  $live=$liveByPid[$pidValue]
  $recordModules=[object[]]@()
  if($modulesByPid.ContainsKey($pidValue)){$recordModules=[object[]]@($modulesByPid[$pidValue])}
  [pscustomobject]@{
    pid=$pidValue
    parentPid=[int]$row.ParentProcessId
    createdAtMs=if($row.CreationDate){([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds()}else{0}
    executablePath=if($row.ExecutablePath){[string]$row.ExecutablePath}else{''}
    commandLine=if($row.CommandLine){[string]$row.CommandLine}else{''}
    modules=$recordModules
    mainWindowHandle=if($null-ne$live){[int64]$live.MainWindowHandle}else{0}
  }
})
$stage.Stop();$serializationMs=$stage.ElapsedMilliseconds
$total.Stop()
[pscustomobject]@{
  queryCompleted=$true
  moduleAuditComplete=$true
  moduleAuditScope='owned-processes-plus-exact-rename-round-trip'
  stageTimings=[pscustomobject]@{cimMs=$cimMs;ownedWindowMs=$windowMs;ownedModuleMs=$moduleMs;serializationMs=$serializationMs;totalMs=$total.ElapsedMilliseconds}
  processCount=$records.Count
  ownedProcessCount=$owned.Count
  processes=$records
}|ConvertTo-Json -Compress -Depth 7
`;
}

function processIdentityAuditPowerShellScript() {
  return String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$total=[Diagnostics.Stopwatch]::StartNew()
$stage=[Diagnostics.Stopwatch]::StartNew()
$rows=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath)
$stage.Stop();$cimMs=$stage.ElapsedMilliseconds
$stage.Restart()
$records=@(foreach($row in $rows){
  if([int]$row.ProcessId-lt 1){continue}
  [pscustomobject]@{
    pid=[int]$row.ProcessId
    parentPid=[int]$row.ParentProcessId
    createdAtMs=if($row.CreationDate){([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds()}else{0}
    executablePath=if($row.ExecutablePath){[string]$row.ExecutablePath}else{''}
  }
})
$stage.Stop();$serializationMs=$stage.ElapsedMilliseconds
$total.Stop()
[pscustomobject]@{
  queryCompleted=$true
  auditScope='process-identity-only'
  stageTimings=[pscustomobject]@{cimMs=$cimMs;serializationMs=$serializationMs;totalMs=$total.ElapsedMilliseconds}
  processCount=$records.Count
  processes=$records
}|ConvertTo-Json -Compress -Depth 5
`;
}

function processRootIdentityAuditPowerShellScript() {
  return String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$rootPid=[int][Environment]::GetEnvironmentVariable('ZHILUOPAN_INSTALLER_ROOT_PID')
if($rootPid-lt 1){throw 'Installer root PID was invalid'}
$total=[Diagnostics.Stopwatch]::StartNew()
$stage=[Diagnostics.Stopwatch]::StartNew()
$rows=@(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $rootPid" -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath)
$stage.Stop();$cimMs=$stage.ElapsedMilliseconds
if($rows.Count-gt 1){throw 'Installer root PID query returned duplicate rows'}
$stage.Restart()
$record=$null
if($rows.Count-eq 1){
  $row=$rows[0]
  $record=[pscustomobject]@{
    pid=[int]$row.ProcessId
    parentPid=[int]$row.ParentProcessId
    createdAtMs=if($row.CreationDate){([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds()}else{0}
    executablePath=if($row.ExecutablePath){[string]$row.ExecutablePath}else{''}
  }
}
$stage.Stop();$serializationMs=$stage.ElapsedMilliseconds
$total.Stop()
[pscustomobject]@{
  queryCompleted=$true
  auditScope='installer-root-identity-only'
  requestedPid=$rootPid
  present=($null-ne$record)
  stageTimings=[pscustomobject]@{cimMs=$cimMs;serializationMs=$serializationMs;totalMs=$total.ElapsedMilliseconds}
  process=$record
}|ConvertTo-Json -Compress -Depth 5
`;
}

function validateIdentityStageTimings(value, label) {
  if (!value || !Number.isFinite(value.cimMs) || value.cimMs < 0
    || !Number.isFinite(value.serializationMs) || value.serializationMs < 0
    || !Number.isFinite(value.totalMs) || value.totalMs < 0
    || value.totalMs < value.cimMs || value.totalMs < value.serializationMs) {
    fail("process_identity_audit_incomplete", `${label} returned invalid stage timing evidence`);
  }
  return Object.freeze({
    cimMs: value.cimMs,
    serializationMs: value.serializationMs,
    totalMs: value.totalMs,
  });
}

function validateProcessIdentityAuditResult(value) {
  if (!value || value.queryCompleted !== true || value.auditScope !== "process-identity-only"
    || !Array.isArray(value.processes) || !value.stageTimings
    || !Number.isInteger(value.processCount) || value.processCount !== value.processes.length) {
    fail("process_identity_audit_incomplete", "Installer lifecycle process identity audit returned incomplete evidence");
  }
  const stageTimings = validateIdentityStageTimings(value.stageTimings,
    "Installer lifecycle process identity audit");
  const pids = new Set();
  for (const [index, row] of value.processes.entries()) {
    if (!row || !Number.isInteger(row.pid) || row.pid < 1
      || !Number.isInteger(row.parentPid) || row.parentPid < 0
      || !Number.isFinite(row.createdAtMs) || row.createdAtMs < 0
      || typeof row.executablePath !== "string" || pids.has(row.pid)) {
      fail("process_identity_audit_incomplete", `Installer lifecycle process identity row ${index} was invalid`);
    }
    pids.add(row.pid);
  }
  return Object.freeze({ ...value, stageTimings, processes: Object.freeze(
    value.processes.map(record => Object.freeze({ ...record }))
  ) });
}

async function runBoundedWindowsProcessIdentityAudit(options = {}) {
  const phase = typeof options.phase === "string" && options.phase.trim()
    ? options.phase.trim() : "installer-lifecycle";
  const timeoutMs = boundedInteger(options.timeoutMs, DEFAULT_IDENTITY_AUDIT_TIMEOUT_MS, {
    minimum: 1_000, maximum: 60_000, label: "timeoutMs",
  });
  const runner = options.runCommand ?? runBoundedCommand;
  if (typeof runner !== "function") {
    fail("invalid_process_audit_contract", "runCommand must be a function");
  }
  const script = processIdentityAuditPowerShellScript();
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  let result;
  try {
    result = await runner(options.powershellExecutable ?? "powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded,
    ], { timeoutMs, maxOutputBytes: options.maxOutputBytes, env: options.env ?? process.env });
  } catch (error) {
    options.onEvidence?.(Object.freeze({
      type: "windows-process-identity-audit", phase, result: "FAIL_CLOSED",
      code: typeof error?.code === "string" ? error.code : "UNKNOWN",
      elapsedMs: Number.isFinite(error?.details?.elapsedMs) ? error.details.elapsedMs : null,
      timeoutMs,
    }));
    throw error;
  }
  const failureDetails = {
    phase,
    timeoutMs,
    processId: Number.isInteger(result?.processId) ? result.processId : null,
    processStartedAt: typeof result?.processStartedAt === "string" ? result.processStartedAt : null,
    elapsedMs: Number.isFinite(result?.elapsedMs) ? result.elapsedMs : null,
    stdoutBytes: Number.isInteger(result?.stdoutBytes) ? result.stdoutBytes : null,
    stderrBytes: Number.isInteger(result?.stderrBytes) ? result.stderrBytes : null,
    deadlineElapsedMs: Number.isFinite(result?.deadlineElapsedMs) ? result.deadlineElapsedMs : null,
    terminationAttempted: result?.terminationAttempted === true,
    terminationCompleted: result?.terminationCompleted === true,
    terminationElapsedMs: Number.isFinite(result?.terminationElapsedMs)
      ? result.terminationElapsedMs : null,
    childExitObserved: result?.childExitObserved === true,
  };
  if (result?.timedOut === true) {
    options.onEvidence?.(Object.freeze({
      type: "windows-process-identity-audit", phase, result: "FAIL_CLOSED",
      code: "ETIMEDOUT", timeoutMs, processId: failureDetails.processId, elapsedMs: failureDetails.elapsedMs,
    }));
    fail("ETIMEDOUT", "Installer lifecycle process identity audit exceeded its deadline", failureDetails);
  }
  if (result?.outputExceeded === true) {
    options.onEvidence?.(Object.freeze({
      type: "windows-process-identity-audit", phase, result: "FAIL_CLOSED",
      code: "ENOBUFS", timeoutMs, processId: failureDetails.processId, elapsedMs: failureDetails.elapsedMs,
    }));
    fail("ENOBUFS", "Installer lifecycle process identity audit exceeded its output limit", failureDetails);
  }
  if (result?.status !== 0) {
    options.onEvidence?.(Object.freeze({
      type: "windows-process-identity-audit", phase, result: "FAIL_CLOSED",
      code: "PROCESS_IDENTITY_AUDIT_EXIT", timeoutMs,
      processId: failureDetails.processId, elapsedMs: failureDetails.elapsedMs,
    }));
    fail("PROCESS_IDENTITY_AUDIT_EXIT", "Installer lifecycle process identity audit exited unsuccessfully", {
      ...failureDetails,
      status: Number.isInteger(result?.status) ? result.status : null,
      signal: typeof result?.signal === "string" ? result.signal : null,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    fail("PROCESS_IDENTITY_AUDIT_OUTPUT_INVALID", "Installer lifecycle process identity audit returned invalid JSON", failureDetails);
  }
  const value = validateProcessIdentityAuditResult(parsed);
  options.onEvidence?.(Object.freeze({
    type: "windows-process-identity-audit", phase, result: "PASS", code: null,
    processId: failureDetails.processId, elapsedMs: failureDetails.elapsedMs,
    processCount: value.processCount, auditScope: value.auditScope,
    stageTimings: Object.freeze({ ...value.stageTimings }),
  }));
  return value;
}

function validateProcessRootIdentityAuditResult(value, rootPid) {
  if (!value || value.queryCompleted !== true || value.auditScope !== "installer-root-identity-only"
    || value.requestedPid !== rootPid || typeof value.present !== "boolean" || !value.stageTimings) {
    fail("process_identity_audit_incomplete", "Installer root identity audit returned incomplete evidence");
  }
  const stageTimings = validateIdentityStageTimings(value.stageTimings,
    "Installer root identity audit");
  if (value.present === false) {
    if (value.process !== null) {
      fail("process_identity_audit_incomplete", "Absent installer root identity included a process row");
    }
    return Object.freeze({ ...value, stageTimings, process: null });
  }
  const record = value.process;
  if (!record || record.pid !== rootPid || !Number.isInteger(record.parentPid) || record.parentPid < 0
    || !Number.isFinite(record.createdAtMs) || record.createdAtMs <= 0
    || typeof record.executablePath !== "string") {
    fail("process_identity_audit_incomplete", "Installer root identity row was invalid");
  }
  return Object.freeze({ ...value, stageTimings, process: Object.freeze({ ...record }) });
}

async function runBoundedWindowsProcessRootIdentityAudit(options = {}) {
  const phase = typeof options.phase === "string" && options.phase.trim()
    ? options.phase.trim() : "installer-root-identity";
  const rootPid = boundedInteger(options.rootPid, undefined, {
    minimum: 1, maximum: 0x7fffffff, label: "rootPid",
  });
  const timeoutMs = boundedInteger(options.timeoutMs, DEFAULT_ROOT_IDENTITY_TIMEOUT_MS, {
    minimum: 1_000, maximum: 30_000, label: "timeoutMs",
  });
  const runner = options.runCommand ?? runBoundedCommand;
  if (typeof runner !== "function") {
    fail("invalid_process_audit_contract", "runCommand must be a function");
  }
  const script = processRootIdentityAuditPowerShellScript();
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const env = { ...(options.env ?? process.env), ZHILUOPAN_INSTALLER_ROOT_PID: String(rootPid) };
  let result;
  try {
    result = await runner(options.powershellExecutable ?? "powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded,
    ], { timeoutMs, maxOutputBytes: options.maxOutputBytes, env });
  } catch (error) {
    options.onEvidence?.(Object.freeze({
      type: "windows-installer-root-identity-audit", phase, result: "FAIL_CLOSED",
      code: typeof error?.code === "string" ? error.code : "UNKNOWN",
      rootPid, elapsedMs: Number.isFinite(error?.details?.elapsedMs) ? error.details.elapsedMs : null,
      timeoutMs,
    }));
    throw error;
  }
  const failureDetails = {
    phase, rootPid, timeoutMs,
    processId: Number.isInteger(result?.processId) ? result.processId : null,
    processStartedAt: typeof result?.processStartedAt === "string" ? result.processStartedAt : null,
    elapsedMs: Number.isFinite(result?.elapsedMs) ? result.elapsedMs : null,
    stdoutBytes: Number.isInteger(result?.stdoutBytes) ? result.stdoutBytes : null,
    stderrBytes: Number.isInteger(result?.stderrBytes) ? result.stderrBytes : null,
    deadlineElapsedMs: Number.isFinite(result?.deadlineElapsedMs) ? result.deadlineElapsedMs : null,
    terminationAttempted: result?.terminationAttempted === true,
    terminationCompleted: result?.terminationCompleted === true,
    terminationElapsedMs: Number.isFinite(result?.terminationElapsedMs)
      ? result.terminationElapsedMs : null,
    childExitObserved: result?.childExitObserved === true,
  };
  if (result?.timedOut === true) {
    options.onEvidence?.(Object.freeze({
      type: "windows-installer-root-identity-audit", phase, result: "FAIL_CLOSED",
      code: "ETIMEDOUT", rootPid, timeoutMs, processId: failureDetails.processId,
      elapsedMs: failureDetails.elapsedMs,
    }));
    fail("ETIMEDOUT", "Installer root identity audit exceeded its deadline", failureDetails);
  }
  if (result?.outputExceeded === true) {
    fail("ENOBUFS", "Installer root identity audit exceeded its output limit", failureDetails);
  }
  if (result?.status !== 0) {
    fail("PROCESS_IDENTITY_AUDIT_EXIT", "Installer root identity audit exited unsuccessfully", {
      ...failureDetails,
      status: Number.isInteger(result?.status) ? result.status : null,
      signal: typeof result?.signal === "string" ? result.signal : null,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    fail("PROCESS_IDENTITY_AUDIT_OUTPUT_INVALID", "Installer root identity audit returned invalid JSON",
      failureDetails);
  }
  const value = validateProcessRootIdentityAuditResult(parsed, rootPid);
  options.onEvidence?.(Object.freeze({
    type: "windows-installer-root-identity-audit", phase, result: "PASS", code: null,
    rootPid, present: value.present, processId: failureDetails.processId,
    elapsedMs: failureDetails.elapsedMs, timeoutMs, stageTimings: value.stageTimings,
  }));
  return value;
}

function createWindowsInstallerLifecycleAuditAdapter(options = {}) {
  const defaults = Object.freeze({ ...options });
  return async input => runBoundedWindowsProcessIdentityAudit({
    ...defaults,
    phase: typeof input?.phase === "string" && input.phase.trim()
      ? input.phase.trim() : defaults.phase,
  });
}

function createWindowsInstallerRootIdentityCaptureAdapter(options = {}) {
  const defaults = Object.freeze({ ...options });
  return async input => runBoundedWindowsProcessRootIdentityAudit({
    ...defaults,
    rootPid: input?.rootPid,
    phase: typeof input?.phase === "string" && input.phase.trim()
      ? input.phase.trim() : defaults.phase,
  });
}

function normalizePowerShellModuleCollection(value, rowIndex) {
  let modules;
  if (Array.isArray(value)) {
    modules = value;
  } else if (typeof value === "string") {
    modules = [value];
  } else if (value && typeof value === "object" && Object.keys(value).length === 0) {
    modules = [];
  } else {
    fail("process_audit_incomplete", `Windows process audit row ${rowIndex} has no unambiguous module collection`);
  }
  if (modules.length > MAX_MODULES_PER_PROCESS) {
    fail("process_audit_incomplete", `Windows process audit row ${rowIndex} exceeded the module bound`);
  }
  const normalized = modules.map((modulePath, moduleIndex) => {
    if (typeof modulePath !== "string" || !modulePath.trim()
      || modulePath.length > MAX_WINDOWS_PATH_LENGTH || !path.win32.isAbsolute(modulePath)) {
      fail("process_audit_incomplete",
        `Windows process audit row ${rowIndex} module ${moduleIndex} is invalid`);
    }
    return modulePath;
  });
  return Object.freeze(normalized);
}

function validateAuditResult(value) {
  if (!value || value.queryCompleted !== true || value.moduleAuditComplete !== true
    || value.moduleAuditScope !== "owned-processes-plus-exact-rename-round-trip"
    || !Array.isArray(value.processes) || !value.stageTimings
    || !Number.isInteger(value.processCount) || value.processCount !== value.processes.length
    || value.processCount < 1 || value.processCount > MAX_PROCESS_ROWS
    // An absent Browser plus a fully drained runtime legitimately owns no
    // processes. Completeness comes from the OS audit, not a positive count.
    // The controller still requires exact exit, module and rename barriers.
    || !Number.isInteger(value.ownedProcessCount) || value.ownedProcessCount < 0
    || value.ownedProcessCount > value.processCount) {
    fail("process_audit_incomplete", "Bounded Windows process audit returned incomplete evidence");
  }
  const seen = new Set();
  const processes = value.processes.map((record, index) => {
    if (!record || !Number.isInteger(record.pid) || record.pid < 1
      || !Number.isInteger(record.parentPid) || record.parentPid < 0
      || !Number.isFinite(record.createdAtMs) || record.createdAtMs < 0
      || typeof record.executablePath !== "string" || record.executablePath.length > MAX_WINDOWS_PATH_LENGTH
      || typeof record.commandLine !== "string" || record.commandLine.length > MAX_COMMAND_LINE_LENGTH
      || !Number.isSafeInteger(record.mainWindowHandle) || record.mainWindowHandle < 0) {
      fail("process_audit_incomplete", `Windows process audit row ${index} is invalid`);
    }
    if (seen.has(record.pid)) {
      fail("process_audit_incomplete", `Windows process audit contains duplicate process id ${record.pid}`);
    }
    seen.add(record.pid);
    return Object.freeze({
      pid: record.pid,
      parentPid: record.parentPid,
      createdAtMs: record.createdAtMs,
      executablePath: record.executablePath,
      commandLine: record.commandLine,
      modules: normalizePowerShellModuleCollection(record.modules, index),
      mainWindowHandle: record.mainWindowHandle,
    });
  });
  return Object.freeze({
    ...value,
    stageTimings: Object.freeze({ ...value.stageTimings }),
    processes: Object.freeze(processes),
  });
}

async function runBoundedWindowsProcessAudit(options = {}) {
  const phase = typeof options.phase === "string" && options.phase.trim() ? options.phase.trim() : "process-audit";
  const ownedExecutableRoots = stringArray(options.ownedExecutableRoots, "ownedExecutableRoots");
  const preservedCommandMarkers = stringArray(options.preservedCommandMarkers, "preservedCommandMarkers");
  const requiredModulePaths = stringArray(options.requiredModulePaths, "requiredModulePaths");
  const timeoutMs = boundedInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, {
    minimum: 1_000, maximum: 60_000, label: "timeoutMs",
  });
  const contract = { ownedExecutableRoots, preservedCommandMarkers, requiredModulePaths };
  const env = {
    ...(options.env ?? process.env),
    ZHILUOPAN_PROCESS_AUDIT_CONTRACT_B64: Buffer.from(JSON.stringify(contract), "utf8").toString("base64"),
  };
  const script = processAuditPowerShellScript();
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const runner = options.runCommand ?? runBoundedCommand;
  let result;
  try {
    result = await runner(options.powershellExecutable ?? "powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded,
    ], { timeoutMs, maxOutputBytes: options.maxOutputBytes, env });
  } catch (error) {
    options.onEvidence?.(Object.freeze({ type: "windows-process-audit", phase, result: "FAIL_CLOSED", code: typeof error?.code === "string" ? error.code : "UNKNOWN" }));
    throw error;
  }
  if (result.timedOut) {
    options.onEvidence?.(Object.freeze({ type: "windows-process-audit", phase, result: "FAIL_CLOSED", code: "ETIMEDOUT", timeoutMs, processId: result.processId, elapsedMs: result.elapsedMs }));
    fail("ETIMEDOUT", "Bounded Windows process audit exceeded its deadline", {
      phase, timeoutMs, processId: result.processId, processStartedAt: result.processStartedAt,
      elapsedMs: result.elapsedMs, stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes,
      deadlineElapsedMs: Number.isFinite(result.deadlineElapsedMs) ? result.deadlineElapsedMs : null,
      terminationAttempted: result.terminationAttempted === true,
      terminationCompleted: result.terminationCompleted === true,
      terminationElapsedMs: Number.isFinite(result.terminationElapsedMs)
        ? result.terminationElapsedMs : null,
      childExitObserved: result.childExitObserved === true,
    });
  }
  if (result.outputExceeded) {
    options.onEvidence?.(Object.freeze({ type: "windows-process-audit", phase, result: "FAIL_CLOSED", code: "ENOBUFS", processId: result.processId, elapsedMs: result.elapsedMs }));
    fail("ENOBUFS", "Bounded Windows process audit exceeded its output limit", {
      phase, processId: result.processId, elapsedMs: result.elapsedMs,
    });
  }
  if (result.status !== 0) {
    options.onEvidence?.(Object.freeze({ type: "windows-process-audit", phase, result: "FAIL_CLOSED", code: "PROCESS_AUDIT_EXIT", processId: result.processId, elapsedMs: result.elapsedMs }));
    fail("PROCESS_AUDIT_EXIT", "Bounded Windows process audit exited unsuccessfully", {
      phase, status: result.status, signal: result.signal, processId: result.processId, elapsedMs: result.elapsedMs,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    fail("PROCESS_AUDIT_OUTPUT_INVALID", "Bounded Windows process audit returned invalid JSON", {
      phase, processId: result.processId, stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes,
    });
  }
  const value = validateAuditResult(parsed);
  options.onEvidence?.(Object.freeze({
    type: "windows-process-audit", phase, result: "PASS", code: null,
    processId: result.processId, elapsedMs: result.elapsedMs,
    processCount: value.processCount, ownedProcessCount: value.ownedProcessCount,
    moduleAuditScope: value.moduleAuditScope,
    stageTimings: Object.freeze({ ...value.stageTimings }),
  }));
  return value;
}

function createWindowsProcessAuditAdapter(options = {}) {
  const defaults = Object.freeze({ ...options });
  return async input => runBoundedWindowsProcessAudit({
    ...defaults,
    phase: typeof input?.phase === "string" && input.phase.trim()
      ? input.phase.trim()
      : defaults.phase,
  });
}

function normalizeExactIdentities(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 128) {
    fail("invalid_process_audit_contract", "Exact process identities must contain 1 through 128 rows");
  }
  const keys = new Set();
  return Object.freeze(value.map((identity, index) => {
    if (!identity || !Number.isInteger(identity.pid) || identity.pid < 1
      || !Number.isFinite(identity.createdAtMs) || identity.createdAtMs < 0) {
      fail("invalid_process_audit_contract", `Exact process identity ${index} is invalid`);
    }
    const key = `${identity.pid}:${identity.createdAtMs}`;
    if (keys.has(key)) fail("invalid_process_audit_contract", "Exact process identities contain a duplicate");
    keys.add(key);
    return Object.freeze({ pid: identity.pid, createdAtMs: identity.createdAtMs });
  }));
}

function exactIdentityLive(audit, identity) {
  if (!audit || audit.queryCompleted !== true || !Array.isArray(audit.processes)) {
    fail("process_audit_incomplete", "Exact process termination audit was incomplete");
  }
  const rows = audit.processes.filter(row => row?.pid === identity.pid);
  if (rows.length > 1) fail("process_audit_incomplete", "Process audit contained a duplicate PID");
  return rows.length === 1 && rows[0].createdAtMs === identity.createdAtMs;
}

async function terminateExactProcessIdentities(identities, options = {}) {
  const exact = normalizeExactIdentities(identities);
  if (typeof options.auditProcesses !== "function") {
    fail("invalid_process_audit_contract", "auditProcesses is required for exact termination");
  }
  const runCommand = options.runCommand ?? runBoundedCommand;
  if (typeof runCommand !== "function") {
    fail("invalid_process_audit_contract", "runCommand must be a function");
  }
  const timeoutMs = boundedInteger(options.timeoutMs, 10_000, {
    minimum: 1_000, maximum: 60_000, label: "timeoutMs",
  });
  let killCount = 0;
  let alreadyAbsentCount = 0;
  for (const identity of exact) {
    const before = await options.auditProcesses(Object.freeze({
      phase: "installer-tree-pre-terminate",
      readOnly: true,
      pid: identity.pid,
      createdAtMs: identity.createdAtMs,
    }));
    if (!exactIdentityLive(before, identity)) {
      alreadyAbsentCount += 1;
      continue;
    }
    const result = await runCommand("taskkill.exe", ["/pid", String(identity.pid), "/t", "/f"], {
      timeoutMs,
      maxOutputBytes: 64 * 1024,
    });
    if (!result || result.timedOut === true || result.outputExceeded === true
      || ![0, 128].includes(result.status)) {
      fail("process_tree_termination_failed", "Exact installer process termination failed", {
        pid: identity.pid,
        createdAtMs: identity.createdAtMs,
        status: Number.isInteger(result?.status) ? result.status : null,
      });
    }
    killCount += 1;
  }
  const after = await options.auditProcesses(Object.freeze({
    phase: "installer-tree-post-terminate",
    readOnly: true,
  }));
  const remaining = exact.filter(identity => exactIdentityLive(after, identity));
  if (remaining.length > 0) {
    fail("process_tree_termination_failed", "Exact installer process identities remained after termination", {
      remaining: remaining.map(identity => ({ pid: identity.pid, createdAtMs: identity.createdAtMs })),
    });
  }
  return Object.freeze({
    terminated: true,
    requestedCount: exact.length,
    killCount,
    alreadyAbsentCount,
    remainingCount: 0,
  });
}

module.exports = {
  WindowsProcessAuditError,
  createWindowsInstallerLifecycleAuditAdapter,
  createWindowsInstallerRootIdentityCaptureAdapter,
  createWindowsProcessAuditAdapter,
  processIdentityAuditPowerShellScript,
  processRootIdentityAuditPowerShellScript,
  runBoundedCommand,
  runBoundedWindowsProcessIdentityAudit,
  runBoundedWindowsProcessRootIdentityAudit,
  runBoundedWindowsProcessAudit,
  terminateExactProcessIdentities,
  processAuditPowerShellScript,
  validateAuditResult,
  validateProcessIdentityAuditResult,
  validateProcessRootIdentityAuditResult,
};

const path = require("node:path");
const { spawnSync } = require("node:child_process");

// Read-only Windows evidence. No process control, UI, authentication or CDP command.
function readSystemBrowserOwnership({ platform = process.platform, spawnSyncProcess = spawnSync } = {}) {
  if (platform !== "win32") throw new Error("System browser process ownership is not implemented for this platform");
  const script = String.raw`
$ErrorActionPreference='Stop'
$rows=@(Get-CimInstance Win32_Process -Property ProcessId,Name,CreationDate,ExecutablePath,CommandLine)
$listeners=@(Get-NetTCPConnection -State Listen -ErrorAction Stop)
$records=@(foreach($row in $rows){
  if([int]$row.ProcessId-lt 1){continue}
  [pscustomobject]@{pid=[int]$row.ProcessId;name=[string]$row.Name;createdAtMs=if($row.CreationDate){([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds()}else{0};executable=[string]$row.ExecutablePath;commandLine=[string]$row.CommandLine}
})
[pscustomobject]@{complete=$true;processes=$records;listeners=@($listeners|ForEach-Object {[pscustomobject]@{pid=[int]$_.OwningProcess;port=[int]$_.LocalPort;address=[string]$_.LocalAddress}})}|ConvertTo-Json -Compress -Depth 5
`;
  const result = spawnSyncProcess("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive",
    "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
  { encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error("System browser ownership inspection failed");
  let evidence;
  try { evidence = JSON.parse(result.stdout); } catch { throw new Error("System browser ownership inspection returned invalid JSON"); }
  return evidence;
}

function windowsArguments(command) {
  if (typeof command !== "string" || !command) throw new Error("System browser command line is unavailable");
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
    if (quoted) throw new Error("System browser command line has unbalanced quotes");
    args.push(arg);
  }
  return args;
}

const pathKey = value => typeof value === "string" && path.win32.isAbsolute(value)
  ? path.win32.normalize(value).replace(/[\\/]+$/, "").toLowerCase() : "";
function option(args, name) {
  const values = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === name) values.push(args[++i]);
    else if (args[i].startsWith(name + "=")) values.push(args[i].slice(name.length + 1));
  }
  if (values.length > 1) throw new Error("System browser ownership options are ambiguous");
  return values[0];
}

function inspectSystemBrowserSession(evidence, { executable, profilePath, saved = null, port = 0 }) {
  if (evidence?.complete !== true || !Array.isArray(evidence.processes) || !Array.isArray(evidence.listeners)
    || !pathKey(executable) || !pathKey(profilePath)) throw new Error("System browser ownership evidence is incomplete");
  const identities = new Set();
  const owned = [];
  for (const row of evidence.processes) {
    if (!Number.isInteger(row.pid) || row.pid < 1 || identities.has(row.pid)) throw new Error("System browser PID evidence is invalid");
    identities.add(row.pid);
    const browser = /(?:^|[\\/])(chrome|msedge)(?:\.exe)?$/i.test(row.executable || "") || /^(chrome|msedge)\.exe$/i.test(row.name || "");
    if (!browser && row.pid !== saved?.pid) continue;
    if (!row.commandLine || !pathKey(row.executable)) throw new Error("System browser command line or executable is unavailable");
    const args = windowsArguments(row.commandLine);
    const profile = option(args, "--user-data-dir");
    const ownsProfile = pathKey(profile) === pathKey(profilePath);
    if (row.pid === saved?.pid && (!ownsProfile || pathKey(row.executable) !== pathKey(executable)
      || (saved.createdAtMs && row.createdAtMs !== saved.createdAtMs))) {
      throw new Error("System browser PID was reused or its ownership changed");
    }
    if (!ownsProfile) continue;
    if (pathKey(row.executable) !== pathKey(executable) || pathKey(args[0]) !== pathKey(executable)
      || !Number.isFinite(row.createdAtMs) || row.createdAtMs <= 0) throw new Error("System browser executable or creation identity does not match");
    // Renderer/utility children may carry the profile but cannot own the browser CDP listener.
    if (option(args, "--type")) continue;
    const debugPort = Number(option(args, "--remote-debugging-port"));
    if (!Number.isInteger(debugPort) || debugPort < 1 || debugPort > 65535
      || option(args, "--remote-debugging-address") !== "127.0.0.1") throw new Error("System browser CDP configuration does not match");
    owned.push({ pid: row.pid, createdAtMs: row.createdAtMs, debugPort, executable, profilePath });
  }
  if (owned.length > 1) throw new Error("Multiple system browser owners were found");
  if (evidence.listeners.some(row => !Number.isInteger(row.port) || row.port < 1 || row.port > 65535
    || !Number.isInteger(row.pid) || row.pid < 1 || typeof row.address !== "string")) throw new Error("System browser listener evidence is incomplete");
  const targetPort = port || saved?.debugPort || owned[0]?.debugPort || 0;
  const listeners = evidence.listeners.filter(row => row.port === targetPort);
  if (!owned.length) {
    if (listeners.length) throw new Error("System browser CDP port belongs to another process");
    return { status: "absent", identity: null };
  }
  const identity = owned[0];
  if (identity.debugPort !== targetPort || (saved?.createdAtMs && (saved.pid !== identity.pid
    || saved.createdAtMs !== identity.createdAtMs))) throw new Error("System browser session identity changed");
  if (listeners.length !== 1 || listeners[0].pid !== identity.pid || listeners[0].address !== "127.0.0.1") {
    throw new Error("System browser owner is alive but its CDP listener is not exclusively ready");
  }
  return { status: "owned", identity };
}

module.exports = { readSystemBrowserOwnership, inspectSystemBrowserSession, windowsArguments };

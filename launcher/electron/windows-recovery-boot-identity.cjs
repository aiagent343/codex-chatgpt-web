const path = require("node:path");
const { runBoundedCommand } = require("./windows-process-audit.cjs");
const { digest } = require("./recovery-checkpoint.cjs");
const PROVIDER = "Microsoft-Windows-Kernel-General";
const GUID = "{a68ca8b7-004f-d7b6-a698-07e2de0f1f5d}";
const MAX_ADJUSTMENTS = 256;
const need = value => { if (!value) throw new Error("Windows recovery boot evidence failed closed"); };
function keys(value, expected) {
  need(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join() === expected.slice().sort().join());
}
function ticks(value) {
  need(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(value));
  const whole = value.slice(0, 19) + ".000Z", ms = Date.parse(whole);
  need(Number.isSafeInteger(ms) && ms >= 0 && new Date(ms).toISOString() === whole);
  return BigInt(ms) * 10000n + BigInt(value.slice(20, 27));
}
function validateWindowsBootSample(sample) {
  keys(sample, ["version", "provider", "providerGuid", "channel", "eventId", "bootRecordId", "bootStartTime", "cimBootTime", "adjustments"]);
  need(sample.version === 2 && sample.provider === PROVIDER && sample.providerGuid === GUID
    && sample.channel === "System" && sample.eventId === 12
    && Number.isSafeInteger(sample.bootRecordId) && sample.bootRecordId > 0
    && Array.isArray(sample.adjustments) && sample.adjustments.length <= MAX_ADJUSTMENTS);
  const started = ticks(sample.bootStartTime), current = ticks(sample.cimBootTime);
  let adjusted = started, previousRecord = sample.bootRecordId;
  for (const change of sample.adjustments) {
    keys(change, ["recordId", "oldTime", "newTime", "reason", "processId", "processName"]);
    need(Number.isSafeInteger(change.recordId) && change.recordId > previousRecord);
    need((change.reason === 1 || change.reason === 2)
      && Number.isSafeInteger(change.processId) && change.processId > 0
      && typeof change.processName === "string" && change.processName.length <= 32767);
    previousRecord = change.recordId;
    const delta = ticks(change.newTime) - ticks(change.oldTime);
    // Reason 1 changes wall time and the CIM boot timestamp. Reason 2 restores
    // the hardware clock on wake; elapsed sleep is not a second boot adjustment.
    // Keep every event in evidence. Unknown reasons and non-kernel RTC writers
    // fail closed; CIM must still agree exactly, without a drift tolerance.
    if (change.reason === 1) adjusted += delta;
    else need(change.processId === 4 && change.processName === "");
  }
  // CIM_DATETIME has microsecond precision, event XML has 100 ns precision.
  // This is exact truncation to the stored precision, never a drift tolerance.
  need(current > 0n && current % 10n === 0n && adjusted / 10n === current / 10n);
  return Object.freeze({ bootAtMs: Number(started / 10000n),
    bootIdentitySha256: digest({ algorithm: "windows-kernel-boot-event-v1", provider: PROVIDER,
      providerGuid: GUID, channel: "System", eventId: 12,
      bootRecordId: sample.bootRecordId, bootStartTime: sample.bootStartTime }) });
}

// Actual OS collector shared by admission and both owner checks. No caller clock,
// runtime callback, event text matching, registry write or clock adjustment.
const WINDOWS_BOOT_SAMPLE_SCRIPT = String.raw`
function Read-ZhiluopanBootEvidence {
  # A PS7 parent can leave its module directories in a PS5.1 child's environment.
  # Load this host's existing signed built-in module; never install/repair a module.
  Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Diagnostics/Microsoft.PowerShell.Diagnostics.psd1') -ErrorAction Stop
  $provider='Microsoft-Windows-Kernel-General'
  $first=Get-WinEvent -FilterHashtable @{LogName='System';ProviderName=$provider;Id=12} -MaxEvents 1 -ErrorAction Stop
  $xml=[xml]$first.ToXml()
  $rid=[long]$first.RecordId
  if($rid-lt 1){throw 'Invalid boot record'}
  $query="*[System[Provider[@Name='$provider'] and EventID=1 and EventRecordID > $rid]]"
  $changes=@()
  try {$changes=@(Get-WinEvent -LogName System -FilterXPath $query -MaxEvents 257 -ErrorAction Stop)}
  catch {if($_.FullyQualifiedErrorId-notlike 'NoMatchingEventsFound*'){throw}}
  if($changes.Count-gt 256){throw 'Boot evidence exceeded bound'}
  $deltas=@($changes|Sort-Object RecordId|ForEach-Object {
    $x=[xml]$_.ToXml()
    if([string]$x.Event.System.Provider.Guid-ne '{a68ca8b7-004f-d7b6-a698-07e2de0f1f5d}') {throw 'Clock provider mismatch'}
    $old=@($x.Event.EventData.Data|Where-Object Name -eq 'OldTime')
    $new=@($x.Event.EventData.Data|Where-Object Name -eq 'NewTime')
    $reason=@($x.Event.EventData.Data|Where-Object Name -eq 'Reason')
    $process=@($x.Event.EventData.Data|Where-Object Name -eq 'ProcessID')
    $name=@($x.Event.EventData.Data|Where-Object Name -eq 'ProcessName')
    if($old.Count-ne 1-or $new.Count-ne 1-or $reason.Count-ne 1-or $process.Count-ne 1-or $name.Count-ne 1){throw 'Clock fields missing'}
    if([string]$reason[0].'#text'-notmatch '^[12]$'-or [string]$process[0].'#text'-notmatch '^[1-9][0-9]*$'){throw 'Unsupported clock event'}
    [pscustomobject]@{recordId=[long]$_.RecordId;oldTime=[string]$old[0].'#text';newTime=[string]$new[0].'#text';
      reason=[int]$reason[0].'#text';processId=[long]$process[0].'#text';processName=[string]$name[0].'#text'}
  })
  $cim=Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $last=Get-WinEvent -FilterHashtable @{LogName='System';ProviderName=$provider;Id=12} -MaxEvents 1 -ErrorAction Stop
  if($last.RecordId-ne $rid-or $last.ToXml()-cne $first.ToXml()){throw 'Boot changed while sampled'}
  $start=@($xml.Event.EventData.Data|Where-Object Name -eq 'StartTime')
  if($start.Count-ne 1){throw 'Boot start field missing'}
  [pscustomobject]@{version=2;provider=[string]$xml.Event.System.Provider.Name;providerGuid=[string]$xml.Event.System.Provider.Guid;
    channel=[string]$xml.Event.System.Channel;eventId=[int]$xml.Event.System.EventID;bootRecordId=$rid;
    bootStartTime=[string]$start[0].'#text';cimBootTime=$cim.LastBootUpTime.ToUniversalTime().ToString('o');adjustments=$deltas}
}
`;
async function readWindowsBootEvidence(powershellExecutable) {
  need(process.platform === "win32");
  const powershell = powershellExecutable || path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  need(path.win32.isAbsolute(powershell));
  const script = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);\n"
    + WINDOWS_BOOT_SAMPLE_SCRIPT + "\nRead-ZhiluopanBootEvidence|ConvertTo-Json -Depth 5 -Compress";
  const output = await runBoundedCommand(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], { timeoutMs: 6000, maxOutputBytes: 1024 * 1024 });
  need(!output.timedOut && !output.outputExceeded && output.status === 0);
  const evidence = JSON.parse(output.stdout), identity = validateWindowsBootSample(evidence);
  return Object.freeze({ ...identity, evidence });
}
module.exports = { WINDOWS_BOOT_SAMPLE_SCRIPT, validateWindowsBootSample, readWindowsBootEvidence };

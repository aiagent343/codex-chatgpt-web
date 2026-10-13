// Evidence only. These labels grant no authority, retry, timeout or cleanup claim.
// A private WeakMap prevents arbitrary Error properties/messages becoming evidence.
const details = new WeakMap();
const reasons = new Set(["VALIDATION_REJECTED", "CANCELLED", "DEADLINE_EXPIRED",
  "CHILD_REJECTED", "COMMAND_TIMEOUT", "COMMAND_OUTPUT_LIMIT", "COMMAND_EXIT",
  "SAMPLE_INCOMPLETE", "BOOT_INVALID", "BOOT_AFTER_PROCESS", "PROCESS_ABSENT",
  "PID_MISMATCH", "PARENT_MISMATCH", "CREATION_BEFORE_SPAWN", "CREATION_AFTER_REQUEST",
  "CREATION_INVALID", "LIVE_CREATION_MISMATCH", "VISIBLE_WINDOW", "EXECUTABLE_MISMATCH",
  "ARGV_PARSE", "ARGV_MISMATCH", "REQUEST_PID_MISMATCH", "SAMPLE_CHANGED", "SAMPLE_COUNT",
  "IO_MISSING", "IO_DENIED", "IO_EXISTS", "JSON_INVALID"]);
const stages = new Set(["REQUEST_WAIT", "REQUEST_READ", "BASELINE_READ", "PREPARATION_LOAD",
  "CHECKPOINT_COLLECTION", "CONFIRMATION_COLLECTION", "CONFIRMATION_PUBLISH",
  "PREPARATION_RECHECK", "LAUNCH_PINS", "OS_COMMAND", "OS_COMMAND_RESULT",
  "OS_SAMPLE_PARSE", "OS_SAMPLE_VALIDATE", "OS_SAMPLE_STABILITY", "SAMPLE_COUNT"]);
function failure(reason) {
  const error = new Error("Windows recovery owner confirmation failed closed");
  details.set(error, { reason: reasons.has(reason) ? reason : "VALIDATION_REJECTED" });
  return error;
}
function ownerNeed(value, reason = "VALIDATION_REJECTED") { if (!value) throw failure(reason); }
function classified(error, stage) {
  const old = details.get(error);
  const reason = old?.reason ?? (error?.code === "ENOENT" ? "IO_MISSING"
    : ["EACCES", "EPERM"].includes(error?.code) ? "IO_DENIED"
    : error?.code === "EEXIST" ? "IO_EXISTS"
    : error instanceof SyntaxError ? "JSON_INVALID" : "VALIDATION_REJECTED");
  const wrapped = failure(reason);
  details.set(wrapped, { stage: old?.stage ?? (stages.has(stage) ? stage : "CONFIRMATION_COLLECTION"), reason });
  return wrapped;
}
function atOwnerStage(stage, action) {
  try {
    const result = action();
    return result && typeof result.then === "function"
      ? result.catch(error => { throw classified(error, stage); }) : result;
  } catch (error) { throw classified(error, stage); }
}
function ownerFailureDiagnostic(error, fallbackStage) {
  return Object.freeze({ ...details.get(classified(error, fallbackStage)) });
}
function ownerCommandEvidence(output) {
  const integer = (v, max) => Number.isSafeInteger(v) && v >= 0 && v <= max ? v : null;
  let queryStage = null;
  if (output?.status !== 0 && typeof output?.stdout === "string" && output.stdout.length <= 256) {
    try {
      const v = JSON.parse(output.stdout);
      if (Object.keys(v).sort().join() === "failed,ownerDiagnosticVersion,stage"
        && v.ownerDiagnosticVersion === 1 && v.failed === true
        && ["PROCESS_QUERY", "PROCESS_LIVE", "BOOT_QUERY", "SERIALIZE"].includes(v.stage)) queryStage = v.stage;
    } catch {}
  }
  return Object.freeze({
    queryStage,
    status: Number.isSafeInteger(output?.status) && Math.abs(output.status) <= 0xFFFFFFFF ? output.status : null,
    timedOut: output?.timedOut === true, outputExceeded: output?.outputExceeded === true,
    elapsedMs: integer(output?.elapsedMs, 120000),
    stdoutBytes: integer(output?.stdoutBytes, 32 * 1024 * 1024),
    stderrBytes: integer(output?.stderrBytes, 32 * 1024 * 1024),
    terminationAttempted: output?.terminationAttempted === true,
    terminationCompleted: output?.terminationCompleted === true,
    childExitObserved: output?.childExitObserved === true,
  });
}
module.exports = { ownerNeed, atOwnerStage, ownerFailureDiagnostic, ownerCommandEvidence };

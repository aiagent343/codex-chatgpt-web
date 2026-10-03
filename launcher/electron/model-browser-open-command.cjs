const fs = require("node:fs");
const path = require("node:path");

const OPEN_FLAG = "--open-model-browser";
const REQUEST_FLAG = "--model-browser-request-id=";
const PROTOCOL = "model-browser-open-v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function parseOpenRequest(argv) {
  const open = argv.filter(arg => arg.startsWith(OPEN_FLAG));
  const ids = argv.filter(arg => arg.startsWith("--model-browser-request-id"));
  if (!open.length && !ids.length) return null;
  if (open.length !== 1 || open[0] !== OPEN_FLAG || ids.length !== 1
    || !ids[0].startsWith(REQUEST_FLAG) || !UUID.test(ids[0].slice(REQUEST_FLAG.length))
    || argv.some(arg => arg.startsWith("--recovery-") || arg === "--launcher-smoke-test")) {
    throw new Error("Invalid model-browser open command");
  }
  return Object.freeze({ protocol: PROTOCOL, requestId: ids[0].slice(REQUEST_FLAG.length) });
}

// Command-only invocation: forward to the existing owner or exit. Never start a
// second BrowserHost/runtime, perform authentication, or dispatch a task here.
function bindModelBrowserOpenCommand({ app, argv, userData, isAvailable, assertBusinessIdle, openModelBrowser,
  showMainWindow, report, io = fs, now = () => new Date().toISOString() }) {
  const request = parseOpenRequest(argv);
  const gotLock = app.requestSingleInstanceLock(request || {});
  if (request || !gotLock) return { commandOnly: Boolean(request), gotLock, forwarded: Boolean(request && !gotLock) };

  const receipts = path.join(userData, "model-browser-open-requests");
  let inFlight = false;
  const writeOnce = (name, value) => io.writeFileSync(path.join(receipts, name), `${JSON.stringify(value)}\n`,
    { flag: "wx", mode: 0o600 });
  const receive = async (_event, commandLine, _cwd, additionalData) => {
    let incoming;
    try {
      incoming = parseOpenRequest(commandLine);
      if (!incoming) {
        if (additionalData?.protocol === PROTOCOL) throw new Error("Model-browser command arguments missing");
        showMainWindow();
        return;
      }
      if (!additionalData || Object.keys(additionalData).sort().join() !== "protocol,requestId"
        || additionalData.protocol !== incoming.protocol || additionalData.requestId !== incoming.requestId) {
        throw new Error("Model-browser command delivery mismatch");
      }
      if (inFlight || !isAvailable()) throw new Error("Model-browser opening is unavailable or busy");
      io.mkdirSync(receipts, { recursive: true, mode: 0o700 });
      // A claim survives throws, missing result publication and process restarts.
      // Delivery/exit code is never treated as proof of opening or readiness.
      writeOnce(`${incoming.requestId}.claim.json`, { ...incoming, at: now(), status: "UNKNOWN" });
      inFlight = true;
      let result;
      let openAttempted = false;
      try {
        if (typeof assertBusinessIdle !== "function") throw new Error("Business-idle preflight is unavailable");
        await assertBusinessIdle();
        // The async preflight must not leave a gap for another command or a
        // changed local lifecycle state. BrowserHost rechecks its own turn lock.
        if (!isAvailable()) throw new Error("Model-browser owner became unavailable during preflight");
        openAttempted = true;
        const browser = await openModelBrowser();
        result = { ...incoming, at: now(), status: "OPEN_CALL_RETURNED", openAttempted, browser,
          businessInputs: 0, authenticationPerformedByCommand: false };
      } catch (error) {
        result = { ...incoming, at: now(), status: openAttempted ? "FAILED_OR_UNKNOWN" : "REJECTED_BEFORE_OPEN", openAttempted,
          error: { name: error?.name || "Error", message: error?.message || String(error), code: error?.code ?? null },
          businessInputs: 0, authenticationPerformedByCommand: false };
      }
      try { writeOnce(`${incoming.requestId}.result.json`, result); }
      finally { inFlight = false; }
      report("model_browser.open_command_settled", { requestId: incoming.requestId, status: result.status });
    } catch (error) {
      report("model_browser.open_command_rejected", { requestId: incoming?.requestId ?? null,
        message: error?.message || String(error) });
    }
  };
  app.on("second-instance", (...args) => {
    void receive(...args).catch(error => {
      // Do not turn a logging failure into a retry of an already consumed command.
      process.stderr.write(`Model-browser command reporting failed: ${error?.message || error}\n`);
    });
  });
  return { commandOnly: false, gotLock: true, forwarded: false };
}

module.exports = { bindModelBrowserOpenCommand, parseOpenRequest };

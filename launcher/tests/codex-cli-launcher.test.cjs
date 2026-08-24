const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {
  WEBGPT_MODEL,
  isolatedCodexPaths,
  launchIsolatedCodexCli,
  verifyCodexExecutable,
  windowsLaunchScript,
} = require("../electron/codex-cli-launcher.cjs");

test("isolated CLI paths stay under the Provider home", () => {
  const coreHome = path.resolve("test-home", ".codex-chatgpt-web");
  const paths = isolatedCodexPaths(coreHome);
  assert.equal(paths.codexHome, path.join(coreHome, "codex-cli"));
  assert.equal(paths.journalPath, path.join(coreHome, "codex-cli", "integration-journal.json"));
  assert.throws(() => isolatedCodexPaths("relative"), /absolute path/);
});

test("Windows CLI launch inherits only the isolated CODEX_HOME and selects WebGPT medium", () => {
  let invocation;
  let unreferenced = false;
  const result = launchIsolatedCodexCli({
    codexExe: "C:\\Program Files\\OpenAI\\Codex\\codex.exe",
    codexHome: "C:\\Users\\Example\\.codex-chatgpt-web\\codex-cli",
    cwd: "C:\\Users\\Example",
    env: { SystemRoot: "C:\\Windows", CODEX_HOME: "C:\\Users\\Example\\.codex" },
    platform: "win32",
    verifyExecutable(value) { return value; },
    spawnProcess(executable, args, options) {
      invocation = { executable, args, options };
      return { pid: 321, unref() { unreferenced = true; } };
    },
  });

  assert.equal(result.pid, 321);
  assert.equal(result.model, WEBGPT_MODEL);
  assert.equal(invocation.options.env.CODEX_HOME, "C:\\Users\\Example\\.codex-chatgpt-web\\codex-cli");
  assert.equal(invocation.options.env.CODEX_HOME.includes("\\.codex\\"), false);
  assert.equal(invocation.options.shell, false);
  const encoded = invocation.args.at(-1);
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.equal(script, windowsLaunchScript(
    "C:\\Program Files\\OpenAI\\Codex\\codex.exe",
    "C:\\Users\\Example",
  ));
  assert.match(script, /chatgpt-web\/medium/);
  assert.equal(unreferenced, true);
});

test("WebGPT CLI only accepts a verified local codex executable", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cli-target-"));
  const executable = path.join(directory, "codex.exe");
  try {
    fs.writeFileSync(executable, "candidate");
    assert.equal(verifyCodexExecutable(executable), fs.realpathSync(executable));
    assert.throws(() => verifyCodexExecutable(path.join(directory, "other.exe")), /unavailable/);
    assert.throws(() => verifyCodexExecutable("relative\\codex.exe"), /absolute local executable/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("interactive CLI launch fails closed on unsupported platforms", () => {
  assert.throws(() => launchIsolatedCodexCli({
    codexExe: "/usr/bin/codex",
    codexHome: "/tmp/webgpt-codex",
    cwd: "/tmp",
    platform: "linux",
    verifyExecutable(value) { return value; },
  }), /currently supported on Windows/);
});

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const ts = require("../../node_modules/typescript/lib/typescript.js");

assert.equal(process.version, "v24.19.0");
assert.equal(ts.version, "5.9.3");
const root = path.resolve(__dirname, "../..");
function denied(name) { return () => { throw new Error("UNADMITTED_PORT: " + name); }; }
const blocked = new Proxy({}, { get: (_, key) => denied(String(key)) });
function load(relative, imports, processPort) {
  const filename = path.join(root, relative);
  let source = fs.readFileSync(filename, "utf8");
  if (relative.endsWith(".ts")) source = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  const context = vm.createContext({
    module, exports: module.exports, Error, AggregateError, URL,
    process: processPort,
    require(name) { assert(Object.hasOwn(imports, name), "unexpected import: " + name); return imports[name]; },
    setTimeout: denied("timer"), clearTimeout: denied("timer"), console,
  });
  new vm.Script(source, { filename }).runInContext(context);
  return module.exports;
}

function launchEnvironment(inherited) {
  const expectedHome = path.win32.resolve("X:/catalog-isolation/new-root/codex-cli");
  const expectedExecutable = path.win32.join(expectedHome, ".sandbox-bin", "codex.exe");
  const proc = Object.freeze({ platform: "win32", pid: 321, env: Object.freeze({ ...inherited }) });
  const imports = {
    "node:fs": blocked, "node:net": blocked, "node:path": path.win32,
    "node:child_process": { spawn: denied("native spawn") },
    "./atomic-file.cjs": blocked, "./logging.cjs": { redactText: value => value },
    "./process-tree.cjs": { DETACH_OWNED_CHILD: true, processRunning: denied("process lookup"),
      terminateOwnedProcessTree: denied("termination") },
    "./runtime-command.cjs": blocked, "./system-proxy.cjs": blocked,
    "./codex-binary-authority.cjs": blocked,
  };
  const { RuntimeSupervisor } = load("launcher/electron/runtime-supervisor.cjs", imports, proc);
  const supervisor = Object.create(RuntimeSupervisor.prototype);
  const child = new EventEmitter();
  child.pid = 765;
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const launches = [];
  const log = { info() {}, warn() {}, error() {} };
  Object.assign(supervisor, {
    codexHome: expectedHome,
    codexJournalPath: path.win32.join(expectedHome, "integration-journal.json"),
    browserDescriptorPath: "X:/catalog-isolation/new-root/runtime/launcher-browser.json",
    verifyCodexAuthority(refresh) {
      assert.equal(refresh, true);
      return { executable: expectedExecutable }; // Explicit metadata port; not native admission.
    },
    systemProxyEnvironment() { return {}; },
    spawnProcess(executable, args, options) { launches.push({ executable, args, options }); return child; },
    lastChildFailure: {}, lastChildOutput: {}, logger: log, lifecycle: log,
    writeState(status) { assert.equal(status, "starting"); },
  });
  assert.equal(supervisor.spawnChild("daemon", {
    executable: "record-only-runtime", args: ["serve"], cwd: "X:/catalog-isolation/runtime",
  }), child);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].options.windowsHide, true);
  const env = launches[0].options.env;
  const processPort = Object.freeze({ platform: "win32", env });
  const paths = load("src/workbench/paths.ts", {
    "node:fs": blocked, "node:os": { homedir: () => "X:/outer-user" }, "node:path": path.win32,
  }, processPort);
  const resolver = load("src/workbench/codex-runner.ts", {
    "node:crypto": blocked,
    "node:fs": {
      existsSync(name) { assert.equal(name, expectedExecutable); return true; },
      lstatSync(name) { assert.equal(name, expectedExecutable); return { isFile: () => true }; },
      realpathSync(name) { assert.equal(name, expectedExecutable); return name; },
    },
    "node:path": path.win32, "./paths": paths,
    "./mission/verifier": blocked, "../chatgpt-web-models": blocked,
  }, processPort);
  return { env, expectedHome, expectedExecutable, selectedHome: paths.isolatedCodexHome(env), resolver };
}

test("managed daemon home reaches the actual Workbench paths and pinned resolver", () => {
  const f = launchEnvironment({ CODEX_HOME: "X:/outer-user/.codex" });
  assert.equal(f.selectedHome, f.expectedHome);
  assert.equal(f.env.CODEX_HOME, f.expectedHome);
  assert.equal(f.env.CODEX_CHATGPT_WEB_CODEX_JOURNAL, path.win32.join(f.selectedHome, "integration-journal.json"));
  assert.equal(f.resolver.resolveCodexExecutable(f.env), f.expectedExecutable);
});

test("managed daemon home cannot be redirected by an inherited Workbench home", () => {
  const f = launchEnvironment({
    CODEX_HOME: "X:/outer-user/.codex",
    CODEX_WEB_GPT_CODEX_HOME: "X:/outer-unrelated/codex-cli",
  });
  assert.equal(f.selectedHome, f.expectedHome);
  assert.equal(f.env.CODEX_WEB_GPT_CODEX_HOME, f.expectedHome);
  assert.equal(f.resolver.resolveCodexExecutable(f.env), f.expectedExecutable);
});

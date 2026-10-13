"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const main = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");
const runtime = fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8");
const defaultHome = "Z:\\synthetic-only\\existing-user";
const candidateHome = "Z:\\synthetic-only\\candidate";
function launchPaths(env) {
  const begin = main.indexOf("function resolveUserPath(value) {");
  const end = main.indexOf("const ISOLATED_CODEX =");
  assert(begin >= 0 && end > begin);
  const context = vm.createContext({ path: path.win32, os: { homedir: () => defaultHome }, process: { env } });
  new vm.Script(main.slice(begin, end) + "\nglobalThis.resolved = {core: CORE_HOME, desktop: DESKTOP_CODEX_HOME};")
    .runInContext(context);
  return { ...context.resolved };
}
test("ordinary launcher keeps the existing Desktop home when no override is supplied", () => {
  for (const env of [{}, { CODEX_CHATGPT_WEB_HOME: candidateHome }, { CODEX_WEB_GPT_DESKTOP_CODEX_HOME: "  " }]) {
    assert.equal(launchPaths(env).desktop, path.win32.join(defaultHome, ".codex"));
  }
});
test("explicit Desktop home override is independent of the OS user home", () => {
  const isolatedDesktop = path.win32.join(candidateHome, "desktop-codex");
  const value = launchPaths({ CODEX_CHATGPT_WEB_HOME: candidateHome,
    CODEX_WEB_GPT_DESKTOP_CODEX_HOME: "  " + isolatedDesktop + "  " });
  assert.equal(value.core, candidateHome);
  assert.equal(value.desktop, isolatedDesktop);
  assert(main.includes("desktopCodexHome: DESKTOP_CODEX_HOME"));
});
test("a non-absolute Desktop override fails closed rather than falling back", () => {
  assert.throws(() => launchPaths({ CODEX_WEB_GPT_DESKTOP_CODEX_HOME: "relative-home" }), /absolute/i);
});
test("actual migration forwards only the explicit isolated Desktop path", async () => {
  const isolatedDesktop = path.win32.join(candidateHome, "desktop-codex");
  const configured = launchPaths({ CODEX_CHATGPT_WEB_HOME: candidateHome,
    CODEX_WEB_GPT_DESKTOP_CODEX_HOME: isolatedDesktop });
  assert.equal(configured.desktop, isolatedDesktop);
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const unavailable = new Proxy({}, { get: () => deny });
  const journal = path.win32.join(candidateHome, "codex-cli", "integration-journal.json");
  const memoryFs = new Proxy({ existsSync(filename) { assert.equal(filename, journal); return false; } },
    { get: (target, key) => target[key] || deny });
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError, Buffer,
    process: { platform: "win32", env: {} }, setTimeout: deny, clearTimeout: deny,
    require(name) {
      assert(["node:path", "node:fs", "node:os", "node:crypto", "node:child_process",
        "./atomic-file.cjs", "./runtime-command.cjs", "./logging.cjs", "./process-tree.cjs",
        "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name));
      if (name === "node:path") return path.win32;
      if (name === "node:fs") return memoryFs;
      return unavailable;
    },
  });
  new vm.Script(runtime, { filename: "actual-runtime.cjs" }).runInContext(context);
  for (const installed of [false, true]) {
    const calls = [];
    const host = Object.create(context.module.exports.RuntimeHost.prototype);
    Object.assign(host, { active: null, activeChild: null, lifecycleOperation: null, platform: "win32",
      codexJournalPath: journal, codexHome: path.win32.join(candidateHome, "codex-cli"),
      desktopCodexHome: configured.desktop, logger: { info() {}, warn() {}, error() {} },
      launcherControlEnvironment: () => ({}),
      supervisor: { async stopForSetup(reason) { calls.push({ stop: reason }); } },
      async run(name, args, options) {
        calls.push({ name, args: [...args], env: { ...options.env } });
        if (args[0] === "route") return { stdout: JSON.stringify({ installed, active: installed,
          configPath: path.win32.join(isolatedDesktop, "config.toml"), errors: [] }) };
        assert.equal(args[0], "uninstall"); return { stdout: "" };
      },
    });
    const result = await host.ensureDesktopRouteIsOfficial();
    assert.equal(result.changed, installed);
    for (const call of calls.filter(call => call.env)) {
      assert.equal(call.env.CODEX_HOME, isolatedDesktop);
      assert(!JSON.stringify(call).includes(defaultHome.replaceAll("\\", "\\\\")));
    }
    assert.equal(calls.filter(call => call.stop).length, installed ? 1 : 0);
  }
});


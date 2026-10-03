"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("typescript");
const root = path.resolve(__dirname, "../..");
const runtimeSource = fs.readFileSync(path.join(root, "launcher/electron/runtime.cjs"), "utf8");
const configSource = fs.readFileSync(path.join(root, "src/config.ts"), "utf8");
const setupSource = fs.readFileSync(path.join(root, "src/setup.ts"), "utf8");

// Execute production RuntimeHost.setupCore and the actual pure config constructors.
// Real process, socket, browser/auth, filesystem writes and services are forbidden.
function sourceFunction(source, name) {
  const tree = ts.createSourceFile("input.ts", source, ts.ScriptTarget.Latest, true);
  const declaration = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert(declaration, name);
  return ts.transpileModule(declaration.getText(tree).replace(/^export\s+/, ""), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}
const configFunctions = sourceFunction(configSource, "defaultConfig") + sourceFunction(setupSource, "baseConfig");
function fixture(env = {}, existing = null) {
  const calls = [], attempts = [];
  const deny = () => { attempts.push("FORBIDDEN_SIDE_EFFECT"); throw Error("FORBIDDEN_SIDE_EFFECT"); };
  const forbidden = new Proxy({}, { get: () => deny });
  const context = vm.createContext({
    module: { exports: {} }, Error, AggregateError, Buffer, structuredClone,
    process: { platform: "win32", env },
    require(name) {
      if (name === "node:path") return path.win32;
      assert(["node:fs", "node:os", "node:crypto", "node:child_process", "./atomic-file.cjs",
        "./runtime-command.cjs", "./logging.cjs", "./process-tree.cjs", "./codex-binary-authority.cjs",
        "./codex-cli-launcher.cjs"].includes(name), name);
      return forbidden;
    },
    setTimeout: deny, clearTimeout: deny,
  });
  vm.runInContext(runtimeSource, context);
  const host = Object.create(context.module.exports.RuntimeHost.prototype);
  host.active = null; host.activeChild = null; host.lifecycleOperation = null;
  host.codexExecutablePath = "Z:\\memory-candidate\\codex.exe";
  host.codexAuthorityVerifier = () => { calls.push({ type: "authority" }); return {}; };
  host.browserDescriptorPath = "Z:\\memory-candidate\\browser.json";
  host.runtimeConfigSnapshot = () => existing
    ? { configured: true, owner: "launcher", mode: existing.mode, config: structuredClone(existing) }
    : { configured: false, owner: "none", mode: "browser-only", serialized: null };
  host.runSetup = async (name, args) => {
    calls.push({ type: "setup-boundary", name, args: [...args] });
    return { stdout: "MEMORY_ONLY_NOT_REAL_SETUP" };
  };
  const configContext = vm.createContext({
    structuredClone, Error, Number, Date, VERSION: "2.0.3",
    getConfigDir: () => "Z:\\memory-candidate\\core",
    join: path.win32.join, defaultChromeExecutable: () => "Z:\\memory-candidate\\inert-browser.exe",
    defaultBrokerEndpoint: () => "\\\\.\\pipe\\memory-candidate",
    randomBytes: () => ({ toString: () => "SYNTHETIC_NOT_A_CREDENTIAL" }),
    currentRuntimeCommand: () => ["Z:\\memory-candidate\\inert-runtime.exe"],
  });
  vm.runInContext(configFunctions, configContext);
  async function generatedConfig() {
    await host.setupCore();
    const boundary = calls.find(x => x.type === "setup-boundary");
    assert(boundary);
    const portIndex = boundary.args.indexOf("--port");
    const options = { mode: existing?.mode || "browser-only", acknowledgedUnofficial: true,
      browserHostDescriptorPath: host.browserDescriptorPath,
      ...(portIndex < 0 ? {} : { port: Number(boundary.args[portIndex + 1]) }) };
    return configContext.baseConfig(existing || undefined, options);
  }
  return { host, calls, attempts, generatedConfig };
}

test("first ordinary setup forwards explicit candidate Provider port into actual config constructor", async () => {
  const f = fixture({ CODEX_WEB_GPT_PROVIDER_PORT: "28741", CODEX_WEB_GPT_WORKBENCH_PORT: "28742" });
  const config = await f.generatedConfig();
  assert.equal(config.port, 28741, "first setup must not fall back to formal 17841");
  assert.equal(config.browserHost, "launcher");
  assert.equal(f.calls.filter(x => x.type === "setup-boundary").length, 1);
  assert.deepEqual(f.attempts, []);
});

test("unset and blank override preserve historical default only", async () => {
  for (const value of [undefined, "", " "]) {
    const f = fixture(value === undefined ? {} : { CODEX_WEB_GPT_PROVIDER_PORT: value });
    assert.equal((await f.generatedConfig()).port, 17841);
    assert.equal(f.calls.find(x => x.type === "setup-boundary").args.includes("--port"), false);
    assert.deepEqual(f.attempts, []);
  }
});

test("invalid candidate Provider port fails before setup boundary", async () => {
  for (const value of ["0", "65536", "-1", "NaN", "1.5", "28741/path", "0x7045", "2e4"]) {
    const f = fixture({ CODEX_WEB_GPT_PROVIDER_PORT: value });
    await assert.rejects(f.host.setupCore(), /CODEX_WEB_GPT_PROVIDER_PORT/);
    assert.equal(f.calls.some(x => x.type === "setup-boundary"), false);
    assert.deepEqual(f.attempts, []);
  }
});

test("candidate Provider and Workbench port conflict is refused", async () => {
  for (const env of [
    { CODEX_WEB_GPT_PROVIDER_PORT: "28742", CODEX_WEB_GPT_WORKBENCH_PORT: "28742" },
    { CODEX_WEB_GPT_PROVIDER_PORT: "17842" },
  ]) {
    const f = fixture(env);
    await assert.rejects(f.host.setupCore(), /Workbench|WORKBENCH/);
    assert.equal(f.calls.some(x => x.type === "setup-boundary"), false);
    assert.deepEqual(f.attempts, []);
  }
});

test("existing configured Provider port is preserved and conflicting override is refused", async () => {
  for (const env of [{}, { CODEX_WEB_GPT_PROVIDER_PORT: " 28741 " }]) {
    const f = fixture(env, { mode: "browser-only", port: 28741 });
    assert.equal((await f.generatedConfig()).port, 28741);
    assert.deepEqual(f.attempts, []);
  }
  const mismatch = fixture({ CODEX_WEB_GPT_PROVIDER_PORT: "28743" }, { mode: "browser-only", port: 28741 });
  await assert.rejects(mismatch.host.setupCore(), /configured|existing/i);
  assert.equal(mismatch.calls.some(x => x.type === "setup-boundary"), false);
  assert.deepEqual(mismatch.attempts, []);
});

test("invalid Workbench port rejects explicit Provider setup before any setup effects", async () => {
  for (const value of ["0", "65536", "bad-port"]) {
    const f = fixture({ CODEX_WEB_GPT_PROVIDER_PORT: "28741", CODEX_WEB_GPT_WORKBENCH_PORT: value });
    await assert.rejects(f.host.setupCore(), /CODEX_WEB_GPT_WORKBENCH_PORT/);
    assert.equal(f.calls.some(x => x.type === "setup-boundary"), false);
    assert.deepEqual(f.attempts, []);
  }
});

test("port override cannot bypass existing activity or pinned binary authority", async () => {
  const busy = fixture({ CODEX_WEB_GPT_PROVIDER_PORT: "28741" });
  busy.host.active = "another-operation";
  await assert.rejects(busy.host.setupCore(), /Another launcher operation/);
  assert.deepEqual(busy.calls, []);
  const authority = fixture({ CODEX_WEB_GPT_PROVIDER_PORT: "28741" });
  authority.host.codexAuthorityVerifier = () => { throw Error("PINNED_AUTHORITY_REJECTED"); };
  await assert.rejects(authority.host.setupCore(), /PINNED_AUTHORITY_REJECTED/);
  assert.deepEqual(authority.calls, []);
  assert.deepEqual([...busy.attempts, ...authority.attempts], []);
});

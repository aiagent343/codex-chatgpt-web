"use strict";
// Real candidate environment helper -> runner/transport -> inert spawn boundary.
// No CLI, Provider, native process, credential, or business operation is started.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../node_modules/typescript/lib/typescript.js");
const outerKeys = ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_CI", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "CODEX_SESSION_ID", "CODEX_THREAD_ID"];
const forbidden = () => { throw Error("Unexpected offline side effect"); };
const closed = text => new ReadableStream({ start(c) {
  if (text) c.enqueue(new TextEncoder().encode(text)); c.close();
} });
function fixture() {
  const parent = { PATH: "C:/offline/runtime", PARENT_ONLY: "not-in-child-snapshot",
    CODEX_HOME: "C:/offline/outer", CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION: "1",
    ...Object.fromEntries(outerKeys.map(key => [key, "offline-outer-sentinel"])) };
  const requested = { ...parent, CHILD_ONLY: "preserve", CODEX_HOME: "C:/offline/wrong-home" };
  delete requested.PARENT_ONLY;
  const spawns = [], methods = [], cache = new Map(); let ends = 0;
  const globals = { Error, AggregateError, Buffer, Response, TextDecoder, Date, setTimeout, clearTimeout,
    process: { env: parent }, Bun: { spawn(args, options) {
      spawns.push({ args, options });
      if (args.at(-1) === "--version") return {
        stdout: closed("codex-cli 0.146.1\n"), stderr: closed(""), exited: Promise.resolve(0), kill: forbidden,
      };
      let out, err, resolveExit;
      const exited = new Promise(resolve => { resolveExit = resolve; });
      return { exited, kill: forbidden,
        stdout: new ReadableStream({ start(c) { out = c; } }),
        stderr: new ReadableStream({ start(c) { err = c; } }),
        stdin: { flush: async () => {}, end() { ends++; out.close(); err.close(); resolveExit(0); },
          write(line) { const m = JSON.parse(line); methods.push(m.method);
            let result;
            if (m.method === "initialize") result = { userAgent: "offline/0.146.1" };
            else if (m.method === "account/read") result = { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
            else if (m.method === "model/list") result = { data: [{ id: "offline-metadata" }] };
            else assert.equal(m.method, "initialized", "semantic dispatch forbidden");
            if (result) out.enqueue(new TextEncoder().encode(JSON.stringify({ id: m.id, result }) + "\n"));
          } },
      };
    } } };
  function load(name) {
    if (cache.has(name)) return cache.get(name);
    const file = path.join(__dirname, "../src/workbench", name + ".ts");
    const output = ts.transpileModule(fs.readFileSync(file, "utf8"), { fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
    const module = { exports: {} }; cache.set(name, module.exports);
    vm.runInNewContext(output.outputText, { ...globals, module, exports: module.exports, require(spec) {
      if (spec.startsWith("node:")) return require(spec);
      if (["./codex-runner", "./app-server-stdio"].includes(spec)) return load(spec.slice(2));
      assert(["./paths", "./mission/verifier", "../chatgpt-web-models", "./app-server-shadow"].includes(spec), spec);
      return new Proxy({}, { get: () => forbidden });
    } }, { filename: file });
    return module.exports;
  }
  const helper = load("codex-runner"), { AppServerStdioTransport: Transport } = load("app-server-stdio");
  const { ProcessAppServerCodexRunner: Runner } = load("app-server-execution");
  const runner = new Runner({ executable: "C:/offline/codex.exe", codexHome: "C:/offline/private",
    expectedExecutableSha256: null, repository: {}, postToolRecovery: {}, env: requested });
  return { parent, requested, spawns, methods, runner, Transport, helper, ends: () => ends };
}
function assertClean(env) {
  assert(env, "child environment must be explicit");
  for (const key of outerKeys) assert.equal(Object.hasOwn(env, key), false, "outer control variable resurrected: " + key);
  assert.equal(Object.hasOwn(env, "PARENT_ONLY"), false);
  assert.equal(env.CHILD_ONLY, "preserve");
  assert.equal(env.PATH, "C:/offline/runtime");
  assert.equal(env.CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION, "1");
}
test("transport does not reintroduce parent variables removed from explicit child environment", async () => {
  const f = fixture(), env = f.helper.isolatedCodexChildEnvironment(f.requested);
  const t = new f.Transport({ executable: "offline", args: ["app-server"], cwd: "C:/offline/private", env });
  const before = { ...env }; t.start();
  try { assertClean(f.spawns[0].options.env); assert.deepEqual({ ...env }, before); }
  finally { await t.closeInputAndWaitForExit(); }
  assert.equal(f.ends(), 1);
  assert.equal(f.parent.CODEX_THREAD_ID, "offline-outer-sentinel");
});
test("version verification uses the same isolated home and child environment", async () => {
  const f = fixture();
  assert.equal(await f.runner.verifyVersion(), "0.146.1");
  assertClean(f.spawns[0].options.env);
  assert.equal(f.spawns[0].options.env.CODEX_HOME, "C:/offline/private");
  assert.equal(f.spawns[0].options.cwd, "C:/offline/private");
  await f.runner.verifyVersion(); assert.equal(f.spawns.length, 1);
});
test("full metadata path isolates both children and settles without semantic dispatch", async () => {
  const f = fixture(); await f.runner.prepareModelCatalog(); f.runner.assertCatalogInitializationSettled();
  assert.equal(f.spawns.length, 2);
  for (const child of f.spawns) {
    assertClean(child.options.env); assert.equal(child.options.env.CODEX_HOME, "C:/offline/private");
    assert.equal(child.options.cwd, "C:/offline/private");
  }
  assert.deepEqual(f.methods, ["initialize", "initialized", "account/read", "model/list"]);
  assert.equal(f.ends(), 1); await f.runner.prepareModelCatalog(); assert.equal(f.spawns.length, 2);
});
test("omitted transport environment still inherits the parent", async () => {
  const f = fixture();
  const t = new f.Transport({ executable: "offline", args: ["app-server"], cwd: "C:/offline" });
  t.start(); try { assert.deepEqual({ ...f.spawns[0].options.env }, f.parent); }
  finally { await t.closeInputAndWaitForExit(); }
});

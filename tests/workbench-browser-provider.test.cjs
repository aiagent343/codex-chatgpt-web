"use strict";
// Offline boundary tests of actual modules. Pinned binary/hash and disk are explicit
// ports here; genuine fixed-binary protocol evidence is collected separately.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), crypto = require("node:crypto");
const ts = require("../node_modules/typescript/lib/typescript.js");
const { fixture: providerFixture } = require("./provider-shutdown-handoff.test.cjs");
const { fixture: workbenchFixture } = require("./workbench-model-catalog-initialization.test.cjs");
async function prepared(options = {}) {
  const home = path.resolve("offline-browser-cli"), binaryPath = path.join(home, ".sandbox-bin", "codex.exe");
  const files = new Map(), reads = [], writes = [], cancellations = [];
  const embedded = Buffer.from('{"models":[{"slug":"gpt-5.5"}]}');
  const binary = { subarray(offset, end) {
    assert.equal(offset, 270396039); assert.equal(end - offset, 326384); return embedded;
  } };
  if (options.config) files.set(path.join(home, "config.toml"), JSON.stringify(options.config));
  let redirected = false;
  const ports = {
    "node:path": path,
    "node:crypto": { createHash() { let data; return {
      update(value) { data = value; return this; }, digest() {
        if (data === binary) return options.badBinary ? "wrong" : "pinned";
        if (data === embedded) return options.badEmbedded ? "wrong" : "5540EFE335290D3636B0733DBDF1B2FB337BD2218D434A5849A0290B133D8CF6";
        return crypto.createHash("sha256").update(data).digest("hex");
      } }; } },
    "node:fs": {
      existsSync: file => files.has(file),
      lstatSync: file => ({ isDirectory: () => file === home, isFile: () => files.has(file) }),
      realpathSync: file => redirected ? path.join(home, "foreign") : file,
      readFileSync(file) { reads.push(file); if (file === binaryPath) return binary;
        assert(files.has(file), "Unexpected file read (including auth): " + file); return files.get(file); },
      writeFileSync(file, value, flags) { assert.equal(flags.flag, "wx"); assert(!files.has(file)); files.set(file, value); writes.push(file); },
    },
    "../model-catalog": { nativeCatalogSupportsChatGptWebDirectApplyPatch: () => options.nativeEligible !== false,
      augmentNativeModelCatalog: () => ({ models: [{ slug: "gpt-5.5" }, { slug: "gpt-5.5-chatgpt-web-medium", apply_patch_tool_type: "freeform" }] }) },
    "../chatgpt-web-models": { isChatGptWebCodexModelAlias: slug => slug.startsWith("gpt-5.5-chatgpt-web-") },
    "./codex-runner": { PINNED_CODEX_SHA256: "PINNED", resolveCodexExecutable: () => binaryPath },
    "./paths": { isolatedCodexHome: () => home },
    "../adapters/chatgpt-web": { chatGptNativeRelayRuns: { cancelTurnAndWait(threadId, turnId) {
      cancellations.push({ threadId, turnId }); return options.stopPromise ?? Promise.resolve();
    } } },
  };
  const file = path.resolve(__dirname, "../src/workbench/browser-provider.ts");
  const context = vm.createContext({ Error, Buffer, Object, JSON, process: { platform: process.platform, env: {} }, Bun: { TOML: { parse: JSON.parse } } });
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  const module = new vm.SourceTextModule(compiled.outputText, { context });
  await module.link(spec => {
    assert(Object.hasOwn(ports, spec), "Unexpected import " + spec); const values = ports[spec];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    }, { context });
  });
  await module.evaluate();
  const create = () => module.namespace.prepareWorkbenchBrowserProvider({ mode: options.mode ?? "browser-only", host: "127.0.0.1", port: 28741 });
  return { create, home, reads, writes, files, cancellations, redirect() { redirected = true; } };
}

test("explicit Stop delegates exact identity to the original relay and awaits it without configuration writes", async () => {
  let release; const stopPromise = new Promise(resolve => release = resolve);
  const f = await prepared({ stopPromise }), p = f.create(), beforeWrites = f.writes.length;
  let done = false; const stop = p.cancelTurnAndWait("original-thread", "original-turn").then(() => done = true);
  assert.deepEqual(f.cancellations, [{ threadId: "original-thread", turnId: "original-turn" }]);
  await Promise.resolve(); assert.equal(done, false); assert.equal(f.writes.length, beforeWrites);
  release(); await stop; assert.equal(done, true);
});

test("no-auth child arguments and catalog are derived without editing integration or reading auth", async () => {
  const f = await prepared(), p = f.create(), args = Array.from(p.appServerArguments(f.home));
  assert(args.includes('model_provider="chatgpt_web_workbench"'));
  assert(args.some(x => x.includes("requires_openai_auth=false") && x.includes("http://127.0.0.1:28741/v1")));
  assert.equal(f.writes.length, 1); assert.match(f.writes[0], /workbench-browser-models-[a-f0-9]{64}\.json$/);
  assert.equal(p.catalog.models.length, 1);
  p.catalog.models.length = 0; assert.equal(p.catalog.models.length, 1);
  assert.equal(f.create().catalogSha256, p.catalogSha256); assert.equal(f.writes.length, 1);
  assert.throws(() => p.appServerArguments(path.join(f.home, "another")), /home mismatch/);
  assert.equal(f.reads.some(x => /auth|integration-journal/.test(x)), false);
});

test("browser-only child disables unused plugin startup sync without changing tool or security policy", async () => {
  const config = { features: { plugins: true }, approval_policy: "on-request", sandbox_mode: "workspace-write",
    windows: { sandbox: "unelevated" } };
  const f = await prepared({ config }), p = f.create();
  const before = f.files.get(path.join(f.home, "config.toml"));
  for (let index = 0; index < 2; index++) {
    const args = Array.from(p.appServerArguments(f.home));
    assert.equal(args.filter(x => x === "features.plugins=false").length, 1);
    assert(args.includes("features.multi_agent=false"));
    assert(!args.some(x => /approval_policy|sandbox_mode|windows\.sandbox|shell_tool|disable.*sandbox/.test(x)));
  }
  assert.equal(f.files.get(path.join(f.home, "config.toml")), before);
  assert.equal(f.writes.length, 1, "only the qualified derived model catalog is written");
});

test("wrong CLI, wrong embedded bytes, unsupported metadata or wrong mode fail before writing", async () => {
  for (const option of [{ badBinary: true }, { badEmbedded: true }, { nativeEligible: false }, { mode: "full" }]) {
    const f = await prepared(option); assert.throws(f.create); assert.equal(f.writes.length, 0);
  }
});

test("reserved provider collision includes profile tables and cannot inherit credentials", async () => {
  const f = await prepared({ config: { profiles: { custom: { model_providers: { chatgpt_web_workbench: { env_key: "FOREIGN_KEY" } } } } } });
  assert.throws(f.create, /Reserved/); assert.equal(f.writes.length, 0);
});

test("catalog corruption and redirected path are refused without overwrite", async () => {
  const f = await prepared(), p = f.create(); f.files.set(f.writes[0], "corrupt");
  assert.throws(p.assertUsable, /changed/); assert.throws(f.create, /changed/); assert.equal(f.writes.length, 1);
  const g = await prepared(), q = g.create(); g.redirect(); assert.throws(q.assertUsable, /direct private/);
});

test("Provider local readiness is independent of upstream HTTP and remains browser- and integrity-gated", async () => {
  const f = await prepared(), p = f.create(), provider = await providerFixture({ browserProvider: p });
  const h = await provider.health();
  assert.equal(h.catalog_ready, true); assert.equal(h.model_catalog_tool_capable, true);
  assert.equal(h.model_catalog_source, "pinned-local"); assert.equal(h.successful_model_catalog_requests, 0);
  assert.equal(h.last_model_catalog_http_status, null);
  const response = await provider.request("/v1/models", "GET"); assert.equal(response.status, 200);
  assert.equal((await response.json()).models.length, 1);
  f.files.set(f.writes[0], "corrupt");
  assert.equal((await provider.health()).catalog_ready, false);
  assert.equal((await provider.request("/v1/models", "GET")).status, 503);
  const g = await prepared(), q = g.create();
  assert.equal((await (await providerFixture({ browserProvider: q, browserReady: false })).health()).catalog_ready, false);
  await assert.rejects(providerFixture({ browserProvider: q, startupMode: "recovery-dependency" }), /normal browser-only/);
});

test("Workbench passes no-auth configuration to the actual metadata runner and still settles it", async () => {
  const args = [], p = { assertUsable() {}, appServerArguments(home) {
    assert.equal(home, "C:/offline"); return ["-c", 'model_provider="chatgpt_web_workbench"'];
  } };
  const f = await workbenchFixture("ready", { browserProvider: p, accountResponse: { account: null, requiresOpenaiAuth: false }, onSpawn: a => args.push(Array.from(a)) });
  try {
    assert.equal((await f.submit()).status, 202);
    assert.equal(args.length, 1); assert(args[0].includes('model_provider="chatgpt_web_workbench"'));
    assert.equal(f.events.includes("stdin.end"), true); assert.equal(f.events.includes("process.exit"), true);
  } finally { await f.handle.stop(); }
});

test("invalid child configuration cannot create a metadata transport or replay", async () => {
  const p = { assertUsable() {}, appServerArguments() { throw new Error("catalog changed"); } };
  const f = await workbenchFixture("ready", { browserProvider: p });
  try {
    assert.equal((await f.submit()).status, 409); assert.equal((await f.submit()).status, 409);
    assert.equal(f.events.includes("spawn"), false); assert.equal(f.events.includes("submitTurn"), false);
    f.runner.assertCatalogInitializationSettled();
  } finally { await f.handle.stop(); }
});

"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const ts = require("typescript"), jsxRuntime = require("react/jsx-runtime");
const root = path.resolve(__dirname, "..");
const { createStateStore } = require("../electron/state.cjs");
const sourcePath = path.join(root, "src/App.tsx");
const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
  fileName: sourcePath,
  compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  reportDiagnostics: true,
  transformers: { before: [context => {
    const visit = node => {
      if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression)
        && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword
        && node.expression.name.text === "meta" && node.name.text === "url") {
        return context.factory.createStringLiteral(pathToFileURL(sourcePath).href);
      }
      return ts.visitEachChild(node, visit, context);
    };
    return source => ts.visitNode(source, visit);
  }] },
});
assert.deepEqual(output.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error), []);

for (const sample of [
  { name: "fresh state", language: null, onboardingComplete: false, expected: "zh-CN" },
  { name: "previously stopped on promotion", language: "en", onboardingComplete: false, expected: "en" },
  { name: "saved Chinese", language: "zh-CN", onboardingComplete: false, expected: "zh-CN" },
  { name: "existing configured entry", language: "en", onboardingComplete: true, expected: "en" },
  { name: "blocked recovery diagnostic entry", language: null, onboardingComplete: false, expected: "zh-CN", blocked: true },
]) test(`${sample.name} enters the real shell without welcome IPC or readiness fabrication`, async t => {
  const deny = () => { throw new Error("UNADMITTED_SIDE_EFFECT"); };
  // Missing-file read supplies production defaults; no state store update is called.
  const state = { ...createStateStore(path.join(__dirname, "absent-direct-entry-state.json")).read(),
    language: sample.language, onboardingComplete: sample.onboardingComplete };
  const snapshot = { state, browser: sample.blocked ? null : { authenticated: false, status: "signed-out" },
    logs: [], operation: sample.blocked ? { name: "runtime-start", status: "failed", message: "启动恢复检查未通过" } : null,
    version: "2.0.3", platform: "win32", smokePassed: false };
  const original = JSON.stringify(snapshot), invocations = [], subscriptions = new Map();
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(root, "electron/preload.cjs"), "utf8"), {
    require(name) {
      assert.equal(name, "electron");
      return {
        contextBridge: { exposeInMainWorld(key, value) { assert.equal(key, "codexWebLauncher"); api = value; } },
        ipcRenderer: {
          async invoke(channel, ...args) { invocations.push([channel, ...args]); assert.equal(channel, "launcher:snapshot"); return snapshot; },
          on(channel, listener) { subscriptions.set(channel, listener); },
          removeListener(channel, listener) { assert.equal(subscriptions.get(channel), listener); subscriptions.delete(channel); },
          send: deny,
        },
      };
    },
  });
  const slots = [], effects = [];
  let cursor = 0, firstRender = true;
  const hooks = {
    useState(initial) { const i = cursor++; if (firstRender) slots[i] = initial; return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }]; },
    useEffect(effect) { if (firstRender) effects.push(effect); },
    useCallback: callback => callback,
    useLayoutEffect: deny, useMemo: deny, useRef: deny,
  };
  const modules = { react: hooks, "react/jsx-runtime": jsxRuntime, "motion/react": { AnimatePresence: "presence" },
    "./i18n": { copyFor: language => ({ language }) }, "./icons": { Icon: deny }, "./auth-confirmation": { runSingleFlight: deny } };
  const exports = {};
  vm.runInNewContext(output.outputText, { exports, URL, Error, window: { codexWebLauncher: api },
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; } });
  const render = () => { cursor = 0; const result = exports.App(); firstRender = false; return result; };
  render();
  const cleanup = effects[0]();
  for (let i = 0; i < 12; i++) await Promise.resolve();
  const rendered = render(), components = [];
  const visit = node => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === "object") {
      if (typeof node.type === "function") components.push(node);
      visit(node.props?.children);
    }
  };
  visit(rendered);
  cleanup();
  assert.equal(rendered.props["data-language"], sample.expected);
  assert.equal(components.some(node => node.type.name === "Onboarding"), false, "welcome must not gate entry");
  const shell = components.find(node => node.type.name === "LauncherShell");
  assert.ok(shell, "render the existing real LauncherShell");
  assert.equal(shell.props.snapshot, snapshot);
  if (sample.blocked) {
    assert.equal(shell.props.browser, null);
    const toast = components.find(node => node.type.name === "ErrorToast");
    assert.ok(toast, "the actual recovery failure must remain visible");
    assert.equal(toast.props.message, snapshot.operation.message);
  } else assert.equal(shell.props.browser.authenticated, false);
  assert.equal(shell.props.snapshot.smokePassed, false);
  assert.notEqual(shell.props.snapshot.state.coreSetupComplete, true);
  assert.notEqual(shell.props.snapshot.state.codexCatalogVerified, true);
  assert.equal(JSON.stringify(snapshot), original, "no flags are fabricated to enter the shell");
  assert.deepEqual(invocations, [["launcher:snapshot"]], "entry must not trigger completion, social, auth, setup or autostart IPC");
  assert.equal(subscriptions.size, 0);
  t.diagnostic(JSON.stringify({ language: sample.expected, shell: shell.type.name, invocations, readinessPreserved: true }));
});

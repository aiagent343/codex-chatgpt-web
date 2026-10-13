"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const ts = require("typescript");
const jsxRuntime = require("react/jsx-runtime");
const root = path.resolve(__dirname, "..");

test("initial snapshot rejection renders its error instead of a perpetual loading screen", async t => {
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const original = new Error("启动状态读取失败：配置内容无法解析");
  const invocations = [], subscriptions = new Map();
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(root, "electron/preload.cjs"), "utf8"), {
    require(name) {
      assert.equal(name, "electron");
      return {
        contextBridge: { exposeInMainWorld(key, value) { assert.equal(key, "codexWebLauncher"); api = value; } },
        ipcRenderer: {
          async invoke(channel, ...args) {
            invocations.push([channel, ...args]); assert.equal(channel, "launcher:snapshot"); throw original;
          },
          on(channel, listener) { assert.ok(!subscriptions.has(channel)); subscriptions.set(channel, listener); },
          removeListener(channel, listener) { assert.equal(subscriptions.get(channel), listener); subscriptions.delete(channel); },
          send: deny,
        },
      };
    },
  });
  let assetBases = 0;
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
          assetBases++;
          return context.factory.createStringLiteral(pathToFileURL(sourcePath).href);
        }
        return ts.visitEachChild(node, visit, context);
      };
      return source => ts.visitNode(source, visit);
    }] },
  });
  assert.equal(assetBases, 3, "only asset import.meta.url bases are adapted for the CJS test loader");
  assert.deepEqual(output.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error), []);
  const slots = [], effects = [];
  let cursor = 0, firstRender = true;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (firstRender) slots[index] = initial;
      return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useEffect(effect) { if (firstRender) effects.push(effect); },
    useCallback: callback => callback,
    useLayoutEffect: deny, useMemo: deny, useRef: deny,
  };
  const modules = {
    react: hooks, "react/jsx-runtime": jsxRuntime, "motion/react": {},
    "./i18n": { copyFor: deny }, "./icons": { Icon: deny }, "./auth-confirmation": { runSingleFlight: deny },
  };
  const exports = {};
  // Full production renderer and preload. No extracted/reimplemented handlers,
  // renderer window, DOM, Electron process, browser or native resources.
  vm.runInNewContext(output.outputText, {
    exports, URL, Error, window: { codexWebLauncher: api },
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
  });
  const render = () => { cursor = 0; const element = exports.App(); firstRender = false; return element; };
  const expand = node => {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return expand(node.type(node.props));
    return { type: node.type, props: { ...node.props, children: expand(node.props.children) } };
  };
  const initial = expand(render());
  assert.equal(initial.props.className, "launch-loading");
  assert.equal(effects.length, 1);
  const cleanup = effects[0]();
  assert.equal(subscriptions.size, 4);
  for (let turn = 0; turn < 12; turn++) await Promise.resolve();
  const failed = expand(render());
  const texts = [], buttons = [];
  const visit = node => {
    if (typeof node === "string") texts.push(node);
    else if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === "object") {
      if (node.type === "button") buttons.push(node);
      visit(node.props.children);
    }
  };
  visit(failed);
  cleanup();
  t.diagnostic(JSON.stringify({ snapshotCalls: invocations.length, renderedClass: failed.props.className,
    errorTextPresent: texts.includes(original.message), buttons: buttons.length, remainingSubscriptions: subscriptions.size }));
  assert.deepEqual(invocations, [["launcher:snapshot"]], "no automatic retry or other IPC action");
  assert.equal(subscriptions.size, 0);
  assert.equal(buttons.length, 0, "no action controls without a trusted snapshot");
  assert.equal(failed.props.className, "fatal-message");
  assert.ok(texts.includes(original.message), "the received error must remain visible");
});

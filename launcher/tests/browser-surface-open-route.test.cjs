const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");
const appSource = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
const appAst = ts.createSourceFile("App.tsx", appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const functionNames = ["BrowserSurface", "PrimaryButton", "messageOf", "formatBrowserAddress", "browserTabTitleFromTitle", "browserTabTone"];
const functions = functionNames.map((name) => {
  const matches = appAst.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.equal(matches.length, 1, `one complete production function: ${name}`);
  return matches[0].getText(appAst);
}).join("\n\n");

function compile(source, fileName) {
  const result = ts.transpileModule(source, {
    fileName,
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    reportDiagnostics: true,
  });
  assert.deepEqual(result.diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error), []);
  return result.outputText;
}

const renderer = compile(functions + "\nexports.render = BrowserSurface; exports.PrimaryButton = PrimaryButton;", "surface.tsx");
const copyModule = { exports: {} };
vm.runInNewContext(compile(fs.readFileSync(path.join(root, "src/i18n.ts"), "utf8"), "i18n.ts"), { exports: copyModule.exports });
const copy = copyModule.exports.copyFor("zh-CN");
const preloadSource = fs.readFileSync(path.join(root, "electron/preload.cjs"), "utf8");

// Execute complete production functions and the actual preload, not a rewritten
// event handler. Hooks/IPC are stand-ins: this is not a DOM, Electron or live
// browser test and does not grant permission to open or recover a browser.
function fixture(browser, rejection) {
  const calls = [];
  const errors = [];
  let api;
  vm.runInNewContext(preloadSource, {
    require: (name) => {
      assert.equal(name, "electron");
      return {
        contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, "codexWebLauncher"); api = value; } },
        ipcRenderer: { invoke: async (...args) => { calls.push(args); if (rejection) throw rejection; } },
      };
    },
  });
  const output = {};
  const decorative = () => null;
  vm.runInNewContext(renderer, {
    exports: output, require, api, URL, Error,
    useState: (value) => [value, () => {}], useRef: (value) => ({ current: value }),
    Icon: decorative, IconButton: decorative, BrandMark: decorative, StateDot: decorative,
  });
  const tree = output.render({
    browser: { browserMode: "SYSTEM_CHROME", visible: true, status: "error", tabs: [], ...browser },
    browserSlotRef: () => {}, copy, setError: (error) => errors.push(error),
    snapshot: { buildIdentity: { sourceCommit: "source-fixture", buildId: "build-fixture" } },
  });
  const buttons = [];
  function visit(node) {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    if (node.type === output.PrimaryButton) { visit(output.PrimaryButton(node.props)); return; }
    if (node.type === "button") buttons.push(node);
    visit(node.props?.children);
  }
  visit(tree);
  const select = (className, label) => {
    const found = buttons.filter((b) => b.props.className === className && b.props.children === label);
    assert.equal(found.length, 1, `one ${className}: ${label}`);
    return found[0];
  };
  return {
    calls, errors,
    center: () => select("button-primary", copy.openModelBrowser),
    button: select,
    click: async (button) => {
      assert.notEqual(button.props.disabled, true);
      button.props.onClick();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

for (const visible of [true, false]) {
  test(`central system browser open invokes open exactly once, visible=${visible}`, async () => {
    const f = fixture({ visible });
    await f.click(f.center());
    assert.deepEqual(f.calls, [["launcher:browser-open-model"]]);
    assert.deepEqual(f.errors, []);
  });
}

test("toolbar open and central open use the same preload route; explicit focus remains separate", async () => {
  const central = fixture({});
  const toolbar = fixture({});
  const focus = fixture({});
  await central.click(central.center());
  await toolbar.click(toolbar.button("toolbar-text-button", copy.openModelBrowser));
  await focus.click(focus.button("toolbar-text-button", copy.focusModelBrowser));
  assert.deepEqual(central.calls, [["launcher:browser-open-model"]]);
  assert.deepEqual(toolbar.calls, central.calls);
  assert.deepEqual(focus.calls, [["launcher:browser-focus-model"]]);
});

test("failed central open reports the original error without focus fallback or retry", async () => {
  const f = fixture({}, new Error("original open failure"));
  await f.click(f.center());
  assert.deepEqual(f.calls, [["launcher:browser-open-model"]]);
  assert.deepEqual(f.errors, ["original open failure"]);
});

test("embedded hidden sign-in retains the existing manual-login route", async () => {
  const f = fixture({ browserMode: "ELECTRON_EMBEDDED", visible: false, manualAuthSafeMode: true, authState: "MANUAL_AUTH_REQUIRED" });
  await f.click(f.button("button-primary", copy.signIn));
  assert.deepEqual(f.calls, [["launcher:browser-login"]]);
});

test("embedded hidden authenticated browser retains show, and visible toolbar retains hide", async () => {
  const show = fixture({ browserMode: "ELECTRON_EMBEDDED", visible: false, authenticated: true });
  const hide = fixture({ browserMode: "ELECTRON_EMBEDDED", visible: true, authenticated: true });
  await show.click(show.button("button-primary", copy.openChatgpt));
  await hide.click(hide.button("toolbar-text-button", copy.hideBrowser));
  assert.deepEqual(show.calls, [["launcher:browser-show"]]);
  assert.deepEqual(hide.calls, [["launcher:browser-hide"]]);
});

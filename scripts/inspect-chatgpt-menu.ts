import { homedir } from "node:os";
import { join } from "node:path";
import { readLauncherBrowserHostDescriptor } from "../src/launcher-browser-host";

const descriptorPath = join(homedir(), ".codex-chatgpt-web", "runtime", "launcher-browser.json");
const endpointOverride = process.env.CODEX_CHATGPT_WEB_CDP_ENDPOINT?.trim();
const descriptor = endpointOverride
  ? { endpoint: endpointOverride }
  : readLauncherBrowserHostDescriptor(descriptorPath);
const targets = await fetch(`${descriptor.endpoint}/json`).then(response => response.json()) as Array<{
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}>;
const target = targets.find(candidate => (
  candidate.type === "page"
  && candidate.url?.startsWith("https://chatgpt.com/")
  && typeof candidate.webSocketDebuggerUrl === "string"
));
if (!target?.webSocketDebuggerUrl) throw new Error("The launcher CDP endpoint has no ChatGPT page target");

const inspectExpression = `(() => {
  const visible = (candidate) => {
    const style = getComputedStyle(candidate);
    const rect = candidate.getBoundingClientRect();
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && rect.width > 0
      && rect.height > 0;
  };
  const attributes = (candidate) => Object.fromEntries(
    Array.from(candidate.attributes)
      .filter(attribute => (
        attribute.name === 'class'
        || attribute.name === 'role'
        || attribute.name === 'tabindex'
        || attribute.name === 'popover'
        || attribute.name.startsWith('aria-')
        || attribute.name.startsWith('data-')
      ))
      .map(attribute => [attribute.name, attribute.value])
  );
  const describe = (candidate) => ({
    tag: candidate.tagName.toLowerCase(),
    attributes: attributes(candidate),
  });
  const effortControl = Array.from(document.querySelectorAll('button[aria-haspopup="menu"][data-tone="neutral"]'))
    .filter(visible)
    .at(-1);
  if (!effortControl) return { error: 'effort control not found' };
  const controlRect = effortControl.getBoundingClientRect();
  const region = {
    left: Math.max(0, controlRect.left - 280),
    right: Math.min(innerWidth, controlRect.right + 80),
    top: Math.max(0, controlRect.top - 520),
    bottom: Math.min(innerHeight, controlRect.bottom + 80),
  };
  const candidates = Array.from(document.querySelectorAll('*'))
    .filter((candidate) => {
      if (!visible(candidate)) return false;
      const rect = candidate.getBoundingClientRect();
      if (
        rect.right < region.left
        || rect.left > region.right
        || rect.bottom < region.top
        || rect.top > region.bottom
      ) return false;
      const text = (candidate.innerText || candidate.textContent || '').replace(/\\s+/g, ' ').trim();
      const attrs = attributes(candidate);
      return (
        (candidate.children.length === 0 && text.length > 0 && text.length <= 120)
        || candidate.tagName === 'BUTTON'
        || Object.keys(attrs).some(name => (
          name === 'role'
          || name === 'tabindex'
          || name === 'popover'
          || name === 'data-testid'
          || name === 'data-radix-collection-item'
          || name === 'aria-haspopup'
        ))
      );
    })
    .slice(0, 120)
    .map((candidate) => {
      const rect = candidate.getBoundingClientRect();
      const ancestors = [];
      let parent = candidate.parentElement;
      for (let depth = 0; parent && depth < 4; depth += 1, parent = parent.parentElement) {
        ancestors.push(describe(parent));
      }
      return {
        ...describe(candidate),
        text: (candidate.innerText || candidate.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        ancestors,
      };
    });
  return {
    viewport: { width: innerWidth, height: innerHeight },
    effortControl: {
      ...describe(effortControl),
      rect: {
        x: Math.round(controlRect.x),
        y: Math.round(controlRect.y),
        width: Math.round(controlRect.width),
        height: Math.round(controlRect.height),
      },
    },
    openPopoverCount: document.querySelectorAll(':popover-open').length,
    candidates,
  };
})()`;

const controlStateExpression = `(() => {
  const visible = (candidate) => {
    const style = getComputedStyle(candidate);
    const rect = candidate.getBoundingClientRect();
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && rect.width > 0
      && rect.height > 0;
  };
  const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
  const effortControl = Array.from(document.querySelectorAll('button[aria-haspopup="menu"][data-tone="neutral"]'))
    .filter(visible)
    .at(-1);
  if (!effortControl) return { control: null, menu: null };
  const controlRect = effortControl.getBoundingClientRect();
  const menuSelector = '[data-testid="composer-intelligence-picker-content"][role="group"]';
  const menu = Array.from(document.querySelectorAll(menuSelector)).filter(visible).at(-1);
  const items = menu
    ? Array.from(menu.querySelectorAll('[role="menuitemradio"]')).filter(visible)
    : [];
  const target = items[2];
  const targetRect = target?.getBoundingClientRect();
  return {
    control: {
      label: normalize(effortControl.innerText || effortControl.textContent),
      point: { x: controlRect.x + controlRect.width / 2, y: controlRect.y + controlRect.height / 2 },
    },
    menu: menu ? {
      itemCount: items.length,
      target: target && targetRect ? {
        label: normalize(target.innerText || target.textContent),
        point: { x: targetRect.x + targetRect.width / 2, y: targetRect.y + targetRect.height / 2 },
      } : null,
    } : null,
  };
})()`;

const modelStateExpression = `(() => {
  const visible = (candidate) => {
    const style = getComputedStyle(candidate);
    const rect = candidate.getBoundingClientRect();
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && rect.width > 0
      && rect.height > 0;
  };
  const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
  const control = Array.from(document.querySelectorAll('[data-testid="model-switcher-dropdown-button"]'))
    .filter(visible)
    .at(-1);
  if (!control) return { control: null, options: [] };
  const controlRect = control.getBoundingClientRect();
  const candidates = Array.from(document.querySelectorAll(
    '[role="menuitemradio"], [role="menuitem"], [role="option"], [data-radix-collection-item]'
  )).filter((candidate) => visible(candidate) && normalize(candidate.innerText || candidate.textContent));
  const options = candidates.map((candidate) => ({
    label: normalize(candidate.innerText || candidate.textContent),
    role: candidate.getAttribute('role'),
    checked: candidate.getAttribute('aria-checked'),
    selected: candidate.getAttribute('aria-selected'),
    disabled: candidate.getAttribute('aria-disabled'),
    testId: candidate.getAttribute('data-testid'),
  }));
  return {
    control: {
      label: normalize(control.innerText || control.textContent),
      ariaLabel: control.getAttribute('aria-label'),
      expanded: control.getAttribute('aria-expanded'),
      point: { x: controlRect.x + controlRect.width / 2, y: controlRect.y + controlRect.height / 2 },
    },
    options,
  };
})()`;

const effortOptionStateExpression = `(() => {
  const visible = (candidate) => {
    if (candidate.closest('[data-active="false"]') || candidate.getAttribute('aria-hidden') === 'true') return false;
    const style = getComputedStyle(candidate);
    const rect = candidate.getBoundingClientRect();
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && rect.width > 0
      && rect.height > 0;
  };
  const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
  const controls = Array.from(document.querySelectorAll('button[aria-haspopup="menu"][data-tone="neutral"]'))
    .filter(visible);
  const control = controls.at(-1);
  if (!control) return { control: null, options: [], surfaces: [] };
  const rect = control.getBoundingClientRect();
  const menuRoots = Array.from(document.querySelectorAll('[role="menu"]')).filter(visible);
  const options = menuRoots.flatMap((root) => Array.from(root.querySelectorAll(
    '[role="menuitemradio"], [role="menuitem"], [role="option"], [data-radix-collection-item]'
  ))).filter((candidate) => visible(candidate) && normalize(candidate.innerText || candidate.textContent))
    .map((candidate) => {
      const optionRect = candidate.getBoundingClientRect();
      return {
        tag: candidate.tagName.toLowerCase(),
        label: normalize(candidate.innerText || candidate.textContent),
        role: candidate.getAttribute('role'),
        checked: candidate.getAttribute('aria-checked'),
        selected: candidate.getAttribute('aria-selected'),
        hasPopup: candidate.getAttribute('aria-haspopup'),
        expanded: candidate.getAttribute('aria-expanded'),
        state: candidate.getAttribute('data-state'),
        value: candidate.getAttribute('data-value'),
        testId: candidate.getAttribute('data-testid'),
        html: candidate.outerHTML.slice(0, 1200),
        point: { x: optionRect.x + optionRect.width / 2, y: optionRect.y + optionRect.height / 2 },
      };
    });
  const surfaces = Array.from(document.querySelectorAll(
    '[data-testid="composer-intelligence-picker-content"], [role="menu"], [role="group"], [role="radiogroup"]'
  )).filter(visible).map((candidate) => ({
    text: normalize(candidate.innerText || candidate.textContent),
    role: candidate.getAttribute('role'),
    label: candidate.getAttribute('aria-label'),
    testId: candidate.getAttribute('data-testid'),
  })).filter((candidate) => candidate.text);
  return {
    control: {
      label: normalize(control.innerText || control.textContent),
      ariaLabel: control.getAttribute('aria-label'),
      expanded: control.getAttribute('aria-expanded'),
      point: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
    },
    options,
    surfaces,
  };
})()`;

const focusComposerExpression = `(() => {
  const visible = (candidate) => {
    const style = getComputedStyle(candidate);
    const rect = candidate.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  };
  const composer = Array.from(document.querySelectorAll('[contenteditable="true"][role="textbox"], .ProseMirror[role="textbox"]'))
    .filter(visible).at(-1);
  if (!composer) return null;
  composer.focus();
  return String(composer.innerText || composer.textContent || '');
})()`;

const readComposerExpression = `(() => {
  const composer = Array.from(document.querySelectorAll('[contenteditable="true"][role="textbox"], .ProseMirror[role="textbox"]')).at(-1);
  return composer ? String(composer.innerText || composer.textContent || '') : null;
})()`;

const focusModelEntryExpression = `(() => {
  const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
  const entry = Array.from(document.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]'))
    .find((candidate) => /^(?:模型|model)\\s/i.test(normalize(candidate.innerText || candidate.textContent)));
  if (!entry) return false;
  entry.focus();
  return document.activeElement === entry;
})()`;

type ControlState = {
  control: { label: string; point: { x: number; y: number } } | null;
  menu: {
    itemCount: number;
    target: { label: string; point: { x: number; y: number } } | null;
  } | null;
};

type ModelState = {
  control: { label: string; ariaLabel: string | null; expanded: string | null;
    point: { x: number; y: number } } | null;
  options: Array<{ label: string; role: string | null; checked: string | null; selected: string | null;
    disabled: string | null; testId: string | null }>;
};

type EffortOptionState = {
  control: { label: string; ariaLabel: string | null; expanded: string | null;
    point: { x: number; y: number } } | null;
  options: Array<{ tag: string; label: string; role: string | null; checked: string | null; selected: string | null;
    hasPopup: string | null; expanded: string | null; state: string | null; value: string | null;
    testId: string | null; html: string; point: { x: number; y: number } }>;
  surfaces: Array<{ text: string; role: string | null; label: string | null; testId: string | null }>;
};

const result = await new Promise<unknown>((resolveResult, rejectResult) => {
  const socket = new WebSocket(target.webSocketDebuggerUrl!);
  let nextId = 0;
  const pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  const timeout = setTimeout(() => {
    socket.close();
    rejectResult(new Error("CDP connection timed out"));
  }, 10_000);
  const send = (method: string, params: Record<string, unknown> = {}) => new Promise<unknown>((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async <T>(expression: string): Promise<T> => {
    const response = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }) as { exceptionDetails?: unknown; result?: { value?: T } };
    if (response.exceptionDetails) throw new Error("CDP Runtime.evaluate raised an exception");
    return response.result?.value as T;
  };
  const click = async (point: { x: number; y: number }) => {
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    });
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    });
  };
  const move = async (point: { x: number; y: number }) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  };
  const pressKey = async (key: string, code: string, windowsVirtualKeyCode: number) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  };
  const pressEscape = async () => pressKey("Escape", "Escape", 27);
  const waitFor = async <T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs: number): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    let value = await read();
    while (!accept(value) && Date.now() < deadline) {
      await Bun.sleep(50);
      value = await read();
    }
    return value;
  };
  socket.addEventListener("open", () => {
    void (async () => {
      if (process.argv.includes("--clear-composer")) {
        const before = await evaluate<string | null>(focusComposerExpression);
        if (before === null) throw new Error("ChatGPT composer not found");
        await send("Input.dispatchKeyEvent", {
          type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2,
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2,
        });
        await pressKey("Backspace", "Backspace", 8);
        await Bun.sleep(100);
        return { beforeChars: before.length, after: await evaluate<string | null>(readComposerExpression) };
      }
      if (process.argv.includes("--model-options")) {
        let state = await evaluate<EffortOptionState>(effortOptionStateExpression);
        if (!state.control) throw new Error("ChatGPT reasoning control not found");
        if (state.control.expanded === "true") await pressEscape();
        state = await evaluate<EffortOptionState>(effortOptionStateExpression);
        if (!state.control) throw new Error("ChatGPT reasoning control disappeared");
        await click(state.control.point);
        state = await waitFor(
          () => evaluate<EffortOptionState>(effortOptionStateExpression),
          candidate => candidate.options.some(option => /^(?:高级|advanced)$/i.test(option.label)),
          5_000,
        );
        const advancedEntry = state.options.find(option => /^(?:高级|advanced)$/i.test(option.label));
        if (!advancedEntry) throw new Error("ChatGPT advanced model controls were not exposed");
        await click(advancedEntry.point);
        state = await waitFor(
          () => evaluate<EffortOptionState>(effortOptionStateExpression),
          candidate => candidate.options.some(option => /^(?:模型|model)\s/i.test(option.label)),
          5_000,
        );
        const modelEntry = state.options.find(option => /^(?:模型|model)\s/i.test(option.label));
        if (!modelEntry) throw new Error("ChatGPT model submenu entry not found");
        await move(modelEntry.point);
        await Bun.sleep(200);
        if (!await evaluate<boolean>(focusModelEntryExpression)) await click(modelEntry.point);
        await pressKey("ArrowRight", "ArrowRight", 39);
        const firstLabels = new Set(state.options.map(option => option.label));
        state = await waitFor(
          () => evaluate<EffortOptionState>(effortOptionStateExpression),
          candidate => candidate.options.some(option => !firstLabels.has(option.label)),
          5_000,
        );
        const result = { modelEntry: modelEntry.label, options: state.options, surfaces: state.surfaces };
        await pressEscape();
        await pressEscape();
        return result;
      }
      if (process.argv.includes("--effort-options")) {
        let state = await evaluate<EffortOptionState>(effortOptionStateExpression);
        if (!state.control) throw new Error("ChatGPT reasoning control not found");
        if (state.control.expanded === "true") await pressEscape();
        state = await evaluate<EffortOptionState>(effortOptionStateExpression);
        if (!state.control) throw new Error("ChatGPT reasoning control disappeared");
        await click(state.control.point);
        state = await waitFor(
          () => evaluate<EffortOptionState>(effortOptionStateExpression),
          candidate => candidate.control?.expanded === "true" && candidate.options.length > 0,
          5_000,
        );
        const result = { control: state.control, options: state.options, surfaces: state.surfaces };
        await pressEscape();
        await waitFor(
          () => evaluate<EffortOptionState>(effortOptionStateExpression),
          candidate => candidate.control?.expanded !== "true",
          2_000,
        );
        return result;
      }
      if (process.argv.includes("--models")) {
        let state = await evaluate<ModelState>(modelStateExpression);
        if (!state.control) throw new Error("ChatGPT model switcher control not found");
        if (state.control.expanded === "true") {
          await pressEscape();
          state = await waitFor(
            () => evaluate<ModelState>(modelStateExpression),
            candidate => candidate.control?.expanded !== "true",
            2_000,
          );
        }
        if (!state.control) throw new Error("ChatGPT model switcher control disappeared");
        await click(state.control.point);
        state = await waitFor(
          () => evaluate<ModelState>(modelStateExpression),
          candidate => candidate.control?.expanded === "true" && candidate.options.length > 0,
          5_000,
        );
        const result = {
          control: state.control,
          options: state.options,
          uniqueLabels: [...new Set(state.options.map(option => option.label))],
        };
        await pressEscape();
        await waitFor(
          () => evaluate<ModelState>(modelStateExpression),
          candidate => candidate.control?.expanded !== "true",
          2_000,
        );
        return result;
      }
      if (!process.argv.includes("--exercise")) return await evaluate(inspectExpression);

      let state = await evaluate<ControlState>(controlStateExpression);
      if (!state.control) throw new Error("ChatGPT effort control not found");
      if (state.menu) {
        await click(state.control.point);
        state = await waitFor(
          () => evaluate<ControlState>(controlStateExpression),
          candidate => candidate.menu === null,
          5_000,
        );
        if (state.menu) throw new Error("CDP click did not close the effort menu");
      }

      const openedAt = Date.now();
      if (!state.control) throw new Error("ChatGPT effort control disappeared");
      await click(state.control.point);
      state = await waitFor(
        () => evaluate<ControlState>(controlStateExpression),
        candidate => (candidate.menu?.itemCount ?? 0) >= 5 && candidate.menu?.target !== null,
        5_000,
      );
      if (!state.menu?.target) {
        return { ok: false, stage: "open", itemCount: state.menu?.itemCount ?? 0 };
      }

      const targetLabel = state.menu.target.label;
      const itemCount = state.menu.itemCount;
      await click(state.menu.target.point);
      state = await waitFor(
        () => evaluate<ControlState>(controlStateExpression),
        candidate => candidate.control?.label === targetLabel,
        5_000,
      );
      return {
        ok: state.control?.label === targetLabel,
        stage: state.control?.label === targetLabel ? "confirmed" : "confirm",
        itemCount,
        openLatencyMs: Date.now() - openedAt,
        targetIndex: 2,
        targetLabel,
        confirmedLabel: state.control?.label ?? null,
      };
    })().then(resolveResult, rejectResult).finally(() => {
      clearTimeout(timeout);
      socket.close();
    });
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      error?: { message?: string };
      result?: unknown;
    };
    if (!message.id) return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error?.message) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  socket.addEventListener("error", () => {
    clearTimeout(timeout);
    rejectResult(new Error("Could not connect to the ChatGPT page CDP target"));
  });
});

console.log(JSON.stringify(result, null, 2));

import type { Locator, Page } from "playwright-core";

export const CHATGPT_TEMPORARY_CHAT_URL = "https://chatgpt.com/?temporary-chat=true";
// Callers must scope these exact send identities to the active composer form,
// filter hidden nodes, and preserve Locator strictness on ambiguous matches.
export const CHATGPT_SEND_BUTTON_SELECTOR = [
  '[data-testid="send-button"]',
  'button[aria-label="发送"]',
  'button[aria-label="Send prompt"]',
].join(", ");
export const CHATGPT_COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  "#prompt-textarea",
  '[contenteditable="true"][data-lexical-editor="true"]',
  // v6.1.1 upstream: the modern editor must belong to the ChatGPT composer form.
  'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]',
].join(", ");
export const CHATGPT_EFFORT_CONTROL_SELECTOR = [
  'button[data-testid="model-switcher-dropdown-button"][aria-haspopup="menu"]',
  'button[data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"][aria-haspopup="menu"]',
  'button[aria-haspopup="menu"][data-tone="neutral"]',
  'button[aria-haspopup="menu"][aria-label*="reasoning" i]',
  'button[aria-haspopup="menu"][aria-label*="thinking" i]',
  'button[aria-haspopup="menu"][aria-label*="思考强度"]',
  'button[aria-haspopup="menu"][aria-label*="推理强度"]',
  '[role="button"][aria-haspopup="menu"][aria-label*="reasoning" i]',
  '[role="button"][aria-haspopup="menu"][aria-label*="thinking" i]',
  '[role="button"][aria-haspopup="menu"][aria-label*="思考强度"]',
  '[role="button"][aria-haspopup="menu"][aria-label*="推理强度"]',
].join(", ");
/**
 * Free-account ChatGPT surfaces can expose the primary reasoning route as a binary composer pill
 * instead of the intelligence-picker menu. The selector is intentionally structural; callers must
 * additionally require the exact localized reasoning label and a boolean `aria-pressed` state.
 */
export const CHATGPT_BINARY_THINKING_TOGGLE_SELECTOR = [
  'button[data-tone="neutral"][aria-pressed]',
  '[role="button"][data-tone="neutral"][aria-pressed]',
].join(", ");
export const CHATGPT_REASONING_CONTROL_SELECTOR = [
  CHATGPT_EFFORT_CONTROL_SELECTOR,
  CHATGPT_BINARY_THINKING_TOGGLE_SELECTOR,
].join(", ");
export const CHATGPT_EFFORT_MENU_SELECTOR = [
  '[data-testid="composer-intelligence-picker-content"]:has([role="menuitemradio"])',
  '[data-testid="composer-intelligence-picker-content"]:has([role="radio"])',
  '[role="menu"]:has([role="menuitemradio"])',
  '[role="radiogroup"]:has([role="radio"])',
  '[role="group"]:has([role="menuitemradio"])',
  '[role="group"]:has([role="radio"])',
].join(", ");
export const CHATGPT_EFFORT_ITEM_SELECTOR = '[role="menuitemradio"], [role="radio"]';
export const CHATGPT_EFFORT_SLIDER_SELECTOR = [
  '[data-testid="composer-intelligence-picker-content"] [data-model-reasoning-effort-slider] [role="slider"]',
  '[role="menu"] [data-model-reasoning-effort-slider] [role="slider"]',
  '[role="group"] [data-model-reasoning-effort-slider] [role="slider"]',
].join(", ");
export const CHATGPT_EFFORT_SLIDER_MAX_OPTIONS = 5;
export type ChatGptEffortSliderState = { min: number; max: number; value: number };
export type ChatGptEffortSliderKey = "ArrowLeft" | "ArrowRight";
export interface ChatGptEffortSliderSelection {
  changed: boolean;
  state: ChatGptEffortSliderState;
  observedValues: number[];
}

const CHATGPT_BINARY_THINKING_LABELS = new Set(["think", "thinking", "思考"]);

/**
 * Identify the bounded single-model reasoning toggle seen on the current ChatGPT composer. A bare
 * text match is never enough: it must be a real boolean toggle and must not claim to open a menu.
 */
export function isChatGptBinaryThinkingToggle(options: {
  signals: readonly (string | null | undefined)[];
  ariaPressed: string | null | undefined;
  ariaHasPopup: string | null | undefined;
}): boolean {
  if (options.ariaPressed !== "true" && options.ariaPressed !== "false") return false;
  if (options.ariaHasPopup !== null && options.ariaHasPopup !== undefined && options.ariaHasPopup !== "false") {
    return false;
  }
  return options.signals.some(signal => {
    if (typeof signal !== "string") return false;
    return CHATGPT_BINARY_THINKING_LABELS.has(signal.normalize("NFKC").trim().toLocaleLowerCase("en-US"));
  });
}

export function parseChatGptEffortSliderState(
  rawMin: string | null,
  rawMax: string | null,
  rawValue: string | null,
): ChatGptEffortSliderState | null {
  const parseIntegerAttribute = (raw: string | null): number | null => {
    if (raw === null || !/^-?\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : null;
  };
  const min = parseIntegerAttribute(rawMin);
  const max = parseIntegerAttribute(rawMax);
  const value = parseIntegerAttribute(rawValue);
  if (min === null || max === null || value === null) return null;
  const optionCount = max - min + 1;
  if (!Number.isSafeInteger(optionCount) || optionCount < 1 || optionCount > CHATGPT_EFFORT_SLIDER_MAX_OPTIONS) {
    return null;
  }
  if (value < min || value > max) return null;
  return { min, max, value };
}

/** Serialized into the page: keep this reader self-contained and effort-only.
 * Adapted from the launcher's locally verified findOrdinalEffortControl. A bare
 * model version in the ordinal status is never evidence of backend model identity.
 */
function findChatGptOrdinalEffortControl(trigger: Element, selectors: {
  composer: string; control: string; slider: string;
}): { control: HTMLElement; state: ChatGptEffortSliderState } | null {
  const normalize = (value: string | null) => (value ?? "").replace(/\s+/g, " ").trim();
  const visible = (element: Element) => {
    const style = getComputedStyle(element), rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };
  // A marked slider, even one with malformed values, must not fall back to ordinal.
  if (Array.from(document.querySelectorAll(selectors.slider)).some(visible)) return null;
  const form = trigger.closest("form");
  if (!form || Array.from(form.querySelectorAll(selectors.composer)).filter(visible).length !== 1) return null;
  const triggers = Array.from(form.querySelectorAll(selectors.control)).filter(visible).filter(element => {
    const text = normalize((element as HTMLElement).innerText || element.textContent);
    const label = normalize(element.getAttribute("aria-label"));
    return /reasoning (?:effort|level)|thinking (?:effort|level)|思考强度|推理强度/i.test(text + " " + label)
      || /^(?:instant|fast|medium|high|extra high|xhigh|pro|极速|快速|中|高|超高|极高|专业)$/i.test(text);
  });
  if (triggers.length !== 1 || triggers[0] !== trigger || trigger.getAttribute("aria-expanded") !== "true") return null;
  const menuId = trigger.getAttribute("aria-controls");
  const menus = menuId ? Array.from(document.querySelectorAll("[id]")).filter(e => e.getAttribute("id") === menuId) : [];
  if (menus.length !== 1) return null;
  const menu = menus[0]!;
  if (menu.getAttribute("role") !== "menu" || !visible(menu)) return null;
  if (!/使用左右方向键调整强度/.test(normalize((menu as HTMLElement).innerText || menu.textContent))) return null;
  const controls = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).filter(visible)
    .filter(element => normalize(element.getAttribute("aria-label") || element.innerText || element.textContent) === "强度"
      && element.getAttribute("aria-disabled") !== "true");
  const statuses = Array.from(menu.querySelectorAll<HTMLElement>('[role="status"]')).filter(visible);
  if (controls.length !== 1 || statuses.length !== 1) return null;
  const match = normalize(statuses[0]!.innerText || statuses[0]!.textContent)
    .match(/^(.+?)[，,]\s*第\s*(\d+)\s*项[，,]\s*共\s*(\d+)\s*项[。.]?$/);
  if (!match) return null;
  const ordinal = Number(match[2]), count = Number(match[3]);
  const label = match[1]!.match(/(?:^|\s)(extra high|instant|fast|medium|high|xhigh|pro|极速|快速|中|超高|极高|高|专业)$/i)?.[1]?.toLowerCase();
  const labels = [["instant", "fast", "极速", "快速"], ["medium", "中"], ["high", "高"],
    ["extra high", "xhigh", "超高", "极高"], ["pro", "专业"]];
  if (!Number.isSafeInteger(ordinal) || !Number.isSafeInteger(count) || count < 1 || count > 5
    || ordinal < 1 || ordinal > count || !label || !labels[ordinal - 1]!.includes(label)) return null;
  return { control: controls[0]!, state: { min: 0, max: count - 1, value: ordinal - 1 } };
}

const ordinalEffortHandle = (trigger: Locator) => trigger.evaluateHandle(findChatGptOrdinalEffortControl, {
  composer: CHATGPT_COMPOSER_SELECTOR, control: CHATGPT_EFFORT_CONTROL_SELECTOR, slider: CHATGPT_EFFORT_SLIDER_SELECTOR,
});

export async function readChatGptOrdinalEffortState(trigger: Locator): Promise<ChatGptEffortSliderState | null> {
  const handle = await ordinalEffortHandle(trigger);
  try { return await handle.evaluate(result => result?.state ?? null); }
  finally { await handle.dispose(); }
}

export async function selectChatGptOrdinalEffortIndex(trigger: Locator, targetIndex: number): Promise<ChatGptEffortSliderSelection> {
  return await selectChatGptEffortSliderIndex({
    targetIndex,
    readState: () => readChatGptOrdinalEffortState(trigger),
    press: async key => {
      const handle = await ordinalEffortHandle(trigger);
      try {
        if (!await handle.evaluate(result => Boolean(result))) throw new Error("ChatGPT ordinal effort control lost its owned state");
        const property = await handle.getProperty("control");
        try {
          const control = property.asElement();
          if (!control) throw new Error("ChatGPT ordinal effort control is unavailable");
          await control.focus();
          if (!await control.evaluate(element => element.isConnected && document.activeElement === element)) {
            throw new Error("ChatGPT ordinal effort control could not retain focus");
          }
          // Revalidate ownership after focus; do not send a key into a replaced menu.
          const fresh = await ordinalEffortHandle(trigger);
          try {
            if (!await fresh.evaluate((result, previous) => result?.control === previous, control)) {
              throw new Error("ChatGPT ordinal effort control changed before input");
            }
          } finally { await fresh.dispose(); }
          await control.press(key, { timeout: 1_000 });
        } finally { await property.dispose(); }
      } finally { await handle.dispose(); }
    },
  });
}

export async function selectChatGptEffortSliderIndex(options: {
  targetIndex: number;
  readState: () => Promise<ChatGptEffortSliderState | null>;
  press: (key: ChatGptEffortSliderKey) => Promise<void>;
  settle?: () => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
  maxKeyPresses?: number;
}): Promise<ChatGptEffortSliderSelection> {
  const timeoutMs = options.timeoutMs ?? 12_000;
  const pollMs = options.pollMs ?? 100;
  const maxKeyPresses = options.maxKeyPresses ?? 8;
  const deadline = Date.now() + timeoutMs;
  const observedValues: number[] = [];

  const readReadyState = async (): Promise<ChatGptEffortSliderState | null> => {
    do {
      const state = await options.readState();
      if (state) return state;
      await options.settle?.();
      await new Promise(resolveSleep => setTimeout(resolveSleep, pollMs));
    } while (Date.now() < deadline);
    return null;
  };

  const initialState = await readReadyState();
  if (!initialState) throw new Error("ChatGPT effort slider did not expose a stable accessible state");
  let state: ChatGptEffortSliderState = initialState;
  const target = state.min + options.targetIndex;
  if (!Number.isSafeInteger(options.targetIndex) || options.targetIndex < 0 || target > state.max) {
    throw new Error(
      `ChatGPT effort slider cannot represent requested index ${options.targetIndex}`
      + ` (min=${state.min}; max=${state.max}; value=${state.value})`,
    );
  }
  observedValues.push(state.value);
  if (state.value === target) return { changed: false, state, observedValues };

  let keyPresses = 0;
  while (Date.now() < deadline && keyPresses < maxKeyPresses) {
    const before: ChatGptEffortSliderState = state;
    const key: ChatGptEffortSliderKey = before.value < target ? "ArrowRight" : "ArrowLeft";
    await options.press(key);
    keyPresses += 1;

    const changeDeadline = Math.min(deadline, Date.now() + 2_000);
    let observed: ChatGptEffortSliderState = before;
    do {
      const candidate = await options.readState();
      if (candidate && candidate.min === before.min && candidate.max === before.max) {
        observed = candidate;
        if (candidate.value !== before.value) break;
      }
      await options.settle?.();
      await new Promise(resolveSleep => setTimeout(resolveSleep, pollMs));
    } while (Date.now() < changeDeadline);

    state = observed;
    observedValues.push(state.value);
    if (state.value === target) return { changed: true, state, observedValues };
    await options.settle?.();
  }

  throw new Error(
    `ChatGPT effort slider did not converge to requested index ${options.targetIndex}`
    + ` (target=${target}; observed=${observedValues.join(" -> ")}; keyPresses=${keyPresses})`,
  );
}
export const CHATGPT_STOP_BUTTON_SELECTOR = [
  '[data-testid="stop-button"]',
  // Observed modern localized generation control; do not match message-body buttons.
  'form[data-chatgpt-composer] button[aria-label="停止"]',
].join(", ");
export const CHATGPT_COMPLETION_ACTION_SELECTOR = 'button[data-testid="copy-turn-action-button"]';
export const CHATGPT_ASSISTANT_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="assistant"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="assistant"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"])',
  // Modern turns group both speakers and keep the response footer outside its message unit.
  // Snapshot readers must exclude the user branch; never read the whole keyed turn as text.
  // Public intermediate Markdown can precede final message units. Locating it
  // is not final-answer admission; readers keep their stricter message boundary.
  'main [data-chatgpt-conversation-selection-target] [data-turn-key]:not([data-testid^="conversation-turn-"]):not([data-testid^="conversation-turn-"] *):not(:has([data-testid^="conversation-turn-"])):not(:has([data-turn-key])):has([data-markdown-text-style]:not([data-user-message-bubble] *))',
].join(", ");
export const CHATGPT_USER_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="user"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="user"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="user"])',
  // New Chat UI groups both speakers in one keyed turn. Count only its user
  // bubble inside a message unit; legacy-marked turns must not count twice.
  'main [data-chatgpt-conversation-selection-target] [data-turn-key]:not([data-testid^="conversation-turn-"]):not([data-testid^="conversation-turn-"] *):not(:has([data-testid^="conversation-turn-"])) [data-chatgpt-search-message-ids] [data-user-message-bubble]',
].join(", ");
export const CHATGPT_ACCOUNT_ENTRY_SELECTOR = [
  '[data-testid="login-button"]',
  '[data-testid="signup-button"]',
  'a[href^="/auth/login"]',
  'a[href^="/auth/signup"]',
  'a:text-is("Log in")',
  'button:text-is("Log in")',
  'a:text-is("Sign up")',
  'button:text-is("Sign up")',
  'a:text-is("登录")',
  'button:text-is("登录")',
  'a:text-is("免费注册")',
  'button:text-is("免费注册")',
].join(", ");

async function anyVisible(locator: Locator): Promise<boolean> {
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) return true;
  }
  return false;
}

export async function assertNoVisibleChatGptAccountEntry(page: Page): Promise<void> {
  // Anonymous Temporary Chat renders the same editable composer as an authenticated session. The
  // explicit account-entry controls are authoritative negative evidence and must win before the
  // composer check, otherwise a logged-out page is misreported as a delayed effort selector.
  const accountEntry = page.locator(CHATGPT_ACCOUNT_ENTRY_SELECTOR);
  if (await anyVisible(accountEntry)) {
    throw new Error("ChatGPT authentication is required: the Temporary Chat page is signed out");
  }
}

export async function assertAuthenticatedChatGptPage(page: Page): Promise<void> {
  await assertNoVisibleChatGptAccountEntry(page);
  const composer = page.locator(
    CHATGPT_COMPOSER_SELECTOR,
  );
  if (!await anyVisible(composer)) {
    throw new Error("ChatGPT authentication could not be verified: no visible composer is present");
  }
}

export async function assertTemporaryChatPage(page: Page): Promise<void> {
  const url = new URL(page.url());
  const expected = new URL(CHATGPT_TEMPORARY_CHAT_URL);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.searchParams.get("temporary-chat") !== "true") {
    throw new Error(`ChatGPT left the isolated Temporary Chat surface (${page.url()})`);
  }
}

export async function detectChatGptProCapability(page: Page): Promise<boolean> {
  const composer = page.locator(CHATGPT_COMPOSER_SELECTOR).last();
  const composerForm = composer.locator("xpath=ancestor::form[1]");
  const menuControls = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
  const binaryControls = composerForm.locator(CHATGPT_BINARY_THINKING_TOGGLE_SELECTOR).filter({ visible: true });
  await Promise.race([
    menuControls.first().waitFor({ state: "visible", timeout: 30_000 }).then(() => "menu" as const),
    binaryControls.first().waitFor({ state: "visible", timeout: 30_000 }).then(() => "binary" as const),
  ]);
  if (await menuControls.count() === 0) {
    const matches: Locator[] = [];
    for (let index = 0; index < await binaryControls.count(); index += 1) {
      const candidate = binaryControls.nth(index);
      if (isChatGptBinaryThinkingToggle({
        signals: [
          await candidate.innerText().catch(() => null),
          await candidate.getAttribute("aria-label").catch(() => null),
          await candidate.getAttribute("data-testid").catch(() => null),
        ],
        ariaPressed: await candidate.getAttribute("aria-pressed").catch(() => null),
        ariaHasPopup: await candidate.getAttribute("aria-haspopup").catch(() => null),
      })) matches.push(candidate);
    }
    if (matches.length === 1) return false;
    throw new Error(`ChatGPT binary reasoning capability is ambiguous (matches=${matches.length})`);
  }
  if (await menuControls.count() !== 1) {
    throw new Error(`ChatGPT reasoning capability menu is ambiguous (matches=${await menuControls.count()})`);
  }
  const effortButton = menuControls.first();
  const menu = page.locator(CHATGPT_EFFORT_MENU_SELECTOR).last();
  const menuVisible = await menu.isVisible().catch(() => false);
  const menuExpanded = await effortButton.getAttribute("aria-expanded").catch(() => null);
  if (!menuVisible && menuExpanded !== "true") await effortButton.click();
  try {
    const efforts = menu.locator(CHATGPT_EFFORT_ITEM_SELECTOR);
    const slider = page.locator(CHATGPT_EFFORT_SLIDER_SELECTOR).filter({ visible: true }).last();
    const deadline = Date.now() + 70_000;
    do {
      if (await slider.isVisible()) {
        const state = parseChatGptEffortSliderState(
          await slider.getAttribute("aria-valuemin"), await slider.getAttribute("aria-valuemax"),
          await slider.getAttribute("aria-valuenow"),
        );
        return state !== null && state.max - state.min + 1 >= 5;
      }
      const ordinal = await readChatGptOrdinalEffortState(effortButton);
      if (ordinal) return ordinal.max - ordinal.min + 1 >= 5;
      if (await efforts.first().isVisible()) return await efforts.count() >= 5;
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
    } while (Date.now() < deadline);
    throw new Error("ChatGPT reasoning capability did not expose a supported bounded effort surface");
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
  }
}

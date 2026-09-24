import type { Locator, Page } from "playwright-core";

export const CHATGPT_TEMPORARY_CHAT_URL = "https://chatgpt.com/?temporary-chat=true";
export const CHATGPT_COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  "#prompt-textarea",
  '[contenteditable="true"][data-lexical-editor="true"]',
].join(", ");
export const CHATGPT_EFFORT_CONTROL_SELECTOR = [
  'button[aria-haspopup="menu"][data-tone="neutral"]',
  'button[aria-haspopup="menu"][aria-label*="reasoning" i]',
  'button[aria-haspopup="menu"][aria-label*="thinking" i]',
  '[role="button"][aria-haspopup="menu"][aria-label*="reasoning" i]',
  '[role="button"][aria-haspopup="menu"][aria-label*="thinking" i]',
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
export const CHATGPT_STOP_BUTTON_SELECTOR = '[data-testid="stop-button"]';
export const CHATGPT_COMPLETION_ACTION_SELECTOR = 'button[data-testid="copy-turn-action-button"]';
export const CHATGPT_ASSISTANT_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="assistant"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="assistant"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"])',
].join(", ");
export const CHATGPT_USER_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="user"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="user"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="user"])',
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
    const visibleControl = await Promise.race([
      efforts.first().waitFor({ state: "visible", timeout: 70_000 }).then(() => "menu" as const),
      slider.waitFor({ state: "visible", timeout: 70_000 }).then(() => "slider" as const),
    ]);
    if (visibleControl === "menu") return await efforts.count() >= 5;
    const sliderState = parseChatGptEffortSliderState(
      await slider.getAttribute("aria-valuemin"),
      await slider.getAttribute("aria-valuemax"),
      await slider.getAttribute("aria-valuenow"),
    );
    return sliderState !== null && sliderState.max - sliderState.min + 1 >= 5;
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
  }
}

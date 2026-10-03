export const CHATGPT_WEB_MODEL_PREFIX = "chatgpt-web/";
/**
 * Codex 0.146.1 selects its direct custom-freeform apply_patch surface by native model family,
 * not from copied catalog metadata alone. Keep the product-facing route stable while giving the
 * nested Codex process a bounded compatibility alias in the verified gpt-5.5 family.
 */
export const CHATGPT_WEB_CODEX_MODEL_PREFIX = "gpt-5.5-chatgpt-web-";
export const CHATGPT_WEB_BACKEND_MODEL = "gpt-5.6-sol";
export const CHATGPT_WEB_FALLBACK_BACKEND_MODEL = "gpt-5.5";

export type ChatGptWebCodexEffort = "low" | "medium" | "high" | "xhigh" | "ultra";
export type ChatGptWebAdapterEffort = "low" | "medium" | "high" | "xhigh" | "max";

export const CHATGPT_WEB_INSTANT_MEDIUM_CONTEXT_WINDOW = 150_000;
/**
 * A real Medium Mission on 2026-08-25 produced valid tool decisions through an estimated 83,815
 * input tokens, then incorrectly denied the still-active Codex tools at 96,439 tokens. Keep the
 * advertised hard window intact for lossless transport, but ask native Codex compaction to run
 * before that observed semantic-degradation interval.
 */
export const CHATGPT_WEB_INSTANT_MEDIUM_AUTO_COMPACT_TOKEN_LIMIT = 85_000;
export const CHATGPT_WEB_HIGH_CONTEXT_WINDOW = 185_000;
export const CHATGPT_WEB_EXTRA_HIGH_CONTEXT_WINDOW = 256_000;
export const CHATGPT_WEB_PRO_CONTEXT_WINDOW = 272_000;

export interface ChatGptWebContextLimits {
  contextWindow: number;
  autoCompactTokenLimit: number;
}

/** Resolve the product limit for the selected visible ChatGPT mode. */
export function resolveChatGptWebContextLimits(
  effort: ChatGptWebAdapterEffort,
): ChatGptWebContextLimits {
  const contextWindow = effort === "max"
    ? CHATGPT_WEB_PRO_CONTEXT_WINDOW
    : effort === "xhigh"
      ? CHATGPT_WEB_EXTRA_HIGH_CONTEXT_WINDOW
      : effort === "high"
        ? CHATGPT_WEB_HIGH_CONTEXT_WINDOW
        : CHATGPT_WEB_INSTANT_MEDIUM_CONTEXT_WINDOW;
  return {
    contextWindow,
    // Instant/Medium have an empirically lower reliable agent-loop boundary than the hard input
    // window. Other modes retain ten percent for the native compact checkpoint response.
    autoCompactTokenLimit: effort === "low" || effort === "medium"
      ? CHATGPT_WEB_INSTANT_MEDIUM_AUTO_COMPACT_TOKEN_LIMIT
      : Math.floor(contextWindow * 0.9),
  };
}

export interface ChatGptWebModelRoute {
  slug: string;
  /** Actual semantic model selected in ChatGPT Web. Effort variants share one capacity pool. */
  backendModelId: string;
  displayName: string;
  description: string;
  codexEffort: ChatGptWebCodexEffort;
  adapterEffort: ChatGptWebAdapterEffort;
  requiresPro: boolean;
}

/**
 * The selected Codex model is the authoritative ChatGPT browser mode. Codex's signed desktop UI
 * always renders an Effort row, so every routed model advertises exactly one immutable protocol
 * effort. The five advertised routes include GPT-5.5 as the only distinct fallback capacity pool;
 * the former Pro route remains readable only for existing conversations.
 */
export const CHATGPT_WEB_MODEL_ROUTES: readonly ChatGptWebModelRoute[] = [
  {
    slug: "chatgpt-web/light",
    backendModelId: CHATGPT_WEB_BACKEND_MODEL,
    displayName: "ChatGPT Web — Instant",
    description: "ChatGPT Web Instant through the native Codex harness.",
    codexEffort: "low",
    adapterEffort: "low",
    requiresPro: false,
  },
  {
    slug: "chatgpt-web/medium",
    backendModelId: CHATGPT_WEB_BACKEND_MODEL,
    displayName: "ChatGPT Web — Medium",
    description: "ChatGPT Web Medium through the native Codex harness.",
    codexEffort: "medium",
    adapterEffort: "medium",
    requiresPro: false,
  },
  {
    slug: "chatgpt-web/high",
    backendModelId: CHATGPT_WEB_BACKEND_MODEL,
    displayName: "ChatGPT Web — High",
    description: "ChatGPT Web High through the native Codex harness.",
    codexEffort: "high",
    adapterEffort: "high",
    requiresPro: false,
  },
  {
    slug: "chatgpt-web/gpt-5.5",
    backendModelId: CHATGPT_WEB_FALLBACK_BACKEND_MODEL,
    displayName: "ChatGPT Web — GPT-5.5",
    description: "GPT-5.5 through the native Codex harness; a distinct Browser ChatGPT capacity pool.",
    codexEffort: "medium",
    adapterEffort: "medium",
    requiresPro: false,
  },
  {
    slug: "chatgpt-web/extra-high",
    backendModelId: CHATGPT_WEB_BACKEND_MODEL,
    displayName: "ChatGPT Web — Extra High",
    description: "Account-gated ChatGPT Web Extra High through the native Codex harness.",
    codexEffort: "xhigh",
    adapterEffort: "xhigh",
    requiresPro: true,
  },
];

/** Keep the former Pro slug readable for existing conversations without advertising a sixth Codex
 * spawn override. It cannot use local computer tools and is not a reliability fallback. */
const LEGACY_CHATGPT_WEB_MODEL_ROUTES: readonly ChatGptWebModelRoute[] = [{
  slug: "chatgpt-web/pro",
  backendModelId: CHATGPT_WEB_BACKEND_MODEL,
  displayName: "ChatGPT Web — Pro",
  description: "Legacy account-gated ChatGPT Pro route without local computer tools.",
  codexEffort: "ultra",
  adapterEffort: "max",
  requiresPro: true,
}];

const routesBySlug = new Map(
  [...CHATGPT_WEB_MODEL_ROUTES, ...LEGACY_CHATGPT_WEB_MODEL_ROUTES].map(route => [route.slug, route]),
);

const codexAliasesByRoute = new Map<string, string>();
const routesByCodexAlias = new Map<string, ChatGptWebModelRoute>();
for (const route of [...CHATGPT_WEB_MODEL_ROUTES, ...LEGACY_CHATGPT_WEB_MODEL_ROUTES]) {
  const suffix = route.slug.slice(CHATGPT_WEB_MODEL_PREFIX.length).replaceAll(".", "-");
  const alias = `${CHATGPT_WEB_CODEX_MODEL_PREFIX}${suffix}`;
  codexAliasesByRoute.set(route.slug, alias);
  routesByCodexAlias.set(alias, route);
}

export function codexModelIdForChatGptWebRoute(modelId: string): string {
  const alias = codexAliasesByRoute.get(modelId);
  if (!alias) throw new Error(`ChatGPT web model is not enabled: ${modelId}`);
  return alias;
}

export function isChatGptWebCodexModelAlias(modelId: string): boolean {
  return routesByCodexAlias.has(modelId);
}

export function codexEffortForChatGptWebModel(modelId: string): ChatGptWebCodexEffort {
  const route = routesBySlug.get(modelId) ?? routesByCodexAlias.get(modelId);
  if (!route) throw new Error(`ChatGPT web model is not enabled: ${modelId}`);
  return route.codexEffort;
}

export function isChatGptWebModelSlug(modelId: string): boolean {
  return modelId.startsWith(CHATGPT_WEB_MODEL_PREFIX) || isChatGptWebCodexModelAlias(modelId);
}

export function backendModelIdForChatGptWebRoute(modelId: string): string {
  const route = routesBySlug.get(modelId) ?? routesByCodexAlias.get(modelId);
  if (!route) throw new Error(`ChatGPT web model is not enabled: ${modelId}`);
  return route.backendModelId;
}

export function availableChatGptWebModelRoutes(proAvailable: boolean): readonly ChatGptWebModelRoute[] {
  return proAvailable
    ? CHATGPT_WEB_MODEL_ROUTES
    : CHATGPT_WEB_MODEL_ROUTES.filter(route => !route.requiresPro);
}

export function requireChatGptWebModelRoute(modelId: string, proAvailable: boolean): ChatGptWebModelRoute {
  const route = routesBySlug.get(modelId) ?? routesByCodexAlias.get(modelId);
  if (!route) throw new Error(`ChatGPT web model is not enabled: ${modelId}`);
  if (route.requiresPro && !proAvailable) {
    throw new Error(`${route.displayName} is not available for this account`);
  }
  return route;
}

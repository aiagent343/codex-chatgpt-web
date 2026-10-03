export const CHATGPT_WEB_MODEL_ID = "gpt-5.6-sol";
export const CHATGPT_WEB_FALLBACK_MODEL_ID = "gpt-5.5";
export const CHATGPT_WEB_MODEL_IDS = [CHATGPT_WEB_MODEL_ID, CHATGPT_WEB_FALLBACK_MODEL_ID] as const;

export interface ChatGptWebCapabilities {
  localToolsEnabled: boolean;
  proAvailable: boolean;
}

export interface ChatGptWebModelMode {
  modelId: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  displayLabel: "Instant" | "Medium" | "High" | "Extra High" | "Pro";
  uiEffortIndex: 0 | 1 | 2 | 3 | 4;
  localTools: boolean;
}

/** The current single-model binary reasoning surface can represent only the primary High route. */
export function chatGptBinaryThinkingToggleSupportsMode(mode: ChatGptWebModelMode): boolean {
  return mode.modelId === CHATGPT_WEB_MODEL_ID && mode.effort === "high";
}

const CHATGPT_MODEL_LABEL_PATTERNS: Readonly<Record<string, RegExp>> = {
  [CHATGPT_WEB_MODEL_ID]: /(?:^|\s)gpt[- ]?5\.6\s+sol(?:\s|$)/i,
  [CHATGPT_WEB_FALLBACK_MODEL_ID]: /(?:^|\s)gpt[- ]?5\.5(?:\s|$)/i,
};

const CHATGPT_EFFORT_SEMANTIC_LABELS: Record<ChatGptWebModelMode["effort"], readonly string[]> = {
  low: ["instant", "fast", "极速", "快速"],
  medium: ["medium", "中"],
  high: ["high", "高"],
  xhigh: ["extra high", "xhigh", "超高", "极高"],
  max: ["pro", "专业"],
};

const CHATGPT_REASONING_IDENTITY_LABELS = [
  "reasoning effort",
  "reasoning level",
  "thinking effort",
  "thinking level",
  "思考强度",
  "推理强度",
] as const;

function normalizeEffortSemanticLabel(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase("en-US").replace(/\s+/g, " ");
}

/** Match the semantic browser model exactly; an effort label can never satisfy model identity. */
export function chatGptModelLabelsMatch(
  modelId: string,
  candidates: readonly (string | null | undefined)[],
): boolean {
  const pattern = CHATGPT_MODEL_LABEL_PATTERNS[modelId];
  if (!pattern) return false;
  return candidates.some(candidate => {
    if (typeof candidate !== "string") return false;
    const normalized = candidate.normalize("NFKC").toLocaleLowerCase("en-US")
      .replace(/[\u2010-\u2015_]+/g, "-")
      .replace(/\s+/g, " ")
      .trim();
    return pattern.test(normalized);
  });
}

export function detectChatGptModelFromSignals(
  candidates: readonly (string | null | undefined)[],
): string | null {
  const matches = CHATGPT_WEB_MODEL_IDS.filter(modelId => chatGptModelLabelsMatch(modelId, candidates));
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * ChatGPT localizes the visible effort label, while the accessible control remains the most stable
 * pre-menu evidence that a fresh Temporary Chat already has the requested mode. Keep this matcher
 * deliberately exact so `High` cannot accidentally satisfy `Extra High`.
 */
export function chatGptEffortLabelsMatch(
  effort: ChatGptWebModelMode["effort"],
  candidates: readonly (string | null | undefined)[],
): boolean {
  const labels = CHATGPT_EFFORT_SEMANTIC_LABELS[effort];
  return candidates.some(candidate => {
    if (typeof candidate !== "string") return false;
    const normalized = normalizeEffortSemanticLabel(candidate);
    return labels.some(label => {
      const expected = normalizeEffortSemanticLabel(label);
      return normalized === expected
        || normalized === `reasoning effort ${expected}`
        || normalized === `reasoning effort: ${expected}`
        || normalized === `思考强度 ${expected}`
        || normalized === `思考强度: ${expected}`;
    });
  });
}

export function detectChatGptEffortFromSignals(
  candidates: readonly (string | null | undefined)[],
): ChatGptWebModelMode["effort"] | null {
  const matches = (["low", "medium", "high", "xhigh", "max"] as const)
    .filter(effort => chatGptEffortLabelsMatch(effort, candidates));
  return matches.length === 1 ? matches[0]! : null;
}

/** Positive semantic identity is required before a generic composer menu can be treated as effort. */
export function hasChatGptReasoningEffortIdentity(
  candidates: readonly (string | null | undefined)[],
): boolean {
  return candidates.some(candidate => {
    if (typeof candidate !== "string") return false;
    const normalized = normalizeEffortSemanticLabel(candidate);
    return CHATGPT_REASONING_IDENTITY_LABELS.some(label => normalized.includes(label));
  });
}

/** A version/model menu is useful negative evidence, never an effort-selector fallback. */
export function looksLikeChatGptModelChoiceSet(labels: readonly string[]): boolean {
  const normalized = labels.map(normalizeEffortSemanticLabel).filter(Boolean);
  if (normalized.length === 0) return false;
  return normalized.every(label => (
    /^(?:latest\s*[•·-]?\s*)?(?:gpt[- ]?)?\d+(?:\.\d+){0,2}(?:\s+\w+)?$/i.test(label)
  ));
}

export type ChatGptComposerControlIdentity = "reasoning-effort" | "model-picker" | "unknown";

export function classifyChatGptComposerControl(options: {
  controlSignals: readonly (string | null | undefined)[];
  surfaceSignals?: readonly (string | null | undefined)[];
  optionLabels?: readonly string[];
  hasReasoningSlider?: boolean;
}): ChatGptComposerControlIdentity {
  if (
    detectChatGptEffortFromSignals(options.controlSignals)
    || hasChatGptReasoningEffortIdentity(options.controlSignals)
    || hasChatGptReasoningEffortIdentity(options.surfaceSignals ?? [])
    || options.hasReasoningSlider
  ) return "reasoning-effort";

  const optionLabels = options.optionLabels ?? [];
  if (looksLikeChatGptModelChoiceSet(optionLabels)) return "model-picker";
  const semanticEfforts = new Set(optionLabels.flatMap(label => {
    const effort = detectChatGptEffortFromSignals([label]);
    return effort ? [effort] : [];
  }));
  if (semanticEfforts.size >= 2 && semanticEfforts.size === optionLabels.length) return "reasoning-effort";

  if (looksLikeChatGptModelChoiceSet(
    options.controlSignals.filter((value): value is string => typeof value === "string" && value.trim().length > 0),
  )) return "model-picker";
  return "unknown";
}

export function resolveChatGptWebModelMode(
  modelId: string,
  reasoning: string | undefined,
  capabilities: ChatGptWebCapabilities,
): ChatGptWebModelMode {
  if (!CHATGPT_WEB_MODEL_IDS.includes(modelId as typeof CHATGPT_WEB_MODEL_IDS[number])) {
    throw new Error(`ChatGPT web model is not supported: ${modelId}`);
  }
  const effort = reasoning ?? "high";
  switch (effort) {
    case "low":
      return { modelId, effort, displayLabel: "Instant", uiEffortIndex: 0, localTools: capabilities.localToolsEnabled };
    case "medium":
      return { modelId, effort, displayLabel: "Medium", uiEffortIndex: 1, localTools: capabilities.localToolsEnabled };
    case "high":
      return { modelId, effort, displayLabel: "High", uiEffortIndex: 2, localTools: capabilities.localToolsEnabled };
    case "xhigh":
      if (!capabilities.proAvailable) throw new Error("ChatGPT Extra High effort is not available for this account");
      return { modelId, effort, displayLabel: "Extra High", uiEffortIndex: 3, localTools: capabilities.localToolsEnabled };
    case "max":
      if (!capabilities.proAvailable) throw new Error("ChatGPT Pro effort is not available for this account");
      return { modelId, effort, displayLabel: "Pro", uiEffortIndex: 4, localTools: false };
    default:
      throw new Error(`ChatGPT web effort is not supported: ${effort}`);
  }
}

export const CHATGPT_WEB_MODEL_ID = "gpt-5.6-sol";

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

const CHATGPT_EFFORT_SEMANTIC_LABELS: Record<ChatGptWebModelMode["effort"], readonly string[]> = {
  low: ["instant", "fast", "极速", "快速"],
  medium: ["medium", "中"],
  high: ["high", "高"],
  xhigh: ["extra high", "xhigh", "超高"],
  max: ["pro", "专业"],
};

function normalizeEffortSemanticLabel(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase("en-US").replace(/\s+/g, " ");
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

export function resolveChatGptWebModelMode(
  modelId: string,
  reasoning: string | undefined,
  capabilities: ChatGptWebCapabilities,
): ChatGptWebModelMode {
  if (modelId !== CHATGPT_WEB_MODEL_ID) {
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

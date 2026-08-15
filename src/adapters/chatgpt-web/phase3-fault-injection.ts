import { ChatGptWebAdapterError } from "./adapter-error";

export const PHASE3_POST_TOOL_FAULT_ENV = "CODEX_CHATGPT_WEB_PHASE3_POST_TOOL_FAULT";
export type Phase3PostToolFault = "stall" | "capacity" | "temporary_generation" | "transport_disconnect" | "page_crash";

const injected = new Set<string>();

export function takePhase3PostToolFault(missionId: string): ChatGptWebAdapterError | null {
  const configured = process.env[PHASE3_POST_TOOL_FAULT_ENV]?.trim() as Phase3PostToolFault | undefined;
  if (!configured || !["stall", "capacity", "temporary_generation", "transport_disconnect", "page_crash"].includes(configured)) return null;
  const key = `${missionId}:${configured}`;
  if (injected.has(key)) return null;
  injected.add(key);
  console.warn(`[chatgpt-web] Phase 3 acceptance fault injected ${JSON.stringify({ missionId, fault: configured })}`);
  if (configured === "stall") return new ChatGptWebAdapterError("Phase 3 injected post-tool confirmed stall", {
    status: 504, errorType: "server_error", code: "chatgpt_browser_idle_timeout", retryable: true,
  });
  if (configured === "capacity") return new ChatGptWebAdapterError("Selected model is at capacity (Phase 3 injected)", {
    status: 503, errorType: "server_error", code: "chatgpt_model_at_capacity", retryable: true,
  });
  if (configured === "temporary_generation") return new ChatGptWebAdapterError(
    "ChatGPT ended the turn with 'Something went wrong'. Retry the turn. (acceptance injected)", {
      status: 502, errorType: "server_error", code: "chatgpt_transient_generation_error", retryable: true,
    });
  return new ChatGptWebAdapterError(configured === "page_crash"
    ? "browser page crashed (Phase 3 injected)"
    : "browser transport disconnected (Phase 3 injected)", {
    status: 502, errorType: "server_error", code: configured === "page_crash" ? "chatgpt_browser_page_crash" : "chatgpt_browser_transport_disconnect",
    retryable: true,
  });
}

export function resetPhase3PostToolFaultsForTest(): void {
  injected.clear();
}

import { classifyMissionFailure } from "./phase4-recovery";
import type { MissionFailureDomain } from "./types";

export type MissionRuntimeFailureLayer =
  | "TASK_LEVEL_TOOL_FAILURE"
  | "BROWSER_COMPONENT_FAILURE"
  | "PROVIDER_COMPONENT_FAILURE"
  | "CODEX_CHILD_FAILURE"
  | "PROCESS_FAILURE"
  | "UNKNOWN_NON_IDEMPOTENT_STATE";

export interface MissionRuntimeFailureClassification {
  layer: MissionRuntimeFailureLayer;
  componentDomain: MissionFailureDomain | null;
}

export function classifyMissionRuntimeFailure(error: unknown): MissionRuntimeFailureClassification {
  const value = error as { code?: unknown; message?: unknown };
  const code = typeof value?.code === "string" ? value.code : "";
  const message = typeof value?.message === "string" ? value.message : String(error ?? "");
  const text = `${code} ${message}`;
  if (/unknown.*non.?idempotent|non.?idempotent.*unknown|unsafe_operation_replay|unsafe.*(?:write|side.?effect).*state/i.test(text)) {
    return { layer: "UNKNOWN_NON_IDEMPOTENT_STATE", componentDomain: null };
  }
  if (/task_level_tool_failure|PathNotFound|ParameterBindingException|CommandNotFoundException|ItemNotFoundException/i.test(text)) {
    return { layer: "TASK_LEVEL_TOOL_FAILURE", componentDomain: null };
  }
  if (/provider.*(?:health|lost|exited|unavailable|failed)|10061|ECONNREFUSED.*17841/i.test(text)) {
    return { layer: "PROVIDER_COMPONENT_FAILURE", componentDomain: "PROVIDER_PROCESS_LOST" };
  }
  if (/codex.?child|codex.*(?:exited|crashed)/i.test(text)) {
    return { layer: "CODEX_CHILD_FAILURE", componentDomain: "CODEX_CHILD_CRASH" };
  }
  if (/(?:process|pid).*?(?:exited|crashed|lost)|(?:exited|crashed).*?(?:process|pid)/i.test(text)) {
    return { layer: "PROCESS_FAILURE", componentDomain: null };
  }
  const componentDomain = classifyMissionFailure(error);
  if (["BROWSER_PAGE_CRASH", "BROWSER_WORKER_CRASH", "MODEL_STALL", "EXTERNAL_MODEL_CAPACITY", "TRANSPORT_DISCONNECT"]
    .includes(componentDomain)) {
    return { layer: "BROWSER_COMPONENT_FAILURE", componentDomain };
  }
  if (["PROVIDER_PROCESS_LOST", "COMPONENT_START_FAILURE"].includes(componentDomain)) {
    return { layer: "PROVIDER_COMPONENT_FAILURE", componentDomain };
  }
  if (componentDomain === "CODEX_CHILD_CRASH") return { layer: "CODEX_CHILD_FAILURE", componentDomain };
  return { layer: "PROCESS_FAILURE", componentDomain };
}

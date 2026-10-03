import { createHash } from "node:crypto";
import type {
  MissionFailureDomain, RecoveryComponent, RecoveryPlanAction, RecoveryStrategy,
} from "./types";

export const PHASE4_COMPONENT_BUDGET = 3;
export const PHASE4_OVERALL_RECOVERY_BUDGET = 12;

export interface RecoveryLadderStep {
  level: number;
  action: RecoveryPlanAction;
  component: RecoveryComponent;
  strategy?: RecoveryStrategy;
  maxAttempts?: number;
}

const FAILURE_LADDER: Record<MissionFailureDomain, RecoveryLadderStep> = {
  BROWSER_PAGE_CRASH: { level: 2, action: "RECREATE_BROWSER", component: "browser-page" },
  BROWSER_WORKER_CRASH: { level: 2, action: "RECREATE_BROWSER", component: "browser-worker" },
  BROWSER_PROCESS_CRASH: { level: 3, action: "RECREATE_BROWSER", component: "browser-process" },
  CODEX_CHILD_CRASH: { level: 4, action: "RESUME_CODEX", component: "codex-child" },
  PROVIDER_PROCESS_LOST: { level: 5, action: "SAFE_RESUME", component: "provider" },
  WORKBENCH_PROCESS_LOST: { level: 6, action: "SAFE_RESUME", component: "workbench" },
  TRANSPORT_DISCONNECT: { level: 1, action: "SAFE_RESUME", component: "browser-page" },
  COMPONENT_START_FAILURE: { level: 5, action: "SAFE_RESUME", component: "provider" },
  LEASE_EXPIRED: { level: 6, action: "SAFE_RESUME", component: "mission-owner" },
  STALE_OWNER: { level: 6, action: "WAITING_USER", component: "mission-owner" },
  EXTERNAL_MODEL_CAPACITY: { level: 1, action: "WAITING_USER", component: "browser-page" },
  MODEL_STALL: { level: 1, action: "SAFE_RESUME", component: "browser-page" },
  BROWSER_NAVIGATION_TIMEOUT: { level: 1, action: "RECREATE_BROWSER", component: "browser-page" },
  CHATGPT_NETWORK_UNREACHABLE: { level: 6, action: "TERMINAL", component: "provider" },
  AUTH_SESSION_INVALID: { level: 6, action: "WAITING_USER", component: "browser-process" },
  COMPOSER_NOT_READY: { level: 2, action: "RECREATE_BROWSER", component: "browser-page" },
  GENERATION_TRANSIENT: { level: 1, action: "SAFE_RESUME", component: "browser-page" },
  PROMPT_INTEGRITY_FAILURE: { level: 2, action: "RECREATE_BROWSER", component: "browser-page" },
  CONTEXT_WINDOW_EXHAUSTED: { level: 6, action: "TERMINAL", component: "codex-child" },
  NATIVE_TOOL_PREFLIGHT_FAILURE: { level: 6, action: "WAITING_USER", component: "codex-child" },
};

export function recoveryLadderStep(domain: MissionFailureDomain): RecoveryLadderStep {
  return FAILURE_LADDER[domain];
}

/**
 * The Provider already tried the original BrowserTurn plus bounded fresh
 * BrowserTurns before TRANSPORT_DISCONNECT reaches the Mission runtime. From
 * here each declined strategy advances to a different component boundary;
 * repeating one unsupported plan must not consume the whole Mission budget.
 */
export function recoveryStrategyLadder(domain: MissionFailureDomain,
  defaultBudget = PHASE4_COMPONENT_BUDGET): RecoveryLadderStep[] {
  if (domain === "TRANSPORT_DISCONNECT" || domain === "BROWSER_NAVIGATION_TIMEOUT"
    || domain === "COMPOSER_NOT_READY" || domain === "PROMPT_INTEGRITY_FAILURE"
    || domain === "GENERATION_TRANSIENT") return [
    { level: 2, action: "RECREATE_BROWSER", component: "browser-page",
      strategy: "RECREATE_BROWSER_TURN", maxAttempts: 1 },
    { level: 3, action: "RECREATE_BROWSER", component: "browser-process",
      strategy: "RESTART_BROWSER_COMPONENT", maxAttempts: 1 },
    { level: 4, action: "SAFE_RESUME", component: "provider",
      strategy: "RESTART_PROVIDER_COMPONENT", maxAttempts: 1 },
    { level: 5, action: "RESUME_CODEX", component: "codex-child",
      strategy: "SAME_THREAD_CONTINUATION_TURN", maxAttempts: 1 },
  ];
  if (domain === "CHATGPT_NETWORK_UNREACHABLE") return [
    { level: 3, action: "RECREATE_BROWSER", component: "browser-process",
      strategy: "RESTART_BROWSER_COMPONENT", maxAttempts: 1 },
    { level: 4, action: "SAFE_RESUME", component: "provider",
      strategy: "RESTART_PROVIDER_COMPONENT", maxAttempts: 1 },
    { level: 6, action: "TERMINAL", component: "provider",
      strategy: "RESUME_COMPONENT", maxAttempts: 0 },
  ];
  if (domain === "AUTH_SESSION_INVALID") return [
    { ...recoveryLadderStep(domain), strategy: "RESUME_COMPONENT", maxAttempts: 1 },
  ];
  if (domain === "CONTEXT_WINDOW_EXHAUSTED") return [
    { ...recoveryLadderStep(domain), strategy: "RESUME_COMPONENT", maxAttempts: 0 },
  ];
  const current = recoveryLadderStep(domain);
  return [{ ...current, strategy: "RESUME_COMPONENT", maxAttempts: defaultBudget }];
}

export function classifyMissionFailure(error: unknown): MissionFailureDomain {
  const value = error as { code?: unknown; message?: unknown; failureDomain?: unknown };
  if (typeof value?.failureDomain === "string" && value.failureDomain in FAILURE_LADDER) {
    return value.failureDomain as MissionFailureDomain;
  }
  const code = typeof value?.code === "string" ? value.code : "";
  const message = typeof value?.message === "string" ? value.message : String(error ?? "");
  const text = `${code} ${message}`;
  if (/native_tool_relay_pre_dispatch_(?:validator_rejected|validator_unavailable)|PowerShell (?:pre-dispatch validation|syntax validation).*(?:timed out|unavailable)|App Server execution requires durable Mission, Step, and Attempt lineage|App Server Approval bridge is not installed|Workbench requires (?:pinned )?Codex (?:executable|CLI)|App Server initialize response does not prove the pinned Codex version/i.test(text)) {
    return "NATIVE_TOOL_PREFLIGHT_FAILURE";
  }
  if (/ran out of room in the model'?s context window|context window exhausted/i.test(text)) return "CONTEXT_WINDOW_EXHAUSTED";
  if (/chatgpt_browser_navigation_timeout|BROWSER_NAVIGATION_TIMEOUT|page\.goto.*ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_TIMED_OUT.*temporary-chat/i.test(text)) return "BROWSER_NAVIGATION_TIMEOUT";
  if (/chatgpt_network_unreachable|ENOTFOUND|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_TUNNEL_CONNECTION_FAILED/i.test(text)) return "CHATGPT_NETWORK_UNREACHABLE";
  // App Server may wrap the Provider's explicit auth rejection in "stream disconnected".
  // Preserve the auth boundary instead of entering generic transport/component recovery.
  if (/chatgpt_auth_session_invalid|chatgpt_authentication_required|ChatGPT authentication is required|Temporary Chat page is signed out|login (?:is )?expired|sign in to ChatGPT|AUTH_SESSION_INVALID/i.test(text)) return "AUTH_SESSION_INVALID";
  if (/chatgpt_composer_not_ready|composer.*not ready|Temporary Chat surface is unavailable|COMPOSER_NOT_READY/i.test(text)) return "COMPOSER_NOT_READY";
  if (/chatgpt_transient_generation_error|Something went wrong/i.test(text)) return "GENERATION_TRANSIENT";
  if (/prompt.*integrity|composer did not preserve|PROMPT_INTEGRITY_FAILURE/i.test(text)) return "PROMPT_INTEGRITY_FAILURE";
  if (/selected model is at capacity|external_model_capacity|server_overloaded|capacity/i.test(text)) {
    return "EXTERNAL_MODEL_CAPACITY";
  }
  if (/idle_timeout|confirmed.?stall|model.?stall/i.test(text)) return "MODEL_STALL";
  if (/browser helper exited|worker (?:exited|crashed)|browser.?worker/i.test(text)) return "BROWSER_WORKER_CRASH";
  if (/browser (?:process )?(?:disconnected|exited)|browser_process/i.test(text)) return "BROWSER_PROCESS_CRASH";
  if (/page crashed|tab was closed|page_crash/i.test(text)) return "BROWSER_PAGE_CRASH";
  if (/provider.*(?:lost|exited|unavailable)|10061|ECONNREFUSED.*17841/i.test(text)) return "PROVIDER_PROCESS_LOST";
  if (/transport|stream disconnected|connection (?:closed|reset)/i.test(text)) return "TRANSPORT_DISCONNECT";
  if (/spawn|start failure|failed to start/i.test(text)) return "COMPONENT_START_FAILURE";
  return "CODEX_CHILD_CRASH";
}

/** Bounded exponential backoff with deterministic per-Mission jitter for replayable tests. */
export function componentRecoveryBackoffMs(
  domain: MissionFailureDomain,
  attempt: number,
  missionId = "",
): number {
  const base = domain === "EXTERNAL_MODEL_CAPACITY" ? 5_000
    : domain === "MODEL_STALL" ? 1_000
      : domain === "PROVIDER_PROCESS_LOST" || domain === "WORKBENCH_PROCESS_LOST" ? 1_500
        : 500;
  const bounded = Math.min(30_000, base * (2 ** Math.max(0, attempt - 1)));
  const digest = createHash("sha256").update(`${missionId}:${domain}:${attempt}`).digest();
  const jitter = (digest.readUInt16BE(0) / 0xffff) * 0.2 + 0.9;
  return Math.round(bounded * jitter);
}

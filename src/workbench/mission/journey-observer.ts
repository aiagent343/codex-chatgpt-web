export type FormalJourneyTerminalState = "COMPLETED" | "FAILED" | "WAITING_USER" | "CANCELLED";

export interface FormalJourneyObservation {
  conversation?: { status?: string | null } | null;
  mission?: { status?: string | null; durableStatus?: string | null } | null;
  messages?: Array<{ eventType?: string | null }> | null;
}

/**
 * Shared release-journey terminal classifier. Public UI status and durable Mission status are two
 * projections of the same state: observers must stop on FAILED/FAILED_TERMINAL instead of waiting
 * until their timeout and accidentally describing a settled failure as a hung program.
 */
export function formalJourneyTerminalState(value: FormalJourneyObservation): FormalJourneyTerminalState | null {
  const publicStatus = value.mission?.status?.toUpperCase() ?? "";
  const durableStatus = value.mission?.durableStatus?.toUpperCase() ?? "";
  if (publicStatus === "FAILED" || durableStatus === "FAILED_TERMINAL") return "FAILED";
  if (publicStatus === "CANCELLED" || durableStatus === "CANCELLED") return "CANCELLED";
  if (publicStatus === "WAITING_USER" || durableStatus === "WAITING_USER") return "WAITING_USER";
  const assistantFinal = value.messages?.some(message => message.eventType === "ASSISTANT") ?? false;
  if (publicStatus === "COMPLETED" || (durableStatus === "COMPLETED"
    && value.conversation?.status === "idle" && assistantFinal)) return "COMPLETED";
  return null;
}

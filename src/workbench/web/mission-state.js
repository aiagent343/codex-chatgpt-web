export function missionRevision(mission) {
  const details = mission?.details || {};
  return [details.checkpointSequence || 0, details.missionVersion || 0, mission?.verificationRound || 0,
    details.attemptVersion || 0, details.operationVersion || 0];
}

export function missionSnapshotIsNewer(candidate, current) {
  if (!current || candidate?.missionId !== current.missionId) return true;
  const next = missionRevision(candidate);
  const before = missionRevision(current);
  for (let index = 0; index < next.length; index += 1) {
    if (next[index] !== before[index]) return next[index] > before[index];
  }
  // Lease expiry changes liveness without mutating durable state. It may only
  // move ACTIVE to STALE at the same durable revision; the reverse requires a
  // renewed lease and therefore a newer Mission version.
  if (current.activity === "ACTIVE" && candidate?.activity === "STALE") return true;
  return false;
}

function leaseExpired(value, now) {
  if (typeof value !== "string" || !value.trim()) return false;
  const expiresAt = Date.parse(value);
  return Number.isFinite(expiresAt) && expiresAt <= now;
}

/** Re-project liveness from authoritative lease timestamps even when the backend or SSE stream is gone. */
export function missionActivityAt(mission, now = Date.now()) {
  if (!mission || mission.activity !== "ACTIVE") return mission?.activity;
  const details = mission.details || {};
  return leaseExpired(details.leaseExpiresAt, now) || leaseExpired(details.threadLeaseExpiresAt, now)
    ? "STALE" : "ACTIVE";
}

export function missionVisibleFacts(mission, approvals = [], now = Date.now()) {
  if (!mission) return null;
  const pending = approvals.filter((approval) => approval.status === "REQUESTED").length;
  const unknown = approvals.filter((approval) => approval.responseState === "UNKNOWN").length;
  const delivering = approvals.filter((approval) => approval.status === "DECIDED"
    || approval.responseState === "PENDING").length;
  const resolved = approvals.filter((approval) => approval.status === "RESOLVED").length;
  const approvalState = pending ? `PENDING · ${pending}` : unknown ? `UNKNOWN · ${unknown}`
    : delivering ? `DELIVERING · ${delivering}` : resolved ? `RESOLVED · ${resolved}` : "NONE";
  return {
    scope: missionActivityAt(mission, now) === "ACTIVE" ? "CURRENT" : "RECENT",
    request: mission.request || mission.title || "—",
    step: mission.currentStep
      ? `${mission.currentStep.ordinal}. ${mission.currentStep.title} · ${mission.currentStep.status}` : "—",
    attempt: mission.currentAttempt
      ? `${mission.currentAttempt.component} #${mission.currentAttempt.attemptNo} · ${mission.currentAttempt.status}` : "—",
    codex: mission.codexRuntime
      ? `${mission.codexRuntime.threadId || "thread —"} / ${mission.codexRuntime.turnId || "turn —"}` : "—",
    tool: mission.latestOperation
      ? `${mission.latestOperation.toolName} · ${mission.latestOperation.safetyClass}` : "—",
    operation: mission.latestOperation?.status || "NONE",
    approval: approvalState,
    checkpoint: `${mission.details?.checkpointSequence || 0}${mission.details?.checkpointEvent
      ? ` · ${mission.details.checkpointEvent}` : ""}`,
    toolResult: mission.latestOperation?.resultSummary || "尚无 Tool Result",
    verifier: mission.verifier?.summary || "尚无 Verifier 结果",
  };
}

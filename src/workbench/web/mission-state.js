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

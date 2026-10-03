export function approvalSnapshotIsNewer(candidate, current) {
  if (!candidate || typeof candidate.id !== "string" || !Number.isSafeInteger(candidate.version)) return false;
  if (!current || candidate.id !== current.id) return true;
  return candidate.version > current.version;
}

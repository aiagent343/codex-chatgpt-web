export interface BrowserMissionSnapshot {
  missionId: string;
  activity: "ACTIVE" | "STALE" | "STABLE";
  verificationRound?: number;
  details?: {
    checkpointSequence?: number;
    missionVersion?: number;
    attemptVersion?: number;
    operationVersion?: number;
  };
}

export function missionRevision(mission: BrowserMissionSnapshot | null | undefined): number[];
export function missionSnapshotIsNewer(candidate: BrowserMissionSnapshot | null | undefined,
  current: BrowserMissionSnapshot | null | undefined): boolean;

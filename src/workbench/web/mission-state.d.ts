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
export function missionVisibleFacts(mission: Record<string, any> | null | undefined,
  approvals?: Array<Record<string, any>>): {
    scope: "CURRENT" | "RECENT";
    request: string;
    step: string;
    attempt: string;
    codex: string;
    tool: string;
    operation: string;
    approval: string;
    checkpoint: string;
    toolResult: string;
    verifier: string;
  } | null;

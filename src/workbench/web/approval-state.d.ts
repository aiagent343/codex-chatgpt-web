export interface BrowserApprovalSnapshot { id: string; version: number }
export function approvalSnapshotIsNewer(candidate: BrowserApprovalSnapshot | null | undefined,
  current: BrowserApprovalSnapshot | null | undefined): boolean;

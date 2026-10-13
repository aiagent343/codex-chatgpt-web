export interface BrowserApprovalSnapshot { id: string; version: number }
export function approvalSnapshotIsNewer(candidate: BrowserApprovalSnapshot | null | undefined,
  current: BrowserApprovalSnapshot | null | undefined): boolean;
export function approvalStatusText(approval: { status: string; responseState: string; decision?: string;
  expiresAt?: string }, now?: number): string;

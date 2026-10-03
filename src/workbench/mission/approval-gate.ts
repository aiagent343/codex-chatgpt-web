import type { WorkbenchDatabase } from "../database";
import { MissionRuntimeError } from "./types";

/** Existing operations without an Approval remain unaffected. Once a reverse
 * request is bound, physical dispatch is impossible until the exact positive
 * response is durably known to have been sent under both normalized leases. */
export function assertOperationApprovalReady(database: WorkbenchDatabase, operationId: string): void {
  const now = new Date().toISOString();
  const row = database.sqlite.query(`SELECT ar.decision,ar.response_state,ma.request_id,
    CASE WHEN m.owner_instance_id IS NOT NULL AND m.lease_expires_at IS NOT NULL
      AND datetime(m.lease_expires_at)>datetime(?) THEN 1 ELSE 0 END AS mission_lease_active,
    CASE WHEN tl.thread_id IS NOT NULL AND tl.mission_id=m.id AND tl.owner_instance_id=m.owner_instance_id
      AND tl.fence_token=m.fencing_token AND tl.lease_expires_at IS NOT NULL
      AND datetime(tl.lease_expires_at)>datetime(?) THEN 1 ELSE 0 END AS thread_lease_active
    FROM approval_requests ar JOIN missions m ON m.id=ar.mission_id
    JOIN mission_attempts ma ON ma.id=ar.attempt_id
    LEFT JOIN mission_thread_leases tl ON tl.mission_id=m.id
    WHERE ar.operation_id=? AND ar.phase<>'MCP_SERVER_FORM'
    ORDER BY ar.operation_sequence LIMIT 1`)
    .get(now, now, operationId) as { decision: string; response_state: string; request_id: string | null;
      mission_lease_active: number; thread_lease_active: number } | null;
  if (!row) {
    const operation = database.sqlite.query(`SELECT mo.safety_class,ma.request_id FROM mission_operations mo
      JOIN mission_attempts ma ON ma.id=mo.attempt_id WHERE mo.id=?`).get(operationId) as {
        safety_class: string; request_id: string | null;
      } | null;
    if (operation?.request_id?.startsWith("app-server-approval:")
      && operation.safety_class !== "READ_ONLY") {
      throw new MissionRuntimeError("App Server side-effect operation requires an exact Approval", "approval_required");
    }
    return;
  }
  if (row.mission_lease_active !== 1 || row.thread_lease_active !== 1) {
    throw new MissionRuntimeError("Approval Mission lease is no longer active", "approval_lease_inactive");
  }
  if (row.decision !== "APPROVED") {
    throw new MissionRuntimeError("Operation requires an exact Approval decision", "approval_required");
  }
  const appServerDispatchBoundary = row.request_id?.startsWith("app-server-approval:") === true;
  if (row.response_state !== "SENT" && !(appServerDispatchBoundary && row.response_state === "PENDING")) {
    throw new MissionRuntimeError("Approval delivery is not authoritatively settled", "approval_delivery_unknown");
  }
}

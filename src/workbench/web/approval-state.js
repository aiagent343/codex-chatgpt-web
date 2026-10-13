export function approvalSnapshotIsNewer(candidate, current) {
  if (!candidate || typeof candidate.id !== "string" || !Number.isSafeInteger(candidate.version)) return false;
  if (!current || candidate.id !== current.id) return true;
  return candidate.version > current.version;
}

export function approvalStatusText(approval, now = Date.now()) {
  if (approval.responseState === "UNKNOWN") return "审批结果未知，请核查原执行；不要重试";
  if (approval.status === "REQUESTED") {
    const remaining = Date.parse(approval.expiresAt) - now;
    if (!Number.isFinite(remaining)) return "等待你的决定 · 仅批准本次请求";
    if (remaining <= 0) return "审批期限已到，等待服务端确认；不会自动批准";
    const seconds = Math.ceil(remaining / 1_000);
    return `等待你的决定 · 剩余 ${Math.floor(seconds / 60)}分${String(seconds % 60).padStart(2, "0")}秒 · 仅批准本次请求`;
  }
  const decision = { APPROVED: "已批准本次请求", DECLINED: "已拒绝审批", CANCELLED: "审批已取消",
    TIMED_OUT: "审批已超时（不是手动拒绝）" }[approval.decision] || "审批状态待核查";
  const delivery = { SENT: "决定已送达", PENDING: "等待安全送达", ABANDONED: "原会话已结束", NONE: "尚未送达" }[approval.responseState] || "送达状态未知";
  return `${decision} · ${delivery}`;
}

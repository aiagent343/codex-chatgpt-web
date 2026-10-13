const DEFAULT_PREVIEW_LINES = 12;
const DEFAULT_PREVIEW_CHARS = 1_600;

export function pairToolMessages(messages) {
  const pendingByItem = new Map();
  const outputByCallId = new Map();
  for (const message of messages) {
    if (message.eventType === "TOOL_CALL") {
      const pending = pendingByItem.get(message.itemId) || [];
      pending.push(message);
      pendingByItem.set(message.itemId, pending);
      continue;
    }
    if (message.eventType !== "TOOL_OUTPUT") continue;
    const pending = pendingByItem.get(message.itemId);
    const call = pending?.shift();
    if (call) outputByCallId.set(call.id, message);
    if (pending?.length === 0) pendingByItem.delete(message.itemId);
  }
  return outputByCallId;
}

export function commandForDisplay(command) {
  const raw = String(command ?? "");
  const powershell = /^(?:"[^"]*(?:powershell|pwsh)(?:\.exe)?"|\S*(?:powershell|pwsh)(?:\.exe)?)\s+-Command\s+([\s\S]*)$/i.exec(raw.trim());
  return powershell?.[1]?.trim() || raw;
}

export function previewToolOutput(output, maxLines = DEFAULT_PREVIEW_LINES, maxChars = DEFAULT_PREVIEW_CHARS) {
  const full = String(output ?? "");
  let end = Math.min(full.length, maxChars);
  let lines = 1;
  for (let index = 0; index < end; index += 1) {
    if (full[index] !== "\n") continue;
    lines += 1;
    if (lines > maxLines) {
      end = index;
      break;
    }
  }
  return { full, preview: full.slice(0, end), truncated: end < full.length };
}

export function toolView(call, output, approvals = []) {
  const exitCode = Number.isInteger(output?.metadata?.exitCode) ? output.metadata.exitCode : null;
  const rawStatus = String(output?.metadata?.status || call.metadata?.status || "running").toLowerCase();
  const declined = rawStatus === "declined";
  const failed = declined || ["failed", "error"].includes(rawStatus) || (exitCode !== null && exitCode !== 0);
  const complete = Boolean(output);
  const name = String(call.metadata?.name || "tool");
  const powershell = /(?:powershell|pwsh)(?:\.exe)?/i.test(call.content) || name === "shell_command";
  const matches = approvals.filter(a => a.toolCallMessageId === call.id
    && a.conversationId === call.conversationId && a.kind === "COMMAND" && a.phase === "TOOL_EXECUTION");
  const approval = matches.length === 1 ? matches[0] : null;
  // An actual execution result always wins over approval display information.
  let approvalStatus = null;
  if (approval && (!output || declined)) {
    if (approval.responseState === "UNKNOWN") approvalStatus = "审批结果未知（请核查，勿重试）";
    else if (approval.status === "REQUESTED") approvalStatus = "等待审批（尚未执行）";
    else if (approval.status !== "RESOLVED") approvalStatus = "审批决定待送达";
    else if (["SENT", "ABANDONED"].includes(approval.responseState)) {
      approvalStatus = { TIMED_OUT: "未执行（审批超时）", DECLINED: "未执行（已拒绝审批）",
        CANCELLED: "已停止（审批已取消）" }[approval.decision] || null;
    }
  }
  return {
    name: powershell ? "PowerShell" : name,
    command: commandForDisplay(call.content),
    rawCommand: String(call.content ?? ""),
    status: approvalStatus || (!complete ? "执行中" : declined ? "未执行（审批未通过）" : failed ? "失败" : rawStatus === "cancelled" ? "已停止" : "已完成"),
    failed: approval?.decision === "CANCELLED" && approvalStatus ? false : failed,
    pendingText: approvalStatus || "等待工具输出…",
    exitCode,
    outputLabel: declined ? "审批结果" : failed ? "错误输出（stderr）" : "输出（stdout）",
    ...previewToolOutput(output?.content || ""),
  };
}

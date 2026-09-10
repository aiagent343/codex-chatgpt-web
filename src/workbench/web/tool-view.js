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

export function toolView(call, output) {
  const exitCode = Number.isInteger(output?.metadata?.exitCode) ? output.metadata.exitCode : null;
  const rawStatus = String(output?.metadata?.status || call.metadata?.status || "running").toLowerCase();
  const failed = ["failed", "error"].includes(rawStatus) || (exitCode !== null && exitCode !== 0);
  const complete = Boolean(output);
  const name = String(call.metadata?.name || "tool");
  const powershell = /(?:powershell|pwsh)(?:\.exe)?/i.test(call.content) || name === "shell_command";
  return {
    name: powershell ? "PowerShell" : name,
    command: commandForDisplay(call.content),
    rawCommand: String(call.content ?? ""),
    status: !complete ? "执行中" : failed ? "失败" : rawStatus === "cancelled" ? "已停止" : "已完成",
    failed,
    exitCode,
    outputLabel: failed ? "错误输出（stderr）" : "输出（stdout）",
    ...previewToolOutput(output?.content || ""),
  };
}

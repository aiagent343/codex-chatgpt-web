import { pairToolMessages, toolView } from "./tool-view.js";
import { missionActivityAt, missionSnapshotIsNewer, missionVisibleFacts } from "./mission-state.js";
import { approvalSnapshotIsNewer, approvalStatusText } from "./approval-state.js";

const csrf = document.querySelector('meta[name="workbench-csrf"]').content;
const byId = (id) => document.getElementById(id);
const emptyTemplate = document.getElementById("empty-state").cloneNode(true);
const state = {
  bootstrap: null,
  conversations: [],
  current: null,
  conversationSelection: null,
  messages: [],
  artifacts: [],
  attachments: [],
  pendingAttachments: [],
  mission: null,
  approvals: [],
  approvalCardsKey: null,
  approvalMetas: [],
  maintenance: null,
  archived: false,
  query: "",
  stream: null,
  toastTimer: null,
  cwdExplicitlyEdited: false,
  turnSubmitActive: false,
  turnSubmitUnknown: null,
  unknownAttachmentUploads: [],
  unsettledAttachmentUploadCount: null,
};

const SUBMISSION_UNKNOWN_NOTICE = "提交结果未知：请先核对原对话记录；不要重发，也不要刷新后重试。";
const UPLOAD_UNKNOWN_NOTICE = "附件上传结果未知：原请求可能已保存，请先核对原对话附件；不要重传、移除，也不要刷新后重试。";

function hasUnknownAttachmentUploads() {
  // Missing/malformed bootstrap evidence never means zero unresolved uploads.
  return state.unknownAttachmentUploads.length > 0 || state.unsettledAttachmentUploadCount !== 0;
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body !== undefined) headers.set("content-type", "application/json");
  if ((options.method || "GET") !== "GET") headers.set("x-workbench-csrf", csrf);
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(payload.error?.message || `Request failed (${response.status})`), {
    httpStatus: response.status, code: payload.error?.code,
  });
  return payload;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;",
  })[char]);
}

function formatText(value) {
  const escaped = escapeHtml(value);
  const fenced = escaped.replace(/```[^\n]*\n([\s\S]*?)```/g, "<pre><code>$1</code></pre>");
  const inline = fenced.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  return inline.split(/\n{2,}/).map((part) => part.startsWith("<pre>") ? part : `<p>${part.replaceAll("\n", "<br>")}</p>`).join("");
}

function formatBytes(value) {
  if (!Number.isFinite(value)) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function relativeTime(value) {
  const delta = Date.now() - new Date(value).getTime();
  if (delta < 60_000) return "刚刚";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`;
  return new Date(value).toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}

const STATUS_LABELS = {
  idle: "空闲", running: "运行中", stopping: "正在停止", error: "错误",
  interrupted: "已中断", read_only: "只读", waiting_user: "等待你的确认",
};

const MISSION_LABELS = {
  IDLE: "空闲", RUNNING: "正在运行", RECOVERING: "正在恢复", VERIFYING: "正在验证",
  REPAIRING: "正在修复未完成项", PAUSED: "已暂停", WAITING_USER: "等待你的确认",
  COMPLETED: "已完成", FAILED: "失败", CANCELLED: "已取消",
};

const MAINTENANCE_LABELS = {
  RUNNING: "维护中", VERIFYING: "验证中", BLOCKED: "已停级", WAITING_USER: "等待确认",
  COMPLETED: "已完成", FAILED: "维护失败",
};

function duration(value) {
  const seconds = Math.max(0, Math.floor(value / 1000));
  const hours = String(Math.floor(seconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  return `${hours}:${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function progressAgo(value) {
  if (!value) return "—";
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  return seconds < 60 ? `${seconds} 秒前` : seconds < 3600 ? `${Math.floor(seconds / 60)} 分钟前` : `${Math.floor(seconds / 3600)} 小时前`;
}

function renderMaintenance() {
  const progress = state.maintenance;
  const panel = byId("maintenance-progress");
  panel.classList.toggle("hidden", !progress);
  if (!progress) return;
  const badge = byId("maintenance-status");
  badge.textContent = MAINTENANCE_LABELS[progress.status] || progress.status;
  badge.className = `maintenance-status ${String(progress.status).toLowerCase()}`;
  byId("maintenance-title").textContent = progress.title || "系统维护进展";
  byId("maintenance-updated").textContent = `更新于 ${progressAgo(progress.updatedAt)}`;
  byId("maintenance-phase").textContent = `当前阶段 · ${progress.phase}`;
  byId("maintenance-summary").textContent = progress.summary;
  const action = byId("maintenance-action");
  action.textContent = progress.currentAction ? `当前动作：${progress.currentAction}` : "";
  action.classList.toggle("hidden", !progress.currentAction);
  const blocker = byId("maintenance-blocker");
  blocker.textContent = progress.blocker ? `阻塞原因：${progress.blocker}` : "";
  blocker.classList.toggle("hidden", !progress.blocker);
  byId("maintenance-build").textContent = [
    progress.sourceCommit ? `source ${progress.sourceCommit.slice(0, 12)}` : "",
    progress.buildId ? `build ${progress.buildId.slice(0, 12)}` : "",
    `run ${progress.runId}`,
  ].filter(Boolean).join(" · ");
  const events = [...(progress.events || [])].reverse();
  byId("maintenance-events").replaceChildren(...events.map((event) => {
    const item = document.createElement("li");
    const heading = document.createElement("strong");
    heading.textContent = `${event.phase} · ${MAINTENANCE_LABELS[event.status] || event.status}`;
    const summary = document.createElement("span");
    summary.textContent = ` · ${event.summary} · ${relativeTime(event.createdAt)}`;
    item.append(heading, summary);
    if (event.evidence?.length) {
      const evidence = document.createElement("span");
      evidence.className = "maintenance-event-evidence";
      evidence.textContent = event.evidence.join(" · ");
      item.append(evidence);
    }
    return item;
  }));
}

function pendingMissionApprovalCount(conversationId = state.current?.id, mission = state.mission) {
  if (!conversationId || !mission?.missionId
    || !["RUNNING", "RECOVERING", "VERIFYING", "REPAIRING", "WAITING_USER"].includes(mission.status)) return 0;
  // Display projection only: historical approvals never change the current Mission or dispatch policy.
  return state.approvals.filter(approval => approval.conversationId === conversationId
    && approval.missionId === mission.missionId && approval.status === "REQUESTED").length;
}

function renderConversationStatus() {
  const durableStatus = state.current?.status || "idle";
  const status = durableStatus === "running"
    ? missionActivityAt(state.mission) === "STALE" ? "interrupted"
      : pendingMissionApprovalCount() ? "waiting_user" : durableStatus
    : durableStatus;
  const pill = byId("conversation-status");
  pill.textContent = STATUS_LABELS[status] || status.replaceAll("_", " ");
  pill.className = `status-pill ${status}`;
}

function renderMission() {
  const mission = state.mission;
  const panel = byId("mission-control");
  panel.classList.toggle("hidden", !mission);
  if (!mission) { renderApprovals(); return; }
  const now = Date.now();
  const activity = missionActivityAt(mission, now);
  const stale = activity === "STALE";
  const pendingApprovals = pendingMissionApprovalCount();
  const status = stale ? "等待恢复" : pendingApprovals ? MISSION_LABELS.WAITING_USER
    : MISSION_LABELS[mission.status] || mission.status;
  const badge = byId("mission-status");
  badge.textContent = mission.pauseRequested && mission.status !== "PAUSED" ? "暂停等待安全边界" : status;
  badge.className = `mission-status ${mission.pauseRequested && mission.status !== "PAUSED" ? "pause-pending" : stale ? "stale" : pendingApprovals ? "waiting_user" : mission.status.toLowerCase()}`;
  byId("mission-action").textContent = mission.pauseRequested && mission.status !== "PAUSED"
    ? "暂停请求已提交，等待当前操作到达安全检查点"
    : stale ? "等待从持久检查点恢复" : pendingApprovals ? `等待你处理 ${pendingApprovals} 项工具审批`
      : mission.currentAction || status;
  const reason = mission.waitingReason || (mission.status === "FAILED" ? `${mission.failureReasonCode || "mission_failed"}：${mission.failureSummary || "任务未能完成"}` : "");
  byId("mission-reason").textContent = reason;
  byId("mission-reason").classList.toggle("hidden", !reason);
  const visible = missionVisibleFacts(mission, state.approvals, now);
  byId("mission-scope").textContent = visible.scope === "CURRENT" ? "当前任务" : "最近任务";
  byId("mission-request").textContent = visible.request;
  byId("mission-step").textContent = visible.step;
  byId("mission-attempt").textContent = visible.attempt;
  byId("mission-codex").textContent = visible.codex;
  byId("mission-tool").textContent = visible.tool;
  byId("mission-tool-summary").textContent = `${visible.tool} · ${visible.operation}`;
  byId("mission-operation").textContent = visible.operation;
  byId("mission-approval").textContent = visible.approval;
  byId("mission-checkpoint").textContent = visible.checkpoint;
  byId("mission-tool-result").textContent = visible.toolResult;
  byId("mission-verifier-result").textContent = visible.verifier;
  const end = mission.completedAt ? new Date(mission.completedAt).getTime() : Date.now();
  byId("mission-elapsed").textContent = mission.startedAt ? duration(end - new Date(mission.startedAt).getTime()) : "00:00:00";
  byId("mission-progress").textContent = progressAgo(mission.lastSemanticProgressAt);
  byId("mission-recoveries").textContent = String(mission.recoveryCount);
  byId("mission-verifications").textContent = String(mission.verificationRound);
  const pauseable = activity === "ACTIVE" && ["RUNNING", "RECOVERING", "VERIFYING", "REPAIRING"].includes(mission.status);
  byId("pause-mission").classList.toggle("hidden", !pauseable);
  byId("pause-mission").disabled = Boolean(mission.pauseRequested);
  byId("pause-mission").textContent = mission.pauseRequested ? "正在暂停…" : "暂停任务";
  byId("resume-mission").classList.toggle("hidden", mission.status !== "PAUSED");
  const acceptance = mission.acceptance || { satisfied: 0, total: 0, requirements: [] };
  byId("acceptance-summary").textContent = `${acceptance.satisfied} / ${acceptance.total} 条件已满足`;
  const list = byId("acceptance-list");
  list.replaceChildren(...acceptance.requirements.map((requirement) => {
    const row = document.createElement("div");
    row.className = `acceptance-item ${String(requirement.status).toLowerCase()}`;
    row.textContent = `${requirement.status === "PASS" ? "✓" : requirement.status === "WAITING_USER" ? "!" : "○"} ${requirement.label}`;
    return row;
  }));
  const timeline = byId("mission-timeline");
  timeline.textContent = (mission.timeline || []).map((item) => MISSION_LABELS[item.status] || item.status).join(" → ");
  const ids = mission.details || {};
  const leaseLabel = stale || ids.leaseActive === false ? "无有效租约" : "有效";
  const operationLabel = ids.operationStatus
    ? `${ids.operationTool || "工具"} · ${ids.operationStatus}${ids.operationTrusted ? " · 可信" : ""}` : "无";
  byId("mission-evidence").innerHTML = [
    ["Attempt", ids.attemptStatus || "无"],
    ["租约", `${leaseLabel}${ids.threadLeaseActive === false ? " · Thread 租约失效" : ""}`],
    ["Operation", operationLabel],
    ["未决 / 当前 UNKNOWN", `${ids.unresolvedOperationCount || 0} / ${ids.currentUnknownOperationCount || 0}`],
    ["Verifier", ids.verificationStatus ? `${ids.verificationStatus} · ${ids.verificationReasonCode || "已记录"}` : "尚无结果"],
    ["Checkpoint", `${ids.checkpointSequence || 0}${ids.checkpointEvent ? ` · ${ids.checkpointEvent}` : ""}`],
  ].map(([label, value]) => `<span>${label} <strong>${escapeHtml(value)}</strong></span>`).join("");
  byId("mission-identifiers").innerHTML = [
    ["Mission", mission.missionId], ["Step", ids.stepId], ["Attempt", ids.attemptId], ["Turn", ids.turnId],
    ["Thread", ids.threadId], ["Owner", ids.ownerInstanceId], ["Lease expires", ids.leaseExpiresAt],
    ["Thread lease expires", ids.threadLeaseExpiresAt],
    ["Operation", ids.operationId],
  ].filter(([, value]) => value).map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`).join("");
  renderApprovals();
}

function renderApprovals() {
  const panel = byId("approval-panel");
  const pending = state.approvals.filter((approval) => approval.status === "REQUESTED");
  panel.classList.toggle("hidden", state.approvals.length === 0);
  const list = byId("approval-list");
  const cardsKey = JSON.stringify([state.current?.id, state.approvals]);
  if (cardsKey !== state.approvalCardsKey) {
  state.approvalMetas = [];
  list.replaceChildren(...state.approvals.map((approval) => {
    const item = document.createElement("article");
    item.className = `approval-card ${approval.status.toLowerCase()}`;
    const title = document.createElement("strong");
    title.textContent = approval.kind === "APPLICATION_LAUNCH" ? "桌面应用启动授权（仅此一次）"
      : approval.kind === "COMMAND" ? "命令执行授权"
      : approval.kind === "FILE_CHANGE" ? "文件修改授权"
        : approval.kind === "PERMISSIONS" ? "附加权限授权"
          : approval.kind === "MCP_TOOL_CALL" ? "MCP 工具执行许可" : "MCP 信息表单";
    const detail = document.createElement("div");
    detail.className = "approval-detail";
    detail.textContent = approval.command || approval.grantRoot || approval.permissionSummary
      || (approval.serverName && `${approval.serverName} · ${approval.elicitationMessage || approval.elicitationMode}`)
      || approval.cwd || "仅限当前请求";
    const meta = document.createElement("small");
    meta.textContent = approvalStatusText(approval);
    state.approvalMetas.push({ meta, approval });
    item.append(title, detail, meta);
    if (approval.status === "REQUESTED") {
      let elicitationInput = null;
      if (approval.kind === "MCP_ELICITATION" && approval.phase === "MCP_SERVER_FORM"
        && approval.elicitationMode !== "url") {
        elicitationInput = document.createElement("textarea");
        elicitationInput.className = "approval-elicitation-input";
        elicitationInput.rows = 4;
        elicitationInput.placeholder = JSON.stringify(Object.fromEntries(
          Object.keys(approval.requestedSchema?.properties || {}).map(key => [key, ""])), null, 2);
        elicitationInput.setAttribute("aria-label", "MCP 请求的 JSON 表单内容");
        item.append(elicitationInput);
      }
      const actions = document.createElement("div");
      actions.className = "approval-actions";
      for (const [label, decision, primary] of [["批准一次", "accept", true], ["拒绝", "decline", false]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.className = primary ? "primary-button" : "secondary-button";
        button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            let content;
            if (decision === "accept" && approval.kind === "MCP_ELICITATION"
              && approval.phase === "MCP_SERVER_FORM"
              && approval.elicitationMode !== "url") {
              try { content = JSON.parse(elicitationInput?.value || ""); }
              catch { throw new Error("请填写有效的 JSON 表单内容"); }
            }
            const payload = await api(`/api/conversations/${approval.conversationId}/approvals/${approval.id}/decisions`, {
              method: "POST", body: JSON.stringify({ decision, expectedVersion: approval.version,
                ...(content === undefined ? {} : { content }) }),
            });
            const index = state.approvals.findIndex((value) => value.id === approval.id);
            if (index >= 0 && approvalSnapshotIsNewer(payload.approval, state.approvals[index])) {
              state.approvals[index] = payload.approval;
            }
            renderMission();
            renderConversationStatus();
            renderConversationList();
            renderTimeline();
            showToast(payload.authoritative ? "授权决定已送达" : "授权决定已保存，等待安全送达");
          } catch (error) { showToast(error.message, true); state.approvalCardsKey = null; renderApprovals(); }
        });
        actions.append(button);
      }
      item.append(actions);
    }
    return item;
  }));
  state.approvalCardsKey = cardsKey;
  }
  // Tick text only: preserve decision-button focus and partially filled forms.
  for (const { meta, approval } of state.approvalMetas) meta.textContent = approvalStatusText(approval);
  const actionable = pending.filter(a => a.conversationId === state.current?.id
    && a.missionId === state.mission?.missionId);
  byId("approval-attention").classList.toggle("hidden", actionable.length === 0);
  const attentionText = actionable.length ? `有 ${actionable.length} 项审批需要你处理。` : "";
  if (byId("approval-attention-text").textContent !== attentionText) byId("approval-attention-text").textContent = attentionText;
  byId("approval-attention-countdown").textContent = actionable.length ? approvalStatusText(actionable[0]) : "";
  byId("approval-summary").textContent = pending.length ? `${pending.length} 项等待确认` : "没有待确认请求";
  if (state.mission) {
    const visible = missionVisibleFacts(state.mission, state.approvals);
    byId("mission-approval").textContent = visible.approval;
  }
}

function conversationTitle(title) {
  return title === "New conversation" ? "新建对话" : title;
}

function showToast(message, error = false) {
  const toast = byId("toast");
  toast.textContent = message;
  toast.className = `toast show${error ? " error" : ""}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { toast.className = "toast"; }, 3_500);
}

function persistedAttachmentCard(attachment) {
  const card = document.createElement("div");
  card.className = "message-attachment";
  const icon = document.createElement("span");
  icon.className = "attachment-icon";
  icon.textContent = attachment.documentKind === "docx" ? "DOCX" : attachment.documentKind === "pdf" ? "PDF" : "FILE";
  const detail = document.createElement("span");
  detail.className = "attachment-detail";
  const name = document.createElement("strong");
  name.textContent = attachment.filename || "附件";
  const meta = document.createElement("small");
  const hash = attachment.sha256 ? `SHA-256 ${attachment.sha256.slice(0, 12)}…` : "";
  const preview = attachment.preview?.kind === "pdf"
    ? `${attachment.preview.pageCount || 0} 页安全文本预览`
    : attachment.preview?.kind === "docx"
      ? `${attachment.preview.paragraphCount} 段 · ${attachment.preview.tableCount} 表安全结构预览`
      : "";
  meta.textContent = [formatBytes(attachment.sizeBytes), hash, preview,
    attachment.status === "ready" ? "内容已验证" : attachment.status]
    .filter(Boolean).join(" · ");
  detail.append(name, meta);
  card.append(icon, detail);
  return card;
}

function renderConversationList() {
  const list = byId("conversation-list");
  list.replaceChildren();
  if (state.conversations.length === 0) {
    const empty = document.createElement("div");
    empty.className = "sidebar-empty";
    empty.textContent = state.query ? "没有匹配的对话。" : state.archived ? "暂无已归档对话。" : "还没有对话。";
    list.append(empty);
    return;
  }
  for (const conversation of state.conversations) {
    const button = document.createElement("button");
    button.className = `conversation-item${state.current?.id === conversation.id ? " active" : ""}`;
    button.dataset.id = conversation.id;
    const title = document.createElement("span");
    title.className = "conversation-item-title";
    title.textContent = conversationTitle(conversation.title);
    const meta = document.createElement("span");
    meta.className = "conversation-item-meta";
    meta.textContent = `${relativeTime(conversation.updatedAt)} · ${conversation.model}${conversation.resumable ? " · 可继续" : conversation.imported ? " · 已导入" : ""}`;
    button.append(title, meta);
    const mission = state.current?.id === conversation.id ? state.mission || conversation.mission : conversation.mission;
    if (mission && !["IDLE"].includes(mission.status)) {
      const marker = document.createElement("span");
      const stale = missionActivityAt(mission) === "STALE";
      const pendingApprovals = state.current?.id === conversation.id && pendingMissionApprovalCount(conversation.id, mission);
      marker.className = `conversation-mission ${stale ? "stale" : pendingApprovals ? "waiting_user" : mission.status.toLowerCase()}`;
      marker.textContent = stale ? "等待恢复" : pendingApprovals ? MISSION_LABELS.WAITING_USER
        : MISSION_LABELS[mission.status] || mission.status;
      button.append(marker);
    }
    button.addEventListener("click", () => openConversation(conversation.id));
    list.append(button);
  }
}

function messageElement(message, toolOutputs) {
  if (message.eventType === "SYSTEM_STATUS" && message.metadata?.code === "turn_completed") return null;
  const article = document.createElement("article");
  const kind = message.eventType.toLowerCase();
  article.className = `message ${kind === "user" ? "user" : kind === "assistant" ? "assistant" : kind === "error" ? "error" : kind === "system_status" ? "system" : "tool"}`;
  article.dataset.seq = String(message.seq);
  const label = document.createElement("div");
  label.className = "message-label";
  const labelName = message.eventType === "USER" ? "我" : message.eventType === "ASSISTANT" ? "智罗盘AI" : message.eventType === "TOOL_CALL" ? "工具调用" : message.eventType.replaceAll("_", " ");
  label.innerHTML = `<span>${escapeHtml(labelName)}</span><span class="time">${escapeHtml(new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</span>`;
  const body = document.createElement("div");
  body.className = "message-body";
  if (message.eventType === "TOOL_CALL") {
    const output = toolOutputs.get(message.id);
    const view = toolView(message, output, state.approvals);
    const card = document.createElement("section");
    card.className = `tool-card${view.failed ? " failed" : ""}`;
    card.dataset.itemId = message.itemId;
    const header = document.createElement("div");
    header.className = "tool-header";
    header.innerHTML = `<span class="tool-icon">$_</span><span class="tool-name">${escapeHtml(view.name)}</span><span class="tool-state">${escapeHtml(view.status)}</span>`;
    const command = document.createElement("pre");
    command.className = "tool-command";
    command.textContent = view.command;
    command.title = view.rawCommand;
    card.append(header, command);
    if (output) {
      const outputHeader = document.createElement("div");
      outputHeader.className = "tool-output-header";
      const outputLabel = document.createElement("span");
      outputLabel.textContent = `${view.outputLabel}${view.exitCode === null ? "" : ` · 退出代码 ${view.exitCode}`}`;
      const actions = document.createElement("span");
      actions.className = "tool-actions";
      const pre = document.createElement("pre");
      pre.className = "tool-output";
      pre.textContent = view.preview || "（无输出）";
      if (view.truncated) {
        const expand = document.createElement("button");
        expand.type = "button";
        expand.className = "tool-action";
        expand.textContent = "展开全部";
        expand.addEventListener("click", () => {
          const expanded = expand.dataset.expanded === "true";
          expand.dataset.expanded = String(!expanded);
          expand.textContent = expanded ? "展开全部" : "收起";
          pre.textContent = expanded ? view.preview : view.full;
        });
        actions.append(expand);
      }
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "tool-action";
      copy.textContent = "复制";
      copy.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(view.full); showToast("工具输出已复制。"); }
        catch { showToast("无法复制工具输出。", true); }
      });
      actions.append(copy);
      outputHeader.append(outputLabel, actions);
      card.append(outputHeader, pre);
    } else {
      const pending = document.createElement("div");
      pending.className = "tool-pending";
      pending.textContent = view.pendingText;
      card.append(pending);
    }
    body.append(card);
  } else if (message.eventType === "ARTIFACT") {
    const artifact = message.metadata;
    const card = document.createElement("section");
    card.className = `artifact-card ${artifact.status}${artifact.status === "ready" && !artifact.exists ? " missing" : ""}`;
    const icon = document.createElement("div");
    icon.className = "artifact-icon";
    icon.textContent = ({ markdown: "MD", pptx: "PPTX", docx: "DOCX", pdf: "PDF" })[artifact.type] || "FILE";
    const detail = document.createElement("div");
    detail.className = "artifact-detail";
    const name = document.createElement("div");
    name.className = "artifact-name";
    name.textContent = artifact.filename;
    const meta = document.createElement("div");
    meta.className = "artifact-meta";
    const size = artifact.sizeBytes ? `${(artifact.sizeBytes / 1024).toFixed(1)} KB` : "";
    const slides = artifact.slideCount ? `${artifact.slideCount} 页` : "";
    const pages = artifact.preview?.pageCount ? `${artifact.preview.pageCount} 页` : "";
    const structure = artifact.preview
      ? [`${artifact.preview.headingCount} 个标题`, `${artifact.preview.tableCount} 个表格`].join(" · ") : "";
    const sha = artifact.sha256 ? `SHA-256 ${artifact.sha256.slice(0, 12)}…` : "";
    const sources = artifact.sourceAttachmentIds?.length ? `${artifact.sourceAttachmentIds.length} 个来源附件` : "";
    const generatingLabel = artifact.type === "markdown" ? "正在生成可下载架构文档…"
      : artifact.type === "pptx" ? "正在生成可编辑演示文稿…"
        : `正在生成并独立验证 ${String(artifact.type).toUpperCase()} 文档…`;
    meta.textContent = artifact.status === "generating"
      ? [generatingLabel, sources]
        .filter(Boolean).join(" · ")
      : artifact.status === "verifying" ? ["正在验证产物…", sources].filter(Boolean).join(" · ")
        : artifact.status === "removed" ? ["文件已移除；登记与哈希保留供审计", sources].filter(Boolean).join(" · ")
      : artifact.status === "failed" ? [artifact.error || "生成失败", sources].filter(Boolean).join(" · ")
        : artifact.exists ? [slides || pages, structure, size, sha, sources].filter(Boolean).join(" · ") : "文件已被移动或删除";
    detail.append(name, meta);
    const actions = document.createElement("div");
    actions.className = "artifact-actions";
    const actionButton = (text, handler) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "artifact-action";
      button.textContent = text;
      button.disabled = artifact.status !== "ready" || !artifact.exists;
      button.addEventListener("click", handler);
      return button;
    };
    actions.append(actionButton("打开", async () => {
      try { await api(`/api/conversations/${artifact.conversationId}/artifacts/${artifact.id}/open`, { method: "POST", body: "{}" }); }
      catch (error) { showToast(error.message, true); void refreshCurrent(artifact.conversationId); }
    }));
    const download = document.createElement("a");
    download.className = `artifact-action${artifact.status !== "ready" || !artifact.exists ? " disabled" : ""}`;
    download.textContent = "下载 / 保存";
    download.href = artifact.status === "ready" && artifact.exists
      ? `/api/conversations/${artifact.conversationId}/artifacts/${artifact.id}/download`
      : "#";
    download.download = artifact.filename;
    if (artifact.status !== "ready" || !artifact.exists) download.addEventListener("click", event => event.preventDefault());
    actions.append(download);
    actions.append(actionButton("打开所在文件夹", async () => {
      try { await api(`/api/conversations/${artifact.conversationId}/artifacts/${artifact.id}/reveal`, { method: "POST", body: "{}" }); }
      catch (error) { showToast(error.message, true); void refreshCurrent(artifact.conversationId); }
    }));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "artifact-action";
    remove.textContent = "移除文件";
    remove.disabled = !["ready", "failed"].includes(artifact.status);
    remove.addEventListener("click", async () => {
      try {
        await api(`/api/conversations/${artifact.conversationId}/artifacts/${artifact.id}`, { method: "DELETE" });
        showToast("文件已移除，登记记录保留");
        void refreshCurrent(artifact.conversationId);
      } catch (error) { showToast(error.message, true); void refreshCurrent(artifact.conversationId); }
    });
    actions.append(remove);
    card.append(icon, detail, actions);
    body.append(card);
  } else if (message.eventType === "TOOL_OUTPUT") {
    return null;
  } else {
    // Localize the known status message without rewriting its durable evidence.
    const content = message.eventType === "SYSTEM_STATUS" && message.metadata?.code === "turn_stopped"
      && message.content === "Turn stopped by user." ? "本次执行已按你的请求停止。" : message.content;
    body.innerHTML = formatText(content);
    if (message.eventType === "USER" && Array.isArray(message.metadata?.attachments)
      && message.metadata.attachments.length > 0) {
      const attachments = document.createElement("div");
      attachments.className = "message-attachments";
      attachments.replaceChildren(...message.metadata.attachments.map(persistedAttachmentCard));
      body.append(attachments);
    }
  }
  article.append(label, body);
  return article;
}

function renderTimeline() {
  const timeline = byId("timeline");
  const scroller = byId("workspace-scroll");
  const followTail = state.timelineConversationId !== state.current?.id
    || scroller.scrollHeight - (scroller.scrollTop || 0) - (scroller.clientHeight || 0) < 96;
  state.timelineConversationId = state.current?.id;
  timeline.replaceChildren();
  if (state.messages.length === 0 && state.artifacts.length === 0) {
    const empty = emptyTemplate.cloneNode(true);
    empty.id = "empty-state";
    timeline.append(empty);
    bindSuggestions();
    return;
  }
  const outputs = pairToolMessages(state.messages);
  const artifactMessages = state.artifacts.map((artifact) => ({
    id: `artifact:${artifact.id}`,
    conversationId: artifact.conversationId,
    seq: Number.MAX_SAFE_INTEGER,
    eventType: "ARTIFACT",
    role: "artifact",
    content: artifact.filename,
    itemId: artifact.id,
    createdAt: artifact.createdAt,
    metadata: artifact,
  }));
  const timelineMessages = [...state.messages, ...artifactMessages]
    .sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime() || left.seq - right.seq);
  for (const message of timelineMessages) {
    const element = messageElement(message, outputs);
    if (element) timeline.append(element);
  }
  if (followTail) scroller.scrollTop = scroller.scrollHeight;
}

function renderCurrent() {
  const current = state.current;
  byId("conversation-title").textContent = conversationTitle(current?.title || "新建对话");
  byId("conversation-title").title = current?.title || "新建对话";
  byId("cwd").value = current?.cwd || state.bootstrap?.defaultCwd || "";
  byId("model").value = current?.model || "chatgpt-web/medium";
  const selectedModel = state.bootstrap?.models.find((model) => model.slug === (current?.model || "chatgpt-web/medium"));
  byId("effort").value = selectedModel?.defaultEffort || current?.effort || "medium";
  const directory = byId("cwd").value;
  const directoryName = directory.split(/[\\/]/).filter(Boolean).at(-1) || "选择工作目录";
  byId("session-context").textContent = `${directoryName} · ${selectedModel?.displayName || current?.model || "选择模型"}`;
  byId("session-context").title = directory;
  const durableStatus = current?.status || "idle";
  renderConversationStatus();
  const active = ["running", "stopping"].includes(durableStatus);
  byId("stop-turn").classList.toggle("hidden", !active);
  byId("send-turn").disabled = state.turnSubmitActive || !!state.turnSubmitUnknown || hasUnknownAttachmentUploads() || active || !current || current.status === "read_only";
  byId("prompt").disabled = !current || current.status === "read_only";
  byId("add-attachment").disabled = hasUnknownAttachmentUploads() || active || current?.status === "read_only";
  byId("archive-conversation").title = current?.archived ? "取消归档" : "归档";
  renderConversationList();
  renderMission();
  renderTimeline();
  renderComposerAttachments();
}

function abortPendingUploads() {
  for (const item of state.pendingAttachments) {
    if (item.status === "uploading") item.uploadCancelled = true;
    item.xhr?.abort();
  }
}

function hydrateAttachments(records, conversationId, preserveTransient = false) {
  state.attachments = records || [];
  const transient = preserveTransient
    ? state.pendingAttachments.filter(item => item.conversationId === conversationId
      && ["queued", "uploading", "failed", "unknown"].includes(item.status))
    : [];
  const durable = state.attachments.filter(item => !item.messageId).map(attachment => {
    const ready = attachment.status === "ready"
      && (!attachment.uploadRequestId || attachment.uploadState === "stored");
    return {
      localId: `server:${attachment.id}`,
      conversationId,
      id: attachment.id,
      uploadRequestId: attachment.uploadRequestId,
      uploadState: attachment.uploadState,
      filename: attachment.filename,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256,
      documentKind: attachment.documentKind,
      preview: attachment.preview,
      status: ready ? "ready" : "unknown",
      progress: ready ? 100 : 0,
      error: ready ? "" : "待核对：附件尚无已存储的确定回执。",
    };
  });
  state.pendingAttachments = [...transient, ...durable.filter(item =>
    !transient.some(existing => (existing.id && existing.id === item.id)
      || (existing.uploadRequestId && existing.uploadRequestId === item.uploadRequestId)))];
  for (const item of state.pendingAttachments) {
    if (item.status === "unknown" && !state.unknownAttachmentUploads.some(existing =>
      existing === item || (existing.id && existing.id === item.id))) state.unknownAttachmentUploads.push(item);
  }
}

async function loadConversations(selectFirst = false, preferredId = null) {
  const params = new URLSearchParams({ archived: String(state.archived) });
  if (state.query) params.set("q", state.query);
  const payload = await api(`/api/conversations?${params}`);
  state.conversations = payload.conversations;
  renderConversationList();
  if (selectFirst && !state.current && state.conversations[0]) {
    const preferred = state.conversations.find(conversation => conversation.id === preferredId) || state.conversations[0];
    await openConversation(preferred.id);
  }
}

let maintenanceRefreshActive = false;
async function refreshMaintenance() {
  if (maintenanceRefreshActive) return;
  maintenanceRefreshActive = true;
  try {
    const payload = await api("/api/maintenance");
    state.maintenance = payload.maintenance || null;
    renderMaintenance();
  } finally {
    maintenanceRefreshActive = false;
  }
}

async function openConversation(id, selection = {}) {
  state.conversationSelection = selection;
  const switching = Boolean(state.current?.id && state.current.id !== id);
  if (switching) abortPendingUploads();
  closeStream();
  const payload = await api(`/api/conversations/${id}`);
  if (state.conversationSelection !== selection) return null;
  state.current = payload.conversation;
  state.messages = payload.messages;
  state.artifacts = payload.artifacts || [];
  hydrateAttachments(payload.attachments, id, !switching);
  state.mission = payload.mission || null;
  state.approvals = payload.approvals || [];
  state.cwdExplicitlyEdited = false;
  renderCurrent();
  if (payload.cwdExists === false) showToast("原工作目录已不存在；新建对话时将自动选择有效目录。", false);
  openStream(id);
  closeSidebar();
  return payload.conversation;
}

function closeStream() {
  state.stream?.close();
  state.stream = null;
}

function openStream(id) {
  const after = state.messages.at(-1)?.seq || 0;
  const stream = new EventSource(`/api/conversations/${id}/events?after=${after}`);
  state.stream = stream;
  stream.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (state.current?.id !== id || state.messages.some((item) => item.id === message.id)) return;
    state.messages.push(message);
    renderTimeline();
    void refreshCurrent(id);
  });
  stream.addEventListener("mission", (event) => {
    if (state.current?.id !== id) return;
    const mission = JSON.parse(event.data);
    if (!missionSnapshotIsNewer(mission, state.mission)) return;
    state.mission = mission;
    renderMission();
    renderConversationStatus();
    renderConversationList();
    void loadConversations();
  });
  stream.addEventListener("artifact", (event) => {
    if (state.current?.id !== id) return;
    const artifact = JSON.parse(event.data);
    const index = state.artifacts.findIndex(item => item.id === artifact.id);
    if (index >= 0) state.artifacts[index] = artifact;
    else state.artifacts.push(artifact);
    renderTimeline();
  });
  stream.addEventListener("approval", (event) => {
    if (state.current?.id !== id) return;
    const approval = JSON.parse(event.data);
    const index = state.approvals.findIndex((item) => item.id === approval.id);
    if (index >= 0) {
      if (!approvalSnapshotIsNewer(approval, state.approvals[index])) return;
      state.approvals[index] = approval;
    } else state.approvals.push(approval);
    renderMission();
    renderConversationStatus();
    renderConversationList();
    renderTimeline();
  });
  stream.addEventListener("error", () => {
    if (state.current?.id === id) byId("health-label").textContent = "正在重新连接";
  });
}

async function refreshCurrent(id) {
  const payload = await api(`/api/conversations/${id}`);
  if (state.current?.id !== id) return;
  state.current = payload.conversation;
  state.messages = payload.messages;
  state.artifacts = payload.artifacts || [];
  hydrateAttachments(payload.attachments, id, true);
  state.mission = payload.mission || null;
  state.approvals = payload.approvals || [];
  renderCurrent();
  await loadConversations();
}

async function createConversation() {
  // Page selection ownership only; the server remains authoritative for creation.
  const selection = {};
  state.conversationSelection = selection;
  const cwd = state.cwdExplicitlyEdited ? byId("cwd").value.trim() : undefined;
  const payload = await api("/api/conversations", {
    method: "POST",
    body: JSON.stringify({ cwd, rememberCwd: false,
      model: byId("model").value || "chatgpt-web/medium", effort: byId("effort").value || "medium" }),
  });
  if (state.conversationSelection !== selection) return null;
  state.archived = false;
  byId("list-label").textContent = "最近";
  byId("archive-toggle").textContent = "已归档";
  await loadConversations();
  if (state.conversationSelection !== selection) return null;
  const conversation = await openConversation(payload.conversation.id, selection);
  if (!conversation || state.conversationSelection !== selection) return null;
  if (payload.cwdResolution?.fallbackUsed) {
    showToast(`原工作目录已不存在，已切换到：${payload.conversation.cwd}`, false);
  }
  byId("prompt").focus();
  return conversation;
}

async function ensureConversation() {
  if (state.current) return state.current;
  const conversation = await createConversation();
  if (!conversation || state.current?.id !== conversation.id) {
    throw new Error("对话选择已改变，请核对当前对话；原操作未继续。");
  }
  return conversation;
}

async function persistPendingCwdBeforeTurn(conversation) {
  if (!state.cwdExplicitlyEdited) return conversation;
  const payload = await api(`/api/conversations/${conversation.id}`, {
    method: "PATCH",
    body: JSON.stringify({ cwd: byId("cwd").value.trim(), rememberCwd: true }),
  });
  if (state.current?.id === conversation.id) {
    state.current = payload.conversation;
    state.cwdExplicitlyEdited = false;
  }
  return payload.conversation;
}

async function sendTurn(promptOverride) {
  if (hasUnknownAttachmentUploads()) {
    showToast(UPLOAD_UNKNOWN_NOTICE, true);
    return;
  }
  if (state.turnSubmitUnknown) {
    showToast(SUBMISSION_UNKNOWN_NOTICE, true);
    return;
  }
  if (state.turnSubmitActive) return;
  const input = byId("prompt");
  const prompt = (promptOverride ?? input.value).trim();
  if (!prompt) return;
  if (state.pendingAttachments.some(item => item.status === "queued" || item.status === "uploading")) {
    showToast("请等待附件上传完成。", true);
    return;
  }
  if (state.pendingAttachments.some(item => item.status === "failed")) {
    showToast("请重试或移除上传失败的附件。", true);
    return;
  }
  state.turnSubmitActive = true;
  byId("send-turn").disabled = true;
  let submitted = null;
  try {
    let conversation = await ensureConversation();
    if (state.current?.id !== conversation.id) throw new Error("对话已切换，原消息未发送；当前草稿未改动。");
    conversation = await persistPendingCwdBeforeTurn(conversation);
    if (state.current?.id !== conversation.id) throw new Error("对话已切换，原消息未发送；当前草稿未改动。");
    if (hasUnknownAttachmentUploads()) throw new Error(UPLOAD_UNKNOWN_NOTICE);
    input.value = "";
    resizeComposer();
    const attachmentIds = state.pendingAttachments.filter(item => item.status === "ready").map(item => item.id);
    submitted = { conversationId: conversation.id, prompt, attachmentIds };
    const payload = await api(`/api/conversations/${conversation.id}/turns`, {
      method: "POST", body: JSON.stringify({ prompt, attachmentIds }),
    });
    if (typeof payload?.userMessage?.id !== "string" || !payload.userMessage.id) {
      throw new Error("提交回执缺少已保存的消息标识");
    }
    // The user may have selected another conversation while this POST was in flight.
    // Its view is not the target of this acknowledgement; the original is reloaded normally.
    if (state.current?.id === conversation.id) {
      if (!state.messages.some((message) => message.id === payload.userMessage.id)) state.messages.push(payload.userMessage);
      state.pendingAttachments = [];
      byId("attachment-input").value = "";
      state.current.status = "running";
      renderCurrent();
    }
    try {
      await loadConversations();
    } catch (error) {
      showToast(`消息已发送，但对话列表刷新失败：${error.message}`, true);
    }
  } catch (error) {
    // Only these route/manager validations are proven to reject before USER persistence.
    // An HTTP error alone (including 5xx) is not proof that dispatch did not happen.
    const rejectedBeforeWrite = (error.httpStatus === 413 && error.code === "body_too_large") ||
      (error.httpStatus >= 400 && error.httpStatus < 500 && [
      "invalid_prompt", "ambiguous_artifact_type", "archived", "transcript_read_only",
      "invalid_attachment_selection", "workbench_stopping", "chatgpt_browser_not_ready",
    ].includes(error.code));
    if (submitted && !rejectedBeforeWrite) {
      // A page admission fence only, not durable/cross-page idempotency or settlement.
      // Do not clear it on idle snapshots, matching text, timeouts or SSE reconnects.
      state.turnSubmitUnknown = { ...submitted, error: error.message };
      showToast(`${SUBMISSION_UNKNOWN_NOTICE} ${error.message}`, true);
    } else if (!submitted) {
      // Preparation has not cleared the composer or sent a turn. Keep its current draft.
      showToast(error.message, true);
    } else if (state.current?.id === submitted.conversationId) {
      input.value = prompt;
      resizeComposer();
      showToast(error.message, true);
    } else {
      showToast(`原对话提交被拒绝，未改动当前草稿：${error.message}`, true);
    }
  } finally {
    state.turnSubmitActive = false;
    renderComposerAttachments();
  }
}

function matchesUploadReceipt(record, item, phase) {
  return record && typeof record.id === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.id)
    && (!item.id || item.id === record.id)
    && record.conversationId === item.conversationId
    && record.uploadRequestId === item.uploadRequestId
    && record.filename === item.filename && record.sizeBytes === item.sizeBytes && record.sha256 === item.sha256
    && record.uploadState === phase && record.status === (phase === "stored" ? "ready" : "failed")
    && (phase === "stored" || record.mimeType === item.mimeType);
}

async function uploadAttachment(item) {
  if (hasUnknownAttachmentUploads() || !item.file || item.reservationStarted
    || !state.pendingAttachments.includes(item) || !["queued", "failed"].includes(item.status)) return;
  const selection = state.conversationSelection;
  item.status = "uploading";
  item.progress = 0;
  item.error = "";
  item.uploadCancelled = false;
  const finish = (status, error = "") => {
    item.xhr = null;
    item.status = status;
    item.error = error;
    // Preserve this exact request after any uncertain reservation/byte receipt.
    if (status === "unknown" && !state.unknownAttachmentUploads.includes(item)) state.unknownAttachmentUploads.push(item);
    renderComposerAttachments();
  };
  renderComposerAttachments();
  try {
    if (item.file.size <= 0 || item.file.size > 8 * 1024 * 1024) throw new Error("附件须为非空文件且不超过 8 MB。");
    item.uploadRequestId ||= crypto.randomUUID();
    item.filename = item.filename.normalize("NFC").trim();
    item.mimeType = item.file.type?.trim() || "text/plain";
    const bytes = await item.file.arrayBuffer();
    if (bytes.byteLength !== item.sizeBytes) throw new Error("附件字节数与所选文件不一致。");
    item.sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map(value => value.toString(16).padStart(2, "0")).join("");
    const stillSelected = () => !item.uploadCancelled && state.pendingAttachments.includes(item)
      && state.conversationSelection === selection && state.current?.id === item.conversationId;
    if (!stillSelected() || hasUnknownAttachmentUploads()) throw new Error("对话选择或上传状态已改变；未发送附件字节。");
    // This flag is set before dispatch and never reset by failure or snapshots.
    item.reservationStarted = true;
    const reservation = await api(`/api/conversations/${item.conversationId}/attachment-uploads`, {
      method: "POST", body: JSON.stringify({
        uploadRequestId: item.uploadRequestId, filename: item.filename, mimeType: item.mimeType,
        sizeBytes: item.sizeBytes, sha256: item.sha256,
      }),
    });
    if (!matchesUploadReceipt(reservation.attachment, item, "reserved")) throw new Error("附件预登记回执与原请求不一致。");
    item.id = reservation.attachment.id;
    if (!stillSelected() || hasUnknownAttachmentUploads()) throw new Error("登记后对话选择或上传状态已改变；未发送附件字节。");
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      item.xhr = xhr;
      xhr.open("POST", `/api/conversations/${item.conversationId}/attachments`);
      xhr.withCredentials = true;
      xhr.setRequestHeader("x-workbench-csrf", csrf);
      xhr.setRequestHeader("x-workbench-upload-request", item.uploadRequestId);
      xhr.upload.addEventListener("progress", (event) => {
        if (!event.lengthComputable) return;
        item.progress = Math.min(99, Math.round((event.loaded / event.total) * 100));
        renderComposerAttachments();
      });
      let finished = false;
      const complete = (status, error = "") => {
        if (finished) return;
        finished = true;
        finish(status, error);
        resolve();
      };
      xhr.addEventListener("load", () => {
        if (finished) return;
        let payload = {};
        try { payload = JSON.parse(xhr.responseText || "{}"); } catch {}
        if (xhr.status < 200 || xhr.status >= 300 || !matchesUploadReceipt(payload.attachment, item, "stored")) {
          complete("unknown", payload.error?.message || "上传回执缺失或与原预登记不一致。");
          return;
        }
        Object.assign(item, payload.attachment, { progress: 100 });
        complete("ready");
      });
      xhr.addEventListener("error", () => complete("unknown", "连接中断，无法确认附件是否已保存。"));
      xhr.addEventListener("abort", () => complete("unknown", "已停止客户端上传，无法确认服务端是否已保存。"));
      const form = new FormData();
      // Empty File.type otherwise becomes application/octet-stream in multipart.
      form.set("file", item.file.slice(0, item.file.size, item.mimeType), item.filename);
      xhr.send(form);
      renderComposerAttachments();
    });
  } catch (error) {
    finish(item.reservationStarted ? "unknown" : "failed", error.message);
  }
}

async function queueAttachments(fileList) {
  if (hasUnknownAttachmentUploads()) return showToast(UPLOAD_UNKNOWN_NOTICE, true);
  const files = [...fileList];
  // Consume this selection now; a late batch must not clear a later file choice.
  byId("attachment-input").value = "";
  if (files.length === 0) return;
  const available = Math.max(0, 10 - state.pendingAttachments.length);
  if (available === 0) return showToast("每个 Turn 最多添加 10 个附件。", true);
  if (files.length > available) showToast(`只添加前 ${available} 个附件；每个 Turn 最多 10 个。`, true);
  try {
    const pendingConversation = ensureConversation();
    const selection = state.conversationSelection;
    const conversation = await pendingConversation;
    if (state.conversationSelection !== selection || state.current?.id !== conversation.id) {
      throw new Error("对话选择已改变；附件未上传，请核对目标对话。");
    }
    const queued = files.slice(0, available).map((file, index) => ({
      localId: `${Date.now()}-${index}-${Math.random().toString(16).slice(2)}`,
      conversationId: conversation.id,
      file,
      filename: file.name,
      sizeBytes: file.size,
      status: "queued",
      progress: 0,
      error: "",
      xhr: null,
    }));
    state.pendingAttachments.push(...queued);
    renderComposerAttachments();
    for (const item of queued) {
      if (state.conversationSelection !== selection || state.current?.id !== conversation.id) {
        // An aborted XHR settles only that item, not permission to start the next.
        for (const pending of queued) {
          if (pending.status !== "queued") continue;
          pending.status = "failed";
          pending.error = "对话选择已改变；附件未上传，请核对目标对话。";
        }
        renderComposerAttachments();
        break;
      }
      await uploadAttachment(item);
    }
  } catch (error) {
    showToast(error.message, true);
  }
}

async function removePendingAttachment(item) {
  if (item.status === "uploading") {
    item.uploadCancelled = true;
    item.xhr?.abort();
    return;
  }
  if (hasUnknownAttachmentUploads()) return showToast(UPLOAD_UNKNOWN_NOTICE, true);
  if (item.uploadRequestId && item.id) return showToast("附件请求记录需保留，暂不支持移除。", true);
  try {
    if (item.id) await api(`/api/conversations/${item.conversationId}/attachments/${item.id}`, { method: "DELETE" });
    state.pendingAttachments = state.pendingAttachments.filter(candidate => candidate !== item);
    state.attachments = state.attachments.filter(candidate => candidate.id !== item.id);
    renderComposerAttachments();
  } catch (error) { showToast(error.message, true); }
}

function renderComposerAttachments() {
  const container = byId("composer-attachments");
  container.classList.toggle("hidden", state.pendingAttachments.length === 0);
  container.replaceChildren(...state.pendingAttachments.map(item => {
    const card = document.createElement("div");
    card.className = `composer-attachment ${item.status}`;
    const detail = document.createElement("div");
    detail.className = "attachment-detail";
    const name = document.createElement("strong");
    name.textContent = item.filename;
    const meta = document.createElement("small");
    const status = item.status === "queued" ? "等待上传" : item.status === "uploading" ? `上传 ${item.progress}%`
      : item.status === "ready" ? `就绪${item.sha256 ? ` · SHA-256 ${item.sha256.slice(0, 10)}…` : ""}`
        : item.error || "上传失败";
    meta.textContent = `${formatBytes(item.sizeBytes)} · ${status}`;
    detail.append(name, meta);
    const action = document.createElement("button");
    action.type = "button";
    action.className = "attachment-action";
    action.disabled = (hasUnknownAttachmentUploads() || !!(item.uploadRequestId && item.id)) && item.status !== "uploading";
    if (item.status === "failed" && item.file) {
      action.textContent = "重试";
      action.addEventListener("click", () => void uploadAttachment(item));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attachment-action";
      remove.disabled = hasUnknownAttachmentUploads();
      remove.textContent = "移除";
      remove.addEventListener("click", () => void removePendingAttachment(item));
      card.append(detail, action, remove);
    } else {
      action.textContent = item.status === "unknown" ? "待核对" : item.status === "uploading" ? "取消"
        : item.uploadRequestId && item.id ? "保留记录" : "移除";
      action.addEventListener("click", () => void removePendingAttachment(item));
      card.append(detail, action);
    }
    if (item.status === "uploading") {
      const progress = document.createElement("span");
      progress.className = "attachment-progress";
      progress.style.setProperty("--progress", `${item.progress}%`);
      card.append(progress);
    }
    return card;
  }));
  const current = state.current;
  const active = ["running", "stopping"].includes(current?.status);
  const blocked = state.pendingAttachments.some(item => item.status !== "ready");
  const unknownUpload = hasUnknownAttachmentUploads();
  byId("submission-notice").textContent = [state.turnSubmitUnknown ? SUBMISSION_UNKNOWN_NOTICE : "",
    unknownUpload ? UPLOAD_UNKNOWN_NOTICE : ""].filter(Boolean).join(" ");
  byId("submission-notice").classList.toggle("hidden", !state.turnSubmitUnknown && !unknownUpload);
  byId("add-attachment").disabled = unknownUpload || active || current?.status === "read_only";
  byId("send-turn").disabled = state.turnSubmitActive || !!state.turnSubmitUnknown || unknownUpload || active || !current || current.status === "read_only" || blocked;
}

async function saveSettings() {
  if (!state.current) return createConversation();
  try {
    const settings = { model: byId("model").value, effort: byId("effort").value };
    if (state.cwdExplicitlyEdited) {
      settings.cwd = byId("cwd").value;
      settings.rememberCwd = true;
    }
    const payload = await api(`/api/conversations/${state.current.id}`, {
      method: "PATCH",
      body: JSON.stringify(settings),
    });
    state.current = payload.conversation;
    state.cwdExplicitlyEdited = false;
    renderCurrent();
    await loadConversations();
    showToast("对话设置已更新。");
  } catch (error) { showToast(error.message, true); }
}

function resizeComposer() {
  const input = byId("prompt");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

function bindSuggestions() {
  document.querySelectorAll(".suggestion").forEach((button) => {
    button.addEventListener("click", () => sendTurn(button.dataset.prompt));
  });
}

async function init() {
  renderComposerAttachments();
  try {
    state.bootstrap = await api("/api/bootstrap");
    const unresolved = state.bootstrap.unsettledAttachmentUploadCount;
    if (!Number.isSafeInteger(unresolved) || unresolved < 0) throw new Error("附件未结算状态不可确认，暂不接受发送或上传。");
    state.unsettledAttachmentUploadCount = unresolved;
    state.maintenance = state.bootstrap.maintenance || null;
    renderMaintenance();
    for (const model of state.bootstrap.models) {
      const effortLabel = ({ low: "Instant", medium: "Medium", high: "High", xhigh: "Extra High", ultra: "Pro" })[model.defaultEffort] || model.defaultEffort;
      const backendLabel = model.backendModelId === "gpt-5.5" ? "GPT-5.5" : "GPT-5.6 Sol";
      byId("model").append(new Option(`${backendLabel} · ${effortLabel}`, model.slug));
    }
    byId("cwd").value = state.bootstrap.defaultCwd;
    state.cwdExplicitlyEdited = false;
    byId("model").value = "chatgpt-web/medium";
    byId("effort").value = "medium";
    const healthy = state.bootstrap.health.status === "ok";
    byId("health-dot").className = `status-dot ${healthy ? "ok" : "error"}`;
    byId("health-label").textContent = healthy ? "工作台已就绪" : "AI 服务：CLI 不可用";
    byId("health-detail").textContent = `127.0.0.1:${state.bootstrap.port} · v${state.bootstrap.version}`;
    await loadConversations(true, state.bootstrap.activeConversationId);
    renderCurrent();
  } catch (error) {
    byId("health-dot").className = "status-dot error";
    byId("health-label").textContent = "AI 服务：不可用";
    renderComposerAttachments();
    showToast(error.message, true);
  }
}

byId("new-conversation").addEventListener("click", () => createConversation().catch((error) => showToast(error.message, true)));
byId("composer").addEventListener("submit", (event) => { event.preventDefault(); void sendTurn(); });
byId("add-attachment").addEventListener("click", () => byId("attachment-input").click());
byId("attachment-input").addEventListener("change", (event) => void queueAttachments(event.target.files));
for (const eventName of ["dragenter", "dragover"]) {
  byId("composer").addEventListener(eventName, (event) => {
    event.preventDefault();
    if (!byId("add-attachment").disabled) byId("composer").classList.add("drag-active");
  });
}
for (const eventName of ["dragleave", "drop"]) {
  byId("composer").addEventListener(eventName, (event) => {
    event.preventDefault();
    byId("composer").classList.remove("drag-active");
    if (eventName === "drop" && !byId("add-attachment").disabled) void queueAttachments(event.dataTransfer.files);
  });
}
byId("prompt").addEventListener("input", resizeComposer);
byId("prompt").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void sendTurn(); }
});
byId("save-settings").addEventListener("click", () => void saveSettings());
byId("pause-mission").addEventListener("click", async () => {
  if (!state.current) return;
  const button = byId("pause-mission");
  button.disabled = true;
  button.textContent = "正在提交…";
  try {
    const payload = await api(`/api/conversations/${state.current.id}/mission/pause`, { method: "POST", body: "{}" });
    if (payload.accepted !== true || payload.missionId !== state.mission?.missionId) {
      throw new Error("暂停请求未被当前 Mission 接受");
    }
    state.mission = payload.mission;
    renderMission();
    showToast(payload.expectedTransition === "PAUSED"
      ? "任务已在安全检查点暂停。"
      : "暂停请求已提交，等待当前操作到达安全检查点。");
  } catch (error) {
    showToast(`暂停任务失败：${error.message}`, true);
    button.disabled = false;
    button.textContent = "暂停任务";
  }
});
byId("resume-mission").addEventListener("click", async () => {
  if (!state.current) return;
  try {
    const payload = await api(`/api/conversations/${state.current.id}/mission/resume`, { method: "POST", body: "{}" });
    state.mission = payload.mission; renderMission();
  } catch (error) { showToast(error.message, true); }
});
byId("mission-details-toggle").addEventListener("click", () => {
  const details = byId("mission-details");
  details.classList.toggle("hidden");
  const expanded = !details.classList.contains("hidden");
  byId("mission-control").classList.toggle("mission-collapsed", !expanded);
  byId("mission-details-toggle").textContent = expanded ? "收起" : "展开";
  byId("mission-details-toggle").setAttribute("aria-label", expanded ? "收起任务详情" : "展开任务详情");
  byId("mission-details-toggle").setAttribute("aria-expanded", String(expanded));
});
byId("cwd").addEventListener("input", () => { state.cwdExplicitlyEdited = true; });
byId("model").addEventListener("change", () => {
  const selected = state.bootstrap?.models.find((model) => model.slug === byId("model").value);
  if (selected?.defaultEffort) byId("effort").value = selected.defaultEffort;
});
byId("stop-turn").addEventListener("click", async () => {
  if (!state.current) return;
  try {
    await api(`/api/conversations/${state.current.id}/stop`, { method: "POST", body: "{}" });
    state.current.status = "stopping";
    renderCurrent();
  } catch (error) { showToast(error.message, true); }
});
byId("rename-conversation").addEventListener("click", async () => {
  if (!state.current) return;
  const title = window.prompt("对话标题", state.current.title)?.trim();
  if (!title) return;
  try {
    state.current = (await api(`/api/conversations/${state.current.id}`, { method: "PATCH", body: JSON.stringify({ title }) })).conversation;
    renderCurrent(); await loadConversations();
  } catch (error) { showToast(error.message, true); }
});
byId("archive-conversation").addEventListener("click", async () => {
  if (!state.current) return;
  try {
    await api(`/api/conversations/${state.current.id}`, { method: "PATCH", body: JSON.stringify({ archived: !state.current.archived }) });
    abortPendingUploads(); closeStream(); state.current = null; state.messages = []; state.artifacts = [];
    state.attachments = []; state.pendingAttachments = []; state.mission = null; state.approvals = []; renderCurrent(); await loadConversations(true);
  } catch (error) { showToast(error.message, true); }
});
byId("delete-conversation").addEventListener("click", async () => {
  if (!state.current || !window.confirm(`删除“${state.current.title}”？这会删除本地历史副本，但不会删除 Codex rollout。`)) return;
  try {
    await api(`/api/conversations/${state.current.id}`, { method: "DELETE", body: "{}" });
    abortPendingUploads(); closeStream(); state.current = null; state.messages = []; state.artifacts = [];
    state.attachments = []; state.pendingAttachments = []; state.mission = null; state.approvals = []; renderCurrent(); await loadConversations(true);
  } catch (error) { showToast(error.message, true); }
});
let searchTimer;
byId("search").addEventListener("input", (event) => {
  state.query = event.target.value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void loadConversations(), 180);
});
byId("archive-toggle").addEventListener("click", async () => {
  state.archived = !state.archived;
  abortPendingUploads(); state.current = null; state.messages = []; state.artifacts = [];
  state.attachments = []; state.pendingAttachments = []; state.mission = null; state.approvals = []; closeStream();
  byId("list-label").textContent = state.archived ? "已归档" : "最近";
  byId("archive-toggle").textContent = state.archived ? "最近" : "已归档";
  renderCurrent(); await loadConversations(true);
});
byId("import-history").addEventListener("click", async () => {
  try {
    const result = await api("/api/import", { method: "POST", body: "{}" });
    showToast(`已导入 ${result.conversations} 个对话和 ${result.messages} 条事件。`);
    await loadConversations(!state.current);
  } catch (error) { showToast(error.message, true); }
});
function closeSidebar() {
  byId("sidebar-toggle").closest(".sidebar").classList.remove("open");
  byId("open-sidebar").setAttribute("aria-expanded", "false");
}
byId("open-sidebar").addEventListener("click", () => {
  byId("sidebar-toggle").closest(".sidebar").classList.add("open");
  byId("open-sidebar").setAttribute("aria-expanded", "true");
  byId("search").focus();
});
byId("sidebar-toggle").addEventListener("click", closeSidebar);
byId("sidebar-backdrop").addEventListener("click", closeSidebar);
window.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    closeSidebar();
    document.querySelector(".conversation-menu").open = false;
  }
});
window.addEventListener("beforeunload", () => { abortPendingUploads(); closeStream(); });
byId("view-approvals").addEventListener("click", () => {
  byId("approval-panel").scrollIntoView({ block: "start", behavior: "smooth" });
  byId("approval-panel").focus({ preventScroll: true });
});
setInterval(() => {
  if (state.mission) {
    renderMission();
    renderConversationStatus();
  }
}, 1_000);
setInterval(() => {
  if (state.maintenance) renderMaintenance();
  void refreshMaintenance().catch(() => {});
}, 5_000);

void init();

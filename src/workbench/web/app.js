const csrf = document.querySelector('meta[name="workbench-csrf"]').content;
const byId = (id) => document.getElementById(id);
const emptyTemplate = document.getElementById("empty-state").cloneNode(true);
const state = {
  bootstrap: null,
  conversations: [],
  current: null,
  messages: [],
  archived: false,
  query: "",
  stream: null,
  toastTimer: null,
};

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body !== undefined) headers.set("content-type", "application/json");
  if ((options.method || "GET") !== "GET") headers.set("x-workbench-csrf", csrf);
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error?.message || `Request failed (${response.status})`);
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

function relativeTime(value) {
  const delta = Date.now() - new Date(value).getTime();
  if (delta < 60_000) return "now";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h`;
  return new Date(value).toLocaleDateString([], { month: "short", day: "numeric" });
}

function showToast(message, error = false) {
  const toast = byId("toast");
  toast.textContent = message;
  toast.className = `toast show${error ? " error" : ""}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { toast.className = "toast"; }, 3_500);
}

function renderConversationList() {
  const list = byId("conversation-list");
  list.replaceChildren();
  if (state.conversations.length === 0) {
    const empty = document.createElement("div");
    empty.className = "sidebar-empty";
    empty.textContent = state.query ? "No matching conversations." : state.archived ? "No archived conversations." : "No conversations yet.";
    list.append(empty);
    return;
  }
  for (const conversation of state.conversations) {
    const button = document.createElement("button");
    button.className = `conversation-item${state.current?.id === conversation.id ? " active" : ""}`;
    button.dataset.id = conversation.id;
    const title = document.createElement("span");
    title.className = "conversation-item-title";
    title.textContent = conversation.title;
    const meta = document.createElement("span");
    meta.className = "conversation-item-meta";
    meta.textContent = `${relativeTime(conversation.updatedAt)} · ${conversation.model.replace("chatgpt-web/", "")}${conversation.resumable ? " · resumable" : conversation.imported ? " · transcript" : ""}`;
    button.append(title, meta);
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
  const labelName = message.eventType === "USER" ? "You" : message.eventType === "ASSISTANT" ? "Codex" : message.eventType.replaceAll("_", " ");
  label.innerHTML = `<span>${escapeHtml(labelName)}</span><span class="time">${escapeHtml(new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</span>`;
  const body = document.createElement("div");
  body.className = "message-body";
  if (message.eventType === "TOOL_CALL") {
    const output = toolOutputs.get(message.itemId);
    const details = document.createElement("details");
    details.className = "tool-card";
    details.open = !output;
    const status = output?.metadata?.status || message.metadata?.status || "running";
    details.innerHTML = `<summary><span class="tool-icon">$_</span><span class="tool-title">${escapeHtml(message.content)}</span><span class="tool-state">${escapeHtml(status)}</span></summary>`;
    if (output) {
      const pre = document.createElement("pre");
      pre.className = "tool-output";
      pre.textContent = output.content || "[no output]";
      details.append(pre);
    }
    body.append(details);
  } else if (message.eventType === "TOOL_OUTPUT") {
    return null;
  } else {
    body.innerHTML = formatText(message.content);
  }
  article.append(label, body);
  return article;
}

function renderTimeline() {
  const timeline = byId("timeline");
  timeline.replaceChildren();
  if (state.messages.length === 0) {
    const empty = emptyTemplate.cloneNode(true);
    empty.id = "empty-state";
    timeline.append(empty);
    bindSuggestions();
    return;
  }
  const outputs = new Map(state.messages.filter((message) => message.eventType === "TOOL_OUTPUT").map((message) => [message.itemId, message]));
  for (const message of state.messages) {
    const element = messageElement(message, outputs);
    if (element) timeline.append(element);
  }
  timeline.scrollTop = timeline.scrollHeight;
}

function renderCurrent() {
  const current = state.current;
  byId("conversation-title").textContent = current?.title || "New task";
  byId("cwd").value = current?.cwd || state.bootstrap?.defaultCwd || "";
  byId("model").value = current?.model || "chatgpt-web/medium";
  byId("effort").value = current?.effort || "high";
  const status = current?.status || "idle";
  const pill = byId("conversation-status");
  pill.textContent = status.replaceAll("_", " ");
  pill.className = `status-pill ${status}`;
  const active = ["running", "stopping"].includes(status);
  byId("stop-turn").classList.toggle("hidden", !active);
  byId("send-turn").disabled = active || !current || current.status === "read_only";
  byId("prompt").disabled = !current || current.status === "read_only";
  byId("archive-conversation").title = current?.archived ? "Unarchive" : "Archive";
  renderConversationList();
  renderTimeline();
}

async function loadConversations(selectFirst = false) {
  const params = new URLSearchParams({ archived: String(state.archived) });
  if (state.query) params.set("q", state.query);
  const payload = await api(`/api/conversations?${params}`);
  state.conversations = payload.conversations;
  renderConversationList();
  if (selectFirst && !state.current && state.conversations[0]) await openConversation(state.conversations[0].id);
}

async function openConversation(id) {
  closeStream();
  const payload = await api(`/api/conversations/${id}`);
  state.current = payload.conversation;
  state.messages = payload.messages;
  renderCurrent();
  openStream(id);
  byId("sidebar-toggle").closest(".sidebar").classList.remove("open");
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
  stream.addEventListener("error", () => {
    if (state.current?.id === id) byId("health-label").textContent = "Reconnecting";
  });
}

async function refreshCurrent(id) {
  const payload = await api(`/api/conversations/${id}`);
  if (state.current?.id !== id) return;
  state.current = payload.conversation;
  renderCurrent();
  await loadConversations();
}

async function createConversation() {
  const cwd = byId("cwd").value.trim() || state.bootstrap.defaultCwd;
  const payload = await api("/api/conversations", {
    method: "POST",
    body: JSON.stringify({ cwd, model: byId("model").value || "chatgpt-web/medium", effort: byId("effort").value || "high" }),
  });
  state.archived = false;
  byId("list-label").textContent = "Recent";
  byId("archive-toggle").textContent = "Archived";
  await loadConversations();
  await openConversation(payload.conversation.id);
  byId("prompt").focus();
}

async function ensureConversation() {
  if (state.current) return state.current;
  await createConversation();
  return state.current;
}

async function sendTurn(promptOverride) {
  const input = byId("prompt");
  const prompt = (promptOverride ?? input.value).trim();
  if (!prompt) return;
  const conversation = await ensureConversation();
  input.value = "";
  resizeComposer();
  try {
    const payload = await api(`/api/conversations/${conversation.id}/turns`, { method: "POST", body: JSON.stringify({ prompt }) });
    if (!state.messages.some((message) => message.id === payload.userMessage.id)) state.messages.push(payload.userMessage);
    state.current.status = "running";
    renderCurrent();
    await loadConversations();
  } catch (error) {
    input.value = prompt;
    resizeComposer();
    showToast(error.message, true);
  }
}

async function saveSettings() {
  if (!state.current) return createConversation();
  try {
    const payload = await api(`/api/conversations/${state.current.id}`, {
      method: "PATCH",
      body: JSON.stringify({ cwd: byId("cwd").value, model: byId("model").value, effort: byId("effort").value }),
    });
    state.current = payload.conversation;
    renderCurrent();
    await loadConversations();
    showToast("Conversation settings updated.");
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
  try {
    state.bootstrap = await api("/api/bootstrap");
    for (const model of state.bootstrap.models) byId("model").append(new Option(model.slug.replace("chatgpt-web/", ""), model.slug));
    for (const effort of state.bootstrap.efforts) byId("effort").append(new Option(effort, effort));
    byId("cwd").value = state.bootstrap.defaultCwd;
    byId("model").value = "chatgpt-web/medium";
    byId("effort").value = "high";
    const healthy = state.bootstrap.health.status === "ok";
    byId("health-dot").className = `status-dot ${healthy ? "ok" : "error"}`;
    byId("health-label").textContent = healthy ? "Workbench ready" : "CLI unavailable";
    byId("health-detail").textContent = `127.0.0.1:${state.bootstrap.port} · v${state.bootstrap.version}`;
    await loadConversations(true);
    renderCurrent();
  } catch (error) {
    byId("health-dot").className = "status-dot error";
    byId("health-label").textContent = "Workbench unavailable";
    showToast(error.message, true);
  }
}

byId("new-conversation").addEventListener("click", () => createConversation().catch((error) => showToast(error.message, true)));
byId("composer").addEventListener("submit", (event) => { event.preventDefault(); void sendTurn(); });
byId("prompt").addEventListener("input", resizeComposer);
byId("prompt").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void sendTurn(); }
});
byId("save-settings").addEventListener("click", () => void saveSettings());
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
  const title = window.prompt("Conversation title", state.current.title)?.trim();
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
    closeStream(); state.current = null; state.messages = []; renderCurrent(); await loadConversations(true);
  } catch (error) { showToast(error.message, true); }
});
byId("delete-conversation").addEventListener("click", async () => {
  if (!state.current || !window.confirm(`Delete “${state.current.title}”? This removes the Workbench copy, not the Codex rollout.`)) return;
  try {
    await api(`/api/conversations/${state.current.id}`, { method: "DELETE", body: "{}" });
    closeStream(); state.current = null; state.messages = []; renderCurrent(); await loadConversations(true);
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
  state.current = null; state.messages = []; closeStream();
  byId("list-label").textContent = state.archived ? "Archived" : "Recent";
  byId("archive-toggle").textContent = state.archived ? "Recent" : "Archived";
  renderCurrent(); await loadConversations(true);
});
byId("import-history").addEventListener("click", async () => {
  try {
    const result = await api("/api/import", { method: "POST", body: "{}" });
    showToast(`Imported ${result.conversations} conversations and ${result.messages} events.`);
    await loadConversations(!state.current);
  } catch (error) { showToast(error.message, true); }
});
byId("open-sidebar").addEventListener("click", () => document.querySelector(".sidebar").classList.add("open"));
byId("sidebar-toggle").addEventListener("click", () => document.querySelector(".sidebar").classList.remove("open"));
window.addEventListener("beforeunload", closeStream);

void init();

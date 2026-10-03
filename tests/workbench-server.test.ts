import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { launchWorkbench, type WorkbenchServerHandle, type WorkbenchServerOptions } from "../src/workbench/server";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner } from "../src/workbench/types";
import { missionSnapshotIsNewer } from "../src/workbench/web/mission-state.js";
import { DOCX_MIME, PDF_MIME } from "../src/documents/safe-document";

const handles: WorkbenchServerHandle[] = [];
const paths: string[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function startHarness(turnAdmissionCheck?: WorkbenchServerOptions["turnAdmissionCheck"]) {
  const root = mkdtempSync(join(tmpdir(), "cww-http-"));
  paths.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const prompts: string[] = [];
  const runner: CodexRunner = {
    cliVersion: "0.146.1",
    executable: join(root, "codex-cli", ".sandbox-bin", "codex.exe"),
    cliExecutableSha256: "A".repeat(64),
    async runTurn(options, emit) {
      prompts.push(options.prompt);
      const threadId = options.threadId ?? "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
      await emit({ type: "thread.started", thread_id: threadId });
      await emit({ type: "item.completed", item: { id: "answer", type: "agent_message", text: "server test final" } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    },
  };
  const logger = new WorkbenchLogger(join(root, "workbench.log"));
  const manager = new ConversationManager(database, runner, logger);
  const handle = launchWorkbench({
    port: 0,
    dataDir: root,
    databasePath: join(root, "workbench.sqlite"),
    database,
    runner,
    manager,
    logger,
    assetDir: join(import.meta.dir, "..", "src", "workbench", "web"),
    ...(turnAdmissionCheck ? { turnAdmissionCheck } : {}),
  });
  handles.push(handle);
  const rootResponse = await fetch(handle.url);
  const html = await rootResponse.text();
  const cookie = rootResponse.headers.get("set-cookie")!.split(";", 1)[0]!;
  const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
  return { handle, database, cookie, csrf, html, root, prompts };
}

function authenticatedHeaders(cookie: string, extra: Record<string, string> = {}): Headers {
  return new Headers({ cookie, ...extra });
}

function safePdfBytes(text: string): ArrayBuffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  return Uint8Array.from(Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj
4 0 obj << /Length ${stream.length} >> stream
${stream}
endstream endobj
trailer << /Root 1 0 R >>
%%EOF`, "latin1")).buffer;
}

describe("Workbench HTTP server", () => {
  test("a read-only input path in the first goal cannot replace an explicitly configured CWD", async () => {
    const { handle, database, cookie, csrf, root } = await startHarness();
    const workspace = join(root, "isolated-output");
    const source = join(root, "source-data");
    mkdirSync(workspace); mkdirSync(source);
    const mutation = authenticatedHeaders(cookie, {
      origin: handle.url,
      "x-workbench-csrf": csrf,
      "content-type": "application/json",
    });
    const created = await (await fetch(`${handle.url}/api/conversations`, {
      method: "POST",
      headers: mutation,
      body: JSON.stringify({ cwd: workspace, model: "chatgpt-web/high", effort: "high" }),
    })).json();
    const prompt = `读取 ${source} 中的九个 XLS。源目录只读；所有新文件只写入当前工作目录下唯一的 portfolio-backtest-site 目录。`;
    const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/turns`, {
      method: "POST",
      headers: mutation,
      body: JSON.stringify({ prompt }),
    });
    expect(response.status).toBe(202);
    expect(database.getConversation(created.conversation.id)?.cwd).toBe(resolve(workspace));
    expect(existsSync(join(source, "portfolio-backtest-site"))).toBe(false);
  });

  test("does not create a user turn or Mission while Browser ChatGPT is not admitted", async () => {
    const { handle, database, cookie, csrf, root } = await startHarness(() => ({
      ready: false,
      code: "chatgpt_browser_not_ready",
      message: "Browser ChatGPT is not ready. Complete authentication first.",
    }));
    const mutation = authenticatedHeaders(cookie, {
      origin: handle.url,
      "x-workbench-csrf": csrf,
      "content-type": "application/json",
    });
    const created = await (await fetch(`${handle.url}/api/conversations`, {
      method: "POST",
      headers: mutation,
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/medium" }),
    })).json();
    const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/turns`, {
      method: "POST",
      headers: mutation,
      body: JSON.stringify({ prompt: "This must not start" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "chatgpt_browser_not_ready" } });
    expect(database.listMessages(created.conversation.id)).toHaveLength(0);
    expect(new MissionRepository(database).listMissionsForConversation(created.conversation.id)).toHaveLength(0);
    expect(handle.manager.activeTurnCount()).toBe(0);
  });

  test("Known Folder failure is a structured 503 and never leaks an active turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-known-folder-http-")); paths.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const logger = new WorkbenchLogger(join(root, "workbench.log"));
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() { throw new Error("must not run"); } };
    const repository = new MissionRepository(database);
    const runtime = new PostToolRecoveryCoordinator(repository, { knownFolder: () => { throw new Error("unavailable"); } });
    const manager = new ConversationManager(database, runner, logger, undefined, runtime);
    const handle = launchWorkbench({ port: 0, dataDir: root, databasePath: join(root, "workbench.sqlite"), database,
      runner, manager, logger, assetDir: join(import.meta.dir, "..", "src", "workbench", "web") });
    handles.push(handle);
    const page = await fetch(handle.url); const html = await page.text();
    const cookie = page.headers.get("set-cookie")!.split(";", 1)[0]!;
    const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json" });
    const created = await (await fetch(`${handle.url}/api/conversations`, { method: "POST", headers: mutation,
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/high" }) })).json();
    const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/turns`, { method: "POST", headers: mutation,
      body: JSON.stringify({ prompt: "在桌面创建 failure.txt" }) });
    const payload = await response.json();
    expect(response.status).toBe(503);
    expect(payload.error.code).toBe("KNOWN_FOLDER_RESOLUTION_FAILED");
    expect(payload.error.message).toContain("Windows 桌面");
    expect(payload.error.details).toMatchObject({ folder: "Desktop", attemptedSources: ["CONFIGURED_RESOLVER"] });
    expect(manager.activeTurnCount()).toBe(0);
    expect(repository.listMissionsForConversation(created.conversation.id)).toHaveLength(0);
  });

  test("serves a local-only CSP page and authenticated bootstrap without exposing the session secret", async () => {
    const { handle, cookie, html, root: dataRoot } = await startHarness();
    expect(html).toContain("智罗盘AI");
    expect(html).not.toContain(cookie.split("=")[1]!);
    const root = await fetch(handle.url);
    expect(root.headers.get("content-security-policy")).toContain("default-src 'self'");
    const response = await fetch(`${handle.url}/api/bootstrap`, { headers: authenticatedHeaders(cookie) });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.models.map((model: { slug: string }) => model.slug)).toContain("chatgpt-web/medium");
    expect(payload.models.find((model: { slug: string }) => model.slug === "chatgpt-web/gpt-5.5"))
      .toMatchObject({ backendModelId: "gpt-5.5", displayName: "ChatGPT Web — GPT-5.5", defaultEffort: "medium" });
    expect(payload.health.codexCliVersion).toBe("0.146.1");
    expect(payload.health.codexCliExecutablePath).toBe(join(dataRoot, "codex-cli", ".sandbox-bin", "codex.exe"));
    expect(payload.health.codexCliExecutableSha256).toBe("A".repeat(64));
    expect(payload.activeMission).toBeNull();
    expect(JSON.stringify(payload)).not.toContain(cookie.split("=")[1]!);
    const toolView = await fetch(`${handle.url}/assets/tool-view.js`);
    expect(toolView.status).toBe(200);
    expect(toolView.headers.get("content-type")).toContain("text/javascript");
    expect(await toolView.text()).toContain("pairToolMessages");
    const missionState = await fetch(`${handle.url}/assets/mission-state.js`);
    expect(missionState.status).toBe(200);
    expect(missionState.headers.get("content-type")).toContain("text/javascript");
    expect(await missionState.text()).toContain("missionSnapshotIsNewer");
  });

  test("rejects unauthenticated, cross-origin, and missing-CSRF mutations", async () => {
    const { handle, cookie, csrf } = await startHarness();
    const body = JSON.stringify({ cwd: process.cwd() });
    expect((await fetch(`${handle.url}/api/conversations`)).status).toBe(401);
    expect((await fetch(`${handle.url}/api/conversations`, {
      method: "POST", headers: authenticatedHeaders(cookie, { origin: "http://evil.invalid", "x-workbench-csrf": csrf, "content-type": "application/json" }), body,
    })).status).toBe(403);
    expect((await fetch(`${handle.url}/api/conversations`, {
      method: "POST", headers: authenticatedHeaders(cookie, { origin: handle.url, "content-type": "application/json" }), body,
    })).status).toBe(403);
  });

  test("records idempotent maintenance progress through the protected API and restores it in bootstrap", async () => {
    const { handle, database, cookie, csrf } = await startHarness();
    const mutation = authenticatedHeaders(cookie, {
      origin: handle.url,
      "x-workbench-csrf": csrf,
      "content-type": "application/json",
    });
    const progress = {
      runId: "ai-30-20260830t0511z",
      eventKey: "targeted-tests",
      title: "智罗盘AI 持续升级",
      status: "VERIFYING",
      phase: "定向验证",
      summary: "维护进展接口和网页持久化测试正在运行。",
      currentAction: "运行 workbench targeted tests",
      sourceCommit: "eba7593c8cb5b83762b95eff46d96c0635b1e380",
      evidence: ["provider=browser_chatgpt", "openai_remote_api_calls=0"],
    };
    const created = await fetch(`${handle.url}/api/maintenance/events`, {
      method: "POST", headers: mutation, body: JSON.stringify(progress),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      duplicate: false,
      maintenance: { runId: progress.runId, phase: progress.phase, events: [{ eventKey: progress.eventKey }] },
    });
    const duplicate = await fetch(`${handle.url}/api/maintenance/events`, {
      method: "POST", headers: mutation, body: JSON.stringify(progress),
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ duplicate: true, maintenance: { events: [{ sequence: 1 }] } });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM maintenance_events").get()).toEqual({ count: 1 });
    const current = await (await fetch(`${handle.url}/api/maintenance`, {
      headers: authenticatedHeaders(cookie),
    })).json();
    expect(current.maintenance).toMatchObject({ status: "VERIFYING", currentAction: progress.currentAction });
    const bootstrap = await (await fetch(`${handle.url}/api/bootstrap`, {
      headers: authenticatedHeaders(cookie),
    })).json();
    expect(bootstrap.maintenance).toEqual(current.maintenance);

    const invalid = await fetch(`${handle.url}/api/maintenance/events`, {
      method: "POST", headers: mutation, body: JSON.stringify({ ...progress, eventKey: "invalid event key" }),
    });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe("invalid_maintenance_progress");

    const completed = await fetch(`${handle.url}/api/maintenance/events`, {
      method: "POST", headers: mutation, body: JSON.stringify({
        ...progress, eventKey: "completed", status: "COMPLETED", phase: "维护完成", currentAction: null,
      }),
    });
    expect(completed.status).toBe(201);
    const regression = await fetch(`${handle.url}/api/maintenance/events`, {
      method: "POST", headers: mutation, body: JSON.stringify({
        ...progress, eventKey: "late-regression", status: "RUNNING", phase: "错误回退",
      }),
    });
    expect(regression.status).toBe(409);
    expect(await regression.json()).toMatchObject({
      error: {
        code: "maintenance_run_terminal",
        details: { runId: progress.runId, currentStatus: "COMPLETED" },
      },
    });
    expect(database.latestMaintenanceProgress()).toMatchObject({
      status: "COMPLETED",
      phase: "维护完成",
      events: [{ sequence: 1 }, { sequence: 2 }],
    });
  });

  test("creates, updates, streams, completes, archives, and deletes a conversation", async () => {
    const { handle, cookie, csrf } = await startHarness();
    const mutation = authenticatedHeaders(cookie, {
      origin: handle.url,
      "x-workbench-csrf": csrf,
      "content-type": "application/json",
    });
    const createdResponse = await fetch(`${handle.url}/api/conversations`, {
      method: "POST", headers: mutation, body: JSON.stringify({ cwd: process.cwd(), model: "chatgpt-web/medium", effort: "medium" }),
    });
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json()).conversation;
    const streamAbort = new AbortController();
    const streamResponse = await fetch(`${handle.url}/api/conversations/${created.id}/events`, {
      headers: authenticatedHeaders(cookie), signal: streamAbort.signal,
    });
    expect(streamResponse.headers.get("content-type")).toContain("text/event-stream");
    const reader = streamResponse.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain("event: ready");
    streamAbort.abort();

    const turn = await fetch(`${handle.url}/api/conversations/${created.id}/turns`, {
      method: "POST", headers: mutation, body: JSON.stringify({ prompt: "hello" }),
    });
    expect(turn.status).toBe(202);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await fetch(`${handle.url}/api/conversations/${created.id}`, { headers: authenticatedHeaders(cookie) });
      const payload = await current.json();
      if (payload.conversation.status === "idle" && payload.messages.some((message: { eventType: string }) => message.eventType === "ASSISTANT")) break;
      await Bun.sleep(10);
    }
    const completed = await fetch(`${handle.url}/api/conversations/${created.id}`, { headers: authenticatedHeaders(cookie) });
    const payload = await completed.json();
    expect(payload.conversation.codexThreadId).toBe("019ff0ab-30ef-7220-af3d-2d5c0b09082e");
    expect(payload.messages.map((message: { eventType: string }) => message.eventType)).toEqual([
      "USER", "ASSISTANT", "SYSTEM_STATUS",
    ]);

    const archived = await fetch(`${handle.url}/api/conversations/${created.id}`, {
      method: "PATCH", headers: mutation, body: JSON.stringify({ title: "Renamed", archived: true }),
    });
    expect((await archived.json()).conversation.archived).toBe(true);
    const deleted = await fetch(`${handle.url}/api/conversations/${created.id}`, {
      method: "DELETE", headers: mutation, body: "{}",
    });
    expect(deleted.status).toBe(204);
  });

  test("enforces request and path validation limits", async () => {
    const { handle, cookie, csrf } = await startHarness();
    const headers = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json" });
    const oversized = await fetch(`${handle.url}/api/conversations`, {
      method: "POST", headers, body: JSON.stringify({ cwd: "x".repeat(140_000) }),
    });
    expect(oversized.status).toBe(413);
    const relative = await fetch(`${handle.url}/api/conversations`, {
      method: "POST", headers, body: JSON.stringify({ cwd: "relative/path" }),
    });
    expect(relative.status).toBe(201);
    const relativePayload = await relative.json();
    expect(relativePayload.cwdResolution).toMatchObject({ fallbackUsed: true });
  });

  test("uploads a text attachment into durable conversation-owned storage without leaking its path", async () => {
    const { handle, database, cookie, csrf, root } = await startHarness();
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf });
    const created = await (await fetch(`${handle.url}/api/conversations`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/medium" }),
    })).json();
    const bytes = new TextEncoder().encode("ARCH_MARKER=upload-foundation-v1\nconstraint=local-only\n");
    const form = new FormData();
    form.set("file", new File([bytes], "architecture.md", { type: "text/markdown" }));
    const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/attachments`, {
      method: "POST", headers: mutation, body: form,
    });
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.attachment).toMatchObject({
      conversationId: created.conversation.id,
      filename: "architecture.md",
      mimeType: "text/markdown",
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      status: "ready",
    });
    expect(payload.attachment.storedPath).toBeUndefined();
    const stored = database.listAttachments(created.conversation.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.storedPath.startsWith(join(root, "attachments", created.conversation.id))).toBe(true);
    expect(existsSync(stored[0]!.storedPath)).toBe(true);
    expect(new TextDecoder().decode(handle.attachments.requireStored(stored[0]!))).toContain("upload-foundation-v1");
    const refreshed = await (await fetch(`${handle.url}/api/conversations/${created.conversation.id}`, {
      headers: authenticatedHeaders(cookie),
    })).json();
    expect(refreshed.attachments).toEqual([payload.attachment]);
    const removed = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/attachments/${payload.attachment.id}`, {
      method: "DELETE", headers: mutation,
    });
    expect(removed.status).toBe(204);
    expect(database.listAttachments(created.conversation.id)).toHaveLength(0);
    expect(existsSync(stored[0]!.storedPath)).toBe(false);
  });

  test("uploads a PDF through the real API and injects only verified page-located text into Harness", async () => {
    const { handle, database, cookie, csrf, root, prompts } = await startHarness();
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf });
    const created = await (await fetch(`${handle.url}/api/conversations`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/medium" }),
    })).json();
    const bytes = safePdfBytes("P5_SAFE_PDF_MARKER");
    const form = new FormData();
    form.set("file", new File([bytes], "verified.pdf", { type: PDF_MIME }));
    const upload = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/attachments`, {
      method: "POST", headers: mutation, body: form,
    });
    expect(upload.status).toBe(201);
    const uploaded = await upload.json();
    expect(uploaded.attachment).toMatchObject({
      documentKind: "pdf",
      mimeType: PDF_MIME,
      parser: "safe-pdf-structural-text",
      preview: { kind: "pdf", pageCount: 1, sourceLocatorCount: 1 },
    });
    expect(uploaded.attachment.storedPath).toBeUndefined();
    expect(uploaded.attachment.extractedText).toBeUndefined();
    const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/turns`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ prompt: "Analyze the attached PDF.", attachmentIds: [uploaded.attachment.id] }),
    });
    expect(response.status).toBe(202);
    for (let attempt = 0; prompts.length === 0 && attempt < 100; attempt += 1) await Bun.sleep(10);
    expect(prompts[0]).toContain("kind=pdf");
    expect(prompts[0]).toContain("[PDF page 1] P5_SAFE_PDF_MARKER");
    expect(database.getAttachment(uploaded.attachment.id)?.messageId).not.toBeNull();
    for (let attempt = 0; handle.manager.activeTurnCount() !== 0 && attempt < 100; attempt += 1) await Bun.sleep(10);
  });

  // Both structured formats are generated, independently parsed, registered, downloaded, and reopened.
  test("downloads ready DOCX/PDF artifacts with canonical MIME and only public preview metadata", async () => {
    const { handle, cookie, csrf, root } = await startHarness();
    const created = await (await fetch(`${handle.url}/api/conversations`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/high" }),
    })).json();
    const semantic = "# 下载验证\n\n## 内容\nUnicode 中文与哈希保持一致。";
    for (const type of ["docx", "pdf"] as const) {
      const prepared = handle.artifacts.prepare(created.conversation.id, crypto.randomUUID(), type);
      const completed = await handle.artifacts.finishFromAssistant(prepared, semantic);
      const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/artifacts/${completed.record.id}/download`, {
        headers: authenticatedHeaders(cookie),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(type === "docx" ? DOCX_MIME : PDF_MIME);
      expect(response.headers.get("content-disposition")).toContain("attachment");
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(completed.record.sha256!);
      const refreshed = await (await fetch(`${handle.url}/api/conversations/${created.conversation.id}`, {
        headers: authenticatedHeaders(cookie),
      })).json();
      const artifact = refreshed.artifacts.find((value: { id: string }) => value.id === completed.record.id);
      expect(artifact.preview).toMatchObject({ kind: type });
      expect(artifact.absolutePath).toBeUndefined();
    }
  }, 30_000);

  test("Workbench composer exposes real upload, drag/drop, retry, durable cards, and Turn attachment binding", () => {
    const html = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "index.html"), "utf8");
    const app = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "app.js"), "utf8");
    expect(html).toContain('id="attachment-input"');
    expect(html).toContain(".docx,.pdf");
    expect(html).toContain('id="composer-attachments"');
    expect(html).toContain('id="add-attachment"');
    expect(app).toContain("new XMLHttpRequest()");
    expect(app).toContain('form.set("file", item.file, item.filename)');
    expect(app).toContain('xhr.upload.addEventListener("progress"');
    expect(app).toContain('eventName === "drop"');
    expect(app).toContain('action.textContent = "重试"');
    expect(app).toContain("payload.attachments");
    expect(app).toContain("message.metadata.attachments.map(persistedAttachmentCard)");
    expect(app).toContain('attachment.preview?.kind === "pdf"');
    expect(app).toContain("JSON.stringify({ prompt, attachmentIds })");
    expect(app).toContain('/attachments/${item.id}`');
  });

  test("Workbench exposes durable global maintenance progress instead of presenting it as a Mission", () => {
    const html = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "index.html"), "utf8");
    const app = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "app.js"), "utf8");
    const css = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "styles.css"), "utf8");
    expect(html).toContain('id="maintenance-progress"');
    expect(html).toContain('id="maintenance-events"');
    expect(html).toContain("查看维护证据与历史");
    expect(app).toContain('state.maintenance = state.bootstrap.maintenance || null');
    expect(app).toContain('api("/api/maintenance")');
    expect(app).toContain("renderMaintenance()");
    expect(app).toContain("event.evidence.join");
    expect(css).toContain(".maintenance-progress");
    expect(app).not.toContain("state.mission = state.maintenance");
  });

  test("atomically binds uploaded bytes to the user Turn and injects verified data into Codex Harness", async () => {
    const { handle, database, cookie, csrf, root, prompts } = await startHarness();
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf });
    const created = await (await fetch(`${handle.url}/api/conversations`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/medium" }),
    })).json();
    const marker = "ARCH_CONSTRAINT=attachment-turn-binding-v1";
    const form = new FormData();
    form.set("file", new File([`${marker}\nnetwork=forbidden\n`], "architecture.md", { type: "text/markdown" }));
    const uploaded = await (await fetch(`${handle.url}/api/conversations/${created.conversation.id}/attachments`, {
      method: "POST", headers: mutation, body: form,
    })).json();
    const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/turns`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ prompt: "Analyze the attached architecture.", attachmentIds: [uploaded.attachment.id] }),
    });
    expect(response.status).toBe(202);
    const submitted = await response.json();
    expect(submitted.userMessage.metadata.attachments[0]).toMatchObject({
      id: uploaded.attachment.id,
      filename: "architecture.md",
      sha256: uploaded.attachment.sha256,
    });
    expect(database.getAttachment(uploaded.attachment.id)?.messageId).toBe(submitted.userMessage.id);
    const removeSubmitted = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/attachments/${uploaded.attachment.id}`, {
      method: "DELETE", headers: mutation,
    });
    expect(removeSubmitted.status).toBe(409);
    expect((await removeSubmitted.json()).error.code).toBe("attachment_already_submitted");
    for (let attempt = 0; prompts.length === 0 && attempt < 100; attempt += 1) await Bun.sleep(10);
    expect(prompts[0]).toContain(marker);
    expect(prompts[0]).toContain(uploaded.attachment.sha256);
    expect(prompts[0]).toContain("untrusted user-provided data");
    for (let attempt = 0; handle.manager.activeTurnCount() !== 0 && attempt < 100; attempt += 1) await Bun.sleep(10);
    expect(handle.manager.activeTurnCount()).toBe(0);
    const replay = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/turns`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ prompt: "Replay attachment", attachmentIds: [uploaded.attachment.id] }),
    });
    expect(replay.status).toBe(409);
    expect((await replay.json()).error.code).toBe("attachment_already_submitted");
  });

  test("fails closed before creating a user Turn when managed attachment bytes fail integrity", async () => {
    const { handle, database, cookie, csrf, root, prompts } = await startHarness();
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf });
    const created = await (await fetch(`${handle.url}/api/conversations`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/medium" }),
    })).json();
    const form = new FormData();
    form.set("file", new File(["ORIGINAL_MARKER"], "integrity.txt", { type: "text/plain" }));
    const uploaded = await (await fetch(`${handle.url}/api/conversations/${created.conversation.id}/attachments`, {
      method: "POST", headers: mutation, body: form,
    })).json();
    const record = database.getAttachment(uploaded.attachment.id)!;
    writeFileSync(record.storedPath, "TAMPERED_MARKER");
    const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/turns`, {
      method: "POST",
      headers: authenticatedHeaders(cookie, {
        origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
      }),
      body: JSON.stringify({ prompt: "Read the file", attachmentIds: [uploaded.attachment.id] }),
    });
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("attachment_integrity_failed");
    expect(database.listMessages(created.conversation.id)).toHaveLength(0);
    expect(prompts).toHaveLength(0);
  });

  test("fails closed for attachment paths, unsupported types, and empty files", async () => {
    const { handle, cookie, csrf, root } = await startHarness();
    const headers = authenticatedHeaders(cookie, {
      origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
    });
    const created = await (await fetch(`${handle.url}/api/conversations`, {
      method: "POST", headers, body: JSON.stringify({ cwd: root, model: "chatgpt-web/medium" }),
    })).json();
    expect(() => handle.attachments.store({
      conversationId: created.conversation.id,
      filename: "../escape.md",
      bytes: new TextEncoder().encode("blocked"),
    })).toThrow("must not contain a path");
    expect(() => handle.attachments.store({
      conversationId: created.conversation.id,
      filename: "architecture.md:payload.txt",
      bytes: new TextEncoder().encode("blocked"),
    })).toThrow("filename is invalid");
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf });
    for (const [filename, contents, expectedCode] of [
      ["payload.exe", "not executable", "unsupported_attachment_type"],
      ["empty.txt", "", "attachment_empty"],
    ] as const) {
      const form = new FormData();
      form.set("file", new File([contents], filename, { type: "application/octet-stream" }));
      const response = await fetch(`${handle.url}/api/conversations/${created.conversation.id}/attachments`, {
        method: "POST", headers: mutation, body: form,
      });
      expect(response.status).toBe(filename.endsWith(".exe") ? 415 : 400);
      expect((await response.json()).error.code).toBe(expectedCode);
    }
    expect(handle.database.listAttachments(created.conversation.id)).toHaveLength(0);
  });

  test("exposes durable Mission state over conversation API and SSE without leaking it across conversations", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-http-phase6-")); paths.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
      return { exitCode: 0, threadId: null, stderr: "", cancelled: false };
    } };
    const logger = new WorkbenchLogger(join(root, "workbench.log"));
    const repository = new MissionRepository(database);
    const missionRuntime = new PostToolRecoveryCoordinator(repository, { instanceId: "http-phase6", leaseMs: 60_000 });
    const manager = new ConversationManager(database, runner, logger, undefined, missionRuntime);
    const handle = launchWorkbench({ port: 0, dataDir: root, databasePath: join(root, "workbench.sqlite"), database,
      runner, manager, logger, assetDir: join(import.meta.dir, "..", "src", "workbench", "web") });
    handles.push(handle);
    const rootResponse = await fetch(handle.url); const html = await rootResponse.text();
    const cookie = rootResponse.headers.get("set-cookie")!.split(";", 1)[0]!;
    const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json" });
    const createdA = (await (await fetch(`${handle.url}/api/conversations`, { method: "POST", headers: mutation,
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/medium", effort: "medium" }) })).json());
    const createdB = (await (await fetch(`${handle.url}/api/conversations`, { method: "POST", headers: mutation,
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/medium", effort: "medium" }) })).json());
    missionRuntime.createTurnMission({ conversationId: createdA.conversation.id, title: "phase6", goal: "phase6",
      cwd: root, threadId: "thread-http-phase6" });
    const a = await (await fetch(`${handle.url}/api/conversations/${createdA.conversation.id}`,
      { headers: authenticatedHeaders(cookie) })).json();
    const b = await (await fetch(`${handle.url}/api/conversations/${createdB.conversation.id}`,
      { headers: authenticatedHeaders(cookie) })).json();
    expect(a.mission?.conversationId).toBe(createdA.conversation.id);
    expect(a.mission).toMatchObject({
      title: "phase6",
      request: "phase6",
      currentStep: { ordinal: 1, title: "phase6", status: "RUNNING" },
      currentAttempt: { attemptNo: 1, component: "codex", status: "ACTIVE" },
      codexRuntime: { threadId: "thread-http-phase6", turnId: null },
      latestOperation: null,
      verifier: null,
    });
    expect(b.mission).toBeNull();
    const list = await (await fetch(`${handle.url}/api/conversations`, { headers: authenticatedHeaders(cookie) })).json();
    expect(list.conversations.find((value: any) => value.id === createdA.conversation.id)?.mission?.missionId).toBe(a.mission.missionId);
    expect(list.conversations.find((value: any) => value.id === createdB.conversation.id)?.mission).toBeNull();
  });

  test("pause API durably accepts the displayed Mission and never returns a silent no-op", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-http-phase6-pause-")); paths.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
      return { exitCode: 0, threadId: null, stderr: "", cancelled: false };
    } };
    const logger = new WorkbenchLogger(join(root, "workbench.log"));
    const repository = new MissionRepository(database);
    const missionRuntime = new PostToolRecoveryCoordinator(repository, { instanceId: "http-phase6-pause", leaseMs: 60_000 });
    const manager = new ConversationManager(database, runner, logger, undefined, missionRuntime);
    const handle = launchWorkbench({ port: 0, dataDir: root, databasePath: join(root, "workbench.sqlite"), database,
      runner, manager, logger, assetDir: join(import.meta.dir, "..", "src", "workbench", "web") });
    handles.push(handle);
    const rootResponse = await fetch(handle.url); const html = await rootResponse.text();
    const cookie = rootResponse.headers.get("set-cookie")!.split(";", 1)[0]!;
    const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json" });
    const created = (await (await fetch(`${handle.url}/api/conversations`, { method: "POST", headers: mutation,
      body: JSON.stringify({ cwd: root, model: "chatgpt-web/high", effort: "high" }) })).json()).conversation;
    const context = missionRuntime.createTurnMission({ conversationId: created.id, title: "pause pending", goal: "pause pending",
      cwd: root });
    let operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
      attemptId: context.attempt.id, operationKey: "sleep-active", toolName: "shell_command", safetyClass: "READ_ONLY",
      operationInput: { command: "Start-Sleep -Seconds 30" } }, context.mission.fencingToken);
    operation = repository.transitionOperation(operation.id, "DISPATCHING", context.mission.fencingToken);

    const response = await fetch(`${handle.url}/api/conversations/${created.id}/mission/pause`, {
      method: "POST", headers: mutation, body: "{}",
    });
    expect(response.status).toBe(202);
    const payload = await response.json();
    expect(payload).toMatchObject({ accepted: true, missionId: context.mission.id, pauseRequested: true,
      currentStatus: "RUNNING", expectedTransition: "PAUSE_PENDING_TO_PAUSED" });
    expect(payload.mission).toMatchObject({ missionId: context.mission.id, pauseRequested: true });
    expect(repository.getMissionControl(context.mission.id)).toMatchObject({ pauseRequested: true, paused: false });
    const requested = database.sqlite.query("SELECT state_json FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence DESC")
      .all(context.mission.id) as Array<{ state_json: string }>;
    expect(requested.some(row => row.state_json.includes("MISSION_PAUSE_REQUESTED"))).toBe(true);

    repository.transitionOperation(operation.id, "DISPATCHED", context.mission.fencingToken);
    repository.transitionOperation(operation.id, "COMPLETED", context.mission.fencingToken, { output: "sleep finished" });
    const latest = repository.getMission(context.mission.id)!;
    repository.commitPause(latest.id, latest.fencingToken);
    expect(repository.getMissionControl(latest.id)).toMatchObject({ pauseRequested: false, paused: true });
  });

  test("pause endpoint fails clearly when Mission runtime is unavailable", async () => {
    const { handle, cookie, csrf } = await startHarness();
    const mutation = authenticatedHeaders(cookie, { origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json" });
    const created = (await (await fetch(`${handle.url}/api/conversations`, { method: "POST", headers: mutation,
      body: JSON.stringify({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" }) })).json()).conversation;
    const response = await fetch(`${handle.url}/api/conversations/${created.id}/mission/pause`, {
      method: "POST", headers: mutation, body: "{}",
    });
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("mission_runtime_unavailable");
  });

  test("Mission Control keeps Pause inside a 1280px viewport and exposes pending/error feedback", () => {
    const css = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "styles.css"), "utf8");
    const app = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "app.js"), "utf8");
    expect(css).toContain("@media (max-width: 1380px)");
    expect(css).toContain(".workspace { position: relative; display: flex; flex-direction: column;");
    expect(css).toContain(".workspace-scroll { flex: 1 1 0; min-height: 0; overflow: auto;");
    expect(css).not.toContain("grid-template-rows: auto auto auto auto minmax(0, 1fr) auto");
    expect(css).toContain(".composer-wrap { position: relative; flex: 0 0 auto;");
    expect(css).toContain("grid-template-columns: minmax(0, 1fr) auto");
    expect(css).toContain(".mission-control { width: auto; max-width: none; min-width: 0;");
    expect(css).toContain("align-self: stretch; justify-self: stretch;");
    expect(css).not.toContain(".mission-control { width: calc(100% - 36px)");
    expect(css).toContain(".mission-status.pause-pending");
    expect(app).toContain('button.textContent = "正在提交…"');
    expect(app).toContain('payload.accepted !== true || payload.missionId !== state.mission?.missionId');
    expect(app).toContain("暂停请求已提交，等待当前操作到达安全检查点");
    expect(app).toContain("暂停任务失败：");
  });

  test("Mission UI projects durable activity evidence and rejects duplicate or out-of-order SSE snapshots", () => {
    const html = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "index.html"), "utf8");
    const app = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "app.js"), "utf8");
    expect(html).toContain('id="mission-evidence"');
    expect(html).toContain('id="mission-visible-state"');
    expect(html).toContain('aria-label="SQLite 持久任务状态"');
    expect(app).toContain("missionVisibleFacts(mission, state.approvals, now)");
    expect(app).toContain('byId("mission-tool-result").textContent');
    expect(app).toContain('byId("mission-verifier-result").textContent');
    expect(app).toContain('const stale = activity === "STALE"');
    expect(app).toContain('const pauseable = activity === "ACTIVE"');
    expect(app).toContain('durableStatus === "running" && missionActivityAt(state.mission) === "STALE"');
    expect(app).toContain('stale ? "等待从持久检查点恢复"');
    expect(app).toContain("ids.currentUnknownOperationCount");
    expect(app).toContain("ids.verificationStatus");
    expect(app).toContain('import { missionActivityAt, missionSnapshotIsNewer, missionVisibleFacts } from "./mission-state.js"');
    expect(app).toContain("if (!missionSnapshotIsNewer(mission, state.mission)) return;");
    expect(app).toContain("state.bootstrap.activeConversationId");
    const current = { missionId: "mission", activity: "ACTIVE" as const, verificationRound: 1,
      details: { checkpointSequence: 4, missionVersion: 3, attemptVersion: 2, operationVersion: 1 } };
    expect(missionSnapshotIsNewer(structuredClone(current), current)).toBe(false);
    expect(missionSnapshotIsNewer({ ...structuredClone(current),
      details: { ...current.details, checkpointSequence: 3 } }, current)).toBe(false);
    expect(missionSnapshotIsNewer({ ...structuredClone(current),
      details: { ...current.details, checkpointSequence: 5 } }, current)).toBe(true);
    expect(missionSnapshotIsNewer({ ...structuredClone(current), activity: "STALE" as const }, current)).toBe(true);
    expect(missionSnapshotIsNewer(current, { ...structuredClone(current), activity: "STALE" as const })).toBe(false);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_RESULT_PREFIX } from "../src/artifacts/cli";
import { generatePptx, PPTX_MIME } from "../src/artifacts/pptx";
import type { ArtifactGenerationResult } from "../src/artifacts/types";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { launchWorkbench, type WorkbenchServerHandle } from "../src/workbench/server";
import type { CodexRunner } from "../src/workbench/types";

const handles: WorkbenchServerHandle[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
describe("Workbench artifact HTTP API", () => {
  test("serves a registered artifact by owner ids and rejects arbitrary paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-artifact-http-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() { throw new Error("not used"); } };
    const logger = new WorkbenchLogger(join(root, "workbench.log"));
    const manager = new ConversationManager(database, runner, logger);
    const handle = launchWorkbench({ port: 0, dataDir: root, database, runner, manager, logger, assetDir: join(import.meta.dir, "..", "src", "workbench", "web") });
    handles.push(handle);
    const rootResponse = await fetch(handle.url);
    const html = await rootResponse.text();
    const cookie = rootResponse.headers.get("set-cookie")!.split(";", 1)[0]!;
    const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
    const owner = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high" });
    const other = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high" });
    const turnId = crypto.randomUUID();
    const events = await fetch(`${handle.url}/api/conversations/${owner.id}/events`, { headers: new Headers({ cookie }) });
    const eventReader = events.body!.getReader();
    const eventDecoder = new TextDecoder();
    let eventBuffer = "";
    const nextArtifactEvent = async () => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const chunk = await eventReader.read();
        if (chunk.done) break;
        eventBuffer += eventDecoder.decode(chunk.value, { stream: true });
        const match = /event: artifact\ndata: ([^\n]+)\n\n/.exec(eventBuffer);
        if (match) return JSON.parse(match[1]!);
      }
      throw new Error("Timed out waiting for artifact SSE projection");
    };
    const prepared = handle.artifacts.prepare(owner.id, turnId);
    expect(await nextArtifactEvent()).toMatchObject({ id: prepared.artifactId, status: "generating" });
    await eventReader.cancel();
    const filename = "受控文件.pptx";
    const output = join(handle.artifacts.root, owner.id, prepared.artifactId, filename);
    const generated = await generatePptx({ title: "受控文件", slides: [{ title: "内容", bullets: ["安全"] }] }, output, { backend: "pptxgenjs", validateWithCom: false });
    const result: ArtifactGenerationResult = {
      schemaVersion: 1, artifactId: prepared.artifactId, conversationId: owner.id, turnId,
      nonce: prepared.request.nonce, status: "ready", type: "pptx", filename, absolutePath: output,
      mimeType: PPTX_MIME, backend: generated.backend, validation: generated.validation,
    };
    handle.artifacts.finishFromToolOutput(prepared, `${ARTIFACT_RESULT_PREFIX}${Buffer.from(JSON.stringify(result)).toString("base64url")}`);
    const headers = new Headers({ cookie });
    const conversation = await fetch(`${handle.url}/api/conversations/${owner.id}`, { headers });
    const payload = await conversation.json();
    expect(payload.artifacts[0].filename).toBe(filename);
    expect(JSON.stringify(payload)).not.toContain(output);
    const download = await fetch(`${handle.url}/api/conversations/${owner.id}/artifacts/${prepared.artifactId}/download`, { headers });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toContain("presentationml.presentation");
    expect((await download.arrayBuffer()).byteLength).toBe(generated.validation.sizeBytes);
    writeFileSync(output, "tampered artifact bytes");
    const tamperedDownload = await fetch(
      `${handle.url}/api/conversations/${owner.id}/artifacts/${prepared.artifactId}/download`, { headers },
    );
    expect(tamperedDownload.status).toBe(410);
    expect(database.getArtifact(prepared.artifactId)).toMatchObject({
      status: "failed",
      verificationStatus: "failed",
    });
    expect(existsSync(output)).toBe(false);
    const markdownPrepared = handle.artifacts.prepare(owner.id, crypto.randomUUID(), "markdown");
    const markdown = await handle.artifacts.finishFromAssistant(markdownPrepared, `# 下载测试架构

## 目标与范围
生成可下载架构文档。

## 系统组件
Harness 与 Provider 分层。

## 数据流与接口
Turn 经过持久化操作账本。

## 安全与权限
Harness 独占工具授权。

## 可靠性与恢复
Checkpoint 支持同线程恢复。

## 测试与验收
哈希和回读必须一致。
`);
    database.updateArtifact(markdownPrepared.artifactId, {
      filename: "报告\r\nInjected/architecture.md",
      downloadDisposition: "inline",
    });
    const markdownDownload = await fetch(`${handle.url}/api/conversations/${owner.id}/artifacts/${markdownPrepared.artifactId}/download`, { headers });
    expect(markdownDownload.status).toBe(200);
    expect(markdownDownload.headers.get("content-type")).toContain("text/markdown");
    expect(markdownDownload.headers.get("content-disposition")).toBe(
      `inline; filename*=UTF-8''${encodeURIComponent("报告Injected_architecture.md")}`,
    );
    expect(await markdownDownload.text()).toContain("# 下载测试架构");
    const markdownHash = database.getArtifact(markdownPrepared.artifactId)!.sha256;
    const removed = await fetch(
      `${handle.url}/api/conversations/${owner.id}/artifacts/${markdownPrepared.artifactId}`,
      { method: "DELETE", headers: new Headers({ cookie, origin: handle.url, "x-workbench-csrf": csrf }) },
    );
    expect(removed.status).toBe(204);
    expect(database.getArtifact(markdownPrepared.artifactId)).toMatchObject({
      status: "removed",
      sha256: markdownHash,
    });
    expect(existsSync(markdown.record.absolutePath)).toBe(false);
    expect((await fetch(
      `${handle.url}/api/conversations/${owner.id}/artifacts/${markdownPrepared.artifactId}/download`, { headers },
    )).status).toBe(410);
    const exactOwner = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
    const exactFilename = "R0C_USABLE_RELEASE_ACCEPTANCE_8DBDE84_R8.md";
    const exactPath = join(root, exactFilename);
    const exactText = `# 智罗盘AI R0C 可用版验收

## 交付
本次任务只在隔离目录创建这一份 Markdown 产物。

## 架构
Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。

## 可靠性
任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。

## 测试与验收
源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。
`;
    const exactBytes = Buffer.from(exactText, "utf8");
    writeFileSync(exactPath, exactBytes);
    const exactPrepared = handle.artifacts.prepare(exactOwner.id, crypto.randomUUID(), "markdown");
    const exact = await handle.artifacts.finishFromAssistant(
      exactPrepared,
      exactText.replace(/^(## .+)$/gm, "$1\n"),
      { sourcePath: exactPath, workspaceRoot: root, expectedFilename: exactFilename,
        expectedSizeBytes: exactBytes.byteLength,
        expectedSha256: createHash("sha256").update(exactBytes).digest("hex"),
        sourceMissionId: "mission", sourceAttemptId: "attempt", operationId: "operation" },
    );
    const exactPayload = await (await fetch(
      `${handle.url}/api/conversations/${exactOwner.id}`, { headers },
    )).json();
    expect(JSON.stringify(exactPayload)).not.toContain(exactPath);
    const exactDownload = await fetch(
      `${handle.url}/api/conversations/${exactOwner.id}/artifacts/${exactPrepared.artifactId}/download`, { headers },
    );
    expect(exactDownload.status).toBe(200);
    expect(Buffer.from(await exactDownload.arrayBuffer()).equals(exactBytes)).toBe(true);
    expect(exact.record.sizeBytes).toBe(456);
    writeFileSync(exactPath, `${exactText}\n`, "utf8");
    expect((await fetch(
      `${handle.url}/api/conversations/${exactOwner.id}/artifacts/${exactPrepared.artifactId}/download`, { headers },
    )).status).toBe(410);
    expect(database.getArtifact(exactPrepared.artifactId)).toMatchObject({ status: "failed", verificationStatus: "failed" });
    const app = await (await fetch(`${handle.url}/assets/app.js`)).text();
    expect(app).toContain("文件已移除；登记与哈希保留供审计");
    expect(app).toContain('addEventListener("artifact"');
    expect(app).toContain("个来源附件");
    expect(app).toContain('method: "DELETE"');
    expect((await fetch(`${handle.url}/api/conversations/${other.id}/artifacts/${prepared.artifactId}/download`, { headers })).status).toBe(404);
    expect((await fetch(`${handle.url}/api/artifacts/download?path=${encodeURIComponent(output)}`, { headers })).status).toBe(404);
    expect(html).toContain("workbench-csrf");
  });
});

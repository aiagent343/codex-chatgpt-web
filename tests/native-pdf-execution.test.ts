import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import PDFDocument from "pdfkit";
import { ArtifactService } from "../src/workbench/artifacts";
import { WorkbenchDatabase } from "../src/workbench/database";
import { artifactAwarePrompt } from "../src/workbench/codex-runner";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) {
  if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes("native-pdf-")) throw Error("Unsafe test cleanup");
  rmSync(root, { recursive: true, force: true });
} });
function setup() {
  const root = mkdtempSync(join(tmpdir(), "native-pdf-")); roots.push(root);
  const db = new WorkbenchDatabase(join(root, "db.sqlite"));
  const c = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const service = new ArtifactService(db, join(root, "artifacts"));
  const p = service.prepare(c.id, crypto.randomUUID(), "pdf"); service.bindMission(p, "fixture-mission");
  const native = service.prepareNativePdf(p, root);
  return { root, db, c, service, p, native };
}
// Test bytes authored with PDFKit directly, not the old semantic-document renderer.
async function pdf(font: string, text = "Native PDF layout") {
  const doc = new PDFDocument({ size: "A4", margin: 44 }); const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((ok, fail) => { doc.on("data", b => chunks.push(b)); doc.on("end", () => ok(Buffer.concat(chunks))); doc.on("error", fail); });
  doc.font(font).fillColor("#18384a").fontSize(24).text(text);
  doc.moveDown().fontSize(12).text("Actual file output, source preservation and page review remain independent gates.");
  doc.end(); return result;
}
test("native PDF prompt enables tools and actual pixels, not Markdown serialization", () => {
  const h = setup(); try {
    const prompt = artifactAwarePrompt({ conversationId: h.c.id, cwd: h.root, model: h.c.model, effort: "high",
      artifactType: "pdf", artifactNonce: h.p.request.nonce, nativePdf: h.native,
      prompt: "请美化附件 PDF 并提供下载" });
    expect(prompt).toContain(JSON.stringify(h.native.outputPath)); expect(prompt).toContain("view_image");
    expect(prompt).toContain(JSON.stringify(h.native.pdfkit)); expect(prompt).not.toContain("最终回答只返回一份完整 Markdown");
    expect(prompt).not.toContain("不要为生成文档而运行 Python");
  } finally { h.db.close(); }
});
test("text-only completion never turns into a PDF", async () => {
  const h = setup(); try {
    await expect(h.service.finishFromAssistant(h.p, "# 已完成\n\n这是很长的文档正文。")).rejects.toThrow();
    expect(h.db.getArtifact(h.p.artifactId)?.status).toBe("failed");
  } finally { h.db.close(); }
});
test("known native PDF continuation keeps its output path and files, but rejects changed ownership or workspace", () => {
  const h = setup(); try {
    const script = join(dirname(h.native.outputPath), "layout.cjs"); writeFileSync(script, "// partial layout");
    expect(h.service.prepareNativePdf(h.p, h.root).outputPath).toBe(h.native.outputPath);
    expect(readFileSync(script, "utf8")).toBe("// partial layout");
    const other = join(h.root, "other"); mkdirSync(other);
    expect(() => h.service.prepareNativePdf(h.p, other)).toThrow();
    expect(() => h.service.prepareNativePdf(h.p, h.root, "different.pdf")).toThrow();
    h.service.failIfPending(h.p, "closed fixture");
    expect(() => h.service.prepareNativePdf(h.p, h.root)).toThrow();
  } finally { h.db.close(); }
});
test("native PDF registration preserves exact bytes and remains revalidatable after restart", async () => {
  const h = setup(); try {
    const bytes = await pdf(h.native.fonts[1]!); writeFileSync(h.native.outputPath, bytes);
    const result = await h.service.finishFromAssistant(h.p, "已经制作，等待质量验收。");
    expect(result.record.generator).toBe("native-pdf");
    expect(result.record.preview?.structureBinding).toBeUndefined();
    expect(Buffer.from(h.service.fileBytes(result.record)).equals(bytes)).toBe(true);
    const restarted = new ArtifactService(h.db, h.service.root);
    expect(restarted.startupReconciliation.invalidReadyArtifacts).toBe(0);
    expect(Buffer.from(restarted.fileBytes(result.record)).equals(bytes)).toBe(true);
  } finally { h.db.close(); }
});
test("invalid or unrelated workspace file cannot substitute for the designated output", async () => {
  const h = setup(); try {
    writeFileSync(join(h.root, "unrelated.pdf"), await pdf(h.native.fonts[1]!));
    writeFileSync(h.native.outputPath, "not a PDF");
    await expect(h.service.finishFromAssistant(h.p, "已生成 unrelated.pdf")).rejects.toThrow();
    expect(h.db.getArtifact(h.p.artifactId)?.status).toBe("failed");
  } finally { h.db.close(); }
});
test("native quality-repair version atomically supersedes only its own lineage", async () => {
  const h = setup(); try {
    writeFileSync(h.native.outputPath, await pdf(h.native.fonts[1]!));
    const first = await h.service.finishFromAssistant(h.p, "first");
    const revision = h.service.prepareRepairForPrompt(h.c.id, crypto.randomUUID(), "生成 PDF 文档", first.record.id)!;
    h.service.bindMission(revision, "fixture-mission"); const tools = h.service.prepareNativePdf(revision, h.root);
    writeFileSync(tools.outputPath, await pdf(tools.fonts[1]!, "Revised native layout"));
    const second = await h.service.finishFromAssistant(revision, "revised");
    expect(second.record.sha256).not.toBe(first.record.sha256);
    expect(h.db.listArtifacts(h.c.id).filter(a => a.status === "ready")).toHaveLength(1);
    expect(readFileSync(h.native.outputPath).length).toBeGreaterThan(0);
  } finally { h.db.close(); }
});
test("user-requested native revision preserves original artifact and rejects identical bytes", async () => {
  const h = setup(); try {
    const bytes = await pdf(h.native.fonts[1]!); writeFileSync(h.native.outputPath, bytes);
    const original = await h.service.finishFromAssistant(h.p, "original");
    const revision = h.service.prepareForPrompt(h.c.id, crypto.randomUUID(), "修改这个 PDF，更加精美并提供下载")!;
    expect(h.service.documentRevisionSource(revision)?.absolutePath).toBe(original.record.absolutePath);
    const tools = h.service.prepareNativePdf(revision, h.root); writeFileSync(tools.outputPath, bytes);
    await expect(h.service.finishFromAssistant(revision, "修改完成")).rejects.toThrow("byte-identical");
    expect(h.db.getArtifact(original.record.id)?.status).toBe("ready");
    expect(Buffer.from(h.service.fileBytes(original.record)).equals(bytes)).toBe(true);
  } finally { h.db.close(); }
});
test("native PDF staging rejects a junction in the workspace path", () => {
  const root = mkdtempSync(join(tmpdir(), "native-pdf-link-")); roots.push(root);
  const external = join(root, "other"); mkdirSync(external);
  const workspace = join(root, "workspace"); mkdirSync(workspace);
  symlinkSync(external, join(workspace, ".zlp-pdf"), process.platform === "win32" ? "junction" : "dir");
  const db = new WorkbenchDatabase(join(root, "db.sqlite")); try {
    const c = db.createConversation({ cwd: workspace, model: "chatgpt-web/high", effort: "high" });
    const service = new ArtifactService(db, join(root, "artifacts"));
    expect(() => service.prepareNativePdf(service.prepare(c.id, crypto.randomUUID(), "pdf"), workspace)).toThrow("link");
  } finally { db.close(); }
});

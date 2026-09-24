import { createHash } from "node:crypto";

export const MARKDOWN_MIME = "text/markdown; charset=utf-8";
export const MAX_MARKDOWN_ARTIFACT_BYTES = 512 * 1024;

export interface MarkdownValidation {
  sizeBytes: number;
  sha256: string;
  headingCount: number;
  architectureSections: string[];
  documentKind?: "architecture" | "release-acceptance" | "exact-source";
  utf8ReadbackValid: boolean;
}

/**
 * Validates an explicit byte-exact Markdown source without reinterpreting the user's document as
 * an architecture or release-acceptance template. Markdown intentionally permits ordinary prose,
 * so this boundary validates only the format properties that are meaningful without changing the
 * authoritative bytes: bounded size, valid UTF-8, non-empty content, and no NUL characters.
 */
export function validateExactSourceMarkdownBytes(bytes: Uint8Array): MarkdownValidation {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_MARKDOWN_ARTIFACT_BYTES) {
    throw new Error(`Exact-source Markdown must contain 1 to ${MAX_MARKDOWN_ARTIFACT_BYTES} UTF-8 bytes`);
  }
  let markdown: string;
  try { markdown = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error("Exact-source Markdown is not valid UTF-8"); }
  if (markdown.includes("\0")) throw new Error("Exact-source Markdown must not contain NUL bytes");
  if (!markdown.replace(/^\uFEFF/, "").trim()) throw new Error("Exact-source Markdown must not be empty");
  const readback = Buffer.from(markdown, "utf8");
  if (!readback.equals(Buffer.from(bytes))) {
    throw new Error("Exact-source Markdown failed byte-preserving UTF-8 readback validation");
  }
  const lines = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  return {
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    headingCount: lines.filter(line => /^#{1,3}\s+\S/.test(line)).length,
    architectureSections: [],
    documentKind: "exact-source",
    utf8ReadbackValid: true,
  };
}

const ARCHITECTURE_SECTION_GROUPS: Array<{ name: string; pattern: RegExp }> = [
  { name: "scope", pattern: /(?:目标|范围|背景|概述|需求|goal|scope|overview|requirement)/iu },
  { name: "components", pattern: /(?:架构|组件|模块|服务|系统|architecture|component|module|service|system)/iu },
  { name: "data-flow", pattern: /(?:数据流|调用链|接口|协议|时序|流程|data\s*flow|interface|protocol|sequence|workflow)/iu },
  { name: "security", pattern: /(?:安全|权限|认证|授权|威胁|security|permission|authentication|authorization|threat)/iu },
  { name: "reliability", pattern: /(?:可靠|恢复|容错|故障|可用性|持久化|reliability|recovery|failure|availability|persistence)/iu },
  { name: "verification", pattern: /(?:验证|测试|验收|部署|运维|监控|verification|test|acceptance|deploy|operation|monitor)/iu },
];

const RELEASE_ACCEPTANCE_SECTION_GROUPS: Array<{ name: string; pattern: RegExp }> = [
  { name: "delivery", pattern: /(?:交付|产物|输出|deliver|artifact|output)/iu },
  { name: "architecture", pattern: /(?:架构|组件|系统|architecture|component|system)/iu },
  { name: "reliability", pattern: /(?:可靠|恢复|容错|故障|可用性|持久化|reliability|recovery|failure|availability|persistence)/iu },
  { name: "verification", pattern: /(?:验证|测试|验收|verification|test|acceptance)/iu },
];

function normalizedMarkdown(markdown: string): string {
  return markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
}

export function validateArchitectureMarkdown(markdown: string): { markdown: string; title: string; validation: MarkdownValidation } {
  if (markdown.includes("\0")) throw new Error("Architecture document must not contain NUL bytes");
  const normalized = normalizedMarkdown(markdown);
  const bytes = Buffer.from(`${normalized}\n`, "utf8");
  if (!normalized || bytes.byteLength > MAX_MARKDOWN_ARTIFACT_BYTES) {
    throw new Error(`Architecture document must contain 1 to ${MAX_MARKDOWN_ARTIFACT_BYTES} UTF-8 bytes`);
  }
  const lines = normalized.split("\n");
  const h1 = lines.filter(line => /^#\s+\S/.test(line));
  if (h1.length !== 1) throw new Error("Architecture document must contain exactly one level-1 title");
  const headings = lines.filter(line => /^#{1,3}\s+\S/.test(line));
  const sectionHeadings = lines.filter(line => /^##\s+\S/.test(line)).map(line => line.replace(/^##\s+/, ""));
  if (sectionHeadings.length < 6) throw new Error("Architecture document must contain at least six level-2 sections");
  const architectureSections = ARCHITECTURE_SECTION_GROUPS
    .filter(group => sectionHeadings.some(heading => group.pattern.test(heading)))
    .map(group => group.name);
  if (architectureSections.length !== ARCHITECTURE_SECTION_GROUPS.length) {
    throw new Error(`Architecture document is missing required section groups: ${ARCHITECTURE_SECTION_GROUPS
      .map(group => group.name).filter(name => !architectureSections.includes(name)).join(", ")}`);
  }
  return {
    markdown: `${normalized}\n`,
    title: h1[0]!.replace(/^#\s+/, "").trim(),
    validation: {
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      headingCount: headings.length,
      architectureSections,
      documentKind: "architecture",
      utf8ReadbackValid: Buffer.from(bytes).toString("utf8") === `${normalized}\n`,
    },
  };
}

/**
 * Validates a managed Markdown Artifact. Full architecture documents keep the strict six-group
 * contract above. A release-acceptance record is a separate, bounded document shape because its
 * authoritative user-supplied bytes may intentionally use the four sections delivery,
 * architecture, reliability, and verification.
 */
export function validateMarkdownArtifact(markdown: string): ReturnType<typeof validateArchitectureMarkdown> {
  try {
    return validateArchitectureMarkdown(markdown);
  } catch (architectureError) {
    if (markdown.includes("\0")) throw architectureError;
    const normalized = normalizedMarkdown(markdown);
    const bytes = Buffer.from(`${normalized}\n`, "utf8");
    if (!normalized || bytes.byteLength > MAX_MARKDOWN_ARTIFACT_BYTES) throw architectureError;
    const lines = normalized.split("\n");
    const h1 = lines.filter(line => /^#\s+\S/.test(line));
    if (h1.length !== 1) throw architectureError;
    const title = h1[0]!.replace(/^#\s+/, "").trim();
    if (!/(?:验收|acceptance)/iu.test(title)) throw architectureError;
    const headings = lines.filter(line => /^#{1,3}\s+\S/.test(line));
    const sectionHeadings = lines.filter(line => /^##\s+\S/.test(line)).map(line => line.replace(/^##\s+/, ""));
    if (sectionHeadings.length < RELEASE_ACCEPTANCE_SECTION_GROUPS.length) {
      throw new Error("Release acceptance document must contain at least four level-2 sections");
    }
    const acceptanceSections = RELEASE_ACCEPTANCE_SECTION_GROUPS
      .filter(group => sectionHeadings.some(heading => group.pattern.test(heading)))
      .map(group => group.name);
    if (acceptanceSections.length !== RELEASE_ACCEPTANCE_SECTION_GROUPS.length) {
      throw new Error(`Release acceptance document is missing required section groups: ${RELEASE_ACCEPTANCE_SECTION_GROUPS
        .map(group => group.name).filter(name => !acceptanceSections.includes(name)).join(", ")}`);
    }
    return {
      markdown: `${normalized}\n`,
      title,
      validation: {
        sizeBytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        headingCount: headings.length,
        architectureSections: acceptanceSections,
        documentKind: "release-acceptance",
        utf8ReadbackValid: Buffer.from(bytes).toString("utf8") === `${normalized}\n`,
      },
    };
  }
}

export function architectureDocumentFilename(title: string): string {
  const stem = title.normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-")
    .replace(/[. ]+$/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 80) || "architecture-document";
  return `${stem}.md`;
}

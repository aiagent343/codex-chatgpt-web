import type { PresentationSpec, PresentationSlideSpec } from "./types";

const MAX_SPEC_CHARS = 256 * 1024;
const MAX_SLIDES = 60;
const MAX_BULLETS = 10;

function clean(value: string, max: number): string {
  const result = value.replace(/\0/g, "").replace(/\s+/g, " ").trim();
  return result.slice(0, max);
}

/**
 * Parse the product-owned semantic presentation format. The model writes prose
 * and bullet content only; no source code or serialization escapes are needed.
 *
 * # Deck title
 * Subtitle: Optional subtitle
 * ## Slide title
 * - First point
 * - Second point
 * Note: Optional speaker note
 */
export function parsePresentationMarkdown(markdown: string): PresentationSpec {
  if (!markdown.trim() || markdown.length > MAX_SPEC_CHARS) {
    throw new Error(`Presentation spec must contain 1 to ${MAX_SPEC_CHARS} characters`);
  }
  const lines = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const hasMarkdownHeadings = lines.some(line => /^#{1,2}\s+/.test(line.trim()));
  if (!hasMarkdownHeadings) {
    const blocks = lines.map(line => line.trim()).filter(Boolean);
    const title = clean(blocks.shift() ?? "", 160);
    let subtitle: string | undefined;
    if (/^(?:subtitle\s*:|副标题\s*[:：])/i.test(blocks[0] ?? "")) {
      subtitle = clean(blocks.shift()!.replace(/^(?:subtitle\s*:|副标题\s*[:：])/i, ""), 240);
    }
    const canUseTwoParagraphBlocks = blocks.length >= 2 && blocks.length % 2 === 0;
    const canUseThreeParagraphBlocks = blocks.length >= 3 && blocks.length % 3 === 0;
    if (!title || canUseTwoParagraphBlocks === canUseThreeParagraphBlocks) {
      throw new Error("Presentation spec needs Markdown headings or one unambiguous uniform 2/3-paragraph slide format");
    }
    const blockSize = canUseThreeParagraphBlocks ? 3 : 2;
    const slides: PresentationSlideSpec[] = [];
    for (let index = 0; index < blocks.length; index += blockSize) {
      slides.push({
        title: clean(blocks[index]!, 140),
        bullets: blocks
          .slice(index + 1, index + blockSize)
          .map(value => clean(value, 500)),
      });
    }
    if (slides.length > MAX_SLIDES) throw new Error(`Presentation spec must contain at most ${MAX_SLIDES} content slides`);
    return { title, ...(subtitle ? { subtitle } : {}), slides };
  }
  let title = "";
  let subtitle: string | undefined;
  let current: PresentationSlideSpec | null = null;
  const slides: PresentationSlideSpec[] = [];

  const commit = () => {
    if (!current) return;
    current.title = clean(current.title, 140);
    current.bullets = current.bullets.map(value => clean(value, 500)).filter(Boolean).slice(0, MAX_BULLETS);
    if (!current.title) throw new Error("Every presentation slide needs a title");
    if (current.note) current.note = clean(current.note, 1_000);
    slides.push(current);
    current = null;
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#\s+/.test(line) && !/^##\s+/.test(line)) {
      if (title) throw new Error("Presentation spec must contain exactly one deck title");
      title = clean(line.replace(/^#\s+/, ""), 160);
      continue;
    }
    if (/^subtitle\s*:/i.test(line) || /^副标题\s*[:：]/.test(line)) {
      subtitle = clean(line.replace(/^(?:subtitle\s*:|副标题\s*[:：])/i, ""), 240);
      continue;
    }
    if (/^##\s+/.test(line)) {
      commit();
      current = { title: line.replace(/^##\s+/, ""), bullets: [] };
      continue;
    }
    if (/^(?:note|备注)\s*[:：]/i.test(line)) {
      if (!current) throw new Error("A speaker note must belong to a slide");
      current.note = line.replace(/^(?:note|备注)\s*[:：]/i, "");
      continue;
    }
    if (/^(?:[-*+]\s+|\d+[.)]\s+)/.test(line)) {
      if (!current) throw new Error("A bullet must belong to a slide");
      current.bullets.push(line.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, ""));
      continue;
    }
    if (!current) {
      subtitle = clean([subtitle, line].filter(Boolean).join(" "), 240);
    } else {
      current.bullets.push(line);
    }
  }
  commit();
  if (!title) throw new Error("Presentation spec is missing a '# Deck title' heading");
  if (slides.length < 1 || slides.length > MAX_SLIDES) {
    throw new Error(`Presentation spec must contain 1 to ${MAX_SLIDES} content slides`);
  }
  return { title, ...(subtitle ? { subtitle } : {}), slides };
}

export function presentationFilename(title: string): string {
  const stem = title
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-")
    .replace(/[. ]+$/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 80) || "presentation";
  return `${stem}.pptx`;
}

export const PRESENTATION_MARKDOWN_FORMAT = `# 演示文稿标题
Subtitle: 可选副标题

## 第一个内容页标题
- 关键观点一
- 关键观点二

## 第二个内容页标题
- 关键观点一
- 关键观点二
`;

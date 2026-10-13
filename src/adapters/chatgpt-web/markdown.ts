import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { ChatGptWebAdapterError, nativeToolPresentationDiagnostic } from "./adapter-error";

const turndown = new TurndownService({
  headingStyle: "atx",
  bulletListMarker: "-",
  codeBlockStyle: "fenced",
  fence: "```",
  emDelimiter: "*",
  strongDelimiter: "**",
  linkStyle: "inlined",
});
// Restore non-structural identifier underscores only where Turndown itself escapes
// ordinary text. A global post-pass would also remove literal backslashes from CODE.
const escapeMarkdownText = turndown.escape.bind(turndown);
turndown.escape = text => escapeMarkdownText(text)
  .replace(/(?<=[\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu, "_");
turndown.use(gfm);
turndown.remove(["button", "script", "style"]);
turndown.addRule("removeImages", {
  filter: node => ["IMG", "PICTURE", "SOURCE"].includes(node.nodeName),
  replacement: () => "",
});
turndown.addRule("removeSvg", {
  filter: node => node.nodeName === "SVG",
  replacement: () => "",
});
turndown.addRule("compactListItem", {
  filter: "li",
  replacement: (content, node, options) => {
    const parent = node.parentNode as HTMLElement | null;
    let prefix = `${options.bulletListMarker} `;
    if (parent?.nodeName === "OL") {
      const start = Number(parent.getAttribute("start") ?? "1");
      const index = Array.prototype.indexOf.call(parent.children, node) as number;
      prefix = `${start + index}. `;
    }
    const normalized = content
      .replace(/^\n+|\n+$/g, "")
      .replace(/\n/g, `\n${" ".repeat(prefix.length)}`);
    return `${prefix}${normalized}${node.nextSibling ? "\n" : ""}`;
  },
});

export function chatGptHtmlToMarkdown(html: string): string {
  if (!html.trim()) return "";
  return turndown.turndown(html).trim();
}

const NATIVE_RELAY_FINAL_DECISION_MARKER = "[[[DECISION_FINAL]]]";
const NATIVE_RELAY_PROTOCOL_MARKER = /\[\[\[[A-Z0-9_]+(?::[a-f0-9]{32})?\]\]\]/g;
const NATIVE_RELAY_FINAL_ENVELOPE = /^\s*\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:[a-f0-9]{32}\]\]\]\s*\[\[\[DECISION_FINAL\]\]\]/;
const NATIVE_RELAY_VERIFIER_FINAL_ENVELOPE = /^\s*\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:[a-f0-9]{32}\]\]\]\s*\[\[\[DECISION_FINAL\]\]\]\s*\[\[\[FINAL_BEGIN:[a-f0-9]{32}\]\]\]\s*<ZLP_VERIFY\s+nonce="[a-f0-9]{32}">/;

/**
 * Keeps native tool-call frames byte-for-byte lossless while restoring Markdown structure inside
 * a rendered DECISION_FINAL frame. ChatGPT's DOM textContent intentionally drops presentation
 * markup, so a semantic heading such as `<h2>Scope</h2>` otherwise reaches Codex as plain text.
 * Protocol markers are protected before Turndown runs because its normal escaping would make the
 * nonce-framed envelope unparsable.
 */
export function chatGptProtocolTextFromDom(
  protocolText: string, html: string, toolFrameProtected = false,
  presentation?: { reason: string; jsonError?: unknown },
): string {
  // Called only after completed-generation evidence. Do not let a known JSON
  // presentation failure fall through as renderer text (including its UI label)
  // and become an unrelated invalid-nonce error in the semantic frame parser.
  if (!toolFrameProtected && presentation?.reason === "invalid_json") {
    const diagnostic = nativeToolPresentationDiagnostic(presentation.jsonError);
    throw new ChatGptWebAdapterError("Completed tool code block is not valid JSON; no tool was dispatched", {
      status: 422, errorType: "invalid_request_error", code: "native_tool_presentation_invalid_json",
      retryable: false, metadata: { generationComplete: true, toolDispatched: false,
        ...(diagnostic ? { jsonErrorKind: diagnostic.kind,
          jsonErrorCharacter: diagnostic.character, jsonErrorPosition: diagnostic.position } : {}) },
    });
  }
  // A JSON-string-looking reply rendered as ordinary prose is also unprotected.
  // Preserve that presentation cause for bounded regeneration instead of letting
  // its leading quote become a misleading invalid-nonce error. This only rejects:
  // never strip the quote, decode renderer text, or repair/admit its commands.
  if ((/^\s*\{/.test(protocolText)
    || /^\s*"?\s*\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:[a-f0-9]{32}\]\]\]\s*\[\[\[DECISION_TOOL_CALLS?\]\]\]/.test(protocolText))
    && !toolFrameProtected) {
    throw new ChatGptWebAdapterError("ChatGPT tool envelope was not protected by the single JSON code block; refusing potentially altered command text", {
      status: 422, errorType: "invalid_request_error", code: "native_tool_presentation_unprotected",
      retryable: false, metadata: { generationComplete: true, toolDispatched: false },
    });
  }
  if (!NATIVE_RELAY_FINAL_ENVELOPE.test(protocolText)) return protocolText;
  // The completion verifier's inner envelope is itself a byte-exact machine protocol, not
  // user-facing Markdown. Turndown would escape identifiers such as ZLP_VERIFY and REASON_CODE.
  if (NATIVE_RELAY_VERIFIER_FINAL_ENVELOPE.test(protocolText)) return protocolText;

  const markers = [...new Set(protocolText.match(NATIVE_RELAY_PROTOCOL_MARKER) ?? [])];
  if (!markers.includes(NATIVE_RELAY_FINAL_DECISION_MARKER)) return protocolText;

  let placeholderPrefix = "JDCLOUDNATIVERELAYMARKERPLACEHOLDER";
  while (html.includes(placeholderPrefix) || protocolText.includes(placeholderPrefix)) {
    placeholderPrefix += "X";
  }
  let protectedHtml = html;
  const protectedMarkers = markers.map((relayMarker, index) => {
    const placeholder = `${placeholderPrefix}${index}TOKEN`;
    protectedHtml = protectedHtml.replaceAll(relayMarker, placeholder);
    return { relayMarker, placeholder };
  });

  let markdown = chatGptHtmlToMarkdown(protectedHtml);
  for (const { relayMarker, placeholder } of protectedMarkers) {
    markdown = markdown.replaceAll(placeholder, relayMarker);
    // Inline spans or HTML entities can split a visible marker, so it was not a literal
    // substring of the HTML above. Turndown joins these text nodes but escapes brackets.
    // Restore only that exact escaped form of a marker already present in protocolText;
    // never synthesize missing markers, normalize their nonce, or unescape answer content.
    const escapedMarker = relayMarker.replace(/[\[\]]/g, "\\$&");
    // A span boundary immediately beside an underscore makes it a text-node edge,
    // so Turndown retains that escape. Accept only optional underscore escapes in
    // this exact already-observed marker, never unescape ordinary answer/code text.
    const escapedMarkerPattern = escapedMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replaceAll("_", String.raw`\\?_`);
    markdown = markdown.replace(new RegExp(escapedMarkerPattern, "g"), relayMarker);
  }
  const missingMarker = markers.find(relayMarker => !markdown.includes(relayMarker));
  if (missingMarker) {
    throw new Error(`ChatGPT DECISION_FINAL Markdown serialization lost protocol marker ${missingMarker}`);
  }
  return markdown;
}

export interface ChatGptMarkdownSegment {
  key: string;
  html: string;
  text: string;
  group?: string;
  streamable: boolean;
}

interface ChatGptMarkdownCandidate extends ChatGptMarkdownSegment {
  changedAt: number;
  streamableAt?: number;
}

interface CommittedChatGptMarkdownSegment {
  key: string;
  text: string;
}

/**
 * Converts structurally completed ChatGPT DOM blocks into an append-only Markdown stream.
 *
 * ChatGPT can rewrite old HTML while hydrating citations and controls, so a character prefix is
 * not a safe commit boundary. The browser supplies semantic blocks and marks a block streamable
 * only after a following block exists. Each completed block must then remain byte-stable for the
 * configured window. Once committed, presentation-only HTML rewrites are harmless; changing its
 * visible text is an explicit protocol error because Responses deltas cannot be retracted.
 */
export class ChatGptMarkdownBuffer {
  private readonly candidates = new Map<number, ChatGptMarkdownCandidate>();
  private readonly committed: CommittedChatGptMarkdownSegment[] = [];
  private latest: ChatGptMarkdownSegment[] = [];
  private markdown = "";
  private lastGroup: string | undefined;

  constructor(
    private readonly transform: (markdown: string) => string = markdown => markdown,
    private readonly stabilityMs = 750,
  ) {
    if (!Number.isFinite(stabilityMs) || stabilityMs < 0) {
      throw new Error("ChatGPT Markdown stability window must be a non-negative finite number");
    }
  }

  observe(segments: ChatGptMarkdownSegment[], now = Date.now()): string {
    this.assertCommittedPrefix(segments);
    this.latest = segments.map(segment => ({ ...segment }));

    for (let index = this.committed.length; index < segments.length; index += 1) {
      const segment = segments[index]!;
      const previous = this.candidates.get(index);
      const unchanged = previous
        && previous.key === segment.key
        && previous.html === segment.html
        && previous.text === segment.text
        && previous.group === segment.group;
      this.candidates.set(index, {
        ...segment,
        changedAt: unchanged ? previous.changedAt : now,
        ...(segment.streamable ? {
          streamableAt: unchanged && previous.streamableAt !== undefined
            ? previous.streamableAt
            : now,
        } : {}),
      });
    }
    for (const index of this.candidates.keys()) {
      if (index >= segments.length) this.candidates.delete(index);
    }

    let delta = "";
    while (this.committed.length < segments.length) {
      const index = this.committed.length;
      const candidate = this.candidates.get(index);
      if (!candidate?.streamable || candidate.streamableAt === undefined) break;
      if (now - Math.max(candidate.changedAt, candidate.streamableAt) < this.stabilityMs) break;
      delta += this.commit(candidate);
      this.committed.push({ key: candidate.key, text: candidate.text });
      this.candidates.delete(index);
    }
    return delta;
  }

  finish(): { markdown: string; delta: string } {
    this.assertCommittedPrefix(this.latest);
    let delta = "";
    for (let index = this.committed.length; index < this.latest.length; index += 1) {
      const segment = this.latest[index]!;
      delta += this.commit(segment);
      this.committed.push({ key: segment.key, text: segment.text });
    }
    this.candidates.clear();
    return { markdown: this.markdown, delta };
  }

  private assertCommittedPrefix(segments: ChatGptMarkdownSegment[]): void {
    if (segments.length < this.committed.length) {
      throw new Error("ChatGPT removed a completed text block that was already streamed to Codex");
    }
    for (let index = 0; index < this.committed.length; index += 1) {
      const previous = this.committed[index]!;
      const current = segments[index]!;
      if (current.key !== previous.key || current.text !== previous.text) {
        throw new Error("ChatGPT changed a completed text block that was already streamed to Codex");
      }
    }
  }

  private commit(segment: ChatGptMarkdownSegment): string {
    const block = this.transform(chatGptHtmlToMarkdown(segment.html));
    if (!block) return "";
    const separator = this.markdown
      ? segment.group !== undefined && segment.group === this.lastGroup ? "\n" : "\n\n"
      : "";
    const delta = `${separator}${block}`;
    this.markdown += delta;
    this.lastGroup = segment.group;
    return delta;
  }
}

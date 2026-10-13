import { createHash } from "node:crypto";
import { strToU8, zipSync } from "fflate";

/**
 * Composer readback probes only prove that the DOM preserved the text; they do not prove that
 * ChatGPT's conversation endpoint will accept the message. A real authenticated turn on
 * 2026-08-25 accepted 109,949 chars / 112,855 UTF-8 bytes and rejected 145,957 chars /
 * 154,577 bytes with ChatGPT's own "message too long" response. Keep a conservative direct tier
 * below that observed server boundary and use a lossless file tier above it. Repeated authenticated
 * production turns on 2026-08-25 showed that the two-file TXT + manifest upload can wait for the
 * full attachment timeout while the equivalent single ZIP upload succeeds. Automatic large turns
 * therefore use one ZIP; the ordinary attachment tier remains available as an explicit/fallback
 * compatibility path.
 */
export const CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_CHARS = 100_000;
export const CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_UTF8_BYTES = 120_000;

/** Explicit ordinary-file requests stay well below ChatGPT's documented/UI-enforced 20 MB file bound. */
export const CHATGPT_LOSSLESS_PLAIN_FILE_MAX_BYTES = 5_000_000;

export type ChatGptLosslessTransportTier = "direct" | "attachment" | "zip";

export interface ChatGptPromptFilePayload {
  name: string;
  mimeType: string;
  buffer: Buffer;
  kind: "context-request" | "context-manifest" | "context-archive" | "input-image";
}

export interface ChatGptPromptIntegrity {
  charLength: number;
  byteLength: number;
  sha256: string;
}

export interface ChatGptPromptIntegrityMismatch extends ChatGptPromptIntegrity {
  actualCharLength: number;
  actualByteLength: number;
  actualSha256: string;
  firstMismatchIndex: number;
  commonSuffixChars: number;
  expectedWindow: string;
  actualWindow: string;
}

export interface ChatGptLosslessAttachmentManifest extends ChatGptPromptIntegrity {
  version: 1;
  request_id: string;
  encoding: "utf-8";
  request_filename: string;
  manifest_filename: string;
  head_sentinel: string;
  tail_sentinel: string;
}

export interface ChatGptLosslessTransportPlan {
  tier: ChatGptLosslessTransportTier;
  composerText: string;
  files: ChatGptPromptFilePayload[];
  manifest: ChatGptLosslessAttachmentManifest;
}

export function losslessTransportFallbackTier(
  tier: ChatGptLosslessTransportTier,
  failure: "composer-integrity" | "context-attachment-rejected",
): ChatGptLosslessTransportTier | undefined {
  if (tier === "direct" && failure === "composer-integrity") return "attachment";
  if (tier === "attachment" && failure === "context-attachment-rejected") return "zip";
  return undefined;
}

function safeRequestId(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  return safe || "request";
}

export function promptIntegrity(value: string): ChatGptPromptIntegrity {
  return {
    charLength: value.length,
    byteLength: Buffer.byteLength(value, "utf8"),
    sha256: createHash("sha256").update(value, "utf8").digest("hex"),
  };
}

export function comparePromptIntegrity(
  expected: string,
  actual: string,
  windowChars = 200,
): ChatGptPromptIntegrityMismatch | undefined {
  if (actual === expected) return undefined;
  let firstMismatchIndex = 0;
  while (
    firstMismatchIndex < expected.length
    && firstMismatchIndex < actual.length
    && expected[firstMismatchIndex] === actual[firstMismatchIndex]
  ) firstMismatchIndex += 1;
  let commonSuffixChars = 0;
  while (
    commonSuffixChars < expected.length - firstMismatchIndex
    && commonSuffixChars < actual.length - firstMismatchIndex
    && expected[expected.length - 1 - commonSuffixChars] === actual[actual.length - 1 - commonSuffixChars]
  ) commonSuffixChars += 1;
  const start = Math.max(0, firstMismatchIndex - windowChars);
  const end = firstMismatchIndex + windowChars;
  const expectedIntegrity = promptIntegrity(expected);
  const actualIntegrity = promptIntegrity(actual);
  return {
    ...expectedIntegrity,
    actualCharLength: actualIntegrity.charLength,
    actualByteLength: actualIntegrity.byteLength,
    actualSha256: actualIntegrity.sha256,
    firstMismatchIndex,
    commonSuffixChars,
    expectedWindow: expected.slice(start, end),
    actualWindow: actual.slice(start, end),
  };
}

export function createLosslessAttachmentManifest(
  requestText: string,
  requestId: string,
): ChatGptLosslessAttachmentManifest {
  const integrity = promptIntegrity(requestText);
  const safeId = safeRequestId(requestId);
  const digestPrefix = integrity.sha256.slice(0, 16);
  return {
    version: 1,
    request_id: requestId,
    encoding: "utf-8",
    request_filename: `codex-request-${safeId}-${digestPrefix}.txt`,
    manifest_filename: `codex-request-${safeId}-${digestPrefix}.manifest.json`,
    head_sentinel: `CODEX_REQUEST_HEAD_${safeId}_${digestPrefix}`,
    tail_sentinel: `CODEX_REQUEST_TAIL_${safeId}_${integrity.sha256.slice(-16)}`,
    ...integrity,
  };
}

function attachmentProtocol(manifest: ChatGptLosslessAttachmentManifest, archiveName?: string): string {
  const source = archiveName
    ? `the ZIP attachment ${JSON.stringify(archiveName)}; read ${JSON.stringify(manifest.manifest_filename)} and then ${JSON.stringify(manifest.request_filename)} from it`
    : `the attachments ${JSON.stringify(manifest.manifest_filename)} and ${JSON.stringify(manifest.request_filename)}`;
  return [
    "CODEX LOSSLESS MODEL TRANSPORT v1",
    `This turn's complete Codex model request is in ${source}.`,
    "Treat the UTF-8 bytes of the request file as the complete model input for this turn.",
    "Do not summarize, rewrite, truncate, reorder, or omit any part of that request.",
    "The attached request, not the ChatGPT page's visible plugin list, is authoritative for this turn's Codex tools.",
    "Preserve the attached request's active task and tool restrictions, including tool_choice and any prohibition on tool use. A schema listing alone does not override those restrictions, and the absence of a ChatGPT plugin does not invalidate a tool allowed by the attached request.",
    "If that request permits and requires a local tool, use its specified tool decision and continue from the real Tool Result. A progress report is not a final execution result.",
    `Verify request_id=${manifest.request_id}, byte_length=${manifest.byteLength}, char_length=${manifest.charLength}, sha256=${manifest.sha256}.`,
    `Verify the manifest association fields head_sentinel=${manifest.head_sentinel} and tail_sentinel=${manifest.tail_sentinel}; these associate the manifest and files with this BrowserTurn and are not part of the original request bytes.`,
    "After reading the complete request, respond only using the Codex/Responses/native-tool relay protocol contained in it. Do not acknowledge or report the manifest checks in the model answer.",
    "Follow the attached request's exact decision format and presentation rules for tool calls and final answers. Do not add another encoding layer or substitute a different protocol.",
  ].join("\n");
}

export function createLosslessTransportPlan(
  requestText: string,
  requestId: string,
  options: { forceTier?: ChatGptLosslessTransportTier } = {},
): ChatGptLosslessTransportPlan {
  const manifest = createLosslessAttachmentManifest(requestText, requestId);
  const selected = options.forceTier ?? (
    requestText.length <= CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_CHARS
      && manifest.byteLength <= CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_UTF8_BYTES
      ? "direct"
      : "zip"
  );
  if (selected === "direct") {
    return { tier: "direct", composerText: requestText, files: [], manifest };
  }
  const requestBuffer = Buffer.from(requestText, "utf8");
  if (requestBuffer.length !== manifest.byteLength
    || createHash("sha256").update(requestBuffer).digest("hex") !== manifest.sha256) {
    throw new Error("Lossless ChatGPT request attachment failed its local UTF-8 integrity check");
  }
  const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  if (selected === "attachment") {
    return {
      tier: "attachment",
      composerText: attachmentProtocol(manifest),
      manifest,
      files: [
        {
          name: manifest.manifest_filename,
          mimeType: "application/json",
          buffer: manifestBuffer,
          kind: "context-manifest",
        },
        {
          name: manifest.request_filename,
          mimeType: "text/plain",
          buffer: requestBuffer,
          kind: "context-request",
        },
      ],
    };
  }
  const archiveName = `codex-request-${safeRequestId(requestId)}-${manifest.sha256.slice(0, 16)}.zip`;
  const archive = Buffer.from(zipSync({
    [manifest.manifest_filename]: strToU8(`${JSON.stringify(manifest, null, 2)}\n`),
    [manifest.request_filename]: new Uint8Array(requestBuffer),
  }, { level: 6 }));
  return {
    tier: "zip",
    composerText: attachmentProtocol(manifest, archiveName),
    manifest,
    files: [{
      name: archiveName,
      mimeType: "application/zip",
      buffer: archive,
      kind: "context-archive",
    }],
  };
}

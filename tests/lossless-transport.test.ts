import { expect, test } from "bun:test";
import { strFromU8, unzipSync } from "fflate";
import {
  CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_CHARS,
  CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_UTF8_BYTES,
  comparePromptIntegrity,
  createLosslessTransportPlan,
  losslessTransportFallbackTier,
  promptIntegrity,
} from "../src/adapters/chatgpt-web/lossless-transport";

const specialText = [
  "ASCII and 中文",
  String.raw`C:\Users\PC\.ssh\key`,
  `quotes: "double" and 'single'`,
  "JSON: {\"array\":[1,2],\"path\":\"F:\\\\project\\\\.runtime_data\"}",
  "line one\r\nline two\nline three",
  "HEAD_SENTINEL_71a2",
  "TAIL_SENTINEL_f09e",
].join("\n");

test("LOSSLESS_DIRECT_SMALL_PAYLOAD preserves the exact source string", () => {
  const plan = createLosslessTransportPlan(specialText, "req-direct");
  expect(plan.tier).toBe("direct");
  expect(plan.composerText).toBe(specialText);
  expect(plan.files).toEqual([]);
  expect(plan.manifest).toMatchObject(promptIntegrity(specialText));
});

test("direct transport stays below both observed server-side char and UTF-8 byte bounds", () => {
  const charBound = "a".repeat(CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_CHARS);
  expect(createLosslessTransportPlan(charBound, "char-bound").tier).toBe("direct");
  expect(createLosslessTransportPlan(`${charBound}a`, "char-over").tier).toBe("zip");

  const multibyte = "中".repeat(Math.floor(CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_UTF8_BYTES / 3) + 1);
  expect(multibyte.length).toBeLessThan(CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_CHARS);
  expect(Buffer.byteLength(multibyte, "utf8")).toBeGreaterThan(CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_UTF8_BYTES);
  expect(createLosslessTransportPlan(multibyte, "byte-over").tier).toBe("zip");
});

test("LARGE_PAYLOAD_SHA_VERIFIED automatically uses one ZIP and preserves exact UTF-8 bytes", () => {
  const source = `${specialText}\n${"大\\\"{[]}\r\n".repeat(24_000)}`;
  expect(source.length).toBeGreaterThan(CHATGPT_DIRECT_COMPOSER_PREFERRED_MAX_CHARS);
  const plan = createLosslessTransportPlan(source, "req-large-附件");
  expect(plan.tier).toBe("zip");
  expect(plan.composerText.length).toBeLessThan(2_000);
  expect(plan.composerText).toContain("Do not summarize, rewrite, truncate, reorder, or omit");
  expect(plan.composerText).toContain("are not part of the original request bytes");
  expect(plan.composerText).toContain("the absence of a ChatGPT plugin does not invalidate a tool allowed by the attached request");
  expect(plan.composerText).toContain("including tool_choice and any prohibition on tool use");
  expect(plan.composerText).toContain("Do not acknowledge or report the manifest checks");

  expect(plan.files).toHaveLength(1);
  const archive = unzipSync(new Uint8Array(plan.files[0]!.buffer));
  const requestText = strFromU8(archive[plan.manifest.request_filename]!);
  expect(requestText).toBe(source);
  expect(Buffer.byteLength(requestText, "utf8")).toBe(Buffer.byteLength(source, "utf8"));
  expect(JSON.parse(strFromU8(archive[plan.manifest.manifest_filename]!))).toEqual(plan.manifest);
  expect(promptIntegrity(requestText)).toEqual(promptIntegrity(source));
});

test("LARGE_PAYLOAD_NO_SEMANTIC_SUMMARY keeps full source bytes outside the fixed protocol", () => {
  const source = `HEAD\n${"原始上下文-不可摘要\\\n".repeat(20_000)}TAIL`;
  const plan = createLosslessTransportPlan(source, "no-summary");
  expect(plan.tier).toBe("zip");
  const archive = unzipSync(new Uint8Array(plan.files[0]!.buffer));
  expect(strFromU8(archive[plan.manifest.request_filename]!)).toBe(source);
  expect(plan.composerText).not.toContain("原始上下文-不可摘要");
  expect(plan.composerText).toContain("Do not summarize, rewrite, truncate, reorder, or omit");
});

test("LARGE_PAYLOAD_NO_SILENT_TRUNCATION reports equal-length mutation at the exact index", () => {
  const expected = `${"a".repeat(199_963)}\\.hidden\nTAIL_UNIQUE`;
  const actual = `${"a".repeat(199_963)}.\\hidden\nTAIL_UNIQUE`;
  expect(actual.length).toBe(expected.length);
  const mismatch = comparePromptIntegrity(expected, actual);
  expect(mismatch?.firstMismatchIndex).toBe(199_963);
  expect(mismatch?.actualCharLength).toBe(expected.length);
  expect(mismatch?.sha256).not.toBe(mismatch?.actualSha256);
  expect(mismatch?.expectedWindow).toContain("\\.hidden");
  expect(mismatch?.actualWindow).toContain(".\\hidden");
});

test("TRANSPORT_FALLBACK_AUTOMATIC is bounded direct to attachment to ZIP", () => {
  expect(losslessTransportFallbackTier("direct", "composer-integrity")).toBe("attachment");
  expect(losslessTransportFallbackTier("attachment", "context-attachment-rejected")).toBe("zip");
  expect(losslessTransportFallbackTier("zip", "context-attachment-rejected")).toBeUndefined();
  expect(losslessTransportFallbackTier("direct", "context-attachment-rejected")).toBeUndefined();
});

test("explicit ordinary attachment compatibility path remains lossless", () => {
  const source = `${specialText}\n${"兼容附件\\\n".repeat(20_000)}`;
  const plan = createLosslessTransportPlan(source, "explicit-attachment", { forceTier: "attachment" });
  expect(plan.tier).toBe("attachment");
  expect(plan.files.find(file => file.kind === "context-request")?.buffer.toString("utf8")).toBe(source);
  expect(JSON.parse(plan.files.find(file => file.kind === "context-manifest")!.buffer.toString("utf8")))
    .toEqual(plan.manifest);
});

test("ZIP tier preserves original request and manifest bytes", () => {
  const source = `${specialText}\n${"0123456789中文\\\n".repeat(1000)}`;
  const plan = createLosslessTransportPlan(source, "req-zip", { forceTier: "zip" });
  expect(plan.tier).toBe("zip");
  const archive = unzipSync(new Uint8Array(plan.files[0]!.buffer));
  expect(strFromU8(archive[plan.manifest.request_filename]!)).toBe(source);
  expect(JSON.parse(strFromU8(archive[plan.manifest.manifest_filename]!))).toEqual(plan.manifest);
  expect(plan.composerText).toContain(plan.files[0]!.name);
});

test("property-style request transport round-trips mixed Unicode and control characters", () => {
  const pieces = [
    "A", "中", "文", "\\", "\\.", "\"", "'", "\r", "\n", "\r\n", "{", "}", "[", "]",
    "(", ")", "$()", "$_", "|", ";", "`", " ", "\t", "😀",
  ];
  let state = 0x7a11c0de;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  for (let sample = 0; sample < 250; sample += 1) {
    let source = `HEAD_${sample}_`;
    const count = 1 + (next() % 600);
    for (let index = 0; index < count; index += 1) source += pieces[next() % pieces.length];
    source += `_TAIL_${sample}`;
    const plan = createLosslessTransportPlan(source, `property-${sample}`, {
      forceTier: sample % 2 === 0 ? "attachment" : "zip",
    });
    if (plan.tier === "attachment") {
      expect(plan.files.find(file => file.kind === "context-request")!.buffer.toString("utf8")).toBe(source);
    } else {
      const archive = unzipSync(new Uint8Array(plan.files[0]!.buffer));
      expect(strFromU8(archive[plan.manifest.request_filename]!)).toBe(source);
    }
  }
});

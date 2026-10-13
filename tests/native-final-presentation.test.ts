import { expect, test } from "bun:test";
import { chatGptHtmlToMarkdown, chatGptProtocolTextFromDom } from "../src/adapters/chatgpt-web/markdown";
import { encodeNativeToolRelayFrame, parseNativeToolRelayFrame } from "../src/adapters/chatgpt-web/native-relay-frame";
import type { CodexParsedRequest } from "../src/types";

const nonce = "0123456789abcdef0123456789abcdef";
const parsed = { context: { messages: [], tools: [] }, options: { toolChoice: "auto" } } as unknown as CodexParsedRequest;
const begin = "[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:" + nonce + "]]]";
const decision = "[[[DECISION_FINAL]]]";
const finalBegin = "[[[FINAL_BEGIN:" + nonce + "]]]";
const finalEnd = "[[[FINAL_END:" + nonce + "]]]";
const end = "[[[JDCLOUD_NATIVE_RELAY_V4_END:" + nonce + "]]]";
const markers = [begin, decision, finalBegin, finalEnd, end];
const frame = encodeNativeToolRelayFrame({ decision: "final", content: "结果\nsum_value: 91" }, nonce);

function html(render: (text: string) => string): string {
  return "<p>" + [begin, decision, finalBegin].map(render).join("") + "</p>"
    + "<h2>结果</h2><ul><li>sum_value: 91" + [finalEnd, end].map(render).join("") + "</li></ul>";
}
function check(rendered: string): void {
  const result = chatGptProtocolTextFromDom(frame, rendered);
  for (const marker of markers) expect(result).toContain(marker);
  expect(parseNativeToolRelayFrame(result, nonce, parsed)).toMatchObject({
    type: "final", content: "\n\n## 结果\n\n- sum_value: 91",
  });
}

// Structural regression fixture, not a claim to be a verbatim production HTML capture.
test("unsplit FINAL control retains existing paragraph-to-heading whitespace", () => {
  check(html(text => text));
});

// The real receipt shows plain protocol markers spanning span/text nodes with no code block.
test("FINAL marker spanning inline text nodes retains envelope and Markdown", () => {
  check(html(text => "<span>" + text.slice(0, 32) + "</span>" + text.slice(32)));
});

test("FINAL marker survives a span boundary at every character position", () => {
  for (const marker of markers) {
    for (let split = 1; split < marker.length; split += 1) {
      check(html(text => text === marker
        ? "<span>" + text.slice(0, split) + "</span><span>" + text.slice(split) + "</span>"
        : text));
    }
  }
});

test("FINAL marker serialized as HTML entities remains byte exact", () => {
  check(html(text => text.replaceAll("[", "&#91;").replaceAll("]", "&#93;").replaceAll("_", "&#95;")));
});

test("missing, different-nonce, and whitespace-altered markers are still rejected", () => {
  for (const changed of [
    html(text => text === end ? "" : text),
    html(text => text === end ? text.replace(nonce, "a".repeat(32)) : text),
    html(text => text === end ? text.slice(0, 8) + " " + text.slice(8) : text),
    html(text => text === end ? "<script>" + text + "</script>" : text),
  ]) {
    expect(() => chatGptProtocolTextFromDom(frame, changed)).toThrow("lost protocol marker");
  }
});

test("wrong expected nonce still fails the existing strict frame parser", () => {
  const result = chatGptProtocolTextFromDom(frame, html(text => "<span>" + text.slice(0, 5) + "</span>" + text.slice(5)));
  expect(() => parseNativeToolRelayFrame(result, "a".repeat(32), parsed)).toThrow();
});

test("tool and machine verifier envelopes do not enter FINAL unescaping", () => {
  const tool = encodeNativeToolRelayFrame({ decision: "tool_call", calls: [{ name: "shell_command", arguments: { command: "Write-Output $x.Name" } }] }, nonce);
  expect(() => chatGptProtocolTextFromDom(tool, html(x => x))).toThrow("refusing potentially altered command text");
  expect(chatGptProtocolTextFromDom(tool, "irrelevant", true)).toBe(tool);
  const verifier = encodeNativeToolRelayFrame({ decision: "final", content: '<ZLP_VERIFY nonce="' + nonce + '"><REASON_CODE>some_value</REASON_CODE></ZLP_VERIFY>' }, nonce);
  expect(chatGptProtocolTextFromDom(verifier, "irrelevant")).toBe(verifier);
});

test("non-envelope content and ordinary Markdown escaping remain unchanged", () => {
  const ordinary = "[x] _word_";
  expect(chatGptProtocolTextFromDom(ordinary, "<p>" + ordinary + "</p>")).toBe(ordinary);
  const special = encodeNativeToolRelayFrame({ decision: "final", content: "[label] _word_ end" }, nonce);
  const rendered = "<p>" + [begin, decision, finalBegin].join("") + "[label] _word_ end" + finalEnd + end + "</p>";
  const result = chatGptProtocolTextFromDom(special, rendered);
  expect(parseNativeToolRelayFrame(result, nonce, parsed)).toMatchObject({ type: "final", content: String.raw`\[label\] \_word\_ end` });
});

test("code literals keep backslash-underscore while ordinary identifiers stay readable", () => {
  expect(chatGptHtmlToMarkdown('<p>sum_value <code>A\\_B</code> _word_</p>'))
    .toBe('sum_value `A\\_B` \\_word\\_');
  const literal = '\t标题："文本往返"\nC:\\样本\\alpha\\beta.txt A\\_B\n左\t右\n\n';
  const converted = chatGptHtmlToMarkdown('<pre><code>' + literal + '</code></pre>');
  expect(converted).toContain(literal);
});

test("normalized preformatted FINAL preserves internal fences and exact code text", () => {
  const literal = '\tfirst\n```\n````\nA\\_B\n\n';
  const frame = encodeNativeToolRelayFrame({ decision: "final", content: literal }, nonce);
  const rendered = '<p>' + [begin, decision, finalBegin].join('') + '</p><pre><code>'
    + literal + '</code></pre><p>' + finalEnd + end + '</p>';
  const result = chatGptProtocolTextFromDom(frame, rendered);
  const parsedFinal = parseNativeToolRelayFrame(result, nonce, parsed);
  expect(parsedFinal).toMatchObject({ type: "final" });
  expect(result).toContain('`````\n' + literal + '`````');
});

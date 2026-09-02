import { expect, test } from "bun:test";
import {
  summarizeNativeResponsesRequest,
  summarizeNativeResponsesWireTerminal,
  summarizeNativeDecisionError,
  summarizeMalformedNativeRelay,
  summarizeNativeVisibleText,
} from "../src/diagnostics/native-responses";

test("native request diagnostics expose only shapes and keyed fingerprints", () => {
  const secret = "PRIVATE_PROMPT_DO_NOT_LOG";
  const summary = summarizeNativeResponsesRequest({
    model: "chatgpt-web/high",
    input: [{
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: secret }],
    }],
    client_metadata: {
      "x-codex-turn-metadata": JSON.stringify({ turn_id: "turn_private" }),
      PRIVATE_METADATA_FIELD: "private-value",
    },
  });
  const encoded = JSON.stringify(summary);

  expect(encoded).not.toContain(secret);
  expect(encoded).not.toContain("turn_private");
  expect(encoded).not.toContain("PRIVATE_METADATA_FIELD");
  expect(encoded).not.toContain("private-value");
  expect(encoded).toContain("fingerprint");
  expect(encoded).toContain('"field":"input"');
});

test("native request diagnostics distinguish a volatile top-level reconnect field", () => {
  const first = summarizeNativeResponsesRequest({
    input: [{ type: "message", role: "user", content: "same" }],
    client_metadata: { attempt: 1 },
  });
  const retry = summarizeNativeResponsesRequest({
    input: [{ type: "message", role: "user", content: "same" }],
    client_metadata: { attempt: 2 },
  });

  expect(first).not.toEqual(retry);
  expect(JSON.stringify(first)).not.toContain("same");
});

test("visible-text diagnostics locate invalid escapes without retaining response content", () => {
  const secret = "PRIVATE_COMMAND";
  const summary = summarizeNativeVisibleText(
    String.raw`{"decision":"tool_call","arguments":{"command":"${secret}\_x"}}`,
  );
  const encoded = JSON.stringify(summary);

  expect(encoded).not.toContain(secret);
  expect(summary.directJson).toBe("invalid");
  expect(summary.directJsonErrorCategory).toBe("invalid_escape");
  expect(summary.invalidEscapes).toEqual([
    expect.objectContaining({ nextCodePoint: "_".codePointAt(0) }),
  ]);
});

test("decision-error diagnostics classify and fingerprint without retaining parser input", () => {
  const secret = "PRIVATE_INVALID_DECISION";
  const summary = summarizeNativeDecisionError(
    new Error(`Unknown ChatGPT native tool relay decision: ${secret}`),
  );

  expect(summary.category).toBe("unknown_decision");
  expect(JSON.stringify(summary)).not.toContain(secret);
  expect(summary.messageFingerprint).toBeString();
});

test("decision-error diagnostics retain only allowlisted pre-dispatch frame evidence", () => {
  const secret = "Bearer PRIVATE_TOOL_SECRET";
  const error = Object.assign(new Error(secret), {
    name: "NativeToolRelayDecisionError",
    code: "invalid_freeform_input_contract",
    phase: "decision_validation",
    parsePosition: 0,
    frameState: "STRICT_FRAME_PARSED",
    toolName: "apply_patch",
    toolDispatched: false,
    unexpected: secret,
  });
  const summary = summarizeNativeDecisionError(error);

  expect(summary).toMatchObject({
    errorName: "NativeToolRelayDecisionError",
    errorCode: "invalid_freeform_input_contract",
    phase: "decision_validation",
    parsePosition: 0,
    frameState: "STRICT_FRAME_PARSED",
    toolName: "apply_patch",
    toolDispatched: false,
  });
  expect(JSON.stringify(summary)).not.toContain(secret);
  expect(JSON.stringify(summary)).not.toContain("unexpected");
});

test("malformed relay diagnostics persist exact size and SHA-256 with content-safe fragments", () => {
  const secret = "PRIVATE_COMMAND_AND_TOKEN";
  const raw = `{"decision":"tool_call","arguments":{"command":"${secret} -Format "yyyy""}}`;
  const summary = summarizeMalformedNativeRelay(
    raw,
    Object.assign(new SyntaxError("Expected '}' at position 77"), { parsePosition: 77 }),
  );
  const encoded = JSON.stringify(summary);

  expect(summary).toMatchObject({
    rawChars: raw.length,
    rawBytes: Buffer.byteLength(raw),
    rawSha256: "4d047e39891806d401f61116dbc425957ccded246280e30b9308f01bb7c91ee2",
    parsePosition: 77,
  });
  expect(encoded).not.toContain(secret);
  expect(summary.headSafeFragment).toBeString();
  expect(summary.tailSafeFragment).toBeString();
  expect(summary.parseWindowSafeFragment).toBeString();
  expect(summary.parseWindowCodePoints).toBeString();
});

test("malformed relay diagnostics identify a missing delimiter by safe code points", () => {
  const raw = "[[[ARRAY_BEGIN]]][[ITEM]][[[ARRAY_END]]]";
  const parsePosition = "[[[ARRAY_BEGIN]]]".length;
  const error = Object.assign(new Error("expected a framed value"), {
    code: "invalid_value",
    parsePosition,
    expected: "[[[STRING_RAW_BEGIN:0123456789abcdef0123456789abcdef]]]",
    actual: "[[STRING_RAW_BEGIN:fedcba9876543210fedcba9876543210]]",
  });
  const summary = summarizeMalformedNativeRelay(raw, error);

  expect(summary).toMatchObject({
    parsePosition,
    parseErrorCode: "invalid_value",
    parseWindowSafeFragment: "[[aaaa]][[[aaaaa_aaa]]]",
    expected: "[[[STRING_RAW_BEGIN:<nonce>]]]",
    actual: "[[STRING_RAW_BEGIN:<nonce>]]",
  });
  expect(JSON.stringify(summary)).not.toContain("0123456789abcdef0123456789abcdef");
  expect(JSON.stringify(summary)).not.toContain("fedcba9876543210fedcba9876543210");
  expect(summary.parseWindowCodePoints).toStartWith("U+005B U+005B U+0049 U+0054 U+0045 U+004D");
});

test("malformed relay diagnostics redact the per-attempt framing nonce", () => {
  const nonce = "0123456789abcdef0123456789abcdef";
  const raw = `[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:${nonce}]]]BROKEN`;
  const summary = summarizeMalformedNativeRelay(
    raw,
    Object.assign(
      new SyntaxError(`Malformed envelope: expected marker for nonce ${nonce}`),
      { parsePosition: raw.length },
    ),
  );

  expect(JSON.stringify(summary)).not.toContain(nonce);
  expect(summary.parseError).toContain("[nonce]");
  expect(summarizeNativeDecisionError(new Error("Malformed envelope"))).toMatchObject({
    category: "malformed_envelope",
  });
});

test("wire terminal diagnostics preserve protocol classification but not error prose", () => {
  const secret = "PRIVATE_UPSTREAM_MESSAGE";
  const data = {
    response: {
      id: "resp_test",
      status: "failed",
      error: {
        type: "server_error",
        code: "upstream_server_error",
        message: secret,
      },
      retryable: true,
    },
  };
  const frame = `event: response.failed\ndata: ${JSON.stringify(data)}\n\n`;
  const summary = summarizeNativeResponsesWireTerminal("response.failed", frame, data);

  expect(summary).toMatchObject({
    event: "response.failed",
    responseId: "resp_test",
    status: "failed",
    errorType: "server_error",
    errorCode: "upstream_server_error",
    retryable: true,
  });
  expect(JSON.stringify(summary)).not.toContain(secret);
});

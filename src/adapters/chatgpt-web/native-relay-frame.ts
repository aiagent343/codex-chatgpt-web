import { randomBytes } from "node:crypto";
import type { CodexParsedRequest } from "../../types";
import {
  normalizeNativeToolDecision,
  type NativeToolDecision,
} from "./native-tool-decision";

const NONCE_PATTERN = /^[a-f0-9]{32}$/;
export const NATIVE_RELAY_FRAME_VERSION = 1;
export const NATIVE_RELAY_MAX_FRAME_CHARS = 4_000_000;
const MAX_RAW_STRING_CHARS = 2_000_000;
const MAX_CONTAINER_ITEMS = 4_096;
const MAX_NESTING_DEPTH = 64;

export type NativeRelayFrameSemantic =
  | { decision: "final"; content: string }
  | {
      decision: "tool_call" | "tool_calls";
      calls: Array<{ name: string; arguments: Record<string, unknown> }>;
    };

export class NativeToolRelayFrameError extends Error {
  readonly code: string;
  readonly parsePosition: number;

  constructor(message: string, code: string, parsePosition: number) {
    super(`ChatGPT native tool relay returned malformed envelope: ${message}`);
    this.name = "NativeToolRelayFrameError";
    this.code = code;
    this.parsePosition = parsePosition;
  }
}

export function createNativeRelayNonce(): string {
  return randomBytes(16).toString("hex");
}

function marker(name: string, nonce?: string): string {
  return `[[[${name}${nonce ? `:${nonce}` : ""}]]]`;
}

class FrameCursor {
  private offset = 0;
  private items = 0;

  constructor(
    private readonly source: string,
    readonly nonce: string,
  ) {}

  fail(message: string, code = "invalid_envelope"): never {
    throw new NativeToolRelayFrameError(message, code, this.offset);
  }

  skipWhitespace(): void {
    while (this.offset < this.source.length && /\s/u.test(this.source[this.offset]!)) {
      this.offset += 1;
    }
  }

  startsWith(token: string): boolean {
    this.skipWhitespace();
    return this.source.startsWith(token, this.offset);
  }

  consume(token: string, code = "unexpected_token"): void {
    this.skipWhitespace();
    if (!this.source.startsWith(token, this.offset)) {
      this.fail(`expected ${token}`, code);
    }
    this.offset += token.length;
  }

  rawBlock(kind: string, maxChars = MAX_RAW_STRING_CHARS): string {
    const open = marker(`${kind}_BEGIN`, this.nonce);
    const close = marker(`${kind}_END`, this.nonce);
    this.consume(open, "missing_open_delimiter");
    const end = this.source.indexOf(close, this.offset);
    if (end < 0) this.fail(`missing ${close}`, "missing_close_delimiter");
    const raw = this.source.slice(this.offset, end);
    if (raw.length > maxChars) this.fail(`${kind} exceeds ${maxChars} characters`, "limit_exceeded");
    this.offset = end + close.length;
    return raw;
  }

  countItem(): void {
    this.items += 1;
    if (this.items > MAX_CONTAINER_ITEMS) {
      this.fail(`relay envelope exceeds ${MAX_CONTAINER_ITEMS} values`, "limit_exceeded");
    }
  }

  finish(): void {
    this.skipWhitespace();
    if (this.offset !== this.source.length) {
      this.fail("content exists outside the single relay envelope", "trailing_content");
    }
  }
}

function parseNumber(cursor: FrameCursor): number {
  const raw = cursor.rawBlock("NUMBER", 128).trim();
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) {
    cursor.fail("NUMBER is not a finite JSON number", "invalid_scalar");
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) cursor.fail("NUMBER is not finite", "invalid_scalar");
  return value;
}

function parseValue(cursor: FrameCursor, depth: number): unknown {
  if (depth > MAX_NESTING_DEPTH) {
    cursor.fail(`relay value nesting exceeds ${MAX_NESTING_DEPTH}`, "limit_exceeded");
  }
  cursor.countItem();
  const nonce = cursor.nonce;

  if (cursor.startsWith(marker("STRING_BEGIN", nonce))) {
    return cursor.rawBlock("STRING");
  }
  if (cursor.startsWith(marker("NUMBER_BEGIN", nonce))) {
    return parseNumber(cursor);
  }
  if (cursor.startsWith(marker("BOOLEAN_TRUE"))) {
    cursor.consume(marker("BOOLEAN_TRUE"));
    return true;
  }
  if (cursor.startsWith(marker("BOOLEAN_FALSE"))) {
    cursor.consume(marker("BOOLEAN_FALSE"));
    return false;
  }
  if (cursor.startsWith(marker("NULL"))) {
    cursor.consume(marker("NULL"));
    return null;
  }
  if (cursor.startsWith(marker("OBJECT_BEGIN"))) {
    cursor.consume(marker("OBJECT_BEGIN"));
    const object: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    while (!cursor.startsWith(marker("OBJECT_END"))) {
      const key = cursor.rawBlock("FIELD", 1_024).trim();
      if (!key) cursor.fail("object field name is empty", "invalid_field");
      if (Object.hasOwn(object, key)) cursor.fail("object field name is duplicated", "duplicate_field");
      object[key] = parseValue(cursor, depth + 1);
    }
    cursor.consume(marker("OBJECT_END"));
    return object;
  }
  if (cursor.startsWith(marker("ARRAY_BEGIN"))) {
    cursor.consume(marker("ARRAY_BEGIN"));
    const array: unknown[] = [];
    while (!cursor.startsWith(marker("ARRAY_END"))) {
      cursor.consume(marker("ITEM"));
      array.push(parseValue(cursor, depth + 1));
    }
    cursor.consume(marker("ARRAY_END"));
    return array;
  }
  cursor.fail("expected a framed STRING, NUMBER, BOOLEAN, NULL, OBJECT, or ARRAY value", "invalid_value");
}

function parseCall(cursor: FrameCursor): Record<string, unknown> {
  cursor.consume(marker("CALL_BEGIN"));
  const name = cursor.rawBlock("TOOL", 1_024).trim();
  if (!name) cursor.fail("tool name is empty", "invalid_tool");
  cursor.consume(marker("ARGUMENTS_BEGIN"));
  const argumentsValue = parseValue(cursor, 0);
  cursor.consume(marker("ARGUMENTS_END"));
  cursor.consume(marker("CALL_END"));
  return { name, arguments: argumentsValue };
}

export function parseNativeToolRelayFrame(
  text: string,
  expectedNonce: string,
  parsed: CodexParsedRequest,
): NativeToolDecision {
  if (!NONCE_PATTERN.test(expectedNonce)) {
    throw new Error("Native relay nonce must be exactly 32 lowercase hexadecimal characters");
  }
  if (text.length > NATIVE_RELAY_MAX_FRAME_CHARS) {
    throw new NativeToolRelayFrameError(
      `relay envelope exceeds ${NATIVE_RELAY_MAX_FRAME_CHARS} characters`,
      "limit_exceeded",
      0,
    );
  }

  const cursor = new FrameCursor(text, expectedNonce);
  cursor.consume(marker(`JDCLOUD_NATIVE_RELAY_V${NATIVE_RELAY_FRAME_VERSION}_BEGIN`, expectedNonce), "invalid_nonce");

  let value: Record<string, unknown>;
  if (cursor.startsWith(marker("DECISION_FINAL"))) {
    cursor.consume(marker("DECISION_FINAL"));
    value = {
      decision: "final",
      content: cursor.rawBlock("FINAL", NATIVE_RELAY_MAX_FRAME_CHARS),
    };
  } else {
    const decision = cursor.startsWith(marker("DECISION_TOOL_CALL"))
      ? "tool_call"
      : cursor.startsWith(marker("DECISION_TOOL_CALLS"))
        ? "tool_calls"
        : cursor.fail("missing explicit decision marker", "invalid_decision");
    cursor.consume(marker(decision === "tool_call" ? "DECISION_TOOL_CALL" : "DECISION_TOOL_CALLS"));
    cursor.consume(marker("CALLS_BEGIN"));
    const calls: Record<string, unknown>[] = [];
    while (cursor.startsWith(marker("CALL_BEGIN"))) {
      if (calls.length >= MAX_CONTAINER_ITEMS) {
        cursor.fail(`relay envelope exceeds ${MAX_CONTAINER_ITEMS} calls`, "limit_exceeded");
      }
      calls.push(parseCall(cursor));
    }
    cursor.consume(marker("CALLS_END"));
    if (decision === "tool_call" && calls.length !== 1) {
      cursor.fail("tool_call requires exactly one CALL", "invalid_call_count");
    }
    if (decision === "tool_calls" && calls.length === 0) {
      cursor.fail("tool_calls requires at least one CALL", "invalid_call_count");
    }
    value = decision === "tool_call"
      ? { decision, ...calls[0]! }
      : { decision, calls };
  }

  cursor.consume(marker(`JDCLOUD_NATIVE_RELAY_V${NATIVE_RELAY_FRAME_VERSION}_END`, expectedNonce), "invalid_nonce");
  cursor.finish();
  return normalizeNativeToolDecision(value, parsed);
}

export function nativeRelayFrameMarkers(nonce: string): Record<string, string> {
  if (!NONCE_PATTERN.test(nonce)) throw new Error("Native relay nonce is invalid");
  return {
    begin: marker(`JDCLOUD_NATIVE_RELAY_V${NATIVE_RELAY_FRAME_VERSION}_BEGIN`, nonce),
    end: marker(`JDCLOUD_NATIVE_RELAY_V${NATIVE_RELAY_FRAME_VERSION}_END`, nonce),
    stringBegin: marker("STRING_BEGIN", nonce),
    stringEnd: marker("STRING_END", nonce),
    finalBegin: marker("FINAL_BEGIN", nonce),
    finalEnd: marker("FINAL_END", nonce),
  };
}

function encodeRawBlock(kind: string, raw: string, nonce: string): string {
  const close = marker(`${kind}_END`, nonce);
  if (raw.includes(close)) {
    throw new Error(`Native relay ${kind} content collides with its nonce delimiter`);
  }
  return `${marker(`${kind}_BEGIN`, nonce)}${raw}${close}`;
}

function encodeValue(value: unknown, nonce: string, depth: number): string {
  if (depth > MAX_NESTING_DEPTH) throw new Error("Native relay value nesting is too deep");
  if (typeof value === "string") return encodeRawBlock("STRING", value, nonce);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Native relay numbers must be finite");
    return encodeRawBlock("NUMBER", JSON.stringify(value), nonce);
  }
  if (typeof value === "boolean") return marker(value ? "BOOLEAN_TRUE" : "BOOLEAN_FALSE");
  if (value === null) return marker("NULL");
  if (Array.isArray(value)) {
    return marker("ARRAY_BEGIN")
      + value.map(item => marker("ITEM") + encodeValue(item, nonce, depth + 1)).join("")
      + marker("ARRAY_END");
  }
  if (value !== null && typeof value === "object") {
    return marker("OBJECT_BEGIN")
      + Object.entries(value as Record<string, unknown>).map(([key, item]) => (
        encodeRawBlock("FIELD", key, nonce) + encodeValue(item, nonce, depth + 1)
      )).join("")
      + marker("OBJECT_END");
  }
  throw new Error(`Native relay cannot encode ${typeof value}`);
}

/** Deterministic reference encoder used by protocol round-trip tests. */
export function encodeNativeToolRelayFrame(
  semantic: NativeRelayFrameSemantic,
  nonce: string,
): string {
  const markers = nativeRelayFrameMarkers(nonce);
  let body: string;
  if (semantic.decision === "final") {
    body = marker("DECISION_FINAL") + encodeRawBlock("FINAL", semantic.content, nonce);
  } else {
    if (semantic.decision === "tool_call" && semantic.calls.length !== 1) {
      throw new Error("tool_call requires exactly one call");
    }
    if (semantic.calls.length === 0) throw new Error("tool_calls requires at least one call");
    body = marker(semantic.decision === "tool_call" ? "DECISION_TOOL_CALL" : "DECISION_TOOL_CALLS")
      + marker("CALLS_BEGIN")
      + semantic.calls.map(call => (
        marker("CALL_BEGIN")
        + encodeRawBlock("TOOL", call.name, nonce)
        + marker("ARGUMENTS_BEGIN")
        + encodeValue(call.arguments, nonce, 0)
        + marker("ARGUMENTS_END")
        + marker("CALL_END")
      )).join("")
      + marker("CALLS_END");
  }
  const frame = `${markers.begin}${body}${markers.end}`;
  if (frame.length > NATIVE_RELAY_MAX_FRAME_CHARS) throw new Error("Native relay frame is too large");
  return frame;
}

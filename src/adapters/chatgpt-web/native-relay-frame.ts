import { randomBytes } from "node:crypto";
import type { CodexParsedRequest } from "../../types";
import {
  normalizeNativeToolDecision,
  type NativeToolDecision,
} from "./native-tool-decision";

const NONCE_PATTERN = /^[a-f0-9]{32}$/;
export const NATIVE_RELAY_FRAME_VERSION = 3;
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
  readonly expected?: string;
  readonly actual?: string;

  constructor(message: string, code: string, parsePosition: number, expected?: string, actual?: string) {
    super(`ChatGPT native tool relay returned malformed envelope: ${message}`);
    this.name = "NativeToolRelayFrameError";
    this.code = code;
    this.parsePosition = parsePosition;
    this.expected = expected;
    this.actual = actual;
  }
}

export type NativeRelayToleranceRepairKind =
  | "INSERT_MISSING_END"
  | "REPLACE_OPEN_WITH_END"
  | "NORMALIZE_BRACKET_WIDTH"
  | "NORMALIZE_INTERNAL_NONCE"
  | "REMOVE_DUPLICATE_FRAME"
  | "WRAP_IMPLICIT_OBJECT"
  | "PARSE_STRICT_JSON_VALUE"
  | "ESCAPE_LITERAL_JSON_CONTROL"
  | "APPEND_MISSING_JSON_STRING_QUOTE";

export interface NativeRelayToleranceRepair {
  kind: NativeRelayToleranceRepairKind;
  position: number;
  expected: string;
  actual: string;
}

export interface NativeRelayTolerantParseResult {
  decision: NativeToolDecision;
  recovered: boolean;
  repairs: NativeRelayToleranceRepair[];
  strictError?: NativeToolRelayFrameError;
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

  fail(message: string, code = "invalid_envelope", expected?: string, actual?: string): never {
    throw new NativeToolRelayFrameError(message, code, this.offset, expected, actual);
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
      this.fail(`expected ${token}`, code, token, markerAt(this.source, this.offset));
    }
    this.offset += token.length;
  }

  rawBlock(kind: string, maxChars = MAX_RAW_STRING_CHARS): string {
    const open = marker(`${kind}_BEGIN`, this.nonce);
    const close = marker(`${kind}_END`, this.nonce);
    this.consume(open, "missing_open_delimiter");
    const end = this.source.indexOf(close, this.offset);
    if (end < 0) this.fail(`missing ${close}`, "missing_close_delimiter", close,
      nextMarkerAtOrAfter(this.source, this.offset));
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

const PROTOCOL_MARKER_AT = /^\[\[\[[A-Z0-9_]+(?::[a-f0-9]{32})?\]\]\]/;
const DOUBLE_PROTOCOL_MARKER_AT = /^\[\[[A-Z0-9_]+(?::[a-f0-9]{32})?\]\]/;

function markerAt(source: string, position: number): string {
  const remaining = source.slice(position);
  if (!remaining) return "EOF";
  return PROTOCOL_MARKER_AT.exec(remaining)?.[0]
    ?? DOUBLE_PROTOCOL_MARKER_AT.exec(remaining)?.[0]
    ?? "NON_MARKER";
}

function nextMarkerAtOrAfter(source: string, position: number): string {
  const remaining = source.slice(position);
  const match = /\[\[\[[A-Z0-9_]+(?::[a-f0-9]{32})?\]\]\]/.exec(remaining);
  return match?.[0] ?? (remaining ? "NON_MARKER" : "EOF");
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

function parseTransportString(cursor: FrameCursor): string {
  const raw = cursor.rawBlock("STRING_JSON");
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "string") {
      cursor.fail("STRING_JSON is not a JSON string literal", "invalid_scalar");
    }
    return value;
  } catch (error) {
    if (error instanceof NativeToolRelayFrameError) throw error;
    cursor.fail("STRING_JSON is not a valid JSON string literal", "invalid_scalar");
  }
}

function parseValue(cursor: FrameCursor, depth: number): unknown {
  if (depth > MAX_NESTING_DEPTH) {
    cursor.fail(`relay value nesting exceeds ${MAX_NESTING_DEPTH}`, "limit_exceeded");
  }
  cursor.countItem();
  const nonce = cursor.nonce;

  if (cursor.startsWith(marker("STRING_JSON_BEGIN", nonce))) {
    return parseTransportString(cursor);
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
      array.push(parseValue(cursor, depth + 1));
    }
    cursor.consume(marker("ARRAY_END"));
    return array;
  }
  cursor.fail("expected a framed STRING_JSON, NUMBER, BOOLEAN, NULL, OBJECT, or ARRAY value", "invalid_value");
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
  if (value.decision === "tool_calls"
    && parsed.options.parallelToolCalls === false
    && Array.isArray(value.calls)
    && value.calls.length > 1) {
    cursor.fail(
      "parallel_tool_calls is false, so exactly one CALL is allowed",
      "invalid_call_count",
    );
  }
  return normalizeNativeToolDecision(value, parsed);
}

interface RelayRepairCandidate {
  text: string;
  repair: NativeRelayToleranceRepair;
}

interface RelayRepairPath {
  text: string;
  repairs: NativeRelayToleranceRepair[];
  error: NativeToolRelayFrameError;
}

const MAX_TOLERANT_REPAIRS = 4;
const MAX_TOLERANT_CANDIDATES_PER_LEVEL = 64;

function replaceRange(source: string, start: number, end: number, replacement: string): string {
  return `${source.slice(0, start)}${replacement}${source.slice(end)}`;
}

function protocolMarkerInner(value: string): string | null {
  const triple = /^\[\[\[([A-Z0-9_]+(?::[a-f0-9]{32})?)\]\]\]$/.exec(value);
  if (triple) return triple[1]!;
  return /^\[\[([A-Z0-9_]+(?::[a-f0-9]{32})?)\]\]$/.exec(value)?.[1] ?? null;
}

function candidate(source: string, repair: NativeRelayToleranceRepair,
  start: number, end: number, replacement: string): RelayRepairCandidate {
  return { text: replaceRange(source, start, end, replacement), repair };
}

function expectedEndCandidate(source: string, error: NativeToolRelayFrameError): RelayRepairCandidate[] {
  const expected = error.expected;
  if (!expected || !/_END(?::[a-f0-9]{32})?\]\]\]$/.test(expected)) return [];
  const position = error.parsePosition;
  const actual = markerAt(source, position);
  const output: RelayRepairCandidate[] = [];
  const expectedInner = protocolMarkerInner(expected);
  const actualInner = protocolMarkerInner(actual);

  if (expectedInner && actualInner
    && actualInner === expectedInner.replace("_END", "_BEGIN")) {
    output.push(candidate(source, {
      kind: "REPLACE_OPEN_WITH_END", position, expected, actual,
    }, position, position + actual.length, expected));
  }

  if (actual !== "EOF" && actual !== "NON_MARKER") {
    output.push(candidate(source, {
      kind: "INSERT_MISSING_END", position, expected, actual,
    }, position, position, expected));
  }

  if (actualInner === expectedInner && actual.startsWith("[[") && !actual.startsWith("[[[")) {
    output.push(candidate(source, {
      kind: "NORMALIZE_BRACKET_WIDTH", position, expected, actual,
    }, position, position + actual.length, expected));
  }
  return output;
}

function alternateNonceCandidate(source: string, error: NativeToolRelayFrameError,
  expectedNonce: string): RelayRepairCandidate[] {
  const position = error.parsePosition;
  const remaining = source.slice(position);
  const begin = /^\[\[\[(STRING_JSON|NUMBER|FIELD|TOOL|FINAL)_BEGIN:([a-f0-9]{32})\]\]\]/.exec(remaining);
  if (!begin || begin[2] === expectedNonce) return [];
  const kind = begin[1]!;
  const alternateNonce = begin[2]!;
  const open = begin[0];
  const close = marker(`${kind}_END`, alternateNonce);
  const closeAt = source.indexOf(close, position + open.length);
  if (closeAt < 0) return [];
  const normalizedOpen = marker(`${kind}_BEGIN`, expectedNonce);
  const normalizedClose = marker(`${kind}_END`, expectedNonce);
  const withClose = replaceRange(source, closeAt, closeAt + close.length, normalizedClose);
  return [candidate(withClose, {
    kind: "NORMALIZE_INTERNAL_NONCE", position,
    expected: normalizedOpen, actual: open,
  }, position, position + open.length, normalizedOpen)];
}

function doubleWidthValueCandidate(source: string, error: NativeToolRelayFrameError,
  expectedNonce: string): RelayRepairCandidate[] {
  if (error.code !== "invalid_value") return [];
  const position = error.parsePosition;
  const remaining = source.slice(position);
  const begin = new RegExp(`^\\[\\[(STRING_JSON|NUMBER)_BEGIN:${expectedNonce}\\]\\]`).exec(remaining);
  if (!begin) return [];
  const kind = begin[1]!;
  const open = begin[0];
  const close = `[[${kind}_END:${expectedNonce}]]`;
  const closeAt = source.indexOf(close, position + open.length);
  if (closeAt < 0) return [];
  const normalizedOpen = marker(`${kind}_BEGIN`, expectedNonce);
  const normalizedClose = marker(`${kind}_END`, expectedNonce);
  const withClose = replaceRange(source, closeAt, closeAt + close.length, normalizedClose);
  return [candidate(withClose, {
    kind: "NORMALIZE_BRACKET_WIDTH", position,
    expected: normalizedOpen, actual: open,
  }, position, position + open.length, normalizedOpen)];
}

function missingRawCloseCandidates(source: string, error: NativeToolRelayFrameError): RelayRepairCandidate[] {
  if (error.code !== "missing_close_delimiter" || !error.expected) return [];
  const expected = error.expected;
  const expectedInner = protocolMarkerInner(expected);
  if (!expectedInner) return [];
  const position = error.parsePosition;
  const output: RelayRepairCandidate[] = [];
  const kind = expectedInner.split("_END:", 1)[0];
  if (kind) {
    const wrongNonce = new RegExp(`\\[\\[\\[${kind}_END:([a-f0-9]{32})\\]\\]\\]`, "g");
    wrongNonce.lastIndex = position;
    const match = wrongNonce.exec(source);
    if (match && match[0] !== expected) {
      output.push(candidate(source, {
        kind: "NORMALIZE_INTERNAL_NONCE", position: match.index,
        expected, actual: match[0],
      }, match.index, match.index + match[0].length, expected));
    }
  }

  const doubleClose = `[[${expectedInner}]]`;
  const doubleAt = source.indexOf(doubleClose, position);
  if (doubleAt >= 0) {
    output.push(candidate(source, {
      kind: "NORMALIZE_BRACKET_WIDTH", position: doubleAt,
      expected, actual: doubleClose,
    }, doubleAt, doubleAt + doubleClose.length, expected));
  }

  const markerPattern = /\[\[\[[A-Z0-9_]+(?::[a-f0-9]{32})?\]\]\]/g;
  markerPattern.lastIndex = position;
  for (let match = markerPattern.exec(source);
    match && output.length < MAX_TOLERANT_CANDIDATES_PER_LEVEL;
    match = markerPattern.exec(source)) {
    output.push(candidate(source, {
      kind: "INSERT_MISSING_END", position: match.index,
      expected, actual: match[0],
    }, match.index, match.index, expected));
  }
  if (!source.slice(position)) {
    output.push(candidate(source, {
      kind: "INSERT_MISSING_END", position,
      expected, actual: "EOF",
    }, position, position, expected));
  }
  return output;
}

function duplicateFrameCandidate(source: string, error: NativeToolRelayFrameError): RelayRepairCandidate[] {
  const position = error.parsePosition;
  const actual = markerAt(source, position);
  if (actual === "EOF" || actual === "NON_MARKER") return [];
  const before = source.slice(0, position).trimEnd();
  if (!before.endsWith(actual)) return [];
  return [candidate(source, {
    kind: "REMOVE_DUPLICATE_FRAME", position,
    expected: error.expected ?? "NEXT_PROTOCOL_MARKER", actual,
  }, position, position + actual.length, "")];
}

function implicitObjectCandidate(source: string, error: NativeToolRelayFrameError,
  expectedNonce: string): RelayRepairCandidate[] {
  if (error.code !== "invalid_value") return [];
  const position = error.parsePosition;
  if (!source.startsWith(marker("FIELD_BEGIN", expectedNonce), position)) return [];
  const argumentsEnd = source.indexOf(marker("ARGUMENTS_END"), position);
  if (argumentsEnd < 0) return [];
  const withEnd = replaceRange(source, argumentsEnd, argumentsEnd, marker("OBJECT_END"));
  return [candidate(withEnd, {
    kind: "WRAP_IMPLICIT_OBJECT", position,
    expected: marker("OBJECT_BEGIN"), actual: marker("FIELD_BEGIN", expectedNonce),
  }, position, position, marker("OBJECT_BEGIN"))];
}

function strictJsonValueCandidate(source: string, error: NativeToolRelayFrameError,
  expectedNonce: string): RelayRepairCandidate[] {
  if (error.code !== "invalid_value") return [];
  const position = error.parsePosition;
  const argumentsEnd = source.indexOf(marker("ARGUMENTS_END"), position);
  if (argumentsEnd < 0) return [];
  const raw = source.slice(position, argumentsEnd).trim();
  if (!raw || !"{[\"-0123456789tfn".includes(raw[0]!)) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    const encoded = encodeValue(value, expectedNonce, 0);
    return [candidate(source, {
      kind: "PARSE_STRICT_JSON_VALUE", position,
      expected: "FRAMED_VALUE", actual: "STRICT_JSON_VALUE",
    }, position, argumentsEnd, encoded)];
  } catch {
    return [];
  }
}

function jsonControlEscape(character: string): string {
  switch (character) {
    case "\b": return "\\b";
    case "\f": return "\\f";
    case "\n": return "\\n";
    case "\r": return "\\r";
    case "\t": return "\\t";
    default: return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  }
}

/**
 * Browsers preserve model-authored line breaks in protocol text. A literal JSON control character
 * inside an otherwise valid STRING_JSON has one lossless interpretation: the same character after
 * JSON decoding. Escape every literal control character as one bounded repair, then require the
 * complete value and envelope to pass the normal strict parser. Invalid quotes, backslashes,
 * multiple values, or any other ambiguity remain rejected.
 */
function literalJsonControlCandidate(source: string, error: NativeToolRelayFrameError,
  expectedNonce: string): RelayRepairCandidate[] {
  if (error.code !== "invalid_scalar") return [];
  const open = marker("STRING_JSON_BEGIN", expectedNonce);
  const close = marker("STRING_JSON_END", expectedNonce);
  const closeAt = source.lastIndexOf(close, error.parsePosition);
  if (closeAt < 0 || closeAt + close.length !== error.parsePosition) return [];
  const openAt = source.lastIndexOf(open, closeAt);
  if (openAt < 0) return [];
  const rawStart = openAt + open.length;
  const raw = source.slice(rawStart, closeAt);
  const firstControl = raw.search(/[\u0000-\u001f]/u);
  if (firstControl < 0) return [];
  const repaired = raw.replace(/[\u0000-\u001f]/gu, jsonControlEscape);
  try {
    if (typeof JSON.parse(repaired) !== "string") return [];
  } catch {
    return [];
  }
  return [candidate(source, {
    kind: "ESCAPE_LITERAL_JSON_CONTROL",
    position: rawStart + firstControl,
    expected: "JSON_ESCAPED_CONTROL_CHARACTER",
    actual: `U+${raw.charCodeAt(firstControl).toString(16).padStart(4, "0").toUpperCase()}`,
  }, rawStart, closeAt, repaired)];
}

/**
 * A model can emit the complete contents of a JSON string and its protocol close marker while
 * omitting only the terminal JSON quote. Recover that single syntax character only when appending
 * it makes the entire raw block parse as exactly one JSON string. Embedded unescaped quotes,
 * trailing escapes, multiple JSON values, and other malformed content remain unrecoverable.
 */
function missingJsonStringQuoteCandidate(source: string, error: NativeToolRelayFrameError,
  expectedNonce: string): RelayRepairCandidate[] {
  if (error.code !== "invalid_scalar") return [];
  const open = marker("STRING_JSON_BEGIN", expectedNonce);
  const close = marker("STRING_JSON_END", expectedNonce);
  const closeAt = source.lastIndexOf(close, error.parsePosition);
  if (closeAt < 0 || closeAt + close.length !== error.parsePosition) return [];
  const openAt = source.lastIndexOf(open, closeAt);
  if (openAt < 0) return [];
  const rawStart = openAt + open.length;
  const raw = source.slice(rawStart, closeAt);
  if (!raw.startsWith('"') || raw.endsWith('"')) return [];
  const repaired = `${raw}"`;
  try {
    if (typeof JSON.parse(repaired) !== "string") return [];
  } catch {
    return [];
  }
  return [candidate(source, {
    kind: "APPEND_MISSING_JSON_STRING_QUOTE",
    position: closeAt,
    expected: "JSON_STRING_TERMINAL_QUOTE",
    actual: "STRING_JSON_END",
  }, closeAt, closeAt, '"')];
}

function generateRepairCandidates(source: string, error: NativeToolRelayFrameError,
  expectedNonce: string): RelayRepairCandidate[] {
  const candidates = [
    ...expectedEndCandidate(source, error),
    ...alternateNonceCandidate(source, error, expectedNonce),
    ...doubleWidthValueCandidate(source, error, expectedNonce),
    ...missingRawCloseCandidates(source, error),
    ...duplicateFrameCandidate(source, error),
    ...implicitObjectCandidate(source, error, expectedNonce),
    ...strictJsonValueCandidate(source, error, expectedNonce),
    ...literalJsonControlCandidate(source, error, expectedNonce),
    ...missingJsonStringQuoteCandidate(source, error, expectedNonce),
  ];
  const seen = new Set<string>();
  return candidates.filter(value => {
    if (value.text === source || seen.has(value.text)) return false;
    seen.add(value.text);
    return true;
  }).slice(0, MAX_TOLERANT_CANDIDATES_PER_LEVEL);
}

/**
 * Strict-first compatibility parsing for small, deterministic framing mistakes. A repair is
 * accepted only when the complete repaired envelope passes the strict parser and every successful
 * minimum-edit candidate produces the same normalized decision. Ambiguous tool arguments remain
 * unexecutable.
 */
export function parseNativeToolRelayFrameTolerant(
  text: string,
  expectedNonce: string,
  parsed: CodexParsedRequest,
): NativeRelayTolerantParseResult {
  try {
    return { decision: parseNativeToolRelayFrame(text, expectedNonce, parsed), recovered: false, repairs: [] };
  } catch (error) {
    if (!(error instanceof NativeToolRelayFrameError)) throw error;
    const strictError = error;
    let level: RelayRepairPath[] = [{ text, repairs: [], error }];
    const visited = new Set([text]);

    for (let depth = 1; depth <= MAX_TOLERANT_REPAIRS; depth += 1) {
      const next: RelayRepairPath[] = [];
      const successes: Array<{ decision: NativeToolDecision; repairs: NativeRelayToleranceRepair[] }> = [];
      for (const path of level) {
        for (const item of generateRepairCandidates(path.text, path.error, expectedNonce)) {
          if (visited.has(item.text)) continue;
          visited.add(item.text);
          const repairs = [...path.repairs, item.repair];
          try {
            successes.push({ decision: parseNativeToolRelayFrame(item.text, expectedNonce, parsed), repairs });
          } catch (candidateError) {
            if (candidateError instanceof NativeToolRelayFrameError
              && next.length < MAX_TOLERANT_CANDIDATES_PER_LEVEL) {
              next.push({ text: item.text, repairs, error: candidateError });
            }
          }
        }
      }
      if (successes.length) {
        const semantics = new Map<string, typeof successes[number]>();
        for (const success of successes) {
          const key = JSON.stringify(success.decision);
          if (!semantics.has(key)) semantics.set(key, success);
        }
        if (semantics.size === 1) {
          const recovered = semantics.values().next().value as typeof successes[number];
          return { ...recovered, recovered: true, strictError };
        }
        throw new NativeToolRelayFrameError(
          "tolerant recovery produced ambiguous tool arguments",
          "ambiguous_recovery",
          strictError.parsePosition,
          strictError.expected,
          strictError.actual,
        );
      }
      if (!next.length) break;
      level = next;
    }
    throw strictError;
  }
}

export function nativeRelayFrameMarkers(nonce: string): Record<string, string> {
  if (!NONCE_PATTERN.test(nonce)) throw new Error("Native relay nonce is invalid");
  return {
    begin: marker(`JDCLOUD_NATIVE_RELAY_V${NATIVE_RELAY_FRAME_VERSION}_BEGIN`, nonce),
    end: marker(`JDCLOUD_NATIVE_RELAY_V${NATIVE_RELAY_FRAME_VERSION}_END`, nonce),
    stringBegin: marker("STRING_JSON_BEGIN", nonce),
    stringEnd: marker("STRING_JSON_END", nonce),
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

function encodeTransportString(value: string, nonce: string): string {
  const encoded = JSON.stringify(value).replace(/\s/gu, character => {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0xffff) return `\\u${codePoint.toString(16).padStart(4, "0")}`;
    const adjusted = codePoint - 0x10000;
    const high = 0xd800 + (adjusted >> 10);
    const low = 0xdc00 + (adjusted & 0x3ff);
    return `\\u${high.toString(16)}\\u${low.toString(16)}`;
  });
  return encodeRawBlock("STRING_JSON", encoded, nonce);
}

function encodeValue(value: unknown, nonce: string, depth: number): string {
  if (depth > MAX_NESTING_DEPTH) throw new Error("Native relay value nesting is too deep");
  if (typeof value === "string") return encodeTransportString(value, nonce);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Native relay numbers must be finite");
    return encodeRawBlock("NUMBER", JSON.stringify(value), nonce);
  }
  if (typeof value === "boolean") return marker(value ? "BOOLEAN_TRUE" : "BOOLEAN_FALSE");
  if (value === null) return marker("NULL");
  if (Array.isArray(value)) {
    return marker("ARRAY_BEGIN")
      + value.map(item => encodeValue(item, nonce, depth + 1)).join("")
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

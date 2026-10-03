import { createHash, createHmac, randomBytes } from "node:crypto";

const NATIVE_DIAGNOSTICS_ENV = "CODEX_CHATGPT_WEB_NATIVE_DIAGNOSTICS";
const MAX_TOP_LEVEL_FIELDS = 64;
const MAX_COLLECTION_ITEMS = 64;
const fingerprintKey = randomBytes(32);
const SAFE_PROTOCOL_FIELDS = new Set([
  "arguments",
  "background",
  "call_id",
  "client_metadata",
  "content",
  "conversation",
  "description",
  "id",
  "include",
  "input",
  "instructions",
  "internal_chat_message_metadata_passthrough",
  "max_output_tokens",
  "metadata",
  "model",
  "name",
  "output",
  "parallel_tool_calls",
  "parameters",
  "previous_response_id",
  "prompt",
  "prompt_cache_key",
  "reasoning",
  "role",
  "safety_identifier",
  "service_tier",
  "status",
  "store",
  "stream",
  "strict",
  "temperature",
  "text",
  "thread_id",
  "tool_choice",
  "top_p",
  "tools",
  "truncation",
  "turn_id",
  "type",
  "user",
  "x-codex-turn-metadata",
]);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(key => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? JSON.stringify(String(value)) : encoded;
}

function fingerprint(value: unknown): string {
  return createHmac("sha256", fingerprintKey)
    .update(canonicalJson(value))
    .digest("hex")
    .slice(0, 16);
}

function safeFieldName(field: string): string {
  return SAFE_PROTOCOL_FIELDS.has(field)
    ? field
    : `field_${fingerprint(field)}`;
}

function valueShape(value: unknown): JsonRecord {
  if (Array.isArray(value)) {
    return {
      kind: "array",
      items: value.length,
      fingerprint: fingerprint(value),
    };
  }
  if (isRecord(value)) {
    return {
      kind: "object",
      fields: Object.keys(value).length,
      fingerprint: fingerprint(value),
    };
  }
  if (typeof value === "string") {
    return {
      kind: "string",
      chars: value.length,
      fingerprint: fingerprint(value),
    };
  }
  return {
    kind: value === null ? "null" : typeof value,
    fingerprint: fingerprint(value),
  };
}

function collectionItems(value: unknown[]): JsonRecord[] {
  return value.slice(0, MAX_COLLECTION_ITEMS).map((item, index) => {
    const summary: JsonRecord = {
      index,
      ...valueShape(item),
    };
    if (isRecord(item)) {
      summary.fields = Object.keys(item).sort().slice(0, MAX_TOP_LEVEL_FIELDS).map(safeFieldName);
      for (const key of ["type", "role", "name", "call_id", "id", "status"]) {
        if (item[key] !== undefined) {
          summary[`${key}_shape`] = valueShape(item[key]);
        }
      }
    }
    return summary;
  });
}

export function nativeResponsesDiagnosticsEnabled(): boolean {
  return process.env[NATIVE_DIAGNOSTICS_ENV] === "1";
}

export function summarizeNativeResponsesRequest(body: unknown): JsonRecord {
  if (!isRecord(body)) {
    return { kind: Array.isArray(body) ? "array" : typeof body };
  }

  const fields = Object.keys(body).sort();
  const topLevel = fields.slice(0, MAX_TOP_LEVEL_FIELDS).map(field => ({
    field: safeFieldName(field),
    ...valueShape(body[field]),
  }));
  const collections = fields
    .filter(field => Array.isArray(body[field]))
    .slice(0, MAX_TOP_LEVEL_FIELDS)
    .map(field => ({
      field: safeFieldName(field),
      items: collectionItems(body[field] as unknown[]),
      truncated: (body[field] as unknown[]).length > MAX_COLLECTION_ITEMS,
    }));
  const objects = fields
    .filter(field => isRecord(body[field]))
    .slice(0, MAX_TOP_LEVEL_FIELDS)
    .map(field => {
      const nested = body[field] as JsonRecord;
      return {
        field: safeFieldName(field),
        children: Object.keys(nested).sort().slice(0, MAX_TOP_LEVEL_FIELDS).map(child => ({
          field: safeFieldName(child),
          ...valueShape(nested[child]),
        })),
        truncated: Object.keys(nested).length > MAX_TOP_LEVEL_FIELDS,
      };
    });

  return {
    kind: "object",
    fingerprint: fingerprint(body),
    fields: topLevel,
    collections,
    objects,
    truncated: fields.length > MAX_TOP_LEVEL_FIELDS,
  };
}

interface InvalidEscapeSummary {
  offset: number;
  slashRun: number;
  nextCodePoint: number | null;
  unicodeDigitsValid?: boolean;
}

function invalidJsonEscapes(text: string): InvalidEscapeSummary[] {
  const invalid: InvalidEscapeSummary[] = [];
  let inString = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (!inString) {
      if (char === '"') inString = true;
      continue;
    }
    if (char === '"') {
      inString = false;
      continue;
    }
    if (char !== "\\") continue;

    const start = index;
    while (text[index + 1] === "\\") index += 1;
    const slashRun = index - start + 1;
    const next = text[index + 1];

    // An even run represents literal backslashes. With an odd run the final
    // slash starts one JSON escape and must be validated.
    if (slashRun % 2 === 0) continue;
    if (next === undefined) {
      invalid.push({ offset: start, slashRun, nextCodePoint: null });
      continue;
    }
    if ('"\\/bfnrt'.includes(next)) {
      index += 1;
      continue;
    }
    if (next === "u") {
      const digits = text.slice(index + 2, index + 6);
      const unicodeDigitsValid = /^[0-9a-fA-F]{4}$/.test(digits);
      if (unicodeDigitsValid) {
        index += 5;
        continue;
      }
      invalid.push({
        offset: start,
        slashRun,
        nextCodePoint: next.codePointAt(0) ?? null,
        unicodeDigitsValid,
      });
      continue;
    }
    invalid.push({
      offset: start,
      slashRun,
      nextCodePoint: next.codePointAt(0) ?? null,
    });
  }

  return invalid.slice(0, 32);
}

export function summarizeNativeVisibleText(text: string): JsonRecord {
  const trimmed = text.trim();
  let directJsonErrorCategory: string | undefined;
  try {
    JSON.parse(trimmed);
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    directJsonErrorCategory = message.includes("escape")
      ? "invalid_escape"
      : message.includes("unterminated") || message.includes("end of")
        ? "truncated"
        : "syntax_error";
  }

  return {
    chars: text.length,
    lines: text.length === 0 ? 0 : text.split(/\r?\n/).length,
    fingerprint: fingerprint(text),
    fenced: /^```(?:json)?\s/i.test(trimmed),
    firstCodePoint: trimmed.codePointAt(0) ?? null,
    lastCodePoint: trimmed.length > 0
      ? trimmed.codePointAt(trimmed.length - 1) ?? null
      : null,
    directJson: directJsonErrorCategory === undefined ? "valid" : "invalid",
    ...(directJsonErrorCategory ? { directJsonErrorCategory } : {}),
    invalidEscapes: invalidJsonEscapes(text),
  };
}

export function summarizeNativeDecisionError(error: unknown): JsonRecord {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  const record = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const metadata = record.metadata && typeof record.metadata === "object"
    ? record.metadata as Record<string, unknown> : {};
  const safeCode = typeof record.code === "string" && /^[a-z0-9_]{1,96}$/.test(record.code)
    ? record.code : undefined;
  const safeReason = typeof metadata.reason === "string" && /^parser_[a-z_]{1,64}$/.test(metadata.reason)
    ? metadata.reason : typeof record.reason === "string" && /^parser_[a-z_]{1,64}$/.test(record.reason)
      ? record.reason : undefined;
  const commandSha256 = typeof metadata.commandSha256 === "string" && /^[a-f0-9]{64}$/.test(metadata.commandSha256)
    ? metadata.commandSha256 : typeof record.commandSha256 === "string" && /^[a-f0-9]{64}$/.test(record.commandSha256)
      ? record.commandSha256 : undefined;
  const phase = typeof record.phase === "string" && /^(?:decision_validation|frame_parse|pre_dispatch)$/.test(record.phase)
    ? record.phase : undefined;
  const parsePosition = typeof record.parsePosition === "number" && Number.isSafeInteger(record.parsePosition)
    && record.parsePosition >= 0 ? record.parsePosition : undefined;
  const frameState = typeof record.frameState === "string"
    && /^(?:STRICT_FRAME_PARSED|FRAME_INCOMPLETE|FRAME_REJECTED)$/.test(record.frameState)
    ? record.frameState : undefined;
  const toolName = typeof record.toolName === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(record.toolName)
    ? record.toolName : undefined;
  const toolDispatched = record.toolDispatched === true || record.toolDispatched === false
    ? record.toolDispatched : undefined;
  const lower = message.toLowerCase();
  const category = lower.includes("malformed envelope")
    ? "malformed_envelope"
    : lower.includes("invalid json")
      ? "invalid_json"
      : lower.includes("did not advertise")
        ? "unadvertised_tool"
        : lower.includes("tool_choice") || lower.includes("requires a tool call")
          ? "tool_choice"
          : lower.includes("parallel tool calls")
            ? "parallel_tool_calls"
            : lower.includes("unknown chatgpt native tool relay decision")
              ? "unknown_decision"
              : "decision_validation";
  return {
    errorName: name,
    category,
    ...(safeCode ? { errorCode: safeCode } : {}),
    ...(safeReason ? { reason: safeReason } : {}),
    ...(commandSha256 ? { commandSha256 } : {}),
    ...(phase ? { phase } : {}),
    ...(parsePosition !== undefined ? { parsePosition } : {}),
    ...(frameState ? { frameState } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolDispatched !== undefined ? { toolDispatched } : {}),
    messageChars: message.length,
    messageFingerprint: fingerprint(message),
  };
}

function safeRelayFragmentShape(fragment: string): string {
  let output = "";
  for (const char of fragment) {
    const codePoint = char.codePointAt(0)!;
    if (/[A-Za-z]/.test(char)) output += "a";
    else if (/[0-9]/.test(char)) output += "0";
    else if (codePoint > 0x7f) output += "?";
    else output += char;
  }
  return output;
}

function safeJsonParseMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|sess|token|cookie|authorization)[-_A-Za-z0-9]{8,}\b/gi, "[redacted]")
    .replace(/\b[a-f0-9]{32}\b/gi, "[nonce]")
    .replace(/"[^"\r\n]{2,}"/g, '"[redacted]"')
    .replace(/'[^'\r\n]{2,}'/g, "'[redacted]'")
    .slice(0, 240);
}

function safeProtocolEvidence(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value === "EOF" || value === "NON_MARKER" || value === "FRAMED_VALUE"
    || value === "STRICT_JSON_VALUE" || value === "NEXT_PROTOCOL_MARKER") return value;
  if (/^\[\[\[?[A-Z0-9_]+(?::[a-f0-9]{32})?\]\]\]?$/i.test(value)) {
    return value.replace(/:[a-f0-9]{32}(?=\])/gi, ":<nonce>");
  }
  return safeRelayFragmentShape(value.slice(0, 96));
}

export function summarizeMalformedNativeRelay(
  text: string,
  error: unknown,
): JsonRecord {
  const parsePosition = error !== null && typeof error === "object"
    && "parsePosition" in error && typeof error.parsePosition === "number"
    ? error.parsePosition
    : undefined;
  const fragmentChars = 96;
  const parseWindow = parsePosition === undefined
    ? ""
    : text.slice(parsePosition, parsePosition + 32);
  const expected = error !== null && typeof error === "object" && "expected" in error
    ? safeProtocolEvidence(error.expected)
    : undefined;
  const actual = error !== null && typeof error === "object" && "actual" in error
    ? safeProtocolEvidence(error.actual)
    : undefined;
  return {
    rawChars: text.length,
    rawBytes: Buffer.byteLength(text, "utf8"),
    rawSha256: createHash("sha256").update(text).digest("hex"),
    parseError: safeJsonParseMessage(error),
    ...(parsePosition !== undefined ? { parsePosition } : {}),
    ...(error !== null && typeof error === "object"
      && "code" in error && typeof error.code === "string"
      ? { parseErrorCode: error.code }
      : {}),
    ...(expected ? { expected } : {}),
    ...(actual ? { actual } : {}),
    ...(parsePosition !== undefined ? {
      parseWindowSafeFragment: safeRelayFragmentShape(parseWindow),
      parseWindowCodePoints: [...parseWindow]
        .map(char => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`)
        .join(" "),
    } : {}),
    headSafeFragment: safeRelayFragmentShape(text.slice(0, fragmentChars)),
    tailSafeFragment: safeRelayFragmentShape(text.slice(-fragmentChars)),
  };
}

/** Malformed relay summaries are content-redacted and safe for persistent launcher logs. */
export function logMalformedNativeRelayDiagnostic(detail: JsonRecord): void {
  console.warn(
    `[chatgpt-web] native relay malformed ${JSON.stringify(detail)}`,
  );
}

export function logNativeResponsesDiagnostic(
  kind: string,
  detail: JsonRecord,
): void {
  if (!nativeResponsesDiagnosticsEnabled()) return;
  console.info(
    `[chatgpt-web] native diagnostic ${JSON.stringify({ kind, ...detail })}`,
  );
}

export function summarizeNativeResponsesWireTerminal(
  event: string,
  frame: string,
  data: JsonRecord,
): JsonRecord {
  const response = isRecord(data.response) ? data.response : undefined;
  const error = response && isRecord(response.error) ? response.error : undefined;
  return {
    event,
    bytes: Buffer.byteLength(frame),
    frameFingerprint: fingerprint(frame),
    responseId: typeof response?.id === "string" ? response.id : undefined,
    status: typeof response?.status === "string" ? response.status : undefined,
    errorType: typeof error?.type === "string" ? error.type : undefined,
    errorCode: typeof error?.code === "string" ? error.code : undefined,
    retryable: typeof response?.retryable === "boolean" ? response.retryable : undefined,
  };
}

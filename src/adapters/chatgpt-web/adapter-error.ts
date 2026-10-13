export interface ChatGptWebAdapterErrorOptions {
  status: number;
  errorType: string;
  code: string;
  retryable: boolean;
  metadata?: Record<string, string | number | boolean | null | undefined>;
  responseText?: string;
}

export interface NativeToolPresentationDiagnostic {
  kind: string;
  character: string;
  position?: number;
}

// A browser parse error is diagnostic data, never executable/model-authored
// instructions. Only carry the fixed vocabulary and a bounded numeric offset.
export function nativeToolPresentationDiagnostic(value: unknown): NativeToolPresentationDiagnostic | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  const kinds = ["control_character", "invalid_escape", "invalid_unicode_escape",
    "unterminated_string", "trailing_content", "unknown"];
  const characters = ["end_of_input", "line_feed", "carriage_return", "tab",
    "quote", "backslash", "other_control", "other", "unknown"];
  if (typeof data.kind !== "string" || !kinds.includes(data.kind)
    || typeof data.character !== "string" || !characters.includes(data.character)) return undefined;
  if (data.position !== undefined && (typeof data.position !== "number"
    || !Number.isSafeInteger(data.position) || data.position < 0 || data.position > 10_000_000)) return undefined;
  return { kind: data.kind, character: data.character,
    ...(typeof data.position === "number" ? { position: data.position } : {}) };
}

export class ChatGptWebAdapterError extends Error {
  readonly status: number;
  readonly errorType: string;
  readonly code: string;
  readonly retryable: boolean;
  readonly metadata?: Record<string, string | number | boolean | null | undefined>;
  readonly responseText?: string;

  constructor(message: string, options: ChatGptWebAdapterErrorOptions) {
    super(message);
    this.name = "ChatGptWebAdapterError";
    this.status = options.status;
    this.errorType = options.errorType;
    this.code = options.code;
    this.retryable = options.retryable;
    this.metadata = options.metadata;
    this.responseText = options.responseText;
  }
}

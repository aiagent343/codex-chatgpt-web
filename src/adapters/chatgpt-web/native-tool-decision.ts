import { randomUUID } from "node:crypto";
import {
  isAllowedToolChoice,
  namespacedToolName,
  resolveToolChoiceWireName,
  toolAllowedByChoice,
  type CodexParsedRequest,
  type CodexTool,
} from "../../types";

export interface NativeToolRelayRequest {
  callId: string;
  wireName: string;
  freeform: boolean;
  arguments?: Record<string, unknown>;
  input?: string;
}

export type NativeToolDecision =
  | { type: "final"; content: string }
  | { type: "tool_calls"; requests: NativeToolRelayRequest[]; commentary?: string };

export function activeNativeRelayToolWireNames(parsed: CodexParsedRequest): string[] {
  const tools = parsed.context.tools ?? [];
  const choice = parsed.options.toolChoice;
  if (choice === "none") return [];
  if (choice && typeof choice === "object" && "name" in choice) {
    const required = resolveToolChoiceWireName(tools, choice.name);
    return tools
      .map(tool => namespacedToolName(tool.namespace, tool.name))
      .filter(name => name === required);
  }
  if (isAllowedToolChoice(choice)) {
    const allowed = new Set(choice.allowedTools);
    return tools
      .filter(tool => toolAllowedByChoice(tool, allowed))
      .map(tool => namespacedToolName(tool.namespace, tool.name));
  }
  return tools.map(tool => namespacedToolName(tool.namespace, tool.name));
}

const MCP_TOOL_WIRE_NAME_MAX_CHARS = 64;
const MCP_QUALIFIED_TOOL_CANDIDATE = /mcp__[A-Za-z0-9][A-Za-z0-9_-]*__[A-Za-z0-9][A-Za-z0-9_-]*/g;

export interface ExplicitRequiredMcpTool {
  wireName: string;
  namespace: string;
  serverName: string;
  leafName: string;
}

export type ExplicitRequiredMcpToolPreflight =
  | { status: "not_required" }
  | ({ status: "ready_direct" | "ready_deferred" } & ExplicitRequiredMcpTool)
  | ({ status: "wire_name_too_long" | "tool_search_unavailable" | "source_unavailable" } & ExplicitRequiredMcpTool);

function parseQualifiedMcpToolWireName(value: string): ExplicitRequiredMcpTool | null {
  if (!value.startsWith("mcp__")) return null;
  const separator = value.lastIndexOf("__");
  if (separator <= "mcp__".length || separator >= value.length - 2) return null;
  const namespace = value.slice(0, separator);
  const serverName = namespace.slice("mcp__".length);
  const leafName = value.slice(separator + 2);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(serverName)
    || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(leafName)) return null;
  return { wireName: value, namespace, serverName, leafName };
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => isObject(part) && part.type === "text" && typeof part.text === "string"
    ? part.text : "").join("\n");
}

function currentExplicitRequiredMcpTool(parsed: CodexParsedRequest): ExplicitRequiredMcpTool | null {
  const currentUser = [...parsed.context.messages].reverse().find(message => message.role === "user");
  if (!currentUser) return null;
  const text = messageText(currentUser.content);
  for (const match of text.matchAll(MCP_QUALIFIED_TOOL_CANDIDATE)) {
    const candidate = parseQualifiedMcpToolWireName(match[0]);
    if (!candidate || match.index === undefined) continue;
    const clauseStart = Math.max(
      text.lastIndexOf("\n", match.index),
      text.lastIndexOf("。", match.index),
      text.lastIndexOf("；", match.index),
      text.lastIndexOf(".", match.index),
    ) + 1;
    const nextBoundaries = ["\n", "。", "；", "."]
      .map(delimiter => text.indexOf(delimiter, match.index + match[0].length))
      .filter(position => position >= 0);
    const clauseEnd = nextBoundaries.length ? Math.min(...nextBoundaries) : text.length;
    const clause = text.slice(clauseStart, clauseEnd);
    const before = text.slice(Math.max(clauseStart, match.index - 100), match.index);
    const explicit = /(?:\b(?:use|call|invoke|run|execute)\b|使用|调用|运行|执行)/i.test(clause);
    const negated = /(?:\b(?:do\s+not|don't|must\s+not|should\s+not|never|without)\b|禁止|不得|不要|不能|不允许)[^.。；\r\n]{0,100}$/i
      .test(before);
    const historical = /(?:上一回合|前一回合|上一轮|前一轮|上一次|此前|历史|过去|\bprevious\b|\bprior\b|\bearlier\b|\blast\s+(?:turn|round|attempt)\b|\bhistorical\b)/i.test(clause)
      && /(?:已|已经|曾|完成|成功|失败|使用过|调用过|执行过|\bwas\b|\bwere\b|\bused\b|\bcalled\b|\binvoked\b|\bexecuted\b)/i.test(clause);
    const currentProspective = /(?:本回合|当前回合|本轮|现在|接下来|\bthis\s+(?:turn|round)\b|\bnow\b|\bnext\b)[^.。；\r\n]{0,100}(?:\b(?:use|call|invoke|run|execute)\b|使用|调用|运行|执行)/i
      .test(clause);
    if (explicit && !negated && (!historical || currentProspective)) return candidate;
  }
  return null;
}

function toolSearchAdvertisesServer(tool: CodexTool, serverName: string): boolean {
  return tool.description.split(/\r?\n/).some(line => line.trim() === `- ${serverName}`);
}

/**
 * Fail-closed admission for an exact current MCP tool contract. Codex owns the deferred registry;
 * this gate proves either that the exact tool is active already or that the active tool_search
 * advertises the configured MCP source before a Browser turn can be physically sent. Names that
 * exceed the native function-name limit are rejected instead of pretending Codex's hashed alias is
 * the exact tool requested by the user.
 */
export function explicitRequiredMcpToolPreflight(
  parsed: CodexParsedRequest,
): ExplicitRequiredMcpToolPreflight {
  const required = currentExplicitRequiredMcpTool(parsed);
  if (!required) return { status: "not_required" };
  if (required.wireName.length > MCP_TOOL_WIRE_NAME_MAX_CHARS) {
    return { status: "wire_name_too_long", ...required };
  }
  const activeNames = new Set(activeNativeRelayToolWireNames(parsed));
  if (activeNames.has(required.wireName)) return { status: "ready_direct", ...required };
  const activeToolSearch = (parsed.context.tools ?? []).find(tool => tool.toolSearch
    && activeNames.has(namespacedToolName(tool.namespace, tool.name)));
  if (!activeToolSearch) return { status: "tool_search_unavailable", ...required };
  if (!toolSearchAdvertisesServer(activeToolSearch, required.serverName)) {
    return { status: "source_unavailable", ...required };
  }
  return { status: "ready_deferred", ...required };
}

/** Codex's deferred-tool BM25 matches semantic leaf names, not underscore-heavy wire identities. */
export function normalizeMcpToolSearchQuery(value: string): string {
  const trimmed = value.trim();
  const exact = parseQualifiedMcpToolWireName(trimmed);
  return exact ? exact.leafName : value;
}

/**
 * A native-relay FINAL cannot truthfully claim that the current response has no local tools: the
 * branch is entered only when Codex supplied a non-empty tool schema and the outer harness is
 * waiting to execute the semantic decision. Match only blanket current-environment denials or a
 * denial of a tool that is provably active under tool_choice, not a policy refusal or a specific
 * Tool Result such as access denied or an unavailable executable.
 */
export function nativeRelayFinalDeniesActiveToolCapability(
  content: string,
  parsed?: CodexParsedRequest,
): boolean {
  const normalized = content.replace(/\s+/g, " ").trim();
  const clauses = normalized.split(
    /[。；\n]|，(?:而|但|不过|然而)|,\s*(?:but|while|whereas)\b/i,
  );
  const chineseCurrentEnvironmentDenial = /(?:当前|本轮|本会话|当前回复)(?:的)?(?:环境|会话|响应)[^。；\n]{0,120}(?:没有|未提供|不具备|无法|不能|缺少)[^。；\n]{0,120}(?:本地(?:执行)?环境|本地(?:文件|工具|命令|shell|代码(?:操作|执行))|shell|文件访问工具|工具访问|访问权限)/i;
  const chineseMissingLocalRuntime = /(?:没有|缺少|未提供)[^。；\n]{0,80}(?:可执行的|实际的|能够直接访问并修改的)?(?:本地执行环境|本地工具环境|文件访问工具)/i;
  const englishCurrentEnvironmentDenial = /(?:current|this)\s+(?:response\s+)?(?:environment|session|turn)[^.\n]{0,140}(?:has no|does not (?:have|provide)|lacks|cannot|can't|is unable to)[^.\n]{0,140}(?:local (?:shell|file|tool|command|execution|computer)|shell access|file access|tool access)/i;
  const chineseCurrentToolListDenial = /(?:当前|本轮|本会话|当前回复)[^。；\n]{0,80}(?:可用)?工具(?:列表)?(?:中)?[^。；\n]{0,80}(?:没有|不含|未列出|未提供|缺少|不可用)[^。；\n]{0,160}(?:工具|file_change|apply_patch|shell_command|exec_command)/i;
  const englishCurrentToolListDenial = /(?:current|this)\s+(?:turn|response|session)?[^.\n]{0,80}(?:available\s+)?tool(?:\s+list)?[^.\n]{0,80}(?:does not include|doesn't include|has no|lacks|omits|is unavailable)[^.\n]{0,160}(?:tool|file_change|apply_patch|shell_command|exec_command)/i;
  const blanketDenial = clauses.some(clause => chineseCurrentEnvironmentDenial.test(clause)
    || chineseMissingLocalRuntime.test(clause)
    || englishCurrentEnvironmentDenial.test(clause));
  const currentToolListDenialClauses = clauses.filter(clause =>
    chineseCurrentToolListDenial.test(clause) || englishCurrentToolListDenial.test(clause));
  const currentToolListDenial = currentToolListDenialClauses.length > 0;
  if (!parsed) return blanketDenial || currentToolListDenial;

  const activeNames = activeNativeRelayToolWireNames(parsed);
  if (activeNames.length === 0) return false;
  if (blanketDenial) return true;
  if (!currentToolListDenial) return false;
  return activeNames.some(name => currentToolListDenialClauses
    .some(clause => clause.toLowerCase().includes(name.toLowerCase())));
}

export class NativeToolRelayInvalidJsonError extends Error {
  readonly parsePosition?: number;

  constructor(message: string, parsePosition?: number) {
    super(`ChatGPT native tool relay returned invalid JSON: ${message}`);
    this.name = "NativeToolRelayInvalidJsonError";
    if (parsePosition !== undefined) this.parsePosition = parsePosition;
  }
}

export type NativeToolRelayDecisionErrorCode =
  | "freeform_input_not_string"
  | "invalid_freeform_input_contract";

/**
 * A content-safe decision error raised after the outer relay frame parsed strictly, but before a
 * tool could be dispatched. Fields are deliberately bounded so diagnostics can distinguish a
 * contract rejection without persisting the prompt, freeform payload, or an upstream message.
 */
export class NativeToolRelayDecisionError extends Error {
  readonly phase = "decision_validation";
  readonly parsePosition = 0;
  readonly frameState = "STRICT_FRAME_PARSED";
  readonly toolDispatched = false;

  constructor(
    readonly code: NativeToolRelayDecisionErrorCode,
    readonly toolName: string,
    message: string,
  ) {
    super(message);
    this.name = "NativeToolRelayDecisionError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pushUnique(target: string[], value: string): void {
  if (value && !target.includes(value)) target.push(value);
}

/**
 * Repair illegal backslash escapes inside JSON strings.
 *
 * Important distinctions:
 *
 * 1. Legal JSON escapes are preserved:
 *    \", \\, \/, \b, \f, \n, \r, \t, \uXXXX
 *
 * 2. Markdown punctuation escapes such as:
 *    \_, \*, \[, \]
 *    lose the stray Markdown slash.
 *
 * 3. A backslash before an ordinary alphanumeric character is treated as
 *    an intended literal backslash and is doubled. This allows malformed
 *    Windows paths such as C:\Users\PC to become valid JSON without
 *    deleting path separators.
 */
function repairMarkdownUnderscoreEscapes(input: string): string {
  /*
   * ChatGPT Markdown can escape underscores inside JSON strings:
   *
   *   tool\_call
   *   PARSER\_SMOKE\_SECRET.txt
   *
   * A single \_ is not valid JSON syntax.
   *
   * Remove only an ODD stray slash immediately before "_".
   *
   * This preserves valid JSON representations such as:
   *
   *   \\_hidden
   *
   * where the even slash count represents a real literal backslash.
   */
  return input.replace(/\\+_/g, match => {
    const slashCount = match.length - 1;

    if (slashCount % 2 === 0) {
      return match;
    }

    return "\\".repeat(slashCount - 1) + "_";
  });
}

/**
 * ChatGPT sometimes renders an unfenced JSON object as prose and its
 * typography layer replaces every structural ASCII quote with a curly quote.
 * Keep this as a fallback candidate only: valid JSON is always attempted
 * before this repair, so legitimate curly punctuation inside valid JSON is
 * never changed.
 */
function repairTypographicJsonQuotes(input: string): string {
  return input.replace(/[\u201c\u201d]/g, '"');
}

function repairInvalidJsonStringEscapes(input: string): string {
  let output = "";
  let inString = false;
  let stringContent = "";
  let windowsPathMode = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;

    if (!inString) {
      if (char === '"') {
        inString = true;
        stringContent = "";
        windowsPathMode = false;
      }

      output += char;
      continue;
    }

    if (char === '"') {
      inString = false;
      stringContent = "";
      windowsPathMode = false;
      output += char;
      continue;
    }

    if (char !== "\\") {
      output += char;
      stringContent += char;
      continue;
    }

    const next = input[index + 1];

    if (next === undefined) {
      output += "\\\\";
      stringContent += "\\";
      continue;
    }

    /*
     * Detect likely Windows paths before deciding whether sequences such as
     * \n, \t, \b, \f and \r are JSON escapes.
     *
     * Examples:
     *
     *   C:\new\file.txt
     *   powershell C:\Users\PC\file.txt
     *   .\file.txt
     *   ..\file.txt
     *   \\server\share
     *
     * Once a Windows path starts, every path backslash is preserved as a
     * literal backslash, even when the following character happens to form
     * a legal JSON escape.
     */
    const startsDrivePath =
      /[A-Za-z]:$/.test(stringContent);

    const startsRelativePath =
      /(?:^|[\s"'=:(])\.{1,2}$/.test(stringContent);

    const startsUncPath =
      stringContent.length === 0 &&
      next === "\\";

    if (
      windowsPathMode ||
      startsDrivePath ||
      startsRelativePath ||
      startsUncPath
    ) {
      windowsPathMode = true;

      if (next === "\\") {
        output += "\\\\";
        stringContent += "\\";
        index += 1;
        continue;
      }

      output += "\\\\";
      stringContent += "\\";
      continue;
    }

    /*
     * Outside a detected Windows path, preserve legal JSON escapes.
     */
    if (
      next === '"' ||
      next === "\\" ||
      next === "/" ||
      next === "b" ||
      next === "f" ||
      next === "n" ||
      next === "r" ||
      next === "t"
    ) {
      output += `\\${next}`;

      if (next === '"') {
        stringContent += '"';
      }
      else if (next === "\\") {
        stringContent += "\\";
      }
      else if (next === "/") {
        stringContent += "/";
      }
      else {
        stringContent += `\\${next}`;
      }

      index += 1;
      continue;
    }

    if (next === "u") {
      const unicodeDigits =
        input.slice(index + 2, index + 6);

      if (/^[0-9a-fA-F]{4}$/.test(unicodeDigits)) {
        output += input.slice(index, index + 6);
        stringContent += input.slice(index, index + 6);
        index += 5;
        continue;
      }
    }

    /*
     * Unknown JSON escape:
     *
     * Preserve the slash literally instead of deleting it.
     *
     * Example:
     *
     *   \_
     *
     * becomes valid JSON representation of the literal characters:
     *
     *   \\_
     *
     * Identifier normalization is handled after JSON parsing, where it is
     * safe to distinguish tool/decision identifiers from command arguments.
     */
    output += "\\\\";
    stringContent += "\\";
  }

  return output;
}

/**
 * ChatGPT can occasionally return an object whose structural quotes were
 * escaped one extra level:
 *
 *   {\"decision\":\"final\",\"content\":\"OK\"}
 *
 * That is not JSON because the backslashes occur outside JSON strings.
 * This repair removes only quote escapes that behave like JSON structural
 * delimiters. Escaped quotes inside string content remain escaped.
 */
function repairEscapedStructuralQuotes(input: string): string {
  let output = "";
  let inString = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    const next = input[index + 1];

    if (char === "\\" && next === '"') {
      if (!inString) {
        output += '"';
        inString = true;
        index += 1;
        continue;
      }

      let lookahead = index + 2;
      while (
        lookahead < input.length &&
        /\s/.test(input[lookahead]!)
      ) {
        lookahead += 1;
      }

      const following = input[lookahead];

      if (
        following === ":" ||
        following === "," ||
        following === "}" ||
        following === "]" ||
        following === undefined
      ) {
        output += '"';
        inString = false;
        index += 1;
        continue;
      }

      // Likely an intentionally escaped quote inside string content.
      output += '\\"';
      index += 1;
      continue;
    }

    if (char === '"') {
      inString = !inString;
      output += char;
      continue;
    }

    output += char;
  }

  return output;
}

function hasLikelyRawWindowsPath(input: string): boolean {
  /*
   * JSON can silently accept raw Windows path components such as:
   *
   *   C:\new\temp\bin\file.txt
   *
   * because \n, \t, \b and \f are legal JSON escapes.
   *
   * Therefore JSON.parse() succeeding is not sufficient evidence that the
   * original payload is semantically correct.
   *
   * Detect a likely raw Windows path only when the path separator is a
   * single backslash. Correctly JSON-escaped paths use two backslashes and
   * must not trigger this heuristic.
   */
  return /(?:[A-Za-z]:|(?:^|[\s"'=:(])\.{1,2})\\(?!\\)/m.test(input);
}

function repairSingleMissingRootObjectClose(input: string): string | undefined {
  const candidate = input.trim();
  if (!candidate.startsWith("{")) return undefined;

  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (const char of candidate) {
    if (inString) {
      if (escaped) {
        escaped = false;
      }
      else if (char === "\\") {
        escaped = true;
      }
      else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{" || char === "[") {
      stack.push(char);
      continue;
    }
    if (char === "}" || char === "]") {
      const expected = char === "}" ? "{" : "[";
      if (stack.pop() !== expected) return undefined;
    }
  }

  if (inString || escaped || stack.length !== 1 || stack[0] !== "{") return undefined;
  if (/[{[,:]$/.test(candidate)) return undefined;
  return `${candidate}}`;
}

function buildJsonAttempts(text: string): string[] {
  let candidate = text.trim();

  const fenced =
    candidate.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);

  if (fenced) {
    candidate = fenced[1]!.trim();
  }

  const bases: string[] = [];

  pushUnique(bases, candidate);

  const first =
    candidate.indexOf("{");

  const last =
    candidate.lastIndexOf("}");

  if (first >= 0 && last > first) {
    pushUnique(
      bases,
      candidate.slice(first, last + 1),
    );
  }

  const attempts: string[] = [];

  for (const base of bases) {
    /*
     * Structural quote repair is independent from string-escape repair.
     */
    const structural =
      repairEscapedStructuralQuotes(base);

    const variants: string[] = [];

    pushUnique(variants, base);
    pushUnique(variants, structural);
    pushUnique(variants, repairTypographicJsonQuotes(base));
    pushUnique(variants, repairTypographicJsonQuotes(structural));

    for (const variant of variants) {
      /*
       * First undo ChatGPT Markdown underscore escaping.
       *
       * This must happen BEFORE generic Windows-path repair.
       *
       * Example:
       *
       *   .\PARSER\_SMOKE\_SECRET.txt
       *
       * becomes:
       *
       *   .\PARSER_SMOKE_SECRET.txt
       *
       * Then the remaining real Windows path separators are repaired as JSON.
       */
      const markdownRepaired =
        repairMarkdownUnderscoreEscapes(variant);

      const repaired =
        repairInvalidJsonStringEscapes(markdownRepaired);

      /*
       * A raw Windows path can contain JSON escape-looking sequences such as
       * \n, \t, \b and \f, so the repaired candidate must be attempted first
       * when a likely raw Windows path is present.
       */
      if (hasLikelyRawWindowsPath(markdownRepaired)) {
        pushUnique(attempts, repaired);
        pushUnique(attempts, markdownRepaired);
        pushUnique(attempts, variant);
      }
      else {
        pushUnique(attempts, markdownRepaired);
        pushUnique(attempts, repaired);
        pushUnique(attempts, variant);
      }
    }
  }

  /*
   * A browser-rendered machine decision can occasionally lose only its final outer `}` while all
   * strings and nested argument containers are complete. Recover that one deterministic case, and
   * nothing broader. parseNativeToolDecision still performs the normal decision/schema validation
   * after JSON.parse, so an object missing required semantic fields remains rejected.
   */
  for (const attempt of [...attempts]) {
    const repaired = repairSingleMissingRootObjectClose(attempt);
    if (repaired) pushUnique(attempts, repaired);
  }

  return attempts;
}

function parseJsonObjectInternal(
  text: string,
  depth: number,
): Record<string, unknown> {
  const attempts =
    buildJsonAttempts(text);

  let lastError: unknown;

  for (const attempt of attempts) {
    try {
      const parsed: unknown =
        JSON.parse(attempt);

      if (isObject(parsed)) {
        return parsed;
      }

      // Sometimes the entire JSON object is returned as one JSON string:
      //
      // "{\"decision\":\"final\",\"content\":\"OK\"}"
      //
      // Decode one additional layer, with a strict recursion limit.
      if (
        typeof parsed === "string" &&
        depth < 2
      ) {
        try {
          return parseJsonObjectInternal(
            parsed,
            depth + 1,
          );
        } catch (nestedError) {
          lastError = nestedError;
          continue;
        }
      }

      lastError =
        new Error(
          "relay decision must be a JSON object",
        );
    } catch (error) {
      lastError = error;
    }
  }

  const message = lastError instanceof Error
    ? lastError.message
    : String(lastError);
  throw new NativeToolRelayInvalidJsonError(
    message,
    jsonParseErrorPosition(message),
  );
}

function parseJsonObject(
  text: string,
): Record<string, unknown> {
  return parseJsonObjectInternal(
    text,
    0,
  );
}

function jsonParseErrorPosition(message: string): number | undefined {
  const match = message.match(/(?:at position|position|offset)\s+(\d+)/i);
  if (!match) return undefined;
  const position = Number(match[1]);
  return Number.isSafeInteger(position) && position >= 0 ? position : undefined;
}

/**
 * The production native relay contract is strict JSON. Compatibility repairs
 * remain available through parseNativeToolDecision for old direct callers, but
 * the browser relay must regenerate a malformed decision instead of guessing at
 * the model's intended string boundaries.
 */
export function parseStrictNativeToolDecision(
  text: string,
  parsed: CodexParsedRequest,
): NativeToolDecision {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new NativeToolRelayInvalidJsonError(
      message,
      jsonParseErrorPosition(message),
    );
  }
  if (!isObject(value)) {
    throw new NativeToolRelayInvalidJsonError(
      "relay decision must be a JSON object",
    );
  }
  return normalizeNativeToolDecision(value, parsed);
}

function relayToolMap(
  parsed: CodexParsedRequest,
): Map<string, CodexTool> {
  const map =
    new Map<string, CodexTool>();

  for (
    const tool of
    parsed.context.tools ?? []
  ) {
    map.set(
      namespacedToolName(
        tool.namespace,
        tool.name,
      ),
      tool,
    );
  }

  return map;
}

function ensureToolChoiceAllows(
  parsed: CodexParsedRequest,
  wireName: string,
  tool: CodexTool,
): void {
  const choice =
    parsed.options.toolChoice;

  if (choice === "none") {
    throw new Error(
      `ChatGPT requested ${wireName}, but the active Codex tool_choice is none`,
    );
  }

  if (
    choice &&
    typeof choice === "object" &&
    "name" in choice
  ) {
    const required =
      resolveToolChoiceWireName(
        parsed.context.tools,
        choice.name,
      );

    if (required !== wireName) {
      throw new Error(
        `ChatGPT requested ${wireName}, but Codex requires tool ${required}`,
      );
    }
  }

  if (isAllowedToolChoice(choice)) {
    const allowed =
      new Set(choice.allowedTools);

    if (
      !toolAllowedByChoice(
        tool,
        allowed,
      )
    ) {
      throw new Error(
        `ChatGPT requested ${wireName}, but it is outside Codex allowed_tools`,
      );
    }
  }
}

function toolChoiceRequiresCall(
  parsed: CodexParsedRequest,
): boolean {
  const choice =
    parsed.options.toolChoice;

  return (
    choice === "required" ||
    (
      typeof choice === "object" &&
      choice !== null &&
      "name" in choice
    ) ||
    (
      isAllowedToolChoice(choice) &&
      choice.mode === "required"
    )
  );
}

function assertFreeformInputContract(
  tool: CodexTool,
  wireName: string,
  input: string,
): void {
  if (tool.name !== "apply_patch") return;

  /*
   * apply_patch is a grammar-backed freeform tool. Its completed input is executable authority,
   * so it must already be the exact patch payload advertised by Codex. Do not trim, unwrap an
   * array/object, or strip relay markers here: any byte outside the native patch envelope is a
   * transport failure, not an invitation to guess at the model's intent.
   */
  /*
   * Browser protocol-text can put exactly one layout newline between STRING_RAW_BEGIN and the
   * first payload line. Codex apply_patch accepts that byte sequence, so preserve it verbatim
   * rather than trimming or reconstructing the completed input. More than one leading newline,
   * spaces, wrappers, prose, and residual relay markers remain non-executable.
   */
  const exactPatchEnvelope =
    /^(?:\r?\n)?\*\*\* Begin Patch\r?\n[\s\S]*\r?\n\*\*\* End Patch(?:\r?\n)?$/;
  const hasFileDirective =
    /(?:^|\r?\n)\*\*\* (?:Add|Update|Delete) File: [^\r\n]+(?=\r?\n|$)/.test(input);

  if (!exactPatchEnvelope.test(input) || !hasFileDirective) {
    throw new NativeToolRelayDecisionError(
      "invalid_freeform_input_contract",
      wireName,
      `Freeform tool ${wireName} requires exact native patch input with no framing bytes`,
    );
  }
}

function normalizeCall(
  parsed: CodexParsedRequest,
  available: Map<string, CodexTool>,
  value: unknown,
  index: number,
): NativeToolRelayRequest {
  if (!isObject(value)) {
    throw new Error(
      `tool_calls[${index}] must be an object`,
    );
  }

  const name =
    value.name;

  if (
    typeof name !== "string" ||
    !name.trim()
  ) {
    throw new Error(
      `tool_calls[${index}].name must be a non-empty string`,
    );
  }

  const wireName =
    name.trim().replace(/\\_/g, "_");

  const tool =
    available.get(wireName);

  if (!tool) {
    throw new Error(
      `ChatGPT requested a tool that the active Codex round did not advertise: ${wireName}`,
    );
  }

  ensureToolChoiceAllows(
    parsed,
    wireName,
    tool,
  );

  const rawArguments =
    value.arguments ?? {};

  if (!isObject(rawArguments)) {
    throw new Error(
      `tool_calls[${index}].arguments must be a JSON object`,
    );
  }

  const normalizedArguments = tool.toolSearch && typeof rawArguments.query === "string"
    ? Object.assign(Object.create(null) as Record<string, unknown>, rawArguments, {
      query: normalizeMcpToolSearchQuery(rawArguments.query),
    })
    : rawArguments;

  const callId =
    `call_web_${randomUUID().replaceAll("-", "")}`;

  if (tool.freeform) {
    const input =
      rawArguments.input;

    if (typeof input !== "string") {
      throw new NativeToolRelayDecisionError(
        "freeform_input_not_string",
        wireName,
        `Freeform tool ${wireName} requires arguments.input to be a string`,
      );
    }

    assertFreeformInputContract(
      tool,
      wireName,
      input,
    );

    return {
      callId,
      wireName,
      freeform: true,
      input,
    };
  }

  return {
    callId,
    wireName,
    freeform: false,
    arguments: normalizedArguments,
  };
}

export function parseNativeToolDecision(
  text: string,
  parsed: CodexParsedRequest,
): NativeToolDecision {
  const value =
    parseJsonObject(text);

  return normalizeNativeToolDecision(value, parsed);
}

export function normalizeNativeToolDecision(
  value: Record<string, unknown>,
  parsed: CodexParsedRequest,
): NativeToolDecision {

  const rawDecision =
    value.decision;

  const decision =
    typeof rawDecision === "string"
      ? rawDecision.replace(/\\_/g, "_")
      : rawDecision;

  if (decision === "final") {
    if (
      toolChoiceRequiresCall(parsed)
    ) {
      throw new Error(
        "ChatGPT returned a final answer, but the active Codex tool_choice requires a tool call",
      );
    }

    if (
      typeof value.content !== "string"
    ) {
      throw new Error(
        "A final relay decision requires string field content",
      );
    }

    return {
      type: "final",
      content: value.content,
    };
  }

  if (
    decision !== "tool_call" &&
    decision !== "tool_calls"
  ) {
    throw new Error(
      `Unknown ChatGPT native tool relay decision: ${String(decision)}`,
    );
  }

  const rawCalls =
    decision === "tool_call"
      ? [
          {
            name: value.name,
            arguments: value.arguments,
          },
        ]
      : value.calls;

  if (
    !Array.isArray(rawCalls) ||
    rawCalls.length === 0
  ) {
    throw new Error(
      "A tool relay decision requires at least one tool call",
    );
  }

  if (
    parsed.options.parallelToolCalls === false &&
    rawCalls.length > 1
  ) {
    throw new Error(
      "ChatGPT returned parallel tool calls while Codex parallel_tool_calls is false",
    );
  }

  // Commentary is a separate native assistant phase, never a substitute for
  // the nonempty, authorized tool batch validated above and below.
  if (Object.hasOwn(value, "commentary") && typeof value.commentary !== "string") {
    throw new Error("A tool relay commentary must be a string");
  }

  const available =
    relayToolMap(parsed);

  const requests =
    rawCalls.map(
      (call, index) =>
        normalizeCall(
          parsed,
          available,
          call,
          index,
        ),
    );

  return {
    type: "tool_calls",
    requests,
    ...(typeof value.commentary === "string" ? { commentary: value.commentary } : {}),
  };
}

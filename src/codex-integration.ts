import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AppConfig } from "./config";
import { atomicWriteFile, expandUserPath, getConfigDir } from "./config";

const MANAGED_COMMENT = "# Managed by codex-chatgpt-web; `codex-chatgpt-web uninstall` restores prior values.";
const MANAGED_REMOTE_COMPACTION_VALUE = "true";
const MANAGED_REMOTE_COMPACTION_LINE =
  "remote_compaction_v2 = true # Managed by codex-chatgpt-web: enables native Codex context lifecycle.";
const LEGACY_MANAGED_REMOTE_COMPACTION_VALUE = "false";
const LEGACY_MANAGED_REMOTE_COMPACTION_LINE =
  "remote_compaction_v2 = false # Managed by codex-chatgpt-web: bounds retained Web image history.";
const MANAGED_MULTI_AGENT_LINE =
  "multi_agent = true # Managed by codex-chatgpt-web: enables routed Web subagents.";
const MANAGED_MULTI_AGENT_V2_LINE =
  "multi_agent_v2 = false # Managed by codex-chatgpt-web: keeps routed Web subagent payloads readable.";
const MANAGED_MULTI_AGENT_V2_TABLE_LINE =
  "enabled = false # Managed by codex-chatgpt-web: keeps routed Web subagent payloads readable.";
const LEGACY_V7_MANAGED_MODEL = "chatgpt-web/high";
const MANAGED_MODEL_PREFIX = "chatgpt-web/";
const MANAGED_MODEL_PROVIDER = "chatgpt_web_http";
const MANAGED_PROVIDER_TABLE = "model_providers.chatgpt_web_http";
const MANAGED_OPENAI_PROVIDER = "openai";
const MANAGED_OPENAI_PROVIDER_LINE = `model_provider = ${JSON.stringify(MANAGED_OPENAI_PROVIDER)}`;
const MANAGED_MODEL_LINE = `model = ${JSON.stringify(LEGACY_V7_MANAGED_MODEL)}`;
const MANAGED_MODEL_PROVIDER_LINE = `model_provider = ${JSON.stringify(MANAGED_MODEL_PROVIDER)}`;
const MANAGED_PROVIDER_NAME = "ChatGPT Web HTTP";
const MANAGED_PROVIDER_WIRE_API = "responses";
const MANAGED_PROVIDER_REQUIRES_OPENAI_AUTH = true;
const MANAGED_PROVIDER_STREAM_IDLE_TIMEOUT_MS = 300_000;

interface PreviousAssignment {
  present: boolean;
  rawLine?: string;
  value?: string;
  index?: number;
}

type LegacyManagedAssignmentKey = "openai_base_url" | "model_provider" | "model_catalog_json";
type ManagedAssignmentKey = "model" | LegacyManagedAssignmentKey;

interface PreviousFeatureAssignment extends PreviousAssignment {
  tablePresent: boolean;
  tableName?: "features" | "features.multi_agent_v2";
}

interface PreviousProviderTable {
  present: boolean;
  headerIndex?: number;
  rawText?: string;
  precedingEnding?: string;
}

interface ManagedProviderValues {
  name: typeof MANAGED_PROVIDER_NAME;
  base_url: string;
  wire_api: typeof MANAGED_PROVIDER_WIRE_API;
  /** False is retained only while upgrading an already-installed journal-v7 route. */
  requires_openai_auth: boolean;
  supports_websockets: false;
  supports_standalone_web_search: false;
  stream_idle_timeout_ms: typeof MANAGED_PROVIDER_STREAM_IDLE_TIMEOUT_MS;
}

interface LegacyCodexIntegrationJournalV7 {
  version: 7;
  active: boolean;
  configPath: string;
  installed: {
    model: typeof LEGACY_V7_MANAGED_MODEL;
    model_provider: typeof MANAGED_MODEL_PROVIDER;
    provider: ManagedProviderValues;
    remote_compaction_v2: false;
    multi_agent: true;
    multi_agent_v2: false;
  };
  previous: Record<ManagedAssignmentKey, PreviousAssignment>;
  previousProviderTable: PreviousProviderTable;
  previousRemoteCompactionV2: PreviousFeatureAssignment;
  previousMultiAgent: PreviousFeatureAssignment;
  previousMultiAgentV2: PreviousFeatureAssignment;
  format?: {
    lineEnding: "\n" | "\r\n";
    trailingNewline: boolean;
  };
}

export interface CodexIntegrationJournal {
  version: 8;
  active: boolean;
  configPath: string;
  installed: {
    openai_base_url: string;
    model_provider: typeof MANAGED_OPENAI_PROVIDER;
    remote_compaction_v2: true | false;
    multi_agent: true;
    multi_agent_v2: false;
  };
  previous: Record<ManagedAssignmentKey, PreviousAssignment>;
  previousRemoteCompactionV2: PreviousFeatureAssignment;
  previousMultiAgent: PreviousFeatureAssignment;
  previousMultiAgentV2: PreviousFeatureAssignment;
  format?: {
    lineEnding: "\n" | "\r\n";
    trailingNewline: boolean;
  };
}

interface LegacyCodexIntegrationJournalV6 {
  version: 6;
  active: boolean;
  configPath: string;
  installed: {
    openai_base_url: string;
    remote_compaction_v2: false;
    multi_agent: true;
    multi_agent_v2: false;
  };
  previous: Record<LegacyManagedAssignmentKey, PreviousAssignment>;
  previousRemoteCompactionV2: PreviousFeatureAssignment;
  previousMultiAgent: PreviousFeatureAssignment;
  previousMultiAgentV2: PreviousFeatureAssignment;
  format?: {
    lineEnding: "\n" | "\r\n";
    trailingNewline: boolean;
  };
}

interface LegacyCodexIntegrationJournalV5 {
  version: 5;
  active: boolean;
  configPath: string;
  installed: {
    openai_base_url: string;
    remote_compaction_v2: false;
    multi_agent: true;
  };
  previous: Record<LegacyManagedAssignmentKey, PreviousAssignment>;
  previousRemoteCompactionV2: PreviousFeatureAssignment;
  previousMultiAgent: PreviousFeatureAssignment;
  format?: {
    lineEnding: "\n" | "\r\n";
    trailingNewline: boolean;
  };
}

interface LegacyCodexIntegrationJournalV4 {
  version: 4;
  active: boolean;
  configPath: string;
  installed: {
    openai_base_url: string;
  };
  previous: Record<LegacyManagedAssignmentKey, PreviousAssignment>;
  format?: {
    lineEnding: "\n" | "\r\n";
    trailingNewline: boolean;
  };
}

interface LegacyCodexIntegrationJournalV3 {
  version: 3;
  configPath: string;
  installed: {
    openai_base_url: string;
  };
  previous: Record<LegacyManagedAssignmentKey, PreviousAssignment>;
  format?: {
    lineEnding: "\n" | "\r\n";
    trailingNewline: boolean;
  };
}

interface LegacyCodexIntegrationJournal {
  version: 2;
  configPath: string;
  catalogPath: string;
  catalogSha256: string;
  providerBlock: string;
  installed: {
    model_provider: string;
    model_catalog_json: string;
  };
  previous: {
    model_provider: PreviousAssignment;
    model_catalog_json: PreviousAssignment;
  };
}

type LegacyManagedRouteJournal =
  | LegacyCodexIntegrationJournalV6
  | LegacyCodexIntegrationJournalV5
  | LegacyCodexIntegrationJournalV4
  | LegacyCodexIntegrationJournalV3;
type AnyCodexIntegrationJournal =
  | CodexIntegrationJournal
  | LegacyCodexIntegrationJournalV7
  | LegacyManagedRouteJournal
  | LegacyCodexIntegrationJournal;

interface FileSnapshot {
  path: string;
  exists: boolean;
  data?: Buffer;
}

export interface InstallCodexIntegrationOptions {
  replaceExistingRoute?: boolean;
}

export interface UninstallCodexIntegrationResult {
  changed: boolean;
}

export interface SetCodexIntegrationActiveResult {
  changed: boolean;
  active: boolean;
}

export interface CodexModelContextOverride {
  model: string;
  contextWindow: number;
}

export function getCodexHome(): string {
  const configured = process.env.CODEX_HOME?.trim();
  return resolve(expandUserPath(configured || join(homedir(), ".codex")));
}

export function getCodexConfigPath(): string {
  return join(getCodexHome(), "config.toml");
}

export function getCodexModelsCachePath(): string {
  return join(getCodexHome(), "models_cache.json");
}

export function getCodexJournalPath(): string {
  const configured = process.env.CODEX_CHATGPT_WEB_CODEX_JOURNAL?.trim();
  return configured
    ? resolve(expandUserPath(configured))
    : join(getConfigDir(), "codex", "integration-journal.json");
}

function routeUrl(config: AppConfig): string {
  return `http://${config.host}:${config.port}/v1`;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function snapshotFile(path: string): FileSnapshot {
  return existsSync(path)
    ? { path, exists: true, data: readFileSync(path) }
    : { path, exists: false };
}

function restoreFileSnapshot(snapshot: FileSnapshot): void {
  if (snapshot.exists) {
    if (!snapshot.data) throw new Error(`File snapshot is missing data: ${snapshot.path}`);
    atomicWriteFile(snapshot.path, snapshot.data);
  } else {
    rmSync(snapshot.path, { force: true });
  }
}

function writeFilesWithCompensation(
  writes: Array<{ path: string; data: string | Uint8Array }>,
  removals: string[] = [],
): void {
  const paths = [...new Set([...writes.map(write => write.path), ...removals])];
  const snapshots = paths.map(snapshotFile);
  try {
    for (const write of writes) atomicWriteFile(write.path, write.data);
    for (const removal of removals) rmSync(removal, { force: true });
  } catch (error) {
    const rollbackFailures: string[] = [];
    for (const snapshot of [...snapshots].reverse()) {
      try {
        restoreFileSnapshot(snapshot);
      } catch (rollbackError) {
        rollbackFailures.push(`${snapshot.path}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
    }
    const primary = error instanceof Error ? error.message : String(error);
    throw new Error(
      rollbackFailures.length > 0
        ? `${primary}; Codex integration rollback also failed: ${rollbackFailures.join("; ")}`
        : primary,
    );
  }
}

function firstTableIndex(lines: string[]): number {
  const index = lines.findIndex(line => /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/.test(line));
  return index < 0 ? lines.length : index;
}

function assignmentRegex(key: string): RegExp {
  return new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*(.+?)\\s*$`);
}

function stripTomlComment(value: string): string {
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#") return value.slice(0, index).trimEnd();
  }
  return value.trimEnd();
}

function decodeTomlString(raw: string, key: string): string {
  const value = stripTomlComment(raw).trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      throw new Error(`Could not parse ${key} in Codex config`);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  throw new Error(`${key} in Codex config must be a quoted string`);
}

function findTopLevelAssignment(lines: string[], key: string): PreviousAssignment {
  const regex = assignmentRegex(key);
  const matches: PreviousAssignment[] = [];
  for (let index = 0; index < firstTableIndex(lines); index += 1) {
    const line = lines[index]!;
    if (/^\s*#/.test(line)) continue;
    const match = regex.exec(line);
    if (match) matches.push({ present: true, rawLine: line, value: decodeTomlString(match[1]!, key), index });
  }
  if (matches.length > 1) throw new Error(`Codex config contains duplicate top-level ${key} assignments`);
  return matches[0] ?? { present: false };
}

function findTopLevelPositiveInteger(lines: string[], key: string): number | undefined {
  const regex = assignmentRegex(key);
  const matches: string[] = [];
  for (let index = 0; index < firstTableIndex(lines); index += 1) {
    const line = lines[index]!;
    if (/^\s*#/.test(line)) continue;
    const match = regex.exec(line);
    if (match) matches.push(stripTomlComment(match[1]!).trim());
  }
  if (matches.length > 1) throw new Error(`Codex config contains duplicate top-level ${key} assignments`);
  if (matches.length === 0) return undefined;
  const normalized = matches[0]!.replaceAll("_", "");
  if (!/^\d+$/.test(normalized)) throw new Error(`${key} in Codex config must be a positive integer`);
  const value = Number(normalized);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} in Codex config must be a positive integer`);
  return value;
}

export function readCodexModelContextOverride(): CodexModelContextOverride | undefined {
  const path = getCodexConfigPath();
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const lines = splitLines(text);
  const contextWindow = findTopLevelPositiveInteger(lines, "model_context_window");
  if (contextWindow === undefined) return undefined;
  const model = findTopLevelAssignment(lines, "model").value;
  return model ? { model, contextWindow } : undefined;
}

function assignments(lines: string[]): Record<LegacyManagedAssignmentKey, PreviousAssignment> {
  return {
    openai_base_url: findTopLevelAssignment(lines, "openai_base_url"),
    model_provider: findTopLevelAssignment(lines, "model_provider"),
    model_catalog_json: findTopLevelAssignment(lines, "model_catalog_json"),
  };
}

function managedAssignments(lines: string[]): Record<ManagedAssignmentKey, PreviousAssignment> {
  return {
    model: findTopLevelAssignment(lines, "model"),
    ...assignments(lines),
  };
}

function textFormat(text: string): NonNullable<CodexIntegrationJournal["format"]> {
  return {
    lineEnding: text.includes("\r\n") ? "\r\n" : "\n",
    trailingNewline: /\r?\n$/.test(text),
  };
}

function splitLines(text: string): string[] {
  return text.length > 0 ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
}

/**
 * The Codex config belongs to the user. Every edit keeps each untouched line byte-for-byte,
 * including its own terminator, so a file with mixed line endings is never normalized.
 */
interface CodexConfigDocument {
  lines: string[];
  endings: string[];
}

function parseDocument(text: string): CodexConfigDocument {
  const lines: string[] = [];
  const endings: string[] = [];
  const lineBreak = /\r\n|\n|\r/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = lineBreak.exec(text)) !== null) {
    lines.push(text.slice(start, match.index));
    endings.push(match[0]);
    start = match.index + match[0].length;
  }
  if (start < text.length) {
    lines.push(text.slice(start));
    endings.push("");
  }
  return { lines, endings };
}

function renderDocument(document: CodexConfigDocument): string {
  return document.lines.map((line, index) => `${line}${document.endings[index] ?? ""}`).join("");
}

function dominantLineEnding(document: CodexConfigDocument): string {
  return document.endings.find(ending => ending.length > 0) ?? "\n";
}

function insertDocumentLine(document: CodexConfigDocument, index: number, line: string): void {
  const position = Math.max(0, Math.min(index, document.lines.length));
  const ending = dominantLineEnding(document);
  if (position === document.lines.length) {
    const lastIndex = document.lines.length - 1;
    const trailing = lastIndex >= 0 ? document.endings[lastIndex]! : ending;
    if (lastIndex >= 0) document.endings[lastIndex] = ending;
    document.lines.push(line);
    document.endings.push(trailing);
    return;
  }
  document.lines.splice(position, 0, line);
  document.endings.splice(position, 0, document.endings[position] || ending);
}

function removeDocumentLine(document: CodexConfigDocument, index: number): void {
  if (index < 0 || index >= document.lines.length) return;
  const wasLast = index === document.lines.length - 1;
  const trailing = document.endings[index] ?? "";
  document.lines.splice(index, 1);
  document.endings.splice(index, 1);
  if (wasLast && document.endings.length > 0) document.endings[document.endings.length - 1] = trailing;
}

function removeManagedComment(document: CodexConfigDocument): void {
  for (let index = document.lines.length - 1; index >= 0; index -= 1) {
    if (document.lines[index] === MANAGED_COMMENT) removeDocumentLine(document, index);
  }
}

interface TomlTableRange {
  headerIndex: number;
  endIndex: number;
}

function findTomlTable(lines: string[], tableName: string): TomlTableRange | undefined {
  const escaped = tableName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const header = new RegExp(`^\\s*\\[${escaped}\\]\\s*(?:#.*)?$`);
  const matches = lines
    .map((line, index) => header.test(line) ? index : -1)
    .filter(index => index >= 0);
  if (matches.length > 1) throw new Error(`Codex config contains duplicate [${tableName}] tables`);
  const headerIndex = matches[0];
  if (headerIndex === undefined) return undefined;
  const relativeEnd = lines
    .slice(headerIndex + 1)
    .findIndex(line => /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/.test(line));
  return {
    headerIndex,
    endIndex: relativeEnd < 0 ? lines.length : headerIndex + 1 + relativeEnd,
  };
}

function snapshotProviderTable(document: CodexConfigDocument): PreviousProviderTable {
  const table = findTomlTable(document.lines, MANAGED_PROVIDER_TABLE);
  if (!table) return { present: false };
  const rawText = document.lines
    .slice(table.headerIndex, table.endIndex)
    .map((line, offset) => `${line}${document.endings[table.headerIndex + offset] ?? ""}`)
    .join("");
  return {
    present: true,
    headerIndex: table.headerIndex,
    rawText,
    ...(table.headerIndex > 0
      ? { precedingEnding: document.endings[table.headerIndex - 1] ?? "" }
      : {}),
  };
}

function removeProviderTable(document: CodexConfigDocument): PreviousProviderTable {
  const snapshot = snapshotProviderTable(document);
  if (!snapshot.present) return snapshot;
  const table = findTomlTable(document.lines, MANAGED_PROVIDER_TABLE)!;
  for (let index = table.endIndex - 1; index >= table.headerIndex; index -= 1) {
    removeDocumentLine(document, index);
  }
  if (table.headerIndex > 0 && table.headerIndex - 1 < document.endings.length) {
    document.endings[table.headerIndex - 1] = snapshot.precedingEnding ?? "";
  }
  return snapshot;
}

function restoreProviderTable(
  document: CodexConfigDocument,
  snapshot: PreviousProviderTable,
): void {
  if (!snapshot.present) return;
  if (findTomlTable(document.lines, MANAGED_PROVIDER_TABLE)) {
    throw new Error(`Codex [${MANAGED_PROVIDER_TABLE}] table already exists while restoring its baseline`);
  }
  if (snapshot.headerIndex === undefined || snapshot.rawText === undefined) {
    throw new Error(`Codex integration journal is missing the prior [${MANAGED_PROVIDER_TABLE}] table`);
  }
  const block = parseDocument(snapshot.rawText);
  if (block.lines.length === 0) {
    throw new Error(`Codex integration journal contains an empty prior [${MANAGED_PROVIDER_TABLE}] table`);
  }
  const position = Math.max(0, Math.min(snapshot.headerIndex, document.lines.length));
  if (position > 0 && snapshot.precedingEnding !== undefined) {
    document.endings[position - 1] = snapshot.precedingEnding;
  }
  document.lines.splice(position, 0, ...block.lines);
  document.endings.splice(position, 0, ...block.endings);
}

function managedProviderValues(baseUrl: string): ManagedProviderValues {
  return {
    name: MANAGED_PROVIDER_NAME,
    base_url: baseUrl,
    wire_api: MANAGED_PROVIDER_WIRE_API,
    requires_openai_auth: MANAGED_PROVIDER_REQUIRES_OPENAI_AUTH,
    supports_websockets: false,
    supports_standalone_web_search: false,
    stream_idle_timeout_ms: MANAGED_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
  };
}

function managedProviderTableLines(
  baseUrl: string,
  requiresOpenAiAuth = MANAGED_PROVIDER_REQUIRES_OPENAI_AUTH,
): string[] {
  return [
    `[${MANAGED_PROVIDER_TABLE}]`,
    `name = ${JSON.stringify(MANAGED_PROVIDER_NAME)}`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    `wire_api = ${JSON.stringify(MANAGED_PROVIDER_WIRE_API)}`,
    `requires_openai_auth = ${requiresOpenAiAuth}`,
    "supports_websockets = false",
    "supports_standalone_web_search = false",
    `stream_idle_timeout_ms = ${MANAGED_PROVIDER_STREAM_IDLE_TIMEOUT_MS}`,
  ];
}

function installManagedProviderTable(document: CodexConfigDocument, baseUrl: string): void {
  if (findTomlTable(document.lines, MANAGED_PROVIDER_TABLE)) {
    throw new Error(`Codex [${MANAGED_PROVIDER_TABLE}] table already exists during managed installation`);
  }
  for (const line of managedProviderTableLines(baseUrl)) {
    insertDocumentLine(document, document.lines.length, line);
  }
}

function verifyManagedProviderTable(
  text: string,
  baseUrl: string,
  requiresOpenAiAuth: boolean,
): void {
  const lines = splitLines(text);
  const table = findTomlTable(lines, MANAGED_PROVIDER_TABLE);
  if (!table) {
    throw new Error(`Managed Codex [${MANAGED_PROVIDER_TABLE}] table is missing`);
  }
  const actual = lines.slice(table.headerIndex, table.endIndex);
  const expected = managedProviderTableLines(baseUrl, requiresOpenAiAuth);
  if (actual.length !== expected.length) {
    throw new Error(
      `Codex [${MANAGED_PROVIDER_TABLE}] fields changed after setup; refusing to overwrite the user's newer value`,
    );
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (actual[index] === expected[index]) continue;
    const field = index === 0 ? "table" : expected[index]!.split("=", 1)[0]!.trim();
    throw new Error(
      `Codex [${MANAGED_PROVIDER_TABLE}].${field} changed after setup; refusing to overwrite the user's newer value`,
    );
  }
}

function updateManagedProviderConfiguration(
  text: string,
  journal: LegacyCodexIntegrationJournalV7,
  baseUrl: string,
): string {
  verifyInstalledV7Route(text, journal);
  const document = parseDocument(text);
  const table = findTomlTable(document.lines, MANAGED_PROVIDER_TABLE)!;
  const replaceManagedLine = (expected: string, replacement: string, field: string): void => {
    const index = document.lines
      .slice(table.headerIndex + 1, table.endIndex)
      .findIndex(line => line === expected);
    if (index < 0) throw new Error(`Managed Codex [${MANAGED_PROVIDER_TABLE}].${field} is missing`);
    document.lines[table.headerIndex + 1 + index] = replacement;
  };
  replaceManagedLine(
    `base_url = ${JSON.stringify(journal.installed.provider.base_url)}`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    "base_url",
  );
  replaceManagedLine(
    `requires_openai_auth = ${journal.installed.provider.requires_openai_auth === true}`,
    `requires_openai_auth = ${MANAGED_PROVIDER_REQUIRES_OPENAI_AUTH}`,
    "requires_openai_auth",
  );
  return renderDocument(document);
}

function selectInstalledV7Provider(text: string, journal: LegacyCodexIntegrationJournalV7): string {
  verifyInstalledV7Route(text, journal);
  const document = parseDocument(text);
  const provider = findTopLevelAssignment(document.lines, "model_provider");
  if (provider.rawLine === MANAGED_MODEL_PROVIDER_LINE) return text;
  if (provider.index === undefined) {
    const model = findTopLevelAssignment(document.lines, "model");
    insertDocumentLine(
      document,
      model.index === undefined ? firstTableIndex(document.lines) : model.index + 1,
      MANAGED_MODEL_PROVIDER_LINE,
    );
  } else {
    document.lines[provider.index] = MANAGED_MODEL_PROVIDER_LINE;
  }
  return restoreTrailingFormat(renderDocument(document), textFormat(text));
}

function restoreTrailingFormat(
  text: string,
  format: CodexIntegrationJournal["format"],
): string {
  if (!format || text.length === 0) return text;
  const hasTrailing = /(?:\r\n|\n|\r)$/.test(text);
  if (format.trailingNewline) return hasTrailing ? text : `${text}${format.lineEnding}`;
  return hasTrailing ? text.replace(/(?:\r\n|\n|\r)$/, "") : text;
}

function findBooleanAssignmentInTable(
  lines: string[],
  tableName: "features" | "features.multi_agent_v2",
  key: string,
): PreviousFeatureAssignment {
  const table = findTomlTable(lines, tableName);
  if (!table) return { present: false, tablePresent: false, tableName };
  const regex = assignmentRegex(key);
  const matches: PreviousAssignment[] = [];
  for (let index = table.headerIndex + 1; index < table.endIndex; index += 1) {
    const line = lines[index]!;
    if (/^\s*#/.test(line)) continue;
    const match = regex.exec(line);
    if (!match) continue;
    const value = stripTomlComment(match[1]!).trim();
    if (value !== "true" && value !== "false") {
      throw new Error(`${key} in Codex [${tableName}] must be a boolean`);
    }
    matches.push({ present: true, rawLine: line, value, index });
  }
  if (matches.length > 1) {
    throw new Error(`Codex config contains duplicate [${tableName}].${key} assignments`);
  }
  return { ...(matches[0] ?? { present: false }), tablePresent: true, tableName };
}

function findFeatureAssignment(lines: string[], key: string): PreviousFeatureAssignment {
  return findBooleanAssignmentInTable(lines, "features", key);
}

function findMultiAgentV2Assignment(lines: string[]): PreviousFeatureAssignment {
  const scalar = findFeatureAssignment(lines, "multi_agent_v2");
  const table = findTomlTable(lines, "features.multi_agent_v2");
  if (scalar.present && table) {
    throw new Error(
      "Codex config defines multi_agent_v2 as both [features] scalar and [features.multi_agent_v2] table",
    );
  }
  return table
    ? findBooleanAssignmentInTable(lines, "features.multi_agent_v2", "enabled")
    : scalar;
}

function installBooleanFeature(
  text: string,
  key: string,
  managedLine: string,
): {
  text: string;
  previous: PreviousFeatureAssignment;
} {
  const document = parseDocument(text);
  const previous = findFeatureAssignment(document.lines, key);
  let table = findTomlTable(document.lines, "features");
  if (!table) {
    insertDocumentLine(document, document.lines.length, "[features]");
    table = findTomlTable(document.lines, "features")!;
  }
  const current = findFeatureAssignment(document.lines, key);
  if (current.index !== undefined) {
    document.lines[current.index] = managedLine;
  } else {
    insertDocumentLine(document, table.endIndex, managedLine);
  }
  return { text: renderDocument(document), previous };
}

function installMultiAgentV2Feature(text: string): {
  text: string;
  previous: PreviousFeatureAssignment;
} {
  const document = parseDocument(text);
  const previous = findMultiAgentV2Assignment(document.lines);
  if (previous.tableName !== "features.multi_agent_v2") {
    return installBooleanFeature(text, "multi_agent_v2", MANAGED_MULTI_AGENT_V2_LINE);
  }
  const table = findTomlTable(document.lines, "features.multi_agent_v2");
  if (!table) throw new Error("Codex [features.multi_agent_v2] table disappeared during setup");
  const current = findBooleanAssignmentInTable(
    document.lines,
    "features.multi_agent_v2",
    "enabled",
  );
  if (current.index !== undefined) {
    document.lines[current.index] = MANAGED_MULTI_AGENT_V2_TABLE_LINE;
  } else {
    insertDocumentLine(document, table.endIndex, MANAGED_MULTI_AGENT_V2_TABLE_LINE);
  }
  return { text: renderDocument(document), previous };
}

function verifyInstalledBooleanFeature(
  text: string,
  key: string,
  expectedValue: "true" | "false",
  managedLine: string,
): void {
  const current = findFeatureAssignment(splitLines(text), key);
  if (current.value !== expectedValue || current.rawLine !== managedLine) {
    throw new Error(
      `Codex [features].${key} changed after setup; refusing to overwrite the user's newer value`,
    );
  }
}

function verifyInstalledMultiAgentV2Feature(
  text: string,
  previous: PreviousFeatureAssignment,
): void {
  if (previous.tableName !== "features.multi_agent_v2") {
    const current = findMultiAgentV2Assignment(splitLines(text));
    if (current.tableName !== "features"
      || current.value !== "false"
      || current.rawLine !== MANAGED_MULTI_AGENT_V2_LINE) {
      throw new Error(
        "Codex [features].multi_agent_v2 changed after setup; refusing to overwrite the user's newer value",
      );
    }
    return;
  }
  const lines = splitLines(text);
  if (findFeatureAssignment(lines, "multi_agent_v2").present) {
    throw new Error(
      "Codex [features].multi_agent_v2 changed after setup; refusing to overwrite the user's newer value",
    );
  }
  const current = findBooleanAssignmentInTable(lines, "features.multi_agent_v2", "enabled");
  if (current.value !== "false" || current.rawLine !== MANAGED_MULTI_AGENT_V2_TABLE_LINE) {
    throw new Error(
      "Codex [features.multi_agent_v2].enabled changed after setup; refusing to overwrite the user's newer value",
    );
  }
}

function restoreBooleanFeature(
  text: string,
  key: string,
  expectedValue: "true" | "false",
  managedLine: string,
  previous: PreviousFeatureAssignment,
): string {
  verifyInstalledBooleanFeature(text, key, expectedValue, managedLine);
  const document = parseDocument(text);
  const current = findFeatureAssignment(document.lines, key);
  if (current.index === undefined) throw new Error(`Managed Codex ${key} is missing`);
  if (previous.present) {
    if (!previous.rawLine) {
      throw new Error(`Codex integration journal is missing the prior ${key} line`);
    }
    document.lines[current.index] = previous.rawLine;
  } else {
    removeDocumentLine(document, current.index);
    if (!previous.tablePresent) {
      const table = findTomlTable(document.lines, "features");
      if (!table) throw new Error("Managed Codex [features] table is missing");
      const remaining = document.lines
        .slice(table.headerIndex + 1, table.endIndex)
        .filter(line => line.trim().length > 0);
      if (remaining.length === 0) removeDocumentLine(document, table.headerIndex);
    }
  }
  return renderDocument(document);
}

function restoreMultiAgentV2Feature(
  text: string,
  previous: PreviousFeatureAssignment,
): string {
  if (previous.tableName !== "features.multi_agent_v2") {
    return restoreBooleanFeature(
      text,
      "multi_agent_v2",
      "false",
      MANAGED_MULTI_AGENT_V2_LINE,
      previous,
    );
  }
  verifyInstalledMultiAgentV2Feature(text, previous);
  const document = parseDocument(text);
  const current = findBooleanAssignmentInTable(
    document.lines,
    "features.multi_agent_v2",
    "enabled",
  );
  if (current.index === undefined) throw new Error("Managed Codex multi_agent_v2.enabled is missing");
  if (previous.present) {
    if (!previous.rawLine) {
      throw new Error("Codex integration journal is missing the prior multi_agent_v2.enabled line");
    }
    document.lines[current.index] = previous.rawLine;
  } else {
    removeDocumentLine(document, current.index);
  }
  return renderDocument(document);
}

function installManagedFeatures(text: string): {
  text: string;
  previousRemoteCompactionV2: PreviousFeatureAssignment;
  previousMultiAgent: PreviousFeatureAssignment;
  previousMultiAgentV2: PreviousFeatureAssignment;
} {
  const compaction = installBooleanFeature(
    text,
    "remote_compaction_v2",
    MANAGED_REMOTE_COMPACTION_LINE,
  );
  const multiAgent = installBooleanFeature(
    compaction.text,
    "multi_agent",
    MANAGED_MULTI_AGENT_LINE,
  );
  const multiAgentV2 = installMultiAgentV2Feature(multiAgent.text);
  return {
    text: multiAgentV2.text,
    previousRemoteCompactionV2: compaction.previous,
    previousMultiAgent: multiAgent.previous,
    previousMultiAgentV2: multiAgentV2.previous,
  };
}

function verifyInstalledFeatures(
  text: string,
  journal:
    | CodexIntegrationJournal
    | LegacyCodexIntegrationJournalV7
    | LegacyCodexIntegrationJournalV6
    | LegacyCodexIntegrationJournalV5,
  options: { allowLegacyV8ManagedCompaction?: boolean } = {},
): void {
  const allowLegacyV8ManagedCompaction = journal.version === 8
    && options.allowLegacyV8ManagedCompaction === true
    && journal.installed.remote_compaction_v2 === false;
  const remoteCompactionValue = journal.version === 8 && !allowLegacyV8ManagedCompaction
    ? MANAGED_REMOTE_COMPACTION_VALUE
    : LEGACY_MANAGED_REMOTE_COMPACTION_VALUE;
  const remoteCompactionLine = journal.version === 8 && !allowLegacyV8ManagedCompaction
    ? MANAGED_REMOTE_COMPACTION_LINE
    : LEGACY_MANAGED_REMOTE_COMPACTION_LINE;
  verifyInstalledBooleanFeature(
    text,
    "remote_compaction_v2",
    remoteCompactionValue,
    remoteCompactionLine,
  );
  verifyInstalledBooleanFeature(text, "multi_agent", "true", MANAGED_MULTI_AGENT_LINE);
  if (journal.version === 6 || journal.version === 7 || journal.version === 8) {
    verifyInstalledMultiAgentV2Feature(text, journal.previousMultiAgentV2);
  }
}

function restoreManagedFeatures(
  text: string,
  journal:
    | CodexIntegrationJournal
    | LegacyCodexIntegrationJournalV7
    | LegacyCodexIntegrationJournalV6
    | LegacyCodexIntegrationJournalV5,
): string {
  const withoutMultiAgentV2 = journal.version === 6 || journal.version === 7 || journal.version === 8
    ? restoreMultiAgentV2Feature(text, journal.previousMultiAgentV2)
    : text;
  const withoutMultiAgent = restoreBooleanFeature(
    withoutMultiAgentV2,
    "multi_agent",
    "true",
    MANAGED_MULTI_AGENT_LINE,
    journal.previousMultiAgent,
  );
  return restoreBooleanFeature(
    withoutMultiAgent,
    "remote_compaction_v2",
    journal.version === 8 && journal.installed.remote_compaction_v2 === true
      ? MANAGED_REMOTE_COMPACTION_VALUE
      : LEGACY_MANAGED_REMOTE_COMPACTION_VALUE,
    journal.version === 8 && journal.installed.remote_compaction_v2 === true
      ? MANAGED_REMOTE_COMPACTION_LINE
      : LEGACY_MANAGED_REMOTE_COMPACTION_LINE,
    journal.previousRemoteCompactionV2,
  );
}

function verifyInstalledRoute(text: string, journal: LegacyManagedRouteJournal): void {
  const lines = splitLines(text);
  const current = assignments(lines);
  if (current.openai_base_url.value !== journal.installed.openai_base_url) {
    throw new Error("Codex openai_base_url changed after setup; refusing to overwrite the user's newer value");
  }
  if (current.model_provider.present || current.model_catalog_json.present) {
    throw new Error("Codex model_provider or model_catalog_json changed after setup; refusing to overwrite the user's newer value");
  }
  if (!lines.includes(MANAGED_COMMENT)) {
    throw new Error("Managed Codex route marker changed after setup; refusing to overwrite it");
  }
  if (journal.version === 5 || journal.version === 6) verifyInstalledFeatures(text, journal);
}

function previousAssignmentMatches(current: PreviousAssignment, previous: PreviousAssignment): boolean {
  return current.present === previous.present
    && (!current.present || current.value === previous.value);
}

function verifyRestoredRoute(
  text: string,
  journal: LegacyCodexIntegrationJournalV6 | LegacyCodexIntegrationJournalV5 | LegacyCodexIntegrationJournalV4,
): void {
  const lines = splitLines(text);
  const current = assignments(lines);
  for (const key of ["openai_base_url", "model_provider", "model_catalog_json"] as const) {
    if (!previousAssignmentMatches(current[key], journal.previous[key])) {
      throw new Error(`Codex ${key} changed while the bridge was disconnected; refusing to overwrite the user's newer value`);
    }
  }
  if (lines.includes(MANAGED_COMMENT)) {
    throw new Error("Managed Codex route marker is present while the bridge is disconnected");
  }
  if (journal.version === 5 || journal.version === 6) {
    const previousFeatures: Array<readonly [string, PreviousFeatureAssignment]> = [
      ["remote_compaction_v2", journal.previousRemoteCompactionV2],
      ["multi_agent", journal.previousMultiAgent],
    ];
    if (journal.version === 6) {
      previousFeatures.push(["multi_agent_v2", journal.previousMultiAgentV2]);
    }
    for (const [key, previous] of previousFeatures) {
      const current = key === "multi_agent_v2"
        ? findMultiAgentV2Assignment(lines)
        : findFeatureAssignment(lines, key);
      const matches = current.present === previous.present
        && (current.tableName ?? "features") === (previous.tableName ?? "features")
        && (!current.present || current.rawLine === previous.rawLine);
      if (!matches) {
        throw new Error(
          `Codex [features].${key} changed while the bridge was disconnected; refusing to overwrite the user's newer value`,
        );
      }
    }
  }
}

function assertPreservedPreviousFeature(
  actual: PreviousFeatureAssignment,
  expected: PreviousFeatureAssignment,
  key: string,
): void {
  const matches = actual.present === expected.present
    && (actual.tableName ?? "features") === (expected.tableName ?? "features")
    && (!actual.present || actual.rawLine === expected.rawLine);
  if (!matches) {
    throw new Error(
      `Codex [features].${key} changed while the bridge was disconnected; refusing to replace it`,
    );
  }
}

function restoreManagedRoute(text: string, journal: LegacyManagedRouteJournal): string {
  verifyInstalledRoute(text, journal);
  const document = parseDocument(text);
  removeManagedComment(document);
  const currentBaseUrl = findTopLevelAssignment(document.lines, "openai_base_url");
  if (currentBaseUrl.index === undefined) throw new Error("Managed Codex openai_base_url is missing");
  const previousBaseUrl = journal.previous.openai_base_url;
  if (previousBaseUrl.present) {
    if (!previousBaseUrl.rawLine) throw new Error("Codex integration journal is missing the prior openai_base_url line");
    document.lines[currentBaseUrl.index] = previousBaseUrl.rawLine;
  } else {
    removeDocumentLine(document, currentBaseUrl.index);
  }
  const removedAssignments = (["model_provider", "model_catalog_json"] as const)
    .map(key => ({ key, previous: journal.previous[key] }))
    .filter(item => item.previous.present)
    .sort((left, right) => (left.previous.index ?? Number.MAX_SAFE_INTEGER) - (right.previous.index ?? Number.MAX_SAFE_INTEGER));
  for (const item of removedAssignments) {
    if (!item.previous.rawLine) throw new Error(`Codex integration journal is missing the prior ${item.key} line`);
    const index = Math.min(item.previous.index ?? firstTableIndex(document.lines), firstTableIndex(document.lines));
    insertDocumentLine(document, index, item.previous.rawLine);
  }
  const restoredRoute = renderDocument(document);
  return journal.version === 5 || journal.version === 6
    ? restoreManagedFeatures(restoredRoute, journal)
    : restoredRoute;
}

interface InstalledV7Config {
  text: string;
  previous: LegacyCodexIntegrationJournalV7["previous"];
  previousProviderTable: PreviousProviderTable;
  previousRemoteCompactionV2: PreviousFeatureAssignment;
  previousMultiAgent: PreviousFeatureAssignment;
  previousMultiAgentV2: PreviousFeatureAssignment;
}

function installV7Route(
  text: string,
  installedUrl: string,
  replaceExistingRoute: boolean,
): Pick<InstalledV7Config, "text" | "previous" | "previousProviderTable"> {
  const document = parseDocument(text);
  const previous = managedAssignments(document.lines);
  const previousProviderTable = snapshotProviderTable(document);
  const conflicts: string[] = [];
  if (previous.model_provider.present && previous.model_provider.value !== "openai") {
    conflicts.push(`model_provider=${JSON.stringify(previous.model_provider.value)}`);
  }
  for (const key of ["openai_base_url", "model_catalog_json"] as const) {
    const assignment = previous[key];
    if (assignment.present) conflicts.push(`${key}=${JSON.stringify(assignment.value)}`);
  }
  if (previousProviderTable.present) conflicts.push(`[${MANAGED_PROVIDER_TABLE}]`);
  if (conflicts.length > 0 && !replaceExistingRoute) {
    throw new Error(
      `Codex already configures model routing (${conflicts.join(", ")}). `
      + "Rerun with --replace-codex-route to replace it reversibly.",
    );
  }

  removeProviderTable(document);
  const removed = (["openai_base_url", "model_catalog_json"] as const)
    .map(key => findTopLevelAssignment(document.lines, key))
    .filter((assignment): assignment is PreviousAssignment & { index: number } => assignment.index !== undefined)
    .sort((left, right) => right.index - left.index);
  for (const assignment of removed) removeDocumentLine(document, assignment.index);

  const currentModel = findTopLevelAssignment(document.lines, "model");
  if (currentModel.index === undefined) {
    insertDocumentLine(document, firstTableIndex(document.lines), MANAGED_MODEL_LINE);
  } else {
    document.lines[currentModel.index] = MANAGED_MODEL_LINE;
  }

  const currentProvider = findTopLevelAssignment(document.lines, "model_provider");
  if (currentProvider.index === undefined) {
    const managedModel = findTopLevelAssignment(document.lines, "model");
    insertDocumentLine(document, managedModel.index! + 1, MANAGED_MODEL_PROVIDER_LINE);
  } else {
    document.lines[currentProvider.index] = MANAGED_MODEL_PROVIDER_LINE;
  }
  installManagedProviderTable(document, installedUrl);
  return { text: renderDocument(document), previous, previousProviderTable };
}

function installV7IntegrationConfig(
  text: string,
  installedUrl: string,
  replaceExistingRoute: boolean,
): InstalledV7Config {
  const route = installV7Route(text, installedUrl, replaceExistingRoute);
  const features = installManagedFeatures(route.text);
  return {
    text: features.text,
    previous: route.previous,
    previousProviderTable: route.previousProviderTable,
    previousRemoteCompactionV2: features.previousRemoteCompactionV2,
    previousMultiAgent: features.previousMultiAgent,
    previousMultiAgentV2: features.previousMultiAgentV2,
  };
}

function verifyInstalledV7Route(text: string, journal: LegacyCodexIntegrationJournalV7): void {
  const lines = splitLines(text);
  const current = managedAssignments(lines);
  const nativeSelectionCanCoexist = !journal.previous.openai_base_url.present
    && !journal.previous.model_catalog_json.present
    && (!journal.previous.model_provider.present || journal.previous.model_provider.value === "openai");
  const provider = current.model_provider.value;
  const model = current.model.value;
  const providerIsBridge = provider === MANAGED_MODEL_PROVIDER;
  const providerIsOpenAi = !current.model_provider.present || provider === "openai";
  const modelIsWeb = typeof model === "string" && model.startsWith(MANAGED_MODEL_PREFIX);
  const selectionCanUseInstalledCatalog = providerIsBridge
    || (providerIsOpenAi && !modelIsWeb);
  if (!nativeSelectionCanCoexist) {
    if (model !== LEGACY_V7_MANAGED_MODEL || current.model.rawLine !== MANAGED_MODEL_LINE) {
      throw new Error("Codex model changed after setup; refusing to overwrite the user's newer value");
    }
    if (provider !== MANAGED_MODEL_PROVIDER || current.model_provider.rawLine !== MANAGED_MODEL_PROVIDER_LINE) {
      throw new Error("Codex model_provider changed after setup; refusing to overwrite the user's newer value");
    }
  } else if (!selectionCanUseInstalledCatalog) {
    throw new Error(
      "Codex model/model_provider no longer names either the installed ChatGPT Web provider or the built-in OpenAI provider",
    );
  }
  if (current.openai_base_url.present || current.model_catalog_json.present) {
    throw new Error(
      "Codex openai_base_url or model_catalog_json changed after setup; refusing to overwrite the user's newer value",
    );
  }
  verifyManagedProviderTable(
    text,
    journal.installed.provider.base_url,
    journal.installed.provider.requires_openai_auth === true,
  );
  verifyInstalledFeatures(text, journal);
}

function previousAssignmentExactlyMatches(
  current: PreviousAssignment,
  previous: PreviousAssignment,
): boolean {
  return current.present === previous.present
    && (!current.present || current.rawLine === previous.rawLine);
}

function providerTableExactlyMatches(
  current: PreviousProviderTable,
  previous: PreviousProviderTable,
): boolean {
  return current.present === previous.present
    && (!current.present || current.rawText === previous.rawText);
}

function verifyRestoredV7Route(text: string, journal: LegacyCodexIntegrationJournalV7): void {
  const document = parseDocument(text);
  const current = managedAssignments(document.lines);
  for (const key of ["model", "model_provider", "openai_base_url", "model_catalog_json"] as const) {
    if (!previousAssignmentExactlyMatches(current[key], journal.previous[key])) {
      throw new Error(`Codex ${key} changed while the bridge was disconnected; refusing to overwrite the user's newer value`);
    }
  }
  if (!providerTableExactlyMatches(snapshotProviderTable(document), journal.previousProviderTable)) {
    throw new Error(
      `Codex [${MANAGED_PROVIDER_TABLE}] changed while the bridge was disconnected; refusing to overwrite the user's newer value`,
    );
  }
  const previousFeatures: Array<readonly [string, PreviousFeatureAssignment]> = [
    ["remote_compaction_v2", journal.previousRemoteCompactionV2],
    ["multi_agent", journal.previousMultiAgent],
    ["multi_agent_v2", journal.previousMultiAgentV2],
  ];
  for (const [key, previous] of previousFeatures) {
    const feature = key === "multi_agent_v2"
      ? findMultiAgentV2Assignment(document.lines)
      : findFeatureAssignment(document.lines, key);
    const matches = feature.present === previous.present
      && (feature.tableName ?? "features") === (previous.tableName ?? "features")
      && (!feature.present || feature.rawLine === previous.rawLine);
    if (!matches) {
      throw new Error(
        `Codex [features].${key} changed while the bridge was disconnected; refusing to overwrite the user's newer value`,
      );
    }
  }
}

function assertPreservedV7Baseline(
  actual: InstalledV7Config,
  expected: LegacyCodexIntegrationJournalV7,
): void {
  for (const key of ["model", "model_provider", "openai_base_url", "model_catalog_json"] as const) {
    if (!previousAssignmentExactlyMatches(actual.previous[key], expected.previous[key])) {
      throw new Error(`Codex ${key} changed while the bridge was disconnected; refusing to replace it`);
    }
  }
  if (!providerTableExactlyMatches(actual.previousProviderTable, expected.previousProviderTable)) {
    throw new Error(`Codex [${MANAGED_PROVIDER_TABLE}] changed while the bridge was disconnected; refusing to replace it`);
  }
  assertPreservedPreviousFeature(
    actual.previousRemoteCompactionV2,
    expected.previousRemoteCompactionV2,
    "remote_compaction_v2",
  );
  assertPreservedPreviousFeature(actual.previousMultiAgent, expected.previousMultiAgent, "multi_agent");
  assertPreservedPreviousFeature(actual.previousMultiAgentV2, expected.previousMultiAgentV2, "multi_agent_v2");
}

function restoreV7Route(text: string, journal: LegacyCodexIntegrationJournalV7): string {
  verifyInstalledV7Route(text, journal);
  const document = parseDocument(text);
  const preserveNativeSelection = !journal.previous.openai_base_url.present
    && !journal.previous.model_catalog_json.present
    && (!journal.previous.model_provider.present || journal.previous.model_provider.value === "openai");
  removeProviderTable(document);

  for (const key of ["model", "model_provider"] as const) {
    const assignment = findTopLevelAssignment(document.lines, key);
    const keepUserSelection = preserveNativeSelection && (
      key === "model"
        ? !assignment.present || Boolean(assignment.value && !assignment.value.startsWith(MANAGED_MODEL_PREFIX))
        : !assignment.present || assignment.value === "openai"
    );
    if (keepUserSelection) continue;
    if (assignment.index === undefined) throw new Error(`Managed Codex ${key} is missing`);
    const previous = journal.previous[key];
    if (previous.present) {
      if (!previous.rawLine) throw new Error(`Codex integration journal is missing the prior ${key} line`);
      document.lines[assignment.index] = previous.rawLine;
    } else {
      removeDocumentLine(document, assignment.index);
    }
  }

  const removedAssignments = (["openai_base_url", "model_catalog_json"] as const)
    .map(key => ({ key, previous: journal.previous[key] }))
    .filter(item => item.previous.present)
    .sort((left, right) => (left.previous.index ?? Number.MAX_SAFE_INTEGER) - (right.previous.index ?? Number.MAX_SAFE_INTEGER));
  for (const item of removedAssignments) {
    if (!item.previous.rawLine) throw new Error(`Codex integration journal is missing the prior ${item.key} line`);
    const index = Math.min(item.previous.index ?? firstTableIndex(document.lines), firstTableIndex(document.lines));
    insertDocumentLine(document, index, item.previous.rawLine);
  }
  const restoredRoute = renderDocument(document);
  const restoredFeatures = restoreManagedFeatures(restoredRoute, journal);
  const restoredDocument = parseDocument(restoredFeatures);
  restoreProviderTable(restoredDocument, journal.previousProviderTable);
  return restoreTrailingFormat(renderDocument(restoredDocument), journal.format);
}

function v7Journal(
  configPath: string,
  installedUrl: string,
  patched: InstalledV7Config,
  format: NonNullable<LegacyCodexIntegrationJournalV7["format"]>,
): LegacyCodexIntegrationJournalV7 {
  return {
    version: 7,
    active: true,
    configPath,
    installed: {
      model: LEGACY_V7_MANAGED_MODEL,
      model_provider: MANAGED_MODEL_PROVIDER,
      provider: managedProviderValues(installedUrl),
      remote_compaction_v2: false,
      multi_agent: true,
      multi_agent_v2: false,
    },
    previous: patched.previous,
    previousProviderTable: patched.previousProviderTable,
    previousRemoteCompactionV2: patched.previousRemoteCompactionV2,
    previousMultiAgent: patched.previousMultiAgent,
    previousMultiAgentV2: patched.previousMultiAgentV2,
    format,
  };
}

interface InstalledV8Config {
  text: string;
  previous: CodexIntegrationJournal["previous"];
  previousRemoteCompactionV2: PreviousFeatureAssignment;
  previousMultiAgent: PreviousFeatureAssignment;
  previousMultiAgentV2: PreviousFeatureAssignment;
}

function managedOpenAiBaseUrlLine(baseUrl: string): string {
  return `openai_base_url = ${JSON.stringify(baseUrl)}`;
}

function installV8Route(
  text: string,
  installedUrl: string,
  replaceExistingRoute: boolean,
): Pick<InstalledV8Config, "text" | "previous"> {
  const document = parseDocument(text);
  const previous = managedAssignments(document.lines);
  // The table is not owned by v8, but duplicate definitions make the Codex TOML invalid.
  findTomlTable(document.lines, MANAGED_PROVIDER_TABLE);
  const conflicts: string[] = [];
  if (previous.model_provider.present && previous.model_provider.value !== MANAGED_OPENAI_PROVIDER) {
    conflicts.push(`model_provider=${JSON.stringify(previous.model_provider.value)}`);
  }
  for (const key of ["openai_base_url", "model_catalog_json"] as const) {
    const assignment = previous[key];
    if (assignment.present) conflicts.push(`${key}=${JSON.stringify(assignment.value)}`);
  }
  if (conflicts.length > 0 && !replaceExistingRoute) {
    throw new Error(
      `Codex already configures model routing (${conflicts.join(", ")}). `
      + "Rerun with --replace-codex-route to replace it reversibly.",
    );
  }

  removeManagedComment(document);
  const catalog = findTopLevelAssignment(document.lines, "model_catalog_json");
  if (catalog.index !== undefined) removeDocumentLine(document, catalog.index);

  const provider = findTopLevelAssignment(document.lines, "model_provider");
  if (provider.index === undefined) {
    const model = findTopLevelAssignment(document.lines, "model");
    insertDocumentLine(
      document,
      model.index === undefined ? firstTableIndex(document.lines) : model.index + 1,
      MANAGED_OPENAI_PROVIDER_LINE,
    );
  } else {
    document.lines[provider.index] = MANAGED_OPENAI_PROVIDER_LINE;
  }

  const baseUrl = findTopLevelAssignment(document.lines, "openai_base_url");
  if (baseUrl.index === undefined) {
    const managedProvider = findTopLevelAssignment(document.lines, "model_provider");
    insertDocumentLine(
      document,
      managedProvider.index === undefined ? firstTableIndex(document.lines) : managedProvider.index + 1,
      managedOpenAiBaseUrlLine(installedUrl),
    );
  } else {
    document.lines[baseUrl.index] = managedOpenAiBaseUrlLine(installedUrl);
  }
  const installedBaseUrl = findTopLevelAssignment(document.lines, "openai_base_url");
  insertDocumentLine(document, installedBaseUrl.index!, MANAGED_COMMENT);
  return { text: renderDocument(document), previous };
}

function installV8IntegrationConfig(
  text: string,
  installedUrl: string,
  replaceExistingRoute: boolean,
): InstalledV8Config {
  const route = installV8Route(text, installedUrl, replaceExistingRoute);
  const features = installManagedFeatures(route.text);
  return {
    text: features.text,
    previous: route.previous,
    previousRemoteCompactionV2: features.previousRemoteCompactionV2,
    previousMultiAgent: features.previousMultiAgent,
    previousMultiAgentV2: features.previousMultiAgentV2,
  };
}

function nativeBaselineCanPreserveModel(previous: CodexIntegrationJournal["previous"]): boolean {
  return !previous.openai_base_url.present
    && !previous.model_catalog_json.present
    && (!previous.model_provider.present || previous.model_provider.value === MANAGED_OPENAI_PROVIDER);
}

function modelSelectionMatchesRestoredV8Baseline(
  current: PreviousAssignment,
  previous: CodexIntegrationJournal["previous"],
): boolean {
  if (previousAssignmentExactlyMatches(current, previous.model)) return true;
  return nativeBaselineCanPreserveModel(previous)
    && (!current.present || !current.value?.startsWith(MANAGED_MODEL_PREFIX));
}

function verifyPreviousFeatures(
  text: string,
  previousRemoteCompactionV2: PreviousFeatureAssignment,
  previousMultiAgent: PreviousFeatureAssignment,
  previousMultiAgentV2: PreviousFeatureAssignment,
  phase: "disconnected" | "migration",
): void {
  const lines = splitLines(text);
  const previousFeatures: Array<readonly [string, PreviousFeatureAssignment]> = [
    ["remote_compaction_v2", previousRemoteCompactionV2],
    ["multi_agent", previousMultiAgent],
    ["multi_agent_v2", previousMultiAgentV2],
  ];
  for (const [key, previous] of previousFeatures) {
    const feature = key === "multi_agent_v2"
      ? findMultiAgentV2Assignment(lines)
      : findFeatureAssignment(lines, key);
    const matches = feature.present === previous.present
      && (feature.tableName ?? "features") === (previous.tableName ?? "features")
      && (!feature.present || feature.rawLine === previous.rawLine);
    if (!matches) {
      throw new Error(
        `Codex [features].${key} changed while the bridge was ${phase === "disconnected" ? "disconnected" : "migrating"}; refusing to overwrite the user's newer value`,
      );
    }
  }
}

function verifyInstalledV8Route(
  text: string,
  journal: CodexIntegrationJournal,
  options: { allowLegacyManagedCompaction?: boolean } = {},
): void {
  const lines = splitLines(text);
  const current = managedAssignments(lines);
  if (current.model_provider.value !== MANAGED_OPENAI_PROVIDER
    || current.model_provider.rawLine !== MANAGED_OPENAI_PROVIDER_LINE) {
    throw new Error("Codex model_provider changed after setup; refusing to overwrite the user's newer value");
  }
  const expectedBaseUrl = managedOpenAiBaseUrlLine(journal.installed.openai_base_url);
  if (current.openai_base_url.value !== journal.installed.openai_base_url
    || current.openai_base_url.rawLine !== expectedBaseUrl) {
    throw new Error("Codex openai_base_url changed after setup; refusing to overwrite the user's newer value");
  }
  if (current.model_catalog_json.present) {
    throw new Error("Codex model_catalog_json changed after setup; refusing to overwrite the user's newer value");
  }
  if (!lines.includes(MANAGED_COMMENT)) {
    throw new Error("Managed Codex route marker changed after setup; refusing to overwrite it");
  }
  verifyInstalledFeatures(text, journal, {
    allowLegacyV8ManagedCompaction: options.allowLegacyManagedCompaction,
  });
}

function verifyRestoredV8Route(text: string, journal: CodexIntegrationJournal): void {
  const current = managedAssignments(splitLines(text));
  for (const key of ["model_provider", "openai_base_url", "model_catalog_json"] as const) {
    if (!previousAssignmentExactlyMatches(current[key], journal.previous[key])) {
      throw new Error(`Codex ${key} changed while the bridge was disconnected; refusing to overwrite the user's newer value`);
    }
  }
  if (!modelSelectionMatchesRestoredV8Baseline(current.model, journal.previous)) {
    throw new Error("Codex model changed while the bridge was disconnected; refusing to overwrite the user's newer value");
  }
  verifyPreviousFeatures(
    text,
    journal.previousRemoteCompactionV2,
    journal.previousMultiAgent,
    journal.previousMultiAgentV2,
    "disconnected",
  );
}

function assertPreservedV8Baseline(actual: InstalledV8Config, expected: CodexIntegrationJournal): void {
  for (const key of ["model_provider", "openai_base_url", "model_catalog_json"] as const) {
    if (!previousAssignmentExactlyMatches(actual.previous[key], expected.previous[key])) {
      throw new Error(`Codex ${key} changed while the bridge was disconnected; refusing to replace it`);
    }
  }
  if (!modelSelectionMatchesRestoredV8Baseline(actual.previous.model, expected.previous)) {
    throw new Error("Codex model changed while the bridge was disconnected; refusing to replace it");
  }
  assertPreservedPreviousFeature(
    actual.previousRemoteCompactionV2,
    expected.previousRemoteCompactionV2,
    "remote_compaction_v2",
  );
  assertPreservedPreviousFeature(actual.previousMultiAgent, expected.previousMultiAgent, "multi_agent");
  assertPreservedPreviousFeature(actual.previousMultiAgentV2, expected.previousMultiAgentV2, "multi_agent_v2");
}

function restoreV8Route(text: string, journal: CodexIntegrationJournal): string {
  verifyInstalledV8Route(text, journal);
  const document = parseDocument(text);
  removeManagedComment(document);

  for (const key of ["openai_base_url", "model_provider"] as const) {
    const assignment = findTopLevelAssignment(document.lines, key);
    if (assignment.index === undefined) throw new Error(`Managed Codex ${key} is missing`);
    const previous = journal.previous[key];
    if (previous.present) {
      if (!previous.rawLine) throw new Error(`Codex integration journal is missing the prior ${key} line`);
      document.lines[assignment.index] = previous.rawLine;
    } else {
      removeDocumentLine(document, assignment.index);
    }
  }

  if (journal.previous.model_catalog_json.present) {
    const previousCatalog = journal.previous.model_catalog_json;
    if (!previousCatalog.rawLine) {
      throw new Error("Codex integration journal is missing the prior model_catalog_json line");
    }
    const index = Math.min(
      previousCatalog.index ?? firstTableIndex(document.lines),
      firstTableIndex(document.lines),
    );
    insertDocumentLine(document, index, previousCatalog.rawLine);
  }

  const currentModel = findTopLevelAssignment(document.lines, "model");
  if (currentModel.present && currentModel.value?.startsWith(MANAGED_MODEL_PREFIX)) {
    const previousModel = journal.previous.model;
    if (currentModel.index === undefined) throw new Error("Managed Codex model is missing");
    if (previousModel.present) {
      if (!previousModel.rawLine) throw new Error("Codex integration journal is missing the prior model line");
      document.lines[currentModel.index] = previousModel.rawLine;
    } else {
      removeDocumentLine(document, currentModel.index);
    }
  }

  const restoredFeatures = restoreManagedFeatures(renderDocument(document), journal);
  return restoreTrailingFormat(restoredFeatures, journal.format);
}

function updateV8RouteUrl(text: string, journal: CodexIntegrationJournal, installedUrl: string): string {
  verifyInstalledV8Route(text, journal, { allowLegacyManagedCompaction: true });
  const document = parseDocument(text);
  const current = findTopLevelAssignment(document.lines, "openai_base_url");
  if (current.index === undefined) throw new Error("Managed Codex openai_base_url is missing");
  document.lines[current.index] = managedOpenAiBaseUrlLine(installedUrl);
  return installManagedFeatures(renderDocument(document)).text;
}

function v8Journal(
  configPath: string,
  installedUrl: string,
  patched: InstalledV8Config,
  format: NonNullable<CodexIntegrationJournal["format"]>,
): CodexIntegrationJournal {
  return {
    version: 8,
    active: true,
    configPath,
    installed: {
      openai_base_url: installedUrl,
      model_provider: MANAGED_OPENAI_PROVIDER,
      remote_compaction_v2: true,
      multi_agent: true,
      multi_agent_v2: false,
    },
    previous: patched.previous,
    previousRemoteCompactionV2: patched.previousRemoteCompactionV2,
    previousMultiAgent: patched.previousMultiAgent,
    previousMultiAgentV2: patched.previousMultiAgentV2,
    format,
  };
}

function verifyRestoredV7RouteForV8Migration(
  text: string,
  journal: LegacyCodexIntegrationJournalV7,
): void {
  const current = managedAssignments(splitLines(text));
  for (const key of ["model_provider", "openai_base_url", "model_catalog_json"] as const) {
    if (!previousAssignmentExactlyMatches(current[key], journal.previous[key])) {
      throw new Error(`Codex ${key} changed while the v7 bridge was disconnected; refusing migration`);
    }
  }
  const previous = journal.previous as CodexIntegrationJournal["previous"];
  if (!modelSelectionMatchesRestoredV8Baseline(current.model, previous)) {
    throw new Error("Codex model changed while the v7 bridge was disconnected; refusing migration");
  }
  verifyPreviousFeatures(
    text,
    journal.previousRemoteCompactionV2,
    journal.previousMultiAgent,
    journal.previousMultiAgentV2,
    "migration",
  );
  // v8 never edits the inactive named-provider table. Any user changes there remain byte-for-byte.
}

function restoreLegacyV2(text: string, journal: LegacyCodexIntegrationJournal): string {
  if (!text.includes(journal.providerBlock)) {
    throw new Error("Managed legacy Codex provider block changed after setup; refusing migration");
  }
  const withoutProvider = text.replace(journal.providerBlock, "").replace(/\n{3,}/g, "\n\n");
  const document = parseDocument(withoutProvider);
  for (const key of ["model_provider", "model_catalog_json"] as const) {
    const current = findTopLevelAssignment(document.lines, key);
    if (current.value !== journal.installed[key] || current.index === undefined) {
      throw new Error(`Managed legacy Codex ${key} changed after setup; refusing migration`);
    }
    const previous = journal.previous[key];
    if (previous.present) {
      if (!previous.rawLine) throw new Error(`Legacy Codex integration journal is missing the prior ${key} line`);
      document.lines[current.index] = previous.rawLine;
    } else {
      removeDocumentLine(document, current.index);
    }
  }
  removeManagedComment(document);
  const restoredCatalog = findTopLevelAssignment(document.lines, "model_catalog_json");
  if (restoredCatalog.index !== undefined && restoredCatalog.value && !existsSync(resolve(restoredCatalog.value))) {
    removeDocumentLine(document, restoredCatalog.index);
  }
  return renderDocument(document);
}

function readJournal(): AnyCodexIntegrationJournal | undefined {
  const path = getCodexJournalPath();
  if (!existsSync(path)) return undefined;
  const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (value.version === 8
    && typeof value.active === "boolean"
    && value.installed
    && value.previous
    && value.previousRemoteCompactionV2
    && value.previousMultiAgent
    && value.previousMultiAgentV2
    && typeof value.configPath === "string") {
    return value as unknown as CodexIntegrationJournal;
  }
  if (value.version === 7
    && typeof value.active === "boolean"
    && value.installed
    && value.previous
    && value.previousProviderTable
    && value.previousRemoteCompactionV2
    && value.previousMultiAgent
    && value.previousMultiAgentV2
    && typeof value.configPath === "string") {
    return value as unknown as LegacyCodexIntegrationJournalV7;
  }
  if (value.version === 6
    && typeof value.active === "boolean"
    && value.installed
    && value.previous
    && value.previousRemoteCompactionV2
    && value.previousMultiAgent
    && value.previousMultiAgentV2
    && typeof value.configPath === "string") {
    return value as unknown as LegacyCodexIntegrationJournalV6;
  }
  if (value.version === 5
    && typeof value.active === "boolean"
    && value.installed
    && value.previous
    && value.previousRemoteCompactionV2
    && value.previousMultiAgent
    && typeof value.configPath === "string") {
    return value as unknown as LegacyCodexIntegrationJournalV5;
  }
  if (value.version === 4
    && typeof value.active === "boolean"
    && value.installed
    && value.previous
    && typeof value.configPath === "string") {
    return value as unknown as LegacyCodexIntegrationJournalV4;
  }
  if (value.version === 3 && value.installed && value.previous && typeof value.configPath === "string") {
    return value as unknown as LegacyCodexIntegrationJournalV3;
  }
  if (value.version === 2 && value.installed && value.previous && typeof value.providerBlock === "string") {
    return value as unknown as LegacyCodexIntegrationJournal;
  }
  throw new Error(`Invalid Codex integration journal: ${path}`);
}

function assertJournalTargetsConfig(
  journal: AnyCodexIntegrationJournal,
  configPath: string,
): void {
  const pathIdentity = (value: string): string => {
    const normalized = resolve(value);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  if (pathIdentity(journal.configPath) !== pathIdentity(configPath)) {
    throw new Error(
      `Codex integration journal belongs to ${journal.configPath}, not the active config ${configPath}`,
    );
  }
}

function legacyBaseline(
  text: string,
  journal:
    | LegacyCodexIntegrationJournalV7
    | LegacyManagedRouteJournal
    | LegacyCodexIntegrationJournal,
): string {
  if (journal.version === 7) {
    if (journal.active) return restoreV7Route(text, journal);
    verifyRestoredV7RouteForV8Migration(text, journal);
    return text;
  }
  if (journal.version === 2) {
    if (existsSync(journal.catalogPath) && sha256(readFileSync(journal.catalogPath)) !== journal.catalogSha256) {
      throw new Error(`Managed legacy catalog changed after setup; refusing migration: ${journal.catalogPath}`);
    }
    return restoreLegacyV2(text, journal);
  }
  if ((journal.version === 4 || journal.version === 5 || journal.version === 6) && !journal.active) {
    verifyRestoredRoute(text, journal);
    return text;
  }
  verifyInstalledRoute(text, journal);
  return restoreManagedRoute(text, journal);
}

export function preflightCodexIntegration(
  config: AppConfig,
  options: InstallCodexIntegrationOptions = {},
): void {
  const configPath = getCodexConfigPath();
  const currentText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const existing = readJournal();
  const installedUrl = routeUrl(config);
  if (existing) assertJournalTargetsConfig(existing, configPath);
  if (existing?.version === 8) {
    if (existing.active) verifyInstalledV8Route(currentText, existing, {
      allowLegacyManagedCompaction: existing.installed.remote_compaction_v2 === false,
    });
    else verifyRestoredV8Route(currentText, existing);
    return;
  }
  const baseline = existing ? legacyBaseline(currentText, existing) : currentText;
  installV8IntegrationConfig(
    baseline,
    installedUrl,
    existing ? true : options.replaceExistingRoute === true,
  );
}

export function installCodexIntegration(
  config: AppConfig,
  options: InstallCodexIntegrationOptions = {},
): CodexIntegrationJournal {
  const configPath = getCodexConfigPath();
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const currentText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const existing = readJournal();
  const installedUrl = routeUrl(config);
  if (existing) assertJournalTargetsConfig(existing, configPath);

  if (existing?.version === 8) {
    let installedText: string;
    let updated: CodexIntegrationJournal;
    if (existing.active) {
      installedText = updateV8RouteUrl(currentText, existing, installedUrl);
      updated = {
        ...existing,
        active: true,
        installed: {
          ...existing.installed,
          openai_base_url: installedUrl,
          remote_compaction_v2: true,
        },
      };
    } else {
      verifyRestoredV8Route(currentText, existing);
      const patched = installV8IntegrationConfig(currentText, installedUrl, true);
      assertPreservedV8Baseline(patched, existing);
      installedText = patched.text;
      updated = {
        ...existing,
        active: true,
        installed: {
          ...existing.installed,
          openai_base_url: installedUrl,
          remote_compaction_v2: true,
        },
        previous: patched.previous,
        previousRemoteCompactionV2: patched.previousRemoteCompactionV2,
        previousMultiAgent: patched.previousMultiAgent,
        previousMultiAgentV2: patched.previousMultiAgentV2,
        format: textFormat(currentText),
      };
    }
    writeFilesWithCompensation([
      { path: configPath, data: installedText },
      { path: getCodexJournalPath(), data: `${JSON.stringify(updated, null, 2)}\n` },
    ], [getCodexModelsCachePath()]);
    return updated;
  }

  const baseline = existing ? legacyBaseline(currentText, existing) : currentText;
  const patched = installV8IntegrationConfig(
    baseline,
    installedUrl,
    existing ? true : options.replaceExistingRoute === true,
  );
  const journal = v8Journal(configPath, installedUrl, patched, textFormat(baseline));
  writeFilesWithCompensation([
    { path: configPath, data: patched.text },
    { path: getCodexJournalPath(), data: `${JSON.stringify(journal, null, 2)}\n` },
  ], [
    getCodexModelsCachePath(),
    ...(existing?.version === 2 ? [existing.catalogPath] : []),
  ]);
  return journal;
}

export function deactivateCodexIntegration(): SetCodexIntegrationActiveResult {
  const existing = readJournal();
  if (!existing) return { changed: false, active: false };
  if (existing.version === 2) {
    throw new Error("Legacy Codex integration must be upgraded by Setup before the bridge can be disconnected");
  }
  assertJournalTargetsConfig(existing, getCodexConfigPath());
  if (!existsSync(existing.configPath)) throw new Error(`Codex config is missing: ${existing.configPath}`);
  const current = readFileSync(existing.configPath, "utf8");
  if (existing.version === 8) {
    if (!existing.active) {
      verifyRestoredV8Route(current, existing);
      return { changed: false, active: false };
    }
    const restored = restoreV8Route(current, existing);
    const disconnected: CodexIntegrationJournal = { ...existing, active: false };
    writeFilesWithCompensation([
      { path: existing.configPath, data: restored },
      { path: getCodexJournalPath(), data: `${JSON.stringify(disconnected, null, 2)}\n` },
    ], [getCodexModelsCachePath()]);
    return { changed: true, active: false };
  }
  if (existing.version === 7) {
    if (!existing.active) {
      verifyRestoredV7Route(current, existing);
      return { changed: false, active: false };
    }
    const restored = restoreV7Route(current, existing);
    const disconnected: LegacyCodexIntegrationJournalV7 = { ...existing, active: false };
    writeFilesWithCompensation([
      { path: existing.configPath, data: restored },
      { path: getCodexJournalPath(), data: `${JSON.stringify(disconnected, null, 2)}\n` },
    ], [getCodexModelsCachePath()]);
    return { changed: true, active: false };
  }
  if ((existing.version === 4 || existing.version === 5 || existing.version === 6) && !existing.active) {
    verifyRestoredRoute(current, existing);
    return { changed: false, active: false };
  }
  const restored = restoreManagedRoute(current, existing);
  const disconnected:
    | LegacyCodexIntegrationJournalV6
    | LegacyCodexIntegrationJournalV5
    | LegacyCodexIntegrationJournalV4 = existing.version === 6 || existing.version === 5
      ? { ...existing, active: false }
      : { ...existing, version: 4, active: false };
  writeFilesWithCompensation([
    { path: existing.configPath, data: restored },
    { path: getCodexJournalPath(), data: `${JSON.stringify(disconnected, null, 2)}\n` },
  ], [getCodexModelsCachePath()]);
  return { changed: true, active: false };
}

export function activateCodexIntegration(): SetCodexIntegrationActiveResult {
  const existing = readJournal();
  if (!existing) throw new Error("Codex integration is not installed");
  if (existing.version === 2) {
    throw new Error("Legacy Codex integration must be upgraded by Setup before the bridge can be reconnected");
  }
  assertJournalTargetsConfig(existing, getCodexConfigPath());
  if (!existsSync(existing.configPath)) throw new Error(`Codex config is missing: ${existing.configPath}`);
  const current = readFileSync(existing.configPath, "utf8");
  if (existing.version === 8) {
    if (existing.active) {
      const allowLegacyManagedCompaction = existing.installed.remote_compaction_v2 === false;
      verifyInstalledV8Route(current, existing, { allowLegacyManagedCompaction });
      if (allowLegacyManagedCompaction) {
        const reconnected = updateV8RouteUrl(current, existing, existing.installed.openai_base_url);
        const updated: CodexIntegrationJournal = {
          ...existing,
          installed: {
            ...existing.installed,
            remote_compaction_v2: true,
          },
        };
        writeFilesWithCompensation([
          { path: existing.configPath, data: reconnected },
          { path: getCodexJournalPath(), data: `${JSON.stringify(updated, null, 2)}\n` },
        ], [getCodexModelsCachePath()]);
        return { changed: true, active: true };
      }
      return { changed: false, active: true };
    }
    verifyRestoredV8Route(current, existing);
    const patched = installV8IntegrationConfig(current, existing.installed.openai_base_url, true);
    assertPreservedV8Baseline(patched, existing);
    const connected: CodexIntegrationJournal = {
      ...existing,
      active: true,
      installed: {
        ...existing.installed,
        remote_compaction_v2: true,
      },
      previous: patched.previous,
      previousRemoteCompactionV2: patched.previousRemoteCompactionV2,
      previousMultiAgent: patched.previousMultiAgent,
      previousMultiAgentV2: patched.previousMultiAgentV2,
      format: textFormat(current),
    };
    writeFilesWithCompensation([
      { path: existing.configPath, data: patched.text },
      { path: getCodexJournalPath(), data: `${JSON.stringify(connected, null, 2)}\n` },
    ], [getCodexModelsCachePath()]);
    return { changed: true, active: true };
  }

  const baseline = legacyBaseline(current, existing);
  const installedUrl = existing.version === 7
    ? existing.installed.provider.base_url
    : existing.installed.openai_base_url;
  const patched = installV8IntegrationConfig(baseline, installedUrl, true);
  const connected = v8Journal(
    existing.configPath,
    installedUrl,
    patched,
    textFormat(baseline),
  );
  writeFilesWithCompensation([
    { path: existing.configPath, data: patched.text },
    { path: getCodexJournalPath(), data: `${JSON.stringify(connected, null, 2)}\n` },
  ], [getCodexModelsCachePath()]);
  return { changed: true, active: true };
}

export function reconcileCodexIntegrationOnRuntimeStart(): SetCodexIntegrationActiveResult {
  const status = inspectCodexIntegration();
  if (!status.installed || !status.active) return { changed: false, active: status.active };
  if (status.errors.length > 0) {
    throw new Error(`Codex integration startup reconcile failed: ${status.errors.join("; ")}`);
  }
  return activateCodexIntegration();
}

export function uninstallCodexIntegration(): UninstallCodexIntegrationResult {
  const journal = readJournal();
  if (!journal) return { changed: false };
  assertJournalTargetsConfig(journal, getCodexConfigPath());
  if (!existsSync(journal.configPath)) throw new Error(`Codex config is missing: ${journal.configPath}`);
  const current = readFileSync(journal.configPath, "utf8");
  let restored: string;
  if (journal.version === 8) {
    if (journal.active) restored = restoreV8Route(current, journal);
    else {
      verifyRestoredV8Route(current, journal);
      restored = current;
    }
  } else if (journal.version === 7) {
    if (journal.active) restored = restoreV7Route(current, journal);
    else {
      verifyRestoredV7Route(current, journal);
      restored = current;
    }
  } else if (journal.version === 2) {
    if (existsSync(journal.catalogPath) && sha256(readFileSync(journal.catalogPath)) !== journal.catalogSha256) {
      throw new Error(`Managed legacy catalog changed after setup: ${journal.catalogPath}`);
    }
    restored = restoreLegacyV2(current, journal);
  } else if ((journal.version === 4 || journal.version === 5 || journal.version === 6) && !journal.active) {
    verifyRestoredRoute(current, journal);
    restored = current;
  } else {
    restored = restoreManagedRoute(current, journal);
  }
  const configSnapshot = snapshotFile(journal.configPath);
  const catalogSnapshot = journal.version === 2 ? snapshotFile(journal.catalogPath) : undefined;
  const modelsCacheSnapshot = snapshotFile(getCodexModelsCachePath());
  try {
    atomicWriteFile(journal.configPath, restored);
    if (catalogSnapshot?.exists) rmSync(catalogSnapshot.path);
    rmSync(modelsCacheSnapshot.path, { force: true });
    rmSync(getCodexJournalPath(), { force: true });
  } catch (error) {
    const rollbackFailures: string[] = [];
    for (const snapshot of [modelsCacheSnapshot, catalogSnapshot, configSnapshot]) {
      if (!snapshot) continue;
      try {
        restoreFileSnapshot(snapshot);
      } catch (caught) {
        rollbackFailures.push(`${snapshot.path}: ${caught instanceof Error ? caught.message : String(caught)}`);
      }
    }
    const primary = error instanceof Error ? error.message : String(error);
    throw new Error(rollbackFailures.length > 0
      ? `${primary}; Codex integration rollback also failed: ${rollbackFailures.join("; ")}`
      : primary);
  }
  return { changed: true };
}

export function inspectCodexIntegration(): {
  installed: boolean;
  active: boolean;
  catalogActive: boolean;
  configPath: string;
  routeUrl?: string;
  journal?: AnyCodexIntegrationJournal;
  errors: string[];
} {
  const journal = readJournal();
  const errors: string[] = [];
  let catalogActive = false;
  if (journal) {
    try {
      assertJournalTargetsConfig(journal, getCodexConfigPath());
      const text = readFileSync(journal.configPath, "utf8");
      if (journal.version === 8) {
        if (journal.active) verifyInstalledV8Route(text, journal, {
          allowLegacyManagedCompaction: journal.installed.remote_compaction_v2 === false,
        });
        else verifyRestoredV8Route(text, journal);
        catalogActive = journal.active
          && findTopLevelAssignment(splitLines(text), "model_provider").value === MANAGED_OPENAI_PROVIDER
          && findTopLevelAssignment(splitLines(text), "openai_base_url").value === journal.installed.openai_base_url;
      }
      else if (journal.version === 7) {
        if (journal.active) verifyInstalledV7Route(text, journal);
        else verifyRestoredV7Route(text, journal);
        catalogActive = journal.active
          && journal.installed.provider.requires_openai_auth === MANAGED_PROVIDER_REQUIRES_OPENAI_AUTH
          && findTopLevelAssignment(splitLines(text), "model_provider").value === MANAGED_MODEL_PROVIDER;
      }
      else if ((journal.version === 4 || journal.version === 5 || journal.version === 6) && !journal.active) {
        verifyRestoredRoute(text, journal);
      }
      else if (journal.version === 3 || journal.version === 4 || journal.version === 5 || journal.version === 6) {
        verifyInstalledRoute(text, journal);
      }
      else {
        const lines = splitLines(text);
        for (const key of ["model_provider", "model_catalog_json"] as const) {
          if (findTopLevelAssignment(lines, key).value !== journal.installed[key]) {
            errors.push(`Codex ${key} no longer matches this installation`);
          }
        }
        if (!text.includes(journal.providerBlock)) errors.push("Managed legacy Codex provider block no longer matches this installation");
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    installed: Boolean(journal),
    active: journal?.version === 4 || journal?.version === 5 || journal?.version === 6
      || journal?.version === 7 || journal?.version === 8
      ? journal.active
      : Boolean(journal),
    catalogActive,
    configPath: getCodexConfigPath(),
    ...(journal?.version === 8
      ? { routeUrl: journal.installed.openai_base_url }
      : journal?.version === 7
        ? { routeUrl: journal.installed.provider.base_url }
      : journal?.version === 3 || journal?.version === 4 || journal?.version === 5 || journal?.version === 6
        ? { routeUrl: journal.installed.openai_base_url }
        : {}),
    ...(journal ? { journal } : {}),
    errors,
  };
}

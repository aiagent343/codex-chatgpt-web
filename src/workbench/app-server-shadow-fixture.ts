import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  APP_SERVER_SHADOW_NOTIFICATION_METHODS,
  compareAppServerShadowCoverage,
  type AppServerShadowCoverage,
} from "./app-server-shadow";
import type { CodexJsonEvent } from "./types";

const MAX_FIXTURE_BYTES = 2 * 1024 * 1024;
const MAX_FIXTURE_EVENTS = 10_000;
const NOTIFICATION_METHODS: ReadonlySet<string> = new Set(APP_SERVER_SHADOW_NOTIFICATION_METHODS);

export interface AppServerShadowCoverageFixtureInput {
  execJsonlPath: string;
  shadowJsonlPath: string;
}

export interface AppServerShadowCoverageFixtureReport {
  readonly fixture: "TP14_APP_SERVER_EXEC_SHADOW_COVERAGE";
  readonly status: "PASS";
  readonly execEventCount: number;
  readonly shadowEventCount: number;
  readonly execSha256: string;
  readonly shadowSha256: string;
  readonly coverage: AppServerShadowCoverage;
  readonly sideEffectsAllowed: false;
  readonly mayCompleteMission: false;
}

interface InertShadowFixtureEvent {
  readonly method: string;
  readonly shadowOnly: true;
  readonly mayDriveSideEffects: false;
  readonly mayCompleteMission: false;
}

export async function verifyAppServerShadowCoverageFixture(
  input: AppServerShadowCoverageFixtureInput,
): Promise<AppServerShadowCoverageFixtureReport> {
  const [execBytes, shadowBytes] = await Promise.all([
    readBoundedFixture(input.execJsonlPath, "exec JSON"),
    readBoundedFixture(input.shadowJsonlPath, "App Server shadow"),
  ]);
  const execEvents = parseExecEvents(execBytes);
  const shadowEvents = parseShadowEvents(shadowBytes);
  const coverage = compareAppServerShadowCoverage(execEvents, shadowEvents);
  if (!coverage.complete || coverage.missing.length > 0 || coverage.unexpected.length > 0) {
    throw new Error(`App Server shadow coverage mismatch: missing=${coverage.missing.join(",") || "none"}; `
      + `unexpected=${coverage.unexpected.join(",") || "none"}`);
  }
  return Object.freeze({
    fixture: "TP14_APP_SERVER_EXEC_SHADOW_COVERAGE" as const,
    status: "PASS" as const,
    execEventCount: execEvents.length,
    shadowEventCount: shadowEvents.length,
    execSha256: sha256(execBytes),
    shadowSha256: sha256(shadowBytes),
    coverage,
    sideEffectsAllowed: false as const,
    mayCompleteMission: false as const,
  });
}

async function readBoundedFixture(pathname: string, label: string): Promise<Buffer> {
  if (!pathname.trim()) throw new Error(`${label} fixture path is required`);
  const bytes = await readFile(pathname);
  if (bytes.byteLength === 0) throw new Error(`${label} fixture is empty`);
  if (bytes.byteLength > MAX_FIXTURE_BYTES) throw new Error(`${label} fixture exceeds the bounded byte limit`);
  return bytes;
}

function parseExecEvents(bytes: Buffer): CodexJsonEvent[] {
  return parseJsonLines(bytes, "exec JSON").map((value, index) => {
    if (!isRecord(value) || typeof value.type !== "string" || value.type.length === 0) {
      throw new Error(`exec JSON event ${index + 1} is not a Codex JSON event`);
    }
    return value as CodexJsonEvent;
  });
}

function parseShadowEvents(bytes: Buffer): InertShadowFixtureEvent[] {
  return parseJsonLines(bytes, "App Server shadow").map((value, index) => {
    if (!isRecord(value)
      || typeof value.method !== "string"
      || !NOTIFICATION_METHODS.has(value.method)) {
      throw new Error(`App Server shadow event ${index + 1} has an unsupported notification method`);
    }
    if (value.shadowOnly !== true
      || value.mayDriveSideEffects !== false
      || value.mayCompleteMission !== false
      || Object.prototype.hasOwnProperty.call(value, "id")) {
      throw new Error(`App Server shadow event ${index + 1} must be inert`);
    }
    return value as unknown as InertShadowFixtureEvent;
  });
}

function parseJsonLines(bytes: Buffer, label: string): unknown[] {
  const lines = bytes.toString("utf8").split(/\r?\n/).filter(line => line.trim().length > 0);
  if (lines.length === 0) throw new Error(`${label} fixture contains no events`);
  if (lines.length > MAX_FIXTURE_EVENTS) throw new Error(`${label} fixture exceeds the bounded event limit`);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      throw new Error(`${label} event ${index + 1} is not valid JSONL`);
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").toUpperCase();
}

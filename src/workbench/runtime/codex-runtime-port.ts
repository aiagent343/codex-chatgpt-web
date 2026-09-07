import type {
  CodexJsonEvent,
  CodexRunResult,
  CodexRunner,
  RunTurnOptions,
} from "../types";

export interface CodexRuntimeCapabilities {
  executionAuthority: "exec_json" | "app_server";
  primaryTransport: "exec_json" | "app_server";
  resumeTransport: "exec_resume" | "app_server";
  appServerMode: "disabled" | "read_only_shadow" | "execution_authority";
  allowsDualExecution: false;
}

export function createAppServerPrimaryRuntimePort(appServerRunner: CodexRunner): CodexRuntimePort {
  if (!appServerRunner || typeof appServerRunner.runTurn !== "function") {
    throw new Error("CodexRuntimePort requires the App Server execution runner");
  }
  const capabilities = Object.freeze<CodexRuntimeCapabilities>({
    executionAuthority: "app_server",
    primaryTransport: "app_server",
    resumeTransport: "app_server",
    appServerMode: "execution_authority",
    allowsDualExecution: false,
  });
  return Object.freeze({
    get cliVersion(): string | null { return appServerRunner.cliVersion; },
    get executable(): string | undefined { return appServerRunner.executable; },
    get cliExecutableSha256(): string | null | undefined { return appServerRunner.cliExecutableSha256; },
    capabilities: () => capabilities,
    runTurn: (turn: RunTurnOptions, onEvent: (event: CodexJsonEvent) => void | Promise<void>, signal: AbortSignal) =>
      appServerRunner.runTurn(turn, onEvent, signal),
  });
}

export interface AppServerReadOnlyShadow {
  readonly mode: "read_only_shadow";
  observePrimaryEvent(event: CodexJsonEvent): void | Promise<void>;
}

export interface CodexRuntimePort extends CodexRunner {
  capabilities(): Readonly<CodexRuntimeCapabilities>;
}

export interface ExecPrimaryRuntimePortOptions {
  execRunner: CodexRunner;
  appServerShadow?: AppServerReadOnlyShadow;
}

const APP_SERVER_EXECUTION_METHODS = [
  "runTurn",
  "startTurn",
  "startThread",
  "resumeThread",
  "interruptTurn",
] as const;

function assertReadOnlyShadow(shadow: AppServerReadOnlyShadow | undefined): void {
  if (!shadow) return;
  if (shadow.mode !== "read_only_shadow" || typeof shadow.observePrimaryEvent !== "function") {
    throw new Error("CodexRuntimePort requires an App Server read-only shadow observer");
  }
  const record = shadow as unknown as Record<string, unknown>;
  const forbidden = APP_SERVER_EXECUTION_METHODS.find(method => typeof record[method] === "function");
  if (forbidden) {
    throw new Error(`CodexRuntimePort read-only shadow must not expose execution method ${forbidden}`);
  }
}

export function createExecPrimaryRuntimePort(
  options: ExecPrimaryRuntimePortOptions,
): CodexRuntimePort {
  if (!options.execRunner || typeof options.execRunner.runTurn !== "function") {
    throw new Error("CodexRuntimePort requires the stable exec JSON runner");
  }
  assertReadOnlyShadow(options.appServerShadow);

  const capabilities = Object.freeze<CodexRuntimeCapabilities>({
    executionAuthority: "exec_json",
    primaryTransport: "exec_json",
    resumeTransport: "exec_resume",
    appServerMode: options.appServerShadow ? "read_only_shadow" : "disabled",
    allowsDualExecution: false,
  });

  return Object.freeze({
    get cliVersion(): string | null {
      return options.execRunner.cliVersion;
    },
    get executable(): string | undefined { return options.execRunner.executable; },
    get cliExecutableSha256(): string | null | undefined { return options.execRunner.cliExecutableSha256; },
    capabilities(): Readonly<CodexRuntimeCapabilities> {
      return capabilities;
    },
    async runTurn(
      turn: RunTurnOptions,
      onEvent: (event: CodexJsonEvent) => void | Promise<void>,
      signal: AbortSignal,
    ): Promise<CodexRunResult> {
      return options.execRunner.runTurn(turn, async event => {
        await onEvent(event);
        await options.appServerShadow?.observePrimaryEvent(event);
      }, signal);
    },
  });
}

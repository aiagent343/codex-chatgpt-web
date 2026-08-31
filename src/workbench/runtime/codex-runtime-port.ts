import type {
  CodexJsonEvent,
  CodexRunResult,
  CodexRunner,
  RunTurnOptions,
} from "../types";

export interface CodexRuntimeCapabilities {
  executionAuthority: "exec_json";
  primaryTransport: "exec_json";
  resumeTransport: "exec_resume";
  appServerMode: "disabled" | "read_only_shadow";
  allowsDualExecution: false;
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

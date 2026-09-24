import { inspectCodexIntegration, reconcileCodexIntegrationOnRuntimeStart } from "./codex-integration";
import { loadConfig } from "./config";
import { isAbsolute } from "node:path";

export type RuntimeStartupMode = "normal" | "recovery-dependency";

// An explicit CLI argument, not inherited ambient state. Older runtimes reject this
// unknown argument before any reconciliation; they cannot silently claim support.
export function takeRuntimeStartupMode(args: string[]): RuntimeStartupMode {
  const matches = args.filter(arg => arg.startsWith("--recovery-dependency"));
  if (matches.length === 0) return "normal";
  if (matches.length !== 1 || matches[0] !== "--recovery-dependency") {
    throw new Error("Runtime recovery dependency requires one exact --recovery-dependency flag");
  }
  args.splice(args.indexOf(matches[0]), 1);
  return "recovery-dependency";
}

// Startup-only, explicit and never read from ambient environment. This binds a
// database snapshot, not a complete files/process/production recovery permit.
export function takeRecoveryDatabaseCheckpoint(args: string[], mode: RuntimeStartupMode): string | undefined {
  const name = "--recovery-database-checkpoint";
  const matches = args.filter(arg => arg.startsWith(name));
  if (matches.length === 0) return undefined;
  const at = args.indexOf(name), value = args[at + 1];
  if (mode !== "recovery-dependency" || matches.length !== 1 || at < 0
    || !value || !/^[a-fA-F0-9]{64}$/.test(value)) {
    throw new Error("Recovery database checkpoint requires passive mode and one exact SHA-256 argument");
  }
  args.splice(at, 2);
  return value.toUpperCase();
}

export function takeRecoveryStorageCheckpoint(args: string[], mode: RuntimeStartupMode, databaseCheckpoint?: string): string | undefined {
  const name = "--recovery-storage-checkpoint", matches = args.filter(arg => arg.startsWith(name));
  if (matches.length === 0 && databaseCheckpoint === undefined) return undefined;
  const at = args.indexOf(name), value = args[at + 1];
  if (mode !== "recovery-dependency" || databaseCheckpoint === undefined || matches.length !== 1
    || at < 0 || !value || !/^[A-Fa-f0-9]{64}$/.test(value)) {
    throw new Error("Prepared recovery requires paired database and storage checkpoints");
  }
  args.splice(at, 2);
  return value.toUpperCase();
}

export function prepareRuntimeStartup(mode: RuntimeStartupMode) {
  if (mode === "normal") {
    const reconciled = reconcileCodexIntegrationOnRuntimeStart();
    return { config: loadConfig(), reconciled };
  }
  if (mode !== "recovery-dependency") throw new Error("Unsupported runtime startup mode");
  // No setup, activation, migration or cache invalidation is permitted here.
  // inspectCodexIntegration verifies the actual config against its owned journal.
  const config = loadConfig();
  const route = inspectCodexIntegration();
  if (config.mode !== "browser-only" || config.browserHost !== "launcher"
    || !route.installed || !route.active || !route.catalogActive || route.errors.length !== 0
    || route.journal?.version !== 8 || route.journal.installed.remote_compaction_v2 !== true
    || route.routeUrl !== `http://${config.host}:${config.port}/v1`) {
    throw new Error("Recovery dependency requires an already prepared matching native Codex route; implicit migration is deferred");
  }
  return { config, reconciled: { changed: false, active: true } };
}

export function takeRecoveryOwnerPreparation(args: string[], mode: RuntimeStartupMode, storage?: string) {
  const names = ["--recovery-owner-operation", "--recovery-owner-directory"];
  if (!args.some(arg => names.some(n => arg.startsWith(n)))) return undefined;
  const values = names.map(name => {
    const at = args.indexOf(name);
    if (at < 0 || args.filter(a => a.startsWith(name)).length !== 1 || !args[at + 1]) {
      throw new Error("Owner preparation requires exact paired arguments");
    }
    return args[at + 1]!;
  });
  if (mode !== "recovery-dependency" || !storage || !/^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(values[0]!) || !isAbsolute(values[1]!)) {
    throw new Error("Owner preparation requires a checkpoint-bound passive startup");
  }
  for (const name of names) args.splice(args.indexOf(name), 2);
  return { operationIdentity: values[0]!, userData: values[1]! };
}

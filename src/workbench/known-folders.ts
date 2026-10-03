import { spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";

export type KnownFolderName = "Desktop";
export type KnownFolderResolver = (name: KnownFolderName) => string;
export type KnownFolderResolutionSource = "CACHE" | "INJECTED" | "REGISTRY" | "POWERSHELL";

export interface KnownFolderResolution {
  name: KnownFolderName;
  path: string;
  source: KnownFolderResolutionSource;
  resolvedAt: string;
  attemptedSources: string[];
}

export interface BoundedCommandResult {
  stdout: string;
  stderr: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** PID assigned by Node's successful spawn, independent of child stdout. */
  processId?: number | null;
  /** Local observation time paired with processId for diagnostics. */
  processStartedAt?: string | null;
}

export interface KnownFolderResolverOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  registryTimeoutMs?: number;
  powershellTimeoutMs?: number;
  runCommand?: (command: string, args: string[], timeoutMs: number) => Promise<BoundedCommandResult>;
  now?: () => string;
}

const USER_SHELL_FOLDERS = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders`;
const POWERSHELL_COMMAND = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
  + "[Environment]::GetFolderPath('Desktop')";
const DEFAULT_REGISTRY_TIMEOUT_MS = 3_000;
const DEFAULT_POWERSHELL_TIMEOUT_MS = 5_000;

export class KnownFolderResolutionError extends Error {
  readonly code = "KNOWN_FOLDER_RESOLUTION_FAILED";
  constructor(readonly folder: KnownFolderName, readonly attemptedSources: string[], readonly lastError: string) {
    super(`Unable to resolve Windows ${folder} Known Folder`);
    this.name = "KnownFolderResolutionError";
  }
}

export function expandWindowsEnvironmentVariables(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/%([^%]+)%/g, (match, name: string) => {
    const key = Object.keys(env).find(candidate => candidate.toLowerCase() === name.toLowerCase());
    return key && env[key] ? env[key]! : match;
  });
}

export function parseUserShellFolder(registryOutput: string, name: KnownFolderName,
  env: NodeJS.ProcessEnv = process.env): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const raw = new RegExp(`^\\s*${escaped}\\s+REG_(?:SZ|EXPAND_SZ)\\s+(.+?)\\s*$`, "im")
    .exec(registryOutput)?.[1]?.trim();
  return raw ? expandWindowsEnvironmentVariables(raw, env) : undefined;
}

function validAbsoluteWindowsPath(value: string): string | undefined {
  const trimmed = value.trim().replace(/[\\/]+$/, "");
  if (!trimmed || !win32.isAbsolute(trimmed) || /%[^%]+%/.test(trimmed)) return undefined;
  return win32.normalize(trimmed);
}

async function terminateWindowsTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // The candidate's no-termination policy also covers prewarm helpers. A
  // refused timeout must retain the original child until its close/drain,
  // never start a killer or report a fabricated exit (including bad policy).
  const policy = process.env.CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION?.trim();
  if (policy && policy !== "0") {
    throw new Error(policy === "1"
      ? "Process-tree termination is disabled by CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION"
      : "CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION must be 0 or 1");
  }
  if (process.platform !== "win32") {
    child.kill("SIGKILL");
    return;
  }
  await new Promise<void>(resolve => {
    const killer = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
      windowsHide: true, stdio: "ignore",
    });
    const done = () => resolve();
    killer.once("error", done);
    killer.once("exit", done);
  });
  if (child.exitCode === null && child.signalCode === null) child.kill();
}

export async function runBoundedWindowsCommand(command: string, args: string[], timeoutMs: number): Promise<BoundedCommandResult> {
  return await new Promise<BoundedCommandResult>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const processId = Number.isInteger(child.pid) && child.pid! > 0 ? child.pid! : null;
    const processStartedAt = processId === null ? null : new Date().toISOString();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    child.stdout.on("data", chunk => { stdoutChunks.push(Buffer.from(chunk)); });
    child.stderr.on("data", chunk => { stderrChunks.push(Buffer.from(chunk)); });
    const finish = (status: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const encoding = process.platform === "win32" && /(?:^|[\\/])reg(?:\.exe)?$/i.test(command) ? "gb18030" : "utf-8";
      resolve({
        stdout: new TextDecoder(encoding).decode(Buffer.concat(stdoutChunks)),
        stderr: new TextDecoder(encoding).decode(Buffer.concat(stderrChunks)),
        status, signal, timedOut, processId, processStartedAt,
      });
    };
    child.once("error", error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    // `exit` can precede the final stdout/stderr drain. Waiting for `close`
    // preserves diagnostics emitted immediately before a timeout while still
    // resolving only after every inherited pipe handle has been released.
    child.once("close", finish);
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateWindowsTree(child).catch(() => {
        // The child `close` event remains authoritative. A failed taskkill is
        // surfaced by the still-live process rather than by truncating output.
      });
    }, timeoutMs);
    timer.unref?.();
  });
}

export class WindowsKnownFolderResolver {
  private readonly cache = new Map<KnownFolderName, KnownFolderResolution>();
  private readonly inFlight = new Map<KnownFolderName, Promise<KnownFolderResolution>>();
  readonly options: Required<Pick<KnownFolderResolverOptions, "platform" | "env" | "registryTimeoutMs"
    | "powershellTimeoutMs" | "runCommand" | "now">>;

  constructor(options: KnownFolderResolverOptions = {}) {
    this.options = {
      platform: options.platform ?? process.platform,
      env: options.env ?? process.env,
      registryTimeoutMs: options.registryTimeoutMs ?? DEFAULT_REGISTRY_TIMEOUT_MS,
      powershellTimeoutMs: options.powershellTimeoutMs ?? DEFAULT_POWERSHELL_TIMEOUT_MS,
      runCommand: options.runCommand ?? runBoundedWindowsCommand,
      now: options.now ?? (() => new Date().toISOString()),
    };
  }

  cached(name: KnownFolderName): KnownFolderResolution | undefined {
    const value = this.cache.get(name);
    return value ? { ...value, source: "CACHE", attemptedSources: ["CACHE"] } : undefined;
  }

  clear(): void { this.cache.clear(); }

  resolve(name: KnownFolderName): Promise<KnownFolderResolution> {
    const cached = this.cached(name);
    if (cached) return Promise.resolve(cached);
    const pending = this.inFlight.get(name);
    if (pending) return pending;
    const resolution = this.resolveUncached(name).finally(() => this.inFlight.delete(name));
    this.inFlight.set(name, resolution);
    return resolution;
  }

  private remember(name: KnownFolderName, path: string, source: KnownFolderResolutionSource,
    attemptedSources: string[]): KnownFolderResolution {
    const resolved = { name, path, source, attemptedSources: [...attemptedSources], resolvedAt: this.options.now() };
    this.cache.set(name, resolved);
    return resolved;
  }

  private async resolveUncached(name: KnownFolderName): Promise<KnownFolderResolution> {
    const attempted: string[] = [];
    let lastError = "No resolver produced a valid absolute path";
    if (this.options.platform !== "win32") {
      throw new KnownFolderResolutionError(name, attempted, `unsupported platform ${this.options.platform}`);
    }

    attempted.push("INJECTED");
    const injected = validAbsoluteWindowsPath(this.options.env[`CODEX_WEB_GPT_KNOWN_FOLDER_${name.toUpperCase()}`] ?? "");
    if (injected) return this.remember(name, injected, "INJECTED", attempted);

    attempted.push("REGISTRY");
    try {
      const result = await this.options.runCommand("reg.exe", ["query", USER_SHELL_FOLDERS, "/v", name],
        this.options.registryTimeoutMs);
      const path = result.status === 0 && !result.timedOut
        ? validAbsoluteWindowsPath(parseUserShellFolder(result.stdout, name, this.options.env) ?? "") : undefined;
      if (path) return this.remember(name, path, "REGISTRY", attempted);
      lastError = result.timedOut ? "registry query timed out"
        : `registry query failed (status=${result.status}, signal=${result.signal ?? "none"}, stderr=${result.stderr.trim() || "empty"})`;
    } catch (error) {
      lastError = `registry query failed: ${error instanceof Error ? error.message : String(error)}`;
    }

    attempted.push("POWERSHELL");
    try {
      const result = await this.options.runCommand("powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_COMMAND], this.options.powershellTimeoutMs);
      const path = result.status === 0 && !result.timedOut ? validAbsoluteWindowsPath(result.stdout) : undefined;
      if (path) return this.remember(name, path, "POWERSHELL", attempted);
      lastError = result.timedOut ? "PowerShell fallback timed out"
        : `PowerShell fallback failed (status=${result.status}, signal=${result.signal ?? "none"}, stderr=${result.stderr.trim() || "empty"})`;
    } catch (error) {
      lastError = `PowerShell fallback failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    throw new KnownFolderResolutionError(name, attempted, lastError);
  }
}

export const defaultWindowsKnownFolderResolver = new WindowsKnownFolderResolver();

export async function resolveWindowsKnownFolderAsync(name: KnownFolderName): Promise<KnownFolderResolution> {
  return await defaultWindowsKnownFolderResolver.resolve(name);
}

/** Synchronous consumers may only use an already resolved or explicitly injected value. */
export const resolveWindowsKnownFolder: KnownFolderResolver = name => {
  const cached = defaultWindowsKnownFolderResolver.cached(name);
  if (cached) return cached.path;
  const injected = validAbsoluteWindowsPath(process.env[`CODEX_WEB_GPT_KNOWN_FOLDER_${name.toUpperCase()}`] ?? "");
  if (injected) return injected;
  throw new KnownFolderResolutionError(name, ["CACHE", "INJECTED"],
    "Known Folder was not pre-resolved; use resolveWindowsKnownFolderAsync before synchronous contract creation");
};

export const KNOWN_FOLDER_POWERSHELL_COMMAND = POWERSHELL_COMMAND;

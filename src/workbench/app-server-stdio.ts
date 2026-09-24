import {
  AppServerShadowHandshake,
  type AppServerSchemaFileGateInput,
} from "./app-server-shadow";

const MAX_STDERR_CHARS = 64 * 1024;
const DEFAULT_STOP_TIMEOUT_MS = 500;

export interface AppServerStdioTransportOptions {
  executable: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stopTimeoutMs?: number;
}

export interface OpenPinnedAppServerReadOnlyShadowOptions extends AppServerSchemaFileGateInput,
  AppServerStdioTransportOptions {
  responseTimeoutMs: number;
}

interface MessageWaiter {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class AppServerStdioTransport {
  private child: ReturnType<typeof Bun.spawn> | null = null;
  private readonly queuedMessages: unknown[] = [];
  private readonly waiters: MessageWaiter[] = [];
  private terminalError: Error | null = null;
  private exited = false;
  private stopping = false;
  private stderr = "";
  private readCompletion: Promise<void> | null = null;

  constructor(private readonly options: AppServerStdioTransportOptions) {
    if (!options.executable.trim()) throw new Error("App Server executable is required");
    if (!options.cwd.trim()) throw new Error("App Server cwd is required");
  }

  get running(): boolean {
    return this.child !== null && !this.exited;
  }

  get boundedStderr(): string {
    return this.stderr;
  }

  start(): void {
    if (this.child) throw new Error("App Server stdio transport already started");
    const child = Bun.spawn([this.options.executable, ...this.options.args], {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    this.child = child;
    this.readCompletion = Promise.all([
      this.readStdout(child.stdout), this.readStderr(child.stderr),
    ]).then(() => {});
    void child.exited.then(code => {
      this.exited = true;
      if (!this.stopping) this.fail(new Error(`App Server stdio process exited unexpectedly with code ${code}`));
    });
  }

  async send(message: unknown): Promise<void> {
    const child = this.child;
    if (!child || this.exited) throw new Error("App Server stdio transport is not running");
    const stdin = child.stdin;
    if (!stdin || typeof stdin === "number") throw new Error("App Server stdio input pipe is unavailable");
    stdin.write(`${JSON.stringify(message)}\n`);
    await stdin.flush();
  }

  receive(timeoutMs: number): Promise<unknown> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(new Error("App Server receive timeout must be a positive integer"));
    }
    const queued = this.queuedMessages.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (!this.running) return Promise.reject(new Error("App Server stdio transport is not running"));
    return new Promise((resolve, reject) => {
      const waiter: MessageWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error(`App Server receive timed out after ${timeoutMs}ms`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  /** Metadata-only shutdown: EOF and observed exit/drain, never forced termination.
   * On failure keep the original child attached; a timeout is not an exit proof. */
  async closeInputAndWaitForExit(timeoutMs = 2_000): Promise<void> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid App Server close deadline");
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stdin = child.stdin;
      if (!stdin || typeof stdin === "number") throw new Error("App Server input pipe is unavailable for normal close");
      const completion = Promise.all([Promise.resolve(stdin.end()), child.exited, this.readCompletion]);
      const [, exitCode] = await Promise.race([
        completion,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("App Server normal close is unconfirmed")), timeoutMs);
        }),
      ]);
      if (exitCode !== 0) throw new Error("App Server metadata process did not exit successfully");
      if (this.terminalError) throw this.terminalError;
      this.exited = true;
      this.child = null;
      this.fail(new Error("App Server metadata transport closed"));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    const stdin = child.stdin;
    if (stdin && typeof stdin !== "number") {
      try { stdin.end(); } catch {}
    }
    const timeoutMs = this.options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    const exited = await Promise.race([
      child.exited.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), timeoutMs)),
    ]);
    if (!exited) {
      try { child.kill(); } catch {}
      await child.exited.catch(() => -1);
    }
    this.exited = true;
    this.child = null;
    this.fail(new Error("App Server stdio transport stopped"));
  }

  private async readStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
    try {
      await this.readLines(stream, line => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return this.fail(new Error("App Server stdout contained invalid JSONL"));
        }
        const waiter = this.waiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        } else {
          this.queuedMessages.push(message);
        }
      });
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async readStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    try {
      await this.readLines(stream, line => {
        if (this.stderr.length >= MAX_STDERR_CHARS) return;
        this.stderr += `${line}\n`;
        if (this.stderr.length > MAX_STDERR_CHARS) this.stderr = this.stderr.slice(-MAX_STDERR_CHARS);
      });
    } catch {}
  }

  private async readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        for (;;) {
          const newline = buffered.indexOf("\n");
          if (newline < 0) break;
          const line = buffered.slice(0, newline).trim();
          buffered = buffered.slice(newline + 1);
          if (line) onLine(line);
        }
      }
      buffered += decoder.decode();
      if (buffered.trim()) onLine(buffered.trim());
    } finally {
      reader.releaseLock();
    }
  }

  private fail(error: Error): void {
    if (!this.terminalError) this.terminalError = error;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(this.terminalError);
    }
  }
}

export async function openPinnedAppServerReadOnlyShadow(
  options: OpenPinnedAppServerReadOnlyShadowOptions,
): Promise<{ handshake: AppServerShadowHandshake; transport: AppServerStdioTransport }> {
  const handshake = await AppServerShadowHandshake.fromPinnedSchemaFiles(options);
  const transport = new AppServerStdioTransport(options);
  transport.start();
  try {
    await transport.send(handshake.initialize(1));
    const response = await transport.receive(options.responseTimeoutMs);
    await transport.send(handshake.acceptInitializeResponse(response));
    return Object.freeze({ handshake, transport });
  } catch (error) {
    await transport.stop();
    throw error;
  }
}

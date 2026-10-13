import { createInterface } from "node:readline";
import { stdin, stderr, stdout } from "node:process";
import type { CodexProviderConfig } from "../../types";
import { ChatGptBrowserWorker, closeChatGptBrowserWorkers, type BrowserTurn } from "./browser-worker";
import { ChatGptWebAdapterError } from "./adapter-error";
import type { ChatGptWebCapabilities } from "./model";
import { createProcessLineWriter } from "./process-line-writer";
import type { CompiledChatGptWebPrompt } from "./prompt";

interface RunMessage {
  type: "run";
  id: string;
  config: {
    appName: string;
    browserHostDescriptorPath: string;
    turnTimeoutMs?: number;
    autoApproveToolCalls: boolean;
  };
  turn: {
    traceId: string;
    modelId: string;
    reasoning?: string;
    capabilities: ChatGptWebCapabilities;
    responseTextMode?: BrowserTurn["responseTextMode"];
    forceTransportTier?: BrowserTurn["forceTransportTier"];
    prepared: CompiledChatGptWebPrompt;
  };
}

interface VerifyMessage {
  type: "verify";
  id: string;
  config: {
    appName: string;
    browserHostDescriptorPath: string;
  };
}

interface ManualAuthReadinessMessage {
  type: "manual-auth-readiness";
  id: string;
  config: {
    appName: string;
    browserHostDescriptorPath: string;
  };
}

type InputMessage = RunMessage | VerifyMessage | ManualAuthReadinessMessage | { type: "abort"; id: string } | { type: "shutdown" };

let outputFailure: Error | undefined;
const handleOutputFailure = (error: Error): void => {
  if (outputFailure) return;
  outputFailure = error;
  void requestShutdown();
};
const protocolOutput = createProcessLineWriter(stdout, handleOutputFailure);
const diagnosticOutput = createProcessLineWriter(stderr, handleOutputFailure);

const writeProtocol = (message: unknown): void => {
  protocolOutput.write(JSON.stringify(message));
};

const diagnostic = (...values: unknown[]): void => {
  diagnosticOutput.write(values.map(value => typeof value === "string" ? value : JSON.stringify(value)).join(" "));
};
console.info = diagnostic;
console.warn = diagnostic;
console.error = diagnostic;

const abortControllers = new Map<string, AbortController>();
let shuttingDown = false;
let shutdownPromise: Promise<void> | undefined;

function requestShutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  let completeShutdown!: () => void;
  shutdownPromise = new Promise<void>(resolveShutdown => {
    completeShutdown = resolveShutdown;
  });
  shuttingDown = true;
  for (const controller of abortControllers.values()) controller.abort();
  input.close();
  const finishShutdown = async (exitCode: number): Promise<void> => {
    // This is a cooperative write-callback barrier, not a parent acknowledgement
    // or a hard watchdog. An unconfirmed drain must never request a zero exit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([protocolOutput.close(), diagnosticOutput.close()]),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Browser helper output drain is unconfirmed")), 2_000);
        }),
      ]);
    } catch (error) {
      outputFailure ??= error instanceof Error ? error : new Error(String(error));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    completeShutdown();
    process.exit(outputFailure ? 1 : exitCode);
  };
  void closeChatGptBrowserWorkers().then(
    () => finishShutdown(0),
    error => {
      diagnostic(`Browser helper shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      return finishShutdown(1);
    },
  );
  return shutdownPromise;
}

async function run(message: RunMessage): Promise<void> {
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(message.id) || message.id !== message.turn.traceId) {
    throw new Error("Browser helper turn identity is invalid");
  }
  if (abortControllers.has(message.id)) throw new Error(`Browser helper turn already exists: ${message.id}`);
  if (!message.turn.prepared || typeof message.turn.prepared.text !== "string" || !Array.isArray(message.turn.prepared.images)) {
    throw new Error("Browser helper prompt is invalid");
  }
  if (
    message.turn.responseTextMode !== undefined
    && message.turn.responseTextMode !== "markdown"
    && message.turn.responseTextMode !== "visible-text"
    && message.turn.responseTextMode !== "protocol-text"
  ) {
    throw new Error("Browser helper response text mode is invalid");
  }
  if (
    message.turn.forceTransportTier !== undefined
    && !["direct", "attachment", "zip"].includes(message.turn.forceTransportTier)
  ) {
    throw new Error("Browser helper transport tier is invalid");
  }
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: "https://chatgpt.com",
    chatgptWeb: {
      appName: message.config.appName,
      browserHost: "launcher",
      browserHostDescriptorPath: message.config.browserHostDescriptorPath,
      turnTimeoutMs: message.config.turnTimeoutMs,
      autoApproveToolCalls: message.config.autoApproveToolCalls,
    },
  };
  const abortController = new AbortController();
  abortControllers.set(message.id, abortController);
  const turn: BrowserTurn = {
    traceId: message.turn.traceId,
    modelId: message.turn.modelId,
    reasoning: message.turn.reasoning,
    capabilities: message.turn.capabilities,
    responseTextMode: message.turn.responseTextMode,
    forceTransportTier: message.turn.forceTransportTier,
    prepare: async () => ({ ...message.turn.prepared, release: () => {} }),
    abortSignal: abortController.signal,
    onHeartbeat: () => writeProtocol({ type: "event", id: message.id, event: "heartbeat" }),
    onProgress: snapshot => writeProtocol({ type: "event", id: message.id, event: "progress", snapshot }),
    onSupervisorTransition: transition => writeProtocol({ type: "event", id: message.id, event: "supervisor", transition }),
    onStateChange: state => writeProtocol({ type: "event", id: message.id, event: "state", state }),
    onReasoningSummary: (text, continuation) => writeProtocol({
      type: "event",
      id: message.id,
      event: "reasoning",
      text,
      ...(continuation ? { continuation: true } : {}),
    }),
    onCommentary: (text, continuation) => writeProtocol({ type: "event", id: message.id, event: "commentary", text, ...(continuation ? { continuation: true } : {}) }),
    onTextDelta: text => writeProtocol({ type: "event", id: message.id, event: "text", text }),
  };
  try {
    const text = await ChatGptBrowserWorker.forProvider(provider).run(turn);
    writeProtocol({ type: "result", id: message.id, text });
  } catch (error) {
    writeProtocol({
      type: "error",
      id: message.id,
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof ChatGptWebAdapterError ? {
        status: error.status,
        errorType: error.errorType,
        code: error.code,
        retryable: error.retryable,
        ...(error.metadata !== undefined ? { metadata: error.metadata } : {}),
        ...(error.code === "chatgpt_launcher_turn_end_unconfirmed" && error.responseText !== undefined
          ? { responseText: error.responseText } : {}),
      } : {}),
    });
  } finally {
    abortControllers.delete(message.id);
  }
}

async function verify(message: VerifyMessage): Promise<void> {
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(message.id)) {
    throw new Error("Browser helper verification identity is invalid");
  }
  const appName = message.config.appName?.trim();
  const browserHostDescriptorPath = message.config.browserHostDescriptorPath?.trim();
  if (!appName || appName.length > 80 || !browserHostDescriptorPath) {
    throw new Error("Browser helper verification config is invalid");
  }
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: "https://chatgpt.com",
    chatgptWeb: {
      appName,
      browserHost: "launcher",
      browserHostDescriptorPath,
    },
  };
  try {
    const selected = await ChatGptBrowserWorker.forProvider(provider).verifyConnector();
    writeProtocol({ type: "result", id: message.id, text: selected });
  } catch (error) {
    writeProtocol({
      type: "error",
      id: message.id,
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function verifyManualAuthReadiness(message: ManualAuthReadinessMessage): Promise<void> {
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(message.id)) {
    throw new Error("Browser helper manual-auth readiness identity is invalid");
  }
  if (abortControllers.has(message.id)) throw new Error("Browser helper manual-auth readiness already exists");
  const appName = message.config.appName?.trim();
  const browserHostDescriptorPath = message.config.browserHostDescriptorPath?.trim();
  if (!appName || appName.length > 80 || !browserHostDescriptorPath) {
    throw new Error("Browser helper manual-auth readiness config is invalid");
  }
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: "https://chatgpt.com",
    chatgptWeb: {
      appName,
      browserHost: "launcher",
      browserHostDescriptorPath,
    },
  };
  // Use the existing shutdown cancellation registry; do not release it before readiness settles.
  const abortController = new AbortController();
  abortControllers.set(message.id, abortController);
  try {
    const readiness = await ChatGptBrowserWorker.forProvider(provider).verifyManualAuthReadiness(abortController.signal);
    writeProtocol({ type: "result", id: message.id, readiness });
  } catch (error) {
    writeProtocol({
      type: "error",
      id: message.id,
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (abortControllers.get(message.id) === abortController) abortControllers.delete(message.id);
  }
}

const input = createInterface({ input: stdin, crlfDelay: Infinity });
input.on("line", line => {
  if (shuttingDown) return;
  let message: InputMessage;
  try { message = JSON.parse(line) as InputMessage; }
  catch {
    writeProtocol({ type: "error", id: "protocol", message: "Browser helper received invalid JSON" });
    return;
  }
  if (message.type === "abort") abortControllers.get(message.id)?.abort();
  else if (message.type === "shutdown") {
    void requestShutdown();
  } else if (message.type === "verify") {
    void verify(message).catch(error => writeProtocol({
      type: "error",
      id: message.id,
      message: error instanceof Error ? error.message : String(error),
    }));
  } else if (message.type === "manual-auth-readiness") {
    void verifyManualAuthReadiness(message).catch(error => writeProtocol({
      type: "error",
      id: message.id,
      message: error instanceof Error ? error.message : String(error),
    }));
  } else {
    void run(message).catch(error => writeProtocol({
      type: "error",
      id: message.id,
      message: error instanceof Error ? error.message : String(error),
    }));
  }
});
input.on("close", () => {
  void requestShutdown();
});
process.once("SIGINT", () => {
  void requestShutdown();
});
process.once("SIGTERM", () => {
  void requestShutdown();
});

writeProtocol({ type: "ready" });

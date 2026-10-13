import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MissionRepository } from "./mission/repository";
import type {
  AppServerApprovalBridge,
  AppServerApprovalRequest,
  ApprovalLineage,
  ApprovalResponseEnvelope,
} from "./mission/approval";
import type { PostToolRecoveryCoordinator } from "./mission/post-tool-recovery";
import { AppServerStdioTransport } from "./app-server-stdio";
import {
  artifactAwarePrompt,
  withWindowsFileEncodingContext,
  isolatedCodexChildEnvironment,
  resolveCodexExecutable,
  PINNED_CODEX_SHA256,
  SUPPORTED_CODEX_VERSION,
} from "./codex-runner";
import {
  codexModelIdForChatGptWebRoute,
  isChatGptWebCodexModelAlias,
  isChatGptWebModelSlug,
} from "../chatgpt-web-models";
import type { CodexJsonEvent, CodexRunResult, CodexRunner, RunTurnOptions } from "./types";
import type { WorkbenchBrowserProvider } from "./browser-provider";
import { DESKTOP_APPLICATION_TOOL, desktopApplicationPolicy, desktopApplicationTarget,
  desktopApplicationTool, openDesktopApplication, type DesktopApplicationPolicy,
  type DesktopApplicationResult } from "./desktop-application";

const RECEIVE_TIMEOUT_MS = 20 * 60_000;

/** Project the active host restriction to the model, without changing tool authority. */
export function withProcessLifecycleContext(prompt: string, env: NodeJS.ProcessEnv): string {
  if (env.CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION !== "1") return prompt;
  return `<workbench_process_lifecycle_context>
This execution environment prohibits forced process termination, including temporary processes started for your own validation. Do not forcefully terminate processes with Stop-Process, taskkill, kill -9, process.kill, or equivalent termination APIs.
Before starting background work, establish a bounded cooperative shutdown path supported by that program or an in-process test whose resources can be closed normally. Observe the original execution through shutdown and result collection. If no permitted shutdown path exists, do not launch it; explain the specific limitation and retain any partial output without claiming verified completion.
Arrange result collection and cooperative cleanup before starting a child, including error/finally paths. A readiness, log-reading, or request failure must not abandon the original child or lose its exit result. Keep the initial error and partial output even if a later run succeeds. PID disappearance, an idle port, or a self-reported timeout is not the original exit receipt; do not replace an unknown exit code with zero.
On Windows, redirected log files may be locked while the child runs. Use a permitted concurrently readable output channel, avoid output-pipe deadlocks, and bound reads and waits. Repeatedly opening a possibly locked log must not be the only way to observe the child's lifecycle. These are output-collection constraints, not permission to acquire unrelated process handles or use new termination capabilities.
This context grants no permission, changes no approval or sandbox policy, and does not override stricter user constraints. Do not bypass, approve, or suppress runtime approval requests. Do not retry an execution or side effect whose outcome is unknown. Preserve the request below and its exact-command, execution-count and output constraints; report conflicts rather than silently changing them.
</workbench_process_lifecycle_context>

${prompt}`;
}

export class AppServerCatalogAuthenticationError extends Error {
  constructor() {
    super("请在候选专用 Codex CLI 中完成官方登录；浏览器登录不等于 CLI 登录。未发送模型请求，请勿重发原任务。");
    this.name = "AppServerCatalogAuthenticationError";
  }
}

type RpcId = string | number;
type JsonRecord = Record<string, unknown>;

interface ActiveAppServerSession {
  readonly executionId: string;
  readonly options: RunTurnOptions;
  readonly transport: AppServerStdioTransport;
  readonly approvalRequests: Map<string, { id: RpcId; written: boolean; itemId: string | null;
    desktopRequest?: AppServerApprovalRequest }>;
  readonly desktopResults: Map<string, { contentItems: Array<{ type: "inputText"; text: string }>; success: boolean }>;
  readonly signal: AbortSignal;
  expiredCommand?: { itemId: string; declined: boolean };
  readonly readOnlyCommandRequests: Map<string, {
    id: RpcId;
    requestHash: string;
    missionId: string;
    operationId: string;
    itemId: string;
    command: string;
    threadId: string;
    written: boolean;
    deliveryUnknown: boolean;
    resolved: boolean;
  }>;
  threadId: string | null;
  turnId: string | null;
  browserStop?: Promise<void>;
}

export interface ProcessAppServerCodexRunnerOptions {
  executable?: string;
  codexHome: string;
  repository: MissionRepository;
  postToolRecovery: PostToolRecoveryCoordinator;
  env?: NodeJS.ProcessEnv;
  expectedExecutableSha256?: string | null;
  /** Deadline for initialize/thread/start/turn/start request-response setup. */
  setupReceiveTimeoutMs?: number;
  /** Inactivity deadline after the App Server turn has been accepted. */
  receiveTimeoutMs?: number;
  /** Test-only executable prefix (for example a Bun script path). Production leaves this empty. */
  executableArgsPrefix?: readonly string[];
  browserProvider?: WorkbenchBrowserProvider;
  /** Bounded observation of the original browser cleanup, never a force-stop. */
  browserStopTimeoutMs?: number;
  /** Isolated test port; production always uses the exact executable capability. */
  desktopApplicationOpener?: typeof openDesktopApplication;
}

/**
 * Single-authority Codex App Server runtime. It translates authoritative v2
 * notifications into the existing Workbench event vocabulary while retaining
 * the live stdio session for reverse-RPC Approval responses.
 */
export class ProcessAppServerCodexRunner implements CodexRunner {
  readonly executable: string;
  readonly codexHome: string;
  readonly repository: MissionRepository;
  readonly postToolRecovery: PostToolRecoveryCoordinator;
  readonly env: NodeJS.ProcessEnv;
  readonly expectedExecutableSha256: string | null;
  readonly setupReceiveTimeoutMs: number;
  readonly receiveTimeoutMs: number;
  readonly executableArgsPrefix: readonly string[];
  readonly browserProvider?: WorkbenchBrowserProvider;
  readonly browserStopTimeoutMs: number;
  cliVersion: string | null = null;
  cliExecutableSha256: string | null = null;
  private versionPromise: Promise<string> | null = null;
  private approvalBridge: AppServerApprovalBridge | null = null;
  private active: ActiveAppServerSession | null = null;
  private preparingTurn = false;
  private catalogPreparation: Promise<void> | null = null;
  private catalogPending = false;
  // Retained on unconfirmed close; no new transport or semantic turn may replace it.
  private catalogTransport: AppServerStdioTransport | null = null;
  private executionOperation: Promise<CodexRunResult> | null = null;
  private executionCloseError: Error | null = null;
  private readonly desktopPolicy: DesktopApplicationPolicy | null;
  private readonly desktopOpener: typeof openDesktopApplication;

  constructor(options: ProcessAppServerCodexRunnerOptions) {
    this.env = options.env ?? process.env;
    this.desktopPolicy = desktopApplicationPolicy(this.env);
    this.desktopOpener = options.desktopApplicationOpener ?? openDesktopApplication;
    this.executable = options.executable ?? resolveCodexExecutable(this.env);
    this.codexHome = options.codexHome;
    this.repository = options.repository;
    this.postToolRecovery = options.postToolRecovery;
    this.expectedExecutableSha256 = options.expectedExecutableSha256 === undefined
      ? PINNED_CODEX_SHA256 : options.expectedExecutableSha256;
    this.receiveTimeoutMs = options.receiveTimeoutMs ?? RECEIVE_TIMEOUT_MS;
    this.setupReceiveTimeoutMs = options.setupReceiveTimeoutMs ?? this.receiveTimeoutMs;
    this.executableArgsPrefix = Object.freeze([...(options.executableArgsPrefix ?? [])]);
    this.browserProvider = options.browserProvider;
    this.browserStopTimeoutMs = options.browserStopTimeoutMs ?? 30_000;
    if (!Number.isFinite(this.browserStopTimeoutMs) || this.browserStopTimeoutMs <= 0) {
      throw new Error("Browser Stop observation deadline must be positive");
    }
  }

  installApprovalBridge(bridge: AppServerApprovalBridge): void {
    if (this.approvalBridge && this.approvalBridge !== bridge) {
      throw new Error("App Server Approval bridge is already installed");
    }
    this.approvalBridge = bridge;
  }

  async verifyVersion(): Promise<string> {
    if (this.versionPromise) return this.versionPromise;
    this.versionPromise = (async () => {
      if (this.expectedExecutableSha256) {
        const digest = createHash("sha256").update(Buffer.from(await Bun.file(this.executable).arrayBuffer()))
          .digest("hex").toUpperCase();
        if (digest !== this.expectedExecutableSha256) {
          throw new Error(`Workbench requires pinned Codex executable ${this.expectedExecutableSha256}; found ${digest}`);
        }
        this.cliExecutableSha256 = digest;
      }
      const child = Bun.spawn([this.executable, ...this.executableArgsPrefix, "--version"], {
        cwd: this.codexHome,
        env: { ...isolatedCodexChildEnvironment(this.env), CODEX_HOME: this.codexHome },
        stdout: "pipe", stderr: "pipe", windowsHide: true,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr.trim() || "Codex CLI version check failed");
      const match = /codex-cli\s+(\d+\.\d+\.\d+)/i.exec(stdout.trim());
      if (!match || match[1] !== SUPPORTED_CODEX_VERSION) {
        throw new Error(`Workbench requires Codex CLI ${SUPPORTED_CODEX_VERSION}; found ${match?.[1] ?? "unknown"}`);
      }
      this.cliVersion = match[1];
      return match[1];
    })();
    return this.versionPromise;
  }

  /** One metadata-only initialization on this execution authority, never a model turn.
   * Provider health remains the admission authority; model/list is not readiness proof. */
  prepareModelCatalog(): Promise<void> {
    if (this.catalogPreparation) return this.catalogPreparation;
    if (this.active || this.preparingTurn) return Promise.reject(new Error("App Server execution authority is busy"));
    this.catalogPending = true; // Claim before the first await, including version verification.
    this.catalogPreparation = this.initializeModelCatalog();
    return this.catalogPreparation;
  }

  assertCatalogInitializationSettled(): void {
    if (this.catalogPending) throw new Error("App Server model catalog initialization is still active or unconfirmed");
  }

  /** Observe the existing metadata operation only; never start or replay one to stop. */
  async waitForCatalogInitializationSettlement(): Promise<void> {
    try { await this.catalogPreparation; }
    catch (error) {
      // A deadline rejects admission permanently, but the original EOF/exit/drain
      // can still finish later. Observe that same retained close for shutdown;
      // do not clear catalogPending, replace preparation, or replay any request.
      if (this.catalogPending) {
        if (!this.catalogTransport) throw error;
        try { await this.catalogTransport.closeInputAndWaitForExit(); }
        catch { throw error; }
        return;
      }
    }
    this.assertCatalogInitializationSettled();
  }

  private async initializeModelCatalog(): Promise<void> {
    let providerArguments: readonly string[];
    try {
      await this.verifyVersion();
      providerArguments = this.browserProvider?.appServerArguments(this.codexHome) ?? [];
    } catch (error) {
      this.catalogPending = false; // No metadata transport was created.
      throw error;
    }
    const transport = new AppServerStdioTransport({
      executable: this.executable,
      args: [...this.executableArgsPrefix, ...providerArguments, "app-server"],
      cwd: this.codexHome,
      env: {
        ...isolatedCodexChildEnvironment(this.env),
        CODEX_HOME: this.codexHome,
        CODEX_CHATGPT_WEB_CODEX_JOURNAL: join(this.codexHome, "integration-journal.json"),
      },
    });
    this.catalogTransport = transport;
    let failure: unknown;
    const deadline = Date.now() + Math.min(this.setupReceiveTimeoutMs, 30_000);
    const response = async (id: number): Promise<JsonRecord> => {
      for (let count = 0; count < 128; count++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("App Server model catalog initialization timed out");
        const message = asRecord(await transport.receive(remaining));
        if (!message) throw new Error("Invalid App Server metadata response");
        // Never answer reverse RPCs or delegate to the semantic/tool handler here.
        if (typeof message.method === "string") {
          if (message.id !== undefined) throw new Error("Unexpected App Server request during metadata initialization");
          continue;
        }
        if (message.id !== id || message.error) {
          throw new Error("App Server model catalog request failed", { cause: message });
        }
        const result = asRecord(message.result);
        if (!result) throw new Error("App Server model catalog response omitted its result");
        return result;
      }
      throw new Error("Too many App Server metadata notifications");
    };
    try {
      transport.start();
      await transport.send({ id: 1, method: "initialize", params: {
        clientInfo: { name: "zhiluopan-workbench", title: "智罗盘AI", version: "2.0.3" },
        capabilities: null,
      } });
      const initialized = await response(1);
      if (typeof initialized.userAgent !== "string"
        || !new RegExp(`(?:^|/)${SUPPORTED_CODEX_VERSION.replaceAll(".", "\\.")}(?:$|\\s)`).test(initialized.userAgent)) {
        throw new Error("App Server metadata initialization did not prove the pinned Codex version");
      }
      await transport.send({ method: "initialized", params: {} });
      // Browser authentication does not authenticate this isolated CLI home.
      // Pinned 0.146.1 can return its bundled model list without any HTTP request
      // when the selected OpenAI provider has no account. Do not mistake that
      // local fallback for an in-flight catalog refresh or import host credentials.
      await transport.send({ id: 2, method: "account/read", params: { refreshToken: false } });
      const account = await response(2);
      if (typeof account.requiresOpenaiAuth !== "boolean"
        || !(account.account === null || asRecord(account.account))) {
        throw new Error("App Server account response omitted its authentication state");
      }
      if (account.requiresOpenaiAuth && account.account === null) {
        throw new AppServerCatalogAuthenticationError();
      }
      // These are the pinned 0.146.1 parameters. Do not invent refreshCache support.
      await transport.send({ id: 3, method: "model/list", params: { limit: 100, includeHidden: true } });
      const models = await response(3);
      if (!Array.isArray(models.data) || models.data.length === 0) throw new Error("App Server returned an empty model catalog");
    } catch (error) {
      failure = error;
    }
    try {
      // Pinned Windows CLI 0.146.1 + Bun 1.3.14 can deliver both native output
      // EOFs about 21 seconds after an early account/read refusal, despite exit 0.
      // Give this metadata-only close a bounded 30-second drain window; keep the
      // actual EOF/exit/error checks, retained failure and no-replay rules intact.
      await transport.closeInputAndWaitForExit(30_000);
      this.catalogTransport = null;
      this.catalogPending = false;
    } catch (closeError) {
      // Retain both failures and the original transport, even after a late exit.
      throw new AggregateError(failure ? [failure, closeError] : [closeError],
        "App Server model catalog shutdown is unconfirmed; automatic replay is disabled");
    }
    if (failure) throw failure;
  }

  async sendApprovalResponse(message: ApprovalResponseEnvelope): Promise<void> {
    const active = this.active;
    if (!active || !active.transport.running) {
      throw new Error("No live App Server Approval session is available");
    }
    const key = rpcIdKey(message.id);
    const pending = active.approvalRequests.get(key);
    if (!pending || pending.id !== message.id || pending.written) {
      throw new Error("Approval response does not match one pending request on the live App Server session");
    }
    pending.written = true;
    try {
      if (pending.desktopRequest) {
        const request = pending.desktopRequest;
        const lineage = this.resolveApprovalLineage(request);
        const mission = lineage && this.repository.getMission(lineage.missionId);
        const operation = lineage && this.repository.getOperation(lineage.operationId);
        if (!lineage || !mission || !operation || !pending.itemId) throw Error("Desktop launch lineage lost");
        let result: DesktopApplicationResult;
        if ("decision" in message.result && message.result.decision === "accept") {
          if (operation.status !== "DISPATCHING") throw Error("Desktop launch requires a durable exact Approval");
          const control = this.repository.getMissionControl(mission.id);
          if (control?.paused || control?.pauseRequested || active.signal.aborted) throw Error("Desktop launch cancelled before dispatch");
          const target = desktopApplicationTarget(this.desktopPolicy, mission.goal, request.params.arguments);
          try { result = await this.desktopOpener(this.desktopPolicy!, target, active.signal); }
          catch { result = { success: false, launched: null, windowConfirmed: false, path: target.path, reason: "desktop_preflight_or_launch_failed_outcome_unconfirmed_do_not_replay" }; }
          // The operation records what the host actually observed before the result crosses stdio.
          // Unknown response delivery can never authorize another launch.
          this.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken,
            { output: { status: result.success ? "completed" : "failed", ...result },
              observedEffect: { ...asRecord(operation.observedEffect), desktopLaunchResult: result } });
        } else {
          result = { success: false, launched: false, windowConfirmed: false,
            path: String(asRecord(request.params.arguments)?.path ?? ""), reason: "desktop_launch_not_approved" };
        }
        const response = { contentItems: [{ type: "inputText" as const, text: JSON.stringify(result) }], success: result.success };
        active.desktopResults.set(pending.itemId, response);
        await active.transport.send({ id: message.id, result: response });
        return;
      }
      await active.transport.send(message);
    } catch (error) {
      throw error;
    }
  }

  runTurn(
    options: RunTurnOptions,
    onEvent: (event: CodexJsonEvent) => void | Promise<void>,
    signal: AbortSignal,
  ): Promise<CodexRunResult> {
    if (this.executionOperation || this.active || this.preparingTurn || this.catalogPending) {
      return Promise.reject(new Error("App Server execution authority has an active or unconfirmed operation"));
    }
    const operation = this.runTurnOperation(options, onEvent, signal);
    this.executionOperation = operation;
    const settled = () => {
      if (!this.active && this.executionOperation === operation) this.executionOperation = null;
    };
    void operation.then(settled, settled);
    return operation;
  }

  /** Observe the existing semantic execution through cleanup; never dispatch another. */
  async waitForExecutionSettlement(): Promise<void> {
    await this.executionOperation;
    if (this.executionCloseError) {
      // As with catalog settlement, observe only the original EOF/exit/drain.
      // Late cleanup permits shutdown, not turn success or another dispatch.
      // Retain the failed result, active authority and original close error.
      if (!this.active) throw this.executionCloseError;
      try {
        await this.active.transport.closeInputAndWaitForExit();
        if (this.active.browserStop) await this.awaitBrowserStop(this.active.browserStop);
      } catch { throw this.executionCloseError; }
      return;
    }
    if (this.active || this.preparingTurn) throw new Error("App Server execution shutdown is unconfirmed");
  }

  private async awaitBrowserStop(stop: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([stop, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Browser Stop cleanup timed out; original execution retained")),
          this.browserStopTimeoutMs);
      })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  private async runTurnOperation(
    options: RunTurnOptions,
    onEvent: (event: CodexJsonEvent) => void | Promise<void>,
    signal: AbortSignal,
  ): Promise<CodexRunResult> {
    if (this.active || this.preparingTurn || this.catalogPending) {
      throw new Error("App Server execution authority has an active turn or catalog initialization");
    }
    if (!options.missionId || !options.stepId || !options.attemptId) {
      throw new Error("App Server execution requires durable Mission, Step, and Attempt lineage");
    }
    if (!this.approvalBridge) throw new Error("App Server Approval bridge is not installed");
    if (options.modelAutoCompactTokenLimit !== undefined
      && (!Number.isSafeInteger(options.modelAutoCompactTokenLimit) || options.modelAutoCompactTokenLimit <= 0)) {
      throw new Error("modelAutoCompactTokenLimit must be a positive integer");
    }
    this.preparingTurn = true;
    let providerArguments: readonly string[];
    try {
      await this.verifyVersion();
      providerArguments = this.browserProvider?.appServerArguments(this.codexHome) ?? [];
    }
    finally { this.preparingTurn = false; }

    const executionId = randomUUID();
    this.postToolRecovery.markAppServerExecution(options.missionId, options.attemptId, executionId);
    const childEnvironment = isolatedCodexChildEnvironment(this.env);
    const transport = new AppServerStdioTransport({
      executable: this.executable,
      args: [...this.executableArgsPrefix, ...providerArguments,
        ...(options.modelAutoCompactTokenLimit !== undefined
          ? ["-c", `model_auto_compact_token_limit=${options.modelAutoCompactTokenLimit}`] : []), "app-server"],
      cwd: options.cwd,
      env: {
        ...childEnvironment,
        CODEX_HOME: this.codexHome,
        CODEX_CHATGPT_WEB_CODEX_JOURNAL: join(this.codexHome, "integration-journal.json"),
      },
      // Reuse the bounded window proven for the same pinned CLI/Bun pipes in
      // catalog initialization. Semantic/verifier children need actual EOF too.
      stopTimeoutMs: 30_000,
    });
    const active: ActiveAppServerSession = {
      executionId,
      options,
      transport,
      approvalRequests: new Map(),
      desktopResults: new Map(), signal,
      readOnlyCommandRequests: new Map(),
      threadId: options.threadId ?? null,
      turnId: null,
    };
    this.active = active;
    transport.start();
    let cancelled = false;
    let failed: Error | null = null;
    let completed = false;
    let turnTerminalObserved = false;
    let turnStartSent = false;
    let nextId = 1;
    const stopBrowser = () => {
      if (!this.browserProvider || active.browserStop || !active.threadId || !active.turnId) return;
      try { active.browserStop = this.browserProvider.cancelTurnAndWait(active.threadId, active.turnId); }
      catch (error) { active.browserStop = Promise.reject(error); }
      // Observe rejection immediately; the finally path still awaits the original promise.
      void active.browserStop.catch(() => {});
    };
    const abort = () => {
      cancelled = true;
      stopBrowser();
      if (active.threadId && active.turnId && transport.running) {
        void transport.send({ id: 9_000_001, method: "turn/interrupt",
          params: { threadId: active.threadId, turnId: active.turnId } }).catch(() => {});
      }
      void transport.stop().catch(() => {}); // The awaited finally path retains any close failure.
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });

    try {
      const policy = approvalPolicy(this.env);
      const initializeId = nextId++;
      await transport.send({ id: initializeId, method: "initialize", params: {
        clientInfo: { name: "zhiluopan-workbench", title: "智罗盘AI", version: "2.0.3" },
        capabilities: typeof policy === "object" || this.desktopPolicy || options.localEnvironmentAccess === "disabled"
          ? { experimentalApi: true } : null,
      } });
      const initialized = await this.receiveResponse(active, initializeId, onEvent,
        this.setupReceiveTimeoutMs, "initialize");
      const userAgent = asRecord(initialized.result)?.userAgent;
      if (typeof userAgent !== "string" || !new RegExp(`(?:^|/)${SUPPORTED_CODEX_VERSION.replaceAll(".", "\\.")}(?:$|\\s)`).test(userAgent)) {
        throw new Error("App Server initialize response does not prove the pinned Codex version");
      }
      await transport.send({ method: "initialized", params: {} });

      const model = isChatGptWebModelSlug(options.model) && !isChatGptWebCodexModelAlias(options.model)
        ? codexModelIdForChatGptWebRoute(options.model) : options.model;
      const sandbox = sandboxMode(this.env);
      const threadRequestId = nextId++;
      if (options.threadId) {
        await transport.send({ id: threadRequestId, method: "thread/resume", params: {
          threadId: options.threadId, cwd: options.cwd, model, approvalPolicy: policy, sandbox,
        } });
      } else {
        await transport.send({ id: threadRequestId, method: "thread/start", params: {
          cwd: options.cwd, model, approvalPolicy: policy, sandbox, ephemeral: false,
          ...(this.desktopPolicy ? { dynamicTools: [desktopApplicationTool(this.desktopPolicy)] } : {}),
        } });
      }
      const threadResponse = await this.receiveResponse(active, threadRequestId, onEvent,
        this.setupReceiveTimeoutMs, options.threadId ? "thread/resume" : "thread/start");
      const thread = asRecord(asRecord(threadResponse.result)?.thread);
      const threadId = typeof thread?.id === "string" ? thread.id : active.threadId;
      if (!threadId) throw new Error("App Server thread response omitted thread identity");
      active.threadId = threadId;
      await onEvent({ type: "thread.started", thread_id: threadId, transport: "app_server" });

      // The thread callback can pause the Mission and abort this session.
      // Keep cancellation on the existing finally/settlement path before sending work.
      if (cancelled) throw new Error("App Server turn was cancelled before turn/start");

      const turnRequestId = nextId++;
      const verifierImages = options.verifierImages ?? [];
      if (verifierImages.reduce((n, image) => n + image.url.length, 0) > 32 * 1024 * 1024
        || verifierImages.length > 9 || verifierImages.some(image => {
        if (!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(image.url)) return true;
        const bytes = Buffer.from(image.url.slice("data:image/png;base64,".length), "base64");
        return bytes.length > 24 * 1024 * 1024
          || !bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
          || createHash("sha256").update(bytes).digest("hex") !== image.sha256;
      })) throw new Error("Verifier page images failed their bounded byte/hash contract");
      turnStartSent = true;
      await transport.send({ id: turnRequestId, method: "turn/start", params: {
        threadId,
        cwd: options.cwd,
        model,
        effort: options.effort,
        approvalPolicy: policy,
        sandboxPolicy: sandboxPolicy(sandbox),
        // Codex 0.146.1's native empty environment list applies only to this turn.
        // Verification consumes supplied evidence/pixels; it must not advertise
        // shell, apply_patch or local image inspection as available work. Keep
        // the same thread and existing approval/tool rejection gates intact.
        ...(options.localEnvironmentAccess === "disabled" ? { environments: [] } : {}),
        input: [{ type: "text", text: withProcessLifecycleContext(
          withWindowsFileEncodingContext(artifactAwarePrompt(options)), this.env), text_elements: [] },
          ...verifierImages.map(image => ({ type: "image", url: image.url, detail: "original" }))],
      } });
      await this.receiveResponse(active, turnRequestId, onEvent, this.setupReceiveTimeoutMs, "turn/start");

      while (!completed && !cancelled) {
        const message = await transport.receive(this.receiveTimeoutMs);
        const outcome = await this.processMessage(active, message, onEvent);
        if (outcome.turnCompleted) {
          turnTerminalObserved = true;
          completed = true;
          failed = outcome.error;
        }
      }
    } catch (error) {
      if (!cancelled) failed = error instanceof Error ? error : new Error(String(error));
    } finally {
      signal.removeEventListener("abort", abort);
      if (active.approvalRequests.size > 0) {
        const settlementFailures: string[] = [];
        const reason = cancelled ? "TURN_INTERRUPTED" : failed ? "TURN_FAILED"
          : completed ? "TURN_COMPLETED_WITH_PENDING_REVERSE_REQUEST" : "APP_SERVER_SESSION_ENDED";
        for (const [key, pending] of [...active.approvalRequests.entries()]) {
          try {
            if (!active.threadId) throw new Error("App Server Approval session ended without thread identity");
            if (!turnTerminalObserved && active.transport.running && !pending.written) {
              const cancellation = this.approvalBridge!.prepareSessionTerminationCancellation({
                requestId: pending.id,
                threadId: active.threadId,
                conversationId: active.options.conversationId,
                attemptId: active.options.attemptId!,
                reason,
              });
              if (cancellation.responseState === "PENDING") {
                try { await this.approvalBridge!.sendPending(cancellation.id, cancellation.conversationId); }
                catch { /* sendPending durably records UNKNOWN; terminal settlement below closes it without replay */ }
              }
            }
            this.approvalBridge!.settleSessionTerminated({
              requestId: pending.id,
              threadId: active.threadId,
              conversationId: active.options.conversationId,
              attemptId: active.options.attemptId!,
              deliveryStarted: pending.written,
              reason,
            });
            active.approvalRequests.delete(key);
          } catch (error) {
            settlementFailures.push(error instanceof Error ? error.message : String(error));
          }
        }
        if (settlementFailures.length > 0) {
          const settlementError = new Error(`App Server Approval termination settlement failed: ${settlementFailures.join("; ")}`);
          failed = failed ? new Error(`${failed.message}; ${settlementError.message}`) : settlementError;
        } else if (!cancelled && !failed) {
          failed = new Error("App Server turn ended with an unresolved reverse request; it was abandoned without replay");
        }
      }
      if (active.readOnlyCommandRequests.size > 0) {
        const settlementFailures: string[] = [];
        for (const [key, pending] of [...active.readOnlyCommandRequests.entries()]) {
          try {
            const operation = this.repository.getOperation(pending.operationId);
            if (operation && !["COMPLETED", "FAILED", "UNKNOWN", "CANCELLED"].includes(operation.status)) {
              this.postToolRecovery.settleAppServerToolItem(pending.missionId, pending.itemId,
                pending.deliveryUnknown ? "unknown" : "failed", {
                  status: pending.deliveryUnknown ? "unknown" : "failed",
                  failure: pending.deliveryUnknown
                    ? "READ_ONLY_APPROVAL_RESPONSE_DELIVERY_UNKNOWN"
                    : "READ_ONLY_COMMAND_TERMINATED_WITHOUT_TOOL_RESULT",
                  authoritativeToolResult: false,
                }, { readOnlyApprovalResolved: pending.resolved, responseWritten: pending.written }, pending.command);
              if (!cancelled && !failed) {
                failed = new Error("App Server read-only command ended without an authoritative Tool Result");
              }
            }
            active.readOnlyCommandRequests.delete(key);
          } catch (error) {
            settlementFailures.push(error instanceof Error ? error.message : String(error));
          }
        }
        if (settlementFailures.length > 0) {
          const settlementError = new Error(
            `App Server read-only command termination settlement failed: ${settlementFailures.join("; ")}`);
          failed = failed ? new Error(`${failed.message}; ${settlementError.message}`) : settlementError;
        }
      }
      try {
        if (cancelled) {
          stopBrowser();
          if (this.browserProvider && turnStartSent && !active.browserStop) {
            active.browserStop = Promise.reject(new Error("Stopped turn/start has no confirmed browser turn identity"));
            void active.browserStop.catch(() => {});
          }
        }
        await transport.stop();
        if (active.browserStop) await this.awaitBrowserStop(active.browserStop);
        if (this.active === active) this.active = null;
      } catch (error) {
        this.executionCloseError = error instanceof Error ? error : new Error(String(error));
        failed = new Error(`${failed ? `${failed.message}; ` : ""}App Server shutdown unconfirmed: ${this.executionCloseError.message}`);
        // Keep the original execution authority attached. No replay or successful shutdown.
      }
    }

    return {
      exitCode: failed ? 1 : 0,
      executionClosed: this.active !== active && this.executionCloseError === null,
      threadId: active.threadId,
      stderr: failed ? `${failed.message}\n${transport.boundedStderr}`.trim() : transport.boundedStderr.trim(),
      cancelled,
    };
  }

  resolveApprovalLineage(request: AppServerApprovalRequest): ApprovalLineage | null {
    const active = this.active;
    if (!active || !active.options.missionId || !active.options.attemptId || !active.options.stepId) return null;
    const isMcpElicitation = request.method === "mcpServer/elicitation/request";
    const rawItemId = request.method === "item/tool/call" ? request.params.callId : request.params.itemId;
    const itemId = typeof rawItemId === "string" ? rawItemId : null;
    const serverName = typeof request.params.serverName === "string" ? request.params.serverName : null;
    if ((!isMcpElicitation && !itemId) || (isMcpElicitation && !serverName)) return null;
    const operations = this.repository.listOperations(active.options.missionId);
    const candidates = operations.filter(operation => {
      if (operation.attemptId !== active.options.attemptId || operation.stepId !== active.options.stepId) return false;
      const observed = asRecord(operation.observedEffect);
      const expected = asRecord(operation.expectedEffect);
      const input = asRecord(operation.input);
      if (isMcpElicitation) {
        return (observed?.mcpServerName === serverName && typeof observed.codexItemId === "string")
          || input?.server === serverName || input?.serverName === serverName;
      }
      if (observed?.codexItemId === itemId || expected?.relayCallId === itemId) return true;
      return typeof request.params.command === "string"
        && input?.command === request.params.command;
    });
    if (candidates.length !== 1) return null;
    return {
      conversationId: active.options.conversationId,
      missionId: active.options.missionId,
      stepId: active.options.stepId,
      attemptId: active.options.attemptId,
      operationId: candidates[0]!.id,
    };
  }

  private async receiveResponse(active: ActiveAppServerSession, id: RpcId,
    onEvent: (event: CodexJsonEvent) => void | Promise<void>, timeoutMs: number,
    phase: "initialize" | "thread/start" | "thread/resume" | "turn/start"): Promise<JsonRecord> {
    for (;;) {
      let message: unknown;
      try {
        message = await active.transport.receive(timeoutMs);
      } catch (error) {
        if (error instanceof Error && error.message === `App Server receive timed out after ${timeoutMs}ms`) {
          throw new Error(`App Server ${phase} response timed out after ${timeoutMs}ms`);
        }
        throw error;
      }
      const record = requireRecord(message, "App Server message");
      if (record.id === id && (Object.prototype.hasOwnProperty.call(record, "result")
        || Object.prototype.hasOwnProperty.call(record, "error"))) {
        if (record.error !== undefined) throw new Error(`App Server request failed: ${safeJson(record.error)}`);
        return record;
      }
      await this.processMessage(active, record, onEvent);
    }
  }

  private async processMessage(active: ActiveAppServerSession, message: unknown,
    onEvent: (event: CodexJsonEvent) => void | Promise<void>): Promise<{ turnCompleted: boolean; error: Error | null }> {
    const record = requireRecord(message, "App Server message");
    if (typeof record.method !== "string") return { turnCompleted: false, error: null };
    if (Object.prototype.hasOwnProperty.call(record, "id")) {
      if (record.method === "item/tool/call") {
        const request = record as unknown as AppServerApprovalRequest;
        const params = asRecord(record.params);
        const mission = active.options.missionId && this.repository.getMission(active.options.missionId);
        const attempt = mission && this.repository.listAttempts(mission.id).find(a => a.id === active.options.attemptId);
        if (!params || params.tool !== DESKTOP_APPLICATION_TOOL || params.namespace != null
          || params.threadId !== active.threadId || params.turnId !== active.turnId
          || typeof params.callId !== "string" || !mission || !attempt
          || !["codex", "codex-agent-loop-handoff", "browser-continuation"].includes(attempt.component)) {
          throw Error("Desktop application tool request is outside its active execution scope");
        }
        desktopApplicationTarget(this.desktopPolicy, mission.goal, params.arguments);
        const key = rpcIdKey(request.id);
        if (active.approvalRequests.has(key) || active.desktopResults.has(params.callId)) throw Error("Duplicate desktop launch request");
        const operation = this.postToolRecovery.bindAppServerToolItem(mission.id, params.callId);
        if (!operation || operation.status !== "PREPARED" || operation.toolName !== DESKTOP_APPLICATION_TOOL) {
          throw Error("Desktop launch has no exact prepared operation");
        }
        const approval = this.approvalBridge!.observe(request);
        if (!approval) throw Error("Desktop launch approval was not durably observed");
        active.approvalRequests.set(key, { id: request.id, written: false, itemId: params.callId, desktopRequest: request });
        return { turnCompleted: false, error: null };
      }
      if (record.method !== "item/commandExecution/requestApproval"
        && record.method !== "item/fileChange/requestApproval"
        && record.method !== "item/permissions/requestApproval"
        && record.method !== "mcpServer/elicitation/request") {
        throw new Error(`Unsupported App Server reverse request: ${record.method}`);
      }
      const request = record as unknown as AppServerApprovalRequest;
      if (record.method === "item/permissions/requestApproval"
        && active.options.missionId && typeof request.params.itemId === "string") {
        // Unlike commandExecution/fileChange, fixed Codex 0.146.1 sends the
        // permissions reverse request before publishing a dynamicToolCall
        // item/started notification. Bind the already-prepared relay call here
        // so the Approval transaction sees the same exact item identity.
        this.postToolRecovery.bindAppServerToolItem(active.options.missionId, request.params.itemId);
      }
      const failureLineage = this.resolveApprovalLineage(request);
      if (record.method === "item/commandExecution/requestApproval") {
        const key = rpcIdKey(request.id);
        if (active.readOnlyCommandRequests.has(key)) {
          throw new Error("App Server repeated a read-only command Approval request after its single response boundary");
        }
        let trusted: ReturnType<AppServerApprovalBridge["trustedReadOnlyCommand"]>;
        try {
          trusted = this.approvalBridge!.trustedReadOnlyCommand(request);
        } catch (error) {
          this.settleRejectedApprovalRequest(request, failureLineage);
          throw error;
        }
        if (trusted) {
          const pending = {
            id: request.id,
            requestHash: trusted.requestHash,
            missionId: trusted.lineage.missionId,
            operationId: trusted.lineage.operationId,
            itemId: trusted.itemId,
            command: trusted.command,
            threadId: trusted.threadId,
            written: false,
            deliveryUnknown: false,
            resolved: false,
          };
          active.readOnlyCommandRequests.set(key, pending);
          try {
            this.postToolRecovery.beginTrustedReadOnlyAppServerCommand(pending.missionId, pending.operationId);
            pending.written = true;
            await active.transport.send(trusted.envelope);
            this.postToolRecovery.confirmTrustedReadOnlyAppServerCommand(pending.missionId, pending.operationId);
          } catch (error) {
            pending.deliveryUnknown = pending.written;
            this.postToolRecovery.settleAppServerToolItem(pending.missionId, pending.itemId,
              pending.deliveryUnknown ? "unknown" : "failed", {
                status: pending.deliveryUnknown ? "unknown" : "failed",
                failure: pending.deliveryUnknown
                  ? "READ_ONLY_APPROVAL_RESPONSE_DELIVERY_UNKNOWN"
                  : "READ_ONLY_APPROVAL_RESPONSE_REJECTED_BEFORE_SEND",
                authoritativeToolResult: false,
              }, { approvalResponseRejected: true, responseWritten: pending.written }, pending.command);
            throw error;
          }
          return { turnCompleted: false, error: null };
        }
      }
      let approval: ReturnType<AppServerApprovalBridge["observe"]>;
      try {
        approval = this.approvalBridge!.observe(request);
      } catch (error) {
        // A rejected MCP reverse request terminates the live App Server turn.
        // If its exact durable operation is already bound, settle that
        // operation before propagating the protocol error so it cannot remain
        // indefinitely PREPARED/DISPATCHED without an authoritative tool completion.
        this.settleRejectedApprovalRequest(request, failureLineage);
        throw error;
      }
      if (!approval) throw new Error("App Server Approval request was not durably observed");
      const key = rpcIdKey(request.id);
      const prior = active.approvalRequests.get(key);
      if (prior && prior.id !== request.id) throw new Error("App Server reused an Approval request identity");
      active.approvalRequests.set(key, prior ?? { id: request.id, written: false,
        itemId: typeof request.params.itemId === "string" ? request.params.itemId : null });
      return { turnCompleted: false, error: null };
    }

    if (record.method === "serverRequest/resolved") {
      const params = asRecord(record.params);
      if (params && (typeof params.requestId === "string" || typeof params.requestId === "number")) {
        const key = rpcIdKey(params.requestId);
        const readOnly = active.readOnlyCommandRequests.get(key);
        if (readOnly) {
          if (params.threadId !== readOnly.threadId || !readOnly.written || readOnly.resolved) {
            throw new Error("Resolved read-only command request disagrees with its single live response boundary");
          }
          readOnly.resolved = true;
          return { turnCompleted: false, error: null };
        }
        const pending = active.approvalRequests.get(key);
        const resolved = this.approvalBridge!.observe(record);
        // Retain only an authoritative, exact-attempt expiry, not a guessed
        // cause for arbitrary interrupted turns or a prior conversation's decision.
        if (pending?.itemId && params.threadId === active.threadId
          && resolved?.kind === "COMMAND" && resolved.status === "RESOLVED"
          && resolved.decision === "TIMED_OUT" && resolved.responseState === "SENT"
          && resolved.missionId === active.options.missionId
          && resolved.attemptId === active.options.attemptId) {
          active.expiredCommand = { itemId: pending.itemId, declined: false };
        }
        active.approvalRequests.delete(key);
        return { turnCompleted: false, error: null };
      }
      this.approvalBridge!.observe(record);
      return { turnCompleted: false, error: null };
    }
    const params = asRecord(record.params);
    if (record.method === "thread/started") {
      const thread = asRecord(params?.thread);
      if (typeof thread?.id === "string") active.threadId = thread.id;
      return { turnCompleted: false, error: null };
    }
    if (record.method === "turn/started") {
      const turn = asRecord(params?.turn);
      const threadId = typeof params?.threadId === "string" ? params.threadId : active.threadId;
      if (typeof turn?.id !== "string" || !threadId) throw new Error("App Server turn/started omitted lineage");
      active.turnId = turn.id;
      await onEvent({ type: "turn.started", thread_id: threadId, turn_id: turn.id, transport: "app_server" });
      return { turnCompleted: false, error: null };
    }
    if (record.method === "item/started" || record.method === "item/completed") {
      const item = asRecord(params?.item);
      if (!item) throw new Error(`${record.method} omitted item`);
      if (item.type === "dynamicToolCall" && item.tool === DESKTOP_APPLICATION_TOOL) {
        if (params?.threadId !== active.threadId || params.turnId !== active.turnId
          || item.namespace != null || typeof item.id !== "string") {
          throw Error("Desktop tool notification disagrees with its active turn");
        }
        if (record.method === "item/completed") {
          const expected = active.desktopResults.get(item.id);
          if (!expected || item.status !== (expected.success ? "completed" : "failed")
            || expected.success !== item.success || JSON.stringify(expected.contentItems) !== JSON.stringify(item.contentItems)) {
            throw Error("Desktop tool completion disagrees with the actual host result");
          }
        }
      }
      if (active.expiredCommand) {
        if (record.method === "item/completed" && item.type === "commandExecution"
          && item.id === active.expiredCommand.itemId && item.status === "declined") {
          active.expiredCommand.declined = true;
        } else {
          // Further activity breaks the immediate expiry -> declined -> interrupt chain.
          active.expiredCommand = undefined;
        }
      }
      const event = appServerItemEvent(record.method, item);
      if (event && (item.type === "fileChange" || item.type === "commandExecution")) {
        if (!active.threadId || !active.turnId
          || params?.threadId !== active.threadId || params?.turnId !== active.turnId) {
          throw new Error(`App Server ${item.type} notification disagrees with the active turn`);
        }
        if (typeof item.id !== "string" || !item.id
          || (item.type === "fileChange" ? !Array.isArray(item.changes)
            : typeof item.command !== "string" || !item.command)) {
          throw new Error(`App Server ${item.type} notification omitted its item identity or payload`);
        }
        event.thread_id = active.threadId;
        event.turn_id = active.turnId;
      }
      if (event) await onEvent(event);
      if (record.method === "item/completed" && item.type === "dynamicToolCall" && item.tool === DESKTOP_APPLICATION_TOOL) {
        // Pinned dynamic tools acknowledge completion here; unlike command
        // approvals, no extra serverRequest/resolved is required. Clear only
        // after the host-result echo and durable operation settlement above.
        for (const [key, pending] of active.approvalRequests) {
          if (!pending.desktopRequest || pending.itemId !== item.id) continue;
          if (!pending.written || !active.threadId || !active.turnId
            || !active.options.missionId || !active.options.attemptId) {
            throw Error("Desktop tool completed before its exact response boundary");
          }
          this.approvalBridge!.observeDesktopToolCompleted({ requestId: pending.id,
            threadId: active.threadId, turnId: active.turnId, itemId: pending.itemId!,
            conversationId: active.options.conversationId, missionId: active.options.missionId,
            attemptId: active.options.attemptId });
          active.approvalRequests.delete(key);
        }
      }
      if (record.method === "item/completed" && typeof item.id === "string") {
        for (const [key, pending] of active.readOnlyCommandRequests) {
          if (pending.itemId !== item.id) continue;
          if (!pending.resolved) throw new Error("Read-only command completed before its reverse request was resolved");
          const operation = this.repository.getOperation(pending.operationId);
          if (!operation || !["COMPLETED", "FAILED", "UNKNOWN", "CANCELLED"].includes(operation.status)) {
            throw new Error("Read-only command item completed without durable Tool Result settlement");
          }
          active.readOnlyCommandRequests.delete(key);
        }
      }
      return { turnCompleted: false, error: null };
    }
    if (record.method === "turn/completed") {
      const turn = asRecord(params?.turn);
      const status = typeof turn?.status === "string" ? turn.status : "failed";
      const errorValue = turn?.error;
      if (status !== "completed") {
        const expired = status === "interrupted" && errorValue == null && active.expiredCommand?.declined
          && params?.threadId === active.threadId && turn?.id === active.turnId;
        const error = new Error(expired
          ? "运行时命令审批已超时，取消响应已确认，命令未执行。本次任务未完成，禁止自动重放。"
          : `App Server turn did not complete safely (${status}): ${safeJson(errorValue)}`);
        await onEvent({ type: "error", transport: "app_server", error: { message: error.message,
          ...(expired ? { code: "app_server_approval_expired" } : {}) } });
        return { turnCompleted: true, error };
      }
      await onEvent({ type: "turn.completed", thread_id: active.threadId ?? undefined,
        turn_id: typeof turn?.id === "string" ? turn.id : active.turnId ?? undefined,
        transport: "app_server" });
      return { turnCompleted: true, error: null };
    }
    if (record.method === "error") {
      const messageText = typeof params?.message === "string" ? params.message : safeJson(params);
      await onEvent({ type: "error", transport: "app_server", error: { message: messageText } });
    }
    return { turnCompleted: false, error: null };
  }

  private settleRejectedApprovalRequest(request: AppServerApprovalRequest, lineage: ApprovalLineage | null): void {
    if (!lineage) return;
    const operation = this.repository.getOperation(lineage.operationId);
    const observed = asRecord(operation?.observedEffect);
    const codexItemId = typeof observed?.codexItemId === "string" ? observed.codexItemId : null;
    if (!codexItemId || (request.method !== "mcpServer/elicitation/request"
      && operation?.safetyClass !== "READ_ONLY")) return;
    this.postToolRecovery.settleAppServerToolItem(lineage.missionId, codexItemId, "failed", {
      status: "failed",
      failure: request.method === "mcpServer/elicitation/request"
        ? "MCP_APPROVAL_REQUEST_REJECTED" : "READ_ONLY_APPROVAL_REQUEST_REJECTED",
      authoritativeToolResult: false,
    }, {
      ...(typeof observed?.mcpServerName === "string" ? { mcpServerName: observed.mcpServerName } : {}),
      ...(typeof observed?.mcpToolName === "string" ? { mcpToolName: observed.mcpToolName } : {}),
      approvalRequestRejected: true,
    }, typeof request.params.command === "string" ? request.params.command : "");
  }
}

function appServerItemEvent(method: "item/started" | "item/completed", item: JsonRecord): CodexJsonEvent | null {
  const id = typeof item.id === "string" ? item.id : undefined;
  const type = typeof item.type === "string" ? item.type : "";
  const eventType = method === "item/started" ? "item.started" : "item.completed";
  if (type === "agentMessage") {
    return { type: eventType, transport: "app_server", item: { id, type: "agent_message",
      text: typeof item.text === "string" ? item.text : "" } };
  }
  if (type === "commandExecution") {
    return { type: eventType, transport: "app_server", item: { id, type: "command_execution",
      command: typeof item.command === "string" ? item.command : "",
      ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
      aggregated_output: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "",
      exit_code: typeof item.exitCode === "number" ? item.exitCode : null,
      status: typeof item.status === "string" ? item.status : "unknown" } };
  }
  if (type === "fileChange") {
    return { type: eventType, transport: "app_server", item: { id, type: "file_change",
      status: typeof item.status === "string" ? item.status : "unknown", changes: item.changes } };
  }
  if (type === "mcpToolCall") {
    return { type: eventType, transport: "app_server", item: { id, type: "mcp_tool_call",
      server: typeof item.server === "string" ? item.server : "",
      name: typeof item.tool === "string" ? item.tool : "",
      arguments: item.arguments,
      result: item.result ?? null,
      error: item.error ?? null,
      status: typeof item.status === "string" ? item.status : "unknown" } };
  }
  if (type === "dynamicToolCall" && (item.tool === "request_permissions" || item.tool === DESKTOP_APPLICATION_TOOL)) {
    return { type: eventType, transport: "app_server", item: { id, type: "dynamic_tool_call",
      name: item.tool, arguments: item.arguments,
      status: typeof item.status === "string" ? item.status : "unknown",
      success: typeof item.success === "boolean" ? item.success : null,
      content_items: item.contentItems ?? [] } };
  }
  return null;
}

type AppServerApprovalPolicy = "untrusted" | "on-request" | { granular: {
  sandbox_approval: boolean;
  rules: boolean;
  skill_approval: boolean;
  request_permissions: boolean;
  mcp_elicitations: boolean;
} };

function approvalPolicy(env: NodeJS.ProcessEnv): AppServerApprovalPolicy {
  const value = env.CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY?.trim();
  if (!value || value === "on-request") return "on-request";
  if (value === "untrusted") return "untrusted";
  if (value === "granular-permissions") return { granular: {
    sandbox_approval: true,
    rules: true,
    skill_approval: false,
    request_permissions: true,
    mcp_elicitations: true,
  } };
  throw new Error("Workbench App Server Approval policy must be on-request, untrusted, or granular-permissions");
}

function sandboxMode(env: NodeJS.ProcessEnv): "read-only" | "workspace-write" {
  const value = env.CODEX_WEB_GPT_WORKBENCH_SANDBOX?.trim();
  if (!value || value === "workspace-write") return "workspace-write";
  if (value === "read-only") return "read-only";
  throw new Error("Workbench App Server execution permits only read-only or workspace-write sandbox policy");
}

function sandboxPolicy(mode: "read-only" | "workspace-write"): JsonRecord {
  return mode === "read-only"
    ? { type: "readOnly", networkAccess: false }
    : { type: "workspaceWrite", writableRoots: [], networkAccess: false,
      excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

function rpcIdKey(id: RpcId): string {
  return `${typeof id}:${String(id)}`;
}

function requireRecord(value: unknown, label: string): JsonRecord {
  const record = asRecord(value);
  if (!record) throw new Error(`${label} is invalid`);
  return record;
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value)?.slice(0, 4_096) ?? "null"; } catch { return "[unserializable]"; }
}

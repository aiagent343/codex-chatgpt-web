const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");
const { embeddedRuntimeInvocation, runtimeInvocation } = require("./runtime-command.cjs");
const { redactText } = require("./logging.cjs");
const { DETACH_OWNED_CHILD, terminateOwnedProcessTree } = require("./process-tree.cjs");
const { verifyPinnedCodexExecutable } = require("./codex-binary-authority.cjs");
const { launchIsolatedCodexCli } = require("./codex-cli-launcher.cjs");

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_RUNTIME_LOG_LINE_CHARS = 64 * 1024;
const CORE_SETUP_TIMEOUT_MS = 5 * 60_000;
const MCP_SETUP_TIMEOUT_MS = 10 * 60_000;
const UNINSTALL_TIMEOUT_MS = 2 * 60_000;
const MAX_CHECKPOINT_FILE_BYTES = 16 * 1024 * 1024;
const RUNTIME_CLOSE_WAIT_MS = 2_000;
// JS completion exclusion only: close is not proof of native tree settlement.
// An unproved result stays quarantined on this host, including after late close.
const runtimeOperationClosures = new WeakMap();
function requireRuntimeOperationSettled(host) {
  const pending = runtimeOperationClosures.get(host);
  if (pending) throw pending.failure || new Error("Previous runtime operation is awaiting output closure");
}

function collect(stream, chunks, onLine, onError) {
  let buffered = "";
  let bytes = 0;
  stream.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes <= MAX_CAPTURE_BYTES) chunks.push(chunk);
    buffered += chunk.toString("utf8");
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline < 0) break;
      const line = buffered.slice(0, newline).trimEnd();
      buffered = buffered.slice(newline + 1);
      if (line) onLine(line);
    }
    if (buffered.length > MAX_RUNTIME_LOG_LINE_CHARS) {
      onLine(`${buffered.slice(0, MAX_RUNTIME_LOG_LINE_CHARS)}…[truncated]`);
      buffered = "";
    }
  });
  stream.on("end", () => {
    const line = buffered.trim();
    if (line) onLine(line);
  });
  stream.on("error", (error) => onError?.(error));
}

function resolveUserPath(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.resolve(os.homedir(), value.slice(2));
  }
  return path.resolve(value);
}

function captureRegularFile(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return { path: filePath, exists: false };
    throw error;
  }
  if (!stat.isFile()) {
    throw new Error(`Setup checkpoint path is not a regular file: ${filePath}`);
  }
  if (stat.size > MAX_CHECKPOINT_FILE_BYTES) {
    throw new Error(`Setup checkpoint file exceeds ${MAX_CHECKPOINT_FILE_BYTES} bytes: ${filePath}`);
  }
  return {
    path: filePath,
    exists: true,
    data: fs.readFileSync(filePath),
    mode: stat.mode & 0o777,
  };
}

function restoreRegularFile(snapshot, platform = process.platform) {
  if (!snapshot.exists) {
    fs.rmSync(snapshot.path, { force: true });
    return;
  }
  writePrivateFileAtomic(snapshot.path, snapshot.data);
  if (platform !== "win32") fs.chmodSync(snapshot.path, snapshot.mode);
}

function regularFileChanged(snapshot, platform = process.platform) {
  let stat;
  try {
    stat = fs.lstatSync(snapshot.path);
  } catch (error) {
    if (error?.code === "ENOENT") return snapshot.exists;
    throw error;
  }
  if (!snapshot.exists || !stat.isFile()) return true;
  if (platform !== "win32" && (stat.mode & 0o777) !== snapshot.mode) return true;
  if (stat.size > MAX_CHECKPOINT_FILE_BYTES) return true;
  return !fs.readFileSync(snapshot.path).equals(snapshot.data);
}

function parseBridgeRouteResult(stdout, {
  expectedActive,
  requireInstalled = false,
  allowErrors = false,
} = {}) {
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error("Codex bridge route command returned invalid JSON");
  }
  if (typeof result?.active !== "boolean") {
    throw new Error("Codex bridge route command did not report its active state");
  }
  if (requireInstalled && typeof result.installed !== "boolean") {
    throw new Error("Codex bridge route status did not report whether the integration is installed");
  }
  if (!allowErrors && Array.isArray(result.errors) && result.errors.length > 0) {
    throw new Error(`Codex bridge route is inconsistent: ${result.errors.join("; ")}`);
  }
  if (typeof expectedActive === "boolean" && result.active !== expectedActive) {
    throw new Error(`Codex bridge route remained ${result.active ? "connected" : "disconnected"}`);
  }
  return result;
}

function pathIdentity(value, platform = process.platform) {
  const resolved = path.resolve(value);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function classifyIntegrationJournalTarget({
  configPath,
  desktopConfigPath,
  isolatedCliConfigPath,
  platform = process.platform,
}) {
  if (typeof configPath !== "string" || configPath.trim() === "") return "unknown";
  const target = pathIdentity(configPath, platform);
  if (target === pathIdentity(desktopConfigPath, platform)) return "desktop";
  if (target === pathIdentity(isolatedCliConfigPath, platform)) return "isolated-cli";
  return "foreign";
}

function desktopConfigUsesOfficialOpenAi(configPath) {
  let text;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch {
    return false;
  }
  const assignments = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s/.test(line) || /^\s*(?:#|$|\[)/.test(line)) continue;
    const match = /^([A-Za-z0-9_]+)\s*=\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (match) assignments.set(match[1], match[2]);
  }
  const provider = assignments.get("model_provider");
  const baseUrl = assignments.get("openai_base_url");
  return provider === '"openai"'
    && !(typeof baseUrl === "string" && /127\.0\.0\.1:17841\/v1/i.test(baseUrl));
}

function classifyIntegrationJournalFile(journalPath, targets) {
  if (!fs.existsSync(journalPath)) return "absent";
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch {
    return "unknown";
  }
  return classifyIntegrationJournalTarget({
    ...targets,
    configPath: journal?.configPath,
  });
}

class RuntimeHost {
  constructor({
    app,
    logger,
    sourceRoot,
    installedRuntimeRoot,
    runtimeRootProvider,
    browserDescriptorPath,
    codexHome,
    codexExecutablePath,
    codexJournalPath,
    desktopCodexHome,
    launchAgentsDir,
    platform = process.platform,
    publishOperation,
    supervisor,
    codexAuthorityVerifier = verifyPinnedCodexExecutable,
    launchCodexCliProcess = launchIsolatedCodexCli,
  }) {
    this.app = app;
    this.logger = logger;
    this.sourceRoot = sourceRoot;
    this.installedRuntimeRoot = installedRuntimeRoot;
    this.runtimeRootProvider = runtimeRootProvider;
    this.browserDescriptorPath = browserDescriptorPath;
    this.platform = platform;
    this.codexHome = codexHome
      ? resolveUserPath(codexHome)
      : process.env.CODEX_HOME?.trim()
        ? resolveUserPath(process.env.CODEX_HOME.trim())
        : path.join(os.homedir(), ".codex");
    this.codexExecutablePath = codexExecutablePath || null;
    this.codexAuthorityVerifier = codexAuthorityVerifier;
    this.launchCodexCliProcess = launchCodexCliProcess;
    this.codexJournalPath = codexJournalPath ? resolveUserPath(codexJournalPath) : null;
    this.desktopCodexHome = desktopCodexHome
      ? resolveUserPath(desktopCodexHome)
      : path.join(os.homedir(), ".codex");
    this.launchAgentsDir = launchAgentsDir
      ? resolveUserPath(launchAgentsDir)
      : path.join(os.homedir(), "Library", "LaunchAgents");
    this.publishOperation = publishOperation;
    this.supervisor = supervisor;
    this.active = null;
    this.activeChild = null;
    this.lifecycleOperation = null;
    this.cleanupEphemeralSecrets();
  }

  currentOperation() {
    const stuckChild = this.activeChild
      && this.activeChild.exitCode === null
      && this.activeChild.signalCode === null;
    return this.lifecycleOperation || this.active
      || (runtimeOperationClosures.has(this) ? "previous runtime operation settlement unproved" : null)
      || (stuckChild ? "previous runtime process shutdown" : null);
  }

  cleanupEphemeralSecrets() {
    // This host must not sweep inputs still borrowed by an unproved operation.
    // A fresh host still needs separate cross-process ownership admission.
    requireRuntimeOperationSettled(this);
    const secretsDir = path.join(this.app.getPath("userData"), "secrets");
    try {
      for (const entry of fs.readdirSync(secretsDir, { withFileTypes: true })) {
        if (/^runtime-key-(?:\d+|[a-f0-9]{32})\.tmp$/.test(entry.name)) {
          fs.rmSync(path.join(secretsDir, entry.name), { force: true });
        }
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.logger.warn("runtime.secret_cleanup_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  command(args) {
    if (this.runtimeRootProvider) this.installedRuntimeRoot = this.runtimeRootProvider();
    return runtimeInvocation({
      app: this.app,
      sourceRoot: this.sourceRoot,
      installedRuntimeRoot: this.installedRuntimeRoot,
      args,
    });
  }

  launcherControlEnvironment() {
    let descriptor;
    try {
      descriptor = JSON.parse(fs.readFileSync(this.browserDescriptorPath, "utf8"));
    } catch (error) {
      throw new Error(
        `Launcher browser ownership descriptor is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const token = descriptor?.control?.token;
    if (descriptor?.pid !== process.pid || typeof token !== "string" || !/^[A-Za-z0-9_-]{40,}$/.test(token)) {
      throw new Error("Launcher browser ownership descriptor does not belong to this launcher process");
    }
    return { CODEX_WEB_GPT_LAUNCHER_CONTROL_TOKEN: token };
  }

  runtimeConfigSnapshot() {
    const setupConfig = this.supervisor.readSetupConfig
      ? this.supervisor.readSetupConfig()
      : this.supervisor.readConfig();
    if (!setupConfig) {
      return {
        configured: false,
        owner: "none",
        mode: "browser-only",
        serialized: null,
      };
    }
    const launcherOwned = setupConfig.browserHost === "launcher";
    const config = launcherOwned ? this.supervisor.readConfig() : setupConfig;
    return {
      configured: true,
      owner: launcherOwned ? "launcher" : "external",
      mode: config.mode === "full" ? "full" : "browser-only",
      serialized: JSON.stringify(config),
      config: structuredClone(config),
    };
  }

  mcpCredentialsConfigured() {
    const config = this.runtimeConfigSnapshot().config;
    const tunnel = config?.mode === "full" ? config.tunnel : null;
    return Boolean(
      tunnel
      && /^tunnel_[a-f0-9]{32}$/.test(tunnel.tunnelId)
      && typeof tunnel.runtimeKeyFile === "string"
      && path.isAbsolute(tunnel.runtimeKeyFile)
      && fs.existsSync(tunnel.runtimeKeyFile),
    );
  }

  captureSetupCheckpoint(snapshot) {
    if (typeof this.supervisor.configPath !== "string" || !path.isAbsolute(this.supervisor.configPath)) {
      throw new Error("Launcher runtime supervisor has no absolute configuration path for setup rollback");
    }
    const coreHome = this.supervisor.coreHome
      || path.dirname(this.supervisor.configPath);
    const paths = new Set([
      this.supervisor.configPath,
      this.codexJournalPath || path.join(coreHome, "codex", "integration-journal.json"),
      path.join(this.codexHome, "config.toml"),
      path.join(this.codexHome, "models_cache.json"),
      path.join(coreHome, "secrets", "tunnel-runtime.key"),
      path.join(coreHome, "tunnel", "profiles", "codex-chatgpt-web.yaml"),
    ]);
    if (snapshot.owner === "external" && this.platform === "darwin") {
      paths.add(path.join(this.launchAgentsDir, "io.github.codex-chatgpt-web.daemon.plist"));
      paths.add(path.join(this.launchAgentsDir, "io.github.codex-chatgpt-web.tunnel.plist"));
    }
    const tunnel = snapshot.config?.tunnel;
    if (tunnel && typeof tunnel === "object") {
      if (typeof tunnel.runtimeKeyFile === "string" && tunnel.runtimeKeyFile) {
        paths.add(tunnel.runtimeKeyFile);
      }
      if (typeof tunnel.profileDir === "string"
        && tunnel.profileDir
        && typeof tunnel.profileName === "string"
        && tunnel.profileName) {
        paths.add(path.join(tunnel.profileDir, `${tunnel.profileName}.yaml`));
      }
    }
    return [...paths].map(captureRegularFile);
  }

  setupCheckpointChanged(checkpoint) {
    return checkpoint ? checkpoint.some(snapshot => regularFileChanged(snapshot, this.platform)) : false;
  }

  restoreSetupCheckpoint(checkpoint) {
    requireRuntimeOperationSettled(this);
    if (!checkpoint) return;
    const failures = [];
    for (const snapshot of [...checkpoint].reverse()) {
      try {
        restoreRegularFile(snapshot, this.platform);
      } catch (error) {
        failures.push(`${snapshot.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`Setup checkpoint restoration failed: ${failures.join("; ")}`);
    }
  }

  async restorePreviousRuntime(snapshot, operationName, { repairExternal = false } = {}) {
    requireRuntimeOperationSettled(this);
    const current = this.runtimeConfigSnapshot();
    if (current.owner !== snapshot.owner || current.serialized !== snapshot.serialized) {
      throw new Error(
        "Runtime configuration changed before the operation failed; refusing to describe the current runtime as the previous installation",
      );
    }
    if (snapshot.owner === "external") {
      if (repairExternal) {
        if (this.platform !== "darwin") {
          throw new Error("Terminal-managed runtime repair is supported only on macOS");
        }
        await this.run(operationName, ["service", "install"], {
          embedded: true,
          message: "Restoring the previous terminal-managed daemon",
          successMessage: "Previous terminal-managed daemon restored",
          timeoutMs: 75_000,
        });
        if (snapshot.mode === "full") {
          await this.run(operationName, ["tunnel", "start"], {
            embedded: true,
            message: "Restoring the previous terminal-managed tunnel",
            successMessage: "Previous terminal-managed tunnel restored",
            timeoutMs: 75_000,
          });
        }
      }
      await this.run(operationName, ["doctor", "--json"], {
        message: "Verifying the previous terminal-managed runtime",
        successMessage: "Previous terminal-managed runtime is still healthy",
        timeoutMs: 75_000,
      });
      return;
    }
    const runtime = await this.supervisor.startIfConfigured();
    const expected = snapshot.configured ? "ready" : "not-configured";
    if (runtime.status !== expected) {
      throw new Error(
        `Previous runtime recovery returned ${runtime.status}; expected ${expected}${runtime.detail ? `: ${runtime.detail}` : ""}`,
      );
    }
  }

  async rollbackFirstSetup(checkpoint) {
    requireRuntimeOperationSettled(this);
    const changed = this.setupCheckpointChanged(checkpoint);
    // Failed stop/restore cannot authorize later destructive rollback steps.
    await this.supervisor.stopForSetup("rollback-first-setup");
    this.restoreSetupCheckpoint(checkpoint);
    this.supervisor.clearState();
    return changed;
  }

  async run(name, args, options = {}) {
    if (this.active) throw new Error(`Another launcher operation is active: ${this.active}`);
    requireRuntimeOperationSettled(this);
    if (this.activeChild
      && this.activeChild.exitCode === null
      && this.activeChild.signalCode === null) {
      throw new Error("A previous launcher operation process is still running");
    }
    this.activeChild = null;
    if (this.lifecycleOperation && this.lifecycleOperation !== name) {
      throw new Error(`Another launcher operation is active: ${this.lifecycleOperation}`);
    }
    this.active = name;
    try {
      this.publishOperation?.({ name, status: "running", message: options.message || name });
      this.logger.info("runtime.operation_started", { name, args: args.map((arg) => /key|token/i.test(arg) ? "[redacted]" : arg) });
      const codexAuthority = this.codexExecutablePath
        ? this.codexAuthorityVerifier(this.codexExecutablePath)
        : null;
      const invocation = options.embedded
        ? embeddedRuntimeInvocation({ app: this.app, sourceRoot: this.sourceRoot, args })
        : this.command(args);
      const result = await new Promise((resolve, rejectPromise) => {
        const child = spawn(invocation.executable, invocation.args, {
          cwd: invocation.cwd,
          detached: DETACH_OWNED_CHILD,
          env: {
            ...process.env,
            CODEX_HOME: this.codexHome,
            ...(this.codexJournalPath
              ? { CODEX_CHATGPT_WEB_CODEX_JOURNAL: this.codexJournalPath }
              : {}),
            CODEX_CHATGPT_WEB_BROWSER_HOST_DESCRIPTOR: this.browserDescriptorPath,
            ...(options.env || {}),
            ...(codexAuthority ? { CODEX_WEB_GPT_CODEX_BIN: codexAuthority.executable } : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        this.activeChild = child;
        const closure = { child, closed: false, failure: null };
        runtimeOperationClosures.set(this, closure);
        const stdout = [];
        const stderr = [];
        const pipeErrors = [];
        const reject = (error) => {
          const failure = new Error(error.message, { cause: error });
          failure.code = !closure.closed ? "runtime_close_unproved"
            : timedOut ? "runtime_cleanup_unproved" : "runtime_command_failed";
          failure.details = { stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"), childCloseObserved: closure.closed,
            nativeTreeVerified: false, replayAllowed: false };
          if (!closure.closed || timedOut) closure.failure = failure;
          rejectPromise(failure);
        };
        const recordPipeError = (stream) => (error) => {
          pipeErrors.push(`${name} ${stream} pipe failed: ${error instanceof Error ? error.message : String(error)}`);
        };
        collect(child.stdout, stdout, (line) => {
          this.logger.info("runtime.stdout", { operation: name, line });
          this.publishOperation?.({ name, status: "running", message: redactText(line) });
        }, recordPipeError("stdout"));
        collect(child.stderr, stderr, (line) => {
          this.logger.warn("runtime.stderr", { operation: name, line });
          this.publishOperation?.({ name, status: "running", message: redactText(line) });
        }, recordPipeError("stderr"));
        let settled = false;
        let timedOut = null;
        let terminationTimeout = null;
        let forceTimeout = null;
        let closeWaitTimeout = null;
        let exitCleanupError = null;
        const clearTimers = () => {
          if (timeout) clearTimeout(timeout);
          if (terminationTimeout) clearTimeout(terminationTimeout);
          if (forceTimeout) clearTimeout(forceTimeout);
          if (closeWaitTimeout) clearTimeout(closeWaitTimeout);
        };
        const timeout = options.timeoutMs
          ? setTimeout(() => {
              if (settled) return;
              timedOut = new Error(`${name} timed out after ${options.timeoutMs}ms`);
              try {
                terminateOwnedProcessTree(child);
              } catch (error) {
                settled = true;
                clearTimers();
                reject(new Error(
                  `${timedOut.message}; child process tree termination failed: ${error instanceof Error ? error.message : String(error)}`,
                  { cause: error },
                ));
                return;
              }
              terminationTimeout = setTimeout(() => {
                if (settled) return;
                try {
                  terminateOwnedProcessTree(child, "SIGKILL");
                } catch (error) {
                  settled = true;
                  clearTimers();
                  reject(new Error(
                    `${timedOut.message}; forced child process tree termination failed: ${error instanceof Error ? error.message : String(error)}`,
                    { cause: error },
                  ));
                  return;
                }
                forceTimeout = setTimeout(() => {
                  if (settled) return;
                  settled = true;
                  clearTimers();
                  reject(new Error(`${timedOut.message}; the child process did not exit after forced termination`));
                }, 2_000);
              }, 5_000);
            }, options.timeoutMs)
          : null;
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          clearTimers();
          reject(timedOut
            ? new Error(`${timedOut.message}; termination failed: ${error.message}`, { cause: error })
            : error);
        });
        child.once("exit", (code, signal) => {
          if (settled) return;
          clearTimers();
          // Keep the pre-existing timeout cleanup at exit, never move native
          // signalling to close or to the output-drain deadline.
          if (timedOut) {
            try {
              terminateOwnedProcessTree(child, "SIGKILL");
            } catch (error) {
              exitCleanupError = new Error(
                `${timedOut.message}; final process-group cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
              );
            }
          }
          closeWaitTimeout = setTimeout(() => {
            if (settled) return;
            settled = true; clearTimers();
            reject(exitCleanupError || timedOut || new Error(`${name} output close was not observed after exit`));
          }, RUNTIME_CLOSE_WAIT_MS);
        });
        child.once("close", (code, signal) => {
          closure.closed = true;
          if (!closure.failure && !timedOut) {
            runtimeOperationClosures.delete(this);
            if (this.activeChild === child) this.activeChild = null;
          }
          if (settled) return;
          settled = true;
          clearTimers();
          if (timedOut) { reject(exitCleanupError || timedOut); return; }
          if (pipeErrors.length > 0) {
            reject(new Error(pipeErrors.join("; ")));
            return;
          }
          resolve({
            code: code ?? 1,
            signal,
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
          });
        });
      });
      if (result.code !== 0) {
        const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
        throw new Error(detail);
      }
      this.logger.info("runtime.operation_completed", { name });
      this.publishOperation?.({ name, status: "completed", message: options.successMessage || "Completed" });
      return result;
    } catch (error) {
      const pendingClosure = runtimeOperationClosures.get(this);
      if (pendingClosure && !pendingClosure.failure) pendingClosure.failure = error;
      const message = redactText(error instanceof Error ? error.message : String(error));
      const reportFailures = [];
      try {
        this.logger.error("runtime.operation_failed", { name, message });
      } catch (reportError) {
        reportFailures.push(reportError);
      }
      try {
        this.publishOperation?.({ name, status: "failed", message });
      } catch (reportError) {
        reportFailures.push(reportError);
      }
      // Reporting cannot replace the primary failure or release its exclusion.
      // Keep the public message redacted; preserve raw errors in the cause graph.
      if (reportFailures.length > 0) {
        throw new AggregateError([error, ...reportFailures], message, { cause: error });
      }
      throw new Error(message, { cause: error });
    } finally {
      this.active = null;
    }
  }

  async doctor() {
    try {
      const result = await this.run("doctor", ["doctor", "--json"], {
        message: "Checking runtime",
        timeoutMs: 75_000,
      });
      return JSON.parse(result.stdout);
    } catch (error) {
      return {
        ok: false,
        checks: [{ id: "runtime", status: "error", message: error instanceof Error ? error.message : String(error) }],
      };
    }
  }

  async bridgeStatus(operationName = "bridge-status") {
    const result = await this.run(operationName, ["route", "status"], {
      embedded: true,
      message: "Checking Codex bridge route",
      successMessage: "Codex bridge route checked",
      timeoutMs: 15_000,
    });
    return parseBridgeRouteResult(result.stdout, { requireInstalled: true });
  }

  async ensureDesktopRouteIsOfficial() {
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    this.lifecycleOperation = "desktop-route-migration";
    try {
      if (!this.codexJournalPath) return { changed: false, installed: false };
      if (pathIdentity(this.codexHome, this.platform) === pathIdentity(this.desktopCodexHome, this.platform)) {
        throw new Error("The isolated Codex CLI home must differ from the Codex Desktop home");
      }
      const desktopConfigPath = path.join(this.desktopCodexHome, "config.toml");
      const isolatedCliConfigPath = path.join(this.codexHome, "config.toml");
      const isolatedJournalClassification = classifyIntegrationJournalFile(this.codexJournalPath, {
        desktopConfigPath,
        isolatedCliConfigPath,
        platform: this.platform,
      });
      if (isolatedJournalClassification !== "absent"
        && isolatedJournalClassification !== "isolated-cli") {
        throw new Error(
          `The isolated CLI integration journal target is ${isolatedJournalClassification}; refusing startup`,
        );
      }
      if (isolatedJournalClassification === "isolated-cli") {
        this.logger.info("desktop_route_migration.isolated_cli_journal_detected", {
          classification: isolatedJournalClassification,
        });
      }
      const legacyDesktopJournalPath = path.join(
        path.dirname(this.codexHome), "codex", "integration-journal.json",
      );
      const desktopEnvironment = {
        CODEX_HOME: this.desktopCodexHome,
        CODEX_CHATGPT_WEB_CODEX_JOURNAL: legacyDesktopJournalPath,
      };
      const statusResult = await this.run("desktop-route-migration", ["route", "status"], {
        embedded: true,
        env: desktopEnvironment,
        message: "Checking the legacy Codex Desktop route",
        successMessage: "Legacy Codex Desktop route checked",
        timeoutMs: 15_000,
      });
      const status = parseBridgeRouteResult(statusResult.stdout, {
        requireInstalled: true,
        allowErrors: true,
      });
      if (!status.installed) return { changed: false, installed: false };
      const classification = classifyIntegrationJournalTarget({
        configPath: status.configPath,
        desktopConfigPath,
        isolatedCliConfigPath,
        platform: this.platform,
      });
      if (classification === "isolated-cli") {
        this.logger.info("desktop_route_migration.isolated_cli_journal_skipped", {
          classification,
        });
        return { changed: false, installed: true, classification };
      }
      if (classification !== "desktop") {
        throw new Error(
          `The legacy integration journal target is ${classification}; refusing Codex Desktop migration`,
        );
      }
      if (Array.isArray(status.errors) && status.errors.length > 0) {
        if (desktopConfigUsesOfficialOpenAi(desktopConfigPath)) {
          this.logger.warn("desktop_route_migration.stale_journal_skipped", {
            classification,
            errorCount: status.errors.length,
          });
          return { changed: false, installed: true, classification, stale: true };
        }
        throw new Error(`Legacy Codex Desktop route is inconsistent: ${status.errors.join("; ")}`);
      }
      try {
        await this.supervisor.stopForSetup("desktop-route-migration");
      } catch (error) {
        // A failed migration drain cannot authorize another lifecycle action.
        if (!runtimeOperationClosures.has(this)) {
          runtimeOperationClosures.set(this, { failure: error });
        }
        throw error;
      }
      await this.run("desktop-route-migration", ["uninstall", "--yes", "--keep-data", "--launcher-control"], {
        embedded: true,
        env: { ...desktopEnvironment, ...this.launcherControlEnvironment() },
        message: "Restoring Codex Desktop to the official OpenAI route",
        successMessage: "Codex Desktop now uses its official OpenAI route",
        timeoutMs: UNINSTALL_TIMEOUT_MS,
      });
      return { changed: true, installed: true, classification };
    } finally {
      this.lifecycleOperation = null;
    }
  }

  async launchCodexCli() {
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    this.lifecycleOperation = "codex-cli-launch";
    try {
      const route = await this.bridgeStatus("codex-cli-launch");
      if (!route.installed || !route.active || route.catalogActive === false) {
        throw new Error("Install and enable the isolated WebGPT CLI before opening it");
      }
      try {
        const runtime = await this.supervisor.startIfConfigured();
        if (runtime.status !== "ready") {
          throw new Error(`Local runtime is ${runtime.status}${runtime.detail ? `: ${runtime.detail}` : ""}`);
        }
      } catch (error) {
        // Failed startup cannot authorize a later lifecycle action after unlock.
        if (!runtimeOperationClosures.has(this)) {
          runtimeOperationClosures.set(this, { failure: error });
        }
        throw error;
      }
      if (!this.codexExecutablePath) throw new Error("Managed Codex executable authority is not configured");
      const codexAuthority = this.codexAuthorityVerifier(this.codexExecutablePath);
      return await this.launchCodexCliProcess({
        codexExe: codexAuthority.executable,
        codexHome: this.codexHome,
        cwd: os.homedir(),
        platform: this.platform,
      });
    } finally {
      this.lifecycleOperation = null;
    }
  }

  async restoreBridgeRouteWithinOperation(operationName) {
    const current = await this.bridgeStatus(operationName);
    if (!current.installed || !current.active) return current;
    const disconnected = await this.run(operationName, ["route", "disconnect"], {
      embedded: true,
      message: "Restoring the previous Codex route",
      successMessage: "Previous Codex route restored",
      timeoutMs: 15_000,
    });
    return {
      ...parseBridgeRouteResult(disconnected.stdout, { expectedActive: false }),
      installed: true,
    };
  }

  async restoreBridgeRoute(operationName = "bridge-route-restore") {
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    this.lifecycleOperation = operationName;
    try {
      return await this.restoreBridgeRouteWithinOperation(operationName);
    } finally {
      this.lifecycleOperation = null;
    }
  }

  async setBridgeEnabled(enabled) {
    const desired = enabled === true;
    const name = desired ? "bridge-connect" : "bridge-disconnect";
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    this.lifecycleOperation = name;
    try {
      const current = await this.bridgeStatus(name);
      if (!current.installed) throw new Error("Install the Codex integration before changing the bridge route");
      if (desired) {
        try {
          const runtime = await this.supervisor.startIfConfigured();
          if (runtime.status !== "ready") {
            throw new Error(`Local runtime is ${runtime.status}${runtime.detail ? `: ${runtime.detail}` : ""}`);
          }
        } catch (error) {
          // A failed prerequisite start cannot authorize another lifecycle action.
          if (!runtimeOperationClosures.has(this)) {
            runtimeOperationClosures.set(this, { failure: error });
          }
          throw error;
        }
        if (current.active && current.catalogActive !== false) return current;
        try {
          const connected = await this.run(name, ["route", "connect"], {
            embedded: true,
            message: "Connecting Codex to the launcher",
            successMessage: "Codex bridge connected",
            timeoutMs: 15_000,
          });
          return parseBridgeRouteResult(connected.stdout, { expectedActive: true });
        } catch (error) {
          // An unproved connect cannot authorize a compensating service stop.
          if (runtimeOperationClosures.has(this)) throw error;
          try {
            await this.supervisor.stopForSetup("bridge-connect-failure-cleanup");
          } catch (cleanupError) {
            const failure = new AggregateError([error, cleanupError],
              `${error instanceof Error ? error.message : String(error)}; stopping the unused runtime also failed:`
              + ` ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
              { cause: error });
            // Failed compensation does not prove the runtime is safely stopped.
            if (!runtimeOperationClosures.has(this)) {
              runtimeOperationClosures.set(this, { failure });
            }
            throw failure;
          }
          throw error;
        }
      }

      try {
        await this.supervisor.stopForSetup("bridge-disconnect");
      } catch (error) {
        // A failed prerequisite stop does not prove a settled runtime.
        if (!runtimeOperationClosures.has(this)) {
          runtimeOperationClosures.set(this, { failure: error });
        }
        throw error;
      }
      if (!current.active) return current;
      try {
        const disconnected = await this.run(name, ["route", "disconnect"], {
          embedded: true,
          message: "Restoring the previous Codex route",
          successMessage: "Codex bridge disconnected",
          timeoutMs: 15_000,
        });
        return parseBridgeRouteResult(disconnected.stdout, { expectedActive: false });
      } catch (error) {
        // An unproved disconnect cannot authorize a compensating service start.
        if (runtimeOperationClosures.has(this)) throw error;
        try {
          const runtime = await this.supervisor.startIfConfigured();
          if (runtime.status !== "ready") {
            throw new Error(`runtime recovery returned ${runtime.status}${runtime.detail ? `: ${runtime.detail}` : ""}`);
          }
        } catch (recoveryError) {
          const failure = new AggregateError([error, recoveryError],
            `${error instanceof Error ? error.message : String(error)}; restoring the previous runtime also failed:`
            + ` ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
            { cause: error });
          // A failed recovery remains unproved after the disconnect operation returns.
          if (!runtimeOperationClosures.has(this)) {
            runtimeOperationClosures.set(this, { failure });
          }
          throw failure;
        }
        throw error;
      }
    } finally {
      this.lifecycleOperation = null;
    }
  }

  mcpConnectorName() {
    const config = this.supervisor.readConfig();
    if (!config || config.mode !== "full") {
      throw new Error("The native MCP runtime is not configured");
    }
    if (typeof config.appName !== "string" || !config.appName.trim() || config.appName.length > 80) {
      throw new Error("The configured ChatGPT connector name is invalid");
    }
    return config.appName.trim();
  }

  cancelBrowserTurns() {
    return this.run("cancel-browser-turns", ["service", "cancel-turns"], {
      message: "Cancelling retained browser turns",
      successMessage: "Retained browser turns cancelled",
      timeoutMs: 15_000,
    });
  }

  async uninstallIntegration() {
    const name = "uninstall-integration";
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    const previousRuntime = this.runtimeConfigSnapshot();
    this.lifecycleOperation = name;
    try {
      try {
        if (previousRuntime.owner === "external") this.supervisor.prepareExternalMigration();
        else await this.supervisor.stopForSetup("uninstall-integration");
      } catch (error) {
        try {
          await this.restoreBridgeRouteWithinOperation(name);
        } catch (routeError) {
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}; restoring the previous Codex route also failed:`
            + ` ${routeError instanceof Error ? routeError.message : String(routeError)}`,
          );
        }
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; the previous Codex route was restored,`
          + " but launcher runtime cleanup did not complete",
        );
      }
      try {
        return await this.run(name, ["uninstall", "--yes", "--launcher-control"], {
          embedded: true,
          env: this.launcherControlEnvironment(),
          message: "Restoring the previous Codex route",
          successMessage: "智罗盘AI integration removed",
          timeoutMs: UNINSTALL_TIMEOUT_MS,
        });
      } catch (error) {
        try {
          await this.restoreBridgeRouteWithinOperation(name);
        } catch (routeError) {
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}; restoring the previous Codex route also failed:`
            + ` ${routeError instanceof Error ? routeError.message : String(routeError)}`,
          );
        }
        throw error;
      }
    } finally {
      this.lifecycleOperation = null;
    }
  }

  async setupCore() {
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    if (this.codexExecutablePath) this.codexAuthorityVerifier(this.codexExecutablePath);
    const existing = this.runtimeConfigSnapshot();
    const mode = existing.mode;
    const args = [
      "setup",
      mode === "full" ? "--full" : "--browser-only",
      "--browser-host-descriptor",
      this.browserDescriptorPath,
      "--acknowledge-unofficial",
      "--restart-service",
    ];
    const providerPortRaw = process.env.CODEX_WEB_GPT_PROVIDER_PORT?.trim();
    if (providerPortRaw) {
      const port = Number(providerPortRaw);
      if (!/^\d+$/.test(providerPortRaw) || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error("CODEX_WEB_GPT_PROVIDER_PORT must be a decimal integer between 1 and 65535");
      }
      const workbenchPort = Number(process.env.CODEX_WEB_GPT_WORKBENCH_PORT?.trim() || "17842");
      if (!Number.isInteger(workbenchPort) || workbenchPort < 1 || workbenchPort > 65_535) {
        throw new Error("CODEX_WEB_GPT_WORKBENCH_PORT must be an integer between 1 and 65535");
      }
      if (port === workbenchPort) throw new Error("Provider port must differ from Workbench port");
      if (existing.config && existing.config.port !== port) {
        throw new Error("CODEX_WEB_GPT_PROVIDER_PORT conflicts with the existing configured Provider port");
      }
      args.push("--port", String(port));
    }
    const result = await this.runSetup("core-setup", args, {
      message: "Installing ChatGPT Web models into Codex",
      successMessage: "Codex integration installed",
      timeoutMs: CORE_SETUP_TIMEOUT_MS,
    });
    return { ...result, mode };
  }

  async upgradeManagedRuntime() {
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    const disableUpgrade = process.env.CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE?.trim();
    if (disableUpgrade && disableUpgrade !== "0" && disableUpgrade !== "1") {
      const error = new Error("CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE must be 0 or 1");
      error.code = "runtime_upgrade_policy_denied";
      throw error;
    }
    if (this.codexExecutablePath) this.codexAuthorityVerifier(this.codexExecutablePath);
    const existing = this.runtimeConfigSnapshot();
    const currentVersion = this.app.getVersion();
    if (existing.owner !== "launcher" || existing.config?.releaseVersion === currentVersion) {
      return { updated: false };
    }
    if (disableUpgrade === "1") {
      const error = new Error("Runtime upgrade is disabled by CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE; use a matching runtime configuration");
      error.code = "runtime_upgrade_policy_denied";
      throw error;
    }
    const route = await this.bridgeStatus("runtime-upgrade-route");
    const args = [
      "setup",
      existing.mode === "full" ? "--full" : "--browser-only",
      "--browser-host-descriptor",
      this.browserDescriptorPath,
      "--acknowledge-unofficial",
      "--restart-service",
    ];
    const result = await this.runSetup("runtime-upgrade", args, {
      message: `Upgrading launcher runtime from ${existing.config.releaseVersion} to ${currentVersion}`,
      successMessage: `Launcher runtime upgraded to ${currentVersion}`,
      timeoutMs: existing.mode === "full" ? MCP_SETUP_TIMEOUT_MS : CORE_SETUP_TIMEOUT_MS,
    });
    if (route.installed && !route.active) await this.setBridgeEnabled(false);
    const bridgeEnabled = route.installed ? route.active : true;
    return {
      updated: true,
      mode: existing.mode,
      bridgeEnabled,
      fromVersion: existing.config.releaseVersion,
      toVersion: currentVersion,
      stdout: result.stdout,
    };
  }

  setupMcp({ tunnelId = "", runtimeKey = "", replace = false } = {}) {
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    const reuseSavedCredentials = replace !== true && this.mcpCredentialsConfigured();
    if (!reuseSavedCredentials && !/^tunnel_[a-f0-9]{32}$/.test(tunnelId)) {
      throw new Error("Tunnel ID must be tunnel_ followed by 32 lowercase hexadecimal characters");
    }
    if (!reuseSavedCredentials && (typeof runtimeKey !== "string" || runtimeKey.trim().length < 20)) {
      throw new Error("A Tunnels Read + Use runtime key is required");
    }
    const args = [
      "setup",
      "--full",
      "--browser-host-descriptor",
      this.browserDescriptorPath,
    ];
    if (reuseSavedCredentials) {
      args.push("--acknowledge-unofficial", "--restart-service");
      return this.runSetup("mcp-setup", args, {
        message: "Reconnecting the native Codex harness with saved tunnel credentials",
        successMessage: "Local MCP tools are ready",
        timeoutMs: MCP_SETUP_TIMEOUT_MS,
      });
    }
    const secretsDir = path.join(this.app.getPath("userData"), "secrets");
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(secretsDir, 0o700); } catch {}
    const keyPath = path.join(secretsDir, `runtime-key-${randomBytes(16).toString("hex")}.tmp`);
    fs.writeFileSync(keyPath, runtimeKey.trim(), { flag: "wx", mode: 0o600 });
    args.push(
      "--tunnel-id",
      tunnelId,
      "--runtime-key-file",
      keyPath,
      "--acknowledge-unofficial",
      "--restart-service",
    );
    return this.runSetup("mcp-setup", args, {
      message: "Connecting the native Codex harness",
      successMessage: "Local MCP tools are ready",
      timeoutMs: MCP_SETUP_TIMEOUT_MS,
    }).then((result) => {
      fs.rmSync(keyPath, { force: true });
      return result;
    }, (error) => {
      // Rejection is not a release receipt. Late close must not authorize
      // cleanup here either: an unknown operation remains quarantined.
      if (runtimeOperationClosures.has(this)) throw error;
      try {
        fs.rmSync(keyPath, { force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError],
          "MCP setup failed and temporary credential cleanup failed", { cause: error });
      }
      throw error;
    });
  }

  async runSetup(name, args, options) {
    if (this.currentOperation()) throw new Error(`Another launcher operation is active: ${this.currentOperation()}`);
    const previousRuntime = this.runtimeConfigSnapshot();
    const checkpoint = this.captureSetupCheckpoint(previousRuntime);
    this.lifecycleOperation = name;
    let setupCommandStarted = false;
    let runtimeStartAttempted = false;
    try {
      if (previousRuntime.owner === "external") this.supervisor.prepareExternalMigration();
      else await this.supervisor.stopForSetup(`setup:${name}`);
      setupCommandStarted = true;
      const result = await this.run(name, args, options);
      runtimeStartAttempted = true;
      const runtime = await this.supervisor.startIfConfigured();
      if (runtime.status !== "ready") {
        throw new Error(`Setup completed, but the launcher-owned runtime is ${runtime.status}: ${runtime.detail || "not ready"}`);
      }
      return result;
    } catch (error) {
      // A refused pre-setup stop/migration cannot authorize rollback or recovery.
      if (!setupCommandStarted) {
        // Failed drain/migration is not a release receipt for the next setup.
        if (!runtimeOperationClosures.has(this)) {
          runtimeOperationClosures.set(this, { failure: error });
        }
        throw error;
      }
      // Output/termination uncertainty cannot authorize file rollback or a new
      // service. Preserve the exact run failure and its private exclusion.
      if (runtimeOperationClosures.has(this)) throw error;
      // Failed startup may have left a live runtime or an unsettled cleanup.
      // Neither rollback nor another stop/start is authorized by that failure.
      if (previousRuntime.configured && runtimeStartAttempted) {
        runtimeOperationClosures.set(this, { failure: error });
        throw error;
      }
      const primary = error instanceof Error ? error.message : String(error);
      const failures = [];
      let rolledBack = false;
      let rollbackFailure;
      let checkpointChanged = false;
      if (!previousRuntime.configured && setupCommandStarted) {
        try {
          rolledBack = await this.rollbackFirstSetup(checkpoint);
        } catch (caught) {
          rollbackFailure = { error: caught };
          failures.push(
            `first-time setup rollback failed: ${caught instanceof Error ? caught.message : String(caught)}`,
          );
        }
      }
      if (previousRuntime.configured && checkpoint) {
        try {
          checkpointChanged = this.setupCheckpointChanged(checkpoint);
        } catch (caught) {
          checkpointChanged = true;
          failures.push(
            `checking the setup checkpoint failed: ${caught instanceof Error ? caught.message : String(caught)}`,
          );
        }
        try {
          this.restoreSetupCheckpoint(checkpoint);
        } catch (caught) {
          rollbackFailure = { error: caught };
          failures.push(caught instanceof Error ? caught.message : String(caught));
        }
      }
      let recoveryFailure;
      if (!rollbackFailure) {
        try {
          await this.restorePreviousRuntime(previousRuntime, name, {
            repairExternal: previousRuntime.owner === "external" && checkpointChanged,
          });
        } catch (caught) {
          recoveryFailure = { error: caught };
        }
      }
      if (recoveryFailure) {
        const recoveryError = recoveryFailure.error;
        failures.push(
          `restoring the previous launcher runtime failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
        );
      }
      const message = [
        primary,
        ...(rolledBack ? ["incomplete first-time setup was rolled back"] : []),
        ...failures,
      ].join("; ");
      const compensationFailure = rollbackFailure || recoveryFailure;
      const failure = compensationFailure
        ? new AggregateError([error, compensationFailure.error], message, { cause: error })
        : new Error(message);
      // Failed compensation remains unproved after the lifecycle operation returns.
      // Preserve an existing command closure and its retained child, if present.
      if (compensationFailure && !runtimeOperationClosures.has(this)) {
        runtimeOperationClosures.set(this, { failure });
      }
      this.publishOperation?.({ name, status: "failed", message });
      throw failure;
    } finally {
      this.lifecycleOperation = null;
    }
  }
}

module.exports = {
  RuntimeHost,
  classifyIntegrationJournalTarget,
  classifyIntegrationJournalFile,
  desktopConfigUsesOfficialOpenAi,
};

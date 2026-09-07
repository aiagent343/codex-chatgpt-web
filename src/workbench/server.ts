import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MaintenanceProgressTransitionError, WorkbenchDatabase } from "./database";
import { importCodexHistory } from "./importer";
import { ProcessCodexRunner } from "./codex-runner";
import { ProcessAppServerCodexRunner } from "./app-server-execution";
import { redactWorkbenchText, WorkbenchLogger } from "./logging";
import { ConversationManager, WORKBENCH_LIMITS, WorkbenchError } from "./manager";
import { isolatedCodexHome, WORKBENCH_HOST, WORKBENCH_PORT, workbenchDataDir } from "./paths";
import {
  MAINTENANCE_RUN_STATUSES,
  type CodexRunner,
  type MaintenanceProgressInput,
  type MaintenanceRunStatus,
  type MessageRecord,
  type WorkbenchHealth,
} from "./types";
import { VERSION } from "../version";
import { CHATGPT_WEB_MODEL_ROUTES } from "../chatgpt-web-models";
import { ArtifactService } from "./artifacts";
import { MissionJournalFlusher } from "./mission/journal";
import { MissionRecoveryCoordinator } from "./mission/recovery";
import { createAppServerPrimaryRuntimePort, createExecPrimaryRuntimePort } from "./runtime/codex-runtime-port";
import { DurableWorkTurnCoordinator } from "./runtime/durable-work-turn";
import { MissionRepository } from "./mission/repository";
import { installPostToolRecoveryCoordinator, phase3RuntimeInstanceId, PostToolRecoveryCoordinator } from "./mission/post-tool-recovery";
import { existingAbsoluteDirectory, resolveNewConversationCwd } from "./cwd";
import { resolveWindowsKnownFolderAsync } from "./known-folders";
import { AutonomousModeController, autonomousEngineerModeEnabled } from "./autonomous/controller";
import { AttachmentError, AttachmentService, MAX_ATTACHMENT_BYTES } from "./attachments";
import {
  ApprovalLifecycleError,
  ApprovalLifecycleService,
  AppServerApprovalBridge,
  type ApprovalResponseEnvelope,
} from "./mission/approval";

const MAX_JSON_BODY_BYTES = 128 * 1024;
const SESSION_COOKIE = "cww_session";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function artifactContentDisposition(disposition: "attachment" | "inline", filename: string): string {
  const cleaned = filename
    .replace(/[\\/]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 200);
  const safeFilename = cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "artifact";
  return `${disposition}; filename*=UTF-8''${encodeURIComponent(safeFilename)}`;
}
const NEW_CONVERSATION_CWD_KEY = "new_conversation_cwd";
const MAINTENANCE_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;

export interface WorkbenchServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  databasePath?: string;
  codexHome?: string;
  assetDir?: string;
  manager?: ConversationManager;
  database?: WorkbenchDatabase;
  logger?: WorkbenchLogger;
  runner?: CodexRunner;
  artifactService?: ArtifactService;
  attachmentService?: AttachmentService;
  defaultCwd?: string;
  homeDirectory?: string;
  autonomousEngineerMode?: boolean;
  turnAdmissionCheck?: () => {
    ready: boolean;
    code?: string;
    message?: string;
  } | Promise<{
    ready: boolean;
    code?: string;
    message?: string;
  }>;
  approvalResponseDispatcher?: (message: ApprovalResponseEnvelope) => void | Promise<void>;
}

export interface WorkbenchServerHandle {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly database: WorkbenchDatabase;
  readonly manager: ConversationManager;
  readonly artifacts: ArtifactService;
  readonly attachments: AttachmentService;
  readonly approvals: ApprovalLifecycleService;
  health(): WorkbenchHealth;
  stop(): Promise<void>;
}

function equalSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseCookies(req: Request): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

function securityHeaders(contentType?: string): Headers {
  const headers = new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
  });
  if (contentType) headers.set("content-type", contentType);
  return headers;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: securityHeaders("application/json; charset=utf-8"),
  });
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) {
    throw new WorkbenchError("Request body is too large", 413, "body_too_large");
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > MAX_JSON_BODY_BYTES) {
    throw new WorkbenchError("Request body is too large", 413, "body_too_large");
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new WorkbenchError("Request body must be a JSON object", 400, "invalid_json");
  }
}

function assetDirectory(explicit?: string): string {
  if (explicit) return explicit;
  const source = join(import.meta.dir, "web");
  if (existsSync(join(source, "index.html"))) return source;
  const bundled = join(import.meta.dir, "workbench");
  if (existsSync(join(bundled, "index.html"))) return bundled;
  throw new Error("Workbench web assets are missing from this runtime");
}

function publicMessage(message: MessageRecord): MessageRecord {
  const metadata = Object.fromEntries(Object.entries(message.metadata).filter(([key]) =>
    !/authorization|cookie|token|secret|api.?key/i.test(key)));
  return { ...message, content: redactWorkbenchText(message.content, 2 * 1024 * 1024), metadata };
}

function requestConversationId(pathname: string, suffix = ""): string | null {
  const pattern = suffix
    ? new RegExp(`^/api/conversations/([^/]+)/${suffix}$`)
    : /^\/api\/conversations\/([^/]+)$/;
  const match = pattern.exec(pathname);
  const id = match?.[1] ?? null;
  return id && UUID_PATTERN.test(id) ? id : null;
}

function requestArtifactIds(pathname: string, action: "download" | "open" | "reveal"): { conversationId: string; artifactId: string } | null {
  const match = new RegExp(`^/api/conversations/([^/]+)/artifacts/([^/]+)/${action}$`).exec(pathname);
  if (!match || !UUID_PATTERN.test(match[1]!) || !UUID_PATTERN.test(match[2]!)) return null;
  return { conversationId: match[1]!, artifactId: match[2]! };
}

function requestOwnedArtifactIds(pathname: string): { conversationId: string; artifactId: string } | null {
  const match = /^\/api\/conversations\/([^/]+)\/artifacts\/([^/]+)$/.exec(pathname);
  if (!match || !UUID_PATTERN.test(match[1]!) || !UUID_PATTERN.test(match[2]!)) return null;
  return { conversationId: match[1]!, artifactId: match[2]! };
}

function requestAttachmentIds(pathname: string): { conversationId: string; attachmentId: string } | null {
  const match = /^\/api\/conversations\/([^/]+)\/attachments\/([^/]+)$/.exec(pathname);
  if (!match || !UUID_PATTERN.test(match[1]!) || !UUID_PATTERN.test(match[2]!)) return null;
  return { conversationId: match[1]!, attachmentId: match[2]! };
}

function requestApprovalConversationId(pathname: string): string | null {
  const match = /^\/api\/conversations\/([^/]+)\/approvals$/.exec(pathname);
  return match && UUID_PATTERN.test(match[1]!) ? match[1]! : null;
}

function requestApprovalDecisionIds(pathname: string): { conversationId: string; approvalId: string } | null {
  const match = /^\/api\/conversations\/([^/]+)\/approvals\/([^/]+)\/decisions$/.exec(pathname);
  if (!match || !UUID_PATTERN.test(match[1]!) || !/^approval-[0-9a-f]{32}$/.test(match[2]!)) return null;
  return { conversationId: match[1]!, approvalId: match[2]! };
}

function maintenanceProgressInput(body: Record<string, unknown>): MaintenanceProgressInput {
  const requiredString = (key: string, maximum: number): string => {
    const value = body[key];
    if (typeof value !== "string" || !value.trim() || value.length > maximum) {
      throw new WorkbenchError(`${key} must be a non-empty string of at most ${maximum} characters`, 400,
        "invalid_maintenance_progress");
    }
    return redactWorkbenchText(value.trim(), maximum);
  };
  const optionalString = (key: string, maximum: number): string | null => {
    const value = body[key];
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || value.length > maximum) {
      throw new WorkbenchError(`${key} must be a string of at most ${maximum} characters`, 400,
        "invalid_maintenance_progress");
    }
    return redactWorkbenchText(value.trim(), maximum) || null;
  };
  const runId = requiredString("runId", 128);
  const eventKey = requiredString("eventKey", 128);
  if (!MAINTENANCE_ID_PATTERN.test(runId) || !MAINTENANCE_ID_PATTERN.test(eventKey)) {
    throw new WorkbenchError("runId and eventKey contain unsupported characters", 400, "invalid_maintenance_progress");
  }
  const status = body.status;
  if (typeof status !== "string" || !MAINTENANCE_RUN_STATUSES.includes(status as MaintenanceRunStatus)) {
    throw new WorkbenchError("status is not a supported maintenance state", 400, "invalid_maintenance_progress");
  }
  const sourceCommit = optionalString("sourceCommit", 64);
  if (sourceCommit && !/^[0-9a-f]{7,64}$/i.test(sourceCommit)) {
    throw new WorkbenchError("sourceCommit must be a git object id", 400, "invalid_maintenance_progress");
  }
  const buildId = optionalString("buildId", 64);
  if (buildId && !/^[0-9a-f]{64}$/i.test(buildId)) {
    throw new WorkbenchError("buildId must be a SHA-256 value", 400, "invalid_maintenance_progress");
  }
  const evidenceValue = body.evidence;
  if (evidenceValue !== undefined && (!Array.isArray(evidenceValue) || evidenceValue.length > 32
    || !evidenceValue.every(value => typeof value === "string" && value.length <= 1_000))) {
    throw new WorkbenchError("evidence must contain at most 32 bounded strings", 400, "invalid_maintenance_progress");
  }
  return {
    runId,
    eventKey,
    title: requiredString("title", 160),
    status: status as MaintenanceRunStatus,
    phase: requiredString("phase", 80),
    summary: requiredString("summary", 4_000),
    currentAction: optionalString("currentAction", 2_000),
    blocker: optionalString("blocker", 2_000),
    sourceCommit,
    buildId,
    evidence: (evidenceValue as string[] | undefined)?.map(value => redactWorkbenchText(value.trim(), 1_000)) ?? [],
  };
}

export function launchWorkbench(options: WorkbenchServerOptions = {}): WorkbenchServerHandle {
  const host = options.host ?? WORKBENCH_HOST;
  if (host !== WORKBENCH_HOST) throw new Error("Workbench must bind to 127.0.0.1");
  const requestedPort = options.port ?? WORKBENCH_PORT;
  const dataDir = options.dataDir ?? workbenchDataDir();
  const databasePath = options.databasePath ?? join(dataDir, "workbench.sqlite");
  const database = options.database ?? new WorkbenchDatabase(databasePath);
  const homeDirectory = options.homeDirectory ?? homedir();
  const productDefaultCwd = options.defaultCwd ?? homeDirectory;
  const currentDefaultCwd = () => resolveNewConversationCwd({
    recentCwd: database.getMeta(NEW_CONVERSATION_CWD_KEY),
    productDefaultCwd,
    homeDirectory,
  }).cwd;
  const logger = options.logger ?? new WorkbenchLogger(join(dataDir, "workbench.log"));
  let stopped = false;
  void resolveWindowsKnownFolderAsync("Desktop").then(result => {
    if (stopped) return;
    logger.write("info", "known_folder.prewarmed", {
      folder: result.name, source: result.source, resolvedAt: result.resolvedAt,
    });
  }).catch(error => {
    if (stopped) return;
    logger.write("warn", "known_folder.prewarm_failed", {
      folder: "Desktop", message: error instanceof Error ? error.message : String(error),
    });
  });
  const artifacts = options.artifactService ?? new ArtifactService(database, join(dataDir, "artifacts"));
  const attachments = options.attachmentService ?? new AttachmentService(database, join(dataDir, "attachments"));
  const missionRepository = new MissionRepository(database);
  const approvals = new ApprovalLifecycleService(database, missionRepository);
  const postToolRecovery = new PostToolRecoveryCoordinator(missionRepository, {
    codexResumeAfterToolOutput: true,
  });
  installPostToolRecoveryCoordinator(postToolRecovery);
  const appServerRunner = options.runner ? null : new ProcessAppServerCodexRunner({
    codexHome: options.codexHome ?? isolatedCodexHome(),
    repository: missionRepository,
    postToolRecovery,
  });
  if (appServerRunner) {
    appServerRunner.installApprovalBridge(new AppServerApprovalBridge(approvals, {
      send: message => appServerRunner.sendApprovalResponse(message),
    }, request => appServerRunner.resolveApprovalLineage(request)));
  }
  const execRunner = options.runner ?? null;
  const runner = appServerRunner
    ? createAppServerPrimaryRuntimePort(appServerRunner)
    : createExecPrimaryRuntimePort({ execRunner: execRunner! });
  const approvalResponseDispatcher = options.approvalResponseDispatcher
    ?? (appServerRunner ? (message: ApprovalResponseEnvelope) => appServerRunner.sendApprovalResponse(message) : undefined);
  const missionJournal = new MissionJournalFlusher(database, join(dataDir, "mission-recovery.jsonl"));
  const missionRecoveryCoordinator = new MissionRecoveryCoordinator(missionRepository, missionJournal, {
    instanceId: phase3RuntimeInstanceId, leaseMs: postToolRecovery.leaseMs,
  });
  const autonomousMode = new AutonomousModeController(postToolRecovery,
    options.autonomousEngineerMode ?? autonomousEngineerModeEnabled());
  const durableWorkTurns = new DurableWorkTurnCoordinator(database.sqlite, missionRepository);
  const workTurnStartupRecovery = durableWorkTurns.recoverOnStartup();
  logger.write(workTurnStartupRecovery.hardBlocked.length > 0 ? "error" : "info",
    "work_turn.startup_recovery_completed", { ...workTurnStartupRecovery });
  const manager = options.manager ?? new ConversationManager(database, runner, logger, artifacts, postToolRecovery,
    missionRecoveryCoordinator, autonomousMode, undefined, undefined, durableWorkTurns);
  manager.installAttachmentService(attachments);
  const resumePhase4IfDurable = (missionId: string, recoveryReason: string): boolean => {
    const assessment = durableWorkTurns.assessAutomaticMissionRecovery(missionId);
    if (!assessment.allowed) {
      postToolRecovery.blockUnsafeAutomaticRecovery(missionId, assessment.reason);
      logger.write("error", "mission.automatic_recovery_blocked_by_work_turn_gate", {
        missionId, recoveryReason, reason: assessment.reason, blindReplayAllowed: false,
      });
      return false;
    }
    return manager.resumePhase4Mission(missionId, recoveryReason);
  };
  const missionRecovery = missionRecoveryCoordinator.scan();
  logger.write("info", "mission.recovery_scan_completed", {
    instanceId: missionRecovery.instanceId,
    plans: missionRecovery.plans.length,
    skippedLiveLeases: missionRecovery.skippedLiveLeases.length,
    journalAppended: missionRecovery.journal.appendedRecords,
    journalTruncatedBytes: missionRecovery.journal.truncatedBytes,
    journalPending: missionRecovery.journal.pendingRecords,
  });
  const missionJournalTimer = setInterval(() => {
    try {
      const result = missionJournal.flush();
      if (result.appendedRecords || result.truncatedBytes) logger.write("info", "mission.journal_flushed", { ...result });
    } catch (error) {
      logger.write("error", "mission.journal_flush_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }, 1_000);
  missionJournalTimer.unref?.();
  const missionLeaseTimer = setInterval(() => {
    missionRecoveryCoordinator.renewHeartbeat();
    try {
      const periodic = missionRecoveryCoordinator.scan();
      for (const plan of periodic.plans) {
        const retryableAllPrepared = plan.retryableOperations.every(id =>
          missionRepository.getOperation(id)?.status === "PREPARED");
        if (plan.recommendedAction !== "RESUME_SAFE" || (plan.retryableOperations.length > 0 && !retryableAllPrepared)
          || plan.verifyRequiredOperations.length > 0 || plan.unknownOperations.length > 0) continue;
        if (manager.activeTurnCount() === 0) {
          if (plan.fromStatus === "VERIFYING") manager.resumeVerification(plan.missionId);
          else resumePhase4IfDurable(plan.missionId, plan.failureDomain ?? "LEASE_EXPIRED");
        }
      }
    } catch (error) {
      logger.write("error", "mission.periodic_recovery_scan_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }, 20_000);
  missionLeaseTimer.unref?.();
  const approvalTimer = setInterval(() => {
    try {
      const expired = approvals.expireDue();
      if (approvalResponseDispatcher) {
        for (const approval of expired) {
          approvals.prepareResponseDelivery(approval.id, approval.conversationId);
          void Promise.resolve(approvalResponseDispatcher(
            approvals.responseEnvelope(approval.id, approval.conversationId)))
            .then(() => approvals.markResponseSent(approval.id, approval.conversationId))
            .catch(error => {
              approvals.markResponseUnknown(approval.id, approval.conversationId);
              logger.write("error", "approval.timeout_response_delivery_unknown", {
                approvalId: approval.id,
                conversationId: approval.conversationId,
                message: error instanceof Error ? error.message : String(error),
                blindReplayAllowed: false,
              });
            });
        }
      }
    }
    catch (error) {
      logger.write("error", "approval.expiration_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }, 1_000);
  approvalTimer.unref?.();
  const assets = assetDirectory(options.assetDir);
  const startedAt = Date.now();
  const csrfSecret = randomBytes(32).toString("base64url");
  const sessionSecret = randomBytes(32).toString("base64url");
  let cliError: string | null = null;
  let actualPort = requestedPort;

  const versionedRunner = appServerRunner ?? (execRunner instanceof ProcessCodexRunner ? execRunner : null);
  if (versionedRunner) {
    void versionedRunner.verifyVersion().catch(error => {
      cliError = error instanceof Error ? error.message : String(error);
      logger.write("error", "codex.version_check_failed", { message: cliError });
    });
  }

  const server = Bun.serve({
    hostname: host,
    port: requestedPort,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const expectedHost = `${host}:${actualPort}`;
      if (req.headers.get("host") !== expectedHost) return new Response("Invalid Host", { status: 400 });
      const expectedOrigin = `http://${expectedHost}`;
      const cookies = parseCookies(req);
      const authenticated = typeof cookies[SESSION_COOKIE] === "string"
        && equalSecret(cookies[SESSION_COOKIE]!, sessionSecret);
      const isMutation = !["GET", "HEAD", "OPTIONS"].includes(req.method);
      const apiRequest = url.pathname.startsWith("/api/");
      if (apiRequest && !authenticated) return json({ error: { code: "local_session_required", message: "Open Workbench from its local URL." } }, 401);
      if (isMutation) {
        if (req.headers.get("origin") !== expectedOrigin) {
          return json({ error: { code: "invalid_origin", message: "Cross-origin Workbench requests are not allowed." } }, 403);
        }
        if (!equalSecret(req.headers.get("x-workbench-csrf") ?? "", csrfSecret)) {
          return json({ error: { code: "invalid_csrf", message: "Workbench request validation failed." } }, 403);
        }
      }

      try {
        if (req.method === "GET" && url.pathname === "/healthz") return json(health());
        if (req.method === "GET" && url.pathname === "/") {
          const html = readFileSync(join(assets, "index.html"), "utf8")
            .replaceAll("__WORKBENCH_CSRF__", csrfSecret);
          const headers = securityHeaders("text/html; charset=utf-8");
          headers.set("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
          headers.append("set-cookie", `${SESSION_COOKIE}=${encodeURIComponent(sessionSecret)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
          return new Response(html, { headers });
        }
        if (req.method === "GET" && url.pathname === "/assets/app.js") {
          return new Response(readFileSync(join(assets, "app.js")), { headers: securityHeaders("text/javascript; charset=utf-8") });
        }
        if (req.method === "GET" && url.pathname === "/assets/tool-view.js") {
          return new Response(readFileSync(join(assets, "tool-view.js")), { headers: securityHeaders("text/javascript; charset=utf-8") });
        }
        if (req.method === "GET" && url.pathname === "/assets/mission-state.js") {
          return new Response(readFileSync(join(assets, "mission-state.js")), { headers: securityHeaders("text/javascript; charset=utf-8") });
        }
        if (req.method === "GET" && url.pathname === "/assets/approval-state.js") {
          return new Response(readFileSync(join(assets, "approval-state.js")), { headers: securityHeaders("text/javascript; charset=utf-8") });
        }
        if (req.method === "GET" && url.pathname === "/assets/styles.css") {
          return new Response(readFileSync(join(assets, "styles.css")), { headers: securityHeaders("text/css; charset=utf-8") });
        }
        if (req.method === "GET" && url.pathname === "/api/bootstrap") {
          const activeConversationId = manager.activeConversationId();
          return json({
            version: VERSION,
            host,
            port: actualPort,
            defaultCwd: currentDefaultCwd(),
            models: CHATGPT_WEB_MODEL_ROUTES.map(route => ({
              slug: route.slug,
              backendModelId: route.backendModelId,
              displayName: route.displayName,
              defaultEffort: route.codexEffort,
              requiresPro: route.requiresPro,
            })),
            efforts: ["low", "medium", "high", "xhigh", "ultra"],
            limits: WORKBENCH_LIMITS,
            activeConversationId,
            activeMission: activeConversationId ? manager.missionState(activeConversationId) : null,
            activeApprovals: activeConversationId ? approvals.listPublic(activeConversationId) : [],
            autonomousEngineerMode: manager.autonomousEngineerModeEnabled(),
            maintenance: database.latestMaintenanceProgress(),
            health: health(),
          });
        }
        if (req.method === "GET" && url.pathname === "/api/maintenance") {
          return json({ maintenance: database.latestMaintenanceProgress() });
        }
        if (req.method === "POST" && url.pathname === "/api/maintenance/events") {
          let result;
          try {
            result = database.upsertMaintenanceProgress(maintenanceProgressInput(await readJsonBody(req)));
          } catch (error) {
            if (error instanceof MaintenanceProgressTransitionError) {
              throw new WorkbenchError(error.message, 409, "maintenance_run_terminal", {
                runId: error.runId,
                currentStatus: error.currentStatus,
              });
            }
            throw error;
          }
          logger.write("info", result.created ? "maintenance.progress_recorded" : "maintenance.progress_duplicate", {
            runId: result.progress.runId,
            status: result.progress.status,
            phase: result.progress.phase,
            eventCount: result.progress.events.length,
          });
          return json({ maintenance: result.progress, duplicate: !result.created }, result.created ? 201 : 200);
        }
        if (req.method === "GET" && url.pathname === "/api/conversations") {
          const archived = url.searchParams.get("archived") === "true";
          const search = url.searchParams.get("q") ?? undefined;
          return json({ conversations: database.listConversations({ archived, search }).map(conversation => ({
            ...conversation, mission: manager.missionState(conversation.id),
          })) });
        }
        if (req.method === "POST" && url.pathname === "/api/conversations") {
          const body = await readJsonBody(req);
          const explicitCwd = typeof body.cwd === "string" ? body.cwd : undefined;
          const cwdResolution = resolveNewConversationCwd({
            explicitCwd,
            recentCwd: database.getMeta(NEW_CONVERSATION_CWD_KEY),
            productDefaultCwd,
            homeDirectory,
          });
          const conversation = manager.createConversation({
            cwd: cwdResolution.cwd,
            model: typeof body.model === "string" ? body.model : undefined,
            effort: typeof body.effort === "string" ? body.effort : undefined,
            title: typeof body.title === "string" ? body.title : undefined,
          });
          if (body.rememberCwd === true && cwdResolution.source === "explicit") {
            database.setMeta(NEW_CONVERSATION_CWD_KEY, cwdResolution.cwd);
          }
          return json({ conversation, cwdResolution }, 201);
        }
        const conversationId = requestConversationId(url.pathname);
        if (conversationId && req.method === "GET") {
          const conversation = database.getConversation(conversationId);
          if (!conversation) throw new WorkbenchError("Conversation not found", 404, "not_found");
          return json({ conversation, mission: manager.missionState(conversationId),
            cwdExists: existingAbsoluteDirectory(conversation.cwd) !== null,
            messages: database.listMessages(conversationId), artifacts: artifacts.listPublic(conversationId),
            attachments: attachments.listPublic(conversationId), approvals: approvals.listPublic(conversationId) });
        }
        if (conversationId && req.method === "PATCH") {
          const body = await readJsonBody(req);
          const conversation = manager.updateConversation(conversationId, {
            ...(typeof body.title === "string" ? { title: body.title } : {}),
            ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
            ...(typeof body.model === "string" ? { model: body.model } : {}),
            ...(typeof body.effort === "string" ? { effort: body.effort } : {}),
            ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
          });
          if (body.rememberCwd === true && typeof body.cwd === "string") {
            database.setMeta(NEW_CONVERSATION_CWD_KEY, conversation.cwd);
          }
          return json({ conversation });
        }
        if (conversationId && req.method === "DELETE") {
          manager.deleteConversation(conversationId);
          return new Response(null, { status: 204, headers: securityHeaders() });
        }
        const turnConversationId = requestConversationId(url.pathname, "turns");
        if (turnConversationId && req.method === "POST") {
          const body = await readJsonBody(req);
          const admission = await options.turnAdmissionCheck?.();
          if (admission && !admission.ready) {
            throw new WorkbenchError(
              admission.message ?? "Browser ChatGPT is not ready.",
              409,
              admission.code ?? "chatgpt_browser_not_ready",
            );
          }
          const attachmentIds = Array.isArray(body.attachmentIds)
            && body.attachmentIds.every(value => typeof value === "string") ? body.attachmentIds : [];
          if (body.attachmentIds !== undefined && (!Array.isArray(body.attachmentIds)
            || !body.attachmentIds.every(value => typeof value === "string"))) {
            throw new WorkbenchError("attachmentIds must be an array of strings", 400, "invalid_attachment_selection");
          }
          const result = await manager.submitTurn(turnConversationId,
            typeof body.prompt === "string" ? body.prompt : "", attachmentIds);
          return json({ runId: result.runId, userMessage: publicMessage(result.userMessage) }, 202);
        }
        const attachmentConversationId = requestConversationId(url.pathname, "attachments");
        if (attachmentConversationId && req.method === "POST") {
          if (!database.getConversation(attachmentConversationId)) {
            throw new WorkbenchError("Conversation not found", 404, "not_found");
          }
          const declared = Number(req.headers.get("content-length") ?? "0");
          if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES + 256 * 1024) {
            throw new WorkbenchError("Attachment is too large", 413, "attachment_too_large");
          }
          const form = await req.formData();
          const file = form.get("file");
          if (!(file instanceof File)) throw new WorkbenchError("A file field is required", 400, "attachment_required");
          const record = attachments.store({
            conversationId: attachmentConversationId,
            filename: file.name,
            mimeType: file.type,
            bytes: new Uint8Array(await file.arrayBuffer()),
          });
          return json({ attachment: attachments.listPublic(attachmentConversationId).find(item => item.id === record.id) }, 201);
        }
        const attachmentIds = requestAttachmentIds(url.pathname);
        if (attachmentIds && req.method === "DELETE") {
          attachments.removeUnsubmitted(attachmentIds.conversationId, attachmentIds.attachmentId);
          return new Response(null, { status: 204, headers: securityHeaders() });
        }
        const ownedArtifactIds = requestOwnedArtifactIds(url.pathname);
        if (ownedArtifactIds && req.method === "DELETE") {
          try { artifacts.remove(ownedArtifactIds.conversationId, ownedArtifactIds.artifactId); }
          catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes("not found")) throw new WorkbenchError("Artifact not found", 404, "artifact_not_found");
            if (message.includes("cannot be removed")) {
              throw new WorkbenchError(message, 409, "artifact_active");
            }
            throw error;
          }
          return new Response(null, { status: 204, headers: securityHeaders() });
        }
        const stopConversationId = requestConversationId(url.pathname, "stop");
        if (stopConversationId && req.method === "POST") {
          const stoppedTurn = manager.stopTurn(stopConversationId);
          if (!stoppedTurn) throw new WorkbenchError("This conversation has no active turn", 409, "no_active_turn");
          return json({ status: "stopping" }, 202);
        }
        const pauseConversationId = requestConversationId(url.pathname, "mission/pause");
        if (pauseConversationId && req.method === "POST") {
          return json(manager.requestMissionPause(pauseConversationId), 202);
        }
        const resumeConversationId = requestConversationId(url.pathname, "mission/resume");
        if (resumeConversationId && req.method === "POST") {
          return json({ mission: manager.resumePausedMissionForConversation(resumeConversationId) }, 202);
        }
        const approvalConversationId = requestApprovalConversationId(url.pathname);
        if (approvalConversationId && req.method === "GET") {
          if (!database.getConversation(approvalConversationId)) {
            throw new WorkbenchError("Conversation not found", 404, "not_found");
          }
          return json({ approvals: approvals.listPublic(approvalConversationId) });
        }
        const approvalDecisionIds = requestApprovalDecisionIds(url.pathname);
        if (approvalDecisionIds && req.method === "POST") {
          const body = await readJsonBody(req);
          if (typeof body.decision !== "string" || typeof body.expectedVersion !== "number"
            || !Number.isSafeInteger(body.expectedVersion)) {
            throw new WorkbenchError("Approval decision and expectedVersion are required", 400,
              "invalid_approval_decision");
          }
          const decided = approvals.recordDecision({ approvalId: approvalDecisionIds.approvalId,
            conversationId: approvalDecisionIds.conversationId,
            decision: body.decision as "accept" | "decline" | "cancel",
            expectedVersion: body.expectedVersion,
            reason: typeof body.reason === "string" ? body.reason : undefined,
            ...(Object.prototype.hasOwnProperty.call(body, "content") ? { content: body.content } : {}) });
          if (!approvalResponseDispatcher) {
            return json({ approval: decided, delivery: "PENDING", authoritative: false }, 202);
          }
          try {
            approvals.prepareResponseDelivery(approvalDecisionIds.approvalId, approvalDecisionIds.conversationId);
            await approvalResponseDispatcher(
              approvals.responseEnvelope(approvalDecisionIds.approvalId, approvalDecisionIds.conversationId));
            return json({ approval: approvals.markResponseSent(approvalDecisionIds.approvalId,
              approvalDecisionIds.conversationId), delivery: "SENT", authoritative: true });
          } catch (error) {
            const approval = approvals.markResponseUnknown(approvalDecisionIds.approvalId,
              approvalDecisionIds.conversationId);
            logger.write("error", "approval.response_delivery_unknown", { approvalId: approval.id,
              conversationId: approval.conversationId,
              message: error instanceof Error ? error.message : String(error), blindReplayAllowed: false });
            throw new WorkbenchError("Approval response delivery is unknown; it will not be replayed automatically",
              503, "approval_delivery_unknown");
          }
        }
        const eventsConversationId = requestConversationId(url.pathname, "events");
        if (eventsConversationId && req.method === "GET") {
          const after = Math.max(0, Number(url.searchParams.get("after") ?? "0") || 0);
          const encoder = new TextEncoder();
          let unsubscribeMessages = () => {};
          let unsubscribeArtifacts = () => {};
          let unsubscribeApprovals = () => {};
          let heartbeat: ReturnType<typeof setInterval> | undefined;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const send = (event: string, value: unknown, id?: number) => {
                const prefix = id ? `id: ${id}\n` : "";
                controller.enqueue(encoder.encode(`${prefix}event: ${event}\ndata: ${JSON.stringify(value)}\n\n`));
              };
              for (const message of database.listMessages(eventsConversationId, after)) {
                send("message", publicMessage(message), message.seq);
              }
              unsubscribeMessages = manager.subscribe(eventsConversationId, message => {
                send("message", publicMessage(message), message.seq);
                send("mission", manager.missionState(eventsConversationId));
              });
              unsubscribeArtifacts = artifacts.subscribe(eventsConversationId, artifact => {
                send("artifact", artifact);
              });
              unsubscribeApprovals = approvals.subscribe(eventsConversationId, approval => {
                send("approval", approval);
              });
              for (const artifact of artifacts.listPublic(eventsConversationId)) send("artifact", artifact);
              for (const approval of approvals.listPublic(eventsConversationId)) send("approval", approval);
              heartbeat = setInterval(() => {
                send("heartbeat", { at: new Date().toISOString() });
                send("mission", manager.missionState(eventsConversationId));
              }, 15_000);
              send("mission", manager.missionState(eventsConversationId));
              send("ready", { conversationId: eventsConversationId });
            },
            cancel() {
              unsubscribeMessages();
              unsubscribeArtifacts();
              unsubscribeApprovals();
              if (heartbeat) clearInterval(heartbeat);
            },
          });
          const headers = securityHeaders("text/event-stream; charset=utf-8");
          headers.set("connection", "keep-alive");
          return new Response(stream, { headers });
        }
        const downloadArtifact = requestArtifactIds(url.pathname, "download");
        if (downloadArtifact && req.method === "GET") {
          let record;
          try { record = artifacts.requireOwned(downloadArtifact.conversationId, downloadArtifact.artifactId); }
          catch { throw new WorkbenchError("Artifact not found", 404, "artifact_not_found"); }
          let bytes;
          try { bytes = artifacts.fileBytes(record); }
          catch { throw new WorkbenchError("Artifact file is unavailable", 410, "artifact_missing"); }
          const headers = securityHeaders(record.mimeType);
          headers.set("content-length", String(bytes.byteLength));
          headers.set("content-disposition", artifactContentDisposition(record.downloadDisposition, record.filename));
          return new Response(new Blob([bytes as unknown as BlobPart]), { headers });
        }
        const openArtifact = requestArtifactIds(url.pathname, "open");
        const revealArtifact = requestArtifactIds(url.pathname, "reveal");
        if ((openArtifact || revealArtifact) && req.method === "POST") {
          const target = openArtifact ?? revealArtifact!;
          let record;
          try { record = artifacts.requireOwned(target.conversationId, target.artifactId); }
          catch { throw new WorkbenchError("Artifact not found", 404, "artifact_not_found"); }
          try { artifacts.open(record, Boolean(revealArtifact)); }
          catch { throw new WorkbenchError("Artifact file is unavailable", 410, "artifact_missing"); }
          return json({ opened: true, reveal: Boolean(revealArtifact) });
        }
        if (req.method === "POST" && url.pathname === "/api/import") {
          if (manager.activeTurnCount() > 0) throw new WorkbenchError("Stop the active turn before importing history", 409, "turn_active");
          const result = importCodexHistory(database, options.codexHome ?? isolatedCodexHome());
          logger.write("info", "history.imported", result);
          return json(result);
        }
        return new Response("Not found", { status: 404, headers: securityHeaders("text/plain; charset=utf-8") });
      } catch (error) {
        const status = error instanceof WorkbenchError || error instanceof AttachmentError
          || error instanceof ApprovalLifecycleError ? error.status : 500;
        const code = error instanceof WorkbenchError || error instanceof AttachmentError
          || error instanceof ApprovalLifecycleError ? error.code : "internal_error";
        const message = error instanceof Error ? error.message : String(error);
        logger.write(status >= 500 ? "error" : "warn", "http.request_failed", {
          method: req.method,
          path: url.pathname,
          status,
          code,
          message,
        });
        return json({ error: { code, message: error instanceof WorkbenchError
          || error instanceof AttachmentError || error instanceof ApprovalLifecycleError
          ? message : status >= 500 ? "Workbench encountered an internal error." : message,
          ...(error instanceof WorkbenchError && error.details ? { details: error.details } : {}) } }, status);
      }
    },
  });
  actualPort = server.port ?? requestedPort;

  void (async () => {
    for (const plan of missionRecovery.plans) {
      if (plan.recommendedAction !== "RESUME_SAFE"
        || plan.verifyRequiredOperations.length > 0 || plan.unknownOperations.length > 0) continue;
      while (!stopped && manager.activeTurnCount() > 0) await Bun.sleep(100);
      if (stopped) return;
      if (plan.fromStatus === "VERIFYING") manager.resumeVerification(plan.missionId);
      else resumePhase4IfDurable(plan.missionId, plan.failureDomain ?? "WORKBENCH_PROCESS_LOST");
    }
  })();

  function health(): WorkbenchHealth {
    const counts = database.counts();
    const recoveryHealth = missionRepository.recoveryHealth();
    return {
      status: cliError ? "degraded" : "ok",
      service: "codex-web-workbench",
      version: VERSION,
      pid: process.pid,
      port: actualPort,
      uptime: (Date.now() - startedAt) / 1_000,
      activeTurns: manager.activeTurnCount(),
      conversations: counts.conversations,
      messages: counts.messages,
      databasePath: createHash("sha256").update(databasePath).digest("hex").slice(0, 16),
      codexCliVersion: runner.cliVersion,
      codexCliExecutablePath: runner.executable ?? null,
      codexCliExecutableSha256: runner.cliExecutableSha256 ?? null,
      executionAuthority: runner.capabilities().executionAuthority,
      appServerMode: runner.capabilities().appServerMode,
      ...recoveryHealth,
      activeRecoveries: missionRecoveryCoordinator.activeRecoveryCount(),
      ...approvals.health(),
    };
  }

  logger.write("info", "workbench.started", { host, port: actualPort, databaseId: health().databasePath });
  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    database,
    manager,
    artifacts,
    attachments,
    approvals,
    health,
    async stop() {
      if (stopped) return;
      stopped = true;
      installPostToolRecoveryCoordinator(undefined);
      clearInterval(missionJournalTimer);
      clearInterval(missionLeaseTimer);
      clearInterval(approvalTimer);
      const active = manager.activeConversationId();
      if (active) manager.stopTurn(active);
      await server.stop(true);
      try { missionJournal.flush(); } catch (error) {
        logger.write("error", "mission.journal_final_flush_failed", { message: error instanceof Error ? error.message : String(error) });
      }
      let closeError: unknown;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          database.close();
          closeError = undefined;
          break;
        } catch (error) {
          closeError = error;
          if (attempt < 4) await Bun.sleep(25);
        }
      }
      if (closeError) throw closeError;
      logger.write("info", "workbench.stopped", { port: actualPort });
    },
  };
}

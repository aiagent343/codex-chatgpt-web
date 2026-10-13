import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_SERVER_SHADOW_REJECTED_NOTIFICATION_METHODS,
  AppServerShadowHandshake,
  PINNED_APP_SERVER_PROTOCOL,
  PINNED_APP_SERVER_SCHEMA_GENERATOR,
  assertCompleteAppServerShadowNotificationDispositions,
  assertCompleteAppServerShadowCoverage,
  assertPinnedAppServerProtocol,
  auditAppServerShadowNotificationDispositions,
  compareAppServerShadowCoverage,
  verifyPinnedAppServerSchemaFiles,
} from "../src/workbench/app-server-shadow";

const pinnedIdentity = {
  codexVersion: "0.146.1",
  combinedSchemaRawSha256: "076851E5AF9B4A7B1940A73BE3E703BEEBF6D390BB5DC0049C8243B47B3DCDBE",
  combinedSchemaCanonicalSha256: "C0247D23BAF8CF9ABCD7C1150638537C68B7D2C75DDD80158E514D9B4FF26460",
  v2SchemaCanonicalSha256: "0DBB75599E372F1D46ACB5FB31703909ACD5794DE39F6C027A70DEA3DC38D366",
} as const;
const codexExecutableSha256 = "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA";

describe("App Server read-only shadow handshake", () => {
  test("accepts only the exact Codex 0.146.1 protocol identity", () => {
    expect(PINNED_APP_SERVER_PROTOCOL).toEqual(pinnedIdentity);
    expect(assertPinnedAppServerProtocol(pinnedIdentity)).toEqual(pinnedIdentity);
    expect(() => assertPinnedAppServerProtocol({
      ...pinnedIdentity,
      v2SchemaCanonicalSha256: "0".repeat(64),
    })).toThrow("App Server protocol fingerprint mismatch");
  });

  test("emits initialize once and initialized only after a matching valid response", () => {
    const handshake = new AppServerShadowHandshake(pinnedIdentity);
    expect(handshake.state).toBe("READY_TO_INITIALIZE");
    expect(handshake.initialize(41)).toEqual({
      id: 41,
      method: "initialize",
      params: {
        clientInfo: { name: "zhiluopan-read-only-shadow", title: "智罗盘AI Read-only Shadow", version: "0.1.0" },
        capabilities: { experimentalApi: false },
      },
    });
    expect(handshake.state).toBe("AWAITING_INITIALIZE_RESPONSE");
    expect(() => handshake.initialize(42)).toThrow("initialize already sent");

    expect(handshake.acceptInitializeResponse({
      id: 41,
      result: {
        codexHome: "C:\\Users\\PC\\.codex",
        platformFamily: "windows",
        platformOs: "windows",
        userAgent: "codex_cli_rs/0.146.1",
      },
    })).toEqual({ method: "initialized" });
    expect(handshake.state).toBe("INITIALIZED_READ_ONLY");
    expect(handshake.shadowOnly).toBe(true);
    expect(handshake.sideEffectsAllowed).toBe(false);
  });

  test("fails closed on out-of-order, mismatched, malformed, or wrong-version responses", () => {
    const beforeInitialize = new AppServerShadowHandshake(pinnedIdentity);
    expect(() => beforeInitialize.acceptInitializeResponse({ id: 1, result: {} }))
      .toThrow("initialize response arrived out of order");
    expect(beforeInitialize.state).toBe("FAILED_CLOSED");

    const wrongId = new AppServerShadowHandshake(pinnedIdentity);
    wrongId.initialize(7);
    expect(() => wrongId.acceptInitializeResponse({
      id: 8,
      result: { codexHome: "C:\\Codex", platformFamily: "windows", platformOs: "windows", userAgent: "codex_cli_rs/0.146.1" },
    })).toThrow("initialize response id mismatch");
    expect(wrongId.state).toBe("FAILED_CLOSED");

    const wrongVersion = new AppServerShadowHandshake(pinnedIdentity);
    wrongVersion.initialize(9);
    expect(() => wrongVersion.acceptInitializeResponse({
      id: 9,
      result: { codexHome: "C:\\Codex", platformFamily: "windows", platformOs: "windows", userAgent: "codex_cli_rs/0.147.0" },
    })).toThrow("App Server version mismatch");
    expect(wrongVersion.state).toBe("FAILED_CLOSED");
  });

  test("allows only the pinned read-only request surface after initialization", () => {
    const handshake = initializedHandshake();
    expect(handshake.readOnlyRequest(51, "thread/list", { limit: 20 })).toEqual({
      id: 51,
      method: "thread/list",
      params: { limit: 20 },
    });
    expect(handshake.readOnlyRequest(52, "thread/read", { threadId: "thread-1", includeTurns: true }))
      .toMatchObject({ id: 52, method: "thread/read" });
    expect(handshake.readOnlyRequest(53, "model/list", {})).toEqual({ id: 53, method: "model/list", params: {} });
    expect(handshake.readOnlyRequest(54, "fs/watch", { path: "C:\\fixtures", watchId: "watch-1" }))
      .toEqual({ id: 54, method: "fs/watch", params: { path: "C:\\fixtures", watchId: "watch-1" } });

    expect(() => handshake.readOnlyRequest(56, "turn/start", {})).toThrow("not allowed in read-only shadow");
    expect(handshake.state).toBe("FAILED_CLOSED");
  });

  test("validates pinned read-only request params before transport dispatch", () => {
    expect(initializedHandshake().readOnlyRequest(57, "thread/list", {
      limit: 20,
      useStateDbOnly: true,
      sortDirection: "desc",
      sortKey: "updated_at",
      sourceKinds: ["exec", "appServer"],
    })).toEqual({
      id: 57,
      method: "thread/list",
      params: {
        limit: 20,
        useStateDbOnly: true,
        sortDirection: "desc",
        sortKey: "updated_at",
        sourceKinds: ["exec", "appServer"],
      },
    });
    expect(initializedHandshake().readOnlyRequest(58, "thread/loaded/list", { cursor: null, limit: 0 }))
      .toMatchObject({ method: "thread/loaded/list", params: { cursor: null, limit: 0 } });
    expect(initializedHandshake().readOnlyRequest(59, "model/list", { includeHidden: false, limit: 100 }))
      .toMatchObject({ method: "model/list", params: { includeHidden: false, limit: 100 } });

    expect(() => initializedHandshake().readOnlyRequest(60, "fs/readFile", { path: "relative.txt" }))
      .toThrow("request params decode failed");
    expect(() => initializedHandshake().readOnlyRequest(61, "fs/watch", { path: "C:\\fixtures" }))
      .toThrow("request params decode failed");
    expect(() => initializedHandshake().readOnlyRequest(62, "thread/read", { threadId: "" }))
      .toThrow("request params decode failed");
    expect(() => initializedHandshake().readOnlyRequest(63, "thread/list", { limit: -1 }))
      .toThrow("request params decode failed");
    expect(() => initializedHandshake().readOnlyRequest(64, "model/list", { limit: 4_294_967_296 }))
      .toThrow("request params decode failed");
    expect(() => initializedHandshake().readOnlyRequest(65, "thread/list", { unexpected: true }))
      .toThrow("request params decode failed");
  });

  test("normalizes lifecycle notifications as inert shadow observations", () => {
    const handshake = initializedHandshake();
    expect(handshake.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    })).toMatchObject({
      source: "codex_app_server_shadow",
      ordinal: 1,
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
      shadowOnly: true,
      mayDriveSideEffects: false,
    });
    expect(handshake.observeServerMessage({
      method: "turn/plan/updated",
      params: { threadId: "thread-1", turnId: "turn-1", plan: [] },
    })).toMatchObject({ ordinal: 2, method: "turn/plan/updated", shadowOnly: true, mayDriveSideEffects: false });
    expect(handshake.observeServerMessage({
      method: "remoteControl/status/changed",
      params: {
        environmentId: null,
        installationId: "installation-1",
        serverName: "shadow-server",
        status: "connected",
      },
    })).toMatchObject({
      ordinal: 3,
      method: "remoteControl/status/changed",
      shadowOnly: true,
      mayDriveSideEffects: false,
    });
  });

  test("fails closed instead of answering App Server approval or tool requests", () => {
    const handshake = initializedHandshake();
    expect(() => handshake.observeServerMessage({
      id: 90,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1" },
    })).toThrow("server request is forbidden");
    expect(handshake.state).toBe("FAILED_CLOSED");
    expect(handshake.sideEffectsAllowed).toBe(false);
  });

  test("correlates each read-only response exactly once", () => {
    const handshake = initializedHandshake();
    handshake.readOnlyRequest(70, "thread/list", { limit: 5 });
    expect(handshake.acceptReadOnlyResponse({ id: 70, result: { data: [], nextCursor: null } })).toEqual({
      source: "codex_app_server_shadow",
      requestId: 70,
      method: "thread/list",
      ok: true,
      result: {
        kind: "thread_list",
        threads: [],
        nextCursor: null,
        backwardsCursor: null,
      },
      shadowOnly: true,
      mayDriveSideEffects: false,
    });
    expect(handshake.integrity).toMatchObject({ pendingResponses: 0, settledResponses: 1, duplicates: 0, reordered: 0 });
    expect(() => handshake.acceptReadOnlyResponse({ id: 70, result: { data: [] } }))
      .toThrow("duplicate read-only response");
    expect(handshake.state).toBe("FAILED_CLOSED");
  });

  test("decodes thread list/read responses into bounded read-only projections", () => {
    const list = initializedHandshake();
    list.readOnlyRequest(80, "thread/list", { limit: 1 });
    expect(list.acceptReadOnlyResponse({
      id: 80,
      result: { data: [validThread()], nextCursor: "next-1", backwardsCursor: null },
    })).toMatchObject({
      ok: true,
      result: {
        kind: "thread_list",
        nextCursor: "next-1",
        backwardsCursor: null,
        threads: [{
          id: "thread-1",
          sessionId: "session-1",
          cwd: "C:\\fixtures",
          cliVersion: "0.146.1",
          source: "exec",
          status: "idle",
          turnCount: 1,
        }],
      },
      shadowOnly: true,
      mayDriveSideEffects: false,
    });

    const read = initializedHandshake();
    read.readOnlyRequest(81, "thread/read", { threadId: "thread-1", includeTurns: true });
    expect(read.acceptReadOnlyResponse({ id: 81, result: { thread: validThread() } })).toMatchObject({
      ok: true,
      result: { kind: "thread_read", thread: { id: "thread-1", turnCount: 1 } },
      shadowOnly: true,
      mayDriveSideEffects: false,
    });
  });

  test("decodes loaded thread ids with fixed pagination semantics", () => {
    const loaded = initializedHandshake();
    loaded.readOnlyRequest(811, "thread/loaded/list", { cursor: null, limit: 2 });
    expect(loaded.acceptReadOnlyResponse({
      id: 811,
      result: { data: ["thread-1", "thread-2"], nextCursor: "loaded-next" },
    })).toMatchObject({
      ok: true,
      result: {
        kind: "thread_loaded_list",
        threadIds: ["thread-1", "thread-2"],
        nextCursor: "loaded-next",
      },
      shadowOnly: true,
      mayDriveSideEffects: false,
    });

    const malformed = initializedHandshake();
    malformed.readOnlyRequest(812, "thread/loaded/list", {});
    expect(() => malformed.acceptReadOnlyResponse({
      id: 812,
      result: { data: ["thread-1", "thread-1"], nextCursor: null },
    })).toThrow("thread/loaded/list response decode failed");
  });

  test("projects authoritative lifecycle notifications into inert internal shadow events", () => {
    const thread = initializedHandshake();
    const threadStarted = thread.observeServerMessage({
      method: "thread/started",
      params: { thread: validThread() },
    }, "2026-09-01T15:55:00.000Z");
    expect(threadStarted.internalEvent).toMatchObject({
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
      canonicalEvent: {
        kind: "THREAD_STARTED",
        authority: "source_lifecycle",
        source: "app_server",
        sourceEventType: "thread/started",
        threadId: "thread-1",
        observedAt: "2026-09-01T15:55:00.000Z",
      },
    });

    const lifecycle = initializedHandshake();
    lifecycle.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    }, "2026-09-01T15:55:01.000Z");
    lifecycle.observeServerMessage({
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        startedAtMs: 1_756_743_301_000,
        item: { id: "message-1", type: "agentMessage", text: "draft" },
      },
    }, "2026-09-01T15:55:01.000Z");
    const completed = lifecycle.observeServerMessage({
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        completedAtMs: 1_756_743_302_000,
        item: { id: "message-1", type: "agentMessage", text: "looks final" },
      },
    }, "2026-09-01T15:55:02.000Z");
    const completedInternal = completed.internalEvent;
    if (!completedInternal) throw new Error("expected item/completed internal shadow event");
    expect(completedInternal).toMatchObject({
      mayCompleteMission: false,
      canonicalEvent: { kind: "ITEM_COMPLETED", itemId: "message-1" },
    });
    expect(completedInternal.canonicalEvent.kind).not.toBe("FINAL_COMPLETED");

    const malformed = initializedHandshake();
    expect(() => malformed.observeServerMessage({
      method: "thread/started",
      params: { thread: { ...validThread(), id: "" } },
    }, "2026-09-01T15:55:03.000Z")).toThrow("canonical lifecycle projection failed");
  });

  test("projects pinned tool items into inert tool lifecycle events", () => {
    const handshake = initializedHandshake();
    handshake.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    const started = handshake.observeServerMessage({
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "tool-1",
          type: "commandExecution",
          command: "Get-ChildItem",
          commandActions: [],
          cwd: "C:\\fixtures",
          status: "inProgress",
        },
      },
    });
    expect(started.internalEvent).toMatchObject({
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
      canonicalEvent: {
        kind: "TOOL_CALL_STARTED",
        itemId: "tool-1",
        toolCallId: "tool-1",
      },
    });

    const completed = handshake.observeServerMessage({
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "tool-1",
          type: "commandExecution",
          command: "Get-ChildItem",
          commandActions: [],
          cwd: "C:\\fixtures",
          status: "completed",
          exitCode: 0,
        },
      },
    });
    expect(completed.internalEvent?.canonicalEvent).toMatchObject({
      kind: "TOOL_RESULT_COMPLETED",
      toolCallId: "tool-1",
    });

    const malformed = initializedHandshake();
    malformed.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(() => malformed.observeServerMessage({
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "tool-1", type: "commandExecution", status: "inProgress" },
      },
    })).toThrow("canonical lifecycle projection failed");
  });

  test("freezes diff and plan notifications as inert snapshots", () => {
    const handshake = initializedHandshake();
    handshake.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    const diff = handshake.observeServerMessage({
      method: "turn/diff/updated",
      params: { threadId: "thread-1", turnId: "turn-1", diff: "diff --git a/a b/a\n+bounded\n" },
    });
    expect(diff.internalSnapshot).toEqual({
      kind: "TURN_DIFF_SNAPSHOT",
      threadId: "thread-1",
      turnId: "turn-1",
      diff: "diff --git a/a b/a\n+bounded\n",
      sha256: createHash("sha256").update("diff --git a/a b/a\n+bounded\n").digest("hex").toUpperCase(),
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });

    const plan = [{ step: "Decode", status: "inProgress" }, { step: "Compare", status: "pending" }] as const;
    const observedPlan = handshake.observeServerMessage({
      method: "turn/plan/updated",
      params: { threadId: "thread-1", turnId: "turn-1", explanation: "read only", plan },
    });
    expect(observedPlan.internalSnapshot).toEqual({
      kind: "TURN_PLAN_SNAPSHOT",
      threadId: "thread-1",
      turnId: "turn-1",
      explanation: "read only",
      plan,
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
    expect(Object.isFrozen(observedPlan.internalSnapshot)).toBe(true);
    if (observedPlan.internalSnapshot?.kind !== "TURN_PLAN_SNAPSHOT") {
      throw new Error("expected plan snapshot");
    }
    expect(Object.isFrozen(observedPlan.internalSnapshot.plan)).toBe(true);

    const inactive = initializedHandshake();
    expect(() => inactive.observeServerMessage({
      method: "turn/diff/updated",
      params: { threadId: "thread-1", turnId: "turn-1", diff: "orphan" },
    })).toThrow("out-of-order turn/diff/updated: inactive turn turn-1");

    const malformed = initializedHandshake();
    malformed.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(() => malformed.observeServerMessage({
      method: "turn/plan/updated",
      params: { threadId: "thread-1", turnId: "turn-1", plan: [{ step: "Decode", status: "unknown" }] },
    })).toThrow("snapshot projection failed");
  });

  test("projects pinned thread status notifications without granting authority", () => {
    const idle = initializedHandshake().observeServerMessage({
      method: "thread/status/changed",
      params: { threadId: "thread-1", status: { type: "idle" } },
    });
    expect(idle.internalSnapshot).toEqual({
      kind: "THREAD_STATUS_SNAPSHOT",
      threadId: "thread-1",
      status: "idle",
      activeFlags: [],
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });

    const active = initializedHandshake().observeServerMessage({
      method: "thread/status/changed",
      params: {
        threadId: "thread-1",
        status: { type: "active", activeFlags: ["waitingOnApproval", "waitingOnUserInput"] },
      },
    });
    expect(active.internalSnapshot).toMatchObject({
      kind: "THREAD_STATUS_SNAPSHOT",
      status: "active",
      activeFlags: ["waitingOnApproval", "waitingOnUserInput"],
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });

    expect(() => initializedHandshake().observeServerMessage({
      method: "thread/status/changed",
      params: { threadId: "thread-1", status: { type: "active", activeFlags: ["surprise"] } },
    })).toThrow("snapshot projection failed");
  });

  test("decodes warning and error notifications into inert diagnostic snapshots", () => {
    const warning = initializedHandshake().observeServerMessage({
      method: "warning",
      params: { message: "read-only warning", threadId: null },
    });
    expect(warning.internalSnapshot).toEqual({
      kind: "WARNING_SNAPSHOT",
      message: "read-only warning",
      threadId: null,
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });

    const error = initializedHandshake();
    error.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    const observed = error.observeServerMessage({
      method: "error",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        willRetry: true,
        error: {
          message: "stream disconnected",
          additionalDetails: null,
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
        },
      },
    });
    expect(observed.internalSnapshot).toEqual({
      kind: "TURN_ERROR_SNAPSHOT",
      threadId: "thread-1",
      turnId: "turn-1",
      message: "stream disconnected",
      additionalDetails: null,
      code: "responseStreamDisconnected",
      httpStatusCode: 502,
      turnKind: null,
      willRetry: true,
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
    expect(Object.isFrozen(observed.internalSnapshot)).toBe(true);

    const malformed = initializedHandshake();
    malformed.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(() => malformed.observeServerMessage({
      method: "error",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        willRetry: false,
        error: { message: "bad", codexErrorInfo: "unrecognized" },
      },
    })).toThrow("snapshot projection failed");
  });

  test("projects model reroute and verification notifications only for an active turn", () => {
    const reroute = initializedHandshake();
    reroute.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(reroute.observeServerMessage({
      method: "model/rerouted",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        fromModel: "model-a",
        toModel: "model-b",
        reason: "highRiskCyberActivity",
      },
    }).internalSnapshot).toEqual({
      kind: "MODEL_REROUTE_SNAPSHOT",
      threadId: "thread-1",
      turnId: "turn-1",
      fromModel: "model-a",
      toModel: "model-b",
      reason: "highRiskCyberActivity",
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });

    const verification = initializedHandshake();
    verification.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-2", status: "inProgress" } },
    });
    const observed = verification.observeServerMessage({
      method: "model/verification",
      params: { threadId: "thread-1", turnId: "turn-2", verifications: ["trustedAccessForCyber"] },
    });
    expect(observed.internalSnapshot).toEqual({
      kind: "MODEL_VERIFICATION_SNAPSHOT",
      threadId: "thread-1",
      turnId: "turn-2",
      verifications: ["trustedAccessForCyber"],
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
    if (observed.internalSnapshot?.kind !== "MODEL_VERIFICATION_SNAPSHOT") {
      throw new Error("expected model verification snapshot");
    }
    expect(Object.isFrozen(observed.internalSnapshot.verifications)).toBe(true);

    expect(() => initializedHandshake().observeServerMessage({
      method: "model/rerouted",
      params: {
        threadId: "thread-1",
        turnId: "turn-orphan",
        fromModel: "model-a",
        toModel: "model-b",
        reason: "highRiskCyberActivity",
      },
    })).toThrow("out-of-order model/rerouted: inactive turn turn-orphan");

    const malformed = initializedHandshake();
    malformed.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(() => malformed.observeServerMessage({
      method: "model/verification",
      params: { threadId: "thread-1", turnId: "turn-1", verifications: ["untrusted"] },
    })).toThrow("snapshot projection failed");
  });

  test("projects thread closure only at a stable read-only lifecycle boundary", () => {
    expect(initializedHandshake().observeServerMessage({
      method: "thread/closed",
      params: { threadId: "thread-1" },
    }).internalSnapshot).toEqual({
      kind: "THREAD_CLOSED_SNAPSHOT",
      threadId: "thread-1",
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });

    const active = initializedHandshake();
    active.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(() => active.observeServerMessage({
      method: "thread/closed",
      params: { threadId: "thread-1" },
    })).toThrow("out-of-order thread/closed with active turn");
    expect(active.integrity).toMatchObject({ activeTurns: 1, reordered: 1 });

    expect(() => initializedHandshake().observeServerMessage({
      method: "thread/closed",
      params: { threadId: "" },
    })).toThrow("snapshot projection failed");
  });

  test("decodes pinned token usage only for the associated active turn", () => {
    const usage = initializedHandshake();
    usage.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    const observed = usage.observeServerMessage({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        tokenUsage: {
          last: {
            cachedInputTokens: 10,
            inputTokens: 20,
            outputTokens: 30,
            reasoningOutputTokens: 40,
            totalTokens: 100,
          },
          total: {
            cacheWriteInputTokens: 5,
            cachedInputTokens: 110,
            inputTokens: 120,
            outputTokens: 130,
            reasoningOutputTokens: 140,
            totalTokens: 500,
          },
          modelContextWindow: 200_000,
        },
      },
    });
    expect(observed.internalSnapshot).toEqual({
      kind: "THREAD_TOKEN_USAGE_SNAPSHOT",
      threadId: "thread-1",
      turnId: "turn-1",
      last: {
        cacheWriteInputTokens: 0,
        cachedInputTokens: 10,
        inputTokens: 20,
        outputTokens: 30,
        reasoningOutputTokens: 40,
        totalTokens: 100,
      },
      total: {
        cacheWriteInputTokens: 5,
        cachedInputTokens: 110,
        inputTokens: 120,
        outputTokens: 130,
        reasoningOutputTokens: 140,
        totalTokens: 500,
      },
      modelContextWindow: 200_000,
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
    if (observed.internalSnapshot?.kind !== "THREAD_TOKEN_USAGE_SNAPSHOT") {
      throw new Error("expected token usage snapshot");
    }
    expect(Object.isFrozen(observed.internalSnapshot.last)).toBe(true);
    expect(Object.isFrozen(observed.internalSnapshot.total)).toBe(true);

    expect(() => initializedHandshake().observeServerMessage({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        turnId: "turn-orphan",
        tokenUsage: {
          last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
          total: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
          modelContextWindow: null,
        },
      },
    })).toThrow("out-of-order thread/tokenUsage/updated: inactive turn turn-orphan");

    const malformed = initializedHandshake();
    malformed.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(() => malformed.observeServerMessage({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        tokenUsage: {
          last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          total: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
        },
      },
    })).toThrow("snapshot projection failed");
  });

  test("hashes arbitrary moderation metadata only for the associated active turn", () => {
    const moderation = initializedHandshake();
    moderation.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    const metadataCanonicalJson = '{"a":{"flag":true},"z":["ok",3]}';
    const observed = moderation.observeServerMessage({
      method: "turn/moderationMetadata",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        metadata: { z: ["ok", 3], a: { flag: true } },
      },
    });
    expect(observed.internalSnapshot).toEqual({
      kind: "TURN_MODERATION_METADATA_SNAPSHOT",
      threadId: "thread-1",
      turnId: "turn-1",
      metadataCanonicalJson,
      sha256: createHash("sha256").update(metadataCanonicalJson).digest("hex").toUpperCase(),
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
    expect(Object.isFrozen(observed.internalSnapshot)).toBe(true);

    expect(() => initializedHandshake().observeServerMessage({
      method: "turn/moderationMetadata",
      params: { threadId: "thread-1", turnId: "turn-orphan", metadata: {} },
    })).toThrow("out-of-order turn/moderationMetadata: inactive turn turn-orphan");

    const missing = initializedHandshake();
    missing.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(() => missing.observeServerMessage({
      method: "turn/moderationMetadata",
      params: { threadId: "thread-1", turnId: "turn-1" },
    })).toThrow("snapshot projection failed");
  });

  test("projects pinned remote-control status without granting execution authority", () => {
    const observed = initializedHandshake().observeServerMessage({
      method: "remoteControl/status/changed",
      params: {
        environmentId: null,
        installationId: "installation-1",
        serverName: "shadow-server",
        status: "connected",
      },
    });
    expect(observed.internalSnapshot).toEqual({
      kind: "REMOTE_CONTROL_STATUS_SNAPSHOT",
      environmentId: null,
      installationId: "installation-1",
      serverName: "shadow-server",
      status: "connected",
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
    expect(Object.isFrozen(observed.internalSnapshot)).toBe(true);

    expect(() => initializedHandshake().observeServerMessage({
      method: "remoteControl/status/changed",
      params: {
        installationId: "installation-1",
        serverName: "shadow-server",
        status: "disconnected",
      },
    })).toThrow("snapshot projection failed");
  });

  test("decodes all pinned item delta notifications as correlated inert snapshots", () => {
    const cases = [
      {
        method: "item/agentMessage/delta",
        params: { delta: "agent" },
        snapshot: { kind: "ITEM_DELTA_SNAPSHOT", channel: "agentMessage", delta: "agent", contentIndex: null, summaryIndex: null },
      },
      {
        method: "item/plan/delta",
        params: { delta: "plan" },
        snapshot: { kind: "ITEM_DELTA_SNAPSHOT", channel: "plan", delta: "plan", contentIndex: null, summaryIndex: null },
      },
      {
        method: "item/commandExecution/outputDelta",
        params: { delta: "stdout" },
        snapshot: { kind: "ITEM_DELTA_SNAPSHOT", channel: "commandExecutionOutput", delta: "stdout", contentIndex: null, summaryIndex: null },
      },
      {
        method: "item/fileChange/outputDelta",
        params: { delta: "patch" },
        snapshot: { kind: "ITEM_DELTA_SNAPSHOT", channel: "fileChangeOutput", delta: "patch", contentIndex: null, summaryIndex: null },
      },
      {
        method: "item/reasoning/textDelta",
        params: { contentIndex: 2, delta: "reason" },
        snapshot: { kind: "ITEM_DELTA_SNAPSHOT", channel: "reasoningText", delta: "reason", contentIndex: 2, summaryIndex: null },
      },
      {
        method: "item/reasoning/summaryTextDelta",
        params: { summaryIndex: 3, delta: "summary" },
        snapshot: { kind: "ITEM_DELTA_SNAPSHOT", channel: "reasoningSummaryText", delta: "summary", contentIndex: null, summaryIndex: 3 },
      },
    ] as const;

    for (const [index, entry] of cases.entries()) {
      const handshake = initializedHandshake();
      const turnId = `turn-${index}`;
      const itemId = `item-${index}`;
      handshake.observeServerMessage({
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: turnId, status: "inProgress" } },
      });
      handshake.observeServerMessage({
        method: "item/started",
        params: { threadId: "thread-1", turnId, item: { id: itemId, type: "agentMessage" } },
      });
      const observed = handshake.observeServerMessage({
        method: entry.method,
        params: { threadId: "thread-1", turnId, itemId, ...entry.params },
      });
      expect(observed.internalSnapshot).toEqual({
        ...entry.snapshot,
        threadId: "thread-1",
        turnId,
        itemId,
        shadowOnly: true,
        mayDriveSideEffects: false,
        mayCompleteMission: false,
      });
      expect(Object.isFrozen(observed.internalSnapshot)).toBe(true);
      expect(handshake.integrity).toMatchObject({ activeTurns: 1, activeItems: 1, reordered: 0 });
    }
  });

  test("projects patch, progress, and reasoning-part notifications only for an active item", () => {
    const patch = initializedHandshake();
    patch.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    patch.observeServerMessage({
      method: "item/started",
      params: { threadId: "thread-1", turnId: "turn-1", item: { id: "item-1", type: "fileChange" } },
    });
    const updated = patch.observeServerMessage({
      method: "item/fileChange/patchUpdated",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-1",
        changes: [
          { diff: "+bounded", kind: { type: "add" }, path: "bounded.txt" },
          { diff: "-old\n+new", kind: { type: "update", move_path: null }, path: "updated.txt" },
        ],
      },
    });
    expect(updated.internalSnapshot).toEqual({
      kind: "ITEM_PATCH_SNAPSHOT",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      changes: [
        { diff: "+bounded", kind: "add", movePath: null, path: "bounded.txt" },
        { diff: "-old\n+new", kind: "update", movePath: null, path: "updated.txt" },
      ],
      shadowOnly: true,
      mayDriveSideEffects: false,
      mayCompleteMission: false,
    });
    if (updated.internalSnapshot?.kind !== "ITEM_PATCH_SNAPSHOT") throw new Error("expected patch snapshot");
    expect(Object.isFrozen(updated.internalSnapshot.changes)).toBe(true);
    expect(Object.isFrozen(updated.internalSnapshot.changes[0])).toBe(true);

    const progress = initializedHandshake();
    progress.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-2", status: "inProgress" } },
    });
    progress.observeServerMessage({
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-2",
        item: { id: "item-2", type: "mcpToolCall", arguments: {}, server: "shadow", tool: "read", status: "inProgress" },
      },
    });
    expect(progress.observeServerMessage({
      method: "item/mcpToolCall/progress",
      params: { threadId: "thread-1", turnId: "turn-2", itemId: "item-2", message: "observing" },
    }).internalSnapshot).toMatchObject({
      kind: "ITEM_TOOL_PROGRESS_SNAPSHOT",
      message: "observing",
      mayCompleteMission: false,
    });

    const reasoning = initializedHandshake();
    reasoning.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-3", status: "inProgress" } },
    });
    reasoning.observeServerMessage({
      method: "item/started",
      params: { threadId: "thread-1", turnId: "turn-3", item: { id: "item-3", type: "reasoning" } },
    });
    expect(reasoning.observeServerMessage({
      method: "item/reasoning/summaryPartAdded",
      params: { threadId: "thread-1", turnId: "turn-3", itemId: "item-3", summaryIndex: 4 },
    }).internalSnapshot).toMatchObject({
      kind: "ITEM_REASONING_SUMMARY_PART_SNAPSHOT",
      summaryIndex: 4,
      mayCompleteMission: false,
    });

    const inactive = initializedHandshake();
    expect(() => inactive.observeServerMessage({
      method: "item/agentMessage/delta",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", delta: "orphan" },
    })).toThrow("out-of-order item/agentMessage/delta: inactive turn turn-1");

    const missingItem = initializedHandshake();
    missingItem.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(() => missingItem.observeServerMessage({
      method: "item/agentMessage/delta",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", delta: "orphan" },
    })).toThrow("out-of-order item/agentMessage/delta: inactive item item-1");

    const malformed = initializedHandshake();
    malformed.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    malformed.observeServerMessage({
      method: "item/started",
      params: { threadId: "thread-1", turnId: "turn-1", item: { id: "item-1", type: "fileChange" } },
    });
    expect(() => malformed.observeServerMessage({
      method: "item/fileChange/patchUpdated",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-1",
        changes: [{ diff: "bad", kind: { type: "surprise" }, path: "bad.txt" }],
      },
    })).toThrow("snapshot projection failed");
  });

  test("decodes model list responses without granting execution authority", () => {
    const handshake = initializedHandshake();
    handshake.readOnlyRequest(82, "model/list", {});
    expect(handshake.acceptReadOnlyResponse({
      id: 82,
      result: { data: [validModel()], nextCursor: null },
    })).toMatchObject({
      ok: true,
      result: {
        kind: "model_list",
        nextCursor: null,
        models: [{
          id: "gpt-5.6-sol",
          model: "gpt-5.6-sol",
          displayName: "GPT-5.6 Sol",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["low", "medium", "high"],
        }],
      },
      shadowOnly: true,
      mayDriveSideEffects: false,
    });
    expect(handshake.sideEffectsAllowed).toBe(false);
  });

  test("fails closed on malformed fixed response payloads", () => {
    const list = initializedHandshake();
    list.readOnlyRequest(83, "thread/list", {});
    expect(() => list.acceptReadOnlyResponse({
      id: 83,
      result: { data: [{ ...validThread(), status: { type: "surprise" } }] },
    })).toThrow("thread/list response decode failed");
    expect(list.state).toBe("FAILED_CLOSED");

    const models = initializedHandshake();
    models.readOnlyRequest(84, "model/list", {});
    expect(() => models.acceptReadOnlyResponse({
      id: 84,
      result: { data: [{ ...validModel(), supportedReasoningEfforts: [{}] }] },
    })).toThrow("model/list response decode failed");
    expect(models.state).toBe("FAILED_CLOSED");
  });

  test("decodes bounded filesystem reads and metadata as inert projections", () => {
    const encoded = Buffer.from("shadow-bytes", "utf8").toString("base64");
    const readFile = initializedHandshake();
    readFile.readOnlyRequest(90, "fs/readFile", { path: "C:\\fixtures\\source.txt" });
    expect(readFile.acceptReadOnlyResponse({ id: 90, result: { dataBase64: encoded } })).toMatchObject({
      ok: true,
      result: {
        kind: "fs_read_file",
        dataBase64: encoded,
        byteLength: 12,
        sha256: createHash("sha256").update("shadow-bytes").digest("hex"),
      },
      shadowOnly: true,
      mayDriveSideEffects: false,
    });

    const metadata = initializedHandshake();
    metadata.readOnlyRequest(91, "fs/getMetadata", { path: "C:\\fixtures\\source.txt" });
    expect(metadata.acceptReadOnlyResponse({
      id: 91,
      result: { createdAtMs: 100, modifiedAtMs: 200, isDirectory: false, isFile: true, isSymlink: false },
    })).toMatchObject({
      ok: true,
      result: {
        kind: "fs_metadata",
        createdAtMs: 100,
        modifiedAtMs: 200,
        isDirectory: false,
        isFile: true,
        isSymlink: false,
      },
    });
  });

  test("decodes direct directory entries plus watch lifecycle responses", () => {
    const directory = initializedHandshake();
    directory.readOnlyRequest(92, "fs/readDirectory", { path: "C:\\fixtures" });
    expect(directory.acceptReadOnlyResponse({
      id: 92,
      result: { entries: [
        { fileName: "source.txt", isDirectory: false, isFile: true },
        { fileName: "nested", isDirectory: true, isFile: false },
      ] },
    })).toMatchObject({
      ok: true,
      result: {
        kind: "fs_directory",
        entries: [
          { fileName: "source.txt", isDirectory: false, isFile: true },
          { fileName: "nested", isDirectory: true, isFile: false },
        ],
      },
    });

    const watch = initializedHandshake();
    watch.readOnlyRequest(93, "fs/watch", { path: "C:\\fixtures", watchId: "watch-1" });
    expect(watch.acceptReadOnlyResponse({ id: 93, result: { path: "C:\\fixtures" } })).toMatchObject({
      ok: true,
      result: { kind: "fs_watch", path: "C:\\fixtures" },
    });
    expect(watch.integrity).toMatchObject({ activeWatches: 1, pendingWatchTransitions: 0 });
    expect(watch.observeServerMessage({
      method: "fs/changed",
      params: { watchId: "watch-1", changedPaths: ["C:\\fixtures\\source.txt"] },
    })).toMatchObject({
      method: "fs/changed",
      params: { watchId: "watch-1", changedPaths: ["C:\\fixtures\\source.txt"] },
      shadowOnly: true,
      mayDriveSideEffects: false,
    });
    watch.readOnlyRequest(94, "fs/unwatch", { watchId: "watch-1" });
    expect(watch.acceptReadOnlyResponse({ id: 94, result: {} })).toMatchObject({
      ok: true,
      result: { kind: "fs_unwatch" },
    });
    expect(watch.integrity).toMatchObject({ activeWatches: 0, pendingWatchTransitions: 0 });
    expect(() => watch.observeServerMessage({
      method: "fs/changed",
      params: { watchId: "watch-1", changedPaths: ["C:\\fixtures\\after-unwatch.txt"] },
    })).toThrow("out-of-order fs/changed for inactive watch");
    expect(watch.integrity.reordered).toBe(1);
  });

  test("rejects duplicate watches and unknown unwatch transitions before transport dispatch", () => {
    const duplicateWatch = initializedHandshake();
    duplicateWatch.readOnlyRequest(98, "fs/watch", { path: "C:\\fixtures", watchId: "watch-1" });
    duplicateWatch.acceptReadOnlyResponse({ id: 98, result: { path: "C:\\fixtures" } });
    expect(() => duplicateWatch.readOnlyRequest(99, "fs/watch", {
      path: "C:\\fixtures\\nested",
      watchId: "watch-1",
    })).toThrow("watchId is already active");

    const unknownUnwatch = initializedHandshake();
    expect(() => unknownUnwatch.readOnlyRequest(100, "fs/unwatch", { watchId: "missing-watch" }))
      .toThrow("watchId is not active");
  });

  test("fails closed on non-canonical, oversized, or escaping filesystem payloads", () => {
    const invalidBase64 = initializedHandshake();
    invalidBase64.readOnlyRequest(95, "fs/readFile", { path: "C:\\fixtures\\source.txt" });
    expect(() => invalidBase64.acceptReadOnlyResponse({ id: 95, result: { dataBase64: "not base64" } }))
      .toThrow("fs/readFile response decode failed");

    const oversized = initializedHandshake();
    oversized.readOnlyRequest(96, "fs/readFile", { path: "C:\\fixtures\\large.bin" });
    expect(() => oversized.acceptReadOnlyResponse({
      id: 96,
      result: { dataBase64: "A".repeat(12 * 1024 * 1024) },
    })).toThrow("fs/readFile response decode failed");

    const escapingEntry = initializedHandshake();
    escapingEntry.readOnlyRequest(97, "fs/readDirectory", { path: "C:\\fixtures" });
    expect(() => escapingEntry.acceptReadOnlyResponse({
      id: 97,
      result: { entries: [{ fileName: "..\\escape", isDirectory: false, isFile: true }] },
    })).toThrow("fs/readDirectory response decode failed");
  });

  test("fails closed on an unmatched read-only response", () => {
    const handshake = initializedHandshake();
    expect(() => handshake.acceptReadOnlyResponse({ id: 999, result: {} }))
      .toThrow("unmatched read-only response");
    expect(handshake.integrity.reordered).toBe(1);
    expect(handshake.state).toBe("FAILED_CLOSED");
  });

  test("accepts ordered turn/item lifecycles with zero duplicate or reorder evidence", () => {
    const handshake = initializedHandshake();
    handshake.observeServerMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    handshake.observeServerMessage({
      method: "item/started",
      params: { threadId: "thread-1", turnId: "turn-1", item: { id: "item-1", type: "agentMessage" } },
    });
    handshake.observeServerMessage({
      method: "item/completed",
      params: { threadId: "thread-1", turnId: "turn-1", item: { id: "item-1", type: "agentMessage" } },
    });
    expect(handshake.observeServerMessage({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
    })).toMatchObject({ ordinal: 4, method: "turn/completed" });
    expect(handshake.integrity).toEqual({
      pendingResponses: 0,
      settledResponses: 0,
      duplicates: 0,
      reordered: 0,
      activeTurns: 0,
      activeItems: 0,
      activeWatches: 0,
      pendingWatchTransitions: 0,
    });
  });

  test("detects duplicate and out-of-order lifecycle notifications", () => {
    const duplicate = initializedHandshake();
    const started = {
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    };
    duplicate.observeServerMessage(started);
    expect(() => duplicate.observeServerMessage(started)).toThrow("duplicate App Server notification");
    expect(duplicate.integrity.duplicates).toBe(1);
    expect(duplicate.state).toBe("FAILED_CLOSED");

    const reordered = initializedHandshake();
    expect(() => reordered.observeServerMessage({
      method: "item/completed",
      params: { threadId: "thread-1", turnId: "turn-1", item: { id: "item-1", type: "agentMessage" } },
    })).toThrow("out-of-order item/completed");
    expect(reordered.integrity.reordered).toBe(1);
    expect(reordered.state).toBe("FAILED_CLOSED");
  });

  test("proves thread/turn/item/tool/diff/plan coverage across exec JSON and shadow events", () => {
    const coverage = compareAppServerShadowCoverage([
      { type: "thread.started", thread_id: "thread-1" },
      { type: "turn.started" },
      { type: "item.started", item: { id: "tool-1", type: "command_execution" } },
      { type: "item.completed", item: { id: "patch-1", type: "file_change" } },
      { type: "item.completed", item: { id: "plan-1", type: "todo_list" } },
      { type: "turn.completed" },
    ], [
      { method: "thread/started" },
      { method: "turn/started" },
      { method: "item/started" },
      { method: "item/commandExecution/outputDelta" },
      { method: "turn/diff/updated" },
      { method: "turn/plan/updated" },
      { method: "item/completed" },
      { method: "turn/completed" },
    ]);
    expect(coverage).toEqual({
      exec: { thread: 1, turn: 2, item: 3, tool: 2, diff: 1, plan: 1 },
      shadow: { thread: 1, turn: 2, item: 3, tool: 1, diff: 1, plan: 1 },
      missing: [],
      unexpected: [],
      complete: true,
    });
    expect(assertCompleteAppServerShadowCoverage(coverage)).toBe(coverage);
  });

  test("reports missing shadow dimensions and refuses false completeness", () => {
    const coverage = compareAppServerShadowCoverage([
      { type: "thread.started" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "patch-1", type: "file_change" } },
      { type: "item.completed", item: { id: "plan-1", type: "todo_list" } },
    ], [
      { method: "thread/started" },
      { method: "turn/started" },
      { method: "item/completed" },
    ]);
    expect(coverage.missing).toEqual(["tool", "diff", "plan"]);
    expect(coverage.complete).toBe(false);
    expect(() => assertCompleteAppServerShadowCoverage(coverage))
      .toThrow("App Server shadow coverage incomplete: tool, diff, plan");
  });

  test("accounts for every pinned notification as supported or explicitly rejected", () => {
    const audit = auditAppServerShadowNotificationDispositions(pinnedNotificationMethods());
    expect(audit).toEqual({
      schemaMethodCount: 70,
      supportedCount: 26,
      rejectedCount: 44,
      missing: [],
      unexpected: [],
      overlap: [],
      complete: true,
    });
    expect(Object.isFrozen(audit)).toBe(true);
    expect(Object.isFrozen(audit.missing)).toBe(true);
    expect(assertCompleteAppServerShadowNotificationDispositions(audit)).toBe(audit);

    for (const method of APP_SERVER_SHADOW_REJECTED_NOTIFICATION_METHODS) {
      const rejected = initializedHandshake();
      expect(() => rejected.observeServerMessage({ method, params: {} }))
        .toThrow(`notification is not supported by the pinned shadow: ${method}`);
      expect(rejected.state).toBe("FAILED_CLOSED");
      expect(rejected.sideEffectsAllowed).toBe(false);
    }

    const missing = auditAppServerShadowNotificationDispositions([
      ...pinnedNotificationMethods(),
      "future/notification",
    ]);
    expect(missing.missing).toEqual(["future/notification"]);
    expect(missing.complete).toBe(false);
    expect(() => assertCompleteAppServerShadowNotificationDispositions(missing))
      .toThrow("missing=future/notification");
  });

  test("recomputes raw and canonical schema fingerprints before opening the shadow gate", async () => {
    const paths = pinnedSchemaPaths();
    const verified = await verifyPinnedAppServerSchemaFiles({
      ...paths,
      observedCodexVersion: "0.146.1",
      observedCodexExecutableSha256: codexExecutableSha256,
    });
    expect(verified).toEqual({
      identity: pinnedIdentity,
      generator: PINNED_APP_SERVER_SCHEMA_GENERATOR,
      combinedSchemaBytes: 590478,
      v2SchemaBytes: 498606,
      v2SchemaObservedRawSha256: "1087B32757030C1B117BAF179EB9E01AB6335A110EBF80248DD02FE170F6DEB1",
    });
    const handshake = await AppServerShadowHandshake.fromPinnedSchemaFiles({
      ...paths,
      observedCodexVersion: "0.146.1",
      observedCodexExecutableSha256: codexExecutableSha256,
    });
    expect(handshake.state).toBe("READY_TO_INITIALIZE");
    expect(handshake.shadowOnly).toBe(true);
  });

  test("refuses schema byte drift and Codex version drift before initialization", async () => {
    const source = pinnedSchemaPaths();
    const root = mkdtempSync(join(tmpdir(), "zhiluopan-app-server-schema-"));
    const combinedSchemaPath = join(root, "combined.json");
    const v2SchemaPath = join(root, "v2.json");
    try {
      copyFileSync(source.combinedSchemaPath, combinedSchemaPath);
      copyFileSync(source.v2SchemaPath, v2SchemaPath);
      writeFileSync(combinedSchemaPath, "\n", { flag: "a" });
      await expect(verifyPinnedAppServerSchemaFiles({
        combinedSchemaPath,
        v2SchemaPath,
        observedCodexVersion: "0.146.1",
        observedCodexExecutableSha256: codexExecutableSha256,
      })).rejects.toThrow("App Server protocol schema byte count mismatch: combined");
      await expect(AppServerShadowHandshake.fromPinnedSchemaFiles({
        ...source,
        observedCodexVersion: "0.147.0",
        observedCodexExecutableSha256: codexExecutableSha256,
      })).rejects.toThrow("App Server protocol fingerprint mismatch: codexVersion");
      await expect(AppServerShadowHandshake.fromPinnedSchemaFiles({
        ...source,
        observedCodexVersion: "0.146.1",
        observedCodexExecutableSha256: "0".repeat(64),
      })).rejects.toThrow("schema generator identity mismatch: codexExecutableSha256");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("accepts v2 object-key emission order changes while preserving the observed raw digest", async () => {
    const source = pinnedSchemaPaths();
    const root = mkdtempSync(join(tmpdir(), "zhiluopan-app-server-v2-order-"));
    const v2SchemaPath = join(root, "v2-reordered.json");
    try {
      const original = readFileSync(source.v2SchemaPath, "utf8");
      const reordered = original.replace(
        '  "$schema": "http://json-schema.org/draft-07/schema#",\n  "title": "CodexAppServerProtocolV2",',
        '  "title": "CodexAppServerProtocolV2",\n  "$schema": "http://json-schema.org/draft-07/schema#",',
      );
      expect(reordered).not.toBe(original);
      expect(Buffer.byteLength(reordered)).toBe(Buffer.byteLength(original));
      writeFileSync(v2SchemaPath, reordered);
      const verified = await verifyPinnedAppServerSchemaFiles({
        combinedSchemaPath: source.combinedSchemaPath,
        v2SchemaPath,
        observedCodexVersion: "0.146.1",
        observedCodexExecutableSha256: codexExecutableSha256,
      });
      expect(verified.identity).toEqual(pinnedIdentity);
      expect(verified.v2SchemaObservedRawSha256).not.toBe(
        "1087B32757030C1B117BAF179EB9E01AB6335A110EBF80248DD02FE170F6DEB1",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a same-length v2 semantic or type change", async () => {
    const source = pinnedSchemaPaths();
    const root = mkdtempSync(join(tmpdir(), "zhiluopan-app-server-v2-semantic-"));
    const v2SchemaPath = join(root, "v2-mutated.json");
    try {
      const original = readFileSync(source.v2SchemaPath, "utf8");
      const mutated = original.replace('  "type": "object",', '  "type": "string",');
      expect(Buffer.byteLength(mutated)).toBe(Buffer.byteLength(original));
      writeFileSync(v2SchemaPath, mutated);
      await expect(verifyPinnedAppServerSchemaFiles({
        combinedSchemaPath: source.combinedSchemaPath,
        v2SchemaPath,
        observedCodexVersion: "0.146.1",
        observedCodexExecutableSha256: codexExecutableSha256,
      })).rejects.toThrow("protocol fingerprint mismatch: v2SchemaCanonicalSha256");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function pinnedSchemaPaths() {
  const root = join(import.meta.dir, "..", "docs", "protocol", "codex-0.146.1", "non-experimental");
  return {
    combinedSchemaPath: join(root, "codex_app_server_protocol.schemas.json"),
    v2SchemaPath: join(root, "codex_app_server_protocol.v2.schemas.json"),
  };
}

function pinnedNotificationMethods(): string[] {
  const schema = JSON.parse(readFileSync(pinnedSchemaPaths().v2SchemaPath, "utf8")) as {
    definitions: { ServerNotification: { oneOf: Array<{ properties: { method: { enum: string[] } } }> } };
  };
  return schema.definitions.ServerNotification.oneOf.map(entry => entry.properties.method.enum[0]!);
}

function initializedHandshake(): AppServerShadowHandshake {
  const handshake = new AppServerShadowHandshake(pinnedIdentity);
  handshake.initialize(1);
  handshake.acceptInitializeResponse({
    id: 1,
    result: {
      codexHome: "C:\\Users\\PC\\.codex",
      platformFamily: "windows",
      platformOs: "windows",
      userAgent: "codex_cli_rs/0.146.1",
    },
  });
  return handshake;
}

function validThread() {
  return {
    cliVersion: "0.146.1",
    createdAt: 1_700_000_000,
    cwd: "C:\\fixtures",
    ephemeral: false,
    id: "thread-1",
    modelProvider: "openai",
    preview: "bounded shadow fixture",
    sessionId: "session-1",
    source: "exec",
    status: { type: "idle" },
    turns: [{ id: "turn-1", items: [], status: "completed" }],
    updatedAt: 1_700_000_001,
  };
}

function validModel() {
  return {
    defaultReasoningEffort: "medium",
    description: "Pinned fixture model",
    displayName: "GPT-5.6 Sol",
    hidden: false,
    id: "gpt-5.6-sol",
    isDefault: true,
    model: "gpt-5.6-sol",
    supportedReasoningEfforts: [
      { description: "Low", reasoningEffort: "low" },
      { description: "Medium", reasoningEffort: "medium" },
      { description: "High", reasoningEffort: "high" },
    ],
  };
}

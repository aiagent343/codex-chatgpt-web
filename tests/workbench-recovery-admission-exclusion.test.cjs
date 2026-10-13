"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const ts = require("../node_modules/typescript/lib/typescript.js");
const sourcePath = path.resolve(__dirname, "../src/workbench/manager.ts");
const model = "chatgpt-web/medium";
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const capture = promise => promise.then(value => ({ accepted: true, value }),
  error => ({ accepted: false, error }));
const forbidden = name => () => { throw new Error("Unexpected offline port: " + name); };

async function fixture() {
  const folder = deferred(), runnerTerminal = deferred();
  const messages = [], missions = [], runnerCalls = [], logs = [], artifactOps = [];
  let folderCalls = 0;
  let cancellationTransactions = 0, cancellationSettlements = 0;
  let inCancellationTransaction = false;
  const recoveryOps = [], durableOps = [];
  const recoveryMission = { id: "offline-recovery-mission", conversationId: "second", status: "RECOVERING", currentStepId: null };
  const ports = {
    "node:crypto": { createHash: crypto.createHash, randomUUID: crypto.randomUUID },
    "./database": { deterministicTitle: text => text.slice(0, 60), WorkbenchDatabase: forbidden("database constructor") },
    "./logging": { redactWorkbenchText: text => text, WorkbenchLogger: forbidden("logger constructor") },
    "../chatgpt-web-models": {
      CHATGPT_WEB_MODEL_ROUTES: [{ slug: model, adapterEffort: "medium" }],
      codexEffortForChatGptWebModel: () => "medium",
      resolveChatGptWebContextLimits: forbidden("context limits")
    },
    "./artifacts": {
      ArtifactService: forbidden("artifact constructor"),
      exactMarkdownSourceBindingRequired: forbidden("artifact binding"),
      resolveExactMarkdownSourceBinding: forbidden("artifact source")
    },
    "./mission/phase4-recovery": { classifyMissionFailure: forbidden("classify failure") },
    "./cwd": { existingAbsoluteDirectory: forbidden("directory lookup"), explicitWorkspaceDirectory: () => null },
    "./mission/completion": { MissionCompletionCoordinator: forbidden("completion constructor") },
    "./mission/acceptance": { parseModelVerifierDecision: forbidden("model verifier") },
    "./mission/control": { missionPublicState: (_repository, mission) => ({ id: mission.id, status: mission.status }), missionResumePhase: forbidden("resume phase") },
    "./known-folders": {
      KnownFolderResolutionError: class extends Error {},
      resolveWindowsKnownFolderAsync: name => {
        assert.equal(name, "Desktop"); folderCalls++; return folder.promise;
      }
    },
    "./mission/agent-loop-handoff": { parseCodexAgentLoopHandoff: forbidden("handoff") },
    "./autonomous/controller": { AutonomousModeController: forbidden("autonomous constructor") },
    "./autonomous/turn-pump": { AutonomousTurnPump: forbidden("pump constructor"),
      AutonomousContinuationQueueWriteError: class extends Error {
        constructor() { throw new Error("Unexpected offline queue write error constructor"); }
      } },
    "./autonomous/recovery-controller": { MissionRecoveryController: forbidden("recovery constructor") },
    "./model-generation-recovery": { ModelGenerationRecoveryController: forbidden("generation recovery constructor") },
    "./mission/failure-diagnostics": {
      classifyMissionError: forbidden("mission error"),
      MissionFailureDiagnosticController: forbidden("diagnostics constructor"),
      normalizeModelProviderFailure: forbidden("provider failure")
    },
    "./model-router": {
      ModelRouter: forbidden("router constructor"), nextCorrectnessEscalation: forbidden("escalation"),
      classifyAdaptiveTask: () => ({ taskClass: "offline-admission" }),
      routeAdaptiveMission: () => ({
        selectedModel: model, requestedModel: model, reasoningEffort: "medium",
        verifierModel: model, routingReason: "offline port only", taskFeatures: {}
      })
    },
    "./runtime/durable-work-turn": { DurableWorkTurnCoordinator: forbidden("durable constructor") },
    "./mission/structured-final-projection": { projectStructuredFinalExactSerialization: forbidden("final projection") },
    "../artifacts/semantic-office-document": { isStructuredDocumentArtifactType: forbidden("document kind") },
    "./mission/tool-evidence": { effectiveToolResultStatus: forbidden("tool evidence") }
  };
  const source = fs.readFileSync(sourcePath, "utf8");
  const compiled = ts.transpileModule(source, {
    fileName: sourcePath, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  });
  assert.deepEqual(compiled.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error), []);
  const context = vm.createContext({ Error, AbortController, Buffer });
  const module = new vm.SourceTextModule(compiled.outputText, { context, identifier: sourcePath });
  await module.link(specifier => {
    assert(Object.hasOwn(ports, specifier), "Unapproved import: " + specifier);
    const values = ports[specifier];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context, identifier: "offline:" + specifier });
  });
  await module.evaluate();
  const manager = Object.create(module.namespace.ConversationManager.prototype);
  const conversations = new Map(["first", "second"].map(id => [id, {
    id, title: "Offline admission fixture", cwd: "C:/offline-fixture", model, effort: "medium",
    status: "idle", imported: false, resumable: true, archived: false, codexThreadId: null
  }]));
  Object.assign(manager, {
    active: null, pendingSubmissionConversationId: null, pendingSubmissionStopRequested: false, subscribers: new Map(), pendingCapacityRetries: new Map(),
    attachmentService: null, completion: null, missionRecoveryController: null, modelGenerationRecovery: null,
    failureDiagnostics: null, modelRouter: null, missionTurnPump: null,
    database: {
      // This fixture exercises admission, not SQLite rollback. The terminal cancellation
      // must nevertheless use the current atomic cancellation port exactly once.
      sqlite: { transaction: fn => () => {
        assert.equal(inCancellationTransaction, false);
        cancellationTransactions++; inCancellationTransaction = true;
        try { return fn(); } finally { inCancellationTransaction = false; }
      } },
      getConversation: id => conversations.get(id),
      listMessages: id => messages.filter(m => m.conversationId === id),
      appendMessage: (conversationId, eventType, content, options) => {
        const message = { id: crypto.randomUUID(), conversationId, eventType, content, ...options };
        messages.push(message); return message;
      },
      updateConversation: (id, patch) => {
        const changed = { ...conversations.get(id), ...patch }; conversations.set(id, changed); return changed;
      }
    },
    artifacts: null,
    durableWorkTurns: {
      assessAutomaticMissionRecovery: id => { durableOps.push({ kind: "assess", id }); return { allowed: true }; },
      beginRecoveryContinuation: id => { durableOps.push({ kind: "prepare", id }); return { ordinal: 2 }; },
      beginExternal: () => ({ ordinal: 1 }),
      settleCancelled: (turn, result) => {
        assert(inCancellationTransaction); assert.equal(turn.ordinal, 1); assert.equal(result.cancelled, true);
        cancellationSettlements++;
      },
      markDispatching: turn => durableOps.push({ kind: "dispatch", ordinal: turn.ordinal })
    },
    runner: { runTurn: async input => { runnerCalls.push(input); return runnerTerminal.promise; } },
    logger: { write: (level, event, data) => logs.push({ level, event, data }) },
    missionRecovery: {
      options: {}, repository: {
        adaptiveRoutingHistory: () => [],
        latestMissionForConversation: id => id === "second" ? recoveryMission : null,
        getMission: () => recoveryMission, isMissionPaused: () => false,
        listAttempts: () => [], getAcceptanceContract: () => ({ contractId: "offline-contract" }),
        getMissionControl: () => ({ paused: true, resumePhase: "RUNNING" }),
        resumePausedMission: () => { recoveryOps.push("resume-paused"); return { mission: recoveryMission }; }
      },
      createTurnMission: input => {
        const result = { mission: { id: crypto.randomUUID() }, attempt: { id: crypto.randomUUID() } };
        missions.push({ input, result }); return result;
      },
      resumeAfterComponentFailure: () => {
        recoveryOps.push("resume-component");
        return { context: { mission: recoveryMission, step: { id: "offline-step" },
          attempt: { id: "offline-attempt", codexThreadId: "offline-thread" } }, prompt: "offline recovered continuation" };
      },
      blockUnsafeAutomaticRecovery: (id, reason) => recoveryOps.push({ kind: "blocked", id, reason }),
      ensureMissionLease: () => null,
      cancelConversationMissions: () => ({ cancelledMissionIds: [], waitingUserMissionIds: [] })
    }
  });
  return {
    manager, folder, messages, missions, runnerCalls, logs, artifactOps, recoveryOps, durableOps,
    folderCalls: () => folderCalls,
    // Explicit offline terminal result; no process is started or stopped.
    settleRunner: async () => {
      runnerTerminal.resolve({ cancelled: true, exitCode: 1, threadId: null, stderr: "" });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(logs.filter(l => l.event === "turn.failed").length, 0);
      assert.equal(logs.filter(l => l.event === "turn.completed").length, runnerCalls.length);
      assert.equal(manager.activeTurnCount(), 0);
      assert.equal(cancellationTransactions, 1);
      assert.equal(cancellationSettlements, 1);
    }
  };
}


for (const entry of ["component", "paused-ui-entry"]) {
  test(entry + " recovery cannot acquire dispatch while ordinary submission preparation owns admission", async () => {
    const f = await fixture();
    const submit = capture(f.manager.submitTurn("first", "offline desktop ordinary preparation"));
    const originalWaiting = { count: f.manager.activeTurnCount(), conversation: f.manager.activeConversationId() };
    let recoveryAccepted = false, recoveryCode = null;
    try {
      recoveryAccepted = entry === "component"
        ? f.manager.resumePhase4Mission("offline-recovery-mission", "WORKBENCH_PROCESS_LOST")
        : Boolean(f.manager.resumePausedMissionForConversation("second"));
    } catch (error) { recoveryCode = error.code ?? error.message; }
    const duringPreparation = {
      recoveryAccepted, recoveryCode, recoveryOps: [...f.recoveryOps], durableOps: [...f.durableOps],
      runnerCalls: f.runnerCalls.length, activeConversation: f.manager.activeConversationId()
    };
    const recoveryRunId = f.manager.active?.runId ?? null;
    f.folder.resolve({ path: "C:/offline-desktop-port" });
    const submitted = await submit;
    const observation = {
      entry, originalWaiting, duringPreparation, ordinaryAccepted: submitted.accepted,
      userWrites: f.messages.filter(m => m.eventType === "USER").length,
      totalRunnerCalls: f.runnerCalls.length, originalMissionCalls: f.missions.length,
      overwrittenRecoveryRun: recoveryRunId !== null && f.manager.active?.runId !== recoveryRunId,
      realDatabaseWrites: 0, realNativeActions: 0, realModelCalls: 0
    };
    await f.settleRunner();
    observation.terminalBusyCount = f.manager.activeTurnCount();
    // New unrelated denied identity: no attempt to replay the previously rejected recovery.
    const deniedId = crypto.randomUUID();
    f.manager.durableWorkTurns.assessAutomaticMissionRecovery = id => {
      assert.equal(id, deniedId); return { allowed: false, reason: "offline ambiguous dispatch remains UNKNOWN" };
    };
    const beforeDenied = f.recoveryOps.length;
    observation.unknownRecoveryAccepted = f.manager.resumePhase4Mission(deniedId, "WORKBENCH_PROCESS_LOST");
    observation.unknownRecoveryEffects = f.recoveryOps.slice(beforeDenied).map(op => ({ kind: op.kind, reason: op.reason }));
    observation.runnerCallsAfterDenied = f.runnerCalls.length;
    console.log("RECOVERY_ADMISSION " + JSON.stringify(observation));
    assert.deepEqual(originalWaiting, { count: 1, conversation: "first" });
    assert.equal(recoveryAccepted, false, "busy recovery entry must not dispatch a second turn");
    assert.equal(recoveryCode, entry === "component" ? null : "another_turn_active");
    assert.deepEqual(duringPreparation.recoveryOps, [], "reject before paused or component durable state mutation");
    assert.deepEqual(duringPreparation.durableOps, [], "busy admission rejects before durable recovery assessment/prepare/dispatch");
    assert.equal(duringPreparation.runnerCalls, 0);
    assert.equal(duringPreparation.activeConversation, "first");
    assert.equal(submitted.accepted, true);
    assert.equal(observation.userWrites, 1);
    assert.equal(observation.originalMissionCalls, 1);
    assert.equal(observation.totalRunnerCalls, 1);
    assert.equal(observation.overwrittenRecoveryRun, false);
    assert.equal(observation.terminalBusyCount, 0);
    assert.equal(observation.unknownRecoveryAccepted, false);
    assert.deepEqual(observation.unknownRecoveryEffects, [{ kind: "blocked", reason: "offline ambiguous dispatch remains UNKNOWN" }]);
    assert.equal(observation.runnerCallsAfterDenied, observation.totalRunnerCalls);
  });
}

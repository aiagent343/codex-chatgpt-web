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
      resolveDocumentFollowupGoal: (prompt, history) => { assert.equal(history.length, 0); return prompt; },
      resolveArtifactRequestType: forbidden("continuation artifact type"),
      exactMarkdownSourceBindingRequired: forbidden("artifact binding"),
      resolveExactMarkdownSourceBinding: forbidden("artifact source")
    },
    "./mission/phase4-recovery": { classifyMissionFailure: forbidden("classify failure") },
    "./cwd": { existingAbsoluteDirectory: forbidden("directory lookup"), explicitWorkspaceDirectory: () => null },
    "./mission/completion": { MissionCompletionCoordinator: forbidden("completion constructor") },
    "./mission/acceptance": { parseModelVerifierDecision: forbidden("model verifier"), isCompletionVerifierControlText: forbidden("verifier control") },
    "./mission/verifier": { missionRequiresSuccessfulToolOperation: forbidden("operation requirement") },
    "./pdf-visual-review": Object.fromEntries(["preparePdfVisualReview", "pdfVisualReviewPrompt", "validatePdfQualityDecision",
      "assertPdfReviewSources", "splitPdfVisualReview", "validateCompletePdfQualityReports"].map(name => [name, forbidden(name)])),
    "./mission/control": { missionPublicState: forbidden("mission state"), missionResumePhase: forbidden("resume phase") },
    "./known-folders": {
      KnownFolderResolutionError: class extends Error {},
      resolveWindowsKnownFolderAsync: name => {
        assert.equal(name, "Desktop"); folderCalls++; return folder.promise;
      }
    },
    "./mission/agent-loop-handoff": { parseCodexAgentLoopHandoff: forbidden("handoff") },
    "./autonomous/controller": { AutonomousModeController: forbidden("autonomous constructor") },
    "./autonomous/turn-pump": { AutonomousTurnPump: forbidden("pump constructor"), AutonomousContinuationQueueWriteError: class extends Error {} },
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
      sqlite: { transaction: callback => () => callback() },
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
    artifacts: {
      documentRevisionSource: () => undefined,
      requestConflict: () => [],
      prepareForPrompt: () => {
        artifactOps.push("prepare");
        return { artifactId: crypto.randomUUID(), type: "markdown", request: { nonce: crypto.randomUUID() } };
      },
      bindMission: () => artifactOps.push("bind"),
      failIfPending: () => artifactOps.push("fail"),
      cleanup: () => artifactOps.push("cleanup")
    },
    runner: { runTurn: async input => { runnerCalls.push(input); return runnerTerminal.promise; } },
    logger: { write: (level, event, data) => logs.push({ level, event, data }) },
    missionRecovery: {
      options: {}, repository: {
        adaptiveRoutingHistory: () => [], latestMissionForConversation: () => null, listMissionsForConversation: () => [],
        getMission: () => ({ currentStepId: null }), isMissionPaused: () => false
      },
      createTurnMission: input => {
        const result = { mission: { id: crypto.randomUUID() }, attempt: { id: crypto.randomUUID() } };
        missions.push({ input, result }); return result;
      },
      ensureMissionLease: () => null,
      cancelConversationMissions: () => ({ cancelledMissionIds: [], waitingUserMissionIds: [] })
    }
  });
  return {
    manager, folder, messages, missions, runnerCalls, logs, artifactOps,
    folderCalls: () => folderCalls,
    // Explicit offline terminal result; no process is started or stopped.
    settleRunner: async () => {
      runnerTerminal.resolve({ cancelled: true, executionClosed: true, exitCode: 1, threadId: null, stderr: "" });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(logs.filter(l => l.event === "turn.failed").length, 0);
      assert.equal(logs.filter(l => l.event === "turn.completed").length, runnerCalls.length);
      assert.equal(manager.activeTurnCount(), 0);
    }
  };
}


for (const outcome of ["resolved", "rejected"]) {
  test("stop during pending Desktop " + outcome + " prevents later dispatch without erasing original result", async () => {
    const f = await fixture();
    const submit = capture(f.manager.submitTurn("first", "offline desktop stop-before-dispatch"));
    const stopped = f.manager.stopTurn("first");
    const waiting = {
      busyCount: f.manager.activeTurnCount(),
      busyConversation: f.manager.activeConversationId(),
      userWrites: f.messages.filter(m => m.eventType === "USER").length,
      runnerCalls: f.runnerCalls.length, missionCalls: f.missions.length
    };
    if (outcome === "resolved") f.folder.resolve({ path: "C:/offline-desktop-port" });
    else f.folder.reject(new Error("original offline Desktop failure"));
    const result = await submit;
    const observation = {
      outcome, stopAccepted: stopped, waiting,
      submitAccepted: result.accepted, submitCode: result.error?.code ?? null,
      submitLastError: result.error?.details?.lastError ?? null,
      userWrites: f.messages.filter(m => m.eventType === "USER").length,
      missionCalls: f.missions.length, runnerCalls: f.runnerCalls.length,
      artifactOpsBeforeRunnerSettlement: [...f.artifactOps],
      stopMessages: f.messages.filter(m => m.metadata?.code === "turn_stopped").length,
      resolutionFailures: f.logs.filter(l => l.event === "known_folder.resolution_failed").length,
      realDatabaseWrites: 0, realNativeActions: 0, realModelCalls: 0
    };
    await f.settleRunner();
    observation.terminalBusyCount = f.manager.activeTurnCount();
    observation.terminalConversation = f.manager.activeConversationId();
    // Fresh unrelated input after the original resolver has actually settled, never replay the stopped goal.
    const fresh = await capture(f.manager.submitTurn("second", "offline distinct input after stop settlement"));
    await f.settleRunner();
    observation.freshInputAccepted = fresh.accepted;
    console.log("PREPARATION_STOP " + JSON.stringify(observation));
    assert.equal(stopped, true, "pending submission must accept a stop request");
    assert.deepEqual(waiting, { busyCount: 1, busyConversation: "first", userWrites: 1, runnerCalls: 0, missionCalls: 0 },
      "stop request must not claim quiescence while the resolver is unsettled");
    assert.equal(result.accepted, false, "stopped goal must not dispatch when the resolver settles");
    assert.equal(result.error.code, outcome === "resolved" ? "turn_stopped_before_dispatch" : "KNOWN_FOLDER_RESOLUTION_FAILED");
    if (outcome === "rejected") assert.equal(result.error.details.lastError, "original offline Desktop failure");
    assert.equal(observation.userWrites, 1, "keep original USER evidence");
    assert.equal(observation.missionCalls, 0);
    assert.equal(observation.runnerCalls, 0);
    assert.deepEqual(observation.artifactOpsBeforeRunnerSettlement, [], "no artifact preparation before dispatch admission");
    assert.equal(observation.stopMessages, outcome === "resolved" ? 1 : 0);
    assert.equal(observation.resolutionFailures, outcome === "resolved" ? 0 : 1);
    assert.equal(observation.terminalBusyCount, 0);
    assert.equal(observation.terminalConversation, null);
    assert.equal(fresh.accepted, true, "terminal settlement releases the stop flag for a distinct input");
  });
}

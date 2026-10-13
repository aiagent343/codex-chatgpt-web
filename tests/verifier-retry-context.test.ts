import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager, modelVerifierAutoCompactTokenLimit } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner, RunTurnOptions } from "../src/workbench/types";

const cleanup: Array<{ db: WorkbenchDatabase; root: string }> = [];
afterEach(() => {
  for (const { db, root } of cleanup.splice(0)) {
    db.close();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes("verifier-context-")) throw new Error("Unsafe fixture cleanup");
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifier environment boundary never leaks into the same-thread gap repair", async () => {
  const root=mkdtempSync(join(tmpdir(),"verifier-context-"));
  const db=new WorkbenchDatabase(join(root,"workbench.sqlite")),repo=new MissionRepository(db);
  const recovery=new PostToolRecoveryCoordinator(repo,{instanceId:"verifier-environment-repair"});
  const calls:RunTurnOptions[]=[];
  const runner:CodexRunner={cliVersion:"0.146.1",async runTurn(options,emit){
    calls.push(options);
    await emit({type:"thread.started",thread_id:"verifier-environment-repair-thread"});
    let text=calls.length===1?"Initial incomplete fixture conclusion.":"Corrected fixture conclusion.";
    if(calls.length===2||calls.length===4){
      const nonce=/<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      const fail=calls.length===2;
      text=`<ZLP_VERIFY nonce="${nonce}"><RESULT>${fail?"FAIL_RECOVERABLE":"PASS"}</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>${fail?"Missing the requested conclusion.":"NONE"}</GAPS></ZLP_VERIFY>`;
    }
    await emit({type:"item.completed",item:{id:`fixture-${calls.length}`,type:"agent_message",text}});
    return{exitCode:0,threadId:"verifier-environment-repair-thread",stderr:"",cancelled:false,executionClosed:true};
  }};
  try{
    const manager=new ConversationManager(db,runner,new WorkbenchLogger(join(root,"log")),undefined,recovery);
    const conversation=manager.createConversation({cwd:root});
    await manager.submitTurn(conversation.id,"Analyze the inert text and supply the requested conclusion.");
    const deadline=Date.now()+4000;while(manager.activeTurnCount()&&Date.now()<deadline)await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0);expect(calls).toHaveLength(4);
    expect(calls.map(c=>c.localEnvironmentAccess)).toEqual([undefined,"disabled",undefined,"disabled"]);
    expect(new Set(calls.slice(1).map(c=>c.threadId)).size).toBe(1);
    expect(calls[2]!.prompt).toContain("You are now the execution Agent again");
    const mission=repo.latestMissionForConversation(conversation.id)!;
    expect(repo.listAttempts(mission.id).filter(a=>a.component==="verify-gap-repair")).toHaveLength(1);
    expect(repo.listOperations(mission.id)).toHaveLength(0);
    expect(db.listMessages(conversation.id).filter(m=>m.eventType==="USER")).toHaveLength(1);
  }finally{cleanup.push({db,root});}
});

// Real manager/SQLite pipeline with a scripted model. This tests request integrity,
// not model reasoning quality or a live task completion.
for (const scenario of ["pass", "missing-delivery", "exhausted", "unclosed"] as const)
test(`verifier protocol retry preserves the full semantic request: ${scenario}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "verifier-context-"));
  const db = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repo = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repo, { instanceId: "verifier-context-test" });
  const calls: RunTurnOptions[] = [];
  const candidate = scenario === "missing-delivery" ? "未提供可执行的 Codex 任务内容，无法执行后续操作。" : "Fixture analysis.";
  const original = `Analyze this inert text and return its conclusions without tools.\n${"证据不可丢失。".repeat(400)}\nEND_OF_ORIGINAL`;
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    calls.push(options);
    await emit({ type: "thread.started", thread_id: "verifier-context-thread" });
    let text = candidate;
    if (calls.length > 1) {
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      text = calls.length === 2 || scenario === "exhausted" ? "invalid verifier response" :
        `<ZLP_VERIFY nonce="${nonce}"><RESULT>${scenario === "missing-delivery" ? "FAIL_TERMINAL" : "PASS"}</RESULT>` +
        `<REASON_CODE>${scenario === "missing-delivery" ? "analysis_missing" : "content_verified"}</REASON_CODE>` +
        `<GAPS>${scenario === "missing-delivery" ? "The original analysis was not delivered." : "NONE"}</GAPS></ZLP_VERIFY nonce="${nonce}">`;
    }
    await emit({ type: "item.completed", item: { id: `answer-${calls.length}`, type: "agent_message", text } });
    await emit({ type: "turn.completed" });
    return { exitCode: 0, threadId: "verifier-context-thread", stderr: "", cancelled: false,
      executionClosed: !(scenario === "unclosed" && calls.length === 3) };
  }};
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "log")), undefined, recovery);
  try {
    const conversation = manager.createConversation({ cwd: root });
    await manager.submitTurn(conversation.id, original);
    const deadline = Date.now() + 4000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0);
    expect(calls).toHaveLength(scenario === "exhausted" ? 4 : 3);
    expect(calls[0]).not.toHaveProperty("localEnvironmentAccess");
    for (const verifier of calls.slice(1)) expect(verifier.localEnvironmentAccess).toBe("disabled");
    const first = calls[1]!.prompt;
    expect(first).toContain(original);
    expect(first).toContain(candidate);
    for (const retry of calls.slice(2)) {
      expect(retry.prompt.includes(first)).toBe(true);
      expect(retry.prompt).toContain("Protocol validity is not task completion");
      expect(retry.prompt.split("ORIGINAL_REQUEST:")).toHaveLength(2);
      expect(retry.modelAutoCompactTokenLimit).toBe(modelVerifierAutoCompactTokenLimit("chatgpt-web/high", retry.prompt));
      expect(retry.threadId).toBe(calls[1]!.threadId);
      expect(retry.attemptId).toBe(calls[1]!.attemptId);
    }
    const mission = repo.latestMissionForConversation(conversation.id)!;
    expect(mission.status).toBe(scenario === "pass" ? "COMPLETED" : scenario === "missing-delivery" ? "FAILED_TERMINAL" : "WAITING_USER");
    expect(repo.listOperations(mission.id)).toHaveLength(0);
    expect(repo.listAttempts(mission.id).filter(a => a.component === "codex")).toHaveLength(1);
    expect(db.listMessages(conversation.id).filter(m => m.eventType === "ASSISTANT")).toHaveLength(scenario === "pass" ? 1 : 0);
  } finally {
    // Close only after this async test's query/assertion frame has unwound.
    cleanup.push({ db, root });
  }
});

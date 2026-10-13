import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { DispatchAttemptStore } from "../src/workbench/runtime/dispatch-attempt";

for (const scenario of ["settled", "shutdown-unknown", "wrong-owner", "wrong-thread", "cancelled", "approval", "input", "incomplete-item", "unknown-operation", "active-attempt", "ambiguous", "other-unsettled"] as const) {
 test(`failed writer release preserves safety boundary: ${scenario}`, () => {
  const root=mkdtempSync(join(tmpdir(),"settled-failure-lease-")),db=new WorkbenchDatabase(join(root,"test.sqlite"));
  try {
   const repo=new MissionRepository(db),recovery=new PostToolRecoveryCoordinator(repo,{instanceId:"owner"}),durable=new DurableWorkTurnCoordinator(db.sqlite,repo);
   const conversation=db.createConversation({cwd:root,model:"chatgpt-web/high",effort:"high"});
   const mission=recovery.createTurnMission({conversationId:conversation.id,title:"fixture",goal:"no actions",cwd:root,threadId:"thread"});
   const ctx=durable.beginExternal({workflowRunId:mission.mission.id,knownThreadId:"thread",acceptanceLineageId:"fixture-lineage",externalHumanSubmitId:"human",dispatchKey:"first",payload:"fixture"});
   durable.markDispatching(ctx);
   if(scenario!=="ambiguous")durable.observe(ctx,{type:"thread.started",thread_id:"thread"});
   if(scenario==="unknown-operation"){
    const op=repo.prepareOperation({missionId:mission.mission.id,stepId:mission.step.id,attemptId:mission.attempt.id,operationKey:"unknown",toolName:"fixture",safetyClass:"READ_ONLY",operationInput:{}},mission.mission.fencingToken);
    // Legacy UNKNOWN fixture in this disposable DB; no tool is executed.
    db.sqlite.query("UPDATE mission_operations SET status='UNKNOWN' WHERE id=?").run(op.id);
   }
   durable.fail(ctx,new Error("fixture failure"));
   recovery.blockUnsafeAutomaticRecovery(mission.mission.id,"preserve original failure");
   if(scenario==="approval")ctx.pendingApprovalCount=1;
   if(scenario==="input")ctx.pendingUserInputCount=1;
   if(scenario==="incomplete-item")ctx.itemStartedIds.add("pending");
   if(scenario==="active-attempt")db.sqlite.query("UPDATE mission_attempts SET status='ACTIVE' WHERE id=?").run(mission.attempt.id);
   if(scenario==="other-unsettled")new DispatchAttemptStore(db.sqlite).prepare({threadId:"thread",acceptanceLineageId:"other",workTurnOrdinal:1,dispatchKey:"other",transport:"exec_resume",payloadDigest:"b".repeat(64)});
   const before=JSON.stringify(db.sqlite.query("SELECT * FROM dispatch_attempts ORDER BY id").all());
   const released=durable.releaseSettledFailureLease(ctx,{threadId:scenario==="wrong-thread"?"other":"thread",exitCode:1,stderr:"failed",cancelled:scenario==="cancelled",executionClosed:scenario!=="shutdown-unknown"},scenario==="wrong-owner"?"other":"owner");
   expect(released).toBe(scenario==="settled");
   expect(repo.getThreadLease("thread")?.ownerInstanceId).toBe(scenario==="settled"?null:"owner");
   expect(repo.getMission(mission.mission.id)?.status).toBe("WAITING_USER");
   expect(JSON.stringify(db.sqlite.query("SELECT * FROM dispatch_attempts ORDER BY id").all())).toBe(before);
   expect(durable.assessAutomaticMissionRecovery(mission.mission.id).allowed).toBe(false);
  } finally { db.close();rmSync(root,{recursive:true,force:true}); }
 });
}

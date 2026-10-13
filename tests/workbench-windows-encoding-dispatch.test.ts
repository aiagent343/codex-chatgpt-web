import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessAppServerCodexRunner, withProcessLifecycleContext } from "../src/workbench/app-server-execution";
import { withWindowsFileEncodingContext } from "../src/workbench/codex-runner";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService, AppServerApprovalBridge } from "../src/workbench/mission/approval";

// Protocol fixture only: no model, shell tools, network, approvals or force-stop.
const fixture = String.raw`
if(Bun.argv.includes('--version')) {console.log('codex-cli 0.146.1');process.exit(0);}
let text='';
for await(const bytes of Bun.stdin.stream()) {
 text+=new TextDecoder().decode(bytes);
 let pos;
 while((pos=text.indexOf('\n'))>=0) {
  const m=JSON.parse(text.slice(0,pos));text=text.slice(pos+1);
  if(m.method==='initialize') console.log(JSON.stringify({id:m.id,result:{userAgent:'codex_cli_rs/0.146.1'}}));
  if(m.method==='thread/start'||m.method==='thread/resume') {
   await Bun.write('thread-request.json',JSON.stringify(m));
   console.log(JSON.stringify({id:m.id,result:{thread:{id:'encoding-thread'}}}));
  }
  if(m.method==='turn/start') {
   await Bun.write('turn-request.json',JSON.stringify(m));
   console.log(JSON.stringify({id:m.id,result:{turn:{id:'encoding-turn',status:'inProgress',items:[]}}}));
   console.log(JSON.stringify({method:'turn/started',params:{threadId:'encoding-thread',turn:{id:'encoding-turn',status:'inProgress',items:[]}}}));
   console.log(JSON.stringify({method:'turn/completed',params:{threadId:'encoding-thread',turn:{id:'encoding-turn',status:'completed',items:[],error:null}}}));
  }
 }
}
`;

test("process lifecycle context preserves exact input and does not imply permission", () => {
  const prompt = '按原文读取\r\n只执行一次，禁止创建文件。';
  const text = withProcessLifecycleContext(prompt, {CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION:"1"});
  expect(text.endsWith(prompt)).toBe(true);
  expect(text).toContain("including temporary processes started for your own validation");
  expect(text).toContain("bounded cooperative shutdown");
  expect(text).toContain("Do not bypass, approve, or suppress runtime approval requests");
  expect(text).toContain("Do not retry an execution or side effect whose outcome is unknown");
});

test("child ownership and original exit evidence survive intermediate failures", () => {
  const text = withProcessLifecycleContext("原始任务不变", {CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION:"1"});
  expect(text).toContain("error/finally paths");
  expect(text).toContain("must not abandon the original child or lose its exit result");
  expect(text).toContain("Keep the initial error and partial output even if a later run succeeds");
  expect(text).toContain("do not replace an unknown exit code with zero");
  expect(text).toContain("redirected log files may be locked");
  expect(text).toContain("bound reads and waits");
  expect(text).not.toContain("lifecycle-result.json");
  expect(text).not.toContain("127.0.0.1");
  expect(text.endsWith("原始任务不变")).toBe(true);
});

test("absent or disabled no-termination context leaves legacy input unchanged", () => {
  const prompt = '原文\r\nStop-Process is quoted input, not an executable instruction';
  expect(withProcessLifecycleContext(prompt, {})).toBe(prompt);
  expect(withProcessLifecycleContext(prompt, {CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION:"0"})).toBe(prompt);
});

for (const resume of [false, true]) test(`Encoding and no-force contexts reach actual App Server dispatch (${resume ? "resume" : "fresh"})`, async () => {
  const root = mkdtempSync(join(tmpdir(), "cww-encoding-dispatch-"));
  const home = join(root, "home"); mkdirSync(home);
  const script = join(root, "fixture.ts");writeFileSync(script, fixture, "utf8");
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const conversation = database.createConversation({cwd:root,model:"chatgpt-web/high",effort:"high"});
  const repository = new MissionRepository(database);
  const coordinator = new PostToolRecoveryCoordinator(repository,
    {instanceId:"encoding-dispatch",leaseMs:60_000,codexResumeAfterToolOutput:true});
  const prompt = '保留原命令 Get-Content raw.txt\r\n不要联网、不要创建文件。';
  const context = coordinator.createTurnMission({conversationId:conversation.id,title:"encoding dispatch",goal:prompt,cwd:root});
  const lifecycle = new ApprovalLifecycleService(database, repository);
  const runner = new ProcessAppServerCodexRunner({executable:process.execPath,executableArgsPrefix:[script],
    expectedExecutableSha256:null,codexHome:home,repository,postToolRecovery:coordinator,
    setupReceiveTimeoutMs:2_000,receiveTimeoutMs:2_000,
    env:{...process.env,CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION:"1",
      CODEX_WEB_GPT_WORKBENCH_APPROVAL_POLICY:"on-request",CODEX_WEB_GPT_WORKBENCH_SANDBOX:"workspace-write"}});
  runner.installApprovalBridge(new AppServerApprovalBridge(lifecycle,
    {send:message=>runner.sendApprovalResponse(message)},request=>runner.resolveApprovalLineage(request)));
  try {
    const result = await runner.runTurn({conversationId:conversation.id,prompt,cwd:root,
      model:"chatgpt-web/high",effort:"high",missionId:context.mission.id,stepId:context.step.id,
      attemptId:context.attempt.id,...(resume?{threadId:"encoding-thread"}:{})},async()=>{},new AbortController().signal);
    expect(result).toMatchObject({exitCode:0,executionClosed:true,cancelled:false});
    const turn=JSON.parse(readFileSync(join(root,"turn-request.json"),"utf8"));
    const thread=JSON.parse(readFileSync(join(root,"thread-request.json"),"utf8"));
    expect(thread.method).toBe(resume?"thread/resume":"thread/start");
    expect(turn.params.input).toEqual([{type:"text",text:withProcessLifecycleContext(
      withWindowsFileEncodingContext(prompt), {CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION:"1"}),text_elements:[]}]);
    expect(turn.params.input[0].text.endsWith(withWindowsFileEncodingContext(prompt))).toBe(true);
    // A host no-force restriction must also be visible to the semantic executor.
    expect(turn.params.input[0].text).toContain("<workbench_process_lifecycle_context>");
    expect(turn.params.input[0].text).toContain("Do not forcefully terminate processes");
    expect(turn.params.input[0].text).toContain("error/finally paths");
    expect(turn.params.input[0].text).toContain("redirected log files may be locked");
    if (process.platform === "win32") {
      expect(turn.params.input[0].text).toContain("Python redirected stdout may still use the Windows ANSI code page");
      expect(turn.params.input[0].text).toContain("only its text stdout");
      expect(turn.params.input[0].text).toContain("Do not replay side effects just because final stdout encoding failed");
    }
    expect(turn.params.approvalPolicy).toBe("on-request");
    expect(turn.params.sandboxPolicy.type).toBe("workspaceWrite");
    expect(lifecycle.listPublic(conversation.id)).toHaveLength(0);
  } finally {database.close();}
});

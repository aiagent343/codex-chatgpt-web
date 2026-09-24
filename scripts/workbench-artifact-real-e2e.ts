import { Database } from "bun:sqlite";
import { join } from "node:path";
import { validatePptx } from "../src/artifacts/pptx";

const base = process.env.CODEX_WEB_GPT_WORKBENCH_URL?.trim() || "http://127.0.0.1:17842";
const cwd = process.env.CODEX_WEB_GPT_ARTIFACT_E2E_CWD?.trim() || process.cwd();
const timeoutAt = Date.now() + 12 * 60_000;

async function main(): Promise<void> {
  const root = await fetch(base);
  if (!root.ok) throw new Error(`Workbench root returned ${root.status}`);
  const html = await root.text();
  const cookie = root.headers.get("set-cookie")?.split(";", 1)[0];
  const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1];
  if (!cookie || !csrf) throw new Error("Workbench local session bootstrap failed");
  const mutation = { cookie, origin: base, "x-workbench-csrf": csrf, "content-type": "application/json" };
  const create = await fetch(`${base}/api/conversations`, {
    method: "POST",
    headers: mutation,
    body: JSON.stringify({ cwd, model: "chatgpt-web/medium", effort: "high", title: "PPTX Artifact 真实验收" }),
  });
  if (!create.ok) throw new Error(`Conversation creation failed: ${create.status}`);
  const conversation = (await create.json()).conversation as { id: string };
  const prompt = `请实际只读分析 docs/WORKBENCH_ARCHITECTURE.md 和 docs/ZHILUOPAN_AI_PPTX_ARTIFACT_ACCEPTANCE_20260812.md，
然后把“智罗盘AI Workbench PPTX Artifact Service 产品方案”制作成一份中文、可编辑的 12 页演示文稿（1 页封面 + 11 个内容页）。
内容必须覆盖：真实故障、根因证据、模型与程序的职责边界、PowerPoint COM 主后端、PptxGenJS 回退、SQLite Artifact Registry、下载/打开安全、PPTX 完整性校验、测试矩阵、交付结论。
必须调用智罗盘AI内置的 PPTX artifact generator，成功生成文件后给出简短 final answer。不要使用 Python、VBA、手写 COM 或临时生成器。`;
  const turn = await fetch(`${base}/api/conversations/${conversation.id}/turns`, {
    method: "POST", headers: mutation, body: JSON.stringify({ prompt }),
  });
  if (turn.status !== 202) throw new Error(`Turn submission failed: ${turn.status} ${await turn.text()}`);
  process.stdout.write(`CONVERSATION_ID=${conversation.id}\n`);
  let lastStatus = "";
  let payload: any;
  while (Date.now() < timeoutAt) {
    const response = await fetch(`${base}/api/conversations/${conversation.id}`, { headers: { cookie } });
    if (!response.ok) throw new Error(`Conversation poll failed: ${response.status}`);
    payload = await response.json();
    if (payload.conversation.status !== lastStatus) {
      lastStatus = payload.conversation.status;
      process.stdout.write(`STATUS=${lastStatus}\n`);
    }
    if (!["running", "stopping"].includes(lastStatus)) break;
    await Bun.sleep(2_000);
  }
  if (!payload || ["running", "stopping"].includes(payload.conversation.status)) throw new Error("Real PPTX Workbench turn timed out");
  const artifact = payload.artifacts?.find((entry: any) => entry.status === "ready");
  const final = [...payload.messages].reverse().find((entry: any) => entry.eventType === "ASSISTANT");
  if (payload.conversation.status !== "idle" || !artifact || !final) {
    const error = [...payload.messages].reverse().find((entry: any) => entry.eventType === "ERROR");
    throw new Error(`Real PPTX turn failed: status=${payload.conversation.status}; artifact=${artifact?.status ?? "missing"}; error=${error?.content ?? "none"}`);
  }
  const databasePath = join(process.env.APPDATA!, "Codex Web GPT", "workbench", "workbench.sqlite");
  const database = new Database(databasePath, { readonly: true });
  const row = database.query("SELECT absolute_path FROM artifacts WHERE id = ? AND conversation_id = ?")
    .get(artifact.id, conversation.id) as { absolute_path: string } | null;
  database.close(true);
  if (!row) throw new Error("Ready artifact is missing from SQLite");
  const validation = validatePptx(row.absolute_path);
  const refreshed = await fetch(`${base}/api/conversations/${conversation.id}`, { headers: { cookie } });
  const refreshedPayload = await refreshed.json();
  if (!refreshedPayload.artifacts?.some((entry: any) => entry.id === artifact.id && entry.exists)) {
    throw new Error("Artifact did not survive an HTTP refresh");
  }
  process.stdout.write(`THREAD_ID=${payload.conversation.codexThreadId}\n`);
  process.stdout.write(`ARTIFACT_ID=${artifact.id}\n`);
  process.stdout.write(`ARTIFACT_PATH=${row.absolute_path}\n`);
  process.stdout.write(`ARTIFACT_BACKEND=${artifact.backend}\n`);
  process.stdout.write(`ARTIFACT_SLIDES=${validation.slideCount}\n`);
  process.stdout.write(`ARTIFACT_SHA256=${validation.sha256}\n`);
  process.stdout.write(`ARTIFACT_SIZE=${validation.sizeBytes}\n`);
  process.stdout.write(`TOOL_CALLS=${payload.messages.filter((entry: any) => entry.eventType === "TOOL_CALL").length}\n`);
  process.stdout.write("REAL_PPTX_WORKBENCH_E2E_OK\n");
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});

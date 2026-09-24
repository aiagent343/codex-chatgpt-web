import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

const mode = process.argv[2] as "provider" | "workbench" | "codex";
if (!new Set(["provider", "workbench", "codex"]).has(mode)) throw new Error("Use provider, workbench, or codex mode");
const baseUrl = "http://127.0.0.1:17842";
const installedExe = "C:\\Users\\PC\\AppData\\Local\\Programs\\codex-web-gpt-launcher\\Codex Web GPT.exe";
const root = join(tmpdir(), `zhiluopan-phase4-${mode}-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "seed.txt"), `PHASE4_${mode.toUpperCase()}_SEED`, "utf8");

let cookie = "", csrf = "";
let acceptancePassed = false;
async function session(): Promise<void> {
  const response = await fetch(baseUrl);
  if (!response.ok) throw new Error(`Workbench root HTTP ${response.status}`);
  const html = await response.text();
  cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)?.[1] ?? "";
  if (!cookie || !csrf) throw new Error("Workbench local session unavailable");
}
async function api(path: string, options: RequestInit = {}, retry = true): Promise<any> {
  try {
    const response = await fetch(`${baseUrl}${path}`, { ...options, headers: { cookie, ...(options.headers ?? {}) } });
    if (response.status === 401 && retry) { await session(); return api(path, options, false); }
    const payload = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${JSON.stringify(payload)}`);
    return payload;
  } catch (error) {
    if (!retry) throw error;
    await Bun.sleep(1_000); await session(); return api(path, options, false);
  }
}
async function waitHealth(timeoutMs = 180_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) return response.json();
    } catch {}
    if (Date.now() >= deadline) throw new Error("Workbench did not recover");
    await Bun.sleep(1_000);
  }
}
async function powershell(script: string): Promise<string> {
  const child = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(stderr || `PowerShell exit ${code}`);
  return stdout.trim();
}
async function crashProvider(): Promise<number> {
  const health = await (await fetch("http://127.0.0.1:17841/healthz")).json() as { pid: number };
  const verified = await powershell(`$p=Get-CimInstance Win32_Process -Filter "ProcessId=${health.pid}"; if(-not $p -or $p.Name -ne 'bun.exe' -or $p.ExecutablePath -notlike 'C:\\Users\\PC\\.codex-chatgpt-web\\versions\\2.0.3-win32-x64\\runtime\\bun.exe'){exit 7}; Stop-Process -Id ${health.pid}; Write-Output ${health.pid}`);
  return Number(verified);
}
async function crashCodexChild(providerPid: number): Promise<number> {
  const output = await powershell(`$all=Get-CimInstance Win32_Process; $c=@($all|Where-Object{$_.ParentProcessId -eq ${providerPid} -and $_.Name -eq 'codex.exe' -and $_.CommandLine -match 'exec'}); if($c.Count -ne 1){Write-Error "Expected one provider-owned Codex child; found $($c.Count)";exit 8}; $pid=$c[0].ProcessId; Stop-Process -Id $pid; Write-Output $pid`);
  return Number(output);
}
async function restartFullApp(): Promise<number> {
  const output = await powershell(`$exe='${installedExe}';$all=Get-CimInstance Win32_Process;$app=@($all|Where-Object{$_.ExecutablePath -eq $exe});$ids=@($app.ProcessId);$root=@($app|Where-Object{$ids -notcontains $_.ParentProcessId}|Select-Object -First 1);if(-not $root){exit 9};$rootPid=$root.ProcessId;Stop-Process -Id $rootPid;Start-Sleep -Seconds 2;Start-Process -FilePath $exe;Write-Output $rootPid`);
  return Number(output);
}

try {
  await session();
  const mutation = { origin: baseUrl, "x-workbench-csrf": csrf, "content-type": "application/json" };
  const created = await api("/api/conversations", { method: "POST", headers: mutation,
    body: JSON.stringify({ cwd: root, model: "chatgpt-web/high", effort: "high" }) });
  const conversationId = created.conversation.id as string;
  const resultPath = join(root, "phase4-result.txt");
  const prompt = `Phase 4 ${mode} crash acceptance. Use shell_command to read seed.txt. Then use exactly one separate shell_command to write the exact text PHASE4_WRITE_ONCE to phase4-result.txt. After the write tool output, reply exactly PHASE4_WRITE_CHECKPOINT_READY and stop. Do not verify yet. Never write the file more than once.`;
  await api(`/api/conversations/${conversationId}/turns`, { method: "POST", headers: mutation, body: JSON.stringify({ prompt }) });
  const deadline = Date.now() + 45 * 60_000;
  let injected = false, injectedPid = 0, injectedAt = 0, state: any;
  let continuationSubmitted = false;
  for (;;) {
    try { state = await api(`/api/conversations/${conversationId}`); } catch { state = null; }
    if (state && !injected) {
      const outputs = state.messages.filter((value: any) => value.eventType === "TOOL_OUTPUT");
      const calls = state.messages.filter((value: any) => value.eventType === "TOOL_CALL");
      const writeStarted = calls.some((value: any) => /phase4-result\.txt/i.test(value.content)
        && /set-content|out-file|writealltext/i.test(value.content));
      // A successful Set-Content/WriteAllText legitimately has empty stdout.
      const written = writeStarted && outputs.length >= 2;
      if (written && readFileSync(resultPath, "utf8").trim() === "PHASE4_WRITE_ONCE") {
        injected = true;
        injectedAt = Date.now();
        if (mode === "provider") injectedPid = await crashProvider();
        else if (mode === "workbench") injectedPid = await restartFullApp();
        else {
          const provider = await (await fetch("http://127.0.0.1:17841/healthz")).json() as { pid: number };
          injectedPid = await crashCodexChild(provider.pid);
        }
        await waitHealth(); await session();
      }
    }
    if (state && injected && !continuationSubmitted) {
      const assistant = state.messages.filter((value: any) => value.eventType === "ASSISTANT").at(-1);
      if (state.conversation.status === "idle" && assistant?.content?.includes("PHASE4_WRITE_CHECKPOINT_READY")) {
        const nextMutation = { origin: baseUrl, "x-workbench-csrf": csrf, "content-type": "application/json" };
        await api(`/api/conversations/${conversationId}/turns`, { method: "POST", headers: nextMutation,
          body: JSON.stringify({ prompt: "Continue this same Mission. Do not write phase4-result.txt again. Use shell_command to read it and compute SHA-256, then give the final summary." }) });
        continuationSubmitted = true;
      }
    }
    if (continuationSubmitted && state?.conversation?.status === "idle"
      && state.messages.filter((value: any) => value.eventType === "ASSISTANT").length >= 2) break;
    if (state?.conversation?.status === "error" && !injected) {
      throw new Error(`Mission failed before fault injection: ${JSON.stringify(state.messages.slice(-6))}`);
    }
    if (state?.conversation?.status === "error" && injected && Date.now() - injectedAt > 5 * 60_000) {
      throw new Error(`Mission did not leave interrupted projection within recovery budget: ${JSON.stringify(state.messages.slice(-8))}`);
    }
    if (Date.now() >= deadline) throw new Error("Phase 4 installed E2E timed out");
    await Bun.sleep(500);
  }
  if (!injected) throw new Error("Fault was not injected after durable tool output");
  const calls = state.messages.filter((value: any) => value.eventType === "TOOL_CALL");
  const writeDispatches = calls.filter((value: any) => /phase4-result\.txt/i.test(value.content) && /set-content|out-file|writealltext/i.test(value.content)).length;
  if (writeDispatches !== 1) throw new Error(`Expected one write dispatch, observed ${writeDispatches}`);
  if (readFileSync(resultPath, "utf8").trim() !== "PHASE4_WRITE_ONCE") throw new Error("Result content changed");
  acceptancePassed = true;
  process.stdout.write(`${JSON.stringify({ status: "PASS", mode, conversationId, threadId: state.conversation.codexThreadId,
    injectedPid, toolCalls: calls.length, writeDispatches, finalReceived: true, resultPath })}\n`);
} finally {
  if (acceptancePassed && process.env.KEEP_PHASE4_E2E !== "1") {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) {
        if (Date.now() >= deadline) {
          process.stderr.write(`Phase 4 temporary directory cleanup deferred: ${error instanceof Error ? error.message : String(error)}\n`);
          break;
        }
        await Bun.sleep(500);
      }
    }
  } else if (!acceptancePassed) {
    process.stderr.write(`Phase 4 failed evidence preserved at ${root}\n`);
  }
}

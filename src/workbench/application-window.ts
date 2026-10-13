import { spawn } from "node:child_process";
import { win32 } from "node:path";

export interface ApplicationWindowIntent { paths: string[]; }
export interface ApplicationWindowProcess {
  path: string; processId: number; sessionId: number; startedAt: string;
  windowHandle: string; title: string; responding: boolean;
}
export interface ApplicationWindowSample {
  observerSessionId: number; processes: ApplicationWindowProcess[];
}
export interface ApplicationWindowObservation {
  samples: ApplicationWindowSample[]; error?: string;
}
export type ApplicationWindowObserver = (paths: string[]) => Promise<ApplicationWindowObservation>;
export const APPLICATION_WINDOW_MAX_AGE_MS = 5_000;

export function applicationPathIdentity(value: string): string {
  return win32.normalize(value).toLowerCase();
}

/** Scope this gate to requested GUI launches, not commands, scripts or analysis of an EXE. */
export function applicationWindowIntent(goal: string): ApplicationWindowIntent | null {
  const clauses = goal.split(/[。；;\n]/u).filter(clause => !/(?:不要|不得|禁止|无需|不必|不能|不应|别|do not|don't|must not|without)\s*(?:再|实际|真的|重复)?\s*(?:打开|启动|运行|open|launch|start)/iu.test(clause));
  const text = clauses.join("\n").replace(/(?:不要|不能|不)把[^。；;\n]*?(?:当作|当成|视为)(?:任务)?完成/gu, "");
  const launch = /(?:打开|启动)(?!方式|方法|说明)|(?:open|launch|start)\b/iu.test(text);
  const application = /\.exe\b|窗口|程序|应用|软件|\b(?:MT[45]|MetaTrader|app(?:lication)?|program|window)\b/iu.test(text);
  if (!launch || !application || /(?:仅|只|only).{0,8}(?:分析|解释|说明|analy[sz]e|explain)/iu.test(text)) return null;
  if (/(?:后台|无窗口|headless|background)/iu.test(text)
    && !/(?:显示|可见|桌面|visible).{0,10}(?:窗口|window)/iu.test(text)) return null;
  const paths = [...text.matchAll(/[a-z]:[\\/][^"'`\r\n，。；;<>]*?\.exe\b/giu)]
    .map(match => win32.normalize(match[0]));
  return { paths: [...new Map(paths.map(path => [applicationPathIdentity(path), path])).values()] };
}

/** Read-only host-side observation. No launch, focus, desktop switch, P/Invoke or termination. */
export function applicationWindowQuery(paths: string[]): string {
  const data = Buffer.from(JSON.stringify(paths), "utf8").toString("base64");
  return `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$targets=@(ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}'))))
$observerSession=[Diagnostics.Process]::GetCurrentProcess().SessionId
$samples=@(for($sampleIndex=0;$sampleIndex -lt 2;$sampleIndex++) {
  if($sampleIndex -gt 0) { Start-Sleep -Milliseconds 200 }
  $items=@(foreach($target in $targets) {
    foreach($candidate in [Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($target))) {
      try {
        $candidate.Refresh()
        if([string]::Equals($candidate.Path,$target,[StringComparison]::OrdinalIgnoreCase)) {
          [pscustomobject]@{path=$candidate.Path;processId=$candidate.Id;sessionId=$candidate.SessionId;
            startedAt=$candidate.StartTime.ToUniversalTime().ToString('o');
            windowHandle=$candidate.MainWindowHandle.ToInt64().ToString();
            title=$candidate.MainWindowTitle;responding=$candidate.Responding}
        }
      } catch { } finally { $candidate.Dispose() }
    }
  })
  [pscustomobject]@{observerSessionId=$observerSession;processes=$items}
})
[pscustomobject]@{samples=$samples} | ConvertTo-Json -Depth 6 -Compress`;
}

// At most one read-only query in flight. A timeout is not an exit receipt and
// must not start replacement queries or terminate a still-running process.
let queryInFlight = false;
export const observeApplicationWindows: ApplicationWindowObserver = async paths => {
  if (process.platform !== "win32") return { samples: [], error: "unsupported_platform" };
  if (!paths.length || paths.length > 8 || paths.some(path => !/^[a-z]:[\\/].+\.exe$/iu.test(path))) {
    return { samples: [], error: "exact_executable_target_unavailable" };
  }
  if (queryInFlight) return { samples: [], error: "previous_window_query_not_closed" };
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !win32.isAbsolute(systemRoot)) return { samples: [], error: "system_root_unavailable" };
  queryInFlight = true;
  return await new Promise<ApplicationWindowObservation>(resolve => {
    const child = spawn(win32.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
        Buffer.from(applicationWindowQuery(paths), "utf16le").toString("base64")],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", oversized = false, settled = false;
    const finish = (value: ApplicationWindowObservation) => {
      if (settled) return;
      settled = true; clearTimeout(timer); resolve(value);
    };
    const timer = setTimeout(() => finish({ samples: [], error: "window_query_timeout_exit_unconfirmed" }), 8_000);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (value: string) => {
      if (output.length + value.length > 64 * 1024) oversized = true;
      else output += value;
    });
    child.stderr.resume();
    child.once("error", () => { queryInFlight = false; finish({ samples: [], error: "window_query_start_failed" }); });
    child.once("close", code => {
      queryInFlight = false;
      if (code !== 0 || oversized) return finish({ samples: [], error: "window_query_failed" });
      try {
        const parsed = JSON.parse(output) as ApplicationWindowObservation;
        if (!Array.isArray(parsed.samples) || parsed.samples.length !== 2) throw Error("invalid observation");
        finish(parsed);
      } catch { finish({ samples: [], error: "window_query_invalid_result" }); }
    });
  });
};

/** Two independent fresh samples must agree on a responding visible main window. */
export function applicationWindowsConfirmed(paths: string[], observation: ApplicationWindowObservation): boolean {
  if (!paths.length || paths.length > 8 || observation.error || observation.samples.length !== 2) return false;
  const [before, after] = observation.samples;
  if (!before || !after || !Number.isSafeInteger(before.observerSessionId) || before.observerSessionId <= 0
    || before.observerSessionId !== after.observerSessionId
    || !Array.isArray(before.processes) || !Array.isArray(after.processes)) return false;
  const valid = (p: ApplicationWindowProcess, path: string) => p && typeof p.path === "string"
    && applicationPathIdentity(p.path) === applicationPathIdentity(path)
    && Number.isSafeInteger(p.processId) && p.processId > 0 && p.sessionId === before.observerSessionId
    && typeof p.windowHandle === "string" && /^[1-9]\d*$/.test(p.windowHandle)
    && typeof p.title === "string" && p.title.trim().length > 0 && p.responding === true
    && typeof p.startedAt === "string" && Number.isFinite(Date.parse(p.startedAt));
  return paths.every(path => after.processes.some(p => valid(p, path) && before.processes.some(previous =>
    valid(previous, path) && previous.processId === p.processId && previous.startedAt === p.startedAt
      && previous.windowHandle === p.windowHandle)));
}

const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const WEBGPT_MODEL = "chatgpt-web/medium";

function isolatedCodexPaths(coreHome) {
  if (typeof coreHome !== "string" || !path.isAbsolute(coreHome)) {
    throw new Error("Codex Web GPT home must be an absolute path");
  }
  const codexHome = path.join(coreHome, "codex-cli");
  return {
    codexHome,
    journalPath: path.join(codexHome, "integration-journal.json"),
  };
}

function quotePowerShellLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function windowsPowerShellPath(env = process.env) {
  const windowsDir = env.SystemRoot || env.WINDIR || "C:\\Windows";
  return path.join(windowsDir, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function windowsLaunchScript(codexExe, cwd) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `Start-Process -FilePath ${quotePowerShellLiteral(codexExe)}`,
    `  -WorkingDirectory ${quotePowerShellLiteral(cwd)}`,
    `  -ArgumentList @('-m', ${quotePowerShellLiteral(WEBGPT_MODEL)})`,
  ].join(" `\r\n");
}

function launchIsolatedCodexCli({
  codexExe,
  codexHome,
  cwd = os.homedir(),
  env = process.env,
  platform = process.platform,
  spawnProcess = spawn,
}) {
  const pathApi = platform === "win32" ? path.win32 : path;
  for (const [name, value] of Object.entries({ codexExe, codexHome, cwd })) {
    if (typeof value !== "string" || !pathApi.isAbsolute(value)) {
      throw new Error(`${name} must be an absolute path`);
    }
  }
  if (platform !== "win32") {
    throw new Error("Opening an interactive isolated Codex CLI is currently supported on Windows");
  }
  const script = windowsLaunchScript(codexExe, cwd);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const child = spawnProcess(
    windowsPowerShellPath(env),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    {
      cwd,
      detached: true,
      env: { ...env, CODEX_HOME: codexHome },
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.unref?.();
  return { pid: child.pid ?? null, model: WEBGPT_MODEL, codexHome };
}

module.exports = {
  WEBGPT_MODEL,
  isolatedCodexPaths,
  launchIsolatedCodexCli,
  windowsLaunchScript,
};

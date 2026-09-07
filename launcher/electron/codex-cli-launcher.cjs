const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const WEBGPT_MODEL = "chatgpt-web/medium";

function isolatedCodexPaths(coreHome) {
  if (typeof coreHome !== "string" || !path.isAbsolute(coreHome)) {
    throw new Error("智罗盘AI home must be an absolute path");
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

function verifyCodexExecutable(codexExe, {
  existsSync = fs.existsSync,
  statSync = fs.statSync,
  realpathSync = fs.realpathSync,
} = {}) {
  if (typeof codexExe !== "string" || !path.win32.isAbsolute(codexExe) || codexExe.includes("\0")) {
    throw new Error("codexExe must be an absolute local executable path");
  }
  if (path.win32.basename(codexExe).toLowerCase() !== "codex.exe"
    || !existsSync(codexExe)
    || !statSync(codexExe).isFile()) {
    throw new Error("The verified local Codex executable is unavailable");
  }
  const resolved = realpathSync(codexExe);
  if (!path.win32.isAbsolute(resolved) || path.win32.basename(resolved).toLowerCase() !== "codex.exe") {
    throw new Error("The resolved Codex executable is not trusted");
  }
  return resolved;
}

function launchIsolatedCodexCli({
  codexExe,
  codexHome,
  cwd = os.homedir(),
  env = process.env,
  platform = process.platform,
  spawnProcess = spawn,
  verifyExecutable = verifyCodexExecutable,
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
  const verifiedCodexExe = verifyExecutable(codexExe);
  const script = windowsLaunchScript(verifiedCodexExe, cwd);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const child = spawnProcess(
    windowsPowerShellPath(env),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    {
      cwd,
      detached: true,
      env: { ...env, CODEX_HOME: codexHome, CODEX_WEB_GPT_CODEX_BIN: verifiedCodexExe },
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    },
  );
  child.unref?.();
  return { pid: child.pid ?? null, model: WEBGPT_MODEL, codexHome };
}

module.exports = {
  WEBGPT_MODEL,
  isolatedCodexPaths,
  launchIsolatedCodexCli,
  verifyCodexExecutable,
  windowsLaunchScript,
};

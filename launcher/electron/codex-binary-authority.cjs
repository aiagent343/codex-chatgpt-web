const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const PINNED_CODEX_VERSION = "0.146.1";
const PINNED_CODEX_SHA256 = "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA";

function managedCodexExecutablePath(coreHome, platform = process.platform) {
  if (typeof coreHome !== "string" || !path.isAbsolute(coreHome)) {
    throw new Error("智罗盘AI home must be an absolute path");
  }
  return path.join(coreHome, "codex-cli", ".sandbox-bin", platform === "win32" ? "codex.exe" : "codex");
}

function verifyPinnedCodexExecutable(codexExecutable, {
  expectedVersion = PINNED_CODEX_VERSION,
  expectedSha256 = PINNED_CODEX_SHA256,
  readFileSync = fs.readFileSync,
  statSync = fs.statSync,
  realpathSync = fs.realpathSync,
  spawnSyncProcess = spawnSync,
} = {}) {
  if (typeof codexExecutable !== "string" || !path.isAbsolute(codexExecutable) || codexExecutable.includes("\0")) {
    throw new Error("Managed Codex executable path must be absolute");
  }
  let stat;
  try {
    stat = statSync(codexExecutable);
  } catch {
    throw new Error(`Managed Codex ${expectedVersion} executable is missing: ${codexExecutable}`);
  }
  if (!stat.isFile()) throw new Error(`Managed Codex executable is not a regular file: ${codexExecutable}`);
  const real = realpathSync(codexExecutable);
  const identity = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (identity(real) !== identity(codexExecutable)) {
    throw new Error("Managed Codex executable must not resolve through a link or junction");
  }
  const digest = createHash("sha256").update(readFileSync(real)).digest("hex").toUpperCase();
  if (digest !== expectedSha256) {
    throw new Error(`Managed Codex executable digest mismatch: expected ${expectedSha256}; found ${digest}`);
  }
  const result = spawnSyncProcess(real, ["--version"], {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Managed Codex version check failed: ${result.error?.message || String(result.stderr || "").trim() || result.status}`);
  }
  const match = /codex-cli\s+(\d+\.\d+\.\d+)/i.exec(String(result.stdout || "").trim());
  if (match?.[1] !== expectedVersion) {
    throw new Error(`Managed Codex version mismatch: expected ${expectedVersion}; found ${match?.[1] || "unknown"}`);
  }
  return Object.freeze({ executable: real, version: match[1], sha256: digest });
}

module.exports = {
  PINNED_CODEX_SHA256,
  PINNED_CODEX_VERSION,
  managedCodexExecutablePath,
  verifyPinnedCodexExecutable,
};

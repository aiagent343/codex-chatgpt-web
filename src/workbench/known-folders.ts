import { execFileSync } from "node:child_process";

export type KnownFolderName = "Desktop";
export type KnownFolderResolver = (name: KnownFolderName) => string;

const cache = new Map<KnownFolderName, string>();

export const resolveWindowsKnownFolder: KnownFolderResolver = name => {
  const cached = cache.get(name);
  if (cached) return cached;
  if (process.platform !== "win32") {
    throw new Error(`Windows Known Folder ${name} is unavailable on ${process.platform}`);
  }
  const injected = process.env[`CODEX_WEB_GPT_KNOWN_FOLDER_${name.toUpperCase()}`]?.trim();
  if (injected) {
    cache.set(name, injected);
    return injected;
  }
  const value = execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath('${name}')`], {
    encoding: "utf8", timeout: 10_000, windowsHide: true,
  }).trim();
  if (!value) throw new Error(`Windows Known Folder ${name} resolved to an empty path`);
  cache.set(name, value);
  return value;
};

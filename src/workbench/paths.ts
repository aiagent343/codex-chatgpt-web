import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const WORKBENCH_PORT = 17_842;
export const WORKBENCH_HOST = "127.0.0.1";

export function workbenchDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CODEX_WEB_GPT_WORKBENCH_HOME?.trim()) {
    return resolve(env.CODEX_WEB_GPT_WORKBENCH_HOME.trim());
  }
  if (process.platform === "win32" && env.APPDATA?.trim()) {
    return join(env.APPDATA, "Codex Web GPT", "workbench");
  }
  const base = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(base, "codex-web-gpt", "workbench");
}

export function isolatedCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CODEX_WEB_GPT_CODEX_HOME?.trim()) return resolve(env.CODEX_WEB_GPT_CODEX_HOME.trim());
  return join(homedir(), ".codex-chatgpt-web", "codex-cli");
}

export function ensurePrivateDirectory(pathname: string): void {
  mkdirSync(pathname, { recursive: true, mode: 0o700 });
}

export function ensureParentDirectory(pathname: string): void {
  ensurePrivateDirectory(dirname(pathname));
}

export function normalizeExtendedWindowsPath(pathname: string): string {
  if (process.platform !== "win32") return pathname;
  return pathname.startsWith("\\\\?\\UNC\\")
    ? `\\\\${pathname.slice(8)}`
    : pathname.startsWith("\\\\?\\")
      ? pathname.slice(4)
      : pathname;
}

export function existingDirectory(pathname: string): boolean {
  try {
    return existsSync(normalizeExtendedWindowsPath(pathname));
  } catch {
    return false;
  }
}

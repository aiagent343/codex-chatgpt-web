import { spawnSync } from "node:child_process";

type MutableEnvironment = Record<string, string | undefined>;

export interface SystemProxyResult {
  applied: boolean;
  source?: "windows-internet-settings";
}

interface ApplySystemProxyOptions {
  platform?: NodeJS.Platform;
  env?: MutableEnvironment;
  readWindowsInternetSettings?: () => string | undefined;
}

interface ParsedProxyPair {
  http: string;
  https: string;
}

const WINDOWS_INTERNET_SETTINGS = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`;
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"];

function normalizeProxyUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const candidate = value.trim();
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate.includes("://") ? candidate : `http://${candidate}`);
    if (!(["http:", "https:"] as string[]).includes(url.protocol)) return undefined;
    if (!url.hostname || url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function proxyServerValue(registryOutput: string): string | undefined {
  const match = registryOutput.match(/^\s*ProxyServer\s+REG_\w+\s+(.+?)\s*$/im);
  return match?.[1]?.trim();
}

export function parseWindowsInternetProxy(registryOutput: string): ParsedProxyPair | undefined {
  if (!/^\s*ProxyEnable\s+REG_DWORD\s+0x0*1\s*$/im.test(registryOutput)) return undefined;
  const raw = proxyServerValue(registryOutput);
  if (!raw) return undefined;

  if (!raw.includes("=")) {
    const proxy = normalizeProxyUrl(raw);
    return proxy ? { http: proxy, https: proxy } : undefined;
  }

  const entries = new Map<string, string>();
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    entries.set(part.slice(0, separator).trim().toLowerCase(), part.slice(separator + 1).trim());
  }
  const http = normalizeProxyUrl(entries.get("http") ?? entries.get("https"));
  const https = normalizeProxyUrl(entries.get("https") ?? entries.get("http"));
  return http && https ? { http, https } : undefined;
}

function readWindowsInternetSettings(): string | undefined {
  try {
    const result = spawnSync("reg.exe", ["query", WINDOWS_INTERNET_SETTINGS], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3_000,
      maxBuffer: 256 * 1024,
    });
    return result.status === 0 && typeof result.stdout === "string" ? result.stdout : undefined;
  } catch {
    return undefined;
  }
}

function hasExplicitProxy(env: MutableEnvironment): boolean {
  return [
    "ALL_PROXY",
    "all_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
  ].some((name) => Boolean(env[name]?.trim()));
}

function extendNoProxy(env: MutableEnvironment): void {
  const name = env.NO_PROXY !== undefined || env.no_proxy === undefined ? "NO_PROXY" : "no_proxy";
  const entries = (env[name] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const normalized = new Set(entries.map((entry) => entry.toLowerCase()));
  for (const entry of LOOPBACK_NO_PROXY) {
    if (!normalized.has(entry.toLowerCase())) entries.push(entry);
  }
  env[name] = entries.join(",");
}

export function applySystemProxyEnvironment(options: ApplySystemProxyOptions = {}): SystemProxyResult {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== "win32" || hasExplicitProxy(env)) return { applied: false };

  const output = (options.readWindowsInternetSettings ?? readWindowsInternetSettings)();
  if (!output) return { applied: false };
  const proxy = parseWindowsInternetProxy(output);
  if (!proxy) return { applied: false };

  env.HTTP_PROXY = proxy.http;
  env.HTTPS_PROXY = proxy.https;
  extendNoProxy(env);
  return { applied: true, source: "windows-internet-settings" };
}

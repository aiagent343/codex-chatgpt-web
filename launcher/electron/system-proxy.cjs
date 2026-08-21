const { spawnSync } = require("node:child_process");

const WINDOWS_INTERNET_SETTINGS = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`;
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"];

function normalizeProxyUrl(value) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const candidate = value.trim();
  try {
    const url = new URL(candidate.includes("://") ? candidate : `http://${candidate}`);
    if (!["http:", "https:"].includes(url.protocol)) return undefined;
    if (!url.hostname || url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function parseWindowsInternetProxy(registryOutput) {
  if (typeof registryOutput !== "string"
    || !/^\s*ProxyEnable\s+REG_DWORD\s+0x0*1\s*$/im.test(registryOutput)) return undefined;
  const raw = registryOutput.match(/^\s*ProxyServer\s+REG_\w+\s+(.+?)\s*$/im)?.[1]?.trim();
  if (!raw) return undefined;

  if (!raw.includes("=")) {
    const proxy = normalizeProxyUrl(raw);
    return proxy ? { http: proxy, https: proxy } : undefined;
  }

  const entries = new Map();
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    entries.set(part.slice(0, separator).trim().toLowerCase(), part.slice(separator + 1).trim());
  }
  const http = normalizeProxyUrl(entries.get("http") || entries.get("https"));
  const https = normalizeProxyUrl(entries.get("https") || entries.get("http"));
  return http && https ? { http, https } : undefined;
}

function readWindowsInternetSettings() {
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

function hasExplicitProxy(env) {
  return ["ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
    .some(name => typeof env[name] === "string" && env[name].trim());
}

function extendedNoProxy(env) {
  const name = env.NO_PROXY !== undefined || env.no_proxy === undefined ? "NO_PROXY" : "no_proxy";
  const entries = String(env[name] || "").split(",").map(entry => entry.trim()).filter(Boolean);
  const normalized = new Set(entries.map(entry => entry.toLowerCase()));
  for (const entry of LOOPBACK_NO_PROXY) {
    if (!normalized.has(entry.toLowerCase())) entries.push(entry);
  }
  return { [name]: entries.join(",") };
}

function runtimeSystemProxyEnvironment({
  platform = process.platform,
  env = process.env,
  readInternetSettings = readWindowsInternetSettings,
} = {}) {
  if (platform !== "win32" || hasExplicitProxy(env)) return {};
  const proxy = parseWindowsInternetProxy(readInternetSettings());
  if (!proxy) return {};
  return {
    HTTP_PROXY: proxy.http,
    HTTPS_PROXY: proxy.https,
    ...extendedNoProxy(env),
  };
}

module.exports = {
  parseWindowsInternetProxy,
  runtimeSystemProxyEnvironment,
};

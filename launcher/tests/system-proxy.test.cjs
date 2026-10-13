const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseWindowsInternetProxy,
  runtimeSystemProxyEnvironment,
} = require("../electron/system-proxy.cjs");

const enabledProxy = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
`;

test("launcher parses the enabled Windows internet proxy", () => {
  assert.deepEqual(parseWindowsInternetProxy(enabledProxy), {
    http: "http://127.0.0.1:7897/",
    https: "http://127.0.0.1:7897/",
  });
});

test("launcher injects WinINET proxy settings before spawning Bun", () => {
  assert.deepEqual(runtimeSystemProxyEnvironment({
    platform: "win32",
    env: { NO_PROXY: "example.test" },
    readInternetSettings: () => enabledProxy,
  }), {
    HTTP_PROXY: "http://127.0.0.1:7897/",
    HTTPS_PROXY: "http://127.0.0.1:7897/",
    NO_PROXY: "example.test,127.0.0.1,localhost,::1",
  });
});

test("launcher preserves explicit proxy configuration and fails closed on invalid settings", () => {
  let reads = 0;
  assert.deepEqual(runtimeSystemProxyEnvironment({
    platform: "win32",
    env: { HTTPS_PROXY: "http://explicit.example:3128" },
    readInternetSettings: () => {
      reads += 1;
      return enabledProxy;
    },
  }), {});
  assert.equal(reads, 0);
  assert.deepEqual(runtimeSystemProxyEnvironment({
    platform: "win32",
    env: {},
    readInternetSettings: () => enabledProxy.replace("0x1", "0x0"),
  }), {});
  assert.deepEqual(runtimeSystemProxyEnvironment({
    platform: "linux",
    env: {},
    readInternetSettings: () => enabledProxy,
  }), {});
});

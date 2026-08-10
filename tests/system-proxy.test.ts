import { describe, expect, test } from "bun:test";
import { applySystemProxyEnvironment, parseWindowsInternetProxy } from "../src/system-proxy";

const enabledSingleProxy = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
`;

describe("Windows system proxy integration", () => {
  test("parses an enabled single WinINET proxy", () => {
    expect(parseWindowsInternetProxy(enabledSingleProxy)).toEqual({
      http: "http://127.0.0.1:7897/",
      https: "http://127.0.0.1:7897/",
    });
  });

  test("parses protocol-specific WinINET proxies", () => {
    expect(parseWindowsInternetProxy(`
      ProxyEnable    REG_DWORD    0x1
      ProxyServer    REG_SZ    http=proxy-a.example:8080;https=https://proxy-b.example:8443
    `)).toEqual({
      http: "http://proxy-a.example:8080/",
      https: "https://proxy-b.example:8443/",
    });
  });

  test("rejects disabled, unsupported and credential-bearing proxy settings", () => {
    expect(parseWindowsInternetProxy(enabledSingleProxy.replace("0x1", "0x0"))).toBeUndefined();
    expect(parseWindowsInternetProxy(enabledSingleProxy.replace("127.0.0.1:7897", "socks5://127.0.0.1:1080"))).toBeUndefined();
    expect(parseWindowsInternetProxy(enabledSingleProxy.replace("127.0.0.1:7897", "http://user:secret@proxy.example"))).toBeUndefined();
  });

  test("applies WinINET only when no explicit proxy environment exists", () => {
    const env: Record<string, string | undefined> = { NO_PROXY: "example.test,localhost" };
    const result = applySystemProxyEnvironment({
      platform: "win32",
      env,
      readWindowsInternetSettings: () => enabledSingleProxy,
    });
    expect(result).toEqual({ applied: true, source: "windows-internet-settings" });
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7897/");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7897/");
    expect(env.NO_PROXY?.split(",")).toEqual(["example.test", "localhost", "127.0.0.1", "::1"]);

    let queried = false;
    const explicit = { HTTPS_PROXY: "http://explicit.example:3128" };
    expect(applySystemProxyEnvironment({
      platform: "win32",
      env: explicit,
      readWindowsInternetSettings: () => {
        queried = true;
        return enabledSingleProxy;
      },
    })).toEqual({ applied: false });
    expect(queried).toBe(false);
    expect(explicit.HTTPS_PROXY).toBe("http://explicit.example:3128");
  });

  test("does nothing off Windows or when registry inspection fails", () => {
    const nonWindowsEnv: Record<string, string | undefined> = {};
    expect(applySystemProxyEnvironment({
      platform: "linux",
      env: nonWindowsEnv,
      readWindowsInternetSettings: () => {
        throw new Error("must not be called");
      },
    })).toEqual({ applied: false });
    expect(nonWindowsEnv).toEqual({});

    const failedEnv: Record<string, string | undefined> = {};
    expect(applySystemProxyEnvironment({
      platform: "win32",
      env: failedEnv,
      readWindowsInternetSettings: () => undefined,
    })).toEqual({ applied: false });
    expect(failedEnv).toEqual({});
  });
});

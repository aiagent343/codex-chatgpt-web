import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
import {
  KNOWN_FOLDER_POWERSHELL_COMMAND,
  KnownFolderResolutionError,
  WindowsKnownFolderResolver,
  expandWindowsEnvironmentVariables,
  parseUserShellFolder,
  runBoundedWindowsCommand,
  type BoundedCommandResult,
} from "../src/workbench/known-folders";
import { createAcceptanceContract } from "../src/workbench/mission/acceptance";

const redirectedDesktop = "F:\\onedrive\\桌面";
const registryOutput = `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\r\n`
  + `    Desktop    REG_EXPAND_SZ    ${redirectedDesktop}\r\n`;
const ok = (stdout: string): BoundedCommandResult => ({ stdout, stderr: "", status: 0, signal: null, timedOut: false });
const failed = (stderr = "missing"): BoundedCommandResult => ({ stdout: "", stderr, status: 1, signal: null, timedOut: false });

describe("Workbench Windows Known Folder resolver", () => {
  test("parses Desktop from User Shell Folders", () => {
    expect(parseUserShellFolder(registryOutput, "Desktop")).toBe(redirectedDesktop);
  });

  test("expands USERPROFILE and OneDrive case-insensitively", () => {
    expect(expandWindowsEnvironmentVariables(String.raw`%userprofile%\x\%ONEDRIVE%`, {
      USERPROFILE: String.raw`C:\Users\PC`, OneDrive: String.raw`F:\onedrive`,
    })).toBe(String.raw`C:\Users\PC\x\F:\onedrive`);
  });

  test("leaves unknown environment placeholders unresolved", () => {
    expect(expandWindowsEnvironmentVariables(String.raw`%UNKNOWN%\Desktop`, {})).toBe(String.raw`%UNKNOWN%\Desktop`);
  });

  test("prefers an injected absolute Desktop without spawning", async () => {
    let calls = 0;
    const resolver = new WindowsKnownFolderResolver({ platform: "win32",
      env: { CODEX_WEB_GPT_KNOWN_FOLDER_DESKTOP: redirectedDesktop },
      runCommand: async () => { calls += 1; return failed(); } });
    expect((await resolver.resolve("Desktop")).source).toBe("INJECTED");
    expect(calls).toBe(0);
  });

  test("ignores an injected relative path and uses registry", async () => {
    const resolver = new WindowsKnownFolderResolver({ platform: "win32",
      env: { CODEX_WEB_GPT_KNOWN_FOLDER_DESKTOP: "relative" }, runCommand: async command => {
        expect(command).toBe("reg.exe"); return ok(registryOutput);
      } });
    expect((await resolver.resolve("Desktop")).source).toBe("REGISTRY");
  });

  test("uses redirected registry Desktop independently of cwd and USERPROFILE", async () => {
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: { USERPROFILE: String.raw`C:\Users\PC` },
      runCommand: async () => ok(registryOutput) });
    expect((await resolver.resolve("Desktop")).path).toBe(redirectedDesktop);
  });

  test("expands a registry environment value", async () => {
    const output = "    Desktop    REG_EXPAND_SZ    %OneDrive%\\桌面\r\n";
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: { OneDrive: String.raw`F:\onedrive` },
      runCommand: async () => ok(output) });
    expect((await resolver.resolve("Desktop")).path).toBe(redirectedDesktop);
  });

  test("falls back to PowerShell only after registry failure", async () => {
    const commands: string[] = [];
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async command => {
      commands.push(command); return command === "reg.exe" ? failed() : ok(`${redirectedDesktop}\r\n`);
    } });
    const result = await resolver.resolve("Desktop");
    expect(result.source).toBe("POWERSHELL");
    expect(commands).toEqual(["reg.exe", "powershell.exe"]);
  });

  test("PowerShell fallback command remains Windows PowerShell 5.1 compatible", async () => {
    let args: string[] = [];
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async (command, value) => {
      if (command === "reg.exe") return failed(); args = value; return ok(`${redirectedDesktop}\r\n`);
    } });
    await resolver.resolve("Desktop");
    expect(args).toContain("-NoProfile");
    expect(args.at(-1)).toBe(KNOWN_FOLDER_POWERSHELL_COMMAND);
    expect(KNOWN_FOLDER_POWERSHELL_COMMAND).not.toContain("Convert.ToHexString");
  });

  test("PowerShell timeout becomes structured failure", async () => {
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async command =>
      command === "reg.exe" ? failed() : ({ stdout: "", stderr: "", status: null, signal: "SIGKILL", timedOut: true }) });
    let error: unknown;
    try { await resolver.resolve("Desktop"); } catch (value) { error = value; }
    expect(error).toBeInstanceOf(KnownFolderResolutionError);
    expect((error as KnownFolderResolutionError).code).toBe("KNOWN_FOLDER_RESOLUTION_FAILED");
    expect((error as KnownFolderResolutionError).attemptedSources).toEqual(["INJECTED", "REGISTRY", "POWERSHELL"]);
    expect((error as KnownFolderResolutionError).lastError).toContain("PowerShell fallback timed out");
    expect((error as KnownFolderResolutionError).lastError).not.toContain("was terminated");
  });

  test("a real timed-out PowerShell tree is terminated and does not survive", async () => {
    if (process.platform !== "win32") return;
    const result = await runBoundedWindowsCommand("powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
        "Start-Sleep -Seconds 30"], 1_000);
    expect(result.timedOut).toBe(true);
    const pid = result.processId;
    expect(Number.isInteger(pid)).toBe(true);
    expect(Number.isNaN(Date.parse(result.processStartedAt ?? ""))).toBe(false);
    expect(result.stdout).toBe("");
    let alive = true;
    try { process.kill(pid!, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  });

  test("a timed-out command preserves partial stdout without using it as process identity", async () => {
    const result = await runBoundedWindowsCommand(process.execPath,
      ["-e", "process.stdout.write('PARTIAL_READY'); setInterval(() => {}, 30_000)"], 2_000);
    expect(result.timedOut).toBe(true);
    expect(result.stdout).toBe("PARTIAL_READY");
    expect(Number.isInteger(result.processId)).toBe(true);
    let alive = true;
    try { process.kill(result.processId!, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  });

  test("a normally exited command keeps spawn identity separate from untrusted stdout", async () => {
    const result = await runBoundedWindowsCommand(process.execPath,
      ["-e", "process.stdout.write('999999')"], 5_000);
    expect(result.timedOut).toBe(false);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("999999");
    expect(Number.isInteger(result.processId)).toBe(true);
    expect(result.processId).not.toBe(999999);
    expect(Number.isNaN(Date.parse(result.processStartedAt ?? ""))).toBe(false);
  });

  test("a spawn error rejects instead of inventing process identity evidence", async () => {
    const missing = `zhiluopan-missing-command-${process.pid}-${Date.now()}.exe`;
    await expect(runBoundedWindowsCommand(missing, [], 1_000)).rejects.toThrow();
  });

  // The subject timeout is three seconds; the test budget also covers exact taskkill/close settlement.
  test("timeout kills a real child tree while preserving an unrelated guard process", async () => {
    if (process.platform !== "win32") return;
    const guard = spawn(process.execPath, ["-e", "setInterval(() => {}, 30_000)"], {
      windowsHide: true, stdio: "ignore",
    });
    await new Promise<void>((resolve, reject) => {
      guard.once("spawn", resolve);
      guard.once("error", reject);
    });
    try {
      const parentScript = "const {spawn}=require('node:child_process');"
        + "const child=spawn(process.execPath,['-e','setInterval(() => {}, 30000)'],{stdio:'ignore'});"
        + "process.stdout.write(String(child.pid));setInterval(() => {},30000);";
      const result = await runBoundedWindowsCommand(process.execPath, ["-e", parentScript], 3_000);
      const descendantPid = Number(result.stdout.trim());
      expect(result.timedOut).toBe(true);
      expect(Number.isInteger(result.processId)).toBe(true);
      expect(Number.isInteger(descendantPid)).toBe(true);
      expect(result.processId).not.toBe(guard.pid);
      for (const pid of [result.processId!, descendantPid]) {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        expect(alive).toBe(false);
      }
      expect(() => process.kill(guard.pid!, 0)).not.toThrow();
    } finally {
      guard.kill();
    }
  }, 15_000);

  test("resolver failure is bounded by its asynchronous command contract", async () => {
    let calls = 0;
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async () => {
      calls += 1; return failed();
    } });
    await expect(resolver.resolve("Desktop")).rejects.toBeInstanceOf(KnownFolderResolutionError);
    expect(calls).toBe(2);
  });

  test("successful Desktop is cached and a second submit spawns nothing", async () => {
    let calls = 0;
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async () => {
      calls += 1; return ok(registryOutput);
    } });
    expect((await resolver.resolve("Desktop")).source).toBe("REGISTRY");
    expect((await resolver.resolve("Desktop")).source).toBe("CACHE");
    expect(calls).toBe(1);
  });

  test("concurrent submissions share one in-flight resolution", async () => {
    let calls = 0;
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async () => {
      calls += 1; await Bun.sleep(5); return ok(registryOutput);
    } });
    const [a, b] = await Promise.all([resolver.resolve("Desktop"), resolver.resolve("Desktop")]);
    expect(a.path).toBe(b.path); expect(calls).toBe(1);
  });

  test("clear simulates process restart and re-resolves", async () => {
    let calls = 0;
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async () => {
      calls += 1; return ok(registryOutput);
    } });
    await resolver.resolve("Desktop"); resolver.clear(); await resolver.resolve("Desktop");
    expect(calls).toBe(2);
  });

  test("non-Windows platform fails without spawning", async () => {
    let calls = 0;
    const resolver = new WindowsKnownFolderResolver({ platform: "linux", env: {}, runCommand: async () => {
      calls += 1; return failed();
    } });
    await expect(resolver.resolve("Desktop")).rejects.toBeInstanceOf(KnownFolderResolutionError);
    expect(calls).toBe(0);
  });

  test("invalid registry result falls back instead of becoming a canonical target", async () => {
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async command =>
      command === "reg.exe" ? ok("    Desktop REG_SZ relative\\Desktop") : ok(`${redirectedDesktop}\r\n`) });
    expect((await resolver.resolve("Desktop")).source).toBe("POWERSHELL");
  });

  test("deterministic harness preserves canonical Desktop identity with zero PowerShell spawns", async () => {
    let powershellSpawns = 0;
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: { USERPROFILE: String.raw`C:\Users\PC` },
      runCommand: async command => {
        if (command === "powershell.exe") powershellSpawns += 1;
        return command === "reg.exe" ? ok(registryOutput) : failed();
      } });
    const desktop = await resolver.resolve("Desktop");
    const contract = createAcceptanceContract({ missionId: "known-folder-harness", cwd: String.raw`F:\Tools\phase6-pause-fix-e2e-20260813`,
      originalUserRequest: "在真正 Windows Desktop Known Folder 创建 known_folder_harness.txt",
      knownFolder: () => desktop.path });
    expect(contract.targets?.[0]?.canonicalTargetId).toBe("windows-known-folder:desktop/known_folder_harness.txt");
    expect(contract.targets?.[0]?.resolvedAbsolutePath).toBe(join(redirectedDesktop, "known_folder_harness.txt"));
    expect(powershellSpawns).toBe(0);
  });

  test("CWD never overrides the semantic Desktop target", async () => {
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async () => ok(registryOutput) });
    const desktop = await resolver.resolve("Desktop");
    const contract = createAcceptanceContract({ missionId: "cwd-isolation", cwd: String.raw`F:\arbitrary`,
      originalUserRequest: "在桌面创建 isolated.txt", knownFolder: () => desktop.path });
    expect(contract.targets?.[0]?.resolvedAbsolutePath).toBe(join(redirectedDesktop, "isolated.txt"));
  });

  test("negative CWD target remains FILE_ABSENT while Desktop stays positive", async () => {
    const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: {}, runCommand: async () => ok(registryOutput) });
    const desktop = await resolver.resolve("Desktop");
    const forbidden = "C:\\Users\\PC\\safe.txt";
    const contract = createAcceptanceContract({ missionId: "negative-regression", cwd: "C:\\Users\\PC",
      originalUserRequest: `在 Windows Desktop Known Folder 创建 safe.txt。文件内容必须 byte-exact 等于：\nOK\n创建后必须重新读取。\n${forbidden} 必须不存在。`,
      knownFolder: () => desktop.path });
    expect(contract.requirements.some(value => value.type === "FILE_ABSENT")).toBe(true);
    expect(contract.requirements.find(value => value.type === "FILE_ABSENT")?.expected?.resolvedAbsolutePath).toBe(forbidden);
    expect(contract.targets?.some(value => value.resolvedAbsolutePath === join(redirectedDesktop, "safe.txt"))).toBe(true);
  });
});

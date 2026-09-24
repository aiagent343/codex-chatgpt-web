import { join } from "node:path";
import { WindowsKnownFolderResolver, type BoundedCommandResult } from "../src/workbench/known-folders";
import { createAcceptanceContract } from "../src/workbench/mission/acceptance";

const desktop = "F:\\onedrive\\桌面";
const registry = `    Desktop    REG_EXPAND_SZ    ${desktop}\r\n`;
let powershellSpawnCount = 0;
const resolver = new WindowsKnownFolderResolver({ platform: "win32", env: { USERPROFILE: String.raw`C:\Users\PC` },
  runCommand: async command => {
    if (command === "powershell.exe") powershellSpawnCount += 1;
    return { stdout: command === "reg.exe" ? registry : "", stderr: "", status: command === "reg.exe" ? 0 : 1,
      signal: null, timedOut: false } satisfies BoundedCommandResult;
  } });
const resolution = await resolver.resolve("Desktop");
const contract = createAcceptanceContract({ missionId: "known-folder-harness", cwd: String.raw`F:\Tools\phase6-pause-fix-e2e-20260813`,
  originalUserRequest: "在真正 Windows Desktop Known Folder 创建 known_folder_harness.txt",
  knownFolder: () => resolution.path });
const target = contract.targets?.[0];
const expected = join(desktop, "known_folder_harness.txt");
const pass = target?.canonicalTargetId === "windows-known-folder:desktop/known_folder_harness.txt"
  && target.resolvedAbsolutePath === expected && powershellSpawnCount === 0;
console.log(`CANONICAL_TARGET_ID=${target?.canonicalTargetId}`);
console.log(`RESOLVED_TARGET=${target?.resolvedAbsolutePath}`);
console.log(`POWERSHELL_SPAWN_COUNT=${powershellSpawnCount}`);
console.log(`HARNESS=${pass ? "PASS" : "FAIL"}`);
if (!pass) process.exit(1);

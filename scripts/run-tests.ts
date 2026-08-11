import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

// Bun package scripts prepend a temporary `bun-node-*` compatibility shim to
// PATH and may also expose it as process.execPath. Tests intentionally reject
// that self-extract location, so resolve the first installed Bun outside the
// operating-system temp directory without calling Bun.which().
const binaryName = process.platform === "win32" ? "bun.exe" : "bun";
const tempPrefix = `${resolve(tmpdir()).toLowerCase()}${process.platform === "win32" ? "\\" : "/"}`;
const pathCandidates = (process.env.PATH ?? "")
  .split(delimiter)
  .filter(Boolean)
  .map((entry) => resolve(join(entry, binaryName)));
const stableBun = [process.execPath, ...pathCandidates].find((candidate) =>
  existsSync(candidate) && !candidate.toLowerCase().startsWith(tempPrefix)
);
if (!stableBun) throw new Error("Unable to locate an installed Bun executable outside the temporary directory");
const child = Bun.spawn([stableBun, "test", "--max-concurrency=1", "tests"], {
  cwd: resolve(import.meta.dir, ".."),
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);

import { writeFile } from "node:fs/promises";
import {
  auditTp14CodexDesktopNativeTurn,
  readCodexDesktopRolloutTail,
} from "../src/workbench/codex-desktop-native-audit";

const rolloutPath = requiredArgument("--rollout-jsonl");
const threadId = requiredArgument("--thread-id");
const sourceCommit = requiredArgument("--source-commit");
const turnId = optionalArgument("--turn-id");
const notBefore = optionalArgument("--not-before");
const outputPath = optionalArgument("--output");

if (!rolloutPath.toLowerCase().includes(threadId.toLowerCase())) {
  throw new Error("Codex Desktop rollout path is not bound to the requested thread id");
}
const tail = await readCodexDesktopRolloutTail(rolloutPath);
const report = auditTp14CodexDesktopNativeTurn(tail.records, {
  threadId,
  sourceCommit,
  ...(turnId ? { turnId } : {}),
  ...(notBefore ? { notBefore } : {}),
});
const serialized = `${JSON.stringify({
  ...report,
  rolloutTail: {
    fileSize: tail.fileSize,
    tailStart: tail.tailStart,
    truncatedPrefix: tail.truncatedPrefix,
  },
}, null, 2)}\n`;
if (outputPath) await writeFile(outputPath, serialized, { flag: "wx" });
process.stdout.write(serialized);

function requiredArgument(name: string): string {
  const value = optionalArgument(name);
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function optionalArgument(name: string): string | undefined {
  const index = Bun.argv.indexOf(name);
  return index >= 0 ? Bun.argv[index + 1] : undefined;
}

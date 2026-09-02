import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  bindTp14DesktopSchemaShadowEvidence,
  buildTp14DesktopShadowSequence,
} from "../src/workbench/codex-desktop-schema-shadow-binding";
import { verifyPinnedAppServerSchemaFiles } from "../src/workbench/app-server-shadow";
import type { Tp14CodexDesktopNativeAuditReport } from "../src/workbench/codex-desktop-native-audit";

const desktopReportPath = requiredArgument("--desktop-report");
const sourceCommit = requiredArgument("--source-commit");
const threadId = requiredArgument("--thread-id");
const turnId = requiredArgument("--turn-id");
const selectedEventSha256 = requiredArgument("--selected-event-sha256");
const outputPath = optionalArgument("--output");
const protocolRoot = resolve(import.meta.dir, "..", "docs", "protocol", "codex-0.146.1", "non-experimental");
const desktop = JSON.parse(await readFile(desktopReportPath, "utf8")) as Tp14CodexDesktopNativeAuditReport;
const schemas = await verifyPinnedAppServerSchemaFiles({
  observedCodexVersion: "0.146.1",
  combinedSchemaPath: resolve(protocolRoot, "codex_app_server_protocol.schemas.json"),
  v2SchemaPath: resolve(protocolRoot, "codex_app_server_protocol.v2.schemas.json"),
});
const expectedIdentity = { threadId, turnId, sourceCommit, selectedEventSha256 };
const envelope = bindTp14DesktopSchemaShadowEvidence({
  desktop,
  expectedIdentity,
  schemas,
  shadowEvents: buildTp14DesktopShadowSequence(expectedIdentity),
});
const serialized = `${JSON.stringify(envelope, null, 2)}\n`;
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

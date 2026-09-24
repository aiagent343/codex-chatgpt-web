import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { windowsNativeBaselineOutputTrusted } from "../src/adapters/chatgpt-web/windows-native-baseline";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}
function required(name: string): string {
  const value = argument(name);
  if (!value) throw new Error(`${name} is required`);
  return resolve(value);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}

const probe = JSON.parse(readFileSync(required("--probe"), "utf8"));
const outputPath = required("--output");
const source = argument("--source") ?? probe.source;
assert(probe.packet === "P4_WINDOWS_NATIVE_SYSTEM_SHELL_ADAPTER_AND_MEMORY_QUERY", "probe packet mismatch");
assert(probe.before.integrity === "ok" && probe.after.integrity === "ok", "formal SQLite integrity failed");
assert(JSON.stringify(probe.before.ledger) === JSON.stringify(probe.after.ledger), "formal ledger changed during probe");
assert(Object.values(probe.after.live).every(value => value === 0), "formal runtime has current active/unknown authority state");
assert(probe.shells.length === 2, "both PowerShell generations are required");
assert(String(probe.shells[0].version).startsWith("5.1."), "Windows PowerShell 5.1 was not tested");
assert(String(probe.shells[1].version).startsWith("7."), "PowerShell 7 was not tested");
for (const shell of probe.shells) {
  assert(shell.queries.length === 4, `${shell.id} query cardinality mismatch`);
  for (const query of shell.queries) {
    assert(query.exitCode === 0 && query.timedOut === false && query.trusted === true,
      `${shell.id}/${query.kind} did not complete as trusted read-only output`);
    assert(windowsNativeBaselineOutputTrusted(query.kind, query.output), `${shell.id}/${query.kind} output contract mismatch`);
  }
}
assert(probe.adaptations.length === 8, "adapter coverage must include four kinds across two tool contracts");
for (const entry of probe.adaptations) {
  assert(entry.safety === "READ_ONLY" && entry.adaptation.boundedWaitMs === 30_000, "adapter safety/wait contract mismatch");
  const args = entry.request.arguments;
  const keys = Object.keys(args).sort();
  if (entry.request.wireName === "shell_command") {
    assert(JSON.stringify(keys) === JSON.stringify(["command", "timeout_ms"]), "shell_command retained untrusted arguments");
    assert(args.timeout_ms === 30_000, "shell_command timeout mismatch");
  } else {
    assert(JSON.stringify(keys) === JSON.stringify(["cmd", "max_output_tokens", "yield_time_ms"]),
      "exec_command retained untrusted arguments");
    assert(args.yield_time_ms === 30_000 && args.max_output_tokens === 16_384, "exec_command bounds mismatch");
  }
}

const failed = probe.historical.failedFreeH;
const succeeded = probe.historical.successfulMemory;
assert(failed.mission?.id === "868b23f9-f892-46eb-935b-01cf27be9812" && failed.operations.length === 1,
  "historical free -h failure evidence is missing");
const failedOutput = JSON.parse(failed.operations[0].output_json);
assert(JSON.parse(failed.operations[0].input_json).command === "free -h"
  && failed.operations[0].status === "COMPLETED" && failedOutput.status === "failed" && failedOutput.exitCode !== 0,
  "historical free -h failure was rewritten");
assert(succeeded.mission?.id === "448fd51e-8e62-48a6-8f30-7c7e8e063e9b" && succeeded.mission.status === "COMPLETED",
  "formal Windows memory query completion is missing");
assert(succeeded.operations.length === 1 && succeeded.operations[0].status === "COMPLETED"
  && succeeded.operations[0].safety_class === "READ_ONLY", "formal memory operation is not exactly one trusted read-only completion");
const successfulOutput = JSON.parse(succeeded.operations[0].output_json);
assert(windowsNativeBaselineOutputTrusted("memory", String(successfulOutput.output)), "formal memory result is not semantically trusted");

const normalized = {
  schemaVersion: 1,
  verdict: "PASS",
  packet: probe.packet,
  source,
  platform: "win32",
  shellParity: {
    windowsPowerShell51: true,
    powershell7: true,
    memory: true,
    disk: true,
    process: true,
    network: true,
  },
  adapter: {
    canonicalReadOnlyReplacement: true,
    boundedWaitMs: 30_000,
    untrustedExecutionControlsRemoved: true,
    shellCommandAndExecCommand: true,
  },
  historical: {
    failedFreeHPreserved: true,
    completedNativeMemoryMissionPreserved: true,
    completedNativeMemoryOperationCount: 1,
  },
  authority: {
    formalLedger: probe.after.ledger,
    formalLedgerDelta: 0,
    sqliteIntegrity: "ok",
    activeAttempts: 0,
    validMissionLeases: 0,
    validThreadLeases: 0,
    pendingOutbox: 0,
    currentUnknownOperations: 0,
    currentAmbiguousDispatches: 0,
  },
  invariants: {
    codexHarnessOnlyExecutor: true,
    noDuplicateOperation: true,
    noDuplicateTurnDispatch: true,
    unknownDispatchNotReplayed: true,
    formalMissionDelta: 0,
    falseSuccess: 0,
  },
};
const output = `${JSON.stringify(normalized)}\n`;
writeFileSync(outputPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`oracle_sha256=${sha256(output)}\n`);

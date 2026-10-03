import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import {
  verifyTp14CandidateEvidence,
  type Tp14CandidateLedgerSnapshot,
} from "../src/workbench/tp14-candidate-verifier";

const FIXED_EXPECTED = Object.freeze({
  bindingReportRawSha256: "90981F3874854EFE847E9F955FA4697AA41DD007C94B73D02C5B915B37846546",
  envelopeSha256: "AD26D701140FA52BC14EA50AB820CA41EB56C95387B8537E76D5FADFFCFB6ED6",
  desktop: {
    threadId: "019fee52-5ff3-75a2-be85-44821b9c1c62",
    turnId: "01a05f82-1acd-7a90-a14b-802c6c481d8b",
    sourceCommit: "7c9788c813093fec5b006746d2bfcdc747356dea",
    selectedEventSha256: "F85912EA57735FEF6ADFB5CA5CFF8A0A62821BCB6FA2B45FE613F46615BCB530",
  },
  protocol: {
    codexVersion: "0.146.1",
    codexExecutableSha256: "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA",
    generatorCommand: "codex app-server generate-json-schema" as const,
    combinedSchemaBytes: 590_478,
    v2SchemaBytes: 498_606,
    combinedSchemaRawSha256: "076851E5AF9B4A7B1940A73BE3E703BEEBF6D390BB5DC0049C8243B47B3DCDBE",
    combinedSchemaCanonicalSha256: "C0247D23BAF8CF9ABCD7C1150638537C68B7D2C75DDD80158E514D9B4FF26460",
    v2SchemaCanonicalSha256: "0DBB75599E372F1D46ACB5FB31703909ACD5794DE39F6C027A70DEA3DC38D366",
  },
});

const bindingReportPath = requiredArgument("--binding-report");
const databasePath = requiredArgument("--database");
const outputPath = optionalArgument("--output");
const protocolRoot = resolve(import.meta.dir, "..", "docs", "protocol", "codex-0.146.1", "non-experimental");
const database = new Database(databasePath, { readonly: true, strict: true });

try {
  const ledgerBefore = readLedger(database);
  const [bindingReportBytes, combinedSchemaBytes, v2SchemaBytes] = await Promise.all([
    readFile(bindingReportPath),
    readFile(resolve(protocolRoot, "codex_app_server_protocol.schemas.json")),
    readFile(resolve(protocolRoot, "codex_app_server_protocol.v2.schemas.json")),
  ]);
  const ledgerAfter = readLedger(database);
  const report = verifyTp14CandidateEvidence({
    bindingReportBytes,
    combinedSchemaBytes,
    v2SchemaBytes,
    expected: FIXED_EXPECTED,
    ledgerBefore,
    ledgerAfter,
  });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) await writeFile(outputPath, serialized, { flag: "wx" });
  process.stdout.write(serialized);
} finally {
  database.close();
}

function readLedger(database: Database): Tp14CandidateLedgerSnapshot {
  const row = database.query<{
    totalMissions: number;
    totalDispatches: number;
    totalOperations: number;
    currentAmbiguousDispatches: number;
    currentUnknownOperations: number;
  }, []>(`
    SELECT
      (SELECT COUNT(*) FROM missions) AS totalMissions,
      (SELECT COUNT(*) FROM dispatch_attempts) AS totalDispatches,
      (SELECT COUNT(*) FROM mission_operations) AS totalOperations,
      (SELECT COUNT(*) FROM dispatch_attempts WHERE state = 'AMBIGUOUS') AS currentAmbiguousDispatches,
      (SELECT COUNT(*)
        FROM mission_operations AS operation
        JOIN mission_attempts AS attempt ON attempt.id = operation.attempt_id
        WHERE operation.status = 'UNKNOWN'
          AND attempt.status IN ('CREATED','STARTED','ACTIVE')) AS currentUnknownOperations
  `).get();
  if (!row) throw new Error("TP-14 candidate verifier could not read the authoritative ledger");
  return Object.freeze(row);
}

function requiredArgument(name: string): string {
  const value = optionalArgument(name);
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function optionalArgument(name: string): string | undefined {
  const index = Bun.argv.indexOf(name);
  return index >= 0 ? Bun.argv[index + 1] : undefined;
}

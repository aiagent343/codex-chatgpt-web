import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { unzipSync } from "fflate";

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

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex").toUpperCase();
}

function utf16HexStrings(pdf: string): string[] {
  return [...pdf.matchAll(/<FEFF([0-9A-F]+)>\s*Tj/g)].map(match => {
    const bytes = Buffer.from(match[1]!, "hex");
    let value = "";
    for (let index = 0; index < bytes.length; index += 2) value += String.fromCharCode(bytes.readUInt16BE(index));
    return value;
  });
}

const fixture = required("--fixture");
const oracle = JSON.parse(readFileSync(required("--oracle"), "utf8"));
const reportPath = argument("--report") ? resolve(argument("--report")!) : null;
assert(oracle.verdict === "PASS" && oracle.invariants?.formalLedgerDelta === 0, "oracle did not pass");

const docx = readFileSync(resolve(fixture, oracle.outputs.docx.filename));
const pdf = readFileSync(resolve(fixture, oracle.outputs.pdf.filename));
assert(docx.subarray(0, 2).toString("binary") === "PK", "DOCX is not an OPC ZIP package");
assert(pdf.subarray(0, 8).toString("latin1") === "%PDF-1.4", "PDF header mismatch");
assert(sha256(docx) === oracle.outputs.docx.sha256 && sha256(pdf) === oracle.outputs.pdf.sha256,
  "independent output hash differs from oracle");

const archive = unzipSync(docx);
const names = Object.keys(archive).sort();
assert(names.includes("[Content_Types].xml") && names.includes("word/document.xml")
  && names.includes("word/styles.xml") && names.includes("word/_rels/document.xml.rels"),
"DOCX is missing required OPC parts");
const documentXml = Buffer.from(archive["word/document.xml"]!).toString("utf8");
const relationshipsXml = Buffer.from(archive["word/_rels/document.xml.rels"]!).toString("utf8");
assert(!/TargetMode\s*=\s*["']External["']/i.test(relationshipsXml), "DOCX contains an external relationship");
assert((documentXml.match(/<w:tbl>/g) ?? []).length === 1, "DOCX table count mismatch");
assert((documentXml.match(/<w:br w:type="page"\/>/g) ?? []).length === 1, "DOCX page-break count mismatch");
for (const text of ["智罗盘文档输出验收", "DOCX", "PDF", "Unicode 内容：中文、Résumé、Δ、完成。"])
  assert(documentXml.includes(text), `DOCX semantic evidence is missing: ${text}`);

const pdfText = pdf.toString("latin1");
const declaredPages = Number(/\/Type \/Pages \/Count (\d+)/.exec(pdfText)?.[1]);
const pageObjects = (pdfText.match(/\/Type \/Page(?!s)/g) ?? []).length;
const decodedLines = utf16HexStrings(pdfText);
assert(declaredPages === 2 && pageObjects === 2, "PDF page count mismatch");
assert(!/\/(?:URI|Launch|JavaScript|EmbeddedFile)\b/.test(pdfText), "PDF contains an active-content token");
for (const text of ["智罗盘文档输出验收", "DOCX  |  ready", "PDF  |  ready", "Unicode 内容：中文、Résumé、Δ、完成。"])
  assert(decodedLines.includes(text), `PDF semantic evidence is missing: ${text}`);

const report = {
  schemaVersion: 1,
  verdict: "PASS",
  independentImplementation: true,
  slice: "P5_DOCX_PDF_OUTPUT_AND_PREVIEW_R2",
  checked: {
    docx: { sha256: sha256(docx), requiredParts: names.length, tables: 1, explicitPageBreaks: 1, externalRelationships: 0 },
    pdf: { sha256: sha256(pdf), version: "1.4", pages: declaredPages, activeContentTokens: 0 },
    semanticEvidence: { docx: 4, pdf: 4 },
  },
  invariants: {
    byteHashesMatchOracle: true,
    documentStructuresReadable: true,
    safeContentOnly: true,
    formalLedgerDelta: 0,
    falseSuccess: 0,
  },
};
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`verifier_sha256=${sha256(output)}\n`);

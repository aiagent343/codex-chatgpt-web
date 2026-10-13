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
function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}

const fixture = required("--fixture");
const oracle = JSON.parse(readFileSync(required("--oracle"), "utf8"));
const reportPath = argument("--report") ? resolve(argument("--report")!) : null;
assert(oracle.verdict === "PASS" && oracle.invariants?.formalLedgerDelta === 0, "oracle did not pass");
assert(oracle.finalExact?.bytes === 591
  && oracle.finalExact.sha256 === "E36D79EF80F8C537254364DF8A599A6C1461D425C30721CF1E705F48F438BC5D",
"frozen FINAL_EXACT authority mismatch");
const docx = readFileSync(resolve(fixture, oracle.artifact.filename));
assert(sha256(docx) === oracle.artifact.sha256, "DOCX bytes do not match oracle");
const archive = unzipSync(docx);
const requiredParts = ["word/document.xml", "word/_rels/document.xml.rels", "word/numbering.xml",
  "word/header1.xml", "word/footer1.xml"];
for (const part of requiredParts) assert(Boolean(archive[part]), `DOCX part is missing: ${part}`);
const xml = (name: string) => Buffer.from(archive[name]!).toString("utf8");
const document = xml("word/document.xml");
const relationships = xml("word/_rels/document.xml.rels");
const numbering = xml("word/numbering.xml");
assert(!/TargetMode=["']External["']/i.test(relationships), "DOCX contains an external relationship");
assert(/<w:headerReference\b[^>]*r:id="rId3"/.test(document)
  && /Type="[^"]+\/header" Target="header1\.xml"/.test(relationships), "DOCX header binding is invalid");
assert(/<w:footerReference\b[^>]*r:id="rId4"/.test(document)
  && /Type="[^"]+\/footer" Target="footer1\.xml"/.test(relationships), "DOCX footer binding is invalid");
assert(xml("word/header1.xml").includes("DOCX_HEADER_EE1C8EF_EF547E0A2175"), "DOCX header text mismatch");
assert(xml("word/footer1.xml").includes("DOCX_FOOTER_EE1C8EF_EF547E0A2175"), "DOCX footer text mismatch");
assert((document.match(/<w:numPr>/g) ?? []).length === 3, "DOCX list item cardinality mismatch");
assert((numbering.match(/<w:numFmt w:val="bullet"\/>/g) ?? []).length === 1, "DOCX bullet numbering mismatch");
assert((document.match(/<w:br w:type="page"\/>/g) ?? []).length === 1, "DOCX page-break cardinality mismatch");
for (const value of ["智罗盘 DOCX 真实用户旅程", "DOCX_TOOL_RESULT_EE1C8EF_EF547E0A2175",
  "稳定运行 ✓ / 中文 / Ω", "DOCX_PAGE_TWO_EE1C8EF_EF547E0A2175"]) {
  assert(document.includes(value), `DOCX body evidence is missing: ${value}`);
}
const report = { schemaVersion: 1, verdict: "PASS", independentImplementation: true,
  packet: oracle.packet, artifact: { filename: oracle.artifact.filename, bytes: docx.byteLength, sha256: sha256(docx) },
  checked: { requiredParts, headerReferences: 1, footerReferences: 1, listItems: 3,
    bulletDefinitions: 1, explicitPageBreaks: 1, externalRelationships: 0 },
  invariants: { exactFinalAuthority: true, nativeSemanticParts: true, formalLedgerDelta: 0, falseSuccess: 0 } };
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`verifier_sha256=${sha256(output)}\n`);

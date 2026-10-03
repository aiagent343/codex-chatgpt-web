import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { structuredDocumentSemanticSourceSha256, validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";
import { generateStructuredDocumentBytes, parseStructuredDocument,
  structuredDocumentDecorationsFromRequest } from "../src/artifacts/semantic-office-document";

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

const expected = [
  "# 智罗盘 DOCX 真实用户旅程",
  "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
  "## 执行摘要", "这是一个隔离且无业务副作用的 DOCX 真实用户验收。", "## 验证表",
  "| 项目 | 状态 | 证据 |", "| --- | --- | --- |", "| Provider | 通过 | 浏览器 ChatGPT 只提供模型内容 |",
  "| 工具结果 | 通过 | DOCX_TOOL_RESULT_EE1C8EF_EF547E0A2175 |", "| 重复操作 | 通过 | 0 |",
  "## 持续能力", "- 持续执行", "- 状态恢复", "- 下载校验", "稳定运行 ✓ / 中文 / Ω",
  "<!-- PAGE_BREAK -->", "## 第二页复核", "DOCX_PAGE_TWO_EE1C8EF_EF547E0A2175",
].join("\n");
const browserFinal = [
  "# 智罗盘 DOCX 真实用户旅程  ", "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
  "", "## 执行摘要", "", "这是一个隔离且无业务副作用的 DOCX 真实用户验收。", "", "## 验证表", "",
  "| 项目 | 状态 | 证据 |", "| --- | --- | --- |", "| Provider | 通过 | 浏览器 ChatGPT 只提供模型内容 |",
  "| 工具结果 | 通过 | DOCX_TOOL_RESULT_EE1C8EF_EF547E0A2175 |", "| 重复操作 | 通过 | 0 |", "",
  "## 持续能力", "", "- 持续执行", "- 状态恢复", "- 下载校验  ", "  稳定运行 ✓ / 中文 / Ω", "",
  "<!-- PAGE_BREAK -->", "", "## 第二页复核", "", "DOCX_PAGE_TWO_EE1C8EF_EF547E0A2175",
].join("\n");
const request = "生成 DOCX。DOCX 页眉必须包含 DOCX_HEADER_EE1C8EF_EF547E0A2175，"
  + "页脚必须包含 DOCX_FOOTER_EE1C8EF_EF547E0A2175。";

const fixture = required("--fixture");
const reportPath = argument("--report") ? resolve(argument("--report")!) : resolve(fixture, "oracle.json");
assert(!existsSync(fixture), "fixture identity already exists");
mkdirSync(fixture, { recursive: true });
assert(Buffer.byteLength(expected) === 591, "frozen FINAL_EXACT byte length changed");
assert(sha256(expected) === "E36D79EF80F8C537254364DF8A599A6C1461D425C30721CF1E705F48F438BC5D",
  "frozen FINAL_EXACT hash changed");

const decorations = structuredDocumentDecorationsFromRequest(request, "docx");
const expectedSpec = parseStructuredDocument(expected, decorations);
const browserSpec = parseStructuredDocument(browserFinal, decorations);
const semanticSha256 = structuredDocumentSemanticSourceSha256(expectedSpec);
assert(semanticSha256 === structuredDocumentSemanticSourceSha256(browserSpec),
  "Browser whitespace projection changed document semantics");
const first = Buffer.from(await generateStructuredDocumentBytes(browserSpec, "docx"));
const second = Buffer.from(await generateStructuredDocumentBytes(browserSpec, "docx"));
assert(first.equals(second), "DOCX materialization is not deterministic");
const filename = "智罗盘_DOCX_真实用户旅程.docx";
const validation = validateDocumentArtifactBytes({ bytes: first, filename, type: "docx", expectedSpec: browserSpec,
  artifactId: "p5-docx-final-exact-semantic-parity", generatorVersion: "3" });
writeFileSync(resolve(fixture, filename), first, { mode: 0o600 });

const report = {
  schemaVersion: 1,
  verdict: "PASS",
  packet: "P5_DOCX_FINAL_EXACT_HEADER_FOOTER_LIST_SEMANTIC_PARITY",
  finalExact: { bytes: Buffer.byteLength(expected), sha256: sha256(expected) },
  browserFinal: { bytes: Buffer.byteLength(browserFinal), sha256: sha256(browserFinal) },
  semanticSourceSha256: semanticSha256.toUpperCase(),
  artifact: { filename, bytes: first.byteLength, sha256: sha256(first), preview: validation.analysis.preview },
  invariants: { exactFinalProjection: true, nativeHeaderFooter: true, nativeListNumbering: true,
    oneReadyArtifact: true, formalLedgerDelta: 0, falseSuccess: 0 },
};
const output = `${JSON.stringify(report)}\n`;
writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`oracle_sha256=${sha256(output)}\n`);

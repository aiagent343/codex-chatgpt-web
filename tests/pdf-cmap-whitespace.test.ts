import { expect, test } from "bun:test";
import { analyzeSafeDocument, PDF_MIME } from "../src/documents/safe-document";
import { parseStructuredDocument, generateStructuredDocumentBytes } from "../src/artifacts/semantic-office-document";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";

function cmapPdf(range: string, text = "000100020003"): Uint8Array {
  return Buffer.from(`%PDF-1.4
1 0 obj << /Type /Page /Resources << /Font << /F1 2 0 R >> >> /Contents 4 0 R >> endobj
2 0 obj << /Type /Font /ToUnicode 3 0 R >> endobj
3 0 obj << >> stream
begincmap
${range}
endcmap
endstream
endobj
4 0 obj << >> stream
BT /F1 12 Tf <${text}> Tj ET
endstream
endobj
%%EOF`, "latin1");
}

test("CMap array destinations retain multi-codepoint ligatures and UTF-16 surrogate pairs with PDF whitespace", () => {
  const bytes = cmapPdf("1 beginbfrange\n<0001> <0003> [<0066 0069> <D83D\\nDE00> <4E2D>]\nendbfrange".replace("\\n", "\n"));
  expect(analyzeSafeDocument({filename:"map.pdf",mimeType:PDF_MIME,bytes}).extractedText).toBe("[PDF page 1] fi😀中");
});

test("CMap bfchar destinations accept whitespace without changing character identity", () => {
  const bytes = cmapPdf("3 beginbfchar\n<0001> <0066\t0069>\n<0002> <D83D DE00>\n<0003> <4E2D>\nendbfchar");
  expect(analyzeSafeDocument({filename:"map.pdf",mimeType:PDF_MIME,bytes}).extractedText).toBe("[PDF page 1] fi😀中");
});

test("CMap range cardinality and malformed destinations still fail closed", () => {
  for (const destinations of ["[<0066 0069> <4E2D>]", "[<0066 0069> <0041> <4E2D> <0042>]", "[<0066 0069> <XYZ> <4E2D>]"]) {
    expect(() => analyzeSafeDocument({filename:"bad.pdf",mimeType:PDF_MIME,
      bytes:cmapPdf(`1 beginbfrange\n<0001> <0003> ${destinations}\nendbfrange`)})).toThrow();
  }
});

test("real PDFKit serializer roundtrips Latin ligatures next to Chinese and non-BMP text", async () => {
  const spec=parseStructuredDocument("# 字体回读\n\noffice efficient file affine shuffle ffi fi fl 😀 中文");
  const bytes=await generateStructuredDocumentBytes(spec,"pdf");
  const checked=validateDocumentArtifactBytes({bytes,filename:"ligatures.pdf",type:"pdf",expectedSpec:spec});
  expect(checked.analysis.extractedText).toContain("office efficient file affine shuffle ffi fi fl 😀 中文");
});

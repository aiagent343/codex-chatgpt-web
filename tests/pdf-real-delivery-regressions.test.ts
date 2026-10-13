import { expect, test } from "bun:test";
import { generateStructuredDocumentBytes, parseStructuredDocument } from "../src/artifacts/semantic-office-document";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";

test("recognizes GFM table delimiter cells with one or more hyphens", () => {
  for (const delimiter of ["| - | - |", "| --: | :-- |", "| :---: | --- |"] ) {
    const spec = parseStructuredDocument(`# Table\n\n| Name | Value |\n${delimiter}\n| A | B |`);
    expect(spec.blocks[1]).toEqual({kind: "table", rows: [["Name", "Value"], ["A", "B"]]});
  }
  for (const delimiter of ["| : | - |", "| --x | - |", "| - - | - |"] ) {
    const spec = parseStructuredDocument(`# Text\n\n| Name | Value |\n${delimiter}\n| A | B |`);
    expect(spec.blocks[1]?.kind).toBe("paragraph");
  }
});

test("embeds a fixed fallback for mathematical subscripts without replacing source characters", async () => {
  const source = "# Unicode fallback\n\n中文 Pₜ / Hₜ，x₀ + xₐ ≤ 1，Ω ✓";
  const spec = parseStructuredDocument(source);
  const bytes = await generateStructuredDocumentBytes(spec, "pdf");
  const result = validateDocumentArtifactBytes({bytes,filename:"fallback.pdf",type:"pdf",expectedSpec:spec});
  expect(result.analysis.extractedText).toContain("Pₜ / Hₜ");
  expect(result.analysis.extractedText).toContain("x₀ + xₐ ≤ 1");
  expect(result.analysis.preview.fontResourceCount).toBe(4);
  expect(result.analysis.preview.embeddedFontCount).toBe(4);
  expect(result.analysis.preview.toUnicodeFontCount).toBe(4);
  const unsupported = parseStructuredDocument(`# Missing\n\n${String.fromCodePoint(0x10ffff)}`);
  await expect(generateStructuredDocumentBytes(unsupported,"pdf")).rejects.toThrow("font coverage");
}, 120_000);

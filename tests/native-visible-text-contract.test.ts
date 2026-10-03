import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const workerSource = readFileSync(
  new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url),
  "utf8",
);

const adapterSource = readFileSync(
  new URL("../src/adapters/chatgpt-web/index.ts", import.meta.url),
  "utf8",
);

const launcherHelperClientSource = readFileSync(
  new URL("../src/adapters/chatgpt-web/launcher-helper-client.ts", import.meta.url),
  "utf8",
);

const browserHelperMainSource = readFileSync(
  new URL("../src/adapters/chatgpt-web/browser-helper-main.ts", import.meta.url),
  "utf8",
);

test("native Responses machine decisions use lossless DOM text instead of rendered whitespace or Markdown", () => {
  expect(workerSource).toContain('responseTextMode?: "markdown" | "visible-text" | "protocol-text";');
  expect(workerSource).toContain(
    'protocolText: protectedToolFrame ?? renderedRoots',
  );
  expect(workerSource).toContain(
    '? markdownBuffer.observe(snapshot.markdownSegments)',
  );
  expect(workerSource).toContain(
    'if (turn.responseTextMode === "protocol-text") {',
  );
  expect(workerSource).toContain(
    "snapshot.protocolText, snapshot.fullHtml, snapshot.toolFrameProtected,",
  );
  expect(adapterSource).toContain('responseTextMode: "protocol-text",');
});

test("launcher helper preserves the native response text mode across IPC", () => {
  expect(launcherHelperClientSource).toContain(
    "responseTextMode: turn.responseTextMode,",
  );
  expect(browserHelperMainSource).toContain(
    'responseTextMode?: BrowserTurn["responseTextMode"];',
  );
  expect(browserHelperMainSource).toContain(
    'message.turn.responseTextMode !== "markdown"',
  );
  expect(browserHelperMainSource).toContain(
    'message.turn.responseTextMode !== "visible-text"',
  );
  expect(browserHelperMainSource).toContain(
    'message.turn.responseTextMode !== "protocol-text"',
  );
  expect(browserHelperMainSource).toContain(
    "responseTextMode: message.turn.responseTextMode,",
  );
});

test("ordinary browser turns retain Markdown as the default response path", () => {
  expect(workerSource).toContain(
    'turn.responseTextMode === "markdown";',
  );
  expect(workerSource).toContain("const final = markdownBuffer.finish();");
  expect(workerSource).toContain("finalText = final.markdown;");
});

test("unprotected terminal protocol replies retain bounded structure before page release", () => {
  const method = workerSource.slice(workerSource.indexOf("private async responsePresentationDiagnostic("),
    workerSource.indexOf("private async responseDomSnapshot("));
  expect(method).toContain("visited > 120 || depth > 16");
  expect(method).toContain('kind: !text.trim()');
  expect(method).toContain('"json-language-label" : "redacted"');
  expect(method).not.toContain(".getAttribute(");
  expect(method).not.toContain("innerHTML");
  const terminal = workerSource.slice(workerSource.indexOf('if (turn.responseTextMode === "protocol-text") {'));
  expect(terminal.indexOf('diagnostics.record("protocol-presentation-structure"'))
    .toBeLessThan(terminal.indexOf("finalText = chatGptProtocolTextFromDom("));
  expect(terminal).toContain('if (!snapshot.toolFrameProtected) {');
});

test("JSON toolbar allowance remains inside the single response-owned code presentation", () => {
  const presentation = workerSource.slice(workerSource.indexOf("let protectedToolFrame:"),
    workerSource.indexOf("responsePresent: true,", workerSource.indexOf("let protectedToolFrame:")));
  expect(presentation).toContain('outsideCode?.closest("[data-markdown-copy]")');
  expect(presentation).toContain("codePresentation?.firstElementChild === headers[0]");
  expect(presentation).toContain('codePresentation.querySelectorAll("code").length === 1');
  expect(presentation).toContain('widgetBody.firstElementChild === code');
  expect(presentation).toContain('(outsideCode?.closest("pre") ?? outsideCode)?.remove()');
  expect(presentation).toContain('if (!(outside.textContent ?? "").trim())');
  expect(presentation).toContain('JSON.parse(codeBlocks[0]!.textContent ?? "")');
  expect(presentation).not.toContain('replaceAll("JSON"');
});

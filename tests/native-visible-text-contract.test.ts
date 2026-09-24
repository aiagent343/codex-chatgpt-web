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
    'protocolText: renderedRoots',
  );
  expect(workerSource).toContain(
    '? markdownBuffer.observe(snapshot.markdownSegments)',
  );
  expect(workerSource).toContain(
    'if (turn.responseTextMode === "protocol-text") {',
  );
  expect(workerSource).toContain(
    "finalText = chatGptProtocolTextFromDom(snapshot.protocolText, snapshot.fullHtml);",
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

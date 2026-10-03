const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright-core");

const descriptorPath = path.join(
  os.homedir(),
  ".codex-chatgpt-web",
  "runtime",
  "launcher-browser.json",
);
const descriptor = JSON.parse(fs.readFileSync(descriptorPath, "utf8"));
const lengths = process.argv.slice(2).map(Number).filter(Number.isSafeInteger);
const probeLengths = lengths.length > 0
  ? lengths
  : [100_000, 150_000, 180_000, 200_000, 220_000, 250_000, 300_000];

function sha256(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function commonPrefix(left, right) {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  return index;
}

function commonSuffix(left, right, prefixLength) {
  let length = 0;
  while (
    length < left.length - prefixLength
    && length < right.length - prefixLength
    && left[left.length - 1 - length] === right[right.length - 1 - length]
  ) length += 1;
  return length;
}

function syntheticPayload(length) {
  const head = `HEAD_${length}_SENTINEL_中文\\\"'\n`;
  const tail = `\nTAIL_${length}_SENTINEL_终点\\\"'`;
  const block = [
    "ASCII abc XYZ 0123 中文路径 C:\\A\\.hidden\\file \"quoted\" 'single' ",
    "JSON:{\"k\":\"值\\\\path\",\"n\":123} ",
    `URL:https://example.com/page/${length} `,
  ].join("");
  let value = head;
  let blocks = 0;
  while (value.length + block.length + tail.length <= length) {
    value += block;
    blocks += 1;
    if (blocks % 64 === 0 && value.length + 1 + tail.length <= length) value += "\n";
  }
  return value + "x".repeat(length - value.length - tail.length) + tail;
}

async function main() {
  const traceId = `capacity-probe-${crypto.randomUUID()}`;
  const control = async (phase, extra = {}) => {
    const response = await fetch(`${descriptor.control.endpoint}/v1/turn/${phase}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.control.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ phase, traceId, helperPid: process.pid, ...extra }),
    });
    if (!response.ok) throw new Error(`Launcher capacity-probe control ${phase} failed: HTTP ${response.status}`);
    return response.json().catch(() => ({}));
  };
  const started = await control("start");
  let browser;
  try {
    browser = await chromium.connectOverCDP(descriptor.endpoint, { timeout: 30_000 });
    const pages = browser.contexts().flatMap(context => context.pages());
    const pageStates = await Promise.all(pages.map(async page => ({
      page,
      surfaceId: await page.evaluate(() => globalThis.__CODEX_WEB_GPT_SURFACE_ID__).catch(() => undefined),
    })));
    const page = pageStates.find(candidate => candidate.surfaceId === started.surfaceId)?.page;
    if (!page) throw new Error("Launcher ChatGPT page was not found");
    const results = [];
    try {
      for (const requestedChars of probeLengths) {
        await page.goto("https://chatgpt.com/?temporary-chat=true", {
          waitUntil: "domcontentloaded",
          timeout: 60_000,
        });
        let composer = page.locator(
          '[contenteditable="true"][data-virtualkeyboard="true"], #prompt-textarea, textarea[data-id="root"]',
        ).filter({ visible: true }).first();
        await composer.waitFor({ state: "visible", timeout: 30_000 });
        await page.waitForTimeout(2_500);
        composer = page.locator(
          '[contenteditable="true"][data-virtualkeyboard="true"], #prompt-textarea, textarea[data-id="root"]',
        ).filter({ visible: true }).first();
        await composer.fill("");
        await page.waitForTimeout(250);
        composer = page.locator(
          '[contenteditable="true"][data-virtualkeyboard="true"], #prompt-textarea, textarea[data-id="root"]',
        ).filter({ visible: true }).first();
        const source = syntheticPayload(requestedChars);
        await composer.focus();
        const focused = await composer.evaluate(element => (
          document.activeElement === element || element.contains(document.activeElement)
        ));
        if (!focused) throw new Error("ChatGPT composer did not retain focus for the capacity probe");
        for (let offset = 0; offset < source.length; offset += 200_000) {
          await page.keyboard.insertText(source.slice(offset, offset + 200_000));
        }
        await page.waitForTimeout(800);
        const observed = await composer.evaluate(element => {
          const clone = element.cloneNode(true);
          clone.querySelectorAll(
            '[data-id^="plugin:"][data-keyword], [data-inline-selection-pill-cursor-target]',
          ).forEach(part => part.remove());
          const attached = [...clone.childNodes]
            .map(child => child.textContent ?? "")
            .join("\n")
            .trimStart();
          return {
            attached,
            innerText: element.innerText || "",
            textContent: element.textContent || "",
            htmlChars: element.innerHTML.length,
            children: [...element.childNodes].map((child, index) => ({
              index,
              node: child.nodeName,
              textChars: (child.textContent || "").length,
              head: (child.textContent || "").slice(0, 80),
              tail: (child.textContent || "").slice(-80),
            })),
          };
        });
        const firstMismatch = commonPrefix(source, observed.attached);
        const suffix = commonSuffix(source, observed.attached, firstMismatch);
        const spaceNormalized = observed.attached.replaceAll("\u00a0", " ");
        const normalizedFirstMismatch = commonPrefix(source, spaceNormalized);
        const normalizedSuffix = commonSuffix(source, spaceNormalized, normalizedFirstMismatch);
        const result = {
          requestedChars,
          sourceChars: source.length,
          sourceBytes: Buffer.byteLength(source, "utf8"),
          sourceSha256: sha256(source),
          composerChars: observed.attached.length,
          composerBytes: Buffer.byteLength(observed.attached, "utf8"),
          composerSha256: sha256(observed.attached),
          innerTextChars: observed.innerText.length,
          innerTextSha256: sha256(observed.innerText),
          textContentChars: observed.textContent.length,
          textContentSha256: sha256(observed.textContent),
          firstMismatch,
          commonSuffixChars: suffix,
          spaceNormalizedSha256: sha256(spaceNormalized),
          spaceNormalizedFirstMismatch: normalizedFirstMismatch,
          spaceNormalizedCommonSuffixChars: normalizedSuffix,
          spaceNormalizedExact: spaceNormalized === source,
          normalizedExpectedWindow: source.slice(
            Math.max(0, normalizedFirstMismatch - 200),
            normalizedFirstMismatch + 200,
          ),
          normalizedObservedWindow: spaceNormalized.slice(
            Math.max(0, normalizedFirstMismatch - 200),
            normalizedFirstMismatch + 200,
          ),
          expectedWindow: source.slice(Math.max(0, firstMismatch - 200), firstMismatch + 200),
          observedWindow: observed.attached.slice(Math.max(0, firstMismatch - 200), firstMismatch + 200),
          headSentinelMatches: observed.attached.startsWith(`HEAD_${requestedChars}_SENTINEL_`),
          tailSentinelMatches: observed.attached.endsWith(`TAIL_${requestedChars}_SENTINEL_终点\\\"'`),
          htmlChars: observed.htmlChars,
          childCount: observed.children.length,
          children: observed.children.length <= 12
            ? observed.children
            : observed.children.slice(-8),
        };
        results.push(result);
        process.stdout.write(`${JSON.stringify({ type: "composer-capacity-point", ...result })}\n`);
      }
    } finally {
      await page.goto("https://chatgpt.com/?temporary-chat=true", {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      }).catch(() => {});
    }
    const summary = {
      version: 1,
      capturedAt: new Date().toISOString(),
      url: page.url(),
      insertChunkChars: 200_000,
      submitted: false,
      contentProfile: "mixed-ascii-chinese-backslash-quotes-newlines-json-random-sentinels",
      results: results.map(result => ({
        requestedChars: result.requestedChars,
        sourceBytes: result.sourceBytes,
        sourceSha256: result.sourceSha256,
        composerBytes: result.composerBytes,
        composerSha256: result.composerSha256,
        firstMismatch: result.firstMismatch,
        commonSuffixChars: result.commonSuffixChars,
        spaceNormalizedFirstMismatch: result.spaceNormalizedFirstMismatch,
        spaceNormalizedCommonSuffixChars: result.spaceNormalizedCommonSuffixChars,
        spaceNormalizedExact: result.spaceNormalizedExact,
        headSentinelMatches: result.headSentinelMatches,
        tailSentinelMatches: result.tailSentinelMatches,
      })),
    };
    const outputDir = path.join(os.homedir(), ".codex-chatgpt-web", "diagnostics", "composer-capacity");
    fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, `capacity-${Date.now()}.json`);
    fs.writeFileSync(outputPath, `${JSON.stringify(summary, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    process.stdout.write(`${JSON.stringify({ ...summary, outputPath }, null, 2)}\n`);
  } finally {
    await browser?.close().catch(() => {});
    await control("end", { status: "completed" }).catch(() => {});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

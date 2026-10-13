import { expect, test } from "bun:test";
import { ChatGptBrowserWorker } from "../src/adapters/chatgpt-web/browser-worker";

const worker = ChatGptBrowserWorker.prototype as any;
const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const images = [{ ref: "page-1", imageUrl }];
const zip = { name: "request.zip", mimeType: "application/zip", buffer: Buffer.from("context"), kind: "context" };

test("attachments are uploaded together before long text expands the composer", async () => {
  const events: string[] = [], uploads: any[] = [];
  const prompt = { images }, plan = { composerText: "long text".repeat(10000), files: [zip], tier: "zip" };
  const receiver = {
    attachFiles: async (_page: unknown, p: unknown, files: unknown[], kind: string) => {
      expect(events).not.toContain("prompt");
      events.push("files"); uploads.push({ p, files, kind });
    },
    attachPrompt: async (_page: unknown, text: string) => { expect(text).toBe(plan.composerText); events.push("prompt"); },
  };
  await worker.attachTransportPlan.call(receiver, {}, prompt, plan, false, { capture: async (_p: unknown, s: string) => events.push(s), record: () => {} });
  expect(uploads).toHaveLength(1);
  expect(uploads[0].p).toBe(prompt);
  expect(uploads[0].files).toEqual([zip]);
  expect(events.indexOf("files")).toBeLessThan(events.indexOf("prompt"));
});

test("page-only review also attaches images before inline task text", async () => {
  const events: string[] = [];
  await worker.attachTransportPlan.call({
    attachFiles: async (_page: unknown, prompt: {images: unknown[]}, files: unknown[]) => { expect(prompt.images).toEqual(images); expect(files).toEqual([]); events.push("files"); },
    attachPrompt: async () => events.push("prompt"),
  }, {}, { images }, { files: [], composerText: "inline", tier: "direct" }, false, { capture: async () => {}, record: () => {} });
  expect(events).toEqual(["files", "prompt"]);
});

test("attachment failure does not insert or submit a prompt", async () => {
  let inserted = false;
  await expect(worker.attachTransportPlan.call({
    attachFiles: async () => { throw Error("upload failed before dispatch"); },
    attachPrompt: async () => { inserted = true; },
  }, {}, { images }, { files: [], composerText: "inline", tier: "direct" }, false, { capture: async () => {}, record: () => {} })).rejects.toThrow("upload failed");
  expect(inserted).toBeFalse();
});

test("aggregate attachment capacity is checked before any mutation", async () => {
  let mutated = false;
  await expect(worker.attachTransportPlan.call({
    attachFiles: async () => { mutated = true; }, attachPrompt: async () => { mutated = true; },
  }, {}, { images: Array.from({length: 11}, (_, i) => ({ref: `p-${i}`, imageUrl})) }, { files: [zip], composerText: "inline", tier: "zip" }, false, { capture: async () => {}, record: () => {} })).rejects.toThrow();
  expect(mutated).toBeFalse();
});

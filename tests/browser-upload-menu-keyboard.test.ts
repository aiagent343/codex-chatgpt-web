import { expect, test } from "bun:test";
import { ChatGptBrowserWorker } from "../src/adapters/chatgpt-web/browser-worker";

// Q29 real failure: Enter closed the menu without dispatching a file chooser.
// The transport now uploads before long text, using normal pointer actionability.
const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const imagePrompt = { images: [{ ref: "review-page-1", imageUrl }] };
const zip = { name: "request.zip", mimeType: "application/zip", buffer: Buffer.from("fixture"), kind: "context" };
const attach = (ChatGptBrowserWorker.prototype as unknown as {
  attachFiles(page: unknown, prompt: unknown, files?: unknown[], kind?: string): Promise<void>;
}).attachFiles;

function fixture(options: { legacy?: boolean; chooserError?: boolean; clickError?: boolean; missingTile?: boolean } = {}) {
  const events: string[] = [];
  const uploaded: Array<Array<{ name: string }>> = [];
  const tile = (name: string): any => ({
    or: () => tile(name),
    filter: () => tile(name),
    isVisible: async () => !options.legacy,
    waitFor: async () => {
      events.push(`tile:${name}`);
      if (options.missingTile) throw new Error("tile missing");
    },
  });
  const upload: any = {
    filter: () => upload,
    click: async (args: {timeout: number}) => { expect(args.timeout).toBe(20_000); events.push("pointer-click"); if (options.clickError) throw new Error("ComposerBannerPortal intercepts pointer events"); },
    press: async (key: string) => {
      expect(key).toBe("Enter");
      events.push(`key:${key}`);
      throw new Error("Enter is not a supported upload activation");
    },
  };
  const opener: any = {
    filter: () => opener,
    click: async () => { events.push("open-menu"); },
  };
  const form = {
    getByRole: (role: string, args: { name: string; exact: boolean }) => {
      expect(args.exact).toBeTrue();
      if (role === "button" && args.name === "添加文件等内容") return opener;
      expect(["button", "group"]).toContain(role);
      return tile(args.name);
    },
    locator: () => ({ filter: () => ({ isEnabled: async () => true }) }),
  };
  const composer = { locator: () => form };
  const setFiles = async (files: Array<{ name: string }>) => {
    events.push("set-files"); uploaded.push(files);
  };
  const page = {
    locator: (selector: string) => {
      if (selector === '[role="alert"]') return { allInnerTexts: async () => [] };
      expect(selector).toBe('input[data-testid="upload-photos-input"]');
      return { count: async () => options.legacy ? 1 : 0, waitFor: async () => {}, setInputFiles: setFiles };
    },
    getByRole: (role: string, args: { name: RegExp; exact: boolean }) => {
      expect(role).toBe("button"); expect(args.exact).toBeTrue();
      expect(args.name.test("添加照片和文件 从电脑上传")).toBeTrue();
      expect(args.name.test("添加照片和文件 从计算机上传")).toBeTrue();
      expect(args.name.test("从云盘上传")).toBeFalse();
      return upload;
    },
    waitForEvent: async (event: string) => {
      expect(event).toBe("filechooser"); events.push("chooser-listener");
      if (options.chooserError) { events.push("chooser-rejected"); throw new Error("filechooser did not open"); }
      events.push("chooser-settled"); return { setFiles };
    },
  };
  return { events, uploaded, run: (prompt: unknown, files: unknown[] = [], kind = "images") =>
    attach.call({ activeComposer: async () => composer }, page, prompt, files, kind) };
}

test("ZIP and page images use one ordinary pointer activation with unchanged files", async () => {
  const f = fixture();
  await f.run(imagePrompt, [zip], "context");
  expect(f.uploaded.map(files => files.map(file => file.name))).toEqual([["request.zip", "review-page-1.png"]]);
  expect(f.events.filter(event => event === "pointer-click")).toHaveLength(1);
  expect(f.events).not.toContain("key:Enter");
  expect(f.events.indexOf("chooser-listener")).toBeLessThan(f.events.indexOf("pointer-click"));
  expect(f.events).toContain("tile:移除 request.zip");
});

test("legacy file input remains supported without opening the menu", async () => {
  const f = fixture({ legacy: true });
  await f.run(imagePrompt);
  expect(f.uploaded[0]!.map(file => file.name)).toEqual(["review-page-1.png"]);
  expect(f.events).not.toContain("open-menu");
});

test("covered pointer activation fails closed, settles the chooser and never force-clicks or retries", async () => {
  const f = fixture({ clickError: true });
  await expect(f.run(imagePrompt)).rejects.toThrow("ComposerBannerPortal");
  expect(f.events).toContain("chooser-settled");
  expect(f.events.filter(event => event === "pointer-click")).toHaveLength(1);
  expect(f.uploaded).toHaveLength(0);
});

test("missing chooser is not represented as an accepted upload", async () => {
  const f = fixture({ chooserError: true });
  await expect(f.run(imagePrompt)).rejects.toThrow("filechooser did not open");
  expect(f.events).toContain("chooser-rejected");
  expect(f.uploaded).toHaveLength(0);
});

test("missing image tile still fails closed after the chooser accepted bytes", async () => {
  const f = fixture({ missingTile: true });
  await expect(f.run(imagePrompt)).rejects.toMatchObject({ attachmentKind: "images" });
  expect(f.uploaded).toHaveLength(1);
});

test("empty attachment list does not touch the composer", async () => {
  const f = fixture();
  await f.run({ images: [] });
  expect(f.events).toEqual([]);
});

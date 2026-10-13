import { expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { captureFailureAccessibilityTree } from "../src/adapters/chatgpt-web/browser-worker";

type Node = { nodeId: string; parentId?: string; childIds?: string[]; ignored?: boolean;
  role: { value: string }; name?: { value: string } };
const node = (id: string, role: string, name = "", parentId?: string, childIds?: string[]): Node =>
  ({ nodeId: id, role: { value: role }, name: { value: name }, parentId, childIds });
async function capture(nodes: Node[]) {
  let detached = 0;
  const page = { context: () => ({ newCDPSession: async () => ({
    send: async (method: string) => { expect(method).toBe("Accessibility.getFullAXTree"); return { nodes }; },
    detach: async () => { detached++; },
  }) }) } as unknown as Page;
  const result = await captureFailureAccessibilityTree(page) as Array<{ nodeId: string; name: string }>;
  expect(detached).toBe(1);
  expect(result.length).toBeLessThanOrEqual(400);
  expect(new Set(result.map(n => n.nodeId)).size).toBe(result.length);
  return result;
}

test("long prompts cannot evict a visible error alert, its ownership chain or retry control", async () => {
  const nodes = [
    node("root", "RootWebArea", "", undefined, ["main"]),
    node("main", "main", "", "root", ["turn"]),
    node("turn", "generic", "", "main", ["alert"]),
    node("alert", "alert", "", "turn", ["text", "retry"]),
    node("text", "StaticText", "Unknown error", "alert"),
    node("retry", "button", "重试", "alert"),
    ...Array.from({ length: 600 }, (_, i) => node(`prompt-${i}`, "StaticText", `prompt ${i}`, "main")),
    node("composer", "textbox", "询问 ChatGPT", "main"),
  ];
  const result = await capture(nodes);
  for (const id of ["root", "main", "turn", "alert", "text", "retry", "composer"])
    expect(result.some(n => n.nodeId === id)).toBe(true);
});

test("prioritized diagnostics retain redaction and are not classification or retry authority", async () => {
  const result = await capture([
    node("alert", "alert", "<codex_context_json>private fixture</codex_context_json> call_123456789012345"),
    ...Array.from({ length: 450 }, (_, i) => node(`tail-${i}`, "StaticText", "tail")),
  ]);
  expect(result.find(n => n.nodeId === "alert")?.name)
    .toBe("<codex_context_json>[redacted]</codex_context_json> call_[redacted]");
});

test("no-alert pages retain the bounded tail and ignored nodes stay excluded", async () => {
  const nodes = Array.from({ length: 450 }, (_, i) => node(String(i), "StaticText", String(i)));
  nodes.push({ ...node("ignored", "alert", "hidden"), ignored: true });
  const result = await capture(nodes);
  expect(result.map(n => n.nodeId)).toEqual(nodes.slice(50, 450).map(n => n.nodeId));
});

test("large, cyclic alert graphs stay bounded and unique", async () => {
  const nodes = Array.from({ length: 700 }, (_, i) => node(String(i), "alert", "Unknown error",
    String((i + 1) % 700), [String((i + 699) % 700)]));
  expect((await capture(nodes)).length).toBe(400);
});

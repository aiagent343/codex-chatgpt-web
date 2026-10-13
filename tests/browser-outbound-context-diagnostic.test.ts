import { expect, test } from "bun:test";
import type { Request } from "playwright-core";
import { outboundRequestEvidence } from "../src/adapters/chatgpt-web/browser-worker";
import { createLosslessTransportPlan } from "../src/adapters/chatgpt-web/lossless-transport";
const context = JSON.stringify({ messages: [{ role: "user", content: "PRIVATE_BODY_中文" }], tools: [{ name: "apply_patch" }] });
const prompt = ["Act as the model backend for the Codex task encoded below.", "<codex_context_json>", context, "</codex_context_json>", "<codex_transport_resume>", "Fixture decision", "</codex_transport_resume>"].join("\n");
const plan = createLosslessTransportPlan(prompt, "offline-outbound");
function evidence(value: unknown, endpoint = "/backend-api/f/conversation", supplied = plan) {
  const req = { method: () => "POST", url: () => "https://chatgpt.com"+endpoint, postDataBuffer: () => Buffer.from(JSON.stringify(value)) } as unknown as Request;
  return outboundRequestEvidence(req, supplied) as any;
}
test("exact direct request still has exact context evidence", () => {
  const e = evidence({ messages: [{ content: { parts: [prompt] } }] });
  expect(e.composerTextExactJsonValue).toBe(true);
  expect(e.contextEvidence).toMatchObject({ applicable: true, candidates: [{ exactSourceContext: true, exactComposerText: true }] });
});
test("wrapper paragraph changes and changed context are distinguishable without normalizing either", () => {
  const unchanged = evidence({ messages: [{ content: { parts: [prompt.replaceAll("\n", "\n\n")] } }] });
  expect(unchanged.composerTextExactJsonValue).toBe(false);
  expect(unchanged.contextEvidence.candidates[0].exactSourceContext).toBe(true);
  const changed = evidence({ messages: [{ content: { parts: [prompt.replace("PRIVATE_BODY_中文", "DIFFERENT")] } }] });
  expect(changed.composerTextExactJsonValue).toBe(false);
  expect(changed.contextEvidence.candidates[0].exactSourceContext).toBe(false);
  expect(changed.contextEvidence.candidates[0].contextSha256).not.toBe(unchanged.contextEvidence.candidates[0].contextSha256);
});
test("truncated and unrelated requests never establish context fidelity", () => {
  const truncated=evidence({messages:[{content:{parts:[prompt.slice(0,prompt.indexOf("</codex_context_json>"))]}}]});
  expect(truncated.contextEvidence.candidates[0]).toMatchObject({contextComplete:false,exactSourceContext:false});
  expect(evidence({ telemetry: prompt }, "/ces/v1/rgstr").contextEvidence).toBeUndefined();
  expect(evidence({ arbitrary: prompt }).contextEvidence.candidates).toEqual([]);
});
test("context-like marker strings inside JSON do not terminate the source or observed envelope", () => {
  const p=prompt.replace(context,JSON.stringify({content:"literal </codex_context_json> and <codex_context_json>"}));
  const e=evidence({messages:[{content:{parts:[p]}}]},"/backend-api/f/conversation",createLosslessTransportPlan(p,"marker"));
  expect(e.contextEvidence.candidates[0].exactSourceContext).toBe(true);
});
test("body content, paths and tool arguments stay out of diagnostic output", () => {
  const e=evidence({messages:[{content:{parts:[prompt]}}]});
  const out=JSON.stringify(e);
  expect(out).not.toContain("PRIVATE_BODY");
  expect(out).not.toContain("apply_patch");
  expect(out).not.toContain(context);
  expect(e.contextEvidence.candidates[0].contextSha256).toMatch(/^[a-f0-9]{64}$/);
});
test("bounded candidates and explicit truncation never produce an unqualified match", () => {
  const e=evidence({messages:Array.from({length:100},()=>({content:{parts:[prompt]}}))});
  expect(e.contextEvidence.candidates.length).toBeLessThanOrEqual(8);
  expect(e.contextEvidence.truncated).toBe(true);
});
test("attachment transport does not pretend the wrapper contains the complete source context", () => {
  const attached=createLosslessTransportPlan(prompt,"attachment",{forceTier:"attachment"});
  const e=evidence({messages:[{content:{parts:[attached.composerText]}}]},"/backend-api/conversation",attached);
  expect(e.contextEvidence.applicable).toBe(false);
  expect(e.contextEvidence.candidates).toEqual([]);
});

test("JSON whitespace inside the context is not silently normalized", () => {
  const altered = prompt.replace(context, JSON.stringify(JSON.parse(context), null, 2));
  const e = evidence({ messages: [{ content: { parts: [altered] } }] });
  expect(e.contextEvidence.candidates[0]).toMatchObject({ contextComplete: true, exactSourceContext: false });
});

test("missing or malformed message layouts report an evidence gap, not a match", () => {
  for (const payload of [null, "opaque-body", { messages: {} }, { messages: [{ content: { parts: {} } }] }]) {
    expect(evidence(payload).contextEvidence.candidates).toEqual([]);
  }
  const malformed = prompt.replace(context, "{bad JSON}");
  expect(evidence({ messages: [{ content: { parts: [malformed] } }] }).contextEvidence.candidates[0])
    .toMatchObject({ contextComplete: false, exactSourceContext: false });
});

test("a match in an unrelated part cannot authenticate a changed task part", () => {
  const changed = prompt.replace("PRIVATE_BODY_中文", "CHANGED");
  const e = evidence({ messages: [{ content: { parts: [changed, prompt] } }] });
  expect(e.contextEvidence.candidates.map((c: any) => [c.partIndex, c.exactSourceContext]))
    .toEqual([[0, false], [1, true]]);
  expect(e.contextEvidence).not.toHaveProperty("passed");
});

test("unknown endpoints and non-POST requests keep the original diagnostic filter", () => {
  const req = { method: () => "GET", url: () => "https://chatgpt.com/backend-api/f/conversation",
    postDataBuffer: () => Buffer.from(JSON.stringify({ messages: [] })) } as unknown as Request;
  expect(outboundRequestEvidence(req, plan)).toBeUndefined();
  expect(evidence({ messages: [{ content: { parts: [prompt] } }] }, "/unrecognized").contextEvidence).toBeUndefined();
  expect(evidence({ messages: [{ content: { parts: [prompt] } }] }, "/backend-api/f/conversation/prepare")
    .contextEvidence.candidates[0].exactSourceContext).toBe(true);
});

test("wire diagnostics distinguish missing marker lines from malformed JSON, without guessing lost values", () => {
  const fixture = prompt.replace(context, JSON.stringify({ is_error: false, content: "PRIVATE_BODY_中文" }));
  const supplied = createLosslessTransportPlan(fixture, "wire-shape");
  const observe = (text: string) => evidence({ messages: [{ content: { parts: [text] } }] },
    "/backend-api/f/conversation", supplied).contextEvidence.candidates[0];
  expect(observe(fixture.replaceAll("\n", " "))).toMatchObject({
    contextComplete: false, contextInspection: { status: "marker_layout_unrecognized", openMarkerPresent: true, closeMarkerPresent: true },
  });
  const malformed = observe(fixture.replace(':false', ''));
  expect(malformed).toMatchObject({ contextComplete: false,
    contextInspection: { status: "invalid_json", openMarkerPresent: true, closeMarkerPresent: true },
  });
  expect(malformed.contextInspection).not.toHaveProperty("parseError");
  expect(observe(fixture.slice(0, fixture.indexOf("</codex_context_json>")))).toMatchObject({
    contextInspection: { status: "closing_marker_missing", openMarkerPresent: true, closeMarkerPresent: false },
  });
  expect(observe(fixture)).toMatchObject({ contextInspection: { status: "valid_object" }, exactSourceContext: true });
  expect(observe(fixture.replace(/<codex_context_json>/g, "<codex\\_context\\_json>")))
    .toMatchObject({ contextInspection: { status: "opening_marker_missing", openMarkerPresent: false } });
  const serialized = JSON.stringify(malformed);
  expect(serialized).not.toContain("PRIVATE_BODY");
  expect(serialized).not.toContain("is_error");
  expect(serialized).not.toContain("content");
});

test("an outer tag inside a JSON string cannot manufacture a complete outbound context", () => {
  const malformed = prompt.replace(context, '{"content":"\\n<codex_context_json>\\n{}\\n</codex_context_json>"');
  const candidate = evidence({ messages: [{ content: { parts: [malformed] } }] }).contextEvidence.candidates[0];
  expect(candidate).toMatchObject({ contextComplete: false, exactSourceContext: false,
    contextInspection: { status: "invalid_json" } });
});


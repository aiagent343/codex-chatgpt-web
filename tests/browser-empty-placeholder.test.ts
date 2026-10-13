import { expect, test } from "bun:test";
import { ChatGptTurnDomHealthTracker, ChatGptCompletionTracker } from "../src/adapters/chatgpt-web/browser-worker";

const placeholder = { responsePresent: true, running: true, currentText: "", completionActionVisible: false };
const missing = { ...placeholder, responsePresent: false };

test("empty transient response shell is not a previously delivered answer", () => {
  // 2026-10-09 nr-5e97f98e3f4f-frame-r1: temporary response selector matched,
  // then disappeared for 65s while the visible Stop control remained present.
  // Both screenshots show a pending blue dot, not an answer or completion action.
  const health = new ChatGptTurnDomHealthTracker(60_000, 15_000);
  const complete = new ChatGptCompletionTracker(1000);
  expect(health.update(placeholder, 0)).toBeUndefined();
  expect(complete.update(placeholder, 0)).toBe(false);
  for (const now of [1000, 30000, 66000, 120000]) {
    expect(health.update(missing, now)).toBeUndefined();
    expect(complete.update(missing, now)).toBe(false);
  }
  const answer = { ...placeholder, running: false, currentText: "真实回复", completionActionVisible: true };
  expect(health.update(answer, 121000)).toBeUndefined();
  expect(complete.update(answer, 121000)).toBe(false);
  expect(complete.update(answer, 122000)).toBe(true);
});

test("a real partial answer disappearing still fails, even if Stop is visible", () => {
  const health = new ChatGptTurnDomHealthTracker(1000);
  expect(health.update({ ...placeholder, currentText: "真实部分回复" }, 0)).toBeUndefined();
  expect(health.update(missing, 100)).toBeUndefined();
  expect(health.update(missing, 1100)).toContain("DOM disappeared");
});

test("pending shell does not permit success or unbounded wait once generation stops", () => {
  const health = new ChatGptTurnDomHealthTracker(1000);
  health.update(placeholder, 0);
  expect(health.update(missing, 60000)).toBeUndefined();
  expect(health.update({ ...missing, running: false }, 61000)).toBeUndefined();
  expect(health.update({ ...missing, running: false }, 62000)).toContain("did not create a response DOM");
});

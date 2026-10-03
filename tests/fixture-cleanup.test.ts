import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOwnedFixtures } from "./helpers/fixture-cleanup";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("overlapping cleanup hooks own their roots before either await resumes", async () => {
  const firstGate = deferred();
  const handles = [{ stop: () => firstGate.promise }];
  const roots = ["first-owned-fixture"];
  const removed: string[] = [];
  const first = cleanupOwnedFixtures(handles, roots, path => { removed.push(path); });
  expect(handles).toEqual([]);
  expect(roots).toEqual([]);
  roots.push("second-owned-fixture");
  handles.push({ stop: async () => {} });
  await cleanupOwnedFixtures(handles, roots, path => { removed.push(path); });
  expect(removed).toEqual(["second-owned-fixture"]);
  firstGate.resolve();
  await first;
  expect(removed).toEqual(["second-owned-fixture", "first-owned-fixture"]);
});

test("failed stop never deletes its root or consumes the following fixture", async () => {
  const gate = deferred();
  const failure = new Error("close failed");
  const handles = [{ stop: async () => { await gate.promise; throw failure; } }];
  const roots = ["failed-owned-fixture"];
  const removed: string[] = [];
  const first = cleanupOwnedFixtures(handles, roots, path => { removed.push(path); });
  const result = first.then(() => null, error => error);
  roots.push("next-owned-fixture");
  gate.resolve();
  expect(await result).toBe(failure);
  expect(removed).toEqual([]);
  expect(roots).toEqual(["next-owned-fixture"]);
  await cleanupOwnedFixtures(handles, roots, path => { removed.push(path); });
  expect(removed).toEqual(["next-owned-fixture"]);
});

test("an actual open SQLite fixture is not deleted by a later cleanup batch", async () => {
  const firstRoot = mkdtempSync(join(tmpdir(), "cww-cleanup-owned-first-"));
  const secondRoot = mkdtempSync(join(tmpdir(), "cww-cleanup-owned-second-"));
  const database = new Database(join(firstRoot, "test.sqlite"), { create: true });
  database.exec("CREATE TABLE evidence(value TEXT); INSERT INTO evidence VALUES ('preserved')");
  const gate = deferred();
  let closed = false;
  const handles = [{ stop: async () => { await gate.promise; database.close(true); closed = true; } }];
  const roots = [firstRoot];
  const remove = (root: string) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const first = cleanupOwnedFixtures(handles, roots, remove);
  try {
    roots.push(secondRoot);
    await cleanupOwnedFixtures(handles, roots, remove);
    expect(existsSync(secondRoot)).toBe(false);
    expect(existsSync(firstRoot)).toBe(true);
    expect(closed).toBe(false);
    expect(database.query("SELECT value FROM evidence").get()).toEqual({ value: "preserved" });
    gate.resolve();
    await first;
    expect(closed).toBe(true);
    expect(existsSync(firstRoot)).toBe(false);
  } finally {
    gate.resolve();
    await first;
    for (const root of [firstRoot, secondRoot]) if (existsSync(root)) remove(root);
  }
});

test("real cleanup errors remain failures and do not trigger hidden retries", async () => {
  const failure = new Error("EBUSY");
  let attempts = 0;
  const result = cleanupOwnedFixtures([], ["owned-fixture"], () => { attempts += 1; throw failure; });
  expect(await result.then(() => null, error => error)).toBe(failure);
  expect(attempts).toBe(1);
});

import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { openCheckpointInitialization, startupDatabaseCheckpoint } from "../src/workbench/checkpoint-initialization";
import { launchWorkbench } from "../src/workbench/server";
import { takeRecoveryDatabaseCheckpoint, takeRecoveryStorageCheckpoint } from "../src/runtime-startup";
const { readRecoveryStorageCheckpoint } = require("../launcher/electron/recovery-checkpoint-reader.cjs");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    const rel = relative(resolve(tmpdir()), resolve(root));
    if (!rel || rel.startsWith("..") || rel.includes(sep) || !basename(root).startsWith("zlp-storage-handoff-")) throw Error("unsafe fixture cleanup");
    rmSync(root, { recursive: true });
  }
});
function checkpoint(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    return { database: startupDatabaseCheckpoint(db), storage: readRecoveryStorageCheckpoint({ db, workbenchRoot: resolve(path, "..") }).storageCheckpointSha256 as string };
  } finally { db.close(true); }
}
function seed() {
  const root = mkdtempSync(join(tmpdir(), "zlp-storage-handoff-")); roots.push(root);
  const path = join(root, "workbench.sqlite"), db = new WorkbenchDatabase(path);
  const conversation = db.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  db.appendMessage(conversation.id, "USER", "synthetic unchanged history\r\n中文\n"); db.close();
  const artifacts = join(root, "artifacts"), attachments = join(root, "attachments"), journal = join(root, "mission-recovery.jsonl");
  mkdirSync(artifacts, { recursive: true }); mkdirSync(attachments, { recursive: true });
  const file = join(attachments, "input.txt"), bytes = Buffer.from("\ufeff中文\r\n\nexact\n");
  writeFileSync(file, bytes); writeFileSync(journal, "");
  return { root, path, artifacts, attachments, journal, file, bytes, ...checkpoint(path) };
}
const options = (f: ReturnType<typeof seed>) => ({ startupMode: "recovery-dependency" as const,
  recoveryDatabaseCheckpoint: f.database, recoveryStorageCheckpoint: f.storage });
function assertReleased(f: ReturnType<typeof seed>) {
  const db = new Database(f.path, { readwrite: true });
  try {
    expect(startupDatabaseCheckpoint(db)).toBe(f.database);
    db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK");
  } finally { db.close(true); }
}
test("real startup preserves bytes, holds SQLite writer and leaves task admission closed", async () => {
  const f = seed(), handle = launchWorkbench({ port: 0, dataDir: f.root, codexHome: join(f.root, "codex"), ...options(f),
    assetDir: join(import.meta.dir, "../src/workbench/web") });
  try {
    expect(handle.health()).toMatchObject({ acceptingTurns: false, activeTurns: 0, startupMode: "recovery-dependency" });
    const db = new Database(f.path, { readwrite: true });
    try { db.exec("PRAGMA busy_timeout=0"); expect(() => db.exec("BEGIN IMMEDIATE")).toThrow("locked"); } finally { db.close(true); }
    expect(readFileSync(f.file)).toEqual(f.bytes);
    expect(checkpoint(f.path)).toEqual({ database: f.database, storage: f.storage });
  } finally { await handle.stop(); }
  assertReleased(f);
});
const mutations: [string, (f: ReturnType<typeof seed>) => void][] = [
  ["new Artifact member after preparation", f => writeFileSync(join(f.artifacts, "SYNTHETIC_AFTER_PREPARATION.md"), "new")],
  ["new attachment member", f => writeFileSync(join(f.attachments, "new.txt"), "new")],
  ["removed attachment", f => unlinkSync(f.file)],
  ["renamed attachment", f => renameSync(f.file, f.file + ".renamed")],
  ["same size different bytes", f => writeFileSync(f.file, Buffer.alloc(f.bytes.length, 120))],
  ["new empty directory", f => mkdirSync(join(f.artifacts, "empty"))],
  ["journal append", f => writeFileSync(f.journal, "unregistered\n")],
  ["file hardlink", f => linkSync(f.file, join(f.root, "hardlink"))],
  ["directory junction", f => symlinkSync(f.attachments, join(f.artifacts, "alias"), process.platform === "win32" ? "junction" : "dir")],
];
for (const [label, mutate] of mutations) test("actual constructor rejects " + label + " before startup writes", () => {
  const f = seed(); mutate(f);
  expect(() => new WorkbenchDatabase(f.path, options(f))).toThrow();
  assertReleased(f);
});
test("removed empty directory changes the scope, although file count is unchanged", () => {
  const f = seed(), empty = join(f.artifacts, "empty"); mkdirSync(empty);
  const prepared = checkpoint(f.path); rmdirSync(empty);
  expect(() => new WorkbenchDatabase(f.path, { ...options(f), recoveryStorageCheckpoint: prepared.storage })).toThrow("storage scope changed");
  assertReleased(f);
});
test("change during initialization refuses finish and rolls back without releasing writer early", () => {
  const f = seed(), guard = openCheckpointInitialization(f.path, f.database, { ddl: [], writes: [], zeroRowWrites: [] }, f.storage);
  const writer = new Database(f.path, { readwrite: true });
  try {
    writer.exec("PRAGMA busy_timeout=0");
    writeFileSync(join(f.artifacts, "during-initialization.md"), "new");
    expect(() => guard.finish()).toThrow("storage scope changed");
    expect(() => guard.finish()).toThrow("not active");
    expect(() => writer.exec("BEGIN IMMEDIATE")).toThrow("locked");
  } finally { guard.close(); writer.close(true); }
  assertReleased(f);
});
test("existing writer and committed SQLite drift cannot cross the owner acquisition", () => {
  const f = seed(), writer = new Database(f.path, { readwrite: true });
  try {
    writer.exec("BEGIN IMMEDIATE");
    expect(() => new WorkbenchDatabase(f.path, options(f))).toThrow("locked");
    writer.exec("UPDATE messages SET content='committed drift'; COMMIT");
    expect(() => new WorkbenchDatabase(f.path, options(f))).toThrow("stale checkpoint");
    writer.exec("BEGIN IMMEDIATE; ROLLBACK");
  } finally { writer.close(true); }
});
test("DB-only primitive is a negative control, not a filesystem or production permit", () => {
  const f = seed(); writeFileSync(join(f.artifacts, "not-in-original-scope.md"), "new");
  const dbOnly = new WorkbenchDatabase(f.path, { startupMode: "recovery-dependency", recoveryDatabaseCheckpoint: f.database });
  try { expect(startupDatabaseCheckpoint(dbOnly.sqlite)).toBe(f.database); } finally { dbOnly.close(); }
  expect(() => new WorkbenchDatabase(f.path, options(f))).toThrow("storage scope changed");
  assertReleased(f);
});
test("scope check does not pretend to be a continuous directory write fence", () => {
  const f = seed(), db = new WorkbenchDatabase(f.path, options(f));
  try {
    // Honest limit: membership may change AFTER the two startup checks. A future
    // controller must revalidate at the real handoff; this is not global prevention.
    writeFileSync(join(f.artifacts, "after-ready.md"), "not physically blocked");
    expect(checkpoint(f.path).storage).not.toBe(f.storage);
  } finally { db.close(); }
  assertReleased(f);
});
test("storage collector requires a pinned read transaction and never accepts declaration alone", () => {
  const f = seed(), db = new Database(f.path, { readonly: true });
  try {
    expect(() => readRecoveryStorageCheckpoint({ db, workbenchRoot: f.root })).toThrow();
    db.exec("PRAGMA query_only=ON");
    expect(() => readRecoveryStorageCheckpoint({ db, workbenchRoot: f.root })).toThrow();
    db.exec("BEGIN"); expect(readRecoveryStorageCheckpoint({ db, workbenchRoot: f.root }).storageCheckpointSha256).toBe(f.storage);
  } finally { db.close(true); }
});
test("CLI requires paired exact hashes; no normal, unpaired, duplicate or alternate syntax", () => {
  const db = "ab".repeat(32), storage = "cd".repeat(32);
  const args = ["--recovery-database-checkpoint", db, "--recovery-storage-checkpoint", storage];
  const database = takeRecoveryDatabaseCheckpoint(args, "recovery-dependency");
  expect(takeRecoveryStorageCheckpoint(args, "recovery-dependency", database)).toBe(storage.toUpperCase()); expect(args).toEqual([]);
  expect(takeRecoveryStorageCheckpoint([], "normal")).toBeUndefined();
  for (const args of [[], ["--recovery-storage-checkpoint"], ["--recovery-storage-checkpoint", "bad"],
    ["--recovery-storage-checkpoint=" + storage], ["--recovery-storage-checkpoint", storage, "--recovery-storage-checkpoint", storage]]) {
    expect(() => takeRecoveryStorageCheckpoint(args, "recovery-dependency", db)).toThrow("paired");
  }
  expect(() => takeRecoveryStorageCheckpoint(["--recovery-storage-checkpoint", storage], "normal", db)).toThrow("paired");
  expect(() => takeRecoveryStorageCheckpoint(["--recovery-storage-checkpoint", storage], "recovery-dependency")).toThrow("paired");
  const f = seed();
  expect(() => new WorkbenchDatabase(f.path, { recoveryStorageCheckpoint: storage })).toThrow("checkpoint-bound");
  expect(() => launchWorkbench({ dataDir: f.root, recoveryStorageCheckpoint: storage, database: {} as never })).toThrow("checkpoint-bound");
});

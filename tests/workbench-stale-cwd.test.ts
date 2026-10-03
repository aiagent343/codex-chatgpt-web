import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { existingAbsoluteDirectory, explicitWorkspaceDirectory, resolveNewConversationCwd } from "../src/workbench/cwd";
import { WorkbenchDatabase } from "../src/workbench/database";
import { launchWorkbench, type WorkbenchServerHandle } from "../src/workbench/server";
import { cleanupOwnedFixtures } from "./helpers/fixture-cleanup";

const roots: string[] = [];
const handles: WorkbenchServerHandle[] = [];

afterEach(async () => {
  await cleanupOwnedFixtures(handles, roots, root => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

function temporaryRoot(prefix = "cww-stale-cwd-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function session(handle: WorkbenchServerHandle): Promise<{ cookie: string; headers: Headers }> {
  const response = await fetch(handle.url);
  const html = await response.text();
  const cookie = response.headers.get("set-cookie")!.split(";", 1)[0]!;
  const csrf = /name="workbench-csrf" content="([^"]+)"/.exec(html)![1]!;
  return { cookie, headers: new Headers({
    cookie, origin: handle.url, "x-workbench-csrf": csrf, "content-type": "application/json",
  }) };
}

async function create(handle: WorkbenchServerHandle, headers: Headers, body: Record<string, unknown>) {
  const response = await fetch(`${handle.url}/api/conversations`, {
    method: "POST", headers, body: JSON.stringify({ model: "chatgpt-web/medium", effort: "medium", ...body }),
  });
  return { response, payload: await response.json() };
}

describe("Workbench stale CWD recovery", () => {
  test("valid explicit CWD is preserved exactly after normalization", () => {
    const root = temporaryRoot();
    const result = resolveNewConversationCwd({ explicitCwd: root, homeDirectory: root });
    expect(result).toMatchObject({ cwd: resolve(root), source: "explicit", fallbackUsed: false });
    expect(existingAbsoluteDirectory(root)).toBe(resolve(root));
  });

  test("relative and nonexistent absolute candidates fall back to a recent valid CWD", () => {
    const recent = temporaryRoot();
    for (const candidate of ["relative/path", join(recent, "deleted")]) {
      const result = resolveNewConversationCwd({ explicitCwd: candidate, recentCwd: recent, homeDirectory: recent });
      expect(result).toMatchObject({ cwd: resolve(recent), source: "recent", fallbackUsed: true, invalidCandidate: candidate });
    }
  });

  test("fallback order prefers product default before home and always returns an existing path", () => {
    const productDefault = temporaryRoot();
    const home = temporaryRoot();
    const result = resolveNewConversationCwd({
      explicitCwd: join(productDefault, "missing"), recentCwd: "not/absolute", productDefaultCwd: productDefault, homeDirectory: home,
    });
    expect(result).toMatchObject({ cwd: resolve(productDefault), source: "product_default" });
    expect(existsSync(result.cwd)).toBe(true);
  });

  test("home directory is the final safe fallback when every earlier candidate is stale", () => {
    const home = temporaryRoot();
    const result = resolveNewConversationCwd({
      explicitCwd: join(home, "missing-explicit"),
      recentCwd: join(home, "missing-recent"),
      productDefaultCwd: join(home, "missing-default"),
      homeDirectory: home,
    });
    expect(result).toMatchObject({ cwd: resolve(home), source: "home", fallbackUsed: true });
    expect(existsSync(result.cwd)).toBe(true);
  });

  test("deleted selected-history CWD cannot block API conversation creation", async () => {
    const root = temporaryRoot();
    const fallback = join(root, "fallback");
    mkdirSync(fallback);
    const deleted = join(root, "deleted-history");
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const history = database.createConversation({ cwd: deleted, model: "chatgpt-web/high", effort: "high" });
    const handle = launchWorkbench({ port: 0, dataDir: root, database, defaultCwd: fallback, homeDirectory: fallback });
    handles.push(handle);
    const { cookie, headers } = await session(handle);
    const created = await create(handle, headers, { cwd: deleted });
    expect(created.response.status).toBe(201);
    expect(created.payload.cwdResolution).toMatchObject({ source: "product_default", fallbackUsed: true });
    expect(created.payload.conversation.cwd).toBe(resolve(fallback));
    const old = await fetch(`${handle.url}/api/conversations/${history.id}`, { headers: { cookie } });
    const oldPayload = await old.json();
    expect(oldPayload.cwdExists).toBe(false);
    expect(oldPayload.conversation.cwd).toBe(deleted);
  });

  test("temporary E2E CWD never changes the persistent new-conversation default", async () => {
    const root = temporaryRoot();
    const fallback = join(root, "fallback");
    const temporaryE2e = join(root, "zhiluopan-phase4-test");
    mkdirSync(fallback); mkdirSync(temporaryE2e);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const handle = launchWorkbench({ port: 0, dataDir: root, database, defaultCwd: fallback, homeDirectory: fallback });
    handles.push(handle);
    const { headers } = await session(handle);
    expect((await create(handle, headers, { cwd: temporaryE2e })).response.status).toBe(201);
    rmSync(temporaryE2e, { recursive: true, force: true });
    const next = await create(handle, headers, {});
    expect(next.payload.conversation.cwd).toBe(resolve(fallback));
    expect(database.getMeta("new_conversation_cwd")).toBeNull();
  });

  test("only an explicit remembered valid CWD becomes the recent default", async () => {
    const root = temporaryRoot();
    const fallback = join(root, "fallback");
    const chosen = join(root, "chosen");
    mkdirSync(fallback); mkdirSync(chosen);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const handle = launchWorkbench({ port: 0, dataDir: root, database, defaultCwd: fallback, homeDirectory: fallback });
    handles.push(handle);
    const { headers } = await session(handle);
    await create(handle, headers, { cwd: chosen, rememberCwd: true });
    const next = await create(handle, headers, {});
    expect(next.payload.cwdResolution.source).toBe("recent");
    expect(next.payload.conversation.cwd).toBe(resolve(chosen));
  });

  test("restart ignores a stale persisted recent CWD while preserving old history", async () => {
    const root = temporaryRoot();
    const fallback = join(root, "fallback");
    const stale = join(root, "deleted-after-persist");
    mkdirSync(fallback); mkdirSync(stale);
    const databasePath = join(root, "workbench.sqlite");
    const firstDatabase = new WorkbenchDatabase(databasePath);
    const history = firstDatabase.createConversation({ cwd: stale, model: "chatgpt-web/high", effort: "high" });
    firstDatabase.setMeta("new_conversation_cwd", stale);
    firstDatabase.close();
    rmSync(stale, { recursive: true, force: true });

    const secondDatabase = new WorkbenchDatabase(databasePath);
    const handle = launchWorkbench({ port: 0, dataDir: root, databasePath, database: secondDatabase,
      defaultCwd: fallback, homeDirectory: fallback });
    handles.push(handle);
    const { cookie, headers } = await session(handle);
    const created = await create(handle, headers, {});
    expect(created.response.status).toBe(201);
    expect(created.payload.conversation.cwd).toBe(resolve(fallback));
    const historyResponse = await fetch(`${handle.url}/api/conversations/${history.id}`, { headers: { cookie } });
    expect((await historyResponse.json()).conversation.cwd).toBe(stale);
  });

  test("SQLite history remains readable after its directory is deleted", () => {
    const root = temporaryRoot();
    const deleted = join(root, "old-history-cwd");
    mkdirSync(deleted);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const history = database.createConversation({ cwd: deleted, model: "chatgpt-web/high", effort: "high" });
    rmSync(deleted, { recursive: true, force: true });
    expect(database.getConversation(history.id)?.cwd).toBe(deleted);
    expect(database.listConversations().some(item => item.id === history.id)).toBe(true);
    database.close();
  });

  test("front-end separates selected conversation CWD from a new-conversation candidate", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "app.js"), "utf8");
    expect(source).toContain("state.cwdExplicitlyEdited ? byId(\"cwd\").value.trim() : undefined");
    expect(source).toContain("rememberCwd: false");
    expect(source).toContain("if (state.cwdExplicitlyEdited)");
    expect(source).toContain("原工作目录已不存在");
  });

  test("sending a turn persists an explicitly edited CWD before dispatch", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "workbench", "web", "app.js"), "utf8");
    const persist = source.indexOf("conversation = await persistPendingCwdBeforeTurn(conversation)");
    const dispatch = source.indexOf("api(`/api/conversations/${conversation.id}/turns`");
    expect(source).toContain("async function persistPendingCwdBeforeTurn(conversation)");
    expect(source).toContain('body: JSON.stringify({ cwd: byId("cwd").value.trim(), rememberCwd: true })');
    expect(persist).toBeGreaterThan(-1);
    expect(dispatch).toBeGreaterThan(persist);
  });

  test("an initial goal resolves only an explicitly labelled Windows workspace", () => {
    const root = temporaryRoot();
    const workspace = join(root, "MT5 AI 项目");
    const other = join(root, "另一个项目");
    mkdirSync(workspace); mkdirSync(other);
    expect(explicitWorkspaceDirectory(`请修复 ${workspace}，完成后运行测试。`)).toBeNull();
    expect(explicitWorkspaceDirectory(`工作目录为 ${workspace}，完成后运行测试。`)).toBe(resolve(workspace));
    expect(explicitWorkspaceDirectory(`workspace: ${workspace}\n修复并测试。`)).toBe(resolve(workspace));
    expect(explicitWorkspaceDirectory(`工作目录为 ${workspace}\nrepository: ${other}`)).toBeNull();
    expect(explicitWorkspaceDirectory("只分析当前目录，不包含绝对路径")).toBeNull();
  });

  test("read-only input paths never replace the configured workspace", () => {
    const root = temporaryRoot();
    const source = join(root, "组合数据");
    const workspace = join(root, "隔离输出");
    mkdirSync(source); mkdirSync(workspace);
    const frozen = `读取 ${source} 中的九个 XLS。源目录只读；所有新文件只写入当前工作目录下唯一的 portfolio-backtest-site 目录。`;
    expect(explicitWorkspaceDirectory(frozen)).toBeNull();
    expect(explicitWorkspaceDirectory(`read input data from ${source}; keep the current workspace read-only.`)).toBeNull();
    expect(explicitWorkspaceDirectory(`读取 ${source} 中的数据。工作目录为 ${workspace}，输出只能写在这里。`))
      .toBe(resolve(workspace));
  });
});

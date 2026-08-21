import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateCodexIntegration,
  deactivateCodexIntegration,
  getCodexHome,
  getCodexJournalPath,
  getCodexModelsCachePath,
  installCodexIntegration,
  inspectCodexIntegration,
  preflightCodexIntegration,
  readCodexModelContextOverride,
  reconcileCodexIntegrationOnRuntimeStart,
  uninstallCodexIntegration,
} from "../src/codex-integration";
import { defaultConfig } from "../src/config";

const roots: string[] = [];
function expectManagedRoute(text: string, baseUrl = "http://127.0.0.1:17841/v1"): void {
  const normalized = text.replaceAll("\r\n", "\n");
  expect(normalized).toMatch(/^model_provider = "openai"$/m);
  expect(normalized).toContain(`openai_base_url = ${JSON.stringify(baseUrl)}`);
  expect(normalized).not.toMatch(/^model_catalog_json\s*=/m);
}

function fixture(): { root: string; codexHome: string; appHome: string } {
  const root = join(tmpdir(), `codex-chatgpt-web-integration-${process.pid}-${Date.now()}-${Math.random()}`);
  const codexHome = join(root, "codex");
  const appHome = join(root, "app");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(join(appHome, "codex"), { recursive: true });
  roots.push(root);
  process.env.CODEX_HOME = codexHome;
  process.env.CODEX_CHATGPT_WEB_HOME = appHome;
  return { root, codexHome, appHome };
}

afterEach(() => {
  delete process.env.CODEX_HOME;
  delete process.env.CODEX_CHATGPT_WEB_HOME;
  delete process.env.CODEX_CHATGPT_WEB_CODEX_JOURNAL;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("reversible native Codex route integration", () => {
  test("supports a dedicated integration journal for an isolated Codex CLI", () => {
    const { root } = fixture();
    const journalPath = join(root, "isolated", "route-journal.json");
    process.env.CODEX_CHATGPT_WEB_CODEX_JOURNAL = journalPath;

    expect(getCodexJournalPath()).toBe(journalPath);
    installCodexIntegration(defaultConfig("browser-only"));
    expect(readFileSync(journalPath, "utf8")).toContain('"version": 8');
  });

  test("expands a configured tilde Codex home consistently with launcher paths", () => {
    process.env.CODEX_HOME = "~/custom-codex-home";
    expect(getCodexHome()).toBe(join(homedir(), "custom-codex-home"));
  });

  test("reads the selected model's explicit context override from Codex config", () => {
    const { codexHome } = fixture();
    writeFileSync(
      join(codexHome, "config.toml"),
      'model = "gpt-5.6-sol"\nmodel_context_window = 371_851 # explicit override\n',
    );

    expect(readCodexModelContextOverride()).toEqual({
      model: "gpt-5.6-sol",
      contextWindow: 371_851,
    });
  });

  test("keeps the built-in OpenAI provider identity and restores the original config", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = `model = "gpt-5.6-sol"\n\n[features]\nmulti_agent = false # user choice\ngoals = true\n`;
    writeFileSync(configPath, original);

    const journal = installCodexIntegration(defaultConfig("browser-only"));
    const installed = readFileSync(configPath, "utf8");
    expect(journal.version).toBe(8);
    expectManagedRoute(installed);
    expect(installed).toContain('model = "gpt-5.6-sol"');
    expect(installed).toContain("remote_compaction_v2 = true # Managed by codex-chatgpt-web: enables native Codex context lifecycle.");
    expect(installed).toContain("multi_agent = true # Managed by codex-chatgpt-web");
    expect(installed).toContain("multi_agent_v2 = false # Managed by codex-chatgpt-web");
    expect(installed).not.toContain("multi_agent = false");
    expect(installed).toContain("goals = true");
    expect(journal.installed).toMatchObject({
      openai_base_url: "http://127.0.0.1:17841/v1",
      model_provider: "openai",
    });

    expect(uninstallCodexIntegration()).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(uninstallCodexIntegration()).toEqual({ changed: false });
  });

  test("accepts an explicitly persisted built-in openai provider and restores it exactly", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\nmodel_provider = "openai" # explicit built-in default\n';
    writeFileSync(configPath, original);

    expect(() => preflightCodexIntegration(defaultConfig("browser-only"))).not.toThrow();
    installCodexIntegration(defaultConfig("browser-only"));
    expectManagedRoute(readFileSync(configPath, "utf8"));

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("restores an explicit remote_compaction_v2 setting byte-for-byte", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\n\n[features]\nremote_compaction_v2 = true # user choice\ngoals = true\n';
    writeFileSync(configPath, original);

    installCodexIntegration(defaultConfig("browser-only"));
    const installed = readFileSync(configPath, "utf8");
    expect(installed).toContain("remote_compaction_v2 = true # Managed by codex-chatgpt-web: enables native Codex context lifecycle.");
    expect(installed).not.toContain("remote_compaction_v2 = true # user choice");

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("restores an explicit multi_agent setting byte-for-byte", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\n\n[features]\nmulti_agent = false # user choice\ngoals = true\n';
    writeFileSync(configPath, original);

    installCodexIntegration(defaultConfig("full"));
    const installed = readFileSync(configPath, "utf8");
    expect(installed).toContain("multi_agent = true # Managed by codex-chatgpt-web");
    expect(installed).not.toContain("multi_agent = false");

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("restores an explicit multi_agent_v2 setting byte-for-byte", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\n\n[features]\nmulti_agent_v2 = true # user choice\ngoals = true\n';
    writeFileSync(configPath, original);

    installCodexIntegration(defaultConfig("full"));
    const installed = readFileSync(configPath, "utf8");
    expect(installed).toContain("multi_agent_v2 = false # Managed by codex-chatgpt-web");
    expect(installed).not.toContain("multi_agent_v2 = true");

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("manages and restores the structured multi_agent_v2 feature table", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = [
      'model = "gpt-5.6-sol"',
      "",
      "[features]",
      "multi_agent = true",
      "",
      "[features.multi_agent_v2]",
      "enabled = true # user choice",
      "hide_spawn_agent_metadata = true",
      "",
    ].join("\n");
    writeFileSync(configPath, original);

    installCodexIntegration(defaultConfig("full"));
    const installed = readFileSync(configPath, "utf8");
    expect(installed).not.toMatch(/^multi_agent_v2\s*=/m);
    expect(installed).toContain(
      "enabled = false # Managed by codex-chatgpt-web: keeps routed Web subagent payloads readable.",
    );
    expect(installed).toContain("hide_spawn_agent_metadata = true");

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("invalidates Codex's provider-agnostic model cache on install and uninstall", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const cachePath = getCodexModelsCachePath();
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    writeFileSync(cachePath, '{"models":["native-only"]}\n');

    installCodexIntegration(defaultConfig("browser-only"));
    expect(() => readFileSync(cachePath, "utf8")).toThrow();

    writeFileSync(cachePath, '{"models":["native-and-web"]}\n');
    uninstallCodexIntegration();
    expect(() => readFileSync(cachePath, "utf8")).toThrow();
  });

  test("requires explicit replacement and restores every prior route assignment", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = `model = "gpt-5.6-sol"\nmodel_provider = "existing-provider"\nopenai_base_url = "http://127.0.0.1:9999/v1"\nmodel_catalog_json = "/tmp/native.json"\n\n[features]\ngoals = true\n`;
    writeFileSync(configPath, original);
    const config = defaultConfig("full");

    expect(() => installCodexIntegration(config)).toThrow("--replace-codex-route");
    installCodexIntegration(config, { replaceExistingRoute: true });
    const installed = readFileSync(configPath, "utf8");
    expectManagedRoute(installed);

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("preserves an unrelated jdcloud_local provider table byte-for-byte", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = [
      'model = "gpt-5.6-sol"',
      "",
      "[model_providers.jdcloud_local]",
      'name = "JDCloud Local" # user provider',
      'base_url = "http://127.0.0.1:9999/v1"',
      'wire_api = "responses"',
      "",
    ].join("\n");
    writeFileSync(configPath, original);

    installCodexIntegration(defaultConfig("browser-only"));
    const installed = readFileSync(configPath, "utf8");
    expectManagedRoute(installed);
    expect(installed).toContain('[model_providers.jdcloud_local]\nname = "JDCloud Local" # user provider\n');

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("preserves a pre-existing chatgpt_web_http table while replacing its active route explicitly", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = [
      'model = "custom-web"',
      'model_provider = "chatgpt_web_http"',
      "",
      "[model_providers.chatgpt_web_http] # user table",
      'name = "User Web Provider"',
      'base_url = "https://user.example/v1" # preserve me',
      'wire_api = "responses"',
      "",
      "[model_providers.jdcloud_local]",
      'name = "JDCloud Local"',
      'base_url = "http://127.0.0.1:9999/v1"',
    ].join("\r\n");
    writeFileSync(configPath, original);

    expect(() => installCodexIntegration(defaultConfig("browser-only")))
      .toThrow("--replace-codex-route");
    installCodexIntegration(defaultConfig("browser-only"), { replaceExistingRoute: true });
    expectManagedRoute(readFileSync(configPath, "utf8"));

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("fails closed when duplicate chatgpt_web_http tables exist", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\n[model_providers.chatgpt_web_http]\nname = "one"\n[model_providers.chatgpt_web_http]\nname = "two"\n';
    writeFileSync(configPath, original);

    expect(() => preflightCodexIntegration(defaultConfig("browser-only"), { replaceExistingRoute: true }))
      .toThrow("duplicate [model_providers.chatgpt_web_http] tables");
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("preflight detects route conflicts without changing Codex or creating a journal", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\nopenai_base_url = "http://127.0.0.1:9999/v1"\n';
    writeFileSync(configPath, original);

    expect(() => preflightCodexIntegration(defaultConfig("browser-only")))
      .toThrow("--replace-codex-route");
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(() => readFileSync(getCodexJournalPath(), "utf8")).toThrow();
  });

  test("updates its own route idempotently without changing the preserved baseline", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    const first = defaultConfig("browser-only");
    installCodexIntegration(first);
    const firstInstalled = readFileSync(configPath, "utf8");
    const firstJournal = JSON.parse(readFileSync(getCodexJournalPath(), "utf8"));
    const second = defaultConfig("browser-only");
    second.port = 17842;
    installCodexIntegration(second);
    const secondInstalled = readFileSync(configPath, "utf8");
    const secondJournal = JSON.parse(readFileSync(getCodexJournalPath(), "utf8"));
    expect(secondInstalled).toBe(firstInstalled.replace(
      'openai_base_url = "http://127.0.0.1:17841/v1"',
      'openai_base_url = "http://127.0.0.1:17842/v1"',
    ));
    expect(secondJournal.previous).toEqual(firstJournal.previous);
    expectManagedRoute(secondInstalled, "http://127.0.0.1:17842/v1");
    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe('model = "gpt-5.6-sol"\n');
  });

  test("disconnects and reconnects the bridge without losing the prior route or journal", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\napproval_policy = "never"\nopenai_base_url = "https://native.example/v1"\n';
    writeFileSync(configPath, original);

    installCodexIntegration(defaultConfig("browser-only"), { replaceExistingRoute: true });
    expect(deactivateCodexIntegration()).toEqual({ changed: true, active: false });
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(inspectCodexIntegration()).toMatchObject({ installed: true, active: false });
    expect(deactivateCodexIntegration()).toEqual({ changed: false, active: false });

    expect(activateCodexIntegration()).toEqual({ changed: true, active: true });
    const reconnected = readFileSync(configPath, "utf8");
    expectManagedRoute(reconnected);
    expect(reconnected).toContain("remote_compaction_v2 = true # Managed by codex-chatgpt-web: enables native Codex context lifecycle.");
    expect(reconnected).toContain("multi_agent = true # Managed by codex-chatgpt-web");
    expect(reconnected).toContain("multi_agent_v2 = false # Managed by codex-chatgpt-web");
    expect(reconnected).toContain('approval_policy = "never"');
    expect(inspectCodexIntegration()).toMatchObject({ installed: true, active: true });
    expect(activateCodexIntegration()).toEqual({ changed: false, active: true });

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("migrates an active v8 route from legacy managed compaction false to native compaction true", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = [
      'model = "gpt-5.6-sol"',
      "",
      "[features]",
      "remote_compaction_v2 = true # user compaction",
      "goals = true",
      "",
    ].join("\n");
    const legacyActive = [
      'model = "gpt-5.6-sol"',
      'model_provider = "openai"',
      "# Managed by codex-chatgpt-web; `codex-chatgpt-web uninstall` restores prior values.",
      'openai_base_url = "http://127.0.0.1:17841/v1"',
      "",
      "[features]",
      "remote_compaction_v2 = false # Managed by codex-chatgpt-web: bounds retained Web image history.",
      "multi_agent = true # Managed by codex-chatgpt-web: enables routed Web subagents.",
      "multi_agent_v2 = false # Managed by codex-chatgpt-web: keeps routed Web subagent payloads readable.",
      "goals = true",
      "",
    ].join("\n");
    writeFileSync(configPath, legacyActive);
    writeFileSync(getCodexJournalPath(), `${JSON.stringify({
      version: 8,
      active: true,
      configPath,
      installed: {
        openai_base_url: "http://127.0.0.1:17841/v1",
        model_provider: "openai",
        remote_compaction_v2: false,
        multi_agent: true,
        multi_agent_v2: false,
      },
      previous: {
        model: { present: true, rawLine: 'model = "gpt-5.6-sol"', value: "gpt-5.6-sol", index: 0 },
        model_provider: { present: false },
        openai_base_url: { present: false },
        model_catalog_json: { present: false },
      },
      previousRemoteCompactionV2: { present: true, rawLine: "remote_compaction_v2 = true # user compaction", value: "true", index: 3, tablePresent: true, tableName: "features" },
      previousMultiAgent: { present: false, tablePresent: true, tableName: "features" },
      previousMultiAgentV2: { present: false, tablePresent: true, tableName: "features" },
      format: { lineEnding: "\n", trailingNewline: true },
    }, null, 2)}\n`);

    expect(() => preflightCodexIntegration(defaultConfig("browser-only"))).not.toThrow();
    const migrated = installCodexIntegration(defaultConfig("browser-only"));
    const installed = readFileSync(configPath, "utf8");
    expect(migrated.installed.remote_compaction_v2).toBe(true);
    expect(installed).toContain("remote_compaction_v2 = true # Managed by codex-chatgpt-web: enables native Codex context lifecycle.");
    expect(installed).not.toContain("bounds retained Web image history");
    expect(inspectCodexIntegration()).toMatchObject({ installed: true, active: true, errors: [] });

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("runtime startup reconciles an active v8 route to native Codex compaction", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const legacyActive = [
      'model = "gpt-5.6-sol"',
      'model_provider = "openai"',
      "# Managed by codex-chatgpt-web; `codex-chatgpt-web uninstall` restores prior values.",
      'openai_base_url = "http://127.0.0.1:17841/v1"',
      "",
      "[features]",
      "remote_compaction_v2 = false # Managed by codex-chatgpt-web: bounds retained Web image history.",
      "multi_agent = true # Managed by codex-chatgpt-web: enables routed Web subagents.",
      "multi_agent_v2 = false # Managed by codex-chatgpt-web: keeps routed Web subagent payloads readable.",
      "",
    ].join("\n");
    writeFileSync(configPath, legacyActive);
    writeFileSync(getCodexJournalPath(), `${JSON.stringify({
      version: 8,
      active: true,
      configPath,
      installed: {
        openai_base_url: "http://127.0.0.1:17841/v1",
        model_provider: "openai",
        remote_compaction_v2: false,
        multi_agent: true,
        multi_agent_v2: false,
      },
      previous: {
        model: { present: true, rawLine: 'model = "gpt-5.6-sol"', value: "gpt-5.6-sol", index: 0 },
        model_provider: { present: false },
        openai_base_url: { present: false },
        model_catalog_json: { present: false },
      },
      previousRemoteCompactionV2: { present: false, tablePresent: true, tableName: "features" },
      previousMultiAgent: { present: false, tablePresent: true, tableName: "features" },
      previousMultiAgentV2: { present: false, tablePresent: true, tableName: "features" },
      format: { lineEnding: "\n", trailingNewline: true },
    }, null, 2)}\n`);

    expect(reconcileCodexIntegrationOnRuntimeStart()).toEqual({ changed: true, active: true });
    expect(readFileSync(configPath, "utf8")).toContain(
      "remote_compaction_v2 = true # Managed by codex-chatgpt-web: enables native Codex context lifecycle.",
    );
    expect(JSON.parse(readFileSync(getCodexJournalPath(), "utf8")).installed.remote_compaction_v2).toBe(true);
    expect(reconcileCodexIntegrationOnRuntimeStart()).toEqual({ changed: false, active: true });
  });

  test("keeps a disconnected bridge disabled across process-style journal reloads", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("browser-only"));
    deactivateCodexIntegration();

    expect(JSON.parse(readFileSync(getCodexJournalPath(), "utf8"))).toMatchObject({
      version: 8,
      active: false,
    });
    expect(inspectCodexIntegration()).toMatchObject({ installed: true, active: false, errors: [] });
    expect(readFileSync(configPath, "utf8")).toBe('model = "gpt-5.6-sol"\n');
  });

  test("preserves unrelated edits and their trailing-newline choice across reconnect", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("browser-only"));
    deactivateCodexIntegration();
    const editedBaseline = 'model = "gpt-5.6-sol"\napproval_policy = "never"';
    writeFileSync(configPath, editedBaseline);

    expect(activateCodexIntegration()).toEqual({ changed: true, active: true });
    expect(readFileSync(configPath, "utf8")).toContain('approval_policy = "never"');
    expect(deactivateCodexIntegration()).toEqual({ changed: true, active: false });
    expect(readFileSync(configPath, "utf8")).toBe(editedBaseline);

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(editedBaseline);
  });

  test("migrates an active v6 journal to v8 without losing the original route or features", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = [
      'model = "gpt-5.6-sol"',
      "",
      "[features]",
      "remote_compaction_v2 = true # user compaction",
      "multi_agent = false # user agents",
      "multi_agent_v2 = true # user V2",
      "goals = true",
      "",
    ].join("\n");
    const legacyInstalled = [
      'model = "gpt-5.6-sol"',
      "",
      "# Managed by codex-chatgpt-web; `codex-chatgpt-web uninstall` restores prior values.",
      'openai_base_url = "http://127.0.0.1:17841/v1"',
      "[features]",
      "remote_compaction_v2 = false # Managed by codex-chatgpt-web: bounds retained Web image history.",
      "multi_agent = true # Managed by codex-chatgpt-web: enables routed Web subagents.",
      "multi_agent_v2 = false # Managed by codex-chatgpt-web: keeps routed Web subagent payloads readable.",
      "goals = true",
      "",
    ].join("\n");
    writeFileSync(configPath, legacyInstalled);
    writeFileSync(getCodexJournalPath(), `${JSON.stringify({
      version: 6,
      active: true,
      configPath,
      installed: {
        openai_base_url: "http://127.0.0.1:17841/v1",
        remote_compaction_v2: false,
        multi_agent: true,
        multi_agent_v2: false,
      },
      previous: {
        openai_base_url: { present: false },
        model_provider: { present: false },
        model_catalog_json: { present: false },
      },
      previousRemoteCompactionV2: { present: true, rawLine: "remote_compaction_v2 = true # user compaction", value: "true", index: 3, tablePresent: true, tableName: "features" },
      previousMultiAgent: { present: true, rawLine: "multi_agent = false # user agents", value: "false", index: 4, tablePresent: true, tableName: "features" },
      previousMultiAgentV2: { present: true, rawLine: "multi_agent_v2 = true # user V2", value: "true", index: 5, tablePresent: true, tableName: "features" },
      format: { lineEnding: "\n", trailingNewline: true },
    }, null, 2)}\n`);

    const upgraded = installCodexIntegration(defaultConfig("browser-only"));
    expect(upgraded.version).toBe(8);
    expectManagedRoute(readFileSync(configPath, "utf8"));
    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("migrates a verified inactive v6 journal from its already-restored baseline", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\napproval_policy = "never"\n';
    writeFileSync(configPath, original);
    writeFileSync(getCodexJournalPath(), `${JSON.stringify({
      version: 6,
      active: false,
      configPath,
      installed: {
        openai_base_url: "http://127.0.0.1:17841/v1",
        remote_compaction_v2: false,
        multi_agent: true,
        multi_agent_v2: false,
      },
      previous: {
        openai_base_url: { present: false },
        model_provider: { present: false },
        model_catalog_json: { present: false },
      },
      previousRemoteCompactionV2: { present: false, tablePresent: false, tableName: "features" },
      previousMultiAgent: { present: false, tablePresent: false, tableName: "features" },
      previousMultiAgentV2: { present: false, tablePresent: false, tableName: "features" },
      format: { lineEnding: "\n", trailingNewline: true },
    }, null, 2)}\n`);

    expect(installCodexIntegration(defaultConfig("browser-only")).version).toBe(8);
    expectManagedRoute(readFileSync(configPath, "utf8"));
    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("migrates an active v5 journal and begins managing the preserved multi_agent_v2 baseline", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\n\n[features]\nremote_compaction_v2 = true\nmulti_agent = false\nmulti_agent_v2 = true # user V2\ngoals = true\n';
    const legacyInstalled = 'model = "gpt-5.6-sol"\n\n# Managed by codex-chatgpt-web; `codex-chatgpt-web uninstall` restores prior values.\nopenai_base_url = "http://127.0.0.1:17841/v1"\n[features]\nremote_compaction_v2 = false # Managed by codex-chatgpt-web: bounds retained Web image history.\nmulti_agent = true # Managed by codex-chatgpt-web: enables routed Web subagents.\nmulti_agent_v2 = true # user V2\ngoals = true\n';
    writeFileSync(configPath, legacyInstalled);
    writeFileSync(getCodexJournalPath(), `${JSON.stringify({
      version: 5,
      active: true,
      configPath,
      installed: { openai_base_url: "http://127.0.0.1:17841/v1", remote_compaction_v2: false, multi_agent: true },
      previous: { openai_base_url: { present: false }, model_provider: { present: false }, model_catalog_json: { present: false } },
      previousRemoteCompactionV2: { present: true, rawLine: "remote_compaction_v2 = true", value: "true", index: 3, tablePresent: true, tableName: "features" },
      previousMultiAgent: { present: true, rawLine: "multi_agent = false", value: "false", index: 4, tablePresent: true, tableName: "features" },
      format: { lineEnding: "\n", trailingNewline: true },
    }, null, 2)}\n`);

    expect(installCodexIntegration(defaultConfig("full")).version).toBe(8);
    expect(readFileSync(configPath, "utf8")).toContain("multi_agent_v2 = false # Managed by codex-chatgpt-web");
    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("migrates an active v4 route journal through its original route semantics", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\n\n[features]\ngoals = true\n';
    const legacyInstalled = 'model = "gpt-5.6-sol"\n\n# Managed by codex-chatgpt-web; `codex-chatgpt-web uninstall` restores prior values.\nopenai_base_url = "http://127.0.0.1:17841/v1"\n[features]\ngoals = true\n';
    writeFileSync(configPath, legacyInstalled);
    writeFileSync(getCodexJournalPath(), `${JSON.stringify({
      version: 4,
      active: true,
      configPath,
      installed: { openai_base_url: "http://127.0.0.1:17841/v1" },
      previous: { openai_base_url: { present: false }, model_provider: { present: false }, model_catalog_json: { present: false } },
      format: { lineEnding: "\n", trailingNewline: true },
    }, null, 2)}\n`);

    expect(installCodexIntegration(defaultConfig("browser-only")).version).toBe(8);
    expectManagedRoute(readFileSync(configPath, "utf8"));
    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("fails closed when the native route changes while the bridge is disconnected", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("browser-only"));
    deactivateCodexIntegration();
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\nopenai_base_url = "https://newer.example/v1"\n');

    expect(() => activateCodexIntegration()).toThrow("changed while the bridge was disconnected");
    expect(readFileSync(configPath, "utf8")).toContain("https://newer.example/v1");
  });

  test("uninstalls cleanly while the bridge is disconnected", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\n';
    writeFileSync(configPath, original);
    installCodexIntegration(defaultConfig("browser-only"));
    deactivateCodexIntegration();

    expect(uninstallCodexIntegration()).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(inspectCodexIntegration()).toMatchObject({ installed: false, active: false });
  });

  test("does not apply one application home's journal to a different Codex home", () => {
    const { root, codexHome } = fixture();
    const firstConfig = join(codexHome, "config.toml");
    writeFileSync(firstConfig, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("browser-only"));

    const secondCodexHome = join(root, "other-codex");
    mkdirSync(secondCodexHome, { recursive: true });
    const secondConfig = join(secondCodexHome, "config.toml");
    writeFileSync(secondConfig, 'model = "gpt-5.5"\n');
    process.env.CODEX_HOME = secondCodexHome;

    expect(() => preflightCodexIntegration(defaultConfig("browser-only")))
      .toThrow("journal belongs");
    expect(readFileSync(secondConfig, "utf8")).toBe('model = "gpt-5.5"\n');
  });

  test("preserves Windows line endings and a missing final newline", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const windowsOriginal = 'model = "gpt-5.6-sol"\r\n\r\n[features]\r\ngoals = true';
    writeFileSync(configPath, windowsOriginal);

    installCodexIntegration(defaultConfig("browser-only"));
    const installed = readFileSync(configPath, "utf8");
    expectManagedRoute(installed);
    expect(installed).toContain('\r\nopenai_base_url = "http://127.0.0.1:17841/v1"\r\n');
    expect(installed.endsWith("\n")).toBe(false);

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(windowsOriginal);
  });

  test("migrates the removed static-catalog integration without reviving a missing foreign catalog", () => {
    const { codexHome, appHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const managedCatalog = join(appHome, "codex", "model-catalog.json");
    mkdirSync(join(appHome, "codex"), { recursive: true });
    writeFileSync(managedCatalog, "managed\n");
    const providerBlock = '# BEGIN codex-chatgpt-web provider\n[model_providers.codex-chatgpt-web]\nname = "Codex + ChatGPT Web"\n# END codex-chatgpt-web provider';
    writeFileSync(configPath, `model = "gpt-5.6-sol"\nmodel_catalog_json = ${JSON.stringify(managedCatalog)}\nmodel_provider = "codex-chatgpt-web"\n\n${providerBlock}\n`);
    writeFileSync(getCodexJournalPath(), JSON.stringify({
      version: 2,
      configPath,
      catalogPath: managedCatalog,
      catalogSha256: new Bun.CryptoHasher("sha256").update("managed\n").digest("hex"),
      providerBlock,
      installed: { model_provider: "codex-chatgpt-web", model_catalog_json: managedCatalog },
      previous: {
        model_provider: { present: false },
        model_catalog_json: { present: true, rawLine: 'model_catalog_json = "/missing/opencodex-catalog.json"', value: "/missing/opencodex-catalog.json" },
      },
    }));

    installCodexIntegration(defaultConfig("browser-only"));
    const installed = readFileSync(configPath, "utf8");
    expect(installed).not.toContain("opencodex-catalog");
    expect(installed).not.toContain("model_catalog_json");
    expectManagedRoute(installed);
  });

  test("fails closed when the managed provider base_url changes after setup", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("browser-only"));
    const changed = readFileSync(configPath, "utf8").replace("17841", "17842");
    writeFileSync(configPath, changed);
    expect(() => uninstallCodexIntegration()).toThrow("base_url changed after setup");
    expect(readFileSync(configPath, "utf8")).toBe(changed);
  });

  test("allows Codex to select another installed ChatGPT Web model", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("browser-only"));
    const changed = readFileSync(configPath, "utf8")
      .replace('model = "gpt-5.6-sol"', 'model = "chatgpt-web/medium"');
    writeFileSync(configPath, changed);

    expect(inspectCodexIntegration()).toMatchObject({ installed: true, active: true, errors: [] });
    expect(uninstallCodexIntegration()).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf8")).toBe('model = "gpt-5.6-sol"\n');
  });

  test("routes a ChatGPT Web model through the built-in OpenAI provider identity", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("browser-only"));
    const changed = readFileSync(configPath, "utf8")
      .replace('model = "gpt-5.6-sol"', 'model = "chatgpt-web/medium"');
    writeFileSync(configPath, changed);

    expect(inspectCodexIntegration()).toMatchObject({
      installed: true,
      active: true,
      catalogActive: true,
      errors: [],
    });
    expect(uninstallCodexIntegration()).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf8")).toBe('model = "gpt-5.6-sol"\n');
  });

  test("keeps a newer official model selection while removing the local base URL", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.5"\nmodel_provider = "openai"\napproval_policy = "never"\n';
    writeFileSync(configPath, original);
    installCodexIntegration(defaultConfig("browser-only"));
    const selectedOfficial = readFileSync(configPath, "utf8")
      .replace('model = "gpt-5.5"', 'model = "gpt-5.6-sol"');
    writeFileSync(configPath, selectedOfficial);

    expect(inspectCodexIntegration()).toMatchObject({
      installed: true,
      active: true,
      catalogActive: true,
      errors: [],
    });
    expect(() => preflightCodexIntegration(defaultConfig("browser-only"))).not.toThrow();
    expect(activateCodexIntegration()).toEqual({ changed: false, active: true });
    expect(readFileSync(configPath, "utf8")).toContain('model = "gpt-5.6-sol"');
    expect(readFileSync(configPath, "utf8")).toContain('model_provider = "openai"');
    expect(inspectCodexIntegration()).toMatchObject({
      installed: true,
      active: true,
      catalogActive: true,
      errors: [],
    });
    expect(activateCodexIntegration()).toEqual({ changed: false, active: true });

    expect(uninstallCodexIntegration()).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf8")).toBe(
      'model = "gpt-5.6-sol"\nmodel_provider = "openai"\napproval_policy = "never"\n',
    );
  });

  test("migrates an active named-provider v7 route to the built-in OpenAI identity", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\nmodel_provider = "openai"\n\n';
    const active = [
      'model = "chatgpt-web/high"',
      'model_provider = "chatgpt_web_http"',
      "",
      "[model_providers.chatgpt_web_http]",
      'name = "ChatGPT Web HTTP"',
      'base_url = "http://127.0.0.1:17841/v1"',
      'wire_api = "responses"',
      "requires_openai_auth = true",
      "supports_websockets = false",
      "supports_standalone_web_search = false",
      "stream_idle_timeout_ms = 300000",
      "[features]",
      "remote_compaction_v2 = false # Managed by codex-chatgpt-web: bounds retained Web image history.",
      "multi_agent = true # Managed by codex-chatgpt-web: enables routed Web subagents.",
      "multi_agent_v2 = false # Managed by codex-chatgpt-web: keeps routed Web subagent payloads readable.",
      "",
    ].join("\n");
    writeFileSync(configPath, active);
    writeFileSync(getCodexJournalPath(), `${JSON.stringify({
      version: 7,
      active: true,
      configPath,
      installed: {
        model: "chatgpt-web/high",
        model_provider: "chatgpt_web_http",
        provider: {
          name: "ChatGPT Web HTTP",
          base_url: "http://127.0.0.1:17841/v1",
          wire_api: "responses",
          requires_openai_auth: true,
          supports_websockets: false,
          supports_standalone_web_search: false,
          stream_idle_timeout_ms: 300000,
        },
        remote_compaction_v2: false,
        multi_agent: true,
        multi_agent_v2: false,
      },
      previous: {
        model: { present: true, rawLine: 'model = "gpt-5.6-sol"', value: "gpt-5.6-sol", index: 0 },
        model_provider: { present: true, rawLine: 'model_provider = "openai"', value: "openai", index: 1 },
        openai_base_url: { present: false },
        model_catalog_json: { present: false },
      },
      previousProviderTable: { present: false },
      previousRemoteCompactionV2: { present: false, tablePresent: false, tableName: "features" },
      previousMultiAgent: { present: false, tablePresent: false, tableName: "features" },
      previousMultiAgentV2: { present: false, tablePresent: false, tableName: "features" },
      format: { lineEnding: "\n", trailingNewline: true },
    }, null, 2)}\n`);

    expect(installCodexIntegration(defaultConfig("browser-only")).version).toBe(8);
    const upgraded = readFileSync(configPath, "utf8");
    expectManagedRoute(upgraded);
    expect(upgraded).toContain('model = "gpt-5.6-sol"');
    expect(upgraded).not.toContain("[model_providers.chatgpt_web_http]");
    expect(inspectCodexIntegration()).toMatchObject({ catalogActive: true, errors: [] });

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("migrates an inactive v7 route without overwriting newer inactive provider-table fields", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const baselineTable = [
      "[model_providers.chatgpt_web_http]",
      'name = "ChatGPT Web HTTP"',
      'base_url = "http://127.0.0.1:17841/v1"',
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "supports_websockets = false",
      "supports_standalone_web_search = false",
      "stream_idle_timeout_ms = 300000",
      "",
    ].join("\n");
    const currentTable = baselineTable.replace(
      "stream_idle_timeout_ms = 300000\n",
      "stream_idle_timeout_ms = 300000\nCODEX_CLI_PATH = 'C:\\\\Codex\\\\codex.exe'\n",
    );
    const original = `model = "gpt-5.5"\nmodel_provider = "openai"\n\n${currentTable}`;
    writeFileSync(configPath, original);
    writeFileSync(getCodexJournalPath(), `${JSON.stringify({
      version: 7,
      active: false,
      configPath,
      installed: {
        model: "chatgpt-web/high",
        model_provider: "chatgpt_web_http",
        provider: {
          name: "ChatGPT Web HTTP",
          base_url: "http://127.0.0.1:17841/v1",
          wire_api: "responses",
          requires_openai_auth: true,
          supports_websockets: false,
          supports_standalone_web_search: false,
          stream_idle_timeout_ms: 300000,
        },
        remote_compaction_v2: false,
        multi_agent: true,
        multi_agent_v2: false,
      },
      previous: {
        model: { present: true, rawLine: 'model = "gpt-5.5"', value: "gpt-5.5", index: 0 },
        model_provider: { present: true, rawLine: 'model_provider = "openai"', value: "openai", index: 1 },
        openai_base_url: { present: false },
        model_catalog_json: { present: false },
      },
      previousProviderTable: { present: true, headerIndex: 3, rawText: baselineTable },
      previousRemoteCompactionV2: { present: false, tablePresent: false, tableName: "features" },
      previousMultiAgent: { present: false, tablePresent: false, tableName: "features" },
      previousMultiAgentV2: { present: false, tablePresent: false, tableName: "features" },
      format: { lineEnding: "\n", trailingNewline: true },
    }, null, 2)}\n`);

    expect(installCodexIntegration(defaultConfig("browser-only")).version).toBe(8);
    const upgraded = readFileSync(configPath, "utf8");
    expectManagedRoute(upgraded);
    expect(upgraded).toContain("CODEX_CLI_PATH = 'C:\\\\Codex\\\\codex.exe'");
    expect(inspectCodexIntegration()).toMatchObject({
      installed: true,
      active: true,
      catalogActive: true,
      errors: [],
    });
    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  test("keeps a newer native model selected through the combined provider", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.5"\nmodel_provider = "openai"\n';
    writeFileSync(configPath, original);
    installCodexIntegration(defaultConfig("browser-only"));
    const selectedNative = readFileSync(configPath, "utf8")
      .replace('model = "gpt-5.5"', 'model = "gpt-5.6-sol"');
    writeFileSync(configPath, selectedNative);

    expect(inspectCodexIntegration()).toMatchObject({ installed: true, active: true, errors: [] });
    installCodexIntegration(defaultConfig("browser-only"));
    expect(readFileSync(configPath, "utf8")).toContain('model = "gpt-5.6-sol"');
    expect(readFileSync(configPath, "utf8")).toContain('model_provider = "openai"');

    expect(uninstallCodexIntegration()).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf8")).toBe('model = "gpt-5.6-sol"\nmodel_provider = "openai"\n');
  });

  test("leaves inactive named-provider table edits outside v8 ownership", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\n\n[model_providers.chatgpt_web_http]\nsupports_websockets = false\n';
    writeFileSync(configPath, original);
    installCodexIntegration(defaultConfig("browser-only"));
    const changed = readFileSync(configPath, "utf8").replace(
      "supports_websockets = false",
      "supports_websockets = true",
    );
    writeFileSync(configPath, changed);

    expect(inspectCodexIntegration()).toMatchObject({ errors: [] });
    expect(uninstallCodexIntegration()).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf8")).toBe(original.replace("false", "true"));
  });

  test("fails closed when the managed compaction feature changes after setup", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("browser-only"));
    const changed = readFileSync(configPath, "utf8")
      .replace(/^remote_compaction_v2 = true.*$/m, "remote_compaction_v2 = false");
    writeFileSync(configPath, changed);

    expect(() => uninstallCodexIntegration()).toThrow("remote_compaction_v2 changed after setup");
    expect(readFileSync(configPath, "utf8")).toBe(changed);
  });

  test("fails closed when the managed multi-agent feature changes after setup", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("full"));
    const changed = readFileSync(configPath, "utf8")
      .replace(/^multi_agent = true.*$/m, "multi_agent = false");
    writeFileSync(configPath, changed);

    expect(() => uninstallCodexIntegration()).toThrow("multi_agent changed after setup");
    expect(readFileSync(configPath, "utf8")).toBe(changed);
  });

  test("fails closed when the managed V1 subagent transport changes after setup", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
    installCodexIntegration(defaultConfig("full"));
    const changed = readFileSync(configPath, "utf8")
      .replace(/^multi_agent_v2 = false.*$/m, "multi_agent_v2 = true");
    writeFileSync(configPath, changed);

    expect(() => uninstallCodexIntegration()).toThrow("multi_agent_v2 changed after setup");
    expect(readFileSync(configPath, "utf8")).toBe(changed);
  });

  test("keeps every user line byte-for-byte when line endings are mixed", () => {
    const { codexHome } = fixture();
    const configPath = join(codexHome, "config.toml");
    const original = 'model = "gpt-5.6-sol"\r\napproval_policy = "never"\n\r\n[features]\ngoals = true\r\n';
    writeFileSync(configPath, original);

    installCodexIntegration(defaultConfig("browser-only"));
    const installed = readFileSync(configPath, "utf8");
    for (const line of [
      'approval_policy = "never"\n',
      "[features]\n",
      "goals = true\r\n",
    ]) {
      expect(installed).toContain(line);
    }
    expect(installed).toContain('model = "gpt-5.6-sol"\r\n');
    expectManagedRoute(installed);

    uninstallCodexIntegration();
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });
});

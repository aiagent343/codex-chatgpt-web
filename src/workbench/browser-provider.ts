import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AppConfig } from "../config";
import { augmentNativeModelCatalog, nativeCatalogSupportsChatGptWebDirectApplyPatch } from "../model-catalog";
import { isChatGptWebCodexModelAlias } from "../chatgpt-web-models";
import { PINNED_CODEX_SHA256, resolveCodexExecutable } from "./codex-runner";
import { isolatedCodexHome } from "./paths";
import { chatGptNativeRelayRuns } from "../adapters/chatgpt-web";

const PROVIDER = "chatgpt_web_workbench";
// Exact embedded models.json in the already-pinned Windows Codex 0.146.1 binary.
// Qualified with genuine model/list, thread/start and native freeform tool output.
// This is upstream CLI metadata, not a substitute model or an account credential.
const CATALOG_OFFSET = 270396039;
const CATALOG_LENGTH = 326384;
const CATALOG_SHA256 = "5540EFE335290D3636B0733DBDF1B2FB337BD2218D434A5849A0290B133D8CF6";
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex").toUpperCase();
const samePath = (a: string, b: string) => process.platform === "win32"
  ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

export interface WorkbenchBrowserProvider {
  readonly catalog: Record<string, unknown>;
  readonly catalogSha256: string;
  /** Recheck the derived file before admission or creating a child. Never repairs it in place. */
  assertUsable(): void;
  appServerArguments(codexHome: string): readonly string[];
  /** Only explicit Stop owns browser cancellation; HTTP disconnect does not. */
  cancelTurnAndWait(threadId: string, turnId: string): Promise<void>;
}

/** Workbench-owned child configuration only. Never edits config.toml, auth or the integration journal. */
export function prepareWorkbenchBrowserProvider(
  config: AppConfig, env: NodeJS.ProcessEnv = process.env,
): WorkbenchBrowserProvider {
  if (config.mode !== "browser-only" || config.host !== "127.0.0.1"
    || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new Error("Workbench Browser provider requires a browser-only loopback route");
  }
  const codexHome = resolve(isolatedCodexHome(env));
  const assertPrivateDirectory = () => {
    if (!lstatSync(codexHome).isDirectory() || !samePath(realpathSync(codexHome), codexHome)) {
      throw new Error("Workbench CLI home must be a direct private directory");
    }
  };
  assertPrivateDirectory();
  const executable = resolveCodexExecutable(env);
  const bytes = readFileSync(executable);
  if (digest(bytes) !== PINNED_CODEX_SHA256) throw new Error("Workbench Browser metadata requires the pinned CLI binary");
  const embedded = bytes.subarray(CATALOG_OFFSET, CATALOG_OFFSET + CATALOG_LENGTH);
  if (digest(embedded) !== CATALOG_SHA256) throw new Error("Pinned CLI embedded model catalog does not match");
  const nativeCatalog = JSON.parse(embedded.toString("utf8"));
  if (!nativeCatalogSupportsChatGptWebDirectApplyPatch(nativeCatalog)) {
    throw new Error("Pinned CLI catalog does not support native freeform apply_patch");
  }
  const augmented = augmentNativeModelCatalog(nativeCatalog, config);
  const catalog = { models: (augmented.models as Array<Record<string, unknown>>)
    .filter(model => typeof model.slug === "string" && isChatGptWebCodexModelAlias(model.slug)) };
  if (catalog.models.length === 0) throw new Error("Pinned CLI catalog has no Browser models");
  const content = JSON.stringify(catalog);
  const catalogSha256 = digest(content);
  const catalogPath = join(codexHome, `workbench-browser-models-${catalogSha256.toLowerCase()}.json`);
  const assertNoProviderCollision = () => {
    const path = join(codexHome, "config.toml");
    if (!existsSync(path)) return;
    // A reserved name must not inherit env_key, executable auth or foreign routing,
    // including tables inside a user-selected profile. Leave that file untouched.
    const inspect = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      const record = value as Record<string, unknown>;
      const providers = record.model_providers;
      if (providers && typeof providers === "object" && Object.hasOwn(providers, PROVIDER)) {
        throw new Error("Reserved Workbench Browser provider already exists in CLI configuration");
      }
      for (const child of Object.values(record)) inspect(child);
    };
    inspect(Bun.TOML.parse(readFileSync(path, "utf8")));
  };
  assertNoProviderCollision();
  if (!existsSync(catalogPath)) writeFileSync(catalogPath, content, { flag: "wx", mode: 0o600 });
  const assertUsable = () => {
    assertPrivateDirectory();
    if (!lstatSync(catalogPath).isFile() || !samePath(realpathSync(catalogPath), catalogPath)
      || digest(readFileSync(catalogPath)) !== catalogSha256) {
      throw new Error("Workbench Browser catalog changed; refusing stale or redirected metadata");
    }
  };
  assertUsable();
  // Return a fresh parsed catalog to callers; the immutable content remains the authority
  // for this derived configuration. It is not task storage or a dispatch receipt.
  return Object.freeze({
    get catalog() { return JSON.parse(content) as Record<string, unknown>; }, catalogSha256, assertUsable,
    cancelTurnAndWait(threadId: string, turnId: string) {
      return chatGptNativeRelayRuns.cancelTurnAndWait(threadId, turnId);
    },
    appServerArguments(childHome: string) {
      if (!samePath(childHome, codexHome)) throw new Error("Workbench Browser provider CLI home mismatch");
      assertUsable();
      assertNoProviderCollision();
      return [
        "-c", `model_provider=${JSON.stringify(PROVIDER)}`,
        "-c", `model_catalog_json=${JSON.stringify(catalogPath)}`,
        "-c", 'model="gpt-5.5-chatgpt-web-medium"',
        "-c", 'web_search="disabled"',
        "-c", "features.multi_agent=false",
        // This no-CLI-auth route uses our pinned local tools/catalog, not Codex
        // plugins. In 0.146.1 plugin startup otherwise launches a background Git
        // sync whose Windows descendants can hold stdout/stderr past CLI exit.
        // Child-only configuration: retain normal EOF/exit and all safety gates.
        "-c", "features.plugins=false",
        "-c", `model_providers.${PROVIDER}={name="ChatGPT Web Workbench",base_url="http://127.0.0.1:${config.port}/v1",wire_api="responses",requires_openai_auth=false,request_max_retries=0,stream_max_retries=0,supports_websockets=false}`,
      ];
    },
  });
}

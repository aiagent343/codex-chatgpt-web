import type { AppConfig } from "./config";
import type { CodexModelContextOverride } from "./codex-integration";
import {
  availableChatGptWebModelRoutes,
  codexModelIdForChatGptWebRoute,
  CHATGPT_WEB_CODEX_MODEL_PREFIX,
  CHATGPT_WEB_MODEL_PREFIX,
  resolveChatGptWebContextLimits,
  type ChatGptWebModelRoute,
} from "./chatgpt-web-models";

type JsonObject = Record<string, unknown>;

/** Keep all five routed models inside Codex's five-entry spawn-agent override registry. */
export const CHATGPT_WEB_MODEL_PRIORITY = 0;

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as JsonObject;
}

function slug(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = (value as JsonObject).slug;
  return typeof candidate === "string" ? candidate : undefined;
}

function reasoningLevel(template: JsonObject, effort: string, description: string): JsonObject {
  const levels = Array.isArray(template.supported_reasoning_levels)
    ? template.supported_reasoning_levels.filter(level => level && typeof level === "object" && !Array.isArray(level)) as JsonObject[]
    : [];
  const source = levels.find(level => level.effort === effort);
  return { ...(source ? structuredClone(source) : {}), effort, description };
}

function nativeTemplateCandidate(value: unknown): value is JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const model = value as JsonObject;
  const modelSlug = slug(model);
  if (!modelSlug || modelSlug.startsWith(CHATGPT_WEB_MODEL_PREFIX)
    || modelSlug.startsWith(CHATGPT_WEB_CODEX_MODEL_PREFIX)) return false;
  if (model.visibility !== "list" || model.supported_in_api !== true) return false;
  if (!Array.isArray(model.supported_reasoning_levels)) return false;
  // The pinned Codex 0.146.1 binary exposes direct custom-freeform apply_patch for this native
  // family. Newer code-mode-only families do not become equivalent when their metadata is copied.
  return modelSlug === "gpt-5.5"
    && (model.tool_mode === undefined || model.tool_mode === null)
    && model.apply_patch_tool_type === "freeform";
}

export function nativeCatalogSupportsChatGptWebDirectApplyPatch(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const models = (value as JsonObject).models;
  return Array.isArray(models) && models.some(nativeTemplateCandidate);
}

function selectNativeTemplate(models: unknown[]): JsonObject {
  const candidates = models.filter(nativeTemplateCandidate) as JsonObject[];
  const template = candidates[0];
  if (template) return template;
  throw new Error(
    "Native Codex models response has no verified gpt-5.5 direct custom-freeform apply_patch template",
  );
}

export function buildChatGptWebModel(
  templateValue: unknown,
  route: ChatGptWebModelRoute,
  config: AppConfig,
): JsonObject {
  const template = object(templateValue, "native Codex model template");
  const templateSlug = slug(template);
  if (!templateSlug || templateSlug.startsWith(CHATGPT_WEB_MODEL_PREFIX)) {
    throw new Error("ChatGPT Web model template must be a native Codex model");
  }
  const limits = resolveChatGptWebContextLimits(route.adapterEffort);
  const model: JsonObject = {
    ...structuredClone(template),
    slug: codexModelIdForChatGptWebRoute(route.slug),
    display_name: route.displayName,
    description: route.description,
    input_modalities: ["text", "image"],
    visibility: "list",
    // These slugs are implemented by this local Responses-compatible bridge. Marking them false
    // makes Codex drop them from spawn_agent whenever openai_base_url points at the bridge.
    supported_in_api: true,
    priority: CHATGPT_WEB_MODEL_PRIORITY,
    // Codex MultiAgent V2 encrypts delegated task payloads for native OpenAI models. A browser
    // provider cannot decrypt that cross-backend payload, so every routed Web model must stay on
    // the native V1 surface where `message` and `fork_context` remain ordinary Codex context.
    multi_agent_version: "v1",
    // `browser-only` disables Browser-side connector/tunnel execution. Codex still activates its
    // native apply_patch from `apply_patch_tool_type`; copying `code_mode_only` here would instead
    // opt the routed model into a separate Codex execution mode that this provider does not own.
    tool_mode: config.mode === "full" ? template.tool_mode : null,
    upgrade: null,
    default_reasoning_level: route.codexEffort,
    supported_reasoning_levels: [reasoningLevel(template, route.codexEffort, route.displayName)],
    context_window: limits.contextWindow,
    max_context_window: limits.contextWindow,
    auto_compact_token_limit: limits.autoCompactTokenLimit,
    // ChatGPT Web has no Codex service tier. Never inherit the native template's Fast tiers.
    additional_speed_tiers: [],
    service_tiers: [],
    default_service_tier: null,
  };
  // Codex uses a model's compaction contract hash to decide whether it can request remote
  // compaction. The browser bridge implements that same Responses wire contract
  // (`compaction_trigger` -> one synthetic `compaction` item), so retain the compatible native
  // template hash when it is available. This is protocol capability metadata only: Codex remains
  // the sole authority that decides when and how to compact its thread.
  if (typeof template.comp_hash === "string" && template.comp_hash.length > 0) {
    model.comp_hash = template.comp_hash;
  } else {
    delete model.comp_hash;
  }
  delete model.availability_nux;
  return model;
}

export function augmentNativeModelCatalog(
  value: unknown,
  config: AppConfig,
  contextOverride?: CodexModelContextOverride,
): JsonObject {
  const catalog = object(value, "native Codex models response");
  if (!Array.isArray(catalog.models)) {
    throw new Error("Native Codex models response is missing a models array");
  }
  const nativeModels = structuredClone(
    catalog.models.filter(model => {
      const modelSlug = slug(model);
      return !modelSlug?.startsWith(CHATGPT_WEB_MODEL_PREFIX)
        && !modelSlug?.startsWith(CHATGPT_WEB_CODEX_MODEL_PREFIX);
    }),
  );
  const template = selectNativeTemplate(nativeModels);
  if (contextOverride) {
    // model_context_window is a single top-level Codex setting, not a per-model one. Binding it to
    // the model named in the config makes it vanish the moment that line names a ChatGPT Web slug,
    // leaving the model actually in use clamped to the catalog's smaller window.
    for (const candidate of nativeModels) {
      const modelSlug = slug(candidate);
      if (!modelSlug) continue;
      const model = object(candidate, `native ${modelSlug} model`);
      const current = model.max_context_window;
      if (current !== undefined && current !== null
        && (typeof current !== "number" || !Number.isSafeInteger(current) || current <= 0)) {
        throw new Error(`Native ${modelSlug} max_context_window must be a positive integer`);
      }
      if (current === undefined || current === null || current < contextOverride.contextWindow) {
        model.max_context_window = contextOverride.contextWindow;
      }
    }
  }
  const webModels = availableChatGptWebModelRoutes(config.proAvailable)
    .map(route => buildChatGptWebModel(template, route, config));
  return {
    ...structuredClone(catalog),
    models: [...nativeModels, ...webModels],
  };
}

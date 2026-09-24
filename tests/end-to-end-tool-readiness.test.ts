import { describe, expect, test } from "bun:test";
import type { ProviderAdapter } from "../src/adapters/base";
import { codexModelIdForChatGptWebRoute } from "../src/chatgpt-web-models";
import { defaultConfig } from "../src/config";
import { responseRequest } from "../src/server";

const model = codexModelIdForChatGptWebRoute("chatgpt-web/high");

function request(tools: unknown[], toolChoice: unknown = "auto"): Request {
  return new Request("http://127.0.0.1:17841/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      input: "Create the exact requested file with apply_patch.",
      tools,
      tool_choice: toolChoice,
    }),
  });
}

const customPatch = {
  type: "custom",
  name: "apply_patch",
  description: "Apply an exact patch",
  format: { type: "grammar", syntax: "lark", definition: "start: /[\\s\\S]+/" },
};

describe("end-to-end custom-freeform readiness", () => {
  test("refuses an internal Codex route before Browser dispatch when actual active tools lack apply_patch", async () => {
    let browserDispatches = 0;
    const response = await responseRequest(request([{
      type: "function", name: "shell_command", description: "Run a shell command",
      parameters: { type: "object", properties: {} },
    }]), defaultConfig("browser-only"), () => ({
      name: "must-not-run",
      async runTurn() { browserDispatches += 1; },
    }));

    expect(response.status).toBe(409);
    expect(browserDispatches).toBe(0);
    expect(await response.json()).toMatchObject({
      error: { code: "codex_active_custom_freeform_apply_patch_unavailable" },
    });
  });

  test("accepts only an actually active custom-freeform apply_patch surface", async () => {
    let browserDispatches = 0;
    let observedFreeform = false;
    const response = await responseRequest(request([customPatch], {
      type: "custom", name: "apply_patch",
    }), defaultConfig("browser-only"), () => ({
      name: "active-custom-freeform",
      async runTurn(parsed, _incoming, emit) {
        browserDispatches += 1;
        observedFreeform = parsed.context.tools?.some(tool => tool.name === "apply_patch" && tool.freeform) ?? false;
        emit({ type: "text_delta", text: "ready", phase: "final_answer" });
        emit({ type: "done", stopReason: "stop", endTurn: true });
      },
    } satisfies ProviderAdapter));

    expect(response.status).toBe(200);
    expect(browserDispatches).toBe(1);
    expect(observedFreeform).toBe(true);
  });

  test("tool_choice none or allowed-away cannot make the internal route claim tool readiness", async () => {
    for (const choice of [
      "none",
      { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "shell_command" }] },
    ]) {
      const response = await responseRequest(request([
        customPatch,
        { type: "function", name: "shell_command", description: "Run", parameters: { type: "object" } },
      ], choice), defaultConfig("browser-only"), () => ({
        name: "must-not-run",
        async runTurn() { throw new Error("Browser dispatch must remain zero"); },
      }));
      expect(response.status).toBe(409);
    }
  });
});

import { expect, test } from "bun:test";
import { adapterFailureFromMessage, classifyError } from "../src/lib/errors";

test("generic browser unavailability never masquerades as model capacity", () => {
  expect(classifyError(503, "server_error", "Launcher browser host is unavailable")).toEqual({
    message: "Launcher browser host is unavailable",
    type: "server_error",
    code: "upstream_server_error",
  });
  expect(adapterFailureFromMessage("Launcher browser host is unavailable")).toMatchObject({
    httpStatus: 502,
    error: { type: "server_error", code: "upstream_server_error" },
  });
});

test("an explicit model-capacity response retains Codex overload semantics", () => {
  expect(adapterFailureFromMessage("Selected model is at capacity. Please try a different model."))
    .toMatchObject({
      httpStatus: 503,
      error: { type: "server_error", code: "server_is_overloaded" },
    });
});

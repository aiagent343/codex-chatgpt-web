const test = require("node:test");
const assert = require("node:assert/strict");
const { BrowserControlServer } = require("../electron/control-server.cjs");

test("browser control server authenticates and owns turn visibility", async () => {
  const calls = [];
  const logs = [];
  const host = {
    beginTurn: (...args) => {
      calls.push(["start", ...args]);
      return { surfaceId: "launcher_surface_id_0123456789AB", tabId: "tab-1" };
    },
    endTurn: (...args) => calls.push(["end", ...args]),
    ensureTurnAdmissionReady: async () => calls.push(["admission-ready"]),
    recoverBrowserNode: async (...args) => {
      calls.push(["recover", ...args]);
      return { browser_ready: true, page_ready: true, auth_ready: true };
    },
    recoverBrowserSession: async (...args) => {
      calls.push(["session-recover", ...args]);
      return {
        browser_ready: true,
        page_ready: true,
        auth_ready: true,
        instance_reset: true,
        session_healthy: true,
        failure_kind: args[3],
      };
    },
  };
  const server = await new BrowserControlServer({
    logger: {
      info: (event, detail) => logs.push(["info", event, detail]),
      warn: (event, detail) => logs.push(["warn", event, detail]),
    },
    getBrowserHost: () => host,
    getPreferences: () => ({ showBrowserDuringTurns: true }),
  }).start();
  const descriptor = server.descriptor();
  try {
    const unauthenticated = await fetch(`${descriptor.endpoint}/v1/turn/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase: "start", traceId: "abcdef123456" }),
    });
    assert.equal(unauthenticated.status, 401);

    const invalidOwner = await fetch(`${descriptor.endpoint}/v1/turn/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({ phase: "start", traceId: "abcdef123456", helperPid: 0 }),
    });
    assert.equal(invalidOwner.status, 400);

    const start = await fetch(`${descriptor.endpoint}/v1/turn/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({ phase: "start", traceId: "abcdef123456", helperPid: process.pid }),
    });
    assert.equal(start.status, 200);

    const recovery = await fetch(`${descriptor.endpoint}/v1/node/recover`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        traceId: "abcdef123456",
        helperPid: process.pid,
        attempt: 1,
        reasonCode: "chatgpt_browser_navigation_timeout",
      }),
    });
    assert.equal(recovery.status, 200);
    assert.deepEqual(await recovery.json(), { browser_ready: true, page_ready: true, auth_ready: true });

    const sessionRecovery = await fetch(`${descriptor.endpoint}/v1/session/recover`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        traceId: "abcdef123456",
        helperPid: process.pid,
        attempt: 1,
        failureKind: "model_response_failure",
      }),
    });
    assert.equal(sessionRecovery.status, 200);
    assert.deepEqual(await sessionRecovery.json(), {
      browser_ready: true,
      page_ready: true,
      auth_ready: true,
      instance_reset: true,
      session_healthy: true,
      failure_kind: "model_response_failure",
    });

    const ownerlessEnd = await fetch(`${descriptor.endpoint}/v1/turn/end`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({ phase: "end", traceId: "abcdef123456", status: "failed" }),
    });
    assert.equal(ownerlessEnd.status, 400);

    const end = await fetch(`${descriptor.endpoint}/v1/turn/end`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        phase: "end",
        traceId: "abcdef123456",
        helperPid: process.pid,
        status: "completed",
      }),
    });
    assert.equal(end.status, 200);
    assert.deepEqual(calls, [
      ["admission-ready"],
      ["start", "abcdef123456", true, process.pid],
      ["recover", "abcdef123456", process.pid, 1, "chatgpt_browser_navigation_timeout"],
      ["session-recover", "abcdef123456", process.pid, 1, "model_response_failure"],
      ["end", "abcdef123456", process.pid, "completed", true, undefined],
    ]);
    assert.equal(logs.some(([, event]) => event === "browser.turn_started"), true);
    assert.equal(logs.some(([, event]) => event === "browser.turn_ended"), true);
    assert.equal(logs.some(([, event]) => event === "browser.node_recovered"), true);
    assert.equal(logs.some(([, event]) => event === "browser.session_recovered"), true);
  } finally {
    await server.close();
  }
});
